// One native-player entry for subtitle appearance and translation history.
/** Initialize the shared player controls. Args: none. Returns: void. */
(function initializePlayerControls() {
    const STACK_SELECTOR = '[data-testid="bottom-right-controls-stack"]';
    const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
    const entries = new Map(), listeners = [];
    let player = null, stack = null, button = null, menu = null, tabs = null, close = null;
    let childObserver = null, visibilityObserver = null, resizeObserver = null, frame = null;
    let restorePosition = null, previousFocus = null, selected = null, open = false, nativeVisible = false, openedViaFallback = false;

    /**
     * Check whether a DOM node is an editable form control or contenteditable element.
     *
     * Args:
     *   target (*): Event target or active element.
     *
     * Returns:
     *   boolean: True when target accepts text or form input.
     */
    function isEditableTarget(target) {
        if (!target || typeof target !== 'object') return false;
        const tag = String(target.tagName || '').toUpperCase();
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
        if (target.isContentEditable) return true;
        if (typeof target.getAttribute === 'function') {
            const editable = target.getAttribute('contenteditable');
            if (editable === '' || editable === 'true') return true;
        }
        if (typeof target.closest === 'function' && target.closest('[contenteditable=""], [contenteditable="true"]')) return true;
        return false;
    }

    /** Read a localized label with a fallback. Args: key, fallback. Returns: string. */
    function message(key, fallback) {
        try { return chrome.i18n.getMessage(key) || fallback; } catch (_) { return fallback; }
    }

    /** Create a safe HTML node. Args: tag, attributes, text. Returns: HTMLElement. */
    function element(tag, attributes = {}, text = '') {
        const node = document.createElement(tag);
        Object.entries(attributes).forEach(([key, value]) => node.setAttribute(key, value));
        if (text) node.textContent = text;
        return node;
    }

    /** Set an attribute only when it changes. Args: node, key, value. Returns: void. */
    function attribute(node, key, value) {
        if (node.getAttribute(key) !== String(value)) node.setAttribute(key, value);
    }

    /** Register a disposable listener. Args: node, type, callback, options. Returns: void. */
    function listen(node, type, callback, options) {
        node.addEventListener(type, callback, options);
        listeners.push(() => node.removeEventListener(type, callback, options));
    }

    /** Draw a subtitle-frame icon using genuine SVG nodes. Args: none. Returns: SVGElement. */
    function subtitleIcon() {
        const svg = document.createElementNS(SVG_NAMESPACE, 'svg');
        Object.entries({ viewBox: '0 0 24 24', width: '24', height: '24', fill: 'none',
            stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round',
            'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false' })
            .forEach(([key, value]) => svg.setAttribute(key, value));
        const framePath = document.createElementNS(SVG_NAMESPACE, 'rect');
        Object.entries({ x: '3', y: '5', width: '18', height: '14', rx: '2' })
            .forEach(([key, value]) => framePath.setAttribute(key, value));
        const lines = document.createElementNS(SVG_NAMESPACE, 'path');
        lines.setAttribute('d', 'M7 11h4m3 0h3M7 15h10');
        svg.appendChild(framePath); svg.appendChild(lines);
        return svg;
    }

    /** Return entries in consistent visual/keyboard order. Args: none. Returns: Array. */
    function orderedEntries() {
        return ['appearance', 'history'].map(key => entries.get(key)).filter(Boolean);
    }

    /** Cancel layout work and detach open-only observation. Args: none. Returns: void. */
    function stopLayout() {
        if (frame !== null) cancelAnimationFrame(frame);
        frame = null;
        resizeObserver?.disconnect();
    }

    /** Coalesce layout updates while the menu is open. Args: none. Returns: void. */
    function scheduleLayout() {
        if (!open || frame !== null) return;
        frame = requestAnimationFrame(() => { frame = null; measure(); });
    }

    /** Clamp the menu above native controls, including scaled/fullscreen players and fallback mode. Args: none. Returns: void. */
    function measure() {
        if (!open || !player || !menu) return;
        // Finish geometry reads before writing any layout styles.
        const playerRect = player.getBoundingClientRect();
        const stackRect = stack ? stack.getBoundingClientRect() : null;
        const buttonRect = stack && button ? button.getBoundingClientRect() : null;
        const width = player.clientWidth || playerRect.width, height = player.clientHeight || playerRect.height;
        if (!width || !height) return;
        const scaleX = playerRect.width / width || 1, scaleY = playerRect.height / height || 1;
        const inset = Math.min(12, width / 8, height / 8), gap = 10;
        const menuWidth = Math.max(0, Math.min(420, width - inset * 2));
        const desiredBottom = stackRect
            ? height - (stackRect.top - playerRect.top) / scaleY + gap
            : inset + 12;
        // Very small players use a bounded inset instead of losing all usable height.
        const bottom = Math.max(inset, Math.min(desiredBottom, Math.max(inset, height - 100)));
        const maxHeight = Math.max(0, height - bottom - inset);
        const anchorRight = buttonRect
            ? (buttonRect.right - playerRect.left) / scaleX
            : width - inset;
        const left = Math.max(inset, Math.min(anchorRight - menuWidth, width - menuWidth - inset));
        menu.style.width = `${menuWidth}px`;
        menu.style.left = `${left}px`;
        menu.style.bottom = `${bottom}px`;
        menu.style.maxHeight = `${maxHeight}px`;
    }

    /** Start observing dimensions only for a visible menu. Args: none. Returns: void. */
    function startLayout() {
        stopLayout();
        if (!open) return;
        resizeObserver?.observe(player);
        if (stack) resizeObserver?.observe(stack);
        resizeObserver?.observe(menu);
        scheduleLayout();
    }

    /** Synchronize tab semantics and notify adapters only on a changed state. Args: none. Returns: void. */
    function syncPages() {
        orderedEntries().forEach(entry => {
            const active = entry.key === selected, visible = open && active;
            attribute(entry.tab, 'aria-selected', active);
            entry.tab.tabIndex = active ? 0 : -1;
            entry.page.hidden = !visible;
            if (entry.open !== visible) {
                entry.open = visible;
                entry.setOpen(visible);
            }
        });
    }

    /** Restore keyboard focus without targeting faded native controls. Args: none. Returns: void. */
    function restoreFocus() {
        if (button && nativeVisible && !button.hidden) button.focus({ preventScroll: true });
        else if (previousFocus?.isConnected && previousFocus !== button && !menu?.contains(previousFocus)) {
            previousFocus.focus({ preventScroll: true });
        } else if (player) {
            const original = player.getAttribute('tabindex');
            player.setAttribute('tabindex', '-1');
            player.focus({ preventScroll: true });
            if (original === null) player.removeAttribute('tabindex');
            else player.setAttribute('tabindex', original);
        }
        previousFocus = null;
    }

    /** Open/close the shared dialog and selected adapter. Args: value, focusBack, allowFallback. Returns: void. */
    function setOpen(value, focusBack = false, allowFallback = false) {
        const hasNative = Boolean(stack && player?.contains(stack) && nativeVisible);
        const canFallback = Boolean(allowFallback && !stack && player);
        const next = Boolean(value && entries.size && (hasNative || canFallback));
        if (open === next) return;
        if (next) previousFocus = document.activeElement;
        open = next;
        openedViaFallback = next && !hasNative;
        menu.hidden = !open;
        attribute(button, 'aria-expanded', open);
        syncPages();
        startLayout();
        if (open) entries.get(selected)?.tab.focus({ preventScroll: true });
        else if (focusBack) restoreFocus();
    }

    /**
     * Toggle the shared dialog, allowing non-blocking fallback opening when no native
     * bottom-right control stack exists (e.g., legacy bitmovinplayer-container).
     *
     * Args:
     *   focusBack (boolean): Whether closing restores focus.
     *
     * Returns:
     *   boolean: Resulting open state.
     */
    function toggle(focusBack = true) {
        if (!player || !entries.size) return false;
        if (open) {
            setOpen(false, focusBack);
            return open;
        }
        if (stack) syncNativeVisibility();
        setOpen(true, focusBack, !stack);
        return open;
    }

    /** Activate a tab without remounting the inner UI. Args: key, focusTab. Returns: void. */
    function selectTab(key, focusTab = false) {
        if (!entries.has(key)) return;
        if (selected !== key) { selected = key; syncPages(); scheduleLayout(); }
        if (focusTab) entries.get(key).tab.focus({ preventScroll: true });
    }

    /** Implement automatic horizontal tab selection without capturing browser modifier shortcuts. Args: event. Returns: void. */
    function onTabKey(event) {
        if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
        const ordered = orderedEntries(), index = ordered.findIndex(entry => entry.tab === event.target);
        if (index < 0) return;
        let next;
        if (event.key === 'ArrowRight') next = (index + 1) % ordered.length;
        else if (event.key === 'ArrowLeft') next = (index + ordered.length - 1) % ordered.length;
        else if (event.key === 'Home') next = 0;
        else if (event.key === 'End') next = ordered.length - 1;
        else return;
        event.preventDefault(); event.stopPropagation(); selectTab(ordered[next].key, true);
    }

    /** Apply native toolbar visibility to keyboard/assistive semantics. Args: none. Returns: void. */
    function syncNativeVisibility() {
        let visible = Boolean(stack && player?.contains(stack));
        for (let node = stack; visible && node; node = node.parentElement) {
            const style = getComputedStyle(node);
            visible = !node.hidden && !node.hasAttribute('inert') && node.getAttribute('aria-hidden') !== 'true'
                && style.display !== 'none' && style.visibility !== 'hidden' && style.visibility !== 'collapse'
                && style.opacity !== '0';
            if (node === player) break;
        }
        nativeVisible = visible;
        if (!button) return;
        button.tabIndex = visible ? 0 : -1;
        attribute(button, 'aria-hidden', !visible);
        // A toolbar fade must not dismiss an already open menu.
    }

    /** Observe only the native visibility ancestors, excluding hosted panel changes. Args: none. Returns: void. */
    function observeVisibility() {
        visibilityObserver?.disconnect();
        for (let node = stack; node; node = node.parentElement) {
            visibilityObserver?.observe(node, { attributes: true,
                attributeFilter: ['hidden', 'aria-hidden', 'inert', 'class', 'style'] });
            if (node === player) break;
        }
    }

    /** Find a native control's direct wrapper in the right stack. Args: testId. Returns: HTMLElement|null. */
    function nativeControlWrapper(testId) {
        let node = stack.querySelector(`[data-testid="${testId}"]`);
        while (node && node.parentElement !== stack) node = node.parentElement;
        return node;
    }

    /** Find/remount the one icon before settings; keep extension controls hidden without the native stack. Args: none. Returns: void. */
    function syncNative() {
        if (!player || !button) return;
        const next = player.querySelector(STACK_SELECTOR);
        const changed = next !== stack;
        stack = next;
        if (menu.parentNode !== player) player.appendChild(menu);
        if (!stack) {
            button.hidden = true; button.remove(); nativeVisible = false;
            if (open && !openedViaFallback) setOpen(false);
        } else {
            const anchor = nativeControlWrapper('player-settings-menu-button') || nativeControlWrapper('fullscreen-button');
            if (button.parentNode !== stack || button.nextSibling !== anchor) stack.insertBefore(button, anchor);
            button.hidden = false;
            openedViaFallback = false;
        }
        // The same native stack may move under a new fading ancestor.
        observeVisibility();
        syncNativeVisibility();
        if (changed && open) startLayout();
    }

    /** Ignore text/owned mutations and scan only possible native-toolbar changes. Args: records. Returns: boolean. */
    function nativeStructureChanged(records) {
        // React can delete only our unrecognized children. Ignore our own move
        // records only after the final DOM state is already correctly mounted.
        if (menu.parentNode !== player || (stack && player.contains(stack) && button.parentNode !== stack)) return true;
        return records.some(record => {
            if (menu.contains(record.target) || record.target === button) return false;
            return [...record.addedNodes, ...record.removedNodes].some(node => {
                if (node.nodeType !== 1 || node === button || node === menu
                    || node.id === 'my-cr-dual-sub-container' || node.id === 'cr-dual-sub-toast') return false;
                return (stack && stack.contains(record.target)) || node === stack || (stack && node.contains(stack))
                    || node.matches(STACK_SELECTOR) || Boolean(node.querySelector(STACK_SELECTOR));
            });
        });
    }

    /** Construct shared UI once and install disposable listeners. Args: none. Returns: void. */
    function build() {
        const label = message('player_tools_label', 'Subtitle tools');
        button = element('button', { id: 'cr-subtitle-tools-button', type: 'button', title: label,
            'aria-label': label, 'aria-controls': 'cr-subtitle-menu', 'aria-haspopup': 'dialog', 'aria-expanded': 'false' });
        button.hidden = true; button.appendChild(subtitleIcon());
        menu = element('section', { id: 'cr-subtitle-menu', role: 'dialog', 'aria-label': label });
        menu.hidden = true;
        const header = element('div', { class: 'cr-subtitle-menu-header' });
        tabs = element('div', { role: 'tablist', 'aria-label': label, class: 'cr-subtitle-menu-tabs' });
        close = element('button', { id: 'cr-subtitle-menu-close', type: 'button',
            'aria-label': message('player_tools_close', 'Close subtitle tools') }, '×');
        header.appendChild(tabs); header.appendChild(close); menu.appendChild(header);
        listen(button, 'click', event => {
            event.stopPropagation();
            if (!open) syncNativeVisibility();
            setOpen(!open, true);
        });
        listen(button, 'dblclick', event => event.stopPropagation());
        listen(button, 'pointerdown', event => event.stopPropagation());
        listen(button, 'keydown', event => {
            if (['Enter', ' ', 'Spacebar', 'Escape'].includes(event.key)) event.stopPropagation();
        });
        listen(close, 'click', () => setOpen(false, true));
        listen(menu, 'click', event => event.stopPropagation());
        listen(menu, 'dblclick', event => event.stopPropagation());
        listen(menu, 'pointerdown', event => event.stopPropagation());
        listen(menu, 'keydown', event => event.stopPropagation());
        listen(menu, 'keyup', event => event.stopPropagation());
        listen(tabs, 'keydown', onTabKey);
        listen(document, 'keydown', event => {
            if (event.isComposing || event.keyCode === 229) return;
            if (event.altKey && event.shiftKey && !event.ctrlKey && !event.metaKey
                && (event.code === 'KeyS' || String(event.key || '').toLowerCase() === 's')) {
                if (isEditableTarget(event.target) || isEditableTarget(document.activeElement)) return;
                event.preventDefault(); event.stopPropagation();
                toggle(true);
                return;
            }
            if (!open || event.key !== 'Escape') return;
            if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
            if (isEditableTarget(event.target) || isEditableTarget(document.activeElement)) return;
            event.preventDefault(); event.stopPropagation(); setOpen(false, true);
        }, true);
        listen(document, 'pointerdown', event => {
            if (open && !menu.contains(event.target) && !button.contains(event.target)) setOpen(false);
        }, true);
        listen(window, 'resize', scheduleLayout);
        listen(document, 'fullscreenchange', scheduleLayout);
        listen(document, 'webkitfullscreenchange', scheduleLayout);
        if (typeof MutationObserver !== 'undefined') {
            childObserver = new MutationObserver(records => {
                if (nativeStructureChanged(records)) syncNative();
            });
            visibilityObserver = new MutationObserver(syncNativeVisibility);
        }
        if (typeof ResizeObserver !== 'undefined') resizeObserver = new ResizeObserver(scheduleLayout);
    }

    /** Move the shared UI to a replacement player and own only our positioning change. Args: nextPlayer. Returns: void. */
    function mount(nextPlayer) {
        if (player === nextPlayer) return;
        stopLayout(); childObserver?.disconnect(); visibilityObserver?.disconnect();
        if (player) {
            player.removeEventListener('transitionend', syncNativeVisibility, true);
            player.removeEventListener('transitioncancel', syncNativeVisibility, true);
            player.removeEventListener('animationend', syncNativeVisibility, true);
        }
        restorePosition?.(); restorePosition = null;
        player = nextPlayer; stack = null;
        if (getComputedStyle(player).position === 'static') {
            const target = player, original = target.style.position;
            target.style.position = 'relative';
            restorePosition = () => { if (target.style.position === 'relative') target.style.position = original; };
        }
        player.addEventListener('transitionend', syncNativeVisibility, true);
        player.addEventListener('transitioncancel', syncNativeVisibility, true);
        player.addEventListener('animationend', syncNativeVisibility, true);
        player.appendChild(menu);
        childObserver?.observe(player, { childList: true, subtree: true });
        syncNative();
        if (open) startLayout();
    }

    /** Register an existing panel, preserving its identity and unchanged open state. Args: nextPlayer, key, options. Returns: void. */
    function register(nextPlayer, key, options) {
        if (!nextPlayer || !['appearance', 'history'].includes(key) || !options?.element || typeof options.setOpen !== 'function') return;
        const label = options.label || (key === 'appearance' ? message('player_tools_appearance', 'Appearance')
            : message('player_tools_history', 'Translation & history'));
        const current = entries.get(key);
        if (player === nextPlayer && current?.element === options.element && current.element.parentNode === current.page
            && menu.parentNode === player && current.tab.textContent === label
            && stack && player.contains(stack) && button.parentNode === stack) {
            current.setOpen = options.setOpen;
            return;
        }
        if (!menu) build();
        mount(nextPlayer);
        let entry = entries.get(key);
        if (entry && entry.element !== options.element) { unregister(key); if (!menu) { build(); mount(nextPlayer); } entry = null; }
        if (!entry) {
            const tab = element('button', { id: `cr-subtitle-menu-tab-${key}`, type: 'button', role: 'tab',
                'aria-controls': `cr-subtitle-menu-page-${key}` });
            const page = element('div', { id: `cr-subtitle-menu-page-${key}`, role: 'tabpanel',
                'aria-labelledby': tab.id, class: 'cr-subtitle-menu-page' });
            page.hidden = true;
            entry = { key, tab, page, element: options.element, setOpen: options.setOpen, open: null };
            entry.onClick = () => selectTab(key);
            tab.addEventListener('click', entry.onClick);
            entries.set(key, entry);
            if (!selected) selected = key;
            orderedEntries().forEach(item => { tabs.appendChild(item.tab); menu.appendChild(item.page); });
        }
        entry.setOpen = options.setOpen;
        if (entry.tab.textContent !== label) entry.tab.textContent = label;
        entry.element.dataset.crHosted = 'true';
        if (entry.element.parentNode !== entry.page) entry.page.appendChild(entry.element);
        syncPages(); syncNative();
    }

    /** Release a hosted panel and all shared resources after the last registration. Args: key. Returns: void. */
    function unregister(key) {
        const entry = entries.get(key);
        if (!entry) return;
        if (entry.open) entry.setOpen(false);
        delete entry.element.dataset.crHosted;
        const hadFocus = entry.page.contains(document.activeElement) || entry.tab === document.activeElement;
        entry.tab.removeEventListener('click', entry.onClick);
        entry.page.remove(); entry.tab.remove(); entries.delete(key);
        if (selected === key) selected = orderedEntries()[0]?.key || null;
        if (entries.size) {
            syncPages(); scheduleLayout();
            if (open && hadFocus) entries.get(selected)?.tab.focus({ preventScroll: true });
            return;
        }
        open = false; openedViaFallback = false; stopLayout(); childObserver?.disconnect(); visibilityObserver?.disconnect();
        if (player) {
            player.removeEventListener('transitionend', syncNativeVisibility, true);
            player.removeEventListener('transitioncancel', syncNativeVisibility, true);
            player.removeEventListener('animationend', syncNativeVisibility, true);
        }
        listeners.splice(0).forEach(dispose => dispose());
        button?.remove(); menu?.remove(); restorePosition?.();
        player = stack = button = menu = tabs = close = null;
        childObserver = visibilityObserver = resizeObserver = restorePosition = previousFocus = null;
        nativeVisible = false; selected = null;
    }

    globalThis.CRPlayerControls = Object.freeze({ register, unregister, toggle });
})();
