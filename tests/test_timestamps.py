from __future__ import annotations

import unittest
from datetime import datetime, timedelta, timezone

from crawler.timestamps import canonical_utc, canonicalize_utc_text, utc_seconds


class CanonicalTimestampTests(unittest.TestCase):
    def test_converts_offset_datetime_to_fixed_width_utc(self) -> None:
        self.assertEqual(
            canonical_utc(
                datetime(
                    2026,
                    8,
                    29,
                    9,
                    30,
                    45,
                    987654,
                    tzinfo=timezone(timedelta(hours=9)),
                )
            ),
            "2026-08-29T00:30:45Z",
        )

    def test_order_seconds_truncate_in_utc_even_before_the_epoch(self) -> None:
        kst = timezone(timedelta(hours=9))
        for local, expected in (
            (datetime(1970, 1, 1, 8, 59, 59, 999999, tzinfo=kst), -1),
            (datetime(1970, 1, 1, 9, 0, 0, 999999, tzinfo=kst), 0),
            (datetime(2026, 12, 18, 14, 59, 59, 999999, tzinfo=kst), 1797573599),
            (datetime(2026, 12, 18, 15, tzinfo=kst), 1797573600),
            (datetime.max.replace(tzinfo=timezone.utc), 253402300799),
        ):
            with self.subTest(local=local):
                self.assertEqual(utc_seconds(local), expected)
        with self.assertRaisesRegex(ValueError, "timezone-aware"):
            utc_seconds(datetime(1970, 1, 1))

    def test_canonicalizes_supported_iso_8601_text_forms(self) -> None:
        cases = {
            "2026-08-29T00:30:45Z": "2026-08-29T00:30:45Z",
            "2026-08-29T00:30:45+00:00": "2026-08-29T00:30:45Z",
            "2026-08-29T09:30:45+09:00": "2026-08-29T00:30:45Z",
            "2026-08-29 00:30:45+00:00": "2026-08-29T00:30:45Z",
        }
        for raw, expected in cases.items():
            with self.subTest(raw=raw):
                self.assertEqual(canonicalize_utc_text(raw), expected)

    def test_rejects_naive_or_invalid_timestamps(self) -> None:
        with self.assertRaisesRegex(ValueError, "timezone-aware"):
            canonical_utc(datetime(2026, 8, 29, 0, 30, 45))
        for value in ("", "2026-08-29T00:30:45", "not-a-time", None):
            with self.subTest(value=value):
                with self.assertRaises(ValueError):
                    canonicalize_utc_text(value)


if __name__ == "__main__":
    unittest.main()
