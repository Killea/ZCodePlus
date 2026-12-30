# ZCodePlus

<div align="center">
  <img src="public/logo/icons/1024x1024.png" alt="ZCodePlus" width="128" height="128" />
</div>
<p align="center">
  <a href="https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=47ag983c-8fcb-4d6d-814b-5395193a712c&amp;qr_code=true">Feishu community</a> ·
  <a href="https://discord.gg/z9aBcQXZQ3">Discord</a>
</p>
<p align="center">
  <a href="README.zh.md">简体中文</a> | English
</p>

**ZCodePlus** is a community-enhanced fork of the [ZCode](https://zcode.z.ai) open-source project. ZCode is an AI coding workspace with desktop, browser, and terminal interfaces; ZCodePlus keeps the full official feature set (clients, backend services, shared UI, Agent CLI and runtime) and layers on a set of improvements aimed at **self-hosted / local inference models** and the macOS desktop experience.

> Baseline: this repository is built on the official ZCode open-source code (initial baseline commit `872ad96`, "feat: open source") and tracks upstream `zai-org/ZCode` through v4.2.0 (commit `82a618d4`). Everything on top of the official version is listed in [Differences from official ZCode](#differences-from-official-zcode). Product and CLI names (ZCode / ZCode Preview / the `zcode` command) are unchanged; "ZCodePlus" refers to this project (repository).

## Differences from official ZCode

### Self-hosted / local model compatibility (main focus)

- **Per-model stream idle timeout and capability projection** (`87314c8`): model-level `streamIdleTimeoutMs` (30 min default for local inference models) so slow local models are no longer cut off prematurely; WebSearch is filtered from subagent tool allowlists when the parent model lacks native web search, and Agent/Task tool descriptions are projected per model to avoid `invalid_model_request`; EPIPE-class errors are treated as recoverable.
- **Automatic repair-retry on modality rejection** (`fa974fc`): self-hosted OpenAI-compatible endpoints often declare a modality they do not actually accept (e.g. `supportsPdf: true` while rejecting `file` content parts). On an explicit modality rejection, only the request-local message copy is rewritten — rejected media blocks are replaced with the same text placeholders used by capability projection — and the turn retries once (session history and declared capability config untouched; one repair per modality, capped in total). Covers both streaming and non-streaming paths.
- **Recovery of tool calls emitted as text markup** (`e045115`): some self-hosted endpoints (e.g. qwen-family models on a self-hosted server) do not extract `<tool_call>` markup into structured `tool_calls`, so the markup arrives as plain assistant text and the turn ends looking frozen. When a model step finishes with no executable tool calls, complete `<tool_call>` blocks in the response text are now synthesized into executable tool calls and run through the normal execution/permission pipeline (max 8 per response; unknown names get a `ToolNotFound` result fed back so the model can correct itself).

### GPU handoff

- **Automatic handoff between the local model and VRAM jobs** (`96457501`): when the agent runs a VRAM-heavy job (image generation, training, etc.), `gpu-run` goes through a PreToolUse hook to pause the local model (Llamaze manages ninfer-serve), waits for `nvidia-smi` to report the memory released, runs the job with exclusive VRAM, then reloads the model when the job finishes. Completion is judged by the command's exit code, not by VRAM guessing, and jobs of any length are supported. Single-session authorization (a desktop-app button or `gpu-handoff enable <session-id>`); a status panel above the composer shows releasing / running / restoring / failed in real time. The completion signal, locking, and single-session rules are generic; the adapter that talks to the model server (`scripts/gpu-handoff/model.mjs`) is bound to Llamaze / ninfer-serve / nvidia-smi, so a different model stack means replacing that adapter. See [docs/chat/gpu-handoff-guide.md](docs/chat/gpu-handoff-guide.md) (English post with example) and [docs/chat/gpu-handoff.md](docs/chat/gpu-handoff.md) (technical spec, Chinese).

### Memory

- **Per-turn opt-in global memory** (`da989be`): an independent `globalEnabled` toggle, separate from the per-project flag; global memory is injected only when the toggle is on and the user explicitly opts in for the current turn, and resets at turn start.

### macOS desktop

- **Local Network (NECP) permission declaration** (`5ca8ee5`): macOS's Local Network privacy policy drops private-network TCP SYNs from unauthorized processes at kernel level (`EHOSTUNREACH`), making LAN inference endpoints (`http://192.168.x.x:8080/v1`) unreachable. Both packaged and dev builds now declare `NSLocalNetworkUsageDescription` in the main app and every Helper sub-bundle (written before signing), so the system authorization prompt works. See [docs/macos-local-network-access.md](docs/macos-local-network-access.md).

### Desktop experience

- **Last-modified timestamp in the About dialog** (`c619f15`): shows the newer of build-metadata time and the running agent bundle's mtime, making local rebuilds identifiable.
- **Quit confirmation gated on `app.isPackaged`** (`3149910`): all packaged builds (including Preview and local unpacked) confirm on quit; dev and E2E runs are not blocked.
- **Abort reason in tool cancellation messages** (`bbcce5c`): a readable parent-abort reason (e.g. "Protocol runtime stopping") is surfaced, distinguishing manual stop from runtime shutdown.

### UI and design

- **All rounded corners removed** (`110ea02`): every container, control, dialog, menu, and overlay has zero border-radius; DESIGN.md now specifies a square interface with only deliberate circles/pills as exceptions; running-session count reporting consolidated.
- **Gold application icon**: desktop app icons (macOS `.icns` / Windows `.ico` / Linux PNG) and web icons switched to the gold Z wordmark.

### Engineering and docs

- **Local build & runtime workflow documentation** (`f92ecd8`): desktop local shortcuts, CLI dist symlink fast rebuild, AppImage repack caveats.
- **Extended typecheck coverage** (`eba56be`, `52258c0`): core and adapters package test files added to typecheck.

## Updates

- **2026-12-07**: Updated to ZCode v4.2.0.
- 2026-12-07: Updated to ZCode v4.1.2.
- 2026-11-23: Updated to ZCode v4.0.0.
- 2026-11-12: Updated to ZCode v3.18.2.
- 2026-11-12: Updated to ZCode v3.18.1.
- 2026-11-11: Updated to ZCode v3.18.0.
- 2026-11-03: Updated to ZCode v3.17.2.
- 2026-10-30: Updated to ZCode v3.17.1.
- 2026-10-29: Updated to ZCode v3.17.0.
- 2026-10-19: Updated to ZCode v3.16.2.
- 2026-10-16: Updated to ZCode v3.16.1.
- 2026-10-16: Updated to ZCode v3.15.4.
- 2026-10-10: Updated to ZCode v3.15.1.
- 2026-9-23: Updated to ZCode v3.14.3.

## Setup

Install Git, Node.js **24.14.0**, and pnpm **10.33.2**. [mise.toml](mise.toml) is the source of truth for tool versions. Run all development and packaging commands below from the repository root.

```bash
pnpm bootstrap
```

`pnpm bootstrap` installs workspace dependencies, prepares local desktop runtime assets, and runs `build:bootstrap`.

The Agent CLI and runtime source code lives in [apps/zcode-cli/](apps/zcode-cli/) as a regular directory included when you clone this repository. No separate checkout or Git submodule initialization is required.

Additional setup and build commands:

| Command                        | Purpose                                                                                                                             |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm install`                 | Install dependencies                                                                                                                |
| `pnpm prepare:desktop-runtime` | Prepare desktop runtime assets, including remote assets by default                                                                  |
| `pnpm prepare:remote-assets`   | Prepare remote runtime assets separately                                                                                            |
| `pnpm bootstrap:with-remote`   | Set up dependencies and local and remote assets, then build the relevant packages sequentially; skip the desktop application bundle |
| `pnpm build`                   | Recursively run each workspace package's build script, including its asset preparation steps                                        |

The default `bootstrap` skips remote asset preparation and is suitable for local desktop development. Run the corresponding preparation command when working with remote workspaces or validating remote distribution assets.

## Development and Usage

### Desktop

```bash
pnpm dev:desktop

# Use the test environment
pnpm dev:desktop:test
```

`pnpm dev:desktop` defaults to `pnpm dev:desktop:prod` and uses production service configuration. The startup script prepares local runtime assets, builds the desktop Agent, then starts Electron and source watchers.

Set `ZCODE_DATA_BASE_DIR` to use a separate development data directory. For example, on macOS / Linux:

```bash
ZCODE_DATA_BASE_DIR="$HOME/.zcode-dev-home" pnpm dev:desktop:test
```

### Web Development

Use development mode when editing Web or backend source code:

```bash
pnpm dev:web

# Set the backend workspace (macOS / Linux)
ZCODE_SERVER_WORKSPACE=/path/to/project pnpm dev:web
```

This starts both the Web development server (default: `http://localhost:5173`) and the backend (default: `http://localhost:3030`). Open the Web development server in your browser. `/ws` and general `/api` requests are proxied to the local backend; `/api/v1/oauth/token` is proxied separately to the configured product service.

After changing Agent source code, run `pnpm --filter @zcode/cli... build` and restart the service. To validate the complete distribution, extract and run it as described under Packaging → ZCode CLI distribution below.

### ZCode CLI distribution

The command-line distribution includes the TUI, Web client, and Agent behind one `zcode` command. With no arguments it starts the TUI; a leading `--web` starts Web mode; all other arguments go to the existing Agent CLI. Both modes run locally without Electron.

```bash
# Start the terminal UI by default
zcode

# Start the Web interface
zcode --web

# Set the project and port without opening a browser automatically
zcode --web --workspace /path/to/project --port 3030 --no-open

# Show CLI or Web options
zcode --help
zcode --web --help
```

In Web mode, it uses the current directory as the workspace, listens on `127.0.0.1` without token authentication by default, selects an available port, and opens a browser. Use the URL printed in the terminal and press `Ctrl+C` to stop the service. For LAN access, use `--host 0.0.0.0`; listening on a non-local address generates an access token by default. Use the token-bearing URL printed in the terminal. Set a token with `--token`, or disable token authentication with `--no-token`.

When starting the general Web service's HTTP entry directly, configure API/WebSocket authentication with `ZCODE_SERVER_AUTH_TOKEN`. When creating the service programmatically, use the `authToken` option.

See Packaging below for build instructions. `pnpm build:zcode` only creates the distribution; it does not replace an existing `zcode` on `PATH`. If the command still points to an older installation or another checkout, check it with `command -v zcode` on macOS / Linux or `where.exe zcode` on Windows.

### CLI Source Development

See the [CLI usage guide (Chinese)](apps/zcode-cli/docs/usage/README.md) for model configuration, non-interactive runs, tools and extensions, batch evaluation, and trajectory capture.

Use the source entry when developing the TUI or Agent:

```bash
pnpm --filter @zcode/cli dev --help
pnpm --filter @zcode/cli dev

# Build the CLI and its workspace dependencies
pnpm --filter @zcode/cli... build
node apps/zcode-cli/packages/cli/dist/zcode.cjs --help
```

This entry runs the Agent CLI directly and does not handle the distribution's `--web` switch. Use `pnpm dev:web` for Web development, or the extracted `bin/zcode.mjs` shown below to test the unified command.

### UI Plugin development

See the [UI Plugin guide](UI_PLUGIN.en.md) for the Excalidraw workflow, supported APIs, plugin installation and updates, and host debugging.

**Plugin PRs in `zcode-plugins` must declare whether they affect a UI Plugin and list the plugin names in the PR template.** See the [required plugin-type declaration](UI_PLUGIN.en.md#declare-the-plugin-type-in-pull-requests).

## Configuration

The root [.env.example](.env.example) provides sample service URLs and build configuration. Copy it to `.env` as needed and place local overrides in `.env.local`. Select the Desktop development environment with `dev:desktop:test` or `dev:desktop:prod`.

| Setting                              | Purpose                                                                                 |
| ------------------------------------ | --------------------------------------------------------------------------------------- |
| `ZCODE_DATA_BASE_DIR`                | Base directory for application data, stored under its `.zcode/` subdirectory            |
| `ZCODE_SERVER_WORKSPACE`             | Workspace path for the Web backend                                                      |
| `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` | Path to a local provider configuration file; uses the built-in configuration when unset |
| `ZCODE_DIST_BASE_URL`                | Download base URL used by the CLI distribution installer                                |

Runtime variables can be set explicitly in the environment of the startup command. See [config/README.md](config/README.md) for the default configuration shipped with the client.

## Packaging

See [third-party/README.md](third-party/README.md) for notice generation, distribution checks, and where the notices are included in each distribution.

### Desktop

```bash
pnpm bundle:desktop

# Set the target platform and CPU architecture
pnpm bundle:desktop -- --os win --arch x64

pnpm bundle:desktop -- --help
```

The default target is macOS arm64, and the default output directory is `packages/desktop/dist/`. `--os` accepts `mac`, `win`, or `linux`; `--arch` accepts `x64` or `arm64`. Packaging and signing require the tools and configuration for the target platform.

### ZCode CLI distribution

Run `pnpm build:zcode` to build the CLI/TUI, backend, and Web client, collect the TUI native libraries, workers, and runtime dependencies, then assemble the distribution. Running the distribution still requires Node.js; use the version specified in `mise.toml`.

Before packaging, set the download base URL with `ZCODE_DIST_BASE_URL` in `.env`, `.env.local`, or the process environment, or pass it through `--base-url`. The URL below is a placeholder; replace it with your hosting URL when publishing:

```bash
pnpm build:zcode --base-url https://downloads.example.com/zcode/

# When ZCODE_DIST_BASE_URL is already configured
pnpm build:zcode

# Repackage existing Agent, backend, and Web build outputs
pnpm build:zcode --skip-build

# Show options for the version, output directory, and more
pnpm build:zcode --help
```

The version defaults to the root `package.json` version. Output is written to `dist/zcode/`:

- `releases/<version>/zcode-<version>.tar.gz`: runtime package.
- `releases/<version>/sha256.txt`: checksum file.
- `latest.json` and `install.sh`: version index and installer.

Upload the entire directory to the configured download base URL. The installer downloads the runtime package from that URL, installs it to `~/.zcode/runtime` by default, and creates the `zcode` command in `~/.local/bin`. Override these directories with `ZCODE_DIST_HOME` and `ZCODE_DIST_BIN_DIR`, respectively.

Existing Lite users should switch to the new build command, environment variables, and installer. Installation does not remove old Lite directories or migrate/delete session data.

To test a packaged build locally, extract and run it directly without uploading or installing it:

```bash
zcode_version=$(node -p "require('./dist/zcode/latest.json').version")
mkdir -p dist/zcode/debug
tar -xzf "dist/zcode/releases/$zcode_version/zcode-$zcode_version.tar.gz" \
  -C dist/zcode/debug
# Start the TUI by default
node dist/zcode/debug/zcode/bin/zcode.mjs

# Start Web mode
node dist/zcode/debug/zcode/bin/zcode.mjs --web \
  --workspace "$PWD" --port 3030 --no-open
```

Open `http://127.0.0.1:3030` to validate the complete flow, with one backend serving the Web pages and running the Agent. The port must be available; if `pnpm dev:web` is already running, choose another `--port`.

## Repository Structure

| Directory                                            | Responsibility                                                                          |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `packages/desktop`                                   | Electron Main, Host, Renderer, and desktop packaging                                    |
| `packages/web`                                       | Web client                                                                              |
| `packages/server`                                    | HTTP / WebSocket services and remote connections                                        |
| `packages/zcode-server-cli`                          | Standalone server startup and process management                                        |
| `packages/ui`                                        | Shared React components, hooks, and Zustand state                                       |
| `packages/services`                                  | Business services and persistence                                                       |
| `packages/shared`, `packages/rpc`, `packages/client` | Shared protocols and types, RPC framework, and Agent client SDK                         |
| `packages/provider`, `packages/provider-node`        | Common provider capabilities and Node implementations                                   |
| `apps/zcode-cli`                                     | Agent CLI, TUI, runtime, and tools                                                      |
| `scripts`, `config`, `third-party`                   | Build and maintenance scripts, built-in configuration, and third-party notice materials |

## Project Notice

See [NOTICE.md](NOTICE.md) for feature and promotion scope, maintenance policy, execution and data risks, licensing, and third-party copyright information.

> <a href="https://vocabplayer.com/download"><img src="docs/images/promo/vocabdict-icon.png" width="44" alt="VocabDict"> **VocabDict** — look up words, drill vocabulary, and train IELTS audio offline on desktop, mobile, and browser; built-in Chinese dictionary pronunciation is powered by paradee-zh, polyphones read right too. **Free download →**</a>

> **paradee-zh** — a small (~9 MB) offline Mandarin text-to-speech model with accurate polyphone pronunciation; runs on CPU, no cloud. **[GitHub →](https://github.com/dotdotinteractive/paradee-zh)**
