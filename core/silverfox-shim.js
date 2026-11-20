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

  if (typeof g.importScripts !== 'function' && typeof document !== 'undefined') {
    g.importScripts = function (...urls) {
      for (const u of urls) {
        const x = new XMLHttpRequest();
        x.open('GET', u, false);
        try {
          x.send(null);
          if (x.status === 200 || x.status === 0) {
            const s = document.createElement('script');
            s.text = x.responseText + '\\n//# sourceURL=' + u;
            (document.head || document.documentElement).appendChild(s);
            s.remove();
          }
        } catch (e) {
          console.error('[Silverfox] importScripts error:', e);
        }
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
