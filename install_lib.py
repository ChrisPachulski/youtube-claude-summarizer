"""Functions behind install.py: host files, browser registration, removal."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

###############################################################################
# Constants
###############################################################################

HOST_NAME = "com.ytclaude.summarizer"
EXTENSION_ID = "iieedpeopdmggmgeobnfgdifnednfhaa"  # fixed by the "key" in extension/manifest.json
REPO_DIR = Path(__file__).resolve().parent
HOST_FILES = [REPO_DIR / "native_host" / "yt_claude_host.py", REPO_DIR / "native_host" / "host_lib.py"]
DEFAULT_DATA_DIR = Path.home() / ".yt-summary"
LEGACY_DATA_DIR = Path.home() / ".yt-claude-summary"                     # the folder's name before 1.6.0
DATA_DIR = Path(os.environ.get("YT_SUMMARY_HOME") or os.environ.get("YT_CLAUDE_HOME") or DEFAULT_DATA_DIR)
HOST_DIR = DATA_DIR / "host"
BROWSER_DIRS_FILE = HOST_DIR / "browser_dirs.json"  # --browser-dir folders from earlier installs; removed with HOST_DIR
IS_WINDOWS = sys.platform.startswith("win")
IS_MAC = sys.platform == "darwin"
SETUP_JOB = "com.ytclaude.browser-setup"                          # tools/finish_browser_setup_macos.sh --install
CLI_NAMES = ("claude", "herdr", "rex", "codex", "agy", "gemini")  # recorded in config.json as <name>_path

MAC_BROWSER_DIRS = ["Google/Chrome", "Google/Chrome Beta", "Google/Chrome Canary", "Chromium", "BraveSoftware/Brave-Browser", "BraveSoftware/Brave-Browser-Beta", "Microsoft Edge", "Vivaldi", "Arc/User Data"]
LINUX_BROWSER_DIRS = ["google-chrome", "google-chrome-beta", "google-chrome-unstable", "chromium", "BraveSoftware/Brave-Browser", "BraveSoftware/Brave-Browser-Beta", "microsoft-edge", "vivaldi"]
WINDOWS_REGISTRY_ROOTS = [r"Software\Google\Chrome", r"Software\Chromium", r"Software\BraveSoftware\Brave-Browser", r"Software\Microsoft\Edge", r"Software\Vivaldi"]

###############################################################################
# Functions
###############################################################################


def migrate_data_dir(old: Path, new: Path) -> str | None:
    """Move the pre-1.6.0 folder (transcripts, Herdr tab records, helper) to its new name, once."""
    if old == new or not old.is_dir():
        return None
    if new.exists():
        return f"Left {old} in place: {new} already exists."
    shutil.move(str(old), str(new))
    return f"Moved {old} to {new}."


def migrate_launch_agent(plist: Path, old: Path, new: Path) -> bool:
    """Point a browser-setup job written before 1.6.0 at the new folder, or launchd recreates the old one for its log."""
    try:
        text = plist.read_text(encoding="utf-8")
    except OSError:
        return False
    if str(old) not in text:
        return False
    plist.write_text(text.replace(str(old), str(new)), encoding="utf-8")
    return True


def reload_launch_agent(plist: Path, label: str) -> None:
    domain = f"gui/{os.getuid()}"
    subprocess.run(["launchctl", "bootout", f"{domain}/{label}"], capture_output=True, timeout=15, check=False)
    subprocess.run(["launchctl", "bootstrap", domain, str(plist)], capture_output=True, timeout=15, check=False)


def browser_manifest_dirs(home: Path, platform: str, extra: list[str]) -> list[Path]:
    """NativeMessagingHosts folders of the browsers present on this machine."""
    if platform == "darwin":
        base, names = home / "Library" / "Application Support", MAC_BROWSER_DIRS
    else:
        base, names = Path(os.environ.get("XDG_CONFIG_HOME") or home / ".config"), LINUX_BROWSER_DIRS
    present = [base / name for name in names if (base / name).is_dir()]
    return [d / "NativeMessagingHosts" for d in present] + [Path(e) / "NativeMessagingHosts" for e in extra]


def remembered_dirs(record: Path) -> list[str]:
    """Extra browser folders an earlier install recorded, keeping only those that still exist."""
    try:
        saved = json.loads(record.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    return [d for d in saved if isinstance(d, str) and Path(d).is_dir()] if isinstance(saved, list) else []


def merge_dirs(saved: list[str], given: list[str]) -> list[str]:
    """Recorded folders plus the ones given now, as absolute paths, each once."""
    return list(dict.fromkeys(saved + [str(Path(d).expanduser().resolve()) for d in given]))


def remember_dirs(record: Path, dirs: list[str]) -> None:
    record.parent.mkdir(parents=True, exist_ok=True)
    record.write_text(json.dumps(dirs, indent=2), encoding="utf-8")


def wrapper_text(python: str, host_script: Path, windows: bool) -> str:
    if windows:
        return f'@echo off\r\n"{python}" -u "{host_script}" %*\r\n'
    return f'#!/bin/sh\nexec "{python}" -u "{host_script}" "$@"\n'


def host_manifest(wrapper: Path) -> dict:
    return {
        "name": HOST_NAME,
        "description": "YouTube to Claude Summary: opens Claude Code, Codex, Antigravity or Herdr sessions",
        "path": str(wrapper),
        "type": "stdio",
        "allowed_origins": [f"chrome-extension://{EXTENSION_ID}/"],
    }


def find_tools() -> dict:
    """Where this terminal finds each tool; the helper uses these when the browser's PATH is shorter."""
    return {**{f"{name}_path": shutil.which(name) for name in CLI_NAMES}, "python": sys.executable}


def install_host_files(tools: dict) -> Path:
    HOST_DIR.mkdir(parents=True, exist_ok=True)
    (DATA_DIR / "transcripts").mkdir(parents=True, exist_ok=True)
    for source in HOST_FILES:
        shutil.copy2(source, HOST_DIR / source.name)
    host_script = HOST_DIR / HOST_FILES[0].name
    (HOST_DIR / "config.json").write_text(json.dumps(tools, indent=2), encoding="utf-8")
    wrapper = HOST_DIR / ("yt_claude_host.bat" if IS_WINDOWS else "yt_claude_host.sh")
    with wrapper.open("w", encoding="utf-8", newline="") as handle:
        handle.write(wrapper_text(sys.executable, host_script, IS_WINDOWS))
    wrapper.chmod(0o755)
    manifest_path = HOST_DIR / f"{HOST_NAME}.json"
    manifest_path.write_text(json.dumps(host_manifest(wrapper), indent=2), encoding="utf-8")
    return manifest_path


def register_posix(manifest_path: Path, extra: list[str]) -> list[str]:
    targets = browser_manifest_dirs(Path.home(), sys.platform, extra)
    for folder in targets:
        folder.mkdir(parents=True, exist_ok=True)
        shutil.copy2(manifest_path, folder / manifest_path.name)
    return [str(t) for t in targets]


def register_windows(manifest_path: Path) -> list[str]:
    import winreg

    keys = [rf"{root}\NativeMessagingHosts\{HOST_NAME}" for root in WINDOWS_REGISTRY_ROOTS]
    for key in keys:
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, key) as handle:
            winreg.SetValueEx(handle, "", 0, winreg.REG_SZ, str(manifest_path))
    return [rf"HKCU\{k}" for k in keys]


def unregister(extra: list[str]) -> list[str]:
    if IS_WINDOWS:
        import winreg

        removed = []
        for root in WINDOWS_REGISTRY_ROOTS:
            key = rf"{root}\NativeMessagingHosts\{HOST_NAME}"
            try:
                winreg.DeleteKey(winreg.HKEY_CURRENT_USER, key)
                removed.append(rf"HKCU\{key}")
            except OSError:
                pass
    else:
        files = [d / f"{HOST_NAME}.json" for d in browser_manifest_dirs(Path.home(), sys.platform, extra)]
        removed = [str(f) for f in files if f.exists()]
        for f in files:
            f.unlink(missing_ok=True)
    shutil.rmtree(HOST_DIR, ignore_errors=True)
    return removed


def codex_config_path() -> Path:
    return Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex") / "config.toml"


def codex_trust_block(folder: Path) -> tuple[str, str]:
    key = str(folder).replace("\\", "\\\\")                                # a TOML basic string
    return f'[projects."{key}"]', 'trust_level = "trusted"'


def trust_codex_folder(config: Path, folder: Path) -> str | None:
    """Mark the data folder trusted in Codex's user config: Codex reads a folder's .codex/config.toml, where the
    helper writes the model and effort picked for the Codex app, only for a folder trusted by its exact path."""
    header, line = codex_trust_block(folder)
    try:
        text = config.read_text(encoding="utf-8")
    except FileNotFoundError:
        text = ""
    except OSError:
        return None
    literal = f"[projects.'{folder}']"                                  # the same key as a TOML literal string
    if header in text or literal in text:
        return None                                                    # trusted already, or the owner decided otherwise
    config.parent.mkdir(parents=True, exist_ok=True)
    with config.open("a", encoding="utf-8") as stream:
        stream.write(("\n" if text and not text.endswith("\n") else "") + f"\n{header}\n{line}\n")
    return f"Codex now trusts {folder}, so the Codex app runs the model and effort picked in the popup."


def untrust_codex_folder(config: Path, folder: Path) -> bool:
    """Remove the trust entry trust_codex_folder wrote, and only that."""
    header, line = codex_trust_block(folder)
    try:
        text = config.read_text(encoding="utf-8")
    except OSError:
        return False
    block = f"\n{header}\n{line}\n"
    if block not in text:
        return False
    config.write_text(text.replace(block, "\n", 1), encoding="utf-8")
    return True


def report(tools: dict, registered: list[str]) -> None:
    print(f"Host installed in {HOST_DIR}")
    print(f"  claude: {tools['claude_path'] or 'NOT FOUND (Code and Herdr are unavailable; Web, App and IDE still work)'}")
    print(f"  herdr:  {tools['herdr_path'] or 'not found (the CLIs open in a new terminal window)'}")
    print(f"  rex:    {tools.get('rex_path') or 'not found (the Rex choice needs it)'}")
    print(f"  codex:  {tools.get('codex_path') or 'not found (Codex: Web and the Codex app still work)'}")
    print(f"  agy:    {tools.get('agy_path') or tools.get('gemini_path') or 'not found, nor gemini (Gemini: Web still works)'}")
    print("Registered for:")
    print("\n".join(f"  {r}" for r in registered) or "  WARNING: no Chromium browser folders found; pass --browser-dir")
    print(f"\nExtension ID allowed: {EXTENSION_ID}")
    print("Next: load the 'extension' folder via chrome://extensions or brave://extensions (Developer mode > Load unpacked), then restart the browser once.")
