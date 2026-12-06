'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const i18n = require('../public/i18n');
const { createDatabase } = require('../src/db');
const { createApp } = require('../src/server');
const { DEFAULT_CONFIG, readConfig, writeConfigAtomic } = require('../src/paths');

const REPO_ROOT = path.resolve(__dirname, '..');

async function startTempServer(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test('I18N-1: All 9 locales have 100% key parity and non-empty strings', () => {
  const expectedCodes = ['en', 'pt-BR', 'es', 'fr', 'de', 'ja', 'ko', 'zh', 'ru'];
  assert.deepEqual(
    i18n.SUPPORTED_UI_LANGUAGES.map((l) => l.code),
    expectedCodes
  );
  assert.equal(i18n.DEFAULT_UI_LANG, 'en');
  assert.equal(DEFAULT_CONFIG.ui.language, 'en');

  const baseKeys = Object.keys(i18n.DICTIONARIES.en);
  assert.ok(baseKeys.length >= 150, `Expected rich dictionary, got ${baseKeys.length} keys`);

  for (const code of expectedCodes) {
    const dict = i18n.DICTIONARIES[code];
    assert.ok(dict && typeof dict === 'object', `Missing dictionary for ${code}`);
    for (const key of baseKeys) {
      assert.equal(typeof dict[key], 'string', `Missing key "${key}" in locale "${code}"`);
      assert.ok(dict[key].trim().length > 0, `Empty key "${key}" in locale "${code}"`);
    }
  }
});

test('I18N-2: Locale normalization and OS env auto-detection', () => {
  assert.equal(i18n.normalizeUiLang('en_US.UTF-8'), 'en');
  assert.equal(i18n.normalizeUiLang('pt_BR.UTF-8'), 'pt-BR');
  assert.equal(i18n.normalizeUiLang('pt'), 'pt-BR');
  assert.equal(i18n.normalizeUiLang('es-AR'), 'es');
  assert.equal(i18n.normalizeUiLang('fr_FR.UTF-8'), 'fr');
  assert.equal(i18n.normalizeUiLang('de_DE'), 'de');
  assert.equal(i18n.normalizeUiLang('ja_JP.UTF-8'), 'ja');
  assert.equal(i18n.normalizeUiLang('ko_KR'), 'ko');
  assert.equal(i18n.normalizeUiLang('zh_CN.UTF-8'), 'zh');
  assert.equal(i18n.normalizeUiLang('ru_RU'), 'ru');
  assert.equal(i18n.normalizeUiLang('unknown-locale'), 'en');
  assert.equal(i18n.tryParseExactUiLang('unknown-locale'), null);

  // In test mode without DEEPEVIL_UI_LANG, deterministic English fallback
  assert.equal(i18n.detectEnvUiLang({ NODE_ENV: 'test', LANG: 'pt_BR.UTF-8' }), 'en');
  // Explicit DEEPEVIL_UI_LANG always wins
  assert.equal(i18n.detectEnvUiLang({ NODE_ENV: 'test', DEEPEVIL_UI_LANG: 'ja' }), 'ja');
  // In non-test mode, LANG / LC_ALL auto-detects OS locale
  assert.equal(i18n.detectEnvUiLang({ NODE_ENV: 'production', LANG: 'pt_BR.UTF-8' }), 'pt-BR');
  assert.equal(i18n.detectEnvUiLang({ NODE_ENV: 'production', LC_ALL: 'de_DE.UTF-8' }), 'de');
  assert.equal(i18n.detectEnvUiLang({ NODE_ENV: 'production', LANG: 'C.UTF-8' }), 'en');
});

test('I18N-3: SSR defaults to English, serves /i18n.js, supports ?uiLang= and live config.json switch', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deepevil-i18n-test-'));
  const configPath = path.join(tmpDir, 'config.json');
  const db = createDatabase(':memory:');
  const app = createApp({
    db,
    configPath,
    env: { NODE_ENV: 'test', QDRANT_ENABLED: 'false' },
    listModelsFn: async () => [{ name: 'eriktonon/deepseek-v4.1-flash-1017:9b', sizeGb: '5.5' }]
  });

  const { server, baseUrl } = await startTempServer(app);
  try {
    // 1. Static /i18n.js served cleanly
    const jsRes = await fetch(`${baseUrl}/i18n.js`);
    assert.equal(jsRes.status, 200);
    const jsText = await jsRes.text();
    assert.match(jsText, /DeepEvilI18n/);

    // 2. Default SSR is native English
    const enRes = await fetch(`${baseUrl}/`);
    assert.equal(enRes.status, 200);
    const enHtml = await enRes.text();
    assert.match(enHtml, /<html lang="en" data-ui-lang="en">/);
    assert.match(enHtml, /New Research/);
    assert.match(enHtml, /Hardware &amp; Local Model Assistant/);
    assert.match(enHtml, /Ask about this page/);
    assert.match(enHtml, /id="ui-lang-select"/);

    // 3. ?uiLang=pt-BR switches SSR chrome on demand
    const ptRes = await fetch(`${baseUrl}/?uiLang=pt-BR`);
    assert.equal(ptRes.status, 200);
    const ptHtml = await ptRes.text();
    assert.match(ptHtml, /<html lang="pt-BR" data-ui-lang="pt-BR">/);
    assert.match(ptHtml, /Nova Pesquisa/);
    assert.match(ptHtml, /Perguntar sobre esta página/);
    assert.match(ptHtml, /Abrir página interativa/);

    // 4. PATCH /api/settings persists ui.language and updates SSR immediately
    const patchRes = await fetch(`${baseUrl}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ui: { language: 'es' } })
    });
    assert.equal(patchRes.status, 200);
    const esRes = await fetch(`${baseUrl}/`);
    const esHtml = await esRes.text();
    assert.match(esHtml, /<html lang="es" data-ui-lang="es">/);
    assert.match(esHtml, /Nueva Búsqueda/);
    assert.match(esHtml, /Configuración/);

    // 5. External atomic write to config.json (simulating Desktop IPC save_settings) is picked up without restart
    const nextCfg = readConfig({ NODE_ENV: 'test' }, { configPath });
    nextCfg.ui.language = 'ja';
    // Bump mtime explicitly by 1s to avoid same-ms filesystem timestamp resolution
    writeConfigAtomic(configPath, nextCfg);
    const futureTime = new Date(Date.now() + 2000);
    fs.utimesSync(configPath, futureTime, futureTime);

    const jaRes = await fetch(`${baseUrl}/`);
    const jaHtml = await jaRes.text();
    assert.match(jaHtml, /<html lang="ja" data-ui-lang="ja">/);
    assert.match(jaHtml, /新規リサーチ/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('I18N-4: Packaging allowlists all include public/i18n.js', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf-8'));
  assert.ok(pkg.files.includes('public/i18n.js'), 'package.json files must include public/i18n.js');

  const dockerfile = fs.readFileSync(path.join(REPO_ROOT, 'Dockerfile'), 'utf-8');
  assert.match(dockerfile, /COPY public\/i18n\.js \.\/public\/i18n\.js/);

  const pkgbuild = fs.readFileSync(path.join(REPO_ROOT, 'packaging/arch/PKGBUILD'), 'utf-8');
  assert.match(pkgbuild, /public\/i18n\.js/);

  const appimage = fs.readFileSync(path.join(REPO_ROOT, 'packaging/appimage/build-appimage.sh'), 'utf-8');
  assert.match(appimage, /public\/i18n\.js/);
});
