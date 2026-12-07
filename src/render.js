'use strict';

const crypto = require('node:crypto');
const { Marked } = require('marked');
const { sanitizeCitations } = require('./llm');
const { escapeHtml, safeHttpUrl } = require('./security');
const {
  DEFAULT_UI_LANG,
  SUPPORTED_UI_LANGUAGES,
  normalizeUiLang,
  t,
  formatRelativeTime: formatRelativeTimeI18n
} = require('../public/i18n');

/**
 * Folha de estilos estática para o <iframe sandbox="" srcdoc="..."> do Split-View Source Reader.
 * O hash SHA-256 exato desta string é incluído no cabeçalho CSP `style-src` de `src/server.js`,
 * eliminando completamente `'unsafe-inline'` mantendo estilização Graphite Sovereign Dark isolada.
 */
const READER_SANDBOX_CSS = [
  ':root{color-scheme:dark}',
  'html,body{margin:0;padding:0;background:#0e0e11;color:#f5f5f7;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;font-size:15px;line-height:1.7;-webkit-font-smoothing:antialiased}',
  'main{padding:20px 22px 32px;max-width:68ch;margin:0 auto}',
  'h2,h3,h4{color:#f5f5f7;letter-spacing:-0.02em;line-height:1.3;margin:1.3em 0 0.55em}',
  'h2{font-size:1.15rem}h3{font-size:1.02rem}h4{font-size:0.95rem}',
  'p{margin:0 0 0.95em;color:#e4e4ec}',
  'ul,ol{margin:0 0 1em;padding-left:1.35em;color:#e4e4ec}li{margin:0.3em 0}',
  'blockquote{margin:1em 0;padding:10px 14px;border-left:3px solid #c99e56;background:#141418;color:#d0d0dc;border-radius:0 8px 8px 0}',
  'pre{margin:1em 0;padding:12px 14px;background:#0a0a0c;border:1px solid #23232b;border-radius:8px;overflow-x:auto;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13px;line-height:1.55;color:#e8e8ee}',
  'code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:0.88em;background:#1b1b21;padding:1px 5px;border-radius:4px;color:#e2c07d}',
  'pre code{background:transparent;padding:0;color:inherit}',
  'a{color:#7da4e0;text-decoration:underline;text-underline-offset:3px;word-break:break-word}',
  'a:hover{color:#a8c5f0}',
  'strong{color:#ffffff;font-weight:650}',
  '.reader-empty{color:#9ea0b0;font-style:italic}'
].join('');

const READER_SANDBOX_STYLE_CSP_HASH = `sha256-${crypto
  .createHash('sha256')
  .update(READER_SANDBOX_CSS, 'utf8')
  .digest('base64')}`;

function buildReaderSandboxSrcdoc(sanitizedExcerptHtml, title = '', uiLang = DEFAULT_UI_LANG) {
  const lang = normalizeUiLang(uiLang);
  const safeTitle = escapeHtml(String(title || t(lang, 'sources_verified_title_fallback')));
  const bodyContent = String(sanitizedExcerptHtml || '').trim() ||
    `<p class="reader-empty">${escapeHtml(t(lang, 'reader_empty'))}</p>`;
  return `<!DOCTYPE html><html lang="${escapeHtml(lang)}"><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src '${READER_SANDBOX_STYLE_CSP_HASH}'; base-uri 'none'; form-action 'none'"><title>${safeTitle}</title><style>${READER_SANDBOX_CSS}</style></head><body><main>${bodyContent}</main></body></html>`;
}

const POLE_PREFIX_REGEX = /^\[(?:(?:🇺🇸|🇨🇳|🇩🇪|🇯🇵|🇰🇷|🇷🇺|🇧🇷|🌍)\s*)?([A-Z]{2})\]\s*/;

const SUPPORTED_SEARCH_LANGUAGES = SUPPORTED_UI_LANGUAGES.map((item) => ({
  code: item.code,
  shortLabel: item.shortLabel,
  label: item.label
}));

/**
 * Renderiza o wordmark "DeepEvil" com direção Obsidian Editorial Técnico
 * (mantendo os spans semânticos compatíveis com a suíte de testes, estilizados
 * via CSS com tinta editorial neutra + acento Cobalt técnico, sem arco-íris).
 */
function renderDeepEvilLogo(sizeClass = 'logo-md') {
  return `<span class="deepevil-wordmark ${escapeHtml(sizeClass)}" aria-label="DeepEvil"><span class="g-blue">D</span><span class="g-red">e</span><span class="g-yellow">e</span><span class="g-blue">p</span><span class="g-green">E</span><span class="g-red">v</span><span class="g-yellow">i</span><span class="g-blue">l</span></span>`;
}

/**
 * Renderiza o monograma geométrico "D" em estética Graphite Dark Sóbria com
 * os 4 quadrantes minerais dessaturados (homenagem Google-Dark com sobriedade).
 */
function renderDeepEvilDIcon(size = 20, clipId = 'deepevil-d-clip') {
  const safeId = escapeHtml(clipId);
  const s = Number(size) || 20;
  return `
    <svg width="${s}" height="${s}" viewBox="0 0 64 64" fill="none" aria-hidden="true" class="deepevil-d-icon" data-icon-id="${safeId}">
      <defs>
        <clipPath id="${safeId}">
          <path fill-rule="evenodd" d="M 14 10 H 32 A 22 22 0 0 1 54 32 A 22 22 0 0 1 32 54 H 14 Z M 24 20 H 32 A 12 12 0 0 1 44 32 A 12 12 0 0 1 32 44 H 24 Z" />
        </clipPath>
      </defs>
      <rect x="2" y="2" width="60" height="60" rx="14" fill="#121216" stroke="#2d2d37" stroke-width="2.5" />
      <g clip-path="url(#${safeId})">
        <polygon fill="#de7368" points="6,4 60,4 52,18 32,32 6,11" />
        <polygon fill="#e2b354" points="6,11 32,32 6,53" />
        <polygon fill="#69b385" points="6,53 32,32 52,46 60,60 6,60" />
        <polygon fill="#7da4e0" points="32,32 52,18 62,18 62,46 52,46" />
      </g>
    </svg>
  `.trim();
}

function formatShortDomain(domain = '') {
  return String(domain || '')
    .trim()
    .replace(/^www\./i, '')
    .slice(0, 28);
}

/**
 * Extrai código ISO limpo do polo (US, CN, DE, JP, KR, RU, BR) e remove prefixos "[🇺🇸 US]"
 * duplicados do título exibido para evitar bandeiras quebradas no Windows ("US US").
 */
function parseSourcePoleAndTitle(rawTitle = '', countryPole = '') {
  const formattedTitle = String(rawTitle || '').replace(
    /\$([^$\n]{1,80})\$/g,
    (_, m) => formatLatexMathInline(m)
  );
  const match = formattedTitle.match(POLE_PREFIX_REGEX);
  const rawPole = match ? match[1] : String(countryPole || '').trim().toUpperCase();
  const iso = /^[A-Z]{2}$/.test(rawPole) ? rawPole : '';
  const cleanTitle = match ? formattedTitle.slice(match[0].length).trim() : formattedTitle.trim();
  return {
    iso,
    rawTitle: formattedTitle,
    cleanTitle: cleanTitle || formattedTitle.trim()
  };
}

function formatRelativeTime(dateStr, uiLang = DEFAULT_UI_LANG) {
  return formatRelativeTimeI18n(dateStr, uiLang);
}

function formatLatexMathInline(rawLatex) {
  return String(rawLatex || '')
    .replace(/\\(?:cM|mathcal\{M\})/g, '𝓜')
    .replace(/\\(?:PP|mathbb\{P\})/g, 'ℙ')
    .replace(/\\mathbb\{R\}/g, 'ℝ')
    .replace(/\\mathbb\{Z\}/g, 'ℤ')
    .replace(/\\mathbb\{N\}/g, 'ℕ')
    .replace(/\\mathbb\{C\}/g, 'ℂ')
    .replace(/\\to\b/g, '→')
    .replace(/\\in\b/g, '∈')
    .replace(/\\le(?:q)?\b/g, '≤')
    .replace(/\\ge(?:q)?\b/g, '≥')
    .replace(/\\neq\b/g, '≠')
    .replace(/\\approx\b/g, '≈')
    .replace(/\\times\b/g, '×')
    .replace(/\\infty\b/g, '∞')
    .replace(/\\alpha\b/g, 'α')
    .replace(/\\beta\b/g, 'β')
    .replace(/\\gamma\b/g, 'γ')
    .replace(/\\delta\b/g, 'δ')
    .replace(/\\lambda\b/g, 'λ')
    .replace(/\\sigma\b/g, 'σ')
    .replace(/\\omega\b/g, 'ω')
    .replace(/\\\{/g, '{')
    .replace(/\\\}/g, '}')
    .replace(/\^\{([^}]+)\}/g, '^($1)')
    .replace(/_\{([^}]+)\}/g, '_($1)');
}

/**
 * Fecha virtualmente code fences (``` ou ~~~) que ainda estão abertos durante streaming SSE,
 * evitando lixo visual e saltos de layout (CLS) enquanto o modelo transmite um bloco de código.
 */
function closeUnbalancedFences(markdown) {
  const lines = String(markdown || '').replace(/\r\n/g, '\n').split('\n');
  let openFence = null;

  for (const line of lines) {
    const match = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
    if (!match) continue;
    const marker = match[1];
    const rest = match[2] || '';
    if (!openFence) {
      openFence = { char: marker[0], len: marker.length };
    } else if (marker[0] === openFence.char && marker.length >= openFence.len && rest.trim() === '') {
      openFence = null;
    }
  }

  if (openFence) {
    return `${lines.join('\n')}\n${openFence.char.repeat(openFence.len)}`;
  }
  return lines.join('\n');
}

/**
 * Renderiza a faixa horizontal superior de cards de fontes (Sources Strip)
 * logo acima da síntese, conectada às notas de rodapé (#source-{turnId}-{idx}).
 */
function renderTopSourcesStrip(turnId, sources = [], uiLang = DEFAULT_UI_LANG) {
  if (!Array.isArray(sources) || sources.length === 0) {
    return '';
  }
  const lang = normalizeUiLang(uiLang);

  const cardsHtml = sources
    .map((src, i) => {
      const idx = src.citationIndex ?? src.citation_index ?? i + 1;
      const shortHost = formatShortDomain(src.domain);
      const { iso, rawTitle, cleanTitle } = parseSourcePoleAndTitle(src.title, src.countryPole);
      const origHint = src.originalTitle && src.originalTitle !== rawTitle ? ` | Original: ${src.originalTitle}` : '';
      const poleClass = iso ? `pole-${iso.toLowerCase()}` : 'pole-neutral';
      const polePillHtml = iso
        ? `<span class="top-source-pole-tag pole-pill ${poleClass}" data-pole="${escapeHtml(iso)}">${escapeHtml(iso)}</span>`
        : '';
      const dbSourceId = Number(src.id);
      const dbSourceAttr = Number.isInteger(dbSourceId) && dbSourceId > 0
        ? ` data-db-source-id="${dbSourceId}"`
        : '';

      return `
        <a
          href="#source-${turnId}-${idx}"
          class="top-source-card ${poleClass}"
          data-source-id="source-${turnId}-${idx}"${dbSourceAttr}
          title="${escapeHtml(`[${idx}] ${rawTitle} (${src.domain || ''})${origHint}`)}"
        >
          <span class="top-source-card-head">
            <span class="top-source-badge tabular-nums">${idx}</span>
            ${polePillHtml}
            <span class="top-source-domain">${escapeHtml(shortHost)}</span>
          </span>
          <span class="top-source-title">${escapeHtml(cleanTitle)}</span>
        </a>
      `;
    })
    .join('');

  return `
    <div class="top-sources-strip" aria-label="${escapeHtml(t(lang, 'sources_strip_aria'))}">
      <div class="top-sources-header">
        <span class="top-sources-label">${escapeHtml(t(lang, 'sources_verified'))} <span class="top-sources-count tabular-nums">${sources.length}</span></span>
        <span class="top-sources-sub">${escapeHtml(t(lang, 'sources_click_hint'))}</span>
      </div>
      <div class="top-sources-grid">
        ${cardsHtml}
      </div>
    </div>
  `;
}

/**
 * Renderiza um esqueleto shimmer editorial enquanto o primeiro token ainda não chegou (TTFT).
 */
function renderAnswerSkeleton(uiLang = DEFAULT_UI_LANG) {
  const lang = normalizeUiLang(uiLang);
  return `
    <div class="answer-skeleton" aria-hidden="true">
      <div class="skeleton-header">
        <span class="skeleton-pulse-dot"></span>
        <span class="skeleton-caption">${escapeHtml(t(lang, 'skeleton_caption'))}</span>
      </div>
      <div class="skeleton-line skeleton-line-heading"></div>
      <div class="skeleton-line skeleton-line-full"></div>
      <div class="skeleton-line skeleton-line-lg"></div>
      <div class="skeleton-line skeleton-line-md"></div>
      <div class="skeleton-line skeleton-line-sm"></div>
    </div>
  `.trim();
}

/**
 * Substitui expressões matemáticas inline ($...$) e citações numéricas [1][2]
 * apenas sobre nós de texto fora de `<code>` e `<pre>`.
 */
function injectMathAndCitationsIntoText(escapedText, turnId, validSourcesMap, seenFirstRef, uiLang = DEFAULT_UI_LANG) {
  const lang = normalizeUiLang(uiLang);
  let out = String(escapedText || '');

  // Expressões matemáticas inline $...$
  out = out.replace(/\$([^$\n]{1,80})\$/g, (_, mathBody) => {
    return `<code class="inline-code math-inline">${formatLatexMathInline(mathBody)}</code>`;
  });

  // Citações [1][2] -> Badge numérico compacto [1] + Popover Flutuante WCAG 1.4.13
  out = out.replace(/\[(\d+)\]/g, (_full, numStr) => {
    const idx = Number(numStr);
    const src = validSourcesMap.get(idx);
    if (!src) {
      return '';
    }
    const refIdAttr = !seenFirstRef.has(idx) ? ` id="cite-ref-${turnId}-${idx}"` : '';
    seenFirstRef.add(idx);

    const shortHost = formatShortDomain(src.domain);
    const { iso, cleanTitle } = parseSourcePoleAndTitle(src.title || src.domain || '', src.countryPole);
    const safeSrcUrl = safeHttpUrl(src.url);
    const tooltip = `[${idx}] ${cleanTitle} — ${src.domain || ''}`;
    const hostHiddenSpan = shortHost ? `<span class="citation-host">${escapeHtml(shortHost)}</span>` : '';
    const snippetRaw = String(src.excerpt || '').replace(/\s+/g, ' ').trim();
    const snippetPreview = snippetRaw.slice(0, 175);
    const hasMoreSnippet = snippetRaw.length > 175;
    const polePill = iso
      ? `<span class="pole-pill pole-${escapeHtml(iso.toLowerCase())}">${escapeHtml(iso)}</span>`
      : '';
    const openUrlHtml = safeSrcUrl !== '#'
      ? `<a href="${escapeHtml(safeSrcUrl)}" target="_blank" rel="noopener noreferrer" class="citation-popover-open">${escapeHtml(t(lang, 'sources_open_external'))}</a>`
      : '';
    const dbSourceId = Number(src.id);
    const dbSourceAttr = Number.isInteger(dbSourceId) && dbSourceId > 0
      ? ` data-db-source-id="${dbSourceId}"`
      : '';

    const popoverHtml = `<span class="citation-popover" role="dialog" aria-label="${escapeHtml(t(lang, 'sources_preview_aria', { idx }))}" aria-hidden="true" data-citation-popover="${turnId}-${idx}" hx-disable><span class="citation-popover-head"><span class="citation-popover-badge tabular-nums">[${idx}]</span>${polePill}<span class="citation-popover-domain">${escapeHtml(src.domain || '')}</span></span><span class="citation-popover-title">${escapeHtml(cleanTitle)}</span>${snippetPreview ? `<span class="citation-popover-excerpt">${escapeHtml(snippetPreview)}${hasMoreSnippet ? '…' : ''}</span>` : ''}${openUrlHtml}</span>`;

    return `<sup class="footnote-ref"><a href="#source-${turnId}-${idx}"${refIdAttr} class="citation-link" data-source-id="source-${turnId}-${idx}"${dbSourceAttr} aria-label="${escapeHtml(t(lang, 'sources_cite_aria', { idx, title: cleanTitle }))}" title="${escapeHtml(tooltip)}">[${idx}]${hostHiddenSpan}</a>${popoverHtml}</sup>`;
  });

  return out;
}

/**
 * Converte Markdown da resposta do LLM em HTML seguro usando `marked` com renderer
 * customizado (XSS zero, safeHttpUrl, code fences abertos em streaming, tabelas acessíveis,
 * inline code protegido e citações numéricas compactas com popover flutuante).
 */
function renderAnswerMarkdownWithFootnotes(markdownText, turnId, sources = [], options = {}) {
  const uiLang = normalizeUiLang(typeof options === 'string' ? options : options?.uiLang);
  const validSourcesMap = new Map();
  for (let i = 0; i < sources.length; i++) {
    const src = sources[i];
    const cIdx = Number(src?.citationIndex ?? src?.citation_index ?? i + 1);
    if (src && Number.isInteger(cIdx) && cIdx >= 1) {
      validSourcesMap.set(cIdx, { ...src, citationIndex: cIdx });
    }
  }

  const sanitizedMd = sanitizeCitations(markdownText || '', validSourcesMap.size);
  const topStripHtml = renderTopSourcesStrip(turnId, sources, uiLang);

  if (!sanitizedMd.trim()) {
    return `${topStripHtml}\n${renderAnswerSkeleton(uiLang)}`.trim();
  }

  // Normaliza cabeçalhos redundantes do LLM e fecha code fences abertos durante streaming
  const cleanedMd = closeUnbalancedFences(
    sanitizedMd
      .replace(/\r\n/g, '\n')
      .replace(
        /^\s*(?:\*\*|#+\s*)?(?:Lead Executivo|S[íi]ntese Executiva|Resumen Ejecutivo|Executive Summary)(?:\*\*)?[:\s—-]*\n+/i,
        ''
      )
  );

  const seenFirstRef = new Set();

  const mdEngine = new Marked({
    gfm: true,
    breaks: false,
    pedantic: false
  });

  mdEngine.use({
    tokenizer: {
      // Impede que linhas "[1]: https://..." do LLM sequestrem as citações [1] verificadas
      def() {
        return undefined;
      }
    },
    renderer: {
      html({ text }) {
        return escapeHtml(text || '');
      },

      code({ text, lang }) {
        const cleanLang = String(lang || '')
          .trim()
          .split(/\s+/)[0]
          .replace(/[^a-zA-Z0-9_+#.-]/g, '')
          .slice(0, 24);
        const langLabel = cleanLang || t(uiLang, 'code_default_lang');
        const langAttr = cleanLang ? ` data-lang="${escapeHtml(cleanLang)}"` : '';
        const codeText = String(text || '').replace(/\n$/, '');
        const copyCodeLabel = t(uiLang, 'code_copy');

        return `
          <div class="code-block-wrap">
            <div class="code-block-header">
              <span class="code-block-lang">${escapeHtml(langLabel)}</span>
              <button type="button" class="code-copy-btn" data-copy-code="1" aria-label="${escapeHtml(copyCodeLabel)}">${escapeHtml(copyCodeLabel)}</button>
            </div>
            <pre class="code-block"${langAttr}><code>${escapeHtml(codeText)}</code></pre>
          </div>
        `.trim();
      },

      codespan({ text }) {
        return `<code class="inline-code">${escapeHtml(text || '')}</code>`;
      },

      heading({ tokens, depth }) {
        const level = Math.min(Number(depth || 1) + 2, 6);
        const content = this.parser.parseInline(tokens);
        return `<h${level} class="answer-heading">${content}</h${level}>\n`;
      },

      paragraph({ tokens }) {
        const content = this.parser.parseInline(tokens);
        return `<p class="answer-paragraph">${content}</p>\n`;
      },

      blockquote({ tokens }) {
        const content = this.parser.parse(tokens);
        return `<blockquote class="answer-blockquote">${content}</blockquote>\n`;
      },

      hr() {
        return '<hr class="answer-hr">\n';
      },

      list(token) {
        const tag = token.ordered ? 'ol' : 'ul';
        const startAttr = token.ordered && token.start && token.start !== 1 ? ` start="${Number(token.start)}"` : '';
        const cls = token.ordered ? 'answer-list answer-list-ordered' : 'answer-list';
        let body = '';
        for (let i = 0; i < token.items.length; i++) {
          body += this.listitem(token.items[i]);
        }
        return `<${tag} class="${cls}"${startAttr}>\n${body}</${tag}>\n`;
      },

      listitem(item) {
        let content = '';
        if (item.task) {
          const checkbox = `<input type="checkbox" class="answer-task-checkbox" disabled${item.checked ? ' checked' : ''} aria-label="${escapeHtml(t(uiLang, 'task_item_aria'))}"> `;
          if (item.loose && item.tokens.length > 0 && item.tokens[0].type === 'paragraph') {
            content = checkbox + this.parser.parse(item.tokens);
          } else {
            content = checkbox + this.parser.parse(item.tokens);
          }
        } else {
          content = this.parser.parse(item.tokens);
        }
        return `<li>${content}</li>\n`;
      },

      table(token) {
        let headerCells = '';
        for (let i = 0; i < token.header.length; i++) {
          headerCells += this.tablecell(token.header[i]);
        }
        const thead = `<thead><tr>${headerCells}</tr></thead>`;

        let bodyRows = '';
        for (let r = 0; r < token.rows.length; r++) {
          let rowCells = '';
          for (let c = 0; c < token.rows[r].length; c++) {
            rowCells += this.tablecell(token.rows[r][c]);
          }
          bodyRows += `<tr>${rowCells}</tr>`;
        }
        const tbody = bodyRows ? `<tbody>${bodyRows}</tbody>` : '';

        return `<div class="answer-table-wrap" role="region" aria-label="${escapeHtml(t(uiLang, 'table_aria'))}" tabindex="0"><table class="answer-table">${thead}${tbody}</table></div>\n`;
      },

      tablecell(cell) {
        const content = this.parser.parseInline(cell.tokens);
        const alignClassAttr = cell.align && ['left', 'center', 'right'].includes(cell.align)
          ? ` class="align-${cell.align}"`
          : '';
        if (cell.header) {
          return `<th scope="col"${alignClassAttr}>${content}</th>`;
        }
        return `<td${alignClassAttr}>${content}</td>`;
      },

      link({ href, title, text, tokens, autolink }) {
        const label = autolink ? escapeHtml(text || href || '') : this.parser.parseInline(tokens || []);
        const rawHref = String(href || '').trim();
        const isInternalAnchor = /^#[a-zA-Z0-9_-]+$/.test(rawHref);
        const safeHref = isInternalAnchor ? rawHref : safeHttpUrl(rawHref);
        if (!isInternalAnchor && safeHref === '#') {
          return `<span class="answer-blocked-link">${label}</span>`;
        }
        const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
        if (isInternalAnchor) {
          return `<a href="${escapeHtml(safeHref)}"${titleAttr} class="answer-inline-link">${label}</a>`;
        }
        return `<a href="${escapeHtml(safeHref)}" target="_blank" rel="noopener noreferrer"${titleAttr} class="answer-inline-link">${label}</a>`;
      },

      image({ href, text }) {
        const safeHref = safeHttpUrl(href);
        const altLabel = escapeHtml(text || t(uiLang, 'image_fallback_alt'));
        if (safeHref === '#') {
          return `<span class="answer-blocked-link">${altLabel}</span>`;
        }
        return `<a href="${escapeHtml(safeHref)}" target="_blank" rel="noopener noreferrer" class="answer-inline-link">${altLabel}</a>`;
      },

      text(token) {
        if (token.tokens && token.tokens.length > 0) {
          return this.parser.parseInline(token.tokens);
        }
        const safeText = token.escaped ? String(token.text || '') : escapeHtml(token.text || '');
        return injectMathAndCitationsIntoText(safeText, turnId, validSourcesMap, seenFirstRef, uiLang);
      }
    }
  });

  const bodyHtml = String(mdEngine.parse(cleanedMd) || '').trim();
  return `${topStripHtml}\n<div class="answer-prose-content" id="answer-prose-${turnId}" hx-disable>${bodyHtml}</div>`.trim();
}

/**
 * Extrai entidades técnicas, cabeçalhos e subtópicos reais das fontes e do Markdown
 * para gerar perguntas de acompanhamento (Follow-up) específicas ao conteúdo.
 */
function extractKeyConceptsFromTurn(sources = [], answerMarkdown = '', question = '') {
  const concepts = [];
  const lowerQuestion = String(question || '').toLowerCase();
  const seen = new Set();

  const addCandidate = (raw) => {
    const clean = String(raw || '')
      .replace(/\[(\d+)\]/g, '')
      .replace(/[*`#_>|~]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (clean.length < 4 || clean.length > 52) return;
    const key = clean.toLowerCase();
    if (seen.has(key) || key === lowerQuestion) return;
    if (/^(fontes|conclusão|resumo|introdução|visão geral|overview|summary|referências)$/i.test(clean)) return;
    seen.add(key);
    concepts.push(clean);
  };

  // 1. Cabeçalhos ## da resposta gerada
  const headingMatches = String(answerMarkdown || '').matchAll(/^#{2,4}\s+([^\n]+)/gm);
  for (const m of headingMatches) {
    addCandidate(m[1]);
    if (concepts.length >= 3) break;
  }

  // 2. Termos destacados em **negrito** ou `código` na resposta ou nos trechos das fontes
  const boldMatches = String(answerMarkdown || '').matchAll(/\*\*([^*]{4,42})\*\*|`([^`]{3,38})`/g);
  for (const m of boldMatches) {
    addCandidate(m[1] || m[2]);
    if (concepts.length >= 5) break;
  }

  // 3. Títulos limpos das fontes extraídas
  for (const s of sources) {
    if (!s?.title) continue;
    const { cleanTitle } = parseSourcePoleAndTitle(s.title, s.countryPole);
    const shortTitle = cleanTitle.split(/\s+[-—|:]\s+/)[0].trim();
    addCandidate(shortTitle);
    if (concepts.length >= 6) break;
  }

  return concepts;
}

/**
 * Gera perguntas de acompanhamento (Follow-up) dinâmicas orientadas ao conteúdo real
 * das fontes e seções extraídas no idioma da consulta.
 */
function buildContextualFollowUps(question = '', sources = [], answerMarkdown = '', uiLang = DEFAULT_UI_LANG) {
  const lang = normalizeUiLang(uiLang);
  const q = String(question || '').trim();
  const lowerQ = q.toLowerCase();
  const hasSpanishMarkers =
    /\b(septiembre|qué|cómo|cuáles|atentado|español|historia|cuándo|dónde|por qué)\b/i.test(lowerQ) ||
    sources.some((s) => /\b(espanol|elpais|bbc\.com\/mundo|infobae|rtve)\b/i.test(String(s.url || '')));
  const hasPortugueseMarkers =
    /\b(como|quais|qual|por que|porque|diferença|funciona|graus|brasil|português|técnico)\b/i.test(lowerQ) ||
    /[ãõç]/i.test(lowerQ);
  const hasEnglishMarkers =
    /\b(what|how|why|when|where|architecture|performance|explained|between|which|does)\b/i.test(lowerQ);

  const isSpanish = hasSpanishMarkers || (!hasEnglishMarkers && !hasPortugueseMarkers && lang === 'es');
  const isPortuguese = !isSpanish && (hasPortugueseMarkers || (!hasEnglishMarkers && lang === 'pt-BR'));

  const fallbackTopic = isSpanish ? 'este tema' : isPortuguese ? 'este tema' : 'this topic';
  const topic = q.length > 58 ? `${q.slice(0, 55).trim()}…` : (q || fallbackTopic);
  const concepts = extractKeyConceptsFromTurn(sources, answerMarkdown, q);
  const c1 = concepts[0] || null;
  const c2 = concepts[1] || null;
  const c3 = concepts[2] || null;

  if (isSpanish) {
    return [
      c1
        ? `¿Cómo se relaciona "${c1}" con el desarrollo y las consecuencias de ${topic}?`
        : `¿Cuáles fueron las consecuencias políticas y de seguridad a largo plazo de ${topic}?`,
      c2
        ? `¿Qué detalles clave aportan las fuentes verificadas sobre ${c2}?`
        : `¿Cuál es la cronología detallada y los hechos clave verificados sobre ${topic}?`,
      c3
        ? `¿Qué impacto técnico o histórico tuvo ${c3} según los documentos extraídos?`
        : `¿Qué investigaciones oficiales y medidas se tomaron tras ${topic}?`,
      `¿Cómo impactó ${topic} en la geopolítica y la regulación internacional?`
    ];
  }

  if (isPortuguese) {
    return [
      c1
        ? `Como "${c1}" funciona na prática dentro do contexto de ${topic}?`
        : `Quais são os detalhes técnicos mais críticos e a cronologia completa sobre ${topic}?`,
      c2
        ? `Quais são os mecanismos internos e casos de uso de ${c2}?`
        : `Quais foram as consequências práticas e o impacto de longo prazo de ${topic}?`,
      c3
        ? `Como as fontes extraídas detalham o papel de ${c3}?`
        : `Como as diferentes fontes extraídas comparam as causas e desdobramentos de ${topic}?`,
      `Quais pontos de atenção, falhas ou vulnerabilidades existem em torno de ${topic}?`
    ];
  }

  return [
    c1
      ? `How does ${c1} impact the architecture and behavior of ${topic}?`
      : `What are the key architectural trade-offs and edge cases of ${topic}?`,
    c2
      ? `Can you provide a deep-dive technical breakdown of ${c2}?`
      : `How does ${topic} compare in real-world benchmarks and production workloads?`,
    c3
      ? `What are the security implications and failure modes involving ${c3}?`
      : `What are the security implications and failure modes of ${topic}?`,
    `How can ${topic} be optimized or mitigated in production environments?`
  ];
}

/**
 * Renderiza a barra de ações da resposta (somente quando status === 'completed',
 * ou botão de retry quando status === 'error'), sugestões de follow-up e notas de rodapé.
 */
function renderTurnSourcesFootnotes(turnId, sources = [], meta = {}) {
  const status = meta.status || 'completed';
  const uiLang = normalizeUiLang(meta.uiLang);
  const retryLabel = t(uiLang, 'action_retry');
  const copyLabel = t(uiLang, 'action_copy');
  const rewriteLabel = t(uiLang, 'action_rewrite');

  const retryToolbarHtml =
    status === 'error'
      ? `
        <div class="turn-action-bar turn-error-actions" aria-label="${escapeHtml(t(uiLang, 'actions_recovery_aria'))}">
          <button
            type="button"
            class="turn-action-btn turn-retry-btn"
            data-rewrite-turn="${turnId}"
            data-orig-label="${escapeHtml(retryLabel)}"
            title="${escapeHtml(t(uiLang, 'action_retry_title'))}"
          >
            <span class="rewrite-btn-label">${escapeHtml(retryLabel)}</span>
          </button>
        </div>
      `
      : '';

  const translateOptionsHtml = SUPPORTED_SEARCH_LANGUAGES.map(
    (item) => `<option value="${escapeHtml(item.code)}"${item.code === uiLang ? ' selected' : ''}>${escapeHtml(item.label)}</option>`
  ).join('');

  const buildCompletedActionToolbar = (sourcesCount) => `
        <div class="turn-action-bar" aria-label="${escapeHtml(t(uiLang, 'actions_aria'))}">
          <button
            type="button"
            class="turn-action-btn"
            data-copy-turn="${turnId}"
            data-orig-label="${escapeHtml(copyLabel)}"
            title="${escapeHtml(t(uiLang, 'action_copy_title'))}"
          >
            <span class="copy-btn-label">${escapeHtml(copyLabel)}</span>
          </button>

          <button
            type="button"
            class="turn-action-btn turn-rewrite-btn"
            data-rewrite-turn="${turnId}"
            data-orig-label="${escapeHtml(rewriteLabel)}"
            title="${escapeHtml(t(uiLang, 'action_rewrite_title'))}"
          >
            <span class="rewrite-btn-label">${escapeHtml(rewriteLabel)}</span>
          </button>

          <a
            href="/turns/${turnId}/export.md"
            download="deepevil-turn-${turnId}.md"
            class="turn-action-btn"
            data-export-turn="${turnId}"
            data-export-base="/turns/${turnId}/export.md"
            title="${escapeHtml(t(uiLang, 'action_export_title'))}"
          >
            <span>${escapeHtml(t(uiLang, 'action_export'))}</span>
          </a>

          <div class="turn-translate-group" role="group" aria-label="${escapeHtml(t(uiLang, 'action_translate_group_aria'))}">
            <label for="translate-lang-${turnId}" class="sr-only">${escapeHtml(t(uiLang, 'action_translate_lang_label'))}</label>
            <select id="translate-lang-${turnId}" class="turn-translate-select" title="${escapeHtml(t(uiLang, 'action_translate_lang_title'))}">
              ${translateOptionsHtml}
            </select>
            <button
              type="button"
              class="turn-action-btn turn-translate-btn"
              data-translate-turn="${turnId}"
              title="${escapeHtml(t(uiLang, 'action_translate_title'))}"
            >
              <span class="translate-btn-label">${escapeHtml(t(uiLang, 'action_translate'))}</span>
            </button>
            <button
              type="button"
              id="restore-btn-${turnId}"
              class="turn-action-btn turn-restore-btn"
              data-restore-turn="${turnId}"
              hidden
              title="${escapeHtml(t(uiLang, 'action_restore_title'))}"
            >
              <span>${escapeHtml(t(uiLang, 'action_restore'))}</span>
            </button>
          </div>
          ${sourcesCount > 0 ? `
          <a href="#source-${turnId}-1" class="turn-action-btn turn-sources-jump" title="${escapeHtml(t(uiLang, 'sources_jump_title'))}">
            <span class="status-dot-inline" aria-hidden="true"></span>
            <span class="tabular-nums">${escapeHtml(sourcesCount === 1 ? t(uiLang, 'sources_verified_count_one') : t(uiLang, 'sources_verified_count_many', { count: sourcesCount }))}</span>
          </a>` : ''}
        </div>
      `;

  if (!sources || sources.length === 0) {
    if (status === 'pending' || status === 'searching' || status === 'extracting') {
      return `
        <div class="sources-loading-skeleton">
          <span class="skeleton-dot" aria-hidden="true"></span>
          <span>${escapeHtml(t(uiLang, 'sources_loading'))}</span>
        </div>
      `;
    }
    const emptyToolbarHtml = status === 'completed' ? buildCompletedActionToolbar(0) : retryToolbarHtml;
    return `
      ${emptyToolbarHtml}
      <footer class="turn-footnotes turn-footnotes-empty" aria-label="${escapeHtml(t(uiLang, 'sources_empty_aria'))}">
        <div class="footnotes-empty-notice">
          ${escapeHtml(t(uiLang, 'sources_empty_notice'))}
        </div>
      </footer>
    `.trim();
  }

  const followUps = status === 'completed'
    ? buildContextualFollowUps(meta.question || '', sources, meta.answerMarkdown || '', uiLang)
    : [];

  const followUpsHtml =
    followUps.length > 0
      ? `
        <section class="turn-followups" aria-label="${escapeHtml(t(uiLang, 'followups_aria'))}">
          <div class="followups-header">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <polyline points="9 18 15 12 9 6"></polyline>
            </svg>
            <h4 class="followups-title">${escapeHtml(t(uiLang, 'followups_title'))}</h4>
          </div>
          <div class="followups-list">
            ${followUps
              .map(
                (fq) => `
              <button type="button" class="followup-chip" data-suggest="${escapeHtml(fq)}">
                <span class="followup-chip-text">${escapeHtml(fq)}</span>
                <span class="followup-chip-arrow" aria-hidden="true">↵</span>
              </button>
            `
              )
              .join('')}
          </div>
        </section>
      `
      : '';

  // Gate nativo: actionToolbarHtml só existe quando status === 'completed'
  const actionToolbarHtml =
    status === 'completed'
      ? buildCompletedActionToolbar(sources.length)
      : retryToolbarHtml;

  const itemsHtml = sources
    .map((src, i) => {
      const idx = src.citationIndex ?? src.citation_index ?? i + 1;
      const wordCount = Number(src.wordCount ?? src.word_count ?? 0);
      const sourceAnchorId = `source-${turnId}-${idx}`;
      const backRefHref = `#cite-ref-${turnId}-${idx}`;
      const safeSrcUrl = safeHttpUrl(src.url);
      const { iso, cleanTitle } = parseSourcePoleAndTitle(src.title, src.countryPole);
      const polePill = iso
        ? `<span class="pole-pill pole-${escapeHtml(iso.toLowerCase())}">${escapeHtml(iso)}</span>`
        : '';
      const previewExcerpt = String(src.excerpt || '').slice(0, 420);
      const hasMore = String(src.excerpt || '').length > 420;

      const titleHtml =
        safeSrcUrl !== '#'
          ? `<a href="${escapeHtml(safeSrcUrl)}" target="_blank" rel="noopener noreferrer" class="footnote-link">${escapeHtml(cleanTitle)}</a>`
          : `<span class="footnote-link footnote-link-disabled">${escapeHtml(cleanTitle)}</span>`;
      const dbSourceId = Number(src.id);
      const hasDbSourceId = Number.isInteger(dbSourceId) && dbSourceId > 0;
      const openReaderBtnHtml = hasDbSourceId
        ? `<span class="meta-sep" aria-hidden="true">·</span>
           <button type="button" class="footnote-reader-btn" data-open-reader-source="${dbSourceId}" aria-label="${escapeHtml(t(uiLang, 'sources_read_in_panel_aria', { idx }))}">${escapeHtml(t(uiLang, 'sources_read_in_panel'))}</button>`
        : '';

      return `
        <li id="${sourceAnchorId}" class="footnote-item" tabindex="-1"${hasDbSourceId ? ` data-db-source-id="${dbSourceId}"` : ''}>
          <div class="footnote-item-header">
            <a href="${backRefHref}" class="footnote-badge tabular-nums" title="${escapeHtml(t(uiLang, 'sources_back_to_cite_badge', { idx }))}">[${idx}]</a>
            <div class="footnote-title-group">
              <div class="serp-cite-line">
                ${polePill}
                <span class="serp-domain-host">${escapeHtml(src.domain || '')}</span>
                <span class="meta-sep" aria-hidden="true">›</span>
                <span class="serp-url-path">${escapeHtml(src.url || '')}</span>
              </div>
              ${titleHtml}
              <div class="footnote-meta">
                <span class="footnote-stats tabular-nums">${escapeHtml(t(uiLang, 'sources_words_extracted', { count: wordCount }))}</span>
                <span class="meta-sep" aria-hidden="true">·</span>
                <a href="${backRefHref}" class="footnote-backlink" title="${escapeHtml(t(uiLang, 'sources_back_to_cite_title'))}">${escapeHtml(t(uiLang, 'sources_back_to_cite', { idx }))}</a>
                ${openReaderBtnHtml}
              </div>
            </div>
          </div>
          <details class="footnote-excerpt-details">
            <summary class="footnote-excerpt-summary">${escapeHtml(t(uiLang, 'sources_view_excerpt'))}</summary>
            <blockquote class="footnote-excerpt-text" hx-disable${safeSrcUrl !== '#' ? ` cite="${escapeHtml(safeSrcUrl)}"` : ''}>
              ${escapeHtml(previewExcerpt)}${hasMore ? '…' : ''}
            </blockquote>
          </details>
        </li>
      `;
    })
    .join('\n');

  const footnotesCountLabel =
    sources.length === 1
      ? t(uiLang, 'sources_count_one')
      : t(uiLang, 'sources_count_many', { count: sources.length });

  return `
    ${actionToolbarHtml}
    ${followUpsHtml}
    <footer class="turn-footnotes" aria-label="${escapeHtml(t(uiLang, 'sources_footnotes_aria'))}">
      <div class="footnotes-header">
        <div class="footnotes-heading-wrap">
          <svg class="icon-svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"></path>
            <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"></path>
          </svg>
          <h4 class="footnotes-title">${escapeHtml(t(uiLang, 'sources_verified'))}</h4>
        </div>
        <span class="footnotes-count tabular-nums">${escapeHtml(footnotesCountLabel)}</span>
      </div>
      <ol class="footnotes-list">
        ${itemsHtml}
      </ol>
    </footer>
  `.trim();
}

/**
 * Renderiza o stepper progressivo de 4 fases (Buscando → Extraindo → Sintetizando → Concluído),
 * cronômetro vivo em tabular-nums e botão de interrupção em alto contraste AA.
 */
function renderPipelineStatusBadge(status, details = {}) {
  const uiLang = normalizeUiLang(details.uiLang);
  const phaseIndexMap = {
    pending: 0,
    searching: 0,
    extracting: 1,
    streaming: 2,
    completed: 3,
    error: -1
  };
  const currentPhaseIdx = Object.prototype.hasOwnProperty.call(phaseIndexMap, status)
    ? phaseIndexMap[status]
    : 0;

  const extracted = Number(details.extractedCount || 0);
  const attempted = Number(details.attemptedCount || 0);
  const durationSec = details.durationMs ? `${(Number(details.durationMs) / 1000).toFixed(1)}s` : '';
  const modelSuffix = details.model ? ` · ${escapeHtml(details.model)}` : '';
  const durationSuffix = durationSec ? ` · ${durationSec}` : '';

  const streamingLabel =
    extracted > 0
      ? escapeHtml(
          extracted === 1
            ? t(uiLang, 'pipeline_streaming_sources_one')
            : t(uiLang, 'pipeline_streaming_sources_many', { count: extracted })
        )
      : escapeHtml(t(uiLang, 'pipeline_streaming_local'));

  const completedBase =
    extracted > 0
      ? escapeHtml(
          extracted === 1
            ? t(uiLang, 'pipeline_completed_one', {
                extracted,
                attempted: attempted > 0 ? `/${attempted}` : ''
              })
            : t(uiLang, 'pipeline_completed_many', {
                extracted,
                attempted: attempted > 0 ? `/${attempted}` : ''
              })
        )
      : escapeHtml(t(uiLang, 'pipeline_completed_local'));

  const labelMap = {
    pending: escapeHtml(t(uiLang, 'pipeline_pending')),
    searching: escapeHtml(t(uiLang, 'pipeline_searching')),
    extracting: escapeHtml(
      attempted > 0
        ? t(uiLang, 'pipeline_extracting_n', { count: attempted })
        : t(uiLang, 'pipeline_extracting_any')
    ),
    streaming: `${streamingLabel}${modelSuffix}`,
    completed: `${completedBase}${modelSuffix}${durationSuffix}`,
    error: escapeHtml(
      t(uiLang, 'pipeline_error', {
        message: details.errorMessage || t(uiLang, 'pipeline_unexpected_error')
      })
    )
  };

  const stateClass =
    status === 'completed'
      ? 'status-completed'
      : status === 'error'
      ? 'status-error'
      : 'status-active';

  const isRunning =
    status === 'pending' || status === 'searching' || status === 'extracting' || status === 'streaming';

  const steps = [
    t(uiLang, 'pipeline_step_searching'),
    t(uiLang, 'pipeline_step_extracting'),
    t(uiLang, 'pipeline_step_synthesizing'),
    t(uiLang, 'pipeline_step_completed')
  ];
  const stepperHtml =
    status !== 'error'
      ? `<ol class="pipeline-stepper" aria-hidden="true">${steps
          .map((label, idx) => {
            let cls = 'step-upcoming';
            if (status === 'completed' || idx < currentPhaseIdx) cls = 'step-done';
            else if (idx === currentPhaseIdx) cls = 'step-active';
            return `<li class="pipeline-step ${cls}"><span class="pipeline-step-dot"></span><span>${escapeHtml(label)}</span></li>`;
          })
          .join('')}</ol>`
      : '';

  const liveTimerHtml = isRunning
    ? `<span class="pipeline-live-timer tabular-nums" data-live-timer="${escapeHtml(details.turnId || '')}">0.0s</span>`
    : '';

  const stopBtnHtml =
    isRunning && details.turnId
      ? `<button type="button" class="pipeline-stop-btn" data-stop-turn="${escapeHtml(details.turnId)}" title="${escapeHtml(t(uiLang, 'pipeline_stop_title'))}">${escapeHtml(t(uiLang, 'pipeline_stop'))}</button>`
      : '';

  const progressPctMap = {
    pending: 12,
    searching: 28,
    extracting: 62,
    streaming: 88,
    completed: 100
  };
  const progressPct = progressPctMap[status] || 0;

  const subHintMap = {
    pending: t(uiLang, 'pipeline_subhint_pending'),
    searching: t(uiLang, 'pipeline_subhint_searching'),
    extracting: t(uiLang, 'pipeline_subhint_extracting'),
    streaming: t(uiLang, 'pipeline_subhint_streaming')
  };
  const subHintText = isRunning ? (subHintMap[status] || '') : '';
  const subHintHtml = subHintText
    ? `<div class="pipeline-subhint">${escapeHtml(subHintText)}</div>`
    : '';

  const progressClassMap = {
    pending: 'progress-pending',
    searching: 'progress-searching',
    extracting: 'progress-extracting',
    streaming: 'progress-streaming',
    completed: 'progress-completed'
  };
  const progressClass = progressClassMap[status] || 'progress-pending';

  const progressBarHtml = isRunning
    ? `<div class="pipeline-progress-track" role="progressbar" aria-label="${escapeHtml(t(uiLang, 'pipeline_progress_aria'))}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${progressPct}"><div class="pipeline-progress-fill ${progressClass}"></div></div>`
    : '';

  const text = labelMap[status] || labelMap.pending;

  return `
    <div class="pipeline-status ${stateClass}" data-status="${escapeHtml(status)}">
      <div class="pipeline-status-main">
        <span class="status-indicator" aria-hidden="true"></span>
        <span class="status-text tabular-nums">${text}</span>
        ${liveTimerHtml}
        ${stopBtnHtml}
      </div>
      ${subHintHtml}
      ${stepperHtml}
      ${progressBarHtml}
    </div>
  `.trim();
}

/**
 * Renderiza um turno completo (Pergunta + Pipeline Stepper + Síntese + Fontes).
 * Usa `data-stream-turn` como contrato único para o EventSource em `public/app.js`
 * (zero `htmx-ext-sse`, zero conexões duplicadas).
 */
function renderTurnCard(turn, options = {}) {
  const uiLang = normalizeUiLang(options.uiLang);
  const isLive = Boolean(
    options.isLive ||
      turn.status === 'pending' ||
      turn.status === 'searching' ||
      turn.status === 'extracting' ||
      turn.status === 'streaming'
  );
  const sources = Array.isArray(turn.sources) ? turn.sources : [];
  const headingTag = options.isPrimaryHeading ? 'h1' : 'h2';

  const statusHtml = renderPipelineStatusBadge(turn.status, {
    uiLang,
    turnId: turn.id,
    searchQuery: turn.search_query,
    attemptedCount: turn.attempted_urls_count,
    extractedCount: turn.extracted_sources_count || sources.length,
    provider: turn.provider,
    model: turn.model,
    durationMs: turn.duration_ms,
    errorMessage: turn.error_message
  });

  const answerHtml =
    turn.status === 'error'
      ? `<div class="turn-error-box" role="alert"><strong>${escapeHtml(t(uiLang, 'turn_error_prefix'))}</strong> ${escapeHtml(turn.error_message)}</div>`
      : renderAnswerMarkdownWithFootnotes(turn.answer_markdown, turn.id, sources, { uiLang });

  const sourcesHtml = renderTurnSourcesFootnotes(turn.id, sources, {
    uiLang,
    status: turn.status,
    question: turn.question,
    answerMarkdown: turn.answer_markdown
  });

  const streamAttr = isLive ? ` data-stream-turn="${turn.id}"` : '';
  const innerContent = `
    <div id="sse-container-${turn.id}" class="turn-stream-wrapper"${streamAttr}>
      <div id="turn-status-${turn.id}" class="turn-status-slot" role="status" aria-live="polite" aria-atomic="true">
        ${statusHtml}
      </div>

      <section id="turn-answer-${turn.id}" class="turn-answer-body" aria-busy="${isLive ? 'true' : 'false'}">
        ${answerHtml}
      </section>

      <div id="turn-sources-${turn.id}" class="turn-sources-slot">
        ${sourcesHtml}
      </div>
    </div>
  `;

  const scopeKey = String(turn.search_scope || 'global').trim().toLowerCase();
  const scopeLabelMap = {
    global: t(uiLang, 'scope_global'),
    external: t(uiLang, 'scope_external'),
    brazil: t(uiLang, 'scope_brazil')
  };
  const scopeBadgeHtml = `<span class="turn-scope-badge" data-scope="${escapeHtml(scopeKey)}">${escapeHtml(scopeLabelMap[scopeKey] || scopeLabelMap.global)}</span>`;

  const langKey = String(turn.search_lang || uiLang || DEFAULT_UI_LANG).trim();
  const langBadgeHtml = `<span class="turn-lang-badge" data-lang="${escapeHtml(langKey)}" title="${escapeHtml(t(uiLang, 'turn_lang_badge_title'))}">${escapeHtml(t(uiLang, 'turn_lang_badge', { lang: langKey.toUpperCase() }))}</span>`;

  const expandedQueryHtml =
    turn.search_query && turn.search_query !== turn.question
      ? `
        <details class="query-details">
          <summary class="query-details-summary">${escapeHtml(t(uiLang, 'turn_expanded_query'))}</summary>
          <code class="query-details-code">${escapeHtml(turn.search_query)}</code>
        </details>
      `
      : '';

  return `
    <article id="turn-${turn.id}" class="turn-card${isLive ? ' turn-card-live' : ''}" data-turn-id="${turn.id}">
      <header class="turn-question-header">
        <${headingTag} class="turn-question-title">${escapeHtml(turn.question)}</${headingTag}>
        <div class="turn-question-meta">
          ${scopeBadgeHtml}
          ${langBadgeHtml}
          ${expandedQueryHtml}
        </div>
      </header>
      ${innerContent}
    </article>
  `.trim();
}

/**
 * Renderiza a lista de conversas na barra lateral, com timestamps relativos,
 * filtro instantâneo via data-search-title e confirmação segura no delete.
 */
function renderSidebarConversations(conversations = [], activeConversationId = null, isOob = false, uiLang = DEFAULT_UI_LANG) {
  const lang = normalizeUiLang(uiLang);
  const oobAttr = isOob ? ' hx-swap-oob="true"' : '';

  if (!conversations || conversations.length === 0) {
    return `
      <nav id="sidebar-conversations" class="sidebar-nav"${oobAttr} aria-label="${escapeHtml(t(lang, 'sidebar_prev_conversations_aria'))}">
        <div class="sidebar-empty">
          ${escapeHtml(t(lang, 'sidebar_empty'))}
        </div>
      </nav>
    `.trim();
  }

  const items = conversations
    .map((conv) => {
      const isActive = Number(conv.id) === Number(activeConversationId);
      const activeClass = isActive ? ' sidebar-item-active' : '';
      const ariaCurrent = isActive ? ' aria-current="page"' : '';
      const turnCount = Number(conv.turn_count || 1);
      const relTime = formatRelativeTime(conv.updated_at || conv.created_at, lang);
      const turnUnit = turnCount === 1 ? t(lang, 'sidebar_turn_one') : t(lang, 'sidebar_turn_many');
      const metaParts = [
        relTime || null,
        `${turnCount} ${turnUnit}`
      ].filter(Boolean);

      return `
        <div class="sidebar-item-row${activeClass}" data-search-title="${escapeHtml(String(conv.title || '').toLowerCase())}">
          <a
            href="/c/${conv.id}"
            hx-get="/conversations/${conv.id}"
            hx-target="#main-stage"
            hx-push-url="/c/${conv.id}"
            class="sidebar-item-link"${ariaCurrent}
            title="${escapeHtml(conv.title)}"
          >
            <span class="sidebar-item-title">${escapeHtml(conv.title)}</span>
            <span class="sidebar-item-meta tabular-nums">${escapeHtml(metaParts.join(' · '))}</span>
          </a>
          <button
            type="button"
            class="sidebar-delete-btn"
            hx-delete="/conversations/${conv.id}"
            hx-confirm="${escapeHtml(t(lang, 'sidebar_delete_confirm'))}"
            hx-target="#sidebar-conversations"
            hx-swap="outerHTML"
            aria-label="${escapeHtml(t(lang, 'sidebar_delete_aria', { title: conv.title }))}"
            title="${escapeHtml(t(lang, 'sidebar_delete_title'))}"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M3 6h18"></path>
              <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"></path>
              <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"></path>
            </svg>
          </button>
        </div>
      `;
    })
    .join('\n');

  return `
    <nav id="sidebar-conversations" class="sidebar-nav"${oobAttr} aria-label="${escapeHtml(t(lang, 'sidebar_prev_conversations_aria'))}">
      ${items}
      <div id="sidebar-no-matches" class="sidebar-empty" hidden>${escapeHtml(t(lang, 'sidebar_no_matches'))}</div>
    </nav>
  `.trim();
}

/**
 * Renderiza o banner de contexto ativo (isolado em #composer-context-slot para
 * permitir OOB update em POST /ask sem destruir o foco do composer).
 */
function renderComposerContextSlot(activeConversation = null, isOob = false, uiLang = DEFAULT_UI_LANG) {
  const lang = normalizeUiLang(uiLang);
  const oobAttr = isOob ? ' hx-swap-oob="true"' : '';
  const hasConv = Boolean(activeConversation?.id);

  if (!hasConv) {
    return `<div id="composer-context-slot"${oobAttr}></div>`;
  }

  return `
    <div id="composer-context-slot"${oobAttr}>
      <div class="composer-context-bar">
        <span class="context-pill">
          <span class="context-dot" aria-hidden="true"></span>
          <span>${escapeHtml(t(lang, 'context_active'))} · <strong>${escapeHtml(activeConversation.title)}</strong></span>
        </span>
        <a
          href="/"
          hx-get="/new"
          hx-target="#main-stage"
          hx-push-url="/"
          class="context-reset-link"
        >${escapeHtml(t(lang, 'context_new_research'))}</a>
      </div>
    </div>
  `.trim();
}

/**
 * Renderiza o Composer Command Deck (2-Tier Obsidian Editorial) com Combobox
 * pesquisável para 81+ modelos Ollama, selects sem truncamento, persistência e
 * drawer de opções compacto no mobile (390px).
 */
function renderComposerForm(activeConversation = null, isOob = false, options = {}) {
  const uiLang = normalizeUiLang(options.uiLang || options.activeLang);
  const oobAttr = isOob ? ' hx-swap-oob="true"' : '';
  const convId = activeConversation?.id ? String(activeConversation.id) : '';
  const isFollowUp = Boolean(convId);

  const rawModels = Array.isArray(options.models) && options.models.length > 0
    ? options.models
    : [{ name: options.activeModel || 'granite4.2:latest', parameterSize: 'Local' }];

  const selectedModelName = options.activeModel || rawModels[0]?.name || 'granite4.2:latest';

  const modelOptionsHtml = rawModels
    .map((m) => {
      const modelName = typeof m === 'string' ? m : m.name;
      const rawBadge = typeof m === 'object'
        ? (m.parameterSize || (m.sizeGb ? (m.sizeGb === 'Cloud' ? 'Cloud' : `${m.sizeGb}GB`) : ''))
        : '';
      const paramSize = rawBadge ? ` (${rawBadge})` : '';
      const isSelected = modelName === selectedModelName ? ' selected' : '';
      return `<option value="${escapeHtml(modelName)}"${isSelected}>${escapeHtml(modelName)}${escapeHtml(paramSize)}</option>`;
    })
    .join('');

  const placeholder = isFollowUp
    ? t(uiLang, 'composer_placeholder_followup')
    : t(uiLang, 'composer_placeholder_new');

  const activeScope = options.activeScope || 'global';
  const activeLang = options.activeLang || uiLang;
  const activeFocus = options.activeFocus || 'web';

  const langOptionsHtml = SUPPORTED_SEARCH_LANGUAGES.map(
    (item) => `<option value="${escapeHtml(item.code)}"${activeLang === item.code ? ' selected' : ''}>${escapeHtml(item.label)}</option>`
  ).join('');

  return `
    <div id="composer-region" class="composer-region"${oobAttr}>
      ${renderComposerContextSlot(activeConversation, false, uiLang)}
      <div id="composer-error-slot" class="composer-error-slot" role="alert" aria-live="assertive" hidden></div>
      <form
        id="ask-form"
        class="composer-form composer-command-deck"
        action="/ask"
        method="POST"
        hx-post="/ask"
        hx-target="#conversation-turns"
        hx-swap="beforeend"
        hx-disabled-elt="#ask-submit-btn, #question-input"
      >
        <input type="hidden" name="conversationId" id="active-conversation-id" value="${escapeHtml(convId)}">

        <!-- TIER 1: Full-Width Input Row -->
        <div class="composer-input-row">
          <span class="composer-search-icon" aria-hidden="true">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="11" cy="11" r="8"></circle>
              <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
            </svg>
          </span>

          <div class="growable-textarea composer-input-wrap" data-replicated-value="">
            <label for="question-input" class="sr-only">${escapeHtml(t(uiLang, 'composer_label'))}</label>
            <textarea
              id="question-input"
              name="question"
              rows="1"
              required
              maxlength="2000"
              placeholder="${escapeHtml(placeholder)}"
              class="composer-textarea"
            ></textarea>
          </div>

          <button
            type="button"
            id="mobile-options-toggle"
            class="mobile-options-btn"
            aria-expanded="false"
            aria-controls="composer-control-deck"
            title="${escapeHtml(t(uiLang, 'composer_options_title'))}"
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <line x1="4" y1="21" x2="4" y2="14"></line>
              <line x1="4" y1="10" x2="4" y2="3"></line>
              <line x1="12" y1="21" x2="12" y2="12"></line>
              <line x1="12" y1="8" x2="12" y2="3"></line>
              <line x1="20" y1="21" x2="20" y2="16"></line>
              <line x1="20" y1="12" x2="20" y2="3"></line>
              <line x1="1" y1="14" x2="7" y2="14"></line>
              <line x1="9" y1="8" x2="15" y2="8"></line>
              <line x1="17" y1="16" x2="23" y2="16"></line>
            </svg>
            <span>${escapeHtml(t(uiLang, 'composer_options_btn'))}</span>
          </button>

          <button type="submit" id="ask-submit-btn" class="composer-submit-btn" title="${escapeHtml(t(uiLang, 'composer_submit_title'))}">
            <span id="ask-submit-label">${escapeHtml(isFollowUp ? t(uiLang, 'composer_submit_followup') : t(uiLang, 'composer_submit_search'))}</span>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <line x1="5" y1="12" x2="19" y2="12"></line>
              <polyline points="12 5 19 12 12 19"></polyline>
            </svg>
          </button>
        </div>

        <!-- TIER 2: Tactical Control Deck -->
        <div id="composer-control-deck" class="composer-control-deck">
          <div class="composer-tactical-group">
            <!-- 1. Escopo Geográfico -->
            <div class="scope-selector-wrap tactical-control-pill pill-scope" title="${escapeHtml(t(uiLang, 'composer_scope_title'))}">
              <svg class="tactical-pill-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <circle cx="12" cy="12" r="10"></circle>
                <line x1="2" y1="12" x2="22" y2="12"></line>
                <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"></path>
              </svg>
              <label for="scope-select" class="tactical-pill-kicker">${escapeHtml(t(uiLang, 'composer_scope_kicker'))}</label>
              <select id="scope-select" name="searchScope" class="tactical-select">
                <option value="global"${activeScope === 'global' ? ' selected' : ''}>${escapeHtml(t(uiLang, 'scope_global'))}</option>
                <option value="external"${activeScope === 'external' ? ' selected' : ''}>${escapeHtml(t(uiLang, 'scope_external'))}</option>
                <option value="brazil"${activeScope === 'brazil' ? ' selected' : ''}>${escapeHtml(t(uiLang, 'scope_brazil'))}</option>
              </select>
            </div>

            <!-- 2. Seletor de Idioma -->
            <div class="lang-selector-wrap tactical-control-pill pill-lang" title="${escapeHtml(t(uiLang, 'composer_lang_title'))}">
              <svg class="tactical-pill-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="m5 8 6 6"></path>
                <path d="m4 14 6-6 2-3"></path>
                <path d="M2 5h12"></path>
                <path d="M7 2h1"></path>
                <path d="m22 22-5-10-5 10"></path>
                <path d="M14 18h6"></path>
              </svg>
              <label for="lang-select" class="tactical-pill-kicker">${escapeHtml(t(uiLang, 'composer_lang_kicker'))}</label>
              <select id="lang-select" name="searchLang" class="tactical-select">
                ${langOptionsHtml}
              </select>
            </div>

            <!-- 3. Modo de Foco -->
            <div class="focus-selector-wrap tactical-control-pill pill-focus" title="${escapeHtml(t(uiLang, 'composer_focus_title'))}">
              <svg class="tactical-pill-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <circle cx="12" cy="12" r="10"></circle>
                <circle cx="12" cy="12" r="6"></circle>
                <circle cx="12" cy="12" r="2"></circle>
              </svg>
              <label for="focus-select" class="tactical-pill-kicker">${escapeHtml(t(uiLang, 'composer_focus_kicker'))}</label>
              <select id="focus-select" name="focusMode" class="tactical-select">
                <option value="web"${activeFocus === 'web' ? ' selected' : ''}>${escapeHtml(t(uiLang, 'focus_web'))}</option>
                <option value="secops"${activeFocus === 'secops' ? ' selected' : ''}>${escapeHtml(t(uiLang, 'focus_secops'))}</option>
                <option value="code"${activeFocus === 'code' ? ' selected' : ''}>${escapeHtml(t(uiLang, 'focus_code'))}</option>
                <option value="academic"${activeFocus === 'academic' ? ' selected' : ''}>${escapeHtml(t(uiLang, 'focus_academic'))}</option>
                <option value="hybrid"${activeFocus === 'hybrid' ? ' selected' : ''}>${escapeHtml(t(uiLang, 'focus_hybrid'))}</option>
              </select>
            </div>
          </div>

          <div class="composer-meta-group">
            <!-- 4. Combobox Pesquisável para Modelos Locais (com <select id="model-select"> sincronizado) -->
            <div class="model-selector-wrap tactical-control-pill pill-model" id="model-combobox-wrap">
              <svg class="tactical-pill-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <rect x="4" y="4" width="16" height="16" rx="2"></rect>
                <rect x="9" y="9" width="6" height="6"></rect>
                <path d="M15 2v2"></path>
                <path d="M15 20v2"></path>
                <path d="M2 15h2"></path>
                <path d="M2 9h2"></path>
                <path d="M20 15h2"></path>
                <path d="M20 9h2"></path>
                <path d="M9 2v2"></path>
                <path d="M9 20v2"></path>
              </svg>
              <label for="model-combobox-input" class="tactical-pill-kicker">${escapeHtml(t(uiLang, 'composer_model_kicker'))}</label>
              <select id="model-select" name="model" class="sr-only-select" aria-hidden="true" tabindex="-1" data-active-model="${escapeHtml(selectedModelName)}">
                ${modelOptionsHtml}
              </select>
              <div class="model-combobox">
                <input
                  type="text"
                  id="model-combobox-input"
                  class="model-combobox-input"
                  role="combobox"
                  autocomplete="off"
                  spellcheck="false"
                  aria-autocomplete="list"
                  aria-expanded="false"
                  aria-controls="model-combobox-listbox"
                  aria-label="${escapeHtml(t(uiLang, 'composer_model_aria'))}"
                  value="${escapeHtml(selectedModelName)}"
                  placeholder="${escapeHtml(t(uiLang, 'composer_model_placeholder'))}"
                >
                <button
                  type="button"
                  id="model-combobox-toggle"
                  class="model-combobox-chevron"
                  tabindex="-1"
                  aria-label="${escapeHtml(t(uiLang, 'composer_model_open_aria'))}"
                >
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <polyline points="6 9 12 15 18 9"></polyline>
                  </svg>
                </button>
                <div
                  id="model-combobox-popover"
                  class="model-combobox-popover"
                  hidden
                >
                  <div class="model-combobox-meta tabular-nums" id="model-combobox-count"></div>
                  <ul
                    id="model-combobox-listbox"
                    class="model-combobox-listbox"
                    role="listbox"
                    aria-label="${escapeHtml(t(uiLang, 'composer_model_list_aria'))}"
                  ></ul>
                </div>
              </div>
            </div>

            <span class="composer-hint" aria-hidden="true">
              <kbd>/</kbd> ${escapeHtml(t(uiLang, 'composer_hint_search'))} · <kbd>Enter</kbd> ${escapeHtml(t(uiLang, 'composer_hint_send'))}
            </span>
          </div>
        </div>
      </form>
    </div>
  `.trim();
}

/**
 * Renderiza o painel lateral Split-View Source Reader com <iframe sandbox=""> isolado
 * (zero allow-scripts, zero allow-same-origin), mini-compositor "Ask about this page"
 * e gatilho "Open interactive page" para janela auxiliar Tauri sem IPC.
 */
function renderSplitViewReaderPanel(uiLang = DEFAULT_UI_LANG) {
  const lang = normalizeUiLang(uiLang);
  return `
    <aside
      id="source-reader-panel"
      class="source-reader-panel"
      aria-label="${escapeHtml(t(lang, 'reader_aria'))}"
      hidden
    >
      <header class="reader-panel-header">
        <div class="reader-panel-meta-row">
          <span id="reader-citation-badge" class="reader-citation-badge tabular-nums">[1]</span>
          <span id="reader-domain" class="reader-domain">${escapeHtml(t(lang, 'reader_default_domain'))}</span>
          <span class="meta-sep" aria-hidden="true">·</span>
          <span id="reader-word-count" class="reader-word-count tabular-nums">${escapeHtml(t(lang, 'reader_words', { count: 0 }))}</span>
        </div>
        <h2 id="reader-title" class="reader-title">${escapeHtml(t(lang, 'reader_default_title'))}</h2>
        <div class="reader-panel-actions">
          <button
            type="button"
            id="reader-open-external-btn"
            class="de-btn de-btn-secondary reader-external-btn"
            disabled
            title="${escapeHtml(t(lang, 'reader_open_external_title'))}"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path>
              <polyline points="15 3 21 3 21 9"></polyline>
              <line x1="10" y1="14" x2="21" y2="3"></line>
            </svg>
            <span>${escapeHtml(t(lang, 'reader_open_external'))}</span>
          </button>
          <button
            type="button"
            id="reader-close-btn"
            class="de-icon-close-btn"
            aria-label="${escapeHtml(t(lang, 'reader_close_aria'))}"
            title="${escapeHtml(t(lang, 'reader_close_title'))}"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <line x1="18" y1="6" x2="6" y2="18"></line>
              <line x1="6" y1="6" x2="18" y2="18"></line>
            </svg>
          </button>
        </div>
      </header>

      <div class="reader-body-host" hx-disable>
        <div id="reader-status" class="reader-status" role="status" aria-live="polite" hidden></div>
        <iframe
          id="reader-sandbox-frame"
          class="reader-sandbox-frame"
          sandbox=""
          title="${escapeHtml(t(lang, 'reader_frame_title'))}"
        ></iframe>
      </div>

      <footer class="reader-panel-footer">
        <form id="reader-ask-form" class="reader-ask-form" novalidate>
          <label for="reader-ask-input" class="reader-ask-label">${escapeHtml(t(lang, 'reader_ask_label'))}</label>
          <div class="reader-ask-row">
            <input
              type="text"
              id="reader-ask-input"
              name="question"
              class="reader-ask-input"
              maxlength="2000"
              required
              autocomplete="off"
              placeholder="${escapeHtml(t(lang, 'reader_ask_placeholder'))}"
            >
            <button type="submit" id="reader-ask-submit" class="de-btn de-btn-primary reader-ask-submit-btn">
              <span>${escapeHtml(t(lang, 'reader_ask_submit'))}</span>
            </button>
          </div>
          <div id="reader-ask-feedback" class="reader-ask-feedback" role="status" aria-live="polite" hidden></div>
        </form>
      </footer>
    </aside>
  `.trim();
}

/**
 * Renderiza o First-Run Hardware Onboarding Wizard (STORY-04 AC-1).
 */
function renderOnboardingModal(uiLang = DEFAULT_UI_LANG) {
  const lang = normalizeUiLang(uiLang);
  return `
    <div
      id="onboarding-modal"
      class="de-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="onboarding-modal-title"
      aria-describedby="onboarding-modal-desc"
      hidden
    >
      <div class="de-modal-panel de-modal-lg" tabindex="-1">
        <header class="de-modal-header">
          <div class="de-modal-title-group">
            <span class="de-modal-brand-mark" aria-hidden="true">
              ${renderDeepEvilDIcon(24, 'onboarding-d-clip')}
            </span>
            <div>
              <h2 id="onboarding-modal-title" class="de-modal-title">${escapeHtml(t(lang, 'onboarding_title'))}</h2>
              <p id="onboarding-modal-desc" class="de-modal-subtitle">
                ${escapeHtml(t(lang, 'onboarding_desc_pre'))} <code class="de-code-inline">eriktonon/*</code> ${escapeHtml(t(lang, 'onboarding_desc_post'))}
              </p>
            </div>
          </div>
          <button
            type="button"
            id="onboarding-close-btn"
            class="de-icon-close-btn"
            aria-label="${escapeHtml(t(lang, 'onboarding_close_aria'))}"
            title="${escapeHtml(t(lang, 'onboarding_close_title'))}"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <line x1="18" y1="6" x2="6" y2="18"></line>
              <line x1="6" y1="6" x2="18" y2="18"></line>
            </svg>
          </button>
        </header>

        <div class="de-modal-body">
          <section class="hw-telemetry-grid" aria-label="${escapeHtml(t(lang, 'onboarding_hw_aria'))}">
            <div class="hw-spec-cell">
              <span class="hw-spec-kicker">${escapeHtml(t(lang, 'onboarding_cpu'))}</span>
              <span id="onboarding-hw-cpu" class="hw-spec-value">${escapeHtml(t(lang, 'onboarding_analyzing'))}</span>
            </div>
            <div class="hw-spec-cell">
              <span class="hw-spec-kicker">${escapeHtml(t(lang, 'onboarding_ram'))}</span>
              <span id="onboarding-hw-ram" class="hw-spec-value tabular-nums">—</span>
            </div>
            <div class="hw-spec-cell">
              <span class="hw-spec-kicker">${escapeHtml(t(lang, 'onboarding_gpu'))}</span>
              <span id="onboarding-hw-gpu" class="hw-spec-value tabular-nums">—</span>
            </div>
            <div class="hw-spec-cell">
              <span class="hw-spec-kicker">${escapeHtml(t(lang, 'onboarding_backend'))}</span>
              <span id="onboarding-hw-backend" class="hw-spec-value">auto</span>
            </div>
          </section>

          <section class="onboarding-tiers-section" aria-label="${escapeHtml(t(lang, 'onboarding_tiers_aria'))}">
            <div class="de-section-head">
              <h3 class="de-section-title">${escapeHtml(t(lang, 'onboarding_choose_title'))}</h3>
              <label class="de-checkbox-inline" for="onboarding-ollama-reuse">
                <input type="checkbox" id="onboarding-ollama-reuse" checked>
                <span>${escapeHtml(t(lang, 'onboarding_ollama_reuse'))}</span>
              </label>
            </div>
            <div id="onboarding-tier-list" class="onboarding-tier-list" role="radiogroup" aria-label="${escapeHtml(t(lang, 'onboarding_radiogroup_aria'))}"></div>
          </section>

          <section id="onboarding-progress-panel" class="download-progress-card" aria-label="${escapeHtml(t(lang, 'onboarding_progress_aria'))}" hidden>
            <div class="download-progress-top">
              <span id="onboarding-progress-stage" class="download-progress-stage">${escapeHtml(t(lang, 'onboarding_progress_preparing'))}</span>
              <span id="onboarding-progress-pct" class="download-progress-pct tabular-nums">0%</span>
            </div>
            <progress id="onboarding-progress-bar" class="de-progress-bar" max="100" value="0" aria-label="${escapeHtml(t(lang, 'onboarding_progress_bar_aria'))}"></progress>
            <div class="download-progress-bottom">
              <span id="onboarding-progress-metrics" class="download-progress-metrics tabular-nums">0 MB / 0 MB</span>
              <div class="download-progress-actions">
                <button type="button" id="onboarding-pause-btn" class="de-btn de-btn-secondary de-btn-sm">${escapeHtml(t(lang, 'onboarding_pause'))}</button>
                <button type="button" id="onboarding-cancel-btn" class="de-btn de-btn-danger de-btn-sm">${escapeHtml(t(lang, 'onboarding_cancel'))}</button>
              </div>
            </div>
          </section>

          <div id="onboarding-feedback" class="de-inline-feedback" role="status" aria-live="polite" hidden></div>
        </div>

        <footer class="de-modal-footer">
          <button type="button" id="onboarding-skip-btn" class="de-btn de-btn-ghost">${escapeHtml(t(lang, 'onboarding_skip'))}</button>
          <button type="button" id="onboarding-install-btn" class="de-btn de-btn-primary">
            <span>${escapeHtml(t(lang, 'onboarding_install_cta'))}</span>
          </button>
        </footer>
      </div>
    </div>
  `.trim();
}

/**
 * Renderiza o Seletor de 5 Tiers eriktonon/* & Model Manager UI (STORY-04 AC-2).
 */
function renderModelManagerModal(uiLang = DEFAULT_UI_LANG) {
  const lang = normalizeUiLang(uiLang);
  return `
    <div
      id="model-manager-modal"
      class="de-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="model-manager-title"
      aria-describedby="model-manager-desc"
      hidden
    >
      <div class="de-modal-panel de-modal-xl" tabindex="-1">
        <header class="de-modal-header">
          <div class="de-modal-title-group">
            <div>
              <h2 id="model-manager-title" class="de-modal-title">${escapeHtml(t(lang, 'mm_title_pre'))} <code class="de-code-inline">eriktonon/*</code></h2>
              <p id="model-manager-desc" class="de-modal-subtitle">
                ${escapeHtml(t(lang, 'mm_subtitle'))}
              </p>
            </div>
          </div>
          <button
            type="button"
            id="model-manager-close-btn"
            class="de-icon-close-btn"
            aria-label="${escapeHtml(t(lang, 'mm_close_aria'))}"
            title="${escapeHtml(t(lang, 'onboarding_close_title'))}"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <line x1="18" y1="6" x2="6" y2="18"></line>
              <line x1="6" y1="6" x2="18" y2="18"></line>
            </svg>
          </button>
        </header>

        <div class="de-modal-body">
          <section class="mm-runtime-strip" aria-label="${escapeHtml(t(lang, 'mm_runtime_aria'))}">
            <div class="mm-runtime-info">
              <span id="mm-runtime-state-badge" class="de-pill de-pill-neutral">${escapeHtml(t(lang, 'mm_runtime_checking'))}</span>
              <span id="mm-runtime-hardware-meta" class="mm-runtime-meta tabular-nums">${escapeHtml(t(lang, 'mm_runtime_local'))}</span>
            </div>
            <div class="mm-runtime-actions">
              <button
                type="button"
                id="mm-open-onboarding-btn"
                class="de-btn de-btn-ghost de-btn-sm"
              >${escapeHtml(t(lang, 'mm_hw_diag'))}</button>
              <button
                type="button"
                id="mm-unload-vram-btn"
                class="de-btn de-btn-secondary de-btn-sm"
                title="${escapeHtml(t(lang, 'mm_unload_vram_title'))}"
              >${escapeHtml(t(lang, 'mm_unload_vram'))}</button>
            </div>
          </section>

          <div id="mm-oom-alert" class="de-oom-alert" role="alert" hidden></div>

          <div class="mm-tier-tabs" role="tablist" aria-label="${escapeHtml(t(lang, 'mm_tabs_aria'))}">
            <button type="button" class="mm-tier-tab is-active" role="tab" aria-selected="true" data-mm-tier-filter="all">${escapeHtml(t(lang, 'mm_tab_all'))}</button>
            <button type="button" class="mm-tier-tab" role="tab" aria-selected="false" data-mm-tier-filter="eco">${escapeHtml(t(lang, 'mm_tab_eco'))}</button>
            <button type="button" class="mm-tier-tab" role="tab" aria-selected="false" data-mm-tier-filter="light">${escapeHtml(t(lang, 'mm_tab_light'))}</button>
            <button type="button" class="mm-tier-tab" role="tab" aria-selected="false" data-mm-tier-filter="balanced">${escapeHtml(t(lang, 'mm_tab_balanced'))}</button>
            <button type="button" class="mm-tier-tab" role="tab" aria-selected="false" data-mm-tier-filter="standard_search">${escapeHtml(t(lang, 'mm_tab_standard'))}</button>
            <button type="button" class="mm-tier-tab" role="tab" aria-selected="false" data-mm-tier-filter="deep_research">${escapeHtml(t(lang, 'mm_tab_deep'))}</button>
          </div>

          <div id="mm-model-list" class="mm-model-list" aria-live="polite"></div>
          <div id="mm-feedback" class="de-inline-feedback" role="status" aria-live="polite" hidden></div>
        </div>
      </div>
    </div>
  `.trim();
}

/**
 * Renderiza a Settings UI com persistência segura (0600) e degradação Web/Headless (STORY-04 AC-4).
 */
function renderSettingsModal(uiLang = DEFAULT_UI_LANG) {
  const lang = normalizeUiLang(uiLang);
  const langOptionsHtml = SUPPORTED_SEARCH_LANGUAGES.map(
    (item) => `<option value="${escapeHtml(item.code)}"${item.code === lang ? ' selected' : ''}>${escapeHtml(item.label)}</option>`
  ).join('');

  return `
    <div
      id="settings-modal"
      class="de-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-modal-title"
      aria-describedby="settings-modal-desc"
      hidden
    >
      <div class="de-modal-panel de-modal-md" tabindex="-1">
        <header class="de-modal-header">
          <div class="de-modal-title-group">
            <div>
              <h2 id="settings-modal-title" class="de-modal-title">${escapeHtml(t(lang, 'settings_title'))}</h2>
              <p id="settings-modal-desc" class="de-modal-subtitle">
                ${escapeHtml(t(lang, 'settings_desc_pre'))} <code class="de-code-inline">config.json</code> ${escapeHtml(t(lang, 'settings_desc_mid'))} <code class="de-code-inline">0600</code>${escapeHtml(t(lang, 'settings_desc_post'))}
              </p>
            </div>
          </div>
          <button
            type="button"
            id="settings-close-btn"
            class="de-icon-close-btn"
            aria-label="${escapeHtml(t(lang, 'settings_close_aria'))}"
            title="${escapeHtml(t(lang, 'onboarding_close_title'))}"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <line x1="18" y1="6" x2="6" y2="18"></line>
              <line x1="6" y1="6" x2="18" y2="18"></line>
            </svg>
          </button>
        </header>

        <form id="settings-form" class="de-modal-body settings-form" novalidate>
          <fieldset class="settings-fieldset">
            <legend class="settings-legend">${escapeHtml(t(lang, 'settings_group_ui'))}</legend>

            <div class="settings-grid-2">
              <div class="settings-field">
                <label for="setting-ui-language" class="settings-label">${escapeHtml(t(lang, 'settings_lang'))}</label>
                <select id="setting-ui-language" name="ui.language" class="settings-select">
                  ${langOptionsHtml}
                </select>
              </div>

              <div class="settings-field">
                <label for="setting-ui-defaultFocus" class="settings-label">${escapeHtml(t(lang, 'settings_focus'))}</label>
                <select id="setting-ui-defaultFocus" name="ui.defaultFocus" class="settings-select">
                  <option value="web">${escapeHtml(t(lang, 'focus_web'))}</option>
                  <option value="secops">${escapeHtml(t(lang, 'focus_secops'))}</option>
                  <option value="code">${escapeHtml(t(lang, 'focus_code'))}</option>
                  <option value="academic">${escapeHtml(t(lang, 'focus_academic'))}</option>
                  <option value="hybrid">${escapeHtml(t(lang, 'focus_hybrid'))}</option>
                </select>
              </div>

              <div class="settings-field">
                <label for="setting-ui-defaultScope" class="settings-label">${escapeHtml(t(lang, 'settings_scope'))}</label>
                <select id="setting-ui-defaultScope" name="ui.defaultScope" class="settings-select">
                  <option value="global">${escapeHtml(t(lang, 'scope_global'))}</option>
                  <option value="external">${escapeHtml(t(lang, 'scope_external'))}</option>
                  <option value="brazil">${escapeHtml(t(lang, 'scope_brazil'))}</option>
                </select>
              </div>

              <div class="settings-field">
                <label for="setting-llm-idleUnloadSecs" class="settings-label">${escapeHtml(t(lang, 'settings_idle_unload'))}</label>
                <select id="setting-llm-idleUnloadSecs" name="llm.idleUnloadSecs" class="settings-select tabular-nums">
                  <option value="0">${escapeHtml(t(lang, 'settings_idle_off'))}</option>
                  <option value="120">${escapeHtml(t(lang, 'settings_idle_2m'))}</option>
                  <option value="300">${escapeHtml(t(lang, 'settings_idle_5m'))}</option>
                  <option value="600">${escapeHtml(t(lang, 'settings_idle_10m'))}</option>
                  <option value="1800">${escapeHtml(t(lang, 'settings_idle_30m'))}</option>
                </select>
              </div>
            </div>

            <div class="settings-field">
              <label for="setting-ui-externalBrowserMode" class="settings-label">${escapeHtml(t(lang, 'settings_ext_browser'))}</label>
              <select id="setting-ui-externalBrowserMode" name="ui.externalBrowserMode" class="settings-select">
                <option value="app_window">${escapeHtml(t(lang, 'settings_ext_browser_app'))}</option>
                <option value="system">${escapeHtml(t(lang, 'settings_ext_browser_system'))}</option>
                <option value="builtin">${escapeHtml(t(lang, 'settings_ext_browser_builtin'))}</option>
              </select>
            </div>

            <label class="settings-toggle-row" for="setting-ui-minimizeToTray">
              <span class="settings-toggle-copy">
                <span class="settings-toggle-title">${escapeHtml(t(lang, 'settings_tray_title'))}</span>
                <span class="settings-toggle-desc">${escapeHtml(t(lang, 'settings_tray_desc'))}</span>
              </span>
              <input type="checkbox" id="setting-ui-minimizeToTray" name="ui.minimizeToTray" class="settings-checkbox">
            </label>
          </fieldset>

          <fieldset class="settings-fieldset">
            <legend class="settings-legend">${escapeHtml(t(lang, 'settings_group_ext'))}</legend>

            <label class="settings-toggle-row" for="setting-extraction-lightpandaEnabled">
              <span class="settings-toggle-copy">
                <span class="settings-toggle-title">${escapeHtml(t(lang, 'settings_lp_title'))}</span>
                <span class="settings-toggle-desc">${escapeHtml(t(lang, 'settings_lp_desc'))}</span>
              </span>
              <input type="checkbox" id="setting-extraction-lightpandaEnabled" name="extraction.lightpandaEnabled" class="settings-checkbox">
            </label>

            <label class="settings-toggle-row" for="setting-memory-qdrantEnabled">
              <span class="settings-toggle-copy">
                <span class="settings-toggle-title">${escapeHtml(t(lang, 'settings_qdrant_title'))}</span>
                <span class="settings-toggle-desc">${escapeHtml(t(lang, 'settings_qdrant_desc'))}</span>
              </span>
              <input type="checkbox" id="setting-memory-qdrantEnabled" name="memory.qdrantEnabled" class="settings-checkbox">
            </label>
          </fieldset>

          <fieldset id="settings-desktop-only-group" class="settings-fieldset settings-fieldset-desktop">
            <legend class="settings-legend">
              <span>${escapeHtml(t(lang, 'settings_group_hw'))}</span>
              <span id="settings-desktop-mode-badge" class="de-pill de-pill-neutral">${escapeHtml(t(lang, 'settings_mode_web'))}</span>
            </legend>
            <p id="settings-desktop-note" class="settings-desktop-note">
              ${escapeHtml(t(lang, 'settings_desktop_note'))}
            </p>
            <div class="settings-grid-2">
              <div class="settings-field">
                <label for="setting-llm-backend" class="settings-label">${escapeHtml(t(lang, 'settings_llm_backend'))}</label>
                <select id="setting-llm-backend" name="llm.backend" class="settings-select" disabled>
                  <option value="auto">${escapeHtml(t(lang, 'settings_backend_auto'))}</option>
                  <option value="cuda">${escapeHtml(t(lang, 'settings_backend_cuda'))}</option>
                  <option value="vulkan">${escapeHtml(t(lang, 'settings_backend_vulkan'))}</option>
                  <option value="metal">${escapeHtml(t(lang, 'settings_backend_metal'))}</option>
                  <option value="cpu">${escapeHtml(t(lang, 'settings_backend_cpu'))}</option>
                </select>
              </div>
              <div class="settings-field">
                <label for="setting-llm-gpuLayers" class="settings-label">${escapeHtml(t(lang, 'settings_gpu_layers'))}</label>
                <input type="text" id="setting-llm-gpuLayers" name="llm.gpuLayers" class="settings-input tabular-nums" value="auto" placeholder="${escapeHtml(t(lang, 'settings_gpu_layers_ph'))}" disabled>
              </div>
            </div>
            <div class="settings-field">
              <label for="setting-storage-modelsDir" class="settings-label">${escapeHtml(t(lang, 'settings_models_dir'))}</label>
              <input type="text" id="setting-storage-modelsDir" name="storage.modelsDir" class="settings-input" placeholder="${escapeHtml(t(lang, 'settings_models_dir_ph'))}" disabled>
            </div>
          </fieldset>

          <section class="settings-secrets-box" aria-label="${escapeHtml(t(lang, 'settings_secrets_aria'))}">
            <span class="settings-secrets-title">${escapeHtml(t(lang, 'settings_secrets_title'))}</span>
            <div id="settings-secrets-summary" class="settings-secrets-summary">${escapeHtml(t(lang, 'settings_secrets_loading'))}</div>
          </section>

          <div id="settings-feedback" class="de-inline-feedback" role="status" aria-live="polite" hidden></div>

          <footer class="de-modal-footer settings-footer">
            <button type="button" id="settings-cancel-btn" class="de-btn de-btn-ghost">${escapeHtml(t(lang, 'settings_cancel'))}</button>
            <button type="submit" id="settings-save-btn" class="de-btn de-btn-primary">${escapeHtml(t(lang, 'settings_save'))}</button>
          </footer>
        </form>
      </div>
    </div>
  `.trim();
}

/**
 * Renderiza o palco principal (#main-stage):
 * - Home vazia (.stage-empty): wordmark centralizado + subtítulo + Composer imediatamente abaixo + chips.
 * - Thread (.stage-thread): header enxuto + cards de turnos + composer ancorado no rodapé.
 */
function renderMainStage(activeConversation = null, envStatus = {}) {
  const uiCfg = envStatus.config?.ui || {};
  const uiLang = normalizeUiLang(envStatus.uiLang || uiCfg.language);
  const turns = Array.isArray(activeConversation?.turns) ? activeConversation.turns : [];
  const hasTurns = turns.length > 0;
  const stageModeClass = hasTurns ? 'stage-thread' : 'stage-empty';

  const emptyHero = !hasTurns
    ? `
      <div id="empty-hero" class="empty-hero">
        <h1 class="hero-brand-heading">
          ${renderDeepEvilLogo('logo-xl')}
        </h1>
        <p class="hero-subtitle">${escapeHtml(t(uiLang, 'hero_subtitle'))}</p>
      </div>
    `
    : '';

  const heroSuggestions = !hasTurns
    ? `
      <div id="hero-suggestions" class="hero-suggestions" aria-label="${escapeHtml(t(uiLang, 'hero_suggestions_aria'))}">
        <button type="button" class="suggestion-chip" data-suggest="${escapeHtml(t(uiLang, 'hero_chip_1_query'))}">
          ${escapeHtml(t(uiLang, 'hero_chip_1_label'))}
        </button>
        <button type="button" class="suggestion-chip" data-suggest="${escapeHtml(t(uiLang, 'hero_chip_2_query'))}">
          ${escapeHtml(t(uiLang, 'hero_chip_2_label'))}
        </button>
        <button type="button" class="suggestion-chip" data-suggest="${escapeHtml(t(uiLang, 'hero_chip_3_query'))}">
          ${escapeHtml(t(uiLang, 'hero_chip_3_label'))}
        </button>
      </div>
    `
    : '';

  const turnsHtml = turns
    .map((turn, idx) =>
      renderTurnCard(turn, {
        uiLang,
        isLive: turn.status === 'pending',
        isPrimaryHeading: idx === 0
      })
    )
    .join('\n');

  const uiLangOptionsHtml = SUPPORTED_UI_LANGUAGES.map(
    (item) =>
      `<option value="${escapeHtml(item.code)}"${item.code === uiLang ? ' selected' : ''} title="${escapeHtml(item.label)}">${escapeHtml(item.shortLabel)}</option>`
  ).join('');

  const topBar = `
    <header class="stage-topbar" aria-label="${escapeHtml(t(uiLang, 'topbar_aria'))}">
      <div class="topbar-left">
        <button
          type="button"
          id="mobile-menu-btn"
          class="topbar-icon-btn mobile-only-btn"
          aria-controls="app-sidebar"
          aria-expanded="false"
          aria-label="${escapeHtml(t(uiLang, 'sidebar_open_mobile'))}"
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <line x1="3" y1="6" x2="21" y2="6"></line>
            <line x1="3" y1="12" x2="21" y2="12"></line>
            <line x1="3" y1="18" x2="21" y2="18"></line>
          </svg>
        </button>
        <button
          type="button"
          id="sidebar-expand-btn"
          class="topbar-icon-btn desktop-expand-btn"
          aria-controls="app-sidebar"
          aria-expanded="true"
          aria-label="${escapeHtml(t(uiLang, 'sidebar_expand'))}"
          title="${escapeHtml(t(uiLang, 'sidebar_expand'))}"
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <rect x="3" y="3" width="18" height="18" rx="2"></rect>
            <line x1="9" y1="3" x2="9" y2="21"></line>
          </svg>
        </button>
        <span class="topbar-mobile-brand mobile-only-brand" aria-hidden="true">DeepEvil</span>
      </div>
      <div class="topbar-right">
        <button
          type="button"
          class="topbar-model-pill topbar-model-trigger"
          id="top-bar-llm-badge"
          aria-haspopup="dialog"
          aria-controls="model-manager-modal"
          title="${escapeHtml(t(uiLang, 'topbar_model_title'))}"
        >
          <span class="status-dot-inline" aria-hidden="true"></span>
          <span class="topbar-model-name">${escapeHtml(envStatus.model || 'granite4.2:latest')}</span>
          <svg class="topbar-pill-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="6 9 12 15 18 9"></polyline>
          </svg>
        </button>
        <button
          type="button"
          id="open-onboarding-btn"
          class="topbar-action-btn"
          aria-haspopup="dialog"
          aria-controls="onboarding-modal"
          aria-label="${escapeHtml(t(uiLang, 'topbar_tiers_aria'))}"
          title="${escapeHtml(t(uiLang, 'topbar_tiers_title'))}"
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <rect x="4" y="4" width="16" height="16" rx="2"></rect>
            <rect x="9" y="9" width="6" height="6"></rect>
            <path d="M9 1v3"></path><path d="M15 1v3"></path>
            <path d="M9 20v3"></path><path d="M15 20v3"></path>
            <path d="M20 9h3"></path><path d="M20 14h3"></path>
            <path d="M1 9h3"></path><path d="M1 14h3"></path>
          </svg>
          <span class="topbar-action-label">${escapeHtml(t(uiLang, 'topbar_tiers_label'))}</span>
        </button>
        <div class="topbar-lang-pill" title="${escapeHtml(t(uiLang, 'topbar_lang_title'))}">
          <svg class="topbar-lang-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="10"></circle>
            <line x1="2" y1="12" x2="22" y2="12"></line>
            <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"></path>
          </svg>
          <label for="ui-lang-select" class="sr-only">${escapeHtml(t(uiLang, 'topbar_lang_label'))}</label>
          <select id="ui-lang-select" class="topbar-lang-select" aria-label="${escapeHtml(t(uiLang, 'topbar_lang_label'))}">
            ${uiLangOptionsHtml}
          </select>
        </div>
        <button
          type="button"
          id="open-settings-btn"
          class="topbar-icon-btn"
          aria-haspopup="dialog"
          aria-controls="settings-modal"
          aria-label="${escapeHtml(t(uiLang, 'topbar_settings_aria'))}"
          title="${escapeHtml(t(uiLang, 'topbar_settings_title'))}"
        >
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="3"></circle>
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
          </svg>
        </button>
      </div>
    </header>
    <div id="runtime-alert-banner" class="runtime-alert-banner" role="alert" hidden></div>
  `;

  return `
    <div id="stage-shell" class="stage-shell ${stageModeClass}">
      ${topBar}
      <div class="stage-content-wrap">
        <div id="conversation-scroll" class="conversation-scroll">
          ${emptyHero}
          <div id="conversation-turns" class="conversation-turns">
            ${turnsHtml}
          </div>
        </div>
        ${renderComposerForm(activeConversation, false, {
          uiLang,
          models: envStatus.models || [],
          activeModel: envStatus.model || '',
          activeScope: uiCfg.defaultScope || 'global',
          activeLang: uiCfg.language || uiLang,
          activeFocus: uiCfg.defaultFocus || 'web'
        })}
        ${heroSuggestions}
      </div>
    </div>
  `.trim();
}

/**
 * Renderiza o documento HTML completo da aplicação DeepEvil (Graphite & Obsidian Sovereign Dark, WCAG 2.1 AA/AAA).
 */
function renderFullPage({ conversations = [], activeConversation = null, envStatus = {} }) {
  const uiLang = normalizeUiLang(envStatus.uiLang || envStatus.config?.ui?.language);
  const pageTitle = activeConversation?.title
    ? `${activeConversation.title} — DeepEvil`
    : 'DeepEvil';
  const onboardingCompleted = Boolean(envStatus.config?.onboardingCompleted);
  const desktopMode = Boolean(envStatus.desktopMode);
  const resolvedEnvStatus = { ...envStatus, uiLang };

  return `<!DOCTYPE html>
<html lang="${escapeHtml(uiLang)}" data-ui-lang="${escapeHtml(uiLang)}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="htmx-config" content='{"allowEval":false,"allowScriptTags":false,"selfRequestsOnly":true,"includeIndicatorStyles":false}'>
  <title>${escapeHtml(pageTitle)}</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg?v=deepevil-11">
  <link rel="shortcut icon" href="/favicon.ico?v=deepevil-11">
  <link rel="stylesheet" href="/styles.css?v=deepevil-11">
  <script src="/vendor/htmx.min.js" defer></script>
  <script src="/i18n.js?v=deepevil-11" defer></script>
  <script src="/desktop-bridge.js?v=deepevil-11" defer></script>
  <script src="/app.js?v=deepevil-11" defer></script>
</head>
<body>
  <a href="#main-stage" class="skip-link">${escapeHtml(t(uiLang, 'skip_to_main'))}</a>

  <div id="sidebar-backdrop" class="sidebar-backdrop" hidden></div>

  <div
    id="app-shell"
    class="app-shell"
    data-onboarding-completed="${onboardingCompleted ? 'true' : 'false'}"
    data-desktop-mode="${desktopMode ? 'true' : 'false'}"
  >
    <!-- Barra Lateral: Histórico de Pesquisas -->
    <aside id="app-sidebar" class="app-sidebar" aria-label="${escapeHtml(t(uiLang, 'sidebar_aria'))}">
      <div class="sidebar-header">
        <div class="sidebar-brand-row">
          <a
            href="/"
            hx-get="/new"
            hx-target="#main-stage"
            hx-push-url="/"
            class="brand-logo"
          >
            <span class="brand-mark" aria-hidden="true">
              ${renderDeepEvilDIcon(24, 'sidebar-d-clip')}
            </span>
            <span class="brand-text">
              ${renderDeepEvilLogo('logo-sm')}
            </span>
          </a>

          <button
            type="button"
            id="sidebar-collapse-btn"
            class="sidebar-collapse-btn"
            aria-label="${escapeHtml(t(uiLang, 'sidebar_collapse'))}"
            title="${escapeHtml(t(uiLang, 'sidebar_collapse'))}"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <polyline points="15 18 9 12 15 6"></polyline>
            </svg>
          </button>

          <button
            type="button"
            id="mobile-close-drawer-btn"
            class="sidebar-collapse-btn mobile-only-close"
            aria-label="${escapeHtml(t(uiLang, 'sidebar_close_mobile'))}"
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <line x1="18" y1="6" x2="6" y2="18"></line>
              <line x1="6" y1="6" x2="18" y2="18"></line>
            </svg>
          </button>
        </div>

        <a
          href="/"
          hx-get="/new"
          hx-target="#main-stage"
          hx-push-url="/"
          class="new-thread-btn"
          title="${escapeHtml(t(uiLang, 'sidebar_new_research_title'))}"
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <line x1="12" y1="5" x2="12" y2="19"></line>
            <line x1="5" y1="12" x2="19" y2="12"></line>
          </svg>
          <span>${escapeHtml(t(uiLang, 'sidebar_new_research'))}</span>
        </a>

        <div class="sidebar-search-wrap">
          <svg class="sidebar-search-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="11" cy="11" r="8"></circle>
            <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
          </svg>
          <label for="sidebar-search-input" class="sr-only">${escapeHtml(t(uiLang, 'sidebar_filter_label'))}</label>
          <input
            type="search"
            id="sidebar-search-input"
            class="sidebar-search-input"
            placeholder="${escapeHtml(t(uiLang, 'sidebar_filter_placeholder'))}"
            autocomplete="off"
          >
        </div>
      </div>

      <div class="sidebar-section-label">
        <span>${escapeHtml(t(uiLang, 'sidebar_history_heading'))}</span>
        <span class="sidebar-count tabular-nums" id="sidebar-total-count">${conversations.length}</span>
      </div>

      ${renderSidebarConversations(conversations, activeConversation?.id, false, uiLang)}

      <div class="sidebar-footer">
        <div class="privacy-badge">
          <span class="privacy-dot" aria-hidden="true"></span>
          <span>Local · <code>127.0.0.1</code></span>
        </div>
      </div>
    </aside>

    <!-- Palco Principal DeepEvil -->
    <main id="main-stage" class="app-main" tabindex="-1">
      ${renderMainStage(activeConversation, resolvedEnvStatus)}
    </main>

    <!-- Painel Lateral Split-View Source Reader -->
    ${renderSplitViewReaderPanel(uiLang)}
  </div>

  <!-- Modais Desktop UX: Hardware Onboarding, Seletor 5 Tiers eriktonon/* e Configurações -->
  ${renderOnboardingModal(uiLang)}
  ${renderModelManagerModal(uiLang)}
  ${renderSettingsModal(uiLang)}
</body>
</html>`;
}

module.exports = {
  READER_SANDBOX_CSS,
  READER_SANDBOX_STYLE_CSP_HASH,
  buildReaderSandboxSrcdoc,
  escapeHtml,
  renderDeepEvilLogo,
  renderDeepEvilDIcon,
  renderTopSourcesStrip,
  extractKeyConceptsFromTurn,
  buildContextualFollowUps,
  renderAnswerMarkdownWithFootnotes,
  renderTurnSourcesFootnotes,
  renderPipelineStatusBadge,
  renderTurnCard,
  renderSidebarConversations,
  renderComposerContextSlot,
  renderComposerForm,
  renderSplitViewReaderPanel,
  renderOnboardingModal,
  renderModelManagerModal,
  renderSettingsModal,
  renderMainStage,
  renderFullPage
};
