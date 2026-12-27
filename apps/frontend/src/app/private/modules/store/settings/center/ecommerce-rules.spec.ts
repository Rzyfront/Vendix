import type { EcommerceSettings } from '../../ecommerce/interfaces';
import { type Rules, readRules, ruleErrors, rulesDiffer, rulesPayload } from './ecommerce-rules';

const edit = (stored: Rules, changes: Partial<Rules>): Rules => ({ ...stored, ...changes });

/** QUI-1228 · Comercio electrónico: shows what applies today and saves only what changed. */
describe('Comercio electrónico · reglas', () => {
  it('sin nada guardado muestra lo que hoy vive el cliente', () => {
    const rules = readRules(undefined);
    expect(rules['general.store_available']).toBeTrue();
    expect(rules['catalog.show_variants']).toBeTrue();
    expect(rules['catalog.allow_reviews']).toBeTrue();
    expect(rules['catalog.products_per_page']).toBe(12);
    expect(rules['cart.max_quantity_per_item']).toBe(0);
    expect(rules['checkout.whatsapp_checkout']).toBeFalse();
    expect(rulesDiffer(rules, rules)).toBeFalse();
  });

  it('lee lo guardado y envía solo la regla que cambió', () => {
    const config: EcommerceSettings = {
      general: { store_available: false, unavailable_message: 'Volvemos el lunes' },
      cart: { max_quantity_per_item: 5, cart_expiration_hours: 48 },
      checkout: { cross_sell: { enabled: true, product_ids: [7], max_items: 3 } },
    };
    const stored = readRules(config);
    expect(stored['general.unavailable_message']).toBe('Volvemos el lunes');
    expect(stored['cart.cart_expiration_hours']).toBe(48);
    expect(rulesPayload(stored, stored)).toEqual({});
    expect(
      rulesPayload(stored, edit(stored, { 'cart.max_quantity_per_item': 8, 'checkout.cross_sell.product_ids': [7, 9] })),
    ).toEqual({ cart: { max_quantity_per_item: 8 }, checkout: { cross_sell: { product_ids: [7, 9] } } });
  });

  it('un campo oculto por su interruptor no se guarda ni bloquea', () => {
    const stored = readRules({});
    const draft = edit(stored, { 'checkout.whatsapp_number': 'abc', 'checkout.cross_sell.max_items': null });
    expect(rulesDiffer(stored, draft)).toBeFalse();
    expect(ruleErrors(stored, draft, '')).toEqual({});
  });

  it('WhatsApp pide un número confirmado y lo guarda con +57', () => {
    const stored = readRules({});
    const on = edit(stored, { 'checkout.whatsapp_checkout': true });
    expect(ruleErrors(stored, on, '')['checkout.whatsapp_number']).toBeTruthy();
    const typed = edit(on, { 'checkout.whatsapp_number': '3001234567' });
    expect(ruleErrors(stored, typed, '3001234568').whatsapp_confirm).toBeTruthy();
    expect(ruleErrors(stored, typed, '3001234567')).toEqual({});
    expect(rulesPayload(stored, typed)).toEqual({
      checkout: { whatsapp_checkout: true, whatsapp_number: '+573001234567' },
    });
  });

  it('un valor viejo fuera de rango no impide cambiar otra regla', () => {
    const stored = readRules({
      catalog: { products_per_page: 500 },
      checkout: { whatsapp_checkout: true, whatsapp_number: '+57' },
    });
    const draft = edit(stored, { 'checkout.show_tax_breakdown': true });
    expect(ruleErrors(stored, draft, '')).toEqual({});
    expect(rulesPayload(stored, draft)).toEqual({ checkout: { show_tax_breakdown: true } });
  });

  it('los números se validan al cambiarlos', () => {
    const stored = readRules({ checkout: { cross_sell: { enabled: true } } });
    const errors = ruleErrors(
      stored,
      edit(stored, {
        'catalog.products_per_page': 0,
        'cart.cart_expiration_hours': null,
        'checkout.cross_sell.max_items': 13,
      }),
      '',
    );
    expect(Object.keys(errors).sort()).toEqual([
      'cart.cart_expiration_hours', 'catalog.products_per_page', 'checkout.cross_sell.max_items',
    ]);
  });

  it('al encender WhatsApp, un número guardado sin +57 lo recibe y no pide confirmarlo', () => {
    const stored = readRules({ checkout: { whatsapp_checkout: false, whatsapp_number: '3001234567' } });
    const on = edit(stored, { 'checkout.whatsapp_checkout': true });
    expect(ruleErrors(stored, on, '')).toEqual({});
    expect(rulesPayload(stored, on)).toEqual({
      checkout: { whatsapp_checkout: true, whatsapp_number: '+573001234567' },
    });
  });

  it('las sugerencias piden de dónde salir, sin bloquear a quien ya las tenía vacías', () => {
    const stored = readRules({});
    const on = edit(stored, { 'checkout.cross_sell.enabled': true });
    expect(ruleErrors(stored, on, '')['checkout.cross_sell.category_ids']).toBeTruthy();
    expect(ruleErrors(stored, edit(on, { 'checkout.cross_sell.product_ids': [7] }), '')).toEqual({});
    const old = readRules({ checkout: { cross_sell: { enabled: true } } });
    expect(ruleErrors(old, edit(old, { 'catalog.show_variants': false }), '')).toEqual({});
  });

  it('las sugerencias respetan los topes del servidor', () => {
    const stored = readRules({ checkout: { cross_sell: { enabled: true, category_ids: [1] } } });
    const many = (count: number): number[] => Array.from({ length: count }, (_, index) => index + 1);
    const errors = ruleErrors(
      stored,
      edit(stored, { 'checkout.cross_sell.category_ids': many(51), 'checkout.cross_sell.product_ids': many(101) }),
      '',
    );
    expect(Object.keys(errors).sort()).toEqual(['checkout.cross_sell.category_ids', 'checkout.cross_sell.product_ids']);
  });
});
