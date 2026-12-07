"""
Compact Arduino library index for the library manager's search.

Why this exists: `arduino-cli lib search` loads the whole library index
(~62 MB JSON) and returns every match with full metadata. A one-letter query
matches ~10,000 libraries, which is ~80 MB of JSON and ~650 MB of RSS for the
CLI alone. The production container has 512 MB, so such a search got the
backend OOM-killed and the whole container restarted.

The fix is to build a small index once (at image build time, see
backend/scripts/build_library_index.py) that holds only the fields the
library manager reads, and to search that in memory. The response shape is
the same as the arduino-cli path, so the frontend does not change.
"""

from __future__ import annotations

import gzip
import json
import os
from typing import Any

# Fields the library manager reads: name, latest.{version,author,sentence,
# website}, author, sentence, and the keys of releases (version dropdown).
# Long fields (paragraph, examples, dependencies) are dropped on purpose.
DEFAULT_INDEX_PATH = os.environ.get(
    "VELXIO_LIBRARY_INDEX", "/opt/velxio/library-index.json.gz"
)

# Results per search. The modal shows a scrolling list; more than this is
# noise and makes the response large for a short query.
SEARCH_LIMIT = 100

# Below this length the arduino-cli fallback is refused, because a short
# query matches most of the index and that is the memory blow-up above.
FALLBACK_MIN_QUERY = 3


def _version_key(v: str) -> tuple[int, ...]:
    """Sort key for dotted numeric versions. Non-numeric versions sort lowest."""
    parts = v.split(".")
    if any(not p.isdigit() for p in parts):
        return (0,)
    return tuple(int(p) for p in parts)


def _pick(entry: dict[str, Any], *keys: str) -> Any:
    for k in keys:
        if entry.get(k):
            return entry[k]
    return None


def build_compact(raw_index: dict[str, Any]) -> dict[str, Any]:
    """Build the compact index from a parsed library_index.json.

    The arduino-cli index is flat: one entry per (name, version). The library
    manager wants one entry per library name, with the versions as releases
    and the highest version as latest, the same shape `lib search` returns.
    """
    by_name: dict[str, list[dict[str, Any]]] = {}
    for raw in raw_index.get("libraries", []):
        name = raw.get("name")
        version = raw.get("version")
        if not name or not version:
            continue
        by_name.setdefault(name, []).append(raw)

    libs: list[dict[str, Any]] = []
    for name, entries in by_name.items():
        entries.sort(key=lambda e: _version_key(str(e["version"])))
        latest_raw = entries[-1]
        # Keep only the version keys: the frontend reads nothing else from releases.
        releases = {str(e["version"]): {"version": str(e["version"])} for e in entries}

        latest: dict[str, Any] = {
            "version": str(latest_raw["version"]),
            "author": _pick(latest_raw, "author", "maintainer") or "",
            "sentence": latest_raw.get("sentence") or "",
        }
        website = _pick(latest_raw, "website")
        if website:
            latest["website"] = website

        lib: dict[str, Any] = {
            "name": name,
            "author": latest["author"],
            "sentence": latest["sentence"],
            "category": latest_raw.get("category") or "",
            "architectures": latest_raw.get("architectures") or [],
            "types": latest_raw.get("types") or [],
            "latest": latest,
            "releases": releases,
        }
        if website:
            lib["website"] = website
        libs.append(lib)

    libs.sort(key=lambda lib: lib["name"].lower())
    return {"version": 1, "count": len(libs), "libraries": libs}


def write_compact(path: str, compact: dict[str, Any]) -> None:
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    tmp = path + ".tmp"
    with gzip.open(tmp, "wt", encoding="utf-8") as f:
        json.dump(compact, f, separators=(",", ":"))
    os.replace(tmp, path)


_cache: dict[str, Any] = {"path": None, "mtime": None, "libraries": None}


def load_compact(path: str = DEFAULT_INDEX_PATH) -> list[dict[str, Any]] | None:
    """Load the compact index once and reuse it. Returns None when it is absent."""
    try:
        mtime = os.path.getmtime(path)
    except OSError:
        return None
    if _cache["path"] == path and _cache["mtime"] == mtime and _cache["libraries"] is not None:
        return _cache["libraries"]
    with gzip.open(path, "rt", encoding="utf-8") as f:
        data = json.load(f)
    libs = data.get("libraries", [])
    _cache.update(path=path, mtime=mtime, libraries=libs)
    return libs


def search(libraries: list[dict[str, Any]], query: str, limit: int = SEARCH_LIMIT) -> list[dict[str, Any]]:
    """Rank matches: exact name, name prefix, name contains, then other fields."""
    q = query.strip().lower()
    if not q:
        return []
    exact: list[dict[str, Any]] = []
    prefix: list[dict[str, Any]] = []
    contains: list[dict[str, Any]] = []
    other: list[dict[str, Any]] = []
    for lib in libraries:
        name = lib["name"].lower()
        if name == q:
            exact.append(lib)
        elif name.startswith(q):
            prefix.append(lib)
        elif q in name:
            contains.append(lib)
        elif q in (lib.get("sentence") or "").lower() or q in (lib.get("author") or "").lower() or q in (lib.get("category") or "").lower():
            other.append(lib)
    # No early exit: the list is name-sorted, so an exact match can sit after
    # many partial matches. A full scan of ~10k entries is a few milliseconds.
    return (exact + prefix + contains + other)[:limit]
