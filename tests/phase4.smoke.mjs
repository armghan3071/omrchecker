/**
 * tests/phase4.smoke.mjs
 * Dependency-free regression checks for P4.1/P4.2/P4.3/P4.6 and the
 * OMRChecker worker protocol (P4.4/P4.5 wiring).
 * Run with: node tests/phase4.smoke.mjs
 */
import assert from 'node:assert/strict';

const { VFS, appendToCsv, flushAllCsvs, formatCsvCell } = await import('../src/utils/file.js');
const logger = await import('../src/logger.js').then(m => m.default);
const { configureEmscriptenModule, deriveEsmUrl, loadOpenCvScript, createCvRuntime, DEFAULT_CDN_CV_URL } =
    await import('../src/cvLoader.js');
const { OMRChecker } = await import('../app.mjs');

let passed = 0;
let failed = 0;

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log(`PASS  ${name}`);
    } catch (err) {
        failed++;
        process.exitCode = 1;
        console.log(`FAIL  ${name}: ${err.message}`);
    }
}

// ---------------------------------------------------------------------------
// P4.6 - O(N) CSV writer with RFC-4180 escaping
// ---------------------------------------------------------------------------
await check('P4.6 formatCsvCell escapes quotes and keeps numbers bare', () => {
    assert.equal(formatCsvCell('plain'), '"plain"');
    assert.equal(formatCsvCell('say "hi"'), '"say ""hi"""');
    assert.equal(formatCsvCell(4.5), '4.5');
    assert.equal(formatCsvCell(null), '""');
    assert.equal(formatCsvCell(undefined), '""');
    assert.equal(formatCsvCell('a,b'), '"a,b"');
});

await check('P4.6 appendToCsv buffers rows instead of re-copying the file', () => {
    VFS.files.clear();

    appendToCsv('outputs/t.csv', ['file with "quotes"', 4.5, null, 'x']);
    appendToCsv('outputs/t.csv', ['second']);

    // Still buffered: VFS.files is untouched, so nothing is copied per sheet.
    assert.equal(VFS.files.has('outputs/t.csv'), false);
    assert.equal(
        VFS.readText('outputs/t.csv'),
        '"file with ""quotes""",4.5,"","x"\n"second"\n'
    );

    for (let i = 0; i < 500; i++) appendToCsv('outputs/t.csv', [`row${i}`]);
    assert.equal(VFS.files.has('outputs/t.csv'), false, 'no materialization until flush');

    flushAllCsvs();
    const text = VFS.files.get('outputs/t.csv');
    assert.ok(text.startsWith('"file with ""quotes""",4.5,"","x"\n'));
    assert.ok(text.endsWith('"row499"\n'));
    assert.equal(VFS.csvBuffers.size, 0);

    // Clearing the file map also drops buffered rows.
    appendToCsv('outputs/t.csv', ['pending']);
    VFS.files.clear();
    assert.equal(VFS.csvBuffers.size, 0);
});

await check('P4.6 existing CSV content is preserved when appending', () => {
    VFS.files.clear();
    VFS.files.set('outputs/e.csv', 'header\n');
    appendToCsv('outputs/e.csv', ['row']);
    flushAllCsvs();
    assert.equal(VFS.files.get('outputs/e.csv'), 'header\n"row"\n');
});

// ---------------------------------------------------------------------------
// P4.6 - log levels gate IPC traffic
// ---------------------------------------------------------------------------
await check('P4.6 log levels suppress muted messages', () => {
    const seen = [];
    logger.setCallback((level, msg) => seen.push(`${level}:${msg}`));

    logger.setLevel('WARNING');
    logger.debug('d');
    logger.info('i');
    logger.warning('w');
    logger.error('e');

    assert.deepEqual(seen, ['WARNING:w', 'ERROR:e']);
    assert.equal(logger.isLevelEnabled('DEBUG'), false);
    assert.equal(logger.isLevelEnabled('ERROR'), true);

    logger.setLevel('SILENT');
    logger.error('muted');
    assert.equal(seen.length, 2);

    logger.setLevel('DEBUG');
    assert.equal(logger.isLevelEnabled('DEBUG'), true);

    logger.setLevel('INFO');
    logger.setCallback(null);
});

// ---------------------------------------------------------------------------
// P4.1 / P4.2 - loader helpers
// ---------------------------------------------------------------------------
await check('P4.1 configureEmscriptenModule routes .wasm to the configured URL', () => {
    const scope = {};
    const Module = configureEmscriptenModule('https://cdn.example.com/opencv_js.wasm', scope);

    assert.equal(scope.Module, Module);
    assert.equal(Module.locateFile('opencv_js.wasm', 'https://cdn.example.com/'), 'https://cdn.example.com/opencv_js.wasm');
    assert.equal(Module.locateFile('worker.js', 'https://cdn.example.com/'), 'https://cdn.example.com/worker.js');
    assert.equal(typeof Module.instantiateWasm, 'function');
    const noStreaming = configureEmscriptenModule('https://cdn.example.com/opencv_js.wasm', {}, { streaming: false });
    assert.equal(noStreaming.instantiateWasm, undefined, 'Emscripten can fetch the wasm itself');

    // No wasmUrl -> no override at all
    assert.equal(configureEmscriptenModule(null, {}), null);
});

await check('P4.2 deriveEsmUrl maps a classic loader to its ESM twin', () => {
    assert.equal(deriveEsmUrl('/opencv/opencv.js'), '/opencv/opencv.esm.js');
    assert.equal(deriveEsmUrl('opencv.min.js?v=2'), 'opencv.min.esm.js?v=2');
    assert.equal(deriveEsmUrl('https://cdn.example.com/opencv.min.js'), 'https://cdn.example.com/opencv.min.esm.js');
    assert.equal(deriveEsmUrl('data:text/javascript,1'), null);
    assert.equal(deriveEsmUrl(null), null);
});

await check('P4.2 classic workers load via importScripts first', async () => {
    const scope = {
        importScripts(url) {
            assert.equal(url, DEFAULT_CDN_CV_URL);
            scope.cv = { Mat: function Mat() {} };
        }
    };
    const cv = await loadOpenCvScript(DEFAULT_CDN_CV_URL, scope);
    assert.equal(cv, scope.cv);
});

await check('P4.2 module workers fall through importScripts to ESM import', async () => {
    const scope = {
        importScripts() {
            // Chromium/WebKit module workers throw exactly this.
            throw new TypeError("Module scripts don't support importScripts().");
        }
    };

    const modUrl = 'data:text/javascript,export default { Mat: function Mat() {} };';
    const cv = await loadOpenCvScript(modUrl, scope);
    assert.ok(cv && cv.Mat, 'the ESM build must be adopted as scope.cv');
    assert.equal(scope.cv, cv);
});

await check('P4.2 load failures reject instead of hanging', async () => {
    const scope = {};
    await assert.rejects(
        loadOpenCvScript('http://127.0.0.1:1/opencv.js', scope),
        (err) => /fetch|Failed/i.test(err.message)
    );
});

// ---------------------------------------------------------------------------
// P4.3 - runtime timeout + interval cleanup
// ---------------------------------------------------------------------------
await check('P4.3 OpenCV init times out and clears its polling interval', async () => {
    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    let liveIntervals = 0;

    globalThis.setInterval = (...args) => {
        liveIntervals++;
        return realSetInterval(...args);
    };
    globalThis.clearInterval = (id) => {
        liveIntervals--;
        return realClearInterval(id);
    };

    try {
        const runtime = createCvRuntime({ cv: {} }); // present but never initialized
        const started = Date.now();
        await assert.rejects(
            runtime.init({ initTimeoutMs: 80 }),
            /timed out after 80ms/
        );
        assert.ok(Date.now() - started < 2000, 'timeout must fire promptly');
        assert.equal(liveIntervals, 0, 'no interval may leak after a timeout');
    } finally {
        globalThis.setInterval = realSetInterval;
        globalThis.clearInterval = realClearInterval;
    }
});

await check('P4.3 a successful init clears the interval and is shared', async () => {
    let polls = 0;
    const realSetInterval = globalThis.setInterval;
    globalThis.setInterval = (...args) => { polls++; return realSetInterval(...args); };

    try {
        const scope = { cv: {} };
        const runtime = createCvRuntime(scope);

        const first = runtime.init({ initTimeoutMs: 2000 });
        const second = runtime.init({ initTimeoutMs: 2000 });

        setTimeout(() => { scope.cv.Mat = function Mat() {}; }, 15);
        const [a, b] = await Promise.all([first, second]);

        assert.equal(a, scope.cv);
        assert.equal(b, scope.cv, 'concurrent inits share one load');
        assert.equal(polls, 1, 'exactly one poll interval is created');
        assert.equal(runtime.isReady(), true);
    } finally {
        globalThis.setInterval = realSetInterval;
    }
});

await check('P4.3 Promise-valued scope.cv (opencv-js 5.x) resolves and updates scope.cv', async () => {
    const initializedModule = { Mat: function Mat() {} };
    let resolveCv;
    const scope = {
        cv: new Promise((resolve) => { resolveCv = resolve; })
    };
    const runtime = createCvRuntime(scope);

    const initPromise = runtime.init({ initTimeoutMs: 2000 });
    setTimeout(() => resolveCv(initializedModule), 15);
    const cv = await initPromise;

    assert.equal(cv, initializedModule);
    assert.equal(scope.cv, initializedModule);
    assert.equal(runtime.isReady(), true);
});

// ---------------------------------------------------------------------------
// P4.2/P4.3/P4.4/P4.5 - OMRChecker worker protocol
// ---------------------------------------------------------------------------
class FakeWorker {
    constructor(url, options) {
        this.url = String(url);
        this.options = options;
        this.posted = [];
        this.terminated = false;
        this.onmessage = null;
        this.onerror = null;
        FakeWorker.instances.push(this);
    }
    postMessage(message) { this.posted.push(message); }
    terminate() { this.terminated = true; }
    emit(type, requestId, payload) {
        if (this.onmessage) this.onmessage({ data: { type, requestId, payload } });
    }
    findLast(command) {
        for (let i = this.posted.length - 1; i >= 0; i--) {
            if (this.posted[i].command === command) return this.posted[i];
        }
        return null;
    }
}
FakeWorker.instances = [];

const realWorker = globalThis.Worker;
globalThis.Worker = FakeWorker;

await check('P4.3 preload() sends INIT and resolves on INIT_DONE', async () => {
    const engine = new OMRChecker({ onLog: () => {} });
    const promise = engine.preload();
    const worker = FakeWorker.instances[FakeWorker.instances.length - 1];

    const init = worker.findLast('INIT');
    assert.ok(init, 'INIT must be posted');
    assert.equal(init.payload.config.logLevel, 'INFO');

    worker.emit('INIT_DONE', init.requestId);
    assert.equal(await promise, true);

    engine.terminate();
});

await check('P4.5 process() streams PROGRESS and resolves with results + csvFiles', async () => {
    const logs = [];
    const engine = new OMRChecker({ onLog: (lvl, msg) => logs.push(msg) });

    const progress = [];
    const promise = engine.process(
        [{ name: 'sheet1.jpg' }],
        { pageDimensions: [10, 10] },
        null,
        { onProgress: (p) => progress.push(p) }
    );

    // process() -> init() runs synchronously, so the worker now exists.
    const worker = FakeWorker.instances[FakeWorker.instances.length - 1];
    const start = worker.findLast('START');
    assert.equal(start.payload.setLayout, false);
    assert.equal(start.payload.config.enableShowImage, false, 'no onShowImage -> disabled');

    worker.emit('PROGRESS', start.requestId, { completed: 1, total: 2, result: { fileName: 'sheet1.jpg' } });
    worker.emit('DONE', start.requestId, {
        results: [{ fileName: 'sheet1.jpg' }],
        csvFiles: { 'outputs/x.csv': 'a\n' }
    });

    const results = await promise;
    assert.equal(results.length, 1);
    assert.equal(results.csvFiles['outputs/x.csv'], 'a\n');
    assert.equal(progress.length, 1);
    assert.equal(progress[0].completed, 1);

    engine.terminate();
});

await check('P4.5 AbortSignal cancels the batch without killing the worker', async () => {
    const engine = new OMRChecker({ onLog: () => {} });

    const controller = new AbortController();
    const promise = engine.process([], 'tpl', null, { signal: controller.signal });
    const worker = FakeWorker.instances[FakeWorker.instances.length - 1];
    const start = worker.findLast('START');

    controller.abort();

    await assert.rejects(promise, (err) => err.name === 'AbortError');
    assert.ok(
        worker.posted.some((m) => m.command === 'ABORT' && m.requestId === start.requestId),
        'an ABORT command must reach the worker'
    );
    assert.equal(worker.terminated, false, 'the warm worker must survive');

    // Late ABORTED from the worker must not throw or double-settle.
    worker.emit('ABORTED', start.requestId);

    // An already-aborted signal rejects immediately.
    await assert.rejects(
        engine.process([], 'tpl', null, { signal: controller.signal }),
        (err) => err.name === 'AbortError'
    );

    engine.terminate();
});

await check('P4.4 onShowImage enables worker previews', async () => {
    const engine = new OMRChecker({ onLog: () => {}, onShowImage: () => {} });

    engine.process([], 'tpl', null, false).catch(() => {});
    const worker = FakeWorker.instances[FakeWorker.instances.length - 1];
    const start = worker.findLast('START');
    assert.equal(start.payload.config.enableShowImage, true);
    assert.equal(start.payload.setLayout, false);
    engine.terminate();
});

globalThis.Worker = realWorker;

console.log(`\n${passed}/${passed + failed} checks passed`);