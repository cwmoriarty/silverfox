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
  if (typeof g.browser !== 'undefined' && typeof g.chrome === 'undefined') {
    g.chrome = g.browser;
  }
  const c = g.chrome || {};
  function def(ns, props) {
    if (!c[ns]) c[ns] = {};
    for (const [k, v] of Object.entries(props)) {
      if (typeof c[ns][k] === 'undefined') c[ns][k] = v;
    }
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

  // Chrome Identity API Bridge (routes through browser.identity.launchWebAuthFlow)
  if (!c.identity) c.identity = {};
  if (!c.identity.getAuthToken) {
    c.identity.getAuthToken = function (details, callback) {
      const opts = typeof details === 'object' ? details : {};
      const interactive = !!opts.interactive;
      const getP = () => {
        try {
          const m = (typeof g.browser !== 'undefined' && g.browser.runtime && g.browser.runtime.getManifest)
            ? g.browser.runtime.getManifest() : {};
          const oauth = m.oauth2 || {};
          const clientId = oauth.client_id;
          const scopes = Array.isArray(oauth.scopes) ? oauth.scopes.join(' ') : (oauth.scopes || '');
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
      if (typeof callback === 'function') {
        p.then(t => callback(t)).catch(() => callback(undefined));
      }
      return p;
    };
  }

  if (!c.identity.removeCachedAuthToken) {
    c.identity.removeCachedAuthToken = function (details, callback) {
      if (typeof callback === 'function') callback();
      return Promise.resolve();
    };
  }
  if (!c.identity.getProfileUserInfo) {
    c.identity.getProfileUserInfo = function (callback) {
      const u = { email: '', id: '' };
      if (typeof callback === 'function') callback(u);
      return Promise.resolve(u);
    };
  }

  try {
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
