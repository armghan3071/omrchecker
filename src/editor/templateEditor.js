/**
 * src/editor/templateEditor.js
 * Complete Visual OMR Template Creator workspace UI.
 * Supports reference/preprocessed sheet images, import/export of template.json,
 * all built-in and custom question types, multi-column & signed-numerical wizards,
 * interactive marker cropping, customLabels, outputColumns, and live OpenCV test runs.
 */
import './editor.css';
import {
    QUESTION_PRESETS,
    PREPROCESSOR_SPECS,
    PAGE_PRESETS,
    createEmptyState,
    cloneState,
    computePageDimensionsFromImage,
    importTemplateJson,
    exportTemplateJson,
    computeBlockGeometry,
    buildFieldLabels,
    safeParseFieldLabels,
    addBlockFromPreset,
    createSignedNumericalMacro,
    generateMultiColumnBlocks,
    duplicateBlocks,
    splitBlockAtRow,
    resizeBlockRowCount,
    deleteBlocks,
    renameBlock,
    alignAndDistributeBlocks,
    rescalePageDimensions,
    getAvailableOutputColumns,
    validateEditorState,
    getBlockColor,
    roundGap,
    clampInt,
    nextEditorId,
} from './model.js';
import { FIELD_TYPES } from '../constants.js';
import { EditorHistory } from './history.js';
import { EditorViewport } from './viewport.js';
import { EditorCanvasRenderer } from './canvasRenderer.js';
import { EditorInteractions } from './interactions.js';

function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === 'className') node.className = v;
        else if (k === 'textContent') node.textContent = v;
        else if (k === 'style' && typeof v === 'object') Object.assign(node.style, v);
        else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
        else if (v === true) node.setAttribute(k, '');
        else node.setAttribute(k, String(v));
    }
    for (const child of children) {
        if (child === null || child === undefined || child === false) continue;
        node.append(typeof child === 'string' ? document.createTextNode(child) : child);
    }
    return node;
}

async function decodeImageFile(file) {
    if (typeof createImageBitmap === 'function') {
        try {
            return await createImageBitmap(file, { imageOrientation: 'from-image' });
        } catch (_) {
            return await createImageBitmap(file);
        }
    }
    return await new Promise((resolve, reject) => {
        const url = URL.createObjectURL(file);
        const img = new Image();
        img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
        img.onerror = (err) => { URL.revokeObjectURL(url); reject(err); };
        img.src = url;
    });
}

function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Fallback roving-tabindex for browsers without native HTML `focusgroup`.
 */
function installRovingTabindexFallback(container, selector, orientation = 'horizontal') {
    if ('focusGroup' in HTMLElement.prototype) return;
    const getItems = () => Array.from(container.querySelectorAll(selector)).filter((n) => !n.hidden);
    const sync = (activeEl = null) => {
        const items = getItems();
        items.forEach((item, idx) => {
            item.tabIndex = activeEl ? (item === activeEl ? 0 : -1) : (idx === 0 ? 0 : -1);
        });
    };
    sync();
    container.addEventListener('focusin', (e) => {
        const items = getItems();
        if (items.includes(e.target)) sync(e.target);
    });
    container.addEventListener('keydown', (e) => {
        const items = getItems();
        const curIdx = items.indexOf(document.activeElement);
        if (curIdx === -1) return;
        const nextKey = orientation === 'vertical' ? 'ArrowDown' : 'ArrowRight';
        const prevKey = orientation === 'vertical' ? 'ArrowUp' : 'ArrowLeft';
        let targetIdx = null;
        if (e.key === nextKey) targetIdx = (curIdx + 1) % items.length;
        else if (e.key === prevKey) targetIdx = (curIdx - 1 + items.length) % items.length;
        else if (e.key === 'Home') targetIdx = 0;
        else if (e.key === 'End') targetIdx = items.length - 1;
        if (targetIdx !== null) {
            e.preventDefault();
            sync(items[targetIdx]);
            items[targetIdx].focus();
        }
    });
}

export function createTemplateEditor(rootContainer, {
    getEngine = null,
    onApplyToScanner = null,
    onLog = null,
} = {}) {
    const history = new EditorHistory(createEmptyState());
    const viewport = new EditorViewport();

    let tool = 'select'; // 'select' | 'draw' | 'pan' | 'measure' | 'crop-marker'
    let activePreset = 'QTYPE_MCQ4';
    let selectedIds = new Set();
    let activeTab = 'block'; // 'block' | 'page' | 'labels' | 'json'
    let diagnostics = validateEditorState(history.state);

    // Sheet & marker assets
    let rawImageFile = null;
    let rawImageBitmap = null;
    let warpedImageBitmap = null;
    let warpedPixelSize = null;
    let warpedImageStale = false;
    let usingWarpedPreview = false;
    let markerFile = null;
    let markerThumbUrl = null;
    let referenceFile = null;
    let detectedMarkers = null;
    let markerDetecting = false;
    let markerCropping = false;
    let markerDetectError = null;

    const viewOptions = {
        sheetOpacity: 0.92,
        highContrast: false,
        showSamplingCore: false,
        showLabels: true,
        showLoupe: false,
        snapToBlocks: true,
        showMarkerBoundary: true,
    };

    const log = (level, msg) => onLog?.(level, `[Template Creator] ${msg}`);

    // ---------- Build Root DOM ----------
    rootContainer.replaceChildren();
    const wrap = el('div', { className: 'omr-editor' });
    const liveStatus = el('p', { role: 'status', className: 'ed-live-status' });

    const announce = (msg) => {
        liveStatus.textContent = '';
        requestAnimationFrame(() => { liveStatus.textContent = msg; });
    };

    // Hidden file pickers
    const imgFileInput = el('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp,image/bmp', hidden: true });
    const tplFileInput = el('input', { type: 'file', accept: 'application/json,.json', hidden: true });
    const markerFileInput = el('input', { type: 'file', accept: 'image/*', hidden: true });
    const refFileInput = el('input', { type: 'file', accept: 'image/*', hidden: true });

    // ---------- Top Toolbar ----------
    const toolbar = el('div', {
        className: 'ed-toolbar',
        role: 'toolbar',
        focusgroup: 'toolbar wrap',
        'aria-label': 'Template editor tools',
    });

    const btnLoadImg = el('button', { type: 'button', className: 'ed-btn', title: 'Load reference OMR sheet image' }, 'Load Image');
    const btnLoadMarker = el('button', { type: 'button', className: 'ed-btn', title: 'Select OMR corner marker image (e.g. omr_marker.jpg)' }, 'OMR Marker');
    const btnDetectMarkers = el('button', { type: 'button', className: 'ed-btn', title: 'Detect 4 corner OMR markers and boundary on sheet' }, 'Detect Boundary');
    const btnCropToBoundary = el('button', { type: 'button', className: 'ed-btn', title: 'Perspective-crop page to the adjusted OMR marker boundary' }, 'Crop to Boundary');
    const btnLoadTpl = el('button', { type: 'button', className: 'ed-btn', title: 'Import existing template.json' }, 'Import JSON');
    const btnUndo = el('button', { type: 'button', className: 'ed-btn', title: 'Undo (Ctrl+Z)', 'aria-label': 'Undo' }, '↶ Undo');
    const btnRedo = el('button', { type: 'button', className: 'ed-btn', title: 'Redo (Ctrl+Y)', 'aria-label': 'Redo' }, '↷ Redo');

    const toolButtons = {
        select: el('button', { type: 'button', className: 'ed-btn', 'aria-pressed': 'true', title: 'Select / Move / Stretch (V)' }, 'Select (V)'),
        draw: el('button', { type: 'button', className: 'ed-btn', 'aria-pressed': 'false', title: 'Draw question block by dragging 2 corners (B)' }, 'Draw Block (B)'),
        pan: el('button', { type: 'button', className: 'ed-btn', 'aria-pressed': 'false', title: 'Pan canvas (H or hold Space)' }, 'Pan (H)'),
        measure: el('button', { type: 'button', className: 'ed-btn', 'aria-pressed': 'false', title: 'Drag across one bubble to set bubbleDimensions (M)' }, 'Measure Bubble (M)'),
        'crop-marker': el('button', { type: 'button', className: 'ed-btn', 'aria-pressed': 'false', title: 'Drag around corner marker to extract omr_marker.jpg (K)' }, 'Crop Marker (K)'),
    };

    const btnZoomOut = el('button', { type: 'button', className: 'ed-btn sm', title: 'Zoom out (-)', 'aria-label': 'Zoom out' }, '−');
    const zoomReadout = el('button', { type: 'button', className: 'ed-btn sm', title: 'Fit page to viewport (0)' }, 'Fit');
    const btnZoomIn = el('button', { type: 'button', className: 'ed-btn sm', title: 'Zoom in (+)', 'aria-label': 'Zoom in' }, '+');

    const btnCoreToggle = el('button', { type: 'button', className: 'ed-btn sm', 'aria-pressed': 'false', title: 'Show OMR 12% outer and 25% core sampling zones' }, 'Cores');
    const btnLoupeToggle = el('button', { type: 'button', className: 'ed-btn sm', 'aria-pressed': 'false', title: 'Toggle 4× cursor magnifier loupe' }, 'Loupe');
    const btnContrastToggle = el('button', { type: 'button', className: 'ed-btn sm', 'aria-pressed': 'false', title: 'Toggle high-contrast grayscale sheet view' }, 'Contrast');

    const btnTestOpenCV = el('button', { type: 'button', className: 'ed-btn', title: 'Run live OpenCV layout & bubble read test' }, 'Test with OpenCV');
    const btnApplyScanner = el('button', { type: 'button', className: 'ed-btn success', title: 'Send this template & marker to the Grade Sheets view' }, 'Apply to Scanner');
    const btnDownloadJson = el('button', { type: 'button', className: 'ed-btn primary', title: 'Download validated template.json' }, 'Export JSON');

    toolbar.append(
        el('div', { role: 'group', 'aria-label': 'Files' }, btnLoadImg, btnLoadMarker, btnDetectMarkers, btnCropToBoundary, btnLoadTpl),
        el('span', { role: 'separator', 'aria-orientation': 'vertical' }),
        el('div', { role: 'group', 'aria-label': 'History' }, btnUndo, btnRedo),
        el('span', { role: 'separator', 'aria-orientation': 'vertical' }),
        el('div', { role: 'group', 'aria-label': 'Canvas tools' }, ...Object.values(toolButtons)),
        el('span', { role: 'separator', 'aria-orientation': 'vertical' }),
        el('div', { role: 'group', 'aria-label': 'View controls' }, btnZoomOut, zoomReadout, btnZoomIn, btnCoreToggle, btnLoupeToggle, btnContrastToggle),
        el('div', { className: 'ed-toolbar-spacer' }),
        el('div', { role: 'group', 'aria-label': 'Verify and export' }, btnTestOpenCV, btnApplyScanner, btnDownloadJson)
    );
    installRovingTabindexFallback(toolbar, 'button', 'horizontal');

    // ---------- Left Sidebar (Presets + Block Outline) ----------
    const leftSidebar = el('aside', { className: 'ed-sidebar-left', 'aria-label': 'Question types and blocks' });
    const leftScroll = el('div', { className: 'ed-scroll' });
    const markerCardHost = el('div');
    const presetsGrid = el('div', { className: 'ed-presets-grid' });
    const blockListEl = el('div', { className: 'ed-block-list' });
    const blockSearchInput = el('input', { type: 'search', className: 'ed-input', placeholder: 'Filter blocks…', style: { width: '100%', marginBottom: '8px' } });

    const btnMultiColWizard = el('button', { type: 'button', className: 'ed-btn sm', style: { width: '100%', marginBottom: '6px' } }, '+ Multi-Column MCQ Wizard…');
    const btnSignedNumWizard = el('button', { type: 'button', className: 'ed-btn sm', style: { width: '100%', marginBottom: '12px' } }, '+ Signed Numerical (+/- & Digits)…');

    leftScroll.append(
        markerCardHost,
        el('div', { className: 'ed-section-title' }, 'Question Types (Click to Draw)'),
        presetsGrid,
        btnMultiColWizard,
        btnSignedNumWizard,
        el('div', { className: 'ed-section-title' }, 'Blocks on Sheet'),
        blockSearchInput,
        blockListEl
    );
    leftSidebar.append(
        el('div', { className: 'ed-panel-head' }, el('span', { textContent: 'Questions & Blocks' })),
        leftScroll
    );

    // ---------- Center Stage (Canvas + Status Bar) ----------
    const stageWrap = el('div', { className: 'ed-stage-wrap' });
    const canvasHost = el('div', { className: 'ed-canvas-host' });
    const canvas = el('canvas', { className: 'ed-canvas', tabindex: '0', 'aria-label': 'OMR template visual canvas' });
    const emptyHint = el('div', { className: 'ed-canvas-empty-hint' },
        el('strong', { textContent: 'Load an OMR Sheet Image to Start' }),
        el('span', { textContent: 'Click "Load Image" above (and optionally "Import JSON"), then choose a Question Type and drag on the sheet.' })
    );
    canvasHost.append(canvas, emptyHint);

    const statusBar = el('div', { className: 'ed-statusbar' });
    const statusCoords = el('span', { textContent: 'Page: 1640×2332' });
    const statusHint = el('span', { textContent: 'Tip: Drag handles to stretch gaps · Alt+Arrows fine-tune 0.25px · Space+Drag to pan' });
    const statusValidBadge = el('span', { className: 'ed-status-badge ok', textContent: 'Ready' });
    statusBar.append(statusCoords, statusHint, statusValidBadge);

    stageWrap.append(canvasHost, statusBar);

    // ---------- Right Sidebar (4-Tab Inspector) ----------
    const rightSidebar = el('aside', { className: 'ed-sidebar-right', 'aria-label': 'Template inspector' });
    const tablist = el('div', {
        className: 'ed-tablist',
        role: 'tablist',
        focusgroup: 'tablist nomemory',
        'aria-label': 'Inspector sections',
    });

    const tabDefs = [
        { id: 'block', label: 'Block' },
        { id: 'page', label: 'Page & Pre' },
        { id: 'labels', label: 'Labels & Cols' },
        { id: 'json', label: 'JSON' },
    ];
    const tabButtons = {};
    const tabPanels = {};
    const rightBody = el('div', { className: 'ed-scroll', style: { padding: 0 } });

    for (const def of tabDefs) {
        const isFirst = def.id === activeTab;
        const tabBtn = el('button', {
            type: 'button',
            id: `ed-tab-${def.id}`,
            className: 'ed-tab',
            role: 'tab',
            'aria-selected': isFirst ? 'true' : 'false',
            focusgroupstart: isFirst ? '' : undefined,
            onClick: () => selectTab(def.id),
        }, def.label);
        tabButtons[def.id] = tabBtn;
        tablist.append(tabBtn);

        const panel = el('div', {
            role: 'tabpanel',
            'aria-labelledby': tabBtn.id,
            tabindex: isFirst ? '0' : undefined,
        });
        if (!isFirst) panel.setAttribute('hidden', 'until-found');
        panel.addEventListener('beforematch', () => selectTab(def.id));
        const inner = el('div', { className: 'ed-tabpanel-inner' });
        panel.append(inner);
        tabPanels[def.id] = { panel, inner };
        rightBody.append(panel);
    }
    installRovingTabindexFallback(tablist, '[role="tab"]', 'horizontal');
    rightSidebar.append(tablist, rightBody);

    function selectTab(tabId) {
        activeTab = tabId;
        for (const def of tabDefs) {
            const active = def.id === tabId;
            tabButtons[def.id].setAttribute('aria-selected', active ? 'true' : 'false');
            tabButtons[def.id].toggleAttribute('focusgroupstart', active);
            if (active) {
                tabPanels[def.id].panel.removeAttribute('hidden');
                tabPanels[def.id].panel.setAttribute('tabindex', '0');
            } else {
                tabPanels[def.id].panel.setAttribute('hidden', 'until-found');
                tabPanels[def.id].panel.removeAttribute('tabindex');
            }
        }
        renderActiveTab();
    }

    const bodyGrid = el('div', { className: 'ed-body' }, leftSidebar, stageWrap, rightSidebar);
    wrap.append(imgFileInput, tplFileInput, markerFileInput, refFileInput, toolbar, bodyGrid, liveStatus);
    rootContainer.append(wrap);

    // ---------- Canvas Renderer & Interactions ----------
    const renderer = new EditorCanvasRenderer(canvas);
    const interactions = new EditorInteractions(canvas, {
        getState: () => history.state,
        history,
        viewport,
        getTool: () => tool,
        setTool: (nextTool) => setTool(nextTool),
        getPreset: () => activePreset,
        getSelectedIds: () => selectedIds,
        setSelectedIds: (nextSet) => {
            selectedIds = nextSet;
            renderSidebarLeft();
            if (activeTab === 'block') renderBlockTab();
            requestCanvasRender();
        },
        getViewOptions: () => ({ ...viewOptions, usingWarpedPreview }),
        getDetectedMarkers: () => detectedMarkers,
        onMarkersAdjusted: (nextCorners) => {
            if (!detectedMarkers) return;
            detectedMarkers = {
                ...detectedMarkers,
                corners: nextCorners,
                found: true,
                validGeometry: true,
                manuallyAdjusted: true,
            };
            warpedImageStale = true;
            renderToolbarState();
            renderMarkerCard();
        },
        isVisible: () => wrap.offsetParent !== null,
        onRender: () => requestCanvasRender(),
        onStatus: (msg) => { announce(msg); log('INFO', msg); },
        onBubbleMeasured: ([w, h]) => handleBubbleMeasured([w, h]),
        onMarkerCropped: (rect) => handleMarkerCropped(rect),
    });

    function currentDisplayImage() {
        return usingWarpedPreview && warpedImageBitmap ? warpedImageBitmap : rawImageBitmap;
    }

    function requestCanvasRender() {
        const st = history.state;
        const [pw, ph] = st.pageDimensions;
        emptyHint.style.display = (rawImageBitmap || st.blocks.length > 0) ? 'none' : 'block';
        zoomReadout.textContent = `${Math.round(viewport.zoom * 100)}%`;

        const cur = interactions.cursorPage;
        const spaceTag = usingWarpedPreview ? 'Marker Boundary Crop' : 'Raw Sheet';
        statusCoords.textContent = `${spaceTag} · pageDimensions: ${pw}×${ph} · Blocks: ${st.blocks.length}`
            + (cur ? ` · Cursor: (${Math.round(cur.x)}, ${Math.round(cur.y)})` : '');

        renderer.requestRender({
            state: st,
            viewport,
            image: currentDisplayImage(),
            selectedIds,
            blockIssues: diagnostics.blockIssues,
            viewOptions: { ...viewOptions, usingWarpedPreview },
            overlay: interactions.overlay,
            cursorPage: interactions.cursorPage,
            guides: interactions.guides,
            detectedMarkers,
        });
    }

    // ResizeObserver keeps canvas crisp as window or pane resizes
    const ro = new ResizeObserver(() => {
        const rect = canvasHost.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
            const firstInit = viewport.width === 800 && viewport.height === 600;
            viewport.setSize(rect.width, rect.height);
            if (firstInit) {
                const [pw, ph] = history.state.pageDimensions;
                viewport.fitPage(pw, ph);
            }
            requestCanvasRender();
        }
    });
    ro.observe(canvasHost);

    // ---------- State Helpers ----------
    function setTool(nextTool) {
        tool = nextTool;
        for (const [k, btn] of Object.entries(toolButtons)) {
            btn.setAttribute('aria-pressed', k === tool ? 'true' : 'false');
        }
        canvas.style.cursor = tool === 'pan' ? 'grab' : (tool === 'select' ? 'default' : 'crosshair');
        announce(`Tool: ${tool}`);
    }

    function handleBubbleMeasured([w, h]) {
        const next = cloneState(history.state);
        if (selectedIds.size === 1) {
            const [onlyId] = selectedIds;
            const b = next.blocks.find((item) => item.id === onlyId);
            if (b) b.bubbleDimensions = [w, h];
            announce(`Set ${b?.name || 'block'} bubbleDimensions to ${w}×${h}px`);
        } else {
            next.bubbleDimensions = [w, h];
            announce(`Set global bubbleDimensions to ${w}×${h}px`);
        }
        history.push(next);
    }

    async function handleMarkerCropped({ x, y, w, h }) {
        const srcImg = rawImageBitmap;
        if (!srcImg) {
            announce('Load a reference sheet image first to crop a corner marker.');
            return;
        }
        const [pageW, pageH] = history.state.pageDimensions;
        const scaleX = srcImg.width / pageW;
        const scaleY = srcImg.height / pageH;
        const sx = Math.max(0, Math.round(x * scaleX));
        const sy = Math.max(0, Math.round(y * scaleY));
        const sw = Math.max(8, Math.min(srcImg.width - sx, Math.round(w * scaleX)));
        const sh = Math.max(8, Math.min(srcImg.height - sy, Math.round(h * scaleY)));

        const tmp = document.createElement('canvas');
        tmp.width = sw;
        tmp.height = sh;
        const tctx = tmp.getContext('2d');
        tctx.drawImage(srcImg, sx, sy, sw, sh, 0, 0, sw, sh);

        const blob = await new Promise((resolve) => tmp.toBlob(resolve, 'image/jpeg', 0.94));
        if (!blob) return;

        markerFile = new File([blob], 'omr_marker.jpg', { type: 'image/jpeg' });
        if (markerThumbUrl) URL.revokeObjectURL(markerThumbUrl);
        markerThumbUrl = URL.createObjectURL(blob);

        const ratio = Math.max(2, Math.round(srcImg.width / sw));
        const next = cloneState(history.state);
        const existing = next.preProcessors.find((pp) => pp.name === 'CropOnMarkers');
        if (existing) {
            existing.options.relativePath = existing.options.relativePath || 'omr_marker.jpg';
            existing.options.sheetToMarkerWidthRatio = ratio;
        } else {
            next.preProcessors.push({
                id: nextEditorId('pp'),
                name: 'CropOnMarkers',
                options: {
                    ...PREPROCESSOR_SPECS.CropOnMarkers.defaultOptions(),
                    sheetToMarkerWidthRatio: ratio,
                },
            });
        }
        history.push(next);
        selectTab('page');
        announce(`Cropped omr_marker.jpg (${sw}×${sh}px), sheetToMarkerWidthRatio=${ratio}`);
        await runMarkerDetection();
    }

    function ensureCropOnMarkersPreprocessor(fileName = 'omr_marker.jpg', detectedRatio = null) {
        const st = history.state;
        const existing = st.preProcessors.find((pp) => pp.name === 'CropOnMarkers');
        if (existing) {
            const needsName = !existing.options.relativePath;
            const needsRatio = detectedRatio && !existing.options.sheetToMarkerWidthRatio;
            if (!needsName && !needsRatio) return;
            const next = cloneState(st);
            const target = next.preProcessors.find((pp) => pp.name === 'CropOnMarkers');
            if (needsName) target.options.relativePath = fileName;
            if (needsRatio) target.options.sheetToMarkerWidthRatio = detectedRatio;
            history.push(next);
        } else {
            const next = cloneState(st);
            next.preProcessors.push({
                id: nextEditorId('pp'),
                name: 'CropOnMarkers',
                options: {
                    ...PREPROCESSOR_SPECS.CropOnMarkers.defaultOptions(),
                    relativePath: fileName,
                    ...(detectedRatio ? { sheetToMarkerWidthRatio: detectedRatio } : {}),
                },
            });
            history.push(next);
        }
    }

    async function loadMarkerFile(file, { autoDetect = true } = {}) {
        if (!file) return;
        markerFile = file;
        if (markerThumbUrl) URL.revokeObjectURL(markerThumbUrl);
        markerThumbUrl = URL.createObjectURL(file);
        detectedMarkers = null;
        markerDetectError = null;
        ensureCropOnMarkersPreprocessor(file.name || 'omr_marker.jpg');
        renderToolbarState();
        renderMarkerCard();
        if (activeTab === 'page') renderPageTab();
        announce(`Loaded OMR marker image ${file.name}`);
        if (autoDetect && rawImageFile) {
            await runMarkerDetection();
        }
    }

    async function runMarkerDetection() {
        if (!rawImageFile) {
            announce('Load a reference sheet image first.');
            return null;
        }
        if (!markerFile) {
            announce('Select an OMR marker image (or crop one with K) first.');
            return null;
        }
        if (!getEngine) {
            announce('OpenCV engine is unavailable.');
            return null;
        }
        markerDetecting = true;
        markerDetectError = null;
        renderToolbarState();
        renderMarkerCard();
        try {
            const engine = await getEngine();
            const pp = history.state.preProcessors.find((p) => p.name === 'CropOnMarkers');
            const options = pp?.options ? { ...pp.options } : {};
            const res = await engine.detectMarkers(rawImageFile, markerFile, {
                options,
                includeWarped: true,
                pageDimensions: history.state.pageDimensions,
            });
            detectedMarkers = res;
            if (res.warpedImage) {
                if (warpedImageBitmap && typeof warpedImageBitmap.close === 'function') warpedImageBitmap.close();
                warpedImageBitmap = await decodeImageFile(res.warpedImage);
                warpedPixelSize = [warpedImageBitmap.width, warpedImageBitmap.height];
                warpedImageStale = false;
            }
            if (res.found) {
                if (res.detectedRatio) {
                    const st = history.state;
                    const idx = st.preProcessors.findIndex((p) => p.name === 'CropOnMarkers');
                    if (idx !== -1 && st.preProcessors[idx].options?.sheetToMarkerWidthRatio !== res.detectedRatio) {
                        const next = cloneState(st);
                        next.preProcessors[idx].options.sheetToMarkerWidthRatio = res.detectedRatio;
                        history.reset(next, { persist: true });
                    }
                }
                viewOptions.showMarkerBoundary = true;
                usingWarpedPreview = false;
                announce(`Detected 4 OMR markers (ratio ≈ 1:${res.detectedRatio || '?'}). Drag corners/edges to adjust, then click "Crop to Boundary".`);
            } else {
                markerDetectError = res.reason || 'Markers not cleanly detected.';
                announce(markerDetectError);
            }
            return res;
        } catch (err) {
            markerDetectError = err.message;
            log('ERROR', `Marker detection failed: ${err.message}`);
            announce(`Marker detection failed: ${err.message}`);
            return null;
        } finally {
            markerDetecting = false;
            renderToolbarState();
            renderMarkerCard();
            if (activeTab === 'page') renderPageTab();
            requestCanvasRender();
        }
    }

    /**
     * Crop/warp the page using the exact (possibly user-adjusted) 4 OMR marker corners.
     * Enforces OMRChecker semantics: pageDimensions always maps to the OMR marker boundary.
     */
    async function cropPageToMarkerBoundary() {
        if (!rawImageFile || !detectedMarkers?.corners || detectedMarkers.corners.length !== 4) {
            announce('Detect the OMR marker boundary first.');
            return;
        }
        if (!getEngine) {
            announce('OpenCV engine is unavailable.');
            return;
        }
        markerCropping = true;
        renderToolbarState();
        renderMarkerCard();
        try {
            const engine = await getEngine();
            const res = await engine.warpToQuad(rawImageFile, detectedMarkers.corners);
            if (!res?.warpedImage) throw new Error('Could not crop page to marker boundary.');

            if (warpedImageBitmap && typeof warpedImageBitmap.close === 'function') warpedImageBitmap.close();
            warpedImageBitmap = await decodeImageFile(res.warpedImage);
            warpedPixelSize = [res.width || warpedImageBitmap.width, res.height || warpedImageBitmap.height];
            warpedImageStale = false;
            usingWarpedPreview = true;

            // If starting from a blank template (no imported template.json and no blocks yet),
            // compute pageDimensions from the OMR marker boundary crop, NOT the raw image!
            // If template.json already declared pageDimensions, keep it mapped to this marker boundary.
            const st = history.state;
            if (!st.hasExplicitTemplate && st.blocks.length === 0) {
                const matched = computePageDimensionsFromImage(warpedPixelSize[0], warpedPixelSize[1], 2400);
                const next = cloneState(st);
                next.pageDimensions = matched;
                history.push(next);
            }

            const [pw, ph] = history.state.pageDimensions;
            viewport.fitPage(pw, ph);
            announce(`Cropped to OMR marker boundary (${warpedPixelSize[0]}×${warpedPixelSize[1]} → pageDimensions ${pw}×${ph}).`);
        } catch (err) {
            log('ERROR', `Crop to marker boundary failed: ${err.message}`);
            announce(`Crop failed: ${err.message}`);
        } finally {
            markerCropping = false;
            renderToolbarState();
            renderMarkerCard();
            if (activeTab === 'page') renderPageTab();
            requestCanvasRender();
        }
    }

    // ---------- File Loading ----------
    async function loadImageFile(file) {
        if (!file) return;
        try {
            const bmp = await decodeImageFile(file);
            if (rawImageBitmap && typeof rawImageBitmap.close === 'function') rawImageBitmap.close();
            if (warpedImageBitmap && typeof warpedImageBitmap.close === 'function') warpedImageBitmap.close();
            rawImageFile = file;
            rawImageBitmap = bmp;
            warpedImageBitmap = null;
            warpedPixelSize = null;
            warpedImageStale = false;
            usingWarpedPreview = false;

            // Match uploaded image dimensions automatically when starting from a blank template
            const st = history.state;
            if (!st.hasExplicitTemplate && st.blocks.length === 0) {
                const matched = computePageDimensionsFromImage(bmp.width, bmp.height, 2400);
                const next = cloneState(st);
                next.pageDimensions = matched;
                history.reset(next, { persist: true });
            }

            viewport.fitPage(history.state.pageDimensions[0], history.state.pageDimensions[1]);
            detectedMarkers = null;
            markerDetectError = null;
            announce(`Loaded sheet image ${file.name} (${bmp.width}×${bmp.height})`);
            renderToolbarState();
            renderMarkerCard();
            renderActiveTab();
            requestCanvasRender();
            if (markerFile) {
                await runMarkerDetection();
            }
        } catch (err) {
            log('ERROR', `Could not load image: ${err.message}`);
            announce(`Failed to load image: ${err.message}`);
        }
    }

    async function loadTemplateObject(rawObj, label = 'template.json') {
        try {
            const next = importTemplateJson(rawObj);
            // Preserve working CropOnMarkers range/threshold defaults (and any
            // already-measured detectedRatio on the loaded sheet) so importing an
            // older template with [20, 100] / 0.2 doesn't degrade marker matching.
            const cm = next.preProcessors.find((p) => p.name === 'CropOnMarkers');
            if (cm) {
                const r = Array.isArray(cm.options.marker_rescale_range)
                    ? cm.options.marker_rescale_range
                    : [20, 140];
                cm.options.marker_rescale_range = [Math.min(20, Number(r[0] ?? 20)), Math.max(140, Number(r[1] ?? 140))];
                if (cm.options.min_matching_threshold === undefined || Number(cm.options.min_matching_threshold) < 0.3) {
                    cm.options.min_matching_threshold = 0.3;
                }
                if (detectedMarkers?.found && detectedMarkers.detectedRatio) {
                    cm.options.sheetToMarkerWidthRatio = detectedMarkers.detectedRatio;
                }
            } else if (markerFile) {
                next.preProcessors.push({
                    id: nextEditorId('pp'),
                    name: 'CropOnMarkers',
                    options: {
                        ...PREPROCESSOR_SPECS.CropOnMarkers.defaultOptions(),
                        relativePath: markerFile.name || 'omr_marker.jpg',
                        ...(detectedMarkers?.detectedRatio ? { sheetToMarkerWidthRatio: detectedMarkers.detectedRatio } : {}),
                    },
                });
            }
            history.push(next);
            selectedIds = new Set();
            viewport.fitPage(next.pageDimensions[0], next.pageDimensions[1]);
            announce(`Imported ${label} (${next.blocks.length} blocks)`);
            renderAll();
        } catch (err) {
            log('ERROR', `Invalid template.json: ${err.message}`);
            announce(`Invalid template.json: ${err.message}`);
        }
    }

    // ---------- OpenCV Preprocessor Warp & Live Test ----------
    async function runPreprocessorWarpOnSheet() {
        if (!rawImageFile) {
            announce('Load a reference sheet image first.');
            return;
        }
        if (!getEngine) {
            announce('OpenCV engine is unavailable.');
            return;
        }
        const st = history.state;
        if (!st.preProcessors.length) {
            announce('Add at least one preprocessor (e.g., CropPage or CropOnMarkers) first.');
            return;
        }
        try {
            announce('Running preprocessors via OpenCV worker…');
            const engine = await getEngine();
            const probeTemplate = exportTemplateJson(st);
            // validate_template_json requires >=1 block; use a tiny corner sentinel if sheet has no blocks yet
            if (Object.keys(probeTemplate.fieldBlocks).length === 0) {
                probeTemplate.fieldBlocks = {
                    __probe__: {
                        origin: [0, 0],
                        bubblesGap: 10,
                        labelsGap: 10,
                        bubbleDimensions: [4, 4],
                        bubbleValues: ['A'],
                        direction: 'horizontal',
                        fieldLabels: ['p1'],
                    },
                };
            }
            const results = await engine.process([rawImageFile], probeTemplate, markerFile, {
                setLayout: true,
            });
            const layoutBlob = results?.[0]?.layoutImage;
            if (!layoutBlob) {
                throw new Error('Preprocessors returned no warped sheet (check marker or page contour settings).');
            }
            const blob = typeof layoutBlob === 'string'
                ? await (await fetch(layoutBlob)).blob()
                : layoutBlob;
            if (warpedImageBitmap && typeof warpedImageBitmap.close === 'function') warpedImageBitmap.close();
            warpedImageBitmap = await decodeImageFile(blob);
            usingWarpedPreview = true;
            renderActiveTab();
            requestCanvasRender();
            announce('Preprocessed warped canvas ready.');
        } catch (err) {
            log('ERROR', `Warp failed: ${err.message}`);
            announce(`Warp failed: ${err.message}`);
        }
    }

    // ---------- Renderers ----------
    function renderToolbarState() {
        btnUndo.setAttribute('aria-disabled', history.canUndo ? 'false' : 'true');
        btnRedo.setAttribute('aria-disabled', history.canRedo ? 'false' : 'true');
        btnCoreToggle.setAttribute('aria-pressed', viewOptions.showSamplingCore ? 'true' : 'false');
        btnLoupeToggle.setAttribute('aria-pressed', viewOptions.showLoupe ? 'true' : 'false');
        btnContrastToggle.setAttribute('aria-pressed', viewOptions.highContrast ? 'true' : 'false');

        // Update OMR Marker toolbar button with live thumbnail badge
        btnLoadMarker.replaceChildren();
        if (markerThumbUrl) {
            btnLoadMarker.append(
                el('img', { src: markerThumbUrl, alt: '', className: 'ed-btn-marker-thumb' }),
                document.createTextNode(markerFile?.name ? markerFile.name.slice(0, 14) : 'Marker')
            );
        } else {
            btnLoadMarker.textContent = '⊞ OMR Marker';
        }
        btnDetectMarkers.disabled = markerDetecting || !rawImageFile || !markerFile;
        btnDetectMarkers.textContent = markerDetecting ? 'Detecting…' : 'Detect Boundary';

        const hasQuad = Boolean(detectedMarkers?.corners?.length === 4);
        btnCropToBoundary.disabled = markerCropping || !rawImageFile || !hasQuad;
        btnCropToBoundary.classList.toggle('primary', hasQuad && (!usingWarpedPreview || warpedImageStale));
        btnCropToBoundary.textContent = markerCropping
            ? 'Cropping…'
            : (usingWarpedPreview && !warpedImageStale ? 'Show Raw + Boundary' : 'Crop to Boundary');

        if (diagnostics.valid) {
            statusValidBadge.className = 'ed-status-badge ok';
            statusValidBadge.textContent = diagnostics.warnings.length
                ? `Valid · ${diagnostics.warnings.length} warn`
                : 'Valid template';
        } else {
            statusValidBadge.className = 'ed-status-badge err';
            statusValidBadge.textContent = `${diagnostics.errors.length} error(s)`;
        }
    }

    function renderPresets() {
        presetsGrid.replaceChildren();
        for (const preset of Object.values(QUESTION_PRESETS)) {
            const pressed = tool === 'draw' && activePreset === preset.key;
            const btn = el('button', {
                type: 'button',
                className: 'ed-preset-btn',
                'aria-pressed': pressed ? 'true' : 'false',
                title: `Draw ${preset.label} on canvas (or double-click to insert immediately)`,
                onClick: () => {
                    activePreset = preset.key;
                    setTool('draw');
                    renderPresets();
                },
                onDblclick: () => {
                    const res = addBlockFromPreset(history.state, preset.key, {}, { autoCombine: true });
                    history.push(res.state);
                    selectedIds = new Set([res.block.id]);
                    setTool('select');
                    announce(`Inserted ${res.block.name}`);
                },
            },
            el('strong', {}, el('span', { className: 'ed-preset-dot', style: { background: preset.color } }), preset.shortLabel),
            el('span', { textContent: `${preset.bubbleValues.length} opts · ${preset.direction === 'horizontal' ? 'horiz' : 'vert'}` }));
            presetsGrid.append(btn);
        }
    }

    function renderMarkerCard() {
        markerCardHost.replaceChildren();
        const card = el('div', { className: 'ed-marker-card' });

        const thumbBox = el('div', { className: 'ed-marker-placeholder' });
        if (markerThumbUrl) {
            thumbBox.append(el('img', { src: markerThumbUrl, alt: 'Selected OMR marker symbol' }));
        } else {
            thumbBox.innerHTML = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="12" cy="12" r="4" fill="currentColor"/></svg>';
        }

        const info = el('div', { style: { flex: '1 1 auto', minWidth: 0 } },
            el('strong', { style: { display: 'block', fontSize: '12px' }, textContent: markerFile ? markerFile.name : 'OMR Marker Symbol' }),
            el('small', { style: { display: 'block', fontSize: '11px', color: 'var(--ed-muted)' }, textContent: markerFile ? 'Used to detect 4-corner boundary' : 'Select marker image to detect boundary' })
        );

        const actions = el('div', { className: 'ed-row' },
            el('button', { type: 'button', className: 'ed-btn sm primary', onClick: () => markerFileInput.click() }, markerFile ? 'Change' : 'Select Marker'),
            el('button', { type: 'button', className: 'ed-btn sm', onClick: () => setTool('crop-marker'), title: 'Drag around a corner marker on the sheet (K)' }, 'Crop (K)'),
            markerFile && rawImageFile && el('button', {
                type: 'button',
                className: 'ed-btn sm',
                disabled: markerDetecting,
                onClick: runMarkerDetection,
            }, markerDetecting ? '…' : 'Detect')
        );

        let statusEl = null;
        if (markerDetecting) {
            statusEl = el('p', { className: 'ed-marker-status', textContent: 'Detecting 4 corner OMR markers…' });
        } else if (detectedMarkers) {
            const matchedCount = (detectedMarkers.corners || []).filter((c) => c.matched).length;
            const scores = (detectedMarkers.corners || []).map((c) => `${c.quadrant}:${c.score.toFixed(2)}`).join(' ');
            if (detectedMarkers.found) {
                statusEl = el('p', {
                    className: 'ed-marker-status ok',
                    textContent: detectedMarkers.manuallyAdjusted
                        ? 'Boundary adjusted — click "Crop to Boundary" to apply'
                        : `4/4 boundary detected (${scores})`,
                });
            } else {
                statusEl = el('p', {
                    className: 'ed-marker-status warn',
                    textContent: `${matchedCount}/4 matched — ${detectedMarkers.reason || 'adjust threshold/ratio'} (${scores})`,
                });
            }
        } else if (markerDetectError) {
            statusEl = el('p', { className: 'ed-marker-status err', textContent: markerDetectError });
        }

        card.append(
            el('div', { className: 'ed-section-title' }, 'OMR Marker & Boundary'),
            el('div', { className: 'ed-marker-preview-row' }, thumbBox, info),
            actions,
            statusEl
        );

        if (detectedMarkers && detectedMarkers.corners?.length === 4) {
            card.append(el('div', { className: 'ed-row', style: { marginTop: '6px' } },
                el('button', {
                    type: 'button',
                    className: `ed-btn sm${!usingWarpedPreview || warpedImageStale ? ' primary' : ''}`,
                    disabled: markerCropping,
                    onClick: () => {
                        if (usingWarpedPreview && !warpedImageStale) {
                            usingWarpedPreview = false;
                            renderToolbarState();
                            renderMarkerCard();
                            requestCanvasRender();
                        } else {
                            cropPageToMarkerBoundary();
                        }
                    },
                }, markerCropping ? 'Cropping…' : (usingWarpedPreview && !warpedImageStale ? 'Adjust Boundary' : 'Crop Page to Boundary')),
                !usingWarpedPreview && el('button', {
                    type: 'button',
                    className: 'ed-btn sm',
                    'aria-pressed': viewOptions.showMarkerBoundary ? 'true' : 'false',
                    onClick: () => {
                        viewOptions.showMarkerBoundary = !viewOptions.showMarkerBoundary;
                        renderMarkerCard();
                        requestCanvasRender();
                    },
                }, 'Overlay')
            ));
        }

        markerCardHost.append(card);
    }

    function renderSidebarLeft() {
        renderMarkerCard();
        renderPresets();
        blockListEl.replaceChildren();
        const query = blockSearchInput.value.trim().toLowerCase();
        const blocks = history.state.blocks || [];

        if (blocks.length === 0) {
            blockListEl.append(el('p', { style: { fontSize: '12px', color: 'var(--ed-muted)', margin: '6px 0' } },
                'No blocks yet. Click a Question Type above and drag on the sheet, or double-click a preset.'));
            return;
        }

        for (const block of blocks) {
            const labelSummary = block.fieldLabels.join(', ');
            if (query && !block.name.toLowerCase().includes(query) && !labelSummary.toLowerCase().includes(query)) {
                continue;
            }
            const geom = computeBlockGeometry(block, history.state);
            const isSel = selectedIds.has(block.id);
            const issue = diagnostics.blockIssues.get(block.id);

            const item = el('div', {
                className: `ed-block-item${isSel ? ' selected' : ''}${issue?.severity === 'error' ? ' has-error' : ''}`,
                onClick: (e) => {
                    if (e.shiftKey) {
                        const nextSel = new Set(selectedIds);
                        if (nextSel.has(block.id)) nextSel.delete(block.id);
                        else nextSel.add(block.id);
                        selectedIds = nextSel;
                    } else {
                        selectedIds = new Set([block.id]);
                    }
                    renderSidebarLeft();
                    if (activeTab === 'block') renderBlockTab();
                    requestCanvasRender();
                },
            },
            el('span', { className: 'ed-preset-dot', style: { background: getBlockColor(block), flexShrink: 0 } }),
            el('div', { className: 'ed-block-meta' },
                el('strong', { textContent: block.name }),
                el('small', { textContent: `${labelSummary} · ${geom.rowCount}×${geom.bubbleCount}` })),
            el('button', {
                type: 'button',
                className: 'ed-icon-btn',
                title: block.hidden ? 'Show block' : 'Hide block',
                'aria-label': block.hidden ? `Show ${block.name}` : `Hide ${block.name}`,
                onClick: (e) => {
                    e.stopPropagation();
                    const next = cloneState(history.state);
                    const b = next.blocks.find((x) => x.id === block.id);
                    if (b) b.hidden = !b.hidden;
                    history.push(next);
                },
            }, block.hidden ? '🙈' : '👁'),
            el('button', {
                type: 'button',
                className: 'ed-icon-btn',
                title: block.locked ? 'Unlock block' : 'Lock block',
                'aria-label': block.locked ? `Unlock ${block.name}` : `Lock ${block.name}`,
                onClick: (e) => {
                    e.stopPropagation();
                    const next = cloneState(history.state);
                    const b = next.blocks.find((x) => x.id === block.id);
                    if (b) b.locked = !b.locked;
                    history.push(next);
                },
            }, block.locked ? '🔒' : '🔓'));

            blockListEl.append(item);
        }
    }

    function renderActiveTab() {
        if (activeTab === 'block') renderBlockTab();
        else if (activeTab === 'page') renderPageTab();
        else if (activeTab === 'labels') renderLabelsTab();
        else if (activeTab === 'json') renderJsonTab();
    }

    // ---------- Tab 1: Block & Questions Inspector ----------
    function renderBlockTab() {
        const host = tabPanels.block.inner;
        host.replaceChildren();

        const st = history.state;
        const selectedBlocks = st.blocks.filter((b) => selectedIds.has(b.id));

        if (selectedBlocks.length === 0) {
            host.append(
                el('p', { style: { color: 'var(--ed-muted)', marginTop: 0 } },
                    'Select a block on the canvas or in the left outline to edit its question type, options, labels, and grid gaps.'),
                el('div', { className: 'ed-section' },
                    el('div', { className: 'ed-section-title' }, 'Quick Actions'),
                    el('div', { className: 'ed-row' },
                        el('button', {
                            type: 'button',
                            className: 'ed-btn primary sm',
                            onClick: () => {
                                const res = addBlockFromPreset(st, 'QTYPE_MCQ4');
                                history.push(res.state);
                                selectedIds = new Set([res.block.id]);
                            },
                        }, '+ Add MCQ4 Block'),
                        el('button', {
                            type: 'button',
                            className: 'ed-btn sm',
                            onClick: () => {
                                const res = addBlockFromPreset(st, 'ROLL_ID', {}, { autoCombine: true });
                                history.push(res.state);
                                selectedIds = new Set([res.block.id]);
                            },
                        }, '+ Add Roll ID Grid')
                    )
                )
            );
            return;
        }

        // Multi-selection tools
        if (selectedBlocks.length > 1) {
            const ids = selectedBlocks.map((b) => b.id);
            const runAlign = (mode, label) => {
                history.push(alignAndDistributeBlocks(history.state, ids, mode));
                announce(label);
            };
            host.append(
                el('div', { className: 'ed-section' },
                    el('div', { className: 'ed-section-title' }, `${selectedBlocks.length} Blocks Selected`),
                    el('div', { className: 'ed-grid-2' },
                        el('button', { type: 'button', className: 'ed-btn sm', onClick: () => runAlign('align-left', 'Aligned left') }, 'Align Left'),
                        el('button', { type: 'button', className: 'ed-btn sm', onClick: () => runAlign('align-right', 'Aligned right') }, 'Align Right'),
                        el('button', { type: 'button', className: 'ed-btn sm', onClick: () => runAlign('align-top', 'Aligned top') }, 'Align Top'),
                        el('button', { type: 'button', className: 'ed-btn sm', onClick: () => runAlign('align-bottom', 'Aligned bottom') }, 'Align Bottom'),
                        el('button', { type: 'button', className: 'ed-btn sm', disabled: ids.length < 3, onClick: () => runAlign('distribute-h', 'Distributed horizontally') }, 'Distribute H'),
                        el('button', { type: 'button', className: 'ed-btn sm', disabled: ids.length < 3, onClick: () => runAlign('distribute-v', 'Distributed vertically') }, 'Distribute V'),
                        el('button', { type: 'button', className: 'ed-btn sm', onClick: () => runAlign('match-gaps', 'Matched gaps') }, 'Match Gaps'),
                        el('button', { type: 'button', className: 'ed-btn sm', onClick: () => runAlign('match-bubble-size', 'Matched bubble sizes') }, 'Match Bubble Size')
                    )
                ),
                el('div', { className: 'ed-row' },
                    el('button', {
                        type: 'button',
                        className: 'ed-btn sm',
                        onClick: () => {
                            const res = duplicateBlocks(history.state, ids);
                            history.push(res.state);
                            selectedIds = new Set(res.blockIds);
                        },
                    }, 'Duplicate All'),
                    el('button', {
                        type: 'button',
                        className: 'ed-btn danger sm',
                        onClick: () => {
                            history.push(deleteBlocks(history.state, ids));
                            selectedIds = new Set();
                        },
                    }, 'Delete All')
                )
            );
            return;
        }

        // Single block inspector
        const block = selectedBlocks[0];
        const geom = computeBlockGeometry(block, st);

        const mutateBlock = (fn) => {
            const next = cloneState(history.state);
            const target = next.blocks.find((b) => b.id === block.id);
            if (!target) return;
            fn(target, next);
            history.push(next);
        };

        // 1. Identity & Question Type
        const nameInput = el('input', { type: 'text', className: 'ed-input', value: block.name });
        nameInput.addEventListener('change', () => {
            const res = renameBlock(history.state, block.id, nameInput.value);
            if (res.error) {
                announce(res.error);
                nameInput.value = block.name;
            } else {
                history.push(res.state);
            }
        });

        const typeSelect = el('select', { className: 'ed-select' },
            ...Object.keys(FIELD_TYPES).map((ft) => el('option', { value: ft, selected: block.fieldType === ft }, ft)),
            el('option', { value: '__CUSTOM__', selected: block.fieldType === '__CUSTOM__' }, 'Custom (bubbleValues + direction)')
        );
        typeSelect.addEventListener('change', () => {
            mutateBlock((b) => {
                b.fieldType = typeSelect.value;
                if (FIELD_TYPES[typeSelect.value]) {
                    b.bubbleValues = FIELD_TYPES[typeSelect.value].bubbleValues.slice();
                    b.direction = FIELD_TYPES[typeSelect.value].direction;
                }
            });
        });

        const dirSelect = el('select', { className: 'ed-select' },
            el('option', { value: 'horizontal', selected: block.direction === 'horizontal' }, 'Horizontal (bubbles →, questions ↓)'),
            el('option', { value: 'vertical', selected: block.direction === 'vertical' }, 'Vertical (bubbles ↓, columns →)')
        );
        dirSelect.addEventListener('change', () => {
            mutateBlock((b) => { b.direction = dirSelect.value; });
        });

        // 2. Bubble Values Editor
        const valChips = el('div', { className: 'ed-chips' });
        block.bubbleValues.forEach((val, idx) => {
            valChips.append(el('span', { className: 'ed-chip' },
                val,
                block.bubbleValues.length > 1 && el('button', {
                    type: 'button',
                    title: `Remove option ${val}`,
                    'aria-label': `Remove option ${val}`,
                    onClick: () => mutateBlock((b) => {
                        b.bubbleValues.splice(idx, 1);
                        b.fieldType = '__CUSTOM__';
                    }),
                }, '×')
            ));
        });

        const addValInput = el('input', { type: 'text', className: 'ed-input', placeholder: 'Add option (or A,B,C,D)', style: { flex: '1 1 110px' } });
        const addValBtn = el('button', {
            type: 'button',
            className: 'ed-btn sm',
            onClick: () => {
                const raw = addValInput.value.trim();
                if (!raw) return;
                const parts = raw.includes(',') ? raw.split(',').map((s) => s.trim()).filter(Boolean) : [raw];
                mutateBlock((b) => {
                    if (raw.includes(',')) b.bubbleValues = parts;
                    else b.bubbleValues.push(...parts);
                    b.fieldType = '__CUSTOM__';
                });
            },
        }, 'Add / Set');

        // 3. Field Labels Editor (Question Count Stepper + Range Builder + Raw Tokens)
        const countMinus = el('button', {
            type: 'button',
            className: 'ed-btn sm',
            disabled: geom.rowCount <= 1,
            onClick: () => history.push(resizeBlockRowCount(history.state, block.id, geom.rowCount - 1)),
        }, '−1 Q');
        const countPlus = el('button', {
            type: 'button',
            className: 'ed-btn sm',
            onClick: () => history.push(resizeBlockRowCount(history.state, block.id, geom.rowCount + 1)),
        }, '+1 Q');

        const prefixInput = el('input', { type: 'text', className: 'ed-input', value: 'q', placeholder: 'Prefix' });
        const startInput = el('input', { type: 'number', className: 'ed-input', value: '1', min: '0' });
        const countInput = el('input', { type: 'number', className: 'ed-input', value: String(geom.rowCount), min: '1', max: '500' });

        // Pre-populate range inputs from existing first label if numbered
        const firstLblMatch = geom.parsedLabels[0]?.match(/^(.*?)(\d+)$/);
        if (firstLblMatch) {
            prefixInput.value = firstLblMatch[1];
            startInput.value = firstLblMatch[2];
        }

        const applyRangeBtn = el('button', {
            type: 'button',
            className: 'ed-btn sm',
            onClick: () => {
                const built = buildFieldLabels(prefixInput.value, startInput.value, countInput.value);
                mutateBlock((b) => { b.fieldLabels = built; });
            },
        }, 'Apply Range');

        const rawLabelsInput = el('input', {
            type: 'text',
            className: 'ed-input',
            value: block.fieldLabels.join(', '),
            title: 'Comma-separated labels or ranges (e.g. q1..10, q12, bonus1..3)',
        });
        rawLabelsInput.addEventListener('change', () => {
            const tokens = rawLabelsInput.value.split(',').map((s) => s.trim()).filter(Boolean);
            if (tokens.length > 0) {
                mutateBlock((b) => { b.fieldLabels = tokens; });
            }
        });

        // 4. Geometry & Overrides
        const origX = el('input', { type: 'number', className: 'ed-input', value: String(block.origin[0]), min: '0', step: '1' });
        const origY = el('input', { type: 'number', className: 'ed-input', value: String(block.origin[1]), min: '0', step: '1' });
        const bGap = el('input', { type: 'number', className: 'ed-input', value: String(block.bubblesGap), min: '1', step: '0.25' });
        const lGap = el('input', { type: 'number', className: 'ed-input', value: String(block.labelsGap), min: '1', step: '0.25' });

        origX.addEventListener('change', () => mutateBlock((b) => { b.origin[0] = clampInt(origX.value, 0); }));
        origY.addEventListener('change', () => mutateBlock((b) => { b.origin[1] = clampInt(origY.value, 0); }));
        bGap.addEventListener('change', () => mutateBlock((b) => { b.bubblesGap = roundGap(bGap.value); }));
        lGap.addEventListener('change', () => mutateBlock((b) => { b.labelsGap = roundGap(lGap.value); }));

        const hasCustomBubbleDims = Array.isArray(block.bubbleDimensions);
        const overrideDimsCheck = el('input', { type: 'checkbox', checked: hasCustomBubbleDims });
        overrideDimsCheck.addEventListener('change', () => {
            mutateBlock((b) => {
                b.bubbleDimensions = overrideDimsCheck.checked ? [...st.bubbleDimensions] : null;
            });
        });

        const bwInput = el('input', { type: 'number', className: 'ed-input', value: String(geom.boxW), min: '4', disabled: !hasCustomBubbleDims });
        const bhInput = el('input', { type: 'number', className: 'ed-input', value: String(geom.boxH), min: '4', disabled: !hasCustomBubbleDims });
        bwInput.addEventListener('change', () => mutateBlock((b) => { b.bubbleDimensions = [clampInt(bwInput.value, 4), geom.boxH]; }));
        bhInput.addEventListener('change', () => mutateBlock((b) => { b.bubbleDimensions = [geom.boxW, clampInt(bhInput.value, 4)]; }));

        const emptyValInput = el('input', {
            type: 'text',
            className: 'ed-input',
            value: block.emptyValue ?? '',
            placeholder: `Inherit global ("${st.emptyValue}")`,
        });
        emptyValInput.addEventListener('change', () => {
            mutateBlock((b) => { b.emptyValue = emptyValInput.value === '' ? null : emptyValInput.value; });
        });

        // 5. Block Operations
        const btnDup = el('button', {
            type: 'button',
            className: 'ed-btn sm',
            onClick: () => {
                const res = duplicateBlocks(history.state, [block.id]);
                history.push(res.state);
                selectedIds = new Set(res.blockIds);
            },
        }, 'Duplicate');

        const btnSplit = el('button', {
            type: 'button',
            className: 'ed-btn sm',
            disabled: geom.rowCount < 2,
            onClick: () => openSplitDialog(block, geom),
        }, 'Split Block…');

        const btnCombineCustom = el('button', {
            type: 'button',
            className: 'ed-btn sm',
            title: 'Combine all labels in this block into one concatenated output column via customLabels',
            onClick: () => {
                const next = cloneState(history.state);
                let key = block.name;
                let n = 2;
                while (Object.prototype.hasOwnProperty.call(next.customLabels, key)) key = `${block.name}_${n++}`;
                next.customLabels[key] = block.fieldLabels.slice();
                history.push(next);
                selectTab('labels');
                announce(`Created customLabel "${key}"`);
            },
        }, 'Combine in customLabels');

        const btnDelete = el('button', {
            type: 'button',
            className: 'ed-btn danger sm',
            onClick: () => {
                history.push(deleteBlocks(history.state, [block.id], { cleanReferences: true }));
                selectedIds = new Set();
                announce(`Deleted block ${block.name}`);
            },
        }, 'Delete');

        host.append(
            el('div', { className: 'ed-section' },
                el('div', { className: 'ed-section-title' }, 'Block Identity & Type'),
                el('div', { className: 'ed-field' }, el('label', { textContent: 'Block Name' }), nameInput),
                el('div', { className: 'ed-field' }, el('label', { textContent: 'Question Type (fieldType)' }), typeSelect),
                el('div', { className: 'ed-field' }, el('label', { textContent: 'Direction' }), dirSelect)
            ),
            el('div', { className: 'ed-section' },
                el('div', { className: 'ed-section-title' }, `Bubble Options (${block.bubbleValues.length})`),
                valChips,
                el('div', { className: 'ed-row', style: { marginTop: '8px' } }, addValInput, addValBtn)
            ),
            el('div', { className: 'ed-section' },
                el('div', { className: 'ed-section-title' },
                    el('span', { textContent: `Questions / Labels (${geom.rowCount})` }),
                    el('span', { className: 'ed-row' }, countMinus, countPlus)
                ),
                el('div', { className: 'ed-grid-3', style: { marginBottom: '6px' } },
                    el('div', { className: 'ed-field' }, el('label', { textContent: 'Prefix' }), prefixInput),
                    el('div', { className: 'ed-field' }, el('label', { textContent: 'Start #' }), startInput),
                    el('div', { className: 'ed-field' }, el('label', { textContent: 'Count' }), countInput)
                ),
                el('div', { className: 'ed-row', style: { marginBottom: '8px' } }, applyRangeBtn),
                el('div', { className: 'ed-field' },
                    el('label', { textContent: 'Raw fieldLabels tokens (comma-separated)' }),
                    rawLabelsInput
                ),
                geom.labelError && el('div', { className: 'ed-diag-item error', textContent: geom.labelError }),
                el('small', { style: { color: 'var(--ed-muted)', display: 'block' } },
                    `Expanded: ${geom.parsedLabels.slice(0, 8).join(', ')}${geom.parsedLabels.length > 8 ? ` … ${geom.parsedLabels[geom.parsedLabels.length - 1]}` : ''}`)
            ),
            el('div', { className: 'ed-section' },
                el('div', { className: 'ed-section-title' }, 'Geometry & Overrides'),
                el('div', { className: 'ed-grid-2' },
                    el('div', { className: 'ed-field' }, el('label', { textContent: 'Origin X (px)' }), origX),
                    el('div', { className: 'ed-field' }, el('label', { textContent: 'Origin Y (px)' }), origY),
                    el('div', { className: 'ed-field' }, el('label', { textContent: 'bubblesGap (px)' }), bGap),
                    el('div', { className: 'ed-field' }, el('label', { textContent: 'labelsGap (px)' }), lGap)
                ),
                el('label', { className: 'ed-row', style: { fontSize: '12px', marginBottom: '6px' } }, overrideDimsCheck, 'Override bubbleDimensions for this block'),
                el('div', { className: 'ed-grid-2' },
                    el('div', { className: 'ed-field' }, el('label', { textContent: 'Bubble W' }), bwInput),
                    el('div', { className: 'ed-field' }, el('label', { textContent: 'Bubble H' }), bhInput)
                ),
                el('div', { className: 'ed-field' }, el('label', { textContent: 'Per-block emptyValue override' }), emptyValInput)
            ),
            el('div', { className: 'ed-row' }, btnDup, btnSplit, btnCombineCustom, btnDelete)
        );
    }

    // ---------- Tab 2: Page Dimensions & Preprocessors ----------
    function renderPageTab() {
        const host = tabPanels.page.inner;
        host.replaceChildren();
        const st = history.state;

        const pageWInput = el('input', { type: 'number', className: 'ed-input', value: String(st.pageDimensions[0]), min: '64' });
        const pageHInput = el('input', { type: 'number', className: 'ed-input', value: String(st.pageDimensions[1]), min: '64' });
        const scaleBlocksCheck = el('input', { type: 'checkbox', checked: true });

        const applyPageDims = () => {
            history.push(rescalePageDimensions(
                history.state,
                [pageWInput.value, pageHInput.value],
                { scaleBlocks: scaleBlocksCheck.checked }
            ));
            viewport.fitPage(history.state.pageDimensions[0], history.state.pageDimensions[1]);
            announce(`Updated pageDimensions to ${history.state.pageDimensions.join('×')}`);
        };

        const presetRow = el('div', { className: 'ed-row', style: { marginBottom: '8px' } });
        for (const p of PAGE_PRESETS) {
            presetRow.append(el('button', {
                type: 'button',
                className: 'ed-btn sm',
                onClick: () => {
                    pageWInput.value = String(p.dims[0]);
                    pageHInput.value = String(p.dims[1]);
                    applyPageDims();
                },
            }, p.label.split(' ')[0] + ' ' + p.dims.join('×')));
        }
        if (warpedPixelSize) {
            presetRow.append(el('button', {
                type: 'button',
                className: 'ed-btn sm primary',
                onClick: () => {
                    const matched = computePageDimensionsFromImage(warpedPixelSize[0], warpedPixelSize[1], 2400);
                    pageWInput.value = String(matched[0]);
                    pageHInput.value = String(matched[1]);
                    applyPageDims();
                },
            }, `Match Marker Boundary (${warpedPixelSize[0]}×${warpedPixelSize[1]})`));
        }
        if (rawImageBitmap) {
            presetRow.append(el('button', {
                type: 'button',
                className: 'ed-btn sm',
                onClick: () => {
                    const matched = computePageDimensionsFromImage(rawImageBitmap.width, rawImageBitmap.height, 2400);
                    pageWInput.value = String(matched[0]);
                    pageHInput.value = String(matched[1]);
                    applyPageDims();
                },
            }, `Match Raw Image (${rawImageBitmap.width}×${rawImageBitmap.height})`));
        }

        const gBubW = el('input', { type: 'number', className: 'ed-input', value: String(st.bubbleDimensions[0]), min: '4' });
        const gBubH = el('input', { type: 'number', className: 'ed-input', value: String(st.bubbleDimensions[1]), min: '4' });
        const updateGlobalBubble = () => {
            const next = cloneState(history.state);
            next.bubbleDimensions = [clampInt(gBubW.value, 4), clampInt(gBubH.value, 4)];
            history.push(next);
        };
        gBubW.addEventListener('change', updateGlobalBubble);
        gBubH.addEventListener('change', updateGlobalBubble);

        const gEmpty = el('input', { type: 'text', className: 'ed-input', value: st.emptyValue || '', placeholder: '"" (empty string)' });
        gEmpty.addEventListener('change', () => {
            const next = cloneState(history.state);
            next.emptyValue = gEmpty.value;
            history.push(next);
        });

        const opacityRange = el('input', { type: 'range', min: '0.15', max: '1', step: '0.05', value: String(viewOptions.sheetOpacity), style: { width: '100%' } });
        opacityRange.addEventListener('input', () => {
            viewOptions.sheetOpacity = Number(opacityRange.value);
            requestCanvasRender();
        });

        // Preprocessors pipeline
        const addPpSelect = el('select', { className: 'ed-select', style: { flex: '1 1 140px' } },
            ...Object.values(PREPROCESSOR_SPECS).map((spec) => el('option', { value: spec.name }, spec.label))
        );
        const addPpBtn = el('button', {
            type: 'button',
            className: 'ed-btn sm',
            onClick: () => {
                const spec = PREPROCESSOR_SPECS[addPpSelect.value];
                if (!spec) return;
                const next = cloneState(history.state);
                next.preProcessors.push({
                    id: nextEditorId('pp'),
                    name: spec.name,
                    options: spec.defaultOptions(),
                });
                history.push(next);
            },
        }, '+ Add');

        const ppList = el('div');
        st.preProcessors.forEach((pp, idx) => {
            const card = el('div', { className: 'ed-card-mini' });
            const mutatePp = (fn) => {
                const next = cloneState(history.state);
                fn(next.preProcessors[idx], next);
                history.push(next);
            };
            card.append(
                el('div', { className: 'ed-section-title' },
                    el('span', { textContent: `${idx + 1}. ${pp.name}` }),
                    el('span', { className: 'ed-row' },
                        el('button', {
                            type: 'button',
                            className: 'ed-icon-btn',
                            disabled: idx === 0,
                            title: 'Move up',
                            onClick: () => {
                                const next = cloneState(history.state);
                                const [item] = next.preProcessors.splice(idx, 1);
                                next.preProcessors.splice(idx - 1, 0, item);
                                history.push(next);
                            },
                        }, '↑'),
                        el('button', {
                            type: 'button',
                            className: 'ed-icon-btn',
                            disabled: idx === st.preProcessors.length - 1,
                            title: 'Move down',
                            onClick: () => {
                                const next = cloneState(history.state);
                                const [item] = next.preProcessors.splice(idx, 1);
                                next.preProcessors.splice(idx + 1, 0, item);
                                history.push(next);
                            },
                        }, '↓'),
                        el('button', {
                            type: 'button',
                            className: 'ed-icon-btn',
                            title: 'Remove preprocessor',
                            onClick: () => {
                                const next = cloneState(history.state);
                                next.preProcessors.splice(idx, 1);
                                history.push(next);
                            },
                        }, '×')
                    )
                )
            );
            card.append(renderPreprocessorOptions(pp, mutatePp));
            ppList.append(card);
        });

        host.append(
            el('div', { className: 'ed-section' },
                el('div', { className: 'ed-section-title' }, 'Page Dimensions'),
                el('small', { style: { display: 'block', color: 'var(--ed-muted)', marginBottom: '8px' } },
                    'When CropOnMarkers is active, pageDimensions always maps to the cropped OMR marker boundary (not the outer raw image).'),
                el('div', { className: 'ed-grid-2' },
                    el('div', { className: 'ed-field' }, el('label', { textContent: 'Width (px)' }), pageWInput),
                    el('div', { className: 'ed-field' }, el('label', { textContent: 'Height (px)' }), pageHInput)
                ),
                el('label', { className: 'ed-row', style: { fontSize: '12px', marginBottom: '6px' } }, scaleBlocksCheck, 'Scale existing blocks proportionally'),
                el('div', { className: 'ed-row', style: { marginBottom: '8px' } },
                    el('button', { type: 'button', className: 'ed-btn sm primary', onClick: applyPageDims }, 'Apply Dimensions')
                ),
                presetRow
            ),
            el('div', { className: 'ed-section' },
                el('div', { className: 'ed-section-title' }, 'Global Bubble & Sheet Defaults'),
                el('div', { className: 'ed-grid-2' },
                    el('div', { className: 'ed-field' }, el('label', { textContent: 'Default Bubble W' }), gBubW),
                    el('div', { className: 'ed-field' }, el('label', { textContent: 'Default Bubble H' }), gBubH)
                ),
                el('div', { className: 'ed-row', style: { marginBottom: '8px' } },
                    el('button', { type: 'button', className: 'ed-btn sm', onClick: () => setTool('measure') }, 'Measure Bubble on Sheet (M)')
                ),
                el('div', { className: 'ed-field' }, el('label', { textContent: 'Global emptyValue' }), gEmpty),
                el('div', { className: 'ed-field' }, el('label', { textContent: 'Sheet Image Opacity' }), opacityRange)
            ),
            el('div', { className: 'ed-section' },
                el('div', { className: 'ed-section-title' }, 'PreProcessors Pipeline'),
                el('div', { className: 'ed-row', style: { marginBottom: '8px' } }, addPpSelect, addPpBtn),
                ppList,
                st.preProcessors.length > 0 && el('div', { className: 'ed-row', style: { marginTop: '8px' } },
                    el('button', {
                        type: 'button',
                        className: 'ed-btn sm primary',
                        disabled: !rawImageFile,
                        onClick: runPreprocessorWarpOnSheet,
                    }, 'Warp / Preprocess Canvas'),
                    warpedImageBitmap && el('button', {
                        type: 'button',
                        className: 'ed-btn sm',
                        onClick: () => {
                            usingWarpedPreview = !usingWarpedPreview;
                            renderPageTab();
                            requestCanvasRender();
                        },
                    }, usingWarpedPreview ? 'Show Raw Sheet' : 'Show Warped Sheet')
                )
            )
        );
    }

    function renderPreprocessorOptions(pp, mutatePp) {
        const box = el('div');
        const opts = pp.options || {};

        if (pp.name === 'CropPage') {
            const k = Array.isArray(opts.morphKernel) ? opts.morphKernel : [10, 10];
            const kw = el('input', { type: 'number', className: 'ed-input', value: String(k[0]), min: '1' });
            const kh = el('input', { type: 'number', className: 'ed-input', value: String(k[1]), min: '1' });
            const save = () => mutatePp((p) => { p.options.morphKernel = [clampInt(kw.value, 1), clampInt(kh.value, 1)]; });
            kw.addEventListener('change', save);
            kh.addEventListener('change', save);
            box.append(el('div', { className: 'ed-grid-2' },
                el('div', { className: 'ed-field' }, el('label', { textContent: 'morphKernel W' }), kw),
                el('div', { className: 'ed-field' }, el('label', { textContent: 'morphKernel H' }), kh)
            ));
        } else if (pp.name === 'CropOnMarkers') {
            const rel = el('input', { type: 'text', className: 'ed-input', value: Array.isArray(opts.relativePath) ? opts.relativePath.join(', ') : (opts.relativePath || 'omr_marker.jpg') });
            const ratio = el('input', { type: 'number', className: 'ed-input', value: String(opts.sheetToMarkerWidthRatio ?? 17), min: '1', step: '0.5' });
            const minThr = el('input', { type: 'number', className: 'ed-input', value: String(opts.min_matching_threshold ?? 0.3), min: '0', max: '1', step: '0.05' });
            const maxVar = el('input', { type: 'number', className: 'ed-input', value: String(opts.max_matching_variation ?? 0.41), min: '0', max: '1', step: '0.05' });
            const rMin = el('input', { type: 'number', className: 'ed-input', value: String(opts.marker_rescale_range?.[0] ?? 35), min: '5', max: '100' });
            const rMax = el('input', { type: 'number', className: 'ed-input', value: String(opts.marker_rescale_range?.[1] ?? 100), min: '10', max: '200' });
            const steps = el('input', { type: 'number', className: 'ed-input', value: String(opts.marker_rescale_steps ?? 10), min: '1', max: '50' });
            const erode = el('input', { type: 'checkbox', checked: opts.apply_erode_subtract !== false });

            rel.addEventListener('change', () => mutatePp((p) => {
                const parts = rel.value.split(',').map((s) => s.trim()).filter(Boolean);
                p.options.relativePath = parts.length > 1 ? parts : (parts[0] || 'omr_marker.jpg');
            }));
            ratio.addEventListener('change', () => mutatePp((p) => { p.options.sheetToMarkerWidthRatio = Number(ratio.value); }));
            minThr.addEventListener('change', () => mutatePp((p) => { p.options.min_matching_threshold = Number(minThr.value); }));
            maxVar.addEventListener('change', () => mutatePp((p) => { p.options.max_matching_variation = Number(maxVar.value); }));
            const saveRange = () => mutatePp((p) => { p.options.marker_rescale_range = [Number(rMin.value), Number(rMax.value)]; });
            rMin.addEventListener('change', saveRange);
            rMax.addEventListener('change', saveRange);
            steps.addEventListener('change', () => mutatePp((p) => { p.options.marker_rescale_steps = Number(steps.value); }));
            erode.addEventListener('change', () => mutatePp((p) => { p.options.apply_erode_subtract = erode.checked; }));

            box.append(
                el('div', { className: 'ed-field' }, el('label', { textContent: 'relativePath' }), rel),
                el('div', { className: 'ed-grid-2' },
                    el('div', { className: 'ed-field' }, el('label', { textContent: 'sheetToMarkerWidthRatio' }), ratio),
                    el('div', { className: 'ed-field' }, el('label', { textContent: 'min_matching_threshold' }), minThr),
                    el('div', { className: 'ed-field' }, el('label', { textContent: 'max_matching_variation' }), maxVar),
                    el('div', { className: 'ed-field' }, el('label', { textContent: 'marker_rescale_steps' }), steps),
                    el('div', { className: 'ed-field' }, el('label', { textContent: 'rescale_range min' }), rMin),
                    el('div', { className: 'ed-field' }, el('label', { textContent: 'rescale_range max' }), rMax)
                ),
                el('label', { className: 'ed-row', style: { fontSize: '12px', marginBottom: '8px' } }, erode, 'apply_erode_subtract'),
                el('div', { className: 'ed-row' },
                    el('button', { type: 'button', className: 'ed-btn sm', onClick: () => setTool('crop-marker') }, 'Crop Marker on Sheet (K)'),
                    el('button', { type: 'button', className: 'ed-btn sm', onClick: () => markerFileInput.click() }, 'Upload Marker'),
                    markerFile && el('button', { type: 'button', className: 'ed-btn sm', onClick: () => downloadBlob(markerFile, 'omr_marker.jpg') }, 'Download Marker')
                ),
                markerThumbUrl && el('div', { className: 'ed-row', style: { marginTop: '6px' } },
                    el('img', { src: markerThumbUrl, alt: 'Active corner marker', className: 'ed-marker-thumb' }),
                    el('small', { style: { color: 'var(--ed-muted)' }, textContent: markerFile?.name || 'omr_marker.jpg' })
                )
            );
        } else if (pp.name === 'FeatureBasedAlignment') {
            const ref = el('input', { type: 'text', className: 'ed-input', value: opts.reference || 'reference.jpg' });
            const maxF = el('input', { type: 'number', className: 'ed-input', value: String(opts.maxFeatures ?? 500), min: '50' });
            const pct = el('input', { type: 'number', className: 'ed-input', value: String(opts.goodMatchPercent ?? 0.15), min: '0.01', max: '1', step: '0.01' });
            const is2d = el('input', { type: 'checkbox', checked: Boolean(opts['2d']) });

            ref.addEventListener('change', () => mutatePp((p) => { p.options.reference = ref.value.trim() || 'reference.jpg'; }));
            maxF.addEventListener('change', () => mutatePp((p) => { p.options.maxFeatures = clampInt(maxF.value, 50); }));
            pct.addEventListener('change', () => mutatePp((p) => { p.options.goodMatchPercent = Number(pct.value); }));
            is2d.addEventListener('change', () => mutatePp((p) => { p.options['2d'] = is2d.checked; }));

            box.append(
                el('div', { className: 'ed-field' }, el('label', { textContent: 'reference filename' }), ref),
                el('div', { className: 'ed-grid-2' },
                    el('div', { className: 'ed-field' }, el('label', { textContent: 'maxFeatures' }), maxF),
                    el('div', { className: 'ed-field' }, el('label', { textContent: 'goodMatchPercent' }), pct)
                ),
                el('label', { className: 'ed-row', style: { fontSize: '12px', marginBottom: '6px' } }, is2d, '2D Affine (instead of Homography)'),
                el('button', { type: 'button', className: 'ed-btn sm', onClick: () => refFileInput.click() }, referenceFile ? `Ref: ${referenceFile.name}` : 'Upload Reference Image')
            );
        } else if (pp.name === 'Levels') {
            const low = el('input', { type: 'number', className: 'ed-input', value: String(opts.low ?? 0), min: '0', max: '0.99', step: '0.05' });
            const high = el('input', { type: 'number', className: 'ed-input', value: String(opts.high ?? 1), min: '0.01', max: '1', step: '0.05' });
            const gamma = el('input', { type: 'number', className: 'ed-input', value: String(opts.gamma ?? 1), min: '0.05', max: '1', step: '0.05' });
            const save = () => mutatePp((p) => { p.options = { low: Number(low.value), high: Number(high.value), gamma: Number(gamma.value) }; });
            low.addEventListener('change', save);
            high.addEventListener('change', save);
            gamma.addEventListener('change', save);
            box.append(el('div', { className: 'ed-grid-3' },
                el('div', { className: 'ed-field' }, el('label', { textContent: 'low' }), low),
                el('div', { className: 'ed-field' }, el('label', { textContent: 'high' }), high),
                el('div', { className: 'ed-field' }, el('label', { textContent: 'gamma' }), gamma)
            ));
        } else if (pp.name === 'MedianBlur') {
            const k = el('input', { type: 'number', className: 'ed-input', value: String(opts.kSize ?? 5), min: '1', step: '2' });
            k.addEventListener('change', () => mutatePp((p) => {
                let v = clampInt(k.value, 1);
                if (v % 2 === 0) v += 1;
                p.options.kSize = v;
            }));
            box.append(el('div', { className: 'ed-field' }, el('label', { textContent: 'kSize (odd integer)' }), k));
        } else if (pp.name === 'GaussianBlur') {
            const k = Array.isArray(opts.kSize) ? opts.kSize : [3, 3];
            const kw = el('input', { type: 'number', className: 'ed-input', value: String(k[0]), min: '1', step: '2' });
            const kh = el('input', { type: 'number', className: 'ed-input', value: String(k[1]), min: '1', step: '2' });
            const sx = el('input', { type: 'number', className: 'ed-input', value: String(opts.sigmaX ?? 0), min: '0', step: '0.5' });
            const save = () => mutatePp((p) => {
                let w = clampInt(kw.value, 1); if (w % 2 === 0) w += 1;
                let h = clampInt(kh.value, 1); if (h % 2 === 0) h += 1;
                p.options = { kSize: [w, h], sigmaX: Number(sx.value) };
            });
            kw.addEventListener('change', save);
            kh.addEventListener('change', save);
            sx.addEventListener('change', save);
            box.append(el('div', { className: 'ed-grid-3' },
                el('div', { className: 'ed-field' }, el('label', { textContent: 'kSize W' }), kw),
                el('div', { className: 'ed-field' }, el('label', { textContent: 'kSize H' }), kh),
                el('div', { className: 'ed-field' }, el('label', { textContent: 'sigmaX' }), sx)
            ));
        }
        return box;
    }

    // ---------- Tab 3: Custom Labels & Output Columns ----------
    function renderLabelsTab() {
        const host = tabPanels.labels.inner;
        host.replaceChildren();
        const st = history.state;
        const avail = getAvailableOutputColumns(st);

        // Custom Labels section
        const newName = el('input', { type: 'text', className: 'ed-input', placeholder: 'e.g. Roll_Number' });
        const newTokens = el('input', { type: 'text', className: 'ed-input', placeholder: 'e.g. roll1..6' });
        const addCustomBtn = el('button', {
            type: 'button',
            className: 'ed-btn sm primary',
            onClick: () => {
                const k = newName.value.trim();
                const tokens = newTokens.value.split(',').map((s) => s.trim()).filter(Boolean);
                if (!k || tokens.length === 0) return;
                const next = cloneState(history.state);
                next.customLabels[k] = tokens;
                history.push(next);
                announce(`Added custom label ${k}`);
            },
        }, '+ Add Custom Label');

        const customList = el('div');
        const entries = Object.entries(st.customLabels || {});
        if (entries.length === 0) {
            customList.append(el('p', { style: { fontSize: '12px', color: 'var(--ed-muted)' } },
                'No customLabels yet. Use customLabels to concatenate multi-digit columns (like roll1..6 → Roll_Number) into one CSV column.'));
        } else {
            for (const [key, arr] of entries) {
                const { labels: expanded } = safeParseFieldLabels(arr, key);
                const tokInput = el('input', { type: 'text', className: 'ed-input', value: arr.join(', ') });
                tokInput.addEventListener('change', () => {
                    const tokens = tokInput.value.split(',').map((s) => s.trim()).filter(Boolean);
                    if (!tokens.length) return;
                    const next = cloneState(history.state);
                    next.customLabels[key] = tokens;
                    history.push(next);
                });
                customList.append(el('div', { className: 'ed-card-mini' },
                    el('div', { className: 'ed-section-title' },
                        el('span', { textContent: key }),
                        el('button', {
                            type: 'button',
                            className: 'ed-icon-btn',
                            title: `Remove ${key}`,
                            onClick: () => {
                                const next = cloneState(history.state);
                                delete next.customLabels[key];
                                history.push(next);
                            },
                        }, '×')
                    ),
                    tokInput,
                    el('small', { style: { color: 'var(--ed-muted)', display: 'block', marginTop: '4px' } },
                        `Joins ${expanded.length} field(s): ${expanded.slice(0, 6).join(' + ')}${expanded.length > 6 ? ' …' : ''}`)
                ));
            }
        }

        // Output Columns section
        const isCustomOrder = st.outputColumns.length > 0;
        const modeAutoBtn = el('button', {
            type: 'button',
            className: 'ed-btn sm',
            'aria-pressed': !isCustomOrder ? 'true' : 'false',
            onClick: () => {
                const next = cloneState(history.state);
                next.outputColumns = [];
                history.push(next);
            },
        }, 'Auto Natural Sort');
        const modeCustomBtn = el('button', {
            type: 'button',
            className: 'ed-btn sm',
            'aria-pressed': isCustomOrder ? 'true' : 'false',
            onClick: () => {
                if (st.outputColumns.length > 0) return;
                const next = cloneState(history.state);
                next.outputColumns = avail.autoSortedColumns.slice();
                history.push(next);
            },
        }, 'Custom Order');

        const colsBox = el('div', { style: { marginTop: '8px' } });
        if (!isCustomOrder) {
            colsBox.append(el('small', { style: { color: 'var(--ed-muted)', display: 'block' } },
                `Auto CSV columns (${avail.autoSortedColumns.length}): ${avail.autoSortedColumns.slice(0, 14).join(', ')}${avail.autoSortedColumns.length > 14 ? ' …' : ''}`));
        } else {
            const colsTextarea = el('textarea', {
                className: 'ed-textarea',
                rows: '5',
                style: { width: '100%', fontFamily: 'ui-monospace, monospace', fontSize: '12px' },
            }, st.outputColumns.join(', '));
            colsTextarea.addEventListener('change', () => {
                const parts = colsTextarea.value.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
                const next = cloneState(history.state);
                next.outputColumns = parts;
                history.push(next);
            });
            colsBox.append(
                el('div', { className: 'ed-field' },
                    el('label', { textContent: 'Ordered outputColumns (comma or newline separated, supports ranges like q1..25)' }),
                    colsTextarea
                ),
                el('button', {
                    type: 'button',
                    className: 'ed-btn sm',
                    onClick: () => {
                        const next = cloneState(history.state);
                        next.outputColumns = avail.autoSortedColumns.slice();
                        history.push(next);
                    },
                }, 'Sync from Current Fields')
            );
        }

        host.append(
            el('div', { className: 'ed-section' },
                el('div', { className: 'ed-section-title' }, 'Custom Labels (Concatenated Fields)'),
                el('div', { className: 'ed-grid-2', style: { marginBottom: '6px' } },
                    el('div', { className: 'ed-field' }, el('label', { textContent: 'Output Name' }), newName),
                    el('div', { className: 'ed-field' }, el('label', { textContent: 'Source Labels' }), newTokens)
                ),
                el('div', { className: 'ed-row', style: { marginBottom: '10px' } }, addCustomBtn),
                customList
            ),
            el('div', { className: 'ed-section' },
                el('div', { className: 'ed-section-title' }, 'CSV Output Columns'),
                el('div', { className: 'ed-row' }, modeAutoBtn, modeCustomBtn),
                colsBox
            )
        );
    }

    // ---------- Tab 4: JSON & Diagnostics ----------
    function renderJsonTab() {
        const host = tabPanels.json.inner;
        host.replaceChildren();
        const exported = exportTemplateJson(history.state);
        const jsonStr = JSON.stringify(exported, null, 2);

        const diagWrap = el('div', { className: 'ed-section' },
            el('div', { className: 'ed-section-title' },
                diagnostics.valid ? 'Validation: Passing' : `Validation: ${diagnostics.errors.length} Error(s)`
            )
        );
        if (diagnostics.errors.length === 0 && diagnostics.warnings.length === 0) {
            diagWrap.append(el('p', { style: { color: 'var(--ed-ok)', fontSize: '12.5px', margin: 0 } }, 'All blocks, bounds, labels, and preprocessors pass schema validation.'));
        }
        for (const err of diagnostics.errors) {
            diagWrap.append(el('button', {
                type: 'button',
                className: 'ed-diag-item error',
                onClick: () => focusBlockById(err.blockId),
            }, `Error: ${err.message}`));
        }
        for (const warn of diagnostics.warnings) {
            diagWrap.append(el('button', {
                type: 'button',
                className: 'ed-diag-item warning',
                onClick: () => focusBlockById(warn.blockId),
            }, `Warning: ${warn.message}`));
        }

        const jsonArea = el('textarea', { className: 'ed-json-box', spellcheck: 'false', 'aria-label': 'template.json source' });
        jsonArea.value = jsonStr;

        const btnApplyJson = el('button', {
            type: 'button',
            className: 'ed-btn sm primary',
            onClick: () => {
                try {
                    const parsed = JSON.parse(jsonArea.value);
                    const next = importTemplateJson(parsed);
                    history.push(next);
                    announce('Applied JSON edits to canvas');
                } catch (err) {
                    announce(`JSON parse error: ${err.message}`);
                }
            },
        }, 'Apply JSON Edits');

        const btnCopyJson = el('button', {
            type: 'button',
            className: 'ed-btn sm',
            onClick: async () => {
                try {
                    await navigator.clipboard.writeText(jsonArea.value);
                    announce('Copied template.json to clipboard');
                } catch {
                    announce('Clipboard copy failed');
                }
            },
        }, 'Copy JSON');

        const btnResetBlank = el('button', {
            type: 'button',
            className: 'ed-btn danger sm',
            onClick: () => {
                history.clearDraft();
                const dims = rawImageBitmap
                    ? computePageDimensionsFromImage(rawImageBitmap.width, rawImageBitmap.height, 2400)
                    : [1640, 2332];
                history.push(createEmptyState(dims));
                selectedIds = new Set();
                announce('Reset to blank template');
            },
        }, 'Reset Template');

        host.append(
            diagWrap,
            el('div', { className: 'ed-section' },
                el('div', { className: 'ed-section-title' }, 'Live template.json'),
                jsonArea,
                el('div', { className: 'ed-row', style: { marginTop: '8px' } }, btnApplyJson, btnCopyJson, btnResetBlank)
            )
        );
    }

    function focusBlockById(blockId) {
        if (!blockId) return;
        const b = history.state.blocks.find((x) => x.id === blockId);
        if (!b) return;
        selectedIds = new Set([b.id]);
        const g = computeBlockGeometry(b, history.state);
        viewport.centerOnPagePoint(g.x + g.width / 2, g.y + g.height / 2);
        selectTab('block');
        renderSidebarLeft();
        requestCanvasRender();
    }

    // ---------- Native <dialog> Modals ----------
    function showModalDialog(title, contentEl, onConfirm, confirmLabel = 'Apply') {
        const dialog = el('dialog', { className: 'ed-dialog', 'aria-labelledby': 'ed-dlg-title' });
        const form = el('form', { method: 'dialog' },
            el('div', { className: 'ed-dialog-head' },
                el('h1', { id: 'ed-dlg-title', textContent: title }),
                el('button', { type: 'submit', value: 'cancel', className: 'ed-icon-btn', 'aria-label': 'Close' }, '✕')
            ),
            el('div', { className: 'ed-dialog-body' }, contentEl),
            el('div', { className: 'ed-dialog-foot' },
                el('button', { type: 'submit', value: 'cancel', className: 'ed-btn' }, 'Cancel'),
                onConfirm && el('button', { type: 'submit', value: 'ok', className: 'ed-btn primary', autofocus: true }, confirmLabel)
            )
        );
        dialog.append(form);
        document.body.append(dialog);
        dialog.addEventListener('close', () => {
            const val = dialog.returnValue;
            dialog.returnValue = '';
            if (val === 'ok' && onConfirm) onConfirm();
            dialog.remove();
        });
        dialog.showModal();
        return dialog;
    }

    function openMultiColumnWizard() {
        const total = el('input', { type: 'number', className: 'ed-input', value: '100', min: '1', max: '500' });
        const perCol = el('input', { type: 'number', className: 'ed-input', value: '25', min: '1', max: '100' });
        const startNum = el('input', { type: 'number', className: 'ed-input', value: '1', min: '0' });
        const prefix = el('input', { type: 'text', className: 'ed-input', value: 'q' });
        const presetSel = el('select', { className: 'ed-select' },
            el('option', { value: 'QTYPE_MCQ4' }, 'MCQ 4 (A–D)'),
            el('option', { value: 'QTYPE_MCQ5' }, 'MCQ 5 (A–E)'),
            el('option', { value: 'TRUE_FALSE' }, 'True / False'),
            el('option', { value: 'LIKERT_5' }, 'Likert (1–5)')
        );
        const marginX = el('input', { type: 'number', className: 'ed-input', value: '120', min: '0' });
        const marginY = el('input', { type: 'number', className: 'ed-input', value: '260', min: '0' });
        const colGap = el('input', { type: 'number', className: 'ed-input', value: '72', min: '0' });

        const body = el('div', { className: 'ed-grid-2' },
            el('div', { className: 'ed-field' }, el('label', { textContent: 'Total Questions' }), total),
            el('div', { className: 'ed-field' }, el('label', { textContent: 'Questions per Column' }), perCol),
            el('div', { className: 'ed-field' }, el('label', { textContent: 'Start Number' }), startNum),
            el('div', { className: 'ed-field' }, el('label', { textContent: 'Label Prefix' }), prefix),
            el('div', { className: 'ed-field' }, el('label', { textContent: 'Question Type' }), presetSel),
            el('div', { className: 'ed-field' }, el('label', { textContent: 'Column Gap (px)' }), colGap),
            el('div', { className: 'ed-field' }, el('label', { textContent: 'Start X (px)' }), marginX),
            el('div', { className: 'ed-field' }, el('label', { textContent: 'Start Y (px)' }), marginY)
        );

        showModalDialog('Multi-Column Question Wizard', body, () => {
            const res = generateMultiColumnBlocks(history.state, {
                totalQuestions: Number(total.value),
                perColumn: Number(perCol.value),
                startNumber: Number(startNum.value),
                prefix: prefix.value.trim() || 'q',
                presetKey: presetSel.value,
                marginX: Number(marginX.value),
                marginY: Number(marginY.value),
                columnGap: Number(colGap.value),
            });
            history.push(res.state);
            selectedIds = new Set(res.blockIds);
            announce(`Generated ${res.blockIds.length} column block(s)`);
        }, 'Generate Columns');
    }

    function openSignedNumericalWizard() {
        const customName = el('input', { type: 'text', className: 'ed-input', value: 'Numerical_Q1' });
        const prefix = el('input', { type: 'text', className: 'ed-input', value: 'num1' });
        const digits = el('input', { type: 'number', className: 'ed-input', value: '3', min: '1', max: '12' });
        const ox = el('input', { type: 'number', className: 'ed-input', value: '200', min: '0' });
        const oy = el('input', { type: 'number', className: 'ed-input', value: '300', min: '0' });

        const body = el('div', { className: 'ed-grid-2' },
            el('div', { className: 'ed-field' }, el('label', { textContent: 'Output Custom Label Name' }), customName),
            el('div', { className: 'ed-field' }, el('label', { textContent: 'Field Prefix' }), prefix),
            el('div', { className: 'ed-field' }, el('label', { textContent: 'Number of Digit Columns' }), digits),
            el('div', { className: 'ed-field' }, el('label', { textContent: 'Origin X (px)' }), ox),
            el('div', { className: 'ed-field' }, el('label', { textContent: 'Origin Y (px)' }), oy)
        );

        showModalDialog('Signed Numerical Question (+/- & Digits)', body, () => {
            const res = createSignedNumericalMacro(history.state, {
                origin: [Number(ox.value), Number(oy.value)],
                digitCount: Number(digits.value),
                prefix: prefix.value.trim() || 'num',
                customLabelName: customName.value.trim() || 'Numerical_Q1',
            });
            history.push(res.state);
            selectedIds = new Set(res.blockIds);
            announce(`Added signed numerical blocks linked to "${res.customLabelKey}"`);
        }, 'Create Numerical Grid');
    }

    function openSplitDialog(block, geom) {
        const splitInput = el('input', {
            type: 'number',
            className: 'ed-input',
            value: String(Math.floor(geom.rowCount / 2)),
            min: '1',
            max: String(geom.rowCount - 1),
        });
        const body = el('div', {},
            el('p', { style: { marginTop: 0, fontSize: '13px' } },
                `Split "${block.name}" (${geom.rowCount} items) into two independent blocks so you can adjust irregular gaps or section headers.`),
            el('div', { className: 'ed-field' },
                el('label', { textContent: `Keep first N items in "${block.name}" (1 to ${geom.rowCount - 1})` }),
                splitInput
            )
        );
        showModalDialog('Split Question Block', body, () => {
            const res = splitBlockAtRow(history.state, block.id, Number(splitInput.value));
            history.push(res.state);
            selectedIds = new Set(res.blockIds);
            announce(`Split ${block.name} into 2 blocks`);
        }, 'Split Block');
    }

    async function openOpenCVTestDialog() {
        if (!rawImageFile) {
            announce('Load a reference sheet image first to run an OpenCV test.');
            return;
        }
        if (!diagnostics.valid) {
            selectTab('json');
            announce('Fix template validation errors before running OpenCV test.');
            return;
        }
        if (!getEngine) {
            announce('OpenCV engine is not connected.');
            return;
        }

        const modeSel = el('select', { className: 'ed-select' },
            el('option', { value: 'read' }, 'Live Bubble Read (markedImage + responses + confidence)'),
            el('option', { value: 'layout' }, 'Layout Overlay Check (setLayout: true)')
        );
        const outArea = el('div', { style: { marginTop: '12px' } },
            el('p', { style: { color: 'var(--ed-muted)' }, textContent: 'Running OpenCV in background worker…' })
        );
        let previewUrl = null;

        const runTest = async () => {
            outArea.replaceChildren(el('p', { style: { color: 'var(--ed-muted)' }, textContent: 'Processing sheet in OpenCV worker…' }));
            try {
                const engine = await getEngine();
                const tpl = exportTemplateJson(history.state);
                const setLayout = modeSel.value === 'layout';
                const results = await engine.process([rawImageFile], tpl, markerFile, { setLayout });
                const first = results?.[0];
                if (!first) throw new Error('No output returned by OMR engine.');
                if (first.error) throw new Error(first.error);

                outArea.replaceChildren();
                const imgVal = first.markedImage || first.layoutImage;
                if (imgVal) {
                    if (previewUrl) URL.revokeObjectURL(previewUrl);
                    const src = typeof imgVal === 'string' ? imgVal : (previewUrl = URL.createObjectURL(imgVal));
                    outArea.append(el('img', { src, alt: 'OpenCV output preview', className: 'ed-test-preview-img' }));
                }
                if (first.response) {
                    const conf = first.confidence?.sheetMean;
                    const summary = conf !== undefined ? `Mean confidence: ${(conf * 100).toFixed(1)}%` : 'Responses detected';
                    outArea.append(
                        el('p', { style: { fontWeight: '600', margin: '10px 0 4px' }, textContent: summary }),
                        el('pre', {
                            style: {
                                fontSize: '12px', maxHeight: '200px', overflow: 'auto',
                                background: '#f8fafc', padding: '8px', borderRadius: '8px', border: '1px solid var(--ed-line)',
                            },
                            textContent: JSON.stringify(first.response, null, 2),
                        })
                    );
                }
            } catch (err) {
                outArea.replaceChildren(el('div', { className: 'ed-diag-item error', textContent: err.message }));
            }
        };

        const runBtn = el('button', { type: 'button', className: 'ed-btn primary sm', onClick: runTest }, 'Re-run Test');
        const body = el('div', {},
            el('div', { className: 'ed-row' }, modeSel, runBtn),
            outArea
        );
        const dlg = showModalDialog('Live OpenCV Template Test', body, null);
        dlg.addEventListener('close', () => { if (previewUrl) URL.revokeObjectURL(previewUrl); });
        runTest();
    }

    // ---------- Event Wiring ----------
    btnLoadImg.addEventListener('click', () => imgFileInput.click());
    btnLoadMarker.addEventListener('click', () => markerFileInput.click());
    btnDetectMarkers.addEventListener('click', runMarkerDetection);
    btnCropToBoundary.addEventListener('click', () => {
        if (usingWarpedPreview && !warpedImageStale) {
            usingWarpedPreview = false;
            renderToolbarState();
            renderMarkerCard();
            requestCanvasRender();
        } else {
            cropPageToMarkerBoundary();
        }
    });
    btnLoadTpl.addEventListener('click', () => tplFileInput.click());

    imgFileInput.addEventListener('change', () => {
        const f = imgFileInput.files?.[0];
        if (f) loadImageFile(f);
        imgFileInput.value = '';
    });

    tplFileInput.addEventListener('change', async () => {
        const f = tplFileInput.files?.[0];
        if (!f) return;
        try {
            const text = await f.text();
            await loadTemplateObject(JSON.parse(text), f.name);
        } catch (err) {
            announce(`Invalid JSON file: ${err.message}`);
        }
        tplFileInput.value = '';
    });

    markerFileInput.addEventListener('change', () => {
        const f = markerFileInput.files?.[0];
        if (f) loadMarkerFile(f, { autoDetect: true });
        markerFileInput.value = '';
    });

    refFileInput.addEventListener('change', () => {
        const f = refFileInput.files?.[0];
        if (!f) return;
        referenceFile = f;
        renderPageTab();
        announce(`Loaded alignment reference ${f.name}`);
        refFileInput.value = '';
    });

    btnUndo.addEventListener('click', () => { if (history.undo()) announce('Undid change'); });
    btnRedo.addEventListener('click', () => { if (history.redo()) announce('Redid change'); });

    for (const [key, btn] of Object.entries(toolButtons)) {
        btn.addEventListener('click', () => { setTool(key); renderPresets(); });
    }

    btnZoomOut.addEventListener('click', () => {
        viewport.zoomAt(viewport.width / 2, viewport.height / 2, viewport.zoom / 1.25);
        requestCanvasRender();
    });
    btnZoomIn.addEventListener('click', () => {
        viewport.zoomAt(viewport.width / 2, viewport.height / 2, viewport.zoom * 1.25);
        requestCanvasRender();
    });
    zoomReadout.addEventListener('click', () => {
        const [pw, ph] = history.state.pageDimensions;
        viewport.fitPage(pw, ph);
        requestCanvasRender();
    });

    btnCoreToggle.addEventListener('click', () => {
        viewOptions.showSamplingCore = !viewOptions.showSamplingCore;
        renderToolbarState();
        requestCanvasRender();
    });
    btnLoupeToggle.addEventListener('click', () => {
        viewOptions.showLoupe = !viewOptions.showLoupe;
        renderToolbarState();
        requestCanvasRender();
    });
    btnContrastToggle.addEventListener('click', () => {
        viewOptions.highContrast = !viewOptions.highContrast;
        renderToolbarState();
        requestCanvasRender();
    });

    btnMultiColWizard.addEventListener('click', openMultiColumnWizard);
    btnSignedNumWizard.addEventListener('click', openSignedNumericalWizard);
    blockSearchInput.addEventListener('input', renderSidebarLeft);

    btnTestOpenCV.addEventListener('click', openOpenCVTestDialog);

    btnDownloadJson.addEventListener('click', () => {
        const exported = exportTemplateJson(history.state);
        const blob = new Blob([JSON.stringify(exported, null, 2)], { type: 'application/json' });
        downloadBlob(blob, 'template.json');
        announce('Downloaded template.json');
    });

    btnApplyScanner.addEventListener('click', () => {
        if (!diagnostics.valid) {
            selectTab('json');
            announce('Fix validation errors before applying to scanner.');
            return;
        }
        const exported = exportTemplateJson(history.state);
        onApplyToScanner?.(exported, markerFile);
        announce('Applied template to Grade Sheets scanner.');
    });

    // ---------- History Subscription ----------
    function renderAll() {
        diagnostics = validateEditorState(history.state);
        renderToolbarState();
        renderSidebarLeft();
        renderActiveTab();
        requestCanvasRender();
    }

    history.subscribe(() => renderAll());

    // Restore autosaved draft if present
    const draft = history.loadDraft();
    if (draft?.state && Array.isArray(draft.state.blocks) && draft.state.blocks.length > 0) {
        history.reset(draft.state, { persist: false });
    } else {
        renderAll();
    }

    return {
        loadImageFile,
        loadTemplateObject,
        setMarkerFile(file) {
            if (!file) return;
            loadMarkerFile(file, { autoDetect: true });
        },
        getExportedTemplate() {
            return exportTemplateJson(history.state);
        },
        fitToView() {
            const [pw, ph] = history.state.pageDimensions;
            viewport.fitPage(pw, ph);
            requestCanvasRender();
        },
        dispose() {
            ro.disconnect();
            interactions.dispose();
            renderer.dispose();
            if (markerThumbUrl) URL.revokeObjectURL(markerThumbUrl);
            if (rawImageBitmap && typeof rawImageBitmap.close === 'function') rawImageBitmap.close();
            if (warpedImageBitmap && typeof warpedImageBitmap.close === 'function') warpedImageBitmap.close();
        },
    };
}
