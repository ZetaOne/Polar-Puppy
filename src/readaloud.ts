// Read aloud with the browser's speech synthesis, highlighting each word as it is spoken.
import type { Viewer } from './viewer';

export type ReadState = 'idle' | 'playing' | 'paused';

export const ttsSupported = typeof speechSynthesis !== 'undefined';

export class ReadAloud {
  state: ReadState = 'idle';
  rate = 1;
  voice: SpeechSynthesisVoice | null = null;
  private page = 0;
  private gen = 0;

  constructor(private viewer: Viewer, private onState: (s: ReadState, page: number) => void) {}

  async start(page: number) {
    this.stop();
    this.page = page;
    const g = ++this.gen;
    this.set('playing');
    while (g === this.gen && this.page < this.viewer.pageCount) {
      const ok = await this.readPage(this.page, g);
      if (!ok || g !== this.gen) return;
      this.page++;
      if (this.page < this.viewer.pageCount) this.viewer.goTo(this.page, 0, true);
    }
    if (g === this.gen) this.stop();
  }

  pause() { if (this.state === 'playing') { speechSynthesis.pause(); this.set('paused'); } }
  resume() { if (this.state === 'paused') { speechSynthesis.resume(); this.set('playing'); } }
  stop() {
    this.gen++;
    speechSynthesis.cancel();
    this.viewer.setFlash(null);
    this.set('idle');
  }

  private set(s: ReadState) { this.state = s; this.onState(s, this.page); }

  /** Speak one page in sentence-sized chunks (long utterances stall in some browsers). */
  private async readPage(page: number, g: number): Promise<boolean> {
    const geo = await this.viewer.ensureGeo(page);
    const { text, map } = this.viewer.normText(geo);
    if (!text.trim()) return true;
    const chunks: [number, number][] = [];
    const re = /[^.!?;:]+[.!?;:]*\s*/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      let s = m.index; const end = m.index + m[0].length;
      while (end - s > 240) { const cut = text.lastIndexOf(' ', s + 240); const e = cut > s ? cut + 1 : s + 240; chunks.push([s, e]); s = e; }
      if (text.slice(s, end).trim()) chunks.push([s, end]);
    }
    for (const [s, e] of chunks) {
      if (g !== this.gen) return false;
      const ok = await new Promise<boolean>((resolve) => {
        const u = new SpeechSynthesisUtterance(text.slice(s, e));
        u.rate = this.rate;
        if (this.voice) u.voice = this.voice;
        u.onboundary = (ev) => {
          if (ev.name && ev.name !== 'word') return;
          const a = s + ev.charIndex;
          let b = a; while (b < e && text[b] !== ' ') b++;
          if (b <= a) return;
          const rects = this.viewer.rectsFor(geo, map[a], map[b - 1] + 1);
          this.viewer.setFlash(page, rects, 'tts-word', true);
        };
        u.onend = () => resolve(true);
        u.onerror = (ev) => resolve(ev.error === 'interrupted' || ev.error === 'canceled' ? false : true);
        speechSynthesis.speak(u);
      });
      if (!ok) return false;
    }
    return true;
  }
}
