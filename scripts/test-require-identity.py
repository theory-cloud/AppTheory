#!/usr/bin/env python3
"""Controls for dependency identity across every Go `require` form.

The pre-fix collector was one regular expression matching a single-line
require. These controls show, form by form, that a requirement written any
other way is still seen — and that a second, mismatched AppTheory module is
refused rather than silently ignored.
"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import require_identity  # noqa: E402

PREFIX = require_identity.APPTHEORY_PREFIX

SINGLE_LINE = f"""module example.com/scaffold

go 1.24

require {PREFIX}/v7 v7.4.2
require github.com/aws/aws-cdk-go/awscdk/v2 v2.150.0
"""

SPREAD = f"""module example.com/scaffold

go 1.24

require (
	{PREFIX}/v7 v7.4.2
	github.com/aws/aws-cdk-go/awscdk/v2 v2.150.0
	github.com/aws/jsii-runtime-go v1.100.0 // indirect
)
"""

SPREAD_WITH_OPENING_COMMENT = f"""module example.com/scaffold

go 1.24

require ( // the direct set
	{PREFIX}/v7 v7.4.2
	github.com/aws/jsii-runtime-go v1.100.0 // indirect
)
"""

ALIGNED = f"""module example.com/scaffold

go 1.24

require (
	{PREFIX}/v7                v7.4.2
	github.com/aws/jsii-runtime-go  v1.100.0 // indirect
	github.com/aws/aws-cdk-go/awscdk/v2 v2.150.0
)
"""

SPREAD_SECOND_IDENTITY = f"""module example.com/scaffold

go 1.24

require (
	{PREFIX}/v7 v7.4.2
	{PREFIX}/v6 v6.9.9 // indirect
)
"""

WRONG_MAJOR = f"""module example.com/scaffold

go 1.24

require (
	{PREFIX} v7.4.2
)
"""


class RequireFormCoverageTests(unittest.TestCase):
    def test_control_every_accepted_form_is_parsed(self) -> None:
        for label, text in (
            ("single line", SINGLE_LINE),
            ("spread block", SPREAD),
            ("block opening comment", SPREAD_WITH_OPENING_COMMENT),
            ("aligned block", ALIGNED),
        ):
            with self.subTest(form=label):
                requirements = require_identity.parse_requirements(text)
                modules = [item.module for item in requirements]
                self.assertIn(f"{PREFIX}/v7", modules)
                self.assertEqual(require_identity.identity_errors(text), [])

    def test_repro_the_single_line_collector_missed_every_spread_form(self) -> None:
        """The pre-fix predicate, reproduced: it sees only a single-line require."""
        legacy = __import__("re").compile(
            rf"^require ({PREFIX}(?:/v[2-9][0-9]*)?) (v[0-9]+\.[^\s]+)$", __import__("re").MULTILINE
        )
        self.assertIsNotNone(legacy.search(SINGLE_LINE))
        for label, text in (
            ("spread block", SPREAD),
            ("block opening comment", SPREAD_WITH_OPENING_COMMENT),
            ("aligned block", ALIGNED),
            ("mismatched second identity", SPREAD_SECOND_IDENTITY),
        ):
            with self.subTest(form=label):
                self.assertIsNone(legacy.search(text), "the legacy collector saw a spread form")
                # The new collector sees it, which is the whole point.
                self.assertTrue(require_identity.apptheory_requirements(
                    require_identity.parse_requirements(text)
                ))

    def test_repro_a_spread_second_identity_is_refused(self) -> None:
        errors = require_identity.identity_errors(SPREAD_SECOND_IDENTITY)
        self.assertTrue(errors)
        self.assertIn("more than one AppTheory module identity", " ".join(errors))

    def test_repro_a_module_path_that_disagrees_with_its_major_is_refused(self) -> None:
        errors = require_identity.identity_errors(WRONG_MAJOR)
        self.assertTrue(any("does not match version major 7" in error for error in errors))

    def test_repro_indirect_entries_are_still_identity_checked(self) -> None:
        text = f"""module example.com/scaffold

go 1.24

require (
	{PREFIX}/v7 v7.4.2
	{PREFIX} v1.2.3 // indirect
)
"""
        errors = require_identity.identity_errors(text)
        self.assertTrue(errors, "an indirect second identity must still be refused")

    def test_repro_an_unreadable_require_line_is_refused_not_skipped(self) -> None:
        text = """module example.com/scaffold

go 1.24

require (
	not a valid directive
)
"""
        with self.assertRaises(require_identity.RequireParseError):
            require_identity.parse_requirements(text)
        self.assertTrue(require_identity.identity_errors(text))

    def test_repro_an_unclosed_require_block_is_refused(self) -> None:
        text = f"""module example.com/scaffold

go 1.24

require (
	{PREFIX}/v7 v7.4.2
"""
        with self.assertRaises(require_identity.RequireParseError):
            require_identity.parse_requirements(text)

    def test_repro_a_require_with_no_apptheory_module_is_refused(self) -> None:
        text = """module example.com/scaffold

go 1.24

require github.com/aws/jsii-runtime-go v1.100.0
"""
        errors = require_identity.identity_errors(text)
        self.assertEqual(errors, ["the go.mod requires no AppTheory module at all"])

    def test_control_the_expected_identity_is_the_pinned_module(self) -> None:
        self.assertEqual(require_identity.expected_module(SPREAD), f"{PREFIX}/v7")

    def test_repro_two_identities_have_no_single_expected_module(self) -> None:
        with self.assertRaises(require_identity.RequireParseError):
            require_identity.expected_module(SPREAD_SECOND_IDENTITY)


class ImportIdentityTests(unittest.TestCase):
    def setUp(self) -> None:
        import tempfile

        self._dir = tempfile.TemporaryDirectory()
        self.addCleanup(self._dir.cleanup)
        self.root = Path(self._dir.name)

    def test_repro_an_import_of_another_identity_is_refused(self) -> None:
        source = self.root / "main.go"
        source.write_text(
            f'package main\n\nimport (\n\t"{PREFIX}/v7/runtime"\n\t"{PREFIX}/v6/runtime"\n)\n',
            encoding="utf-8",
        )
        errors = require_identity.import_errors([source], f"{PREFIX}/v7")
        self.assertTrue(any(f"{PREFIX}/v6" in error for error in errors))

    def test_control_the_pinned_import_is_accepted(self) -> None:
        source = self.root / "main.go"
        source.write_text(
            f'package main\n\nimport "{PREFIX}/v7/runtime"\n', encoding="utf-8"
        )
        self.assertEqual(require_identity.import_errors([source], f"{PREFIX}/v7"), [])


if __name__ == "__main__":
    unittest.main(verbosity=2)
