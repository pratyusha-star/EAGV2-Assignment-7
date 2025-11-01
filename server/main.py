import os
import json
import re
import threading
from pathlib import Path
from typing import List, Dict, Any, Optional, Tuple

import faiss  # type: ignore
import numpy as np
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
try:
    from dotenv import load_dotenv, find_dotenv
    # Load variables from nearest .env file (project root or parent dirs)
    load_dotenv(find_dotenv(), override=False)
except Exception:
    # dotenv is optional; if missing, environment variables must be set by the shell
    pass

try:
    import orjson

    def dumps(v, *, default):
        return orjson.dumps(v, default=default)

    def loads(b):
        return orjson.loads(b)
except Exception:  # pragma: no cover
    def dumps(v, *, default):
        return json.dumps(v, default=default).encode()

    def loads(b):
        return json.loads(b)


# ------------------------- Embedding Provider -------------------------
class EmbeddingProvider:
    """Remote embedding provider using Nomic Atlas embeddings API.

    Defaults to 'nomic-embed-text-v1.5'. Normalizes embeddings to unit length
    for cosine similarity with FAISS IndexFlatIP.
    """

    def __init__(
        self,
        model_name: str = "nomic-embed-text-v1.5",
        *,
        api_key: Optional[str] = None,
        base_url: Optional[str] = None,
        timeout_s: float = 30.0,
    ) -> None:
        import httpx

        self.model_name = model_name
        self.api_key = api_key or os.environ.get("NOMIC_API_KEY")
        if not self.api_key:
            raise RuntimeError(
                "NOMIC_API_KEY is required to use Nomic Atlas embeddings."
            )
        self.base_url = base_url or os.environ.get("NOMIC_BASE_URL", "https://api-atlas.nomic.ai")
        self.timeout_s = timeout_s
        self._http = httpx.Client(timeout=self.timeout_s)

        # Determine embedding dimension by encoding a small sample
        sample_vec = self.embed(["sample"])  # (1, d)
        self.dimension = int(sample_vec.shape[1])

    def embed(self, texts: List[str]) -> np.ndarray:
        import httpx

        if not texts:
            return np.zeros((0, self.dimension if hasattr(self, "dimension") else 1), dtype=np.float32)
        url = f"{self.base_url}/v1/embedding/text"
        headers = {
            "Authorization": f"Bearer {self.api_key}",
            "Content-Type": "application/json",
        }
        payload = {
            "model": self.model_name,
            "texts": texts,
        }
        resp = self._http.post(url, headers=headers, json=payload)
        if resp.status_code != 200:
            raise HTTPException(status_code=502, detail=f"Nomic embeddings API error: {resp.status_code} - {resp.text[:200]}")
        data = resp.json()
        embeddings = data.get("embeddings", [])
        if not embeddings:
            return np.zeros((0, self.dimension if hasattr(self, "dimension") else 1), dtype=np.float32)
        arr = np.asarray(embeddings, dtype=np.float32)
        # Normalize to unit length for cosine via inner product
        norms = np.linalg.norm(arr, axis=1, keepdims=True)
        norms[norms == 0.0] = 1.0
        arr = arr / norms
        return arr


# ------------------------------ Index Store ------------------------------
class IndexStore:
    def __init__(self, data_dir: Path, embedding_provider: EmbeddingProvider) -> None:
        self.data_dir = data_dir
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.embedding_provider = embedding_provider
        self.index_path = self.data_dir / "index.faiss"
        self.meta_path = self.data_dir / "meta.jsonl"
        self.lock = threading.Lock()

        self.index = self._load_or_create_index()
        self.metadata: List[Dict[str, Any]] = self._load_metadata()

        # Ensure index size matches metadata length
        if self.index.ntotal != len(self.metadata):
            # Keep the smaller of the two to remain consistent
            min_len = min(self.index.ntotal, len(self.metadata))
            if self.index.ntotal > min_len:
                self._shrink_index(min_len)
            if len(self.metadata) > min_len:
                self.metadata = self.metadata[:min_len]
                self._persist_metadata(overwrite=True)

    def _load_or_create_index(self):
        dim = self.embedding_provider.dimension
        if self.index_path.exists():
            idx = faiss.read_index(str(self.index_path))
            return idx
        # Cosine similarity via inner product on normalized vectors
        idx = faiss.IndexFlatIP(dim)
        return idx

    def _shrink_index(self, n: int) -> None:
        # Extract first n vectors into a new index
        dim = self.embedding_provider.dimension
        new_idx = faiss.IndexFlatIP(dim)
        xb = self._reconstruct_all()[:n]
        if len(xb) > 0:
            new_idx.add(xb)
        self.index = new_idx
        faiss.write_index(self.index, str(self.index_path))

    def _reconstruct_all(self) -> np.ndarray:
        # FAISS IndexFlatIP doesn't support reconstruction; we persist vectors alongside meta if needed.
        # Workaround: store vectors on disk as well. For simplicity, we won't reconstruct here.
        # Instead, we only support shrinking when we also trim metadata to min length and rebuild index by re-adding
        # current vectors is not available without storing them. So we avoid shrinking unless mismatch occurs at init.
        # As a safer fallback, return empty.
        return np.zeros((0, self.embedding_provider.dimension), dtype=np.float32)

    def _load_metadata(self) -> List[Dict[str, Any]]:
        if not self.meta_path.exists():
            return []
        items: List[Dict[str, Any]] = []
        with self.meta_path.open("rb") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    items.append(loads(line))
                except Exception:
                    continue
        return items

    def _persist_metadata(self, overwrite: bool = False) -> None:
        mode = "wb" if overwrite else "ab"
        if overwrite:
            # rewrite entire file
            with self.meta_path.open(mode) as f:
                for item in self.metadata:
                    f.write(dumps(item, default=str))
                    f.write(b"\n")
        else:
            # append most recent item
            if not self.metadata:
                return
            with self.meta_path.open(mode) as f:
                f.write(dumps(self.metadata[-1], default=str))
                f.write(b"\n")

    def add(self, vectors: np.ndarray, metas: List[Dict[str, Any]]) -> int:
        if vectors.dtype != np.float32:
            vectors = vectors.astype(np.float32)
        if vectors.ndim != 2:
            raise ValueError("Vectors must be 2D array")
        if vectors.shape[0] != len(metas):
            raise ValueError("Vectors and metadata length mismatch")
        with self.lock:
            self.index.add(vectors)
            self.metadata.extend(metas)
            faiss.write_index(self.index, str(self.index_path))
            self._persist_metadata(overwrite=False)
            return vectors.shape[0]

    def search(self, vector: np.ndarray, top_k: int = 5) -> List[Tuple[int, float]]:
        if vector.dtype != np.float32:
            vector = vector.astype(np.float32)
        if vector.ndim == 1:
            vector = vector[None, :]
        with self.lock:
            if self.index.ntotal == 0:
                return []
            scores, ids = self.index.search(vector, top_k)
        results: List[Tuple[int, float]] = []
        for i, score in zip(ids[0], scores[0]):
            if int(i) < 0:
                continue
            results.append((int(i), float(score)))
        return results


# ------------------------------ FastAPI App ------------------------------
class IndexRequest(BaseModel):
    url: str
    title: Optional[str] = None
    content: str
    mode: Optional[str] = None  # "auto" | "manual"


class SearchRequest(BaseModel):
    query: str
    top_k: int = 5


class SearchHit(BaseModel):
    url: str
    title: Optional[str] = None
    snippet: str
    score: float


DATA_DIR = Path(os.environ.get("INDEX_DATA_DIR", "./data")).resolve()
MODEL_NAME = os.environ.get("EMBEDDING_MODEL", "nomic-embed-text-v1.5")

embedding_provider = EmbeddingProvider(model_name=MODEL_NAME)
store = IndexStore(DATA_DIR, embedding_provider)

app = FastAPI(title="Page Memory API", version="0.1.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],  # In development; restrict in production
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


def chunk_text(content: str, min_chars: int = 400, max_chars: int = 1200) -> List[str]:
    # Split by blank lines, then group paragraphs into chunks between min and max size
    paragraphs = [p.strip() for p in re.split(r"\n\s*\n+", content) if p.strip()]
    chunks: List[str] = []
    current: List[str] = []
    current_len = 0
    for p in paragraphs:
        if current_len + len(p) + 1 <= max_chars:
            current.append(p)
            current_len += len(p) + 1
        else:
            if current_len >= min_chars:
                chunks.append("\n\n".join(current))
                current = [p]
                current_len = len(p)
            else:
                # if too small, add anyway to reach at least min_chars
                current.append(p)
                current_len += len(p) + 1
                chunks.append("\n\n".join(current))
                current, current_len = [], 0
    if current:
        chunks.append("\n\n".join(current))
    # Fallback single chunk if everything filtered out
    if not chunks and content.strip():
        chunks = [content.strip()[:max_chars]]
    return chunks


@app.get("/health")
def health() -> Dict[str, Any]:
    return {
        "status": "ok",
        "index_size": store.index.ntotal,
        "embedding_model": MODEL_NAME,
        "dimension": embedding_provider.dimension,
    }


@app.post("/index")
def index_page(req: IndexRequest) -> Dict[str, Any]:
    url = req.url.strip()
    if not url:
        raise HTTPException(status_code=400, detail="url is required")
    content = (req.content or "").strip()
    if not content:
        raise HTTPException(status_code=400, detail="content is required")

    chunks = chunk_text(content)
    vectors = embedding_provider.embed(chunks)
    metas: List[Dict[str, Any]] = []
    for chunk in chunks:
        metas.append(
            {
                "url": url,
                "title": req.title,
                "snippet": chunk[:300],
                "mode": req.mode or "manual",
            }
        )
    print(metas)
    print(vectors)
    added = store.add(vectors, metas)
    return {"added": added, "url": url}


@app.post("/search", response_model=List[SearchHit])
def search(req: SearchRequest) -> List[SearchHit]:
    query = req.query.strip()
    if not query:
        raise HTTPException(status_code=400, detail="query is required")
    qvec = embedding_provider.embed([query])
    results = store.search(qvec[0], top_k=req.top_k)
    hits: List[SearchHit] = []
    for idx, score in results:
        if idx < 0 or idx >= len(store.metadata):
            continue
        meta = store.metadata[idx]
        hits.append(
            SearchHit(
                url=meta.get("url", ""),
                title=meta.get("title"),
                snippet=meta.get("snippet", ""),
                score=float(score),
            )
        )
    return hits


@app.get("/has_url")
def has_url(url: str) -> Dict[str, bool]:
    if not url:
        raise HTTPException(status_code=400, detail="url is required")
    exists = any((m.get("url") or "") == url for m in store.metadata)
    return {"exists": exists}


