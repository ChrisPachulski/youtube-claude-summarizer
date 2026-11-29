#!/bin/bash
# Background helper (launchd, every 2 minutes) that finishes loading the extension into
# Chrome and Brave on this Mac without anyone at the keyboard:
#   - waits while the screen is locked (keystrokes would land in the password field),
#   - opens tools/load_into_browsers_macos.command in Terminal at most every 10 minutes,
#     or once a day while Terminal lacks the Accessibility permission,
#   - removes itself once every installed browser has the extension on, or after 14 days.
#
#   tools/finish_browser_setup_macos.sh --install     # register the launchd job
#   tools/finish_browser_setup_macos.sh --uninstall   # remove it

REPO="$(cd "$(dirname "$0")/.." && pwd)"
LABEL="com.ytclaude.browser-setup"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
STATE="$HOME/.yt-claude-summary"
ID="iieedpeopdmggmgeobnfgdifnednfhaa"
SUPPORT="$HOME/Library/Application Support"
mkdir -p "$STATE"

uninstall() {
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null
  rm -f "$PLIST" "$STATE/setup_started" "$STATE/setup_last_try"
}

if [ "$1" = "--install" ]; then
  uninstall
  date +%s > "$STATE/setup_started"
  cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>/bin/bash</string><string>$REPO/tools/finish_browser_setup_macos.sh</string></array>
  <key>StartInterval</key><integer>120</integer>
  <key>RunAtLoad</key><true/>
  <key>StandardErrorPath</key><string>$STATE/browser_setup.err</string>
</dict></plist>
PLIST
  launchctl bootstrap "gui/$(id -u)" "$PLIST" && echo "installed $LABEL"
  exit 0
fi
if [ "$1" = "--uninstall" ]; then uninstall; echo "removed $LABEL"; exit 0; fi

all_on() {
  python3 - "$SUPPORT" "$ID" <<'PY'
import json, sys
from pathlib import Path
support, ext_id = Path(sys.argv[1]), sys.argv[2]
browsers = {"Brave Browser": "BraveSoftware/Brave-Browser", "Google Chrome": "Google/Chrome"}
for app, data in browsers.items():
    if not Path(f"/Applications/{app}.app").exists():
        continue
    try:
        base = support / data
        profile = json.loads((base / "Local State").read_text())["profile"].get("last_used") or "Default"
        entry = json.loads((base / profile / "Secure Preferences").read_text()).get("extensions", {}).get("settings", {}).get(ext_id)
    except (OSError, ValueError, KeyError):
        entry = None
    if not entry or entry.get("disable_reasons"):
        sys.exit(1)
PY
}

screen_locked() {
  ioreg -n Root -d1 -a | python3 -c 'import plistlib,sys; u=plistlib.loads(sys.stdin.buffer.read()).get("IOConsoleUsers",[]); sys.exit(0 if any(x.get("CGSSessionScreenIsLocked") for x in u) else 1)'
}

started=$(cat "$STATE/setup_started" 2>/dev/null || date +%s)
if all_on || [ $(( $(date +%s) - started )) -gt $((14 * 86400)) ]; then uninstall; exit 0; fi
screen_locked && exit 0
last=$(cat "$STATE/setup_last_try" 2>/dev/null || echo 0)
# A try that fails for want of Accessibility cannot succeed until a person turns the switch
# on, and every try leaves a Terminal window open: 53 piled up in nine hours on 2026-11-23.
# After that failure the next try waits a day.
wait_s=600
tail -3 "$STATE/load_browsers.log" 2>/dev/null | grep -q "no Accessibility permission" && wait_s=86400
[ $(( $(date +%s) - last )) -lt "$wait_s" ] && exit 0
date +%s > "$STATE/setup_last_try"
open -a Terminal "$REPO/tools/load_into_browsers_macos.command"
