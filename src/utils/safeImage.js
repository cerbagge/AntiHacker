/**
 * 사용자가 올린 이미지를 디코드하는 유일한 통로. 결과 크기·메모리·시간에 상한을 둔다.
 *
 * - 큰 이미지는 거부하지 않고 줄여서 돌려준다. 그래도 못 읽는 크기면 ImageLimitError.
 * - 확장자와 Content-Type 은 보낸 사람이 정하는 값이라 믿지 않고 내용으로 판별한다.
 * - sharp 가 못 읽는 BMP 와 HEIC(prebuilt sharp 는 HEVC 미지원)는 decodeWorker 가 맡는다.
 */
const path = require('path');
const { Worker } = require('worker_threads');
const sharp = require('sharp');

// SVG 는 스캔 대상이 아니다 (디스코드가 미리보기를 보여주지 않는다)
sharp.block({ operation: ['VipsForeignLoadSvg'] });
// libvips 의 연산 캐시는 디코드한 원본을 붙잡아 둔다 (100MP GIF 한 장에 400MB 씩 쌓였다). 같은 이미지를 다시 읽을 일이 없다
sharp.cache(false);

// 원본 픽셀 수 상한 — 한 장을 디코드하는 동안 메모리가 약 500MB 를 넘지 않게 형식별로 잡았다 (실측)
const MAX_INPUT_PIXELS = 268_000_000; // 조금씩 읽으며 줄일 수 있는 형식(jpeg·png·webp·tiff): 256MP 에 약 200MB
const MAX_HEAVY_PIXELS = 100_000_000; // 통째로 올려야 하는 형식(프로그레시브 jpeg·인터레이스 png·gif): 100MP 에 430~540MB
const MAX_AVIF_PIXELS = 25_000_000; // avif: 23MP 에 약 500MB
const MAX_WORKER_PIXELS = 50_000_000; // bmp·heic
const MAX_PIXELS = 12_000_000; // 디코드 결과 상한 (넘으면 비율을 유지해 축소)
// 움직이는 이미지는 N 번째 프레임을 읽으려면 앞 프레임을 모두 디코드해야 한다 → (프레임 수 x 프레임 크기) 상한
const MAX_ANIMATION_PIXELS = 500_000_000;
const TIMEOUT_SECONDS = 10;
const QR_TIMEOUT_SECONDS = 30; // 글자가 빽빽한 1000x12000 캡처가 14초쯤 걸린다

/** 이미지이긴 한데 상한(크기·시간)에 걸려 읽지 못했다 — "이미지가 아님"과 달리 검사를 못 한 것이다 */
class ImageLimitError extends Error {}

// 디코드는 한 번에 하나씩 — 메모리 사용량이 동시에 올라온 이미지 수에 비례하지 않게
let lane = Promise.resolve();
function oneAtATime(fn) {
  const result = lane.then(fn);
  lane = result.catch(() => {});
  return result;
}

/** sharp 가 읽는 형식별 원본 픽셀 수 상한 (meta: sharp metadata) */
function maxInputPixels(meta) {
  if (meta.format === 'heif') return MAX_AVIF_PIXELS;
  return meta.isProgressive || meta.format === 'gif' ? MAX_HEAVY_PIXELS : MAX_INPUT_PIXELS;
}

/** sharp 가 못 읽는 HEIF(HEVC 로 압축한 HEIC) 인가 */
function isHevc(meta) {
  return meta.format === 'heif' && meta.compression !== 'av1';
}

function openImage(input, options) {
  // failOn none: 끝이 조금 잘린 파일도 뷰어는 그려 준다 → 읽을 수 있는 데까지 읽는다
  return sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'none', ...options })
    .timeout({ seconds: TIMEOUT_SECONDS });
}

/** sharp 가 상한 때문에 낸 오류를 ImageLimitError 로 바꾼다 */
function asLimitError(e) {
  return /pixel limit|timeout/i.test(e.message) ? new ImageLimitError(e.message) : e;
}

/** width x height 가 maxPixels 를 넘으면 비율을 유지해 줄인다. 넘지 않으면 그대로 */
function shrinkTo(pipeline, width, height, maxPixels) {
  if (width * height <= maxPixels) return pipeline;
  const scale = Math.sqrt(maxPixels / (width * height));
  return pipeline.resize({
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale)),
    fit: 'fill',
  });
}

/** sourceWidth: 줄이기 전 가로 크기 */
async function toRgba(pipeline, sourceWidth) {
  const { data, info } = await pipeline.toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, sourceWidth };
}

async function decodeWithSharp(buffer) {
  const meta = await openImage(buffer).metadata();
  if (isHevc(meta)) throw new Error('sharp 가 못 읽는 HEIF'); // → decodeInWorker
  const pixels = meta.width * meta.height;
  if (pixels > maxInputPixels(meta)) throw new ImageLimitError('이미지가 너무 큼');
  // EXIF 회전은 JPEG 에만 적용한다 (이전 동작과 같게 — 다른 형식까지 돌리면 저장된 해시와 어긋난다)
  if (meta.format !== 'jpeg') {
    return toRgba(shrinkTo(openImage(buffer), meta.width, meta.height, MAX_PIXELS), meta.width);
  }
  if (pixels > MAX_PIXELS && (meta.orientation || 1) !== 1) {
    // 회전은 원본 전체를 메모리에 올려야 한다 → 방향 정보를 남긴 채 먼저 줄이고 아래에서 돌린다
    buffer = await shrinkTo(openImage(buffer), meta.width, meta.height, MAX_PIXELS)
      .keepExif().png({ compressionLevel: 1 }).toBuffer();
  }
  const { width, height } = meta.autoOrient;
  return toRgba(shrinkTo(openImage(buffer).autoOrient(), width, height, MAX_PIXELS), width);
}

function isHeic(buffer) {
  return buffer.toString('latin1', 4, 8) === 'ftyp'
    && ['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'].includes(buffer.toString('latin1', 8, 12));
}

/** imageWorker 에 작업 하나를 맡긴다. 제한 시간을 넘기면 워커를 끝내고 ImageLimitError */
function runWorker(workerData, timeoutSeconds = TIMEOUT_SECONDS) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'imageWorker.js'), { workerData });
    const timer = setTimeout(() => {
      worker.terminate();
      reject(new ImageLimitError('처리 시간 초과'));
    }, timeoutSeconds * 1000);
    worker.once('message', ({ result }) => resolve(result));
    worker.once('error', (e) => reject(e.code === 'ERR_WORKER_OUT_OF_MEMORY' ? new ImageLimitError(e.message) : e));
    worker.once('exit', () => {
      clearTimeout(timer);
      reject(new Error('워커가 결과 없이 끝남'));
    });
  });
}

async function decodeInWorker(buffer) {
  const image = await runWorker({ task: 'decode', bytes: buffer, maxPixels: MAX_WORKER_PIXELS });
  if (!image) throw new ImageLimitError('이미지가 너무 크거나 압축된 BMP');
  const { data, width, height } = image;
  const raw = Buffer.from(data.buffer, data.byteOffset, data.length);
  return toRgba(shrinkTo(openImage(raw, { raw: { width, height, channels: 4 } }), width, height, MAX_PIXELS), width);
}

/** RGBA 비트맵에서 QR 코드를 찾는다 → 내용 | null. 너무 오래 걸리면 ImageLimitError */
function readQr({ data, width, height }) {
  return runWorker({ task: 'qr', bytes: data, width, height }, QR_TIMEOUT_SECONDS);
}

/**
 * 첫 프레임을 RGBA 픽셀로 디코드한다. 이미지가 아니면 예외, 상한에 걸리면 ImageLimitError.
 * @returns {Promise<{data: Buffer, width: number, height: number, sourceWidth: number}>}
 */
function decodePixels(buffer) {
  return oneAtATime(async () => {
    if (buffer.toString('latin1', 0, 2) === 'BM') return decodeInWorker(buffer);
    try {
      return await decodeWithSharp(buffer);
    } catch (e) {
      if (e instanceof ImageLimitError || !isHeic(buffer)) throw asLimitError(e);
      return decodeInWorker(buffer);
    }
  });
}

/** decodePixels 결과로 sharp 파이프라인을 만든다 */
async function toSharp(buffer) {
  const { data, width, height } = await decodePixels(buffer);
  return openImage(data, { raw: { width, height, channels: 4 } });
}

module.exports = {
  MAX_PIXELS, MAX_ANIMATION_PIXELS, ImageLimitError, oneAtATime, openImage, maxInputPixels, isHevc, shrinkTo, decodePixels, toSharp, readQr,
};
