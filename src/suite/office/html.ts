// HTML, Markdown and plain text → PDF. HTML is sanitised (no scripts, forms or remote fetches — a static
// site can't fetch URLs anyway), laid out at the page's content width and paginated by layout.ts.
import { baseName, escapeHtml, pagePts, PX, type ConvertOptions } from './common';
import { openFrame, prepare } from './frame';
import { flowsToPdf, parseColor } from './layout';

/** Lay out an HTML document (string) on pages and return the PDF. */
async function render(html: string, o: ConvertOptions, title: string): Promise<Uint8Array> {
  const [W, H] = pagePts(o);
  const m = o.margin ?? 54;
  const contentW = (W - 2 * m) / PX;
  o.onProgress?.('Laying out…');
  const f = await openFrame(html, contentW);
  try {
    await prepare(f);
    const cs = f.win.getComputedStyle(f.doc.documentElement), bcs = f.win.getComputedStyle(f.doc.body);
    const bgc = parseColor(cs.backgroundColor).a > 0 ? parseColor(cs.backgroundColor) : parseColor(bcs.backgroundColor);
    return await flowsToPdf(f, [{
      root: f.doc.body, pageW: W / PX, pageH: H / PX, originX: -m / PX, bodyTop: 0,
      dstTop: m / PX, dstBottom: (H - m) / PX, scale: PX, paginate: true, bg: bgc.a > 0.5 ? bgc.c : undefined,
    }], { title, onProgress: o.onProgress });
  } finally { f.destroy(); }
}

/** Sanitise untrusted HTML into a whole document: styles kept, scripts/forms/embeds/event handlers dropped. */
async function sanitize(html: string): Promise<string> {
  const DOMPurify = (await import('dompurify')).default;
  return DOMPurify.sanitize(html, {
    WHOLE_DOCUMENT: true, ADD_TAGS: ['style'], FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form', 'input', 'button', 'select', 'textarea', 'link', 'meta', 'base'],
    ALLOW_UNKNOWN_PROTOCOLS: false,
  }) as unknown as string;
}

/** A local .html file or an HTML string. Relative/remote resources can't be loaded and are left out. */
export async function htmlToPdf(input: string | Blob, o: ConvertOptions = {}): Promise<Uint8Array> {
  const html = typeof input === 'string' ? input : await input.text();
  const title = o.title ?? (/<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1]?.trim() || (typeof input === 'string' ? 'Document' : baseName(input)));
  return render(await sanitize(html), o, title);
}

const PROSE_CSS = `body{font-family:"PP sans";font-size:11pt;line-height:1.45;color:#1a1a1a}
h1,h2,h3,h4,h5,h6{line-height:1.2;margin:1.1em 0 .45em;font-weight:700}h1{font-size:22pt}h2{font-size:17pt}h3{font-size:13.5pt}h4{font-size:12pt}
p,ul,ol,blockquote,pre,table{margin:0 0 .8em}ul,ol{padding-left:1.6em}li{margin:.15em 0}
a{color:#1a56c4;text-decoration:underline}code{font-family:"PP mono";font-size:.92em;background:#f2f2f2;padding:0 .2em;border-radius:3px}
pre{font-family:"PP mono";font-size:9pt;background:#f5f5f5;border:1px solid #ddd;border-radius:4px;padding:8px 10px;white-space:pre-wrap;overflow-wrap:anywhere}
pre code{background:none;padding:0;font-size:inherit}blockquote{border-left:3px solid #ccc;padding-left:12px;color:#555;margin-left:0}
table{border-collapse:collapse}th,td{border:1px solid #bbb;padding:4px 8px;text-align:left;vertical-align:top}th{background:#f0f0f0}
hr{border:0;border-top:1px solid #ccc;margin:1.2em 0}img{max-width:100%}`;

/** Plain text (.txt) or Markdown (.md) → PDF. Markdown is rendered with `marked`. */
export async function textToPdf(input: string | Blob, o: ConvertOptions & { markdown?: boolean } = {}): Promise<Uint8Array> {
  const text = typeof input === 'string' ? input : await input.text();
  const name = typeof input === 'string' ? '' : (input as File).name ?? '';
  const md = o.markdown ?? /\.(md|markdown)$/i.test(name);
  const title = o.title ?? (baseName(input as Blob) || 'Document');
  let body: string;
  if (md) {
    const { marked } = await import('marked');
    body = await marked.parse(text, { gfm: true });
  } else {
    body = `<pre style="font-family:'PP mono';font-size:10pt;line-height:1.35;white-space:pre-wrap;overflow-wrap:anywhere;margin:0">${escapeHtml(text.replace(/\r\n?/g, '\n'))}</pre>`;
  }
  const doc = `<!doctype html><html><head><title>${escapeHtml(title)}</title><style>${PROSE_CSS}</style></head><body>${body}</body></html>`;
  return render(md ? await sanitize(doc) : doc, o, title);
}
