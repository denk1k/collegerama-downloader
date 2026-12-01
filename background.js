chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'START_DOWNLOADS') {
    enqueueAndOpenDownloader(msg.payload)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }
});

async function enqueueAndOpenDownloader(payload) {
  const { pendingJobs = [] } = await chrome.storage.local.get('pendingJobs');
  pendingJobs.push({
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    ...payload,
  });
  await chrome.storage.local.set({ pendingJobs });

  const downloaderUrl = chrome.runtime.getURL('downloader.html');
  const existing = await chrome.tabs.query({ url: downloaderUrl });
  if (existing.length > 0) {
    await chrome.tabs.update(existing[0].id, { active: true });
    await chrome.windows.update(existing[0].windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url: downloaderUrl });
  }
}
