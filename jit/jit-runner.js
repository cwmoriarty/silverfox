/**
 * Silverfox JIT Virtual Extension Surface Controller
 */

/* global JitHost */

document.addEventListener('DOMContentLoaded', async () => {
  const params = new URLSearchParams(window.location.search);
  const requestedId = (params.get('id') || '').toLowerCase();
  let activeSurface = params.get('surface') || params.get('path') || '';

  const nameEl = document.getElementById('jit-ext-name');
  const verEl = document.getElementById('jit-ext-ver');
  const statusEl = document.getElementById('jit-status-line');
  const tabsEl = document.getElementById('jit-surface-tabs');
  const grantBtn = document.getElementById('btn-grant-userscripts');
  const toggleBtn = document.getElementById('btn-toggle-enabled');
  const removeBtn = document.getElementById('btn-remove-jit');
  const emptyEl = document.getElementById('jit-empty');
  const iframe = document.getElementById('jit-sandbox');

  let activeBundle = null;

  function showEmpty(message) {
    iframe.style.display = 'none';
    emptyEl.style.display = 'block';
    emptyEl.textContent = message;
  }

  async function refreshPermissionsHint() {
    if (!activeBundle || !grantBtn) return;
    const hasContentJs = Array.isArray(activeBundle.contentScripts) &&
      activeBundle.contentScripts.some(cs => Array.isArray(cs.jsCodes) && cs.jsCodes.length > 0);
    if (!hasContentJs || !browser?.permissions?.contains) {
      grantBtn.style.display = 'none';
      return;
    }
    try {
      const granted = await browser.permissions.contains({
        permissions: ['userScripts'],
        origins: ['<all_urls>']
      });
      grantBtn.style.display = granted ? 'none' : 'inline-flex';
    } catch (_) {
      grantBtn.style.display = 'none';
    }
  }

  let frameReady = false;
  let pendingMountPayload = null;

  function flushPendingMount() {
    if (frameReady && pendingMountPayload && iframe.contentWindow) {
      iframe.contentWindow.postMessage(pendingMountPayload, '*');
      pendingMountPayload = null;
    }
  }

  iframe.addEventListener('load', () => {
    frameReady = true;
    flushPendingMount();
  });

  function renderSurface(surfaceOrPath) {
    if (!activeBundle) return;
    try {
      const compiled = JitHost.compileJitHtmlDocument(activeBundle, surfaceOrPath || null);
      emptyEl.style.display = 'none';
      iframe.style.display = 'block';
      const mountMsg = {
        __sfJitMount: true,
        extId: activeBundle.extensionId,
        htmlPath: compiled.htmlPath,
        bodyHtml: compiled.cleanHtml,
        styles: compiled.styles,
        messages: activeBundle.messages || {}
      };
      if (frameReady && iframe.contentWindow) {
        iframe.contentWindow.postMessage(mountMsg, '*');
      } else {
        pendingMountPayload = mountMsg;
      }
      statusEl.textContent = `Viewing ${compiled.htmlPath} in JIT surface viewer`;
    } catch (err) {
      const csCount = Array.isArray(activeBundle.contentScripts) ? activeBundle.contentScripts.length : 0;
      if (csCount > 0) {
        showEmpty(
          `"${activeBundle.name}" has no standalone popup or options page. Its ${csCount} content script rule${csCount === 1 ? '' : 's'} run on matching web pages while enabled.`
        );
      } else {
        showEmpty(err.message || 'No HTML surface available for this virtual extension.');
      }
    }
  }

  function renderSurfaceTabs() {
    tabsEl.textContent = '';
    if (!activeBundle || !activeBundle.surfaces) return;
    const labels = {
      popup: 'Popup',
      sidebar: 'Sidebar',
      options: 'Options',
      newtab: 'New tab'
    };
    const entries = Object.entries(activeBundle.surfaces).filter(([, p]) => Boolean(p));
    if (entries.length <= 1) return;

    const initialKey = activeSurface && activeBundle.surfaces[activeSurface]
      ? activeSurface
      : entries[0][0];

    for (const [key] of entries) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.role = 'tab';
      btn.className = 'jit-tab-btn';
      btn.textContent = labels[key] || key;
      btn.setAttribute('aria-selected', String(key === initialKey));
      btn.onclick = () => {
        activeSurface = key;
        for (const child of tabsEl.querySelectorAll('.jit-tab-btn')) {
          child.setAttribute('aria-selected', String(child === btn));
        }
        renderSurface(key);
      };
      tabsEl.appendChild(btn);
    }
  }

  // Listen for scoped postMessage RPC & mount acknowledgements strictly from the sandboxed iframe
  window.addEventListener('message', async (ev) => {
    if (ev.source !== iframe.contentWindow) return;
    const d = ev && ev.data;
    if (!d) return;
    if (d.__sfJitReady === true) {
      frameReady = true;
      flushPendingMount();
      return;
    }
    if (!activeBundle) return;
    if (d.__sfJitMounted === true && d.extId === activeBundle.extensionId) {
      iframe.dataset.sfJitMounted = 'true';
      iframe.dataset.sfJitElemCount = String(d.elemCount || 0);
      iframe.dataset.sfJitMountedText = String(d.textPreview || '');
      return;
    }
    if (d.__sfJitRpc !== true || d.extId !== activeBundle.extensionId) return;

    try {
      const result = await JitHost.handleJitRpc(activeBundle.extensionId, activeBundle, d.method, d.args, browser);
      iframe.contentWindow.postMessage({ __sfJitReply: true, reqId: d.reqId, result }, '*');
    } catch (err) {
      iframe.contentWindow.postMessage({ __sfJitReply: true, reqId: d.reqId, error: err.message }, '*');
    }
  });

  if (grantBtn) {
    grantBtn.onclick = async () => {
      try {
        const ok = await browser.permissions.request({
          permissions: ['userScripts'],
          origins: ['<all_urls>']
        });
        if (ok) {
          await browser.runtime.sendMessage({ action: 'syncJitScripts' });
          await refreshPermissionsHint();
          statusEl.textContent = 'Content scripts enabled across matching pages';
        }
      } catch (err) {
        statusEl.textContent = `Permission request declined: ${err.message}`;
      }
    };
  }

  if (toggleBtn) {
    toggleBtn.onclick = async () => {
      if (!activeBundle) return;
      const nextEnabled = !activeBundle.enabled;
      const res = await browser.runtime.sendMessage({
        action: 'setJitEnabled',
        extensionId: activeBundle.extensionId,
        enabled: nextEnabled
      });
      if (res && res.success) {
        activeBundle.enabled = nextEnabled;
        toggleBtn.textContent = nextEnabled ? 'Disable' : 'Enable';
        statusEl.textContent = nextEnabled ? 'JIT extension enabled' : 'JIT extension paused';
      }
    };
  }

  if (removeBtn) {
    removeBtn.onclick = async () => {
      if (!activeBundle) return;
      await browser.runtime.sendMessage({
        action: 'removeJitExtension',
        extensionId: activeBundle.extensionId
      });
      showEmpty(`Removed "${activeBundle.name}" from Silverfox JIT host.`);
      tabsEl.textContent = '';
      toggleBtn.disabled = true;
      removeBtn.disabled = true;
    };
  }

  // Load virtual bundle from storage
  try {
    const data = await browser.storage.local.get(JitHost.STORAGE_KEY_EXTENSIONS);
    const map = (data && data[JitHost.STORAGE_KEY_EXTENSIONS]) || {};
    activeBundle = requestedId ? map[requestedId] : Object.values(map)[0];
    if (!activeBundle) {
      showEmpty('No virtual extension found for this ID. Convert an extension with "Run instantly (JIT)" first.');
      return;
    }

    document.title = `${activeBundle.name} — Silverfox JIT`;
    nameEl.textContent = activeBundle.name;
    verEl.textContent = `v${activeBundle.version}`;
    toggleBtn.textContent = activeBundle.enabled ? 'Disable' : 'Enable';

    renderSurfaceTabs();
    renderSurface(activeSurface);
    await refreshPermissionsHint();
  } catch (err) {
    showEmpty(`Could not load JIT extension: ${err.message}`);
  }
});
