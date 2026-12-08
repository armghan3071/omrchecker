/**
 * src/utils/image.js
 * Strict port of image.py + JS Memory Registry
 */
import logger from '../logger.js';
import { VFS } from './file.js';
import { MatScope } from './matScope.js';

export const CLAHE_HELPER = {
    apply: (mat, clipLimit = 5.0) => {
        const clahe = new cv.CLAHE(clipLimit, new cv.Size(8, 8));
        const dst = new cv.Mat();
        try {
            clahe.apply(mat, dst);
        } catch (err) {
            if (!dst.isDeleted()) dst.delete();
            throw err;
        } finally {
            clahe.delete();
        }
        return dst;
    }
};

export class ImageUtils {
    // --- JS-Specific Registry (reference assets only) ---
    static loadedImages = new Map();

    /** Longest-side decode cap; keeps 12-48MP camera photos at ~3-4 MP. */
    static DEFAULT_MAX_DECODE_DIMENSION = 2400;

    static register_file(name, mat) {
        // Store the Mat object in memory mapped to its filename
        this.loadedImages.set(name, mat);
    }

    /** Releases every cached reference Mat. Called between batches. */
    static clear_cache() {
        for (const mat of this.loadedImages.values()) {
            try {
                if (mat && (typeof mat.isDeleted !== 'function' || !mat.isDeleted())) mat.delete();
            } catch (_) {
                /* already released */
            }
        }
        this.loadedImages.clear();
    }

    /**
     * Decode an image from the VFS into a 1-channel cv.Mat.
     *
     * Student sheets must use cache=false: the returned Mat is owned by the
     * caller and released after the sheet is processed. Only small reference
     * assets (marker / alignment reference) should pass cache=true.
     */
    static async get_image_by_name(
        name,
        { cache = false, maxDim = ImageUtils.DEFAULT_MAX_DECODE_DIMENSION } = {}
    ) {
        // 1. Check Memory Cache
        if (cache) {
            const cached = this.loadedImages.get(name);
            if (cached && !cached.isDeleted()) return cached;
        }

        // 2. Check VFS and Decode
        if (!VFS.files.has(name)) return null;
        const content = VFS.files.get(name);

        // P5.4: the main thread pre-decoded this sheet to 1-channel luma
        // because this worker has no OffscreenCanvas (iOS < 16.4).
        if (content && content.rawGray) {
            try {
                const mat = ImageUtils.grayMatFromRawGray(content.rawGray);
                if (cache) this.register_file(name, mat);
                logger.info(`Loaded pre-decoded image: ${name} (${mat.cols}x${mat.rows})`);
                return mat;
            } catch (e) {
                logger.error(`Invalid pre-decoded image '${name}': ${e.message}`);
                return null;
            }
        }

        // Don't try to decode if it's clearly a string (config/template)
        if (typeof content === 'string') return null;

        try {
            const mat = await ImageUtils.decode_to_gray_mat(content, maxDim);
            if (cache) this.register_file(name, mat);
            logger.info(`Decoded and loaded image: ${name} (${mat.cols}x${mat.rows})`);
            return mat;
        } catch (e) {
            logger.error(`Failed to load image '${name}' from VFS: ${e.message}`);
            return null;
        }
    }

    /**
     * Resolution-capped, EXIF-aware decode straight into a 1-channel CV_8UC1 Mat.
     *
     * Peak transient memory for a 48MP photo drops from ~768 MB (RGBA bitmap +
     * canvas + ImageData + WASM Mat) to ~24 MB, and the WASM allocation is
     * 1 byte/px instead of 4.
     */
    static async decode_to_gray_mat(content, maxDim = ImageUtils.DEFAULT_MAX_DECODE_DIMENSION) {
        let bitmap = null;
        let canvas = null;
        try {
            bitmap = await ImageUtils._createOrientedBitmap(content);

            let targetW = bitmap.width;
            let targetH = bitmap.height;
            const longest = Math.max(targetW, targetH);
            if (maxDim > 0 && longest > maxDim) {
                const scale = maxDim / longest;
                targetW = Math.max(1, Math.round(targetW * scale));
                targetH = Math.max(1, Math.round(targetH * scale));
            }

            // Drawing the (already EXIF-oriented) bitmap onto an explicit target
            // canvas avoids Safari's createImageBitmap resize+EXIF aspect bug.
            canvas = new OffscreenCanvas(targetW, targetH);
            const ctx = canvas.getContext('2d', { willReadFrequently: true });
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = 'high';
            ctx.drawImage(bitmap, 0, 0, targetW, targetH);

            // Free the decoded GPU/RAM bitmap BEFORE allocating ImageData
            bitmap.close();
            bitmap = null;

            const grayMat = new cv.Mat(targetH, targetW, cv.CV_8UC1);
            try {
                const dst = grayMat.data; // Direct Uint8Array view into WASM heap
                // Read the canvas in ~1 MB bands: a full-size ImageData copy
                // would add another 4 bytes/px on top of the canvas backing.
                const bandH = Math.max(1, Math.floor((1 << 20) / Math.max(1, targetW * 4)));
                for (let y = 0; y < targetH; y += bandH) {
                    const h = Math.min(bandH, targetH - y);
                    const { data } = ctx.getImageData(0, y, targetW, h);
                    const base = y * targetW;
                    const numPixels = targetW * h;
                    // Fast integer BT.601 luma: (77*R + 150*G + 29*B + 128) >> 8
                    for (let p = 0, s = 0; p < numPixels; p++, s += 4) {
                        dst[base + p] = (77 * data[s] + 150 * data[s + 1] + 29 * data[s + 2] + 128) >> 8;
                    }
                }
                return grayMat;
            } catch (err) {
                if (!grayMat.isDeleted()) grayMat.delete();
                throw err;
            } finally {
                // Release the canvas backing store as soon as the pixels are read
                canvas.width = 0;
                canvas.height = 0;
                canvas = null;
            }
        } finally {
            if (bitmap) bitmap.close();
            if (canvas) {
                canvas.width = 0;
                canvas.height = 0;
            }
        }
    }

    /**
     * P5.4: wrap a `{ width, height, buffer }` luma payload in a CV_8UC1 Mat.
     * Zero canvas calls, so it works inside iOS 15/16.0-16.3 workers.
     */
    static grayMatFromRawGray(rawGray) {
        const width = Number(rawGray?.width);
        const height = Number(rawGray?.height);
        const buffer = rawGray?.buffer;

        if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
            throw new Error('rawGray has invalid dimensions');
        }
        if (!buffer || typeof buffer.byteLength !== 'number' || buffer.byteLength !== width * height) {
            throw new Error(`rawGray buffer must be exactly ${width * height} bytes (1 channel)`);
        }

        const mat = new cv.Mat(height, width, cv.CV_8UC1);
        try {
            mat.data.set(new Uint8Array(buffer));
        } catch (err) {
            if (!mat.isDeleted()) mat.delete();
            throw err;
        }
        return mat;
    }

    /**
     * P5.4: main-thread fallback decode. Uses a pooled HTMLCanvasElement (not
     * OffscreenCanvas) and returns a transferable 1-channel luma buffer, so
     * only ~4 MB per sheet crosses the boundary.
     */
    static async decodeToGrayRaw(content, { maxDim = ImageUtils.DEFAULT_MAX_DECODE_DIMENSION } = {}) {
        let bitmap = null;
        let canvas = null;
        try {
            bitmap = await ImageUtils._createOrientedBitmap(content);

            let targetW = bitmap.width;
            let targetH = bitmap.height;
            const longest = Math.max(targetW, targetH);
            if (maxDim > 0 && longest > maxDim) {
                const scale = maxDim / longest;
                targetW = Math.max(1, Math.round(targetW * scale));
                targetH = Math.max(1, Math.round(targetH * scale));
            }

            canvas = ImageUtils._acquireCanvas(targetW, targetH);
            const ctx = canvas.getContext('2d', { willReadFrequently: true });
            if (!ctx) throw new Error('The decode canvas has no 2d context');
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = 'high';
            ctx.drawImage(bitmap, 0, 0, targetW, targetH);

            bitmap.close();
            bitmap = null;

            const { data } = ctx.getImageData(0, 0, targetW, targetH);
            const luma = new Uint8Array(targetW * targetH);
            for (let p = 0, s = 0; p < luma.length; p++, s += 4) {
                luma[p] = (77 * data[s] + 150 * data[s + 1] + 29 * data[s + 2] + 128) >> 8;
            }

            return { width: targetW, height: targetH, buffer: luma.buffer };
        } finally {
            if (bitmap) bitmap.close();
            if (canvas) ImageUtils._releaseCanvas(canvas);
        }
    }

    static async _createOrientedBitmap(content) {
        try {
            return await createImageBitmap(content, { imageOrientation: 'from-image' });
        } catch (_) {
            // Older WebViews reject unknown orientation values
            return await createImageBitmap(content);
        }
    }

    /**
     * Effective processing box: never smaller than the template page, so the
     * sheet is not downscaled below its final bubble-reading resolution.
     */
    static compute_processing_box(config, template) {
        const pageW = template?.page_dimensions?.[0] ?? 0;
        const pageH = template?.page_dimensions?.[1] ?? 0;
        const boxW = Math.max(config?.dimensions?.processing_width || 0, pageW);
        const boxH = Math.max(config?.dimensions?.processing_height || 0, pageH);
        return { boxW, boxH };
    }

    /** Aspect-preserving fit inside the box. Never upscales. */
    static fit_dimensions(srcW, srcH, boxW, boxH) {
        let scale = 1;
        if (srcW > 0 && srcH > 0 && boxW > 0 && boxH > 0) {
            scale = Math.min(1, boxW / srcW, boxH / srcH);
        }
        return {
            width: Math.max(1, Math.round(srcW * scale)),
            height: Math.max(1, Math.round(srcH * scale)),
            scale
        };
    }

    /**
     * P4.4: rasterize a Mat straight into a JPEG/PNG Blob.
     * No FileReader, no Base64 (+33% bytes, UTF-16 strings) - a Blob is
     * structured-cloned to the main thread as a browser handle.
     * `maxWidth`/`maxHeight` cap the preview so mobile transfers stay small.
     */
    static async matToBlob(mat, { type = 'image/jpeg', quality = 0.82, maxWidth = 1280, maxHeight = 1280 } = {}) {
        if (!mat || mat.isDeleted()) return null;

        // P5.4: a worker without OffscreenCanvas cannot encode. Hand back raw
        // RGBA instead; app.mjs turns it into a Blob on the main thread.
        if (typeof OffscreenCanvas === 'undefined') {
            return ImageUtils.matToRawRGBA(mat, { maxWidth, maxHeight });
        }

        return MatScope.runAsync(async (scope) => {
            let src = mat;
            if (mat.cols > maxWidth || mat.rows > maxHeight) {
                const scale = Math.min(maxWidth / mat.cols, maxHeight / mat.rows);
                src = scope.track(ImageUtils.resize_util(
                    mat,
                    Math.max(1, Math.round(mat.cols * scale)),
                    Math.max(1, Math.round(mat.rows * scale))
                ));
            }

            const rgba = scope.track(new cv.Mat());
            if (src.channels() === 1) {
                cv.cvtColor(src, rgba, cv.COLOR_GRAY2RGBA);
            } else if (src.channels() === 3) {
                cv.cvtColor(src, rgba, cv.COLOR_BGR2RGBA);
            } else {
                src.copyTo(rgba);
            }

            const imgData = new ImageData(
                new Uint8ClampedArray(rgba.data),
                rgba.cols,
                rgba.rows
            );
            scope.release(rgba);

            const canvas = ImageUtils._acquireCanvas(imgData.width, imgData.height);
            try {
                const ctx = canvas.getContext('2d');
                ctx.putImageData(imgData, 0, 0);
                return await ImageUtils._canvasToBlob(canvas, type, quality);
            } finally {
                ImageUtils._releaseCanvas(canvas);
            }
        });
    }

    /**
     * P5.4: RGBA pixels out of a Mat as a transferable payload.
     * `{ __omrRaw: true, width, height, channels: 4, buffer }`
     */
    static matToRawRGBA(mat, { maxWidth = 1280, maxHeight = 1280 } = {}) {
        if (!mat || mat.isDeleted()) return null;

        return MatScope.run((scope) => {
            let src = mat;
            if (mat.cols > maxWidth || mat.rows > maxHeight) {
                const scale = Math.min(maxWidth / mat.cols, maxHeight / mat.rows);
                src = scope.track(ImageUtils.resize_util(
                    mat,
                    Math.max(1, Math.round(mat.cols * scale)),
                    Math.max(1, Math.round(mat.rows * scale))
                ));
            }

            const rgba = scope.track(new cv.Mat());
            if (src.channels() === 1) {
                cv.cvtColor(src, rgba, cv.COLOR_GRAY2RGBA);
            } else if (src.channels() === 3) {
                cv.cvtColor(src, rgba, cv.COLOR_BGR2RGBA);
            } else {
                src.copyTo(rgba);
            }

            // Copy out of the WASM heap before the Mat is released.
            const pixels = new Uint8ClampedArray(rgba.data);
            return {
                __omrRaw: true,
                width: rgba.cols,
                height: rgba.rows,
                channels: 4,
                buffer: pixels.buffer
            };
        });
    }

    /**
     * P5.4: main-thread raw RGBA -> JPEG/PNG Blob.
     * Uses a pooled HTMLCanvasElement so repeated previews reuse one backing
     * store instead of allocating a new canvas per sheet.
     */
    static async blobFromRawRGBA(raw, { type = 'image/jpeg', quality = 0.82 } = {}) {
        if (!raw || !raw.__omrRaw) return null;

        const { width, height, buffer } = raw;
        if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
            throw new Error('raw RGBA has invalid dimensions');
        }
        if (!buffer || buffer.byteLength !== width * height * 4) {
            throw new Error(`raw RGBA buffer must be ${width * height * 4} bytes`);
        }

        const canvas = ImageUtils._acquireCanvas(width, height);
        try {
            const ctx = canvas.getContext('2d');
            if (!ctx) throw new Error('The encode canvas has no 2d context');
            const pixels = new Uint8ClampedArray(buffer);
            ctx.putImageData(new ImageData(pixels, width, height), 0, 0);
            return await ImageUtils._canvasToBlob(canvas, type, quality);
        } finally {
            ImageUtils._releaseCanvas(canvas);
        }
    }

    /** Reused HTMLCanvasElements (max 2), sized on acquire. */
    static _canvasPool = [];

    static _acquireCanvas(width, height) {
        let canvas = ImageUtils._canvasPool.pop();
        if (!canvas) {
            if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
                canvas = document.createElement('canvas');
            } else if (typeof OffscreenCanvas !== 'undefined') {
                canvas = new OffscreenCanvas(width, height);
            } else {
                throw new Error('No canvas implementation is available to encode the preview');
            }
        }
        canvas.width = width;
        canvas.height = height;
        return canvas;
    }

    static _releaseCanvas(canvas) {
        if (!canvas) return;
        canvas.width = 0;
        canvas.height = 0;
        if (ImageUtils._canvasPool.length < 2 && ImageUtils._canvasPool.indexOf(canvas) === -1) {
            ImageUtils._canvasPool.push(canvas);
        }
    }

    static _canvasToBlob(canvas, type, quality) {
        if (typeof canvas.convertToBlob === 'function') {
            return canvas.convertToBlob({ type, quality });
        }
        return new Promise((resolve, reject) => {
            if (typeof canvas.toBlob !== 'function') {
                reject(new Error('This canvas cannot encode an image'));
                return;
            }
            canvas.toBlob((blob) => {
                if (blob) resolve(blob);
                else reject(new Error('Canvas encoding failed'));
            }, type, quality);
        });
    }

    /** Backwards-compatible Data-URL form, now built on matToBlob. */
    static async matToBase64(mat, options = {}) {
        const blob = await ImageUtils.matToBlob(mat, { ...options, maxWidth: options.maxWidth ?? 4096, maxHeight: options.maxHeight ?? 4096 });
        if (!blob) return null;
        // P5.4: legacy workers can only return raw pixels; app.mjs encodes them.
        if (blob.__omrRaw) return blob;

        return await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(reader.result);
            reader.onerror = () => reject(reader.error || new Error('FileReader failed'));
            reader.readAsDataURL(blob);
        });
    }
    // --------------------------------------

    static save_img(path, mat) {
        logger.info(`Saving Image to '${path}' (Virtual)`);
        // In a real app, this would trigger a download or update VFS
    }

    static resize_util(img, u_width, u_height = null) {
        const dst = new cv.Mat();
        const { width: w, height: h } = img.size();

        if (u_height === null) {
            u_height = Math.floor(h * u_width / w);
        }

        cv.resize(img, dst, new cv.Size(u_width, u_height), 0, 0, cv.INTER_AREA);
        return dst;
    }

    static resize_util_h(img, u_height, u_width = null) {
        const dst = new cv.Mat();
        const { width: w, height: h } = img.size();

        if (u_width === null) {
            u_width = Math.floor(w * u_height / h);
        }

        cv.resize(img, dst, new cv.Size(u_width, u_height), 0, 0, cv.INTER_AREA);
        return dst;
    }

    static grab_contours(contours) {
        return contours;
    }

    static normalize_util(img, alpha = 0, beta = 255) {
        const dst = new cv.Mat();
        cv.normalize(img, dst, alpha, beta, cv.NORM_MINMAX, -1);
        return dst;
    }

    /**
     * Returns a NEW 1-channel CV_8UC1 Mat (never the input Mat).
     * Browser canvases are RGBA ordered, so COLOR_RGBA2GRAY is exact.
     */
    static to_gray(src) {
        if (src.channels() === 1) return src.clone();
        const gray = new cv.Mat();
        const code = src.channels() === 4 ? cv.COLOR_RGBA2GRAY : cv.COLOR_BGR2GRAY;
        cv.cvtColor(src, gray, code);
        return gray;
    }

    static auto_canny(image, sigma = 0.33) {
        return MatScope.run((scope) => {
            // 1. Compute Median via Histogram
            const histSize = [256];
            const ranges = [0, 255];
            const hist = scope.track(new cv.Mat());
            const mask = scope.track(new cv.Mat());
            const srcVec = scope.track(new cv.MatVector());
            srcVec.push_back(image);

            cv.calcHist(srcVec, [0], mask, hist, histSize, ranges);

            const totalPixels = image.rows * image.cols;
            const halfPixels = totalPixels / 2;
            let sum = 0;
            let median = 128;

            for(let i=0; i<256; i++) {
                sum += hist.data32F[i];
                if(sum > halfPixels) {
                    median = i;
                    break;
                }
            }
            scope.release(srcVec);
            scope.release(mask);
            scope.release(hist);

            // 2. Apply Canny
            const v = median;
            const lower = Math.floor(Math.max(0, (1.0 - sigma) * v));
            const upper = Math.floor(Math.min(255, (1.0 + sigma) * v));

            const edged = scope.track(new cv.Mat());
            cv.Canny(image, edged, lower, upper);
            return scope.keep(edged);
        });
    }

    /** P2.7: 256-entry LUTs are pure functions of gamma; build each once. */
    static _gammaCache = new Map();

    static get_gamma_lut(gamma) {
        const key = String(gamma);
        let lutValues = ImageUtils._gammaCache.get(key);
        if (!lutValues) {
            const invGamma = 1.0 / gamma;
            lutValues = new Uint8Array(256);
            for (let i = 0; i < 256; i++) {
                lutValues[i] = Math.min(255, Math.max(0, Math.pow(i / 255.0, invGamma) * 255.0));
            }
            ImageUtils._gammaCache.set(key, lutValues);
        }
        return lutValues;
    }

    static adjust_gamma(image, gamma = 1.0) {
        return MatScope.run((scope) => {
            const lut = scope.track(new cv.Mat(1, 256, cv.CV_8U));
            lut.data.set(ImageUtils.get_gamma_lut(gamma));

            const dst = scope.track(new cv.Mat());
            cv.LUT(image, lut, dst);
            return scope.keep(dst);
        });
    }

    /**
     * P3.3: tie-safe ordering. The old x+y / y-x split collided for corners
     * with equal sums (a 45-degree rotated page) and could return TL==TR.
     * Sorting around the centroid first guarantees a simple quad, then the
     * cycle is rotated so index 0 is the top-left corner.
     */
    static order_points(pts) {
        const points = pts.map((p) => (Array.isArray(p) ? { x: p[0], y: p[1] } : { x: p.x, y: p.y }));
        if (points.length !== 4) return pts.map((p) => (Array.isArray(p) ? p : [p.x, p.y]));

        const cx = points.reduce((s, p) => s + p.x, 0) / 4;
        const cy = points.reduce((s, p) => s + p.y, 0) / 4;

        points.sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));

        let best = 0;
        let bestSum = Infinity;
        let bestY = Infinity;
        for (let i = 0; i < 4; i++) {
            const sum = points[i].x + points[i].y;
            if (sum < bestSum - 1e-9 || (Math.abs(sum - bestSum) <= 1e-9 && points[i].y < bestY)) {
                best = i;
                bestSum = sum;
                bestY = points[i].y;
            }
        }

        const ordered = [];
        for (let k = 0; k < 4; k++) {
            const p = points[(best + k) % 4];
            ordered.push([p.x, p.y]);
        }
        return ordered;
    }

    static four_point_transform(image, pts) {
        const rect = this.order_points(pts);
        const [tl, tr, br, bl] = rect;

        const dist = (p1, p2) => Math.hypot(p1[0] - p2[0], p1[1] - p2[1]);

        const maxWidth = Math.max(1, Math.floor(Math.max(dist(br, bl), dist(tr, tl))));
        const maxHeight = Math.max(1, Math.floor(Math.max(dist(tr, br), dist(tl, bl))));

        // P3.3: reject degenerate quads instead of letting warpPerspective
        // throw (or collapse the sheet into an unreadable strip).
        let shoelace = 0;
        for (let i = 0; i < 4; i++) {
            const [x1, y1] = rect[i];
            const [x2, y2] = rect[(i + 1) % 4];
            shoelace += x1 * y2 - x2 * y1;
        }
        const area = Math.abs(shoelace) / 2;

        if (area < 64 || maxWidth < 32 || maxHeight < 32) {
            logger.warning(`[four_point_transform] Degenerate quad (area=${area.toFixed(1)}, ${maxWidth}x${maxHeight}); skipping warp.`);
            return null;
        }

        return MatScope.run((scope) => {
            // Flatten points for Mat construction
            const srcFlat = [].concat(...tl, ...tr, ...br, ...bl);
            const dstFlat = [
                0, 0,
                maxWidth - 1, 0,
                maxWidth - 1, maxHeight - 1,
                0, maxHeight - 1
            ];

            const srcMat = scope.track(cv.matFromArray(4, 1, cv.CV_32FC2, srcFlat));
            const dstMat = scope.track(cv.matFromArray(4, 1, cv.CV_32FC2, dstFlat));

            const M = scope.track(cv.getPerspectiveTransform(srcMat, dstMat));
            const warped = scope.track(new cv.Mat());
            // BORDER_REPLICATE avoids pitch-black wedges skewing the histogram.
            cv.warpPerspective(image, warped, M, new cv.Size(maxWidth, maxHeight),
                cv.INTER_LINEAR, cv.BORDER_REPLICATE);

            return scope.keep(warped);
        });
    }

    /**
     * P3.1: flat-field illumination normalization.
     * Estimates a low-frequency background envelope (downsampled closing +
     * blur), then divides the sheet by it. Hand shadows and vignetting become
     * uniform paper, so a bubble's intensity no longer depends on where it sits.
     */
    static normalize_illumination(gray, bubbleW = 16, bubbleH = 16, clipLimit = 0) {
        if (!gray || gray.isDeleted()) return null;
        if (gray.channels() !== 1) return gray.clone();

        return MatScope.run((scope) => {
            // 1. 8x downsampled background envelope. The illumination field is
            // smooth (shadows/vignetting span hundreds of pixels), so this is
            // plenty of resolution and keeps the morphology cheap.
            const scale = 8;
            const bw = Math.max(8, Math.round(gray.cols / scale));
            const bh = Math.max(8, Math.round(gray.rows / scale));
            const small = scope.track(new cv.Mat());
            cv.resize(gray, small, new cv.Size(bw, bh), 0, 0, cv.INTER_AREA);

            // 2. Close with a kernel larger than a bubble: erases bubbles/lettering
            const kd = Math.max(5, (Math.ceil(Math.max(bubbleW, bubbleH) / scale) * 2 + 1) | 1);
            const kernel = scope.track(cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(kd, kd)));
            const closed = scope.track(new cv.Mat());
            cv.morphologyEx(small, closed, cv.MORPH_CLOSE, kernel);

            // 3. Floor the background at 20 (cheap: still on the tiny image)
            const floorMat = scope.track(new cv.Mat(small.rows, small.cols, cv.CV_8UC1, new cv.Scalar(20)));
            const floored = scope.track(new cv.Mat());
            cv.max(closed, floorMat, floored);

            // 4. Smooth tile transitions, then upsample back. NEAREST is enough
            // for a smooth gain field and a fraction of INTER_LINEAR's cost.
            const smooth = scope.track(new cv.Mat());
            cv.GaussianBlur(floored, smooth, new cv.Size(5, 5), 0);

            // 5. Evenly lit scans (flat bed / synthetic sheet) need no full-res
            // quotient at all: the correction would be the identity.
            const smallData = smooth.data;
            let lo = 255;
            let hi = 0;
            for (let i = 0; i < smallData.length; i++) {
                const v = smallData[i];
                if (v < lo) lo = v;
                if (v > hi) hi = v;
            }
            if (hi - lo < 25) {
                return scope.keep(gray.clone());
            }

            const bg = scope.track(new cv.Mat());
            cv.resize(smooth, bg, new cv.Size(gray.cols, gray.rows), 0, 0, cv.INTER_NEAREST);

            // 6. Flat-field quotient: I / B * 245 (saturating)
            const flat = scope.track(new cv.Mat());
            cv.divide(gray, bg, flat, 245.0, cv.CV_8U);

            if (clipLimit > 0) {
                const clahe = new cv.CLAHE(clipLimit, new cv.Size(12, 12));
                const enhanced = scope.track(new cv.Mat());
                try {
                    clahe.apply(flat, enhanced);
                } finally {
                    clahe.delete();
                }
                return scope.keep(enhanced);
            }

            return scope.keep(flat);
        });
    }
}
