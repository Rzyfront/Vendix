import {
  EMAIL_TEMPLATE_VARIABLE_GROUPS,
  buildSampleEmailTemplateData,
  extractEmailTemplateVariables,
  renderEmailTemplate,
  renderEmailTemplateText,
} from './email-template-variables';
import { sanitizeEmailHtml } from './email-html-sanitizer';

// Tokens added on Rafael's request (7-dic): without data they are an empty
// string, never a made-up default nor the raw key.
const EMPTY_BY_DESIGN = [
  'order.payment_method', 'order.balance_due', 'order.shipping_address', 'order.shipping_method',
  'order.carrier', 'order.scheduled_date', 'order.scheduled_slot',
  'booking.duration', 'booking.location', 'booking.status', 'booking.price', 'booking.deposit_paid',
  'booking.balance_due', 'booking.notes', 'booking.manage_url',
  'stay.number', 'stay.room_type', 'stay.room', 'stay.arrival_date', 'stay.departure_date',
  'stay.nights', 'stay.guests', 'stay.precheckin_url', 'stay.review_url',
  'product.duration', 'product.short_description',
  // QUI-1199 r8 H17: rendered '' before it was in the catalog; it still is.
  'product.quantity',
];

describe('email template variables (QUI-1131)', () => {
  it('replaces customer, order and promotion variables with real data', () => {
    const rendered = renderEmailTemplate(
      {
        subject: 'Hola {{customer.first_name}}',
        body_html:
          '<p>Tu orden {{order.number}} por {{order.total}}. Código {{promotion.code}}</p>',
      },
      {
        customer: { first_name: 'Ana' },
        order: { number: 'ORD-9', total: '$ 10.000' },
        promotion: { code: 'VIP10' },
      },
    );

    expect(rendered.subject).toBe('Hola Ana');
    expect(rendered.body_html).toBe(
      '<p>Tu orden ORD-9 por $ 10.000. Código VIP10</p>',
    );
  });

  it('uses the inline fallback, then the catalog fallback, for a missing value', () => {
    expect(
      renderEmailTemplateText('Hola {{customer.first_name|amigo}}', {}),
    ).toBe('Hola amigo');
    expect(renderEmailTemplateText('Hola {{customer.first_name}}', {})).toBe(
      'Hola cliente',
    );
    expect(
      renderEmailTemplateText('Hola {{ customer.first_name | amigo }}', {
        customer: { first_name: '   ' },
      }),
    ).toBe('Hola amigo');
  });

  it('gives every text variable a readable default (only links, images and send-time values stay empty)', () => {
    expect(renderEmailTemplateText('Usa el código {{promotion.code}}', {})).toBe(
      'Usa el código disponible en la tienda',
    );
    expect(renderEmailTemplateText('Total: {{order.total}}', {})).toBe(
      'Total: el total de tu compra',
    );
    const emptyAllowed = /(url$|\.website|\.instagram|\.facebook|\.whatsapp|last_name|^extra\.)/;
    const empty = EMAIL_TEMPLATE_VARIABLE_GROUPS.flatMap((g) => g.variables)
      .filter((v) => !v.fallback.trim())
      .map((v) => v.key)
      .filter((key) => !emptyAllowed.test(key) && !EMPTY_BY_DESIGN.includes(key));
    expect(empty).toEqual([]);
  });

  it('Rafael 7-dic: the extended booking, stay, service and order tokens render as empty strings without data', () => {
    for (const key of EMPTY_BY_DESIGN) {
      expect(renderEmailTemplateText(`[{{${key}}}]`, {})).toBe('[]');
    }
    expect(
      renderEmailTemplateText('{{booking.duration}} · {{stay.nights}} noches', {
        booking: { duration: '2 horas' },
        stay: { nights: '3' },
      }),
    ).toBe('2 horas · 3 noches');
  });

  it('never leaks the technical name of an unknown variable', () => {
    const text = renderEmailTemplateText('A{{foo.bar}}B{{ nope }}C', {});
    expect(text).toBe('ABC');
    expect(text).not.toContain('foo');
  });

  it('escapes values inside the HTML body but not in the subject', () => {
    const rendered = renderEmailTemplate(
      {
        subject: '{{customer.first_name}}',
        body_html: '<b>{{customer.first_name}}</b>',
      },
      { customer: { first_name: '<Ana & Co>' } },
    );
    expect(rendered.subject).toBe('<Ana & Co>');
    expect(rendered.body_html).toBe('<b>&lt;Ana &amp; Co&gt;</b>');
  });

  it('keeps the rendered HTML safe: sanitize, render and sanitize again', () => {
    const stored = sanitizeEmailHtml(
      '<a href="{{order.url}}">Orden</a><a href="{{x.y|javascript:alert(1)}}">x</a>' +
        '<img src="{{product.image_url}}">',
    );
    const rendered = renderEmailTemplate(
      { subject: 's', body_html: stored },
      {
        order: { url: 'javascript:alert(document.domain)' },
        product: { image_url: 'data:text/html,<script>alert(1)</script>' },
      },
    );
    expect(rendered.body_html).toBe(
      '<a href="#">Orden</a><a href="#">x</a><img src="#">',
    );
    expect(rendered.body_html).not.toMatch(/javascript:|data:text/i);
  });

  it('removes a button whose link came out empty; a filled one and a real link stay', () => {
    // Shape MJML compiles an <mj-button> into.
    const mjButton = (href: string, label: string) =>
      `<tr><td align="center" style="padding:16px 24px;"><table border="0" cellpadding="0" cellspacing="0" role="presentation"><tbody><tr>` +
      `<td align="center" bgcolor="#111" role="presentation" valign="middle"><a href="${href}" style="display:inline-block;" target="_blank">${label}</a></td>` +
      `</tr></tbody></table></td></tr>`;
    const stored = sanitizeEmailHtml(
      `<table><tbody>${mjButton('{{booking.manage_url}}', 'Reprogramar o cancelar')}${mjButton('{{order.url}}', 'Ver mi orden')}</tbody></table>` +
        '<p>Ver <a href="{{store.url}}">la tienda</a> o <a href="https://x.co">esto</a></p>',
    );
    const rendered = renderEmailTemplate(
      { subject: 's', body_html: stored },
      { booking: { manage_url: '' }, order: { url: 'https://t.co/account/orders' }, store: { url: '' } },
    );
    expect(rendered.body_html).not.toContain('Reprogramar o cancelar');
    expect(rendered.body_html).not.toContain('href=""');
    expect(rendered.body_html).toContain('<a href="https://t.co/account/orders" style="display:inline-block;" target="_blank">Ver mi orden</a>');
    expect(rendered.body_html).toContain('<p>Ver la tienda o <a href="https://x.co">esto</a></p>');
  });

  it('keeps resolving flat legacy keys', () => {
    expect(
      renderEmailTemplateText('{{customer_name}}', { customer_name: 'Luis' }),
    ).toBe('Luis');
  });

  it('builds sample data for every catalog variable', () => {
    const sample = buildSampleEmailTemplateData();
    for (const group of EMAIL_TEMPLATE_VARIABLE_GROUPS) {
      for (const variable of group.variables) {
        expect(renderEmailTemplateText(`{{${variable.key}}}`, sample)).toBe(
          variable.sample,
        );
      }
    }
  });

  it('extracts the variables a template uses', () => {
    expect(
      extractEmailTemplateVariables(
        '{{customer.first_name}} {{order.total|0}} {{customer.first_name}}',
      ),
    ).toEqual(['customer.first_name', 'order.total']);
  });
});
