(function (boot) {
  'use strict';
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (window.location && String(window.location.href || '').startsWith('plugin://swarm--')) return;

  try {
    if (typeof window.__ag_prism_addons_cleanup === 'function') {
      window.__ag_prism_addons_cleanup();
    }
  } catch {}
  window.__ag_prism_addons_cleanup = null;

  const STYLE_ID = 'ag-prism-addons-style';
  const cfg = boot && typeof boot === 'object' ? boot : {};
  const enabled = cfg.enabled !== false;
  const addons = Object.assign(
    {
      sidebarHoverPeek: true,
      collapsedUnreadBadge: true,
      conversationPreviews: true,
      sidebarDateGroups: true,
      suggesterPersist: true,
      doubleEscStop: true,
      inlineMessageEdit: true,
      autoChineseTitles: true,
      quoteAutoFocus: true,
      sideQuestionBadge: true
    },
    cfg.addons && typeof cfg.addons === 'object' ? cfg.addons : {}
  );

  window.__ag_prism_addons_state = {
    version: cfg.version || '1.0.0',
    enabled,
    addons
  };

  const prevStyle = document.getElementById(STYLE_ID);
  if (!enabled) {
    if (prevStyle) prevStyle.remove();
    return;
  }

  let styleEl = prevStyle;
  if (!styleEl) {
    styleEl = document.createElement('style');
    styleEl.id = STYLE_ID;
    (document.head || document.documentElement).appendChild(styleEl);
  }
  if (typeof cfg.cssText === 'string' && styleEl.textContent !== cfg.cssText) {
    styleEl.textContent = cfg.cssText;
  }

  const myGen = (window.__ag_prism_addons_gen = (window.__ag_prism_addons_gen || 0) + 1);
  let disposed = false;
  const isAlive = () => !disposed && window.__ag_prism_addons_gen === myGen;

  const cleanupFns = [];
  const sqParentStateMap = new Map(); // parentCid -> 'running' | 'unread'
  let onSqParentStateChange = null;
  let sharedForkMeta = { childMap: new Map(), parentMap: new Map() };
  window.__ag_prism_addons_cleanup = () => {
    disposed = true;
    sqParentStateMap.clear();
    onSqParentStateChange = null;
    sharedForkMeta = { childMap: new Map(), parentMap: new Map() };
    for (let i = cleanupFns.length - 1; i >= 0; i--) {
      try { cleanupFns[i](); } catch {}
    }
    cleanupFns.length = 0;
    try { document.getElementById(STYLE_ID)?.remove(); } catch {}
  };

  /* ------------------------------------------------------------------ *
   * 1. Collapsed Sidebar Hover Peek                                    *
   * ------------------------------------------------------------------ */
  function mountSidebarHoverPeek() {
    const SPLIT_SEL = '[data-testid="sidebar-split"]';
    const TOGGLE_SEL = '[data-testid="sidebar-toggle"]';
    const SIDEBAR_CONTENT_SEL =
      '[data-testid="sidebar-navigation-items"], [data-testid="new-conversation-button"], [data-testid="conversation-list-sidebar"], [data-testid="settings-button"]';

    const ac = new AbortController();
    const sig = { signal: ac.signal };
    const passiveSig = { signal: ac.signal, passive: true };

    let host = null;
    let toggle = null;
    let showTimer = null;
    let hideTimer = null;
    let parkTimer = null;
    let animClearTimer = null;
    let peekRaf = 0;
    let suppressShowUntil = 0;
    let waitingForLeaveAfterCollapse = false;
    let waitingForLeaveUntil = 0;
    let syncRaf = 0;
    let prevExpanded = null;

    const isToggleVisible = (el) => {
      if (!el || !el.isConnected) return false;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const cs = getComputedStyle(el);
      return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0';
    };

    const findPrimaryToggle = () => {
      const list = [...document.querySelectorAll(TOGGLE_SEL)];
      if (!list.length) return null;
      return list.find((el) => !el.closest(SPLIT_SEL) && isToggleVisible(el)) || list.find(isToggleVisible) || list[0];
    };

    const findSidebarHost = () => {
      const splitFirst = document.querySelector(SPLIT_SEL)?.firstElementChild;
      if (splitFirst?.querySelector(SIDEBAR_CONTENT_SEL)) return splitFirst;
      const anchor = document.querySelector(SIDEBAR_CONTENT_SEL);
      let cur = anchor;
      while (cur && cur !== document.body && cur !== document.documentElement) {
        const p = cur.parentElement;
        if (
          p &&
          p.firstElementChild === cur &&
          p.children.length >= 2 &&
          (p.classList.contains('flex') || p.matches('.agy-inset-shell > div'))
        ) {
          const pr = p.getBoundingClientRect();
          const cr = cur.getBoundingClientRect();
          if (pr.width >= Math.max(500, window.innerWidth * 0.7) && cr.height >= window.innerHeight * 0.6) {
            return cur;
          }
        }
        cur = p;
      }
      return null;
    };

    const isCollapsed = () => {
      if (toggle?.isConnected && isToggleVisible(toggle)) {
        const exp = toggle.getAttribute('aria-expanded');
        if (exp === 'false') return true;
        if (exp === 'true') return false;
      }
      return Boolean(host?.isConnected && host.getBoundingClientRect().width <= 1);
    };
    const isPeeking = () => Boolean(host?.getAttribute('data-ag-pa-peek') === 'true');
    const hasOpenPortalMenu = () => {
      const els = document.querySelectorAll('[role="menu"], [role="listbox"]');
      for (let i = 0; i < els.length; i++) {
        const r = els[i].getBoundingClientRect();
        if (r.width > 0 && r.height > 0) return true;
      }
      return false;
    };
    const isInsidePortal = (t) => Boolean(t?.closest?.('[role="menu"], [role="listbox"], [role="dialog"], [data-base-ui-portal]'));

    const clearTimers = () => {
      clearTimeout(showTimer);
      clearTimeout(hideTimer);
      clearTimeout(animClearTimer);
      showTimer = null;
      hideTimer = null;
      animClearTimer = null;
    };

    const hidePeek = (instant = false) => {
      const immediate = instant === true;
      const wasPeeking = isPeeking();
      clearTimers();
      if (peekRaf) {
        cancelAnimationFrame(peekRaf);
        peekRaf = 0;
      }
      host?.removeAttribute('data-ag-pa-peek');
      if (!host) return;
      if (immediate || !wasPeeking) {
        host.removeAttribute('data-ag-pa-anim');
      } else {
        host.setAttribute('data-ag-pa-anim', 'true');
        animClearTimer = setTimeout(() => {
          animClearTimer = null;
          if (host && !isPeeking()) {
            host.removeAttribute('data-ag-pa-anim');
          }
        }, 240);
      }
    };

    const hasVisibleDialog = () => {
      const dlgs = document.querySelectorAll('[role="dialog"], [role="alertdialog"]');
      for (let i = 0; i < dlgs.length; i++) {
        const el = dlgs[i];
        if (el.getAttribute('aria-hidden') === 'true') continue;
        if (el.closest('.agy-toast, .toast-root, [data-sonner-toast]')) continue;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') continue;
        return true;
      }
      return false;
    };

    const isBrowserHoleActive = () => {
      const b = document.body;
      return Boolean(
        b &&
          (b.getAttribute('data-has-browser-hole') === 'true' ||
            b.getAttribute('data-has-drawer-browser-hole') === 'true')
      );
    };

    const getBrowserHoleLeftX = () => {
      if (!isBrowserHoleActive()) return 0;
      const els = document.querySelectorAll('[data-has-browser-hole="true"]');
      let maxLeft = 0;
      for (let i = 0; i < els.length; i++) {
        const el = els[i];
        if (el === document.documentElement || el === document.body) continue;
        const r = el.getBoundingClientRect();
        if (r.width > 100 && r.height > 100 && r.left > maxLeft) {
          maxLeft = Math.floor(r.left);
        }
      }
      return maxLeft;
    };

    const syncPeekMaxWidth = () => {
      if (!host) return;
      const holeLeft = getBrowserHoleLeftX();
      if (holeLeft >= 240) {
        host.style.setProperty('--ag-pa-peek-max-w', `${holeLeft - 2}px`);
      } else {
        host.style.removeProperty('--ag-pa-peek-max-w');
      }
    };

    const showPeek = () => {
      if (!host || !isCollapsed()) return;
      if (hasVisibleDialog()) return;
      clearTimers();
      syncPeekMaxWidth();
      if (host.getAttribute('data-ag-pa-collapsed') !== 'true') {
        host.setAttribute('data-ag-pa-collapsed', 'true');
        if (peekRaf) cancelAnimationFrame(peekRaf);
        peekRaf = requestAnimationFrame(() => {
          peekRaf = 0;
          if (host && isCollapsed() && !hasVisibleDialog()) {
            syncPeekMaxWidth();
            host.setAttribute('data-ag-pa-anim', 'true');
            host.setAttribute('data-ag-pa-peek', 'true');
          }
        });
        return;
      }
      host.setAttribute('data-ag-pa-anim', 'true');
      host.setAttribute('data-ag-pa-peek', 'true');
    };

    const scheduleShow = (delayMs) => {
      if (!host || !isCollapsed() || isPeeking()) return;
      if (waitingForLeaveAfterCollapse && Date.now() < waitingForLeaveUntil) return;
      if (waitingForLeaveAfterCollapse && Date.now() >= waitingForLeaveUntil) {
        waitingForLeaveAfterCollapse = false;
      }
      if (Date.now() < suppressShowUntil) return;
      if (hasVisibleDialog()) return;
      if (showTimer) return;
      showTimer = setTimeout(() => {
        showTimer = null;
        showPeek();
      }, delayMs);
    };

    const scheduleHide = (delayMs = 200) => {
      clearTimeout(showTimer);
      showTimer = null;
      if (!isPeeking() || hideTimer) return;
      hideTimer = setTimeout(() => {
        hideTimer = null;
        hidePeek();
      }, delayMs);
    };

    const parkHost = (retries = 3) => {
      clearTimeout(parkTimer);
      parkTimer = null;
      if (!host || !isCollapsed()) return;
      if (host.getBoundingClientRect().width > 1 && retries > 0) {
        parkTimer = setTimeout(() => parkHost(retries - 1), 100);
        return;
      }
      host.removeAttribute('data-ag-pa-anim');
      host.setAttribute('data-ag-pa-collapsed', 'true');
    };

    const toggleObs = new MutationObserver(() => {
      const nextExp = toggle?.getAttribute('aria-expanded') ?? null;
      if (nextExp === 'false') {
        if (prevExpanded === 'true') {
          waitingForLeaveAfterCollapse = true;
          waitingForLeaveUntil = Date.now() + 900;
          suppressShowUntil = Date.now() + 560;
          hidePeek(true);
          clearTimeout(parkTimer);
          parkTimer = setTimeout(() => parkHost(3), 520);
        } else if (host && host.getAttribute('data-ag-pa-collapsed') !== 'true') {
          host.removeAttribute('data-ag-pa-anim');
          host.setAttribute('data-ag-pa-collapsed', 'true');
        }
      } else {
        clearTimeout(parkTimer);
        parkTimer = null;
        waitingForLeaveAfterCollapse = false;
        waitingForLeaveUntil = 0;
        hidePeek(true);
        host?.removeAttribute('data-ag-pa-collapsed');
      }
      prevExpanded = nextExp;
    });

    const syncRefs = () => {
      const nextHost = findSidebarHost();
      const nextToggle = findPrimaryToggle();
      if (nextHost !== host) {
        clearTimeout(parkTimer);
        parkTimer = null;
        hidePeek(true);
        host?.removeAttribute('data-ag-pa-collapsed');
        host = nextHost;
      }
      if (nextToggle !== toggle) {
        toggleObs.disconnect();
        toggle = nextToggle;
        prevExpanded = toggle?.getAttribute('aria-expanded') ?? null;
        if (toggle) {
          toggleObs.observe(toggle, { attributes: true, attributeFilter: ['aria-expanded'] });
        }
      }
      const collapsedNow = isCollapsed();
      if (host && collapsedNow && host.getAttribute('data-ag-pa-collapsed') !== 'true') {
        host.removeAttribute('data-ag-pa-anim');
        host.setAttribute('data-ag-pa-collapsed', 'true');
      } else if (host && !collapsedNow && host.hasAttribute('data-ag-pa-collapsed')) {
        host.removeAttribute('data-ag-pa-collapsed');
      }
    };

    const mountObs = new MutationObserver(() => {
      if (syncRaf) return;
      syncRaf = requestAnimationFrame(() => {
        syncRaf = 0;
        syncRefs();
      });
    });
    if (document.body) {
      mountObs.observe(document.body, { childList: true, subtree: true });
    }
    syncRefs();

    document.addEventListener(
      'pointermove',
      (e) => {
        if (e.pointerType && e.pointerType !== 'mouse') return;
        if (!host?.isConnected || !toggle?.isConnected || !isToggleVisible(toggle)) syncRefs();
        if (!host || !isCollapsed()) {
          if (isPeeking()) hidePeek(true);
          return;
        }
        const target = e.target instanceof Element ? e.target : null;
        const onToggle = Boolean(toggle && (target === toggle || toggle.contains(target)));
        const onLeftEdge = e.clientX >= 0 && e.clientX <= 12 && e.clientY >= 40;
        if (waitingForLeaveAfterCollapse && ((!onToggle && !onLeftEdge) || Date.now() >= waitingForLeaveUntil)) {
          waitingForLeaveAfterCollapse = false;
          waitingForLeaveUntil = 0;
        }
        if (isPeeking()) {
          const panel = host.firstElementChild;
          const insidePanel = Boolean(panel && target && panel.contains(target));
          const drawerWidth = Math.max(256, Math.round(panel?.offsetWidth || panel?.getBoundingClientRect().width || 439));
          const insideDrawerGeom = e.clientX >= 0 && e.clientX <= drawerWidth + 6 && e.clientY >= 0 && e.clientY <= window.innerHeight;
          if (insideDrawerGeom || insidePanel || onToggle || onLeftEdge || isInsidePortal(target) || hasOpenPortalMenu()) {
            clearTimeout(hideTimer);
            hideTimer = null;
          } else {
            scheduleHide(200);
          }
          return;
        }
        if (e.buttons) {
          clearTimeout(showTimer);
          showTimer = null;
          return;
        }
        if (onLeftEdge) {
          scheduleShow(140);
        } else if (onToggle) {
          scheduleShow(220);
        } else {
          clearTimeout(showTimer);
          showTimer = null;
        }
      },
      passiveSig
    );

    document.addEventListener(
      'pointerdown',
      (e) => {
        const target = e.target instanceof Element ? e.target : null;
        if (toggle && (target === toggle || toggle.contains(target))) {
          waitingForLeaveAfterCollapse = true;
          waitingForLeaveUntil = Date.now() + 900;
          suppressShowUntil = Date.now() + 560;
          hidePeek(true);
          return;
        }
        if (!isPeeking()) return;
        const panel = host?.firstElementChild;
        if (panel && target && panel.contains(target)) return;
        if (isInsidePortal(target)) return;
        hidePeek();
      },
      { signal: ac.signal, capture: true }
    );

    window.addEventListener(
      'click',
      (e) => {
        if (!isPeeking()) return;
        const target = e.target instanceof Element ? e.target : null;
        if (target?.closest?.('.agy-sidebar-row a, [data-testid="new-conversation-button"]')) {
          setTimeout(() => hidePeek(), 30);
        }
      },
      sig
    );

    window.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Escape' && isPeeking()) {
          hidePeek();
        }
      },
      sig
    );
    document.addEventListener(
      'pointerleave',
      (e) => {
        if (isPeeking() && !hasOpenPortalMenu()) {
          scheduleHide(e.clientX <= 4 ? 260 : 200);
        }
      },
      sig
    );
    document.addEventListener(
      'pointerout',
      (e) => {
        if (!isPeeking() || !isBrowserHoleActive() || hasOpenPortalMenu()) return;
        const panel = host?.firstElementChild;
        if (!panel) return;
        if (e.relatedTarget === null && (e.target === panel || panel.contains(e.target))) {
          scheduleHide(220);
        }
      },
      sig
    );
    window.addEventListener('blur', () => hidePeek(true), sig);

    cleanupFns.push(() => {
      if (syncRaf) cancelAnimationFrame(syncRaf);
      if (peekRaf) cancelAnimationFrame(peekRaf);
      clearTimeout(parkTimer);
      syncRaf = 0;
      peekRaf = 0;
      parkTimer = null;
      hidePeek(true);
      host?.removeAttribute('data-ag-pa-anim');
      host?.removeAttribute('data-ag-pa-collapsed');
      ac.abort();
      toggleObs.disconnect();
      mountObs.disconnect();
    });
  }

  /* ------------------------------------------------------------------ *
   * 2. Double-Esc to Stop Running Generation                           *
   * ------------------------------------------------------------------ */
  function mountDoubleEscStop() {
    const DOUBLE_ESC_WINDOW_MS = 900;
    const STOP_BTN_SEL =
      '[data-testid="input-cancel-button"]:not(:disabled), [data-tooltip-id="input-send-button-cancel-tooltip"]:not(:disabled)';
    const OVERLAY_SEL =
      '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], .agy-fastpick, [data-ag-pa-peek="true"], .ag-pa-inline-editor, [data-ag-has-suggestion], .ag-omni-menu';
    const PANE_SEL = '[data-pane-id], [data-testid="side-question-tab-content"], [data-testid="conversation-view"]';
    const ac = new AbortController();

    let lastActivePaneEl = null;
    let armedStopBtn = null;
    let lastEscAt = 0;
    let disarmTimer = null;

    const isVisibleEl = (el) => {
      if (!el || el.hidden) return false;
      if (el.getAttribute('aria-hidden') === 'true') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };

    const resolvePane = (node) => (node && typeof node.closest === 'function' ? node.closest(PANE_SEL) : null);

    const hideEscHint = () => {
      const hint = document.getElementById('ag-pa-esc-hint');
      if (hint) hint.hidden = true;
    };

    const showEscHint = (stopBtn) => {
      if (!document.body) return;
      let hint = document.getElementById('ag-pa-esc-hint');
      if (!hint) {
        hint = document.createElement('div');
        hint.id = 'ag-pa-esc-hint';
        hint.setAttribute('role', 'status');
        hint.textContent = '再按一次 Esc 停止生成';
        hint.hidden = true;
        document.body.appendChild(hint);
      }
      hint.hidden = false;
      try {
        const box = stopBtn.closest('[id="antigravity.agentSidePanelInputBox"]') || stopBtn;
        const rect = box.getBoundingClientRect();
        const vw = window.innerWidth || document.documentElement.clientWidth || 1280;
        const vh = window.innerHeight || document.documentElement.clientHeight || 800;
        const hintRect = hint.getBoundingClientRect();
        const tipW = hintRect.width || 148;
        const left = Math.max(12, Math.min(Math.round(rect.left + rect.width / 2 - tipW / 2), vw - tipW - 12));
        const bottomPx = Math.max(12, Math.round(vh - rect.top + 8));
        hint.style.top = 'auto';
        hint.style.bottom = bottomPx + 'px';
        hint.style.left = left + 'px';
      } catch {}
    };

    const disarmDoubleEsc = () => {
      armedStopBtn = null;
      lastEscAt = 0;
      clearTimeout(disarmTimer);
      disarmTimer = null;
      hideEscHint();
    };

    const hasBlockingOverlay = () => {
      const overlays = document.querySelectorAll(OVERLAY_SEL);
      for (let i = 0; i < overlays.length; i++) {
        if (isVisibleEl(overlays[i])) return true;
      }
      return false;
    };

    const findTargetStopButton = () => {
      const candidates = [];
      const list = document.querySelectorAll(STOP_BTN_SEL);
      for (let i = 0; i < list.length; i++) {
        const btn = list[i];
        if (btn.disabled) continue;
        if (btn.closest('[data-testid="conversation-row-sidebar"]')) continue;
        if (!isVisibleEl(btn)) continue;
        candidates.push(btn);
      }
      if (candidates.length === 0) return null;
      if (candidates.length === 1) return candidates[0];
      const activePane = resolvePane(document.activeElement);
      if (activePane) {
        const hit = candidates.find((b) => activePane.contains(b));
        if (hit) return hit;
      }
      if (lastActivePaneEl) {
        const hit = candidates.find((b) => lastActivePaneEl.contains(b));
        if (hit) return hit;
      }
      return candidates[0];
    };

    window.addEventListener(
      'pointerdown',
      (e) => {
        const p = resolvePane(e.target);
        if (p) lastActivePaneEl = p;
        disarmDoubleEsc();
      },
      { signal: ac.signal, capture: true }
    );

    window.addEventListener(
      'focusin',
      (e) => {
        const p = resolvePane(e.target);
        if (p) lastActivePaneEl = p;
      },
      { signal: ac.signal, capture: true }
    );

    window.addEventListener(
      'keydown',
      (e) => {
        if (!e || e.isComposing || e.repeat || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.defaultPrevented) {
          return;
        }
        if (e.key !== 'Escape') {
          if (armedStopBtn) disarmDoubleEsc();
          return;
        }
        if (hasBlockingOverlay()) {
          disarmDoubleEsc();
          return;
        }
        const stopBtn = findTargetStopButton();
        if (!stopBtn) {
          disarmDoubleEsc();
          return;
        }
        const now = Date.now();
        if (armedStopBtn === stopBtn && now - lastEscAt <= DOUBLE_ESC_WINDOW_MS) {
          disarmDoubleEsc();
          e.preventDefault();
          e.stopPropagation();
          stopBtn.click();
          return;
        }
        disarmDoubleEsc();
        armedStopBtn = stopBtn;
        lastEscAt = now;
        showEscHint(stopBtn);
        disarmTimer = setTimeout(disarmDoubleEsc, DOUBLE_ESC_WINDOW_MS);
      },
      { signal: ac.signal, capture: true }
    );

    cleanupFns.push(() => {
      disarmDoubleEsc();
      ac.abort();
      document.getElementById('ag-pa-esc-hint')?.remove();
    });
  }

  /* ------------------------------------------------------------------ *
   * 3. Inline User Message Editor                                      *
   * ------------------------------------------------------------------ */
  function mountInlineMessageEdit() {
    const PENCIL_SVG =
      '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 1 1 3 3L7 19l-4 1 1-4L16.5 3.5Z"/></svg>';
    const CONFIRM_RE = /^(?:Confirm Undo|确认撤销|Undo to Here|撤销到此处|Confirm|确认)$/i;
    let editRaf = 0;
    let editObserver = null;
    let activeEditorWrap = null;
    let activeStepEl = null;

    const closeActiveEditor = () => {
      if (activeStepEl) {
        try { activeStepEl.removeAttribute('data-ag-pa-editing'); } catch {}
        activeStepEl = null;
      }
      if (activeEditorWrap) {
        try { activeEditorWrap.remove(); } catch {}
        activeEditorWrap = null;
      }
    };

    const waitMs = (ms) => new Promise((r) => setTimeout(r, ms));

    const waitForMatch = (finder, timeoutMs) =>
      new Promise((resolve) => {
        const immediate = finder();
        if (immediate) { resolve(immediate); return; }
        if (!document.body) {
          setTimeout(() => resolve(finder()), timeoutMs);
          return;
        }
        let done = false;
        const finish = (val) => {
          if (done) return;
          done = true;
          clearTimeout(tm);
          try { obs.disconnect(); } catch {}
          resolve(val);
        };
        const obs = new MutationObserver(() => {
          const hit = finder();
          if (hit) finish(hit);
        });
        obs.observe(document.body, { childList: true, subtree: true });
        const tm = setTimeout(() => finish(finder()), timeoutMs);
      });

    const extractStepText = (stepEl) => {
      const contentEl = stepEl.querySelector?.('[data-testid="user-message-content"], .agy-user-bubble');
      return String(contentEl?.innerText ?? contentEl?.textContent ?? '').trim();
    };

    const findPaneRoot = (stepEl) => stepEl?.closest?.('[data-tiling-pane], [data-pane-id]') || document;

    const findComposerEditor = (root) => {
      const scoped =
        root.querySelector?.('[id="antigravity.agentSidePanelInputBox"] [data-lexical-editor="true"], [id="antigravity.agentSidePanelInputBox"] [contenteditable="true"]') ||
        root.querySelector?.('[data-lexical-editor="true"], [contenteditable="true"]');
      if (scoped) return scoped;
      return (
        document.getElementById('antigravity.agentSidePanelInputBox')?.querySelector?.('[data-lexical-editor="true"], [contenteditable="true"]') ||
        document.querySelector?.('[data-lexical-editor="true"]') ||
        null
      );
    };

    const fillComposerAndSend = async (root, nextText) => {
      const editor = findComposerEditor(root);
      if (!editor) return false;
      try { editor.focus?.(); } catch {}
      let inserted = false;
      try {
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(editor);
        sel?.removeAllRanges();
        sel?.addRange(range);
        if (typeof document.execCommand === 'function') {
          document.execCommand('selectAll', false);
          inserted = Boolean(document.execCommand('insertText', false, nextText));
        }
      } catch {}
      if (!inserted) {
        try {
          editor.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertText', data: nextText, bubbles: true, cancelable: true }));
          editor.textContent = nextText;
          editor.dispatchEvent(new Event('input', { bubbles: true }));
        } catch {}
      }
      await waitMs(60);
      const sendBtn = await waitForMatch(
        () =>
          root.querySelector?.('[data-testid="send-button"]:not(:disabled)') ||
          document.querySelector?.('[data-testid="send-button"]:not(:disabled)') ||
          null,
        300
      );
      if (sendBtn && typeof sendBtn.click === 'function') {
        sendBtn.click();
        return true;
      }
      return false;
    };

    const openInlineEditor = (stepEl) => {
      if (!stepEl) return;
      closeActiveEditor();
      const origText = extractStepText(stepEl);
      const paneRoot = findPaneRoot(stepEl);

      const wrap = document.createElement('div');
      wrap.className = 'ag-pa-inline-editor';

      const textarea = document.createElement('textarea');
      textarea.className = 'ag-pa-edit-textarea';
      textarea.setAttribute('aria-label', '编辑消息内容');
      textarea.value = origText;

      const footer = document.createElement('div');
      footer.className = 'ag-pa-edit-footer';

      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'ag-pa-edit-cancel';
      cancelBtn.textContent = '取消';

      const sendBtn = document.createElement('button');
      sendBtn.type = 'button';
      sendBtn.className = 'ag-pa-edit-send';
      sendBtn.textContent = '发送';

      const autoResize = () => {
        textarea.style.height = 'auto';
        const sh = Number(textarea.scrollHeight) || 44;
        textarea.style.height = `${Math.max(44, Math.min(260, sh))}px`;
        sendBtn.disabled = !String(textarea.value || '').trim();
      };

      let submitting = false;
      const submitEdit = async () => {
        if (submitting) return;
        const nextText = String(textarea.value || '').trim();
        if (!nextText) return;
        submitting = true;
        cancelBtn.disabled = true;
        sendBtn.disabled = true;

        const revertBtn = stepEl.querySelector?.('[data-testid="revert-button"]:not(:disabled)');
        if (revertBtn && typeof revertBtn.click === 'function') {
          revertBtn.click();
          const confirmBtn = await waitForMatch(() => {
            const dialogs = document.querySelectorAll('[role="dialog"]');
            for (let i = 0; i < dialogs.length; i++) {
              const btns = dialogs[i].querySelectorAll('button');
              for (let j = 0; j < btns.length; j++) {
                const txt = String(btns[j].textContent || '').trim();
                if (CONFIRM_RE.test(txt)) return btns[j];
              }
            }
            return null;
          }, 450);
          if (confirmBtn && typeof confirmBtn.click === 'function') {
            confirmBtn.click();
            await waitMs(220);
          }
        }

        closeActiveEditor();
        await fillComposerAndSend(paneRoot, nextText);
      };

      cancelBtn.addEventListener('click', closeActiveEditor);
      sendBtn.addEventListener('click', () => { submitEdit(); });
      textarea.addEventListener('input', autoResize);
      textarea.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          closeActiveEditor();
          return;
        }
        if ((e.key === 'Enter' && !e.shiftKey && !e.isComposing) || ((e.metaKey || e.ctrlKey) && e.key === 'Enter')) {
          e.preventDefault();
          e.stopPropagation();
          submitEdit();
        }
      });

      footer.appendChild(cancelBtn);
      footer.appendChild(sendBtn);
      wrap.appendChild(textarea);
      wrap.appendChild(footer);

      stepEl.setAttribute('data-ag-pa-editing', 'true');
      stepEl.appendChild(wrap);
      activeStepEl = stepEl;
      activeEditorWrap = wrap;

      autoResize();
      try {
        textarea.focus();
        const len = textarea.value.length;
        textarea.setSelectionRange(len, len);
      } catch {}
    };

    const syncButtons = () => {
      const steps = document.querySelectorAll('[class*="group/user-input-step"]');
      for (let i = 0; i < steps.length; i++) {
        const step = steps[i];
        const msgEl = step.querySelector('[data-testid="user-message-content"], .agy-user-bubble');
        if (!msgEl) continue;
        const revertBtn = step.querySelector('[data-testid="revert-button"]');
        const copyBtn = [...step.querySelectorAll('button')].find((b) => {
          const lbl = `${b.getAttribute('aria-label') || ''} ${b.getAttribute('data-ag-orig-aria-label') || ''}`;
          return /\bCopy\b|复制/i.test(lbl);
        });
        const actionBar = copyBtn?.parentElement || revertBtn?.parentElement;
        if (!actionBar || actionBar.querySelector('.ag-pa-edit-btn')) continue;

        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'ag-pa-edit-btn';
        editBtn.setAttribute('aria-label', '编辑消息');
        editBtn.setAttribute('title', '编辑消息');
        editBtn.innerHTML = PENCIL_SVG;
        editBtn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          openInlineEditor(step);
        });
        if (revertBtn && revertBtn.parentElement === actionBar) {
          actionBar.insertBefore(editBtn, revertBtn);
        } else {
          actionBar.appendChild(editBtn);
        }
      }
    };

    const scheduleSync = () => {
      if (editRaf) return;
      editRaf = requestAnimationFrame(() => {
        editRaf = 0;
        syncButtons();
      });
    };

    if (document.body) {
      editObserver = new MutationObserver(scheduleSync);
      editObserver.observe(document.body, { childList: true, subtree: true });
    }
    syncButtons();

    cleanupFns.push(() => {
      if (editRaf) cancelAnimationFrame(editRaf);
      editRaf = 0;
      try { editObserver?.disconnect(); } catch {}
      editObserver = null;
      closeActiveEditor();
      document.querySelectorAll('.ag-pa-edit-btn, .ag-pa-inline-editor').forEach((el) => el.remove());
    });
  }

  /* ------------------------------------------------------------------ *
   * Shared Sidebar View Helpers                                        *
   * ------------------------------------------------------------------ */
  const SIDEBAR_STATUS_HEADER_RE =
    /^(?:In Progress|Idle|Needs Attention|Unread|Archived|Running|Waiting|Active|进行中|正在运行|未读|空闲|需要关注|待处理|已归档|运行中)$/i;

  function getSidebarGroupBy(listEl) {
    const scope = listEl || document.querySelector('[data-testid="conversation-list-sidebar"]');
    if (scope) {
      const fk = Object.keys(scope).find((k) => k.startsWith('__reactFiber$'));
      let f = fk ? scope[fk] : null;
      for (let i = 0; i < 15 && f; i++, f = f.return) {
        const gb = f.memoizedProps?.subtitleContext?.groupBy;
        if (typeof gb === 'string' && gb) return gb;
      }
      const secHeaders = scope.querySelectorAll('[data-testid="section-header"][data-section-id^="status-"]');
      if (secHeaders.length > 0) return 'status';
      const headers = scope.querySelectorAll('[data-testid="project-header"]');
      if (headers.length > 0) {
        for (let i = 0; i < headers.length; i++) {
          const lbl = String(headers[i].getAttribute('data-project-label') || headers[i].textContent || '').trim();
          if (SIDEBAR_STATUS_HEADER_RE.test(lbl)) return 'status';
        }
        return 'project';
      }
      const rows = scope.querySelectorAll('.agy-sidebar-row[data-cascade-id], [data-testid="conversation-row-sidebar"][data-cascade-id]');
      for (let i = 0; i < rows.length; i++) {
        if (rows[i].querySelector('[data-project-glyph="folder"]')) return 'status';
      }
    }
    return '';
  }

  function isChronologicalSidebarView(listEl) {
    const gb = getSidebarGroupBy(listEl);
    return gb === 'status' || gb === 'none';
  }

  /* ------------------------------------------------------------------ *
   * 4. Sidebar Status-View 2-Line Conversation Previews                *
   * ------------------------------------------------------------------ */
  function mountConversationPreviews() {
    const previewMap = new Map();
    let syncRaf = 0;
    let pollTimer = null;
    let obs = null;
    let observedTarget = null;
    let scrollerEl = null;
    const ac = new AbortController();

    const isStatusView = () => {
      const listEl = document.querySelector('[data-testid="conversation-list-sidebar"]');
      if (listEl) return isChronologicalSidebarView(listEl);
      const headers = document.querySelectorAll('[data-testid="project-header"]');
      if (headers.length > 0) {
        for (let i = 0; i < headers.length; i++) {
          const lbl = headers[i].getAttribute('data-project-label') || headers[i].textContent || '';
          if (SIDEBAR_STATUS_HEADER_RE.test(lbl.trim())) return true;
        }
        return false;
      }
      const rows = document.querySelectorAll('.agy-sidebar-row[data-cascade-id], [data-testid="conversation-row-sidebar"][data-cascade-id]');
      for (let i = 0; i < rows.length; i++) {
        if (rows[i].querySelector('[data-project-glyph="folder"]')) return true;
      }
      return false;
    };

    let cachedStoreRef = null;
    const findReduxStore = () => {
      try {
        const cached = cachedStoreRef?.deref?.();
        if (cached && typeof cached.getState === 'function') return cached;
      } catch {}
      try {
        const root = document.getElementById('root') || document.body;
        if (!root) return null;
        const rk = Object.keys(root).find((k) => k.startsWith('__reactContainer') || k.startsWith('__reactFiber'));
        if (!rk || !root[rk]) return null;
        const q = [root[rk]];
        let qi = 0;
        while (qi < q.length && qi < 8000) {
          const f = q[qi++];
          if (!f) continue;
          const s = f.memoizedProps?.store || f.memoizedProps?.value?.store;
          if (s && typeof s.getState === 'function') {
            cachedStoreRef = typeof WeakRef === 'function' ? new WeakRef(s) : { deref: () => s };
            return s;
          }
          if (f.child) q.push(f.child);
          if (f.sibling) q.push(f.sibling);
        }
      } catch {}
      return null;
    };

    const getFolderLabelForCascade = (cid) => {
      if (!cid) return '';
      const st = findReduxStore();
      if (!st) return '';
      try {
        const state = st.getState();
        const sum = state?.trajectorySummaries?.summaries?.[cid];
        if (!sum) return '';
        const projects = state?.sidebarProjects?.projects || [];
        if (sum.projectId) {
          const p = projects.find((x) => x && x.id === sum.projectId);
          if (p?.name) return String(p.name).trim();
        }
        const ws = Array.isArray(sum.workspaces) ? sum.workspaces[0] : null;
        const rawUri = String(ws?.workspaceFolderAbsoluteUri || '').replace(/\/+$/, '');
        if (!rawUri) return String(ws?.repository?.computedName || '').trim();
        const normUri = (() => {
          try { return decodeURIComponent(rawUri).toLowerCase(); } catch { return rawUri.toLowerCase(); }
        })();
        for (let i = 0; i < projects.length; i++) {
          const p = projects[i];
          const uris = Array.isArray(p?.folderUris) ? p.folderUris : [];
          for (let j = 0; j < uris.length; j++) {
            const nu = (() => {
              const s = String(uris[j] || '').replace(/\/+$/, '');
              try { return decodeURIComponent(s).toLowerCase(); } catch { return s.toLowerCase(); }
            })();
            if (nu && nu === normUri && p.name) return String(p.name).trim();
          }
        }
        const last = rawUri.split('/').pop() || '';
        try { return decodeURIComponent(last).trim(); } catch { return last.trim(); }
      } catch {
        return '';
      }
    };

    const syncPinnedFolderBadge = (row, col, cid) => {
      const existingBadge = col.querySelector(':scope > .ag-pa-pinned-subtext');
      const isPinned = row.getAttribute('data-pinned') === 'true';
      const hasNativeSubtext =
        Boolean((row.getAttribute('data-subtext') || '').trim()) ||
        Boolean(col.querySelector(':scope > span:not(.ag-pa-pinned-subtext) [data-project-glyph="folder"]'));
      if (!isPinned || hasNativeSubtext) {
        if (existingBadge) existingBadge.remove();
        return;
      }
      const label = getFolderLabelForCascade(cid);
      if (!label) {
        if (existingBadge) existingBadge.remove();
        return;
      }
      let badge = existingBadge;
      if (!badge) {
        badge = document.createElement('span');
        badge.className = 'ag-pa-pinned-subtext flex items-center gap-1 w-full min-w-0 text-sm text-left text-muted-foreground select-none';
        const glyph = document.createElement('span');
        glyph.setAttribute('data-project-glyph', 'folder');
        glyph.setAttribute('aria-hidden', 'true');
        const txt = document.createElement('span');
        txt.className = 'min-w-0 truncate';
        badge.appendChild(glyph);
        badge.appendChild(txt);
        const prevEl = col.querySelector(':scope > .ag-pa-preview');
        if (prevEl) col.insertBefore(badge, prevEl);
        else col.appendChild(badge);
      }
      const txtEl = badge.querySelector(':scope > span.truncate') || badge.lastElementChild;
      if (txtEl && txtEl.textContent !== label) txtEl.textContent = label;
    };

    const parseSummaryTimeMs = (ts) => {
      if (!ts) return 0;
      if (typeof ts === 'number') return ts > 1e11 ? ts : ts * 1000;
      if (typeof ts === 'bigint') {
        const n = Number(ts);
        return n > 1e11 ? n : n * 1000;
      }
      if (typeof ts === 'string') {
        const ms = Date.parse(ts);
        return Number.isFinite(ms) ? ms : 0;
      }
      if (typeof ts === 'object' && ts.seconds !== undefined) {
        const s = Number(ts.seconds);
        const ns = Number(ts.nanos || 0);
        return Number.isFinite(s) ? s * 1000 + Math.floor(ns / 1e6) : 0;
      }
      return 0;
    };

    const hashToSlot = (str, mod = 5) => {
      let h = 2166136261;
      for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 16777619);
      }
      return String((Math.abs(h) % mod) + 1);
    };

    const buildForkMetaMap = () => {
      const childMap = new Map(); // cid -> { parentId, rootId, parentTitle, index, total, familySlot }
      const parentMap = new Map(); // parentId -> { rootId, forkCount, familySlot }
      const st = findReduxStore();
      if (!st) return { childMap, parentMap };
      try {
        const sums = st.getState()?.trajectorySummaries?.summaries;
        if (!sums || typeof sums !== 'object') return { childMap, parentMap };
        const findRoot = (cid) => {
          let cur = cid;
          const seen = new Set([cur]);
          for (let d = 0; d < 10; d++) {
            const p = String(sums?.[cur]?.forkParentConversationId || '').trim();
            if (!p || seen.has(p)) break;
            seen.add(p);
            cur = p;
          }
          return cur;
        };
        const byParent = new Map();
        const countByRoot = new Map();
        for (const [cid, sum] of Object.entries(sums)) {
          const parentId = String(sum?.forkParentConversationId || '').trim();
          if (!parentId) continue;
          if (!byParent.has(parentId)) byParent.set(parentId, []);
          byParent.get(parentId).push({
            cid,
            createdMs: parseSummaryTimeMs(sum?.createdTime)
          });
          const rootId = findRoot(cid);
          countByRoot.set(rootId, (countByRoot.get(rootId) || 0) + 1);
        }
        for (const [parentId, list] of byParent.entries()) {
          list.sort((a, b) => (a.createdMs - b.createdMs) || a.cid.localeCompare(b.cid));
          const parentTitle = String(sums?.[parentId]?.summary || '').trim();
          const rootId = findRoot(parentId);
          const familySlot = hashToSlot(rootId, 5);
          const total = list.length;
          parentMap.set(parentId, {
            rootId,
            forkCount: countByRoot.get(rootId) || total,
            familySlot
          });
          for (let i = 0; i < total; i++) {
            childMap.set(list[i].cid, {
              parentId,
              rootId,
              parentTitle,
              index: i + 1,
              total,
              familySlot
            });
          }
        }
      } catch {}
      return { childMap, parentMap };
    };

    const createForkBadgeEl = (extraClass = '') => {
      const badge = document.createElement('span');
      badge.className = extraClass ? `ag-pa-fork-badge ${extraClass}` : 'ag-pa-fork-badge';
      const NS = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(NS, 'svg');
      svg.setAttribute('width', '11');
      svg.setAttribute('height', '11');
      svg.setAttribute('viewBox', '0 0 16 16');
      svg.setAttribute('fill', 'none');
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '1.7');
      svg.setAttribute('stroke-linecap', 'round');
      svg.setAttribute('stroke-linejoin', 'round');
      svg.setAttribute('aria-hidden', 'true');
      const p = document.createElementNS(NS, 'path');
      p.setAttribute('d', 'M5 3.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Zm6 0a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3ZM8 10.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3ZM5 6.5v1c0 1.2 1 2 3 2s3-.8 3-2v-1M8 9.5v1');
      svg.appendChild(p);
      const txt = document.createElement('span');
      badge.appendChild(svg);
      badge.appendChild(txt);
      return badge;
    };

    const updateForkBadgeContent = (badge, childInfo) => {
      const label = childInfo.total > 1 ? `Fork #${childInfo.index}` : 'Fork';
      const slot = childInfo.total > 1 ? String(((childInfo.index - 1) % 5) + 1) : childInfo.familySlot;
      if (badge.getAttribute('data-fork-slot') !== slot) badge.setAttribute('data-fork-slot', slot);
      const txtEl = badge.querySelector(':scope > span');
      if (txtEl && txtEl.textContent !== label) txtEl.textContent = label;
      const tip = childInfo.total > 1
        ? (childInfo.parentTitle ? `分叉 #${childInfo.index}/${childInfo.total} · 来自「${childInfo.parentTitle}」` : `分叉会话 #${childInfo.index}/${childInfo.total}`)
        : (childInfo.parentTitle ? `分叉自「${childInfo.parentTitle}」` : '分叉会话');
      if (badge.getAttribute('title') !== tip) badge.setAttribute('title', tip);
    };

    const syncTitlebarForkBadge = (forkMeta) => {
      let curCid = '';
      try {
        const m = String(window.location?.pathname || '').match(/\/c\/([^/?#]+)/);
        if (m?.[1]) curCid = decodeURIComponent(m[1]);
      } catch {}
      if (!curCid) {
        const selRow = document.querySelector('[data-testid="conversation-row-sidebar"][data-selected="true"]');
        curCid = String(selRow?.getAttribute('data-cascade-id') || '').trim();
      }
      const childInfo = curCid ? forkMeta.childMap.get(curCid) : null;
      const segs = [...document.querySelectorAll('[data-testid="breadcrumb-segment"]')].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.top >= 0 && r.top < 56;
      });
      const titleSeg = segs.length > 0 ? segs[segs.length - 1] : null;
      const existingAll = [...document.querySelectorAll('.ag-pa-fork-badge-titlebar')];

      if (!childInfo || !titleSeg) {
        existingAll.forEach((el) => el.remove());
        return;
      }

      let badge = titleSeg.querySelector(':scope > .ag-pa-fork-badge-titlebar');
      existingAll.forEach((el) => {
        if (el !== badge) el.remove();
      });
      if (!badge) {
        badge = createForkBadgeEl('ag-pa-fork-badge-titlebar');
        titleSeg.insertBefore(badge, titleSeg.firstChild);
      }
      updateForkBadgeContent(badge, childInfo);
    };

    const syncForkBadge = (row, col, cid, forkMeta) => {
      const titleWrap = col.firstElementChild;
      if (!titleWrap) return;
      const existing = titleWrap.querySelector(':scope > .ag-pa-fork-badge');
      const childInfo = cid ? forkMeta.childMap.get(cid) : null;
      const parentInfo = cid ? forkMeta.parentMap.get(cid) : null;

      if (!childInfo && !parentInfo) {
        if (existing) existing.remove();
        if (row.hasAttribute('data-ag-pa-forked')) row.removeAttribute('data-ag-pa-forked');
        if (row.hasAttribute('data-ag-pa-fork-role')) row.removeAttribute('data-ag-pa-fork-role');
        if (row.hasAttribute('data-ag-pa-fork-family')) row.removeAttribute('data-ag-pa-fork-family');
        if (row.hasAttribute('data-ag-pa-fork-family-slot')) row.removeAttribute('data-ag-pa-fork-family-slot');
        row.classList.remove('ag-pa-fork-linked');
        return;
      }

      const role = childInfo ? 'child' : 'parent';
      const familyId = childInfo ? childInfo.rootId : parentInfo.rootId;
      const familySlot = childInfo ? childInfo.familySlot : parentInfo.familySlot;

      if (row.getAttribute('data-ag-pa-fork-role') !== role) row.setAttribute('data-ag-pa-fork-role', role);
      if (row.getAttribute('data-ag-pa-fork-family') !== familyId) row.setAttribute('data-ag-pa-fork-family', familyId);
      if (row.getAttribute('data-ag-pa-fork-family-slot') !== familySlot) row.setAttribute('data-ag-pa-fork-family-slot', familySlot);

      if (!childInfo) {
        // Parent row: subtle left family rail only, no Fork pill
        if (existing) existing.remove();
        if (row.hasAttribute('data-ag-pa-forked')) row.removeAttribute('data-ag-pa-forked');
        return;
      }

      if (row.getAttribute('data-ag-pa-forked') !== 'true') {
        row.setAttribute('data-ag-pa-forked', 'true');
      }
      let badge = existing;
      if (!badge) {
        badge = createForkBadgeEl();
        titleWrap.insertBefore(badge, titleWrap.firstChild);
      }
      updateForkBadgeContent(badge, childInfo);
    };

    const applyPreviews = () => {
      const statusView = isStatusView();
      const rows = document.querySelectorAll('.agy-sidebar-row[data-cascade-id], [data-testid="conversation-row-sidebar"][data-cascade-id]');
      const forkMetaMap = buildForkMetaMap();
      sharedForkMeta = forkMetaMap;
      syncTitlebarForkBadge(forkMetaMap);
      if (!statusView) {
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i];
          row.querySelector('.ag-pa-preview')?.remove();
          row.querySelector('.ag-pa-pinned-subtext')?.remove();
          if (row.hasAttribute('data-ag-pa-preview')) row.removeAttribute('data-ag-pa-preview');
          const cid = row.getAttribute('data-cascade-id') || '';
          const col = row.querySelector(':scope > div.grow > div.flex-col');
          if (col) syncForkBadge(row, col, cid, forkMetaMap);
        }
        return;
      }
      let previewChanged = false;
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const cid = row.getAttribute('data-cascade-id') || '';
        const text = cid ? (previewMap.get(cid) || '') : '';
        const col = row.querySelector(':scope > div.grow > div.flex-col');
        if (!col) continue;
        syncForkBadge(row, col, cid, forkMetaMap);
        syncPinnedFolderBadge(row, col, cid);
        const existing = col.querySelector(':scope > .ag-pa-preview');
        if (text) {
          let el = existing;
          if (!el) {
            el = document.createElement('div');
            el.className = 'ag-pa-preview';
            col.appendChild(el);
          }
          if (el.textContent !== text) {
            el.textContent = text;
            previewChanged = true;
          }
          if (row.getAttribute('data-ag-pa-preview') !== 'true') {
            row.setAttribute('data-ag-pa-preview', 'true');
            previewChanged = true;
          }
        } else {
          if (existing) {
            existing.remove();
            previewChanged = true;
          }
          if (row.hasAttribute('data-ag-pa-preview')) {
            row.removeAttribute('data-ag-pa-preview');
            previewChanged = true;
          }
        }
      }
      if (previewChanged) {
        try { onSqParentStateChange?.(); } catch {}
      }
    };

    const requestPreviews = (force = false) => {
      if (document.hidden || !isStatusView()) return;
      if (typeof window.__agPaRequestPreviews !== 'function') return;
      const rows = document.querySelectorAll('.agy-sidebar-row[data-cascade-id], [data-testid="conversation-row-sidebar"][data-cascade-id]');
      const allIds = [];
      const missingIds = [];
      const seen = new Set();
      for (let i = 0; i < rows.length && allIds.length < 80; i++) {
        const cid = String(rows[i].getAttribute('data-cascade-id') || '').trim();
        if (!cid || seen.has(cid)) continue;
        seen.add(cid);
        allIds.push(cid);
        if (!previewMap.has(cid)) missingIds.push(cid);
      }
      const targetIds = force ? allIds : missingIds;
      if (targetIds.length === 0) return;
      try {
        window.__agPaRequestPreviews(JSON.stringify(targetIds));
      } catch {}
    };

    window.__ag_pa_render_previews = (map) => {
      if (!map || typeof map !== 'object') return;
      for (const [cid, txt] of Object.entries(map)) {
        if (typeof txt !== 'string') continue;
        if (txt || !previewMap.has(cid)) previewMap.set(cid, txt);
      }
      applyPreviews();
    };

    const attachScrollerAndObserver = () => {
      if (!isAlive() || ac.signal.aborted) return;
      const listEl = document.querySelector('[data-testid="conversation-list-sidebar"]');
      if (listEl && scrollerEl !== listEl) {
        scrollerEl = listEl;
        listEl.addEventListener('scroll', scheduleSync, { passive: true, signal: ac.signal });
      }
      const nextTarget = listEl || document.body;
      if (nextTarget && nextTarget !== observedTarget) {
        try { obs?.disconnect(); } catch {}
        observedTarget = nextTarget;
        obs = new MutationObserver(scheduleSync);
        obs.observe(nextTarget, { childList: true, subtree: true });
      }
    };

    const clickTimers = new Set();

    function scheduleSync() {
      if (!isAlive() || ac.signal.aborted) return;
      if (syncRaf) return;
      syncRaf = requestAnimationFrame(() => {
        syncRaf = 0;
        if (!isAlive() || ac.signal.aborted) return;
        attachScrollerAndObserver();
        applyPreviews();
        requestPreviews(false);
      });
    }

    let hoveredForkFamily = '';
    const setHoveredForkFamily = (nextFam) => {
      const fam = String(nextFam || '');
      if (fam === hoveredForkFamily) return;
      hoveredForkFamily = fam;
      document.querySelectorAll('.ag-pa-fork-linked').forEach((el) => el.classList.remove('ag-pa-fork-linked'));
      if (!fam) return;
      document.querySelectorAll(`[data-ag-pa-fork-family="${CSS.escape(fam)}"]`).forEach((el) => {
        el.classList.add('ag-pa-fork-linked');
      });
    };

    document.addEventListener(
      'pointerover',
      (ev) => {
        const t = ev.target instanceof Element ? ev.target : null;
        const row = t?.closest?.('[data-ag-pa-fork-family]');
        setHoveredForkFamily(row ? row.getAttribute('data-ag-pa-fork-family') : '');
      },
      { passive: true, signal: ac.signal }
    );
    document.addEventListener(
      'pointerleave',
      () => setHoveredForkFamily(''),
      { passive: true, signal: ac.signal }
    );

    attachScrollerAndObserver();
    pollTimer = setInterval(() => {
      if (!document.hidden) {
        applyPreviews();
        requestPreviews(true);
      }
    }, 3000);

    window.addEventListener('popstate', scheduleSync, { passive: true, signal: ac.signal });
    document.addEventListener(
      'click',
      (ev) => {
        const t = ev.target instanceof Element ? ev.target : null;
        if (t?.closest?.('[data-testid="conversation-row-sidebar"], [data-testid="breadcrumb-segment"], a[href^="/c/"]')) {
          for (const delay of [80, 260]) {
            const tid = setTimeout(() => {
              clickTimers.delete(tid);
              if (isAlive() && !ac.signal.aborted) scheduleSync();
            }, delay);
            clickTimers.add(tid);
          }
        }
      },
      { passive: true, signal: ac.signal }
    );

    applyPreviews();
    requestPreviews(true);

    cleanupFns.push(() => {
      ac.abort();
      clearInterval(pollTimer);
      pollTimer = null;
      for (const tid of clickTimers) clearTimeout(tid);
      clickTimers.clear();
      if (syncRaf) cancelAnimationFrame(syncRaf);
      syncRaf = 0;
      try { obs?.disconnect(); } catch {}
      obs = null;
      observedTarget = null;
      scrollerEl = null;
      document.querySelectorAll('.ag-pa-preview').forEach((el) => el.remove());
      document.querySelectorAll('.ag-pa-pinned-subtext').forEach((el) => el.remove());
      document.querySelectorAll('.ag-pa-fork-badge').forEach((el) => el.remove());
      document.querySelectorAll('.ag-pa-fork-rail').forEach((el) => el.remove());
      document.querySelectorAll('[data-ag-pa-preview]').forEach((el) => el.removeAttribute('data-ag-pa-preview'));
      document.querySelectorAll('[data-ag-pa-forked]').forEach((el) => el.removeAttribute('data-ag-pa-forked'));
      document.querySelectorAll('[data-ag-pa-fork-role]').forEach((el) => {
        el.removeAttribute('data-ag-pa-fork-role');
        el.removeAttribute('data-ag-pa-fork-family');
        el.removeAttribute('data-ag-pa-fork-family-slot');
        el.removeAttribute('data-ag-pa-fork-tree');
        el.classList.remove('ag-pa-fork-linked');
      });
      try { delete window.__ag_pa_render_previews; } catch { window.__ag_pa_render_previews = null; }
    });
  }

  /* ------------------------------------------------------------------ *
   * 5. Sidebar Priority ("优先事项") & Calendar Day Grouping (Codex)   *
   * ------------------------------------------------------------------ */
  function mountSidebarDateGroups() {
    const ACTIVE_HEADER_RE = /^(?:In Progress|Needs Attention|Running|Waiting|Active|Unread|进行中|正在运行|未读|需要关注|待处理|运行中)$/i;
    const IDLE_HEADER_RE = /^(?:Idle|空闲)$/i;
    const ARCHIVED_HEADER_RE = /^(?:Archived|已归档)$/i;

    const PRIORITY_WINDOW_MS = 2 * 60 * 60 * 1000;
    const RECENT_WINDOW_MS = 2 * 60 * 60 * 1000;
    const MAX_NON_PINNED_IDLE_PRIORITY = 5;
    const PRIORITY_ORDER_KEY = 'ag_pa_priority_order_v1';
    const REGROUP_CUTOFF_KEY = 'ag_pa_regroup_cutoff_v1';

    const timestampMap = new Map();
    const indexBucketCache = new Map();
    const priorityMap = new Map();
    const hiddenHeaderIndices = new Set();

    let regroupCutoffMs = 0;
    try {
      const savedCutoff = Number(localStorage.getItem(REGROUP_CUTOFF_KEY) || 0);
      if (Number.isFinite(savedCutoff) && savedCutoff > 0) regroupCutoffMs = savedCutoff;
    } catch {}

    const saveRegroupCutoff = (ms) => {
      regroupCutoffMs = ms;
      try {
        if (ms > 0) localStorage.setItem(REGROUP_CUTOFF_KEY, String(ms));
        else localStorage.removeItem(REGROUP_CUTOFF_KEY);
      } catch {}
    };

    let priorityOrder = [];
    try {
      const saved = JSON.parse(localStorage.getItem(PRIORITY_ORDER_KEY) || '[]');
      if (Array.isArray(saved)) {
        priorityOrder = saved.filter((id) => typeof id === 'string' && id.trim());
      }
    } catch {}

    const savePriorityOrder = () => {
      try {
        localStorage.setItem(PRIORITY_ORDER_KEY, JSON.stringify(priorityOrder.slice(0, 60)));
      } catch {}
    };

    let mainSectionHeaderIndex = -1;
    let firstStatusHeaderIndex = -1;
    let idleHeaderIndex = -1;
    let archivedHeaderIndex = -1;
    let firstMainRowIndex = -1;
    let lastPriorityRowIndex = -1;
    let lastDayKey = '';
    let lastGroupBy = '';
    let useRecentFallback = true;
    let regroupTimer = null;
    let syncRaf = 0;
    let obs = null;
    let observedTarget = null;
    let scrollerEl = null;
    let pollTimer = null;
    let rowResizeObs = null;
    const observedRowEls = new WeakSet();
    const ac = new AbortController();
    if (typeof ResizeObserver === 'function') {
      rowResizeObs = new ResizeObserver(() => scheduleSync());
    }

    const getLocalDayKey = (now = new Date()) =>
      `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;

    const formatCalendarDayLabel = (epochMs) => {
      if (!Number.isFinite(epochMs) || epochMs <= 0) return '';
      const now = new Date();
      const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
      const target = new Date(epochMs);
      const targetStart = new Date(target.getFullYear(), target.getMonth(), target.getDate()).getTime();
      const diffDays = Math.round((todayStart - targetStart) / 86400000);
      if (diffDays <= 0) return '今天';
      if (diffDays === 1) return '昨天';
      if (target.getFullYear() === now.getFullYear()) {
        return `${target.getMonth() + 1}月${target.getDate()}日`;
      }
      return `${target.getFullYear()}年${target.getMonth() + 1}月${target.getDate()}日`;
    };

    const parseRelativeAgeMs = (text) => {
      const s = String(text || '').trim().toLowerCase();
      if (!s) return null;
      if (s === 'now' || s === '刚刚') return 0;
      const m = s.match(/^(\d+)\s*(s|m|h|d|w|mo|y)$/);
      if (!m) return null;
      const n = Number(m[1]);
      const unit = m[2];
      const mult =
        unit === 's' ? 1000 :
        unit === 'm' ? 60000 :
        unit === 'h' ? 3600000 :
        unit === 'd' ? 86400000 :
        unit === 'w' ? 604800000 :
        unit === 'mo' ? 2592000000 : 31536000000;
      return n * mult;
    };

    const parseInlineTranslateY = (el) => {
      const raw = String(el?.style?.transform || '');
      const m = raw.match(/translateY\(\s*(-?[\d.]+)px\s*\)/i);
      return m ? Number(m[1]) : 0;
    };

    const isRowPinned = (row) => {
      if (!row) return false;
      if (row.getAttribute('data-pinned') === 'true') return true;
      const pinBtn = row.querySelector('[data-testid="conversation-pin-button"]');
      const aria = String(pinBtn?.getAttribute('aria-label') || '');
      return /^(?:Unpin|取消置顶|取消固定)/i.test(aria);
    };

    const isRunningRow = (row) => {
      if (!row) return false;
      return (
        row.getAttribute('data-ag-cs-row-running') === '1' ||
        Boolean(row.querySelector('[data-testid="status-loading-spinner"], [data-testid="status-task-running"]'))
      );
    };

    const isUnreadOrPendingRow = (row, running) => {
      if (!row || running) return false;
      if (row.querySelector('[data-testid="status-unread-dot"]')) return true;
      const statusEl = row.querySelector('.agy-row-status');
      if (!statusEl) return false;
      return !statusEl.querySelector('[data-screenshot-volatile="true"]');
    };

    const getRowAgeMs = (row, cid, now) => {
      const ts = cid ? timestampMap.get(cid) : 0;
      if (ts > 0) return Math.max(0, now - ts);
      const statusText = row.querySelector('.agy-row-status')?.textContent?.trim() || '';
      return parseRelativeAgeMs(statusText);
    };

    const resetIndices = () => {
      indexBucketCache.clear();
      hiddenHeaderIndices.clear();
      mainSectionHeaderIndex = -1;
      firstStatusHeaderIndex = -1;
      idleHeaderIndex = -1;
      archivedHeaderIndex = -1;
      firstMainRowIndex = -1;
      lastPriorityRowIndex = -1;
    };

    const clearSlotTransform = (el) => {
      if (!el) return;
      if (el.hasAttribute('data-ag-pa-slot-y')) el.removeAttribute('data-ag-pa-slot-y');
      if (el.style.getPropertyValue('--ag-pa-slot-y')) el.style.removeProperty('--ag-pa-slot-y');
    };

    const clearAllDateAttrs = () => {
      document.querySelectorAll('[data-ag-pa-date-group]').forEach((el) => {
        el.removeAttribute('data-ag-pa-date-group');
      });
      document.querySelectorAll('[data-ag-pa-date-first]').forEach((el) => {
        el.removeAttribute('data-ag-pa-date-first');
      });
      document.querySelectorAll('[data-ag-pa-hidden-status-header]').forEach((el) => {
        el.removeAttribute('data-ag-pa-hidden-status-header');
      });
      document.querySelectorAll('[data-ag-pa-priority-toolbar]').forEach((el) => {
        el.removeAttribute('data-ag-pa-priority-toolbar');
      });
      document.querySelectorAll('[data-ag-pa-priority-state]').forEach((el) => {
        el.removeAttribute('data-ag-pa-priority-state');
      });
      document.querySelectorAll('[data-ag-pa-slot-y]').forEach((el) => {
        clearSlotTransform(el);
      });
      document.querySelectorAll('[data-ag-pa-fork-tree]').forEach((el) => {
        el.removeAttribute('data-ag-pa-fork-tree');
      });
      document.querySelectorAll('.ag-pa-fork-rail').forEach((el) => {
        el.remove();
      });
      document.querySelectorAll('[data-testid="ag-pa-regroup-priority-button"]').forEach((el) => {
        el.remove();
      });
    };

    const createRegroupIconSvg = () => {
      const ns = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('width', '14');
      svg.setAttribute('height', '14');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('fill', 'none');
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '1.9');
      svg.setAttribute('stroke-linecap', 'round');
      svg.setAttribute('stroke-linejoin', 'round');
      svg.setAttribute('aria-hidden', 'true');
      const paths = [
        'm16 22-1-4',
        'M19 13.99a1 1 0 0 0 1-1V12a2 2 0 0 0-2-2h-3a1 1 0 0 1-1-1V4a2 2 0 0 0-4 0v5a1 1 0 0 1-1 1H6a2 2 0 0 0-2 2v.99a1 1 0 0 0 1 1',
        'M5 14h14l1.973 6.767A1 1 0 0 1 20 22H4a1 1 0 0 1-.973-1.233z',
        'm8 22 1-4'
      ];
      for (const d of paths) {
        const p = document.createElementNS(ns, 'path');
        p.setAttribute('d', d);
        svg.appendChild(p);
      }
      return svg;
    };

    const ensureRegroupButton = (toolbarEl) => {
      if (!toolbarEl) return;
      const filterBtn = toolbarEl.querySelector('[data-testid="customize-sidebar-button"]');
      let actionsWrap = filterBtn?.parentElement || null;
      if (!actionsWrap) {
        const headerRow =
          toolbarEl.querySelector('.group\\/section-header') ||
          toolbarEl.querySelector('[data-testid="section-header"] > div');
        if (!headerRow) return;
        actionsWrap =
          headerRow.querySelector('[data-ag-pa-actions-wrap="1"]') ||
          headerRow.querySelector('h2 + div') ||
          null;
        if (!actionsWrap) {
          actionsWrap = document.createElement('div');
          actionsWrap.setAttribute('data-ag-pa-actions-wrap', '1');
          actionsWrap.className = 'flex items-center justify-end shrink-0 gap-1 -my-1';
          headerRow.appendChild(actionsWrap);
        }
      }

      // Enforce strictly one regroup button across the entire sidebar
      const allBtns = Array.from(document.querySelectorAll('[data-testid="ag-pa-regroup-priority-button"]'));
      let btn = allBtns.find((el) => actionsWrap.contains(el)) || null;
      for (let i = 0; i < allBtns.length; i++) {
        if (allBtns[i] !== btn) {
          allBtns[i].remove();
        }
      }

      if (!btn) {
        btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ag-pa-regroup-btn';
        btn.setAttribute('data-testid', 'ag-pa-regroup-priority-button');
        btn.setAttribute('aria-label', '整理优先事项');
        btn.title = '整理优先事项（将已读会话归类到日期分组）';
        btn.appendChild(createRegroupIconSvg());
        btn.addEventListener(
          'click',
          (ev) => {
            ev.stopPropagation();
            ev.preventDefault();
            btn.setAttribute('data-ag-pa-pulse', '1');
            setTimeout(() => {
              try { btn.removeAttribute('data-ag-pa-pulse'); } catch {}
            }, 360);
            triggerPriorityRegroup({ pruneOrder: true });
          },
          { signal: ac.signal }
        );
        if (filterBtn && filterBtn.parentElement === actionsWrap) {
          actionsWrap.insertBefore(btn, filterBtn);
        } else {
          actionsWrap.appendChild(btn);
        }
      }
    };

    const setAttrIfChanged = (el, name, nextVal) => {
      if (!el) return;
      if (nextVal) {
        if (el.getAttribute(name) !== nextVal) el.setAttribute(name, nextVal);
      } else if (el.hasAttribute(name)) {
        el.removeAttribute(name);
      }
    };

    const syncForkTreeRail = (row, treePos) => {
      setAttrIfChanged(row, 'data-ag-pa-fork-tree', treePos || '');
      const existingRail = row.querySelector(':scope > .ag-pa-fork-rail');
      if (!treePos) {
        if (existingRail) existingRail.remove();
        return;
      }
      let rail = existingRail;
      if (!rail) {
        rail = document.createElement('span');
        rail.className = 'ag-pa-fork-rail';
        rail.setAttribute('aria-hidden', 'true');
        row.appendChild(rail);
      }
      if (rail.getAttribute('data-pos') !== treePos) rail.setAttribute('data-pos', treePos);
    };

    const attachScroller = (listEl) => {
      if (scrollerEl === listEl) return;
      scrollerEl = listEl;
      if (listEl) {
        listEl.addEventListener('scroll', scheduleSync, { passive: true, signal: ac.signal });
      }
    };

    const ensureObserverTarget = (listEl) => {
      if (!isAlive() || ac.signal.aborted) return;
      const nextTarget = listEl || document.body;
      if (!nextTarget || nextTarget === observedTarget) return;
      try { obs?.disconnect(); } catch {}
      observedTarget = nextTarget;
      obs = new MutationObserver(scheduleSync);
      obs.observe(nextTarget, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-cascade-id', 'data-pinned', 'data-project-label', 'data-ag-cs-row-running', 'aria-expanded', 'data-collapsed', 'data-selected']
      });
    };

    const syncDateGroups = () => {
      if (!isAlive() || ac.signal.aborted) return;
      // Yield Obsidian Prism's convReorder if active so two virtual-canvas translateY managers never fight
      if (window.__agPrismConvReorder && !window.__agPrismConvReorder.__agPaYielded) {
        window.__agPrismConvReorder.__agPaYielded = true;
        try { window.__agPrismConvReorder.destroy?.(); } catch {}
      }

      const listEl = document.querySelector('[data-testid="conversation-list-sidebar"]');
      ensureObserverTarget(listEl);
      attachScroller(listEl);

      const gb = listEl ? getSidebarGroupBy(listEl) : '';
      if (gb && lastGroupBy && gb !== lastGroupBy) {
        priorityMap.clear();
        useRecentFallback = false;
        indexBucketCache.clear();
        lastPriorityRowIndex = -1;
      }
      if (gb) lastGroupBy = gb;

      if (!listEl || (gb !== 'status' && gb !== 'none')) {
        clearAllDateAttrs();
        resetIndices();
        return;
      }

      const dayKey = getLocalDayKey();
      if (lastDayKey && lastDayKey !== dayKey) {
        indexBucketCache.clear();
      }
      lastDayKey = dayKey;

      const inner = listEl.firstElementChild;
      if (!inner) return;

      const items = [];
      for (let i = 0; i < inner.children.length; i++) {
        const ch = inner.children[i];
        const rawIdx = ch.getAttribute('data-index');
        if (rawIdx === null) continue;
        const idx = Number(rawIdx);
        if (!Number.isInteger(idx) || idx < 0) continue;
        items.push({ idx, el: ch });
      }
      items.sort((a, b) => a.idx - b.idx);

      let sawMainHeader = false;
      let sawFirstStatusHeader = false;
      let sawIdleHeader = false;
      let sawArchivedHeader = false;
      let nextMainIdx = mainSectionHeaderIndex;
      let nextFirstStatusIdx = firstStatusHeaderIndex;
      let nextIdleIdx = idleHeaderIndex;
      let nextArchivedIdx = archivedHeaderIndex;

      for (let i = 0; i < items.length; i++) {
        const { idx, el } = items[i];
        const secDropId = el.getAttribute('data-sidebar-section-drop-id') || '';
        const secHdr = el.querySelector('[data-testid="section-header"]');
        const secId = secHdr?.getAttribute('data-section-id') || secDropId || '';
        const secTitle = String(secHdr?.getAttribute('data-title') || secHdr?.textContent || '').trim();

        if (secDropId === 'main-section-header' || secTitle === 'Conversations') {
          sawMainHeader = true;
          nextMainIdx = idx;
          ensureRegroupButton(el);
        }

        const projHdr = el.querySelector('[data-testid="project-header"]');
        let isStatusHeader = false;
        let isIdleHeader = false;
        let isArchivedHeader = false;
        let expanded = true;

        if (secHdr && secId.startsWith('status-')) {
          expanded = secHdr.getAttribute('data-collapsed') !== 'true';
          if (secId === 'status-archived' || ARCHIVED_HEADER_RE.test(secTitle)) {
            isArchivedHeader = true;
          } else if (secId === 'status-idle' || IDLE_HEADER_RE.test(secTitle)) {
            isIdleHeader = true;
            isStatusHeader = true;
          } else {
            isStatusHeader = true;
          }
        } else if (projHdr) {
          const lbl = String(projHdr.getAttribute('data-project-label') || projHdr.textContent || '').trim();
          expanded = projHdr.getAttribute('aria-expanded') !== 'false';
          if (IDLE_HEADER_RE.test(lbl)) {
            isIdleHeader = true;
            isStatusHeader = true;
          } else if (ACTIVE_HEADER_RE.test(lbl)) {
            isStatusHeader = true;
          } else if (ARCHIVED_HEADER_RE.test(lbl)) {
            isArchivedHeader = true;
          }
        }

        if (isIdleHeader) {
          sawIdleHeader = true;
          nextIdleIdx = idx;
        }
        if (isArchivedHeader) {
          sawArchivedHeader = true;
          nextArchivedIdx = idx;
        }

        const isSpacer =
          !secHdr &&
          !projHdr &&
          !el.querySelector('[data-testid="conversation-row-sidebar"]') &&
          (el.textContent || '').trim() === '';

        let shouldHideHeader = false;
        let isPriorityToolbar = false;

        if (isStatusHeader && expanded) {
          if (secHdr && !sawFirstStatusHeader) {
            sawFirstStatusHeader = true;
            nextFirstStatusIdx = idx;
            isPriorityToolbar = true;
          } else {
            shouldHideHeader = true;
          }
        } else if (isSpacer && sawFirstStatusHeader && (!sawIdleHeader || idx <= nextIdleIdx)) {
          shouldHideHeader = true;
        }

        setAttrIfChanged(el, 'data-ag-pa-priority-toolbar', isPriorityToolbar ? 'true' : '');
        if (isPriorityToolbar) {
          ensureRegroupButton(el);
        }
        if (shouldHideHeader) {
          hiddenHeaderIndices.add(idx);
          setAttrIfChanged(el, 'data-ag-pa-hidden-status-header', 'true');
        } else {
          hiddenHeaderIndices.delete(idx);
          setAttrIfChanged(el, 'data-ag-pa-hidden-status-header', '');
        }
      }

      if (listEl.scrollTop < 24) {
        if (!sawMainHeader) nextMainIdx = -1;
        if (!sawFirstStatusHeader) nextFirstStatusIdx = -1;
        if (!sawIdleHeader) nextIdleIdx = -1;
        if (!sawArchivedHeader) nextArchivedIdx = -1;
      }

      if (
        nextMainIdx !== mainSectionHeaderIndex ||
        nextFirstStatusIdx !== firstStatusHeaderIndex ||
        nextIdleIdx !== idleHeaderIndex ||
        nextArchivedIdx !== archivedHeaderIndex
      ) {
        mainSectionHeaderIndex = nextMainIdx;
        firstStatusHeaderIndex = nextFirstStatusIdx;
        idleHeaderIndex = nextIdleIdx;
        archivedHeaderIndex = nextArchivedIdx;
        indexBucketCache.clear();
      }

      const now = Date.now();
      const activeCidsNow = new Set();
      const rowMetaByIdx = new Map();

      for (let i = 0; i < items.length; i++) {
        const { idx, el } = items[i];
        const row = el.querySelector('[data-testid="conversation-row-sidebar"]');
        if (!row) continue;
        const cid = String(row.getAttribute('data-cascade-id') || '').trim();
        const sqState = cid ? (sqParentStateMap.get(cid) || '') : '';
        const nativeRunning = isRunningRow(row);
        const running = nativeRunning || sqState === 'running';
        const unread = isUnreadOrPendingRow(row, nativeRunning) || sqState === 'unread';
        const pinned = isRowPinned(row);
        const ageMs = getRowAgeMs(row, cid, now);
        rowMetaByIdx.set(idx, { idx, el, row, cid, running, unread, pinned, ageMs, sqPromoted: Boolean(sqState) });
        if (cid && (running || unread)) {
          priorityMap.set(cid, now);
          activeCidsNow.add(cid);
        }
      }

      for (const [cid, ts] of priorityMap.entries()) {
        if (!activeCidsNow.has(cid) && now - ts > PRIORITY_WINDOW_MS) {
          priorityMap.delete(cid);
        }
      }

      const atTop =
        listEl.scrollTop < 40 ||
        lastPriorityRowIndex === -1 ||
        firstStatusHeaderIndex >= 0 ||
        (firstMainRowIndex >= 0 && items.some((it) => it.idx === firstMainRowIndex));

      if (atTop) {
        let computedFirstMainIdx = -1;
        let computedLastPriorityIdx = -1;
        let priorityOpen = true;
        let nonPinnedIdleCount = 0;

        for (let i = 0; i < items.length; i++) {
          const { idx } = items[i];
          const meta = rowMetaByIdx.get(idx);
          if (!meta) continue;
          if (mainSectionHeaderIndex >= 0 && idx <= mainSectionHeaderIndex) continue;
          if (firstStatusHeaderIndex >= 0 && idx <= firstStatusHeaderIndex) continue;
          if (archivedHeaderIndex >= 0 && idx > archivedHeaderIndex) continue;

          if (computedFirstMainIdx === -1) computedFirstMainIdx = idx;

          const inActiveSection = idleHeaderIndex >= 0 && idx < idleHeaderIndex;
          if (inActiveSection) {
            computedLastPriorityIdx = idx;
            continue;
          }

          if (priorityOpen) {
            const rowUpdatedAt = meta.cid && timestampMap.get(meta.cid)
              ? timestampMap.get(meta.cid)
              : meta.ageMs !== null
                ? now - meta.ageMs
                : 0;
            const passesCutoff = !regroupCutoffMs || (rowUpdatedAt > 0 && rowUpdatedAt > regroupCutoffMs);
            const qualifies =
              meta.running ||
              meta.pinned ||
              meta.unread ||
              (meta.cid && priorityMap.has(meta.cid)) ||
              (useRecentFallback && passesCutoff && meta.ageMs !== null && meta.ageMs >= 0 && meta.ageMs <= RECENT_WINDOW_MS);
            if (!qualifies || (!meta.pinned && nonPinnedIdleCount >= MAX_NON_PINNED_IDLE_PRIORITY)) {
              priorityOpen = false;
            } else {
              if (!meta.pinned) nonPinnedIdleCount++;
              computedLastPriorityIdx = idx;
            }
          }
        }

        if (computedFirstMainIdx !== firstMainRowIndex || computedLastPriorityIdx !== lastPriorityRowIndex) {
          firstMainRowIndex = computedFirstMainIdx;
          lastPriorityRowIndex = computedLastPriorityIdx;
          indexBucketCache.clear();
        }
      }

      // Pre-pass: keep fork families cohesive (never split parent & sibling forks across 优先事项 and 今天)
      const getFamilyIdForCid = (cid) => {
        if (!cid) return '';
        return sharedForkMeta.childMap.get(cid)?.rootId || sharedForkMeta.parentMap.get(cid)?.rootId || '';
      };
      const priorityFamilyIds = new Set();
      for (let i = 0; i < items.length; i++) {
        const { idx } = items[i];
        const meta = rowMetaByIdx.get(idx);
        if (!meta || !meta.cid) continue;
        if (
          (mainSectionHeaderIndex >= 0 && idx < mainSectionHeaderIndex) ||
          (firstStatusHeaderIndex >= 0 && idx < firstStatusHeaderIndex)
        ) continue;
        if (archivedHeaderIndex >= 0 && idx > archivedHeaderIndex) continue;
        const inActiveSection = idleHeaderIndex >= 0 && idx < idleHeaderIndex;
        const baseInPrio =
          inActiveSection ||
          meta.running ||
          meta.unread ||
          (lastPriorityRowIndex >= 0 && idx <= lastPriorityRowIndex) ||
          Boolean(meta.sqPromoted);
        if (baseInPrio) {
          const fam = getFamilyIdForCid(meta.cid);
          if (fam) priorityFamilyIds.add(fam);
        }
      }

      // Collect priority rows and maintain stable ordering:
      // - Existing priority conversations NEVER jump on running/unread/read transitions
      // - Newly entering priority conversations (including side-question & fork-family promoted ones) stay grouped cleanly
      const priorityMetas = [];
      const nonPriorityMetas = [];
      const hasPriorityToolbar = firstStatusHeaderIndex >= 0;

      for (let i = 0; i < items.length; i++) {
        const { idx } = items[i];
        const meta = rowMetaByIdx.get(idx);
        if (!meta) continue;
        const { el, row, cid, running, unread, pinned, ageMs, sqPromoted } = meta;
        const host = row.parentElement;
        if (!host) continue;

        if (
          (mainSectionHeaderIndex >= 0 && idx < mainSectionHeaderIndex) ||
          (firstStatusHeaderIndex >= 0 && idx < firstStatusHeaderIndex)
        ) {
          setAttrIfChanged(row, 'data-ag-pa-priority-state', '');
          setAttrIfChanged(host, 'data-ag-pa-date-group', '');
          setAttrIfChanged(host, 'data-ag-pa-date-first', '');
          clearSlotTransform(el);
          syncForkTreeRail(row, '');
          continue;
        }

        const inArchived = archivedHeaderIndex >= 0 && idx > archivedHeaderIndex;
        const inActiveSection = !inArchived && idleHeaderIndex >= 0 && idx < idleHeaderIndex;
        const famId = getFamilyIdForCid(cid);
        const inPriority =
          !inArchived &&
          (inActiveSection ||
            running ||
            unread ||
            (lastPriorityRowIndex >= 0 && idx <= lastPriorityRowIndex) ||
            Boolean(sqPromoted) ||
            Boolean(famId && priorityFamilyIds.has(famId)));

        let bucket = '';
        let priorityState = '';

        if (inPriority) {
          bucket = '优先事项';
          priorityState = running ? 'running' : unread ? 'unread' : 'read';
          priorityMetas.push(meta);
        } else if (pinned) {
          bucket = '置顶';
        } else {
          const ts = cid ? timestampMap.get(cid) : 0;
          if (ts > 0) {
            bucket = formatCalendarDayLabel(ts);
          } else if (ageMs !== null) {
            bucket = formatCalendarDayLabel(now - ageMs);
          }
        }

        setAttrIfChanged(row, 'data-ag-pa-priority-state', priorityState);

        if (!inPriority) {
          if (!inArchived) nonPriorityMetas.push({ meta, host, bucket });
          else {
            clearSlotTransform(el);
            syncForkTreeRail(row, '');
          }
        }

        if (!bucket) {
          setAttrIfChanged(host, 'data-ag-pa-date-group', '');
          setAttrIfChanged(host, 'data-ag-pa-date-first', '');
          continue;
        }

        indexBucketCache.set(idx, bucket);

        if (inPriority) {
          // Priority header is either rendered by the top status toolbar or on priorityOrder[0] below
          setAttrIfChanged(host, 'data-ag-pa-date-group', '');
          setAttrIfChanged(host, 'data-ag-pa-date-first', '');
          continue;
        }

        if (!inArchived) continue;

        let prevIdx = idx - 1;
        while (prevIdx >= 0 && hiddenHeaderIndices.has(prevIdx)) {
          prevIdx--;
        }

        const isFirstInSection =
          prevIdx <= mainSectionHeaderIndex ||
          (archivedHeaderIndex >= 0 && prevIdx === archivedHeaderIndex) ||
          (firstMainRowIndex >= 0 && idx === firstMainRowIndex);

        let showHeader = false;
        let isFirst = false;

        if (isFirstInSection) {
          showHeader = true;
          isFirst = true;
        } else {
          const prevBucket = indexBucketCache.get(prevIdx);
          if (prevBucket !== undefined && prevBucket !== bucket) {
            showHeader = true;
          }
        }

        if (showHeader) {
          setAttrIfChanged(host, 'data-ag-pa-date-group', bucket);
          setAttrIfChanged(host, 'data-ag-pa-date-first', isFirst ? 'true' : '');
        } else {
          setAttrIfChanged(host, 'data-ag-pa-date-group', '');
          setAttrIfChanged(host, 'data-ag-pa-date-first', '');
        }
      }

      // Shared helpers for fork-family clustering & tree connector rails (used in both 优先事项 and 今天/昨天)
      const getForkOrderInfo = (cid) => {
        if (!cid) return null;
        const ch = sharedForkMeta.childMap.get(cid);
        if (ch) return { familyId: ch.rootId, order: ch.index, isChild: true };
        const pa = sharedForkMeta.parentMap.get(cid);
        if (pa) return { familyId: pa.rootId, order: 0, isChild: false };
        return null;
      };

      const clusterForkFamilies = (list, getMeta, isNativeParent = () => true) => {
        const familyBuckets = new Map();
        const familyHasNativeParent = new Set();
        for (const item of list) {
          const m = getMeta(item);
          const info = getForkOrderInfo(m?.cid);
          if (!info) continue;
          if (!familyBuckets.has(info.familyId)) familyBuckets.set(info.familyId, []);
          familyBuckets.get(info.familyId).push({ item, meta: m, order: info.order, isChild: info.isChild });
          if (!info.isChild && isNativeParent(item)) familyHasNativeParent.add(info.familyId);
        }
        for (const arr of familyBuckets.values()) {
          arr.sort((a, b) => a.order - b.order);
        }
        const ordered = [];
        const emitted = new Set();
        const treeRoleByRow = new Map();
        for (const item of list) {
          const m = getMeta(item);
          const info = getForkOrderInfo(m?.cid);
          if (!info) {
            ordered.push(item);
            continue;
          }
          if (info.isChild && familyHasNativeParent.has(info.familyId)) continue;
          if (emitted.has(info.familyId)) continue;
          emitted.add(info.familyId);
          const group = familyBuckets.get(info.familyId) || [{ item, meta: m, order: info.order, isChild: info.isChild }];
          for (let gi = 0; gi < group.length; gi++) {
            const gItem = group[gi];
            ordered.push(gItem.item);
            if (group.length >= 2) {
              const treePos = gi === 0 && !gItem.isChild ? 'root' : gi === group.length - 1 ? 'last' : 'mid';
              treeRoleByRow.set(gItem.meta.row, treePos);
            }
          }
        }
        return { ordered, treeRoleByRow };
      };

      // Cluster fork families across calendar day buckets (今天 / 昨天 / ...):
      // If a family spans multiple days, pull its members into the newest (topmost) day bucket
      // so Parent -> Fork #1 -> Fork #2 always stay contiguous with a complete tree rail.
      const familyTopBucket = new Map();
      const bucketOrder = [];
      const bucketSlices = new Map();
      for (let i = 0; i < nonPriorityMetas.length; i++) {
        const item = nonPriorityMetas[i];
        const info = getForkOrderInfo(item.meta?.cid);
        if (info && !familyTopBucket.has(info.familyId) && item.bucket) {
          familyTopBucket.set(info.familyId, item.bucket);
        }
      }
      for (let i = 0; i < nonPriorityMetas.length; i++) {
        const item = nonPriorityMetas[i];
        const info = getForkOrderInfo(item.meta?.cid);
        const effBucket = (info && familyTopBucket.get(info.familyId)) || item.bucket || '';
        if (!bucketSlices.has(effBucket)) {
          bucketSlices.set(effBucket, []);
          bucketOrder.push(effBucket);
        }
        bucketSlices.get(effBucket).push({
          ...item,
          origBucket: item.bucket,
          bucket: effBucket
        });
      }

      const orderedNonPriorityMetas = [];
      const nonPrioTreeRoleByRow = new Map();
      for (const bKey of bucketOrder) {
        const slice = bucketSlices.get(bKey) || [];
        const { ordered, treeRoleByRow } = clusterForkFamilies(
          slice,
          (x) => x.meta,
          (x) => x.origBucket === x.bucket
        );
        for (const x of ordered) orderedNonPriorityMetas.push(x);
        for (const [r, pos] of treeRoleByRow.entries()) nonPrioTreeRoleByRow.set(r, pos);
      }

      let nonPrioReordered = false;
      for (let i = 0; i < orderedNonPriorityMetas.length; i++) {
        if (orderedNonPriorityMetas[i].meta !== nonPriorityMetas[i]?.meta) {
          nonPrioReordered = true;
          break;
        }
      }

      // Assign calendar day headers across clustered non-priority rows
      let prevNonPrioBucket = priorityMetas.length > 0 ? '优先事项' : '';
      for (let i = 0; i < orderedNonPriorityMetas.length; i++) {
        const { meta, host, bucket } = orderedNonPriorityMetas[i];
        syncForkTreeRail(meta.row, nonPrioTreeRoleByRow.get(meta.row) || '');
        if (!bucket) {
          setAttrIfChanged(host, 'data-ag-pa-date-group', '');
          setAttrIfChanged(host, 'data-ag-pa-date-first', '');
          continue;
        }
        const isFirst = i === 0 && priorityMetas.length === 0;
        const showHeader = isFirst || (prevNonPrioBucket !== '' && prevNonPrioBucket !== bucket) || (i === 0 && priorityMetas.length > 0);
        if (showHeader) {
          setAttrIfChanged(host, 'data-ag-pa-date-group', bucket);
          setAttrIfChanged(host, 'data-ag-pa-date-first', isFirst ? 'true' : '');
        } else {
          setAttrIfChanged(host, 'data-ag-pa-date-group', '');
          setAttrIfChanged(host, 'data-ag-pa-date-first', '');
        }
        prevNonPrioBucket = bucket;
      }

      // Apply stable slot ordering within 优先事项 (and reordered date-group fork clusters)
      const orderedMetas = [];
      if (priorityMetas.length > 0) {
        const currentByCid = new Map();
        const anonymousMetas = [];
        for (const m of priorityMetas) {
          if (m.cid) currentByCid.set(m.cid, m);
          else anonymousMetas.push(m);
        }

        if (atTop) {
          const hadOrder = priorityOrder.length > 0;
          const existingSet = new Set(priorityOrder);
          const newlyTop = [];
          const newlyBottom = [];
          const FRESH_ENTER_WINDOW_MS = 5 * 60 * 1000;
          for (const m of priorityMetas) {
            if (!m.cid || existingSet.has(m.cid)) continue;
            existingSet.add(m.cid);
            // Only genuinely fresh/active conversations prepend to top;
            // older idle conversations backfilling a slot append to bottom.
            const isFresh = m.running || m.unread || (m.ageMs !== null && m.ageMs <= FRESH_ENTER_WINDOW_MS);
            if (hadOrder && !isFresh) {
              newlyBottom.push(m.cid);
            } else {
              newlyTop.push(m.cid);
            }
          }
          if (newlyTop.length > 0 || newlyBottom.length > 0) {
            // Keep historical order (up to 60 entries) so transient 1-frame drops
            // never evict an existing conversation and cause it to re-enter at the top.
            priorityOrder = [...newlyTop, ...priorityOrder, ...newlyBottom].slice(0, 60);
            savePriorityOrder();
          }
        }

        const rawOrdered = [];
        const usedCids = new Set();
        for (const cid of priorityOrder) {
          const m = currentByCid.get(cid);
          if (m) {
            rawOrdered.push(m);
            usedCids.add(cid);
          }
        }
        for (const m of priorityMetas) {
          if (m.cid && !usedCids.has(m.cid)) {
            rawOrdered.push(m);
            usedCids.add(m.cid);
          }
        }
        for (const m of anonymousMetas) {
          rawOrdered.push(m);
        }

        const { ordered: prioClustered, treeRoleByRow } = clusterForkFamilies(rawOrdered, (m) => m);
        for (const m of prioClustered) {
          orderedMetas.push(m);
          syncForkTreeRail(m.row, treeRoleByRow.get(m.row) || '');
        }

        if (!hasPriorityToolbar && orderedMetas.length > 0) {
          const topHost = orderedMetas[0].row.parentElement;
          if (topHost) {
            setAttrIfChanged(topHost, 'data-ag-pa-date-group', '优先事项');
            setAttrIfChanged(topHost, 'data-ag-pa-date-first', 'true');
          }
        }
      }

      const laidOutEls = new Set();
      if (orderedMetas.length > 0 || nonPrioReordered) {
        const firstNonPrioIdx = orderedNonPriorityMetas.length > 0 ? orderedNonPriorityMetas[0].meta.idx : Infinity;
        const hasNonContiguousPromotion = orderedMetas.some((m) => m.idx > firstNonPrioIdx);
        const layoutQueue =
          hasNonContiguousPromotion || nonPrioReordered
            ? [...orderedMetas, ...orderedNonPriorityMetas.map((x) => x.meta)]
            : orderedMetas;

        let minY = Infinity;
        for (const m of layoutQueue) {
          const y = parseInlineTranslateY(m.el);
          if (y < minY) minY = y;
        }
        if (!Number.isFinite(minY)) minY = 0;

        let curY = minY;
        for (const m of layoutQueue) {
          laidOutEls.add(m.el);
          if (rowResizeObs && m.el && !observedRowEls.has(m.el)) {
            observedRowEls.add(m.el);
            try { rowResizeObs.observe(m.el); } catch {}
          }
          const elH = Math.ceil(m.el.getBoundingClientRect().height || m.el.offsetHeight || 0);
          const rowH = Math.ceil((m.row?.getBoundingClientRect?.().height || 0) + 5);
          const h = Math.max(elH, rowH, 48);
          const nextSlotY = `${Math.round(curY)}px`;
          if (m.el.style.getPropertyValue('--ag-pa-slot-y') !== nextSlotY) {
            m.el.style.setProperty('--ag-pa-slot-y', nextSlotY);
          }
          setAttrIfChanged(m.el, 'data-ag-pa-slot-y', '1');
          curY += h;
        }
      }
      for (const { meta } of orderedNonPriorityMetas) {
        if (!laidOutEls.has(meta.el)) {
          clearSlotTransform(meta.el);
        }
      }
    };

    function scheduleSync() {
      if (!isAlive() || ac.signal.aborted) return;
      if (syncRaf) return;
      syncRaf = requestAnimationFrame(() => {
        syncRaf = 0;
        if (!isAlive() || ac.signal.aborted) return;
        syncDateGroups();
      });
    }

    const triggerPriorityRegroup = ({ pruneOrder = false } = {}) => {
      priorityMap.clear();
      useRecentFallback = false;
      saveRegroupCutoff(Date.now());
      if (pruneOrder) {
        const keepActive = new Set();
        document.querySelectorAll('[data-testid="conversation-row-sidebar"][data-cascade-id]').forEach((row) => {
          const cid = String(row.getAttribute('data-cascade-id') || '').trim();
          if (!cid) return;
          const running = isRunningRow(row) || sqParentStateMap.get(cid) === 'running';
          const unread = isUnreadOrPendingRow(row, isRunningRow(row)) || sqParentStateMap.get(cid) === 'unread';
          const pinned = isRowPinned(row);
          if (running || unread || pinned) {
            keepActive.add(cid);
          }
        });
        priorityOrder = priorityOrder.filter((cid) => keepActive.has(cid));
        savePriorityOrder();
      }
      indexBucketCache.clear();
      lastPriorityRowIndex = -1;
      scheduleSync();
      if (regroupTimer) clearTimeout(regroupTimer);
      regroupTimer = setTimeout(() => {
        regroupTimer = null;
        scheduleSync();
      }, 120);
    };

    let suppressNextClickUntil = 0;
    let dragState = null; // { cid, familyId, row, startX, startY, active, targetIndex, slots, lineEl }

    const clearPriorityDrag = () => {
      if (!dragState) return;
      try { dragState.row?.classList?.remove('ag-pa-dragging'); } catch {}
      try { dragState.lineEl?.remove(); } catch {}
      document.body?.classList?.remove('ag-pa-priority-dragging');
      dragState = null;
    };

    const getPriorityVisualSlots = () => {
      const listEl = document.querySelector('[data-testid="conversation-list-sidebar"]');
      if (!listEl) return [];
      const rows = [...listEl.querySelectorAll('[data-testid="conversation-row-sidebar"][data-ag-pa-priority-state]')].filter(
        (r) => Boolean(r.getAttribute('data-ag-pa-priority-state'))
      );
      const items = rows
        .map((r) => {
          const rc = r.getBoundingClientRect();
          const cid = String(r.getAttribute('data-cascade-id') || '').trim();
          const fam = String(r.getAttribute('data-ag-pa-fork-family') || '').trim();
          return { row: r, cid, fam, top: rc.top, bottom: rc.bottom, mid: (rc.top + rc.bottom) / 2, left: rc.left, width: rc.width };
        })
        .filter((x) => x.cid && x.bottom > x.top)
        .sort((a, b) => a.top - b.top);

      // Collapse contiguous fork-family members into atomic visual blocks so drops never split a family
      const blocks = [];
      for (const it of items) {
        const prev = blocks[blocks.length - 1];
        if (it.fam && prev && prev.fam === it.fam) {
          prev.cids.push(it.cid);
          prev.bottom = Math.max(prev.bottom, it.bottom);
          prev.mid = (prev.top + prev.bottom) / 2;
        } else {
          blocks.push({
            key: it.fam || it.cid,
            fam: it.fam,
            cids: [it.cid],
            top: it.top,
            bottom: it.bottom,
            mid: it.mid,
            left: it.left,
            width: it.width
          });
        }
      }
      return blocks;
    };

    const updatePriorityDropIndicator = (clientY) => {
      if (!dragState || !dragState.slots.length) return;
      const slots = dragState.slots;
      let targetIdx = slots.length;
      for (let i = 0; i < slots.length; i++) {
        if (clientY < slots[i].mid) {
          targetIdx = i;
          break;
        }
      }
      dragState.targetIndex = targetIdx;
      const lineY = targetIdx === 0 ? slots[0].top - 2 : targetIdx >= slots.length ? slots[slots.length - 1].bottom + 2 : (slots[targetIdx - 1].bottom + slots[targetIdx].top) / 2;
      const refSlot = slots[Math.min(targetIdx, slots.length - 1)];
      if (!dragState.lineEl) {
        const line = document.createElement('div');
        line.className = 'ag-pa-drop-line';
        document.body.appendChild(line);
        dragState.lineEl = line;
      }
      dragState.lineEl.style.top = `${Math.round(lineY)}px`;
      dragState.lineEl.style.left = `${Math.round(refSlot.left + 8)}px`;
      dragState.lineEl.style.width = `${Math.max(40, Math.round(refSlot.width - 16))}px`;
    };

    const commitPriorityDrop = () => {
      if (!dragState || !dragState.active) return;
      const { slots, key, targetIndex } = dragState;
      const fromIdx = slots.findIndex((b) => b.key === key);
      if (fromIdx < 0 || targetIndex < 0) return;
      let insertIdx = targetIndex;
      if (insertIdx === fromIdx || insertIdx === fromIdx + 1) return;
      const nextBlocks = [...slots];
      const [moved] = nextBlocks.splice(fromIdx, 1);
      if (insertIdx > fromIdx) insertIdx -= 1;
      nextBlocks.splice(insertIdx, 0, moved);

      const visibleOrder = nextBlocks.flatMap((b) => b.cids);
      const visibleSet = new Set(visibleOrder);
      const tail = priorityOrder.filter((cid) => !visibleSet.has(cid));
      priorityOrder = [...visibleOrder, ...tail].slice(0, 60);
      savePriorityOrder();
      scheduleSync();
    };

    document.addEventListener(
      'pointerdown',
      (ev) => {
        if (ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.altKey || ev.shiftKey) return;
        const t = ev.target instanceof Element ? ev.target : null;
        if (!t || t.closest('button, [role="button"], .agy-row-actions, [data-testid="ag-pa-regroup-priority-button"]')) return;
        const row = t.closest('[data-testid="conversation-row-sidebar"][data-ag-pa-priority-state]');
        if (!row || !row.getAttribute('data-ag-pa-priority-state')) return;
        const cid = String(row.getAttribute('data-cascade-id') || '').trim();
        if (!cid) return;
        // Stop native virtualizer drag handler (whose dashed drop line uses un-reordered Y offsets)
        ev.stopPropagation();
        const fam = String(row.getAttribute('data-ag-pa-fork-family') || '').trim();
        dragState = {
          cid,
          key: fam || cid,
          row,
          startX: ev.clientX,
          startY: ev.clientY,
          active: false,
          targetIndex: -1,
          slots: [],
          lineEl: null
        };
      },
      { capture: true, signal: ac.signal }
    );

    document.addEventListener(
      'pointermove',
      (ev) => {
        if (!dragState) return;
        const dx = Math.abs(ev.clientX - dragState.startX);
        const dy = Math.abs(ev.clientY - dragState.startY);
        if (!dragState.active) {
          if (dy < 6 && dx < 6) return;
          dragState.active = true;
          dragState.slots = getPriorityVisualSlots();
          dragState.row.classList.add('ag-pa-dragging');
          document.body?.classList?.add('ag-pa-priority-dragging');
        }
        updatePriorityDropIndicator(ev.clientY);
      },
      { passive: true, signal: ac.signal }
    );

    const onPriorityPointerEnd = () => {
      if (!dragState) return;
      if (dragState.active) {
        suppressNextClickUntil = Date.now() + 250;
        commitPriorityDrop();
      }
      clearPriorityDrag();
    };
    window.addEventListener('pointerup', onPriorityPointerEnd, { passive: true, signal: ac.signal });
    window.addEventListener('pointercancel', clearPriorityDrag, { passive: true, signal: ac.signal });

    document.addEventListener(
      'click',
      (ev) => {
        if (suppressNextClickUntil && Date.now() < suppressNextClickUntil) {
          suppressNextClickUntil = 0;
          ev.preventDefault();
          ev.stopPropagation();
          return;
        }
        const t = ev.target instanceof Element ? ev.target : null;
        if (
          t &&
          (t.closest('[data-testid^="group-by-option-"], [data-testid="customize-group-by"]') ||
            t.querySelector?.('[data-testid^="group-by-option-"]'))
        ) {
          triggerPriorityRegroup();
        }
      },
      { capture: true, signal: ac.signal }
    );

    window.__ag_pa_set_timestamps = (map) => {
      if (!map || typeof map !== 'object') return;
      let changed = false;
      for (const [cid, ts] of Object.entries(map)) {
        const n = Number(ts);
        if (cid && Number.isFinite(n) && n > 0 && timestampMap.get(cid) !== n) {
          timestampMap.set(cid, n);
          changed = true;
        }
      }
      if (changed) {
        indexBucketCache.clear();
        scheduleSync();
      } else if (!document.querySelector('[data-ag-pa-date-group]')) {
        scheduleSync();
      }
    };

    const requestTimestamps = () => {
      if (document.hidden) return;
      if (typeof window.__agPaRequestTimestamps === 'function') {
        try { window.__agPaRequestTimestamps(''); } catch {}
      }
    };

    pollTimer = setInterval(() => {
      if (document.hidden) return;
      requestTimestamps();
      scheduleSync();
    }, 15000);
    syncDateGroups();
    requestTimestamps();

    onSqParentStateChange = scheduleSync;

    cleanupFns.push(() => {
      clearPriorityDrag();
      try { rowResizeObs?.disconnect(); } catch {}
      rowResizeObs = null;
      if (onSqParentStateChange === scheduleSync) onSqParentStateChange = null;
      ac.abort();
      clearInterval(pollTimer);
      pollTimer = null;
      if (regroupTimer) clearTimeout(regroupTimer);
      regroupTimer = null;
      if (syncRaf) cancelAnimationFrame(syncRaf);
      syncRaf = 0;
      lastGroupBy = '';
      useRecentFallback = true;
      try { obs?.disconnect(); } catch {}
      obs = null;
      observedTarget = null;
      scrollerEl = null;
      clearAllDateAttrs();
      resetIndices();
      priorityMap.clear();
      timestampMap.clear();
      try { delete window.__ag_pa_set_timestamps; } catch { window.__ag_pa_set_timestamps = null; }
    });
  }

  /* ------------------------------------------------------------------ *
   * 6. Native Conversation Rename Hook (for autoChineseTitles / ctl)   *
   * ------------------------------------------------------------------ */
  function mountConversationRenameHook() {
    let cachedAgentService = null;

    const resolveAgentService = () => {
      if (cachedAgentService && typeof cachedAgentService.updateConversationAnnotations === 'function') {
        return cachedAgentService;
      }
      const roots = [
        document.getElementById('root'),
        document.body && document.body.firstElementChild
      ].filter(Boolean);

      for (let r = 0; r < roots.length; r++) {
        const root = roots[r];
        const fk = Object.keys(root).find(
          (k) => k.startsWith('__reactContainer$') || k.startsWith('__reactFiber$')
        );
        if (!fk) continue;
        const start = root[fk] && (root[fk].current || root[fk]);
        if (!start) continue;
        const seen = new Set();
        const stack = [start];
        let steps = 0;
        while (stack.length > 0 && steps < 5000) {
          steps++;
          const fiber = stack.pop();
          if (!fiber || seen.has(fiber)) continue;
          seen.add(fiber);
          const val = fiber.memoizedProps && fiber.memoizedProps.value;
          if (val && typeof val === 'object' && typeof val.updateConversationAnnotations === 'function') {
            cachedAgentService = val;
            return val;
          }
          if (fiber.child) stack.push(fiber.child);
          if (fiber.sibling) stack.push(fiber.sibling);
        }
      }
      return null;
    };

    window.__ag_pa_rename_conversation = async (cascadeId, newTitle) => {
      const cid = String(cascadeId || '').trim();
      const title = String(newTitle || '').trim();
      if (!cid || !title) {
        return { ok: false, error: 'Missing cascadeId or newTitle' };
      }
      const agentService = resolveAgentService();
      if (!agentService) {
        return { ok: false, error: 'agentService unavailable' };
      }
      try {
        await agentService.updateConversationAnnotations([cid], { title }, true);
        return { ok: true, cascadeId: cid, title };
      } catch (err) {
        cachedAgentService = null;
        return { ok: false, error: String((err && err.message) || err || 'rename failed') };
      }
    };

    cleanupFns.push(() => {
      cachedAgentService = null;
      try {
        delete window.__ag_pa_rename_conversation;
      } catch {
        window.__ag_pa_rename_conversation = null;
      }
    });
  }

  /* ------------------------------------------------------------------ *
   * 7. Next-Prompt Ghost Suggestion Persistence Across Switch / Reload *
   * ------------------------------------------------------------------ */
  function mountSuggesterPersistence() {
    const STORAGE_KEY = 'ag_pa_suggester_persist_v1';
    const MAX_PERSIST_ENTRIES = 60;
    const NATIVE_OVERLAY_SEL = '[data-testid="prism-ghost-overlay"]';
    const FALLBACK_OVERLAY_TESTID = 'prism-addons-ghost-overlay';
    const FALLBACK_ACCEPT_TESTID = 'prism-addons-ghost-accept-btn';
    const FALLBACK_ACTIVE_ATTR = 'data-ag-pa-ghost-active';

    const EXCLUDED_PANE_SEL =
      '[data-side-panel-focus-scope="true"], [data-testid="side-question-panel"], [data-testid="subagent-tab-conversation"]';

    const RUNNING_SEL =
      '[data-testid="input-cancel-button"], [data-testid="stop-button"], [data-testid="cancel-button"], [data-testid="agent-loading"], [data-testid="thinking-collapsible-trigger"][data-op-thought-state="streaming"]';

    const BLOCKING_UI_SEL = [
      '[data-testid="interaction-takeover-card"]',
      '[data-testid="slash-command-menu"]',
      '[id^="typeahead-item-"][role="option"]',
      'html[data-ag-pp-open="1"]',
      '#ag-prism-periodic-picker-root',
      'html[data-ag-cs-model-menu]',
      '[data-testid="model-selector-panel"]',
      '.ag-omni-menu',
      '.ag-cs-ctx-menu',
      '.ag-prism-sidebar-modal',
      '[role="dialog"]',
      '#ag-cs-settings-sec'
    ].join(', ');

    const BLOCKING_CONTAINER_SEL = [
      '#ag-prism-periodic-picker-root',
      '[data-testid="model-selector-panel"]',
      '.ag-omni-menu',
      '.ag-cs-ctx-menu',
      '.ag-prism-sidebar-modal',
      '[role="dialog"]',
      '#ag-cs-settings-sec',
      '[data-testid="slash-command-menu"]',
      '[data-testid="interaction-takeover-card"]'
    ].join(', ');

    const TURN_SKIP_SEL =
      '[data-testid="worked-for-collapsible"], [data-testid="tool-group-collapsible"], [data-testid="changed-files-card"], [data-testid="user-message-actions"], [data-testid="step-plan"], .ag-prism-thought-overlay, .ag-prism-thought-raw-toggle, button, script, style, svg, [aria-hidden="true"]';

    const ARIA_ACCEPT = {
      'zh-CN': '使用建议的提示词',
      'zh-TW': '使用建議的提示詞',
      en: 'Use suggested prompt',
      ja: '提案されたプロンプトを使用',
      ko: '추천 프롬프트 사용',
      es: 'Usar sugerencia de prompt',
      fr: 'Utiliser la suggestion de prompt',
      de: 'Vorgeschlagenen Prompt verwenden',
      tr: 'Önerilen istemi kullan'
    };

    const ac = new AbortController();
    const pendingRpc = new Map();
    const runningSinceByCid = new Map();
    const hydrationTimers = [];
    const backfillAttempted = new Map();
    const backfillInflight = new Set();
    const mountedAt = Date.now();
    let diskHydrated = false;
    let backfillTimer = null;
    let disposed = false;
    let isComposing = false;
    let acceptingNow = false;
    let syncTimer = null;
    let mutObs = null;
    let rehookTimer = null;
    let runningCheckTimer = null;
    let lastActiveCid = '';
    let nudgedNativeForCid = false;
    let sendIntentCid = '';
    let sendIntentUntil = 0;
    let suppressUntilMs = 0;

    let wrappedCallFn = null;
    let origCallFn = null;
    let wrappedResolveFn = null;
    let origResolveFn = null;

    const loadStore = () => {
      const map = new Map();
      try {
        const raw = window.localStorage?.getItem(STORAGE_KEY);
        if (!raw) return map;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return map;
        const entries = Object.entries(parsed)
          .filter(([k, v]) => k && v && typeof v === 'object' && typeof v.suggestion === 'string')
          .sort((a, b) => Number(a[1].updatedAt || 0) - Number(b[1].updatedAt || 0));
        const trimmed = entries.slice(-MAX_PERSIST_ENTRIES);
        for (const [k, v] of trimmed) {
          map.set(k, {
            suggestion: String(v.suggestion || ''),
            fp: String(v.fp || ''),
            dismissed: Boolean(v.dismissed),
            updatedAt: Number(v.updatedAt || 0)
          });
        }
      } catch {}
      return map;
    };

    const cache = loadStore();

    const persistStore = () => {
      try {
        while (cache.size > MAX_PERSIST_ENTRIES) {
          let oldestKey = '';
          let oldestAt = Infinity;
          for (const [k, v] of cache.entries()) {
            const t = Number(v?.updatedAt || 0);
            if (t <= oldestAt) {
              oldestAt = t;
              oldestKey = k;
            }
          }
          if (!oldestKey) break;
          cache.delete(oldestKey);
        }
        const obj = {};
        for (const [k, v] of cache.entries()) {
          obj[k] = v;
        }
        window.localStorage?.setItem(STORAGE_KEY, JSON.stringify(obj));
      } catch {}
    };

    const syncDiskBinding = (payload) => {
      if (typeof window.__agPaSyncSuggesterCache !== 'function') return;
      try {
        window.__agPaSyncSuggesterCache(JSON.stringify(payload));
      } catch {}
    };

    const saveCacheEntry = (cid, entry, opts = {}) => {
      if (!cid || !entry) return;
      const clean = {
        suggestion: String(entry.suggestion || ''),
        fp: String(entry.fp || ''),
        dismissed: Boolean(entry.dismissed),
        updatedAt: Number(entry.updatedAt || Date.now())
      };
      cache.delete(cid);
      cache.set(cid, clean);
      persistStore();
      if (!opts.fromDisk) {
        syncDiskBinding({ action: 'upsert', cascadeId: cid, entry: cache.get(cid) });
      }
    };

    const deleteCacheEntry = (cid, opts = {}) => {
      if (!cid || !cache.has(cid)) return false;
      cache.delete(cid);
      persistStore();
      if (!opts.fromDisk) {
        syncDiskBinding({ action: 'delete', cascadeId: cid });
      }
      return true;
    };

    const isVisibleEl = (el) => {
      if (!el || el.hidden === true || el.isConnected === false) return false;
      const st = el.style;
      if (st && (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0')) return false;
      if (typeof el.closest === 'function' && el.closest('[hidden], .hidden')) return false;
      if (typeof el.checkVisibility === 'function' && !el.checkVisibility()) return false;
      return true;
    };

    const isExcludedPane = (el) => Boolean(el && typeof el.closest === 'function' && el.closest(EXCLUDED_PANE_SEL));
    const isInBlockingContainer = (el) => Boolean(el && typeof el.closest === 'function' && el.closest(BLOCKING_CONTAINER_SEL));

    const hasScopedIndicator = (scopeEl, selector) => {
      if (!scopeEl || typeof scopeEl.querySelectorAll !== 'function') return false;
      const nodes = scopeEl.querySelectorAll(selector);
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        if (isExcludedPane(n)) continue;
        if (isVisibleEl(n)) return true;
      }
      return false;
    };

    const hasBlockingUiOpen = () => {
      const de = document.documentElement;
      if (de) {
        if (de.getAttribute('data-ag-pp-open') === '1') return true;
        const mm = de.getAttribute('data-ag-cs-model-menu');
        if (mm !== null && mm !== '0' && mm !== 'off' && mm !== 'false') return true;
      }
      return hasScopedIndicator(document, BLOCKING_UI_SEL);
    };

    const getActiveMainCascade = () => {
      const views = document.querySelectorAll('[data-testid="conversation-view"]');
      let activeView = null;
      for (let i = 0; i < views.length; i++) {
        const v = views[i];
        if (isExcludedPane(v)) continue;
        if (isVisibleEl(v)) {
          activeView = v;
          break;
        }
      }

      const findEditorIn = (rootEl) => {
        if (!rootEl || typeof rootEl.querySelectorAll !== 'function') return null;
        const candidates = rootEl.querySelectorAll(
          '.surface-composer [data-lexical-editor="true"], .surface-composer [contenteditable="true"], [data-testid="agent-input-box"] [contenteditable="true"], .surface-composer textarea'
        );
        for (let i = 0; i < candidates.length; i++) {
          const c = candidates[i];
          if (isExcludedPane(c)) continue;
          if (isVisibleEl(c)) return c;
        }
        return null;
      };

      const editor = findEditorIn(activeView) || findEditorIn(document.body || document.documentElement);
      const composerRoot = editor?.closest?.('.surface-composer, [data-testid="agent-input-box"]') || null;
      const cascadeHost =
        (activeView &&
          (activeView.getAttribute?.('data-cascade-id')
            ? activeView
            : activeView.closest?.('[data-cascade-id]'))) ||
        (editor && editor.closest?.('[data-cascade-id]')) ||
        null;
      const cascadeId = String(cascadeHost?.getAttribute?.('data-cascade-id') || (activeView ? 'default-main' : '')).trim();
      return { view: activeView, composerRoot, cascadeId, editor };
    };

    const isSidebarRowRunningByCid = (cid) => {
      if (!cid) return false;
      const rows = document.querySelectorAll('[data-testid="conversation-row-sidebar"]');
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        if (String(r.getAttribute('data-cascade-id') || '').trim() !== cid) continue;
        if (r.getAttribute('data-ag-cs-row-running') === '1') return true;
        if (r.querySelector('[data-testid="status-loading-spinner"], .lucide-square, .lucide-circle-stop')) return true;
        const btns = r.querySelectorAll('button, [role="button"]');
        for (let j = 0; j < btns.length; j++) {
          const b = btns[j];
          const tid = String(b.getAttribute('data-testid') || '');
          const lbl = String(b.getAttribute('aria-label') || b.getAttribute('title') || '');
          if (/(?:stop|cancel)/i.test(tid) || /(?:stop|cancel|停止|取消)/i.test(lbl)) return true;
        }
        return false;
      }
      return false;
    };

    const hasComposerStopButton = (composerEl) => {
      if (!composerEl) return false;
      if (composerEl.querySelector('.lucide-square, .lucide-circle-stop')) return true;
      const btns = composerEl.querySelectorAll('button, [role="button"]');
      for (let i = 0; i < btns.length; i++) {
        const b = btns[i];
        if (!isVisibleEl(b)) continue;
        const tid = String(b.getAttribute('data-testid') || '').trim();
        const lbl = String(b.getAttribute('aria-label') || b.getAttribute('title') || '').trim();
        if (/取消置顶|取消固定|unpin|\b(?:pin|menu|more|options|delete|archive|rename|close|dismiss|voice|context)\b/i.test(`${tid} ${lbl}`)) {
          continue;
        }
        if (/(?:^|[^a-z])(?:stop|cancel|abort)(?:[^a-z]|$)/i.test(tid) || /(?:^|\b)(?:stop|cancel|abort)(?:\b|$)|停止|取消|中止/i.test(lbl)) {
          return true;
        }
      }
      return false;
    };

    const isSnapRunning = (snap) => {
      if (!snap) return false;
      if (hasScopedIndicator(snap.view, RUNNING_SEL) || hasScopedIndicator(snap.composerRoot, RUNNING_SEL)) return true;
      if (hasComposerStopButton(snap.composerRoot)) return true;
      if (snap.cascadeId && isSidebarRowRunningByCid(snap.cascadeId)) return true;
      return false;
    };

    const getComposerText = (edEl) => {
      if (!edEl) return '';
      if (typeof edEl.value === 'string') return edEl.value;
      if (typeof edEl.__lexicalTextContent === 'string') return edEl.__lexicalTextContent;
      return String(edEl.textContent || '');
    };

    const isComposerEmpty = (edEl) => {
      if (!edEl) return false;
      if (getComposerText(edEl).trim().length > 0) return false;
      if (edEl.querySelector?.('[data-lexical-ghost-text], .lexical-ghost-text')) return false;
      return true;
    };

    const extractCleanNodeText = (node) => {
      if (!node) return '';
      const walk = (n) => {
        if (!n) return '';
        if (n.nodeType === 3) return n.nodeValue || '';
        if (n.nodeType !== 1) return '';
        if (typeof n.matches === 'function') {
          try {
            if (n.matches(TURN_SKIP_SEL)) return '';
          } catch {}
        }
        const tag = String(n.tagName || '').toUpperCase();
        if (tag === 'BR') return '\n';
        let acc = '';
        for (let c = n.firstChild; c; c = c.nextSibling) {
          acc += walk(c);
        }
        if (/^(?:P|DIV|LI|PRE|H[1-6]|BLOCKQUOTE|SECTION|ARTICLE)$/.test(tag)) {
          return acc + '\n';
        }
        return acc;
      };
      return walk(node)
        .replace(/^(?:Agent said|You said)\s*\n+/i, '')
        .replace(/^Worked for [^\n]+\n+/i, '')
        .replace(/^(?:Agent working|Running[^\n]*)\s*\n*/gim, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    };

    const extractTurnsFromView = (viewEl) => {
      if (!viewEl || typeof viewEl.querySelectorAll !== 'function') return [];
      const rawNodes = Array.from(
        viewEl.querySelectorAll(
          '[data-testid="user-message-content"], [data-testid="user-message-bubble"], [data-testid="planner-response-text"], [data-testid="agent-response"]'
        )
      ).filter((el) => !isExcludedPane(el));
      if (rawNodes.length === 0) return [];

      const filtered = rawNodes.filter((node) => {
        for (let i = 0; i < rawNodes.length; i++) {
          const other = rawNodes[i];
          if (other !== node && node.contains(other)) return false;
        }
        return true;
      });

      const turns = [];
      for (const el of filtered) {
        const tid = String(el.getAttribute('data-testid') || '');
        const role = tid.startsWith('user-') ? 'user' : 'assistant';
        const text = extractCleanNodeText(el);
        if (!text) continue;
        const prev = turns[turns.length - 1];
        if (prev && prev.role === role) {
          prev.text = `${prev.text}\n\n${text}`.slice(-2400);
        } else {
          turns.push({ role, text });
        }
      }
      return turns.slice(-6);
    };

    const computeFpFromText = (text) => {
      const norm = String(text || '').replace(/\s+/g, ' ').trim();
      return norm ? norm.slice(-140) : '';
    };

    const computeFpFromRpcTurns = (turns) => {
      if (!Array.isArray(turns) || turns.length === 0) return '';
      const last = turns[turns.length - 1];
      if (!last || last.role !== 'assistant') return '';
      return computeFpFromText(last.text);
    };

    const inspectActiveViewTurns = (viewEl) => {
      const turns = extractTurnsFromView(viewEl);
      if (turns.length === 0) return { ready: false, role: '', fp: '' };
      const last = turns[turns.length - 1];
      return {
        ready: true,
        role: last.role,
        fp: last.role === 'assistant' ? computeFpFromText(last.text) : ''
      };
    };

    const isSuggesterFeatureEnabled = () => {
      try {
        const dbg = window.__agPrismSuggester?.getDebugState?.();
        if (dbg && dbg.config && dbg.config.enabled === false) return false;
      } catch {}
      const attr = document.documentElement?.getAttribute?.('data-ag-prism-suggester');
      if (attr === 'off' || attr === 'false' || attr === 'disabled') return false;
      return true;
    };

    const getCaretHost = (edEl) => {
      if (!edEl) return null;
      return edEl.closest?.('[data-ag-cs-caret-host]') || edEl.parentElement || null;
    };

    const removeFallbackOverlay = () => {
      document.querySelectorAll(`[data-testid="${FALLBACK_OVERLAY_TESTID}"]`).forEach((n) => n.remove());
      document.querySelectorAll(`[${FALLBACK_ACTIVE_ATTR}]`).forEach((el) => {
        el.removeAttribute(FALLBACK_ACTIVE_ATTR);
        el.style?.removeProperty?.('--ag-pa-ghost-min-h');
      });
    };

    const insertTextIntoComposer = (edEl, text) => {
      if (!edEl || !text) return false;
      try { edEl.focus?.(); } catch {}
      if (typeof edEl.value === 'string') {
        edEl.value = text;
        try { edEl.selectionStart = edEl.selectionEnd = text.length; } catch {}
        try { edEl.dispatchEvent(new Event('input', { bubbles: true })); } catch {}
        return true;
      }
      try {
        const lex = edEl.__lexicalEditor;
        if (lex && lex._commands && typeof lex._commands.keys === 'function' && typeof lex.dispatchCommand === 'function') {
          try { lex.focus?.(); } catch {}
          for (const cmdKey of lex._commands.keys()) {
            if (cmdKey && cmdKey.type === 'CONTROLLED_TEXT_INSERTION_COMMAND') {
              lex.dispatchCommand(cmdKey, text);
              return true;
            }
          }
        }
      } catch {}
      try {
        if (typeof document.execCommand === 'function' && document.execCommand('insertText', false, text)) {
          return true;
        }
      } catch {}
      try {
        edEl.textContent = text;
        const EvCtor = window.InputEvent || window.Event;
        if (typeof EvCtor === 'function') {
          edEl.dispatchEvent(new EvCtor('input', { bubbles: true, data: text, inputType: 'insertText' }));
        }
        return true;
      } catch {}
      return false;
    };

    const resolveDocLang = () => {
      const raw = String(
        document.documentElement?.getAttribute?.('data-ag-cs-lang') ||
        document.documentElement?.getAttribute?.('data-ag-prism-lang') ||
        navigator?.language ||
        'zh-CN'
      ).toLowerCase();
      if (raw.startsWith('zh-tw') || raw.startsWith('zh-hk')) return 'zh-TW';
      if (raw.startsWith('zh')) return 'zh-CN';
      if (raw.startsWith('ja')) return 'ja';
      if (raw.startsWith('ko')) return 'ko';
      if (raw.startsWith('es')) return 'es';
      if (raw.startsWith('fr')) return 'fr';
      if (raw.startsWith('de')) return 'de';
      if (raw.startsWith('tr')) return 'tr';
      return 'en';
    };

    const captureVisibleNativeOverlay = (activeSnap) => {
      const overlay = document.querySelector(NATIVE_OVERLAY_SEL);
      if (!overlay || !isVisibleEl(overlay)) return false;
      const cid = String(overlay.getAttribute('data-cascade-owner') || activeSnap?.cascadeId || '').trim();
      const text = String(overlay.querySelector('.ag-prism-ghost-text')?.textContent || '').trim();
      if (cid && text && activeSnap?.view && activeSnap.cascadeId === cid) {
        const turnInfo = inspectActiveViewTurns(activeSnap.view);
        if (turnInfo.ready && turnInfo.role === 'assistant' && turnInfo.fp) {
          const prev = cache.get(cid);
          if (!prev || prev.suggestion !== text || prev.fp !== turnInfo.fp || prev.dismissed) {
            saveCacheEntry(cid, {
              suggestion: text,
              fp: turnInfo.fp,
              dismissed: false,
              updatedAt: Date.now()
            });
          }
        }
      }
      return true;
    };

    const renderFallbackOverlay = (snap, suggestionText) => {
      const host = getCaretHost(snap.editor);
      if (!host) {
        removeFallbackOverlay();
        return false;
      }
      document.querySelectorAll(`[data-testid="${FALLBACK_OVERLAY_TESTID}"]`).forEach((n) => {
        if (n.parentElement !== host) n.remove();
      });

      let overlay = host.querySelector(`[data-testid="${FALLBACK_OVERLAY_TESTID}"]`);
      if (!overlay) {
        overlay = document.createElement('div');
        overlay.className = 'ag-pa-ghost-overlay';
        overlay.setAttribute('data-testid', FALLBACK_OVERLAY_TESTID);
        overlay.setAttribute('translate', 'no');
        overlay.setAttribute('data-no-translate', 'true');
        overlay.setAttribute('data-ag-owned', '1');
        host.appendChild(overlay);
      }
      overlay.setAttribute('data-cascade-owner', snap.cascadeId);
      while (overlay.firstChild) overlay.removeChild(overlay.firstChild);

      const textSpan = document.createElement('span');
      textSpan.className = 'ag-pa-ghost-text';
      textSpan.setAttribute('aria-hidden', 'true');
      textSpan.textContent = suggestionText;
      overlay.appendChild(textSpan);

      const tabBtn = document.createElement('button');
      tabBtn.type = 'button';
      tabBtn.tabIndex = -1;
      tabBtn.className = 'ag-pa-ghost-tab-btn';
      tabBtn.setAttribute('data-testid', FALLBACK_ACCEPT_TESTID);
      tabBtn.setAttribute('aria-label', ARIA_ACCEPT[resolveDocLang()] || ARIA_ACCEPT.en);
      tabBtn.addEventListener('pointerdown', (ev) => ev.preventDefault());
      tabBtn.addEventListener('mousedown', (ev) => ev.preventDefault());
      tabBtn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        acceptFallbackGhost();
      });

      const kbd = document.createElement('kbd');
      kbd.className = 'ag-pa-ghost-kbd';
      kbd.textContent = '\u21e5 Tab';
      tabBtn.appendChild(kbd);
      overlay.appendChild(tabBtn);

      host.setAttribute(FALLBACK_ACTIVE_ATTR, '1');
      try {
        const neededH = Math.min(104, Math.max(40, (overlay.offsetHeight || 22) + 14));
        host.style?.setProperty?.('--ag-pa-ghost-min-h', `${neededH}px`);
      } catch {}
      return true;
    };

    const clearHydrationTimers = () => {
      while (hydrationTimers.length) {
        clearTimeout(hydrationTimers.pop());
      }
    };

    const clearRunningTimer = () => {
      if (runningCheckTimer) {
        clearTimeout(runningCheckTimer);
        runningCheckTimer = null;
      }
    };

    const clearBackfillTimer = () => {
      if (backfillTimer) {
        clearTimeout(backfillTimer);
        backfillTimer = null;
      }
    };

    const isLocalSuggesterBackend = () => {
      try {
        const dbg = window.__agPrismSuggester?.getDebugState?.();
        if (!dbg || !dbg.config?.enabled || !dbg.backend?.aiReady) return false;
        const pid = String(dbg.backend.profileId || '').toLowerCase();
        const pname = String(dbg.backend.profileName || '');
        return pid === 'ollama-local' || /ollama/i.test(pname);
      } catch {
        return false;
      }
    };

    const scheduleIdleBackfill = (cid, fp) => {
      if (disposed || !cid || !fp) return;
      if (!diskHydrated && Date.now() - mountedAt <= 800) return;
      if (!isLocalSuggesterBackend()) return;
      if (cache.has(cid) || backfillAttempted.get(cid) === fp || backfillInflight.has(cid)) return;
      clearBackfillTimer();
      backfillTimer = setTimeout(async () => {
        backfillTimer = null;
        if (disposed || !isSuggesterFeatureEnabled() || !isLocalSuggesterBackend()) return;
        const snap = getActiveMainCascade();
        if (snap.cascadeId !== cid || !snap.view || !snap.editor) return;
        if (isSnapRunning(snap) || isComposing || hasBlockingUiOpen() || !isComposerEmpty(snap.editor)) return;
        if (document.querySelector(NATIVE_OVERLAY_SEL) || cache.has(cid)) return;
        try {
          if (window.__agPrismSuggester?.getDebugState?.()?.loading) return;
        } catch {}
        const turnInfo = inspectActiveViewTurns(snap.view);
        if (!turnInfo.ready || turnInfo.role !== 'assistant' || turnInfo.fp !== fp) return;
        backfillAttempted.set(cid, fp);
        backfillInflight.add(cid);
        try {
          await window.__agPrismSuggester?.triggerSuggest?.({ fromAuto: false });
        } catch {
        } finally {
          backfillInflight.delete(cid);
        }
      }, 450);
    };

    const syncFallback = () => {
      if (disposed) return;
      if (!isSuggesterFeatureEnabled()) {
        removeFallbackOverlay();
        return;
      }

      const snap = getActiveMainCascade();
      const nativeVisible = captureVisibleNativeOverlay(snap);
      if (nativeVisible) {
        removeFallbackOverlay();
        clearHydrationTimers();
        clearBackfillTimer();
        return;
      }

      if (!snap.cascadeId || !snap.view || !snap.editor) {
        lastActiveCid = snap.cascadeId || '';
        nudgedNativeForCid = false;
        clearBackfillTimer();
        removeFallbackOverlay();
        return;
      }

      const cid = snap.cascadeId;
      if (cid !== lastActiveCid) {
        lastActiveCid = cid;
        nudgedNativeForCid = false;
        clearHydrationTimers();
        clearBackfillTimer();
        if (cache.has(cid)) {
          for (const delay of [80, 260, 600, 1100]) {
            hydrationTimers.push(setTimeout(() => scheduleSync(0), delay));
          }
        }
      }

      const now = Date.now();

      if (sendIntentCid === cid && now < sendIntentUntil && isComposerEmpty(snap.editor)) {
        sendIntentCid = '';
        sendIntentUntil = 0;
        deleteCacheEntry(cid);
        suppressUntilMs = now + 700;
        removeFallbackOverlay();
        return;
      }

      if (isSnapRunning(snap)) {
        clearBackfillTimer();
        removeFallbackOverlay();
        if (!runningSinceByCid.has(cid)) {
          runningSinceByCid.set(cid, now);
          clearRunningTimer();
          runningCheckTimer = setTimeout(() => scheduleSync(0), 650);
        } else if (now - runningSinceByCid.get(cid) >= 600) {
          deleteCacheEntry(cid);
        }
        return;
      }

      runningSinceByCid.delete(cid);
      clearRunningTimer();

      if (suppressUntilMs > 0 && now < suppressUntilMs) {
        removeFallbackOverlay();
        return;
      }

      if (isComposing || hasBlockingUiOpen() || !isComposerEmpty(snap.editor)) {
        removeFallbackOverlay();
        return;
      }

      const turnInfo = inspectActiveViewTurns(snap.view);
      const entry = cache.get(cid);
      if (!entry || (!entry.suggestion && !entry.dismissed)) {
        removeFallbackOverlay();
        if (turnInfo.ready && turnInfo.role === 'assistant' && turnInfo.fp) {
          scheduleIdleBackfill(cid, turnInfo.fp);
        }
        return;
      }

      if (!turnInfo.ready) {
        return;
      }
      if (turnInfo.role !== 'assistant' || (entry.fp && turnInfo.fp !== entry.fp)) {
        deleteCacheEntry(cid);
        removeFallbackOverlay();
        if (turnInfo.role === 'assistant' && turnInfo.fp) {
          scheduleIdleBackfill(cid, turnInfo.fp);
        }
        return;
      }

      if (entry.dismissed || !entry.suggestion) {
        removeFallbackOverlay();
        return;
      }

      if (!nudgedNativeForCid) {
        nudgedNativeForCid = true;
        try { window.__agPrismSuggester?.checkAgentStateTransition?.(); } catch {}
        if (captureVisibleNativeOverlay(snap)) {
          removeFallbackOverlay();
          clearHydrationTimers();
          return;
        }
      }

      renderFallbackOverlay(snap, entry.suggestion);
    };

    const scheduleSync = (delayMs = 40) => {
      if (disposed) return;
      if (syncTimer) {
        if (delayMs > 0) return;
        clearTimeout(syncTimer);
        syncTimer = null;
      }
      syncTimer = setTimeout(() => {
        syncTimer = null;
        syncFallback();
      }, delayMs);
    };

    const isFocusAllowedForShortcut = (target, snap) => {
      if (hasBlockingUiOpen()) return false;
      const activeEl = document.activeElement && document.activeElement.nodeType === 1 ? document.activeElement : null;
      const targetEl = target && target.nodeType === 1 ? target : null;
      const isNeutralTag = (el) => {
        if (!el) return true;
        const tag = String(el.tagName || '').toUpperCase();
        return tag === 'BODY' || tag === 'HTML';
      };
      const focusEl =
        targetEl && !isNeutralTag(targetEl)
          ? targetEl
          : activeEl && !isNeutralTag(activeEl)
          ? activeEl
          : targetEl || activeEl;
      if (!focusEl || isNeutralTag(focusEl)) return true;
      if (isExcludedPane(focusEl) || isInBlockingContainer(focusEl)) return false;
      if (snap?.editor && (focusEl === snap.editor || snap.editor.contains(focusEl))) return true;
      if (typeof focusEl.closest === 'function' && focusEl.closest('.surface-composer')) {
        return Boolean(
          focusEl.closest(
            `[data-lexical-editor="true"], [contenteditable="true"], textarea, [data-testid="${FALLBACK_ACCEPT_TESTID}"]`
          )
        );
      }
      return false;
    };

    const acceptFallbackGhost = () => {
      if (acceptingNow || disposed || !isSuggesterFeatureEnabled()) return false;
      if (document.querySelector(NATIVE_OVERLAY_SEL)) return false;
      const overlay = document.querySelector(`[data-testid="${FALLBACK_OVERLAY_TESTID}"]`);
      if (!overlay) return false;
      const snap = getActiveMainCascade();
      if (!snap.cascadeId || !snap.editor || !isComposerEmpty(snap.editor)) return false;
      const entry = cache.get(snap.cascadeId);
      if (!entry || entry.dismissed || !entry.suggestion) return false;
      acceptingNow = true;
      try {
        suppressUntilMs = Date.now() + 80;
        removeFallbackOverlay();
        return insertTextIntoComposer(snap.editor, entry.suggestion);
      } finally {
        acceptingNow = false;
      }
    };

    const installRpcWrappers = () => {
      if (disposed) return;

      const curCall = window.__agPrismSuggestCall;
      if (typeof curCall === 'function' && !curCall.__agPaWrapped) {
        origCallFn = curCall;
        wrappedCallFn = function (rawJson) {
          if (!disposed) {
            try {
              const req = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
              if (req && req.action === 'suggest' && req.id !== undefined && req.payload?.cascadeId) {
                const now = Date.now();
                for (const [k, v] of pendingRpc.entries()) {
                  if (now - v.at > 60000) pendingRpc.delete(k);
                }
                pendingRpc.set(Number(req.id), {
                  cascadeId: String(req.payload.cascadeId).trim(),
                  fp: computeFpFromRpcTurns(req.payload.turns),
                  at: now
                });
              }
            } catch {}
          }
          return origCallFn.apply(this, arguments);
        };
        wrappedCallFn.__agPaWrapped = true;
        window.__agPrismSuggestCall = wrappedCallFn;
      }

      const curResolve = window.__agPrismSuggesterResolve;
      if (typeof curResolve === 'function' && !curResolve.__agPaWrapped) {
        origResolveFn = curResolve;
        wrappedResolveFn = function (id, res) {
          if (!disposed) {
            try {
              const numId = Number(id);
              const meta = pendingRpc.get(numId);
              if (meta) {
                pendingRpc.delete(numId);
                const s = typeof res?.suggestion === 'string' ? res.suggestion.trim() : '';
                if (res && res.ok && s && meta.cascadeId) {
                  let fp = meta.fp;
                  if (!fp) {
                    const snap = getActiveMainCascade();
                    if (snap.cascadeId === meta.cascadeId && snap.view) {
                      fp = inspectActiveViewTurns(snap.view).fp;
                    }
                  }
                  saveCacheEntry(meta.cascadeId, {
                    suggestion: s,
                    fp,
                    dismissed: false,
                    updatedAt: Date.now()
                  });
                  scheduleSync(30);
                }
              }
            } catch {}
          }
          return origResolveFn.apply(this, arguments);
        };
        wrappedResolveFn.__agPaWrapped = true;
        window.__agPrismSuggesterResolve = wrappedResolveFn;
        if (window.__agPrismSuggesterBridge && window.__agPrismSuggesterBridge.resolve === origResolveFn) {
          try { window.__agPrismSuggesterBridge.resolve = wrappedResolveFn; } catch {}
        }
      }
    };

    const isMainComposerTarget = (ev) => {
      const t = ev?.target;
      if (!t || isExcludedPane(t)) return false;
      return Boolean(typeof t.closest === 'function' && t.closest('.surface-composer, [data-testid="agent-input-box"]'));
    };

    window.addEventListener(
      'keydown',
      (ev) => {
        if (disposed || !isSuggesterFeatureEnabled()) return;
        const target = ev.target;
        if (isExcludedPane(target) || isInBlockingContainer(target)) return;

        const snap = getActiveMainCascade();
        const hasNative = Boolean(document.querySelector(NATIVE_OVERLAY_SEL));
        const hasFallback = Boolean(document.querySelector(`[data-testid="${FALLBACK_OVERLAY_TESTID}"]`));

        if (ev.key === 'Tab' && !ev.shiftKey && !ev.ctrlKey && !ev.altKey && !ev.metaKey) {
          if (!hasNative && hasFallback && isFocusAllowedForShortcut(target, snap)) {
            ev.preventDefault();
            ev.stopPropagation();
            if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
            acceptFallbackGhost();
          }
          return;
        }

        if (ev.key === 'Escape') {
          if ((hasNative || hasFallback) && isFocusAllowedForShortcut(target, snap)) {
            if (snap.cascadeId && cache.has(snap.cascadeId)) {
              const cur = cache.get(snap.cascadeId);
              saveCacheEntry(snap.cascadeId, { ...cur, dismissed: true, updatedAt: Date.now() });
            }
            if (!hasNative && hasFallback) {
              ev.preventDefault();
              ev.stopPropagation();
              removeFallbackOverlay();
            }
          }
          return;
        }

        if (
          ev.key === 'Enter' &&
          !ev.shiftKey &&
          !ev.altKey &&
          !ev.isComposing &&
          !isComposing &&
          isMainComposerTarget(ev) &&
          !hasBlockingUiOpen() &&
          snap.cascadeId &&
          snap.editor &&
          !isComposerEmpty(snap.editor)
        ) {
          sendIntentCid = snap.cascadeId;
          sendIntentUntil = Date.now() + 900;
          suppressUntilMs = Date.now() + 900;
          removeFallbackOverlay();
          setTimeout(() => scheduleSync(0), 180);
        }
      },
      { capture: true, signal: ac.signal }
    );

    window.addEventListener(
      'click',
      (ev) => {
        if (disposed) return;
        const target = ev.target instanceof Element ? ev.target : null;
        const sendBtn = target?.closest?.('[data-testid="send-button"]:not(:disabled)');
        if (!sendBtn || isExcludedPane(sendBtn)) return;
        const snap = getActiveMainCascade();
        if (snap.cascadeId) {
          deleteCacheEntry(snap.cascadeId);
          sendIntentCid = snap.cascadeId;
          sendIntentUntil = Date.now() + 900;
          suppressUntilMs = Date.now() + 900;
          removeFallbackOverlay();
        }
      },
      { capture: true, signal: ac.signal }
    );

    const onComposerEdit = (ev) => {
      if (acceptingNow || !isMainComposerTarget(ev)) return;
      removeFallbackOverlay();
      scheduleSync(24);
    };

    window.addEventListener('beforeinput', onComposerEdit, { capture: true, signal: ac.signal });
    window.addEventListener('paste', onComposerEdit, { capture: true, signal: ac.signal });
    window.addEventListener('cut', onComposerEdit, { capture: true, signal: ac.signal });
    window.addEventListener(
      'input',
      (ev) => {
        if (acceptingNow || !isMainComposerTarget(ev)) return;
        if (isComposing) {
          removeFallbackOverlay();
          return;
        }
        const snap = getActiveMainCascade();
        if (!snap.editor || !isComposerEmpty(snap.editor)) {
          removeFallbackOverlay();
        }
        scheduleSync(20);
      },
      { capture: true, signal: ac.signal }
    );
    window.addEventListener(
      'compositionstart',
      (ev) => {
        if (!isMainComposerTarget(ev)) return;
        isComposing = true;
        removeFallbackOverlay();
      },
      { capture: true, signal: ac.signal }
    );
    window.addEventListener(
      'compositionend',
      (ev) => {
        if (!isMainComposerTarget(ev)) return;
        isComposing = false;
        scheduleSync(20);
      },
      { capture: true, signal: ac.signal }
    );
    window.addEventListener(
      'keyup',
      (ev) => {
        if (acceptingNow || isComposing || !isMainComposerTarget(ev)) return;
        if (ev.key === 'Backspace' || ev.key === 'Delete' || ((ev.key === 'z' || ev.key === 'x') && (ev.ctrlKey || ev.metaKey))) {
          scheduleSync(20);
        }
      },
      { capture: true, signal: ac.signal }
    );

    if (document.documentElement) {
      mutObs = new MutationObserver((muts) => {
        if (disposed) return;
        for (let i = 0; i < muts.length; i++) {
          const m = muts[i];
          const t = m.target?.nodeType === 1 ? m.target : m.target?.parentElement;
          if (t && (t.getAttribute?.('data-testid') === FALLBACK_OVERLAY_TESTID || t.closest?.(`[data-testid="${FALLBACK_OVERLAY_TESTID}"]`))) {
            continue;
          }
          scheduleSync(60);
          return;
        }
      });
      mutObs.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-cascade-id', 'data-ag-cs-row-running', 'data-ag-prism-suggester', 'data-ag-pp-open', 'data-ag-cs-model-menu', 'hidden']
      });
    }

    window.__ag_pa_hydrate_suggester_cache = (diskMap) => {
      diskHydrated = true;
      if (diskMap && typeof diskMap === 'object') {
        let changed = false;
        for (const [k, rawVal] of Object.entries(diskMap)) {
          const cid = String(k || '').trim();
          if (!cid || !rawVal || typeof rawVal !== 'object') continue;
          const incomingAt = Number(rawVal.updatedAt || 0);
          const cur = cache.get(cid);
          if (!cur || incomingAt > Number(cur.updatedAt || 0)) {
            saveCacheEntry(cid, rawVal, { fromDisk: true });
            changed = true;
          }
        }
        if (changed) {
          persistStore();
        }
      }
      scheduleSync(20);
    };

    installRpcWrappers();
    rehookTimer = setInterval(installRpcWrappers, 3000);
    syncDiskBinding({ action: 'merge', entries: Object.fromEntries(cache) });
    scheduleSync(60);

    cleanupFns.push(() => {
      disposed = true;
      ac.abort();
      clearInterval(rehookTimer);
      rehookTimer = null;
      if (syncTimer) clearTimeout(syncTimer);
      syncTimer = null;
      clearHydrationTimers();
      clearRunningTimer();
      clearBackfillTimer();
      try { mutObs?.disconnect(); } catch {}
      mutObs = null;
      if (wrappedCallFn && origCallFn && window.__agPrismSuggestCall === wrappedCallFn) {
        window.__agPrismSuggestCall = origCallFn;
      }
      if (wrappedResolveFn && origResolveFn && window.__agPrismSuggesterResolve === wrappedResolveFn) {
        window.__agPrismSuggesterResolve = origResolveFn;
        if (window.__agPrismSuggesterBridge && window.__agPrismSuggesterBridge.resolve === wrappedResolveFn) {
          try { window.__agPrismSuggesterBridge.resolve = origResolveFn; } catch {}
        }
      }
      pendingRpc.clear();
      runningSinceByCid.clear();
      backfillAttempted.clear();
      backfillInflight.clear();
      try { delete window.__ag_pa_hydrate_suggester_cache; } catch { window.__ag_pa_hydrate_suggester_cache = null; }
      removeFallbackOverlay();
    });
  }

  /* ------------------------------------------------------------------ *
   * 8. Collapsed Sidebar Unread-Completed Badge on Toggle Button       *
   * ------------------------------------------------------------------ */
  function mountCollapsedUnreadBadge() {
    const SPLIT_SEL = '[data-testid="sidebar-split"]';
    const TOGGLE_SEL = '[data-testid="sidebar-toggle"]';

    let store = null;
    let storeUnsub = null;
    let toggle = null;
    let origTitle = null;
    let origTitleSaved = false;
    let syncRaf = 0;
    let retryTimer = null;
    let lastCount = 0;
    let disposed = false;

    const findPrimaryToggle = () => {
      const list = [...document.querySelectorAll(TOGGLE_SEL)];
      if (!list.length) return null;
      const isVis = (el) => {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
        const cs = getComputedStyle(el);
        return cs.display !== 'none' && cs.visibility !== 'hidden';
      };
      return list.find((el) => !el.closest(SPLIT_SEL) && isVis(el)) || list.find(isVis) || list[0];
    };

    const resolveReduxStore = () => {
      if (store && typeof store.getState === 'function') return store;
      const roots = [
        document.getElementById('root'),
        document.body && document.body.firstElementChild
      ].filter(Boolean);

      for (let r = 0; r < roots.length; r++) {
        const root = roots[r];
        const fk = Object.keys(root).find(
          (k) => k.startsWith('__reactContainer$') || k.startsWith('__reactFiber$')
        );
        if (!fk) continue;
        const start = root[fk] && (root[fk].current || root[fk]);
        if (!start) continue;
        const seen = new Set();
        const stack = [start];
        let steps = 0;
        while (stack.length > 0 && steps < 5000) {
          steps++;
          const fiber = stack.pop();
          if (!fiber || seen.has(fiber)) continue;
          seen.add(fiber);
          const candidate = fiber.memoizedProps?.value?.store;
          if (
            candidate &&
            typeof candidate.getState === 'function' &&
            typeof candidate.subscribe === 'function'
          ) {
            store = candidate;
            return candidate;
          }
          if (fiber.child) stack.push(fiber.child);
          if (fiber.sibling) stack.push(fiber.sibling);
        }
      }
      return null;
    };

    const countOtherUnreadCompleted = (state) => {
      const ts = state?.trajectorySummaries;
      const summaries = ts?.summaries;
      if (!summaries || typeof summaries !== 'object') return 0;

      const activeId =
        state?.conversation?.convoState?.type === 'active'
          ? String(state.conversation.convoState.cascadeId || '')
          : '';
      const localViewed = state?.conversation?.localLastViewedTimes || {};
      const unreadIdx = ts.indexes?.serverUnread;
      const ids =
        unreadIdx && typeof unreadIdx === 'object'
          ? Object.keys(unreadIdx)
          : Object.keys(summaries);

      let count = 0;
      for (let i = 0; i < ids.length; i++) {
        const cid = ids[i];
        if (!cid || cid === activeId) continue;
        const s = summaries[cid];
        if (!s) continue;
        if (s.annotations?.archived) continue;
        if (
          s.trajectoryMetadata?.parentConversationId ||
          s.trajectoryMetadata?.isBattleModeFork ||
          s.trajectoryMetadata?.sourceMetadata?.hideFromConversationList ||
          s.trajectoryType === 22 ||
          s.trajectoryType === 23
        ) {
          continue;
        }
        if (s.notFullyIdle || s.status === 2 || s.status === 3 || s.status === 4) {
          continue;
        }
        if (s.annotations?.markedAsUnread === true) {
          count++;
          continue;
        }
        const lastModSec = Number(s.lastModifiedTime?.seconds || 0);
        const srvView = s.annotations?.lastUserViewTime;
        const srvViewSec = srvView
          ? Number(srvView.seconds || 0) + Number(srvView.nanos || 0) / 1e9
          : 0;
        const locViewSec = Number(localViewed[cid] || 0);
        if (lastModSec > 0 && lastModSec > Math.max(srvViewSec, locViewSec)) {
          count++;
        }
      }
      return count;
    };

    const clearToggleBadgeAttrs = (el) => {
      if (!el) return;
      const badge = el.querySelector(':scope > .ag-pa-toggle-badge');
      if (badge) badge.hidden = true;
      el.removeAttribute('data-ag-pa-has-unread');
      delete el.dataset.agPaUnreadCount;
      if (origTitleSaved) {
        if (origTitle === null) {
          el.removeAttribute('title');
        } else {
          el.setAttribute('title', origTitle);
        }
        origTitle = null;
        origTitleSaved = false;
      }
    };

    const toggleObs = new MutationObserver(() => {
      scheduleSync();
    });

    const mountObs = new MutationObserver(() => {
      if (!toggle?.isConnected || !store) {
        scheduleSync();
      }
    });

    const ensureStoreSubscription = () => {
      if (storeUnsub) return true;
      const s = resolveReduxStore();
      if (!s) return false;
      if (retryTimer) {
        clearInterval(retryTimer);
        retryTimer = null;
      }
      storeUnsub = s.subscribe(() => {
        scheduleSync();
      });
      return true;
    };

    const sync = () => {
      if (disposed) return;
      ensureStoreSubscription();
      const s = resolveReduxStore();
      lastCount = s ? countOtherUnreadCompleted(s.getState()) : 0;

      const nextToggle = toggle?.isConnected ? toggle : findPrimaryToggle();
      if (nextToggle !== toggle) {
        toggleObs.disconnect();
        clearToggleBadgeAttrs(toggle);
        toggle = nextToggle;
        origTitle = null;
        origTitleSaved = false;
        if (toggle) {
          toggleObs.observe(toggle, { attributes: true, attributeFilter: ['aria-expanded'] });
        }
      }

      if (!toggle) return;
      const isCollapsed = toggle.getAttribute('aria-expanded') === 'false';
      if (isCollapsed && lastCount > 0) {
        if (!origTitleSaved) {
          origTitle = toggle.getAttribute('title');
          origTitleSaved = true;
        }
        let badge = toggle.querySelector(':scope > .ag-pa-toggle-badge');
        if (!badge) {
          badge = document.createElement('span');
          badge.className = 'ag-pa-toggle-badge';
          badge.setAttribute('aria-hidden', 'true');
          toggle.appendChild(badge);
        }
        const label = lastCount > 9 ? '9+' : String(lastCount);
        if (badge.textContent !== label) badge.textContent = label;
        badge.hidden = false;
        if (toggle.getAttribute('data-ag-pa-has-unread') !== 'true') {
          toggle.setAttribute('data-ag-pa-has-unread', 'true');
        }
        toggle.dataset.agPaUnreadCount = String(lastCount);
        toggle.setAttribute('title', `有 ${lastCount} 个已完成会话未读`);
      } else {
        clearToggleBadgeAttrs(toggle);
      }
    };

    function scheduleSync() {
      if (disposed || syncRaf) return;
      syncRaf = requestAnimationFrame(() => {
        syncRaf = 0;
        sync();
      });
    }

    window.__ag_pa_get_unread_completed_count = () => lastCount;

    if (document.body) {
      mountObs.observe(document.body, { childList: true, subtree: true });
    }
    if (!ensureStoreSubscription()) {
      retryTimer = setInterval(() => {
        if (disposed) return;
        if (ensureStoreSubscription()) {
          scheduleSync();
        }
      }, 1000);
    }
    sync();

    cleanupFns.push(() => {
      disposed = true;
      if (syncRaf) cancelAnimationFrame(syncRaf);
      syncRaf = 0;
      if (retryTimer) clearInterval(retryTimer);
      retryTimer = null;
      try { storeUnsub?.(); } catch {}
      storeUnsub = null;
      toggleObs.disconnect();
      mountObs.disconnect();
      clearToggleBadgeAttrs(toggle);
      document.querySelectorAll('.ag-pa-toggle-badge').forEach((el) => el.remove());
      try {
        delete window.__ag_pa_get_unread_completed_count;
      } catch {
        window.__ag_pa_get_unread_completed_count = null;
      }
    });
  }

  /* ------------------------------------------------------------------ *
   * 9.5. Selection Quote Auto-Focus Chat Input                         *
   * ------------------------------------------------------------------ */
  function mountQuoteAutoFocus() {
    const ac = new AbortController();
    const pendingTimers = new Set();
    let disposed = false;

    const clearPending = () => {
      for (const id of pendingTimers) clearTimeout(id);
      pendingTimers.clear();
    };

    const isVisibleEl = (el) => {
      if (!el || !el.isConnected) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };

    const PANE_SCOPE_SEL = [
      '[data-testid="side-question-tab-content"]',
      '[data-testid="side-question-panel"]',
      '[data-side-panel-focus-scope="true"]',
      '[data-testid="subagent-tab-content"]',
      '[data-testid="conversation-view"]'
    ].join(', ');

    let lastSelectionScope = null;
    let lastSelectionScopeAt = 0;

    const toEl = (node) => (node && node.nodeType === 1 ? node : node?.parentElement || null);

    const resolveScopeFromNode = (node) => {
      const el = toEl(node);
      if (!el || !el.isConnected) return null;
      return el.closest(PANE_SCOPE_SEL) || null;
    };

    const rememberSelectionScope = () => {
      try {
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed || !sel.anchorNode) return;
        const sc = resolveScopeFromNode(sel.anchorNode) || resolveScopeFromNode(sel.focusNode);
        if (sc) {
          lastSelectionScope = sc;
          lastSelectionScopeAt = Date.now();
        }
      } catch {}
    };

    const resolveQuoteScope = (triggerNode) => {
      try {
        const sel = window.getSelection();
        if (sel && sel.anchorNode) {
          const sc = resolveScopeFromNode(sel.anchorNode) || resolveScopeFromNode(sel.focusNode);
          if (sc) return sc;
        }
      } catch {}
      const fromTrigger = resolveScopeFromNode(triggerNode);
      if (fromTrigger) return fromTrigger;
      if (lastSelectionScope && lastSelectionScope.isConnected && Date.now() - lastSelectionScopeAt < 8000) {
        return lastSelectionScope;
      }
      return resolveScopeFromNode(document.activeElement);
    };

    const findVisibleEditorIn = (rootEl) => {
      if (!rootEl || !rootEl.isConnected) return null;
      const boxes = [...rootEl.querySelectorAll('[data-testid="agent-input-box"]')];
      const candidates = [];
      for (const box of boxes) {
        candidates.push(
          ...box.querySelectorAll('[contenteditable="true"][data-lexical-editor]'),
          ...box.querySelectorAll('[contenteditable="true"]'),
          ...box.querySelectorAll('textarea')
        );
      }
      if (!candidates.length) {
        candidates.push(
          ...rootEl.querySelectorAll('[contenteditable="true"][data-lexical-editor]'),
          ...rootEl.querySelectorAll('[contenteditable="true"]'),
          ...rootEl.querySelectorAll('textarea')
        );
      }
      for (const el of candidates) {
        if (isVisibleEl(el)) return el;
      }
      return null;
    };

    const findChatEditor = (scopeEl) => {
      if (scopeEl) {
        const scoped = findVisibleEditorIn(scopeEl);
        if (scoped) return scoped;
      }
      const mainView = document.querySelector('[data-testid="conversation-view"]');
      if (mainView) {
        const mainEd = findVisibleEditorIn(mainView);
        if (mainEd) return mainEd;
      }
      return findVisibleEditorIn(document.body || document.documentElement);
    };

    const isCaretInsideEditor = (editor) => {
      if (!editor) return false;
      if (document.activeElement !== editor && !editor.contains(document.activeElement)) return false;
      if (editor.tagName === 'TEXTAREA') return true;
      const sel = window.getSelection();
      if (!sel || !sel.isCollapsed || !sel.anchorNode) return false;
      if (!editor.contains(sel.anchorNode)) return false;
      // Avoid treating outer root DIV selection as a valid Lexical caret when child blocks exist
      if (sel.anchorNode === editor && editor.firstChild) return false;
      return true;
    };

    const allowStrictFocus = (editor) => {
      try {
        window.__agPrismStrictInputFocus?.allowReturnFocus?.(document, editor, 400);
      } catch {}
    };

    const placeCaretAtEnd = (editor) => {
      const sel = window.getSelection();
      if (!sel) return;
      const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
      let lastText = null;
      let cur = null;
      while ((cur = walker.nextNode())) {
        if (!cur.parentElement?.closest?.('[contenteditable="false"]')) {
          lastText = cur;
        }
      }
      const range = document.createRange();
      if (lastText) {
        range.setStart(lastText, lastText.textContent.length);
        range.collapse(true);
      } else {
        const target = editor.lastElementChild && editor.lastElementChild.isContentEditable ? editor.lastElementChild : editor;
        range.selectNodeContents(target);
        range.collapse(false);
      }
      sel.removeAllRanges();
      sel.addRange(range);
    };

    const focusEditorEnd = (scopeEl) => {
      const editor = findChatEditor(scopeEl);
      if (!editor) return false;
      if (isCaretInsideEditor(editor)) return true;
      allowStrictFocus(editor);
      try {
        editor.focus({ preventScroll: false });
      } catch {
        try { editor.focus(); } catch {}
      }
      if (editor.tagName === 'TEXTAREA') {
        try {
          const len = editor.value.length;
          editor.setSelectionRange(len, len);
        } catch {}
        return document.activeElement === editor;
      }
      const lex = editor.__lexicalEditor;
      if (lex && typeof lex.focus === 'function') {
        try {
          allowStrictFocus(editor);
          lex.focus(undefined, { defaultSelection: 'rootEnd' });
        } catch {}
      }
      if (!isCaretInsideEditor(editor)) {
        try { placeCaretAtEnd(editor); } catch {}
      }
      if (document.activeElement !== editor) {
        allowStrictFocus(editor);
        try { editor.focus({ preventScroll: false }); } catch {}
      }
      return isCaretInsideEditor(editor);
    };

    const scheduleFocus = (scopeEl) => {
      if (disposed) return;
      clearPending();
      const delays = [16, 70, 160];
      for (const ms of delays) {
        const tid = setTimeout(() => {
          pendingTimers.delete(tid);
          if (disposed) return;
          focusEditorEnd(scopeEl);
        }, ms);
        pendingTimers.add(tid);
      }
    };

    const isQuoteButton = (btn) => {
      if (!btn || btn.tagName !== 'BUTTON') return false;
      const tid = btn.getAttribute('data-testid') || '';
      if (tid === 'selection-btw-button') return false;
      if (tid === 'selection-quote-button' || tid.includes('quote-button')) return true;
      if (btn.closest('.agy-selection-pill')) {
        const txt = (btn.textContent || '').trim();
        if (/^(引用|quote)\b/i.test(txt)) return true;
      }
      return false;
    };

    const onClick = (ev) => {
      const target = ev.target instanceof Element ? ev.target : ev.target?.parentElement;
      const btn = target?.closest?.('button');
      if (!isQuoteButton(btn)) return;
      scheduleFocus(resolveQuoteScope(btn));
    };

    const onKeyDown = (ev) => {
      if (!(ev.metaKey || ev.ctrlKey) || ev.altKey || ev.shiftKey) return;
      if (String(ev.key || '').toLowerCase() !== 'l') return;
      if (toEl(document.activeElement)?.closest?.('[data-testid="agent-input-box"]')) return;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.toString().trim()) return;
      if (toEl(sel.anchorNode)?.closest?.('[data-testid="agent-input-box"]')) return;
      scheduleFocus(resolveQuoteScope(sel.anchorNode));
    };

    const isMac = /mac/i.test(navigator.platform || navigator.userAgent || '');

    const QUOTE_LABELS = {
      'zh-CN': '引用',
      'zh-TW': '引用',
      ja: '引用',
      ko: '인용',
      es: 'Citar',
      fr: 'Citer',
      de: 'Zitieren',
      tr: 'Alıntıla',
      en: 'Quote'
    };

    const triggerNativeQuote = () => {
      const nativeBtn = document.querySelector('[data-testid="selection-quote-button"]');
      if (nativeBtn && typeof nativeBtn.click === 'function') {
        try {
          nativeBtn.click();
          return true;
        } catch {}
      }
      try {
        const target = document.activeElement || document.body;
        target.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'l',
            code: 'KeyL',
            keyCode: 76,
            which: 76,
            metaKey: isMac,
            ctrlKey: !isMac,
            bubbles: true,
            cancelable: true
          })
        );
        return true;
      } catch {
        return false;
      }
    };

    const enhanceContextMenu = (menu) => {
      if (!menu || !menu.isConnected) return;
      if (menu.getAttribute('data-ag-cs-ctx-mode') !== 'selection') return;
      if (menu.querySelector('[data-ctx-action="ag-pa-quote"]')) return;

      const lang = menu.getAttribute('data-ag-cs-ctx-lang') || 'zh-CN';
      const label = QUOTE_LABELS[lang] || QUOTE_LABELS.en;
      const NS = 'http://www.w3.org/2000/svg';

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ag-cs-ctx-item';
      btn.setAttribute('role', 'menuitem');
      btn.setAttribute('data-ctx-action', 'ag-pa-quote');

      const svg = document.createElementNS(NS, 'svg');
      svg.setAttribute('width', '14');
      svg.setAttribute('height', '14');
      svg.setAttribute('viewBox', '0 0 16 16');
      svg.setAttribute('aria-hidden', 'true');
      const path = document.createElementNS(NS, 'path');
      path.setAttribute('d', 'M3.5 5.5h3v3h-3zM6.5 8.5c0 1.8-1 2.8-2.5 3.3M9.5 5.5h3v3h-3zM12.5 8.5c0 1.8-1 2.8-2.5 3.3');
      svg.appendChild(path);
      btn.appendChild(svg);

      const span = document.createElement('span');
      span.textContent = label;
      btn.appendChild(span);

      const kbd = document.createElement('kbd');
      kbd.textContent = isMac ? '⌘L' : 'Ctrl+L';
      btn.appendChild(kbd);

      btn.addEventListener('mouseenter', () => {
        menu.querySelectorAll('[role="menuitem"][data-active]').forEach((el) => {
          if (el !== btn) el.removeAttribute('data-active');
        });
        btn.setAttribute('data-active', '1');
      });
      btn.addEventListener('mouseleave', () => {
        btn.removeAttribute('data-active');
      });
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const scope = resolveQuoteScope(null);
        try { window.__agPrismContextMenu?.close?.(); } catch {}
        if (menu.isConnected) {
          try { menu.remove(); } catch {}
        }
        triggerNativeQuote();
        scheduleFocus(scope);
      });

      const copyBtn = menu.querySelector('[data-ctx-action="copy"]');
      if (copyBtn) {
        copyBtn.insertAdjacentElement('afterend', btn);
      } else {
        const quoteHdr = menu.querySelector('[data-ctx-quote="1"]');
        if (quoteHdr) quoteHdr.insertAdjacentElement('afterend', btn);
        else menu.prepend(btn);
      }

      // Clamp vertical position if extra row pushes menu past bottom edge
      try {
        const rc = menu.getBoundingClientRect();
        const vh = window.innerHeight || document.documentElement.clientHeight || 800;
        if (rc.bottom > vh - 8) {
          const curTop = parseFloat(menu.style.top) || rc.top;
          menu.style.top = `${Math.max(8, Math.round(curTop - (rc.bottom - (vh - 8))))}px`;
        }
      } catch {}
    };

    const scanContextMenus = (rootNode) => {
      if (!rootNode || rootNode.nodeType !== 1) return;
      if (rootNode.classList?.contains('ag-cs-ctx-menu')) {
        enhanceContextMenu(rootNode);
        return;
      }
      if (typeof rootNode.querySelectorAll === 'function') {
        rootNode.querySelectorAll('.ag-cs-ctx-menu[data-ag-cs-ctx-mode="selection"]').forEach(enhanceContextMenu);
      }
    };

    const ctxObs = new MutationObserver((mutations) => {
      if (disposed) return;
      for (const m of mutations) {
        for (const node of m.addedNodes) {
          if (node.nodeType === 1) scanContextMenus(node);
        }
      }
    });
    if (document.body) {
      ctxObs.observe(document.body, { childList: true, subtree: true });
      scanContextMenus(document.body);
    }

    document.addEventListener('selectionchange', rememberSelectionScope, { passive: true, signal: ac.signal });
    document.addEventListener('click', onClick, { capture: true, signal: ac.signal });
    document.addEventListener('keydown', onKeyDown, { capture: true, signal: ac.signal });

    cleanupFns.push(() => {
      disposed = true;
      clearPending();
      ac.abort();
      try { ctxObs.disconnect(); } catch {}
    });
  }

  /* ------------------------------------------------------------------ *
   * 9.6. Side Question (/btw) Running & Completed-Unread Indicators    *
   * ------------------------------------------------------------------ */
  function mountSideQuestionBadge() {
    const UNREAD_KEY = 'ag_pa_sq_unread_v1';
    const RUNNING_STR_RE = /running|canceling|busy|streaming|in_progress|loading/i;
    const ac = new AbortController();
    let disposed = false;
    let pollTimer = null;
    let syncRaf = 0;
    let cachedStoreRef = null;
    let cachedMgrRef = null;

    const prevRunning = new Set();
    const unreadMap = new Map(); // sqId -> { parentId, completedAt }

    const loadUnread = () => {
      try {
        const raw = localStorage.getItem(UNREAD_KEY);
        if (!raw) return;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return;
        const now = Date.now();
        for (const [sqId, info] of Object.entries(parsed)) {
          if (!sqId || !info || typeof info !== 'object') continue;
          const completedAt = Number(info.completedAt || 0);
          if (completedAt > 0 && now - completedAt > 7 * 86400 * 1000) continue;
          unreadMap.set(sqId, { parentId: String(info.parentId || ''), completedAt: completedAt || now });
        }
      } catch {}
    };

    const saveUnread = () => {
      try {
        const obj = {};
        for (const [sqId, info] of unreadMap.entries()) {
          obj[sqId] = info;
        }
        localStorage.setItem(UNREAD_KEY, JSON.stringify(obj));
      } catch {}
    };

    const findHostSingletons = () => {
      let store = null;
      let mgr = null;
      try {
        const cs = cachedStoreRef?.deref?.();
        if (cs && typeof cs.getState === 'function') store = cs;
      } catch {}
      try {
        const cm = cachedMgrRef?.deref?.();
        if (cm && typeof cm.getAgentStates === 'function') mgr = cm;
      } catch {}
      if (store && mgr) return { store, mgr };
      try {
        const root = document.getElementById('root') || document.body;
        if (!root) return { store, mgr };
        const rk = Object.keys(root).find((k) => k.startsWith('__reactContainer') || k.startsWith('__reactFiber'));
        if (!rk || !root[rk]) return { store, mgr };
        const q = [root[rk]];
        let qi = 0;
        while (qi < q.length && qi < 10000) {
          const f = q[qi++];
          if (!f) continue;
          if (!store) {
            const s = f.memoizedProps?.store || f.memoizedProps?.value?.store;
            if (s && typeof s.getState === 'function') {
              store = s;
              cachedStoreRef = typeof WeakRef === 'function' ? new WeakRef(s) : { deref: () => s };
            }
          }
          if (!mgr) {
            const v = f.memoizedProps?.value;
            if (v && typeof v === 'object' && typeof v.getAgentStates === 'function') {
              mgr = v;
              cachedMgrRef = typeof WeakRef === 'function' ? new WeakRef(v) : { deref: () => v };
            }
          }
          if (store && mgr) break;
          if (f.child) q.push(f.child);
          if (f.sibling) q.push(f.sibling);
        }
      } catch {}
      return { store, mgr };
    };

    const getCurrentConversationId = () => {
      try {
        const m = String(window.location?.pathname || '').match(/\/c\/([^/?#]+)/);
        if (m?.[1]) return decodeURIComponent(m[1]);
      } catch {}
      const selRow = document.querySelector('[data-testid="conversation-row-sidebar"][data-selected="true"]');
      return String(selRow?.getAttribute('data-cascade-id') || '').trim();
    };

    const isStatusRunning = (obj) => {
      if (!obj || typeof obj !== 'object') return false;
      if (obj.running === true || obj.isRunning === true || obj.streaming === true || obj.isStreaming === true || obj.inProgress === true || obj.loading === true) {
        return true;
      }
      for (const k of ['status', 'cascadeStatus', 'runState', 'state']) {
        const val = obj[k];
        if (val === undefined || val === null) continue;
        if (typeof val === 'number' && val === 2) return true;
        if (typeof val === 'string' && RUNNING_STR_RE.test(val)) return true;
      }
      return false;
    };

    const readEphemeralData = (state, sqId) => {
      const queries = state?.ephemeralForkTrajectoriesApi?.queries;
      if (!queries || typeof queries !== 'object') return null;
      if (queries[sqId]?.data) return queries[sqId].data;
      const keys = Object.keys(queries);
      for (let i = 0; i < keys.length && i < 64; i++) {
        const k = keys[i];
        const q = queries[k];
        if (!q || typeof q !== 'object') continue;
        const arg = q.originalArgs;
        if (arg === sqId || arg?.cascadeId === sqId || k.includes(sqId)) return q.data || null;
      }
      return null;
    };

    const hasVisibleStopInSideQuestionDom = () => {
      const scope = document.querySelector('[data-testid="side-question-tab-content"], [data-testid="side-question-panel"]');
      if (!scope) return false;
      const r = scope.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const stopBtn = scope.querySelector(
        '[data-testid="cancel-button"], [data-testid="stop-button"], button[aria-label*="Stop" i], button[aria-label*="Cancel" i], button[aria-label*="停止"], button[aria-label*="中止"]'
      );
      if (!stopBtn) return false;
      const sr = stopBtn.getBoundingClientRect();
      return sr.width > 0 && sr.height > 0;
    };

    const isSqRunning = (sqId, state, mgr, isVisibleActiveTab) => {
      if (sqId && mgr) {
        try {
          const prov = typeof mgr.peek === 'function' ? mgr.peek(sqId) : null;
          const stObj = prov && typeof prov.getState === 'function' ? prov.getState() : prov;
          if (isStatusRunning(stObj)) return true;
        } catch {}
      }
      if (sqId && state) {
        if (isStatusRunning(readEphemeralData(state, sqId))) return true;
        const ts = state.trajectorySummaries;
        if (ts?.indexes?.active?.[sqId] || isStatusRunning(ts?.summaries?.[sqId])) return true;
        const sqHit = state.sideQuestion?.states?.[sqId] || state.sideQuestion?.byId?.[sqId] || state.sideQuestion?.sessions?.[sqId];
        if (isStatusRunning(sqHit)) return true;
      }
      if (isVisibleActiveTab && hasVisibleStopInSideQuestionDom()) return true;
      return false;
    };

    const setCornerBadge = (btn, mode, count, titleText) => {
      if (!btn || !btn.isConnected) return;
      const existing = btn.querySelector(':scope > .ag-pa-sq-corner');
      if (!mode) {
        if (existing) existing.remove();
        btn.removeAttribute('data-ag-pa-sq-host');
        return;
      }
      btn.setAttribute('data-ag-pa-sq-host', mode);
      let badge = existing;
      if (!badge) {
        badge = document.createElement('span');
        badge.className = 'ag-pa-sq-corner';
        badge.setAttribute('aria-hidden', 'true');
        btn.appendChild(badge);
      }
      if (badge.getAttribute('data-mode') !== mode) badge.setAttribute('data-mode', mode);
      const label = count > 1 ? String(count > 9 ? '9+' : count) : '';
      if (badge.textContent !== label) badge.textContent = label;
      if (titleText && badge.getAttribute('title') !== titleText) badge.setAttribute('title', titleText);
    };

    const syncSideQuestionIndicators = () => {
      if (disposed) return;
      const { store, mgr } = findHostSingletons();
      if (!store) return;
      let state;
      try {
        state = store.getState();
      } catch {
        return;
      }

      const curCid = getCurrentConversationId();
      const panesV2 = state?.sidePanelV2?.conversationPanes || {};
      const panesOpen = state?.sidePanel?.conversationPanes || {};
      const curRunning = new Set();
      const allKnownSqIds = new Set();
      const runningByParent = new Map(); // parentId -> count
      const unreadByParent = new Map(); // parentId -> count
      const sqStatusById = new Map(); // sqId -> 'running' | 'unread'
      let unreadDirty = false;

      for (const [paneCid, pane] of Object.entries(panesV2)) {
        const tabs = Array.isArray(pane?.tabs) ? pane.tabs : [];
        const isPaneOpen = Boolean(panesOpen?.[paneCid]?.isPaneOpen);
        const activeTabId = String(pane?.activeTabId || '');

        for (let i = 0; i < tabs.length; i++) {
          const tab = tabs[i];
          const tabId = String(tab?.id || '');
          const isSqTab = tab?.content?.type === 'sideQuestionView' || tabId.startsWith('side_question__');
          if (!isSqTab) continue;
          const sqId = String(
            tab?.content?.sideQuestionView?.cascadeId ||
            (tabId.startsWith('side_question__') ? tabId.slice('side_question__'.length) : '')
          ).trim();
          if (!sqId || sqId.toLowerCase() === 'draft') continue;
          const parentId = String(tab?.content?.sideQuestionView?.parentCascadeId || paneCid || '').trim();
          if (!parentId) continue;

          allKnownSqIds.add(sqId);
          const isVisibleActiveTab = Boolean(
            !document.hidden && curCid && curCid === parentId && isPaneOpen && activeTabId === tabId
          );
          const running = isSqRunning(sqId, state, mgr, isVisibleActiveTab);

          if (running) {
            curRunning.add(sqId);
            sqStatusById.set(sqId, 'running');
            runningByParent.set(parentId, (runningByParent.get(parentId) || 0) + 1);
            if (unreadMap.delete(sqId)) unreadDirty = true;
          } else {
            if (prevRunning.has(sqId) && !isVisibleActiveTab) {
              unreadMap.set(sqId, { parentId, completedAt: Date.now() });
              unreadDirty = true;
            }
            if (isVisibleActiveTab && unreadMap.delete(sqId)) {
              unreadDirty = true;
            }
          }
        }
      }

      // Prune closed/removed side-question tabs from unreadMap
      for (const [sqId, info] of [...unreadMap.entries()]) {
        if (allKnownSqIds.size > 0 && !allKnownSqIds.has(sqId)) {
          unreadMap.delete(sqId);
          unreadDirty = true;
          continue;
        }
        if (!curRunning.has(sqId)) {
          sqStatusById.set(sqId, 'unread');
          if (info.parentId) {
            unreadByParent.set(info.parentId, (unreadByParent.get(info.parentId) || 0) + 1);
          }
        }
      }

      prevRunning.clear();
      for (const id of curRunning) prevRunning.add(id);
      if (unreadDirty) saveUnread();

      // Sync shared parent state map and trigger sidebar priority regroup if changed
      const prevParentSig = [...sqParentStateMap.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => `${k}:${v}`).join('|');
      sqParentStateMap.clear();
      for (const [pid, cnt] of unreadByParent.entries()) {
        if (cnt > 0) sqParentStateMap.set(pid, 'unread');
      }
      for (const [pid, cnt] of runningByParent.entries()) {
        if (cnt > 0) sqParentStateMap.set(pid, 'running');
      }
      const nextParentSig = [...sqParentStateMap.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => `${k}:${v}`).join('|');
      if (nextParentSig !== prevParentSig) {
        try { onSqParentStateChange?.(); } catch {}
      }

      // 1. Render compact pill on parent conversation rows in the left sidebar
      const rows = document.querySelectorAll('[data-testid="conversation-row-sidebar"][data-cascade-id]');
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const cid = String(row.getAttribute('data-cascade-id') || '').trim();
        const rCnt = runningByParent.get(cid) || 0;
        const uCnt = unreadByParent.get(cid) || 0;
        const mode = rCnt > 0 ? 'running' : uCnt > 0 ? 'unread' : '';
        const count = rCnt > 0 ? rCnt : uCnt;
        const titleWrap = row.querySelector(':scope > div.grow > div.flex-col > :first-child');
        const existing = row.querySelector('.ag-pa-sq-row-badge');
        if (!mode || !titleWrap) {
          if (existing) existing.remove();
          continue;
        }
        let badge = existing;
        if (!badge) {
          badge = document.createElement('span');
          badge.className = 'ag-pa-sq-row-badge';
          const dot = document.createElement('span');
          dot.className = 'ag-pa-sq-dot';
          const txt = document.createElement('span');
          txt.className = 'ag-pa-sq-txt';
          badge.appendChild(dot);
          badge.appendChild(txt);
          titleWrap.appendChild(badge);
        }
        if (badge.getAttribute('data-mode') !== mode) badge.setAttribute('data-mode', mode);
        const label = count > 1 ? `旁路 ${count}` : '旁路';
        const txtEl = badge.querySelector('.ag-pa-sq-txt');
        if (txtEl && txtEl.textContent !== label) txtEl.textContent = label;
        const tip = mode === 'running' ? `旁路提问运行中 (${count})` : `旁路提问已完成未读 (${count})`;
        if (badge.getAttribute('title') !== tip) badge.setAttribute('title', tip);
      }

      // 2. Render corner indicator on top-right side-panel & overview toggle buttons for current conversation
      const curRunCnt = curCid ? (runningByParent.get(curCid) || 0) : 0;
      const curUnreadCnt = curCid ? (unreadByParent.get(curCid) || 0) : 0;
      const curPaneOpen = Boolean(curCid && panesOpen?.[curCid]?.isPaneOpen);
      const curActiveTabId = String(panesV2?.[curCid]?.activeTabId || '');
      const curActiveIsSq = curActiveTabId.startsWith('side_question__');
      const curMode = curRunCnt > 0 ? 'running' : curUnreadCnt > 0 ? 'unread' : '';
      const curCnt = curRunCnt > 0 ? curRunCnt : curUnreadCnt;
      const curTip = curMode === 'running' ? `当前会话有 ${curCnt} 个旁路提问运行中` : curMode === 'unread' ? `当前会话有 ${curCnt} 个旁路提问已完成未读` : '';

      const auxBtn = document.querySelector('[data-testid="toggle-aux-sidebar"]');
      const showAuxCorner = Boolean(curMode && (!curPaneOpen || !curActiveIsSq || curCnt > 1));
      setCornerBadge(auxBtn, showAuxCorner ? curMode : '', curCnt, curTip);

      const ovBtn = document.querySelector('[data-testid="toggle-overview-panel"]');
      const ovOpen = Boolean(document.querySelector('[data-testid="overview-panel-content"]'));
      setCornerBadge(ovBtn, curMode && !ovOpen ? curMode : '', curCnt, curTip);

      // 3. Mark individual side-question tab items in right panel (exact match via React fiber tab.id)
      const getTabIdFromEl = (el) => {
        const attrId = String(el.getAttribute('data-tab-id') || el.getAttribute('data-ag-vtabs-id') || el.getAttribute('id') || '');
        if (attrId.includes('side_question__')) return attrId;
        try {
          const fk = Object.keys(el).find((k) => k.startsWith('__reactFiber$'));
          if (fk) {
            let f = el[fk];
            for (let d = 0; f && d < 8; d++, f = f.return) {
              if (typeof f.key === 'string' && f.key.includes('side_question__')) return f.key;
              const tid = f.memoizedProps?.tab?.id || f.memoizedProps?.tabId;
              if (typeof tid === 'string' && tid.includes('side_question__')) return tid;
            }
          }
        } catch {}
        return attrId;
      };

      const tabBtns = document.querySelectorAll('[data-testid="side-panel-tab-strip-scroller"] > .agy-aux-tab, [data-ag-vtabs-tab="1"], [role="tab"]');
      for (let i = 0; i < tabBtns.length; i++) {
        const tb = tabBtns[i];
        const rawId = getTabIdFromEl(tb);
        let matchedMode = '';
        if (rawId) {
          for (const [sqId, st] of sqStatusById.entries()) {
            if (rawId.includes(sqId)) {
              matchedMode = st;
              break;
            }
          }
        }
        const existingDot = tb.querySelector(':scope > .ag-pa-sq-tab-dot');
        if (matchedMode) {
          if (tb.getAttribute('data-ag-pa-sq-tab') !== matchedMode) tb.setAttribute('data-ag-pa-sq-tab', matchedMode);
          let dot = existingDot;
          if (!dot) {
            dot = document.createElement('span');
            dot.className = 'ag-pa-sq-tab-dot';
            dot.setAttribute('aria-hidden', 'true');
            tb.insertBefore(dot, tb.firstChild);
          }
          if (dot.getAttribute('data-mode') !== matchedMode) dot.setAttribute('data-mode', matchedMode);
          const tabTip = matchedMode === 'running' ? '旁路提问运行中' : '旁路提问已完成未读';
          if (dot.getAttribute('title') !== tabTip) dot.setAttribute('title', tabTip);
        } else {
          if (tb.hasAttribute('data-ag-pa-sq-tab')) tb.removeAttribute('data-ag-pa-sq-tab');
          if (existingDot) existingDot.remove();
        }
      }
    };

    const scheduleSync = () => {
      if (disposed || syncRaf) return;
      syncRaf = requestAnimationFrame(() => {
        syncRaf = 0;
        syncSideQuestionIndicators();
      });
    };

    loadUnread();
    pollTimer = setInterval(syncSideQuestionIndicators, 1500);
    document.addEventListener('visibilitychange', scheduleSync, { passive: true, signal: ac.signal });
    window.addEventListener('popstate', scheduleSync, { passive: true, signal: ac.signal });
    syncSideQuestionIndicators();

    cleanupFns.push(() => {
      disposed = true;
      ac.abort();
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = null;
      if (syncRaf) cancelAnimationFrame(syncRaf);
      syncRaf = 0;
      document.querySelectorAll('.ag-pa-sq-row-badge, .ag-pa-sq-corner, .ag-pa-sq-tab-dot').forEach((el) => el.remove());
      document.querySelectorAll('[data-ag-pa-sq-host]').forEach((el) => el.removeAttribute('data-ag-pa-sq-host'));
      document.querySelectorAll('[data-ag-pa-sq-tab]').forEach((el) => el.removeAttribute('data-ag-pa-sq-tab'));
      sqParentStateMap.clear();
    });
  }

  /* ------------------------------------------------------------------ *
   * 10. Built-in Appearance Settings Card & One-Click Hot Updater      *
   * ------------------------------------------------------------------ */
  function mountSettingsCard() {
    const SEC_ID = 'ag-pa-settings-sec';
    const TOGGLE_ITEMS = [
      { key: 'sidebarDateGroups', label: '「优先事项」合并与稳定锁序', desc: '合并状态分组并锁定会话位置，附一键整理按钮' },
      { key: 'conversationPreviews', label: '侧栏两行回复预览', desc: '在会话标题下方展示最新两行回复摘要' },
      { key: 'sidebarHoverPeek', label: '侧栏折叠悬停滑出', desc: '折叠侧栏后鼠标贴左边缘自动唤起抽屉' },
      { key: 'collapsedUnreadBadge', label: '折叠未读角标', desc: '侧栏折叠时在顶部按钮显示已完成未读数量' },
      { key: 'sideQuestionBadge', label: '旁路提问运行与未读提示', desc: '旁路提问运行中或已完成未读时在侧栏与右上角显示徽标' },
      { key: 'autoChineseTitles', label: '自动中文标题兜底', desc: '原生偶发英文标题时自动改写为中文' },
      { key: 'quoteAutoFocus', label: '引用增强与自动聚焦', desc: '右键菜单追加「引用 ⌘L」，引用后自动将光标定位到输入框末尾' },
      { key: 'suggesterPersist', label: '下一步提示词持久化', desc: '跨会话保留输入框中的提示词建议' },
      { key: 'doubleEscStop', label: '双击 Esc 停止生成', desc: '快速连按两次 Esc 中止当前回复' }
    ];

    const OPEN_STATE_KEY = 'ag_pa_settings_open_v1';
    const NOTICE_STATE_KEY = 'ag_pa_settings_notice_v1';
    const pendingRpc = new Map();
    let rpcSeq = 0;
    let cardEl = null;
    let isOpen = false;
    try { isOpen = sessionStorage.getItem(OPEN_STATE_KEY) === '1'; } catch {}
    let state = {
      pkgVersion: '1.1.5',
      version: String(boot?.version || ''),
      enabled: true,
      addons: { ...addons },
      localShortSha: '',
      lastCheck: null
    };
    let statusMsg = '';
    let statusTone = '';
    try {
      const savedNotice = JSON.parse(sessionStorage.getItem(NOTICE_STATE_KEY) || 'null');
      if (savedNotice && savedNotice.msg && Date.now() - Number(savedNotice.ts || 0) < 15000) {
        statusMsg = String(savedNotice.msg);
        statusTone = String(savedNotice.tone || 'ok');
      }
      sessionStorage.removeItem(NOTICE_STATE_KEY);
    } catch {}
    let busyAction = '';
    let mountRaf = 0;
    let disposed = false;
    const ac = new AbortController();

    window.__ag_pa_on_settings_rpc = (reqId, res) => {
      const fn = pendingRpc.get(reqId);
      if (!fn) return;
      pendingRpc.delete(reqId);
      fn(res);
    };

    const callSettingsRpc = (action, payload = {}) =>
      new Promise((resolve) => {
        if (typeof window.__agPaSettingsRpc !== 'function') {
          resolve({ ok: false, error: '后台守护进程未连接，请执行 ctl.mjs reload' });
          return;
        }
        const reqId = `pa_${Date.now()}_${++rpcSeq}`;
        const timer = setTimeout(() => {
          if (pendingRpc.has(reqId)) {
            pendingRpc.delete(reqId);
            resolve({ ok: false, error: '请求超时' });
          }
        }, 25000);
        pendingRpc.set(reqId, (res) => {
          clearTimeout(timer);
          resolve(res || { ok: false, error: '空响应' });
        });
        try {
          window.__agPaSettingsRpc(JSON.stringify({ reqId, action, payload }));
        } catch (err) {
          clearTimeout(timer);
          pendingRpc.delete(reqId);
          resolve({ ok: false, error: err?.message || String(err) });
        }
      });

    const createSparkIcon = () => {
      const ns = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('width', '15');
      svg.setAttribute('height', '15');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('fill', 'none');
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '2');
      svg.setAttribute('stroke-linecap', 'round');
      svg.setAttribute('stroke-linejoin', 'round');
      svg.setAttribute('aria-hidden', 'true');
      const paths = [
        'M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z',
        'M19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9L19 15z'
      ];
      for (const d of paths) {
        const p = document.createElementNS(ns, 'path');
        p.setAttribute('d', d);
        svg.appendChild(p);
      }
      return svg;
    };

    const createChevronIcon = () => {
      const ns = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('width', '14');
      svg.setAttribute('height', '14');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('fill', 'none');
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '2');
      svg.setAttribute('stroke-linecap', 'round');
      svg.setAttribute('stroke-linejoin', 'round');
      svg.setAttribute('class', 'ag-pa-set-chev');
      const p = document.createElementNS(ns, 'path');
      p.setAttribute('d', 'm6 9 6 6 6-6');
      svg.appendChild(p);
      return svg;
    };

    const findAppearanceHost = () => {
      const obsidianCard = document.getElementById('ag-cs-settings-sec');
      if (obsidianCard && obsidianCard.parentElement) {
        return { parent: obsidianCard.parentElement, afterEl: obsidianCard };
      }
      const dialogs = document.querySelectorAll('[role="dialog"]');
      for (let i = 0; i < dialogs.length; i++) {
        const dlg = dialogs[i];
        const headings = dlg.querySelectorAll('h1, h2, h3, h4, button, div');
        let matchedContainer = null;
        for (let j = 0; j < headings.length; j++) {
          const txt = (headings[j].textContent || '').trim();
          if (txt === '浅色主题' || txt === 'Light Theme' || txt === '深色主题' || txt === 'Dark Theme') {
            let cur = headings[j].parentElement;
            while (cur && cur !== dlg) {
              if (cur.scrollHeight >= cur.clientHeight && cur.children.length >= 2) {
                matchedContainer = cur;
                break;
              }
              cur = cur.parentElement;
            }
            if (matchedContainer) break;
          }
        }
        if (matchedContainer) {
          return { parent: matchedContainer, afterEl: null };
        }
      }
      return null;
    };

    const renderCard = () => {
      if (!cardEl) return;
      cardEl.setAttribute('data-open', isOpen ? 'true' : 'false');
      while (cardEl.firstChild) cardEl.removeChild(cardEl.firstChild);

      const head = document.createElement('button');
      head.type = 'button';
      head.className = 'ag-pa-set-head';
      head.addEventListener('click', () => {
        isOpen = !isOpen;
        try { sessionStorage.setItem(OPEN_STATE_KEY, isOpen ? '1' : '0'); } catch {}
        renderCard();
        if (isOpen) void refreshState();
      });

      const left = document.createElement('div');
      left.className = 'ag-pa-set-head-left';

      const iconWrap = document.createElement('span');
      iconWrap.className = 'ag-pa-set-icon';
      iconWrap.appendChild(createSparkIcon());

      const title = document.createElement('span');
      title.className = 'ag-pa-set-title';
      title.textContent = 'Prism Addons · 侧栏增强';

      const verTag = document.createElement('span');
      verTag.className = 'ag-pa-set-pill';
      verTag.textContent = `v${state.pkgVersion || '1.1.0'}`;

      left.appendChild(iconWrap);
      left.appendChild(title);
      left.appendChild(verTag);

      if (state.lastCheck?.hasUpdate && (state.lastCheck.remoteVersion || state.lastCheck.remoteShortSha)) {
        const updTag = document.createElement('span');
        updTag.className = 'ag-pa-set-pill ag-pa-set-pill-warn';
        updTag.textContent = state.lastCheck.remoteVersion
          ? `v${state.lastCheck.remoteVersion}`
          : `新版本 ${state.lastCheck.remoteShortSha}`;
        left.appendChild(updTag);
      }

      const right = document.createElement('div');
      right.className = 'ag-pa-set-head-right';
      const enabledCount = TOGGLE_ITEMS.filter((it) => state.addons?.[it.key] !== false).length;
      const summary = document.createElement('span');
      summary.className = 'ag-pa-set-summary';
      summary.textContent = `已启用 ${enabledCount}/${TOGGLE_ITEMS.length} 项`;
      right.appendChild(summary);
      right.appendChild(createChevronIcon());

      head.appendChild(left);
      head.appendChild(right);
      cardEl.appendChild(head);

      if (!isOpen) return;

      const body = document.createElement('div');
      body.className = 'ag-pa-set-body';

      // Section 1: Online update
      const updBox = document.createElement('div');
      updBox.className = 'ag-pa-set-box';

      const updRow = document.createElement('div');
      updRow.className = 'ag-pa-set-upd-row';

      const updInfo = document.createElement('div');
      updInfo.className = 'ag-pa-set-upd-info';
      const updName = document.createElement('div');
      updName.className = 'ag-pa-set-upd-name';
      updName.textContent = `Prism Addons v${state.pkgVersion || '1.1.0'}`;
      const updSub = document.createElement('div');
      updSub.className = 'ag-pa-set-upd-sub';
      updSub.textContent = '支持从 GitHub 一键拉取最新源码并热重载，自动保留本地配置与历史状态。';
      updInfo.appendChild(updName);
      updInfo.appendChild(updSub);

      const btnGroup = document.createElement('div');
      btnGroup.className = 'ag-pa-set-btn-group';

      const checkBtn = document.createElement('button');
      checkBtn.type = 'button';
      checkBtn.className = 'ag-pa-set-btn';
      checkBtn.disabled = Boolean(busyAction);
      checkBtn.textContent = busyAction === 'check' ? '检查中...' : '检查更新';
      checkBtn.addEventListener('click', async () => {
        if (busyAction) return;
        busyAction = 'check';
        statusMsg = '正在检查 GitHub 最新提交...';
        statusTone = 'info';
        renderCard();
        const res = await callSettingsRpc('checkUpdate');
        busyAction = '';
        if (res?.ok) {
          state.lastCheck = res;
          const verLabel = res.remoteVersion ? `v${res.remoteVersion}` : (res.remoteShortSha || '最新');
          if (res.hasUpdate) {
            statusMsg = `发现新版本 ${verLabel}${res.remoteMessage ? `：${res.remoteMessage}` : '，点击右侧按钮即可热更新'}`;
            statusTone = 'warn';
          } else {
            statusMsg = `当前已是最新版本（${verLabel}）`;
            statusTone = 'ok';
          }
        } else {
          statusMsg = `检查更新失败：${res?.error || '网络异常'}`;
          statusTone = 'err';
        }
        renderCard();
      });

      const applyBtn = document.createElement('button');
      applyBtn.type = 'button';
      applyBtn.className = 'ag-pa-set-btn ag-pa-set-btn-primary';
      applyBtn.disabled = Boolean(busyAction);
      applyBtn.textContent = busyAction === 'apply' ? '更新中...' : '立即更新（热加载）';
      applyBtn.addEventListener('click', async () => {
        if (busyAction) return;
        busyAction = 'apply';
        statusMsg = '正在从 GitHub 下载最新文件并热重载...';
        statusTone = 'info';
        renderCard();
        const res = await callSettingsRpc('applyUpdate');
        busyAction = '';
        if (res?.ok) {
          state.pkgVersion = res.pkgVersion || state.pkgVersion;
          state.localShortSha = res.localShortSha || state.localShortSha;
          state.version = res.version || state.version;
          if (state.lastCheck) state.lastCheck.hasUpdate = false;
          statusMsg = `已更新至 v${state.pkgVersion} 并完成热加载${res.restartedDaemon ? '（后台服务已自动重载）' : ''}`;
          statusTone = 'ok';
          try {
            sessionStorage.setItem(OPEN_STATE_KEY, '1');
            sessionStorage.setItem(NOTICE_STATE_KEY, JSON.stringify({ msg: statusMsg, tone: statusTone, ts: Date.now() }));
          } catch {}
        } else {
          statusMsg = `更新失败：${res?.error || '未知错误'}`;
          statusTone = 'err';
        }
        renderCard();
      });

      btnGroup.appendChild(checkBtn);
      btnGroup.appendChild(applyBtn);
      updRow.appendChild(updInfo);
      updRow.appendChild(btnGroup);
      updBox.appendChild(updRow);

      if (statusMsg) {
        const notice = document.createElement('div');
        notice.className = `ag-pa-set-notice ag-pa-set-notice-${statusTone || 'info'}`;
        notice.textContent = statusMsg;
        updBox.appendChild(notice);
      }

      body.appendChild(updBox);

      // Section 2: Feature toggles
      const listBox = document.createElement('div');
      listBox.className = 'ag-pa-set-list';

      for (const item of TOGGLE_ITEMS) {
        const row = document.createElement('div');
        row.className = 'ag-pa-set-item';

        const meta = document.createElement('div');
        meta.className = 'ag-pa-set-item-meta';
        const lbl = document.createElement('div');
        lbl.className = 'ag-pa-set-item-label';
        lbl.textContent = item.label;
        const desc = document.createElement('div');
        desc.className = 'ag-pa-set-item-desc';
        desc.textContent = item.desc;
        meta.appendChild(lbl);
        meta.appendChild(desc);

        const isOn = state.addons?.[item.key] !== false;
        const sw = document.createElement('button');
        sw.type = 'button';
        sw.className = 'ag-pa-set-switch';
        sw.setAttribute('role', 'switch');
        sw.setAttribute('aria-checked', isOn ? 'true' : 'false');
        sw.setAttribute('aria-label', item.label);
        const knob = document.createElement('span');
        knob.className = 'ag-pa-set-switch-knob';
        sw.appendChild(knob);

        sw.addEventListener('click', async () => {
          const nextVal = !(state.addons?.[item.key] !== false);
          state.addons = { ...state.addons, [item.key]: nextVal };
          renderCard();
          const res = await callSettingsRpc('setConfig', { addons: { [item.key]: nextVal } });
          if (res?.ok && res.addons) {
            state.addons = { ...res.addons };
            renderCard();
          }
        });

        row.appendChild(meta);
        row.appendChild(sw);
        listBox.appendChild(row);
      }

      body.appendChild(listBox);
      cardEl.appendChild(body);
    };

    const refreshState = async () => {
      const res = await callSettingsRpc('getState');
      if (disposed || !res?.ok) return;
      state = {
        ...state,
        pkgVersion: res.pkgVersion || state.pkgVersion,
        version: res.version || state.version,
        enabled: res.enabled !== false,
        addons: res.addons ? { ...res.addons } : state.addons,
        localShortSha: res.localShortSha || state.localShortSha,
        lastCheck: res.lastCheck || state.lastCheck
      };
      renderCard();
    };

    const ensureMounted = () => {
      if (disposed) return;
      const hostInfo = findAppearanceHost();
      if (!hostInfo) return;
      const existing = document.getElementById(SEC_ID);
      if (existing && existing.parentElement === hostInfo.parent) {
        if (hostInfo.afterEl && existing.previousElementSibling !== hostInfo.afterEl) {
          hostInfo.afterEl.insertAdjacentElement('afterend', existing);
        }
        return;
      }
      if (existing) existing.remove();
      cardEl = document.createElement('section');
      cardEl.id = SEC_ID;
      cardEl.className = 'ag-pa-set-card';
      if (hostInfo.afterEl) {
        hostInfo.afterEl.insertAdjacentElement('afterend', cardEl);
      } else {
        hostInfo.parent.appendChild(cardEl);
      }
      renderCard();
      void refreshState();
    };

    const scheduleMount = () => {
      if (disposed || mountRaf) return;
      mountRaf = requestAnimationFrame(() => {
        mountRaf = 0;
        ensureMounted();
      });
    };

    const obs = new MutationObserver(scheduleMount);
    if (document.body) {
      obs.observe(document.body, { childList: true, subtree: true });
    }
    ensureMounted();

    cleanupFns.push(() => {
      disposed = true;
      ac.abort();
      if (mountRaf) cancelAnimationFrame(mountRaf);
      mountRaf = 0;
      try { obs.disconnect(); } catch {}
      document.getElementById(SEC_ID)?.remove();
      cardEl = null;
      pendingRpc.clear();
      try { delete window.__ag_pa_on_settings_rpc; } catch { window.__ag_pa_on_settings_rpc = null; }
    });
  }

  function startAddons() {
    mountConversationRenameHook();
    mountSettingsCard();
    if (addons.sidebarHoverPeek !== false) mountSidebarHoverPeek();
    if (addons.collapsedUnreadBadge !== false) mountCollapsedUnreadBadge();
    if (addons.conversationPreviews !== false) mountConversationPreviews();
    if (addons.sidebarDateGroups !== false) mountSidebarDateGroups();
    if (addons.suggesterPersist !== false) mountSuggesterPersistence();
    if (addons.doubleEscStop !== false) mountDoubleEscStop();
    if (addons.inlineMessageEdit !== false) mountInlineMessageEdit();
    if (addons.quoteAutoFocus !== false) mountQuoteAutoFocus();
    if (addons.sideQuestionBadge !== false) mountSideQuestionBadge();
  }

  if (document.body) {
    startAddons();
  } else {
    window.addEventListener('DOMContentLoaded', startAddons, { once: true });
  }
})(__AG_PA_BOOT__);
