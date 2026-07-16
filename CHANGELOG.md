# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] - 2026-07-15

### Added

- Automatic request lifecycle recording through Claude Code Hooks.
- Per-session `events.jsonl`, `state.json`, and `retrospective.md` output.
- Complete and short summaries for the last request and the whole session.
- Independent records for every Tool, Agent, and Skill call.
- Success, failure, interruption, permission denial, and unresolved statuses.
- Separate tool call duration and tool window elapsed duration.
- Request-level merged tool-window coverage and non-tool-window duration.
- Concrete Skill names and separate aggregation for different Skills.
- Chinese human-readable reports and command documentation.
- Redaction for common secret, credential, authorization, and IP patterns.
- Cross-process state file locking for concurrent Hook invocations.
- Backward-compatible summary rendering for earlier records.

### Security

- Raw prompts, raw tool inputs, raw tool outputs, and hidden chain-of-thought are not stored.
- Public reasons are derived only from observable Hook metadata.
