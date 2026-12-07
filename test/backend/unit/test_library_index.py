"""
test_library_index.py: the library manager search runs on the compact index.

Regression for the container restarts on www.minis.publicvm.com: a one-letter
library search made arduino-cli load the 62 MB library index and print ~80 MB
of JSON, which got the 512 MB backend OOM-killed and the whole container
restarted. The search now reads a small index built at image build time.

The fixture rows below have the shape of arduino-cli's flat library_index.json
(one row per name and version).
"""
from __future__ import annotations

import asyncio
import subprocess
import sys
from pathlib import Path
from unittest import mock

import pytest

_REPO = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(_REPO / "backend"))

from app.services import library_index as li  # noqa: E402
from app.services.arduino_cli import ArduinoCLIService  # noqa: E402

RAW = {
    "libraries": [
        {"name": "Servo", "version": "1.1.8", "author": "Arduino", "sentence": "Servo library", "category": "Motors", "architectures": ["avr"], "types": ["Arduino"]},
        {"name": "Servo", "version": "1.1.10", "author": "Arduino", "sentence": "Servo library, newer", "category": "Motors", "architectures": ["avr"], "types": ["Arduino"], "website": "https://example.com/servo"},
        {"name": "Servo", "version": "1.1.9", "author": "Arduino", "sentence": "Servo library, middle", "category": "Motors"},
        {"name": "DHT sensor library", "version": "1.4.7", "author": "Adafruit", "sentence": "Temp and humidity", "category": "Sensors"},
        {"name": "DHT kxn", "version": "0.1.0", "author": "someone", "sentence": "Another DHT driver", "category": "Sensors"},
        {"name": "Blink", "version": "2.0.0", "author": "Ana", "sentence": "Makes an LED blink", "category": "Other"},
        {"name": "NoVersion", "author": "x"},
        {"version": "1.0.0", "author": "x"},
    ]
}


def test_build_groups_rows_by_name_and_picks_highest_numeric_version():
    compact = li.build_compact(RAW)
    by_name = {lib["name"]: lib for lib in compact["libraries"]}

    assert compact["count"] == len(compact["libraries"]) == 4
    assert set(by_name) == {"Servo", "DHT sensor library", "DHT kxn", "Blink"}

    servo = by_name["Servo"]
    # 1.1.10 > 1.1.9 > 1.1.8: numeric, not lexical, comparison.
    assert servo["latest"]["version"] == "1.1.10"
    assert servo["latest"]["sentence"] == "Servo library, newer"
    assert set(servo["releases"]) == {"1.1.8", "1.1.9", "1.1.10"}
    # The frontend reads nothing from a release but its version key.
    assert servo["releases"]["1.1.9"] == {"version": "1.1.9"}
    assert servo["website"] == "https://example.com/servo"


def test_build_skips_rows_without_name_or_version():
    names = [lib["name"] for lib in li.build_compact(RAW)["libraries"]]
    assert "NoVersion" not in names
    assert len(names) == 4


def test_build_output_is_sorted_by_name_case_insensitively():
    names = [lib["name"] for lib in li.build_compact(RAW)["libraries"]]
    assert names == sorted(names, key=str.lower)


def test_search_ranks_exact_then_prefix_then_contains_then_other_fields():
    libs = li.build_compact(RAW)["libraries"]
    # "dht": no exact name; "DHT kxn" and "DHT sensor library" are prefix matches.
    assert [lib["name"] for lib in li.search(libs, "dht")][:2] == ["DHT kxn", "DHT sensor library"]
    # "blink" matches exactly, case-insensitively.
    assert li.search(libs, "BLINK")[0]["name"] == "Blink"
    # "temp" is only in a sentence: found through the other-fields pass.
    assert [lib["name"] for lib in li.search(libs, "temp")] == ["DHT sensor library"]
    # "sensor": a contains match in one name, and a category match on the other.
    names = [lib["name"] for lib in li.search(libs, "sensor")]
    assert names == ["DHT sensor library", "DHT kxn"]


def test_search_empty_and_no_match():
    libs = li.build_compact(RAW)["libraries"]
    assert li.search(libs, "   ") == []
    assert li.search(libs, "zzzqqq") == []


def test_search_respects_limit():
    libs = [{"name": f"Lib{i:03d}", "sentence": "", "author": "", "category": ""} for i in range(250)]
    assert len(li.search(libs, "lib")) == li.SEARCH_LIMIT
    assert len(li.search(libs, "lib", limit=5)) == 5


def test_write_then_load_round_trip_and_cache(tmp_path):
    path = str(tmp_path / "idx" / "library-index.json.gz")
    compact = li.build_compact(RAW)
    li.write_compact(path, compact)

    assert not Path(path + ".tmp").exists()
    loaded = li.load_compact(path)
    assert loaded == compact["libraries"]
    # Same file, same mtime: the cached list is returned, not re-read.
    assert li.load_compact(path) is loaded


def test_load_returns_none_when_index_is_absent(tmp_path):
    assert li.load_compact(str(tmp_path / "missing.json.gz")) is None


def test_service_search_uses_compact_index_without_running_arduino_cli():
    libs = li.build_compact(RAW)["libraries"]
    svc = ArduinoCLIService.__new__(ArduinoCLIService)
    svc.cli_path = "arduino-cli"

    with mock.patch("app.services.library_index.load_compact", return_value=libs), \
         mock.patch.object(subprocess, "run", side_effect=AssertionError("arduino-cli must not run")):
        result = asyncio.run(svc.search_libraries("a"))

    assert result["success"] is True
    assert result["libraries"] == li.search(libs, "a")


def test_service_refuses_short_query_when_no_index_is_built():
    svc = ArduinoCLIService.__new__(ArduinoCLIService)
    svc.cli_path = "arduino-cli"

    with mock.patch("app.services.library_index.load_compact", return_value=None), \
         mock.patch.object(subprocess, "run", side_effect=AssertionError("arduino-cli must not run")):
        result = asyncio.run(svc.search_libraries("a"))

    assert result["success"] is False
    assert "at least 3 characters" in result["error"]


@pytest.mark.parametrize("q", ["dht", "  servo  "])
def test_service_search_strips_query(q):
    libs = li.build_compact(RAW)["libraries"]
    svc = ArduinoCLIService.__new__(ArduinoCLIService)
    svc.cli_path = "arduino-cli"
    with mock.patch("app.services.library_index.load_compact", return_value=libs):
        result = asyncio.run(svc.search_libraries(q))
    assert result["success"] is True
    assert result["libraries"] == li.search(libs, q)
