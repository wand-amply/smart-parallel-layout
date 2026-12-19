'use strict';

/*
 * Smart Parallel Layout & Auto Sidebar
 *
 * - Hover the left/right edge of the active note to expand a sidebar or to open
 *   a temporary "opposite mode" split (Read <-> Source) next to it.
 * - Sidebars whose edge behavior is "sidebar" collapse again when the pointer
 *   moves away from them.
 *
 * Requires Obsidian 1.13.0+ (declarative settings API).
 */

const { Plugin, PluginSettingTab, View, MarkdownView } = require('obsidian');

const DEFAULT_SETTINGS = {
    leftEdgeBehavior: 'sidebar',
    rightEdgeBehavior: 'parallel',

    // Width (px) of the trigger zone inside the active note.
    edgeTriggerWidth: 12,

    // Delay (ms) before an edge action is triggered.
    triggerDelay: 0,

    // Delay (ms) before a temporary parallel pane closes.
    closeDelay: 300
};

const BEHAVIORS = ['sidebar', 'parallel', 'none'];

// Distance (px) the pointer must move past a sidebar before it auto-collapses.
const SIDEBAR_LEAVE_MARGIN = 30;

// Slack (px) at the boundary between the temporary pane and the original pane.
const BOUNDARY_TOLERANCE = 2;

// Delay (ms) before the scroll position is re-applied in the new pane.
const SCROLL_RESTORE_DELAY = 75;

// Overlays that pause hover-based layout changes while they are open.
const BLOCKING_OVERLAY_SELECTOR = [
    '.modal-container',
    '.menu',
    '.suggestion-container',
    '.prompt',
    '.popover'
].join(', ');

module.exports = class SmartParallelLayout extends Plugin {
    settings = Object.assign({}, DEFAULT_SETTINGS);

    isUnloading = false;
    isSplitting = false;

    // Temporary parallel-view session.
    temporaryEditLeaf = null;
    temporaryOriginLeaf = null;
    temporarySide = null;
    originInitiallyGrouped = false;

    // Incremented whenever a session is opened or closed, so stale
    // asynchronous work can never modify a newer session.
    sessionGeneration = 0;

    // Edge-hover state.
    hoverTimeout = null;
    hoverTarget = null;

    // Temporary-session timers and listeners.
    closeTimeout = null;
    scrollTimeout = null;
    sessionAbort = null;

    async onload() {
        await this.loadSettings();

        this.addSettingTab(new SmartParallelLayoutSettingTab(this.app, this));

        // One shared pointer handler for sidebars, edge hover and the
        // temporary-pane tracker. Capture phase so views that stop mouse
        // events cannot blind it; passive because it never cancels anything.
        this.registerDomEvent(document, 'mousemove', this.onMouseMove, {
            capture: true,
            passive: true
        });

        this.registerEvent(
            this.app.workspace.on('layout-change', this.onLayoutChange)
        );

        // Best effort: do not leave a temporary pane behind in the saved layout.
        this.registerEvent(this.app.workspace.on('quit', this.onQuit));
    }

    onunload() {
        this.isUnloading = true;

        this.clearHoverTarget();
        this.closeTemporaryEditor();
    }

    /* ------------------------------------------------------------------ */
    /* Settings                                                            */
    /* ------------------------------------------------------------------ */

    async loadSettings() {
        const saved = await this.loadData();

        this.settings = this.normalizeSettings(
            Object.assign(
                {},
                DEFAULT_SETTINGS,
                saved && typeof saved === 'object' ? saved : null
            )
        );
    }

    async saveSettings() {
        await this.saveData(this.settings);
    }

    /**
     * Sanitize settings in case data.json was edited by hand or written by an
     * older version.
     */
    normalizeSettings(raw) {
        const settings = Object.assign({}, raw);

        settings.triggerDelay = this.clampInteger(
            settings.triggerDelay,
            0,
            2000,
            DEFAULT_SETTINGS.triggerDelay
        );

        settings.closeDelay = this.clampInteger(
            settings.closeDelay,
            0,
            3000,
            DEFAULT_SETTINGS.closeDelay
        );

        settings.edgeTriggerWidth = this.clampInteger(
            settings.edgeTriggerWidth,
            4,
            40,
            DEFAULT_SETTINGS.edgeTriggerWidth
        );

        if (!BEHAVIORS.includes(settings.leftEdgeBehavior)) {
            settings.leftEdgeBehavior = DEFAULT_SETTINGS.leftEdgeBehavior;
        }

        if (!BEHAVIORS.includes(settings.rightEdgeBehavior)) {
            settings.rightEdgeBehavior = DEFAULT_SETTINGS.rightEdgeBehavior;
        }

        return settings;
    }

    clampInteger(value, min, max, fallback) {
        let number = Number.parseInt(String(value), 10);

        if (!Number.isFinite(number)) {
            number = fallback;
        }

        return Math.min(max, Math.max(min, number));
    }

    /**
     * Called by the settings tab after a value changed, so a pending timer
     * created with the old value cannot fire afterwards.
     */
    onSettingChanged(key) {
        if (key === 'closeDelay') {
            this.clearCloseTimeout();
        } else {
            this.clearHoverTarget();
        }
    }

    /* ------------------------------------------------------------------ */
    /* Timers                                                              */
    /* ------------------------------------------------------------------ */

    clearHoverTimeout() {
        if (this.hoverTimeout !== null) {
            window.clearTimeout(this.hoverTimeout);
            this.hoverTimeout = null;
        }
    }

    clearHoverTarget() {
        this.clearHoverTimeout();
        this.hoverTarget = null;
    }

    clearCloseTimeout() {
        if (this.closeTimeout !== null) {
            window.clearTimeout(this.closeTimeout);
            this.closeTimeout = null;
        }
    }

    clearScrollTimeout() {
        if (this.scrollTimeout !== null) {
            window.clearTimeout(this.scrollTimeout);
            this.scrollTimeout = null;
        }
    }

    /* ------------------------------------------------------------------ */
    /* Workspace helpers                                                   */
    /* ------------------------------------------------------------------ */

    /**
     * Returns true if a modal, menu, suggestion box, or popover is open.
     * This is a document-wide query, so callers only run it right before they
     * would act, never on every mouse move.
     */
    hasBlockingOverlay(doc = document) {
        return Boolean(doc.querySelector(BLOCKING_OVERLAY_SELECTOR));
    }

    getLeafEl(leaf) {
        if (!leaf) {
            return null;
        }

        return (
            leaf.containerEl ||
            (leaf.view && leaf.view.containerEl) ||
            null
        );
    }

    isLeafAttached(leaf) {
        const el = this.getLeafEl(leaf);

        return Boolean(el && el.isConnected);
    }

    /**
     * The focused leaf (replaces the obsolete Workspace.activeLeaf property).
     */
    getActiveLeaf() {
        const view = this.app.workspace.getActiveViewOfType(View);

        return view ? view.leaf : null;
    }

    isUsableMainLeaf(leaf) {
        if (!this.isLeafAttached(leaf)) {
            return false;
        }

        // Excludes leaves inside the side docks and pop-out windows.
        return leaf.getRoot() === this.app.workspace.rootSplit;
    }

    isParallelCandidate(leaf) {
        return (
            this.isUsableMainLeaf(leaf) &&
            leaf.view instanceof MarkdownView &&
            Boolean(leaf.view.file)
        );
    }

    expandSidebar(side) {
        const split =
            side === 'left'
                ? this.app.workspace.leftSplit
                : this.app.workspace.rightSplit;

        if (split && split.collapsed) {
            split.expand();
        }
    }

    /* ------------------------------------------------------------------ */
    /* Pointer handling                                                    */
    /* ------------------------------------------------------------------ */

    /**
     * Hot path: runs for every mouse move, so cheap checks come first and the
     * document-wide overlay query only runs when an action is about to happen.
     */
    onMouseMove = (evt) => {
        if (this.isUnloading) {
            return;
        }

        // A button is held: resizing, selecting text, drag and drop.
        if (evt.buttons !== 0) {
            this.clearHoverTarget();
            this.clearCloseTimeout();
            return;
        }

        const workspace = this.app.workspace;

        if (!workspace.layoutReady) {
            return;
        }

        this.autoCollapseSidebars(evt, workspace);

        if (this.temporaryEditLeaf) {
            this.trackTemporarySession(evt);
        } else {
            this.trackEdgeHover(evt);
        }
    };

    /**
     * Collapse a sidebar after the pointer moved away from it.
     */
    autoCollapseSidebars(evt, workspace) {
        const settings = this.settings;
        const leftSplit = workspace.leftSplit;
        const rightSplit = workspace.rightSplit;

        const collapseLeft =
            settings.leftEdgeBehavior === 'sidebar' &&
            this.isPointerBeyondSidebar(leftSplit, evt.clientX, 'left');

        const collapseRight =
            settings.rightEdgeBehavior === 'sidebar' &&
            this.isPointerBeyondSidebar(rightSplit, evt.clientX, 'right');

        if (!collapseLeft && !collapseRight) {
            return;
        }

        if (this.hasBlockingOverlay(document)) {
            return;
        }

        if (collapseLeft) {
            leftSplit.collapse();
        }

        if (collapseRight) {
            rightSplit.collapse();
        }
    }

    isPointerBeyondSidebar(split, clientX, side) {
        if (!split || split.collapsed) {
            return false;
        }

        const el = split.containerEl;

        if (!el || !el.isConnected) {
            return false;
        }

        const rect = el.getBoundingClientRect();

        return side === 'left'
            ? clientX > rect.right + SIDEBAR_LEAVE_MARGIN
            : clientX < rect.left - SIDEBAR_LEAVE_MARGIN;
    }

    /**
     * Track the left and right boundaries of the active main-workspace leaf.
     */
    trackEdgeHover(evt) {
        const settings = this.settings;

        if (
            this.isSplitting ||
            (settings.leftEdgeBehavior === 'none' &&
                settings.rightEdgeBehavior === 'none')
        ) {
            this.clearHoverTarget();
            return;
        }

        const leaf = this.getActiveLeaf();

        if (!this.isUsableMainLeaf(leaf)) {
            this.clearHoverTarget();
            return;
        }

        const rect = this.getLeafEl(leaf).getBoundingClientRect();

        if (evt.clientY < rect.top || evt.clientY > rect.bottom) {
            this.clearHoverTarget();
            return;
        }

        const width = settings.edgeTriggerWidth;
        let side = null;

        if (evt.clientX >= rect.left && evt.clientX <= rect.left + width) {
            side = 'left';
        } else if (
            evt.clientX >= rect.right - width &&
            evt.clientX <= rect.right
        ) {
            side = 'right';
        }

        if (side === null || this.hasBlockingOverlay(document)) {
            this.clearHoverTarget();
            return;
        }

        this.considerEdgeTarget(
            side,
            side === 'left'
                ? settings.leftEdgeBehavior
                : settings.rightEdgeBehavior,
            leaf
        );
    }

    /**
     * Check and schedule an edge action.
     */
    considerEdgeTarget(side, behavior, leaf) {
        if (behavior === 'none') {
            this.clearHoverTarget();
            return;
        }

        if (behavior === 'parallel' && !this.isParallelCandidate(leaf)) {
            this.clearHoverTarget();
            return;
        }

        const current = this.hoverTarget;

        if (
            current &&
            current.side === side &&
            current.behavior === behavior &&
            current.leaf === leaf
        ) {
            return;
        }

        this.clearHoverTimeout();

        const target = { side, behavior, leaf };

        this.hoverTarget = target;

        const execute = () => {
            this.hoverTimeout = null;

            // Do not execute a stale timer.
            if (this.hoverTarget !== target) {
                return;
            }

            if (
                this.isUnloading ||
                this.isSplitting ||
                this.temporaryEditLeaf
            ) {
                return;
            }

            this.executeEdgeBehavior(
                target.side,
                target.behavior,
                target.leaf
            );
        };

        if (this.settings.triggerDelay === 0) {
            execute();
        } else {
            this.hoverTimeout = window.setTimeout(
                execute,
                this.settings.triggerDelay
            );
        }
    }

    executeEdgeBehavior(side, behavior, originLeaf) {
        if (behavior === 'sidebar') {
            this.expandSidebar(side);
            return;
        }

        if (behavior === 'parallel') {
            void this.openTemporaryEditor(originLeaf, side);
        }
    }

    /* ------------------------------------------------------------------ */
    /* Temporary parallel view                                             */
    /* ------------------------------------------------------------------ */

    /**
     * Safely retrieve the current Markdown scroll state.
     */
    getLeafScroll(leaf) {
        try {
            const view = leaf && leaf.view;
            const mode = view && view.currentMode;

            if (mode && typeof mode.getScroll === 'function') {
                return mode.getScroll();
            }
        } catch (error) {
            console.debug(
                'Smart Parallel Layout: unable to read scroll state.',
                error
            );
        }

        return null;
    }

    /**
     * Apply a previously captured Markdown scroll state.
     */
    applyLeafScroll(leaf, scrollState) {
        if (scrollState === null || scrollState === undefined) {
            return;
        }

        try {
            const view = leaf && leaf.view;
            const mode = view && view.currentMode;

            if (mode && typeof mode.applyScroll === 'function') {
                mode.applyScroll(scrollState);
            }
        } catch (error) {
            console.debug(
                'Smart Parallel Layout: unable to restore scroll state.',
                error
            );
        }
    }

    /**
     * Create an opposite-mode view on the requested side.
     */
    async openTemporaryEditor(originLeaf, side) {
        if (
            this.isUnloading ||
            this.isSplitting ||
            this.temporaryEditLeaf ||
            !this.isParallelCandidate(originLeaf)
        ) {
            return;
        }

        if (side !== 'left' && side !== 'right') {
            return;
        }

        this.isSplitting = true;
        this.clearHoverTarget();

        const generation = ++this.sessionGeneration;
        const isStale = (leaf) =>
            this.isUnloading ||
            generation !== this.sessionGeneration ||
            this.temporaryEditLeaf !== leaf;

        let editLeaf = null;

        try {
            const originView = originLeaf.view;
            const file = originView.file;

            if (!file) {
                return;
            }

            const originViewState = originLeaf.getViewState();
            const originState = originViewState.state || {};

            let currentMode = originState.mode;

            if (
                currentMode !== 'preview' &&
                currentMode !== 'source' &&
                typeof originView.getMode === 'function'
            ) {
                currentMode = originView.getMode();
            }

            // Reading view becomes source mode.
            // Source/live-preview mode becomes reading view.
            const targetMode = currentMode === 'preview' ? 'source' : 'preview';
            const targetState = {
                mode: targetMode,
                source: targetMode === 'source'
            };

            const scrollState = this.getLeafScroll(originLeaf);

            // "before" decides whether the new vertical split appears
            // before/left of the origin or after/right of it.
            editLeaf = this.app.workspace.createLeafBySplit(
                originLeaf,
                'vertical',
                side === 'left'
            );

            if (!editLeaf) {
                throw new Error('Obsidian did not return a new split leaf.');
            }

            // Store the leaf immediately so an exception cannot orphan it.
            this.temporaryEditLeaf = editLeaf;
            this.temporaryOriginLeaf = originLeaf;
            this.temporarySide = side;
            this.originInitiallyGrouped = Boolean(originViewState.group);

            // Open straight into the target mode and scroll position, instead
            // of opening in the default mode and switching afterwards.
            await editLeaf.openFile(file, {
                state: targetState,
                eState:
                    typeof scrollState === 'number'
                        ? { scroll: scrollState }
                        : undefined
            });

            if (isStale(editLeaf)) {
                return;
            }

            // Safety net: if the requested mode was not applied, switch now.
            const openedViewState = editLeaf.getViewState();
            const openedState = openedViewState.state || {};

            if (
                openedState.mode !== targetState.mode ||
                Boolean(openedState.source) !== targetState.source
            ) {
                openedViewState.state = Object.assign(
                    {},
                    openedState,
                    targetState
                );

                await editLeaf.setViewState(openedViewState);

                if (isStale(editLeaf)) {
                    return;
                }
            }

            // Use Obsidian's linked-view grouping for ongoing same-file
            // navigation.
            originLeaf.setGroupMember(editLeaf);

            this.app.workspace.setActiveLeaf(editLeaf, { focus: true });

            this.installSessionListeners(editLeaf);

            // Safety net for the scroll position: the opposite mode may still
            // be laying out right after opening.
            this.clearScrollTimeout();
            this.scrollTimeout = window.setTimeout(() => {
                this.scrollTimeout = null;

                if (!isStale(editLeaf) && this.isLeafAttached(editLeaf)) {
                    this.applyLeafScroll(editLeaf, scrollState);
                }
            }, SCROLL_RESTORE_DELAY);
        } catch (error) {
            console.error(
                'Smart Parallel Layout: failed to open temporary editor.',
                error
            );

            if (editLeaf && this.temporaryEditLeaf === editLeaf) {
                this.closeTemporaryEditor();
            } else if (editLeaf && this.isLeafAttached(editLeaf)) {
                try {
                    editLeaf.detach();
                } catch (detachError) {
                    console.error(
                        'Smart Parallel Layout: failed to remove incomplete leaf.',
                        detachError
                    );
                }
            }
        } finally {
            this.isSplitting = false;
        }
    }

    /**
     * Direction-aware temporary-pane closing: close after the pointer has been
     * in the original pane for "close delay" ms.
     */
    trackTemporarySession(evt) {
        if (!this.reconcileTemporarySession()) {
            return;
        }

        const leafEl = this.getLeafEl(this.temporaryEditLeaf);
        const tabsEl = leafEl.closest('.workspace-tabs') || leafEl;
        const rect = tabsEl.getBoundingClientRect();

        const crossedIntoOrigin =
            this.temporarySide === 'left'
                ? evt.clientX > rect.right + BOUNDARY_TOLERANCE
                : evt.clientX < rect.left - BOUNDARY_TOLERANCE;

        if (
            !crossedIntoOrigin ||
            this.hasBlockingOverlay(leafEl.ownerDocument || document)
        ) {
            this.clearCloseTimeout();
            return;
        }

        this.scheduleTemporaryClose();
    }

    scheduleTemporaryClose() {
        if (this.closeTimeout !== null) {
            return;
        }

        this.closeTimeout = window.setTimeout(() => {
            this.closeTimeout = null;
            this.closeTemporaryEditor();
        }, this.settings.closeDelay);
    }

    /**
     * Leaving the Obsidian window must not close the pane. "mouseleave" on the
     * root element fires only when the pointer leaves the window itself.
     */
    onWindowLeave = () => {
        this.clearCloseTimeout();
    };

    installSessionListeners(editLeaf) {
        this.removeSessionListeners();

        const el = this.getLeafEl(editLeaf);
        const doc = (el && el.ownerDocument) || document;
        const controller = new AbortController();

        doc.documentElement.addEventListener('mouseleave', this.onWindowLeave, {
            signal: controller.signal,
            passive: true
        });

        this.sessionAbort = controller;
    }

    removeSessionListeners() {
        if (this.sessionAbort) {
            this.sessionAbort.abort();
            this.sessionAbort = null;
        }
    }

    /**
     * Returns true while the temporary leaf is alive. If the user closed it
     * by other means (tab close button, Ctrl/Cmd+W, ...), reset the session.
     */
    reconcileTemporarySession() {
        if (!this.temporaryEditLeaf) {
            return false;
        }

        if (!this.isLeafAttached(this.temporaryEditLeaf)) {
            this.finishDetachedTemporarySession();
            return false;
        }

        return true;
    }

    onLayoutChange = () => {
        // While a split is being created the session is still half-built.
        if (this.temporaryEditLeaf && !this.isSplitting) {
            this.reconcileTemporarySession();
        }
    };

    onQuit = () => {
        this.closeTemporaryEditor();
    };

    /**
     * Reset state when the user manually closed the temporary leaf.
     */
    finishDetachedTemporarySession() {
        this.endTemporarySession(false);
    }

    /**
     * Close and destroy the temporary split.
     */
    closeTemporaryEditor() {
        this.endTemporarySession(true);
    }

    endTemporarySession(detachLeaf) {
        this.sessionGeneration++;

        this.clearCloseTimeout();
        this.clearScrollTimeout();
        this.removeSessionListeners();

        const leaf = this.temporaryEditLeaf;
        const originLeaf = this.temporaryOriginLeaf;
        const shouldRemoveGeneratedGroup = !this.originInitiallyGrouped;

        this.temporaryEditLeaf = null;
        this.temporaryOriginLeaf = null;
        this.temporarySide = null;
        this.originInitiallyGrouped = false;

        if (
            shouldRemoveGeneratedGroup &&
            originLeaf &&
            this.isLeafAttached(originLeaf)
        ) {
            try {
                // Remove the one-use linked-view group created by this plugin.
                originLeaf.setGroup('');
            } catch (error) {
                console.debug(
                    'Smart Parallel Layout: unable to restore origin group.',
                    error
                );
            }
        }

        if (detachLeaf && leaf && this.isLeafAttached(leaf)) {
            try {
                leaf.detach();
            } catch (error) {
                console.error(
                    'Smart Parallel Layout: error detaching temporary leaf.',
                    error
                );
            }
        }
    }
};

/**
 * Declarative settings tab (Obsidian 1.13+). Obsidian renders the controls,
 * indexes them for settings search and validates the numeric ranges.
 */
class SmartParallelLayoutSettingTab extends PluginSettingTab {
    constructor(app, plugin) {
        super(app, plugin);
        this.plugin = plugin;
    }

    getSettingDefinitions() {
        return [
            {
                name: 'Left edge hover behavior',
                desc: 'What happens when you hover the left edge of the active note; a parallel split opens on the left.',
                control: {
                    type: 'dropdown',
                    key: 'leftEdgeBehavior',
                    defaultValue: DEFAULT_SETTINGS.leftEdgeBehavior,
                    options: {
                        sidebar: 'Left sidebar',
                        parallel: 'Parallel split',
                        none: 'None'
                    }
                }
            },
            {
                name: 'Right edge hover behavior',
                desc: 'What happens when you hover the right edge of the active note; a parallel split opens on the right.',
                control: {
                    type: 'dropdown',
                    key: 'rightEdgeBehavior',
                    defaultValue: DEFAULT_SETTINGS.rightEdgeBehavior,
                    options: {
                        sidebar: 'Right sidebar',
                        parallel: 'Parallel split',
                        none: 'None'
                    }
                }
            },
            {
                name: 'Edge trigger width (px)',
                desc: 'Width of the hover zone inside each edge of the active note (4–40).',
                control: {
                    type: 'number',
                    key: 'edgeTriggerWidth',
                    min: 4,
                    max: 40,
                    step: 1,
                    placeholder: String(DEFAULT_SETTINGS.edgeTriggerWidth)
                }
            },
            {
                name: 'Trigger delay (ms)',
                desc: 'How long to wait before an edge action runs (0–2000).',
                control: {
                    type: 'number',
                    key: 'triggerDelay',
                    min: 0,
                    max: 2000,
                    step: 10,
                    placeholder: String(DEFAULT_SETTINGS.triggerDelay)
                }
            },
            {
                name: 'Close delay (ms)',
                desc: 'How long to wait before the temporary split closes after the pointer enters the original pane (0–3000).',
                control: {
                    type: 'number',
                    key: 'closeDelay',
                    min: 0,
                    max: 3000,
                    step: 10,
                    placeholder: String(DEFAULT_SETTINGS.closeDelay)
                }
            }
        ];
    }

    /**
     * Replaces the default write path so that every change is sanitized,
     * cancels timers that used the old value, and is saved.
     */
    async setControlValue(key, value) {
        if (value === undefined || value === null) {
            return;
        }

        const settings = this.plugin.settings;

        settings[key] = value;
        Object.assign(settings, this.plugin.normalizeSettings(settings));

        this.plugin.onSettingChanged(key);

        await this.plugin.saveSettings();
    }
}
