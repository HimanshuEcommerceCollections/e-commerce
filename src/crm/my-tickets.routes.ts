import { Router } from 'express';
import { currentUser, requireAuth, requireRole } from '../auth/auth.middleware';
import { created, ok } from '../common/api-response';
import { parseBody } from '../common/validation';
import type { Container } from '../container';
import { MyTicketCreateSchema, MyTicketReplySchema } from './crm.my-tickets.service';

/**
 * /api/users/me/tickets: the signed-in shopper's own help tickets, with the
 * team's replies, and a way to write back or open a new one. Customers only;
 * each ticket is checked against the shopper's own profile.
 */
export function myTicketRoutes(c: Container): Router {
  const r = Router();
  r.use(requireAuth, requireRole('ROLE_CUSTOMER'));
  const mine = c.crm.myTickets;

  r.get('/', async (req, res) => {
    res.json(ok(await mine.list(currentUser(req))));
  });
  r.get('/waiting', async (req, res) => {
    res.json(ok({ waiting: await mine.waiting(currentUser(req)) }));
  });
  r.post('/', async (req, res) => {
    const input = parseBody(MyTicketCreateSchema, req.body);
    res.status(201).json(created(await mine.create(currentUser(req), input), 'Message received'));
  });
  r.get('/:reference', async (req, res) => {
    res.json(ok(await mine.get(currentUser(req), req.params.reference)));
  });
  r.post('/:reference/messages', async (req, res) => {
    const input = parseBody(MyTicketReplySchema, req.body);
    res.status(201).json(created(await mine.reply(currentUser(req), req.params.reference, input), 'Reply sent'));
  });
  return r;
}
