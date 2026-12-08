/**
 * tests/phase6.cv.mjs
 * P6.5 disposal lifecycle against a real OpenCV runtime.
 * Run with: node tests/phase6.cv.mjs
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const cv = require('@techstark/opencv-js');
await new Promise((resolve) => {
    if (cv && cv.Mat) return resolve();
    const id = setInterval(() => {
        if (cv && cv.Mat) { clearInterval(id); resolve(); }
    }, 50);
});
globalThis.cv = cv;

const { Template } = await import('../src/template.js');
const { CONFIG_DEFAULTS } = await import('../src/defaults/config.js');
const { Levels } = await import('../src/processors/builtins.js');
const { CropOnMarkers } = await import('../src/processors/CropOnMarkers.js');
const { FeatureBasedAlignment } = await import('../src/processors/FeatureBasedAlignment.js');
const { ImageInstanceOps } = await import('../src/core.js');

const results = [];
async function check(name, fn) {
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

const config = () => structuredClone(CONFIG_DEFAULTS);

await check('P6.5 Template.dispose releases the Levels LUT exactly once', () => {
    const template = new Template({
        _path: 't.json',
        pageDimensions: [600, 800],
        bubbleDimensions: [20, 20],
        preProcessors: [{ name: 'Levels', options: { low: 0.1, high: 0.9, gamma: 1 } }],
        fieldBlocks: {
            B1: {
                origin: [50, 50],
                bubblesGap: 30,
                labelsGap: 40,
                fieldLabels: ['q1..q2'],
                bubbleValues: ['A', 'B'],
                direction: 'vertical',
            },
        },
        outputColumns: ['q1', 'q2'],
        emptyValue: '',
    }, config());

    const levels = template.pre_processors[0];
    assert.ok(levels instanceof Levels);
    assert.equal(levels.lutMat.isDeleted(), false);

    template.dispose();
    assert.equal(levels.lutMat, null, 'LUT reference is dropped');
    assert.equal(template.pre_processors.length, 0);

    assert.doesNotThrow(() => template.dispose(), 'dispose is idempotent');
});

await check('P6.5 CropOnMarkers.dispose deletes the cached marker Mat', () => {
    const ops = new ImageInstanceOps(config());
    const crop = new CropOnMarkers({ relativePath: 'omr_marker.jpg' }, null, ops);
    crop.markerMat = new cv.Mat(20, 20, cv.CV_8UC1, new cv.Scalar(0));

    crop.dispose();
    assert.equal(crop.markerMat, null);
    assert.doesNotThrow(() => crop.dispose());
});

await check('P6.5 FeatureBasedAlignment.dispose deletes ORB and reference Mats', () => {
    const ops = new ImageInstanceOps(config());
    const align = new FeatureBasedAlignment({ reference: 'ref.png', maxFeatures: 16 }, null, ops);

    align.refDescriptors = new cv.Mat(4, 32, cv.CV_32F, new cv.Scalar(0));
    align.refKeypoints = new cv.KeyPointVector();
    align.refImg = new cv.Mat(40, 30, cv.CV_8UC3, new cv.Scalar(0));

    align.dispose();
    assert.equal(align.orb, null);
    assert.equal(align.refDescriptors, null);
    assert.equal(align.refKeypoints, null);
    assert.equal(align.refImg, null);
    assert.doesNotThrow(() => align.dispose());
});

await check('P6.5 a template with no processors disposes safely', () => {
    const template = new Template({
        _path: 't.json',
        pageDimensions: [600, 800],
        bubbleDimensions: [20, 20],
        preProcessors: [],
        fieldBlocks: {
            B1: {
                origin: [10, 10],
                bubblesGap: 20,
                labelsGap: 20,
                fieldLabels: ['q1'],
                bubbleValues: ['A'],
                direction: 'vertical',
            },
        },
        outputColumns: ['q1'],
        emptyValue: '',
    }, config());

    assert.doesNotThrow(() => template.dispose());
});

console.log(`\n${results.filter((r) => r.startsWith('PASS')).length}/${results.length} checks passed`);
