// PPTX → PDF. Each slide is rebuilt as an absolutely positioned HTML page at the slide's size — text boxes
// (fonts, sizes, colours, bullets, alignment, insets, anchoring, autofit scale), pictures (with cropping),
// preset/custom shapes as vector paths (fill, outline, rotation, flips), tables, groups and backgrounds —
// with placeholder geometry and text styles inherited from the slide layout and master. layout.ts then
// draws each slide as one PDF page. Charts, SmartArt, gradients (first stop only) and effects are not drawn.
import { baseName, escapeHtml, PX, type ConvertOptions } from './common';
import { classifyFont, familyCss } from './fonts';
import { openFrame, prepare } from './frame';
import { flowsToPdf, type FlowSpec } from './layout';
import { all, attr, kid, kids, lumMod, mix, num, openPkg, themeColors, themeFonts, type Pkg } from './ooxml';

const EMU = 9525;   // EMU per CSS px
const px = (emu: number) => emu / EMU;
const MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', bmp: 'image/bmp', svg: 'image/svg+xml', webp: 'image/webp', tif: 'image/tiff', tiff: 'image/tiff' };
const PRESET: Record<string, string> = { black: '000000', white: 'ffffff', red: 'ff0000', green: '008000', blue: '0000ff', yellow: 'ffff00', gray: '808080', grey: '808080', orange: 'ffa500', purple: '800080', darkBlue: '00008b', darkRed: '8b0000', lightGray: 'd3d3d3' };

interface Part { path: string; doc: Element; rels: ReturnType<Pkg['rels']> }
interface Ctx {
  pkg: Pkg; theme: Record<string, string>; clrMap: Record<string, string>; fonts: { major: string; minor: string };
  slide: Part; layout: Part | null; master: Part | null; defaultText: Element | null; urls: Map<string, string>; slideNo: number;
  lnStyles: Element[];
}
interface Tf { ox: number; oy: number; sx: number; sy: number }   // child EMU → slide EMU
interface Color { hex: string; a: number }

// ---------- Colours ----------

function color(el: Element | null | undefined, c: Ctx, ph?: Color): Color | null {
  if (!el) return null;
  const v = ['srgbClr', 'schemeClr', 'sysClr', 'prstClr', 'scrgbClr', 'hslClr'].map((n) => kid(el, n)).find(Boolean) ?? (/Clr$/.test(el.localName) ? el : null);
  if (!v) return null;
  let hex = '000000', a = 1;
  switch (v.localName) {
    case 'srgbClr': hex = (attr(v, 'val') ?? '000000').toLowerCase(); break;
    case 'sysClr': hex = (attr(v, 'lastClr') ?? '000000').toLowerCase(); break;
    case 'prstClr': hex = PRESET[attr(v, 'val') ?? ''] ?? '000000'; break;
    case 'scrgbClr': hex = ['r', 'g', 'b'].map((k) => Math.round(Math.min(1, num(v, k) / 100000) * 255).toString(16).padStart(2, '0')).join(''); break;
    case 'schemeClr': {
      const n = attr(v, 'val') ?? 'tx1';
      if (n === 'phClr') { hex = ph?.hex ?? '000000'; a = ph?.a ?? 1; } else hex = c.theme[c.clrMap[n] ?? n] ?? '000000';
      break;
    }
  }
  for (const m of kids(v)) {
    const val = num(m, 'val') / 100000;
    switch (m.localName) {
      case 'lumMod': hex = lumMod(hex, val, 0); break;
      case 'lumOff': hex = lumMod(hex, 1, val); break;
      case 'tint': hex = mix(hex, 'ffffff', 1 - val); break;
      case 'shade': hex = mix(hex, '000000', 1 - val); break;
      case 'alpha': a = val; break;
    }
  }
  return { hex, a };
}
const css = (c: Color | null) => (c ? (c.a < 1 ? `rgba(${parseInt(c.hex.slice(0, 2), 16)},${parseInt(c.hex.slice(2, 4), 16)},${parseInt(c.hex.slice(4, 6), 16)},${c.a.toFixed(3)})` : `#${c.hex}`) : '');

/** A fill element (solid/gradient/pattern/none) → colour; undefined if no fill element present. */
function fillOf(sp: Element | null, c: Ctx, ph?: Color): Color | null | undefined {
  if (!sp) return undefined;
  if (kid(sp, 'noFill')) return null;
  const s = kid(sp, 'solidFill');
  if (s) return color(s, c, ph);
  const g = kid(sp, 'gradFill');
  if (g) {
    const stops = all(g, 'gs').map((gs) => color(gs, c, ph)).filter((x): x is Color => !!x);
    if (!stops.length) return null;
    return stops.length > 1 ? { hex: mix(stops[0].hex, stops[stops.length - 1].hex, 0.5), a: stops[0].a } : stops[0];
  }
  const p = kid(sp, 'pattFill');
  if (p) return color(kid(p, 'fgClr'), c, ph);
  return undefined;
}

// ---------- Geometry ----------

type Pt = [number, number];
type Cmd = ['M' | 'L', Pt] | ['C', Pt, Pt, Pt] | ['Z'];

function ellipse(cx: number, cy: number, rx: number, ry: number): Cmd[] {
  const k = 0.5523;
  return [['M', [cx + rx, cy]], ['C', [cx + rx, cy + ry * k], [cx + rx * k, cy + ry], [cx, cy + ry]], ['C', [cx - rx * k, cy + ry], [cx - rx, cy + ry * k], [cx - rx, cy]],
    ['C', [cx - rx, cy - ry * k], [cx - rx * k, cy - ry], [cx, cy - ry]], ['C', [cx + rx * k, cy - ry], [cx + rx, cy - ry * k], [cx + rx, cy]], ['Z']];
}
const poly = (pts: Pt[], close = true): Cmd[] => [['M', pts[0]], ...pts.slice(1).map((p) => ['L', p] as Cmd), ...(close ? [['Z'] as Cmd] : [])];

/** Preset geometry → path commands in a w×h box. Unknown presets fall back to a rectangle. */
function preset(name: string, w: number, h: number, adj: Record<string, number>): { cmds: Cmd[]; line: boolean } {
  const ss = Math.min(w, h), a = (k: string, d: number) => (adj[k] ?? d) / 100000;
  switch (name) {
    case 'line': case 'straightConnector1': case 'bentConnector2': case 'bentConnector3': case 'curvedConnector3':
      return { cmds: [['M', [0, 0]], ['L', [w, h]]], line: true };
    case 'ellipse': case 'flowChartConnector': return { cmds: ellipse(w / 2, h / 2, w / 2, h / 2), line: false };
    case 'roundRect': case 'flowChartAlternateProcess': case 'flowChartTerminator': {
      const r = name === 'flowChartTerminator' ? ss / 2 : ss * a('adj', 16667), k = r * 0.4477;
      return { cmds: [['M', [r, 0]], ['L', [w - r, 0]], ['C', [w - k, 0], [w, k], [w, r]], ['L', [w, h - r]], ['C', [w, h - k], [w - k, h], [w - r, h]], ['L', [r, h]], ['C', [k, h], [0, h - k], [0, h - r]], ['L', [0, r]], ['C', [0, k], [k, 0], [r, 0]], ['Z']], line: false };
    }
    case 'triangle': case 'flowChartExtract': { const x = w * a('adj', 50000); return { cmds: poly([[x, 0], [w, h], [0, h]]), line: false }; }
    case 'rtTriangle': return { cmds: poly([[0, 0], [w, h], [0, h]]), line: false };
    case 'diamond': case 'flowChartDecision': return { cmds: poly([[w / 2, 0], [w, h / 2], [w / 2, h], [0, h / 2]]), line: false };
    case 'parallelogram': case 'flowChartInputOutput': { const o = Math.min(w, ss * a('adj', 25000)); return { cmds: poly([[o, 0], [w, 0], [w - o, h], [0, h]]), line: false }; }
    case 'trapezoid': { const o = Math.min(w / 2, ss * a('adj', 25000)); return { cmds: poly([[o, 0], [w - o, 0], [w, h], [0, h]]), line: false }; }
    case 'pentagon': case 'homePlate': { const o = Math.min(w, ss * a('adj', 50000)); return { cmds: poly([[0, 0], [w - o, 0], [w, h / 2], [w - o, h], [0, h]]), line: false }; }
    case 'chevron': { const o = Math.min(w, ss * a('adj', 50000)); return { cmds: poly([[0, 0], [w - o, 0], [w, h / 2], [w - o, h], [0, h], [o, h / 2]]), line: false }; }
    case 'hexagon': { const o = Math.min(w / 2, ss * a('adj', 25000)); return { cmds: poly([[o, 0], [w - o, 0], [w, h / 2], [w - o, h], [o, h], [0, h / 2]]), line: false }; }
    case 'octagon': { const o = Math.min(w / 2, h / 2, ss * a('adj', 29289)); return { cmds: poly([[o, 0], [w - o, 0], [w, o], [w, h - o], [w - o, h], [o, h], [0, h - o], [0, o]]), line: false }; }
    case 'plus': case 'flowChartSummingJunction': { const o = ss * a('adj', 25000); return { cmds: poly([[o, 0], [w - o, 0], [w - o, o], [w, o], [w, h - o], [w - o, h - o], [w - o, h], [o, h], [o, h - o], [0, h - o], [0, o], [o, o]]), line: false }; }
    case 'rightArrow': case 'leftArrow': case 'upArrow': case 'downArrow': {
      const vert = name === 'upArrow' || name === 'downArrow';
      const L = vert ? h : w, T = vert ? w : h;
      const sh = T * a('adj1', 50000), hd = Math.min(L, ss * a('adj2', 50000));
      let pts: Pt[] = [[0, (T - sh) / 2], [L - hd, (T - sh) / 2], [L - hd, 0], [L, T / 2], [L - hd, T], [L - hd, (T + sh) / 2], [0, (T + sh) / 2]];
      if (name === 'leftArrow' || name === 'upArrow') pts = pts.map(([x, y]) => [L - x, y]);
      if (vert) pts = pts.map(([x, y]) => [y, x]);
      return { cmds: poly(pts), line: false };
    }
    case 'star5': {
      const pts: Pt[] = [];
      for (let i = 0; i < 10; i++) { const r = i % 2 ? 0.38 : 1, t = -Math.PI / 2 + (i * Math.PI) / 5; pts.push([w / 2 + (w / 2) * r * Math.cos(t), h / 2 + (h / 2) * r * Math.sin(t) * 1.05 + h * 0.03]); }
      return { cmds: poly(pts), line: false };
    }
    default: return { cmds: poly([[0, 0], [w, 0], [w, h], [0, h]]), line: false };
  }
}

/** Custom geometry paths (moveTo/lnTo/cubicBezTo/quadBezTo/close; arcs approximated by lines). */
function custom(geom: Element, w: number, h: number): Cmd[] {
  const out: Cmd[] = [];
  for (const p of all(geom, 'path')) {
    const pw = num(p, 'w', 0) || w * EMU, ph = num(p, 'h', 0) || h * EMU;
    const P = (pt: Element): Pt => [(num(pt, 'x') / pw) * w, (num(pt, 'y') / ph) * h];
    let cur: Pt = [0, 0];
    for (const s of kids(p)) {
      const pts = kids(s, 'pt').map(P);
      if (s.localName === 'moveTo' && pts[0]) out.push(['M', (cur = pts[0])]);
      else if (s.localName === 'lnTo' && pts[0]) out.push(['L', (cur = pts[0])]);
      else if (s.localName === 'cubicBezTo' && pts.length === 3) { out.push(['C', pts[0], pts[1], pts[2]]); cur = pts[2]; }
      else if (s.localName === 'quadBezTo' && pts.length === 2) {
        const [q, e] = pts;
        out.push(['C', [cur[0] + (2 / 3) * (q[0] - cur[0]), cur[1] + (2 / 3) * (q[1] - cur[1])], [e[0] + (2 / 3) * (q[0] - e[0]), e[1] + (2 / 3) * (q[1] - e[1])], e]); cur = e;
      } else if (s.localName === 'arcTo') {
        // Approximate: sweep the arc in 8 line steps from the current point.
        const wr = (num(s, 'wR') / pw) * w, hr = (num(s, 'hR') / ph) * h, st = (num(s, 'stAng') / 60000) * (Math.PI / 180), sw = (num(s, 'swAng') / 60000) * (Math.PI / 180);
        const cx = cur[0] - wr * Math.cos(st), cy = cur[1] - hr * Math.sin(st);
        for (let i = 1; i <= 8; i++) { const t = st + (sw * i) / 8; out.push(['L', (cur = [cx + wr * Math.cos(t), cy + hr * Math.sin(t)])]); }
      } else if (s.localName === 'close') out.push(['Z']);
    }
  }
  return out;
}

/** Apply flips and rotation (about the centre) and serialise to an SVG path (M/L/C/Z only). */
function pathStr(cmds: Cmd[], w: number, h: number, rot: number, flipH: boolean, flipV: boolean): string {
  const r = (rot * Math.PI) / 180, cs = Math.cos(r), sn = Math.sin(r);
  const T = ([x, y]: Pt): string => {
    if (flipH) x = w - x;
    if (flipV) y = h - y;
    const dx = x - w / 2, dy = y - h / 2;
    return `${(w / 2 + dx * cs - dy * sn).toFixed(2)} ${(h / 2 + dx * sn + dy * cs).toFixed(2)}`;
  };
  return cmds.map((c) => (c[0] === 'Z' ? 'Z' : c[0] === 'C' ? `C${T(c[1])} ${T(c[2])} ${T(c[3])}` : `${c[0]}${T(c[1])}`)).join('');
}

// ---------- Text ----------

const PH_MASTER: Record<string, string> = { ctrTitle: 'title', subTitle: 'body', obj: 'body', tbl: 'body', chart: 'body', dgm: 'body', media: 'body', clipArt: 'body', pic: 'body' };

/** Placeholder info of a shape. */
function phOf(sp: Element): { type: string; idx: string | null } | null {
  const ph = all(kid(sp, 'nvSpPr') ?? kid(sp, 'nvPicPr') ?? kid(sp, 'nvGraphicFramePr') ?? sp, 'ph')[0];
  return ph ? { type: attr(ph, 'type') ?? 'obj', idx: attr(ph, 'idx') } : null;
}

/** Find the matching placeholder shape in a layout or master. */
function findPh(part: Part | null, ph: { type: string; idx: string | null }, byTypeOnly: boolean): Element | null {
  if (!part) return null;
  const shapes = all(kid(part.doc, 'cSld/spTree'), 'sp');
  if (!byTypeOnly && ph.idx != null) { const m = shapes.find((s) => phOf(s)?.idx === ph.idx); if (m) return m; }
  const t = byTypeOnly ? PH_MASTER[ph.type] ?? ph.type : ph.type;
  return shapes.find((s) => { const p = phOf(s); return p && (byTypeOnly ? PH_MASTER[p.type] ?? p.type : p.type) === t; }) ?? null;
}

interface TextSources { lists: Element[]; own: number; fontRefColor: Color | null }   // lstStyle-like elements, highest priority first; the first `own` belong to the shape

function lvl(list: Element | null, n: number): Element | null { return list ? kid(list, `lvl${n + 1}pPr`) : null; }

function renderText(tx: Element, src: TextSources, c: Ctx, box: { w: number; h: number }): string {
  const bp = kid(tx, 'bodyPr');
  const ins = (k: string, d: number) => px(num(bp, k, d));
  const anchor = attr(bp, 'anchor') ?? 'auto';
  const auto = kid(bp, 'normAutofit');
  const fontScale = auto ? num(auto, 'fontScale', 100000) / 100000 : 1;
  const lnRed = auto ? num(auto, 'lnSpcReduction', 0) / 100000 : 0;
  const nowrap = attr(bp, 'wrap') === 'none';
  const counters: number[] = [];
  let html = '';
  for (const p of kids(tx, 'p')) {
    const pPr = kid(p, 'pPr');
    const level = num(pPr, 'lvl', 0);
    const chain = [pPr, ...src.lists.map((l) => lvl(l, level))].filter((x): x is Element => !!x);
    const inherited = new Set(src.lists.slice(src.own).map((l) => kid(lvl(l, level), 'defRPr')).filter(Boolean));
    const pa = (n: string) => { for (const e of chain) { const v = attr(e, n); if (v != null) return v; } return null; };
    const pk = (n: string) => { for (const e of chain) { const v = kid(e, n); if (v) return v; } return null; };
    const runs = kids(p).filter((r) => r.localName === 'r' || r.localName === 'br' || r.localName === 'fld');
    const rpr = (r: Element | null) => [r ? kid(r, 'rPr') : null, ...chain.map((e) => kid(e, 'defRPr'))].filter((x): x is Element => !!x);
    const ra = (rs: Element[], n: string) => { for (const e of rs) { const v = attr(e, n); if (v != null) return v; } return null; };
    const rk = (rs: Element[], n: string) => { for (const e of rs) { const v = kid(e, n); if (v) return v; } return null; };
    const fontCss = (rs: Element[]) => {
      const sz = (+(ra(rs, 'sz') ?? 1800) / 100) * fontScale;
      let face = attr(rk(rs, 'latin'), 'typeface') ?? '+mn-lt';
      if (face === '+mj-lt') face = c.fonts.major; else if (face === '+mn-lt') face = c.fonts.minor;
      const out = [`font-size:${sz.toFixed(2)}pt`, `font-family:${familyCss(classifyFont(face))}`];
      if (ra(rs, 'b') === '1') out.push('font-weight:700');
      if (ra(rs, 'i') === '1') out.push('font-style:italic');
      const u = ra(rs, 'u'), st = ra(rs, 'strike');
      const deco = [u && u !== 'none' ? 'underline' : '', st && st !== 'noStrike' ? 'line-through' : ''].filter(Boolean);
      if (deco.length) out.push(`text-decoration:${deco.join(' ')}`);
      // Run/own-list colours beat the shape style's fontRef, which beats layout/master/default styles.
      let fill: Color | null | undefined;
      for (const e of rs) {
        if (inherited.has(e) && src.fontRefColor) { fill = src.fontRefColor; break; }
        fill = fillOf(e, c);
        if (fill !== undefined) break;
      }
      const col = fill === undefined ? src.fontRefColor ?? { hex: c.theme[c.clrMap.tx1 ?? 'dk1'] ?? '000000', a: 1 } : fill;
      if (col) out.push(`color:${css(col)}`);
      const base = +(ra(rs, 'baseline') ?? 0);
      if (base) out.push(`vertical-align:${base > 0 ? 'super' : 'sub'}`, `font-size:${(sz * 0.65).toFixed(2)}pt`);
      const cap = ra(rs, 'cap');
      if (cap === 'all') out.push('text-transform:uppercase');
      const spc = ra(rs, 'spc');
      if (spc) out.push(`letter-spacing:${+spc / 100}pt`);
      return { css: out.join(';'), sz };
    };
    // Paragraph box
    const algn = pa('algn') ?? 'l';
    const marL = px(+(pa('marL') ?? 0)), indent = px(+(pa('indent') ?? 0));
    const pcss = [`margin:0`, `text-align:${({ ctr: 'center', r: 'right', just: 'justify', dist: 'justify' } as Record<string, string>)[algn] ?? 'left'}`, `padding-left:${marL}px`, `text-indent:${indent}px`];
    const first = rpr(runs.find((r) => r.localName === 'r') ?? null);
    const end = [kid(p, 'endParaRPr'), ...first].filter((x): x is Element => !!x);
    const f0 = fontCss(runs.length ? first : end);
    const ls = pk('lnSpc');
    if (ls) {
      const pct = kid(ls, 'spcPct'), pts = kid(ls, 'spcPts');
      if (pct) pcss.push(`line-height:${(1.2 * (num(pct, 'val') / 100000) * (1 - lnRed)).toFixed(3)}`);
      else if (pts) pcss.push(`line-height:${num(pts, 'val') / 100}pt`);
    } else pcss.push(`line-height:${(1.2 * (1 - lnRed)).toFixed(3)}`);
    const space = (e: Element | null, side: string) => {
      if (!e) return;
      const pts = kid(e, 'spcPts'), pct = kid(e, 'spcPct');
      if (pts) pcss.push(`margin-${side}:${num(pts, 'val') / 100}pt`);
      else if (pct) pcss.push(`margin-${side}:${((num(pct, 'val') / 100000) * f0.sz * 1.2).toFixed(2)}pt`);
    };
    space(pk('spcBef'), 'top');
    space(pk('spcAft'), 'bottom');
    pcss.push(f0.css.replace(/color:[^;]+;?/, ''));
    // Bullet
    let bullet = '';
    const hasText = runs.some((r) => r.localName !== 'br' && (kid(r, 't')?.textContent ?? '') !== '');
    if (hasText && !kid(pPr, 'buNone')) {
      const ch = pk('buChar'), an = pk('buAutoNum');
      const none = chain.find((e) => kid(e, 'buNone') || kid(e, 'buChar') || kid(e, 'buAutoNum'));
      if (none && !kid(none, 'buNone') && (ch || an)) {
        let text = '';
        while (counters.length <= level) counters.push(0);
        counters.length = level + 1;
        if (an && (!ch || chain.indexOf(an.parentElement!) <= chain.indexOf(ch.parentElement!))) {
          const n = (counters[level] = (counters[level] || num(an, 'startAt', 1) - 1) + 1);
          const t = attr(an, 'type') ?? 'arabicPeriod';
          const roman = (x: number) => { const v: [number, string][] = [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']]; let s = ''; for (const [k, r] of v) while (x >= k) { s += r; x -= k; } return s; };
          const alpha = (x: number) => String.fromCharCode(96 + (((x - 1) % 26) + 1));
          const core = /alpha/i.test(t) ? alpha(n) : /roman/i.test(t) ? roman(n) : String(n);
          const cased = /UcPeriod|UcParen|Uc/.test(t) ? core.toUpperCase() : core;
          text = /ParenBoth/.test(t) ? `(${cased})` : /ParenR/.test(t) ? `${cased})` : /Plain/.test(t) ? cased : `${cased}.`;
        } else text = attr(ch, 'char') ?? '•';
        const bf = attr(pk('buFont'), 'typeface');
        const bc = pk('buClr'), bs = pk('buSzPct');
        const bcol = bc ? color(bc, c) : null;
        const bstyle = [`display:inline-block`, `text-indent:0`, `min-width:${Math.max(0, -indent)}px`, `white-space:pre`];
        if (bf && !/^\+/.test(bf)) bstyle.push(`font-family:${familyCss(classifyFont(bf))}`);
        if (bcol) bstyle.push(`color:${css(bcol)}`);
        if (bs) bstyle.push(`font-size:${((num(bs, 'val') / 100000) * f0.sz).toFixed(2)}pt`);
        bullet = `<span style="${f0.css};${bstyle.join(';')}">${escapeHtml(text)}${indent >= 0 ? ' ' : ''}</span>`;
      }
    } else counters.length = Math.min(counters.length, level);
    let inner = '';
    for (const r of runs) {
      if (r.localName === 'br') { inner += '<br>'; continue; }
      let t = kid(r, 't')?.textContent ?? '';
      if (r.localName === 'fld' && /slidenum/i.test(attr(r, 'type') ?? '')) t = String(c.slideNo);
      if (!t) continue;
      const fcss = fontCss(rpr(r));
      inner += `<span style="${fcss.css}">${escapeHtml(t)}</span>`;
    }
    if (!inner) inner = `<span style="${f0.css}">\u200b</span>`;
    html += `<p style="${pcss.join(';')}">${bullet}${inner}</p>`;
  }
  const just = anchor === 'ctr' ? 'center' : anchor === 'b' ? 'flex-end' : 'flex-start';
  return `<div style="position:absolute;inset:0;display:flex;flex-direction:column;justify-content:${just};padding:${ins('tIns', 45720)}px ${ins('rIns', 91440)}px ${ins('bIns', 45720)}px ${ins('lIns', 91440)}px;box-sizing:border-box;white-space:${nowrap ? 'nowrap' : 'normal'};overflow-wrap:break-word;width:${box.w}px;height:${box.h}px">${html}</div>`;
}

// ---------- Shapes ----------

function xfrmOf(el: Element | null): { x: number; y: number; w: number; h: number; rot: number; flipH: boolean; flipV: boolean } | null {
  if (!el) return null;
  const off = kid(el, 'off'), ext = kid(el, 'ext');
  if (!off || !ext) return null;
  return { x: num(off, 'x'), y: num(off, 'y'), w: num(ext, 'cx'), h: num(ext, 'cy'), rot: num(el, 'rot') / 60000, flipH: attr(el, 'flipH') === '1', flipV: attr(el, 'flipV') === '1' };
}

function imageUrl(c: Ctx, part: Part, rid: string | null): string | null {
  if (!rid) return null;
  const rel = part.rels.get(rid);
  if (!rel || rel.external) return null;
  let u = c.urls.get(rel.target);
  if (!u) {
    const bytes = c.pkg.files[rel.target];
    const ext = rel.target.split('.').pop()!.toLowerCase();
    if (!bytes || !MIME[ext] || ext === 'tif' || ext === 'tiff') return null;
    u = URL.createObjectURL(new Blob([bytes as BlobPart], { type: MIME[ext] }));
    c.urls.set(rel.target, u);
  }
  return u;
}

/** Render the shapes of an spTree into absolutely positioned HTML. */
function renderTree(tree: Element, part: Part, c: Ctx, tf: Tf, skipPh: boolean): string {
  let out = '';
  for (const el of kids(tree)) {
    const hidden = all(el, 'cNvPr')[0];
    if (hidden && attr(hidden, 'hidden') === '1') continue;
    const ph = phOf(el);
    if (skipPh && ph) continue;
    try { out += renderShape(el, part, c, tf, ph); } catch { /* one odd shape shouldn't sink the slide */ }
  }
  return out;
}

function renderShape(el: Element, part: Part, c: Ctx, tf: Tf, ph: { type: string; idx: string | null } | null): string {
  const name = el.localName;
  if (name === 'grpSp') {
    const x = xfrmOf(kid(el, 'grpSpPr/xfrm'));
    if (!x) return renderTree(el, part, c, tf, false);
    const chOff = kid(el, 'grpSpPr/xfrm/chOff'), chExt = kid(el, 'grpSpPr/xfrm/chExt');
    const cw = num(chExt, 'cx', x.w) || 1, ch = num(chExt, 'cy', x.h) || 1;
    const sx = (x.w / cw) * tf.sx, sy = (x.h / ch) * tf.sy;
    return renderTree(el, part, c, { ox: tf.ox + x.x * tf.sx - num(chOff, 'x') * sx, oy: tf.oy + x.y * tf.sy - num(chOff, 'y') * sy, sx, sy }, false);
  }
  if (name === 'AlternateContent') { const ch = kid(el, 'Choice') ?? kid(el, 'Fallback'); return ch ? renderTree(ch, part, c, tf, false) : ''; }
  if (!['sp', 'pic', 'cxnSp', 'graphicFrame'].includes(name)) return '';
  // Geometry, inheriting from layout/master placeholders.
  const lph = ph && part === c.slide ? findPh(c.layout, ph, false) : null;
  const mph = ph ? findPh(c.master, ph, true) : null;
  const spPr = kid(el, 'spPr');
  const x = xfrmOf(name === 'graphicFrame' ? kid(el, 'xfrm') : kid(spPr, 'xfrm')) ?? xfrmOf(kid(lph, 'spPr/xfrm')) ?? xfrmOf(kid(mph, 'spPr/xfrm'));
  if (!x) return '';
  const L = px(tf.ox + x.x * tf.sx), T = px(tf.oy + x.y * tf.sy), W = px(x.w * tf.sx), H = px(x.h * tf.sy);
  const pos = `position:absolute;left:${L.toFixed(2)}px;top:${T.toFixed(2)}px;width:${W.toFixed(2)}px;height:${H.toFixed(2)}px`;
  const style = kid(el, 'style');

  if (name === 'pic') {
    const blip = all(kid(el, 'blipFill'), 'blip')[0];
    const url = imageUrl(c, part, blip?.getAttribute('r:embed') ?? attr(blip, 'embed'));
    if (!url) return '';
    const sr = kid(kid(el, 'blipFill'), 'srcRect');
    const l = num(sr, 'l') / 100000, t = num(sr, 't') / 100000, r = num(sr, 'r') / 100000, b = num(sr, 'b') / 100000;
    const iw = W / Math.max(0.01, 1 - l - r), ih = H / Math.max(0.01, 1 - t - b);
    const flip = x.flipH || x.flipV ? `transform:scale(${x.flipH ? -1 : 1},${x.flipV ? -1 : 1});` : '';
    return `<div style="${pos};overflow:hidden"><img src="${url}" style="position:absolute;left:${(-l * iw).toFixed(2)}px;top:${(-t * ih).toFixed(2)}px;width:${iw.toFixed(2)}px;height:${ih.toFixed(2)}px;${flip}"></div>`;
  }
  if (name === 'graphicFrame') {
    const tbl = all(el, 'tbl')[0];
    return tbl ? `<div style="${pos}">${renderTable(tbl, c)}</div>` : '';
  }

  // Fill & outline
  const inhSpPr = [spPr, kid(lph, 'spPr'), kid(mph, 'spPr')];
  let fill: Color | null | undefined;
  for (const s of inhSpPr) { fill = fillOf(s, c); if (fill !== undefined) break; }
  if (fill === undefined) {
    const fr = kid(style, 'fillRef');
    fill = fr && num(fr, 'idx') > 0 ? color(fr, c) : null;
  }
  const blipFill = kid(spPr, 'blipFill');
  const ln = kid(spPr, 'ln');
  let stroke: Color | null = null, sw = 0, dash: string | null = null;
  const lnRef = kid(style, 'lnRef');
  if (ln && kid(ln, 'noFill')) stroke = null;
  else {
    const lf = ln ? fillOf(ln, c) : undefined;
    stroke = lf !== undefined ? lf : lnRef && num(lnRef, 'idx') > 0 ? color(lnRef, c) : null;
    const themeW = lnRef && num(lnRef, 'idx') > 0 ? num(c.lnStyles[num(lnRef, 'idx') - 1], 'w', 9525) : 9525;
    sw = px(ln && attr(ln, 'w') ? num(ln, 'w') : themeW);
    const pd = attr(kid(ln, 'prstDash'), 'val');
    if (pd && pd !== 'solid') dash = pd.includes('dot') && !pd.includes('Dash') ? `${sw},${sw * 2}` : `${sw * 4},${sw * 3}`;
  }
  const geom = kid(spPr, 'prstGeom') ?? kid(kid(lph, 'spPr'), 'prstGeom'), cg = kid(spPr, 'custGeom');
  const adj: Record<string, number> = {};
  for (const gd of all(kid(geom, 'avLst'), 'gd')) { const m = /val\s+(-?\d+)/.exec(attr(gd, 'fmla') ?? ''); if (m) adj[attr(gd, 'name') ?? ''] = +m[1]; }
  const isLine = name === 'cxnSp' || (geom && /^(line|straightConnector1|bentConnector\d|curvedConnector\d)$/.test(attr(geom, 'prst') ?? ''));
  let shape = '';
  if (fill || stroke || blipFill) {
    const g = cg ? { cmds: custom(cg, W, H), line: false } : preset(attr(geom, 'prst') ?? 'rect', W, H, adj);
    const d = pathStr(g.cmds, W, H, x.rot, x.flipH, x.flipV);
    const f = g.line || isLine ? null : fill;
    if (f || stroke) shape = `<div style="${pos}" data-pp-d="${d}"${f ? ` data-pp-fill="#${f.hex}"` : ''}${stroke && sw > 0 ? ` data-pp-stroke="#${stroke.hex}" data-pp-sw="${sw.toFixed(2)}"` : ''}${dash ? ` data-pp-dash="${dash}"` : ''} data-pp-alpha="${(f?.a ?? stroke?.a ?? 1).toFixed(3)}"></div>`;
    if (blipFill) {
      const url = imageUrl(c, part, all(blipFill, 'blip')[0]?.getAttribute('r:embed') ?? null);
      if (url) shape = `<div style="${pos};overflow:hidden"><img src="${url}" style="width:100%;height:100%"></div>` + shape;
    }
  }
  // Text
  const tx = kid(el, 'txBody');
  let text = '';
  if (tx && all(tx, 't').some((t) => t.textContent)) {
    const masterStyles = kid(c.master?.doc, 'txStyles');
    const kind = ph ? (/title/i.test(ph.type) ? 'titleStyle' : 'bodyStyle') : 'otherStyle';
    const own = kid(tx, 'lstStyle') ? 1 : 0;
    const lists = [kid(tx, 'lstStyle'), kid(lph, 'txBody/lstStyle'), kid(mph, 'txBody/lstStyle'), ph ? kid(masterStyles, kind) : null, c.defaultText, ph ? null : kid(masterStyles, 'otherStyle')].filter((e): e is Element => !!e);
    const fr = kid(style, 'fontRef');
    // bodyPr insets/anchor inherit from placeholders too.
    const bp = kid(tx, 'bodyPr'), lbp = kid(lph, 'txBody/bodyPr'), mbp = kid(mph, 'txBody/bodyPr');
    if (bp) for (const k of ['anchor', 'lIns', 'tIns', 'rIns', 'bIns', 'wrap']) if (!bp.hasAttribute(k)) { const v = attr(lbp, k) ?? attr(mbp, k); if (v != null) bp.setAttribute(k, v); }
    text = `<div style="${pos}">${renderText(tx, { lists, own, fontRefColor: fr ? color(fr, c) : null }, c, { w: W, h: H })}</div>`;
  }
  return shape + text;
}

function renderTable(tbl: Element, c: Ctx): string {
  const cols = all(kid(tbl, 'tblGrid'), 'gridCol').map((g) => px(num(g, 'w')));
  const tp = kid(tbl, 'tblPr');
  const styled = !!kid(tp, 'tableStyleId');
  const firstRow = attr(tp, 'firstRow') === '1', band = attr(tp, 'bandRow') === '1';
  const accent = c.theme.accent1 ?? '4472c4';
  let h = `<table style="border-collapse:collapse;table-layout:fixed;width:${cols.reduce((a, b) => a + b, 0)}px"><colgroup>${cols.map((w) => `<col style="width:${w}px">`).join('')}</colgroup>`;
  kids(tbl, 'tr').forEach((tr, ri) => {
    h += `<tr style="height:${px(num(tr, 'h'))}px">`;
    for (const tc of kids(tr, 'tc')) {
      if (attr(tc, 'hMerge') === '1' || attr(tc, 'vMerge') === '1') continue;
      const pr = kid(tc, 'tcPr');
      const cs: string[] = ['position:relative', `vertical-align:${({ ctr: 'middle', b: 'bottom' } as Record<string, string>)[attr(pr, 'anchor') ?? ''] ?? 'top'}`];
      let fill = fillOf(pr, c);
      let txtColor: Color | null = null;
      if (fill === undefined && styled) {
        if (firstRow && ri === 0) { fill = { hex: accent, a: 1 }; txtColor = { hex: 'ffffff', a: 1 }; }
        else if (band) fill = { hex: mix(accent, 'ffffff', (ri - (firstRow ? 1 : 0)) % 2 ? 0.9 : 0.8), a: 1 };
      }
      if (fill) cs.push(`background:${css(fill)}`);
      for (const [k, side] of [['lnL', 'left'], ['lnR', 'right'], ['lnT', 'top'], ['lnB', 'bottom']] as const) {
        const l = kid(pr, k);
        const col = l ? fillOf(l, c) : styled ? { hex: 'ffffff', a: 1 } : undefined;
        if (col) cs.push(`border-${side}:${Math.max(1, px(num(l, 'w', 12700))).toFixed(2)}px solid ${css(col)}`);
      }
      cs.push(`padding:${px(num(pr, 'marT', 45720))}px ${px(num(pr, 'marR', 91440))}px ${px(num(pr, 'marB', 45720))}px ${px(num(pr, 'marL', 91440))}px`);
      const span = `${num(tc, 'gridSpan', 1) > 1 ? ` colspan="${num(tc, 'gridSpan')}"` : ''}${num(tc, 'rowSpan', 1) > 1 ? ` rowspan="${num(tc, 'rowSpan')}"` : ''}`;
      const tx = kid(tc, 'txBody');
      const inner = tx ? renderText(tx, { lists: [kid(tx, 'lstStyle'), c.defaultText].filter((e): e is Element => !!e), own: kid(tx, 'lstStyle') ? 1 : 0, fontRefColor: txtColor }, c, { w: 0, h: 0 })
        .replace(/^<div style="[^"]*">/, '<div>') : '';
      h += `<td${span} style="${cs.join(';')}">${firstRow && ri === 0 && styled ? inner.replace(/<span style="/g, '<span style="font-weight:700;') : inner}</td>`;
    }
    h += '</tr>';
  });
  return h + '</table>';
}

function background(parts: (Part | null)[], c: Ctx): string {
  for (const p of parts) {
    const bg = kid(p?.doc, 'cSld/bg');
    if (!bg) continue;
    const pr = kid(bg, 'bgPr'), ref = kid(bg, 'bgRef');
    if (pr) {
      const blip = all(kid(pr, 'blipFill'), 'blip')[0];
      if (blip && p) {
        const url = imageUrl(c, p, blip.getAttribute('r:embed'));
        const f = fillOf(pr, c);
        return `${f ? `background:${css(f)};` : ''}" data-bgimg="${url ?? ''}`;
      }
      const f = fillOf(pr, c);
      if (f !== undefined) return f ? `background:${css(f)}` : '';
    }
    if (ref) { const col = color(ref, c); if (col) return `background:${css(col)}`; }
  }
  return `background:#${c.theme[c.clrMap.bg1 ?? 'lt1'] ?? 'ffffff'}`;
}

export async function pptxToPdf(file: Blob, o: ConvertOptions = {}): Promise<Uint8Array> {
  o.onProgress?.('Reading presentation…');
  const pkg = await openPkg(file, '.pptx');
  const pres = pkg.xml('ppt/presentation.xml')?.documentElement;
  if (!pres) throw new Error('This file is not a PowerPoint .pptx presentation.');
  const sz = kid(pres, 'sldSz');
  const SW = px(num(sz, 'cx', 12192000)), SH = px(num(sz, 'cy', 6858000));
  const presRels = pkg.rels('ppt/presentation.xml');
  const part = (path: string): Part | null => { const d = pkg.xml(path)?.documentElement; return d ? { path, doc: d, rels: pkg.rels(path) } : null; };
  const relOf = (p: Part | null, type: string) => (p ? [...p.rels.values()].find((r) => r.type === type)?.target ?? null : null);
  const title = o.title ?? (/<dc:title>([^<]+)<\/dc:title>/.exec(pkg.text('docProps/core.xml') ?? '')?.[1] || baseName(file) || 'Presentation');
  const urls = new Map<string, string>();
  const slides: string[] = [];
  const ids = all(kid(pres, 'sldIdLst'), 'sldId');
  let n = 0;
  for (const sid of ids) {
    const rel = presRels.get(sid.getAttribute('r:id') ?? '');
    const slide = rel ? part(rel.target) : null;
    if (!slide) continue;
    n++;
    if (attr(slide.doc, 'show') === '0' && !o.includeHiddenSlides) continue;
    o.onProgress?.(`Reading slide ${n} of ${ids.length}…`);
    const lp = relOf(slide, 'slideLayout'), layout = lp ? part(lp) : null;
    const mp = relOf(layout, 'slideMaster'), master = mp ? part(mp) : null;
    const tp = relOf(master, 'theme'), theme = tp ? pkg.xml(tp) : null;
    const clrMap: Record<string, string> = {};
    const cm = kid(master?.doc, 'clrMap');
    for (const a of Array.from(cm?.attributes ?? [])) clrMap[a.localName] = a.value;
    for (const p of [layout, slide]) { const ov = kid(kid(p?.doc, 'clrMapOvr'), 'overrideClrMapping'); if (ov) for (const a of Array.from(ov.attributes)) clrMap[a.localName] = a.value; }
    if (!clrMap.tx1) Object.assign(clrMap, { bg1: 'lt1', tx1: 'dk1', bg2: 'lt2', tx2: 'dk2' });
    const c: Ctx = {
      pkg, theme: themeColors(theme), clrMap, fonts: themeFonts(theme), slide, layout, master, defaultText: kid(pres, 'defaultTextStyle'), urls, slideNo: n,
      lnStyles: all(all(theme, 'lnStyleLst')[0], 'ln'),
    };
    const tf: Tf = { ox: 0, oy: 0, sx: 1, sy: 1 };
    const showMaster = attr(slide.doc, 'showMasterSp') !== '0';
    let inner = '';
    if (showMaster && attr(layout?.doc, 'showMasterSp') !== '0' && master) inner += renderTree(kid(master.doc, 'cSld/spTree')!, master, c, tf, true);
    if (showMaster && layout) inner += renderTree(kid(layout.doc, 'cSld/spTree')!, layout, c, tf, true);
    inner += renderTree(kid(slide.doc, 'cSld/spTree')!, slide, c, tf, false);
    const bg = background([slide, layout, master], c);
    const bgImg = /data-bgimg="([^"]*)"/.exec(bg)?.[1];
    slides.push(`<div class="pp-slide" style="position:relative;overflow:hidden;width:${SW}px;height:${SH}px;margin-bottom:40px;${bg.replace(/" data-bgimg=.*$/, '')}">` +
      (bgImg ? `<img src="${bgImg}" style="position:absolute;left:0;top:0;width:100%;height:100%">` : '') + inner + '</div>');
  }
  if (!slides.length) throw new Error('This presentation has no visible slides.');
  o.onProgress?.('Laying out slides…');
  const f = await openFrame(slides.join(''), SW + 40);
  try {
    await prepare(f);
    const flows: FlowSpec[] = Array.from(f.doc.querySelectorAll<HTMLElement>('.pp-slide')).map((el) => {
      const r = el.getBoundingClientRect();
      return { root: el, pageW: SW, pageH: SH, originX: r.left, bodyTop: r.top, dstTop: 0, dstBottom: SH, scale: PX, paginate: false };
    });
    return await flowsToPdf(f, flows, { title, onProgress: o.onProgress });
  } finally {
    f.destroy();
    for (const u of urls.values()) URL.revokeObjectURL(u);
  }
}
