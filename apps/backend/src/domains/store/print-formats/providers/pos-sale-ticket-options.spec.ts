import { PosSaleTicketDataProvider } from './pos-sale-ticket.provider';

/**
 * QUI-994 — the POS receipt lists each line's add-ons with their notes and
 * the line note. A sale without add-ons or notes prints exactly as before.
 */
describe('pos-sale-ticket — add-ons and notes per line (QUI-994)', () => {
  const baseOrder: any = {
    id: 21,
    order_number: 'POS-0021',
    created_at: new Date('2026-11-09T18:37:43.000Z'),
    state: 'finished',
    subtotal_amount: 95000,
    discount_amount: 0,
    tax_amount: 0,
    shipping_cost: 0,
    grand_total: 95000,
    users: null,
    stores: {
      name: 'Tienda Test',
      organizations: { tax_id: '900.000.000-1' },
      addresses: [],
    },
    table_sessions: [],
  };

  const item = (over: any = {}) => ({
    product_name: 'Torta personalizada',
    quantity: 1,
    unit_price: 95000,
    total_price: 95000,
    ...over,
  });

  const makeProvider = (order: any, orderLines: any[] = []) => {
    const findFirst = jest.fn().mockResolvedValue(order);
    const findLines = jest.fn().mockResolvedValue(orderLines);
    const provider = new PosSaleTicketDataProvider({
      orders: { findFirst },
      order_items: { findMany: findLines },
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
    } as any);
    return { provider, findFirst, findLines };
  };

  it('prints the line note and every add-on with its note', async () => {
    const { provider } = makeProvider({
      ...baseOrder,
      order_items: [
        item({
          notes: 'Escribir "Feliz cumpleaños"',
          order_item_options: [
            { group_name: 'Relleno', option_name: 'Arequipe', note: 'Bien cargado' },
            { group_name: 'Decoración', option_name: 'Velas', note: null },
          ],
        }),
      ],
    });

    const data = await provider.fetchDocumentData(10, 21);

    expect(data.items[0].notes).toBe('Escribir "Feliz cumpleaños"');
    expect(data.items[0].addons).toEqual([
      { name: 'Arequipe', note: 'Bien cargado' },
      { name: 'Velas' },
    ]);
    expect(data.items[0].modifiers).toBeUndefined();
  });

  it('a line without add-ons or notes prints as before', async () => {
    const { provider } = makeProvider({
      ...baseOrder,
      order_items: [item({ notes: null, order_item_options: [] })],
    });

    const data = await provider.fetchDocumentData(10, 21);

    expect(data.items[0].notes).toBeUndefined();
    expect(data.items[0].addons).toBeUndefined();
  });

  // QUI-1152: en lugar del JSON, una línea breve con fecha, hora y profesional.
  it('never prints the internal booking marker of a service line, only a short schedule line', async () => {
    const marker = '[BOOKING:{"date":"2026-11-10","start_time":"09:00","provider_name":"Ana Gómez","notes":""}]';
    const { provider } = makeProvider({
      ...baseOrder,
      order_items: [
        item({ product_name: 'Corte', notes: marker, order_item_options: [] }),
        item({ product_name: 'Manicure', notes: `Con gel ${marker}`, order_item_options: [] }),
      ],
    });

    const data = await provider.fetchDocumentData(10, 21);

    // La cita va en su propia línea (sin «Nota:»); la nota queda con el texto de la persona.
    expect(data.items[0].notes).toBeUndefined();
    expect(data.items[0].booking_summary).toBe('Reserva 10/11/2026 09:00 · Ana Gómez');
    expect(data.items[1].notes).toBe('Con gel');
    expect(data.items[1].booking_summary).toBe('Reserva 10/11/2026 09:00 · Ana Gómez');
  });

  describe('QUI-1152 — el recibo imprime la cita vigente de la orden, la misma que el detalle', () => {
    const saleMarker =
      '[BOOKING:{"date":"2026-12-12","start_time":"09:00","end_time":"10:00","provider_name":"Ana Gómez","notes":""}]';
    const booking = (over: any = {}) => ({
      product_id: 5,
      product_variant_id: null,
      date: new Date('2026-12-13T00:00:00.000Z'),
      start_time: '10:00',
      end_time: '11:00',
      provider: { display_name: null, user: { first_name: 'Luis', last_name: 'Pérez' }, employee: null },
      ...over,
    });
    const serviceLine = (over: any = {}) =>
      item({ id: 1, product_id: 5, product_name: 'Tour Playa', notes: `Traer bloqueador ${saleMarker}`, ...over });

    it('tras reprogramar y cambiar de guía el papel dice la fecha, la hora y el guía nuevos', async () => {
      const { provider, findLines } = makeProvider(
        { ...baseOrder, order_items: [serviceLine()], bookings: [booking()] },
        [{ id: 1, product_id: 5, product_variant_id: null }],
      );

      const data = await provider.fetchDocumentData(10, 21);

      expect(data.items[0].booking_summary).toBe('Reserva 13/12/2026 10:00 · Luis Pérez');
      expect(data.items[0].notes).toBe('Traer bloqueador');
      expect(findLines).toHaveBeenCalledWith({
        where: { order_id: 21 },
        select: { id: true, product_id: true, product_variant_id: true },
      });
    });

    it('un servicio «solo fecha» sin hora elegida imprime solo la fecha, nunca 00:00', async () => {
      const { provider } = makeProvider(
        {
          ...baseOrder,
          order_items: [serviceLine({ notes: null })],
          bookings: [booking({ start_time: '00:00', end_time: '00:00', provider: { display_name: 'Guía Carla' } })],
        },
        [{ id: 1, product_id: 5, product_variant_id: null }],
      );

      const data = await provider.fetchDocumentData(10, 21);

      expect(data.items[0].booking_summary).toBe('Reserva 13/12/2026 · Guía Carla');
    });

    it('con la hora de llegada del servicio la imprime', async () => {
      const { provider } = makeProvider(
        {
          ...baseOrder,
          order_items: [serviceLine({ notes: null })],
          bookings: [booking({ start_time: '08:00', end_time: '08:00', provider: null })],
        },
        [{ id: 1, product_id: 5, product_variant_id: null }],
      );

      const data = await provider.fetchDocumentData(10, 21);

      expect(data.items[0].booking_summary).toBe('Reserva 13/12/2026 08:00');
    });

    it('si la cita no es inequívoca de la línea (otra línea anulada del mismo servicio) usa la de la venta', async () => {
      const { provider } = makeProvider(
        { ...baseOrder, order_items: [serviceLine()], bookings: [booking()] },
        [
          { id: 1, product_id: 5, product_variant_id: null },
          { id: 2, product_id: 5, product_variant_id: null },
        ],
      );

      const data = await provider.fetchDocumentData(10, 21);

      expect(data.items[0].booking_summary).toBe('Reserva 12/12/2026 09:00 · Ana Gómez');
    });

    it('una orden sin citas no hace la consulta de líneas y sus productos salen como antes', async () => {
      const { provider, findLines } = makeProvider({
        ...baseOrder,
        order_items: [item({ notes: 'Sin azúcar', order_item_options: [] })],
        bookings: [],
      });

      const data = await provider.fetchDocumentData(10, 21);

      expect(findLines).not.toHaveBeenCalled();
      expect(data.items[0].notes).toBe('Sin azúcar');
      expect(data.items[0].booking_summary).toBeUndefined();
    });
  });

  it('reads the add-on snapshot (name and note) with the order lines', async () => {
    const { provider, findFirst } = makeProvider({
      ...baseOrder,
      order_items: [item()],
    });

    await provider.fetchDocumentData(10, 21);

    const include = findFirst.mock.calls[0][0].include.order_items.include;
    expect(include.order_item_options).toEqual({
      select: { option_name: true, note: true },
      orderBy: { id: 'asc' },
    });
  });
});
