/**
 * src/editor/model.js
 * Pure, dependency-free state, geometry, label, and serialization engine for
 * the Visual OMR Template Creator. Mirrors src/template.js & src/schemas/template_schema.js.
 */
import { FIELD_TYPES, FIELD_LABEL_NUMBER_REGEX } from '../constants.js';
import { DEFAULT_CROP_ON_MARKERS_OPTIONS } from '../defaults/template.js';
import { parse_fields, custom_sort_output_columns } from '../utils/parsing.js';
import { validate_template_json } from '../utils/validations.js';

const SAFE_RANGE_PREFIX_RE = /^[^.0-9]+$/;
const ALPHABET = Array.from({ length: 26 }, (_, i) => String.fromCharCode(65 + i));

let idCounter = 0;
export function nextEditorId(prefix = 'blk') {
    idCounter += 1;
    return `${prefix}_${Date.now().toString(36)}_${idCounter}`;
}

export const PAGE_PRESETS = [
    { key: 'a4', label: 'A4 Standard (1640 × 2332)', dims: [1640, 2332] },
    { key: 'a4_compact', label: 'A4 Compact (1189 × 1682)', dims: [1189, 1682] },
    { key: 'a4_300', label: 'A4 300 DPI (2480 × 3508)', dims: [2480, 3508] },
    { key: 'letter', label: 'US Letter (1700 × 2200)', dims: [1700, 2200] },
];

export const BLOCK_TYPE_COLORS = {
    QTYPE_MCQ4: '#0b5ed7',
    QTYPE_MCQ5: '#4f46e5',
    QTYPE_INT: '#0d9488',
    QTYPE_INT_FROM_1: '#0284c7',
    __CUSTOM__: '#d97706',
};

export const QUESTION_PRESETS = {
    QTYPE_MCQ4: {
        key: 'QTYPE_MCQ4',
        label: 'MCQ 4 (A–D)',
        shortLabel: 'MCQ4',
        fieldType: 'QTYPE_MCQ4',
        bubbleValues: ['A', 'B', 'C', 'D'],
        direction: 'horizontal',
        defaultBlockName: 'MCQBlock',
        defaultPrefix: 'q',
        defaultCount: 10,
        defaultBubblesGap: 58,
        defaultLabelsGap: 56,
        color: '#0b5ed7',
    },
    QTYPE_MCQ5: {
        key: 'QTYPE_MCQ5',
        label: 'MCQ 5 (A–E)',
        shortLabel: 'MCQ5',
        fieldType: 'QTYPE_MCQ5',
        bubbleValues: ['A', 'B', 'C', 'D', 'E'],
        direction: 'horizontal',
        defaultBlockName: 'MCQ5Block',
        defaultPrefix: 'q',
        defaultCount: 10,
        defaultBubblesGap: 52,
        defaultLabelsGap: 56,
        color: '#4f46e5',
    },
    QTYPE_INT: {
        key: 'QTYPE_INT',
        label: 'Integer (0–9)',
        shortLabel: 'INT 0–9',
        fieldType: 'QTYPE_INT',
        bubbleValues: ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'],
        direction: 'vertical',
        defaultBlockName: 'IntBlock',
        defaultPrefix: 'int',
        defaultCount: 4,
        defaultBubblesGap: 48,
        defaultLabelsGap: 54,
        color: '#0d9488',
    },
    QTYPE_INT_FROM_1: {
        key: 'QTYPE_INT_FROM_1',
        label: 'Integer (1–9, 0)',
        shortLabel: 'INT 1–0',
        fieldType: 'QTYPE_INT_FROM_1',
        bubbleValues: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'],
        direction: 'vertical',
        defaultBlockName: 'Int1Block',
        defaultPrefix: 'int',
        defaultCount: 4,
        defaultBubblesGap: 48,
        defaultLabelsGap: 54,
        color: '#0284c7',
    },
    ROLL_ID: {
        key: 'ROLL_ID',
        label: 'Roll / ID Grid (6 digits)',
        shortLabel: 'Roll ID',
        fieldType: 'QTYPE_INT',
        bubbleValues: ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'],
        direction: 'vertical',
        defaultBlockName: 'RollBlock',
        defaultPrefix: 'roll',
        defaultCount: 6,
        defaultBubblesGap: 46,
        defaultLabelsGap: 52,
        autoCustomLabel: 'Roll_Number',
        color: '#0d9488',
    },
    TRUE_FALSE: {
        key: 'TRUE_FALSE',
        label: 'True / False',
        shortLabel: 'T / F',
        fieldType: '__CUSTOM__',
        bubbleValues: ['T', 'F'],
        direction: 'horizontal',
        defaultBlockName: 'TFBlock',
        defaultPrefix: 'tf',
        defaultCount: 5,
        defaultBubblesGap: 64,
        defaultLabelsGap: 54,
        color: '#d97706',
    },
    YES_NO: {
        key: 'YES_NO',
        label: 'Yes / No',
        shortLabel: 'Y / N',
        fieldType: '__CUSTOM__',
        bubbleValues: ['Y', 'N'],
        direction: 'horizontal',
        defaultBlockName: 'YNBlock',
        defaultPrefix: 'yn',
        defaultCount: 5,
        defaultBubblesGap: 64,
        defaultLabelsGap: 54,
        color: '#d97706',
    },
    LIKERT_5: {
        key: 'LIKERT_5',
        label: 'Likert Scale (1–5)',
        shortLabel: 'Likert',
        fieldType: '__CUSTOM__',
        bubbleValues: ['1', '2', '3', '4', '5'],
        direction: 'horizontal',
        defaultBlockName: 'SurveyBlock',
        defaultPrefix: 's',
        defaultCount: 5,
        defaultBubblesGap: 56,
        defaultLabelsGap: 54,
        color: '#d97706',
    },
    ALPHABET: {
        key: 'ALPHABET',
        label: 'Alphabet Grid (A–Z)',
        shortLabel: 'A–Z',
        fieldType: '__CUSTOM__',
        bubbleValues: ALPHABET.slice(),
        direction: 'vertical',
        defaultBlockName: 'NameBlock',
        defaultPrefix: 'name',
        defaultCount: 8,
        defaultBubblesGap: 36,
        defaultLabelsGap: 44,
        autoCustomLabel: 'Student_Name',
        color: '#9333ea',
    },
    MATRIX_4X5: {
        key: 'MATRIX_4X5',
        label: 'Matrix Match (P–T)',
        shortLabel: 'Matrix',
        fieldType: '__CUSTOM__',
        bubbleValues: ['P', 'Q', 'R', 'S', 'T'],
        direction: 'horizontal',
        defaultBlockName: 'MatrixBlock',
        defaultPrefix: 'm',
        defaultCount: 4,
        defaultBubblesGap: 52,
        defaultLabelsGap: 52,
        color: '#d97706',
    },
    SINGLE_SET: {
        key: 'SINGLE_SET',
        label: 'Single Field (Set A–D)',
        shortLabel: 'Set Code',
        fieldType: 'QTYPE_MCQ4',
        bubbleValues: ['A', 'B', 'C', 'D'],
        direction: 'horizontal',
        defaultBlockName: 'SetCode',
        defaultPrefix: 'set_code',
        singleLabel: 'set_code',
        defaultCount: 1,
        defaultBubblesGap: 58,
        defaultLabelsGap: 50,
        color: '#0b5ed7',
    },
    CUSTOM: {
        key: 'CUSTOM',
        label: 'Custom Block',
        shortLabel: 'Custom',
        fieldType: '__CUSTOM__',
        bubbleValues: ['A', 'B', 'C', 'D'],
        direction: 'horizontal',
        defaultBlockName: 'CustomBlock',
        defaultPrefix: 'c',
        defaultCount: 5,
        defaultBubblesGap: 56,
        defaultLabelsGap: 56,
        color: '#d97706',
    },
};

export const PREPROCESSOR_SPECS = {
    CropPage: {
        name: 'CropPage',
        label: 'Crop Page (Auto Border)',
        description: 'Detects the outer paper contour and perspective-warps the page.',
        defaultOptions: () => ({ morphKernel: [10, 10] }),
    },
    CropOnMarkers: {
        name: 'CropOnMarkers',
        label: 'Crop On Markers (4-Corner Fiducials)',
        description: 'Locates 4 printed corner markers and warps the interior region to pageDimensions.',
        defaultOptions: () => ({
            ...DEFAULT_CROP_ON_MARKERS_OPTIONS,
            marker_rescale_range: [...DEFAULT_CROP_ON_MARKERS_OPTIONS.marker_rescale_range],
        }),
    },
    FeatureBasedAlignment: {
        name: 'FeatureBasedAlignment',
        label: 'Feature-Based Alignment (ORB)',
        description: 'Aligns scans to a reference sheet image using ORB keypoints.',
        defaultOptions: () => ({
            reference: 'reference.jpg',
            maxFeatures: 500,
            goodMatchPercent: 0.15,
            '2d': false,
        }),
    },
    Levels: {
        name: 'Levels',
        label: 'Levels (Contrast / Gamma)',
        description: 'Adjusts black point (low), white point (high), and gamma.',
        defaultOptions: () => ({ low: 0.0, high: 1.0, gamma: 1.0 }),
    },
    MedianBlur: {
        name: 'MedianBlur',
        label: 'Median Blur',
        description: 'Removes salt-and-pepper noise using an odd kernel size.',
        defaultOptions: () => ({ kSize: 5 }),
    },
    GaussianBlur: {
        name: 'GaussianBlur',
        label: 'Gaussian Blur',
        description: 'Applies Gaussian smoothing with odd [w, h] kernel.',
        defaultOptions: () => ({ kSize: [3, 3], sigmaX: 0 }),
    },
};

function isPlainObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function roundGap(value) {
    const num = Number(value);
    if (!Number.isFinite(num) || num <= 0) return 1;
    return Number(num.toFixed(2));
}

export function clampInt(value, min = 0, max = Infinity) {
    const num = Math.round(Number(value));
    if (!Number.isFinite(num)) return min;
    return Math.max(min, Math.min(max, num));
}

export function createEmptyState(pageDimensions = [1640, 2332], bubbleDimensions = [32, 32]) {
    return {
        pageDimensions: [clampInt(pageDimensions[0], 64), clampInt(pageDimensions[1], 64)],
        bubbleDimensions: [clampInt(bubbleDimensions[0], 4), clampInt(bubbleDimensions[1], 4)],
        emptyValue: '',
        preProcessors: [
            {
                id: nextEditorId('pp'),
                name: 'CropOnMarkers',
                options: PREPROCESSOR_SPECS.CropOnMarkers.defaultOptions(),
            },
        ],
        blocks: [],
        customLabels: {},
        outputColumns: [],
        hasExplicitTemplate: false,
    };
}

export function cloneState(state) {
    return structuredClone(state);
}

/**
 * Compute target pageDimensions when a sheet image is uploaded onto a blank template.
 * Keeps exact aspect ratio and caps longest side at maxDim (default 2400) for mobile WASM safety.
 */
export function computePageDimensionsFromImage(imgW, imgH, maxDim = 2400) {
    const w = Math.max(64, Math.round(Number(imgW) || 1640));
    const h = Math.max(64, Math.round(Number(imgH) || 2332));
    const longest = Math.max(w, h);
    if (maxDim > 0 && longest > maxDim) {
        const scale = maxDim / longest;
        return [Math.max(64, Math.round(w * scale)), Math.max(64, Math.round(h * scale))];
    }
    return [w, h];
}

/**
 * Normalize raw template.json (including legacy field_blocks or array shapes)
 * into editor state.
 */
export function importTemplateJson(rawInput) {
    const raw = typeof rawInput === 'string' ? JSON.parse(rawInput) : rawInput;
    if (!isPlainObject(raw)) {
        throw new Error('template.json must be a JSON object.');
    }

    const pageDimensions = Array.isArray(raw.pageDimensions) && raw.pageDimensions.length === 2
        ? [clampInt(raw.pageDimensions[0], 64), clampInt(raw.pageDimensions[1], 64)]
        : [1640, 2332];

    const bubbleDimensions = Array.isArray(raw.bubbleDimensions) && raw.bubbleDimensions.length === 2
        ? [clampInt(raw.bubbleDimensions[0], 4), clampInt(raw.bubbleDimensions[1], 4)]
        : [32, 32];

    const emptyValue = typeof raw.emptyValue === 'string' ? raw.emptyValue : '';

    const preProcessors = Array.isArray(raw.preProcessors)
        ? raw.preProcessors
            .filter((pp) => pp && typeof pp.name === 'string')
            .map((pp) => ({
                id: nextEditorId('pp'),
                name: pp.name,
                options: isPlainObject(pp.options) ? structuredClone(pp.options) : {},
            }))
        : [];

    // Support legacy aliases just like src/utils/parsing.js
    let rawBlocks = raw.fieldBlocks ?? raw.field_blocks ?? raw.fieldblocks ?? {};
    if (Array.isArray(rawBlocks)) {
        const obj = {};
        rawBlocks.forEach((b, i) => {
            const name = (isPlainObject(b) && (b.name || b.blockName)) || `Block${i + 1}`;
            obj[String(name)] = b;
        });
        rawBlocks = obj;
    } else if (isPlainObject(rawBlocks) && Array.isArray(rawBlocks.origin)) {
        rawBlocks = { Block1: rawBlocks };
    }

    const blocks = [];
    if (isPlainObject(rawBlocks)) {
        for (const [name, cfg] of Object.entries(rawBlocks)) {
            if (!isPlainObject(cfg)) continue;
            const knownType = cfg.fieldType && Object.prototype.hasOwnProperty.call(FIELD_TYPES, cfg.fieldType)
                ? cfg.fieldType
                : '__CUSTOM__';
            const typeDef = knownType !== '__CUSTOM__' ? FIELD_TYPES[knownType] : null;

            const bubbleValues = Array.isArray(cfg.bubbleValues) && cfg.bubbleValues.length > 0
                ? cfg.bubbleValues.map(String)
                : (typeDef ? typeDef.bubbleValues.slice() : ['A', 'B', 'C', 'D']);

            const direction = cfg.direction === 'horizontal' || cfg.direction === 'vertical'
                ? cfg.direction
                : (typeDef?.direction || 'vertical');

            const origin = Array.isArray(cfg.origin) && cfg.origin.length === 2
                ? [Math.max(0, Math.round(Number(cfg.origin[0]) || 0)), Math.max(0, Math.round(Number(cfg.origin[1]) || 0))]
                : [50, 50];

            const fieldLabels = Array.isArray(cfg.fieldLabels) && cfg.fieldLabels.length > 0
                ? cfg.fieldLabels.map(String)
                : ['q1'];

            const bubbleDimensionsOverride = Array.isArray(cfg.bubbleDimensions) && cfg.bubbleDimensions.length === 2
                ? [clampInt(cfg.bubbleDimensions[0], 4), clampInt(cfg.bubbleDimensions[1], 4)]
                : null;

            const emptyValueOverride = typeof cfg.emptyValue === 'string' ? cfg.emptyValue : null;

            blocks.push({
                id: nextEditorId('blk'),
                name,
                fieldType: knownType,
                direction,
                bubbleValues,
                origin,
                bubblesGap: roundGap(cfg.bubblesGap ?? 50),
                labelsGap: roundGap(cfg.labelsGap ?? 50),
                fieldLabels,
                bubbleDimensions: bubbleDimensionsOverride,
                emptyValue: emptyValueOverride,
                locked: false,
                hidden: false,
            });
        }
    }

    const customLabels = {};
    if (isPlainObject(raw.customLabels)) {
        for (const [k, v] of Object.entries(raw.customLabels)) {
            if (Array.isArray(v)) customLabels[k] = v.map(String);
        }
    }

    const outputColumns = Array.isArray(raw.outputColumns) ? raw.outputColumns.map(String) : [];

    return {
        pageDimensions,
        bubbleDimensions,
        emptyValue,
        preProcessors,
        blocks,
        customLabels,
        outputColumns,
        hasExplicitTemplate: true,
    };
}

/**
 * Serialize editor state to a canonical, schema-compliant template.json object.
 */
export function exportTemplateJson(state) {
    const out = {
        pageDimensions: [clampInt(state.pageDimensions[0], 64), clampInt(state.pageDimensions[1], 64)],
        bubbleDimensions: [clampInt(state.bubbleDimensions[0], 4), clampInt(state.bubbleDimensions[1], 4)],
        preProcessors: (state.preProcessors || []).map((pp) => ({
            name: pp.name,
            options: sanitizePreprocessorOptions(pp.name, pp.options || {}),
        })),
        fieldBlocks: {},
    };

    if (typeof state.emptyValue === 'string' && state.emptyValue !== '') {
        out.emptyValue = state.emptyValue;
    }

    for (const block of state.blocks || []) {
        const typeDef = block.fieldType && block.fieldType !== '__CUSTOM__'
            ? FIELD_TYPES[block.fieldType]
            : null;

        const matchesTypeValues = Boolean(
            typeDef
            && Array.isArray(block.bubbleValues)
            && block.bubbleValues.length === typeDef.bubbleValues.length
            && block.bubbleValues.every((v, i) => v === typeDef.bubbleValues[i])
        );
        const matchesTypeDir = Boolean(typeDef && block.direction === typeDef.direction);

        const serialized = {};
        if (typeDef && matchesTypeValues && matchesTypeDir) {
            serialized.fieldType = block.fieldType;
        } else {
            // Schema oneOf requires EITHER fieldType OR (bubbleValues + direction)
            serialized.bubbleValues = (block.bubbleValues || ['A', 'B', 'C', 'D']).map(String);
            serialized.direction = block.direction === 'horizontal' ? 'horizontal' : 'vertical';
        }

        serialized.origin = [
            clampInt(block.origin[0], 0),
            clampInt(block.origin[1], 0),
        ];
        serialized.bubblesGap = roundGap(block.bubblesGap);
        serialized.labelsGap = roundGap(block.labelsGap);
        serialized.fieldLabels = (block.fieldLabels || ['q1']).map(String);

        if (Array.isArray(block.bubbleDimensions) && block.bubbleDimensions.length === 2) {
            const [bw, bh] = [clampInt(block.bubbleDimensions[0], 4), clampInt(block.bubbleDimensions[1], 4)];
            if (bw !== out.bubbleDimensions[0] || bh !== out.bubbleDimensions[1]) {
                serialized.bubbleDimensions = [bw, bh];
            }
        }

        if (typeof block.emptyValue === 'string' && block.emptyValue !== (state.emptyValue || '')) {
            serialized.emptyValue = block.emptyValue;
        }

        out.fieldBlocks[block.name] = serialized;
    }

    const customEntries = Object.entries(state.customLabels || {})
        .filter(([k, v]) => k.trim() && Array.isArray(v) && v.length > 0);
    if (customEntries.length > 0) {
        out.customLabels = Object.fromEntries(customEntries.map(([k, v]) => [k, v.map(String)]));
    }

    if (Array.isArray(state.outputColumns) && state.outputColumns.length > 0) {
        out.outputColumns = state.outputColumns.map(String);
    }

    return out;
}

function sanitizePreprocessorOptions(name, opts) {
    if (name === 'CropPage') {
        const k = Array.isArray(opts.morphKernel) ? opts.morphKernel : [10, 10];
        return { morphKernel: [clampInt(k[0], 1), clampInt(k[1], 1)] };
    }
    if (name === 'CropOnMarkers') {
        const res = {
            relativePath: opts.relativePath || 'omr_marker.jpg',
        };
        if (opts.sheetToMarkerWidthRatio !== undefined) res.sheetToMarkerWidthRatio = Number(opts.sheetToMarkerWidthRatio);
        if (opts.min_matching_threshold !== undefined) res.min_matching_threshold = Number(opts.min_matching_threshold);
        if (opts.max_matching_variation !== undefined) res.max_matching_variation = Number(opts.max_matching_variation);
        if (Array.isArray(opts.marker_rescale_range) && opts.marker_rescale_range.length === 2) {
            res.marker_rescale_range = [Number(opts.marker_rescale_range[0]), Number(opts.marker_rescale_range[1])];
        }
        if (opts.marker_rescale_steps !== undefined) res.marker_rescale_steps = Number(opts.marker_rescale_steps);
        if (opts.apply_erode_subtract !== undefined) res.apply_erode_subtract = Boolean(opts.apply_erode_subtract);
        return res;
    }
    if (name === 'FeatureBasedAlignment') {
        const res = { reference: opts.reference || 'reference.jpg' };
        if (opts.maxFeatures !== undefined) res.maxFeatures = clampInt(opts.maxFeatures, 50);
        if (opts.goodMatchPercent !== undefined) res.goodMatchPercent = Number(opts.goodMatchPercent);
        if (opts['2d'] !== undefined) res['2d'] = Boolean(opts['2d']);
        return res;
    }
    if (name === 'Levels') {
        return {
            low: Number(opts.low ?? 0),
            high: Number(opts.high ?? 1),
            gamma: Number(opts.gamma ?? 1),
        };
    }
    if (name === 'MedianBlur') {
        let k = clampInt(opts.kSize ?? 5, 1);
        if (k % 2 === 0) k += 1;
        return { kSize: k };
    }
    if (name === 'GaussianBlur') {
        const rawK = Array.isArray(opts.kSize) ? opts.kSize : [3, 3];
        let kw = clampInt(rawK[0] ?? 3, 1);
        let kh = clampInt(rawK[1] ?? 3, 1);
        if (kw % 2 === 0) kw += 1;
        if (kh % 2 === 0) kh += 1;
        return { kSize: [kw, kh], sigmaX: Number(opts.sigmaX ?? 0) };
    }
    return structuredClone(opts);
}

/**
 * Safely expand fieldLabels without throwing during live editing.
 */
export function safeParseFieldLabels(fieldLabels, key = 'Block') {
    try {
        return { labels: parse_fields(key, fieldLabels || []), error: null };
    } catch (err) {
        return {
            labels: Array.isArray(fieldLabels) && fieldLabels.length ? fieldLabels.map(String) : ['?'],
            error: err.message,
        };
    }
}

/**
 * Compute exact block geometry and bubble coordinates matching FieldBlock in src/template.js.
 */
export function computeBlockGeometry(block, state) {
    const [boxW, boxH] = Array.isArray(block.bubbleDimensions) && block.bubbleDimensions.length === 2
        ? block.bubbleDimensions
        : (state?.bubbleDimensions || [32, 32]);

    const bubbleValues = Array.isArray(block.bubbleValues) && block.bubbleValues.length > 0
        ? block.bubbleValues
        : ['A', 'B', 'C', 'D'];

    const { labels: parsedLabels, error: labelError } = safeParseFieldLabels(block.fieldLabels, block.name);
    const rowCount = Math.max(1, parsedLabels.length);
    const bubbleCount = bubbleValues.length;
    const isVert = block.direction === 'vertical';
    const h = isVert ? 1 : 0;
    const v = isVert ? 0 : 1;

    const bubblesGap = Number(block.bubblesGap) || 1;
    const labelsGap = Number(block.labelsGap) || 1;
    const originX = Number(block.origin?.[0]) || 0;
    const originY = Number(block.origin?.[1]) || 0;

    const valDim = (bubblesGap * (bubbleCount - 1)) + (h === 0 ? boxW : boxH);
    const fieldDim = (labelsGap * (rowCount - 1)) + (v === 0 ? boxW : boxH);
    const width = isVert ? fieldDim : valDim;
    const height = isVert ? valDim : fieldDim;

    return {
        x: originX,
        y: originY,
        width,
        height,
        boxW,
        boxH,
        rowCount,
        bubbleCount,
        isVert,
        bubblesGap,
        labelsGap,
        bubbleValues,
        parsedLabels,
        labelError,
    };
}

/**
 * Generate flat [x, y, ...] bubble top-left coordinates identical to FieldBlock.generate_bubble_grid().
 */
export function generateBlockBubbleCoords(block, state) {
    const geom = computeBlockGeometry(block, state);
    const { x: originX, y: originY, rowCount, bubbleCount, isVert, bubblesGap, labelsGap } = geom;
    const h = isVert ? 1 : 0;
    const v = isVert ? 0 : 1;

    const coords = new Int32Array(rowCount * bubbleCount * 2);
    let offset = 0;
    for (let lIdx = 0; lIdx < rowCount; lIdx++) {
        const leadX = v === 0 ? originX + lIdx * labelsGap : originX;
        const leadY = v === 1 ? originY + lIdx * labelsGap : originY;
        for (let bIdx = 0; bIdx < bubbleCount; bIdx++) {
            const bubX = h === 0 ? leadX + bIdx * bubblesGap : leadX;
            const bubY = h === 1 ? leadY + bIdx * bubblesGap : leadY;
            coords[offset++] = Math.round(bubX);
            coords[offset++] = Math.round(bubY);
        }
    }
    return { geom, coords };
}

/**
 * Exact 2-point bounding box -> FieldBlock { origin, bubblesGap, labelsGap } solver.
 */
export function solveGridFromBounds(x1, y1, x2, y2, boxW, boxH, rowCount, bubbleCount, direction) {
    const minX = Math.max(0, Math.round(Math.min(x1, x2)));
    const minY = Math.max(0, Math.round(Math.min(y1, y2)));
    const spanW = Math.max(boxW, Math.abs(x2 - x1));
    const spanH = Math.max(boxH, Math.abs(y2 - y1));

    const isVert = direction === 'vertical';
    const horizCount = isVert ? rowCount : bubbleCount;
    const vertCount = isVert ? bubbleCount : rowCount;

    const horizGap = horizCount > 1
        ? roundGap((spanW - boxW) / (horizCount - 1))
        : roundGap(boxW + 14);
    const vertGap = vertCount > 1
        ? roundGap((spanH - boxH) / (vertCount - 1))
        : roundGap(boxH + 14);

    return {
        origin: [minX, minY],
        bubblesGap: Math.max(1, isVert ? vertGap : horizGap),
        labelsGap: Math.max(1, isVert ? horizGap : vertGap),
    };
}

/**
 * Build schema-valid fieldLabels from prefix + start + count.
 * Avoids "q1..1" (invalid) and expands prefixes containing digits (e.g. "sec1_q")
 * because FIELD_STRING_REGEX_GROUPS requires prefix to match [^0-9.]+.
 */
export function buildFieldLabels(prefix, startIndex, count) {
    const cleanPrefix = String(prefix || 'q').replace(/\./g, '_').trim() || 'q';
    const start = Math.max(0, Math.round(Number(startIndex) || 1));
    const n = Math.max(1, Math.round(Number(count) || 1));

    if (n === 1) {
        return [`${cleanPrefix}${start}`];
    }
    if (SAFE_RANGE_PREFIX_RE.test(cleanPrefix)) {
        return [`${cleanPrefix}${start}..${start + n - 1}`];
    }
    // Prefix contains digits (e.g. sec1_q) -> explicit array satisfies ^[^.]+$
    const arr = [];
    for (let i = 0; i < n; i++) arr.push(`${cleanPrefix}${start + i}`);
    return arr;
}

/**
 * Inspect existing labels to suggest the next non-overlapping range for a prefix.
 */
export function suggestNextLabelRange(state, basePrefix = 'q', count = 10) {
    const cleanPrefix = String(basePrefix || 'q').replace(/\./g, '_').trim() || 'q';
    let maxNum = 0;
    for (const block of state.blocks || []) {
        const { labels } = safeParseFieldLabels(block.fieldLabels, block.name);
        for (const lbl of labels) {
            const match = lbl.match(FIELD_LABEL_NUMBER_REGEX);
            if (match && match[1] === cleanPrefix) {
                const num = parseInt(match[2], 10);
                if (Number.isFinite(num) && num > maxNum) maxNum = num;
            }
        }
    }
    const start = maxNum + 1;
    return {
        prefix: cleanPrefix,
        start,
        count,
        fieldLabels: buildFieldLabels(cleanPrefix, start, count),
    };
}

export function suggestUniqueBlockName(state, baseName = 'Block') {
    const existing = new Set((state.blocks || []).map((b) => b.name));
    const clean = String(baseName || 'Block').replace(/\d+$/, '') || 'Block';
    let idx = 1;
    while (existing.has(`${clean}${idx}`)) idx += 1;
    return `${clean}${idx}`;
}

export function getBlockColor(block) {
    if (block.fieldType && BLOCK_TYPE_COLORS[block.fieldType]) {
        return BLOCK_TYPE_COLORS[block.fieldType];
    }
    return BLOCK_TYPE_COLORS.__CUSTOM__;
}

/**
 * Create a new block from a preset key, either at an explicit { x, y } origin
 * or fitted to a 2-point { x1, y1, x2, y2 } rectangle.
 */
export function addBlockFromPreset(state, presetKey, placement = {}, overrides = {}) {
    const preset = QUESTION_PRESETS[presetKey] || QUESTION_PRESETS.QTYPE_MCQ4;
    const next = cloneState(state);

    const name = overrides.name && !next.blocks.some((b) => b.name === overrides.name)
        ? overrides.name
        : suggestUniqueBlockName(next, overrides.baseName || preset.defaultBlockName);

    const count = Math.max(1, Math.round(Number(overrides.count ?? preset.defaultCount) || 1));
    let fieldLabels;
    if (Array.isArray(overrides.fieldLabels) && overrides.fieldLabels.length > 0) {
        fieldLabels = overrides.fieldLabels.map(String);
    } else if (preset.singleLabel && count === 1 && !overrides.prefix) {
        const used = new Set(collectAllParsedLabels(next));
        let lbl = preset.singleLabel;
        let suffix = 2;
        while (used.has(lbl)) {
            lbl = `${preset.singleLabel}_${suffix++}`;
        }
        fieldLabels = [lbl];
    } else {
        const prefix = overrides.prefix ?? preset.defaultPrefix;
        const suggested = suggestNextLabelRange(next, prefix, count);
        fieldLabels = overrides.start !== undefined
            ? buildFieldLabels(prefix, overrides.start, count)
            : suggested.fieldLabels;
    }

    const bubbleValues = Array.isArray(overrides.bubbleValues) && overrides.bubbleValues.length > 0
        ? overrides.bubbleValues.map(String)
        : preset.bubbleValues.slice();

    const direction = overrides.direction || preset.direction;
    const [boxW, boxH] = overrides.bubbleDimensions || next.bubbleDimensions;
    const { labels: parsed } = safeParseFieldLabels(fieldLabels, name);

    let origin;
    let bubblesGap;
    let labelsGap;

    if (
        placement.x1 !== undefined && placement.y1 !== undefined
        && placement.x2 !== undefined && placement.y2 !== undefined
        && (Math.abs(placement.x2 - placement.x1) > boxW || Math.abs(placement.y2 - placement.y1) > boxH)
    ) {
        const solved = solveGridFromBounds(
            placement.x1, placement.y1, placement.x2, placement.y2,
            boxW, boxH, parsed.length, bubbleValues.length, direction
        );
        origin = solved.origin;
        bubblesGap = solved.bubblesGap;
        labelsGap = solved.labelsGap;
    } else {
        const [pageW, pageH] = next.pageDimensions;
        const rawX = placement.x ?? placement.x1 ?? Math.round(pageW * 0.12);
        const rawY = placement.y ?? placement.y1 ?? Math.round(pageH * 0.14);
        origin = [clampInt(rawX, 0, Math.max(0, pageW - boxW)), clampInt(rawY, 0, Math.max(0, pageH - boxH))];
        bubblesGap = roundGap(overrides.bubblesGap ?? preset.defaultBubblesGap);
        labelsGap = roundGap(overrides.labelsGap ?? preset.defaultLabelsGap);
    }

    const block = {
        id: nextEditorId('blk'),
        name,
        fieldType: preset.fieldType,
        direction,
        bubbleValues,
        origin,
        bubblesGap,
        labelsGap,
        fieldLabels,
        bubbleDimensions: overrides.bubbleDimensions ? [...overrides.bubbleDimensions] : null,
        emptyValue: typeof overrides.emptyValue === 'string' ? overrides.emptyValue : null,
        locked: false,
        hidden: false,
    };

    next.blocks.push(block);

    // Optional automatic customLabels concatenation (e.g. Roll_Number, Student_Name)
    const customName = overrides.combineCustomLabel ?? (overrides.autoCombine ? preset.autoCustomLabel : null);
    if (customName && typeof customName === 'string' && customName.trim()) {
        let key = customName.trim();
        let idx = 2;
        while (Object.prototype.hasOwnProperty.call(next.customLabels, key)) {
            key = `${customName.trim()}_${idx++}`;
        }
        next.customLabels[key] = fieldLabels.slice();
    }

    return { state: next, block };
}

/**
 * Create a composite Signed Numerical question (Sign [+/-] + N integer columns + customLabel).
 */
export function createSignedNumericalMacro(state, {
    origin = [200, 200],
    digitCount = 3,
    prefix = 'num',
    customLabelName = 'Numerical_Q1',
    bubblesGap = 46,
    labelsGap = 52,
} = {}) {
    let cur = cloneState(state);
    const signLabel = `${prefix}_sign`;
    const signRes = addBlockFromPreset(cur, 'CUSTOM', { x: origin[0], y: origin[1] }, {
        baseName: 'NumSign',
        bubbleValues: ['+', '-'],
        direction: 'vertical',
        fieldLabels: [signLabel],
        bubblesGap,
        labelsGap,
    });
    cur = signRes.state;

    const digitLabels = buildFieldLabels(`${prefix}_d`, 1, Math.max(1, digitCount));
    const digitsRes = addBlockFromPreset(cur, 'QTYPE_INT', {
        x: origin[0] + labelsGap,
        y: origin[1],
    }, {
        baseName: 'NumDigits',
        fieldLabels: digitLabels,
        bubblesGap,
        labelsGap,
    });
    cur = digitsRes.state;

    let key = String(customLabelName || 'Numerical').trim() || 'Numerical';
    let idx = 2;
    while (Object.prototype.hasOwnProperty.call(cur.customLabels, key)) {
        key = `${customLabelName}_${idx++}`;
    }
    cur.customLabels[key] = [signLabel, ...digitLabels];

    return {
        state: cur,
        blockIds: [signRes.block.id, digitsRes.block.id],
        customLabelKey: key,
    };
}

/**
 * Generate multiple aligned columns of questions (e.g., 100 MCQs across 4 columns of 25).
 */
export function generateMultiColumnBlocks(state, {
    totalQuestions = 100,
    perColumn = 25,
    startNumber = 1,
    prefix = 'q',
    presetKey = 'QTYPE_MCQ4',
    marginX = 120,
    marginY = 260,
    columnGap = 72,
    bubblesGap = null,
    labelsGap = null,
} = {}) {
    const preset = QUESTION_PRESETS[presetKey] || QUESTION_PRESETS.QTYPE_MCQ4;
    let cur = cloneState(state);
    const [pageW, pageH] = cur.pageDimensions;
    const [boxW, boxH] = cur.bubbleDimensions;

    const total = Math.max(1, Math.round(Number(totalQuestions) || 20));
    const rowsPerCol = Math.max(1, Math.round(Number(perColumn) || 10));
    const colCount = Math.ceil(total / rowsPerCol);

    const bGap = roundGap(bubblesGap ?? preset.defaultBubblesGap);
    const lGap = roundGap(labelsGap ?? preset.defaultLabelsGap);
    const colWidth = preset.direction === 'horizontal'
        ? (preset.bubbleValues.length - 1) * bGap + boxW
        : (rowsPerCol - 1) * lGap + boxW;

    const createdIds = [];
    let currentStart = Math.max(0, Math.round(Number(startNumber) || 1));
    let remaining = total;

    for (let c = 0; c < colCount; c++) {
        const countInCol = Math.min(rowsPerCol, remaining);
        const x = clampInt(marginX + c * (colWidth + columnGap), 0, Math.max(0, pageW - boxW));
        const y = clampInt(marginY, 0, Math.max(0, pageH - boxH));

        const res = addBlockFromPreset(cur, presetKey, { x, y }, {
            baseName: `${preset.defaultBlockName}_Col`,
            prefix,
            start: currentStart,
            count: countInCol,
            bubblesGap: bGap,
            labelsGap: lGap,
        });
        cur = res.state;
        createdIds.push(res.block.id);

        currentStart += countInCol;
        remaining -= countInCol;
    }

    return { state: cur, blockIds: createdIds };
}

/**
 * Duplicate selected blocks, auto-incrementing both block names and field label ranges.
 */
export function duplicateBlocks(state, blockIds, offset = null) {
    const idSet = new Set(blockIds);
    const targets = state.blocks.filter((b) => idSet.has(b.id));
    if (targets.length === 0) return { state, blockIds: [] };

    const next = cloneState(state);
    const [pageW, pageH] = next.pageDimensions;
    const newIds = [];

    for (const orig of targets) {
        const geom = computeBlockGeometry(orig, next);
        const dx = offset ? offset[0] : Math.round(geom.width + 48);
        const dy = offset ? offset[1] : 0;

        let newX = orig.origin[0] + dx;
        let newY = orig.origin[1] + dy;
        if (newX + geom.width > pageW) {
            newX = Math.max(0, Math.min(orig.origin[0] + 24, pageW - Math.ceil(geom.width)));
            newY = Math.max(0, Math.min(orig.origin[1] + 24, pageH - Math.ceil(geom.height)));
        }

        // Smart-increment fieldLabels if they share a numbered prefix
        const { labels } = safeParseFieldLabels(orig.fieldLabels, orig.name);
        const firstMatch = labels[0]?.match(FIELD_LABEL_NUMBER_REGEX);
        let newFieldLabels;
        if (firstMatch) {
            const suggested = suggestNextLabelRange(next, firstMatch[1], labels.length);
            newFieldLabels = suggested.fieldLabels;
        } else {
            newFieldLabels = labels.map((l) => `${l}_copy`);
        }

        const copy = {
            ...cloneState(orig),
            id: nextEditorId('blk'),
            name: suggestUniqueBlockName(next, orig.name),
            origin: [clampInt(newX, 0), clampInt(newY, 0)],
            fieldLabels: newFieldLabels,
            locked: false,
        };
        next.blocks.push(copy);
        newIds.push(copy.id);
    }

    return { state: next, blockIds: newIds };
}

/**
 * Split a block into two blocks at 1-based row index `splitAfterCount` (e.g., split 20 rows after 10 -> 1..10 and 11..20).
 */
export function splitBlockAtRow(state, blockId, splitAfterCount) {
    const idx = state.blocks.findIndex((b) => b.id === blockId);
    if (idx === -1) return { state, blockIds: [] };

    const next = cloneState(state);
    const block = next.blocks[idx];
    const geom = computeBlockGeometry(block, next);
    const labels = geom.parsedLabels;
    const splitAt = Math.max(1, Math.min(labels.length - 1, Math.round(splitAfterCount)));
    if (labels.length < 2) return { state, blockIds: [blockId] };

    const part1Labels = compactLabelList(labels.slice(0, splitAt));
    const part2Labels = compactLabelList(labels.slice(splitAt));

    const secondOrigin = geom.isVert
        ? [Math.round(block.origin[0] + splitAt * geom.labelsGap), block.origin[1]]
        : [block.origin[0], Math.round(block.origin[1] + splitAt * geom.labelsGap)];

    block.fieldLabels = part1Labels;
    const secondBlock = {
        ...cloneState(block),
        id: nextEditorId('blk'),
        name: suggestUniqueBlockName(next, `${block.name}_part`),
        origin: secondOrigin,
        fieldLabels: part2Labels,
    };

    next.blocks.splice(idx + 1, 0, secondBlock);
    return { state: next, blockIds: [block.id, secondBlock.id] };
}

/**
 * Compact an array of consecutive numbered labels (e.g., ['q1','q2','q3']) into ['q1..3']
 * when the prefix is range-safe; otherwise keep explicit labels.
 */
export function compactLabelList(labels) {
    if (!Array.isArray(labels) || labels.length <= 1) return labels ? labels.slice() : [];
    const first = labels[0].match(FIELD_LABEL_NUMBER_REGEX);
    if (!first || !SAFE_RANGE_PREFIX_RE.test(first[1])) return labels.slice();

    const prefix = first[1];
    const start = parseInt(first[2], 10);
    for (let i = 1; i < labels.length; i++) {
        if (labels[i] !== `${prefix}${start + i}`) return labels.slice();
    }
    return [`${prefix}${start}..${start + labels.length - 1}`];
}

/**
 * Adjust the question/row count of a block cleanly (e.g., +1 / -1 question stepper).
 */
export function resizeBlockRowCount(state, blockId, newCount) {
    const next = cloneState(state);
    const block = next.blocks.find((b) => b.id === blockId);
    if (!block) return state;

    const targetCount = Math.max(1, Math.round(Number(newCount) || 1));
    const { labels } = safeParseFieldLabels(block.fieldLabels, block.name);
    if (labels.length === targetCount) return state;

    const firstMatch = labels[0]?.match(FIELD_LABEL_NUMBER_REGEX);
    if (firstMatch) {
        const prefix = firstMatch[1];
        const start = parseInt(firstMatch[2], 10);
        block.fieldLabels = buildFieldLabels(prefix, start, targetCount);
    } else if (targetCount < labels.length) {
        block.fieldLabels = labels.slice(0, targetCount);
    } else {
        const extended = labels.slice();
        const base = labels[0] || 'f';
        for (let i = labels.length + 1; i <= targetCount; i++) {
            extended.push(`${base}_${i}`);
        }
        block.fieldLabels = extended;
    }
    return next;
}

export function deleteBlocks(state, blockIds, { cleanReferences = true } = {}) {
    const idSet = new Set(blockIds);
    const removed = state.blocks.filter((b) => idSet.has(b.id));
    if (removed.length === 0) return state;

    const next = cloneState(state);
    const removedLabels = new Set();
    for (const b of removed) {
        const { labels } = safeParseFieldLabels(b.fieldLabels, b.name);
        labels.forEach((l) => removedLabels.add(l));
    }

    next.blocks = next.blocks.filter((b) => !idSet.has(b.id));

    if (cleanReferences && removedLabels.size > 0) {
        const removedCustomKeys = new Set();
        for (const [ck, rawArr] of Object.entries(next.customLabels)) {
            const { labels } = safeParseFieldLabels(rawArr, ck);
            const remaining = labels.filter((l) => !removedLabels.has(l));
            if (remaining.length === 0) {
                delete next.customLabels[ck];
                removedCustomKeys.add(ck);
            } else if (remaining.length !== labels.length) {
                next.customLabels[ck] = compactLabelList(remaining);
            }
        }
        if (next.outputColumns.length > 0) {
            const { labels: cols } = safeParseFieldLabels(next.outputColumns, 'outputColumns');
            const filtered = cols.filter((c) => !removedLabels.has(c) && !removedCustomKeys.has(c));
            next.outputColumns = compactLabelList(filtered);
        }
    }

    return next;
}

export function renameBlock(state, blockId, newName) {
    const trimmed = String(newName || '').trim();
    if (!trimmed) return { state, error: 'Block name cannot be empty.' };
    if (state.blocks.some((b) => b.id !== blockId && b.name === trimmed)) {
        return { state, error: `Block name '${trimmed}' already exists.` };
    }
    const next = cloneState(state);
    const target = next.blocks.find((b) => b.id === blockId);
    if (!target) return { state, error: 'Block not found.' };
    target.name = trimmed;
    return { state: next, error: null };
}

/**
 * Multi-block alignment, distribution, and gap matching.
 */
export function alignAndDistributeBlocks(state, blockIds, mode) {
    const idSet = new Set(blockIds);
    const next = cloneState(state);
    const targets = next.blocks.filter((b) => idSet.has(b.id) && !b.locked);
    if (targets.length < 2) return state;

    const entries = targets.map((b) => ({ block: b, geom: computeBlockGeometry(b, next) }));

    if (mode === 'align-left') {
        const minX = Math.min(...entries.map((e) => e.geom.x));
        entries.forEach((e) => { e.block.origin[0] = Math.round(minX); });
    } else if (mode === 'align-right') {
        const maxR = Math.max(...entries.map((e) => e.geom.x + e.geom.width));
        entries.forEach((e) => { e.block.origin[0] = Math.max(0, Math.round(maxR - e.geom.width)); });
    } else if (mode === 'align-top') {
        const minY = Math.min(...entries.map((e) => e.geom.y));
        entries.forEach((e) => { e.block.origin[1] = Math.round(minY); });
    } else if (mode === 'align-bottom') {
        const maxB = Math.max(...entries.map((e) => e.geom.y + e.geom.height));
        entries.forEach((e) => { e.block.origin[1] = Math.max(0, Math.round(maxB - e.geom.height)); });
    } else if (mode === 'distribute-h' && entries.length >= 3) {
        entries.sort((a, b) => a.geom.x - b.geom.x);
        const firstX = entries[0].geom.x;
        const lastX = entries[entries.length - 1].geom.x;
        const step = (lastX - firstX) / (entries.length - 1);
        entries.forEach((e, i) => { e.block.origin[0] = Math.round(firstX + i * step); });
    } else if (mode === 'distribute-v' && entries.length >= 3) {
        entries.sort((a, b) => a.geom.y - b.geom.y);
        const firstY = entries[0].geom.y;
        const lastY = entries[entries.length - 1].geom.y;
        const step = (lastY - firstY) / (entries.length - 1);
        entries.forEach((e, i) => { e.block.origin[1] = Math.round(firstY + i * step); });
    } else if (mode === 'match-gaps') {
        const ref = entries[0].block;
        entries.slice(1).forEach((e) => {
            e.block.bubblesGap = ref.bubblesGap;
            e.block.labelsGap = ref.labelsGap;
        });
    } else if (mode === 'match-bubble-size') {
        const refDims = entries[0].block.bubbleDimensions;
        entries.slice(1).forEach((e) => {
            e.block.bubbleDimensions = refDims ? [...refDims] : null;
        });
    }

    return next;
}

/**
 * Update pageDimensions and optionally scale all blocks proportionally.
 */
export function rescalePageDimensions(state, newDims, { scaleBlocks = true } = {}) {
    const newW = clampInt(newDims[0], 64);
    const newH = clampInt(newDims[1], 64);
    const next = cloneState(state);
    const [oldW, oldH] = next.pageDimensions;
    next.pageDimensions = [newW, newH];

    if (scaleBlocks && oldW > 0 && oldH > 0) {
        const sx = newW / oldW;
        const sy = newH / oldH;
        next.bubbleDimensions = [
            clampInt(next.bubbleDimensions[0] * sx, 4),
            clampInt(next.bubbleDimensions[1] * sy, 4),
        ];
        for (const block of next.blocks) {
            block.origin = [
                clampInt(block.origin[0] * sx, 0),
                clampInt(block.origin[1] * sy, 0),
            ];
            const isVert = block.direction === 'vertical';
            block.bubblesGap = roundGap(block.bubblesGap * (isVert ? sy : sx));
            block.labelsGap = roundGap(block.labelsGap * (isVert ? sx : sy));
            if (Array.isArray(block.bubbleDimensions)) {
                block.bubbleDimensions = [
                    clampInt(block.bubbleDimensions[0] * sx, 4),
                    clampInt(block.bubbleDimensions[1] * sy, 4),
                ];
            }
        }
    }

    return next;
}

export function collectAllParsedLabels(state) {
    const all = [];
    for (const block of state.blocks || []) {
        const { labels } = safeParseFieldLabels(block.fieldLabels, block.name);
        all.push(...labels);
    }
    return all;
}

/**
 * Mirror Template.parse_custom_labels + Template.fill_output_columns for the Output Columns UI.
 */
export function getAvailableOutputColumns(state) {
    const allFieldLabels = new Set(collectAllParsedLabels(state));
    const allCustomMembers = new Set();
    const customLabelNames = Object.keys(state.customLabels || {});

    for (const [k, rawArr] of Object.entries(state.customLabels || {})) {
        const { labels } = safeParseFieldLabels(rawArr, k);
        labels.forEach((l) => allCustomMembers.add(l));
    }

    const nonCustomLabels = [];
    for (const lbl of allFieldLabels) {
        if (!allCustomMembers.has(lbl)) nonCustomLabels.push(lbl);
    }

    const autoSortedColumns = [...nonCustomLabels, ...customLabelNames]
        .map((col) => ({ col, key: String(custom_sort_output_columns(col)) }))
        .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
        .map((item) => item.col);

    return {
        allFieldLabels: Array.from(allFieldLabels),
        nonCustomLabels,
        customLabelNames,
        autoSortedColumns,
    };
}

/**
 * Full real-time diagnostics: schema validation, out-of-bounds checks,
 * duplicate labels, physical block overlaps, and orphaned customLabels/outputColumns.
 */
export function validateEditorState(state) {
    const errors = [];
    const warnings = [];
    const blockIssues = new Map(); // blockId -> { severity: 'error'|'warning', messages: [] }

    const markBlock = (blockId, severity, message) => {
        const cur = blockIssues.get(blockId) || { severity: 'warning', messages: [] };
        if (severity === 'error') cur.severity = 'error';
        cur.messages.push(message);
        blockIssues.set(blockId, cur);
    };

    const [pageW, pageH] = state.pageDimensions;
    const seenLabels = new Map(); // label -> blockName
    const rects = [];

    if (!state.blocks || state.blocks.length === 0) {
        errors.push({ blockId: null, message: 'Add at least one question/field block before exporting.' });
    }

    for (const block of state.blocks || []) {
        const geom = computeBlockGeometry(block, state);
        if (geom.labelError) {
            const msg = `Block "${block.name}": ${geom.labelError}`;
            errors.push({ blockId: block.id, message: msg });
            markBlock(block.id, 'error', msg);
        }

        if (geom.x < 0 || geom.y < 0 || geom.x + geom.width > pageW || geom.y + geom.height > pageH) {
            const msg = `Block "${block.name}" extends to (${Math.round(geom.x + geom.width)}, ${Math.round(geom.y + geom.height)}), outside pageDimensions [${pageW}, ${pageH}].`;
            errors.push({ blockId: block.id, message: msg });
            markBlock(block.id, 'error', msg);
        }

        for (const lbl of geom.parsedLabels) {
            if (seenLabels.has(lbl)) {
                const msg = `Duplicate field label "${lbl}" in "${block.name}" and "${seenLabels.get(lbl)}".`;
                errors.push({ blockId: block.id, message: msg });
                markBlock(block.id, 'error', msg);
            } else {
                seenLabels.set(lbl, block.name);
            }
        }

        rects.push({ block, geom });
    }

    // Physical bounding-box overlap check between blocks
    for (let i = 0; i < rects.length; i++) {
        for (let j = i + 1; j < rects.length; j++) {
            const a = rects[i];
            const b = rects[j];
            const overlaps = a.geom.x < b.geom.x + b.geom.width
                && a.geom.x + a.geom.width > b.geom.x
                && a.geom.y < b.geom.y + b.geom.height
                && a.geom.y + a.geom.height > b.geom.y;
            if (overlaps) {
                const msg = `Blocks "${a.block.name}" and "${b.block.name}" physically overlap on the sheet.`;
                warnings.push({ blockId: a.block.id, message: msg });
                markBlock(a.block.id, 'warning', msg);
                markBlock(b.block.id, 'warning', msg);
            }
        }
    }

    // Check customLabels references
    for (const [ck, rawArr] of Object.entries(state.customLabels || {})) {
        const { labels, error } = safeParseFieldLabels(rawArr, `customLabels.${ck}`);
        if (error) {
            errors.push({ blockId: null, message: `Custom label "${ck}": ${error}` });
            continue;
        }
        const missing = labels.filter((l) => !seenLabels.has(l));
        if (missing.length > 0) {
            warnings.push({
                blockId: null,
                message: `Custom label "${ck}" references missing field(s): ${missing.slice(0, 4).join(', ')}${missing.length > 4 ? '…' : ''}.`,
            });
        }
    }

    // Check outputColumns references
    if (Array.isArray(state.outputColumns) && state.outputColumns.length > 0) {
        const validCols = new Set([
            ...seenLabels.keys(),
            ...Object.keys(state.customLabels || {}),
        ]);
        const { labels: cols, error } = safeParseFieldLabels(state.outputColumns, 'outputColumns');
        if (error) {
            errors.push({ blockId: null, message: `outputColumns: ${error}` });
        } else {
            const missingCols = cols.filter((c) => !validCols.has(c));
            if (missingCols.length > 0) {
                warnings.push({
                    blockId: null,
                    message: `outputColumns references unknown field(s): ${missingCols.slice(0, 4).join(', ')}${missingCols.length > 4 ? '…' : ''}.`,
                });
            }
        }
    }

    // Run engine's authoritative validate_template_json on serialized output
    if (state.blocks && state.blocks.length > 0) {
        try {
            const exported = exportTemplateJson(state);
            validate_template_json(exported, 'template.json');
        } catch (err) {
            const msg = err.message;
            if (!errors.some((e) => e.message === msg)) {
                errors.push({ blockId: null, message: msg });
            }
        }
    }

    return {
        valid: errors.length === 0,
        errors,
        warnings,
        blockIssues,
    };
}
