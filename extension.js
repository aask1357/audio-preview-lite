'use strict';
// Extension host side: reads byte ranges of the file and hands them to the webview.
// Decoding, analysis and drawing happen in media/viewer.js. ffmpeg only runs for files that
// the webview turns out to be unable to decode.
const vscode = require('vscode');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { probe } = require('./probe');

const SETTINGS_KEY = 'viewerSettings';

function activate(context) {
  const provider = {
    openCustomDocument: (uri) => ({ uri, dispose() {} }),
    resolveCustomEditor: (document, panel) => openViewer(context, document.uri, panel),
  };
  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider('audioPreviewLite.viewer', provider, {
      supportsMultipleEditorsPerDocument: true,
      // Keeps playback and the loaded audio when switching tabs, e.g. to compare two files.
      webviewOptions: { retainContextWhenHidden: true },
    })
  );
}

/** Random access to a file: { size, read(pos, len) -> Uint8Array, close() } */
async function openSource(uri) {
  if (uri.scheme !== 'file') {
    // Virtual files (e.g. the git side of a diff) offer no partial reads.
    const data = await vscode.workspace.fs.readFile(uri);
    return { size: data.length, read: async (pos, len) => data.slice(pos, pos + len), close() {} };
  }
  const handle = await fs.promises.open(uri.fsPath, 'r');
  const { size } = await handle.stat();
  return {
    size,
    async read(pos, len) {
      const out = new Uint8Array(Math.max(0, Math.min(len, size - pos)));
      let n = 0;
      while (n < out.length) {
        const { bytesRead } = await handle.read(out, n, out.length - n, pos + n);
        if (!bytesRead) return out.slice(0, n);
        n += bytesRead;
      }
      return out;
    },
    close: () => handle.close().catch(() => {}),
  };
}

/**
 * Converts a file to 16-bit FLAC, which every VS Code can decode, or only its first `seconds`.
 * next() returns the following piece of the stream, empty at the end. ffmpeg waits while nobody
 * asks for more, so neither side has to hold a long file in memory.
 */
function convert(file, seconds) {
  const program = vscode.workspace.getConfiguration('audioPreviewLite').get('ffmpegPath') || 'ffmpeg';
  const limit = seconds ? ['-t', String(seconds)] : [];
  const args = ['-v', 'error', '-nostdin', ...limit, '-i', file, '-map', '0:a:0', '-c:a', 'flac', '-sample_fmt', 's16', '-f', 'flac', '-'];
  const child = spawn(program, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let log = '';
  child.stderr.on('data', (data) => (log = (log + data).slice(-300)));
  const finished = new Promise((resolve, reject) => {
    child.on('error', (error) =>
      reject(
        new Error(
          error.code === 'ENOENT'
            ? `"${program}" was not found. Install ffmpeg on the machine that holds the file, or set audioPreviewLite.ffmpegPath.`
            : error.message
        )
      )
    );
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(log.trim() || `it stopped with code ${code}`))));
  });
  finished.catch(() => {}); // reported by next()
  const output = child.stdout[Symbol.asyncIterator]();
  return {
    // A plain SIGTERM would not do: ffmpeg then tries to finish writing to a pipe nobody reads.
    kill: () => child.kill('SIGKILL'),
    async next() {
      const parts = [];
      for (let size = 0; size < 4 << 20; ) {
        const { value, done } = await output.next().catch(() => ({ done: true }));
        if (done) {
          await finished;
          break;
        }
        parts.push(value);
        size += value.length;
      }
      return new Uint8Array(Buffer.concat(parts));
    },
  };
}

function openViewer(context, uri, panel) {
  const { webview } = panel;
  const media = vscode.Uri.joinPath(context.extensionUri, 'media');
  let source, audio;
  let conversion; // { job, kill, next } of the running ffmpeg
  let disposed = false;

  const handlers = {
    async open() {
      source?.close();
      source = undefined;
      const opened = await openSource(uri);
      if (disposed) return opened.close();
      source = opened;
      audio = await probe(source);
      return {
        info: { ...audio.info, size: source.size },
        pcm: audio.pcm,
        settings: context.globalState.get(SETTINGS_KEY, {}),
        previewSeconds: vscode.workspace.getConfiguration('audioPreviewLite').get('previewSeconds', 20),
      };
    },
    read: ({ pos, len }) => source.read(pos, len),
    head: ({ seconds }) => audio.head(seconds),
    convert({ id, seconds }) {
      if (uri.scheme !== 'file') throw new Error('it needs a file on disk');
      conversion?.kill();
      conversion = { job: id, ...convert(uri.fsPath, seconds) };
      return id;
    },
    converted: ({ job }) => (conversion?.job === job ? conversion.next() : new Uint8Array()),
    stopConversion: ({ job }) => conversion?.job === job && conversion.kill(),
    save: ({ settings }) => context.globalState.update(SETTINGS_KEY, settings),
  };

  webview.options = { enableScripts: true, localResourceRoots: [media] };
  webview.onDidReceiveMessage(async (message) => {
    let reply;
    try {
      reply = { id: message.id, result: await handlers[message.type](message) };
    } catch (error) {
      reply = { id: message.id, error: error.message };
    }
    if (!disposed) webview.postMessage(reply);
  });
  webview.html = html(webview, media);

  // A 2 s stat poll of this one file. Unlike a directory watcher it stays cheap in folders
  // with millions of files, and it survives the file being replaced.
  const onStat = (now, before) => {
    if (now.size && (now.mtimeMs !== before.mtimeMs || now.size !== before.size)) {
      webview.postMessage({ type: 'changed' });
    }
  };
  if (uri.scheme === 'file') fs.watchFile(uri.fsPath, { interval: 2000, persistent: false }, onStat);

  panel.onDidDispose(() => {
    disposed = true;
    fs.unwatchFile(uri.fsPath, onStat);
    source?.close();
    conversion?.kill();
  });
}

function html(webview, media) {
  const nonce = crypto.randomBytes(16).toString('hex');
  const url = (name) => webview.asWebviewUri(vscode.Uri.joinPath(media, name));
  const options = (values, unit = '') => values.map((v) => `<option value="${v}">${v}${unit}</option>`).join('');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${url('viewer.css')}">
</head>
<body>
<dl id="info"></dl>
<div id="bar" hidden>
  <button id="play" title="Play / pause (Space)">▶</button>
  <span id="time"></span>
  <label title="Volume">🔊 <input id="volume" type="range" min="0" max="1" step="0.01"></label>
  <label>Scale <select id="scale"><option value="linear">Linear</option><option value="mel">Mel</option></select></label>
  <label id="melsLabel">Bands <select id="mels">${options([40, 64, 80, 128, 256])}</select></label>
  <label>FFT <select id="fft"><option value="auto">Auto</option>${options([256, 512, 1024, 2048, 4096])}</select></label>
  <label title="Colour range of the spectrogram. 0 dB is a full-scale sine.">dB <input id="dbMin" type="number" step="5"> to <input id="dbMax" type="number" step="5"></label>
  <label title="Scale the waveform to its own peak"><input id="fit" type="checkbox"> Fit waveform</label>
  <button id="reset" title="Show everything (right-click on a graph)" disabled>Reset zoom</button>
  <span id="readout"></span>
</div>
<div id="notice" hidden><span id="noticeText"></span> <button id="noticeButton"></button></div>
<div id="plots"><div id="selection" hidden></div><div id="cursor" hidden></div></div>
<script nonce="${nonce}" src="${url('viewer.js')}"></script>
</body>
</html>`;
}

module.exports = { activate };
