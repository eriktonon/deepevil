'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { resolveAppPaths } = require('./paths');

const REQUIRED_NAMESPACE = 'eriktonon';
const OCI_REPO_RE = /^[a-z0-9]([a-z0-9._-]{0,62}[a-z0-9])?$/;
const OCI_TAG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const HF_REPO_RE = /^eriktonon\/[a-z0-9]([a-z0-9._-]{0,62}[a-z0-9])?$/;
const HF_FILENAME_RE = /^[a-zA-Z0-9._-]+\.gguf$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const SOVEREIGN_MODEL_ID_RE = /^eriktonon\/[a-z0-9]([a-z0-9._-]{0,62}[a-z0-9])?:[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

const ALLOWED_RUNTIME_URL_PREFIXES = Object.freeze([
  'https://github.com/ggml-org/llama.cpp/releases/',
  'https://github.com/lightpanda-io/browser/releases/',
  'https://github.com/preceptor-os/deepevil/releases/',
  'https://github.com/eriktonon/deepevil/releases/'
]);

const DEFAULT_MODELS_CATALOG_PATH = path.resolve(__dirname, '..', 'catalog', 'models.json');
const DEFAULT_RUNTIMES_CATALOG_PATH = path.resolve(__dirname, '..', 'catalog', 'runtimes.json');

function createCatalogError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function lstatOrNull(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Valida estritamente um modelId soberano (`eriktonon/<repo>:<tag>`), bloqueando
 * qualquer namespace externo ou tentativa de traversal (`..`, `/`, `\`).
 */
function isSovereignModelId(modelId) {
  if (typeof modelId !== 'string') return false;
  const clean = modelId.trim();
  if (!clean || clean.includes('..') || clean.includes('\\')) return false;
  return SOVEREIGN_MODEL_ID_RE.test(clean);
}

/**
 * Valida uma entrada individual do manifesto `catalog/models.json` campo a campo (AD-4 / APP-01):
 * - namespace === 'eriktonon'
 * - ociRepo: /^[a-z0-9]([a-z0-9._-]{0,62}[a-z0-9])?$/ sem '..'
 * - ociTag: /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/ sem '..'
 * - id === `${namespace}/${ociRepo}:${ociTag}`
 * - hfFallback.repo sob `eriktonon/*` sem '..'
 * - hfFallback.filename: /^[a-zA-Z0-9._-]+\.gguf$/ sem '/', '\', '..'
 * - sha256: /^[a-f0-9]{64}$/
 * - sizeBytes, minRamMiB, recommendedCtx numéricos válidos
 */
function validateModelEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw createCatalogError('ERR_CATALOG_NAMESPACE_FORBIDDEN', 'Entrada de modelo inválida no catálogo.');
  }

  const namespace = String(entry.namespace ?? '').trim();
  if (namespace !== REQUIRED_NAMESPACE) {
    throw createCatalogError(
      'ERR_CATALOG_NAMESPACE_FORBIDDEN',
      `Namespace não autorizado "${namespace}" — apenas "${REQUIRED_NAMESPACE}" é permitido.`
    );
  }

  const ociRepo = String(entry.ociRepo ?? '').trim();
  if (!ociRepo || ociRepo.includes('..') || ociRepo.includes('/') || ociRepo.includes('\\') || !OCI_REPO_RE.test(ociRepo)) {
    throw createCatalogError(
      'ERR_CATALOG_NAMESPACE_FORBIDDEN',
      `Repositório OCI inválido ou fora da política soberana: "${ociRepo}".`
    );
  }

  const ociTag = String(entry.ociTag ?? '').trim();
  if (!ociTag || ociTag.includes('..') || ociTag.includes('/') || ociTag.includes('\\') || !OCI_TAG_RE.test(ociTag)) {
    throw createCatalogError(
      'ERR_CATALOG_NAMESPACE_FORBIDDEN',
      `Tag OCI inválida ou fora da política soberana: "${ociTag}".`
    );
  }

  const expectedId = `${REQUIRED_NAMESPACE}/${ociRepo}:${ociTag}`;
  const id = String(entry.id ?? '').trim();
  if (id !== expectedId || !isSovereignModelId(id)) {
    throw createCatalogError(
      'ERR_CATALOG_NAMESPACE_FORBIDDEN',
      `ID de modelo "${id}" não corresponde ao identificador soberano esperado "${expectedId}".`
    );
  }

  const sha256 = String(entry.sha256 ?? '').trim();
  if (!SHA256_HEX_RE.test(sha256)) {
    throw createCatalogError(
      'ERR_SHA256_MISMATCH',
      `Digest SHA-256 inválido para "${id}" (exigidos exatamente 64 caracteres hexadecimais minúsculos).`
    );
  }

  const hfFallback = entry.hfFallback;
  if (!hfFallback || typeof hfFallback !== 'object' || Array.isArray(hfFallback)) {
    throw createCatalogError(
      'ERR_CATALOG_NAMESPACE_FORBIDDEN',
      `Entrada "${id}" deve declarar hfFallback sob namespace "${REQUIRED_NAMESPACE}/*".`
    );
  }

  const hfRepo = String(hfFallback.repo ?? '').trim();
  if (!hfRepo || hfRepo.includes('..') || hfRepo.includes('\\') || !HF_REPO_RE.test(hfRepo)) {
    throw createCatalogError(
      'ERR_CATALOG_NAMESPACE_FORBIDDEN',
      `Fallback Hugging Face fora do namespace soberano "${REQUIRED_NAMESPACE}/*": "${hfRepo}".`
    );
  }

  const hfFilename = String(hfFallback.filename ?? '').trim();
  if (
    !hfFilename ||
    hfFilename.includes('/') ||
    hfFilename.includes('\\') ||
    hfFilename.includes('..') ||
    !HF_FILENAME_RE.test(hfFilename)
  ) {
    throw createCatalogError(
      'ERR_CATALOG_NAMESPACE_FORBIDDEN',
      `Nome de arquivo GGUF inválido em hfFallback.filename para "${id}": "${hfFilename}".`
    );
  }

  const sizeBytes = Number(entry.sizeBytes);
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
    throw createCatalogError('ERR_CATALOG_INVALID_SCHEMA', `sizeBytes inválido para "${id}".`);
  }

  const minRamMiB = Number(entry.minRamMiB);
  const minVramMiB = Number(entry.minVramMiB ?? 0);
  const recommendedCtx = Number(entry.recommendedCtx);
  if (!Number.isFinite(minRamMiB) || minRamMiB <= 0 || !Number.isFinite(minVramMiB) || minVramMiB < 0) {
    throw createCatalogError('ERR_CATALOG_INVALID_SCHEMA', `Requisitos de memória inválidos para "${id}".`);
  }
  if (!Number.isSafeInteger(recommendedCtx) || recommendedCtx < 1024) {
    throw createCatalogError('ERR_CATALOG_INVALID_SCHEMA', `recommendedCtx inválido para "${id}".`);
  }

  const tier = String(entry.tier ?? '').trim();
  if (!tier) {
    throw createCatalogError('ERR_CATALOG_INVALID_SCHEMA', `Tier ausente para "${id}".`);
  }

  return {
    ...entry,
    id,
    tier,
    namespace: REQUIRED_NAMESPACE,
    ociRepo,
    ociTag,
    sha256,
    sizeBytes,
    minRamMiB,
    minVramMiB,
    recommendedCtx,
    thinkMode: String(entry.thinkMode || 'off'),
    hfFallback: {
      repo: hfRepo,
      filename: hfFilename
    }
  };
}

function validateModelCatalog(catalogObj) {
  if (!catalogObj || typeof catalogObj !== 'object' || Array.isArray(catalogObj)) {
    throw createCatalogError('ERR_CATALOG_INVALID_SCHEMA', 'Manifesto catalog/models.json inválido.');
  }
  if (catalogObj.namespace !== REQUIRED_NAMESPACE) {
    throw createCatalogError(
      'ERR_CATALOG_NAMESPACE_FORBIDDEN',
      `Namespace raiz do catálogo inválido: "${catalogObj.namespace}".`
    );
  }
  if (!Array.isArray(catalogObj.models) || catalogObj.models.length === 0) {
    throw createCatalogError('ERR_CATALOG_INVALID_SCHEMA', 'Catálogo não contém modelos.');
  }

  const seenIds = new Set();
  const validatedModels = catalogObj.models.map((raw) => {
    const model = validateModelEntry(raw);
    if (seenIds.has(model.id)) {
      throw createCatalogError('ERR_CATALOG_INVALID_SCHEMA', `Modelo duplicado no catálogo: "${model.id}".`);
    }
    seenIds.add(model.id);
    return model;
  });

  if (catalogObj.defaultModelId && !seenIds.has(catalogObj.defaultModelId)) {
    throw createCatalogError(
      'ERR_CATALOG_NAMESPACE_FORBIDDEN',
      `defaultModelId "${catalogObj.defaultModelId}" não existe no catálogo validado.`
    );
  }

  return {
    ...catalogObj,
    models: validatedModels
  };
}

function loadModelCatalog(customPath = DEFAULT_MODELS_CATALOG_PATH) {
  const raw = fs.readFileSync(customPath, 'utf-8');
  const parsed = JSON.parse(raw);
  return validateModelCatalog(parsed);
}

function validateRuntimeEntry(entry, allowedPrefixes = ALLOWED_RUNTIME_URL_PREFIXES) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw createCatalogError('ERR_RUNTIME_INVALID_SCHEMA', 'Entrada de runtime inválida.');
  }

  const urlStr = String(entry.url ?? '').trim();
  if (
    !urlStr ||
    /[\u0000-\u001f\u007f\\]/.test(urlStr) ||
    urlStr.includes('..') ||
    /%2e/i.test(urlStr) ||
    /%5c/i.test(urlStr)
  ) {
    throw createCatalogError(
      'ERR_RUNTIME_URL_FORBIDDEN',
      `URL de runtime contém caracteres proibidos ou traversal: "${urlStr}".`
    );
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(urlStr);
  } catch (_) {
    throw createCatalogError('ERR_RUNTIME_URL_FORBIDDEN', `URL de runtime malformada: "${urlStr}".`);
  }

  if (
    parsedUrl.protocol !== 'https:' ||
    parsedUrl.username ||
    parsedUrl.password ||
    parsedUrl.search ||
    parsedUrl.hash
  ) {
    throw createCatalogError(
      'ERR_RUNTIME_URL_FORBIDDEN',
      `URL de runtime deve ser HTTPS estrito sem credenciais, query string ou fragment: "${urlStr}".`
    );
  }

  const canonicalUrl = parsedUrl.toString();
  if (canonicalUrl.includes('..') || canonicalUrl.includes('\\')) {
    throw createCatalogError(
      'ERR_RUNTIME_URL_FORBIDDEN',
      `URL canônica de runtime inválida: "${canonicalUrl}".`
    );
  }

  const matchesPrefix = allowedPrefixes.some((prefix) => canonicalUrl.startsWith(prefix));
  if (!matchesPrefix) {
    throw createCatalogError(
      'ERR_RUNTIME_URL_FORBIDDEN',
      `URL de runtime fora da allowlist oficial: "${canonicalUrl}".`
    );
  }

  const archiveSha256 = String(entry.archiveSha256 ?? '').trim();
  if (!SHA256_HEX_RE.test(archiveSha256)) {
    throw createCatalogError('ERR_SHA256_MISMATCH', `archiveSha256 inválido para runtime "${entry.id}".`);
  }

  const binHash = String(entry.binarySha256 ?? '').trim();
  if (!SHA256_HEX_RE.test(binHash)) {
    throw createCatalogError('ERR_SHA256_MISMATCH', `binarySha256 obrigatório e inválido para runtime "${entry.id}".`);
  }

  const binPath = String(entry.binaryPathInArchive ?? '').trim();
  if (
    !binPath ||
    binPath.startsWith('/') ||
    binPath.startsWith('\\') ||
    binPath.includes('..') ||
    binPath.includes('\\') ||
    /^[a-zA-Z]:/.test(binPath)
  ) {
    throw createCatalogError(
      'ERR_RUNTIME_ARCHIVE_PATH_FORBIDDEN',
      `binaryPathInArchive inseguro para runtime "${entry.id}": "${binPath}".`
    );
  }

  return { ...entry, url: canonicalUrl, archiveSha256, binarySha256: binHash, binaryPathInArchive: binPath };
}

function validateRuntimesCatalog(runtimesObj) {
  if (!runtimesObj || typeof runtimesObj !== 'object' || Array.isArray(runtimesObj)) {
    throw createCatalogError('ERR_RUNTIME_INVALID_SCHEMA', 'Manifesto catalog/runtimes.json inválido.');
  }

  const prefixes = Array.isArray(runtimesObj.allowedReleaseUrlPrefixes) && runtimesObj.allowedReleaseUrlPrefixes.length > 0
    ? runtimesObj.allowedReleaseUrlPrefixes
    : ALLOWED_RUNTIME_URL_PREFIXES;

  for (const p of prefixes) {
    if (!ALLOWED_RUNTIME_URL_PREFIXES.includes(p)) {
      throw createCatalogError(
        'ERR_RUNTIME_URL_FORBIDDEN',
        `Prefixo de release não autorizado em catalog/runtimes.json: "${p}".`
      );
    }
  }

  if (!Array.isArray(runtimesObj.runtimes) || runtimesObj.runtimes.length === 0) {
    throw createCatalogError('ERR_RUNTIME_INVALID_SCHEMA', 'Manifesto catalog/runtimes.json sem entradas de runtime.');
  }

  const validatedRuntimes = runtimesObj.runtimes.map((entry) => validateRuntimeEntry(entry, prefixes));
  return {
    ...runtimesObj,
    allowedReleaseUrlPrefixes: [...prefixes],
    runtimes: validatedRuntimes
  };
}

function loadRuntimesCatalog(customPath = DEFAULT_RUNTIMES_CATALOG_PATH) {
  const raw = fs.readFileSync(customPath, 'utf-8');
  const parsed = JSON.parse(raw);
  return validateRuntimesCatalog(parsed);
}

/**
 * Enriquece as entradas do catálogo soberano `eriktonon/*` com status local read-only
 * (`installed`, `active`, `zeroCopyOllama`, `status`) consultando `$XDG_DATA_HOME/deepevil/models/`
 * e `~/.ollama/models/blobs/sha256-<digest>` sem gravar em disco.
 */
function enrichCatalogWithLocalStatus(catalogModels = [], options = {}) {
  const env = options.env || process.env;
  const paths = resolveAppPaths(env, options);
  const modelsDir = options.modelsDir || paths.modelsDir;
  const ollamaBlobsDirs = Array.isArray(options.ollamaBlobsDirs)
    ? options.ollamaBlobsDirs
    : options.ollamaBlobsDir
    ? [options.ollamaBlobsDir]
    : Array.isArray(paths.ollamaBlobsDirs) && paths.ollamaBlobsDirs.length > 0
    ? paths.ollamaBlobsDirs
    : [paths.ollamaBlobsDir];
  const activeModelId = String(options.activeModelId || '').trim();

  return catalogModels.map((entry) => {
    const digestGgufPath = path.join(modelsDir, `${entry.sha256}.gguf`);
    const namedGgufPath = path.join(modelsDir, entry.hfFallback.filename);

    let installed = false;
    let localPath = null;
    for (const candidate of [digestGgufPath, namedGgufPath]) {
      const st = lstatOrNull(candidate);
      if (st && st.isFile() && !st.isSymbolicLink()) {
        installed = true;
        localPath = candidate;
        break;
      }
    }

    let zeroCopyOllama = false;
    for (const blobsDir of ollamaBlobsDirs) {
      if (!blobsDir) continue;
      const ollamaBlobPath = path.join(blobsDir, `sha256-${entry.sha256}`);
      const blobStat = lstatOrNull(ollamaBlobPath);
      if (blobStat && blobStat.isFile() && !blobStat.isSymbolicLink() && blobStat.size === entry.sizeBytes) {
        try {
          fs.accessSync(ollamaBlobPath, fs.constants.R_OK);
          zeroCopyOllama = true;
          if (!localPath) {
            localPath = ollamaBlobPath;
          }
          break;
        } catch (_) {
          // Sem permissão de leitura neste diretório — tenta próximo candidato
        }
      }
    }

    const active = Boolean(activeModelId && activeModelId === entry.id);
    const status = active
      ? 'Active'
      : installed
      ? 'Installed'
      : zeroCopyOllama
      ? 'OllamaReusable'
      : 'NotInstalled';

    return {
      ...entry,
      installed,
      active,
      zeroCopyOllama,
      status,
      ...(localPath ? { localPath } : {})
    };
  });
}

module.exports = {
  REQUIRED_NAMESPACE,
  OCI_REPO_RE,
  OCI_TAG_RE,
  HF_REPO_RE,
  HF_FILENAME_RE,
  SHA256_HEX_RE,
  ALLOWED_RUNTIME_URL_PREFIXES,
  DEFAULT_MODELS_CATALOG_PATH,
  DEFAULT_RUNTIMES_CATALOG_PATH,
  isSovereignModelId,
  validateModelEntry,
  validateModelCatalog,
  loadModelCatalog,
  validateRuntimeEntry,
  validateRuntimesCatalog,
  loadRuntimesCatalog,
  enrichCatalogWithLocalStatus
};
