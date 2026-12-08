/**
 * src/schemas/config_schema.js
 */
export const CONFIG_SCHEMA = {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "$id": "https://github.com/Udayraj123/OMRChecker/tree/master/src/schemas/config-schema.json",
    "title": "Config Schema",
    "description": "OMRChecker config schema for custom tuning",
    "type": "object",
    "additionalProperties": false,
    "properties": {
        "dimensions": {
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "display_height": {"type": "integer"},
                "display_width": {"type": "integer"},
                "processing_height": {"type": "integer"},
                "processing_width": {"type": "integer"},
                "max_decode_dimension": {"type": "integer", "minimum": 0, "maximum": 8192},
            },
        },
        "threshold_params": {
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "GAMMA_LOW": {"type": "number", "minimum": 0, "maximum": 1},
                "MIN_GAP": {"type": "integer", "minimum": 10, "maximum": 100},
                "MIN_JUMP": {"type": "integer", "minimum": 10, "maximum": 100},
                "CONFIDENT_SURPLUS": {"type": "integer", "minimum": 0, "maximum": 20},
                "JUMP_DELTA": {"type": "integer", "minimum": 10, "maximum": 100},
                "illumination_normalization": {"type": "boolean"},
                "clahe_clip_limit": {"type": "number", "minimum": 0, "maximum": 10},
                "MIN_LOCAL_CONTRAST": {"type": "number", "minimum": 0, "maximum": 100},
                "CONFIDENCE_SCALE": {"type": "number", "minimum": 1, "maximum": 255},
                "CONFIDENCE_LOW": {"type": "number", "minimum": 0, "maximum": 1},
                "PAGE_TYPE_FOR_THRESHOLD": {
                    "enum": ["white", "black"],
                    "type": "string",
                },
            },
        },
        "alignment_params": {
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "auto_align": {"type": "boolean"},
                "match_col": {"type": "integer", "minimum": 0, "maximum": 10},
                "max_steps": {"type": "integer", "minimum": 1, "maximum": 100},
                "stride": {"type": "integer", "minimum": 1, "maximum": 10},
                "thickness": {"type": "integer", "minimum": 1, "maximum": 10},
            },
        },
        "outputs": {
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "show_image_level": {"type": "integer", "minimum": 0, "maximum": 6},
                "save_image_level": {"type": "integer", "minimum": 0, "maximum": 6},
                "save_detections": {"type": "boolean"},
                "filter_out_multimarked_files": {"type": "boolean"},
            },
        },
    },
};