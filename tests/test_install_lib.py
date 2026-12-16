"""Tests for install_lib.py: browser folders, wrapper scripts, manifest, Windows registry (mocked)."""

import importlib
import json
import sys
import tomllib
import types
from pathlib import Path, PurePosixPath, PureWindowsPath

import pytest

REPO_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_DIR))


@pytest.fixture
def lib(tmp_path, monkeypatch):
    module = importlib.import_module("install_lib")
    monkeypatch.setattr(module, "DATA_DIR", tmp_path / "data")
    monkeypatch.setattr(module, "HOST_DIR", tmp_path / "data" / "host")
    return module


def test_extension_id_matches_manifest_key(lib):
    import base64
    import hashlib

    key = json.loads((REPO_DIR / "extension" / "manifest.json").read_text())["key"]
    digest = hashlib.sha256(base64.b64decode(key)).hexdigest()[:32]
    assert "".join(chr(ord("a") + int(c, 16)) for c in digest) == lib.EXTENSION_ID


def test_host_manifest_allows_only_this_extension(lib, tmp_path):
    manifest = lib.host_manifest(tmp_path / "w.sh")
    assert manifest["name"] == "com.ytclaude.summarizer"
    assert manifest["allowed_origins"] == [f"chrome-extension://{lib.EXTENSION_ID}/"]
    assert manifest["type"] == "stdio" and Path(manifest["path"]).is_absolute()


def test_host_name_matches_extension_and_host(lib):
    background = (REPO_DIR / "extension" / "background.js").read_text()
    host_lib = (REPO_DIR / "native_host" / "host_lib.py").read_text()
    assert f"'{lib.HOST_NAME}'" in background and f'"{lib.HOST_NAME}"' in host_lib


@pytest.mark.parametrize("windows", [True, False])
def test_wrapper_runs_host_with_absolute_python(lib, windows):
    text = lib.wrapper_text("/py/python3", PurePosixPath("/h/yt_claude_host.py"), windows)  # same text on every OS
    if windows:
        assert text == '@echo off\r\n"/py/python3" -u "/h/yt_claude_host.py" %*\r\n'
    else:
        assert text.startswith("#!/bin/sh\nexec \"/py/python3\" -u \"/h/yt_claude_host.py\" \"$@\"")


def test_linux_browser_dirs_follow_xdg_config_home(lib, tmp_path, monkeypatch):
    config = tmp_path / "cfg"
    (config / "BraveSoftware" / "Brave-Browser").mkdir(parents=True)
    (config / "google-chrome").mkdir()
    monkeypatch.setenv("XDG_CONFIG_HOME", str(config))
    dirs = lib.browser_manifest_dirs(tmp_path, "linux", [])
    assert dirs == [config / "google-chrome" / "NativeMessagingHosts", config / "BraveSoftware" / "Brave-Browser" / "NativeMessagingHosts"]


def test_mac_browser_dirs_only_include_installed_browsers(lib, tmp_path):
    support = tmp_path / "Library" / "Application Support"
    (support / "BraveSoftware" / "Brave-Browser").mkdir(parents=True)
    dirs = lib.browser_manifest_dirs(tmp_path, "darwin", ["/extra/profile"])
    assert dirs == [support / "BraveSoftware" / "Brave-Browser" / "NativeMessagingHosts", Path("/extra/profile/NativeMessagingHosts")]


def test_browser_dirs_are_remembered_and_merged(lib, tmp_path):
    kept, gone = tmp_path / "kept", tmp_path / "gone"
    kept.mkdir()
    record = lib.HOST_DIR / "browser_dirs.json"
    lib.remember_dirs(record, [str(kept), str(gone)])
    saved = lib.remembered_dirs(record)
    assert saved == [str(kept)]
    assert lib.merge_dirs(saved, [str(kept), str(tmp_path / "new")]) == [str(kept), str(tmp_path / "new")]


def test_remembered_dirs_tolerates_missing_or_bad_record(lib, tmp_path):
    assert lib.remembered_dirs(tmp_path / "absent.json") == []
    (tmp_path / "bad.json").write_text("{not json")
    assert lib.remembered_dirs(tmp_path / "bad.json") == []
    (tmp_path / "dict.json").write_text('{"a": 1}')
    assert lib.remembered_dirs(tmp_path / "dict.json") == []


def test_migrate_data_dir_moves_the_old_folder_once(lib, tmp_path):
    old, new = tmp_path / ".yt-claude-summary", tmp_path / ".yt-summary"
    (old / "transcripts").mkdir(parents=True)
    (old / "transcripts" / "a.md").write_text("x")
    assert lib.migrate_data_dir(old, new) == f"Moved {old} to {new}."
    assert (new / "transcripts" / "a.md").read_text() == "x" and not old.exists()
    assert lib.migrate_data_dir(old, new) is None
    old.mkdir()
    assert lib.migrate_data_dir(old, new).startswith("Left ")
    assert old.exists()


def test_migrate_launch_agent_rewrites_only_a_job_that_names_the_old_folder(lib, tmp_path):
    old, new = Path("/Users/x/.yt-claude-summary"), Path("/Users/x/.yt-summary")
    plist = tmp_path / "job.plist"
    plist.write_text(f"<string>{old}/browser_setup.err</string>", encoding="utf-8")
    assert lib.migrate_launch_agent(plist, old, new) is True
    assert plist.read_text(encoding="utf-8") == f"<string>{new}/browser_setup.err</string>"
    assert lib.migrate_launch_agent(plist, old, new) is False
    assert lib.migrate_launch_agent(tmp_path / "missing.plist", old, new) is False


def test_install_host_files_writes_host_config_wrapper_and_manifest(lib):
    manifest_path = lib.install_host_files({"claude_path": "/c", "herdr_path": None, "python": sys.executable})
    host_dir = lib.HOST_DIR
    assert {p.name for p in host_dir.iterdir()} >= {"yt_claude_host.py", "host_lib.py", "config.json", manifest_path.name}
    manifest = json.loads(manifest_path.read_text())
    assert Path(manifest["path"]).exists()
    assert json.loads((host_dir / "config.json").read_text())["claude_path"] == "/c"


def test_register_windows_writes_hkcu_key_per_browser(lib, monkeypatch, tmp_path):
    written = {}

    class Key:
        def __init__(self, path):
            self.path = path

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    fake = types.SimpleNamespace(
        HKEY_CURRENT_USER="HKCU",
        REG_SZ=1,
        CreateKey=lambda root, path: Key(path),
        SetValueEx=lambda key, name, _r, _t, value: written.__setitem__(key.path, value),
    )
    monkeypatch.setitem(sys.modules, "winreg", fake)
    registered = lib.register_windows(tmp_path / "m.json")
    assert rf"Software\Google\Chrome\NativeMessagingHosts\{lib.HOST_NAME}" in written
    assert rf"Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\{lib.HOST_NAME}" in written
    assert set(written.values()) == {str(tmp_path / "m.json")}
    assert len(registered) == len(lib.WINDOWS_REGISTRY_ROOTS)


# ---- Codex trust for the data folder ----


def toml_basic(path: Path) -> str:
    """The path inside a TOML basic string, where a backslash is an escape: Windows paths need it doubled."""
    return str(path).replace("\\", "\\\\")


@pytest.mark.parametrize("folder", [PurePosixPath("/Users/x/.yt-summary"), PureWindowsPath(r"C:\Users\x\.yt-summary")])
def test_codex_trust_entry_is_valid_toml_for_both_path_styles(lib: types.ModuleType, tmp_path: Path, folder: Path) -> None:
    config = tmp_path / "config.toml"
    assert "now trusts" in lib.trust_codex_folder(config, folder)
    assert tomllib.loads(config.read_text()) == {"projects": {str(folder): {"trust_level": "trusted"}}}
    assert lib.trust_codex_folder(config, folder) is None
    assert lib.untrust_codex_folder(config, folder) is True


def test_codex_trust_is_appended_once_and_removed_on_uninstall(lib, tmp_path):
    config = tmp_path / "config.toml"
    config.write_text('model = "x"')
    folder = tmp_path / "data"
    assert "now trusts" in lib.trust_codex_folder(config, folder)
    assert lib.trust_codex_folder(config, folder) is None
    assert config.read_text() == f'model = "x"\n\n[projects."{toml_basic(folder)}"]\ntrust_level = "trusted"\n'
    assert lib.untrust_codex_folder(config, folder) is True
    assert 'projects' not in config.read_text() and lib.untrust_codex_folder(config, folder) is False


def test_codex_trust_respects_an_entry_the_owner_already_has(lib, tmp_path):
    config = tmp_path / "config.toml"
    folder = tmp_path / "data"
    config.write_text(f'[projects."{toml_basic(folder)}"]\ntrust_level = "untrusted"\n')
    assert lib.trust_codex_folder(config, folder) is None
    assert "untrusted" in config.read_text()
    config.write_text(f"[projects.'{folder}']\ntrust_level = \"trusted\"\n")
    assert lib.trust_codex_folder(config, folder) is None
