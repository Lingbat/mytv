# Source audit archive

This directory preserves the minimal, reviewable evidence for the live-TV
source snapshot used by the web app.

- `验证报告.md` — original Chinese source-audit and TV verification report.
- `final-stats.json` — 431 channels / 578 lines / 22 groups / 138 hosts.
- `validation/url-results.json` — final full-line validation pass.
- `cors-all-urls.json` — CORS response-header check used to justify the
  same-origin Worker proxy.
- `evidence/` — TV screenshot before the fix, original settings snapshot, and
  final on-device playback log.

The default playlist is maintained as `../../src/data/default-source.m3u` and
generated into `../../src/data/default-source.ts` for Worker bundling. It is
intentionally not placed under `public/`: upstream URLs must never be exposed
to the browser.

Removed from the working directory during cleanup: duplicate candidate
playlists, one-off probe outputs, cloned third-party repositories, transient
ADB/logcat files, Python/npm caches, and source-research scripts. They were
working artifacts, not part of the deployed application.
