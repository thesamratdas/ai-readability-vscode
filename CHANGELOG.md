# Changelog

## [0.1.0] — 2026-07-12

### Added
- Unified single-panel + tab-bar UI: Scan Report, Session Costs, and Context Summaries all share one webview panel instead of separate windows.
- Session Intelligence dashboard: day-range + tool filters, KPI cards, daily spend chart, cost-by-model and cost-by-project breakdowns, Token Analytics section (cache hit rate, tokens/turn, tokens/session, output ratio).
- Context Summaries (Distill): import-graph fan-in ranking, API skeleton preview, one-click Generate, auto-refresh on save.
- CSV / JSON export of session data as native Save-dialog downloads.
- Session data consent dialog — before any local AI session history (Claude Code, Codex CLI, Gemini CLI) is read, choose "All sessions" or "Current workspace only"; changeable later via **AI-Readability: Change Session Data Scope**.
- Skipped-files count in the scan report when files exceed `maxFileBytes`.

### Changed
- Extension is now bundled with esbuild (`dist/extension.js`) instead of shipping `node_modules` in the `.vsix`.
- The initial repo scan no longer runs automatically on activation — the first scan happens when you click the status bar item or run a scan command.

### Fixed
- Codex CLI adapter: `token_count` events are now matched by the normalized event type, fixing sessions written in one of the two rollout file formats.
- Claude Code session windowing: a session's last activity (not its first) now determines whether it falls in the selected day range; cost totals still only sum turns within that window.
- Cache-savings estimate used a flat $3/MTok rate regardless of model; now uses the real per-model input rate.
- Daily spend/token chart bucketed days by UTC, which could shift entries near local midnight; now buckets by local date.
- `openFile` webview handler lacked a path-containment check.

[0.1.0]: https://github.com/thesamratdas/ai-readability-vscode/releases/tag/v0.1.0
