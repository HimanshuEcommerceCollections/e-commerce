const SKU_PREFIX = 'SP-';
const slugPart = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');

export const ourSku = (productId: string, color: string, size: string) =>
  `${SKU_PREFIX}${slugPart(productId).slice(0, 40)}-${slugPart(color).slice(0, 30)}-${slugPart(size).slice(0, 15)}`.slice(0, 100);
