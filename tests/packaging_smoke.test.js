'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');

function readRel(relPath) {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

function sha256File(relPath) {
  const buf = fs.readFileSync(path.join(REPO_ROOT, relPath));
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function hasExecutable(cmd) {
  try {
    execFileSync('which', [cmd], { stdio: 'ignore' });
    return true;
  } catch (_) {
    return false;
  }
}

test('Arch PKGBUILD enforces AD-8 dependencies, zero collision, locked builds & non-SKIP SHA-256 policy', () => {
  const pkgbuild = readRel('packaging/arch/PKGBUILD');

  assert.match(pkgbuild, /^pkgname=deepevil$/m);
  assert.match(pkgbuild, /^pkgver=2\.0\.0$/m);
  assert.match(pkgbuild, /^pkgrel=1$/m);
  assert.match(pkgbuild, /^arch=\('x86_64'\)$/m);
  assert.match(pkgbuild, /^license=\('Apache-2\.0'\)$/m);

  // Required runtime dependencies and zero libayatana-appindicator
  assert.match(pkgbuild, /'nodejs>=22\.5'/);
  assert.match(pkgbuild, /'webkit2gtk-4\.1'/);
  assert.match(pkgbuild, /'gtk3'/);
  assert.match(pkgbuild, /'libsoup3'/);
  assert.doesNotMatch(pkgbuild, /libayatana-appindicator/i);

  // Optional llama.cpp and makedepends
  assert.match(pkgbuild, /'llama\.cpp: local GPU\/CPU llama-server runtime'/);
  assert.match(pkgbuild, /'rust'/);
  assert.match(pkgbuild, /'cargo'/);
  assert.match(pkgbuild, /'npm'/);
  assert.match(pkgbuild, /'pkgconf'/);

  // Reproducible build flags
  assert.match(pkgbuild, /npm ci --omit=dev --ignore-scripts/);
  assert.match(pkgbuild, /cargo build --release --locked/);

  // Install paths & zero collision with /usr/bin/deepevil
  assert.match(pkgbuild, /\/usr\/lib\/\$\{pkgname\}/);
  assert.match(pkgbuild, /\/usr\/bin\/deepevil-desktop/);
  assert.match(pkgbuild, /\/usr\/bin\/deepevil-server/);
  assert.doesNotMatch(pkgbuild, /\/usr\/bin\/deepevil["'\s]/);
  assert.match(pkgbuild, /\/usr\/lib\/systemd\/user\/deepevil-server\.service/);
  assert.match(pkgbuild, /\/usr\/share\/applications\/deepevil-desktop\.desktop/);
  assert.match(pkgbuild, /\/usr\/share\/icons\/hicolor\/scalable\/apps\/deepevil-desktop\.svg/);

  // No SKIP in sha256sums & local source files match exact SHA-256 digests
  const sumsMatch = pkgbuild.match(/sha256sums=\(([\s\S]*?)\)/);
  assert.ok(sumsMatch, 'sha256sums array must exist');
  assert.doesNotMatch(sumsMatch[1], /\bSKIP\b/);
  const desktopSha = sha256File('packaging/arch/deepevil-desktop.desktop');
  const serviceSha = sha256File('packaging/arch/deepevil-server.service');
  assert.ok(sumsMatch[1].includes(desktopSha), 'PKGBUILD sha256sums must include exact desktop file SHA-256');
  assert.ok(sumsMatch[1].includes(serviceSha), 'PKGBUILD sha256sums must include exact systemd service SHA-256');

  if (hasExecutable('makepkg')) {
    const srcinfo = execFileSync('makepkg', ['--printsrcinfo'], {
      cwd: path.join(REPO_ROOT, 'packaging', 'arch'),
      encoding: 'utf8'
    });
    assert.match(srcinfo, /pkgname = deepevil/);
    assert.match(srcinfo, /depends = nodejs>=22\.5/);
    assert.match(srcinfo, /depends = webkit2gtk-4\.1/);
    assert.doesNotMatch(srcinfo, /libayatana-appindicator/i);
  }
});

test('Arch systemd --user unit & desktop entry enforce hardening and clean v2.0 branding', () => {
  const unit = readRel('packaging/arch/deepevil-server.service');
  assert.match(unit, /^Type=simple$/m);
  assert.match(unit, /^Environment=NODE_ENV=production$/m);
  assert.match(unit, /^Environment=HOST=127\.0\.0\.1$/m);
  assert.match(unit, /^Environment=PORT=3000$/m);
  assert.match(unit, /^ExecStart=\/usr\/bin\/deepevil-server start$/m);
  assert.match(unit, /^UMask=0077$/m);
  assert.match(unit, /^NoNewPrivileges=true$/m);
  assert.match(unit, /^ProtectSystem=strict$/m);
  assert.match(unit, /^PrivateTmp=true$/m);
  assert.match(unit, /^RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX$/m);
  assert.match(unit, /^RestrictNamespaces=true$/m);
  assert.doesNotMatch(unit, /MemoryDenyWriteExecute\s*=\s*true/i, 'MDWE breaks Node.js V8 JIT');
  assert.doesNotMatch(unit, /Perplexity Local/i);

  const desktop = readRel('packaging/arch/deepevil-desktop.desktop');
  assert.match(desktop, /^Exec=\/usr\/bin\/deepevil-desktop$/m);
  assert.match(desktop, /^Icon=deepevil-desktop$/m);
  assert.match(desktop, /^Categories=Network;Utility;Science;$/m);
  assert.match(desktop, /^StartupWMClass=deepevil-desktop$/m);
  assert.doesNotMatch(desktop, /Perplexity Local/i);
});

test('Linux AppImage AppRun & build-appimage.sh enforce LD_LIBRARY_PATH restore, SHA-256 verification & <=80MiB gate', () => {
  const appRunPath = path.join(REPO_ROOT, 'packaging/appimage/AppRun');
  const builderPath = path.join(REPO_ROOT, 'packaging/appimage/build-appimage.sh');

  const appRunStat = fs.statSync(appRunPath);
  const builderStat = fs.statSync(builderPath);
  if (process.platform !== 'win32') {
    assert.ok((appRunStat.mode & 0o111) !== 0, 'AppRun must be executable');
    assert.ok((builderStat.mode & 0o111) !== 0, 'build-appimage.sh must be executable');
  }

  const appRun = fs.readFileSync(appRunPath, 'utf8');
  const saveIdx = appRun.indexOf('APPIMAGE_ORIG_LD_LIBRARY_PATH="${LD_LIBRARY_PATH:-}"');
  const modifyIdx = appRun.indexOf('export LD_LIBRARY_PATH=');
  assert.ok(saveIdx !== -1, 'AppRun must save APPIMAGE_ORIG_LD_LIBRARY_PATH');
  assert.ok(modifyIdx !== -1 && saveIdx < modifyIdx, 'AppRun must save APPIMAGE_ORIG_LD_LIBRARY_PATH BEFORE modifying LD_LIBRARY_PATH');
  assert.match(appRun, /exec "\$\{HERE\}\/usr\/bin\/deepevil-desktop"/);

  const builder = fs.readFileSync(builderPath, 'utf8');
  assert.match(builder, /MAX_APPIMAGE_BYTES=83886080/);
  assert.match(builder, /SHASUMS256\.txt/);
  assert.match(builder, /NODE_TARBALL_SHA256="[a-f0-9]{64}"/);
  assert.match(builder, /sha256sum -c/);
  assert.match(builder, /\.sha256/);

  if (hasExecutable('sh') && hasExecutable('bash')) {
    execFileSync('sh', ['-n', appRunPath]);
    execFileSync('bash', ['-n', builderPath]);
    const out = execFileSync(builderPath, ['--verify-only'], {
      cwd: REPO_ROOT,
      encoding: 'utf8'
    });
    assert.match(out, /\[APPIMAGE_VERIFY: PASS/);
  }
});

test('Hardened Dockerfile, docker-compose.yml & .dockerignore enforce zero C++ toolchain, digest pinning & opt-in profiles', () => {
  const dockerfile = readRel('Dockerfile');
  assert.match(
    dockerfile,
    /FROM node:22\.\d+(\.\d+)?-alpine\d+\.\d+@sha256:[a-f0-9]{64} AS deps/,
    'Dockerfile deps stage must pin Node 22 Alpine by exact manifest digest'
  );
  assert.match(
    dockerfile,
    /FROM node:22\.\d+(\.\d+)?-alpine\d+\.\d+@sha256:[a-f0-9]{64} AS runtime/,
    'Dockerfile runtime stage must pin Node 22 Alpine by exact manifest digest'
  );
  assert.doesNotMatch(dockerfile, /\b(python3|make|g\+\+|apk add)\b/, 'Dockerfile must NOT install C++ toolchain');
  assert.match(dockerfile, /npm ci --omit=dev --ignore-scripts/);
  assert.match(dockerfile, /DEEPEVIL_DATA_DIR=\/data/);
  assert.match(dockerfile, /DEEPEVIL_CONFIG_DIR=\/config/);
  assert.match(dockerfile, /QDRANT_ENABLED=false/);
  assert.match(dockerfile, /^USER node$/m);
  assert.match(dockerfile, /^VOLUME \["\/data", "\/config"\]$/m);
  assert.match(dockerfile, /HEALTHCHECK[\s\S]*http:\/\/127\.0\.0\.1:3000\/health/);
  assert.match(dockerfile, /DeepEvil v2\.0\.0/);
  assert.doesNotMatch(dockerfile, /Perplexity Local/i);
  assert.doesNotMatch(dockerfile, /public\/screenshots/);

  const compose = readRel('docker-compose.yml');
  assert.match(compose, /^\s{2}deepevil:$/m);
  assert.doesNotMatch(compose, /depends_on:/, 'Standalone default deepevil service must not depend on opt-in companions');
  assert.match(compose, /read_only: true/);
  assert.match(compose, /\/tmp:size=64m,noexec,nosuid/);
  assert.match(compose, /cap_drop:\s*\n\s*- ALL/);
  assert.match(compose, /no-new-privileges:true/);
  assert.match(compose, /deepevil_data:\/data/);
  assert.match(compose, /deepevil_config:\/config/);
  assert.match(compose, /profiles:\s*\n\s*- searxng/);
  assert.match(compose, /profiles:\s*\n\s*- qdrant/);
  assert.match(compose, /profiles:\s*\n\s*- legacy-ollama/);
  assert.doesNotMatch(compose, /:latest\b/);
  assert.doesNotMatch(compose, /Perplexity Local|perplexity_/i);

  const dockerignore = readRel('.dockerignore');
  const ignoreLines = dockerignore.split(/\r?\n/).map((l) => l.trim());
  for (const requiredEntry of [
    '.git',
    '.env',
    'data/',
    'node_modules',
    'src-tauri/target/',
    'public/screenshots/',
    '.pe-agents-ibm/',
    'tests/'
  ]) {
    const bare = requiredEntry.replace(/\/$/, '');
    assert.ok(
      ignoreLines.includes(requiredEntry) || ignoreLines.includes(bare) || ignoreLines.includes(`${bare}/`),
      `.dockerignore must block ${requiredEntry}`
    );
  }
});

test('GitLab CI enforces pull_policy on every image, zero C++ apk installs & fail-closed audits', () => {
  const gitlab = readRel('.gitlab-ci.yml');

  // Every `image:` block must specify `pull_policy: [if-not-present, always]`
  const imageBlocks = [...gitlab.matchAll(/^[ \t]*image:\s*\n([ \t]+.+\n)+/gm)];
  assert.ok(imageBlocks.length >= 4, 'Expected default + rust + docker + alpine image definitions');
  for (const match of imageBlocks) {
    assert.match(
      match[0],
      /pull_policy:\s*\[if-not-present,\s*always\]/,
      `Missing pull_policy on image block:\n${match[0]}`
    );
  }

  // Zero python3/make/g++ in Node jobs
  assert.doesNotMatch(gitlab, /apk add[^\n]*(python3|make|g\+\+)/);

  // Required stages & gates
  for (const stage of ['validate', 'test', 'security', 'build', 'deploy']) {
    assert.match(gitlab, new RegExp(`^\\s*- ${stage}$`, 'm'));
  }
  assert.match(gitlab, /node --check/);
  assert.match(gitlab, /cargo check/);
  assert.match(gitlab, /npm test/);
  assert.match(gitlab, /cargo clippy[^\n]*-- -D warnings/);
  assert.match(gitlab, /cargo test/);
  assert.match(gitlab, /npm audit --omit=dev --audit-level=high\s*$/m);
  assert.doesNotMatch(gitlab, /npm audit[^\n]*\|\|\s*true/, 'npm audit must fail closed without || true');
  assert.match(gitlab, /cargo audit[^\n]*--deny warnings/);
  assert.match(gitlab, /docker build/);
  assert.match(gitlab, /83886080/);
});

test('GitHub Actions CI enforces least-privilege permissions, 40-char SHA pinning & multi-OS Tauri v2 release matrix', () => {
  const gh = readRel('.github/workflows/ci-release.yml');

  // Top-level permissions must be read-only
  assert.match(gh, /^permissions:\s*\n\s{2}contents: read$/m);

  // `contents: write` may appear ONLY once in non-comment YAML (inside tag-gated publish-release)
  const nonCommentGh = gh
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
  const writeMatches = nonCommentGh.match(/contents:\s*write/g) || [];
  assert.equal(writeMatches.length, 1, 'contents: write must be scoped strictly to publish-release');
  assert.match(
    gh,
    /publish-release:[\s\S]*if:\s*startsWith\(github\.ref,\s*'refs\/tags\/v'\)[\s\S]*permissions:\s*\n\s+contents:\s*write/
  );

  // Every single `uses:` action must be pinned by exact 40-char commit SHA
  const usesLines = [...gh.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)].map((m) => m[1]);
  assert.ok(usesLines.length >= 10, 'Expected pinned third-party GitHub Actions');
  for (const actionRef of usesLines) {
    assert.match(
      actionRef,
      /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[a-f0-9]{40}$/,
      `GitHub Action MUST be pinned to a 40-char commit SHA, got: ${actionRef}`
    );
  }

  // Required checks, audits & multi-OS matrix
  assert.match(gh, /npm audit --omit=dev --audit-level=high\s*$/m);
  assert.doesNotMatch(gh, /npm audit[^\n]*\|\|\s*true/);
  assert.match(gh, /cargo audit[^\n]*--deny warnings/);
  assert.match(gh, /ubuntu-22\.04/);
  assert.match(gh, /windows-latest/);
  assert.match(gh, /macos-15/);
  assert.match(gh, /\.AppImage/);
  assert.match(gh, /bundles:\s*deb/);
  assert.match(gh, /bundles:\s*msi/);
  assert.match(gh, /bundles:\s*dmg/);
  assert.match(gh, /83886080/);
  assert.match(gh, /SHA256SUMS\.txt/);
  assert.doesNotMatch(gh, /libayatana-appindicator/i);
});

test('Packaging & CI files contain zero hardcoded private LAN IPs or leaked credentials', () => {
  const files = [
    'packaging/arch/PKGBUILD',
    'packaging/arch/deepevil-desktop.desktop',
    'packaging/arch/deepevil-server.service',
    'packaging/appimage/AppRun',
    'packaging/appimage/build-appimage.sh',
    'Dockerfile',
    'docker-compose.yml',
    '.dockerignore',
    '.gitlab-ci.yml',
    '.github/workflows/ci-release.yml'
  ];

  const concreteLanIp = /\b192\.168\.\d+\.\d+\b/g;
  const secretPattern = /(sk-ant-[A-Za-z0-9_-]{10,}|sk-proj-[A-Za-z0-9_-]{10,}|ghp_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{15,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/;

  for (const rel of files) {
    const content = readRel(rel);
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.includes('192.168.0.0/16') || line.includes('192\\.168\\.')) {
        continue;
      }
      assert.doesNotMatch(
        line,
        concreteLanIp,
        `Hardcoded LAN IP found in ${rel}:${i + 1}: ${line}`
      );
      assert.doesNotMatch(
        line,
        secretPattern,
        `Leaked credential pattern found in ${rel}:${i + 1}`
      );
    }
  }
});
