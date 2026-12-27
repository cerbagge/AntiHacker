const test = require('node:test');
const assert = require('node:assert');
const Jimp = require('jimp');
const { isJimpReadable } = require('../src/utils/imageFormat');

test('Jimp 이 만드는 이미지 형식은 통과한다', async () => {
  const img = new Jimp(2, 2, 0xffffffff);
  for (const mime of [Jimp.MIME_PNG, Jimp.MIME_JPEG, Jimp.MIME_BMP, Jimp.MIME_GIF, Jimp.MIME_TIFF]) {
    assert.ok(isJimpReadable(await img.getBufferAsync(mime)), mime);
  }
});

test('이미지가 아닌 버퍼는 거른다', () => {
  for (const buf of [Buffer.alloc(0), Buffer.from('hello world'), Buffer.from('%PDF-1.7'), Buffer.alloc(64), null]) {
    assert.strictEqual(isJimpReadable(buf), false);
  }
});
