// "New notebook" dialog: pick a paper (with live previews), size and orientation, and a name.
import { h, modal } from './ui';
import { PAPERS, SIZES, drawPaper, type PaperId, type SizeId } from './paper';

export interface NotebookChoice { name: string; paper: PaperId; size: SizeId; landscape: boolean }

const PREF = 'pp-notebook-prefs';
const prefs = (): Omit<NotebookChoice, 'name'> => {
  try { return { paper: 'college', size: navigator.language === 'en-US' ? 'letter' : 'a4', landscape: false, ...JSON.parse(localStorage.getItem(PREF) ?? '{}') }; }
  catch { return { paper: 'college', size: 'a4', landscape: false }; }
};

/** A small canvas showing a paper. */
export function paperThumb(p: PaperId, w: number, h: number, cssWidth: number): HTMLCanvasElement {
  const dpr = Math.min(2, devicePixelRatio || 1);
  const c = document.createElement('canvas');
  const scale = (cssWidth * dpr) / w;
  c.width = Math.round(w * scale); c.height = Math.round(h * scale);
  c.style.width = `${cssWidth}px`; c.style.aspectRatio = `${w} / ${h}`;
  drawPaper(c.getContext('2d')!, p, w, h, scale);
  return c;
}

export function newNotebookDialog(create: (c: NotebookChoice) => Promise<void>) {
  const st = prefs();
  const date = new Date().toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  const name = h('input', { type: 'text', value: `Notebook ${date}`, 'aria-label': 'Notebook name', maxlength: '80' }) as HTMLInputElement;
  const grid = h('div', { class: 'paper-grid', role: 'radiogroup', 'aria-label': 'Paper' });
  const sizeSeg = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Page size' });
  const orientSeg = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Orientation' });

  const dims = () => { const s = SIZES[st.size]; return st.landscape ? { w: s.h, h: s.w } : { w: s.w, h: s.h }; };
  const draw = () => {
    grid.replaceChildren(...PAPERS.map((p) => {
      const { w, h: ht } = dims();
      const b = h('button', { type: 'button', class: `paper-opt ${st.paper === p.id ? 'active' : ''}`, role: 'radio', 'aria-checked': String(st.paper === p.id), title: p.hint, onclick: () => { st.paper = p.id; draw(); } },
        paperThumb(p.id, w, ht, st.landscape ? 104 : 74), h('span', null, p.label));
      b.addEventListener('dblclick', () => go.click());
      return b;
    }));
    const seg = (el: HTMLElement, opts: [string, boolean, () => void][]) =>
      el.replaceChildren(...opts.map(([label, on, fn]) => h('button', { type: 'button', class: on ? 'active' : '', role: 'radio', 'aria-checked': String(on), onclick: () => { fn(); draw(); } }, label)));
    seg(sizeSeg, (Object.keys(SIZES) as SizeId[]).map((k) => [SIZES[k].label, st.size === k, () => { st.size = k; }]));
    seg(orientSeg, [['Portrait', !st.landscape, () => { st.landscape = false; }], ['Landscape', st.landscape, () => { st.landscape = true; }]]);
  };
  const go = h('button', { class: 'primary', type: 'button' }, 'Create notebook') as HTMLButtonElement;
  go.addEventListener('click', async () => {
    go.disabled = true;
    localStorage.setItem(PREF, JSON.stringify(st));
    try { await create({ ...st, name: name.value.trim() || `Notebook ${date}` }); dlg.close(); }
    finally { go.disabled = false; }
  });
  name.addEventListener('keydown', (e) => { if (e.key === 'Enter') go.click(); });
  draw();
  const dlg = modal('New notebook', h('div', { class: 'tool-dlg notebook-dlg' },
    h('label', { class: 'field' }, h('span', null, 'Name'), name),
    h('h3', null, 'Paper'), grid,
    h('div', { class: 'row nb-opts' }, sizeSeg, orientSeg),
    h('p', { class: 'muted small' }, 'Write with the pen (a stylus is pressure-sensitive) and add pages as you go. The lines are part of the PDF, so they print and export.'),
    h('div', { class: 'row end' }, go)), { wide: true });
  setTimeout(() => name.select(), 30);
}
