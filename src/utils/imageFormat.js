/**
 * Jimp 0.x 에 넘겨도 되는 래스터 형식인지 파일 앞부분으로 확인한다.
 * 확장자와 Content-Type 은 보낸 사람이 정하는 값이라 믿지 않는다.
 * 여기서 걸러진 버퍼는 sharp / heic-decode 변환 경로로만 처리한다.
 */
const SIGNATURES = [
  [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], // PNG
  [0xff, 0xd8, 0xff], // JPEG
  [0x47, 0x49, 0x46, 0x38], // GIF
  [0x42, 0x4d], // BMP
  [0x49, 0x49, 0x2a, 0x00], // TIFF (LE)
  [0x4d, 0x4d, 0x00, 0x2a], // TIFF (BE)
];

function isJimpReadable(buffer) {
  return Buffer.isBuffer(buffer)
    && SIGNATURES.some((sig) => sig.every((byte, i) => buffer[i] === byte));
}

module.exports = { isJimpReadable };
