// On-demand translation status and searchable, paged subtitle history.
(function initializeSubtitleTools() {
    'use strict';
    const PAGE_SIZE = 50;
    const PHASES = {
        idle: 'Ready', queued: 'Queued', translating: 'Translating', rate_limited: 'Waiting for rate limit',
        retrying: 'Retrying', cache: 'Loaded from saved translations', paused: 'Paused', complete: 'Complete', error: 'Translation error'
    };
    let player = null, wrapper = null, toggle = null, panel = null, nodes = {}, callbacks = {};
    let listeners = [], rowListeners = [], observer = null, restorePosition = null;
    let refreshTimer = null, countdownTimer = null, measureFrame = 0, generation = 0;
    let page = 0, search = '', rowSignature = '', busyRetry = false, busyClear = false;
    let feedback = '', feedbackError = false;

    /** Read a localized label and substitute named values. Args: key, fallback, values. Returns: string. */
    function message(key, fallback, values = {}) {
        let text = fallback;
        try { text = chrome.i18n.getMessage(key) || fallback; } catch (_) { /* Use the bundled fallback. */ }
        return text.replace(/\{(\w+)\}/g, (match, name) => Object.hasOwn(values, name) ? String(values[name]) : match);
    }

    /** Create a text-only DOM node. Args: tag, attributes, text. Returns: HTMLElement. */
    function element(tag, attributes = {}, text = '') {
        const node = document.createElement(tag);
        Object.entries(attributes).forEach(([key, value]) => node.setAttribute(key, String(value)));
        if (text) node.textContent = text;
        return node;
    }

    /** Register a removable listener. Args: node, event, handler, group, capture. Returns: void. */
    function listen(node, event, handler, group = listeners, capture = false) {
        node.addEventListener(event, handler, capture);
        group.push(() => node.removeEventListener(event, handler, capture));
    }

    /** Update a text node only when its value differs. Args: node, value. Returns: void. */
    function setText(node, value) {
        if (node.textContent !== value) node.textContent = value;
    }

    /** Check whether data and rendering work may run. Args: none. Returns: boolean. */
    function isOpen() { return Boolean(panel && !panel.hidden); }

    /** Check shared-menu ownership. Args: none. Returns: boolean. */
    function isHosted() { return wrapper?.dataset.crHosted === 'true'; }

    /** Format an original cue timestamp. Args: seconds. Returns: string. */
    function timestamp(seconds) {
        const total = Math.max(0, Math.floor(Number(seconds) || 0));
        const hours = Math.floor(total / 3600), minutes = Math.floor(total / 60) % 60, rest = total % 60;
        return (hours ? `${hours}:` : '') + `${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`;
    }

    /** Bound counts supplied by the scheduler. Args: value. Returns: number. */
    function count(value) { return Number.isFinite(Number(value)) ? Math.max(0, Math.floor(Number(value))) : 0; }

    /** Cancel pending work when hidden or removed. Args: none. Returns: void. */
    function stopScheduledWork() {
        if (refreshTimer !== null) clearTimeout(refreshTimer);
        if (countdownTimer !== null) clearTimeout(countdownTimer);
        if (measureFrame) cancelAnimationFrame(measureFrame);
        refreshTimer = countdownTimer = null; measureFrame = 0;
    }

    /** Size the open panel against its player, without polling layout. Args: none. Returns: void. */
    function measurePlayer() {
        measureFrame = 0;
        if (!isOpen() || !player || isHosted()) return;
        const width = Math.max(0, player.clientWidth - 32), height = Math.max(0, player.clientHeight - 72);
        wrapper.style.setProperty('--cr-tools-max-width', `${width}px`);
        wrapper.style.setProperty('--cr-tools-max-height', `${height}px`);
    }

    /** Coalesce player resizing only while the panel is open. Args: none. Returns: void. */
    function scheduleMeasure() {
        if (isOpen() && !isHosted() && !measureFrame) measureFrame = requestAnimationFrame(measurePlayer);
    }

    /** Show feedback without rendering a hidden panel. Args: text, isError. Returns: void. */
    function showFeedback(text, isError = false) {
        feedback = text; feedbackError = isError;
        if (!isOpen()) return;
        setText(nodes.feedback, text);
        nodes.feedback.dataset.error = String(isError);
    }

    /** Copy original text and translation, guarding stale async results. Args: row. Returns: Promise<void>. */
    async function copyRow(row) {
        const token = generation;
        const lines = [`${timestamp(row.start)} – ${timestamp(row.end)}`, row.source];
        if (row.translation) lines.push(row.translation);
        try {
            if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
            await navigator.clipboard.writeText(lines.filter(Boolean).join('\n'));
            if (token === generation) showFeedback(message('tools_copied', 'Subtitle copied.'));
        } catch (_) {
            if (token === generation) showFeedback(message('tools_copy_failed', 'Could not copy the subtitle.'), true);
        }
    }

    /** Run a requested retry or persistent-cache clear. Args: kind. Returns: Promise<void>. */
    async function runAction(kind) {
        const retry = kind === 'retry';
        if (retry ? busyRetry : busyClear) return;
        const action = retry ? callbacks.onRetryCurrent : callbacks.onClearCache;
        if (typeof action !== 'function') return;
        const token = generation;
        if (retry) busyRetry = true; else busyClear = true;
        const button = retry ? nodes.retry : nodes.clear;
        button.disabled = true;
        showFeedback(message('tools_working', 'Working…'));
        try {
            const result = await action();
            if (token !== generation) return;
            if (result?.success === false) {
                showFeedback(String(result.error || message('tools_action_failed', 'The action could not be completed.')), true);
            } else {
                showFeedback(retry ? message('tools_retry_started', 'Current subtitles queued for translation.')
                    : message('tools_cache_cleared', 'Translation cache cleared. Current subtitles are kept.'));
            }
        } catch (error) {
            if (token === generation) showFeedback(String(error?.message || message('tools_action_failed', 'The action could not be completed.')), true);
        } finally {
            if (token === generation) {
                if (retry) busyRetry = false; else busyClear = false;
                refresh();
            }
        }
    }

    /** Replace only the visible history page when its content changes. Args: rows. Returns: void. */
    function renderRows(rows) {
        const signature = JSON.stringify(rows);
        if (signature === rowSignature) return;
        rowSignature = signature;
        const focused = document.activeElement;
        const focusId = focused?.dataset?.crToolsId, focusAction = focused?.dataset?.crToolsAction;
        rowListeners.splice(0).forEach(dispose => dispose());
        const children = rows.map(row => {
            const item = element('li', { class: 'cr-tools-row' });
            const seek = element('button', { type: 'button', class: 'cr-tools-entry',
                'data-cr-tools-id': row.id, 'data-cr-tools-action': 'seek',
                title: message('tools_seek', 'Seek to {time}', { time: timestamp(row.start) }) });
            seek.appendChild(element('span', { class: 'cr-tools-time' }, `${timestamp(row.start)} – ${timestamp(row.end)}`));
            seek.appendChild(element('span', { class: 'cr-tools-label' }, message('tools_source', 'Original')));
            seek.appendChild(element('span', { class: 'cr-tools-source', dir: 'auto' }, row.source));
            seek.appendChild(element('span', { class: 'cr-tools-label' }, message('tools_translation', 'Translation')));
            seek.appendChild(element('span', { class: 'cr-tools-translation', dir: 'auto' }, row.translation
                || (row.isAI ? message('tools_untranslated', 'Not translated yet') : message('tools_official', 'Official subtitle'))));
            const copy = element('button', { type: 'button', class: 'cr-tools-copy',
                'data-cr-tools-id': row.id, 'data-cr-tools-action': 'copy' }, message('tools_copy', 'Copy subtitle'));
            listen(seek, 'click', () => {
                try { callbacks.onSeek?.(Math.max(0, Number(row.start) || 0)); }
                catch (error) { showFeedback(String(error?.message || message('tools_action_failed', 'The action could not be completed.')), true); }
            }, rowListeners);
            listen(copy, 'click', () => { void copyRow(row); }, rowListeners);
            item.appendChild(seek); item.appendChild(copy);
            return item;
        });
        nodes.list.replaceChildren(...children);
        if (focusId !== undefined && focusAction) {
            for (const item of children) {
                const button = Array.from(item.children).find(child => child.dataset.crToolsId === focusId && child.dataset.crToolsAction === focusAction);
                if (button) { button.focus({ preventScroll: true }); break; }
            }
        }
    }

    /** Render live status and, when requested, bounded history. Args: includeHistory. Returns: void. */
    function render(includeHistory = true) {
        if (!isOpen()) return;
        if (countdownTimer !== null) clearTimeout(countdownTimer);
        countdownTimer = null;
        try {
            const status = callbacks.getStatus?.() || {};
            const phase = String(status.phase || 'idle');
            setText(nodes.phase, message(`tools_phase_${phase}`, PHASES[phase] || phase));
            nodes.phase.dataset.error = String(phase === 'error');
            setText(nodes.counts, message('tools_counts', '{completed} / {total} translated · {active} active · {queued} queued', {
                completed: count(status.completed), total: count(status.total), active: count(status.active), queued: count(status.queued)
            }));
            setText(nodes.cache, message('tools_cache_hits', 'Loaded from cache: {count}', { count: count(status.cacheHits) }));
            nodes.retry.disabled = busyRetry || !status.canRetry || typeof callbacks.onRetryCurrent !== 'function';
            nodes.clear.disabled = busyClear || typeof callbacks.onClearCache !== 'function';
            const wait = Math.max(0, Number(status.retryAfterMs) || 0);
            setText(nodes.wait, wait > 0 ? message('tools_retry_after', 'Retry in {seconds}s', { seconds: Math.ceil(wait / 1000) }) : '');
            nodes.wait.hidden = wait <= 0;
            setText(nodes.error, status.error ? String(status.error) : '');
            nodes.error.hidden = !status.error;
            if (includeHistory) {
                const history = callbacks.getHistory?.() || [];
                const query = search.trim().toLocaleLowerCase();
                const rows = Array.isArray(history) ? history : [];
                const filtered = query ? rows.filter(row => String(row.source || '').toLocaleLowerCase().includes(query)
                    || String(row.translation || '').toLocaleLowerCase().includes(query)) : rows;
                const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
                page = Math.max(0, Math.min(page, pages - 1));
                setText(nodes.page, message('tools_page', 'Page {page} of {pages} · {count} subtitles', { page: page + 1, pages, count: filtered.length }));
                nodes.previous.disabled = page === 0; nodes.next.disabled = page >= pages - 1;
                setText(nodes.empty, history.length ? message('tools_empty', 'No subtitles match your search.') : message('tools_no_history', 'No subtitles are available yet.'));
                nodes.empty.hidden = filtered.length > 0;
                renderRows(filtered.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map(row => ({
                    id: String(row.id), start: Number(row.start) || 0, end: Number(row.end) || 0,
                    source: String(row.source || ''), translation: String(row.translation || ''), isAI: Boolean(row.isAI)
                })));
            }
            showFeedback(feedback, feedbackError);
            if (wait > 0) countdownTimer = setTimeout(() => { countdownTimer = null; render(false); }, Math.min(wait, 1000));
        } catch (_) {
            showFeedback(message('tools_read_failed', 'Could not read translation status.'), true);
        }
    }

    /** Merge frequent partial/status/search notifications while visible. Args: none. Returns: void. */
    function refresh() {
        if (!isOpen() || refreshTimer !== null) return;
        refreshTimer = setTimeout(() => { refreshTimer = null; render(); }, 150);
    }

    /** Lazily build the panel and accessible controls. Args: none. Returns: void. */
    function buildPanel() {
        panel = element('section', { id: 'cr-translation-tools-panel', role: 'dialog', 'aria-labelledby': 'cr-tools-title' });
        panel.hidden = true;
        const heading = element('div', { class: 'cr-tools-heading' });
        if (isHosted()) { heading.hidden = true; panel.setAttribute('role', 'group'); }
        heading.appendChild(element('strong', { id: 'cr-tools-title' }, message('tools_title', 'Translation status & history')));
        nodes.close = element('button', { type: 'button', class: 'cr-tools-close', 'aria-label': message('tools_close', 'Close translation tools') }, '×');
        heading.appendChild(nodes.close); panel.appendChild(heading);
        nodes.phase = element('strong', { class: 'cr-tools-phase', role: 'status', 'aria-live': 'polite' });
        nodes.counts = element('p', { class: 'cr-tools-counts' });
        nodes.cache = element('p', { class: 'cr-tools-muted' });
        nodes.wait = element('p', { class: 'cr-tools-wait' });
        nodes.error = element('p', { class: 'cr-tools-error', role: 'status' });
        [nodes.phase, nodes.counts, nodes.cache, nodes.wait, nodes.error].forEach(node => panel.appendChild(node));
        const actions = element('div', { class: 'cr-tools-actions' });
        nodes.retry = element('button', { id: 'cr-tools-retry', type: 'button' }, message('tools_retry_current', 'Retranslate current subtitles'));
        nodes.clear = element('button', { id: 'cr-tools-clear-cache', type: 'button' }, message('tools_clear_cache', 'Clear translation cache'));
        actions.appendChild(nodes.retry); actions.appendChild(nodes.clear); panel.appendChild(actions);
        nodes.feedback = element('p', { id: 'cr-tools-feedback', role: 'status', 'aria-live': 'polite' });
        panel.appendChild(nodes.feedback);
        panel.appendChild(element('label', { for: 'cr-tools-search' }, message('tools_search', 'Search original or translation')));
        nodes.search = element('input', { id: 'cr-tools-search', type: 'search', autocomplete: 'off',
            placeholder: message('tools_search_placeholder', 'Search subtitles…') });
        panel.appendChild(nodes.search);
        nodes.empty = element('p', { class: 'cr-tools-muted' }); panel.appendChild(nodes.empty);
        nodes.list = element('ol', { id: 'cr-tools-history', class: 'cr-tools-history' }); panel.appendChild(nodes.list);
        const pages = element('nav', { class: 'cr-tools-pages' });
        nodes.previous = element('button', { id: 'cr-tools-previous', type: 'button' }, message('tools_previous', 'Previous'));
        nodes.page = element('span', { id: 'cr-tools-page', role: 'status', 'aria-live': 'polite' });
        nodes.next = element('button', { id: 'cr-tools-next', type: 'button' }, message('tools_next', 'Next'));
        pages.appendChild(nodes.previous); pages.appendChild(nodes.page); pages.appendChild(nodes.next); panel.appendChild(pages);
        wrapper.appendChild(panel);
        /**
         * Scroll the active hosted page container or standalone panel back to top.
         *
         * Returns:
         *   void
         */
        const resetScroll = () => {
            const scroller = (typeof panel.closest === 'function' && panel.closest('.cr-subtitle-menu-page')) || panel;
            scroller.scrollTop = 0;
        };
        listen(nodes.close, 'click', () => setOpen(false, true));
        listen(nodes.search, 'input', () => { search = nodes.search.value; page = 0; refresh(); });
        listen(nodes.previous, 'click', () => { page--; render(); resetScroll(); });
        listen(nodes.next, 'click', () => { page++; render(); resetScroll(); });
        listen(nodes.retry, 'click', () => { void runAction('retry'); });
        listen(nodes.clear, 'click', () => { void runAction('clear'); });
    }

    /** Toggle the nonmodal panel and its observers. Args: open, restoreFocus. Returns: void. */
    function setOpen(open, restoreFocus = false) {
        if (!panel && open) buildPanel();
        if (!panel) return;
        panel.hidden = !open;
        toggle.setAttribute('aria-expanded', String(open));
        stopScheduledWork();
        observer?.disconnect();
        if (open) {
            render();
            if (!isHosted()) { measurePlayer(); observer?.observe(player); nodes.close.focus(); }
        } else if (restoreFocus && !isHosted()) toggle.focus();
    }

    /** Create or remount the tools with current episode callbacks. Args: nextPlayer, nextCallbacks. Returns: void. */
    function setup(nextPlayer, nextCallbacks = {}) {
        if (!nextPlayer) return;
        const callbacksChanged = callbacks !== nextCallbacks, playerChanged = player !== nextPlayer;
        if (callbacksChanged) {
            generation++; busyRetry = busyClear = false; feedback = ''; feedbackError = false;
            page = 0; rowSignature = ''; callbacks = nextCallbacks;
        }
        if (playerChanged) {
            restorePosition?.(); restorePosition = null;
            player = nextPlayer;
            if (!globalThis.CRPlayerControls && getComputedStyle(player).position === 'static') {
                const original = player.style.position, target = player;
                player.style.position = 'relative';
                restorePosition = () => { if (target.style.position === 'relative') target.style.position = original; };
            }
        }
        if (!wrapper) {
            wrapper = element('div', { id: 'cr-translation-tools' });
            toggle = element('button', { id: 'cr-tools-toggle', type: 'button', 'aria-controls': 'cr-translation-tools-panel',
                'aria-expanded': 'false', 'aria-haspopup': 'dialog' }, message('tools_toggle', 'Translation tools'));
            wrapper.appendChild(toggle);
            listen(toggle, 'click', () => { if (!isHosted()) setOpen(!isOpen()); });
            listen(wrapper, 'click', event => event.stopPropagation());
            listen(wrapper, 'dblclick', event => event.stopPropagation());
            listen(wrapper, 'pointerdown', event => event.stopPropagation());
            listen(wrapper, 'keydown', event => event.stopPropagation());
            listen(document, 'keydown', event => {
                if (isHosted() || !isOpen() || event.isComposing || event.key !== 'Escape') return;
                if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
                const active = event.target || document.activeElement;
                const tag = String(active?.tagName || '').toUpperCase();
                if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || active?.isContentEditable) return;
                event.preventDefault(); event.stopPropagation(); setOpen(false, true);
            }, listeners, true);
            listen(document, 'pointerdown', event => { if (!isHosted() && isOpen() && !wrapper.contains(event.target)) setOpen(false); }, listeners, true);
            listen(window, 'resize', scheduleMeasure);
            if (!globalThis.CRPlayerControls && typeof ResizeObserver !== 'undefined') observer = new ResizeObserver(scheduleMeasure);
        }
        const remounted = wrapper.parentNode !== player;
        if (globalThis.CRPlayerControls) {
            toggle.hidden = true;
            CRPlayerControls.register(player, 'history', {
                label: message('player_tools_history', 'Translation & history'), element: wrapper, setOpen
            });
        } else if (remounted) player.appendChild(wrapper);
        if (isOpen() && (playerChanged || callbacksChanged || remounted)) {
            if (!isHosted()) { observer?.disconnect(); observer?.observe(player); measurePlayer(); }
            if (playerChanged || callbacksChanged || !isHosted()) refresh();
        }
    }

    /** Release all DOM, listeners, observers and scheduled work. Args: none. Returns: void. */
    function remove() {
        if (isHosted()) globalThis.CRPlayerControls?.unregister('history');
        generation++; stopScheduledWork(); observer?.disconnect(); observer = null;
        rowListeners.splice(0).forEach(dispose => dispose());
        listeners.splice(0).forEach(dispose => dispose());
        wrapper?.remove(); restorePosition?.(); restorePosition = null;
        player = wrapper = toggle = panel = null; nodes = {}; callbacks = {};
        page = 0; search = ''; rowSignature = ''; busyRetry = busyClear = false; feedback = ''; feedbackError = false;
    }

    globalThis.CRSubtitleTools = Object.freeze({ setup, refresh, remove });
})();
