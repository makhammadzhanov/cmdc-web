# cmdc-web

[![npm version](https://img.shields.io/npm/v/cmdc-web.svg)](https://www.npmjs.com/package/cmdc-web)
[![npm downloads](https://img.shields.io/npm/dm/cmdc-web.svg)](https://www.npmjs.com/package/cmdc-web)
[![CI](https://github.com/makhammadzhanov/cmdc-web/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/makhammadzhanov/cmdc-web/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/cmdc-web.svg)](LICENSE)
[![node](https://img.shields.io/node/v/cmdc-web.svg)](https://nodejs.org)

A local web interface for [Command Code](https://commandcode.ai) (`cmdc`) — a coding agent that lives in your terminal. `cmdc-web` talks to the agent over the **Agent Client Protocol** (`cmdc acp`) and gives you a browser UI with projects, streaming chat, tool-call diffs, permission prompts, model picker, git panel and more.

Everything runs locally: your projects, chats and settings stay on your machine.

```bash
npm install -g cmdc-web
cmdc-web
```

Open `http://127.0.0.1:8787`, enter the token from `.env` (it is not printed by the server), and create your first project.

[Русская версия README](https://github.com/makhammadzhanov/cmdc-web/blob/main/docs/README.ru.md)

## Screenshots

| Dark theme | Light theme |
|---|---|
| ![cmdc-web dark theme](https://raw.githubusercontent.com/makhammadzhanov/cmdc-web/main/docs/screenshot-dark.png) | ![cmdc-web light theme](https://raw.githubusercontent.com/makhammadzhanov/cmdc-web/main/docs/screenshot-light.png) |

| Settings: skills | Settings: MCP servers |
|---|---|
| ![settings](https://raw.githubusercontent.com/makhammadzhanov/cmdc-web/main/docs/screenshot-skills.png) | ![mcp servers](https://raw.githubusercontent.com/makhammadzhanov/cmdc-web/main/docs/screenshot-mcp.png) |

![Side-by-side diff](https://raw.githubusercontent.com/makhammadzhanov/cmdc-web/main/docs/screenshot-diff.png)

See [CHANGELOG.md](https://github.com/makhammadzhanov/cmdc-web/blob/main/CHANGELOG.md) for release history.

---

## Features

**Chat with the agent**
- Streaming replies: collapsible thinking blocks, text, tool calls, todo plans (`todo_write`)
- Colorized diffs for file edits right inside tool cards (unified or side-by-side, copy path / copy diff)
- Permission prompts (`Allow once` / `Always allow` / `Reject`) and agent questions (`ask_user_question`) rendered as clickable cards
- Slash commands (`/compact`, skills, project commands) with autocomplete and hints
- `@` file mentions with project autocomplete; image and text-file attachments (button, paste, drag & drop)
- Images are stored in the chat: thumbnails + full-size lightbox on click; lightbox supports zoom, download and open in new tab
- Message queue like the TUI: while the agent works, Enter or the send button queues the message; the queue appears above the composer with edit (✎), send now (⚡, stops the current reply) and remove (✕) actions; Shift+↑ recalls queued messages into the input; Esc or the stop button cancels the current turn (queued messages are sent next)
- Copy any message as Markdown; export a chat as Markdown or JSON
- Message menu (⋯): copy plain text, regenerate the last answer, repeat in a new chat, edit and send, fork the chat from a message
- Reply to a message: inserts a Markdown quote with the author into the composer
- Long chats render in pages: the latest messages first, older ones load on scroll or via “Show earlier”; large tool outputs fold behind “Show more”
- Markdown: tables with alignment, task checklists, nested ordered/unordered lists, blockquotes, strikethrough, horizontal rules
- Code blocks with language label, lightweight syntax highlighting (including `diff`, Ruby, Lua, PowerShell, Perl, R, Dockerfile, YAML), line-wrap toggle and copy button
- In-chat search (`Ctrl+F`): highlights, match counter, next/previous navigation
- Duplicate a chat with the same project, model, effort and permission mode
- Scroll-to-bottom button with new-message badge and streaming indicator
- Cancel a running turn, token/time stats under every reply

**Models & modes**
- Model picker backed by the cmdc catalog: human-readable names + slug, description, context window, max output, vision/file input, pricing per 1M tokens, reasoning efforts, plan tier, ZDR, badges/notices
- Filters (Vision, Free, Has effort, ZDR, Provider) and sorting (price, context, name), search
- Star favorites and recent models pinned in dedicated sections of the picker
- Reasoning effort picker (options depend on the current model)
- Permission modes: `yolo` (bypass), `accept-edits`, `dont-ask`, `plan`, `default`

**Projects & organization**
- Projects are folders: collapsible projects → chats tree in the sidebar; add, rename, remove, pin chats to the top
- Auto-generated chat titles (by cmdc), last-message previews, unread badges, desktop notifications
- Full-text search across chat names and messages (`Ctrl+K`)
- Usage statistics: tokens, cost, requests, daily chart, breakdown by model and project

**Tools**
- Git panel: branch, ahead/behind, changed files, unified or side-by-side diff with copy path/diff, commit (`git add -A` + commit)
- Project file browser: navigate, preview files, insert `@path` into the composer
- Side-by-side model comparison (one prompt → two chats → streamed answers next to each other)
- Scheduled / recurring prompts per chat (every N minutes, pause/delete)
- `taste` editor (global and project `taste.md`): view, edit, toggle learning; note in chat when the agent saves a preference
- Server settings dialog with sidebar navigation: overview (account/status/system), MCP servers, skills, mods, taste, providers, cloud sessions, config/trust files; output cards with copy buttons, persisted last tab, keyboard navigation and `Esc` to close. MCP servers, installed/bundled skills, mods, cloud sessions and taste packages are rendered as structured lists with per-item actions (remove, enable/disable, stop) where supported. Settings queries are cached (60 s, stale-while-revalidate) and warmed on server start; system info is collected locally.
- Import existing cmdc sessions (project session list + history replay)
- Live TUI → web sync: messages sent in a terminal session appear in the web chat automatically

**Interface**
- Light and dark themes (🌙/☀️ toggle), CSS-token based design system
- Bilingual interface: Russian and English; defaults to the browser language (`ru*` → Russian, otherwise English), switch with the `EN`/`RU` button in the sidebar footer (choice is saved in the browser)
- Responsive: mobile sidebar, bottom sheets for panels and modals, safe-area, installable PWA
- Keyboard shortcuts: `Ctrl+K` search, `Ctrl+F` in-chat search, `Ctrl+N` new chat, `Ctrl+/` focus input, `Esc` close
- Multiple servers: built-in hub that proxies API and streaming to other instances; periodic host health checks with auto-reconnect and sign-out button

---

## Requirements

- **Node.js >= 22**
- **Command Code CLI** installed and logged in:
  ```bash
  npm install -g command-code
  cmdc login
  ```
  (on Windows the binary is usually `cmdc`, on Linux/macOS `cmd`/`cmdc`)
- `git` in `PATH` for the Git panel (optional)

Works on Windows, macOS, Linux and WSL.

---

## Installation

### From npm (recommended)

```bash
npm install -g cmdc-web
cmdc-web
```

### From source

```bash
git clone https://github.com/makhammadzhanov/cmdc-web.git
cd cmdc-web
npm start
```

Or install a local checkout globally: `npm install -g .` → `cmdc-web`.

---

## Configuration

Settings live in `.env` inside the state directory:
- global install: `~/.cmdc-web/.env`
- running from source: `.env` next to `server.mjs`

Environment variables take precedence over `.env`.

| Variable | Default | Description |
|---|---|---|
| `CMDC_WEB_TOKEN` | generated | Login token for the web UI (`X-Auth-Token` header). After an authenticated API request the server sets an HttpOnly session cookie so images/attachments load without the token in URLs. If empty, a token is generated and written to `.env`. |
| `PORT` | `8787` | HTTP port. |
| `HOST` | `0.0.0.0` | Listen address. Set `127.0.0.1` to restrict to localhost. |
| `CMDC_WEB_HOME` | `~/.cmdc-web` | State directory (data + `.env`). |
| `CMDC_ENTRY` | auto-detected | Path to `command-code/dist/index.mjs` if auto-detection fails. |
| `CMDC_ACP_IDLE_MS` | `900000` | Idle timeout (ms) for per-project ACP processes. Idle processes are closed and restarted automatically on the next request (minimum `1000`). |
| `CMDC_WEB_NO_UPDATE_CHECK` | — | Set to `1` to skip the startup npm update check (same as `--no-update-check`). |

Example `.env`:

```env
CMDC_WEB_TOKEN=replace-with-a-long-random-string
PORT=8787
HOST=0.0.0.0
```

The token is stored in `.env` (`~/.cmdc-web/.env` for a global install, or the `.env` next to `server.mjs` when running from source) and kept in the browser's localStorage after the first login. The server does not print it to the console. To rotate it, change `CMDC_WEB_TOKEN` and restart the server.

---

## Data locations

- **Global install:** `~/.cmdc-web/data/` — chats (`chats/<id>/events.ndjson`, `uploads/`), projects, hosts, schedules
- **From source:** `<checkout>/data/`
- **cmdc itself:** `~/.commandcode/` — session transcripts, `auth.json`, config, `taste`, model catalog cache. Read and used by `cmdc-web`, never modified beyond normal cmdc behaviour.

Secrets (`~/.cmdc-web/.env`, `data/`) never go into git.

---

## CLI

```
cmdc-web                    start the server
cmdc-web --open             start and open the web UI in the browser
cmdc-web --no-update-check  skip the npm update check on startup
cmdc-web --help             help
cmdc-web --version          version
```

The startup banner shows local/network URLs, the token source (`.env`/env/generated), the cmdc version and entry path, the data directory and counts of chats/projects/servers. On startup the server also checks the latest published version on npm and prints an update hint if a newer release exists; check failures are ignored.

---

## How it works

```
Browser (SPA)  ──HTTP / NDJSON──►  server.mjs (Node, zero dependencies)
                                     │
                                     ├─ pool of `node .../command-code/dist/index.mjs acp` processes
                                     │     (one per project folder), JSON-RPC 2.0 over stdio:
                                     │     initialize, session/new|resume|load|list|close,
                                     │     session/prompt, session/set_mode, session/set_config_option,
                                     │     session/cancel; receives session/update (text, thinking,
                                     │     tool calls + diffs, plans, usage, commands, model/effort, title)
                                     │     and session/request_permission (approvals/questions)
                                     ├─ cmdc CLI: --list-models, status/info/whoami, mcp, skills,
                                     │     mods, providers, cloud, taste
                                     ├─ cmdc files: ~/.commandcode (session transcripts, taste,
                                     │     config, model catalog cache)
                                     └─ hub: /api/h/<host>/* proxies requests and streams to
                                           other instances using their tokens
```

- **Streaming:** `session/update` messages are converted into an NDJSON stream for the browser and persisted into `events.ndjson` for history.
- **Transcript sync:** every 2 seconds the server compares cmdc session transcripts (`~/.commandcode/projects/**/<sessionId>.jsonl`) with what it already recorded and appends new messages/tools from terminal sessions into the web chat.
- **One ACP process per project folder** (a cmdc requirement). Multiple projects get multiple processes.

---

## Multiple servers

You can run instances on other machines or inside WSL, each with its own `PORT` and token. In the UI open the server switcher in the sidebar → **Add server**, provide name, URL and the token from that instance's `.env`. The hub proxies all API calls and streams. Chats and projects stay on their own host. The active host and chat are kept in the URL (`#host=…&chat=…`) and localStorage.

---

## Running as a service

**Linux (systemd):**

```ini
[Unit]
Description=cmdc-web
After=network.target

[Service]
WorkingDirectory=/opt/cmdc-web
Environment=PORT=8787
Environment=HOST=0.0.0.0
Environment=HOME=/root
ExecStart=/usr/bin/node /opt/cmdc-web/server.mjs
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

```bash
systemctl daemon-reload
systemctl enable --now cmdc-web
```

**Windows (Task Scheduler):** create a task triggered “At logon” with action `cmd.exe /c run-server.cmd` in the app folder (hidden window, logs to `data/server.log`), “Restart on failure” enabled.

**WSL:** systemd works with `systemd=true` in `/etc/wsl.conf`; use the same unit above.

---

## Security

- By default the server listens on `0.0.0.0` and is protected by a token. Do **not** expose the port to the internet without an HTTPS reverse proxy (Caddy/nginx) and a strong token. For local-only use set `HOST=127.0.0.1`.
- The token is accepted in the `X-Auth-Token` header only; the server sets an HttpOnly `SameSite=Lax` session cookie after an authenticated API call so `<img>` and attachment links work without query-string tokens. The cookie gets the `Secure` flag automatically for direct HTTPS or when `X-Forwarded-Proto: https` comes from a reverse proxy.
- Failed API authentication attempts are rate-limited per IP (default 30 per minute; tune with `CMDC_AUTH_FAIL_LIMIT` and `CMDC_AUTH_FAIL_WINDOW_MS`).
- State-changing API requests (`POST`/`PATCH`/`DELETE`) with an `Origin` header must match the request host (or `X-Forwarded-Host` behind a proxy); cross-origin requests get `403`.
- Every response carries security headers (CSP, `X-Content-Type-Options`, `Referrer-Policy`, `X-Frame-Options`, `Permissions-Policy`); text and JSON responses are gzip-compressed and static files support `ETag` revalidation.
- The agent runs with your user's permissions and can execute commands and edit files — especially in `yolo` mode. Use `default` or `accept-edits` for sensitive projects.
- The web UI itself does not call any external services beyond your local cmdc.
- The web UI shows an in-app banner when a newer `cmdc-web` version is available on npm (dismissible; disable the check with `CMDC_WEB_NO_UPDATE_CHECK=1`).

---

## Limitations

- `rewind`/checkpoints are not exposed through ACP/CLI (terminal-only features). Forking a chat from a message is supported through the message menu and clones the cmdc transcript prefix.
- Web → already-open TUI session is not live: the terminal session keeps state in memory and doesn't re-read its transcript. Messages sent from the web appear in a terminal session after reopening it (`cmdc --resume`).
- Images sent before the attachment-saving feature was added appear as plain chips without preview.
- `session/list` in cmdc doesn't include headless (`-p`) sessions; only interactive/ACP sessions are listed for import.

---

## Development

```
cmdc-web/
├─ server.mjs          # HTTP server, ACP bridge, hub, API, transcript sync
├─ bin/cmdc-web.mjs    # CLI wrapper
├─ public/
│  ├─ index.html       # SPA shell (semantic HTML with data-i18n keys)
│  ├─ app.js           # SPA logic (ES module)
│  ├─ lib/             # pure helpers (text, markdown, diff) shared with unit tests
│  ├─ styles.css       # design system and themes
│  ├─ locales/
│  │  ├─ ru.js         # Russian strings
│  │  └─ en.js         # English strings
│  ├─ sw.js            # service worker (PWA)
│  ├─ manifest.webmanifest
│  └─ icon-*.png
├─ package.json
├─ LICENSE
└─ .env.example
```

Run with `npm start` (or `node server.mjs`). No build step and no runtime dependencies.

Smoke tests use the built-in Node test runner (`npm test`): pure helpers are covered by fast unit tests (`test/lib.test.mjs`), API tests run with a bundled cmdc stub, and the UI test uses a local Chrome/Chromium when available (skipped otherwise).

## Contributing

Issues and pull requests are welcome. Please keep changes focused, test them locally (Windows/Linux), and describe user-visible changes.

## License

[MIT](LICENSE)
