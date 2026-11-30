import { describe, expect, it } from 'vitest';
import { renderEmail, textToHtml, type MailLayout } from '../src/notify/email-render';
import { EMAIL_LOGO_PNG_BASE64, EMAIL_TEMPLATES, type EmailName } from '../src/notify/email-templates.generated';
import { isPublicUrl } from '../src/notify/mailer';
import { itemRows } from '../src/notify/email-data';

const layout: MailLayout = {
  storeName: 'Test Store',
  appBaseUrl: 'https://shop.example.com',
  assetsUrl: 'https://cdn.example.com/email',
  storeAddress: '1 Main St, Raleigh, NC 27601',
};

describe('email templates', () => {
  it('renders every template with its frame filled in', () => {
    for (const name of Object.keys(EMAIL_TEMPLATES) as EmailName[]) {
      const r = renderEmail(name, {}, layout);
      // (A lone "}}" is fine: the CSS closes nested @media blocks with it.)
      expect(r.subject, name).not.toContain('{{');
      expect(r.html, name).not.toContain('{{');
      expect(r.text, name).not.toContain('{{');
      expect(r.html, name).toContain('https://cdn.example.com/email/logo.png');
      expect(r.html, name).toContain('1 Main St, Raleigh, NC 27601');
      // Seller emails point Help at the Seller Portal.
      const help = EMAIL_TEMPLATES[name].frame === 'seller' ? '/merchant/support' : '/help';
      expect(r.html, name).toContain(`https://shop.example.com${help}`);
      if (EMAIL_TEMPLATES[name].marketing) expect(r.html, name).toContain('/account#notifications');
    }
  });

  it('fills an order confirmation, escaping HTML in values', () => {
    const r = renderEmail(
      '01-order-confirmation',
      {
        first_name: 'Ava',
        order: 'EC-1234567',
        order_url: 'https://shop.example.com/account/orders/EC-1234567',
        total: '$48.00',
        items: itemRows(
          [
            { productName: 'Tee <b>', variantName: 'Black / M', quantity: 2, imageUrl: '/img/tee.png', lineTotal: 40 as never, designId: 'd1' },
          ],
          'USD',
          layout.appBaseUrl,
        ),
      },
      layout,
    );
    expect(r.subject).toBe('Test Store: order EC-1234567 received');
    expect(r.html).toContain('Hi Ava,');
    expect(r.html).toContain('Tee &lt;b&gt;');
    expect(r.html).toContain('https://shop.example.com/img/tee.png');
    expect(r.html).toContain('Personalized');
    expect(r.text).toContain('Tee <b>');
  });

  it('treats only internet-reachable logo addresses as public', () => {
    expect(isPublicUrl('https://cdn.example.com/email')).toBe(true);
    expect(isPublicUrl('http://localhost:3000/email')).toBe(false);
    expect(isPublicUrl('http://127.0.0.1:3000/email')).toBe(false);
    expect(isPublicUrl('http://192.168.1.20:3000/email')).toBe(false);
    expect(EMAIL_LOGO_PNG_BASE64.length).toBeGreaterThan(1000);
  });

  it('turns staff text into escaped paragraphs', () => {
    expect(textToHtml('Hi <there>\n\nLine one\nline two')).toBe(
      '<p style="margin:0 0 16px 0">Hi &lt;there&gt;</p><p style="margin:0 0 16px 0">Line one<br>line two</p>',
    );
  });
});
