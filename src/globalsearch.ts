// Search across every PDF in the library: file names, page text (indexed in the background when a
// document is opened), notes, bookmarks, and annotation quotes/comments/tags.
import type { PdfDocumentObject } from '@embedpdf/models';
import type { Engine } from './engine';
import { idb } from './idb';
import { LibEntry, listLibrary, loadDocData, putEntry } from './library';
import { escapeRegex } from './model';

interface TextIndex { hash: string; pages: string[] }

export async function indexDocument(engine: Engine, entry: LibEntry, doc: PdfDocumentObject, isCurrent: () => boolean) {
  if (entry.textIndexed === entry.hash) return;
  const pages: string[] = [];
  for (const p of doc.pages) {
    if (!isCurrent()) return;            // document closed: try again next time
    const r = await engine.getPageTextRuns(doc, p).toPromise().catch(() => ({ runs: [] }));
    pages.push(r.runs.map((x) => x.text).join('').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim());
    if (p.index % 20 === 19) await new Promise((res) => setTimeout(res, 0));
  }
  await idb.set('kv', `text:${entry.id}`, { hash: entry.hash, pages } satisfies TextIndex);
  entry.textIndexed = entry.hash;
  await putEntry(entry, true); // device-only field
}

export const dropIndex = (id: string) => idb.del('kv', `text:${id}`);

export interface Hit { kind: 'name' | 'text' | 'note' | 'ann' | 'bookmark'; page?: number; annId?: string; before: string; match: string; after: string }
export interface DocHits { entry: LibEntry; hits: Hit[]; total: number }

function snippets(text: string, re: RegExp, max: number, kind: Hit['kind'], page?: number, annId?: string): { hits: Hit[]; total: number } {
  const hits: Hit[] = [];
  let total = 0;
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (!m[0]) { re.lastIndex++; continue; }
    total++;
    if (hits.length < max) hits.push({ kind, page, annId, before: text.slice(Math.max(0, m.index - 50), m.index), match: m[0], after: text.slice(m.index + m[0].length, m.index + m[0].length + 70) });
  }
  return { hits, total };
}

export async function searchAll(query: string, opts: { regex?: boolean; caseSensitive?: boolean } = {}): Promise<DocHits[]> {
  let re: RegExp;
  try { re = new RegExp(opts.regex ? query : escapeRegex(query), opts.caseSensitive ? 'g' : 'gi'); }
  catch { return []; }
  const out: DocHits[] = [];
  for (const entry of await listLibrary()) {
    const hits: Hit[] = [];
    let total = 0;
    const add = (r: { hits: Hit[]; total: number }) => { hits.push(...r.hits.slice(0, Math.max(0, 25 - hits.length))); total += r.total; };
    add(snippets(entry.name + (entry.meta?.title ? ` — ${entry.meta.title}` : '') + (entry.meta?.author ? ` · ${entry.meta.author}` : ''), re, 1, 'name'));
    if (entry.tags?.length) add(snippets(entry.tags.map((t) => `#${t}`).join(' '), re, 1, 'name'));
    const data = await loadDocData(entry).catch(() => null);
    if (data) {
      for (const a of data.annotations) add(snippets([a.quote, a.text, a.comment, ...(a.tags ?? []).map((t) => `#${t}`)].filter(Boolean).join(' — '), re, 2, 'ann', a.page, a.id));
      for (const b of data.bookmarks) add(snippets(b.title, re, 1, 'bookmark', b.page));
      if (data.notes) add(snippets(data.notes.replace(/\s+/g, ' '), re, 4, 'note'));
    }
    const idx = await idb.get<TextIndex>('kv', `text:${entry.id}`);
    if (idx) idx.pages.forEach((t, i) => add(snippets(t, re, 3, 'text', i)));
    if (total) out.push({ entry, hits, total });
  }
  return out.sort((a, b) => b.total - a.total);
}
