"""Refusal-outcome metric vocabulary shared by the runtime and the EMF sink.

A refusal outcome is a structured "which operation refused, and why" record for
the failure mode where an operation is refused before doing any work: a producer
refused for writing outside its type prefix or into an unknown namespace, a
consumer refused for a stale sequence. The refusal is correct behavior -- it is
not an error and does not belong in the error envelope -- but a spike in it is an
incident, so it is recorded as one bounded metric.
"""

from __future__ import annotations

import re
from typing import Any

# REFUSAL_METRIC_NAME is the metric name recorded for one structured refusal
# outcome. It is the metric the CDK ``AppTheoryRefusalAlarm`` construct alarms on,
# through the same EMF sink that emits ``apptheory.request`` metrics.
REFUSAL_METRIC_NAME = "apptheory.refusal"

# REFUSAL_LABEL_UNSPECIFIED is the bounded label used when a refusal outcome
# omits a label.
REFUSAL_LABEL_UNSPECIFIED = "unspecified"

# REFUSAL_LABEL_INVALID is the bounded label used when a label cannot be a
# low-cardinality dimension.
REFUSAL_LABEL_INVALID = "invalid"

# REFUSAL_LABEL_MAX_LENGTH bounds a refusal label's length. Reason codes and
# operation names are declared constants in an application, so the bound is
# several times longer than any legitimate value.
REFUSAL_LABEL_MAX_LENGTH = 64

_REFUSAL_LABEL_ALLOWED = re.compile(r"^[a-z0-9_.:-]+$")


def bounded_refusal_label(value: Any) -> str:
    """Normalize one refusal label into a bounded dimension value.

    The alphabet check runs before the length check so the outcome is identical
    in every runtime: a label outside the ASCII alphabet is ``invalid``
    regardless of whether the runtime measures length in bytes, UTF-16 code
    units, or code points, and every ASCII label measures the same everywhere.
    """
    label = str(value or "").strip().lower()
    if not label:
        return REFUSAL_LABEL_UNSPECIFIED
    if not _REFUSAL_LABEL_ALLOWED.match(label):
        return REFUSAL_LABEL_INVALID
    if len(label) > REFUSAL_LABEL_MAX_LENGTH:
        return REFUSAL_LABEL_INVALID
    return label


def is_refusal_metric_name(name: Any) -> bool:
    """Return True when the metric name is the refusal metric."""
    return str(name or "").strip() == REFUSAL_METRIC_NAME
