import {
  allocateSerialsToOrderItems,
  buildReceiptSerialsBody,
  cartSerialLines,
  missingSerialsMessage,
} from './receipt-serials.util';

describe('receipt-serials.util', () => {
  it('cartSerialLines: solo los que llevan serial, sumando líneas repetidas y separando variantes', () => {
    const phone = { id: 7, name: 'Celular' };
    const lines = cartSerialLines(
      [
        { product: phone, quantity: 2 },
        { product: { id: 8, name: 'Funda' }, quantity: 5 },
        { product: phone, quantity: 1 },
        { product: phone, variant: { id: 3, name: 'Rojo' }, quantity: 1 },
      ],
      [
        { product_id: 7, requires_serial_numbers: true },
        { product_id: 8, requires_serial_numbers: false },
      ],
      [],
    );
    expect(lines.map((l) => [l.key, l.product_name, l.quantity])).toEqual([
      ['7-0', 'Celular', 3],
      ['7-3', 'Celular · Rojo', 1],
    ]);
  });

  it('cartSerialLines: una línea nueva cuyo código ya es de un producto con serial también los pide', () => {
    const lines = cartSerialLines(
      [{ product: { id: 0, name: 'Nuevo' }, is_prebulk: true, quantity: 2 }],
      [],
      [{ line_index: 0, product_id: 7, product_name: 'Celular', requires_serial_numbers: true }],
    );
    expect(lines).toEqual([
      { key: '7-0', product_id: 7, product_variant_id: null, product_name: 'Celular', quantity: 2 },
    ]);
  });

  it('comprado por docena: pide, reparte y manda 12 seriales por docena', () => {
    const [line] = cartSerialLines(
      [{ product: { id: 7, name: 'Taladro' }, quantity: 2 }],
      [{ product_id: 7, requires_serial_numbers: true, purchase_factor: 12 }],
      [],
    );
    expect(line.quantity).toBe(24);

    const typed = Array.from({ length: 24 }, (_, i) => `S${i}`);
    const orderItems = [
      { id: 11, product_id: 7, quantity_ordered: 2, quantity_received: 1, purchase_factor: 12 },
    ];
    const allocated = allocateSerialsToOrderItems(orderItems, new Map([['7-0', typed]]));
    expect(allocated.get(11)).toEqual(typed.slice(12));
    expect(
      buildReceiptSerialsBody(
        [{ id: 101, purchase_order_item_id: 11, dispatched_quantity: 1 }],
        allocated,
        orderItems,
      )?.item_serials[0].serial_numbers,
    ).toEqual(typed.slice(12));
  });

  it('missingSerialsMessage dice qué producto y cuántos faltan', () => {
    expect(
      missingSerialsMessage([
        { name: 'A', needed: 3, captured: 0 },
        { name: 'B', needed: 2, captured: 1 },
        { name: 'C', needed: 1, captured: 1 },
      ]),
    ).toBe('Faltan números de serie: 3 de «A», 1 de «B».');
    expect(missingSerialsMessage([])).toBeNull();
  });

  it('allocateSerialsToOrderItems reparte por línea y al reintentar salta los ya recibidos', () => {
    const allocated = allocateSerialsToOrderItems(
      [
        { id: 12, product_id: 7, quantity_ordered: 2, quantity_received: 0 },
        { id: 11, product_id: 7, quantity_ordered: 2, quantity_received: 1 },
        { id: 13, product_id: 8, quantity_ordered: 4 },
      ],
      new Map([['7-0', ['S1', 'S2', 'S3', 'S4']]]),
    );
    expect([...allocated]).toEqual([
      [11, ['S2']],
      [12, ['S3', 'S4']],
    ]);
  });

  it('buildReceiptSerialsBody: dos líneas del mismo producto llevan cada una los suyos', () => {
    const noteItems = [
      { id: 101, purchase_order_item_id: 11, dispatched_quantity: 1 },
      { id: 102, purchase_order_item_id: 12, dispatched_quantity: 1 },
      { id: 103, purchase_order_item_id: 13, dispatched_quantity: 4 },
    ];
    expect(
      buildReceiptSerialsBody(noteItems, new Map([[11, ['S1']], [12, ['S2', 'SOBRA']]]), []),
    ).toEqual({
      item_serials: [
        { dispatch_note_item_id: 101, serial_numbers: ['S1'] },
        { dispatch_note_item_id: 102, serial_numbers: ['S2'] },
      ],
    });
    expect(buildReceiptSerialsBody(noteItems, new Map(), [])).toBeUndefined();
  });
});
