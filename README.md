<p align="center">
  <img src="docs/hero-banner.jpg" alt="Collegerama Video Downloader Banner" width="100%" />
</p>

# Collegerama Video Downloader

A Manifest V3 Chrome extension that automatically downloads TU Delft Collegerama lectures with **muxed video and audio** as `.mp4` files—directly in your browser with zero external tools or FFmpeg required.

## Highlights

- **Batch Lecture Detection** — Automatically detects all lectures listed on a Collegerama course or presentation page (with API fallback for catalogue folders).
- **Video + Audio Muxing in Pure JS** — Downloads Mediasite HLS (`m3u8-aapl-isoff`) / DASH (`mpd-time-csf`) fragments concurrently and combines the highest-quality video stream(s) with the `PlaybackAudioSource` audio track into playable `.mp4` files.
- **Multi-Stream Support** — Captures all available camera/slides streams for each lecture and pairs every stream with audio.
- **Background Download Queue** — Tracks per-lecture progress, fragment counts, and cancellation in a dedicated queue tab so closing the popup never interrupts downloads.
- **Organized Output** — Automatically saves files into `Downloads/Collegerama/<Course>/`.

---

## Screenshots

### 1. Select Lectures from the Extension Popup

Click the toolbar icon on any course or lecture page on `collegeramavideoportal.tudelft.nl` to inspect all available lectures and choose which ones to download:

<p align="center">
  <img src="docs/popup-preview.jpg" alt="Collegerama Downloader Extension Popup" width="85%" />
</p>

### 2. Track Live Progress in the Download Queue

A dedicated **Download Queue** tab opens automatically, showing live fragment progress, multi-stream status, and saved destinations:

<p align="center">
  <img src="docs/queue-preview.jpg" alt="Collegerama Download Queue Tab" width="90%" />
</p>

---

## How It Works

<p align="center">
  <img src="docs/how-it-works.jpg" alt="How Collegerama Video Downloader Works" width="100%" />
</p>

1. **Scan Page** — Reads all `/presentation/` links (and active Mediasite iframe) on the page along with your active OIDC `access_token` from browser storage.
2. **Fetch Streams** — Requests a fresh authorization ticket per lecture from the Collegerama API, queries Mediasite's `GetPlayerOptions`, and parses the HLS/DASH manifests for the highest-resolution video tracks and `PlaybackAudioSource` audio track.
3. **Pure-JS Muxing** — Downloads fragmented MP4 (`isoff`) segments concurrently and remuxes video (`track_ID = 1`) and audio (`track_ID = 2`) boxes (`ftyp`, `moov`, `moof`, `mdat`) directly in JavaScript.
4. **Save MP4s** — Uses Chrome's `downloads` API to write each completed `.mp4` straight into `Downloads/Collegerama/<Course>/`.

---

## Installation

1. Clone or download this repository:
   ```bash
   git clone https://github.com/denk1k/collegerama-downloader.git
   ```
2. Open `chrome://extensions` in Google Chrome.
3. Enable **Developer mode** (toggle in the top-right corner).
4. Click **Load unpacked** and select the `collegerama-downloader` folder.

## Usage

1. Sign in and open any course or lecture page on `https://collegeramavideoportal.tudelft.nl`.
2. Click the **Collegerama Video Downloader** icon in your Chrome toolbar.
3. Select the lectures you want (all are checked by default) and click **Download**.
4. Keep the **Collegerama Download Queue** tab open while lectures download, mux, and save to `Downloads/Collegerama/<Course>/`.

## Project Structure

| File | Purpose |
| --- | --- |
| `manifest.json` | Manifest V3 permissions and extension metadata |
| `popup.html` / `popup.js` | Toolbar popup UI and active-tab lecture scanner |
| `background.js` | Service worker that queues jobs and opens/focuses the queue tab |
| `downloader.html` / `downloader.js` | Queue UI, HLS/DASH manifest parser, concurrent fragment fetcher, and pure-JS fMP4 muxer |
| `icons/` | Toolbar and extension icons (`16px`, `48px`, `128px`) |
| `docs/` | README banner, UI screenshots, and architecture diagram |
