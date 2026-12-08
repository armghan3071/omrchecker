/**
 * tests/phase1.smoke.mjs
 * Dependency-free regression checks for the Phase 1 fixes (P1.1-P1.7).
 * Run with: node tests/phase1.smoke.mjs
 */
import assert from 'node:assert/strict';
import { ImageInstanceOps } from '../src/core.js';
import { CONFIG_DEFAULTS } from '../src/defaults/config.js';
import { VFS } from '../src/utils/file.js';
import { EvaluationConfig, evaluate_concatenated_response } from '../src/evaluation.js';
import { Template } from '../src/template.js';
import { ImageUtils } from '../src/utils/image.js';

const config = structuredClone(CONFIG_DEFAULTS);

const results = [];
function check(name, fn) {
    try {
        fn();
        results.push(`PASS  ${name}`);
    } catch (err) {
        results.push(`FAIL  ${name}\n      ${err.message}`);
        process.exitCode = 1;
    }
}

const makeTemplate = (fieldLabels, extra = {}) => ({
    pageDimensions: [1000, 1400],
    bubbleDimensions: [30, 30],
    preProcessors: [],
    fieldBlocks: {
        BLOCK1: {
            fieldType: 'QTYPE_MCQ4',
            origin: [10, 10],
            fieldLabels,
            bubblesGap: 40,
            labelsGap: 40,
            ...extra
        }
    }
});

const makeTemplateObj = (fieldLabels) => new Template(makeTemplate(fieldLabels), config);

// ---------------------------------------------------------------------------
// P1.4 - thresholding math
// ---------------------------------------------------------------------------
check('P1.4 local threshold adapts on a shadowed row (no tautology)', () => {
    const ops = new ImageInstanceOps(structuredClone(CONFIG_DEFAULTS));
    const thr = ops.get_local_threshold([95, 138, 140, 142], 165, true);
    assert.equal(thr, 117.5, `expected 117.5, got ${thr}`);
    assert.ok(thr < 138, 'only the dark bubble must stay marked');
});

check('P1.4 local threshold never falls back to thr1 = 255', () => {
    const ops = new ImageInstanceOps(structuredClone(CONFIG_DEFAULTS));
    const thr = ops.get_local_threshold([150, 162, 174, 186], 140, false);
    assert.notEqual(thr, 255);
    assert.equal(thr, 140, 'must fall back to the global threshold');
    assert.equal([150, 162, 174, 186].filter(v => thr > v).length, 0, 'no bubble may be marked');
});

check('P1.4 get_global_threshold accepts a std-dev default and jump floor', () => {
    const ops = new ImageInstanceOps(structuredClone(CONFIG_DEFAULTS));
    const [thr] = ops.get_global_threshold([28, 30, 32, 34, 36], null, false, true, 1, 12.5, 10);
    assert.equal(thr, 12.5);
    assert.deepEqual(ops.get_global_threshold([]), [200, 0, 0, 200]);
});

// ---------------------------------------------------------------------------
// P1.5 - evaluation scoring / CSV answer keys
// ---------------------------------------------------------------------------
check('P1.5 unmarked 0 score is not penalised', () => {
    const template = makeTemplateObj(['q1..3']);

    VFS.files.set('inputs/answer_key.csv', 'q1,A\nq2,B\nq3,C\n');
    VFS.files.set('inputs/evaluation.json', JSON.stringify({
        source_type: 'csv',
        options: { answer_key_csv_path: 'answer_key.csv' },
        marking_schemes: { DEFAULT: { correct: 4, incorrect: -1, unmarked: 0 } }
    }));

    const evalConfig = new EvaluationConfig('inputs', 'inputs/evaluation.json', template, config);
    assert.deepEqual(evalConfig.questionsInOrder, ['q1', 'q2', 'q3']);

    const score = evaluate_concatenated_response({ q1: '', q2: '', q3: '' }, evalConfig);
    assert.equal(score, 0, `expected 0 for all-blank sheet, got ${score}`);

    const matcher = evalConfig.questionToMatcher['q1'];
    assert.deepEqual(matcher.getVerdictMarking(''), { verdict: 'unmarked', score: 0 });
});

check('P1.5 RFC-4180 CSV keys (BOM + header + quoted lists + CRLF)', () => {
    const template = makeTemplateObj(['q1', 'q2']);

    const csv = '\uFEFFquestion,answer\r\nq1,"[\'A\', \'B\']"\r\nq2,"[[\'A\', 2], [\'B\', \'1/2\']]"\r\n';
    VFS.files.set('inputs/key_header.csv', csv);
    VFS.files.set('inputs/eval_header.json', JSON.stringify({
        source_type: 'csv',
        options: { answer_key_csv_path: 'key_header.csv' },
        marking_schemes: { DEFAULT: { correct: 4, incorrect: -1, unmarked: 0 } }
    }));

    const evalConfig = new EvaluationConfig('inputs', 'inputs/eval_header.json', template, config);
    assert.deepEqual(evalConfig.questionsInOrder, ['q1', 'q2'], 'header row must be skipped');
    assert.equal(evalConfig.questionToMatcher['q1'].answerType, 'multiple-correct');
    assert.equal(evalConfig.questionToMatcher['q2'].answerType, 'multiple-correct-weighted');

    const score = evaluate_concatenated_response({ q1: 'A', q2: 'B' }, evalConfig);
    assert.equal(score, 4.5, `expected 4 + 0.5, got ${score}`);
});

check('P1.5 answer-key scan path is excluded from grading', () => {
    const template = makeTemplateObj(['q1']);
    VFS.files.set('inputs/answer_key.csv', 'q1,A\n');
    VFS.files.set('inputs/evaluation.json', JSON.stringify({
        source_type: 'csv',
        options: { answer_key_csv_path: 'answer_key.csv', answer_key_image_path: 'answer_key.jpg' },
        marking_schemes: { DEFAULT: { correct: 4, incorrect: -1, unmarked: 0 } }
    }));

    const evalConfig = new EvaluationConfig('inputs', 'inputs/evaluation.json', template, config);
    assert.ok(evalConfig.excludeFiles.includes('answer_key.jpg'));
});

check('P1.5 answer key length mismatch is rejected', () => {
    const template = makeTemplateObj(['q1..2']);
    VFS.files.set('inputs/mismatch.csv', 'q1,A\nq2,B\n');
    VFS.files.set('inputs/mismatch.json', JSON.stringify({
        source_type: 'custom',
        options: { questions_in_order: ['q1', 'q2'], answers_in_order: ['A'] },
        marking_schemes: { DEFAULT: { correct: 4, incorrect: -1, unmarked: 0 } }
    }));
    assert.throws(
        () => new EvaluationConfig('inputs', 'inputs/mismatch.json', template, config),
        /Answer key mismatch/
    );
});

// ---------------------------------------------------------------------------
// P1.6 - template output columns + field types
// ---------------------------------------------------------------------------
check('P1.6 outputColumns sort naturally (q1 < q2 < q10)', () => {
    const template = makeTemplateObj(['q10', 'q2', 'q1', 'roll2', 'roll10']);
    assert.deepEqual(template.outputColumns, ['q1', 'q2', 'q10', 'roll2', 'roll10']);
});

check('P1.6 invalid fieldType throws an actionable error', () => {
    assert.throws(
        () => new Template(makeTemplate(['q1'], { fieldType: 'MCQ4' }), config),
        /Invalid fieldType 'MCQ4'/
    );
});

check('P1.6 block without bubbleValues throws', () => {
    assert.throws(
        () => new Template(makeTemplate(['q1'], { fieldType: undefined, bubbleValues: undefined }), config),
        /has no bubbleValues/
    );
});

// ---------------------------------------------------------------------------
// P1.1 - decode cache is reference-only and fully releasable
// ---------------------------------------------------------------------------
check('P1.1 ImageUtils cache is empty by default and clearable', () => {
    assert.equal(ImageUtils.loadedImages.size, 0);
    ImageUtils.clear_cache();
    assert.equal(ImageUtils.loadedImages.size, 0);
});

console.log(results.join('\n'));
console.log(`\n${results.filter((r) => r.startsWith('PASS')).length}/${results.length} checks passed`);
