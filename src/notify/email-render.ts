import Handlebars from 'handlebars';
import { EMAIL_TEMPLATES, type EmailName } from './email-templates.generated';

export type { EmailName } from './email-templates.generated';

/** Values every template's frame uses (header logo, help link, footer). */
export interface MailLayout {
  storeName: string;
  /** The web client, no trailing slash. */
  appBaseUrl: string;
  /** Folder hosting logo.png, no trailing slash. */
  assetsUrl: string;
  /** Postal address for the footer. */
  storeAddress: string;
}

/** Postal address in every email footer (the footer line stays blank while this is empty). */
export const STORE_ADDRESS = '';

export const DEFAULT_LAYOUT: MailLayout = {
  storeName: 'Ecommerce Collections',
  appBaseUrl: 'http://localhost:3000',
  assetsUrl: 'http://localhost:3000/email',
  storeAddress: STORE_ADDRESS,
};

/** Placeholder values. Money and dates arrive formatted (see `money`, `day`). */
export type EmailData = Record<string, unknown>;

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

interface Compiled {
  subject: Handlebars.TemplateDelegate;
  html: Handlebars.TemplateDelegate;
  text: Handlebars.TemplateDelegate;
}

const compiled = new Map<EmailName, Compiled>();

function compile(name: EmailName): Compiled {
  let c = compiled.get(name);
  if (!c) {
    const t = EMAIL_TEMPLATES[name];
    c = {
      // Subjects and plain text aren't HTML: nothing to escape.
      subject: Handlebars.compile(t.subject, { noEscape: true }),
      html: Handlebars.compile(t.html),
      text: Handlebars.compile(t.text, { noEscape: true }),
    };
    compiled.set(name, c);
  }
  return c;
}

/** Renders one email: the frame's values first, then the caller's. */
export function renderEmail(name: EmailName, data: EmailData, layout: MailLayout): RenderedEmail {
  const t = EMAIL_TEMPLATES[name];
  const c = compile(name);
  const values: EmailData = {
    store: layout.storeName,
    store_url: layout.appBaseUrl,
    help_url: t.frame === 'seller' ? `${layout.appBaseUrl}/merchant/support` : `${layout.appBaseUrl}/help`,
    assets_url: layout.assetsUrl,
    store_address: layout.storeAddress,
    ...(t.marketing ? { unsubscribe_url: `${layout.appBaseUrl}/account#notifications` } : {}),
    ...data,
  };
  return {
    subject: c.subject(values).replace(/\s+/g, ' ').trim(),
    html: c.html(values),
    text: c.text(values).replace(/\n{3,}/g, '\n\n').trim(),
  };
}

// ── Formatting helpers for callers ───────────────────────────────────────────

/** "$148.50" (or "€12.00"); falls back to "148.50 XYZ" for a code Intl doesn't know. */
export function money(amount: { toFixed(d: number): string } | number, currency: string): string {
  const n = typeof amount === 'number' ? amount : Number(amount.toFixed(2));
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(n);
  } catch {
    return `${n.toFixed(2)} ${currency}`;
  }
}

/** "Nov 26, 2026" (UTC, so every server prints the same day). */
export function day(d: Date): string {
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

/** "Nov 26, 2026, 3:04 PM UTC". */
export function moment(d: Date): string {
  return `${d.toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'UTC' })} UTC`;
}

/** The greeting name: the first word of a full name, or '' (the template then says "Hi there"). */
export function firstName(fullName: string | null | undefined): string {
  return fullName?.trim().split(/\s+/)[0] ?? '';
}

/** Absolute image URL for an item row; relative paths are joined to the web client. */
export function absoluteUrl(url: string | null | undefined, appBaseUrl: string): string {
  if (!url) return '';
  if (/^https?:\/\//i.test(url)) return url;
  return `${appBaseUrl}${url.startsWith('/') ? '' : '/'}${url}`;
}

/** Plain text written by staff → paragraphs of escaped HTML (for email 19's body_html). */
export function textToHtml(text: string): string {
  return text
    .trim()
    .split(/\n{2,}/)
    .map((p) => `<p style="margin:0 0 16px 0">${Handlebars.escapeExpression(p).replace(/\n/g, '<br>')}</p>`)
    .join('');
}
