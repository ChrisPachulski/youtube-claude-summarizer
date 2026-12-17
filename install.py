"""Register the native messaging host so the extension can reach Claude Code and Herdr.

Run once per machine, from a terminal where `claude` (and `herdr`, if used) work:

    python3 install.py              # macOS / Linux
    py install.py                   # Windows
    python3 install.py --uninstall  # remove it again

It copies the host into ~/.yt-summary/host (moving a ~/.yt-claude-summary
folder from an older install there first), records where claude, codex, agy,
gemini and herdr live, and registers the host with every Chromium browser it finds
(Chrome, Brave, Edge, Chromium, Vivaldi): manifest files on macOS and Linux,
HKCU registry keys on Windows. Python standard library only.
"""

import argparse

import install_lib as lib

###############################################################################
# Run
###############################################################################

PARSER = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
PARSER.add_argument("--uninstall", action="store_true", help="remove the host and its browser registrations")
PARSER.add_argument("--browser-dir", action="append", default=[], help="extra browser user-data folder to register in (macOS/Linux); remembered for later installs and --uninstall")
ARGS = PARSER.parse_args()
MIGRATED = lib.migrate_data_dir(lib.LEGACY_DATA_DIR, lib.DATA_DIR) if lib.DATA_DIR == lib.DEFAULT_DATA_DIR else None
if MIGRATED:
    print(MIGRATED)
SETUP_PLIST = lib.Path.home() / "Library" / "LaunchAgents" / f"{lib.SETUP_JOB}.plist"
if lib.IS_MAC and lib.migrate_launch_agent(SETUP_PLIST, lib.LEGACY_DATA_DIR, lib.DEFAULT_DATA_DIR):
    lib.reload_launch_agent(SETUP_PLIST, lib.SETUP_JOB)
    print(f"Pointed {SETUP_PLIST.name} at {lib.DEFAULT_DATA_DIR}.")
EXTRA_DIRS = lib.merge_dirs(lib.remembered_dirs(lib.BROWSER_DIRS_FILE), ARGS.browser_dir)

if ARGS.uninstall:
    REMOVED = lib.unregister(EXTRA_DIRS)
    if lib.untrust_codex_folder(lib.codex_config_path(), lib.DATA_DIR):
        REMOVED.append(f"Codex trust for {lib.DATA_DIR}")
    print("Removed:\n" + ("\n".join(f"  {r}" for r in REMOVED) or "  nothing registered"))
else:
    TOOLS = lib.find_tools()
    MANIFEST_PATH = lib.install_host_files(TOOLS)
    REGISTERED = lib.register_windows(MANIFEST_PATH) if lib.IS_WINDOWS else lib.register_posix(MANIFEST_PATH, EXTRA_DIRS)
    lib.remember_dirs(lib.BROWSER_DIRS_FILE, EXTRA_DIRS)
    UNTRUSTED = lib.untrust_codex_folder(lib.codex_config_path(), lib.DATA_DIR)  # what an older install added; nothing reads it now
    lib.report(TOOLS, REGISTERED)
    if UNTRUSTED:
        print(f"Removed the Codex trust entry for {lib.DATA_DIR} that an older install added.")
