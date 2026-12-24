'use strict';
const $ = (id) => document.getElementById(id);
const vscode = acquireVsCodeApi();

// ---------------------------------------------------------------- messages to the extension host

const pending = new Map();
let nextId = 0;
function request(type, params) {
  return new Promise((resolve, reject) => {
    pending.set(++nextId, { resolve, reject });
    vscode.postMessage({ ...params, type, id: nextId });
  });
}
window.addEventListener('message', ({ data }) => {
  if (data.type === 'changed') return void load(wantAll, true);
  const call = pending.get(data.id);
  if (!call) return;
  pending.delete(data.id);
  if (data.error === undefined) call.resolve(data.result);
  else call.reject(new Error(data.error));
});

// ---------------------------------------------------------------- state

const GUTTER_LEFT = 48; // CSS px: axis labels
const GUTTER_RIGHT = 44; // CSS px: colour bar
const BLOCK = 256; // samples summarised by one entry of the waveform overview

let file; // { info, pcm, previewSeconds, needsFfmpeg } of the open file
let audio; // { buffer, channels: [{ data, min, max }], length, rate, complete, peak, rms }
let view = { start: 0, end: 0 }; // visible range in samples
let settings = { scale: 'linear', mels: 80, fft: 'auto', dbMin: -90, dbMax: 0, fit: false, volume: 1 };

// ---------------------------------------------------------------- loading

const CHUNK = 4 << 20;
let loadJob = 0; // the latest load; older ones stop at their next chunk
let wantAll = false;

/** The audio shown so far stays usable until the new one is ready. */
async function load(all, reopen) {
  const job = ++loadJob;
  const cancelled = () => job !== loadJob;
  try {
    if (reopen) {
      const opened = await request('open');
      if (cancelled()) return;
      file = opened;
      if (!audio) {
        Object.assign(settings, file.settings);
        showSettings();
        showInfo();
      }
    }
    const { info, pcm, previewSeconds } = file;
    const wanted = all || info.duration <= previewSeconds ? Infinity : previewSeconds;
    const loaded = pcm ? await loadPcm(wanted, cancelled) : await loadEncoded(wanted, cancelled);
    if (!loaded || cancelled()) return;
    pause();
    wantAll = all;
    audio = analyse(loaded);
    position = 0;
    view = { start: 0, end: audio.length };
    $('bar').hidden = false;
    showInfo();
    showPreviewNotice();
    draw();
  } catch (error) {
    if (!cancelled()) notice(error.message, audio && 'Dismiss', showPreviewNotice, true);
  }
}

function progress(text) {
  notice(text, audio && 'Cancel', () => {
    loadJob++;
    showPreviewNotice();
  });
}

/** Reads [pos, pos + total) in chunks, so that a big file neither blocks nor floods the connection. */
async function readChunks(pos, total, align, cancelled, onChunk) {
  const step = Math.floor(CHUNK / align) * align;
  for (let done = 0; done < total; done += step) {
    if (total > step) progress(`Loading ${Math.floor((100 * done) / total)}% of ${formatSize(total)}`);
    const bytes = await request('read', { pos: pos + done, len: Math.min(step, total - done) });
    if (cancelled()) return false;
    onChunk(bytes, done);
  }
  return true;
}

async function loadPcm(seconds, cancelled) {
  const { info, pcm } = file;
  const length = Math.min(pcm.frames, Math.ceil(seconds * info.sampleRate));
  if (!length) throw new Error('The file contains no audio samples.');
  const buffer = new AudioBuffer({ length, numberOfChannels: info.channels, sampleRate: info.sampleRate });
  const out = Array.from({ length: info.channels }, (_, c) => buffer.getChannelData(c));
  const ok = await readChunks(pcm.offset, length * pcm.blockAlign, pcm.blockAlign, cancelled, (bytes, done) =>
    decodePcm(bytes, pcm, out, done / pcm.blockAlign)
  );
  return ok && { buffer, complete: length === pcm.frames };
}

// Decoding in a context with the file's own rate avoids any resampling.
const decode = (bytes, rate) =>
  new OfflineAudioContext(1, 1, rate).decodeAudioData(
    bytes.length === bytes.buffer.byteLength ? bytes.buffer : bytes.slice().buffer
  );

async function loadEncoded(seconds, cancelled) {
  if (file.needsFfmpeg) return loadConverted(seconds, cancelled);
  const { info } = file;
  let bytes;
  if (seconds === Infinity) {
    bytes = new Uint8Array(info.size);
    if (!(await readChunks(0, info.size, 1, cancelled, (part, at) => bytes.set(part, at)))) return;
    if (info.size > CHUNK) notice('Decoding…');
  } else {
    bytes = await request('head', { seconds });
    if (cancelled()) return;
  }
  let buffer;
  try {
    buffer = await decode(bytes, info.sampleRate);
  } catch {
    // Desktop VS Code ships without decoders for Opus and AAC.
    if (cancelled()) return;
    const loaded = await loadConverted(seconds, cancelled);
    if (loaded) file.needsFfmpeg = true; // skips the failing attempt next time
    return loaded;
  }
  if (seconds === Infinity) return { buffer, complete: true };
  // The browser could not know about the encoder delay at the start.
  return cutTo(buffer, seconds, info.headSkip);
}

/** Has ffmpeg on the machine that holds the file turn it into something decodable. */
async function loadConverted(seconds, cancelled) {
  const { info } = file;
  const parts = [];
  let size = 0;
  try {
    // One second more than needed, as ffmpeg may stop a frame early; cutTo() trims it.
    const job = await request('convert', { seconds: seconds === Infinity ? undefined : seconds + 1 });
    for (;;) {
      if (cancelled()) return void request('stopConversion', { job });
      progress(size ? `Converting with ffmpeg: ${formatSize(size)}` : 'Converting with ffmpeg…');
      const part = await request('converted', { job });
      if (!part.length) break;
      parts.push(part);
      size += part.length;
    }
  } catch (error) {
    throw new Error(`The editor cannot decode this file (${info.format}), and converting it with ffmpeg failed: ${error.message}`);
  }
  if (cancelled()) return;
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.length;
  }
  // The rate in the FLAC header: HE-AAC decodes to twice the rate its own header may state.
  info.sampleRate = (bytes[18] << 12) | (bytes[19] << 4) | (bytes[20] >> 4);
  const buffer = await decode(bytes, info.sampleRate);
  return seconds === Infinity ? { buffer, complete: true } : cutTo(buffer, seconds);
}

/** Cuts a decoded preview to its exact length, dropping `delay` seconds at the start. */
function cutTo(buffer, seconds, delay = 0) {
  const skip = Math.round(delay * buffer.sampleRate);
  const limit = Math.ceil(seconds * buffer.sampleRate);
  const length = Math.min(buffer.length - skip, limit);
  const cut = new AudioBuffer({ length, numberOfChannels: buffer.numberOfChannels, sampleRate: buffer.sampleRate });
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    cut.copyToChannel(buffer.getChannelData(c).subarray(skip, skip + length), c);
  }
  // Shorter than asked for: the file had no more (its header may not state the length).
  return { buffer: cut, complete: length < limit };
}

const muLaw = (byte) => {
  const b = ~byte;
  const magnitude = ((((b & 15) << 3) + 132) << ((b >> 4) & 7)) - 132;
  return (b & 0x80 ? -magnitude : magnitude) / 32768;
};
const aLaw = (byte) => {
  const b = byte ^ 0x55;
  const exponent = (b >> 4) & 7;
  const mantissa = ((b & 15) << 4) + 8;
  const magnitude = exponent ? (mantissa + 256) << (exponent - 1) : mantissa;
  return (b & 0x80 ? magnitude : -magnitude) / 32768;
};
const SAMPLE = {
  u8: (v, p) => (v.getUint8(p) - 128) / 128,
  s8: (v, p) => v.getInt8(p) / 128,
  s16: (v, p, le) => v.getInt16(p, le) / 32768,
  s24: (v, p, le) =>
    (le ? (v.getInt8(p + 2) << 16) | v.getUint16(p, true) : (v.getInt8(p) << 16) | v.getUint16(p + 1)) / 8388608,
  s32: (v, p, le) => v.getInt32(p, le) / 2147483648,
  f32: (v, p, le) => v.getFloat32(p, le),
  f64: (v, p, le) => v.getFloat64(p, le),
  m8: (v, p) => muLaw(v.getUint8(p)),
  a8: (v, p) => aLaw(v.getUint8(p)),
};

/** Deinterleaves raw bytes into float channels, starting at the given frame. */
function decodePcm(bytes, { encoding, littleEndian, blockAlign }, out, frame) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sample = SAMPLE[encoding];
  const width = blockAlign / out.length;
  const frames = Math.floor(bytes.byteLength / blockAlign);
  out.forEach((channel, c) => {
    for (let i = 0, p = c * width; i < frames; i++, p += blockAlign) channel[frame + i] = sample(v, p, littleEndian);
  });
}

/** One pass over the samples: level statistics and a min/max overview for fast waveform drawing. */
function analyse({ buffer, complete }) {
  let peak = 0;
  let energy = 0;
  const channels = [];
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const data = buffer.getChannelData(c);
    const min = new Float32Array(Math.ceil(data.length / BLOCK));
    const max = new Float32Array(min.length);
    for (let b = 0; b < min.length; b++) {
      let lo = Infinity;
      let hi = -Infinity;
      for (let i = b * BLOCK, end = Math.min(i + BLOCK, data.length); i < end; i++) {
        const x = data[i];
        if (x < lo) lo = x;
        if (x > hi) hi = x;
        energy += x * x;
      }
      min[b] = lo;
      max[b] = hi;
      peak = Math.max(peak, hi, -lo);
    }
    channels.push({ data, min, max });
  }
  const rms = Math.sqrt(energy / (buffer.length * channels.length));
  return { buffer, channels, length: buffer.length, rate: buffer.sampleRate, complete, peak, rms };
}

// ---------------------------------------------------------------- text

const db = (amplitude) => (amplitude ? `${(20 * Math.log10(amplitude)).toFixed(1)} dBFS` : '−∞ dBFS').replace('-', '−');

function formatTime(value, digits = 3) {
  const seconds = Number(value.toFixed(digits));
  if (seconds < 60) return `${seconds.toFixed(digits)} s`;
  const whole = Math.floor(seconds);
  const pad = (n) => String(n).padStart(2, '0');
  const fraction = digits ? (seconds - whole).toFixed(digits).slice(1) : '';
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor(whole / 60) % 60;
  return `${hours ? `${hours}:${pad(minutes)}` : minutes}:${pad(whole % 60)}${fraction}`;
}

function formatSize(bytes) {
  if (bytes < 1e6) return `${(bytes / 1e3).toFixed(1)} kB`;
  return bytes < 1e9 ? `${(bytes / 1e6).toFixed(1)} MB` : `${(bytes / 1e9).toFixed(2)} GB`;
}

function showInfo() {
  const { info } = file;
  const duration = audio?.complete ? audio.length / audio.rate : info.duration;
  const scope = audio?.complete === false ? ` (first ${file.previewSeconds} s)` : '';
  const rows = {
    'Sample rate': `${info.sampleRate} Hz${info.sourceRate && info.sourceRate !== info.sampleRate ? ` (source ${info.sourceRate} Hz)` : ''}`,
    Channels: audio?.channels.length ?? info.channels,
    'Bit depth': info.bits && `${info.bits} bit`,
    Duration: duration && `${info.approximate && !audio?.complete ? '≈ ' : ''}${formatTime(duration)}`,
    Samples: duration && !(info.approximate && !audio?.complete) && Math.round(duration * info.sampleRate).toLocaleString('en'),
    Format: info.format,
    Bitrate: duration && `${Math.round((info.size * 8) / duration / 1000)} kbps`,
    Size: formatSize(info.size),
    Peak: audio && db(audio.peak) + scope,
    RMS: audio && db(audio.rms) + scope,
  };
  $('info').replaceChildren(
    ...Object.entries(rows).filter(([, value]) => value).map(([name, value]) => {
      const row = document.createElement('div');
      row.append(document.createElement('dt'), document.createElement('dd'));
      row.children[0].textContent = name;
      row.children[1].textContent = value;
      return row;
    })
  );
}

function notice(text, button, onClick, isError = false) {
  $('notice').hidden = !text;
  $('notice').classList.toggle('error', isError);
  $('noticeText').textContent = text;
  $('noticeButton').hidden = !button;
  $('noticeButton').textContent = button;
  $('noticeButton').onclick = onClick;
}

function showPreviewNotice() {
  if (audio.complete) return notice('');
  const { duration, size, approximate } = file.info;
  const total = duration ? ` of ${approximate ? '≈ ' : ''}${formatTime(duration, 0)}` : '';
  notice(`Showing only the first ${file.previewSeconds} s${total}.`, `Load all (${formatSize(size)})`, () => load(true, false));
}

// ---------------------------------------------------------------- spectrum

/** Returns power(data, start, out): adds the Hann-windowed power spectrum, 0 dB = full-scale sine. */
function makeFFT(n) {
  const m = n / 2; // n real samples are packed into an m-point complex FFT
  const re = new Float64Array(m);
  const im = new Float64Array(m);
  const frame = new Float32Array(n);
  const cos = Float64Array.from({ length: m }, (_, k) => Math.cos((2 * Math.PI * k) / n));
  const sin = Float64Array.from({ length: m }, (_, k) => -Math.sin((2 * Math.PI * k) / n));
  const hann = Float64Array.from({ length: n }, (_, k) => 0.5 - 0.5 * Math.cos((2 * Math.PI * k) / n));
  const gain = (4 / n) ** 2; // (2 / sum of the window)²
  const reversed = new Uint32Array(m);
  for (let i = 1; i < m; i++) reversed[i] = (reversed[i >> 1] >> 1) | (i & 1 ? m >> 1 : 0);

  return (data, start, out) => {
    // Outside the signal there is silence.
    frame.fill(0);
    const from = Math.max(0, start);
    const to = Math.min(data.length, start + n);
    if (to > from) frame.set(data.subarray(from, to), from - start);

    for (let i = 0; i < m; i++) {
      const j = reversed[i] * 2;
      re[i] = frame[j] * hann[j];
      im[i] = frame[j + 1] * hann[j + 1];
    }
    for (let half = 1; half < m; half *= 2) {
      const step = m / half;
      for (let k = 0; k < half; k++) {
        const wr = cos[k * step];
        const wi = sin[k * step];
        for (let a = k; a < m; a += 2 * half) {
          const b = a + half;
          const xr = re[b] * wr - im[b] * wi;
          const xi = re[b] * wi + im[b] * wr;
          re[b] = re[a] - xr;
          im[b] = im[a] - xi;
          re[a] += xr;
          im[a] += xi;
        }
      }
    }
    // Separate the spectra of the even and odd samples and join them.
    for (let k = 0; k <= m; k++) {
      const a = k % m;
      const b = (m - k) % m;
      const er = (re[a] + re[b]) / 2;
      const ei = (im[a] - im[b]) / 2;
      const or = (im[a] + im[b]) / 2;
      const oi = (re[b] - re[a]) / 2;
      const wr = k < m ? cos[k] : -1;
      const wi = k < m ? sin[k] : 0;
      const xr = er + or * wr - oi * wi;
      const xi = ei + or * wi + oi * wr;
      out[k] += (xr * xr + xi * xi) * gain;
    }
  };
}

const toMel = (hz) => 2595 * Math.log10(1 + hz / 700);
const fromMel = (mel) => 700 * (10 ** (mel / 2595) - 1);

/** Triangular filters on the HTK mel scale without area normalisation, as in torchaudio and Kaldi. */
function melBank(count, nfft, rate) {
  const hzPerBin = rate / nfft;
  const edge = (i) => fromMel((toMel(rate / 2) * i) / (count + 1)) / hzPerBin;
  return Array.from({ length: count }, (_, m) => {
    const [low, mid, high] = [edge(m), edge(m + 1), edge(m + 2)];
    let first = Math.ceil(low);
    const weights = [];
    for (let k = first; k <= high; k++) weights.push(Math.max(0, Math.min((k - low) / (mid - low), (high - k) / (high - mid))));
    if (!weights.some((w) => w > 0)) {
      // Narrower than one FFT bin: show the nearest bin rather than a black stripe.
      first = Math.round(mid);
      weights.splice(0, Infinity, 1);
    }
    return { first, weights };
  });
}

/** Vertical axis of the spectrogram: height fraction (0 = bottom) <-> frequency. */
function frequencyAxis() {
  const nyquist = audio.rate / 2;
  if (settings.scale === 'linear') return { toHz: (y) => y * nyquist, toY: (hz) => hz / nyquist };
  // Row m of the picture is centred on the centre frequency of mel band m.
  const n = Number(settings.mels);
  const top = toMel(nyquist);
  return {
    toHz: (y) => Math.max(0, fromMel((top * (y * n + 0.5)) / (n + 1))),
    toY: (hz) => ((toMel(hz) / top) * (n + 1) - 0.5) / n,
  };
}

const fftSize = () =>
  settings.fft === 'auto' ? Math.max(256, 2 ** Math.round(Math.log2(audio.rate * 0.032))) : Number(settings.fft);

/** Returns column(data, start, end, out): one pixel column in dB, top row first. */
function makeColumn(rows) {
  const nfft = fftSize();
  const power = makeFFT(nfft);
  const bins = new Float64Array(nfft / 2 + 1);
  const bands = settings.scale === 'mel' && melBank(Number(settings.mels), nfft, audio.rate);
  const count = bands ? bands.length : bins.length - 1;
  const energies = bands ? new Float64Array(count) : bins;
  // Each row shows the loudest of the bands that fall on it, or the nearest one.
  const from = new Uint32Array(rows);
  const to = new Uint32Array(rows);
  for (let y = 0; y < rows; y++) {
    const low = ((rows - 1 - y) / rows) * count;
    const high = ((rows - y) / rows) * count;
    if (bands) {
      from[y] = Math.floor(low);
      to[y] = Math.max(from[y] + 1, Math.floor(high));
    } else {
      from[y] = Math.ceil(low);
      to[y] = Math.ceil(high);
      if (to[y] <= from[y]) to[y] = (from[y] = Math.round((low + high) / 2)) + 1;
    }
  }

  return (data, start, end, out) => {
    // A column covering more than one frame averages up to 8, so the cost does not grow with the length.
    const frames = Math.min(8, Math.max(1, Math.round((end - start) / (nfft / 2))));
    bins.fill(0);
    for (let f = 0; f < frames; f++) {
      power(data, Math.round(start + ((f + 0.5) / frames) * (end - start)) - nfft / 2, bins);
    }
    if (bands) {
      bands.forEach(({ first, weights }, m) => {
        let sum = 0;
        for (let k = 0; k < weights.length; k++) sum += weights[k] * (bins[first + k] ?? 0);
        energies[m] = sum;
      });
    }
    for (let y = 0; y < rows; y++) {
      let loudest = 0;
      for (let b = from[y]; b < to[y]; b++) if (energies[b] > loudest) loudest = energies[b];
      out[y] = 10 * Math.log10(loudest / frames + 1e-14);
    }
  };
}

// ---------------------------------------------------------------- drawing

// Magma: evenly increasing lightness, so equal dB steps look equal.
const COLORS = (() => {
  const stops = [0x000004, 0x180f3d, 0x440f76, 0x721f81, 0x9e2f7f, 0xcd4071, 0xf1605d, 0xfd9668, 0xfeca8d, 0xfcfdbf];
  return Uint32Array.from({ length: 256 }, (_, i) => {
    const at = (i / 255) * (stops.length - 1);
    const s = Math.min(Math.floor(at), stops.length - 2);
    const mix = (shift) => {
      const a = (stops[s] >> shift) & 255;
      return Math.round(a + (((stops[s + 1] >> shift) & 255) - a) * (at - s));
    };
    return (255 << 24) | (mix(0) << 16) | (mix(8) << 8) | mix(16); // ABGR in memory order
  });
})();

let plots = []; // per channel: { wave, spec, levels, cols, rows, painted }
let drawJob = 0;

/** Sizes a canvas to its CSS box and returns its context, drawing in CSS pixels. */
function prepare(canvas) {
  const scale = window.devicePixelRatio || 1;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const g = canvas.getContext('2d');
  g.scale(scale, scale);
  const css = getComputedStyle(document.body);
  g.font = `11px ${css.fontFamily}`;
  return { g, scale, height, plotWidth: width - GUTTER_LEFT - GUTTER_RIGHT, css };
}

async function draw() {
  if (!audio || !$('plots').clientWidth) return;
  const job = ++drawJob;
  if (plots.length !== audio.channels.length) {
    plots.forEach((p) => (p.wave.remove(), p.spec.remove()));
    plots = audio.channels.map((_, channel) => {
      const add = (kind) => {
        const canvas = document.createElement('canvas');
        canvas.className = kind;
        canvas.dataset.channel = channel;
        $('plots').append(canvas);
        return canvas;
      };
      return { wave: add('wave'), spec: add('spec') };
    });
  }
  $('reset').disabled = view.start === 0 && view.end === audio.length;
  showPosition();
  for (const plot of plots) plot.painted = false;
  drawWaves();

  // The spectrogram is computed in slices of a few milliseconds, so the page never freezes.
  let sliceStart = performance.now();
  for (const [c, plot] of plots.entries()) {
    const { data } = audio.channels[c];
    const scale = window.devicePixelRatio || 1;
    const width = (plot.spec.clientWidth - GUTTER_LEFT - GUTTER_RIGHT) * scale;
    plot.cols = Math.max(1, Math.min(2000, Math.round(width)));
    plot.rows = Math.round((plot.spec.clientHeight - 18) * scale);
    plot.levels = new Float32Array(plot.cols * plot.rows).fill(-Infinity); // dB, column after column
    const column = makeColumn(plot.rows);
    const step = (view.end - view.start) / plot.cols;
    for (let x = 0; x < plot.cols; x++) {
      const start = view.start + x * step;
      column(data, start, start + step, plot.levels.subarray(x * plot.rows, (x + 1) * plot.rows));
      if (performance.now() - sliceStart > 12) {
        await new Promise(requestAnimationFrame);
        if (job !== drawJob) return;
        sliceStart = performance.now();
      }
    }
    paintSpec(plot);
    plot.painted = true;
  }
}

/** Smallest round number >= raw. */
function niceStep(raw) {
  const power = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 5, 10].find((s) => s * power >= raw * 0.999) * power;
}
const niceTimeStep = (raw) =>
  (raw > 10 && [15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200].find((s) => s >= raw)) || niceStep(raw);

function drawWave({ wave }, { data, min, max }, channel) {
  const { g, scale, height, plotWidth, css } = prepare(wave);
  const top = settings.fit && audio.peak ? audio.peak : 1;
  const middle = height / 2;
  const y = (value) => middle - (value / top) * (middle - 5);

  g.fillStyle = css.getPropertyValue('--vscode-descriptionForeground');
  g.textAlign = 'right';
  g.textBaseline = 'middle';
  for (const value of [top, 0, -top]) {
    g.fillText(value === 0 || top === 1 ? String(value) : value.toPrecision(2), GUTTER_LEFT - 6, Math.min(height - 6, Math.max(6, y(value))));
    g.globalAlpha = 0.25;
    g.fillRect(GUTTER_LEFT, y(value), plotWidth, 1);
    g.globalAlpha = 1;
  }
  if (audio.channels.length > 1) {
    g.textAlign = 'left';
    g.fillText(`Ch ${channel + 1}`, GUTTER_LEFT + plotWidth + 6, middle);
  }

  g.strokeStyle = g.fillStyle = css.getPropertyValue('--vscode-charts-blue') || '#3794ff';
  const cols = Math.round(plotWidth * scale);
  const step = (view.end - view.start) / cols;
  g.beginPath();
  g.rect(GUTTER_LEFT, 0, plotWidth, height);
  g.clip();
  if (step < 1) {
    g.beginPath();
    for (let i = Math.floor(view.start); i <= Math.min(view.end + 1, data.length - 1); i++) {
      g.lineTo(GUTTER_LEFT + (i - view.start) / step / scale, y(data[i]));
    }
    g.stroke();
    return;
  }
  for (let x = 0; x < cols; x++) {
    let lo = Infinity;
    let hi = -Infinity;
    const from = Math.floor(view.start + x * step);
    const to = Math.min(data.length - 1, Math.floor(view.start + (x + 1) * step)); // shared with the next column
    if (step >= 2 * BLOCK) {
      for (let b = Math.floor(from / BLOCK); b <= Math.floor(to / BLOCK); b++) {
        lo = Math.min(lo, min[b]);
        hi = Math.max(hi, max[b]);
      }
    } else {
      for (let i = from; i <= to; i++) {
        if (data[i] < lo) lo = data[i];
        if (data[i] > hi) hi = data[i];
      }
    }
    g.fillRect(GUTTER_LEFT + x / scale, y(hi), 1 / scale, Math.max(1 / scale, y(lo) - y(hi)));
  }
}

const drawWaves = () => plots.forEach((plot, c) => drawWave(plot, audio.channels[c], c));
// A spectrogram still being computed is painted with the current settings anyway.
const recolour = () => plots.forEach((plot) => plot.painted && paintSpec(plot));

/** Colours the stored dB values. Changing the dB range only repeats this step. */
function paintSpec({ spec, levels, cols, rows }) {
  const { g, height, plotWidth, css } = prepare(spec);
  const plotHeight = height - 18;
  const image = new ImageData(cols, rows);
  const pixels = new Uint32Array(image.data.buffer);
  const { dbMin, dbMax } = settings;
  const factor = 255 / (dbMax - dbMin);
  for (let x = 0, i = 0; x < cols; x++) {
    for (let y = 0; y < rows; y++, i++) {
      pixels[y * cols + x] = COLORS[Math.max(0, Math.min(255, Math.round((levels[i] - dbMin) * factor)))];
    }
  }
  const picture = new OffscreenCanvas(cols, rows);
  picture.getContext('2d').putImageData(image, 0, 0);
  g.imageSmoothingEnabled = false;
  g.drawImage(picture, GUTTER_LEFT, 0, plotWidth, plotHeight);

  const text = css.getPropertyValue('--vscode-descriptionForeground');
  g.fillStyle = text;
  g.textBaseline = 'middle';

  // Frequency
  g.textAlign = 'right';
  const { toY } = frequencyAxis();
  const nyquist = audio.rate / 2;
  const linear = settings.scale === 'linear';
  const step = niceStep(nyquist / 6);
  const ticks = linear
    ? Array.from({ length: Math.floor(nyquist / step) + 1 }, (_, i) => i * step)
    : [100, 250, 500, 1000, 2000, 4000, 8000, 16000, 32000].filter((hz) => hz <= nyquist);
  for (const hz of ticks) {
    const y = plotHeight * (1 - toY(hz));
    if (y < 0 || y > plotHeight) continue;
    g.fillText(hz >= 1000 ? `${hz / 1000}k` : String(hz), GUTTER_LEFT - 6, Math.max(6, y));
    g.fillRect(GUTTER_LEFT - 4, Math.min(plotHeight - 1, y), 4, 1);
  }

  // Time
  g.textAlign = 'center';
  const from = view.start / audio.rate;
  const to = view.end / audio.rate;
  const timeStep = niceTimeStep(((to - from) * 90) / plotWidth);
  const digits = Math.max(0, -Math.floor(Math.log10(timeStep) + 1e-9));
  for (let i = Math.ceil(from / timeStep); i * timeStep <= to; i++) {
    const x = GUTTER_LEFT + ((i * timeStep - from) / (to - from)) * plotWidth;
    g.fillRect(x, plotHeight, 1, 4);
    const label = formatTime(i * timeStep, digits);
    const inset = g.measureText(label).width / 2 + 3; // keeps the first label clear of the cursor
    g.fillText(label, Math.max(x, GUTTER_LEFT + inset), plotHeight + 11);
  }

  // Colour bar
  const barX = GUTTER_LEFT + plotWidth + 6;
  for (let y = 0; y < plotHeight; y++) {
    g.fillStyle = `#${COLORS[Math.round(255 * (1 - y / plotHeight))].toString(16).slice(2).match(/../g).reverse().join('')}`;
    g.fillRect(barX, y, 8, 1.5);
  }
  g.fillStyle = text;
  g.textAlign = 'left';
  const dbStep = niceStep((dbMax - dbMin) / 6);
  for (let value = Math.floor(dbMax / dbStep) * dbStep; value >= dbMin; value -= dbStep) {
    const y = (plotHeight * (dbMax - value)) / (dbMax - dbMin);
    g.fillText(String(Number(value.toFixed(2))).replace('-', '−'), barX + 11, Math.min(plotHeight - 5, Math.max(6, y)));
  }
}

// ---------------------------------------------------------------- playback

let context; // AudioContext at the file's rate, created on first play
let volume; // GainNode
let playing; // { node, startedAt, from, to }
let position = 0; // in samples

const playhead = () =>
  playing ? Math.min(playing.to, playing.from + (context.currentTime - playing.startedAt) * audio.rate) : position;

function play() {
  if (context?.sampleRate !== audio.rate) {
    // Matching rates leave resampling to the browser's output stage, which does it properly.
    context?.close();
    context = new AudioContext({ sampleRate: audio.rate });
    volume = context.createGain();
    volume.connect(context.destination);
  }
  volume.gain.value = settings.volume;
  context.resume();
  // Plays what is visible: from the cursor to the right edge.
  if (position < view.start || position >= view.end - 1) position = view.start;
  const node = context.createBufferSource();
  node.buffer = audio.buffer;
  node.connect(volume);
  node.start(0, position / audio.rate, (view.end - position) / audio.rate);
  node.onended = () => {
    position = view.start;
    playing = undefined;
    afterStop();
  };
  playing = { node, startedAt: context.currentTime, from: position, to: view.end };
  $('play').textContent = '⏸';
  requestAnimationFrame(follow);
}

function pause() {
  if (!playing) return;
  position = playhead();
  playing.node.onended = null;
  playing.node.stop();
  playing = undefined;
  afterStop();
}

function afterStop() {
  // Releases the audio device, once the last samples have been heard.
  setTimeout(() => playing || context.suspend(), 300);
  $('play').textContent = '▶';
  showPosition();
}

function follow() {
  if (!playing) return;
  showPosition();
  requestAnimationFrame(follow);
}

function seek(sample) {
  const wasPlaying = Boolean(playing);
  pause();
  position = Math.max(0, Math.min(audio.length - 1, sample));
  if (wasPlaying) play();
  showPosition();
}

function showPosition() {
  const at = playhead();
  $('time').textContent = `${formatTime(at / audio.rate)} / ${formatTime(audio.length / audio.rate)}`;
  const visible = at >= view.start && at <= view.end;
  $('cursor').hidden = !visible;
  const plotWidth = $('plots').clientWidth - GUTTER_LEFT - GUTTER_RIGHT;
  if (visible) $('cursor').style.transform = `translateX(${GUTTER_LEFT + ((at - view.start) / (view.end - view.start)) * plotWidth}px)`;
}

const toggle = () => audio && (playing ? pause() : play());

// ---------------------------------------------------------------- controls

function showSettings() {
  for (const key of ['scale', 'mels', 'fft', 'dbMin', 'dbMax', 'volume']) $(key).value = settings[key];
  $('fit').checked = settings.fit;
  $('melsLabel').hidden = settings.scale !== 'mel';
}

function change(key, value, redraw) {
  settings[key] = value;
  showSettings();
  request('save', { settings }); // the next file opens with the same settings
  redraw?.();
}
for (const key of ['scale', 'mels', 'fft']) $(key).onchange = (e) => change(key, e.target.value, draw);
for (const key of ['dbMin', 'dbMax']) {
  $(key).onchange = (e) => {
    const value = e.target.valueAsNumber;
    const valid = key === 'dbMin' ? value < settings.dbMax : value > settings.dbMin;
    if (valid) change(key, value, recolour);
    else showSettings();
  };
}
$('fit').onchange = (e) => change('fit', e.target.checked, drawWaves);
$('volume').oninput = (e) => volume && (volume.gain.value = e.target.valueAsNumber);
$('volume').onchange = (e) => change('volume', e.target.valueAsNumber);
$('play').onclick = toggle;
$('reset').onclick = () => zoom(0, audio.length);
for (const button of document.querySelectorAll('button')) button.addEventListener('click', () => button.blur());
document.addEventListener('keydown', (e) => {
  if (e.code !== 'Space' || e.target.closest('select, button, input[type=number], input[type=checkbox]')) return;
  e.preventDefault();
  toggle();
});

function zoom(start, end) {
  if (end - start < 16) return;
  pause();
  view = { start, end };
  if (position < start || position >= end) position = start;
  draw();
}

// Click: seek. Drag: zoom into the range. Right-click: show everything.
const sampleAt = (e) => {
  const box = $('plots').getBoundingClientRect();
  const x = (e.clientX - box.left - GUTTER_LEFT) / (box.width - GUTTER_LEFT - GUTTER_RIGHT);
  return view.start + Math.max(0, Math.min(1, x)) * (view.end - view.start);
};
let drag;
$('plots').addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || !audio) return;
  drag = { x: e.clientX, sample: sampleAt(e) };
  $('plots').setPointerCapture(e.pointerId);
});
$('plots').addEventListener('pointermove', (e) => {
  if (!audio) return;
  if (!drag) return hover(e);
  const box = $('plots').getBoundingClientRect();
  const clamp = (x) => Math.max(GUTTER_LEFT, Math.min(box.width - GUTTER_RIGHT, x - box.left));
  const [a, b] = [clamp(drag.x), clamp(e.clientX)].sort((p, q) => p - q);
  $('selection').hidden = b - a < 4;
  $('selection').style.left = `${a}px`;
  $('selection').style.width = `${b - a}px`;
  const [from, to] = [drag.sample, sampleAt(e)].sort((p, q) => p - q);
  $('readout').textContent = `${formatTime(from / audio.rate)} – ${formatTime(to / audio.rate)} (${formatTime((to - from) / audio.rate)})`;
});
$('plots').addEventListener('pointerup', (e) => {
  if (!drag) return;
  const { sample } = drag;
  const isDrag = !$('selection').hidden;
  drag = undefined;
  $('selection').hidden = true;
  if (!isDrag) return seek(sampleAt(e));
  const [from, to] = [sample, sampleAt(e)].sort((a, b) => a - b);
  zoom(Math.round(from), Math.round(to));
});
$('plots').addEventListener('pointercancel', () => {
  drag = undefined;
  $('selection').hidden = true;
});
$('plots').addEventListener('pointerleave', () => ($('readout').textContent = ''));
$('plots').addEventListener('contextmenu', (e) => {
  e.preventDefault();
  if (audio) zoom(0, audio.length);
});

function hover(e) {
  const channel = e.target.dataset?.channel;
  if (channel === undefined) return;
  const sample = sampleAt(e);
  const parts = [formatTime(sample / audio.rate)];
  const plot = plots[channel];
  if (e.target === plot.spec && plot.levels) {
    const y = e.offsetY / (plot.spec.clientHeight - 18);
    if (y >= 0 && y < 1) {
      const col = Math.min(plot.cols - 1, Math.floor(((sample - view.start) / (view.end - view.start)) * plot.cols));
      const level = plot.levels[col * plot.rows + Math.floor(y * plot.rows)];
      parts.push(`${Math.round(frequencyAxis().toHz(1 - y))} Hz`, `${level.toFixed(1).replace('-', '−')} dB`);
    }
  } else if (e.target === plot.wave) {
    const value = audio.channels[channel].data[Math.min(audio.length - 1, Math.round(sample))];
    parts.push(value.toFixed(4).replace('-', '−'));
  }
  $('readout').textContent = parts.join('   ');
}

// ---------------------------------------------------------------- start

let lastWidth = 0;
let resizeTimer;
new ResizeObserver(([{ contentRect }]) => {
  if (contentRect.width === lastWidth) return;
  lastWidth = contentRect.width;
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(draw, 100);
}).observe($('plots'));
new MutationObserver(draw).observe(document.body, { attributes: true, attributeFilter: ['class'] }); // theme

load(false, true);
