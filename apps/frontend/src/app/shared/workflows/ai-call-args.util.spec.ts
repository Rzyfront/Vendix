import { aiCallArgs } from './ai-call-args.util';

describe('aiCallArgs (QUI-1547)', () => {
  const texts = (capability: string, args: Record<string, unknown>) =>
    aiCallArgs(capability, args).map((a) => `${a.label}: ${a.value}`);

  it('shows the order of a chat with the names of its products', () => {
    const shown = texts('vendix.order.create', {
      items: [
        { product_id: 7, quantity: 2, notes: 'sin cebolla', name: 'Hamburguesa' },
        { product_id: 8, quantity: 1 },
      ],
      delivery_type: 'home_delivery',
      contact_name: 'Ana',
      payment_method: '',
    });
    expect(shown[0]).toBe('Productos: 2 x Hamburguesa (sin cebolla), 1 x Producto #8');
    expect(shown[1]).toBe('Entrega: Domicilio');
    expect(shown[2]).toMatch(/: Ana$/);
    expect(shown.length).toBe(3);
  });

  it('shows the values of a template, and an unknown key as it came', () => {
    const shown = texts('vendix.whatsapp.reply_template', {
      template: 'saludo_pedido',
      values: { 'body.0': 'Ana', 'body.1': 'pedido' },
      otra: 3,
    });
    expect(shown).toContain('Datos de la plantilla: Ana · pedido');
    expect(shown).toContain('otra: 3');
    expect(aiCallArgs('vendix.nope', null)).toEqual([]);
    // Review r21 (n2): whitespace-only name falls back to product id, empty values object is omitted.
    expect(texts('vendix.order.create', { items: [{ product_id: 9, quantity: 1, name: '   ' }] })).toEqual([
      'Productos: 1 x Producto #9',
    ]);
    const emptyValues = texts('vendix.whatsapp.reply_template', { template: 'saludo', values: {} });
    expect(emptyValues.length).toBe(1);
    expect(emptyValues[0]).toContain('saludo');
  });
});
