const MEDIASITE_ROOT = 'https://collegerama.tudelft.nl/Mediasite';
const PORTAL_API = 'https://collegeramavideoportal.tudelft.nl/api/v1';
const CONCURRENCY = 6;

const queueEl = document.getElementById('queue');
const emptyEl = document.getElementById('empty');

const tasks = [];
const activeBlobUrls = new Map();
let isRunning = false;
let currentAbort = null;

chrome.downloads.onChanged.addListener((delta) => {
  if (!delta.state) return;
  if (delta.state.current === 'complete' || delta.state.current === 'interrupted') {
    const url = activeBlobUrls.get(delta.id);
    if (url) {
      URL.revokeObjectURL(url);
      activeBlobUrls.delete(delta.id);
    }
  }
});

document.getElementById('clearDoneBtn').addEventListener('click', () => {
  for (let i = tasks.length - 1; i >= 0; i--) {
    if (tasks[i].status === 'done' || tasks[i].status === 'error' || tasks[i].status === 'cancelled') {
      tasks[i].card.remove();
      tasks.splice(i, 1);
    }
  }
  emptyEl.style.display = tasks.length ? 'none' : 'block';
});

document.getElementById('cancelAllBtn').addEventListener('click', () => {
  if (currentAbort) currentAbort.abort();
  for (const t of tasks) {
    if (t.status === 'queued' || t.status === 'active') {
      setTaskState(t, 'cancelled', 'Cancelled', 'Cancelled by user');
    }
  }
});

function sanitize(s) {
  return (s || 'collegerama_video')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
}

function createTaskCard(task) {
  const card = document.createElement('div');
  card.className = 'card';
  card.innerHTML = `
    <div class="row">
      <div>
        <div class="title"></div>
        <div class="course"></div>
      </div>
      <div class="badge">Queued</div>
    </div>
    <progress max="100" value="0"></progress>
    <div class="detail">Waiting in queue...</div>
  `;
  card.querySelector('.title').textContent = task.title || task.id;
  card.querySelector('.course').textContent = task.courseTitle || 'Collegerama';
  task.card = card;
  task.badgeEl = card.querySelector('.badge');
  task.progressEl = card.querySelector('progress');
  task.detailEl = card.querySelector('.detail');
  queueEl.appendChild(card);
  emptyEl.style.display = 'none';
}

function setTaskState(task, status, badgeText, detailText, pct = null) {
  task.status = status;
  task.badgeEl.textContent = badgeText;
  task.badgeEl.className = `badge ${status === 'done' ? 'done' : status === 'error' ? 'error' : status === 'active' ? 'active' : ''}`;
  task.detailEl.textContent = detailText;
  task.detailEl.className = `detail ${status === 'error' ? 'error' : ''}`;
  if (pct !== null) task.progressEl.value = pct;
}

// ---------- Pure-JS fMP4 Muxer ----------
function parseBoxes(u8, start = 0, end = u8.length) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const boxes = [];
  let pos = start;
  while (pos + 8 <= end) {
    let size = dv.getUint32(pos);
    const type = String.fromCharCode(u8[pos + 4], u8[pos + 5], u8[pos + 6], u8[pos + 7]);
    let headerSize = 8;
    if (size === 1) {
      if (pos + 16 > end) break;
      size = Number(dv.getBigUint64(pos + 8));
      headerSize = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < headerSize || pos + size > end) break;
    boxes.push({
      type,
      start: pos,
      headerSize,
      payloadStart: pos + headerSize,
      end: pos + size,
      data: u8.subarray(pos, pos + size),
    });
    pos += size;
  }
  return boxes;
}

function makeBox(type, parts) {
  let total = 8;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, total);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  let off = 8;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function cloneU8(u8) {
  return new Uint8Array(u8);
}

function patchTrackIdInTrak(trakU8, newTrackId) {
  const out = cloneU8(trakU8);
  const dv = new DataView(out.buffer);
  for (const b of parseBoxes(out, 8, out.length)) {
    if (b.type === 'tkhd') {
      const ver = out[b.payloadStart];
      dv.setUint32(b.payloadStart + (ver === 1 ? 20 : 12), newTrackId);
    }
  }
  return out;
}

function patchTrexTrackId(trexU8, newTrackId) {
  const out = cloneU8(trexU8);
  const dv = new DataView(out.buffer);
  dv.setUint32(8 + 4, newTrackId);
  return out;
}

function patchMvhdNextTrackId(mvhdU8, nextId) {
  const out = cloneU8(mvhdU8);
  const dv = new DataView(out.buffer);
  const ver = out[8];
  dv.setUint32(8 + (ver === 1 ? 108 : 96), nextId);
  return out;
}

function muxFmp4(videoTrack, audioTrack) {
  if (!audioTrack) {
    return new Blob([videoTrack.init, ...videoTrack.segments.map((s) => s.data)], {
      type: 'video/mp4',
    });
  }
  if (!videoTrack) {
    return new Blob([audioTrack.init, ...audioTrack.segments.map((s) => s.data)], {
      type: 'audio/mp4',
    });
  }

  const vTop = parseBoxes(videoTrack.init);
  const aTop = parseBoxes(audioTrack.init);

  const ftypBox = vTop.find((b) => b.type === 'ftyp')?.data;
  const ftyp = ftypBox
    ? cloneU8(ftypBox)
    : makeBox('ftyp', [
        new TextEncoder().encode('isom\x00\x00\x02\x00isomiso5iso6mp41'),
      ]);

  const vMoov = vTop.find((b) => b.type === 'moov');
  const aMoov = aTop.find((b) => b.type === 'moov');
  if (!vMoov || !aMoov) throw new Error('Missing moov in init segment');

  const vKids = parseBoxes(videoTrack.init, vMoov.payloadStart, vMoov.end);
  const aKids = parseBoxes(audioTrack.init, aMoov.payloadStart, aMoov.end);

  const mvhd = patchMvhdNextTrackId(vKids.find((b) => b.type === 'mvhd').data, 3);
  const vTrak = patchTrackIdInTrak(vKids.find((b) => b.type === 'trak').data, 1);
  const aTrak = patchTrackIdInTrak(aKids.find((b) => b.type === 'trak').data, 2);

  const vMvex = vKids.find((b) => b.type === 'mvex');
  const aMvex = aKids.find((b) => b.type === 'mvex');
  const mvexParts = [];
  if (vMvex) {
    for (const b of parseBoxes(videoTrack.init, vMvex.payloadStart, vMvex.end)) {
      if (b.type === 'mehd') mvexParts.push(cloneU8(b.data));
      else if (b.type === 'trex') mvexParts.push(patchTrexTrackId(b.data, 1));
    }
  }
  if (aMvex) {
    for (const b of parseBoxes(audioTrack.init, aMvex.payloadStart, aMvex.end)) {
      if (b.type === 'trex') mvexParts.push(patchTrexTrackId(b.data, 2));
    }
  }
  const newMoov = makeBox('moov', [mvhd, vTrak, aTrak, makeBox('mvex', mvexParts)]);

  const outParts = [ftyp, newMoov];
  let fileOffset = ftyp.length + newMoov.length;
  let seq = 1;

  const allSegs = [
    ...videoTrack.segments.map((s) => ({ ...s, trackId: 1 })),
    ...audioTrack.segments.map((s) => ({ ...s, trackId: 2 })),
  ].sort((a, b) => a.timeSec - b.timeSec);

  for (const seg of allSegs) {
    const boxes = parseBoxes(seg.data);
    for (let i = 0; i < boxes.length; i++) {
      if (boxes[i].type !== 'moof') continue;
      const mdatBox = boxes[i + 1];
      if (!mdatBox || mdatBox.type !== 'mdat') continue;

      const moof = cloneU8(boxes[i].data);
      const mdat = cloneU8(mdatBox.data);
      const dv = new DataView(moof.buffer);

      for (const child of parseBoxes(moof, 8, moof.length)) {
        if (child.type === 'mfhd') {
          dv.setUint32(child.payloadStart + 4, seq++);
        } else if (child.type === 'traf') {
          for (const tb of parseBoxes(moof, child.payloadStart, child.end)) {
            if (tb.type === 'tfhd') {
              const flags =
                (moof[tb.payloadStart + 1] << 16) |
                (moof[tb.payloadStart + 2] << 8) |
                moof[tb.payloadStart + 3];
              dv.setUint32(tb.payloadStart + 4, seg.trackId);
              if (flags & 0x000001) {
                dv.setBigUint64(tb.payloadStart + 8, BigInt(fileOffset));
              } else if (!(flags & 0x020000)) {
                moof[tb.payloadStart + 1] |= 0x02;
              }
            }
          }
        }
      }

      outParts.push(moof, mdat);
      fileOffset += moof.length + mdat.length;
      i++;
    }
  }

  return new Blob(outParts, { type: 'video/mp4' });
}

// ---------- HLS (m3u8-aapl-isoff) Parser ----------
function parseHlsAttrs(str) {
  const attrs = {};
  const re = /([A-Z0-9-]+)=("([^"]*)"|([^,]*))/g;
  let m;
  while ((m = re.exec(str))) {
    attrs[m[1]] = m[3] !== undefined ? m[3] : m[4];
  }
  return attrs;
}

async function parseHlsMedia(playlistUrl, signal) {
  const res = await fetch(playlistUrl, { signal });
  if (!res.ok) throw new Error(`M3U8 HTTP ${res.status}`);
  const lines = (await res.text())
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  let initUrl = null;
  const segUrls = [];
  let timeSec = 0;
  let nextDur = 0;

  for (const line of lines) {
    if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseHlsAttrs(line.slice('#EXT-X-MAP:'.length));
      if (attrs.URI) initUrl = new URL(attrs.URI, playlistUrl).href;
    } else if (line.startsWith('#EXTINF:')) {
      nextDur = parseFloat(line.slice('#EXTINF:'.length).split(',')[0]) || 0;
    } else if (!line.startsWith('#')) {
      segUrls.push({ url: new URL(line, playlistUrl).href, timeSec });
      timeSec += nextDur;
      nextDur = 0;
    }
  }
  return initUrl && segUrls.length ? { initUrl, segUrls } : null;
}

async function parseHlsMaster(masterUrl, signal) {
  const res = await fetch(masterUrl, { signal });
  if (!res.ok) throw new Error(`Master M3U8 HTTP ${res.status}`);
  const lines = (await res.text())
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (!lines.some((l) => l.startsWith('#EXT-X-STREAM-INF:'))) {
    const media = await parseHlsMedia(masterUrl, signal);
    if (!media) return { videoTrack: null, audioTrack: null };
    const isAudioOnly = /Fragments\(audio=/i.test(media.initUrl);
    return isAudioOnly
      ? { videoTrack: null, audioTrack: media }
      : { videoTrack: media, audioTrack: null };
  }

  const audioUrls = [];
  const videoVariants = [];
  const audioOnlyVariants = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('#EXT-X-MEDIA:')) {
      const attrs = parseHlsAttrs(line.slice('#EXT-X-MEDIA:'.length));
      if (attrs.TYPE === 'AUDIO' && attrs.URI) {
        audioUrls.push({
          url: new URL(attrs.URI, masterUrl).href,
          isDefault: attrs.DEFAULT === 'YES',
        });
      }
    } else if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const attrs = parseHlsAttrs(line.slice('#EXT-X-STREAM-INF:'.length));
      let nextUrl = null;
      for (let j = i + 1; j < lines.length; j++) {
        if (!lines[j].startsWith('#')) {
          nextUrl = new URL(lines[j], masterUrl).href;
          i = j;
          break;
        }
      }
      if (!nextUrl) continue;
      const bw = Number(attrs.BANDWIDTH || 0);
      const resMatch = (attrs.RESOLUTION || '').match(/(\d+)x(\d+)/);
      const height = resMatch ? Number(resMatch[2]) : 0;
      const codecs = (attrs.CODECS || '').toLowerCase();
      if (!height && codecs && !/(avc|hvc|hev|vp0?9|av01)/.test(codecs)) {
        audioOnlyVariants.push({ url: nextUrl, bw });
      } else {
        videoVariants.push({ url: nextUrl, height, bw });
      }
    }
  }

  videoVariants.sort((a, b) => b.height - a.height || b.bw - a.bw);
  audioOnlyVariants.sort((a, b) => b.bw - a.bw);
  audioUrls.sort((a, b) => Number(b.isDefault) - Number(a.isDefault));

  const videoTrack = videoVariants.length ? await parseHlsMedia(videoVariants[0].url, signal) : null;
  const chosenAudioUrl = audioUrls[0]?.url || audioOnlyVariants[0]?.url;
  const audioTrack = chosenAudioUrl ? await parseHlsMedia(chosenAudioUrl, signal) : null;

  return { videoTrack, audioTrack };
}

// ---------- DASH Fallback Parser ----------
function parseIsoDurationSec(iso) {
  if (!iso) return 0;
  const m = iso.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?/);
  if (!m) return 0;
  return Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0);
}

function fillTemplate(tpl, rep, time, num) {
  return tpl
    .replace(/\$RepresentationID\$/g, rep.id)
    .replace(/\$Bandwidth\$/g, rep.bandwidth)
    .replace(/\$Time\$/g, String(time))
    .replace(/\$Number(?:%0(\d+)d)?\$/g, (_, pad) =>
      pad ? String(num).padStart(Number(pad), '0') : String(num)
    );
}

function resolveBase(el, fallback) {
  const bu = [...el.children].find((c) => c.localName === 'BaseURL')?.textContent?.trim();
  return bu ? new URL(bu, fallback).href : fallback;
}

async function parseMpd(mpdUrl, signal) {
  const res = await fetch(mpdUrl, { signal });
  if (!res.ok) throw new Error(`MPD HTTP ${res.status}`);
  const xml = new DOMParser().parseFromString(await res.text(), 'application/xml');
  const mpdEl = xml.documentElement;
  const mpdDurSec = parseIsoDurationSec(mpdEl.getAttribute('mediaPresentationDuration'));
  const mpdBase = resolveBase(mpdEl, mpdUrl);

  const videoTracks = [];
  const audioTracks = [];

  for (const period of mpdEl.getElementsByTagName('Period')) {
    const periodBase = resolveBase(period, mpdBase);
    for (const as of period.getElementsByTagName('AdaptationSet')) {
      const asBase = resolveBase(as, periodBase);
      const reps = [...as.getElementsByTagName('Representation')].map((el) => ({
        el,
        id: el.getAttribute('id') || '',
        bandwidth: Number(el.getAttribute('bandwidth') || 0),
        height: Number(el.getAttribute('height') || 0),
        mimeType: el.getAttribute('mimeType') || as.getAttribute('mimeType') || '',
      }));
      if (!reps.length) continue;

      reps.sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth);
      const rep = reps[0];
      const repBase = resolveBase(rep.el, asBase);

      const asTpl = [...as.children].find((c) => c.localName === 'SegmentTemplate');
      const repTpl = [...rep.el.children].find((c) => c.localName === 'SegmentTemplate');
      const initTpl = repTpl?.getAttribute('initialization') || asTpl?.getAttribute('initialization');
      const mediaTpl = repTpl?.getAttribute('media') || asTpl?.getAttribute('media');
      const timescale = Number(
        repTpl?.getAttribute('timescale') || asTpl?.getAttribute('timescale') || 1
      );
      const startNumber = Number(
        repTpl?.getAttribute('startNumber') || asTpl?.getAttribute('startNumber') || 1
      );
      if (!initTpl || !mediaTpl) continue;

      const contentType = (as.getAttribute('contentType') || '').toLowerCase();
      const mime = rep.mimeType.toLowerCase();
      const isVideo =
        contentType === 'video' || mime.startsWith('video/') || /Fragments\(video=/i.test(mediaTpl);
      const isAudio =
        contentType === 'audio' || mime.startsWith('audio/') || /Fragments\(audio=/i.test(mediaTpl);
      if (!isVideo && !isAudio) continue;

      const initUrl = new URL(fillTemplate(initTpl, rep, 0, startNumber), repBase).href;
      const timeline =
        [...(repTpl?.children || [])].find((c) => c.localName === 'SegmentTimeline') ||
        [...(asTpl?.children || [])].find((c) => c.localName === 'SegmentTimeline');

      const segUrls = [];
      if (timeline) {
        let t = 0n;
        let num = BigInt(startNumber);
        for (const s of timeline.getElementsByTagName('S')) {
          if (s.hasAttribute('t')) t = BigInt(s.getAttribute('t'));
          const d = BigInt(s.getAttribute('d'));
          const r = Number(s.getAttribute('r') || 0);
          if (r < 0) continue;
          for (let k = 0; k <= r; k++) {
            segUrls.push({
              url: new URL(fillTemplate(mediaTpl, rep, t, num), repBase).href,
              timeSec: Number(t) / timescale,
            });
            t += d;
            num += 1n;
          }
        }
      } else {
        const segDur = Number(
          repTpl?.getAttribute('duration') || asTpl?.getAttribute('duration') || 0
        );
        if (segDur > 0 && mpdDurSec > 0) {
          const count = Math.ceil((mpdDurSec * timescale) / segDur);
          for (let k = 0; k < count; k++) {
            const num = startNumber + k;
            const t = k * segDur;
            segUrls.push({
              url: new URL(fillTemplate(mediaTpl, rep, t, num), repBase).href,
              timeSec: t / timescale,
            });
          }
        }
      }

      const track = { initUrl, segUrls };
      if (isVideo) videoTracks.push(track);
      else if (isAudio) audioTracks.push(track);
    }
  }

  return { videoTracks, audioTracks };
}

// ---------- Network & Download Helpers ----------
async function fetchTicket(presentationId, token, signal) {
  const res = await fetch(`${PORTAL_API}/authorization-tickets/`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ presentationId }),
    signal,
  });
  if (!res.ok) throw new Error(`Ticket HTTP ${res.status}`);
  const data = await res.json();
  return data.TicketId;
}

async function getPlayerOptions(id, ticket, signal) {
  const res = await fetch(
    `${MEDIASITE_ROOT}/PlayerService/PlayerService.svc/json/GetPlayerOptions`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        getPlayerOptionsRequest: {
          ResourceId: id,
          QueryString: ticket ? `?authTicket=${ticket}` : '',
          UseScreenReader: false,
          UrlReferrer: '',
        },
      }),
      signal,
    }
  );
  if (!res.ok) throw new Error(`GetPlayerOptions HTTP ${res.status}`);
  const json = await res.json();
  return json.d?.Presentation;
}

async function fetchU8(url, signal) {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

async function downloadTrack(track, signal, onProgress) {
  const init = await fetchU8(track.initUrl, signal);
  const segments = new Array(track.segUrls.length);
  let idx = 0;
  let done = 0;

  async function worker() {
    while (true) {
      const i = idx++;
      if (i >= track.segUrls.length) break;
      const item = track.segUrls[i];
      segments[i] = { data: await fetchU8(item.url, signal), timeSec: item.timeSec };
      done++;
      onProgress(done, track.segUrls.length);
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return { init, segments };
}

function saveBlob(blob, folder, filename) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    chrome.downloads.download(
      {
        url,
        filename: `Collegerama/${sanitize(folder)}/${filename}`,
        conflictAction: 'uniquify',
        saveAs: false,
      },
      (downloadId) => {
        if (chrome.runtime.lastError || !downloadId) {
          URL.revokeObjectURL(url);
          reject(new Error(chrome.runtime.lastError?.message || 'Download failed'));
          return;
        }
        activeBlobUrls.set(downloadId, url);
        setTimeout(() => {
          if (activeBlobUrls.has(downloadId)) {
            URL.revokeObjectURL(activeBlobUrls.get(downloadId));
            activeBlobUrls.delete(downloadId);
          }
        }, 60000);
        resolve(downloadId);
      }
    );
  });
}

function saveDirectUrl(url, folder, filename) {
  return new Promise((resolve, reject) => {
    chrome.downloads.download(
      {
        url,
        filename: `Collegerama/${sanitize(folder)}/${filename}`,
        conflictAction: 'uniquify',
        saveAs: false,
      },
      (downloadId) => {
        if (chrome.runtime.lastError || !downloadId) {
          reject(new Error(chrome.runtime.lastError?.message || 'Download failed'));
          return;
        }
        resolve(downloadId);
      }
    );
  });
}

async function runTask(task) {
  currentAbort = new AbortController();
  const { signal } = currentAbort;

  setTaskState(task, 'active', 'Starting', 'Requesting authorization ticket...', 2);
  let ticket = task.ticket;
  if (!ticket && task.token) {
    ticket = await fetchTicket(task.id, task.token, signal);
  }

  setTaskState(task, 'active', 'Metadata', 'Fetching Mediasite stream manifest...', 5);
  const pres = await getPlayerOptions(task.id, ticket, signal);
  if (!pres) throw new Error('Presentation metadata not returned');

  const baseTitle = sanitize(task.title || pres.Title || task.id);
  const streams = [...(pres.Streams || [])].sort(
    (a, b) => Number(Boolean(b.PlaybackAudioSource)) - Number(Boolean(a.PlaybackAudioSource))
  );

  const videoEntries = [];
  let primaryAudioTrack = null;
  const directMp4Urls = [];

  for (const stream of streams) {
    const urls = stream.VideoUrls || [];
    if (!urls.length) continue;

    const hlsUrl = urls.find(
      (u) => /mpegurl/i.test(u.MimeType) || /m3u8/i.test(u.Location)
    )?.Location;
    const dashUrl = urls.find(
      (u) => /dash/i.test(u.MimeType) || /mpd/i.test(u.Location)
    )?.Location;
    const mp4Url = urls.find((u) => u.MimeType === 'video/mp4')?.Location;

    if (hlsUrl) {
      const { videoTrack, audioTrack } = await parseHlsMaster(hlsUrl, signal);
      if (audioTrack && (!primaryAudioTrack || stream.PlaybackAudioSource)) {
        primaryAudioTrack = audioTrack;
      }
      if (videoTrack) {
        videoEntries.push({ videoTrack, audioTrack });
      }
    } else if (dashUrl) {
      const { videoTracks, audioTracks } = await parseMpd(dashUrl, signal);
      if (audioTracks[0] && (!primaryAudioTrack || stream.PlaybackAudioSource)) {
        primaryAudioTrack = audioTracks[0];
      }
      for (const vt of videoTracks) {
        videoEntries.push({ videoTrack: vt, audioTrack: audioTracks[0] || null });
      }
    } else if (mp4Url) {
      directMp4Urls.push(mp4Url);
    }
  }

  if (!videoEntries.length && !primaryAudioTrack) {
    if (directMp4Urls.length) {
      for (let i = 0; i < directMp4Urls.length; i++) {
        const suffix = directMp4Urls.length > 1 ? ` - Stream ${i + 1}` : '';
        await saveDirectUrl(directMp4Urls[i], task.courseTitle, `${baseTitle}${suffix}.mp4`);
      }
      setTaskState(task, 'done', 'Saved', `Saved ${directMp4Urls.length} direct MP4 file(s)`, 100);
      return;
    }
    throw new Error('No downloadable streams found');
  }

  let cachedPrimaryAudio = null;
  if (primaryAudioTrack) {
    cachedPrimaryAudio = await downloadTrack(primaryAudioTrack, signal, (done, total) => {
      const pct = 5 + Math.round((done / total) * 20);
      setTaskState(task, 'active', 'Audio', `Downloading audio: ${done}/${total} fragments`, pct);
    });
  }

  if (!videoEntries.length) {
    setTaskState(task, 'active', 'Saving', 'Saving audio file...', 95);
    await saveBlob(muxFmp4(null, cachedPrimaryAudio), task.courseTitle, `${baseTitle}.m4a`);
    setTaskState(task, 'done', 'Done', `Saved to Downloads/Collegerama/${sanitize(task.courseTitle)}/${baseTitle}.m4a`, 100);
    return;
  }

  const perStreamSpan = 70 / videoEntries.length;
  for (let i = 0; i < videoEntries.length; i++) {
    const { videoTrack, audioTrack } = videoEntries[i];
    const suffix = videoEntries.length > 1 ? ` - Stream ${i + 1}` : '';
    const basePct = 25 + i * perStreamSpan;

    const vData = await downloadTrack(videoTrack, signal, (done, total) => {
      const pct = Math.round(basePct + (done / total) * perStreamSpan * 0.9);
      setTaskState(
        task,
        'active',
        videoEntries.length > 1 ? `Stream ${i + 1}/${videoEntries.length}` : 'Downloading',
        `Downloading video${suffix}: ${done}/${total} fragments`,
        pct
      );
    });

    let aData = cachedPrimaryAudio;
    if (audioTrack && audioTrack.initUrl !== primaryAudioTrack?.initUrl && !cachedPrimaryAudio) {
      aData = await downloadTrack(audioTrack, signal, (done, total) => {
        setTaskState(task, 'active', 'Audio', `Downloading audio${suffix}: ${done}/${total}`, 90);
      });
    }

    setTaskState(task, 'active', 'Muxing', `Muxing video + audio${suffix}...`, Math.round(basePct + perStreamSpan));
    const blob = muxFmp4(vData, aData);
    await saveBlob(blob, task.courseTitle, `${baseTitle}${suffix}.mp4`);
  }

  setTaskState(
    task,
    'done',
    'Done',
    `Saved ${videoEntries.length} file(s) to Downloads/Collegerama/${sanitize(task.courseTitle)}/`,
    100
  );
}

async function processQueue() {
  if (isRunning) return;
  isRunning = true;
  try {
    while (true) {
      const next = tasks.find((t) => t.status === 'queued');
      if (!next) break;
      try {
        await runTask(next);
      } catch (err) {
        if (err.name === 'AbortError') {
          if (next.status !== 'cancelled') {
            setTaskState(next, 'cancelled', 'Cancelled', 'Cancelled by user');
          }
        } else {
          setTaskState(next, 'error', 'Failed', err.message || String(err));
        }
      } finally {
        currentAbort = null;
      }
    }
  } finally {
    isRunning = false;
  }
}

async function ingestPendingJobs() {
  const { pendingJobs = [] } = await chrome.storage.local.get('pendingJobs');
  if (!pendingJobs.length) return;
  await chrome.storage.local.set({ pendingJobs: [] });

  for (const job of pendingJobs) {
    for (const item of job.items || []) {
      const task = {
        id: item.id,
        title: item.title,
        ticket: item.ticket || null,
        token: job.token || null,
        courseTitle: job.courseTitle || 'Collegerama',
        status: 'queued',
      };
      createTaskCard(task);
      tasks.push(task);
    }
  }
  processQueue();
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.pendingJobs?.newValue?.length) {
    ingestPendingJobs();
  }
});

ingestPendingJobs();
