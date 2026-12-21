// SVG drawing + hit-testing of our annotations, in PDF point space (viewBox = page size).
import { Ann, R, unionRect } from './model';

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

function squiggle(r: R): string {
  const amp = Math.max(1, r.h * 0.08), step = Math.max(2, r.h * 0.25), y = r.y + r.h - amp;
  let d = `M${r.x},${y}`; let up = true;
  for (let x = r.x + step; x <= r.x + r.w + 0.01; x += step) { d += ` L${x},${up ? y - amp : y + amp}`; up = !up; }
  return d;
}

export const NOTE_SIZE = 20;

export function drawAnnotation(a: Ann, selected: boolean): SVGGElement {
  const g = s('g', { class: `ann ann-${a.type}${selected ? ' selected' : ''}`, 'data-id': a.id });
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
      for (const st of a.ink ?? []) g.append(s('path', { d: smoothPath(st), stroke: a.color, fill: 'none', 'stroke-width': a.width ?? 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
      break;
    case 'box': {
      const r = a.rects[0];
      g.append(s('rect', { x: r.x, y: r.y, width: r.w, height: r.h, stroke: a.color, fill: a.color, 'fill-opacity': 0.1, 'stroke-width': 2, rx: 2 }));
      break;
    }
    case 'note': {
      const r = a.rects[0];
      const f = 6;
      g.append(s('path', { d: `M${r.x},${r.y} h${r.w - f} l${f},${f} v${r.h - f} h${-r.w} z`, fill: a.color, stroke: 'rgba(0,0,0,.45)', 'stroke-width': 1 }));
      g.append(s('path', { d: `M${r.x + r.w - f},${r.y} v${f} h${f}`, fill: 'rgba(0,0,0,.15)', stroke: 'rgba(0,0,0,.45)', 'stroke-width': 1 }));
      for (let i = 0; i < 3; i++) g.append(s('line', { x1: r.x + 4, x2: r.x + r.w - 5, y1: r.y + 8 + i * 4, y2: r.y + 8 + i * 4, stroke: 'rgba(0,0,0,.4)', 'stroke-width': 1 }));
      break;
    }
  }
  // Comment marker for markup/area annotations
  if (a.comment?.trim() && a.type !== 'note' && a.type !== 'ink') {
    const last = a.rects[a.rects.length - 1];
    g.append(s('circle', { cx: last.x + last.w + 3, cy: last.y + 1, r: 3.2, fill: a.color, stroke: 'rgba(0,0,0,.5)', 'stroke-width': 0.8, class: 'cmark' }));
  }
  if (selected) {
    const u = unionRect(a.rects);
    g.append(s('rect', { x: u.x - 3, y: u.y - 3, width: u.w + 6, height: u.h + 6, class: 'sel-outline', rx: 3 }));
  }
  return g;
}

function distToSeg(px: number, py: number, ax: number, ay: number, bx: number, by: number) {
  const dx = bx - ax, dy = by - ay;
  const t = dx || dy ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy))) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

const inR = (r: R, x: number, y: number, pad = 0) => x >= r.x - pad && x <= r.x + r.w + pad && y >= r.y - pad && y <= r.y + r.h + pad;

export function hitTest(anns: Ann[], page: number, x: number, y: number, tol = 3): Ann | null {
  // Topmost (last drawn) first; small things (notes) win over large areas.
  const list = anns.filter((a) => a.page === page);
  const order = [...list.filter((a) => a.type === 'note'), ...list.filter((a) => a.type !== 'note' && a.type !== 'box').reverse(), ...list.filter((a) => a.type === 'box').reverse()];
  for (const a of order) {
    if (a.type === 'ink') {
      const w = (a.width ?? 2) / 2 + tol + 1;
      for (const st of a.ink ?? []) for (let i = 0; i < st.length; i++) {
        const b = st[Math.min(i + 1, st.length - 1)];
        if (distToSeg(x, y, st[i][0], st[i][1], b[0], b[1]) <= w) return a;
      }
    } else if (a.type === 'box') {
      const r = a.rects[0];
      if (inR(r, x, y, tol)) return a;
    } else if (a.rects.some((r) => inR(r, x, y, a.type === 'note' ? 1 : tol))) return a;
  }
  return null;
}
