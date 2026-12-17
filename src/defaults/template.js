/**
 * src/defaults/template.js
 * Replaces src/defaults/template.py
 */

export const DEFAULT_CROP_ON_MARKERS_OPTIONS = {
    relativePath: "omr_marker.jpg",
    sheetToMarkerWidthRatio: 17,
    min_matching_threshold: 0.3,
    max_matching_variation: 0.41,
    marker_rescale_range: [20, 140],
    marker_rescale_steps: 10,
    apply_erode_subtract: true,
};

export function createDefaultCropOnMarkers(overrides = {}) {
    return {
        name: "CropOnMarkers",
        options: {
            ...DEFAULT_CROP_ON_MARKERS_OPTIONS,
            marker_rescale_range: [...DEFAULT_CROP_ON_MARKERS_OPTIONS.marker_rescale_range],
            ...overrides,
        },
    };
}

export const TEMPLATE_DEFAULTS = {
    preProcessors: [],
    emptyValue: "",
    customLabels: {},
    outputColumns: [],
};