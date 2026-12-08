/**
 * src/processors/CropOnMarkers.js
 * Fixed erode-subtract parity, symmetric quadrants and non-destructive matching
 */
import logger from '../logger.js';
import { ImagePreprocessor } from './manager.js';
import { ImageUtils } from '../utils/image.js';
import { InteractionUtils } from '../utils/interaction.js';
import { VFS } from '../utils/file.js';
import { MatScope } from '../utils/matScope.js';

const EROSION_PARAMS = { kernel_size: [5, 5], iterations: 2 };
const QUADRANT_DIVISION = { height_factor: 2, width_factor: 2 };
// P2.5: fiducials live in the outer corners, never the bubble-grid centre.
const CORNER_FRACTION = 0.42;
const COARSE_SCALE = 0.5;
const DEFAULT_GAUSSIAN_BLUR_PARAMS_MARKER = { kernel_size: [5, 5], sigma_x: 0 };
const DEFAULT_NORMALIZE_PARAMS = { alpha: 0, beta: 255 };

export class CropOnMarkers extends ImagePreprocessor {
    static NAME = "CropOnMarkers";
    constructor(options = {}, relativeDir = null, imageInstanceOps = null) {
        super(options, relativeDir, imageInstanceOps);
        const markerOps = this.options;
        const rawPaths = Array.isArray(markerOps.relativePath)
            ? markerOps.relativePath
            : [markerOps.relativePath || 'omr_marker.jpg'];
        this.relativePaths = rawPaths.filter((p) => typeof p === 'string' && p.trim().length > 0);
        if (this.relativePaths.length === 0) this.relativePaths = ['omr_marker.jpg'];
        this.relativePath = this.relativePaths[0];
        this.minMatchingThreshold = markerOps.min_matching_threshold ?? 0.3;
        this.maxMatchingVariation = markerOps.max_matching_variation ?? 0.41;
        const range = markerOps.marker_rescale_range || [35, 100];
        this.markerRescaleRange = [parseInt(range[0]), parseInt(range[1])];
        this.markerRescaleSteps = parseInt(markerOps.marker_rescale_steps ?? 10);
        this.applyErodeSubtract = markerOps.apply_erode_subtract !== false;
        this.markerMat = null;
    }

    exclude_files() { return [...this.relativePaths]; }

    /** P6.5: the template marker Mat is cached across sheets. */
    dispose() {
        if (this.markerMat && !this.markerMat.isDeleted()) this.markerMat.delete();
        this.markerMat = null;
    }

    /** Resolve the marker path in the VFS without decoding it. */
    resolveMarkerPath() {
        for (const rel of this.relativePaths) {
            const checkPaths = [rel, `inputs/${rel}`, `/${rel}`];
            for (const p of checkPaths) {
                const content = VFS.files.get(p);
                if (content !== undefined && typeof content !== 'string') return p;
            }
            const searchName = rel.split('/').pop();
            for (const [path, content] of VFS.files.entries()) {
                if (typeof content !== 'string' && path.endsWith(searchName)) return path;
            }
        }
        return null;
    }

    /** Width of the sheet the marker will be matched against. */
    getSheetWidth() {
        return this.imageInstanceOps?.processing_dimensions?.width
            || this.tuning_config.dimensions.processing_width;
    }

    async ensureMarkerLoaded() {
        if (this.markerMat && !this.markerMat.isDeleted()) return;

        try {
            await MatScope.runAsync(async (scope) => {
                const markerFile = this.resolveMarkerPath();
                if (!markerFile) throw new Error(`Marker '${this.relativePath}' not found.`);

                // Reference assets are small; keep them cached across sheets.
                const src = await ImageUtils.get_image_by_name(markerFile, { cache: true });
                if (!src) throw new Error(`Marker '${this.relativePath}' could not be decoded.`);

                // Always work on our own copy: the cached Mat stays read-only.
                let marker = scope.track(ImageUtils.to_gray(src));

                const markerOps = this.options;

                if (markerOps.sheetToMarkerWidthRatio) {
                    // Must match the sheet width used by apply_preprocessors,
                    // otherwise the marker/sheet pixel scales diverge.
                    const targetW = this.getSheetWidth() / parseInt(markerOps.sheetToMarkerWidthRatio);
                    const resized = scope.track(ImageUtils.resize_util(marker, targetW));
                    scope.release(marker);
                    marker = resized;
                }

                const kSize = new cv.Size(DEFAULT_GAUSSIAN_BLUR_PARAMS_MARKER.kernel_size[0], DEFAULT_GAUSSIAN_BLUR_PARAMS_MARKER.kernel_size[1]);
                const blurred = scope.track(new cv.Mat());
                cv.GaussianBlur(marker, blurred, kSize, DEFAULT_GAUSSIAN_BLUR_PARAMS_MARKER.sigma_x);
                scope.release(marker);
                marker = blurred;

                const normalized = scope.track(ImageUtils.normalize_util(
                    marker,
                    DEFAULT_NORMALIZE_PARAMS.alpha,
                    DEFAULT_NORMALIZE_PARAMS.beta
                ));
                scope.release(marker);
                marker = normalized;

                // The marker and the sheet must be transformed into the SAME domain
                // (see apply_filter) or TM_CCOEFF_NORMED correlation collapses.
                if (this.applyErodeSubtract) {
                    const kernel = scope.track(cv.Mat.ones(EROSION_PARAMS.kernel_size[0], EROSION_PARAMS.kernel_size[1], cv.CV_8U));
                    const eroded = scope.track(new cv.Mat());
                    cv.erode(marker, eroded, kernel, new cv.Point(-1, -1), EROSION_PARAMS.iterations);

                    const subtracted = scope.track(new cv.Mat());
                    cv.subtract(marker, eroded, subtracted);

                    const markerNorm = scope.track(new cv.Mat());
                    cv.normalize(subtracted, markerNorm, 0, 255, cv.NORM_MINMAX, -1);

                    scope.release(marker);
                    marker = markerNorm;
                }

                this.markerMat = scope.keep(marker);
                logger.info(`[CropOnMarkers] Marker prepared (${marker.cols}x${marker.rows})`);
            });
        } catch (err) {
            logger.error(`[CropOnMarkers] Init Error: ${err.message}`);
            throw err;
        }
    }

    async apply_filter(image, filePath) {
        await this.ensureMarkerLoaded();
        const config = this.tuning_config;

        return MatScope.run((scope) => {
            // Blur parity with the marker preparation (mobile sensor grain)
            const grayInput = scope.track(ImageUtils.to_gray(image));
            const blurredInput = scope.track(new cv.Mat());
            cv.GaussianBlur(grayInput, blurredInput, new cv.Size(3, 3), 0);
            scope.release(grayInput);

            const normalizedInput = scope.track(ImageUtils.normalize_util(blurredInput));
            scope.release(blurredInput);

            let imageErodedSub;
            if (this.applyErodeSubtract) {
                const kernel = scope.track(cv.Mat.ones(EROSION_PARAMS.kernel_size[0], EROSION_PARAMS.kernel_size[1], cv.CV_8U));
                const eroded = scope.track(new cv.Mat());
                cv.erode(normalizedInput, eroded, kernel, new cv.Point(-1, -1), EROSION_PARAMS.iterations);

                const subtracted = scope.track(new cv.Mat());
                cv.subtract(normalizedInput, eroded, subtracted);

                imageErodedSub = scope.track(new cv.Mat());
                cv.normalize(subtracted, imageErodedSub, 0, 255, cv.NORM_MINMAX, -1);
                scope.release(normalizedInput);
            } else {
                imageErodedSub = normalizedInput;
            }

            const h1 = imageErodedSub.rows;
            const w1 = imageErodedSub.cols;
            const midh = Math.floor(h1 / QUADRANT_DIVISION.height_factor);
            const midw = Math.floor(w1 / QUADRANT_DIVISION.width_factor);

            // Quadrant crosshairs are debug-only: never draw them on the buffer
            // that is fed into matchTemplate.
            if (config.outputs.show_image_level >= 1) {
                const quadDebug = scope.track(imageErodedSub.clone());
                cv.line(quadDebug, new cv.Point(midw, 0), new cv.Point(midw, h1), new cv.Scalar(255), 2);
                cv.line(quadDebug, new cv.Point(0, midh), new cv.Point(w1, midh), new cv.Scalar(255), 2);
                InteractionUtils.show("Quads", quadDebug, {config});
                scope.release(quadDebug);
            }

            // P2.5: coarse 0.5x sweep -> 3 full-res refinements -> one match per
            // outer corner (falling back to the full quadrant when needed).
            const coarse = this.estimateScale(imageErodedSub);
            let refined = this.refineScale(imageErodedSub, coarse.bestScale, coarse.cornerBest);

            if (refined.bestScale === null) {
                // Unusual marker/sheet ratio: fall back to a full-resolution sweep
                // rather than failing the sheet.
                const full = this.getBestMatch(imageErodedSub);
                refined = { bestScale: full.bestScale, allMaxT: full.allMaxT };
            }
            const bestScale = refined.bestScale;
            const allMaxT = refined.allMaxT;

            if (bestScale === null) {
                logger.error(`[CropOnMarkers] Failed to find marker scale match.`);
                if (config.outputs.show_image_level >= 1) InteractionUtils.show("Quads (No Match)", imageErodedSub, {config});
                return null;
            }

            const optimalH = Math.floor(this.markerMat.rows * bestScale);
            const optimalMarker = scope.track(ImageUtils.resize_util_h(this.markerMat, optimalH));
            const mw = optimalMarker.cols;
            const mh = optimalMarker.rows;

            const quadRects = [
                new cv.Rect(0, 0, midw, midh), new cv.Rect(midw, 0, w1 - midw, midh),
                new cv.Rect(0, midh, midw, h1 - midh), new cv.Rect(midw, midh, w1 - midw, h1 - midh)
            ];

            const cornerRects = [0, 1, 2, 3].map((k) => {
                const c = this.cornerRect(k, w1, h1);
                return new cv.Rect(c.x, c.y, c.w, c.h);
            });

            let quarterLog = "Matching: ";
            const centres = [];

            for (let k = 0; k < 4; k++) {
                let rect = cornerRects[k];
                let region = scope.track(imageErodedSub.roi(rect));
                let res = scope.track(new cv.Mat());

                cv.matchTemplate(region, optimalMarker, res, cv.TM_CCOEFF_NORMED);
                let minMax = cv.minMaxLoc(res);

                if (minMax.maxVal < this.minMatchingThreshold) {
                    // Zoomed-out photo: the marker sits outside the corner box.
                    scope.release(region);
                    scope.release(res);
                    rect = quadRects[k];
                    region = scope.track(imageErodedSub.roi(rect));
                    res = scope.track(new cv.Mat());
                    cv.matchTemplate(region, optimalMarker, res, cv.TM_CCOEFF_NORMED);
                    minMax = cv.minMaxLoc(res);
                }

                const maxT = minMax.maxVal;
                const maxLoc = minMax.maxLoc;

                quarterLog += `Q${k+1}:${maxT.toFixed(2)} `;

                if (maxT < this.minMatchingThreshold || Math.abs(allMaxT - maxT) >= this.maxMatchingVariation) {
                    logger.error(`[CropOnMarkers] Low Match in Q${k+1}: ${maxT.toFixed(2)}`);
                    if (config.outputs.show_image_level >= 1) InteractionUtils.show(`Failed Q${k+1}`, region, {config});
                    return null;
                }

                // Sub-pixel peak: parabola through the samples around the maximum.
                const sub = CropOnMarkers.subPixelPeak(res, maxLoc);
                const pt = { x: maxLoc.x + rect.x + sub.dx, y: maxLoc.y + rect.y + sub.dy };
                centres.push({ x: pt.x + mw / 2, y: pt.y + mh / 2 });

                scope.release(region);
                scope.release(res);
            }

            logger.info(quarterLog);

            // --- Geometry Validation Guard ---
            // If CropPage ran before this, the image should already be roughly aligned.
            if (!this.validateGeometry(centres, w1, h1)) {
                logger.warning("[CropOnMarkers] Detected markers form an invalid shape (distorted). Skipping marker warp.");
                // Return original image instead of distorting it
                return scope.keep(image.clone());
            }
            // --------------------------------------

            const warped = scope.track(ImageUtils.four_point_transform(image, centres));
            if (!warped) {
                logger.error(`[CropOnMarkers] Marker quad collapsed; keeping the original frame.`);
                return scope.keep(image.clone());
            }

            if (config.outputs.show_image_level >= 2) {
                InteractionUtils.show("Warped Result", warped, {config});
            }

            return scope.keep(warped);
        });
    }

    validateGeometry(pts, w, h) {
        // pts array: [TL, TR, BL, BR] (Assuming Q1, Q2, Q3, Q4 order from loop)
        // Check if Top width roughly equals Bottom width
        // Check if Left height roughly equals Right height
        // Check if diagonals are reasonable

        if (!pts || pts.length !== 4) return false;

        const [tl, tr, bl, br] = pts;

        const dist = (p1, p2) => Math.hypot(p1.x - p2.x, p1.y - p2.y);

        const topW = dist(tl, tr);
        const botW = dist(bl, br);
        const leftH = dist(tl, bl);
        const rightH = dist(tr, br);

        // P3.3: allow up to ~30 degrees of handheld pitch/yaw foreshortening
        // (the old 20% limit rejected perfectly valid tilted photos).
        if (Math.abs(topW - botW) / Math.max(topW, botW) > 0.42) return false;
        if (Math.abs(leftH - rightH) / Math.max(leftH, rightH) > 0.42) return false;

        // Minimum span (a slightly zoomed-out phone still fills > 25%)
        const avgW = (topW + botW) / 2;
        const avgH = (leftH + rightH) / 2;
        if (avgW < w * 0.25 || avgH < h * 0.25) return false;

        // Convexity: every cross product around [TL, TR, BR, BL] must agree in sign
        const quad = [tl, tr, br, bl];
        let sign = 0;
        for (let i = 0; i < 4; i++) {
            const a = quad[i];
            const b = quad[(i + 1) % 4];
            const c = quad[(i + 2) % 4];
            const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
            if (Math.abs(cross) < 1e-6) return false;
            const s = Math.sign(cross);
            if (sign === 0) sign = s;
            else if (s !== sign) return false;
        }

        return true;
    }

    /** Outer corner box for quadrant `k` (0=TL, 1=TR, 2=BL, 3=BR). */
    cornerRect(k, w, h, fraction = CORNER_FRACTION) {
        const cw = Math.max(1, Math.min(w, Math.round(w * fraction)));
        const ch = Math.max(1, Math.min(h, Math.round(h * fraction)));
        return {
            x: (k === 1 || k === 3) ? w - cw : 0,
            y: k >= 2 ? h - ch : 0,
            w: cw,
            h: ch
        };
    }

    /**
     * Coarse scale estimate on a 0.5x sheet using the TL and BR corners.
     * At half resolution each probe costs ~1/16 of a full-frame match.
     */
    estimateScale(imageErodedSub) {
        return MatScope.run((scope) => {
            const halfH = Math.max(16, Math.round(imageErodedSub.rows * COARSE_SCALE));
            const half = scope.track(ImageUtils.resize_util_h(imageErodedSub, halfH));
            const markerHalf = scope.track(ImageUtils.resize_util_h(
                this.markerMat,
                Math.max(8, Math.round(this.markerMat.rows * COARSE_SCALE))
            ));

            const descentPerStep = (this.markerRescaleRange[1] - this.markerRescaleRange[0]) / this.markerRescaleSteps;

            let bestScale = null;
            let bestT = 0;
            let cornerBest = 0;

            for (const k of [0, 3]) {
                const c = this.cornerRect(k, half.cols, half.rows, 0.5);
                const region = scope.track(half.roi(new cv.Rect(c.x, c.y, c.w, c.h)));

                for (let r0 = this.markerRescaleRange[1]; r0 > this.markerRescaleRange[0]; r0 -= descentPerStep) {
                    const s = r0 / 100.0;
                    if (s === 0) continue;
                    const targetH = Math.floor(markerHalf.rows * s);
                    if (targetH < 8 || targetH > region.rows || targetH > region.cols) continue;

                    const rescaledMarker = scope.track(ImageUtils.resize_util_h(markerHalf, targetH));
                    const res = scope.track(new cv.Mat());
                    cv.matchTemplate(region, rescaledMarker, res, cv.TM_CCOEFF_NORMED);
                    const maxT = cv.minMaxLoc(res).maxVal;

                    if (maxT > bestT) {
                        bestT = maxT;
                        bestScale = s;
                        cornerBest = k;
                    }
                    scope.release(res);
                    scope.release(rescaledMarker);
                }
                scope.release(region);
            }

            return { bestScale, allMaxT: bestT, cornerBest };
        });
    }

    /** Refine the coarse scale at full resolution on the best corner. */
    refineScale(imageErodedSub, coarseScale, corner = 0) {
        if (coarseScale === null) return { bestScale: null, allMaxT: 0 };

        return MatScope.run((scope) => {
            const descentPerStep = (this.markerRescaleRange[1] - this.markerRescaleRange[0]) / this.markerRescaleSteps;
            const step = (descentPerStep / 2) / 100.0;
            const minS = this.markerRescaleRange[0] / 100.0;
            const maxS = this.markerRescaleRange[1] / 100.0;

            const c = this.cornerRect(corner, imageErodedSub.cols, imageErodedSub.rows);
            const region = scope.track(imageErodedSub.roi(new cv.Rect(c.x, c.y, c.w, c.h)));

            let bestScale = null;
            let bestT = 0;

            for (const raw of [coarseScale, coarseScale + step, coarseScale - step]) {
                const s = Math.min(maxS, Math.max(minS, raw));
                const targetH = Math.floor(this.markerMat.rows * s);
                if (targetH < 10 || targetH > region.rows || targetH > region.cols) continue;

                const rescaledMarker = scope.track(ImageUtils.resize_util_h(this.markerMat, targetH));
                const res = scope.track(new cv.Mat());
                cv.matchTemplate(region, rescaledMarker, res, cv.TM_CCOEFF_NORMED);
                const maxT = cv.minMaxLoc(res).maxVal;

                if (maxT > bestT) {
                    bestT = maxT;
                    bestScale = s;
                }
                scope.release(res);
                scope.release(rescaledMarker);
            }

            return { bestScale, allMaxT: bestT };
        });
    }

    /** Full-resolution sweep; only used when the coarse pyramid finds nothing. */
    getBestMatch(imageErodedSub) {
        return MatScope.run((scope) => {
            const descentPerStep = (this.markerRescaleRange[1] - this.markerRescaleRange[0]) / this.markerRescaleSteps;
            let bestScale = null;
            let allMaxT = 0;

            for (let r0 = this.markerRescaleRange[1]; r0 > this.markerRescaleRange[0]; r0 -= descentPerStep) {
                const s = r0 / 100.0;
                if (s === 0) continue;
                const targetH = Math.floor(this.markerMat.rows * s);
                if (targetH > imageErodedSub.rows || targetH < 10) continue;

                const rescaledMarker = scope.track(ImageUtils.resize_util_h(this.markerMat, targetH));
                const res = scope.track(new cv.Mat());
                cv.matchTemplate(imageErodedSub, rescaledMarker, res, cv.TM_CCOEFF_NORMED);
                const maxT = cv.minMaxLoc(res).maxVal;

                if (maxT > allMaxT) {
                    allMaxT = maxT;
                    bestScale = s;
                }
                scope.release(res);
                scope.release(rescaledMarker);
            }
            return { bestScale, allMaxT };
        });
    }

    /** Parabolic interpolation of a matchTemplate peak (clamped to +/-0.5 px). */
    static subPixelPeak(res, loc) {
        const data = res.data32F;
        const w = res.cols;
        let dx = 0;
        let dy = 0;
        const center = data[loc.y * w + loc.x];

        if (loc.x > 0 && loc.x < w - 1) {
            const l = data[loc.y * w + loc.x - 1];
            const r = data[loc.y * w + loc.x + 1];
            const denom = l - 2 * center + r;
            if (Math.abs(denom) > 1e-6) dx = (l - r) / (2 * denom);
        }
        if (loc.y > 0 && loc.y < res.rows - 1) {
            const u = data[(loc.y - 1) * w + loc.x];
            const d = data[(loc.y + 1) * w + loc.x];
            const denom = u - 2 * center + d;
            if (Math.abs(denom) > 1e-6) dy = (u - d) / (2 * denom);
        }

        return {
            dx: Math.max(-0.5, Math.min(0.5, dx)),
            dy: Math.max(-0.5, Math.min(0.5, dy))
        };
    }
}
