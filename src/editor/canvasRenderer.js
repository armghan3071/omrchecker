/**
 * src/editor/canvasRenderer.js
 * HiDPI 2D canvas renderer: drafting rulers, sheet image, FieldBlock grids,
 * core.js 12%/25% sampling zones, stretch handles, snap guides, and 4x loupe.
 */
import {
    computeBlockGeometry,
    generateBlockBubbleCoords,
    getBlockColor,
    solveGridFromBounds,
    QUESTION_PRESETS,
} from './model.js';
import { RULER_SIZE, getBlockHandles } from './viewport.js';

function hexToRgba(hex, alpha) {
    const clean = hex.replace('#', '');
    const r = parseInt(clean.slice(0, 2), 16) || 11;
    const g = parseInt(clean.slice(2, 4), 16) || 94;
    const b = parseInt(clean.slice(4, 6), 16) || 215;
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function chooseRulerStep(zoom) {
    const minPxBetweenTicks = 64;
    const raw = minPxBetweenTicks / Math.max(0.05, zoom);
    const steps = [10, 20, 25, 50, 100, 200, 250, 500, 1000];
    for (const s of steps) {
        if (s >= raw) return s;
    }
    return 1000;
}

export class EditorCanvasRenderer {
    constructor(canvas) {
        this.canvas = canvas;
        this.ctx = canvas.getContext('2d');
        this._rafId = null;
        this._dirty = false;
        this._lastRenderArgs = null;
    }

    requestRender(args) {
        this._lastRenderArgs = args;
        if (this._dirty) return;
        this._dirty = true;
        this._rafId = requestAnimationFrame(() => {
            this._dirty = false;
            this._rafId = null;
            if (this._lastRenderArgs) {
                this.render(this._lastRenderArgs);
            }
        });
    }

    dispose() {
        if (this._rafId !== null) {
            cancelAnimationFrame(this._rafId);
            this._rafId = null;
        }
    }

    render({
        state,
        viewport,
        image = null,
        selectedIds = new Set(),
        blockIssues = new Map(),
        viewOptions = {},
        overlay = null,
        cursorPage = null,
        guides = [],
        detectedMarkers = null,
    }) {
        const ctx = this.ctx;
        if (!ctx) return;

        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const cssW = Math.max(100, Math.floor(viewport.width));
        const cssH = Math.max(100, Math.floor(viewport.height));
        const bufW = Math.floor(cssW * dpr);
        const bufH = Math.floor(cssH * dpr);
        if (this.canvas.width !== bufW || this.canvas.height !== bufH) {
            this.canvas.width = bufW;
            this.canvas.height = bufH;
        }

        ctx.save();
        ctx.scale(dpr, dpr);

        // 1. Drafting backdrop
        ctx.fillStyle = '#131924';
        ctx.fillRect(0, 0, cssW, cssH);

        const [pageW, pageH] = state.pageDimensions;
        const pageTopLeft = viewport.pageToScreen(0, 0);
        const pageDispW = pageW * viewport.zoom;
        const pageDispH = pageH * viewport.zoom;

        // Clip main canvas area below/right of rulers
        ctx.save();
        ctx.beginPath();
        ctx.rect(RULER_SIZE, RULER_SIZE, cssW - RULER_SIZE, cssH - RULER_SIZE);
        ctx.clip();

        // 2. Paper surface + subtle shadow
        ctx.save();
        ctx.shadowColor = 'rgba(0, 0, 0, 0.45)';
        ctx.shadowBlur = 24;
        ctx.shadowOffsetY = 6;
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(pageTopLeft.x, pageTopLeft.y, pageDispW, pageDispH);
        ctx.restore();

        // 3. Sheet image
        if (image) {
            ctx.save();
            ctx.globalAlpha = viewOptions.sheetOpacity ?? 0.92;
            if (viewOptions.highContrast) {
                ctx.filter = 'contrast(1.45) grayscale(1)';
            }
            ctx.imageSmoothingEnabled = viewport.zoom < 3;
            ctx.drawImage(image, pageTopLeft.x, pageTopLeft.y, pageDispW, pageDispH);
            ctx.restore();
        } else {
            // Subtle empty-page blueprint grid when no image is loaded
            this._drawEmptyPageGrid(ctx, pageTopLeft.x, pageTopLeft.y, pageW, pageH, viewport.zoom);
        }

        // Page border frame
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.7)';
        ctx.lineWidth = 1;
        ctx.strokeRect(pageTopLeft.x + 0.5, pageTopLeft.y + 0.5, pageDispW, pageDispH);

        // 3.5 Detected OMR Marker Boundary & 4 Corner Fiducial Boxes
        if (detectedMarkers && viewOptions.showMarkerBoundary !== false && !viewOptions.usingWarpedPreview) {
            this._drawDetectedMarkers(ctx, detectedMarkers, pageW, pageH, viewport);
        }

        // 4. FieldBlocks & Bubbles
        const showSamplingCore = Boolean(viewOptions.showSamplingCore);
        const showLabels = viewOptions.showLabels !== false;

        for (const block of state.blocks || []) {
            if (block.hidden) continue;
            const isSelected = selectedIds.has(block.id);
            const issue = blockIssues.get(block.id);
            this._drawBlock(ctx, block, state, viewport, {
                isSelected,
                issue,
                showSamplingCore,
                showLabels,
            });
        }

        // 5. Alignment snap guides
        if (guides && guides.length > 0) {
            ctx.save();
            ctx.strokeStyle = '#f43f5e';
            ctx.lineWidth = 1;
            ctx.setLineDash([4, 4]);
            for (const g of guides) {
                ctx.beginPath();
                if (g.axis === 'x') {
                    const p1 = viewport.pageToScreen(g.value, g.from);
                    const p2 = viewport.pageToScreen(g.value, g.to);
                    ctx.moveTo(p1.x, p1.y);
                    ctx.lineTo(p2.x, p2.y);
                } else {
                    const p1 = viewport.pageToScreen(g.from, g.value);
                    const p2 = viewport.pageToScreen(g.to, g.value);
                    ctx.moveTo(p1.x, p1.y);
                    ctx.lineTo(p2.x, p2.y);
                }
                ctx.stroke();
            }
            ctx.restore();
        }

        // 6. Primary selected block handles (only when single block selected)
        if (selectedIds.size === 1) {
            const [onlyId] = selectedIds;
            const selBlock = state.blocks.find((b) => b.id === onlyId);
            if (selBlock && !selBlock.hidden && !selBlock.locked) {
                this._drawHandles(ctx, selBlock, state, viewport);
            }
        }

        // 7. Interactive tool overlays (marquee, draw block ghost, measure bubble, crop marker)
        if (overlay) {
            this._drawOverlay(ctx, overlay, state, viewport);
        }

        ctx.restore(); // end main viewport clip

        // 8. Top & Left Rulers
        this._drawRulers(ctx, viewport, cssW, cssH, cursorPage);

        // 9. Optional 4x Magnifier Loupe
        const loupeActive = Boolean(viewOptions.showLoupe || overlay?.forceLoupe);
        if (loupeActive && cursorPage && image) {
            this._drawLoupe(ctx, {
                image,
                state,
                cursorPage,
                cssW,
                cssH,
                selectedIds,
            });
        }

        ctx.restore();
    }

    _drawEmptyPageGrid(ctx, ox, oy, pageW, pageH, zoom) {
        const step = 100;
        ctx.save();
        ctx.strokeStyle = 'rgba(11, 94, 215, 0.08)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (let x = step; x < pageW; x += step) {
            const sx = ox + x * zoom;
            ctx.moveTo(sx, oy);
            ctx.lineTo(sx, oy + pageH * zoom);
        }
        for (let y = step; y < pageH; y += step) {
            const sy = oy + y * zoom;
            ctx.moveTo(ox, sy);
            ctx.lineTo(ox + pageW * zoom, sy);
        }
        ctx.stroke();
        ctx.restore();
    }

    _drawDetectedMarkers(ctx, detection, pageW, pageH, viewport) {
        const corners = detection?.corners;
        if (!Array.isArray(corners) || corners.length === 0) return;

        // Map [TL, TR, BL, BR] normalized coordinates into current pageDimensions screen space
        const mapped = corners.map((c) => {
            const tl = viewport.pageToScreen(c.normX * pageW, c.normY * pageH);
            const br = viewport.pageToScreen((c.normX + c.normW) * pageW, (c.normY + c.normH) * pageH);
            const center = viewport.pageToScreen(c.normCx * pageW, c.normCy * pageH);
            return {
                ...c,
                sx: tl.x,
                sy: tl.y,
                sw: br.x - tl.x,
                sh: br.y - tl.y,
                scx: center.x,
                scy: center.y,
            };
        });

        ctx.save();

        // Draw shaded outside margin + boundary quad when all 4 corners are present
        if (mapped.length === 4) {
            const [tl, tr, bl, br] = mapped;
            const pageTL = viewport.pageToScreen(0, 0);
            const pageBR = viewport.pageToScreen(pageW, pageH);

            // Outer translucent mask outside the marker-to-marker boundary
            ctx.save();
            ctx.fillStyle = 'rgba(15, 23, 42, 0.24)';
            ctx.beginPath();
            ctx.rect(pageTL.x, pageTL.y, pageBR.x - pageTL.x, pageBR.y - pageTL.y);
            ctx.moveTo(tl.scx, tl.scy);
            ctx.lineTo(tr.scx, tr.scy);
            ctx.lineTo(br.scx, br.scy);
            ctx.lineTo(bl.scx, bl.scy);
            ctx.closePath();
            ctx.fill('evenodd');
            ctx.restore();

            // Marker-to-marker boundary quad
            const boundaryColor = detection.found ? '#10b981' : '#f59e0b';
            ctx.strokeStyle = boundaryColor;
            ctx.lineWidth = 2.5;
            ctx.setLineDash([8, 5]);
            ctx.beginPath();
            ctx.moveTo(tl.scx, tl.scy);
            ctx.lineTo(tr.scx, tr.scy);
            ctx.lineTo(br.scx, br.scy);
            ctx.lineTo(bl.scx, bl.scy);
            ctx.closePath();
            ctx.stroke();
            ctx.setLineDash([]);

            // Top-edge instruction pill
            const midTopX = (tl.scx + tr.scx) / 2;
            const midTopY = Math.max(RULER_SIZE + 14, (tl.scy + tr.scy) / 2 - 14);
            const tip = 'OMR Marker Boundary — Drag corners or edges to adjust';
            ctx.font = '600 10.5px system-ui, -apple-system, sans-serif';
            const tipW = ctx.measureText(tip).width + 14;
            ctx.fillStyle = 'rgba(15, 23, 42, 0.85)';
            ctx.beginPath();
            ctx.roundRect(midTopX - tipW / 2, midTopY - 10, tipW, 20, 99);
            ctx.fill();
            ctx.fillStyle = '#a7f3d0';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(tip, midTopX, midTopY);
        }

        // Draw each corner marker bounding box + draggable center handle + score badge
        for (const c of mapped) {
            const color = c.matched ? '#10b981' : '#ef4444';
            ctx.fillStyle = hexToRgba(color, 0.14);
            ctx.strokeStyle = color;
            ctx.lineWidth = 2;
            ctx.fillRect(c.sx, c.sy, c.sw, c.sh);
            ctx.strokeRect(c.sx, c.sy, c.sw, c.sh);

            // Draggable center handle (exact warp anchor)
            ctx.fillStyle = '#ffffff';
            ctx.strokeStyle = color;
            ctx.lineWidth = 2.5;
            ctx.beginPath();
            ctx.arc(c.scx, c.scy, 7, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();

            const arm = 4;
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            ctx.moveTo(c.scx - arm, c.scy);
            ctx.lineTo(c.scx + arm, c.scy);
            ctx.moveTo(c.scx, c.scy - arm);
            ctx.lineTo(c.scx, c.scy + arm);
            ctx.stroke();

            // Quadrant + score badge
            const text = c.manual ? `${c.quadrant} (adj)` : `${c.quadrant} ${c.score.toFixed(2)}`;
            ctx.font = '700 10.5px ui-monospace, SFMono-Regular, Menlo, monospace';
            const tw = ctx.measureText(text).width + 10;
            const th = 17;
            const bx = c.sx;
            const by = c.quadrant === 'TL' || c.quadrant === 'TR'
                ? Math.max(RULER_SIZE + 2, c.sy - th - 3)
                : c.sy + c.sh + 3;

            ctx.fillStyle = color;
            ctx.beginPath();
            ctx.roundRect(bx, by, tw, th, 4);
            ctx.fill();
            ctx.fillStyle = '#ffffff';
            ctx.textAlign = 'left';
            ctx.textBaseline = 'middle';
            ctx.fillText(text, bx + 5, by + th / 2);
        }

        ctx.restore();
    }

    _drawBlock(ctx, block, state, viewport, { isSelected, issue, showSamplingCore, showLabels }) {
        const { geom, coords } = generateBlockBubbleCoords(block, state);
        const baseColor = issue?.severity === 'error' ? '#b42318' : getBlockColor(block);
        const tl = viewport.pageToScreen(geom.x, geom.y);
        const bw = geom.width * viewport.zoom;
        const bh = geom.height * viewport.zoom;

        // Block background wash + frame
        ctx.save();
        ctx.fillStyle = hexToRgba(baseColor, isSelected ? 0.12 : 0.05);
        ctx.fillRect(tl.x, tl.y, bw, bh);

        ctx.strokeStyle = isSelected ? baseColor : hexToRgba(baseColor, 0.72);
        ctx.lineWidth = isSelected ? 2 : 1.25;
        if (block.locked) ctx.setLineDash([5, 3]);
        ctx.strokeRect(tl.x, tl.y, bw, bh);
        ctx.setLineDash([]);

        // Individual bubbles
        const dispBoxW = geom.boxW * viewport.zoom;
        const dispBoxH = geom.boxH * viewport.zoom;
        const drawCore = showSamplingCore || (isSelected && dispBoxW >= 26 && dispBoxH >= 26);
        const drawBubbleValue = showLabels && dispBoxW >= 13 && dispBoxH >= 13;

        ctx.lineWidth = isSelected ? 1.35 : 1;
        ctx.strokeStyle = hexToRgba(baseColor, isSelected ? 0.95 : 0.75);
        ctx.fillStyle = hexToRgba(baseColor, isSelected ? 0.14 : 0.08);

        if (drawBubbleValue) {
            const fontSize = Math.max(9, Math.min(13, Math.floor(Math.min(dispBoxW, dispBoxH) * 0.55)));
            ctx.font = `600 ${fontSize}px system-ui, -apple-system, sans-serif`;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
        }

        const bubbleCount = geom.bubbleCount;
        const rowCount = geom.rowCount;

        for (let lIdx = 0; lIdx < rowCount; lIdx++) {
            for (let bIdx = 0; bIdx < bubbleCount; bIdx++) {
                const idx = (lIdx * bubbleCount + bIdx) * 2;
                const p = viewport.pageToScreen(coords[idx], coords[idx + 1]);

                ctx.fillStyle = hexToRgba(baseColor, isSelected ? 0.13 : 0.06);
                ctx.fillRect(p.x, p.y, dispBoxW, dispBoxH);
                ctx.strokeRect(p.x, p.y, dispBoxW, dispBoxH);

                if (drawCore && geom.boxW >= 12 && geom.boxH >= 12) {
                    // Exact core.js:140-151 outer (12% inset) and core (25% inset)
                    const dx12 = dispBoxW * 0.12;
                    const dy12 = dispBoxH * 0.12;
                    const dx25 = dispBoxW * 0.25;
                    const dy25 = dispBoxH * 0.25;
                    ctx.save();
                    ctx.strokeStyle = 'rgba(18, 128, 92, 0.75)';
                    ctx.lineWidth = 1;
                    ctx.strokeRect(p.x + dx12, p.y + dy12, dispBoxW - 2 * dx12, dispBoxH - 2 * dy12);
                    ctx.strokeStyle = 'rgba(220, 38, 38, 0.85)';
                    ctx.strokeRect(p.x + dx25, p.y + dy25, dispBoxW - 2 * dx25, dispBoxH - 2 * dy25);
                    ctx.restore();
                }

                if (drawBubbleValue) {
                    ctx.fillStyle = '#0f172a';
                    ctx.fillText(String(geom.bubbleValues[bIdx]), p.x + dispBoxW / 2, p.y + dispBoxH / 2 + 0.5);
                }
            }

            // Leading question/field label beside each row/column
            if (showLabels && geom.labelsGap * viewport.zoom >= 11) {
                const firstIdx = lIdx * bubbleCount * 2;
                const p0 = viewport.pageToScreen(coords[firstIdx], coords[firstIdx + 1]);
                const lbl = geom.parsedLabels[lIdx] || '';
                ctx.save();
                ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, monospace';
                ctx.fillStyle = baseColor;
                if (geom.isVert) {
                    ctx.textAlign = 'center';
                    ctx.textBaseline = 'bottom';
                    ctx.fillText(lbl, p0.x + dispBoxW / 2, p0.y - 3);
                } else {
                    ctx.textAlign = 'right';
                    ctx.textBaseline = 'middle';
                    ctx.fillText(lbl, p0.x - 5, p0.y + dispBoxH / 2);
                }
                ctx.restore();
            }
        }

        // Block header pill
        const dirHint = geom.isVert ? '↓val · →lbl' : '→val · ↓lbl';
        const lockTag = block.locked ? ' 🔒' : '';
        const headerText = `${block.name} (${rowCount}×${bubbleCount} ${dirHint})${lockTag}`;
        ctx.font = '600 11px system-ui, -apple-system, sans-serif';
        const textW = ctx.measureText(headerText).width;
        const pillH = 18;
        const pillW = textW + 12;
        const pillY = Math.max(RULER_SIZE + 2, tl.y - pillH - (geom.isVert ? 14 : 4));

        ctx.fillStyle = isSelected ? baseColor : 'rgba(15, 23, 42, 0.82)';
        ctx.beginPath();
        ctx.roundRect(tl.x, pillY, pillW, pillH, 4);
        ctx.fill();

        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(headerText, tl.x + 6, pillY + pillH / 2);

        ctx.restore();
    }

    _drawHandles(ctx, block, state, viewport) {
        const { handles } = getBlockHandles(block, state);
        ctx.save();
        for (const h of handles) {
            const p = viewport.pageToScreen(h.x, h.y);
            const isBubble = h.id === 'bubble-size';
            const r = isBubble ? 4.5 : 5.5;

            ctx.fillStyle = isBubble ? '#f59e0b' : '#ffffff';
            ctx.strokeStyle = isBubble ? '#78350f' : '#0b5ed7';
            ctx.lineWidth = 2;

            ctx.beginPath();
            if (isBubble || h.id === 'origin') {
                ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
            } else {
                ctx.rect(p.x - r, p.y - r, r * 2, r * 2);
            }
            ctx.fill();
            ctx.stroke();
        }
        ctx.restore();
    }

    _drawOverlay(ctx, overlay, state, viewport) {
        ctx.save();
        if (overlay.type === 'marquee') {
            const p1 = viewport.pageToScreen(overlay.x1, overlay.y1);
            const p2 = viewport.pageToScreen(overlay.x2, overlay.y2);
            const x = Math.min(p1.x, p2.x);
            const y = Math.min(p1.y, p2.y);
            const w = Math.abs(p2.x - p1.x);
            const h = Math.abs(p2.y - p1.y);
            ctx.fillStyle = 'rgba(11, 94, 215, 0.14)';
            ctx.strokeStyle = '#0b5ed7';
            ctx.lineWidth = 1.5;
            ctx.setLineDash([5, 3]);
            ctx.fillRect(x, y, w, h);
            ctx.strokeRect(x, y, w, h);
        } else if (overlay.type === 'draw-block') {
            const preset = QUESTION_PRESETS[overlay.presetKey] || QUESTION_PRESETS.QTYPE_MCQ4;
            const [boxW, boxH] = state.bubbleDimensions;
            const rowCount = Math.max(1, overlay.rowCount || preset.defaultCount);
            const bubbleCount = preset.bubbleValues.length;
            const solved = solveGridFromBounds(
                overlay.x1, overlay.y1, overlay.x2, overlay.y2,
                boxW, boxH, rowCount, bubbleCount, preset.direction
            );
            const ghost = {
                id: '__ghost__',
                name: preset.shortLabel,
                fieldType: preset.fieldType,
                direction: preset.direction,
                bubbleValues: preset.bubbleValues,
                origin: solved.origin,
                bubblesGap: solved.bubblesGap,
                labelsGap: solved.labelsGap,
                fieldLabels: Array.from({ length: rowCount }, (_, i) => `${preset.defaultPrefix}${i + 1}`),
                bubbleDimensions: null,
            };
            this._drawBlock(ctx, ghost, state, viewport, {
                isSelected: true,
                issue: null,
                showSamplingCore: false,
                showLabels: false,
            });
            this._drawBadge(
                ctx,
                viewport.pageToScreen(Math.max(overlay.x1, overlay.x2), Math.max(overlay.y1, overlay.y2)),
                `gaps: ${solved.bubblesGap} / ${solved.labelsGap} px`
            );
        } else if (overlay.type === 'measure' || overlay.type === 'crop-marker') {
            const p1 = viewport.pageToScreen(overlay.x1, overlay.y1);
            const p2 = viewport.pageToScreen(overlay.x2, overlay.y2);
            const x = Math.min(p1.x, p2.x);
            const y = Math.min(p1.y, p2.y);
            const w = Math.abs(p2.x - p1.x);
            const h = Math.abs(p2.y - p1.y);
            const pageW = Math.max(1, Math.round(Math.abs(overlay.x2 - overlay.x1)));
            const pageH = Math.max(1, Math.round(Math.abs(overlay.y2 - overlay.y1)));
            const color = overlay.type === 'measure' ? '#f59e0b' : '#10b981';
            ctx.fillStyle = hexToRgba(color, 0.16);
            ctx.strokeStyle = color;
            ctx.lineWidth = 2;
            ctx.fillRect(x, y, w, h);
            ctx.strokeRect(x, y, w, h);

            const label = overlay.type === 'measure'
                ? `Bubble: ${pageW} × ${pageH} px`
                : `Marker: ${pageW} × ${pageH} px · Ratio ≈ ${Math.max(1, Math.round(state.pageDimensions[0] / pageW))}`;
            this._drawBadge(ctx, { x: x + w, y: y + h }, label);
        }
        ctx.restore();
    }

    _drawBadge(ctx, screenPt, text) {
        ctx.save();
        ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
        const w = ctx.measureText(text).width + 12;
        const h = 20;
        const bx = screenPt.x + 8;
        const by = screenPt.y + 8;
        ctx.fillStyle = 'rgba(15, 23, 42, 0.9)';
        ctx.beginPath();
        ctx.roundRect(bx, by, w, h, 4);
        ctx.fill();
        ctx.fillStyle = '#f8fafc';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(text, bx + 6, by + h / 2);
        ctx.restore();
    }

    _drawRulers(ctx, viewport, cssW, cssH, cursorPage) {
        const step = chooseRulerStep(viewport.zoom);
        ctx.save();

        // Ruler strips
        ctx.fillStyle = '#1b2434';
        ctx.fillRect(0, 0, cssW, RULER_SIZE);
        ctx.fillRect(0, 0, RULER_SIZE, cssH);

        ctx.strokeStyle = '#334155';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(RULER_SIZE, RULER_SIZE);
        ctx.lineTo(cssW, RULER_SIZE);
        ctx.moveTo(RULER_SIZE, RULER_SIZE);
        ctx.lineTo(RULER_SIZE, cssH);
        ctx.stroke();

        ctx.fillStyle = '#94a3b8';
        ctx.font = '500 10px ui-monospace, SFMono-Regular, Menlo, monospace';

        // Horizontal ticks
        const startPageX = Math.floor(viewport.screenToPage(RULER_SIZE, 0).x / step) * step;
        const endPageX = Math.ceil(viewport.screenToPage(cssW, 0).x / step) * step;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        for (let px = startPageX; px <= endPageX; px += step) {
            const sx = viewport.pageToScreen(px, 0).x;
            if (sx < RULER_SIZE || sx > cssW) continue;
            ctx.beginPath();
            ctx.moveTo(sx, RULER_SIZE - 8);
            ctx.lineTo(sx, RULER_SIZE);
            ctx.stroke();
            ctx.fillText(String(px), sx + 3, 4);
        }

        // Vertical ticks
        const startPageY = Math.floor(viewport.screenToPage(0, RULER_SIZE).y / step) * step;
        const endPageY = Math.ceil(viewport.screenToPage(0, cssH).y / step) * step;
        for (let py = startPageY; py <= endPageY; py += step) {
            const sy = viewport.pageToScreen(0, py).y;
            if (sy < RULER_SIZE || sy > cssH) continue;
            ctx.beginPath();
            ctx.moveTo(RULER_SIZE - 8, sy);
            ctx.lineTo(RULER_SIZE, sy);
            ctx.stroke();
            ctx.save();
            ctx.translate(4, sy + 3);
            ctx.rotate(Math.PI / 2);
            ctx.fillText(String(py), 0, 0);
            ctx.restore();
        }

        // Cursor tick on rulers
        if (cursorPage) {
            const cp = viewport.pageToScreen(cursorPage.x, cursorPage.y);
            ctx.strokeStyle = '#38bdf8';
            ctx.lineWidth = 1.5;
            if (cp.x >= RULER_SIZE && cp.x <= cssW) {
                ctx.beginPath();
                ctx.moveTo(cp.x, 0);
                ctx.lineTo(cp.x, RULER_SIZE);
                ctx.stroke();
            }
            if (cp.y >= RULER_SIZE && cp.y <= cssH) {
                ctx.beginPath();
                ctx.moveTo(0, cp.y);
                ctx.lineTo(RULER_SIZE, cp.y);
                ctx.stroke();
            }
        }

        // Top-left corner cap
        ctx.fillStyle = '#0f172a';
        ctx.fillRect(0, 0, RULER_SIZE, RULER_SIZE);
        ctx.fillStyle = '#64748b';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('px', RULER_SIZE / 2, RULER_SIZE / 2);

        ctx.restore();
    }

    _drawLoupe(ctx, { image, state, cursorPage, cssW, cssH, selectedIds }) {
        const size = 148;
        const pad = 14;
        const lx = cssW - size - pad;
        const ly = cssH - size - pad;
        if (lx < RULER_SIZE + 20 || ly < RULER_SIZE + 20) return;

        const [pageW, pageH] = state.pageDimensions;
        const imgW = image.width || pageW;
        const imgH = image.height || pageH;
        const scaleX = imgW / pageW;
        const scaleY = imgH / pageH;

        const sampleSpanPage = 64; // 64 page px displayed in 148px -> ~2.3x..4x
        const srcX = (cursorPage.x - sampleSpanPage / 2) * scaleX;
        const srcY = (cursorPage.y - sampleSpanPage / 2) * scaleY;
        const srcW = sampleSpanPage * scaleX;
        const srcH = sampleSpanPage * scaleY;

        ctx.save();
        ctx.shadowColor = 'rgba(0,0,0,0.5)';
        ctx.shadowBlur = 14;
        ctx.fillStyle = '#0f172a';
        ctx.beginPath();
        ctx.roundRect(lx, ly, size, size, 10);
        ctx.fill();
        ctx.restore();

        ctx.save();
        ctx.beginPath();
        ctx.roundRect(lx, ly, size, size, 10);
        ctx.clip();

        ctx.fillStyle = '#ffffff';
        ctx.fillRect(lx, ly, size, size);
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(image, srcX, srcY, srcW, srcH, lx, ly, size, size);

        // Draw nearby bubbles inside loupe
        const mag = size / sampleSpanPage;
        for (const block of state.blocks || []) {
            if (block.hidden) continue;
            const { geom, coords } = generateBlockBubbleCoords(block, state);
            const color = getBlockColor(block);
            const isSel = selectedIds.has(block.id);
            ctx.strokeStyle = isSel ? color : hexToRgba(color, 0.7);
            ctx.lineWidth = isSel ? 1.5 : 1;
            for (let i = 0; i < coords.length; i += 2) {
                const bx = lx + (coords[i] - (cursorPage.x - sampleSpanPage / 2)) * mag;
                const by = ly + (coords[i + 1] - (cursorPage.y - sampleSpanPage / 2)) * mag;
                const bw = geom.boxW * mag;
                const bh = geom.boxH * mag;
                if (bx + bw < lx || bx > lx + size || by + bh < ly || by > ly + size) continue;
                ctx.strokeRect(bx, by, bw, bh);
                // 25% inner core indicator
                ctx.save();
                ctx.strokeStyle = 'rgba(220, 38, 38, 0.8)';
                ctx.strokeRect(bx + bw * 0.25, by + bh * 0.25, bw * 0.5, bh * 0.5);
                ctx.restore();
            }
        }

        // Crosshair
        ctx.strokeStyle = 'rgba(56, 189, 248, 0.85)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(lx + size / 2, ly);
        ctx.lineTo(lx + size / 2, ly + size);
        ctx.moveTo(lx, ly + size / 2);
        ctx.lineTo(lx + size, ly + size / 2);
        ctx.stroke();

        // Coordinate readout strip
        ctx.fillStyle = 'rgba(15, 23, 42, 0.82)';
        ctx.fillRect(lx, ly + size - 20, size, 20);
        ctx.fillStyle = '#e2e8f0';
        ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(
            `X:${Math.round(cursorPage.x)}  Y:${Math.round(cursorPage.y)}`,
            lx + size / 2,
            ly + size - 10
        );
        ctx.restore();

        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.roundRect(lx, ly, size, size, 10);
        ctx.stroke();
    }
}
