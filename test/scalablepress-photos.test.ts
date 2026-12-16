import type { ProductImage } from '@prisma/client';
import { expect, it, vi } from 'vitest';
import { imageUrls, primaryImageUrl } from '../src/product/product.mapper';
import { displayPhotos, productPhotos, storePhotos } from '../src/vendor/scalablepress/scalablepress.photos';

it('requires the supplier brand, style, SanMar code and exact variant color for the expanded index', () => {
  const properties = { brand: 'Port Authority', style: 'A500', alternateStyles: { SANMAR: 'A500' } };
  const apron = { productId: 'port-authority-port-authority-â-full-length-apron-with-pockets', name: 'Apron', properties };
  expect(productPhotos(apron)('black')[0]).toContain('A500_black_model_front');
  expect(productPhotos(apron)('coal black')).toEqual([]);
  expect(productPhotos({ ...apron, properties: { ...properties, alternateStyles: { SANMAR: 'A510' } } })('black')).toEqual([]);
  expect(productPhotos({ ...apron, properties: { ...properties, brand: 'Other' } })('black')).toEqual([]);
});

const canvas = {
  productId: 'canvas-usa-short-sleeve-t-shirt',
  name: 'Canvas USA Short Sleeve T-Shirt',
  properties: { brand: 'Bella + Canvas', style: '3001U' },
  image: { url: 'https://www.alphabroder.com/images/3001u.jpg' },
  colors: ['Dark Grey Heather', 'Red', 'Leaf'].map((name) => ({
    name,
    images: [{ label: 'Front', url: 'https://www.alphabroder.com/old.jpg' }],
  })),
};

it('matches exact Canvas colors and refuses discontinued links, unknown colors and mismatched styles', () => {
  const gallery = productPhotos(canvas);
  expect(gallery(' dark grey heather ')).toEqual([expect.stringContaining('BC3001UDkGyHthrFlatFront')]);
  expect(gallery('RED')).toEqual([expect.stringContaining('BC3001URedFlatFront')]);
  expect(gallery('leaf')).toEqual([]);
  expect(gallery('dark red')).toEqual([]);
  expect(productPhotos({ ...canvas, properties: { ...canvas.properties, style: '3001' } })('red')).toEqual([]);
});

it('repairs a legacy Canvas storefront response without replacing manual edits or modifying the original', () => {
  const saved = { sku: 'SP-canvas-usa-short-sleeve-t-shirt-true-royal-xsml', color: 'true royal', size: 'xsml',
    images: [{ url: canvas.image.url, isPrimary: true }] };
  expect(displayPhotos(saved)[0].url).toContain('BC3001UTrueRoyal');
  expect(saved.images[0].url).toBe(canvas.image.url);
  expect(displayPhotos({ ...saved, color: 'red' })).toBe(saved.images);
  const manual = [{ url: 'https://store.example.com/custom.jpg', isPrimary: true }];
  expect(displayPhotos({ ...saved, images: manual })).toBe(manual);
});

it('keeps the front first and only same-color secondary images', () => {
  const front = 'https://cdn.example.com/red-front.jpg';
  const back = 'https://cdn.example.com/red-back.jpg';
  const gallery = productPhotos({
    ...canvas, productId: 'another', image: { url: 'https://cdn.example.com/blue.jpg' },
    colors: [
      { name: 'Red', images: [{ url: back }, { label: 'Front', url: front }] },
      { name: 'White', images: [{ url: 'https://cdn.example.com/image_unavailable.png' }] },
    ],
  });
  expect(gallery('red')).toEqual([front, back]);
  expect(gallery('white')).toEqual([]);
  expect(gallery('blue')).toEqual([]);
});

it('copies each replacement photo once across sizes and passes its URL to the store image mappers', async () => {
  const gallery = productPhotos(canvas);
  const variants = ['red', 'Red', 'dark grey heather'].map((color) => ({ imageUrls: gallery(color) }));
  const copy = vi.fn(async (url: string) => ({
    url: 'https://storage.example.com/' + url.split('/').pop(),
    storageKey: 'key', width: 1200, height: 1200, contentType: 'image/jpeg', fileSizeBytes: 123,
  }));
  await storePhotos(variants, { enabled: true, storeFromUrl: copy }, 'admin');
  expect(copy).toHaveBeenCalledTimes(2);
  expect(variants[0]).toEqual(variants[1]);
  expect(variants[0]).not.toEqual(variants[2]);
  const images = variants[0].imageUrls.map((url) => ({ url, isPrimary: true } as ProductImage));
  expect(primaryImageUrl(images)).toMatch(/^https:\/\/storage\.example\.com\/.*BC3001URed/);
  expect(imageUrls(images)).toEqual(variants[0].imageUrls);
});

it('keeps the verified URL when storage is disabled or a copy fails and still copies other colors', async () => {
  const url = productPhotos(canvas)('red')[0];
  const variants = [{ imageUrls: [url] }];
  const copy = vi.fn().mockRejectedValue(new Error('copy failed'));
  await storePhotos(variants, { enabled: false, storeFromUrl: copy }, 'admin');
  expect(copy).not.toHaveBeenCalled();
  expect(variants[0].imageUrls).toEqual([url]);
  variants.push({ imageUrls: productPhotos(canvas)('dark grey heather') });
  copy.mockRejectedValueOnce(new Error('copy failed')).mockResolvedValueOnce({ url: 'https://store.test/grey.jpg' });
  await storePhotos(variants, { enabled: true, storeFromUrl: copy }, 'admin');
  expect(variants.map(v => v.imageUrls)).toEqual([[url], ['https://store.test/grey.jpg']]);
});
