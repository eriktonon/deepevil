'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const {
  createDatabase,
  buildSafeFts5Query,
  adoptLegacyDatabase
} = require('../src/db');

function makeTempDir(prefix = 'deepevil-db-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function assertPlainObject(obj, label = 'row') {
  assert.ok(obj && typeof obj === 'object', `${label} deve ser um objeto`);
  assert.equal(
    Object.getPrototypeOf(obj),
    Object.prototype,
    `${label} deve ser plain object (Object.prototype), não null-prototype`
  );
}

// ============================================================================
// 1. Contrato node:sqlite, Metadados, PRAGMAs, Plain Objects & Ciclo de Vida
// ============================================================================
test('DB-CORE-01: src/db.js usa exclusivamente node:sqlite (zero better-sqlite3), expõe metadados e retorna plain objects', () => {
  const dbSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'db.js'), 'utf-8');
  assert.match(dbSrc, /require\(['"]node:sqlite['"]\)/);
  assert.doesNotMatch(dbSrc, /better-sqlite3/, 'src/db.js não pode depender de better-sqlite3');
  assert.doesNotMatch(dbSrc, /\bdb\.pragma\s*\(/, 'src/db.js não pode usar db.pragma() legado do better-sqlite3');

  const tmpDir = makeTempDir();
  const dbPath = path.join(tmpDir, 'opts.sqlite');

  try {
    // Aceita options object { dbPath } além de string
    const db = createDatabase({ dbPath });
    assert.equal(db.engine, 'node:sqlite');
    assert.equal(db.fts5, true);
    assert.equal(db.dbPath, dbPath);
    assert.equal(db.isOpen, true);

    // Compatibilidade com /health em src/server.js:308
    const healthRow = db.raw.prepare('SELECT 1 AS ok').get();
    assert.equal(healthRow.ok, 1);

    // Verifica PRAGMAs reais aplicados via db.exec()
    assert.equal(String(db.raw.prepare('PRAGMA journal_mode').get().journal_mode).toLowerCase(), 'wal');
    assert.equal(Number(db.raw.prepare('PRAGMA foreign_keys').get().foreign_keys), 1);
    assert.equal(Number(db.raw.prepare('PRAGMA busy_timeout').get().timeout), 5000);
    assert.equal(Number(db.raw.prepare('PRAGMA synchronous').get().synchronous), 1); // NORMAL = 1

    // Verifica plain objects em todas as operações CRUD
    const conv = db.createConversation('Arquitetura SQLite WAL');
    assertPlainObject(conv, 'createConversation');
    assert.equal(typeof conv.id, 'number');

    const fetchedConv = db.getConversation(conv.id);
    assertPlainObject(fetchedConv, 'getConversation');
    assert.deepStrictEqual(fetchedConv, conv);

    const list = db.listConversations();
    assert.equal(list.length, 1);
    assertPlainObject(list[0], 'listConversations[0]');
    assert.equal(typeof list[0].turn_count, 'number');

    const turn = db.createTurn({
      conversationId: conv.id,
      question: 'Como funciona WAL no SQLite?',
      provider: 'llama-server',
      model: 'eriktonon/deepseek-v4.1-flash-1017:9b',
      focusMode: 'code',
      searchScope: 'global',
      searchLang: 'pt-BR'
    });
    assertPlainObject(turn, 'createTurn');

    db.saveTurnSources(turn.id, [
      {
        citationIndex: 1,
        url: 'https://sqlite.org/wal.html',
        title: 'Write-Ahead Logging',
        domain: 'sqlite.org',
        excerpt: 'WAL permite leituras concorrentes com escritas em modo ACID.'
      }
    ]);

    // updateTurnStatus com extra parcial (undefined -> null -> COALESCE preserva valores)
    db.updateTurnStatus(turn.id, 'streaming', { attemptedUrlsCount: 3 });
    const midTurn = db.getTurn(turn.id);
    assertPlainObject(midTurn, 'getTurn');
    assert.equal(midTurn.status, 'streaming');
    assert.equal(midTurn.attempted_urls_count, 3);
    assert.equal(midTurn.search_query, 'Como funciona WAL no SQLite?');
    assertPlainObject(midTurn.sources[0], 'getTurn.sources[0]');

    const completed = db.completeTurn(turn.id, {
      answerMarkdown: 'O **Write-Ahead Logging (WAL)** separa leituras e escritas [1].',
      provider: 'llama-server',
      model: 'eriktonon/deepseek-v4.1-flash-1017:9b',
      attemptedUrlsCount: 3,
      extractedSourcesCount: 1,
      durationMs: 420
    });
    assertPlainObject(completed, 'completeTurn');
    assert.equal(completed.status, 'completed');

    const withTurns = db.getConversationWithTurns(conv.id);
    assertPlainObject(withTurns, 'getConversationWithTurns');
    assertPlainObject(withTurns.turns[0], 'getConversationWithTurns.turns[0]');

    const prior = db.getPriorCompletedTurns(conv.id);
    assert.equal(prior.length, 1);
    assertPlainObject(prior[0], 'getPriorCompletedTurns[0]');

    const tr = db.saveTurnTranslation({
      turnId: turn.id,
      targetLang: 'en',
      model: 'eriktonon/deepseek-v4.1-flash-1017:9b',
      translatedMarkdown: 'Write-Ahead Logging separates reads and writes [1].'
    });
    assertPlainObject(tr, 'saveTurnTranslation');
    assertPlainObject(db.getTurnTranslation(turn.id, 'en'), 'getTurnTranslation');

    // checkpointAndClose + idempotência de fechamento duplo
    db.checkpointAndClose();
    assert.equal(db.isOpen, false);
    assert.doesNotThrow(() => db.checkpointAndClose());
    assert.doesNotThrow(() => db.close());
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 2. Transações Explícitas (BEGIN IMMEDIATE / COMMIT / ROLLBACK + SAVEPOINT)
// ============================================================================
test('DB-TX-01: runTransaction faz rollback atômico em erro e suporta transações aninhadas via SAVEPOINT', () => {
  const db = createDatabase(':memory:');
  try {
    // Rollback externo completo
    assert.throws(() => {
      db.runTransaction(() => {
        db.createConversation('Conversa que deve sofrer rollback');
        throw new Error('falha simulada no meio da transacao');
      });
    }, /falha simulada/);
    assert.equal(db.listConversations().length, 0, 'Rollback externo deve desfazer toda escrita');

    // Transação aninhada: erro interno capturado reverte apenas o savepoint interno
    db.runTransaction(() => {
      db.createConversation('Conversa externa confirmada');
      try {
        db.runTransaction(() => {
          db.createConversation('Conversa interna revertida');
          throw new Error('erro interno capturado');
        });
      } catch (_) {
        // Capturado propositalmente para testar SAVEPOINT
      }
    });

    const convs = db.listConversations();
    assert.equal(convs.length, 1);
    assert.equal(convs[0].title, 'Conversa externa confirmada');
  } finally {
    db.close();
  }
});

// ============================================================================
// 3. DB-02: buildSafeFts5Query — Sanitização Estrita Anti-Injection FTS5
// ============================================================================
test('DB-02: buildSafeFts5Query sanitiza operadores FTS5, pontuação perigosa, limites e Unicode', () => {
  // Entradas vazias / nulas / somente operadores ou pontuação -> ""
  for (const emptyCase of [
    '',
    '   ',
    null,
    undefined,
    '*** ::: ^^^ --- "" () {} []',
    'NEAR NOT OR AND',
    'near not or and',
    'NEAR/5 NEAR/12'
  ]) {
    assert.equal(buildSafeFts5Query(emptyCase), '', `Esperava string vazia para: ${String(emptyCase)}`);
  }

  // Operadores misturados com termos reais
  assert.equal(
    buildSafeFts5Query('sqlite AND wal NOT mysql OR postgres NEAR/5 fts5'),
    '"sqlite" "wal" "mysql" "postgres" "fts5"'
  );

  // Remoção de sintaxe de coluna, prefixo wildcard, boost, negação e aspas desbalanceadas
  assert.equal(
    buildSafeFts5Query('title:sqlite* ^wal -journal "unclosed quote'),
    '"title" "sqlite" "wal" "journal" "unclosed" "quote"'
  );

  // Preserva Unicode multilíngue e acentos (PT-BR, CJK, Cirílico)
  assert.equal(
    buildSafeFts5Query('fissão nuclear 大模型 токамак CVE-2025-1234'),
    '"fissão" "nuclear" "大模型" "токамак" "CVE" "2025" "1234"'
  );

  // Deduplicação case-insensitive preservando ordem
  assert.equal(buildSafeFts5Query('SQLite sqlite WAL wal'), '"SQLite" "WAL"');

  // Limite estrito de <= 16 tokens
  const thirtyTokens = Array.from({ length: 30 }, (_, i) => `tok${i + 1}`).join(' ');
  const safe16 = buildSafeFts5Query(thirtyTokens);
  assert.equal(safe16.split(' ').length, 16);
  assert.equal(safe16.startsWith('"tok1"'), true);
  assert.equal(safe16.endsWith('"tok16"'), true);

  // Truncamento estrito em <= 256 caracteres antes da tokenização
  const hugeToken = 'x'.repeat(1000);
  const safeHuge = buildSafeFts5Query(hugeToken);
  assert.equal(safeHuge, `"${'x'.repeat(256)}"`);
});

// ============================================================================
// 4. FTS5 Sincronizado, BM25 Ranking, Diacríticos, Fontes & Lifecycle Completo
// ============================================================================
test('DB-FTS5-01: searchLocalMemory ranqueia por BM25, remove diacríticos, sincroniza rewrite/delete/sources e resiste a payloads hostis', () => {
  const db = createDatabase(':memory:');
  try {
    // Turno A: menciona "kubernetes" apenas nas fontes
    const convA = db.createConversation('Orquestração de containers em produção');
    const turnA = db.createTurn({
      conversationId: convA.id,
      question: 'Como isolar workloads em produção?'
    });
    db.saveTurnSources(turnA.id, [
      {
        citationIndex: 1,
        url: 'https://kubernetes.io/docs/concepts/',
        title: 'Kubernetes Architecture Overview',
        domain: 'kubernetes.io',
        excerpt: 'Kubernetes automatiza implantação e escalonamento de containers.'
      }
    ]);
    // Antes de completeTurn, NÃO deve aparecer na memória local
    assert.equal(db.searchLocalMemory('kubernetes').length, 0);

    db.completeTurn(turnA.id, {
      answerMarkdown: 'Workloads isolados dependem de namespaces Linux e cgroups v2 [1].',
      provider: 'llama-server',
      model: 'eriktonon/deepseek-v4.1-flash-1017:9b',
      attemptedUrlsCount: 1,
      extractedSourcesCount: 1,
      durationMs: 250
    });

    // Turno B: menciona "kubernetes" fortemente no título, pergunta e resposta -> deve ranquear ACIMA do Turno A
    const convB = db.createConversation('Kubernetes Scheduler e Kubernetes Control Plane');
    const turnB = db.createTurn({
      conversationId: convB.id,
      question: 'Como o Kubernetes Scheduler decide onde agendar pods no Kubernetes?'
    });
    db.saveTurnSources(turnB.id, [
      {
        citationIndex: 1,
        url: 'https://kubernetes.io/docs/concepts/scheduling-eviction/',
        title: 'Kubernetes Scheduling',
        domain: 'kubernetes.io',
        excerpt: 'O kube-scheduler filtra e pontua nós no cluster Kubernetes.'
      }
    ]);
    db.completeTurn(turnB.id, {
      answerMarkdown:
        'O **Kubernetes** usa fases de filtragem e pontuação no Kubernetes Scheduler para escolher o nó ideal [1].',
      provider: 'llama-server',
      model: 'eriktonon/deepseek-v4.1-flash-1017:9b',
      attemptedUrlsCount: 1,
      extractedSourcesCount: 1,
      durationMs: 310
    });

    // Turno C: tema distinto com acentuação PT-BR forte (teste de remove_diacritics 2)
    const convC = db.createConversation('Fissão nuclear e reação em cadeia');
    const turnC = db.createTurn({
      conversationId: convC.id,
      question: 'Qual o papel da moderação de nêutrons na fissão?'
    });
    db.completeTurn(turnC.id, {
      answerMarkdown: 'A moderação desacelera nêutrons rápidos para sustentar a reação controlada.',
      provider: 'llama-server',
      model: 'eriktonon/deepseek-v4.1-flash-1017:9b'
    });

    // 4.1 BM25 ranking + contrato de retorno plain object
    const k8sHits = db.searchLocalMemory('kubernetes', 10);
    assert.equal(k8sHits.length, 2);
    assert.equal(k8sHits[0].turnId, turnB.id, 'Turno com maior peso BM25 (título+pergunta+resposta) deve vir primeiro');
    assert.equal(k8sHits[1].turnId, turnA.id, 'Turno que cita termo apenas na fonte deve aparecer em segundo');
    assert.ok(k8sHits[0].score >= k8sHits[1].score && k8sHits[0].score > 0);

    for (const hit of k8sHits) {
      assertPlainObject(hit, 'searchLocalMemory hit');
      assert.equal(typeof hit.turnId, 'number');
      assert.equal(typeof hit.conversationId, 'number');
      assert.equal(typeof hit.title, 'string');
      assert.equal(typeof hit.question, 'string');
      assert.equal(typeof hit.snippet, 'string');
      assert.ok(hit.snippet.length > 0);
      assert.equal(typeof hit.score, 'number');
      assert.equal(typeof hit.createdAt, 'string');
      assert.ok(Array.isArray(hit.sources) && hit.sources.length === 1);
      assertPlainObject(hit.sources[0], 'hit.sources[0]');
    }

    // 4.2 Clamping de limit (1..50 e fallback em NaN)
    assert.equal(db.searchLocalMemory('kubernetes', 1).length, 1);
    assert.equal(db.searchLocalMemory('kubernetes', 0).length, 1, 'limit=0 deve sofrer clamp para 1');
    assert.equal(db.searchLocalMemory('kubernetes', -99).length, 1, 'limit negativo deve sofrer clamp para 1');
    assert.equal(db.searchLocalMemory('kubernetes', 9999).length, 2, 'limit alto deve sofrer clamp sem erro');
    assert.equal(db.searchLocalMemory('kubernetes', 'abc').length, 2, 'limit inválido deve cair no padrão 10');

    // 4.3 Busca insensível a diacríticos (remove_diacritics 2)
    const diacriticHits = db.searchLocalMemory('fissao neutrons reacao');
    assert.equal(diacriticHits.length, 1);
    assert.equal(diacriticHits[0].turnId, turnC.id);

    // 4.4 Atualização tardia de fontes em turno já concluído sincroniza FTS5
    db.saveTurnSources(turnC.id, [
      {
        citationIndex: 1,
        url: 'https://iaea.org/reactor-physics',
        title: 'IAEA Tokamak & Pressurized Water Guide',
        domain: 'iaea.org',
        excerpt: 'Moderação com água pesada e grafite nuclear.'
      }
    ]);
    assert.equal(db.searchLocalMemory('grafite iaea').length, 1);

    // 4.5 resetTurnForRewrite remove entrada obsoleta do FTS5 até novo completeTurn
    db.resetTurnForRewrite(turnB.id, { provider: 'llama-server', model: 'eriktonon/bonsai-2-uncensored:9b' });
    const afterReset = db.searchLocalMemory('kubernetes');
    assert.equal(afterReset.length, 1);
    assert.equal(afterReset[0].turnId, turnA.id);

    // Re-conclui turno B com novo conteúdo -> substitui sem duplicar
    db.completeTurn(turnB.id, {
      answerMarkdown: 'Nova síntese sobre Kubernetes kubelet e scheduler.',
      provider: 'llama-server',
      model: 'eriktonon/bonsai-2-uncensored:9b'
    });
    assert.equal(db.searchLocalMemory('kubelet').length, 1);
    const ftsCountB = db.raw.prepare('SELECT COUNT(*) AS n FROM memory_fts WHERE rowid = ?').get(turnB.id).n;
    assert.equal(Number(ftsCountB), 1, 'Não deve haver duplicatas no FTS5 após rewrite');

    // 4.6 deleteConversation limpa turnos e memory_fts atomicamente
    assert.equal(db.deleteConversation(convB.id), true);
    assert.equal(db.searchLocalMemory('kubelet').length, 0);
    const afterDelete = db.searchLocalMemory('kubernetes');
    assert.equal(afterDelete.length, 1);
    assert.equal(afterDelete[0].turnId, turnA.id);

    // 4.7 Fuzzing adversário: nenhuma sintaxe FTS5 maliciosa pode lançar exceção
    const hostilePayloads = [
      '"""""',
      'title:kubernetes NOT * OR NEAR/0 (((( )',
      'nonexistent_column:foo^10 -bar*',
      'a"b*c:d^e-f+g(h)i[j]k{l}m',
      'NEAR(kubernetes scheduler, 2)',
      'sqlite\x00\r\n" OR 1=1 --',
      'x'.repeat(2000),
      Array.from({ length: 40 }, (_, i) => `word${i}`).join(' '),
      'AND OR NOT NEAR'
    ];
    for (const payload of hostilePayloads) {
      assert.doesNotThrow(
        () => db.searchLocalMemory(payload, 10),
        `Payload FTS5 hostil jamais pode lançar exceção: ${payload.slice(0, 40)}`
      );
    }
  } finally {
    db.close();
  }
});

// ============================================================================
// 5. Backfill Idempotente no Startup (Migração de Schema Legado v1.3.0 -> FTS5)
// ============================================================================
test('DB-FTS5-02: backfill no startup migra banco legado sem memory_fts, poda órfãos e é 100% idempotente', () => {
  const tmpDir = makeTempDir();
  const dbPath = path.join(tmpDir, 'legacy_schema.sqlite');

  try {
    // Simula banco v1.3.0 criado SEM colunas novas e SEM tabela memory_fts
    const rawLegacy = new DatabaseSync(dbPath);
    rawLegacy.exec(`
      CREATE TABLE conversations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE turns (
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
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE sources (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        turn_id INTEGER NOT NULL,
        citation_index INTEGER NOT NULL,
        url TEXT NOT NULL,
        title TEXT NOT NULL,
        domain TEXT NOT NULL,
        site_name TEXT NOT NULL DEFAULT '',
        excerpt TEXT NOT NULL,
        word_count INTEGER NOT NULL DEFAULT 0,
        char_count INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO conversations (id, title) VALUES (1, 'Memória Legada Rust');
      INSERT INTO turns (id, conversation_id, question, answer_markdown, status)
        VALUES (10, 1, 'Como funciona borrow checker?', 'O borrow checker garante segurança de memória em tempo de compilação.', 'completed');
      INSERT INTO turns (id, conversation_id, question, answer_markdown, status)
        VALUES (11, 1, 'Turno pendente incompleto', 'rascunho', 'pending');
      INSERT INTO turns (id, conversation_id, question, answer_markdown, status)
        VALUES (12, 1, 'Turno com erro', '', 'error');
      INSERT INTO sources (turn_id, citation_index, url, title, domain, excerpt)
        VALUES (10, 1, 'https://doc.rust-lang.org/book/', 'The Rust Programming Language', 'doc.rust-lang.org', 'Ownership and borrowing rules.');
    `);
    rawLegacy.close();

    // Primeira abertura: migra colunas + cria memory_fts + faz backfill apenas do turno completed (#10)
    const db1 = createDatabase(dbPath);
    const hits1 = db1.searchLocalMemory('borrow checker ownership');
    assert.equal(hits1.length, 1);
    assert.equal(hits1[0].turnId, 10);
    assert.equal(hits1[0].sources.length, 1);
    assert.equal(db1.searchLocalMemory('rascunho').length, 0, 'Turnos pendentes não devem ser indexados');

    // Injeta registro órfão manualmente no memory_fts para testar poda na reabertura
    db1.raw
      .prepare(
        'INSERT INTO memory_fts (rowid, turn_id, conversation_id, title, question, answer_text, sources_text) VALUES (9999, 9999, 1, ?, ?, ?, ?)'
      )
      .run('Orphan', 'Orphan question', 'Orphan ghost text', '');
    db1.checkpointAndClose();

    // Segunda abertura: idempotente (zero duplicatas) e remove órfão
    const db2 = createDatabase(dbPath);
    const totalFts = Number(db2.raw.prepare('SELECT COUNT(*) AS n FROM memory_fts').get().n);
    assert.equal(totalFts, 1, 'Backfill deve ser idempotente e podar registros órfãos');
    assert.equal(db2.searchLocalMemory('ghost').length, 0);
    assert.equal(db2.searchLocalMemory('borrow checker').length, 1);
    db2.checkpointAndClose();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 6. DB-01: Permissões 0700 (diretório) e 0600 (sqlite, -wal, -shm) + Anti-Symlink
// ============================================================================
test('DB-01: aplica permissões 0700 no diretório pai, 0600 em sqlite/-wal/-shm e rejeita symlink em dbPath', () => {
  const tmpDir = makeTempDir();
  const secureDir = path.join(tmpDir, 'xdg-data', 'deepevil');
  const dbPath = path.join(secureDir, 'deepevil.sqlite');

  try {
    const db = createDatabase(dbPath);
    const conv = db.createConversation('Teste de permissões WAL');
    const turn = db.createTurn({ conversationId: conv.id, question: conv.title });
    db.completeTurn(turn.id, { answerMarkdown: 'Resposta gravada em WAL.' });

    if (process.platform !== 'win32') {
      assert.equal(fs.lstatSync(secureDir).mode & 0o777, 0o700, 'Diretório do banco deve ser 0700');
      assert.equal(fs.lstatSync(dbPath).mode & 0o777, 0o600, 'Arquivo .sqlite deve ser 0600');
      if (fs.existsSync(`${dbPath}-wal`)) {
        assert.equal(fs.lstatSync(`${dbPath}-wal`).mode & 0o777, 0o600, 'Arquivo -wal deve ser 0600');
      }
      if (fs.existsSync(`${dbPath}-shm`)) {
        assert.equal(fs.lstatSync(`${dbPath}-shm`).mode & 0o777, 0o600, 'Arquivo -shm deve ser 0600');
      }
    }
    db.checkpointAndClose();

    // Afrouxa propositalmente permissões e reabre: createDatabase deve endurecer novamente para 0700/0600
    if (process.platform !== 'win32') {
      fs.chmodSync(secureDir, 0o755);
      fs.chmodSync(dbPath, 0o644);
      const reopened = createDatabase(dbPath);
      assert.equal(fs.lstatSync(secureDir).mode & 0o777, 0o700);
      assert.equal(fs.lstatSync(dbPath).mode & 0o777, 0o600);
      reopened.close();
    }

    // Rejeita symlink como dbPath
    const symlinkDbPath = path.join(tmpDir, 'evil-link.sqlite');
    fs.symlinkSync(dbPath, symlinkDbPath);
    assert.throws(
      () => createDatabase(symlinkDbPath),
      (err) => err && err.code === 'ERR_DB_SYMLINK_REJECTED'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 7. Adoção Não-Destrutiva de Banco Legado via VACUUM INTO (WAL + Read-Only + Symlink)
// ============================================================================
test('DB-ADOPT-01: adoptLegacyDatabase preserva frames -wal sem mutar legado, suporta dir read-only e bloqueia symlinks', () => {
  const tmpDir = makeTempDir();
  const legacyDir = path.join(tmpDir, 'legacy');
  const targetDir = path.join(tmpDir, 'xdg-target');
  const legacyPath = path.join(legacyDir, 'perplexity.sqlite');
  const targetPath = path.join(targetDir, 'deepevil.sqlite');

  try {
    fs.mkdirSync(legacyDir, { recursive: true, mode: 0o700 });

    // Cria banco legado WAL com frames pendentes no -wal (leitor aberto impede checkpoint no close)
    const writer = new DatabaseSync(legacyPath);
    writer.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE conversations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE turns (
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
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO conversations (id, title) VALUES (1, 'Histórico v1.3.0');
      INSERT INTO turns (id, conversation_id, question, answer_markdown, status)
        VALUES (1, 1, 'Pergunta no arquivo principal', 'Resposta consolidada no db principal.', 'completed');
    `);

    // Abre leitor para reter snapshot enquanto escreve novo registro apenas no -wal
    const readerHold = new DatabaseSync(legacyPath, { readOnly: true });
    readerHold.prepare('SELECT COUNT(*) AS n FROM turns').get();
    writer
      .prepare(
        "INSERT INTO turns (id, conversation_id, question, answer_markdown, status) VALUES (2, 1, 'Pergunta pendente no WAL', 'Conteúdo crítico exclusivo do arquivo WAL.', 'completed')"
      )
      .run();

    // Captura também snapshot de (sqlite + -wal sem -shm) para testar cenário de diretório read-only
    const roLegacyDir = path.join(tmpDir, 'ro-legacy');
    fs.mkdirSync(roLegacyDir, { mode: 0o700 });
    const roLegacyPath = path.join(roLegacyDir, 'perplexity.sqlite');
    fs.copyFileSync(legacyPath, roLegacyPath);
    assert.equal(fs.existsSync(`${legacyPath}-wal`), true, 'Deve haver arquivo -wal com frames pendentes');
    fs.copyFileSync(`${legacyPath}-wal`, `${roLegacyPath}-wal`);

    writer.close();
    readerHold.close();

    // 7.1 Adoção direta via VACUUM INTO sem alterar 1 byte do legado
    const legacyShaBefore = sha256File(legacyPath);
    const legacyMtimeBefore = fs.statSync(legacyPath).mtimeMs;

    const res1 = adoptLegacyDatabase(legacyPath, targetPath);
    assert.equal(res1.adopted, true);
    assert.equal(res1.reason, 'adopted');
    assert.equal(sha256File(legacyPath), legacyShaBefore, 'Banco legado JAMAIS pode ser modificado');
    assert.equal(fs.statSync(legacyPath).mtimeMs, legacyMtimeBefore, 'mtime do banco legado deve permanecer intacto');

    if (process.platform !== 'win32') {
      assert.equal(fs.lstatSync(targetDir).mode & 0o777, 0o700);
      assert.equal(fs.lstatSync(targetPath).mode & 0o777, 0o600);
    }

    // Abre banco adotado com createDatabase -> backfill FTS5 indexa ambos os turnos (principal + WAL)!
    const adoptedDb = createDatabase(targetPath);
    const walHit = adoptedDb.searchLocalMemory('exclusivo arquivo WAL');
    assert.equal(walHit.length, 1, 'Dados pendentes do -wal devem ser 100% preservados e buscáveis no FTS5');
    assert.equal(walHit[0].turnId, 2);
    assert.equal(adoptedDb.searchLocalMemory('principal').length, 1);
    adoptedDb.checkpointAndClose();

    // 7.2 Idempotência: se target já existe, NÃO sobrescreve
    const targetShaBefore = sha256File(targetPath);
    const resExisting = adoptLegacyDatabase(legacyPath, targetPath);
    assert.equal(resExisting.adopted, false);
    assert.equal(resExisting.reason, 'target_exists');
    assert.equal(sha256File(targetPath), targetShaBefore);

    // 7.3 Origem ausente -> no-op seguro
    const resMissing = adoptLegacyDatabase(path.join(tmpDir, 'nao-existe.sqlite'), path.join(tmpDir, 'novo.sqlite'));
    assert.equal(resMissing.adopted, false);
    assert.equal(resMissing.reason, 'legacy_missing');
    assert.equal(fs.existsSync(path.join(tmpDir, 'novo.sqlite')), false);

    // 7.4 Mesmo caminho -> no-op seguro
    const resSame = adoptLegacyDatabase(legacyPath, legacyPath);
    assert.equal(resSame.adopted, false);
    assert.equal(resSame.reason, 'same_path');

    // 7.5 Fallback em diretório legado read-only (0500) contendo -wal sem -shm
    const roTargetPath = path.join(tmpDir, 'ro-target', 'deepevil.sqlite');
    if (process.platform !== 'win32') {
      fs.chmodSync(roLegacyDir, 0o500);
    }
    try {
      const resRo = adoptLegacyDatabase(roLegacyPath, roTargetPath);
      assert.equal(resRo.adopted, true);
      if (process.platform !== 'win32') {
        assert.equal(fs.lstatSync(roTargetPath).mode & 0o777, 0o600);
      }
      const roAdoptedDb = createDatabase(roTargetPath);
      assert.equal(roAdoptedDb.searchLocalMemory('exclusivo arquivo WAL').length, 1);
      roAdoptedDb.checkpointAndClose();
    } finally {
      if (process.platform !== 'win32') {
        fs.chmodSync(roLegacyDir, 0o700);
      }
    }

    // 7.6 Proteção contra symlink no destino (dangling e apontando para arquivo sensível)
    const sensitiveFile = path.join(tmpDir, 'sensitive.txt');
    fs.writeFileSync(sensitiveFile, 'DO_NOT_OVERWRITE', { mode: 0o600 });

    const symlinkTarget = path.join(tmpDir, 'symlink-target.sqlite');
    fs.symlinkSync(sensitiveFile, symlinkTarget);
    assert.throws(
      () => adoptLegacyDatabase(legacyPath, symlinkTarget),
      (err) => err && err.code === 'ERR_DB_SYMLINK_REJECTED'
    );
    assert.equal(fs.readFileSync(sensitiveFile, 'utf-8'), 'DO_NOT_OVERWRITE');

    const danglingTarget = path.join(tmpDir, 'dangling-target.sqlite');
    fs.symlinkSync(path.join(tmpDir, 'does-not-exist-yet.sqlite'), danglingTarget);
    assert.throws(
      () => adoptLegacyDatabase(legacyPath, danglingTarget),
      (err) => err && err.code === 'ERR_DB_SYMLINK_REJECTED'
    );

    // 7.7 Proteção contra symlink na origem e diretório na origem
    const symlinkLegacy = path.join(tmpDir, 'symlink-legacy.sqlite');
    fs.symlinkSync(legacyPath, symlinkLegacy);
    assert.throws(
      () => adoptLegacyDatabase(symlinkLegacy, path.join(tmpDir, 'from-symlink.sqlite')),
      (err) => err && err.code === 'ERR_DB_SYMLINK_REJECTED'
    );
    assert.throws(
      () => adoptLegacyDatabase(legacyDir, path.join(tmpDir, 'from-dir.sqlite')),
      (err) => err && err.code === 'ERR_DB_INVALID_LEGACY'
    );

    // 7.8 Arquivo corrompido (não-SQLite) falha limpo sem deixar lixo em targetDir
    const corruptFile = path.join(tmpDir, 'corrupt.sqlite');
    fs.writeFileSync(corruptFile, 'NOT_A_VALID_SQLITE_DATABASE_HEADER');
    const corruptTargetDir = path.join(tmpDir, 'corrupt-target');
    const corruptTarget = path.join(corruptTargetDir, 'deepevil.sqlite');
    assert.throws(() => adoptLegacyDatabase(corruptFile, corruptTarget));
    assert.equal(fs.existsSync(corruptTarget), false);
    assert.deepEqual(fs.readdirSync(corruptTargetDir), [], 'Nenhum arquivo temporário pode vazar em caso de erro');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
