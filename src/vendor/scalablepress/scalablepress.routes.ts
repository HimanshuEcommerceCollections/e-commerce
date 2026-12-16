import express, { Router } from 'express';
import { currentUser, requireAuth, requireRole } from '../../auth/auth.middleware';
import { created, ok } from '../../common/api-response';
import { parseBody, pathUuid, ValidationError } from '../../common/validation';
import type { Container } from '../../container';
import { CATALOG_ROLES } from '../../routes';
import {
  SP_CATALOG_SHOW,
  ScalablePressImportSchema,
  ScalablePressLinkUpdateSchema,
  ScalablePressSubmitSchema,
  type SpCatalogShow,
} from './scalablepress.service';
import { ScalablePressUnitQuoteSchema } from './scalablepress.unit-quote';

/**
 * Admin › Vendors › Scalable Press. Catalog staff browse Scalable Press's catalog
 * and import products; sending orders (which bills the account) is admin only.
 */
export function scalablePressRoutes(c: Container): Router {
  const r = Router();
  const staff = [requireAuth, requireRole(...CATALOG_ROLES)];
  const admin = [requireAuth, requireRole('ROLE_ADMIN')];
  const svc = c.scalablePress;
  const actor = (req: express.Request) => {
    const u = currentUser(req);
    return { id: u.id, email: u.email };
  };
  const productId = (v: string | string[] | undefined) => {
    const s = typeof v === 'string' ? decodeURIComponent(v).trim() : '';
    if (!s || s.length > 200 || /[\\/]|\.\./.test(s)) {
      throw new ValidationError({ productId: 'invalid Scalable Press product ID' });
    }
    return s;
  };
  const text = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);

  r.get('/vendors/scalablepress/status', ...staff, async (_req, res) => {
    res.json(ok(await svc.status()));
  });
  r.get('/vendors/scalablepress/catalog', ...staff, async (req, res) => {
    const show = text(req.query.show);
    if (show !== undefined && !(SP_CATALOG_SHOW as readonly string[]).includes(show)) {
      throw new ValidationError({ show: `must be one of ${SP_CATALOG_SHOW.join(', ')}` });
    }
    const rawOffset = req.query.stockOffset;
    let stockOffset: number | undefined;
    if (rawOffset !== undefined) {
      if (typeof rawOffset !== 'string' || !/^\d+$/.test(rawOffset) || !Number.isSafeInteger(Number(rawOffset))) {
        throw new ValidationError({ stockOffset: 'must be a non-negative integer' });
      }
      stockOffset = Number(rawOffset);
    }
    const streaming = stockOffset !== undefined && req.query.stream === '1';
    const stream = streaming ? {
      stopped: () => res.destroyed,
      emit: (progress: unknown) => res.write(JSON.stringify({ progress }) + '\n'),
    } : undefined;
    if (streaming) res.set({
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'private, no-store, no-transform',
      'X-Accel-Buffering': 'no',
    });
    const catalog = await svc.listCatalog(text(req.query.search), text(req.query.category), show as SpCatalogShow | undefined, stockOffset, stream);
    if (res.destroyed) return;
    if (streaming) res.end(JSON.stringify(ok(catalog)) + '\n');
    else res.json(ok(catalog));
  });
  r.get('/vendors/scalablepress/catalog/:productId', ...staff, async (req, res) => {
    res.json(ok(await svc.catalogProduct(productId(req.params.productId))));
  });
  r.post('/vendors/scalablepress/catalog/:productId/import-readiness', ...staff, async (req, res) => {
    res.json(ok(await svc.catalogImportReadiness(productId(req.params.productId))));
  });
  r.post('/vendors/scalablepress/catalog/:productId/unit-quote', ...staff, async (req, res) => {
    const input = parseBody(ScalablePressUnitQuoteSchema, req.body);
    res.json(ok(await svc.quoteVariant(productId(req.params.productId), input)));
  });
  r.post('/vendors/scalablepress/catalog/:productId/import', ...staff, async (req, res) => {
    const id = productId(req.params.productId);
    const input = parseBody(ScalablePressImportSchema, req.body);
    res.status(201).json(created(await svc.importProduct(id, input, actor(req)), 'Product imported from Scalable Press'));
  });
  r.get('/vendors/scalablepress/products', ...staff, async (_req, res) => {
    res.json(ok(await svc.listLinks()));
  });
  r.patch('/vendors/scalablepress/products/:id', ...staff, async (req, res) => {
    const id = pathUuid(req.params.id);
    res.json(ok(await svc.updateLink(id, parseBody(ScalablePressLinkUpdateSchema, req.body)), 'Saved'));
  });

  r.get('/vendors/scalablepress/orders', ...admin, async (_req, res) => {
    res.json(ok(await svc.listOrders()));
  });
  r.post('/vendors/scalablepress/orders/:orderId/submit', ...admin, async (req, res) => {
    const orderId = pathUuid(req.params.orderId, 'orderId');
    const input = parseBody(ScalablePressSubmitSchema, req.body);
    res.status(201).json(created(await svc.submitOrder(orderId, input.shipMethod ?? 'STANDARD', actor(req)), 'Order sent to Scalable Press'));
  });
  r.post('/vendors/scalablepress/submissions/:id/refresh', ...admin, async (req, res) => {
    res.json(ok(await svc.refreshSubmission(pathUuid(req.params.id))));
  });

  return r;
}
