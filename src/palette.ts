// Command palette (Ctrl+K): fuzzy-find any command, page, or annotation.
import { clear, h } from './ui';

export interface Command {
  id: string;
  label: string;
  group?: string;
  key?: string;              // shortcut shown on the right
  run: () => void;
  when?: () => boolean;
}

function score(q: string, s: string): number {
  if (!q) return 1;
  const t = s.toLowerCase();
  const i = t.indexOf(q);
  if (i >= 0) return 100 - i + (i === 0 || t[i - 1] === ' ' ? 30 : 0);
  // subsequence match
  let j = 0, gaps = 0;
  for (let k = 0; k < t.length && j < q.length; k++) { if (t[k] === q[j]) j++; else if (j) gaps++; }
  return j === q.length ? Math.max(1, 40 - gaps) : 0;
}

let open: HTMLDialogElement | null = null;

export function openPalette(commands: Command[], extra?: (q: string) => Command[]) {
  if (open) { open.close(); return; }
  const input = h('input', { class: 'pal-input', placeholder: 'Type a command, a page number, or text to find in your notes…', 'aria-label': 'Command' }) as HTMLInputElement;
  const list = h('div', { class: 'pal-list', role: 'listbox' });
  const dlg = h('dialog', { class: 'palette' }, input, list) as HTMLDialogElement;
  let items: Command[] = [];
  let active = 0;
  const avail = commands.filter((c) => !c.when || c.when());
  const draw = () => {
    const q = input.value.trim().toLowerCase();
    const ex = extra?.(input.value.trim()) ?? [];
    const fallback = ex.filter((c) => c.group === 'Search');
    items = [...ex.filter((c) => c.group !== 'Search'), ...avail
      .map((c) => ({ c, s: Math.max(score(q, c.label), score(q, `${c.group ?? ''} ${c.label}`) - 5) }))
      .filter((x) => x.s > 0).sort((a, b) => b.s - a.s).map((x) => x.c), ...fallback].slice(0, 60);
    active = Math.min(active, Math.max(0, items.length - 1));
    clear(list);
    items.forEach((c, i) => {
      const row = h('button', { class: `pal-item ${i === active ? 'active' : ''}`, type: 'button', role: 'option', onclick: () => run(i) },
        c.group ? h('span', { class: 'grp' }, c.group) : null, h('span', { class: 'lbl' }, c.label), c.key ? h('kbd', null, c.key) : null);
      row.addEventListener('pointermove', () => { if (active !== i) { active = i; mark(); } });
      list.append(row);
    });
    if (!items.length) list.append(h('p', { class: 'empty' }, 'No matching command.'));
  };
  const mark = () => list.querySelectorAll('.pal-item').forEach((el, i) => { el.classList.toggle('active', i === active); if (i === active) el.scrollIntoView({ block: 'nearest' }); });
  const run = (i: number) => { const c = items[i]; dlg.close(); if (c) setTimeout(() => c.run(), 0); };
  input.addEventListener('input', () => { active = 0; draw(); });
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'ArrowDown') { active = Math.min(items.length - 1, active + 1); mark(); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { active = Math.max(0, active - 1); mark(); e.preventDefault(); }
    else if (e.key === 'Enter') { run(active); e.preventDefault(); }
    else if (e.key === 'Escape') { dlg.close(); e.preventDefault(); }
  });
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
  dlg.addEventListener('close', () => { dlg.remove(); open = null; });
  document.body.append(dlg);
  open = dlg;
  dlg.showModal();
  draw();
  input.focus();
}

// ---------- Key names ----------

/** Normalised name for a key event: "g", "shift+g", "?", "ArrowRight", "ctrl+k". */
export function keyName(e: KeyboardEvent): string {
  let k = e.key;
  if (k.length === 1) k = k.toLowerCase();
  const letter = /^[a-z]$/.test(k);
  return `${e.ctrlKey || e.metaKey ? 'ctrl+' : ''}${e.altKey ? 'alt+' : ''}${e.shiftKey && (letter || k.length > 1) ? 'shift+' : ''}${k === ' ' ? 'space' : k}`;
}

export function prettyKey(k: string): string {
  return k.split(/\+(?=.)/).map((p) => (p.length <= 1 ? p.toUpperCase() : p[0].toUpperCase() + p.slice(1))).join('+').replace('Ctrl', /Mac/.test(navigator.platform) ? '⌘' : 'Ctrl');
}
