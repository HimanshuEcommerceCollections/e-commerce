import { crc32, deflateSync } from 'node:zlib';

function chunk(type: string, data: Buffer) {
  const payload = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(payload));
  return Buffer.concat([length, payload, checksum]);
}

/** A small opaque shape on a transparent, 300 dpi canvas for quote previews. */
export function quoteArtworkPng(widthInches: number) {
  const size = Math.round(widthInches * 300);
  const margin = Math.floor(size / 5);
  const stride = 1 + size * 4;
  const pixels = Buffer.alloc(size * stride);
  for (let row = margin; row < size - margin; row++) {
    const start = row * stride + 1 + margin * 4;
    pixels.fill(255, start, start + (size - 2 * margin) * 4);
  }

  const imageHeader = Buffer.alloc(13);
  imageHeader.writeUInt32BE(size);
  imageHeader.writeUInt32BE(size, 4);
  imageHeader[8] = 8;
  imageHeader[9] = 6; // RGBA

  const density = Buffer.alloc(9);
  density.writeUInt32BE(11811);
  density.writeUInt32BE(11811, 4);
  density[8] = 1; // Pixels per meter.

  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', imageHeader),
    chunk('pHYs', density),
    chunk('IDAT', deflateSync(pixels)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
