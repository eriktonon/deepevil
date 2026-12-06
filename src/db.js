'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const MAX_FTS5_RAW_CHARS = 256;
const MAX_FTS5_TOKENS = 16;
const FTS5_RESERVED_OPERATORS = new Set(['AND', 'OR', 'NOT', 'NEAR']);
const DEFAULT_MEMORY_SEARCH_LIMIT = 10;
const MAX_MEMORY_SEARCH_LIMIT = 50;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;

function createDbError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function toSafeNumber(val) {
  if (typeof val === 'bigint') {
    return Number(val);
  }
  return Number(val ?? 0);
}

/**
 * Converte rows com protótipo nulo ([Object: null prototype] do node:sqlite)
 * em objetos JavaScript planos, convertendo eventuais BigInts em Number.
 */
function toPlainRow(row) {
  if (!row || typeof row !== 'object') {
    return null;
  }
  const plain = {};
  for (const key of Object.keys(row)) {
    const value = row[key];
    plain[key] = typeof value === 'bigint' ? Number(value) : value;
  }
  return plain;
}

function toPlainRows(rows) {
  if (!Array.isArray(rows)) {
    return [];
  }
  return rows.map((row) => toPlainRow(row));
}

/**
 * Normaliza parâmetros nomeados para o formato '@chave' compatível com
 * Node.js >= 22.5 LTS e Node 26.x, coagindo undefined -> null.
 */
function bindNamedParams(params) {
  const bound = {};
  for (const [key, value] of Object.entries(params)) {
    const paramName =
      key.startsWith('@') || key.startsWith(':') || key.startsWith('$') ? key : `@${key}`;
    bound[paramName] = value === undefined ? null : value;
  }
  return bound;
}

function isOwnedByCurrentUser(stat) {
  if (process.platform === 'win32') return true;
  if (typeof process.getuid !== 'function') return true;
  return stat.uid === process.getuid();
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

/**
 * Garante diretório pai com permissão 0700 (DB-01), aplicando chmod somente se
 * o diretório pertencer ao UID atual (evita falhar em /tmp).
 */
function ensureSecureDir(dirPath) {
  const existing = lstatOrNull(dirPath);
  if (existing && existing.isSymbolicLink()) {
    throw createDbError('ERR_DB_SYMLINK_REJECTED', `Diretório de banco não pode ser symlink: ${dirPath}`);
  }
  if (!existing) {
    fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  }
  if (process.platform === 'win32') return;
  try {
    const st = fs.lstatSync(dirPath);
    if (st.isDirectory() && !st.isSymbolicLink() && isOwnedByCurrentUser(st)) {
      if ((st.mode & 0o777) !== 0o700) {
        fs.chmodSync(dirPath, 0o700);
      }
    }
  } catch (_) {
    // Best-effort caso FS não suporte chmod POSIX
  }
}

function enforceFileMode0600(filePath) {
  if (process.platform === 'win32' || !filePath || filePath === ':memory:') return;
  try {
    const st = lstatOrNull(filePath);
    if (!st || !st.isFile() || st.isSymbolicLink() || !isOwnedByCurrentUser(st)) {
      return;
    }
    if ((st.mode & 0o777) !== 0o600) {
      fs.chmodSync(filePath, 0o600);
    }
  } catch (_) {
    // Best-effort (ex.: sidecars -wal/-shm transitórios)
  }
}

function enforceDatabasePermissions(dbPath) {
  if (!dbPath || dbPath === ':memory:' || process.platform === 'win32') return;
  enforceFileMode0600(dbPath);
  enforceFileMode0600(`${dbPath}-wal`);
  enforceFileMode0600(`${dbPath}-shm`);
}

function ensureNoSymlinkAtPath(filePath) {
  const st = lstatOrNull(filePath);
  if (st && st.isSymbolicLink()) {
    throw createDbError('ERR_DB_SYMLINK_REJECTED', `Caminho de banco SQLite não pode ser symlink: ${filePath}`);
  }
  return st;
}

function precreateSecureDbFile(dbPath) {
  if (!dbPath || dbPath === ':memory:' || process.platform === 'win32') return;
  const flags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | O_NOFOLLOW;
  try {
    const fd = fs.openSync(dbPath, flags, 0o600);
    fs.closeSync(fd);
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      ensureNoSymlinkAtPath(dbPath);
      return;
    }
    throw err;
  }
}

function fsyncFileNoFollow(filePath) {
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function fsyncDirBestEffort(dirPath) {
  if (process.platform === 'win32') return;
  let fd = null;
  try {
    fd = fs.openSync(dirPath, fs.constants.O_RDONLY);
    fs.fsyncSync(fd);
  } catch (_) {
    // Alguns filesystems/SOs não suportam fsync em diretório
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch (_) {}
    }
  }
}

function copyFileNoFollow0600(srcPath, dstPath) {
  const st = lstatOrNull(srcPath);
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    throw createDbError('ERR_DB_INVALID_LEGACY', `Arquivo de origem inválido ou symlink: ${srcPath}`);
  }
  const srcFd = fs.openSync(srcPath, fs.constants.O_RDONLY | O_NOFOLLOW);
  let dstFd = null;
  try {
    dstFd = fs.openSync(
      dstPath,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | O_NOFOLLOW,
      0o600
    );
    const buf = Buffer.allocUnsafe(65536);
    while (true) {
      const bytesRead = fs.readSync(srcFd, buf, 0, buf.length, null);
      if (bytesRead <= 0) break;
      let offset = 0;
      while (offset < bytesRead) {
        offset += fs.writeSync(dstFd, buf, offset, bytesRead - offset);
      }
    }
    fs.fsyncSync(dstFd);
  } finally {
    if (dstFd !== null) {
      try {
        fs.closeSync(dstFd);
      } catch (_) {}
    }
    try {
      fs.closeSync(srcFd);
    } catch (_) {}
  }
  enforceFileMode0600(dstPath);
}

/**
 * Sanitização estrita de consulta FTS5 (DB-02):
 * - Trunca entrada bruta em <= 256 caracteres
 * - Remove operadores FTS5 (NEAR, NEAR/N, NOT, OR, AND, *, ", :, ^, -)
 * - Extrai até 16 tokens alfanuméricos/Unicode únicos e os envolve em aspas ("tok1" "tok2")
 * - Retorna "" se nenhum token seguro restar (jamais gera SQLITE_ERROR: fts5 syntax error)
 */
function buildSafeFts5Query(raw) {
  if (raw === null || raw === undefined) {
    return '';
  }

  const truncated = String(raw)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .slice(0, MAX_FTS5_RAW_CHARS)
    .replace(/\bNEAR\s*\/\s*\d+\b/gi, ' ');

  const matches = truncated.match(/[\p{L}\p{N}]+/gu);
  if (!matches || matches.length === 0) {
    return '';
  }

  const seen = new Set();
  const quotedTokens = [];
  for (const token of matches) {
    if (quotedTokens.length >= MAX_FTS5_TOKENS) break;
    if (FTS5_RESERVED_OPERATORS.has(token.toUpperCase())) continue;
    const norm = token.toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    quotedTokens.push(`"${token}"`);
  }

  return quotedTokens.join(' ');
}

function buildSourcesIndexText(sources) {
  if (!Array.isArray(sources) || sources.length === 0) {
    return '';
  }
  return sources
    .map((src) =>
      [src.title, src.domain, src.site_name || src.siteName, src.excerpt]
        .filter((part) => typeof part === 'string' && part.trim().length > 0)
        .join(' ')
    )
    .join('\n')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeAnswerIndexText(markdown) {
  return String(markdown || '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Adoção não-destrutiva de banco legado (ex.: data/perplexity.sqlite -> XDG deepevil.sqlite):
 * - Valida lstatSync (!isSymbolicLink() && isFile()) na origem e rejeita symlink no destino
 * - Idempotente: não sobrescreve targetDbPath existente e ignora legacyDbPath ausente
 * - Consolida frames pendentes de -wal via VACUUM INTO (somente leitura na origem, com
 *   fallback via staging 0700 caso o diretório legado seja somente leitura sem -shm)
 * - Aplica chmod 0600 + fsync + promoção atômica para targetDbPath sem jamais mutar o legado
 */
function adoptLegacyDatabase(legacyDbPath, targetDbPath) {
  if (
    !legacyDbPath ||
    !targetDbPath ||
    legacyDbPath === ':memory:' ||
    targetDbPath === ':memory:'
  ) {
    return {
      adopted: false,
      reason: 'invalid_path',
      legacyPath: legacyDbPath || null,
      targetPath: targetDbPath || null
    };
  }

  const resolvedLegacy = path.resolve(String(legacyDbPath));
  const resolvedTarget = path.resolve(String(targetDbPath));

  if (resolvedLegacy === resolvedTarget) {
    return {
      adopted: false,
      reason: 'same_path',
      legacyPath: resolvedLegacy,
      targetPath: resolvedTarget
    };
  }

  const targetStat = lstatOrNull(resolvedTarget);
  if (targetStat) {
    if (targetStat.isSymbolicLink()) {
      throw createDbError(
        'ERR_DB_SYMLINK_REJECTED',
        `Destino de adoção SQLite não pode ser symlink: ${resolvedTarget}`
      );
    }
    return {
      adopted: false,
      reason: 'target_exists',
      legacyPath: resolvedLegacy,
      targetPath: resolvedTarget
    };
  }

  const legacyStat = lstatOrNull(resolvedLegacy);
  if (!legacyStat) {
    return {
      adopted: false,
      reason: 'legacy_missing',
      legacyPath: resolvedLegacy,
      targetPath: resolvedTarget
    };
  }
  if (legacyStat.isSymbolicLink()) {
    throw createDbError(
      'ERR_DB_SYMLINK_REJECTED',
      `Banco legado SQLite não pode ser symlink: ${resolvedLegacy}`
    );
  }
  if (!legacyStat.isFile()) {
    throw createDbError(
      'ERR_DB_INVALID_LEGACY',
      `Banco legado SQLite deve ser um arquivo regular: ${resolvedLegacy}`
    );
  }

  const targetDir = path.dirname(resolvedTarget);
  ensureSecureDir(targetDir);

  const rand = crypto.randomBytes(12).toString('hex');
  const tempTargetPath = path.join(targetDir, `.adopt-${process.pid}-${rand}.sqlite.tmp`);
  let usedStagedFallback = false;

  const safeUnlink = (p) => {
    try {
      if (lstatOrNull(p)) {
        fs.unlinkSync(p);
      }
    } catch (_) {}
  };

  try {
    // Estratégia A: leitura direta readOnly + VACUUM INTO (preserva frames -wal sem alterar o legado)
    let directSucceeded = false;
    let directError = null;
    let srcDb = null;
    try {
      srcDb = new DatabaseSync(resolvedLegacy, { readOnly: true });
      srcDb.prepare('VACUUM INTO ?').run(tempTargetPath);
      directSucceeded = true;
    } catch (err) {
      directError = err;
      safeUnlink(tempTargetPath);
    } finally {
      if (srcDb) {
        try {
          srcDb.close();
        } catch (_) {}
      }
    }

    // Estratégia B: fallback para diretórios legados read-only com -wal sem -shm
    if (!directSucceeded) {
      const stagingDir = path.join(targetDir, `.adopt-stage-${process.pid}-${rand}`);
      fs.mkdirSync(stagingDir, { mode: 0o700 });
      try {
        const stagedLegacy = path.join(stagingDir, 'legacy.sqlite');
        copyFileNoFollow0600(resolvedLegacy, stagedLegacy);
        for (const suffix of ['-wal', '-shm']) {
          const sidecarSrc = `${resolvedLegacy}${suffix}`;
          const sidecarStat = lstatOrNull(sidecarSrc);
          if (sidecarStat) {
            if (sidecarStat.isSymbolicLink()) {
              throw createDbError(
                'ERR_DB_SYMLINK_REJECTED',
                `Arquivo auxiliar SQLite legado não pode ser symlink: ${sidecarSrc}`
              );
            }
            if (sidecarStat.isFile()) {
              copyFileNoFollow0600(sidecarSrc, `${stagedLegacy}${suffix}`);
            }
          }
        }

        let stagedDb = null;
        try {
          stagedDb = new DatabaseSync(stagedLegacy);
          stagedDb.prepare('VACUUM INTO ?').run(tempTargetPath);
          usedStagedFallback = true;
        } finally {
          if (stagedDb) {
            try {
              stagedDb.close();
            } catch (_) {}
          }
        }
      } catch (fallbackErr) {
        safeUnlink(tempTargetPath);
        throw fallbackErr || directError;
      } finally {
        try {
          fs.rmSync(stagingDir, { recursive: true, force: true });
        } catch (_) {}
      }
    }

    const tempStat = lstatOrNull(tempTargetPath);
    if (!tempStat || tempStat.isSymbolicLink() || !tempStat.isFile()) {
      throw createDbError('ERR_DB_ADOPT_FAILED', 'Falha ao materializar cópia temporária via VACUUM INTO.');
    }

    enforceFileMode0600(tempTargetPath);
    fsyncFileNoFollow(tempTargetPath);

    const recheckTarget = lstatOrNull(resolvedTarget);
    if (recheckTarget) {
      if (recheckTarget.isSymbolicLink()) {
        throw createDbError(
          'ERR_DB_SYMLINK_REJECTED',
          `Destino de adoção SQLite virou symlink durante a cópia: ${resolvedTarget}`
        );
      }
      return {
        adopted: false,
        reason: 'target_exists',
        legacyPath: resolvedLegacy,
        targetPath: resolvedTarget
      };
    }

    // Promoção atômica sem sobrescrever alvo concorrente nem seguir symlinks
    try {
      fs.linkSync(tempTargetPath, resolvedTarget);
      safeUnlink(tempTargetPath);
    } catch (linkErr) {
      if (linkErr && linkErr.code === 'EEXIST') {
        const raceStat = lstatOrNull(resolvedTarget);
        if (raceStat && raceStat.isSymbolicLink()) {
          throw createDbError(
            'ERR_DB_SYMLINK_REJECTED',
            `Destino de adoção SQLite é symlink: ${resolvedTarget}`
          );
        }
        return {
          adopted: false,
          reason: 'target_exists',
          legacyPath: resolvedLegacy,
          targetPath: resolvedTarget
        };
      }
      // Fallback para filesystems sem suporte a hardlink (EXDEV/EPERM/ENOTSUP/ENOSYS)
      const beforeRename = lstatOrNull(resolvedTarget);
      if (beforeRename) {
        if (beforeRename.isSymbolicLink()) {
          throw createDbError(
            'ERR_DB_SYMLINK_REJECTED',
            `Destino de adoção SQLite é symlink: ${resolvedTarget}`
          );
        }
        return {
          adopted: false,
          reason: 'target_exists',
          legacyPath: resolvedLegacy,
          targetPath: resolvedTarget
        };
      }
      fs.renameSync(tempTargetPath, resolvedTarget);
    }

    enforceFileMode0600(resolvedTarget);
    fsyncDirBestEffort(targetDir);

    return {
      adopted: true,
      reason: 'adopted',
      method: usedStagedFallback ? 'staged_vacuum_into' : 'vacuum_into',
      legacyPath: resolvedLegacy,
      targetPath: resolvedTarget
    };
  } finally {
    safeUnlink(tempTargetPath);
  }
}

function resolveDatabaseOptions(customDbPathOrOptions) {
  const projectRoot = path.join(__dirname, '..');
  let explicitPath = null;
  let legacyDbPath = null;

  if (typeof customDbPathOrOptions === 'string') {
    explicitPath = customDbPathOrOptions.trim() || null;
  } else if (customDbPathOrOptions && typeof customDbPathOrOptions === 'object') {
    if (typeof customDbPathOrOptions.dbPath === 'string' && customDbPathOrOptions.dbPath.trim()) {
      explicitPath = customDbPathOrOptions.dbPath.trim();
    } else if (typeof customDbPathOrOptions.path === 'string' && customDbPathOrOptions.path.trim()) {
      explicitPath = customDbPathOrOptions.path.trim();
    }
    if (typeof customDbPathOrOptions.legacyDbPath === 'string' && customDbPathOrOptions.legacyDbPath.trim()) {
      legacyDbPath = customDbPathOrOptions.legacyDbPath.trim();
    }
  }

  const rawDbPath = explicitPath || process.env.DB_PATH || path.join(projectRoot, 'data', 'perplexity.sqlite');
  const dbPath =
    rawDbPath !== ':memory:' && !explicitPath && !path.isAbsolute(rawDbPath)
      ? path.resolve(projectRoot, rawDbPath)
      : rawDbPath;

  return { dbPath, legacyDbPath };
}

/**
 * Inicializa e retorna a camada de persistência SQLite nativa via node:sqlite (DatabaseSync),
 * com WAL, transações explícitas (BEGIN IMMEDIATE / COMMIT / ROLLBACK), permissões 0700/0600
 * e memória local FTS5 sincronizada (BM25 offline).
 */
function createDatabase(customDbPathOrOptions) {
  const { dbPath, legacyDbPath } = resolveDatabaseOptions(customDbPathOrOptions);

  if (dbPath !== ':memory:') {
    const resolvedDbPath = path.resolve(dbPath);
    const dir = path.dirname(resolvedDbPath);
    ensureSecureDir(dir);

    if (legacyDbPath) {
      adoptLegacyDatabase(legacyDbPath, resolvedDbPath);
    }

    const existingStat = ensureNoSymlinkAtPath(resolvedDbPath);
    if (!existingStat) {
      precreateSecureDbFile(resolvedDbPath);
    }
  }

  const db = new DatabaseSync(dbPath);
  let isOpen = true;
  let txDepth = 0;

  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA synchronous = NORMAL;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS conversations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS turns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id INTEGER NOT NULL,
      question TEXT NOT NULL,
      search_query TEXT NOT NULL DEFAULT '',
      answer_markdown TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      provider TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      attempted_urls_count INTEGER NOT NULL DEFAULT 0,
      extracted_sources_count INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      error_message TEXT DEFAULT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS sources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      turn_id INTEGER NOT NULL,
      citation_index INTEGER NOT NULL,
      url TEXT NOT NULL,
      title TEXT NOT NULL,
      domain TEXT NOT NULL,
      site_name TEXT NOT NULL DEFAULT '',
      excerpt TEXT NOT NULL,
      word_count INTEGER NOT NULL DEFAULT 0,
      char_count INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (turn_id) REFERENCES turns(id) ON DELETE CASCADE,
      UNIQUE(turn_id, citation_index)
    );

    CREATE TABLE IF NOT EXISTS turn_translations (
      turn_id INTEGER NOT NULL,
      target_lang TEXT NOT NULL,
      model TEXT NOT NULL DEFAULT '',
      translated_markdown TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (turn_id, target_lang),
      FOREIGN KEY (turn_id) REFERENCES turns(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_turns_conversation_id ON turns(conversation_id);
    CREATE INDEX IF NOT EXISTS idx_sources_turn_id ON sources(turn_id);

    CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
      turn_id UNINDEXED,
      conversation_id UNINDEXED,
      title,
      question,
      answer_text,
      sources_text,
      tokenize = 'unicode61 remove_diacritics 2'
    );
  `);

  // Migração idempotente para focus_mode, search_scope e search_lang em bancos legados
  const existingTurnCols = new Set(
    toPlainRows(db.prepare('PRAGMA table_info(turns)').all()).map((col) => col.name)
  );
  if (!existingTurnCols.has('focus_mode')) {
    db.exec(`ALTER TABLE turns ADD COLUMN focus_mode TEXT NOT NULL DEFAULT 'web';`);
  }
  if (!existingTurnCols.has('search_scope')) {
    db.exec(`ALTER TABLE turns ADD COLUMN search_scope TEXT NOT NULL DEFAULT 'global';`);
  }
  if (!existingTurnCols.has('search_lang')) {
    db.exec(`ALTER TABLE turns ADD COLUMN search_lang TEXT NOT NULL DEFAULT 'pt-BR';`);
  }

  /**
   * Helper transacional explícito (AD-6):
   * - Transação raiz usa BEGIN IMMEDIATE / COMMIT / ROLLBACK
   * - Chamadas aninhadas usam SAVEPOINT / RELEASE / ROLLBACK TO SAVEPOINT
   */
  function runTransaction(fn) {
    if (typeof fn !== 'function') {
      throw new TypeError('runTransaction requer uma função.');
    }
    const isOuter = txDepth === 0;
    const savepointName = isOuter ? null : `sp_deepevil_${txDepth}`;

    if (isOuter) {
      db.exec('BEGIN IMMEDIATE');
    } else {
      db.exec(`SAVEPOINT ${savepointName}`);
    }
    txDepth += 1;

    try {
      const result = fn();
      txDepth -= 1;
      if (isOuter) {
        db.exec('COMMIT');
      } else {
        db.exec(`RELEASE SAVEPOINT ${savepointName}`);
      }
      return result;
    } catch (err) {
      txDepth -= 1;
      try {
        if (isOuter) {
          db.exec('ROLLBACK');
        } else {
          db.exec(`ROLLBACK TO SAVEPOINT ${savepointName}`);
          db.exec(`RELEASE SAVEPOINT ${savepointName}`);
        }
      } catch (_) {
        // Ignora erro secundário caso o SQLite já tenha revertido a transação
      }
      throw err;
    }
  }

  const stmts = {
    resetTurnForRewrite: db.prepare(`
      UPDATE turns
      SET status = 'streaming',
          answer_markdown = '',
          provider = @provider,
          model = @model,
          error_message = NULL
      WHERE id = @id
    `),
    clearTurnTranslations: db.prepare(`
      DELETE FROM turn_translations WHERE turn_id = ?
    `),
    getTurnTranslation: db.prepare(`
      SELECT turn_id, target_lang, model, translated_markdown, created_at
      FROM turn_translations
      WHERE turn_id = ? AND target_lang = ?
    `),
    upsertTurnTranslation: db.prepare(`
      INSERT INTO turn_translations (turn_id, target_lang, model, translated_markdown, created_at)
      VALUES (@turnId, @targetLang, @model, @translatedMarkdown, datetime('now'))
      ON CONFLICT(turn_id, target_lang) DO UPDATE SET
        model = excluded.model,
        translated_markdown = excluded.translated_markdown,
        created_at = datetime('now')
    `),
    insertConversation: db.prepare(`
      INSERT INTO conversations (title, created_at, updated_at)
      VALUES (@title, datetime('now'), datetime('now'))
    `),
    touchConversation: db.prepare(`
      UPDATE conversations
      SET updated_at = datetime('now')
      WHERE id = @id
    `),
    getConversation: db.prepare(`
      SELECT id, title, created_at, updated_at
      FROM conversations
      WHERE id = ?
    `),
    listConversations: db.prepare(`
      SELECT
        c.id,
        c.title,
        c.created_at,
        c.updated_at,
        COUNT(t.id) AS turn_count
      FROM conversations c
      LEFT JOIN turns t ON t.conversation_id = c.id
      GROUP BY c.id
      ORDER BY c.updated_at DESC, c.id DESC
    `),
    listTurnIdsByConversation: db.prepare(`
      SELECT id FROM turns WHERE conversation_id = ?
    `),
    deleteConversation: db.prepare(`
      DELETE FROM conversations WHERE id = ?
    `),
    insertTurn: db.prepare(`
      INSERT INTO turns (
        conversation_id, question, search_query, status, provider, model, focus_mode, search_scope, search_lang
      ) VALUES (
        @conversationId, @question, @searchQuery, 'pending', @provider, @model, @focusMode, @searchScope, @searchLang
      )
    `),
    getTurn: db.prepare(`
      SELECT * FROM turns WHERE id = ?
    `),
    getTurnWithConversationTitle: db.prepare(`
      SELECT
        t.id,
        t.conversation_id,
        t.question,
        t.answer_markdown,
        t.status,
        COALESCE(c.title, t.question) AS conversation_title
      FROM turns t
      LEFT JOIN conversations c ON c.id = t.conversation_id
      WHERE t.id = ?
    `),
    listTurnsByConversation: db.prepare(`
      SELECT * FROM turns
      WHERE conversation_id = ?
      ORDER BY id ASC
    `),
    updateTurnStatus: db.prepare(`
      UPDATE turns
      SET status = @status,
          search_query = COALESCE(@searchQuery, search_query),
          attempted_urls_count = COALESCE(@attemptedUrlsCount, attempted_urls_count),
          extracted_sources_count = COALESCE(@extractedSourcesCount, extracted_sources_count)
      WHERE id = @id
    `),
    updateTurnPartialAnswer: db.prepare(`
      UPDATE turns
      SET answer_markdown = @answerMarkdown,
          status = 'streaming'
      WHERE id = @id
    `),
    completeTurn: db.prepare(`
      UPDATE turns
      SET answer_markdown = @answerMarkdown,
          status = 'completed',
          provider = @provider,
          model = @model,
          attempted_urls_count = @attemptedUrlsCount,
          extracted_sources_count = @extractedSourcesCount,
          duration_ms = @durationMs,
          error_message = NULL
      WHERE id = @id
    `),
    failTurn: db.prepare(`
      UPDATE turns
      SET status = 'error',
          error_message = @errorMessage,
          duration_ms = @durationMs
      WHERE id = @id
    `),
    clearTurnSources: db.prepare(`
      DELETE FROM sources WHERE turn_id = ?
    `),
    insertSource: db.prepare(`
      INSERT INTO sources (
        turn_id, citation_index, url, title, domain, site_name, excerpt, word_count, char_count
      ) VALUES (
        @turnId, @citationIndex, @url, @title, @domain, @siteName, @excerpt, @wordCount, @charCount
      )
    `),
    listSourcesByTurn: db.prepare(`
      SELECT * FROM sources
      WHERE turn_id = ?
      ORDER BY citation_index ASC
    `),
    deleteMemoryFtsByTurnId: db.prepare(`
      DELETE FROM memory_fts WHERE rowid = ?
    `),
    insertMemoryFts: db.prepare(`
      INSERT INTO memory_fts (
        rowid, turn_id, conversation_id, title, question, answer_text, sources_text
      ) VALUES (
        @turnId, @turnId, @conversationId, @title, @question, @answerText, @sourcesText
      )
    `),
    listCompletedTurnsMissingFromFts: db.prepare(`
      SELECT t.id
      FROM turns t
      WHERE t.status = 'completed'
        AND NOT EXISTS (
          SELECT 1 FROM memory_fts WHERE memory_fts.rowid = t.id
        )
      ORDER BY t.id ASC
    `),
    pruneOrphanMemoryFts: db.prepare(`
      DELETE FROM memory_fts
      WHERE rowid NOT IN (SELECT id FROM turns WHERE status = 'completed')
    `),
    searchMemoryFts: db.prepare(`
      SELECT
        memory_fts.turn_id,
        memory_fts.conversation_id,
        COALESCE(c.title, memory_fts.title) AS title,
        t.question,
        t.answer_markdown,
        t.created_at,
        bm25(memory_fts, 0.0, 0.0, 2.0, 3.0, 1.5, 1.0) AS bm25_score,
        snippet(memory_fts, -1, '', '', '...', 28) AS snippet
      FROM memory_fts
      INNER JOIN turns t ON t.id = memory_fts.rowid
      LEFT JOIN conversations c ON c.id = t.conversation_id
      WHERE memory_fts MATCH @ftsQuery
        AND t.status = 'completed'
      ORDER BY bm25_score ASC, t.created_at DESC, t.id DESC
      LIMIT @limit
    `)
  };

  const normalizeSourceRow = (rawSource) => {
    const s = toPlainRow(rawSource) || {};
    return {
      ...s,
      citationIndex: s.citation_index ?? s.citationIndex,
      wordCount: s.word_count ?? s.wordCount ?? 0,
      charCount: s.char_count ?? s.charCount ?? 0,
      siteName: s.site_name ?? s.siteName ?? s.domain
    };
  };

  /**
   * Busca em lote (1 consulta SQL com IN) todas as fontes de uma lista de turnos,
   * eliminando o gargalo N+1 em getConversationWithTurns, getPriorCompletedTurns e searchLocalMemory.
   */
  const groupSourcesByTurnIds = (turnIds) => {
    const grouped = new Map();
    if (!Array.isArray(turnIds) || turnIds.length === 0) return grouped;

    const CHUNK_SIZE = 500;
    for (let offset = 0; offset < turnIds.length; offset += CHUNK_SIZE) {
      const slice = turnIds.slice(offset, offset + CHUNK_SIZE).map((id) => Number(id));
      const placeholders = slice.map(() => '?').join(', ');
      const rows = toPlainRows(
        db
          .prepare(
            `SELECT * FROM sources WHERE turn_id IN (${placeholders}) ORDER BY turn_id ASC, citation_index ASC`
          )
          .all(...slice)
      );

      for (const row of rows) {
        let bucket = grouped.get(row.turn_id);
        if (!bucket) {
          bucket = [];
          grouped.set(row.turn_id, bucket);
        }
        bucket.push(normalizeSourceRow(row));
      }
    }
    return grouped;
  };

  /**
   * Sincroniza um turno individual com o índice virtual FTS5 (DEVE rodar dentro de runTransaction).
   */
  const syncTurnToMemoryFts = (turnId) => {
    const id = Number(turnId);
    stmts.deleteMemoryFtsByTurnId.run(id);
    const turnRow = toPlainRow(stmts.getTurnWithConversationTitle.get(id));
    if (!turnRow || turnRow.status !== 'completed') {
      return false;
    }
    const sources = toPlainRows(stmts.listSourcesByTurn.all(id));
    stmts.insertMemoryFts.run(
      bindNamedParams({
        turnId: id,
        conversationId: Number(turnRow.conversation_id),
        title: String(turnRow.conversation_title || '').trim(),
        question: String(turnRow.question || '').trim(),
        answerText: normalizeAnswerIndexText(turnRow.answer_markdown),
        sourcesText: buildSourcesIndexText(sources)
      })
    );
    return true;
  };

  // Backfill idempotente no startup: remove órfãos e indexa turnos concluídos ainda ausentes no FTS5
  const backfillMemoryFts = () => {
    runTransaction(() => {
      stmts.pruneOrphanMemoryFts.run();
      const missingTurns = toPlainRows(stmts.listCompletedTurnsMissingFromFts.all());
      for (const row of missingTurns) {
        syncTurnToMemoryFts(row.id);
      }
    });
  };

  backfillMemoryFts();

  // Hardening DB-01: aplica 0600 em dbPath, -wal e -shm (best-effort em Windows)
  let walSidecarsHardened = dbPath === ':memory:' || process.platform === 'win32';
  const ensureWalFilesMode0600 = () => {
    if (walSidecarsHardened) return;
    enforceDatabasePermissions(dbPath);
    try {
      const walStat = lstatOrNull(`${dbPath}-wal`);
      const shmStat = lstatOrNull(`${dbPath}-shm`);
      const walOk = Boolean(walStat && walStat.isFile() && (walStat.mode & 0o777) === 0o600);
      const shmOk = Boolean(shmStat && shmStat.isFile() && (shmStat.mode & 0o777) === 0o600);
      if (walOk && shmOk) {
        walSidecarsHardened = true;
      }
    } catch (_) {
      // Continua verificando até os arquivos WAL/SHM serem materializados
    }
  };

  ensureWalFilesMode0600();

  return {
    raw: db,
    engine: 'node:sqlite',
    fts5: true,
    dbPath,

    get isOpen() {
      return isOpen;
    },

    runTransaction,

    /**
     * Cria uma nova conversa cujo título é estritamente a primeira pergunta feita.
     */
    createConversation(firstQuestion) {
      const cleanTitle = String(firstQuestion || '').trim() || 'Nova pergunta';
      const info = stmts.insertConversation.run(bindNamedParams({ title: cleanTitle }));
      ensureWalFilesMode0600();
      return toPlainRow(stmts.getConversation.get(toSafeNumber(info.lastInsertRowid)));
    },

    getConversation(id) {
      return toPlainRow(stmts.getConversation.get(Number(id))) || null;
    },

    listConversations() {
      return toPlainRows(stmts.listConversations.all());
    },

    deleteConversation(id) {
      const convId = Number(id);
      const deleted = runTransaction(() => {
        const turnRows = toPlainRows(stmts.listTurnIdsByConversation.all(convId));
        for (const row of turnRows) {
          stmts.deleteMemoryFtsByTurnId.run(Number(row.id));
        }
        const info = stmts.deleteConversation.run(convId);
        return toSafeNumber(info.changes) > 0;
      });
      ensureWalFilesMode0600();
      return deleted;
    },

    createTurn({
      conversationId,
      question,
      searchQuery = '',
      provider = '',
      model = '',
      focusMode = 'web',
      searchScope = 'global',
      searchLang = 'pt-BR'
    }) {
      const convId = Number(conversationId);
      const rawScope = String(searchScope || 'global').trim().toLowerCase();
      const validScope = ['global', 'external', 'brazil'].includes(rawScope) ? rawScope : 'global';
      const rawLang = String(searchLang || 'pt-BR').trim();
      const validLang = ['pt-BR', 'en', 'es', 'de', 'ja', 'ko', 'zh', 'ru', 'fr'].includes(rawLang)
        ? rawLang
        : 'pt-BR';

      const created = runTransaction(() => {
        const info = stmts.insertTurn.run(
          bindNamedParams({
            conversationId: convId,
            question: String(question ?? '').trim(),
            searchQuery: String(searchQuery || question || '').trim(),
            provider: String(provider ?? ''),
            model: String(model ?? ''),
            focusMode: String(focusMode || 'web').trim().toLowerCase(),
            searchScope: validScope,
            searchLang: validLang
          })
        );
        stmts.touchConversation.run(bindNamedParams({ id: convId }));
        return toPlainRow(stmts.getTurn.get(toSafeNumber(info.lastInsertRowid)));
      });

      ensureWalFilesMode0600();
      return created;
    },

    resetTurnForRewrite(turnId, { provider = '', model = '' } = {}) {
      const id = Number(turnId);
      runTransaction(() => {
        stmts.resetTurnForRewrite.run(
          bindNamedParams({
            id,
            provider: String(provider || ''),
            model: String(model || '')
          })
        );
        stmts.clearTurnTranslations.run(id);
        stmts.deleteMemoryFtsByTurnId.run(id);
      });
      ensureWalFilesMode0600();
      return this.getTurn(id);
    },

    getTurn(turnId) {
      const turn = toPlainRow(stmts.getTurn.get(Number(turnId)));
      if (!turn) return null;
      turn.sources = toPlainRows(stmts.listSourcesByTurn.all(turn.id)).map(normalizeSourceRow);
      return turn;
    },

    getConversationWithTurns(conversationId) {
      const conv = toPlainRow(stmts.getConversation.get(Number(conversationId)));
      if (!conv) return null;
      const rawTurns = toPlainRows(stmts.listTurnsByConversation.all(conv.id));
      const sourcesByTurn = groupSourcesByTurnIds(rawTurns.map((t) => t.id));
      const turns = rawTurns.map((turn) => ({
        ...turn,
        sources: sourcesByTurn.get(turn.id) || []
      }));
      return {
        ...conv,
        turns
      };
    },

    /**
     * Retorna o histórico de turnos já concluídos para compor o contexto de follow-up.
     */
    getPriorCompletedTurns(conversationId, excludeTurnId = null) {
      const excludedId =
        excludeTurnId === null || excludeTurnId === undefined ? null : Number(excludeTurnId);
      const completedTurns = toPlainRows(stmts.listTurnsByConversation.all(Number(conversationId))).filter(
        (t) => t.status === 'completed' && t.answer_markdown && t.id !== excludedId
      );
      const sourcesByTurn = groupSourcesByTurnIds(completedTurns.map((t) => t.id));
      return completedTurns.map((t) => ({
        ...t,
        sources: sourcesByTurn.get(t.id) || []
      }));
    },

    saveTurnSources(turnId, sources) {
      const id = Number(turnId);
      const safeSources = Array.isArray(sources) ? sources : [];
      runTransaction(() => {
        stmts.clearTurnSources.run(id);
        for (const src of safeSources) {
          const excerpt = String(src.excerpt ?? '');
          stmts.insertSource.run(
            bindNamedParams({
              turnId: id,
              citationIndex: Number(src.citationIndex ?? 0),
              url: String(src.url ?? ''),
              title: String(src.title ?? ''),
              domain: String(src.domain ?? ''),
              siteName: String(src.siteName || src.domain || ''),
              excerpt,
              wordCount: Number(src.wordCount || 0),
              charCount: Number(src.charCount || excerpt.length)
            })
          );
        }
        const existingTurn = toPlainRow(stmts.getTurn.get(id));
        if (existingTurn && existingTurn.status === 'completed') {
          syncTurnToMemoryFts(id);
        }
      });
      ensureWalFilesMode0600();
    },

    updateTurnStatus(turnId, status, extra = {}) {
      stmts.updateTurnStatus.run(
        bindNamedParams({
          id: Number(turnId),
          status: String(status ?? 'pending'),
          searchQuery: extra.searchQuery ?? null,
          attemptedUrlsCount: extra.attemptedUrlsCount ?? null,
          extractedSourcesCount: extra.extractedSourcesCount ?? null
        })
      );
      ensureWalFilesMode0600();
    },

    updateTurnPartialAnswer(turnId, answerMarkdown) {
      stmts.updateTurnPartialAnswer.run(
        bindNamedParams({
          id: Number(turnId),
          answerMarkdown: String(answerMarkdown ?? '')
        })
      );
      ensureWalFilesMode0600();
    },

    completeTurn(
      turnId,
      {
        answerMarkdown = '',
        provider = '',
        model = '',
        attemptedUrlsCount = 0,
        extractedSourcesCount = 0,
        durationMs = 0
      } = {}
    ) {
      const id = Number(turnId);
      runTransaction(() => {
        const existing = toPlainRow(stmts.getTurn.get(id));
        stmts.completeTurn.run(
          bindNamedParams({
            id,
            answerMarkdown: String(answerMarkdown ?? ''),
            provider: String(provider ?? ''),
            model: String(model ?? ''),
            attemptedUrlsCount: Number(attemptedUrlsCount ?? 0),
            extractedSourcesCount: Number(extractedSourcesCount ?? 0),
            durationMs: Number(durationMs ?? 0)
          })
        );
        if (existing) {
          stmts.touchConversation.run(bindNamedParams({ id: existing.conversation_id }));
          syncTurnToMemoryFts(id);
        }
      });
      ensureWalFilesMode0600();
      return this.getTurn(id);
    },

    failTurn(turnId, errorMessage, durationMs = 0) {
      const id = Number(turnId);
      runTransaction(() => {
        stmts.failTurn.run(
          bindNamedParams({
            id,
            errorMessage: String(errorMessage || 'Erro desconhecido'),
            durationMs: Number(durationMs ?? 0)
          })
        );
        stmts.deleteMemoryFtsByTurnId.run(id);
      });
      ensureWalFilesMode0600();
      return this.getTurn(id);
    },

    getTurnTranslation(turnId, targetLang) {
      return (
        toPlainRow(stmts.getTurnTranslation.get(Number(turnId), String(targetLang || 'pt-BR').trim())) ||
        null
      );
    },

    saveTurnTranslation({ turnId, targetLang, model = '', translatedMarkdown = '' }) {
      stmts.upsertTurnTranslation.run(
        bindNamedParams({
          turnId: Number(turnId),
          targetLang: String(targetLang || 'pt-BR').trim(),
          model: String(model || ''),
          translatedMarkdown: String(translatedMarkdown || '')
        })
      );
      ensureWalFilesMode0600();
      return this.getTurnTranslation(turnId, targetLang);
    },

    /**
     * Busca local 100% offline sobre turnos concluídos e fontes via SQLite FTS5 + BM25.
     */
    searchLocalMemory(query, limit = DEFAULT_MEMORY_SEARCH_LIMIT) {
      const ftsQuery = buildSafeFts5Query(query);
      if (!ftsQuery) {
        return [];
      }

      const parsedLimit = Number.parseInt(String(limit ?? DEFAULT_MEMORY_SEARCH_LIMIT), 10);
      const safeLimit = Number.isFinite(parsedLimit)
        ? Math.max(1, Math.min(MAX_MEMORY_SEARCH_LIMIT, parsedLimit))
        : DEFAULT_MEMORY_SEARCH_LIMIT;

      const rows = toPlainRows(
        stmts.searchMemoryFts.all(
          bindNamedParams({
            ftsQuery,
            limit: safeLimit
          })
        )
      );

      if (rows.length === 0) {
        return [];
      }

      const turnIds = rows.map((row) => Number(row.turn_id));
      const sourcesByTurn = groupSourcesByTurnIds(turnIds);

      return rows.map((row) => {
        const turnId = Number(row.turn_id);
        const rawBm25 = Number(row.bm25_score);
        // No FTS5, bm25() retorna valores <= 0 (quanto menor/mais negativo, mais relevante);
        // invertemos o sinal para score positivo monotônico (maior = mais relevante).
        const score = Number.isFinite(rawBm25) ? Number(Math.max(0, -rawBm25).toFixed(6)) : 0;
        const snippet =
          String(row.snippet || '').trim() ||
          normalizeAnswerIndexText(row.answer_markdown || row.question).slice(0, 240);

        return {
          turnId,
          conversationId: Number(row.conversation_id),
          title: String(row.title || ''),
          question: String(row.question || ''),
          snippet,
          score,
          createdAt: String(row.created_at || ''),
          sources: sourcesByTurn.get(turnId) || []
        };
      });
    },

    rebuildMemoryFts() {
      runTransaction(() => {
        db.exec('DELETE FROM memory_fts;');
        const completed = toPlainRows(
          db.prepare("SELECT id FROM turns WHERE status = 'completed' ORDER BY id ASC").all()
        );
        for (const row of completed) {
          syncTurnToMemoryFts(row.id);
        }
      });
      ensureWalFilesMode0600();
    },

    checkpointAndClose() {
      if (!isOpen) return;
      try {
        if (dbPath !== ':memory:') {
          db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
        }
      } catch (_) {
        // Ignora erro caso :memory: ou banco já esteja fechado
      } finally {
        if (isOpen) {
          isOpen = false;
          try {
            db.close();
          } catch (_) {}
          enforceFileMode0600(dbPath);
        }
      }
    },

    close() {
      if (!isOpen) return;
      isOpen = false;
      try {
        db.close();
      } catch (_) {}
    }
  };
}

module.exports = {
  createDatabase,
  buildSafeFts5Query,
  adoptLegacyDatabase
};
