"""Native messaging host entry point for the YouTube to Claude Summary extension.

Browsers start this through the wrapper install.py writes. `--self-test` prints what it
detects instead of serving. `--codex-app-run <file>` and
`--antigravity-open <id>` are the background halves of the Codex and Antigravity app routes,
started by the host itself. Functions live in host_lib.py, next to this file.
"""

import json
import logging
import os
import sys
from pathlib import Path

import host_lib as h

###############################################################################
# Run
###############################################################################

if len(sys.argv) > 1 and sys.argv[1] == "--self-test":
    print(json.dumps(h.public_detection(h.detect(h.load_config())), indent=1))
elif len(sys.argv) == 3 and sys.argv[1] == "--antigravity-open":
    logging.basicConfig(filename=h.LOG_PATH, level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    RESULT = h.open_antigravity_conversation(sys.argv[2], dict(os.environ))
    logging.getLogger("yt_claude_host").info("Antigravity conversation %s: %s", sys.argv[2], RESULT)
    sys.exit(0 if RESULT == "pressed" else 1)
elif len(sys.argv) == 3 and sys.argv[1] == "--codex-app-run":
    logging.basicConfig(filename=h.LOG_PATH, level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    sys.exit(h.run_codex_app(Path(sys.argv[2]), dict(os.environ)))
else:
    h.DATA_DIR.mkdir(parents=True, exist_ok=True)
    logging.basicConfig(filename=h.LOG_PATH, level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    h.set_binary_stdio()
    h.serve(sys.stdin.buffer, sys.stdout.buffer, h.load_config())
