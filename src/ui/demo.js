/**
 * src/ui/demo.js
 * P5.1: the browser harness behind index.html.
 *
 * Three progressive input modes (live camera, native rear-camera capture,
 * gallery picker) plus optional desktop folder selection, live progress,
 * cancellation, previews and CSV export.
 */
import { OMRChecker } from '../../app.mjs';
import {
    OMRCameraController,
    computeGuideRect,
    computePageAspect,
    isCameraSupported
} from '../capture/cameraController.js';
import {
    assessFrameQuality,
    describeQuality,
    ShutterStabilityTrigger
} from '../capture/qualityGates.js';
import { createTemplateEditor } from '../editor/templateEditor.js';
import { createDefaultCropOnMarkers, DEFAULT_CROP_ON_MARKERS_OPTIONS } from '../defaults/template.js';

const PREVIEW_CANVAS = { width: 320, height: 240 };

/** Small demo sheet: 10 questions x 4 options on an A4-proportioned page. */
const SAMPLE_TEMPLATE = {
    pageDimensions: [1640, 2332],
    bubbleDimensions: [32, 32],
    preProcessors: [createDefaultCropOnMarkers()],
    fieldBlocks: {
        MCQ: {
            origin: [300, 300],
            bubblesGap: 58,
            labelsGap: 62,
            direction: 'vertical',
            bubbleValues: ['A', 'B', 'C', 'D'],
            fieldLabels: ['q1..10']
        }
    }
};

const $ = (id) => document.getElementById(id);

const els = {
    appMain: $('appMain'),
    navGrader: $('navGrader'),
    navCreator: $('navCreator'),
    graderView: $('graderView'),
    creatorView: $('creatorView'),
    templateEditorRoot: $('templateEditorRoot'),
    openCreatorBtn: $('openCreatorBtn'),
    status: $('status'),
    viewfinder: $('viewfinder'),
    video: $('cameraVideo'),
    guide: $('guide'),
    hint: $('hint'),
    startCamera: $('startCamera'),
    stopCamera: $('stopCamera'),
    captureBtn: $('captureBtn'),
    torchBtn: $('torchBtn'),
    autoShutter: $('autoShutter'),
    cameraInput: $('cameraInput'),
    filesInput: $('filesInput'),
    folderInput: $('folderInput'),
    folderRow: $('folderRow'),
    thumbs: $('thumbs'),
    photoCount: $('photoCount'),
    clearPhotos: $('clearPhotos'),
    useSample: $('useSample'),
    templateInput: $('templateInput'),
    templateName: $('templateName'),
    markerInput: $('markerInput'),
    markerStatus: $('markerStatus'),
    cropOnMarkersEnabled: $('cropOnMarkersEnabled'),
    cmRatio: $('cmRatio'),
    cmMinThr: $('cmMinThr'),
    cmMaxVar: $('cmMaxVar'),
    cmRangeMin: $('cmRangeMin'),
    cmRangeMax: $('cmRangeMax'),
    cmSteps: $('cmSteps'),
    cmErode: $('cmErode'),
    evaluationInput: $('evaluationInput'),
    autoAlign: $('autoAlign'),
    setLayout: $('setLayout'),
    runBtn: $('runBtn'),
    abortBtn: $('abortBtn'),
    progress: $('progress'),
    progressText: $('progressText'),
    results: $('results'),
    downloads: $('downloads'),
    logs: $('logs')
};

const state = {
    template: null,
    templateLabel: '',
    editor: null,
    editorMarker: null,
    captures: [],
    engine: null,
    enginePromise: null,
    camera: null,
    abort: null,
    qualityTimer: null,
    stability: new ShutterStabilityTrigger(),
    resultUrls: [],
    lastCaptureAt: 0
};

// ---------------------------------------------------------------------------
// Logging / status
// ---------------------------------------------------------------------------
function logLine(level, message) {
    const line = document.createElement('div');
    const stamp = new Date().toLocaleTimeString();
    line.textContent = `[${stamp}] ${level}: ${message}`;
    els.logs.appendChild(line);
    while (els.logs.childElementCount > 400) els.logs.removeChild(els.logs.firstChild);
    els.logs.scrollTop = els.logs.scrollHeight;
}

function setStatus(text, kind = '') {
    els.status.textContent = text;
    els.status.className = kind;
}

function setProgress(done, total, note = '') {
    els.progress.max = Math.max(1, total);
    els.progress.value = done;
    els.progressText.textContent = note || (total ? `${done} of ${total} sheet(s)` : 'Idle.');
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------
function getEngine() {
    if (!state.enginePromise) {
        state.enginePromise = (async () => {
            // OpenCV is loaded dynamically at runtime: by default the worker
            // fetches the CDN build itself, so this repo ships no OpenCV
            // binary. Pass `cvUrl` / `cvEsmUrl` / `wasmUrl` to OMRChecker to
            // point it at a build you host elsewhere.
            state.engine = new OMRChecker({
                includeOutputImages: true,
                outputImageFormat: 'blob',
                logLevel: 'INFO',
                onLog: logLine
            });
            return state.engine;
        })();
    }
    return state.enginePromise;
}

async function preloadEngine() {
    try {
        const engine = await getEngine();
        setStatus('OpenCV loading…');

        // Never leave the badge spinning forever if the runtime stalls. The
        // CDN loader is ~10 MB of JS on a cold cache, so allow for slow links.
        const timeout = new Promise((resolve) => setTimeout(resolve, 45000, 'timeout'));
        const outcome = await Promise.race([engine.preload(), timeout]);
        if (outcome === 'timeout') {
            throw new Error('OpenCV did not finish starting (45s). Check the console and your network connection.');
        }

        setStatus('OpenCV ready', 'ok');
    } catch (err) {
        setStatus('OpenCV failed to load', 'err');
        logLine('ERROR', err?.message || String(err));
    }
}

// ---------------------------------------------------------------------------
// Photos
// ---------------------------------------------------------------------------
function inputFiles(input) {
    return input?.files ? Array.from(input.files) : [];
}

function allPhotos() {
    return [
        ...state.captures.map((c) => c.file),
        ...inputFiles(els.cameraInput),
        ...inputFiles(els.filesInput),
        ...inputFiles(els.folderInput)
    ];
}

function renderThumbs() {
    for (const figure of Array.from(els.thumbs.querySelectorAll('figure'))) {
        const url = figure.dataset.url;
        if (url) URL.revokeObjectURL(url);
        figure.remove();
    }

    for (const capture of state.captures) {
        const figure = document.createElement('figure');
        figure.dataset.url = capture.url;
        const img = document.createElement('img');
        img.src = capture.url;
        img.alt = capture.file.name;
        const caption = document.createElement('figcaption');
        caption.textContent = 'camera';
        figure.append(img, caption);
        els.thumbs.appendChild(figure);
    }

    const total = allPhotos().length;
    els.photoCount.textContent = total
        ? `${total} photo(s) ready to grade.`
        : 'No photos selected yet.';
}

function clearCaptures() {
    for (const capture of state.captures) URL.revokeObjectURL(capture.url);
    state.captures = [];
    renderThumbs();
}

// ---------------------------------------------------------------------------
// Camera + quality gates (P5.2 / P5.3)
// ---------------------------------------------------------------------------
function updateGuide() {
    const width = els.video.videoWidth;
    const height = els.video.videoHeight;
    if (!width || !height) return;

    const aspect = computePageAspect(state.template);
    const rect = computeGuideRect(width, height, aspect, { margin: 0.06 });

    els.guide.style.left = `${(rect.x / width) * 100}%`;
    els.guide.style.top = `${(rect.y / height) * 100}%`;
    els.guide.style.width = `${(rect.width / width) * 100}%`;
    els.guide.style.height = `${(rect.height / height) * 100}%`;
    els.guide.classList.toggle('on', rect.width > 0);
}

function stopQualityLoop() {
    if (state.qualityTimer) {
        clearInterval(state.qualityTimer);
        state.qualityTimer = null;
    }
}

function startQualityLoop() {
    stopQualityLoop();
    const canvas = document.createElement('canvas');
    canvas.width = PREVIEW_CANVAS.width;
    canvas.height = PREVIEW_CANVAS.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;

    state.stability.reset();

    state.qualityTimer = setInterval(() => {
        if (!state.camera?.active) return;
        if (els.video.readyState < 2) return;

        try {
            ctx.drawImage(els.video, 0, 0, PREVIEW_CANVAS.width, PREVIEW_CANVAS.height);
            const frame = ctx.getImageData(0, 0, PREVIEW_CANVAS.width, PREVIEW_CANVAS.height);
            const assessment = assessFrameQuality(frame);
            const hint = describeQuality(assessment);

            els.hint.textContent = hint || 'Good - hold still';
            els.hint.classList.toggle('good', !hint);

            if (els.autoShutter.checked) {
                const { ready } = state.stability.update(assessment, assessment.luma);
                const cooldownOver = Date.now() - state.lastCaptureAt > 1200;
                if (ready && cooldownOver) {
                    state.lastCaptureAt = Date.now();
                    capturePhoto();
                }
            }
        } catch (err) {
            logLine('ERROR', `Quality check failed: ${err.message}`);
        }
    }, 200);
}

async function startCamera() {
    if (!isCameraSupported()) {
        logLine('WARNING', 'This browser has no getUserMedia. Use the camera or gallery input instead.');
        return;
    }

    try {
        const controller = state.camera || new OMRCameraController({
            video: els.video,
            template: state.template
        });
        controller.template = state.template;
        await controller.start();

        state.camera = controller;
        els.viewfinder.classList.add('on');
        els.startCamera.classList.add('hidden');
        els.stopCamera.classList.remove('hidden');
        els.captureBtn.disabled = false;

        const hasTorch = await controller.setTorch(false) || Boolean(controller.capabilities?.torch);
        els.torchBtn.classList.toggle('hidden', !hasTorch);
        els.torchBtn.textContent = 'Torch off';

        updateGuide();
        startQualityLoop();
        logLine('INFO', 'Camera started.');
    } catch (err) {
        logLine('ERROR', `Camera failed: ${err.message}`);
        setStatus('Camera unavailable', 'err');
    }
}

function stopCamera() {
    stopQualityLoop();
    state.camera?.stop();
    els.viewfinder.classList.remove('on');
    els.guide.classList.remove('on');
    els.hint.textContent = '';
    els.startCamera.classList.remove('hidden');
    els.stopCamera.classList.add('hidden');
    els.captureBtn.disabled = true;
    els.torchBtn.classList.add('hidden');
}

async function capturePhoto() {
    if (!state.camera?.active) return;
    try {
        const blob = await state.camera.captureFrame();
        const file = new File([blob], `capture-${Date.now()}.jpg`, { type: 'image/jpeg' });
        state.captures.push({ file, url: URL.createObjectURL(blob) });
        renderThumbs();
        logLine('INFO', `Captured ${file.name} (${Math.round(blob.size / 1024)} KB)`);
    } catch (err) {
        logLine('ERROR', `Capture failed: ${err.message}`);
    }
}

// ---------------------------------------------------------------------------
// Template / evaluation inputs
// ---------------------------------------------------------------------------
function syncCropOnMarkersUi(template) {
    const pp = Array.isArray(template?.preProcessors)
        ? template.preProcessors.find((p) => p && p.name === 'CropOnMarkers')
        : null;
    if (els.cropOnMarkersEnabled) {
        els.cropOnMarkersEnabled.checked = pp ? true : els.cropOnMarkersEnabled.checked;
    }
    const opts = { ...DEFAULT_CROP_ON_MARKERS_OPTIONS, ...(pp?.options || {}) };
    if (els.cmRatio) els.cmRatio.value = String(opts.sheetToMarkerWidthRatio ?? 17);
    // Keep parity with Template Creator's working defaults (0.3 threshold and
    // [20, 140] rescale range) when importing older templates that capped max at 100.
    const safeMinThr = Math.max(DEFAULT_CROP_ON_MARKERS_OPTIONS.min_matching_threshold, Number(opts.min_matching_threshold ?? 0.3));
    if (els.cmMinThr) els.cmMinThr.value = String(safeMinThr);
    if (els.cmMaxVar) els.cmMaxVar.value = String(opts.max_matching_variation ?? 0.41);
    const range = Array.isArray(opts.marker_rescale_range) ? opts.marker_rescale_range : [20, 140];
    const safeRangeMin = Math.min(DEFAULT_CROP_ON_MARKERS_OPTIONS.marker_rescale_range[0], Number(range[0] ?? 20));
    const safeRangeMax = Math.max(DEFAULT_CROP_ON_MARKERS_OPTIONS.marker_rescale_range[1], Number(range[1] ?? 140));
    if (els.cmRangeMin) els.cmRangeMin.value = String(safeRangeMin);
    if (els.cmRangeMax) els.cmRangeMax.value = String(safeRangeMax);
    if (els.cmSteps) els.cmSteps.value = String(opts.marker_rescale_steps ?? 10);
    if (els.cmErode) els.cmErode.checked = opts.apply_erode_subtract !== false;
}

function readCropOnMarkersOptions(markerFile) {
    return {
        relativePath: markerFile?.name || DEFAULT_CROP_ON_MARKERS_OPTIONS.relativePath,
        sheetToMarkerWidthRatio: Number(els.cmRatio?.value) || 17,
        min_matching_threshold: Number(els.cmMinThr?.value ?? 0.3),
        max_matching_variation: Number(els.cmMaxVar?.value ?? 0.41),
        marker_rescale_range: [
            Number(els.cmRangeMin?.value ?? 20),
            Number(els.cmRangeMax?.value ?? 140),
        ],
        marker_rescale_steps: Number(els.cmSteps?.value ?? 10),
        apply_erode_subtract: els.cmErode ? els.cmErode.checked : true,
    };
}

function updateMarkerStatus() {
    if (!els.markerStatus) return;
    const f = els.markerInput.files?.[0] || state.editorMarker;
    els.markerStatus.textContent = f ? `Active marker: ${f.name}` : 'No marker selected';
}

function setTemplate(template, label) {
    state.template = template;
    state.templateLabel = label;
    els.templateName.textContent = label;
    if (state.camera) state.camera.template = template;
    syncCropOnMarkersUi(template);
    updateGuide();
}

async function readJsonFile(file) {
    const text = await file.text();
    return JSON.parse(text);
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------
function revokeResults() {
    for (const url of state.resultUrls) URL.revokeObjectURL(url);
    state.resultUrls = [];
}

function confidencePill(confidence) {
    if (confidence === undefined || confidence === null || Number.isNaN(confidence)) return null;
    const pill = document.createElement('span');
    if (confidence >= 0.75) {
        pill.className = 'pill high';
        pill.textContent = 'High confidence';
    } else if (confidence < 0.45) {
        pill.className = 'pill review';
        pill.textContent = 'Review';
    } else {
        pill.className = 'pill';
        pill.textContent = 'Medium confidence';
    }
    return pill;
}

function renderResult(result) {
    const card = document.createElement('div');
    card.className = 'result';

    const head = document.createElement('div');
    head.className = 'row';

    const name = document.createElement('strong');
    name.textContent = result.fileName || 'sheet';
    head.appendChild(name);

    if (result.error) {
        const pill = document.createElement('span');
        pill.className = 'pill bad';
        pill.textContent = 'Error';
        head.appendChild(pill);
    } else if (result.score !== undefined && result.score !== null && result.score !== 'NA') {
        const pill = document.createElement('span');
        pill.className = 'pill';
        pill.textContent = `Score ${result.score}`;
        head.appendChild(pill);
    }

    const confidence = result.confidence?.sheetMin ?? result.confidence?.sheetMean;
    const confPill = confidencePill(confidence);
    if (confPill) head.appendChild(confPill);

    card.appendChild(head);

    if (result.error) {
        const detail = document.createElement('p');
        detail.className = 'muted';
        detail.textContent = result.error;
        card.appendChild(detail);
    }

    const image = result.markedImage || result.layoutImage;
    if (image) {
        const img = document.createElement('img');
        if (typeof image === 'string') {
            img.src = image;
        } else if (typeof URL?.createObjectURL === 'function') {
            const url = URL.createObjectURL(image);
            state.resultUrls.push(url);
            img.src = url;
        }
        img.alt = `Preview of ${result.fileName || 'sheet'}`;
        img.loading = 'lazy';
        card.appendChild(img);
    }

    if (result.response) {
        const details = document.createElement('details');
        const summary = document.createElement('summary');
        summary.textContent = 'Responses';
        const pre = document.createElement('pre');
        pre.textContent = JSON.stringify(result.response, null, 2);
        details.append(summary, pre);
        card.appendChild(details);
    }

    els.results.appendChild(card);
}

function renderCsvButtons(csvFiles = {}) {
    els.downloads.replaceChildren();
    const entries = Object.entries(csvFiles).filter(([, content]) => typeof content === 'string');
    if (!entries.length) return;

    for (const [path, content] of entries) {
        const blob = new Blob([content], { type: 'text/csv;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        state.resultUrls.push(url);

        const link = document.createElement('a');
        link.href = url;
        link.download = path.split('/').pop() || 'results.csv';
        link.textContent = `Download ${link.download}`;
        link.className = 'pill high';
        link.style.textDecoration = 'none';
        link.style.padding = '10px 14px';
        els.downloads.appendChild(link);
    }
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------
async function run() {
    const photos = allPhotos();
    if (!photos.length) {
        setProgress(0, 1, 'Add at least one photo first.');
        return;
    }
    if (!state.template) {
        setProgress(0, 1, 'Load a template (or tap "Use sample template") first.');
        return;
    }

    let evaluation = null;
    const evalFile = els.evaluationInput.files?.[0];
    if (evalFile) {
        try {
            evaluation = await readJsonFile(evalFile);
        } catch (err) {
            logLine('ERROR', `evaluation.json is not valid JSON: ${err.message}`);
            return;
        }
    }

    const marker = els.markerInput.files?.[0] || state.editorMarker || null;
    const cropMarkersOn = els.cropOnMarkersEnabled ? els.cropOnMarkersEnabled.checked : true;

    // Build effective template with live CropOnMarkers toggle & options from Grade Sheets
    const effectiveTemplate = structuredClone(state.template);
    effectiveTemplate.preProcessors = Array.isArray(effectiveTemplate.preProcessors)
        ? effectiveTemplate.preProcessors.slice()
        : [];

    if (cropMarkersOn && marker) {
        const cmOpts = readCropOnMarkersOptions(marker);
        const existingIdx = effectiveTemplate.preProcessors.findIndex((p) => p && p.name === 'CropOnMarkers');
        if (existingIdx !== -1) {
            effectiveTemplate.preProcessors[existingIdx] = {
                name: 'CropOnMarkers',
                options: { ...effectiveTemplate.preProcessors[existingIdx].options, ...cmOpts }
            };
        } else {
            effectiveTemplate.preProcessors.push({ name: 'CropOnMarkers', options: cmOpts });
        }
    } else if (!cropMarkersOn) {
        effectiveTemplate.preProcessors = effectiveTemplate.preProcessors.filter((p) => p?.name !== 'CropOnMarkers');
    } else if (cropMarkersOn && !marker) {
        // No marker file provided yet -> remove CropOnMarkers for this run so grading doesn't fail on missing file
        const hadMarkerPp = effectiveTemplate.preProcessors.some((p) => p?.name === 'CropOnMarkers');
        if (hadMarkerPp) {
            logLine('WARNING', 'Crop on Markers is enabled but no marker image is selected; running without marker crop.');
            effectiveTemplate.preProcessors = effectiveTemplate.preProcessors.filter((p) => p?.name !== 'CropOnMarkers');
        }
    }

    const tuningConfig = els.autoAlign.checked
        ? { alignment_params: { auto_align: true } }
        : null;

    const engine = await getEngine();
    state.abort = new AbortController();

    els.runBtn.disabled = true;
    els.abortBtn.disabled = false;
    els.results.replaceChildren();
    revokeResults();

    const total = photos.length;
    setProgress(0, total, `0 of ${total}`);

    try {
        const results = await engine.process(photos, effectiveTemplate, marker, {
            evaluation: evaluation || undefined,
            tuningConfig: tuningConfig || undefined,
            setLayout: els.setLayout.checked,
            disableCropOnMarkers: !cropMarkersOn,
            signal: state.abort.signal,
            onProgress: ({ completed, total: count, result }) => {
                setProgress(completed, count);
                if (result) renderResult(result);
            }
        });

        if (!els.setLayout.checked) {
            els.results.replaceChildren();
            for (const result of results) renderResult(result);
        }
        renderCsvButtons(results.csvFiles || {});
        setProgress(results.length, total, `Finished ${results.length} of ${total} sheet(s).`);
    } catch (err) {
        if (err?.name === 'AbortError') {
            setProgress(0, total, 'Batch aborted.');
            logLine('WARNING', 'Batch aborted by user.');
        } else {
            logLine('ERROR', err?.message || String(err));
            setProgress(0, total, `Failed: ${err.message}`);
        }
    } finally {
        state.abort = null;
        els.runBtn.disabled = false;
        els.abortBtn.disabled = true;
    }
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------
function wire() {
    // Desktop folder picking is useless on iOS/Android: hide it there.
    const supportsDirectory = 'webkitdirectory' in HTMLInputElement.prototype;
    const coarse = window.matchMedia?.('(pointer: coarse)').matches;
    els.folderRow.classList.toggle('hidden', !supportsDirectory || coarse);

    els.startCamera.addEventListener('click', startCamera);
    els.stopCamera.addEventListener('click', stopCamera);
    els.captureBtn.addEventListener('click', capturePhoto);
    els.autoShutter.addEventListener('change', () => state.stability.reset());

    els.torchBtn.addEventListener('click', async () => {
        if (!state.camera) return;
        const next = !state.camera.torchOn;
        const ok = await state.camera.setTorch(next);
        els.torchBtn.textContent = ok && next ? 'Torch on' : 'Torch off';
        if (!ok) logLine('WARNING', 'This camera does not support the torch.');
    });

    els.video.addEventListener('loadedmetadata', updateGuide);
    els.video.addEventListener('resize', updateGuide);

    for (const input of [els.cameraInput, els.filesInput, els.folderInput]) {
        input.addEventListener('change', renderThumbs);
    }

    els.clearPhotos.addEventListener('click', () => {
        els.cameraInput.value = '';
        els.filesInput.value = '';
        els.folderInput.value = '';
        clearCaptures();
    });

    // Workspace switcher (Grade Sheets | Template Creator)
    function ensureEditor() {
        if (!state.editor && els.templateEditorRoot) {
            state.editor = createTemplateEditor(els.templateEditorRoot, {
                getEngine,
                onLog: logLine,
                onApplyToScanner: (exportedTemplate, markerBlob) => {
                    const count = Object.keys(exportedTemplate.fieldBlocks || {}).length;
                    setTemplate(exportedTemplate, `Visual template (${count} block${count === 1 ? '' : 's'})`);
                    if (markerBlob) {
                        state.editorMarker = markerBlob;
                        updateMarkerStatus();
                    }
                    switchWorkspace('grader');
                    logLine('INFO', `Applied visual template (${count} blocks) to scanner.`);
                }
            });
        }
        return state.editor;
    }

    function switchWorkspace(mode) {
        const isCreator = mode === 'creator';
        els.graderView?.classList.toggle('hidden', isCreator);
        els.creatorView?.classList.toggle('hidden', !isCreator);
        els.appMain?.classList.toggle('wide', isCreator);

        if (els.navGrader && els.navCreator) {
            if (isCreator) {
                els.navGrader.removeAttribute('aria-current');
                els.navCreator.setAttribute('aria-current', 'page');
            } else {
                els.navCreator.removeAttribute('aria-current');
                els.navGrader.setAttribute('aria-current', 'page');
            }
        }

        if (isCreator) {
            if (state.camera?.active) stopCamera();
            const ed = ensureEditor();
            requestAnimationFrame(() => ed?.fitToView());
        }
    }

    els.navGrader?.addEventListener('click', () => switchWorkspace('grader'));
    els.navCreator?.addEventListener('click', () => switchWorkspace('creator'));
    els.openCreatorBtn?.addEventListener('click', async () => {
        switchWorkspace('creator');
        const ed = ensureEditor();
        if (!ed) return;
        if (state.template) {
            await ed.loadTemplateObject(state.template, state.templateLabel || 'template.json');
        }
        const marker = els.markerInput.files?.[0] || state.editorMarker;
        if (marker) ed.setMarkerFile(marker);
        const photos = allPhotos();
        if (photos.length > 0) {
            await ed.loadImageFile(photos[0]);
        }
    });

    els.markerInput.addEventListener('change', updateMarkerStatus);
    updateMarkerStatus();

    els.useSample.addEventListener('click', () => {
        setTemplate(structuredClone(SAMPLE_TEMPLATE), 'Sample template (10 questions)');
        logLine('INFO', 'Loaded the built-in sample template.');
    });

    els.templateInput.addEventListener('change', async () => {
        const file = els.templateInput.files?.[0];
        if (!file) return;
        try {
            setTemplate(await readJsonFile(file), file.name);
        } catch (err) {
            logLine('ERROR', `template.json is not valid JSON: ${err.message}`);
        }
    });

    els.runBtn.addEventListener('click', run);
    els.abortBtn.addEventListener('click', () => {
        state.abort?.abort();
        els.abortBtn.disabled = true;
    });

    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden' && state.camera?.active) stopCamera();
    });

    // iOS Safari can revoke the camera when the tab is backgrounded.
    window.addEventListener('pagehide', stopCamera);

    renderThumbs();
}

wire();
preloadEngine();
