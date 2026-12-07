#!/usr/bin/env python3
"""LOCAL-W3-X5 row: the example's test seam is gated ('seam-refusals').

The examples harness runs this script against the example app; a developer can
run it against any running instance:

    python3 scripts/seam-refusals.py --base-url https://mcp.localhost:8240 \
        --ca <run ca.pem> --admin-token <the run's MCP_EXAMPLE_ADMIN_TOKEN>
"""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from replay_lib import main_for

raise SystemExit(main_for("seam-refusals"))
