/**
 * Silverfox Runtime Compatibility Shim
 * Defines the canonical compatibility shim injected into translated Firefox WebExtensions
 * to stub Chrome-exclusive APIs (gcm, instanceID, declarativeContent, system.*, importScripts).
 */

(function (global) {
  'use strict';

  const SHIM_SOURCE = `/**
 * Silverfox Runtime Compatibility Shim
 */
(function (g) {
  'use strict';
  if (typeof g.chrome === 'undefined') {
    try {
      g.chrome = typeof g.browser !== 'undefined' ? g.browser : {};
    } catch (_) {}
  }
  const c = g.chrome || {};
  function def(ns, props) {
    try {
      if (!c[ns]) c[ns] = {};
      for (const [k, v] of Object.entries(props)) {
        if (typeof c[ns][k] === 'undefined') c[ns][k] = v;
      }
    } catch (_) {}
  }
  const noop = () => {};
  const noopEvent = { addListener: noop, removeListener: noop, hasListener: () => false };

  function makeUnsupported(msg) {
    return function (...args) {
      const cb = typeof args[args.length - 1] === 'function' ? args[args.length - 1] : null;
      if (cb) {
        setTimeout(() => {
          try {
            if (c.runtime) c.runtime.lastError = { message: msg };
            cb(undefined);
          } finally {
            if (c.runtime) delete c.runtime.lastError;
          }
        }, 0);
        return undefined;
      }
      return Promise.reject(new Error(msg));
    };
  }

  def('tabGroups', {
    TAB_GROUP_ID_NONE: -1,
    Color: {
      GREY: 'grey', BLUE: 'blue', RED: 'red', YELLOW: 'yellow',
      GREEN: 'green', PINK: 'pink', PURPLE: 'purple', CYAN: 'cyan', ORANGE: 'orange'
    },
    query: (q, cb) => { if (typeof cb === 'function') { setTimeout(() => cb([]), 0); return undefined; } return Promise.resolve([]); },
    get: makeUnsupported('Tab group not found'),
    update: (id, props, cb) => { if (typeof cb === 'function') { setTimeout(() => cb(undefined), 0); return undefined; } return Promise.resolve(undefined); },
    move: (id, props, cb) => { if (typeof cb === 'function') { setTimeout(() => cb(undefined), 0); return undefined; } return Promise.resolve(undefined); },
    onCreated: noopEvent, onUpdated: noopEvent, onMoved: noopEvent, onRemoved: noopEvent
  });

  def('debugger', {
    attach: makeUnsupported('chrome.debugger is not supported in Firefox'),
    detach: makeUnsupported('chrome.debugger is not supported in Firefox'),
    sendCommand: makeUnsupported('chrome.debugger is not supported in Firefox'),
    getTargets: (cb) => { if (typeof cb === 'function') { setTimeout(() => cb([]), 0); return undefined; } return Promise.resolve([]); },
    onEvent: noopEvent,
    onDetach: noopEvent
  });

  def('tabCapture', {
    capture: (opts, cb) => { if (typeof cb === 'function') setTimeout(() => cb(null), 0); return null; },
    getCapturedTabs: (cb) => { if (typeof cb === 'function') { setTimeout(() => cb([]), 0); return undefined; } return Promise.resolve([]); },
    getMediaStreamId: makeUnsupported('chrome.tabCapture is not supported in Firefox'),
    onStatusChanged: noopEvent
  });

  def('desktopCapture', {
    chooseDesktopMedia: (sources, tab, cb) => {
      const fn = typeof tab === 'function' ? tab : cb;
      const wantsAudio = Array.isArray(sources) && sources.includes('audio');
      if (typeof fn === 'function') {
        setTimeout(() => fn('silverfox-display-media', { canRequestAudioTrack: wantsAudio }), 0);
      }
      return 1;
    },
    cancelChooseDesktopMedia: noop
  });

  // ServiceWorkerGlobalScope lifecycle & globals bridge for Firefox MV3 background event pages
  try {
    if (typeof g.ServiceWorkerGlobalScope === 'undefined') {
      if (typeof g.skipWaiting !== 'function') {
        g.skipWaiting = () => Promise.resolve();
      }
      if (!g.clients) {
        g.clients = {
          claim: () => Promise.resolve(),
          get: () => Promise.resolve(undefined),
          matchAll: (opts) => {
            if (typeof g.browser !== 'undefined' && g.browser.tabs && typeof g.browser.tabs.query === 'function') {
              return g.browser.tabs.query({}).then((tabs) => (tabs || []).map((t) => ({
                id: String(t.id),
                url: t.url || '',
                type: (opts && opts.type) || 'window',
                frameType: 'top-level',
                focused: !!t.active,
                visibilityState: t.hidden ? 'hidden' : 'visible',
                postMessage: noop
              }))).catch(() => []);
            }
            return Promise.resolve([]);
          },
          openWindow: (url) => {
            if (typeof g.browser !== 'undefined' && g.browser.tabs && typeof g.browser.tabs.create === 'function') {
              return g.browser.tabs.create({ url: String(url || '') });
            }
            return Promise.resolve(null);
          }
        };
      }
      if (!g.registration) {
        g.registration = {
          scope: (typeof g.browser !== 'undefined' && g.browser.runtime && g.browser.runtime.getURL)
            ? g.browser.runtime.getURL('')
            : '/',
          active: { state: 'activated', postMessage: noop },
          installing: null,
          waiting: null,
          update: () => Promise.resolve(),
          unregister: () => Promise.resolve(false),
          showNotification: (title, opts) => {
            const o = (opts && typeof opts === 'object') ? opts : {};
            if (c.notifications && typeof c.notifications.create === 'function') {
              return Promise.resolve(c.notifications.create({
                type: 'basic',
                title: String(title || ''),
                message: String(o.body || o.message || ''),
                iconUrl: o.icon || o.iconUrl || ''
              }));
            }
            return Promise.resolve();
          },
          getNotifications: () => Promise.resolve([])
        };
      }

      const isExtPage = typeof location === 'undefined' || location.protocol === 'moz-extension:';
      if (isExtPage && typeof g.addEventListener === 'function' && !g.addEventListener.__sfSwWrapped) {
        const origAddEv = g.addEventListener.bind(g);
        const swInstallListeners = [];
        const swActivateListeners = [];
        const wrappedAddEv = function (type, listener, options) {
          if ((type === 'install' || type === 'activate') && typeof listener === 'function') {
            const bucket = type === 'install' ? swInstallListeners : swActivateListeners;
            bucket.push(listener);
            if (!g.__sfSwLifecycleScheduled) {
              g.__sfSwLifecycleScheduled = true;
              setTimeout(() => {
                const mkEv = (evType) => ({
                  type: evType,
                  waitUntil: (p) => { Promise.resolve(p).catch(() => {}); }
                });
                for (const fn of swInstallListeners) { try { fn(mkEv('install')); } catch (_) {} }
                for (const fn of swActivateListeners) { try { fn(mkEv('activate')); } catch (_) {} }
              }, 0);
            }
            return undefined;
          }
          return origAddEv(type, listener, options);
        };
        wrappedAddEv.__sfSwWrapped = true;
        g.addEventListener = wrappedAddEv;
      }
    }
  } catch (_) {}

  def('gcm', {
    register: (s, cb) => cb && setTimeout(() => cb(''), 0),
    unregister: (cb) => cb && setTimeout(cb, 0),
    send: (m, cb) => cb && setTimeout(() => cb(''), 0),
    onMessage: noopEvent, onMessagesDeleted: noopEvent, onSendError: noopEvent
  });

  def('instanceID', {
    getID: (cb) => cb && setTimeout(() => cb('silverfox-id'), 0),
    getToken: (o, cb) => cb && setTimeout(() => cb('silverfox-tok'), 0),
    deleteToken: (o, cb) => cb && setTimeout(cb, 0),
    deleteID: (cb) => cb && setTimeout(cb, 0)
  });

  def('power', {
    requestKeepAwake: noop,
    releaseKeepAwake: noop,
    reportActivity: (cb) => cb && setTimeout(cb, 0)
  });

  def('pageCapture', {
    saveAsMHTML: (d, cb) => {
      if (typeof cb === 'function') { setTimeout(() => cb(null), 0); return undefined; }
      return Promise.resolve(null);
    }
  });

  def('readingList', {
    query: (info, cb) => { if (typeof cb === 'function') { setTimeout(() => cb([]), 0); return undefined; } return Promise.resolve([]); },
    addEntry: (entry, cb) => { if (typeof cb === 'function') { setTimeout(cb, 0); return undefined; } return Promise.resolve(); },
    removeEntry: (info, cb) => { if (typeof cb === 'function') { setTimeout(cb, 0); return undefined; } return Promise.resolve(); },
    updateEntry: (info, cb) => { if (typeof cb === 'function') { setTimeout(cb, 0); return undefined; } return Promise.resolve(); },
    onEntryAdded: noopEvent, onEntryRemoved: noopEvent, onEntryUpdated: noopEvent
  });

  // Chrome contentSettings stub
  try {
    if (!c.contentSettings) {
      const makeSetting = (defVal = 'allow') => ({
        get: (d, cb) => { const r = { setting: defVal }; if (typeof cb === 'function') { setTimeout(() => cb(r), 0); return undefined; } return Promise.resolve(r); },
        set: (d, cb) => { if (typeof cb === 'function') { setTimeout(cb, 0); return undefined; } return Promise.resolve(); },
        clear: (d, cb) => { if (typeof cb === 'function') { setTimeout(cb, 0); return undefined; } return Promise.resolve(); },
        getResourceIdentifiers: (cb) => { if (typeof cb === 'function') { setTimeout(() => cb([]), 0); return undefined; } return Promise.resolve([]); },
        onChange: noopEvent
      });
      c.contentSettings = {
        cookies: makeSetting(), images: makeSetting(), javascript: makeSetting(),
        location: makeSetting('ask'), plugins: makeSetting('block'), popups: makeSetting('block'),
        notifications: makeSetting('ask'), fullscreen: makeSetting(), mouselock: makeSetting(),
        microphone: makeSetting('ask'), camera: makeSetting('ask'),
        unsandboxedPlugins: makeSetting('block'), automaticDownloads: makeSetting('ask')
      };
    }
  } catch (_) {}

  // Chrome Offscreen Documents Bridge -> Hidden <iframe> inside Firefox MV3 background DOM
  def('offscreen', {
    Reason: {
      TESTING: 'TESTING', AUDIO_PLAYBACK: 'AUDIO_PLAYBACK', IFRAME_SCRIPTING: 'IFRAME_SCRIPTING',
      DOM_SCRAPING: 'DOM_SCRAPING', BLOBS: 'BLOBS', DOM_PARSER: 'DOM_PARSER',
      USER_MEDIA: 'USER_MEDIA', DISPLAY_MEDIA: 'DISPLAY_MEDIA', WEB_RTC: 'WEB_RTC',
      CLIPBOARD: 'CLIPBOARD', LOCAL_STORAGE: 'LOCAL_STORAGE', WORKERS: 'WORKERS',
      BATTERY_STATUS: 'BATTERY_STATUS', MATCH_MEDIA: 'MATCH_MEDIA', GEOLOCATION: 'GEOLOCATION'
    },
    createDocument: (params, cb) => {
      const p = new Promise((resolve) => {
        if (typeof document === 'undefined') { resolve(); return; }
        let frame = document.getElementById('__silverfox_offscreen__');
        if (!frame) {
          frame = document.createElement('iframe');
          frame.id = '__silverfox_offscreen__';
          frame.style.display = 'none';
          (document.body || document.documentElement).appendChild(frame);
        }
        let settled = false;
        const done = () => { if (!settled) { settled = true; resolve(); } };
        const timer = setTimeout(done, 3000);
        frame.addEventListener('load', () => { clearTimeout(timer); done(); }, { once: true });
        const rawUrl = String((params && params.url) || '').replace(/(?:^[.]?[/])+/, '');
        frame.src = (typeof g.browser !== 'undefined' && g.browser.runtime && g.browser.runtime.getURL && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawUrl))
          ? g.browser.runtime.getURL(rawUrl)
          : rawUrl;
      });
      if (typeof cb === 'function') { p.then(() => cb(), () => cb()); return undefined; }
      return p;
    },
    closeDocument: (cb) => {
      if (typeof document !== 'undefined') {
        const frame = document.getElementById('__silverfox_offscreen__');
        if (frame) frame.remove();
      }
      if (typeof cb === 'function') { setTimeout(cb, 0); return undefined; }
      return Promise.resolve();
    },
    hasDocument: (cb) => {
      const exists = typeof document !== 'undefined' && !!document.getElementById('__silverfox_offscreen__');
      if (typeof cb === 'function') { setTimeout(() => cb(exists), 0); return undefined; }
      return Promise.resolve(exists);
    }
  });

  // Chrome Side Panel Bridge -> Firefox native browser.sidebarAction
  def('sidePanel', {
    setOptions: (opts, cb) => {
      const p = Promise.resolve().then(() => {
        if (typeof g.browser !== 'undefined' && g.browser.sidebarAction && g.browser.sidebarAction.setPanel && opts && opts.path) {
          const clean = String(opts.path).replace(/(?:^[.]?[/])+/, '');
          const panel = g.browser.runtime && g.browser.runtime.getURL ? g.browser.runtime.getURL(clean) : clean;
          const details = { panel };
          if (typeof opts.tabId === 'number') details.tabId = opts.tabId;
          return g.browser.sidebarAction.setPanel(details);
        }
      }).catch(() => {});
      if (typeof cb === 'function') { p.then(() => cb()); return undefined; }
      return p;
    },
    getOptions: (opts, cb) => {
      const res = { enabled: true, path: '' };
      if (typeof cb === 'function') { setTimeout(() => cb(res), 0); return undefined; }
      return Promise.resolve(res);
    },
    setPanelBehavior: (behavior, cb) => {
      try {
        if (behavior && behavior.openPanelOnActionClick && typeof g.browser !== 'undefined' && g.browser.action && g.browser.action.onClicked && g.browser.sidebarAction && g.browser.sidebarAction.open) {
          if (!g.__silverfoxSidePanelActionBound__) {
            g.__silverfoxSidePanelActionBound__ = true;
            g.browser.action.onClicked.addListener(() => {
              try { g.browser.sidebarAction.open(); } catch (_) {}
            });
          }
        }
      } catch (_) {}
      if (typeof cb === 'function') { setTimeout(cb, 0); return undefined; }
      return Promise.resolve();
    },
    getPanelBehavior: (cb) => {
      const res = { openPanelOnActionClick: !!g.__silverfoxSidePanelActionBound__ };
      if (typeof cb === 'function') { setTimeout(() => cb(res), 0); return undefined; }
      return Promise.resolve(res);
    },
    open: (opts, cb) => {
      const p = Promise.resolve().then(() => {
        if (typeof g.browser !== 'undefined' && g.browser.sidebarAction && g.browser.sidebarAction.open) {
          return g.browser.sidebarAction.open();
        }
      }).catch(() => {});
      if (typeof cb === 'function') { p.then(() => cb()); return undefined; }
      return p;
    }
  });

  // Chrome TTS Bridge -> Standard Web Speech API (speechSynthesis)
  def('tts', {
    speak: (utterance, opts, cb) => {
      const fn = typeof opts === 'function' ? opts : cb;
      try {
        if (typeof speechSynthesis !== 'undefined' && typeof SpeechSynthesisUtterance !== 'undefined') {
          const u = new SpeechSynthesisUtterance(utterance || '');
          if (opts && typeof opts === 'object') {
            if (opts.lang) u.lang = opts.lang;
            if (typeof opts.rate === 'number') u.rate = opts.rate;
            if (typeof opts.pitch === 'number') u.pitch = opts.pitch;
            if (typeof opts.volume === 'number') u.volume = opts.volume;
          }
          speechSynthesis.speak(u);
        }
      } catch (_) {}
      if (typeof fn === 'function') { setTimeout(fn, 0); return undefined; }
      return Promise.resolve();
    },
    stop: () => { try { if (typeof speechSynthesis !== 'undefined') speechSynthesis.cancel(); } catch (_) {} },
    pause: () => { try { if (typeof speechSynthesis !== 'undefined') speechSynthesis.pause(); } catch (_) {} },
    resume: () => { try { if (typeof speechSynthesis !== 'undefined') speechSynthesis.resume(); } catch (_) {} },
    isSpeaking: (cb) => {
      const v = !!(typeof speechSynthesis !== 'undefined' && speechSynthesis.speaking);
      if (typeof cb === 'function') { setTimeout(() => cb(v), 0); return undefined; }
      return Promise.resolve(v);
    },
    getVoices: (cb) => {
      const voices = (typeof speechSynthesis !== 'undefined' && speechSynthesis.getVoices ? speechSynthesis.getVoices() : [])
        .map(v => ({ voiceName: v.name, lang: v.lang, remote: !v.localService }));
      if (typeof cb === 'function') { setTimeout(() => cb(voices), 0); return undefined; }
      return Promise.resolve(voices);
    },
    onVoicesChanged: noopEvent
  });

  // chrome.runtime.getContexts & chrome.storage.session fallbacks
  try {
    if (c.runtime && typeof c.runtime.getContexts !== 'function') {
      c.runtime.getContexts = function (filter, cb) {
        const contexts = [];
        const frame = typeof document !== 'undefined' ? document.getElementById('__silverfox_offscreen__') : null;
        const types = (filter && Array.isArray(filter.contextTypes)) ? filter.contextTypes : null;
        if (frame && (!types || types.includes('OFFSCREEN_DOCUMENT'))) {
          contexts.push({
            contextType: 'OFFSCREEN_DOCUMENT',
            contextId: 'silverfox-offscreen-0',
            documentUrl: frame.src || '',
            documentOrigin: typeof location !== 'undefined' ? location.origin : '',
            incognito: false,
            tabId: -1,
            windowId: -1,
            frameId: -1
          });
        }
        if (typeof cb === 'function') { setTimeout(() => cb(contexts), 0); return undefined; }
        return Promise.resolve(contexts);
      };
    }
    if (c.storage && !c.storage.session) {
      const mem = new Map();
      c.storage.session = {
        get: (keys, cb) => {
          const out = {};
          if (!keys) { for (const [k, v] of mem.entries()) out[k] = v; }
          else if (typeof keys === 'string') { if (mem.has(keys)) out[keys] = mem.get(keys); }
          else if (Array.isArray(keys)) { for (const k of keys) if (mem.has(k)) out[k] = mem.get(k); }
          else if (typeof keys === 'object') { for (const [k, defVal] of Object.entries(keys)) out[k] = mem.has(k) ? mem.get(k) : defVal; }
          if (typeof cb === 'function') { setTimeout(() => cb(out), 0); return undefined; }
          return Promise.resolve(out);
        },
        set: (items, cb) => {
          if (items && typeof items === 'object') { for (const [k, v] of Object.entries(items)) mem.set(k, v); }
          if (typeof cb === 'function') { setTimeout(cb, 0); return undefined; }
          return Promise.resolve();
        },
        remove: (keys, cb) => {
          const arr = Array.isArray(keys) ? keys : [keys];
          for (const k of arr) mem.delete(k);
          if (typeof cb === 'function') { setTimeout(cb, 0); return undefined; }
          return Promise.resolve();
        },
        clear: (cb) => {
          mem.clear();
          if (typeof cb === 'function') { setTimeout(cb, 0); return undefined; }
          return Promise.resolve();
        },
        onChanged: noopEvent
      };
    }
  } catch (_) {}

  def('declarativeContent', {
    onPageChanged: {
      addRules: (r, cb) => cb && setTimeout(() => cb(r), 0),
      removeRules: (r, cb) => cb && setTimeout(cb, 0),
      getRules: (r, cb) => cb && setTimeout(() => cb([]), 0)
    },
    PageStateMatcher: function (o) { this.opts = o; },
    ShowPageAction: noop,
    ShowAction: noop
  });

  try {
    if (!c.system) c.system = {};
    if (!c.system.cpu) {
      c.system.cpu = {
        getInfo: (cb) => {
          const i = { numOfProcessors: navigator.hardwareConcurrency || 4, archName: 'x86_64', modelName: 'Virtual CPU' };
          cb && setTimeout(() => cb(i), 0);
          return Promise.resolve(i);
        }
      };
    }
    if (!c.system.memory) {
      c.system.memory = {
        getInfo: (cb) => {
          const i = { capacity: 16 * 1073741824, availableCapacity: 8 * 1073741824 };
          cb && setTimeout(() => cb(i), 0);
          return Promise.resolve(i);
        }
      };
    }
    if (!c.system.storage) {
      c.system.storage = {
        getInfo: (cb) => { cb && setTimeout(() => cb([]), 0); return Promise.resolve([]); },
        ejectDevice: (id, cb) => cb && setTimeout(() => cb('success'), 0),
        onAttached: noopEvent,
        onDetached: noopEvent
      };
    }
    if (!c.system.display) {
      c.system.display = {
        getInfo: (flags, cb) => {
          const fn = typeof flags === 'function' ? flags : cb;
          const w = (typeof screen !== 'undefined' && screen.width) || 1920;
          const h = (typeof screen !== 'undefined' && screen.height) || 1080;
          const d = [{
            id: '0', name: 'Primary Display', isPrimary: true, isInternal: true, isEnabled: true,
            dpiX: 96, dpiY: 96,
            bounds: { left: 0, top: 0, width: w, height: h },
            workArea: { left: 0, top: 0, width: w, height: h }
          }];
          if (typeof fn === 'function') setTimeout(() => fn(d), 0);
          return Promise.resolve(d);
        },
        onDisplayChanged: noopEvent
      };
    }
  } catch (_) {}

  // Chrome Identity API Bridge (routes through browser.identity.launchWebAuthFlow)
  try {
    if (!c.identity) c.identity = {};
    if (!c.identity.getAuthToken) {
      c.identity.getAuthToken = function (details, callback) {
        const cb = typeof details === 'function' ? details : callback;
        const opts = (details && typeof details === 'object') ? details : {};
        const interactive = !!opts.interactive;
        const getP = () => {
          try {
            const m = (typeof g.browser !== 'undefined' && g.browser.runtime && g.browser.runtime.getManifest)
              ? g.browser.runtime.getManifest() : {};
            const oauth = g.__SILVERFOX_OAUTH2__ || m.oauth2 || {};
            const clientId = oauth.client_id;
            const scopeList = opts.scopes || oauth.scopes;
            const scopes = Array.isArray(scopeList) ? scopeList.join(' ') : (scopeList || '');
            if (!clientId) {
              return Promise.reject(new Error('OAuth2 client_id not defined in extension manifest.'));
            }
            const redirectUri = (typeof g.browser !== 'undefined' && g.browser.identity && g.browser.identity.getRedirectURL)
              ? g.browser.identity.getRedirectURL()
              : 'https://' + (m.browser_specific_settings?.gecko?.id || 'silverfox') + '.extensions.allizom.org/';
            const authUrl = 'https://accounts.google.com/o/oauth2/v2/auth?' +
              'client_id=' + encodeURIComponent(clientId) +
              '&response_type=token' +
              '&redirect_uri=' + encodeURIComponent(redirectUri) +
              '&scope=' + encodeURIComponent(scopes);

            if (typeof g.browser !== 'undefined' && g.browser.identity && g.browser.identity.launchWebAuthFlow) {
              return g.browser.identity.launchWebAuthFlow({ url: authUrl, interactive }).then((redir) => {
                const u = new URL(redir);
                const params = new URLSearchParams(u.hash.startsWith('#') ? u.hash.slice(1) : u.search);
                const tok = params.get('access_token');
                if (tok) return tok;
                throw new Error('No access_token found in auth response.');
              });
            }
            return Promise.reject(new Error('browser.identity.launchWebAuthFlow unavailable.'));
          } catch (e) {
            return Promise.reject(e);
          }
        };

        const p = getP();
        if (typeof cb === 'function') {
          p.then(t => cb(t), () => cb(undefined));
          return undefined;
        }
        return p.then(token => ({ token }));
      };
    }

    if (!c.identity.removeCachedAuthToken) {
      c.identity.removeCachedAuthToken = function (details, callback) {
        const cb = typeof details === 'function' ? details : callback;
        if (typeof cb === 'function') {
          setTimeout(() => cb(), 0);
          return undefined;
        }
        return Promise.resolve();
      };
    }
    if (!c.identity.getProfileUserInfo) {
      c.identity.getProfileUserInfo = function (details, callback) {
        const cb = typeof details === 'function' ? details : callback;
        const u = { email: '', id: '' };
        if (typeof cb === 'function') {
          setTimeout(() => cb(u), 0);
          return undefined;
        }
        return Promise.resolve(u);
      };
    }
  } catch (_) {}

  // Tolerance wrappers for notifications, cookies, permissions, action.openPopup, externally_connectable, and chrome-extension:// URLs
  try {
    if (c.notifications && typeof c.notifications.create === 'function' && !c.notifications.create.__sfWrapped) {
      const origCreate = c.notifications.create.bind(c.notifications);
      const sanitizeNotifOpts = (opts) => {
        if (!opts || typeof opts !== 'object') return opts;
        const copy = { ...opts };
        delete copy.buttons;
        delete copy.requireInteraction;
        delete copy.silent;
        delete copy.appIconMaskUrl;
        if (copy.type && copy.type !== 'basic' && copy.type !== 'image' && copy.type !== 'list' && copy.type !== 'progress') {
          copy.type = 'basic';
        }
        return copy;
      };
      const wrappedCreate = function (...args) {
        if (typeof args[0] === 'string' && args[1] && typeof args[1] === 'object') {
          args[1] = sanitizeNotifOpts(args[1]);
        } else if (args[0] && typeof args[0] === 'object') {
          args[0] = sanitizeNotifOpts(args[0]);
        }
        try {
          return origCreate(...args);
        } catch (err) {
          const basic = { type: 'basic', title: '', message: '' };
          if (typeof args[0] === 'string' && args[1]) {
            basic.title = String(args[1].title || '');
            basic.message = String(args[1].message || '');
            if (args[1].iconUrl) basic.iconUrl = args[1].iconUrl;
            return origCreate(args[0], basic, args[2]);
          }
          if (args[0] && typeof args[0] === 'object') {
            basic.title = String(args[0].title || '');
            basic.message = String(args[0].message || '');
            if (args[0].iconUrl) basic.iconUrl = args[0].iconUrl;
            return origCreate(basic, args[1]);
          }
          throw err;
        }
      };
      wrappedCreate.__sfWrapped = true;
      c.notifications.create = wrappedCreate;

      if (typeof c.notifications.update === 'function') {
        const origUpdate = c.notifications.update.bind(c.notifications);
        c.notifications.update = function (id, opts, cb) {
          return origUpdate(id, sanitizeNotifOpts(opts), cb);
        };
      }
    }

    if (c.cookies) {
      for (const fnName of ['get', 'getAll', 'set', 'remove']) {
        if (typeof c.cookies[fnName] === 'function' && !c.cookies[fnName].__sfWrapped) {
          const origFn = c.cookies[fnName].bind(c.cookies);
          const wrappedFn = function (details, ...rest) {
            try {
              return origFn(details, ...rest);
            } catch (err) {
              if (details && typeof details === 'object' && 'partitionKey' in details) {
                const clean = { ...details };
                delete clean.partitionKey;
                return origFn(clean, ...rest);
              }
              throw err;
            }
          };
          wrappedFn.__sfWrapped = true;
          c.cookies[fnName] = wrappedFn;
        }
      }
    }

    if (c.permissions) {
      const validOptPerms = new Set([
        'bookmarks', 'browserSettings', 'browsingData', 'clipboardRead', 'clipboardWrite',
        'contextMenus', 'cookies', 'declarativeNetRequest', 'declarativeNetRequestFeedback',
        'devtools', 'downloads', 'downloads.open', 'find', 'geolocation', 'history', 'idle',
        'management', 'menus', 'nativeMessaging', 'notifications', 'pkcs11', 'privacy',
        'proxy', 'publicSuffix', 'scripting', 'search', 'sessions', 'tabGroups', 'tabHide',
        'tabs', 'topSites', 'trialML', 'userScripts', 'webNavigation', 'webRequest',
        'webRequestAuthProvider', 'webRequestBlocking', 'webRequestFilterResponse',
        'webRequestFilterResponse.serviceWorkerScript'
      ]);
      for (const fnName of ['request', 'contains', 'remove']) {
        if (typeof c.permissions[fnName] === 'function' && !c.permissions[fnName].__sfWrapped) {
          const origPermFn = c.permissions[fnName].bind(c.permissions);
          const wrappedPermFn = function (permsObj, cb) {
            if (!permsObj || typeof permsObj !== 'object') return origPermFn(permsObj, cb);
            const cleaned = { ...permsObj };
            if (Array.isArray(cleaned.permissions)) {
              cleaned.permissions = cleaned.permissions.filter(p => validOptPerms.has(p));
            }
            const hasPerms = Array.isArray(cleaned.permissions) && cleaned.permissions.length > 0;
            const hasOrigins = Array.isArray(cleaned.origins) && cleaned.origins.length > 0;
            if (!hasPerms && !hasOrigins) {
              if (typeof cb === 'function') { setTimeout(() => cb(true), 0); return undefined; }
              return Promise.resolve(true);
            }
            if (!hasPerms) delete cleaned.permissions;
            return origPermFn(cleaned, cb);
          };
          wrappedPermFn.__sfWrapped = true;
          c.permissions[fnName] = wrappedPermFn;
        }
      }
    }

    if (c.action && typeof c.action.openPopup === 'function' && !c.action.openPopup.__sfWrapped) {
      const origOpenPopup = c.action.openPopup.bind(c.action);
      const wrappedOpenPopup = function (opts, cb) {
        const fn = typeof opts === 'function' ? opts : cb;
        try {
          const p = Promise.resolve(typeof opts === 'object' && opts ? origOpenPopup(opts) : origOpenPopup());
          if (typeof fn === 'function') { p.then(() => fn(), () => fn()); return undefined; }
          return p.catch(() => {});
        } catch (_) {
          if (typeof fn === 'function') { setTimeout(fn, 0); return undefined; }
          return Promise.resolve();
        }
      };
      wrappedOpenPopup.__sfWrapped = true;
      c.action.openPopup = wrappedOpenPopup;
    }

    // Bridge externally_connectable messages relayed from silverfox-external-relay.js
    if (c.runtime) {
      const makeExtEvent = (existing) => {
        const listeners = new Set();
        return {
          __sfListeners: listeners,
          addListener: (fn) => {
            if (typeof fn === 'function') listeners.add(fn);
            try { if (existing && typeof existing.addListener === 'function') existing.addListener(fn); } catch (_) {}
          },
          removeListener: (fn) => {
            listeners.delete(fn);
            try { if (existing && typeof existing.removeListener === 'function') existing.removeListener(fn); } catch (_) {}
          },
          hasListener: (fn) => listeners.has(fn)
        };
      };
      if (!c.runtime.onMessageExternal || !c.runtime.onMessageExternal.__sfListeners) {
        c.runtime.onMessageExternal = makeExtEvent(c.runtime.onMessageExternal);
      }
      if (!c.runtime.onConnectExternal || !c.runtime.onConnectExternal.__sfListeners) {
        c.runtime.onConnectExternal = makeExtEvent(c.runtime.onConnectExternal);
      }

      const rtMsg = (typeof g.browser !== 'undefined' && g.browser.runtime && g.browser.runtime.onMessage)
        ? g.browser.runtime.onMessage
        : c.runtime.onMessage;
      if (rtMsg && typeof rtMsg.addListener === 'function' && !g.__silverfoxExtBridgeBound__) {
        g.__silverfoxExtBridgeBound__ = true;
        rtMsg.addListener((msg, rawSender, sendResponse) => {
          if (!msg || typeof msg !== 'object' || msg.__silverfoxExternalBridge !== true) {
            return undefined;
          }
          const listeners = c.runtime.onMessageExternal && c.runtime.onMessageExternal.__sfListeners;
          if (!listeners || listeners.size === 0) return undefined;
          let verifiedOrigin = (rawSender && rawSender.origin) || '';
          if (!verifiedOrigin && rawSender && rawSender.url) {
            try { verifiedOrigin = new URL(rawSender.url).origin; } catch (_) {}
          }
          const extSender = {
            url: (rawSender && rawSender.url) || msg.url || '',
            origin: verifiedOrigin || msg.origin || '',
            tab: rawSender && rawSender.tab,
            frameId: rawSender && rawSender.frameId
          };
          for (const listener of listeners) {
            try {
              let responded = false;
              const reply = (val) => {
                if (responded) return;
                responded = true;
                if (typeof sendResponse === 'function') sendResponse(val);
              };
              const res = listener(msg.payload, extSender, reply);
              if (res && typeof res.then === 'function') {
                if (typeof sendResponse === 'function') {
                  res.then(reply, () => reply(undefined));
                  return true;
                }
                return res;
              }
              if (res === true || responded) {
                return true;
              }
            } catch (_) {}
          }
          return undefined;
        });
      }
    }

    // Rewrite hardcoded chrome-extension://<originalId>/ and /_favicon/ URLs in fetch & XHR
    const origExtId = typeof g.__SILVERFOX_CHROME_EXT_ID__ === 'string' ? g.__SILVERFOX_CHROME_EXT_ID__ : '';
    const faviconSvg = 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="%23d4d4d8"/></svg>';
    const rewriteChromeUrl = (u) => {
      if (typeof u !== 'string') return u;
      if (u.startsWith('/_favicon/') || u.startsWith('chrome://favicon/') || (u.startsWith('chrome-extension://') && u.includes('/_favicon/'))) {
        return faviconSvg;
      }
      if (origExtId) {
        const prefix = 'chrome-extension://' + origExtId + '/';
        if (u.toLowerCase().startsWith(prefix.toLowerCase())) {
          const rel = u.slice(prefix.length);
          if (typeof g.browser !== 'undefined' && g.browser.runtime && typeof g.browser.runtime.getURL === 'function') {
            return g.browser.runtime.getURL(rel);
          }
          if (c.runtime && typeof c.runtime.getURL === 'function') {
            return c.runtime.getURL(rel);
          }
        }
      }
      return u;
    };

    if (typeof g.fetch === 'function' && !g.fetch.__sfWrapped) {
      const origFetch = g.fetch.bind(g);
      const wrappedFetch = function (input, init) {
        if (typeof input === 'string') {
          return origFetch(rewriteChromeUrl(input), init);
        }
        if (input && typeof URL !== 'undefined' && input instanceof URL) {
          return origFetch(rewriteChromeUrl(input.href), init);
        }
        return origFetch(input, init);
      };
      wrappedFetch.__sfWrapped = true;
      g.fetch = wrappedFetch;
    }

    if (typeof g.XMLHttpRequest === 'function' && g.XMLHttpRequest.prototype && !g.XMLHttpRequest.prototype.open.__sfWrapped) {
      const origXhrOpen = g.XMLHttpRequest.prototype.open;
      const wrappedXhrOpen = function (method, url, ...rest) {
        return origXhrOpen.call(this, method, typeof url === 'string' ? rewriteChromeUrl(url) : url, ...rest);
      };
      wrappedXhrOpen.__sfWrapped = true;
      g.XMLHttpRequest.prototype.open = wrappedXhrOpen;
    }

    // Rewrite Element.setAttribute('src', 'chrome-extension://...') for DOM images and iframes
    if (typeof g.Element === 'function' && g.Element.prototype && typeof g.Element.prototype.setAttribute === 'function' && !g.Element.prototype.setAttribute.__sfWrapped) {
      const origSetAttr = g.Element.prototype.setAttribute;
      const wrappedSetAttr = function (name, value) {
        if (typeof name === 'string' && name.toLowerCase() === 'src' && typeof value === 'string') {
          return origSetAttr.call(this, name, rewriteChromeUrl(value));
        }
        return origSetAttr.call(this, name, value);
      };
      wrappedSetAttr.__sfWrapped = true;
      g.Element.prototype.setAttribute = wrappedSetAttr;
    }

    // Schema-driven API argument normalizers: webRequest, tabs.query, windows.create, contextMenus, storage.sync
    if (c.webRequest) {
      const wrEvents = [
        'onBeforeRequest', 'onBeforeSendHeaders', 'onSendHeaders', 'onHeadersReceived',
        'onAuthRequired', 'onResponseStarted', 'onBeforeRedirect', 'onCompleted', 'onErrorOccurred'
      ];
      for (const evName of wrEvents) {
        const evObj = c.webRequest[evName];
        if (!evObj || typeof evObj.addListener !== 'function' || evObj.addListener.__sfWrapped) continue;
        const origAdd = evObj.addListener.bind(evObj);
        const origRemove = typeof evObj.removeListener === 'function' ? evObj.removeListener.bind(evObj) : null;
        const origHas = typeof evObj.hasListener === 'function' ? evObj.hasListener.bind(evObj) : null;
        const fnMap = new WeakMap();

        const wrappedAdd = function (callback, filter, extraInfoSpec) {
          let spec = Array.isArray(extraInfoSpec) ? extraInfoSpec.filter(s => s !== 'extraHeaders') : extraInfoSpec;
          let targetFn = callback;

          if (evName === 'onAuthRequired' && Array.isArray(spec) && spec.includes('asyncBlocking')) {
            spec = spec.map(s => (s === 'asyncBlocking' ? 'blocking' : s));
            spec = [...new Set(spec)];
            if (typeof callback === 'function') {
              targetFn = function (details) {
                return new Promise((resolve) => {
                  try {
                    const ret = callback(details, (resp) => resolve(resp || {}));
                    if (ret && typeof ret.then === 'function') {
                      ret.then((r) => resolve(r || {}), () => resolve({}));
                    }
                  } catch (_) {
                    resolve({});
                  }
                });
              };
              fnMap.set(callback, targetFn);
            }
          }

          if (Array.isArray(spec) && spec.length === 0) {
            return origAdd(targetFn, filter);
          }
          return spec !== undefined ? origAdd(targetFn, filter, spec) : origAdd(targetFn, filter);
        };
        wrappedAdd.__sfWrapped = true;
        evObj.addListener = wrappedAdd;

        if (origRemove) {
          evObj.removeListener = function (callback) {
            return origRemove(fnMap.get(callback) || callback);
          };
        }
        if (origHas) {
          evObj.hasListener = function (callback) {
            return origHas(fnMap.get(callback) || callback);
          };
        }
      }
    }

    if (c.tabs && typeof c.tabs.query === 'function' && !c.tabs.query.__sfWrapped) {
      const origTabsQuery = c.tabs.query.bind(c.tabs);
      const wrappedTabsQuery = function (queryInfo, cb) {
        let cleanInfo = queryInfo;
        if (queryInfo && typeof queryInfo === 'object' && 'autoDiscardable' in queryInfo) {
          cleanInfo = { ...queryInfo };
          delete cleanInfo.autoDiscardable;
        }
        return typeof cb === 'function' ? origTabsQuery(cleanInfo, cb) : origTabsQuery(cleanInfo);
      };
      wrappedTabsQuery.__sfWrapped = true;
      c.tabs.query = wrappedTabsQuery;
    }

    if (c.windows && typeof c.windows.create === 'function' && !c.windows.create.__sfWrapped) {
      const origWinCreate = c.windows.create.bind(c.windows);
      const wrappedWinCreate = function (createData, cb) {
        let cleanData = createData;
        if (createData && typeof createData === 'object') {
          cleanData = { ...createData };
          delete cleanData.setSelfAsOpener;
          if (cleanData.type === 'app') cleanData.type = 'popup';
        }
        return typeof cb === 'function' ? origWinCreate(cleanData, cb) : origWinCreate(cleanData);
      };
      wrappedWinCreate.__sfWrapped = true;
      c.windows.create = wrappedWinCreate;
    }

    for (const menuNs of ['contextMenus', 'menus']) {
      if (c[menuNs] && typeof c[menuNs].create === 'function' && !c[menuNs].create.__sfWrapped) {
        const origMenuCreate = c[menuNs].create.bind(c[menuNs]);
        const wrappedMenuCreate = function (props, cb) {
          let cleanProps = props;
          if (props && typeof props === 'object' && Array.isArray(props.contexts)) {
            const mapped = props.contexts
              .filter(ctx => ctx !== 'launcher')
              .map(ctx => (ctx === 'browser_action' ? 'action' : ctx));
            cleanProps = { ...props, contexts: [...new Set(mapped)] };
          }
          try {
            return origMenuCreate(cleanProps, () => {
              if (c.runtime) void c.runtime.lastError;
              if (typeof cb === 'function') cb();
            });
          } catch (_) {
            if (typeof cb === 'function') setTimeout(cb, 0);
            return cleanProps && cleanProps.id ? cleanProps.id : 'sf-menu';
          }
        };
        wrappedMenuCreate.__sfWrapped = true;
        c[menuNs].create = wrappedMenuCreate;
      }
    }

    if (c.storage && c.storage.sync && c.storage.local && !c.storage.sync.__sfWrapped) {
      const syncObj = c.storage.sync;
      const localObj = c.storage.local;
      for (const method of ['get', 'set', 'remove', 'clear']) {
        if (typeof syncObj[method] !== 'function' || typeof localObj[method] !== 'function') continue;
        const origSyncFn = syncObj[method].bind(syncObj);
        const origLocalFn = localObj[method].bind(localObj);
        syncObj[method] = function (...args) {
          const cb = typeof args[args.length - 1] === 'function' ? args[args.length - 1] : null;
          try {
            if (cb) {
              const wrappedArgs = args.slice(0, -1);
              wrappedArgs.push((...res) => {
                if (c.runtime && c.runtime.lastError) {
                  void c.runtime.lastError;
                  try { origLocalFn(...args); } catch (_) { cb(...res); }
                  return;
                }
                cb(...res);
              });
              return origSyncFn(...wrappedArgs);
            }
            return Promise.resolve(origSyncFn(...args)).catch(() => origLocalFn(...args));
          } catch (_) {
            return origLocalFn(...args);
          }
        };
      }
      syncObj.__sfWrapped = true;
    }

    // Bridge Chromium mandatory.chromeMediaSource constraints in getUserMedia -> standard getDisplayMedia
    if (typeof g.navigator !== 'undefined' && g.navigator.mediaDevices && typeof g.navigator.mediaDevices.getUserMedia === 'function' && typeof g.navigator.mediaDevices.getDisplayMedia === 'function' && !g.navigator.mediaDevices.getUserMedia.__sfWrapped) {
      const md = g.navigator.mediaDevices;
      const origGum = md.getUserMedia.bind(md);
      const origGdm = md.getDisplayMedia.bind(md);
      const wrappedGum = function (constraints) {
        const hasChromeDesktopSource = Boolean(
          constraints && typeof constraints === 'object' && (
            (constraints.video && constraints.video.mandatory && constraints.video.mandatory.chromeMediaSource) ||
            (constraints.audio && constraints.audio.mandatory && constraints.audio.mandatory.chromeMediaSource)
          )
        );
        if (hasChromeDesktopSource) {
          return origGdm({
            video: Boolean(constraints.video),
            audio: Boolean(constraints.audio)
          });
        }
        return origGum(constraints);
      };
      wrappedGum.__sfWrapped = true;
      md.getUserMedia = wrappedGum;
    }
  } catch (_) {}

  if (typeof g.importScripts !== 'function' && typeof document !== 'undefined') {
    const preloaded = new Set(Array.isArray(g.__SILVERFOX_PRELOADED_SCRIPTS__) ? g.__SILVERFOX_PRELOADED_SCRIPTS__ : []);
    const baseDir = typeof g.__SILVERFOX_SW_BASE__ === 'string' ? g.__SILVERFOX_SW_BASE__ : '';
    const normalizePath = (u) => {
      if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(u)) return u;
      const raw = u.startsWith('/') ? u.slice(1) : (baseDir + u);
      const parts = [];
      for (const seg of raw.split('/')) {
        if (!seg || seg === '.') continue;
        if (seg === '..') parts.pop();
        else parts.push(seg);
      }
      return parts.join('/');
    };
    g.importScripts = function (...urls) {
      for (const u of urls) {
        if (!u) continue;
        const norm = normalizePath(String(u));
        if (preloaded.has(norm)) continue;
        preloaded.add(norm);
        const s = document.createElement('script');
        s.async = false;
        s.src = (typeof g.browser !== 'undefined' && g.browser.runtime && g.browser.runtime.getURL && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(norm))
          ? g.browser.runtime.getURL(norm)
          : norm;
        (document.head || document.documentElement).appendChild(s);
      }
    };
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
`;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = SHIM_SOURCE;
  } else {
    global.SILVERFOX_SHIM_SOURCE = SHIM_SOURCE;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
