// Runs scanner jobs in a Worker when possible, otherwise on the main thread.
import { detectQuad, type Detection } from './imgproc';
import { renderPage, type RenderJob, type RenderResult } from './process';

let worker: Worker | null = null;
let workerBroken = false;
let renderInWorker = true;
let seq = 0;
const waiting = new Map<number, { res: (v: unknown) => void; rej: (e: Error) => void }>();

function getWorker(): Worker | null {
  if (workerBroken) return null;
  if (worker) return worker;
  try {
    worker = new Worker(new URL('./scan.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (e) => {
      const { id, ok, result, error } = e.data;
      const w = waiting.get(id); if (!w) return;
      waiting.delete(id);
      if (ok) w.res(result); else w.rej(new Error(error));
    };
    worker.onerror = () => {
      workerBroken = true;
      for (const w of waiting.values()) w.rej(new Error('worker failed'));
      waiting.clear(); worker?.terminate(); worker = null;
    };
  } catch { workerBroken = true; worker = null; }
  return worker;
}

function call<T>(msg: object, transfer: Transferable[] = []): Promise<T> {
  const w = getWorker();
  if (!w) return Promise.reject(new Error('no worker'));
  const id = ++seq;
  return new Promise<T>((res, rej) => { waiting.set(id, { res: res as (v: unknown) => void, rej }); w.postMessage({ id, ...msg }, transfer); });
}

export async function detect(img: ImageData, maxSide = 360): Promise<Detection> {
  if (getWorker()) {
    try { return await call<Detection>({ op: 'detect', width: img.width, height: img.height, buf: img.data.buffer, maxSide }, [img.data.buffer]); }
    catch { /* fall through only if the buffer is still ours */ if (img.data.byteLength === 0) throw new Error('detect failed'); }
  }
  return detectQuad(img, maxSide);
}

export async function render(job: RenderJob): Promise<RenderResult> {
  if (renderInWorker && getWorker()) {
    try { return await call<RenderResult>({ op: 'render', job }); }
    catch (e) { if ((e as Error).message === 'nocanvas') renderInWorker = false; else if (!workerBroken) throw e; }
  }
  await new Promise((r) => setTimeout(r, 0));
  return renderPage(job);
}

/** Free the worker (called when the scanner closes). */
export function shutdown() {
  worker?.terminate(); worker = null;
  for (const w of waiting.values()) w.rej(new Error('closed'));
  waiting.clear();
}
