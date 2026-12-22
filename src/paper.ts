// Notebook paper: ruled, double-lined, four-line, grid, dotted, music and Cornell pages, drawn as real
// vector lines in the PDF (so they print and show in any viewer). One geometry feeds both the PDF writer
// and the canvas previews in the "New notebook" picker.
//
// A notebook is stored as a tiny description (paper + size of each page) on its library entry. Its PDF is
// rebuilt from that description, byte for byte the same on every device, so notebooks sync without
// uploading the PDF and can grow page by page like a Xournal++ journal.

export type PaperId = 'plain' | 'narrow' | 'college' | 'wide' | 'double' | 'fourline' | 'grid' | 'dots' | 'music' | 'cornell';
export interface PageSpec { p: PaperId; w: number; h: number }
export interface NotebookSpec { id: string; pages: PageSpec[] }

export const PAPERS: { id: PaperId; label: string; hint: string }[] = [
  { id: 'college', label: 'Ruled', hint: 'College ruled, 7.1 mm, with margin' },
  { id: 'narrow', label: 'Narrow ruled', hint: '6.35 mm lines' },
  { id: 'wide', label: 'Wide ruled', hint: '8.7 mm lines' },
  { id: 'double', label: 'Double-lined', hint: 'Two-line copybook, for handwriting' },
  { id: 'fourline', label: 'Four-line', hint: 'Four-line copybook, red baseline' },
  { id: 'grid', label: 'Grid', hint: '5 mm squares' },
  { id: 'dots', label: 'Dotted', hint: '5 mm dot grid' },
  { id: 'music', label: 'Music', hint: 'Five-line staves' },
  { id: 'cornell', label: 'Cornell', hint: 'Cue column, notes and summary' },
  { id: 'plain', label: 'Plain', hint: 'Blank paper' },
];
export const paperLabel = (p: PaperId) => PAPERS.find((x) => x.id === p)?.label ?? 'Plain';

export const SIZES = {
  a4: { label: 'A4', w: 595.28, h: 841.89 },
  letter: { label: 'Letter', w: 612, h: 792 },
} as const;
export type SizeId = keyof typeof SIZES;

type Ink = 'blue' | 'red' | 'grey' | 'staff';
const INK: Record<Ink, [number, number, number]> = {
  blue: [0.62, 0.75, 0.88], red: [0.93, 0.5, 0.52], grey: [0.78, 0.81, 0.85], staff: [0.45, 0.48, 0.53],
};
const WIDTH: Record<Ink, number> = { blue: 0.6, red: 0.7, grey: 0.4, staff: 0.6 };
interface Seg { x1: number; y1: number; x2: number; y2: number; ink: Ink }
interface Geometry { segs: Seg[]; dots: { x: number; y: number }[] }

const MM = 72 / 25.4;
const r2 = (n: number) => Math.round(n * 100) / 100;

/** Lines and dots of one page, in points with y measured from the top. */
export function paperGeometry(p: PaperId, w: number, h: number): Geometry {
  const segs: Seg[] = [], dots: { x: number; y: number }[] = [];
  const hline = (y: number, ink: Ink = 'blue', x1 = 0, x2 = w) => segs.push({ x1, y1: y, x2, y2: y, ink });
  const vline = (x: number, ink: Ink = 'red', y1 = 0, y2 = h) => segs.push({ x1: x, y1, x2: x, y2, ink });
  const top = 25 * MM, bottom = h - 12 * MM, margin = 28 * MM;
  const ruled = (pitch: number, from = top, to = bottom) => { for (let y = from; y <= to + 0.01; y += pitch) hline(y); };
  switch (p) {
    case 'narrow': ruled(6.35 * MM); vline(margin); break;
    case 'college': ruled(7.1 * MM); vline(margin); break;
    case 'wide': ruled(8.7 * MM); vline(margin); break;
    case 'double': // pairs of lines: write between them
      for (let y = top; y + 4.5 * MM <= bottom; y += 11 * MM) { hline(y); hline(y + 4.5 * MM); }
      vline(margin); break;
    case 'fourline': // four-line copybook: ascender, x-height, red baseline, descender
      for (let y = top; y + 9 * MM <= bottom; y += 15 * MM) {
        hline(y); hline(y + 3 * MM); hline(y + 6 * MM, 'red'); hline(y + 9 * MM);
      }
      vline(margin); break;
    case 'grid': {
      const s = 5 * MM, x0 = (w % s) / 2, y0 = (h % s) / 2;
      for (let x = x0; x <= w; x += s) vline(x, 'grey');
      for (let y = y0; y <= h; y += s) hline(y, 'grey');
      break;
    }
    case 'dots': {
      const s = 5 * MM, x0 = (w % s) / 2 + s, y0 = (h % s) / 2 + s;
      for (let y = y0; y < h - s / 2; y += s) for (let x = x0; x < w - s / 2; x += s) dots.push({ x, y });
      break;
    }
    case 'music': {
      const l = 15 * MM, r = w - 15 * MM;
      for (let y = 22 * MM; y + 8 * MM <= h - 15 * MM; y += 20 * MM) for (let k = 0; k < 5; k++) hline(y + k * 2 * MM, 'staff', l, r);
      break;
    }
    case 'cornell': {
      const cue = 63.5 * MM, summary = h - 50 * MM, head = 22 * MM;
      hline(head, 'red');
      for (let y = head + 7.1 * MM; y < summary - 2; y += 7.1 * MM) hline(y);
      vline(cue, 'red', head, summary);
      hline(summary, 'red');
      break;
    }
    case 'plain': break;
  }
  return { segs, dots };
}

/** Draw a page's paper onto a canvas (for previews). `scale` = canvas pixels per point. */
export function drawPaper(g: CanvasRenderingContext2D, p: PaperId, w: number, h: number, scale: number) {
  g.fillStyle = '#fff'; g.fillRect(0, 0, w * scale, h * scale);
  const { segs, dots } = paperGeometry(p, w, h);
  const css = (k: Ink) => `rgb(${INK[k].map((c) => Math.round(c * 255)).join(',')})`;
  for (const s of segs) {
    g.strokeStyle = css(s.ink); g.lineWidth = Math.max(0.6, WIDTH[s.ink] * scale * 1.6);
    g.beginPath(); g.moveTo(s.x1 * scale, s.y1 * scale); g.lineTo(s.x2 * scale, s.y2 * scale); g.stroke();
  }
  g.fillStyle = css('staff');
  for (const d of dots) { g.beginPath(); g.arc(d.x * scale, d.y * scale, Math.max(0.6, 0.7 * scale * 1.4), 0, Math.PI * 2); g.fill(); }
}

/** PDF content stream for one page (PDF y axis points up). */
function pageContent(ps: PageSpec): string {
  const { segs, dots } = paperGeometry(ps.p, ps.w, ps.h);
  const out: string[] = [];
  for (const ink of Object.keys(INK) as Ink[]) {
    const mine = segs.filter((s) => s.ink === ink);
    if (!mine.length) continue;
    out.push(`${INK[ink].join(' ')} RG ${WIDTH[ink]} w`);
    for (const s of mine) out.push(`${r2(s.x1)} ${r2(ps.h - s.y1)} m ${r2(s.x2)} ${r2(ps.h - s.y2)} l S`);
  }
  if (dots.length) {
    out.push(`${INK.staff.join(' ')} RG 1.3 w 1 J`);
    for (const d of dots) out.push(`${r2(d.x)} ${r2(ps.h - d.y)} m ${r2(d.x)} ${r2(ps.h - d.y)} l S`);
  }
  return out.length ? `q\n${out.join('\n')}\nQ\n` : '';
}

const utf16Hex = (s: string) => 'FEFF' + [...s].map((c) => c.charCodeAt(0).toString(16).padStart(4, '0')).join('').toUpperCase();
const idHex = (id: string) => [...id.replace(/[^0-9a-f]/gi, '').padEnd(32, '0').slice(0, 32)].join('').toUpperCase();

/**
 * The notebook as a PDF. Deterministic: the same spec and title always give the same bytes (so every device
 * computes the same hash), and the notebook's own id goes into the file ID so two fresh notebooks with the
 * same paper are never mistaken for one another.
 */
export function buildNotebookPdf(spec: NotebookSpec, title: string): ArrayBuffer {
  const n = spec.pages.length;
  const objs: string[] = [];
  objs[0] = '<< /Type /Catalog /Pages 2 0 R >>';
  objs[1] = `<< /Type /Pages /Kids [${spec.pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] /Count ${n} >>`;
  objs[2] = `<< /Title <${utf16Hex(title)}> /Creator (Polar Puppy notebook) /Producer (Polar Puppy) >>`;
  spec.pages.forEach((ps, i) => {
    const content = pageContent(ps);
    objs[3 + i * 2] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${r2(ps.w)} ${r2(ps.h)}] /Resources << >> /Contents ${5 + i * 2} 0 R >>`;
    objs[4 + i * 2] = `<< /Length ${content.length} >>\nstream\n${content}\nendstream`;
  });
  let pdf = '%PDF-1.7\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => { offsets.push(pdf.length); pdf += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = pdf.length;
  const id = idHex(spec.id);
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R /Info 3 0 R /ID [<${id}> <${id}>] >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(pdf).buffer as ArrayBuffer; // content is ASCII, so string length = byte length
}

/** A one-page PDF of the given paper (used by the page organiser's "Blank page"). */
export const paperPagePdf = (p: PaperId, w: number, h: number) => buildNotebookPdf({ id: '0', pages: [{ p, w, h }] }, 'Page');
