'use strict';
// Header parsing. The format is detected from the file's content, never from its extension.
//
// probe(source) returns { info, pcm } for uncompressed audio: the webview reads any byte range
// it wants. For compressed audio it returns { info, head }: head(seconds) cuts a standalone
// stream holding just the start of the file, which the browser then decodes.

const str = (b, pos, len) => String.fromCharCode(...b.subarray(pos, pos + len));
const view = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength);

function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

async function probe(src) {
  const magic = await src.read(0, 12);
  const tag = str(magic, 0, 4);
  if ((tag === 'RIFF' || tag === 'RF64') && str(magic, 8, 4) === 'WAVE') return probeWav(src);
  if (str(magic, 0, 7) === 'NIST_1A') return probeSph(src);
  if (tag === 'OggS') return probeOgg(src);
  if (str(magic, 4, 4) === 'ftyp') return probeMp4(src);

  // The remaining formats may be preceded by an ID3v2 tag.
  let start = 0;
  if (str(magic, 0, 3) === 'ID3') {
    start = 10 + ((magic[6] << 21) | (magic[7] << 14) | (magic[8] << 7) | magic[9]);
  }
  if (str(await src.read(start, 4), 0, 4) === 'fLaC') return probeFlac(src, start);
  const frames = await probeFrames(src, start);
  if (frames) return frames;
  throw new Error(src.size ? 'Not a supported audio file.' : 'The file is empty.');
}

// ---------------------------------------------------------------- uncompressed

function pcmResult(src, format, encoding, bits, sampleRate, channels, offset, bytes, littleEndian = true) {
  const blockAlign = (channels * parseInt(encoding.slice(1), 10)) / 8;
  const frames = Math.floor(Math.min(bytes, src.size - offset) / blockAlign);
  const kind = { u: 'unsigned PCM', s: 'PCM', f: 'float', m: 'µ-law', a: 'A-law' }[encoding[0]];
  return {
    info: { format: `${format}, ${kind}`, sampleRate, channels, bits, duration: frames / sampleRate },
    pcm: { encoding, littleEndian, offset, frames, blockAlign },
  };
}

async function probeWav(src) {
  let fmt;
  let longSize; // 64-bit data size of RF64 files
  for (let pos = 12; pos + 8 <= src.size; ) {
    const head = await src.read(pos, 8);
    const id = str(head, 0, 4);
    const size = view(head).getUint32(4, true);
    if (id === 'ds64') longSize = Number(view(await src.read(pos + 8, 16)).getBigUint64(8, true));
    if (id === 'fmt ') {
      const v = view(await src.read(pos + 8, Math.min(size, 40)));
      fmt = {
        codec: v.getUint16(0, true),
        channels: v.getUint16(2, true),
        sampleRate: v.getUint32(4, true),
        blockAlign: v.getUint16(12, true),
        bits: v.getUint16(14, true),
      };
      if (fmt.codec === 0xfffe && v.byteLength >= 26) fmt.codec = v.getUint16(24, true); // extensible
    }
    if (id === 'data') {
      if (!fmt) break;
      const width = (fmt.blockAlign / fmt.channels) * 8;
      const encoding = {
        1: { 8: 'u8', 16: 's16', 24: 's24', 32: 's32' },
        3: { 32: 'f32', 64: 'f64' },
        6: { 8: 'a8' },
        7: { 8: 'm8' },
      }[fmt.codec]?.[width];
      if (!encoding) throw new Error(`Unsupported WAV encoding (format tag 0x${fmt.codec.toString(16)}, ${fmt.bits} bit).`);
      // Writers that stream, or crashed, leave 0 or 0xffffffff here: use the rest of the file.
      const bytes = size === 0xffffffff ? longSize ?? Infinity : size || Infinity;
      return pcmResult(src, 'WAV', encoding, fmt.bits, fmt.sampleRate, fmt.channels, pos + 8, bytes);
    }
    pos += 8 + size + (size & 1);
  }
  throw new Error('Broken WAV file: no audio data found.');
}

async function probeSph(src) {
  const headerSize = parseInt(str(await src.read(8, 8), 0, 8), 10);
  const text = str(await src.read(0, Math.min(headerSize, 65536)), 0, 65536);
  const field = (name) => text.match(new RegExp(`^${name} -\\S+ (.+)$`, 'm'))?.[1].trim();
  const coding = field('sample_coding') ?? 'pcm';
  const width = Number(field('sample_n_bytes') ?? 2);
  const encoding = { pcm: { 1: 's8', 2: 's16', 3: 's24', 4: 's32' }[width], ulaw: 'm8', alaw: 'a8' }[coding];
  if (!encoding) throw new Error(`Unsupported SPHERE encoding (${coding}).`);
  return pcmResult(
    src, 'NIST SPHERE', encoding, Number(field('sample_sig_bits') ?? width * 8),
    Number(field('sample_rate')), Number(field('channel_count') ?? 1),
    headerSize, Infinity, field('sample_byte_format') !== '10'
  );
}

// ---------------------------------------------------------------- compressed

/** Reads from `start`, doubling the size until cut(bytes) finds an end or the file is exhausted. */
async function readUntil(src, start, guess, cut) {
  for (let len = Math.ceil(guess); ; len *= 2) {
    const bytes = await src.read(start, len);
    const end = cut(bytes);
    if (end) return bytes.subarray(0, end);
    if (start + bytes.length >= src.size || !bytes.length) return bytes;
  }
}

const wholeFile = (src) => () => src.read(0, src.size);

const crc8Table = new Uint8Array(256).map((_, i) => {
  for (let k = 0; k < 8; k++) i = i & 0x80 ? (i << 1) ^ 0x07 : i << 1;
  return i;
});

/** Parses the FLAC frame header at i. Returns undefined if there is none. */
function flacFrame(b, i) {
  if (b[i] !== 0xff || (b[i + 1] & 0xfe) !== 0xf8 || i + 16 > b.length) return;
  const sizeCode = b[i + 2] >> 4;
  const rateCode = b[i + 2] & 15;
  if (!sizeCode || rateCode === 15) return;
  let p = i + 4;
  let number = b[p++]; // UTF-8 style variable length integer
  if (number >= 0xc0) {
    const extra = Math.clz32(~(number << 24)) - 1;
    number &= 0x3f >> extra;
    for (let k = 0; k < extra; k++) number = number * 64 + (b[p++] & 0x3f);
  }
  let samples;
  if (sizeCode === 1) samples = 192;
  else if (sizeCode <= 5) samples = 576 << (sizeCode - 2);
  else if (sizeCode === 6) samples = b[p++] + 1;
  else if (sizeCode === 7) samples = ((b[p++] << 8) | b[p++]) + 1;
  else samples = 256 << (sizeCode - 8);
  if (rateCode === 12) p += 1;
  else if (rateCode > 12) p += 2;
  let crc = 0;
  for (let k = i; k < p; k++) crc = crc8Table[crc ^ b[k]];
  if (crc !== b[p]) return;
  return { number, samples, countsSamples: b[i + 1] & 1 };
}

function parseStreamInfo(b) {
  const v = view(b);
  const packed = v.getUint32(10);
  return {
    sampleRate: packed >>> 12,
    channels: ((packed >> 9) & 7) + 1,
    bits: ((packed >> 4) & 31) + 1,
    samples: (packed & 15) * 2 ** 32 + v.getUint32(14),
  };
}

async function probeFlac(src, start) {
  const streamInfo = await src.read(start + 8, 34);
  const { sampleRate, channels, bits, samples } = parseStreamInfo(streamInfo);
  let pos = start + 4;
  for (let last = false; !last; ) {
    const h = await src.read(pos, 4);
    if (h.length < 4) throw new Error('Broken FLAC file: no audio data found.');
    last = h[0] >= 0x80;
    pos += 4 + ((h[1] << 16) | (h[2] << 8) | h[3]);
  }
  const duration = samples ? samples / sampleRate : undefined;
  const bytesPerSecond = (src.size - pos) / duration || (sampleRate * channels * bits) / 8;
  return {
    info: { format: 'FLAC', sampleRate, channels, bits, duration },
    async head(seconds) {
      const frames = await readUntil(src, pos, seconds * bytesPerSecond * 1.2 + 65536, (b) => {
        let done = 0; // samples in the frames seen so far
        let index = 0;
        for (let i = 0; i < b.length - 16; i++) {
          const frame = b[i] === 0xff && flacFrame(b, i);
          // Only the expected successor counts, so audio data that looks like a header is skipped.
          if (!frame || frame.number !== (frame.countsSamples ? done : index)) continue;
          if (done >= seconds * sampleRate) return i;
          done += frame.samples;
          index++;
        }
      });
      // Keep only STREAMINFO of the metadata, with its total sample count set to "unknown".
      const header = new Uint8Array(42);
      header.set([0x66, 0x4c, 0x61, 0x43, 0x80, 0, 0, 34]);
      header.set(streamInfo, 8);
      header[21] &= 0xf0;
      header.fill(0, 22, 26);
      return concat([header, frames]);
    },
  };
}

async function probeOgg(src) {
  const first = await src.read(0, 512);
  const packet = first.subarray(27 + first[26]);
  const v = view(packet);
  const serial = view(first).getUint32(14, true);
  let info, granuleRate;
  let preSkip = 0;
  if (str(packet, 1, 6) === 'vorbis') {
    info = { format: 'Ogg Vorbis', channels: packet[11], sampleRate: v.getUint32(12, true) };
  } else if (str(packet, 0, 8) === 'OpusHead') {
    // Opus always decodes at 48 kHz; the header only remembers what the encoder was fed.
    info = { format: 'Ogg Opus', channels: packet[9], sampleRate: 48000, sourceRate: v.getUint32(12, true) };
    preSkip = v.getUint16(10, true);
  } else if (str(packet, 1, 4) === 'FLAC') {
    const { sampleRate, channels, bits } = parseStreamInfo(packet.subarray(17));
    info = { format: 'Ogg FLAC', sampleRate, channels, bits };
  } else {
    throw new Error('Unsupported Ogg codec.');
  }
  granuleRate = info.sampleRate;
  // Position in samples at the end of the page at i; -1 if no packet ends there.
  const granule = (b, i) => Number(view(b).getBigInt64(i + 6, true));

  const tail = await src.read(Math.max(0, src.size - 131072), 131072);
  for (let i = tail.length - 27; i >= 0; i--) {
    if (tail[i] !== 0x4f || str(tail, i, 4) !== 'OggS') continue;
    if (view(tail).getUint32(i + 14, true) !== serial || granule(tail, i) < 0) continue;
    info.duration = Math.max(0, granule(tail, i) - preSkip) / granuleRate;
    break;
  }
  const bytesPerSecond = src.size / info.duration || 40000;
  return {
    info,
    head: (seconds) =>
      readUntil(src, 0, seconds * bytesPerSecond * 1.2 + 65536, (b) => {
        for (let i = 0; i + 27 <= b.length && str(b, i, 4) === 'OggS'; ) {
          let end = i + 27 + b[i + 26];
          if (end > b.length) return;
          for (let k = i + 27; k < i + 27 + b[i + 26]; k++) end += b[k];
          if (end <= b.length && granule(b, i) >= seconds * granuleRate + preSkip) return end;
          i = end;
        }
      }),
  };
}

const MP3_RATES = [44100, 48000, 32000];
const MP3_KBPS = {
  V1L1: [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  V1L2: [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  V1L3: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  V2L1: [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  V2L3: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

/** Parses the MPEG audio (MP1/2/3) or ADTS AAC frame header at i. */
function mpegFrame(b, i) {
  if (b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0 || i + 7 > b.length) return;
  const layer = 4 - ((b[i + 1] >> 1) & 3);
  if (layer === 4) {
    const sampleRate = AAC_RATES[(b[i + 2] >> 2) & 15];
    const length = ((b[i + 3] & 3) << 11) | (b[i + 4] << 3) | (b[i + 5] >> 5);
    if ((b[i + 1] & 0xf0) !== 0xf0 || !sampleRate || length < 7) return;
    const channels = ((b[i + 2] & 1) << 2) | (b[i + 3] >> 6);
    return { format: 'AAC', sampleRate, channels, length, samples: 1024 };
  }
  const version = (b[i + 1] >> 3) & 3; // 3: MPEG-1, 2: MPEG-2, 0: MPEG-2.5
  const v1 = version === 3;
  const table = MP3_KBPS[v1 ? `V1L${layer}` : layer === 1 ? 'V2L1' : 'V2L3'];
  const kbps = table[b[i + 2] >> 4];
  const rate = MP3_RATES[(b[i + 2] >> 2) & 3];
  if (version === 1 || !kbps || !rate) return;
  const sampleRate = rate >> { 3: 0, 2: 1, 0: 2 }[version];
  const padding = (b[i + 2] >> 1) & 1;
  const samples = layer === 1 ? 384 : layer === 3 && !v1 ? 576 : 1152;
  const length =
    layer === 1
      ? (Math.floor((12000 * kbps) / sampleRate) + padding) * 4
      : Math.floor((samples * 125 * kbps) / sampleRate) + padding;
  const mono = b[i + 3] >> 6 === 3;
  const xing = i + 4 + (v1 ? (mono ? 17 : 32) : mono ? 9 : 17);
  return { format: `MP${layer}`, sampleRate, channels: mono ? 1 : 2, length, samples, xing };
}

/** MP3 and ADTS AAC: a bare sequence of frames, each with its own header. */
async function probeFrames(src, start) {
  const b = await src.read(start, 262144);
  let i = 0;
  let first;
  for (; i < b.length - 7; i++) {
    // Accept a frame only if a matching one follows it (or the file ends there).
    first = b[i] === 0xff ? mpegFrame(b, i) : undefined;
    if (!first) continue;
    const next = mpegFrame(b, i + first.length);
    if (next ? next.format === first.format && next.sampleRate === first.sampleRate : start + i + first.length === src.size) break;
    first = undefined;
  }
  if (!first) return;

  const { format, sampleRate, channels } = first;
  let samples = 0; // exact length, if a Xing/Info or VBRI header states it
  const v = view(b);
  if (first.xing && first.xing + 160 < b.length) {
    const x = first.xing;
    if (['Xing', 'Info'].includes(str(b, x, 4)) && b[x + 7] & 1) {
      samples = v.getUint32(x + 8) * first.samples;
      const flags = b[x + 7];
      const lame = x + 8 + (flags & 1 ? 4 : 0) + (flags & 2 ? 4 : 0) + (flags & 4 ? 100 : 0) + (flags & 8 ? 4 : 0);
      if (/^(LAME|Lavc|Lavf)/.test(str(b, lame, 4))) {
        samples -= (b[lame + 21] << 4) + (b[lame + 22] >> 4); // encoder delay
        samples -= ((b[lame + 22] & 15) << 8) + b[lame + 23]; // end padding
      }
    } else if (str(b, i + 36, 4) === 'VBRI') {
      samples = v.getUint32(i + 50) * first.samples;
    }
  }
  // Otherwise extrapolate from the average size of the frames at hand.
  let bytes = 0;
  let count = 0;
  for (let p = i, f; (f = mpegFrame(b, p)); p += f.length) {
    bytes += f.length;
    count += f.samples;
  }
  const bytesPerSecond = (bytes / count) * sampleRate;
  const audioStart = start + i;
  return {
    info: {
      format, sampleRate, channels,
      duration: samples ? samples / sampleRate : (src.size - audioStart) / bytesPerSecond,
      approximate: !samples,
    },
    head: (seconds) =>
      readUntil(src, audioStart, seconds * bytesPerSecond * 1.2 + 65536, (data) => {
        // A few extra frames cover the encoder delay at the start.
        let left = seconds * sampleRate + 4 * first.samples;
        for (let p = 0, f; (f = mpegFrame(data, p)); p += f.length) {
          if (left <= 0) return p;
          left -= f.samples;
        }
      }),
  };
}

// MP4 cannot simply be cut: its index describes the whole file. The AAC frames are looked up in
// the index instead and wrapped as ADTS.
async function probeMp4(src) {
  let moov;
  for (let pos = 0; pos + 8 <= src.size; ) {
    const h = await src.read(pos, 16);
    let size = view(h).getUint32(0);
    if (size === 1) size = Number(view(h).getBigUint64(8));
    if (size === 0) size = src.size - pos; // extends to the end of the file
    if (str(h, 4, 4) === 'moov') {
      moov = await src.read(pos + 8, size - 8);
      break;
    }
    if (size < 8) break;
    pos += size;
  }
  if (!moov) throw new Error('Broken MP4 file: no index found.');

  // Child box by path, e.g. box(trak, 'mdia', 'mdhd')
  const boxes = (b) => {
    const out = [];
    for (let p = 0; p + 8 <= b.length; ) {
      const size = view(b).getUint32(p) || b.length - p;
      if (size < 8) break;
      out.push({ type: str(b, p + 4, 4), body: b.subarray(p + 8, p + size) });
      p += size;
    }
    return out;
  };
  const box = (b, ...path) => path.reduce((at, type) => at && boxes(at).find((x) => x.type === type)?.body, b);

  const trak = boxes(moov).filter((x) => x.type === 'trak').map((x) => x.body)
    .find((t) => str(box(t, 'mdia', 'hdlr') ?? moov, 8, 4) === 'soun');
  if (!trak) throw new Error('This MP4 file has no audio track.');
  const mdhd = box(trak, 'mdia', 'mdhd');
  const wide = mdhd[0] === 1; // 64-bit times
  const timescale = view(mdhd).getUint32(wide ? 20 : 12);
  const length = wide ? Number(view(mdhd).getBigUint64(24)) : view(mdhd).getUint32(16);
  const stbl = box(trak, 'mdia', 'minf', 'stbl');
  const entry = boxes(box(stbl, 'stsd').subarray(8))[0];
  const info = {
    format: { mp4a: 'MP4, AAC', alac: 'MP4, ALAC', fLaC: 'MP4, FLAC', Opus: 'MP4, Opus' }[entry.type] ?? `MP4, ${entry.type}`,
    channels: view(entry.body).getUint16(16),
    sampleRate: view(entry.body).getUint16(24) || timescale,
    duration: length / timescale || undefined,
  };

  const config = entry.type === 'mp4a' && aacConfig(box(entry.body.subarray(28), 'esds'));
  const table = (name) => {
    const body = box(stbl, name);
    return body && view(body);
  };
  const stsz = table('stsz');
  const stsc = table('stsc');
  const offsets = table('stco') ?? table('co64');
  // Other codecs, and fragmented files without an index, are always loaded whole.
  if (!config || !stsz?.getUint32(8) || !offsets) return { info, head: wholeFile(src) };
  const wideOffsets = !box(stbl, 'stco');

  // Encoder delay to drop, in track time units
  const elst = box(trak, 'edts', 'elst');
  const delay = elst ? Math.max(0, elst[0] === 1 ? Number(view(elst).getBigInt64(16)) : view(elst).getInt32(12)) : 0;
  const coreRate = AAC_RATES[config.rateIndex];

  return {
    info: { ...info, headSkip: delay / timescale },
    async head(seconds) {
      const total = stsz.getUint32(8);
      const wanted = Math.min(total, Math.ceil(((seconds + delay / timescale) * coreRate) / 1024) + 2);
      const parts = [];
      let sample = 0;
      let run = 0; // entry in the sample-to-chunk table
      for (let chunk = 0; sample < wanted && chunk < offsets.getUint32(4); chunk++) {
        if (run + 1 < stsc.getUint32(4) && stsc.getUint32(8 + 12 * (run + 1)) === chunk + 1) run++;
        const sizes = [];
        for (let k = stsc.getUint32(12 + 12 * run); k > 0 && sample < wanted; k--, sample++) {
          sizes.push(stsz.getUint32(4) || stsz.getUint32(12 + 4 * sample));
        }
        const at = wideOffsets ? Number(offsets.getBigUint64(8 + 8 * chunk)) : offsets.getUint32(8 + 4 * chunk);
        const data = await src.read(at, sizes.reduce((a, n) => a + n, 0));
        let p = 0;
        for (const size of sizes) {
          parts.push(adtsHeader(config, size + 7), data.subarray(p, (p += size)));
        }
      }
      return concat(parts);
    },
  };
}

/** Finds the AudioSpecificConfig in an esds box. */
function aacConfig(esds) {
  if (!esds) return;
  let p = 4;
  const descriptor = (tag) => {
    if (esds[p++] !== tag) return false;
    while (esds[p++] & 0x80);
    return true;
  };
  if (!descriptor(3)) return;
  const flags = esds[p + 2];
  p += 3 + (flags & 0x80 ? 2 : 0) + (flags & 0x40 ? 1 + esds[p + 3] : 0) + (flags & 0x20 ? 2 : 0);
  if (!descriptor(4) || esds[p] !== 0x40) return;
  p += 13;
  if (!descriptor(5)) return;
  const bits = (esds[p] << 16) | (esds[p + 1] << 8) | esds[p + 2];
  let type = bits >> 19;
  const rateIndex = (bits >> 15) & 15;
  const channels = (bits >> 11) & 15;
  if (type === 5 || type === 29) type = 2; // HE-AAC: the core is AAC-LC
  if (type > 4 || rateIndex > 12 || !channels || channels > 7) return;
  return { type, rateIndex, channels };
}

function adtsHeader({ type, rateIndex, channels }, length) {
  return Uint8Array.of(
    0xff, 0xf1,
    ((type - 1) << 6) | (rateIndex << 2) | (channels >> 2),
    ((channels & 3) << 6) | (length >> 11),
    (length >> 3) & 0xff,
    ((length & 7) << 5) | 0x1f,
    0xfc
  );
}

module.exports = { probe };
