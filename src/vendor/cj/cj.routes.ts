import express, { Router } from 'express';
import { currentUser, requireAuth, requireRole } from '../../auth/auth.middleware';
import { created, ok } from '../../common/api-response';
import { parseBody, pathUuid, ValidationError } from '../../common/validation';
import type { Container } from '../../container';
import { CATALOG_ROLES } from '../../routes';
import { CjSubmitSchema } from './cj.orders';
import { CjCatalogQuerySchema, CjImportSchema, CjQuoteSchema, CjSyncSchema } from './cj.service';
import { CjWebhookSetupSchema } from './cj.webhook';

/**
 * Admin › Vendors › CJdropshipping. Catalog staff browse, import and sync;
 * orders, payments and webhooks are admin only.
 */
export function cjRoutes(c: Container): Router {
  const r = Router();
  const staff = [requireAuth, requireRole(...CATALOG_ROLES)];
  const admin = [requireAuth, requireRole('ROLE_ADMIN')];
  const actor = (req: express.Request) => {
    const u = currentUser(req);
    return { id: u.id, email: u.email };
  };
  const pid = (v: unknown) => {
    if (typeof v !== 'string' || !/^[A-Za-z0-9-]{1,100}$/.test(v)) throw new ValidationError({ productId: 'must be a CJ product ID' });
    return v;
  };
  const BASE = '/vendors/cj';

  r.get(`${BASE}/status`, ...staff, async (_req, res) => {
    res.json(ok(await c.cj.status()));
  });
  r.get(`${BASE}/categories`, ...staff, async (_req, res) => {
    res.json(ok(await c.cj.categories()));
  });
  r.get(`${BASE}/catalog`, ...staff, async (req, res) => {
    const query = Object.fromEntries(Object.entries(req.query).filter(([, v]) => v !== ''));
    res.json(ok(await c.cj.listCatalog(parseBody(CjCatalogQuerySchema, query))));
  });
  r.get(`${BASE}/catalog/:productId`, ...staff, async (req, res) => {
    res.json(ok(await c.cj.catalogProduct(pid(req.params.productId))));
  });
  r.post(`${BASE}/catalog/:productId/shipping`, ...staff, async (req, res) => {
    res.json(ok(await c.cj.quote(pid(req.params.productId), parseBody(CjQuoteSchema, req.body))));
  });
  r.post(`${BASE}/catalog/:productId/import`, ...staff, async (req, res) => {
    const input = parseBody(CjImportSchema, req.body);
    res.status(201).json(created(await c.cj.importProduct(pid(req.params.productId), input, actor(req)), 'Product imported from CJ'));
  });
  r.get(`${BASE}/products`, ...staff, async (_req, res) => {
    res.json(ok(await c.cj.listLinks()));
  });
  r.post(`${BASE}/products/:id/sync`, ...staff, async (req, res) => {
    res.json(ok(await c.cj.syncOne(pathUuid(req.params.id)), 'Synced'));
  });
  /** Syncs every product, as many as fit in one request; send `before` back while any remain. */
  r.post(`${BASE}/sync`, ...staff, async (req, res) => {
    const { before } = parseBody(CjSyncSchema, req.body ?? {});
    await c.cj.connect();
    res.json(ok(await c.cj.syncDue({ before: before && before < new Date() ? before : undefined })));
  });

  r.get(`${BASE}/orders`, ...admin, async (_req, res) => {
    res.json(ok(await c.cjOrders.list()));
  });
  r.get(`${BASE}/orders/:orderId/shipping`, ...admin, async (req, res) => {
    res.json(ok(await c.cjOrders.shippingOptions(pathUuid(req.params.orderId, 'orderId'))));
  });
  r.post(`${BASE}/orders/:orderId/submit`, ...admin, async (req, res) => {
    const { shipMethod } = parseBody(CjSubmitSchema, req.body ?? {});
    res.status(201).json(created(await c.cjOrders.submit(pathUuid(req.params.orderId, 'orderId'), shipMethod, actor(req)), 'Order sent to CJ'));
  });
  r.post(`${BASE}/submissions/:id/pay`, ...admin, async (req, res) => {
    res.json(ok(await c.cjOrders.pay(pathUuid(req.params.id), actor(req))));
  });
  r.post(`${BASE}/submissions/:id/refresh`, ...admin, async (req, res) => {
    res.json(ok(await c.cjOrders.refresh(pathUuid(req.params.id))));
  });
  r.post(`${BASE}/submissions/:id/cancel`, ...admin, async (req, res) => {
    res.json(ok(await c.cjOrders.cancel(pathUuid(req.params.id), actor(req))));
  });
  r.post(`${BASE}/submissions/:id/shipment`, ...admin, async (req, res) => {
    res.json(ok(await c.cjOrders.recordShipment(pathUuid(req.params.id), actor(req))));
  });
  r.post(`${BASE}/webhooks`, ...admin, async (req, res) => {
    res.json(ok(await c.cjWebhook.configure(parseBody(CjWebhookSetupSchema, req.body))));
  });
  return r;
}

/** Public: authenticity is the `sign` header over the raw bytes, so mount before the JSON parser. */
export function cjWebhookRoutes(c: Container): Router {
  const r = Router();
  r.post('/', express.raw({ type: () => true, limit: '1mb' }), async (req, res) => {
    await c.cjWebhook.receive(Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), req.header('sign'));
    res.json(ok(null));
  });
  return r;
}
