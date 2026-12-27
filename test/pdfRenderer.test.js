const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const sharp = require('sharp');
const { renderPdf } = require('../src/services/pdfRenderer');

const noPoppler = spawnSync('pdftoppm', ['-v']).error ? 'poppler-utils 없음' : false;

/** 페이지 용지 크기(pt)만 다른 빈 PDF */
function makePdf(sizes) {
  const kids = sizes.map((_, i) => `${i + 3} 0 R`).join(' ');
  const objects = [
    '<</Type/Catalog/Pages 2 0 R>>',
    `<</Type/Pages/Kids[${kids}]/Count ${sizes.length}>>`,
    ...sizes.map(([w, h]) => `<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${w} ${h}]>>`),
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

test('용지 크기와 상관없이 가로 1000px 로 그리고, 너무 긴 페이지는 잘랐다고 표시한다', { skip: noPoppler }, async () => {
  const pages = await renderPdf(makePdf([[595, 842], [14400, 14400], [595, 14400]]));
  const sizes = await Promise.all(pages.map(async (p) => {
    const { width, height } = await sharp(p.image).metadata();
    return [width, height, p.truncated];
  }));
  assert.deepStrictEqual(sizes, [[1000, 1416, false], [1000, 1000, false], [1000, 12000, true]]);
});
