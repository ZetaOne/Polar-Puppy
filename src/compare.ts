// Compare two PDFs page by page: word-level text diff plus a pixel diff of the rendered pages.
import type { PdfDocumentObject } from '@embedpdf/models';
import type { Engine } from './engine';
import { btn, clear, h } from './ui';

type Op = { t: 'same' | 'del' | 'ins'; s: string };

/** Word diff (LCS). Falls back to a line diff for very long pages. */
export function diffWords(a: string, b: string): Op[] {
  const A = a.split(/(\s+)/).filter((x) => x.trim());
  const B = b.split(/(\s+)/).filter((x) => x.trim());
  if ((A.length + 1) * (B.length + 1) > 4_000_000) return diffTokens(a.split('\n'), b.split('\n'), '\n');
  return diffTokens(A, B, ' ');
}

function diffTokens(A: string[], B: string[], sep: string): Op[] {
  const n = A.length, m = B.length, W = m + 1;
  const L = new Uint32Array((n + 1) * W);
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
    L[i * W + j] = A[i] === B[j] ? L[(i + 1) * W + j + 1] + 1 : Math.max(L[(i + 1) * W + j], L[i * W + j + 1]);
  }
  const out: Op[] = [];
  const push = (t: Op['t'], s: string) => { const l = out[out.length - 1]; if (l && l.t === t) l.s += sep + s; else out.push({ t, s }); };
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) { push('same', A[i]); i++; j++; }
    else if (L[(i + 1) * W + j] >= L[i * W + j + 1]) push('del', A[i++]);
    else push('ins', B[j++]);
  }
  while (i < n) push('del', A[i++]);
  while (j < m) push('ins', B[j++]);
  return out;
}

async function pageText(engine: Engine, doc: PdfDocumentObject, i: number): Promise<string> {
  const p = doc.pages[i];
  if (!p) return '';
  const r = await engine.getPageTextRuns(doc, p).toPromise().catch(() => ({ runs: [] }));
  return r.runs.map((x) => x.text).join('').replace(/\r\n?/g, '\n');
}

async function bitmap(engine: Engine, doc: PdfDocumentObject, i: number, scale: number): Promise<ImageBitmap | null> {
  const p = doc.pages[i];
  if (!p) return null;
  const blob = await engine.renderPage(doc, p, { scaleFactor: scale, dpr: 1, imageType: 'image/png', withAnnotations: true }).toPromise();
  return createImageBitmap(blob);
}

export async function openCompare(engine: Engine, a: { name: string; doc: PdfDocumentObject }, b: { name: string; doc: PdfDocumentObject }, onClose: () => void) {
  const n = Math.max(a.doc.pageCount, b.doc.pageCount);
  const status = h('span', { class: 'muted' }, 'Comparing text…');
  const pageSel = h('select', { 'aria-label': 'Page' }) as HTMLSelectElement;
  const onlyChanged = h('input', { type: 'checkbox' }) as HTMLInputElement;
  const body = h('div', { class: 'cmp-body' });
  const root = h('div', { class: 'cmp' },
    h('header', { class: 'cmp-top' },
      h('strong', null, 'Compare'), h('span', { class: 'cmp-names' }, h('span', { class: 'a' }, a.name), ' → ', h('span', { class: 'b' }, b.name)),
      h('span', { class: 'grow' }),
      btn('left', 'Previous changed page', () => step(-1)), pageSel, btn('right', 'Next changed page', () => step(1)),
      h('label', { class: 'opt' }, onlyChanged, 'Only changed pages'), status,
      btn('x', 'Close (Esc)', close)),
    body);
  document.body.append(root);
  document.body.classList.add('comparing');
  const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
  addEventListener('keydown', onKey, true);
  function close() { removeEventListener('keydown', onKey, true); root.remove(); document.body.classList.remove('comparing'); onClose(); }

  // Text diff for every page up front (cheap), visual diff on demand.
  const diffs: { ops: Op[]; changes: number; missing?: 'a' | 'b' }[] = [];
  for (let i = 0; i < n; i++) {
    const [ta, tb] = await Promise.all([pageText(engine, a.doc, i), pageText(engine, b.doc, i)]);
    const ops = diffWords(ta, tb);
    diffs.push({ ops, changes: ops.filter((o) => o.t !== 'same').length, missing: i >= a.doc.pageCount ? 'a' : i >= b.doc.pageCount ? 'b' : undefined });
    if (!root.isConnected) return;
  }
  const changed = diffs.map((d, i) => (d.changes || d.missing ? i : -1)).filter((i) => i >= 0);
  status.textContent = changed.length ? `${changed.length} of ${n} pages with text changes` : 'No text differences';
  const fillSel = () => {
    clear(pageSel);
    const idx = onlyChanged.checked ? changed : diffs.map((_, i) => i);
    for (const i of idx) pageSel.append(h('option', { value: String(i) }, `Page ${i + 1}${diffs[i].missing ? ' (only in one)' : diffs[i].changes ? ` · ${diffs[i].changes} changes` : ''}`));
  };
  onlyChanged.addEventListener('change', () => { fillSel(); if (pageSel.value) show(Number(pageSel.value)); });
  pageSel.addEventListener('change', () => show(Number(pageSel.value)));
  function step(d: number) {
    const cur = Number(pageSel.value || 0);
    const list = changed.length ? changed : diffs.map((_, i) => i);
    const next = d > 0 ? list.find((i) => i > cur) : [...list].reverse().find((i) => i < cur);
    if (next != null) { if (![...pageSel.options].some((o) => o.value === String(next))) { onlyChanged.checked = false; fillSel(); } pageSel.value = String(next); show(next); }
  }
  fillSel();

  let seq = 0;
  async function show(i: number) {
    const my = ++seq;
    clear(body);
    const ca = h('canvas', { class: 'cmp-canvas' }), cb = h('canvas', { class: 'cmp-canvas' });
    const legend = h('p', { class: 'muted small' }, 'Rendering…');
    const textDiff = h('div', { class: 'cmp-text' }, ...diffs[i].ops.map((o) =>
      o.t === 'same' ? document.createTextNode(o.s + ' ') : h(o.t === 'del' ? 'del' : 'ins', null, o.s + ' ')));
    if (!diffs[i].changes) textDiff.prepend(h('p', { class: 'muted' }, 'Text is identical on this page.'));
    body.append(
      h('div', { class: 'cmp-pages' },
        h('figure', null, h('figcaption', null, a.name), ca),
        h('figure', null, h('figcaption', null, `${b.name} · changes tinted red`), cb)),
      legend,
      h('h3', null, 'Text changes'), textDiff);
    const scale = Math.min(1.4, (innerWidth / 2 - 60) / Math.max(a.doc.pages[i]?.size.width ?? 600, b.doc.pages[i]?.size.width ?? 600));
    const [ia, ib] = await Promise.all([bitmap(engine, a.doc, i, scale), bitmap(engine, b.doc, i, scale)]);
    if (my !== seq) return;
    const draw = (c: HTMLCanvasElement, im: ImageBitmap | null) => {
      c.width = im?.width ?? 200; c.height = im?.height ?? 260;
      const x = c.getContext('2d')!;
      if (im) x.drawImage(im, 0, 0); else { x.fillStyle = '#8884'; x.fillRect(0, 0, c.width, c.height); x.fillStyle = '#888'; x.fillText('(no page)', 20, 30); }
    };
    draw(ca, ia); draw(cb, ib);
    if (ia && ib) {
      const w = Math.min(ia.width, ib.width), hh = Math.min(ia.height, ib.height);
      const da = ca.getContext('2d')!.getImageData(0, 0, w, hh), db = cb.getContext('2d')!.getImageData(0, 0, w, hh);
      let diffPx = 0;
      const out = db;
      for (let p = 0; p < da.data.length; p += 4) {
        const d = Math.abs(da.data[p] - db.data[p]) + Math.abs(da.data[p + 1] - db.data[p + 1]) + Math.abs(da.data[p + 2] - db.data[p + 2]);
        if (d > 60) { diffPx++; out.data[p] = 0.35 * db.data[p] + 0.65 * 235; out.data[p + 1] = 0.35 * db.data[p + 1] + 0.65 * 40; out.data[p + 2] = 0.35 * db.data[p + 2] + 0.65 * 50; }
      }
      cb.getContext('2d')!.putImageData(out, 0, 0);
      const pct = (diffPx / (w * hh)) * 100;
      legend.textContent = diffPx ? `${pct < 0.01 ? '<0.01' : pct.toFixed(2)}% of the page looks different.` : 'The pages look identical.';
      if (ia.width !== ib.width || ia.height !== ib.height) legend.textContent += ' Page sizes differ.';
    } else legend.textContent = 'This page exists in only one of the files.';
  }
  const first = changed[0] ?? 0;
  pageSel.value = String(first);
  show(first);
}
