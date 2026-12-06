'use strict';

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { parseHTML } = require('linkedom');
const { Readability } = require('@mozilla/readability');
const {
  assertSafeOutboundUrl,
  isForbiddenHostname,
  isPrivateOrReservedIp,
  parsePositiveInt
} = require('./security');
const { resolveAppPaths } = require('./paths');

const MIN_READABLE_CHARS = 80;
const MAX_CONCURRENCY = 2;
const DEFAULT_TIMEOUT_MS = 8000;
const MAX_TIMEOUT_MS = 8000;
const MAX_HTML_BYTES = 2 * 1024 * 1024; // 2 MiB
const TRUSTED_SYSTEM_LIGHTPANDA_PATHS = Object.freeze([
  '/usr/bin/lightpanda',
  '/usr/local/bin/lightpanda'
]);

const SPA_MOUNT_ROOT_RE =
  /<(?:div|main|section)\b[^>]*\bid\s*=\s*["'](?:root|app|__next|__nuxt|svelte|gatsby-focus-wrapper|mount)["'][^>]*>/i;
const SPA_HYDRATION_MARKER_RE =
  /(?:__NEXT_DATA__|__NUXT__|data-reactroot|ng-version\s*=|window\.__INITIAL_STATE__|id\s*=\s*["'](?:root|__next|app)["'])/i;
const NOSCRIPT_JS_REQUIRED_RE =
  /<noscript\b[^>]*>[\s\S]*?(?:enable\s+javascript|javascript\s+(?:is\s+)?required|requires\s+javascript|turn\s+on\s+javascript|ative\s+o\s+javascript|habilite\s+o\s+javascript|need\s+to\s+enable\s+javascript)[\s\S]*?<\/noscript>/i;

function lstatOrNull(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Detecta shells SPA JS vazios ou páginas que exigem execução de JavaScript (AD-5):
 * - Texto legível < 80 caracteres em documento HTML; OU
 * - Marcadores SPA (#root, #__next, __NEXT_DATA__, data-reactroot, #app, <noscript> JS-required)
 *   com texto legível insuficiente (< 300 chars).
 */
function detectSpaShell(html = '', readableText = '') {
  const rawHtml = String(html || '');
  const cleanText = String(readableText || '').replace(/\s+/g, ' ').trim();
  const hasHtmlStructure = /<(?:html|body|div|main|script|noscript)\b/i.test(rawHtml);

  if (!hasHtmlStructure) {
    return false;
  }

  const hasSpaMarker =
    SPA_MOUNT_ROOT_RE.test(rawHtml) ||
    SPA_HYDRATION_MARKER_RE.test(rawHtml) ||
    NOSCRIPT_JS_REQUIRED_RE.test(rawHtml);

  if (cleanText.length < MIN_READABLE_CHARS) {
    return true;
  }

  if (hasSpaMarker && cleanText.length < 300) {
    return true;
  }

  return false;
}

/**
 * Valida se o proxy egress SSRF local é estritamente um loopback HTTP (`127.0.0.1:<port>`).
 */
function isValidLoopbackEgressProxyUrl(rawUrl) {
  const str = String(rawUrl || '').trim();
  if (!str) return false;
  try {
    const parsed = new URL(str);
    if (parsed.protocol !== 'http:') return false;
    if (parsed.hostname !== '127.0.0.1') return false;
    const portNum = Number.parseInt(parsed.port, 10);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return false;
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * Resolve o binário do Lightpanda respeitando AD-8:
 * - Proíbe busca em `$PATH` gravável;
 * - Permite apenas caminhos imutáveis de sistema pertencentes ao root (`/usr/bin/lightpanda`,
 *   `/usr/local/bin/lightpanda` com `uid === 0` e `(mode & 0o022) === 0`) ou binário provisionado
 *   em `$XDG_DATA_HOME/deepevil/bin/lightpanda` pertencente ao UID atual sem permissão de escrita de grupo/outros.
 */
function resolveLightpandaBinary(env = process.env, options = {}) {
  if (String(env?.LIGHTPANDA_ENABLED ?? '').trim().toLowerCase() === 'false') {
    return null;
  }

  if (typeof options.binaryPath === 'string' && options.binaryPath.trim()) {
    const explicit = path.resolve(options.binaryPath.trim());
    const st = lstatOrNull(explicit);
    if (st && st.isFile() && !st.isSymbolicLink()) {
      return explicit;
    }
    return null;
  }

  // 1. Caminhos imutáveis de sistema (root-owned, não graváveis por grupo/outros)
  if (process.platform !== 'win32') {
    for (const sysPath of TRUSTED_SYSTEM_LIGHTPANDA_PATHS) {
      const st = lstatOrNull(sysPath);
      if (
        st &&
        st.isFile() &&
        !st.isSymbolicLink() &&
        st.uid === 0 &&
        (st.mode & 0o022) === 0 &&
        (st.mode & 0o111) !== 0
      ) {
        return sysPath;
      }
    }
  }

  // 2. Binário provisionado pelo Supervisor em $XDG_DATA_HOME/deepevil/bin/lightpanda
  const paths = resolveAppPaths(env, options);
  const binName = process.platform === 'win32' ? 'lightpanda.exe' : 'lightpanda';
  const managedPath = path.join(paths.binDir, binName);
  const st = lstatOrNull(managedPath);
  if (st && st.isFile() && !st.isSymbolicLink()) {
    if (process.platform === 'win32') {
      return managedPath;
    }
    const uidOk = typeof process.getuid !== 'function' || st.uid === process.getuid();
    if (uidOk && (st.mode & 0o022) === 0 && (st.mode & 0o111) !== 0) {
      return managedPath;
    }
  }

  return null;
}

/**
 * Constrói ambiente mínimo estritamente allowlisted para o processo filho Lightpanda (AD-5 / APP-02):
 * NUNCA herda `process.env` (zero vazamento de tokens, API keys ou segredos do host).
 */
function buildMinimalLightpandaEnv(egressProxyUrl, tmpDir) {
  return {
    PATH: '/usr/bin:/bin',
    HOME: tmpDir,
    TMPDIR: tmpDir,
    HTTP_PROXY: egressProxyUrl,
    HTTPS_PROXY: egressProxyUrl,
    http_proxy: egressProxyUrl,
    https_proxy: egressProxyUrl,
    ALL_PROXY: egressProxyUrl,
    all_proxy: egressProxyUrl,
    NO_PROXY: '',
    no_proxy: ''
  };
}

/**
 * Semáforo assíncrono limitado para controlar a concorrência de páginas Lightpanda (max=2).
 */
function createSemaphore(maxConcurrent = MAX_CONCURRENCY) {
  const limit = Math.max(1, Number(maxConcurrent) || MAX_CONCURRENCY);
  let active = 0;
  const waiters = [];

  const acquire = (signal = null) => {
    if (signal?.aborted) {
      return Promise.reject(Object.assign(new Error('Aborted while waiting for Lightpanda slot'), { code: 'ABORT_ERR' }));
    }
    if (active < limit) {
      active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, signal, onAbort: null };
      if (signal) {
        entry.onAbort = () => {
          const idx = waiters.indexOf(entry);
          if (idx !== -1) {
            waiters.splice(idx, 1);
            reject(Object.assign(new Error('Aborted while waiting for Lightpanda slot'), { code: 'ABORT_ERR' }));
          }
        };
        signal.addEventListener('abort', entry.onAbort, { once: true });
      }
      waiters.push(entry);
    });
  };

  const release = () => {
    active = Math.max(0, active - 1);
    while (waiters.length > 0 && active < limit) {
      const next = waiters.shift();
      if (next.onAbort && next.signal) {
        next.signal.removeEventListener('abort', next.onAbort);
      }
      active += 1;
      next.resolve();
    }
  };

  return {
    acquire,
    release,
    getActiveCount: () => active
  };
}

const defaultLightpandaSemaphore = createSemaphore(MAX_CONCURRENCY);

function createEphemeralProfileDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deepevil-lp-'));
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(dir, 0o700);
    } catch (_) {}
  }
  return dir;
}

function forceKillChild(child) {
  if (!child || child.killed || child.exitCode !== null) return;
  try {
    child.kill('SIGKILL');
  } catch (_) {}
}

/**
 * Executa a extração Tier-2 via Lightpanda com defesa em profundidade (AD-5 / APP-02):
 * 1) Bloqueia via `assertSafeOutboundUrl` ANTES de spawnar (retorna `ERR_SSRF_BLOCKED`);
 * 2) Fail-closed obrigatório sem `DEEPEVIL_EGRESS_PROXY` (`ERR_LIGHTPANDA_EGRESS_PROXY_REQUIRED`);
 * 3) Degrada limpo para `tier2_unavailable` quando desabilitado ou binário ausente;
 * 4) Semáforo `maxConcurrency = 2`, timeout OS `SIGKILL <= 8000ms`, `MAX_HTML_BYTES = 2 MiB`,
 *    perfil efêmero `0700` e ENV mínimo allowlisted sem herdar `process.env`.
 */
async function extractWithLightpanda(targetUrl, options = {}) {
  const env = options.env || process.env;
  const enabledFlag =
    options.enabled !== undefined
      ? Boolean(options.enabled)
      : String(env.LIGHTPANDA_ENABLED ?? 'true').trim().toLowerCase() !== 'false';

  if (!enabledFlag) {
    return {
      ok: false,
      reason: 'tier2_unavailable',
      code: 'ERR_LIGHTPANDA_UNAVAILABLE'
    };
  }

  // 1a. Validação estática SSRF imediata (protocolo, credenciais, hostnames internos, IPs literais) sem DNS nem spawn
  const rawStr = String(targetUrl || '').trim();
  let preParsed;
  try {
    if (!rawStr || /[\u0000-\u001f\u007f]/.test(rawStr)) {
      throw new Error('URL inválida ou contendo caracteres de controle.');
    }
    preParsed = new URL(rawStr);
    if (preParsed.protocol !== 'http:' && preParsed.protocol !== 'https:') {
      throw new Error(`Protocolo bloqueado: ${preParsed.protocol}`);
    }
    if (preParsed.username || preParsed.password) {
      throw new Error('Credenciais embutidas na URL são proibidas.');
    }
    const cleanHost = preParsed.hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    if (!cleanHost || isForbiddenHostname(cleanHost)) {
      throw new Error(`Hostname interno/reservado bloqueado: ${cleanHost}`);
    }
    if (net.isIP(cleanHost) !== 0 && isPrivateOrReservedIp(cleanHost)) {
      throw new Error(`IP privado/reservado bloqueado: ${cleanHost}`);
    }
  } catch (err) {
    return {
      ok: false,
      reason: 'tier2_ssrf_blocked',
      code: 'ERR_SSRF_BLOCKED',
      error: err?.message || 'Target URL blocked by SSRF guard.'
    };
  }

  // 2. Fail-closed: Lightpanda JAMAIS pode ser invocado sem proxy egress SSRF local (APP-02)
  const egressProxyUrl = String(options.egressProxyUrl ?? env.DEEPEVIL_EGRESS_PROXY ?? '').trim();
  if (!isValidLoopbackEgressProxyUrl(egressProxyUrl)) {
    return {
      ok: false,
      reason: 'tier2_egress_proxy_required',
      code: 'ERR_LIGHTPANDA_EGRESS_PROXY_REQUIRED'
    };
  }

  // 3. Resolução segura do binário (ou spawnFn injetado em testes)
  const spawnFn = options.spawnFn || spawn;
  const binaryPath = options.binaryPath || resolveLightpandaBinary(env, options);
  if (!binaryPath && spawnFn === spawn) {
    return {
      ok: false,
      reason: 'tier2_unavailable',
      code: 'ERR_LIGHTPANDA_UNAVAILABLE'
    };
  }

  // 1b. Validação SSRF completa com resolução DNS (todos os registros A/AAAA) ANTES de spawnar
  let validatedUrl;
  try {
    const ssrfResult = await assertSafeOutboundUrl(preParsed.toString(), {
      lookupFn: options.lookupFn,
      signal: options.signal
    });
    validatedUrl = ssrfResult.url;
  } catch (err) {
    return {
      ok: false,
      reason: 'tier2_ssrf_blocked',
      code: 'ERR_SSRF_BLOCKED',
      error: err?.message || 'Target URL blocked by SSRF guard.'
    };
  }

  const semaphore = options.semaphore || defaultLightpandaSemaphore;
  const timeoutMs = parsePositiveInt(
    options.timeoutMs ?? env.LIGHTPANDA_TIMEOUT_MS,
    DEFAULT_TIMEOUT_MS,
    200,
    MAX_TIMEOUT_MS
  );
  const maxHtmlBytes = parsePositiveInt(options.maxHtmlBytes, MAX_HTML_BYTES, 1024, MAX_HTML_BYTES);
  const signal = options.signal || null;

  try {
    await semaphore.acquire(signal);
  } catch (_) {
    return {
      ok: false,
      reason: 'tier2_aborted',
      code: 'ABORT_ERR'
    };
  }

  let tmpDir = null;
  try {
    tmpDir = createEphemeralProfileDir();
    const minimalEnv = buildMinimalLightpandaEnv(egressProxyUrl, tmpDir);
    const args = Array.isArray(options.args) ? options.args : ['fetch', '--dump', validatedUrl];

    const runResult = await new Promise((resolve) => {
      let child;
      try {
        child = spawnFn(binaryPath || 'lightpanda', args, {
          env: minimalEnv,
          cwd: tmpDir,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true
        });
      } catch (spawnErr) {
        resolve({ ok: false, reason: 'tier2_unavailable', code: 'ERR_LIGHTPANDA_UNAVAILABLE', error: spawnErr.message });
        return;
      }

      const chunks = [];
      let totalBytes = 0;
      let truncated = false;
      let timedOut = false;
      let settled = false;

      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
        resolve(outcome);
      };

      const onAbort = () => {
        forceKillChild(child);
        finish({ ok: false, reason: 'tier2_aborted', code: 'ABORT_ERR' });
      };

      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const killTimer = setTimeout(() => {
        timedOut = true;
        forceKillChild(child);
      }, timeoutMs);
      if (typeof killTimer.unref === 'function') {
        killTimer.unref();
      }

      if (child.stdout) {
        child.stdout.on('data', (chunk) => {
          if (settled || truncated) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.length;
          if (totalBytes > maxHtmlBytes) {
            const allowed = buf.subarray(0, Math.max(0, buf.length - (totalBytes - maxHtmlBytes)));
            if (allowed.length > 0) chunks.push(allowed);
            truncated = true;
            try {
              child.stdout.destroy();
            } catch (_) {}
            forceKillChild(child);
            return;
          }
          chunks.push(buf);
        });
      }

      if (child.stderr) {
        child.stderr.on('data', () => {
          // Drena stderr para evitar bloqueio do pipe sem vazar logs sensíveis
        });
      }

      child.on('error', (err) => {
        finish({
          ok: false,
          reason: 'tier2_unavailable',
          code: 'ERR_LIGHTPANDA_UNAVAILABLE',
          error: err?.message || String(err)
        });
      });

      child.on('close', (exitCode, termSignal) => {
        if (timedOut) {
          finish({ ok: false, reason: 'tier2_timeout', code: 'ERR_LIGHTPANDA_TIMEOUT' });
          return;
        }
        if (signal?.aborted) {
          finish({ ok: false, reason: 'tier2_aborted', code: 'ABORT_ERR' });
          return;
        }
        const html = Buffer.concat(chunks).toString('utf-8');
        if ((exitCode !== 0 && !truncated) || !html.trim()) {
          finish({
            ok: false,
            reason: termSignal === 'SIGKILL' ? 'tier2_timeout' : 'tier2_unavailable',
            code: termSignal === 'SIGKILL' ? 'ERR_LIGHTPANDA_TIMEOUT' : 'ERR_LIGHTPANDA_UNAVAILABLE'
          });
          return;
        }
        finish({ ok: true, html, truncated });
      });
    });

    if (!runResult.ok) {
      return runResult;
    }

    const html = runResult.html;
    const { document: doc } = parseHTML(html);
    try {
      Object.defineProperty(doc, 'baseURI', { value: validatedUrl, configurable: true });
    } catch (_) {}

    const rawDocTitle = String(doc.title || '').trim();
    doc.querySelectorAll('script, style, noscript, iframe, svg, canvas, form, nav, footer').forEach((el) => {
      el.remove();
    });

    const reader = new Readability(doc);
    const article = reader.parse();
    const rawText = String(article?.textContent || doc.body?.textContent || '').replace(/\s+/g, ' ').trim();

    if (!rawText || rawText.length < MIN_READABLE_CHARS) {
      return {
        ok: false,
        reason: 'tier2_empty',
        code: 'ERR_LIGHTPANDA_EMPTY'
      };
    }

    return {
      ok: true,
      reason: 'tier2_lightpanda_ok',
      url: validatedUrl,
      html,
      title: String(article?.title || rawDocTitle || '').trim(),
      siteName: String(article?.siteName || '').trim(),
      articleContent: String(article?.content || ''),
      rawText,
      extractedVia: 'lightpanda'
    };
  } finally {
    semaphore.release();
    if (tmpDir) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch (_) {}
    }
  }
}

/**
 * Canário de inicialização obrigatório do Lightpanda (AD-5):
 * Sobe um listener loopback efêmero que nunca deve ser atingido diretamente; dispara o Lightpanda
 * com `HTTP_PROXY`/`HTTPS_PROXY` apontando para o proxy egress SSRF e comprova que o tráfego
 * passa pelo proxy (bloqueado com 403) e jamais atinge o destino loopback direto.
 */
async function runLightpandaCanary(options = {}) {
  const env = options.env || process.env;
  const egressProxyUrl = String(options.egressProxyUrl ?? env.DEEPEVIL_EGRESS_PROXY ?? '').trim();
  if (!isValidLoopbackEgressProxyUrl(egressProxyUrl)) {
    return {
      ok: false,
      reason: 'tier2_egress_proxy_required',
      code: 'ERR_LIGHTPANDA_EGRESS_PROXY_REQUIRED'
    };
  }

  const spawnFn = options.spawnFn || spawn;
  const binaryPath = options.binaryPath || resolveLightpandaBinary(env, options);
  if (!binaryPath && spawnFn === spawn) {
    return {
      ok: false,
      reason: 'tier2_unavailable',
      code: 'ERR_LIGHTPANDA_UNAVAILABLE'
    };
  }

  let directHit = false;
  const canaryServer = http.createServer((_req, res) => {
    directHit = true;
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('CANARY_LEAKED_DIRECTLY');
  });

  await new Promise((resolve) => canaryServer.listen(0, '127.0.0.1', resolve));
  const { port } = canaryServer.address();
  const canaryUrl = `http://127.0.0.1:${port}/canary`;
  const timeoutMs = parsePositiveInt(options.timeoutMs, 4000, 200, MAX_TIMEOUT_MS);

  let tmpDir = null;
  try {
    tmpDir = createEphemeralProfileDir();
    const minimalEnv = buildMinimalLightpandaEnv(egressProxyUrl, tmpDir);

    const output = await new Promise((resolve) => {
      let child;
      try {
        child = spawnFn(binaryPath || 'lightpanda', ['fetch', '--dump', canaryUrl], {
          env: minimalEnv,
          cwd: tmpDir,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true
        });
      } catch (err) {
        resolve({ error: err.message, stdout: '', stderr: '' });
        return;
      }

      const outChunks = [];
      const errChunks = [];
      let done = false;
      const finish = (res) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(res);
      };

      const timer = setTimeout(() => {
        forceKillChild(child);
        finish({ timedOut: true, stdout: Buffer.concat(outChunks).toString('utf8'), stderr: Buffer.concat(errChunks).toString('utf8') });
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      if (child.stdout) child.stdout.on('data', (c) => outChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      if (child.stderr) child.stderr.on('data', (c) => errChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      child.on('error', (err) => finish({ error: err.message, stdout: '', stderr: '' }));
      child.on('close', (code) =>
        finish({
          exitCode: code,
          stdout: Buffer.concat(outChunks).toString('utf8'),
          stderr: Buffer.concat(errChunks).toString('utf8')
        })
      );
    });

    const combined = `${output.stdout || ''}\n${output.stderr || ''}`;
    const leaked = directHit || combined.includes('CANARY_LEAKED_DIRECTLY');
    if (leaked) {
      return {
        ok: false,
        reason: 'canary_bypass_detected',
        code: 'ERR_SSRF_BLOCKED',
        directHit: true,
        proxyHit: false
      };
    }

    // Fail-closed (ALTA-02): erro de spawn ou timeout JAMAIS são interpretados como proxy validado
    if (output.error) {
      return {
        ok: false,
        reason: 'canary_spawn_error',
        code: 'ERR_LIGHTPANDA_UNAVAILABLE',
        directHit: false,
        proxyHit: false,
        error: output.error
      };
    }

    if (output.timedOut) {
      return {
        ok: false,
        reason: 'canary_timeout',
        code: 'ERR_LIGHTPANDA_TIMEOUT',
        directHit: false,
        proxyHit: false
      };
    }

    // Confirmação positiva obrigatória de bloqueio pelo proxy egress
    if (typeof options.expectProxyHitFn === 'function') {
      const proxyHit = Boolean(await options.expectProxyHitFn());
      if (!proxyHit) {
        return {
          ok: false,
          reason: 'canary_proxy_not_confirmed',
          code: 'ERR_LIGHTPANDA_PROXY_NOT_CONFIRMED',
          directHit: false,
          proxyHit: false
        };
      }
      return {
        ok: true,
        reason: 'canary_proxy_enforced',
        directHit: false,
        proxyHit: true
      };
    }

    const proxyRejectionSignal =
      /\b(403|407|forbidden|proxy\s+authentication|ERR_SSRF_BLOCKED|blocked\s+by\s+(?:egress\s+)?proxy|egress\s+proxy)\b/i.test(
        combined
      );
    if (output.exitCode === 0 || !proxyRejectionSignal) {
      return {
        ok: false,
        reason: 'canary_proxy_not_confirmed',
        code: 'ERR_LIGHTPANDA_PROXY_NOT_CONFIRMED',
        directHit: false,
        proxyHit: false
      };
    }

    return {
      ok: true,
      reason: 'canary_proxy_enforced',
      directHit: false,
      proxyHit: true
    };
  } finally {
    canaryServer.close();
    if (tmpDir) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch (_) {}
    }
  }
}

/**
 * Reporta o status operacional do Lightpanda para `/health` sem marcar o serviço como `degraded`
 * quando o binário não estiver instalado na plataforma (STORY-02 AC-4).
 */
function getLightpandaStatus(env = process.env, options = {}) {
  const enabled = String(env?.LIGHTPANDA_ENABLED ?? 'true').trim().toLowerCase() !== 'false';
  const binaryPath = enabled ? resolveLightpandaBinary(env, options) : null;
  const egressProxyUrl = String(options.egressProxyUrl ?? env?.DEEPEVIL_EGRESS_PROXY ?? '').trim();
  const egressProxyConfigured = isValidLoopbackEgressProxyUrl(egressProxyUrl);
  const available = Boolean(enabled && binaryPath && egressProxyConfigured);

  return {
    available,
    enabled,
    binaryFound: Boolean(binaryPath),
    egressProxyConfigured,
    mode: available ? 'lightpanda-tier2' : 'tier1-fallback',
    maxConcurrency: MAX_CONCURRENCY,
    timeoutMs: parsePositiveInt(env?.LIGHTPANDA_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, 200, MAX_TIMEOUT_MS)
  };
}

module.exports = {
  MIN_READABLE_CHARS,
  MAX_CONCURRENCY,
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  MAX_HTML_BYTES,
  TRUSTED_SYSTEM_LIGHTPANDA_PATHS,
  detectSpaShell,
  isValidLoopbackEgressProxyUrl,
  resolveLightpandaBinary,
  buildMinimalLightpandaEnv,
  createSemaphore,
  extractWithLightpanda,
  runLightpandaCanary,
  getLightpandaStatus
};
