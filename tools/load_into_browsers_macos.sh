#!/bin/bash
# Load the extension into every installed Chromium browser on this Mac that does not
# have it yet, then confirm from the browser's own profile that it is installed and on.
#
#   tools/load_into_browsers_macos.sh            # from Terminal.app (needs Accessibility)
#
# Run it remotely with: open -a Terminal tools/load_into_browsers_macos.command
# Writes a log to ~/.yt-claude-summary/load_browsers.log.

REPO="$(cd "$(dirname "$0")/.." && pwd)"
EXT="$REPO/extension"
ID="iieedpeopdmggmgeobnfgdifnednfhaa"
LOG="$HOME/.yt-claude-summary/load_browsers.log"
SUPPORT="$HOME/Library/Application Support"
mkdir -p "$(dirname "$LOG")"

# app name | URL scheme | user-data folder
BROWSERS=(
  "Brave Browser|brave|BraveSoftware/Brave-Browser"
  "Google Chrome|chrome|Google/Chrome"
)

installed_state() {
  python3 - "$1" "$ID" <<'PY'
import json, sys
from pathlib import Path
base, ext_id = Path(sys.argv[1]), sys.argv[2]
try:
    profile = json.loads((base / "Local State").read_text())["profile"].get("last_used") or "Default"
    prefs = json.loads((base / profile / "Secure Preferences").read_text())
except (OSError, ValueError, KeyError):
    print("no-profile"); sys.exit()
entry = prefs.get("extensions", {}).get("settings", {}).get(ext_id)
print("missing" if not entry else ("on" if not entry.get("disable_reasons") else f"disabled{entry['disable_reasons']}"))
PY
}

echo "== $(date '+%Y-%m-%d %H:%M:%S') $(hostname -s)" >> "$LOG"

# UI scripting needs Accessibility for the app running this (Terminal). Only a person
# can grant it, so open that settings page with a one-line note, at most once a day.
if ! osascript -e 'tell application "System Events" to tell process "Finder" to get name of menu bar 1' >/dev/null 2>&1; then
  echo "no Accessibility permission for Terminal" >> "$LOG"
  NAG="$HOME/.yt-claude-summary/accessibility_asked"
  if [ ! -f "$NAG" ] || [ -n "$(find "$NAG" -mtime +0 2>/dev/null)" ]; then
    touch "$NAG"
    open "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
    osascript -e 'display dialog "YouTube to Claude Summary: turn on Terminal in this list. Setup then finishes by itself." buttons {"OK"} default button 1 with title "One switch to finish setup" giving up after 600' >/dev/null 2>&1 &
  fi
  echo "done" >> "$LOG"
  exit 0
fi
for row in "${BROWSERS[@]}"; do
  IFS='|' read -r app scheme data <<< "$row"
  [ -d "/Applications/$app.app" ] || { echo "$app: not installed" >> "$LOG"; continue; }
  state="$(installed_state "$SUPPORT/$data")"
  if [ "$state" = "on" ]; then echo "$app: already on" >> "$LOG"; continue; fi
  was_running=0; pgrep -xq "$app" && was_running=1
  # One osascript run per step: the tree a step reads is stale in the run that changed it.
  result=""
  for step in open devmode load; do
    out="$(osascript "$REPO/tools/load_unpacked_macos.applescript" "$app" "$scheme" "$EXT" "$step" 2>&1)"
    ok=$?
    result="$result $step: $out;"
    [ $ok -eq 0 ] || break
    sleep 2
  done
  for _ in $(seq 1 15); do
    state="$(installed_state "$SUPPORT/$data")"; [ "$state" = "on" ] && break; sleep 2
  done
  if [ "$was_running" = 0 ]; then
    osascript -e "tell application \"System Events\" to tell process \"$app\" to set frontmost to true" \
              -e 'tell application "System Events" to keystroke "q" using command down' >/dev/null 2>&1
  fi
  echo "$app: $result -> $state" >> "$LOG"
done
echo "done" >> "$LOG"
