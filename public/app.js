'use strict';

(function () {
  const MAX_ORIGINAL_ANSWER_CACHE = 20;

  function getActiveUiLang() {
    if (window.DeepEvilI18n && typeof window.DeepEvilI18n.getBrowserUiLang === 'function') {
      return window.DeepEvilI18n.getBrowserUiLang();
    }
    return (
      (document.documentElement &&
        (document.documentElement.getAttribute('data-ui-lang') || document.documentElement.lang)) ||
      'en'
    );
  }

  function t(key, vars) {
    if (window.DeepEvilI18n && typeof window.DeepEvilI18n.tClient === 'function') {
      return window.DeepEvilI18n.tClient(key, vars);
    }
    return key;
  }

  const STORAGE_KEYS = {
    model: 'deepevil_selected_model',
    focus: 'deepevil_selected_focus',
    scope: 'deepevil_selected_scope',
    lang: 'deepevil_selected_lang',
    sidebarCollapsed: 'deepevil_sidebar_collapsed'
  };

  // Estado global controlado de streams SSE únicos (1 EventSource por turnId)
  const activeStreams = new Map();
  let streamGenerationCounter = 0;

  // Estado do Popover Flutuante de Citação (WCAG 1.4.13)
  let activeCitationRef = null;
  let activeCitationPopover = null;
  let citationCloseTimer = null;

  // Estado do Combobox de Modelos
  let modelCatalog = [];
  let comboboxFiltered = [];
  let comboboxActiveIndex = -1;
  let comboboxOpen = false;

  // Estado do Mobile Drawer
  let drawerPreviouslyFocused = null;

  function safeStorageGet(key) {
    try {
      return window.localStorage ? window.localStorage.getItem(key) : null;
    } catch (_) {
      return null;
    }
  }

  function safeStorageSet(key, value) {
    try {
      if (window.localStorage) {
        window.localStorage.setItem(key, value);
      }
    } catch (_) {
      // Ignora erro de quota ou modo privado
    }
  }

  function prefersReducedMotion() {
    return (
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    );
  }

  function isMobileViewport() {
    return typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 860px)').matches;
  }

  function isEditableTarget(el) {
    if (!el) return false;
    const tag = String(el.tagName || '').toLowerCase();
    return tag === 'input' || tag === 'textarea' || tag === 'select' || Boolean(el.isContentEditable);
  }

  // =========================================================================
  // 1. LRU Cache para respostas originais antes da tradução (máx. 20 turnos)
  // =========================================================================
  function getOriginalAnswerCache() {
    if (!(window.__deepevilOriginalAnswers instanceof Map)) {
      window.__deepevilOriginalAnswers = new Map();
    }
    return window.__deepevilOriginalAnswers;
  }

  function setOriginalAnswerCache(turnId, html) {
    const key = String(turnId);
    const cache = getOriginalAnswerCache();
    if (cache.has(key)) {
      cache.delete(key);
    }
    cache.set(key, html);
    while (cache.size > MAX_ORIGINAL_ANSWER_CACHE) {
      const oldestKey = cache.keys().next().value;
      cache.delete(oldestKey);
    }
  }

  // =========================================================================
  // 2. Fallback de auto-grow para textarea quando field-sizing não existe
  // =========================================================================
  function syncTextareaGrowMirror(textarea) {
    if (textarea && textarea.parentNode && textarea.parentNode.classList.contains('growable-textarea')) {
      textarea.parentNode.dataset.replicatedValue = textarea.value;
    }
  }

  function bindTextareaAutoGrow(root) {
    if (typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('field-sizing', 'content')) {
      return;
    }
    const textareas = (root || document).querySelectorAll('.growable-textarea > textarea');
    textareas.forEach((textarea) => {
      if (textarea.dataset.growBound) return;
      textarea.dataset.growBound = '1';
      textarea.addEventListener('input', () => syncTextareaGrowMirror(textarea));
    });
  }

  // =========================================================================
  // 3. Smart Stick-to-Bottom Scroll + Reduced Motion
  // =========================================================================
  function isUserNearBottom(thresholdPx = 120) {
    const docEl = document.documentElement;
    const scrollBottom = window.scrollY + window.innerHeight;
    return docEl.scrollHeight - scrollBottom <= thresholdPx;
  }

  function smartScrollToBottom() {
    if (!isUserNearBottom(120)) return;
    window.scrollTo({
      top: document.documentElement.scrollHeight,
      behavior: prefersReducedMotion() ? 'auto' : 'smooth'
    });
  }

  function scrollTurnToTop(turnId) {
    const turnCard = document.getElementById(`turn-${turnId}`);
    if (!turnCard) return;
    const rect = turnCard.getBoundingClientRect();
    const targetY = Math.max(0, window.scrollY + rect.top - 64);
    window.scrollTo({
      top: targetY,
      behavior: prefersReducedMotion() ? 'auto' : 'smooth'
    });
  }

  // =========================================================================
  // 4. Controlador SSE Único (1 EventSource por turnId, timer vivo, reconnect)
  // =========================================================================
  function updateLiveTimerDom(turnId, startedAt) {
    const statusSlot = document.getElementById(`turn-status-${turnId}`);
    if (!statusSlot) return;
    const timerEl = statusSlot.querySelector('[data-live-timer]');
    if (!timerEl) return;
    const elapsedSec = Math.max(0, (Date.now() - startedAt) / 1000).toFixed(1);
    timerEl.textContent = `${elapsedSec}s`;
  }

  function closeTurnStream(turnId) {
    const key = String(turnId || '');
    const entry = activeStreams.get(key);
    if (!entry) return;
    if (entry.timerInterval) {
      clearInterval(entry.timerInterval);
    }
    try {
      entry.es.close();
    } catch (_) {
      // Ignora erro ao encerrar EventSource
    }
    activeStreams.delete(key);
  }

  function pruneOrphanStreams() {
    for (const key of Array.from(activeStreams.keys())) {
      if (!document.getElementById(`turn-${key}`)) {
        closeTurnStream(key);
      }
    }
  }

  function resetRewriteButton(turnId) {
    const btn = document.querySelector(`[data-rewrite-turn="${CSS.escape(String(turnId))}"]`);
    if (!btn) return;
    btn.disabled = false;
    const orig = btn.getAttribute('data-orig-label') || t('action_rewrite');
    const labelEl = btn.querySelector('.rewrite-btn-label');
    if (labelEl) {
      labelEl.textContent = orig;
    } else {
      btn.textContent = orig;
    }
  }

  function renderReconnectBanner(turnId, statusSlot) {
    if (!statusSlot) return;
    const wrapper = document.createElement('div');
    wrapper.className = 'pipeline-status status-error';
    wrapper.setAttribute('data-status', 'error');

    const mainRow = document.createElement('div');
    mainRow.className = 'pipeline-status-main';

    const dot = document.createElement('span');
    dot.className = 'status-indicator';
    dot.setAttribute('aria-hidden', 'true');

    const msg = document.createElement('span');
    msg.className = 'status-text';
    msg.textContent = t('pipeline_reconnect_msg');

    const reconnectBtn = document.createElement('button');
    reconnectBtn.type = 'button';
    reconnectBtn.className = 'pipeline-reconnect-btn';
    reconnectBtn.setAttribute('data-reconnect-turn', String(turnId));
    reconnectBtn.textContent = t('pipeline_reconnect_btn');

    mainRow.appendChild(dot);
    mainRow.appendChild(msg);
    mainRow.appendChild(reconnectBtn);
    wrapper.appendChild(mainRow);

    statusSlot.replaceChildren(wrapper);
  }

  function connectTurnStream(turnId, options) {
    const key = String(turnId || '').trim();
    if (!key) return;

    const opts = typeof options === 'boolean' ? { shouldScroll: options } : (options || {});
    const shouldScroll = opts.shouldScroll !== false;

    // Fecha stream anterior do mesmo turno (evita concorrência e garante geração única)
    closeTurnStream(key);

    const generation = ++streamGenerationCounter;
    const startedAt = Date.now();

    const turnCard = document.getElementById(`turn-${key}`);
    const streamContainer = document.getElementById(`sse-container-${key}`);
    const statusSlot = document.getElementById(`turn-status-${key}`);
    const answerSlot = document.getElementById(`turn-answer-${key}`);
    const sourcesSlot = document.getElementById(`turn-sources-${key}`);

    if (turnCard) turnCard.classList.add('turn-card-live');
    if (answerSlot) answerSlot.setAttribute('aria-busy', 'true');

    if (shouldScroll) {
      scrollTurnToTop(key);
    }

    const es = new window.EventSource(`/stream/${encodeURIComponent(key)}`);

    const timerInterval = window.setInterval(() => {
      const current = activeStreams.get(key);
      if (!current || current.generation !== generation) {
        clearInterval(timerInterval);
        return;
      }
      updateLiveTimerDom(key, startedAt);
    }, 100);

    activeStreams.set(key, {
      es,
      generation,
      timerInterval,
      startedAt
    });

    const isCurrent = () => {
      const cur = activeStreams.get(key);
      return Boolean(cur && cur.generation === generation);
    };

    es.addEventListener('status', (e) => {
      if (!isCurrent()) return;
      const slot = document.getElementById(`turn-status-${key}`);
      if (slot && e.data) {
        slot.innerHTML = e.data;
        updateLiveTimerDom(key, startedAt);
      }
    });

    es.addEventListener('sources', (e) => {
      if (!isCurrent()) return;
      const slot = document.getElementById(`turn-sources-${key}`);
      if (slot && e.data) {
        slot.innerHTML = e.data;
        smartScrollToBottom();
      }
    });

    es.addEventListener('answer', (e) => {
      if (!isCurrent()) return;
      const slot = document.getElementById(`turn-answer-${key}`);
      if (slot && e.data) {
        hideActiveCitationPopover();
        slot.innerHTML = e.data;
        smartScrollToBottom();
      }
    });

    es.addEventListener('done', () => {
      if (!isCurrent()) return;
      closeTurnStream(key);
      const card = document.getElementById(`turn-${key}`);
      if (card) card.classList.remove('turn-card-live');
      const ans = document.getElementById(`turn-answer-${key}`);
      if (ans) ans.setAttribute('aria-busy', 'false');
      if (streamContainer) streamContainer.removeAttribute('data-stream-turn');
      resetRewriteButton(key);
    });

    es.onerror = () => {
      if (!isCurrent()) return;
      closeTurnStream(key);
      const card = document.getElementById(`turn-${key}`);
      if (card) card.classList.remove('turn-card-live');
      const ans = document.getElementById(`turn-answer-${key}`);
      if (ans) ans.setAttribute('aria-busy', 'false');
      resetRewriteButton(key);
      const slot = document.getElementById(`turn-status-${key}`);
      renderReconnectBanner(key, slot);
    };
  }

  function ensureLiveStreamsConnected(root) {
    pruneOrphanStreams();
    const containers = (root || document).querySelectorAll('[data-stream-turn]');
    containers.forEach((container) => {
      const turnId = container.getAttribute('data-stream-turn');
      if (turnId && !activeStreams.has(String(turnId))) {
        connectTurnStream(turnId, { shouldScroll: true });
      }
    });
  }

  // =========================================================================
  // 5. Popover Flutuante de Citação (WCAG 1.4.13 — Hoverable, Dismissible, Persistent)
  // =========================================================================
  function clearCitationCloseTimer() {
    if (citationCloseTimer) {
      clearTimeout(citationCloseTimer);
      citationCloseTimer = null;
    }
  }

  function hideActiveCitationPopover() {
    clearCitationCloseTimer();
    if (activeCitationPopover) {
      activeCitationPopover.classList.remove('is-open');
      activeCitationPopover.setAttribute('aria-hidden', 'true');
      activeCitationPopover.style.left = '';
      activeCitationPopover.style.top = '';
    }
    activeCitationRef = null;
    activeCitationPopover = null;
  }

  function positionCitationPopover(triggerEl, popoverEl) {
    if (!triggerEl || !popoverEl) return;
    const rect = triggerEl.getBoundingClientRect();
    const vw = window.innerWidth || document.documentElement.clientWidth;
    const vh = window.innerHeight || document.documentElement.clientHeight;

    // Se o trigger saiu da tela, fecha
    if (rect.bottom < 0 || rect.top > vh) {
      hideActiveCitationPopover();
      return;
    }

    const margin = 12;
    const popWidth = Math.min(330, vw - margin * 2);
    popoverEl.style.width = `${popWidth}px`;

    // Mede altura após mostrar
    const popRect = popoverEl.getBoundingClientRect();
    const popHeight = popRect.height || 140;

    let left = rect.left + rect.width / 2 - popWidth / 2;
    left = Math.max(margin, Math.min(left, vw - popWidth - margin));

    let top = rect.top - popHeight - 8;
    if (top < margin) {
      top = rect.bottom + 8;
    }
    if (top + popHeight > vh - margin) {
      top = Math.max(margin, vh - popHeight - margin);
    }

    popoverEl.style.left = `${Math.round(left)}px`;
    popoverEl.style.top = `${Math.round(top)}px`;
  }

  function openCitationPopover(refEl) {
    if (!refEl) return;
    const popoverEl = refEl.querySelector('.citation-popover');
    const triggerEl = refEl.querySelector('.citation-link');
    if (!popoverEl || !triggerEl) return;

    clearCitationCloseTimer();
    if (activeCitationPopover && activeCitationPopover !== popoverEl) {
      hideActiveCitationPopover();
    }

    activeCitationRef = refEl;
    activeCitationPopover = popoverEl;
    popoverEl.classList.add('is-open');
    popoverEl.setAttribute('aria-hidden', 'false');
    positionCitationPopover(triggerEl, popoverEl);
  }

  function scheduleCloseCitationPopover() {
    clearCitationCloseTimer();
    citationCloseTimer = window.setTimeout(() => {
      hideActiveCitationPopover();
    }, 160);
  }

  document.addEventListener('mouseover', (event) => {
    const refEl = event.target.closest('.footnote-ref');
    if (refEl) {
      openCitationPopover(refEl);
      return;
    }
    if (activeCitationPopover && activeCitationPopover.contains(event.target)) {
      clearCitationCloseTimer();
    }
  });

  document.addEventListener('mouseout', (event) => {
    if (!activeCitationRef) return;
    const related = event.relatedTarget;
    if (related && (activeCitationRef.contains(related) || (activeCitationPopover && activeCitationPopover.contains(related)))) {
      return;
    }
    const leavingRef = event.target.closest('.footnote-ref');
    if (leavingRef === activeCitationRef) {
      scheduleCloseCitationPopover();
    }
  });

  document.addEventListener('focusin', (event) => {
    const refEl = event.target.closest('.footnote-ref');
    if (refEl) {
      openCitationPopover(refEl);
    } else if (activeCitationRef && !activeCitationRef.contains(event.target)) {
      hideActiveCitationPopover();
    }
  });

  window.addEventListener(
    'scroll',
    () => {
      if (activeCitationRef && activeCitationPopover) {
        const triggerEl = activeCitationRef.querySelector('.citation-link');
        positionCitationPopover(triggerEl, activeCitationPopover);
      }
    },
    { passive: true }
  );

  window.addEventListener('resize', () => {
    if (activeCitationRef && activeCitationPopover) {
      const triggerEl = activeCitationRef.querySelector('.citation-link');
      positionCitationPopover(triggerEl, activeCitationPopover);
    }
    if (!isMobileViewport()) {
      closeMobileDrawer(false);
      closeMobileOptionsPopover();
    }
  });

  // =========================================================================
  // 6. Combobox Pesquisável para Modelos Ollama (81+ modelos) + Persistência 4 Controles
  // =========================================================================
  function updateTopModelBadge(modelName) {
    const topBadge = document.getElementById('top-bar-llm-badge');
    if (!topBadge || !modelName) return;

    const dot = document.createElement('span');
    dot.className = 'status-dot-inline';
    dot.setAttribute('aria-hidden', 'true');

    const nameSpan = document.createElement('span');
    nameSpan.className = 'topbar-model-name';
    nameSpan.textContent = String(modelName);

    const svgNS = 'http://www.w3.org/2000/svg';
    const chev = document.createElementNS(svgNS, 'svg');
    chev.setAttribute('class', 'topbar-pill-chevron');
    chev.setAttribute('width', '12');
    chev.setAttribute('height', '12');
    chev.setAttribute('viewBox', '0 0 24 24');
    chev.setAttribute('fill', 'none');
    chev.setAttribute('stroke', 'currentColor');
    chev.setAttribute('stroke-width', '2.2');
    chev.setAttribute('stroke-linecap', 'round');
    chev.setAttribute('stroke-linejoin', 'round');
    chev.setAttribute('aria-hidden', 'true');
    const poly = document.createElementNS(svgNS, 'polyline');
    poly.setAttribute('points', '6 9 12 15 18 9');
    chev.appendChild(poly);

    topBadge.replaceChildren(dot, nameSpan, chev);
  }

  function readModelCatalogFromSelect(selectEl) {
    if (!selectEl) return [];
    return Array.from(selectEl.options).map((opt) => {
      const name = opt.value;
      const fullLabel = opt.textContent || name;
      const badgeMatch = fullLabel.match(/\(([^)]+)\)\s*$/);
      const badge = badgeMatch ? badgeMatch[1] : '';
      return {
        name,
        label: fullLabel,
        badge
      };
    });
  }

  function closeModelCombobox(restoreValue) {
    const inputEl = document.getElementById('model-combobox-input');
    const popoverEl = document.getElementById('model-combobox-popover');
    const selectEl = document.getElementById('model-select');
    comboboxOpen = false;
    comboboxActiveIndex = -1;
    if (popoverEl) popoverEl.hidden = true;
    if (inputEl) {
      inputEl.setAttribute('aria-expanded', 'false');
      inputEl.removeAttribute('aria-activedescendant');
      if (restoreValue && selectEl && selectEl.value) {
        inputEl.value = selectEl.value;
      }
    }
  }

  function selectModelValue(modelName) {
    const selectEl = document.getElementById('model-select');
    const inputEl = document.getElementById('model-combobox-input');
    if (!selectEl || !modelName) return;

    const exists = Array.from(selectEl.options).some((opt) => opt.value === modelName);
    if (!exists) return;

    selectEl.value = modelName;
    selectEl.dataset.activeModel = modelName;
    if (inputEl) {
      inputEl.value = modelName;
    }
    safeStorageSet(STORAGE_KEYS.model, modelName);
    updateTopModelBadge(modelName);
    selectEl.dispatchEvent(new Event('change', { bubbles: true }));
    closeModelCombobox(false);
  }

  function renderModelComboboxList(filterQuery) {
    const listboxEl = document.getElementById('model-combobox-listbox');
    const countEl = document.getElementById('model-combobox-count');
    const inputEl = document.getElementById('model-combobox-input');
    const selectEl = document.getElementById('model-select');
    if (!listboxEl) return;

    const currentVal = selectEl ? selectEl.value : '';
    const terms = String(filterQuery || '')
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);

    comboboxFiltered = terms.length === 0
      ? modelCatalog.slice()
      : modelCatalog.filter((item) => {
          const hay = `${item.name} ${item.badge}`.toLowerCase();
          return terms.every((t) => hay.includes(t));
        });

    if (countEl) {
      countEl.textContent =
        comboboxFiltered.length === modelCatalog.length
          ? t('composer_model_count_all', { count: modelCatalog.length })
          : t('composer_model_count_filtered', {
              shown: comboboxFiltered.length,
              total: modelCatalog.length
            });
    }

    const fragment = document.createDocumentFragment();
    if (comboboxFiltered.length === 0) {
      const emptyLi = document.createElement('li');
      emptyLi.className = 'model-combobox-empty';
      emptyLi.setAttribute('role', 'option');
      emptyLi.setAttribute('aria-disabled', 'true');
      emptyLi.textContent = t('composer_model_empty');
      fragment.appendChild(emptyLi);
      comboboxActiveIndex = -1;
    } else {
      let defaultIdx = comboboxFiltered.findIndex((item) => item.name === currentVal);
      if (defaultIdx === -1) defaultIdx = 0;
      if (comboboxActiveIndex < 0 || comboboxActiveIndex >= comboboxFiltered.length) {
        comboboxActiveIndex = defaultIdx;
      }

      comboboxFiltered.forEach((item, idx) => {
        const li = document.createElement('li');
        li.id = `model-opt-${idx}`;
        li.className = 'model-combobox-option';
        if (item.name === currentVal) li.classList.add('is-selected');
        if (idx === comboboxActiveIndex) li.classList.add('is-active');
        li.setAttribute('role', 'option');
        li.setAttribute('aria-selected', item.name === currentVal ? 'true' : 'false');
        li.dataset.modelValue = item.name;

        const nameSpan = document.createElement('span');
        nameSpan.className = 'model-opt-name';
        nameSpan.textContent = item.name;
        li.appendChild(nameSpan);

        if (item.badge) {
          const badgeSpan = document.createElement('span');
          badgeSpan.className = 'model-opt-badge tabular-nums';
          badgeSpan.textContent = item.badge;
          li.appendChild(badgeSpan);
        }

        fragment.appendChild(li);
      });
    }

    listboxEl.replaceChildren(fragment);

    if (inputEl && comboboxActiveIndex >= 0 && comboboxFiltered[comboboxActiveIndex]) {
      const activeId = `model-opt-${comboboxActiveIndex}`;
      inputEl.setAttribute('aria-activedescendant', activeId);
      const activeEl = document.getElementById(activeId);
      if (activeEl && typeof activeEl.scrollIntoView === 'function') {
        activeEl.scrollIntoView({ block: 'nearest' });
      }
    } else if (inputEl) {
      inputEl.removeAttribute('aria-activedescendant');
    }
  }

  function openModelCombobox(showAll) {
    const inputEl = document.getElementById('model-combobox-input');
    const popoverEl = document.getElementById('model-combobox-popover');
    const selectEl = document.getElementById('model-select');
    if (!inputEl || !popoverEl || !selectEl) return;

    modelCatalog = readModelCatalogFromSelect(selectEl);
    comboboxOpen = true;
    popoverEl.hidden = false;
    inputEl.setAttribute('aria-expanded', 'true');

    // Decide direção de abertura (acima vs abaixo) conforme viewport
    const inputRect = inputEl.getBoundingClientRect();
    const spaceBelow = (window.innerHeight || 800) - inputRect.bottom;
    const spaceAbove = inputRect.top;
    if (spaceBelow < 260 && spaceAbove > spaceBelow) {
      popoverEl.classList.add('opens-up');
    } else {
      popoverEl.classList.remove('opens-up');
    }

    comboboxActiveIndex = -1;
    renderModelComboboxList(showAll ? '' : inputEl.value);
  }

  function updateComboboxHighlight(newIndex) {
    if (comboboxFiltered.length === 0) return;
    const bounded = Math.max(0, Math.min(newIndex, comboboxFiltered.length - 1));
    comboboxActiveIndex = bounded;

    const listboxEl = document.getElementById('model-combobox-listbox');
    const inputEl = document.getElementById('model-combobox-input');
    if (!listboxEl) return;

    const options = listboxEl.querySelectorAll('.model-combobox-option');
    options.forEach((el, idx) => {
      el.classList.toggle('is-active', idx === bounded);
    });

    const activeEl = options[bounded];
    if (activeEl) {
      if (inputEl) inputEl.setAttribute('aria-activedescendant', activeEl.id);
      if (typeof activeEl.scrollIntoView === 'function') {
        activeEl.scrollIntoView({ block: 'nearest' });
      }
    }
  }

  function bindModelCombobox(root) {
    const inputEl = (root || document).querySelector('#model-combobox-input');
    const toggleBtn = (root || document).querySelector('#model-combobox-toggle');
    const listboxEl = (root || document).querySelector('#model-combobox-listbox');
    const selectEl = (root || document).querySelector('#model-select');

    if (!inputEl || !selectEl) return;

    modelCatalog = readModelCatalogFromSelect(selectEl);
    if (selectEl.value) {
      inputEl.value = selectEl.value;
    }

    if (inputEl.dataset.comboboxBound) return;
    inputEl.dataset.comboboxBound = '1';

    inputEl.addEventListener('focus', () => {
      openModelCombobox(true);
      inputEl.select();
    });

    inputEl.addEventListener('input', () => {
      if (!comboboxOpen) {
        openModelCombobox(false);
      } else {
        comboboxActiveIndex = 0;
        renderModelComboboxList(inputEl.value);
      }
    });

    inputEl.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        if (!comboboxOpen) {
          openModelCombobox(true);
        } else {
          updateComboboxHighlight(comboboxActiveIndex + 1);
        }
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        if (!comboboxOpen) {
          openModelCombobox(true);
        } else {
          updateComboboxHighlight(comboboxActiveIndex - 1);
        }
      } else if (event.key === 'Home' && comboboxOpen) {
        event.preventDefault();
        updateComboboxHighlight(0);
      } else if (event.key === 'End' && comboboxOpen) {
        event.preventDefault();
        updateComboboxHighlight(comboboxFiltered.length - 1);
      } else if (event.key === 'Enter' && comboboxOpen) {
        event.preventDefault();
        if (comboboxActiveIndex >= 0 && comboboxFiltered[comboboxActiveIndex]) {
          selectModelValue(comboboxFiltered[comboboxActiveIndex].name);
        } else {
          closeModelCombobox(true);
        }
      } else if (event.key === 'Escape' && comboboxOpen) {
        event.preventDefault();
        event.stopPropagation();
        closeModelCombobox(true);
      } else if (event.key === 'Tab' && comboboxOpen) {
        closeModelCombobox(true);
      }
    });

    if (toggleBtn && !toggleBtn.dataset.comboboxBound) {
      toggleBtn.dataset.comboboxBound = '1';
      toggleBtn.addEventListener('mousedown', (event) => {
        event.preventDefault();
        if (comboboxOpen) {
          closeModelCombobox(true);
        } else {
          inputEl.focus();
          openModelCombobox(true);
        }
      });
    }

    if (listboxEl && !listboxEl.dataset.comboboxBound) {
      listboxEl.dataset.comboboxBound = '1';
      listboxEl.addEventListener('mousedown', (event) => {
        const opt = event.target.closest('.model-combobox-option');
        if (!opt) return;
        event.preventDefault();
        const val = opt.dataset.modelValue;
        if (val) selectModelValue(val);
      });
    }
  }

  function syncPersistentControls(root) {
    const scopeRoot = root || document;

    const pairs = [
      { selector: '#scope-select', key: STORAGE_KEYS.scope },
      { selector: '#lang-select', key: STORAGE_KEYS.lang },
      { selector: '#focus-select', key: STORAGE_KEYS.focus }
    ];

    pairs.forEach(({ selector, key }) => {
      const el = scopeRoot.querySelector(selector);
      if (!el) return;
      const saved = safeStorageGet(key);
      if (saved && Array.from(el.options).some((opt) => opt.value === saved)) {
        el.value = saved;
      }
      if (!el.dataset.persistBound) {
        el.dataset.persistBound = '1';
        el.addEventListener('change', () => {
          safeStorageSet(key, el.value);
        });
      }
    });

    const selectEl = scopeRoot.querySelector('#model-select');
    if (selectEl) {
      const savedModel = safeStorageGet(STORAGE_KEYS.model);
      if (savedModel && Array.from(selectEl.options).some((opt) => opt.value === savedModel)) {
        selectEl.value = savedModel;
      }
      updateTopModelBadge(selectEl.value);

      if (!selectEl.dataset.modelBound) {
        selectEl.dataset.modelBound = '1';
        selectEl.addEventListener('change', () => {
          safeStorageSet(STORAGE_KEYS.model, selectEl.value);
          updateTopModelBadge(selectEl.value);
          const inputEl = document.getElementById('model-combobox-input');
          if (inputEl && document.activeElement !== inputEl) {
            inputEl.value = selectEl.value;
          }
        });
      }

      bindModelCombobox(scopeRoot);
    }
  }

  async function refreshOllamaModelsDropdown() {
    try {
      const bridge = getDesktopBridge();
      let data = null;
      if (bridge && bridge.isDesktop()) {
        data = await bridge.getModelCatalog();
      }
      if (!data || !Array.isArray(data.models) || data.models.length === 0) {
        const res = await fetch('/api/models', { headers: { Accept: 'application/json' } });
        if (!res.ok) return;
        data = await res.json();
      }
      if (!data || !Array.isArray(data.models) || data.models.length === 0) return;

      const selectEl = document.getElementById('model-select');
      if (!selectEl) return;

      const savedModel = safeStorageGet(STORAGE_KEYS.model) || selectEl.value || data.defaultModel;
      const fragment = document.createDocumentFragment();

      data.models.forEach((m) => {
        const name = typeof m === 'string' ? m : String(m?.name || '');
        if (!name) return;
        const statusTag =
          typeof m === 'object' && m !== null
            ? (m.active
                ? t('mm_badge_active')
                : m.installed
                ? t('mm_badge_installed')
                : m.zeroCopyOllama
                ? '0-Copy'
                : '')
            : '';
        const rawBadge =
          typeof m === 'object' && m !== null
            ? (m.parameterSize ||
                (m.sizeGb
                  ? m.sizeGb === 'Cloud'
                    ? 'Cloud'
                    : statusTag
                    ? `${m.sizeGb}GB · ${statusTag}`
                    : `${m.sizeGb}GB`
                  : statusTag))
            : '';
        const option = document.createElement('option');
        option.value = name;
        option.textContent = rawBadge ? `${name} (${rawBadge})` : name;
        if (name === savedModel) {
          option.selected = true;
        }
        fragment.appendChild(option);
      });

      selectEl.replaceChildren(fragment);
      syncPersistentControls(document);
    } catch (_) {
      // Ignora silenciosamente se offline
    }
  }

  // =========================================================================
  // 7. Sidebar: Busca Instantânea, Collapse Desktop & Mobile Drawer + Focus Trap
  // =========================================================================
  function applySidebarFilter() {
    const inputEl = document.getElementById('sidebar-search-input');
    const navEl = document.getElementById('sidebar-conversations');
    if (!navEl) return;

    const query = inputEl ? inputEl.value.trim().toLowerCase() : '';
    const rows = navEl.querySelectorAll('.sidebar-item-row');
    let visibleCount = 0;

    rows.forEach((row) => {
      const title = row.getAttribute('data-search-title') || row.textContent.toLowerCase();
      const matches = !query || title.includes(query);
      row.hidden = !matches;
      if (matches) visibleCount += 1;
    });

    const noMatchesEl = document.getElementById('sidebar-no-matches');
    if (noMatchesEl) {
      noMatchesEl.hidden = visibleCount > 0 || rows.length === 0;
    }

    const totalBadge = document.getElementById('sidebar-total-count');
    if (totalBadge) {
      totalBadge.textContent = String(rows.length);
    }
  }

  function bindSidebarSearch() {
    const inputEl = document.getElementById('sidebar-search-input');
    if (!inputEl || inputEl.dataset.searchBound) return;
    inputEl.dataset.searchBound = '1';
    inputEl.addEventListener('input', applySidebarFilter);
    inputEl.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && inputEl.value) {
        event.preventDefault();
        event.stopPropagation();
        inputEl.value = '';
        applySidebarFilter();
      }
    });
  }

  function applyDesktopSidebarState() {
    const shell = document.getElementById('app-shell');
    const expandBtn = document.getElementById('sidebar-expand-btn');
    if (!shell) return;
    const collapsed = safeStorageGet(STORAGE_KEYS.sidebarCollapsed) === '1';
    shell.classList.toggle('sidebar-collapsed', collapsed);
    if (expandBtn) {
      expandBtn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    }
  }

  function toggleDesktopSidebar(collapse) {
    const shell = document.getElementById('app-shell');
    const expandBtn = document.getElementById('sidebar-expand-btn');
    if (!shell) return;
    shell.classList.toggle('sidebar-collapsed', collapse);
    safeStorageSet(STORAGE_KEYS.sidebarCollapsed, collapse ? '1' : '0');
    if (expandBtn) {
      expandBtn.setAttribute('aria-expanded', collapse ? 'false' : 'true');
    }
  }

  function getFocusableInSidebar() {
    const sidebar = document.getElementById('app-sidebar');
    if (!sidebar) return [];
    const selector = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';
    return Array.from(sidebar.querySelectorAll(selector)).filter((el) => {
      const style = window.getComputedStyle(el);
      return style.display !== 'none' && style.visibility !== 'hidden' && !el.closest('[hidden]');
    });
  }

  function openMobileDrawer() {
    const shell = document.getElementById('app-shell');
    const backdrop = document.getElementById('sidebar-backdrop');
    const menuBtn = document.getElementById('mobile-menu-btn');
    if (!shell) return;

    drawerPreviouslyFocused = document.activeElement;
    shell.classList.add('drawer-open');
    document.body.classList.add('no-scroll');
    if (backdrop) backdrop.hidden = false;
    if (menuBtn) menuBtn.setAttribute('aria-expanded', 'true');

    const closeBtn = document.getElementById('mobile-close-drawer-btn');
    const focusables = getFocusableInSidebar();
    const target = closeBtn || focusables[0];
    if (target) {
      window.setTimeout(() => target.focus(), 30);
    }
  }

  function closeMobileDrawer(restoreFocus) {
    const shell = document.getElementById('app-shell');
    const backdrop = document.getElementById('sidebar-backdrop');
    const menuBtn = document.getElementById('mobile-menu-btn');
    if (!shell || !shell.classList.contains('drawer-open')) return;

    shell.classList.remove('drawer-open');
    document.body.classList.remove('no-scroll');
    if (backdrop) backdrop.hidden = true;
    if (menuBtn) menuBtn.setAttribute('aria-expanded', 'false');

    if (restoreFocus) {
      const target = menuBtn || drawerPreviouslyFocused;
      if (target && typeof target.focus === 'function') {
        target.focus();
      }
    }
    drawerPreviouslyFocused = null;
  }

  function closeMobileOptionsPopover() {
    const deck = document.getElementById('composer-control-deck');
    const toggleBtn = document.getElementById('mobile-options-toggle');
    if (deck) deck.classList.remove('mobile-open');
    if (toggleBtn) toggleBtn.setAttribute('aria-expanded', 'false');
  }

  // =========================================================================
  // 8. Cópia Limpa de Resposta e Blocos de Código (sem double-click bug)
  // =========================================================================
  function copyTextToClipboard(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      return navigator.clipboard.writeText(text);
    }
    return new Promise((resolve, reject) => {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        resolve();
      } catch (err) {
        reject(err);
      }
    });
  }

  function extractCleanAnswerText(proseEl) {
    if (!proseEl) return '';
    const clone = proseEl.cloneNode(true);
    clone.querySelectorAll('.citation-popover, .citation-host, .code-block-header').forEach((el) => {
      el.remove();
    });
    return (clone.innerText || clone.textContent || '')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function showTemporaryButtonFeedback(buttonEl, labelSelector, feedbackText) {
    const targetEl = labelSelector ? (buttonEl.querySelector(labelSelector) || buttonEl) : buttonEl;
    if (!buttonEl.dataset.origLabel) {
      buttonEl.dataset.origLabel = targetEl.textContent || '';
    }
    if (buttonEl._copyResetTimer) {
      clearTimeout(buttonEl._copyResetTimer);
    }
    targetEl.textContent = feedbackText;
    buttonEl.classList.add('is-copied');
    buttonEl._copyResetTimer = window.setTimeout(() => {
      targetEl.textContent = buttonEl.dataset.origLabel || '';
      buttonEl.classList.remove('is-copied');
      buttonEl._copyResetTimer = null;
    }, 1800);
  }

  // =========================================================================
  // 9. Banner Inline de Erro no Composer (400/500 em POST /ask)
  // =========================================================================
  function showComposerError(message) {
    const slot = document.getElementById('composer-error-slot');
    if (!slot) return;
    slot.textContent = String(message || t('err_ask_send'));
    slot.hidden = false;
  }

  function clearComposerError() {
    const slot = document.getElementById('composer-error-slot');
    if (!slot) return;
    slot.textContent = '';
    slot.hidden = true;
  }

  // =========================================================================
  // 10. Delegação de Teclado (Enter, /, Ctrl+K, Esc, Focus Trap no Drawer)
  // =========================================================================
  document.addEventListener('keydown', (event) => {
    // Focus trap dentro de modal ativo (Onboarding, Model Manager, Settings)
    if (event.key === 'Tab' && activeModalId) {
      const modalEl = document.getElementById(activeModalId);
      const focusables = getFocusableInContainer(modalEl);
      if (focusables.length > 0) {
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
          return;
        }
        if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
          return;
        }
      }
    }

    // Focus trap dentro da sidebar no mobile drawer
    const shell = document.getElementById('app-shell');
    if (event.key === 'Tab' && !activeModalId && shell && shell.classList.contains('drawer-open')) {
      const focusables = getFocusableInSidebar();
      if (focusables.length > 0) {
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
          return;
        }
        if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
          return;
        }
      }
    }

    // Enter no composer (Shift+Enter quebra linha)
    const target = event.target;
    if (target && target.id === 'question-input' && event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      const form = target.closest('form');
      if (form && target.value.trim().length > 0) {
        if (typeof form.requestSubmit === 'function') {
          form.requestSubmit();
        } else if (window.htmx) {
          window.htmx.trigger(form, 'submit');
        }
      }
      return;
    }

    // Ctrl+K / Cmd+K -> focar campo de busca principal
    if ((event.ctrlKey || event.metaKey) && String(event.key || '').toLowerCase() === 'k') {
      event.preventDefault();
      if (activeModalId) closeActiveModal(false);
      const input = document.getElementById('question-input');
      if (input) {
        input.focus();
        input.select();
      }
      return;
    }

    // Tecla '/' fora de campos editáveis e modais -> focar campo de busca principal
    if (
      event.key === '/' &&
      !activeModalId &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !isEditableTarget(target)
    ) {
      event.preventDefault();
      const input = document.getElementById('question-input');
      if (input) input.focus();
      return;
    }

    // Escape -> ordem determinística: popover citação -> combobox -> modal ativo -> leitor split-view -> opções mobile -> drawer -> stop stream
    if (event.key === 'Escape') {
      if (activeCitationPopover) {
        event.preventDefault();
        hideActiveCitationPopover();
        return;
      }
      if (comboboxOpen) {
        event.preventDefault();
        closeModelCombobox(true);
        return;
      }
      if (activeModalId) {
        event.preventDefault();
        closeActiveModal(true);
        return;
      }
      if (isSourceReaderOpen()) {
        event.preventDefault();
        closeSourceReader(true);
        return;
      }
      const deck = document.getElementById('composer-control-deck');
      if (deck && deck.classList.contains('mobile-open')) {
        event.preventDefault();
        closeMobileOptionsPopover();
        const toggleBtn = document.getElementById('mobile-options-toggle');
        if (toggleBtn) toggleBtn.focus();
        return;
      }
      if (shell && shell.classList.contains('drawer-open')) {
        event.preventDefault();
        closeMobileDrawer(true);
        return;
      }
      const activeStopBtn = document.querySelector('[data-stop-turn]:not([disabled])');
      if (activeStopBtn) {
        event.preventDefault();
        activeStopBtn.click();
      }
    }
  });

  // =========================================================================
  // 11. Delegação de Cliques Unificada
  // =========================================================================
  document.addEventListener('click', (event) => {
    const target = event.target;

    // Fecha combobox ao clicar fora
    if (comboboxOpen && !target.closest('#model-combobox-wrap')) {
      closeModelCombobox(true);
    }

    // Fecha popover de opções mobile ao clicar fora
    const deck = document.getElementById('composer-control-deck');
    if (
      deck &&
      deck.classList.contains('mobile-open') &&
      !target.closest('#composer-control-deck') &&
      !target.closest('#mobile-options-toggle')
    ) {
      closeMobileOptionsPopover();
    }

    // Toggle sidebar desktop
    if (target.closest('#sidebar-collapse-btn')) {
      toggleDesktopSidebar(true);
      return;
    }
    if (target.closest('#sidebar-expand-btn')) {
      toggleDesktopSidebar(false);
      return;
    }

    // Mobile drawer abrir/fechar
    if (target.closest('#mobile-menu-btn')) {
      openMobileDrawer();
      return;
    }
    if (target.closest('#mobile-close-drawer-btn') || target.id === 'sidebar-backdrop') {
      closeMobileDrawer(true);
      return;
    }

    // Fecha mobile drawer ao clicar em item do histórico ou Nova Pesquisa
    if (isMobileViewport() && (target.closest('.sidebar-item-link') || target.closest('.new-thread-btn') || target.closest('.brand-logo'))) {
      closeMobileDrawer(false);
    }

    // Toggle opções mobile (Tier 2)
    const mobileOptBtn = target.closest('#mobile-options-toggle');
    if (mobileOptBtn && deck) {
      const willOpen = !deck.classList.contains('mobile-open');
      deck.classList.toggle('mobile-open', willOpen);
      mobileOptBtn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
      return;
    }

    // Chips de sugestão / follow-up
    const chip = target.closest('[data-suggest]');
    if (chip) {
      const suggestion = chip.getAttribute('data-suggest');
      const textarea = document.getElementById('question-input');
      const form = document.getElementById('ask-form');
      if (textarea && form && suggestion) {
        chip.classList.add('is-triggered');
        textarea.value = suggestion;
        syncTextareaGrowMirror(textarea);
        if (typeof form.requestSubmit === 'function') {
          form.requestSubmit();
        } else if (window.htmx) {
          window.htmx.trigger(form, 'submit');
        }
      }
      return;
    }

    // Botão "Copiar código" em blocos <pre>
    const copyCodeBtn = target.closest('[data-copy-code]');
    if (copyCodeBtn) {
      const wrap = copyCodeBtn.closest('.code-block-wrap');
      const codeEl = wrap ? wrap.querySelector('pre code') : null;
      if (codeEl) {
        const rawCode = codeEl.textContent || '';
        copyTextToClipboard(rawCode)
          .then(() => showTemporaryButtonFeedback(copyCodeBtn, null, t('code_copied')))
          .catch(() => {});
      }
      return;
    }

    // Botão "Copiar" resposta (texto limpo sem pílulas nem popovers)
    const copyBtn = target.closest('[data-copy-turn]');
    if (copyBtn) {
      const turnId = copyBtn.getAttribute('data-copy-turn');
      const proseEl = document.getElementById(`answer-prose-${turnId}`) || document.getElementById(`turn-answer-${turnId}`);
      if (proseEl) {
        const cleanText = extractCleanAnswerText(proseEl);
        copyTextToClipboard(cleanText)
          .then(() => showTemporaryButtonFeedback(copyBtn, '.copy-btn-label', t('action_copied')))
          .catch(() => {});
      }
      return;
    }

    // Botão "↻ Reconectar" após erro de SSE
    const reconnectBtn = target.closest('[data-reconnect-turn]');
    if (reconnectBtn) {
      const turnId = reconnectBtn.getAttribute('data-reconnect-turn');
      if (turnId) {
        connectTurnStream(turnId, { shouldScroll: false });
      }
      return;
    }

    // Botão "Traduzir" (Streaming SSE + Cache SQLite 0ms + Sync ?lang= no Exportar .md)
    const translateBtn = target.closest('[data-translate-turn]');
    if (translateBtn) {
      const turnId = translateBtn.getAttribute('data-translate-turn');
      const answerEl = document.getElementById(`turn-answer-${turnId}`);
      const langSelect = document.getElementById(`translate-lang-${turnId}`);
      const restoreBtn = document.getElementById(`restore-btn-${turnId}`);
      const modelSelect = document.getElementById('model-select');
      const exportLink = document.querySelector(`[data-export-turn="${CSS.escape(String(turnId))}"]`);
      if (!turnId || !answerEl || translateBtn.disabled) return;

      const cache = getOriginalAnswerCache();
      if (!cache.has(String(turnId))) {
        setOriginalAnswerCache(turnId, answerEl.innerHTML);
      }

      const targetLang = langSelect ? langSelect.value : getActiveUiLang();
      const selectedModel = modelSelect ? modelSelect.value : '';
      const labelEl = translateBtn.querySelector('.translate-btn-label');

      translateBtn.disabled = true;
      translateBtn.classList.add('is-translating');
      if (labelEl) labelEl.textContent = t('action_translating');

      const finishTranslation = (ok, meta) => {
        translateBtn.disabled = false;
        translateBtn.classList.remove('is-translating');
        if (ok) {
          if (restoreBtn) restoreBtn.hidden = false;
          if (exportLink) {
            const baseHref = exportLink.getAttribute('data-export-base') || `/turns/${encodeURIComponent(turnId)}/export.md`;
            exportLink.setAttribute('href', `${baseHref}?lang=${encodeURIComponent(targetLang)}`);
          }
          if (labelEl) {
            if (meta && meta.cached) {
              labelEl.textContent = t('action_translated_cached', { lang: targetLang });
            } else if (meta && typeof meta.durationMs === 'number') {
              labelEl.textContent = t('action_translated_timed', {
                lang: targetLang,
                secs: (meta.durationMs / 1000).toFixed(1)
              });
            } else {
              labelEl.textContent = t('action_translated', { lang: targetLang });
            }
          }
        } else if (labelEl) {
          labelEl.textContent = t('action_translate_error');
        }
      };

      if (typeof window.EventSource === 'function') {
        const streamUrl = `/turns/${encodeURIComponent(turnId)}/translate/stream?lang=${encodeURIComponent(targetLang)}&model=${encodeURIComponent(selectedModel)}`;
        const es = new window.EventSource(streamUrl);
        let receivedAny = false;

        es.addEventListener('answer', (e) => {
          if (e.data) {
            receivedAny = true;
            hideActiveCitationPopover();
            answerEl.innerHTML = e.data;
          }
        });

        es.addEventListener('done', (e) => {
          es.close();
          let meta = {};
          try {
            meta = JSON.parse(e.data || '{}');
          } catch (_) {
            // Ignora parse inválido
          }
          finishTranslation(receivedAny && !meta.error, meta);
        });

        es.addEventListener('error', () => {
          es.close();
          finishTranslation(receivedAny, {});
        });
        return;
      }

      fetch(`/turns/${encodeURIComponent(turnId)}/translate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ targetLang, model: selectedModel })
      })
        .then((res) => res.json())
        .then((data) => {
          if (data && data.ok && data.html) {
            answerEl.innerHTML = data.html;
            finishTranslation(true, data);
          } else {
            finishTranslation(false, {});
          }
        })
        .catch(() => finishTranslation(false, {}));
      return;
    }

    // Botão "↺ Original" (Restaurar idioma original + restaurar href do Exportar .md)
    const restoreBtn = target.closest('[data-restore-turn]');
    if (restoreBtn) {
      const turnId = restoreBtn.getAttribute('data-restore-turn');
      const answerEl = document.getElementById(`turn-answer-${turnId}`);
      const translateBtn = document.querySelector(`[data-translate-turn="${CSS.escape(String(turnId))}"]`);
      const exportLink = document.querySelector(`[data-export-turn="${CSS.escape(String(turnId))}"]`);
      const cache = getOriginalAnswerCache();

      if (turnId && answerEl && cache.has(String(turnId))) {
        hideActiveCitationPopover();
        answerEl.innerHTML = cache.get(String(turnId));
        restoreBtn.hidden = true;
        if (translateBtn) {
          const labelEl = translateBtn.querySelector('.translate-btn-label');
          if (labelEl) labelEl.textContent = t('action_translate');
        }
        if (exportLink) {
          const baseHref = exportLink.getAttribute('data-export-base') || `/turns/${encodeURIComponent(turnId)}/export.md`;
          exportLink.setAttribute('href', baseHref);
        }
      }
      return;
    }

    // Botão "■ Parar" (com reset seguro se /stop falhar ou retornar stopped: false)
    const stopBtn = target.closest('[data-stop-turn]');
    if (stopBtn) {
      const turnId = stopBtn.getAttribute('data-stop-turn');
      if (turnId && !stopBtn.disabled) {
        const origLabel = stopBtn.getAttribute('data-orig-label') || stopBtn.textContent || t('pipeline_stop');
        stopBtn.setAttribute('data-orig-label', origLabel);
        stopBtn.disabled = true;
        stopBtn.textContent = t('pipeline_stopping');

        const resetStopBtn = () => {
          if (document.body.contains(stopBtn)) {
            stopBtn.disabled = false;
            stopBtn.textContent = origLabel;
          }
        };

        fetch(`/turns/${encodeURIComponent(turnId)}/stop`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' }
        })
          .then((res) => (res.ok ? res.json() : Promise.reject(new Error('HTTP error'))))
          .then((data) => {
            if (!data || !data.stopped) {
              resetStopBtn();
            }
          })
          .catch(() => {
            resetStopBtn();
          });
      }
      return;
    }

    // Botão "↻ Regerar" ou "↻ Tentar novamente"
    const rewriteBtn = target.closest('[data-rewrite-turn]');
    if (rewriteBtn) {
      const turnId = rewriteBtn.getAttribute('data-rewrite-turn');
      if (!turnId || rewriteBtn.disabled) return;
      const modelSelect = document.getElementById('model-select');
      const selectedModel = modelSelect ? modelSelect.value : '';
      const labelEl = rewriteBtn.querySelector('.rewrite-btn-label');
      const origLabel = rewriteBtn.getAttribute('data-orig-label') || (labelEl ? labelEl.textContent : rewriteBtn.textContent) || t('action_rewrite');
      rewriteBtn.setAttribute('data-orig-label', origLabel);

      rewriteBtn.disabled = true;
      if (labelEl) labelEl.textContent = t('action_rewriting');

      const cache = getOriginalAnswerCache();
      cache.delete(String(turnId));

      Promise.resolve(
        ensureDesktopLlmReadyForInference(selectedModel, (msg) => {
          if (labelEl && msg) labelEl.textContent = msg;
        })
      )
        .then((prep) => {
          if (!prep || !prep.ok) {
            resetRewriteButton(turnId);
            return null;
          }
          if (labelEl) labelEl.textContent = t('action_rewriting');
          return fetch(`/turns/${encodeURIComponent(turnId)}/rewrite`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ model: prep.modelId || selectedModel })
          });
        })
        .then((res) => {
          if (!res) return null;
          return res.ok ? res.json() : Promise.reject(new Error('HTTP error'));
        })
        .then((data) => {
          if (!data) return;
          if (data.ok) {
            closeTurnStream(String(turnId));
            connectTurnStream(String(turnId), { shouldScroll: false });
          } else {
            resetRewriteButton(turnId);
          }
        })
        .catch(() => {
          resetRewriteButton(turnId);
        });
      return;
    }

    // Abertura de Modais Desktop UX (Model Manager, Onboarding Hardware, Configurações)
    if (target.closest('#top-bar-llm-badge') || target.closest('[data-open-model-manager]')) {
      openModelManagerModal(target.closest('button'));
      return;
    }
    if (target.closest('#open-onboarding-btn') || target.closest('#mm-open-onboarding-btn')) {
      if (activeModalId === 'model-manager-modal') {
        closeActiveModal(false);
      }
      openOnboardingModal(target.closest('button'));
      return;
    }
    if (target.closest('#open-settings-btn')) {
      openSettingsModal(target.closest('button'));
      return;
    }

    // Fechamento de modais (botões fechar / cancelar / clique no backdrop)
    if (
      target.closest('#onboarding-close-btn') ||
      target.closest('#onboarding-skip-btn') ||
      target.closest('#model-manager-close-btn') ||
      target.closest('#settings-close-btn') ||
      target.closest('#settings-cancel-btn')
    ) {
      if (target.closest('#onboarding-skip-btn')) {
        safeStorageSet('deepevil_onboarding_dismissed', '1');
      }
      closeActiveModal(true);
      return;
    }
    if (activeModalId && target.id === activeModalId) {
      closeActiveModal(true);
      return;
    }

    // Onboarding Wizard: seleção de tier e ações de instalação/pausa/cancelamento
    const onboardingTierCard = target.closest('[data-onboarding-model-id]');
    if (onboardingTierCard) {
      selectOnboardingModel(onboardingTierCard.getAttribute('data-onboarding-model-id'));
      return;
    }
    if (target.closest('#onboarding-install-btn')) {
      handleOnboardingInstallOrActivate();
      return;
    }
    if (target.closest('#onboarding-pause-btn')) {
      handleOnboardingCancelDownload(true);
      return;
    }
    if (target.closest('#onboarding-cancel-btn')) {
      handleOnboardingCancelDownload(false);
      return;
    }

    // Model Manager: filtro de tier, descarregar VRAM e ações por modelo
    const tierFilterTab = target.closest('[data-mm-tier-filter]');
    if (tierFilterTab) {
      setModelManagerTierFilter(tierFilterTab.getAttribute('data-mm-tier-filter') || 'all');
      return;
    }
    if (target.closest('#mm-unload-vram-btn')) {
      handleUnloadVramNow();
      return;
    }
    const mmActionBtn = target.closest('[data-mm-action]');
    if (mmActionBtn) {
      const action = mmActionBtn.getAttribute('data-mm-action');
      const modelId = mmActionBtn.getAttribute('data-model-id');
      if (action && modelId) {
        handleModelManagerAction(action, modelId, mmActionBtn);
      }
      return;
    }

    // Banner de alerta de runtime (dismiss)
    if (target.closest('[data-dismiss-runtime-alert]')) {
      const banner = document.getElementById('runtime-alert-banner');
      if (banner) banner.hidden = true;
      return;
    }

    // Split-View Source Reader: fechar, abrir janela auxiliar isolada, abrir por botão no rodapé
    if (target.closest('#reader-close-btn')) {
      closeSourceReader(true);
      return;
    }
    if (target.closest('#reader-open-external-btn')) {
      handleOpenAuxiliaryReaderWindow();
      return;
    }
    const openReaderBtn = target.closest('[data-open-reader-source]');
    if (openReaderBtn) {
      const dbSrcId = openReaderBtn.getAttribute('data-open-reader-source');
      if (dbSrcId) {
        openSourceReader(dbSrcId, openReaderBtn);
      }
      return;
    }

    // Destaque da nota de rodapé e abertura do Split-View Source Reader ao clicar em [1] ou card de fonte
    const citationLink = target.closest('.citation-link, .top-source-card');
    if (citationLink) {
      hideActiveCitationPopover();
      const sourceId = citationLink.getAttribute('data-source-id');
      if (sourceId) {
        const targetEl = document.getElementById(sourceId);
        if (targetEl) {
          document.querySelectorAll('.footnote-highlighted').forEach((el) => {
            el.classList.remove('footnote-highlighted');
          });
          targetEl.classList.add('footnote-highlighted');
          const details = targetEl.querySelector('details');
          if (details) {
            details.open = true;
          }
        }
      }
      const dbSourceId = citationLink.getAttribute('data-db-source-id');
      if (dbSourceId) {
        event.preventDefault();
        openSourceReader(dbSourceId, citationLink);
      }
    }
  });

  // =========================================================================
  // 12. Eventos htmx (Title sync, Conversation transition sem perder foco, Delete, Erros)
  // =========================================================================
  document.body.addEventListener('deepevil:title', (event) => {
    const newTitle = event.detail && event.detail.title;
    if (typeof newTitle === 'string' && newTitle.trim()) {
      document.title = newTitle.trim();
    }
  });

  document.body.addEventListener('deepevil:conversation', (event) => {
    const detail = event.detail || {};
    const convIdInput = document.getElementById('active-conversation-id');
    const questionInput = document.getElementById('question-input');
    const submitLabel = document.getElementById('ask-submit-label');
    const stageShell = document.getElementById('stage-shell');

    if (convIdInput && detail.id) {
      convIdInput.value = String(detail.id);
    }
    if (questionInput) {
      questionInput.value = '';
      syncTextareaGrowMirror(questionInput);
      if (detail.isFollowUp) {
        questionInput.placeholder = t('composer_placeholder_followup');
      }
    }
    if (submitLabel && detail.isFollowUp) {
      submitLabel.textContent = t('composer_submit_followup');
    }
    if (stageShell) {
      stageShell.classList.remove('stage-empty');
      stageShell.classList.add('stage-thread');
    }
    clearComposerError();
  });

  let restoreComposerFocusAfterAsk = false;
  let pendingLlmActivationPromise = null;

  /**
   * Em Desktop Mode (Tauri v2), garante lazy auto-wake idempotente do sidecar `llama-server`
   * antes de disparar `/ask`, `/rewrite` ou `/api/sources/:id/ask`:
   * - Se o modelo já estiver rodando no `llama-server`, retorna instantaneamente (<2ms);
   * - Se estiver instalado ou reusável via Ollama (0-Copy em `~/.ollama` ou `/var/lib/ollama`),
   *   inicializa `llama-server` automaticamente e faz hot-swap do Core Worker;
   * - Se ainda não existir localmente, orienta e abre o Gerenciador de Tiers soberanos.
   */
  async function ensureDesktopLlmReadyForInference(preferredModelId, onStatus) {
    const bridge = getDesktopBridge();
    if (!bridge || !bridge.isDesktop()) {
      return { ok: true, modelId: preferredModelId || '' };
    }

    const selectEl = document.getElementById('model-select');
    let targetModel = String(
      preferredModelId ||
      (selectEl && selectEl.value) ||
      'eriktonon/deepseek-v4.1-flash-1017:9b'
    ).trim();

    if (pendingLlmActivationPromise) {
      return pendingLlmActivationPromise;
    }

    pendingLlmActivationPromise = (async () => {
      try {
        const rt = await bridge.getRuntimeStatus();
        cachedRuntimeStatus = rt;
        const state = String((rt && rt.llamaState) || 'unloaded').toLowerCase();
        const isLive = state === 'running' || state === 'ready';
        if (isLive && rt.activeModelId && (!targetModel || rt.activeModelId === targetModel)) {
          return { ok: true, modelId: rt.activeModelId };
        }

        if (typeof onStatus === 'function') {
          onStatus(t('llm_loading_model', { model: targetModel }));
        } else {
          showComposerError(t('llm_booting_model', { model: targetModel }));
        }

        const matchedEntry = cachedCatalogEntries.find((m) => m.id === targetModel);
        const activateOpts = matchedEntry && matchedEntry.recommendedCtx
          ? { ctxSize: matchedEntry.recommendedCtx }
          : {};

        await bridge.activateModel(targetModel, activateOpts);
        syncActiveModelAcrossUi(targetModel);
        clearComposerError();
        refreshOllamaModelsDropdown().catch(() => {});
        return { ok: true, modelId: targetModel };
      } catch (err) {
        const errMsg = String((err && err.message) || err || '');
        const notInstalled = /not installed|ERR_INVALID_PATH|not found in embedded/i.test(errMsg);
        if (notInstalled) {
          showComposerError(t('llm_not_installed', { model: targetModel }));
          openModelManagerModal();
        } else {
          showComposerError(t('llm_start_failed', { model: targetModel, error: errMsg || '—' }));
        }
        return { ok: false, notInstalled, error: errMsg, modelId: targetModel };
      } finally {
        pendingLlmActivationPromise = null;
      }
    })();

    return pendingLlmActivationPromise;
  }

  document.body.addEventListener('htmx:confirm', (event) => {
    const elt = event.detail && event.detail.elt;
    if (!elt || elt.id !== 'ask-form') return;
    const bridge = getDesktopBridge();
    if (!bridge || !bridge.isDesktop()) return;

    const qInput = document.getElementById('question-input');
    if (qInput && !qInput.value.trim()) return;

    event.preventDefault();
    const submitBtn = elt.querySelector('button[type="submit"]');
    const submitLabel = document.getElementById('ask-submit-label');
    const origBtnText = submitLabel ? submitLabel.textContent : '';
    if (submitBtn) submitBtn.disabled = true;

    ensureDesktopLlmReadyForInference('', (statusMsg) => {
      if (submitLabel && statusMsg) submitLabel.textContent = t('llm_loading_short');
      showComposerError(statusMsg);
    }).then((prep) => {
      if (submitBtn) submitBtn.disabled = false;
      if (submitLabel && origBtnText) submitLabel.textContent = origBtnText;
      if (prep && prep.ok) {
        clearComposerError();
        event.detail.issueRequest(true);
      }
    });
  });

  document.body.addEventListener('htmx:beforeRequest', (event) => {
    const elt = event.detail && event.detail.elt;
    if (elt && elt.id === 'ask-form') {
      restoreComposerFocusAfterAsk = Boolean(document.activeElement && document.activeElement.id === 'question-input');
    }
  });

  document.body.addEventListener('htmx:afterRequest', (event) => {
    const elt = event.detail && event.detail.elt;
    if (elt && elt.id === 'ask-form' && restoreComposerFocusAfterAsk) {
      restoreComposerFocusAfterAsk = false;
      window.setTimeout(() => {
        const input = document.getElementById('question-input');
        if (input && !input.disabled && (!document.activeElement || document.activeElement === document.body)) {
          input.focus({ preventScroll: true });
        }
      }, 0);
    }
  });

  document.body.addEventListener('htmx:configRequest', (event) => {
    const detail = event.detail || {};
    if (detail.verb === 'delete' && String(detail.path || '').startsWith('/conversations/')) {
      const activeInput = document.getElementById('active-conversation-id');
      if (activeInput && activeInput.value) {
        detail.parameters.activeConversationId = activeInput.value;
      }
    }
    if (detail.verb === 'post' && detail.path === '/ask') {
      clearComposerError();
      closeMobileOptionsPopover();
    }
  });

  document.body.addEventListener('htmx:responseError', (event) => {
    const detail = event.detail || {};
    const elt = detail.elt;
    if (elt && elt.id === 'ask-form') {
      const xhr = detail.xhr;
      let msg = t('err_ask_generic');
      if (xhr && xhr.responseText) {
        try {
          const parsed = new window.DOMParser().parseFromString(xhr.responseText, 'text/html');
          const extracted = (parsed.body && parsed.body.textContent ? parsed.body.textContent : '').trim();
          if (extracted) msg = extracted;
        } catch (_) {
          // Mantém mensagem padrão
        }
      }
      showComposerError(msg);
    }
  });

  // =========================================================================
  // 13. Desktop UX Controllers (Onboarding, 5-Tier Model Manager, Split-View Reader, Settings)
  // =========================================================================
  let activeModalId = null;
  let modalPreviouslyFocused = null;
  let readerPreviouslyFocused = null;
  let activeReaderSource = null;

  let cachedHardwareProfile = null;
  let cachedCatalogEntries = [];
  let cachedRuntimeStatus = null;
  let selectedOnboardingModelId = '';
  let activeDownloadModelId = '';
  let activeDownloadProgressByModel = new Map();
  let currentTierFilter = 'all';

  function getTierGroupOrder() {
    return [
      { key: 'eco', title: t('mm_tier_eco_title'), subtitle: t('mm_tier_eco_sub') },
      { key: 'light', title: t('mm_tier_light_title'), subtitle: t('mm_tier_light_sub') },
      { key: 'balanced', title: t('mm_tier_balanced_title'), subtitle: t('mm_tier_balanced_sub') },
      { key: 'standard_search', title: t('mm_tier_standard_title'), subtitle: t('mm_tier_standard_sub') },
      { key: 'deep_research', title: t('mm_tier_deep_title'), subtitle: t('mm_tier_deep_sub') }
    ];
  }

  function getDesktopBridge() {
    return window.DeepEvilDesktop || null;
  }

  function mapTierToGroupKey(tier) {
    const clean = String(tier || '').trim().toLowerCase();
    if (clean === 'balanced_enterprise') return 'balanced';
    if (clean === 'deep_research_max') return 'deep_research';
    return clean || 'standard_search';
  }

  function formatBytesCompact(bytes) {
    const n = Number(bytes || 0);
    if (!Number.isFinite(n) || n <= 0) return '0 MB';
    const gib = 1024 ** 3;
    const mib = 1024 ** 2;
    if (n >= gib) return `${(n / gib).toFixed(2)} GiB`;
    return `${(n / mib).toFixed(1)} MiB`;
  }

  function formatSpeedBps(bps) {
    const n = Number(bps || 0);
    if (!Number.isFinite(n) || n <= 0) return '—';
    const mbps = n / (1024 ** 2);
    return mbps >= 1 ? `${mbps.toFixed(1)} MB/s` : `${Math.round(n / 1024)} KB/s`;
  }

  function formatEtaSeconds(secs) {
    const n = Number(secs);
    if (!Number.isFinite(n) || n <= 0) return '';
    if (n < 60) return `ETA ${Math.ceil(n)}s`;
    const mins = Math.floor(n / 60);
    const rem = Math.ceil(n % 60);
    return `ETA ${mins}m ${rem}s`;
  }

  function formatMiBAsGiB(mib) {
    const n = Number(mib || 0);
    if (!Number.isFinite(n) || n <= 0) return '0 GB';
    const gib = n / 1024;
    return gib >= 10 ? `${Math.round(gib)} GB` : `${gib.toFixed(1)} GB`;
  }

  function getMaxGpuVramMiB(hw) {
    if (!hw || !Array.isArray(hw.gpus) || hw.gpus.length === 0) return 0;
    return hw.gpus.reduce(
      (max, g) => Math.max(max, Number(g && (g.vramTotalMiB || g.vramMiB || g.vram_mib) || 0)),
      0
    );
  }

  function evaluateHardwareCompatibility(model, hw) {
    if (!hw || hw.supported === false || !hw.totalRamMiB) {
      return { level: 'neutral', label: model.hardwareTarget || t('compat_default') };
    }
    const ramMiB = Number(hw.totalRamMiB || 0);
    const vramMiB = getMaxGpuVramMiB(hw);
    const needRam = Number(model.minRamMiB || 4096);
    const needVram = Number(model.minVramMiB || 0);

    if (needVram === 0 && ramMiB >= needRam) {
      return { level: 'ok', label: t('compat_cpu_ram') };
    }
    if (vramMiB >= needVram && ramMiB >= needRam) {
      return { level: 'ok', label: t('compat_gpu') };
    }
    if (ramMiB >= needRam) {
      return { level: 'warn', label: t('compat_partial') };
    }
    return { level: 'tight', label: t('compat_tight') };
  }

  function getModelStatusDescriptor(model) {
    if (activeDownloadProgressByModel.has(model.id)) {
      return { key: 'Downloading', label: t('mm_badge_downloading'), pillClass: 'de-pill-warn' };
    }
    const raw = String(model.status || '');
    if (model.active || raw === 'Active') {
      return { key: 'Active', label: t('mm_badge_active'), pillClass: 'de-pill-ok' };
    }
    if (model.installed || raw === 'Installed') {
      return { key: 'Installed', label: t('mm_badge_installed'), pillClass: 'de-pill-info' };
    }
    if (model.zeroCopyOllama || raw === 'OllamaReusable') {
      return { key: 'OllamaReusable', label: t('mm_badge_ollama_reuse'), pillClass: 'de-pill-amber' };
    }
    return { key: 'NotInstalled', label: t('mm_badge_download'), pillClass: 'de-pill-neutral' };
  }

  function getFocusableInContainer(container) {
    if (!container) return [];
    const selector = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
    return Array.from(container.querySelectorAll(selector)).filter((el) => {
      const style = window.getComputedStyle(el);
      return style.display !== 'none' && style.visibility !== 'hidden' && !el.closest('[hidden]');
    });
  }

  function openModal(modalId, triggerEl) {
    const modal = document.getElementById(modalId);
    if (!modal) return;
    if (activeModalId && activeModalId !== modalId) {
      closeActiveModal(false);
    }
    modalPreviouslyFocused = triggerEl || document.activeElement;
    activeModalId = modalId;
    modal.hidden = false;
    document.body.classList.add('no-scroll');

    const panel = modal.querySelector('.de-modal-panel');
    const focusables = getFocusableInContainer(modal);
    const target = focusables[0] || panel;
    if (target && typeof target.focus === 'function') {
      window.setTimeout(() => target.focus(), 20);
    }
  }

  function closeActiveModal(restoreFocus) {
    if (!activeModalId) return;
    const modal = document.getElementById(activeModalId);
    if (modal) modal.hidden = true;
    activeModalId = null;
    if (!document.getElementById('app-shell')?.classList.contains('drawer-open')) {
      document.body.classList.remove('no-scroll');
    }
    if (restoreFocus && modalPreviouslyFocused && typeof modalPreviouslyFocused.focus === 'function') {
      modalPreviouslyFocused.focus();
    }
    modalPreviouslyFocused = null;
  }

  function setInlineFeedback(elId, message, variant) {
    const el = document.getElementById(elId);
    if (!el) return;
    if (!message) {
      el.textContent = '';
      el.hidden = true;
      el.className = 'de-inline-feedback';
      return;
    }
    el.textContent = String(message);
    el.className = `de-inline-feedback${variant ? ` is-${variant}` : ''}`;
    el.hidden = false;
  }

  function syncActiveModelAcrossUi(modelId) {
    if (!modelId) return;
    const selectEl = document.getElementById('model-select');
    const inputEl = document.getElementById('model-combobox-input');
    if (selectEl) {
      const hasOption = Array.from(selectEl.options).some((opt) => opt.value === modelId);
      if (!hasOption) {
        const opt = document.createElement('option');
        opt.value = modelId;
        opt.textContent = modelId;
        selectEl.prepend(opt);
      }
      selectEl.value = modelId;
      selectEl.dataset.activeModel = modelId;
    }
    if (inputEl) {
      inputEl.value = modelId;
    }
    safeStorageSet(STORAGE_KEYS.model, modelId);
    updateTopModelBadge(modelId);
  }

  // --- 13.1 First-Run Hardware Onboarding Wizard ---
  function renderHardwareTelemetry(hw) {
    const cpuEl = document.getElementById('onboarding-hw-cpu');
    const ramEl = document.getElementById('onboarding-hw-ram');
    const gpuEl = document.getElementById('onboarding-hw-gpu');
    const backendEl = document.getElementById('onboarding-hw-backend');
    if (!hw) return;

    if (cpuEl) {
      const coreLabel = hw.physicalCores ? ` (${hw.physicalCores} cores)` : '';
      cpuEl.textContent = `${hw.cpuModel || t('hw_cpu_fallback')}${coreLabel}`;
    }
    if (ramEl) {
      ramEl.textContent = hw.totalRamMiB
        ? formatMiBAsGiB(hw.totalRamMiB)
        : t('hw_ram_desktop');
    }
    if (gpuEl) {
      const gpus = Array.isArray(hw.gpus) ? hw.gpus : [];
      if (gpus.length > 0) {
        const primary = gpus[0];
        const vram = primary.vramTotalMiB || primary.vramMiB || primary.vram_mib || 0;
        gpuEl.textContent = vram > 0
          ? `${primary.name || 'GPU'} (${formatMiBAsGiB(vram)})`
          : (primary.name || t('hw_gpu_detected'));
      } else {
        gpuEl.textContent = hw.supported === false ? t('hw_gpu_browser') : t('hw_gpu_cpu_only');
      }
    }
    if (backendEl) {
      backendEl.textContent = String(hw.recommendedBackend || 'auto').toUpperCase();
    }
  }

  function updateOnboardingInstallCta() {
    const btn = document.getElementById('onboarding-install-btn');
    if (!btn) return;
    const bridge = getDesktopBridge();
    const isDesk = Boolean(bridge && bridge.isDesktop());
    const chosen = cachedCatalogEntries.find((m) => m.id === selectedOnboardingModelId);
    const labelSpan = btn.querySelector('span') || btn;

    if (!chosen) {
      btn.disabled = true;
      labelSpan.textContent = t('onboarding_select_model');
      return;
    }

    btn.disabled = Boolean(activeDownloadModelId);
    if (!isDesk) {
      labelSpan.textContent = t('onboarding_web_select_cta');
      return;
    }

    const st = getModelStatusDescriptor(chosen);
    const reuseCheck = document.getElementById('onboarding-ollama-reuse');
    const allowReuse = reuseCheck ? reuseCheck.checked : true;

    if (st.key === 'Installed' || st.key === 'Active') {
      labelSpan.textContent = t('onboarding_activate_now');
    } else if (st.key === 'OllamaReusable' && allowReuse) {
      labelSpan.textContent = t('onboarding_reuse_activate');
    } else {
      labelSpan.textContent = t('onboarding_install_size', { size: formatBytesCompact(chosen.sizeBytes) });
    }
  }

  function renderOnboardingTierCards() {
    const listEl = document.getElementById('onboarding-tier-list');
    if (!listEl) return;

    const recommendedModelId =
      (cachedHardwareProfile && cachedHardwareProfile.recommendedModelId) || '';
    const recommendedTierId =
      (cachedHardwareProfile && cachedHardwareProfile.recommendedTierId) || '';
    const isModelRecommended = (model) => {
      if (!model) return false;
      if (recommendedModelId) {
        return model.id === recommendedModelId;
      }
      if (recommendedTierId) {
        return model.tier === recommendedTierId || model.id === recommendedTierId;
      }
      return model.id === 'eriktonon/deepseek-v4.1-flash-1017:9b';
    };

    if (!selectedOnboardingModelId && cachedCatalogEntries.length > 0) {
      const rec =
        cachedCatalogEntries.find((m) => isModelRecommended(m)) ||
        cachedCatalogEntries[0];
      selectedOnboardingModelId = rec ? rec.id : '';
    }

    const frag = document.createDocumentFragment();
    cachedCatalogEntries.forEach((model) => {
      const isSelected = model.id === selectedOnboardingModelId;
      const isRecommended = isModelRecommended(model);
      const compat = evaluateHardwareCompatibility(model, cachedHardwareProfile);
      const status = getModelStatusDescriptor(model);

      const card = document.createElement('button');
      card.type = 'button';
      card.className = `onboarding-tier-card${isSelected ? ' is-selected' : ''}${isRecommended ? ' is-recommended' : ''}`;
      card.setAttribute('role', 'radio');
      card.setAttribute('aria-checked', isSelected ? 'true' : 'false');
      card.setAttribute('data-onboarding-model-id', model.id);

      const topRow = document.createElement('span');
      topRow.className = 'onboarding-tier-top';

      const nameWrap = document.createElement('span');
      nameWrap.className = 'onboarding-tier-name-wrap';

      const title = document.createElement('span');
      title.className = 'onboarding-tier-name';
      title.textContent = model.displayName || model.id;
      nameWrap.appendChild(title);

      const idCode = document.createElement('code');
      idCode.className = 'onboarding-tier-id';
      idCode.textContent = model.id;
      nameWrap.appendChild(idCode);

      const badgesWrap = document.createElement('span');
      badgesWrap.className = 'onboarding-tier-badges';

      if (isRecommended) {
        const recPill = document.createElement('span');
        recPill.className = 'de-pill de-pill-amber';
        recPill.textContent = t('mm_badge_recommended');
        badgesWrap.appendChild(recPill);
      }

      const stPill = document.createElement('span');
      stPill.className = `de-pill ${status.pillClass}`;
      stPill.textContent = status.label;
      badgesWrap.appendChild(stPill);

      topRow.appendChild(nameWrap);
      topRow.appendChild(badgesWrap);

      const metaRow = document.createElement('span');
      metaRow.className = 'onboarding-tier-meta tabular-nums';
      metaRow.textContent = `${formatBytesCompact(model.sizeBytes)} · RAM ${formatMiBAsGiB(model.minRamMiB)}${model.minVramMiB ? ` · VRAM ${formatMiBAsGiB(model.minVramMiB)}` : ' · CPU'} · ${compat.label}`;

      card.appendChild(topRow);
      card.appendChild(metaRow);
      frag.appendChild(card);
    });

    listEl.replaceChildren(frag);
    updateOnboardingInstallCta();
  }

  function selectOnboardingModel(modelId) {
    if (!modelId) return;
    selectedOnboardingModelId = modelId;
    renderOnboardingTierCards();
  }

  async function openOnboardingModal(triggerEl) {
    openModal('onboarding-modal', triggerEl);
    setInlineFeedback('onboarding-feedback', '', '');
    const bridge = getDesktopBridge();
    if (!bridge) return;

    const [hwResult, catalogResult] = await Promise.allSettled([
      bridge.probeHardware(),
      bridge.getModelCatalog()
    ]);

    const errors = [];
    if (hwResult.status === 'fulfilled' && hwResult.value) {
      cachedHardwareProfile = hwResult.value;
      renderHardwareTelemetry(hwResult.value);
    } else {
      const hwErr = hwResult.status === 'rejected'
        ? String((hwResult.reason && hwResult.reason.message) || hwResult.reason || t('hw_cpu_unavailable'))
        : t('hw_cpu_unavailable');
      errors.push(`Hardware: ${hwErr}`);
      renderHardwareTelemetry({
        supported: false,
        cpuModel: t('hw_cpu_unavailable'),
        physicalCores: 0,
        totalRamMiB: 0,
        gpus: [],
        recommendedBackend: 'auto'
      });
    }

    if (catalogResult.status === 'fulfilled' && catalogResult.value) {
      cachedCatalogEntries = Array.isArray(catalogResult.value.catalog) ? catalogResult.value.catalog : [];
      renderOnboardingTierCards();
    } else {
      const catErr = catalogResult.status === 'rejected'
        ? String((catalogResult.reason && catalogResult.reason.message) || catalogResult.reason || t('onboarding_catalog_error'))
        : t('onboarding_catalog_error');
      errors.push(catErr);
    }

    if (errors.length > 0) {
      setInlineFeedback(
        'onboarding-feedback',
        `${t('onboarding_catalog_error')} (${errors.join(' · ')})`,
        'error'
      );
    } else if (!bridge.isDesktop()) {
      setInlineFeedback(
        'onboarding-feedback',
        t('onboarding_web_notice'),
        'info'
      );
    }
  }

  async function handleOnboardingInstallOrActivate() {
    const bridge = getDesktopBridge();
    if (!bridge || !selectedOnboardingModelId) return;

    const chosen = cachedCatalogEntries.find((m) => m.id === selectedOnboardingModelId);
    if (!chosen) return;

    if (!bridge.isDesktop()) {
      syncActiveModelAcrossUi(chosen.id);
      closeActiveModal(true);
      const input = document.getElementById('question-input');
      if (input) input.focus();
      return;
    }

    const st = getModelStatusDescriptor(chosen);
    const reuseCheck = document.getElementById('onboarding-ollama-reuse');
    const allowReuse = reuseCheck ? reuseCheck.checked : true;
    const progressPanel = document.getElementById('onboarding-progress-panel');
    const stageEl = document.getElementById('onboarding-progress-stage');

    setInlineFeedback('onboarding-feedback', '', '');

    try {
      if (st.key !== 'Installed' && st.key !== 'Active') {
        activeDownloadModelId = chosen.id;
        if (progressPanel) progressPanel.hidden = false;
        if (stageEl) stageEl.textContent = allowReuse && st.key === 'OllamaReusable'
          ? t('onboarding_linking_ollama')
          : t('onboarding_starting_dl');
        updateOnboardingInstallCta();

        const installRes = await bridge.installModel(chosen.id, allowReuse);
        if (installRes && installRes.ok === false) {
          activeDownloadModelId = '';
          updateOnboardingInstallCta();
          setInlineFeedback('onboarding-feedback', installRes.error || t('dl_stage_error'), 'error');
          return;
        }
      }

      if (stageEl) stageEl.textContent = t('onboarding_activating');
      await bridge.activateModel(chosen.id, { ctxSize: chosen.recommendedCtx });
      await bridge.saveSettings({ onboardingCompleted: true }).catch(() => {});

      const shell = document.getElementById('app-shell');
      if (shell) shell.setAttribute('data-onboarding-completed', 'true');
      activeDownloadModelId = '';
      activeDownloadProgressByModel.delete(chosen.id);
      if (progressPanel) progressPanel.hidden = true;

      syncActiveModelAcrossUi(chosen.id);
      await refreshOllamaModelsDropdown();
      closeActiveModal(false);

      const qInput = document.getElementById('question-input');
      if (qInput) qInput.focus();
    } catch (err) {
      activeDownloadModelId = '';
      updateOnboardingInstallCta();
      setInlineFeedback(
        'onboarding-feedback',
        String((err && err.message) || err || t('dl_stage_error')),
        'error'
      );
    }
  }

  async function handleOnboardingCancelDownload(keepPartial) {
    const bridge = getDesktopBridge();
    if (!bridge || !activeDownloadModelId) return;
    const targetId = activeDownloadModelId;
    try {
      await bridge.cancelModelDownload(targetId, keepPartial);
      activeDownloadModelId = '';
      activeDownloadProgressByModel.delete(targetId);
      const progressPanel = document.getElementById('onboarding-progress-panel');
      if (progressPanel) progressPanel.hidden = true;
      setInlineFeedback(
        'onboarding-feedback',
        keepPartial
          ? t('onboarding_paused_msg')
          : t('onboarding_cancelled_msg'),
        'info'
      );
      updateOnboardingInstallCta();
      renderOnboardingTierCards();
      renderModelManagerList();
    } catch (err) {
      setInlineFeedback('onboarding-feedback', String((err && err.message) || t('dl_stage_error')), 'error');
    }
  }

  // --- 13.2 Seletor 5 Tiers eriktonon/* & Model Manager ---
  function renderRuntimeStrip(runtimeStatus) {
    const badgeEl = document.getElementById('mm-runtime-state-badge');
    const metaEl = document.getElementById('mm-runtime-hardware-meta');
    const unloadBtn = document.getElementById('mm-unload-vram-btn');
    const bridge = getDesktopBridge();
    const isDesk = Boolean(bridge && bridge.isDesktop());

    if (unloadBtn) {
      unloadBtn.disabled = !isDesk;
      unloadBtn.title = isDesk
        ? t('mm_unload_vram_title')
        : t('mm_desktop_only_dl');
    }

    if (!runtimeStatus) return;
    const state = String(runtimeStatus.llamaState || 'idle').toLowerCase();
    const isActive = state === 'ready' || state === 'running';
    if (badgeEl) {
      badgeEl.textContent = isActive
        ? t('rt_active', { backend: runtimeStatus.activeBackend || 'local' })
        : state === 'loading'
        ? t('rt_loading')
        : state === 'unloaded' || state === 'idle'
        ? t('rt_unloaded')
        : `${state}`;
      badgeEl.className = `de-pill ${isActive ? 'de-pill-ok' : state === 'loading' ? 'de-pill-warn' : 'de-pill-neutral'}`;
    }

    if (metaEl) {
      const parts = [];
      if (runtimeStatus.activeModelId) parts.push(runtimeStatus.activeModelId);
      if (runtimeStatus.gpuLayers !== null && runtimeStatus.gpuLayers !== undefined) {
        parts.push(`-ngl ${runtimeStatus.gpuLayers}`);
      }
      if (runtimeStatus.vramEstMiB) parts.push(`~${formatMiBAsGiB(runtimeStatus.vramEstMiB)} VRAM`);
      if (Number.isFinite(Number(runtimeStatus.idleCountdownSecs)) && Number(runtimeStatus.idleCountdownSecs) > 0) {
        parts.push(t('rt_auto_unload', { secs: runtimeStatus.idleCountdownSecs }));
      }
      metaEl.textContent = parts.join(' · ') || t('mm_runtime_local');
    }
  }

  function setModelManagerTierFilter(tierKey) {
    currentTierFilter = tierKey || 'all';
    document.querySelectorAll('[data-mm-tier-filter]').forEach((tab) => {
      const isActive = tab.getAttribute('data-mm-tier-filter') === currentTierFilter;
      tab.classList.toggle('is-active', isActive);
      tab.setAttribute('aria-selected', isActive ? 'true' : 'false');
    });
    renderModelManagerList();
  }

  function renderModelManagerList() {
    const listEl = document.getElementById('mm-model-list');
    if (!listEl) return;

    const bridge = getDesktopBridge();
    const isDesk = Boolean(bridge && bridge.isDesktop());
    const activeModelFromSelect = document.getElementById('model-select')?.value || '';
    const frag = document.createDocumentFragment();

    const tierGroups = getTierGroupOrder();
    const groups = currentTierFilter === 'all'
      ? tierGroups
      : tierGroups.filter((g) => g.key === currentTierFilter);

    let totalRendered = 0;

    groups.forEach((group) => {
      const entries = cachedCatalogEntries.filter((m) => mapTierToGroupKey(m.tier) === group.key);
      if (entries.length === 0) return;

      const section = document.createElement('section');
      section.className = 'mm-tier-group';
      section.setAttribute('aria-label', group.title);

      const groupHead = document.createElement('div');
      groupHead.className = 'mm-tier-group-head';

      const gTitle = document.createElement('h3');
      gTitle.className = 'mm-tier-group-title';
      gTitle.textContent = group.title;

      const gSub = document.createElement('span');
      gSub.className = 'mm-tier-group-sub';
      gSub.textContent = group.subtitle;

      groupHead.appendChild(gTitle);
      groupHead.appendChild(gSub);
      section.appendChild(groupHead);

      entries.forEach((model) => {
        totalRendered += 1;
        const effectiveModel = {
          ...model,
          active: Boolean(model.active || (activeModelFromSelect && model.id === activeModelFromSelect))
        };
        const status = getModelStatusDescriptor(effectiveModel);
        const compat = evaluateHardwareCompatibility(effectiveModel, cachedHardwareProfile);
        const dlProgress = activeDownloadProgressByModel.get(model.id);

        const row = document.createElement('article');
        row.className = `mm-model-row${effectiveModel.active ? ' is-active-model' : ''}`;
        row.setAttribute('data-model-row', model.id);

        const infoCol = document.createElement('div');
        infoCol.className = 'mm-model-info';

        const nameLine = document.createElement('div');
        nameLine.className = 'mm-model-name-line';

        const nameEl = document.createElement('strong');
        nameEl.className = 'mm-model-name';
        nameEl.textContent = model.displayName || model.id;
        nameLine.appendChild(nameEl);

        if (model.flagship) {
          const flagBadge = document.createElement('span');
          flagBadge.className = 'de-pill de-pill-amber';
          flagBadge.textContent = t('mm_badge_flagship');
          nameLine.appendChild(flagBadge);
        }

        const statusBadge = document.createElement('span');
        statusBadge.className = `de-pill ${status.pillClass}`;
        statusBadge.textContent = status.label;
        nameLine.appendChild(statusBadge);

        const idLine = document.createElement('div');
        idLine.className = 'mm-model-id-line';
        const codeEl = document.createElement('code');
        codeEl.className = 'de-code-inline';
        codeEl.textContent = model.id;
        idLine.appendChild(codeEl);

        const specsLine = document.createElement('div');
        specsLine.className = 'mm-model-specs tabular-nums';
        const ctxK = Math.round(Number(model.recommendedCtx || 16384) / 1024);
        const ramPart = t('mm_row_min_ram', { ram: formatMiBAsGiB(model.minRamMiB) });
        const vramPart = model.minVramMiB
          ? t('mm_row_min_vram', { vram: formatMiBAsGiB(model.minVramMiB) })
          : 'CPU-only';
        const ctxPart = t('mm_row_context', { ctx: `${ctxK}K` });
        specsLine.textContent = `${formatBytesCompact(model.sizeBytes)} · ${ramPart} · ${vramPart} · ${ctxPart}`;

        const compatPill = document.createElement('span');
        compatPill.className = `mm-compat-tag is-${compat.level}`;
        compatPill.textContent = compat.label;
        specsLine.appendChild(document.createTextNode(' · '));
        specsLine.appendChild(compatPill);

        infoCol.appendChild(nameLine);
        infoCol.appendChild(idLine);
        infoCol.appendChild(specsLine);

        if (dlProgress) {
          const progWrap = document.createElement('div');
          progWrap.className = 'mm-inline-progress';
          const pct = dlProgress.bytesTotal > 0
            ? Math.min(100, Math.round((dlProgress.bytesDone / dlProgress.bytesTotal) * 100))
            : 0;
          const bar = document.createElement('progress');
          bar.className = 'de-progress-bar';
          bar.max = 100;
          bar.value = pct;
          const cap = document.createElement('span');
          cap.className = 'mm-inline-progress-text tabular-nums';
          cap.textContent = `${dlProgress.stageLabel} · ${pct}% (${formatBytesCompact(dlProgress.bytesDone)} / ${formatBytesCompact(dlProgress.bytesTotal)})`;
          progWrap.appendChild(bar);
          progWrap.appendChild(cap);
          infoCol.appendChild(progWrap);
        }

        const actionsCol = document.createElement('div');
        actionsCol.className = 'mm-model-actions';

        if (dlProgress) {
          const cancelBtn = document.createElement('button');
          cancelBtn.type = 'button';
          cancelBtn.className = 'de-btn de-btn-danger de-btn-sm';
          cancelBtn.setAttribute('data-mm-action', 'cancel');
          cancelBtn.setAttribute('data-model-id', model.id);
          cancelBtn.textContent = t('mm_btn_cancel');
          actionsCol.appendChild(cancelBtn);
        } else {
          if (status.key === 'Active') {
            const activeLbl = document.createElement('span');
            activeLbl.className = 'mm-active-label';
            activeLbl.textContent = t('mm_btn_in_use');
            actionsCol.appendChild(activeLbl);
          } else if (status.key === 'Installed') {
            const actBtn = document.createElement('button');
            actBtn.type = 'button';
            actBtn.className = 'de-btn de-btn-primary de-btn-sm';
            actBtn.setAttribute('data-mm-action', 'activate');
            actBtn.setAttribute('data-model-id', model.id);
            actBtn.textContent = t('mm_btn_activate');
            actionsCol.appendChild(actBtn);
          } else if (status.key === 'OllamaReusable') {
            const reuseBtn = document.createElement('button');
            reuseBtn.type = 'button';
            reuseBtn.className = 'de-btn de-btn-primary de-btn-sm';
            reuseBtn.setAttribute('data-mm-action', isDesk ? 'install' : 'activate');
            reuseBtn.setAttribute('data-model-id', model.id);
            reuseBtn.textContent = isDesk ? t('mm_btn_reuse') : t('mm_btn_activate');
            actionsCol.appendChild(reuseBtn);
          } else {
            const dlBtn = document.createElement('button');
            dlBtn.type = 'button';
            dlBtn.className = 'de-btn de-btn-secondary de-btn-sm';
            dlBtn.setAttribute('data-mm-action', isDesk ? 'install' : 'activate');
            dlBtn.setAttribute('data-model-id', model.id);
            if (!isDesk) {
              dlBtn.disabled = true;
              dlBtn.title = t('mm_desktop_only_dl');
            }
            dlBtn.textContent = t('mm_btn_install');
            actionsCol.appendChild(dlBtn);
          }

          if (model.installed && !effectiveModel.active && isDesk) {
            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.className = 'de-btn de-btn-ghost de-btn-sm';
            delBtn.setAttribute('data-mm-action', 'delete');
            delBtn.setAttribute('data-model-id', model.id);
            delBtn.title = t('mm_btn_remove_title');
            delBtn.textContent = t('mm_btn_remove');
            actionsCol.appendChild(delBtn);
          }
        }

        row.appendChild(infoCol);
        row.appendChild(actionsCol);
        section.appendChild(row);
      });

      frag.appendChild(section);
    });

    if (totalRendered === 0) {
      const empty = document.createElement('div');
      empty.className = 'mm-empty-state';
      empty.textContent = t('mm_empty');
      frag.appendChild(empty);
    }

    listEl.replaceChildren(frag);
  }

  async function openModelManagerModal(triggerEl) {
    openModal('model-manager-modal', triggerEl);
    setInlineFeedback('mm-feedback', '', '');
    const bridge = getDesktopBridge();
    if (!bridge) return;

    const [hwResult, catalogResult, rtResult] = await Promise.allSettled([
      cachedHardwareProfile ? Promise.resolve(cachedHardwareProfile) : bridge.probeHardware(),
      bridge.getModelCatalog(),
      bridge.getRuntimeStatus()
    ]);

    const errors = [];
    if (hwResult.status === 'fulfilled' && hwResult.value) {
      cachedHardwareProfile = hwResult.value;
    } else if (hwResult.status === 'rejected') {
      errors.push(`Hardware: ${String((hwResult.reason && hwResult.reason.message) || hwResult.reason)}`);
    }

    if (catalogResult.status === 'fulfilled' && catalogResult.value) {
      cachedCatalogEntries = Array.isArray(catalogResult.value.catalog) ? catalogResult.value.catalog : [];
    } else if (catalogResult.status === 'rejected') {
      errors.push(String((catalogResult.reason && catalogResult.reason.message) || catalogResult.reason));
    }

    if (rtResult.status === 'fulfilled' && rtResult.value) {
      cachedRuntimeStatus = rtResult.value;
      renderRuntimeStrip(rtResult.value);
    } else if (rtResult.status === 'rejected') {
      errors.push(`Runtime: ${String((rtResult.reason && rtResult.reason.message) || rtResult.reason)}`);
    }

    renderModelManagerList();
    if (errors.length > 0) {
      setInlineFeedback('mm-feedback', `${t('onboarding_catalog_error')} (${errors.join(' · ')})`, 'error');
    }
  }

  async function handleModelManagerAction(action, modelId, buttonEl) {
    const bridge = getDesktopBridge();
    if (!bridge) return;
    setInlineFeedback('mm-feedback', '', '');
    if (buttonEl) buttonEl.disabled = true;

    try {
      if (action === 'install') {
        activeDownloadModelId = modelId;
        activeDownloadProgressByModel.set(modelId, {
          stage: 'oci',
          stageLabel: t('onboarding_starting_dl'),
          bytesDone: 0,
          bytesTotal: 0
        });
        renderModelManagerList();
        const res = await bridge.installModel(modelId, true);
        if (res && res.ok === false) {
          activeDownloadModelId = '';
          activeDownloadProgressByModel.delete(modelId);
          setInlineFeedback('mm-feedback', res.error || t('dl_stage_error'), 'error');
        } else {
          activeDownloadModelId = '';
          activeDownloadProgressByModel.delete(modelId);
          setInlineFeedback('mm-feedback', t('mm_installed_ok', { model: modelId }), 'ok');
        }
      } else if (action === 'activate') {
        const entry = cachedCatalogEntries.find((m) => m.id === modelId);
        const res = await bridge.activateModel(modelId, entry ? { ctxSize: entry.recommendedCtx } : {});
        if (res && res.ok === false) {
          setInlineFeedback('mm-feedback', res.error || t('dl_stage_error'), 'error');
        } else {
          syncActiveModelAcrossUi(modelId);
          setInlineFeedback('mm-feedback', t('mm_activated_ok', { model: modelId }), 'ok');
        }
      } else if (action === 'cancel') {
        await bridge.cancelModelDownload(modelId, false);
        activeDownloadModelId = '';
        activeDownloadProgressByModel.delete(modelId);
        setInlineFeedback('mm-feedback', t('mm_cancelled_ok', { model: modelId }), 'info');
      } else if (action === 'delete') {
        const res = await bridge.deleteModel(modelId);
        if (res && res.ok === false) {
          setInlineFeedback('mm-feedback', res.error || t('dl_stage_error'), 'error');
        } else {
          setInlineFeedback('mm-feedback', t('mm_deleted_ok', { model: modelId }), 'info');
        }
      }

      const [catalogRes, rtStatus] = await Promise.all([
        bridge.getModelCatalog(),
        bridge.getRuntimeStatus()
      ]);
      cachedCatalogEntries = Array.isArray(catalogRes?.catalog) ? catalogRes.catalog : cachedCatalogEntries;
      cachedRuntimeStatus = rtStatus;
      renderRuntimeStrip(rtStatus);
      renderModelManagerList();
      await refreshOllamaModelsDropdown();
    } catch (err) {
      setInlineFeedback('mm-feedback', String((err && err.message) || err || t('dl_stage_error')), 'error');
    } finally {
      if (buttonEl && document.body.contains(buttonEl)) {
        buttonEl.disabled = false;
      }
    }
  }

  async function handleUnloadVramNow() {
    const bridge = getDesktopBridge();
    if (!bridge) return;
    setInlineFeedback('mm-feedback', '', '');
    try {
      const res = await bridge.unloadLlmNow();
      if (res && res.ok === false) {
        setInlineFeedback('mm-feedback', res.error || t('mm_unload_unavailable'), 'info');
        return;
      }
      const rtStatus = await bridge.getRuntimeStatus();
      cachedRuntimeStatus = rtStatus;
      renderRuntimeStrip(rtStatus);
      setInlineFeedback('mm-feedback', t('mm_unloaded_ok'), 'ok');
    } catch (err) {
      setInlineFeedback('mm-feedback', String((err && err.message) || t('mm_unload_unavailable')), 'error');
    }
  }

  function showRuntimeOomAlert(eventPayload) {
    const msg = String((eventPayload && eventPayload.message) || t('oom_default'));
    const gpuInfo = eventPayload && eventPayload.gpuLayers !== undefined
      ? ` (-ngl ${eventPayload.gpuLayers})`
      : '';
    const fullText = `${msg}${gpuInfo}`;

    const banner = document.getElementById('runtime-alert-banner');
    if (banner) {
      const textSpan = document.createElement('span');
      textSpan.className = 'runtime-alert-text';
      textSpan.textContent = fullText;

      const actions = document.createElement('div');
      actions.className = 'runtime-alert-actions';

      const switchBtn = document.createElement('button');
      switchBtn.type = 'button';
      switchBtn.className = 'de-btn de-btn-secondary de-btn-sm';
      switchBtn.setAttribute('data-open-model-manager', '1');
      switchBtn.textContent = t('oom_switch_tier');

      const dismissBtn = document.createElement('button');
      dismissBtn.type = 'button';
      dismissBtn.className = 'de-btn de-btn-ghost de-btn-sm';
      dismissBtn.setAttribute('data-dismiss-runtime-alert', '1');
      dismissBtn.textContent = t('oom_dismiss');

      actions.appendChild(switchBtn);
      actions.appendChild(dismissBtn);
      banner.replaceChildren(textSpan, actions);
      banner.hidden = false;
    }

    const mmAlert = document.getElementById('mm-oom-alert');
    if (mmAlert) {
      mmAlert.textContent = fullText;
      mmAlert.hidden = false;
    }
  }

  function handleDownloadProgressEvent(payload) {
    if (!payload || !payload.modelId) return;
    const stageMap = {
      oci: t('dl_stage_oci'),
      hf: t('dl_stage_hf'),
      'ollama-reuse': t('dl_stage_ollama'),
      'verifying-sha256': t('dl_stage_sha'),
      ready: t('dl_stage_ready'),
      error: payload.message || t('dl_stage_error')
    };
    const stage = String(payload.stage || 'oci');
    const stageLabel = stageMap[stage] || stage;
    const bytesDone = Number(payload.bytesDone || 0);
    const bytesTotal = Number(payload.bytesTotal || 0);
    const pct = bytesTotal > 0 ? Math.min(100, Math.round((bytesDone / bytesTotal) * 100)) : (stage === 'ready' ? 100 : 0);

    if (stage === 'ready' || stage === 'error') {
      activeDownloadProgressByModel.delete(payload.modelId);
      if (activeDownloadModelId === payload.modelId) {
        activeDownloadModelId = '';
      }
    } else {
      activeDownloadModelId = payload.modelId;
      activeDownloadProgressByModel.set(payload.modelId, {
        stage,
        stageLabel,
        bytesDone,
        bytesTotal,
        speedBps: Number(payload.speedBps || 0),
        etaSecs: Number(payload.etaSecs || 0)
      });
    }

    // Atualiza painel do Onboarding Wizard se visível
    const progressPanel = document.getElementById('onboarding-progress-panel');
    if (progressPanel && !progressPanel.hidden) {
      const stageEl = document.getElementById('onboarding-progress-stage');
      const pctEl = document.getElementById('onboarding-progress-pct');
      const barEl = document.getElementById('onboarding-progress-bar');
      const metricsEl = document.getElementById('onboarding-progress-metrics');

      if (stageEl) stageEl.textContent = stageLabel;
      if (pctEl) pctEl.textContent = `${pct}%`;
      if (barEl) barEl.value = pct;
      if (metricsEl) {
        const parts = [`${formatBytesCompact(bytesDone)} / ${formatBytesCompact(bytesTotal)}`];
        if (payload.speedBps) parts.push(formatSpeedBps(payload.speedBps));
        const eta = formatEtaSeconds(payload.etaSecs);
        if (eta) parts.push(eta);
        metricsEl.textContent = parts.join(' · ');
      }
    }

    if (activeModalId === 'model-manager-modal') {
      renderModelManagerList();
    }
  }

  function handleRuntimeStateEvent(payload) {
    if (!payload) return;
    const st = String(payload.state || '').toLowerCase();
    if (
      payload.code === 'ERR_LLAMA_OOM_FALLBACK' ||
      payload.code === 'ERR_LLAMA_GPU_UNAVAILABLE' ||
      st === 'oom_fallback' ||
      st === 'oom-fallback' ||
      st === 'cpu-fallback'
    ) {
      showRuntimeOomAlert(payload);
    }
    if (st === 'provisioning' && payload.message) {
      const stageEl = document.getElementById('onboarding-progress-stage');
      if (activeModalId === 'onboarding-modal' && stageEl) {
        stageEl.textContent = String(payload.message);
      } else if (activeModalId === 'model-manager-modal') {
        setInlineFeedback('mm-feedback', String(payload.message), 'info');
      } else {
        showComposerError(String(payload.message));
      }
    }
    if (activeModalId === 'model-manager-modal') {
      const bridge = getDesktopBridge();
      if (bridge) {
        bridge.getRuntimeStatus().then((rt) => {
          cachedRuntimeStatus = rt;
          renderRuntimeStrip(rt);
        }).catch(() => {});
      }
    }
  }

  // --- 13.3 Split-View Source Reader + "Perguntar sobre esta página" + Janela Auxiliar ---
  function isSourceReaderOpen() {
    const panel = document.getElementById('source-reader-panel');
    return Boolean(panel && !panel.hidden);
  }

  function closeSourceReader(restoreFocus) {
    const panel = document.getElementById('source-reader-panel');
    const shell = document.getElementById('app-shell');
    const frame = document.getElementById('reader-sandbox-frame');
    if (panel) panel.hidden = true;
    if (shell) shell.classList.remove('reader-open');
    if (frame) frame.removeAttribute('srcdoc');
    activeReaderSource = null;

    if (restoreFocus && readerPreviouslyFocused && typeof readerPreviouslyFocused.focus === 'function') {
      readerPreviouslyFocused.focus();
    }
    readerPreviouslyFocused = null;
  }

  async function openSourceReader(dbSourceId, triggerEl) {
    const panel = document.getElementById('source-reader-panel');
    const shell = document.getElementById('app-shell');
    const statusEl = document.getElementById('reader-status');
    const frame = document.getElementById('reader-sandbox-frame');
    const titleEl = document.getElementById('reader-title');
    const domainEl = document.getElementById('reader-domain');
    const badgeEl = document.getElementById('reader-citation-badge');
    const wordsEl = document.getElementById('reader-word-count');
    const extBtn = document.getElementById('reader-open-external-btn');
    const askFeedback = document.getElementById('reader-ask-feedback');

    if (!panel || !frame) return;

    readerPreviouslyFocused = triggerEl || document.activeElement;
    panel.hidden = false;
    if (shell) shell.classList.add('reader-open');
    if (askFeedback) {
      askFeedback.textContent = '';
      askFeedback.hidden = true;
    }
    if (statusEl) {
      statusEl.textContent = t('reader_loading');
      statusEl.hidden = false;
    }
    if (extBtn) extBtn.disabled = true;
    frame.removeAttribute('srcdoc');

    try {
      const res = await fetch(`/api/sources/${encodeURIComponent(String(dbSourceId))}/reader`, {
        headers: { Accept: 'application/json' }
      });
      const data = await res.json();
      if (!res.ok || !data || !data.ok) {
        if (statusEl) {
          statusEl.textContent = (data && data.error) || t('reader_load_error');
          statusEl.hidden = false;
        }
        return;
      }

      activeReaderSource = {
        id: data.id,
        turnId: data.turnId,
        url: data.url,
        title: data.title,
        domain: data.domain
      };

      if (badgeEl) badgeEl.textContent = `[${data.citationIndex || 1}]`;
      if (domainEl) domainEl.textContent = data.domain || t('reader_default_domain');
      if (wordsEl) wordsEl.textContent = t('reader_words', { count: Number(data.wordCount || 0) });
      if (titleEl) titleEl.textContent = data.title || data.domain || t('sources_verified_title_fallback');
      if (extBtn) extBtn.disabled = !data.url || data.url === '#';
      if (statusEl) statusEl.hidden = true;

      frame.srcdoc = String(data.sandboxSrcdoc || '');

      const closeBtn = document.getElementById('reader-close-btn');
      if (closeBtn && typeof closeBtn.focus === 'function') {
        window.setTimeout(() => closeBtn.focus(), 20);
      }
    } catch (_) {
      if (statusEl) {
        statusEl.textContent = t('reader_net_error');
        statusEl.hidden = false;
      }
    }
  }

  let openingAuxiliaryReader = false;

  async function handleOpenAuxiliaryReaderWindow() {
    if (!activeReaderSource || !activeReaderSource.url || activeReaderSource.url === '#') return;
    if (openingAuxiliaryReader) return;
    openingAuxiliaryReader = true;
    const btn = document.getElementById('reader-open-external-btn');
    const statusEl = document.getElementById('reader-status');
    if (btn) btn.disabled = true;
    try {
      const bridge = getDesktopBridge();
      if (bridge) {
        const res = await bridge.openAuxiliaryReaderWindow(activeReaderSource.url, activeReaderSource.title);
        if (res && res.ok === false && statusEl) {
          statusEl.textContent = t('reader_open_error', { error: res.error || 'blocked' });
          statusEl.hidden = false;
        }
      } else {
        window.open(activeReaderSource.url, '_blank', 'noopener,noreferrer');
      }
    } catch (err) {
      if (statusEl) {
        const msg = (err && (err.message || err.error)) || String(err || 'error');
        statusEl.textContent = t('reader_open_error', { error: msg });
        statusEl.hidden = false;
      }
    } finally {
      window.setTimeout(() => {
        openingAuxiliaryReader = false;
        if (btn) btn.disabled = false;
      }, 350);
    }
  }

  function bindReaderAskForm() {
    const form = document.getElementById('reader-ask-form');
    if (!form || form.dataset.readerAskBound) return;
    form.dataset.readerAskBound = '1';

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const input = document.getElementById('reader-ask-input');
      const submitBtn = document.getElementById('reader-ask-submit');
      const feedback = document.getElementById('reader-ask-feedback');
      const question = input ? input.value.trim() : '';

      if (!activeReaderSource || !activeReaderSource.id) {
        if (feedback) {
          feedback.textContent = t('reader_ask_need_source');
          feedback.hidden = false;
        }
        return;
      }
      if (!question) {
        if (feedback) {
          feedback.textContent = t('reader_ask_need_question');
          feedback.hidden = false;
        }
        if (input) input.focus();
        return;
      }

      if (submitBtn) submitBtn.disabled = true;
      if (feedback) {
        feedback.textContent = t('reader_ask_creating');
        feedback.hidden = false;
      }

      try {
        const convId = document.getElementById('active-conversation-id')?.value || '';
        const model = document.getElementById('model-select')?.value || '';
        const searchLang = document.getElementById('lang-select')?.value || getActiveUiLang();
        const focusMode = document.getElementById('focus-select')?.value || 'web';
        const searchScope = document.getElementById('scope-select')?.value || 'global';

        const prep = await ensureDesktopLlmReadyForInference(model, (msg) => {
          if (feedback && msg) {
            feedback.textContent = msg;
            feedback.hidden = false;
          }
        });
        if (!prep || !prep.ok) {
          if (feedback) {
            feedback.textContent = (prep && prep.error) || t('reader_ask_need_model');
            feedback.hidden = false;
          }
          return;
        }

        const res = await fetch(`/api/sources/${encodeURIComponent(String(activeReaderSource.id))}/ask`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            question,
            conversationId: convId || undefined,
            model: prep.modelId || model,
            searchLang,
            focusMode,
            searchScope
          })
        });
        const data = await res.json();

        if (!res.ok || !data || !data.ok) {
          if (feedback) {
            feedback.textContent = (data && data.error) || t('reader_ask_send_error');
            feedback.hidden = false;
          }
          return;
        }

        const turnsEl = document.getElementById('conversation-turns');
        if (turnsEl && data.turnHtml) {
          const parsed = new window.DOMParser().parseFromString(data.turnHtml, 'text/html');
          const turnArticle = parsed.body.querySelector('article.turn-card');
          if (turnArticle) {
            turnsEl.appendChild(document.importNode(turnArticle, true));
          }
        }

        const emptyHero = document.getElementById('empty-hero');
        if (emptyHero) emptyHero.remove();
        const heroSuggestions = document.getElementById('hero-suggestions');
        if (heroSuggestions) heroSuggestions.remove();

        const stageShell = document.getElementById('stage-shell');
        if (stageShell) {
          stageShell.classList.remove('stage-empty');
          stageShell.classList.add('stage-thread');
        }

        const convInput = document.getElementById('active-conversation-id');
        if (convInput && data.conversationId) {
          convInput.value = String(data.conversationId);
        }
        if (data.conversationId && window.history && typeof window.history.pushState === 'function') {
          window.history.pushState({}, '', `/c/${data.conversationId}`);
        }

        if (input) input.value = '';
        if (feedback) {
          feedback.textContent = t('reader_ask_sent');
          feedback.hidden = false;
        }

        if (data.turnId) {
          connectTurnStream(String(data.turnId), { shouldScroll: true });
        }
      } catch (_) {
        if (feedback) {
          feedback.textContent = t('reader_ask_net_error');
          feedback.hidden = false;
        }
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    });
  }

  // --- 13.4 Settings UI Modal (0600 + Web/Headless degradation) ---
  function renderSecretsSummary(secrets) {
    const container = document.getElementById('settings-secrets-summary');
    if (!container) return;

    const entries = [
      { label: 'Brave Search', info: secrets && secrets.braveApiKey },
      { label: 'OpenAI', info: secrets && secrets.openaiApiKey },
      { label: 'Anthropic', info: secrets && secrets.anthropicApiKey }
    ];

    const frag = document.createDocumentFragment();
    entries.forEach((item) => {
      const pill = document.createElement('span');
      const configured = Boolean(item.info && item.info.configured);
      pill.className = `de-pill ${configured ? 'de-pill-ok' : 'de-pill-neutral'}`;
      pill.textContent = configured ? `${item.label}: ***` : `${item.label}: ${t('settings_secrets_unset')}`;
      frag.appendChild(pill);
    });
    container.replaceChildren(frag);
  }

  async function openSettingsModal(triggerEl) {
    openModal('settings-modal', triggerEl);
    setInlineFeedback('settings-feedback', '', '');
    const bridge = getDesktopBridge();
    if (!bridge) return;

    const isDesk = bridge.isDesktop();
    const desktopBadge = document.getElementById('settings-desktop-mode-badge');
    const backendEl = document.getElementById('setting-llm-backend');
    const gpuLayersEl = document.getElementById('setting-llm-gpuLayers');
    const modelsDirEl = document.getElementById('setting-storage-modelsDir');

    if (desktopBadge) {
      desktopBadge.textContent = isDesk ? t('settings_mode_desktop') : t('settings_mode_web');
      desktopBadge.className = `de-pill ${isDesk ? 'de-pill-ok' : 'de-pill-neutral'}`;
    }
    [backendEl, gpuLayersEl, modelsDirEl].forEach((el) => {
      if (el) el.disabled = !isDesk;
    });

    try {
      const res = await bridge.readSettings();
      if (!res || !res.ok || !res.settings) {
        setInlineFeedback('settings-feedback', (res && res.error) || t('settings_load_error'), 'error');
        return;
      }

      const cfg = res.settings;
      const langEl = document.getElementById('setting-ui-language');
      const focusEl = document.getElementById('setting-ui-defaultFocus');
      const scopeEl = document.getElementById('setting-ui-defaultScope');
      const extBrowserEl = document.getElementById('setting-ui-externalBrowserMode');
      const trayEl = document.getElementById('setting-ui-minimizeToTray');
      const idleEl = document.getElementById('setting-llm-idleUnloadSecs');
      const lpEl = document.getElementById('setting-extraction-lightpandaEnabled');
      const qdEl = document.getElementById('setting-memory-qdrantEnabled');

      if (langEl && cfg.ui && cfg.ui.language) langEl.value = cfg.ui.language;
      if (focusEl && cfg.ui && cfg.ui.defaultFocus) focusEl.value = cfg.ui.defaultFocus;
      if (scopeEl && cfg.ui && cfg.ui.defaultScope) scopeEl.value = cfg.ui.defaultScope;
      if (extBrowserEl && cfg.ui) {
        const modeVal = String(cfg.ui.externalBrowserMode || 'app_window');
        if (Array.from(extBrowserEl.options).some((o) => o.value === modeVal)) {
          extBrowserEl.value = modeVal;
        }
      }
      if (trayEl && cfg.ui) trayEl.checked = Boolean(cfg.ui.minimizeToTray);
      if (idleEl && cfg.llm && cfg.llm.idleUnloadSecs !== undefined) {
        const strVal = String(cfg.llm.idleUnloadSecs);
        if (Array.from(idleEl.options).some((o) => o.value === strVal)) {
          idleEl.value = strVal;
        }
      }
      if (lpEl && cfg.extraction) lpEl.checked = Boolean(cfg.extraction.lightpandaEnabled);
      if (qdEl && cfg.memory) qdEl.checked = Boolean(cfg.memory.qdrantEnabled);

      if (backendEl && cfg.llm && cfg.llm.backend) backendEl.value = cfg.llm.backend;
      if (gpuLayersEl && cfg.llm && cfg.llm.gpuLayers !== undefined) {
        gpuLayersEl.value = String(cfg.llm.gpuLayers);
      }
      if (modelsDirEl && cfg.storage) {
        modelsDirEl.value = cfg.storage.modelsDir ? String(cfg.storage.modelsDir) : '';
      }

      renderSecretsSummary(res.secrets || {});
    } catch (_) {
      setInlineFeedback('settings-feedback', t('settings_load_error'), 'error');
    }
  }

  function reloadWithoutQueryUiLang() {
    try {
      const u = new URL(window.location.href);
      if (u.searchParams.has('uiLang')) {
        u.searchParams.delete('uiLang');
        window.location.assign(u.pathname + u.search + u.hash);
        return;
      }
    } catch (_) {}
    window.location.reload();
  }

  async function persistUiLanguageAndReload(nextLang) {
    const cleanLang = String(nextLang || '').trim();
    if (!cleanLang) return;
    const bridge = getDesktopBridge();
    try {
      if (bridge && typeof bridge.saveSettings === 'function') {
        const res = await bridge.saveSettings({ ui: { language: cleanLang } });
        if (!res || res.ok === false) {
          return false;
        }
      } else {
        const res = await fetch('/api/settings', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ ui: { language: cleanLang } })
        });
        if (!res.ok) return false;
      }
      safeStorageSet(STORAGE_KEYS.lang, cleanLang);
      document.documentElement.lang = cleanLang;
      document.documentElement.setAttribute('data-ui-lang', cleanLang);
      reloadWithoutQueryUiLang();
      return true;
    } catch (_) {
      return false;
    }
  }

  function bindUiLanguageSwitcher(root) {
    const selectEl = (root || document).querySelector('#ui-lang-select');
    if (!selectEl || selectEl.dataset.uiLangBound) return;
    selectEl.dataset.uiLangBound = '1';
    selectEl.addEventListener('change', async () => {
      const nextLang = selectEl.value;
      const prevLang = getActiveUiLang();
      if (!nextLang || nextLang === prevLang) return;
      selectEl.disabled = true;
      const ok = await persistUiLanguageAndReload(nextLang);
      if (!ok) {
        selectEl.value = prevLang;
        selectEl.disabled = false;
      }
    });
  }

  function bindSettingsForm() {
    const form = document.getElementById('settings-form');
    if (!form || form.dataset.settingsBound) return;
    form.dataset.settingsBound = '1';

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const bridge = getDesktopBridge();
      if (!bridge) return;

      const prevUiLang = getActiveUiLang();
      const saveBtn = document.getElementById('settings-save-btn');
      if (saveBtn) saveBtn.disabled = true;
      setInlineFeedback('settings-feedback', t('settings_saving'), 'info');

      const langVal = document.getElementById('setting-ui-language')?.value || prevUiLang || 'en';
      const focusVal = document.getElementById('setting-ui-defaultFocus')?.value || 'web';
      const scopeVal = document.getElementById('setting-ui-defaultScope')?.value || 'global';
      const extBrowserVal = document.getElementById('setting-ui-externalBrowserMode')?.value || 'app_window';
      const trayVal = Boolean(document.getElementById('setting-ui-minimizeToTray')?.checked);
      const idleVal = Number.parseInt(document.getElementById('setting-llm-idleUnloadSecs')?.value || '300', 10);
      const lpVal = Boolean(document.getElementById('setting-extraction-lightpandaEnabled')?.checked);
      const qdVal = Boolean(document.getElementById('setting-memory-qdrantEnabled')?.checked);

      const patch = {
        ui: {
          language: langVal,
          defaultFocus: focusVal,
          defaultScope: scopeVal,
          externalBrowserMode: extBrowserVal,
          minimizeToTray: trayVal
        },
        llm: {
          idleUnloadSecs: Number.isFinite(idleVal) ? idleVal : 300
        },
        extraction: {
          lightpandaEnabled: lpVal
        },
        memory: {
          qdrantEnabled: qdVal
        }
      };

      if (bridge.isDesktop()) {
        const backendVal = document.getElementById('setting-llm-backend')?.value || 'auto';
        const gpuLayersRaw = String(document.getElementById('setting-llm-gpuLayers')?.value || 'auto').trim();
        const modelsDirRaw = String(document.getElementById('setting-storage-modelsDir')?.value || '').trim();
        patch.llm.backend = backendVal;
        patch.llm.gpuLayers = /^\d+$/.test(gpuLayersRaw) ? Number.parseInt(gpuLayersRaw, 10) : 'auto';
        if (modelsDirRaw) {
          patch.storage = { modelsDir: modelsDirRaw };
        }
      }

      try {
        const res = await bridge.saveSettings(patch);
        if (!res || !res.ok) {
          setInlineFeedback('settings-feedback', (res && res.error) || t('settings_save_error'), 'error');
          return;
        }

        // Aplica imediatamente nos seletores do composer
        safeStorageSet(STORAGE_KEYS.lang, langVal);
        safeStorageSet(STORAGE_KEYS.focus, focusVal);
        safeStorageSet(STORAGE_KEYS.scope, scopeVal);
        syncPersistentControls(document);

        setInlineFeedback('settings-feedback', t('settings_saved'), 'ok');
        if (langVal !== prevUiLang) {
          document.documentElement.lang = langVal;
          document.documentElement.setAttribute('data-ui-lang', langVal);
          window.setTimeout(() => reloadWithoutQueryUiLang(), 250);
        }
      } catch (err) {
        setInlineFeedback('settings-feedback', String((err && err.message) || t('settings_save_error')), 'error');
      } finally {
        if (saveBtn) saveBtn.disabled = false;
      }
    });
  }

  function initDesktopUxBridge() {
    const bridge = getDesktopBridge();
    bindReaderAskForm();
    bindSettingsForm();
    bindUiLanguageSwitcher(document);

    const reuseCheck = document.getElementById('onboarding-ollama-reuse');
    if (reuseCheck && !reuseCheck.dataset.reuseBound) {
      reuseCheck.dataset.reuseBound = '1';
      reuseCheck.addEventListener('change', updateOnboardingInstallCta);
    }

    if (!bridge) return;
    bridge.onDownloadProgress(handleDownloadProgressEvent);
    bridge.onRuntimeState(handleRuntimeStateEvent);

    // First-Run Onboarding automático apenas em Desktop Mode quando onboardingCompleted === false
    const shell = document.getElementById('app-shell');
    const onboardingDone = shell && shell.getAttribute('data-onboarding-completed') === 'true';
    const dismissed = safeStorageGet('deepevil_onboarding_dismissed') === '1';
    if (bridge.isDesktop() && !onboardingDone && !dismissed) {
      window.setTimeout(() => {
        openOnboardingModal(null);
      }, 150);
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    applyDesktopSidebarState();
    bindSidebarSearch();
    applySidebarFilter();
    bindTextareaAutoGrow(document);
    syncPersistentControls(document);
    bindUiLanguageSwitcher(document);
    refreshOllamaModelsDropdown();
    ensureLiveStreamsConnected(document);
    initDesktopUxBridge();
  });

  document.body.addEventListener('htmx:afterSwap', (event) => {
    hideActiveCitationPopover();
    closeModelCombobox(false);
    applyDesktopSidebarState();
    bindSidebarSearch();
    applySidebarFilter();
    bindTextareaAutoGrow(event.target);
    syncPersistentControls(document);
    bindUiLanguageSwitcher(document);
    ensureLiveStreamsConnected(document);
  });

  document.body.addEventListener('htmx:oobAfterSwap', () => {
    pruneOrphanStreams();
    applySidebarFilter();
    bindTextareaAutoGrow(document);
    syncPersistentControls(document);
  });
})();
