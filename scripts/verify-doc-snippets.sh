#!/usr/bin/env bash
# Purpose: compile and run the runnable code blocks in a documentation page.
#
# A snippet on a page is a promise that the code works. This gate keeps that
# promise: the language blocks in the verified documents are spliced verbatim
# into real harnesses (an app, a metric sink, the guards the block closes over)
# and executed, and a language block without a marker fails the gate so a new
# snippet cannot skip verification. See scripts/doc_snippets/verify.py.
#
#   bash scripts/verify-doc-snippets.sh              # verify every snippet
#   bash scripts/verify-doc-snippets.sh --self-test  # prove the gate fails closed
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

if [[ "${1:-}" == "--self-test" ]]; then
  # The self-test mutates a copy of the document, so the gate is proven to fail
  # closed without touching the checkout: the original defect (a hand-written
  # `nil` appended to a two-value return) and a removed marker must both fail.
  tmp_root="$(mktemp -d)"
  trap 'rm -rf "${tmp_root}"' EXIT
  mkdir -p "${tmp_root}/docs/features"
  cp docs/features/refusal-outcomes.md "${tmp_root}/docs/features/refusal-outcomes.md"

  if ! python3 ./scripts/doc_snippets/verify.py --document-root "${tmp_root}" --only go-record-refusal; then
    echo "doc-snippets self-test: FAIL (the unmutated copy must pass)" >&2
    exit 1
  fi

  python3 - "${tmp_root}" <<'PY'
import sys
from pathlib import Path

path = Path(sys.argv[1]) / "docs" / "features" / "refusal-outcomes.md"
text = path.read_text(encoding="utf-8")
original = 'return apptheory.JSON(409, map[string]string{"error": "stale_sequence"})'
mutated = 'return apptheory.JSON(409, map[string]string{"error": "stale_sequence"}), nil'
if original not in text:
    raise SystemExit("doc-snippets self-test: cannot find the return the defect lived on")
path.write_text(text.replace(original, mutated, 1), encoding="utf-8")
PY

  if python3 ./scripts/doc_snippets/verify.py --document-root "${tmp_root}" --only go-record-refusal >/dev/null 2>&1; then
    echo "doc-snippets self-test: FAIL (a two-value return with an extra nil must not pass)" >&2
    exit 1
  fi
  cp docs/features/refusal-outcomes.md "${tmp_root}/docs/features/refusal-outcomes.md"

  python3 - "${tmp_root}" <<'PY'
import re
import sys
from pathlib import Path

path = Path(sys.argv[1]) / "docs" / "features" / "refusal-outcomes.md"
text = path.read_text(encoding="utf-8")
stripped = re.sub(r"^<!--\s*docsnippet:[^>]*-->\n", "", text, count=1, flags=re.MULTILINE)
if stripped == text:
    raise SystemExit("doc-snippets self-test: cannot find a marker to remove")
path.write_text(stripped, encoding="utf-8")
PY

  if python3 ./scripts/doc_snippets/verify.py --document-root "${tmp_root}" >/dev/null 2>&1; then
    echo "doc-snippets self-test: FAIL (an unmarked language block must not pass)" >&2
    exit 1
  fi

  echo "doc-snippets self-test: PASS (a broken snippet and an unmarked block both fail)"
  exit 0
fi

exec python3 ./scripts/doc_snippets/verify.py "$@"
