"""Windows end to end: install.py registers the helper, the browser's launch of it answers, the terminal route runs a CLI, uninstall removes it.

Runs only on Windows with YT_SUMMARY_WINDOWS_SMOKE=1 (the CI sets it): it writes real HKCU registry keys.
"""

import datetime as dt
import importlib.util
import json
import os
import struct
import subprocess
import sys
import time
from pathlib import Path

import pytest

###############################################################################
# Setup
###############################################################################

REPO_DIR = Path(__file__).resolve().parent.parent
HOST_NAME = "com.ytclaude.summarizer"
CHROME_KEY = rf"Software\Google\Chrome\NativeMessagingHosts\{HOST_NAME}"
RUN = sys.platform.startswith("win") and os.environ.get("YT_SUMMARY_WINDOWS_SMOKE") == "1"
pytestmark = pytest.mark.skipif(not RUN, reason="Windows smoke test: needs Windows and YT_SUMMARY_WINDOWS_SMOKE=1")


def registered_manifest() -> Path | None:
    import winreg

    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, CHROME_KEY) as key:
            return Path(winreg.QueryValue(key, None))
    except OSError:
        return None


def ask_host(launcher: Path, message: dict) -> dict:
    """What Chrome does: start the registered launcher and talk to it over stdio."""
    body = json.dumps(message).encode()
    out = subprocess.run(["cmd.exe", "/c", str(launcher)], input=struct.pack("=I", len(body)) + body, capture_output=True, timeout=120, check=False)
    (length,) = struct.unpack("=I", out.stdout[:4])
    return json.loads(out.stdout[4 : 4 + length])


def load_host_lib(path: Path):
    spec = importlib.util.spec_from_file_location("host_lib_smoke", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


###############################################################################
# Tests
###############################################################################


def test_install_register_answer_launch_uninstall(tmp_path, monkeypatch):
    monkeypatch.setenv("YT_SUMMARY_HOME", str(tmp_path / "data"))
    env = dict(os.environ)
    installed = subprocess.run([sys.executable, str(REPO_DIR / "install.py")], capture_output=True, text=True, env=env, timeout=120, check=False)
    assert installed.returncode == 0, installed.stdout + installed.stderr
    manifest_path = registered_manifest()
    assert manifest_path and manifest_path.parent == tmp_path / "data" / "host"
    launcher = Path(json.loads(manifest_path.read_text(encoding="utf-8"))["path"])
    assert launcher.suffix == ".bat"
    detected = ask_host(launcher, {"type": "detect"})
    assert detected["ok"] and detected["host_version"] and detected["platform"] == "win32"
    assert set(detected["clis"]) == {"claude", "gemini", "codex"}

    host = load_host_lib(tmp_path / "data" / "host" / "host_lib.py")
    marker = tmp_path / "ran.txt"
    fake = tmp_path / "fake cli.cmd"
    fake.write_text(f'@echo off\r\necho %* > "{marker}"\r\nexit\r\n', encoding="utf-8")
    found = {"env": {**os.environ, "PATH": os.environ["PATH"]}}
    cli = {"path": str(fake), "exe": "fake", "name": "Fake CLI", "args": ["-i"]}
    launched = host.launch_terminal(found, "Summarize the YouTube video in transcripts/x.md in exactly 5 bullet points.", dt.datetime.now(), cli)
    assert launched["message"] == "Fake CLI opened in a new terminal window."
    deadline = time.monotonic() + 30
    while not marker.exists() and time.monotonic() < deadline:
        time.sleep(0.5)
    assert '"-i" "Summarize the YouTube video in transcripts/x.md in exactly 5 bullet points."' in marker.read_text(encoding="utf-8", errors="replace")

    removed = subprocess.run([sys.executable, str(REPO_DIR / "install.py"), "--uninstall"], capture_output=True, text=True, env=env, timeout=120, check=False)
    assert removed.returncode == 0 and registered_manifest() is None
