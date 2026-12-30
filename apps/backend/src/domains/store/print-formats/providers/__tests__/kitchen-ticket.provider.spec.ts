/**
 * Suite del proveedor de comanda de cocina (hoja consolidada por orden).
 *
 * Cobertura:
 *  1. Físico: la hoja junta los ítems vivos de TODOS los tickets de la orden
 *     (sin delivered/cancelled), en orden de fired_at e id.
 *  2. Virtual: solo los ítems del ticket pedido.
 *  3. `document.notes` = `orders.notes`; número de orden y cliente.
 *  4. `packaging_label` en home_delivery, mesa + is_takeaway y
 *     direct_delivery sin mesa.
 *  5. Exclusiones con prefijo "SIN ".
 *  6. En físico no viaja `kds_name` ni `kds_station_type`.
 *  7. Composer: el HTML trae "SIN " y "PARA LLEVAR".
 *  8. Nota informal de la mesa (QUI-898): viaja como `document.table_note`
 *     y la comanda la imprime en el bloque de notas.
 */
import { KitchenTicketDataProvider, kitchenItemLines, kitchenItemValue } from '../kitchen-ticket.provider';
import { PrintLayoutComposerService } from '../../services/print-layout-composer.service';

describe('KitchenTicketDataProvider', () => {
  const item = (id: number, status: string, over: any = {}) => ({
    id,
    status,
    quantity: 1,
    notes: null,
    variant_label: null,
    product: { id: id * 10, name: `Plato ${id}`, sku: null },
    order_item: { is_takeaway: false },
    exclusions: [],
    ...over,
  });

  const orderRow = (over: any = {}) => ({
    id: 900,
    order_number: 'ORD-900',
    notes: 'Alergia a nueces',
    delivery_type: 'dine_in',
    customer_alias: null,
    users: { first_name: 'Ana', last_name: 'Pérez' },
    ...over,
  });

  const ticketRow = (over: any = {}) => ({
    id: 1,
    store_id: 3,
    order_id: 900,
    table_id: 7,
    status: 'pending',
    daily_number: 12,
    business_date: null,
    fired_at: new Date('2026-10-07T15:00:00Z'),
    created_at: new Date('2026-10-07T15:00:00Z'),
    ready_at: null,
    kds: { id: 1, name: 'Cocina', code: 'kitchen' },
    table: { id: 7, name: '4', zone: 'Salón' },
    order: orderRow(),
    items: [item(1, 'pending'), item(2, 'delivered')],
    ...over,
  });

  const build = (
    opts: { mode?: string; ticket?: any; siblings?: any[]; session?: any } = {},
  ) => {
    const ticket = opts.ticket ?? ticketRow();
    const findMany = jest.fn().mockResolvedValue(
      opts.siblings ?? [
        { ...ticketRow({ id: 1 }), items: [item(1, 'pending')] },
        {
          ...ticketRow({ id: 2, fired_at: new Date('2026-10-07T15:10:00Z') }),
          items: [item(3, 'in_preparation')],
        },
      ],
    );
    const prisma: any = {
      kitchen_tickets: {
        findFirst: jest.fn().mockResolvedValue(ticket),
        findMany,
      },
      table_sessions: { findFirst: jest.fn().mockResolvedValue(opts.session ?? null) },
      store_settings: {
        findFirst: jest.fn().mockResolvedValue({
          settings: { restaurant: { kitchen_mode: opts.mode ?? 'virtual' } },
        }),
      },
    };
    return { prisma, findMany, provider: new KitchenTicketDataProvider(prisma) };
  };

  describe('Vendix Print: hoja de una estación', () => {
    const siblings = [
      {
        ...ticketRow(),
        items: [
          item(1, 'pending', { product: { id: 10, name: 'Arroz', kds_id: null } }),
          item(2, 'pending', { product: { id: 20, name: 'Limonada', kds_id: 12 } }),
        ],
      },
    ];

    it.each([
      [12, 'Limonada'],
      [11, 'Arroz'],
    ])('física: la estación %s recibe solo lo suyo', async (kdsId, name) => {
      const { provider, prisma } = build({
        mode: 'physical', ticket: ticketRow({ kds_id: 11 }), siblings,
      });
      prisma.kds = { findFirst: jest.fn().mockResolvedValue({ name: 'Área', code: 'area' }) };
      const data = await provider.fetchDocumentData(3, `1:station:${kdsId}`);
      expect(data.items.map((i) => i.product_name)).toEqual([name]);
      expect(data.custom_variables).toMatchObject({ kds_name: 'Área' });
    });

    it('virtual: el ticket ya es de una estación, sale completo', async () => {
      const { provider } = build({ ticket: ticketRow({ kds_id: 11 }) });
      const data = await provider.fetchDocumentData(3, '1:station:12');
      expect(data.items).toHaveLength(2);
    });
  });

  it('físico: junta los ítems vivos de todos los tickets de la orden', async () => {
    const { provider, findMany } = build({ mode: 'physical' });
    const data = await provider.fetchDocumentData(3, 1);

    const args = findMany.mock.calls[0][0];
    expect(args.where).toEqual({ order_id: 900, store_id: 3 });
    expect(args.orderBy).toEqual([{ fired_at: 'asc' }, { id: 'asc' }]);
    expect(args.include.items.where).toEqual({
      // QUI-761: un ticket `expired` es terminal y no debe imprimirse.
      status: { notIn: ['delivered', 'cancelled', 'expired'] },
    });
    expect(data.items.map((i) => i.product_name)).toEqual(['Plato 1', 'Plato 3']);
  });

  it('QUI-1484 físico: la que sale sola lleva solo los platos vivos de su envío', async () => {
    const { provider, findMany } = build({
      mode: 'physical',
      ticket: ticketRow({ items: [item(1, 'pending'), item(2, 'cancelled')] }),
    });
    const data = await provider.fetchDocumentData(3, '1:round');
    expect(findMany).not.toHaveBeenCalled();
    expect(data.items.map((i) => i.product_name)).toEqual(['Plato 1']);
  });

  it('QUI-1484 físico: por área y solo su envío', async () => {
    const { provider, prisma } = build({
      mode: 'physical',
      ticket: ticketRow({
        kds_id: 11,
        items: [
          item(1, 'pending', { product: { id: 10, name: 'Arroz', kds_id: null } }),
          item(2, 'pending', { product: { id: 20, name: 'Limonada', kds_id: 12 } }),
        ],
      }),
    });
    prisma.kds = { findFirst: jest.fn().mockResolvedValue({ name: 'Barra', code: 'bar' }) };
    const data = await provider.fetchDocumentData(3, '1:station:12:round');
    expect(data.items.map((i) => i.product_name)).toEqual(['Limonada']);
  });

  it('virtual: solo los ítems del ticket pedido, sin consultar hermanos', async () => {
    const { provider, findMany } = build({ mode: 'virtual' });
    const data = await provider.fetchDocumentData(3, 1);

    expect(findMany).not.toHaveBeenCalled();
    expect(data.items.map((i) => i.product_name)).toEqual(['Plato 1', 'Plato 2']);
    expect(data.custom_variables!.kds_name).toBe('Cocina');
  });

  it('físico: no envía kds_name ni kds_station_type', async () => {
    const { provider } = build({ mode: 'physical' });
    const data = await provider.fetchDocumentData(3, 1);
    expect(data.custom_variables).not.toHaveProperty('kds_name');
    expect(data.custom_variables).not.toHaveProperty('kds_station_type');
  });

  it('document.notes, número de orden, comanda, cliente y servicio', async () => {
    const { provider } = build();
    const data = await provider.fetchDocumentData(3, 1);
    expect(data.document.notes).toBe('Alergia a nueces');
    expect(data.document.order_number).toBe('ORD-900');
    expect(data.custom_variables!.order_number).toBe('ORD-900');
    expect(data.document.daily_number).toBe(12);
    expect(data.document.customer_name).toBe('Ana Pérez');
    expect(data.document.service_type_label).toBe('Mesa 4');
  });

  it('customer_alias manda sobre el nombre del usuario', async () => {
    const { provider } = build({
      ticket: ticketRow({ order: orderRow({ customer_alias: ' Don Pedro ' }) }),
    });
    const data = await provider.fetchDocumentData(3, 1);
    expect(data.document.customer_name).toBe('Don Pedro');
  });

  it('packaging_label: home_delivery => ENVÍO', async () => {
    const { provider } = build({
      ticket: ticketRow({
        table_id: null,
        table: null,
        order: orderRow({ delivery_type: 'home_delivery' }),
      }),
    });
    const data = await provider.fetchDocumentData(3, 1);
    expect(data.items[0].packaging_label).toBe('ENVÍO');
    expect(data.document.service_type_label).toBe('Domicilio');
  });

  it('packaging_label: mesa + is_takeaway => PARA LLEVAR; sin marca => vacío', async () => {
    const { provider } = build({
      ticket: ticketRow({
        items: [
          item(1, 'pending', { order_item: { is_takeaway: true } }),
          item(2, 'pending'),
        ],
      }),
    });
    const data = await provider.fetchDocumentData(3, 1);
    expect(data.items[0].packaging_label).toBe('PARA LLEVAR');
    expect(data.items[1].packaging_label).toBeUndefined();
  });

  it('packaging_label: sin mesa + direct_delivery => PARA LLEVAR', async () => {
    const { provider } = build({
      ticket: ticketRow({
        table_id: null,
        table: null,
        order: orderRow({ delivery_type: 'direct_delivery' }),
      }),
    });
    const data = await provider.fetchDocumentData(3, 1);
    expect(data.items[0].packaging_label).toBe('PARA LLEVAR');
    expect(data.document.service_type_label).toBe('Para llevar');
  });

  it('QUI-1192: una comanda de estación se rotula «Estación X» y se sirve en el sitio (no PARA LLEVAR)', async () => {
    const { provider, prisma } = build({
      ticket: ticketRow({
        table_id: null,
        table: null,
        order: orderRow({ delivery_type: 'direct_delivery', service_session: { station: { name: 'Mesa de billar 3' } } }),
        items: [item(1, 'pending'), item(2, 'pending', { order_item: { is_takeaway: true } })],
      }),
    });
    const data = await provider.fetchDocumentData(3, 1);
    // The station name comes from the order's attention; a regression that drops the include fails here.
    expect(prisma.kitchen_tickets.findFirst.mock.calls[0][0].include.order.select.service_session).toEqual({
      select: { station: { select: { name: true } } },
    });
    expect(data.document.service_type_label).toBe('Estación Mesa de billar 3');
    expect(data.items[0].packaging_label).toBeUndefined();
    expect(data.items[1].packaging_label).toBe('PARA LLEVAR');
  });

  it('modifiers: exclusiones con prefijo "SIN "', async () => {
    const { provider } = build({
      ticket: ticketRow({
        items: [
          item(1, 'pending', {
            exclusions: [
              { component_product: { id: 1, name: 'cebolla' } },
              { component_product: { id: 2, name: 'tomate' } },
            ],
          }),
        ],
      }),
    });
    const data = await provider.fetchDocumentData(3, 1);
    expect(data.items[0].modifiers).toEqual(['SIN cebolla', 'SIN tomate']);
  });

  const correctionTicket = () =>
    ticketRow({
      items: [
        item(1, 'pending', {
          quantity: 2,
          cancelled_quantity: 2,
          exclusions: [{ component_product: { id: 1, name: 'cebolla' } }],
        }),
        item(2, 'pending', { quantity: 3, cancelled_quantity: 1 }),
        item(3, 'pending', { quantity: 1, cancelled_quantity: 0 }),
        item(4, 'cancelled', { quantity: 1, cancelled_quantity: 1 }),
      ],
    });

  it('QUI-1333 M1: la comanda de corrección lleva SOLO el plato de esta cancelación con «−n (antes ×Q, quedan ×K)»', async () => {
    const { provider } = build({ ticket: correctionTicket() });
    // El plato 1 acumula 2 canceladas (dos cancelaciones de 1); esta vez se canceló 1.
    const data = await provider.fetchDocumentData(3, '1:correction:1:1');
    expect(data.items.map((it) => it.product_name)).toEqual(['Plato 1']);
    expect(data.items[0].quantity).toBe(2);
    expect(data.items[0].modifiers).toEqual(['CORRECCIÓN: −1 (antes ×3, quedan ×2)', 'SIN cebolla']);
    expect(data.document.notes).toMatch(/^COMANDA DE CORRECCIÓN/);
  });

  it('QUI-1333 M1: no repite correcciones viejas de otros platos (ni de tickets hermanos en modo físico)', async () => {
    const { provider } = build({
      mode: 'physical',
      ticket: correctionTicket(),
      siblings: [correctionTicket()],
    });
    const data = await provider.fetchDocumentData(3, '1:correction:2:1');
    expect(data.items.map((it) => it.product_name)).toEqual(['Plato 2']);
    expect(data.items[0].modifiers).toEqual(['CORRECCIÓN: −1 (antes ×4, quedan ×3)']);
  });

  it('QUI-1333 NIT: «antes/quedan» salen del id fijado al cancelar, aunque después entre otra cancelación', async () => {
    const { provider } = build({ ticket: correctionTicket() });
    // Se canceló 1 de 5 (quedaban 4); antes de imprimir otra cancelación bajó el plato 2 a 3.
    const data = await provider.fetchDocumentData(3, '1:correction:2:1:5');
    expect(data.items.map((it) => it.product_name)).toEqual(['Plato 2']);
    expect(data.items[0].modifiers).toEqual(['CORRECCIÓN: −1 (antes ×5, quedan ×4)']);
    expect(data.items[0].quantity).toBe(4);
  });

  it('QUI-1333 M1: un plato ya cancelado entero no sale en la hoja de corrección', async () => {
    const { provider } = build({ ticket: correctionTicket() });
    const data = await provider.fetchDocumentData(3, '1:correction:4:1');
    expect(data.items).toEqual([]);
  });

  it('QUI-1333 M1: el sufijo viejo sin plato ni unidades no es un id válido', async () => {
    const { provider } = build({ ticket: correctionTicket() });
    await expect(provider.fetchDocumentData(3, '1:correction')).rejects.toThrow();
  });

  it('QUI-1333: la reimpresión normal muestra la cantidad vigente sin la marca de corrección', async () => {
    const { provider } = build({ ticket: correctionTicket() });
    const data = await provider.fetchDocumentData(3, 1);
    expect(data.items[0].quantity).toBe(2);
    expect(data.items[0].modifiers).toEqual(['SIN cebolla']);
    expect(data.items[1].modifiers).toBeUndefined();
    expect(data.document.notes ?? '').not.toMatch(/CORRECCIÓN/);
  });

  it('QUI-1277: las adiciones se imprimen debajo de su plato', async () => {
    const { provider } = build({
      mode: 'virtual',
      ticket: ticketRow({
        items: [
          item(1, 'pending', {
            order_item: {
              is_takeaway: false,
              order_item_options: [
                { option_name: 'Tocineta', note: null },
                { option_name: 'Maíz', note: 'poco' },
              ],
            },
          }),
          item(2, 'pending'),
        ],
      }),
    });
    const data = await provider.fetchDocumentData(3, 1);
    expect(data.items[0].addons).toEqual([{ name: 'Tocineta' }, { name: 'Maíz', note: 'poco' }]);
    expect(data.items[1].addons).toBeUndefined();
  });

  describe('QUI-1443: ronda, agregado y reenvío', () => {
    const fired = (ticket_ids: number[], extra: any = {}) => ({
      event_type: 'kitchen_fired',
      order_item_id: null,
      payload: { ticket_ids, ...extra },
      created_at: new Date('2026-10-07T15:00:00Z'),
    });
    /** `unlogged`: queda una comanda del pedido fuera del historial. */
    const fetch = async (events: any[], unlogged = false) => {
      const { provider, prisma } = build();
      prisma.order_events = { findMany: jest.fn().mockResolvedValue(events) };
      prisma.kitchen_tickets.findFirst = jest.fn(({ where }: any) =>
        Promise.resolve(where.id?.notIn ? (unlogged ? { id: 99 } : null) : ticketRow()),
      );
      return (await provider.fetchDocumentData(3, 1)).kitchen!;
    };

    it('el primer envío es la ronda 1, sin marca, con mesa y zona', async () => {
      const kitchen = await fetch([fired([1])]);
      expect(kitchen).toMatchObject({ round: 1, place: 'Mesa 4' });
      expect(kitchen.mark).toBeUndefined();
    });

    it('lo que se pide después sale AGREGADO en la ronda 2', async () => {
      expect(await fetch([fired([5]), fired([1])])).toMatchObject({ round: 2, mark: 'AGREGADO' });
    });

    it('un reenvío dice REENVÍO y no inventa ronda', async () => {
      const kitchen = await fetch([fired([5]), fired([1], { resend: true })]);
      expect(kitchen.mark).toBe('REENVÍO');
      expect(kitchen.round).toBeUndefined();
    });

    it.each([
      ['sin historial', [], false],
      ['con una comanda fuera del historial', [fired([5]), fired([1])], true],
    ])('%s no se imprime la ronda', async (_case, events, unlogged) => {
      const kitchen = await fetch(events as any[], unlogged as boolean);
      expect(kitchen.round).toBeUndefined();
      expect(kitchen.mark).toBeUndefined();
    });
  });

  describe('QUI-1443: la cancelación en cocina física nombra el área del plato', () => {
    const stations = [{ id: 11, name: 'Cocina' }, { id: 12, name: 'Barra' }];
    const fetch = async (routes: Array<{ kds_id: number }>, mode = 'physical') => {
      const ticket = ticketRow({
        kds_id: 11,
        items: [item(1, 'pending', { quantity: 2, product: { id: 10, name: 'Limonada', kds_id: 12 } })],
      });
      const { provider, prisma } = build({ mode, ticket, siblings: [ticket] });
      prisma.print_routes = { findMany: jest.fn().mockResolvedValue(routes) };
      prisma.kds = {
        findMany: jest.fn(({ where }: any) => Promise.resolve(stations.filter((s) => where.id.in.includes(s.id)))),
      };
      return provider.fetchDocumentData(3, '1:correction:1:1:3');
    };

    it('con reglas por área dice BARRA, no COCINA', async () => {
      const data = await fetch([{ kds_id: 12 }]);
      expect(data.kitchen).toMatchObject({ mark: 'CANCELADO', area: 'Barra' });
      expect(data.custom_variables).not.toHaveProperty('kds_name');
    });

    it.each([
      ['sin reglas por área', [], 'physical'],
      ['con la regla de una estación borrada', [{ kds_id: 99 }], 'physical'],
      ['en virtual, donde ya la dice la comanda', [{ kds_id: 12 }], 'virtual'],
    ])('%s no la cambia', async (_case, routes, mode) => {
      expect((await fetch(routes as Array<{ kds_id: number }>, mode as string)).kitchen!.area).toBeUndefined();
    });
  });

  describe('QUI-1443: hoja completa de cocina física', () => {
    const fetch = async (drink: any) => {
      const siblings = [
        { ...ticketRow({ id: 1 }), items: [item(1, 'pending', { kitchen_ticket_id: 1 })] },
        { ...ticketRow({ id: 2 }), items: [item(2, 'pending', { kitchen_ticket_id: 2, ...drink })] },
      ];
      const { provider, prisma } = build({ mode: 'physical', ticket: ticketRow({ kds_id: 11 }), siblings });
      const event = (id: number, extra = {}) => ({
        event_type: 'kitchen_fired',
        order_item_id: null,
        payload: { ticket_ids: [id], ...extra },
        created_at: new Date('2026-10-07T15:00:00Z'),
      });
      prisma.order_events = {
        findMany: jest.fn().mockResolvedValue([event(1), event(2, { kds_delivery: true })]),
      };
      prisma.kitchen_tickets.findFirst = jest.fn(({ where }: any) =>
        Promise.resolve(where.id?.notIn ? null : ticketRow({ kds_id: 11 })),
      );
      return (await provider.fetchDocumentData(3, 1)).kitchen!;
    };

    it('un producto «Por entregar» de otra estación no quita la ronda, y el total no lo llama plato', async () => {
      const kitchen = await fetch({ is_delivery_only: true, product: { id: 20, name: 'Gaseosa', kds_id: 12 } });
      expect(kitchen).toMatchObject({ round: 1, several_areas: true });
    });

    it('un plato de cocina sin ronda conocida sí la quita', async () => {
      const kitchen = await fetch({});
      expect(kitchen.round).toBeUndefined();
      expect(kitchen.several_areas).toBe(false);
    });
  });

  describe('QUI-1506: valor de cada producto', () => {
    const line = (over: any = {}) => ({
      is_takeaway: false,
      quantity: 2,
      unit_price: '21000',
      total_price: '42000',
      discount_amount: null,
      tax_amount_item: null,
      cancelled_at: null,
      order_item_taxes: [],
      ...over,
    });
    const value = (quantity: number, over: any = {}, status = 'pending') =>
      kitchenItemValue(item(1, status, { quantity, order_item: line(over) }));

    it('2 hamburguesas de 18.000 con una adición de 3.000 cada una valen 42.000', () => {
      expect(value(2)).toBe(42000);
    });

    it('repartida en varias comandas, solo la parte de esta', () => {
      expect(value(1)).toBe(21000);
    });

    it('impuesto y descuento guardados en la línea; por peso, el total de la línea', () => {
      expect(
        value(2, { total_price: '40000', tax_amount_item: '1600', order_item_taxes: [{ tax_amount: '3200' }] }),
      ).toBe(43200);
      expect(value(2, { discount_amount: '5000' })).toBe(37000);
      expect(value(300, { quantity: 300, weight: '0.3', unit_price: '50000', total_price: '15000' })).toBe(15000);
    });

    it('una cortesía vale 0, por precio o por descuento completo', () => {
      expect(value(2, { unit_price: '0', total_price: '0' })).toBe(0);
      expect(value(2, { discount_amount: '42000' })).toBe(0);
    });

    it('lo cancelado no lleva valor y nunca pasa de lo que quedó en la orden', () => {
      expect(value(2, {}, 'cancelled')).toBeUndefined();
      expect(value(2, { cancelled_at: new Date() })).toBeUndefined();
      expect(value(3)).toBe(42000);
    });

    it('viaja en la comanda, no en la hoja de corrección', async () => {
      const items = [item(1, 'pending', { quantity: 2, order_item: line() })];
      const { provider } = build({ mode: 'virtual', ticket: ticketRow({ items }) });
      const normal = await provider.fetchDocumentData(3, 1);
      expect(normal.items[0]).toMatchObject({ total_price: 0, kitchen: { value: 42000 } });
      const correction = await provider.fetchDocumentData(3, '1:correction:1:1');
      expect(correction.items[0].kitchen?.cancelled).toBeDefined();
      expect(correction.items[0].kitchen?.value).toBeUndefined();
    });
  });

  it('QUI-1443: una opción con recargo lleva su grupo; solo un adicional dice «Agregado»', () => {
    const option = (group_name: string, option_name: string, price_delta: number) => ({ group_name, option_name, price_delta });
    const lines = kitchenItemLines(
      {
        order_item: {
          order_item_options: [
            option('Proteína', 'Camarón', 8000),
            option('Tamaño', 'Grande', 3000),
            option('Adiciones', 'Huevo', 2000),
            option('', 'Tocineta', 2000),
          ],
        },
      },
      ['SIN cebolla'],
    );
    expect(lines).toEqual(['Proteína: Camarón', 'Tamaño: Grande', 'Agregado: Huevo', 'Agregado: Tocineta', 'SIN cebolla']);
  });

  it('composer: el HTML de la comanda contiene "SIN " y "PARA LLEVAR"', async () => {
    const { provider } = build({
      ticket: ticketRow({
        items: [
          item(1, 'pending', {
            order_item: { is_takeaway: true },
            exclusions: [{ component_product: { id: 1, name: 'cebolla' } }],
          }),
        ],
      }),
    });
    const data = await provider.fetchDocumentData(3, 1);
    const composer = new PrintLayoutComposerService({
      escapeHtml: (v: any) => String(v ?? ''),
    } as any);
    const definition: any = {
      paper: { format: 'thermal_80', width_mm: 80, is_roll: true, margin_mm: 1.5 },
      columns: [
        { id: 'c1', key: 'product_name', label: 'Plato', enabled: true, width_percent: 100, align: 'left' },
      ],
    };
    const itemsHtml = (composer as any).renderItemsTableSection({}, definition, data, 'dummy');
    expect(itemsHtml).toContain('SIN cebolla');
    expect(itemsHtml).toContain('PARA LLEVAR');

    const infoHtml = (composer as any).renderTableInfoSection({ id: 'sec_table' }, data, 'dummy');
    expect(infoHtml).toContain('Orden #');
    expect(infoHtml).toContain('Comanda #');
    const notesHtml = (composer as any).renderNotesSection({ id: 'sec_notes' }, data, 'dummy');
    expect(notesHtml).toContain('Nota de la orden');
    expect(notesHtml).toContain('Alergia a nueces');
  });

  describe('QUI-1525: quién creó el pedido', () => {
    const creator = (over: any = {}) => ({
      id: 21,
      first_name: 'Carlos',
      last_name: 'Ruiz',
      user_roles: [{ store_id: 3, roles: { name: 'cashier' } }],
      ...over,
    });
    const counter = (users_orders_created_by: any) =>
      ticketRow({
        table_id: null,
        table: null,
        order: orderRow({ delivery_type: 'direct_delivery', users_orders_created_by }),
      });

    it.each(['virtual', 'hybrid', 'physical'])(
      '%s: un pedido sin mesa imprime nombre y apellido de quien lo creó',
      async (mode) => {
        const { provider, prisma } = build({ mode, ticket: counter(creator()) });
        const data = await provider.fetchDocumentData(3, 1);
        const { select } = prisma.kitchen_tickets.findFirst.mock.calls[0][0].include.order;
        expect(select.users_orders_created_by.select).toMatchObject({
          first_name: true, last_name: true, user_roles: expect.anything(),
        });
        expect(data.document.waiter_name).toBe('Carlos Ruiz');
        expect(data.kitchen?.waiter).toBe('Carlos Ruiz');
      },
    );

    it('en mesa sigue mandando quien la abrió', async () => {
      const { provider } = build({
        ticket: ticketRow({ order: orderRow({ users_orders_created_by: creator() }) }),
        session: { id: 55, table: { id: 7, name: '4' }, opener: { first_name: 'Luis', last_name: 'Gómez' } },
      });
      const data = await provider.fetchDocumentData(3, 1);
      expect(data.document.waiter_name).toBe('Luis Gómez');
      expect(data.kitchen?.waiter).toBe('Luis');
    });

    it.each([
      ['sin creador', null],
      ['creador sin nombre', creator({ first_name: null, last_name: ' ' })],
      ['el creador es el cliente', creator({ user_roles: [{ store_id: 3, roles: { name: 'customer' } }] })],
    ])('%s: no imprime nada', async (_case, by) => {
      const { provider } = build({ ticket: counter(by) });
      const data = await provider.fetchDocumentData(3, 1);
      expect(data.document.waiter_name).toBe('');
      expect(data.kitchen?.waiter).toBe('');
    });
  });

  describe('nota informal de la mesa (QUI-898)', () => {
    const session = (informal_notes: string | null) => ({
      id: 55,
      table: { id: 7, name: '4', zone: 'Salón' },
      opener: { first_name: 'Luis', last_name: 'Gómez' },
      informal_notes,
    });
    const composer = () =>
      new PrintLayoutComposerService({ escapeHtml: (v: any) => String(v ?? '') } as any);

    it('la comanda lleva la nota de la mesa recortada, aparte de la nota de la orden', async () => {
      const { provider } = build({ session: session('  Cumpleaños: sacar el postre con vela  ') });
      const data = await provider.fetchDocumentData(3, 1);
      expect(data.document.table_note).toBe('Cumpleaños: sacar el postre con vela');
      expect(data.document.notes).toBe('Alergia a nueces');

      const html = (composer() as any).renderNotesSection({ id: 'sec_notes' }, data, 'dummy');
      expect(html).toContain('Nota de la orden');
      expect(html).toContain('Nota de la mesa');
      expect(html).toContain('Cumpleaños: sacar el postre con vela');
    });

    it('sin nota de la orden, el bloque de notas igual imprime la nota de la mesa', async () => {
      const { provider } = build({
        ticket: ticketRow({ order: orderRow({ notes: null }) }),
        session: session('Mesa de la ventana'),
      });
      const data = await provider.fetchDocumentData(3, 1);
      const html = (composer() as any).renderNotesSection({ id: 'sec_notes' }, data, 'dummy');
      expect(html).not.toContain('Nota de la orden');
      expect(html).toContain('Nota de la mesa');
      expect(html).toContain('Mesa de la ventana');
    });

    it('nota vacía o solo espacios: sin campo ni bloque residual', async () => {
      const { provider } = build({
        ticket: ticketRow({ order: orderRow({ notes: null }) }),
        session: session('   '),
      });
      const data = await provider.fetchDocumentData(3, 1);
      expect(data.document.table_note).toBeUndefined();
      const html = (composer() as any).renderNotesSection({ id: 'sec_notes' }, data, 'dummy');
      expect(html).toBe('');
    });

    it('un documento que no es comanda nunca imprime la nota de la mesa', () => {
      const html = (composer() as any).renderNotesSection(
        { id: 'sec_notes' },
        { document: { notes: 'Gracias', table_note: 'interna' } },
        'dummy',
      );
      expect(html).toContain('Gracias');
      expect(html).not.toContain('Nota de la mesa');
      expect(html).not.toContain('interna');
    });
  });

  describe('QUI-1507: lo que no se prepara, en cocina física', () => {
    const soda = (over: any = {}) => ({
      id: 50, product_id: 500, product_variant_id: null, quantity: 2, notes: 'Bien fría',
      cancelled_at: null, delivered_at: null, product_variants: { name: 'Manzana' },
      products: { id: 500, name: 'Gaseosa', sku: null, product_type: 'physical', paper_delivery: true, kds_id: 12 },
      unit_price: 3000, total_price: 6000, tax_amount_item: 0, discount_amount: 0, order_item_taxes: [],
      ...over,
    });
    const fire = (ticket: number, quantity: number, id = 50) => ({
      event_type: 'kitchen_fired', order_item_id: null, created_at: new Date(),
      payload: {
        ticket_ids: [ticket],
        paper_items: [{ order_item_id: id, product_id: 500, product_variant_id: null, quantity }],
      },
    });
    const paper = (opts: { lines?: any[]; events?: any[]; mode?: string; ticket?: any; kitchen?: string } = {}) => {
      const kitchen_mode = opts.kitchen ?? 'physical';
      const built = build({ mode: kitchen_mode as any, ticket: opts.ticket });
      const settings = { restaurant: { kitchen_mode, paper_delivery_mode: opts.mode ?? 'selected' } };
      Object.assign(built.prisma, {
        store_settings: { findFirst: jest.fn().mockResolvedValue({ settings }) },
        stores: { findFirst: jest.fn().mockResolvedValue({ industries: ['restaurant'] }) },
        orders: { findFirst: jest.fn().mockResolvedValue({ state: 'processing', table_sessions: [] }) },
        order_items: { findMany: jest.fn().mockResolvedValue(opts.lines ?? [soda()]) },
        order_events: { findMany: jest.fn().mockResolvedValue(opts.events ?? [fire(1, 2)]) },
      });
      return built;
    };
    const names = (data: any) => data.items.map((i: any) => [i.quantity, i.product_name]);

    it('sale al final, con cantidad, variante, nota y valor', async () => {
      const data = await paper().provider.fetchDocumentData(3, '1:round');
      expect(names(data)).toEqual([[1, 'Plato 1'], [2, 'Gaseosa']]);
      expect(data.items[1]).toMatchObject({
        variant_attributes: 'Manzana', notes: 'Bien fría', modifiers: ['Para entregar'],
        kitchen: { to_deliver: true, lines: ['Manzana'], value: 6000 },
      });
    });

    it('con «No» la hoja es la de siempre', async () => {
      const { provider, prisma } = paper({ mode: 'off' });
      expect(names(await provider.fetchDocumentData(3, '1:round'))).toEqual([[1, 'Plato 1']]);
      expect(prisma.order_items.findMany).not.toHaveBeenCalled();
    });

    it('la hoja de un envío solo lleva lo suyo; la completa junta lo que falta por entregar', async () => {
      const events = [fire(1, 2), fire(2, 1, 51), fire(2, 1, 52)];
      const lines = [soda(), soda({ id: 51, quantity: 1 }), soda({ id: 52, quantity: 1, delivered_at: new Date() })];
      const round = await paper({ events, lines }).provider.fetchDocumentData(3, '1:round');
      expect(names(round)).toEqual([[1, 'Plato 1'], [2, 'Gaseosa']]);
      const full = await paper({ events, lines }).provider.fetchDocumentData(3, 1);
      expect(names(full)).toEqual([[1, 'Plato 1'], [1, 'Plato 3'], [2, 'Gaseosa'], [1, 'Gaseosa']]);
    });

    it('un pedido de solo bebidas también tiene hoja', async () => {
      const data = await paper({ ticket: ticketRow({ status: 'delivered', items: [] }) })
        .provider.fetchDocumentData(3, '1:round');
      expect(names(data)).toEqual([[2, 'Gaseosa']]);
    });

    it('cancelado antes de imprimir no sale; si ya salió, va en la hoja «Cancelado»', async () => {
      const lines = [soda({ cancelled_at: new Date() })];
      const { provider, prisma } = paper({ lines });
      expect(names(await provider.fetchDocumentData(3, '1:round'))).toEqual([[1, 'Plato 1']]);
      prisma.kitchen_print_tasks = { findFirst: jest.fn().mockResolvedValue({ item_ids: [-50] }) };
      const sheet = await provider.fetchDocumentData(3, '1:cancelled:-50');
      expect(names(sheet)).toEqual([[2, 'Gaseosa']]);
      expect(sheet.kitchen).toMatchObject({ mark: 'CANCELADO' });
    });

    it('la corrección cuenta la bebida aunque su último envío se haya quitado entero', async () => {
      const lines = [soda({ quantity: 1 })];
      const data = await paper({ lines, events: [fire(2, 1), fire(1, 2)] })
        .provider.fetchDocumentData(3, '1:correction:-50:2:3');
      expect(data.items).toMatchObject([
        { product_name: 'Gaseosa', quantity: 1, kitchen: { cancelled: { units: 2, before: 3, left: 1 } } },
      ]);
    });

    describe('QUI-1518: cocina híbrida', () => {
      const withDelivery = () => {
        const base = ticketRow();
        const [dish] = base.items;
        const water = {
          ...dish, id: 99, order_item_id: 60, product_id: 600, is_delivery_only: true,
          product: { ...dish.product, id: 600, name: 'Agua' },
          order_item: { ...dish.order_item, id: 60 },
        };
        return ticketRow({ items: [dish, water] });
      };

      it('lo «Por entregar» del KDS no sale en la comanda; lo elegido para el papel sí', async () => {
        const both = await paper({ kitchen: 'hybrid', ticket: withDelivery() })
          .provider.fetchDocumentData(3, '1:round');
        expect(names(both)).toEqual([[1, 'Plato 1'], [2, 'Gaseosa']]);
        const off = await paper({ kitchen: 'hybrid', mode: 'off', ticket: withDelivery() })
          .provider.fetchDocumentData(3, '1:round');
        expect(names(off)).toEqual([[1, 'Plato 1']]);
      });

      it('la comanda de otra estación no repite lo que ya salió en esta', async () => {
        const data = await paper({ kitchen: 'hybrid', events: [fire(2, 2)] }).provider.fetchDocumentData(3, 1);
        // Los platos de su ticket, también el ya entregado; la gaseosa salió en la otra.
        expect(names(data)).toEqual([[1, 'Plato 1'], [1, 'Plato 2']]);
      });

      it('la corrección de una nota lleva lo del papel una vez; la de la orden, ningún plato', async () => {
        const detail = (payload: any) => {
          const row = { ...withDelivery().items[1], order_item_id: 50 };
          const built = paper({ kitchen: 'hybrid', ticket: ticketRow({ items: [row] }) });
          built.prisma.order_events.findFirst = jest.fn().mockResolvedValue({ payload, created_at: new Date() });
          return built.provider.fetchDocumentData(3, '1:correction:details:7');
        };
        const note = { before: null, after: 'Bien fría' };
        expect(names(await detail({ lines: [{ order_item_id: 50, note }] }))).toEqual([[2, 'Gaseosa']]);
        expect(names(await detail({ lines: [], order_note: note }))).toEqual([]);
      });
    });

    it('cancelar una parte dice cuántas quedan', async () => {
      const data = await paper({ lines: [soda({ quantity: 1 })] })
        .provider.fetchDocumentData(3, '1:correction:-50:1:2');
      expect(data.items).toMatchObject([
        { product_name: 'Gaseosa', quantity: 1, kitchen: { cancelled: { units: 1, before: 2, left: 1 } } },
      ]);
    });
  });

  describe('QUI-1512: cambió una nota o «Para llevar»', () => {
    const EVENT_AT = new Date('2026-10-07T16:00:00Z');
    const noted = (id: number, notes: string | null, over: any = {}) =>
      item(id, 'in_preparation', {
        order_item_id: id, notes: 'nota vieja', order_item: { is_takeaway: true, notes, quantity: 1 }, ...over,
      });
    const detail = (payload: any, opts: { mode?: string; siblings?: any[] } = {}) => {
      const ticket = ticketRow({ kds_id: 11, items: [noted(1, 'sin sal'), noted(2, null)] });
      const built = build({ mode: opts.mode ?? 'hybrid', ticket, siblings: opts.siblings ?? [ticket] });
      built.prisma.order_events = {
        findFirst: jest.fn().mockResolvedValue(payload && { payload, created_at: EVENT_AT }),
        findMany: jest.fn().mockResolvedValue([]),
      };
      built.prisma.stores = { findFirst: jest.fn().mockResolvedValue({ industries: ['restaurant'] }) };
      built.prisma.kds = { findFirst: jest.fn().mockResolvedValue({ name: 'Barra', code: 'bar' }) };
      return built;
    };
    const change = { order_item_id: 1, note: { before: 'con sal', after: 'sin sal' } };

    it.each(['hybrid', 'physical'])('%s: solo el plato que cambió, con el antes y el ahora', async (mode) => {
      const data = await detail({ lines: [change] }, { mode })
        .provider.fetchDocumentData(3, '1:correction:details:7');
      expect(data.items).toHaveLength(1);
      expect(data.items[0]).toMatchObject({
        product_name: 'Plato 1',
        modifiers: ['CORRECCIÓN: Nota antes: con sal', 'CORRECCIÓN: Nota ahora: sin sal'],
        packaging_label: 'PARA LLEVAR',
        kitchen: { changes: ['Nota antes: con sal', 'Nota ahora: sin sal'] },
      });
      expect(data.items[0].notes).toBeUndefined();
      expect(data.kitchen).toMatchObject({ mark: 'CORRECCIÓN' });
      expect(data.document.notes).toMatch(/^COMANDA DE CORRECCIÓN/);
    });

    it('física: un plato enviado dos veces sale una vez y cada área recibe lo suyo', async () => {
      const bar = { product: { id: 20, name: 'Limonada', kds_id: 12 } };
      const siblings = [
        ticketRow({ items: [noted(1, 'sin sal'), noted(1, 'sin sal')] }),
        ticketRow({ id: 2, items: [noted(2, null, bar)] }),
      ];
      const payload = { lines: [change, { order_item_id: 2, takeaway: { before: false, after: true } }] };
      const all = await detail(payload, { mode: 'physical', siblings })
        .provider.fetchDocumentData(3, '1:correction:details:7');
      expect(all.items.map((i) => [i.quantity, i.product_name])).toEqual([[1, 'Plato 1'], [1, 'Limonada']]);
      const barra = await detail(payload, { mode: 'physical', siblings })
        .provider.fetchDocumentData(3, '1:correction:details:7:12');
      expect(barra.items.map((i) => i.product_name)).toEqual(['Limonada']);
      expect(barra.items[0].packaging_label).toBeUndefined();
    });

    it('nota de la orden: la hoja sale aunque ningún plato cambie', async () => {
      const order_note = { before: null, after: 'todo junto' };
      const data = await detail({ lines: [], order_note })
        .provider.fetchDocumentData(3, '1:correction:details:7');
      expect(data.items).toEqual([]);
      expect(data.kitchen).toMatchObject({ mark: 'CORRECCIÓN', order_note });
      expect(data.document.notes).toContain('Nota de la orden ahora: todo junto');
    });

    it('un cambio que no es de esa orden no se imprime', async () => {
      await expect(
        detail(null).provider.fetchDocumentData(3, '1:correction:details:7'),
      ).rejects.toThrow();
    });

    it('al reimprimir la comanda sale la nota vigente', async () => {
      const data = await detail(null).provider.fetchDocumentData(3, 1);
      expect(data.items.map((i) => i.notes)).toEqual(['sin sal', undefined]);
    });
  });
});
