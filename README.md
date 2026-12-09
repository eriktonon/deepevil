# DeepEvil v2.0.0: Sovereign Desktop AI Research Engine

[![Version: v2.0.0](https://img.shields.io/badge/Version-v2.0.0-141418?style=for-the-badge&labelColor=0a0a0c&color=c99e56)](https://github.com/preceptor-os/deepevil/releases/tag/v2.0.0)
[![Desktop: Tauri v2 + Rust](https://img.shields.io/badge/Desktop-Tauri_v2_%2B_Rust-1b1b21?style=for-the-badge&labelColor=0a0a0c&color=7da4e0)](./src-tauri)
[![Tests: 135/135 Passing](https://img.shields.io/badge/Tests-135%2F135_Passing-141418?style=for-the-badge&labelColor=0a0a0c&color=69b385)](./tests)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-141418?style=for-the-badge&labelColor=0a0a0c&color=de7368)](./LICENSE)

DeepEvil v2.0.0 is an installable, low-overhead desktop AI research engine combining 7-pole worldwide web search, on-demand Lightpanda SPA extraction, an embedded `llama-server` GPU/CPU runtime, and zero-ABI `node:sqlite` + FTS5 local memory. It operates as a self-contained application with no mandatory Ollama daemon, no external vector database, no cloud API lock-in, and zero telemetry.

Measured on an NVIDIA RTX 5080 (16 GB VRAM, auto-provisioned CUDA 13.5), DeepEvil sustains `123.4 tok/s` on `eriktonon/deepseek-v4.1-flash-1017:9b` and `73.5 tok/s` on `eriktonon/bonsai-2-uncensored:27b`, while shipping a `47 MiB` zstd Linux AppImage (`~15 MiB` stripped Rust desktop shell).

---

## What Changed in v2.0

| Dimension | v1.3.0 (Local Web Server) | v2.0.0 (Installable Sovereign Desktop) |
| :--- | :--- | :--- |
| **Shell & Distribution** | Manual Node.js checkout opened in an external browser | Native Tauri v2 + Rust desktop app (`AppImage`, `.deb`, Arch `PKGBUILD`, `.msi`, `.dmg`), pure-Rust `ksni` Linux tray, Wayland/NVIDIA DMABUF safeguard, `PR_SET_PDEATHSIG` anti-orphan supervision |
| **LLM Runtime** | External Ollama daemon required on port `11434` | Embedded `llama-server` sidecar with `--list-devices` probe, SHA-256 verified GPU/CPU auto-provisioning (CUDA 13.5 / CUDA 12.8 / Vulkan / Metal / CPU), `-ngl` OOM backoff (`99 -> 32 -> 16 -> 0`), idle VRAM auto-unload, and live hot-swap |
| **Model Catalog & Storage** | Unpinned local Ollama tags managed manually via CLI | Sovereign 5-tier `eriktonon/*` catalog ([catalog/models.json](./catalog/models.json)) with OCI Registry + Hugging Face fallback, mandatory SHA-256 checks, and 0-Copy (`FICLONE`/hardlink) Ollama blob reuse |
| **Persistence & Memory** | Native C++ `better-sqlite3` addon + external Qdrant | Zero-ABI built-in `node:sqlite` (`DatabaseSync` WAL) + FTS5 BM25 local search in isolated XDG/AppData (`0700`/`0600`), removing `41 MB` of native build deps; Qdrant strictly opt-in |
| **Web Extraction & Reader** | Static Readability fetch + outbound links in system browser | 7-pole federation (`US`, `CN`, `DE`, `JP`, `KR`, `RU`, `BR`) + keyless Bing RSS, on-demand Lightpanda SPA extraction, sandboxed Split-View Source Reader (`<iframe sandbox="">`), and isolated `.incognito(true)` auxiliary windows |
| **Multi-Language UI & Synthesis** | Hardcoded `pt-BR` interface labels | Full 9-language UI and synthesis (`en`, `pt-BR`, `es`, `fr`, `de`, `ja`, `ko`, `zh`, `ru`) powered by a shared zero-dependency i18n engine (`public/i18n.js`), OS locale auto-detection (English default), 1-click top-bar switcher, live Rust tray localization, and live SSE translation |
| **Security Posture** | Localhost HTTP server without per-instance desktop ACL | Dual-mode loopback auth (`/_auth/bootstrap` nonce to port-scoped `HttpOnly; SameSite=Strict` cookie), exact-port Tauri v2 ACL (zero wildcards), Rust SSRF egress proxy, anti-CAPTCHA sentinel, and cryptographic anti-prompt-injection delimiters |

---

## Interface & Visual Tour

The desktop shell renders the Graphite Sovereign Dark theme (WCAG 2.1 AAA text contrast, `72ch` prose column) with full 9-language localization (`en`, `pt-BR`, `es`, `fr`, `de`, `ja`, `ko`, `zh`, `ru`). DeepEvil defaults to English, auto-detects OS locale on first launch, and switches interface chrome, modals, reader labels, and the Linux system tray live via the top-bar language selector or Settings.

### 1. Desktop Home Screen
![DeepEvil v2.0 Desktop Home Screen](./public/screenshots/v2-home.png)
*Graphite Sovereign Dark workspace showing the mineral wordmark, the 2-Tier Command Deck (7-pole scope, synthesis language, focus mode, searchable model combobox), the top-bar model badge alongside Tiers, the 1-click 9-language switcher (`EN`), and Settings, plus the collapsible history sidebar bound to `127.0.0.1`.*

### 2. 7-Pole Worldwide Research & Sandboxed Split-View Source Reader
![DeepEvil v2.0 7-Pole Research and Sandboxed Split-View Source Reader](./public/screenshots/v2-research-split-reader.png)
*Verified multi-region sources (`docs.kernel.org` [US], `lwn.net` [DE], `ebpf.io` [JP], `kernel.org` [BR]) with inline `[1][2]` citations next to the `<iframe sandbox="">` split reader, the interactive auxiliary window launcher, and the prompt-injection-isolated "Ask about this page" composer.*

### 3. First-Run Hardware Onboarding Wizard
![DeepEvil v2.0 First-Run Hardware Onboarding Wizard](./public/screenshots/v2-hardware-onboarding.png)
*Automatic hardware probe shown on an Intel Core i9-13900K (`125 GB` RAM) and NVIDIA GeForce RTX 5080 (`16 GB` VRAM, CUDA), paired with VRAM-aware tier selection (`eriktonon/deepseek-v4.1-flash-1017:9b`) and the 0-Copy Ollama blob reuse option.*

### 4. Sovereign 5-Tier `eriktonon/*` Model Manager
![DeepEvil v2.0 Sovereign 5-Tier Model Manager](./public/screenshots/v2-model-manager.png)
*Five-tier catalog view with live runtime status (`Active · cuda`, `-ngl 99`, auto-unload timer), Installed/Download/Ollama 0-Copy badges, RAM/VRAM/context budgets, and live model hot-swap without restarting the app.*

---

## Sovereign 5-Tier Model Catalog (`eriktonon/*`)

All embedded models are pinned by SHA-256 digest in [catalog/models.json](./catalog/models.json) under the `eriktonon/*` namespace and run with `--flash-attn on`, `q8_0` KV cache quantization, `--temp 0.10`, and `--reasoning-budget 0` (`thinkMode: "off"`).

| Tier | Model ID | Size | Min RAM / VRAM | Context | Role |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Eco** | `eriktonon/bonsai-2-uncensored:2b` | `521.4 MiB` | `4 GB RAM / CPU-only` | `8K` (`8192`) | Minimal footprint CPU fallback (`4-8 GB RAM`) |
| **Light** | `eriktonon/bonsai-2-uncensored:4b` | `1.13 GiB` | `8 GB RAM / 4 GB VRAM` | `12K` (`12288`) | Entry GPUs and `8-12 GB RAM` laptops |
| **Balanced** | `eriktonon/bonsai-2-uncensored:9b` | `2.38 GiB` | `8 GB RAM / 6 GB VRAM` | `16K` (`16384`) | Fast synthesis on `6-8 GB VRAM` GPUs |
| **Balanced (Enterprise)** | `eriktonon/granite4.2-uncensored:8b` | `4.98 GiB` | `12 GB RAM / 6 GB VRAM` | `16K` (`16384`) | Alternative structured synthesis (`6-8 GB VRAM`) |
| **Standard Search (Default)** | `eriktonon/deepseek-v4.1-flash-1017:9b` | `5.24 GiB` | `12 GB RAM / 8 GB VRAM` | `16K` (`16384`) | Flagship search & citation (`123.4 tok/s` on RTX 5080 CUDA 13.5) |
| **Deep Research** | `eriktonon/bonsai-2-uncensored:27b` | `7.10 GiB` | `16 GB RAM / 16 GB VRAM` | `24K` (`24576`) | High-depth multi-source synthesis (`73.5 tok/s` on RTX 5080 CUDA 13.5) |
| **Deep Research Max** | `eriktonon/granite4.2-uncensored:30b-q3` | `13.16 GiB` | `24 GB RAM / 24 GB VRAM` | `24K` (`24576`) | Maximum-capacity local synthesis (`24 GB+ VRAM`) |

### Verified Downloads & 0-Copy Ollama Blob Reuse

Models pull from the Ollama OCI Registry (`registry.ollama.ai`) with automatic fallback to Hugging Face (`huggingface.co`), restricted to an explicit host allowlist. Every downloaded weight file is hashed and matched against its catalog SHA-256 digest before activation.

Before downloading anything over the network, the supervisor scans `$OLLAMA_MODELS/blobs`, `~/.ollama/models/blobs`, `/var/lib/ollama/blobs`, and `/usr/share/ollama/.ollama/models/blobs`. Matching blobs are verified and materialized through `FICLONE` copy-on-write or hardlink so gigabytes are never duplicated on disk and Ollama's store stays untouched.

Official `llama-server` (`b13029`) and `lightpanda` (`1.0.7`) runtime packs are pinned by both archive and binary SHA-256 in [catalog/runtimes.json](./catalog/runtimes.json) across Linux (CUDA 13.5, CUDA 12.8, Vulkan, CPU), macOS Apple Silicon (Metal), and Windows (Vulkan, CPU).

---

## Installation & Quick Start

### Option 1: Prebuilt Multi-OS Releases
Download verified installers and checksums from [GitHub Releases (`v2.0.0`)](https://github.com/preceptor-os/deepevil/releases/tag/v2.0.0):

| Platform | Artifact | Notes |
| :--- | :--- | :--- |
| **Linux (Portable)** | `DeepEvil-2.0.0-x86_64.AppImage` | `47 MiB` zstd SquashFS bundle (enforced `<= 80 MiB` CI budget) |
| **Linux (Debian / Ubuntu)** | `DeepEvil_2.0.0_amd64.deb` | System package with Freedesktop `.desktop` entry |
| **Linux (Arch / Preceptor OS)** | [`packaging/arch/PKGBUILD`](./packaging/arch/PKGBUILD) | Native build with `optdepends` for `llama.cpp`, `ggml-cuda`, `ggml-vulkan`, and `systemd --user` unit |
| **Windows (x86_64)** | `DeepEvil_2.0.0_x64_en-US.msi` | Windows MSI installer |
| **macOS (Apple Silicon)** | `DeepEvil_2.0.0_aarch64.dmg` | Apple Silicon disk image with Metal backend provisioning |
| **Source Archive** | `deepevil-v2.0.0.tar.gz` | Signed/checksummed release tarball |

Verify artifact integrity before running:

```bash
sha256sum -c SHA256SUMS.txt --ignore-missing
chmod +x DeepEvil-2.0.0-x86_64.AppImage
./DeepEvil-2.0.0-x86_64.AppImage
```

### Option 2: Build Desktop from Source
**Prerequisites**:
- Node.js `>= 22.5` (with built-in `node:sqlite` + FTS5)
- Rust stable (`>= 1.89`) and Cargo
- Linux system libraries: `webkit2gtk-4.1`, `gtk3`, `libsoup3`, `pkgconf`

```bash
git clone https://github.com/preceptor-os/deepevil.git
cd deepevil
npm ci --ignore-scripts

# Build the Tauri v2 desktop binary in locked release mode
cargo build --manifest-path src-tauri/Cargo.toml --release --locked --bin deepevil-desktop

# Launch DeepEvil v2.0 Desktop against the local checkout
DEEPEVIL_APP_ROOT="$PWD" ./src-tauri/target/release/deepevil-desktop
```

### Option 3: Headless Server & CLI (`deepevil-server`)
Run the Node Core Worker standalone without the desktop shell:

```bash
# Run built-in runtime, SQLite FTS5, catalog, and vendored HTMX integrity checks
node bin/deepevil-server.js doctor --json

# Start the loopback research server
node bin/deepevil-server.js start --port 3000 --host 127.0.0.1
```

Optional CLI overrides: `--config-dir <dir>`, `--data-dir <dir>`, `--db-path <path>`.

### Option 4: Hardened Docker Compose
The default stack runs standalone on a digest-pinned `node:22.23.5-alpine3.23` image (zero C++ toolchain, non-root `node` user, read-only root filesystem, `cap_drop: [ALL]`, `no-new-privileges:true`), bound to `127.0.0.1:8240` with SQLite FTS5 memory:

```bash
# Standalone default (SQLite FTS5 + keyless 7-pole search)
docker compose up -d --build

# Opt-in companion profiles (each image is digest-pinned and loopback-bound)
docker compose --profile searxng up -d
docker compose --profile qdrant up -d
docker compose --profile legacy-ollama up -d
```

---

## Architecture & Security Model

```mermaid
flowchart LR
    SHELL["Tauri v2 Desktop Shell (Rust)\nksni Tray / Hardware Probe / OCI SHA-256\nSSRF Egress Proxy / Navigation Lock"]
    UI["DeepEvil UI v2.0\nOnboarding / 5-Tier Manager\nSandboxed Split-View Reader"]
    CORE["Core Worker (Node.js >= 22.5)\n127.0.0.1 Ephemeral Port\nDual-Mode Loopback Auth"]
    LLAMA["Embedded llama-server\nCUDA / Vulkan / Metal / CPU\n5-Tier eriktonon/* (0-Copy Ollama)"]
    SEARCH["7-Pole Worldwide Federation\nDDG / Bing RSS / GNews / Wikipedia QID\nOpenAlex / ArXiv / GitHub / Runet"]
    EXT["Tier-1 Readability + Tier-2 Lightpanda\nRust Egress Proxy + Anti-CAPTCHA"]
    SQLITE[("node:sqlite WAL + FTS5\nZero-ABI Local Memory\n0700/0600 XDG / AppData")]
    AUX["Auxiliary Reader Window\nIncognito / HTTPS 443 / Zero IPC"]

    SHELL --> UI
    SHELL -->|"supervises + PR_SET_PDEATHSIG"| CORE
    SHELL -->|"supervises + OOM -ngl backoff"| LLAMA
    SHELL -->|"opens external source"| AUX
    UI <-->|"htmx + SSE + exact-port ACL"| CORE
    CORE --> SEARCH --> EXT
    CORE <-->|"OpenAI SSE Bearer"| LLAMA
    CORE <-->|"BM25 + WAL"| SQLITE
```

### Security Invariants

| Boundary | Enforcement Mechanism |
| :--- | :--- |
| **Dual-Mode Loopback Auth** | Desktop startup exchanges a single-use cryptographic nonce at `GET /_auth/bootstrap` for a port-scoped `HttpOnly; SameSite=Strict` cookie (using `<meta http-equiv="refresh">` for WebKitGTK cookie commitment). Sidecar and programmatic calls use constant-time Bearer validation. |
| **Exact-Port Tauri v2 ACL** | Privileged IPC (`src-tauri/capabilities/default.json`, 11 explicit commands) applies only to the `"main"` window. Wildcards (`127.0.0.1:*`) are rejected; `CapabilityBuilder` binds the exact ephemeral Core Worker port at launch, and `.on_navigation` permits only `tauri://localhost/*`, `http://127.0.0.1:<core_port>/*`, and exact `about:srcdoc` / `about:blank` subframes. |
| **Sandboxed Split-View Reader** | Extracted source HTML passes through a `linkedom` AST sanitizer and renders inside `<iframe sandbox="" srcdoc="...">` with zero `allow-scripts`, zero `allow-same-origin`, and strict CSP without `'unsafe-inline'`. `POST /api/sources/:sourceId/ask` wraps untrusted web content in a per-request cryptographic nonce tag (`<UNTRUSTED_WEB_SOURCE_<nonce>>`). |
| **Auxiliary Browser Windows** | External pages open in unprivileged `reader-aux-*` windows (max 3 concurrent) with `.incognito(true)` ephemeral storage, zero Tauri IPC capabilities, popup/download denial, strict `https://` port `443` enforcement, and fail-closed DNS SSRF checks on every redirect. |
| **Rust Egress Proxy & Anti-CAPTCHA** | Lightpanda refuses execution without `DEEPEVIL_EGRESS_PROXY` (`ERR_LIGHTPANDA_EGRESS_PROXY_REQUIRED`). The authenticated proxy blocks loopback, RFC 1918, link-local, cloud metadata (`169.254.169.254`), and `.local`/`.internal` targets. The anti-CAPTCHA sentinel detects Cloudflare Turnstile, hCaptcha, reCAPTCHA, DDoS-Guard, and DataDome challenges and falls back cleanly without attempting bypass. |
| **Supply-Chain & Filesystem** | Model weights and GPU runtime packs require allowlisted hosts, SHA-256 verification, and zero-symlink `.so` extraction. User data and config paths enforce `0700`/`0600` POSIX permissions under XDG/AppData. `llama-server` runs with `--no-webui` and automatic `-ngl` OOM backoff (`99 -> 32 -> 16 -> 0`). |
| **Telemetry** | Zero usage tracking, crash reporting, or external cloud calls unless explicitly configured. |

---

## HTTP API Endpoints

| Method | Path | Purpose |
| :--- | :--- | :--- |
| `GET` | `/` | Main desktop and web interface (Command Deck, model controls, Split-View Source Reader) |
| `GET` | `/_auth/bootstrap` | Exchanges single-use desktop nonce for a port-scoped `HttpOnly; SameSite=Strict` cookie |
| `GET` | `/health` | Standalone health status (`node:sqlite`, `llama-server`/Ollama, Lightpanda, optional Qdrant) |
| `POST` | `/ask` | Starts a 7-pole research turn or contextual follow-up |
| `GET` | `/stream/:turnId` | Server-Sent Events stream (`status`, `sources`, `answer`, `done`) with automatic local LLM fallback when 0 web sources are extractable |
| `POST` | `/api/search` | Canonical JSON 7-pole research endpoint for integrations and SDK clients |
| `GET` | `/api/sources/:sourceId/reader` | Returns `linkedom`-sanitized excerpt and isolated `sandboxSrcdoc` HTML for the split reader |
| `POST` | `/api/sources/:sourceId/ask` | Creates a source-anchored turn wrapped in `<UNTRUSTED_WEB_SOURCE_<nonce>>` |
| `GET` | `/api/memory/search` | Offline local search across saved turns via SQLite FTS5 BM25 |
| `GET` | `/api/models` | Lists the `eriktonon/*` catalog enriched with installed, 0-Copy Ollama, and active status |
| `POST` | `/api/runtime/active-model` | Synchronizes active model state between the Rust supervisor and Core Worker during live hot-swap |
| `GET` / `PATCH` | `/api/settings` | Masked read and `0600`-persisted update of non-privileged runtime preferences |
| `GET` / `DELETE` | `/conversations/:id` | Loads (also aliased at `/c/:id`) or deletes a conversation across SQLite and optional Qdrant |
| `POST` | `/turns/:turnId/rewrite` | Re-generates an answer with another model using cached sources (`0ms` web search) |
| `POST` | `/turns/:turnId/stop` | Immediately aborts active streaming generation for a turn |
| `GET` | `/turns/:turnId/translate/stream` | Streams SSE translation (`pt-BR`, `en`, `es`, `fr`, `de`, `ja`, `ko`, `zh`, `ru`) preserving inline `[1][2]` citations |
| `GET` | `/turns/:turnId/export.md` | Exports the full research dossier and cited sources as Markdown |

---

## Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `HOST` | `127.0.0.1` | Loopback bind address for `deepevil-server` |
| `PORT` | `3000` | HTTP port in headless mode (desktop supervisor assigns an ephemeral loopback port) |
| `LLM_PROVIDER` | `llama-server` | Active inference provider (`llama-server`, `ollama`, `anthropic`, `openai`) |
| `LLAMA_BASE_URL` | `http://127.0.0.1:8081` | OpenAI-compatible base URL for `llama-server` |
| `LLAMA_MODEL` | `eriktonon/deepseek-v4.1-flash-1017:9b` | Default sovereign model identifier |
| `LLAMA_CTX_SIZE` | `16384` | Context window size passed to `llama-server` |
| `LLAMA_API_KEY` | *(supervisor-injected)* | Bearer token required by `llama-server` (auto-generated in desktop mode) |
| `OLLAMA_BASE_URL` | `http://127.0.0.1:11434` | Local Ollama endpoint when `LLM_PROVIDER=ollama` |
| `OLLAMA_MODEL` | `eriktonon/deepseek-v4.1-flash-1017:9b` | Model tag when using the Ollama provider |
| `SEARCH_PROVIDER` | `keyless` | Web federation backend (`keyless`, `searxng`, `brave`) |
| `SEARXNG_URL` | `http://127.0.0.1:8888` | Local SearXNG endpoint when `SEARCH_PROVIDER=searxng` |
| `BRAVE_SEARCH_API_KEY` | *(empty)* | Optional Brave Search API key when `SEARCH_PROVIDER=brave` |
| `LIGHTPANDA_ENABLED` | `true` | Enables Tier-2 on-demand SPA extraction (requires `DEEPEVIL_EGRESS_PROXY`) |
| `LIGHTPANDA_TIMEOUT_MS` | `8000` | Per-page Lightpanda extraction timeout in milliseconds |
| `DEEPEVIL_EGRESS_PROXY` | *(supervisor-injected)* | Authenticated Rust SSRF egress proxy URL required for Lightpanda |
| `PAGE_FETCH_TIMEOUT_MS` | `6500` | Tier-1 HTTP fetch timeout per source in milliseconds |
| `MAX_CHARS_PER_SOURCE` | `5500` | Maximum extracted character budget retained per source |
| `DB_PATH` | *(OS XDG / AppData)* | Explicit override for the `deepevil.sqlite` database path |
| `DEEPEVIL_DATA_DIR` | *(OS XDG / AppData)* | Override user-isolated data directory (`0700`) |
| `DEEPEVIL_CONFIG_DIR` | *(OS XDG / AppData)* | Override user-isolated config directory (`0700`/`0600`) |
| `QDRANT_ENABLED` | `false` | Enables opt-in Qdrant vector sync alongside SQLite FTS5 |
| `QDRANT_URL` | `http://127.0.0.1:6333` | Qdrant HTTP URL when `QDRANT_ENABLED=true` |
| `QDRANT_COLLECTION` | `deepevil_conversations_v2` | Target Qdrant collection name |
| `DEEPEVIL_APP_ROOT` | *(auto-detected)* | Explicit repository root when running `deepevil-desktop` from a source build |
| `DEEPEVIL_UI_LANG` | `en` *(or OS locale)* | Explicit UI language override (`en`, `pt-BR`, `es`, `fr`, `de`, `ja`, `ko`, `zh`, `ru`) |
| `WEBKIT_DISABLE_DMABUF_RENDERER` | `1` *(auto-set on Linux)* | Disables WebKitGTK DMABUF rendering to prevent NVIDIA/Wayland blank frames |

---

## Project Structure

```text
deepevil/
├── bin/
│   └── deepevil-server.js       # Headless daemon CLI & `doctor` integrity checker
├── catalog/
│   ├── models.json              # Sovereign 5-tier eriktonon/* SHA-256 catalog
│   └── runtimes.json            # Pinned llama-server (CUDA/Vulkan/Metal/CPU) & Lightpanda packs
├── packaging/
│   ├── appimage/                # zstd AppImage builder (<= 80 MiB gate) & AppRun
│   └── arch/                    # Arch/Preceptor OS PKGBUILD, .desktop, systemd --user unit
├── public/
│   ├── i18n.js                  # Shared zero-dependency 9-language i18n engine (Node SSR + Browser)
│   ├── app.js                   # Frontend controller, SSE client, Split-View Reader, language switcher
│   ├── desktop-bridge.js        # Tauri v2 IPC bridge (hardware probe, model manager, aux windows)
│   ├── styles.css               # Graphite Sovereign Dark theme (WCAG 2.1 AAA)
│   ├── vendor/htmx.min.js       # Vendored HTMX verified by SHA-256
│   └── screenshots/             # Native English v2.0 release UI captures
├── src/
│   ├── server.js                # Express loopback server, Dual-Mode auth, SSE & REST routes
│   ├── db.js                    # Zero-ABI node:sqlite WAL + FTS5 BM25 persistence
│   ├── search.js                # 7-pole worldwide federation + keyless Bing RSS
│   ├── search/                  # Query planner, translator, dedup, and reranker
│   ├── extractor.js             # Tier-1 Readability, linkedom AST sanitizer, anti-CAPTCHA sentinel
│   ├── lightpanda.js            # Fail-closed Tier-2 Lightpanda SPA extractor
│   ├── llm.js                   # OpenAI SSE / llama-server / Ollama / Claude / GPT synthesis
│   ├── catalog.js               # Catalog loader & namespace/digest validator
│   ├── paths.js                 # Cross-platform XDG/AppData resolver (0700/0600)
│   ├── security.js              # SSRF, CSP, auth token, and output sanitization guards
│   ├── render.js                # Server-side HTML templates & source card renderer
│   └── qdrant.js                # Opt-in Qdrant vector synchronization
├── src-tauri/
│   ├── Cargo.toml               # Rust desktop supervisor crate (edition 2021, MSRV 1.89)
│   ├── capabilities/default.json # Exact-window Tauri v2 IPC capability manifest
│   └── src/
│       ├── main.rs / lib.rs     # Desktop entry point, Wayland DMABUF guard, IPC commands
│       ├── supervisor/          # core_worker, llama (-ngl backoff), lightpanda supervisors
│       ├── downloader.rs        # OCI + HF SHA-256 downloader & 0-Copy Ollama blob linker
│       ├── egress_proxy.rs      # Authenticated SSRF-enforcing HTTP/CONNECT egress proxy
│       ├── hardware.rs          # CPU/RAM/GPU --list-devices probe & VRAM tier advisor
│       ├── windows.rs           # Main navigation lock & isolated .incognito(true) aux windows
│       ├── tray.rs              # Pure-Rust ksni DBus StatusNotifierItem tray
│       └── config.rs            # Persistent settings & Ollama blob path discovery
├── tests/                       # 76 Node tests (FTS5, security, i18n, eval, UI, packaging)
├── Dockerfile                   # Hardened multi-stage Node 22.23.5 Alpine image
└── docker-compose.yml           # Standalone-first compose with opt-in companion profiles
```

---

## Testing & Verification

The v2.0.0 release passes `135/135` automated checks (`76` Node core/security/FTS5/i18n/UI/packaging tests, `44` Rust Tauri supervisor/SSRF/downloader/OOM/tray tests, and `15` LLM Foundry search evaluation tests) with `0` Clippy warnings.

```bash
# 1. Node Core Worker suite (76 tests)
npm test

# 2. Rust Tauri supervisor, SSRF proxy, OOM backoff & downloader suite (44 tests)
cargo test --manifest-path src-tauri/Cargo.toml --locked

# 3. Strict Rust lint gate (0 warnings)
cargo clippy --manifest-path src-tauri/Cargo.toml --locked --all-targets -- -D warnings

# 4. Runtime environment, node:sqlite FTS5, catalog & vendored asset check
node bin/deepevil-server.js doctor --json
```

---

## Contributing

1. Create a focused branch from `main` using `feat/<scope>`, `fix/<scope>`, or `docs/<scope>`.
2. Follow [Conventional Commits](https://www.conventionalcommits.org/) (`feat(reader): ...`, `fix(supervisor): ...`, `docs: ...`).
3. Ensure `npm test`, `cargo test --manifest-path src-tauri/Cargo.toml --locked`, and `cargo clippy --manifest-path src-tauri/Cargo.toml --locked --all-targets -- -D warnings` pass with zero failures before opening a pull request.
4. Keep catalog changes pinned by SHA-256 digest and avoid introducing external telemetry or unpinned binary URLs.

---

## License

Architected and maintained by **Erik Tonon** ([`@eriktonon`](https://github.com/eriktonon) · [`ollama.com/eriktonon`](https://ollama.com/eriktonon)).  
Licensed under the **Apache License 2.0**. See [LICENSE](./LICENSE) for details.
