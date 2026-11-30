import type { PrismaClient, User } from '@prisma/client';
import { z } from 'zod';
import { DomainError } from '../common/errors';
import { requiredString } from '../common/validation';
import type { Config } from '../config';
import type { SupportService } from '../support/support.service';
import { SupportMessageSchema } from '../support/support.service';
import type { CrmIngestService } from './crm.ingest.service';
import { logActivity, parseTicketRef, slaDue, ticketRef, type TicketPriority, type TicketStatus } from './crm.shared';

export const MyTicketCreateSchema = SupportMessageSchema.pick({ topic: true, orderNumber: true, message: true });

export const MyTicketReplySchema = z.object({
  body: requiredString({ min: 2, max: 2000, blankMessage: 'Write something first', sizeMessage: 'Reply must be between 2 and 2000 characters' }),
});

const SUPPORT_OPEN = 'OPEN';

/** What the shopper sees: the CRM's three states in their words. */
const STATUS_LABEL: Record<TicketStatus, string> = { open: 'We are on it', pending: 'Waiting for you', solved: 'Solved' };

/**
 * The shopper's side of the CRM: "My tickets" in their account. A ticket is
 * theirs when the CRM has it on their profile (a help-center message sent
 * while signed in or from their account email, or one the team opened for
 * them) and it was raised after the account was created, so signing up with
 * someone else's address never shows that person's earlier messages. Internal
 * notes and teammates' names never leave the CRM: replies show as "Support".
 */
export class MyTicketService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly config: Config,
    private readonly support: SupportService,
    private readonly ingest: CrmIngestService,
  ) {}

  async list(user: User) {
    await this.ingest.sync();
    const customerId = await this.profileId(user);
    if (!customerId) return [];
    const rows = await this.prisma.crmTicket.findMany({
      where: this.mine(customerId, user),
      orderBy: { lastMessageAt: 'desc' },
      take: 100,
      include: { messages: { where: { kind: { not: 'note' } }, orderBy: { createdAt: 'desc' }, take: 1 }, _count: { select: { messages: { where: { kind: { not: 'note' } } } } } },
    });
    return rows.map((t) => ({
      reference: this.refOf(t),
      subject: t.subject,
      category: t.category,
      status: t.status as TicketStatus,
      statusLabel: STATUS_LABEL[t.status as TicketStatus] ?? t.status,
      createdAt: t.createdAt,
      lastMessageAt: t.lastMessageAt,
      messageCount: t._count.messages,
      lastFrom: t.messages[0]?.kind === 'staff' ? ('support' as const) : ('you' as const),
      preview: (t.messages[0]?.body ?? '').slice(0, 140),
    }));
  }

  async get(user: User, reference: string) {
    await this.ingest.sync();
    const t = await this.find(user, reference);
    const messages = await this.prisma.crmTicketMessage.findMany({ where: { ticketId: t.id, kind: { not: 'note' } }, orderBy: { createdAt: 'asc' } });
    return {
      reference: this.refOf(t),
      subject: t.subject,
      category: t.category,
      status: t.status as TicketStatus,
      statusLabel: STATUS_LABEL[t.status as TicketStatus] ?? t.status,
      createdAt: t.createdAt,
      lastMessageAt: t.lastMessageAt,
      solvedAt: t.solvedAt,
      messages: messages.map((m) => ({
        id: m.id,
        from: m.kind === 'staff' ? ('support' as const) : ('you' as const),
        author: m.kind === 'staff' ? `${this.config.store.name} Support` : 'You',
        body: m.body,
        createdAt: m.createdAt,
      })),
    };
  }

  /** Opens a ticket the same way the help-center form does, so the confirmation email and the CRM copy are one path. */
  async create(user: User, input: z.output<typeof MyTicketCreateSchema>) {
    const { ticketNumber } = await this.support.createMessage({ ...input, name: user.fullName, email: user.email });
    await this.ingest.sync(true);
    const t = await this.prisma.crmTicket.findFirst({ where: { source: 'HELP_CENTER', externalRef: ticketNumber }, select: { id: true } });
    if (!t) throw new DomainError(500, 'Your message was received but could not be opened yet. It will appear shortly.');
    return this.get(user, ticketNumber);
  }

  /** A reply from the shopper: back to the team's queue as open, with the reply clock restarted. */
  async reply(user: User, reference: string, input: z.output<typeof MyTicketReplySchema>) {
    const t = await this.find(user, reference);
    const body = input.body.trim();
    const now = new Date();
    await this.prisma.crmTicket.update({
      where: { id: t.id },
      data: {
        status: 'open',
        solvedAt: null,
        lastMessageAt: now,
        slaDueAt: slaDue(now, t.priority as TicketPriority),
        messages: { create: { kind: 'requester', authorId: user.id, authorName: user.fullName.slice(0, 200), body } },
      },
    });
    if (t.source === 'HELP_CENTER' && t.sourceRef) {
      await this.prisma.supportMessage.updateMany({ where: { id: t.sourceRef }, data: { status: SUPPORT_OPEN, updatedAt: now } });
    }
    await logActivity(this.prisma, { customerId: t.customerId! }, 'ticket', `${user.fullName} replied on ${ticketRef(t.number)}`, null, now);
    return this.get(user, reference);
  }

  /** Counts for the account menu: tickets where the shopper's answer is awaited. */
  async waiting(user: User): Promise<number> {
    const customerId = await this.profileId(user);
    if (!customerId) return 0;
    return this.prisma.crmTicket.count({ where: { ...this.mine(customerId, user), status: 'pending' } });
  }

  // ── Helpers ───────────────────────────────────────────────────────────────

  private async profileId(user: User): Promise<string | null> {
    const p = await this.prisma.crmCustomer.findUnique({ where: { userId: user.id }, select: { id: true } });
    return p?.id ?? null;
  }

  private mine(customerId: string, user: User) {
    return { customerId, requesterKind: 'customer', createdAt: { gte: user.createdAt } };
  }

  /** TK-5312, or the help-center number (T-123456) the shopper was given. */
  private refOf(t: { number: number; externalRef: string | null; source: string }) {
    return t.source === 'HELP_CENTER' && t.externalRef ? t.externalRef : ticketRef(t.number);
  }

  private async find(user: User, reference: string) {
    const customerId = await this.profileId(user);
    const ref = reference.trim();
    const t = customerId
      ? await this.prisma.crmTicket.findFirst({
          where: { ...this.mine(customerId, user), ...(/^T-\d{4,9}$/i.test(ref) ? { source: 'HELP_CENTER', externalRef: ref.toUpperCase() } : { number: parseTicketRef(ref) }) },
        })
      : null;
    if (!t) throw new DomainError(404, 'Ticket not found');
    return t;
  }
}
