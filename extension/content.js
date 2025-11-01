function extractPageContent() {
  const title = document.title || '';
  let text = '';
  try {
    text = document.body ? document.body.innerText || '' : '';
  } catch {
    text = '';
  }
  // Limit to avoid enormous payloads
  const MAX_CHARS = 200000; // ~200KB
  if (text.length > MAX_CHARS) {
    text = text.slice(0, MAX_CHARS);
  }
  return { title, content: text };
}

// Local fallback confidential hosts (for immediate UX without waiting on background)
const LOCAL_CONFIDENTIAL_HOSTS = new Set([
  'mail.google.com',
  'web.whatsapp.com',
  'teams.microsoft.com',
  'outlook.live.com',
  'outlook.office.com'
]);

function isLocalConfidentialHost(hostname) {
  return LOCAL_CONFIDENTIAL_HOSTS.has(hostname);
}

function parseHighlightFromHash() {
  const hash = window.location.hash || '';
  if (!hash) return null;
  const m = /ext_highlight=([^&]+)/.exec(hash);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return null;
  }
}

function tryFindAndSelect(text) {
  if (!text || text.length < 3) return false;
  try {
    const found = window.find(text, false, false, true, false, false, false);
    return !!found;
  } catch {
    return false;
  }
}

function getTextNodes() {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => {
      if (!node.nodeValue) return NodeFilter.FILTER_REJECT;
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      const tag = parent.tagName;
      if (!tag) return NodeFilter.FILTER_REJECT;
      if (/^(SCRIPT|STYLE|NOSCRIPT|IFRAME|OBJECT|SVG)$/.test(tag)) return NodeFilter.FILTER_REJECT;
      if (!parent.offsetParent && parent !== document.body) return NodeFilter.FILTER_SKIP;
      return NodeFilter.FILTER_ACCEPT;
    }
  });
  const nodes = [];
  let cur;
  while ((cur = walker.nextNode())) nodes.push(cur);
  return nodes;
}

function tryHighlightWithinSingleTextNode(phrase) {
  const nodes = getTextNodes();
  const lowerPhrase = phrase.toLowerCase();
  for (const node of nodes) {
    const text = node.nodeValue || '';
    const idx = text.toLowerCase().indexOf(lowerPhrase);
    if (idx !== -1) {
      const range = document.createRange();
      range.setStart(node, idx);
      range.setEnd(node, idx + phrase.length);
      const mark = document.createElement('span');
      mark.style.backgroundColor = 'yellow';
      mark.style.padding = '0';
      mark.style.margin = '0';
      try {
        range.surroundContents(mark);
        mark.scrollIntoView({ behavior: 'smooth', block: 'center' });
        return true;
      } catch {
        const rect = range.getBoundingClientRect();
        window.scrollTo({ top: window.scrollY + rect.top - 200, behavior: 'smooth' });
        return true;
      }
    }
  }
  return false;
}

function highlightSelection() {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return false;
  const range = sel.getRangeAt(0);
  const mark = document.createElement('span');
  mark.style.backgroundColor = 'yellow';
  mark.style.padding = '0';
  mark.style.margin = '0';
  try {
    range.surroundContents(mark);
    mark.scrollIntoView({ behavior: 'smooth', block: 'center' });
    return true;
  } catch {
    // If surround fails (e.g., range intersects multiple elements), fallback to scroll only
    const rect = range.getBoundingClientRect();
    window.scrollTo({ top: window.scrollY + rect.top - 200, behavior: 'smooth' });
    return false;
  }
}

function highlightSnippet(snippet) {
  if (!snippet) return false;
  const norm = snippet.replace(/\s+/g, ' ').trim();
  const words = norm.split(' ').filter(Boolean);
  const candidates = [norm];
  if (norm.length > 120) {
    const start = Math.max(0, Math.floor((norm.length - 100) / 2));
    candidates.push(norm.slice(start, start + 100));
  }
  // Add word windows (12 -> 8 -> 6 words)
  const windowSizes = [12, 10, 8, 6, 5];
  for (const w of windowSizes) {
    if (words.length >= w) {
      for (let i = 0; i + w <= words.length; i += Math.max(1, Math.floor(w / 2))) {
        candidates.push(words.slice(i, i + w).join(' '));
      }
    }
  }
  // Deduplicate candidates by length (longer first)
  const seen = new Set();
  const uniq = candidates.filter(c => {
    const key = c.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return c.length >= 10;
  }).sort((a, b) => b.length - a.length);

  for (const c of uniq) {
    if (tryFindAndSelect(c)) {
      if (highlightSelection()) return true;
    }
    if (tryHighlightWithinSingleTextNode(c)) return true;
  }
  return false;
}

// Retry highlight as content renders (SPA/dynamic)
let pendingRetry = null;
function scheduleHighlight(snippet, timeoutMs = 8000) {
  const started = Date.now();
  if (pendingRetry) {
    try { pendingRetry.disconnect?.(); } catch {}
    pendingRetry = null;
  }
  const attempt = () => {
    if (highlightSnippet(snippet)) return true;
    if (Date.now() - started > timeoutMs) return true;
    return false;
  };
  // Immediate attempts a few times quickly
  let tries = 0;
  const quick = setInterval(() => {
    tries += 1;
    if (attempt() || tries >= 5) clearInterval(quick);
  }, 300);
  // Observe mutations to retry upon DOM changes
  const mo = new MutationObserver(() => {
    if (attempt()) {
      try { mo.disconnect(); } catch {}
      pendingRetry = null;
    }
  });
  try {
    mo.observe(document.body, { childList: true, subtree: true, characterData: true });
    pendingRetry = mo;
  } catch {}
}

let pmInitialized = false;
function bootstrapPageMemory() {
  if (pmInitialized) return;
  pmInitialized = true;
  // Do not auto-index; only prompt user to remember
  try {
    chrome.storage.sync.get({ pm_auto_prompt: true, pm_disabled_hosts: {} }, (cfg) => {
      const host = location.hostname;
      if (!cfg.pm_auto_prompt) return;
      if (cfg.pm_disabled_hosts && cfg.pm_disabled_hosts[host] === false) return;
      const shouldTryShow = !isLocalConfidentialHost(host);
      const ensureNotIndexedThenShow = () => {
        chrome.runtime.sendMessage({ type: 'is_url_indexed', url: location.href }, (existsResp) => {
          if (existsResp && existsResp.ok && existsResp.exists) {
            removePageMemoryPrompt();
            return;
          }
          if (!document.getElementById('pm-prompt-root')) showPageMemoryPrompt();
        });
      };
      if (shouldTryShow) ensureNotIndexedThenShow();
      chrome.runtime.sendMessage({ type: 'is_confidential', url: location.href }, (resp) => {
        if (resp && resp.ok) {
          if (resp.confidential) {
            removePageMemoryPrompt();
          } else {
            ensureNotIndexedThenShow();
          }
        }
      });
    });
  } catch {}
}

// Run immediately in case DOMContentLoaded already fired
bootstrapPageMemory();
// Also run after DOM is ready as a fallback
window.addEventListener('DOMContentLoaded', bootstrapPageMemory);

// Highlight if URL contains a snippet hash
window.addEventListener('load', () => {
  const snippet = parseHighlightFromHash();
  if (snippet) {
    // Delay a bit to let dynamic content render
    setTimeout(() => highlightSnippet(snippet), 300);
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'get_page_content') {
    const { title, content } = extractPageContent();
    sendResponse({ title, content, url: location.href });
    return true;
  }
  if (message?.type === 'highlight_snippet') {
    scheduleHighlight(message.snippet);
    sendResponse({ ok: true });
    return true;
  }
  return false;
});

function showPageMemoryPrompt() {
  if (document.getElementById('pm-prompt-root')) return;
  const root = document.createElement('div');
  root.id = 'pm-prompt-root';
  root.style.position = 'fixed';
  root.style.right = '16px';
  root.style.bottom = '16px';
  root.style.zIndex = '2147483647';
  root.style.fontFamily = '-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, Helvetica, Arial, sans-serif';
  root.style.transform = 'translateY(12px)';
  root.style.opacity = '0';
  root.style.transition = 'transform 180ms ease, opacity 180ms ease';

  root.innerHTML = `
    <div id="pm-card" style="backdrop-filter: blur(10px); background: rgba(255,255,255,0.85); border-radius: 14px; overflow: hidden; width: 320px; color: #111827; border: 1px solid rgba(229,231,235,0.8); box-shadow: 0 14px 40px rgba(0,0,0,0.2);">
      <div style="background: linear-gradient(135deg, #2563eb, #7c3aed); padding: 10px 14px; color: white; display: flex; align-items: center; gap: 8px;">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M6 3h12a1 1 0 0 1 1 1v16l-7-3-7 3V4a1 1 0 0 1 1-1z" fill="white"/></svg>
        <div style="font-weight: 800;">Page Memory</div>
      </div>
      <div style="padding: 12px 14px;">
        <div style="font-size: 14px; margin-bottom: 10px;">Remember this page so it's searchable later?</div>
        <div style="display: flex; gap: 8px;">
          <button id="pm-remember" style="background: #2563eb; color: #fff; border: none; border-radius: 10px; padding: 9px 12px; cursor: pointer; font-weight: 700; box-shadow: 0 8px 16px rgba(37,99,235,0.25);">Remember</button>
          <button id="pm-dismiss" style="background: #eef2ff; color: #1f2937; border: 1px solid #e5e7eb; border-radius: 10px; padding: 9px 12px; cursor: pointer;">Dismiss</button>
        </div>
        <div style="margin-top: 8px; font-size: 12px; color: #6b7280; display: flex; justify-content: space-between; align-items: center;">
          <label style="display:flex; align-items:center; gap:6px; cursor: pointer;">
            <input id="pm-dont-ask-site" type="checkbox" /> Don't ask on this site
          </label>
          <a id="pm-close" href="#" style="color: #6b7280; text-decoration: none;">Close</a>
        </div>
        <div id="pm-status" style="margin-top: 8px; font-size: 12px; color: #374151;"></div>
      </div>
    </div>
  `;
  document.documentElement.appendChild(root);

  // entrance
  requestAnimationFrame(() => {
    root.style.transform = 'translateY(0)';
    root.style.opacity = '1';
  });

  const btnRemember = root.querySelector('#pm-remember');
  const btnDismiss = root.querySelector('#pm-dismiss');
  const cbDontAsk = root.querySelector('#pm-dont-ask-site');
  const linkClose = root.querySelector('#pm-close');
  const statusEl = root.querySelector('#pm-status');

  const remove = () => root.remove();

  linkClose.addEventListener('click', (e) => { e.preventDefault(); remove(); });
  btnDismiss.addEventListener('click', () => remove());

  btnRemember.addEventListener('click', async () => {
    statusEl.textContent = 'Indexing this page...';
    try {
      const { title, content } = extractPageContent();
      chrome.runtime.sendMessage({
        type: 'page_content',
        payload: { url: location.href, title, content, mode: 'manual' }
      }, (resp) => {
        if (resp && resp.ok) {
          statusEl.textContent = 'Saved to memory!';
          setTimeout(remove, 1200);
        } else {
          statusEl.textContent = (resp && resp.error) ? String(resp.error) : 'Failed to save.';
        }
      });
    } catch (e) {
      statusEl.textContent = String(e);
    }
  });

  cbDontAsk.addEventListener('change', (e) => {
    const host = location.hostname;
    chrome.storage.sync.get({ pm_disabled_hosts: {} }, (cfg) => {
      const map = cfg.pm_disabled_hosts || {};
      map[host] = !(!e.target.checked); // checked => disable (false)
      chrome.storage.sync.set({ pm_disabled_hosts: map });
    });
  });
}

function removePageMemoryPrompt() {
  const root = document.getElementById('pm-prompt-root');
  if (root) root.remove();
}


