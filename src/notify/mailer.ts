import type { PrismaClient } from '@prisma/client';
import nodemailer, { type Transporter } from 'nodemailer';
import type { NotificationStatus, NotificationTemplate } from '../common/enums';
import { logger } from '../common/logger';
import { DEFAULT_LAYOUT, renderEmail, type EmailData, type EmailName, type MailLayout } from './email-render';
import { EMAIL_LOGO_PNG_BASE64 } from './email-templates.generated';

const log = logger('mailer');

const LOGO_CID = 'logo@store';

/** False for localhost, private-network and unparseable addresses: mail clients can't load images from those. */
export function isPublicUrl(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  return !(
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host === '[::1]' ||
    /^(127|10|0)\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host)
  );
}

interface MailBase {
  template: NotificationTemplate;
  to: string;
  orderId?: string | null;
  userId?: string | null;
}

/**
 * Either a designed email (`email` names a template in
 * email-templates.generated.ts, `data` fills its placeholders; subject, HTML
 * and plain text all come from the template) or a hand-written plain-text
 * message (`subject` + `body`; text messages such as OTP codes).
 */
export type MailMessage = MailBase & ({ email: EmailName; data: EmailData } | { subject: string; body: string });

export interface MailConfig {
  provider: 'log' | 'smtp';
  /** From header used for SMTP delivery. */
  from: string;
  /** Values the email frame uses: store name, links, logo folder, footer address. */
  layout: MailLayout;
  smtp: { host: string; port: number; secure: boolean; user: string; pass: string };
}

/**
 * Customer messages (order confirmation, shipping, refunds, password reset…).
 * Every message is stored in `notifications` (subject + plain-text body) so
 * ops and QA can see what a customer received.
 *  - MAIL_PROVIDER=log: stored and logged only (status LOGGED).
 *  - MAIL_PROVIDER=smtp: also delivered over SMTP (status SENT, or FAILED),
 *    as HTML with the plain-text version alongside.
 *
 * Never throws: a message is a side effect of a request that has already
 * succeeded (an order placed, a refund issued), and failing that request
 * because the message couldn't be sent would be worse than a missing
 * email. Call it after the business transaction commits.
 */
export class Mailer {
  private readonly transport: Transporter | null;
  private readonly from: string;
  readonly layout: MailLayout;

  constructor(
    private readonly prisma: PrismaClient,
    config: MailConfig | 'log' = 'log',
  ) {
    this.layout = typeof config === 'object' ? config.layout : DEFAULT_LAYOUT;
    if (typeof config === 'object' && config.provider === 'smtp') {
      const { host, port, secure, user, pass } = config.smtp;
      this.transport = nodemailer.createTransport({ host, port, secure, auth: { user, pass } });
      this.from = config.from || user;
    } else {
      this.transport = null;
      this.from = '';
    }
  }

  /** Subject, plain text and (for designed emails) HTML, without sending. */
  render(message: MailMessage): { subject: string; text: string; html: string | null } {
    if ('email' in message) {
      const r = renderEmail(message.email, message.data, this.layout);
      return { subject: r.subject, text: r.text, html: r.html };
    }
    return { subject: message.subject, text: message.body, html: null };
  }

  /**
   * The HTML part. A logo on localhost or a private network can't be fetched
   * by the recipient's mail client, so in that case it travels inside the
   * email as an inline (CID) attachment instead.
   */
  private htmlPart(html: string): { html: string; attachments?: { filename: string; content: Buffer; contentType: string; cid: string }[] } {
    const logoUrl = `${this.layout.assetsUrl}/logo.png`;
    if (isPublicUrl(this.layout.assetsUrl) || !html.includes(logoUrl)) return { html };
    return {
      html: html.split(logoUrl).join(`cid:${LOGO_CID}`),
      attachments: [{ filename: 'logo.png', content: Buffer.from(EMAIL_LOGO_PNG_BASE64, 'base64'), contentType: 'image/png', cid: LOGO_CID }],
    };
  }

  /** Resolves to the notification id, or null when it could not be recorded. */
  async send(message: MailMessage): Promise<string | null> {
    let rendered: ReturnType<Mailer['render']>;
    try {
      rendered = this.render(message);
    } catch (e) {
      log.warn(`Could not render ${message.template} for ${message.to}`, e);
      return null;
    }
    const { subject, text, html } = rendered;

    let status: NotificationStatus = 'LOGGED';
    if (this.transport) {
      try {
        await this.transport.sendMail({ from: this.from, to: message.to, subject, text, ...(html ? this.htmlPart(html) : {}) });
        status = 'SENT';
      } catch (e) {
        status = 'FAILED';
        log.warn(`SMTP delivery of ${message.template} to ${message.to} failed`, e);
      }
    }
    try {
      const row = await this.prisma.notification.create({
        data: {
          template: message.template,
          toAddress: message.to.slice(0, 255),
          subject: subject.slice(0, 255),
          body: text,
          orderId: message.orderId ?? null,
          userId: message.userId ?? null,
          status,
        },
        select: { id: true },
      });
      log.info(`${message.template} → ${message.to} [${status}]: ${subject}`);
      return row.id;
    } catch (e) {
      log.warn(`Could not record ${message.template} message to ${message.to}`, e);
      return null;
    }
  }
}
