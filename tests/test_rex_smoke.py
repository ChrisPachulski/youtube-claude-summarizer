"""Rex end to end against the real rex binary: the route makes the summaries session, then adds a window, each running the CLI with the prompt.

Runs only with YT_SUMMARY_REX_SMOKE=1 and rex on PATH (the CI installs Rex on Linux and sets it); it creates a Rex session.
"""

import datetime as dt
import importlib.util
import json
import os
import shutil
import subprocess
import time
from pathlib import Path

import pytest

###############################################################################
# Setup
###############################################################################

REPO_DIR = Path(__file__).resolve().parent.parent
REX = shutil.which("rex")
RUN = os.environ.get("YT_SUMMARY_REX_SMOKE") == "1" and REX is not None
pytestmark = pytest.mark.skipif(not RUN, reason="Rex smoke test: needs rex and YT_SUMMARY_REX_SMOKE=1")


def load_host_lib():
    spec = importlib.util.spec_from_file_location("host_lib_rex", REPO_DIR / "native_host" / "host_lib.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def wait_for(path: Path, seconds: float) -> str:
    deadline = time.monotonic() + seconds
    while not path.exists() and time.monotonic() < deadline:
        time.sleep(0.5)
    return path.read_text(encoding="utf-8") if path.exists() else ""


###############################################################################
# Tests
###############################################################################


def test_rex_route_runs_the_cli_in_the_summaries_session(tmp_path, monkeypatch):
    monkeypatch.setenv("YT_SUMMARY_HOME", str(tmp_path))
    host = load_host_lib()
    env = host.tool_environment(os.environ["PATH"])
    assert host.rex_server_running(REX, env) or subprocess.run([REX, "server", "start"], check=False).returncode == 0
    assert host.rex_server_running(REX, env)
    fake = tmp_path / "fake-cli"
    fake.write_text('#!/bin/sh\nprintf "%s|" "$@" >> "$MARK"\nsleep 20\n', encoding="utf-8")
    fake.chmod(0o755)
    marks = [tmp_path / "first.txt", tmp_path / "second.txt"]
    for index, mark in enumerate(marks):
        cli = {"path": "/usr/bin/env", "exe": "fake", "name": "Fake CLI", "args": [f"MARK={mark}", str(fake), "-i"]}
        job = {"video_id": "zjkBMFhNj_g", "title": f"Probe {index}", "bullets": 5, "document": "x"}
        result = host.launch_rex({"rex_path": REX, "env": env}, job, "Summarize it", dt.datetime.now(), cli)
        assert result["route"] == "rex" and result["tab_label"] == f"YT: Probe {index}"
        assert wait_for(mark, 20) == "-i|Summarize it|"
    sessions = json.loads(subprocess.run([REX, "ls", "--json"], capture_output=True, text=True, check=True).stdout)["sessions"]
    assert [s["label"] for s in sessions].count("YouTube summaries") == 1
