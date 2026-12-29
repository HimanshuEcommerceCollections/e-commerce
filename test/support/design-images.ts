import { keyUnder, type ObjectStorage } from '../../src/storage/object-storage';

export class MemoryStorage implements ObjectStorage {
  readonly provider = 'memory';
  readonly objects = new Map<string, Buffer>();
  async put(key: string, body: Buffer) {
    this.objects.set(key, body);
    return `https://img.test.local/${key}`;
  }
  async delete(keys: string[]) {
    for (const k of keys) this.objects.delete(k);
  }
  keyOf(url: string) {
    return keyUnder(url, 'https://img.test.local');
  }
  owns(url: string) {
    return new URL(url).origin === 'https://img.test.local';
  }
  urlFor(key: string) {
    return `https://img.test.local/${key}`;
  }
  async get(key: string) {
    return this.objects.get(key) ?? null;
  }
}

/** The smallest buffer image-size reads as a PNG of this size. */
export function png(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write('IHDR', 4, 'ascii');
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  ihdr.set([8, 6, 0, 0, 0], 16);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr]);
}
