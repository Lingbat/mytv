#!/usr/bin/env python3
"""Offline pure-function tests for live_policy.py (no network, no Chrome)."""

from __future__ import annotations

import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path

# Works as both ``python3 scripts/direct-pilot/live_policy_test.py`` and
# ``python3 -m unittest scripts/direct-pilot/live_policy_test.py`` from repo root.
sys.path.insert(0, str(Path(__file__).resolve().parent))

import live_policy as lp

ENTRY = "https://media.example/live.m3u8"
SYNTHETIC_JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzeW50aGV0aWMifQ.c2lnbmF0dXJl"
SYNTHETIC_SECRET = "synthetic-secret-value-1234567890"


def classify_part(query: str, *, path: str = "/live.m3u8", host: str = "media.example") -> dict:
    return lp.classify_url(f"https://{host}{path}?{query}")


def assert_no_raw_material(test: unittest.TestCase, result: object, needles: tuple[str, ...]) -> None:
    encoded = json.dumps(result, ensure_ascii=False)
    for needle in needles:
        test.assertNotIn(needle, encoded)


class QueryClassificationTests(unittest.TestCase):
    def test_queryless_is_none_and_only_default_allow(self):
        result = lp.evaluate_request(ENTRY, entry_url=ENTRY)
        self.assertEqual(result["category"], "none")
        self.assertEqual(result["origin_scope"], "same_origin")
        self.assertTrue(result["allowed"])
        self.assertEqual(result["decision"], "allow")
        self.assertEqual(result["reasons"], [])

    def test_empty_query_marker_is_unknown_and_denied(self):
        result = lp.evaluate_request(ENTRY + "?", entry_url=ENTRY)
        self.assertEqual(result["category"], "unknown")
        self.assertFalse(result["allowed"])
        self.assertEqual(result["decision"], "deny")
        self.assertIn("empty_query_marker", result["reasons"])

    def test_business_parameters_are_reviewable_and_not_allowed(self):
        result = lp.evaluate_request(
            "https://media.example/live.m3u8?channel=1&quality=hd",
            entry_url=ENTRY,
        )
        self.assertEqual(result["category"], "business_reviewable")
        self.assertFalse(result["allowed"])
        self.assertEqual(result["decision"], "review_required")
        self.assertIn("business_parameter", result["reasons"])

    def test_short_signature_and_expiry_are_reviewable_not_allowed(self):
        for query in (
            "sign=abc123&expires=9999999999",
            "hdnea=st=1~exp=9999999999~hmac=synthetic",
            "auth_key=1-0-0-synthetic",
            "ws_secret=synthetic&ws_time=9999999999",
            "tx_secret=synthetic&tx_time=9999999999",
            "expires=9999999999",
            "x-signature=synthetic",
        ):
            with self.subTest(query=query):
                result = lp.evaluate_request(f"https://media.example/live.m3u8?{query}", entry_url=ENTRY)
                self.assertEqual(result["category"], "short_signature")
                self.assertFalse(result["allowed"])
                self.assertEqual(result["decision"], "review_required")

    def test_credential_keys_and_values_deny(self):
        for query in (
            "token=abc",
            "access_token=abc",
            "auth=abc",
            "key=abc",
            "session=abc",
            "ticket=abc",
            "cookie=abc",
            "password=abc",
            "client_secret=abc",
            "uniqueparam=" + SYNTHETIC_JWT,
            "uniqueparam=" + "Bearer%20" + "abc",
            "uniqueparam=ghp_synthetic",
        ):
            with self.subTest(query=query):
                result = lp.evaluate_request(f"https://media.example/live.m3u8?{query}", entry_url=ENTRY)
                self.assertEqual(result["category"], "credential")
                self.assertFalse(result["allowed"])
                self.assertEqual(result["decision"], "deny")
                self.assertIn("credential", result["reasons"])

    def test_composition_precedence(self):
        credential = classify_part("channel=1&quality=hd&sign=abc&expires=9&foo=bar&token=abc")
        self.assertEqual(credential["category"], "credential")
        short_sig = classify_part("channel=1&sign=abc&foo=bar")
        self.assertEqual(short_sig["category"], "short_signature")
        unknown = classify_part("channel=1&foo=bar")
        self.assertEqual(unknown["category"], "unknown")
        business = classify_part("channel=1&quality=hd")
        self.assertEqual(business["category"], "business_reviewable")
        self.assertEqual(unknown["reasons"].count("unknown_parameter"), 1)

    def test_encoded_keys_and_parameter_delimiters(self):
        cases = {
            "%74oken=abc": "credential",
            "token%3Dabc": "credential",
            "a%26token%3Dabc": "credential",
            "%2574oken=abc": "credential",
            "%EF%BD%94oken=abc": "credential",  # fullwidth t + oken -> NFKC token
            "foo%3Dbar": "unknown",
        }
        for query, expected in cases.items():
            with self.subTest(query=query):
                result = classify_part(query)
                self.assertEqual(result["category"], expected)

    def test_semicolon_and_duplicate_parameter_names(self):
        semicolon = classify_part("channel=1;token=abc")
        self.assertEqual(semicolon["category"], "credential")
        duplicate = classify_part("channel=1&channel=2")
        self.assertEqual(duplicate["category"], "business_reviewable")
        self.assertIn("duplicate_parameter_names", duplicate["reasons"])
        empty_component = classify_part("channel=1&&quality=hd")
        self.assertEqual(empty_component["category"], "unknown")

    def test_double_encoded_path_query_and_excessive_encoding(self):
        single_hidden = lp.classify_url("https://media.example/live.m3u8%3Ftoken%3Dsecret")
        self.assertEqual(single_hidden["category"], "credential")
        self.assertIn("encoded_query_delimiter", single_hidden["reasons"])
        double_hidden = lp.classify_url("https://media.example/live.m3u8%253Ftoken%253Dsecret")
        self.assertEqual(double_hidden["category"], "credential")
        self.assertIn("encoded_query_delimiter", double_hidden["reasons"])
        nested_value = classify_part(
            "next=https%253A%252F%252Fb.example%252Flive%253Ftoken%253Dsecret"
        )
        self.assertEqual(nested_value["category"], "credential")
        self.assertIn("nested_query_encoded", nested_value["reasons"])
        excessive = lp.classify_url(
            "https://media.example/live.m3u8%252525253Ftoken%252525253Dsecret"
        )
        self.assertEqual(excessive["category"], "unknown")
        self.assertIn("excessive_encoding", excessive["reasons"])
        evaluated = lp.evaluate_request(
            "https://media.example/live.m3u8%252525253Ftoken%252525253Dsecret",
            entry_url=ENTRY,
        )
        self.assertFalse(evaluated["allowed"])
        self.assertEqual(evaluated["decision"], "deny")

    def test_malformed_and_ambiguous_parameters(self):
        malformed = classify_part("%ZZtoken=abc")
        self.assertEqual(malformed["category"], "unknown")
        self.assertIn("malformed_percent_encoding", malformed["reasons"])
        empty_name = classify_part("=abc")
        self.assertEqual(empty_name["category"], "unknown")
        whitespace_key = classify_part("to%20ken=abc")
        self.assertEqual(whitespace_key["category"], "unknown")
        ambiguous = classify_part("st=1234567890")
        self.assertEqual(ambiguous["category"], "unknown")
        signed = classify_part("st=1234567890&sign=abc")
        self.assertEqual(signed["category"], "short_signature")

    def test_redirect_parameter_is_unknown_even_when_value_has_no_query(self):
        result = classify_part("next=https%3A%2F%2Fb.example%2Flive")
        self.assertEqual(result["category"], "unknown")
        self.assertIn("redirect_parameter", result["reasons"])
        nested = classify_part("next=https%3A%2F%2Fb.example%2Flive%3Ftoken%3Dabc")
        self.assertEqual(nested["category"], "credential")
        self.assertIn("redirect_parameter", nested["reasons"])

    def test_output_never_contains_raw_url_host_or_parameter_material(self):
        url = (
            "https://private-host.example/live.m3u8?uniqueparamname="
            + SYNTHETIC_SECRET
            + "&token="
            + SYNTHETIC_SECRET
        )
        result = lp.evaluate_request(url, entry_url=ENTRY)
        assert_no_raw_material(
            self,
            result,
            (
                "private-host.example",
                "uniqueparamname",
                SYNTHETIC_SECRET,
                SYNTHETIC_JWT,
                "https://",
            ),
        )

    def test_classification_is_deterministic_and_json_serializable(self):
        first = classify_part("sign=abc&expires=9")
        second = classify_part("sign=abc&expires=9")
        self.assertEqual(first, second)
        self.assertEqual(json.loads(json.dumps(first)), first)


class OriginAdmissionTests(unittest.TestCase):
    def test_exact_origin_normalization_default_port_and_case(self):
        self.assertEqual(
            lp.normalize_origin("https://MEDIA.EXAMPLE:443/a/b?x=1#f"),
            "https://media.example",
        )
        result = lp.evaluate_request(
            "https://media.example:443/seg/1.ts",
            entry_url="https://MEDIA.EXAMPLE/live.m3u8",
        )
        self.assertTrue(result["allowed"])
        self.assertEqual(result["origin_scope"], "same_origin")

    def test_cross_origin_default_denied_including_subdomain_and_suffix_tricks(self):
        for target in (
            "https://cdn.example/live.m3u8",
            "https://sub.media.example/live.m3u8",
            "https://media.example.evil.example/live.m3u8",
            "https://evil-media.example/live.m3u8",
            "https://media.example:8443/live.m3u8",
            "http://media.example/live.m3u8",
        ):
            with self.subTest(target=target):
                result = lp.evaluate_request(target, entry_url=ENTRY)
                self.assertFalse(result["allowed"])
                self.assertEqual(result["decision"], "deny")
                self.assertIn(result["origin_scope"], ("cross_origin_unlisted", "unknown"))

    def test_listed_cross_origin_is_review_required_not_allowed(self):
        result = lp.evaluate_request(
            "https://cdn.example/live.m3u8",
            entry_url=ENTRY,
            allowed_origins=("https://cdn.example",),
        )
        self.assertFalse(result["allowed"])
        self.assertEqual(result["decision"], "review_required")
        self.assertEqual(result["origin_scope"], "cross_origin_allowlisted")
        self.assertIn("cross_origin_requires_review", result["reasons"])

    def test_exact_allowlist_matching_rejects_wildcard_path_query_and_http(self):
        for allow in (
            "https://*.example",
            "https://cdn.example/path",
            "https://cdn.example?x=1",
            "https://cdn.example#frag",
            "http://cdn.example",
            "https://user:pass@cdn.example",
        ):
            with self.subTest(allow=allow):
                result = lp.evaluate_request(
                    "https://cdn.example/live.m3u8",
                    entry_url=ENTRY,
                    allowed_origins=(allow,),
                )
                self.assertFalse(result["allowed"])
                self.assertEqual(result["origin_scope"], "cross_origin_unlisted")
                self.assertEqual(result["decision"], "deny")

    def test_https_and_target_hygiene_deny(self):
        for target in (
            "http://media.example/live.m3u8",
            "https://user:pass@media.example/live.m3u8",
            "https://media.example/live.m3u8#frag",
            "https://media.example/live.m3u8%23frag",
            "https://media.example\\live.m3u8",
            " https://media.example/live.m3u8",
            "https://media.example./live.m3u8",
            "https://localhost/live.m3u8",
            "https://service.local/live.m3u8",
            "https://127.0.0.1/live.m3u8",
            "https://198.18.0.2/live.m3u8",
            "https://media_example/live.m3u8",
        ):
            with self.subTest(target=target):
                result = lp.evaluate_request(target, entry_url=ENTRY)
                self.assertFalse(result["allowed"])
                self.assertEqual(result["decision"], "deny")

    def test_entry_origin_required_for_default_allow(self):
        result = lp.evaluate_request(ENTRY)
        self.assertFalse(result["allowed"])
        self.assertEqual(result["decision"], "deny")
        self.assertIn("entry_origin_required", result["reasons"])

    def test_same_origin_nonstandard_port_remains_allowed_only_when_identical(self):
        entry = "https://media.example:8443/live.m3u8"
        same = lp.evaluate_request("https://media.example:8443/seg.ts", entry_url=entry)
        self.assertTrue(same["allowed"])
        other = lp.evaluate_request("https://media.example:9443/seg.ts", entry_url=entry)
        self.assertFalse(other["allowed"])
        self.assertEqual(other["decision"], "deny")


class RedirectTests(unittest.TestCase):
    def test_every_redirect_is_denied_even_same_origin_queryless(self):
        result = lp.evaluate_redirect(
            ENTRY,
            "/live2.m3u8",
            entry_url=ENTRY,
        )
        self.assertFalse(result["allowed"])
        self.assertEqual(result["decision"], "deny")
        self.assertEqual(result["origin_relation"], "same_origin")
        self.assertEqual(result["category"], "none")
        self.assertEqual(result["future_review_bucket"], "same_origin_queryless_review")
        self.assertIn("redirect_blocked_by_existing_policy", result["reasons"])

    def test_cross_origin_redirect_unlisted_and_allowlisted_both_denied(self):
        unlisted = lp.evaluate_redirect(
            ENTRY,
            "https://cdn.example/live.m3u8",
            entry_url=ENTRY,
        )
        self.assertFalse(unlisted["allowed"])
        self.assertEqual(unlisted["origin_scope"], "cross_origin_unlisted")
        self.assertEqual(unlisted["future_review_bucket"], "cross_origin_unlisted")
        listed = lp.evaluate_redirect(
            ENTRY,
            "//cdn.example/live.m3u8",
            entry_url=ENTRY,
            allowed_origins=("https://cdn.example",),
        )
        self.assertFalse(listed["allowed"])
        self.assertEqual(listed["origin_scope"], "cross_origin_allowlisted")
        self.assertEqual(listed["future_review_bucket"], "cross_origin_allowlisted_review")
        self.assertIn("redirect_cross_origin_allowlisted", listed["reasons"])

    def test_redirect_with_encoded_double_query_and_signature_is_denied(self):
        for location in (
            "?token=" + SYNTHETIC_SECRET,
            "/next%253Ftoken%253D" + SYNTHETIC_SECRET,
            "https://cdn.example/live.m3u8?sign=abc&expires=9999999999",
        ):
            with self.subTest(location=location):
                result = lp.evaluate_redirect(ENTRY, location, entry_url=ENTRY)
                self.assertFalse(result["allowed"])
                self.assertEqual(result["decision"], "deny")
                self.assertIn(result["category"], ("credential", "short_signature"))
                assert_no_raw_material(self, result, (SYNTHETIC_SECRET, "cdn.example"))

    def test_redirect_downgrade_invalid_and_userinfo_denied(self):
        downgrade = lp.evaluate_redirect(ENTRY, "http://media.example/live.m3u8", entry_url=ENTRY)
        self.assertFalse(downgrade["allowed"])
        self.assertEqual(downgrade["origin_relation"], "scheme_downgrade")
        self.assertEqual(downgrade["future_review_bucket"], "invalid_or_downgrade")
        for location in (
            "",
            " \t/live2.m3u8",
            "\\\\evil.example/live",
            "https://user:pass@media.example/live.m3u8",
            "https://media.example/live.m3u8#frag",
        ):
            with self.subTest(location=location):
                result = lp.evaluate_redirect(ENTRY, location, entry_url=ENTRY)
                self.assertFalse(result["allowed"])
                self.assertEqual(result["decision"], "deny")

    def test_redirect_chain_classifies_hops_and_detects_loop_and_limit(self):
        chain = lp.evaluate_redirect_chain(
            ENTRY,
            ["/live2.m3u8", "//cdn.example/live3.m3u8", "https://cdn.example/live4.m3u8?token=abc"],
            entry_url=ENTRY,
            allowed_origins=("https://cdn.example",),
        )
        self.assertFalse(chain["allowed"])
        self.assertEqual(chain["decision"], "deny")
        self.assertEqual(chain["hop_count"], 3)
        self.assertEqual(chain["category"], "credential")
        self.assertEqual(chain["steps"][1]["origin_scope"], "cross_origin_allowlisted")
        self.assertTrue(all(step["allowed"] is False for step in chain["steps"]))

        loop = lp.evaluate_redirect_chain(ENTRY, ["/a", "/live.m3u8"], entry_url=ENTRY)
        self.assertFalse(loop["allowed"])
        self.assertEqual(loop["terminal"], "loop")
        self.assertIn("redirect_loop", loop["reasons"])

        limited = lp.evaluate_redirect_chain(
            ENTRY,
            ["/a", "/b", "/c"],
            entry_url=ENTRY,
            max_hops=2,
        )
        self.assertFalse(limited["allowed"])
        self.assertEqual(limited["hop_count"], 2)
        self.assertIn("redirect_hop_limit_exceeded", limited["reasons"])


class SummaryTests(unittest.TestCase):
    SYNTHETIC_M3U = "\n".join(
        [
            "#EXTM3U",
            "# Synthetic station title must never leak",
            "#EXTINF:-1,Secret Synthetic Channel",
            "https://media.example/unique-path-987/live.m3u8",
            "#EXTINF:-1,Business Channel",
            "https://media.example/live.m3u8?channel=1&quality=hd",
            "#EXTINF:-1,Signed Channel",
            "https://media.example/live.m3u8?sign=abc&expires=9999999999",
            "#EXTINF:-1,Credential Channel",
            "https://media.example/live.m3u8?token=" + SYNTHETIC_SECRET,
            "#EXTINF:-1,Encoded Channel",
            "https://media.example/live.m3u8%253Ftoken%253D" + SYNTHETIC_SECRET,
            "#EXTINF:-1,Unknown Channel",
            "https://media.example/live.m3u8?uniqueparamname=value",
            "#EXTINF:-1,Empty Query",
            "https://media.example/live.m3u8?",
            "#EXTINF:-1,HTTP Channel",
            "http://media.example/plain.m3u8",
        ]
    )

    def test_synthetic_summary_counts_and_desensitization(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "synthetic.m3u"
            path.write_text(self.SYNTHETIC_M3U, encoding="utf-8")
            summary = lp.summarize_live_source(path)
            self.assertEqual(summary["entries"], 8)
            self.assertEqual(summary["url_lines"], 8)
            self.assertEqual(sum(summary["categories"].values()), 8)
            self.assertEqual(sum(summary["schemes"].values()), 8)
            self.assertEqual(summary["categories"]["none"], 2)
            self.assertEqual(summary["categories"]["business_reviewable"], 1)
            self.assertEqual(summary["categories"]["short_signature"], 1)
            self.assertEqual(summary["categories"]["credential"], 2)
            self.assertEqual(summary["categories"]["unknown"], 2)
            # source_inventory's raw clean_https_no_query screen counts the
            # encoded-path query line too because it only checks a raw "?".
            # live_policy rejects that encoded delimiter, so the two scopes are
            # reported separately instead of being conflated.
            self.assertEqual(summary["source_inventory_clean_shape_candidates"], 2)
            self.assertEqual(summary["existing_policy_request_candidates"], 1)
            self.assertEqual(
                summary["existing_policy_minus_source_inventory"],
                {
                    "ip_literal": 0,
                    "nonstandard_port": 0,
                    "ip_literal_and_nonstandard_port": 0,
                    "other": 0,
                },
            )
            self.assertEqual(summary["source_inventory_not_existing_policy"], 1)
            self.assertEqual(summary["limits"]["network_requests"], 0)
            self.assertEqual(summary["authorization"], "classification_only_not_authorization")
            assert_no_raw_material(
                self,
                summary,
                (
                    "media.example",
                    "unique-path-987",
                    SYNTHETIC_SECRET,
                    "uniqueparamname",
                    "Synthetic",
                    "Secret",
                    "token=",
                    "sign=",
                    "https://",
                    "http://",
                ),
            )

    def test_source_inventory_clean_shape_vs_existing_policy_delta(self):
        m3u = "\n".join(
            [
                "#EXTM3U",
                "https://media.example/standard.m3u8",
                "https://media.example:8443/nonstandard.m3u8",
                "https://93.184.216.34/public-ip.m3u8",
                "https://93.184.216.34:8443/public-ip-and-port.m3u8",
                "https://127.0.0.1/private.m3u8",
                "http://media.example/http.m3u8",
                "https://media.example/query.m3u8?channel=1",
            ]
        )
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "delta.m3u"
            path.write_text(m3u, encoding="utf-8")
            summary = lp.summarize_live_source(path)
            self.assertEqual(summary["source_inventory_clean_shape_candidates"], 1)
            self.assertEqual(summary["existing_policy_request_candidates"], 4)
            self.assertEqual(
                summary["existing_policy_minus_source_inventory"],
                {
                    "ip_literal": 1,
                    "nonstandard_port": 1,
                    "ip_literal_and_nonstandard_port": 1,
                    "other": 0,
                },
            )
            self.assertEqual(summary["source_inventory_not_existing_policy"], 0)
            self.assertEqual(
                summary["existing_policy_request_candidates"]
                - summary["source_inventory_clean_shape_candidates"],
                sum(summary["existing_policy_minus_source_inventory"].values()),
            )

    def test_existing_live_table_summary_is_aggregate_only(self):
        source = lp.DEFAULT_SOURCE
        if not source.is_file():
            self.skipTest("existing live source table not present")
        summary = lp.summarize_live_source(source)
        self.assertEqual(summary["mode"], "offline_desensitized_summary")
        self.assertEqual(sum(summary["categories"].values()), summary["url_lines"])
        self.assertEqual(sum(summary["schemes"].values()), summary["url_lines"])
        self.assertEqual(summary["source_inventory_clean_shape_candidates"], 149)
        self.assertEqual(summary["existing_policy_request_candidates"], 151)
        self.assertEqual(summary["source_inventory_not_existing_policy"], 0)
        self.assertEqual(
            summary["existing_policy_minus_source_inventory"],
            {
                "ip_literal": 0,
                "nonstandard_port": 2,
                "ip_literal_and_nonstandard_port": 0,
                "other": 0,
            },
        )
        self.assertEqual(
            summary["existing_policy_request_candidates"]
            - summary["source_inventory_clean_shape_candidates"],
            sum(summary["existing_policy_minus_source_inventory"].values()),
        )
        self.assertEqual(summary["limits"]["raw_values_emitted"], 0)
        encoded = json.dumps(summary, ensure_ascii=False)
        for forbidden in ("http://", "https://", "?", "=", "token=", "sign="):
            self.assertNotIn(forbidden, encoded)

    def test_cli_emits_only_json_summary(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "synthetic.m3u"
            path.write_text(self.SYNTHETIC_M3U, encoding="utf-8")
            buffer = io.StringIO()
            with contextlib.redirect_stdout(buffer):
                code = lp.main(["--source", str(path)])
            self.assertEqual(code, 0)
            parsed = json.loads(buffer.getvalue())
            self.assertEqual(parsed["url_lines"], 8)
            assert_no_raw_material(
                self,
                parsed,
                ("media.example", SYNTHETIC_SECRET, "uniqueparamname", "Secret Synthetic"),
            )


if __name__ == "__main__":
    unittest.main()
