/**
 * src/schemas/constants.js
 */
export const DEFAULT_SECTION_KEY = "DEFAULT";
export const BONUS_SECTION_PREFIX = "BONUS";
export const MARKING_VERDICT_TYPES = ["correct", "incorrect", "unmarked"];

export const ARRAY_OF_STRINGS = {
    "type": "array",
    "items": {"type": "string"},
};

// P6.3: backslashes used to be doubled (a JS string literal escaping a
// regex), so the schema pattern matched literal backslashes, not digits.
export const FIELD_STRING_TYPE = {
    "type": "string",
    "pattern": "^([^.]+|[^.0-9]+[0-9]+[.]{2,3}[0-9]+)$",
};

// Kept as a string for JSON-schema consumers. Character classes avoid
// backslash escaping entirely (the old literal doubled every backslash).
export const FIELD_STRING_REGEX_GROUPS = "([^.0-9]+)([0-9]+)[.]{2,3}([0-9]+)";
