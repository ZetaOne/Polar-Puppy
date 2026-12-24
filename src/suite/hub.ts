// The Tools page: a grid of every PDF tool (like an online PDF suite, but nothing leaves the device). Pick a
// tool, add files (one or many — everything runs as a batch), set options, run, then download, open or
// chain the results into another tool. Workflows save a chain of tools with their options to replay later.
import { h, icon, toast, modal } from '../ui';
import { download } from '../exporter';
import { TOOLS, GROUPS, byId, defaults, base, type ToolDef, type Opt, type Vals, type InFile, type OutFile, type SuiteHost, type Ctx, type StoredImage } from './tools';
import './suite.css';

interface Workflow { id: string; name: string; steps: { tool: string; vals: Vals }[] }
const WF_KEY = 'pp-workflows';
const loadWorkflows = (): Workflow[] => { try { return JSON.parse(localStorage.getItem(WF_KEY) ?? '[]'); } catch { return []; } };
const saveWorkflows = (w: Workflow[]) => localStorage.setItem(WF_KEY, JSON.stringify(w));
const RECENT_KEY = 'pp-tools-recent';

const fmtSize = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`);
const isPdf = (f: { name: string; type: string }) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name);
const available = (t: ToolDef, host: SuiteHost) => !t.needs || (t.needs === 'scan' ? !!host.scan : !!host.designForm);

let current: { close(): void } | null = null;

/** Open the Tools page, optionally straight into a tool with files already chosen. */
export function openTools(host: SuiteHost, start?: { tool?: string; files?: File[] }) {
  current?.close();
  const root = h('div', { class: 'suite', role: 'dialog', 'aria-label': 'PDF Tools', tabindex: '-1' });
  const body = h('div', { class: 'suite-body' });
  const crumbs = h('div', { class: 'suite-crumbs' });
  const search = h('input', { class: 'suite-search', type: 'search', placeholder: 'Search tools, e.g. merge, Word, password', 'aria-label': 'Search tools' }) as HTMLInputElement;
  let view: 'grid' | 'tool' = 'grid'; void view;
  let back: (() => void) | null = null;

  const close = () => { root.remove(); document.removeEventListener('keydown', onKey, true); current = null; };
  current = { close };
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || document.querySelector('.modal-backdrop, .popover')) return;
    e.preventDefault(); e.stopPropagation();
    if (back) back(); else close();
  };
  document.addEventListener('keydown', onKey, true);

  const bear = new URL('tools-bear.svg', document.baseURI).href;
  root.append(
    h('header', { class: 'suite-top' },
      h('button', { class: 'icon-btn', type: 'button', title: 'Back', 'aria-label': 'Back', onclick: () => (back ? back() : close()) }, icon('back')),
      h('div', { class: 'suite-title' }, icon('tools', 20), crumbs),
      h('div', { class: 'grow' }),
      h('button', { class: 'icon-btn', type: 'button', title: 'Close PDF Tools', 'aria-label': 'Close PDF Tools', onclick: close }, icon('x'))),
    frost(), body);
  document.body.append(root);
  root.focus();

  search.addEventListener('input', () => renderGrid(true));

  // ---------- Grid ----------
  function showGrid() {
    view = 'grid'; back = null;
    crumbs.replaceChildren(h('h2', null, 'PDF Tools'));
    renderGrid();
  }
  /** Night-sky banner with an aurora, falling snow, the polar bear at work, and the search box. */
  function hero(): HTMLElement {
    const flakes = Array.from({ length: 18 }, (_, i) => h('i', { style: `--x:${(i * 53) % 100}%;--d:${6 + ((i * 7) % 7)}s;--o:${-((i * 13) % 9)}s;--s:${3 + (i % 4)}px` }));
    const count = TOOLS.filter((t) => available(t, host)).length;
    // the static drawing shows at once; the 3-D bear replaces it when three.js has loaded
    const art = h('img', { src: bear, alt: '', class: 'den-bear' });
    import('./toolsbear3d').then((m) => art.isConnected && m.mountToolsBear(art)).catch(() => {});
    return h('section', { class: 'den-hero' },
      h('div', { class: 'aurora', 'aria-hidden': 'true' }, h('span'), h('span'), h('span')),
      h('div', { class: 'snow', 'aria-hidden': 'true' }, ...flakes),
      art,
      h('div', { class: 'den-text' },
        h('h1', null, 'PDF Tools'),
        h('p', null, `${count} tools for working with PDFs. Process one file or many at once. Everything runs on this device; nothing is uploaded.`),
        h('label', { class: 'den-search' }, icon('search', 18), search)));
  }
  function renderGrid(keepHero = false) {
    const q = search.value.trim().toLowerCase();
    const match = (t: ToolDef) => !q || `${t.title} ${t.desc} ${t.keywords ?? ''}`.toLowerCase().includes(q);
    const tile = (t: ToolDef) => h('button', { class: `tile g-${t.group}`, type: 'button', onclick: () => showTool(t) },
      h('span', { class: 'tool-ic' }, icon(t.icon, 20)), h('span', { class: 'tile-text' }, h('strong', null, t.title), h('span', { class: 'muted' }, t.desc)));
    const sections: HTMLElement[] = [];
    if (pending.length && !q) sections.push(h('p', { class: 'suite-pending' }, icon('pdf', 16), `Pick a tool to use with “${pending[0].name}”.`));
    const recent = (JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]') as string[]).map(byId).filter((t): t is ToolDef => !!t && available(t, host));
    if (!q && recent.length) sections.push(h('div', { class: 'den-recent' }, h('span', { class: 'muted' }, icon('history', 15), 'Recently used'),
      ...recent.slice(0, 6).map((t) => h('button', { class: `qt-chip g-${t.group}`, type: 'button', onclick: () => showTool(t) }, icon(t.icon, 15), t.title))));
    for (const [g, name, ic, blurb] of GROUPS) {
      const list = TOOLS.filter((t) => t.group === g && available(t, host) && match(t));
      if (!list.length) continue;
      sections.push(h('section', { class: `floe g-${g}` },
        h('header', { class: 'floe-head' }, h('span', { class: 'floe-ic' }, icon(ic, 20)),
          h('div', null, h('h3', null, name), h('p', { class: 'muted' }, blurb))),
        h('div', { class: 'tile-grid' }, ...list.map(tile))));
    }
    const wfs = loadWorkflows().filter((w) => !q || w.name.toLowerCase().includes(q));
    if (!q || wfs.length) sections.push(h('section', { class: 'floe g-wf' },
      h('header', { class: 'floe-head' }, h('span', { class: 'floe-ic' }, icon('workflow', 20)),
        h('div', null, h('h3', null, 'Workflows'),
          h('p', { class: 'muted' }, 'Save a chain of tools — say Rotate → Compress → Add page numbers — and run it on any number of files in one go.'))),
      h('div', { class: 'tile-grid' },
        ...wfs.map((w) => h('div', { class: 'tile g-wf wf' },
          h('button', { class: 'wf-main', type: 'button', onclick: () => showWorkflow(w) },
            h('span', { class: 'tool-ic' }, icon('workflow', 20)), h('span', { class: 'tile-text' }, h('strong', null, w.name),
              h('span', { class: 'muted' }, w.steps.map((s) => byId(s.tool)?.title ?? s.tool).join(' → ')))),
          h('div', { class: 'wf-acts' },
            h('button', { class: 'link', type: 'button', onclick: () => editWorkflow(w) }, 'Edit'),
            h('button', { class: 'link', type: 'button', onclick: () => { if (confirm(`Delete the workflow “${w.name}”?`)) { saveWorkflows(loadWorkflows().filter((x) => x.id !== w.id)); renderGrid(); } } }, 'Delete')))),
        h('button', { class: 'tile g-new', type: 'button', onclick: () => editWorkflow(null) },
          h('span', { class: 'tool-ic' }, icon('plus', 20)), h('span', { class: 'tile-text' }, h('strong', null, 'New workflow'), h('span', { class: 'muted' }, 'Chain tools and save them for later.'))))));
    if (q && !sections.some((x) => x.classList.contains('floe') && !x.classList.contains('g-wf'))) sections.unshift(h('p', { class: 'muted suite-empty' }, `No tool matches “${search.value}”. Try “word”, “merge” or “password”.`));
    sections.push(h('p', { class: 'muted small suite-foot' }, icon('snowflake', 14), 'Everything runs in this browser. Your files never leave your computer.'));
    const wrap = body.querySelector<HTMLElement>('.suite-grid-wrap');
    if (keepHero && wrap) { wrap.replaceChildren(wrap.querySelector('.den-hero')!, ...sections); return; }
    body.replaceChildren(h('div', { class: 'suite-grid-wrap' }, hero(), ...sections));
    body.scrollTop = 0;
  }

  // ---------- A tool (or a workflow) ----------
  let pending = start?.files ?? [];      // files handed in with the page (e.g. the open document): used by the first tool picked
  function showTool(t: ToolDef, files: File[] = []) {
    if (!files.length && pending.length && t.kind === 'pdf') { files = pending.filter(isPdf); }
    pending = [];
    const recent = [t.id, ...(JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]') as string[]).filter((x) => x !== t.id)].slice(0, 8);
    localStorage.setItem(RECENT_KEY, JSON.stringify(recent));
    if (t.id === 'scan' && host.scan) { close(); host.scan(); return; }
    openRunner({ title: t.title, icon: t.icon, desc: t.desc, group: t.group, accept: t.accept, kind: t.kind, min: t.min ?? 1, max: t.max, noFiles: t.noFiles, action: t.action ?? 'Run', steps: [{ tool: t, vals: defaults(t) }], editable: true }, files);
  }
  function showWorkflow(w: Workflow, files: File[] = []) {
    const steps = w.steps.map((s) => ({ tool: byId(s.tool)!, vals: { ...defaults(byId(s.tool)!), ...s.vals } })).filter((s) => s.tool);
    if (!steps.length) { toast('This workflow has no steps.', 'warn'); return; }
    openRunner({ title: w.name, icon: 'workflow', desc: steps.map((s) => s.tool.title).join(' → '), group: 'wf', accept: 'application/pdf,.pdf', kind: 'pdf', min: 1, action: 'Run workflow', steps, editable: false }, files);
  }

  interface RunSpec { title: string; icon: string; desc: string; group: string; accept: string; kind?: string; min: number; max?: number; noFiles?: boolean; action: string; steps: { tool: ToolDef; vals: Vals }[]; editable: boolean }

  function openRunner(spec: RunSpec, initial: File[]) {
    view = 'tool'; back = showGrid;
    crumbs.replaceChildren(h('button', { class: 'link', type: 'button', onclick: showGrid }, 'PDF Tools'), h('span', { class: 'muted' }, ' / '), h('h2', null, spec.title));
    const files: File[] = [];
    const first = spec.steps[0].tool;
    const fileList = h('ol', { class: 'suite-files' });
    const results = h('div', { class: 'suite-results' });
    const status = h('p', { class: 'muted tool-status', 'aria-live': 'polite' });
    const runBtn = h('button', { class: 'primary big aurora-btn', type: 'button' }, icon(spec.icon, 18), spec.action) as HTMLButtonElement;
    const picker = h('input', { type: 'file', accept: spec.accept, multiple: spec.max !== 1, hidden: true }) as HTMLInputElement;
    picker.onchange = () => { addFiles([...(picker.files ?? [])]); picker.value = ''; };
    const addBtn = h('button', { class: 'ghost', type: 'button', onclick: () => picker.click() }, icon('plus', 16), spec.max === 1 ? 'Choose file' : 'Add files');
    const drop = h('div', { class: 'suite-drop' },
      h('div', { class: 'suite-drop-in' }, icon('upload', 30),
        h('strong', null, spec.max === 1 ? `Choose a ${kindName(spec.kind)}` : `Choose ${kindName(spec.kind)}s`),
        h('span', { class: 'muted' }, `or drop ${spec.max === 1 ? 'it' : 'them'} here`),
        h('button', { class: 'primary', type: 'button', onclick: () => picker.click() }, icon('open', 16), 'Select files')));

    function addFiles(list: File[]) {
      const ok = list.filter((f) => spec.kind === 'pdf' ? isPdf(f) : spec.kind === 'image' ? f.type.startsWith('image/') : true);
      if (ok.length < list.length) toast(`Skipped ${list.length - ok.length} file${list.length - ok.length === 1 ? '' : 's'} of the wrong type.`, 'warn');
      files.push(...ok);
      if (spec.max && files.length > spec.max) { files.splice(0, files.length - spec.max); }
      drawFiles();
    }
    function drawFiles() {
      fileList.replaceChildren(...files.map((f, i) => h('li', null,
        h('span', { class: 'f-ic' }, icon(isPdf(f) ? 'pdf' : f.type.startsWith('image/') ? 'fileImage' : 'md', 16)),
        h('span', { class: 'f-name', title: f.name }, f.name), h('span', { class: 'muted f-size' }, fmtSize(f.size)),
        files.length > 1 ? h('button', { class: 'icon-btn sm', type: 'button', title: 'Move up', 'aria-label': `Move ${f.name} up`, disabled: i === 0, onclick: () => { [files[i - 1], files[i]] = [files[i], files[i - 1]]; drawFiles(); } }, icon('up', 15)) : null,
        h('button', { class: 'icon-btn sm', type: 'button', title: 'Remove', 'aria-label': `Remove ${f.name}`, onclick: () => { files.splice(i, 1); drawFiles(); } }, icon('x', 15)))));
      drop.hidden = files.length > 0;
      filesBox.hidden = !files.length;
      const need = spec.min - files.length;
      runBtn.disabled = need > 0 && !spec.noFiles;
      status.textContent = need > 0 && files.length ? `Add ${need} more file${need === 1 ? '' : 's'}.` : '';
      addBtn.hidden = spec.max === 1 && files.length >= 1;
    }

    // options
    const optsBox = h('div', { class: 'suite-opts' });
    const forms = spec.steps.map((s, i) => {
      const f = optionsForm(s.tool, s.vals);
      if (f.el.childElementCount) optsBox.append(spec.steps.length > 1 ? h('details', { class: 'wf-step', open: i === 0 }, h('summary', null, `${i + 1}. ${s.tool.title}`), f.el) : f.el);
      return f;
    });
    if (spec.steps.length > 1 && !optsBox.childElementCount) optsBox.append(h('p', { class: 'muted' }, spec.desc));

    const filesBox = h('div', { class: 'suite-filebox' }, h('div', { class: 'row between' }, h('h3', null, 'Files'), addBtn), fileList,
      spec.min > 1 || spec.steps.length > 1 || first.mode === 'each' ? h('p', { class: 'muted small' }, first.mode === 'all' ? 'Files are used in this order — use ↑ to reorder.' : 'Each file is processed separately.') : null);

    let running = false, cancel = false;
    runBtn.addEventListener('click', async () => {
      if (running) { cancel = true; runBtn.textContent = 'Stopping…'; return; }
      const vals = forms.map((f) => f.values());
      for (const [i, s] of spec.steps.entries()) {
        const missing = (s.tool.opts ?? []).find((o) => 'required' in o && o.required && (!o.show || o.show(vals[i])) && !vals[i][o.k]);
        if (missing) { toast(`Fill in “${missing.label}”${spec.steps.length > 1 ? ` (step ${i + 1})` : ''}.`, 'warn'); return; }
      }
      const ctx: Ctx = { engine: host.engine, host, progress: (m) => (status.textContent = m), cancelled: () => cancel };
      if (first.mode === 'launch') {
        try { await first.launch?.(files, vals[0], ctx); if (first.id !== 'compare') close(); } catch (e) { toast((e as Error).message, 'error'); }
        return;
      }
      running = true; cancel = false;
      runBtn.classList.add('busy'); runBtn.replaceChildren(icon('stop', 16), 'Stop');
      results.replaceChildren();
      const outs: OutFile[] = [];
      const errors: string[] = [];
      try {
        let inputs: InFile[] = await Promise.all(files.map(async (f) => ({ name: f.name, bytes: await f.arrayBuffer(), type: f.type || (isPdf(f) ? 'application/pdf' : '') })));
        for (const [si, s] of spec.steps.entries()) {
          if (cancel) break;
          const step = spec.steps.length > 1 ? `Step ${si + 1}/${spec.steps.length} (${s.tool.title}): ` : '';
          const next: OutFile[] = [];
          if (s.tool.mode === 'all') {
            ctx.progress = (m) => (status.textContent = step + m);
            const ready = await unlockAll(inputs, s.tool);
            next.push(...await s.tool.runAll!(ready, vals[si], ctx));
          } else {
            for (const [k, f] of inputs.entries()) {
              if (cancel) break;
              const pre = `${step}${inputs.length > 1 ? `File ${k + 1} of ${inputs.length} — ` : ''}`;
              ctx.progress = (m) => (status.textContent = pre + m);
              ctx.progress('Working…');
              try {
                const [ready] = await unlockAll([f], s.tool);
                next.push(...await s.tool.run!(ready, vals[si], ctx));
              } catch (e) {
                const msg = (e as Error).message ?? String(e);
                if (msg !== 'cancelled') errors.push(`${f.name}: ${msg}`);
                console.error(e);
              }
            }
          }
          inputs = next.map((o) => ({ name: o.name, bytes: o.bytes instanceof Uint8Array ? o.bytes.slice().buffer as ArrayBuffer : o.bytes, type: o.type }));
          if (si === spec.steps.length - 1) outs.push(...next);
          else if (spec.steps.length > 1) {
            // keep the original names through a workflow; only the last step names the output
            inputs.forEach((x, i) => (x.name = files[i] ? files[i].name : x.name));
          }
        }
        if (spec.steps.length > 1) outs.forEach((o, i) => { if (files[i] && o.type === 'application/pdf') o.name = `${base(files[i].name)} (${spec.title}).pdf`; });
        status.textContent = cancel ? 'Stopped.' : outs.length ? `Done — ${outs.length} file${outs.length === 1 ? '' : 's'} ready.` : '';
        showResults(outs, errors);
      } catch (e) {
        const msg = (e as Error).message ?? String(e);
        if (msg !== 'cancelled') { console.error(e); toast(`${spec.title} failed: ${msg}`, 'error', 7000); }
        status.textContent = '';
      } finally {
        running = false; runBtn.classList.remove('busy'); runBtn.replaceChildren(icon(spec.icon, 18), spec.action);
      }
    });

    /** Password-protected inputs: ask for the password once and unlock them first, unless the tool handles it. */
    async function unlockAll(list: InFile[], tool: ToolDef): Promise<InFile[]> {
      if (tool.keepEncrypted || tool.kind !== 'pdf') return list;
      const ops = await import('./ops');
      const out: InFile[] = [];
      for (const f of list) {
        if (!isPdf(f) || !(await ops.isEncrypted(f.bytes))) { out.push(f); continue; }
        let pw = '';
        for (let attempt = 0; ; attempt++) {
          try { out.push({ ...f, bytes: await ops.unlockPdf(host.engine, f.bytes, pw) }); break; }
          catch (e) {
            if (attempt > 4) throw e;
            const p = await host.askPassword(f.name, attempt > 0);
            if (p === null) throw new Error('cancelled');
            pw = p;
          }
        }
      }
      return out;
    }

    function showResults(outs: OutFile[], errors: string[]) {
      const blobs = outs.map((o) => new Blob([o.bytes as BlobPart], { type: o.type }));
      const total = blobs.reduce((n, b) => n + b.size, 0);
      const rows = outs.map((o, i) => h('li', null,
        h('span', { class: 'f-ic' }, icon(o.type === 'application/pdf' ? 'pdf' : o.type.startsWith('image/') ? 'fileImage' : extIcon(o.name), 16)),
        h('span', { class: 'f-name', title: o.name }, o.name, o.note ? h('small', { class: 'muted f-note' }, o.note) : null),
        h('span', { class: 'muted f-size' }, fmtSize(blobs[i].size)),
        o.type === 'application/pdf' ? h('button', { class: 'ghost small', type: 'button', title: 'Open in Polar Puppy', onclick: async () => { await host.openInReader(new File([blobs[i]], o.name, { type: o.type })); close(); } }, icon('book', 15), h('span', null, 'Open')) : null,
        h('button', { class: 'ghost small', type: 'button', title: 'Download', onclick: () => download(blobs[i], o.name) }, icon('download', 15), h('span', null, 'Download'))));
      const pdfOuts = outs.filter((o) => o.type === 'application/pdf');
      results.replaceChildren(...[
        outs.length ? h('div', { class: 'suite-done' },
          h('div', { class: 'row between wrap' }, h('h3', null, icon('selectAll', 18), outs.length === 1 ? 'Your file is ready' : `${outs.length} files ready`, h('span', { class: 'muted small' }, ` · ${fmtSize(total)}`)),
            h('div', { class: 'row wrap' },
              outs.length > 1 ? h('button', { class: 'primary', type: 'button', onclick: () => saveAll(outs, blobs, spec.title) }, icon('zip', 16), 'Download all (.zip)') : h('button', { class: 'primary', type: 'button', onclick: () => download(blobs[0], outs[0].name) }, icon('download', 16), 'Download'),
              outs.length > 1 && 'showDirectoryPicker' in window ? h('button', { class: 'ghost', type: 'button', onclick: () => saveToFolder(outs, blobs) }, icon('folder', 16), 'Save to folder…') : null,
              pdfOuts.length ? h('button', { class: 'ghost', type: 'button', title: 'Use the results as input for another tool', onclick: () => chain(pdfOuts) }, icon('forward', 16), 'Continue with…') : null)),
          h('ol', { class: 'suite-files out' }, ...rows)) : null,
        errors.length ? h('div', { class: 'suite-errors' }, h('strong', null, `${errors.length} file${errors.length === 1 ? '' : 's'} failed`), h('ul', null, ...errors.map((e) => h('li', null, e)))) : null,
      ].filter((x): x is HTMLDivElement => !!x));
      results.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }

    function chain(outs: OutFile[]) {
      const asFiles = outs.map((o) => new File([o.bytes as BlobPart], o.name, { type: o.type }));
      const list = h('div', { class: 'chain-list' }, ...TOOLS.filter((t) => t.kind === 'pdf' && available(t, host) && (!t.max || t.max >= asFiles.length) && t.id !== first.id)
        .map((t) => h('button', { class: `chain-item g-${t.group}`, type: 'button', onclick: () => { dlg.close(); showTool(t, asFiles); } }, h('span', { class: 'tool-ic' }, icon(t.icon, 16)), t.title)));
      const dlg = modal('Continue with another tool', h('div', null, h('p', { class: 'muted' }, `Use ${asFiles.length === 1 ? 'the result' : `the ${asFiles.length} results`} as input for:`), list), { wide: true });
    }

    body.replaceChildren(h('div', { class: `suite-tool g-${spec.group}` },
      h('div', { class: 'suite-tool-head' }, h('span', { class: 'tool-ic big' }, icon(spec.icon, 28)), h('div', null, h('h2', null, spec.title), h('p', { class: 'muted' }, spec.desc))),
      spec.noFiles ? null : drop, spec.noFiles ? null : filesBox, optsBox,
      h('div', { class: 'suite-run' }, status, runBtn),
      results, picker,
      spec.steps.length === 1 && first.pipe ? h('p', { class: 'muted small' }, h('button', { class: 'link', type: 'button', onclick: () => editWorkflow({ id: '', name: '', steps: [{ tool: first.id, vals: forms[0].values() }] }) }, 'Save as the start of a workflow…')) : null));
    // drag & drop anywhere in the tool view
    const zone = body.firstElementChild as HTMLElement;
    zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('over'); });
    zone.addEventListener('dragleave', (e) => { if (e.target === zone) zone.classList.remove('over'); });
    zone.addEventListener('drop', (e) => { e.preventDefault(); zone.classList.remove('over'); addFiles([...(e.dataTransfer?.files ?? [])]); });
    addFiles(initial);
    drawFiles();
    if (spec.noFiles) runBtn.disabled = false;
  }

  // ---------- Workflow editor ----------
  function editWorkflow(w: Workflow | null) {
    const draft: Workflow = w ? structuredClone(w) : { id: '', name: '', steps: [] };
    const name = h('input', { value: draft.name, placeholder: 'e.g. Prepare for printing' }) as HTMLInputElement;
    const list = h('div', { class: 'wf-steps' });
    const pipes = TOOLS.filter((t) => t.pipe && available(t, host));
    const add = h('select', null, h('option', { value: '' }, 'Add a step…'), ...pipes.map((t) => h('option', { value: t.id }, t.title))) as HTMLSelectElement;
    let forms: { values(): Vals }[] = [];
    const draw = () => {
      forms = [];
      list.replaceChildren(...draft.steps.map((s, i) => {
        const t = byId(s.tool)!;
        const f = optionsForm(t, { ...defaults(t), ...s.vals });
        forms.push(f);
        return h('div', { class: 'wf-step-edit' },
          h('div', { class: 'row between' }, h('strong', null, `${i + 1}. ${t.title}`),
            h('div', { class: 'row' },
              h('button', { class: 'icon-btn sm', type: 'button', title: 'Move up', disabled: i === 0, onclick: () => { sync(); [draft.steps[i - 1], draft.steps[i]] = [draft.steps[i], draft.steps[i - 1]]; draw(); } }, icon('up', 15)),
              h('button', { class: 'icon-btn sm', type: 'button', title: 'Remove step', onclick: () => { sync(); draft.steps.splice(i, 1); draw(); } }, icon('x', 15)))),
          f.el);
      }));
      if (!draft.steps.length) list.append(h('p', { class: 'muted' }, 'No steps yet. Each step takes the PDF from the step before.'));
    };
    const sync = () => forms.forEach((f, i) => (draft.steps[i].vals = f.values()));
    add.onchange = () => { if (add.value) { sync(); const t = byId(add.value)!; draft.steps.push({ tool: t.id, vals: defaults(t) }); add.value = ''; draw(); } };
    draw();
    const dlg = modal(w?.id ? 'Edit workflow' : 'New workflow', h('div', { class: 'tool-dlg' },
      h('label', { class: 'field' }, h('span', null, 'Name'), name), list, add,
      h('div', { class: 'row end' },
        h('button', { class: 'ghost', type: 'button', onclick: () => dlg.close() }, 'Cancel'),
        h('button', { class: 'primary', type: 'button', onclick: () => {
          sync();
          if (!draft.steps.length) { toast('Add at least one step.', 'warn'); return; }
          draft.name = name.value.trim() || draft.steps.map((s) => byId(s.tool)?.title).join(' → ');
          const all = loadWorkflows();
          if (!draft.id) { draft.id = crypto.randomUUID(); all.push(draft); } else all.splice(all.findIndex((x) => x.id === draft.id), 1, draft);
          saveWorkflows(all);
          dlg.close();
          toast(`Saved the workflow “${draft.name}”.`, 'ok');
          showGrid();
        } }, 'Save workflow'))), { wide: true });
    name.focus();
  }

  // start
  const t = start?.tool ? byId(start.tool) : null;
  if (t && available(t, host)) { showGrid(); showTool(t, start?.files ?? []); }
  else if (start?.files?.length) { showGrid(); }
  else showGrid();
  return { close };
}

const kindName = (k?: string) => (k === 'image' ? 'image' : k === 'office' ? 'document' : k === 'pdf' ? 'PDF' : 'file');
function extIcon(name: string) {
  const e = name.split('.').pop()?.toLowerCase();
  return e === 'docx' ? 'word' : e === 'xlsx' ? 'xlsx' : e === 'pptx' ? 'present' : e === 'zip' ? 'zip' : e === 'html' ? 'html' : 'md';
}

// ---------- Options form (declarative → DOM, and back) ----------

function optionsForm(t: ToolDef, vals: Vals): { el: HTMLElement; values(): Vals } {
  const v: Vals = { ...vals };
  const el = h('div', { class: 'opt-grid' });
  const rows: { o: Opt; row: HTMLElement }[] = [];
  const refresh = () => rows.forEach(({ o, row }) => (row.hidden = !!o.show && !o.show(v)));
  for (const o of t.opts ?? []) {
    let input: HTMLElement;
    const set = (x: unknown) => { v[o.k] = x; refresh(); };
    switch (o.type) {
      case 'select': {
        const s = h('select', null, ...o.choices.map(([val, l]) => h('option', { value: val, selected: val === v[o.k] }, l))) as HTMLSelectElement;
        s.onchange = () => set(s.value); input = s; break;
      }
      case 'number': {
        const n = h('input', { type: 'number', value: String(v[o.k] ?? o.def), step: String(o.step ?? 1), ...(o.min !== undefined ? { min: String(o.min) } : {}), ...(o.max !== undefined ? { max: String(o.max) } : {}) }) as HTMLInputElement;
        n.oninput = () => set(n.value === '' ? o.def : +n.value); input = n; break;
      }
      case 'check': {
        const c = h('input', { type: 'checkbox', checked: !!v[o.k] }) as HTMLInputElement;
        c.onchange = () => set(c.checked);
        const row = h('label', { class: 'field check opt-wide' }, c, h('span', null, o.label), o.hint ? h('small', { class: 'muted' }, o.hint) : null);
        rows.push({ o, row }); el.append(row); continue;
      }
      case 'color': {
        const c = h('input', { type: 'color', value: v[o.k] ?? o.def }) as HTMLInputElement;
        c.oninput = () => set(c.value); input = c; break;
      }
      case 'range': {
        const out = h('output', null);
        const r = h('input', { type: 'range', min: String(o.min), max: String(o.max), step: String(o.step), value: String(v[o.k] ?? o.def) }) as HTMLInputElement;
        const show = () => (out.textContent = o.pct ? `${Math.round(+r.value * 100)}%` : r.value);
        r.oninput = () => { set(+r.value); show(); }; show();
        input = h('div', { class: 'range-row' }, r, out); break;
      }
      case 'image': {
        const name = h('span', { class: 'muted' }, (v[o.k] as StoredImage | null)?.name ?? 'No image chosen');
        const prev = h('img', { class: 'opt-img', alt: '', hidden: !v[o.k] }) as HTMLImageElement;
        if (v[o.k]) prev.src = `data:${v[o.k].type};base64,${v[o.k].data}`;
        const pick = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/svg+xml', hidden: true }) as HTMLInputElement;
        pick.onchange = async () => {
          const f = pick.files?.[0]; if (!f) return;
          if (f.size > 4 * 1048576) { toast('Please choose an image under 4 MB.', 'warn'); return; }
          let bytes = new Uint8Array(await f.arrayBuffer()), type = f.type;
          if (!/png|jpe?g/.test(type)) {          // SVG/WebP → PNG so pdf-lib can embed it
            const bmp = await createImageBitmap(f).catch(() => null);
            const img = bmp ?? await new Promise<HTMLImageElement>((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = URL.createObjectURL(f); });
            const c = document.createElement('canvas'); c.width = Math.max(1, (img as ImageBitmap).width || 800); c.height = Math.max(1, (img as ImageBitmap).height || 800);
            c.getContext('2d')!.drawImage(img as CanvasImageSource, 0, 0, c.width, c.height);
            bytes = new Uint8Array(await (await new Promise<Blob>((r) => c.toBlob((b) => r(b!), 'image/png'))).arrayBuffer()); type = 'image/png';
          }
          let bin = ''; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
          set({ name: f.name, type, data: btoa(bin) } satisfies StoredImage);
          name.textContent = f.name; prev.src = `data:${type};base64,${btoa(bin)}`; prev.hidden = false;
        };
        input = h('div', { class: 'row' }, prev, h('button', { class: 'ghost small', type: 'button', onclick: () => pick.click() }, icon('image', 15), 'Choose image…'), name, pick); break;
      }
      default: {   // text, password, pages
        const tx = h('input', { type: o.type === 'password' ? 'password' : 'text', value: v[o.k] ?? '', placeholder: o.placeholder ?? '', autocomplete: o.type === 'password' ? 'new-password' : 'off' }) as HTMLInputElement;
        tx.oninput = () => set(tx.value); input = tx;
      }
    }
    const row = h('label', { class: 'field' }, h('span', null, o.label), input, o.hint ? h('small', { class: 'muted' }, o.hint) : null);
    rows.push({ o, row }); el.append(row);
  }
  refresh();
  return { el, values: () => ({ ...v }) };
}

// ---------- Saving many files ----------

async function saveAll(outs: OutFile[], blobs: Blob[], title: string) {
  const { zipSync } = await import('fflate');
  const entries: Record<string, Uint8Array> = {};
  const used = new Set<string>();
  for (const [i, o] of outs.entries()) {
    let n = o.name, k = 2;
    while (used.has(n)) n = o.name.replace(/(\.[^.]+)?$/, ` (${k++})$1`);
    used.add(n);
    entries[n] = new Uint8Array(await blobs[i].arrayBuffer());
  }
  const zip = zipSync(entries, { level: 0 });         // PDFs and images are already compressed
  download(new Blob([zip as BlobPart], { type: 'application/zip' }), `${title.replace(/[\\/:*?"<>|]/g, '')} - ${outs.length} files.zip`);
}

async function saveToFolder(outs: OutFile[], blobs: Blob[]) {
  let dir: FileSystemDirectoryHandle;
  try { dir = await window.showDirectoryPicker!({ id: 'polar-puppy-tools', mode: 'readwrite' }); }
  catch (e) { if ((e as DOMException).name === 'AbortError') return; throw e; }
  for (const [i, o] of outs.entries()) {
    const fh = await dir.getFileHandle(o.name.replace(/[\\/:*?"<>|]/g, '_'), { create: true });
    const w = await fh.createWritable(); await w.write(blobs[i]); await w.close();
  }
  toast(`Saved ${outs.length} files to “${dir.name}”.`, 'ok', 5000);
}

/** Snowflakes and ice rings drifting in the page's empty side margins (hidden when there is no margin). */
function frost(): HTMLElement {
  const side = (k: number) => h('div', { class: `frost-col frost-${k ? 'r' : 'l'}` }, ...Array.from({ length: 11 }, (_, i) => {
    const n = i + k * 11;
    const style = `--x:${8 + ((n * 37) % 80)}%;--y:${3 + ((i * 89) / 11) + ((n * 13) % 5)}%;--sz:${[16, 22, 30, 40, 54][n % 5]}px;--dur:${14 + (n % 7) * 3}s;--del:${-((n * 7) % 13)}s;--rot:${(n % 2 ? 1 : -1) * (90 + (n % 4) * 45)}deg`;
    return n % 3 === 1 ? h('span', { class: 'ring', style }) : h('span', { class: 'flake', style }, icon('snowflake', 24));
  }));
  return h('div', { class: 'frost', 'aria-hidden': 'true' }, side(0), side(1));
}
