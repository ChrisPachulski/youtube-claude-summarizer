"""Native messaging host entry point for the YouTube to Claude Summary extension.

Browsers start this through the wrapper install.py writes. `--self-test` prints what it
detects instead of serving. Functions live in host_lib.py, next to this file.
"""

import json
import logging
import sys

import host_lib as h

###############################################################################
# Run
###############################################################################

if len(sys.argv) > 1 and sys.argv[1] == "--self-test":
    print(json.dumps(h.public_detection(h.detect(h.load_config())), indent=1))
else:
    h.DATA_DIR.mkdir(parents=True, exist_ok=True)
    logging.basicConfig(filename=h.LOG_PATH, level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    h.set_binary_stdio()
    h.serve(sys.stdin.buffer, sys.stdout.buffer, h.load_config())
