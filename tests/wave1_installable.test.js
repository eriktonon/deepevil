'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { execFileSync, spawn } = require('node:child_process');

const { createDatabase } = require('../src/db');
const {
  DEFAULT_CONFIG,
  loadDotenvSafely,
  resolveAppPaths,
  ensurePrivateDir,
  writeConfigAtomic,
  readConfig,
  resolveDatabasePath
} = require('../src/paths');
const {
  loadModelCatalog,
  loadRuntimesCatalog,
  validateModelEntry,
  validateRuntimeEntry,
  enrichCatalogWithLocalStatus
} = require('../src/catalog');
const {
  isPrivateOrReservedIp,
  assertSafeOutboundUrl,
  isAllowedHostHeader,
  isAllowedOrigin,
  safeMarkdownUrl,
  escapeMarkdownLinkText,
  sanitizeSseError,
  createDesktopAuthManager,
  signDesktopSessionCookie,
  getDesktopCookieName
} = require('../src/security');
const { createQdrantStore, isQdrantEnabled } = require('../src/qdrant');
const {
  resolveLlmConfig,
  streamAnswer,
  streamFromLlamaServer,
  translateTurnMarkdown,
  probeLlamaServerHealth
} = require('../src/llm');
const {
  detectSpaShell,
  buildMinimalLightpandaEnv,
  createSemaphore,
  extractWithLightpanda,
  runLightpandaCanary,
  getLightpandaStatus
} = require('../src/lightpanda');
const {
  extractReadablePage,
  extractTopSources,
  isChallengeBlockedResponse
} = require('../src/extractor');
const { createApp } = require('../src/server');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const EXPECTED_HTMX_SHA256 = 'd6fdc75f204e6bdefa99b69bf1e6d4ac69b8a364f77929f45c13476b4000f717';

function mkTempDir(prefix = 'deepevil-w1-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMockSpawnChild({ stdout = '', exitCode = 0, delayMs = 5, hang = false } = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stdout.destroy = () => {};
  child.stderr = new EventEmitter();
  child.killed = false;
  child.exitCode = null;

  let timer = null;
  child.kill = (sig) => {
    child.killed = true;
    if (timer) clearTimeout(timer);
    process.nextTick(() => {
      child.exitCode = null;
      child.emit('close', null, sig || 'SIGKILL');
    });
    return true;
  };

  if (!hang) {
    timer = setTimeout(() => {
      if (child.killed) return;
      if (stdout) {
        child.stdout.emit('data', Buffer.from(stdout, 'utf-8'));
      }
      child.exitCode = exitCode;
      child.emit('close', exitCode, null);
    }, delayMs);
  }

  return child;
}

// ============================================================================
// 1. STORY-01 AC-2 / AD-7 / DB-01: XDG/AppData Paths, 0700/0600, Read-Only App Tree
// ============================================================================
test('W1-01: src/paths.js resolve Linux XDG, macOS, Windows, grava config 0600 atômico e suporta árvore read-only', async () => {
  // 1.1 Resolução determinística por plataforma
  const linuxPaths = resolveAppPaths(
    {
      XDG_CONFIG_HOME: '/tmp/xdg-cfg',
      XDG_DATA_HOME: '/tmp/xdg-data',
      XDG_CACHE_HOME: '/tmp/xdg-cache'
    },
    { platform: 'linux', homeDir: '/home/tester' }
  );
  assert.equal(linuxPaths.configDir, '/tmp/xdg-cfg/deepevil');
  assert.equal(linuxPaths.dataDir, '/tmp/xdg-data/deepevil');
  assert.equal(linuxPaths.cacheDir, '/tmp/xdg-cache/deepevil');
  assert.equal(linuxPaths.dbPath, '/tmp/xdg-data/deepevil/deepevil.sqlite');

  const macPaths = resolveAppPaths({}, { platform: 'darwin', homeDir: '/Users/tester' });
  assert.equal(macPaths.configDir, '/Users/tester/Library/Application Support/DeepEvil');
  assert.equal(macPaths.dataDir, '/Users/tester/Library/Application Support/DeepEvil');
  assert.equal(macPaths.cacheDir, '/Users/tester/Library/Caches/DeepEvil');

  const winPaths = resolveAppPaths(
    { APPDATA: 'C:\\Users\\tester\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local' },
    { platform: 'win32', homeDir: 'C:\\Users\\tester' }
  );
  assert.equal(winPaths.configDir, 'C:\\Users\\tester\\AppData\\Roaming\\DeepEvil');
  assert.equal(winPaths.dataDir, 'C:\\Users\\tester\\AppData\\Local\\DeepEvil');

  // Overrides explícitos
  const overridePaths = resolveAppPaths(
    {
      DEEPEVIL_CONFIG_DIR: '/custom/cfg',
      DEEPEVIL_DATA_DIR: '/custom/data',
      DEEPEVIL_CACHE_DIR: '/custom/cache',
      DEEPEVIL_MODELS_DIR: '/custom/models',
      DB_PATH: '/custom/db/main.sqlite'
    },
    { platform: 'linux', homeDir: '/home/tester' }
  );
  assert.equal(overridePaths.configDir, '/custom/cfg');
  assert.equal(overridePaths.dataDir, '/custom/data');
  assert.equal(overridePaths.cacheDir, '/custom/cache');
  assert.equal(overridePaths.modelsDir, '/custom/models');
  assert.equal(overridePaths.dbPath, '/custom/db/main.sqlite');

  // 1.2 ensurePrivateDir (0700) + writeConfigAtomic (0600) + rejeição de symlink + anti-prototype-pollution
  const tmpRoot = mkTempDir('deepevil-paths-');
  const roInstallDir = path.join(tmpRoot, 'ro-app');
  const xdgConfig = path.join(tmpRoot, 'xdg-config');
  const xdgData = path.join(tmpRoot, 'xdg-data');

  try {
    const cfgDir = ensurePrivateDir(path.join(xdgConfig, 'deepevil'));
    if (process.platform !== 'win32') {
      assert.equal(fs.lstatSync(cfgDir).mode & 0o777, 0o700);
    }

    const cfgPath = path.join(cfgDir, 'config.json');
    writeConfigAtomic(cfgPath, {
      ...DEFAULT_CONFIG,
      onboardingCompleted: true,
      llm: { ...DEFAULT_CONFIG.llm, ctxSize: 24576 }
    });
    if (process.platform !== 'win32') {
      assert.equal(fs.lstatSync(cfgPath).mode & 0o777, 0o600);
    }

    const loaded = readConfig({ XDG_CONFIG_HOME: xdgConfig, XDG_DATA_HOME: xdgData });
    assert.equal(loaded.schemaVersion, 2);
    assert.equal(loaded.onboardingCompleted, true);
    assert.equal(loaded.llm.ctxSize, 24576);
    assert.equal(loaded.memory.qdrantEnabled, false);

    // Symlink target rejeitado
    const evilLink = path.join(cfgDir, 'symlink-config.json');
    fs.symlinkSync(cfgPath, evilLink);
    assert.throws(
      () => writeConfigAtomic(evilLink, { schemaVersion: 2 }),
      (err) => err && err.code === 'ERR_PATH_SYMLINK_REJECTED'
    );

    // 1.3 Simulação real de árvore de instalação READ-ONLY com legado data/perplexity.sqlite
    const roDataDir = path.join(roInstallDir, 'data');
    fs.mkdirSync(roDataDir, { recursive: true });
    const legacyDbPath = path.join(roDataDir, 'perplexity.sqlite');
    const legacyDb = createDatabase(legacyDbPath);
    const conv = legacyDb.createConversation('Pesquisa legada sobre Rust Tokio');
    const turn = legacyDb.createTurn({
      conversationId: conv.id,
      question: 'Pesquisa legada sobre Rust Tokio',
      provider: 'ollama',
      model: 'granite4.2-uncensored:latest'
    });
    legacyDb.completeTurn(turn.id, {
      answerMarkdown: 'Tokio usa work-stealing async runtime em Rust [1].',
      provider: 'ollama',
      model: 'granite4.2-uncensored:latest'
    });
    legacyDb.checkpointAndClose();
    const legacyChecksumBefore = crypto.createHash('sha256').update(fs.readFileSync(legacyDbPath)).digest('hex');

    // Torna a árvore de instalação inteiramente READ-ONLY (simula /usr/lib/deepevil ou squashfs)
    fs.chmodSync(legacyDbPath, 0o444);
    fs.chmodSync(roDataDir, 0o555);
    fs.chmodSync(roInstallDir, 0o555);

    const resolved = resolveDatabasePath(
      { XDG_CONFIG_HOME: xdgConfig, XDG_DATA_HOME: xdgData },
      { legacyDbPath }
    );
    assert.equal(resolved.adopted, true);
    assert.equal(resolved.dbPath, path.join(xdgData, 'deepevil', 'deepevil.sqlite'));
    if (process.platform !== 'win32') {
      assert.equal(fs.lstatSync(path.dirname(resolved.dbPath)).mode & 0o777, 0o700);
      assert.equal(fs.lstatSync(resolved.dbPath).mode & 0o777, 0o600);
    }

    // Banco legado permanece 100% intocado e os dados aparecem no novo banco FTS5
    const legacyChecksumAfter = crypto.createHash('sha256').update(fs.readFileSync(legacyDbPath)).digest('hex');
    assert.equal(legacyChecksumAfter, legacyChecksumBefore);

    const adoptedDb = createDatabase(resolved.dbPath);
    const hits = adoptedDb.searchLocalMemory('work-stealing Tokio', 5);
    assert.equal(hits.length, 1);
    assert.match(hits[0].question, /Rust Tokio/);
    adoptedDb.checkpointAndClose();
  } finally {
    // Restaura permissões para cleanup
    try { fs.chmodSync(roInstallDir, 0o755); } catch (_) {}
    try { fs.chmodSync(path.join(roInstallDir, 'data'), 0o755); } catch (_) {}
    try { fs.chmodSync(path.join(roInstallDir, 'data', 'perplexity.sqlite'), 0o644); } catch (_) {}
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ============================================================================
// 2. STORY-01 AC-2/AC-4: Vendored HTMX, Zero better-sqlite3, CLI & Brand Hygiene
// ============================================================================
test('W1-02: vendored htmx.min.js SHA-256, remoção de better-sqlite3, CLI deepevil-server e brand hygiene', async () => {
  const htmxPath = path.join(PROJECT_ROOT, 'public', 'vendor', 'htmx.min.js');
  assert.equal(fs.existsSync(htmxPath), true, 'public/vendor/htmx.min.js deve existir');
  const htmxSha = crypto.createHash('sha256').update(fs.readFileSync(htmxPath)).digest('hex');
  assert.equal(htmxSha, EXPECTED_HTMX_SHA256);

  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf-8'));
  assert.equal(pkg.version, '2.0.0');
  assert.equal(pkg.engines.node, '>=22.5.0');
  assert.equal(pkg.dependencies['better-sqlite3'], undefined, 'better-sqlite3 deve ter sido removido de package.json');
  assert.equal(fs.existsSync(path.join(PROJECT_ROOT, 'node_modules', 'better-sqlite3')), false, 'node_modules/better-sqlite3 não pode existir');
  assert.deepEqual(pkg.bin, { 'deepevil-server': './bin/deepevil-server.js' });
  assert.ok(Array.isArray(pkg.files) && pkg.files.includes('public/vendor/') && pkg.files.includes('catalog/'));

  // CLI --version & doctor --json
  const versionOut = execFileSync(process.execPath, [path.join(PROJECT_ROOT, 'bin', 'deepevil-server.js'), '--version'], {
    encoding: 'utf-8'
  }).trim();
  assert.equal(versionOut, 'deepevil-server v2.0.0');

  const doctorRaw = execFileSync(process.execPath, [path.join(PROJECT_ROOT, 'bin', 'deepevil-server.js'), 'doctor', '--json'], {
    encoding: 'utf-8'
  });
  const doctorJson = JSON.parse(doctorRaw);
  assert.equal(doctorJson.ok, true);
  assert.equal(doctorJson.checks.find((c) => c.name === 'node_sqlite_fts5')?.ok, true);
  assert.equal(doctorJson.checks.find((c) => c.name === 'sovereign_catalog')?.ok, true);
  assert.equal(doctorJson.checks.find((c) => c.name === 'vendored_htmx')?.ok, true);

  // Brand hygiene: zero Perplexity Local / PerplexityLocal/1.0 em src/ e public/
  const serverSrc = fs.readFileSync(path.join(PROJECT_ROOT, 'src', 'server.js'), 'utf-8');
  const searchSrc = fs.readFileSync(path.join(PROJECT_ROOT, 'src', 'search.js'), 'utf-8');
  assert.doesNotMatch(serverSrc, /Perplexity Local/i);
  assert.doesNotMatch(searchSrc, /PerplexityLocal\/1\.0/i);
  assert.match(searchSrc, /DeepEvil\/2\.0 \(Sovereign Research Engine\)/);

  // Rota GET /vendor/htmx.min.js serve o arquivo vendored com hash exato
  const db = createDatabase(':memory:');
  const app = createApp({ db, env: {} });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/vendor/htmx.min.js`);
    assert.equal(res.status, 200);
    assert.match(String(res.headers.get('content-type') || ''), /javascript/);
    const bodyBuf = Buffer.from(await res.arrayBuffer());
    assert.equal(crypto.createHash('sha256').update(bodyBuf).digest('hex'), EXPECTED_HTMX_SHA256);
  } finally {
    server.close();
    db.close();
  }
});

// ============================================================================
// 3. STORY-01 AC-3 & AD-6: Standalone Zero-Qdrant /health & FTS5 /api/memory/search
// ============================================================================
test('W1-03: Qdrant opt-in (zero probes), /health standalone ok sem Qdrant/Lightpanda e /api/memory/search FTS5', async () => {
  // Qdrant desabilitado por padrão não faz nenhuma chamada de rede
  let networkProbes = 0;
  assert.equal(isQdrantEnabled({}, {}), false);
  assert.equal(isQdrantEnabled({ QDRANT_ENABLED: 'false', QDRANT_URL: 'http://127.0.0.1:6333' }, {}), false);
  assert.equal(isQdrantEnabled({ QDRANT_ENABLED: 'true' }, {}), true);

  const disabledStore = createQdrantStore({
    env: {},
    requestFn: async () => {
      networkProbes += 1;
      throw new Error('Nunca deveria sondar Qdrant em modo standalone');
    }
  });
  const qHealth = await disabledStore.checkHealth();
  assert.equal(qHealth.enabled, false);
  assert.equal(qHealth.online, false);
  assert.equal(qHealth.mode, 'standalone-fts5');
  assert.deepEqual(await disabledStore.searchKnowledge('teste'), []);
  assert.equal(networkProbes, 0);

  // /health standalone com llama-server saudável e sem Qdrant nem Lightpanda -> 200 status: "ok"
  const db = createDatabase(':memory:');
  const conv = db.createConversation('Arquitetura Zero-ABI com node:sqlite FTS5');
  const turn = db.createTurn({
    conversationId: conv.id,
    question: 'Como funciona a busca BM25 offline no DeepEvil?',
    provider: 'llama-server',
    model: 'eriktonon/deepseek-v4.1-flash-1017:9b'
  });
  db.completeTurn(turn.id, {
    answerMarkdown: 'O índice FTS5 usa tokenizador unicode61 com ranking BM25 100% offline [1].',
    provider: 'llama-server',
    model: 'eriktonon/deepseek-v4.1-flash-1017:9b'
  });

  const app = createApp({
    db,
    env: {
      LLM_PROVIDER: 'llama-server',
      LLAMA_BASE_URL: 'http://127.0.0.1:18081',
      LLAMA_API_KEY: 'test-llama-key',
      LIGHTPANDA_ENABLED: 'false'
    },
    checkLlamaFn: async () => ({ online: true, status: 'ok', latencyMs: 2 })
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.status, 'ok');
    assert.equal(health.sqlite.online, true);
    assert.equal(health.sqlite.engine, 'node:sqlite');
    assert.equal(health.sqlite.fts5, true);
    assert.equal(health.llm.online, true);
    assert.equal(health.llm.provider, 'llama-server');
    assert.equal(health.qdrant.enabled, false);
    assert.equal(health.qdrant.mode, 'standalone-fts5');
    assert.equal(health.lightpanda.available, false);
    assert.equal(health.lightpanda.mode, 'tier1-fallback');

    // /api/memory/search retorna BM25 offline
    const memRes = await fetch(`${baseUrl}/api/memory/search?q=${encodeURIComponent('BM25 offline unicode61')}&limit=5`);
    assert.equal(memRes.status, 200);
    const memJson = await memRes.json();
    assert.equal(memJson.ok, true);
    assert.equal(memJson.engine, 'fts5');
    assert.equal(memJson.count, 1);
    assert.equal(memJson.hits[0].turnId, turn.id);

    // Payload hostil de injeção FTS5 não gera 500
    const injRes = await fetch(`${baseUrl}/api/memory/search?q=${encodeURIComponent('"foo" OR NOT * NEAR/5 ^title:bar -- ; DROP TABLE turns;')}`);
    assert.equal(injRes.status, 200);
    const injJson = await injRes.json();
    assert.equal(injJson.ok, true);
    assert.ok(Array.isArray(injJson.hits));
  } finally {
    server.close();
    db.close();
  }
});

// ============================================================================
// 4. AD-2 / APP-03 / APP-04 / APP-09: Desktop Dual-Mode Auth, Host Portless, SSRF, Export & SSE Errors
// ============================================================================
test('W1-04: SSRF novos ranges RFC 6890/8215/Teredo, fix isAllowedHostHeader portless, Desktop Dual-Mode Auth, export.md e SSE error sanitization', async () => {
  // 4.1 Novos ranges IPv4/IPv6 e sufixos internos bloqueados
  const extraBlockedIps = [
    '192.0.0.1',
    '192.0.2.10',
    '198.18.0.1',
    '198.19.255.254',
    '198.51.100.5',
    '203.0.113.42',
    '192.88.99.1',
    '64:ff9b:1::1',
    '2001::1',
    '2001:0:4136:e378:8000:63bf:3fff:fdd2',
    '100::1',
    '2001:db8::1',
    '2001:2::1',
    '2001:10::1',
    '2001:20::1'
  ];
  for (const ip of extraBlockedIps) {
    assert.equal(isPrivateOrReservedIp(ip), true, `Esperava bloqueio SSRF para ${ip}`);
  }

  for (const hostUrl of [
    'http://router.home.arpa/',
    'http://nas.lan/api',
    'https://jira.corp/',
    'http://metadata.azure.internal/metadata/instance'
  ]) {
    await assert.rejects(
      () => assertSafeOutboundUrl(hostUrl),
      (err) => err && err.code === 'ERR_SSRF_BLOCKED',
      `Esperava bloqueio SSRF para ${hostUrl}`
    );
  }

  // 4.2 Fix APP-04: isAllowedHostHeader rejeita portless quando porta != 80/443
  assert.equal(isAllowedHostHeader('localhost', 3000), false);
  assert.equal(isAllowedHostHeader('127.0.0.1', 3000), false);
  assert.equal(isAllowedHostHeader('localhost', 80), true);
  assert.equal(isAllowedHostHeader('localhost', 443), true);
  assert.equal(isAllowedHostHeader('localhost:3000', 3000), true);
  assert.equal(
    isAllowedOrigin({ method: 'POST', headers: { origin: 'http://localhost' }, socket: { localPort: 3000 } }),
    false
  );
  assert.equal(
    isAllowedOrigin({ method: 'POST', headers: { origin: 'http://localhost:3000' }, socket: { localPort: 3000 } }),
    true
  );

  // 4.3 Desktop Dual-Mode Loopback Auth (AD-2 / APP-04)
  const sessionToken = crypto.randomBytes(32).toString('hex');
  const db = createDatabase(':memory:');
  const conv = db.createConversation('Relatório Markdown & SSE');
  const turn = db.createTurn({
    conversationId: conv.id,
    question: 'Teste exportação segura',
    provider: 'llama-server',
    model: 'eriktonon/deepseek-v4.1-flash-1017:9b'
  });
  db.saveTurnSources(turn.id, [
    {
      citationIndex: 1,
      url: 'javascript:alert(1)',
      title: 'Evil [Link](https://evil.tld)\n# Injected Header',
      domain: 'evil.tld',
      excerpt: 'Conteúdo malicioso de teste.'
    }
  ]);
  db.completeTurn(turn.id, {
    answerMarkdown: 'Resposta verificada [1].',
    provider: 'llama-server',
    model: 'eriktonon/deepseek-v4.1-flash-1017:9b'
  });

  const app = createApp({
    db,
    env: {
      DEEPEVIL_SESSION_TOKEN: sessionToken,
      LLM_PROVIDER: 'llama-server',
      LLAMA_API_KEY: 'llama-secret-key',
      LLAMA_BASE_URL: 'http://127.0.0.1:18081'
    },
    checkLlamaFn: async () => ({ online: true, status: 'ok' }),
    searchFn: async () => ({ provider: 'mock', results: [{ url: 'https://example.org', title: 'Ex', description: 'Ok' }] }),
    extractFn: async () => ({
      sources: [{ citationIndex: 1, url: 'https://example.org', title: 'Ex', domain: 'example.org', excerpt: 'Texto válido longo o suficiente.' }],
      attemptedCount: 1,
      succeededCount: 1
    }),
    streamAnswerFn: async () => {
      throw Object.assign(
        new Error('ENOENT: open /home/eriktonon/.config/deepevil/config.json failed with Bearer super_secret_token'),
        { code: 'ENOENT' }
      );
    }
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Sem auth: /health retorna payload mínimo (200); todas as demais rotas retornam 401
    const unauthHealth = await fetch(`${baseUrl}/health`);
    assert.equal(unauthHealth.status, 200);
    const minHealth = await unauthHealth.json();
    assert.equal(minHealth.status, 'ok');
    assert.equal(minHealth.model, undefined, 'Unauthenticated /health em Desktop Mode não deve expor detalhes internos');

    for (const [method, reqPath] of [
      ['GET', '/'],
      ['GET', '/api/models'],
      ['GET', '/api/memory/search?q=teste'],
      ['GET', `/stream/${turn.id}`],
      ['POST', '/api/search']
    ]) {
      const r = await fetch(`${baseUrl}${reqPath}`, {
        method,
        headers: method === 'POST' ? { 'Content-Type': 'application/json' } : {},
        body: method === 'POST' ? JSON.stringify({ query: 'test' }) : undefined
      });
      assert.equal(r.status, 401, `${method} ${reqPath} deve falhar fechado (401) em Desktop Mode sem sessão`);
      const body = await r.json();
      assert.equal(body.code, 'ERR_AUTH_INVALID_SESSION');
    }

    // Bootstrap nonce único -> 302 / + Set-Cookie HttpOnly port-scoped; replay -> 401
    const nonce = app.locals.issueBootstrapNonce();
    assert.ok(nonce && nonce.length >= 32);

    const bootRes = await fetch(`${baseUrl}/_auth/bootstrap?nonce=${nonce}`, { redirect: 'manual' });
    assert.equal(bootRes.status, 302);
    assert.equal(bootRes.headers.get('cache-control'), 'no-store');
    assert.equal(bootRes.headers.get('referrer-policy'), 'no-referrer');
    const setCookie = bootRes.headers.get('set-cookie') || '';
    assert.match(setCookie, new RegExp(`^${getDesktopCookieName(port)}=`));
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);

    const replayRes = await fetch(`${baseUrl}/_auth/bootstrap?nonce=${nonce}`, { redirect: 'manual' });
    assert.equal(replayRes.status, 401);

    // WebKitGTK / browser HTML navigation -> 200 OK + Set-Cookie SameSite=Strict + meta-refresh (sem inline JS/CSS)
    const htmlNonce = app.locals.issueBootstrapNonce();
    const htmlBootRes = await fetch(`${baseUrl}/_auth/bootstrap?nonce=${htmlNonce}`, {
      headers: { Accept: 'text/html,application/xhtml+xml' },
      redirect: 'manual'
    });
    assert.equal(htmlBootRes.status, 200);
    assert.match(htmlBootRes.headers.get('set-cookie') || '', /HttpOnly; SameSite=Strict/i);
    const htmlBootBody = await htmlBootRes.text();
    assert.match(htmlBootBody, /<meta http-equiv="refresh" content="0;url=\/">/i);
    assert.doesNotMatch(htmlBootBody, /<script|style=/i);

    const cookiePair = setCookie.split(';')[0];

    // Cookie válido libera rotas normais
    const authedSearch = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookiePair },
      body: JSON.stringify({ query: 'sqlite wal' })
    });
    assert.equal(authedSearch.status, 200);

    // Cookie assinado para outra porta -> 401
    const wrongPortCookie = `${getDesktopCookieName(port)}=${signDesktopSessionCookie(port + 1, 'a'.repeat(48), sessionToken)}`;
    const mismatchRes = await fetch(`${baseUrl}/api/models`, {
      headers: { Cookie: wrongPortCookie }
    });
    assert.equal(mismatchRes.status, 401);

    // POST /api/runtime/active-model exige X-DeepEvil-Session-Token (cookie apenas -> 401)
    const cookieOnlyHotSwap = await fetch(`${baseUrl}/api/runtime/active-model`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookiePair },
      body: JSON.stringify({
        provider: 'llama-server',
        baseUrl: 'http://127.0.0.1:18082',
        modelId: 'eriktonon/bonsai-2-uncensored:4b'
      })
    });
    assert.equal(cookieOnlyHotSwap.status, 401);

    // Rejeita baseUrl externo / não-127.0.0.1 e namespace não-eriktonon
    for (const badUrl of ['http://192.168.1.50:8080', 'https://evil.tld:8080', 'http://localhost:8080', 'http://127.0.0.1:8080/extra']) {
      const badUrlRes = await fetch(`${baseUrl}/api/runtime/active-model`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-DeepEvil-Session-Token': sessionToken },
        body: JSON.stringify({
          provider: 'llama-server',
          baseUrl: badUrl,
          modelId: 'eriktonon/bonsai-2-uncensored:4b'
        })
      });
      assert.equal(badUrlRes.status, 400, `baseUrl ${badUrl} deve ser rejeitado`);
    }

    const badNsRes = await fetch(`${baseUrl}/api/runtime/active-model`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-DeepEvil-Session-Token': sessionToken },
      body: JSON.stringify({
        provider: 'llama-server',
        baseUrl: 'http://127.0.0.1:18082',
        modelId: 'attacker/evil-model:latest'
      })
    });
    assert.equal(badNsRes.status, 400);
    assert.equal((await badNsRes.json()).code, 'ERR_CATALOG_NAMESPACE_FORBIDDEN');

    // Hot-swap legítimo funciona sem reiniciar
    const okSwapRes = await fetch(`${baseUrl}/api/runtime/active-model`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-DeepEvil-Session-Token': sessionToken },
      body: JSON.stringify({
        provider: 'llama-server',
        baseUrl: 'http://127.0.0.1:18089',
        modelId: 'eriktonon/bonsai-2-uncensored:4b',
        ctxSize: 12288
      })
    });
    assert.equal(okSwapRes.status, 200);
    const swapJson = await okSwapRes.json();
    assert.equal(swapJson.modelId, 'eriktonon/bonsai-2-uncensored:4b');
    assert.equal(swapJson.baseUrl, 'http://127.0.0.1:18089');

    // 4.4 APP-09: export.md sanitiza URL javascript: e escapa []()\n no título
    const exportRes = await fetch(`${baseUrl}/turns/${turn.id}/export.md`, {
      headers: { Cookie: cookiePair }
    });
    assert.equal(exportRes.status, 200);
    const exportMd = await exportRes.text();
    assert.doesNotMatch(exportMd, /javascript:alert/i);
    assert.match(exportMd, /\[Evil \\\[Link\\\]\\\(https:\/\/evil\.tld\\\) # Injected Header\]\(#\)/);

    // 4.5 APP-09: Erro interno no SSE não vaza path de sistema nem Bearer token
    const askRes = await fetch(`${baseUrl}/ask`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'HX-Request': 'true',
        Cookie: cookiePair
      },
      body: new URLSearchParams({ question: 'Disparar erro interno SSE' })
    });
    assert.equal(askRes.status, 200);
    const sseRes = await fetch(`${baseUrl}/stream/2`, { headers: { Cookie: cookiePair } });
    const sseText = await sseRes.text();
    assert.doesNotMatch(sseText, /\/home\/eriktonon/);
    assert.doesNotMatch(sseText, /super_secret_token/);
    assert.match(sseText, /ERR_INTERNAL_PIPELINE/);
  } finally {
    server.close();
    db.close();
  }
});

// ============================================================================
// 5. STORY-02 AC-1: Sovereign Model Catalog (eriktonon/*) & Runtimes Policy
// ============================================================================
test('W1-05: catalog/models.json (7 modelos verificados), catalog/runtimes.json e validação estrita em src/catalog.js', () => {
  const modelsCatalog = loadModelCatalog();
  assert.equal(modelsCatalog.namespace, 'eriktonon');
  assert.equal(modelsCatalog.models.length, 7);

  const expectedDigests = new Map([
    ['eriktonon/bonsai-2-uncensored:2b', 'a8cbeebea75d63abd2fa3ef98207a792ef879f5db82aebdae8a2a23884242642'],
    ['eriktonon/bonsai-2-uncensored:4b', '5e210fbb6e0106f7bf931a5f8e9faf75e0e129fce45349e054c6a00dac2292d2'],
    ['eriktonon/bonsai-2-uncensored:9b', 'd595b3e0610ae7bcbf1c01862067b80e2e7b5321050d57f025a713604061c130'],
    ['eriktonon/granite4.2-uncensored:8b', '0806aa38424d517ebaf6abdf4a6a703f38b4dfcd7d96f00938c17924f50082fa'],
    ['eriktonon/deepseek-v4.1-flash-1017:9b', '3fe913419f9942a4432c025df608699032912efc9a9550b9b45d6bc88c8124b1'],
    ['eriktonon/bonsai-2-uncensored:27b', '6dd0c1ec8363821b95be1cd8bef4e4bfc560821a952b739f292b8a57598cd5d5'],
    ['eriktonon/granite4.2-uncensored:30b-q3', '7aad53fe80a9751d543ee6799d205a0a4f5d07e8d7f186b8753bdad7a12dc312']
  ]);

  for (const [id, sha] of expectedDigests.entries()) {
    const found = modelsCatalog.models.find((m) => m.id === id);
    assert.ok(found, `Modelo soberano ausente: ${id}`);
    assert.equal(found.sha256, sha);
    assert.ok(Number.isSafeInteger(found.sizeBytes) && found.sizeBytes > 100_000_000);
  }

  const validSample = modelsCatalog.models[0];

  // Rejeita namespace externo
  assert.throws(
    () => validateModelEntry({ ...validSample, namespace: 'otheruser', id: 'otheruser/bonsai-2-uncensored:2b' }),
    (err) => err.code === 'ERR_CATALOG_NAMESPACE_FORBIDDEN'
  );
  // Rejeita path traversal em ociRepo, ociTag e hfFallback.filename
  assert.throws(
    () => validateModelEntry({ ...validSample, ociRepo: '../evil', id: 'eriktonon/../evil:2b' }),
    (err) => err.code === 'ERR_CATALOG_NAMESPACE_FORBIDDEN'
  );
  assert.throws(
    () => validateModelEntry({ ...validSample, ociTag: '2b..evil', id: 'eriktonon/bonsai-2-uncensored:2b..evil' }),
    (err) => err.code === 'ERR_CATALOG_NAMESPACE_FORBIDDEN'
  );
  assert.throws(
    () => validateModelEntry({ ...validSample, hfFallback: { repo: 'eriktonon/ok', filename: '../escape.gguf' } }),
    (err) => err.code === 'ERR_CATALOG_NAMESPACE_FORBIDDEN'
  );
  assert.throws(
    () => validateModelEntry({ ...validSample, hfFallback: { repo: 'eriktonon/ok', filename: 'sub/model.gguf' } }),
    (err) => err.code === 'ERR_CATALOG_NAMESPACE_FORBIDDEN'
  );
  // Rejeita SHA-256 inválido
  assert.throws(
    () => validateModelEntry({ ...validSample, sha256: 'not-a-valid-sha256' }),
    (err) => err.code === 'ERR_SHA256_MISMATCH'
  );

  // Validação de catalog/runtimes.json
  const runtimesCatalog = loadRuntimesCatalog();
  assert.ok(runtimesCatalog.runtimes.length >= 6);
  const sampleRt = runtimesCatalog.runtimes[0];
  assert.throws(
    () => validateRuntimeEntry({ ...sampleRt, url: 'https://evil.tld/releases/llama.tar.gz' }),
    (err) => err.code === 'ERR_RUNTIME_URL_FORBIDDEN'
  );
  assert.throws(
    () => validateRuntimeEntry({ ...sampleRt, binaryPathInArchive: '../../etc/passwd' }),
    (err) => err.code === 'ERR_RUNTIME_ARCHIVE_PATH_FORBIDDEN'
  );

  // Enriquecimento local read-only (detecta Installed)
  const tmpModels = mkTempDir('deepevil-models-');
  try {
    fs.writeFileSync(path.join(tmpModels, `${validSample.sha256}.gguf`), 'gguf-stub');
    const enriched = enrichCatalogWithLocalStatus(modelsCatalog.models, {
      modelsDir: tmpModels,
      ollamaBlobsDir: path.join(tmpModels, 'no-ollama'),
      activeModelId: validSample.id
    });
    assert.equal(enriched[0].installed, true);
    assert.equal(enriched[0].active, true);
    assert.equal(enriched[0].status, 'Active');
    assert.equal(enriched[1].installed, false);
    assert.equal(enriched[1].status, 'NotInstalled');
  } finally {
    fs.rmSync(tmpModels, { recursive: true, force: true });
  }
});

// ============================================================================
// 6. STORY-02 AC-2: Adaptador llama-server OpenAI SSE + Abort + Grounding + Translate + Health
// ============================================================================
test('W1-06: adaptador llama-server streaming SSE, Authorization Bearer, temp 0.10, strip <think>, abort, translate e /health', async () => {
  const apiKey = 'llama_test_secret_256bit';
  let capturedAuth = '';
  let capturedBody = null;
  let healthStatusCode = 200;

  const mockLlama = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(healthStatusCode, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: healthStatusCode === 200 ? 'ok' : 'loading model' }));
      return;
    }

    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      capturedAuth = req.headers.authorization || '';
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        capturedBody = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
        if (capturedAuth !== `Bearer ${apiKey}`) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }

        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        if (capturedBody.model === 'eriktonon/slow-abort-test:2b') {
          res.write('data: {"choices":[{"delta":{"content":"Primeiro fragmento [1] "}}]}\n\n');
          const t = setTimeout(() => {
            if (!res.writableEnded) {
              res.write('data: {"choices":[{"delta":{"content":"nunca deveria chegar"}}]}\n\n');
              res.write('data: [DONE]\n\n');
              res.end();
            }
          }, 3000);
          req.on('close', () => clearTimeout(t));
          return;
        }

        const isTranslate = String(capturedBody.messages?.[0]?.content || '').includes('technical translator');
        if (isTranslate) {
          res.write('data: {"choices":[{"delta":{"content":"SQLite WAL enables concurrent readers [1]."}}]}\n\n');
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        res.write('data: {"choices":[{"delta":{"content":"<think>raciocinio oculto</think>"}}]}\n\n');
        res.write('data: {"choices":[{"delta":{"content":"O modo SQLite WAL permite leituras concorrentes com escritas [1]"}}]}\n\n');
        res.write('data: {"choices":[{"delta":{"content":" sem citar fontes inexistentes [99]."}}]}\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
      });
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mockLlama.listen(0, '127.0.0.1', resolve));
  const llamaBaseUrl = `http://127.0.0.1:${mockLlama.address().port}`;
  const env = {
    LLM_PROVIDER: 'llama-server',
    LLAMA_BASE_URL: llamaBaseUrl,
    LLAMA_API_KEY: apiKey,
    LLAMA_MODEL: 'eriktonon/deepseek-v4.1-flash-1017:9b'
  };

  try {
    const cfg = resolveLlmConfig(env);
    assert.equal(cfg.provider, 'llama-server');
    assert.equal(cfg.model, 'eriktonon/deepseek-v4.1-flash-1017:9b');

    // Health 200 ok e 503 loading
    const hOk = await probeLlamaServerHealth(env);
    assert.equal(hOk.online, true);
    healthStatusCode = 503;
    const hLoad = await probeLlamaServerHealth(env);
    assert.equal(hLoad.online, false);
    assert.equal(hLoad.loading, true);
    healthStatusCode = 200;

    const sources = [
      {
        citationIndex: 1,
        url: 'https://sqlite.org/wal.html',
        title: 'Write-Ahead Logging in SQLite',
        domain: 'sqlite.org',
        excerpt: 'SQLite WAL allows concurrent readers and writers with high concurrency.'
      }
    ];

    const streamedDeltas = [];
    const answer = await streamAnswer({
      question: 'Como funciona SQLite WAL?',
      sources,
      priorTurns: [],
      env,
      onDelta: (_d, acc) => streamedDeltas.push(acc)
    });

    assert.equal(capturedAuth, `Bearer ${apiKey}`);
    assert.equal(capturedBody.stream, true);
    assert.equal(capturedBody.temperature, 0.1);
    assert.equal(answer.provider, 'llama-server');
    assert.doesNotMatch(answer.text, /<think>|raciocinio oculto/);
    assert.doesNotMatch(answer.text, /\[99\]/);
    assert.match(answer.text, /\[1\]/);
    assert.ok(streamedDeltas.length >= 1);
    assert.equal(answer.citationVerification.verifiedCitations, 1);

    // Abort (Stop Generation)
    const ac = new AbortController();
    const abortRes = await streamAnswer({
      question: 'Teste abort',
      sources,
      priorTurns: [],
      env,
      selectedModel: 'eriktonon/slow-abort-test:2b',
      signal: ac.signal,
      onDelta: () => ac.abort()
    });
    assert.equal(abortRes.aborted, true);
    assert.match(abortRes.text, /Primeiro fragmento \[1\]/);

    // Tradução via llama-server
    const translated = await translateTurnMarkdown({
      markdownText: 'O SQLite WAL permite leituras concorrentes [1].',
      targetLang: 'en',
      sources,
      env
    });
    assert.equal(translated.provider, 'llama-server');
    assert.equal(translated.text, 'SQLite WAL enables concurrent readers [1].');
  } finally {
    mockLlama.close();
  }
});

// ============================================================================
// 7. STORY-02 AC-3 & AC-4: Lightpanda Tier-2 SPA, Fail-Closed Proxy, SSRF, Minimal ENV & Anti-CAPTCHA
// ============================================================================
test('W1-07: Lightpanda fail-closed sem proxy, bloqueio SSRF antes do spawn, ENV mínimo, SPA extraction, Anti-CAPTCHA e degradação graciosa', async () => {
  // 7.1 Detecção de shells SPA
  assert.equal(detectSpaShell('<html><body><div id="root"></div><script src="/app.js"></script></body></html>', ''), true);
  assert.equal(detectSpaShell('<html><body><script id="__NEXT_DATA__">{}</script><div>Nav</div></body></html>', 'Nav'), true);
  assert.equal(detectSpaShell('<html><body><noscript>Please enable JavaScript to continue.</noscript></body></html>', ''), true);
  assert.equal(
    detectSpaShell(
      '<html><body><article><p>Este é um artigo estático completo com bastante conteúdo técnico legível para ser extraído diretamente no Tier 1.</p></article></body></html>',
      'Este é um artigo estático completo com bastante conteúdo técnico legível para ser extraído diretamente no Tier 1.'
    ),
    false
  );

  // 7.2 Fail-closed sem DEEPEVIL_EGRESS_PROXY (zero spawns)
  let spawnCalls = 0;
  const noProxy = await extractWithLightpanda('https://spa.example.org/docs', {
    env: {},
    spawnFn: () => {
      spawnCalls += 1;
      return makeMockSpawnChild();
    }
  });
  assert.equal(noProxy.ok, false);
  assert.equal(noProxy.code, 'ERR_LIGHTPANDA_EGRESS_PROXY_REQUIRED');
  assert.equal(spawnCalls, 0);

  // 7.3 Bloqueio SSRF ANTES do spawn (inclusive DNS rebinding)
  const ssrfTargets = [
    'http://127.0.0.1:3000/health',
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.1/admin',
    'file:///etc/passwd',
    'http://localhost:8081/v1/models'
  ];
  for (const target of ssrfTargets) {
    const blocked = await extractWithLightpanda(target, {
      egressProxyUrl: 'http://127.0.0.1:19999',
      spawnFn: () => {
        spawnCalls += 1;
        return makeMockSpawnChild();
      }
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'ERR_SSRF_BLOCKED', `SSRF deveria bloquear ${target}`);
  }
  const rebindBlocked = await extractWithLightpanda('https://rebind.example.org/page', {
    egressProxyUrl: 'http://127.0.0.1:19999',
    lookupFn: async () => [{ address: '169.254.169.254', family: 4 }],
    spawnFn: () => {
      spawnCalls += 1;
      return makeMockSpawnChild();
    }
  });
  assert.equal(rebindBlocked.ok, false);
  assert.equal(rebindBlocked.code, 'ERR_SSRF_BLOCKED');
  assert.equal(spawnCalls, 0, 'Lightpanda NUNCA pode ser spawnado para URLs bloqueadas por SSRF');

  // 7.4 Minimal allowlisted ENV (zero segredos de process.env) + extração SPA via extractTopSources
  let capturedSpawnEnv = null;
  let maxObservedConcurrency = 0;
  let currentConcurrency = 0;

  const prevSecret = process.env.DEEPEVIL_SESSION_TOKEN;
  const prevApiKey = process.env.ANTHROPIC_API_KEY;
  process.env.DEEPEVIL_SESSION_TOKEN = 'super-secret-desktop-token';
  process.env.ANTHROPIC_API_KEY = 'sk-ant-top-secret';

  try {
    const minEnv = buildMinimalLightpandaEnv('http://127.0.0.1:19999', '/tmp/lp-test');
    assert.equal(minEnv.DEEPEVIL_SESSION_TOKEN, undefined);
    assert.equal(minEnv.ANTHROPIC_API_KEY, undefined);
    assert.equal(minEnv.HTTP_PROXY, 'http://127.0.0.1:19999');
    assert.equal(minEnv.HTTPS_PROXY, 'http://127.0.0.1:19999');
    assert.equal(minEnv.ALL_PROXY, 'http://127.0.0.1:19999');
    assert.equal(minEnv.NO_PROXY, '');

    const testSemaphore = createSemaphore(2);
    const mockSpawnSpa = (_bin, _args, opts) => {
      capturedSpawnEnv = opts.env;
      currentConcurrency += 1;
      maxObservedConcurrency = Math.max(maxObservedConcurrency, currentConcurrency);
      const renderedHtml = `<!DOCTYPE html><html><head><title>SPA Rendered Article</title></head><body><main><article><h1>SPA Rendered Article</h1><p>Conteúdo renderizado com sucesso pelo Lightpanda em ambiente isolado sem acesso a segredos nem rede interna.</p></article></main></body></html>`;
      const child = makeMockSpawnChild({ stdout: renderedHtml, exitCode: 0, delayMs: 25 });
      child.on('close', () => {
        currentConcurrency -= 1;
      });
      return child;
    };

    const metrics = [];
    const candidates = [
      { url: 'https://spa-app-1.example.org/doc', title: 'SPA 1' },
      { url: 'https://spa-app-2.example.org/doc', title: 'SPA 2' },
      { url: 'https://spa-app-3.example.org/doc', title: 'SPA 3' },
      {
        url: 'https://turnstile-protected.example.org/doc',
        title: 'Protected Page',
        description: 'Resumo seguro da SERP com mais de noventa caracteres explicando a documentação oficial sem precisar contornar proteção anti-bot.'
      }
    ];

    let lightpandaInvocationsOnCaptcha = 0;
    const outcome = await extractTopSources(candidates, {
      env: { DEEPEVIL_EGRESS_PROXY: 'http://127.0.0.1:19999' },
      egressProxyUrl: 'http://127.0.0.1:19999',
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      lightpandaSemaphore: testSemaphore,
      lightpandaSpawnFn: (bin, args, opts) => {
        if (args.some((a) => String(a).includes('turnstile-protected'))) {
          lightpandaInvocationsOnCaptcha += 1;
        }
        return mockSpawnSpa(bin, args, opts);
      },
      onMetric: (m) => metrics.push(m),
      requestFn: async (url) => {
        if (url.includes('turnstile-protected')) {
          return {
            statusCode: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
            body: Readable.from(['<html><head><title>Just a moment...</title></head><body><div class="cf-turnstile"></div></body></html>'])
          };
        }
        return {
          statusCode: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: Readable.from(['<!DOCTYPE html><html><head><title>Loading</title></head><body><div id="root"></div><script src="/bundle.js"></script></body></html>'])
        };
      }
    });

    assert.equal(lightpandaInvocationsOnCaptcha, 0, 'Lightpanda JAMAIS pode ser invocado em página com CAPTCHA/Turnstile');
    assert.ok(metrics.some((m) => m.event === 'tier2_challenge_skipped'));
    assert.ok(metrics.some((m) => m.event === 'tier2_lightpanda_ok'));
    assert.ok(maxObservedConcurrency <= 2, `Concorrência do Lightpanda deve ser <= 2 (observado: ${maxObservedConcurrency})`);
    assert.equal(capturedSpawnEnv.DEEPEVIL_SESSION_TOKEN, undefined);
    assert.equal(capturedSpawnEnv.ANTHROPIC_API_KEY, undefined);
    assert.equal(capturedSpawnEnv.HTTP_PROXY, 'http://127.0.0.1:19999');

    const lpSources = outcome.sources.filter((s) => s.extractedVia === 'lightpanda');
    assert.equal(lpSources.length, 3);
    const snippetSource = outcome.sources.find((s) => s.domain === 'turnstile-protected.example.org');
    assert.equal(snippetSource.isSerpSnippet, true);

    // 7.5 Timeout OS (SIGKILL) -> tier2_timeout
    const timedOut = await extractWithLightpanda('https://slow-spa.example.org/', {
      egressProxyUrl: 'http://127.0.0.1:19999',
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      timeoutMs: 220,
      spawnFn: () => makeMockSpawnChild({ hang: true })
    });
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.reason, 'tier2_timeout');

    // 7.6 Anti-CAPTCHA sentinel cobre 403 e 429 diretamente
    assert.equal(isChallengeBlockedResponse(403, '', '', ''), true);
    assert.equal(isChallengeBlockedResponse(429, '', '', ''), true);

    // 7.7 Degradação graciosa sem binário: busca NÃO falha e status reporta tier1-fallback
    const lpStatus = getLightpandaStatus({ LIGHTPANDA_ENABLED: 'false' });
    assert.equal(lpStatus.available, false);
    assert.equal(lpStatus.mode, 'tier1-fallback');

    const degradedSpa = await extractReadablePage('https://spa-no-bin.example.org/', 'SPA Fallback', {
      env: { LIGHTPANDA_ENABLED: 'false' },
      requestFn: async () => ({
        statusCode: 200,
        headers: { 'content-type': 'text/html' },
        body: Readable.from(['<html><body><div id="root"></div></body></html>'])
      })
    });
    assert.equal(degradedSpa, null);

    // 7.8 Canary test: fail-closed em spawn error, timeout e ausência de confirmação do proxy (ALTA-02)
    const canaryPass = await runLightpandaCanary({
      egressProxyUrl: 'http://127.0.0.1:19999',
      spawnFn: () => makeMockSpawnChild({ stdout: 'HTTP 403 Forbidden by egress proxy', exitCode: 1, delayMs: 5 })
    });
    assert.equal(canaryPass.ok, true);
    assert.equal(canaryPass.proxyHit, true);
    assert.equal(canaryPass.reason, 'canary_proxy_enforced');

    const canarySpawnErr = await runLightpandaCanary({
      egressProxyUrl: 'http://127.0.0.1:19999',
      spawnFn: () => {
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => true;
        process.nextTick(() => {
          const err = Object.assign(new Error('spawn lightpanda ENOENT'), { code: 'ENOENT' });
          child.emit('error', err);
        });
        return child;
      }
    });
    assert.equal(canarySpawnErr.ok, false);
    assert.equal(canarySpawnErr.reason, 'canary_spawn_error');
    assert.equal(canarySpawnErr.code, 'ERR_LIGHTPANDA_UNAVAILABLE');

    const canaryTimeout = await runLightpandaCanary({
      egressProxyUrl: 'http://127.0.0.1:19999',
      timeoutMs: 220,
      spawnFn: () => makeMockSpawnChild({ hang: true })
    });
    assert.equal(canaryTimeout.ok, false);
    assert.equal(canaryTimeout.reason, 'canary_timeout');
    assert.equal(canaryTimeout.code, 'ERR_LIGHTPANDA_TIMEOUT');

    const canaryZeroWithoutProxy = await runLightpandaCanary({
      egressProxyUrl: 'http://127.0.0.1:19999',
      spawnFn: () => makeMockSpawnChild({ stdout: '<html>empty</html>', exitCode: 0, delayMs: 5 })
    });
    assert.equal(canaryZeroWithoutProxy.ok, false);
    assert.equal(canaryZeroWithoutProxy.reason, 'canary_proxy_not_confirmed');

    const canaryCrashWithoutProxySignal = await runLightpandaCanary({
      egressProxyUrl: 'http://127.0.0.1:19999',
      spawnFn: () => makeMockSpawnChild({ stdout: 'segmentation fault', exitCode: 139, delayMs: 5 })
    });
    assert.equal(canaryCrashWithoutProxySignal.ok, false);
    assert.equal(canaryCrashWithoutProxySignal.reason, 'canary_proxy_not_confirmed');

    const canaryCallbackConfirmed = await runLightpandaCanary({
      egressProxyUrl: 'http://127.0.0.1:19999',
      spawnFn: () => makeMockSpawnChild({ stdout: '', exitCode: 1, delayMs: 5 }),
      expectProxyHitFn: async () => true
    });
    assert.equal(canaryCallbackConfirmed.ok, true);
    assert.equal(canaryCallbackConfirmed.proxyHit, true);

    const canaryCallbackMissed = await runLightpandaCanary({
      egressProxyUrl: 'http://127.0.0.1:19999',
      spawnFn: () => makeMockSpawnChild({ stdout: 'HTTP 403 Forbidden', exitCode: 1, delayMs: 5 }),
      expectProxyHitFn: async () => false
    });
    assert.equal(canaryCallbackMissed.ok, false);
    assert.equal(canaryCallbackMissed.reason, 'canary_proxy_not_confirmed');
  } finally {
    if (prevSecret === undefined) delete process.env.DEEPEVIL_SESSION_TOKEN;
    else process.env.DEEPEVIL_SESSION_TOKEN = prevSecret;
    if (prevApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevApiKey;
  }
});

// ============================================================================
// 8. Gate Hardening Fixes: ALTA-01, MEDIA-01, BAIXA-02, XDG CLI E2E com .env real
// ============================================================================
test('W1-08: ALTA-01 runtime URL traversal, MEDIA-01 safeMarkdownUrl, BAIXA-02 llama loopback/weak token/SSE paths e CLI E2E XDG com .env real', async () => {
  // 8.1 ALTA-01: validateRuntimeEntry bloqueia traversal, \, %2e%2e, query e fragment
  const sampleRt = loadRuntimesCatalog().runtimes[0];
  const forbiddenRuntimeUrls = [
    'https://github.com/ggml-org/llama.cpp/releases/../../../evil/repo/releases/download/v1/x.tar.gz',
    'https://github.com/ggml-org/llama.cpp/releases/download/b13029\\..\\evil.tar.gz',
    'https://github.com/ggml-org/llama.cpp/releases/%2e%2e/%2e%2e/evil/repo/x.tar.gz',
    'https://github.com/ggml-org/llama.cpp/releases/download/b13029/x.tar.gz?redirect=evil',
    'https://github.com/ggml-org/llama.cpp/releases/download/b13029/x.tar.gz#frag'
  ];
  for (const badUrl of forbiddenRuntimeUrls) {
    assert.throws(
      () => validateRuntimeEntry({ ...sampleRt, url: badUrl }),
      (err) => err && err.code === 'ERR_RUNTIME_URL_FORBIDDEN',
      `validateRuntimeEntry deveria rejeitar ${badUrl}`
    );
  }

  // 8.2 MEDIA-01: safeMarkdownUrl previne breakout `](...)` no export.md + escape `<>` no título
  const breakoutUrl = 'https://example.org/p)[evil](javascript:alert(1))';
  const encodedUrl = safeMarkdownUrl(breakoutUrl);
  assert.doesNotMatch(encodedUrl, /[()<>]/);
  assert.match(encodedUrl, /%29/);
  assert.match(encodedUrl, /%28/);
  assert.equal(escapeMarkdownLinkText('Title <script> [a](b)'), 'Title \\<script\\> \\[a\\]\\(b\\)');

  const dbMd = createDatabase(':memory:');
  const convMd = dbMd.createConversation('Export Markdown Breakout');
  const turnMd = dbMd.createTurn({
    conversationId: convMd.id,
    question: 'Teste breakout URL',
    provider: 'ollama',
    model: 'granite4.2-uncensored:latest'
  });
  dbMd.saveTurnSources(turnMd.id, [
    {
      citationIndex: 1,
      url: breakoutUrl,
      title: 'Docs <tag>',
      domain: 'example.org',
      excerpt: 'Excerpt válido.'
    }
  ]);
  dbMd.completeTurn(turnMd.id, { answerMarkdown: 'Ok [1].', provider: 'ollama', model: 'granite4.2-uncensored:latest' });
  const appMd = createApp({ db: dbMd, env: {} });
  const srvMd = http.createServer(appMd);
  await new Promise((resolve) => srvMd.listen(0, '127.0.0.1', resolve));
  try {
    const expRes = await fetch(`http://127.0.0.1:${srvMd.address().port}/turns/${turnMd.id}/export.md`);
    assert.equal(expRes.status, 200);
    const md = await expRes.text();
    assert.match(md, /\[Docs \\<tag\\>\]\(https:\/\/example\.org\/p%29\[evil\]%28javascript:alert%281%29%29\)/);
  } finally {
    srvMd.close();
    dbMd.close();
  }

  // 8.3 BAIXA-02: home.arpa exato, token desktop < 32 chars, SSE paths/secrets e llama-server loopback-only
  await assert.rejects(
    () => assertSafeOutboundUrl('http://home.arpa/'),
    (err) => err && err.code === 'ERR_SSRF_BLOCKED'
  );
  assert.throws(
    () => createDesktopAuthManager({ sessionToken: 'too-short-token-123' }),
    (err) => err && err.code === 'ERR_AUTH_WEAK_TOKEN'
  );

  for (const leakMsg of [
    'Failed reading /Users/alice/.config/deepevil/config.json',
    'Open /Library/Application Support/DeepEvil/deepevil.sqlite failed',
    'Temp /private/tmp/secret.key unreadable',
    'Socket /run/user/1000/deepevil.sock failed',
    'Leak EGRESS_PROXY_TOKEN=xyz',
    'Header x-api-key rejected',
    'Invalid cookie deepevil_sid_3000=deadbeef'
  ]) {
    const sanitized = sanitizeSseError(new Error(leakMsg));
    assert.equal(sanitized.code, 'ERR_INTERNAL_PIPELINE', `Esperava sanitização para: ${leakMsg}`);
    assert.doesNotMatch(sanitized.message, /\/Users\/|\/Library\/|\/private\/|\/run\/|EGRESS_PROXY_TOKEN|x-api-key|deepevil_sid_/);
  }

  let llamaReqCount = 0;
  await assert.rejects(
    () =>
      streamFromLlamaServer({
        baseUrl: 'https://evil.attacker.tld:8081',
        apiKey: 'llama_secret_must_never_leave_loopback',
        model: 'eriktonon/deepseek-v4.1-flash-1017:9b',
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        onToken: () => {},
        requestFn: async () => {
          llamaReqCount += 1;
          throw new Error('Nunca deveria chamar requestFn para host externo');
        }
      }),
    (err) => err && err.code === 'ERR_LLAMA_NON_LOOPBACK_URL'
  );
  await assert.rejects(
    () =>
      probeLlamaServerHealth(
        { LLAMA_BASE_URL: 'http://192.168.1.50:8081', LLAMA_API_KEY: 'llama_secret_must_never_leave_loopback' },
        {
          requestFn: async () => {
            llamaReqCount += 1;
            throw new Error('Nunca deveria sondar host externo com LLAMA_API_KEY');
          }
        }
      ),
    (err) => err && err.code === 'ERR_LLAMA_NON_LOOPBACK_URL'
  );
  assert.equal(llamaReqCount, 0);

  // 8.4 Unificação resolveAppPaths vs resolveDatabasePath para DB_PATH relativo + loadDotenvSafely em Desktop Mode
  const relEnv = { DB_PATH: './rel-dir/test.sqlite', XDG_DATA_HOME: '/tmp/xdg-rel' };
  const fakeCwd = '/tmp/deepevil-cwd-test';
  const appPathsRel = resolveAppPaths(relEnv, { cwd: fakeCwd });
  const dbPathRel = resolveDatabasePath(relEnv, { cwd: fakeCwd });
  assert.equal(appPathsRel.dbPath, '/tmp/deepevil-cwd-test/rel-dir/test.sqlite');
  assert.equal(dbPathRel.dbPath, appPathsRel.dbPath);

  const desktopEnv = { DEEPEVIL_SESSION_TOKEN: 'a'.repeat(64) };
  assert.equal(loadDotenvSafely(desktopEnv).reason, 'desktop_mode');
  assert.equal(desktopEnv.DB_PATH, undefined);

  // 8.5 DEFEITO #1 E2E: spawn real de `node bin/deepevil-server.js start` com .env presente na raiz do repo
  const getFreePort = () =>
    new Promise((resolve, reject) => {
      const s = http.createServer();
      s.listen(0, '127.0.0.1', () => {
        const p = s.address().port;
        s.close(() => resolve(p));
      });
      s.on('error', reject);
    });

  const mockLlama = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => mockLlama.listen(0, '127.0.0.1', resolve));
  const mockLlamaPort = mockLlama.address().port;

  const repoLegacyDb = path.join(PROJECT_ROOT, 'data', 'perplexity.sqlite');
  const hadRepoLegacyDb = fs.existsSync(repoLegacyDb);
  const repoLegacyHashBefore = hadRepoLegacyDb
    ? crypto.createHash('sha256').update(fs.readFileSync(repoLegacyDb)).digest('hex')
    : null;

  const tmpRoot = mkTempDir('deepevil-cli-e2e-');
  const tmpCfg = path.join(tmpRoot, 'xdg-cfg');
  const tmpDataFlag = path.join(tmpRoot, 'cli-data-dir');
  const tmpXdgData = path.join(tmpRoot, 'xdg-data');

  const waitForHealth = async (port, maxWaitMs = 5000) => {
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/health`);
        if (r.status === 200) {
          return await r.json();
        }
      } catch (_) {}
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error(`Servidor na porta ${port} não respondeu /health em ${maxWaitMs}ms`);
  };

  const stopChild = (child) =>
    new Promise((resolve) => {
      if (!child || child.exitCode !== null) {
        resolve();
        return;
      }
      child.once('close', () => resolve());
      child.kill('SIGTERM');
    });

  let child1 = null;
  let child2 = null;
  try {
    // Cenário A: CLI com --data-dir explícito + XDG_CONFIG_HOME/XDG_DATA_HOME (com .env real contendo DB_PATH na raiz)
    const port1 = await getFreePort();
    const childEnv1 = {
      PATH: process.env.PATH,
      HOME: tmpRoot,
      XDG_CONFIG_HOME: tmpCfg,
      XDG_DATA_HOME: tmpXdgData,
      LLM_PROVIDER: 'llama-server',
      LLAMA_BASE_URL: `http://127.0.0.1:${mockLlamaPort}`,
      LLAMA_API_KEY: 'e2e-llama-key',
      LIGHTPANDA_ENABLED: 'false'
    };
    child1 = spawn(
      process.execPath,
      [
        path.join(PROJECT_ROOT, 'bin', 'deepevil-server.js'),
        'start',
        '--port',
        String(port1),
        '--data-dir',
        tmpDataFlag
      ],
      { cwd: PROJECT_ROOT, env: childEnv1, stdio: ['ignore', 'pipe', 'pipe'] }
    );

    const health1 = await waitForHealth(port1);
    assert.equal(health1.status, 'ok');
    assert.equal(health1.sqlite.online, true);
    assert.equal(health1.sqlite.engine, 'node:sqlite');
    assert.equal(health1.sqlite.fts5, true);
    assert.equal(health1.qdrant.enabled, false);
    assert.equal(health1.qdrant.mode, 'standalone-fts5');

    const expectedDb1 = path.join(tmpDataFlag, 'deepevil.sqlite');
    assert.equal(fs.existsSync(expectedDb1), true, 'deepevil.sqlite deve ser criado em --data-dir, ignorando DB_PATH do .env');
    if (process.platform !== 'win32') {
      assert.equal(fs.lstatSync(tmpDataFlag).mode & 0o777, 0o700);
      assert.equal(fs.lstatSync(expectedDb1).mode & 0o777, 0o600);
    }
    await stopChild(child1);
    child1 = null;

    // Cenário B: apenas XDG_DATA_HOME sem --data-dir (com .env real na raiz)
    const port2 = await getFreePort();
    child2 = spawn(
      process.execPath,
      [path.join(PROJECT_ROOT, 'bin', 'deepevil-server.js'), 'start', '--port', String(port2)],
      { cwd: PROJECT_ROOT, env: childEnv1, stdio: ['ignore', 'pipe', 'pipe'] }
    );
    const health2 = await waitForHealth(port2);
    assert.equal(health2.status, 'ok');
    const expectedDb2 = path.join(tmpXdgData, 'deepevil', 'deepevil.sqlite');
    assert.equal(fs.existsSync(expectedDb2), true, 'deepevil.sqlite deve ser criado em $XDG_DATA_HOME/deepevil/');
    if (process.platform !== 'win32') {
      assert.equal(fs.lstatSync(path.dirname(expectedDb2)).mode & 0o777, 0o700);
      assert.equal(fs.lstatSync(expectedDb2).mode & 0o777, 0o600);
    }
    await stopChild(child2);
    child2 = null;

    // Banco legado do repositório NÃO foi tocado
    if (hadRepoLegacyDb) {
      const repoLegacyHashAfter = crypto.createHash('sha256').update(fs.readFileSync(repoLegacyDb)).digest('hex');
      assert.equal(repoLegacyHashAfter, repoLegacyHashBefore, 'data/perplexity.sqlite do repo NÃO pode ser modificado');
    }
  } finally {
    await stopChild(child1);
    await stopChild(child2);
    mockLlama.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('W1-09: fallback de conhecimento local sem recusa hardcoded quando sources=[] + searchBingRss anti-envenenamento', async () => {
  const { streamAnswer } = require('../src/llm');
  const { searchBingRss } = require('../src/search');
  const { renderPipelineStatusBadge, renderTurnSourcesFootnotes } = require('../src/render');

  // 1. streamAnswer com sources=[] deve acionar o LLM local e sanitizar qualquer [1]
  let llamaCalled = false;
  const mockLlamaRequest = async () => {
    llamaCalled = true;
    const chunks = [
      'data: {"choices":[{"delta":{"content":"Para preparar arroz soltinho, lave os grãos e refogue bem [1]."}}]}\n\n',
      'data: [DONE]\n\n'
    ];
    return {
      statusCode: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: Readable.from(chunks)
    };
  };

  const result = await streamAnswer({
    question: 'como fazer arroz soltinho',
    sources: [],
    env: {
      LLM_PROVIDER: 'llama-server',
      LLAMA_BASE_URL: 'http://127.0.0.1:18081',
      LLAMA_API_KEY: 'test-token-1234567890abcdef',
      LLAMA_MODEL: 'eriktonon/deepseek-v4.1-flash-1017:9b'
    },
    searchLang: 'pt-BR',
    requestFn: mockLlamaRequest
  });

  assert.equal(llamaCalled, true, 'LLM local deve ser chamado diretamente quando 0 fontes web forem extraídas');
  assert.match(result.text, /arroz soltinho/i);
  assert.doesNotMatch(result.text, /\[1\]/, 'Citações [n] não podem vazar no modo conhecimento local');
  assert.doesNotMatch(result.text, /Não foi possível obter e extrair conteúdo legível/i);

  // 2. UI badge e footer para 0 fontes exibem modo conhecimento local + barra de ações (EN default + pt-BR)
  const badgeHtmlEn = renderPipelineStatusBadge('completed', {
    extractedCount: 0,
    model: 'eriktonon/bonsai-2-uncensored:9b',
    durationMs: 1400
  });
  assert.match(badgeHtmlEn, /Local knowledge \(no web sources\)/);

  const badgeHtmlPt = renderPipelineStatusBadge('completed', {
    uiLang: 'pt-BR',
    extractedCount: 0,
    model: 'eriktonon/bonsai-2-uncensored:9b',
    durationMs: 1400
  });
  assert.match(badgeHtmlPt, /Conhecimento local \(sem fontes web\)/);

  const footHtml = renderTurnSourcesFootnotes(77, [], { status: 'completed' });
  assert.match(footHtml, /Answered directly by the local model/);
  assert.match(footHtml, /data-copy-turn="77"/);
  assert.match(footHtml, /data-rewrite-turn="77"/);

  const footHtmlPt = renderTurnSourcesFootnotes(77, [], { status: 'completed', uiLang: 'pt-BR' });
  assert.match(footHtmlPt, /Respondido diretamente pelo modelo local/);

  // 3. searchBingRss extrai resultados relevantes e descarta resultados envenenados fora do tema
  const mockRss = `<?xml version="1.0" encoding="utf-8"?><rss version="2.0"><channel>
    <item>
      <title>Como fazer arroz soltinho perfeito passo a passo</title>
      <link>https://receitas.example.org/arroz-soltinho</link>
      <description>Dicas para deixar o arroz soltinho na panela sem empapar.</description>
    </item>
    <item>
      <title>Matar - Dicio, Dicionário Online</title>
      <link>https://dicio.example.org/matar</link>
      <description>Significado e conjugação do verbo matar.</description>
    </item>
  </channel></rss>`;

  const rssResults = await searchBingRss('como fazer arroz soltinho', {
    httpRequest: async () => ({
      statusCode: 200,
      headers: { 'content-type': 'application/xml' },
      body: { text: async () => mockRss }
    }),
    count: 6,
    searchLang: 'pt-BR'
  });

  assert.equal(rssResults.length, 1);
  assert.equal(rssResults[0].url, 'https://receitas.example.org/arroz-soltinho');
});
