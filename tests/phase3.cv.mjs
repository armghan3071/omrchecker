/**
 * tests/phase3.cv.mjs
 * Integration checks for P3.1 / P3.3 / P3.4 / P3.6 that need a real OpenCV runtime.
 * Run with: node tests/phase3.cv.mjs
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

// ---------------------------------------------------------------------------
// Browser shims (same contract as phase2.cv.mjs)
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
const { EvaluationConfig } = await import('../src/evaluation.js');
const { CropPage } = await import('../src/processors/CropPage.js');
const { FeatureBasedAlignment } = await import('../src/processors/FeatureBasedAlignment.js');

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

/** ImageUtils.decode_to_gray_mat always reads RGBA bytes from the bitmap. */
function matToRgbaBlob(mat) {
    const rgba = new cv.Mat();
    if (mat.channels() === 1) cv.cvtColor(mat, rgba, cv.COLOR_GRAY2RGBA);
    else mat.copyTo(rgba);
    const blob = matToFakeBlob(rgba);
    rgba.delete();
    return blob;
}

function rectMean(mat, x, y, w, h) {
    const roi = mat.roi(new cv.Rect(x, y, w, h));
    const m = cv.mean(roi)[0];
    roi.delete();
    return m;
}

const makeConfig = (overrides = {}) => {
    const cfg = structuredClone(CONFIG_DEFAULTS);
    Object.assign(cfg.threshold_params, overrides);
    return cfg;
};

// ---------------------------------------------------------------------------
// P3.1 - flat-field illumination normalization
// ---------------------------------------------------------------------------
await check('P3.1 normalize_illumination flattens a strong paper gradient', async () => {
    const w = 400;
    const h = 240;
    const gray = new cv.Mat(h, w, cv.CV_8UC1);
    const data = gray.data;
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            // Bright on the left, 55% darker on the right
            const gain = 1 - 0.45 * (x / (w - 1));
            data[y * w + x] = Math.round(230 * gain);
        }
    }
    // Two identical "pencil marks" at both ends
    cv.rectangle(gray, new cv.Point(20, 100), new cv.Point(38, 118), new cv.Scalar(70), -1);
    cv.rectangle(gray, new cv.Point(330, 100), new cv.Point(348, 118), new cv.Scalar(Math.round(70 * 0.55)), -1);

    const flat = ImageUtils.normalize_illumination(gray, 16, 16, 0);
    assert.ok(flat, 'normalize_illumination must return a Mat');
    assert.equal(flat.channels(), 1);

    try {
        const paperL = rectMean(gray, 60, 40, 40, 40);
        const paperR = rectMean(gray, 300, 40, 40, 40);
        const flatPaperL = rectMean(flat, 60, 40, 40, 40);
        const flatPaperR = rectMean(flat, 300, 40, 40, 40);

        assert.ok(paperL - paperR > 60, `test image must be strongly uneven (${paperL - paperR})`);
        assert.ok(Math.abs(flatPaperL - flatPaperR) < 12,
            `paper must be flattened: ${flatPaperL.toFixed(1)} vs ${flatPaperR.toFixed(1)}`);
        assert.ok(flatPaperL > 210 && flatPaperR > 210, 'flattened paper must stay bright');

        const markL = rectMean(flat, 24, 104, 12, 12);
        const markR = rectMean(flat, 334, 104, 12, 12);
        assert.ok(Math.abs(markL - markR) < 20, `marks must normalize alike (${markL} vs ${markR})`);
        assert.ok(markL < 120, `marks must stay dark (${markL})`);
    } finally {
        flat.delete();
        gray.delete();
    }
});

await check('P3.1 a hand shadow no longer creates false marks', async () => {
    const buildTemplate = (cfg) => new Template({
        pageDimensions: [666, 820],
        bubbleDimensions: [8, 8],
        preProcessors: [],
        fieldBlocks: {
            L: { fieldType: 'QTYPE_MCQ4', origin: [120, 120], fieldLabels: ['q1..2'], bubblesGap: 20, labelsGap: 30 },
            R: { fieldType: 'QTYPE_MCQ4', origin: [480, 120], fieldLabels: ['q3..4'], bubblesGap: 20, labelsGap: 30 }
        }
    }, cfg);

    const makeSheet = () => {
        const sheet = new cv.Mat(820, 666, cv.CV_8UC1, new cv.Scalar(235));
        // q1 = A, a faint but real pencil mark
        cv.rectangle(sheet, new cv.Point(120, 120), new cv.Point(128, 128), new cv.Scalar(130), -1);
        // Right-hand side sits in a hand shadow (paper darker than the mark)
        cv.rectangle(sheet, new cv.Point(340, 0), new cv.Point(665, 819), new cv.Scalar(110), -1);
        return sheet;
    };

    const readWith = (cfg) => {
        // Isolate P3.1: the hard shadow edge would otherwise be read as a
        // guide line by the auto-align pass.
        cfg.alignment_params.auto_align = false;
        const template = buildTemplate(cfg);
        const ops = template.image_instance_ops;
        const sheet = makeSheet();
        const res = ops.read_omr_response(template, sheet, 'shadow.jpg', null, false);
        sheet.delete();
        ops.reset_all_save_img();
        return res.response_dict;
    };

    const off = readWith(makeConfig({ illumination_normalization: false }));
    const on = readWith(makeConfig({ illumination_normalization: true }));

    assert.equal(off.q1, 'A', `the real mark must be found either way: ${JSON.stringify(off)}`);
    assert.notEqual(off.q3, '', 'without normalization the shadow fakes a mark (regression baseline)');

    assert.equal(on.q1, 'A', 'normalization must keep the real mark');
    assert.equal(on.q3, '', 'shadow region must not register a mark');
    assert.equal(on.q4, '', 'shadow region must not register a mark');
});

// ---------------------------------------------------------------------------
// P3.3 - slanted page crop
// ---------------------------------------------------------------------------
await check('P3.3 CropPage crops a slanted page without collapsing it', async () => {
    const cfg = makeConfig();
    const pageW = 600;
    const pageH = 800;
    const canvas = new cv.Mat(1000, 800, cv.CV_8UC1, new cv.Scalar(60));
    // Page with a black border
    cv.rectangle(canvas, new cv.Point(100, 100), new cv.Point(700, 900), new cv.Scalar(250), -1);
    cv.rectangle(canvas, new cv.Point(100, 100), new cv.Point(700, 900), new cv.Scalar(10), 6);

    // Slight perspective: the right edge is 40px shorter than the left one
    const src = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, 800, 0, 800, 1000, 0, 1000]);
    const dst = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, 800, 40, 800, 960, 0, 1000]);
    const M = cv.getPerspectiveTransform(src, dst);
    const slanted = new cv.Mat();
    cv.warpPerspective(canvas, slanted, M, new cv.Size(800, 1000), cv.INTER_LINEAR, cv.BORDER_REPLICATE);

    const template = new Template({
        pageDimensions: [pageW, pageH],
        bubbleDimensions: [8, 8],
        preProcessors: [{ name: 'CropPage', options: { morphKernel: [5, 5] } }],
        fieldBlocks: { B: { fieldType: 'QTYPE_MCQ4', origin: [200, 200], fieldLabels: ['q1'], bubblesGap: 20, labelsGap: 30 } }
    }, cfg);
    const pp = template.pre_processors[0];

    const cropped = await pp.apply_filter(slanted, 'slanted.jpg');
    assert.ok(cropped, 'CropPage must find the slanted page');
    try {
        assert.ok(cropped.channels() === 1);
        assert.ok(Math.abs(cropped.cols - pageW) < pageW * 0.12, `width ${cropped.cols} != ~${pageW}`);
        assert.ok(Math.abs(cropped.rows - pageH) < pageH * 0.12, `height ${cropped.rows} != ~${pageH}`);
        const paper = rectMean(cropped, Math.floor(cropped.cols / 2) - 40, Math.floor(cropped.rows / 2) - 40, 80, 80);
        assert.ok(paper > 200, `crop must contain the bright page (mean ${paper.toFixed(1)})`);
    } finally {
        cropped.delete();
        src.delete(); dst.delete(); M.delete(); slanted.delete(); canvas.delete();
        template.image_instance_ops.reset_all_save_img();
    }
});

await check('P3.3 CropPage skips the identity warp when the page fills the frame', async () => {
    const cfg = makeConfig();
    const template = new Template({
        pageDimensions: [600, 800],
        bubbleDimensions: [8, 8],
        preProcessors: [],
        fieldBlocks: { B: { fieldType: 'QTYPE_MCQ4', origin: [200, 200], fieldLabels: ['q1'], bubblesGap: 20, labelsGap: 30 } }
    }, cfg);

    const pp = new CropPage({ morphKernel: [5, 5] }, 'inputs', template.image_instance_ops);
    assert.equal(CropPage.isFullFrameQuad(
        [{ x: 0, y: 0 }, { x: 640, y: 0 }, { x: 640, y: 820 }, { x: 0, y: 820 }], 640, 820
    ), true);
    assert.equal(CropPage.isFullFrameQuad(
        [{ x: 30, y: 30 }, { x: 640, y: 0 }, { x: 640, y: 820 }, { x: 0, y: 820 }], 640, 820
    ), false);
    assert.ok(pp);
    template.image_instance_ops.reset_all_save_img();
});

// ---------------------------------------------------------------------------
// P3.4 - ORB + Lowe ratio alignment
// ---------------------------------------------------------------------------
function textured(w, h) {
    const m = new cv.Mat(h, w, cv.CV_8UC1, new cv.Scalar(240));
    let seed = 987654321;
    const rnd = () => {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        return seed / 0x7fffffff;
    };
    for (let i = 0; i < 180; i++) {
        const x = Math.floor(rnd() * (w - 40)) + 12;
        const y = Math.floor(rnd() * (h - 40)) + 12;
        const r = 3 + Math.floor(rnd() * 6);
        cv.circle(m, new cv.Point(x, y), r, new cv.Scalar(rnd() > 0.5 ? 40 : 95), -1);
    }
    for (let i = 0; i < 14; i++) {
        const x = Math.floor(rnd() * (w - 80)) + 12;
        const y = Math.floor(rnd() * (h - 60)) + 12;
        cv.rectangle(m, new cv.Point(x, y), new cv.Point(x + 34, y + 22), new cv.Scalar(130), -1);
    }
    return m;
}

function meanAbsDiff(a, b) {
    const diff = new cv.Mat();
    cv.absdiff(a, b, diff);
    const v = cv.mean(diff)[0];
    diff.delete();
    return v;
}

await check('P3.4 feature alignment recovers a shifted scan', async () => {
    const cfg = makeConfig();
    const template = new Template({
        pageDimensions: [666, 820],
        bubbleDimensions: [8, 8],
        preProcessors: [{
            name: 'FeatureBasedAlignment',
            options: { reference: 'ref.png', maxFeatures: 800 }
        }],
        fieldBlocks: { B: { fieldType: 'QTYPE_MCQ4', origin: [200, 200], fieldLabels: ['q1'], bubblesGap: 20, labelsGap: 30 } }
    }, cfg);

    const ref = textured(666, 820);
    VFS.files.clear();
    VFS.files.set('ref.png', matToRgbaBlob(ref));

    const input = new cv.Mat();
    const M = cv.matFromArray(2, 3, cv.CV_64FC1, [1, 0, 7, 0, 1, 9]);
    cv.warpAffine(ref, input, M, new cv.Size(666, 820), cv.INTER_LINEAR, cv.BORDER_REPLICATE);

    const pp = template.pre_processors[0];
    const aligned = await pp.apply_filter(input, 'shifted.jpg');
    assert.ok(aligned, 'alignment must produce a Mat for a shifted scan');
    try {
        const before = meanAbsDiff(input, pp.refImg);
        const after = meanAbsDiff(aligned, pp.refImg);
        assert.ok(before > 1.5, `the test input must actually be misaligned (diff ${before.toFixed(2)})`);
        assert.ok(after < before * 0.5,
            `alignment must cut the error: before ${before.toFixed(2)}, after ${after.toFixed(2)}`);
    } finally {
        aligned.delete();
    }

    // The 2D affine path must exist and stay usable
    const template2d = new Template({
        pageDimensions: [666, 820],
        bubbleDimensions: [8, 8],
        preProcessors: [{
            name: 'FeatureBasedAlignment',
            options: { reference: 'ref.png', maxFeatures: 800, '2d': true }
        }],
        fieldBlocks: { B: { fieldType: 'QTYPE_MCQ4', origin: [200, 200], fieldLabels: ['q1'], bubblesGap: 20, labelsGap: 30 } }
    }, cfg);
    const aligned2d = await template2d.pre_processors[0].apply_filter(input.clone(), 'shifted2d.jpg');
    assert.ok(aligned2d, '2D affine alignment must succeed');
    aligned2d.delete();

    input.delete();
    M.delete();
    ref.delete();
    template.image_instance_ops.reset_all_save_img();
    template2d.image_instance_ops.reset_all_save_img();
    ImageUtils.clear_cache();
});

await check('P3.4 feature alignment rejects a blank scan instead of warping garbage', async () => {
    const cfg = makeConfig();
    const template = new Template({
        pageDimensions: [666, 820],
        bubbleDimensions: [8, 8],
        preProcessors: [{
            name: 'FeatureBasedAlignment',
            options: { reference: 'blank.png' }
        }],
        fieldBlocks: { B: { fieldType: 'QTYPE_MCQ4', origin: [200, 200], fieldLabels: ['q1'], bubblesGap: 20, labelsGap: 30 } }
    }, cfg);

    const ref = textured(666, 820);
    VFS.files.clear();
    VFS.files.set('blank.png', matToRgbaBlob(ref));

    const blank = new cv.Mat(820, 666, cv.CV_8UC1, new cv.Scalar(255));
    const out = await template.pre_processors[0].apply_filter(blank, 'blank.jpg');
    assert.equal(out, null, 'a blank scan has no descriptors and must be rejected');
    blank.delete();
    ref.delete();
    template.image_instance_ops.reset_all_save_img();
    ImageUtils.clear_cache();
});

// ---------------------------------------------------------------------------
// P3.6 - answer key extracted from a scanned master sheet
// ---------------------------------------------------------------------------
await check('P3.6 answer_key_image_path builds the key from a scan', async () => {
    VFS.files.clear();
    ImageUtils.clear_cache();

    const cfg = makeConfig();
    const template = new Template({
        pageDimensions: [666, 820],
        bubbleDimensions: [8, 8],
        outputColumns: ['q1', 'q2', 'q3'],
        preProcessors: [],
        fieldBlocks: {
            B: { fieldType: 'QTYPE_MCQ4', origin: [200, 200], fieldLabels: ['q1..3'], bubblesGap: 20, labelsGap: 30 }
        }
    }, cfg);

    const key = new cv.Mat(820, 666, cv.CV_8UC1, new cv.Scalar(250));
    const fill = (x, y) => cv.rectangle(key, new cv.Point(x, y), new cv.Point(x + 8, y + 8), new cv.Scalar(40), -1);
    fill(200, 200);      // q1 = A
    fill(220, 230);      // q2 = B
    fill(240, 260);      // q3 = C
    VFS.files.set('inputs/key.jpg', matToRgbaBlob(key));

    VFS.files.set('inputs/evaluation.json', JSON.stringify({
        source_type: 'csv',
        options: {
            answer_key_csv_path: 'missing.csv',
            answer_key_image_path: 'key.jpg',
            questions_in_order: ['q1', 'q2', 'q3']
        },
        marking_schemes: { DEFAULT: { correct: 1, incorrect: 0, unmarked: 0 } }
    }));

    const ec = await EvaluationConfig.create('inputs', 'inputs/evaluation.json', template, cfg);
    assert.deepEqual(ec.questionsInOrder, ['q1', 'q2', 'q3'], 'the scan must supply the key');
    assert.equal(ec.questionToMatcher.q1.getVerdictMarking('A').score, 1);
    assert.equal(ec.questionToMatcher.q2.getVerdictMarking('B').score, 1);
    assert.equal(ec.questionToMatcher.q3.getVerdictMarking('C').score, 1);
    assert.equal(ec.questionToMatcher.q1.getVerdictMarking('D').score, 0);
    assert.ok(ec.excludeFiles.includes('key.jpg'), 'the key scan must never be graded');

    key.delete();
    VFS.files.clear();
    ImageUtils.clear_cache();
    template.image_instance_ops.reset_all_save_img();
});

console.log(results.join('\n'));
console.log(`\n${results.filter((r) => r.startsWith('PASS')).length}/${results.length} checks passed`);

VFS.files.clear();
ImageUtils.clear_cache();

process.exit(process.exitCode || 0);
