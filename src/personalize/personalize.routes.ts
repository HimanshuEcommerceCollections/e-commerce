import express, { Router } from 'express';
import multer from 'multer';
import { authRateLimit } from '../auth/rate-limit';
import { created, ok } from '../common/api-response';
import { DomainError } from '../common/errors';
import { parseBody, pathUuid } from '../common/validation';
import type { Container } from '../container';
import { uploadsNotConfigured } from '../storage/object-storage';
import { DesignCreateSchema, PrintUploadDoneSchema, PrintUploadSchema } from './personalize.service';

/**
 * /api/personalize: public, so guests can personalize too. Uploads and new
 * designs store files, so they are rate limited per client IP (always on).
 */
export function personalizeRoutes(c: Container): Router {
  const r = Router();
  const svc = c.personalize;
  // About 3 designs a minute (each design is up to 3 uploads + 1 create), bursts of 40.
  const limited = authRateLimit({ enabled: true, capacity: 40, refillPerMinute: 12, paths: ['/'] });
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: c.config.imageStorage.maxFileSizeBytes, files: 1 },
  });
  const multipart: express.RequestHandler = (req, _res, next) => {
    if (!req.is('multipart/form-data')) {
      throw new DomainError(415, `Unsupported content type: ${req.headers['content-type'] ?? 'none'}`);
    }
    next();
  };
  const uploadsOn: express.RequestHandler = (_req, _res, next) => {
    if (!c.imageUploads.enabled) throw uploadsNotConfigured();
    next();
  };
  const userId = (req: express.Request) => req.user?.id ?? null;

  /**
   * The designer's print area and mockup for a product (enabled: false when it
   * can't be personalized). ?productId= picks the variant: print sizes differ.
   */
  r.get('/products/:parentId', async (req, res) => {
    const productId = typeof req.query.productId === 'string' ? pathUuid(req.query.productId, 'productId') : undefined;
    res.json(ok(await svc.spec(pathUuid(req.params.parentId, 'parentId'), productId)));
  });

  /** One image file (artwork, print file or preview), multipart part 'file'. */
  r.post('/uploads', limited, uploadsOn, multipart, upload.single('file'), async (req, res) => {
    if (!req.file) throw new DomainError(400, "Send the file as multipart/form-data in a part named 'file'");
    res.status(201).json(created(await svc.upload(req.file.buffer, userId(req)), 'Image uploaded'));
  });

  /**
   * A print file too big for an API request goes straight to storage: start
   * returns a short-lived token for one PNG, complete checks what arrived.
   */
  r.post('/uploads/direct', limited, uploadsOn, async (req, res) => {
    const file = parseBody(PrintUploadSchema, req.body);
    res.status(201).json(created(await c.imageUploads.startDirectUpload({ ...file, contentType: 'image/png' }, userId(req)), 'Upload started'));
  });
  r.post('/uploads/direct/complete', limited, uploadsOn, async (req, res) => {
    const { storageKey } = parseBody(PrintUploadDoneSchema, req.body);
    res.json(ok(await c.imageUploads.finishDirectUpload(storageKey, userId(req)), 'Image uploaded'));
  });

  r.post('/designs', limited, async (req, res) => {
    const input = parseBody(DesignCreateSchema, req.body);
    res.status(201).json(created(await svc.createDesign(input, userId(req)), 'Design saved'));
  });

  /** Poll for Gooten's mockup after creating a design. */
  r.get('/designs/:id', async (req, res) => {
    res.json(ok(await svc.getDesign(pathUuid(req.params.id))));
  });

  return r;
}
