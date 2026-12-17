/**
 * src/core.js
 * Complete Port: Logic + Auto-Alignment + Drawing
 */
import { ImageUtils, CLAHE_HELPER } from './utils/image.js';
import { InteractionUtils } from './utils/interaction.js';
import { MatScope } from './utils/matScope.js';
import logger from './logger.js';
import {
    get_CLR_BLACK,
    get_CLR_GRAY,
    get_CLR_DARK_GRAY,
    TEXT_SIZE,
    GLOBAL_PAGE_THRESHOLD_WHITE,
    GLOBAL_PAGE_THRESHOLD_BLACK
} from './constants.js';

export class ImageInstanceOps {
    constructor(tuningConfig) {
        this.tuning_config = tuningConfig;
        this.save_img_list = {};
        this.save_image_level = tuningConfig.outputs.save_image_level;
        // Effective size used by apply_preprocessors; processors (e.g.
        // CropOnMarkers) must size their reference assets against it.
        this.processing_dimensions = {
            width: tuningConfig.dimensions.processing_width,
            height: tuningConfig.dimensions.processing_height
        };
        for(let i=1; i<=6; i++) this.save_img_list[i] = [];
    }

    async apply_preprocessors(filePath, inOmr, template) {
        const config = this.tuning_config;

        return MatScope.runAsync(async (scope) => {
            // Takes ownership of inOmr: it is released even if resize throws.
            scope.track(inOmr);

            // P2.2: never shrink the sheet below the template page size, and
            // preserve aspect ratio instead of forcing 666x820 onto every photo.
            // When a geometric cropper (CropOnMarkers / CropPage) runs first,
            // template.page_dimensions describes the POST-CROP interior region,
            // NOT the full uncropped sheet—so keep the decoded sheet resolution
            // (already capped at max_decode_dimension) until cropping finishes.
            let { boxW, boxH } = ImageUtils.compute_processing_box(config, template);
            const src = inOmr.size();
            const hasCropper = Array.isArray(template?.pre_processors) && template.pre_processors.some(
                (pp) => pp?.constructor?.NAME === 'CropOnMarkers' || pp?.constructor?.NAME === 'CropPage'
            );
            if (hasCropper) {
                const maxDec = config?.dimensions?.max_decode_dimension || ImageUtils.DEFAULT_MAX_DECODE_DIMENSION;
                boxW = Math.max(boxW, Math.min(src.width, maxDec));
                boxH = Math.max(boxH, Math.min(src.height, maxDec));
            }
            const fit = ImageUtils.fit_dimensions(src.width, src.height, boxW, boxH);
            this.processing_dimensions = { width: fit.width, height: fit.height };

            let processed = scope.track(ImageUtils.resize_util(inOmr, fit.width, fit.height));
            scope.release(inOmr);

            // Enforce the 1-channel grayscale invariant for the whole CV pipeline.
            if (processed.channels() !== 1) {
                const gray = scope.track(ImageUtils.to_gray(processed));
                scope.release(processed);
                processed = gray;
            }

            for (const pp of template.pre_processors) {
                let next = pp.apply_filter(processed, filePath);
                if (next instanceof Promise) next = await next;

                if (next === null) {
                    // Scope releases `processed`
                    return null;
                }
                if (next !== processed) {
                    scope.release(processed);
                    processed = scope.track(next);
                }
            }

            return scope.keep(processed);
        });
    }

    /**
     * @param {boolean} needMarkedImage P2.7: overlay rendering costs ~27 MB RAM
     *   and 25-55 ms per sheet. Only build it when someone will see it.
     */
    read_omr_response(template, image, name, saveDir=null, needMarkedImage=true) {
        const config = this.tuning_config;
        const autoAlign = config.alignment_params.auto_align;

        const PAGE_TYPE = config.threshold_params.PAGE_TYPE_FOR_THRESHOLD;
        const pageDefault = PAGE_TYPE === "white" ? GLOBAL_PAGE_THRESHOLD_WHITE : GLOBAL_PAGE_THRESHOLD_BLACK;
        const MIN_GAP = config.threshold_params.MIN_GAP ?? 30;
        const MIN_LOCAL_CONTRAST = config.threshold_params.MIN_LOCAL_CONTRAST ?? 18;

        return MatScope.run((scope) => {
            // 1. Resize & Normalize into a guaranteed 1-channel grayscale image
            let img = scope.track(
                ImageUtils.resize_util(image, template.page_dimensions[0], template.page_dimensions[1])
            );
            if (img.channels() !== 1) {
                const gray = scope.track(ImageUtils.to_gray(img));
                scope.release(img);
                img = gray;
            }

            // P3.1: flat-field the sheet so hand shadows / vignetting do not
            // darken one column's paper below another column's pencil marks.
            // This must run BEFORE the min-max stretch: stretching first maps
            // a shadowed page to 0 and the shadow can no longer be divided out.
            if (config.threshold_params.illumination_normalization === true) {
                const firstBlock = template.field_blocks[0];
                const bw = firstBlock?.bubbleDimensions?.[0] ?? 16;
                const bh = firstBlock?.bubbleDimensions?.[1] ?? 16;
                const flat = scope.track(ImageUtils.normalize_illumination(
                    img, bw, bh, config.threshold_params.clahe_clip_limit ?? 0
                ));
                if (flat) {
                    scope.release(img);
                    img = flat;
                }
            }

            const normed = scope.track(ImageUtils.normalize_util(img));
            scope.release(img);
            img = normed;

            // P2.3: one integral image per sheet -> O(1) mean for any rectangle.
            // 32-bit sums overflow above ~8.4 MP of white pixels; fall back to 64F.
            const use64F = img.rows * img.cols > 8_000_000;
            const sumMat = scope.track(new cv.Mat());
            cv.integral(img, sumMat, use64F ? cv.CV_64F : cv.CV_32S);
            const sumData = use64F ? sumMat.data64F : sumMat.data32S;
            const sumStride = img.cols + 1;

            const rectMean = (x0, y0, w, h) => {
                const x1 = x0 + w;
                const y1 = y0 + h;
                return (
                    sumData[y1 * sumStride + x1] -
                    sumData[y0 * sumStride + x1] -
                    sumData[y1 * sumStride + x0] +
                    sumData[y0 * sumStride + x0]
                ) / (w * h);
            };

            // P3.5: trim the printed ring (12%) and weight the pencil core (25%)
            // so +/-3 px warp jitter no longer swings empty-bubble intensity.
            const bubbleMean = (x, y, boxW, boxH) => {
                if (boxW >= 12 && boxH >= 12) {
                    const dx = Math.floor(boxW * 0.12);
                    const dy = Math.floor(boxH * 0.12);
                    const cx = Math.floor(boxW * 0.25);
                    const cy = Math.floor(boxH * 0.25);
                    const outer = rectMean(x + dx, y + dy, boxW - 2 * dx, boxH - 2 * dy);
                    const core = rectMean(x + cx, y + cy, boxW - 2 * cx, boxH - 2 * cy);
                    return 0.6 * core + 0.4 * outer;
                }
                return rectMean(x, y, boxW, boxH);
            };

            // Overlay buffers (P2.7: only when requested)
            let finalMarked = null;
            let transpLayer = null;
            if (needMarkedImage) {
                finalMarked = scope.track(new cv.Mat());
                cv.cvtColor(img, finalMarked, cv.COLOR_GRAY2BGR);
                transpLayer = scope.track(finalMarked.clone());
            }

            // `morph` is only consumed by auto-alignment and save-image level 3+
            let morph = null;
            if (autoAlign || this.save_image_level >= 3) {
                morph = scope.track(img.clone());
                this.append_save_img(3, morph);
            }

            // 2. Pre-Alignment Processing (Contrast/Morph)
            if (autoAlign) {
                const clahed = scope.track(CLAHE_HELPER.apply(morph));
                scope.release(morph);
                morph = clahed;
                this.append_save_img(3, morph);

                const gammaed = scope.track(ImageUtils.adjust_gamma(morph, config.threshold_params.GAMMA_LOW));
                scope.release(morph);
                morph = gammaed;

                const thresh = scope.track(new cv.Mat());
                cv.threshold(morph, thresh, 220, 220, cv.THRESH_TRUNC);
                scope.release(morph);

                morph = scope.track(ImageUtils.normalize_util(thresh));
                scope.release(thresh);
                this.append_save_img(3, morph);
            }

            // 3. Vertical Morphology (For Column Detection)
            if (autoAlign) {
                let morphV = scope.track(new cv.Mat());
                const vKernel = scope.track(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(2, 10)));
                cv.morphologyEx(morph, morphV, cv.MORPH_OPEN, vKernel, new cv.Point(-1,-1), 3);
                scope.release(vKernel);

                const t = scope.track(new cv.Mat());
                cv.threshold(morphV, t, 200, 200, cv.THRESH_TRUNC);
                scope.release(morphV);

                const n = scope.track(ImageUtils.normalize_util(t));
                scope.release(t);

                // Invert
                morphV = scope.track(new cv.Mat());
                cv.bitwise_not(n, morphV);
                scope.release(n);

                const t2 = scope.track(new cv.Mat());
                cv.threshold(morphV, t2, 60, 255, cv.THRESH_BINARY);
                scope.release(morphV);
                morphV = t2;

                // P2.4: a tall, thin kernel (2x5, one pass) keeps 2-4 px printed
                // guide lines alive; 5x5 x2 erased them on mobile scans.
                const guideKernel = scope.track(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(2, 5)));
                const eroded = scope.track(new cv.Mat());
                cv.erode(morphV, eroded, guideKernel, new cv.Point(-1,-1), 1);
                scope.release(morphV);
                morphV = eroded;

                this.append_save_img(6, morphV);

                // --- AUTO ALIGNMENT (projection search, no oscillation) ---
                // P6.3: `||` replaced an explicit 0 with the default.
                const matchCol = config.alignment_params.match_col ?? 0;
                const maxSteps = config.alignment_params.max_steps ?? 20;
                const stride = config.alignment_params.stride ?? 1;
                const thickness = config.alignment_params.thickness ?? 2;

                const vSum = scope.track(new cv.Mat());
                cv.integral(morphV, vSum, cv.CV_32S);
                const vData = vSum.data32S;
                const vStride = morphV.cols + 1;

                const stripMean = (x0, x1, y0, y1) => (
                    vData[y1 * vStride + x1] -
                    vData[y0 * vStride + x1] -
                    vData[y1 * vStride + x0] +
                    vData[y0 * vStride + x0]
                ) / ((x1 - x0) * (y1 - y0));

                const clampX = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.round(v)));

                for (const block of template.field_blocks) {
                    const [sX, sY] = block.origin;
                    const [dX, dY] = block.dimensions;

                    const y0 = Math.max(0, Math.min(morphV.rows - 1, Math.round(sY)));
                    const y1 = Math.max(y0 + 1, Math.min(morphV.rows, Math.round(sY + dY)));

                    // Score every candidate shift and take the global maximum:
                    // a local, greedy walk ping-ponged when both strips flickered.
                    let bestShift = 0;
                    let bestScore = -1;

                    for (let k = 0; k <= maxSteps; k++) {
                        const shifts = k === 0 ? [0] : [k * stride, -k * stride];
                        for (const sh of shifts) {
                            const lx0 = clampX(sX + sh - thickness, 0, morphV.cols - 1);
                            const lx1 = clampX(sX + sh - thickness + matchCol + thickness, lx0 + 1, morphV.cols);
                            const rx0 = clampX(sX + sh + dX - matchCol + thickness, 0, morphV.cols - 1);
                            const rx1 = clampX(sX + sh + dX + 2 * thickness, rx0 + 1, morphV.cols);

                            const score = stripMean(lx0, lx1, y0, y1) + stripMean(rx0, rx1, y0, y1);
                            if (score > bestScore) {
                                bestScore = score;
                                bestShift = sh;
                            }
                        }
                    }
                    block.shift = bestShift;
                }

                scope.release(morphV);
            }

            // 4. Data Collection
            const omrResponse = {};
            const allQVals = [];
            const allQStdVals = [];
            const allQStripArrs = [];
            let totalQStripNo = 0;

            for (const block of template.field_blocks) {
                const [boxW, boxH] = block.bubbleDimensions;
                const coords = block.coords;
                const bubbleCount = block.bubbleCount;

                // P6.5: iterate packed Int16 coordinates, not bubble objects.
                for (let rowStart = 0; rowStart < coords.length; rowStart += bubbleCount * 2) {
                    const qStripVals = [];
                    const rowEnd = rowStart + bubbleCount * 2;
                    for (let i = rowStart; i < rowEnd; i += 2) {
                        const x = coords[i] + block.shift;
                        const y = coords[i + 1];

                        // Safety ROI
                        if (x < 0 || y < 0 || x+boxW > img.cols || y+boxH > img.rows) {
                            qStripVals.push(255); // White/Empty
                            continue;
                        }

                        qStripVals.push(bubbleMean(x, y, boxW, boxH));
                    }

                    // Statistics
                    const mean = qStripVals.reduce((a,b)=>a+b,0) / qStripVals.length;
                    const variance = qStripVals.reduce((a,b)=>a + Math.pow(b-mean, 2), 0) / qStripVals.length;
                    const std = Math.sqrt(variance);

                    allQStdVals.push(Number(std.toFixed(2)));
                    allQStripArrs.push(qStripVals);
                    allQVals.push(...qStripVals);
                    totalQStripNo++;
                }
            }

            // 5. Threshold Calculation
            // Row standard deviations live in [0..~90], so they need their own
            // default threshold instead of the 0..255 page-intensity default.
            const STD_DEFAULT_THR = (config.threshold_params.MIN_JUMP ?? 25) * 0.5;
            const [globalStdThresh] = this.get_global_threshold(
                allQStdVals,
                null,
                false,
                true,
                1,
                STD_DEFAULT_THR,
                10
            );
            const [globalThr] = this.get_global_threshold(allQVals, null, false, true, 4);

            logger.info(`Thresholding:\tglobal_thr: ${globalThr.toFixed(2)} \tglobal_std_THR: ${globalStdThresh.toFixed(2)}`);

            // 6. Marking
            let totalQBoxNo = 0;
            totalQStripNo = 0;
            let perOmrThresholdAvg = 0;

            let multiMarked = 0;
            let multiRoll = 0;

            const rowConfidences = [];
            const lowConfidenceFields = [];
            const fieldConfidenceMap = {};

            // Hoisted draw primitives: no per-bubble Point/Scalar allocation.
            const clrDarkGray = needMarkedImage ? get_CLR_DARK_GRAY() : null;
            const clrGray = needMarkedImage ? get_CLR_GRAY() : null;
            const clrText = needMarkedImage ? new cv.Scalar(20, 20, 10, 255) : null;
            const pt1 = needMarkedImage ? new cv.Point(0, 0) : null;
            const pt2 = needMarkedImage ? new cv.Point(0, 0) : null;
            const textPt = needMarkedImage ? new cv.Point(0, 0) : null;

            for (const block of template.field_blocks) {
                const [boxW, boxH] = block.bubbleDimensions;
                const coords = block.coords;
                const bubbleCount = block.bubbleCount;
                const rowCount = block.rowCount;

                for (let rowIndex = 0; rowIndex < rowCount; rowIndex++) {
                    const rowLabel = block.parsed_field_labels[rowIndex];
                    const noOutliers = allQStdVals[totalQStripNo] < globalStdThresh;

                    const perQStripThreshold = this.get_local_threshold(
                        allQStripArrs[totalQStripNo],
                        globalThr,
                        noOutliers
                    );

                    perOmrThresholdAvg += perQStripThreshold;

                    // P3.2: row-relative background (median of the brighter half)
                    // and the local contrast drop a real mark must show.
                    const sortedRow = Float64Array.from(allQStripArrs[totalQStripNo]).sort();
                    const bgHalf = Math.ceil(sortedRow.length / 2);
                    const vBg = ImageInstanceOps.median_of_sorted(sortedRow.subarray(bgHalf));
                    const applyContrast = vBg > (pageDefault - MIN_GAP);

                    const detectedBubbles = [];
                    const rowStart = rowIndex * bubbleCount * 2;

                    for (let bIdx = 0; bIdx < bubbleCount; bIdx++) {
                        const val = allQVals[totalQBoxNo];
                        // Darker is a smaller value; threshold > val means marked.
                        // Also require a local contrast drop vs this row's blank
                        // bubbles, so a flat noise row under the threshold never
                        // registers as marked.
                        const isDark = perQStripThreshold > val;
                        const isMarked = isDark && (!applyContrast || (vBg - val) >= MIN_LOCAL_CONTRAST);

                        const offset = rowStart + bIdx * 2;
                        const x = coords[offset] + block.shift;
                        const y = coords[offset + 1];
                        const fieldValue = block.bubbleValues[bIdx];

                        if (isMarked) {
                            detectedBubbles.push({ field_label: rowLabel, field_value: fieldValue });
                        }

                        if (needMarkedImage) {
                            if (isMarked) {
                                pt1.x = x + boxW/12; pt1.y = y + boxH/12;
                                pt2.x = x + boxW - boxW/12; pt2.y = y + boxH - boxH/12;
                                cv.rectangle(finalMarked, pt1, pt2, clrDarkGray, 3);

                                textPt.x = x; textPt.y = y;
                                cv.putText(finalMarked, String(fieldValue), textPt,
                                           cv.FONT_HERSHEY_SIMPLEX, TEXT_SIZE, clrText, 2);
                            } else {
                                pt1.x = x + boxW/10; pt1.y = y + boxH/10;
                                pt2.x = x + boxW - boxW/10; pt2.y = y + boxH - boxH/10;
                                cv.rectangle(finalMarked, pt1, pt2, clrGray, -1);
                            }
                        }

                        totalQBoxNo++;
                    }

                    // P3.2: calibrated per-question confidence
                    const rowConf = this.get_row_confidence(sortedRow, detectedBubbles.length, perQStripThreshold);
                    rowConfidences.push(rowConf.confidence);
                    const priorConf = fieldConfidenceMap[rowLabel];
                    fieldConfidenceMap[rowLabel] = priorConf === undefined
                        ? rowConf.confidence
                        : Math.min(priorConf, rowConf.confidence);
                    if (rowConf.reason) {
                        lowConfidenceFields.push({
                            field: rowLabel,
                            reason: rowConf.reason,
                            margin: Number(rowConf.margin.toFixed(2)),
                            confidence: Number(rowConf.confidence.toFixed(3))
                        });
                    }

                    // Response Logic
                    for (const bub of detectedBubbles) {
                        const label = bub.field_label;
                        const val = bub.field_value;
                        const multiMarkedLocal = (label in omrResponse);

                        if (multiMarkedLocal) {
                            omrResponse[label] = omrResponse[label] + val;
                            multiMarked = 1;
                        } else {
                            omrResponse[label] = val;
                        }
                    }

                    if (detectedBubbles.length === 0) {
                        omrResponse[rowLabel] = block.empty_val;
                    }

                    totalQStripNo++;
                }
            }

            // 7. Finalize
            if (needMarkedImage) {
                const alpha = 0.65;
                cv.addWeighted(finalMarked, alpha, transpLayer, 1-alpha, 0, finalMarked);
            }

            const sheetMean = rowConfidences.length
                ? rowConfidences.reduce((a, b) => a + b, 0) / rowConfidences.length
                : 0;
            const sheetMin = rowConfidences.length
                ? rowConfidences.reduce((a, b) => Math.min(a, b), 1)
                : 0;

            return {
                response_dict: omrResponse,
                final_marked: needMarkedImage ? scope.keep(finalMarked) : null,
                multi_marked: multiMarked,
                multi_roll: multiRoll,
                confidence: {
                    sheetMean: Number(sheetMean.toFixed(3)),
                    sheetMin: Number(sheetMin.toFixed(3)),
                    lowConfidenceFields,
                    perField: fieldConfidenceMap
                }
            };
        });
    }

    // --- Helper Methods ---

    draw_template_layout(img, template, shifted = true, drawQVals = false, border = -1) {
        return MatScope.run((scope) => {
            let finalAlign = scope.track(ImageUtils.resize_util(
                img,
                template.page_dimensions[0],
                template.page_dimensions[1]
            ));

            // Drawing colors assume 3-channel BGR. Convert into a new Mat:
            // an in-place channel change reallocates and would read freed data.
            if (finalAlign.channels() === 1) {
                const bgr = scope.track(new cv.Mat());
                cv.cvtColor(finalAlign, bgr, cv.COLOR_GRAY2BGR);
                scope.release(finalAlign);
                finalAlign = bgr;
            }

            for (const block of template.field_blocks) {
                const [sX, sY] = block.origin;
                const [dX, dY] = block.dimensions;
                const [boxW, boxH] = block.bubbleDimensions;
                const shift = block.shift;

                if (shifted) {
                    cv.rectangle(finalAlign, new cv.Point(sX + shift, sY), new cv.Point(sX + shift + dX, sY + dY), get_CLR_BLACK(), 3);
                } else {
                    cv.rectangle(finalAlign, new cv.Point(sX, sY), new cv.Point(sX + dX, sY + dY), get_CLR_BLACK(), 3);
                }

                // P6.5: packed coordinates, no per-bubble objects.
                const coords = block.coords;
                for (let i = 0; i < coords.length; i += 2) {
                    const x = shifted ? (coords[i] + block.shift) : coords[i];
                    const y = coords[i + 1];

                    const pt1 = new cv.Point(Math.floor(x + boxW / 10), Math.floor(y + boxH / 10));
                    const pt2 = new cv.Point(Math.floor(x + boxW - boxW / 10), Math.floor(y + boxH - boxH / 10));

                    cv.rectangle(finalAlign, pt1, pt2, get_CLR_GRAY(), border);
                }

                if (shifted) {
                    const textPt = new cv.Point(Math.floor(sX + dX - 50), Math.floor(sY - 10));
                    cv.putText(finalAlign, block.name, textPt, cv.FONT_HERSHEY_SIMPLEX, TEXT_SIZE, get_CLR_BLACK(), 4);
                }
            }
            return scope.keep(finalAlign);
        });
    }

    get_global_threshold(
        q_vals_orig,
        plot_title=null,
        plot_show=true,
        sort_in_plot=true,
        looseness=1,
        default_thr=null,
        min_jump_override=null
    ) {
        const config = this.tuning_config;
        const MIN_JUMP = min_jump_override ?? config.threshold_params.MIN_JUMP ?? 20;
        const JUMP_DELTA = config.threshold_params.JUMP_DELTA ?? 30;
        const PAGE_TYPE = config.threshold_params.PAGE_TYPE_FOR_THRESHOLD;

        const globalDefault = default_thr ?? (
            PAGE_TYPE === "white" ? GLOBAL_PAGE_THRESHOLD_WHITE : GLOBAL_PAGE_THRESHOLD_BLACK
        );

        if (!q_vals_orig || q_vals_orig.length === 0) return [globalDefault, 0, 0, globalDefault];

        // TypedArray.sort() is numeric (no comparator closures on mobile).
        const qVals = Float64Array.from(q_vals_orig).sort();
        const n = qVals.length;

        // Sparse sheets (1-3 answered questions): a looseness of 4 would step
        // over the only dark bubbles and lock onto paper noise instead.
        let darkCount = 0;
        for (let i = 0; i < n; i++) {
            if (qVals[i] < globalDefault - MIN_JUMP) darkCount++;
            else break;
        }
        let loosenessEff = looseness;
        if (looseness > 1 && darkCount < Math.floor((looseness + 1) / 2) + 1) {
            loosenessEff = 1;
        }

        const ls = Math.floor((loosenessEff + 1) / 2);
        const l = n - ls;

        // Track the two best well-separated jumps. A third intensity cluster
        // (erased pencil smudges) produces a second jump; the darker split
        // then separates truly filled marks from smudges.
        let max1 = 0, thr1 = null;
        let max2 = 0, thr2 = null;

        for (let i = ls; i < l; i++) {
            const jump = qVals[i + ls] - qVals[i - ls];
            if (jump <= MIN_JUMP) continue;
            const thr = qVals[i - ls] + (jump / 2);

            if (jump > max1) {
                if (thr1 !== null && Math.abs(thr - thr1) > JUMP_DELTA) {
                    max2 = max1;
                    thr2 = thr1;
                }
                max1 = jump;
                thr1 = thr;
            } else if (jump > max2 && (thr1 === null || Math.abs(thr - thr1) > JUMP_DELTA)) {
                max2 = jump;
                thr2 = thr;
            }
        }

        if (thr1 !== null) {
            let thr = thr1;
            if (thr2 !== null && max2 > MIN_JUMP && Math.abs(thr1 - thr2) > JUMP_DELTA) {
                thr = Math.min(thr1, thr2);
            }
            return [thr, max1, thr, globalDefault];
        }

        // No usable jump: hybrid Otsu fallback for flat, low-contrast scans.
        if (min_jump_override === null) {
            const otsu = ImageInstanceOps.otsu_threshold(qVals);
            if (otsu && otsu.separability >= 0.3 && otsu.threshold > 0 && otsu.threshold < 255) {
                return [otsu.threshold, 0, otsu.threshold, globalDefault];
            }
        }

        return [globalDefault, MIN_JUMP, globalDefault, globalDefault];
    }

    get_local_threshold(q_vals, global_thr, no_outliers) {
        const config = this.tuning_config;
        const MIN_JUMP = config.threshold_params.MIN_JUMP ?? 20;
        const MIN_GAP = config.threshold_params.MIN_GAP ?? 30;
        const CONFIDENT_SURPLUS = config.threshold_params.CONFIDENT_SURPLUS ?? 5;

        const sortedQ = Float64Array.from(q_vals).sort();

        if (sortedQ.length === 0) return global_thr;
        if (sortedQ.length < 3) {
            const range = sortedQ[sortedQ.length - 1] - sortedQ[0];
            return range < MIN_GAP
                ? global_thr
                : (sortedQ[0] + sortedQ[sortedQ.length - 1]) / 2;
        }

        const l = sortedQ.length - 1;
        let max1 = MIN_JUMP;
        let thr1 = global_thr; // SAFE FALLBACK: never 255!

        for (let i = 1; i < l; i++) {
            const jump = sortedQ[i + 1] - sortedQ[i - 1];
            if (jump > max1) {
                max1 = jump;
                thr1 = sortedQ[i - 1] + (jump / 2);
            }
        }

        // Compare against MIN_JUMP + CONFIDENT_SURPLUS (the old code compared
        // max1 against max1 + surplus, which was always true).
        const confidentJump = MIN_JUMP + CONFIDENT_SURPLUS;
        if (max1 < confidentJump && no_outliers) {
            return global_thr;
        }
        return thr1;
    }

    // --- P3.2 helpers ---

    static clamp01(v) {
        return Math.max(0, Math.min(1, v));
    }

    static median_of_sorted(arr) {
        const n = arr.length;
        if (n === 0) return 0;
        const mid = n >> 1;
        return (n % 2) ? arr[mid] : (arr[mid - 1] + arr[mid]) / 2;
    }

    /**
     * 1D Otsu over the actual (sorted) intensity samples.
     * Splits only between distinct values and returns the midpoint of the best
     * gap, so a 40-level gap yields 124.5 rather than hugging one cluster.
     * Separability eta = sigmaB^2 / sigmaT^2, in [0, 1].
     */
    static otsu_threshold(values) {
        const n = values ? values.length : 0;
        if (n < 2) return null;

        let sorted = Float64Array.from(values);
        sorted.sort();

        let sumAll = 0;
        for (let i = 0; i < n; i++) sumAll += sorted[i];
        const mean = sumAll / n;

        let varT = 0;
        for (let i = 0; i < n; i++) {
            const d = sorted[i] - mean;
            varT += d * d;
        }
        varT /= n;

        let bestVar = -1;
        let bestThr = mean;
        let sumB = 0;

        for (let i = 1; i < n; i++) {
            sumB += sorted[i - 1];
            if (sorted[i] === sorted[i - 1]) continue; // split only between distinct values

            const wB = i / n;
            const wF = (n - i) / n;
            const mB = sumB / i;
            const mF = (sumAll - sumB) / (n - i);
            const between = wB * wF * (mB - mF) * (mB - mF);

            if (between > bestVar) {
                bestVar = between;
                bestThr = (sorted[i - 1] + sorted[i]) / 2;
            }
        }

        const separability = varT > 0 && bestVar > 0 ? Math.min(1, bestVar / varT) : 0;
        return { threshold: Math.round(bestThr), separability };
    }

    /**
     * Calibrated per-question confidence in [0, 1] (P3.2).
     * Marked rows are confident when the threshold bisects a wide gap between
     * the darkest mark and the next bubble; unmarked rows when the darkest
     * bubble is clearly brighter than the threshold.
     */
    get_row_confidence(sortedVals, markedCount, threshold) {
        const config = this.tuning_config;
        const scale = config.threshold_params.CONFIDENCE_SCALE ?? 45.0;
        const low = config.threshold_params.CONFIDENCE_LOW ?? 0.35;
        const n = sortedVals.length;

        if (n === 0) return { confidence: 0, reason: 'empty_row', margin: 0 };

        if (markedCount === 0) {
            const margin = sortedVals[0] - threshold;
            const confidence = ImageInstanceOps.clamp01(margin / 25.0);
            return {
                confidence,
                reason: confidence < low ? 'faint_unmarked' : null,
                margin
            };
        }

        const vMarked = sortedVals[Math.min(markedCount, n) - 1];
        const vNext = markedCount < n ? sortedVals[markedCount] : vMarked + scale;
        const lower = threshold - vMarked;
        const upper = vNext - threshold;
        const confidence = ImageInstanceOps.clamp01((Math.min(lower, upper) + 0.5 * (vNext - vMarked)) / scale);

        return {
            confidence,
            reason: confidence < low ? 'faint_mark' : null,
            margin: Math.min(lower, upper)
        };
    }

    append_save_img(key, img) {
        if (this.save_image_level >= key) {
            this.save_img_list[key].push(img.clone());
        }
    }

    reset_all_save_img() {
        for(const k in this.save_img_list) {
            for (const m of this.save_img_list[k]) {
                if (m && !m.isDeleted()) m.delete();
            }
            this.save_img_list[k] = [];
        }
    }
}
