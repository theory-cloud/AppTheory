# The half-fix: the seam is mounted conditionally, but anyone who can reach the
# port may write to it.
import os

from apptheory import create_app

app = create_app()
seams_enabled = os.environ.get("EXAMPLE_TEST_SEAMS") == "1"

if seams_enabled:
    app.post("/_state/revoke-family", revoke_family)
