/**
 * src/utils/parsing.js
 */
import { load_json } from './file.js';
import { CONFIG_DEFAULTS } from '../defaults/config.js';
import { TEMPLATE_DEFAULTS } from '../defaults/template.js';
import { validate_config_json, validate_template_json, validate_evaluation_json } from './validations.js';
import { createDotMap } from '../defaults/config.js';

import { FIELD_LABEL_NUMBER_REGEX } from '../constants.js';
// Regex Constants
// No backslash escapes on purpose: [0-9]/[.] keep the literal unambiguous.
const FIELD_STRING_REGEX_GROUPS = /([^0-9.]+)([0-9]+)[.]{2,3}([0-9]+)/;

const POLLUTION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainObject(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

/**
 * P6.2: merge `source` over a copy of `target` without mutating either input.
 * Arrays are replaced (never index-merged), nested objects merge recursively,
 * and prototype-pollution keys are dropped.
 */
function deepMerge(target, source) {
    const out = isPlainObject(target) ? { ...target } : {};
    if (!isPlainObject(source)) return out;

    for (const key of Object.keys(source)) {
        if (POLLUTION_KEYS.has(key)) continue;

        const sourceValue = source[key];
        const targetValue = out[key];

        if (isPlainObject(sourceValue) && isPlainObject(targetValue)) {
            out[key] = deepMerge(targetValue, sourceValue);
        } else if (Array.isArray(sourceValue)) {
            out[key] = sourceValue.slice();
        } else if (isPlainObject(sourceValue)) {
            out[key] = deepMerge({}, sourceValue);
        } else if (sourceValue !== undefined) {
            out[key] = sourceValue;
        }
    }

    return out;
}

export function get_concatenated_response(omr_response, template) {
    const concatenated = {};
    
    // Custom labels
    for (const [label, keys] of Object.entries(template.custom_labels)) {
        concatenated[label] = keys.map(k => omr_response[k] || "").join("");
    }
    
    // Non-custom labels
    for (const label of template.non_custom_labels) {
        concatenated[label] = omr_response[label];
    }
    
    return concatenated;
}

export function open_config_with_defaults(path) {
    const userConfig = load_json(path);
    // P6.2: deepMerge is immutable, so the defaults are safe to pass directly.
    const merged = deepMerge(CONFIG_DEFAULTS, userConfig);
    validate_config_json(merged, path);
    return createDotMap(merged, false);
}

/**
 * P6.6: older templates were handed straight to `Template`, which walked
 * `Object.entries(fieldBlocks)`. That accepted a *list* of blocks (named by
 * `name`/`blockName`, or by position) and the snake_case `field_blocks` key.
 * The new validator only accepts a named object, so normalise those shapes
 * instead of rejecting templates that used to grade correctly.
 */
const FIELD_BLOCKS_ALIASES = ['field_blocks', 'fieldblocks'];

function isBlockConfig(value) {
    return isPlainObject(value)
        && Array.isArray(value.origin)
        && (Array.isArray(value.fieldLabels) || Array.isArray(value.bubbleValues));
}

function normalize_template_shapes(template) {
    if (!isPlainObject(template)) return template;
    const out = { ...template };

    if (out.fieldBlocks === undefined) {
        for (const alias of FIELD_BLOCKS_ALIASES) {
            if (out[alias] !== undefined) {
                out.fieldBlocks = out[alias];
                delete out[alias];
                break;
            }
        }
    }

    const blocks = out.fieldBlocks;
    if (Array.isArray(blocks)) {
        out.fieldBlocks = {};
        blocks.forEach((block, index) => {
            const declared = isPlainObject(block) ? (block.name || block.blockName) : null;
            const name = typeof declared === 'string' && declared.trim()
                ? declared.trim()
                : `Block${index + 1}`;
            out.fieldBlocks[name] = block;
        });
    } else if (isBlockConfig(blocks)) {
        // A lone block object (no block name level) used to be accepted as-is.
        out.fieldBlocks = { Block1: blocks };
    }

    return out;
}

export function open_template_with_defaults(path) {
    const userTemplate = normalize_template_shapes(load_json(path));
    // P6.2: arrays (customLabels values, outputColumns, fieldLabels) are
    // replaced wholesale; merging them by index used to duplicate labels.
    const merged = deepMerge(TEMPLATE_DEFAULTS, userTemplate);
    validate_template_json(merged, path);
    return merged;
}

export function open_evaluation_with_validation(path) {
    const json = load_json(path);
    validate_evaluation_json(json, path);
    return json;
}

export function parse_fields(key, fields) {
    const parsed = [];
    const fieldSet = new Set();
    
    for (const fieldStr of fields) {
        const arr = parse_field_string(fieldStr);
        const currentSet = new Set(arr);
        
        // Check disjoint
        for (const item of currentSet) {
            if (fieldSet.has(item)) {
                throw new Error(`Given field string '${fieldStr}' has overlapping field(s) with other fields in '${key}'`);
            }
            fieldSet.add(item);
        }
        parsed.push(...arr);
    }
    return parsed;
}

export function parse_field_string(fieldStr) {
    if (fieldStr.includes(".")) {
        const match = fieldStr.match(FIELD_STRING_REGEX_GROUPS);
        if (match) {
            const prefix = match[1];
            const start = parseInt(match[2]);
            const end = parseInt(match[3]);
            
            if (start >= end) {
                throw new Error(`Invalid range in fields string: '${fieldStr}'`);
            }
            
            const res = [];
            for (let i = start; i <= end; i++) {
                res.push(`${prefix}${i}`);
            }
            return res;
        }
        return [fieldStr];
    }
    return [fieldStr];
}

export function custom_sort_output_columns(fieldLabel) {
    const match = fieldLabel.match(FIELD_LABEL_NUMBER_REGEX);
    if (match) {
        const prefix = match[1];
        const num = match[2] ? parseInt(match[2]) : 0;
        // Return string for sorting comparison logic
        return `${prefix}${num.toString().padStart(6, '0')}`;
    }
    return fieldLabel;
}

/**
 * P6.2: "12", "-1/3", "0" and "2/4" are scores. A zero denominator, an
 * empty string (Number('') === 0!) or trailing garbage (parseFloat('4abc')
 * === 4) is a configuration error, not a silently `NaN`/Infinity score.
 */
export function parse_float_or_fraction(result) {
    if (typeof result === 'number') {
        if (!Number.isFinite(result)) {
            throw new Error(`Invalid numeric marking value: '${result}'.`);
        }
        return result;
    }

    if (typeof result === 'string') {
        const trimmed = result.trim();

        if (trimmed.includes('/')) {
            const parts = trimmed.split('/');
            if (parts.length !== 2) {
                throw new Error(`Malformed fraction '${result}'.`);
            }
            const numerator = Number(parts[0]);
            const denominator = Number(parts[1]);
            if (parts[0].trim() === '' || parts[1].trim() === ''
                || !Number.isFinite(numerator) || !Number.isFinite(denominator)) {
                throw new Error(`Malformed fraction '${result}'.`);
            }
            if (denominator === 0) {
                throw new Error(`Invalid fraction '${result}': denominator must not be zero.`);
            }
            return numerator / denominator;
        }

        const value = Number(trimmed);
        if (trimmed !== '' && Number.isFinite(value)) return value;
    }

    throw new Error(`Invalid float or fraction value: '${result}'.`);
}
