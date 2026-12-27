const test = require('node:test');
const assert = require('node:assert');
const sharp = require('sharp');
const Jimp = require('jimp');
const { MAX_PIXELS, decodePixels } = require('../src/utils/safeImage');
const { hashImage, scanImage, isImageAttachment, shutdown } = require('../src/services/scamImageScanner');
const { toJpeg } = require('../src/services/claudeReviewService');
const scamHashStore = require('../src/services/scamHashStore');

// 이 PC 에 쌓인 해시 저장소를 읽거나 바꾸지 않는다
scamHashStore.matchKnownScam = () => null;
scamHashStore.addScamHash = () => {};

test.after(shutdown);

const blank = (width, height) => sharp({ create: { width, height, channels: 3, background: '#4488cc' } });

/** 헤더만 있는 BMP. fields 로 헤더 값을 덮어쓴다 */
function bmpHeader({ width = 100, height = 100, compression = 0 } = {}) {
  const b = Buffer.alloc(1080);
  b.write('BM');
  b.writeUInt32LE(b.length, 2);
  b.writeUInt32LE(1078, 10);
  b.writeUInt32LE(40, 14);
  b.writeInt32LE(width, 18);
  b.writeInt32LE(height, 22);
  b.writeUInt16LE(1, 26);
  b.writeUInt16LE(8, 28);
  b.writeUInt32LE(compression, 30);
  return b;
}

test('흔한 형식은 원래 크기 그대로 읽는다', async () => {
  const bmp = await new Jimp(40, 30, 0x4488ccff).getBufferAsync(Jimp.MIME_BMP);
  const others = await Promise.all(['png', 'jpeg', 'webp', 'gif', 'tiff', 'avif'].map((f) => blank(40, 30)[f]().toBuffer()));
  for (const buffer of [bmp, ...others]) {
    const { data, width, height } = await decodePixels(buffer);
    assert.deepStrictEqual([width, height, data.length], [40, 30, 40 * 30 * 4]);
  }
});

test('큰 이미지는 형식과 상관없이 거부하지 않고 비율을 유지해 줄인다', async () => {
  const image = blank(8000, 4000);
  const buffers = await Promise.all([
    image.clone().png({ palette: true }).toBuffer(),
    image.clone().png({ progressive: true }).toBuffer(),
    image.clone().jpeg().toBuffer(),
    image.clone().jpeg({ progressive: true }).toBuffer(),
    image.clone().webp().toBuffer(),
    image.clone().tiff({ compression: 'deflate' }).toBuffer(),
  ]);
  for (const buffer of buffers) {
    const { width, height } = await decodePixels(buffer);
    assert.ok(width * height <= MAX_PIXELS && width * height > MAX_PIXELS * 0.99, `${width}x${height}`);
    assert.ok(Math.abs(width / height - 2) < 0.01);
    assert.ok(await hashImage(buffer));
  }
});

test('끝이 잘린 파일도 읽을 수 있는 데까지 읽는다', async () => {
  const jpeg = await blank(400, 300).jpeg().toBuffer();
  assert.ok(await hashImage(jpeg.subarray(0, jpeg.length - 2)));
});

test('JPEG 의 회전 정보를 적용한다 (줄여야 하는 큰 이미지 포함). 다른 형식은 이전처럼 돌리지 않는다', async () => {
  for (const [w, h] of [[40, 20], [12000, 6000]]) {
    const { width, height } = await decodePixels(await blank(w, h).jpeg().withMetadata({ orientation: 6 }).toBuffer());
    assert.ok(Math.abs(height / width - 2) < 0.01, `${width}x${height}`);
  }
  for (const format of ['png', 'webp']) {
    const { width, height } = await decodePixels(await blank(40, 20)[format]().withMetadata({ orientation: 6 }).toBuffer());
    assert.deepStrictEqual([width, height], [40, 20], format);
  }
});

test('움직이는 이미지는 뒤 프레임까지 본다', async () => {
  const half = (left, right) => sharp({ create: { width: 64, height: 64, channels: 3, background: left } })
    .composite([{ input: { create: { width: 32, height: 64, channels: 3, background: right } }, left: 32, top: 0 }])
    .png().toBuffer();
  const frames = [await half('#000', '#fff'), await half('#fff', '#000'), await half('#fff', '#000')];
  for (const format of ['gif', 'webp']) {
    const animated = await sharp(frames, { join: { animated: true } })[format]().toBuffer();
    assert.notStrictEqual(await hashImage(animated), await hashImage(frames[0]), format);
  }
});

test('세로로 긴 이미지는 줄이지 않고 잘라서 끝까지 읽는다', async () => {
  const words = await sharp({ text: { text: 'HELLO ANTIHACKER', font: 'sans', dpi: 300 } }).negate().png().toBuffer();
  const tall = await sharp({ create: { width: 1000, height: 9000, channels: 3, background: '#ffffff' } })
    .composite([{ input: words, left: 100, top: 8250 }]) // 조각 경계(8100~8400)에 걸친 위치
    .png().toBuffer();
  const result = await scanImage(tall, 'image/png', '');
  assert.match(result.ocrText, /ANTIHACKER/);
  assert.strictEqual(result.suspicious, false);
});

test('상한을 넘어 읽지 못한 이미지는 통과시키지 않고 의심으로 올린다', async () => {
  const huge = await sharp({ create: { width: 17000, height: 17000, channels: 3, background: '#4488cc' }, limitInputPixels: false })
    .png({ palette: true }).toBuffer(); // 289MP
  const ok = await blank(40, 30).png().toBuffer();
  const hashes = await Promise.all([huge, ok, huge, ok].map((b) => hashImage(b)));
  assert.deepStrictEqual(hashes.map(Boolean), [false, true, false, true]);

  const result = await scanImage(huge, 'image/png', '');
  assert.deepStrictEqual([result.autoDelete, result.suspicious, result.signals], [false, true, ['incomplete']]);
  assert.strictEqual((await scanImage(bmpHeader({ width: 12000, height: 12000 }), '', '')).suspicious, true);
  assert.strictEqual((await scanImage(bmpHeader({ compression: 1 }), '', '')).suspicious, true); // RLE

  // 줄이면 가로가 OCR 해상도 아래로 내려가는 긴 이미지
  const strip = (height) => sharp({ create: { width: 1000, height, channels: 3, background: '#ffffff' } }).png().toBuffer();
  assert.deepStrictEqual((await scanImage(await strip(30000), 'image/png', '')).signals, ['incomplete']);
  const frames = [await strip(15000), await strip(15000)]; // 움직이는 이미지의 프레임도 같다
  const animated = await sharp(frames, { join: { animated: true } }).gif().toBuffer();
  assert.deepStrictEqual((await scanImage(animated, 'image/gif', '')).signals, ['incomplete']);
  // 잘린 PDF 페이지처럼 호출하는 쪽이 일부만 넘긴 경우
  assert.deepStrictEqual((await scanImage(await strip(100), 'image/png', '', undefined, true)).signals, ['incomplete']);
});

test('이미지가 아니거나 받지 않는 형식은 바로 거르고 의심으로 올리지 않는다', async () => {
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>');
  const asf = Buffer.alloc(80);
  Buffer.from('3026b2758e66cf11a6d900aa0062ce6c', 'hex').copy(asf);
  const inputs = [
    svg, asf, Buffer.from('BM'), Buffer.alloc(0), Buffer.from('%PDF-1.7'), Buffer.alloc(64),
    bmpHeader({ width: 0, height: 0x7fffffff }), bmpHeader({ width: -5 }),
  ];
  const started = Date.now();
  for (const buffer of inputs) {
    assert.strictEqual(await hashImage(buffer), null);
    assert.strictEqual((await scanImage(buffer, '', '')).suspicious, false);
  }
  assert.ok(Date.now() - started < 5000);
  assert.strictEqual(isImageAttachment({ name: 'a.svg' }), false);
  assert.strictEqual(isImageAttachment({ name: 'a.png', contentType: 'image/svg+xml' }), false);
});

test('AI 판정용 JPEG 는 WebP·AVIF 도 만들고 투명 배경의 밝은 글자를 지우지 않는다', async () => {
  for (const format of ['webp', 'avif', 'png']) {
    const jpeg = await toJpeg(await blank(3000, 2000)[format]().toBuffer());
    const { format: out, width } = await sharp(jpeg).metadata();
    assert.deepStrictEqual([out, width], ['jpeg', 1568], format);
  }
  const whiteOnClear = await sharp({ create: { width: 64, height: 64, channels: 4, background: '#ffffff00' } })
    .composite([{ input: { create: { width: 32, height: 32, channels: 4, background: '#ffffffff' } }, left: 16, top: 16 }])
    .png().toBuffer();
  const { channels } = await sharp(await toJpeg(whiteOnClear)).stats();
  assert.ok(channels[0].max - channels[0].min > 200);
});
