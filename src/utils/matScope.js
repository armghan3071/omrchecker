/**
 * src/utils/matScope.js
 * Deterministic RAII arena for Emscripten OpenCV objects
 * (Mat, MatVector, KeyPointVector, DMatchVector, CLAHE, ORB, BFMatcher, ...).
 *
 * OpenCV.js objects live on the C++ heap and are NOT reclaimed by the JS
 * garbage collector. Every object that is created inside a scope must be
 * tracked so it is released even when a malformed photo makes OpenCV throw.
 */
export class MatScope {
    constructor() {
        this._tracked = new Set();
    }

    /** Register an object for automatic disposal. Returns the object. */
    track(obj) {
        if (obj) this._tracked.add(obj);
        return obj;
    }

    /** Transfer ownership to the caller: the object will NOT be disposed. */
    keep(obj) {
        if (obj) this._tracked.delete(obj);
        return obj;
    }

    /** Dispose a tracked object right now (safe for untracked/already-freed). */
    release(obj) {
        if (!obj) return;
        this._tracked.delete(obj);
        this._disposeOne(obj);
    }

    dispose() {
        for (const obj of this._tracked) {
            this._disposeOne(obj);
        }
        this._tracked.clear();
    }

    _disposeOne(obj) {
        try {
            if (typeof obj.isDeleted === 'function') {
                if (!obj.isDeleted()) obj.delete();
            } else if (typeof obj.delete === 'function') {
                obj.delete();
            }
        } catch (_) {
            /* ignore already-freed handles */
        }
    }

    /** Run a synchronous function inside a scope and always dispose. */
    static run(fn) {
        const scope = new MatScope();
        try {
            return fn(scope);
        } finally {
            scope.dispose();
        }
    }

    /** Run an async function inside a scope and always dispose. */
    static async runAsync(fn) {
        const scope = new MatScope();
        try {
            return await fn(scope);
        } finally {
            scope.dispose();
        }
    }
}
