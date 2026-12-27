const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const sharp = require('sharp');
const { renderPdf } = require('../src/services/pdfRenderer');

const noPoppler = spawnSync('pdftoppm', ['-v']).error ? 'poppler-utils 없음' : false;

/** 페이지 용지 크기(pt)와 회전만 다른 빈 PDF. sizes: [가로, 세로, 회전(도)] */
function makePdf(sizes) {
  const kids = sizes.map((_, i) => `${i + 3} 0 R`).join(' ');
  const objects = [
    '<</Type/Catalog/Pages 2 0 R>>',
    `<</Type/Pages/Kids[${kids}]/Count ${sizes.length}>>`,
    ...sizes.map(([w, h, rotate = 0]) => `<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${w} ${h}]/Rotate ${rotate}>>`),
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((body, i) => {
    const offset = pdf.length;
    pdf += `${i + 1} 0 obj${body}endobj\n`;
    return `${String(offset).padStart(10, '0')} 00000 n \n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join('')}`;
  return Buffer.from(`${pdf}trailer<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF`);
}

const sizesOf = async (pdf) => Promise.all((await renderPdf(pdf)).map(async (p) => {
  const { width, height } = await sharp(p.image).metadata();
  return [width, height, p.truncated];
}));

test('보통 크기 페이지는 110dpi 로 통째로 그린다 (회전 포함)', { skip: noPoppler }, async () => {
  const sizes = await sizesOf(makePdf([[595, 842], [595, 842, 90], [842, 595, 90]]));
  assert.deepStrictEqual(sizes.map(([w, h, cut]) => [Math.round(w / 10), Math.round(h / 10), cut]),
    [[91, 129, false], [129, 91, false], [91, 129, false]]);
});

test('아주 큰 페이지는 상한까지만 그리고 잘랐다고 표시한다', { skip: noPoppler }, async () => {
  const sizes = await sizesOf(makePdf([[14400, 14400], [595, 14400], [14400, 200, 90]]));
  assert.deepStrictEqual(sizes, [[6001, 12001, true], [910, 12001, true], [306, 12001, true]]);
});
