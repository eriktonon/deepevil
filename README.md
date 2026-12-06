# DeepEvil v2.0.0 — Sovereign Installable AI Research Engine & Desktop App

[![Version: v2.0.0](https://img.shields.io/badge/Version-v2.0.0-141418?style=for-the-badge&labelColor=0a0a0c&color=c99e56)](https://github.com/eriktonon/deepevil/releases/tag/v2.0.0)
[![Desktop: Tauri v2 + Rust](https://img.shields.io/badge/Desktop-Tauri_v2_%2B_Rust-1b1b21?style=for-the-badge&labelColor=0a0a0c&color=7da4e0)](./src-tauri)
[![Tests: 129/129 Passing](https://img.shields.io/badge/Tests-129%2F129_Passing_(Node_%2B_Rust_%2B_Foundry)-141418?style=for-the-badge&labelColor=0a0a0c&color=69b385)](./tests)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-141418?style=for-the-badge&labelColor=0a0a0c&color=de7368)](./LICENSE)

<p align="left">
  <strong>Architected by Erik Tonon</strong> · <strong>EdgeSearch &amp; PE-AGENTS-IBM Ecosystem</strong><br>
  <em>Tauri v2 Native Desktop · Embedded <code>llama-server</code> (CUDA / Vulkan / Metal / CPU) · Sovereign 5-Tier Catalog (<code>eriktonon/*</code>) with 0-Copy Ollama Reuse · 7-Pole Worldwide Research Federation · Split-View Source Reader · Zero-ABI <code>node:sqlite</code> + FTS5 · Zero Telemetry</em>
</p>

---

## O que é o DeepEvil v2.0?

O **DeepEvil (`v2.0.0`)** evoluiu de um servidor web local para uma **aplicação desktop completa, leve e instalável** (*Research Engine + AI Headless Browser + Embedded Local LLM*), sem dependência obrigatória de daemon Ollama ou banco vetorial externo e com **zero telemetria**.

### Novidades Principais da Versão `v2.0.0`

1. **Shell Desktop Nativo em Tauri v2 + Rust (`src-tauri/`)**
   - Binário otimizado (`~15 MiB` em Linux x86_64) com bandeja nativa pure-Rust (`ksni` DBus StatusNotifierItem), integração Freedesktop/Wayland, `WEBKIT_DISABLE_DMABUF_RENDERER=1` para NVIDIA/Wayland e `PR_SET_PDEATHSIG` anti-processos órfãos.
   - Autenticação loopback **Dual-Mode** (`/_auth/bootstrap` nonce atômico -> cookie `HttpOnly; SameSite=Strict` port-scoped) e ACL Tauri v2 travada na porta efêmera exata (`http://127.0.0.1:<porta>/*`, zero wildcards).

2. **Motor LLM Embutido (`llama-server`) com Auto-Provisionamento GPU Verificado**
   - Sonda real `--list-devices` e provisão automática verificada por SHA-256 para **CUDA 13.x / CUDA 12.8 / Vulkan / Metal / CPU** (materialização segura de `.so` sem symlinks).
   - Fallback determinístico de OOM em `-ngl` (`99 -> 32 -> 16 -> 0`), `--no-webui`, `--reasoning-budget 0`, lazy auto-wake idempotente, hot-swap de modelos sem reiniciar o app e auto-unload por ociosidade para liberar VRAM.

3. **Catálogo Soberano 5 Tiers (`eriktonon/*`) + Reuso Ollama 0-Copy**
   - Catálogo em [catalog/models.json](./catalog/models.json) travado exclusivamente em modelos `eriktonon/*` (`Eco 2B`, `Leve 4B`, `Equilibrado 8B/9B`, `Padrão Search 9B`, `Deep Research 27B/30B`) com download via **Ollama OCI Registry** + fallback **Hugging Face** e verificação SHA-256 obrigatória.
   - **Reuso 0-Copy (`FICLONE` CoW / hardlink)** automático de blobs já presentes em `~/.ollama/models/blobs`, `/var/lib/ollama/blobs` e `/usr/share/ollama/.ollama/models/blobs` — sem duplicar gigabytes em disco e sem mutar o cache do Ollama.
   - **First-Run Hardware Onboarding Wizard** e **Model Manager UI** recomendando o tier ideal considerando **VRAM livre real** (`vram_free_mib`).

4. **Split-View Source Reader + Janelas Auxiliares Isoladas + Fallback SPA Lightpanda**
   - Painel lateral em tela dividida renderizando trechos sanitizados via AST `linkedom` em `<iframe sandbox="">` (zero `allow-scripts`, zero `allow-same-origin`, CSP sem `'unsafe-inline'`) e mini-compositor **"Perguntar sobre esta página"** protegido com delimitador criptográfico anti-prompt-injection (`<UNTRUSTED_WEB_SOURCE_nonce>`).
   - Botão **"Abrir página interativa"** abre uma janela auxiliar anônima (`.incognito(true)`), sem IPC Tauri, restrita a `https://` porta `443` com validação DNS SSRF fail-closed.
   - Fallback sob demanda via **Lightpanda** (atrás de proxy de saída Rust SSRF-enforcing com sentinela anti-CAPTCHA) e degradação graciosa para Readability + conhecimento local direto quando 0 fontes web forem extraíveis.

5. **Persistência Zero-ABI (`node:sqlite` + FTS5) & XDG/AppData Isolado**
   - Remoção definitiva do addon C++ `better-sqlite3` (`-41 MB` e fim de quebras de ABI V8 em Arch rolling): persistência nativa via `node:sqlite` (`DatabaseSync`) + índice **FTS5 BM25** (`/api/memory/search`) em `$XDG_DATA_HOME/deepevil/deepevil.sqlite` (`0700`/`0600`), com Qdrant opcional opt-in (`standalone-fts5`).
   - Busca multipolar 7 polos (`US · CN · DE · JP · KR · RU · BR`) reforçada com **Bing RSS keyless** anti-envenenamento e fallback automático para o modelo local.

6. **Empacotamento Multi-OS, CI Dual & LLM Foundry**
   - Arch/Preceptor OS [PKGBUILD](./packaging/arch/PKGBUILD) (com `optdepends` para `ggml-cuda`/`ggml-vulkan`), Linux [AppImage](./packaging/appimage/build-appimage.sh) (`<= 80 MiB`), [Dockerfile](./Dockerfile) Node 22.23.5 hardened (zero toolchain C++), [docker-compose.yml](./docker-compose.yml) com perfis opt-in, pipelines [.gitlab-ci.yml](./.gitlab-ci.yml) e [.github/workflows/ci-release.yml](./.github/workflows/ci-release.yml).

---

## Interface (`Graphite & Obsidian Sovereign Dark` · WCAG 2.1 AAA)

### 1. Tela Inicial — Graphite Sovereign Dark, Wordmark Mineral & Botões Usinados
![DeepEvil Home Screen](./public/screenshots/deepevil-home.png)

### 2. Visão de Pesquisa & Síntese — Fontes Verificadas com Badges Âmbar-Champagne & Leitura `72ch` AAA
![DeepEvil 7-Pole Global Research](./public/screenshots/deepevil-p2p-research.png)

### 3. Rodapé de Citações Verificadas, Trechos Extraídos & Barra de Ações Táticas
![DeepEvil Verified Footnotes & Tactical Action Bar](./public/screenshots/deepevil-3d-github.png)

---

## Instalação & Execução

### Opção 1: Instaladores Prontos (Releases)
Baixe os artefatos verificados por `SHA256SUMS.txt` em [GitHub Releases](https://github.com/eriktonon/deepevil/releases):
- **Linux:** `.AppImage` (`<= 80 MiB`), `.deb` ou Arch/Preceptor OS `PKGBUILD` (`packaging/arch/PKGBUILD`)
- **Windows:** `.msi`
- **macOS (Apple Silicon):** `.dmg`

### Opção 2: Rodar o Desktop a partir do Código-Fonte (Linux / Arch / Ubuntu)

**Pré-requisitos:** Node.js `>= 22.5` (com `node:sqlite`), Rust stable + Cargo, `webkit2gtk-4.1`, `gtk3`, `libsoup3`.

```bash
git clone https://github.com/eriktonon/deepevil.git
cd deepevil
npm ci --ignore-scripts

# Validar Core Node (72 testes) e Supervisor Rust (42 testes + clippy)
npm test
cargo test --manifest-path src-tauri/Cargo.toml --locked
cargo clippy --manifest-path src-tauri/Cargo.toml --locked --all-targets -- -D warnings

# Compilar e abrir o DeepEvil v2.0 Desktop
cargo build --manifest-path src-tauri/Cargo.toml --release --locked --bin deepevil-desktop
DEEPEVIL_APP_ROOT="$PWD" ./src-tauri/target/release/deepevil-desktop
```

### Opção 3: Modo Servidor Headless / CLI (`deepevil-server`)

```bash
node bin/deepevil-server.js doctor --json
node bin/deepevil-server.js start --port 3000 --host 127.0.0.1
```

### Opção 4: Docker Hardened (Standalone ou Perfis Opt-In)

```bash
# Standalone (SQLite FTS5, sem dependência externa)
docker compose up -d --build

# Com perfis opcionais (SearXNG, Qdrant e/ou Ollama)
docker compose --profile searxng --profile qdrant up -d
```

---

## Arquitetura do Sistema (`v2.0.0`)

```mermaid
flowchart LR
    SHELL["Tauri v2 Desktop Shell (Rust)\nTray ksni · Hardware Probe · OCI SHA-256 Downloader\nEgress SSRF Proxy · Navigation Lock"]
    UI["DeepEvil UI v2.0 (Graphite Sovereign Dark)\nOnboarding · 5-Tier Manager · Split-View <iframe sandbox=''>"]
    CORE["Core Worker (Node.js >= 22.5 + Express)\n127.0.0.1:<ephemeral> · Dual-Mode Auth"]
    LLAMA["Sidecar llama-server\nCUDA / Vulkan / Metal / CPU\n5-Tier eriktonon/* (0-Copy Ollama)"]
    SEARCH["7-Pole Research Federation\nDDG · Bing RSS · GNews · Wikipedia QID\nOpenAlex · ArXiv · GitHub · Yandex/Runet"]
    EXT["Extrator Readability + Lightpanda SPA\n(via Rust Egress Proxy SSRF + Anti-CAPTCHA)"]
    SQLITE[("SQLite WAL + FTS5\n(node:sqlite · Zero C++ ABI)")]
    AUX["Auxiliary Reader Window\n(.incognito(true) · HTTPS:443 · Zero IPC)"]

    SHELL --> UI
    SHELL -->|"supervisiona + PR_SET_PDEATHSIG"| CORE
    SHELL -->|"supervisiona + OOM -ngl backoff"| LLAMA
    SHELL -->|"Abre fonte externa"| AUX
    UI <-->|"htmx + SSE + IPC ACL exata"| CORE
    CORE --> SEARCH --> EXT
    CORE <-->|"OpenAI SSE Bearer"| LLAMA
    CORE <-->|"0700/0600 XDG"| SQLITE
```

---

## Endpoints Principais

| Método | Rota | Descrição |
| :--- | :--- | :--- |
| `GET` | `/` | Interface principal do **DeepEvil v2.0** (Command Deck, Modais Desktop UX e Split-View Source Reader) |
| `GET` | `/_auth/bootstrap` | Troca nonce único de inicialização Desktop por cookie `HttpOnly; SameSite=Strict` port-scoped |
| `POST` | `/ask` | Inicia um novo turno de pesquisa multipolar ou *follow-up* mantendo o contexto |
| `GET` | `/stream/:turnId` | Stream SSE em tempo real (`status`, `sources`, `answer`, `done`) com Frame Batching e fallback local |
| `POST` | `/api/search` | Contrato JSON canônico de busca multipolar (consumido por integrações e `deepevil-sdk`) |
| `GET` | `/api/sources/:id/reader` | Retorna trecho sanitizado via AST `linkedom` e `sandboxSrcdoc` isolado para o painel leitor |
| `POST` | `/api/sources/:id/ask` | Cria turno ancorado exclusivamente na fonte com delimitador criptográfico anti-prompt-injection |
| `GET` | `/api/memory/search` | Busca local 100% offline via **SQLite FTS5 BM25** |
| `GET` | `/api/models` | Lista o catálogo soberano `eriktonon/*` enriquecido com status local/0-Copy e modelos ativos |
| `GET` / `PATCH` | `/api/settings` | Leitura mascarada e atualização segura (`0600`) de preferências não-privilegiadas |
| `POST` | `/turns/:turnId/rewrite` | Regera resposta com outro modelo reutilizando fontes em cache (`0ms` de busca web) |
| `POST` | `/turns/:turnId/stop` | Interrompe imediatamente a geração em andamento |
| `GET` | `/turns/:turnId/translate/stream` | Tradução via SSE (`pt-BR`, `en`, `es`, `fr`, `de`, `ja`, `ko`, `zh`, `ru`) preservando citações `[1][2]` |
| `GET` | `/turns/:turnId/export.md` | Exporta o dossiê completo com fontes em Markdown (`.md`) |
| `GET` | `/health` | Healthcheck BTM standalone (`node:sqlite` + `llama-server`/Ollama + Lightpanda + Qdrant opt-in) |

---

## Licença & Autor

Desenvolvido por **Erik Tonon** ([`@eriktonon`](https://github.com/eriktonon) · [`ollama.com/eriktonon`](https://ollama.com/eriktonon))  
Licenciado sob **Apache License 2.0** — veja o arquivo [LICENSE](LICENSE).
