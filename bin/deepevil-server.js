#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const pkg = require('../package.json');
const { resolveAppPaths } = require('../src/paths');
const { loadModelCatalog, loadRuntimesCatalog } = require('../src/catalog');
const { resolveLightpandaBinary } = require('../src/lightpanda');
const { parsePositiveInt } = require('../src/security');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const EXPECTED_HTMX_SHA256 = 'd6fdc75f204e6bdefa99b69bf1e6d4ac69b8a364f77929f45c13476b4000f717';
const TRUSTED_LLAMA_PATHS = ['/usr/bin/llama-server', '/usr/local/bin/llama-server'];

function parseNodeVersion(ver = process.versions.node) {
  const parts = String(ver || '0.0.0').split('.').map((n) => Number.parseInt(n, 10) || 0);
  return { major: parts[0] || 0, minor: parts[1] || 0, patch: parts[2] || 0 };
}

function isNodeVersionSupported(ver = process.versions.node) {
  const { major, minor } = parseNodeVersion(ver);
  return major > 22 || (major === 22 && minor >= 5);
}

function checkImmutableSystemBinary(candidates, fallbackDir, binName) {
  for (const p of candidates) {
    try {
      const st = fs.lstatSync(p);
      if (st.isFile() && !st.isSymbolicLink() && (process.platform === 'win32' || (st.uid === 0 && (st.mode & 0o022) === 0))) {
        return { found: true, path: p, source: 'system' };
      }
    } catch (_) {}
  }
  if (fallbackDir && binName) {
    const userPath = path.join(fallbackDir, binName);
    try {
      const st = fs.lstatSync(userPath);
      const isSafePosix =
        process.platform === 'win32' ||
        ((typeof process.getuid !== 'function' || st.uid === process.getuid()) &&
          (st.mode & 0o022) === 0 &&
          (st.mode & 0o111) !== 0);
      if (st.isFile() && !st.isSymbolicLink() && isSafePosix) {
        return { found: true, path: userPath, source: 'xdg-bin' };
      }
    } catch (_) {}
  }
  return { found: false, path: null, source: null };
}

function runDoctor(env = process.env) {
  const checks = [];

  // 1. Node.js >= 22.5.0
  const nodeOk = isNodeVersionSupported(process.versions.node);
  checks.push({
    name: 'node_version',
    critical: true,
    ok: nodeOk,
    detail: `Node.js v${process.versions.node} (required >=22.5.0)`
  });

  // 2. node:sqlite + FTS5
  let sqliteOk = false;
  let sqliteDetail = '';
  try {
    const { DatabaseSync } = require('node:sqlite');
    const memDb = new DatabaseSync(':memory:');
    memDb.exec('CREATE VIRTUAL TABLE _doctor_fts USING fts5(content);');
    memDb.prepare('INSERT INTO _doctor_fts (content) VALUES (?)').run('deepevil sovereign engine');
    const row = memDb.prepare("SELECT content FROM _doctor_fts WHERE _doctor_fts MATCH 'sovereign'").get();
    memDb.close();
    sqliteOk = Boolean(row && row.content);
    sqliteDetail = sqliteOk ? 'node:sqlite DatabaseSync + FTS5 operational' : 'FTS5 query returned empty';
  } catch (err) {
    sqliteOk = false;
    sqliteDetail = err?.message || String(err);
  }
  checks.push({
    name: 'node_sqlite_fts5',
    critical: true,
    ok: sqliteOk,
    detail: sqliteDetail
  });

  // 3. XDG/AppData Paths
  const paths = resolveAppPaths(env);
  checks.push({
    name: 'xdg_paths',
    critical: true,
    ok: Boolean(paths.configDir && paths.dataDir && paths.cacheDir),
    detail: `config=${paths.configDir} data=${paths.dataDir} cache=${paths.cacheDir}`
  });

  // 4. Sovereign Catalog Integrity
  let catalogOk = false;
  let catalogDetail = '';
  try {
    const modelsCatalog = loadModelCatalog();
    const runtimesCatalog = loadRuntimesCatalog();
    catalogOk = modelsCatalog.models.length >= 7 && runtimesCatalog.runtimes.length >= 1;
    catalogDetail = `${modelsCatalog.models.length} models (${modelsCatalog.namespace}/*), ${runtimesCatalog.runtimes.length} runtime packs verified`;
  } catch (err) {
    catalogOk = false;
    catalogDetail = `${err?.code || 'ERR_CATALOG'}: ${err?.message || err}`;
  }
  checks.push({
    name: 'sovereign_catalog',
    critical: true,
    ok: catalogOk,
    detail: catalogDetail
  });

  // 5. Vendored HTMX integrity
  const htmxPath = path.join(PROJECT_ROOT, 'public', 'vendor', 'htmx.min.js');
  let htmxOk = false;
  let htmxDetail = 'missing public/vendor/htmx.min.js';
  try {
    const buf = fs.readFileSync(htmxPath);
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    htmxOk = sha === EXPECTED_HTMX_SHA256;
    htmxDetail = htmxOk ? `verified sha256=${sha.slice(0, 16)}...` : `sha256 mismatch: ${sha}`;
  } catch (err) {
    htmxDetail = err?.message || String(err);
  }
  checks.push({
    name: 'vendored_htmx',
    critical: true,
    ok: htmxOk,
    detail: htmxDetail
  });

  // 6. Optional host sidecars: llama-server & lightpanda
  const llamaBin = checkImmutableSystemBinary(
    TRUSTED_LLAMA_PATHS,
    paths.binDir,
    process.platform === 'win32' ? 'llama-server.exe' : 'llama-server'
  );
  checks.push({
    name: 'llama_server',
    critical: false,
    ok: llamaBin.found,
    detail: llamaBin.found ? `${llamaBin.path} (${llamaBin.source})` : 'not found (can use Ollama or provision on demand)'
  });

  const lpPath = resolveLightpandaBinary(env);
  checks.push({
    name: 'lightpanda',
    critical: false,
    ok: Boolean(lpPath),
    detail: lpPath ? `${lpPath}` : 'not installed (Tier-1 Readability + snippet fallback active)'
  });

  const allCriticalOk = checks.filter((c) => c.critical).every((c) => c.ok);
  return { ok: allCriticalOk, version: pkg.version, checks, paths };
}

function parseCliArgs(argv) {
  const opts = {
    command: 'start',
    port: null,
    host: null,
    configDir: null,
    dataDir: null,
    dbPath: null,
    json: false,
    showVersion: false,
    showHelp: false
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === 'doctor') {
      opts.command = 'doctor';
      continue;
    }
    if (arg === 'start') {
      opts.command = 'start';
      continue;
    }
    if (arg === '--version' || arg === '-v') {
      opts.showVersion = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      opts.showHelp = true;
      continue;
    }
    if (arg === '--json') {
      opts.json = true;
      continue;
    }

    const takeVal = (flag) => {
      if (arg.startsWith(`${flag}=`)) {
        return arg.slice(flag.length + 1);
      }
      if (arg === flag && i + 1 < argv.length) {
        i += 1;
        return argv[i];
      }
      return null;
    };

    const portVal = takeVal('--port');
    if (portVal !== null) {
      opts.port = parsePositiveInt(portVal, null, 1, 65535);
      if (!opts.port) {
        throw new Error(`Porta inválida: "${portVal}"`);
      }
      continue;
    }

    const hostVal = takeVal('--host');
    if (hostVal !== null) {
      opts.host = hostVal.trim();
      continue;
    }

    const configDirVal = takeVal('--config-dir');
    if (configDirVal !== null) {
      opts.configDir = configDirVal.trim();
      continue;
    }

    const dataDirVal = takeVal('--data-dir');
    if (dataDirVal !== null) {
      opts.dataDir = dataDirVal.trim();
      continue;
    }

    const dbPathVal = takeVal('--db-path');
    if (dbPathVal !== null) {
      opts.dbPath = dbPathVal.trim();
      continue;
    }
  }

  return opts;
}

function printUsage() {
  console.log([
    `deepevil-server v${pkg.version} — DeepEvil Sovereign Research Engine Daemon`,
    '',
    'Usage:',
    '  deepevil-server [start] [options]',
    '  deepevil-server doctor [--json]',
    '',
    'Options:',
    '  --port <port>          Loopback HTTP port (default: $PORT or 3000)',
    '  --host <host>          Bind address (default: $HOST or 127.0.0.1)',
    '  --config-dir <dir>     Override XDG config directory (DEEPEVIL_CONFIG_DIR)',
    '  --data-dir <dir>       Override XDG data directory (DEEPEVIL_DATA_DIR)',
    '  --db-path <path>       Override SQLite database path (DB_PATH)',
    '  -v, --version          Show version',
    '  -h, --help             Show this help message'
  ].join('\n'));
}

function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    console.error(`[deepevil-server] ${err.message}`);
    process.exit(1);
  }

  if (opts.showHelp) {
    printUsage();
    process.exit(0);
  }

  if (opts.showVersion) {
    console.log(`deepevil-server v${pkg.version}`);
    process.exit(0);
  }

  if (opts.configDir) process.env.DEEPEVIL_CONFIG_DIR = opts.configDir;
  if (opts.dataDir) process.env.DEEPEVIL_DATA_DIR = opts.dataDir;
  if (opts.dbPath) process.env.DB_PATH = opts.dbPath;
  if (opts.port) process.env.PORT = String(opts.port);
  if (opts.host) process.env.HOST = opts.host;

  if (opts.command === 'doctor') {
    const report = runDoctor(process.env);
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`DeepEvil Server Doctor v${report.version}`);
      for (const c of report.checks) {
        const icon = c.ok ? '[OK]' : c.critical ? '[FAIL]' : '[WARN]';
        console.log(`  ${icon} ${c.name}: ${c.detail}`);
      }
    }
    process.exit(report.ok ? 0 : 1);
  }

  const { startServer } = require('../src/server');
  startServer({
    port: opts.port ?? undefined,
    host: opts.host ?? undefined,
    env: process.env
  });
}

if (require.main === module) {
  main();
}

module.exports = {
  parseCliArgs,
  runDoctor,
  isNodeVersionSupported
};
