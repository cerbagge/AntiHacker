/**
 * 사용자 이미지를 다루는 JS 라이브러리(BMP·HEIC 디코더, QR 해독기)를 돌리는 워커.
 * 메인 스레드에서 돌리면 조작된 입력 하나에 봇 전체가 멈춘다. safeImage 가 작업마다 띄우고, 오래 걸리면 워커째 끝낸다.
 */
const { parentPort, workerData } = require('worker_threads');

const toBuffer = (bytes) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);

/** → { data, width, height }(RGBA) | null(상한에 걸려 읽지 않음). 이미지가 아니면 예외 */
async function decode({ bytes, maxPixels }) {
  const buffer = toBuffer(bytes);
  let image;
  if (buffer.toString('latin1', 0, 2) === 'BM') {
    const width = buffer.readInt32LE(18);
    const height = Math.abs(buffer.readInt32LE(22));
    const compression = buffer.readUInt32LE(30);
    if (width < 1 || height < 1) throw new Error('BMP 가 아님');
    // 압축(RLE) BMP 는 크기와 상관없이 오래 걸릴 수 있어 읽지 않는다 (0 = 무압축, 3 = 비트필드)
    if (width * height > maxPixels || ![0, 3].includes(compression)) return null;
    image = (await require('jimp').read(buffer)).bitmap;
  } else {
    const [first] = await require('heic-decode').all({ buffer });
    if (first.width * first.height > maxPixels) return null;
    image = { ...(await first.decode()), width: first.width, height: first.height };
  }
  return { data: image.data, width: image.width, height: image.height };
}

/** → QR 코드 내용 | null */
function qr({ bytes, width, height }) {
  const code = require('jsqr')(new Uint8ClampedArray(bytes.buffer, bytes.byteOffset, bytes.length), width, height);
  return code && code.data ? code.data : null;
}

Promise.resolve(workerData.task === 'qr' ? qr(workerData) : decode(workerData))
  .then((result) => parentPort.postMessage({ result }));
