import { randomBytes } from 'node:crypto';

/**
 * A stand-in for the CJdropshipping API 2.0, shaped after its documentation.
 * It is NOT CJ: products are invented and named "MOCK". Used by cj.test.ts and
 * by `npm run cj:mock` (scripts/cj-mock-server.ts) for local demos.
 */
export interface MockVariant { vid: string; sku: string; key: string; price: number; weight: number; us: number; usFactory?: number; cn?: number }
export interface MockProduct { pid: string; name: string; sku: string; keyEn: string; categoryId: string; category: string; status: string; variants: MockVariant[]; images: string[] }
interface MockOrder { id: string; number: string; status: string; sandbox: number; track: string; amount: number; shipment: string; payId: string; body: any }

const CATEGORIES = [
  ['Bags & Shoes', "Women's Shoes", 'Fashion Sneakers', 'cat-shoes'],
  ['Home, Garden & Furniture', 'Festive & Party Supplies', 'Gift Boxes', 'cat-gift'],
  ['Home, Garden & Furniture', 'Kitchen, Dining & Bar', 'Kitchen Storage', 'cat-kitchen'],
  ['Health, Beauty & Hair', 'Skin Care', 'Face Masks', 'cat-beauty'],
  ['Pet Supplies', 'Pet Toys', 'Dog Toys', 'cat-pet'],
] as const;

const envelope = (data: unknown, extra: object = {}) => ({ code: 200, result: true, message: 'Success', data, requestId: 'mock', pointsInfo: { usedToday: 10, remaining: 49990, total: 50000 }, ...extra });
const refusal = (code: number, message: string, data: unknown = null) => ({ code, result: false, message, data, requestId: 'mock' });

export class CjMock {
  readonly calls: Array<{ method: string; path: string; query: URLSearchParams; body: any; token: string | null }> = [];
  readonly products: MockProduct[];
  readonly orders = new Map<string, MockOrder>();
  readonly openId = '1234567890123456789';
  /** Answers these paths once (first match) instead of the normal one; 'timeout' never answers. */
  readonly script: Array<{ path: string; answer: { status?: number; json: unknown } | 'timeout' | 'after-timeout' }> = [];
  apiKey: string;
  accessToken = '';
  refreshToken = '';
  balance = 500;
  baseShipping = 3.5;
  /** Shipping methods whose warehouse doesn't hold the goods. */
  readonly unstocked = new Set<string>();
  private seq = 0;

  constructor(options: { apiKey: string; prefix?: string; imageBase?: string }) {
    this.apiKey = options.apiKey;
    const run = options.prefix ?? 'M';
    const img = (n: string) => `${options.imageBase ?? 'https://cf.cjdropshipping.test'}/${encodeURIComponent(n)}.svg`;
    const make = (n: number, name: string, keyEn: string, variants: Array<[string, number, number, number]>): MockProduct => ({
      pid: `${run}-P${n}`,
      name: `MOCK ${name}`,
      sku: `CJMK${run}${n}`,
      keyEn,
      categoryId: CATEGORIES[n - 1][3],
      category: CATEGORIES[n - 1].slice(0, 3).join(' / '),
      status: '3',
      images: [img(`${name} front`), img(`${name} side`)],
      variants: variants.map(([key, price, weight, us], i) => ({ vid: `${run}-V${n}${i}`, sku: `CJMK${run}${n}${i}`, key, price, weight, us, cn: 1000, usFactory: 7 })),
    });
    this.products = [
      make(1, 'Canvas Sneakers', 'Color-Size', [['White-38', 11.2, 620, 40], ['White-39', 11.2, 640, 25], ['Black-39', 11.8, 640, 0]]),
      make(2, 'Keepsake Gift Box', 'Color', [['Rose Gold', 6.5, 300, 80], ['Navy-Blue', 6.5, 300, 12]]),
      make(3, 'Stackable Pantry Jars', 'Size', [['Set of 4', 9.4, 900, 60], ['Set of 8', 16.9, 1700, 33]]),
      make(4, 'Clay Face Mask', 'Size', [['100g', 3.8, 130, 150]]),
      make(5, 'Rope Dog Toy', 'Color', [['Multi', 2.6, 180, 210], ['Blue', 2.6, 180, 95]]),
    ];
  }

  private id(prefix: string) {
    return `${prefix}${Date.now()}${++this.seq}`;
  }

  private tokens() {
    this.accessToken = `access-${randomBytes(6).toString('hex')}`;
    this.refreshToken = `refresh-${randomBytes(6).toString('hex')}`;
    const later = new Date(Date.now() + 180 * 86_400_000).toISOString();
    return { accessToken: this.accessToken, accessTokenExpiryDate: later, refreshToken: this.refreshToken, refreshTokenExpiryDate: later };
  }

  /** Every product lies in a US warehouse of its own; the first digit of the product decides. */
  private inventory(v: MockVariant, p: MockProduct) {
    const f = v.usFactory ?? 0;
    return [
      { countryCode: 'US', totalInventory: v.us + (v.us ? f : 0), cjInventory: v.us, factoryInventory: v.us ? f : 0, verifiedWarehouse: '1', stock: [{ stockId: `wh-${p.pid}`, inventory: v.us, factoryInventory: v.us ? f : 0 }] },
      { countryCode: 'CN', totalInventory: v.cn, cjInventory: 0, factoryInventory: v.cn, verifiedWarehouse: '2' },
    ];
  }

  /** `raw` replaces the JSON body when a value can't be written with JSON.stringify (19-digit numbers). */
  handle(method: string, path: string, query: URLSearchParams, body: any, token: string | null): { status: number; json?: unknown; raw?: string } | 'timeout' {
    this.calls.push({ method, path, query, body, token });
    const s = this.script.findIndex((x) => x.path === path);
    if (s >= 0) {
      const { answer } = this.script.splice(s, 1)[0];
      if (answer === 'timeout') return 'timeout';
      if (answer === 'after-timeout') {
        this.answer(method, path, query, body, token);
        return 'timeout';
      }
      return { status: answer.status ?? 200, json: answer.json };
    }
    return this.answer(method, path, query, body, token);
  }

  private answer(method: string, path: string, query: URLSearchParams, body: any, token: string | null): { status: number; json?: unknown; raw?: string } {
    const good = (data: unknown) => ({ status: 200, json: envelope(data) });
    const bad = (code: number, message: string, data?: unknown) => ({ status: 200, json: refusal(code, message, data) });

    if (path === 'authentication/getAccessToken') {
      if (body.apiKey !== this.apiKey) return bad(1600005, 'APIkey is wrong, please check and try again');
      return { status: 200, raw: JSON.stringify(envelope({ openId: 'OPEN', ...this.tokens() })).replace('"OPEN"', this.openId) };
    }
    if (path === 'authentication/refreshAccessToken') {
      return body.refreshToken === this.refreshToken ? good(this.tokens()) : bad(1600003, 'Invalid Refresh token');
    }
    if (!token || token !== this.accessToken) return { status: 401, json: refusal(1600001, 'Invalid API key or access token') };

    if (path === 'setting/get') return good({ openId: this.openId, openName: 'mock', setting: { qpsLimit: 1 }, isSandbox: false });
    if (path === 'product/getCategory') {
      return good(CATEGORIES.map(([a, b, name, categoryId]) => ({ categoryFirstName: a, categoryFirstList: [{ categorySecondName: b, categorySecondList: [{ categoryId, categoryName: name }] }] })));
    }
    if (path === 'product/listV2') {
      const kw = query.get('keyWord')?.toLowerCase();
      const cat = query.get('categoryId');
      const several = query.get('lv3categoryList')?.split(',');
      const named = query.get('features') === 'enable_category';
      const rows = this.products.filter((p) => p.status === '3' && (!cat || p.categoryId === cat) && (!several || several.includes(p.categoryId)) && (!kw || p.name.toLowerCase().includes(kw)));
      return good({
        pageSize: 40, pageNumber: 1, totalRecords: rows.length, totalPages: 1,
        content: [{ productList: rows.map((p) => ({ id: p.pid, nameEn: p.name, sku: p.sku, bigImage: p.images[0], sellPrice: String(p.variants[0].price), threeCategoryName: named ? p.category.split(' / ')[2] : null, listedNum: 12, warehouseInventoryNum: p.variants.reduce((n, v) => n + v.us, 0) })) }],
      });
    }
    const product = this.products.find((p) => p.pid === query.get('pid'));
    if (path === 'product/query') {
      if (!product) return bad(1602001, 'Product not found');
      return good({
        pid: product.pid, productNameEn: product.name, productSku: product.sku, bigImage: product.images[0], productImageSet: product.images,
        productKeyEn: product.keyEn, categoryId: product.categoryId, categoryName: product.category, status: product.status, sellPrice: product.variants[0].price,
        description: `<p>${product.name}: an invented product for testing &amp; demos.</p><p><img src="x.jpg"/></p><ul><li>Ships from the US</li></ul><script>alert(1)</script>`,
        variants: product.variants.map((v) => ({ vid: v.vid, pid: product.pid, variantSku: v.sku, variantKey: v.key, variantNameEn: `${product.name} ${v.key}`, variantSellPrice: v.price, variantWeight: v.weight, variantLength: 200, variantWidth: 150, variantHeight: 80, variantImage: product.images[0] })),
      });
    }
    if (path === 'product/stock/getInventoryByPid') {
      if (!product) return bad(1602001, 'Product not found');
      return good({ inventories: [], variantInventories: product.variants.map((v) => ({ vid: v.vid, inventory: this.inventory(v, product) })) });
    }
    if (path === 'logistic/freightCalculate') {
      const grams = body.products.reduce((n: number, l: any) => n + l.quantity * (this.variant(l.vid)?.weight ?? 0), 0);
      const base = this.baseShipping + grams / 400;
      const option = (logisticName: string, price: number, logisticAging: string) => ({ logisticName, logisticAging, logisticPrice: Number(price.toFixed(2)), logisticPriceCn: 0, totalPostageFee: Number(price.toFixed(2)) });
      return good([option('Mock FedEx 2Day', base + 9, '2-3'), option('Mock USPS+', base, '2-5')]);
    }
    if (path === 'shopping/order/createOrderV2') return this.create(body);
    if (path === 'logistic/trackInfo') return good([{ trackingNumber: query.get('trackNumber'), trackingStatus: 'In transit', lastMileCarrier: 'USPS' }]);
    if (path === 'shopping/pay/getBalance') return good({ amount: this.balance, noWithdrawalAmount: 0, freezeAmount: 0 });

    const find = (v: string) => [...this.orders.values()].find((o) => o.id === v || o.shipment === v);
    if (path === 'shopping/order/getOrderDetail') {
      const o = find(query.get('orderId') ?? '');
      if (!o) return bad(1603100, 'Order not found');
      const sub = ['PENDING', 'PROCESSING'].includes(o.status);
      return good({ orderId: o.id, orderNum: o.number, orderStatus: sub ? 'UNSHIPPED' : o.status, subStatus: sub ? o.status : null, isSandbox: o.sandbox, orderAmount: o.amount, trackNumber: o.track || null, trackingUrl: o.track ? `https://track.test/${o.track}` : null, logisticName: o.body.logisticName });
    }
    if (path === 'shopping/order/addCart') {
      const o = find(body.cjOrderIdList[0]);
      if (o?.status === 'CREATED') o.status = 'IN_CART';
      return good({ successCount: 1 });
    }
    if (path === 'shopping/order/addCartConfirm') {
      const o = find(body.cjOrderIdList[0])!;
      if (o.status !== 'IN_CART') return good({ result: 3, shipmentsId: '' });
      const warehouses = new Set(o.body.products.map((l: any) => this.products.find((p) => p.variants.some((v) => v.vid === l.vid))?.pid));
      if (warehouses.size > 1 || this.unstocked.has(o.body.logisticName)) {
        return good({ result: 2, shipmentsId: null, interceptOrders: [{ orderCode: o.id, interceptReason: [{ interceptReasonCode: 2, simpleTip: '(Arcadia Pod, US) Insufficient inventory.' }] }] });
      }
      o.status = 'UNPAID';
      o.shipment = this.id('SH');
      return good({ result: 0, successCount: 1, submitSuccess: true, shipmentsId: o.shipment });
    }
    if (path === 'shopping/order/saveGenerateParentOrder') {
      const o = find(body.shipmentOrderId)!;
      o.payId = this.id('PAY');
      return good({ result: 0, payId: o.payId, orderMoney: o.amount });
    }
    if (path === 'shopping/sandbox/simulatePay' || path === 'shopping/pay/payBalanceV2') {
      const o = find(body.shipmentOrderId)!;
      const simulated = path.includes('simulatePay');
      if (simulated && !o.sandbox) return bad(811, 'Not a sandbox order');
      if (o.status !== 'UNPAID') return bad(1603001, 'pay order fail, order status is not unpaid.');
      if (!simulated) this.balance -= o.amount;
      o.status = 'PENDING';
      return good(simulated ? true : o.shipment);
    }
    if (path === 'shopping/order/getOrderLogisticsInfo') {
      if (!find(query.get('orderCode') ?? '')) return bad(1600300, 'orderCode can not be blank');
      return good([['1', 'Mock USPS+', 5.1], ['2', 'Mock FedEx 2Day', 14.1]].map(([id, logisticsName, postage]) => ({ id, logisticsName, postage, postageDiscountPrice: postage, hasStock: !this.unstocked.has(String(logisticsName)) })));
    }
    if (path === 'shopping/order/updateLogistics') {
      find(body.orderCode)!.body.logisticName = body.logisticsName;
      return good({ interceptAbnormalReasons: [] });
    }
    if (path === 'shopping/order/deleteOrder' && method === 'DELETE') {
      const o = find(query.get('orderId') ?? '');
      if (!o || !['CREATED', 'IN_CART'].includes(o.status)) return bad(1603002, 'Order delete fail');
      o.status = 'TRASH';
      return good(o.id);
    }
    if (path === 'webhook/set') return good(true);
    return { status: 404, json: refusal(1600101, 'Interface not found') };
  }

  private variant(vid: string) {
    return this.products.flatMap((p) => p.variants).find((v) => v.vid === vid);
  }

  private create(body: any) {
    const same = this.orders.get(body.orderNumber);
    if (same && ['TRASH', 'CANCELLED', 'SHIPPED'].includes(same.status)) return { status: 200, json: refusal(1603003, 'Order exists') };
    const o = same ?? {
      id: this.id('CJ'), number: body.orderNumber, status: 'CREATED', sandbox: body.isSandbox, track: '', shipment: '', payId: '', body,
      amount: Number((body.products.reduce((n: number, l: any) => n + l.quantity * (this.variant(l.vid)?.price ?? 0), 0) + 5).toFixed(2)),
    };
    this.orders.set(body.orderNumber, o);
    return { status: 200, json: envelope({ orderId: o.id, orderNumber: o.number, orderStatus: '', orderAmount: null, productAmount: o.amount - 5, postageAmount: 5, logisticsMiss: false, interceptOrderReasons: [] }) };
  }
}
