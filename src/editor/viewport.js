/**
 * src/editor/viewport.js
 * Pan/zoom transform, HiDPI coordinate conversion, magnetic snap guides,
 * and handle/block hit-testing in logical pageDimensions space.
 */
import { computeBlockGeometry } from './model.js';

export const RULER_SIZE = 24;
export const MIN_ZOOM = 0.08;
export const MAX_ZOOM = 12;

export class EditorViewport {
    constructor() {
        this.zoom = 0.4;
        this.panX = RULER_SIZE + 24;
        this.panY = RULER_SIZE + 24;
        this.width = 800;
        this.height = 600;
    }

    setSize(width, height) {
        this.width = Math.max(100, width);
        this.height = Math.max(100, height);
    }

    pageToScreen(px, py) {
        return {
            x: this.panX + px * this.zoom,
            y: this.panY + py * this.zoom,
        };
    }

    screenToPage(sx, sy) {
        return {
            x: (sx - this.panX) / this.zoom,
            y: (sy - this.panY) / this.zoom,
        };
    }

    fitPage(pageW, pageH, padding = 32) {
        const availW = Math.max(60, this.width - RULER_SIZE - padding * 2);
        const availH = Math.max(60, this.height - RULER_SIZE - padding * 2);
        const scale = Math.min(availW / pageW, availH / pageH);
        this.zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, scale));
        this.panX = RULER_SIZE + (this.width - RULER_SIZE - pageW * this.zoom) / 2;
        this.panY = RULER_SIZE + (this.height - RULER_SIZE - pageH * this.zoom) / 2;
    }

    fitWidth(pageW, padding = 32) {
        const availW = Math.max(60, this.width - RULER_SIZE - padding * 2);
        this.zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, availW / pageW));
        this.panX = RULER_SIZE + padding;
        this.panY = RULER_SIZE + padding;
    }

    zoomAt(sx, sy, targetZoom) {
        const clamped = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, targetZoom));
        const before = this.screenToPage(sx, sy);
        this.zoom = clamped;
        this.panX = sx - before.x * clamped;
        this.panY = sy - before.y * clamped;
    }

    centerOnPagePoint(px, py, targetZoom = null) {
        if (targetZoom !== null) {
            this.zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, targetZoom));
        }
        this.panX = RULER_SIZE + (this.width - RULER_SIZE) / 2 - px * this.zoom;
        this.panY = RULER_SIZE + (this.height - RULER_SIZE) / 2 - py * this.zoom;
    }
}

/**
 * Compute handle positions in page coordinates for a selected block.
 */
export function getBlockHandles(block, state) {
    const geom = computeBlockGeometry(block, state);
    const { x, y, width, height, boxW, boxH, isVert, rowCount, bubbleCount } = geom;

    const handles = [
        { id: 'origin', x, y, cursor: 'move', label: 'Origin [X, Y]' },
        { id: 'bubble-size', x: x + boxW, y: y + boxH, cursor: 'nwse-resize', label: 'Bubble size [W, H]' },
    ];

    const canStretchX = isVert ? rowCount > 1 : bubbleCount > 1;
    const canStretchY = isVert ? bubbleCount > 1 : rowCount > 1;

    if (canStretchX) {
        handles.push({
            id: 'stretch-x',
            x: x + width,
            y: y + height / 2,
            cursor: 'ew-resize',
            label: isVert ? 'Stretch labelsGap (X)' : 'Stretch bubblesGap (X)',
        });
    }
    if (canStretchY) {
        handles.push({
            id: 'stretch-y',
            x: x + width / 2,
            y: y + height,
            cursor: 'ns-resize',
            label: isVert ? 'Stretch bubblesGap (Y)' : 'Stretch labelsGap (Y)',
        });
    }
    if (canStretchX || canStretchY) {
        handles.push({
            id: 'stretch-xy',
            x: x + width,
            y: y + height,
            cursor: 'nwse-resize',
            label: 'Stretch grid gaps (X & Y)',
        });
    }

    return { geom, handles };
}

/**
 * Hit-test handles of the primary selected block in screen pixel tolerance.
 */
export function hitTestHandle(viewport, sx, sy, block, state, hitRadiusPx = 10) {
    if (!block || block.hidden || block.locked) return null;
    const { handles } = getBlockHandles(block, state);
    // Prioritize stretch handles over bubble-size if small block
    const order = ['stretch-xy', 'stretch-x', 'stretch-y', 'bubble-size', 'origin'];
    for (const id of order) {
        const h = handles.find((item) => item.id === id);
        if (!h) continue;
        const p = viewport.pageToScreen(h.x, h.y);
        if (Math.hypot(sx - p.x, sy - p.y) <= hitRadiusPx) {
            return h;
        }
    }
    return null;
}

/**
 * Hit-test visible blocks from top-most (last) to bottom-most (first).
 */
export function hitTestBlock(pageX, pageY, state, paddingPagePx = 4) {
    const blocks = state.blocks || [];
    for (let i = blocks.length - 1; i >= 0; i--) {
        const block = blocks[i];
        if (block.hidden) continue;
        const g = computeBlockGeometry(block, state);
        if (
            pageX >= g.x - paddingPagePx
            && pageX <= g.x + g.width + paddingPagePx
            && pageY >= g.y - paddingPagePx
            && pageY <= g.y + g.height + paddingPagePx
        ) {
            return block;
        }
    }
    return null;
}

/**
 * Find magnetic alignment snap offsets against sibling blocks.
 */
export function findSnapGuides(movingRect, siblingRects, zoom, { enabled = true, gridStep = 0 } = {}) {
    let dx = 0;
    let dy = 0;
    const guides = [];

    if (!enabled) return { dx, dy, guides };

    const tol = Math.max(2, 6 / Math.max(0.1, zoom));
    let bestDx = tol + 1;
    let bestDy = tol + 1;
    let snapGuideX = null;
    let snapGuideY = null;

    const mLeft = movingRect.x;
    const mRight = movingRect.x + movingRect.width;
    const mTop = movingRect.y;
    const mBottom = movingRect.y + movingRect.height;

    for (const s of siblingRects) {
        const sLeft = s.x;
        const sRight = s.x + s.width;
        const sTop = s.y;
        const sBottom = s.y + s.height;

        const xPairs = [
            [sLeft - mLeft, sLeft],
            [sRight - mRight, sRight],
            [sLeft - mRight, sLeft],
            [sRight - mLeft, sRight],
        ];
        for (const [delta, lineX] of xPairs) {
            if (Math.abs(delta) < Math.abs(bestDx) && Math.abs(delta) <= tol) {
                bestDx = delta;
                snapGuideX = {
                    axis: 'x',
                    value: lineX,
                    from: Math.min(mTop, sTop) - 20,
                    to: Math.max(mBottom, sBottom) + 20,
                };
            }
        }

        const yPairs = [
            [sTop - mTop, sTop],
            [sBottom - mBottom, sBottom],
            [sTop - mBottom, sTop],
            [sBottom - mTop, sBottom],
        ];
        for (const [delta, lineY] of yPairs) {
            if (Math.abs(delta) < Math.abs(bestDy) && Math.abs(delta) <= tol) {
                bestDy = delta;
                snapGuideY = {
                    axis: 'y',
                    value: lineY,
                    from: Math.min(mLeft, sLeft) - 20,
                    to: Math.max(mRight, sRight) + 20,
                };
            }
        }
    }

    if (snapGuideX) {
        dx = bestDx;
        guides.push(snapGuideX);
    } else if (gridStep > 0) {
        dx = Math.round(mLeft / gridStep) * gridStep - mLeft;
    }

    if (snapGuideY) {
        dy = bestDy;
        guides.push(snapGuideY);
    } else if (gridStep > 0) {
        dy = Math.round(mTop / gridStep) * gridStep - mTop;
    }

    return { dx, dy, guides };
}

function pointToSegmentDist(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const lenSq = dx * dx + dy * dy;
    if (lenSq < 1e-6) return Math.hypot(px - x1, py - y1);
    const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
    return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

/**
 * Hit-test the 4 draggable OMR marker corner handles [TL, TR, BL, BR]
 * and the 4 boundary quad edges in screen pixel tolerance.
 */
export function hitTestMarkerBoundary(viewport, sx, sy, detectedMarkers, pageW, pageH, hitRadiusPx = 13) {
    const corners = detectedMarkers?.corners;
    if (!Array.isArray(corners) || corners.length !== 4) return null;

    const screenPts = corners.map((c) => viewport.pageToScreen(c.normCx * pageW, c.normCy * pageH));

    // 1. Check 4 corner handles first
    for (let i = 0; i < 4; i++) {
        if (Math.hypot(sx - screenPts[i].x, sy - screenPts[i].y) <= hitRadiusPx) {
            return { kind: 'marker-corner', cornerIndex: i, cursor: 'grab' };
        }
    }

    // 2. Check 4 boundary edges [TL->TR, TR->BR, BR->BL, BL->TL]
    const order = [0, 1, 3, 2];
    const edgeTol = Math.max(8, hitRadiusPx - 3);
    for (let i = 0; i < 4; i++) {
        const a = screenPts[order[i]];
        const b = screenPts[order[(i + 1) % 4]];
        if (pointToSegmentDist(sx, sy, a.x, a.y, b.x, b.y) <= edgeTol) {
            return { kind: 'marker-edge', cursor: 'move' };
        }
    }

    return null;
}
