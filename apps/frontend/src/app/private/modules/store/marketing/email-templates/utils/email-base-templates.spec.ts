import { EMAIL_BASE_TEMPLATES } from './email-base-templates';

// Their variables are validated against the backend catalog, the single source,
// by `apps/backend/.../email-template-library/email-starter-templates.spec.ts`.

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
