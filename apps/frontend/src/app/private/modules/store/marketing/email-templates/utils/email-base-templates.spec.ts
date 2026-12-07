import { EMAIL_BASE_TEMPLATES, tokensOf } from './email-base-templates';

/** Mirror of the backend variable catalog (`email-template-variables.ts`). */
const CATALOG_TOKENS = new Set([
  'customer.first_name', 'customer.last_name', 'customer.full_name', 'customer.email',
  'customer.phone', 'customer.document_number', 'customer.segment', 'customer.balance',
  'order.number', 'order.total', 'order.status', 'order.date', 'order.items_count',
  'order.items_summary', 'order.url', 'order.payment_method', 'order.balance_due',
  'order.shipping_address', 'order.shipping_method', 'order.carrier', 'order.scheduled_date',
  'order.scheduled_slot',
  'booking.service', 'booking.date', 'booking.time', 'booking.provider', 'booking.number',
  'booking.duration', 'booking.location', 'booking.status', 'booking.price', 'booking.deposit_paid',
  'booking.balance_due', 'booking.notes', 'booking.manage_url',
  'stay.number', 'stay.room_type', 'stay.room', 'stay.arrival_date', 'stay.departure_date',
  'stay.nights', 'stay.guests', 'stay.precheckin_url', 'stay.review_url',
  'product.name', 'product.price', 'product.image_url', 'product.url', 'product.duration',
  'product.short_description',
  'promotion.name', 'promotion.discount', 'promotion.code', 'promotion.valid_until', 'promotion.url',
  'store.name', 'store.logo_url', 'store.address', 'store.phone', 'store.email', 'store.url',
  'store.website', 'store.instagram', 'store.facebook', 'store.whatsapp',
  'extra.current_date', 'extra.current_year',
]);

describe('EMAIL_BASE_TEMPLATES (QUI-1131)', () => {
  it('has at least the six base templates, each with a unique id', () => {
    expect(EMAIL_BASE_TEMPLATES.length).toBeGreaterThanOrEqual(6);
    expect(new Set(EMAIL_BASE_TEMPLATES.map((t) => t.id)).size).toBe(EMAIL_BASE_TEMPLATES.length);
    expect(EMAIL_BASE_TEMPLATES.map((t) => t.name)).toEqual(
      jasmine.arrayContaining([
        'En blanco',
        'Promoción con cupón',
        'Bienvenida',
        'Confirmación de compra',
        'Recordatorio de reserva',
      ]),
    );
  });

  for (const template of EMAIL_BASE_TEMPLATES) {
    describe(template.name, () => {
      it('is a complete MJML document', () => {
        expect(template.mjml.trim().startsWith('<mjml>')).toBeTrue();
        expect(template.mjml.trim().endsWith('</mjml>')).toBeTrue();
        expect(template.mjml).toContain('<mj-body');
        expect(template.mjml).toContain('</mj-body>');
      });

      it('only uses tokens of the catalog', () => {
        const unknown = [...tokensOf(template.mjml), ...tokensOf(template.subject)].filter(
          (token) => !CATALOG_TOKENS.has(token),
        );
        expect(unknown).toEqual([]);
      });

      it('closes with the business footer', () => {
        for (const token of ['{{store.name}}', '{{store.address}}', '{{store.phone}}', '{{store.email}}', '{{store.url}}']) {
          expect(template.mjml).toContain(token);
        }
      });
    });
  }

  it('the newsletter has two product columns and the order template shows the order data', () => {
    const newsletter = EMAIL_BASE_TEMPLATES.find((t) => t.id === 'newsletter')!;
    expect(newsletter.mjml.match(/<mj-column>/g)!.length).toBeGreaterThanOrEqual(3);
    const order = EMAIL_BASE_TEMPLATES.find((t) => t.id === 'order-confirmation')!;
    expect(order.mjml).toContain('{{order.number}}');
    const booking = EMAIL_BASE_TEMPLATES.find((t) => t.id === 'booking-reminder')!;
    expect(booking.mjml).toContain('{{booking.duration}}');
    expect(booking.mjml).toContain('{{booking.location}}');
    expect(booking.mjml).toContain('href="{{booking.manage_url}}"');
    expect(order.mjml).toContain('{{order.total}}');
  });
});
