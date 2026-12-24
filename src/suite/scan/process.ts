// Decode → perspective-correct → filter → encode. Shared by the Worker and the main-thread fallback.
import { applyFilter, outputSize, rotateQuad, warpPerspective, type FilterId, type Quad, type RGBA } from './imgproc';

type AnyCanvas = OffscreenCanvas | HTMLCanvasElement;

export function makeCanvas(w: number, h: number): AnyCanvas {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  const c = document.createElement('canvas'); c.width = w; c.height = h; return c;
}

function ctx2d(c: AnyCanvas) {
  const x = (c as HTMLCanvasElement).getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D | null;
  if (!x) throw new Error('no 2d canvas');
  return x;
}

export async function encode(img: RGBA, type: string, quality: number): Promise<Blob> {
  const c = makeCanvas(img.width, img.height);
  ctx2d(c).putImageData(new ImageData(img.data as Uint8ClampedArray<ArrayBuffer>, img.width, img.height), 0, 0);
  if ('convertToBlob' in c) return c.convertToBlob({ type, quality });
  return new Promise((res, rej) => (c as HTMLCanvasElement).toBlob((b) => (b ? res(b) : rej(new Error('encode failed'))), type, quality));
}

export async function decode(src: Blob | ImageBitmap): Promise<RGBA> {
  const bmp = src instanceof Blob ? await createImageBitmap(src) : src;
  const c = makeCanvas(bmp.width, bmp.height);
  const x = ctx2d(c);
  x.drawImage(bmp, 0, 0);
  if (src instanceof Blob) bmp.close();
  return x.getImageData(0, 0, c.width, c.height);
}

export interface RenderJob {
  src: Blob | ImageBitmap;
  /** Corners as fractions (0..1) of the source image size. */
  quad: Quad;
  rot: number;
  filter: FilterId;
  maxSide: number;
  type: 'image/jpeg' | 'image/png';
  quality: number;
}
export interface RenderResult { blob: Blob; width: number; height: number }

export async function renderPage(job: RenderJob): Promise<RenderResult> {
  const img = await decode(job.src);
  const q = job.quad.map((p) => ({ x: p.x * img.width, y: p.y * img.height })) as Quad;
  const { w, h } = outputSize(q, img.width, img.height, job.maxSide);
  const r = ((job.rot % 4) + 4) % 4;
  const [W, H] = r % 2 ? [h, w] : [w, h];
  const out = warpPerspective(img, rotateQuad(q, r), W, H);
  applyFilter(out, job.filter);
  const blob = await encode(out, job.type, job.quality);
  return { blob, width: W, height: H };
}
