// Scanner worker: page detection and page rendering off the main thread.
import { detectQuad } from './imgproc';
import { renderPage, type RenderJob } from './process';

type Req = { id: number; op: 'detect'; width: number; height: number; buf: ArrayBuffer; maxSide: number } | { id: number; op: 'render'; job: RenderJob };

self.onmessage = async (e: MessageEvent<Req>) => {
  const m = e.data;
  try {
    if (m.op === 'detect') {
      const r = detectQuad({ width: m.width, height: m.height, data: new Uint8ClampedArray(m.buf) }, m.maxSide);
      postMessage({ id: m.id, ok: true, result: r });
    } else {
      if (typeof OffscreenCanvas === 'undefined') throw new Error('nocanvas');
      postMessage({ id: m.id, ok: true, result: await renderPage(m.job) });
    }
  } catch (err) {
    postMessage({ id: m.id, ok: false, error: String((err as Error)?.message ?? err) });
  }
};
