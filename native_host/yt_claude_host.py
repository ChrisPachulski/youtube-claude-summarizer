"""Native messaging host entry point for the YouTube to Claude Summary extension.

Browsers start this through the wrapper install.py writes. `--self-test` prints what it
detects instead of serving. `--codex-app-run <file>` is the
background half of the Codex app route, started by the host itself. Functions live in host_lib.py, next to this file.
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
elif len(sys.argv) == 3 and sys.argv[1] == "--codex-app-run":
    logging.basicConfig(filename=h.LOG_PATH, level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    sys.exit(h.run_codex_app(Path(sys.argv[2]), dict(os.environ)))
else:
    h.DATA_DIR.mkdir(parents=True, exist_ok=True)
    logging.basicConfig(filename=h.LOG_PATH, level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    h.set_binary_stdio()
    h.serve(sys.stdin.buffer, sys.stdout.buffer, h.load_config())
