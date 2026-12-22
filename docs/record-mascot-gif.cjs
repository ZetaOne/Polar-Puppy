// Records docs/gifs/mascot.gif (the 3-D logo being turned, clicked and watching the pointer). Same setup as record-gifs.cjs.
// Usage: node docs/record-mascot-gif.cjs [url]
const puppeteer = require('puppeteer-core');
const fs = require('fs'); const { execFileSync } = require('child_process');
const S = process.env.REC_DIR || require('path').join(__dirname, '.rec'); // GIF goes to S/gifs/mascot.gif
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
(async () => {
  const b = await puppeteer.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', headless: 'new', args: ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'], userDataDir: S + '/profile-bear-' + Date.now() });
  const p = await b.newPage(); await p.setViewport({ width: 1000, height: 380 });
  await p.goto(process.argv[2] || 'http://localhost:4173/', { waitUntil: 'networkidle0' });
  await p.waitForSelector('.mascot canvas'); await sleep(1500);
  const bb = await (await p.$('.mascot')).boundingBox();
  const cdp = await p.target().createCDPSession();
  const dir = S + '/frames-bear'; fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true }); fs.mkdirSync(S + '/gifs', { recursive: true });
  const frames = [];
  cdp.on('Page.screencastFrame', (f) => { const file = `${dir}/${String(frames.length).padStart(5, '0')}.jpg`; fs.writeFileSync(file, Buffer.from(f.data, 'base64')); frames.push({ ts: f.metadata.timestamp, file }); cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {}); });
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 92, everyNthFrame: 1 });
  const cx = bb.x + bb.width / 2, cy = bb.y + bb.height / 2;
  // pointer wanders: head follows
  await p.mouse.move(900, 60, { steps: 20 }); await sleep(600);
  await p.mouse.move(700, 330, { steps: 25 }); await sleep(600);
  await p.mouse.move(cx, cy, { steps: 20 }); await sleep(300);
  // drag a full turn with momentum
  await p.mouse.down(); for (let i = 0; i < 14; i++) await p.mouse.move(cx + i * 14, cy + (i < 7 ? -i * 3 : (i - 14) * -3) * -1 * 0); await p.mouse.up();
  await sleep(1800);
  // click: hop + page flip
  await p.mouse.click(cx, cy); await sleep(1300);
  await p.mouse.click(cx, cy); await sleep(1300);
  // turn to look over its shoulder at the pages, then let go
  await p.mouse.down(); for (let i = 0; i < 12; i++) await p.mouse.move(cx - i * 8, cy - i * 4); await p.mouse.up();
  await sleep(250); await p.mouse.click(cx, cy); await sleep(2600);
  await cdp.send('Page.stopScreencast');
  const list = frames.map((f, i) => `file '${f.file}'\nduration ${Math.max(0.02, ((frames[i + 1]?.ts ?? f.ts + 1) - f.ts)).toFixed(3)}`).join('\n') + `\nfile '${frames.at(-1).file}'\n`;
  fs.writeFileSync(dir + '/list.txt', list);
  const pad = 30, x = Math.max(0, Math.round(bb.x - pad)), y = Math.max(0, Math.round(bb.y - pad)), w = Math.round(bb.width + 2 * pad), h = Math.round(bb.height + 2 * pad);
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', dir + '/list.txt', '-vf',
    `crop=${w}:${h}:${x}:${y},fps=15,scale=280:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle`, '-loop', '0', S + '/gifs/mascot.gif']);
  console.log(frames.length, 'frames', (fs.statSync(S + '/gifs/mascot.gif').size / 1024).toFixed(0), 'KB');
  await b.close();
})();
