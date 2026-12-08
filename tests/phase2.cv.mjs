/**
 * tests/phase2.cv.mjs
 * Integration checks for P2.1 / P2.2 that need a real OpenCV runtime.
 * Run with: node tests/phase2.cv.mjs
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

// ---------------------------------------------------------------------------
// Browser shims. The canvas shim really resamples, so the decode cap is tested
// against the pixels it is supposed to produce.
// ---------------------------------------------------------------------------
globalThis.createImageBitmap = async (src, options) => {
    if (!src || !src.data) throw new Error('Invalid image data');
    return {
        width: src.width,
        height: src.height,
        data: src.data,
        options,
        closed: false,
        close() { this.closed = true; }
    };
};

globalThis.OffscreenCanvas = class OffscreenCanvasShim {
    constructor(w, h) {
        this.width = w;
        this.height = h;
        this._img = { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
    }
    getContext() {
        const canvas = this;
        return {
            willReadFrequently: true,
            imageSmoothingEnabled: true,
            imageSmoothingQuality: 'high',
            drawImage(bitmap, dx = 0, dy = 0, dw = null, dh = null) {
                const srcW = bitmap.width;
                const srcH = bitmap.height;
                const w = Math.max(1, Math.round(dw ?? srcW));
                const h = Math.max(1, Math.round(dh ?? srcH));
                const src = bitmap.data;
                const out = new Uint8ClampedArray(w * h * 4);
                for (let y = 0; y < h; y++) {
                    const sy = Math.min(srcH - 1, Math.floor((y * srcH) / h));
                    for (let x = 0; x < w; x++) {
                        const sx = Math.min(srcW - 1, Math.floor((x * srcW) / w));
                        const si = (sy * srcW + sx) * 4;
                        const di = (y * w + x) * 4;
                        out[di] = src[si];
                        out[di + 1] = src[si + 1];
                        out[di + 2] = src[si + 2];
                        out[di + 3] = src[si + 3];
                    }
                }
                canvas._img = { width: w, height: h, data: out };
            },
            getImageData(x = 0, y = 0, w = canvas._img.width, h = canvas._img.height) {
                const img = canvas._img;
                const out = new Uint8ClampedArray(w * h * 4);
                for (let row = 0; row < h; row++) {
                    const sy = y + row;
                    if (sy >= img.height) break;
                    const start = (sy * img.width + x) * 4;
                    out.set(img.data.subarray(start, start + w * 4), row * w * 4);
                }
                return { width: w, height: h, data: out };
            },
            putImageData() {}
        };
    }
};

globalThis.ImageData = class ImageDataShim {
    constructor(data, w, h) {
        this.data = data;
        this.width = w;
        this.height = h;
    }
};

// NOTE: this build exposes an Emscripten `then` that never settles, so poll
// for runtime readiness instead of awaiting the module.
const cv = require('@techstark/opencv-js');
await new Promise((resolve) => {
    if (cv && cv.Mat) return resolve();
    const id = setInterval(() => {
        if (cv && cv.Mat) { clearInterval(id); resolve(); }
    }, 50);
});
globalThis.cv = cv;

const { ImageInstanceOps } = await import('../src/core.js');
const { ImageUtils } = await import('../src/utils/image.js');
const { Template } = await import('../src/template.js');
const { CONFIG_DEFAULTS } = await import('../src/defaults/config.js');
const { VFS } = await import('../src/utils/file.js');
const { process_dir } = await import('../src/entry.js');
const { CropOnMarkers } = await import('../src/processors/CropOnMarkers.js');

const config = structuredClone(CONFIG_DEFAULTS);
const ops = new ImageInstanceOps(config);

const results = [];
async function check(name, fn) {
    console.log(`RUN   ${name}`);
    try {
        await fn();
        results.push(`PASS  ${name}`);
        console.log(`PASS  ${name}`);
    } catch (err) {
        results.push(`FAIL  ${name}\n      ${err.stack || err.message}`);
        console.log(`FAIL  ${name}: ${err.message}`);
        process.exitCode = 1;
    }
}

function matToFakeBlob(mat) {
    return {
        width: mat.cols,
        height: mat.rows,
        data: new Uint8ClampedArray(mat.data)
    };
}

/** Hollow-square marker pattern used by both the marker image and sheets. */
function drawMarker(target, x, y, size, scale = 1) {
    const inset = Math.round(2 * scale);
    const thickness = Math.max(3, Math.round(5 * scale));
    cv.rectangle(
        target,
        new cv.Point(x + inset, y + inset),
        new cv.Point(x + size - inset - 1, y + size - inset - 1),
        new cv.Scalar(0, 0, 0, 255),
        thickness
    );
}

// ---------------------------------------------------------------------------
// P2.2 - resolution-capped, EXIF-aware grayscale decode
// ---------------------------------------------------------------------------
await check('P2.2 decode caps the longest side and returns 1 channel', async () => {
    const src = new cv.Mat(1500, 3000, cv.CV_8UC4, new cv.Scalar(255, 255, 255, 255));
    try {
        const gray = await ImageUtils.decode_to_gray_mat(matToFakeBlob(src), 2400);
        assert.equal(gray.channels(), 1);
        assert.equal(gray.cols, 2400, 'width should be capped at 2400');
        assert.equal(gray.rows, 1200, 'height must keep the 2:1 aspect ratio');
        gray.delete();
    } finally {
        src.delete();
    }
});

await check('P2.2 decode computes BT.601 luma', async () => {
    const red = new cv.Mat(8, 8, cv.CV_8UC4, new cv.Scalar(255, 0, 0, 255));
    const white = new cv.Mat(8, 8, cv.CV_8UC4, new cv.Scalar(255, 255, 255, 255));
    const black = new cv.Mat(8, 8, cv.CV_8UC4, new cv.Scalar(0, 0, 0, 255));
    try {
        const gRed = await ImageUtils.decode_to_gray_mat(matToFakeBlob(red), 0);
        const gWhite = await ImageUtils.decode_to_gray_mat(matToFakeBlob(white), 0);
        const gBlack = await ImageUtils.decode_to_gray_mat(matToFakeBlob(black), 0);
        assert.equal(gRed.data[0], 77, 'red luma must be 77');
        assert.equal(gWhite.data[0], 255);
        assert.equal(gBlack.data[0], 0);
        gRed.delete(); gWhite.delete(); gBlack.delete();
    } finally {
        red.delete(); white.delete(); black.delete();
    }
});

await check('P2.2 decode requests EXIF orientation and falls back safely', async () => {
    const src = new cv.Mat(10, 10, cv.CV_8UC4, new cv.Scalar(200, 200, 200, 255));
    const original = globalThis.createImageBitmap;
    const seen = [];
    globalThis.createImageBitmap = async (content, options) => {
        seen.push(options);
        if (options && options.imageOrientation && seen.length === 1) {
            // Simulate an older WebView rejecting the enum value
            throw new TypeError('unsupported imageOrientation');
        }
        return original(content, options);
    };
    try {
        const gray = await ImageUtils.decode_to_gray_mat(matToFakeBlob(src), 0);
        assert.equal(gray.cols, 10);
        assert.deepEqual(seen[0], { imageOrientation: 'from-image' });
        assert.equal(seen[1], undefined, 'fallback must retry without options');
        gray.delete();
    } finally {
        globalThis.createImageBitmap = original;
        src.delete();
    }
});

// ---------------------------------------------------------------------------
// P2.2 - processing size follows the template page, preserves aspect ratio
// ---------------------------------------------------------------------------
await check('P2.2 apply_preprocessors fits the sheet without upscaling', async () => {
    const big = new cv.Mat(2400, 3600, cv.CV_8UC4, new cv.Scalar(255, 255, 255, 255));
    const template = { page_dimensions: [1640, 2332], pre_processors: [] };
    try {
        const out = await ops.apply_preprocessors('big.jpg', big, template);
        assert.ok(out, 'processing must succeed');
        assert.equal(out.channels(), 1);
        assert.equal(out.cols, 1640);
        assert.equal(out.rows, 1093, '4:3 must be preserved (3600x2400 -> 1640x1093)');
        assert.deepEqual(ops.processing_dimensions, { width: 1640, height: 1093 });
        out.delete();
    } finally {
        if (!big.isDeleted()) big.delete();
    }
});

await check('P2.2 apply_preprocessors keeps a small sheet at native size', async () => {
    const small = new cv.Mat(820, 666, cv.CV_8UC4, new cv.Scalar(255, 255, 255, 255));
    const template = { page_dimensions: [666, 820], pre_processors: [] };
    try {
        const out = await ops.apply_preprocessors('small.jpg', small, template);
        assert.equal(out.cols, 666);
        assert.equal(out.rows, 820);
        out.delete();
    } finally {
        if (!small.isDeleted()) small.delete();
    }
});

// ---------------------------------------------------------------------------
// P2.1 - exceptions must release every Mat
// ---------------------------------------------------------------------------
await check('P2.1 read_omr_response releases Mats when a block throws mid-read', () => {
    const badTemplate = {
        page_dimensions: [400, 560],
        field_blocks: [{
            name: 'bad',
            origin: [10, 10],
            dimensions: [10, 10],
            bubbleDimensions: [8, 8],
            shift: 0,
            empty_val: '',
            // P6.5: bubbles are packed in an Int16Array; the getter throws
            // mid-read to exercise the MatScope release path.
            get coords() { throw new Error('injected mid-read failure'); },
        }]
    };

    const sheet = new cv.Mat(560, 400, cv.CV_8UC1, new cv.Scalar(255));
    try {
        // Warm up allocator growth
        for (let i = 0; i < 2; i++) {
            assert.throws(() => ops.read_omr_response(badTemplate, sheet, 'x.jpg'), /injected/);
        }
        const baseline = cv.HEAPU8.buffer.byteLength;

        for (let i = 0; i < 15; i++) {
            assert.throws(() => ops.read_omr_response(badTemplate, sheet, 'x.jpg'), /injected/);
        }

        const finalHeap = cv.HEAPU8.buffer.byteLength;
        assert.equal(finalHeap, baseline, `leaked ${finalHeap - baseline} bytes across 15 failures`);
    } finally {
        sheet.delete();
    }
});

await check('P2.1 apply_preprocessors releases the intermediate when the next stage throws', async () => {
    const template = {
        page_dimensions: [200, 260],
        pre_processors: [
            {
                apply_filter: (img) => new cv.Mat(img.rows, img.cols, cv.CV_8UC1, new cv.Scalar(128))
            },
            {
                apply_filter: () => { throw new Error('injected stage failure'); }
            }
        ]
    };

    const makeSheet = () => new cv.Mat(260, 200, cv.CV_8UC4, new cv.Scalar(255, 255, 255, 255));

    for (let i = 0; i < 2; i++) {
        const sheet = makeSheet();
        await assert.rejects(ops.apply_preprocessors('x.jpg', sheet, template), /injected/);
    }
    const baseline = cv.HEAPU8.buffer.byteLength;

    for (let i = 0; i < 15; i++) {
        const sheet = makeSheet();
        await assert.rejects(ops.apply_preprocessors('x.jpg', sheet, template), /injected/);
    }

    const finalHeap = cv.HEAPU8.buffer.byteLength;
    assert.equal(finalHeap, baseline, `leaked ${finalHeap - baseline} bytes across 15 failures`);

    // And the instance still works for a good sheet afterwards
    const good = {
        page_dimensions: [200, 260],
        pre_processors: [{ apply_filter: (img) => img.clone() }]
    };
    const sheet = makeSheet();
    const out = await ops.apply_preprocessors('good.jpg', sheet, good);
    assert.ok(out, 'a failed sheet must not poison the next one');
    assert.equal(out.channels(), 1);
    out.delete();
});

// ---------------------------------------------------------------------------
// P2.2 + P2.1 - marker matching at the capped resolution
// ---------------------------------------------------------------------------
await check('P2.2 CropOnMarkers matches at the capped resolution', async () => {
    const W = 2400;
    const H = 1800;
    const MARK = 120;

    const markerConfig = structuredClone(CONFIG_DEFAULTS);

    // Reference marker captured at ~2x the printed size, like a phone photo
    const marker = new cv.Mat(240, 240, cv.CV_8UC4, new cv.Scalar(255, 255, 255, 255));
    drawMarker(marker, 0, 0, 240, 6);

    const sheet = new cv.Mat(H, W, cv.CV_8UC4, new cv.Scalar(255, 255, 255, 255));
    for (const [x, y] of [[30, 30], [W - MARK - 30, 30], [30, H - MARK - 30], [W - MARK - 30, H - MARK - 30]]) {
        drawMarker(sheet, x, y, MARK, MARK / 40);
    }
    cv.rectangle(sheet, new cv.Point(600, 600), new cv.Point(616, 616), new cv.Scalar(30, 30, 30, 255), -1);

    VFS.files.clear();
    VFS.files.set('inputs/omr_marker.jpg', matToFakeBlob(marker));

    const template = new Template({
        pageDimensions: [1640, 2332],
        bubbleDimensions: [16, 16],
        preProcessors: [{
            name: 'CropOnMarkers',
            options: {
                relativePath: 'omr_marker.jpg',
                sheetToMarkerWidthRatio: 20
            }
        }],
        fieldBlocks: {
            MCQ1: {
                fieldType: 'QTYPE_MCQ4',
                origin: [600, 600],
                fieldLabels: ['q1..5'],
                bubblesGap: 40,
                labelsGap: 60
            }
        }
    }, markerConfig);

    // The template owns the ops instance passed to its preprocessors, so the
    // marker sizing must be read from that same instance (as entry.js does).
    const pp = template.pre_processors[0];
    const markerOps = template.image_instance_ops;
    const out = await markerOps.apply_preprocessors('big.jpg', sheet, template);

    assert.ok(out, 'marker matching must succeed at the capped resolution');
    assert.equal(out.channels(), 1);
    assert.equal(markerOps.processing_dimensions.width, 1640);
    assert.ok(out.cols > 1400 && out.cols <= 1640, `unexpected warp width ${out.cols}`);
    assert.equal(pp.getSheetWidth(), 1640, 'marker must be sized against the effective width');

    out.delete();
    marker.delete();
    template.image_instance_ops.reset_all_save_img();
    ImageUtils.clear_cache();
    VFS.files.clear();
});

// ---------------------------------------------------------------------------
// P2.1 - one corrupt photo must not abort the batch
// ---------------------------------------------------------------------------
await check('P2.1 process_dir isolates a corrupt photo and keeps grading', async () => {
    VFS.files.clear();
    ImageUtils.clear_cache();

    const templateJson = {
        pageDimensions: [666, 820],
        bubbleDimensions: [8, 8],
        preProcessors: [],
        fieldBlocks: {
            MCQ1: {
                fieldType: 'QTYPE_MCQ4',
                origin: [200, 200],
                fieldLabels: ['q1..5'],
                bubblesGap: 20,
                labelsGap: 30
            }
        }
    };
    VFS.files.set('inputs/template.json', JSON.stringify(templateJson));

    const makeSheet = () => {
        const sheet = new cv.Mat(820, 666, cv.CV_8UC4, new cv.Scalar(255, 255, 255, 255));
        cv.rectangle(sheet, new cv.Point(200, 200), new cv.Point(208, 208), new cv.Scalar(30, 30, 30, 255), -1);
        return sheet;
    };

    const s1 = makeSheet();
    const s2 = makeSheet();
    VFS.files.set('inputs/sheet1.jpg', matToFakeBlob(s1));
    VFS.files.set('inputs/sheet2.jpg', matToFakeBlob(s2));
    // No width/height/data -> the createImageBitmap shim throws
    VFS.files.set('inputs/bad.jpg', { corrupt: true });

    const out = await process_dir('inputs', 'inputs', {
        output_dir: 'outputs',
        setLayout: false,
        includeOutputImages: false
    });

    assert.ok(Array.isArray(out), 'process_dir must return a result list');
    assert.equal(out.length, 3, `expected 3 results, got ${out.length}`);
    assert.equal(out.filter((r) => r.error).length, 1, 'exactly the corrupt photo must fail');
    assert.equal(out.filter((r) => r.response).length, 2, 'the two good sheets must still be graded');

    const csvs = [...VFS.files.keys()]
        .filter((k) => k.endsWith('.csv'))
        .map((k) => ({ path: k, text: String(VFS.files.get(k)) }));

    const resultsText = csvs.find((c) => c.text.includes('sheet1.jpg'))?.text;
    const errorsText = csvs.find((c) => c.text.includes('bad.jpg'))?.text;

    assert.ok(resultsText, 'a Results CSV must list the graded sheets');
    assert.ok(errorsText, 'an Errors CSV must list the corrupt sheet');
    assert.ok(resultsText.includes('sheet2.jpg'), 'both good sheets in Results');

    s1.delete();
    s2.delete();
    VFS.files.clear();
    ImageUtils.clear_cache();
});

// ---------------------------------------------------------------------------
// P2.3 - integral-image bubble sampling
// ---------------------------------------------------------------------------
await check('P2.3 integral rectangle means match cv.mean exactly', () => {
    const img = new cv.Mat(233, 317, cv.CV_8UC1);
    for (let i = 0; i < img.data.length; i++) img.data[i] = (i * 37 + (i % 13) * 11) & 0xff;

    const sum = new cv.Mat();
    cv.integral(img, sum, cv.CV_32S);
    const sd = sum.data32S;
    const stride = img.cols + 1;

    let maxErr = 0;
    for (let t = 0; t < 200; t++) {
        const w = 3 + (t % 17);
        const h = 3 + ((t * 7) % 19);
        const x = (t * 13) % (img.cols - w);
        const y = (t * 29) % (img.rows - h);

        const roi = img.roi(new cv.Rect(x, y, w, h));
        const mean = cv.mean(roi)[0];
        roi.delete();

        const s = sd[(y + h) * stride + (x + w)] - sd[y * stride + (x + w)]
                - sd[(y + h) * stride + x] + sd[y * stride + x];
        maxErr = Math.max(maxErr, Math.abs(mean - s / (w * h)));
    }

    img.delete();
    sum.delete();
    assert.ok(maxErr < 1e-9, `integral lookup differs from cv.mean by ${maxErr}`);
});

// ---------------------------------------------------------------------------
// P2.4 - projection auto-alignment
// ---------------------------------------------------------------------------
await check('P2.4 auto-align tracks the guide-line shift without oscillating', () => {
    const cfg = structuredClone(CONFIG_DEFAULTS);
    cfg.alignment_params.auto_align = true;
    cfg.alignment_params.match_col = 5;
    cfg.alignment_params.max_steps = 20;
    cfg.alignment_params.stride = 1;
    cfg.alignment_params.thickness = 2;

    const ao = new ImageInstanceOps(cfg);

    // Runs the real pipeline for a given printed guide-line offset and
    // returns the shift the alignment settled on.
    const detect = (offset) => {
        const template = new Template({
            pageDimensions: [666, 820],
            bubbleDimensions: [8, 8],
            preProcessors: [],
            fieldBlocks: {
                B1: { fieldType: 'QTYPE_MCQ4', origin: [100, 100], fieldLabels: ['q1'], bubblesGap: 20, labelsGap: 30 }
            }
        }, cfg);

        const block = template.field_blocks[0];
        const [sX, sY] = block.origin;
        const [dX, dY] = block.dimensions;

        const sheet = new cv.Mat(820, 666, cv.CV_8UC4, new cv.Scalar(255, 255, 255, 255));
        for (const x of [sX + offset, sX + dX + offset]) {
            cv.rectangle(sheet,
                new cv.Point(x - 2, sY - 20), new cv.Point(x + 3, sY + dY + 20),
                new cv.Scalar(0, 0, 0, 255), -1);
        }

        const gray = ImageUtils.to_gray(sheet);
        const result = ao.read_omr_response(template, gray, 'align.jpg', null, false);
        const shift = block.shift;

        if (result.final_marked) result.final_marked.delete();
        gray.delete();
        sheet.delete();
        return shift;
    };

    const base = detect(7);
    const moved = detect(17);
    const repeat = detect(7);

    // Deterministic: no ping-pong between two competing strips.
    assert.equal(repeat, base, 'the same input must settle on the same shift');
    // Offset-invariant: moving the printed lines by 10 px moves the lock by 10.
    assert.ok(
        Math.abs((moved - base) - 10) <= 1,
        `a 10 px move must produce a 10 px shift change (base=${base}, moved=${moved})`
    );
    assert.ok(Math.abs(base) <= cfg.alignment_params.max_steps, 'shift must stay bounded');
});

// ---------------------------------------------------------------------------
// P2.5 - marker search speed and sub-pixel precision
// ---------------------------------------------------------------------------
await check('P2.5 corner/pyramid search is materially faster than the old full sweep', async () => {
    const W = 1640;
    const H = 1230;
    const MARK = 82;

    const marker = new cv.Mat(240, 240, cv.CV_8UC4, new cv.Scalar(255, 255, 255, 255));
    drawMarker(marker, 0, 0, 240, 6);
    const sheet = new cv.Mat(H, W, cv.CV_8UC4, new cv.Scalar(255, 255, 255, 255));
    for (const [x, y] of [[20, 20], [W - MARK - 20, 20], [20, H - MARK - 20], [W - MARK - 20, H - MARK - 20]]) {
        drawMarker(sheet, x, y, MARK, MARK / 40);
    }

    VFS.files.clear();
    VFS.files.set('inputs/omr_marker.jpg', matToFakeBlob(marker));

    const cfg = structuredClone(CONFIG_DEFAULTS);
    const benchOps = new ImageInstanceOps(cfg);
    benchOps.processing_dimensions = { width: W, height: H };
    const pp = new CropOnMarkers({ relativePath: 'omr_marker.jpg', sheetToMarkerWidthRatio: 20 }, 'inputs', benchOps);
    await pp.ensureMarkerLoaded();

    // Build the same eroded-subtract image apply_filter matches against
    const gray = ImageUtils.to_gray(sheet);
    const blurred = new cv.Mat();
    cv.GaussianBlur(gray, blurred, new cv.Size(3, 3), 0);
    gray.delete();
    const norm = ImageUtils.normalize_util(blurred);
    blurred.delete();
    const kernel = cv.Mat.ones(5, 5, cv.CV_8U);
    const eroded = new cv.Mat();
    cv.erode(norm, eroded, kernel, new cv.Point(-1, -1), 2);
    const subtracted = new cv.Mat();
    cv.subtract(norm, eroded, subtracted);
    const sub = new cv.Mat();
    cv.normalize(subtracted, sub, 0, 255, cv.NORM_MINMAX, -1);
    norm.delete(); eroded.delete(); subtracted.delete(); kernel.delete();

    const timeOf = (fn) => {
        let best = Infinity;
        for (let r = 0; r < 2; r++) {
            const t0 = performance.now();
            fn();
            best = Math.min(best, performance.now() - t0);
        }
        return best;
    };

    // Pre-P2.5 algorithm: 10 full-frame scale probes + 4 quadrant matches
    const oldTime = timeOf(() => {
        const descent = (pp.markerRescaleRange[1] - pp.markerRescaleRange[0]) / pp.markerRescaleSteps;
        let bestScale = null;
        let bestT = 0;
        for (let r0 = pp.markerRescaleRange[1]; r0 > pp.markerRescaleRange[0]; r0 -= descent) {
            const s = r0 / 100;
            const th = Math.floor(pp.markerMat.rows * s);
            if (th > sub.rows || th < 10) continue;
            const tpl = ImageUtils.resize_util_h(pp.markerMat, th);
            const res = new cv.Mat();
            cv.matchTemplate(sub, tpl, res, cv.TM_CCOEFF_NORMED);
            const m = cv.minMaxLoc(res).maxVal;
            if (m > bestT) { bestT = m; bestScale = s; }
            res.delete(); tpl.delete();
        }
        const mw = Math.floor(sub.cols / 2);
        const mh = Math.floor(sub.rows / 2);
        const quads = [[0, 0, mw, mh], [mw, 0, sub.cols - mw, mh], [0, mh, mw, sub.rows - mh], [mw, mh, sub.cols - mw, sub.rows - mh]];
        const tpl = ImageUtils.resize_util_h(pp.markerMat, Math.floor(pp.markerMat.rows * bestScale));
        for (const [x, y, w, h] of quads) {
            const q = sub.roi(new cv.Rect(x, y, w, h));
            const res = new cv.Mat();
            cv.matchTemplate(q, tpl, res, cv.TM_CCOEFF_NORMED);
            cv.minMaxLoc(res);
            q.delete(); res.delete();
        }
        tpl.delete();
    });

    // P2.5 algorithm: coarse half-res sweep + 3 refinements + 4 corner matches
    const newTime = timeOf(() => {
        const c = pp.estimateScale(sub);
        pp.refineScale(sub, c.bestScale, c.cornerBest);
        const optimal = ImageUtils.resize_util_h(pp.markerMat, Math.floor(pp.markerMat.rows * c.bestScale));
        for (let k = 0; k < 4; k++) {
            const cr = pp.cornerRect(k, sub.cols, sub.rows);
            const q = sub.roi(new cv.Rect(cr.x, cr.y, cr.w, cr.h));
            const res = new cv.Mat();
            cv.matchTemplate(q, optimal, res, cv.TM_CCOEFF_NORMED);
            cv.minMaxLoc(res);
            q.delete(); res.delete();
        }
        optimal.delete();
    });

    console.log(`      marker search: old=${oldTime.toFixed(1)}ms new=${newTime.toFixed(1)}ms (${(oldTime / newTime).toFixed(2)}x)`);
    assert.ok(oldTime / newTime >= 1.5, `expected a material speedup, got ${(oldTime / newTime).toFixed(2)}x`);

    const peak = CropOnMarkers.subPixelPeak({ data32F: new Float32Array([0.1, 0.4, 1.0, 0.4, 0.1]), cols: 5, rows: 1 },
        { x: 2, y: 0 });
    assert.ok(Math.abs(peak.dx) < 1e-6, 'a symmetric peak has zero sub-pixel offset');
    const offPeak = CropOnMarkers.subPixelPeak({ data32F: new Float32Array([0.2, 1.0, 0.5, 0, 0]), cols: 5, rows: 1 },
        { x: 1, y: 0 });
    assert.ok(offPeak.dx > 0 && offPeak.dx <= 0.5, `expected a positive sub-pixel offset, got ${offPeak.dx}`);

    sub.delete();
    sheet.delete();
    marker.delete();
    VFS.files.clear();
    ImageUtils.clear_cache();
});

// ---------------------------------------------------------------------------
// P2.6 - CropPage must accept an open (U-shaped) page border
// ---------------------------------------------------------------------------
await check('P2.6 CropPage detects a page border and an open U-shaped border', async () => {
    const cfg = structuredClone(CONFIG_DEFAULTS);
    const makeTemplate = () => new Template({
        pageDimensions: [666, 820],
        bubbleDimensions: [8, 8],
        preProcessors: [{ name: 'CropPage', options: { morphKernel: [5, 5] } }],
        fieldBlocks: {
            B1: { fieldType: 'QTYPE_MCQ4', origin: [200, 400], fieldLabels: ['q1'], bubblesGap: 20, labelsGap: 30 }
        }
    }, cfg);

    const closedTemplate = makeTemplate();
    const closed = new cv.Mat(820, 666, cv.CV_8UC4, new cv.Scalar(255, 255, 255, 255));
    cv.rectangle(closed, new cv.Point(40, 40), new cv.Point(620, 780), new cv.Scalar(0, 0, 0, 255), 8);

    const closedOut = await closedTemplate.image_instance_ops.apply_preprocessors('closed.jpg', closed, closedTemplate);
    assert.ok(closedOut, 'closed border must be detected');
    assert.ok(closedOut.cols < 640 && closedOut.rows < 800, `closed border warp too large: ${closedOut.cols}x${closedOut.rows}`);
    closedOut.delete();

    // Open border: the bottom stroke is missing, so the contour encloses only
    // the thin stroke band while its bounding box / convex hull is the page.
    const openTemplate = makeTemplate();
    const open = new cv.Mat(820, 666, cv.CV_8UC4, new cv.Scalar(255, 255, 255, 255));
    cv.line(open, new cv.Point(40, 40), new cv.Point(620, 40), new cv.Scalar(0, 0, 0, 255), 8);
    cv.line(open, new cv.Point(40, 40), new cv.Point(40, 780), new cv.Scalar(0, 0, 0, 255), 8);
    cv.line(open, new cv.Point(620, 40), new cv.Point(620, 780), new cv.Scalar(0, 0, 0, 255), 8);

    // NOTE: apply_preprocessors takes ownership of the input Mat, so `open`
    // must not be deleted here (nor `closed` above).
    const openOut = await openTemplate.image_instance_ops.apply_preprocessors('open.jpg', open, openTemplate);
    assert.ok(openOut, 'open border must not throw');
    assert.ok(openOut.cols < 640 && openOut.rows < 800, `open border not detected: ${openOut.cols}x${openOut.rows}`);
    openOut.delete();
});

// ---------------------------------------------------------------------------
// P2.7 - lazy overlay and cached gamma LUTs
// ---------------------------------------------------------------------------
await check('P2.7 needMarkedImage=false skips the overlay but keeps the response', () => {
    const cfg = structuredClone(CONFIG_DEFAULTS);
    const lazyOps = new ImageInstanceOps(cfg);
    const template = new Template({
        pageDimensions: [666, 820],
        bubbleDimensions: [8, 8],
        preProcessors: [],
        fieldBlocks: {
            MCQ1: { fieldType: 'QTYPE_MCQ4', origin: [200, 200], fieldLabels: ['q1..5'], bubblesGap: 20, labelsGap: 30 }
        }
    }, cfg);

    const sheet = new cv.Mat(820, 666, cv.CV_8UC4, new cv.Scalar(255, 255, 255, 255));
    cv.rectangle(sheet, new cv.Point(200, 200), new cv.Point(208, 208), new cv.Scalar(30, 30, 30, 255), -1);
    const gray = ImageUtils.to_gray(sheet);

    const withOverlay = lazyOps.read_omr_response(template, gray, 'a.jpg', null, true);
    const withoutOverlay = lazyOps.read_omr_response(template, gray, 'b.jpg', null, false);

    assert.deepEqual(withoutOverlay.response_dict, withOverlay.response_dict, 'responses must be identical');
    assert.equal(withoutOverlay.final_marked, null, 'no overlay Mat may be allocated');
    assert.equal(withOverlay.final_marked.channels(), 3);

    withOverlay.final_marked.delete();
    gray.delete();
    sheet.delete();
});

await check('P2.7 gamma LUTs are cached per gamma and stay exact', () => {
    ImageUtils._gammaCache.clear();

    const img = new cv.Mat(4, 4, cv.CV_8UC1, new cv.Scalar(128));
    for (const g of [0.7, 1.0, 0.7, 1.4]) {
        const out = ImageUtils.adjust_gamma(img, g);
        const expected = Math.min(255, Math.max(0, Math.pow(128 / 255, 1 / g) * 255));
        assert.ok(Math.abs(out.data[0] - expected) <= 1, `gamma ${g}: got ${out.data[0]}, expected ${expected}`);
        out.delete();
    }

    assert.equal(ImageUtils._gammaCache.size, 3, 'one LUT per distinct gamma');
    assert.equal(ImageUtils._gammaCache.get('0.7').length, 256);
    img.delete();
});

// ---------------------------------------------------------------------------
// Heap must stay flat across the whole phase-2 pipeline
// ---------------------------------------------------------------------------
await check('P2.1/P2.2 repeated full sheets do not grow the WASM heap', async () => {
    VFS.files.clear();
    ImageUtils.clear_cache();

    const loopConfig = structuredClone(CONFIG_DEFAULTS);
    loopConfig.alignment_params.auto_align = true;
    const loopOps = new ImageInstanceOps(loopConfig);

    const template = new Template({
        pageDimensions: [666, 820],
        bubbleDimensions: [8, 8],
        preProcessors: [],
        fieldBlocks: {
            MCQ1: {
                fieldType: 'QTYPE_MCQ4',
                origin: [200, 200],
                fieldLabels: ['q1..5'],
                bubblesGap: 20,
                labelsGap: 30
            }
        }
    }, loopConfig);

    let baseline = 0;
    for (let i = 0; i < 20; i++) {
        const sheet = new cv.Mat(820, 666, cv.CV_8UC4, new cv.Scalar(255, 255, 255, 255));
        cv.rectangle(sheet, new cv.Point(200, 200), new cv.Point(208, 208), new cv.Scalar(30, 30, 30, 255), -1);
        const blob = matToFakeBlob(sheet);
        sheet.delete();

        const inOmr = await ImageUtils.decode_to_gray_mat(blob, 2400);
        const processed = await loopOps.apply_preprocessors('sheet.jpg', inOmr, template);
        const result = loopOps.read_omr_response(template, processed, `sheet-${i}.jpg`);
        result.final_marked.delete();
        processed.delete();
        loopOps.reset_all_save_img();

        if (i === 2) baseline = cv.HEAPU8.buffer.byteLength;
    }

    const finalHeap = cv.HEAPU8.buffer.byteLength;
    assert.equal(finalHeap, baseline, `WASM heap grew by ${finalHeap - baseline} bytes between sheet 2 and sheet 20`);
});

console.log(results.join('\n'));
console.log(`\n${results.filter((r) => r.startsWith('PASS')).length}/${results.length} checks passed`);

VFS.files.clear();
ImageUtils.clear_cache();

// The Emscripten runtime keeps timers alive; exit explicitly.
process.exit(process.exitCode || 0);
