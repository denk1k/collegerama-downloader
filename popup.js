const statusEl = document.getElementById('status');
const controlsEl = document.getElementById('controls');
const courseEl = document.getElementById('courseLabel');
const listEl = document.getElementById('list');
const countLabel = document.getElementById('countLabel');
const downloadBtn = document.getElementById('downloadBtn');

let pageData = null;

document.getElementById('openQueueBtn').addEventListener('click', async () => {
  const url = chrome.runtime.getURL('downloader.html');
  const existing = await chrome.tabs.query({ url });
  if (existing.length > 0) {
    await chrome.tabs.update(existing[0].id, { active: true });
  } else {
    await chrome.tabs.create({ url });
  }
  window.close();
});

function updateCount() {
  const checked = listEl.querySelectorAll('input[type="checkbox"]:checked').length;
  const total = listEl.querySelectorAll('input[type="checkbox"]').length;
  countLabel.textContent = `${checked} / ${total} selected`;
  downloadBtn.disabled = checked === 0;
  downloadBtn.textContent =
    checked === 0 ? 'Select at least 1 lecture' : `Download ${checked} Lecture${checked === 1 ? '' : 's'}`;
}

document.getElementById('selectAllBtn').addEventListener('click', () => {
  listEl.querySelectorAll('input[type="checkbox"]').forEach((cb) => (cb.checked = true));
  updateCount();
});

document.getElementById('selectNoneBtn').addEventListener('click', () => {
  listEl.querySelectorAll('input[type="checkbox"]').forEach((cb) => (cb.checked = false));
  updateCount();
});

downloadBtn.addEventListener('click', async () => {
  const selectedIds = new Set(
    [...listEl.querySelectorAll('input[type="checkbox"]:checked')].map((cb) => cb.value)
  );
  const items = pageData.items.filter((it) => selectedIds.has(it.id));
  if (!items.length) return;

  downloadBtn.disabled = true;
  downloadBtn.textContent = 'Starting...';
  await chrome.runtime.sendMessage({
    type: 'START_DOWNLOADS',
    payload: {
      token: pageData.token,
      courseTitle: pageData.courseTitle,
      items,
    },
  });
  window.close();
});

// Runs inside the active Collegerama tab
async function extractPageData() {
  let token = null;
  for (const store of [localStorage, sessionStorage]) {
    for (let i = 0; i < store.length; i++) {
      const k = store.key(i);
      if (k && k.startsWith('oidc.user:')) {
        try {
          const parsed = JSON.parse(store.getItem(k));
          if (parsed?.access_token) {
            token = parsed.access_token;
            break;
          }
        } catch {}
      }
    }
    if (token) break;
  }

  if (location.hostname === 'collegerama.tudelft.nl') {
    const id = location.pathname.split('/').pop();
    const ticket = new URLSearchParams(location.search).get('authTicket');
    return {
      token: null,
      courseTitle: 'Collegerama',
      items: id ? [{ id, title: document.title.replace(/\s*\|\s*Mediasite.*$/i, '') || id, ticket }] : [],
    };
  }

  const map = new Map();
  for (const a of document.querySelectorAll('a[href*="/presentation/"]')) {
    const m = a.getAttribute('href')?.match(/\/presentation\/([a-zA-Z0-9_-]+)/);
    if (!m) continue;
    const id = m[1];
    const title = a.textContent?.trim();
    if (!map.has(id) || (!map.get(id).title && title)) {
      map.set(id, { id, title: title || map.get(id)?.title || '' });
    }
  }

  const iframe = document.querySelector('iframe[src*="/Mediasite/Play/"]');
  if (iframe) {
    const u = new URL(iframe.src);
    const id = u.pathname.split('/').pop();
    const ticket = u.searchParams.get('authTicket');
    const h3 = document.querySelector('main h3')?.textContent?.trim();
    const existing = map.get(id) || { id, title: h3 || '' };
    if (ticket) existing.ticket = ticket;
    if (!existing.title && h3) existing.title = h3;
    map.set(id, existing);
  }

  // Fallback on /catalogue/<slug> pages where presentations are in API folders
  if (map.size === 0 && token) {
    const slugMatch = location.pathname.match(/\/catalogue\/([^/?#]+)/);
    if (slugMatch) {
      const slug = slugMatch[1];
      const headers = { Authorization: `Bearer ${token}` };
      try {
        const presRes = await fetch(`/api/v1/nodes/${slug}/presentations/`, { headers });
        if (presRes.ok) {
          const data = await presRes.json();
          for (const p of data.value || []) {
            map.set(p.Id, { id: p.Id, title: p.Title || p.Id });
          }
        }
        if (map.size === 0) {
          const nodeRes = await fetch(`/api/v1/nodes/${slug}/`, { headers });
          if (nodeRes.ok) {
            const node = await nodeRes.json();
            for (const child of node.children || []) {
              const cRes = await fetch(`/api/v1/nodes/${child.slug}/presentations/`, { headers });
              if (!cRes.ok) continue;
              const cData = await cRes.json();
              for (const p of cData.value || []) {
                map.set(p.Id, { id: p.Id, title: p.Title || p.Id });
              }
            }
          }
        }
      } catch {}
    }
  }

  const h2 = document.querySelector('main h2')?.textContent?.trim();
  const h4 = document.querySelector('main h4')?.textContent?.trim();
  const slugFallback = location.pathname.match(/\/catalogue\/([^/?#]+)/)?.[1] || 'Lectures';
  const courseTitle = h2 && h4 ? `${h2} - ${h4}` : h2 || h4 || slugFallback;

  return {
    token,
    courseTitle,
    items: [...map.values()],
  };
}

(async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.url || !/^https:\/\/collegerama(videoportal)?\.tudelft\.nl\//i.test(tab.url)) {
    statusEl.textContent = 'Open a lecture or course page on collegeramavideoportal.tudelft.nl first.';
    return;
  }

  try {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: extractPageData,
    });
    pageData = result;

    if (!pageData?.items?.length) {
      statusEl.textContent = 'No lectures found on this page. Open a course or lecture page.';
      return;
    }

    if (!pageData.token && pageData.items.some((it) => !it.ticket)) {
      statusEl.textContent = 'Not signed in on Collegerama (no OIDC token found).';
      return;
    }

    statusEl.classList.add('hidden');
    controlsEl.classList.remove('hidden');
    if (pageData.courseTitle) {
      courseEl.textContent = pageData.courseTitle;
      courseEl.classList.remove('hidden');
    }

    for (const item of pageData.items) {
      const label = document.createElement('label');
      label.className = 'item';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.value = item.id;
      cb.checked = true;
      cb.addEventListener('change', updateCount);
      const span = document.createElement('span');
      span.textContent = item.title || item.id;
      span.title = item.title || item.id;
      label.append(cb, span);
      listEl.appendChild(label);
    }
    updateCount();
  } catch (err) {
    statusEl.textContent = `Could not inspect page: ${err.message}`;
  }
})();
