/**
 * tests/phase3.smoke.mjs
 * Dependency-free regression checks for P3.2 / P3.3 / P3.5 / P3.6 logic that
 * needs no OpenCV runtime.
 * Run with: node tests/phase3.smoke.mjs
 */
import assert from 'node:assert/strict';

const { ImageUtils } = await import('../src/utils/image.js');
const { ImageInstanceOps } = await import('../src/core.js');
const { CONFIG_DEFAULTS } = await import('../src/defaults/config.js');
const { Template } = await import('../src/template.js');
const { VFS } = await import('../src/utils/file.js');
const { EvaluationConfig, evaluate_concatenated_response } = await import('../src/evaluation.js');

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

const CONFIG = structuredClone(CONFIG_DEFAULTS);

// ---------------------------------------------------------------------------
// P3.3 - order_points must not mis-assign corners on a symmetric quad
// ---------------------------------------------------------------------------
await check('P3.3 order_points orders TL/TR/BR/BL and breaks ties by y', () => {
    // A diamond: (5,0) and (0,5) share the same x + y, so the sum tie-break
    // alone would pick whichever point the sort happened to visit first.
    const diamond = [[5, 10], [10, 5], [0, 5], [5, 0]];
    const ordered = ImageUtils.order_points(diamond);
    assert.deepEqual(ordered[0], [5, 0], 'tie on x+y must resolve to the topmost point');
    assert.deepEqual(ordered[1], [10, 5]);
    assert.deepEqual(ordered[2], [5, 10]);
    assert.deepEqual(ordered[3], [0, 5]);

    const square = [[100, 100], [10, 10], [10, 100], [100, 10]];
    assert.deepEqual(ImageUtils.order_points(square), [[10, 10], [100, 10], [100, 100], [10, 100]]);
});

await check('P3.3 four_point_transform rejects degenerate quads', () => {
    const src = { isDeleted: () => false, cols: 10, rows: 10, channels: () => 1 };
    // Collinear points -> zero area
    assert.equal(ImageUtils.four_point_transform(src, [[0, 0], [1, 0], [2, 0], [3, 0]]), null);
    // Sliver quad
    assert.equal(ImageUtils.four_point_transform(src, [[0, 0], [10, 0], [10, 500], [0, 500]]), null);
});

// ---------------------------------------------------------------------------
// P3.5 - bubble grid must not drift with fractional gaps
// ---------------------------------------------------------------------------
await check('P3.5 generate_bubble_grid has no float drift on fractional gaps', () => {
    const template = new Template({
        pageDimensions: [1000, 1000],
        bubbleDimensions: [8, 8],
        preProcessors: [],
        fieldBlocks: {
            B: {
                direction: 'vertical',
                fieldType: 'QTYPE_INT',
                origin: [10, 10],
                fieldLabels: ['q1..100'],
                bubblesGap: 0.35,
                labelsGap: 41.35
            }
        }
    }, CONFIG);

    const rows = template.field_blocks[0].traverse_bubbles;
    assert.equal(rows.length, 100);
    for (let i = 0; i < 100; i++) {
        for (let b = 0; b < 10; b++) {
            const bubble = rows[i][b];
            assert.equal(bubble.x, Math.round(10 + i * 41.35));
            assert.equal(bubble.y, Math.round(10 + b * 0.35));
        }
    }
});

// ---------------------------------------------------------------------------
// P3.2 - Otsu threshold + separability
// ---------------------------------------------------------------------------
await check('P3.2 otsu_threshold splits a bimodal intensity set', () => {
    // Dense clusters 40 apart: with interleaved values the quantised
    // between-class scatter peaks between samples and lands a few levels low.
    const vals = [];
    for (let i = 0; i < 60; i++) vals.push(200 + (i % 10));
    for (let i = 0; i < 20; i++) vals.push(40 + (i % 10));

    const res = ImageInstanceOps.otsu_threshold(Float64Array.from(vals).sort());
    assert.ok(res, 'otsu must return a result');
    assert.ok(res.threshold > 60 && res.threshold < 195, `threshold ${res.threshold} must land in the gap`);
    assert.ok(res.separability > 0.8, `separability ${res.separability} should be high`);

    const flat = ImageInstanceOps.otsu_threshold(Float64Array.from([180, 180, 180, 180]));
    assert.equal(flat.separability, 0, 'a constant distribution has no separability');
});

await check('P3.2 sparse sheets use looseness 1 and never lock onto paper noise', () => {
    const ops = new ImageInstanceOps(structuredClone(CONFIG_DEFAULTS));
    // 3 answered questions out of 40 bubbles: 3 dark, the rest paper.
    const vals = [30, 34, 36];
    for (let i = 0; i < 37; i++) vals.push(195 + (i % 10));

    const [thr, maxJump] = ops.get_global_threshold(vals, null, true, false, 4);
    assert.ok(thr < 120, `threshold ${thr} must separate marks from paper`);
    assert.ok(maxJump > 100);
});

await check('P3.2 a third intensity cluster (smudges) tightens the threshold', () => {
    const ops = new ImageInstanceOps(structuredClone(CONFIG_DEFAULTS));
    // marks ~50, smudges ~140, paper ~205
    const vals = [];
    for (let i = 0; i < 10; i++) vals.push(46 + i);
    for (let i = 0; i < 10; i++) vals.push(136 + i);
    for (let i = 0; i < 30; i++) vals.push(200 + i);

    const [thr] = ops.get_global_threshold(vals, null, true, false, 1);
    assert.ok(thr < 100, `threshold ${thr} must sit below the smudge cluster`);
});

await check('P3.2 get_row_confidence is high for clear marks and low for faint ones', () => {
    const ops = new ImageInstanceOps(structuredClone(CONFIG_DEFAULTS));

    const clear = Float64Array.from([40, 205, 208, 210, 212]);
    const clearConf = ops.get_row_confidence(clear, 1, 150);
    assert.ok(clearConf.confidence > 0.8, `clear mark confidence ${clearConf.confidence}`);
    assert.equal(clearConf.reason, null);

    const faint = Float64Array.from([140, 148, 205, 208, 210]);
    const faintConf = ops.get_row_confidence(faint, 1, 150);
    assert.ok(faintConf.confidence < 0.35, `faint mark confidence ${faintConf.confidence}`);
    assert.equal(faintConf.reason, 'faint_mark');

    const unmarked = Float64Array.from([205, 208, 210, 212]);
    const unmarkedConf = ops.get_row_confidence(unmarked, 0, 150);
    assert.ok(unmarkedConf.confidence > 0.8);
    assert.equal(unmarkedConf.reason, null);
});

// ---------------------------------------------------------------------------
// P3.6 - bonus sections, multi-mark policies, no-clone matcher
// ---------------------------------------------------------------------------
const baseTemplate = () => new Template({
    pageDimensions: [666, 820],
    bubbleDimensions: [8, 8],
    outputColumns: ['q1', 'q2', 'q3'],
    fieldBlocks: {
        B: { fieldType: 'QTYPE_MCQ4', origin: [10, 10], fieldLabels: ['q1..3'], bubblesGap: 20, labelsGap: 30 }
    }
}, structuredClone(CONFIG_DEFAULTS));

function writeEval(json) {
    VFS.files.set('inputs/answer_key.csv', 'q1,A\nq2,B\nq3,C\n');
    VFS.files.set('inputs/evaluation.json', JSON.stringify(json));
}

await check('P3.6 BONUS sections award marks without answer-key entries', async () => {
    writeEval({
        source_type: 'csv',
        options: { answer_key_csv_path: 'answer_key.csv' },
        marking_schemes: {
            DEFAULT: { correct: 4, incorrect: -1, unmarked: 0 },
            'BONUS::response_quality': {
                questions: ['rq1'],
                marking: { correct: 2, incorrect: 0, unmarked: 1 }
            }
        }
    });

    const cfg = await EvaluationConfig.create('inputs', 'inputs/evaluation.json', baseTemplate(), structuredClone(CONFIG_DEFAULTS));
    assert.deepEqual(cfg.questionsInOrder, ['q1', 'q2', 'q3', 'rq1']);

    const score = evaluate_concatenated_response(
        { q1: 'A', q2: 'B', q3: 'C', rq1: 'A', rq2: '' },
        cfg
    );
    // 3 correct (12) + bonus correct (2)
    assert.equal(score, 14);
});

await check('P3.6 multiple-correct accepts reordered single-character marks', async () => {
    VFS.files.clear();
    VFS.files.set('inputs/evaluation.json', JSON.stringify({
        source_type: 'custom',
        options: { questions_in_order: ['q1', 'q2', 'q3'], answers_in_order: [['A', 'B'], 'C', 'D'] },
        marking_schemes: { DEFAULT: { correct: 4, incorrect: -1, unmarked: 0 } }
    }));

    const cfg = await EvaluationConfig.create('inputs', 'inputs/evaluation.json', baseTemplate(), structuredClone(CONFIG_DEFAULTS));
    assert.equal(evaluate_concatenated_response({ q1: 'BA', q2: 'C', q3: 'D' }, cfg), 12);
    assert.equal(evaluate_concatenated_response({ q1: 'AB' }, cfg), 4);
});

await check('P3.6 multi_mark_policy governs partial multi-mark answers', async () => {
    const make = async (policy) => {
        VFS.files.clear();
        VFS.files.set('inputs/evaluation.json', JSON.stringify({
            source_type: 'custom',
            options: { multi_mark_policy: policy, questions_in_order: ['q1'], answers_in_order: [['A', 'B', 'C']] },
            marking_schemes: { DEFAULT: { correct: 6, incorrect: -1, unmarked: 0 } }
        }));
        return EvaluationConfig.create('inputs', 'inputs/evaluation.json', baseTemplate(), structuredClone(CONFIG_DEFAULTS));
    };

    const partial = { q1: 'AB' };
    assert.equal(evaluate_concatenated_response(partial, await make('exact')), -1);
    assert.equal(evaluate_concatenated_response(partial, await make('any_of')), 6);
    assert.equal(evaluate_concatenated_response(partial, await make('all_required')), -1);
    assert.equal(evaluate_concatenated_response(partial, await make('partial_weighted')), 4);

    const wrongExtra = { q1: 'ABD' };
    assert.equal(evaluate_concatenated_response(wrongExtra, await make('partial_weighted')), -1);
});

await check('P3.6 multi-character option labels are never split', async () => {
    VFS.files.clear();
    VFS.files.set('inputs/evaluation.json', JSON.stringify({
        source_type: 'custom',
        options: { questions_in_order: ['q1'], answers_in_order: [['Yes', 'No']] },
        marking_schemes: { DEFAULT: { correct: 1, incorrect: 0, unmarked: 0 } }
    }));

    const cfg = await EvaluationConfig.create('inputs', 'inputs/evaluation.json', baseTemplate(), structuredClone(CONFIG_DEFAULTS));
    assert.equal(evaluate_concatenated_response({ q1: 'YesNo' }, cfg), 1, 'both labels marked in order');
    assert.equal(evaluate_concatenated_response({ q1: 'NoYes' }, cfg), 1, 'order must not matter');
    // Upstream membership: each accepted answer alone is also fully correct
    assert.equal(evaluate_concatenated_response({ q1: 'Yes' }, cfg), 1);
});

await check('P3.6 standard matchers share the scheme marking instead of cloning it', async () => {
    writeEval({
        source_type: 'csv',
        options: { answer_key_csv_path: 'answer_key.csv' },
        marking_schemes: { DEFAULT: { correct: 4, incorrect: -1, unmarked: 0 } }
    });

    const cfg = await EvaluationConfig.create('inputs', 'inputs/evaluation.json', baseTemplate(), structuredClone(CONFIG_DEFAULTS));
    const m1 = cfg.questionToMatcher.q1;
    const m2 = cfg.questionToMatcher.q2;
    assert.equal(m1.marking, m2.marking, 'standard questions must share one marking object');
    assert.equal(m1.marking, cfg.defaultScheme.marking);
});

VFS.files.clear();
ImageUtils.clear_cache();

console.log(`\n${passed}/${passed + failed} checks passed`);