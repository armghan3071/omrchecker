/**
 * tests/phase5.cv.mjs
 * Integration checks for P5.3 / P5.4 that need a real OpenCV runtime.
 * Run with: node tests/phase5.cv.mjs
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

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

const { ImageUtils } = await import('../src/utils/image.js');
const { VFS } = await import('../src/utils/file.js');
const { process_dir } = await import('../src/entry.js');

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

const rawBytes = (mat) => new Uint8Array(mat.data);

// ---------------------------------------------------------------------------
// P5.4 - output fallback (this process has no OffscreenCanvas)
// ---------------------------------------------------------------------------
await check('P5.4 matToBlob falls back to raw RGBA without OffscreenCanvas', async () => {
    assert.equal(typeof OffscreenCanvas, 'undefined', 'Node must not provide OffscreenCanvas');

    const mat = new cv.Mat(10, 20, cv.CV_8UC1, new cv.Scalar(200));
    try {
        const raw = await ImageUtils.matToBlob(mat, { maxWidth: 1280, maxHeight: 1280 });
        assert.equal(raw.__omrRaw, true);
        assert.equal(raw.width, 20);
        assert.equal(raw.height, 10);
        assert.equal(raw.channels, 4);
        assert.equal(raw.buffer.byteLength, 20 * 10 * 4);

        const rgba = new Uint8Array(raw.buffer);
        assert.equal(rgba[0], 200, 'R');
        assert.equal(rgba[1], 200, 'G');
        assert.equal(rgba[2], 200, 'B');
        assert.equal(rgba[3], 255, 'A');
    } finally {
        mat.delete();
    }
});

await check('P5.4 matToRawRGBA caps previews and keeps RGBA (not BGR) order', async () => {
    const red = new cv.Mat(4, 4, cv.CV_8UC3, new cv.Scalar(0, 0, 255)); // BGR red
    const wide = new cv.Mat(40, 200, cv.CV_8UC1, new cv.Scalar(90));
    try {
        const rawRed = ImageUtils.matToRawRGBA(red);
        const pixels = new Uint8Array(rawRed.buffer);
        assert.deepEqual([pixels[0], pixels[1], pixels[2], pixels[3]], [255, 0, 0, 255]);

        const capped = ImageUtils.matToRawRGBA(wide, { maxWidth: 100, maxHeight: 100 });
        assert.equal(capped.width, 100);
        assert.equal(capped.height, 20);
        assert.equal(capped.buffer.byteLength, 100 * 20 * 4);
    } finally {
        red.delete();
        wide.delete();
    }
});

// ---------------------------------------------------------------------------
// P5.4 - rawGray ingest (the legacy iOS path)
// ---------------------------------------------------------------------------
await check('P5.4 get_image_by_name rebuilds an exact Mat from rawGray', async () => {
    const source = new cv.Mat(3, 4, cv.CV_8UC1);
    try {
        for (let i = 0; i < source.data.length; i++) source.data[i] = i * 5;

        VFS.files.clear();
        VFS.files.set('inputs/raw.png', {
            rawGray: { width: 4, height: 3, buffer: rawBytes(source).slice().buffer }
        });

        const mat = await ImageUtils.get_image_by_name('inputs/raw.png');
        try {
            assert.ok(mat, 'rawGray must decode without any canvas');
            assert.equal(mat.channels(), 1);
            assert.equal(mat.cols, 4);
            assert.equal(mat.rows, 3);
            assert.deepEqual(Array.from(mat.data), Array.from(source.data));
        } finally {
            mat.delete();
        }
    } finally {
        source.delete();
        VFS.files.clear();
    }
});

await check('P5.4 a malformed rawGray payload is rejected, not half-read', async () => {
    VFS.files.clear();
    VFS.files.set('inputs/bad.png', { rawGray: { width: 4, height: 4, buffer: new ArrayBuffer(3) } });
    const mat = await ImageUtils.get_image_by_name('inputs/bad.png');
    assert.equal(mat, null, 'decode must fail cleanly');
    VFS.files.clear();
});

// ---------------------------------------------------------------------------
// P5.4 - grading parity: encoded blob path vs rawGray path
// ---------------------------------------------------------------------------
const W = 666;
const H = 820;

function drawMarker(target, x, y) {
    cv.rectangle(target, new cv.Point(x + 2, y + 2), new cv.Point(x + 37, y + 37), new cv.Scalar(0), 5);
}

function makeSheet() {
    const sheet = new cv.Mat(H, W, cv.CV_8UC1, new cv.Scalar(255));
    // Fiducials keep CropOnMarkers-independent pipelines stable.
    for (const [x, y] of [[10, 10], [W - 50, 10], [10, H - 50], [W - 50, H - 50]]) drawMarker(sheet, x, y);
    // q1 -> A at (200,200); q2 -> C at (260,320)
    cv.rectangle(sheet, new cv.Point(200, 200), new cv.Point(207, 207), new cv.Scalar(40), -1);
    cv.rectangle(sheet, new cv.Point(260, 320), new cv.Point(267, 327), new cv.Scalar(40), -1);
    return sheet;
}

const templateJson = {
    pageDimensions: [W, H],
    bubbleDimensions: [8, 8],
    preProcessors: [],
    fieldBlocks: {
        MCQ: {
            origin: [200, 200],
            bubblesGap: 60,
            labelsGap: 60,
            direction: 'vertical',
            bubbleValues: ['A', 'B', 'C', 'D'],
            fieldLabels: ['q1..2']
        }
    }
};

function seedTemplate() {
    VFS.files.set('inputs/template.json', JSON.stringify(templateJson));
}

await check('P5.4 a rawGray sheet grades exactly like a decoded image', async () => {
    const sheet = makeSheet();
    try {
        // --- Path A: normal decode through the canvas shim ---
        const data = new Uint8ClampedArray(W * H * 4);
        for (let i = 0; i < W * H; i++) {
            const v = sheet.data[i];
            const s = i * 4;
            data[s] = v; data[s + 1] = v; data[s + 2] = v; data[s + 3] = 255;
        }
        globalThis.createImageBitmap = async (src) => ({
            width: src.width,
            height: src.height,
            data: src.data,
            close() {}
        });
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
                    drawImage(bitmap, dx, dy, dw, dh) {
                        const w = Math.round(dw ?? bitmap.width);
                        const h = Math.round(dh ?? bitmap.height);
                        const out = new Uint8ClampedArray(w * h * 4);
                        for (let y = 0; y < h; y++) {
                            const sy = Math.min(bitmap.height - 1, Math.floor((y * bitmap.height) / h));
                            for (let x = 0; x < w; x++) {
                                const sx = Math.min(bitmap.width - 1, Math.floor((x * bitmap.width) / w));
                                const si = (sy * bitmap.width + sx) * 4;
                                const di = (y * w + x) * 4;
                                out[di] = bitmap.data[si];
                                out[di + 1] = bitmap.data[si + 1];
                                out[di + 2] = bitmap.data[si + 2];
                                out[di + 3] = bitmap.data[si + 3];
                            }
                        }
                        canvas._img = { width: w, height: h, data: out };
                    },
                    getImageData(x, y, w, h) {
                        const img = canvas._img;
                        const out = new Uint8ClampedArray(w * h * 4);
                        for (let row = 0; row < h; row++) {
                            const sy = y + row;
                            if (sy >= img.height) break;
                            out.set(
                                img.data.subarray((sy * img.width + x) * 4, (sy * img.width + x + w) * 4),
                                row * w * 4
                            );
                        }
                        return { width: w, height: h, data: out };
                    },
                    putImageData() {}
                };
            }
        };
        globalThis.ImageData = class ImageDataShim {
            constructor(pixels, w, h) { this.data = pixels; this.width = w; this.height = h; }
        };

        VFS.files.clear();
        VFS.dirs.clear();
        seedTemplate();
        VFS.files.set('inputs/sheet-a.png', { width: W, height: H, data });

        const decodedRun = await process_dir('inputs', 'inputs', { output_dir: 'outputs' });
        assert.equal(decodedRun.length, 1);
        assert.deepEqual(decodedRun[0].response, { q1: 'A', q2: 'C' });

        // --- Path B: main-thread pre-decode (no canvas in the "worker") ---
        delete globalThis.OffscreenCanvas;
        delete globalThis.createImageBitmap;

        VFS.files.clear();
        VFS.dirs.clear();
        seedTemplate();
        VFS.files.set('inputs/sheet-b.png', {
            rawGray: { width: W, height: H, buffer: rawBytes(sheet).slice().buffer }
        });

        const rawRun = await process_dir('inputs', 'inputs', {
            output_dir: 'outputs',
            quality: { 'sheet-b.png': { blurScore: 321, reasons: [], ok: true } }
        });
        assert.equal(rawRun.length, 1);
        assert.deepEqual(rawRun[0].response, decodedRun[0].response);
        assert.deepEqual(rawRun[0].quality, { blurScore: 321, reasons: [], ok: true });

        // The VFS entry is evicted after decoding (P4.5 still holds)
        assert.equal(VFS.files.has('inputs/sheet-b.png'), false);
    } finally {
        sheet.delete();
        delete globalThis.OffscreenCanvas;
        delete globalThis.createImageBitmap;
        VFS.files.clear();
    }
});

// ---------------------------------------------------------------------------
const passed = results.filter((line) => line.startsWith('PASS')).length;
console.log(`\n${passed}/${results.length} checks passed`);
if (passed !== results.length) process.exitCode = 1;
process.exit(process.exitCode || 0);
