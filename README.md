# Page Memory: Chrome Extension + FAISS API

A Chrome extension that remembers pages you visit and lets you search them using vector embeddings (local sentence-transformers) with a FAISS index. Results open the source page and highlight the matched snippet.

## Components
- `server/`: FastAPI app with FAISS and local embeddings
- `extension/`: Chrome extension (Manifest V3)

## Prerequisites
- Python 3.10+
- Chrome (or Chromium-based)

## Backend Setup
```bash
cd /Users/pratyushad/Documents/Assignment-7
python3 -m venv .venv
source .venv/bin/activate
pip install -r server/requirements.txt
uvicorn server.main:app --host 127.0.0.1 --port 8000 --reload
```

- API runs at `http://127.0.0.1:8000`
- Health: `GET /health`
- Index: `POST /index` with `{ url, title, content, mode }`
- Search: `POST /search` with `{ query, top_k }`

Environment variables (optional):
- `INDEX_DATA_DIR` (default `./server/data` resolved to `./data` from server cwd)
- `EMBEDDING_MODEL` (default `nomic-embed-text-v1.5`)
- `NOMIC_API_KEY` (required when using Atlas embeddings)

## Chrome Extension Setup
1. Open Chrome → Extensions → Enable Developer Mode
2. Load Unpacked → select `/Users/pratyushad/Documents/Assignment-7/extension`
3. Ensure backend is running on `http://127.0.0.1:8000`

## How it Works
- On each page load (non-confidential), the content script sends text to the background which indexes it (debounced: 10min per URL)
- Click "Remember this page" in the popup to index immediately
- Use the search box in the popup to query; click a result to open the page and auto-highlight the snippet

Confidential domains skipped by default:
- `mail.google.com`, `web.whatsapp.com`, `*.slack.com`, `teams.microsoft.com`, `outlook.live.com`, `outlook.office.com`

## Notes
- Embeddings are fetched from Nomic Atlas (`nomic-embed-text-v1.5`) via API and normalized; FAISS uses inner product for cosine similarity.
- Index and metadata persist to `server/data/index.faiss` and `server/data/meta.jsonl`.
- For Nomic embeddings or other providers, you can extend `EmbeddingProvider` in `server/main.py` to call a remote API and keep FAISS unchanged.

## Troubleshooting
- If search returns no results, ensure the backend is running and the current page has been indexed (use Remember).
- Some pages dynamically render content; highlight may work best after a short delay.
- If `faiss-cpu` fails to install, update pip and try again: `pip install --upgrade pip setuptools wheel`.

## Security
- This is a local development prototype; CORS is open. Restrict origins and add auth before production use.


