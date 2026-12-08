/**
 * tests/phase5.smoke.mjs
 * Fast, dependency-free checks for P5.1-P5.4.
 * Run with: node tests/phase5.smoke.mjs
 */
import assert from 'node:assert/strict';

import {
    OMRCameraController,
    buildAdvancedConstraints,
    buildVideoConstraints,
    canvasToBlob,
    computeGuideRect,
    computePageAspect,
    isCameraSupported,
    isTorchSupported
} from '../src/capture/cameraController.js';
import {
    QUALITY_CODES,
    ShutterStabilityTrigger,
    assessFrameQuality,
    describeQuality,
    meanAbsFrameDiff,
    toLuma
} from '../src/capture/qualityGates.js';
import { OMRChecker } from '../app.mjs';
import { ImageUtils } from '../src/utils/image.js';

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

// ---------------------------------------------------------------------------
// Frame helpers
// ---------------------------------------------------------------------------
function frameFromLuma(luma, width, height) {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < luma.length; i++) {
        const v = luma[i];
        const s = i * 4;
        data[s] = v;
        data[s + 1] = v;
        data[s + 2] = v;
        data[s + 3] = 255;
    }
    return { data, width, height };
}

function sharpLuma(width = 320, height = 240, block = 8) {
    const luma = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const on = ((Math.floor(x / block) + Math.floor(y / block)) % 2) === 0;
            luma[y * width + x] = on ? 235 : 35;
        }
    }
    return luma;
}

function gradientLuma(width = 320, height = 240) {
    const luma = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            luma[y * width + x] = 120 + Math.round((60 * x) / width);
        }
    }
    return luma;
}

// ---------------------------------------------------------------------------
// P5.2 - camera constraints and viewfinder
// ---------------------------------------------------------------------------
await check('P5.2 rear-camera constraints target the 1x lens', async () => {
    const constraints = buildVideoConstraints();
    assert.equal(constraints.audio, false);
    assert.deepEqual(constraints.video.facingMode, { ideal: 'environment' });
    assert.equal(constraints.video.width.ideal, 1920);
    assert.equal(constraints.video.height.ideal, 1440);
    assert.ok(constraints.video.width.max >= 2560, 'must allow a high-res frame cap');
    assert.equal(constraints.video.deviceId, undefined);

    const pinned = buildVideoConstraints({ deviceId: 'cam-2', facingMode: 'user' });
    assert.deepEqual(pinned.video.deviceId, { exact: 'cam-2' });
    assert.equal(pinned.video.facingMode, undefined, 'deviceId replaces facingMode');
});

await check('P5.2 advanced constraints only use continuous modes the camera reports', async () => {
    const advanced = buildAdvancedConstraints({
        focusMode: ['manual', 'continuous'],
        exposureMode: ['manual'],
        whiteBalanceMode: ['continuous']
    });
    assert.deepEqual(advanced, { focusMode: 'continuous', whiteBalanceMode: 'continuous' });
    assert.deepEqual(buildAdvancedConstraints({}), {});
    assert.deepEqual(buildAdvancedConstraints({ focusMode: [] }), {});
});

await check('P5.2 torch support handles both capability shapes', async () => {
    assert.equal(isTorchSupported({ torch: true }), true);
    assert.equal(isTorchSupported({ torch: ['torch'] }), true);
    assert.equal(isTorchSupported({ torch: false }), false);
    assert.equal(isTorchSupported({}), false);
    assert.equal(isTorchSupported(undefined), false);
});

await check('P5.2 guide rect matches the page aspect and stays centred', async () => {
    const aspect = computePageAspect({ pageDimensions: [1640, 2332] });
    assert.ok(Math.abs(aspect - 1640 / 2332) < 1e-9);

    const rect = computeGuideRect(1920, 1440, aspect, { margin: 0.06 });
    assert.ok(rect.width > 0 && rect.height > 0);
    assert.ok(Math.abs(rect.width / rect.height - aspect) < 0.01, 'guide must keep the page aspect');
    assert.ok(rect.width <= 1920 * 0.89 && rect.height <= 1440 * 0.89, 'guide must respect the margin');
    assert.ok(Math.abs((rect.x + rect.width / 2) - 960) <= 1, 'horizontally centred');
    assert.ok(Math.abs((rect.y + rect.height / 2) - 720) <= 1, 'vertically centred');

    // A landscape guide inside a portrait video uses the full width.
    const wide = computeGuideRect(1080, 1920, 1.4, { margin: 0.05 });
    assert.ok(wide.width <= 1080 && wide.height <= 1920);
    assert.ok(Math.abs(wide.width / wide.height - 1.4) < 0.01);

    // Degenerate inputs never produce NaN.
    assert.deepEqual(computeGuideRect(0, 0, aspect), { x: 0, y: 0, width: 0, height: 0 });
    assert.equal(computePageAspect({}), null);
    assert.equal(computePageAspect({ pageDimensions: [0, 100] }), null);
});

await check('P5.2 controller starts, applies modes, captures and stops on hide', async () => {
    const applied = [];
    const track = {
        stopped: false,
        getCapabilities: () => ({
            focusMode: ['continuous'],
            exposureMode: ['continuous'],
            torch: true
        }),
        applyConstraints: async (constraints) => { applied.push(constraints); },
        stop() { this.stopped = true; }
    };
    const stream = {
        getVideoTracks: () => [track],
        getTracks: () => [track]
    };

    let seenConstraints = null;
    const mediaDevices = {
        getUserMedia: async (constraints) => {
            seenConstraints = constraints;
            return stream;
        }
    };

    const listeners = new Map();
    const documentStub = {
        visibilityState: 'visible',
        createElement: () => ({
            width: 0,
            height: 0,
            getContext: () => ({ drawImage() {} }),
            toBlob(callback) { callback({ kind: 'blob', size: 42, type: 'image/jpeg' }); }
        }),
        addEventListener: (type, handler) => listeners.set(type, handler),
        removeEventListener: (type) => listeners.delete(type)
    };

    const video = {
        videoWidth: 1280,
        videoHeight: 720,
        srcObject: null,
        playsInline: false,
        muted: false,
        autoplay: false,
        attrs: {},
        setAttribute(name, value) { this.attrs[name] = value; },
        play: async () => {}
    };

    const controller = new OMRCameraController({
        video,
        mediaDevices,
        visibilityTarget: documentStub,
        template: { pageDimensions: [1640, 2332] }
    });

    assert.equal(controller.active, false);
    const returned = await controller.start();
    assert.equal(returned, stream);
    assert.equal(controller.active, true);
    assert.equal(seenConstraints.audio, false);
    assert.equal(seenConstraints.video.facingMode.ideal, 'environment');

    // playsinline+muted are mandatory on iOS
    assert.equal(video.playsInline, true);
    assert.equal(video.muted, true);
    assert.equal(video.srcObject, stream);
    assert.equal(video.attrs.playsinline, '');

    assert.equal(applied.length, 1, 'one advanced constraint call');
    assert.deepEqual(applied[0], {
        advanced: [{ focusMode: 'continuous', exposureMode: 'continuous' }]
    });
    assert.equal(controller.track, track);
    assert.equal(controller.capabilities.torch, true);
    assert.equal(listeners.has('visibilitychange'), true);

    assert.equal(await controller.setTorch(true), true);
    assert.deepEqual(applied[1], { advanced: [{ torch: true }] });
    assert.equal(controller.torchOn, true);

    const blob = await controller.captureFrame();
    assert.equal(blob.size, 42);
    await assert.rejects(canvasToBlob({ toBlob: (cb) => cb(null) }), /encoding failed/i);

    documentStub.visibilityState = 'hidden';
    listeners.get('visibilitychange')();
    assert.equal(track.stopped, true);
    assert.equal(controller.active, false);
    assert.equal(video.srcObject, null);
    assert.equal(listeners.has('visibilitychange'), false);

    // stop() is idempotent
    controller.stop();
    assert.equal(controller.active, false);
});

await check('P5.2 unsupported torch and missing mediaDevices fail cleanly', async () => {
    const controller = new OMRCameraController({ mediaDevices: { getUserMedia: async () => ({ getVideoTracks: () => [{}], getTracks: () => [] }) } });
    await controller.start();
    assert.equal(await controller.setTorch(true), false, 'no capabilities -> false, not a throw');
    controller.stop();

    const unsupported = new OMRCameraController({ mediaDevices: { getUserMedia: null } });
    await assert.rejects(unsupported.start(), /not available/i);
    assert.equal(isCameraSupported({ getUserMedia: () => {} }), true);
    assert.equal(isCameraSupported({}), false);
});

// ---------------------------------------------------------------------------
// P5.3 - quality gates
// ---------------------------------------------------------------------------
await check('P5.3 a sharp well-lit frame passes every gate', async () => {
    const frame = frameFromLuma(sharpLuma(), 320, 240);
    const assessment = assessFrameQuality(frame);
    assert.equal(assessment.ok, true, `reasons: ${assessment.reasons.join(',')}`);
    assert.deepEqual(assessment.reasons, []);
    assert.ok(assessment.blurScore > 110, `blurScore ${assessment.blurScore}`);
    assert.equal(assessment.glare, false);
    assert.equal(assessment.tooDark, false);
    assert.equal(describeQuality(assessment), null);
});

await check('P5.3 a smooth frame is rejected as BLURRY', async () => {
    const frame = frameFromLuma(gradientLuma(), 320, 240);
    const assessment = assessFrameQuality(frame);
    assert.equal(assessment.reasons.includes(QUALITY_CODES.BLURRY), true);
    assert.ok(assessment.blurScore < 110);
    assert.match(describeQuality(assessment), /blurry/i);
});

await check('P5.3 a localised white patch is rejected as GLARE', async () => {
    const width = 320;
    const height = 240;
    const luma = sharpLuma(width, height, 8).map((v) => Math.round(v * 0.75) + 15); // keep it bright but not clipped
    // A 50x50 specular patch inside the centre region (tile 3-4, row 4-5).
    for (let y = 96; y < 146; y++) {
        for (let x = 140; x < 190; x++) luma[y * width + x] = 255;
    }
    const assessment = assessFrameQuality(frameFromLuma(luma, width, height));
    assert.equal(assessment.glare, true, `median=${assessment.median} blur=${assessment.blurScore}`);
    assert.equal(assessment.reasons.includes(QUALITY_CODES.GLARE), true);
    assert.match(describeQuality(assessment), /glare/i);
});

await check('P5.3 an underexposed frame is rejected as TOO_DARK', async () => {
    const width = 320;
    const height = 240;
    const luma = sharpLuma(width, height, 8).map((v) => (v > 100 ? 45 : 20));
    const assessment = assessFrameQuality(frameFromLuma(luma, width, height));
    assert.equal(assessment.p85 < 85, true, `p85=${assessment.p85}`);
    assert.equal(assessment.tooDark, true);
    assert.equal(assessment.reasons.includes(QUALITY_CODES.TOO_DARK), true);
    assert.match(describeQuality(assessment), /dark/i);
});

await check('P5.3 a 320x240 frame is assessed in under 3 ms', async () => {
    const frame = frameFromLuma(sharpLuma(), 320, 240);
    assert.deepEqual(toLuma(frame).length, 320 * 240);

    // Warm up, then measure 30 frames.
    for (let i = 0; i < 5; i++) assessFrameQuality(frame);
    const started = process.hrtime.bigint();
    for (let i = 0; i < 30; i++) assessFrameQuality(frame);
    const perFrame = Number(process.hrtime.bigint() - started) / 1e6 / 30;
    assert.ok(perFrame < 3, `assessFrameQuality took ${perFrame.toFixed(2)} ms per frame`);
    console.log(`      measured ${perFrame.toFixed(2)} ms per 320x240 frame`);
});

await check('P5.3 auto-shutter needs three consecutive clean frames', async () => {
    const trigger = new ShutterStabilityTrigger({ consecutive: 3, maxFrameDiff: 6 });
    const clean = assessFrameQuality(frameFromLuma(sharpLuma(), 320, 240));

    assert.equal(trigger.update(clean, clean.luma).ready, false, 'frame 1 of 3');
    assert.equal(trigger.update(clean, clean.luma).ready, false, 'frame 2 of 3');
    const third = trigger.update(clean, clean.luma);
    assert.equal(third.ready, true, 'third clean frame must fire');
    assert.ok(third.frameDiff < 6);

    // Fires once, then resets
    assert.equal(trigger.update(clean, clean.luma).ready, false);

    // A blurry frame resets the streak
    const blurry = assessFrameQuality(frameFromLuma(gradientLuma(), 320, 240));
    trigger.update(blurry, blurry.luma);
    assert.equal(trigger.streak, 0);
});

await check('P5.3 motion between frames blocks the auto-shutter', async () => {
    const trigger = new ShutterStabilityTrigger({ consecutive: 2, maxFrameDiff: 6 });
    const a = assessFrameQuality(frameFromLuma(sharpLuma(), 320, 240));
    const moved = sharpLuma().map((v, i) => (i % 7 === 0 ? 255 - v : v));
    const b = assessFrameQuality(frameFromLuma(moved, 320, 240));

    trigger.update(a, a.luma);
    const second = trigger.update(b, b.luma);
    assert.ok(second.frameDiff >= 6, `frameDiff ${second.frameDiff}`);
    assert.equal(second.ready, false);

    assert.equal(meanAbsFrameDiff(a.luma, a.luma), 0);
    assert.equal(meanAbsFrameDiff(a.luma, new Uint8Array(4)), Infinity);
});

// ---------------------------------------------------------------------------
// P5.4 - OffscreenCanvas fallback plumbing
// ---------------------------------------------------------------------------
await check('P5.4 rawGray needs a precise 1-channel buffer', async () => {
    assert.throws(() => ImageUtils.grayMatFromRawGray({ width: 0, height: 1, buffer: new ArrayBuffer(0) }), /dimensions/);
    assert.throws(() => ImageUtils.grayMatFromRawGray({ width: 2, height: 2, buffer: new ArrayBuffer(3) }), /exactly 4 bytes/);
    assert.throws(() => ImageUtils.grayMatFromRawGray(null), /dimensions/);
});

await check('P5.4 blobFromRawRGBA validates its payload', async () => {
    assert.equal(await ImageUtils.blobFromRawRGBA(null), null);
    assert.equal(await ImageUtils.blobFromRawRGBA({ width: 2, height: 2 }), null);
    await assert.rejects(
        ImageUtils.blobFromRawRGBA({ __omrRaw: true, width: 0, height: 2, buffer: new ArrayBuffer(0) }),
        /dimensions/
    );
    await assert.rejects(
        ImageUtils.blobFromRawRGBA({ __omrRaw: true, width: 2, height: 2, buffer: new ArrayBuffer(2) }),
        /must be 16 bytes/
    );
});

/** Scripted worker: keeps the app's message protocol deterministic in Node. */
class ScriptedWorker {
    constructor(script) {
        this.script = script;
        this.sent = [];
        this.terminated = false;
        this.onmessage = null;
        this.onerror = null;
        this.onmessageerror = null;
    }

    postMessage(message, transfer) {
        this.sent.push({ message, transfer });
        const reply = this.script(message, this);
        if (reply) {
            // Async like a real worker, but ordered.
            setTimeout(() => this.onmessage?.({ data: reply }), 0);
        }
    }

    terminate() {
        this.terminated = true;
    }
}

function installWorker(worker) {
    const original = globalThis.Worker;
    globalThis.Worker = class {
        constructor() { return worker; }
    };
    return () => { globalThis.Worker = original; };
}

function makeFile(name) {
    return { name, size: 1024, type: 'image/jpeg' };
}

await check('P5.4 a legacy worker receives no files and asks for one decode at a time', async () => {
    const rawBuffer = new ArrayBuffer(4);
    const file = makeFile('sheet-1.jpg');
    const worker = new ScriptedWorker((message) => {
        if (message.command === 'INIT') {
            return { type: 'INIT_DONE', requestId: message.requestId, payload: { capabilities: { offscreenCanvas: false } } };
        }
        if (message.command === 'START') {
            // The worker decides for itself that it must ask for pixels.
            return { type: 'REQUEST_DECODE', requestId: message.requestId, payload: { name: 'sheet-1.jpg' } };
        }
        if (message.type === 'DECODE_RESULT') {
            return {
                type: 'DONE',
                requestId: message.requestId,
                payload: {
                    results: [{
                        fileName: 'sheet-1.jpg',
                        score: 4,
                        markedImage: { __omrRaw: true, width: 1, height: 1, channels: 4, buffer: new ArrayBuffer(4) }
                    }],
                    csvFiles: { 'outputs/inputs/Results/Results_09AM.csv': 'a,b\n' }
                }
            };
        }
        return null;
    });

    const restoreWorker = installWorker(worker);
    const originalDecode = ImageUtils.decodeToGrayRaw;
    const originalBlob = ImageUtils.blobFromRawRGBA;
    const decoded = [];
    ImageUtils.decodeToGrayRaw = async (input, options) => {
        decoded.push({ name: input.name, maxDim: options.maxDim });
        return { width: 2, height: 2, buffer: rawBuffer };
    };
    ImageUtils.blobFromRawRGBA = async (raw) => ({ kind: 'blob', width: raw.width, height: raw.height });

    try {
        const engine = new OMRChecker({ logLevel: 'ERROR' });
        const results = await engine.process([file], { pageDimensions: [100, 100] }, null, {});

        assert.equal(decoded.length, 1, 'exactly one lazy decode');
        assert.deepEqual(decoded[0], { name: 'sheet-1.jpg', maxDim: 2400 });

        const startMessage = worker.sent.find((entry) => entry.message.command === 'START').message;
        assert.equal(startMessage.payload.files.length, 1);

        const decodeReply = worker.sent.find((entry) => entry.message.type === 'DECODE_RESULT');
        assert.ok(decodeReply, 'the app must answer REQUEST_DECODE');
        assert.equal(decodeReply.transfer.length, 1, 'the luma buffer must be transferred');
        assert.equal(decodeReply.transfer[0], rawBuffer);

        assert.equal(results.length, 1);
        assert.equal(results[0].markedImage.kind, 'blob', 'raw previews are encoded on the main thread');
        assert.equal(results.csvFiles['outputs/inputs/Results/Results_09AM.csv'], 'a,b\n');
    } finally {
        ImageUtils.decodeToGrayRaw = originalDecode;
        ImageUtils.blobFromRawRGBA = originalBlob;
        restoreWorker();
    }
});

await check('P5.4 a modern worker still receives the File itself', async () => {
    const file = makeFile('sheet-2.jpg');
    const worker = new ScriptedWorker((message) => {
        if (message.command === 'INIT') {
            return { type: 'INIT_DONE', requestId: message.requestId, payload: { capabilities: { offscreenCanvas: true } } };
        }
        if (message.command === 'START') {
            assert.equal(message.payload.files[0].content, file, 'the File is posted directly');
            assert.equal(message.payload.files[0].name, 'sheet-2.jpg');
            return { type: 'DONE', requestId: message.requestId, payload: { results: [{ fileName: file.name }], csvFiles: {} } };
        }
        return null;
    });

    const restoreWorker = installWorker(worker);
    try {
        const engine = new OMRChecker({ logLevel: 'ERROR' });
        const results = await engine.process([file], {}, null, {});
        assert.equal(results.length, 1);
        assert.equal(results.csvFiles && typeof results.csvFiles, 'object');
        assert.equal(worker.sent.some((entry) => entry.message.type === 'DECODE_RESULT'), false);
    } finally {
        restoreWorker();
    }
});

// ---------------------------------------------------------------------------
const passed = results.filter((line) => line.startsWith('PASS')).length;
console.log(`\n${passed}/${results.length} checks passed`);
if (passed !== results.length) process.exitCode = 1;
process.exit(process.exitCode || 0);
