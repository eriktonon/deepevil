'use strict';

(function (globalScope) {
  const FALLBACK_DEFAULT_MODEL = 'eriktonon/deepseek-v4.1-flash-1017:9b';

  function sanitizeHttpUrl(rawUrl) {
    const str = String(rawUrl || '').trim();
    if (!str || /[\u0000-\u001f\u007f]/.test(str)) return null;
    try {
      const parsed = new URL(str);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return null;
      }
      return parsed.toString();
    } catch (_) {
      return null;
    }
  }

  function createDesktopBridge(envDeps) {
    const deps = envDeps || {};
    const win = deps.window !== undefined ? deps.window : (typeof window !== 'undefined' ? window : null);
    const nav = deps.navigator !== undefined ? deps.navigator : (typeof navigator !== 'undefined' ? navigator : null);
    const fetchFn = deps.fetch || (typeof fetch === 'function' ? fetch.bind(globalScope) : null);

    function tBridge(key, fallback) {
      if (win && win.DeepEvilI18n && typeof win.DeepEvilI18n.tClient === 'function') {
        const res = win.DeepEvilI18n.tClient(key);
        if (res && res !== key) return res;
      }
      return fallback;
    }

    function getTauriInternals() {
      if (!win || !win.__TAURI_INTERNALS__) return null;
      if (typeof win.__TAURI_INTERNALS__.invoke !== 'function') return null;
      return win.__TAURI_INTERNALS__;
    }

    function isDesktop() {
      return Boolean(getTauriInternals());
    }

    async function invokeTauri(command, args) {
      const internals = getTauriInternals();
      if (!internals) {
        const err = new Error('Ambiente Desktop Tauri indisponível.');
        err.code = 'ERR_DESKTOP_ONLY';
        throw err;
      }
      return internals.invoke(command, args || {});
    }

    async function fetchJson(url, options) {
      if (!fetchFn) {
        throw new Error('Fetch API indisponível neste ambiente.');
      }
      const res = await fetchFn(url, {
        headers: {
          Accept: 'application/json',
          ...(options && options.headers ? options.headers : {})
        },
        ...(options || {})
      });
      let body = null;
      try {
        body = await res.json();
      } catch (_) {
        body = null;
      }
      return { ok: res.ok, status: res.status, body };
    }

    function normalizeCatalogPayload(raw, desktopFlag) {
      if (Array.isArray(raw)) {
        const active = raw.find((item) => item && (item.active || item.status === 'Active'));
        return {
          provider: 'llama-server',
          defaultModel: active ? active.id : FALLBACK_DEFAULT_MODEL,
          models: raw.map((item) => ({
            name: item.id || item.name,
            tier: item.tier || '',
            sizeGb: item.sizeBytes ? (Number(item.sizeBytes) / (1024 ** 3)).toFixed(2) : '',
            provider: 'llama-server',
            installed: Boolean(item.installed || item.status === 'Installed' || item.status === 'Active'),
            active: Boolean(item.active || item.status === 'Active'),
            zeroCopyOllama: Boolean(item.zeroCopyOllama || item.status === 'OllamaReusable')
          })),
          catalog: raw,
          isDesktop: Boolean(desktopFlag)
        };
      }
      const obj = raw && typeof raw === 'object' ? raw : {};
      return {
        provider: String(obj.provider || (desktopFlag ? 'llama-server' : 'ollama')),
        defaultModel: String(obj.defaultModel || FALLBACK_DEFAULT_MODEL),
        models: Array.isArray(obj.models) ? obj.models : [],
        catalog: Array.isArray(obj.catalog) ? obj.catalog : [],
        isDesktop: Boolean(desktopFlag)
      };
    }

    function subscribeTauriEvent(tauriEventName, domEventName, callback) {
      if (typeof callback !== 'function') {
        return () => {};
      }

      let disposed = false;
      let tauriUnlisten = null;

      const safeInvokeCb = (payload) => {
        if (disposed) return;
        try {
          callback(payload);
        } catch (_) {
          // Isola falhas de listener da UI
        }
      };

      const domHandler = (event) => {
        const detail = event && event.detail !== undefined ? event.detail : null;
        if (detail !== null) {
          safeInvokeCb(detail);
        }
      };

      if (win && typeof win.addEventListener === 'function') {
        win.addEventListener(domEventName, domHandler);
      }

      if (isDesktop()) {
        if (win.__TAURI__ && win.__TAURI__.event && typeof win.__TAURI__.event.listen === 'function') {
          Promise.resolve(
            win.__TAURI__.event.listen(tauriEventName, (evt) => {
              safeInvokeCb(evt && evt.payload !== undefined ? evt.payload : evt);
            })
          )
            .then((unlistenFn) => {
              if (disposed && typeof unlistenFn === 'function') {
                unlistenFn();
              } else {
                tauriUnlisten = unlistenFn;
              }
            })
            .catch(() => {});
        } else {
          const internals = getTauriInternals();
          if (internals && typeof internals.transformCallback === 'function') {
            try {
              const handlerId = internals.transformCallback((evt) => {
                safeInvokeCb(evt && evt.payload !== undefined ? evt.payload : evt);
              });
              Promise.resolve(
                internals.invoke('plugin:event|listen', {
                  event: tauriEventName,
                  target: { kind: 'Any' },
                  handler: handlerId
                })
              )
                .then((eventId) => {
                  if (disposed) {
                    internals.invoke('plugin:event|unlisten', { event: tauriEventName, eventId }).catch(() => {});
                    return;
                  }
                  tauriUnlisten = () => {
                    internals.invoke('plugin:event|unlisten', { event: tauriEventName, eventId }).catch(() => {});
                  };
                })
                .catch(() => {});
            } catch (_) {
              // Ambiente sem plugin:event registrado — mantém listener DOM
            }
          }
        }
      }

      return () => {
        disposed = true;
        if (win && typeof win.removeEventListener === 'function') {
          win.removeEventListener(domEventName, domHandler);
        }
        if (typeof tauriUnlisten === 'function') {
          try {
            tauriUnlisten();
          } catch (_) {}
          tauriUnlisten = null;
        }
      };
    }

    return {
      isDesktop,

      async probeHardware() {
        if (isDesktop()) {
          return invokeTauri('probe_hardware', {});
        }
        const cores = nav && Number.isFinite(Number(nav.hardwareConcurrency))
          ? Number(nav.hardwareConcurrency)
          : 0;
        const devMemGb = nav && Number.isFinite(Number(nav.deviceMemory))
          ? Number(nav.deviceMemory)
          : 0;
        return {
          desktop: false,
          supported: false,
          cpuModel: tBridge('rt_web_mode', 'Web Mode (local server)'),
          physicalCores: cores,
          totalRamMiB: devMemGb > 0 ? Math.round(devMemGb * 1024) : 0,
          availableRamMiB: 0,
          gpus: [],
          recommendedBackend: 'web',
          recommendedTierId: 'standard_search',
          recommendedModelId: FALLBACK_DEFAULT_MODEL
        };
      },

      async getModelCatalog() {
        if (isDesktop()) {
          try {
            const raw = await invokeTauri('get_model_catalog', {});
            return normalizeCatalogPayload(raw, true);
          } catch (_) {
            // Fallback seguro para Core Worker HTTP
          }
        }
        try {
          const res = await fetchJson('/api/models', { method: 'GET' });
          if (res.ok && res.body) {
            return normalizeCatalogPayload(res.body, isDesktop());
          }
        } catch (_) {
          // Offline / indisponível
        }
        return normalizeCatalogPayload({ models: [], catalog: [] }, isDesktop());
      },

      async installModel(modelId, allowOllamaReuse = true) {
        const cleanId = String(modelId || '').trim();
        if (!cleanId) {
          return { ok: false, code: 'ERR_INVALID_MODEL', error: 'ID de modelo obrigatório.' };
        }
        if (!isDesktop()) {
          return {
            ok: false,
            unsupportedInWeb: true,
            code: 'ERR_DESKTOP_ONLY',
            error: tBridge('mm_desktop_only_dl', 'Managed GGUF download requires DeepEvil Desktop')
          };
        }
        return invokeTauri('install_model', {
          modelId: cleanId,
          allowOllamaReuse: Boolean(allowOllamaReuse)
        });
      },

      async cancelModelDownload(modelId, keepPartial = true) {
        const cleanId = String(modelId || '').trim();
        if (!isDesktop()) {
          return {
            ok: false,
            unsupportedInWeb: true,
            code: 'ERR_DESKTOP_ONLY',
            error: 'Cancelamento de download requer DeepEvil Desktop.'
          };
        }
        return invokeTauri('cancel_model_download', {
          modelId: cleanId,
          keepPartial: Boolean(keepPartial)
        });
      },

      async deleteModel(modelId) {
        const cleanId = String(modelId || '').trim();
        if (!cleanId) {
          return { ok: false, code: 'ERR_INVALID_MODEL', error: 'ID de modelo obrigatório.' };
        }
        if (!isDesktop()) {
          return {
            ok: false,
            unsupportedInWeb: true,
            code: 'ERR_DESKTOP_ONLY',
            error: 'Remoção local de arquivos GGUF requer DeepEvil Desktop.'
          };
        }
        return invokeTauri('delete_model', { modelId: cleanId });
      },

      async activateModel(modelId, opts) {
        const cleanId = String(modelId || '').trim();
        if (!cleanId) {
          return { ok: false, code: 'ERR_INVALID_MODEL', error: 'ID de modelo obrigatório.' };
        }
        if (isDesktop()) {
          const payload = { modelId: cleanId };
          if (opts && opts.gpuLayers !== undefined && opts.gpuLayers !== null) {
            payload.gpuLayers = opts.gpuLayers;
          }
          if (opts && opts.ctxSize !== undefined && opts.ctxSize !== null) {
            payload.ctxSize = opts.ctxSize;
          }
          return invokeTauri('activate_model', payload);
        }
        return {
          ok: true,
          mode: 'web',
          modelId: cleanId
        };
      },

      async getRuntimeStatus() {
        if (isDesktop()) {
          try {
            return await invokeTauri('get_runtime_status', {});
          } catch (_) {
            // Fallback para /health
          }
        }
        try {
          const res = await fetchJson('/health', { method: 'GET' });
          const data = res.body || {};
          return {
            desktop: isDesktop(),
            coreOnline: res.ok && data.sqlite ? Boolean(data.sqlite.online) : res.ok,
            llamaState: data.llm && data.llm.online ? 'ready' : 'idle',
            activeModelId: (data.llm && data.llm.model) || data.model || '',
            activeProvider: (data.llm && data.llm.provider) || data.provider || 'ollama',
            activeBackend: data.llm && data.llm.provider === 'llama-server' ? 'llama-server' : 'ollama',
            gpuLayers: null,
            vramEstMiB: null,
            lightpandaAvailable: Boolean(data.lightpanda && data.lightpanda.available),
            idleCountdownSecs: null,
            qdrant: data.qdrant || { enabled: false, mode: 'standalone-fts5' },
            sqlite: data.sqlite || { online: false }
          };
        } catch (_) {
          return {
            desktop: isDesktop(),
            coreOnline: false,
            llamaState: 'offline',
            activeModelId: '',
            activeProvider: 'ollama',
            activeBackend: 'web',
            lightpandaAvailable: false
          };
        }
      },

      async unloadLlmNow() {
        if (!isDesktop()) {
          return {
            ok: false,
            unsupportedInWeb: true,
            code: 'ERR_DESKTOP_ONLY',
            error: tBridge('mm_unload_unavailable', 'VRAM unload is unavailable in this mode.')
          };
        }
        return invokeTauri('unload_llm_now', {});
      },

      async openAuxiliaryReaderWindow(url, title) {
        const safeUrl = sanitizeHttpUrl(url);
        if (!safeUrl) {
          return {
            ok: false,
            code: 'ERR_INVALID_URL',
            error: tBridge('reader_invalid_url', 'Only public http:// or https:// URLs can be opened.')
          };
        }
        if (isDesktop()) {
          return invokeTauri('open_auxiliary_reader_window', {
            url: safeUrl,
            title: String(title || '').slice(0, 160)
          });
        }
        if (win && typeof win.open === 'function') {
          win.open(safeUrl, '_blank', 'noopener,noreferrer');
          return { ok: true, mode: 'web-tab', url: safeUrl };
        }
        return {
          ok: false,
          code: 'ERR_WINDOW_OPEN_UNAVAILABLE',
          error: tBridge('reader_window_unavailable', 'Browser window unavailable.')
        };
      },

      async readSettings() {
        if (isDesktop()) {
          try {
            const raw = await invokeTauri('read_settings', {});
            if (raw && typeof raw === 'object') {
              return { ok: true, settings: raw.settings || raw, desktopMode: true };
            }
          } catch (_) {
            // Fallback seguro para HTTP /api/settings
          }
        }
        const res = await fetchJson('/api/settings', { method: 'GET' });
        if (res.ok && res.body) {
          return {
            ok: true,
            settings: res.body.settings || res.body,
            secrets: res.body.secrets || {},
            runtime: res.body.runtime || {},
            desktopMode: Boolean(res.body.desktopMode || isDesktop())
          };
        }
        return {
          ok: false,
          status: res.status,
          error: (res.body && res.body.error) || tBridge('settings_load_error', 'Unable to load current settings.')
        };
      },

      async saveSettings(patch) {
        const safePatch = patch && typeof patch === 'object' ? patch : {};
        if (isDesktop()) {
          try {
            const res = await invokeTauri('save_settings', { patch: safePatch });
            return { ok: true, settings: (res && res.settings) || res, desktopMode: true };
          } catch (err) {
            const msg = String((err && err.message) || err || '');
            if (/missing field|invalid args|unknown field/i.test(msg)) {
              const retry = await invokeTauri('save_settings', safePatch);
              return { ok: true, settings: (retry && retry.settings) || retry, desktopMode: true };
            }
            return { ok: false, code: err && err.code, error: msg || 'Falha ao salvar configurações no Desktop.' };
          }
        }

        const res = await fetchJson('/api/settings', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(safePatch)
        });
        if (res.ok && res.body) {
          return {
            ok: true,
            status: res.status,
            settings: res.body.settings || res.body,
            desktopMode: false
          };
        }
        return {
          ok: false,
          status: res.status,
          code: res.body && res.body.code,
          error: (res.body && res.body.error) || tBridge('settings_save_error', 'Unable to save settings.')
        };
      },

      onDownloadProgress(cb) {
        return subscribeTauriEvent('deepevil://download-progress', 'deepevil:download-progress', cb);
      },

      onRuntimeState(cb) {
        return subscribeTauriEvent('deepevil://runtime-state', 'deepevil:runtime-state', cb);
      }
    };
  }

  if (typeof window !== 'undefined') {
    window.DeepEvilDesktop = createDesktopBridge();
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { createDesktopBridge, sanitizeHttpUrl };
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
