import {
  loadPriceOverrideUserNames,
  previousPriceOf,
  recordItemPriceOverrides,
  takeMatchingPriceOverride,
  toPriceOverrideView,
} from './item-price-override.util';

/** QUI-1357 — motivo, precio anterior y persona del cambio de precio. */
describe('item-price-override.util', () => {
  const line = (over: Record<string, unknown> = {}) => ({
    id: 11,
    product_id: 1,
    product_variant_id: null,
    product_name: 'Corte',
    quantity: 2,
    is_price_overridden: true,
    price_override_reason: 'Cliente frecuente',
    price_overridden_by_user_id: 9,
    catalog_unit_price: '30000.00',
    catalog_final_price: '30000.00',
    final_unit_price: '25000.00',
    tax_rate: '0.00000',
    tax_amount_item: '0.00',
    order_item_options: [],
    ...over,
  });

  describe('toPriceOverrideView', () => {
    const names = new Map([[9, 'Ana Pérez']]);

    it('motivo, precio anterior y persona', () => {
      expect(toPriceOverrideView(line(), names)).toEqual({
        reason: 'Cliente frecuente',
        previous_price: 30000,
        changed_by: 'Ana Pérez',
      });
    });

    it('orden antigua con solo el motivo: lo muestra y no inventa lo demás', () => {
      expect(
        toPriceOverrideView(
          {
            is_price_overridden: false,
            price_override_reason: ' Convenio ',
            final_unit_price: '25000',
          },
          names,
        ),
      ).toEqual({ reason: 'Convenio', previous_price: null, changed_by: null });
    });

    it('sin cambio de precio no hay bloque; marcado sin motivo sí', () => {
      const plain = line({ is_price_overridden: false, price_override_reason: null });
      expect(toPriceOverrideView(plain, names)).toBeNull();
      expect(toPriceOverrideView(line({ price_override_reason: null }), names)?.reason).toBeNull();
    });

    it('el motivo de 500 caracteres llega completo', () => {
      const reason = 'x'.repeat(500);
      expect(toPriceOverrideView(line({ price_override_reason: reason }), names)?.reason).toBe(
        reason,
      );
    });
  });

  describe('previousPriceOf', () => {
    it.each([
      ['igual al cobrado', { catalog_final_price: '25000' }, null],
      ['sin catálogo', { catalog_final_price: null, catalog_unit_price: null }, null],
      ['solo base y sin impuesto', { catalog_final_price: null }, 30000],
      ['solo base con impuesto', { catalog_final_price: null, tax_rate: '0.19' }, null],
      ['con adiciones cobradas', { order_item_options: [{ price_delta: '500' }] }, null],
      ['cargo de folio antiguo con impuesto', { price_override_reason: 'Cargo manual del folio', catalog_unit_price: null, tax_rate: '0.19' }, null],
      ['cargo de folio antiguo sin impuesto', { price_override_reason: 'Cargo manual del folio', catalog_unit_price: null }, 30000],
      ['cargo de folio nuevo con impuesto', { price_override_reason: 'Cargo manual del folio', tax_rate: '0.19' }, 30000],
      ['con adiciones sin costo', { order_item_options: [{ price_delta: '0' }] }, 30000],
    ])('%s', (_name, over, expected) => {
      expect(previousPriceOf(line(over))).toBe(expected);
    });
  });

  it('nombres: una consulta sin repetir personas; ninguna si no hay cambios', async () => {
    const findMany = jest
      .fn()
      .mockResolvedValue([{ id: 9, first_name: 'Ana', last_name: 'Pérez', email: 'a@b.co' }]);
    const db = { users: { findMany } } as any;
    expect(await loadPriceOverrideUserNames(db, [line(), line()])).toEqual(
      new Map([[9, 'Ana Pérez']]),
    );
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany.mock.calls[0][0].where).toEqual({ id: { in: [9] } });

    findMany.mockClear();
    await loadPriceOverrideUserNames(db, [
      { is_price_overridden: false, price_overridden_by_user_id: 9 },
    ]);
    expect(findMany).not.toHaveBeenCalled();
  });

  describe('takeMatchingPriceOverride', () => {
    it('mismo producto y precio: devuelve la anterior y la retira', () => {
      const pool = [line({ id: 1, price_override_reason: 'A' }), line({ id: 2 })];
      const taken = takeMatchingPriceOverride(pool, { product_id: 1, final_unit_price: 25000 });
      expect(taken?.id).toBe(1);
      expect(pool.map((p) => p.id)).toEqual([2]);
    });

    it('entre dos al mismo precio prefiere la del mismo motivo', () => {
      const pool = [line({ id: 1, price_override_reason: 'A' }), line({ id: 2 })];
      const taken = takeMatchingPriceOverride(pool, {
        product_id: 1,
        final_unit_price: 25000,
        price_override_reason: 'Cliente frecuente',
      });
      expect(taken?.id).toBe(2);
    });

    it('otro precio con el mismo motivo es un cambio nuevo: no hereda a la persona', () => {
      expect(
        takeMatchingPriceOverride([line()], {
          product_id: 1,
          final_unit_price: 20000,
          price_override_reason: 'Cliente frecuente',
        }),
      ).toBeNull();
    });

    it('otro precio sin motivo, u otro producto: no hereda', () => {
      const pool = [line()];
      expect(
        takeMatchingPriceOverride(pool, { product_id: 1, final_unit_price: 30000 }),
      ).toBeNull();
      expect(
        takeMatchingPriceOverride(pool, { product_id: 2, final_unit_price: 25000 }),
      ).toBeNull();
      expect(pool).toHaveLength(1);
    });
  });

  describe('recordItemPriceOverrides', () => {
    const setup = (rows: any[], events: any[] = [], edit?: any) => {
      const record = jest.fn().mockResolvedValue({ id: 1 });
      const tx = {
        order_items: { findMany: jest.fn().mockResolvedValue(rows) },
        order_events: { findMany: jest.fn().mockResolvedValue(events) },
      };
      const run = () =>
        recordItemPriceOverrides({ record }, tx as any, {
          orderId: 41,
          storeId: 1,
          organizationId: 7,
          origin: 'pos',
          items: rows,
          edit,
        });
      return { record, tx, run };
    };

    it('un evento por ítem cambiado, con motivo, valores y persona', async () => {
      const { record, run } = setup([
        line(),
        line({ id: 12, product_id: 2, product_name: 'Barba', price_override_reason: 'Cortesía' }),
        line({ id: 13, is_price_overridden: false, price_override_reason: null }),
      ]);
      await run();
      expect(record).toHaveBeenCalledTimes(2);
      expect(record.mock.calls[0][1]).toEqual({
        orderId: 41,
        storeId: 1,
        organizationId: 7,
        type: 'item_price_overridden',
        actorUserId: 9,
        actorUnknown: false,
        orderItemId: 11,
        amount: 25000,
        payload: {
          origin: 'pos',
          product_id: 1,
          product_variant_id: null,
          product_name: 'Corte',
          quantity: 2,
          previous_price: 30000,
          charged_price: 25000,
          reason: 'Cliente frecuente',
        },
      });
      expect(record.mock.calls[1][1].payload.reason).toBe('Cortesía');
    });

    it('sin persona guardada lo dice: no se usa la de quien está cobrando', async () => {
      const { record, run } = setup([line({ price_overridden_by_user_id: null })]);
      await run();
      expect(record.mock.calls[0][1]).toMatchObject({ actorUserId: null, actorUnknown: true });
    });

    it('Luis cambia el motivo de un precio que puso Ana: el evento es de Luis', async () => {
      const { record, run } = setup(
        [line({ price_override_reason: 'Convenio' })],
        [],
        { previousItems: [line()], actorUserId: 5 },
      );
      await run();
      expect(record).toHaveBeenCalledTimes(1);
      expect(record.mock.calls[0][1]).toMatchObject({
        actorUserId: 5,
        actorUnknown: false,
        payload: { reason: 'Convenio' },
      });
    });

    it('Luis escribe el motivo que faltaba en una de dos líneas iguales: solo ese evento es suyo', async () => {
      const { record, run } = setup(
        [line(), line({ id: 12 })],
        [],
        { previousItems: [line(), line({ id: 12, price_override_reason: null })], actorUserId: 5 },
      );
      await run();
      expect(record.mock.calls.map(([, event]) => event.actorUserId)).toEqual([9, 5]);
    });

    it('Luis guarda la orden sin tocar el motivo: el cambio sigue a nombre de Ana', async () => {
      const { record, run } = setup([line()], [], { previousItems: [line()], actorUserId: 5 });
      await run();
      expect(record.mock.calls[0][1].actorUserId).toBe(9);
    });

    it('cobrar un borrador ya registrado no lo repite; la segunda línea igual sí se registra', async () => {
      const { record, run } = setup(
        [line(), line({ id: 12 })],
        [
          {
            amount: '25000.00',
            payload: { product_id: 1, product_variant_id: null, reason: 'Cliente frecuente' },
          },
        ],
      );
      await run();
      expect(record).toHaveBeenCalledTimes(1);
      expect(record.mock.calls[0][1].orderItemId).toBe(12);
    });

    it('venta sin precios cambiados: ninguna consulta', async () => {
      const { record, tx, run } = setup([
        line({ is_price_overridden: false, price_override_reason: null }),
      ]);
      await run();
      expect(tx.order_items.findMany).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
    });
  });
});
