// Signatures (draw / type / upload), stamps and picture insertion. Everything becomes a PNG data URL
// that the image tool places on the page.
import { idb } from './idb';
import { btn, clear, h, modal, toast } from './ui';

export interface PlacedImage { url: string; w: number; h: number; kind: 'signature' | 'stamp' | 'image' }

const MAX_SIGS = 8;

/** Trim transparent / white borders and return a PNG data URL with its natural size in points. */
function trimCanvas(c: HTMLCanvasElement, whiteIsEmpty = false): { url: string; w: number; h: number } | null {
  const ctx = c.getContext('2d')!;
  const { data, width, height } = ctx.getImageData(0, 0, c.width, c.height);
  let x0 = width, y0 = height, x1 = -1, y1 = -1;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = (y * width + x) * 4;
    const empty = data[i + 3] < 10 || (whiteIsEmpty && data[i] > 245 && data[i + 1] > 245 && data[i + 2] > 245);
    if (!empty) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  if (x1 < 0) return null;
  const pad = 4;
  x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad); x1 = Math.min(width - 1, x1 + pad); y1 = Math.min(height - 1, y1 + pad);
  const out = document.createElement('canvas');
  out.width = x1 - x0 + 1; out.height = y1 - y0 + 1;
  out.getContext('2d')!.drawImage(c, x0, y0, out.width, out.height, 0, 0, out.width, out.height);
  return { url: out.toDataURL('image/png'), w: out.width, h: out.height };
}

/** Fit to a target width in points. */
const fit = (img: { url: string; w: number; h: number }, targetW: number) => ({ url: img.url, w: targetW, h: (img.h / img.w) * targetW });

export async function fileToImage(file: File, maxPx = 2000): Promise<{ url: string; w: number; h: number }> {
  const bmp = await createImageBitmap(file);
  const k = Math.min(1, maxPx / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
  c.getContext('2d')!.drawImage(bmp, 0, 0, c.width, c.height);
  return { url: c.toDataURL('image/png'), w: c.width, h: c.height };
}

export function pickImageFile(): Promise<File | null> {
  return new Promise((res) => {
    const inp = h('input', { type: 'file', accept: 'image/*' }) as HTMLInputElement;
    inp.onchange = () => res(inp.files?.[0] ?? null);
    inp.oncancel = () => res(null);
    inp.click();
  });
}

export async function pickPicture(): Promise<PlacedImage | null> {
  const f = await pickImageFile();
  if (!f) return null;
  try {
    const img = await fileToImage(f);
    const w = Math.min(300, img.w * 0.75);
    return { ...fit(img, w), kind: 'image' };
  } catch { toast('Could not read that image.', 'error'); return null; }
}

// ---------- Signatures ----------

export function signatureDialog(): Promise<PlacedImage | null> {
  return new Promise(async (resolve) => {
    let done = false;
    const finish = (v: PlacedImage | null) => { if (!done) { done = true; resolve(v); dlg.close(); } };
    const saved = (await idb.get<string[]>('kv', 'signatures')) ?? [];
    const useSaved = async (url: string) => {
      const im = new Image(); im.src = url; await im.decode();
      finish({ ...fit({ url, w: im.naturalWidth, h: im.naturalHeight }, 150), kind: 'signature' });
    };
    const remember = h('input', { type: 'checkbox', checked: true }) as HTMLInputElement;
    const accept = async (img: { url: string; w: number; h: number } | null) => {
      if (!img) { toast('Nothing to use yet.', 'warn'); return; }
      if (remember.checked) await idb.set('kv', 'signatures', [img.url, ...saved.filter((s) => s !== img.url)].slice(0, MAX_SIGS));
      finish({ ...fit(img, 150), kind: 'signature' });
    };

    // Draw
    const pad = h('canvas', { class: 'sig-pad', width: 560, height: 180 }) as HTMLCanvasElement;
    const pctx = pad.getContext('2d')!;
    let ink = '#1a237e';
    let last: { x: number; y: number; p: number } | null = null;
    const pos = (e: PointerEvent) => { const r = pad.getBoundingClientRect(); return { x: ((e.clientX - r.left) / r.width) * pad.width, y: ((e.clientY - r.top) / r.height) * pad.height, p: e.pointerType === 'pen' ? e.pressure || 0.5 : 0.5 }; };
    pad.addEventListener('pointerdown', (e) => { pad.setPointerCapture(e.pointerId); last = pos(e); });
    pad.addEventListener('pointermove', (e) => {
      if (!last) return;
      for (const ce of e.getCoalescedEvents?.() ?? [e]) {
        const q = pos(ce);
        pctx.strokeStyle = ink; pctx.lineCap = 'round'; pctx.lineJoin = 'round';
        pctx.lineWidth = 1.2 + q.p * 3.2;
        pctx.beginPath(); pctx.moveTo(last.x, last.y); pctx.lineTo(q.x, q.y); pctx.stroke();
        last = q;
      }
    });
    pad.addEventListener('pointerup', () => (last = null));
    const inks = h('div', { class: 'chips' }, ...['#1a237e', '#111111', '#0b6e4f'].map((c) =>
      h('button', { class: `chip ${c === ink ? 'active' : ''}`, style: `--c:${c}`, type: 'button', title: 'Ink colour', onclick: (e: Event) => { ink = c; inks.querySelectorAll('.chip').forEach((x) => x.classList.toggle('active', x === e.currentTarget)); } })));
    const drawPane = h('div', { class: 'sig-pane' }, pad, h('div', { class: 'row' }, inks, h('span', { class: 'grow' }),
      h('button', { class: 'ghost', type: 'button', onclick: () => pctx.clearRect(0, 0, pad.width, pad.height) }, 'Clear'),
      h('button', { class: 'primary', type: 'button', onclick: () => accept(trimCanvas(pad)) }, 'Use signature')));

    // Type
    const name = h('input', { placeholder: 'Type your name', class: 'sig-name' }) as HTMLInputElement;
    const fonts = ['"Segoe Script", "Brush Script MT", "Snell Roundhand", cursive', '"Lucida Handwriting", "Apple Chancery", cursive', 'Georgia, serif'];
    let font = fonts[0];
    const previews = h('div', { class: 'sig-fonts' });
    const drawPreviews = () => {
      clear(previews);
      for (const f of fonts) previews.append(h('button', { class: `sig-font ${f === font ? 'active' : ''}`, type: 'button', style: `font-family:${f}`, onclick: () => { font = f; drawPreviews(); } }, name.value || 'Your Name'));
    };
    name.addEventListener('input', drawPreviews);
    drawPreviews();
    const typed = () => {
      if (!name.value.trim()) return null;
      const c = document.createElement('canvas'); c.width = 900; c.height = 220;
      const x = c.getContext('2d')!;
      x.fillStyle = ink; x.font = `italic 96px ${font}`; x.textBaseline = 'middle';
      x.fillText(name.value.trim(), 20, 110, 860);
      return trimCanvas(c);
    };
    const typePane = h('div', { class: 'sig-pane hidden' }, name, previews,
      h('div', { class: 'row' }, h('span', { class: 'grow' }), h('button', { class: 'primary', type: 'button', onclick: () => accept(typed()) }, 'Use signature')));

    // Upload
    const upPane = h('div', { class: 'sig-pane hidden' },
      h('p', { class: 'muted' }, 'Upload a photo or scan of your signature. White background is removed automatically.'),
      h('button', { class: 'primary', type: 'button', onclick: async () => {
        const f = await pickImageFile(); if (!f) return;
        const img = await fileToImage(f, 1200);
        const im = new Image(); im.src = img.url; await im.decode();
        const c = document.createElement('canvas'); c.width = im.naturalWidth; c.height = im.naturalHeight;
        const x = c.getContext('2d')!; x.drawImage(im, 0, 0);
        const d = x.getImageData(0, 0, c.width, c.height);
        for (let i = 0; i < d.data.length; i += 4) {
          const lum = 0.3 * d.data[i] + 0.59 * d.data[i + 1] + 0.11 * d.data[i + 2];
          if (lum > 200) d.data[i + 3] = 0; else d.data[i + 3] = Math.min(255, (200 - lum) * 2.2);
        }
        x.putImageData(d, 0, 0);
        accept(trimCanvas(c));
      } }, 'Choose image…'));

    const panes = { draw: drawPane, type: typePane, upload: upPane };
    const tabs = h('div', { class: 'seg' }, ...(Object.keys(panes) as (keyof typeof panes)[]).map((k, i) =>
      h('button', { class: i ? '' : 'active', type: 'button', onclick: (e: Event) => {
        tabs.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === e.currentTarget));
        for (const [kk, p] of Object.entries(panes)) p.classList.toggle('hidden', kk !== k);
      } }, k[0].toUpperCase() + k.slice(1))));
    const savedRow = saved.length ? h('div', { class: 'sig-saved' }, h('p', { class: 'muted' }, 'Saved signatures — click to place:'),
      h('div', { class: 'row wrap' }, ...saved.map((u) => h('div', { class: 'sig-thumb' },
        h('button', { type: 'button', title: 'Use', onclick: () => useSaved(u) }, h('img', { src: u, alt: 'Saved signature' })),
        btn('x', 'Forget this signature', async (e) => { e.stopPropagation(); await idb.set('kv', 'signatures', saved.filter((s) => s !== u)); (e.currentTarget as HTMLElement).parentElement!.remove(); }))))) : null;
    const dlg = modal('Signature', h('div', { class: 'sig' }, savedRow, tabs, drawPane, typePane, upPane,
      h('label', { class: 'field check' }, remember, h('span', null, 'Remember on this device')),
      h('p', { class: 'muted small' }, 'Places a picture of your signature on the page (an electronic signature). It is not a certificate-based digital signature.')), { wide: true });
    dlg.addEventListener('close', () => { if (!done) { done = true; resolve(null); } });
  });
}

// ---------- Stamps ----------

const STAMPS: { text: string; color: string }[] = [
  { text: 'APPROVED', color: '#2b8a3e' }, { text: 'REVIEWED', color: '#1864ab' }, { text: 'DRAFT', color: '#868e96' },
  { text: 'CONFIDENTIAL', color: '#c92a2a' }, { text: 'FINAL', color: '#5f3dc4' }, { text: 'NOT APPROVED', color: '#c92a2a' },
  { text: 'FOR COMMENT', color: '#e67700' }, { text: 'VOID', color: '#c92a2a' },
];

export function makeStamp(text: string, color: string, withDate: boolean): { url: string; w: number; h: number } {
  const c = document.createElement('canvas');
  const x = c.getContext('2d')!;
  const font = 'bold 64px Helvetica, Arial, sans-serif';
  x.font = font;
  const date = withDate ? new Date().toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '';
  const tw = Math.max(x.measureText(text).width, date ? (x.font = 'bold 30px Helvetica, Arial, sans-serif', x.measureText(date).width) : 0);
  c.width = Math.ceil(tw + 70); c.height = date ? 150 : 110;
  x.strokeStyle = color; x.fillStyle = color; x.lineWidth = 7;
  const r = 16, w = c.width - 8, hh = c.height - 8;
  x.beginPath(); x.roundRect(4, 4, w, hh, r); x.stroke();
  x.font = font; x.textAlign = 'center'; x.textBaseline = 'middle';
  x.fillText(text, c.width / 2, date ? 58 : c.height / 2 + 2);
  if (date) { x.font = 'bold 30px Helvetica, Arial, sans-serif'; x.fillText(date, c.width / 2, 112); }
  return { url: c.toDataURL('image/png'), w: c.width, h: c.height };
}

export function stampDialog(): Promise<PlacedImage | null> {
  return new Promise(async (resolve) => {
    let done = false;
    const finish = (v: PlacedImage | null) => { if (!done) { done = true; resolve(v); dlg.close(); } };
    const withDate = h('input', { type: 'checkbox' }) as HTMLInputElement;
    const custom = (await idb.get<string[]>('kv', 'stamps')) ?? [];
    const grid = h('div', { class: 'stamp-grid' });
    const draw = () => {
      clear(grid);
      for (const s of STAMPS) {
        const img = makeStamp(s.text, s.color, withDate.checked);
        grid.append(h('button', { class: 'stamp', type: 'button', title: s.text, onclick: () => finish({ ...fit(img, img.w * 0.32), kind: 'stamp' }) }, h('img', { src: img.url, alt: s.text })));
      }
      for (const u of custom) {
        grid.append(h('button', { class: 'stamp', type: 'button', title: 'Custom stamp', onclick: async () => {
          const im = new Image(); im.src = u; await im.decode();
          finish({ ...fit({ url: u, w: im.naturalWidth, h: im.naturalHeight }, Math.min(180, im.naturalWidth * 0.5)), kind: 'stamp' });
        } }, h('img', { src: u, alt: 'Custom stamp' })));
      }
    };
    withDate.addEventListener('change', draw);
    draw();
    const text = h('input', { placeholder: 'Custom text, e.g. PAID' }) as HTMLInputElement;
    const col = h('input', { type: 'color', value: '#c92a2a' }) as HTMLInputElement;
    const dlg = modal('Stamps', h('div', { class: 'stamps' }, grid,
      h('label', { class: 'field check' }, withDate, h('span', null, 'Include today’s date')),
      h('h3', null, 'Custom'),
      h('div', { class: 'row' }, text, col, h('button', { class: 'primary', type: 'button', onclick: () => {
        if (!text.value.trim()) return;
        const img = makeStamp(text.value.trim().toUpperCase(), col.value, withDate.checked);
        finish({ ...fit(img, img.w * 0.32), kind: 'stamp' });
      } }, 'Use'),
      h('button', { class: 'ghost', type: 'button', onclick: async () => {
        const f = await pickImageFile(); if (!f) return;
        const img = await fileToImage(f, 800);
        await idb.set('kv', 'stamps', [img.url, ...custom].slice(0, 12));
        finish({ ...fit(img, Math.min(180, img.w * 0.5)), kind: 'stamp' });
      } }, 'Upload image stamp…'))), { wide: true });
    dlg.addEventListener('close', () => { if (!done) { done = true; resolve(null); } });
  });
}
