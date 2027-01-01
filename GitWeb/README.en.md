# OpenGitDesktop

[Português](README.md) · **English** · [Español](README.es.md)

Cross-platform Git client (Windows, macOS, Linux), inspired by GitDesktop — the WinUI 3 (Windows-only) version of this same project. This is a new, independent app; GitDesktop is still maintained in parallel, outside this repository.

## Stack

| Area | Technology |
|---|---|
| Desktop shell | Tauri 2 (Rust; WebView2 on Windows, WKWebView on macOS, WebKitGTK on Linux) |
| UI | React + TypeScript + Zustand |
| Icons | lucide-react |
| Build/dev | Vite + Tauri CLI |
| Packaging | Tauri bundler (NSIS, dmg, AppImage, deb) |
| Git | Git CLI, run by the Rust side (`src-tauri/src/proc.rs`) |
| GitHub | REST API (through the Rust HTTP client) + OAuth Device Flow or PAT, both also used to authenticate the `git` CLI |
| AI | OpenAI, Claude, OpenRouter, Ollama, LM Studio or a local OpenAI-compatible endpoint; with no API key, Claude Code, Codex, opencode, Cursor, Grok, GitHub Copilot or Antigravity installed on the machine |
| Credentials | AES-256-GCM with the key held in the OS vault (Credential Manager on Windows, Keychain on macOS, Secret Service on Linux), encrypted into `secrets.json` in the app-data folder (`src-tauri/src/secrets.rs`) |

## Requirements

- Node.js 22.12+ (recommended: 26, the version used by CI and `.nvmrc`)
- Stable Rust (`rustup`) and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for your system (on Linux, WebKitGTK 4.1 and `libdbus-1-dev`)
- Git installed and available on the `PATH`

## Development

```bash
npm install
npm run dev
```

## Build

```bash
npm run build        # packages for the current system (src-tauri/target/release/bundle/)
npm run build:win    # Windows (.exe via NSIS)
npm run build:mac    # macOS (.app/.dmg)
npm run build:linux  # Linux (.AppImage/.deb)
npm run build:web    # the UI only (out/renderer), no packaging
```

Real cross-platform packaging runs in CI (`.github/workflows/gitweb-build.yml`, Windows/macOS/Linux matrix). Packaging also produces the signed auto-update files: without the key in `TAURI_SIGNING_PRIVATE_KEY` the build fails — to try it without one, `npx tauri build --config '{"bundle":{"createUpdaterArtifacts":false}}'`.

## Release

**Automatic:** every push to `main`/`master` that changes `GitWeb/` (other than `.md` files, which only change the docs) produces a **patch** release (e.g. 0.1.0 → 0.1.1) once lint, typecheck and tests pass: it pushes the tag and publishes the installers (Windows/macOS/Linux) to the GitHub Release. A push whose last commit says `[skip release]` makes no release — in a PR merge that commit is the merge commit, which carries the PR title, so put the marker in the title. The workflow is `.github/workflows/gitweb-auto-release.yml`.

**Manual** (minor/major, or forcing a patch):

```bash
npm run release:minor   # or :major / :patch; "-- --dry-run" only shows the version
```

The script (`scripts/tag-release.mjs`) works out the next version from the latest tag — `package.json`'s version lags behind on purpose — and pushes only the tag; the `.github/workflows/gitweb-release.yml` workflow packages and publishes the Release. It needs a clean working tree and `HEAD` equal to `origin/main`.

**Local, Windows only** (when CI can't package): `npm run release:local` — or `publicar-release.bat` at the repository root — packages on this machine and publishes the Release with the Windows installer.

## Structure

```text
src-tauri/src/    # Rust backend — git, GitHub API, AI calls, credentials, dialogs, settings
src/
├─ preload/       # window.api — typed API exposed to the renderer
├─ tauri/         # bridge to the backend: a single `ipc` command, and messages in the user's language
├─ shared/        # types and rules shared by the UI and the backend
│  └─ i18n/       # locales and translation dictionaries (pt-BR, en, es)
└─ renderer/
   └─ src/
      ├─ views/       # Initial, Changes, History, Stashes, PullRequests, Collaborators, Dashboard, Messages, Settings, About, AiChat, Welcome
      ├─ components/  # SideMenu, TopBar, DiffViewer, ConflictResolver, …
      ├─ store/       # global state (zustand): repo, pull requests, collaborators, GitHub sign-in, messages, settings, AI
      └─ lib/         # github.ts (types and remote parsing; the API runs in src-tauri/src/github/), ai/ (providers, tools, commit message, skills/)
```

## Features

- Open, clone (URL or GitHub sign-in via OAuth Device Flow/PAT with a repository list) and create repositories; recent list.
- Changes: per-file stage/unstage/discard, diff, commit, AI-generated commit description.
- History: commit log, changed files, per-commit diff.
- Branches: switch, create, merge (with a basic conflict-resolution editor when needed).
- Stash: create, apply, pop, drop — wired into the main navigation.
- Sync: fetch/pull/push/publish branch that adapts to the ahead/behind/upstream state.
- Pull Requests: sign in with OAuth Device Flow (GitHub.com) or PAT (GitHub.com or Enterprise), list, create, view files/comments, merge, close/reopen.
- Collaborators: see who has access, invite by username, cancel invitations, remove people and change permissions (on organization repositories), right in the app.
- Gitin, the AI assistant: it lives in the bottom right corner of the app (click to open, drag to move it; the pin keeps the chat beside your work) and also on the start screen, with no repository open, once the AI is set up. It has tools for branches, commits, push/pull/fetch, stash, tags, worktrees, pull requests (list, search, review, comment, merge), Messages, cloning, the theme, and batch check, fetch and pull across the recent repositories; it also searches the history and the PRs by subject. Every action that changes something asks for approval before it runs; read-only ones run right away. The model can be switched right in the chat.
- Gitin's look in Settings › Gitin: dark glass, pearl (default) or white, with eye and body colors and a live preview in the dark and light themes.
- Welcome screen on first run: language, theme, repositories folder, GitHub, AI and Gitin's look. It only shows up on an install with nothing set up yet.
- Reorganize repositories (Settings): moves the repositories on your computer into folder › account › repository, shows the plan first, the progress of each one, and checks that every folder arrived whole.
- Interface, main-process messages and AI answers in Portuguese (Brazil), English or Spanish — following the system language by default, switchable live in Settings.
- Light/dark theme that follows the system or is picked in Settings (System/Dark/Light), and high-contrast support (Windows High Contrast Mode / `prefers-contrast`).

## GitHub authentication

OpenGitDesktop offers two ways to sign in to GitHub, side by side — neither replaces the other:

- **OAuth Device Flow** (default, `github.com` only): click "Continue with GitHub", confirm a one-time code at `github.com/login/device` and the app receives the token. It needs a registered OAuth App with Device Flow enabled, whose `client_id` lives in `GitWeb/src-tauri/src/github/device_flow.rs` (or in the `GITWEB_GITHUB_OAUTH_CLIENT_ID` environment variable, for anyone building from source who wants their own OAuth App).
- **Personal Access Token**: required for GitHub Enterprise Server (Device Flow would need a separate OAuth App per instance), also available on `github.com`.

The resulting token — from either method — is stored encrypted with the OS vault's key (`GitWeb/src-tauri/src/credentials.rs`) and used both for REST API calls and to authenticate `git` CLI operations (clone/fetch/pull/push) over HTTPS, through an `http.extraHeader` applied per invocation only (never written to `.git/config`). That removes the need to set up Git Credential Manager separately for GitHub repositories. SSH remotes keep using the system SSH configuration, unchanged.

### Requested scopes

Device Flow requests `repo` and `workflow`. `repo` grants read and write access to every public and private repository the account can reach — it's the smallest scope GitHub offers for a general-purpose Git client, since OAuth Apps have no per-repository granularity. GitHub requires `workflow` to push commits that change files in `.github/workflows/`; without it, `git push` is rejected in those cases. The sign-in screen shows both scopes before you authorize.

### How the token is isolated

The backend runs in Rust (`GitWeb/src-tauri/src/`), outside the UI's page: the token never enters JavaScript. The page reaches the backend only through the `ipc` command, which serves high-level channels (commit, push, list PRs…), with no generic access to files, processes or the network (`src-tauri/capabilities/default.json`). The `Content-Security-Policy` only lets the page talk to itself and to Tauri (`connect-src 'self' ipc:`). The window never shows a page the app didn't ship: the Rust side sends any other address to the browser (`src-tauri/src/lib.rs`), and Tauri's permissions apply to the app's window only. Markdown from issues, PRs and the AI goes through `rehype-sanitize`. GitHub API calls live in `GitWeb/src-tauri/src/github/`, which reads the token from the vault on each call, and the vault exposed to the UI (`window.api.secrets`) only accepts keys prefixed with `GitWeb/AI/` — the AI provider keys.

### Never enter a device flow code you didn't generate

The `client_id` is public by the nature of Device Flow — anyone can start a sign-in with the same
`client_id` (GitHub CLI has exactly the same property). The attack this enables is *device code
phishing*: someone starts the flow, sends you the eight-character code and asks you to confirm it at
`github.com/login/device`. GitHub's page will show "OpenGitDesktop" as usual, but the attacker is the one who gets
the token. A public client has no way to prevent this. The rule is simple: **only enter a code that OpenGitDesktop
itself has just shown on your screen.**

### Signing out does not revoke the authorization

Signing out deletes the token from this machine, but the OAuth App authorization stays active on your account. Revoking it from the app would require a *client secret*, which a public Device Flow client can't keep. That's why, after signing out, the app shows the link to `github.com/settings/connections/applications/<client_id>`, where you actually revoke access.

## Tool-calling

Native tool-calling is handled in a unified way: OpenAI-compatible schema for OpenAI/OpenRouter/Ollama/LM Studio/local and the Anthropic Messages API for Claude. For providers that reject `tools`, the app falls back to text: the tools are described in the prompt and the call is read from the answer.

### Local harness (Claude Code, Codex, opencode, Cursor, Grok, GitHub Copilot, Antigravity)

When one of these CLIs is installed and signed in, the app finds it (PATH and the usual install folders, npm shims on Windows included; Grok only in its official installer's folder) and lists it as an "(installed)" provider, with no API key or URL. Each request runs the CLI once in its non-interactive mode (`claude -p`, `codex exec`, `opencode run`, `cursor-agent -p`, `grok -p`, `copilot`, `agy -p`), with the prompt on stdin and the answer read from the JSON it prints (`GitWeb/src-tauri/src/ai/harness.rs`).

The harness's own tools are switched off: anything that touches the repository still goes through the app's tools and approval cards, always through the textual fallback. With Codex, some models stick to their built-in tools and ignore that protocol; if the chat says the tool is unavailable, pick another model.

## Status

All planned phases (bootstrap, core screens, stash/conflicts, GitHub+PRs, AI, polish/packaging, CI) are implemented and pass `npm run lint`, `npm run typecheck`, `npm test` and `npm run build`. Manually tested against a real repository.
