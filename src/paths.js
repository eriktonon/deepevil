'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { adoptLegacyDatabase } = require('./db');
const { DEFAULT_UI_LANG, detectEnvUiLang } = require('../public/i18n');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;

const DEFAULT_CONFIG = Object.freeze({
  $schema: 'deepevil-config-v2',
  schemaVersion: 2,
  onboardingCompleted: false,
  llm: Object.freeze({
    provider: 'llama-server',
    activeModelId: 'eriktonon/deepseek-v4.1-flash-1017:9b',
    backend: 'auto',
    gpuLayers: 'auto',
    ctxSize: 16384,
    temperature: 0.1,
    flashAttn: true,
    kvCacheType: 'q8_0',
    idleUnloadSecs: 300,
    ollamaBaseUrl: 'http://127.0.0.1:11434'
  }),
  storage: Object.freeze({
    modelsDir: null,
    allowOllamaBlobReuse: true
  }),
  extraction: Object.freeze({
    lightpandaEnabled: true,
    lightpandaMaxConcurrency: 2,
    lightpandaTimeoutMs: 8000
  }),
  memory: Object.freeze({
    fts5Enabled: true,
    qdrantEnabled: false,
    qdrantUrl: ''
  }),
  ui: Object.freeze({
    language: DEFAULT_UI_LANG,
    defaultFocus: 'web',
    defaultScope: 'global',
    minimizeToTray: true,
    externalBrowserMode: 'app_window'
  })
});

function createPathError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function lstatOrNull(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

function isOwnedByCurrentUser(stat) {
  if (process.platform === 'win32') return true;
  if (typeof process.getuid !== 'function') return true;
  return stat.uid === process.getuid();
}

function cloneDefaultConfig() {
  return JSON.parse(JSON.stringify(DEFAULT_CONFIG));
}

function isPlainObject(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function safeDeepMerge(target, source) {
  if (!isPlainObject(source)) return target;
  for (const key of Object.keys(source)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      continue;
    }
    const srcVal = source[key];
    if (srcVal === undefined) continue;
    if (isPlainObject(srcVal) && isPlainObject(target[key])) {
      safeDeepMerge(target[key], srcVal);
    } else if (Array.isArray(srcVal)) {
      target[key] = srcVal.slice();
    } else {
      target[key] = srcVal;
    }
  }
  return target;
}

function trimEnvPath(value) {
  const clean = String(value ?? '').trim();
  return clean || null;
}

function resolveExplicitDbPath(rawDbPath, pathImpl, cwd) {
  const clean = trimEnvPath(rawDbPath);
  if (!clean) return null;
  if (clean === ':memory:') return ':memory:';
  return pathImpl.isAbsolute(clean) ? clean : pathImpl.resolve(cwd, clean);
}

/**
 * Carrega `.env` somente em bootstrap explícito de CLI/servidor headless:
 * - NUNCA carrega em Desktop Mode (`DEEPEVIL_SESSION_TOKEN` presente) ou com `DEEPEVIL_NO_DOTENV=1`;
 * - NUNCA permite que `DB_PATH` presente no `.env` do repositório sobrescreva o isolamento
 *   quando `XDG_DATA_HOME` ou `DEEPEVIL_DATA_DIR` (`--data-dir`) já foi fornecido sem `DB_PATH` explícito.
 */
function loadDotenvSafely(targetEnv = process.env, options = {}) {
  if (trimEnvPath(targetEnv?.DEEPEVIL_SESSION_TOKEN)) {
    return { loaded: false, reason: 'desktop_mode' };
  }
  if (String(targetEnv?.DEEPEVIL_NO_DOTENV ?? '').trim() === '1') {
    return { loaded: false, reason: 'disabled_by_env' };
  }

  const envPath = options.envPath || path.join(PROJECT_ROOT, '.env');
  const hadXdgOrDataDir = Boolean(
    trimEnvPath(targetEnv?.DEEPEVIL_DATA_DIR) || trimEnvPath(targetEnv?.XDG_DATA_HOME)
  );
  const hadExplicitDbPath = Boolean(trimEnvPath(targetEnv?.DB_PATH));

  const dotenv = require('dotenv');
  const result = dotenv.config({ path: envPath, processEnv: targetEnv, quiet: true });

  if (
    hadXdgOrDataDir &&
    !hadExplicitDbPath &&
    result?.parsed &&
    Object.prototype.hasOwnProperty.call(result.parsed, 'DB_PATH')
  ) {
    delete targetEnv.DB_PATH;
  }

  return {
    loaded: !result?.error,
    reason: result?.error ? 'missing_or_unreadable' : 'loaded'
  };
}

/**
 * Resolve caminhos de estado do usuário segundo XDG (Linux/BSD),
 * Application Support (macOS) e AppData/LocalAppData (Windows),
 * respeitando overrides explícitos de ambiente (DEEPEVIL_* / DB_PATH).
 */
function resolveAppPaths(env = process.env, options = {}) {
  const platform = String(options.platform || process.platform);
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const cwd = trimEnvPath(options.cwd) || process.cwd();
  const homeDir =
    trimEnvPath(options.homeDir) ||
    trimEnvPath(env?.HOME) ||
    trimEnvPath(env?.USERPROFILE) ||
    os.homedir();

  let defaultConfigDir;
  let defaultDataDir;
  let defaultCacheDir;

  if (platform === 'darwin') {
    const appSupport = pathImpl.join(homeDir, 'Library', 'Application Support', 'DeepEvil');
    defaultConfigDir = appSupport;
    defaultDataDir = appSupport;
    defaultCacheDir = pathImpl.join(homeDir, 'Library', 'Caches', 'DeepEvil');
  } else if (platform === 'win32') {
    const appData = trimEnvPath(env?.APPDATA) || pathImpl.join(homeDir, 'AppData', 'Roaming');
    const localAppData = trimEnvPath(env?.LOCALAPPDATA) || pathImpl.join(homeDir, 'AppData', 'Local');
    defaultConfigDir = pathImpl.join(appData, 'DeepEvil');
    defaultDataDir = pathImpl.join(localAppData, 'DeepEvil');
    defaultCacheDir = pathImpl.join(localAppData, 'DeepEvil', 'cache');
  } else {
    const xdgConfig = trimEnvPath(env?.XDG_CONFIG_HOME) || pathImpl.join(homeDir, '.config');
    const xdgData = trimEnvPath(env?.XDG_DATA_HOME) || pathImpl.join(homeDir, '.local', 'share');
    const xdgCache = trimEnvPath(env?.XDG_CACHE_HOME) || pathImpl.join(homeDir, '.cache');
    defaultConfigDir = pathImpl.join(xdgConfig, 'deepevil');
    defaultDataDir = pathImpl.join(xdgData, 'deepevil');
    defaultCacheDir = pathImpl.join(xdgCache, 'deepevil');
  }

  const configDir = trimEnvPath(env?.DEEPEVIL_CONFIG_DIR) || defaultConfigDir;
  const dataDir = trimEnvPath(env?.DEEPEVIL_DATA_DIR) || defaultDataDir;
  const cacheDir = trimEnvPath(env?.DEEPEVIL_CACHE_DIR) || defaultCacheDir;
  const modelsDir = trimEnvPath(env?.DEEPEVIL_MODELS_DIR) || pathImpl.join(dataDir, 'models');
  const binDir = pathImpl.join(dataDir, 'bin');
  const logsDir = pathImpl.join(dataDir, 'logs');
  const configPath = pathImpl.join(configDir, 'config.json');

  // Precedência unificada: DB_PATH explícito (resolvido contra cwd se relativo) > dataDir/deepevil.sqlite
  const explicitEnvDbPath = resolveExplicitDbPath(env?.DB_PATH, pathImpl, cwd);
  const dbPath = explicitEnvDbPath || pathImpl.join(dataDir, 'deepevil.sqlite');

  const ollamaBlobsDirs = [];
  const pushOllamaDir = (candidate) => {
    if (candidate && !ollamaBlobsDirs.includes(candidate)) {
      ollamaBlobsDirs.push(candidate);
    }
  };
  const explicitOllamaRoot = trimEnvPath(env?.OLLAMA_MODELS);
  if (explicitOllamaRoot) {
    pushOllamaDir(pathImpl.join(explicitOllamaRoot, 'blobs'));
  }
  pushOllamaDir(pathImpl.join(homeDir, '.ollama', 'models', 'blobs'));
  if (platform === 'linux') {
    pushOllamaDir('/var/lib/ollama/blobs');
    pushOllamaDir('/usr/share/ollama/.ollama/models/blobs');
  }
  const ollamaBlobsDir = ollamaBlobsDirs[0];

  return {
    platform,
    homeDir,
    configDir,
    dataDir,
    cacheDir,
    modelsDir,
    binDir,
    logsDir,
    configPath,
    dbPath,
    ollamaBlobsDir,
    ollamaBlobsDirs
  };
}

/**
 * Garante diretório privado (0700) sem seguir symlinks.
 * Só executa chmod 0700 se o diretório pertencer ao UID atual.
 */
function ensurePrivateDir(dirPath) {
  if (!dirPath || typeof dirPath !== 'string') {
    throw createPathError('ERR_INVALID_PATH', 'Caminho de diretório inválido.');
  }
  const resolved = path.resolve(dirPath);
  const existing = lstatOrNull(resolved);
  if (existing) {
    if (existing.isSymbolicLink()) {
      throw createPathError('ERR_PATH_SYMLINK_REJECTED', `Diretório privado não pode ser symlink: ${resolved}`);
    }
    if (!existing.isDirectory()) {
      throw createPathError('ERR_NOT_A_DIRECTORY', `Caminho existe e não é diretório: ${resolved}`);
    }
  } else {
    fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
  }

  if (process.platform !== 'win32') {
    try {
      const st = fs.lstatSync(resolved);
      if (st.isDirectory() && !st.isSymbolicLink() && isOwnedByCurrentUser(st)) {
        if ((st.mode & 0o777) !== 0o700) {
          fs.chmodSync(resolved, 0o700);
        }
      }
    } catch (_) {
      // Best-effort em filesystems sem suporte POSIX chmod
    }
  }

  return resolved;
}

function fsyncDirBestEffort(dirPath) {
  if (process.platform === 'win32') return;
  let fd = null;
  try {
    fd = fs.openSync(dirPath, fs.constants.O_RDONLY);
    fs.fsyncSync(fd);
  } catch (_) {
    // Alguns filesystems não suportam fsync em diretório
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch (_) {}
    }
  }
}

/**
 * Escreve config.json atomicamente SEM janela de corrida 0644 (AD-7 / DB-01):
 * 1) Garante diretório pai 0700;
 * 2) Cria temporário com O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW e modo 0600 no open();
 * 3) Grava conteúdo + fsyncSync + closeSync;
 * 4) Revalida ausência de symlink no alvo e promove via renameSync + fsync no diretório.
 */
function writeConfigAtomic(configPath, obj) {
  if (!configPath || typeof configPath !== 'string') {
    throw createPathError('ERR_INVALID_PATH', 'Caminho de config.json inválido.');
  }
  const resolvedTarget = path.resolve(configPath);
  const parentDir = path.dirname(resolvedTarget);
  ensurePrivateDir(parentDir);

  const existingTarget = lstatOrNull(resolvedTarget);
  if (existingTarget && existingTarget.isSymbolicLink()) {
    throw createPathError('ERR_PATH_SYMLINK_REJECTED', `Arquivo de configuração não pode ser symlink: ${resolvedTarget}`);
  }

  const rand = crypto.randomBytes(12).toString('hex');
  const tmpPath = path.join(parentDir, `.config-${process.pid}-${rand}.json.tmp`);
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW;
  const payload = `${JSON.stringify(obj, null, 2)}\n`;

  let fd = null;
  let renamed = false;
  try {
    fd = fs.openSync(tmpPath, flags, 0o600);
    fs.writeFileSync(fd, payload, 'utf-8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;

    const targetRecheck = lstatOrNull(resolvedTarget);
    if (targetRecheck && targetRecheck.isSymbolicLink()) {
      throw createPathError('ERR_PATH_SYMLINK_REJECTED', `Arquivo de configuração virou symlink: ${resolvedTarget}`);
    }

    fs.renameSync(tmpPath, resolvedTarget);
    renamed = true;

    if (process.platform !== 'win32') {
      try {
        const finalStat = fs.lstatSync(resolvedTarget);
        if (finalStat.isFile() && !finalStat.isSymbolicLink() && isOwnedByCurrentUser(finalStat)) {
          if ((finalStat.mode & 0o777) !== 0o600) {
            fs.chmodSync(resolvedTarget, 0o600);
          }
        }
      } catch (_) {}
    }

    fsyncDirBestEffort(parentDir);
    return resolvedTarget;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch (_) {}
    }
    if (!renamed) {
      try {
        if (lstatOrNull(tmpPath)) {
          fs.unlinkSync(tmpPath);
        }
      } catch (_) {}
    }
  }
}

/**
 * Lê e normaliza config.json mesclando com os padrões canônicos v2 (ARCHITECTURE-SPINE.md §3).
 * Nunca grava na árvore de instalação nem falha em arquivo ausente.
 */
function readConfig(env = process.env, options = {}) {
  const defaults = cloneDefaultConfig();
  defaults.ui.language = detectEnvUiLang(env);
  const paths = resolveAppPaths(env, options);
  const targetPath = options.configPath ? path.resolve(options.configPath) : paths.configPath;

  const st = lstatOrNull(targetPath);
  if (!st) {
    return defaults;
  }
  if (st.isSymbolicLink()) {
    throw createPathError('ERR_PATH_SYMLINK_REJECTED', `Arquivo de configuração não pode ser symlink: ${targetPath}`);
  }
  if (!st.isFile()) {
    return defaults;
  }

  try {
    const raw = fs.readFileSync(targetPath, 'utf-8');
    const parsed = JSON.parse(raw);
    if (isPlainObject(parsed)) {
      safeDeepMerge(defaults, parsed);
    }
  } catch (_) {
    // Fallback seguro para defaults canônicos se o arquivo estiver corrompido
  }

  return defaults;
}

/**
 * Resolve o caminho definitivo do banco SQLite suportando árvore de instalação read-only:
 * Precedência unificada com `resolveAppPaths`:
 *   options.customDbPath / options.dbPath > env.DB_PATH explícito > DEEPEVIL_DATA_DIR > XDG_DATA_HOME/deepevil/deepevil.sqlite
 * Quando usa o caminho padrão XDG, cria o diretório 0700 e adota de forma não-destrutiva
 * um banco legado `data/perplexity.sqlite` na primeira execução, sem jamais gravar em `__dirname/..`.
 */
function resolveDatabasePath(env = process.env, options = {}) {
  const platform = String(options.platform || process.platform);
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const cwd = trimEnvPath(options.cwd) || process.cwd();

  const explicitCustom = resolveExplicitDbPath(
    options.customDbPath || options.dbPath,
    pathImpl,
    cwd
  );

  if (explicitCustom) {
    return {
      dbPath: explicitCustom,
      adopted: false,
      adoptionResult: null
    };
  }

  const paths = resolveAppPaths(env, options);

  if (trimEnvPath(env?.DB_PATH)) {
    return {
      dbPath: paths.dbPath,
      adopted: false,
      adoptionResult: null
    };
  }

  ensurePrivateDir(paths.dataDir);
  const targetPath = paths.dbPath;

  let adoptionResult = null;
  if (options.adoptLegacy !== false) {
    const legacyRepoDbPath =
      trimEnvPath(options.legacyDbPath) ||
      path.join(PROJECT_ROOT, 'data', 'perplexity.sqlite');

    if (legacyRepoDbPath) {
      const legacyStat = lstatOrNull(legacyRepoDbPath);
      if (legacyStat) {
        adoptionResult = adoptLegacyDatabase(legacyRepoDbPath, targetPath);
      }
    }
  }

  return {
    dbPath: targetPath,
    adopted: Boolean(adoptionResult?.adopted),
    adoptionResult
  };
}

module.exports = {
  DEFAULT_CONFIG,
  PROJECT_ROOT,
  loadDotenvSafely,
  resolveAppPaths,
  ensurePrivateDir,
  writeConfigAtomic,
  readConfig,
  resolveDatabasePath
};
