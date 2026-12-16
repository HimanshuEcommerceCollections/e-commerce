import { DomainError } from '../../common/errors';
import { logger } from '../../common/logger';
import { dtgLayout, layoutFor, type PrintChoice } from './print-method';
import { quoteArtworkPng } from './quote-artwork';

/**
 * Thin client for Scalable Press's v2 REST API (https://api.scalablepress.com).
 * Authentication uses HTTP Basic Auth with an empty username and the API key
 * as password: `Authorization: Basic base64(':' + apiKey)`.
 */

export interface ScalablePressCategory {
  categoryId: string;
  name: string;
  type?: string;
  family?: string;
  image?: { label?: string; url?: string };
  url?: string;
}

export interface ScalablePressCategoryProduct {
  id: string;
  name: string;
  style?: string;
  url?: string;
}

export interface ScalablePressCategoryDetail extends ScalablePressCategory {
  products: ScalablePressCategoryProduct[];
}

export interface ScalablePressColor {
  name: string;
  hex?: string;
  class?: string;
  images?: Array<{ label?: string; url?: string }>;
  sizes?: string[];
  templates?: Record<string, string>;
}

export interface ScalablePressProduct {
  productId: string;
  name: string;
  type?: string;
  description?: string;
  comments?: string;
  categoryId?: string;
  categoryIdentifier?: string;
  available?: boolean;
  image?: { label?: string; url?: string };
  additionalImages?: Array<{ label?: string; url?: string }>;
  colors?: ScalablePressColor[];
  properties?: {
    brand?: string;
    style?: string;
    alternateStyles?: { SANMAR?: string };
    dtg?: boolean;
    screenprint?: boolean;
    poster?: boolean;
    material?: string;
    startingAtPrice?: number;
    sla?: { days?: number };
  };
}

export interface ScalablePressItem {
  size: string;
  color: string;
  GTIN?: string;
  weight?: number;
  /** Unit blank cost in cents. */
  price?: number;
  quantity?: number;
  tags?: string[];
}

/** GET /v2/products/:id/items -> { [color]: { [size]: ScalablePressItem } } */
export type ScalablePressItemsMatrix = Record<string, Record<string, ScalablePressItem>>;

export const SCALABLE_PRESS_DTG_FRONT_LAYOUT = dtgLayout;

export interface ScalablePressDesignRequest {
  type: 'dtg' | 'screenprint' | 'sublimation' | 'case' | 'mug' | 'poster' | 'embroidery';
  sides: {
    front: {
      artwork: string;
      colors?: string[];
      dimensions?: { width?: number; height?: number };
      position?: { horizontal?: string; offset?: { top?: number; left?: number } };
    };
  };
}

export interface ScalablePressDesignResponse {
  designId: string;
  mode?: string;
  type?: string;
}

export interface ScalablePressQuoteRequest {
  type: string;
  designId: string;
  sides?: Record<string, unknown>;
  products: Array<{
    id: string;
    color: string;
    size: string;
    quantity: number;
  }>;
  address: {
    name: string;
    address1: string;
    address2?: string;
    city: string;
    state: string;
    zip: string;
    country: string;
  };
  features?: {
    shipping?: string;
  };
}

export interface ScalablePressQuoteResponse {
  total?: number;
  subtotal?: number;
  shipping?: number;
  tax?: number;
  fees?: number;
  orderToken?: string | null;
  mode?: string;
  breakdown?: Array<{ blanks?: number; printing?: number }>;
  issues?: ScalablePressQuoteIssue[];
  orderIssues?: ScalablePressQuoteIssue[];
  warnings?: string[];
}

interface ScalablePressQuoteIssue {
  code?: string;
  path?: string;
  message?: unknown;
}

export interface ScalablePressOrderResponse {
  orderId: string;
  status?: string;
  mode?: string;
  total?: number;
  subtotal?: number;
  shipping?: number;
  tax?: number;
  items?: Array<Record<string, unknown>>;
  events?: Array<Record<string, unknown>>;
  tracking?: string[];
}

export interface ScalablePressConnection {
  apiKey: string;
  testMode: boolean;
  apiBaseUrl: string;
  timeoutMs: number;
}

export class ScalablePressApiError extends DomainError {
  constructor(
    status: number,
    message: string,
    public readonly body?: unknown,
  ) {
    super(status, message);
  }
}

function formatScalablePressError(body: unknown, status: number, fallback: string): string {
  if (body && typeof body === 'object') {
    const b = body as { message?: unknown; issues?: Array<{ path?: string; message?: unknown; code?: string }> };
    if (Array.isArray(b.issues) && b.issues.length) {
      const first = b.issues
        .slice(0, 3)
        .map((i) => {
          const msg = Array.isArray(i.message) ? i.message.filter(Boolean).join(', ') : i.message;
          return `${i.path ?? 'field'}: ${msg || i.code || 'invalid'}`;
        })
        .join('; ');
      if (first) return `Scalable Press: ${first}`;
    }
    if (typeof b.message === 'string' && b.message.trim()) {
      return `Scalable Press: ${b.message.trim()}`;
    }
  }
  return `Scalable Press answered HTTP ${status}${fallback ? ` ${fallback}` : ''}`;
}

export class ScalablePressClient {
  constructor(private readonly conn: ScalablePressConnection) {}

  private authHeader(): string {
    return `Basic ${Buffer.from(`:${this.conn.apiKey}`).toString('base64')}`;
  }

  private async request<T>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown, timeoutMs = this.conn.timeoutMs): Promise<T> {
    const base = this.conn.apiBaseUrl.replace(/\/+$/, '');
    const url = `${base}${path.startsWith('/') ? path : `/${path}`}`;
    const headers: Record<string, string> = {
      Accept: 'application/json',
      Authorization: this.authHeader(),
    };
    if (body !== undefined && !(body instanceof FormData)) {
      headers['Content-Type'] = 'application/json';
    }

    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers,
        body: body instanceof FormData ? body : body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const timedOut = err instanceof Error && err.name === 'TimeoutError';
      throw new ScalablePressApiError(502, timedOut ? 'Scalable Press did not answer in time' : 'Could not reach Scalable Press');
    }

    const text = await res.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }

    if (!res.ok) {
      if (res.status === 429) logger('scalablepress').warn(`Supplier rate limit (429) on ${method} ${path.split('/')[2]}`);
      const status = res.status >= 400 && res.status < 500 ? 409 : 502;
      throw new ScalablePressApiError(status, formatScalablePressError(parsed, res.status, res.statusText), parsed);
    }

    return parsed as T;
  }

  getCategories() {
    return this.request<ScalablePressCategory[]>('GET', '/v2/categories');
  }

  getCategory(categoryId: string) {
    return this.request<ScalablePressCategoryDetail>('GET', `/v2/categories/${encodeURIComponent(categoryId)}`);
  }

  getProduct(productId: string) {
    return this.request<ScalablePressProduct>('GET', `/v2/products/${encodeURIComponent(productId)}`);
  }

  getProductItems(productId: string) {
    return this.request<ScalablePressItemsMatrix>('GET', `/v2/products/${encodeURIComponent(productId)}/items`);
  }

  getProductAvailability(productId: string) {
    const path = `/v2/products/${encodeURIComponent(productId)}/availability`;
    return this.request<unknown>('GET', path, undefined, Math.min(this.conn.timeoutMs, 4000));
  }

  createDesign(body: ScalablePressDesignRequest) {
    return this.request<ScalablePressDesignResponse>('POST', '/v2/design', body);
  }

  createQuoteDesign(choice: PrintChoice = { printMethod: 'dtg' }) {
    const { dimensions, position, colors } = layoutFor(choice);
    const form = new FormData();
    form.set('name', 'Ecommerce Collections quote preview');
    form.set('type', choice.printMethod);
    if (colors) {
      // One named ink, matching the production artwork contract.
      const gray = choice.ink === 'white' ? 1 : 0;
      const eps = ['%!PS-Adobe-3.0 EPSF-3.0', '%%BoundingBox: 0 0 720 720', '%%EndComments',
        gray + ' setgray', '360 360 300 0 360 arc fill', 'showpage', '%%EOF', ''].join('\n');
      form.set('sides[front][colors][0]', colors[0]);
      form.set('sides[front][artwork]', new Blob([eps], { type: 'application/postscript' }), 'quote-preview.eps');
    } else {
      const png = choice.printMethod === 'poster' ? quoteArtworkPng(17, 11, 100) : quoteArtworkPng(dimensions.width);
      form.set('sides[front][artwork]', new Blob([new Uint8Array(png)], { type: 'image/png' }), 'quote-preview.png');
    }
    form.set('sides[front][dimensions][width]', String(dimensions.width));
    if (position) {
      form.set('sides[front][position][horizontal]', position.horizontal);
      form.set('sides[front][position][offset][top]', String(position.offset.top));
    }
    return this.request<ScalablePressDesignResponse>('POST', '/v2/design', form);
  }

  createQuote(body: ScalablePressQuoteRequest) {
    return this.request<ScalablePressQuoteResponse>('POST', '/v2/quote', body);
  }

  placeOrder(orderToken: string) {
    return this.request<ScalablePressOrderResponse>('POST', '/v2/order', { orderToken });
  }

  getOrder(orderId: string) {
    return this.request<ScalablePressOrderResponse>('GET', `/v2/order/${encodeURIComponent(orderId)}`);
  }
}
