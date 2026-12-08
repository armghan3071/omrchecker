/**
 * src/template.js
 * Fixed orientation logic in generate_bubble_grid
 */
import { ImageInstanceOps } from './core.js';
import { FIELD_TYPES } from './constants.js';
import { PROCESSOR_MANAGER } from './processors/index.js';
import logger from './logger.js';
import { parse_fields, custom_sort_output_columns } from './utils/parsing.js';

export class Template {
    constructor(templateJson, tuningConfig) {
        this.path = templateJson._path || "template.json";
        this.image_instance_ops = new ImageInstanceOps(tuningConfig);

        const json = templateJson;

        this.custom_labels = json.customLabels || {};
        this.field_blocks_object = json.fieldBlocks || {};
        this.output_columns_array = json.outputColumns || [];
        this.pre_processors_object = json.preProcessors || [];
        this.bubbleDimensions = json.bubbleDimensions || [32, 32];
        this.global_empty_val = json.emptyValue || "";
        this.options = json.options || {};
        this.page_dimensions = json.pageDimensions || [1640, 2332]; 

        this.parse_output_columns(this.output_columns_array);
        this.setup_pre_processors(this.pre_processors_object);
        this.setup_field_blocks(this.field_blocks_object);
        this.parse_custom_labels(this.custom_labels);

        const nonCustomCols = Array.from(this.non_custom_labels);
        const allCustomCols = Object.keys(this.custom_labels);

        if (this.output_columns.length === 0) {
            this.fill_output_columns(nonCustomCols, allCustomCols);
        }

        this.outputColumns = this.output_columns; 
        this.fieldBlocks = this.field_blocks;
        this.pageDimensions = this.page_dimensions; 
    }

    parse_output_columns(arr) { this.output_columns = parse_fields("Output Columns", arr); }

    setup_pre_processors(arr) {
        this.pre_processors = [];
        for (const pp of arr) {
            const ProcessorClass = PROCESSOR_MANAGER.getProcessor(pp.name);
            if (ProcessorClass) {
                this.pre_processors.push(new ProcessorClass(pp.options, null, this.image_instance_ops));
            }
        }
    }

    setup_field_blocks(obj) {
        this.field_blocks = [];
        this.all_parsed_labels = new Set();
        for (const [name, config] of Object.entries(obj)) {
            this.parse_and_add_field_block(name, config);
        }
    }

    parse_and_add_field_block(name, config) {
        const fullConfig = this.pre_fill_field_block(config);
        const block = new FieldBlock(name, fullConfig);
        this.field_blocks.push(block);
        this.validate_parsed_labels(fullConfig.fieldLabels, block);
    }

    pre_fill_field_block(config) {
        let typeDefaults = { fieldType: "__CUSTOM__" };
        if (config.fieldType && config.fieldType !== "__CUSTOM__") {
            if (!Object.prototype.hasOwnProperty.call(FIELD_TYPES, config.fieldType)) {
                throw new Error(
                    `Invalid fieldType '${config.fieldType}'. Allowed types: ${Object.keys(FIELD_TYPES).join(", ")}`
                );
            }
            typeDefaults = FIELD_TYPES[config.fieldType];
        }
        return {
            direction: "vertical",
            emptyValue: this.global_empty_val,
            bubbleDimensions: this.bubbleDimensions,
            ...typeDefaults,
            ...config
        };
    }

    parse_custom_labels(obj) {
        this.custom_labels = {}; 
        const allParsedCustom = new Set();
        for (const [label, fields] of Object.entries(obj)) {
            const parsed = parse_fields(`Custom Label: ${label}`, fields);
            this.custom_labels[label] = parsed;
            parsed.forEach(p => allParsedCustom.add(p));
        }
        this.non_custom_labels = new Set();
        for (const label of this.all_parsed_labels) {
            if (!allParsedCustom.has(label)) this.non_custom_labels.add(label);
        }
    }

    fill_output_columns(nonCustom, allCustom) {
        const all = [...nonCustom, ...allCustom];
        // Decorate-sort-undecorate: custom_sort_output_columns() runs O(N)
        // instead of O(N log N), and the keys are plain strings.
        this.output_columns = all
            .map(col => ({ col, key: String(custom_sort_output_columns(col)) }))
            .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
            .map(item => item.col);
    }

    validate_parsed_labels(originalLabels, block) {
        for (const label of block.parsed_field_labels) {
            this.all_parsed_labels.add(label);
        }
    }

    /**
     * P6.5: release WASM resources held by the pre-processors (LUTs, ORB
     * descriptors, marker Mats). Called once a batch is finished.
     */
    dispose() {
        for (const pp of this.pre_processors || []) {
            try {
                pp.dispose?.();
            } catch (err) {
                logger.warning(`Could not dispose processor ${pp.constructor?.NAME || 'unknown'}: ${err.message}`);
            }
        }
        this.pre_processors = [];
        this.image_instance_ops?.reset_all_save_img?.();
    }
}

export class FieldBlock {
    constructor(name, config) {
        this.name = name;
        this.shift = 0;
        this.origin = config.origin;
        this.bubbleDimensions = config.bubbleDimensions;
        this.bubbleValues = config.bubbleValues;
        this.bubblesGap = config.bubblesGap;
        this.labelsGap = config.labelsGap;
        this.fieldLabels = config.fieldLabels;
        this.fieldType = config.fieldType;
        this.direction = config.direction;
        this.empty_val = config.emptyValue;
        if (!Array.isArray(this.bubbleValues) || this.bubbleValues.length === 0) {
            throw new Error(`FieldBlock '${name}' has no bubbleValues. Provide a valid 'fieldType' or an explicit 'bubbleValues' array.`);
        }
        this.parsed_field_labels = parse_fields(`Block ${name}`, this.fieldLabels);
        this.calculate_dimensions();
        this.generate_bubble_grid();
    }

    calculate_dimensions() {
        const isVert = this.direction === "vertical";
        const h = isVert ? 1 : 0;
        const v = isVert ? 0 : 1;
        const valDim = (this.bubblesGap * (this.bubbleValues.length - 1)) + this.bubbleDimensions[h];
        const fieldDim = (this.labelsGap * (this.parsed_field_labels.length - 1)) + this.bubbleDimensions[v];
        this.dimensions = isVert ? [fieldDim, valDim] : [valDim, fieldDim];
    }

    generate_bubble_grid() {
        const isVert = this.direction === "vertical";
        
        // _h: axis index for bubbles (where bubbles grow)
        // _v: axis index for labels (where questions grow)
        // Vert: bubbles grow Y (1), labels grow X (0)
        // Horz: bubbles grow X (0), labels grow Y (1)
        const h = isVert ? 1 : 0; 
        const v = isVert ? 0 : 1;

        const rowCount = this.parsed_field_labels.length;
        const bubbleCount = this.bubbleValues.length;

        // P6.5: two integers per bubble (x, y) in a typed array instead of one
        // object with string label/value/type per bubble. A 40x5 block drops
        // from ~20 kB of per-sheet objects to 800 bytes.
        const span = Math.max(
            Math.abs(this.origin[0]) + this.labelsGap * rowCount + this.bubblesGap * bubbleCount,
            Math.abs(this.origin[1]) + this.labelsGap * rowCount + this.bubblesGap * bubbleCount
        );
        this.coords = span <= 32767
            ? new Int16Array(rowCount * bubbleCount * 2)
            : new Int32Array(rowCount * bubbleCount * 2);

        let offset = 0;
        for (let lIdx = 0; lIdx < rowCount; lIdx++) {
            // P3.5: multiplicative indexing. Fractional gaps (e.g. labelsGap
            // 41.35 over 100 rows) drifted by repeated float addition before.
            const leadX = v === 0 ? this.origin[0] + lIdx * this.labelsGap : this.origin[0];
            const leadY = v === 1 ? this.origin[1] + lIdx * this.labelsGap : this.origin[1];

            for (let bIdx = 0; bIdx < bubbleCount; bIdx++) {
                const bubX = h === 0 ? leadX + bIdx * this.bubblesGap : leadX;
                const bubY = h === 1 ? leadY + bIdx * this.bubblesGap : leadY;

                this.coords[offset++] = Math.round(bubX);
                this.coords[offset++] = Math.round(bubY);
            }
        }
    }

    get rowCount() {
        return this.parsed_field_labels.length;
    }

    get bubbleCount() {
        return this.bubbleValues.length;
    }

    /** Compatibility view for callers that still expect bubble descriptors. */
    get traverse_bubbles() {
        const rows = [];
        const bubbleCount = this.bubbleValues.length;

        for (let lIdx = 0; lIdx < this.parsed_field_labels.length; lIdx++) {
            const row = [];
            for (let bIdx = 0; bIdx < bubbleCount; bIdx++) {
                const offset = (lIdx * bubbleCount + bIdx) * 2;
                row.push({
                    x: this.coords[offset],
                    y: this.coords[offset + 1],
                    field_label: this.parsed_field_labels[lIdx],
                    field_value: this.bubbleValues[bIdx],
                    field_type: this.fieldType
                });
            }
            rows.push(row);
        }
        return rows;
    }
}