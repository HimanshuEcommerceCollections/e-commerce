import sharp from 'sharp';
import { ValidationError } from '../common/validation';
import { frontPrintLayout } from '../vendor/scalablepress/scalablepress.personalization';

const invalid = (message: string) => new ValidationError({ printFileUrl: message });

/** Convert the customer's transparent, single-ink canvas into vector EPS.
 * Only server-generated numeric paths are written. No uploaded PostScript,
 * URLs or user-entered strings are interpolated into a print file. */
export async function screenArt(png: Buffer, ink: 'white' | 'black') {
  const { width, height, dpi } = frontPrintLayout;
  if (png.length > 4 * 1024 * 1024 || png.toString('hex', 0, 8) !== '89504e470d0a1a0a') {
    throw invalid('Upload a valid screen print canvas.');
  }
  const decoded = await sharp(png, { limitInputPixels: width * height, failOn: 'warning' })
    .toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true }).catch(() => null);
  if (!decoded || decoded.info.width !== width || decoded.info.height !== height || decoded.info.channels !== 4) {
    throw invalid(`Use the full ${width} × ${height} screen print canvas.`);
  }
  const { data } = decoded;
  const tone = ink === 'white' ? 255 : 0;
  const paths: string[] = [];
  let pixels = 0;
  // Merge identical runs in adjacent scan lines. Cap complexity before saving.
  let open = new Map<number, number>();
  for (let y = 0; y <= height; y++) {
    const next = new Map<number, number>();
    let start = -1;
    for (let x = 0; y < height && x <= width; x++) {
      const i = (y * width + x) * 4;
      if (x < width && data[i + 3] >= 128) {
        if (data[i] !== tone || data[i + 1] !== tone || data[i + 2] !== tone) {
          throw invalid(`This product uses ${ink} ink only. Refresh the preview and try again.`);
        }
        if (start === -1) start = x;
        pixels++;
      } else if (start !== -1) {
        const key = start * (width + 1) + x;
        next.set(key, open.get(key) ?? y);
        open.delete(key);
        start = -1;
      }
    }
    for (const [key, top] of open) {
      const left = Math.floor(key / (width + 1));
      const right = key % (width + 1);
      if (paths.length >= 100000) throw invalid('Too much detail for one ink. Try a simpler logo or text.');
      paths.push(`${left} ${height - y} ${right - left} ${y - top} rectfill`);
    }
    open = next;
  }
  if (!pixels) throw invalid('Add visible artwork or text inside the print area.');
  return Buffer.from(['%!PS-Adobe-3.0 EPSF-3.0', `%%BoundingBox: 0 0 ${width * 72 / dpi} ${height * 72 / dpi}`,
    '%%LanguageLevel: 2', '%%EndComments', 'gsave', `${72 / dpi} ${72 / dpi} scale`,
    `${tone / 255} setgray`, ...paths, 'grestore', 'showpage', '%%EOF', ''].join('\n'), 'ascii');
}
