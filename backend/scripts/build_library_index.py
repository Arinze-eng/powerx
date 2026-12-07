#!/usr/bin/env python3
"""
Build the compact Arduino library index used by the library manager search.

Run at image build time, after `arduino-cli lib update-index`:

    python3 scripts/build_library_index.py [INPUT] [OUTPUT]

INPUT defaults to the library_index.json arduino-cli keeps under its data
directory (ARDUINO_DATA_DIR or ~/.arduino15). OUTPUT defaults to
VELXIO_LIBRARY_INDEX or /opt/velxio/library-index.json.gz.

The build machine has plenty of memory, so loading the full 62 MB index here
is fine. The runtime container (512 MB) only ever loads the small output.
"""

import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from app.services.library_index import DEFAULT_INDEX_PATH, build_compact, write_compact  # noqa: E402


def default_input() -> str:
    data_dir = os.environ.get("ARDUINO_DATA_DIR") or os.path.join(os.path.expanduser("~"), ".arduino15")
    return os.path.join(data_dir, "library_index.json")


def main() -> int:
    src = sys.argv[1] if len(sys.argv) > 1 else default_input()
    dst = sys.argv[2] if len(sys.argv) > 2 else DEFAULT_INDEX_PATH
    if not os.path.isfile(src):
        print(f"[library-index] no index at {src}; skipping (search will use the arduino-cli fallback)")
        return 1
    with open(src, encoding="utf-8") as f:
        raw = json.load(f)
    compact = build_compact(raw)
    write_compact(dst, compact)
    size = os.path.getsize(dst)
    print(f"[library-index] {compact['count']} libraries -> {dst} ({size / 1024 / 1024:.2f} MB gzip)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
