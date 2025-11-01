async function currentTabId() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab?.id;
}

function setStatus(msg, isError = false) {
  const el = document.getElementById('status');
  el.textContent = msg || '';
  el.style.color = isError ? '#b91c1c' : '#111827';
}

async function rememberCurrentPage() {
  setStatus('Indexing current page...');
  try {
    const tabId = await currentTabId();
    if (!tabId) throw new Error('No active tab');
    const content = await chrome.tabs.sendMessage(tabId, { type: 'get_page_content' });
    const payload = { url: content.url, title: content.title, content: content.content, mode: 'manual' };
    const data = await new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({ type: 'page_content', payload }, (resp) => {
        if (chrome.runtime.lastError) return reject(chrome.runtime.lastError.message);
        if (!resp || resp.ok !== true) return reject((resp && resp.error) || 'index failed');
        resolve(resp.result);
      });
    });
    setStatus(`Indexed ${data.added} chunks`);
  } catch (e) {
    setStatus(String(e), true);
  }
}

async function searchQuery() {
  setStatus('Searching...');
  const q = document.getElementById('query').value.trim();
  if (!q) {
    setStatus('');
    return;
  }
  try {
    const results = await new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({ type: 'search_query', query: q, top_k: 5 }, (resp) => {
        if (chrome.runtime.lastError) return reject(chrome.runtime.lastError.message);
        if (!resp || resp.ok !== true) return reject((resp && resp.error) || 'search failed');
        resolve(resp.results || []);
      });
    });
    if (!results.length) {
      setStatus('No results');
      return;
    }
    const top = results[0];
    chrome.runtime.sendMessage({ type: 'open_and_highlight', payload: { url: top.url, snippet: top.snippet } });
    setStatus('Opening top result...');
  } catch (e) {
    setStatus(String(e), true);
  }
}

document.addEventListener('DOMContentLoaded', () => {
  document.getElementById('rememberBtn').addEventListener('click', rememberCurrentPage);
  document.getElementById('searchBtn').addEventListener('click', searchQuery);
  document.getElementById('query').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') searchQuery();
  });
});


