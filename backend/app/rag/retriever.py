"""Tiny vector search over the policy documents (the "RAG" part).

- Each policy .md file is split into chunks at "## " headings.
- Chunks are embedded once with Gemini embeddings and kept in memory.
- search() embeds the query and returns the most similar chunks (cosine similarity).

If the embedding API fails (rate limit, no key), we fall back to keyword overlap
so the agent still gets an answer instead of crashing.
"""

import os
from pathlib import Path

import numpy as np

POLICY_DIR = Path(__file__).parent / "policies"
EMBED_MODEL = os.getenv("EMBED_MODEL", "models/gemini-embedding-001")

_chunks: list[dict] = []          # [{"source", "title", "text"}]
_vectors: np.ndarray | None = None
_embedder = None


def _load_chunks() -> list[dict]:
    chunks = []
    for path in sorted(POLICY_DIR.glob("*.md")):
        doc_title = ""
        for block in path.read_text(encoding="utf-8").split("\n## "):
            lines = block.strip().splitlines()
            if lines and lines[0].startswith("# "):        # the document title
                doc_title = lines[0][2:].strip()
                lines = lines[1:]
                if not lines:
                    continue
            title, body = lines[0].strip(), "\n".join(lines[1:]).strip()
            chunks.append({"source": doc_title or path.stem, "title": title, "text": body})
    return chunks


def _get_embedder():
    global _embedder
    if _embedder is None:
        from langchain_google_genai import GoogleGenerativeAIEmbeddings
        _embedder = GoogleGenerativeAIEmbeddings(model=EMBED_MODEL)
    return _embedder


def _normalize(m: np.ndarray) -> np.ndarray:
    return m / np.linalg.norm(m, axis=-1, keepdims=True)


def _ensure_index() -> None:
    global _chunks, _vectors
    if not _chunks:
        _chunks = _load_chunks()
    if _vectors is None:
        texts = [f"{c['title']}\n{c['text']}" for c in _chunks]
        _vectors = _normalize(np.array(_get_embedder().embed_documents(texts)))


def _keyword_search(query: str, k: int) -> list[dict]:
    words = {w for w in query.lower().split() if len(w) > 3}
    scored = []
    for c in _chunks:
        text = (c["title"] + " " + c["text"]).lower()
        scored.append((sum(w in text for w in words) / (len(words) or 1), c))
    scored.sort(key=lambda x: x[0], reverse=True)
    return [{**c, "score": round(s, 3)} for s, c in scored[:k]]


def search(query: str, k: int = 3) -> list[dict]:
    global _chunks
    if not _chunks:
        _chunks = _load_chunks()
    try:
        _ensure_index()
        q = _normalize(np.array(_get_embedder().embed_query(query)))
        scores = _vectors @ q                       # cosine similarity (vectors are normalized)
        top = np.argsort(scores)[::-1][:k]
        return [{**_chunks[i], "score": round(float(scores[i]), 3)} for i in top]
    except Exception:
        return _keyword_search(query, k)
