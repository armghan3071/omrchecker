/**
 * src/utils/validations.js
 * P6.4: lightweight, zero-dependency runtime validators.
 *
 * These guard the three JSON entry points (template/config/evaluation) before
 * the pipeline touches them, so a typo fails fast with a path and field name
 * instead of producing a header-only CSV or a blank grade.
 */
import logger from '../logger.js';
import { FIELD_TYPES } from '../constants.js';
import { PROCESSOR_MANAGER } from '../processors/manager.js';
import { parse_fields, parse_float_or_fraction } from './parsing.js';

const KNOWN_PROCESSORS = new Set([
    'CropOnMarkers',
    'FeatureBasedAlignment',
    'Levels',
    'MedianBlur',
    'GaussianBlur',
]);

function isKnownProcessor(name) {
    if (typeof name !== 'string' || !name) return false;
    return Boolean(PROCESSOR_MANAGER?.getProcessor?.(name)) || KNOWN_PROCESSORS.has(name);
}

function fail(message) {
    throw new Error(message);
}

function isInt(value) {
    return typeof value === 'number' && Number.isInteger(value);
}

function isPair(value) {
    return Array.isArray(value) && value.length === 2 && value.every(isInt);
}

// FieldBlock rounds bubble coordinates, so float origins have always worked.
function isPoint(value) {
    return Array.isArray(value) && value.length === 2
        && value.every((n) => typeof n === 'number' && Number.isFinite(n));
}

// Template falls back to these when the JSON omits them; validate only what
// the author actually declared so existing templates keep working.
const DEFAULT_PAGE_DIMENSIONS = [1640, 2332];
const DEFAULT_BUBBLE_DIMENSIONS = [32, 32];

function resolveDimensions(json, path) {
    const page = json.pageDimensions ?? DEFAULT_PAGE_DIMENSIONS;
    if (!isPair(page)) {
        fail(`${path}: 'pageDimensions' must be [width, height] integer pair.`);
    }
    const [pageW, pageH] = page;
    if (pageW < 64 || pageH < 64) {
        fail(`${path}: 'pageDimensions' must be at least 64x64 (got ${pageW}x${pageH}).`);
    }

    const bubble = json.bubbleDimensions ?? DEFAULT_BUBBLE_DIMENSIONS;
    if (!isPair(bubble)) {
        fail(`${path}: 'bubbleDimensions' must be [width, height] integer pair.`);
    }
    const [bubbleW, bubbleH] = bubble;
    if (bubbleW < 4 || bubbleH < 4) {
        fail(`${path}: 'bubbleDimensions' must be at least 4x4 (got ${bubbleW}x${bubbleH}).`);
    }

    return [pageW, pageH];
}

function checkPreProcessors(json, path) {
    if (!Array.isArray(json.preProcessors)) {
        fail(`${path}: 'preProcessors' must be an array.`);
    }

    json.preProcessors.forEach((pp, index) => {
        const name = pp?.name;
        if (!isKnownProcessor(name)) {
            fail(`${path}: preProcessors[${index}] has unknown name '${name}'.`);
        }
        const options = pp.options || {};

        if (name === 'CropOnMarkers') {
            // The marker image usually arrives with the run (the UI's marker
            // input), and both CropOnMarkers and the worker fall back to
            // 'omr_marker.jpg' when no path is declared. Only an explicitly
            // empty list is unusable.
            const rp = options.relativePath;
            const undeclared = rp === undefined || rp === null
                || (typeof rp === 'string' && rp.trim().length === 0);
            const validArray = Array.isArray(rp) && rp.length > 0
                && rp.every((item) => typeof item === 'string' && item.trim().length > 0);
            if (!undeclared && typeof rp !== 'string' && !validArray) {
                fail(
                    `${path}: preProcessors[${index}] (CropOnMarkers) 'relativePath' must be a string `
                    + 'or a non-empty array of strings; omit it to use the marker image passed at run time.'
                );
            }
        }
        if (name === 'FeatureBasedAlignment' && (typeof options.reference !== 'string' || !options.reference)) {
            fail(`${path}: preProcessors[${index}] (FeatureBasedAlignment) needs a non-empty 'reference'.`);
        }
        if (name === 'Levels') {
            const low = options.low ?? 0;
            const high = options.high ?? 1;
            if (!(low >= 0 && high <= 1 && low < high)) {
                fail(`${path}: preProcessors[${index}] (Levels) needs 0 <= low < high <= 1 (got low=${low}, high=${high}).`);
            }
        }
        if (name === 'MedianBlur') {
            const kSize = options.kSize ?? 5;
            if (!isInt(kSize) || kSize < 1 || kSize % 2 === 0) {
                fail(`${path}: preProcessors[${index}] (MedianBlur) needs an odd positive 'kSize' (got ${kSize}).`);
            }
        }
        if (name === 'GaussianBlur') {
            const kSize = options.kSize ?? [3, 3];
            const valid = Array.isArray(kSize) && kSize.length === 2
                && kSize.every((k) => isInt(k) && k >= 1 && k % 2 === 1);
            if (!valid) {
                fail(`${path}: preProcessors[${index}] (GaussianBlur) needs odd positive 'kSize' pair (got ${JSON.stringify(kSize)}).`);
            }
        }
    });
}

/**
 * P6.4: the #1 authoring mistake - bubble coordinates drawn for a 300-DPI
 * scan while `pageDimensions` still says 1640x2332 - silently graded as
 * blank before. Recompute the block extent the same way FieldBlock does.
 */
function checkBlockBounds(blockName, block, json, pageW, pageH, path) {
    if (!Array.isArray(block.fieldLabels)) return;
    const typeDef = (block.fieldType && FIELD_TYPES[block.fieldType]) || null;
    const bubbleValues = block.bubbleValues ?? typeDef?.bubbleValues;
    if (!Array.isArray(bubbleValues) || bubbleValues.length === 0) return;

    const parsedLabels = parse_fields(`fieldBlocks.${blockName}`, block.fieldLabels);
    const rowCount = parsedLabels.length;
    const bubbleCount = bubbleValues.length;
    const labelsGap = Number(block.labelsGap) || 0;
    const bubblesGap = Number(block.bubblesGap) || 0;
    const effectiveDir = block.direction ?? typeDef?.direction ?? 'vertical';
    const isVert = effectiveDir !== 'horizontal';
    const [boxW, boxH] = block.bubbleDimensions ?? json.bubbleDimensions ?? DEFAULT_BUBBLE_DIMENSIONS;

    const h = isVert ? 1 : 0;
    const v = isVert ? 0 : 1;
    const valDim = (bubblesGap * (bubbleCount - 1)) + (h === 0 ? boxW : boxH);
    const fieldDim = (labelsGap * (rowCount - 1)) + (v === 0 ? boxW : boxH);
    const [dimW, dimH] = isVert ? [fieldDim, valDim] : [valDim, fieldDim];

    const [originX, originY] = block.origin;
    if (originX + dimW > pageW || originY + dimH > pageH) {
        fail(
            `${path}: fieldBlocks.${blockName} extends to `
            + `(${Math.round(originX + dimW)}, ${Math.round(originY + dimH)}) but pageDimensions is `
            + `[${pageW}, ${pageH}]. Check the coordinates' scale.`
        );
    }
}

const FIELD_BLOCK_EXAMPLE = '"fieldBlocks": { "MCQ": { "origin": [300, 300], "bubblesGap": 58, '
    + '"labelsGap": 62, "fieldType": "QTYPE_MCQ4", "fieldLabels": ["q1..10"] } }';

/**
 * P6.6: say what was found, not just what was expected. A template that has
 * no `fieldBlocks` key (or an array of blocks) used to fail with a message
 * that named the worker's internal path and nothing else.
 */
function describeFieldBlocks(value, json) {
    if (Array.isArray(value)) {
        return `an array of ${value.length} item(s); wrap them in a named object, e.g. ${FIELD_BLOCK_EXAMPLE}`;
    }
    if (value === null) return `null; e.g. ${FIELD_BLOCK_EXAMPLE}`;
    if (value === undefined) {
        const keys = Object.keys(json).join(', ') || 'none';
        return `missing (top-level keys found: ${keys}); e.g. ${FIELD_BLOCK_EXAMPLE}`;
    }
    return `a ${typeof value}; e.g. ${FIELD_BLOCK_EXAMPLE}`;
}

function checkFieldBlocks(json, path) {
    const fieldBlocks = json.fieldBlocks;
    if (fieldBlocks === null || fieldBlocks === undefined
        || typeof fieldBlocks !== 'object' || Array.isArray(fieldBlocks)) {
        fail(
            `${path}: 'fieldBlocks' must be an object of blocks, keyed by block name `
            + `(got ${describeFieldBlocks(fieldBlocks, json)}).`
        );
    }

    const entries = Object.entries(json.fieldBlocks);
    if (entries.length === 0) {
        fail(`${path}: 'fieldBlocks' must contain at least one block.`);
    }

    const [pageW, pageH] = json.pageDimensions ?? DEFAULT_PAGE_DIMENSIONS;

    for (const [blockName, block] of entries) {
        const prefix = `${path}: fieldBlocks.${blockName}`;
        if (!isPoint(block.origin) || block.origin.some((n) => n < 0)) {
            fail(`${prefix}.origin must be a non-negative [x, y] number pair.`);
        }
        if (block.bubblesGap !== undefined && !(typeof block.bubblesGap === 'number' && block.bubblesGap > 0)) {
            fail(`${prefix}.bubblesGap must be a positive number.`);
        }
        if (block.labelsGap !== undefined && !(typeof block.labelsGap === 'number' && block.labelsGap > 0)) {
            fail(`${prefix}.labelsGap must be a positive number.`);
        }
        if (!Array.isArray(block.fieldLabels) || block.fieldLabels.length === 0) {
            fail(`${prefix}.fieldLabels must be a non-empty array.`);
        }
        if (block.direction !== undefined && !['horizontal', 'vertical'].includes(block.direction)) {
            fail(`${prefix}.direction must be 'horizontal' or 'vertical' (got '${block.direction}').`);
        }

        const isCustom = !block.fieldType || block.fieldType === '__CUSTOM__';
        if (!isCustom) {
            if (!Object.prototype.hasOwnProperty.call(FIELD_TYPES, block.fieldType)) {
                fail(`${prefix}.fieldType '${block.fieldType}' is not a known field type.`);
            }
        } else if (!Array.isArray(block.bubbleValues) || block.bubbleValues.length === 0) {
            fail(`${prefix} needs a valid 'fieldType' or a non-empty 'bubbleValues' array.`);
        }

        // Bounding box: only possible once the derived dimensions are known,
        // which is FieldBlock's job; validate the declared geometry roughly.
        const [originX, originY] = block.origin;
        if (originX >= pageW || originY >= pageH) {
            fail(`${prefix}.origin (${originX}, ${originY}) lies outside the ${pageW}x${pageH} page.`);
        }

        checkBlockBounds(blockName, block, json, pageW, pageH, path);
    }
}

export function validate_evaluation_json(json, path = 'evaluation.json') {
    if (json === null || typeof json !== 'object' || Array.isArray(json)) {
        fail(`${path}: evaluation must be a JSON object.`);
    }
    if (!['csv', 'custom'].includes(json.source_type)) {
        fail(`${path}: 'source_type' must be 'csv' or 'custom' (got '${json.source_type}').`);
    }
    if (json.options !== undefined && (json.options === null || typeof json.options !== 'object')) {
        fail(`${path}: 'options' must be an object.`);
    }
    if (json.source_type === 'csv' && !json.options?.answer_key_csv_path) {
        fail(`${path}: source_type 'csv' needs options.answer_key_csv_path.`);
    }
    if (json.source_type === 'custom' && !Array.isArray(json.options?.answers_in_order)) {
        fail(`${path}: source_type 'custom' needs options.answers_in_order.`);
    }

    const schemes = json.marking_schemes;
    if (schemes === null || typeof schemes !== 'object' || Array.isArray(schemes)) {
        fail(`${path}: 'marking_schemes' must be an object.`);
    }
    const defaultScheme = schemes.DEFAULT;
    if (defaultScheme === null || typeof defaultScheme !== 'object') {
        fail(`${path}: 'marking_schemes.DEFAULT' is required.`);
    }
    for (const verdict of ['correct', 'incorrect', 'unmarked']) {
        const raw = defaultScheme[verdict];
        if (raw === undefined) {
            fail(`${path}: 'marking_schemes.DEFAULT.${verdict}' is required.`);
        }
        try {
            parse_float_or_fraction(raw);
        } catch (err) {
            fail(`${path}: 'marking_schemes.DEFAULT.${verdict}' is invalid: ${err.message}`);
        }
    }

    logger.debug(`Validated evaluation JSON: ${path}`);
}

export function validate_template_json(json, path = 'template.json') {
    if (json === null || typeof json !== 'object' || Array.isArray(json)) {
        fail(`${path}: template must be a JSON object.`);
    }
    resolveDimensions(json, path);
    checkPreProcessors(json, path);
    checkFieldBlocks(json, path);

    logger.debug(`Validated template JSON: ${path}`);
}

const CONFIG_SECTIONS = new Set(['dimensions', 'threshold_params', 'alignment_params', 'outputs']);

export function validate_config_json(json, path = 'config.json') {
    if (json === null || typeof json !== 'object' || Array.isArray(json)) {
        fail(`${path}: config must be a JSON object.`);
    }

    for (const key of Object.keys(json)) {
        if (!CONFIG_SECTIONS.has(key)) {
            fail(`${path}: unknown config section '${key}'. Allowed: ${[...CONFIG_SECTIONS].join(', ')}.`);
        }
    }

    const dimensions = json.dimensions || {};
    for (const key of ['display_width', 'display_height', 'processing_width', 'processing_height']) {
        if (!isInt(dimensions[key]) || dimensions[key] < 64) {
            fail(`${path}: dimensions.${key} must be an integer >= 64 (got ${dimensions[key]}).`);
        }
    }
    if (dimensions.max_decode_dimension !== undefined
        && (!isInt(dimensions.max_decode_dimension) || dimensions.max_decode_dimension < 64)) {
        fail(`${path}: dimensions.max_decode_dimension must be an integer >= 64.`);
    }

    const threshold = json.threshold_params || {};
    if (!(typeof threshold.GAMMA_LOW === 'number' && threshold.GAMMA_LOW > 0 && threshold.GAMMA_LOW <= 5)) {
        fail(`${path}: threshold_params.GAMMA_LOW must be > 0 and <= 5 (got ${threshold.GAMMA_LOW}).`);
    }
    if (!(typeof threshold.MIN_JUMP === 'number' && threshold.MIN_JUMP >= 1)) {
        fail(`${path}: threshold_params.MIN_JUMP must be >= 1 (got ${threshold.MIN_JUMP}).`);
    }
    if (threshold.MIN_GAP !== undefined && !(typeof threshold.MIN_GAP === 'number' && threshold.MIN_GAP >= 0)) {
        fail(`${path}: threshold_params.MIN_GAP must be >= 0.`);
    }
    if (threshold.PAGE_TYPE_FOR_THRESHOLD !== undefined
        && !['white', 'black'].includes(threshold.PAGE_TYPE_FOR_THRESHOLD)) {
        fail(`${path}: threshold_params.PAGE_TYPE_FOR_THRESHOLD must be 'white' or 'black'.`);
    }
    if (threshold.CONFIDENCE_LOW !== undefined
        && !(typeof threshold.CONFIDENCE_LOW === 'number' && threshold.CONFIDENCE_LOW >= 0 && threshold.CONFIDENCE_LOW <= 1)) {
        fail(`${path}: threshold_params.CONFIDENCE_LOW must be within [0, 1].`);
    }

    const alignment = json.alignment_params || {};
    if (alignment.match_col !== undefined && (!isInt(alignment.match_col) || alignment.match_col < 0)) {
        fail(`${path}: alignment_params.match_col must be an integer >= 0.`);
    }
    if (alignment.max_steps !== undefined && (!isInt(alignment.max_steps) || alignment.max_steps < 1)) {
        fail(`${path}: alignment_params.max_steps must be an integer >= 1.`);
    }
    if (alignment.stride !== undefined && (!isInt(alignment.stride) || alignment.stride < 1)) {
        fail(`${path}: alignment_params.stride must be an integer >= 1.`);
    }

    const outputs = json.outputs || {};
    for (const key of ['show_image_level', 'save_image_level']) {
        const value = outputs[key];
        if (value !== undefined && (!isInt(value) || value < 0 || value > 6)) {
            fail(`${path}: outputs.${key} must be an integer within [0, 6] (got ${value}).`);
        }
    }

    logger.debug(`Validated config JSON: ${path}`);
}
