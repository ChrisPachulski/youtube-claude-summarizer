"""Tests for native_host/yt_claude_host.py. Herdr and terminals are mocked; one test runs the real host process."""

import datetime as dt
import importlib.util
import io
import json
import struct
import subprocess
import sys
from pathlib import Path, PurePosixPath

import pytest

REPO_DIR = Path(__file__).resolve().parent.parent
HOST_PATH = REPO_DIR / "native_host" / "host_lib.py"
ENTRY_PATH = REPO_DIR / "native_host" / "yt_claude_host.py"
NOW = dt.datetime(2026, 11, 23, 13, 21, 40, tzinfo=dt.UTC)
DOC = "# YouTube transcript: T\n\n## Task\n\nSummarize this YouTube video in exactly 5 bullet points.\n\n## Transcript\n\n[00:00] hi\n"


def load_host():
    spec = importlib.util.spec_from_file_location("host_lib", HOST_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def host(tmp_path, monkeypatch):
    module = load_host()
    monkeypatch.setattr(module, "DATA_DIR", tmp_path)
    monkeypatch.setattr(module, "TRANSCRIPT_DIR", tmp_path / "transcripts")
    monkeypatch.setattr(module, "LAUNCHER_DIR", tmp_path / "launchers")
    monkeypatch.setattr(module, "SWEEP_STAMP", tmp_path / "last_sweep")        # never touch the real ~/.yt-summary
    monkeypatch.setattr(module, "WORKSPACE_REGISTRY", tmp_path / "workspaces.json")
    return module


def frame(message: dict) -> bytes:
    body = json.dumps(message).encode()
    return struct.pack("=I", len(body)) + body


def unframe(raw: bytes) -> list[dict]:
    out, i = [], 0
    while i < len(raw):
        (n,) = struct.unpack("=I", raw[i : i + 4])
        out.append(json.loads(raw[i + 4 : i + 4 + n]))
        i += 4 + n
    return out


def found(tmp_path: Path, herdr_running: bool = True) -> dict:
    return {"ok": True, "claude_path": "/bin/claude", "herdr_path": "/bin/herdr", "herdr_running": herdr_running, "env": {"PATH": "/usr/bin"}, "data_dir": str(tmp_path)}


def test_serve_answers_every_framed_message_in_order(host):
    stdin = io.BytesIO(frame({"type": "ping"}) + frame({"type": "nope"}))
    stdout = io.BytesIO()
    host.serve(stdin, stdout, {})
    replies = unframe(stdout.getvalue())
    assert replies[0] == {"ok": True, "host_version": host.HOST_VERSION}
    assert replies[1]["reason"] == "bad-request"


def test_read_message_returns_none_at_end_of_stream(host):
    assert host.read_message(io.BytesIO(b"")) is None


@pytest.mark.parametrize(
    ("message", "error"),
    [
        ({"video_id": "short", "bullets": 5, "document": DOC}, "bad video id"),
        ({"video_id": "zjkBMFhNj_g", "bullets": 7, "document": DOC}, "bullets must be"),
        ({"video_id": "zjkBMFhNj_g", "bullets": 5, "document": "  "}, "document empty"),
    ],
)
def test_validate_job_rejects_bad_input(host, message, error):
    with pytest.raises(ValueError, match=error):
        host.validate_job(message)


def test_cli_prompt_is_safe_for_every_shell(host):
    prompt = host.cli_prompt("transcripts/2026-11-23_132140_zjkBMFhNj_g.md", 10)
    assert "exactly 10 bullet points" in prompt
    assert host.SAFE_PROMPT_PATTERN.match(prompt)


def test_cli_prompt_refuses_shell_metacharacters(host):
    with pytest.raises(ValueError, match="shell could expand"):
        host.cli_prompt('transcripts/a"&b.md', 5)


def test_agent_name_matches_herdr_rule(host):
    name = host.agent_name("zjkBMFhNj_g", NOW)
    assert name == "yt-zjkbmfhnjg-132140"
    assert len(name) <= 32 and name[0].isalpha() and name == name.lower()


def test_tab_label_is_short_and_single_line(host):
    assert host.tab_label("A\n  very   long " + "x" * 80) == "YT: " + ("A very long " + "x" * 80)[:40]


def test_write_transcript_names_file_by_time_and_video(host, tmp_path):
    path = host.write_transcript({"video_id": "zjkBMFhNj_g", "document": DOC}, NOW)
    assert path == tmp_path / "transcripts" / "2026-11-23_132140_zjkBMFhNj_g.md"
    assert path.read_text(encoding="utf-8") == DOC


def test_posix_launcher_quotes_paths_with_spaces(host):
    script = host.posix_launcher("/Users/a b/claude", PurePosixPath("/Users/a b/.yt"), "Summarize it")
    assert "cd '/Users/a b/.yt' || exit 1" in script
    assert "'/Users/a b/claude' 'Summarize it'" in script


def test_windows_launcher_uses_call_and_crlf(host):
    script = host.windows_launcher(r"C:\Users\x\.local\bin\claude.exe", Path(r"C:\Users\x\.yt-summary"), "Summarize it")
    assert script.split("\r\n")[3] == r'call "C:\Users\x\.local\bin\claude.exe" "Summarize it"'
    assert "\n" not in script.replace("\r\n", "")


def test_linux_terminal_prefers_terminal_env(host, monkeypatch):
    available = {"myterm": "/opt/myterm", "xterm": "/usr/bin/xterm"}
    monkeypatch.setattr(host.shutil, "which", lambda name, path=None: available.get(name))
    commands = host.linux_terminal_commands("/tmp/s.sh", {"PATH": "/usr/bin", "TERMINAL": "myterm"})
    assert commands[0] == ["/opt/myterm", "-e", "bash", "/tmp/s.sh"]
    assert commands[-1] == ["/usr/bin/xterm", "-e", "bash", "/tmp/s.sh"]


def test_herdr_status_json_decides_running(host, monkeypatch):
    payload = {"server": {"status": "running", "running": True, "compatible": True}}
    monkeypatch.setattr(host.subprocess, "run", lambda *a, **k: subprocess.CompletedProcess(a, 0, json.dumps(payload), ""))
    assert host.herdr_server_running("/bin/herdr", {})
    payload["server"]["running"] = False
    assert not host.herdr_server_running("/bin/herdr", {})


def herdr_stub(start_reply: dict, pane_agent: str | None, workspaces: list[dict] | None = None):
    calls = []

    def run_herdr(_herdr, args, _env, _timeout):
        calls.append(args)
        if args[:2] == ["workspace", "list"]:
            return {"result": {"type": "workspace_list", "workspaces": workspaces or []}}
        if args[:2] == ["workspace", "create"]:
            return {"result": {"root_pane": {"pane_id": "w1:p1", "tab_id": "w1:t1", "workspace_id": "w1"}, "workspace": {"workspace_id": "w1"}}}
        if args[:2] == ["tab", "create"]:
            return {"result": {"root_pane": {"pane_id": "w7:p4", "tab_id": "w7:t3", "workspace_id": "w7"}, "type": "tab_created"}}
        if args[:2] == ["agent", "start"]:
            return start_reply
        if args[:2] == ["pane", "get"]:
            return {"result": {"pane": {"agent": pane_agent, "agent_status": "working"}}}
        return {"result": {"type": "ok"}}

    return run_herdr, calls


JOB = {"video_id": "zjkBMFhNj_g", "title": "Intro to LLMs", "bullets": 5, "document": DOC}


def test_launch_herdr_passes_prompt_as_claude_argument(host, tmp_path, monkeypatch):
    run_herdr, calls = herdr_stub({"result": {"type": "agent_started"}}, "claude")
    monkeypatch.setattr(host, "run_herdr", run_herdr)
    result = host.launch_herdr(found(tmp_path), JOB, "Summarize it", NOW)
    start = next(c for c in calls if c[:2] == ["agent", "start"])
    assert start[-2:] == ["--", "Summarize it"] and "--kind" in start
    assert result["route"] == "herdr" and not result["blocked"]


def test_launch_herdr_treats_start_timeout_as_success_when_claude_runs(host, tmp_path, monkeypatch):
    run_herdr, calls = herdr_stub({"error": {"code": "timeout"}}, "claude")
    monkeypatch.setattr(host, "run_herdr", run_herdr)
    assert host.launch_herdr(found(tmp_path), JOB, "Summarize it", NOW)["route"] == "herdr"
    assert not any(c[:2] == ["workspace", "close"] for c in calls)
    assert ["agent", "rename", "w1:p1", "yt-zjkbmfhnjg-132140"] in calls


def test_launch_herdr_closes_its_tab_when_claude_never_appears(host, tmp_path, monkeypatch):
    run_herdr, calls = herdr_stub({"error": {"code": "timeout"}}, None)
    monkeypatch.setattr(host, "run_herdr", run_herdr)
    monkeypatch.setattr(host.time, "sleep", lambda _s: None)
    with pytest.raises(RuntimeError, match="agent start failed"):
        host.launch_herdr(found(tmp_path), JOB, "Summarize it", NOW)
    assert ["tab", "close", "w1:t1"] in calls
    assert not any(c[:2] == ["workspace", "close"] for c in calls)


def test_first_summary_makes_the_summaries_workspace_and_labels_its_tab(host, tmp_path, monkeypatch):
    run_herdr, calls = herdr_stub({"result": {"type": "agent_started"}}, "claude")
    monkeypatch.setattr(host, "run_herdr", run_herdr)
    result = host.launch_herdr(found(tmp_path), JOB, "Summarize it", NOW)
    create = next(c for c in calls if c[:2] == ["workspace", "create"])
    assert create[create.index("--label") + 1] == "YouTube summaries" and "--focus" in create
    assert ["tab", "rename", "w1:t1", "YT: Intro to LLMs"] in calls
    assert not any(c[:2] == ["tab", "create"] for c in calls)
    assert result["tab_id"] == "w1:t1" and result["workspace_label"] == "YouTube summaries"


def test_later_summaries_open_a_tab_in_the_same_workspace(host, tmp_path, monkeypatch):
    existing = [{"workspace_id": "w2", "label": "other"}, {"workspace_id": "w7", "label": "YouTube summaries"}]
    run_herdr, calls = herdr_stub({"result": {"type": "agent_started"}}, "claude", existing)
    monkeypatch.setattr(host, "run_herdr", run_herdr)
    result = host.launch_herdr(found(tmp_path), JOB, "Summarize it", NOW)
    create = next(c for c in calls if c[:2] == ["tab", "create"])
    assert create[create.index("--workspace") + 1] == "w7"
    assert create[create.index("--label") + 1] == "YT: Intro to LLMs" and "--focus" in create
    assert not any(c[:2] == ["workspace", "create"] for c in calls)
    start = next(c for c in calls if c[:2] == ["agent", "start"])
    assert start[start.index("--pane") + 1] == "w7:p4"
    assert result["tab_id"] == "w7:t3" and result["workspace_id"] == "w7"


def busy_then(replies: list[dict], run_herdr):
    """Wrap a herdr stub so agent start answers each of replies in turn, then the stub's own reply."""
    queue = list(replies)

    def wrapped(herdr, args, env, timeout):
        if args[:2] == ["agent", "start"] and queue:
            run_herdr(herdr, args, env, timeout)
            return queue.pop(0)
        return run_herdr(herdr, args, env, timeout)

    return wrapped


BUSY = {"error": {"code": "agent_pane_busy", "message": "agent target pane w1:p1 is not an available shell"}}


def test_launch_herdr_waits_for_a_new_pane_shell_to_reach_its_prompt(host, tmp_path, monkeypatch):
    run_herdr, calls = herdr_stub({"result": {"type": "agent_started"}}, "claude")
    monkeypatch.setattr(host, "run_herdr", busy_then([BUSY, BUSY], run_herdr))
    monkeypatch.setattr(host.time, "sleep", lambda _s: None)
    result = host.launch_herdr(found(tmp_path), JOB, "Summarize it", NOW)
    assert sum(c[:2] == ["agent", "start"] for c in calls) == 3
    assert result["route"] == "herdr" and not any(c[:2] == ["tab", "close"] for c in calls)


def test_launch_herdr_gives_up_on_a_pane_that_stays_busy(host, tmp_path, monkeypatch):
    run_herdr, calls = herdr_stub(BUSY, None)
    clock = iter(range(0, 1000, 5))
    monkeypatch.setattr(host, "run_herdr", run_herdr)
    monkeypatch.setattr(host.time, "sleep", lambda _s: None)
    monkeypatch.setattr(host.time, "monotonic", lambda: next(clock))
    with pytest.raises(RuntimeError, match="agent_pane_busy"):
        host.launch_herdr(found(tmp_path), JOB, "Summarize it", NOW)
    assert sum(c[:2] == ["agent", "start"] for c in calls) == 3  # deadline 15 s on a clock that moves 5 s per read
    assert ["tab", "close", "w1:t1"] in calls


def test_launch_herdr_reports_trust_prompt_as_blocked(host, tmp_path, monkeypatch):
    run_herdr, _calls = herdr_stub({"error": {"code": "agent_not_ready"}}, "claude")
    monkeypatch.setattr(host, "run_herdr", run_herdr)
    result = host.launch_herdr(found(tmp_path), JOB, "Summarize it", NOW)
    assert result["blocked"] and "trust the folder" in result["message"]


def test_summarize_without_claude_tells_extension_to_use_browser(host, tmp_path, monkeypatch):
    monkeypatch.setattr(host, "detect", lambda _c: {**found(tmp_path), "claude_path": None})
    reply = host.summarize({"type": "summarize", **JOB}, {}, NOW)
    assert reply == {**reply, "ok": False, "reason": "no-claude"}
    assert "env" not in reply["detect"]


def test_summarize_route_terminal_skips_a_running_herdr(host, tmp_path, monkeypatch):
    monkeypatch.setattr(host, "detect", lambda _c: found(tmp_path, herdr_running=True))
    monkeypatch.setattr(host, "launch_herdr", lambda *a: pytest.fail("Herdr must not be used"))
    monkeypatch.setattr(host, "launch_terminal", lambda f, prompt, now, cli=None: {"route": "terminal", "terminal": "Terminal"})
    assert host.summarize({"type": "summarize", "route": "terminal", **JOB}, {}, NOW)["route"] == "terminal"


def test_summarize_route_herdr_without_a_server_refuses(host, tmp_path, monkeypatch):
    monkeypatch.setattr(host, "detect", lambda _c: found(tmp_path, herdr_running=False))
    monkeypatch.setattr(host, "launch_terminal", lambda *a: pytest.fail("terminal must not be used"))
    reply = host.summarize({"type": "summarize", "route": "herdr", **JOB}, {}, NOW)
    assert reply["ok"] is False and reply["reason"] == "no-herdr"


def test_summarize_rejects_an_unknown_route(host, tmp_path, monkeypatch):
    monkeypatch.setattr(host, "detect", lambda _c: found(tmp_path))
    with pytest.raises(ValueError, match="route must be"):
        host.summarize({"type": "summarize", "route": "app", **JOB}, {}, NOW)


def test_custom_prompt_job_is_valid_and_gets_a_safe_cli_prompt(host):
    job = host.validate_job({**JOB, "bullets": "custom"})
    assert job["bullets"] == "custom"
    prompt = host.cli_prompt("transcripts/2026-11-23_132140_zjkBMFhNj_g.md", "custom")
    assert "bullet" not in prompt and "Read that file first" in prompt
    assert host.SAFE_PROMPT_PATTERN.match(prompt)


def test_summarize_uses_terminal_when_herdr_is_not_running(host, tmp_path, monkeypatch):
    monkeypatch.setattr(host, "detect", lambda _c: found(tmp_path, herdr_running=False))
    seen = {}
    monkeypatch.setattr(host, "launch_terminal", lambda f, prompt, now, cli=None: seen.update(prompt=prompt) or {"route": "terminal", "terminal": "Terminal"})
    reply = host.summarize({"type": "summarize", **JOB}, {}, NOW)
    assert reply["ok"] and reply["route"] == "terminal"
    assert "transcripts/2026-11-23_132140_zjkBMFhNj_g.md" in seen["prompt"]


def test_tool_environment_drops_caller_herdr_context(host, monkeypatch):
    monkeypatch.setenv("HERDR_PANE_ID", "w9:p9")
    monkeypatch.setenv("HERDR_ENV", "1")
    env = host.tool_environment("/x")
    assert "HERDR_PANE_ID" not in env and "HERDR_ENV" not in env and env["PATH"] == "/x"


def test_find_executable_uses_config_hint_first(host, tmp_path):
    binary = tmp_path / "claude"
    binary.write_text("")
    assert host.find_executable("claude", str(binary), "") == str(binary)


def test_real_host_process_answers_ping_over_stdio(tmp_path):
    """Runs the entry script, which imports host_lib from its own folder."""
    env = {"YT_SUMMARY_HOME": str(tmp_path), "PATH": "/usr/bin:/bin", "HOME": str(tmp_path), "SYSTEMROOT": "C:\\Windows"}
    out = subprocess.run([sys.executable, str(ENTRY_PATH), "chrome-extension://iieedpeopdmggmgeobnfgdifnednfhaa/"], input=frame({"type": "ping"}), capture_output=True, env=env, timeout=30, check=False)
    assert unframe(out.stdout) == [{"ok": True, "host_version": load_host().HOST_VERSION}]


def test_real_host_answers_ping_when_the_home_folder_cannot_be_found(tmp_path):
    """Windows without USERPROFILE: Path.home() raises there, so nothing may call it while the host loads."""
    entry = str(ENTRY_PATH)
    prelude = ("import pathlib, runpy, sys\n"
               "def no_home(): raise RuntimeError('Could not determine home directory.')\n"
               "pathlib.Path.home = no_home\n"
               f"sys.path.insert(0, {str(ENTRY_PATH.parent)!r})\n"
               f"sys.argv = [{entry!r}, 'chrome-extension://iieedpeopdmggmgeobnfgdifnednfhaa/']\n"
               f"runpy.run_path({entry!r}, run_name='__main__')\n")
    env = {"YT_SUMMARY_HOME": str(tmp_path), "PATH": "/usr/bin:/bin", "SYSTEMROOT": "C:\\Windows"}
    out = subprocess.run([sys.executable, "-c", prelude], input=frame({"type": "ping"}), capture_output=True, env=env, timeout=30, check=False)
    assert unframe(out.stdout) == [{"ok": True, "host_version": load_host().HOST_VERSION}], out.stderr.decode(errors="replace")


###############################################################################
# Windows and Linux branches, simulated on any OS
###############################################################################


@pytest.fixture
def popen_log(host, monkeypatch):
    calls = []

    def fake_popen(argv, **kwargs):
        calls.append({"argv": argv, **kwargs})

    monkeypatch.setattr(host.subprocess, "Popen", fake_popen)
    for name, value in (("CREATE_NEW_CONSOLE", 0x10), ("CREATE_NEW_PROCESS_GROUP", 0x200), ("CREATE_BREAKAWAY_FROM_JOB", 0x1000000)):
        monkeypatch.setattr(host.subprocess, name, value, raising=False)
    return calls


def test_windows_terminal_route_uses_windows_terminal_with_breakaway(host, tmp_path, monkeypatch, popen_log):
    monkeypatch.setattr(host, "IS_WINDOWS", True)
    monkeypatch.setattr(host, "IS_MAC", False)
    monkeypatch.setattr(host.shutil, "which", lambda name, path=None: r"C:\Users\x\AppData\Local\Microsoft\WindowsApps\wt.exe" if name == "wt.exe" else None)
    result = host.launch_terminal({**found(tmp_path), "claude_path": r"C:\Users\x\.local\bin\claude.exe"}, "Summarize it", NOW)
    call = popen_log[0]
    assert result["terminal"] == "Windows Terminal"
    assert call["argv"][1:5] == ["-d", str(tmp_path), "cmd.exe", "/k"] and call["argv"][5].endswith(".cmd")
    assert call["creationflags"] & 0x1000000
    assert call["stdout"] is host.subprocess.DEVNULL


def test_windows_terminal_route_retries_without_breakaway(host, tmp_path, monkeypatch, popen_log):
    monkeypatch.setattr(host, "IS_WINDOWS", True)
    monkeypatch.setattr(host.shutil, "which", lambda name, path=None: None)
    attempts = []

    def picky_popen(argv, **kwargs):
        attempts.append(kwargs["creationflags"])
        if kwargs["creationflags"] & 0x1000000:
            raise PermissionError(5, "Access is denied")

    monkeypatch.setattr(host.subprocess, "Popen", picky_popen)
    result = host.launch_terminal({**found(tmp_path), "claude_path": r"C:\c\claude.exe"}, "Summarize it", NOW)
    assert result["terminal"] == "Command Prompt"
    assert attempts == [0x10 | 0x200 | 0x1000000, 0x10 | 0x200]


def test_linux_terminal_route_runs_launcher_in_first_terminal(host, tmp_path, monkeypatch, popen_log):
    monkeypatch.setattr(host, "IS_WINDOWS", False)
    monkeypatch.setattr(host, "IS_MAC", False)
    monkeypatch.setattr(host.shutil, "which", lambda name, path=None: "/usr/bin/gnome-terminal" if name == "gnome-terminal" else None)
    result = host.launch_terminal(found(tmp_path, herdr_running=False), "Summarize it", NOW)
    argv = popen_log[0]["argv"]
    assert result["terminal"] == "gnome-terminal"
    assert argv[:3] == ["/usr/bin/gnome-terminal", "--", "bash"] and argv[3].endswith(".sh")
    assert popen_log[0]["start_new_session"] is True
    assert "/bin/claude 'Summarize it'" in Path(argv[3]).read_text()


def test_linux_without_any_terminal_raises(host, tmp_path, monkeypatch, popen_log):
    monkeypatch.setattr(host, "IS_WINDOWS", False)
    monkeypatch.setattr(host, "IS_MAC", False)
    monkeypatch.setattr(host.shutil, "which", lambda name, path=None: None)
    with pytest.raises(RuntimeError, match="no terminal emulator"):
        host.launch_terminal(found(tmp_path), "Summarize it", NOW)


def test_mac_terminal_route_opens_terminal_app(host, tmp_path, monkeypatch, popen_log):
    monkeypatch.setattr(host, "IS_WINDOWS", False)
    monkeypatch.setattr(host, "IS_MAC", True)
    host.launch_terminal(found(tmp_path), "Summarize it", NOW)
    argv = popen_log[0]["argv"]
    assert argv[:3] == ["open", "-a", "Terminal"] and argv[3].endswith(".command")


def test_windows_extra_bin_dirs_cover_native_and_npm_installs(host, tmp_path, monkeypatch):
    monkeypatch.setattr(host, "IS_WINDOWS", True)
    monkeypatch.setenv("APPDATA", str(tmp_path / "Roaming"))
    dirs = host.extra_bin_dirs(tmp_path)
    assert tmp_path / ".local" / "bin" in dirs
    assert tmp_path / "Roaming" / "npm" in dirs


###############################################################################
# 14-day retention and bringing the window forward
###############################################################################

DAY = 24 * 3600


def test_prune_transcripts_removes_only_files_older_than_14_days(host, tmp_path):
    import os

    folder = tmp_path / "transcripts"
    folder.mkdir()
    now = 1_800_000_000.0
    for name, age_days in (("old.md", 15), ("edge.md", 13.9), ("new.md", 1)):
        f = folder / name
        f.write_text("x")
        os.utime(f, (now - age_days * DAY, now - age_days * DAY))
    assert host.prune_transcripts(folder, now) == ["old.md"]
    assert sorted(p.name for p in folder.iterdir()) == ["edge.md", "new.md"]


def test_prune_tabs_still_closes_workspaces_recorded_before_tabs(host, tmp_path, monkeypatch):
    now = 1_800_000_000.0
    registry = tmp_path / "workspaces.json"
    entries = [
        {"workspace_id": "w1", "label": "YT: a", "created": now - 15 * DAY},
        {"workspace_id": "w2", "label": "YT: b", "created": now - 15 * DAY},
        {"workspace_id": "w3", "label": "YT: c", "created": now - 15 * DAY},
        {"workspace_id": "w4", "label": "YT: d", "created": now - 15 * DAY},
        {"workspace_id": "w5", "label": "YT: e", "created": now - 2 * DAY},
    ]
    host.save_registry(registry, entries)
    live = {"w1": {"label": "YT: a", "focused": False}, "w2": {"label": "renamed by user", "focused": False}, "w3": {"label": "YT: c", "focused": True}}
    calls = []

    def run_herdr(_h, args, _env, _t):
        calls.append(args)
        if args[:2] == ["workspace", "get"]:
            return {"result": {"workspace": live[args[2]]}} if args[2] in live else {"error": {"code": "not_found"}}
        return {"result": {"type": "ok"}}

    monkeypatch.setattr(host, "run_herdr", run_herdr)
    assert host.prune_tabs("/bin/herdr", {}, registry, now) == ["w1"]
    assert ["workspace", "close", "w1"] in calls and not any(c[:2] == ["workspace", "close"] and c[2] != "w1" for c in calls)
    assert [e["workspace_id"] for e in host.load_registry(registry)] == ["w2", "w3", "w5"]


def test_sweep_runs_at_most_hourly(host, tmp_path, monkeypatch):
    monkeypatch.setattr(host, "SWEEP_STAMP", tmp_path / "last_sweep")
    monkeypatch.setattr(host, "WORKSPACE_REGISTRY", tmp_path / "workspaces.json")
    first = host.sweep(found(tmp_path), 1_800_000_000.0)
    second = host.sweep(found(tmp_path), 1_800_000_000.0 + 60)
    third = host.sweep(found(tmp_path), 1_800_000_000.0 + 3601)
    assert "transcripts_removed" in first and second == {} and "transcripts_removed" in third


def test_launch_herdr_records_tab_and_raises_window(host, tmp_path, monkeypatch):
    run_herdr, _calls = herdr_stub({"result": {"type": "agent_started"}}, "claude")
    monkeypatch.setattr(host, "run_herdr", run_herdr)
    monkeypatch.setattr(host, "WORKSPACE_REGISTRY", tmp_path / "workspaces.json")
    monkeypatch.setattr(host, "focus_herdr_window", lambda env: ["/System/Applications/Utilities/Terminal.app"])
    result = host.launch_herdr(found(tmp_path), JOB, "Summarize it", NOW)
    assert result["raised"] == ["/System/Applications/Utilities/Terminal.app"]
    assert host.load_registry(tmp_path / "workspaces.json")[0] == {"workspace_id": "w1", "tab_id": "w1:t1", "label": "YT: Intro to LLMs", "created": NOW.timestamp()}


@pytest.mark.parametrize(
    ("args", "is_tui"),
    [
        ("/Users/x/.local/bin/herdr", True),
        ("herdr --session work", True),
        (r"C:\Users\x\bin\herdr.exe", True),
        ("/Users/x/.local/bin/herdr --machine othermachine api snapshot", False),
        ("/Users/x/.local/bin/herdr server", False),
        ("/Users/x/Herdr Core.app/Contents/MacOS/herdr-core hold", False),
    ],
)
def test_is_herdr_tui_matches_only_the_interactive_client(host, args, is_tui):
    assert host.is_herdr_tui(args) is is_tui


def test_host_app_for_walks_to_the_terminal_app_and_skips_ssh(host):
    table = {
        10: (9, "/usr/local/bin/herdr"),
        9: (8, "-zsh"),
        8: (1, "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal"),
        20: (19, "/usr/local/bin/herdr"),
        19: (1, "sshd-session: me@notty"),
    }
    assert host.host_app_for(10, table) == "/System/Applications/Utilities/Terminal.app"
    assert host.host_app_for(20, table) is None
    assert host.herdr_window_owners(table) == [10]


def test_prune_tabs_closes_only_our_expired_unfocused_tabs(host, tmp_path, monkeypatch):
    now = 1_800_000_000.0
    registry = tmp_path / "workspaces.json"
    old = now - 15 * DAY
    entries = [
        {"workspace_id": "w1", "tab_id": "w1:t1", "label": "YT: a", "created": old},
        {"workspace_id": "w1", "tab_id": "w1:t2", "label": "YT: b", "created": old},
        {"workspace_id": "w1", "tab_id": "w1:t3", "label": "YT: c", "created": old},
        {"workspace_id": "w1", "tab_id": "w1:t4", "label": "YT: d", "created": now - DAY},
    ]
    host.save_registry(registry, entries)
    live = {"w1:t1": {"label": "YT: a", "focused": False, "workspace_id": "w1"}, "w1:t2": {"label": "YT: b", "focused": True, "workspace_id": "w1"}}
    calls = []

    def run_herdr(_h, args, _env, _t):
        calls.append(args)
        if args[:2] == ["tab", "get"]:
            return {"result": {"tab": live[args[2]]}} if args[2] in live else {"error": {"code": "tab_not_found"}}
        return {"result": {"type": "ok"}}

    monkeypatch.setattr(host, "run_herdr", run_herdr)
    assert host.prune_tabs("/bin/herdr", {}, registry, now) == ["w1:t1"]
    assert [c for c in calls if c[1] == "close"] == [["tab", "close", "w1:t1"]]
    assert [e["tab_id"] for e in host.load_registry(registry)] == ["w1:t2", "w1:t4"]


###############################################################################
# Claude desktop app route, on each OS
###############################################################################


def test_open_app_on_mac_uses_open_with_the_claude_link(host, monkeypatch, popen_log):
    monkeypatch.setattr(host, "IS_WINDOWS", False)
    monkeypatch.setattr(host, "IS_MAC", True)
    monkeypatch.setattr(host, "claude_app_installed", lambda env: True)
    reply = host.open_claude_app({"PATH": "/usr/bin"}, "Summarize it & go?")
    assert reply["ok"] and reply["route"] == "app"
    assert popen_log[0]["argv"] == ["open", "claude://claude.ai/new?q=Summarize%20it%20%26%20go%3F&surface=chat"]


def test_open_app_on_linux_uses_xdg_open(host, monkeypatch, popen_log):
    monkeypatch.setattr(host, "IS_WINDOWS", False)
    monkeypatch.setattr(host, "IS_MAC", False)
    monkeypatch.setattr(host, "claude_app_installed", lambda env: True)
    monkeypatch.setattr(host.shutil, "which", lambda name, path=None: "/usr/bin/xdg-open" if name == "xdg-open" else None)
    host.open_claude_app({"PATH": "/usr/bin"}, "hi")
    assert popen_log[0]["argv"] == ["/usr/bin/xdg-open", "claude://claude.ai/new?q=hi&surface=chat"]


def test_open_app_on_linux_falls_back_to_gio(host, monkeypatch):
    monkeypatch.setattr(host, "IS_WINDOWS", False)
    monkeypatch.setattr(host, "IS_MAC", False)
    monkeypatch.setattr(host.shutil, "which", lambda name, path=None: "/usr/bin/gio" if name == "gio" else None)
    assert host.url_opener("claude://claude.ai/new", {"PATH": "/usr/bin"}) == ["/usr/bin/gio", "open", "claude://claude.ai/new"]


def test_open_app_on_windows_uses_startfile(host, monkeypatch, popen_log):
    monkeypatch.setattr(host, "IS_WINDOWS", True)
    monkeypatch.setattr(host, "IS_MAC", False)
    monkeypatch.setattr(host, "claude_app_installed", lambda env: True)
    opened = []
    monkeypatch.setattr(host.os, "startfile", opened.append, raising=False)
    assert host.open_claude_app({"PATH": ""}, "line 1\nline 2")["ok"]
    assert opened == ["claude://claude.ai/new?q=line%201%0Aline%202&surface=chat"] and popen_log == []


def test_open_app_without_the_app_says_so(host, monkeypatch, popen_log):
    monkeypatch.setattr(host, "claude_app_installed", lambda env: False)
    reply = host.open_claude_app({"PATH": ""})
    assert reply == {**reply, "ok": False, "reason": "no-app"} and popen_log == []


def test_claude_app_detection_on_windows_reads_the_claude_protocol_key(host, monkeypatch):
    import types

    monkeypatch.setattr(host, "IS_WINDOWS", True)
    opened = []

    class Key:
        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    def open_key(root, path):
        opened.append((root, path))
        if path != r"claude\shell\open\command":
            raise OSError("missing")
        return Key()

    monkeypatch.setitem(sys.modules, "winreg", types.SimpleNamespace(HKEY_CLASSES_ROOT="HKCR", OpenKey=open_key))
    assert host.claude_app_installed({}) is True
    assert opened == [("HKCR", r"claude\shell\open\command")]


def test_claude_app_detection_on_linux_asks_xdg_mime(host, monkeypatch):
    monkeypatch.setattr(host, "IS_WINDOWS", False)
    monkeypatch.setattr(host, "IS_MAC", False)
    monkeypatch.setattr(host.shutil, "which", lambda name, path=None: "/usr/bin/xdg-mime" if name == "xdg-mime" else None)
    replies = iter(["claude-desktop.desktop\n", ""])
    monkeypatch.setattr(host.subprocess, "run", lambda argv, **k: subprocess.CompletedProcess(argv, 0, next(replies), ""))
    assert host.claude_app_installed({"PATH": "/usr/bin"}) is True
    assert host.claude_app_installed({"PATH": "/usr/bin"}) is False


def test_claude_app_detection_on_mac_falls_back_to_spotlight(host, tmp_path, monkeypatch):
    monkeypatch.setattr(host, "IS_WINDOWS", False)
    monkeypatch.setattr(host, "IS_MAC", True)
    monkeypatch.setattr(host.Path, "is_dir", lambda self: False)
    seen = []
    monkeypatch.setattr(host.subprocess, "run", lambda argv, **k: seen.append(argv) or subprocess.CompletedProcess(argv, 0, "/Volumes/Apps/Claude.app\n", ""))
    assert host.claude_app_installed({"PATH": "/usr/bin"}) is True
    assert seen[0][0] == "mdfind" and "com.anthropic.claudefordesktop" in seen[0][1]


def test_handle_open_app_routes_to_open_claude_app(host, monkeypatch):
    monkeypatch.setattr(host, "open_claude_app", lambda env, prefill, model=None: {"ok": True, "route": "app", "path": env["PATH"], "prefill": prefill, "model": model})
    reply = host.handle({"type": "open-app", "prefill": "Summarize it", "model": "claude-haiku-5-5"}, {})
    assert reply["ok"] and reply["route"] == "app" and reply["path"] and reply["prefill"] == "Summarize it" and reply["model"] == "claude-haiku-5-5"


def test_claude_app_link_caps_q_like_the_app_and_refuses_overlong_links(host):
    link = host.claude_app_link("a" * 20000)
    assert link == "claude://claude.ai/new?q=" + "a" * 14336 + "&surface=chat"
    assert host.claude_app_link("") == "claude://claude.ai/new?surface=chat"
    with pytest.raises(ValueError, match="too long"):
        host.claude_app_link("\u00e9" * 6000)



###############################################################################
# IDE route: Claude Code extension in VS Code and its forks
###############################################################################


def make_home(tmp_path: Path, *folders: str) -> Path:
    home = tmp_path / "home"
    home.mkdir()
    for folder in folders:
        (home / folder / "extensions" / "anthropic.claude-code-2.1.0-darwin-arm64").mkdir(parents=True)
    return home


def test_ide_editors_finds_the_claude_code_extension_in_each_editor(host, tmp_path):
    home = make_home(tmp_path, ".cursor", ".vscode-oss")
    assert host.ide_editors(home) == [{"name": "Cursor", "scheme": "cursor"}, {"name": "VSCodium", "scheme": "vscodium"}]


def test_ide_editors_follow_the_preference_order(host, tmp_path):
    home = make_home(tmp_path, ".vscode-oss", ".vscode-insiders", ".windsurf", ".cursor", ".vscode")
    assert [e["scheme"] for e in host.ide_editors(home)] == ["vscode", "cursor", "windsurf", "vscode-insiders", "vscodium"]


def test_ide_editors_skip_editors_without_the_extension(host, tmp_path):
    home = make_home(tmp_path, ".cursor")
    (home / ".vscode" / "extensions" / "ms-python.python-2024.1.0").mkdir(parents=True)
    (home / ".windsurf" / "extensions").mkdir(parents=True)                                # empty folder
    (home / ".vscode-insiders" / "extensions").mkdir(parents=True)
    (home / ".vscode-insiders" / "extensions" / "anthropic.claude-code-1.0.0").write_text("a file, not an install")
    assert host.ide_editors(home) == [{"name": "Cursor", "scheme": "cursor"}]
    assert host.ide_editors(tmp_path / "nobody") == []


def test_detect_reports_ide_editors(host, tmp_path, monkeypatch):
    home = make_home(tmp_path, ".vscode")
    monkeypatch.setattr(host.Path, "home", classmethod(lambda cls: home))
    monkeypatch.setattr(host, "find_executable", lambda *a: None)
    monkeypatch.setattr(host, "claude_app_installed", lambda env: False)
    found = host.detect({})
    assert found["ide_editors"] == [{"name": "VS Code", "scheme": "vscode"}]
    assert found["host_version"] == host.HOST_VERSION


def test_host_version_is_1_2_0_or_later_for_the_ide_route(host):
    assert tuple(int(n) for n in host.HOST_VERSION.split(".")) >= (1, 2, 0)


def test_ide_link_encodes_the_prompt(host):
    link = host.ide_link("vscode", "Summarize /Users/a b/x & y?.md \u00e9\nnext")
    assert link == "vscode://anthropic.claude-code/open?prompt=Summarize%20%2FUsers%2Fa%20b%2Fx%20%26%20y%3F.md%20%C3%A9%0Anext"
    assert host.ide_link("vscode-insiders", "hi").startswith("vscode-insiders://anthropic.claude-code/open?prompt=")
    with pytest.raises(ValueError, match="too long"):
        host.ide_link("cursor", "\u00e9" * 6000)


EDITORS = [{"name": "Cursor", "scheme": "cursor"}, {"name": "VS Code", "scheme": "vscode"}]


def test_open_ide_writes_the_transcript_and_opens_the_first_editor(host, tmp_path, monkeypatch, popen_log):
    monkeypatch.setattr(host, "IS_WINDOWS", False)
    monkeypatch.setattr(host, "IS_MAC", True)
    reply = host.open_ide(JOB, NOW, {"PATH": "/usr/bin"}, EDITORS)
    path = tmp_path / "transcripts" / "2026-11-23_132140_zjkBMFhNj_g.md"
    assert path.read_text(encoding="utf-8") == DOC
    assert reply["ok"] and reply["route"] == "ide" and reply["editor"] == "Cursor" and reply["transcript_path"] == str(path)
    assert "Press Enter" in reply["message"]
    url = popen_log[0]["argv"][1]
    assert popen_log[0]["argv"][0] == "open"
    assert url.startswith("cursor://anthropic.claude-code/open?prompt=")
    prompt = host.urllib.parse.unquote(url.split("prompt=")[1])
    assert prompt == host.cli_prompt(str(path), 5, check_safe=False)
    assert str(path) in prompt and "exactly 5 bullet points" in prompt


def test_open_ide_custom_prompt_and_unsafe_absolute_path(host, tmp_path, monkeypatch, popen_log):
    monkeypatch.setattr(host, "IS_WINDOWS", False)
    monkeypatch.setattr(host, "IS_MAC", True)
    spaced = tmp_path / "Jane Doe's files"
    monkeypatch.setattr(host, "DATA_DIR", spaced)
    monkeypatch.setattr(host, "TRANSCRIPT_DIR", spaced / "transcripts")
    reply = host.open_ide({**JOB, "bullets": "custom"}, NOW, {"PATH": "/usr/bin"}, EDITORS)
    prompt = host.urllib.parse.unquote(popen_log[0]["argv"][1].split("prompt=")[1])
    assert reply["ok"] and "Jane Doe's files" in prompt and "bullet" not in prompt


def test_open_ide_on_windows_uses_startfile(host, monkeypatch, popen_log):
    monkeypatch.setattr(host, "IS_WINDOWS", True)
    monkeypatch.setattr(host, "IS_MAC", False)
    opened = []
    monkeypatch.setattr(host.os, "startfile", opened.append, raising=False)
    assert host.open_ide(JOB, NOW, {"PATH": ""}, EDITORS[1:])["editor"] == "VS Code"
    assert len(opened) == 1 and opened[0].startswith("vscode://anthropic.claude-code/open?prompt=") and popen_log == []


def test_open_ide_on_linux_uses_xdg_open(host, monkeypatch, popen_log):
    monkeypatch.setattr(host, "IS_WINDOWS", False)
    monkeypatch.setattr(host, "IS_MAC", False)
    monkeypatch.setattr(host.shutil, "which", lambda name, path=None: "/usr/bin/xdg-open" if name == "xdg-open" else None)
    host.open_ide(JOB, NOW, {"PATH": "/usr/bin"}, EDITORS)
    assert popen_log[0]["argv"][0] == "/usr/bin/xdg-open" and popen_log[0]["argv"][1].startswith("cursor://")


def test_open_ide_without_an_editor_is_an_error_and_writes_nothing(host, tmp_path, monkeypatch, popen_log):
    reply = host.open_ide(JOB, NOW, {"PATH": ""}, [])
    assert reply["ok"] is False and reply["reason"] == "no-ide" and "Claude Code extension" in reply["message"]
    assert popen_log == [] and not (tmp_path / "transcripts").exists()


def test_handle_open_ide_routes_to_open_ide(host, tmp_path, monkeypatch):
    monkeypatch.setattr(host, "detect", lambda config: {"env": {"PATH": ""}, "editors": EDITORS})
    monkeypatch.setattr(host, "open_url", lambda url, env: seen.append(url))
    seen = []
    reply = host.handle({"type": "open-ide", **JOB}, {})
    assert reply["ok"] and reply["route"] == "ide" and seen[0].startswith("cursor://anthropic.claude-code/open?prompt=")
    bad = host.safe_handle({"type": "open-ide", **JOB, "video_id": "bad"}, {})
    assert bad["ok"] is False


###############################################################################
# Model choice: Claude, Gemini (Antigravity or Gemini CLI), Codex
###############################################################################

AGY = {"path": "/bin/agy", "exe": "agy", "name": "Antigravity CLI", "args": ["-i"]}
CODEX = {"path": "/bin/codex", "exe": "codex", "name": "Codex CLI", "args": []}


def test_provider_clis_prefers_antigravity_over_gemini_and_marks_missing(host):
    clis = host.provider_clis({"claude": "/bin/claude", "agy": "/bin/agy", "gemini": "/bin/gemini", "codex": None})
    assert clis["claude"] == {"path": "/bin/claude", "exe": "claude", "name": "Claude Code", "args": []}
    assert clis["gemini"] == AGY
    assert clis["codex"] is None
    assert host.provider_clis({"gemini": "/bin/gemini"})["gemini"]["exe"] == "gemini"


def test_find_executables_asks_the_login_shell_once(host, monkeypatch):
    asked = []
    monkeypatch.setattr(host, "login_shell_path", lambda: asked.append(1) or "/shell/bin")
    monkeypatch.setattr(host.shutil, "which", lambda name, path=None: f"/shell/bin/{name}" if path == "/shell/bin" and name != "gemini" else None)
    found = host.find_executables({"claude": None, "agy": None, "gemini": None}, "/usr/bin")
    assert found == {"claude": "/shell/bin/claude", "agy": "/shell/bin/agy", "gemini": None}
    assert asked == [1]


def test_summarize_with_gemini_runs_agy_with_its_interactive_flag(host, tmp_path, monkeypatch):
    monkeypatch.setattr(host, "detect", lambda _c: {**found(tmp_path, herdr_running=False), "clis": {"claude": None, "gemini": AGY, "codex": None}})
    seen = {}
    monkeypatch.setattr(host, "launch_terminal", lambda f, prompt, now, cli=None: seen.update(cli=cli) or {"route": "terminal", "terminal": "Terminal"})
    reply = host.summarize({"type": "summarize", "provider": "gemini", **JOB}, {}, NOW)
    assert reply["ok"] and seen["cli"] == AGY


def test_summarize_without_the_provider_cli_names_what_is_missing(host, tmp_path, monkeypatch):
    monkeypatch.setattr(host, "detect", lambda _c: {**found(tmp_path), "clis": {"claude": None, "gemini": None, "codex": None}})
    reply = host.summarize({"type": "summarize", "provider": "codex", **JOB}, {}, NOW)
    assert reply["ok"] is False and reply["reason"] == "no-codex" and "Codex CLI" in reply["message"]


def test_summarize_rejects_an_unknown_provider(host, tmp_path, monkeypatch):
    monkeypatch.setattr(host, "detect", lambda _c: found(tmp_path))
    with pytest.raises(ValueError, match="provider must be"):
        host.summarize({"type": "summarize", "provider": "grok", **JOB}, {}, NOW)


def test_launch_herdr_starts_the_provider_agent_kind_with_its_arguments(host, tmp_path, monkeypatch):
    run_herdr, calls = herdr_stub({"result": {"type": "agent_started"}}, "agy")
    monkeypatch.setattr(host, "run_herdr", run_herdr)
    result = host.launch_herdr(found(tmp_path), JOB, "Summarize it", NOW, AGY)
    start = next(c for c in calls if c[:2] == ["agent", "start"])
    assert start[start.index("--kind") + 1] == "agy" and start[-3:] == ["--", "-i", "Summarize it"]
    assert result["cli"] == "Antigravity CLI" and "Antigravity CLI is summarizing" in result["message"]


def test_launch_herdr_waits_for_the_provider_agent_after_a_timeout(host, tmp_path, monkeypatch):
    run_herdr, calls = herdr_stub({"error": {"code": "timeout"}}, "codex")
    monkeypatch.setattr(host, "run_herdr", run_herdr)
    assert host.launch_herdr(found(tmp_path), JOB, "Summarize it", NOW, CODEX)["route"] == "herdr"
    assert not any(c[:2] == ["tab", "close"] for c in calls)


def test_launchers_put_provider_arguments_before_the_prompt(host):
    posix = host.posix_launcher("/bin/agy", Path("/h/.yt"), "Summarize it", ["-i"])
    assert "/bin/agy -i 'Summarize it'" in posix
    windows = host.windows_launcher(r"C:\a\agy.exe", Path(r"C:\h"), "Summarize it", ["-i"])
    assert windows.split("\r\n")[3] == r'call "C:\a\agy.exe" "-i" "Summarize it"'


def test_mac_terminal_route_runs_codex_and_names_it(host, tmp_path, monkeypatch, popen_log):
    monkeypatch.setattr(host, "IS_WINDOWS", False)
    monkeypatch.setattr(host, "IS_MAC", True)
    result = host.launch_terminal(found(tmp_path), "Summarize it", NOW, CODEX)
    assert result["message"] == "Codex CLI opened in a new Terminal window."
    assert "/bin/codex 'Summarize it'" in Path(popen_log[0]["argv"][3]).read_text()


def test_codex_app_link_fills_the_prompt_and_the_workspace(host):
    url = host.codex_app_link("Summarize /h/t a.md & go", PurePosixPath("/h/.yt"))
    assert url == "codex://new?prompt=Summarize%20%2Fh%2Ft%20a.md%20%26%20go&path=%2Fh%2F.yt"


def test_open_codex_app_starts_a_background_codex_run_with_the_choice(host, monkeypatch, popen_log):
    monkeypatch.setattr(host, "codex_app_installed", lambda env: True)
    reply = host.open_codex_app({"provider": "codex", "model": "gpt-6.1-terra", "effort": "high", **JOB}, NOW, {"PATH": "/usr/bin"}, "/bin/codex")
    assert reply["ok"] and reply["route"] == "app" and reply["choice_applied"]
    argv = popen_log[0]["argv"]
    assert argv[1:3] == [str(host.HOST_SCRIPT), "--codex-app-run"]
    job = json.loads(Path(argv[3]).read_text(encoding="utf-8"))
    assert job["argv"][:10] == ["/bin/codex", "exec", "--json", "--skip-git-repo-check", "--sandbox", "read-only", "--disable", "hooks", "--cd", str(host.DATA_DIR)]
    assert job["argv"][10:14] == ["-m", "gpt-6.1-terra", "-c", "model_reasoning_effort=high"]
    assert job["argv"][-1] == job["prompt"] and job["prompt"].startswith("Summarize the YouTube video in ")
    assert Path(reply["transcript_path"]).read_text(encoding="utf-8") == DOC


def test_open_codex_app_refuses_when_the_app_or_the_cli_is_missing(host, monkeypatch, popen_log):
    monkeypatch.setattr(host, "codex_app_installed", lambda env: False)
    reply = host.open_codex_app({"provider": "codex", **JOB}, NOW, {"PATH": "/usr/bin"}, "/bin/codex")
    assert reply == {**reply, "ok": False, "reason": "no-app"} and popen_log == []
    monkeypatch.setattr(host, "codex_app_installed", lambda env: True)
    reply = host.open_codex_app({"provider": "codex", **JOB}, NOW, {"PATH": "/usr/bin"}, None)
    assert reply == {**reply, "ok": False, "reason": "no-codex"} and popen_log == []


def fake_codex(tmp_path: Path, body: str) -> Path:
    run = tmp_path / "run.json"
    script = tmp_path / "fake_codex.py"
    script.write_text(body)
    run.write_text(json.dumps({"argv": [sys.executable, str(script)], "prompt": "Summarize it"}))
    return run


def test_run_codex_app_opens_the_thread_codex_names_once_it_ends(host, tmp_path, monkeypatch):
    opened = []
    monkeypatch.setattr(host, "open_url", lambda url, env: opened.append(url))
    run = fake_codex(tmp_path, 'import json\nprint("not json")\nprint(json.dumps({"type": "thread.started", "thread_id": "01a281c1-92dc-7972-b67c-578633f496e1"}))\n')
    assert host.run_codex_app(run, {"PATH": "/usr/bin"}) == 0
    assert opened == ["codex://threads/01a281c1-92dc-7972-b67c-578633f496e1"] and not run.exists()


def test_run_codex_app_falls_back_to_the_filled_in_prompt(host, tmp_path, monkeypatch):
    opened = []
    monkeypatch.setattr(host, "open_url", lambda url, env: opened.append(url))
    run = fake_codex(tmp_path, 'import json, sys\nprint(json.dumps({"type": "thread.started", "thread_id": "01a281c1-92dc-7972-b67c-578633f496e1"}))\nsys.exit(3)\n')
    assert host.run_codex_app(run, {"PATH": "/usr/bin"}) == 3
    assert len(opened) == 1 and opened[0].startswith("codex://new?prompt=Summarize%20it")
    with pytest.raises(ValueError):
        host.codex_thread_link("x; rm")


AG_STATUS = {"cascadeModelConfigData": {
    "clientModelConfigs": [{"label": label, "modelOrAlias": {"model": model}} for label, model in (
        ("Gemini 4 Neon (High)", "M532"), ("Gemini 4 Neon (Low)", "M534"), ("Gemini 4 Carbon (High)", "M427"), ("Gemini 4 Carbon (Low)", "M438"))],
    "defaultOverrideModelConfig": {"modelOrAlias": {"model": "M532"}}}}


def test_antigravity_model_names_the_menu_entry_and_falls_back(host):
    assert host.antigravity_model(AG_STATUS, "gemini-4-neon", "low") == ("M534", "Gemini 4 Neon (Low)")
    assert host.antigravity_model(AG_STATUS, "gemini-4-carbon", "xhigh") == ("M427", "Gemini 4 Carbon (High)")   # no XHigh: the next one down
    assert host.antigravity_model(AG_STATUS, "gemini-4-carbon", "medium") == ("M438", "Gemini 4 Carbon (Low)")
    assert host.antigravity_model(AG_STATUS, "gemini-4-carbon", None) == ("M427", "Gemini 4 Carbon (High)")
    assert host.antigravity_model(AG_STATUS, "gemini-4-argon", "high") == ("M532", "Gemini 4 Neon (High)")      # not in the app: its default
    assert host.antigravity_model(AG_STATUS, None, None) == ("M532", "Gemini 4 Neon (High)")
    with pytest.raises(ValueError):
        host.antigravity_model({}, None, None)


def test_antigravity_tokens_reads_the_newest_from_the_apps_storage(host, tmp_path):
    old, new = "11111111-2222-3333-4444-555555555555", "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
    (tmp_path / "000003.log").write_bytes(b"x_http://127.0.0.1:54572\x00\x01agy_session_csrf_token%\x01" + old.encode() + b"..agy_session_csrf_token%\x01" + new.encode())
    (tmp_path / "LOG").write_bytes(b"agy_session_csrf_token%\x01" + b"9" * 36)
    assert host.antigravity_tokens(tmp_path) == [new, old]
    assert host.antigravity_tokens(tmp_path / "missing") == []


def test_send_to_antigravity_starts_the_conversation_and_sends_with_the_model_and_one_read(host, monkeypatch, tmp_path):
    calls = []

    def fake_call(port, token, method, body, timeout=10):
        calls.append((port, token, method, body))
        return {"userStatus": AG_STATUS} if method == "GetUserStatus" else {"cascadeId": "c-1"} if method == "StartCascade" else {}

    monkeypatch.setattr(host, "antigravity_ports", lambda env: [54571, 54572])
    monkeypatch.setattr(host, "antigravity_tokens", lambda: ["tok"])
    monkeypatch.setattr(host, "antigravity_call", fake_call)
    transcript = tmp_path / "t.md"
    assert host.send_to_antigravity("Summarize it", transcript, "gemini-4-neon", "low", {}) == ("c-1", "Gemini 4 Neon (Low)")
    assert [c[2] for c in calls] == ["GetUserStatus", "StartCascade", "SendUserCascadeMessage"]
    assert calls[1][3] == {"source": "CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT", "requestedModel": "M534"}
    planner = calls[2][3]["cascadeConfig"]["plannerConfig"]
    assert calls[2][3]["items"] == [{"text": "Summarize it"}] and planner["planModel"] == "M534"
    assert planner["toolConfig"]["permissionConfig"]["effectiveGrants"] == {"allow": [f"read_file({transcript})"]}


def test_antigravity_session_waits_no_longer_than_its_limit(host, monkeypatch):
    monkeypatch.setattr(host, "antigravity_ports", lambda env: [])
    monkeypatch.setattr(host.time, "sleep", lambda s: None)
    with pytest.raises(TimeoutError):
        host.antigravity_session({}, wait=0)


def test_open_antigravity_app_sends_it_on_macos(host, monkeypatch):
    opened = []
    monkeypatch.setattr(host, "IS_MAC", True)
    monkeypatch.setattr(host, "antigravity_app_installed", lambda env: True)
    monkeypatch.setattr(host, "open_url", lambda url, env: opened.append(url))
    monkeypatch.setattr(host, "send_to_antigravity", lambda prompt, path, model, effort, env: ("c-1", f"{model} {effort}"))
    monkeypatch.setattr(host, "start_antigravity_open", lambda cascade, env, now: "terminal")
    reply = host.handle({"type": "open-app", "provider": "gemini", **JOB, "model": "gemini-4-neon", "effort": "high"}, {})
    assert reply["ok"] and reply["route"] == "app" and reply["choice_applied"]
    assert reply["message"] == "Sent to the Antigravity app on gemini-4-neon high. The app opens on it."
    monkeypatch.setattr(host, "start_antigravity_open", lambda cascade, env, now: "")
    assert host.handle({"type": "open-app", "provider": "gemini", **JOB}, {})["message"].endswith("the newest conversation in the app's sidebar.")
    assert opened == ["antigravity://open", "antigravity://open"]
    monkeypatch.setattr(host, "antigravity_app_installed", lambda env: False)
    assert host.handle({"type": "open-app", "provider": "gemini", **JOB}, {})["reason"] == "no-app"


class FakeAx:
    def __init__(self, trusted):
        self.trusted = trusted

    def AXIsProcessTrusted(self):
        return self.trusted


def test_the_conversation_opens_from_the_helper_when_trusted_else_from_terminal(host, monkeypatch, popen_log, tmp_path):
    cascade = "9009ab7c-82e5-4be2-a54d-5cf8ab390489"
    monkeypatch.setattr(host, "LAUNCHER_DIR", tmp_path / "launchers")
    monkeypatch.setattr(host, "TERMINAL_UNTRUSTED", tmp_path / "terminal_not_trusted")
    monkeypatch.setattr(host, "ax_api", lambda: (None, None, FakeAx(True)))
    assert host.start_antigravity_open(cascade, {}, NOW) == "helper"
    assert popen_log[0]["argv"][1:] == [str(host.HOST_SCRIPT), "--antigravity-open", cascade]
    monkeypatch.setattr(host, "ax_api", lambda: (None, None, FakeAx(False)))
    assert host.start_antigravity_open(cascade, {}, NOW) == "terminal"
    assert popen_log[1]["argv"][:4] == ["open", "-g", "-a", "Terminal"]
    script = Path(popen_log[1]["argv"][4])
    assert script.suffix == ".command" and f"--antigravity-open {cascade} >/dev/null" in script.read_text()
    (tmp_path / "terminal_not_trusted").write_text("x")
    assert host.start_antigravity_open(cascade, {}, NOW) == "" and len(popen_log) == 2


def test_open_antigravity_conversation_takes_only_a_conversation_id(host, monkeypatch):
    with pytest.raises(ValueError):
        host.open_antigravity_conversation("x; rm -rf ~", {})
    monkeypatch.setattr(host.subprocess, "run", lambda *a, **kw: subprocess.CompletedProcess(a, 1, "", ""))
    assert host.open_antigravity_conversation("9009ab7c-82e5-4be2-a54d-5cf8ab390489", {}) == "app not running"


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS quarantine")
def test_launchers_lose_the_browsers_quarantine_on_macos(host, tmp_path):
    path = tmp_path / "x.command"
    path.write_text("#!/bin/bash\n")
    subprocess.run(["xattr", "-w", "com.apple.quarantine", "0081;6b237dc4;Brave;", str(path)], check=True)
    host.clear_quarantine(path)
    assert "com.apple.quarantine" not in subprocess.run(["xattr", str(path)], capture_output=True, text=True).stdout
    host.clear_quarantine(path)                                    # nothing left to remove is fine


def test_two_launchers_in_the_same_second_get_their_own_files(host, monkeypatch, tmp_path):
    monkeypatch.setattr(host, "LAUNCHER_DIR", tmp_path / "launchers")
    first = host.write_launcher("codex\n", ".command", NOW)
    second = host.write_launcher("agy\n", ".command", NOW)
    assert first != second and first.read_text() == "codex\n" and second.read_text() == "agy\n"
    assert second.name == f"{NOW:%Y-%m-%d_%H%M%S}-1.command"


def test_open_antigravity_app_fills_the_prompt_in_when_the_send_fails(host, monkeypatch):
    opened = []
    monkeypatch.setattr(host, "IS_MAC", True)
    monkeypatch.setattr(host, "antigravity_app_installed", lambda env: True)
    monkeypatch.setattr(host, "open_url", lambda url, env: opened.append(url))

    def fail(*args):
        raise TimeoutError("the Antigravity app's local server did not answer")

    monkeypatch.setattr(host, "send_to_antigravity", fail)
    reply = host.handle({"type": "open-app", "provider": "gemini", **JOB}, {})
    assert reply["ok"] and not reply["choice_applied"] and "did not answer" in reply["message"] and "Press Enter" in reply["message"]
    assert opened[0] == "antigravity://open" and opened[1].startswith("antigravity://open?prompt=Summarize%20the%20YouTube%20video%20in%20")
    monkeypatch.setattr(host, "IS_MAC", False)
    opened.clear()
    assert not host.handle({"type": "open-app", "provider": "gemini", **JOB}, {})["choice_applied"]
    assert len(opened) == 1 and opened[0].startswith("antigravity://open?prompt=")


###############################################################################
# Editors: VS Code and its forks found from product.json, and T3 Code
###############################################################################


def write_product(root: Path, app: str, scheme: str, folder: str, name: str) -> Path:
    path = root / app / "Contents" / "Resources" / "app" / "product.json"
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps({"urlProtocol": scheme, "dataFolderName": folder, "nameLong": name, "nameShort": name}), encoding="utf-8")
    return path


def add_extension(home: Path, folder: str, name: str) -> None:
    (home / folder / "extensions" / name).mkdir(parents=True)


def test_read_product_takes_scheme_folder_and_a_friendly_name(host, tmp_path):
    vscode = host.read_product(write_product(tmp_path, "Visual Studio Code.app", "vscode", ".vscode", "Visual Studio Code"))
    assert vscode == {"scheme": "vscode", "folder": ".vscode", "name": "VS Code"}
    trae = host.read_product(write_product(tmp_path, "Trae.app", "trae", ".trae", "Trae"))
    assert trae["name"] == "Trae"
    bad = tmp_path / "bad.json"
    bad.write_text('{"urlProtocol": "x"}')
    assert host.read_product(bad) is None


def test_vscode_editors_lists_every_fork_found_and_which_models_each_can_take(host, tmp_path):
    home = tmp_path / "home"
    add_extension(home, ".cursor", "anthropic.claude-code-2.1.0")
    add_extension(home, ".trae", "openai.chatgpt-26.1.0")
    add_extension(home, ".vscode", "ms-python.python-1")
    products = [{"scheme": "trae", "folder": ".trae", "name": "Trae"}, {"scheme": "vscode", "folder": ".vscode", "name": "VS Code"}]
    editors = host.vscode_editors(home, products)
    assert [e["id"] for e in editors] == ["vscode", "cursor", "trae"]
    by_id = {e["id"]: e for e in editors}
    assert by_id["cursor"]["claude"] and not by_id["cursor"]["codex"]
    assert by_id["trae"]["codex"] and not by_id["trae"]["claude"]
    assert not by_id["vscode"]["claude"]


def test_all_editors_adds_t3_code_for_the_installed_clis(host, tmp_path, monkeypatch):
    monkeypatch.setattr(host, "product_json_paths", lambda home: [])
    monkeypatch.setattr(host, "app_installed", lambda scheme, bundle, bundles, env: scheme == "t3code")
    editors = host.all_editors({}, {"claude": "/bin/claude", "codex": None}, tmp_path)
    assert editors == [{"id": "t3code", "name": "T3 Code", "scheme": "t3code", "kind": "t3code", "claude": True, "codex": False}]


CURSOR = {"id": "cursor", "name": "Cursor", "scheme": "cursor", "kind": "vscode", "claude": True, "codex": True}
T3 = {"id": "t3code", "name": "T3 Code", "scheme": "t3code", "kind": "t3code", "claude": True, "codex": True}


def test_open_ide_opens_the_chosen_editor_with_the_claude_link(host, monkeypatch, popen_log):
    monkeypatch.setattr(host, "IS_WINDOWS", False)
    monkeypatch.setattr(host, "IS_MAC", True)
    reply = host.open_ide({**JOB, "editor": "cursor"}, NOW, {"PATH": "/usr/bin"}, [{**CURSOR, "id": "vscode", "scheme": "vscode", "name": "VS Code"}, CURSOR])
    assert reply["editor"] == "Cursor" and reply["clipboard"] is False
    assert popen_log[0]["argv"][1].startswith("cursor://anthropic.claude-code/open?prompt=")


def test_open_ide_for_codex_copies_the_prompt_and_opens_the_codex_panel(host, monkeypatch, popen_log):
    monkeypatch.setattr(host, "IS_WINDOWS", False)
    monkeypatch.setattr(host, "IS_MAC", True)
    copied = []
    monkeypatch.setattr(host, "copy_to_clipboard", lambda text, env: copied.append(text))
    reply = host.open_ide({**JOB, "provider": "codex", "editor": "cursor"}, NOW, {"PATH": "/usr/bin"}, [CURSOR])
    assert reply["clipboard"] is True and "Cmd+V" in reply["message"] and "Codex panel" in reply["message"]
    assert copied[0].startswith("Summarize the YouTube video in ") and copied[0].endswith("the video details and the transcript.")
    assert popen_log[0]["argv"] == ["open", "cursor://openai.chatgpt/"]


def test_open_ide_for_t3_code_copies_the_prompt_and_opens_the_app(host, monkeypatch, popen_log):
    monkeypatch.setattr(host, "IS_WINDOWS", False)
    monkeypatch.setattr(host, "IS_MAC", False)
    monkeypatch.setattr(host.shutil, "which", lambda name, path=None: "/usr/bin/xdg-open" if name == "xdg-open" else None)
    monkeypatch.setattr(host, "copy_to_clipboard", lambda text, env: None)
    reply = host.open_ide({**JOB, "editor": "t3code"}, NOW, {"PATH": "/usr/bin"}, [CURSOR, T3])
    assert reply["editor"] == "T3 Code" and "a new thread, press Ctrl+V" in reply["message"]
    assert popen_log[0]["argv"] == ["/usr/bin/xdg-open", "t3code://app"]


def test_open_ide_names_a_chosen_editor_that_cannot_take_the_model(host, popen_log):
    reply = host.open_ide({**JOB, "provider": "codex", "editor": "vscode"}, NOW, {"PATH": ""}, [{**CURSOR, "id": "vscode", "name": "VS Code", "codex": False}])
    assert reply["ok"] is False and reply["message"] == "VS Code with OpenAI's Codex extension was not found."
    assert popen_log == []


@pytest.mark.parametrize(("mac", "windows", "tools", "expected"), [
    (True, False, {}, (["pbcopy"], "utf-8")),
    (False, True, {}, (["clip"], "utf-16")),
    (False, False, {"xclip": "/usr/bin/xclip"}, (["/usr/bin/xclip", "-selection", "clipboard"], "utf-8")),
])
def test_clipboard_command_per_os(host, monkeypatch, mac, windows, tools, expected):
    monkeypatch.setattr(host, "IS_MAC", mac)
    monkeypatch.setattr(host, "IS_WINDOWS", windows)
    monkeypatch.setattr(host.shutil, "which", lambda name, path=None: tools.get(name))
    assert host.clipboard_command({"PATH": "/usr/bin"}) == expected


###############################################################################
# Rex route
###############################################################################


def rex_stub(sessions: list[dict], calls: list[list[str]]):
    def run(argv, **_kw):
        calls.append(argv[1:])
        if argv[1:3] == ["ls", "--json"]:
            return subprocess.CompletedProcess(argv, 0, json.dumps({"sessions": sessions}), "")
        return subprocess.CompletedProcess(argv, 0, json.dumps({"window_id": "window:1", "block_ids": ["block:1"]}), "")

    return run


def test_launch_rex_makes_the_summaries_session_on_first_use(host, tmp_path, monkeypatch):
    calls = []
    monkeypatch.setattr(host, "IS_MAC", False)
    monkeypatch.setattr(host.subprocess, "run", rex_stub([], calls))
    result = host.launch_rex({**found(tmp_path), "rex_path": "/bin/rex"}, JOB, "Summarize it", NOW, AGY)
    new = calls[1]
    assert new[:2] == ["new", "YouTube summaries"] and new[new.index("--window") + 1] == "YT: Intro to LLMs"
    assert new[new.index("--") + 1 :] == ["/bin/agy", "-i", "Summarize it"] and new[new.index("--cwd") + 1] == str(tmp_path)
    assert result["route"] == "rex" and result["message"] == "Antigravity CLI is summarizing in a new Rex window."


def test_launch_rex_adds_a_window_to_the_existing_session(host, tmp_path, monkeypatch):
    calls = []
    monkeypatch.setattr(host, "IS_MAC", False)
    monkeypatch.setattr(host.subprocess, "run", rex_stub([{"session_id": "session:9", "label": "YouTube summaries"}], calls))
    host.launch_rex({**found(tmp_path), "rex_path": "/bin/rex"}, JOB, "Summarize it", NOW)
    run = calls[1]
    assert run[:3] == ["run", "-s", "session:9"] and run[run.index("--label") + 1] == "YT: Intro to LLMs"
    assert run[-2:] == ["/bin/claude", "Summarize it"]


def test_launch_rex_reports_a_failed_rex_command(host, tmp_path, monkeypatch):
    monkeypatch.setattr(host.subprocess, "run", lambda argv, **kw: subprocess.CompletedProcess(argv, 4, "", "Error: server unreachable"))
    with pytest.raises(RuntimeError, match="rex ls failed \\(exit 4\\): Error: server unreachable"):
        host.launch_rex({**found(tmp_path), "rex_path": "/bin/rex"}, JOB, "Summarize it", NOW)


def test_rex_server_check_never_starts_a_server(host, monkeypatch):
    seen = []
    monkeypatch.setattr(host.subprocess, "run", lambda argv, **kw: seen.append(argv) or subprocess.CompletedProcess(argv, 0, "endpoint: unix:///run/rex.sock\n", ""))
    assert host.rex_server_running("/bin/rex", {}) is True
    assert seen[0] == ["/bin/rex", "--autostart=false", "server", "status"]
    monkeypatch.setattr(host.subprocess, "run", lambda argv, **kw: subprocess.CompletedProcess(argv, 4, "", "unreachable"))
    assert host.rex_server_running("/bin/rex", {}) is False


def test_summarize_route_rex_needs_a_running_rex_server(host, tmp_path, monkeypatch):
    monkeypatch.setattr(host, "detect", lambda _c: {**found(tmp_path), "rex_path": "/bin/rex", "rex_running": False})
    reply = host.summarize({"type": "summarize", "route": "rex", **JOB}, {}, NOW)
    assert reply["ok"] is False and reply["reason"] == "no-rex"
    monkeypatch.setattr(host, "detect", lambda _c: {**found(tmp_path), "rex_path": "/bin/rex", "rex_running": True})
    monkeypatch.setattr(host, "launch_rex", lambda f, job, prompt, now, cli=None: {"route": "rex"})
    monkeypatch.setattr(host, "launch_herdr", lambda *a: pytest.fail("Herdr must not be used"))
    assert host.summarize({"type": "summarize", "route": "rex", **JOB}, {}, NOW)["route"] == "rex"



# ---- which model each CLI will run ----


def test_models_read_claude_codex_and_gemini_settings(host, tmp_path):
    (tmp_path / ".claude").mkdir()
    (tmp_path / ".claude" / "settings.json").write_text('{"model": "claude-opus-5-5"}')
    (tmp_path / ".codex").mkdir()
    (tmp_path / ".codex" / "config.toml").write_text('model = "gpt-6.2-sol"  # main\n\n[profiles.fast]\nmodel = "gpt-6-luna"\n')
    (tmp_path / ".gemini").mkdir()
    (tmp_path / ".gemini" / "settings.json").write_text('{"model": {"name": "gemini-4-neon"}}')
    clis = {"gemini": {"exe": "gemini"}}
    assert host.configured_models({}, clis, tmp_path) == {
        "claude": {"id": "claude-opus-5-5", "effort": None, "source": "Claude Code settings"},
        "codex": {"id": "gpt-6.2-sol", "effort": None, "source": "Codex config"},
        "gemini": {"id": "gemini-4-neon", "effort": None, "source": "Gemini CLI settings"},
    }


def test_models_env_wins_and_a_profile_model_is_not_the_default(host, tmp_path):
    (tmp_path / ".claude").mkdir()
    (tmp_path / ".claude" / "settings.json").write_text('{"model": "opus"}')
    (tmp_path / ".codex").mkdir()
    (tmp_path / ".codex" / "config.toml").write_text('[profiles.fast]\nmodel = "gpt-6-luna"\n')
    env = {"ANTHROPIC_MODEL": "sonnet", "GEMINI_MODEL": "gemini-4-carbon"}
    models = host.configured_models(env, {"gemini": {"exe": "gemini"}}, tmp_path)
    assert models["claude"] == {"id": "sonnet", "effort": None, "source": "ANTHROPIC_MODEL"}
    assert models["codex"] is None
    assert models["gemini"] == {"id": "gemini-4-carbon", "effort": None, "source": "Gemini CLI settings"}


def test_models_take_antigravitys_last_used_model_from_its_newest_log(host, tmp_path):
    logs = tmp_path / ".gemini" / "antigravity-cli" / "log"
    logs.mkdir(parents=True)
    line = 'I1216 model_config_manager.go:379] Propagating selected model override to backend: label="{}"\n'
    (logs / "cli-1.log").write_text(line.format("Gemini 4 Carbon (Low)"))
    newest = logs / "cli-2.log"
    newest.write_text(line.format("Gemini 4 Neon (Medium)") + line.format("Gemini 4 Neon (High)"))
    import os
    os.utime(logs / "cli-1.log", (1, 1))
    assert host.configured_models({}, {"gemini": {"exe": "agy"}}, tmp_path)["gemini"] == {"id": "Gemini 4 Neon (High)", "effort": None, "source": "last used in Antigravity"}


def test_models_name_antigravitys_default_from_its_model_list_once_fetched(host, tmp_path):
    logs = tmp_path / ".gemini" / "antigravity-cli" / "log"
    logs.mkdir(parents=True)
    (logs / "cli.log").write_text('Propagating selected model override to backend: label="Gemini 4 Neon (Low)"\n')
    host.agy_catalog_path().write_text(json.dumps({"fetched": 1, "models": [{"id": "gemini-4-neon-high", "name": "Gemini 4 Neon (High)"}]}))
    assert host.configured_models({}, {"gemini": {"exe": "agy"}}, tmp_path)["gemini"] == {"id": "Gemini 4 Neon (High)", "effort": None, "source": "Antigravity's default"}


def test_models_are_none_when_nothing_is_set(host, tmp_path):
    assert host.configured_models({}, {"gemini": {"exe": "agy"}}, tmp_path) == {"claude": None, "codex": None, "gemini": None}



# ---- chosen model and effort ----


def test_check_choice_refuses_anything_that_could_act_as_a_flag_or_path(host):
    assert host.check_choice("claude-opus-5-5", "high") == ("claude-opus-5-5", "high")
    assert host.check_choice("", None) == (None, None)
    for bad in ("--dangerously-skip-permissions", "../x", "opus high", "a" * 81, 5):
        with pytest.raises(ValueError):
            host.check_choice(bad, None)
    with pytest.raises(ValueError):
        host.check_choice(None, "extreme")


def test_choice_args_per_cli_go_before_the_clis_own_arguments(host):
    assert host.choice_args("claude", "opus", "xhigh") == ["--model", "opus", "--effort", "xhigh"]
    assert host.choice_args("codex", "gpt-6.1-terra", "high") == ["-m", "gpt-6.1-terra", "-c", "model_reasoning_effort=high"]
    assert host.choice_args("agy", "gemini-4-neon", "high", {"gemini-4-neon-high"}) == ["--model", "gemini-4-neon-high"]
    assert host.choice_args("agy", "gemini-4-neon", "max", {"gemini-4-neon-high"}) == ["--model", "gemini-4-neon", "--effort", "max"]
    assert host.choice_args("agy", None, "low") == ["--effort", "low"]
    assert host.choice_args("gemini", "gemini-4-neon", "high") == []
    assert host.choice_args("claude", None, None) == []
    cli = {"exe": "agy", "args": ["-i"], "path": "/bin/agy"}
    assert host.with_choice(cli, "gemini-4-carbon", "low", {"gemini-4-carbon-low"})["args"] == ["--model", "gemini-4-carbon-low", "-i"]


def test_codex_catalog_lists_the_pickers_models_with_their_efforts(host, tmp_path):
    (tmp_path / ".codex").mkdir()
    (tmp_path / ".codex" / "models_cache.json").write_text(json.dumps({"models": [
        {"slug": "gpt-6.2-sol", "display_name": "GPT-6.2-Sol", "visibility": "list", "priority": 3, "default_reasoning_level": "low", "supported_reasoning_levels": [{"effort": "low"}, {"effort": "high"}, {"effort": "ultra"}]},
        {"slug": "gpt-reserve", "display_name": "GPT-Reserve", "visibility": "hide", "priority": 4},
        {"slug": "gpt-6.3-astra", "display_name": "GPT-6.3-Astra", "visibility": "list", "priority": 1, "supported_reasoning_levels": [{"effort": "medium"}, {"effort": "persistent"}]},
    ]}))
    assert host.codex_catalog({}, tmp_path) == [
        {"id": "gpt-6.3-astra", "name": "GPT-6.3-Astra", "efforts": ["medium"], "default_effort": None},
        {"id": "gpt-6.2-sol", "name": "GPT-6.2-Sol", "efforts": ["low", "high", "ultra"], "default_effort": "low"},
    ]


def test_agy_models_are_cached_for_a_day_and_grouped_into_families(host, tmp_path, monkeypatch):
    calls = []
    listing = "Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-neon-low\tGemini 4 Neon (Low)\ngemini-4-carbon-medium\tGemini 4 Carbon (Medium)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\ngemini-pro-orchestrator\tOrchestrator (Carbon)\n"
    monkeypatch.setattr(host.subprocess, "run", lambda argv, **kw: calls.append(argv) or subprocess.CompletedProcess(argv, 0, listing, ""))
    models = host.agy_models("/bin/agy", {}, 1000.0)
    assert len(models) == 5 and calls == [["/bin/agy", "models"]]
    assert host.agy_models("/bin/agy", {}, 1000.0 + 3600) == models and len(calls) == 1
    assert host.agy_models("/bin/agy", {}, 1000.0 + 90000, refresh=False) == models and len(calls) == 1
    assert host.gemini_families(models) == [
        {"id": "gemini-4-neon", "name": "Gemini 4 Neon", "efforts": ["low", "high"]},
        {"id": "gemini-4-carbon", "name": "Gemini 4 Carbon", "efforts": ["medium"]},
    ]


def test_summarize_puts_the_choice_on_the_cli_and_clears_an_old_codex_app_choice(host, tmp_path, monkeypatch):
    seen = {}
    monkeypatch.setattr(host, "detect", lambda _c, refresh_catalog=False: {**found(tmp_path), "clis": {"codex": {"path": "/bin/codex", "exe": "codex", "name": "Codex CLI", "args": []}}, "herdr_running": False})
    monkeypatch.setattr(host, "launch_terminal", lambda f, prompt, now, cli=None: seen.update(cli=cli) or {"route": "terminal"})
    (host.DATA_DIR / ".codex").mkdir()
    (host.DATA_DIR / ".codex" / "config.toml").write_text(host.CODEX_PROJECT_HEADER + '\nmodel = "gpt-6-luna"\n')
    reply = host.summarize({"type": "summarize", "route": "terminal", "provider": "codex", "model": "gpt-6.2-sol", "effort": "xhigh", **JOB}, {}, NOW)
    assert reply["ok"] and seen["cli"]["args"] == ["-m", "gpt-6.2-sol", "-c", "model_reasoning_effort=xhigh"]
    assert not (host.DATA_DIR / ".codex" / "config.toml").exists()
    with pytest.raises(ValueError):
        host.summarize({"type": "summarize", "route": "terminal", "provider": "codex", "model": "-x", **JOB}, {}, NOW)


def test_claude_app_link_names_the_model(host):
    assert "model=claude-opus-5-5" in host.claude_app_link("hi", "claude-opus-5-5")
    assert "model=" not in host.claude_app_link("hi")


def test_models_report_the_default_effort_too(host, tmp_path):
    (tmp_path / ".claude").mkdir()
    (tmp_path / ".claude" / "settings.json").write_text('{"effortLevel": "high"}')
    (tmp_path / ".codex").mkdir()
    (tmp_path / ".codex" / "config.toml").write_text('model = "gpt-6.3-astra"\nmodel_reasoning_effort = "max"\n')
    models = host.configured_models({"CLAUDE_CODE_EFFORT_LEVEL": "low"}, {}, tmp_path)
    assert models["claude"] == {"id": None, "effort": "low", "source": "Claude Code settings"}
    assert models["codex"] == {"id": "gpt-6.3-astra", "effort": "max", "source": "Codex config"}


def test_detect_fetches_the_agy_list_only_when_asked(host, tmp_path, monkeypatch):
    seen = []
    monkeypatch.setattr(host, "detect", lambda config, refresh_catalog=False: seen.append(refresh_catalog) or {"ok": True, "env": {}})
    monkeypatch.setattr(host, "sweep", lambda *a: None)
    host.handle({"type": "detect"}, {})
    host.handle({"type": "detect", "refresh": True}, {})
    assert seen == [False, True]
