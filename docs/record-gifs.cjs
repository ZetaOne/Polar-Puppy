// Records the README GIFs. Needs: npm i -D puppeteer-core, ffmpeg on PATH, Chrome, the app served (npm run build && npx vite preview --port 4173),
// and the demo PDFs made by make-demo-pdf.cjs in $REC_DIR (default docs/.rec). Usage: node docs/record-gifs.cjs [url] [scene]
// Records illustrative GIFs of Polar Puppy for the README. Usage: node rec.cjs [url] [only-scene]
const puppeteer = require('puppeteer-core');
const fs = require('fs');
const { execFileSync } = require('child_process');
const S = process.env.REC_DIR || require('path').join(__dirname, '.rec'); // holds the demo PDFs; GIFs go to S/gifs
const URL = process.argv[2] || 'http://localhost:4173/';
const ONLY = process.argv[3];
const OUT = S + '/gifs';
const DEMO = 'Arctic Reading.pdf';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
fs.mkdirSync(OUT, { recursive: true });

// Fake cursor + click ripple + caption, kept in the top layer (above modal dialogs) with the Popover API.
const OVERLAY = () => {
  const css = `
  #__cur{position:fixed;left:0;top:0;margin:0;padding:0;border:0;background:none;width:26px;height:30px;overflow:visible;pointer-events:none;inset:auto;transition:none}
  #__cur svg{filter:drop-shadow(0 1px 2px rgba(0,0,0,.45))}
  .__rip{position:fixed;width:34px;height:34px;margin:-17px 0 0 -17px;border-radius:50%;border:3px solid #d62839;pointer-events:none;animation:__r .45s ease-out forwards;z-index:2147483647}
  @keyframes __r{from{transform:scale(.3);opacity:1}to{transform:scale(1.4);opacity:0}}
  #__cap{position:fixed;inset:auto;left:50%;bottom:26px;transform:translateX(-50%);margin:0;border:0;padding:10px 20px;border-radius:12px;background:rgba(20,28,40,.9);color:#fff;font:600 17px system-ui,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.3);pointer-events:none;white-space:nowrap}
  #__cap kbd{background:#fff;color:#111;border-radius:5px;padding:1px 7px;font:600 15px ui-monospace,monospace;margin:0 2px}`;
  const boot = () => {
    const st = document.createElement('style'); st.textContent = css; document.head.append(st);
    const c = document.createElement('div'); c.id = '__cur'; c.popover = 'manual';
    c.innerHTML = '<svg width="26" height="30" viewBox="0 0 26 30"><path d="M2 2 L2 24 L8 18.5 L12.5 28 L16.5 26.2 L12 17 L20 17 Z" fill="#fff" stroke="#111" stroke-width="1.6" stroke-linejoin="round"/></svg>';
    document.body.append(c);
    const cap = document.createElement('div'); cap.id = '__cap'; cap.popover = 'manual'; document.body.append(cap);
    const front = () => { try { c.hidePopover(); c.showPopover(); if (cap.textContent) { cap.hidePopover(); cap.showPopover(); } } catch {} };
    c.showPopover();
    let lastDlg = 0;
    addEventListener('pointermove', (e) => {
      c.style.transform = `translate(${e.clientX - 2}px, ${e.clientY - 2}px)`;
      const n = document.querySelectorAll('dialog[open]').length + (document.fullscreenElement ? 1 : 0);
      if (n !== lastDlg) { lastDlg = n; front(); }
    }, true);
    addEventListener('pointerdown', (e) => {
      const r = document.createElement('div'); r.className = '__rip'; r.style.left = e.clientX + 'px'; r.style.top = e.clientY + 'px';
      r.popover = 'manual'; r.style.inset = 'auto'; document.body.append(r); try { r.showPopover(); } catch {}
      setTimeout(() => r.remove(), 500);
      front();
    }, true);
    window.__cap = (html) => { cap.innerHTML = html || ''; try { cap.hidePopover(); } catch {} if (html) cap.showPopover(); front(); };
    new MutationObserver(() => { const n = document.querySelectorAll('dialog[open]').length; if (n !== lastDlg) { lastDlg = n; front(); } }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['open'], childList: true });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
};

(async () => {
  const browser = await puppeteer.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', headless: 'new', args: ['--no-sandbox', '--hide-scrollbars'], userDataDir: S + '/profile-rec-' + Date.now() });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 760 });
  const cdp = await page.target().createCDPSession();
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: S + '/dl-rec' });
  await page.evaluateOnNewDocument(() => { delete window.showSaveFilePicker; delete window.showDirectoryPicker; delete window.showOpenFilePicker; });
  await page.evaluateOnNewDocument(OVERLAY);
  page.on('dialog', d => d.accept(d.type() === 'prompt' ? 'arctic, to-read' : undefined));
  page.on('pageerror', e => console.log('pageerror', e.message));

  // ----- helpers -----
  let mx = 640, my = 380;
  const move = async (x, y, steps = 18) => { await page.mouse.move(x, y, { steps }); mx = x; my = y; };
  const center = async (sel) => {
    const el = typeof sel === 'string' ? await page.waitForSelector(sel, { visible: true }) : sel;
    await el.evaluate((e) => e.scrollIntoView({ block: 'nearest' })); await sleep(150);
    const b = await el.boundingBox(); return [b.x + b.width / 2, b.y + b.height / 2];
  };
  const click = async (sel, pause = 250) => { const [x, y] = await center(sel); await move(x, y); await sleep(120); await page.mouse.click(x, y); await sleep(pause); };
  const clickText = async (sel, text, pause = 250) => {
    const handle = await page.evaluateHandle((s, t) => [...document.querySelectorAll(s)].find(e => e.textContent.includes(t)), sel, text);
    await click(handle.asElement(), pause);
  };
  const cap = (html) => page.evaluate((h) => window.__cap(h), html);
  const key = async (k, pause = 250) => { await page.keyboard.press(k); await sleep(pause); };
  const combo = async (mod, k, pause = 300) => { await page.keyboard.down(mod); await page.keyboard.press(k); await page.keyboard.up(mod); await sleep(pause); };
  const pageBox = async (i) => (await page.$(`.viewer-pane:not(.hidden) .page[data-index="${i}"]`)).boundingBox();
  const at = async (i, x, y) => { const b = await pageBox(i); const sc = b.width / 612; return [b.x + x * sc, b.y + y * sc]; };
  const wordPos = (i, word, end = false) => page.evaluate((i, word, end) => {
    const s = [...document.querySelectorAll(`.viewer-pane:not(.hidden) .page[data-index="${i}"] .text-layer span`)].find(e => e.textContent.trim().replace(/[.,]$/, '') === word);
    const r = s.getBoundingClientRect(); return [end ? r.right - 2 : r.left + 1, r.top + r.height / 2];
  }, i, word, end);
  const dragSelect = async (i, w1, w2) => {
    const [x1, y1] = await wordPos(i, w1); const [x2, y2] = await wordPos(i, w2, true);
    await move(x1, y1); await page.mouse.down(); await move(x2, y2, 25); await page.mouse.up(); await sleep(500);
  };
  const drag = async (x1, y1, x2, y2, steps = 20) => { await move(x1, y1); await page.mouse.down(); await move(x2, y2, steps); await page.mouse.up(); await sleep(250); };
  const drop = async (file) => {
    const b64 = fs.readFileSync(S + '/' + file).toString('base64');
    await page.evaluate((b64, name) => {
      const bin = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
      const dt = new DataTransfer(); dt.items.add(new File([bin], name, { type: 'application/pdf' }));
      window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    }, b64, file);
  };
  const more = async (label) => { await click('.topbar button[title="More"]', 400); await clickText('.menu-item', label, 400); };
  const scrollTo = (p) => page.evaluate((p) => { const v = document.querySelector('.viewer-pane:not(.hidden) .viewer'); const el = v.querySelector(`.page[data-index="${p}"]`); v.scrollTo({ top: el.offsetTop - 10, behavior: 'smooth' }); }, p);
  const scrollBy = (dy) => page.evaluate((dy) => document.querySelector('.viewer-pane:not(.hidden) .viewer').scrollBy({ top: dy, behavior: 'smooth' }), dy);

  // ----- recorder (CDP screencast → GIF) -----
  async function record(name, fn) {
    if (ONLY && ONLY !== name) return;
    const dir = `${S}/frames-${name}`; fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir);
    const frames = [];
    const onFrame = async (f) => {
      frames.push({ ts: f.metadata.timestamp, file: `${dir}/${String(frames.length).padStart(5, '0')}.jpg` });
      fs.writeFileSync(frames[frames.length - 1].file, Buffer.from(f.data, 'base64'));
      cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
    };
    cdp.on('Page.screencastFrame', onFrame);
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 88, maxWidth: 1280, maxHeight: 760, everyNthFrame: 1 });
    const t0 = Date.now();
    try {
      await page.evaluate(() => { const v = document.querySelector('.viewer-pane:not(.hidden) .viewer'); v?.focus(); });
      for (let i = 0; i < 3; i++) await page.keyboard.press('Escape');
      if (await page.$('.viewer-pane:not(.hidden)')) await page.keyboard.press('v');
      await fn();
    } catch (e) { await page.screenshot({ path: S + '/shots/err-' + name + '.png' }); console.log(name, 'ERROR', e.message, (e.stack.match(/rec\.cjs:\d+/g) || []).join(' ')); }
    await sleep(1200);
    await cdp.send('Page.stopScreencast');
    cdp.off('Page.screencastFrame', onFrame);
    await cap('');
    const list = frames.map((f, i) => `file '${f.file}'\nduration ${Math.max(0.02, ((frames[i + 1]?.ts ?? f.ts + 1.5) - f.ts)).toFixed(3)}`).join('\n') + `\nfile '${frames[frames.length - 1].file}'\n`;
    fs.writeFileSync(`${dir}/list.txt`, list);
    const gif = `${OUT}/${name}.gif`;
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', `${dir}/list.txt`,
      '-vf', 'fps=10,scale=960:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=192:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle',
      '-loop', '0', gif]);
    console.log(`${name}: ${frames.length} frames, ${((Date.now() - t0) / 1000).toFixed(1)} s, ${(fs.statSync(gif).size / 1048576).toFixed(2)} MB`);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  await page.goto(URL, { waitUntil: 'networkidle0' });
  await page.evaluate(() => document.documentElement.dataset.theme = 'light');
  await sleep(500);
  if (ONLY && ONLY !== 'overview') { await drop(DEMO); await page.waitForSelector('.viewer-pane:not(.hidden) .page.loaded', { timeout: 20000 }); await sleep(800); }

  // 1. Overview: open → read → sidebar & notes
  await record('overview', async () => {
    await move(640, 300, 5);
    await cap('Open a PDF — or drop it anywhere. Nothing is uploaded.');
    await sleep(1600);
    await move(410, 330);
    await drop(DEMO);
    await page.waitForSelector('.viewer-pane:not(.hidden) .page.loaded', { timeout: 20000 });
    await cap('Reads with PDFium WebAssembly — fast, crisp, selectable text');
    await sleep(1400);
    await scrollBy(500); await sleep(1100);
    await click('.sb-body .thumb[data-index="2"]', 1000);
    await cap('Outline, page thumbnails, annotations, search — in the sidebar');
    await click('.tabs .tab[data-tab="outline"]', 900);
    await click('.tabs .tab[data-tab="thumbs"]', 500);
    await cap('Notes in Markdown beside the page, saved next to a working copy');
    await click('.topbar button[title^="Notes panel"]', 400);
    await click('.notes-text', 200);
    await page.keyboard.type('# Reading notes\n\nCubs revisit favourite pages ', { delay: 35 });
    await click('.notes-tools button', 600);
    await sleep(800);
    await click('.topbar button[title^="Notes panel"]', 300);
    await scrollTo(0); await sleep(800);
  });

  // 2. Highlights & comments
  await record('highlight', async () => {
    await scrollTo(0); await sleep(600);
    await cap('Select text → pick a colour');
    await dragSelect(0, 'Reading', 'rhythm');
    await sleep(500);
    await click('.sel-bar .chip:nth-child(1)', 600);
    await cap('Or select and press a key: <kbd>U</kbd> underline, <kbd>S</kbd> strike, <kbd>H</kbd> highlight');
    await dragSelect(0, 'bookmarks', 'highlights');
    await key('u', 600);
    await dragSelect(0, 'Highlight', 'yellow');
    await click('.sel-bar .chip:nth-child(3)', 600);
    await cap('Click any highlight to comment, tag or recolour it');
    const [x, y] = await wordPos(0, 'Highlight');
    await move(x + 10, y); await page.mouse.click(x + 10, y); await sleep(500);
    await click('.ann-editor textarea.comment', 200);
    await page.keyboard.type('Key idea for chapter 2', { delay: 40 });
    await sleep(500);
    await cap('Everything is listed in the sidebar — filter by colour, type or text');
    await key('Escape', 200);
    await click('.tabs .tab[data-tab="annots"]', 1600);
  });

  // 3. Drawing: pen, shapes, text box, sticky note, move
  await record('draw', async () => {
    await click('.viewer-pane:not(.hidden) .viewer', 100); await key('9', 300);
    await scrollTo(1); await sleep(900);
    await cap('Pen <kbd>P</kbd> — pressure-sensitive with a stylus');
    await key('p');
    let [x, y] = await at(1, 380, 405);
    await move(x, y); await page.mouse.down();
    for (let i = 0; i <= 24; i++) await page.mouse.move(x + i * 5, y - Math.sin(i / 4) * 18 - i * 1.5);
    await page.mouse.up(); await sleep(300);
    await cap('Shapes — rectangle, ellipse, line, arrow, polygon');
    await click('.topbar button[title^="Shapes"]', 300); await clickText('.menu-item', 'Ellipse', 300);
    let [a, b] = await at(1, 325, 395); let [c, d] = await at(1, 385, 470); await drag(a, b, c, d);
    await key('a');
    [a, b] = await at(1, 470, 330); [c, d] = await at(1, 395, 380); await drag(a, b, c, d);
    await cap('Text boxes <kbd>T</kbd> and sticky notes <kbd>N</kbd>');
    await key('t');
    [a, b] = await at(1, 400, 300); [c, d] = await at(1, 545, 328); await drag(a, b, c, d);
    await page.keyboard.type('Best day!', { delay: 60 }); await sleep(300);
    await key('Escape'); await key('Escape');
    await key('n');
    [a, b] = await at(1, 560, 150); await move(a, b); await page.mouse.click(a, b); await sleep(300);
    await page.keyboard.type('Check these numbers', { delay: 40 }); await sleep(400);
    await key('Escape'); await key('Escape', 400);
    await cap('Drag anything to move it — drag the corner to resize');
    [a, b] = await at(1, 326, 432); await move(a, b); await page.mouse.click(a, b); await sleep(400);
    await key('Escape', 200);
    [c, d] = await at(1, 296, 432); await drag(a, b, c, d, 25);
    await sleep(800);
  });

  // 4. Forms, signature & stamp
  await record('forms-sign', async () => {
    await page.waitForSelector('.viewer-pane:not(.hidden) .page[data-index="5"] .form-field', { timeout: 15000 }).catch(() => {});
    await scrollTo(5); await sleep(1000);
    await cap('Fill in PDF forms');
    await click('.viewer-pane:not(.hidden) .page[data-index="5"] .form-field input[type=text]', 100);
    await page.keyboard.type('Pola R. Bear', { delay: 45 });
    await click((await page.$$('.viewer-pane:not(.hidden) .page[data-index="5"] .form-field input[type=text]'))[1], 100);
    await page.keyboard.type('Moby-Dick', { delay: 45 });
    await page.select('.viewer-pane:not(.hidden) .page[data-index="5"] .form-field select', '1');
    await click('.viewer-pane:not(.hidden) .page[data-index="5"] .form-field select', 300);
    await page.keyboard.press('Escape');
    await click('.viewer-pane:not(.hidden) .page[data-index="5"] .form-field input[type=checkbox]', 400);
    await cap('Sign — draw, type or upload a signature');
    await click('.topbar button[title^="Insert picture"]', 300); await clickText('.menu-item', 'Signature', 500);
    const pb = await (await page.waitForSelector('dialog .sig-pad')).boundingBox();
    await move(pb.x + 60, pb.y + 120); await page.mouse.down();
    const pts = [[60,120],[90,60],[110,130],[130,70],[150,125],[175,80],[200,120],[230,90],[250,110],[290,85],[320,115],[360,80],[400,110],[440,95]];
    for (const [px, py] of pts) await page.mouse.move(pb.x + px, pb.y + py, { steps: 4 });
    await page.mouse.up(); await sleep(300);
    await clickText('dialog button.primary', 'Use signature', 400);
    let [a, b] = await at(5, 150, 470); let [c, d] = await at(5, 300, 498);
    await drag(a, b, c, d); await sleep(400);
    await cap('Stamps — built-in or your own image');
    await click('.topbar button[title^="Insert picture"]', 300); await clickText('.menu-item', 'Stamp', 500);
    await click('dialog .stamp', 400);
    [a, b] = await at(5, 470, 200); await move(a, b); await page.mouse.click(a, b);
    await sleep(1200);
  });

  // 5. Redaction
  await record('redact', async () => {
    await scrollTo(5); await sleep(700);
    await cap('Redact <kbd>R</kbd> — select text or drag over an area');
    await dragSelect(5, '4021-7788-1234', '(confidential)');
    await key('r', 700);
    await cap('Apply → a new PDF with the content truly removed (not just covered)');
    await more('Apply redactions');
    await page.waitForFunction(() => document.querySelectorAll('.doc-tab').length === 2, { timeout: 20000 });
    await sleep(800);
    await scrollTo(5); await sleep(1200);
    await dragSelect(5, 'Signature', 'Signature');
    await sleep(800);
    await click('.doc-tab.active .doc-tab-x', 600);
  });

  // 6. Organise pages
  await record('organise', async () => {
    await cap('Organise pages — reorder, rotate, delete, insert, merge, split');
    await key('o');
    await page.waitForSelector('.org-card img[src]', { timeout: 20000 });
    await sleep(800);
    const [hx, hy] = await center('.org-card:nth-child(2)'); await move(hx, hy); await sleep(400);
    await click('.org-card:nth-child(2) button[title="Rotate right"]', 700);
    await click('.org-card:nth-child(4)', 200);
    await page.keyboard.down('Shift'); await click('.org-card:nth-child(5)', 200); await page.keyboard.up('Shift');
    await sleep(500);
    await click('.org-actions button[title^="Delete"]', 700);
    await click('.org-actions button[title^="Blank"]', 900);
    await cap('Drop more PDFs onto the grid to merge — then save as a new file');
    await sleep(1500);
    await clickText('.organizer button.ghost', 'Cancel', 600);
  });

  // 7. Search, regex & command palette
  await record('search', async () => {
    await click('.viewer-pane:not(.hidden) .viewer', 100); await key('0', 300);
    await scrollTo(0); await sleep(400);
    await cap('Search with match case, whole word or regular expressions');
    await combo('Control', 'f');
    await click('.search-box .opt[title^="Regular"]', 200);
    await click('.search-input', 100);
    await page.keyboard.type('cubs?|tundra', { delay: 70 });
    await sleep(1200);
    await key('Enter', 600); await key('Enter', 600); await key('Enter', 800);
    await cap('<kbd>Ctrl</kbd>+<kbd>K</kbd> — command palette for every action');
    await click('.viewer-pane:not(.hidden) .viewer', 100);
    await combo('Control', 'k', 500);
    await page.keyboard.type('spread', { delay: 80 }); await sleep(700);
    await key('Enter', 1500);
    await combo('Control', 'k', 300);
    await page.keyboard.type('single', { delay: 60 }); await key('Enter', 600);
  });

  // 8. Views: split, dark, sepia, presentation
  await record('views', async () => {
    await scrollTo(1); await sleep(500);
    await cap('Split view <kbd>\\</kbd> — two places in one document');
    await click('.viewer-pane:not(.hidden) .viewer', 100);
    await key('\\', 1500);
    await page.evaluate(() => document.querySelectorAll('.viewer-pane:not(.hidden) .viewer')[1].scrollBy({ top: 2400, behavior: 'smooth' }));
    await sleep(1300);
    await key('\\', 500);
    await cap('Dark theme <kbd>D</kbd> · night, sepia or tinted pages <kbd>I</kbd>');
    await key('d', 1000); await key('i', 1100); await key('i', 1100); await key('i', 300); await key('i', 300); await key('d', 600);
    await cap('Tabs for several PDFs at once');
    await drop('Arctic Reading (2nd ed).pdf');
    await page.waitForFunction(() => document.querySelectorAll('.doc-tab').length === 2, { timeout: 20000 });
    await sleep(900);
    await click('.doc-tab:nth-of-type(1) .doc-tab-name', 900);
    await cap('');
  });

  // 9. Tools: page numbers + watermark, compare
  await record('tools', async () => {
    await cap('Page numbers, headers, footers and watermarks');
    await more('Page numbers');
    await page.waitForSelector('dialog .tool-dlg');
    const wm = await page.evaluateHandle(() => [...document.querySelectorAll('dialog .field')].filter(f => f.textContent.startsWith('Text'))[0].querySelector('input'));
    await click(wm.asElement(), 100);
    await page.keyboard.type('DRAFT', { delay: 80 }); await sleep(300);
    const nTabs = await page.$$eval('.doc-tab', (x) => x.length);
    await clickText('dialog button.primary', 'Create', 400);
    await page.waitForFunction((n) => document.querySelectorAll('.doc-tab').length === n + 1, { timeout: 20000 }, nTabs);
    await page.waitForSelector('.viewer-pane:not(.hidden) .page.loaded');
    await sleep(1600);
    await click('.doc-tab.active .doc-tab-x', 500);
    await cap('Compare two versions — text and visual differences');
    const [ch] = await Promise.all([page.waitForFileChooser(), more('Compare')]);
    await ch.accept([S + '/Arctic Reading (2nd ed).pdf']);
    await page.waitForSelector('.cmp canvas', { timeout: 20000 });
    await sleep(2400);
    await page.evaluate(() => document.querySelector('.cmp-body').scrollTo({ top: 99999, behavior: 'smooth' }));
    await sleep(2400);
    await key('Escape', 400);
  });

  // 10. Library, global search & tags
  await record('library', async () => {
    await cap('Your library remembers every PDF, where it lives, and where you stopped');
    await click('.tab-home', 1400);
    await cap('Search inside all your PDFs, notes and highlights at once');
    await click('.global-search', 100);
    await page.keyboard.type('blizzard', { delay: 90 });
    await sleep(1600);
    await click('.gr-hit', 1500);
    await click('.tab-home', 600);
    await page.evaluate(() => { document.querySelector('.global-search').value = ''; document.querySelector('.global-search').dispatchEvent(new Event('input')); });
    await sleep(400);
    await cap('Organise with tags and collections');
    const card = await page.$('.lib-card');
    await card.hover(); await sleep(300);
    await click(await card.$('button[title^="Tags"]'), 900);
    await sleep(800);
  });

  await browser.close();
})().catch(e => { console.error('CRASH', e); process.exit(2); });
