/**
 * Silverfox Content Script
 * Directly transforms Chrome Web Store install buttons into "Add to Firefox" action buttons,
 * provides live in-page conversion status and progress reporting above "Overview",
 * and coordinates Firefox WebExtension installation without intrusive modal popups.
 */

(function () {
  'use strict';

  const IS_EDGE_STORE = /(?:^|\.)microsoftedge\.microsoft\.com$/i.test(window.location.hostname || '');
  const STORE_KIND = IS_EDGE_STORE ? 'edge' : 'chrome';

  let currentExtensionId = null;
  let isChecking = false;
  let checkRequestSeq = 0;
  let cachedEvaluation = null;
  let cachedAmoAddon = null;
  let managedButton = null;
  let scheduledFrame = null;
  let fallbackTimer = null;

  /**
   * Safe DOM node factory.
   */
  function el(tag, attrs = {}, children = []) {
    const element = document.createElement(tag);
    for (const [key, val] of Object.entries(attrs)) {
      if (key === 'className') {
        element.className = val;
      } else if (key === 'style' && typeof val === 'object') {
        Object.assign(element.style, val);
      } else if (key.startsWith('on') && typeof val === 'function') {
        element.addEventListener(key.slice(2).toLowerCase(), val);
      } else if (key === 'id') {
        element.id = val;
      } else if (key === 'role' || key.startsWith('aria-') || key.startsWith('data-') || key === 'target' || key === 'href' || key === 'rel' || key === 'closedby') {
        element.setAttribute(key, val);
      } else {
        element[key] = val;
      }
    }
    for (const child of children) {
      if (child === null || child === undefined) continue;
      if (typeof child === 'string' || typeof child === 'number') {
        element.appendChild(document.createTextNode(String(child)));
      } else if (child instanceof Node) {
        element.appendChild(child);
      }
    }
    return element;
  }

  /**
   * Extracts the 32-character extension ID from the current URL.
   */
  function getExtensionIdFromUrl(url = window.location.href) {
    const match = url.match(/(?:detail\/)(?:[^\/\?\#]+\/)?([a-p]{32})/i);
    return match ? match[1].toLowerCase() : null;
  }

  /**
   * Locates the "Overview" or "Description" section element on Chrome or Edge store pages.
   */
  function findOverviewElement() {
    const direct = document.querySelector(
      '.MHH2Z, section.qG8Q4d, section[aria-label="Overview"], #description, section[aria-label="Description"]'
    );
    if (direct) return direct;

    const headings = document.querySelectorAll('h2, h3, .p9xg1, .SmeJW');
    for (const h of headings) {
      const label = (h.textContent || '').trim().toLowerCase();
      if (label === 'overview' || (IS_EDGE_STORE && label === 'description')) {
        return h.closest('.MHH2Z') || h.closest('section') || h.parentElement || h;
      }
    }
    return document.querySelector('main') || document.body;
  }

  let lastConversionDetails = null;

  function copyLoaderAddressFallback() {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText('about:debugging#/runtime/this-firefox').catch(() => {});
    }
    const guide = document.getElementById('sf-conv-guide-text');
    if (guide) {
      guide.textContent = 'Address copied to clipboard: about:debugging#/runtime/this-firefox. Paste into a new tab to load.';
    }
  }

  function openAddonLoader(filename, name, extId) {
    const fn = filename || (lastConversionDetails && lastConversionDetails.filename);
    const nm = name || (lastConversionDetails && lastConversionDetails.name);
    const id = extId || (lastConversionDetails && lastConversionDetails.id);

    if (typeof browser !== 'undefined' && browser.runtime && browser.runtime.sendMessage) {
      browser.runtime.sendMessage({
        action: 'openLoader',
        filename: fn,
        name: nm,
        extensionId: id
      }).then(res => {
        if (!res || !res.success) {
          copyLoaderAddressFallback();
        }
      }).catch(() => {
        copyLoaderAddressFallback();
      });
    } else {
      copyLoaderAddressFallback();
    }
  }

  /**
   * Creates or retrieves the Conversion status container positioned immediately above "Overview".
   */
  function getOrCreateConversionSection() {
    let section = document.getElementById('silverfox-conversion-section');
    if (!section) {
      section = el('section', { id: 'silverfox-conversion-section', className: 'silverfox-conversion-section' }, [
        el('div', { className: 'silverfox-conversion-header-row' }, [
          el('h2', { className: 'silverfox-conversion-heading' }, ['Conversion']),
          el('div', { className: 'silverfox-conversion-percent', id: 'sf-progress-percent' }, ['0%'])
        ]),
        el('div', { className: 'silverfox-progress-track' }, [
          el('div', { className: 'silverfox-progress-bar', id: 'sf-progress-bar', style: { width: '0%' } })
        ]),
        el('div', { className: 'silverfox-conversion-status-text', id: 'sf-progress-status' }, [
          'Ready to convert'
        ]),
        el('div', { className: 'silverfox-conversion-details-box' }, [
          el('div', { className: 'silverfox-conversion-details-header' }, ['Diagnostic log']),
          el('div', { className: 'silverfox-conversion-logs', id: 'sf-progress-logs' })
        ]),
        el('div', {
          className: 'silverfox-conversion-next-steps',
          id: 'sf-conversion-next-steps',
          style: { display: 'none' }
        }, [
          el('button', {
            className: 'silverfox-action-btn-primary',
            id: 'sf-conv-open-debug-btn',
            onclick: () => {
              openAddonLoader();
            }
          }, ['Open add-on loader']),
          el('button', {
            className: 'silverfox-btn-secondary',
            id: 'sf-conv-run-jit-btn',
            title: 'Preview static UI and run content scripts inside Silverfox (interactive popups require loading the .xpi)',
            onclick: async () => {
              const id = (lastConversionDetails && lastConversionDetails.id) || currentExtensionId;
              if (!id) return;
              const jitBtn = document.getElementById('sf-conv-run-jit-btn');
              if (jitBtn) {
                jitBtn.disabled = true;
                jitBtn.textContent = 'Starting JIT...';
              }
              try {
                const res = await browser.runtime.sendMessage({
                  action: 'installJitExtension',
                  extensionId: id,
                  options: { store: STORE_KIND, openPopup: true }
                });
                if (jitBtn) {
                  jitBtn.textContent = res && res.success ? 'Opened JIT preview' : 'JIT failed';
                  jitBtn.disabled = false;
                }
              } catch (_) {
                if (jitBtn) {
                  jitBtn.textContent = 'Instant preview (JIT)';
                  jitBtn.disabled = false;
                }
              }
            }
          }, ['Instant preview (JIT)']),
          el('span', { className: 'silverfox-conversion-guide-text', id: 'sf-conv-guide-text' })
        ])
      ]);

      const overviewEl = findOverviewElement();
      if (overviewEl && overviewEl.parentNode) {
        overviewEl.parentNode.insertBefore(section, overviewEl);
      } else {
        const main = document.querySelector('main') || document.body;
        main.insertBefore(section, main.firstChild);
      }
    }
    return section;
  }

  /**
   * Appends an entry to the live conversion log and updates progress percentage.
   */
  function updateConversionProgress(percent, statusMessage, detailText, type = 'normal') {
    getOrCreateConversionSection();

    const percentEl = document.getElementById('sf-progress-percent');
    const barEl = document.getElementById('sf-progress-bar');
    const statusEl = document.getElementById('sf-progress-status');
    const logsEl = document.getElementById('sf-progress-logs');

    const clamped = Math.min(100, Math.max(0, percent));
    if (percentEl) percentEl.textContent = `${clamped}%`;
    if (barEl) barEl.style.width = `${clamped}%`;
    if (statusEl && statusMessage) statusEl.textContent = statusMessage;

    if (logsEl && detailText) {
      const now = new Date();
      const timeStr = now.toTimeString().split(' ')[0] + '.' + String(now.getMilliseconds()).padStart(3, '0');

      let msgClass = 'silverfox-log-msg';
      if (type === 'success') msgClass += ' silverfox-log-msg-success';
      if (type === 'error') msgClass += ' silverfox-log-msg-error';

      const entry = el('div', { className: 'silverfox-log-entry' }, [
        el('span', { className: 'silverfox-log-time' }, [`[${timeStr}]`]),
        el('span', { className: msgClass }, [detailText])
      ]);

      logsEl.appendChild(entry);
      logsEl.scrollTop = logsEl.scrollHeight;
    }
  }

  /**
   * Identifies whether an element is a native Chrome Web Store share button.
   */
  function isShareButton(button) {
    if (!button) return false;
    const aria = (button.getAttribute('aria-label') || '').toLowerCase();
    const text = (button.textContent || '').trim().toLowerCase();
    const title = (button.getAttribute('title') || '').toLowerCase();
    if (aria.includes('share') || text === 'share' || title.includes('share')) return true;
    if (button.querySelector('[aria-label*="share" i], svg[class*="share" i]')) return true;
    return false;
  }

  /**
   * Hides native share buttons adjacent to the install button.
   */
  function hideAdjacentShareButton(button) {
    const container = button.closest('.kgmDH, .OdjmDb') || button.parentElement;
    if (container) {
      const shareBtns = container.querySelectorAll('button[aria-label*="share" i], [aria-label="Share"]');
      shareBtns.forEach(b => {
        b.classList.add('silverfox-hide-share');
        b.style.display = 'none';
      });
      if (container.parentElement) {
        const siblingShare = container.parentElement.querySelectorAll('button[aria-label*="share" i], [aria-label="Share"]');
        siblingShare.forEach(b => {
          b.classList.add('silverfox-hide-share');
          b.style.display = 'none';
        });
      }
    }
  }

  /**
   * Applies compatibility report styling to a managed install button.
   */
  function applyEvaluationToButton(button, report) {
    if (!button || !report) return;
    if (button.dataset.silverfoxState === 'loading' || button.dataset.silverfoxState === 'converted') {
      return;
    }
    const labelSpan = button.querySelector('span[jsname="V67aGc"], span.UywwFc-vQzf8d') || button;
    if (!report.compatible) {
      button.classList.remove('silverfox-active-btn');
      button.classList.add('silverfox-incompatible-btn');
      labelSpan.textContent = 'Add to Firefox [Incompatible]';
    } else {
      button.classList.remove('silverfox-incompatible-btn');
      button.classList.add('silverfox-active-btn');
      labelSpan.textContent = 'Add to Firefox';
    }
  }

  /**
   * Attaches the capture-phase click dispatcher to a managed or fallback button once.
   */
  function bindButtonClickListener(button) {
    if (button.dataset.silverfoxListenerBound === 'true') return;
    button.dataset.silverfoxListenerBound = 'true';
    button.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (button.dataset.silverfoxState === 'loading') {
        return;
      }
      const activeExtId = currentExtensionId || button.dataset.silverfoxExtId;
      if (button.dataset.silverfoxState === 'converted') {
        openAddonLoader(
          button.dataset.silverfoxFilename,
          button.dataset.silverfoxName,
          button.dataset.silverfoxExtId || activeExtId
        );
        return;
      }
      if (cachedEvaluation && !cachedEvaluation.compatible) {
        showIncompatibleModal(cachedEvaluation);
        return;
      }
      if (activeExtId) {
        handleInstallClick(button, activeExtId);
      }
    }, true);
  }

  /**
   * Transforms the native "Add to Chrome" button into an active "Add to Firefox" button.
   */
  function transformButton(button, extensionId) {
    if (!button || isShareButton(button)) {
      return false;
    }

    if (button.dataset.silverfoxManaged === 'true') {
      if (button.dataset.silverfoxExtId === extensionId) {
        return false;
      }
      // Button node reused across SPA navigation: reset state for new extension
      delete button.dataset.silverfoxState;
      delete button.dataset.silverfoxFilename;
      delete button.dataset.silverfoxName;
      button.classList.remove('silverfox-loading-btn', 'silverfox-incompatible-btn');
    }

    button.dataset.silverfoxManaged = 'true';
    button.dataset.silverfoxExtId = extensionId;
    button.removeAttribute('disabled');
    button.removeAttribute('aria-describedby');

    button.classList.add('silverfox-active-btn');
    button.classList.remove('silverfox-incompatible-btn');

    // Remove or suppress any icon inside the button (e.g. share icon or Chrome logo)
    const icons = button.querySelectorAll('svg, i, .UywwFc-kSE9Ce, [aria-hidden="true"]');
    icons.forEach(ic => {
      ic.style.display = 'none';
    });

    const labelSpan = button.querySelector('span[jsname="V67aGc"], span.UywwFc-vQzf8d') || button;
    labelSpan.textContent = 'Add to Firefox';

    if (cachedEvaluation) {
      applyEvaluationToButton(button, cachedEvaluation);
    }

    bindButtonClickListener(button);
    hideAdjacentShareButton(button);

    return true;
  }

  /**
   * Searches the DOM for the install button and applies transformation.
   */
  function scanAndApply(extensionId) {
    // 1. Query primary install container buttons first (Chrome Web Store & Microsoft Edge Add-ons)
    const primaryButtons = document.querySelectorAll(
      '.kgmDH button, .OdjmDb button, button[jscontroller="O626Fe"], button[id^="getOrRemoveButton"]'
    );
    for (const btn of primaryButtons) {
      if (isShareButton(btn)) continue;
      if (transformButton(btn, extensionId)) {
        managedButton = btn;
        return;
      }
    }

    // 2. Fallback text-based search for Chrome or Edge store install buttons
    const searchScope = IS_EDGE_STORE ? (document.querySelector('main') || document) : document;
    const allButtons = searchScope.querySelectorAll('button, [role="button"]');
    for (const b of allButtons) {
      if (isShareButton(b)) continue;
      const text = (b.textContent || '').trim();
      const aria = (b.getAttribute('aria-label') || '').trim();
      const matchesChrome = (
        text.includes('Add to Chrome') || text.includes('Available on Chrome') ||
        aria.includes('Add to Chrome') || aria.includes('Available on Chrome')
      );
      const matchesEdge = IS_EDGE_STORE && (
        text === 'Get' ||
        /^Get\s+/i.test(aria) && !/microsoft edge/i.test(aria)
      );
      if (matchesChrome || matchesEdge) {
        if (transformButton(b, extensionId)) {
          managedButton = b;
          return;
        }
      }
    }

    // 3. Fallback container injection if element not yet rendered
    const container = document.querySelector('.kgmDH, .OdjmDb');
    if (container && !container.querySelector('button.silverfox-active-btn, button.silverfox-incompatible-btn')) {
      const existingBtn = container.querySelector('button');
      if (existingBtn && !isShareButton(existingBtn)) {
        if (transformButton(existingBtn, extensionId)) {
          managedButton = existingBtn;
          return;
        }
      } else if (!existingBtn) {
        let root = document.getElementById('silverfox-root');
        if (!root) {
          const fallbackBtn = el('button', {
            className: 'silverfox-active-btn',
            id: 'silverfox-fallback-btn',
            'data-silverfox-managed': 'true',
            'data-silverfox-ext-id': extensionId
          }, [el('span', {}, ['Add to Firefox'])]);

          if (cachedEvaluation) {
            applyEvaluationToButton(fallbackBtn, cachedEvaluation);
          }
          bindButtonClickListener(fallbackBtn);

          root = el('div', { id: 'silverfox-root' }, [fallbackBtn]);
          container.appendChild(root);
          managedButton = fallbackBtn;
        }
      }
    }
  }

  /**
   * Renders a compact readiness indicator and optional official Mozilla Add-ons link near the install button.
   */
  function renderReadinessMeta(button, report, amoAddon) {
    if (!button || !report) return;
    const hostContainer = button.closest('.kgmDH, .OdjmDb') || button.parentElement;
    if (!hostContainer || !hostContainer.parentElement) return;

    let row = document.getElementById('silverfox-readiness-row');
    if (!row) {
      row = el('div', { id: 'silverfox-readiness-row', className: 'silverfox-readiness-row' });
      hostContainer.insertAdjacentElement('afterend', row);
    }
    row.textContent = '';

    const warnCount = Array.isArray(report.warnings) ? report.warnings.length : 0;
    let tagText = 'Firefox ready';
    let tagClass = 'silverfox-readiness-tag';
    if (!report.compatible) {
      tagText = `Requires override: ${report.blockers?.[0]?.title || 'Unsupported API'}`;
      tagClass += ' silverfox-readiness-tag-warn';
    } else if (warnCount > 0) {
      tagText = `Firefox ready (${warnCount} API shim${warnCount === 1 ? '' : 's'})`;
    }
    row.appendChild(el('span', { className: tagClass }, [tagText]));

    if (amoAddon && amoAddon.url) {
      row.appendChild(el('a', {
        href: amoAddon.url,
        target: '_blank',
        rel: 'noopener noreferrer',
        className: 'silverfox-amo-link'
      }, ['Official Firefox add-on available']));
    }
  }

  /**
   * Queries background service for compatibility analysis (non-blocking, SPA-safe).
   */
  async function runCompatibilityCheck(extensionId) {
    const reqSeq = ++checkRequestSeq;
    isChecking = true;
    try {
      const response = await browser.runtime.sendMessage({
        action: 'checkCompatibility',
        extensionId,
        store: STORE_KIND
      });

      if (reqSeq !== checkRequestSeq || extensionId !== currentExtensionId) {
        return;
      }

      isChecking = false;
      if (response && response.success && response.report) {
        cachedEvaluation = response.report;
        cachedAmoAddon = response.amoAddon || null;
        const buttons = document.querySelectorAll('[data-silverfox-managed="true"]');
        for (const btn of buttons) {
          applyEvaluationToButton(btn, cachedEvaluation);
          renderReadinessMeta(btn, cachedEvaluation, cachedAmoAddon);
        }
      }
    } catch (_) {
      if (reqSeq === checkRequestSeq) {
        isChecking = false;
      }
    }
  }

  /**
   * Handles user clicking the active "Add to Firefox" button.
   * Converts package and directly opens the screen where the user points to the file.
   * Uses a persistent Port connection to keep the background event page alive and stream live progress.
   */
  async function handleInstallClick(button, extensionId, extraOptions = {}) {
    const labelSpan = button.querySelector('span[jsname="V67aGc"], span.UywwFc-vQzf8d') || button;
    const originalLabel = (labelSpan.textContent || '').trim() || 'Add to Firefox';
    button.dataset.silverfoxState = 'loading';
    button.classList.add('silverfox-loading-btn');
    labelSpan.textContent = 'Translating';

    const convSection = getOrCreateConversionSection();
    convSection.scrollIntoView({ behavior: 'smooth', block: 'start' });

    updateConversionProgress(
      5,
      `Connecting to ${IS_EDGE_STORE ? 'Microsoft Edge' : 'Chrome'} update server`,
      `Initiated fetch for extension ID: ${extensionId}`
    );

    const pageTitle = document.querySelector('h1')?.textContent?.trim() || '';
    const reqOptions = { name: pageTitle, store: STORE_KIND, ...extraOptions };

    // Communicate via long-lived Port to stream real progress and keep the background script alive
    const executeConversion = () => {
      return new Promise((resolve, reject) => {
        let port = null;
        let completed = false;

        try {
          if (typeof browser !== 'undefined' && browser.runtime && browser.runtime.connect) {
            port = browser.runtime.connect({ name: 'silverfox-convert' });
          }
        } catch (_) {
          port = null;
        }

        if (port) {
          port.onMessage.addListener((msg) => {
            if (msg.type === 'progress') {
              updateConversionProgress(msg.percent || 50, msg.message, msg.message);
            } else if (msg.type === 'result') {
              completed = true;
              try { port.disconnect(); } catch (_) {}
              resolve(msg);
            }
          });

          port.onDisconnect.addListener(() => {
            if (!completed) {
              const err = browser.runtime.lastError;
              const errMsg = (err && err.message)
                ? err.message
                : 'Connection to background service closed unexpectedly. If you recently updated the extension, please refresh this tab.';
              reject(new Error(errMsg));
            }
          });

          port.postMessage({
            action: 'convertAndDownload',
            extensionId,
            options: reqOptions
          });
        } else {
          // Fallback to one-shot sendMessage if port connection cannot be made
          browser.runtime.sendMessage({
            action: 'convertAndDownload',
            extensionId,
            options: reqOptions
          }).then(resolve).catch(reject);
        }
      });
    };

    try {
      const response = await executeConversion();

      if (!response.success) {
        delete button.dataset.silverfoxState;
        if (!response.compatible && response.report) {
          updateConversionProgress(100, 'Conversion halted due to platform incompatibility', 'Fatal blocker detected: ' + (response.report.blockers[0]?.title || 'Unsupported API'), 'error');
          showIncompatibleModal(response.report);
          button.classList.remove('silverfox-loading-btn');
          button.classList.add('silverfox-incompatible-btn');
          labelSpan.textContent = 'Add to Firefox [Incompatible]';
          return;
        }
        throw new Error(response.error || 'Conversion failed');
      }

      const displayName = (response.name && !response.name.startsWith('__MSG_'))
        ? response.name
        : (pageTitle || 'Extension');

      // Update in-page progress banner
      updateConversionProgress(
        100,
        `Conversion complete. Package saved as ${response.filename}`,
        `Successfully translated "${displayName}" v${response.version}. Injected Gecko ID: ${response.geckoId}. Ready to load in Firefox.`,
        'success'
      );

      // Present clean in-page action bar above Overview
      const nextSteps = document.getElementById('sf-conversion-next-steps');
      const guideText = document.getElementById('sf-conv-guide-text');
      if (nextSteps && guideText) {
        guideText.textContent = '';
        if (response.nativeInstalled) {
          guideText.append(
            document.createTextNode('Installed directly into Firefox profile ('),
            el('code', {}, [response.nativeInstallPath || response.geckoId || 'extensions']),
            document.createTextNode('). Restart Firefox to activate permanently, or click '),
            el('strong', {}, ['Run instantly (JIT)']),
            document.createTextNode(' to use now.')
          );
        } else {
          guideText.append(
            document.createTextNode('Package downloaded to '),
            el('code', {}, ['Downloads/' + (response.filename || 'extension.xpi')]),
            document.createTextNode('. Click '),
            el('strong', {}, ['Open add-on loader']),
            document.createTextNode(' or '),
            el('strong', {}, ['Run instantly (JIT)']),
            document.createTextNode(' to start without restarting.')
          );
        }
        nextSteps.style.display = 'flex';
      }

      // Save conversion details for loader
      lastConversionDetails = {
        filename: response.filename,
        name: displayName,
        id: extensionId
      };

      // Transform the in-page button to a direct shortcut to the loader tab
      button.dataset.silverfoxState = 'converted';
      button.dataset.silverfoxFilename = response.filename || '';
      button.dataset.silverfoxName = displayName;
      button.dataset.silverfoxExtId = extensionId;
      button.classList.remove('silverfox-loading-btn');
      button.classList.add('silverfox-active-btn');
      labelSpan.textContent = 'Open add-on loader';
    } catch (err) {
      delete button.dataset.silverfoxState;
      console.error('[Silverfox] Install error:', err);
      let errMsg = err.message || 'Conversion failed';
      if (errMsg.includes('Receiving end does not exist') || errMsg.includes('closed unexpectedly')) {
        errMsg = 'Extension background service disconnected. Please reload this store page and try again.';
      }
      updateConversionProgress(0, `Conversion failed: ${errMsg}`, errMsg, 'error');
      button.classList.remove('silverfox-loading-btn');
      labelSpan.textContent = originalLabel || 'Add to Firefox';
    }
  }

  /**
   * Native Top-Layer Modal Dialog Factory (Used for Incompatible Platform Blockers)
   */
  function showModal({ title, bodyChildren, footerChildren }) {
    let dialog = document.getElementById('silverfox-dialog');
    if (dialog) {
      try { if (dialog.open) dialog.close(); } catch (_) {}
      dialog.remove();
    }

    const closeBtn = el('button', { type: 'button', className: 'silverfox-modal-close-btn', 'aria-label': 'Close' }, ['Close']);
    dialog = el('dialog', {
      id: 'silverfox-dialog',
      className: 'silverfox-modal',
      closedby: 'any',
      'aria-labelledby': 'sf-modal-title'
    }, [
      el('div', { className: 'silverfox-modal-header' }, [
        el('h1', { className: 'silverfox-modal-title', id: 'sf-modal-title' }, [title]),
        closeBtn
      ]),
      el('div', { className: 'silverfox-modal-body' }, bodyChildren),
      el('div', { className: 'silverfox-modal-footer' }, footerChildren)
    ]);

    document.body.appendChild(dialog);

    const closeModal = () => {
      if (dialog.open) {
        dialog.close();
      }
    };
    dialog.addEventListener('close', () => {
      dialog.returnValue = '';
    });
    closeBtn.onclick = closeModal;

    // Fallback light-dismiss where HTMLDialogElement.prototype.closedBy is not supported
    if (typeof HTMLDialogElement !== 'undefined' && !('closedBy' in HTMLDialogElement.prototype)) {
      const outside = (e) => {
        const r = dialog.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      let pressedOutside = false;
      dialog.addEventListener('pointerdown', (e) => { pressedOutside = outside(e); });
      dialog.addEventListener('pointerup', (e) => { if (pressedOutside && outside(e)) closeModal(); });
    }

    dialog.showModal();
    return closeModal;
  }

  /**
   * Diagnostic Modal for Incompatible Extensions (Fatal Chrome Blockers)
   */
  function showIncompatibleModal(report) {
    const pageTitle = document.querySelector('h1')?.textContent?.trim() || '';
    let extName = report.name;
    if (!extName || extName.startsWith('__MSG_')) {
      extName = pageTitle || 'This Chrome Extension';
    }
    const blockers = report.blockers || [];

    const blockerNodes = blockers.length > 0
      ? blockers.map(b => el('div', { className: 'silverfox-blocker-card' }, [
          el('div', { className: 'silverfox-blocker-title' }, [b.title || 'Platform Blocker']),
          el('div', { className: 'silverfox-blocker-desc' }, [b.reason || 'Unsupported API']),
          b.recommendation ? el('div', { className: 'silverfox-blocker-rec' }, [`Recommendation: ${b.recommendation}`]) : null
        ].filter(Boolean)))
      : [el('div', { className: 'silverfox-blocker-card' }, [
          el('div', { className: 'silverfox-blocker-desc' }, ['Platform incompatibility detected.'])
        ])];

    const amoSearchUrl = (cachedAmoAddon && cachedAmoAddon.url)
      ? cachedAmoAddon.url
      : `https://addons.mozilla.org/firefox/search/?q=${encodeURIComponent(extName)}`;
    const amoBtnLabel = (cachedAmoAddon && cachedAmoAddon.url)
      ? 'Open official Firefox add-on'
      : 'Search Firefox add-ons';

    const convertAnywayBtn = el('button', { type: 'button', className: 'silverfox-btn-secondary' }, ['Convert anyway']);
    const dismissBtn = el('button', { type: 'button', className: 'silverfox-btn-secondary', autofocus: true }, ['Dismiss']);
    const closeModal = showModal({
      title: 'Translation blocked',
      bodyChildren: [
        el('div', { className: 'silverfox-badge silverfox-badge-warning' }, [
          el('span', {}, ['Incompatible with Firefox WebExtensions'])
        ]),
        el('p', {}, [
          el('strong', {}, [extName]),
          document.createTextNode(' relies on Chrome APIs without a direct Firefox equivalent:')
        ]),
        el('div', { className: 'silverfox-blocker-list' }, blockerNodes),
        el('p', { className: 'silverfox-modal-note' }, [
          document.createTextNode('Media capture and low-level debugging features will not work in Firefox. You can check Mozilla Add-ons or convert anyway with unsupported permissions stripped.')
        ])
      ],
      footerChildren: [
        el('a', {
          href: amoSearchUrl,
          target: '_blank',
          rel: 'noopener noreferrer',
          className: 'silverfox-action-btn-primary'
        }, [amoBtnLabel]),
        convertAnywayBtn,
        dismissBtn
      ]
    });
    convertAnywayBtn.onclick = () => {
      closeModal();
      const targetBtn = managedButton || document.querySelector('[data-silverfox-managed="true"]');
      const extId = currentExtensionId || (targetBtn && targetBtn.dataset.silverfoxExtId);
      if (targetBtn && extId) {
        handleInstallClick(targetBtn, extId, { force: true });
      }
    };
    dismissBtn.onclick = closeModal;
  }

  let lastPromoSweepMs = 0;

  /**
   * Removes any "Switch to Chrome to install extensions and themes" promo banners, dialogs, and notices.
   * Throttled so frequent hover/scroll DOM mutations do not repeatedly serialize page subtrees.
   */
  function suppressSwitchToChromeBanners(force = false) {
    const now = Date.now();
    if (!force && now - lastPromoSweepMs < 500) return;
    lastPromoSweepMs = now;

    const candidates = document.querySelectorAll(
      '[aria-label*="Switch to Chrome" i], [aria-label*="Install Chrome" i], [aria-label="Info"], [role="dialog"], [role="alert"], aside'
    );

    for (const node of candidates) {
      if (node.classList.contains('silverfox-hide-promo')) continue;
      if (node.dataset?.silverfoxManaged === 'true' || node.id?.startsWith('silverfox-')) continue;

      const text = (node.textContent || '').trim().toLowerCase();
      // Promo banners have short, self-contained text; skip huge ancestor containers
      if (!text || text.length > 320) continue;

      if (
        text.includes('switch to chrome') ||
        text.includes('use chrome to install') ||
        text.includes('to install extensions, switch to chrome') ||
        text.includes("to install add-ons, you'll need the new microsoft edge") ||
        text.includes('switch to microsoft edge') ||
        (text.includes('chrome') && text.includes('install extensions') && text.includes('themes'))
      ) {
        const container = node.closest('[role="dialog"], [role="alert"], [aria-label="Info"], aside') || node;
        // Never hide an ancestor that wraps main content, headings, or our managed install button
        if (
          container === document.body ||
          container === document.documentElement ||
          container.querySelector('main, h1, [data-silverfox-managed="true"], #silverfox-conversion-section')
        ) {
          continue;
        }
        container.classList.add('silverfox-hide-promo');
        container.style.setProperty('display', 'none', 'important');
        container.setAttribute('aria-hidden', 'true');
      }
    }
  }

  /**
   * Main page router & scanner loop.
   */
  function checkPage() {
    suppressSwitchToChromeBanners();

    const extId = getExtensionIdFromUrl();
    if (!extId) {
      if (currentExtensionId !== null) {
        currentExtensionId = null;
        checkRequestSeq++;
        isChecking = false;
        cachedEvaluation = null;
      }
      managedButton = null;
      return;
    }

    if (extId !== currentExtensionId) {
      currentExtensionId = extId;
      checkRequestSeq++;
      isChecking = false;
      cachedEvaluation = null;
      cachedAmoAddon = null;
      managedButton = null;
      const oldConv = document.getElementById('silverfox-conversion-section');
      if (oldConv) oldConv.remove();
      const oldMeta = document.getElementById('silverfox-readiness-row');
      if (oldMeta) oldMeta.remove();
    }

    if (!cachedEvaluation && !isChecking) {
      runCompatibilityCheck(extId);
    }

    if (
      managedButton &&
      managedButton.isConnected &&
      managedButton.dataset.silverfoxManaged === 'true' &&
      managedButton.dataset.silverfoxExtId === extId
    ) {
      return;
    }

    scanAndApply(extId);
  }

  function scheduleCheck() {
    if (scheduledFrame) return;
    scheduledFrame = requestAnimationFrame(() => {
      scheduledFrame = null;
      checkPage();
    });
  }

  function isOwnMutation(record) {
    const t = record.target;
    if (!t || t.nodeType !== 1) return false;
    return !!(t.closest && t.closest('#silverfox-conversion-section, #silverfox-dialog, #silverfox-readiness-row'));
  }

  // 1. Initial check
  checkPage();

  // 2. Coalescing MutationObserver via requestAnimationFrame (ignores Silverfox's own progress log updates)
  const observer = new MutationObserver((mutations) => {
    for (let i = 0; i < mutations.length; i++) {
      if (!isOwnMutation(mutations[i])) {
        scheduleCheck();
        return;
      }
    }
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });

  // 3. Navigation change listeners for SPAs
  window.addEventListener('popstate', scheduleCheck);

  // 4. Low-frequency fallback interval (1000ms) only active on detail pages when button is unattached
  fallbackTimer = setInterval(() => {
    if (getExtensionIdFromUrl() && (!managedButton || !managedButton.isConnected)) {
      checkPage();
    }
  }, 1000);

  window.addEventListener('beforeunload', () => {
    if (fallbackTimer) clearInterval(fallbackTimer);
    if (scheduledFrame) cancelAnimationFrame(scheduledFrame);
    observer.disconnect();
  });

  console.info(`[Silverfox] Content script active on ${IS_EDGE_STORE ? 'Microsoft Edge Add-ons' : 'Chrome Web Store'}.`);
})();
