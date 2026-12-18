"""Functions of the native messaging host (yt_claude_host.py is the entry point).

The browser starts the host, sends one JSON message per request over stdin
(4-byte native-endian length prefix, UTF-8 JSON body) and reads the reply from
stdout in the same framing.

Requests (provider is "claude" when absent, or "gemini" or "codex"):
    {"type": "detect"}
        -> which coding CLIs (Claude Code, Antigravity or Gemini CLI, Codex),
           desktop apps, editors and Herdr this machine has.
    {"type": "summarize", "video_id", "title", "bullets", "document", "route"?, "provider"?}
        -> writes the transcript document to disk and opens a session of the
           provider's CLI on it. route "herdr": a new tab in the one Herdr workspace
           all summaries share; route "rex": a new window in the one Rex
           session all summaries share; route "terminal": a new terminal window; no
           route: Herdr when a Herdr server is running, else a terminal.
           bullets is 5, 10 or "custom" (the document carries the user's prompt).
    {"type": "open-ide", "video_id", "title", "bullets", "document"}
        -> writes the transcript document like "summarize", then opens the chosen
           editor ("editor": its id, else the first that can take the model).
           Claude in VS Code or a fork: <scheme>://anthropic.claude-code/open?prompt=...,
           the prompt filled in, not sent. Codex in VS Code or a fork, and T3 Code:
           the app opens and the prompt goes on the clipboard.
    {"type": "open-app", "prefill"}
        -> opens a new chat in the Claude desktop app through its claude://
           link, message box filled with prefill, with the OS's own URL opener.
    {"type": "open-app", "provider": "codex", "video_id", "title", "bullets", "document", "model"?, "effort"?}
        -> writes the transcript document and starts `codex exec` on it in the
           background; when that run ends, the Codex desktop app opens on its thread.
    {"type": "open-app", "provider": "gemini", "video_id", "title", "bullets", "document", "model"?, "effort"?}
        -> writes the transcript document; on macOS starts an Antigravity app
           conversation and sends it through the app's own local server, in the model
           and effort asked for. When that fails, or off macOS, antigravity://open
           fills the prompt in for you to send.

Standard library only, so it runs on any Python 3.9+ on Windows, macOS and Linux.
"""

from __future__ import annotations

import datetime as dt
import json
import logging
import os
import re
import shlex
import shutil
import struct
import subprocess
import sys
import threading
import time
import traceback
import urllib.parse
import urllib.request
from pathlib import Path

###############################################################################
# Constants
###############################################################################

HOST_NAME = "com.ytclaude.summarizer"
HOST_VERSION = "1.9.2"
IS_WINDOWS = sys.platform.startswith("win")
IS_MAC = sys.platform == "darwin"
DATA_DIR = Path(os.environ.get("YT_SUMMARY_HOME") or os.environ.get("YT_CLAUDE_HOME") or Path.home() / ".yt-summary")  # install.py moves ~/.yt-claude-summary here
TRANSCRIPT_DIR = DATA_DIR / "transcripts"
LAUNCHER_DIR = DATA_DIR / "launchers"
CONFIG_PATH = Path(__file__).resolve().with_name("config.json")  # written by install.py
LOG_PATH = DATA_DIR / "host.log"
MAX_DOCUMENT_CHARS = 8_000_000                                   # far above a 10-hour transcript
LAUNCHER_MAX_AGE_SECONDS = 24 * 3600
RETENTION_SECONDS = 14 * 24 * 3600                               # transcripts and Herdr tabs this tool made
SWEEP_EVERY_SECONDS = 3600
WORKSPACE_REGISTRY = DATA_DIR / "workspaces.json"
SWEEP_STAMP = DATA_DIR / "last_sweep"
HERDR_STATUS_TIMEOUT_SECONDS = 8
HERDR_START_TIMEOUT_MS = 20_000                                  # Claude starts on the prompt at once, so "ready" may never come
HERDR_AGENT_CHECKS = 10                                          # one per second after a start timeout
HERDR_SHELL_WAIT_SECONDS = 15                                    # a new pane's shell needs time to reach its prompt
HERDR_SHELL_POLL_SECONDS = 0.5
VIDEO_ID_PATTERN = re.compile(r"^[A-Za-z0-9_-]{11}$")
SAFE_PROMPT_PATTERN = re.compile(r"^[A-Za-z0-9 ._/:,-]+$")       # nothing cmd.exe or a shell would expand
HERDR_CALLER_VARS = ("HERDR_ENV", "HERDR_PANE_ID", "HERDR_TAB_ID", "HERDR_WORKSPACE_ID")
ALLOWED_BULLETS = (5, 10)
CUSTOM_PROMPT = "custom"                                         # bullets value when the user wrote the prompt
ROUTES = ("herdr", "terminal", "rex")
SUMMARY_WORKSPACE_LABEL = "YouTube summaries"                    # every summary is a tab in this one workspace (Herdr) or session (Rex)
CLAUDE_APP_URL = "claude://claude.ai/new"
APP_PREFILL_MAX_CHARS = 14_336                                   # the app keeps at most this much of ?q=
APP_URL_MAX_CHARS = 30_000                                       # under Windows' 32,767-character command line
CLAUDE_APP_BUNDLE_ID = "com.anthropic.claudefordesktop"
# Folder VS Code and its forks give the Claude Code extension.
IDE_EXTENSION_GLOB = "anthropic.claude-code-*"
# (name, URL scheme, folder under the home dir), in preference order.
IDE_EDITORS = (
    ("VS Code", "vscode", ".vscode"),
    ("Cursor", "cursor", ".cursor"),
    ("Windsurf", "windsurf", ".windsurf"),
    ("VS Code Insiders", "vscode-insiders", ".vscode-insiders"),
    ("VSCodium", "vscodium", ".vscode-oss"),
)
IDE_OPEN_URL = "{scheme}://anthropic.claude-code/open"
CODEX_EXTENSION_GLOB = "openai.chatgpt-*"       # OpenAI's Codex extension for VS Code and forks
CODEX_PANEL_URL = "{scheme}://openai.chatgpt/"  # opens the Codex panel; it fills in no prompt
EDITOR_NAMES = {"vscode": "VS Code", "vscode-insiders": "VS Code Insiders", "vscodium": "VSCodium", "cursor": "Cursor", "windsurf": "Windsurf"}
T3_BUNDLE_ID = "com.t3tools.t3code"
T3_BUNDLES = ("T3 Code (Alpha).app", "T3 Code.app")
T3_OPEN_URL = "t3code://app"                                     # opens T3 Code; its links carry no prompt
PROVIDERS = ("claude", "gemini", "codex")
DEFAULT_PROVIDER = "claude"
# (provider, executable and Herdr agent kind, name, arguments before the prompt), in preference order.
CLI_TOOLS = (
    ("claude", "claude", "Claude Code", ()),
    ("gemini", "agy", "Antigravity CLI", ("-i",)),
    ("gemini", "gemini", "Gemini CLI", ("-i",)),
    ("codex", "codex", "Codex CLI", ()),
)
MISSING_CLI = {
    "claude": "Claude Code is not installed on this machine.",
    "gemini": "Neither the Antigravity CLI (agy) nor the Gemini CLI is installed on this machine.",
    "codex": "The Codex CLI is not installed on this machine.",
}
CODEX_APP_URL = "codex://new"
CODEX_APP_BUNDLE_ID = "com.openai.codex"                         # the ChatGPT desktop app, which runs Codex
CODEX_THREAD_URL = "codex://threads/"
CODEX_APP_CLI = Path("/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex")  # the CLI the app ships
CODEX_APP_RUN_TIMEOUT_SECONDS = 900
THREAD_ID_PATTERN = re.compile(r"^[0-9A-Fa-f][0-9A-Fa-f-]{7,63}$")
ANTIGRAVITY_APP_URL = "antigravity://open"
ANTIGRAVITY_APP_BUNDLE_ID = "com.google.antigravity"
ANTIGRAVITY_SERVER = "Antigravity.app/Contents/Resources/bin/language_server"   # the app's local server, found by pgrep
ANTIGRAVITY_STORAGE = Path("Library") / "Application Support" / "Antigravity" / "Local Storage" / "leveldb"   # under home, joined on use: Path.home() at import fails on Windows without USERPROFILE
ANTIGRAVITY_TOKEN = re.compile(rb"agy_session_csrf_token.{0,8}?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})", re.S)
ANTIGRAVITY_RPC = "http://127.0.0.1:{port}/exa.language_server_pb.LanguageServerService/{method}"
ANTIGRAVITY_START_SECONDS = 45                                                              # a cold start takes a while
ANTIGRAVITY_EFFORTS = {"low": "Low", "medium": "Medium", "high": "High", "xhigh": "XHigh"}  # as its model menu writes them
ANTIGRAVITY_OPEN_SECONDS = 20                                                               # the new conversation reaches the sidebar within a few seconds
CONVERSATION_ID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
TERMINAL_UNTRUSTED = DATA_DIR / "terminal_not_trusted"                                       # Terminal lacked Accessibility: skip it for a day
HOST_SCRIPT = Path(__file__).with_name("yt_claude_host.py")
LOGGER = logging.getLogger("yt_claude_host")

###############################################################################
# Native messaging framing
###############################################################################


def read_message(stream) -> dict | None:
    header = stream.read(4)
    if len(header) < 4:
        return None
    (length,) = struct.unpack("=I", header)
    return json.loads(stream.read(length).decode("utf-8"))


def write_message(stream, message: dict) -> None:
    body = json.dumps(message).encode("utf-8")
    stream.write(struct.pack("=I", len(body)) + body)
    stream.flush()


def set_binary_stdio() -> None:
    if IS_WINDOWS:
        import msvcrt

        msvcrt.setmode(sys.stdin.fileno(), os.O_BINARY)
        msvcrt.setmode(sys.stdout.fileno(), os.O_BINARY)


###############################################################################
# Finding executables
###############################################################################


def load_config(path: Path = CONFIG_PATH) -> dict:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def extra_bin_dirs(home: Path | None = None) -> list[Path]:
    """Install locations a browser-launched process may not have on PATH."""
    home = home or Path.home()
    common = [home / ".local" / "bin", home / ".claude" / "local", home / ".npm-global" / "bin", home / ".bun" / "bin", home / ".cargo" / "bin"]
    if IS_WINDOWS:
        appdata = Path(os.environ.get("APPDATA", home / "AppData" / "Roaming"))
        localappdata = Path(os.environ.get("LOCALAPPDATA", home / "AppData" / "Local"))
        return [*common, appdata / "npm", localappdata / "Programs" / "claude", localappdata / "agy" / "bin", localappdata / "Microsoft" / "WindowsApps"]
    return [*common, Path("/opt/homebrew/bin"), Path("/usr/local/bin"), Path("/usr/bin"), Path("/snap/bin"), Path("/home/linuxbrew/.linuxbrew/bin")]


def augmented_path(base_path: str, extras: list[Path]) -> str:
    parts = [p for p in base_path.split(os.pathsep) if p]
    return os.pathsep.join(parts + [str(d) for d in extras if str(d) not in parts])


def login_shell_path() -> str | None:
    """PATH as the user's interactive login shell sees it (macOS and Linux only)."""
    shell = os.environ.get("SHELL") or ("/bin/zsh" if IS_MAC else "/bin/bash")
    if IS_WINDOWS or not Path(shell).exists():
        return None
    try:
        out = subprocess.run([shell, "-ilc", "printf '__YTPATH__%s__YTPATH__' \"$PATH\""], capture_output=True, text=True, timeout=8, stdin=subprocess.DEVNULL, check=False)
    except (OSError, subprocess.SubprocessError):
        return None
    match = re.search(r"__YTPATH__(.*?)__YTPATH__", out.stdout, re.DOTALL)
    return match.group(1) if match else None


def find_executable(name: str, hint: str | None, search_path: str) -> str | None:
    if hint and Path(hint).is_file():
        return hint
    found = shutil.which(name, path=search_path)
    if found:
        return found
    shell_path = login_shell_path()
    return shutil.which(name, path=shell_path) if shell_path else None


def find_executables(hints: dict[str, str | None], search_path: str) -> dict[str, str | None]:
    """Like find_executable for several names, asking the login shell for its PATH at most once."""
    found = {name: hint if hint and Path(hint).is_file() else shutil.which(name, path=search_path) for name, hint in hints.items()}
    if all(found.values()):
        return found
    shell_path = login_shell_path()
    return {name: path or (shutil.which(name, path=shell_path) if shell_path else None) for name, path in found.items()}


def provider_clis(paths: dict[str, str | None]) -> dict[str, dict | None]:
    """For each provider, the first CLI found: path, executable, name and the arguments before the prompt."""
    tools = [(p, exe, name, args) for p, exe, name, args in CLI_TOOLS if paths.get(exe)]
    return {p: next(({"path": paths[exe], "exe": exe, "name": name, "args": list(args)} for q, exe, name, args in tools if q == p), None) for p in PROVIDERS}


def tool_environment(search_path: str) -> dict:
    """Environment for child tools: full PATH, and no inherited Herdr pane context."""
    env = {k: v for k, v in os.environ.items() if k not in HERDR_CALLER_VARS}
    return {**env, "PATH": search_path}


###############################################################################
# Detection
###############################################################################


def herdr_server_running(herdr: str, env: dict) -> bool:
    try:
        out = subprocess.run([herdr, "status", "--json"], capture_output=True, text=True, timeout=HERDR_STATUS_TIMEOUT_SECONDS, env=env, stdin=subprocess.DEVNULL, check=False)
        status = json.loads(out.stdout)
    except (OSError, subprocess.SubprocessError, ValueError):
        return False
    server = status.get("server", {})
    return bool(server.get("running")) and server.get("compatible", True) is not False


def ide_editors(home: Path | None = None) -> list[dict]:
    """Editors whose extensions folder holds Anthropic's Claude Code extension, in preference order."""
    home = home or Path.home()
    found = []
    for name, scheme, folder in IDE_EDITORS:
        try:
            installed = any(p.is_dir() for p in (home / folder / "extensions").glob(IDE_EXTENSION_GLOB))
        except OSError:
            installed = False
        if installed:
            found.append({"name": name, "scheme": scheme})
    return found


def product_json_paths(home: Path) -> list[Path]:
    """Where VS Code and its forks keep product.json on this OS."""
    if IS_MAC:
        roots, pattern = [Path("/Applications"), home / "Applications"], "*.app/Contents/Resources/app/product.json"
    elif IS_WINDOWS:
        roots, pattern = [Path(os.environ.get("LOCALAPPDATA", home / "AppData" / "Local")) / "Programs", Path(os.environ.get("ProgramFiles", r"C:\Program Files"))], "*/resources/app/product.json"
    else:
        roots, pattern = [Path("/usr/share"), Path("/opt"), Path("/usr/lib"), home / ".local" / "share"], "*/resources/app/product.json"
    found = []
    for root in roots:
        try:
            found.extend(root.glob(pattern))
        except OSError:
            continue
    return found


def read_product(path: Path) -> dict | None:
    """Link scheme, home-folder name and display name of a VS Code-family app, from its product.json."""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    scheme, folder = data.get("urlProtocol"), data.get("dataFolderName")
    if not isinstance(scheme, str) or not isinstance(folder, str) or not folder.startswith("."):
        return None
    return {"scheme": scheme, "folder": folder, "name": EDITOR_NAMES.get(scheme) or data.get("nameLong") or data.get("nameShort") or scheme}


def has_extension(home: Path, folder: str, pattern: str) -> bool:
    try:
        return any(p.is_dir() for p in (home / folder / "extensions").glob(pattern))
    except OSError:
        return False


def vscode_editors(home: Path, products: list[dict]) -> list[dict]:
    """VS Code and every fork found as an app, plus the known ones whose extensions folder exists; known ones first."""
    known = [{"scheme": scheme, "folder": folder, "name": name} for name, scheme, folder in IDE_EDITORS]
    order = [k["scheme"] for k in known]
    present = products + [k for k in known if (home / k["folder"] / "extensions").is_dir()]
    unique = list({p["scheme"]: p for p in reversed(present)}.values())
    ranked = sorted(unique, key=lambda e: (order.index(e["scheme"]) if e["scheme"] in order else len(order), e["name"].lower()))
    return [{"id": e["scheme"], "name": e["name"], "scheme": e["scheme"], "kind": "vscode", "claude": has_extension(home, e["folder"], IDE_EXTENSION_GLOB), "codex": has_extension(home, e["folder"], CODEX_EXTENSION_GLOB)} for e in ranked]


def all_editors(env: dict, paths: dict[str, str | None] | None = None, home: Path | None = None) -> list[dict]:
    """Every editor or agent app a summary can open in, with which models it can take (claude, codex)."""
    home = home or Path.home()
    paths = paths or {}
    editors = vscode_editors(home, [p for p in map(read_product, product_json_paths(home)) if p])
    if app_installed("t3code", T3_BUNDLE_ID, T3_BUNDLES, env):
        editors.append({"id": "t3code", "name": "T3 Code", "scheme": "t3code", "kind": "t3code", "claude": bool(paths.get("claude")), "codex": bool(paths.get("codex"))})
    return editors


# Antigravity keeps the chosen model in no readable setting; its log names the one it last sent.
AGY_MODEL_LINE = re.compile(r'selected model override to backend: label="([^"]+)"')


def read_json_file(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def agy_last_model(home: Path) -> str | None:
    def modified(path: Path) -> float:
        try:
            return path.stat().st_mtime
        except OSError:
            return 0.0
    logs = sorted((home / ".gemini" / "antigravity-cli" / "log").glob("*.log"), key=modified, reverse=True)
    for log in logs[:3]:
        try:
            found = AGY_MODEL_LINE.findall(log.read_text(encoding="utf-8", errors="replace"))
        except OSError:
            continue
        if found:
            return found[-1]
    return None


def toml_top_value(path: Path, key: str) -> str | None:
    """A top-level `key = "..."` of a TOML file, ignoring every [table]."""
    pattern = re.compile(r'^\s*' + re.escape(key) + r'\s*=\s*"([^"]+)"\s*(?:#.*)?$')
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return None
    for line in lines:
        if line.lstrip().startswith("["):
            return None
        match = pattern.match(line)
        if match:
            return match.group(1)
    return None


def toml_top_model(path: Path) -> str | None:
    return toml_top_value(path, "model")


def configured_models(env: dict, clis: dict, home: Path | None = None) -> dict[str, dict | None]:
    """The model and effort each provider's CLI runs when the popup leaves them at Default, as {"id", "effort", "source"};
    None when the CLI sets neither and uses its own defaults."""
    home = home or Path.home()
    claude_dir = Path(env.get("CLAUDE_CONFIG_DIR") or home / ".claude")
    codex_dir = Path(env.get("CODEX_HOME") or home / ".codex")
    settings = read_json_file(claude_dir / "settings.json")
    claude_id = env.get("ANTHROPIC_MODEL") or (settings.get("model") if isinstance(settings.get("model"), str) else None) or None
    claude_effort = env.get("CLAUDE_CODE_EFFORT_LEVEL") or (settings.get("effortLevel") if isinstance(settings.get("effortLevel"), str) else None) or None
    claude_source = "ANTHROPIC_MODEL" if env.get("ANTHROPIC_MODEL") else "Claude Code settings"
    claude = {"id": claude_id, "effort": claude_effort, "source": claude_source} if claude_id or claude_effort else None
    codex_id = toml_top_model(codex_dir / "config.toml")
    codex_effort = toml_top_value(codex_dir / "config.toml", "model_reasoning_effort")
    codex = {"id": codex_id, "effort": codex_effort, "source": "Codex config"} if codex_id or codex_effort else None
    gemini_model = None
    if ((clis or {}).get("gemini") or {}).get("exe") == "agy":
        # A run with --model does not change Antigravity's default, which is the first model `agy models` lists;
        # the log's last-used model stands in only before that list has been fetched once.
        listed = (read_json_file(agy_catalog_path()).get("models") or [None])[0]
        last = agy_last_model(home)
        gemini_model = ({"id": listed["name"], "effort": None, "source": "Antigravity's default"} if isinstance(listed, dict) and listed.get("name")
                        else {"id": last, "effort": None, "source": "last used in Antigravity"} if last else None)
    else:
        chosen = env.get("GEMINI_MODEL") or (read_json_file(home / ".gemini" / "settings.json").get("model") or {})
        chosen = chosen.get("name") if isinstance(chosen, dict) else chosen
        gemini_model = {"id": chosen, "effort": None, "source": "Gemini CLI settings"} if isinstance(chosen, str) and chosen else None
    return {"claude": claude, "codex": codex, "gemini": gemini_model}


###############################################################################
# Model and effort the popup chose, applied to each CLI, the Codex app and its config
###############################################################################

EFFORTS = ("none", "low", "medium", "high", "xhigh", "max", "ultra")
MODEL_ID_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$")      # an id or alias, never a flag or a path
AGY_MODEL_ROW = re.compile(r"^([a-z0-9][a-z0-9._-]*)\t(.+)$")
GEMINI_FAMILY_ID = re.compile(r"^(gemini-[0-9.]+-[a-z]+)-(none|low|medium|high|xhigh|max)$")
CATALOG_MAX_AGE_SECONDS = 24 * 3600
AGY_MODELS_TIMEOUT_SECONDS = 8                                     # well inside the extension's 20 s detect timeout
CODEX_PROJECT_HEADER = "# Written by YouTube summary: the model and effort picked in its popup for the Codex app."


def check_choice(model: object, effort: object) -> tuple[str | None, str | None]:
    """The model and effort a request names, or ValueError: both reach a command line."""
    model = model or None
    effort = effort or None
    if model is not None and not (isinstance(model, str) and MODEL_ID_PATTERN.match(model)):
        raise ValueError(f"model must be a model id or alias, got {model!r}")
    if effort is not None and effort not in EFFORTS:
        raise ValueError(f"effort must be one of {EFFORTS}, got {effort!r}")
    return model, effort


def codex_catalog(env: dict, home: Path | None = None) -> list[dict]:
    """Models the Codex picker lists, with the efforts each takes, from Codex's own model cache."""
    path = Path(env.get("CODEX_HOME") or (home or Path.home()) / ".codex") / "models_cache.json"
    data = read_json_file(path)
    rows = data.get("models") if isinstance(data.get("models"), list) else []
    if not rows:
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            raw = None
        rows = raw if isinstance(raw, list) else []
    models = []
    for row in rows:
        if not isinstance(row, dict) or row.get("visibility") != "list" or not MODEL_ID_PATTERN.match(str(row.get("slug", ""))):
            continue
        efforts = [lvl.get("effort") for lvl in row.get("supported_reasoning_levels") or [] if isinstance(lvl, dict) and lvl.get("effort") in EFFORTS]
        models.append({"id": row["slug"], "name": str(row.get("display_name") or row["slug"]), "efforts": efforts, "default_effort": row.get("default_reasoning_level")})
    return sorted(models, key=lambda m: next((r.get("priority", 99) for r in rows if isinstance(r, dict) and r.get("slug") == m["id"]), 99))


def agy_catalog_path() -> Path:
    return DATA_DIR / "agy_models.json"


def agy_models(agy: str | None, env: dict, now_epoch: float, refresh: bool = True) -> list[dict]:
    """`agy models`, cached for a day under the data folder: the list comes over the network."""
    cached = read_json_file(agy_catalog_path())
    fresh = now_epoch - float(cached.get("fetched", 0) or 0) < CATALOG_MAX_AGE_SECONDS
    if cached.get("models") and (fresh or not refresh or not agy):
        return cached["models"]
    if not agy or not refresh:
        return cached.get("models") or []
    try:
        out = subprocess.run([agy, "models"], capture_output=True, text=True, timeout=AGY_MODELS_TIMEOUT_SECONDS, env=env, stdin=subprocess.DEVNULL, check=False)
    except (OSError, subprocess.SubprocessError):
        return cached.get("models") or []
    models = [{"id": m.group(1), "name": m.group(2).strip()} for m in map(AGY_MODEL_ROW.match, out.stdout.splitlines()) if m]
    if models:
        agy_catalog_path().parent.mkdir(parents=True, exist_ok=True)
        agy_catalog_path().write_text(json.dumps({"fetched": now_epoch, "models": models}), encoding="utf-8")
    return models or cached.get("models") or []


def gemini_families(models: list[dict]) -> list[dict]:
    """Antigravity lists one id per model and effort (gemini-4-neon-high); the popup picks the two apart."""
    families: dict[str, dict] = {}
    for model in models:
        match = GEMINI_FAMILY_ID.match(model.get("id", ""))
        if match:
            base, effort = match.groups()
            name = re.sub(r"\s*\([^)]*\)\s*$", "", model.get("name", "")) or base
            families.setdefault(base, {"id": base, "name": name, "efforts": []})["efforts"].append(effort)
    order = list(EFFORTS)
    return [{**f, "efforts": sorted(f["efforts"], key=order.index)} for f in families.values()]


def choice_args(exe: str, model: str | None, effort: str | None, agy_ids: set[str] | None = None) -> list[str]:
    """Flags that make a CLI run the chosen model at the chosen effort; they go before its own arguments."""
    if exe == "claude":
        return [*(["--model", model] if model else []), *(["--effort", effort] if effort else [])]
    if exe == "codex":
        return [*(["-m", model] if model else []), *(["-c", f"model_reasoning_effort={effort}"] if effort else [])]
    if exe == "agy":
        combined = f"{model}-{effort}" if model and effort else None
        if combined and combined in (agy_ids or set()):
            return ["--model", combined]
        return [*(["--model", model] if model else []), *(["--effort", effort] if effort else [])]
    return []                                                          # the Gemini CLI names models its own way; its settings decide


def with_choice(cli: dict, model: str | None, effort: str | None, agy_ids: set[str] | None = None) -> dict:
    return {**cli, "args": [*choice_args(cli.get("exe", ""), model, effort, agy_ids), *cli.get("args", [])]}


def clear_codex_project_config(folder: Path) -> None:
    """Remove the project config helper 1.7 wrote for the Codex app, and only that: it would override every later choice."""
    path = folder / ".codex" / "config.toml"
    try:
        if path.read_text(encoding="utf-8").startswith(CODEX_PROJECT_HEADER):
            path.unlink()
    except OSError:
        pass


def detect(config: dict, refresh_catalog: bool = False) -> dict:
    search_path = augmented_path(os.environ.get("PATH", ""), extra_bin_dirs())
    env = tool_environment(search_path)
    names = ["herdr", "rex", *dict.fromkeys(exe for _p, exe, _n, _a in CLI_TOOLS)]
    paths = find_executables({name: config.get(f"{name}_path") for name in names}, search_path)
    herdr = paths["herdr"]
    running = bool(herdr) and herdr_server_running(herdr, env)
    rex = paths["rex"]
    clis = provider_clis(paths)
    editors = all_editors(env, paths)
    claude_editors = [{"name": e["name"], "scheme": e["scheme"]} for e in editors if e["kind"] == "vscode" and e["claude"]]
    return {"ok": True, "host_version": HOST_VERSION, "platform": sys.platform, "claude_path": paths["claude"], "herdr_path": herdr, "herdr_running": running, "rex_path": rex, "rex_running": bool(rex) and rex_server_running(rex, env), "clis": clis, "claude_app": claude_app_installed(env), "codex_app": codex_app_installed(env), "editors": editors, "ide_editors": claude_editors, "models": configured_models(env, clis), "catalog": {"codex": codex_catalog(env), "gemini": gemini_families(agy_models(paths.get("agy"), env, time.time(), refresh=refresh_catalog))}, "antigravity_app": antigravity_app_installed(env), "data_dir": str(DATA_DIR), "env": env}


def claude_cli(found: dict) -> dict:
    """The Claude Code entry of a detection, also for detections made without provider support."""
    return (found.get("clis") or {}).get("claude") or {"path": found.get("claude_path"), "exe": "claude", "name": "Claude Code", "args": []}


def public_detection(found: dict) -> dict:
    return {k: v for k, v in found.items() if k != "env"}


###############################################################################
# Transcript file and prompt
###############################################################################


def validate_job(message: dict) -> dict:
    video_id = str(message.get("video_id", ""))
    bullets = message.get("bullets", 5)
    document = str(message.get("document", ""))
    if not VIDEO_ID_PATTERN.match(video_id):
        raise ValueError(f"bad video id: {video_id!r}")
    if bullets not in (*ALLOWED_BULLETS, CUSTOM_PROMPT):
        raise ValueError(f"bullets must be one of {ALLOWED_BULLETS} or {CUSTOM_PROMPT!r}, got {bullets!r}")
    if not document.strip() or len(document) > MAX_DOCUMENT_CHARS:
        raise ValueError(f"document empty or too long ({len(document)} chars)")
    return {"video_id": video_id, "bullets": bullets, "document": document, "title": str(message.get("title", ""))[:200]}


def write_transcript(job: dict, now: dt.datetime) -> Path:
    TRANSCRIPT_DIR.mkdir(parents=True, exist_ok=True)
    path = TRANSCRIPT_DIR / f"{now:%Y-%m-%d_%H%M%S}_{job['video_id']}.md"
    path.write_text(job["document"], encoding="utf-8")
    return path


def cli_prompt(relative_file: str, bullets: int | str, check_safe: bool = True) -> str:
    if bullets == CUSTOM_PROMPT:
        prompt = f"Do the task for the YouTube video in {relative_file}. Read that file first: it holds the instructions, the video details and the transcript."
    else:
        prompt = f"Summarize the YouTube video in {relative_file} in exactly {bullets} bullet points. Read that file first: it holds the instructions, the video details and the transcript."
    if check_safe and not SAFE_PROMPT_PATTERN.match(prompt):
        raise ValueError(f"prompt has characters a shell could expand: {prompt!r}")
    return prompt


def tab_label(title: str) -> str:
    clean = re.sub(r"\s+", " ", title).strip() or "video"
    return f"YT: {clean[:40]}"


def agent_name(video_id: str, now: dt.datetime) -> str:
    """Herdr agent names match [a-z][a-z0-9_-]{0,31}."""
    slug = re.sub(r"[^a-z0-9]", "", video_id.lower())[:11]
    return f"yt-{slug}-{now:%H%M%S}"


###############################################################################
# Bringing the user's eyes to the new session
###############################################################################

HERDR_NON_TUI_ARGS = {"server", "api", "remote-client-bridge", "agent", "pane", "workspace", "tab", "status", "notification", "--machine", "worktree", "integration", "machine", "config", "update", "session"}
APP_MARKER = ".app/Contents/MacOS/"
HERDR_EXECUTABLE = re.compile(r"^(?:\S*[/\\])?herdr(?:\.exe)?(?:\s|$)")   # the herdr binary itself, not herdr-core


def process_table() -> dict[int, tuple[int, str]]:
    """pid -> (parent pid, command line), for macOS, Linux and Windows."""
    if IS_WINDOWS:
        script = "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress"
        out = subprocess.run(["powershell", "-NoProfile", "-Command", script], capture_output=True, text=True, timeout=20, check=False)
        rows = json.loads(out.stdout or "[]")
        return {int(r["ProcessId"]): (int(r["ParentProcessId"] or 0), r.get("CommandLine") or "") for r in rows}
    out = subprocess.run(["ps", "-axo", "pid=,ppid=,args="], capture_output=True, text=True, timeout=10, check=False)
    rows = [line.strip().split(None, 2) for line in out.stdout.splitlines() if line.strip()]
    return {int(r[0]): (int(r[1]), r[2] if len(r) > 2 else "") for r in rows}


def is_herdr_tui(args: str) -> bool:
    """The interactive herdr client a person looks at, not a server or CLI call."""
    if not HERDR_EXECUTABLE.match(args):
        return False
    return not HERDR_NON_TUI_ARGS.intersection(args.split()[1:])


def ancestors(pid: int, table: dict[int, tuple[int, str]]) -> list[int]:
    chain = []
    while pid in table and pid not in chain and len(chain) < 30:
        chain.append(pid)
        pid = table[pid][0]
    return chain


def host_app_for(pid: int, table: dict[int, tuple[int, str]]) -> str | None:
    """macOS: the .app bundle a process runs inside, or None if it came in over SSH."""
    for ancestor in ancestors(pid, table):
        args = table[ancestor][1]
        if "sshd" in args:
            return None
        if APP_MARKER in args:
            return args.split(APP_MARKER)[0] + ".app"
    return None


def herdr_window_owners(table: dict[int, tuple[int, str]]) -> list[int]:
    """Herdr TUI pids on this machine's own screen, newest first."""
    pids = [pid for pid, (_ppid, args) in table.items() if is_herdr_tui(args)]
    local = [pid for pid in pids if not any("sshd" in table[a][1] for a in ancestors(pid, table))]
    return sorted(local, reverse=True)


def bring_to_front_mac(apps: list[str], env: dict) -> list[str]:
    for app in apps:
        subprocess.run(["open", "-a", app], capture_output=True, timeout=10, env=env, check=False)
    return apps


def bring_to_front_linux(pids: list[int], table: dict[int, tuple[int, str]], env: dict) -> list[str]:
    xdotool = shutil.which("xdotool", path=env["PATH"])
    if not xdotool:
        return []
    for pid in pids:
        for ancestor in ancestors(pid, table):
            out = subprocess.run([xdotool, "search", "--pid", str(ancestor)], capture_output=True, text=True, timeout=5, env=env, check=False)
            windows = out.stdout.split()
            if windows:
                subprocess.run([xdotool, "windowactivate", windows[-1]], capture_output=True, timeout=5, env=env, check=False)
                return [table[ancestor][1].split()[0]]
    return []


def bring_to_front_windows(pids: list[int], table: dict[int, tuple[int, str]]) -> list[str]:
    for pid in pids:
        for ancestor in ancestors(pid, table)[1:]:
            script = f"(New-Object -ComObject WScript.Shell).AppActivate({ancestor})"
            out = subprocess.run(["powershell", "-NoProfile", "-Command", script], capture_output=True, text=True, timeout=10, check=False)
            if out.stdout.strip().lower() == "true":
                return [table[ancestor][1]]
    return []


def focus_herdr_window(env: dict) -> list[str]:
    """Raise the terminal window showing Herdr; returns what was raised (empty if none)."""
    try:
        table = process_table()
        pids = herdr_window_owners(table)
        if IS_MAC:
            apps = list(dict.fromkeys(a for a in (host_app_for(pid, table) for pid in pids) if a))
            return bring_to_front_mac(apps, env)
        return bring_to_front_windows(pids, table) if IS_WINDOWS else bring_to_front_linux(pids, table, env)
    except (OSError, subprocess.SubprocessError, ValueError):
        LOGGER.warning("could not raise the Herdr window\n%s", traceback.format_exc())
        return []


###############################################################################
# Herdr route
###############################################################################


def run_herdr(herdr: str, args: list[str], env: dict, timeout: float) -> dict:
    out = subprocess.run([herdr, *args], capture_output=True, text=True, timeout=timeout, env=env, stdin=subprocess.DEVNULL, check=False)
    text = (out.stdout or out.stderr or "").strip()
    try:
        return json.loads(text.splitlines()[-1]) if text else {}
    except ValueError:
        return {"error": {"code": "unparsed", "message": text[:500]}}


def pane_agent(herdr: str, pane_id: str, env: dict) -> dict:
    return run_herdr(herdr, ["pane", "get", pane_id], env, 10).get("result", {}).get("pane", {})


def agent_in_pane(herdr: str, pane_id: str, env: dict, kind: str = "claude") -> bool:
    """After a start timeout: the agent is running if Herdr sees it in the pane within a few seconds."""
    for _ in range(HERDR_AGENT_CHECKS):
        if pane_agent(herdr, pane_id, env).get("agent") == kind:
            return True
        time.sleep(1)
    return False


def summary_workspace(herdr: str, env: dict) -> str | None:
    """ID of the open workspace that holds the summary tabs, found by its label."""
    listed = run_herdr(herdr, ["workspace", "list"], env, 10).get("result", {}).get("workspaces", [])
    return next((w["workspace_id"] for w in listed if w.get("label") == SUMMARY_WORKSPACE_LABEL), None)


def open_summary_tab(herdr: str, env: dict, label: str) -> dict:
    """A new focused tab in the summaries workspace; the workspace is made on first use."""
    workspace_id = summary_workspace(herdr, env)
    if workspace_id:
        created = run_herdr(herdr, ["tab", "create", "--workspace", workspace_id, "--cwd", str(DATA_DIR), "--label", label, "--focus"], env, 20)
    else:
        created = run_herdr(herdr, ["workspace", "create", "--cwd", str(DATA_DIR), "--label", SUMMARY_WORKSPACE_LABEL, "--focus"], env, 20)
    pane = created.get("result", {}).get("root_pane", {})
    if not pane.get("pane_id"):
        raise RuntimeError(f"herdr {'tab' if workspace_id else 'workspace'} create failed: {created}")
    if not workspace_id:
        run_herdr(herdr, ["tab", "rename", pane["tab_id"], label], env, 10)  # a new workspace's first tab is labelled "1"
    return {"workspace_id": pane["workspace_id"], "tab_id": pane["tab_id"], "pane_id": pane["pane_id"]}


def start_agent(herdr: str, pane_id: str, name: str, prompt: str, env: dict, cli: dict | None = None) -> dict:
    """agent start, retried while the pane's shell is still starting: Herdr refuses a pane not yet at its prompt."""
    cli = cli or {"exe": "claude", "args": []}
    argv = ["agent", "start", name, "--kind", cli["exe"], "--pane", pane_id, "--timeout", str(HERDR_START_TIMEOUT_MS), "--", *cli["args"], prompt]
    deadline = time.monotonic() + HERDR_SHELL_WAIT_SECONDS
    started = run_herdr(herdr, argv, env, HERDR_START_TIMEOUT_MS / 1000 + 15)
    while started.get("error", {}).get("code") == "agent_pane_busy" and time.monotonic() < deadline:
        time.sleep(HERDR_SHELL_POLL_SECONDS)
        started = run_herdr(herdr, argv, env, HERDR_START_TIMEOUT_MS / 1000 + 15)
    return started


def launch_herdr(found: dict, job: dict, prompt: str, now: dt.datetime, cli: dict | None = None) -> dict:
    herdr, env = found["herdr_path"], found["env"]
    cli = cli or claude_cli(found)
    label = tab_label(job["title"])
    opened = open_summary_tab(herdr, env, label)
    pane_id, tab_id = opened["pane_id"], opened["tab_id"]
    record_tab(WORKSPACE_REGISTRY, opened["workspace_id"], tab_id, label, now.timestamp())
    raised = focus_herdr_window(env)
    name = agent_name(job["video_id"], now)
    started = start_agent(herdr, pane_id, name, prompt, env, cli)
    error = started.get("error", {}).get("code")
    if error and not agent_in_pane(herdr, pane_id, env, cli["exe"]):
        run_herdr(herdr, ["tab", "close", tab_id], env, 15)  # closing the last tab also closes the workspace
        raise RuntimeError(f"herdr agent start failed: {started}")
    if error == "timeout":
        run_herdr(herdr, ["agent", "rename", pane_id, name], env, 10)  # a start timeout drops the name
    blocked = error == "agent_not_ready" or pane_agent(herdr, pane_id, env).get("agent_status") == "blocked"
    note = f"{cli['name']} is waiting on a prompt in the new tab (first run: trust the folder)." if blocked else f"{cli['name']} is summarizing in the new tab."
    run_herdr(herdr, ["notification", "show", "YouTube summary started", "--body", label, "--sound", "none"], env, 10)
    return {"route": "herdr", "cli": cli["name"], "workspace_label": SUMMARY_WORKSPACE_LABEL, "tab_label": label, "workspace_id": opened["workspace_id"], "tab_id": tab_id, "pane_id": pane_id, "agent": name, "blocked": blocked, "raised": raised, "message": note}


###############################################################################
# Rex route: a window in one Rex session that every summary shares
###############################################################################


def rex_server_running(rex: str, env: dict) -> bool:
    """Whether a Rex server answers; --autostart=false so checking never starts one."""
    try:
        out = subprocess.run([rex, "--autostart=false", "server", "status"], capture_output=True, text=True, timeout=HERDR_STATUS_TIMEOUT_SECONDS, env=env, stdin=subprocess.DEVNULL, check=False)
    except (OSError, subprocess.SubprocessError):
        return False
    return out.returncode == 0 and "endpoint:" in out.stdout


def run_rex(rex: str, args: list[str], env: dict) -> dict:
    out = subprocess.run([rex, *args], capture_output=True, text=True, timeout=30, env=env, stdin=subprocess.DEVNULL, check=False)
    if out.returncode != 0:
        raise RuntimeError(f"rex {args[0]} failed (exit {out.returncode}): {(out.stderr or out.stdout).strip()[:300]}")
    return json.loads(out.stdout or "{}")


def launch_rex(found: dict, job: dict, prompt: str, now: dt.datetime, cli: dict | None = None) -> dict:
    """A new window running the model's CLI in the Rex session "YouTube summaries", made on first use."""
    rex, env = found["rex_path"], found["env"]
    cli = cli or claude_cli(found)
    label = tab_label(job["title"])
    command = ["--", cli["path"], *cli["args"], prompt]
    sessions = run_rex(rex, ["ls", "--json"], env).get("sessions", [])
    session = next((s["session_id"] for s in sessions if s.get("label") == SUMMARY_WORKSPACE_LABEL), None)
    if session:
        run_rex(rex, ["run", "-s", session, "--label", label, "--cwd", str(DATA_DIR), "--json", *command], env)
    else:
        run_rex(rex, ["new", SUMMARY_WORKSPACE_LABEL, "--cwd", str(DATA_DIR), "--window", label, "--json", *command], env)
    if IS_MAC:
        subprocess.run(["open", "-a", "Rex"], capture_output=True, timeout=10, env=env, check=False)  # bring the app forward when it is installed
    return {"route": "rex", "cli": cli["name"], "session_label": SUMMARY_WORKSPACE_LABEL, "tab_label": label, "message": f"{cli['name']} is summarizing in a new Rex window."}


###############################################################################
# Claude desktop app route
###############################################################################


def app_installed(scheme: str, bundle_id: str, bundles: tuple[str, ...], env: dict) -> bool:
    """Whether a desktop app has registered its scheme:// links on this machine."""
    try:
        if IS_WINDOWS:
            import winreg

            with winreg.OpenKey(winreg.HKEY_CLASSES_ROOT, rf"{scheme}\shell\open\command"):
                return True
        if IS_MAC:
            if any(d.is_dir() for b in bundles for d in (Path("/Applications") / b, Path.home() / "Applications" / b)):
                return True
            out = subprocess.run(["mdfind", f"kMDItemCFBundleIdentifier == '{bundle_id}'"], capture_output=True, text=True, timeout=5, env=env, stdin=subprocess.DEVNULL, check=False)
            return bool(out.stdout.strip())
        xdg_mime = shutil.which("xdg-mime", path=env.get("PATH"))
        if not xdg_mime:
            return False
        out = subprocess.run([xdg_mime, "query", "default", f"x-scheme-handler/{scheme}"], capture_output=True, text=True, timeout=5, env=env, stdin=subprocess.DEVNULL, check=False)
        return bool(out.stdout.strip())
    except (OSError, subprocess.SubprocessError):
        return False


def claude_app_installed(env: dict) -> bool:
    return app_installed("claude", CLAUDE_APP_BUNDLE_ID, ("Claude.app",), env)


def codex_app_installed(env: dict) -> bool:
    return app_installed("codex", CODEX_APP_BUNDLE_ID, ("ChatGPT.app", "Codex.app"), env)


def antigravity_app_installed(env: dict) -> bool:
    return app_installed("antigravity", ANTIGRAVITY_APP_BUNDLE_ID, ("Antigravity.app",), env)


def url_opener(url: str, env: dict) -> list[str] | None:
    """The command that hands a URL to the OS's default handler; None on Windows (os.startfile)."""
    if IS_WINDOWS:
        return None
    if IS_MAC:
        return ["open", url]
    opener = shutil.which("xdg-open", path=env.get("PATH")) or shutil.which("gio", path=env.get("PATH"))
    if not opener:
        raise RuntimeError("no URL opener found (install xdg-utils)")
    return [opener, "open", url] if Path(opener).name == "gio" else [opener, url]


def claude_app_link(prefill: str, model: str | None = None) -> str:
    """New-chat link with the message box filled in, as the app's own "Ask Claude" service builds it.
    claude.ai reads ?model= as a full model id (claude-opus-5-5); an alias such as "opus" is ignored."""
    query = {"q": prefill[:APP_PREFILL_MAX_CHARS], "surface": "chat"} if prefill else {"surface": "chat"}
    if model:
        query["model"] = model
    url = f"{CLAUDE_APP_URL}?{urllib.parse.urlencode(query, quote_via=urllib.parse.quote)}"
    if len(url) > APP_URL_MAX_CHARS:
        raise ValueError(f"Claude app link too long ({len(url)} chars, limit {APP_URL_MAX_CHARS})")
    return url


def open_url(url: str, env: dict) -> None:
    """Hand a URL to the OS's default handler for its scheme."""
    argv = url_opener(url, env)
    if argv is None:
        os.startfile(url)  # noqa: S606 -- Windows ShellExecute, the documented way to open a URL scheme
    else:
        detached_popen(argv, env, DATA_DIR)


def open_claude_app(env: dict, prefill: str = "", model: str | None = None) -> dict:
    if not claude_app_installed(env):
        return {"ok": False, "reason": "no-app", "message": "The Claude desktop app is not installed on this machine."}
    open_url(claude_app_link(prefill, model), env)
    return {"ok": True, "route": "app", "message": "Claude app opened on a new chat."}


def codex_app_link(prompt: str, workspace: Path) -> str:
    """New Codex thread in the given folder with the composer filled in, not sent."""
    query = urllib.parse.urlencode({"prompt": prompt, "path": str(workspace)}, quote_via=urllib.parse.quote)
    url = f"{CODEX_APP_URL}?{query}"
    if len(url) > APP_URL_MAX_CHARS:
        raise ValueError(f"Codex app link too long ({len(url)} chars, limit {APP_URL_MAX_CHARS})")
    return url


def codex_exec_argv(codex: str, prompt: str, model: str | None, effort: str | None) -> list[str]:
    """One Codex run in DATA_DIR that may read but not write, without the user's hooks (a hook could archive the thread)."""
    return [codex, "exec", "--json", "--skip-git-repo-check", "--sandbox", "read-only", "--disable", "hooks",
            "--cd", str(DATA_DIR), *choice_args("codex", model, effort), prompt]


def codex_thread_link(thread_id: str) -> str:
    if not THREAD_ID_PATTERN.match(thread_id):
        raise ValueError(f"not a Codex thread id: {thread_id!r}")
    return CODEX_THREAD_URL + thread_id


def background_python() -> str:
    """The interpreter for a background job: pythonw on Windows, so no console window opens."""
    quiet = Path(sys.executable).with_name("pythonw.exe")
    return str(quiet) if IS_WINDOWS and quiet.exists() else sys.executable


def codex_for_app(config: dict, search_path: str) -> str | None:
    """The Codex CLI to run for the app: the configured or installed one, else the one inside the app."""
    configured = config.get("codex_path")
    if configured and Path(configured).is_file():
        return str(configured)
    found = shutil.which("codex", path=search_path)
    if found:
        return found
    return str(CODEX_APP_CLI) if IS_MAC and CODEX_APP_CLI.is_file() else None


def open_codex_app(message: dict, now: dt.datetime, env: dict, codex: str | None) -> dict:
    model, effort = check_choice(message.get("model"), message.get("effort"))
    if not codex_app_installed(env):
        return {"ok": False, "reason": "no-app", "message": "The Codex desktop app (ChatGPT) is not installed on this machine."}
    if not codex:
        return {"ok": False, "reason": "no-codex", "message": MISSING_CLI["codex"]}
    sweep({"env": env}, now.timestamp())
    clear_codex_project_config(DATA_DIR)
    job = validate_job(message)
    path = write_transcript(job, now)
    prompt = cli_prompt(str(path.absolute()), job["bullets"], check_safe=False)
    run_file = DATA_DIR / f"codex-app-{now.strftime('%Y%m%d-%H%M%S')}-{os.getpid()}.json"
    run_file.write_text(json.dumps({"argv": codex_exec_argv(codex, prompt, model, effort), "prompt": prompt}), encoding="utf-8")
    detached_popen([background_python(), str(HOST_SCRIPT), "--codex-app-run", str(run_file)], env, DATA_DIR)
    return {"ok": True, "route": "app", "message": "Codex is writing it now. The Codex app opens on the finished thread when the run ends, usually within a minute or two.",
            "transcript_path": str(path), "choice_applied": True}


def run_codex_app(run_file: Path, env: dict) -> int:
    """The background half of the Codex app route: run Codex, then open its thread in the app.
    A run that fails or names no thread opens a new app thread with the prompt filled in instead."""
    job = json.loads(run_file.read_text(encoding="utf-8"))
    run_file.unlink(missing_ok=True)
    thread_id = None
    with subprocess.Popen(job["argv"], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, cwd=str(DATA_DIR), env=env,
                          text=True, encoding="utf-8", errors="replace") as proc:
        timer = threading.Timer(CODEX_APP_RUN_TIMEOUT_SECONDS, proc.kill)
        timer.start()
        try:
            for line in proc.stdout:
                try:
                    event = json.loads(line)
                except ValueError:
                    continue
                if isinstance(event, dict) and event.get("type") == "thread.started" and isinstance(event.get("thread_id"), str):
                    thread_id = event["thread_id"]
            proc.wait()
        finally:
            timer.cancel()
    if proc.returncode == 0 and thread_id and THREAD_ID_PATTERN.match(thread_id):
        open_url(codex_thread_link(thread_id), env)
        return 0
    LOGGER.warning("codex exec for the app ended with %s (thread %s); opening the prompt instead", proc.returncode, thread_id)
    open_url(codex_app_link(job["prompt"], DATA_DIR), env)
    return proc.returncode or 1


def antigravity_app_link(prompt: str) -> str:
    url = f"{ANTIGRAVITY_APP_URL}?{urllib.parse.urlencode({'prompt': prompt}, quote_via=urllib.parse.quote)}"
    if len(url) > APP_URL_MAX_CHARS:
        raise ValueError(f"Antigravity app link too long ({len(url)} chars, limit {APP_URL_MAX_CHARS})")
    return url


def antigravity_tokens(storage: Path | None = None) -> list[str]:
    """The app's session tokens for its local server, newest first. The app keeps the current one in its
    local storage; the server turns away any request without it."""
    found: list[str] = []
    storage = storage or Path.home() / ANTIGRAVITY_STORAGE
    try:
        files = sorted((p for p in storage.iterdir() if p.suffix in (".log", ".ldb")), key=lambda p: p.stat().st_mtime)
    except OSError:
        return []
    for path in files:
        try:
            found.extend(m.group(1).decode() for m in ANTIGRAVITY_TOKEN.finditer(path.read_bytes()))
        except OSError:
            continue
    return list(dict.fromkeys(reversed(found)))


def antigravity_ports(env: dict) -> list[int]:
    """Ports the app's local server listens on, on this machine only."""
    try:
        pids = subprocess.run(["pgrep", "-f", ANTIGRAVITY_SERVER], capture_output=True, text=True, timeout=5, env=env, stdin=subprocess.DEVNULL, check=False).stdout.split()
        if not pids:
            return []
        out = subprocess.run(["lsof", "-nP", "-a", "-p", ",".join(pids), "-iTCP", "-sTCP:LISTEN", "-Fn"], capture_output=True, text=True, timeout=5, env=env, stdin=subprocess.DEVNULL, check=False).stdout
    except (OSError, subprocess.SubprocessError):
        return []
    return sorted({int(m.group(1)) for m in re.finditer(r"^n127\.0\.0\.1:(\d+)$", out, re.M)})


def antigravity_call(port: int, token: str, method: str, body: dict, timeout: float = 10) -> dict:
    """One request to the app's local server, as its own window sends them."""
    request = urllib.request.Request(ANTIGRAVITY_RPC.format(port=port, method=method), data=json.dumps(body).encode(),
                                     headers={"Content-Type": "application/json", "Connect-Protocol-Version": "1", "x-codeium-csrf-token": token})
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.loads(response.read() or b"{}")


def antigravity_session(env: dict, wait: float = ANTIGRAVITY_START_SECONDS) -> tuple[int, str, dict]:
    """The port and token the running app's server answers to, with what it says about the user,
    waiting while the app starts. TimeoutError when none answers in time."""
    deadline = time.monotonic() + wait
    while True:
        for port in antigravity_ports(env):
            for token in antigravity_tokens():
                try:
                    status = antigravity_call(port, token, "GetUserStatus", {}, timeout=5).get("userStatus")
                except (OSError, ValueError):
                    continue
                if isinstance(status, dict):
                    return port, token, status
        if time.monotonic() > deadline:
            raise TimeoutError("the Antigravity app's local server did not answer")
        time.sleep(1)


def antigravity_model(status: dict, model: str | None, effort: str | None) -> tuple[str, str]:
    """The app's id and menu name for a model and effort: "gemini-4-neon" at "high" is "Gemini 4 Neon (High)".
    An effort the model lacks takes the nearest one below, then above; no model, or one the app lacks,
    takes the app's default."""
    data = status.get("cascadeModelConfigData") or {}
    ids = {c.get("label"): (c.get("modelOrAlias") or {}).get("model") for c in data.get("clientModelConfigs") or [] if isinstance(c, dict)}
    family = re.match(r"^gemini-([\d.]+)-([a-z]+)$", model or "")
    if family:
        name = f"Gemini {family.group(1)} {family.group(2).title()}"
        order = list(ANTIGRAVITY_EFFORTS)
        start = order.index(effort) if effort in order else order.index("high")
        for step in [*reversed(order[:start + 1]), *order[start + 1:]]:
            label = f"{name} ({ANTIGRAVITY_EFFORTS[step]})"
            if ids.get(label):
                return ids[label], label
    default = ((data.get("defaultOverrideModelConfig") or {}).get("modelOrAlias") or {}).get("model")
    if not default:
        raise ValueError("the Antigravity app named no default model")
    return default, next((label for label, value in ids.items() if value == default), default)


def send_to_antigravity(prompt: str, transcript: Path, model: str | None, effort: str | None, env: dict, wait: float = ANTIGRAVITY_START_SECONDS) -> tuple[str, str]:
    """Start a conversation in the Antigravity app and send the prompt, allowed to read the transcript
    without asking: (conversation id, model name)."""
    port, token, status = antigravity_session(env, wait)
    model_id, label = antigravity_model(status, model, effort)
    cascade = antigravity_call(port, token, "StartCascade", {"source": "CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT", "requestedModel": model_id}).get("cascadeId")
    if not cascade:
        raise ValueError("the Antigravity app started no conversation")
    grants = {"allow": [f"read_file({transcript})"]}
    antigravity_call(port, token, "SendUserCascadeMessage", {
        "cascadeId": cascade, "items": [{"text": prompt}],
        "cascadeConfig": {"plannerConfig": {"planModel": model_id, "toolConfig": {"permissionConfig": {"effectiveGrants": grants}}}}})
    return cascade, label


def ax_api():
    """macOS Accessibility and CoreFoundation through ctypes, so the helper stays standard library only."""
    import ctypes
    vp = ctypes.c_void_p
    cf = ctypes.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
    ax = ctypes.CDLL("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices")
    signatures = {
        (ax, "AXIsProcessTrusted"): ([], ctypes.c_bool),
        (ax, "AXUIElementCreateApplication"): ([ctypes.c_int], vp),
        (ax, "AXUIElementCopyAttributeValue"): ([vp, vp, ctypes.POINTER(vp)], ctypes.c_int32),
        (ax, "AXUIElementSetAttributeValue"): ([vp, vp, vp], ctypes.c_int32),
        (ax, "AXUIElementPerformAction"): ([vp, vp], ctypes.c_int32),
        (cf, "CFStringCreateWithCString"): ([vp, ctypes.c_char_p, ctypes.c_uint32], vp),
        (cf, "CFStringGetCString"): ([vp, ctypes.c_char_p, ctypes.c_long, ctypes.c_uint32], ctypes.c_bool),
        (cf, "CFGetTypeID"): ([vp], ctypes.c_ulong),
        (cf, "CFURLGetTypeID"): ([], ctypes.c_ulong),
        (cf, "CFArrayGetTypeID"): ([], ctypes.c_ulong),
        (cf, "CFArrayGetCount"): ([vp], ctypes.c_long),
        (cf, "CFArrayGetValueAtIndex"): ([vp, ctypes.c_long], vp),
        (cf, "CFURLGetString"): ([vp], vp),
    }
    for (lib, name), (args, result) in signatures.items():
        getattr(lib, name).argtypes, getattr(lib, name).restype = args, result
    return ctypes, cf, ax


def press_link(pid: int, url_end: str, wait: float) -> str:
    """Press every link to a page ending in url_end inside an app's web views, once one appears: 'pressed',
    'not trusted' when this process lacks Accessibility, or 'not found'. Every copy is pressed because an
    Electron app can keep a hidden web view beside the live one."""
    ctypes, cf, ax = ax_api()
    if not ax.AXIsProcessTrusted():
        return "not trusted"
    utf8 = 0x08000100
    names: dict[str, int] = {}

    def name(text: str) -> int:
        return names.setdefault(text, cf.CFStringCreateWithCString(None, text.encode(), utf8))

    def get(element: int, attribute: str) -> int | None:
        out = ctypes.c_void_p()
        return out.value if ax.AXUIElementCopyAttributeValue(element, name(attribute), ctypes.byref(out)) == 0 else None

    def url_of(element: int) -> str:
        url = get(element, "AXURL")
        if not url or cf.CFGetTypeID(url) != cf.CFURLGetTypeID():
            return ""
        buffer = ctypes.create_string_buffer(4096)
        return buffer.value.decode() if cf.CFStringGetCString(cf.CFURLGetString(url), buffer, 4096, utf8) else ""

    def walk(element: int, depth: int, links: list[int]) -> None:
        if url_of(element).endswith(url_end) and get(element, "AXChildren"):    # a link, not the web view showing that page
            links.append(element)
        children = get(element, "AXChildren")
        if depth < 60 and children and cf.CFGetTypeID(children) == cf.CFArrayGetTypeID():
            for index in range(cf.CFArrayGetCount(children)):
                walk(cf.CFArrayGetValueAtIndex(children, index), depth + 1, links)

    app = ax.AXUIElementCreateApplication(pid)
    ax.AXUIElementSetAttributeValue(app, name("AXManualAccessibility"), ctypes.c_void_p.in_dll(cf, "kCFBooleanTrue"))  # Electron builds its tree on request
    deadline = time.monotonic() + wait
    while True:
        links: list[int] = []
        windows = get(app, "AXWindows")
        if windows and cf.CFGetTypeID(windows) == cf.CFArrayGetTypeID():
            for index in range(cf.CFArrayGetCount(windows)):
                walk(cf.CFArrayGetValueAtIndex(windows, index), 0, links)
        if links:
            for link in links:
                ax.AXUIElementPerformAction(link, name("AXPress"))
            return "pressed"
        if time.monotonic() > deadline:
            return "not found"
        time.sleep(0.7)


def open_antigravity_conversation(cascade: str, env: dict, wait: float = ANTIGRAVITY_OPEN_SECONDS) -> str:
    """Show a conversation in the Antigravity app by pressing its sidebar link: the app has no link or
    command that opens one."""
    if not CONVERSATION_ID.match(cascade):
        raise ValueError(f"not a conversation id: {cascade!r}")
    try:
        pids = subprocess.run(["pgrep", "-x", "Antigravity"], capture_output=True, text=True, timeout=5, env=env, stdin=subprocess.DEVNULL, check=False).stdout.split()
    except (OSError, subprocess.SubprocessError):
        pids = []
    if not pids:
        return "app not running"
    result = press_link(int(pids[0]), f"/c/{cascade}", wait)
    if result == "not trusted" and os.environ.get("TERM_PROGRAM") == "Apple_Terminal":
        TERMINAL_UNTRUSTED.write_text(dt.datetime.now().isoformat(), encoding="utf-8")
    return result


def start_antigravity_open(cascade: str, env: dict, now: dt.datetime) -> str:
    """Open the conversation from a process macOS lets use Accessibility: this helper when the browser that
    started it is allowed, else Terminal in the background, as this repo's browser loader already needs.
    Returns who does it, or '' when neither can."""
    argv = [background_python(), str(HOST_SCRIPT), "--antigravity-open", cascade]
    if ax_api()[2].AXIsProcessTrusted():
        detached_popen(argv, env, DATA_DIR)
        return "helper"
    try:
        recent = now.timestamp() - TERMINAL_UNTRUSTED.stat().st_mtime < 24 * 3600
    except OSError:
        recent = False
    if recent:
        return ""
    prune_launchers(now.timestamp())
    script = write_launcher("\n".join(["#!/bin/bash", " ".join(shlex.quote(part) for part in argv) + " >/dev/null 2>&1", "exit 0", ""]), "-antigravity.command", now)
    detached_popen(["open", "-g", "-a", "Terminal", str(script)], env, DATA_DIR)
    return "terminal"



def open_antigravity_app(message: dict, now: dt.datetime, env: dict) -> dict:
    """On macOS the helper starts the conversation and sends the prompt through the app's own local server,
    since the app's link only fills a prompt in and keeps no conversations with the agy CLI."""
    model, effort = check_choice(message.get("model"), message.get("effort"))
    if not antigravity_app_installed(env):
        return {"ok": False, "reason": "no-app", "message": "The Antigravity desktop app is not installed on this machine."}
    sweep({"env": env}, now.timestamp())
    job = validate_job(message)
    path = write_transcript(job, now)
    prompt = cli_prompt(str(path.absolute()), job["bullets"], check_safe=False)
    reply = {"ok": True, "route": "app", "transcript_path": str(path), "choice_applied": False}
    if IS_MAC:
        open_url(ANTIGRAVITY_APP_URL, env)                   # starts the app if needed and brings it to the front, on its home screen
        try:
            cascade, label = send_to_antigravity(prompt, path.absolute(), model, effort, env)
        except (OSError, ValueError, TimeoutError) as exc:
            LOGGER.warning("Antigravity send failed, filling the prompt in instead: %s", exc)
            reason = str(exc)
        else:
            try:
                opener = start_antigravity_open(cascade, env, now)
            except (OSError, AttributeError) as exc:            # no Accessibility API here: the sidebar still has it
                LOGGER.warning("could not start opening the Antigravity conversation: %s", exc)
                opener = ""
            LOGGER.info("Antigravity conversation %s started on %s; opened by %s", cascade, label, opener or "nobody")
            where = "The app opens on it." if opener else "It is the newest conversation in the app's sidebar."
            return {**reply, "choice_applied": True, "message": f"Sent to the Antigravity app on {label}. {where}"}
        open_url(antigravity_app_link(prompt), env)
        return {**reply, "message": f"The helper could not send it ({reason}), so the Antigravity app has the prompt filled in. Press Enter there to send it."}
    open_url(antigravity_app_link(prompt), env)
    return {**reply, "message": "Antigravity app opened on a new conversation with the prompt filled in. Press Enter there to send it."}


###############################################################################
# IDE route: Claude Code extension in VS Code or a fork
###############################################################################


def ide_link(scheme: str, prompt: str) -> str:
    """Link that opens a Claude Code tab in the focused editor window with the prompt filled in, not sent."""
    url = f"{IDE_OPEN_URL.format(scheme=scheme)}?prompt={urllib.parse.quote(prompt, safe='')}"
    if len(url) > APP_URL_MAX_CHARS:
        raise ValueError(f"editor link too long ({len(url)} chars, limit {APP_URL_MAX_CHARS})")
    return url


def clipboard_command(env: dict) -> tuple[list[str], str]:
    """The OS tool that puts text on the clipboard, and the encoding it reads."""
    if IS_MAC:
        return ["pbcopy"], "utf-8"
    if IS_WINDOWS:
        return ["clip"], "utf-16"                                # clip.exe reads UTF-16 with its byte-order mark
    for argv in (["wl-copy"], ["xclip", "-selection", "clipboard"], ["xsel", "--clipboard", "--input"]):
        found = shutil.which(argv[0], path=env.get("PATH"))
        if found:
            return [found, *argv[1:]], "utf-8"
    raise RuntimeError("no clipboard tool found (install wl-clipboard, xclip or xsel)")


def copy_to_clipboard(text: str, env: dict) -> None:
    argv, encoding = clipboard_command(env)
    subprocess.run(argv, input=text.encode(encoding), capture_output=True, timeout=10, env=env, check=True)


def editor_entry(editor: dict) -> dict:
    """An editor as all_editors reports it; entries from before 1.4.0 are Claude Code-ready VS Code-family editors."""
    return {"id": editor.get("scheme"), "kind": "vscode", "claude": True, "codex": False, **editor}


def open_ide(message: dict, now: dt.datetime, env: dict, editors: list[dict] | None = None) -> dict:
    provider = message.get("provider") or DEFAULT_PROVIDER
    listed = [editor_entry(e) for e in (all_editors(env) if editors is None else editors)]
    usable = [e for e in listed if e.get(provider)]
    wanted = message.get("editor")
    editor = next((e for e in usable if e["id"] == wanted), None) if wanted else next(iter(usable), None)
    if not editor:
        what = next((e["name"] for e in listed if e["id"] == wanted), wanted) if wanted else "No editor"
        return {"ok": False, "reason": "no-ide", "message": f"{what} with {'Anthropic' if provider == 'claude' else 'OpenAI'}'s {'Claude Code' if provider == 'claude' else 'Codex'} extension was not found."}
    sweep({"env": env}, now.timestamp())
    job = validate_job(message)
    path = write_transcript(job, now)
    prompt = cli_prompt(str(path.absolute()), job["bullets"], check_safe=False)
    reply = {"ok": True, "route": "ide", "editor": editor["name"], "editor_id": editor["id"], "scheme": editor["scheme"], "transcript_path": str(path)}
    if provider == "claude" and editor["kind"] == "vscode":
        open_url(ide_link(editor["scheme"], prompt), env)
        return {**reply, "clipboard": False, "message": f"The prompt is filled in in {editor['name']}'s Claude Code tab. Press Enter there to send it."}
    copy_to_clipboard(prompt, env)
    open_url(T3_OPEN_URL if editor["kind"] == "t3code" else CODEX_PANEL_URL.format(scheme=editor["scheme"]), env)
    where = "a new thread" if editor["kind"] == "t3code" else "the Codex panel"
    paste = "Cmd+V" if IS_MAC else "Ctrl+V"
    return {**reply, "clipboard": True, "message": f"{editor['name']} opened with the prompt on the clipboard: in {where}, press {paste}, then Enter."}


###############################################################################
# Terminal route
###############################################################################


def posix_launcher(program: str, cwd: Path, prompt: str, args: tuple[str, ...] | list[str] = ()) -> str:
    command = " ".join(shlex.quote(part) for part in (program, *args, prompt))
    return "\n".join(["#!/bin/bash", f"cd {shlex.quote(str(cwd))} || exit 1", command, 'exec "${SHELL:-/bin/bash}" -l', ""])


def windows_launcher(program: str, cwd: Path, prompt: str, args: tuple[str, ...] | list[str] = ()) -> str:
    """cmd.exe script; prompt and args pass SAFE_PROMPT_PATTERN, so plain double quotes are enough."""
    command = " ".join(f'"{part}"' for part in (program, *args, prompt))
    return "\r\n".join(["@echo off", "title YouTube summary", f'cd /d "{cwd}"', f"call {command}", ""])


def write_launcher(content: str, suffix: str, now: dt.datetime) -> Path:
    """Writes a new launcher. Two summaries started in the same second get two files: the second
    takes the next free name, so it never overwrites a launcher the terminal has yet to run."""
    LAUNCHER_DIR.mkdir(parents=True, exist_ok=True)
    stamp = f"{now:%Y-%m-%d_%H%M%S}"
    for n in range(1000):
        path = LAUNCHER_DIR / f"{stamp}{f'-{n}' if n else ''}{suffix}"
        try:
            handle = path.open("x", encoding="utf-8", newline="")
        except FileExistsError:
            continue
        with handle:
            handle.write(content)
        break
    else:
        raise OSError(f"no free launcher name for {stamp}")
    path.chmod(0o755)
    if IS_MAC:
        clear_quarantine(path)
    return path


def clear_quarantine(path: Path) -> None:
    """A browser-started helper inherits the browser's quarantine, and macOS then refuses to run a script
    the helper wrote itself and moves it to the Trash."""
    if sys.platform != "darwin":                                   # tests simulate the Mac route on every OS
        return
    import ctypes
    ctypes.CDLL(None).removexattr(str(path).encode(), b"com.apple.quarantine", 0)


def prune_launchers(now_epoch: float) -> None:
    for old in LAUNCHER_DIR.glob("*") if LAUNCHER_DIR.exists() else []:
        if now_epoch - old.stat().st_mtime > LAUNCHER_MAX_AGE_SECONDS:
            old.unlink(missing_ok=True)


def detached_popen(argv: list[str], env: dict, cwd: Path) -> None:
    """Start a process that outlives this host and never touches its stdio pipes."""
    quiet = {"stdin": subprocess.DEVNULL, "stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL, "cwd": str(cwd), "env": env}
    if not IS_WINDOWS:
        subprocess.Popen(argv, start_new_session=True, **quiet)
        return
    flags = subprocess.CREATE_NEW_CONSOLE | subprocess.CREATE_NEW_PROCESS_GROUP
    try:
        subprocess.Popen(argv, creationflags=flags | subprocess.CREATE_BREAKAWAY_FROM_JOB, **quiet)
    except OSError:  # job object forbids breakaway
        subprocess.Popen(argv, creationflags=flags, **quiet)


def linux_terminal_commands(script: str, env: dict) -> list[list[str]]:
    """Candidate terminal launch commands, most specific first."""
    run = ["bash", script]
    preferred = env.get("TERMINAL")
    table = [
        ("x-terminal-emulator", ["-e", *run]),
        ("gnome-terminal", ["--", *run]),
        ("konsole", ["-e", *run]),
        ("xfce4-terminal", ["-x", *run]),
        ("kitty", run),
        ("alacritty", ["-e", *run]),
        ("wezterm", ["start", "--", *run]),
        ("foot", run),
        ("tilix", ["-e", *run]),
        ("terminator", ["-x", *run]),
        ("xterm", ["-e", *run]),
    ]
    ordered = ([(preferred, ["-e", *run])] if preferred else []) + table
    return [[found, *args] for name, args in ordered if (found := shutil.which(name, path=env["PATH"]))]


def launch_terminal(found: dict, prompt: str, now: dt.datetime, cli: dict | None = None) -> dict:
    cli = cli or claude_cli(found)
    program, args, name, env = cli["path"], cli["args"], cli["name"], found["env"]
    prune_launchers(time.time())
    if IS_WINDOWS:
        script = write_launcher(windows_launcher(program, DATA_DIR, prompt, args), ".cmd", now)
        wt = shutil.which("wt.exe", path=env["PATH"]) or shutil.which("wt", path=env["PATH"])
        argv = [wt, "-d", str(DATA_DIR), "cmd.exe", "/k", str(script)] if wt else ["cmd.exe", "/k", str(script)]
        detached_popen(argv, env, DATA_DIR)
        return {"route": "terminal", "cli": name, "terminal": "Windows Terminal" if wt else "Command Prompt", "message": f"{name} opened in a new terminal window."}
    script = write_launcher(posix_launcher(program, DATA_DIR, prompt, args), ".command" if IS_MAC else ".sh", now)
    if IS_MAC:
        detached_popen(["open", "-a", "Terminal", str(script)], env, DATA_DIR)
        return {"route": "terminal", "cli": name, "terminal": "Terminal", "message": f"{name} opened in a new Terminal window."}
    candidates = linux_terminal_commands(str(script), env)
    if not candidates:
        raise RuntimeError("no terminal emulator found; set $TERMINAL or install one (gnome-terminal, konsole, xterm, ...)")
    detached_popen(candidates[0], env, DATA_DIR)
    return {"route": "terminal", "cli": name, "terminal": Path(candidates[0][0]).name, "message": f"{name} opened in a new terminal window."}


###############################################################################
# 14-day retention: nothing this tool creates outlives two weeks
###############################################################################


def load_registry(path: Path) -> list[dict]:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []


def save_registry(path: Path, entries: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(entries, indent=1), encoding="utf-8")


def record_tab(path: Path, workspace_id: str, tab_id: str, label: str, now_epoch: float) -> None:
    save_registry(path, [*load_registry(path), {"workspace_id": workspace_id, "tab_id": tab_id, "label": label, "created": now_epoch}])


def prune_transcripts(folder: Path, now_epoch: float) -> list[str]:
    old = [f for f in folder.glob("*.md") if now_epoch - f.stat().st_mtime > RETENTION_SECONDS] if folder.exists() else []
    for f in old:
        f.unlink(missing_ok=True)
    return [f.name for f in old]


def close_if_still_ours(herdr: str, entry: dict, env: dict) -> str:
    """Close a recorded tab (or, for entries from before 1.1.0, workspace) only if it still carries our label and is not on screen."""
    kind, target = ("tab", entry["tab_id"]) if entry.get("tab_id") else ("workspace", entry["workspace_id"])
    live = run_herdr(herdr, [kind, "get", target], env, 10).get("result", {}).get(kind)
    if not live:
        return "gone"
    if live.get("label") != entry["label"] or live.get("focused") or live.get("workspace_id", entry["workspace_id"]) != entry["workspace_id"]:
        return "kept"
    run_herdr(herdr, [kind, "close", target], env, 15)
    return "closed"


def prune_tabs(herdr: str | None, env: dict, registry: Path, now_epoch: float) -> list[str]:
    entries = load_registry(registry)
    expired = [e for e in entries if now_epoch - e["created"] > RETENTION_SECONDS]
    if not expired or not herdr:
        return []
    outcomes = {entry_key(e): close_if_still_ours(herdr, e, env) for e in expired}
    save_registry(registry, [e for e in entries if e not in expired or outcomes[entry_key(e)] == "kept"])
    return [key for key, outcome in outcomes.items() if outcome == "closed"]


def entry_key(entry: dict) -> str:
    return entry.get("tab_id") or entry["workspace_id"]


def sweep(found: dict, now_epoch: float, force: bool = False) -> dict:
    """Run the retention sweep at most once an hour; never fails the request it rides on."""
    try:
        last = float(SWEEP_STAMP.read_text()) if SWEEP_STAMP.exists() else 0.0
        if not force and now_epoch - last < SWEEP_EVERY_SECONDS:
            return {}
        SWEEP_STAMP.write_text(str(now_epoch))
        herdr = found.get("herdr_path") if found.get("herdr_running") else None
        return {"transcripts_removed": prune_transcripts(TRANSCRIPT_DIR, now_epoch), "tabs_closed": prune_tabs(herdr, found["env"], WORKSPACE_REGISTRY, now_epoch)}
    except (OSError, ValueError, KeyError, subprocess.SubprocessError):
        LOGGER.warning("retention sweep failed\n%s", traceback.format_exc())
        return {}


###############################################################################
# Request handling
###############################################################################


def summarize(message: dict, config: dict, now: dt.datetime) -> dict:
    provider = message.get("provider") or DEFAULT_PROVIDER
    if provider not in PROVIDERS:
        raise ValueError(f"provider must be one of {PROVIDERS}, got {provider!r}")
    model, effort = check_choice(message.get("model"), message.get("effort"))
    found = detect(config)
    cli = claude_cli(found) if provider == "claude" else (found.get("clis") or {}).get(provider)
    if not cli or not cli.get("path"):
        return {"ok": False, "reason": f"no-{provider}", "message": MISSING_CLI[provider], "detect": public_detection(found)}
    agy_ids = {m["id"] for m in agy_models(found.get("clis", {}).get("gemini", {}).get("path") if cli.get("exe") == "agy" else None, found["env"], time.time(), refresh=False)} if cli.get("exe") == "agy" else None
    cli = with_choice(cli, model, effort, agy_ids)
    if provider == "codex":
        clear_codex_project_config(DATA_DIR)  # helper 1.7's app choice must not override this run's flags or defaults
    sweep(found, now.timestamp())
    job = validate_job(message)
    path = write_transcript(job, now)
    prompt = cli_prompt(path.relative_to(DATA_DIR).as_posix(), job["bullets"])
    route = message.get("route")
    if route is not None and route not in ROUTES:
        raise ValueError(f"route must be one of {ROUTES}, got {route!r}")
    if route == "herdr" and not found["herdr_running"]:
        return {"ok": False, "reason": "no-herdr", "message": "No Herdr server is running.", "detect": public_detection(found)}
    if route == "rex" and not found.get("rex_running"):
        return {"ok": False, "reason": "no-rex", "message": "No Rex server is running.", "detect": public_detection(found)}
    use_herdr = found["herdr_running"] and route not in ("terminal", "rex") and not message.get("no_herdr")
    if route == "rex":
        launched = launch_rex(found, job, prompt, now, cli)
    else:
        launched = launch_herdr(found, job, prompt, now, cli) if use_herdr else launch_terminal(found, prompt, now, cli)
    return {"ok": True, **launched, "transcript_path": str(path), "detect": public_detection(found)}


def handle(message: dict, config: dict) -> dict:
    kind = message.get("type")
    if kind == "detect":
        found = detect(config, refresh_catalog=bool(message.get("refresh")))
        sweep(found, time.time())
        return public_detection(found)
    if kind == "summarize":
        return summarize(message, config, dt.datetime.now().astimezone())
    if kind == "open-ide":
        found = detect(config)
        return open_ide(message, dt.datetime.now().astimezone(), found["env"], found["editors"])
    if kind == "open-app":
        search_path = augmented_path(os.environ.get("PATH", ""), extra_bin_dirs())
        if message.get("provider") == "codex":
            return open_codex_app(message, dt.datetime.now().astimezone(), tool_environment(search_path), codex_for_app(config, search_path))
        if message.get("provider") == "gemini":
            return open_antigravity_app(message, dt.datetime.now().astimezone(), tool_environment(search_path))
        return open_claude_app(tool_environment(search_path), str(message.get("prefill", "")), check_choice(message.get("model"), None)[0])
    if kind == "ping":
        return {"ok": True, "host_version": HOST_VERSION}
    return {"ok": False, "reason": "bad-request", "message": f"unknown request type {kind!r}"}


def safe_handle(message: dict, config: dict) -> dict:
    try:
        return handle(message, config)
    except Exception as exc:  # noqa: BLE001 -- every failure goes back to the extension
        LOGGER.error("request %s failed\n%s", message.get("type"), traceback.format_exc())
        return {"ok": False, "reason": "host-error", "message": str(exc)}


def serve(stdin, stdout, config: dict) -> None:
    while (message := read_message(stdin)) is not None:
        write_message(stdout, safe_handle(message, config))
