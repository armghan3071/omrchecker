/**
 * tests/phase6.smoke.mjs
 * Dependency-free checks for P6.1-P6.5 (no OpenCV needed).
 * Run with: node tests/phase6.smoke.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { VFS } from '../src/utils/file.js';
import {
    open_template_with_defaults,
    open_config_with_defaults,
    parse_float_or_fraction,
} from '../src/utils/parsing.js';
import {
    validate_config_json,
    validate_template_json,
    validate_evaluation_json,
} from '../src/utils/validations.js';
import { TEMPLATE_DEFAULTS } from '../src/defaults/template.js';
import { CONFIG_DEFAULTS } from '../src/defaults/config.js';
import { FieldBlock } from '../src/template.js';
import { Processor } from '../src/processors/manager.js';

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

const clone = (value) => JSON.parse(JSON.stringify(value));

const validTemplate = () => ({
    pageDimensions: [600, 800],
    bubbleDimensions: [20, 20],
    preProcessors: [{ name: 'Levels', options: { low: 0.1, high: 0.9, gamma: 1 } }],
    customLabels: { ROLL: ['q1..3'] },
    outputColumns: ['q1', 'q2'],
    fieldBlocks: {
        B1: {
            origin: [50, 50],
            bubblesGap: 30,
            labelsGap: 40,
            fieldLabels: ['q1..3'],
            bubbleValues: ['A', 'B', 'C', 'D'],
            direction: 'vertical',
        },
    },
});

// ---------------------------------------------------------------------------
// P6.2 - deepMerge & number parsing
// ---------------------------------------------------------------------------
await check('P6.2 arrays are replaced, not index-merged (labels stay intact)', () => {
    VFS.files.set('inputs/t6.json', JSON.stringify(validTemplate()));
    const merged = open_template_with_defaults('inputs/t6.json');

    // Raw labels are parsed by Template, not by the config opener.
    assert.deepEqual(merged.customLabels.ROLL, ['q1..3']);
    assert.deepEqual(merged.outputColumns, ['q1', 'q2']);
    assert.equal(merged.emptyValue, '', 'defaults still fill missing keys');
    assert.deepEqual(TEMPLATE_DEFAULTS.customLabels, {}, 'defaults object was not mutated');
    assert.deepEqual(TEMPLATE_DEFAULTS.outputColumns, []);
});

await check('P6.2 parse_float_or_fraction handles 0, fractions and rejects bad input', () => {
    assert.equal(parse_float_or_fraction('0'), 0);
    assert.equal(parse_float_or_fraction(0), 0);
    assert.equal(parse_float_or_fraction('-1/3'), -1 / 3);
    assert.equal(parse_float_or_fraction('2/4'), 0.5);
    assert.equal(parse_float_or_fraction(' 4 '), 4);
    assert.throws(() => parse_float_or_fraction('1/0'), /denominator/);
    assert.throws(() => parse_float_or_fraction('1/2/3'), /Malformed fraction/);
    assert.throws(() => parse_float_or_fraction(''), /Invalid float or fraction/);
    assert.throws(() => parse_float_or_fraction('4abc'), /Invalid float or fraction/);
    assert.throws(() => parse_float_or_fraction(undefined), /Invalid float or fraction/);
    assert.throws(() => parse_float_or_fraction(NaN), /Invalid numeric marking/);
});

// ---------------------------------------------------------------------------
// P6.3 - config reads and schema constants
// ---------------------------------------------------------------------------
await check('P6.3 config validator rejects unknown sections and bad GAMMA_LOW', () => {
    assert.doesNotThrow(() => validate_config_json(clone(CONFIG_DEFAULTS), 'config.json'));

    const unknown = { ...clone(CONFIG_DEFAULTS), debug: {} };
    assert.throws(() => validate_config_json(unknown, 'config.json'), /unknown config section 'debug'/);

    const badGamma = clone(CONFIG_DEFAULTS);
    badGamma.threshold_params.GAMMA_LOW = 0;
    assert.throws(() => validate_config_json(badGamma, 'config.json'), /GAMMA_LOW/);

    const badPage = clone(CONFIG_DEFAULTS);
    badPage.threshold_params.PAGE_TYPE_FOR_THRESHOLD = 'gray';
    assert.throws(() => validate_config_json(badPage, 'config.json'), /PAGE_TYPE_FOR_THRESHOLD/);
});

await check('P6.3 field-string schema pattern matches ranges (single backslashes)', async () => {
    const { FIELD_STRING_TYPE } = await import('../src/schemas/constants.js');
    const regex = new RegExp(FIELD_STRING_TYPE.pattern);
    assert.equal(regex.test('q1..10'), true);
    assert.equal(regex.test('SECTION_A1...5'), true);
    assert.equal(regex.test('q1'), true);
    assert.equal(regex.test('q..3'), false);
});

// ---------------------------------------------------------------------------
// P6.4 - runtime validators
// ---------------------------------------------------------------------------
await check('P6.4 template validator accepts a well-formed template', () => {
    assert.doesNotThrow(() => validate_template_json(validTemplate(), 'template.json'));

    const withMarkerArray = validTemplate();
    withMarkerArray.preProcessors = [{ name: 'CropOnMarkers', options: { relativePath: ['omr_marker.jpg'] } }];
    assert.doesNotThrow(() => validate_template_json(withMarkerArray, 'template.json'));

    const withEmptyMarkerArray = validTemplate();
    withEmptyMarkerArray.preProcessors = [{ name: 'CropOnMarkers', options: { relativePath: [] } }];
    assert.throws(() => validate_template_json(withEmptyMarkerArray, 'template.json'), /relativePath/);
});

await check('P6.4 template validator rejects unknown processors and bad Levels range', () => {
    const unknown = validTemplate();
    unknown.preProcessors = [{ name: 'Sharpener' }];
    assert.throws(() => validate_template_json(unknown, 'template.json'), /unknown name 'Sharpener'/);

    const inverted = validTemplate();
    inverted.preProcessors = [{ name: 'Levels', options: { low: 0.9, high: 0.2 } }];
    assert.throws(() => validate_template_json(inverted, 'template.json'), /Levels/);
});

await check('P6.4 template validator rejects blocks outside the page and empty blocks', () => {
    const outside = validTemplate();
    outside.fieldBlocks.B1.origin = [700, 50];
    assert.throws(() => validate_template_json(outside, 'template.json'), /outside the 600x800 page/);

    // Origin inside the page, but the grid overruns it (wrong-scale coordinates).
    const overflow = validTemplate();
    overflow.fieldBlocks.B1.origin = [500, 700];
    assert.throws(() => validate_template_json(overflow, 'template.json'), /extends to \(.*pageDimensions is \[600, 800\]/);

    const empty = validTemplate();
    empty.fieldBlocks = {};
    assert.throws(() => validate_template_json(empty, 'template.json'), /at least one block/);

    const noValues = validTemplate();
    noValues.fieldBlocks.B1.bubbleValues = [];
    assert.throws(() => validate_template_json(noValues, 'template.json'), /bubbleValues/);
});

await check('P6.4 evaluation validator checks source type and DEFAULT scores', () => {
    const valid = {
        source_type: 'csv',
        options: { answer_key_csv_path: 'answers.csv' },
        marking_schemes: { DEFAULT: { correct: 1, incorrect: '-1/4', unmarked: 0 } },
    };
    assert.doesNotThrow(() => validate_evaluation_json(valid, 'evaluation.json'));

    assert.throws(
        () => validate_evaluation_json({ ...valid, source_type: 'sql' }, 'evaluation.json'),
        /source_type/
    );

    const badScore = clone(valid);
    badScore.marking_schemes.DEFAULT.correct = '1/0';
    assert.throws(() => validate_evaluation_json(badScore, 'evaluation.json'), /denominator/);

    const custom = { source_type: 'custom', options: {}, marking_schemes: valid.marking_schemes };
    assert.throws(() => validate_evaluation_json(custom, 'evaluation.json'), /answers_in_order/);
});

await check('P6.1 config opening merges defaults without mutating them', () => {
    VFS.files.set('inputs/c6.json', JSON.stringify({ outputs: { show_image_level: 2 } }));
    const config = open_config_with_defaults('inputs/c6.json');
    assert.equal(config.outputs.show_image_level, 2);
    assert.equal(config.outputs.save_image_level, CONFIG_DEFAULTS.outputs.save_image_level);
    assert.equal(CONFIG_DEFAULTS.outputs.show_image_level, 0);
});

// ---------------------------------------------------------------------------
// P6.5 - packed bubble coordinates
// ---------------------------------------------------------------------------
await check('P6.5 FieldBlock packs coords in an Int16Array (vertical)', () => {
    const block = new FieldBlock('B1', {
        origin: [50, 60],
        bubbleDimensions: [20, 20],
        bubbleValues: ['A', 'B', 'C', 'D'],
        bubblesGap: 30,
        labelsGap: 40,
        fieldLabels: ['q1..3'],
        fieldType: '__CUSTOM__',
        direction: 'vertical',
        emptyValue: '',
    });

    assert.ok(block.coords instanceof Int16Array);
    assert.equal(block.coords.length, 3 * 4 * 2);
    assert.equal(block.rowCount, 3);
    assert.equal(block.bubbleCount, 4);

    // Vertical: questions grow in X, bubbles grow in Y.
    assert.deepEqual([...block.coords.slice(0, 8)], [50, 60, 50, 90, 50, 120, 50, 150]);
    assert.deepEqual([...block.coords.slice(8, 10)], [90, 60]);

    const rows = block.traverse_bubbles;
    assert.equal(rows.length, 3);
    assert.deepEqual(rows[2][3], {
        x: 130, y: 150, field_label: 'q3', field_value: 'D', field_type: '__CUSTOM__',
    });
});

await check('P6.5 FieldBlock packs coords for horizontal blocks and fractional gaps', () => {
    const block = new FieldBlock('B2', {
        origin: [10, 20],
        bubbleDimensions: [20, 20],
        bubbleValues: ['A', 'B', 'C'],
        bubblesGap: 25,
        labelsGap: 41.35,
        fieldLabels: ['q1..4'],
        fieldType: '__CUSTOM__',
        direction: 'horizontal',
        emptyValue: '',
    });

    // Horizontal: bubbles grow in X, questions grow in Y (multiplicative).
    assert.deepEqual([...block.coords.slice(0, 6)], [10, 20, 35, 20, 60, 20]);
    assert.equal(block.coords[7], Math.round(20 + 41.35));
    assert.equal(block.coords[23], Math.round(20 + 3 * 41.35));
});

await check('P6.2 deepMerge blocks prototype pollution and keeps arrays replace-only', () => {
    VFS.files.set('inputs/t6u.json', JSON.stringify({
        fieldBlocks: validTemplate().fieldBlocks,
        extra: { polluted: true },
        __proto__: { hacked: true },
    }));
    const merged = open_template_with_defaults('inputs/t6u.json');
    assert.equal({}.hacked, undefined);
    assert.equal(Object.prototype.hacked, undefined);
    assert.deepEqual(merged.extra, { polluted: true });
});

await check('P6.5 Processor exposes a no-op dispose hook', () => {
    assert.equal(typeof Processor.prototype.dispose, 'function');
    assert.doesNotThrow(() => new Processor().dispose());
});

// ---------------------------------------------------------------------------
// P6.4 - published subpath
// ---------------------------------------------------------------------------
await check('P6.4 package publishes the ./schemas subpath', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(pkg.exports['./schemas'], './src/schemas/index.js');
    assert.ok(pkg.files.includes('src/schemas'));
});

console.log(`\n${results.filter((r) => r.startsWith('PASS')).length}/${results.length} checks passed`);
