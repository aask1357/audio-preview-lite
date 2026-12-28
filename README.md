# Audio Preview Lite

Play audio and see its waveform and spectrogram in VS Code and code-server. No dependencies, under 30 kB.

![Waveform and dB spectrogram](https://raw.githubusercontent.com/aask1357/audio-preview-lite/main/images/linear.png)

Mel scale, zoomed in:

![Mel spectrogram](https://raw.githubusercontent.com/aask1357/audio-preview-lite/main/images/mel.png)

- Long files open with their first 20 s; *Load all* loads the rest.
- Click to seek, drag to zoom, right-click to reset, Space to play or pause.
- Formats: wav, flac, mp3, ogg, opus, m4a, aac, sph. Desktop VS Code needs `ffmpeg` for opus, m4a and aac.
- To use another `ffmpeg`, set `audioPreviewLite.ffmpegPath` to its full path in Settings. In code-server or over SSH, set it in the *Remote* tab; the *User* tab doesn't show it.

## Install

```sh
git clone https://github.com/aask1357/audio-preview-lite.git
cd audio-preview-lite
python3 pack.py
code --install-extension audio-preview-lite-0.2.0.vsix  # or code-server
```

Then reload the window.

## License

[MIT](LICENSE). The screenshots show a [LibriSpeech](https://www.openslr.org/12) recording (CC BY 4.0).
