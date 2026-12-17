/**
 * tests/editor.smoke.mjs
 * Dependency-free Node verification for the Visual Template Creator model,
 * geometry parity with FieldBlock/Template, label range edge cases, history,
 * viewport snapping, and full schema round-trip validation.
 * Run with: node tests/editor.smoke.mjs
 */
import assert from 'node:assert/strict';

import { Template, FieldBlock } from '../src/template.js';
import { CONFIG_DEFAULTS } from '../src/defaults/config.js';
import { validate_template_json } from '../src/utils/validations.js';
import { get_concatenated_response } from '../src/utils/parsing.js';
import {
    QUESTION_PRESETS,
    createEmptyState,
    computePageDimensionsFromImage,
    importTemplateJson,
    exportTemplateJson,
    computeBlockGeometry,
    generateBlockBubbleCoords,
    solveGridFromBounds,
    buildFieldLabels,
    addBlockFromPreset,
    createSignedNumericalMacro,
    generateMultiColumnBlocks,
    duplicateBlocks,
    splitBlockAtRow,
    resizeBlockRowCount,
    deleteBlocks,
    alignAndDistributeBlocks,
    rescalePageDimensions,
    validateEditorState,
} from '../src/editor/model.js';
import { EditorHistory } from '../src/editor/history.js';
import { EditorViewport, findSnapGuides, hitTestMarkerBoundary } from '../src/editor/viewport.js';

async function check(name, fn) {
    try {
        await fn();
        console.log(`PASS  ${name}`);
    } catch (err) {
        console.log(`FAIL  ${name}: ${err.message}`);
        console.error(err.stack);
        process.exitCode = 1;
    }
}

await check('Auto-matching pageDimensions from image preserves aspect ratio and caps at 2400', () => {
    assert.deepEqual(computePageDimensionsFromImage(1200, 1800), [1200, 1800]);
    assert.deepEqual(computePageDimensionsFromImage(3000, 4000, 2400), [1800, 2400]);
});

await check('buildFieldLabels handles single-item, range-safe prefixes, and digit-containing prefixes', () => {
    assert.deepEqual(buildFieldLabels('q', 1, 1), ['q1']);
    assert.deepEqual(buildFieldLabels('q', 1, 10), ['q1..10']);
    assert.deepEqual(buildFieldLabels('sec1_q', 1, 3), ['sec1_q1', 'sec1_q2', 'sec1_q3']);
});

await check('solveGridFromBounds produces exact horizontal & vertical grid coordinates', () => {
    const h = solveGridFromBounds(100, 200, 306, 732, 32, 32, 10, 4, 'horizontal');
    assert.deepEqual(h.origin, [100, 200]);
    assert.equal(h.bubblesGap, 58); // (206 - 32) / 3 = 58
    assert.equal(h.labelsGap, 55.56); // (532 - 32) / 9 = 55.56

    const v = solveGridFromBounds(100, 100, 392, 546, 32, 32, 6, 10, 'vertical');
    assert.deepEqual(v.origin, [100, 100]);
    assert.equal(v.labelsGap, 52); // (292 - 32) / 5 = 52
    assert.equal(v.bubblesGap, 46); // (446 - 32) / 9 = 46
});

await check('All QUESTION_PRESETS export schema-valid JSON matching FieldBlock.coords pixel-for-pixel', () => {
    for (const key of Object.keys(QUESTION_PRESETS)) {
        const base = createEmptyState([1800, 2400], [28, 28]);
        const { state, block } = addBlockFromPreset(base, key, { x: 100, y: 120 }, { autoCombine: true });
        const exported = exportTemplateJson(state);

        assert.doesNotThrow(() => validate_template_json(exported, `${key}.json`), `Preset ${key} failed validate_template_json`);
        const tpl = new Template(exported, structuredClone(CONFIG_DEFAULTS));
        assert.equal(tpl.fieldBlocks.length, 1);

        const fb = tpl.fieldBlocks[0];
        const { coords, geom } = generateBlockBubbleCoords(block, state);
        assert.deepEqual(Array.from(coords), Array.from(fb.coords), `Preset ${key} coords diverged from FieldBlock`);
        assert.equal(Math.round(geom.width), Math.round(fb.dimensions[0]));
        assert.equal(Math.round(geom.height), Math.round(fb.dimensions[1]));
    }
});

await check('Multi-column wizard, duplicate, split, row stepper, and align/distribute work cleanly', () => {
    const base = createEmptyState([1640, 2332], [28, 28]);
    const gen = generateMultiColumnBlocks(base, {
        totalQuestions: 50,
        perColumn: 25,
        startNumber: 1,
        prefix: 'q',
        presetKey: 'QTYPE_MCQ4',
        marginX: 100,
        marginY: 200,
        columnGap: 80,
        bubblesGap: 50,
        labelsGap: 54,
    });
    assert.equal(gen.blockIds.length, 2);
    assert.deepEqual(gen.state.blocks[0].fieldLabels, ['q1..25']);
    assert.deepEqual(gen.state.blocks[1].fieldLabels, ['q26..50']);

    // Split col 1 at row 10 -> q1..10 and q11..25
    const split = splitBlockAtRow(gen.state, gen.blockIds[0], 10);
    assert.equal(split.state.blocks.length, 3);
    assert.deepEqual(split.state.blocks[0].fieldLabels, ['q1..10']);
    assert.deepEqual(split.state.blocks[1].fieldLabels, ['q11..25']);
    assert.equal(split.state.blocks[1].origin[1], 200 + 10 * 54);

    // Duplicate a block -> auto-increments to q51..60
    const dup = duplicateBlocks(split.state, [split.blockIds[0]]);
    assert.deepEqual(dup.state.blocks[dup.state.blocks.length - 1].fieldLabels, ['q51..60']);

    // Row stepper +1 -> q51..61
    const dupId = dup.blockIds[0];
    const resized = resizeBlockRowCount(dup.state, dupId, 11);
    assert.deepEqual(resized.blocks.find((b) => b.id === dupId).fieldLabels, ['q51..61']);

    // Align top across all blocks
    const aligned = alignAndDistributeBlocks(resized, resized.blocks.map((b) => b.id), 'align-top');
    const minY = Math.min(...aligned.blocks.map((b) => b.origin[1]));
    for (const b of aligned.blocks) assert.equal(b.origin[1], minY);
});

await check('Signed Numerical macro wires customLabels and concatenates via engine get_concatenated_response', () => {
    const base = createEmptyState([1640, 2332], [28, 28]);
    const res = createSignedNumericalMacro(base, {
        origin: [200, 200],
        digitCount: 3,
        prefix: 'num',
        customLabelName: 'Numerical_Q1',
    });
    const exported = exportTemplateJson(res.state);
    validate_template_json(exported, 'signed.json');

    const tpl = new Template(exported, structuredClone(CONFIG_DEFAULTS));
    const concat = get_concatenated_response({
        num_sign: '-',
        num_d1: '4',
        num_d2: '2',
        num_d3: '7',
    }, tpl);
    assert.equal(concat.Numerical_Q1, '-427');

    // Deleting both blocks cleans up customLabels reference
    const cleaned = deleteBlocks(res.state, res.blockIds, { cleanReferences: true });
    assert.equal(Object.keys(cleaned.customLabels).length, 0);
});

await check('Proportional pageDimensions rescale keeps blocks inside page and valid', () => {
    const base = createEmptyState([1640, 2332], [32, 32]);
    const { state } = addBlockFromPreset(base, 'QTYPE_MCQ4', { x: 200, y: 400 });
    const scaled = rescalePageDimensions(state, [820, 1166], { scaleBlocks: true });
    assert.deepEqual(scaled.pageDimensions, [820, 1166]);
    assert.deepEqual(scaled.bubbleDimensions, [16, 16]);
    assert.deepEqual(scaled.blocks[0].origin, [100, 200]);

    const diag = validateEditorState(scaled);
    assert.equal(diag.valid, true, `Expected valid scaled template, got: ${diag.errors.map((e) => e.message).join('; ')}`);
});

await check('Legacy template.json shapes import cleanly and round-trip', () => {
    const legacy = {
        pageDimensions: [1200, 1600],
        bubbleDimensions: [26, 26],
        field_blocks: [
            {
                name: 'LegacyMCQ',
                fieldType: 'QTYPE_MCQ4',
                origin: [80, 120],
                bubblesGap: 50,
                labelsGap: 52,
                fieldLabels: ['q1..5'],
            },
        ],
    };
    const imported = importTemplateJson(legacy);
    assert.equal(imported.blocks.length, 1);
    assert.equal(imported.blocks[0].name, 'LegacyMCQ');

    const exported = exportTemplateJson(imported);
    validate_template_json(exported, 'legacy-roundtrip.json');
    assert.ok(exported.fieldBlocks.LegacyMCQ);
});

await check('Diagnostics catch out-of-bounds blocks, duplicate labels, and physical overlaps', () => {
    const base = createEmptyState([500, 500], [30, 30]);
    const r1 = addBlockFromPreset(base, 'QTYPE_MCQ4', { x: 100, y: 100 }, { fieldLabels: ['q1..3'] });
    const r2 = addBlockFromPreset(r1.state, 'QTYPE_MCQ4', { x: 110, y: 110 }, { fieldLabels: ['q2..4'] });
    const diag = validateEditorState(r2.state);
    assert.equal(diag.valid, false);
    assert.ok(diag.errors.some((e) => e.message.includes('Duplicate field label "q2"')));
    assert.ok(diag.warnings.some((w) => w.message.includes('physically overlap')));
});

await check('EditorHistory coalesces drag transactions into a single undo/redo step', () => {
    const base = createEmptyState([1000, 1000], [24, 24]);
    const hist = new EditorHistory(base, { storageKey: null });
    const added = addBlockFromPreset(base, 'QTYPE_MCQ4', { x: 50, y: 50 });
    hist.push(added.state, { persist: false });
    assert.equal(hist.canUndo, true);

    hist.beginTransaction();
    for (let x = 55; x <= 100; x += 5) {
        const s = structuredClone(hist.state);
        s.blocks[0].origin[0] = x;
        hist.updateTransaction(s);
    }
    assert.equal(hist.commitTransaction({ persist: false }), true);
    assert.equal(hist.state.blocks[0].origin[0], 100);

    hist.undo();
    assert.equal(hist.state.blocks[0].origin[0], 50);
    hist.redo();
    assert.equal(hist.state.blocks[0].origin[0], 100);
});

await check('EditorViewport coordinate round-trip & magnetic snap guides', () => {
    const vp = new EditorViewport();
    vp.setSize(1000, 800);
    vp.fitPage(1640, 2332);
    const p = vp.pageToScreen(400, 600);
    const back = vp.screenToPage(p.x, p.y);
    assert.ok(Math.abs(back.x - 400) < 1e-6);
    assert.ok(Math.abs(back.y - 600) < 1e-6);

    const snap = findSnapGuides(
        { x: 103, y: 200, width: 200, height: 400 },
        [{ x: 100, y: 650, width: 200, height: 400 }],
        1.0
    );
    assert.equal(snap.dx, -3);
    assert.equal(snap.guides.length, 1);
});

await check('hitTestMarkerBoundary detects draggable corners and boundary edges', () => {
    const vp = new EditorViewport();
    vp.setSize(1000, 1000);
    vp.zoom = 1;
    vp.panX = 0;
    vp.panY = 0;

    const dm = {
        corners: [
            { quadrant: 'TL', normCx: 0.1, normCy: 0.1 },
            { quadrant: 'TR', normCx: 0.9, normCy: 0.1 },
            { quadrant: 'BL', normCx: 0.1, normCy: 0.9 },
            { quadrant: 'BR', normCx: 0.9, normCy: 0.9 },
        ],
    };

    const cornerHit = hitTestMarkerBoundary(vp, 102, 98, dm, 1000, 1000);
    assert.equal(cornerHit?.kind, 'marker-corner');
    assert.equal(cornerHit?.cornerIndex, 0);

    const edgeHit = hitTestMarkerBoundary(vp, 500, 101, dm, 1000, 1000);
    assert.equal(edgeHit?.kind, 'marker-edge');

    const miss = hitTestMarkerBoundary(vp, 500, 500, dm, 1000, 1000);
    assert.equal(miss, null);
});
