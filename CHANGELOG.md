# Changelog

All notable changes to `cmdc-web` are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/).

## [1.9.1] - 2026-12-21

### Fixed
- An open thinking block no longer jumps to the top while its text keeps streaming; the scroll position is kept on every re-render.
- Command output is shown as plain text: ANSI color sequences and Windows PowerShell CLIXML stderr are stripped.
- The host proxy only times out while waiting for headers, so long streaming responses are not aborted and no uncaught `TimeoutError` is logged.

## [1.9.0] - 2026-12-18

### Added
- TUI-style message queue: while the agent is working, Enter or the send button queues the message.
- Queue list above the composer with a header, hints and edit (✎), send now (⚡) and remove (✕) actions.
- `Shift+↑` recalls queued messages back into the input; `Esc` stops the current turn (queued messages are sent next).

### Changed
- The send button stays a send button while running; a dedicated stop button appears next to it when busy.
- Queued messages are drained after the current turn ends, including after stop or send now.

## [1.8.2] - 2026-12-18

### Fixed
- Moved the Russian README to `docs/README.ru.md` so the npm package page shows the English README instead.

## [1.8.1] - 2026-12-18

### Changed
- Refreshed README screenshots (dark and light themes) and added settings (skills), MCP servers and side-by-side diff screenshots.
- Added this CHANGELOG with release history from 1.0.0 to 1.8.1 and linked it from both READMEs.

## [1.8.0] - 2026-12-18

### Added
- Structured settings views: installed and bundled skills, mods with enable/disable/remove actions, cloud sessions with a Stop button, taste packages with badges.
- Account and system key-value cards in the settings overview.
- Settings CLI cache warm-up on server start (`CMDC_WEB_NO_WARM=1` disables it).

### Changed
- `cmdc` CLI settings queries are cached for 60 s with stale-while-revalidate and invalidated after add/remove/enable actions.
- Overview is built from `cmdc status` plus local Node system info (no `cmdc info` or `whoami` CLI calls).

### Fixed
- Raw settings output no longer blocks reading; it stays available in a collapsed "Raw output" block.

## [1.7.0] - 2026-12-18

### Added
- MCP servers in settings are rendered as a list: name, transport/scope tags, enabled/disabled status, URL or command.
- Remove button next to each MCP server with a confirmation dialog.
- `/api/settings/mcp` returns structured `servers`; `?details=1` adds URL/command details loaded via `cmdc mcp get`.

### Changed
- MCP list details are loaded lazily after the fast `mcp list` response.
- Raw `cmdc mcp list` output stays available in a collapsible block.

## [1.6.0] - 2026-12-18

### Changed
- Settings dialog redesigned as a two-pane layout with sidebar navigation (icons and descriptions), cards and sections, loading/empty/retry states.
- Active settings tab is persisted in `localStorage`; arrow-key navigation and `Esc` to close.
- Output cards have a copy button; layout is responsive (sidebar becomes a chip bar on mobile).

## [1.5.1] - 2026-12-18

### Fixed
- "A model switch is settling for this session" errors when sending right after opening a chat or in a forked chat.
- Session setup is serialized per chat; mode, model and effort calls plus the prompt retry while a model switch settles.
- Forked transcripts remap ids for all entry types, including `effort_change`.

## [1.5.0] - 2026-12-18

### Added
- Message menu (⋯): copy plain text, regenerate the last answer, repeat in a new chat, edit and send a user message, fork the chat from a message.
- Fork and regenerate API endpoints (`POST /api/chats/:id/fork`, `POST /api/chats/:id/regenerate`).
- Security headers on every response: CSP, `X-Content-Type-Options`, `Referrer-Policy`, `X-Frame-Options`, `Permissions-Policy`.
- gzip compression for text and JSON responses over 1 KB; ETag revalidation (304) for static files.
- `/api/version` and a dismissible in-app update banner; service worker cache is versioned by package version.

### Changed
- Pure helpers extracted to `public/lib/{text,markdown,diff}.js` with fast unit tests.

## [1.4.1] - 2026-12-18

### Changed
- First release published from GitHub Actions via npm Trusted Publishing (OIDC) with staged approval.
- Removed maintainer-only publishing steps from the public README.

## [1.4.0] - 2026-12-18

### Added
- Long chats render in pages (latest 80 messages first; older load on scroll or via "Show earlier").
- Markdown tables, task checklists, nested lists, strikethrough, horizontal rules and grouped blockquotes.
- Code block line-wrap toggle; diff/patch highlighting; more grammars (Ruby, Lua, PowerShell, Perl, R, Dockerfile, YAML).
- Side-by-side diffs for tool edits and git diffs, with copy path and copy diff buttons.
- Reply to a message: inserts a Markdown quote into the composer.
- `cmdc-web --open` flag and startup npm update check (`--no-update-check`, `CMDC_WEB_NO_UPDATE_CHECK=1`).

### Changed
- Thinking bodies render only while expanded; large tool inputs/results fold behind "Show more".

## [1.3.0] - 2026-12-17

### Added
- Code blocks with language header, lightweight syntax highlighting and copy button.
- Optional "Release to npm" workflow using Trusted Publishing and staged publish.
- CI and npm downloads badges in READMEs.

### Security
- Rate-limit failed API authentication attempts per IP with HTTP 429.
- Validate `Origin` on state-changing API requests (POST/PATCH/PUT/DELETE).
- Set `Secure` on session cookies behind HTTPS or `X-Forwarded-Proto`.

## [1.2.0] - 2026-12-17

### Added
- UI language detection from browser locale; server errors localized in Russian.
- Jump and highlight from global search results; pin chats to the top.
- Sign out button clearing token and session cookie; lightbox zoom/reset/download.
- Periodic host health checks with auto-reconnect; incremental transcript tail sync.
- ACP idle timeout (`CMDC_ACP_IDLE_MS`) closing unused project processes.

### Changed
- API and UI smoke tests using Node test runner; GitHub Actions CI on Node 22/24; screenshots and Russian README.

## [1.1.0] - 2026-12-17

### Added
- In-chat search (`Ctrl+F`) with highlights, counter and match navigation.
- Duplicate chat in the same project with the same model, effort and mode.
- Favorite and recent models pinned in the model picker.
- Scroll-to-bottom button with new-message badge and streaming indicator.

## [1.0.3] - 2026-12-17

### Security
- Login token is no longer put in attachment and image URLs; `X-Auth-Token` header only.
- HttpOnly `SameSite=Lax` session cookie for asset requests; query-string token auth removed.

## [1.0.2] - 2026-12-17

### Fixed
- Reset unsupported reasoning effort when switching models (validated against model metadata and live ACP config options).

## [1.0.1] - 2026-12-17

### Fixed
- Pass `--no-auto-update` to all `cmdc` CLI and ACP calls so updater windows never appear.

## [1.0.0] - 2026-12-17

### Added
- First public release: local web UI for Command Code (`cmdc`) over ACP.
- Streaming chat with thinking, tool diffs, plans and approval cards.
- Projects, chat history, auto-titles, search and notifications.
- Model picker with catalog metadata, filters, sorting, effort and mode switching.
- Images, `@` file mentions, slash commands, message queue, Markdown/JSON export.
- Git panel, file browser, model comparison, schedules and usage statistics.
- Taste editor, server settings, session import, TUI → web transcript sync.
- Multi-host hub, light/dark themes, responsive PWA, RU/EN interface.

[1.9.1]: https://github.com/makhammadzhanov/cmdc-web/compare/v1.9.0...v1.9.1
[1.9.0]: https://github.com/makhammadzhanov/cmdc-web/compare/v1.8.2...v1.9.0
[1.8.2]: https://github.com/makhammadzhanov/cmdc-web/compare/v1.8.1...v1.8.2
[1.8.1]: https://github.com/makhammadzhanov/cmdc-web/compare/v1.8.0...v1.8.1
[1.8.0]: https://github.com/makhammadzhanov/cmdc-web/compare/v1.7.0...v1.8.0
[1.7.0]: https://github.com/makhammadzhanov/cmdc-web/compare/v1.6.0...v1.7.0
[1.6.0]: https://github.com/makhammadzhanov/cmdc-web/compare/v1.5.1...v1.6.0
[1.5.1]: https://github.com/makhammadzhanov/cmdc-web/compare/v1.5.0...v1.5.1
[1.5.0]: https://github.com/makhammadzhanov/cmdc-web/compare/v1.4.1...v1.5.0
[1.4.1]: https://github.com/makhammadzhanov/cmdc-web/compare/v1.4.0...v1.4.1
[1.4.0]: https://github.com/makhammadzhanov/cmdc-web/compare/v1.3.0...v1.4.0
[1.3.0]: https://github.com/makhammadzhanov/cmdc-web/compare/v1.2.0...v1.3.0
[1.2.0]: https://github.com/makhammadzhanov/cmdc-web/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/makhammadzhanov/cmdc-web/compare/v1.0.3...v1.1.0
[1.0.3]: https://github.com/makhammadzhanov/cmdc-web/compare/v1.0.2...v1.0.3
[1.0.2]: https://github.com/makhammadzhanov/cmdc-web/compare/v1.0.1...v1.0.2
[1.0.1]: https://github.com/makhammadzhanov/cmdc-web/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/makhammadzhanov/cmdc-web/releases/tag/v1.0.0
