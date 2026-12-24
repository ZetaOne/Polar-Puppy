// The offscreen layout iframe: content is laid out here by the browser, then layout.ts walks the result.
// The frame is sandboxed without scripts (so pasted HTML can't run anything) and a CSP blocks every
// network fetch except our own fonts, so nothing in a document can phone home.
import { classifyFont, familyCss, fixPua, fontFaceCss } from './fonts';

// Nodes made by the parent document (docx-preview) keep the parent realm's prototypes after adoption,
// so never use `instanceof iframeWindow.HTMLElement`: test the namespace instead.
export const XHTML = 'http://www.w3.org/1999/xhtml';

export interface Frame { iframe: HTMLIFrameElement; doc: Document; win: Window & typeof globalThis; destroy(): void }

const BASE_CSS = `html,body{margin:0;padding:0;background:transparent}
body{font-family:${familyCss('sans')};color:#000;-webkit-print-color-adjust:exact;text-rendering:geometricPrecision;font-kerning:none;font-variant-ligatures:none;font-feature-settings:"liga" 0,"clig" 0,"calt" 0}
*{font-kerning:none!important;font-variant-ligatures:none!important}
.pp-nb::before{content:none!important}.pp-na::after{content:none!important}`;

/** Open a hidden same-origin iframe of the given viewport width containing `html` (a full document or a body fragment). */
export async function openFrame(html: string, widthPx: number, heightPx = 1200): Promise<Frame> {
  const iframe = document.createElement('iframe');
  iframe.setAttribute('sandbox', 'allow-same-origin');
  iframe.setAttribute('aria-hidden', 'true');
  iframe.tabIndex = -1;
  iframe.style.cssText = `position:fixed;left:-${widthPx + 5000}px;top:0;width:${Math.ceil(widthPx)}px;height:${heightPx}px;border:0;pointer-events:none;opacity:0`;
  const origin = location.origin;
  const csp = `default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; font-src ${origin} data: blob:; media-src 'none'`;
  const head = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><style>${fontFaceCss()}\n${BASE_CSS}</style>`;
  const isDoc = /<html[\s>]/i.test(html) || /<head[\s>]/i.test(html);
  iframe.srcdoc = isDoc
    ? html.replace(/<head([^>]*)>/i, (m) => m + head).replace(/^(?![\s\S]*<head)/i, `<head>${head}</head>`)
    : `<!doctype html><html><head>${head}</head><body>${html}</body></html>`;
  const loaded = new Promise<void>((res) => iframe.addEventListener('load', () => res(), { once: true }));
  document.body.appendChild(iframe);
  await loaded;
  const doc = iframe.contentDocument!;
  const win = iframe.contentWindow as Window & typeof globalThis;
  return { iframe, doc, win, destroy: () => iframe.remove() };
}

/** Wait (bounded) for every image and font in the frame to finish loading. */
export async function settle(f: Frame, timeoutMs = 15000): Promise<void> {
  const until = (p: Promise<unknown>) => Promise.race([p, new Promise((r) => setTimeout(r, timeoutMs))]);
  const imgs = Array.from(f.doc.images);
  for (const im of imgs) im.loading = 'eager';
  await until(Promise.all(imgs.map((im) => (im.complete ? Promise.resolve() : new Promise((r) => { im.onload = im.onerror = r; })).then(() => im.decode?.().catch(() => {})))));
  await until(f.doc.fonts.ready);
  await new Promise((r) => requestAnimationFrame(() => r(null)));
  await until(f.doc.fonts.ready);
}

/** Force every element onto one of our font families (inline !important), keeping weight/style. */
export function mapFonts(f: Frame): void {
  const cache = new Map<string, string>();
  // Read every computed family first, then write: interleaving would force a style recalc per element.
  const els = [f.doc.body, ...Array.from(f.doc.body.querySelectorAll<HTMLElement>('*'))].filter((el) => el.namespaceURI === XHTML && !el.closest('svg'));
  const fams = els.map((el) => f.win.getComputedStyle(el).fontFamily);
  els.forEach((el, i) => {
    if (/^["']?PP /.test(fams[i])) return;   // already one of ours (generated HTML): skip the costly write
    let css = cache.get(fams[i]);
    if (!css) { css = familyCss(classifyFont(fams[i])); cache.set(fams[i], css); }
    el.style.setProperty('font-family', css, 'important');
  });
  // Symbol/Wingdings bullets typed as private-use characters.
  const tw = f.doc.createTreeWalker(f.doc.body, NodeFilter.SHOW_TEXT);
  for (let n = tw.nextNode() as Text | null; n; n = tw.nextNode() as Text | null) {
    const s = fixPua(n.data);
    if (s !== n.data) n.data = s;
  }
}

// ---------- Pseudo-elements → real spans ----------
// ::before/::after (docx-preview draws list numbers with them, using CSS counters) and ::marker (HTML
// lists) aren't in the DOM, so Range can't see their text. We evaluate their content — including
// counters — and insert equivalent real spans, then switch the pseudo-elements off.

const roman = (n: number) => {
  const t: [number, string][] = [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']];
  let s = '';
  for (const [v, r] of t) while (n >= v) { s += r; n -= v; }
  return s;
};
const alpha = (n: number) => { let s = ''; while (n > 0) { n--; s = String.fromCharCode(97 + (n % 26)) + s; n = Math.floor(n / 26); } return s; };

/** Format a counter value in a CSS list-style-type. */
export function fmtCounter(n: number, style: string): string {
  switch (style.trim()) {
    case 'none': return '';
    case 'disc': return '•';
    case 'circle': return '◦';
    case 'square': return '▪';
    case 'decimal-leading-zero': return (n < 10 && n >= 0 ? '0' : '') + n;
    case 'lower-alpha': case 'lower-latin': return alpha(n);
    case 'upper-alpha': case 'upper-latin': return alpha(n).toUpperCase();
    case 'lower-roman': return roman(n);
    case 'upper-roman': return roman(n).toUpperCase();
    case 'lower-greek': return n > 0 && n <= 24 ? String.fromCharCode(0x3b0 + n + (n > 17 ? 1 : 0)) : String(n);
    default: return String(n);
  }
}

/** Parse "a 1 b -2" (counter-reset/increment/set) into pairs. */
function counterOps(v: string, dflt: number): [string, number][] {
  if (!v || v === 'none') return [];
  const out: [string, number][] = [];
  const t = v.trim().split(/\s+/);
  for (let i = 0; i < t.length; i++) {
    const n = Number(t[i + 1]);
    if (t[i + 1] !== undefined && Number.isFinite(n)) { out.push([t[i], n]); i++; } else out.push([t[i], dflt]);
  }
  return out;
}

/** Evaluate a computed `content` value: strings (with CSS escapes), counter(), counters(), attr(). */
function evalContent(v: string, counters: Map<string, number>, el: Element): string | null {
  if (!v || v === 'none' || v === 'normal') return null;
  let out = '', i = 0;
  const unesc = (s: string) => s.replace(/\\([0-9a-fA-F]{1,6})\s?|\\(.)/g, (_, h, c) => (h ? String.fromCodePoint(parseInt(h, 16)) : c));
  while (i < v.length) {
    const c = v[i];
    if (c === '"' || c === "'") {
      let j = i + 1, s = '';
      while (j < v.length && v[j] !== c) { if (v[j] === '\\') { s += v[j] + (v[j + 1] ?? ''); j += 2; } else s += v[j++]; }
      out += unesc(s); i = j + 1;
    } else if (v.startsWith('counter(', i) || v.startsWith('counters(', i)) {
      const j = v.indexOf(')', i);
      const args = v.slice(v.indexOf('(', i) + 1, j).split(',').map((s) => s.trim());
      const val = counters.get(args[0]) ?? 0;
      const style = v.startsWith('counters(', i) ? args[2] ?? 'decimal' : args[1] ?? 'decimal';
      out += fmtCounter(val, style);
      i = j + 1;
    } else if (v.startsWith('attr(', i)) {
      const j = v.indexOf(')', i);
      out += el.getAttribute(v.slice(i + 5, j).trim()) ?? '';
      i = j + 1;
    } else i++;
  }
  return out;
}

const COPY = ['display', 'width', 'min-width', 'margin-left', 'margin-right', 'margin-top', 'margin-bottom', 'padding-left', 'padding-right',
  'font-size', 'font-weight', 'font-style', 'color', 'background-color', 'text-decoration-line', 'text-decoration-color', 'vertical-align',
  'letter-spacing', 'white-space', 'float', 'position', 'top', 'left', 'right', 'bottom', 'line-height', 'text-align', 'text-transform'];

/** Insert real spans for ::before/::after content and list markers. Call after fonts are mapped. */
export function materializePseudos(f: Frame): void {
  const { doc, win } = f;
  const counters = new Map<string, number>();
  const apply = (cs: CSSStyleDeclaration) => {
    for (const [n, v] of counterOps(cs.counterReset, 0)) counters.set(n, v);
    for (const [n, v] of counterOps(cs.counterIncrement, 1)) counters.set(n, (counters.get(n) ?? 0) + v);
    for (const [n, v] of counterOps((cs as unknown as { counterSet: string }).counterSet, 0)) counters.set(n, v);
  };
  const jobs: (() => void)[] = [];
  const mkSpan = (el: Element, pcs: CSSStyleDeclaration, text: string, indent: number) => {
    const s = doc.createElement('span');
    const tab = /\t$/.test(text);
    s.textContent = fixPua(text.replace(/\t$/, ''));
    for (const p of COPY) {
      const val = pcs.getPropertyValue(p);
      if (val && !(p === 'display' && val === 'list-item')) s.style.setProperty(p, val);
    }
    s.style.setProperty('font-family', familyCss(classifyFont(pcs.fontFamily)), 'important');
    s.setAttribute('data-pp-pseudo', '');
    if (tab) {
      // A list number followed by a tab (Word): pad to the hanging indent, like the tab stop would.
      s.style.display = 'inline-block';
      s.style.textIndent = '0';
      s.style.minWidth = `${indent < 0 ? -indent : 36}px`;
      s.style.whiteSpace = 'pre';
    }
    void el;
    return s;
  };
  const listIndex = new Map<Element, number>();
  /** ::marker of a list item → a real span. */
  const visitList = (el: Element, cs: CSSStyleDeclaration) => {
    if (cs.display === 'list-item' && cs.listStyleType !== 'none' && cs.listStyleImage === 'none') {
      const parent = el.parentElement;
      let n: number;
      const val = el.getAttribute('value');
      if (val && /^-?\d+$/.test(val)) n = +val;
      else {
        let prev = el.previousElementSibling;
        while (prev && !listIndex.has(prev)) prev = prev.previousElementSibling;
        n = prev ? listIndex.get(prev)! + 1 : parent?.tagName === 'OL' && parent.hasAttribute('start') ? +parent.getAttribute('start')! || 1 : 1;
      }
      listIndex.set(el, n);
      const t = cs.listStyleType;
      const glyph = fmtCounter(n, t);
      const text = /disc|circle|square/.test(t) ? glyph : `${glyph}.`;
      const inside = cs.listStylePosition === 'inside';
      jobs.push(() => {
        const s = doc.createElement('span');
        s.textContent = text + (inside ? '\u00a0' : '');
        s.setAttribute('data-pp-pseudo', '');
        if (!inside) s.style.cssText = 'display:inline-block;width:2.4em;margin-left:-2.4em;padding-right:0.5em;box-sizing:border-box;text-align:right;text-indent:0;font-style:normal';
        // Put an outside marker inside the first block that holds text, so it sits on the first line.
        let host: Element = el;
        for (;;) {
          const first = Array.from(host.childNodes).find((c) => c.nodeType === 1 || (c.nodeType === 3 && c.textContent!.trim()));
          if (first && first.nodeType === 1 && (first as Element).namespaceURI === XHTML && /^(P|DIV|H[1-6]|BLOCKQUOTE|SECTION)$/.test((first as Element).tagName)) host = first as Element; else break;
        }
        host.insertBefore(s, host.firstChild);
        (el as HTMLElement).style.setProperty('list-style-type', 'none', 'important');
      });
    }
  };
  const visit = (el: Element) => {
    if (el.namespaceURI !== XHTML) return;
    const cs = win.getComputedStyle(el);
    if (cs.display === 'none') return;
    apply(cs);
    visitList(el, cs);
    const b = pseudo ? win.getComputedStyle(el, '::before') : null;
    if (b && b.content !== 'none' && b.content !== 'normal') apply(b);
    const bt = b ? evalContent(b.content, counters, el) : null;
    if (b && bt !== null) { const t = bt, ti = parseFloat(cs.textIndent) || 0; jobs.push(() => { el.insertBefore(mkSpan(el, b, t, ti), el.firstChild); el.classList.add('pp-nb'); }); }
    for (const c of Array.from(el.children)) visit(c);
    const a = pseudo ? win.getComputedStyle(el, '::after') : null;
    if (a && a.content !== 'none' && a.content !== 'normal') apply(a);
    const at = a ? evalContent(a.content, counters, el) : null;
    if (a && at !== null) { const t = at; jobs.push(() => { el.appendChild(mkSpan(el, a, t, 0)); el.classList.add('pp-na'); }); }
  };
  // Without any ::before/::after rules only list items need work — skip the (costly) full walk.
  const pseudo = hasPseudoRules(doc);
  apply(win.getComputedStyle(doc.documentElement));
  if (pseudo) visit(doc.body);
  else for (const li of Array.from(doc.querySelectorAll('li'))) visitList(li, win.getComputedStyle(li));
  for (const j of jobs) j();
}

/** Does any stylesheet in the document style ::before/::after? */
function hasPseudoRules(doc: Document): boolean {
  const scan = (rules: CSSRuleList): boolean => Array.from(rules).some((r) => {
    const sel = (r as CSSStyleRule).selectorText;
    if (sel && /:(before|after)\b/i.test(sel) && !/^\.pp-n[ba]:/.test(sel)) return true;
    const inner = (r as CSSGroupingRule).cssRules;
    return inner ? scan(inner) : false;
  });
  return Array.from(doc.styleSheets).some((sh) => { try { return scan(sh.cssRules); } catch { return true; } });
}

/** Full preparation pass: map fonts, wait for them, materialise pseudo-elements, wait again. */
export async function prepare(f: Frame): Promise<void> {
  mapFonts(f);
  await settle(f);
  materializePseudos(f);
  await settle(f);
}
