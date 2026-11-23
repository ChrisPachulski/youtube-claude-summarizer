#!/bin/bash
# Double-click (or: open -a Terminal <this file>) so the loader runs with Terminal's Accessibility permission.
"$(dirname "$0")/load_into_browsers_macos.sh"
tail -6 "$HOME/.yt-claude-summary/load_browsers.log"
