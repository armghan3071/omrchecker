/**
 * src/editor/history.js
 * Bounded Undo/Redo snapshot history with drag-transaction coalescing
 * and optional localStorage draft auto-save.
 */
import { cloneState } from './model.js';

const DEFAULT_STORAGE_KEY = 'omrchecker.templateEditor.draft.v1';

export class EditorHistory {
    constructor(initialState, { maxEntries = 100, storageKey = DEFAULT_STORAGE_KEY } = {}) {
        this.maxEntries = maxEntries;
        this.storageKey = storageKey;
        this.past = [];
        this.present = cloneState(initialState);
        this.future = [];
        this._transactionBase = null;
        this._saveTimer = null;
        this._listeners = new Set();
    }

    subscribe(fn) {
        this._listeners.add(fn);
        return () => this._listeners.delete(fn);
    }

    _emit() {
        for (const fn of this._listeners) fn(this.present, this);
    }

    get state() {
        return this.present;
    }

    get canUndo() {
        return this.past.length > 0;
    }

    get canRedo() {
        return this.future.length > 0;
    }

    /** Push a discrete state change onto the undo stack. */
    push(nextState, { persist = true } = {}) {
        this._transactionBase = null;
        this.past.push(this.present);
        if (this.past.length > this.maxEntries) {
            this.past.shift();
        }
        this.present = cloneState(nextState);
        this.future = [];
        if (persist) this.scheduleDraftSave();
        this._emit();
    }

    /** Replace state without adding an undo step (e.g., initial load). */
    reset(nextState, { persist = false } = {}) {
        this._transactionBase = null;
        this.past = [];
        this.present = cloneState(nextState);
        this.future = [];
        if (persist) this.scheduleDraftSave();
        this._emit();
    }

    /** Begin a continuous interaction (drag/scrub) coalesced into one undo step. */
    beginTransaction() {
        if (this._transactionBase === null) {
            this._transactionBase = this.present;
        }
    }

    /** Update live state during an active transaction without growing history. */
    updateTransaction(nextState) {
        if (this._transactionBase === null) {
            this._transactionBase = this.present;
        }
        this.present = cloneState(nextState);
        this._emit();
    }

    /** Commit an active transaction if the state actually changed. */
    commitTransaction({ persist = true } = {}) {
        if (this._transactionBase === null) return false;
        const base = this._transactionBase;
        this._transactionBase = null;

        if (JSON.stringify(base) === JSON.stringify(this.present)) {
            return false;
        }

        this.past.push(base);
        if (this.past.length > this.maxEntries) {
            this.past.shift();
        }
        this.future = [];
        if (persist) this.scheduleDraftSave();
        this._emit();
        return true;
    }

    /** Revert an active transaction. */
    cancelTransaction() {
        if (this._transactionBase === null) return;
        this.present = this._transactionBase;
        this._transactionBase = null;
        this._emit();
    }

    undo() {
        if (this._transactionBase !== null) this.cancelTransaction();
        if (!this.canUndo) return false;
        this.future.push(this.present);
        this.present = this.past.pop();
        this.scheduleDraftSave();
        this._emit();
        return true;
    }

    redo() {
        if (this._transactionBase !== null) this.cancelTransaction();
        if (!this.canRedo) return false;
        this.past.push(this.present);
        this.present = this.future.pop();
        this.scheduleDraftSave();
        this._emit();
        return true;
    }

    scheduleDraftSave(delayMs = 450) {
        if (!this.storageKey || typeof globalThis.localStorage === 'undefined') return;
        if (this._saveTimer) clearTimeout(this._saveTimer);
        this._saveTimer = setTimeout(() => {
            this._saveTimer = null;
            this.saveDraftNow();
        }, delayMs);
    }

    saveDraftNow() {
        if (!this.storageKey || typeof globalThis.localStorage === 'undefined') return;
        try {
            globalThis.localStorage.setItem(this.storageKey, JSON.stringify({
                savedAt: Date.now(),
                state: this.present,
            }));
        } catch (_) {
            /* quota exceeded or private browsing */
        }
    }

    loadDraft() {
        if (!this.storageKey || typeof globalThis.localStorage === 'undefined') return null;
        try {
            const raw = globalThis.localStorage.getItem(this.storageKey);
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            if (parsed && parsed.state && Array.isArray(parsed.state.pageDimensions)) {
                return parsed;
            }
        } catch (_) {
            /* ignore corrupted draft */
        }
        return null;
    }

    clearDraft() {
        if (!this.storageKey || typeof globalThis.localStorage === 'undefined') return;
        try {
            globalThis.localStorage.removeItem(this.storageKey);
        } catch (_) {
            /* ignore */
        }
    }
}
