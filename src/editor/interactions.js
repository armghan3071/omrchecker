/**
 * src/editor/interactions.js
 * Unified Pointer Events + Keyboard interaction controller for the visual canvas:
 * select/multi-select, drag move with snap guides, 8-handle gap/bubble stretching,
 * 2-point block drawing, bubble measuring, corner marker cropping, and pinch/wheel zoom.
 */
import {
    cloneState,
    computeBlockGeometry,
    roundGap,
    clampInt,
    addBlockFromPreset,
    duplicateBlocks,
    deleteBlocks,
} from './model.js';
import {
    hitTestHandle,
    hitTestBlock,
    findSnapGuides,
    hitTestMarkerBoundary,
} from './viewport.js';

function isTypingTarget(target) {
    if (!target) return false;
    const tag = target.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

export class EditorInteractions {
    constructor(canvas, ctx) {
        this.canvas = canvas;
        this.ctx = ctx; // { getState, history, viewport, getTool, setTool, getPreset, getSelectedIds, setSelectedIds, getViewOptions, onRender, onStatus, onMarkerCropped, onBubbleMeasured }
        this.activeDrag = null;
        this.spaceHeld = false;
        this.cursorPage = null;
        this.overlay = null;
        this.guides = [];
        this._activePointers = new Map();
        this._pinchStart = null;

        this._onPointerDown = this._onPointerDown.bind(this);
        this._onPointerMove = this._onPointerMove.bind(this);
        this._onPointerUp = this._onPointerUp.bind(this);
        this._onWheel = this._onWheel.bind(this);
        this._onKeyDown = this._onKeyDown.bind(this);
        this._onKeyUp = this._onKeyUp.bind(this);

        canvas.addEventListener('pointerdown', this._onPointerDown);
        canvas.addEventListener('pointermove', this._onPointerMove);
        canvas.addEventListener('pointerup', this._onPointerUp);
        canvas.addEventListener('pointercancel', this._onPointerUp);
        canvas.addEventListener('wheel', this._onWheel, { passive: false });
        window.addEventListener('keydown', this._onKeyDown);
        window.addEventListener('keyup', this._onKeyUp);
    }

    dispose() {
        this.canvas.removeEventListener('pointerdown', this._onPointerDown);
        this.canvas.removeEventListener('pointermove', this._onPointerMove);
        this.canvas.removeEventListener('pointerup', this._onPointerUp);
        this.canvas.removeEventListener('pointercancel', this._onPointerUp);
        this.canvas.removeEventListener('wheel', this._onWheel);
        window.removeEventListener('keydown', this._onKeyDown);
        window.removeEventListener('keyup', this._onKeyUp);
    }

    _localPoint(e) {
        const rect = this.canvas.getBoundingClientRect();
        return { sx: e.clientX - rect.left, sy: e.clientY - rect.top };
    }

    _onWheel(e) {
        e.preventDefault();
        const { sx, sy } = this._localPoint(e);
        const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
        this.ctx.viewport.zoomAt(sx, sy, this.ctx.viewport.zoom * factor);
        this.ctx.onRender();
    }

    _onPointerDown(e) {
        if (e.button === 2) return; // leave right-click untouched
        this.canvas.focus?.({ preventScroll: true });
        this.canvas.setPointerCapture?.(e.pointerId);

        const { sx, sy } = this._localPoint(e);
        this._activePointers.set(e.pointerId, { sx, sy });

        // Two-finger pinch-zoom & pan on touchscreens
        if (this._activePointers.size === 2) {
            const pts = Array.from(this._activePointers.values());
            this.activeDrag = null;
            this.overlay = null;
            this.ctx.history.cancelTransaction();
            this._pinchStart = {
                dist: Math.hypot(pts[1].sx - pts[0].sx, pts[1].sy - pts[0].sy) || 1,
                midX: (pts[0].sx + pts[1].sx) / 2,
                midY: (pts[0].sy + pts[1].sy) / 2,
                zoom: this.ctx.viewport.zoom,
                panX: this.ctx.viewport.panX,
                panY: this.ctx.viewport.panY,
            };
            return;
        }

        const pagePt = this.ctx.viewport.screenToPage(sx, sy);
        this.cursorPage = pagePt;
        const tool = this.ctx.getTool();
        const state = this.ctx.getState();

        // Pan mode (middle button, Space held, or Hand tool)
        if (e.button === 1 || this.spaceHeld || tool === 'pan') {
            this.activeDrag = {
                kind: 'pan',
                startSx: sx,
                startSy: sy,
                origPanX: this.ctx.viewport.panX,
                origPanY: this.ctx.viewport.panY,
            };
            this.canvas.style.cursor = 'grabbing';
            return;
        }

        // Draw new block (2-point drag)
        if (tool === 'draw') {
            this.activeDrag = {
                kind: 'draw-block',
                x1: pagePt.x,
                y1: pagePt.y,
                x2: pagePt.x,
                y2: pagePt.y,
                presetKey: this.ctx.getPreset(),
            };
            this.overlay = {
                type: 'draw-block',
                x1: pagePt.x,
                y1: pagePt.y,
                x2: pagePt.x,
                y2: pagePt.y,
                presetKey: this.ctx.getPreset(),
                forceLoupe: true,
            };
            this.ctx.onRender();
            return;
        }

        // Measure bubble dimensions
        if (tool === 'measure') {
            this.activeDrag = { kind: 'measure', x1: pagePt.x, y1: pagePt.y, x2: pagePt.x, y2: pagePt.y };
            this.overlay = { type: 'measure', x1: pagePt.x, y1: pagePt.y, x2: pagePt.x, y2: pagePt.y, forceLoupe: true };
            this.ctx.onRender();
            return;
        }

        // Crop corner fiducial marker
        if (tool === 'crop-marker') {
            this.activeDrag = { kind: 'crop-marker', x1: pagePt.x, y1: pagePt.y, x2: pagePt.x, y2: pagePt.y };
            this.overlay = { type: 'crop-marker', x1: pagePt.x, y1: pagePt.y, x2: pagePt.x, y2: pagePt.y, forceLoupe: true };
            this.ctx.onRender();
            return;
        }

        // Select / Move / Stretch tool
        const selectedIds = this.ctx.getSelectedIds();
        const hitRadius = e.pointerType === 'touch' ? 18 : 13;

        // 0. Check draggable OMR marker boundary corners/edges (when viewing raw sheet with boundary)
        const dm = this.ctx.getDetectedMarkers?.();
        const vo = this.ctx.getViewOptions();
        if (dm && vo.showMarkerBoundary !== false && !vo.usingWarpedPreview) {
            const [pageW, pageH] = state.pageDimensions;
            const mHit = hitTestMarkerBoundary(this.ctx.viewport, sx, sy, dm, pageW, pageH, hitRadius);
            if (mHit) {
                this.activeDrag = {
                    kind: mHit.kind,
                    cornerIndex: mHit.cornerIndex,
                    startPage: pagePt,
                    origCorners: structuredClone(dm.corners),
                };
                this.overlay = { type: 'none', forceLoupe: mHit.kind === 'marker-corner' };
                this.canvas.style.cursor = 'grabbing';
                this.ctx.onRender();
                return;
            }
        }

        // 1. Check handles on primary selected block
        if (selectedIds.size === 1) {
            const [onlyId] = selectedIds;
            const selBlock = state.blocks.find((b) => b.id === onlyId);
            const handle = hitTestHandle(this.ctx.viewport, sx, sy, selBlock, state, hitRadius);
            if (handle) {
                this.ctx.history.beginTransaction();
                this.activeDrag = {
                    kind: 'handle',
                    handleId: handle.id,
                    blockId: selBlock.id,
                    startPage: pagePt,
                    origBlock: cloneState(selBlock),
                    origGeom: computeBlockGeometry(selBlock, state),
                };
                this.overlay = { type: 'none', forceLoupe: true };
                this.ctx.onRender();
                return;
            }
        }

        // 2. Check hit on any block
        const hit = hitTestBlock(pagePt.x, pagePt.y, state);
        if (hit) {
            const nextSel = new Set(selectedIds);
            if (e.shiftKey) {
                if (nextSel.has(hit.id)) nextSel.delete(hit.id);
                else nextSel.add(hit.id);
                this.ctx.setSelectedIds(nextSel);
                this.ctx.onRender();
                return;
            }
            if (!nextSel.has(hit.id)) {
                nextSel.clear();
                nextSel.add(hit.id);
                this.ctx.setSelectedIds(nextSel);
            }
            // Start moving unlocked selected blocks
            const movable = state.blocks.filter((b) => nextSel.has(b.id) && !b.locked);
            if (movable.length > 0) {
                this.ctx.history.beginTransaction();
                this.activeDrag = {
                    kind: 'move',
                    startPage: pagePt,
                    origOrigins: new Map(movable.map((b) => [b.id, [...b.origin]])),
                    primaryId: hit.id,
                };
            }
            this.ctx.onRender();
            return;
        }

        // 3. Empty canvas click -> clear selection & begin marquee box
        if (!e.shiftKey) this.ctx.setSelectedIds(new Set());
        this.activeDrag = {
            kind: 'marquee',
            x1: pagePt.x,
            y1: pagePt.y,
            x2: pagePt.x,
            y2: pagePt.y,
            additive: e.shiftKey,
        };
        this.overlay = { type: 'marquee', x1: pagePt.x, y1: pagePt.y, x2: pagePt.x, y2: pagePt.y };
        this.ctx.onRender();
    }

    _onPointerMove(e) {
        const { sx, sy } = this._localPoint(e);
        if (this._activePointers.has(e.pointerId)) {
            this._activePointers.set(e.pointerId, { sx, sy });
        }

        // Two-finger pinch zoom & pan
        if (this._activePointers.size === 2 && this._pinchStart) {
            const pts = Array.from(this._activePointers.values());
            const dist = Math.hypot(pts[1].sx - pts[0].sx, pts[1].sy - pts[0].sy) || 1;
            const midX = (pts[0].sx + pts[1].sx) / 2;
            const midY = (pts[0].sy + pts[1].sy) / 2;
            const scale = dist / this._pinchStart.dist;
            this.ctx.viewport.zoom = Math.max(0.08, Math.min(12, this._pinchStart.zoom * scale));
            this.ctx.viewport.panX = midX - (this._pinchStart.midX - this._pinchStart.panX) * scale;
            this.ctx.viewport.panY = midY - (this._pinchStart.midY - this._pinchStart.panY) * scale;
            this.ctx.onRender();
            return;
        }

        const pagePt = this.ctx.viewport.screenToPage(sx, sy);
        this.cursorPage = pagePt;
        const state = this.ctx.getState();

        if (!this.activeDrag) {
            this._updateHoverCursor(sx, sy, pagePt, state);
            this.ctx.onRender();
            return;
        }

        const drag = this.activeDrag;

        if (drag.kind === 'pan') {
            this.ctx.viewport.panX = drag.origPanX + (sx - drag.startSx);
            this.ctx.viewport.panY = drag.origPanY + (sy - drag.startSy);
            this.ctx.onRender();
            return;
        }

        if (drag.kind === 'marker-corner') {
            const [pageW, pageH] = state.pageDimensions;
            const nextCorners = structuredClone(drag.origCorners);
            const c = nextCorners[drag.cornerIndex];
            const ncx = Math.max(0, Math.min(1, pagePt.x / pageW));
            const ncy = Math.max(0, Math.min(1, pagePt.y / pageH));
            c.normCx = ncx;
            c.normCy = ncy;
            c.normX = ncx - (c.normW || 0.04) / 2;
            c.normY = ncy - (c.normH || 0.04) / 2;
            c.matched = true;
            c.manual = true;
            this.ctx.onMarkersAdjusted?.(nextCorners);
            this.ctx.onRender();
            return;
        }

        if (drag.kind === 'marker-edge') {
            const [pageW, pageH] = state.pageDimensions;
            let dx = pagePt.x - drag.startPage.x;
            let dy = pagePt.y - drag.startPage.y;
            if (e.shiftKey) {
                if (Math.abs(dx) >= Math.abs(dy)) dy = 0;
                else dx = 0;
            }
            const ndx = dx / pageW;
            const ndy = dy / pageH;
            // Clamp shift so all 4 corners stay within [0, 1]
            let minNdx = -Infinity, maxNdx = Infinity;
            let minNdy = -Infinity, maxNdy = Infinity;
            for (const oc of drag.origCorners) {
                minNdx = Math.max(minNdx, -oc.normCx);
                maxNdx = Math.min(maxNdx, 1 - oc.normCx);
                minNdy = Math.max(minNdy, -oc.normCy);
                maxNdy = Math.min(maxNdy, 1 - oc.normCy);
            }
            const clampedDx = Math.max(minNdx, Math.min(maxNdx, ndx));
            const clampedDy = Math.max(minNdy, Math.min(maxNdy, ndy));

            const nextCorners = drag.origCorners.map((oc) => ({
                ...oc,
                normCx: oc.normCx + clampedDx,
                normCy: oc.normCy + clampedDy,
                normX: oc.normX + clampedDx,
                normY: oc.normY + clampedDy,
                matched: true,
                manual: true,
            }));
            this.ctx.onMarkersAdjusted?.(nextCorners);
            this.ctx.onRender();
            return;
        }

        if (drag.kind === 'marquee' || drag.kind === 'draw-block' || drag.kind === 'measure' || drag.kind === 'crop-marker') {
            drag.x2 = pagePt.x;
            drag.y2 = pagePt.y;
            this.overlay.x2 = pagePt.x;
            this.overlay.y2 = pagePt.y;
            this.ctx.onRender();
            return;
        }

        if (drag.kind === 'move') {
            let dx = pagePt.x - drag.startPage.x;
            let dy = pagePt.y - drag.startPage.y;
            if (e.shiftKey) {
                if (Math.abs(dx) >= Math.abs(dy)) dy = 0;
                else dx = 0;
            }

            const next = cloneState(state);
            const movingIds = new Set(drag.origOrigins.keys());
            const primaryOrig = drag.origOrigins.get(drag.primaryId);
            const primaryBlock = next.blocks.find((b) => b.id === drag.primaryId);

            this.guides = [];
            if (primaryBlock && primaryOrig && !e.altKey) {
                const pGeom = computeBlockGeometry(primaryBlock, next);
                const candidateRect = {
                    x: primaryOrig[0] + dx,
                    y: primaryOrig[1] + dy,
                    width: pGeom.width,
                    height: pGeom.height,
                };
                const siblingRects = next.blocks
                    .filter((b) => !movingIds.has(b.id) && !b.hidden)
                    .map((b) => computeBlockGeometry(b, next));
                const snap = findSnapGuides(candidateRect, siblingRects, this.ctx.viewport.zoom, {
                    enabled: this.ctx.getViewOptions().snapToBlocks !== false,
                });
                dx += snap.dx;
                dy += snap.dy;
                this.guides = snap.guides;
            }

            for (const block of next.blocks) {
                const orig = drag.origOrigins.get(block.id);
                if (!orig) continue;
                block.origin = [
                    Math.max(0, Math.round(orig[0] + dx)),
                    Math.max(0, Math.round(orig[1] + dy)),
                ];
            }
            this.ctx.history.updateTransaction(next);
            return;
        }

        if (drag.kind === 'handle') {
            const next = cloneState(state);
            const block = next.blocks.find((b) => b.id === drag.blockId);
            if (!block) return;

            const orig = drag.origBlock;
            const g = drag.origGeom;
            const dx = pagePt.x - drag.startPage.x;
            const dy = pagePt.y - drag.startPage.y;

            if (drag.handleId === 'origin') {
                block.origin = [
                    Math.max(0, Math.round(orig.origin[0] + dx)),
                    Math.max(0, Math.round(orig.origin[1] + dy)),
                ];
            } else if (drag.handleId === 'bubble-size') {
                const newW = clampInt(g.boxW + dx, 6, 400);
                const newH = e.shiftKey ? newW : clampInt(g.boxH + dy, 6, 400);
                block.bubbleDimensions = [newW, newH];
            } else if (drag.handleId === 'stretch-x' || drag.handleId === 'stretch-y' || drag.handleId === 'stretch-xy') {
                const doX = drag.handleId === 'stretch-x' || drag.handleId === 'stretch-xy';
                const doY = drag.handleId === 'stretch-y' || drag.handleId === 'stretch-xy';
                const horizCount = g.isVert ? g.rowCount : g.bubbleCount;
                const vertCount = g.isVert ? g.bubbleCount : g.rowCount;

                if (doX && horizCount > 1) {
                    const targetSpanW = Math.max(g.boxW + horizCount, g.width + dx);
                    const gapX = roundGap((targetSpanW - g.boxW) / (horizCount - 1));
                    if (g.isVert) block.labelsGap = gapX;
                    else block.bubblesGap = gapX;
                }
                if (doY && vertCount > 1) {
                    const targetSpanH = Math.max(g.boxH + vertCount, g.height + dy);
                    const gapY = roundGap((targetSpanH - g.boxH) / (vertCount - 1));
                    if (g.isVert) block.bubblesGap = gapY;
                    else block.labelsGap = gapY;
                }
            }

            this.ctx.history.updateTransaction(next);
        }
    }

    _onPointerUp(e) {
        this._activePointers.delete(e.pointerId);
        if (this._activePointers.size < 2) this._pinchStart = null;

        const drag = this.activeDrag;
        this.activeDrag = null;
        this.guides = [];

        if (!drag) return;

        const state = this.ctx.getState();

        if (drag.kind === 'pan') {
            this.canvas.style.cursor = this.ctx.getTool() === 'pan' ? 'grab' : 'default';
            this.ctx.onRender();
            return;
        }

        if (drag.kind === 'marker-corner' || drag.kind === 'marker-edge') {
            this.overlay = null;
            this.canvas.style.cursor = 'default';
            this.ctx.onStatus('Adjusted OMR marker boundary — click "Crop to Boundary" to apply.');
            this.ctx.onRender();
            return;
        }

        if (drag.kind === 'move' || drag.kind === 'handle') {
            this.overlay = null;
            this.ctx.history.commitTransaction();
            this.ctx.onRender();
            return;
        }

        if (drag.kind === 'marquee') {
            const minX = Math.min(drag.x1, drag.x2);
            const maxX = Math.max(drag.x1, drag.x2);
            const minY = Math.min(drag.y1, drag.y2);
            const maxY = Math.max(drag.y1, drag.y2);
            if (maxX - minX > 4 || maxY - minY > 4) {
                const nextSel = drag.additive ? new Set(this.ctx.getSelectedIds()) : new Set();
                for (const b of state.blocks) {
                    if (b.hidden) continue;
                    const g = computeBlockGeometry(b, state);
                    if (g.x < maxX && g.x + g.width > minX && g.y < maxY && g.y + g.height > minY) {
                        nextSel.add(b.id);
                    }
                }
                this.ctx.setSelectedIds(nextSel);
            }
            this.overlay = null;
            this.ctx.onRender();
            return;
        }

        if (drag.kind === 'draw-block') {
            this.overlay = null;
            const res = addBlockFromPreset(state, drag.presetKey, {
                x1: drag.x1,
                y1: drag.y1,
                x2: drag.x2,
                y2: drag.y2,
            }, { autoCombine: true });
            this.ctx.history.push(res.state);
            this.ctx.setSelectedIds(new Set([res.block.id]));
            this.ctx.setTool('select');
            this.ctx.onStatus(`Added ${res.block.name} (${res.block.fieldLabels.join(', ')})`);
            this.ctx.onRender();
            return;
        }

        if (drag.kind === 'measure') {
            this.overlay = null;
            const w = clampInt(Math.abs(drag.x2 - drag.x1), 6, 400);
            const h = clampInt(Math.abs(drag.y2 - drag.y1), 6, 400);
            if (w >= 6 && h >= 6) {
                this.ctx.onBubbleMeasured?.([w, h]);
            }
            this.ctx.setTool('select');
            this.ctx.onRender();
            return;
        }

        if (drag.kind === 'crop-marker') {
            this.overlay = null;
            const x = Math.min(drag.x1, drag.x2);
            const y = Math.min(drag.y1, drag.y2);
            const w = Math.abs(drag.x2 - drag.x1);
            const h = Math.abs(drag.y2 - drag.y1);
            if (w >= 10 && h >= 10) {
                this.ctx.onMarkerCropped?.({ x, y, w, h });
            }
            this.ctx.setTool('select');
            this.ctx.onRender();
        }
    }

    _updateHoverCursor(sx, sy, pagePt, state) {
        if (this.spaceHeld) {
            this.canvas.style.cursor = 'grab';
            return;
        }
        const tool = this.ctx.getTool();
        if (tool === 'pan') {
            this.canvas.style.cursor = 'grab';
            return;
        }
        if (tool === 'draw' || tool === 'measure' || tool === 'crop-marker') {
            this.canvas.style.cursor = 'crosshair';
            return;
        }
        const dm = this.ctx.getDetectedMarkers?.();
        const vo = this.ctx.getViewOptions();
        if (dm && vo.showMarkerBoundary !== false && !vo.usingWarpedPreview) {
            const [pageW, pageH] = state.pageDimensions;
            const mHit = hitTestMarkerBoundary(this.ctx.viewport, sx, sy, dm, pageW, pageH, 13);
            if (mHit) {
                this.canvas.style.cursor = mHit.cursor;
                return;
            }
        }
        const selectedIds = this.ctx.getSelectedIds();
        if (selectedIds.size === 1) {
            const [onlyId] = selectedIds;
            const selBlock = state.blocks.find((b) => b.id === onlyId);
            const h = hitTestHandle(this.ctx.viewport, sx, sy, selBlock, state, 11);
            if (h) {
                this.canvas.style.cursor = h.cursor;
                return;
            }
        }
        const hit = hitTestBlock(pagePt.x, pagePt.y, state);
        this.canvas.style.cursor = hit ? 'move' : 'default';
    }

    _onKeyDown(e) {
        if (!this.ctx.isVisible()) return;
        if (isTypingTarget(e.target)) return;

        const key = e.key;
        const mod = e.ctrlKey || e.metaKey;

        if (key === ' ') {
            e.preventDefault();
            this.spaceHeld = true;
            this.canvas.style.cursor = 'grab';
            return;
        }

        if (mod && key.toLowerCase() === 'z' && !e.shiftKey) {
            e.preventDefault();
            if (this.ctx.history.undo()) this.ctx.onStatus('Undid last change');
            return;
        }
        if ((mod && key.toLowerCase() === 'y') || (mod && e.shiftKey && key.toLowerCase() === 'z')) {
            e.preventDefault();
            if (this.ctx.history.redo()) this.ctx.onStatus('Redid change');
            return;
        }
        if (mod && key.toLowerCase() === 'd') {
            e.preventDefault();
            const sel = Array.from(this.ctx.getSelectedIds());
            if (sel.length > 0) {
                const res = duplicateBlocks(this.ctx.getState(), sel);
                this.ctx.history.push(res.state);
                this.ctx.setSelectedIds(new Set(res.blockIds));
                this.ctx.onStatus(`Duplicated ${res.blockIds.length} block(s)`);
            }
            return;
        }
        if (mod && key.toLowerCase() === 'a') {
            e.preventDefault();
            this.ctx.setSelectedIds(new Set(this.ctx.getState().blocks.map((b) => b.id)));
            this.ctx.onRender();
            return;
        }

        if (key === 'Delete' || key === 'Backspace') {
            const sel = Array.from(this.ctx.getSelectedIds());
            if (sel.length > 0) {
                e.preventDefault();
                const next = deleteBlocks(this.ctx.getState(), sel, { cleanReferences: true });
                this.ctx.history.push(next);
                this.ctx.setSelectedIds(new Set());
                this.ctx.onStatus(`Deleted ${sel.length} block(s)`);
            }
            return;
        }

        if (key === 'Escape') {
            if (this.activeDrag) {
                this.activeDrag = null;
                this.overlay = null;
                this.ctx.history.cancelTransaction();
            } else if (this.ctx.getTool() !== 'select') {
                this.ctx.setTool('select');
            } else {
                this.ctx.setSelectedIds(new Set());
            }
            this.ctx.onRender();
            return;
        }

        // Tool shortcuts
        const lower = key.toLowerCase();
        if (!mod && !e.altKey) {
            if (lower === 'v') { this.ctx.setTool('select'); return; }
            if (lower === 'b') { this.ctx.setTool('draw'); return; }
            if (lower === 'h') { this.ctx.setTool('pan'); return; }
            if (lower === 'm') { this.ctx.setTool('measure'); return; }
            if (lower === 'k') { this.ctx.setTool('crop-marker'); return; }
            if (key === '0') {
                const [pw, ph] = this.ctx.getState().pageDimensions;
                this.ctx.viewport.fitPage(pw, ph);
                this.ctx.onRender();
                return;
            }
            if (key === '=' || key === '+') {
                this.ctx.viewport.zoomAt(this.ctx.viewport.width / 2, this.ctx.viewport.height / 2, this.ctx.viewport.zoom * 1.2);
                this.ctx.onRender();
                return;
            }
            if (key === '-') {
                this.ctx.viewport.zoomAt(this.ctx.viewport.width / 2, this.ctx.viewport.height / 2, this.ctx.viewport.zoom / 1.2);
                this.ctx.onRender();
                return;
            }
        }

        // Arrow nudging (Origin or Alt+Arrow Gap tuning)
        if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(key)) {
            const sel = this.ctx.getSelectedIds();
            if (sel.size === 0) return;
            e.preventDefault();
            const next = cloneState(this.ctx.getState());
            const deltaX = key === 'ArrowLeft' ? -1 : key === 'ArrowRight' ? 1 : 0;
            const deltaY = key === 'ArrowUp' ? -1 : key === 'ArrowDown' ? 1 : 0;

            if (e.altKey) {
                const step = e.shiftKey ? 1 : 0.25;
                for (const block of next.blocks) {
                    if (!sel.has(block.id) || block.locked) continue;
                    const isVert = block.direction === 'vertical';
                    if (deltaX !== 0) {
                        if (isVert) block.labelsGap = roundGap(Math.max(1, block.labelsGap + deltaX * step));
                        else block.bubblesGap = roundGap(Math.max(1, block.bubblesGap + deltaX * step));
                    }
                    if (deltaY !== 0) {
                        if (isVert) block.bubblesGap = roundGap(Math.max(1, block.bubblesGap + deltaY * step));
                        else block.labelsGap = roundGap(Math.max(1, block.labelsGap + deltaY * step));
                    }
                }
            } else {
                const step = e.shiftKey ? 10 : 1;
                for (const block of next.blocks) {
                    if (!sel.has(block.id) || block.locked) continue;
                    block.origin = [
                        Math.max(0, block.origin[0] + deltaX * step),
                        Math.max(0, block.origin[1] + deltaY * step),
                    ];
                }
            }
            this.ctx.history.push(next);
        }
    }

    _onKeyUp(e) {
        if (e.key === ' ') {
            this.spaceHeld = false;
            this.canvas.style.cursor = this.ctx.getTool() === 'pan' ? 'grab' : 'default';
        }
    }
}
