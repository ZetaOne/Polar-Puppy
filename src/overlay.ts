// SVG drawing + hit-testing of our annotations, in PDF point space (viewBox = page size).
import { Ann, R, RECT_TYPES, unionRect } from './model';

const NS = 'http://www.w3.org/2000/svg';
export function s<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}): SVGElementTagNameMap[K] {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

/** Smooth path through points (quadratic midpoints). */
export function smoothPath(pts: number[][]): string {
  if (!pts.length) return '';
  if (pts.length < 3) return `M${pts[0][0]},${pts[0][1]} ` + pts.slice(1).map((p) => `L${p[0]},${p[1]}`).join(' ') + (pts.length === 1 ? ` l0.01,0` : '');
  let d = `M${pts[0][0]},${pts[0][1]}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const [x, y] = pts[i]; const [nx, ny] = pts[i + 1];
    d += ` Q${x},${y} ${(x + nx) / 2},${(y + ny) / 2}`;
  }
  const l = pts[pts.length - 1];
  return d + ` L${l[0]},${l[1]}`;
}

/** Filled outline for a variable-width (pressure) stroke. */
export function pressurePath(pts: number[][], pressure: number[], width: number): string {
  if (pts.length < 2) {
    const [x, y] = pts[0] ?? [0, 0]; const r = width * (0.4 + (pressure[0] ?? 0.5)) / 2;
    return `M${x - r},${y} a${r},${r} 0 1,0 ${2 * r},0 a${r},${r} 0 1,0 ${-2 * r},0`;
  }
  const left: number[][] = [], right: number[][] = [];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
    let nx = -(b[1] - a[1]), ny = b[0] - a[0];
    const len = Math.hypot(nx, ny) || 1; nx /= len; ny /= len;
    const r = (width * (0.35 + 1.1 * (pressure[i] ?? 0.5))) / 2;
    left.push([pts[i][0] + nx * r, pts[i][1] + ny * r]);
    right.push([pts[i][0] - nx * r, pts[i][1] - ny * r]);
  }
  const f = (n: number) => n.toFixed(2);
  return `M${left.map((p) => `${f(p[0])},${f(p[1])}`).join(' L')} L${right.reverse().map((p) => `${f(p[0])},${f(p[1])}`).join(' L')} Z`;
}

function squiggle(r: R): string {
  const amp = Math.max(1, r.h * 0.08), step = Math.max(2, r.h * 0.25), y = r.y + r.h - amp;
  let d = `M${r.x},${y}`; let up = true;
  for (let x = r.x + step; x <= r.x + r.w + 0.01; x += step) { d += ` L${x},${up ? y - amp : y + amp}`; up = !up; }
  return d;
}

export function arrowHead(x1: number, y1: number, x2: number, y2: number, w: number): string {
  const ang = Math.atan2(y2 - y1, x2 - x1), len = Math.max(8, w * 4.5), sp = 0.45;
  const a = [x2 - len * Math.cos(ang - sp), y2 - len * Math.sin(ang - sp)];
  const b = [x2 - len * Math.cos(ang + sp), y2 - len * Math.sin(ang + sp)];
  return `M${a[0]},${a[1]} L${x2},${y2} L${b[0]},${b[1]}`;
}

function textBlock(r: R, text: string, size: number, color: string, bg: string, cls: string) {
  const fo = s('foreignObject', { x: r.x, y: r.y, width: Math.max(1, r.w), height: Math.max(1, r.h), class: cls });
  const div = document.createElement('div');
  div.className = 'svg-text';
  div.style.cssText = `font-size:${size}px;color:${color};background:${bg || 'transparent'};`;
  div.textContent = text;
  fo.append(div);
  return fo;
}

export const NOTE_SIZE = 20;

export function drawAnnotation(a: Ann, selected: boolean): SVGGElement {
  const g = s('g', { class: `ann ann-${a.type}${selected ? ' selected' : ''}`, 'data-id': a.id });
  const r0 = a.rects[0];
  const w = a.width ?? 2;
  switch (a.type) {
    case 'highlight':
      for (const r of a.rects) g.append(s('rect', { x: r.x, y: r.y, width: r.w, height: r.h, fill: a.color, class: 'hl', rx: 1.5 }));
      break;
    case 'underline':
      for (const r of a.rects) g.append(s('line', { x1: r.x, x2: r.x + r.w, y1: r.y + r.h - 1, y2: r.y + r.h - 1, stroke: a.color, 'stroke-width': Math.max(1.2, r.h * 0.08) }));
      break;
    case 'strikeout':
      for (const r of a.rects) g.append(s('line', { x1: r.x, x2: r.x + r.w, y1: r.y + r.h / 2, y2: r.y + r.h / 2, stroke: a.color, 'stroke-width': Math.max(1.2, r.h * 0.08) }));
      break;
    case 'squiggly':
      for (const r of a.rects) g.append(s('path', { d: squiggle(r), stroke: a.color, fill: 'none', 'stroke-width': Math.max(1, r.h * 0.06) }));
      break;
    case 'ink':
      (a.ink ?? []).forEach((st, i) => {
        const pr = a.pressure?.[i];
        if (pr && pr.length === st.length) g.append(s('path', { d: pressurePath(st, pr, w), fill: a.color, stroke: 'none' }));
        else g.append(s('path', { d: smoothPath(st), stroke: a.color, fill: 'none', 'stroke-width': w, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
      });
      break;
    case 'box':
      g.append(s('rect', { x: r0.x, y: r0.y, width: r0.w, height: r0.h, stroke: a.color, fill: a.color, 'fill-opacity': 0.1, 'stroke-width': w, rx: 2 }));
      break;
    case 'ellipse':
      g.append(s('ellipse', { cx: r0.x + r0.w / 2, cy: r0.y + r0.h / 2, rx: Math.max(0.5, r0.w / 2), ry: Math.max(0.5, r0.h / 2), stroke: a.color, fill: 'none', 'stroke-width': w }));
      break;
    case 'line':
    case 'arrow': {
      const [[x1, y1], [x2, y2]] = a.pts ?? [[0, 0], [0, 0]];
      g.append(s('line', { x1, y1, x2, y2, stroke: a.color, 'stroke-width': w, 'stroke-linecap': 'round' }));
      if (a.type === 'arrow') g.append(s('path', { d: arrowHead(x1, y1, x2, y2, w), stroke: a.color, fill: 'none', 'stroke-width': w, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
      break;
    }
    case 'polygon':
      g.append(s('polygon', { points: (a.pts ?? []).map((p) => p.join(',')).join(' '), stroke: a.color, fill: a.color, 'fill-opacity': 0.06, 'stroke-width': w, 'stroke-linejoin': 'round' }));
      break;
    case 'text':
      if (a.bg) g.append(s('rect', { x: r0.x, y: r0.y, width: r0.w, height: r0.h, fill: a.bg }));
      g.append(s('rect', { x: r0.x, y: r0.y, width: r0.w, height: r0.h, class: 'text-frame' }));
      g.append(textBlock(r0, a.text ?? '', a.fontSize ?? 12, a.color, '', 'tb'));
      break;
    case 'image':
      g.append(s('image', { href: a.img ?? '', x: r0.x, y: r0.y, width: r0.w, height: r0.h, preserveAspectRatio: 'none' }));
      break;
    case 'redact':
      for (const r of a.rects) {
        g.append(s('rect', { x: r.x, y: r.y, width: r.w, height: r.h, class: 'redact-mark' }));
      }
      break;
    case 'edit':
      g.append(s('rect', { x: r0.x - 0.5, y: r0.y - 0.5, width: r0.w + 1, height: r0.h + 1, fill: '#ffffff' }));
      g.append(textBlock(r0, a.text ?? '', a.fontSize ?? 11, a.color, '', 'tb edit'));
      g.append(s('rect', { x: r0.x - 1, y: r0.y - 1, width: r0.w + 2, height: r0.h + 2, class: 'edit-frame' }));
      break;
    case 'note': {
      const f = 6;
      g.append(s('path', { d: `M${r0.x},${r0.y} h${r0.w - f} l${f},${f} v${r0.h - f} h${-r0.w} z`, fill: a.color, stroke: 'rgba(0,0,0,.45)', 'stroke-width': 1 }));
      g.append(s('path', { d: `M${r0.x + r0.w - f},${r0.y} v${f} h${f}`, fill: 'rgba(0,0,0,.15)', stroke: 'rgba(0,0,0,.45)', 'stroke-width': 1 }));
      for (let i = 0; i < 3; i++) g.append(s('line', { x1: r0.x + 4, x2: r0.x + r0.w - 5, y1: r0.y + 8 + i * 4, y2: r0.y + 8 + i * 4, stroke: 'rgba(0,0,0,.4)', 'stroke-width': 1 }));
      break;
    }
  }
  // Comment marker
  if (a.comment?.trim() && !['note', 'ink', 'text', 'edit'].includes(a.type)) {
    const last = a.rects[a.rects.length - 1];
    g.append(s('circle', { cx: last.x + last.w + 3, cy: last.y + 1, r: 3.2, fill: a.color, stroke: 'rgba(0,0,0,.5)', 'stroke-width': 0.8, class: 'cmark' }));
  }
  if (selected) {
    const u = unionRect(a.rects);
    g.append(s('rect', { x: u.x - 3, y: u.y - 3, width: u.w + 6, height: u.h + 6, class: 'sel-outline', rx: 3 }));
    if (RECT_TYPES.includes(a.type) && a.type !== 'note') g.append(s('rect', { x: u.x + u.w - 3, y: u.y + u.h - 3, width: 8, height: 8, class: 'resize-handle', rx: 1.5 }));
  }
  return g;
}

export function drawBookmark(y: number, w: number, title: string): SVGGElement {
  const g = s('g', { class: 'bm-mark' });
  const x = w - 16;
  g.append(s('path', { d: `M${x},${y - 2} h10 v16 l-5,-4 l-5,4 z` }));
  const t = s('title'); t.textContent = title; g.append(t);
  return g;
}

function distToSeg(px: number, py: number, ax: number, ay: number, bx: number, by: number) {
  const dx = bx - ax, dy = by - ay;
  const t = dx || dy ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy))) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

const inR = (r: R, x: number, y: number, pad = 0) => x >= r.x - pad && x <= r.x + r.w + pad && y >= r.y - pad && y <= r.y + r.h + pad;

export function hitAnn(a: Ann, x: number, y: number, tol = 3): boolean {
  const w = (a.width ?? 2) / 2 + tol + 1;
  switch (a.type) {
    case 'ink':
      for (const st of a.ink ?? []) for (let i = 0; i < st.length; i++) {
        const b = st[Math.min(i + 1, st.length - 1)];
        if (distToSeg(x, y, st[i][0], st[i][1], b[0], b[1]) <= w * 1.4) return true;
      }
      return false;
    case 'line': case 'arrow': {
      const [[x1, y1], [x2, y2]] = a.pts ?? [[0, 0], [0, 0]];
      return distToSeg(x, y, x1, y1, x2, y2) <= w + 2;
    }
    case 'polygon': {
      const p = a.pts ?? [];
      for (let i = 0; i < p.length; i++) {
        const b = p[(i + 1) % p.length];
        if (distToSeg(x, y, p[i][0], p[i][1], b[0], b[1]) <= w + 2) return true;
      }
      return pointInPolygon(x, y, p);
    }
    case 'note': return inR(a.rects[0], x, y, 1);
    default: return a.rects.some((r) => inR(r, x, y, tol));
  }
}

function pointInPolygon(x: number, y: number, p: number[][]) {
  let inside = false;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    if ((p[i][1] > y) !== (p[j][1] > y) && x < ((p[j][0] - p[i][0]) * (y - p[i][1])) / (p[j][1] - p[i][1]) + p[i][0]) inside = !inside;
  }
  return inside;
}

export function hitTest(anns: Ann[], page: number, x: number, y: number, tol = 3): Ann | null {
  // Topmost first; small things (notes) win over large areas.
  const list = anns.filter((a) => a.page === page);
  const big = (a: Ann) => a.type === 'box' || a.type === 'redact';
  const order = [...list.filter((a) => a.type === 'note'), ...list.filter((a) => a.type !== 'note' && !big(a)).reverse(), ...list.filter(big).reverse()];
  return order.find((a) => hitAnn(a, x, y, tol)) ?? null;
}

/** Is (x, y) on the resize handle of a selected rect annotation? */
export function onResizeHandle(a: Ann, x: number, y: number): boolean {
  if (!RECT_TYPES.includes(a.type) || a.type === 'note') return false;
  const u = unionRect(a.rects);
  return Math.abs(x - (u.x + u.w + 1)) <= 6 && Math.abs(y - (u.y + u.h + 1)) <= 6;
}
