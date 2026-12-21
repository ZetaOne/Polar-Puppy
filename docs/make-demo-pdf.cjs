// Generates the demo PDF used in the README GIFs: node docs/make-demo-pdf.cjs "docs/.rec/Arctic Reading.pdf"  (add a 2nd arg for the '2nd ed' variant)
const { PDFDocument, StandardFonts, rgb, PDFName, PDFString } = require('pdf-lib');
const fs = require('fs');
(async () => {
  const d = await PDFDocument.create();
  d.setTitle('Field Notes on Arctic Reading Habits'); d.setAuthor('P. Puppy');
  const serif = await d.embedFont(StandardFonts.TimesRoman), bold = await d.embedFont(StandardFonts.HelveticaBold), sans = await d.embedFont(StandardFonts.Helvetica), it = await d.embedFont(StandardFonts.TimesRomanItalic);
  const W = 612, H = 792;
  const para = (p, text, y, size = 12, font = serif) => {
    let line = ''; for (const w of text.split(' ')) { if (font.widthOfTextAtSize(line + w, size) > 480) { p.drawText(line, { x: 66, y, size, font, color: rgb(.1,.1,.12) }); y -= size * 1.5; line = ''; } line += w + ' '; }
    p.drawText(line, { x: 66, y, size, font, color: rgb(.1,.1,.12) }); return y - size * 2.2;
  };
  const texts = [
    'Polar bears spend long winters on the sea ice, and young cubs learn by watching. In our survey of the frozen tundra we observed that curious cubs return again and again to the same favourite pages, often marking them with a paw print.',
    'Reading in the cold has its own rhythm. Short bursts of attention alternate with long naps, which makes bookmarks and highlights essential: a cub must be able to find the exact sentence it was chewing on before the blizzard arrived.',
    'We recommend a simple habit. Highlight what is important in yellow, what you agree with in green, definitions in blue, and questions in purple. Write a short note beside every highlight, and collect the notes into a summary at the end of each chapter.',
    'Finally, keep the original document untouched. Annotations live in a separate file next to a working copy, so nothing is ever lost and every change can be undone or restored from an earlier version.',
  ];
  for (let n = 1; n <= 5; n++) {
    const p = d.addPage([W, H]);
    p.drawRectangle({ x: 0, y: H - 70, width: W, height: 70, color: rgb(.84, .16, .22) });
    p.drawText('ARCTIC READING QUARTERLY', { x: 66, y: H - 44, size: 13, font: bold, color: rgb(1,1,1) });
    p.drawText(`${n}`, { x: W - 80, y: H - 44, size: 13, font: bold, color: rgb(1,1,1) });
    let y = H - 130;
    p.drawText(n === 1 ? 'Field Notes on Arctic Reading Habits' : `Chapter ${n}: ${['', '', 'Bookmarks in a Blizzard', 'The Colour of Meaning', 'Keeping the Original Safe', 'Appendix: Data'][n]}`, { x: 66, y, size: 22, font: bold, color: rgb(.08,.12,.2) });
    y -= 22;
    if (n === 1) { p.drawText('P. Puppy and the Tundra Reading Group', { x: 66, y, size: 12, font: it, color: rgb(.35,.4,.5) }); y -= 34; }
    else y -= 14;
    if (n === 1 && process.argv[3]) y = para(p, 'Second edition: this paragraph was added, which moves everything below it further down the page.', y, 12, it);
    for (let i = 0; i < 3; i++) y = para(p, texts[(n + i) % 4], y);
    if (n === 2 || n === 5) {
      // a little bar chart (figure)
      const bx = 110, by = y - 190;
      p.drawRectangle({ x: bx - 20, y: by - 30, width: 420, height: 220, borderColor: rgb(.8,.84,.9), borderWidth: 1, color: rgb(.97,.98,1) });
      [[.62,'Mon'],[.85,'Tue'],[.4,'Wed'],[.95,'Thu'],[.7,'Fri']].forEach(([v, l], i) => {
        p.drawRectangle({ x: bx + i * 75, y: by, width: 44, height: v * 150, color: [rgb(.98,.83,.23), rgb(.41,.86,.49), rgb(.45,.75,.99), rgb(.97,.51,.67), rgb(.69,.59,.99)][i] });
        p.drawText(l, { x: bx + i * 75 + 8, y: by - 18, size: 10, font: sans, color: rgb(.3,.35,.45) });
      });
      p.drawText('Figure: pages read per day', { x: bx, y: by - 50, size: 10, font: it, color: rgb(.35,.4,.5) });
      y = by - 80;
    }
    if (y > 160) y = para(p, texts[(n + 3) % 4], y);
    p.drawText(`Arctic Reading Quarterly · page ${n}`, { x: 66, y: 40, size: 9, font: sans, color: rgb(.55,.6,.68) });
  }
  // form page
  const p = d.addPage([W, H]); const form = d.getForm();
  p.drawRectangle({ x: 0, y: H - 70, width: W, height: 70, color: rgb(.84, .16, .22) });
  p.drawText('MEMBERSHIP APPLICATION', { x: 66, y: H - 44, size: 13, font: bold, color: rgb(1,1,1) });
  p.drawText('Join the Tundra Reading Group', { x: 66, y: H - 130, size: 22, font: bold, color: rgb(.08,.12,.2) });
  const lab = (t, y) => p.drawText(t, { x: 66, y, size: 12, font: sans });
  lab('Full name', 620); form.createTextField('name').addToPage(p, { x: 180, y: 612, width: 300, height: 24 });
  lab('Favourite book', 570); form.createTextField('book').addToPage(p, { x: 180, y: 562, width: 300, height: 24 });
  lab('Region', 520); const dd = form.createDropdown('region'); dd.addOptions(['Svalbard', 'Greenland', 'Nunavut', 'Lapland']); dd.addToPage(p, { x: 180, y: 512, width: 180, height: 24 });
  lab('I promise to return books', 470); form.createCheckBox('promise').addToPage(p, { x: 260, y: 466, width: 18, height: 18 });
  p.drawText('Account number: 4021-7788-1234 (confidential)', { x: 66, y: 400, size: 12, font: serif });
  p.drawText('Signature', { x: 66, y: 300, size: 12, font: sans }); p.drawLine({ start: { x: 140, y: 298 }, end: { x: 400, y: 298 }, thickness: .8, color: rgb(.5,.5,.5) });
  fs.writeFileSync(process.argv[2], await d.save());
})();
