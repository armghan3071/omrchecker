/**
 * src/capture/cameraController.js
 * P5.2: rear-camera viewfinder controller.
 *
 * Handheld OMR accuracy is decided before OpenCV runs: the wrong lens, a
 * tilted focal plane or a missing torch all degrade every downstream step.
 * This module owns the MediaStream constraints, hardware features and frame
 * grabbing so `app.mjs` and the demo stay free of getUserMedia quirks.
 *
 * Every geometric helper here is pure, so it can be tested without a camera.
 */

/** `ideal: 1920x1440` selects the primary 1x lens, not the 0.5x ultra-wide. */
export const DEFAULT_MEDIA_CONSTRAINTS = Object.freeze({
    facingMode: { ideal: 'environment' },
    width: { ideal: 1920, max: 2560 },
    height: { ideal: 1440, max: 2560 }
});

/** Continuous autofocus / exposure / white balance are what keep a page sharp. */
const CONTINUOUS_MODES = ['focusMode', 'exposureMode', 'whiteBalanceMode'];

export function isCameraSupported(mediaDevices = null) {
    const devices = mediaDevices || globalThis.navigator?.mediaDevices;
    return typeof devices?.getUserMedia === 'function';
}

/**
 * `audio:false` and a fixed rear-camera preference. A `deviceId` (the user
 * picked a lens) wins over facingMode.
 */
export function buildVideoConstraints({ facingMode = null, width = 1920, height = 1440, deviceId = null } = {}) {
    const video = {
        width: { ideal: width, max: Math.max(2560, width) },
        height: { ideal: height, max: Math.max(2560, height) }
    };

    if (deviceId) {
        video.deviceId = { exact: deviceId };
    } else {
        video.facingMode = { ideal: facingMode || 'environment' };
    }

    return { audio: false, video };
}

/**
 * Only request a mode the track actually lists; some Android cameras report
 * `focusMode: []` and reject any advanced constraint.
 */
export function buildAdvancedConstraints(capabilities = {}) {
    const advanced = {};
    for (const key of CONTINUOUS_MODES) {
        const values = capabilities?.[key];
        if (Array.isArray(values) && values.includes('continuous')) {
            advanced[key] = 'continuous';
        }
    }
    return advanced;
}

/** Older browsers expose `torch` as a boolean, newer ones as `["torch"]`. */
export function isTorchSupported(capabilities = {}) {
    const torch = capabilities?.torch;
    if (Array.isArray(torch)) return torch.length > 0;
    return torch === true;
}

/** Template page aspect (w / h); `null` when the template is unusable. */
export function computePageAspect(template) {
    const dims = template?.pageDimensions || template?.page_dimensions;
    if (!Array.isArray(dims) || dims.length < 2) return null;
    const width = Number(dims[0]);
    const height = Number(dims[1]);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
    return width / height;
}

/**
 * Largest rect with the page aspect that fits inside the video, centred, with
 * a margin so the sheet edges stay visible. Returned in video pixels; convert
 * to percentages for a CSS overlay.
 */
export function computeGuideRect(videoWidth, videoHeight, pageAspect, { margin = 0.06 } = {}) {
    const vw = Number(videoWidth);
    const vh = Number(videoHeight);
    if (!(vw > 0) || !(vh > 0)) return { x: 0, y: 0, width: 0, height: 0 };

    const aspect = Number(pageAspect) > 0 ? Number(pageAspect) : vw / vh;
    const m = Math.min(Math.max(Number(margin) || 0, 0), 0.4);
    const availW = vw * (1 - 2 * m);
    const availH = vh * (1 - 2 * m);

    let width = Math.min(availW, availH * aspect);
    let height = width / aspect;
    if (height > availH) {
        height = availH;
        width = height * aspect;
    }

    return {
        x: Math.round((vw - width) / 2),
        y: Math.round((vh - height) / 2),
        width: Math.round(width),
        height: Math.round(height)
    };
}

/** Promise wrapper around canvas.toBlob, with the OffscreenCanvas variant too. */
export function canvasToBlob(canvas, type = 'image/jpeg', quality = 0.9) {
    if (typeof canvas?.convertToBlob === 'function') {
        return canvas.convertToBlob({ type, quality });
    }
    return new Promise((resolve, reject) => {
        if (typeof canvas?.toBlob !== 'function') {
            reject(new Error('This canvas cannot encode an image'));
            return;
        }
        canvas.toBlob((blob) => {
            if (blob) resolve(blob);
            else reject(new Error('Canvas encoding failed'));
        }, type, quality);
    });
}

/**
 * Owns one `<video>` viewfinder + its MediaStream.
 *
 * ```js
 * const camera = new OMRCameraController({ video, template });
 * await camera.start();
 * const jpeg = await camera.captureFrame();   // full video resolution
 * camera.stop();
 * ```
 */
export class OMRCameraController {
    constructor({
        video = null,
        canvas = null,
        template = null,
        mediaDevices = null,
        visibilityTarget = null,
        margin = 0.06,
        type = 'image/jpeg',
        quality = 0.9
    } = {}) {
        this.video = video;
        this.canvas = canvas;
        this.template = template;
        this.mediaDevices = mediaDevices;
        this.visibilityTarget = visibilityTarget;
        this.margin = margin;
        this.type = type;
        this.quality = quality;

        this.stream = null;
        this._capabilities = {};
        this._torch = false;
        this._listeningDoc = null;

        // A teacher switching apps or locking the phone must not leave the LED on.
        this._onVisibilityChange = () => {
            if (this._document()?.visibilityState === 'hidden') this.stop();
        };
    }

    get active() {
        return Boolean(this.stream);
    }

    get track() {
        const stream = this.stream;
        if (!stream || typeof stream.getVideoTracks !== 'function') return null;
        return stream.getVideoTracks()[0] || null;
    }

    get capabilities() {
        return this._capabilities;
    }

    get torchOn() {
        return this._torch;
    }

    _document() {
        if (this.visibilityTarget) return this.visibilityTarget;
        return typeof document !== 'undefined' ? document : null;
    }

    async start(options = {}) {
        const devices = this.mediaDevices || globalThis.navigator?.mediaDevices;
        if (!isCameraSupported(devices)) {
            throw new Error('Camera is not available (getUserMedia is unsupported in this browser)');
        }
        if (this.stream) return this.stream;

        const stream = await devices.getUserMedia(buildVideoConstraints(options));
        this.stream = stream;
        this._capabilities = {};
        this._torch = false;

        const track = this.track;
        if (track && typeof track.getCapabilities === 'function') {
            try {
                this._capabilities = track.getCapabilities() || {};
            } catch (_) {
                this._capabilities = {};
            }
        }

        const advanced = buildAdvancedConstraints(this._capabilities);
        if (track && Object.keys(advanced).length > 0 && typeof track.applyConstraints === 'function') {
            try {
                await track.applyConstraints({ advanced: [advanced] });
            } catch (_) {
                /* the camera may reject one mode; keep the stream */
            }
        }

        if (this.video) {
            // playsinline + muted are mandatory on iOS Safari, otherwise the
            // video hijacks the screen into fullscreen playback.
            try {
                this.video.playsInline = true;
                this.video.muted = true;
                this.video.autoplay = true;
                this.video.setAttribute?.('playsinline', '');
                this.video.setAttribute?.('muted', '');
            } catch (_) {
                /* plain fake video elements in tests */
            }
            this.video.srcObject = stream;
            if (typeof this.video.play === 'function') {
                try {
                    await this.video.play();
                } catch (_) {
                    /* autoplay may need a gesture; the stream is still live */
                }
            }
        }

        const doc = this._document();
        if (doc && typeof doc.addEventListener === 'function') {
            this._listeningDoc = doc;
            doc.addEventListener('visibilitychange', this._onVisibilityChange);
        }

        return stream;
    }

    /** `caps.torch` is absent on older iOS/Android: return false, do not throw. */
    async setTorch(enabled) {
        const track = this.track;
        if (!track || !isTorchSupported(this._capabilities) || typeof track.applyConstraints !== 'function') {
            return false;
        }

        try {
            await track.applyConstraints({ advanced: [{ torch: Boolean(enabled) }] });
            this._torch = Boolean(enabled);
            return true;
        } catch (_) {
            return false;
        }
    }

    /**
     * Grab a full-resolution frame. ImageCapture is avoided on purpose: iOS
     * Safari does not expose it.
     */
    async captureFrame({ type = this.type, quality = this.quality } = {}) {
        const video = this.video;
        const width = video?.videoWidth || 0;
        const height = video?.videoHeight || 0;
        if (!width || !height) throw new Error('Camera frame is not ready yet');

        let canvas = this.canvas;
        if (!canvas) {
            const doc = this._document();
            if (!doc || typeof doc.createElement !== 'function') {
                throw new Error('No canvas is available to capture the frame');
            }
            canvas = doc.createElement('canvas');
        }

        canvas.width = width;
        canvas.height = height;
        try {
            const ctx = canvas.getContext('2d');
            if (!ctx) throw new Error('The capture canvas has no 2d context');
            ctx.drawImage(video, 0, 0, width, height);
            return await canvasToBlob(canvas, type, quality);
        } finally {
            // Release the (potentially 12 MP) backing store right away.
            canvas.width = 0;
            canvas.height = 0;
        }
    }

    /** Stops every track, detaches the video and removes the listener. */
    stop() {
        if (this._listeningDoc) {
            try {
                this._listeningDoc.removeEventListener('visibilitychange', this._onVisibilityChange);
            } catch (_) {
                /* ignore */
            }
            this._listeningDoc = null;
        }

        if (this.stream) {
            try {
                for (const track of this.stream.getTracks()) track.stop();
            } catch (_) {
                /* ignore */
            }
            this.stream = null;
        }

        if (this.video) {
            try {
                this.video.srcObject = null;
            } catch (_) {
                /* ignore */
            }
        }

        this._capabilities = {};
        this._torch = false;
    }

    dispose() {
        this.stop();
    }
}
