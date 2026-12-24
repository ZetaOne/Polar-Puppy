// "Scan to PDF": a full-screen phone-scanner view. Live camera (or photos) → automatic page outline →
// adjustable corners → perspective correction → filters → PDF. Everything runs in the browser.
import './scan.css';
import {
  createElement, Camera, Flashlight, FlashlightOff, Check, WandSparkles, Maximize, RotateCw, Crop, Trash2,
  ChevronLeft, ChevronRight, RefreshCcw, FileDown, Images, X, ScanLine, type IconNode,
} from 'lucide';
import { h, modal, toast } from '../../ui';
import { detect, render, shutdown } from './client';
import { isConvex, type FilterId, type Pt, type Quad } from './imgproc';

export type { FilterId } from './imgproc';

export interface ScanDoneOptions {
  /** The user ticked "Make searchable (OCR)": the caller should run OCR on the PDF. */
  ocr: boolean;
}
export interface ScannerOptions {
  /** Called with the finished PDF; the scanner has already closed. `name` ends in ".pdf". */
  onDone(pdf: Uint8Array, name: string, opts: ScanDoneOptions): void;
  /** Called when the scanner closes without producing a PDF. */
  onCancel?(): void;
}

type Mode = 'camera' | 'review' | 'crop';
type PageSize = 'fit' | 'a4' | 'letter';

interface Page {
  id: string;
  full: Blob;           // original photo (full resolution) used for export
  preview: Blob;        // ≤1600 px JPEG used for on-screen previews
  pbmp: ImageBitmap;    // decoded preview, for the corner editor
  quad: Quad;           // corners as fractions of the image (0..1)
  auto: Quad;           // what detection found
  found: boolean;
  rot: number;          // quarter turns clockwise
  filter: FilterId;
  url?: string; urlKey?: string; pendingKey?: string;
}

const FILTERS: { id: FilterId; label: string }[] = [
  { id: 'original', label: 'Original' },
  { id: 'enhanced', label: 'Enhanced' },
  { id: 'grey', label: 'Greyscale' },
  { id: 'bw', label: 'Black & white' },
];
const FULL: Quad = [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }];
const PREFS = 'pp-scan-prefs';
const coarse = () => matchMedia('(pointer: coarse)').matches;

interface Prefs { filter: FilterId; size: PageSize; quality: number; high: boolean; ocr: boolean }
function loadPrefs(): Prefs {
  const d: Prefs = { filter: 'enhanced', size: 'fit', quality: 80, high: false, ocr: false };
  try { return { ...d, ...JSON.parse(localStorage.getItem(PREFS) ?? '{}') }; } catch { return d; }
}
const savePrefs = (p: Prefs) => { try { localStorage.setItem(PREFS, JSON.stringify(p)); } catch { /* private mode */ } };

function ic(node: IconNode, size = 20): SVGElement {
  return createElement(node, { width: size, height: size, 'stroke-width': 1.9, class: 'icon' } as never);
}
const SVGNS = 'http://www.w3.org/2000/svg';
const svgEl = <K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}) => {
  const e = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  return e;
};

function canvas(w: number, h: number) { const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h)); return c; }
const toBlob = (c: HTMLCanvasElement, type: string, q: number) =>
  new Promise<Blob>((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('Could not encode image'))), type, q));
const pageKey = (p: Page) => JSON.stringify([p.quad, p.rot, p.filter]);
const pad2 = (n: number) => String(n).padStart(2, '0');

/** Open the full-screen scanner. */
export function openScanner(opts: ScannerOptions): void {
  const prefs = loadPrefs();
  const pages: Page[] = [];
  let cur = 0;
  let mode: Mode = 'review';
  let exported = false;
  let closed = false;
  let retakeIndex: number | null = null;
  let camAvailable: boolean | null = typeof navigator.mediaDevices?.getUserMedia === 'function' ? null : false;
  let stream: MediaStream | null = null;
  let track: MediaStreamTrack | null = null;
  let torchOn = false;
  let liveTimer = 0, liveRaf = 0, liveBusy = false;
  let liveTarget: Quad | null = null, liveShown: Quad | null = null;
  let capturing = false;
  let adding = 0;

  // ------------------------------------------------------------------ DOM
  const root = h('div', { class: 'scan', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Scan to PDF', tabindex: '-1' });
  const title = h('h2', null, 'Scan to PDF');
  const count = h('span', { class: 'scan-count' });
  const torchBtn = h('button', { type: 'button', class: 'scan-ibtn scan-torch hidden', title: 'Torch', 'aria-label': 'Torch', 'aria-pressed': 'false', onclick: () => toggleTorch() }, ic(Flashlight));
  const closeBtn = h('button', { type: 'button', class: 'scan-ibtn', title: 'Close', 'aria-label': 'Close scanner', onclick: () => close() }, ic(X));
  const top = h('header', { class: 'scan-top' }, closeBtn, h('div', { class: 'scan-title' }, title, count), torchBtn);

  // camera pane
  const video = h('video', { class: 'scan-video', playsinline: true, muted: true, autoplay: true }) as HTMLVideoElement;
  video.muted = true; video.setAttribute('playsinline', '');
  const liveSvg = svgEl('svg', { class: 'scan-live', 'aria-hidden': 'true' });
  const livePoly = svgEl('polygon', { class: 'scan-live-poly' });
  liveSvg.append(livePoly);
  const hint = h('div', { class: 'scan-hint' }, 'Starting camera…');
  const flash = h('div', { class: 'scan-flash' });
  const camPane = h('div', { class: 'scan-pane scan-cam' }, video, liveSvg, hint, flash);

  // review pane
  const previewImg = h('img', { class: 'scan-preview', alt: '' }) as HTMLImageElement;
  const spinner = h('div', { class: 'scan-spin', 'aria-hidden': 'true' });
  const empty = h('div', { class: 'scan-empty' });
  const stage = h('div', { class: 'scan-stage' }, previewImg, spinner);
  const reviewPane = h('div', { class: 'scan-pane scan-review' }, stage, empty);

  // crop pane
  const cropCanvas = h('canvas', { class: 'scan-crop-img' }) as HTMLCanvasElement;
  const cropSvg = svgEl('svg', { class: 'scan-crop-svg' });
  const loupe = h('canvas', { class: 'scan-loupe hidden', width: '256', height: '256' }) as HTMLCanvasElement;
  const cropStage = h('div', { class: 'scan-crop-stage' }, cropCanvas, cropSvg, loupe);
  const cropPane = h('div', { class: 'scan-pane scan-crop' }, cropStage);

  const body = h('div', { class: 'scan-body' }, camPane, reviewPane, cropPane);

  // hidden file inputs
  const photosInput = h('input', { type: 'file', accept: 'image/*', multiple: true, class: 'hidden' }) as HTMLInputElement;
  const captureInput = h('input', { type: 'file', accept: 'image/*', capture: 'environment', class: 'hidden' }) as HTMLInputElement;
  photosInput.addEventListener('change', () => { const f = [...(photosInput.files ?? [])]; photosInput.value = ''; if (f.length) addFiles(f); });
  captureInput.addEventListener('change', () => { const f = [...(captureInput.files ?? [])]; captureInput.value = ''; if (f.length) addFiles(f); });

  // camera bar
  const shutter = h('button', { type: 'button', class: 'scan-shutter', title: 'Capture page', 'aria-label': 'Capture page', disabled: true, onclick: () => capture() }, h('span'));
  const lastThumb = h('img', { alt: '' }) as HTMLImageElement;
  const lastBadge = h('span', { class: 'scan-badge' });
  const doneBtn = h('button', { type: 'button', class: 'scan-last', title: 'Review pages', 'aria-label': 'Review pages', onclick: () => setMode('review') }, lastThumb, lastBadge, h('span', { class: 'scan-last-label' }, 'Done'));
  const camBar = h('div', { class: 'scan-bar scan-cambar', dataset: { for: 'camera' } },
    h('button', { type: 'button', class: 'scan-round', title: 'Add photos', 'aria-label': 'Add photos from your device', onclick: () => photosInput.click() }, ic(Images, 22)),
    shutter, doneBtn);

  // review bar
  const filterRow = h('div', { class: 'scan-filters', role: 'radiogroup', 'aria-label': 'Filter' });
  const allBtn = h('button', { type: 'button', class: 'scan-allbtn', onclick: () => applyFilterToAll() }, 'Apply to all');
  const tool = (node: IconNode, label: string, fn: () => void, cls = '') =>
    h('button', { type: 'button', class: `scan-tool ${cls}`, title: label, 'aria-label': label, onclick: fn }, ic(node, 20), h('span', null, label));
  const tCrop = tool(Crop, 'Crop', () => enterCrop());
  const tRot = tool(RotateCw, 'Rotate', () => rotate());
  const tLeft = tool(ChevronLeft, 'Earlier', () => move(-1), 'narrow');
  const tRight = tool(ChevronRight, 'Later', () => move(1), 'narrow');
  const tRetake = tool(RefreshCcw, 'Retake', () => retake());
  const tDel = tool(Trash2, 'Delete', () => removePage(), 'danger');
  const tools = h('div', { class: 'scan-tools' }, tCrop, tRot, tLeft, tRight, tRetake, tDel);
  const strip = h('div', { class: 'scan-strip', role: 'listbox', 'aria-label': 'Pages' });
  const addCamBtn = h('button', { type: 'button', class: 'ghost scan-add', onclick: () => addFromCamera() }, ic(Camera, 18), h('span', null, 'Camera'));
  const addPhotoBtn = h('button', { type: 'button', class: 'ghost scan-add', onclick: () => photosInput.click() }, ic(Images, 18), h('span', null, 'Photos'));
  const exportBtn = h('button', { type: 'button', class: 'primary scan-export', onclick: () => exportDialog() }, ic(FileDown, 18), h('span', null, 'Save PDF'));
  const reviewBar = h('div', { class: 'scan-bar scan-rbar', dataset: { for: 'review' } },
    h('div', { class: 'scan-filterwrap' }, filterRow, allBtn), tools, strip,
    h('div', { class: 'scan-actions' }, addCamBtn, addPhotoBtn, exportBtn));

  // crop bar
  const cropBar = h('div', { class: 'scan-bar scan-cropbar', dataset: { for: 'crop' } },
    h('button', { type: 'button', class: 'ghost', onclick: () => { cropQuad = cropPage ? [...cropPage.auto] as Quad : FULL; drawCrop(); } }, ic(WandSparkles, 18), h('span', null, 'Auto')),
    h('button', { type: 'button', class: 'ghost', onclick: () => { cropQuad = [...FULL] as Quad; drawCrop(); } }, ic(Maximize, 18), h('span', null, 'Whole photo')),
    h('span', { class: 'grow' }),
    h('button', { type: 'button', class: 'ghost', onclick: () => setMode('review') }, 'Cancel'),
    h('button', { type: 'button', class: 'primary', onclick: () => applyCrop() }, ic(Check, 18), 'Done'));

  root.append(top, body, camBar, reviewBar, cropBar, photosInput, captureInput);
  document.body.append(root);
  root.focus();

  // ------------------------------------------------------------------ mode switching
  function setMode(m: Mode) {
    if (closed) return;
    const prev = mode;
    mode = m;
    root.dataset.mode = m;
    if (m === 'camera') { title.textContent = retakeIndex != null ? `Retake page ${retakeIndex + 1}` : 'Scan pages'; startCamera(); }
    else { stopCamera(); torchBtn.classList.add('hidden'); }
    if (m === 'review') { title.textContent = 'Scan to PDF'; if (prev === 'camera') retakeIndex = null; renderReview(); }
    if (m === 'crop') { title.textContent = 'Adjust corners'; requestAnimationFrame(layoutCrop); }
    updateCount();
  }

  function updateCount() {
    count.textContent = pages.length ? `${pages.length} page${pages.length === 1 ? '' : 's'}` : '';
    lastBadge.textContent = String(pages.length);
    doneBtn.classList.toggle('hidden', !pages.length);
    const last = pages[pages.length - 1];
    if (last?.url) lastThumb.src = last.url;
  }

  // ------------------------------------------------------------------ camera
  async function startCamera() {
    if (stream || camAvailable === false) { if (camAvailable === false) cameraUnavailable(); return; }
    hint.textContent = 'Starting camera…';
    try {
      const s = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 2560 }, height: { ideal: 1440 } },
      });
      if (closed || mode !== 'camera') { s.getTracks().forEach((t) => t.stop()); return; }
      stream = s; camAvailable = true;
      track = s.getVideoTracks()[0] ?? null;
      video.srcObject = s;
      await video.play().catch(() => {});
      const caps = (track?.getCapabilities?.() ?? {}) as MediaTrackCapabilities & { torch?: boolean };
      torchBtn.classList.toggle('hidden', !caps.torch);
      torchOn = false; setTorchIcon();
      shutter.disabled = false;
      hint.textContent = 'Point the camera at a document';
      liveLoop();
      liveRaf = requestAnimationFrame(animateLive);
    } catch (e) {
      camAvailable = false;
      const name = (e as DOMException)?.name;
      toast(name === 'NotAllowedError' || name === 'SecurityError'
        ? 'Camera permission was not given. You can add photos instead.'
        : 'No camera is available. You can add photos instead.', 'warn', 5000);
      cameraUnavailable();
    }
  }

  function cameraUnavailable() {
    if (mode !== 'camera') return;
    if (retakeIndex != null) { captureInput.click(); }
    setMode('review');
  }

  function stopCamera() {
    clearTimeout(liveTimer); cancelAnimationFrame(liveRaf);
    liveTarget = liveShown = null; livePoly.setAttribute('points', '');
    if (stream) { stream.getTracks().forEach((t) => t.stop()); stream = null; track = null; }
    video.srcObject = null;
    shutter.disabled = true;
  }

  const setTorchIcon = () => {
    torchBtn.replaceChildren(ic(torchOn ? FlashlightOff : Flashlight));
    torchBtn.setAttribute('aria-pressed', String(torchOn));
    torchBtn.classList.toggle('on', torchOn);
  };
  async function toggleTorch() {
    if (!track) return;
    try { await track.applyConstraints({ advanced: [{ torch: !torchOn } as MediaTrackConstraintSet] }); torchOn = !torchOn; setTorchIcon(); }
    catch { toast('The torch could not be switched.', 'warn'); }
  }

  /** Where the video frame sits inside the camera pane (object-fit: contain). */
  function videoRect() {
    const cw = camPane.clientWidth, ch = camPane.clientHeight, vw = video.videoWidth || 1, vh = video.videoHeight || 1;
    const s = Math.min(cw / vw, ch / vh);
    return { x: (cw - vw * s) / 2, y: (ch - vh * s) / 2, w: vw * s, h: vh * s, cw, ch };
  }

  const liveCanvas = canvas(1, 1);
  function liveLoop() {
    if (mode !== 'camera' || !stream || closed) return;
    if (!liveBusy && video.readyState >= 2 && video.videoWidth && !document.hidden) {
      liveBusy = true;
      const s = Math.min(1, 240 / Math.max(video.videoWidth, video.videoHeight));
      liveCanvas.width = Math.round(video.videoWidth * s); liveCanvas.height = Math.round(video.videoHeight * s);
      const x = liveCanvas.getContext('2d', { willReadFrequently: true })!;
      x.drawImage(video, 0, 0, liveCanvas.width, liveCanvas.height);
      const img = x.getImageData(0, 0, liveCanvas.width, liveCanvas.height);
      const W = img.width, H = img.height;
      detect(img, 240).then((r) => {
        liveTarget = r.found ? r.quad.map((p) => ({ x: p.x / W, y: p.y / H })) as Quad : null;
        if (!liveTarget) liveShown = null;
        hint.textContent = r.found ? 'Page found. Tap the button to capture' : 'Point the camera at a document';
        camPane.classList.toggle('found', r.found);
      }).catch(() => {}).finally(() => { liveBusy = false; });
    }
    liveTimer = window.setTimeout(liveLoop, 220);
  }

  function animateLive() {
    if (mode !== 'camera' || closed) return;
    if (liveTarget) {
      liveShown = liveShown ? liveShown.map((p, i) => ({ x: p.x + (liveTarget![i].x - p.x) * 0.35, y: p.y + (liveTarget![i].y - p.y) * 0.35 })) as Quad : liveTarget;
      const r = videoRect();
      liveSvg.setAttribute('viewBox', `0 0 ${r.cw} ${r.ch}`);
      livePoly.setAttribute('points', liveShown.map((p) => `${r.x + p.x * r.w},${r.y + p.y * r.h}`).join(' '));
    } else livePoly.setAttribute('points', '');
    liveRaf = requestAnimationFrame(animateLive);
  }

  async function capture() {
    if (!stream || capturing || video.readyState < 2 || !video.videoWidth) return;
    capturing = true; shutter.disabled = true;
    flash.classList.remove('go'); void flash.offsetWidth; flash.classList.add('go');
    try {
      const c = canvas(video.videoWidth, video.videoHeight);
      c.getContext('2d')!.drawImage(video, 0, 0);
      const blob = await toBlob(c, 'image/jpeg', 0.92);
      const at = retakeIndex;
      await addImage(blob, at);
      if (at != null) { retakeIndex = null; cur = at; setMode('review'); toast(`Page ${at + 1} retaken`, 'ok', 1800); }
      else toast(`Page ${pages.length} added`, 'ok', 1400);
    } catch (e) { toast(`Could not capture: ${(e as Error).message}`, 'error'); }
    finally { capturing = false; if (stream) shutter.disabled = false; }
  }

  // ------------------------------------------------------------------ adding pages
  async function addImage(blob: Blob, replaceAt: number | null = null): Promise<Page> {
    const bmp = await createImageBitmap(blob);
    const W = bmp.width, H = bmp.height;
    const ps = Math.min(1, 1600 / Math.max(W, H));
    const pc = canvas(W * ps, H * ps);
    pc.getContext('2d')!.drawImage(bmp, 0, 0, pc.width, pc.height);
    bmp.close();
    const [pbmp, preview] = await Promise.all([createImageBitmap(pc), toBlob(pc, 'image/jpeg', 0.9)]);
    const ds = Math.min(1, 480 / Math.max(pc.width, pc.height));
    const dc = canvas(pc.width * ds, pc.height * ds);
    const dx = dc.getContext('2d', { willReadFrequently: true })!;
    dx.drawImage(pc, 0, 0, dc.width, dc.height);
    let quad: Quad = [...FULL] as Quad, found = false;
    try {
      const r = await detect(dx.getImageData(0, 0, dc.width, dc.height));
      if (r.found) { quad = r.quad.map((p) => ({ x: p.x / dc.width, y: p.y / dc.height })) as Quad; found = true; }
    } catch (e) { console.warn('page detection failed', e); }
    const page: Page = { id: crypto.randomUUID(), full: blob, preview, pbmp, quad, auto: [...quad] as Quad, found, rot: 0, filter: prefs.filter };
    if (closed) { pbmp.close(); return page; }
    if (replaceAt != null && pages[replaceAt]) {
      const old = pages[replaceAt];
      page.filter = old.filter;
      disposePage(old);
      pages[replaceAt] = page;
    } else pages.push(page);
    ensureRender(page);
    updateCount();
    if (mode === 'review') renderReview();
    return page;
  }

  async function addFiles(files: File[]) {
    const imgs = files.filter((f) => f.type.startsWith('image/') || /\.(jpe?g|png|webp|gif|bmp|heic|heif|avif)$/i.test(f.name));
    if (!imgs.length) { toast('Those files are not images.', 'warn'); return; }
    const at = retakeIndex;
    retakeIndex = null;
    adding++; root.classList.add('busy');
    const t = imgs.length > 1 ? toast(`Adding ${imgs.length} photos…`, 'info', 60000) : null;
    const firstNew = pages.length;
    let failed = 0;
    try {
      for (let i = 0; i < imgs.length; i++) {
        try { await addImage(imgs[i], i === 0 && at != null ? at : null); }
        catch (e) { failed++; console.warn('image skipped', e); }
      }
    } finally { adding--; root.classList.toggle('busy', adding > 0); t?.remove(); }
    if (failed) toast(`${failed} photo${failed === 1 ? '' : 's'} could not be read.`, 'warn');
    if (closed) return;
    cur = at != null ? at : Math.min(firstNew, pages.length - 1);
    setMode('review');
  }

  function addFromCamera() {
    if (camAvailable === false) captureInput.click();
    else setMode('camera');
  }

  // ------------------------------------------------------------------ rendering previews
  let chain: Promise<void> = Promise.resolve();
  function ensureRender(p: Page) {
    const k = pageKey(p);
    if (p.urlKey === k || p.pendingKey === k) return;
    p.pendingKey = k;
    chain = chain.then(async () => {
      if (closed || !pages.includes(p) || pageKey(p) !== k) return;
      const r = await render({ src: p.preview, quad: p.quad, rot: p.rot, filter: p.filter, maxSide: 1200, type: 'image/jpeg', quality: 0.85 });
      if (closed) return;
      if (p.url) URL.revokeObjectURL(p.url);
      p.url = URL.createObjectURL(r.blob); p.urlKey = k;
      refreshPage(p);
    }).catch((e) => { console.warn('render failed', e); }).finally(() => { if (p.pendingKey === k) p.pendingKey = undefined; });
  }

  function refreshPage(p: Page) {
    const i = pages.indexOf(p);
    const im = strip.querySelector<HTMLImageElement>(`[data-id="${p.id}"] img`);
    if (im && p.url) im.src = p.url;
    if (i === cur && mode === 'review') showCurrent();
    if (i === pages.length - 1) updateCount();
  }

  // ------------------------------------------------------------------ review
  function renderReview() {
    cur = Math.max(0, Math.min(cur, pages.length - 1));
    const has = pages.length > 0;
    reviewPane.classList.toggle('is-empty', !has);
    root.classList.toggle('no-pages', !has);
    [tCrop, tRot, tRetake, tDel, exportBtn].forEach((b) => ((b as HTMLButtonElement).disabled = !has));
    (tLeft as HTMLButtonElement).disabled = !has || cur === 0;
    (tRight as HTMLButtonElement).disabled = !has || cur >= pages.length - 1;
    allBtn.classList.toggle('hidden', pages.length < 2);
    addCamBtn.querySelector('span')!.textContent = camAvailable === false ? 'Take photo' : 'Camera';
    addCamBtn.classList.toggle('hidden', camAvailable === false && !coarse());
    renderEmpty();
    renderFilters();
    renderStrip();
    showCurrent();
    updateCount();
  }

  function renderEmpty() {
    const canCam = camAvailable !== false;
    empty.replaceChildren(
      h('div', { class: 'scan-empty-art' }, ic(ScanLine, 44)),
      h('h3', null, 'No pages yet'),
      h('p', null, canCam ? 'Scan with the camera or pick photos of your pages. The page outline is found automatically.'
        : 'Pick photos of your pages. The page outline is found automatically, and you can fix the corners.'),
      h('div', { class: 'scan-empty-btns' },
        canCam ? h('button', { type: 'button', class: 'primary big', onclick: () => setMode('camera') }, ic(Camera, 20), 'Use camera') : null,
        !canCam && coarse() ? h('button', { type: 'button', class: 'primary big', onclick: () => captureInput.click() }, ic(Camera, 20), 'Take photo') : null,
        h('button', { type: 'button', class: `${canCam || coarse() ? 'ghost' : 'primary'} big`, onclick: () => photosInput.click() }, ic(Images, 20), 'Add photos')));
  }

  function renderFilters() {
    const p = pages[cur];
    filterRow.replaceChildren(...FILTERS.map((f) => {
      const on = p ? p.filter === f.id : prefs.filter === f.id;
      return h('button', { type: 'button', class: `scan-chip ${on ? 'active' : ''}`, role: 'radio', 'aria-checked': String(on), disabled: !p, onclick: () => setFilter(f.id) }, f.label);
    }));
  }

  let dragFrom = -1;
  function renderStrip() {
    strip.replaceChildren(...pages.map((p, i) => {
      const b = h('button', {
        type: 'button', class: `scan-thumb ${i === cur ? 'active' : ''}`, role: 'option', 'aria-selected': String(i === cur),
        'aria-label': `Page ${i + 1}`, dataset: { id: p.id }, draggable: coarse() ? undefined : 'true',
        onclick: () => { cur = i; renderReview(); },
      }, h('img', { alt: '', src: p.url ?? undefined }), h('span', { class: 'scan-num' }, String(i + 1)));
      b.addEventListener('dragstart', (e) => { dragFrom = i; e.dataTransfer?.setData('text/plain', String(i)); b.classList.add('dragging'); });
      b.addEventListener('dragend', () => { dragFrom = -1; b.classList.remove('dragging'); strip.querySelectorAll('.drop-before,.drop-after').forEach((n) => n.classList.remove('drop-before', 'drop-after')); });
      b.addEventListener('dragover', (e) => {
        if (dragFrom < 0) return;
        e.preventDefault();
        const r = b.getBoundingClientRect();
        const after = e.clientX > r.left + r.width / 2;
        strip.querySelectorAll('.drop-before,.drop-after').forEach((n) => n.classList.remove('drop-before', 'drop-after'));
        b.classList.add(after ? 'drop-after' : 'drop-before');
      });
      b.addEventListener('drop', (e) => {
        if (dragFrom < 0) return;
        e.preventDefault();
        const r = b.getBoundingClientRect();
        let to = i + (e.clientX > r.left + r.width / 2 ? 1 : 0);
        const [p0] = pages.splice(dragFrom, 1);
        if (to > dragFrom) to--;
        pages.splice(to, 0, p0);
        cur = to; dragFrom = -1;
        renderReview();
      });
      return b;
    }));
    strip.querySelector('.scan-thumb.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  function showCurrent() {
    const p = pages[cur];
    if (!p) { previewImg.removeAttribute('src'); stage.classList.remove('busy'); return; }
    if (p.url) previewImg.src = p.url; else previewImg.removeAttribute('src');
    previewImg.alt = `Page ${cur + 1}`;
    stage.classList.toggle('busy', p.urlKey !== pageKey(p));
    ensureRender(p);
  }

  function setFilter(f: FilterId) {
    const p = pages[cur]; if (!p) return;
    p.filter = f; prefs.filter = f; savePrefs(prefs);
    renderFilters(); showCurrent();
  }
  function applyFilterToAll() {
    const p = pages[cur]; if (!p) return;
    for (const q of pages) { q.filter = p.filter; ensureRender(q); }
    toast(`${FILTERS.find((f) => f.id === p.filter)!.label} applied to all ${pages.length} pages`, 'ok', 1800);
    renderReview();
  }
  function rotate() { const p = pages[cur]; if (!p) return; p.rot = (p.rot + 1) % 4; showCurrent(); }
  function move(d: number) {
    const j = cur + d; if (j < 0 || j >= pages.length) return;
    [pages[cur], pages[j]] = [pages[j], pages[cur]]; cur = j; renderReview();
  }
  function retake() {
    if (!pages[cur]) return;
    retakeIndex = cur;
    if (camAvailable === false) captureInput.click(); else setMode('camera');
  }
  function removePage() {
    const p = pages[cur]; if (!p) return;
    pages.splice(cur, 1); disposePage(p);
    toast(`Page ${cur + 1} deleted`, 'info', 1600);
    if (cur >= pages.length) cur = pages.length - 1;
    renderReview();
  }
  function disposePage(p: Page) { if (p.url) URL.revokeObjectURL(p.url); p.pbmp.close(); }

  // ------------------------------------------------------------------ corner editor
  let cropPage: Page | null = null;
  let cropQuad: Quad = [...FULL] as Quad;
  let geo = { x: 0, y: 0, w: 1, h: 1 };      // image rectangle inside the crop stage (CSS px)
  const handles: SVGGElement[] = [];
  const shade = svgEl('path', { class: 'scan-shade', 'fill-rule': 'evenodd' });
  const outline = svgEl('polygon', { class: 'scan-outline' });
  cropSvg.append(shade, outline);
  for (let i = 0; i < 8; i++) {
    const g = svgEl('g', { class: i < 4 ? 'scan-handle' : 'scan-handle edge', 'data-i': i });
    g.append(svgEl('circle', { class: 'hit', r: 24 }), svgEl(i < 4 ? 'circle' : 'rect', i < 4 ? { class: 'dot', r: 11 } : { class: 'dot', x: -12, y: -5, width: 24, height: 10, rx: 5 }));
    handles.push(g); cropSvg.append(g);
  }

  function enterCrop() {
    const p = pages[cur]; if (!p) return;
    cropPage = p; cropQuad = p.quad.map((q) => ({ ...q })) as Quad;
    setMode('crop');
  }

  function layoutCrop() {
    if (mode !== 'crop' || !cropPage) return;
    const sw = cropStage.clientWidth, sh = cropStage.clientHeight, pad = coarse() ? 30 : 24;
    const iw = cropPage.pbmp.width, ih = cropPage.pbmp.height;
    const s = Math.max(0.01, Math.min((sw - 2 * pad) / iw, (sh - 2 * pad) / ih));
    geo = { w: iw * s, h: ih * s, x: (sw - iw * s) / 2, y: (sh - ih * s) / 2 };
    const dpr = Math.min(2, devicePixelRatio || 1);
    cropCanvas.width = Math.round(geo.w * dpr); cropCanvas.height = Math.round(geo.h * dpr);
    Object.assign(cropCanvas.style, { left: `${geo.x}px`, top: `${geo.y}px`, width: `${geo.w}px`, height: `${geo.h}px` });
    cropCanvas.getContext('2d')!.drawImage(cropPage.pbmp, 0, 0, cropCanvas.width, cropCanvas.height);
    cropSvg.setAttribute('viewBox', `0 0 ${sw} ${sh}`);
    drawCrop();
  }

  const toScreen = (p: Pt) => ({ x: geo.x + p.x * geo.w, y: geo.y + p.y * geo.h });
  function drawCrop() {
    const sw = cropStage.clientWidth, sh = cropStage.clientHeight;
    const pts = cropQuad.map(toScreen);
    const poly = pts.map((p) => `${p.x},${p.y}`).join(' ');
    outline.setAttribute('points', poly);
    shade.setAttribute('d', `M0 0H${sw}V${sh}H0Z M${pts.map((p) => `${p.x} ${p.y}`).join(' L')}Z`);
    const ok = isConvex(cropQuad.map((p) => ({ x: p.x * geo.w, y: p.y * geo.h })));
    cropSvg.classList.toggle('bad', !ok);
    for (let i = 0; i < 4; i++) handles[i].setAttribute('transform', `translate(${pts[i].x} ${pts[i].y})`);
    for (let i = 0; i < 4; i++) {
      const a = pts[i], b = pts[(i + 1) % 4];
      const ang = Math.atan2(b.y - a.y, b.x - a.x) * 180 / Math.PI;
      handles[4 + i].setAttribute('transform', `translate(${(a.x + b.x) / 2} ${(a.y + b.y) / 2}) rotate(${ang})`);
    }
  }

  let drag: { i: number; id: number; start: Pt; orig: Quad; touch: boolean } | null = null;
  cropSvg.addEventListener('pointerdown', (e) => {
    const g = (e.target as Element).closest<SVGGElement>('.scan-handle');
    if (!g) return;
    e.preventDefault();
    cropSvg.setPointerCapture(e.pointerId);
    drag = { i: Number(g.dataset.i ?? g.getAttribute('data-i')), id: e.pointerId, start: clientToImg(e), orig: cropQuad.map((q) => ({ ...q })) as Quad, touch: e.pointerType !== 'mouse' };
    g.classList.add('active');
    if (drag.touch) showLoupe(e);
  });
  cropSvg.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const p = clientToImg(e);
    const cl = (v: number) => Math.max(0, Math.min(1, v));
    if (drag.i < 4) cropQuad[drag.i] = { x: cl(p.x), y: cl(p.y) };
    else {
      const a = drag.i - 4, b = (a + 1) % 4;
      let dx = p.x - drag.start.x, dy = p.y - drag.start.y;
      // keep both corners inside the photo
      for (const k of [a, b]) { dx = Math.max(-drag.orig[k].x, Math.min(1 - drag.orig[k].x, dx)); dy = Math.max(-drag.orig[k].y, Math.min(1 - drag.orig[k].y, dy)); }
      cropQuad[a] = { x: drag.orig[a].x + dx, y: drag.orig[a].y + dy };
      cropQuad[b] = { x: drag.orig[b].x + dx, y: drag.orig[b].y + dy };
    }
    drawCrop();
    if (drag.touch) showLoupe(e);
  });
  const endDrag = (e: PointerEvent) => {
    if (!drag || e.pointerId !== drag.id) return;
    handles[drag.i].classList.remove('active');
    drag = null; loupe.classList.add('hidden');
  };
  cropSvg.addEventListener('pointerup', endDrag);
  cropSvg.addEventListener('pointercancel', endDrag);

  function clientToImg(e: PointerEvent): Pt {
    const r = cropStage.getBoundingClientRect();
    return { x: (e.clientX - r.left - geo.x) / geo.w, y: (e.clientY - r.top - geo.y) / geo.h };
  }

  function showLoupe(e: PointerEvent) {
    if (!cropPage || !drag) return;
    const r = cropStage.getBoundingClientRect();
    const focus = drag.i < 4 ? cropQuad[drag.i] : { x: (cropQuad[drag.i - 4].x + cropQuad[(drag.i - 3) % 4].x) / 2, y: (cropQuad[drag.i - 4].y + cropQuad[(drag.i - 3) % 4].y) / 2 };
    const size = 128, zoom = 2.5;
    const fx = e.clientX - r.left, fy = e.clientY - r.top;
    let lx = fx - size / 2, ly = fy - size - 56;
    if (ly < 4) ly = fy + 56;
    lx = Math.max(4, Math.min(r.width - size - 4, lx));
    Object.assign(loupe.style, { left: `${lx}px`, top: `${ly}px` });
    loupe.classList.remove('hidden');
    const x = loupe.getContext('2d')!;
    const L = loupe.width, iw = cropPage.pbmp.width, ih = cropPage.pbmp.height;
    const hs = (size / 2 / zoom) * (iw / geo.w);      // half the source window, in bitmap px
    const cx = focus.x * iw, cy = focus.y * ih;
    x.fillStyle = '#111'; x.fillRect(0, 0, L, L);
    x.imageSmoothingEnabled = true;
    // clip the source rectangle to the bitmap so every browser draws it
    const sx0 = Math.max(0, cx - hs), sy0 = Math.max(0, cy - hs), sx1 = Math.min(iw, cx + hs), sy1 = Math.min(ih, cy + hs);
    if (sx1 > sx0 && sy1 > sy0) {
      const k = L / (2 * hs);
      x.drawImage(cropPage.pbmp, sx0, sy0, sx1 - sx0, sy1 - sy0, (sx0 - (cx - hs)) * k, (sy0 - (cy - hs)) * k, (sx1 - sx0) * k, (sy1 - sy0) * k);
    }
    const map = (p: Pt) => ({ x: (p.x * iw - (cx - hs)) * (L / (2 * hs)), y: (p.y * ih - (cy - hs)) * (L / (2 * hs)) });
    x.strokeStyle = '#4dabf7'; x.lineWidth = 3; x.beginPath();
    cropQuad.map(map).forEach((p, i) => (i ? x.lineTo(p.x, p.y) : x.moveTo(p.x, p.y)));
    x.closePath(); x.stroke();
    x.strokeStyle = 'rgba(255,255,255,.9)'; x.lineWidth = 2;
    x.beginPath(); x.moveTo(L / 2 - 14, L / 2); x.lineTo(L / 2 + 14, L / 2); x.moveTo(L / 2, L / 2 - 14); x.lineTo(L / 2, L / 2 + 14); x.stroke();
  }

  function applyCrop() {
    if (!cropPage) return setMode('review');
    if (!isConvex(cropQuad.map((p) => ({ x: p.x * geo.w, y: p.y * geo.h })))) {
      toast('The corners cross over. Move them so the outline has four clear sides.', 'warn');
      return;
    }
    cropPage.quad = cropQuad.map((q) => ({ ...q })) as Quad;
    cropPage = null;
    setMode('review');
  }

  // ------------------------------------------------------------------ export
  function exportDialog() {
    if (!pages.length) return;
    const d = new Date();
    const name = h('input', { type: 'text', value: `Scan ${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}.${pad2(d.getMinutes())}`, 'aria-label': 'File name', maxlength: '100' }) as HTMLInputElement;
    const sizeSeg = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Page size' });
    const resSeg = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Resolution' });
    const seg = (el: HTMLElement, items: [string, boolean, () => void][]) => el.replaceChildren(...items.map(([label, on, fn]) =>
      h('button', { type: 'button', class: on ? 'active' : '', role: 'radio', 'aria-checked': String(on), onclick: () => { fn(); draw(); } }, label)));
    const q = h('input', { type: 'range', min: '40', max: '95', step: '5', value: String(prefs.quality), 'aria-label': 'Image quality' }) as HTMLInputElement;
    const qv = h('span', { class: 'scan-qv' });
    const ocr = h('input', { type: 'checkbox', checked: prefs.ocr }) as HTMLInputElement;
    const status = h('div', { class: 'scan-exp-status muted small', role: 'status' });
    const prog = h('progress', { class: 'scan-prog hidden', max: '1', value: '0' }) as HTMLProgressElement;
    const go = h('button', { type: 'button', class: 'primary' }, ic(FileDown, 18), 'Create PDF') as HTMLButtonElement;
    const hasPhotoFilters = () => pages.some((p) => p.filter !== 'bw');
    const draw = () => {
      seg(sizeSeg, [['Fit image', prefs.size === 'fit', () => { prefs.size = 'fit'; }], ['A4', prefs.size === 'a4', () => { prefs.size = 'a4'; }], ['Letter', prefs.size === 'letter', () => { prefs.size = 'letter'; }]]);
      seg(resSeg, [['Standard', !prefs.high, () => { prefs.high = false; }], ['High', prefs.high, () => { prefs.high = true; }]]);
      qv.textContent = `${q.value}%`;
      qField.classList.toggle('disabled', !hasPhotoFilters());
    };
    q.addEventListener('input', () => { prefs.quality = Number(q.value); draw(); });
    const qField = h('label', { class: 'field' }, h('span', null, 'JPEG quality ', qv), q);
    const dlg = modal('Save as PDF', h('div', { class: 'tool-dlg scan-exp' },
      h('label', { class: 'field' }, h('span', null, 'Name'), name),
      h('div', { class: 'field' }, h('span', null, 'Page size'), sizeSeg),
      h('div', { class: 'field' }, h('span', null, 'Resolution'), resSeg),
      qField,
      h('label', { class: 'field check' }, ocr, h('span', null, 'Make searchable (OCR): recognise the text so it can be searched and copied')),
      h('p', { class: 'muted small' }, `${pages.length} page${pages.length === 1 ? '' : 's'}. Black & white pages are stored losslessly; others as JPEG.`),
      prog, status,
      h('div', { class: 'row end' }, go)));
    draw();
    let running = false;
    dlg.addEventListener('cancel', (e) => { if (running) e.preventDefault(); });
    go.addEventListener('click', async () => {
      running = true; go.disabled = true; prog.classList.remove('hidden');
      prefs.ocr = ocr.checked; savePrefs(prefs);
      try {
        const bytes = await buildPdf(name.value.trim() || 'Scan', (i, n) => { status.textContent = `Processing page ${i + 1} of ${n}…`; prog.value = i / n; });
        prog.value = 1;
        exported = true;
        running = false;
        dlg.close();
        const fname = `${(name.value.trim() || 'Scan').replace(/[\\/:*?"<>|]+/g, '-').replace(/\.pdf$/i, '')}.pdf`;
        const doneOcr = ocr.checked;
        close(true, false);
        opts.onDone(bytes, fname, { ocr: doneOcr });
      } catch (e) {
        running = false; go.disabled = false;
        status.textContent = `Could not create the PDF: ${(e as Error).message}`;
      }
    });
  }

  async function buildPdf(docTitle: string, progress: (i: number, n: number) => void): Promise<Uint8Array> {
    const { PDFDocument } = await import('pdf-lib');
    const doc = await PDFDocument.create();
    doc.setTitle(docTitle); doc.setCreator('Polar Puppy'); doc.setProducer('Polar Puppy scanner');
    const maxSide = prefs.high ? 3000 : 2000;
    const n = pages.length;
    for (let i = 0; i < n; i++) {
      progress(i, n);
      const p = pages[i];
      const png = p.filter === 'bw';
      const r = await render({ src: p.full, quad: p.quad, rot: p.rot, filter: p.filter, maxSide, type: png ? 'image/png' : 'image/jpeg', quality: prefs.quality / 100 });
      const buf = new Uint8Array(await r.blob.arrayBuffer());
      const img = png ? await doc.embedPng(buf) : await doc.embedJpg(buf);
      const [pw, ph] = pageSizeFor(r.width, r.height, prefs.size);
      const k = Math.min(pw / r.width, ph / r.height);
      const page = doc.addPage([pw, ph]);
      page.drawImage(img, { x: (pw - r.width * k) / 2, y: (ph - r.height * k) / 2, width: r.width * k, height: r.height * k });
      await new Promise((res) => setTimeout(res, 0));
    }
    progress(n, n);
    return doc.save();
  }

  // ------------------------------------------------------------------ closing, keys, history
  const onKey = (e: KeyboardEvent) => {
    if (closed) return;
    if (document.querySelector('dialog[open]')) return;          // let the export dialog handle its keys
    const typing = (e.target as HTMLElement)?.closest?.('input, textarea, select, [contenteditable]');
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); back(); return; }
    if (typing) return;
    e.stopPropagation();                                          // keep the reader's shortcuts out of the scanner
    if (mode === 'camera' && (e.key === ' ' || e.key === 'Enter') && (e.target === root || e.target === document.body)) { e.preventDefault(); capture(); }
    if (mode === 'review' && pages.length) {
      if (e.key === 'ArrowLeft') { cur = Math.max(0, cur - 1); renderReview(); }
      else if (e.key === 'ArrowRight') { cur = Math.min(pages.length - 1, cur + 1); renderReview(); }
      else if (e.key === 'Delete') removePage();
      else if (e.key.toLowerCase() === 'r') rotate();
    }
  };
  /** Escape / system back: step back one level. Returns true if the scanner is still open. */
  function back(): boolean {
    if (mode === 'crop') { cropPage = null; setMode('review'); return true; }
    if (mode === 'camera' && pages.length) { retakeIndex = null; setMode('review'); return true; }
    return !close();
  }
  addEventListener('keydown', onKey, true);

  history.pushState({ ppScanner: true }, '');
  let ownState = true;
  const onPop = () => {
    ownState = false;
    if (back()) { history.pushState({ ppScanner: true }, ''); ownState = true; }
  };
  addEventListener('popstate', onPop);

  const ro = new ResizeObserver(() => { if (mode === 'crop') layoutCrop(); });
  ro.observe(body);
  const onVis = () => { if (mode === 'camera' && document.hidden) stopCamera(); else if (mode === 'camera' && !stream) startCamera(); };
  document.addEventListener('visibilitychange', onVis);

  /** Close the scanner. Returns true if it closed. */
  function close(force = false, cancelled = true): boolean {
    if (closed) return true;
    if (!force && pages.length && !exported && !confirm(`Discard ${pages.length} scanned page${pages.length === 1 ? '' : 's'}?`)) return false;
    closed = true;
    stopCamera();
    removeEventListener('keydown', onKey, true);
    removeEventListener('popstate', onPop);
    document.removeEventListener('visibilitychange', onVis);
    ro.disconnect();
    for (const p of pages) disposePage(p);
    pages.length = 0;
    shutdown();
    root.remove();
    if (ownState && history.state?.ppScanner) history.back();
    if (cancelled) opts.onCancel?.();
    return true;
  }

  // ------------------------------------------------------------------ start
  if (camAvailable === false) setMode('review'); else setMode('camera');
}

/** PDF page size in points for an image of w×h px. */
export function pageSizeFor(w: number, h: number, size: 'fit' | 'a4' | 'letter'): [number, number] {
  const land = w > h;
  const A4: [number, number] = [595.28, 841.89], LETTER: [number, number] = [612, 792];
  if (size === 'a4' || size === 'letter') { const [a, b] = size === 'a4' ? A4 : LETTER; return land ? [b, a] : [a, b]; }
  // "Fit image": the page takes the image's shape; documents that are (nearly) A4 or Letter get the exact size.
  const r = Math.min(w, h) / Math.max(w, h);
  for (const [a, b] of [A4, LETTER]) if (Math.abs(r - a / b) < 0.012) return land ? [b, a] : [a, b];
  const long = 842;
  return land ? [long, long * h / w] : [long * w / h, long];
}
