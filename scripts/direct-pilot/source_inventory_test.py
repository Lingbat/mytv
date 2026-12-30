#!/usr/bin/env python3
"""Tests for the offline, desensitized source inventory."""

from __future__ import annotations

import ast
import contextlib
import importlib.util
import io
import json
import re
import sys
import tempfile
import unittest
from pathlib import Path
from types import ModuleType

sys.dont_write_bytecode = True


def _load_source_inventory() -> ModuleType:
    module_path = Path(__file__).resolve().with_name("source_inventory.py")
    spec = importlib.util.spec_from_file_location("source_inventory", module_path)
    if spec is None or spec.loader is None:
        raise ImportError(f"unable to load {module_path.name}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


inventory = _load_source_inventory()


class SourceInventoryTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.inventory = inventory.build_inventory(inventory.REPO_ROOT)
        cls.markdown = inventory.render_markdown(cls.inventory)
        cls.json_text = inventory._json_text(cls.inventory)

    def test_actual_totals_and_reconciliation(self) -> None:
        data = self.inventory
        self.assertEqual(data["schema"], "mytv.source-inventory.v1")
        self.assertTrue(data["method"]["offline_only"])
        self.assertFalse(data["method"]["network_access"])
        self.assertTrue(data["method"]["desensitized_output"])
        self.assertFalse(data["method"]["raw_values_emitted"])
        self.assertTrue(data["reconciliation"]["ok"])
        self.assertEqual(len(data["inputs"]), 5)
        self.assertEqual(len(data["reconciliation"]["checks"]), 22)
        self.assertTrue(all(check["ok"] for check in data["reconciliation"]["checks"]))

        live = data["channels"]["live"]
        self.assertEqual(live["physical_lines"], 1011)
        self.assertEqual(live["nonempty_lines"], 1011)
        self.assertEqual(live["blank_lines"], 0)
        self.assertEqual(live["entries"], 431)
        self.assertEqual(live["url_lines"], 578)
        self.assertEqual(live["group_count"], 22)
        self.assertEqual(
            [group["group"] for group in live["groups"]],
            [f"live-group-{index:02d}" for index in range(1, 23)],
        )
        self.assertEqual(live["entry_line_histogram"], {"1": 344, "2": 27, "3": 60})
        self.assertEqual(live["entries_with_clean_shape_candidate"], 143)
        self.assertEqual(live["unique_tvg_names"], 417)
        self.assertEqual(live["duplicate_tvg_name_groups"], 14)
        self.assertEqual(live["duplicate_tvg_name_extra_rows"], 14)
        self.assertEqual(live["metadata"]["header_non_https_epg_urls"], 1)
        self.assertEqual(live["metadata"]["logo_urls_total"], 431)
        self.assertEqual(live["metadata"]["logo_urls_unique"], 377)
        self.assertEqual(live["metadata"]["logo_schemes"], {"https": 431})
        self.assertEqual(live["metadata"]["extvlcopt_directives"], 0)
        self.assertEqual(live["metadata"]["kodiprop_directives"], 0)
        self.assertEqual(live["metadata"]["header_requirement_directive_lines"], 0)

        live_stats = live["url_stats"]
        self.assertEqual(live_stats["unique_exact"], 578)
        self.assertEqual(live_stats["duplicate_exact_occurrences"], 0)
        self.assertEqual(live_stats["unique_request_targets"], 570)
        self.assertEqual(live_stats["duplicate_request_target_occurrences"], 8)
        self.assertEqual(live_stats["unique_host_path_families"], 495)
        self.assertEqual(live_stats["schemes"], {"http": 411, "https": 167})
        self.assertEqual(
            live_stats["suffix_hints"],
            {
                "flv_suffix": 6,
                "hls_suffix": 477,
                "no_suffix": 85,
                "php_suffix": 5,
                "ts_suffix": 5,
            },
        )
        self.assertEqual(
            live_stats["flags"],
            {
                "credential_like_query": 71,
                "empty_query_marker": 5,
                "fragment_marker": 3,
                "ip_literal": 215,
                "non_https": 411,
                "nonempty_query": 197,
                "nonstandard_port": 162,
                "private_or_loopback_ip": 0,
                "query_marker": 202,
                "userinfo": 0,
            },
        )
        self.assertEqual(
            live_stats["screen_partition"],
            {
                "clean_https_no_query": 149,
                "credential_like_query": 4,
                "non_https": 411,
                "nonstandard_port": 3,
                "query_other": 11,
            },
        )
        self.assertEqual(live_stats["clean_shape_candidates"], 149)
        self.assertEqual(
            live_stats["clean_shape_candidate_suffix_hints"],
            {"hls_suffix": 82, "no_suffix": 67},
        )
        self.assertEqual(live_stats["query_review_candidates"], 11)
        self.assertEqual(sum(group["entries"] for group in live["groups"]), 431)
        self.assertEqual(sum(group["raw_lines"] for group in live["groups"]), 578)
        self.assertEqual(
            sum(group["clean_shape_candidates"] for group in live["groups"]),
            149,
        )

        self.assertTrue(data["generated_ts"]["matches_m3u"])
        self.assertEqual(data["generated_ts"]["decoded_chars"], 82524)

        vod = data["channels"]["vod"]
        self.assertEqual(vod["entries"], 6)
        self.assertEqual(vod["declared_lines"], 6)
        self.assertEqual(vod["declared_media_lines"], 0)
        self.assertEqual(vod["url_stats"]["schemes"], {"https": 6})
        self.assertEqual(vod["url_stats"]["clean_shape_candidates"], 6)
        self.assertTrue(vod["provider_sources_same_set"])
        self.assertEqual(vod["sources_list_unique"], 6)
        self.assertEqual(
            vod["media_hints"],
            {
                "empty": 1,
                "host_only_without_scheme": 5,
                "non_empty": 5,
                "total_fields": 6,
                "unique_non_empty": 5,
                "with_explicit_scheme": 0,
            },
        )
        self.assertEqual(
            vod["genres"],
            {
                "groups_per_provider": {"5": 6},
                "nonzero_identifiers": 130,
                "total_groups": 30,
                "total_slots": 133,
                "unique_nonzero_identifiers": 43,
                "zero_placeholders": 3,
            },
        )

        radio = data["channels"]["radio"]
        self.assertEqual(radio["entries"], 21)
        self.assertEqual(radio["url_lines"], 21)
        self.assertEqual(radio["unique_source_item_ids"], 21)
        self.assertEqual(radio["url_stats"]["unique_exact"], 21)
        self.assertEqual(radio["url_stats"]["duplicate_exact_occurrences"], 0)
        self.assertEqual(radio["url_stats"]["schemes"], {"http": 6, "https": 15})
        self.assertEqual(radio["declared_protocols"], {"hls": 8, "progressive": 13})
        self.assertEqual(radio["codecs"], {"AAC": 13, "MP3": 8})
        self.assertEqual(radio["bitrate"], {"known": 10, "null": 11})
        self.assertEqual(radio["clean_shape_candidates"], 13)
        self.assertEqual(
            radio["clean_shape_candidate_declared_protocols"],
            {"hls": 6, "progressive": 7},
        )
        self.assertEqual(radio["url_stats"]["query_review_candidates"], 1)
        self.assertEqual(radio["url_stats"]["flags"]["nonstandard_port"], 2)
        self.assertEqual(
            [catalog["entries"] for catalog in radio["catalogs"]],
            [6, 7, 8],
        )
        self.assertEqual(
            [catalog["clean_shape_candidates"] for catalog in radio["catalogs"]],
            [2, 7, 4],
        )
        self.assertEqual(radio["metadata_fields"]["homepage_empty"], 7)
        self.assertEqual(radio["metadata_fields"]["homepage_non_https"], 3)
        self.assertEqual(radio["metadata_fields"]["artwork_empty"], 9)
        self.assertEqual(radio["metadata_fields"]["artwork_non_https"], 1)
        self.assertTrue(radio["metadata_fields"]["seed_headers_json_empty_literal"])
        self.assertTrue(radio["provenance"]["sustained_30_second_sample_claim_present"])
        self.assertTrue(radio["provenance"]["third_party_attribution_present"])

        music = data["channels"]["music"]
        self.assertEqual(music["static_catalog_entries"], 0)
        self.assertEqual(music["static_media_lines"], 0)
        self.assertEqual(music["runtime_catalog_denominator"], "unknown")
        self.assertEqual(music["runtime_line_denominator"], "unknown")
        self.assertEqual(music["protocols"], ["lx", "musicfree"])
        self.assertEqual(music["resolver_route_count"], 10)
        self.assertEqual(music["explicit_probe_routes"], ["/audio-info"])
        self.assertEqual(music["playback_resolve_route"], "/resolve")
        self.assertTrue(music["literal_post_routes_match_union"])
        self.assertEqual(music["resolver_boundaries"]["timeout_ms"], 30000)
        self.assertEqual(music["resolver_boundaries"]["max_response_bytes"], 2097152)
        self.assertEqual(
            music["resolver_boundaries"]["audio_probe_cache_ttl_ms"],
            604800000,
        )
        self.assertTrue(music["upstream_resource_policy"]["allows_http_upstream"])
        self.assertTrue(music["upstream_resource_policy"]["rejects_userinfo"])
        self.assertTrue(music["upstream_resource_policy"]["validates_source_url"])
        self.assertTrue(music["upstream_resource_policy"]["sanitizes_upstream_headers"])

        self.assertEqual(
            data["totals"],
            {
                "clean_shape_all_static_rows": 168,
                "clean_shape_catalog_candidates": 6,
                "clean_shape_media_candidates": 162,
                "hard_excluded_media_lines": 425,
                "query_review_media_candidates": 12,
                "static_catalog_endpoints": 6,
                "static_media_lines": 599,
                "static_network_rows": 605,
            },
        )
        self.assertEqual(
            data["unknown_denominators"],
            [
                "vod.runtime_media_lines",
                "music.runtime_catalog_entries",
                "music.runtime_media_lines",
            ],
        )

    def test_markdown_and_json_are_desensitized(self) -> None:
        combined = self.markdown + "\n" + self.json_text
        self.assertIsNone(re.search(r"https?://", combined))

        m3u_text = (inventory.REPO_ROOT / "src/data/default-source.m3u").read_text("utf-8")
        radio_text = (inventory.REPO_ROOT / "src/worker/lib/radio-builtin.ts").read_text("utf-8")
        vod_text = (inventory.REPO_ROOT / "src/worker/lib/vod-builtins.ts").read_text("utf-8")

        raw_urls = [line.strip() for line in m3u_text.splitlines() if line.strip() and not line.strip().startswith("#")]
        radio_arrays = []
        for name in ("STATIONS", "MUSIC_CN_STATIONS", "MUSIC_GLOBAL_STATIONS"):
            inner = inventory._extract_named_collection(
                radio_text,
                f"const {name}: BuiltinStation[] =",
                "[",
            )
            for block in inventory._top_level_objects(inner):
                radio_arrays.append(block)
                raw_urls.append(inventory._string_field(block, "url"))

        hosts = set()
        sensitive_values = set()
        for raw_url in raw_urls:
            parsed = inventory.urlsplit(raw_url)
            if parsed.hostname:
                hosts.add(parsed.hostname.lower())
            for key, value in inventory.parse_qsl(parsed.query, keep_blank_values=True):
                if inventory.SENSITIVE_QUERY_KEY_RE.search(key or "") and value:
                    sensitive_values.add(value)

        for provider_block in inventory._top_level_objects(
            inventory._extract_named_collection(vod_text, "export const providers =", "{")
        ):
            raw_urls.append(inventory._string_field(provider_block, "base"))

        for raw_url in raw_urls:
            parsed = inventory.urlsplit(raw_url)
            if parsed.hostname:
                hosts.add(parsed.hostname.lower())
            self.assertNotIn(raw_url, combined)

        for host in hosts:
            self.assertNotIn(host, combined.lower())
        for value in sensitive_values:
            if len(value) >= 4:
                self.assertNotIn(value, combined)
        for sensitive_key in ("txsecret", "txtime", "wssecret", "wstime", "user_session_id"):
            self.assertNotIn(sensitive_key, combined.lower())

        tvg_names = re.findall(r'tvg-name="([^"]+)"', m3u_text)
        for name in tvg_names:
            self.assertNotIn(name, combined)
        group_titles = sorted(set(re.findall(r'group-title="([^"]+)"', m3u_text)))
        self.assertEqual(len(group_titles), 22)
        for group_title in group_titles:
            self.assertNotIn(group_title, combined)
        for block in radio_arrays:
            title = inventory._string_field(block, "title")
            self.assertNotIn(title, combined)
        for label in re.findall(r'\blabel:"([^"]+)"', vod_text):
            self.assertNotIn(label, combined)

    def test_committed_markdown_matches_generator(self) -> None:
        self.assertTrue(inventory.DOC_PATH.is_file())
        self.assertEqual(inventory.DOC_PATH.read_text("utf-8"), self.markdown)
        self.assertIn("静态网络配置槽位共 605 个", self.markdown)
        self.assertIn("合计可枚举 clean-shape 媒体候选 162 条", self.markdown)

    def test_cli_json_and_check_doc_are_offline_and_reproducible(self) -> None:
        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            exit_code = inventory.main(["--root", str(inventory.REPO_ROOT), "--format", "json"])
        self.assertEqual(exit_code, 0)
        decoded = json.loads(stdout.getvalue())
        self.assertEqual(decoded["totals"], self.inventory["totals"])

        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            exit_code = inventory.main(["--root", str(inventory.REPO_ROOT), "--check-doc"])
        self.assertEqual(exit_code, 0)
        self.assertIn("matches current offline inventory", stdout.getvalue())

        with tempfile.TemporaryDirectory() as temporary:
            original = inventory.DOC_PATH
            try:
                stale = Path(temporary) / "SOURCE_INVENTORY.md"
                stale.write_text("stale\n", encoding="utf-8")
                inventory.DOC_PATH = stale
                stderr = io.StringIO()
                with contextlib.redirect_stderr(stderr):
                    exit_code = inventory.main(["--root", str(inventory.REPO_ROOT), "--check-doc"])
                self.assertEqual(exit_code, 1)
                self.assertIn("out of date", stderr.getvalue())
            finally:
                inventory.DOC_PATH = original

    def test_url_screen_buckets_and_normalization(self) -> None:
        cases = {
            "http://example.test/a.m3u8": "non_https",
            "https://user:pass@example.test/a.m3u8": "userinfo",
            "https://192.0.2.10/a.m3u8": "ip_literal",
            "https://example.test:8443/a.m3u8": "nonstandard_port",
            "https://example.test/a.m3u8#fragment": "fragment",
            "https://example.test/a.m3u8?token=secret": "credential_like_query",
            "https://example.test/a.m3u8?id=ordinary": "query_other",
            "https://example.test/a.m3u8?": "query_other",
            "https://example.test/a.m3u8": "clean_https_no_query",
        }
        for raw_url, expected_bucket in cases.items():
            with self.subTest(expected_bucket=expected_bucket):
                self.assertEqual(inventory._url_facts(raw_url).screen_bucket, expected_bucket)

        first = inventory._url_facts("HTTPS://EXAMPLE.TEST:443/a.m3u8")
        second = inventory._url_facts("https://example.test/a.m3u8")
        self.assertEqual(first.screen_bucket, "clean_https_no_query")
        self.assertEqual(first.request_target_key, second.request_target_key)
        self.assertEqual(first.host_path_family_key, second.host_path_family_key)

    def test_synthetic_m3u_counts_and_duplicate_reconciliation(self) -> None:
        sample = "\n".join(
            [
                '#EXTM3U x-tvg-url="http://example.test/epg.xml"',
                '#EXTINF:-1 tvg-name="A" tvg-logo="https://example.test/a.png" group-title="G1",A',
                "https://example.test/one.m3u8",
                "https://example.test/one.m3u8",
                "http://example.test/two.flv",
                '#EXTINF:-1 tvg-name="B" tvg-logo="https://example.test/b.png" group-title="G2",B',
                "https://example.test/three.m3u8?token=secret",
            ]
        ) + "\n"
        parsed = inventory._parse_m3u(sample)
        self.assertEqual(parsed["entries"], 2)
        self.assertEqual(parsed["url_lines"], 4)
        self.assertEqual(parsed["entry_line_histogram"], {"1": 1, "3": 1})
        self.assertEqual(parsed["url_stats"]["unique_exact"], 3)
        self.assertEqual(parsed["url_stats"]["duplicate_exact_occurrences"], 1)
        self.assertEqual(parsed["url_stats"]["screen_partition"]["clean_https_no_query"], 2)
        self.assertEqual(parsed["url_stats"]["screen_partition"]["credential_like_query"], 1)
        self.assertEqual(parsed["url_stats"]["screen_partition"]["non_https"], 1)
        self.assertEqual(parsed["metadata"]["header_non_https_epg_urls"], 1)
        self.assertEqual(sum(group["raw_lines"] for group in parsed["groups"]), 4)
        self.assertEqual(parsed["line_partition"]["sum"], parsed["physical_lines"])
        self.assertEqual(
            [group["group"] for group in parsed["groups"]],
            ["live-group-01", "live-group-02"],
        )
        alias_json = inventory._json_text(parsed)
        self.assertNotIn("G1", alias_json)
        self.assertNotIn("G2", alias_json)
        repeated = inventory._parse_m3u(sample)
        self.assertEqual(
            [group["group"] for group in repeated["groups"]],
            ["live-group-01", "live-group-02"],
        )
        missing_group = inventory._parse_m3u(
            '#EXTINF:-1 tvg-name="C",C\nhttps://example.test/one.m3u8\n'
        )
        self.assertEqual(missing_group["groups"][0]["group"], "live-group-01")
        self.assertNotIn("(missing)", inventory._json_text(missing_group))

        generated = (
            "// header\n"
            "export const DEFAULT_SOURCE_M3U = "
            + json.dumps(sample)
            + ";\n"
        )
        decoded = inventory._parse_generated_m3u(generated)
        self.assertEqual(decoded["decoded"], sample)
        self.assertEqual(decoded["decoded_chars"], len(sample))

    def test_script_has_no_network_or_subprocess_imports(self) -> None:
        script_path = Path(inventory.__file__).resolve()
        tree = ast.parse(script_path.read_text("utf-8"))
        imported: list[str] = []
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                imported.extend(alias.name for alias in node.names)
            elif isinstance(node, ast.ImportFrom) and node.module:
                imported.append(node.module)
        forbidden_roots = {
            "aiohttp",
            "ftplib",
            "http",
            "httpx",
            "requests",
            "socket",
            "subprocess",
            "telnetlib",
            "urllib.request",
        }
        for module in imported:
            self.assertNotIn(module, forbidden_roots)
            self.assertFalse(module.startswith("urllib.") and module != "urllib.parse")
            self.assertFalse(module.startswith("http."))
            self.assertFalse(module.startswith("socket."))


if __name__ == "__main__":
    unittest.main(verbosity=2)
