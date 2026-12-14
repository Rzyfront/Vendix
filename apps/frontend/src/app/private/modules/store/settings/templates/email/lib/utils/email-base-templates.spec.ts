import {
  DEFAULT_EMAIL_BRAND_COLOR,
  EMAIL_BASE_TEMPLATES,
  buildEmailBaseTemplates,
  normalizeEmailColor,
} from './email-base-templates';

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

  /**
   * Revisión r1 H8 · Como dueño de tienda, quiero que la plantilla de partida
   * del comprobante no se llame «factura», para no confundirla con la factura
   * electrónica DIAN ni con la «Factura de compra» de proveedores de Vendix.
   */
  it('the receipt starter is «Comprobante de compra», never a «factura» (r1 H8)', () => {
    const receipt = EMAIL_BASE_TEMPLATES.find((t) => t.id === 'invoice')!;
    expect(receipt.name).toBe('Comprobante de compra');
    expect(receipt.subject).toBe('Tu comprobante de la orden {{order.number}}');
    expect(`${receipt.name} ${receipt.subject} ${receipt.mjml}`).not.toMatch(/factura/i);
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

  describe('store branding (QUI-1199 r1 H9, D94)', () => {
    const promo = (brand?: Parameters<typeof buildEmailBaseTemplates>[0]) =>
      buildEmailBaseTemplates(brand).find((t) => t.id === 'promotion')!.mjml;

    it('without branding keeps the fallback green and no custom font', () => {
      expect(promo()).toContain(`background-color="${DEFAULT_EMAIL_BRAND_COLOR}"`);
      expect(promo()).not.toContain('font-family=');
      expect(EMAIL_BASE_TEMPLATES.map((t) => t.mjml)).toEqual(buildEmailBaseTemplates().map((t) => t.mjml));
    });

    it('buttons, prices and the coupon take the primary color of the store', () => {
      const mjml = promo({ color: '#7C3AED' });
      expect(mjml).toContain('<mj-button href="{{promotion.url}}" background-color="#7c3aed"');
      expect(mjml).toContain('color="#7c3aed" background-color="#f2ebfd"');
      expect(mjml).not.toContain(DEFAULT_EMAIL_BRAND_COLOR);
      const newsletter = buildEmailBaseTemplates({ color: '#7C3AED' }).find((t) => t.id === 'newsletter')!.mjml;
      expect(newsletter).not.toContain(DEFAULT_EMAIL_BRAND_COLOR);
      expect(newsletter.match(/#7c3aed/g)!.length).toBeGreaterThanOrEqual(5);
    });

    it('a light primary color gets dark button text so it stays readable', () => {
      expect(promo({ color: '#7ED7A5' })).toContain('background-color="#7ed7a5" color="#111827"');
      expect(promo({ color: '#1e8e4e' })).toContain('background-color="#1e8e4e" color="#ffffff"');
    });

    it('ignores a color that is not a hex value', () => {
      expect(promo({ color: 'red" onload="x' })).toContain(DEFAULT_EMAIL_BRAND_COLOR);
      expect(normalizeEmailColor('#ABC')).toBe('#aabbcc');
      expect(normalizeEmailColor('blue')).toBeNull();
    });

    it('puts the store font on every text and button with email-safe fallbacks', () => {
      for (const template of buildEmailBaseTemplates({ fontFamily: "'Open Sans', sans-serif" })) {
        const tags = template.mjml.match(/<mj-(?:text|button)\s[^>]*>/g)!;
        expect(tags.length).toBeGreaterThan(0);
        for (const tag of tags) expect(tag).toContain('font-family="Open Sans, Arial, Helvetica, sans-serif"');
      }
    });

    it('does not inject an unsafe font name', () => {
      expect(promo({ fontFamily: 'Evil"><script>' })).not.toContain('font-family=');
    });
  });
});
