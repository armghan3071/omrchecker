/**
 * src/processors/CropPage.js
 * Two-pass page detection: high-contrast first, low-contrast fallback second.
 */
import logger from '../logger.js';
import { ImagePreprocessor } from './manager.js';
import { ImageUtils, CLAHE_HELPER } from '../utils/image.js';
import { InteractionUtils } from '../utils/interaction.js';
import { MatScope } from '../utils/matScope.js';

const STRICT_MAX_COSINE = 0.55;
const FALLBACK_MAX_COSINE = 0.72;
const APPROX_EPSILONS = [0.02, 0.03, 0.04, 0.015];
const ASPECT_MIN = 0.35;
const ASPECT_MAX = 2.8;

function angle(p1, p2, p0) {
    const dx1 = p1.x - p0.x;
    const dy1 = p1.y - p0.y;
    const dx2 = p2.x - p0.x;
    const dy2 = p2.y - p0.y;
    return (dx1 * dx2 + dy1 * dy2) / Math.sqrt(
        ((dx1 * dx1 + dy1 * dy1) * (dx2 * dx2 + dy2 * dy2)) + 1e-10
    );
}

function maxCosineOf(approxMat) {
    let maxCosine = 0;
    const data = approxMat.data32S;
    const pts = [];
    for (let i = 0; i < approxMat.rows * 2; i += 2) {
        pts.push({ x: data[i], y: data[i + 1] });
    }

    for (let i = 2; i < 5; i++) {
        maxCosine = Math.max(maxCosine, Math.abs(angle(pts[i % 4], pts[i - 2], pts[i - 1])));
    }
    return maxCosine;
}

function quadBounds(approxMat) {
    const data = approxMat.data32S;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (let i = 0; i < 8; i += 2) {
        minX = Math.min(minX, data[i]);
        maxX = Math.max(maxX, data[i]);
        minY = Math.min(minY, data[i + 1]);
        maxY = Math.max(maxY, data[i + 1]);
    }
    return { w: Math.max(1, maxX - minX), h: Math.max(1, maxY - minY) };
}

export class CropPage extends ImagePreprocessor {
    static NAME = "CropPage"
    constructor(options, relativeDir, imageInstanceOps) {
        super(options, relativeDir, imageInstanceOps);
        const k = this.options.morphKernel || [10, 10];
        this.morphKernelSize = new cv.Size(parseInt(k[0]), parseInt(k[1]));
    }

    apply_filter(image, filePath) {
        return MatScope.run((scope) => {
            let gray = image;
            if (image.channels() !== 1) gray = scope.track(ImageUtils.to_gray(image));

            const blurred = scope.track(new cv.Mat());
            cv.GaussianBlur(gray, blurred, new cv.Size(5, 5), 0);

            const normalized = scope.track(ImageUtils.normalize_util(blurred));

            const sheet = scope.track(this.findPage(normalized, filePath, image.cols, image.rows));

            const data = sheet.data32S;
            const pts = [];
            for (let i = 0; i < sheet.rows * 2; i += 2) {
                pts.push({ x: data[i], y: data[i + 1] });
            }

            // P3.3: a page already filling the frame needs no identity warp
            if (CropPage.isFullFrameQuad(pts, image.cols, image.rows)) {
                logger.info(`[CropPage] Page fills the frame; skipping identity warp.`);
                return scope.keep(image.clone());
            }

            const warped = scope.track(ImageUtils.four_point_transform(image, pts));
            if (!warped) {
                logger.error(`[CropPage] Degenerate page quad for '${filePath}'.`);
                return null;
            }

            const config = this.tuning_config;
            if (config.outputs.show_image_level >= 2) {
                InteractionUtils.show(`Warped: ${filePath}`, warped, {config});
            }

            return scope.keep(warped);
        });
    }

    static isFullFrameQuad(pts, w, h) {
        if (!pts || pts.length !== 4) return false;
        const tol = Math.max(3, Math.round(Math.max(w, h) * 0.015));
        const expected = [[0, 0], [w, 0], [w, h], [0, h]];
        return expected.every(([ex, ey]) => pts.some(
            (p) => Math.abs(p.x - ex) <= tol && Math.abs(p.y - ey) <= tol
        ));
    }

    findPage(image, filePath, originalW, originalH) {
        return MatScope.run((scope) => {
            let sheet = this.findPagePass(scope, image, filePath, 1);
            if (!sheet) {
                logger.info(`[CropPage] Pass 1 found no boundary; trying the low-contrast fallback.`);
                sheet = this.findPagePass(scope, image, filePath, 2);
            }

            // FAIL-SAFE: Return Full Image Boundary
            if (!sheet) {
                logger.warning(`No boundary found for '${filePath}'. Assuming full image is the page.`);
                sheet = new cv.Mat(4, 1, cv.CV_32SC2);
                sheet.data32S.set([
                    0, 0,
                    originalW, 0,
                    originalW, originalH,
                    0, originalH
                ]);
            }

            return scope.keep(sheet);
        });
    }

    /**
     * Pass 1: truncate/normalize + morph close + auto-Canny (adaptive thresholds
     * instead of a hardcoded 75/200) + 3x3 dilate to bridge hairline gaps.
     * Pass 2: CLAHE + adaptiveThreshold for beige desks / dim classrooms.
     */
    findPagePass(scope, image, filePath, pass) {
        const totalArea = image.rows * image.cols;
        const minArea = totalArea * (pass === 1 ? 0.05 : 0.12);

        let binary;

        if (pass === 1) {
            const thresh = scope.track(new cv.Mat());
            cv.threshold(image, thresh, 200, 255, cv.THRESH_TRUNC);

            const norm = scope.track(ImageUtils.normalize_util(thresh));

            const kernel = scope.track(cv.getStructuringElement(cv.MORPH_RECT, this.morphKernelSize));
            const closed = scope.track(new cv.Mat());
            cv.morphologyEx(norm, closed, cv.MORPH_CLOSE, kernel);

            const edge = scope.track(ImageUtils.auto_canny(closed, 0.33));
            const dilKernel = scope.track(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3)));
            const dilated = scope.track(new cv.Mat());
            cv.dilate(edge, dilated, dilKernel, new cv.Point(-1, -1), 1);
            binary = dilated;
        } else {
            const gray = image.channels() === 1 ? image : scope.track(ImageUtils.to_gray(image));
            const clahed = scope.track(CLAHE_HELPER.apply(gray, 2.5));

            const adaptive = scope.track(new cv.Mat());
            cv.adaptiveThreshold(clahed, adaptive, 255,
                cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY_INV, 21, 5);

            const kernel = scope.track(cv.getStructuringElement(cv.MORPH_RECT, this.morphKernelSize));
            const closed = scope.track(new cv.Mat());
            cv.morphologyEx(adaptive, closed, cv.MORPH_CLOSE, kernel);
            binary = closed;
        }

        const contours = scope.track(new cv.MatVector());
        const hierarchy = scope.track(new cv.Mat());
        cv.findContours(binary, contours, hierarchy, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);

        // O(N) bounding-box rejection first; only survivors get a hull.
        const ranked = [];
        for (let i = 0; i < contours.size(); i++) {
            const c = scope.track(contours.get(i));
            const rect = cv.boundingRect(c);
            if (rect.width * rect.height < minArea) { scope.release(c); continue; }

            const hull = scope.track(new cv.Mat());
            cv.convexHull(c, hull);
            const hullArea = cv.contourArea(hull);
            if (hullArea < minArea) continue;

            ranked.push({ hull, area: hullArea });
        }
        ranked.sort((a, b) => b.area - a.area);

        let fallback = null;
        let fallbackArea = 0;

        for (let i = 0; i < Math.min(10, ranked.length); i++) {
            const { hull, area } = ranked[i];
            const peri = cv.arcLength(hull, true);

            for (const eps of APPROX_EPSILONS) {
                const approx = scope.track(new cv.Mat());
                cv.approxPolyDP(hull, approx, eps * peri, true);
                if (approx.rows !== 4) continue;

                if (typeof cv.isContourConvex === 'function' && !cv.isContourConvex(approx)) continue;

                const maxCos = maxCosineOf(approx);
                if (maxCos >= FALLBACK_MAX_COSINE) continue;

                // Perfect match
                if (maxCos < STRICT_MAX_COSINE) {
                    logger.info(`Found Page Boundary (pass ${pass}). Area: ${(area / totalArea * 100).toFixed(1)}%`);
                    return scope.keep(approx);
                }

                // Validate the fallback quad (convex + plausible aspect ratio)
                const bounds = quadBounds(approx);
                const aspect = bounds.w / bounds.h;
                if (aspect >= ASPECT_MIN && aspect <= ASPECT_MAX && area > fallbackArea) {
                    if (fallback) scope.release(fallback);
                    fallback = scope.keep(approx);
                    fallbackArea = area;
                }
            }
        }

        return fallback;
    }
}
