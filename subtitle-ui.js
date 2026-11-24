// Player subtitle settings and bounded pointer dragging.
(function initializeSubtitleUI() {
    'use strict';
    const POSITION = { subBottom: 10, subTop: 'auto', subLeft: '0', subWidth: '100%' };
    const STYLE = { ...POSITION, subSize: 26, subColor: '', subBgOpacity: 65, subLocked: false, subDelay: 0 };
    let settings = { ...STYLE }, isAI = false;
    let savedSettings = { ...STYLE }, appliedSettings = null;
    let player = null, container = null, text = null, wrapper = null, panel = null, toggle = null;
    let controls = {}, listeners = [], textListeners = [], observer = null;
    let drag = null, dragFrame = 0, measureFrame = 0, suppressClick = false, restorePosition = null;
    const styleSaver = CRSettings.createStyleSaver(patch => {
        Object.assign(savedSettings, patch);
        if (controls.status) controls.status.textContent = message('style_saved', 'Saved');
    }, (_error, patch) => {
        const next = { ...settings }, pending = styleSaver.pending();
        Object.keys(patch).forEach(key => {
            if (!(key in pending) && next[key] === patch[key]) next[key] = savedSettings[key];
        });
        apply(next, isAI, true);
        if (controls.status) controls.status.textContent = message('style_save_failed', 'Could not save settings. Please try again.');
    });

    /** Read a localized message. Args: key/fallback (string). Returns: string. */
    function message(key, fallback) {
        try { return chrome.i18n.getMessage(key) || fallback; } catch (_) { return fallback; }
    }

    /** Create a node safely. Args: tag (string), attributes (Object), value (string). Returns: HTMLElement. */
    function element(tag, attributes = {}, value = '') {
        const node = document.createElement(tag);
        Object.entries(attributes).forEach(([key, val]) => node.setAttribute(key, String(val)));
        if (value) node.textContent = value;
        return node;
    }

    /** Register a removable listener. Args: target, type, handler, options, group. Returns: undefined. */
    function listen(target, type, handler, options = false, group = listeners) {
        target.addEventListener(type, handler, options);
        group.push(() => target.removeEventListener(type, handler, options));
    }

    /** Resolve the subtitle source color. Args: none. Returns: string. */
    function automaticColor() { return isAI ? (settings.transEngine === 'custom_llm' ? '#00ffff' : '#55ff55') : '#ffff00'; }

    /** Check shared-menu ownership. Args: none. Returns: boolean. */
    function isHosted() { return wrapper?.dataset.crHosted === 'true'; }

    /** Open or close the nonmodal panel. Args: open/restoreFocus (boolean). Returns: undefined. */
    function setPanelOpen(open, restoreFocus = false) {
        if (!panel) return;
        panel.hidden = !open;
        toggle.setAttribute('aria-expanded', String(open));
        if (!open) styleSaver.flush();
        if (isHosted()) return;
        if (open) controls.close.focus();
        else if (restoreFocus) toggle.focus();
    }

    /**
     * Dispatch an immediate subtitle delay preview event for content.js without waiting
     * for storage debounce.
     *
     * Args:
     *   subDelay (number): Normalized subtitle time offset in seconds.
     *
     * Returns:
     *   void
     */
    function emitDelayPreview(subDelay) {
        if (typeof CustomEvent !== 'function' || typeof window?.dispatchEvent !== 'function') return;
        window.dispatchEvent(new CustomEvent('CR_SUBTITLE_DELAY_PREVIEW', { detail: { subDelay } }));
    }

    /**
     * Format a pixel offset as a bounded CSS percentage, snapping sub-pixel values
     * below 0.01% to "0%" so scientific notation never leaks into CSS or storage.
     *
     * Args:
     *   pixels (number): Clamped pixel coordinate relative to the player.
     *   total (number): Player dimension in pixels.
     *
     * Returns:
     *   string: CSS percentage string with at most two decimal places.
     */
    function formatDragPercent(pixels, total) {
        const pct = total > 0 ? (pixels / total) * 100 : 0;
        if (!Number.isFinite(pct) || pct < 0.01) return '0%';
        return `${Number(Math.min(100, pct).toFixed(2))}%`;
    }

    /** Apply and save only changed settings. Args: patch (Object), immediate (boolean). Returns: undefined. */
    function save(patch, immediate = false) {
        if (!CRSettings.extensionAvailable()) {
            if (controls.status) controls.status.textContent = message('extension_reload_required', 'Extension updated. Refresh this page to continue.');
            return;
        }
        const next = CRSettings.normalize({ ...settings, ...patch });
        const values = Object.fromEntries(Object.keys(patch).filter(key => next[key] !== settings[key]).map(key => [key, next[key]]));
        const delayChanged = Object.prototype.hasOwnProperty.call(patch, 'subDelay') && next.subDelay !== settings.subDelay;
        apply(next, isAI, true);
        if (delayChanged) emitDelayPreview(next.subDelay);
        if (Object.keys(values).length) styleSaver.queue(values, immediate);
        else if (immediate) styleSaver.flush();
    }

    /** Add a labelled slider. Args: id/key/fallback, min/max/step, onInput. Returns: {input, output}. */
    function addRange(id, key, fallback, min, max, step, onInput) {
        const row = element('div', { class: 'cr-panel-row' });
        const label = element('label', { for: id }, message(key, fallback));
        const output = element('output', { for: id });
        label.appendChild(output);
        const input = element('input', { id, type: 'range', min, max, step });
        row.appendChild(label); row.appendChild(input); panel.appendChild(row);
        listen(input, 'input', onInput);
        listen(input, 'change', () => styleSaver.flush());
        listen(input, 'blur', () => styleSaver.flush());
        return { input, output };
    }

    /** Create the panel and dismissal handlers once. Args: none. Returns: undefined. */
    function buildControls() {
        wrapper = element('div', { id: 'cr-inplayer-controls-wrapper' });
        toggle = element('button', {
            id: 'cr-inplayer-btn', type: 'button', 'aria-controls': 'cr-inplayer-panel',
            'aria-expanded': 'false', 'aria-haspopup': 'dialog'
        }, message('style_adjust_btn', 'Subtitle settings'));
        panel = element('div', { id: 'cr-inplayer-panel', role: 'dialog',
            'aria-label': message('style_section_title', 'Subtitle appearance') });
        panel.hidden = true;
        const heading = element('div', { class: 'cr-panel-heading' });
        controls.heading = heading;
        heading.appendChild(element('strong', {}, message('style_section_title', 'Subtitle appearance')));
        controls.close = element('button', { type: 'button', class: 'cr-panel-close',
            'aria-label': message('style_close', 'Close subtitle settings') }, '×');
        heading.appendChild(controls.close); panel.appendChild(heading);
        panel.appendChild(element('p', { class: 'cr-panel-hint' }, message('style_live_hint', 'Changes apply immediately.')));
        controls.size = addRange('cr-range-size', 'font_size_label', 'Font size', 14, 60, 1,
            event => save({ subSize: Number(event.target.value) }));
        controls.bottom = addRange('cr-range-bottom', 'vertical_pos_label', 'Distance from bottom', 0, 95, 1,
            event => save({ ...POSITION, subBottom: Number(event.target.value) }));
        const colorRow = element('div', { class: 'cr-panel-row cr-color-row' });
        colorRow.appendChild(element('label', { for: 'cr-color-picker' }, message('font_color_label', 'Font color')));
        controls.color = element('input', { id: 'cr-color-picker', type: 'color' });
        controls.autoColor = element('button', { type: 'button', id: 'cr-auto-color-btn', 'aria-pressed': 'true' }, message('color_auto', 'Automatic'));
        colorRow.appendChild(controls.color); colorRow.appendChild(controls.autoColor); panel.appendChild(colorRow);
        controls.opacity = addRange('cr-range-opacity', 'bg_opacity_label', 'Background opacity', 0, 100, 1,
            event => save({ subBgOpacity: Number(event.target.value) }));
        controls.delay = addRange('cr-range-delay', 'sub_delay_label', 'Subtitle delay', -10, 10, 0.1,
            event => save({ subDelay: Number(event.target.value) }));
        controls.delay.input.setAttribute('aria-describedby', 'cr-delay-hint');
        panel.appendChild(element('p', { id: 'cr-delay-hint', class: 'cr-panel-hint' },
            message('sub_delay_hint', 'Positive values show subtitles later; negative values show them earlier.')));
        const lockRow = element('label', { class: 'cr-lock-row', for: 'cr-sub-lock' });
        controls.lock = element('input', { type: 'checkbox', id: 'cr-sub-lock' });
        lockRow.appendChild(controls.lock);
        lockRow.appendChild(element('span', {}, message('sub_locked_label', 'Lock subtitle position')));
        panel.appendChild(lockRow);
        panel.appendChild(element('p', { class: 'cr-panel-hint' },
            message('subtitle_drag_hint', 'Drag subtitles to move them. Lock position to prevent changes.')));
        const actions = element('div', { class: 'cr-panel-actions' });
        controls.resetPosition = element('button', { type: 'button', id: 'cr-reset-position-btn' }, message('reset_position_btn', 'Reset position'));
        controls.resetAll = element('button', { type: 'button', id: 'cr-reset-style-btn' }, message('reset_all_style_btn', 'Reset all styles'));
        actions.appendChild(controls.resetPosition); actions.appendChild(controls.resetAll); panel.appendChild(actions);
        controls.status = element('span', { class: 'cr-style-status', role: 'status', 'aria-live': 'polite' });
        panel.appendChild(controls.status);
        wrapper.appendChild(toggle); wrapper.appendChild(panel);

        listen(toggle, 'click', () => { if (!isHosted()) setPanelOpen(panel.hidden); });
        listen(controls.close, 'click', () => setPanelOpen(false, true));
        listen(controls.color, 'input', event => save({ subColor: event.target.value }));
        listen(controls.color, 'change', () => styleSaver.flush());
        listen(controls.color, 'blur', () => styleSaver.flush());
        listen(controls.autoColor, 'click', () => save({ subColor: '' }, true));
        listen(controls.lock, 'change', event => save({ subLocked: event.target.checked }, true));
        listen(controls.resetPosition, 'click', () => save(POSITION, true));
        listen(controls.resetAll, 'click', () => save(STYLE, true));
        listen(wrapper, 'click', event => event.stopPropagation());
        listen(wrapper, 'dblclick', event => event.stopPropagation());
        listen(wrapper, 'pointerdown', event => event.stopPropagation());
        listen(wrapper, 'keydown', event => event.stopPropagation());
        listen(document, 'pointerdown', event => {
            if (!isHosted() && panel && !panel.hidden && !wrapper.contains(event.target)) setPanelOpen(false);
        }, true);
        listen(document, 'keydown', event => {
            if (!isHosted() && !event.isComposing && event.key === 'Escape'
                && !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey
                && panel && !panel.hidden) {
                event.preventDefault(); event.stopPropagation(); setPanelOpen(false, true);
            }
        }, true);
        listen(window, 'resize', scheduleMeasure);
        listen(window, 'blur', () => styleSaver.flush());
        listen(window, 'pagehide', () => styleSaver.flush());
    }

    /** Update CSS boundary measurements. Args: none. Returns: undefined. */
    function measure(rect, parentRect) {
        const scale = player.clientWidth && parentRect.width ? parentRect.width / player.clientWidth : 1;
        const set = (node, key, value) => {
            if (node.style.getPropertyValue(key) !== value) node.style.setProperty(key, value);
        };
        if (wrapper && !isHosted()) {
            set(wrapper, '--cr-panel-max-height', `${Math.max(80, parentRect.height / scale - 88)}px`);
            set(wrapper, '--cr-panel-max-width', `${Math.max(0, parentRect.width / scale - 32)}px`);
        }
        if (rect.width <= 0 || rect.height <= 0) return;
        set(container, '--cr-sub-measured-width', `${rect.width / scale}px`);
        set(container, '--cr-sub-measured-height', `${rect.height / scale}px`);
    }

    /** Coalesce resize callbacks into one frame. Args: none. Returns: undefined. */
    function scheduleMeasure() {
        if (!measureFrame) measureFrame = requestAnimationFrame(() => {
            measureFrame = 0;
            if (dragFrame || !text || !container || !player) return;
            measure(text.getBoundingClientRect(), player.getBoundingClientRect());
        });
    }

    /** Apply subtitle styles and sync controls. Args: nextSettings (Object), useAI (boolean). Returns: undefined. */
    function apply(nextSettings, useAI = isAI, local = false) {
        if (!local) Object.assign(savedSettings, CRSettings.normalize(nextSettings));
        const merged = { ...settings, ...nextSettings, ...(local ? {} : styleSaver.pending()) };
        settings = globalThis.CRSettings ? CRSettings.normalize(merged) : merged;
        isAI = useAI;
        if (settings.subLocked && drag) cancelDrag();
        const changed = key => !appliedSettings || appliedSettings[key] !== settings[key];
        const sourceChanged = !appliedSettings || appliedSettings.isAI !== isAI || changed('transEngine');
        if (appliedSettings && !sourceChanged && !Object.keys(STYLE).some(changed)) return;
        if (container && text) {
            if (changed('subWidth')) container.dataset.crFreePosition = String(settings.subWidth === 'auto');
            if (changed('subBottom')) container.style.setProperty('--cr-sub-bottom', settings.subBottom === 'auto' ? 'auto' : `${settings.subBottom}%`);
            if (changed('subTop')) container.style.setProperty('--cr-sub-top', settings.subTop);
            if (changed('subLeft')) container.style.setProperty('--cr-sub-left', settings.subLeft);
            if (changed('subWidth')) container.style.setProperty('--cr-sub-width', settings.subWidth);
            if (changed('subSize')) text.style.setProperty('--cr-sub-size', `${settings.subSize}px`);
            if (changed('subColor') || sourceChanged) text.style.setProperty('--cr-sub-color', settings.subColor || automaticColor());
            if (changed('subBgOpacity')) text.style.setProperty('--cr-sub-bg', `rgba(0, 0, 0, ${settings.subBgOpacity / 100})`);
            if (changed('subLocked')) {
                text.dataset.crLocked = String(settings.subLocked);
                container.classList?.toggle('cr-dual-sub-locked', Boolean(settings.subLocked));
            }
            if (changed('subSize') || changed('subWidth')) scheduleMeasure();
        }
        appliedSettings = { ...settings, isAI };
        if (!wrapper) return;
        controls.size.input.value = settings.subSize;
        controls.size.output.textContent = `${settings.subSize}px`;
        controls.bottom.input.value = settings.subBottom === 'auto' ? 10 : settings.subBottom;
        controls.bottom.input.disabled = Boolean(settings.subLocked);
        controls.bottom.output.textContent = (settings.subBottom === 'auto' || settings.subTop !== 'auto')
            ? message('subtitle_position_free', 'Custom position') : `${settings.subBottom}%`;
        controls.color.value = settings.subColor || automaticColor();
        controls.autoColor.setAttribute('aria-pressed', String(!settings.subColor));
        controls.opacity.input.value = settings.subBgOpacity;
        controls.opacity.output.textContent = `${settings.subBgOpacity}%`;
        controls.delay.input.value = settings.subDelay;
        controls.delay.output.textContent = `${settings.subDelay > 0 ? '+' : ''}${Number(settings.subDelay).toFixed(1)}s`;
        controls.lock.checked = Boolean(settings.subLocked);
    }

    /** Paint a drag from the initial text rectangle. Args: none. Returns: undefined. */
    function paintDrag() {
        dragFrame = 0;
        if (!drag || !drag.started || !player || !text) return;
        if (measureFrame) cancelAnimationFrame(measureFrame);
        measureFrame = 0;
        const parentRect = player.getBoundingClientRect(), textRect = text.getBoundingClientRect();
        if (!parentRect.width || !parentRect.height) return;
        const left = Math.max(0, Math.min(parentRect.width - textRect.width, drag.initialLeft + drag.x - drag.startX));
        const top = Math.max(0, Math.min(parentRect.height - textRect.height, drag.initialTop + drag.y - drag.startY));
        drag.position = {
            subLeft: formatDragPercent(left, parentRect.width),
            subTop: formatDragPercent(top, parentRect.height),
            subBottom: 'auto',
            subWidth: 'auto'
        };
        // All geometry is read before position or measurement CSS is written.
        measure(textRect, parentRect);
        container.dataset.crFreePosition = 'true';
        container.style.setProperty('--cr-sub-left', drag.position.subLeft);
        container.style.setProperty('--cr-sub-top', drag.position.subTop);
        container.style.setProperty('--cr-sub-bottom', 'auto');
        container.style.setProperty('--cr-sub-width', 'auto');
    }

    /** Release pointer capture without saving. Args: none. Returns: undefined. */
    function cancelDrag() {
        if (dragFrame) cancelAnimationFrame(dragFrame);
        dragFrame = 0;
        const previous = drag; drag = null;
        if (previous?.started) appliedSettings = null;
        if (text) {
            text.dataset.crDragging = 'false';
            if (previous && text.hasPointerCapture && text.hasPointerCapture(previous.pointerId)) text.releasePointerCapture(previous.pointerId);
        }
    }

    /** Bind dragging to the current text node. Args: nextText (HTMLElement). Returns: undefined. */
    function bindText(nextText) {
        cancelDrag();
        textListeners.splice(0).forEach(dispose => dispose());
        text = nextText;
        if (!text) return;
        listen(text, 'pointerdown', event => {
            if (settings.subLocked || event.button !== 0 || event.isPrimary === false) return;
            const rect = text.getBoundingClientRect(), parentRect = player.getBoundingClientRect();
            suppressClick = false;
            drag = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY,
                x: event.clientX, y: event.clientY, initialLeft: rect.left - parentRect.left,
                initialTop: rect.top - parentRect.top, started: false, position: null };
            // A click does not change layout; the text's actual bounds anchor a later drag.
            if (text.setPointerCapture) text.setPointerCapture(event.pointerId);
            event.stopPropagation();
        }, false, textListeners);
        listen(text, 'pointermove', event => {
            if (!drag || event.pointerId !== drag.pointerId) return;
            drag.x = event.clientX; drag.y = event.clientY;
            if (!drag.started && Math.hypot(drag.x - drag.startX, drag.y - drag.startY) <= 5) return;
            drag.started = true; text.dataset.crDragging = 'true';
            event.preventDefault(); event.stopPropagation();
            if (!dragFrame) dragFrame = requestAnimationFrame(paintDrag);
        }, false, textListeners);
        listen(text, 'pointerup', event => {
            if (!drag || event.pointerId !== drag.pointerId) return;
            if (drag.started) {
                drag.x = event.clientX; drag.y = event.clientY;
                if (dragFrame) cancelAnimationFrame(dragFrame);
                paintDrag();
                const position = drag.position;
                suppressClick = true; cancelDrag();
                if (position) save(position, true);
                event.preventDefault(); event.stopPropagation();
            } else cancelDrag();
        }, false, textListeners);
        listen(text, 'pointercancel', () => { cancelDrag(); apply(settings, isAI); }, false, textListeners);
        listen(text, 'lostpointercapture', () => { if (drag) { cancelDrag(); apply(settings, isAI); } }, false, textListeners);
        listen(text, 'click', event => {
            if (!suppressClick) return;
            suppressClick = false; event.preventDefault(); event.stopPropagation();
        }, false, textListeners);
    }

    /** Create or move controls into a player. Args: playerContainer, nextSettings, useAI. Returns: undefined. */
    function setup(playerContainer, nextSettings, useAI = false) {
        if (!playerContainer) return;
        const nextContainer = document.getElementById('my-cr-dual-sub-container');
        const nextText = document.getElementById('my-cr-dual-sub-text');
        const changed = player !== playerContainer || container !== nextContainer || text !== nextText;
        if (player !== playerContainer) {
            if (restorePosition) restorePosition();
            restorePosition = null; player = playerContainer;
            if (!globalThis.CRPlayerControls && getComputedStyle(player).position === 'static') {
                const previous = player.style.position, positionedPlayer = player;
                player.style.position = 'relative';
                restorePosition = () => {
                    if (positionedPlayer.style.position === 'relative') positionedPlayer.style.position = previous;
                };
            }
        }
        container = nextContainer;
        if (text !== nextText) bindText(nextText);
        if (!wrapper) buildControls();
        if (globalThis.CRPlayerControls) {
            toggle.hidden = true;
            controls.heading.hidden = true;
            panel.setAttribute('role', 'group');
            CRPlayerControls.register(player, 'appearance', {
                label: message('player_tools_appearance', 'Appearance'), element: wrapper, setOpen: setPanelOpen
            });
        } else if (wrapper.parentNode !== player) player.appendChild(wrapper);
        if (changed) {
            appliedSettings = null;
            if (observer) observer.disconnect();
            if (typeof ResizeObserver !== 'undefined') {
                observer = new ResizeObserver(scheduleMeasure); observer.observe(player);
                if (text) observer.observe(text);
            }
        }
        apply(nextSettings, useAI);
        scheduleMeasure();
    }

    /** Dispose controls, resize observation, and every listener. Args: none. Returns: undefined. */
    function remove() {
        styleSaver.flush();
        if (isHosted()) globalThis.CRPlayerControls?.unregister('appearance');
        cancelDrag();
        if (measureFrame) cancelAnimationFrame(measureFrame);
        measureFrame = 0;
        if (observer) observer.disconnect();
        observer = null;
        listeners.splice(0).forEach(dispose => dispose());
        textListeners.splice(0).forEach(dispose => dispose());
        if (wrapper) wrapper.remove();
        if (restorePosition) restorePosition();
        restorePosition = null;
        wrapper = panel = toggle = player = container = text = null;
        controls = {};
        appliedSettings = null;
    }

    globalThis.CRSubtitleUI = Object.freeze({ setup, apply, remove });
})();
