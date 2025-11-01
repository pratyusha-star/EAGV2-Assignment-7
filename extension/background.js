const SERVER_URL = 'http://127.0.0.1:8000';

// In-memory debounce map to avoid re-indexing the same URL too frequently
const indexedRecently = new Map(); // url -> timestamp
const INDEX_COOLDOWN_MS = 1000 * 60 * 10; // 10 minutes

const CONFIDENTIAL_HOSTS = new Set([
  'mail.google.com',
  'web.whatsapp.com',
  'teams.microsoft.com',
  'outlook.live.com',
  'outlook.office.com'
]);

function isConfidentialUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return true;
    return CONFIDENTIAL_HOSTS.has(u.hostname);
  } catch {
    return true;
  }
}

async function postJSON(path, body) {
  const res = await fetch(`${SERVER_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  if (!res.ok) throw new Error(`API ${path} failed: ${res.status}`);
  return res.json();
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    if (message?.type === 'page_content') {
      const { url, title, content, mode } = message.payload;
      if (isConfidentialUrl(url)) {
        sendResponse({ skipped: true });
        return;
      }
      const last = indexedRecently.get(url) || 0;
      const now = Date.now();
      if (mode === 'auto' && now - last < INDEX_COOLDOWN_MS) {
        sendResponse({ skipped: true, reason: 'cooldown' });
        return;
      }
      try {
        const res = await postJSON('/index', { url, title, content, mode });
        indexedRecently.set(url, now);
        sendResponse({ ok: true, result: res });
      } catch (e) {
        sendResponse({ ok: false, error: String(e) });
      }
      return; // keep channel open for async
    }

  if (message?.type === 'is_confidential') {
    try {
      const { url } = message;
      const result = isConfidentialUrl(url);
      sendResponse({ ok: true, confidential: result });
    } catch (e) {
      sendResponse({ ok: false, error: String(e) });
    }
    return;
  }

  if (message?.type === 'is_url_indexed') {
    (async () => {
      try {
        const url = `${SERVER_URL}/has_url?url=${encodeURIComponent(message.url)}`;
        const res = await fetch(url, { method: 'GET' });
        if (!res.ok) throw new Error(`exists failed: ${res.status}`);
        const data = await res.json();
        sendResponse({ ok: true, exists: !!data.exists });
      } catch (e) {
        sendResponse({ ok: false, error: String(e) });
      }
    })();
    return true;
  }

    if (message?.type === 'search_query') {
      try {
        const res = await postJSON('/search', { query: message.query, top_k: message.top_k || 5 });
        sendResponse({ ok: true, results: res });
      } catch (e) {
        sendResponse({ ok: false, error: String(e) });
      }
      return;
    }

    if (message?.type === 'open_and_highlight') {
      const { url, snippet } = message.payload;
      // Try Chrome's text fragments first for native highlight
      function buildTextFragmentUrl(baseUrl, text) {
        const cleaned = (text || '').replace(/\s+/g, ' ').trim();
        if (!cleaned) return baseUrl;
        const candidate = cleaned.length > 180
          ? cleaned.slice(Math.max(0, Math.floor((cleaned.length - 140) / 2)), Math.max(0, Math.floor((cleaned.length - 140) / 2)) + 140)
          : cleaned;
        const enc = encodeURIComponent(candidate);
        if (baseUrl.includes('#')) {
          if (baseUrl.includes('#:~:text=')) return baseUrl; // already has a text fragment
          return `${baseUrl}&:~:text=${enc}`;
        }
        return `${baseUrl}#:~:text=${enc}`;
      }
      try {
        const navUrl = buildTextFragmentUrl(url, snippet);
        const tab = await chrome.tabs.create({ url: navUrl });
        const tabId = tab.id;
        if (!tabId) {
          sendResponse({ ok: false, error: 'no_tab_id' });
          return;
        }

        const onUpdated = async (updatedTabId, info) => {
          if (updatedTabId !== tabId) return;
          if (info.status === 'complete') {
            try {
              await chrome.tabs.sendMessage(tabId, { type: 'highlight_snippet', snippet });
            } catch (e) {
              // ignore
            } finally {
              chrome.tabs.onUpdated.removeListener(onUpdated);
              sendResponse({ ok: true });
            }
          }
        };
        chrome.tabs.onUpdated.addListener(onUpdated);
      } catch (e) {
        sendResponse({ ok: false, error: String(e) });
      }
      return;
    }

    // no-op
    sendResponse({ ok: false, error: 'unknown_message' });
  })();
  return true; // keep message channel for async
});


