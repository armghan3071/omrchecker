/**
 * src/capture/qualityGates.js
 * P5.3: pre-OMR quality gates in pure JS.
 *
 * Blurry, glared or underexposed frames used to enter the full CropPage ->
 * CropOnMarkers -> read_omr_response pipeline (~200 ms) only to fail there.
 * These checks run on a 320x240 preview in a couple of milliseconds and tell
 * the user *why* the frame is unusable.
 *
 * The Laplacian variance is resolution dependent, so always inspect a fixed
 * 320x240 thumbnail; that keeps `minLaplacianVar` invariant across cameras.
 */

export const QUALITY_DEFAULTS = Object.freeze({
    minLaplacianVar: 110,
    glareLuma: 250,
    glareTileRatio: 0.65,
    glareMedianMax: 235,
    darkP85: 85,
    centerRatio: 0.7,
    tileCols: 8,
    tileRows: 10
});

export const QUALITY_CODES = Object.freeze({
    BLURRY: 'BLURRY',
    GLARE: 'GLARE_DETECTED',
    TOO_DARK: 'TOO_DARK'
});

export const QUALITY_HINTS = Object.freeze({
    [QUALITY_CODES.BLURRY]: 'Hold steady - image looks blurry',
    [QUALITY_CODES.GLARE]: 'Tilt slightly - glare detected',
    [QUALITY_CODES.TOO_DARK]: 'Too dark - turn on the torch or move to light'
});

// One scratch buffer, reused across frames: no per-check allocation.
let lumaScratch = new Uint8Array(0);

function lumaBuffer(size) {
    if (lumaScratch.length < size) lumaScratch = new Uint8Array(size);
    return lumaScratch;
}

function percentileFromHistogram(hist, total, q) {
    if (!total) return 0;
    const target = total * q;
    let seen = 0;
    for (let i = 0; i < 256; i++) {
        seen += hist[i];
        if (seen >= target) return i;
    }
    return 255;
}

/**
 * RGBA (or already-gray) pixels -> BT.601 luma.
 * The returned view points at a shared scratch buffer, valid until the next
 * call. Copy it if you need to keep it (ShutterStabilityTrigger does).
 */
export function toLuma(imageData) {
    const { data, width, height } = imageData || {};
    if (!data || !width || !height) throw new Error('toLuma needs { data, width, height }');

    const count = width * height;
    const out = lumaBuffer(count);

    if (data.length === count) {
        out.set(data.subarray(0, count));
        return out.subarray(0, count);
    }

    for (let i = 0, s = 0; i < count; i++, s += 4) {
        out[i] = (77 * data[s] + 150 * data[s + 1] + 29 * data[s + 2] + 128) >> 8;
    }
    return out.subarray(0, count);
}

/**
 * P5.3 acceptance: < 3 ms at 320x240.
 *
 * `luma` is a private copy (not the shared scratch), so the caller can keep it
 * across frames and feed it to ShutterStabilityTrigger.
 *
 * @returns {{ok:boolean, reasons:string[], blurScore:number, glare:boolean,
 *            tooDark:boolean, p85:number, median:number, luma:Uint8Array}}
 */
export function assessFrameQuality(imageData, options = {}) {
    const opts = { ...QUALITY_DEFAULTS, ...(options || {}) };
    const { width, height } = imageData || {};
    if (!width || !height) throw new Error('assessFrameQuality needs { width, height, data }');

    const luma = toLuma(imageData);
    const total = luma.length;

    // 1. Global luma histogram -> median (glare context) and P85 (paper white).
    const hist = new Uint32Array(256);
    for (let i = 0; i < total; i++) hist[luma[i]]++;
    const median = percentileFromHistogram(hist, total, 0.5);
    const p85 = percentileFromHistogram(hist, total, 0.85);

    // The sheet is expected to fill the centre of the frame.
    const regionW = Math.max(3, Math.floor(width * opts.centerRatio));
    const regionH = Math.max(3, Math.floor(height * opts.centerRatio));
    const regionX = Math.floor((width - regionW) / 2);
    const regionY = Math.floor((height - regionH) / 2);

    // 2. Discrete 3x3 Laplacian variance inside the centre region.
    let sum = 0;
    let sumSquares = 0;
    let count = 0;
    for (let y = regionY + 1; y < regionY + regionH - 1; y++) {
        const row = y * width;
        for (let x = regionX + 1; x < regionX + regionW - 1; x++) {
            const i = row + x;
            const laplacian = 4 * luma[i] - luma[i - 1] - luma[i + 1] - luma[i - width] - luma[i + width];
            sum += laplacian;
            sumSquares += laplacian * laplacian;
            count++;
        }
    }
    const mean = count ? sum / count : 0;
    const blurScore = count ? Math.max(0, sumSquares / count - mean * mean) : 0;

    // 3. Local specular glare: an 8x10 tile grid over the sheet region.
    let glare = false;
    if (median < opts.glareMedianMax) {
        const tileW = regionW / opts.tileCols;
        const tileH = regionH / opts.tileRows;
        outer: for (let ty = 0; ty < opts.tileRows; ty++) {
            const y0 = regionY + Math.floor(ty * tileH);
            const y1 = regionY + Math.floor((ty + 1) * tileH);
            for (let tx = 0; tx < opts.tileCols; tx++) {
                const x0 = regionX + Math.floor(tx * tileW);
                const x1 = regionX + Math.floor((tx + 1) * tileW);
                let saturated = 0;
                let tilePixels = 0;
                for (let y = y0; y < y1; y++) {
                    const row = y * width;
                    for (let x = x0; x < x1; x++) {
                        tilePixels++;
                        if (luma[row + x] >= opts.glareLuma) saturated++;
                    }
                }
                if (tilePixels > 0 && saturated / tilePixels > opts.glareTileRatio) {
                    glare = true;
                    break outer;
                }
            }
        }
    }

    // 4. Underexposure: white paper should reach P85 >= 85.
    const tooDark = p85 < opts.darkP85;

    const reasons = [];
    if (blurScore < opts.minLaplacianVar) reasons.push(QUALITY_CODES.BLURRY);
    if (glare) reasons.push(QUALITY_CODES.GLARE);
    if (tooDark) reasons.push(QUALITY_CODES.TOO_DARK);

    return {
        ok: reasons.length === 0,
        reasons,
        blurScore: Math.round(blurScore * 100) / 100,
        glare,
        tooDark,
        p85,
        median,
        luma: new Uint8Array(luma)
    };
}

/** Human-readable hint for the first failed gate, or null when the frame is good. */
export function describeQuality(assessment) {
    const code = assessment?.reasons?.[0];
    return code ? QUALITY_HINTS[code] || code : null;
}

/** Mean absolute luma difference between two frames (sampled every 4 px). */
export function meanAbsFrameDiff(prev, next) {
    if (!prev || !next || prev.length !== next.length || prev.length === 0) return Infinity;
    let sum = 0;
    let samples = 0;
    for (let i = 0; i < prev.length; i += 4) {
        sum += Math.abs(prev[i] - next[i]);
        samples++;
    }
    return samples ? sum / samples : Infinity;
}

/**
 * Auto-shutter: three consecutive clean frames (~450 ms at 5-10 Hz) with low
 * inter-frame motion. Fires once, then needs another run of clean frames.
 */
export class ShutterStabilityTrigger {
    constructor({ consecutive = 3, maxFrameDiff = 6.0 } = {}) {
        this.consecutive = Math.max(1, consecutive);
        this.maxFrameDiff = maxFrameDiff;
        this.reset();
    }

    reset() {
        this.streak = 0;
        this.frameDiff = Infinity;
        this._prev = null;
    }

    update(assessment, luma = null) {
        const hasPrevious = Boolean(this._prev && luma && this._prev.length === luma.length);
        this.frameDiff = hasPrevious ? meanAbsFrameDiff(this._prev, luma) : Infinity;

        const clean = Boolean(assessment?.ok);
        const still = !hasPrevious || this.frameDiff < this.maxFrameDiff;
        this.streak = clean && still ? this.streak + 1 : 0;

        if (luma) {
            if (!this._prev || this._prev.length !== luma.length) {
                this._prev = new Uint8Array(luma.length);
            }
            this._prev.set(luma);
        }

        const ready = this.streak >= this.consecutive;
        if (ready) this.streak = 0;

        return { ready, streak: ready ? this.consecutive : this.streak, frameDiff: this.frameDiff };
    }
}
