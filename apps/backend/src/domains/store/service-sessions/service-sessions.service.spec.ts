import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { ServiceSessionsService } from './service-sessions.service';
import { OrderFlowService } from '../orders/order-flow/order-flow.service';
import { SessionsService } from '../cash-registers/sessions/sessions.service';
import { rentalBlocksConsumed } from './utils/session-order-lines.util';
import { BusinessHoursService } from '../reservations/business-hours/business-hours.service';
import { ServiceAllocationCoordinator } from '../reservations/service-allocation-coordinator.service';
import { ALLOCATION_OF_OCCUPYING_BOOKING } from '../reservations/booking-occupancy.util';
import { matchesWhere } from '../../../testing/prisma-where-matcher';

// QUI-1192: the fulfillment matrix (QUI-999) is covered by its own specs; here a line has no destination
// (non-restaurant store), so these tests keep checking the station rules only.
jest.mock('../orders/utils/line-destination.loader', () => ({
  resolveLineDestinations: jest.fn((_client: unknown, _storeId: number, items: unknown[]) => Promise.resolve(items.map(() => null))),
}));

/**
 * Paquete estaciones (cierre): the deposits double of these cases predates the deposit paid on the account. Any
 * double without the new reads behaves as a session whose deposit holds nothing on its order (the previous math).
 */
Object.defineProperty(ServiceSessionsService.prototype, 'deposits', {
  configurable: true,
  get(this: { __deposits?: unknown }) {
    return this.__deposits;
  },
  set(this: { __deposits?: unknown }, value: Record<string, unknown> | undefined) {
    if (value && typeof value === 'object') {
      value.onOrderCents ??= jest.fn().mockResolvedValue(0);
      value.onOrderCentsInTx ??= jest.fn().mockResolvedValue(0);
      value.bookingHoldsWalletDepositsInTx ??= jest.fn().mockResolvedValue(false);
      value.moveToOrderInTx ??= jest.fn().mockResolvedValue(undefined);
    }
    this.__deposits = value;
  },
});

const field = (id: number, overrides: Record<string, unknown> = {}) => ({
  id,
  store_id: 1,
  entity_type: 'service_session',
  field_type: 'text',
  label: `Campo ${id}`,
  is_active: true,
  ...overrides,
});

const template = {
  id: 50,
  name: 'Recepción vehículo',
  tabs: [
    {
      sections: [
        {
          items: [
            { metadata_field_id: 1, is_required: true, sort_order: 0, metadata_field: field(1, { label: 'Placa' }) },
            { metadata_field_id: 2, is_required: false, sort_order: 1, metadata_field: field(2, { field_type: 'number', label: 'Kilometraje' }) },
          ],
          child_sections: [
            {
              items: [
                { metadata_field_id: 3, is_required: false, sort_order: 0, metadata_field: field(3, { entity_type: 'customer', label: 'Teléfono alterno' }) },
                { metadata_field_id: 4, is_required: false, sort_order: 1, metadata_field: field(4, { entity_type: 'booking', field_type: 'checkbox' }) },
              ],
            },
          ],
        },
      ],
    },
  ],
  sections: [
    { items: [{ metadata_field_id: 5, is_required: false, sort_order: 0, metadata_field: field(5, { field_type: 'date' }) }] },
  ],
};

describe('ServiceSessionsService — intake (Recolección de datos) y carga masiva', () => {
  let saleClose: { markSaleReadyToCloseInTx: jest.Mock; closeMarkedSale: jest.Mock };
  let service: ServiceSessionsService;
  let templates: { getLinkedTemplateForProduct: jest.Mock; getActiveTemplateById: jest.Mock };
  let prisma: any;
  let notifications: { push: jest.Mock };
  let orderHistory: { record: jest.Mock };
  let stockLevelManager: { reserveStock: jest.Mock; getDefaultLocationForProduct: jest.Mock; releaseReservationQuantity: jest.Mock; releaseReservationsByReference: jest.Mock };
  let stockValidator: { resolveInventoryPolicy: jest.Mock };
  let allocator: { allocateForLine: jest.Mock; absorbShortfall: jest.Mock };
  let shippingTax: { taxRowsForCategory: jest.Mock };

  beforeEach(() => {
    // QUI-1192 r1: the cancel/no-show «already served» guard has its own tests (service-sessions.delivery.spec.ts).
    jest.spyOn(ServiceSessionsService.prototype as any, 'assertNothingServedBeforeVoid').mockResolvedValue(undefined);
    stockLevelManager = {
      reserveStock: jest.fn(),
      getDefaultLocationForProduct: jest.fn().mockResolvedValue(7),
      releaseReservationQuantity: jest.fn().mockResolvedValue(0),
      releaseReservationsByReference: jest.fn(),
    };
    stockValidator = { resolveInventoryPolicy: jest.fn().mockResolvedValue({ allowOversell: false }) };
    allocator = {
      allocateForLine: jest.fn().mockResolvedValue({ slices: [{ location_id: 7, quantity: 1 }], shortfall: 0, available: 1 }),
      absorbShortfall: jest.fn((a: any, loc: number) => [{ location_id: loc, quantity: 1 }]),
    };
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 1, user_id: 9, roles: ['admin'], permissions: ['store:pos:price_override'] } as any);
    templates = {
      getLinkedTemplateForProduct: jest.fn().mockResolvedValue(template),
      getActiveTemplateById: jest.fn().mockResolvedValue(null),
    };
    notifications = { push: jest.fn() };
    shippingTax = { taxRowsForCategory: jest.fn().mockResolvedValue([]) };
    prisma = {
      entity_metadata_values: { findMany: jest.fn().mockResolvedValue([]) },
      service_sessions: { findFirst: jest.fn() },
      service_stations: { findFirst: jest.fn().mockResolvedValue({ intake_template_id: null }) },
      $transaction: jest.fn(),
    };
    orderHistory = { record: jest.fn().mockResolvedValue({ id: 1 }) };
    saleClose = { markSaleReadyToCloseInTx: jest.fn().mockResolvedValue(false), closeMarkedSale: jest.fn().mockResolvedValue(undefined) };
    service = new ServiceSessionsService(
      prisma,
      notifications as any,
      { getStoreCurrency: jest.fn().mockResolvedValue('USD') } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      templates as any,
      stockLevelManager as any,
      stockValidator as any,
      allocator as any,
      shippingTax as any,
      { announceReceived: jest.fn() } as any,
      saleClose as any,
      { emit: jest.fn() } as any,
      {} as any,
      { send: jest.fn().mockResolvedValue(null) } as any,
      orderHistory as any,
    );
  });

  afterEach(() => jest.restoreAllMocks());

  const prepare = (values: unknown, enforceRequired = true, customerId: number | null = null) =>
    (service as any).prepareIntake(10, 3, values, { enforceRequired, customerId, bookingId: null });

  it('usa el formulario de la estación antes que el del servicio', async () => {
    const stationTemplate = { ...template, id: 77 };
    prisma.service_stations.findFirst.mockResolvedValueOnce({ intake_template_id: 77 });
    templates.getActiveTemplateById.mockResolvedValueOnce(stationTemplate);
    await expect(prepare([], false)).resolves.toMatchObject({ templateId: 77 });
    expect(prisma.service_stations.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 3, store_id: 1 } }));
    expect(templates.getLinkedTemplateForProduct).not.toHaveBeenCalled();
  });

  it('si la estación no tiene formulario, usa el del servicio', async () => {
    await expect(prepare([], false)).resolves.toMatchObject({ templateId: 50 });
    expect(templates.getLinkedTemplateForProduct).toHaveBeenCalledWith(10);
  });

  it('rechaza field_ids que no pertenecen a la plantilla vinculada', async () => {
    await expect(prepare([{ field_id: 1, value: 'ABC123' }, { field_id: 999, value: 'x' }])).rejects.toMatchObject({
      response: expect.objectContaining({ error_code: 'STATION_013' }),
    });
  });

  it('exige los items obligatorios en walk-in, nombrando el campo', async () => {
    await expect(prepare([{ field_id: 2, value: 12 }])).rejects.toMatchObject({
      response: expect.objectContaining({ error_code: 'STATION_007', message: expect.stringContaining('"Placa"') }),
    });
  });

  it('no exige obligatorios cuando la atención viene de una reserva', async () => {
    await expect(prepare([], false)).resolves.toMatchObject({ templateId: 50, entries: [] });
  });

  it('rechaza intake_values si el servicio no tiene plantilla vinculada', async () => {
    templates.getLinkedTemplateForProduct.mockResolvedValueOnce(null);
    await expect(prepare([{ field_id: 1, value: 'x' }])).rejects.toMatchObject({
      response: expect.objectContaining({ error_code: 'STATION_013' }),
    });
    templates.getLinkedTemplateForProduct.mockResolvedValueOnce(null);
    await expect(prepare(undefined)).resolves.toBeNull();
  });

  it('mapea el valor por field_type y omite vacíos', async () => {
    const result = await prepare([
      { field_id: 1, value: ' ABC123 ' },
      { field_id: 2, value: '45000' },
      { field_id: 3, value: '' },
      { field_id: 4, value: true },
      { field_id: 5, value: '2026-10-21' },
    ]);
    const byId = Object.fromEntries(result.entries.map((e: any) => [e.field.id, e.columns]));
    expect(byId[1]).toEqual({ value_text: 'ABC123', value_number: null, value_date: null, value_bool: null });
    expect(byId[2].value_number).toBe(45000);
    expect(byId[3]).toBeUndefined();
    expect(byId[4].value_bool).toBe(true);
    expect(byId[5].value_date.toISOString()).toBe('2026-10-21T00:00:00.000Z');
  });

  it('rechaza un número inválido', async () => {
    await expect(prepare([{ field_id: 1, value: 'A' }, { field_id: 2, value: 'abc' }])).rejects.toMatchObject({
      response: expect.objectContaining({ error_code: 'STATION_013' }),
    });
  });

  it('persiste cada respuesta en su entidad (service_session / customer) y salta las que no tienen entidad', async () => {
    const intake = await prepare([
      { field_id: 1, value: 'ABC123' },
      { field_id: 3, value: '3001234567' },
      { field_id: 4, value: true },
    ]);
    const tx = { entity_metadata_values: { upsert: jest.fn() } };
    await (service as any).persistIntake(tx, 1, intake, { service_session_id: 77, customer_id: 33, booking_id: null, order_id: 88 });
    const calls = tx.entity_metadata_values.upsert.mock.calls.map(([args]: any) => args.create);
    expect(calls).toEqual([
      expect.objectContaining({ store_id: 1, field_id: 1, entity_type: 'service_session', entity_id: 77, value_text: 'ABC123' }),
      expect.objectContaining({ store_id: 1, field_id: 3, entity_type: 'customer', entity_id: 33, value_text: '3001234567' }),
    ]);
  });

  it('getIntakePrefill devuelve solo los valores de campos customer de la plantilla', async () => {
    prisma.entity_metadata_values.findMany.mockResolvedValueOnce([
      { field_id: 3, entity_type: 'customer', value_text: '3001234567', value_number: null, value_date: null, value_bool: null, value_json: null },
    ]);
    await expect(service.getIntakePrefill(10, 33)).resolves.toEqual({ values: [{ field_id: 3, value: '3001234567' }] });
    expect(prisma.entity_metadata_values.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ store_id: 1, entity_type: 'customer', entity_id: 33, field_id: { in: [3] } }),
    }));
  });

  it('addItemsBulk carga todas las líneas en una sola transacción y emite un solo evento', async () => {
    prisma.service_sessions.findFirst.mockResolvedValue({ id: 77, status: 'open', order_id: null });
    let createdItems = 0;
    const tx = {
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      products: {
        findFirst: jest.fn(({ where }: any) => Promise.resolve({ id: where.id, name: `P${where.id}`, base_price: 1000, product_type: 'service', track_inventory: false, allow_pos_price_override: true })),
      },
      orders: { create: jest.fn().mockResolvedValue({ id: 88 }), update: jest.fn(), findUnique: jest.fn().mockResolvedValue({ total_paid: 0 }) },
      product_variants: { count: jest.fn().mockResolvedValue(0) },
      service_sessions: { updateMany: jest.fn(), findFirst: jest.fn().mockResolvedValue({ status: 'open' }) },
      // Producto 2 lleva IVA 19 % sumado encima; el 1 no tiene impuesto.
      product_tax_assignments: {
        findMany: jest.fn(({ where }: any) => Promise.resolve(where.product_id.in.includes(2)
          ? [{ product_id: 2, is_inclusive: false, tax_categories: { tax_type: 'iva', tax_rates: [{ id: 5, name: 'IVA 19%', rate: 0.19 }] } }]
          : [])),
      },
      order_items: {
        create: jest.fn(({ data }: any) => Promise.resolve({ id: ++createdItems, ...data })),
        findMany: jest.fn().mockResolvedValue([
          { total_price: 2000, tax_amount_item: 0, quantity: 2, weight: null, price_unit_quantity: null, order_item_taxes: [] },
          { total_price: 1500, tax_amount_item: 285, quantity: 1, weight: null, price_unit_quantity: null, order_item_taxes: [{ tax_amount: 285 }] },
        ]),
      },
      order_events: { findMany: jest.fn().mockResolvedValue([]) },
      service_progress_events: { create: jest.fn() },
    };
    prisma.$transaction.mockImplementation((fn: any) => fn({ $queryRaw: jest.fn().mockResolvedValue([{ id: 88, state: 'draft' }]), ...tx }));

    const result = await service.addItemsBulk(77, [
      { product_id: 1, quantity: 2 },
      { product_id: 2, quantity: 1, unit_price: 1500 },
    ]);

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.orders.create).toHaveBeenCalledTimes(1);
    expect(tx.orders.create.mock.calls[0][0].data.currency).toBe('USD');
    expect(tx.order_items.create).toHaveBeenCalledTimes(2);
    const taxed = tx.order_items.create.mock.calls[1][0].data;
    expect(Number(taxed.unit_price)).toBe(1500);
    expect(Number(taxed.total_price)).toBe(1500);
    expect(Number(taxed.tax_amount_item)).toBe(285);
    expect(Number(taxed.final_unit_price)).toBe(1785);
    expect(taxed.order_item_taxes.create[0]).toMatchObject({ tax_rate_id: 5, tax_type: 'iva', is_inclusive: false, tax_amount: 285 });
    expect(tx.order_items.create.mock.calls[0][0].data.order_item_taxes).toBeUndefined();
    expect(tx.orders.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ subtotal_amount: 3500, tax_amount: 285, grand_total: 3785, remaining_balance: 3785 }),
    }));
    expect(result).toMatchObject({ order_id: 88, grand_total: 3785 });
    expect(result.items).toHaveLength(2);
    expect(notifications.push).toHaveBeenCalledTimes(1);
    expect(notifications.push.mock.calls[0][1].data).toMatchObject({ session_id: 77, event_type: 'item_added', grand_total: 3785 });
  });

  it('QUI-1357: el precio cambiado guarda motivo, persona y precio anterior con impuesto, y deja un evento', async () => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 1, organization_id: 4, user_id: 9, roles: ['cashier'], permissions: ['store:pos:price_override'] } as any);
    prisma.service_sessions.findFirst.mockResolvedValue({ id: 77, status: 'open', order_id: 88 });
    const rows: any[] = [];
    const tx = {
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      products: { findFirst: jest.fn(({ where }: any) => Promise.resolve({ id: where.id, name: `P${where.id}`, base_price: 100000, product_type: 'service', track_inventory: false, allow_pos_price_override: true })) },
      product_variants: { count: jest.fn().mockResolvedValue(0) },
      orders: { update: jest.fn(), findUnique: jest.fn().mockResolvedValue({ total_paid: 0 }) },
      product_tax_assignments: {
        findMany: jest.fn().mockResolvedValue([{ product_id: 2, is_inclusive: false, tax_categories: { tax_type: 'iva', tax_rates: [{ id: 5, name: 'IVA 19%', rate: 0.19 }] } }]),
      },
      order_items: {
        create: jest.fn(({ data }: any) => { const row = { id: rows.length + 1, ...data, order_item_taxes: [] }; rows.push(row); return Promise.resolve(row); }),
        findMany: jest.fn(() => Promise.resolve(rows)),
      },
      order_events: { findMany: jest.fn().mockResolvedValue([]) },
      service_progress_events: { create: jest.fn() },
    };
    prisma.$transaction.mockImplementation((fn: any) => fn({ $queryRaw: jest.fn().mockResolvedValue([{ id: 88, state: 'draft' }]), service_sessions: prisma.service_sessions, ...tx }));

    await service.addItemsBulk(77, [
      { product_id: 2, quantity: 1, unit_price: 90000, price_override_reason: ' Cliente frecuente ' },
      // Mismo precio publicado: no hubo cambio, el motivo no se guarda.
      { product_id: 2, quantity: 1, unit_price: 100000, price_override_reason: 'Sobra' },
    ]);

    const [changed, same] = tx.order_items.create.mock.calls.map(([args]: any) => args.data);
    expect(changed).toMatchObject({ is_price_overridden: true, price_override_reason: 'Cliente frecuente', price_overridden_by_user_id: 9 });
    expect(Number(changed.final_unit_price)).toBe(107100);
    expect(Number(changed.catalog_unit_price)).toBe(100000);
    expect(Number(changed.catalog_final_price)).toBe(119000);
    expect(same.is_price_overridden).toBe(false);
    expect(same.price_override_reason).toBeUndefined();
    expect(orderHistory.record).toHaveBeenCalledTimes(1);
    expect(orderHistory.record.mock.calls[0][1]).toMatchObject({
      orderId: 88, storeId: 1, organizationId: 4, type: 'item_price_overridden', actorUserId: 9, amount: 107100,
      payload: { origin: 'service_station', previous_price: 119000, charged_price: 107100, reason: 'Cliente frecuente' },
    });
  });

  it('IVA incluido: el precio publicado se mantiene y se despeja la base', async () => {
    prisma.service_sessions.findFirst.mockResolvedValue({ id: 77, status: 'open', order_id: 88 });
    const tx = {
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      products: { findFirst: jest.fn().mockResolvedValue({ id: 3, name: 'Cambio de aceite', base_price: 119000, product_type: 'service', track_inventory: false }) },
      product_variants: { count: jest.fn().mockResolvedValue(0) },
      orders: { update: jest.fn(), findUnique: jest.fn().mockResolvedValue({ total_paid: 0 }) },
      product_tax_assignments: {
        findMany: jest.fn().mockResolvedValue([{ product_id: 3, is_inclusive: true, tax_categories: { tax_type: 'iva', tax_rates: [{ id: 5, name: 'IVA 19%', rate: 0.19 }] } }]),
      },
      order_items: { create: jest.fn(({ data }: any) => Promise.resolve({ id: 1, ...data })), findMany: jest.fn().mockResolvedValue([]) },
      service_progress_events: { create: jest.fn() },
    };
    prisma.$transaction.mockImplementation((fn: any) => fn({ $queryRaw: jest.fn().mockResolvedValue([{ id: 88, state: 'draft' }]), service_sessions: prisma.service_sessions, ...tx }));
    await service.addItemsBulk(77, [{ product_id: 3, quantity: 1 }]);
    const line = tx.order_items.create.mock.calls[0][0].data;
    expect(Number(line.final_unit_price)).toBe(119000);
    expect(Number(line.unit_price)).toBe(100000);
    expect(Number(line.tax_amount_item)).toBe(19000);
  });

  it('QUI-1170: la nota de la línea viaja a order_items.notes; sin nota queda null', async () => {
    prisma.service_sessions.findFirst.mockResolvedValue({ id: 77, status: 'open', order_id: 88 });
    const tx = {
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      products: { findFirst: jest.fn().mockResolvedValue({ id: 3, name: 'Lavado', base_price: 20000, product_type: 'service', track_inventory: false }) },
      product_variants: { count: jest.fn().mockResolvedValue(0) },
      orders: { update: jest.fn(), findUnique: jest.fn().mockResolvedValue({ total_paid: 0 }) },
      product_tax_assignments: { findMany: jest.fn().mockResolvedValue([]) },
      order_items: { create: jest.fn(({ data }: any) => Promise.resolve({ id: 1, ...data })), findMany: jest.fn().mockResolvedValue([]) },
      service_progress_events: { create: jest.fn() },
    };
    prisma.$transaction.mockImplementation((fn: any) => fn({ $queryRaw: jest.fn().mockResolvedValue([{ id: 88, state: 'draft' }]), service_sessions: prisma.service_sessions, ...tx }));
    await service.addItemsBulk(77, [
      { product_id: 3, quantity: 1, notes: '  Sin cera  ' },
      { product_id: 3, quantity: 1 },
    ]);
    expect(tx.order_items.create.mock.calls[0][0].data.notes).toBe('Sin cera');
    expect(tx.order_items.create.mock.calls[1][0].data.notes).toBeNull();
  });

  it('addItemsBulk revierte todo si un producto no existe', async () => {
    prisma.service_sessions.findFirst.mockResolvedValue({ id: 77, status: 'open', order_id: 88 });
    const tx = { products: { findFirst: jest.fn().mockResolvedValue(null) } };
    prisma.$transaction.mockImplementation((fn: any) => fn({ $queryRaw: jest.fn().mockResolvedValue([{ id: 88, state: 'draft' }]), service_sessions: prisma.service_sessions, ...tx }));
    await expect(service.addItemsBulk(77, [{ product_id: 1 }])).rejects.toMatchObject({
      response: expect.objectContaining({ error_code: 'PROD_FIND_001' }),
    });
    expect(notifications.push).not.toHaveBeenCalled();
  });

  it('rechaza un cliente que no pertenece a la tienda al abrir un walk-in', async () => {
    prisma.service_stations.findFirst.mockResolvedValue({ id: 3, intake_template_id: null });
    prisma.products = { findFirst: jest.fn().mockResolvedValue({ id: 10, product_type: 'service', state: 'active' }) };
    prisma.service_station_services = { findFirst: jest.fn().mockResolvedValue({ id: 1 }) };
    prisma.users = { findFirst: jest.fn().mockResolvedValue(null) };
    await expect(service.open({ station_id: 3, product_id: 10, customer_id: 999 } as any)).rejects.toMatchObject({
      response: expect.objectContaining({ error_code: 'CUST_FIND_001' }),
    });
    expect(prisma.users.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 999, store_users: { some: { store_id: 1 } } } }),
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it.each([
    ['no asignado a la estación', null, 'active'],
    ['inactivo en el catálogo', { id: 1 }, 'inactive'],
  ])('rechaza abrir un walk-in con un servicio %s', async (_label, link, state) => {
    prisma.service_stations.findFirst.mockResolvedValue({ id: 3 });
    prisma.products = { findFirst: jest.fn().mockResolvedValue({ id: 10, product_type: 'service', state }) };
    prisma.service_station_services = { findFirst: jest.fn().mockResolvedValue(link) };
    await expect(service.open({ station_id: 3, product_id: 10 } as any)).rejects.toMatchObject({
      response: expect.objectContaining({ error_code: 'STATION_001' }),
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('rechaza un walk-in con un técnico que no está asignado a la estación', async () => {
    prisma.service_stations.findFirst.mockResolvedValue({ id: 3 });
    prisma.products = { findFirst: jest.fn().mockResolvedValue({ id: 10, product_type: 'service', state: 'active' }) };
    prisma.service_station_services = { findFirst: jest.fn().mockResolvedValue({ id: 1 }) };
    prisma.service_providers = { findFirst: jest.fn().mockResolvedValue({ id: 7 }) };
    prisma.service_station_providers = { findFirst: jest.fn().mockResolvedValue(null) };
    templates.getLinkedTemplateForProduct.mockResolvedValue(null); // sin formulario: aísla la regla del técnico
    await expect(service.open({ station_id: 3, product_id: 10, provider_id: 7 } as any)).rejects.toMatchObject({
      response: expect.objectContaining({ error_code: 'STATION_001', message: expect.stringContaining('no está asignado') }),
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('QUI-1167 P2-5: una sesión sin servicio (product_id null) agrega consumos a su orden', async () => {
    prisma.service_sessions.findFirst.mockResolvedValue({ id: 77, status: 'open', order_id: 88, product_id: null, station_id: 3 });
    const tx = {
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      products: { findFirst: jest.fn().mockResolvedValue({ id: 3, name: 'Botella', base_price: 50000, product_type: 'physical', track_inventory: false }) },
      product_variants: { count: jest.fn().mockResolvedValue(0) },
      orders: { update: jest.fn(), findUnique: jest.fn().mockResolvedValue({ total_paid: 0 }) },
      product_tax_assignments: { findMany: jest.fn().mockResolvedValue([]) },
      order_items: { create: jest.fn(({ data }: any) => Promise.resolve({ id: 1, ...data })), findMany: jest.fn().mockResolvedValue([]) },
      service_progress_events: { create: jest.fn() },
    };
    prisma.$transaction.mockImplementation((fn: any) => fn({ $queryRaw: jest.fn().mockResolvedValue([{ id: 88, state: 'draft' }]), service_sessions: prisma.service_sessions, ...tx }));
    await service.addItemsBulk(77, [{ product_id: 3, quantity: 2 }]);
    expect(tx.order_items.create).toHaveBeenCalledTimes(1);
    expect(tx.order_items.create.mock.calls[0][0].data).toMatchObject({ order_id: 88, product_id: 3, quantity: 2 });
  });

  describe('stock y precio al cargar ítems', () => {
    const buildTx = (product: any) => {
      const tx: any = {
        products: { findFirst: jest.fn().mockResolvedValue({ id: 5, name: 'Aceite', base_price: 1000, product_type: 'physical', track_inventory: true, allow_pos_price_override: false, ...product }) },
        product_variants: { count: jest.fn().mockResolvedValue(0) },
        product_tax_assignments: { findMany: jest.fn().mockResolvedValue([]) },
        order_items: { create: jest.fn(({ data }: any) => Promise.resolve({ id: 1, ...data })) },
        service_progress_events: { create: jest.fn() },
      };
      return tx;
    };
    const add = (tx: any, dto: any) =>
      (service as any).addItemTx(tx, 1, 9, { id: 77, order_id: 88 }, { product_id: 5, quantity: 1, ...dto }, new Date());

    it.each([
      [{ usage_nature: 'supply' }, 'Insumo'],
      [{ usage_nature: 'internal_use' }, 'Uso interno'],
      [{ usage_nature: 'sale', is_ingredient: true, is_sellable: false }, 'Insumo'],
    ])('rechaza con 422 un producto que no se vende (%j) sin reservar ni crear la línea', async (nature, label) => {
      const tx = buildTx(nature);
      await expect(add(tx, {})).rejects.toMatchObject({
        message: `"Aceite" es un producto de ${label} y no se puede vender.`,
        response: expect.objectContaining({ error_code: 'PROD_NATURE_NOT_SELLABLE' }),
      });
      expect(stockLevelManager.reserveStock).not.toHaveBeenCalled();
      expect(tx.order_items.create).not.toHaveBeenCalled();
    });

    it('un producto de Venta que además es ingrediente se carga normal', async () => {
      const tx = buildTx({ usage_nature: 'sale', is_ingredient: true, is_sellable: true });
      await add(tx, {});
      expect(tx.order_items.create).toHaveBeenCalled();
    });

    it('reserva por StockLevelManager en la ubicación vendible, con claim estricto', async () => {
      const tx = buildTx({});
      await add(tx, {});
      expect(allocator.allocateForLine).toHaveBeenCalledWith(1, 5, undefined, 1, [], tx, { orderId: 88 });
      // validate_availability=true y allow_negative_available=false: claim atómico estricto.
      expect(stockLevelManager.reserveStock).toHaveBeenCalledWith(5, undefined, 7, 1, 'order', 88, 9, true, tx, undefined, false, undefined, false);
    });

    it('sin stock suficiente lanza INV_STOCK_INSUFFICIENT_LINES y no crea la línea', async () => {
      allocator.allocateForLine.mockResolvedValue({ slices: [], shortfall: 1, available: 0 });
      const tx = buildTx({});
      await expect(add(tx, {})).rejects.toMatchObject({ response: expect.objectContaining({ error_code: 'INV_STOCK_INSUFFICIENT_LINES' }) });
      expect(stockLevelManager.reserveStock).not.toHaveBeenCalled();
      expect(tx.order_items.create).not.toHaveBeenCalled();
    });

    it('con allow_negative_stock absorbe el faltante en la ubicación por defecto', async () => {
      stockValidator.resolveInventoryPolicy.mockResolvedValue({ allowOversell: true });
      allocator.allocateForLine.mockResolvedValue({ slices: [], shortfall: 1, available: 0 });
      const tx = buildTx({});
      await add(tx, {});
      expect(stockLevelManager.getDefaultLocationForProduct).toHaveBeenCalledWith(5, undefined, tx);
      expect(stockLevelManager.reserveStock).toHaveBeenCalledWith(5, undefined, 7, 1, 'order', 88, 9, false, tx, undefined, false, undefined, true);
    });

    it('un producto sin inventario no toca el stock', async () => {
      const tx = buildTx({ track_inventory: false });
      await add(tx, {});
      expect(allocator.allocateForLine).not.toHaveBeenCalled();
      expect(stockLevelManager.reserveStock).not.toHaveBeenCalled();
    });

    it('rechaza un unit_price distinto al publicado si el producto no permite editar precio', async () => {
      const tx = buildTx({ track_inventory: false });
      await expect(add(tx, { unit_price: 500 })).rejects.toMatchObject({ response: expect.objectContaining({ error_code: 'POS_PRICE_OVERRIDE_NOT_ALLOWED_001' }) });
    });

    it('rechaza con AUTH_PERM_001 un precio editado sin el permiso store:pos:price_override', async () => {
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 1, user_id: 9, roles: ['cashier'], permissions: [] } as any);
      const tx = buildTx({ track_inventory: false, allow_pos_price_override: true });
      await expect(add(tx, { unit_price: 500 })).rejects.toMatchObject({ response: expect.objectContaining({ error_code: 'AUTH_PERM_001' }) });
      expect(tx.order_items.create).not.toHaveBeenCalled();
    });

    it('acepta un precio editado con el permiso y el flag del producto', async () => {
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 1, user_id: 9, roles: ['cashier'], permissions: ['store:pos:price_override'] } as any);
      const tx = buildTx({ track_inventory: false, allow_pos_price_override: true });
      await add(tx, { unit_price: 500 });
      expect(tx.order_items.create.mock.calls[0][0].data.is_price_overridden).toBe(true);
    });

    it('acepta un unit_price igual al publicado aunque el producto no permita override', async () => {
      const tx = buildTx({ track_inventory: false });
      await add(tx, { unit_price: 1000 });
      expect(tx.order_items.create.mock.calls[0][0].data.is_price_overridden).toBe(false);
    });
  });

  describe('prepareCharge', () => {
    const setup = (budget: any) => {
      jest.spyOn(service, 'findOne').mockResolvedValue({ id: 77, order_id: 88 } as any);
      const tx = {
        orders: {
          findFirst: jest.fn().mockResolvedValue({ grand_total: 119000, tip_amount: 0, currency: 'COP' }),
          findUnique: jest.fn().mockResolvedValue({ total_paid: 0 }),
          update: jest.fn().mockResolvedValue({ store_id: 1, service_session_id: 77 }),
        },
        order_items: { findMany: jest.fn().mockResolvedValue([]) },
        service_budgets: { findFirst: jest.fn().mockResolvedValue(budget), create: jest.fn() },
        service_stations: { findFirst: jest.fn().mockResolvedValue(null) },
        service_allocations: { findFirst: jest.fn().mockResolvedValue(null) },
      };
      prisma.$transaction.mockImplementation((fn: any) => fn({ $queryRaw: jest.fn().mockResolvedValue([{ id: 88, state: 'draft' }]), service_sessions: prisma.service_sessions, ...tx }));
      return tx;
    };

    it('sin presupuesto pactado crea el base con el total de la cuenta', async () => {
      const tx = setup(null);
      await expect(service.prepareCharge(77)).resolves.toEqual({ order_id: 88, deposit_covers_all: false });
      expect(tx.service_budgets.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ session_id: 77, version: 1, currency: 'COP', approved_at: null, is_system: true }),
      });
      expect(Number(tx.service_budgets.create.mock.calls[0][0].data.amount)).toBe(119000);
    });

    it('no sube un presupuesto del cliente que no cubre el total', async () => {
      const tx = setup({ amount: 100000, currency: 'COP' });
      await expect(service.prepareCharge(77)).rejects.toMatchObject({
        response: expect.objectContaining({ error_code: 'SERVICE_BUDGET_001' }),
      });
      expect(tx.service_budgets.create).not.toHaveBeenCalled();
    });

    it('el base del sistema sube con la cuenta: nunca bloquea el cobro', async () => {
      const tx = setup({ amount: 100000, currency: 'COP', version: 1, is_system: true });
      await expect(service.prepareCharge(77)).resolves.toEqual({ order_id: 88, deposit_covers_all: false });
      expect(tx.service_budgets.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ version: 2, is_system: true }),
      });
      expect(Number(tx.service_budgets.create.mock.calls[0][0].data.amount)).toBe(119000);
    });

    it('acepta un presupuesto que cubre el total', async () => {
      const tx = setup({ amount: 150000, currency: 'COP' });
      await expect(service.prepareCharge(77)).resolves.toEqual({ order_id: 88, deposit_covers_all: false });
      expect(tx.service_budgets.create).not.toHaveBeenCalled();
    });

    it('incluye el alquiler por bloque de la estación en el cobro', async () => {
      const tx: any = setup(null);
      jest.spyOn(service, 'findOne').mockResolvedValue({ id: 77, order_id: 88, station_id: 4, opened_at: new Date(Date.now() - 20 * 60_000) } as any);
      tx.service_stations.findFirst.mockResolvedValue({ name: 'Sala 2', rental_block_minutes: 60, rental_block_price: 15000 });
      tx.order_items.findFirst = jest.fn().mockResolvedValue(null);
      tx.order_items.create = jest.fn();
      await expect(service.prepareCharge(77)).resolves.toEqual({ order_id: 88, deposit_covers_all: false });
      expect(tx.order_items.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ order_id: 88, service_session_id: 77, product_name: 'Alquiler Sala 2', quantity: 1, item_type: 'service' }),
      });
    });

    describe('anticipo retenido (QUI-1169)', () => {
      it('r1 P2-1: abrir «Cobrar» solo calcula, no aplica el anticipo ni mueve dinero', async () => {
        setup(null);
        jest.spyOn(service, 'findOne').mockResolvedValue({ id: 77, order_id: 88, deposit: { balance: 200000, settled_at: null } } as any);
        const deposits = { applyToOrderInTx: jest.fn(), balanceOfInTx: jest.fn() };
        (service as any).deposits = deposits;
        const emit = jest.spyOn(service as any, 'emitDepositPaymentReceived');
        await expect(service.prepareCharge(77)).resolves.toEqual({ order_id: 88, deposit_covers_all: false });
        expect(deposits.applyToOrderInTx).not.toHaveBeenCalled();
        expect(emit).not.toHaveBeenCalled();
      });

      it('paquete S4: si el anticipo retenido cubre toda la cuenta, «Cobrar» lo informa (deposit_covers_all) sin mover dinero', async () => {
        setup(null);
        jest.spyOn(service, 'findOne').mockResolvedValue({ id: 77, order_id: 88, booking_id: null, deposit_policy: 'required', settled_at: null } as any);
        const deposits = { applyToOrderInTx: jest.fn(), balanceOf: jest.fn().mockResolvedValue({ balance: 900000 }) };
        (service as any).deposits = deposits;
        (service as any).prisma.orders = { findFirst: jest.fn().mockResolvedValue({ grand_total: "500000.00", payments: [] }) };
        await expect(service.prepareCharge(77)).resolves.toEqual({ order_id: 88, deposit_covers_all: true });
        expect(deposits.applyToOrderInTx).not.toHaveBeenCalled();
      });

      it('P3-1: una atención heredada con orden de alquiler SVC-<id>-R pendiente no ofrece «El anticipo cubre toda la cuenta»', async () => {
        setup(null);
        jest.spyOn(service, 'findOne').mockResolvedValue({ id: 77, order_id: 88, rental_order_id: 89, booking_id: null, deposit_policy: 'required', settled_at: null } as any);
        (service as any).deposits = { applyToOrderInTx: jest.fn(), balanceOf: jest.fn().mockResolvedValue({ balance: 900000 }) };
        const findFirst = jest.fn().mockImplementation(({ where }: any) =>
          Promise.resolve(where.id === 89 ? { grand_total: '80000.00', payments: [] } : { grand_total: '500000.00', payments: [] }));
        (service as any).prisma.orders = { findFirst };
        await expect(service.prepareCharge(77)).resolves.toEqual({ order_id: 88, deposit_covers_all: false });
        expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 89, store_id: expect.any(Number) } }));

        // Once the legacy rental order is paid, the deposit covering the account is offered again.
        findFirst.mockImplementation(({ where }: any) =>
          Promise.resolve(where.id === 89
            ? { grand_total: '80000.00', payments: [{ amount: '80000.00', withheld_amount: 0, state: 'succeeded' }] }
            : { grand_total: '500000.00', payments: [] }));
        await expect(service.prepareCharge(77)).resolves.toEqual({ order_id: 88, deposit_covers_all: true });
      });

      it('paquete S4: con saldo por cobrar después del anticipo, «Cobrar» sigue al cobro normal', async () => {
        setup(null);
        jest.spyOn(service, 'findOne').mockResolvedValue({ id: 77, order_id: 88, booking_id: null, deposit_policy: 'required', settled_at: null } as any);
        (service as any).deposits = { applyToOrderInTx: jest.fn(), balanceOf: jest.fn().mockResolvedValue({ balance: 100000 }) };
        (service as any).prisma.orders = { findFirst: jest.fn().mockResolvedValue({ grand_total: "500000.00", payments: [] }) };
        await expect(service.prepareCharge(77)).resolves.toEqual({ order_id: 88, deposit_covers_all: false });
      });

      it('r1 P2-3: con el anticipo cubriendo todo lo consumido no bloquea «Cobrar» (sin SERVICE_DEPOSIT_010)', async () => {
        setup(null);
        jest.spyOn(service, 'findOne').mockResolvedValue({ id: 77, order_id: 88, deposit: { balance: 900000, settled_at: null } } as any);
        (service as any).deposits = { applyToOrderInTx: jest.fn() };
        await expect(service.prepareCharge(77)).resolves.toEqual({ order_id: 88, deposit_covers_all: false });
      });
    });

      describe('cierre: anticipo como pago de la cuenta (deposit_on_order)', () => {
        it('S1: «Cobrar» no vuelve a descontar el anticipo: ya es un pago de la orden y solo se cobra el resto', async () => {
          prisma.service_sessions.findFirst.mockResolvedValue({ id: 77, booking_id: null, deposit_policy: 'required', settled_at: null, deposit_on_order: true });
          const deposits = { applyToOrderInTx: jest.fn(), balanceOf: jest.fn(), balanceOfInTx: jest.fn() };
          (service as any).deposits = deposits;
          await expect(service.previewHeldDepositOnCharge(88)).resolves.toEqual({ applicable: 0 });
          await expect(service.applyHeldDepositOnCharge(88)).resolves.toEqual({ applied: 0 });
          expect(deposits.balanceOf).not.toHaveBeenCalled();
          expect(deposits.applyToOrderInTx).not.toHaveBeenCalled();
        });

        it('S5: con el anticipo pagado en la orden cubriendo todo, «Cobrar» lo informa (deposit_covers_all) sin mover dinero', async () => {
          setup(null);
          jest.spyOn(service, 'findOne').mockResolvedValue({ id: 77, order_id: 88, booking_id: null, deposit_policy: 'required', settled_at: null } as any);
          const deposits = { applyToOrderInTx: jest.fn(), balanceOf: jest.fn().mockResolvedValue({ balance: 400000 }), onOrderCents: jest.fn().mockResolvedValue(40_000_000) };
          (service as any).deposits = deposits;
          (service as any).prisma.orders = { findFirst: jest.fn().mockResolvedValue({ grand_total: '250000.00', payments: [{ amount: '400000.00', withheld_amount: 0, state: 'succeeded' }] }) };
          await expect(service.prepareCharge(77)).resolves.toEqual({ order_id: 88, deposit_covers_all: true });
          expect(deposits.applyToOrderInTx).not.toHaveBeenCalled();
        });

        it('S1: con consumo mayor que el anticipo pagado en la orden, «Cobrar» sigue al cobro normal del resto', async () => {
          setup(null);
          jest.spyOn(service, 'findOne').mockResolvedValue({ id: 77, order_id: 88, booking_id: null, deposit_policy: 'required', settled_at: null } as any);
          (service as any).deposits = { applyToOrderInTx: jest.fn(), balanceOf: jest.fn().mockResolvedValue({ balance: 100000 }), onOrderCents: jest.fn().mockResolvedValue(10_000_000) };
          (service as any).prisma.orders = { findFirst: jest.fn().mockResolvedValue({ grand_total: '500000.00', payments: [{ amount: '100000.00', withheld_amount: 0, state: 'succeeded' }] }) };
          await expect(service.prepareCharge(77)).resolves.toEqual({ order_id: 88, deposit_covers_all: false });
        });

        it('P3-1: cancelar o marcar no-show por la transición simple con anticipo sin decidir pide «Cancelar atención»', async () => {
          for (const action of ['cancel', 'no_show']) {
            jest.spyOn(service, 'findOne').mockResolvedValue({ id: 77, status: 'open', order_id: 88, deposit: { balance: 400000, settled_at: null } } as any);
            await expect(service.transition(77, { action } as any)).rejects.toMatchObject({ errorCode: 'SERVICE_DEPOSIT_010' });
          }
        });

        it('S1: cerrar una atención cuyo anticipo en la orden se consume completo lo liquida solo (sin pedir «Liquidar»)', async () => {
          const findOne = jest.spyOn(service, 'findOne')
            .mockResolvedValueOnce({ id: 77, status: 'open', order_id: null, booking_id: null, deposit: { balance: 100000, settled_at: null } } as any)
            .mockResolvedValue({ id: 77, status: 'open', order_id: null, booking_id: null, deposit: { balance: 0, settled_at: new Date() } } as any);
          prisma.service_sessions.findFirst.mockResolvedValue({ deposit_on_order: true });
          const getSettlement = jest.spyOn(service, 'getSettlement').mockResolvedValue({ leftover: 0 } as any);
          const settle = jest.spyOn(service, 'settle').mockResolvedValue({} as any);
          prisma.$transaction.mockImplementation((fn: any) => fn({
            service_sessions: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
            service_allocations: { updateMany: jest.fn() },
            service_session_tokens: { updateMany: jest.fn() },
            service_session_progress: { create: jest.fn() },
            bookings: { updateMany: jest.fn() },
          }));
          jest.spyOn(service as any, 'writeProgress').mockResolvedValue(undefined);
          jest.spyOn(service as any, 'emit').mockImplementation(() => undefined);
          await service.transition(77, { action: 'close' } as any);
          expect(getSettlement).toHaveBeenCalledWith(77);
          expect(settle).toHaveBeenCalledWith(77, { request_id: 'close-77' });
          expect(findOne).toHaveBeenCalledTimes(2);
        });

        it('P2-2: «Cerrar» con saldo pendiente responde 409 sin liquidar antes el anticipo; «Dejar por cobrar» sí liquida', async () => {
          jest.spyOn(service, 'findOne').mockResolvedValue({ id: 77, status: 'open', order_id: null, rental_order_id: null, deposit: { balance: 100000, settled_at: null } } as any);
          prisma.service_sessions.findFirst.mockResolvedValue({ deposit_on_order: true });
          jest.spyOn(service, 'getSettlement').mockResolvedValue({ leftover: 0, to_collect: 30000 } as any);
          const settle = jest.spyOn(service, 'settle').mockResolvedValue({} as any);
          await expect(service.transition(77, { action: 'close' } as any)).rejects.toMatchObject({ errorCode: 'STATION_006' });
          expect(settle).not.toHaveBeenCalled();

          await expect(service.closePending(77)).rejects.toBeDefined();
          expect(settle).toHaveBeenCalledWith(77, { request_id: 'close-77' });
        });

        it('S1: con sobrante del anticipo en la orden, cerrar sigue pidiendo «Liquidar» (devolver o saldo a favor)', async () => {
          jest.spyOn(service, 'findOne').mockResolvedValue({ id: 77, status: 'open', order_id: null, deposit: { balance: 150000, settled_at: null } } as any);
          prisma.service_sessions.findFirst.mockResolvedValue({ deposit_on_order: true });
          jest.spyOn(service, 'getSettlement').mockResolvedValue({ leftover: 150000 } as any);
          const settle = jest.spyOn(service, 'settle');
          await expect(service.transition(77, { action: 'close' } as any)).rejects.toMatchObject({ errorCode: 'SERVICE_DEPOSIT_010' });
          expect(settle).not.toHaveBeenCalled();
        });
      });
  });

  describe('applyHeldDepositOnCharge (QUI-1169 r1, helper único de todos los canales)', () => {
    const arrange = (opts: { session?: any; heldCents?: number; grandTotal?: number; settledPaid?: number; customerId?: number | null } = {}) => {
      const { session = { id: 77, booking_id: 12, deposit_policy: 'required', settled_at: null }, heldCents = 20_000_000, grandTotal = 500000, settledPaid = 0, customerId = 5 } = opts;
      prisma.service_sessions.findFirst.mockResolvedValue(session);
      const tx = {
        $queryRaw: jest.fn().mockResolvedValue([{ id: 88, state: 'processing' }]),
        service_sessions: { findFirst: jest.fn().mockResolvedValue({ settled_at: null }) },
        orders: {
          findFirst: jest.fn().mockResolvedValue({
            customer_id: customerId,
            currency: 'COP',
            grand_total: grandTotal,
            payments: settledPaid ? [{ amount: settledPaid, withheld_amount: 0, state: 'succeeded' }] : [],
          }),
        },
      };
      prisma.$transaction.mockImplementation((fn: any) => fn(tx));
      const deposits = {
        balanceOfInTx: jest.fn().mockResolvedValue({ received: heldCents / 100, applied: 0, balance: heldCents / 100 }),
        applyToOrderInTx: jest.fn().mockResolvedValue({ applied: true, amount: heldCents / 100, payment_received: { payment_id: 3 }, payments_received: [{ payment_id: 3 }] }),
      };
      (service as any).deposits = deposits;
      const emit = jest.spyOn(service as any, 'emitDepositPaymentReceived').mockResolvedValue(undefined);
      return { tx, deposits, emit };
    };

    it('anticipo de $200.000 y consumos por $500.000: lo aplica una vez y deja $300.000 por cobrar', async () => {
      const { deposits, emit } = arrange();
      await expect(service.applyHeldDepositOnCharge(88)).resolves.toEqual({ applied: 200000 });
      expect(prisma.service_sessions.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { store_id: 1, order_id: 88 } }));
      expect(deposits.applyToOrderInTx).toHaveBeenCalledTimes(1);
      expect(deposits.applyToOrderInTx).toHaveBeenCalledWith(expect.anything(), { store_id: 1, order_id: 88, booking_id: 12, session_id: 77, user_id: 9 });
      expect(emit).toHaveBeenCalledWith(88, [{ payment_id: 3 }], 'COP', 9);
    });

    it('idempotente: con el anticipo ya aplicado (saldo del libro en 0) no vuelve a aplicarlo', async () => {
      const { deposits, emit } = arrange({ heldCents: 0, settledPaid: 200000 });
      await expect(service.applyHeldDepositOnCharge(88)).resolves.toEqual({ applied: 0 });
      expect(deposits.applyToOrderInTx).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
    });

    it('orden sin sesión, sesión sin anticipo o ya liquidada: no toca el libro', async () => {
      for (const session of [null, { id: 77, booking_id: 12, deposit_policy: 'none', settled_at: null }, { id: 77, booking_id: 12, deposit_policy: 'required', settled_at: new Date() }]) {
        const { deposits } = arrange({ session });
        await expect(service.applyHeldDepositOnCharge(88)).resolves.toEqual({ applied: 0 });
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(deposits.applyToOrderInTx).not.toHaveBeenCalled();
        prisma.$transaction.mockClear();
      }
    });

    it('si el anticipo cubre toda la cuenta no cobra encima: pide liquidar y no aplica', async () => {
      const { deposits } = arrange({ grandTotal: 100000 });
      await expect(service.applyHeldDepositOnCharge(88)).rejects.toMatchObject({ response: expect.objectContaining({ error_code: 'SERVICE_DEPOSIT_010' }) });
      expect(deposits.applyToOrderInTx).not.toHaveBeenCalled();
    });

    it('sin cliente identificado no descuenta en silencio', async () => {
      const { deposits } = arrange({ customerId: null });
      await expect(service.applyHeldDepositOnCharge(88)).rejects.toMatchObject({ response: expect.objectContaining({ error_code: 'SERVICE_DEPOSIT_002' }) });
      expect(deposits.applyToOrderInTx).not.toHaveBeenCalled();
    });
  });

  describe('previewHeldDepositOnCharge (QUI-1169 r3, solo lectura)', () => {
    const arrange = (opts: { heldCents?: number; grandTotal?: number; customerId?: number | null } = {}) => {
      const { heldCents = 20_000_000, grandTotal = 500000, customerId = 5 } = opts;
      prisma.service_sessions.findFirst.mockResolvedValue({ id: 77, booking_id: 12, deposit_policy: 'required', settled_at: null });
      prisma.orders = { ...(prisma.orders ?? {}), findFirst: jest.fn().mockResolvedValue({ customer_id: customerId, grand_total: grandTotal, payments: [] }) };
      prisma.wallets = { findFirst: jest.fn().mockResolvedValue({ balance: 1_000_000, held_balance: 0 }) };
      const deposits = {
        balanceOf: jest.fn().mockResolvedValue({ received: heldCents / 100, applied: 0, balance: heldCents / 100 }),
        applyToOrderInTx: jest.fn(),
      };
      (service as any).deposits = deposits;
      prisma.$transaction.mockClear();
      return { deposits };
    };

    it('devuelve lo aplicable sin abrir transacción ni aplicar', async () => {
      const { deposits } = arrange();
      await expect(service.previewHeldDepositOnCharge(88)).resolves.toEqual({ applicable: 200000 });
      expect(deposits.applyToOrderInTx).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('mismos rechazos que la aplicación: cubre toda la cuenta (010) y sin cliente (002)', async () => {
      arrange({ grandTotal: 100000 });
      await expect(service.previewHeldDepositOnCharge(88)).rejects.toMatchObject({ response: expect.objectContaining({ error_code: 'SERVICE_DEPOSIT_010' }) });
      arrange({ customerId: null });
      await expect(service.previewHeldDepositOnCharge(88)).rejects.toMatchObject({ response: expect.objectContaining({ error_code: 'SERVICE_DEPOSIT_002' }) });
    });
  });

  describe('variantes en la cuenta', () => {
    const txWith = (variant: any, variantCount = 0) => ({
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      products: { findFirst: jest.fn().mockResolvedValue({ id: 4, name: 'Aceite', base_price: 50000, product_type: 'physical', track_inventory: false }) },
      product_variants: { findFirst: jest.fn().mockResolvedValue(variant), count: jest.fn().mockResolvedValue(variantCount) },
      orders: { update: jest.fn(), findUnique: jest.fn().mockResolvedValue({ total_paid: 0 }) },
      product_tax_assignments: { findMany: jest.fn().mockResolvedValue([]) },
      order_items: { create: jest.fn(({ data }: any) => Promise.resolve({ id: 1, ...data })), findMany: jest.fn().mockResolvedValue([]) },
      service_progress_events: { create: jest.fn() },
    });

    beforeEach(() => prisma.service_sessions.findFirst.mockResolvedValue({ id: 77, status: 'open', order_id: 88 }));

    it('usa el precio y el nombre de la variante', async () => {
      const tx = txWith({ id: 9, name: '4 L', sku: 'AC-4L', price_override: 180000, is_on_sale: false, sale_price: null, track_inventory_override: null });
      prisma.$transaction.mockImplementation((fn: any) => fn({ $queryRaw: jest.fn().mockResolvedValue([{ id: 88, state: 'draft' }]), service_sessions: prisma.service_sessions, ...tx }));
      await service.addItemsBulk(77, [{ product_id: 4, product_variant_id: 9, quantity: 1 }]);
      const line = tx.order_items.create.mock.calls[0][0].data;
      expect(line).toMatchObject({ product_variant_id: 9, product_name: 'Aceite - 4 L' });
      expect(Number(line.unit_price)).toBe(180000);
    });

    it('exige elegir variante si el producto las tiene', async () => {
      const tx = txWith(null, 2);
      prisma.$transaction.mockImplementation((fn: any) => fn({ $queryRaw: jest.fn().mockResolvedValue([{ id: 88, state: 'draft' }]), service_sessions: prisma.service_sessions, ...tx }));
      await expect(service.addItemsBulk(77, [{ product_id: 4, quantity: 1 }])).rejects.toMatchObject({
        response: expect.objectContaining({ error_code: 'PRODUCT_VARIANT_MISMATCH' }),
      });
    });

    it('rechaza una variante de otro producto', async () => {
      const tx = txWith(null);
      prisma.$transaction.mockImplementation((fn: any) => fn({ $queryRaw: jest.fn().mockResolvedValue([{ id: 88, state: 'draft' }]), service_sessions: prisma.service_sessions, ...tx }));
      await expect(service.addItemsBulk(77, [{ product_id: 4, product_variant_id: 99, quantity: 1 }])).rejects.toMatchObject({
        response: expect.objectContaining({ error_code: 'PRODUCT_VARIANT_MISMATCH' }),
      });
      expect(tx.order_items.create).not.toHaveBeenCalled();
    });
  });

  describe('assessProviders (horario y ocupación del personal)', () => {
    // Martes 2026-10-20 10:00 hora Bogotá (UTC-5).
    const NOW = new Date('2026-10-20T15:00:00.000Z');
    const END = new Date('2026-10-20T15:45:00.000Z');

    beforeEach(() => {
      jest.useFakeTimers().setSystemTime(NOW);
      prisma.store_settings = { findFirst: jest.fn().mockResolvedValue({ settings: {}, stores: { timezone: 'America/Bogota' } }) };
      prisma.service_providers = { findMany: jest.fn().mockResolvedValue([
        { id: 1, display_name: 'Sin horario', is_active: true },
        { id: 2, display_name: 'Libre', is_active: true },
        { id: 3, display_name: 'Ocupado', is_active: true },
        { id: 4, display_name: 'Con reserva', is_active: true },
        { id: 5, display_name: 'Fuera de turno', is_active: true },
      ]) };
      const workday = (provider_id: number, start = '08:00', end = '18:00') => ({ provider_id, day_of_week: 2, start_time: start, end_time: end });
      prisma.provider_schedules = { findMany: jest.fn().mockResolvedValue([workday(2), workday(3), workday(4), workday(5, '14:00', '18:00')]) };
      prisma.provider_exceptions = { findMany: jest.fn().mockResolvedValue([]) };
      prisma.service_allocations = { findMany: jest.fn().mockResolvedValue([{ provider_id: 3, station_id: 9, session_id: 50, booking_id: null }]) };
      prisma.bookings = { findMany: jest.fn().mockResolvedValue([{ provider_id: 4, start_time: '10:15', end_time: '11:00' }]) };
      prisma.service_stations.findMany = jest.fn().mockResolvedValue([{ id: 9, name: 'Bahía 2' }]);
      // Lector real del horario efectivo del prestador (Parte 1) sobre el prisma simulado.
      (service as any).businessHours = {
        prisma,
        loadStoreWindows: jest.fn().mockResolvedValue(new Map([[2, [{ start_time: '08:00', end_time: '18:00' }]]])),
        loadProviderBlocks: BusinessHoursService.prototype.loadProviderBlocks,
      };
    });

    afterEach(() => jest.useRealTimers());

    it('Parte 1: quien trabaja en el horario de la tienda está disponible sin horario propio', async () => {
      prisma.service_providers.findMany.mockResolvedValue([
        { id: 1, store_id: 3, display_name: 'Sin horario', is_active: true, uses_store_hours: true },
      ]);
      const result = await service.assessProviders(3, END, [1]);
      expect(result[0]).toMatchObject({ display_name: 'Sin horario', status: 'available' });
    });

    it('clasifica sin horario, fuera de turno, ocupado, con reserva y disponible', async () => {
      const result = await service.assessProviders(3, END, [1, 2, 3, 4, 5]);
      const byName = Object.fromEntries(result.map((r: any) => [r.display_name, r]));
      expect(byName['Sin horario']).toMatchObject({ status: 'no_schedule' });
      expect(byName['Libre']).toMatchObject({ status: 'available' });
      expect(byName['Ocupado']).toMatchObject({ status: 'busy', detail: 'Atendiendo en Bahía 2' });
      expect(byName['Con reserva']).toMatchObject({ status: 'busy' });
      expect(byName['Fuera de turno']).toMatchObject({ status: 'off_schedule' });
    });

    describe('QUI-1167 P1-2 — una persona responsable de varias estaciones (interruptor de QUI-1168)', () => {
      it('con «servicios simultáneos» encendido queda disponible aunque ya atienda otra estación o tenga reserva', async () => {
        prisma.service_providers.findMany.mockResolvedValue([
          { id: 3, display_name: 'Ocupado', is_active: true, allows_concurrent_services: true },
          { id: 4, display_name: 'Con reserva', is_active: true, allows_concurrent_services: true },
        ]);
        const result = await service.assessProviders(3, END, [3, 4]);
        expect(result).toEqual([
          expect.objectContaining({ display_name: 'Ocupado', status: 'available', detail: null }),
          expect.objectContaining({ display_name: 'Con reserva', status: 'available', detail: null }),
        ]);
      });

      it('apagado sigue ocupado: la regla de siempre', async () => {
        prisma.service_providers.findMany.mockResolvedValue([
          { id: 3, display_name: 'Ocupado', is_active: true, allows_concurrent_services: false },
        ]);
        const [result] = await service.assessProviders(3, END, [3]);
        expect(result).toMatchObject({ status: 'busy', detail: 'Atendiendo en Bahía 2' });
      });

      it('encendido no salta el horario: fuera de turno sigue fuera de turno', async () => {
        prisma.service_providers.findMany.mockResolvedValue([
          { id: 5, display_name: 'Fuera de turno', is_active: true, allows_concurrent_services: true },
        ]);
        const [result] = await service.assessProviders(3, END, [5]);
        expect(result).toMatchObject({ status: 'off_schedule' });
      });

      it('walk-in: con el interruptor encendido abre la segunda estación; apagado la rechaza', async () => {
        prisma.service_stations.findFirst = jest.fn().mockResolvedValue({ id: 3 });
        prisma.products = { findFirst: jest.fn().mockResolvedValue({ id: 10, product_type: 'service', state: 'active' }) };
        prisma.service_station_services = { findFirst: jest.fn().mockResolvedValue({ id: 1 }) };
        prisma.service_station_providers = { findFirst: jest.fn().mockResolvedValue({ id: 1 }) };
        jest.spyOn(service as any, 'prepareIntake').mockResolvedValue(null);
        const tx = jest.fn().mockRejectedValue(new Error('reached-transaction'));
        prisma.$transaction = tx;
        prisma.service_providers.findFirst = jest.fn().mockResolvedValue({ id: 3 });

        prisma.service_providers.findMany.mockResolvedValue([{ id: 3, display_name: 'Ocupado', is_active: true, allows_concurrent_services: false }]);
        await expect(service.open({ station_id: 3, product_id: 10, provider_id: 3 } as any)).rejects.toMatchObject({
          response: expect.objectContaining({ error_code: 'STATION_001', message: 'No se puede asignar a Ocupado: Atendiendo en Bahía 2.' }),
        });
        expect(tx).not.toHaveBeenCalled();

        prisma.service_providers.findMany.mockResolvedValue([{ id: 3, display_name: 'Ocupado', is_active: true, allows_concurrent_services: true }]);
        await expect(service.open({ station_id: 3, product_id: 10, provider_id: 3 } as any)).rejects.toThrow('reached-transaction');
        expect(tx).toHaveBeenCalledTimes(1);
      });
    });

    it('una excepción de día libre deja al especialista fuera de turno', async () => {
      prisma.provider_exceptions.findMany.mockResolvedValue([{ provider_id: 2, is_unavailable: true, custom_start_time: null, custom_end_time: null }]);
      const result = await service.assessProviders(3, END, [2]);
      expect(result.find((r: any) => r.display_name === 'Libre')).toMatchObject({ status: 'off_schedule' });
    });

    it('acepta prestadores con horario 24 h (00:00-00:00) y nocturno (17:00-04:00) incluyendo madrugada del día siguiente', async () => {
      // Martes 2026-04-21 10:00 Bogotá con bloque 00:00-00:00 → disponible
      prisma.service_providers.findMany.mockResolvedValue([
        { id: 10, store_id: 3, display_name: 'Turno 24h', is_active: true, uses_store_hours: false },
        { id: 11, store_id: 3, display_name: 'Nocturno', is_active: true, uses_store_hours: false },
      ]);
      prisma.provider_schedules.findMany.mockResolvedValue([
        { provider_id: 10, day_of_week: 2, start_time: '00:00', end_time: '00:00' },
        { provider_id: 11, day_of_week: 1, start_time: '17:00', end_time: '04:00' },
      ]);
      prisma.service_allocations.findMany.mockResolvedValue([]);
      prisma.bookings.findMany.mockResolvedValue([]);

      const morning = await service.assessProviders(3, END, [10, 11]);
      const byNameMorning = Object.fromEntries(morning.map((r: any) => [r.display_name, r]));
      expect(byNameMorning['Turno 24h']).toMatchObject({ status: 'available' });
      expect(byNameMorning['Nocturno']).toMatchObject({ status: 'off_schedule' });

      // Martes 2026-04-21 01:00 Bogotá (06:00 UTC) → dentro del derrame del lunes 17:00-04:00
      jest.setSystemTime(new Date('2026-04-21T06:00:00.000Z'));
      const lateNight = await service.assessProviders(3, new Date('2026-04-21T07:00:00.000Z'), [10, 11]);
      const byNameNight = Object.fromEntries(lateNight.map((r: any) => [r.display_name, r]));
      expect(byNameNight['Turno 24h']).toMatchObject({ status: 'available' });
      expect(byNameNight['Nocturno']).toMatchObject({ status: 'available' });
    });

    it('changeProvider acepta reasignar a un prestador 24 h o nocturno incluso cuando la sesión cruza medianoche', async () => {
      // Lunes 2026-04-20 23:00 Bogotá (2026-04-21T04:00:00Z) hasta martes 01:00 Bogotá (06:00Z)
      jest.setSystemTime(new Date('2026-04-21T04:00:00.000Z'));
      jest.spyOn(service, 'findOne').mockResolvedValue({
        id: 77,
        store_id: 1,
        status: 'open',
        product_id: 50,
        booking_id: null,
      } as any);
      prisma.service_allocations.findFirst = jest.fn().mockResolvedValue({
        id: 88,
        station_id: 3,
        provider_id: 1,
        end_at: new Date('2026-04-21T06:00:00.000Z'),
      });
      prisma.service_station_providers = { findFirst: jest.fn().mockResolvedValue({ provider_id: 11 }) };
      prisma.service_providers.findFirst = jest.fn().mockResolvedValue({ id: 11, is_active: true });
      prisma.provider_services = { findFirst: jest.fn().mockResolvedValue({ provider_id: 11, product_id: 50 }) };
      prisma.provider_exceptions.findMany.mockResolvedValue([]);

      const tx = {
        service_allocations: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        bookings: { updateMany: jest.fn() },
        service_progress_events: { create: jest.fn() },
      };
      prisma.$transaction.mockImplementation((fn: any) => fn(tx));

      // Prestador nocturno 17:00-04:00 del lunes (day_of_week = 1)
      (service as any).businessHours = {
        loadProviderBlocks: jest.fn().mockResolvedValue([
          { provider_id: 11, day_of_week: 1, start_time: '17:00', end_time: '04:00' },
        ]),
      };
      await expect(
        (service as any).changeProvider(77, 11),
      ).resolves.toEqual({ id: 77, provider_id: 11 });

      // Prestador 24 h lunes + martes (00:00-00:00 ambos días)
      (service as any).businessHours = {
        loadProviderBlocks: jest.fn().mockResolvedValue([
          { provider_id: 11, day_of_week: 1, start_time: '00:00', end_time: '00:00' },
          { provider_id: 11, day_of_week: 2, start_time: '00:00', end_time: '00:00' },
        ]),
      };
      await expect(
        (service as any).changeProvider(77, 11),
      ).resolves.toEqual({ id: 77, provider_id: 11 });

      // Prestador 24 h solo lunes (sin martes) no cubre 23:00 -> 01:00
      (service as any).businessHours = {
        loadProviderBlocks: jest.fn().mockResolvedValue([
          { provider_id: 11, day_of_week: 1, start_time: '00:00', end_time: '00:00' },
        ]),
      };
      await expect(
        (service as any).changeProvider(77, 11),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ error_code: 'STATION_001' }),
      });
    });
  });

  describe('transition — la estación no se libera hasta cobrar', () => {
    const session = { id: 21, store_id: 1, order_id: 149, status: 'open', station_id: 9, opened_at: new Date(Date.now() - 70 * 60_000) };
    let tx: any;

    beforeEach(() => {
      jest.spyOn(service, 'findOne').mockResolvedValue(session as any);
      tx = {
        $queryRaw: jest.fn().mockResolvedValue([{ id: 149, state: 'draft' }]),
        orders: { findFirst: jest.fn() },
        service_sessions: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        service_allocations: { findFirst: jest.fn().mockResolvedValue(null), updateMany: jest.fn() },
        service_session_tokens: { updateMany: jest.fn() },
        service_budgets: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn() },
        service_progress_events: { create: jest.fn() },
        service_stations: { findFirst: jest.fn().mockResolvedValue(null) },
        order_items: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]), create: jest.fn(), update: jest.fn() },
        order_item_taxes: { deleteMany: jest.fn() },
      };
      prisma.$transaction.mockImplementation((fn: any) => fn(tx));
    });

    it('cierra con saldo pendiente → 409 y la sesión sigue abierta', async () => {
      tx.orders.findFirst.mockResolvedValue({ remaining_balance: 50000 });
      await expect(service.transition(21, { action: 'close' } as any)).rejects.toMatchObject({
        response: expect.objectContaining({ error_code: 'STATION_006' }),
      });
      expect(tx.service_sessions.updateMany).not.toHaveBeenCalled();
      expect(tx.service_allocations.updateMany).not.toHaveBeenCalled();
    });

    it('con anticipo sin liquidar no cierra (normal ni con saldo por cobrar) y avisa que se liquide', async () => {
      jest.spyOn(service, 'findOne').mockResolvedValue({ ...session, deposit: { settled_at: null, balance: 400000 } } as any);
      await expect(service.transition(21, { action: 'close' } as any)).rejects.toMatchObject({
        response: expect.objectContaining({ error_code: 'SERVICE_DEPOSIT_010', message: expect.stringContaining('liquídalo') }),
      });
      await expect(service.closePending(21)).rejects.toMatchObject({
        response: expect.objectContaining({ error_code: 'SERVICE_DEPOSIT_010' }),
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('con anticipo ya liquidado cierra como cualquier atención', async () => {
      jest.spyOn(service, 'findOne').mockResolvedValue({ ...session, deposit: { settled_at: new Date(), balance: 0 } } as any);
      tx.orders.findFirst.mockImplementation((args: any) =>
        Promise.resolve(args?.select?.remaining_balance !== undefined ? { remaining_balance: 0 } : { grand_total: 100, tip_amount: 0, currency: 'COP' }),
      );
      await expect(service.transition(21, { action: 'close' } as any)).resolves.toMatchObject({ status: 'closed' });
    });

    it('el anticipo se aplicó y luego se rechaza el cierre: el error lo dice', async () => {
      jest.spyOn(service, 'findOne')
        .mockResolvedValueOnce({ ...session, deposit: { settled_at: null, balance: 100000 } } as any)
        .mockResolvedValue({ ...session, deposit: { settled_at: new Date(), balance: 0 } } as any);
      prisma.service_sessions.findFirst.mockResolvedValue({ deposit_on_order: true });
      jest.spyOn(service, 'getSettlement').mockResolvedValue({ leftover: 0, to_collect: 0 } as any);
      jest.spyOn(service, 'settle').mockResolvedValue({ applied: 100000 } as any);
      tx.orders.findFirst.mockResolvedValue({ remaining_balance: 50000 });

      await expect(service.transition(21, { action: 'close' } as any)).rejects.toMatchObject({
        response: expect.objectContaining({
          error_code: 'STATION_006',
          details: expect.objectContaining({ payment_applied: true, order_id: session.order_id }),
        }),
      });
    });

    it('QUI-1366 — al cerrar reenvía a la barra lo que quedó por entregar; pausar no', async () => {
      const emitOpenDeliveryTicketsOfOrder = jest.fn().mockResolvedValue(undefined);
      (service as any).kitchenFire = { emitOpenDeliveryTicketsOfOrder };
      tx.orders.findFirst.mockImplementation((args: any) =>
        Promise.resolve(args?.select?.remaining_balance !== undefined ? { remaining_balance: 0 } : { grand_total: 100, tip_amount: 0, currency: 'COP' }),
      );
      await service.transition(21, { action: 'pause' } as any);
      expect(emitOpenDeliveryTicketsOfOrder).not.toHaveBeenCalled();
      await service.transition(21, { action: 'close' } as any);
      expect(emitOpenDeliveryTicketsOfOrder).toHaveBeenCalledWith(149);
    });

    it('QUI-1440: la cuenta que quedó pagada al cancelar un producto se cierra con la atención; pausar no la toca', async () => {
      tx.orders.findFirst.mockImplementation((args: any) =>
        Promise.resolve(args?.select?.remaining_balance !== undefined ? { remaining_balance: 0 } : { grand_total: 100, tip_amount: 0, currency: 'COP' }),
      );
      saleClose.markSaleReadyToCloseInTx.mockResolvedValue(true);
      await service.transition(21, { action: 'pause' } as any);
      expect(saleClose.markSaleReadyToCloseInTx).not.toHaveBeenCalled();

      await service.transition(21, { action: 'close' } as any);
      expect(saleClose.markSaleReadyToCloseInTx).toHaveBeenCalledWith(tx, { id: 149, store_id: 1 }, { from: 'account_close' });
      expect(saleClose.closeMarkedSale).toHaveBeenCalledWith(149);
      // La atención ya quedó cerrada cuando se decide, en la misma transacción.
      expect(tx.service_sessions.updateMany.mock.invocationCallOrder.at(-1)).toBeLessThan(
        saleClose.markSaleReadyToCloseInTx.mock.invocationCallOrder[0],
      );
    });

    it('cierra con cuenta en cero y libera la asignación', async () => {
      tx.orders.findFirst.mockImplementation((args: any) =>
        Promise.resolve(
          args?.select?.remaining_balance !== undefined
            ? { remaining_balance: 0 }
            : { grand_total: 100, tip_amount: 0, currency: 'COP' },
        ),
      );
      await expect(service.transition(21, { action: 'close' } as any)).resolves.toMatchObject({
        status: 'closed',
      });
      expect(tx.service_allocations.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ state: 'released' }) }),
      );
    });

    it('QUI-1167 P2-5: una sesión sin servicio (product_id null) cierra con cuenta en cero y libera la estación', async () => {
      jest.spyOn(service, 'findOne').mockResolvedValue({ ...session, product_id: null } as any);
      tx.orders.findFirst.mockImplementation((args: any) =>
        Promise.resolve(args?.select?.remaining_balance !== undefined ? { remaining_balance: 0 } : { grand_total: 100, tip_amount: 0, currency: 'COP' }),
      );
      await expect(service.transition(21, { action: 'close' } as any)).resolves.toMatchObject({ status: 'closed' });
      expect(tx.service_allocations.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ state: 'released' }) }),
      );
    });

    it('cierra si la orden se canceló aunque tenga saldo', async () => {
      tx.$queryRaw.mockResolvedValue([{ id: 149, state: 'cancelled' }]);
      tx.orders.findFirst.mockImplementation((args: any) =>
        Promise.resolve(
          args?.select?.remaining_balance !== undefined
            ? { remaining_balance: 50000 }
            : { grand_total: 100, tip_amount: 0, currency: 'COP' },
        ),
      );
      await expect(service.transition(21, { action: 'close' } as any)).resolves.toMatchObject({
        status: 'closed',
      });
    });

    describe('closePending — cerrar dejando el saldo por cobrar', () => {
      const orderMock = (remaining: number, customerId: number | null) =>
        tx.orders.findFirst.mockImplementation((args: any) =>
          Promise.resolve(
            args?.select?.remaining_balance !== undefined
              ? { remaining_balance: remaining, customer_id: customerId }
              : { grand_total: 100, tip_amount: 0, currency: 'COP' },
          ),
        );

      it('rechaza con STATION_015 si hay saldo y la orden no tiene cliente identificado', async () => {
        orderMock(50000, null);
        await expect(service.closePending(21)).rejects.toMatchObject({
          errorCode: 'STATION_015',
          response: expect.objectContaining({
            message: 'Para dejar la cuenta por cobrar, la atención debe tener un cliente identificado.',
          }),
        });
        expect(tx.service_sessions.updateMany).not.toHaveBeenCalled();
        expect(tx.service_allocations.updateMany).not.toHaveBeenCalled();
      });

      it('con cliente cierra, libera la asignación y deja el saldo intacto', async () => {
        orderMock(50000, 77);
        tx.orders.updateMany = jest.fn();
        tx.bookings = { updateMany: jest.fn() };
        await expect(service.closePending(21)).resolves.toMatchObject({ id: 21, status: 'closed', balance_pending: 50000 });
        expect(tx.service_allocations.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ state: 'released' }) }),
        );
        // The order is neither finished nor cancelled and its balance is not rewritten.
        expect(tx.orders.updateMany).not.toHaveBeenCalled();
      });

      it('con saldo cero simplemente cierra', async () => {
        orderMock(0, null);
        await expect(service.closePending(21)).resolves.toMatchObject({ status: 'closed', balance_pending: 0 });
      });

      it('el cierre normal sigue rechazando el saldo pendiente con STATION_006', async () => {
        orderMock(50000, 77);
        await expect(service.transition(21, { action: 'close' } as any)).rejects.toMatchObject({
          errorCode: 'STATION_006',
          response: expect.objectContaining({
            message: 'La atención tiene saldo pendiente; registra el pago antes de finalizar.',
          }),
        });
        expect(tx.service_sessions.updateMany).not.toHaveBeenCalled();
      });
    });

    describe('alquiler por bloque de la estación', () => {
      const withTariff = () => {
        tx.service_stations.findFirst.mockResolvedValue({ name: 'Sala 1', rental_block_minutes: 30, rental_block_price: 20000 });
        tx.orders.update = jest.fn().mockResolvedValue({ store_id: 1, service_session_id: 21 });
        tx.orders.findUnique = jest.fn().mockResolvedValue({ total_paid: 0, discount_amount: 0 });
      };
      // Línea de alquiler ya creada: 3 bloques de $20.000 sin impuesto (lo que vale a los 70 min).
      const rentalLine = (overrides: Record<string, unknown> = {}) => ({
        id: 500, quantity: 3, unit_price: 20000, tax_rate: 0, tax_amount_item: 0, final_unit_price: 20000, cancelled_at: null, ...overrides,
      });

      it('al cerrar agrega "Alquiler <estación>" por bloques consumidos y exige cobrarlo', async () => {
        withTariff();
        tx.order_items.findMany.mockResolvedValue([
          { total_price: 60000, tax_amount_item: 0, quantity: 3, weight: null, price_unit_quantity: null, order_item_taxes: [] },
        ]);
        tx.orders.findFirst.mockImplementation((args: any) =>
          Promise.resolve(args?.select?.remaining_balance !== undefined ? { remaining_balance: 60000 } : { grand_total: 60000, tip_amount: 0, currency: 'COP' }),
        );
        await expect(service.transition(21, { action: 'close' } as any)).rejects.toMatchObject({
          response: expect.objectContaining({ error_code: 'STATION_006' }),
        });
        // 70 min con bloques de 30 → 3 bloques de $20.000, sin impuesto ni producto.
        expect(tx.order_items.create).toHaveBeenCalledWith({
          data: expect.objectContaining({
            order_id: 149,
            service_session_id: 21,
            product_id: null,
            product_name: 'Alquiler Sala 1',
            quantity: 3,
            item_type: 'service',
          }),
        });
        const data = tx.order_items.create.mock.calls[0][0].data;
        expect(Number(data.unit_price)).toBe(20000);
        expect(Number(data.total_price)).toBe(60000);
        expect(data.order_item_taxes).toBeUndefined();
        expect(tx.orders.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ grand_total: 60000, remaining_balance: 60000 }) }));
        expect(tx.service_sessions.updateMany).not.toHaveBeenCalled();
        // La línea se carga en una transacción propia: el 409 del cierre no la revierte.
        expect(prisma.$transaction).toHaveBeenCalledTimes(2);
        await expect(prisma.$transaction.mock.results[0].value).resolves.toBeUndefined();
      });

      it('QUI-1413: al cerrar, el alquiler de una reserva lleva el impuesto con que se reservó', async () => {
        withTariff();
        tx.service_stations.findFirst.mockResolvedValue({
          name: 'Sala 1', rental_block_minutes: 30, rental_block_price: 20000, rental_tax_category_id: 3, rental_tax_is_inclusive: false,
        });
        tx.service_allocations.findFirst.mockResolvedValue({ station_terms: { product_id: 5, manual_service: true, rules: { rental_tax_category_id: null, rental_tax_is_inclusive: true } } });
        await service.transition(21, { action: 'close' } as any).catch(() => undefined);
        expect(tx.service_allocations.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { store_id: 1, session_id: 21 } }));
        expect(shippingTax.taxRowsForCategory).toHaveBeenCalledWith(tx, { tax_category_id: null, tax_is_inclusive: true, store_id: 1 });
      });

      it('la línea de alquiler toma el impuesto configurado en la estación', async () => {
        withTariff();
        tx.service_stations.findFirst.mockResolvedValue({
          name: 'Sala 1',
          rental_block_minutes: 30,
          rental_block_price: 20000,
          rental_tax_category_id: 3,
          rental_tax_is_inclusive: false,
        });
        shippingTax.taxRowsForCategory.mockResolvedValue([
          { tax_rate_id: 30, name: 'IVA 19%', rate: 0.19, tax_type: 'iva', is_inclusive: false },
        ]);
        tx.orders.findFirst.mockImplementation((args: any) =>
          Promise.resolve(args?.select?.remaining_balance !== undefined ? { remaining_balance: 71400 } : { grand_total: 71400, tip_amount: 0, currency: 'COP' }),
        );
        await expect(service.transition(21, { action: 'close' } as any)).rejects.toMatchObject({
          response: expect.objectContaining({ error_code: 'STATION_006' }),
        });
        expect(shippingTax.taxRowsForCategory).toHaveBeenCalledWith(tx, { tax_category_id: 3, tax_is_inclusive: false, store_id: 1 });
        const data = tx.order_items.create.mock.calls[0][0].data;
        // Agregado encima: base $20.000 + IVA 19 % = $23.800 por bloque, 3 bloques.
        expect(Number(data.unit_price)).toBe(20000);
        expect(Number(data.total_price)).toBe(60000);
        expect(Number(data.tax_amount_item)).toBe(3800);
        expect(Number(data.final_unit_price)).toBe(23800);
        expect(data.order_item_taxes).toEqual({
          create: [
            { tax_rate_id: 30, tax_name: 'IVA 19%', tax_rate: 0.19, tax_amount: 11400, tax_type: 'iva', is_compound: false, is_inclusive: false },
          ],
        });
      });

      it('sin impuesto configurado la línea sale sin impuesto, como antes', async () => {
        withTariff();
        tx.orders.findFirst.mockImplementation((args: any) =>
          Promise.resolve(args?.select?.remaining_balance !== undefined ? { remaining_balance: 60000 } : { grand_total: 60000, tip_amount: 0, currency: 'COP' }),
        );
        await expect(service.transition(21, { action: 'close' } as any)).rejects.toMatchObject({
          response: expect.objectContaining({ error_code: 'STATION_006' }),
        });
        expect(shippingTax.taxRowsForCategory).toHaveBeenCalledWith(tx, { tax_category_id: null, tax_is_inclusive: true, store_id: 1 });
        const data = tx.order_items.create.mock.calls[0][0].data;
        expect(Number(data.tax_amount_item)).toBe(0);
        expect(Number(data.final_unit_price)).toBe(20000);
        expect(data.order_item_taxes).toBeUndefined();
      });

      it('no duplica la línea si la sesión ya tiene el alquiler de esa estación', async () => {
        withTariff();
        tx.order_items.findFirst.mockResolvedValue(rentalLine());
        tx.orders.findFirst.mockImplementation((args: any) =>
          Promise.resolve(args?.select?.remaining_balance !== undefined ? { remaining_balance: 0 } : { grand_total: 60000, tip_amount: 0, currency: 'COP' }),
        );
        await expect(service.transition(21, { action: 'close' } as any)).resolves.toMatchObject({ status: 'closed' });
        expect(tx.order_items.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({ where: { order_id: 149, service_session_id: 21, product_id: null, product_name: { startsWith: 'Alquiler ' } } }),
        );
        expect(tx.order_items.create).not.toHaveBeenCalled();
        expect(tx.order_items.update).not.toHaveBeenCalled();
      });

      it('recalcula la línea abierta si la sesión se extendió un bloque más', async () => {
        withTariff();
        // Creada en "Registrar pago" con 2 bloques; al cerrar van 70 min → 3 bloques.
        tx.order_items.findFirst.mockResolvedValue(rentalLine({ quantity: 2 }));
        tx.orders.findFirst.mockImplementation((args: any) =>
          Promise.resolve(args?.select?.remaining_balance !== undefined ? { remaining_balance: 20000 } : { grand_total: 60000, tip_amount: 0, currency: 'COP' }),
        );
        await expect(service.transition(21, { action: 'close' } as any)).rejects.toMatchObject({
          response: expect.objectContaining({ error_code: 'STATION_006' }),
        });
        expect(tx.order_items.create).not.toHaveBeenCalled();
        expect(tx.order_item_taxes.deleteMany).toHaveBeenCalledWith({ where: { order_item_id: 500 } });
        const { where, data } = tx.order_items.update.mock.calls[0][0];
        expect(where).toEqual({ id: 500 });
        expect(data.quantity).toBe(3);
        expect(Number(data.total_price)).toBe(60000);
        expect(data.product_name).toBeUndefined();
        expect(tx.orders.update).toHaveBeenCalled();
      });

      it('el recálculo usa el precio de bloque vigente y reaplica el impuesto de la estación', async () => {
        withTariff();
        tx.service_stations.findFirst.mockResolvedValue({
          name: 'Sala 1',
          rental_block_minutes: 30,
          rental_block_price: 20000,
          rental_tax_category_id: 3,
          rental_tax_is_inclusive: false,
        });
        shippingTax.taxRowsForCategory.mockResolvedValue([
          { tax_rate_id: 30, name: 'IVA 19%', rate: 0.19, tax_type: 'iva', is_inclusive: false },
        ]);
        // La línea se creó cuando el bloque costaba $15.000.
        tx.order_items.findFirst.mockResolvedValue(rentalLine({ unit_price: 15000, final_unit_price: 15000 }));
        tx.orders.findFirst.mockImplementation((args: any) =>
          Promise.resolve(args?.select?.remaining_balance !== undefined ? { remaining_balance: 71400 } : { grand_total: 71400, tip_amount: 0, currency: 'COP' }),
        );
        await expect(service.transition(21, { action: 'close' } as any)).rejects.toMatchObject({
          response: expect.objectContaining({ error_code: 'STATION_006' }),
        });
        expect(shippingTax.taxRowsForCategory).toHaveBeenCalledWith(tx, { tax_category_id: 3, tax_is_inclusive: false, store_id: 1 });
        const { data } = tx.order_items.update.mock.calls[0][0];
        expect(Number(data.unit_price)).toBe(20000);
        expect(Number(data.total_price)).toBe(60000);
        expect(Number(data.final_unit_price)).toBe(23800);
        expect(data.order_item_taxes).toEqual({
          create: [
            { tax_rate_id: 30, tax_name: 'IVA 19%', tax_rate: 0.19, tax_amount: 11400, tax_type: 'iva', is_compound: false, is_inclusive: false },
          ],
        });
      });

      it('no recalcula la línea si la cuenta ya tiene un pago registrado', async () => {
        withTariff();
        tx.orders.findUnique.mockResolvedValue({ total_paid: 40000, discount_amount: 0 });
        tx.order_items.findFirst.mockResolvedValue(rentalLine({ quantity: 2 }));
        tx.orders.findFirst.mockImplementation((args: any) =>
          Promise.resolve(args?.select?.remaining_balance !== undefined ? { remaining_balance: 0 } : { grand_total: 40000, tip_amount: 0, currency: 'COP' }),
        );
        await expect(service.transition(21, { action: 'close' } as any)).resolves.toMatchObject({ status: 'closed' });
        expect(tx.order_items.update).not.toHaveBeenCalled();
        expect(tx.order_item_taxes.deleteMany).not.toHaveBeenCalled();
      });

      it('no duplica la línea si renombraron la estación después de cobrar', async () => {
        withTariff();
        // La estación cambió de nombre: la línea creada en "Registrar pago" conserva el viejo.
        tx.service_stations.findFirst.mockResolvedValue({ name: 'Sala A', rental_block_minutes: 30, rental_block_price: 20000 });
        const saved = [{ ...rentalLine(), product_name: 'Alquiler Sala 1' }];
        tx.order_items.findFirst.mockImplementation((args: any) => {
          const prefix: string | undefined = args?.where?.product_name?.startsWith;
          return Promise.resolve(saved.find((line) => prefix !== undefined && line.product_name.startsWith(prefix)) ?? null);
        });
        tx.orders.findFirst.mockImplementation((args: any) =>
          Promise.resolve(args?.select?.remaining_balance !== undefined ? { remaining_balance: 0 } : { grand_total: 60000, tip_amount: 0, currency: 'COP' }),
        );
        await expect(service.transition(21, { action: 'close' } as any)).resolves.toMatchObject({ status: 'closed' });
        expect(tx.order_items.create).not.toHaveBeenCalled();
        expect(tx.order_items.update).not.toHaveBeenCalled();
      });

      it('una estación sin tarifa (gratis) no agrega línea', async () => {
        tx.orders.findFirst.mockImplementation((args: any) =>
          Promise.resolve(args?.select?.remaining_balance !== undefined ? { remaining_balance: 0 } : { grand_total: 100, tip_amount: 0, currency: 'COP' }),
        );
        await expect(service.transition(21, { action: 'close' } as any)).resolves.toMatchObject({ status: 'closed' });
        expect(tx.order_items.create).not.toHaveBeenCalled();
      });

      it('una cuenta ya cobrada no recibe la línea de alquiler', async () => {
        withTariff();
        tx.$queryRaw.mockResolvedValue([{ id: 149, state: 'processing' }]);
        tx.orders.findFirst.mockImplementation((args: any) =>
          Promise.resolve(args?.select?.remaining_balance !== undefined ? { remaining_balance: 0 } : { grand_total: 100, tip_amount: 0, currency: 'COP' }),
        );
        await expect(service.transition(21, { action: 'close' } as any)).resolves.toMatchObject({ status: 'closed' });
        expect(tx.order_items.create).not.toHaveBeenCalled();
      });
    });
  });

  describe('rentalBlocksConsumed', () => {
    const opened = new Date('2026-10-30T10:00:00Z');
    const at = (minutes: number) => new Date(opened.getTime() + minutes * 60_000);
    it.each([
      [0, 1],
      [1, 1],
      [30, 1],
      [31, 2],
      [70, 3],
    ])('%i min con bloques de 30 → %i bloques', (minutes, blocks) => {
      expect(rentalBlocksConsumed(opened, at(minutes), 30)).toBe(blocks);
    });
  });

  describe('open — walk-in sin estación', () => {
    let pickStation: jest.Mock;
    beforeEach(() => {
      pickStation = jest.fn();
      (service as any).allocationCoordinator = { pickStation };
      prisma.products = { findFirst: jest.fn().mockResolvedValue({ id: 10, product_type: 'service', state: 'active', service_duration_minutes: 45 }) };
      prisma.service_station_services = { findFirst: jest.fn().mockResolvedValue(null) };
    });

    it('asigna la estación elegible que devuelve el coordinador', async () => {
      pickStation.mockResolvedValue(4);
      prisma.service_stations.findFirst.mockResolvedValue({ id: 4 });
      // Se corta en la validación del servicio para aislar la asignación.
      await expect(service.open({ product_id: 10 } as any)).rejects.toMatchObject({
        response: expect.objectContaining({ error_code: 'STATION_001' }),
      });
      expect(pickStation).toHaveBeenCalledWith(prisma, expect.objectContaining({ storeId: 1, productId: 10, providerId: null }));
      const { startAt, endAt } = pickStation.mock.calls[0][1];
      expect(endAt.getTime() - startAt.getTime()).toBe(45 * 60_000);
      expect(prisma.service_stations.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: 4 }) }));
      expect(prisma.service_station_services.findFirst).toHaveBeenCalledWith({ where: { store_id: 1, station_id: 4, product_id: 10 } });
    });

    describe('carrera con otra atención por la estación elegida', () => {
      const opened = { id: 50, order_id: 60, station_id: 0, booking_id: null, status: 'open', access_token: 't', access_token_id: 1, access_expires_at: new Date(), email_delivery_status: 'no_email', access_url: null };
      beforeEach(() => {
        prisma.service_stations.findFirst.mockImplementation(({ where }: any) => Promise.resolve({ id: where.id }));
        prisma.service_station_services.findFirst.mockResolvedValue({ id: 1 });
        jest.spyOn(service as any, 'prepareIntake').mockResolvedValue({ templateId: null, values: [] });
        jest.spyOn(service as any, 'buildAccessUrl').mockResolvedValue(null);
        jest.spyOn(service as any, 'emit').mockImplementation(() => undefined);
      });

      it('si otra atención le gana la estación, toma la siguiente libre', async () => {
        pickStation.mockResolvedValueOnce(4).mockResolvedValueOnce(6);
        prisma.$transaction
          .mockRejectedValueOnce(new VendixHttpException(ErrorCodes.STATION_008))
          .mockResolvedValueOnce({ ...opened, station_id: 6 });

        await expect(service.open({ product_id: 10 } as any)).resolves.toMatchObject({ id: 50, station_id: 6 });
        expect(pickStation).toHaveBeenCalledTimes(2);
        expect(pickStation.mock.calls[0][1]).toMatchObject({ requireIdle: true });
        expect(pickStation.mock.calls[0][1].excludeStationIds).toBeUndefined();
        expect(pickStation.mock.calls[1][1]).toMatchObject({ requireIdle: true, excludeStationIds: [4] });
      });

      it('sin otra estación libre tras la carrera responde que no hay estación elegible', async () => {
        pickStation.mockResolvedValueOnce(4).mockResolvedValueOnce(null);
        prisma.$transaction.mockRejectedValueOnce(new VendixHttpException(ErrorCodes.STATION_008));

        await expect(service.open({ product_id: 10 } as any)).rejects.toMatchObject({
          response: expect.objectContaining({ error_code: 'STATION_009' }),
        });
        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      });

      it('con estación indicada no reintenta y conserva el conflicto', async () => {
        prisma.$transaction.mockRejectedValueOnce(new VendixHttpException(ErrorCodes.STATION_008));

        await expect(service.open({ station_id: 3, product_id: 10 } as any)).rejects.toMatchObject({
          response: expect.objectContaining({ error_code: 'STATION_008' }),
        });
        expect(pickStation).not.toHaveBeenCalled();
        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      });
    });

    it('sin estación elegible mantiene el error de siempre', async () => {
      pickStation.mockResolvedValue(null);
      await expect(service.open({ product_id: 10 } as any)).rejects.toMatchObject({
        response: expect.objectContaining({ error_code: 'STATION_009' }),
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('con estación indicada no asigna automáticamente', async () => {
      prisma.service_stations.findFirst.mockResolvedValue({ id: 3 });
      await expect(service.open({ station_id: 3, product_id: 10 } as any)).rejects.toMatchObject({
        response: expect.objectContaining({ error_code: 'STATION_001' }),
      });
      expect(pickStation).not.toHaveBeenCalled();
    });

    it('sin reserva, estación ni servicio sigue rechazando', async () => {
      await expect(service.open({} as any)).rejects.toMatchObject({
        response: expect.objectContaining({ error_code: 'STATION_009' }),
      });
      expect(pickStation).not.toHaveBeenCalled();
    });
  });
});


describe('ServiceSessionsService — próxima reserva y choques al extender', () => {
  let service: ServiceSessionsService;
  let prisma: any;

  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 1, user_id: 9, roles: ['admin'], permissions: [] } as any);
    prisma = {
      service_sessions: { findFirst: jest.fn() },
      service_subjects: { findMany: jest.fn().mockResolvedValue([]) },
      service_allocations: { findMany: jest.fn(), findFirst: jest.fn() },
      service_progress_events: { findMany: jest.fn().mockResolvedValue([]) },
      orders: { findFirst: jest.fn() },
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      store_settings: { findFirst: jest.fn().mockResolvedValue({ settings: {}, stores: { timezone: 'America/Bogota' } }) },
      // QUI-1192: findOne reads the store industries (kitchen flow gate).
      stores: { findFirst: jest.fn().mockResolvedValue({ industries: [] }) },
      // D9: findOne reads why the station cannot void the account (`void_blocked_reason`); nothing served here.
      order_items: { findFirst: jest.fn().mockResolvedValue(null) },
      production_orders: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn(),
    };
    service = new ServiceSessionsService(prisma, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, { send: jest.fn().mockResolvedValue(null) } as any, {} as any);
  });

  afterEach(() => jest.restoreAllMocks());

  describe('findOne', () => {
    const start = new Date('2026-11-05T01:00:00Z');
    const end = new Date('2026-11-05T03:00:00Z');
    beforeEach(() => {
      prisma.service_sessions.findFirst.mockResolvedValue({ id: 21, store_id: 1, station_id: 9, order_id: null, booking_id: null, status: 'open', opened_at: start });
      prisma.service_allocations.findMany.mockResolvedValue([{ id: 5, station_id: 9, session_id: 21, state: 'in_service', start_at: start, end_at: end, created_at: start }]);
      jest.spyOn(service as any, 'buildIntakeSummary').mockResolvedValue(null);
    });

    it('QUI-1192: expone si la tienda tiene el flujo de cocina y el estado de servicio de cada línea', async () => {
      prisma.service_sessions.findFirst.mockResolvedValue({ id: 21, store_id: 1, station_id: 9, order_id: 200, booking_id: null, status: 'open', opened_at: start });
      prisma.orders.findFirst.mockResolvedValue({ id: 200, state: 'draft', grand_total: 0, total_paid: 0, remaining_balance: 0, tip_amount: 0, users: null, order_items: [], payments: [] });
      prisma.stores.findFirst.mockResolvedValue({ industries: ['restaurant'] });
      jest.spyOn(service as any, 'buildDepositSummary').mockResolvedValue(null);
      jest.spyOn(service as any, 'buildChargeSummary').mockResolvedValue(null);
      const result: any = await service.findOne(21);
      expect(result.kitchen_enabled).toBe(true);
      expect(prisma.stores.findFirst).toHaveBeenCalledWith({ where: { id: 1 }, select: { industries: true } });
      const include = prisma.orders.findFirst.mock.calls[0][0].include.order_items.include;
      expect(include.delivered_by_user).toEqual({ select: { id: true, first_name: true, last_name: true } });
      expect(include.kitchen_ticket_items.orderBy).toEqual({ id: 'desc' });
      expect(include.products).toEqual({ select: { product_type: true } });

      prisma.stores.findFirst.mockResolvedValue({ industries: ['beauty'] });
      expect(((await service.findOne(21)) as any).kitchen_enabled).toBe(false);
    });

    it('D9: expone por qué la estación no puede cancelar (lo servido) leyendo las líneas que ya cargó, sin consultas extra', async () => {
      prisma.service_sessions.findFirst.mockResolvedValue({ id: 21, store_id: 1, station_id: 9, order_id: 200, booking_id: null, status: 'open', opened_at: start });
      const line = { id: 1, product_name: 'Gaseosa', cancelled_at: null, service_line_kind: null, delivered_at: new Date(), inventory_consumed_at_fire: false, kitchen_ticket_items: [], payments: [] };
      prisma.orders.findFirst.mockResolvedValue({ id: 200, state: 'draft', grand_total: 0, total_paid: 0, remaining_balance: 0, tip_amount: 0, users: null, order_items: [line], payments: [] });
      jest.spyOn(service as any, 'buildDepositSummary').mockResolvedValue(null);
      jest.spyOn(service as any, 'buildChargeSummary').mockResolvedValue(null);
      const result: any = await service.findOne(21);
      expect(result.void_blocked_reason).toBe('Gaseosa ya se entregó al cliente: cobra la cuenta y finaliza la atención, o cancela lo servido desde la orden.');
      expect(prisma.order_items.findFirst).not.toHaveBeenCalled();
      expect(prisma.production_orders.findFirst).not.toHaveBeenCalled();
      expect(prisma.orders.findFirst).toHaveBeenCalledTimes(1);

      // The same line cancelled from the order (or the whole account cancelled) no longer blocks the station.
      prisma.orders.findFirst.mockResolvedValue({ id: 200, state: 'draft', grand_total: 0, total_paid: 0, remaining_balance: 0, tip_amount: 0, users: null, order_items: [{ ...line, cancelled_at: new Date() }], payments: [] });
      expect(((await service.findOne(21)) as any).void_blocked_reason).toBeNull();
      prisma.orders.findFirst.mockResolvedValue({ id: 200, state: 'cancelled', grand_total: 0, total_paid: 0, remaining_balance: 0, tip_amount: 0, users: null, order_items: [line], payments: [] });
      expect(((await service.findOne(21)) as any).void_blocked_reason).toBeNull();
    });

    it('producción (revisión r8): marca la línea ya producida (por producto y variante) y lo da como motivo; sin líneas de producción no consulta', async () => {
      prisma.service_sessions.findFirst.mockResolvedValue({ id: 21, store_id: 1, station_id: 9, order_id: 200, booking_id: null, status: 'open', opened_at: start });
      const base = { cancelled_at: null, service_line_kind: null, delivered_at: null, inventory_consumed_at_fire: false, kitchen_ticket_items: [] };
      const lines = [
        { ...base, id: 1, product_name: 'Torta', product_id: 5, product_variant_id: null, fulfillment_destination: 'production' },
        { ...base, id: 2, product_name: 'Torta grande', product_id: 5, product_variant_id: 8, fulfillment_destination: 'production' },
      ];
      prisma.orders.findFirst.mockResolvedValue({ id: 200, state: 'draft', grand_total: 0, total_paid: 0, remaining_balance: 0, tip_amount: 0, users: null, order_items: lines, payments: [] });
      prisma.production_orders.findMany.mockResolvedValue([{ product_id: 5, product_variant_id: null }]);
      jest.spyOn(service as any, 'buildDepositSummary').mockResolvedValue(null);
      jest.spyOn(service as any, 'buildChargeSummary').mockResolvedValue(null);
      const result: any = await service.findOne(21);
      expect(result.order.order_items.map((line: any) => line.produced)).toEqual([true, false]);
      // The trash reason comes from the same function `removeItem` throws.
      expect(result.order.order_items.map((line: any) => line.remove_blocked_reason)).toEqual(['Torta ya se produjo; no se puede quitar de la cuenta.', null]);
      expect(result.void_blocked_reason).toBe('Producción ya terminó un pedido de esta cuenta: cobra la cuenta y finaliza la atención, o cancela lo servido desde la orden.');
      expect(prisma.production_orders.findFirst).not.toHaveBeenCalled();

      prisma.production_orders.findMany.mockClear();
      prisma.orders.findFirst.mockResolvedValue({ id: 200, state: 'draft', grand_total: 0, total_paid: 0, remaining_balance: 0, tip_amount: 0, users: null, order_items: [{ ...lines[0], fulfillment_destination: null }], payments: [] });
      expect(((await service.findOne(21)) as any).void_blocked_reason).toBeNull();
      expect(prisma.production_orders.findMany).not.toHaveBeenCalled();
    });

    it('revisión r11: marca el servicio con el que se abrió la atención (no se entrega); otro servicio agregado sí sigue el flujo', async () => {
      prisma.service_sessions.findFirst.mockResolvedValue({ id: 21, store_id: 1, station_id: 9, order_id: 200, booking_id: null, product_id: 5, status: 'open', opened_at: start });
      const base = { cancelled_at: null, delivered_at: null, inventory_consumed_at_fire: false, kitchen_ticket_items: [], fulfillment_destination: null };
      const lines = [
        { ...base, id: 1, product_name: 'Alquiler', product_id: 9, item_type: 'service', service_line_kind: 'rental' },
        { ...base, id: 2, product_name: 'Lavado', product_id: 5, item_type: 'service', service_line_kind: null },
        { ...base, id: 3, product_name: 'Lavado', product_id: 5, item_type: 'service', service_line_kind: null },
        { ...base, id: 4, product_name: 'Gaseosa', product_id: 7, item_type: 'physical', service_line_kind: null },
      ];
      prisma.orders.findFirst.mockResolvedValue({ id: 200, state: 'draft', grand_total: 0, total_paid: 0, remaining_balance: 0, tip_amount: 0, users: null, order_items: lines, payments: [] });
      jest.spyOn(service as any, 'buildDepositSummary').mockResolvedValue(null);
      jest.spyOn(service as any, 'buildChargeSummary').mockResolvedValue(null);
      const result: any = await service.findOne(21);
      expect(result.order.order_items.map((line: any) => line.is_main_service)).toEqual([false, true, false, false]);
    });

    it('expone opened_at, planned_end_at y la próxima reserva de la misma estación (sin la propia)', async () => {
      prisma.service_allocations.findFirst.mockResolvedValue({
        id: 6,
        booking_id: 44,
        start_at: new Date('2026-11-05T07:00:00Z'),
        booking: { customer: { first_name: 'Ana', last_name: 'Pérez' } },
      });
      const result: any = await service.findOne(21);
      expect(result.opened_at).toEqual(start);
      expect(result.planned_end_at).toBe(end.toISOString());
      expect(result.next_reservation).toEqual({ start_at: '2026-11-05T07:00:00.000Z', booking_id: 44, customer_name: 'Ana Pérez' });
      expect(prisma.service_allocations.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({
          store_id: 1,
          station_id: 9,
          id: { not: 5 },
          state: { in: ['held', 'payment_pending', 'confirmed', 'in_service'] },
          start_at: { gt: start },
        }),
        orderBy: { start_at: 'asc' },
      }));
    });

    it('QUI-1170: la orden trae sus pagos con el método para el resumen de la sesión', async () => {
      prisma.service_allocations.findFirst.mockResolvedValue(null);
      prisma.service_sessions.findFirst.mockResolvedValue({ id: 21, store_id: 1, station_id: 9, order_id: 300, booking_id: null, status: 'open', opened_at: start });
      prisma.orders.findFirst.mockResolvedValue(null);
      await service.findOne(21);
      expect(prisma.orders.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: 300, store_id: 1 },
        include: expect.objectContaining({
          payments: expect.objectContaining({
            select: expect.objectContaining({
              amount: true,
              state: true,
              store_payment_method: expect.anything(),
            }),
          }),
        }),
      }));
    });

    it('P3-b: el pago por transferencia expone solo los últimos 4 dígitos de la cuenta, nunca el número completo', async () => {
      prisma.service_allocations.findFirst.mockResolvedValue(null);
      prisma.service_sessions.findFirst.mockResolvedValue({ id: 21, store_id: 1, station_id: 9, order_id: 300, booking_id: null, rental_order_id: null, status: 'open', opened_at: start });
      prisma.orders.findFirst.mockResolvedValue({
        id: 300, state: 'draft', customer_id: null, grand_total: 0, total_paid: 0, remaining_balance: 0, tip_amount: 0, order_items: [], users: null,
        payments: [{ id: 1, amount: 100, state: 'succeeded', created_at: start, store_payment_method: null, bank_account: { name: 'Ahorros', bank_name: 'Bancolombia', account_number: '123456789012' } }],
      });
      const result: any = await service.findOne(21);
      expect(result.order.payments[0].bank_account).toEqual({ name: 'Ahorros', bank_name: 'Bancolombia', account_last4: '9012' });
      expect(JSON.stringify(result)).not.toContain('123456789012');
    });

    it('sin otra reserva devuelve next_reservation null', async () => {
      prisma.service_allocations.findFirst.mockResolvedValue(null);
      const result: any = await service.findOne(21);
      expect(result.next_reservation).toBeNull();
    });
  });

  describe('extend — mensaje de choque', () => {
    it('nombra la hora local del inicio conflictivo en STATION_002', async () => {
      const now = Date.now();
      const tx: any = {
        service_sessions: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        service_allocations: {
          findFirst: jest.fn()
            .mockResolvedValueOnce({ id: 5, station_id: 9, provider_id: null, start_at: new Date(now - 3_600_000), end_at: new Date(now + 3_600_000) })
            .mockResolvedValueOnce({ id: 6, start_at: new Date('2026-11-05T07:00:00Z') }),
          updateMany: jest.fn(),
        },
      };
      prisma.$transaction.mockImplementation((fn: any) => fn(tx));
      const releaseNonOccupyingAllocations = jest.fn().mockResolvedValue(0);
      (service as any).allocationCoordinator = { releaseNonOccupyingAllocations };
      jest.spyOn(service, 'findOne').mockResolvedValue({ id: 21, status: 'open' } as any);
      await expect(service.extend(21, new Date(now + 5 * 3_600_000))).rejects.toMatchObject({
        errorCode: 'STATION_002',
        response: expect.objectContaining({ message: expect.stringContaining('02:00') }),
      });
      expect(tx.service_allocations.updateMany).not.toHaveBeenCalled();
      // QUI-1151: the stale rows of the added time are released first, never the session's own.
      expect(releaseNonOccupyingAllocations).toHaveBeenCalledWith(tx, {
        storeId: 1,
        stationId: 9,
        providerId: null,
        startAt: new Date(now - 3_600_000),
        endAt: new Date(now + 5 * 3_600_000),
        excludeAllocationId: 5,
      });
      // The conflict check reads the same "occupied" rule.
      expect(tx.service_allocations.findFirst.mock.calls[1][0].where.AND).toEqual([ALLOCATION_OF_OCCUPYING_BOOKING]);
    });

    it('QUI-1151: extiende sobre la asignación de una orden cancelada (la libera) y no sobre una reserva viva', async () => {
      const now = Date.now();
      const own = { id: 5, store_id: 1, station_id: 9, provider_id: null, booking_id: null, session_id: 21, booking: null, expires_at: null, state: 'in_service', start_at: new Date(now - 3_600_000), end_at: new Date(now + 3_600_000) };
      const later = (id: number, booking: any) => ({ id, store_id: 1, station_id: 9, provider_id: null, booking_id: 40 + id, session_id: null, booking, expires_at: null, state: 'confirmed', start_at: new Date(now + 2 * 3_600_000), end_at: new Date(now + 3 * 3_600_000) });
      const run = async (rows: any[]) => {
        const tx: any = {
          service_sessions: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
          service_allocations: {
            findFirst: jest.fn(async ({ where }: any) => rows.find((row) => matchesWhere(row, where)) ?? null),
            updateMany: jest.fn(async ({ where, data }: any) => {
              const hit = rows.filter((row) => matchesWhere(row, where));
              hit.forEach((row) => Object.assign(row, data));
              return { count: hit.length };
            }),
          },
          service_session_tokens: { updateMany: jest.fn() },
          service_progress_events: { create: jest.fn() },
        };
        prisma.$transaction.mockImplementation((fn: any) => fn(tx));
        (service as any).allocationCoordinator = new ServiceAllocationCoordinator({} as any, {} as any);
        (service as any).notifications = { push: jest.fn() };
        jest.spyOn(service, 'findOne').mockResolvedValue({ id: 21, status: 'open' } as any);
        return service.extend(21, new Date(now + 4 * 3_600_000));
      };

      const freed = [{ ...own }, later(6, { status: 'confirmed', order_id: 70, order: { state: 'cancelled' } })];
      await expect(run(freed)).resolves.toMatchObject({ id: 21 });
      expect(freed[0].end_at).toEqual(new Date(now + 4 * 3_600_000));
      expect(freed[1].state).toBe('cancelled');

      const busy = [{ ...own }, later(7, { status: 'confirmed', order_id: 71, order: { state: 'created' } })];
      await expect(run(busy)).rejects.toMatchObject({ errorCode: 'STATION_002' });
      expect(busy[0].end_at).toEqual(new Date(now + 3_600_000));
      expect(busy[1].state).toBe('confirmed');
    });
  });
});

describe('ServiceSessionsService — anticipo consumible de la estación', () => {
  let service: ServiceSessionsService;
  let prisma: any;
  let deposits: Record<string, jest.Mock>;
  let orderFlow: {
    settlePaidServiceSessionOrder: jest.Mock; invoicePaidBookingRentalOrder: jest.Mock;
    markSaleReadyToCloseInTx: jest.Mock; closeMarkedSale: jest.Mock;
  };
  let events: { emit: jest.Mock };
  let shippingTax: { taxRowsForCategory: jest.Mock };
  let cashGate: { assertSessionForSales: jest.Mock };
  let moduleRef: { get: jest.Mock };

  const RULES = { id: 3, deposit_policy: 'required', deposit_amount: 400000, deposit_exhausted_policy: 'recharge', leftover_policy: 'minimum_spend' };
  const balance = (received: number, applied = 0) => ({ received, applied, refunded: 0, released: 0, balance: received - applied });

  beforeEach(() => {
    // QUI-1192 r1: the cancel/no-show «already served» guard has its own tests (service-sessions.delivery.spec.ts).
    jest.spyOn(ServiceSessionsService.prototype as any, 'assertNothingServedBeforeVoid').mockResolvedValue(undefined);
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 1, user_id: 9, roles: ['admin'], permissions: [] } as any);
    deposits = {
      balanceOf: jest.fn().mockResolvedValue(balance(0)),
      balanceOfInTx: jest.fn().mockResolvedValue(balance(0)),
      receiveInTx: jest.fn().mockResolvedValue({ created: true, deposit: { id: 1 }, event: { deposit_id: 1 } }),
      linkBookingToSessionInTx: jest.fn().mockResolvedValue(0),
      applyToOrderInTx: jest.fn(),
      refundInTx: jest.fn().mockResolvedValue({ created: true, deposit: { id: 3 }, amount: 0, event: { deposit_id: 3 } }),
      releaseInTx: jest.fn().mockResolvedValue({ created: true, deposit: { id: 4 }, amount: 0 }),
      announceReceived: jest.fn(),
      announceRefunded: jest.fn(),
    };
    orderFlow = {
      settlePaidServiceSessionOrder: jest.fn().mockResolvedValue(undefined),
      invoicePaidBookingRentalOrder: jest.fn().mockResolvedValue(undefined),
      markSaleReadyToCloseInTx: jest.fn().mockResolvedValue(false),
      closeMarkedSale: jest.fn().mockResolvedValue(undefined),
    };
    events = { emit: jest.fn() };
    shippingTax = { taxRowsForCategory: jest.fn().mockResolvedValue([]) };
    cashGate = { assertSessionForSales: jest.fn().mockResolvedValue(undefined) };
    moduleRef = { get: jest.fn((token: unknown) => { if (token === SessionsService) return cashGate; throw new Error('not found'); }) };
    prisma = {
      $transaction: jest.fn(),
      service_sessions: { findFirst: jest.fn() },
      orders: { findFirst: jest.fn() },
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      stores: { findFirst: jest.fn().mockResolvedValue({ industries: [] }) },
      // D9: findOne reads `void_blocked_reason`; nothing served in these accounts.
      order_items: { findFirst: jest.fn().mockResolvedValue(null) },
      production_orders: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    service = new ServiceSessionsService(
      prisma, { push: jest.fn() } as any, { getStoreCurrency: jest.fn().mockResolvedValue('COP') } as any, {} as any, {} as any, {} as any, {} as any, {} as any,
      {} as any, {} as any, {} as any, shippingTax as any, deposits as any, orderFlow as any, events as any, moduleRef as any,
      { send: jest.fn().mockResolvedValue(null) } as any,
      {} as any,
    );
    jest.spyOn(service as any, 'emit').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  /** In-memory order of a station session: the lines, the budgets and the paid totals the helpers read. */
  const buildOrderTx = (lines: Array<{ name: string; gross: number; kind?: string | null }>, extra: { budgets?: any[]; customer_id?: number | null; state?: string } = {}) => {
    const items: any[] = lines.map((line, i) => ({
      id: i + 1, product_name: line.name, product_id: 5, quantity: 1, total_price: line.gross, final_unit_price: line.gross,
      tax_amount_item: 0, weight: null, price_unit_quantity: null, service_line_kind: line.kind ?? null, cancelled_at: null, order_item_taxes: [],
    }));
    const order: any = { customer_id: extra.customer_id === undefined ? 5 : extra.customer_id, currency: 'COP', total_paid: 0, grand_total: 0, tip_amount: 0 };
    order.grand_total = lines.reduce((sum, line) => sum + line.gross, 0);
    const budgets: any[] = extra.budgets ?? [];
    const tx: any = {
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      $queryRaw: jest.fn().mockResolvedValue([{ id: 200, state: extra.state ?? 'draft' }]),
      orders: {
        findFirst: jest.fn(() => Promise.resolve({ ...order })),
        findUnique: jest.fn(() => Promise.resolve({ total_paid: order.total_paid, discount_amount: 0, tip_amount: order.tip_amount })),
        update: jest.fn(({ data }: any) => { Object.assign(order, data); return Promise.resolve({ store_id: 1, service_session_id: 30 }); }),
      },
      order_items: {
        findMany: jest.fn(() => Promise.resolve(items.filter((i) => !i.cancelled_at))),
        findFirst: jest.fn(({ where }: any) => Promise.resolve(where.service_line_kind ? items.find((i) => i.service_line_kind === where.service_line_kind && !i.cancelled_at) ?? null : null)),
        create: jest.fn(({ data }: any) => { const row = { id: items.length + 1, weight: null, price_unit_quantity: null, cancelled_at: null, order_item_taxes: [], ...data }; items.push(row); return Promise.resolve(row); }),
        update: jest.fn(),
        delete: jest.fn(({ where }: any) => { items.splice(items.findIndex((i) => i.id === where.id), 1); return Promise.resolve({}); }),
      },
      order_item_taxes: { deleteMany: jest.fn() },
      service_stations: { findFirst: jest.fn().mockResolvedValue({ name: 'Cava', rental_block_minutes: null, rental_block_price: null, reservation_fee_tax_category_id: null }) },
      service_sessions: { findFirst: jest.fn().mockResolvedValue({ settled_at: null, status: 'open', deposit_policy: 'required', deposit_exhausted_policy: 'recharge' }), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      service_budgets: {
        findFirst: jest.fn(() => Promise.resolve(budgets.length ? budgets[budgets.length - 1] : null)),
        create: jest.fn(({ data }: any) => { budgets.push(data); return Promise.resolve(data); }),
      },
      service_progress_events: { create: jest.fn() },
      service_allocations: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    prisma.$transaction.mockImplementation((fn: any) => fn(tx));
    return { tx, items, order, budgets };
  };

  describe('depositQuote — datos para explicar el anticipo (QUI-1283)', () => {
    const station = {
      deposit_policy: 'required', deposit_amount: 50000, deposit_amount_mode: 'fixed', deposit_percent: null,
      leftover_policy: 'refund_or_credit', rental_at_start_same_account: true, pricing_mode: 'per_block',
      rental_billing_mode: 'elapsed', rental_charge_timing: 'at_close', rental_block_minutes: null, rental_block_price: null,
    };
    const product = {
      id: 7, base_price: 100000, sale_price: null, is_on_sale: false, service_pricing_type: null,
      service_duration_minutes: 60, rental_pricing_mode: null,
    };
    const quote = (over: Record<string, unknown> = {}) => {
      prisma.service_stations = { findFirst: jest.fn().mockResolvedValue({ ...station, ...over }) };
      prisma.products = { findFirst: jest.fn().mockResolvedValue(product) };
      return service.depositQuote({ station_id: 3, product_id: 7 } as any);
    };

    it('servicio con precio: el anticipo paga parte de ese valor', async () => {
      await expect(quote()).resolves.toEqual({ policy: 'required', minimum_amount: 50000, total_amount: 100000, covered_amount: 100000 });
    });

    it('consumo mínimo más alquiler: el alquiler suma al total, pero el anticipo no lo cubre', async () => {
      await expect(
        quote({ leftover_policy: 'minimum_spend', rental_block_minutes: 60, rental_block_price: 80000 }),
      ).resolves.toEqual({ policy: 'required', minimum_amount: 50000, total_amount: 180000, covered_amount: 100000 });
    });
  });

  describe('open — anticipo (S4/S5)', () => {
    let tx: any;
    let sessionCreate: jest.Mock;
    let orderCreate: jest.Mock;
    const stub = (station: Record<string, unknown>) => {
      prisma.service_stations = { findFirst: jest.fn().mockResolvedValue(station) };
      prisma.service_station_services = { findFirst: jest.fn().mockResolvedValue({ id: 1 }) };
      prisma.products = { findFirst: jest.fn().mockResolvedValue({ id: 10, name: 'Cava', base_price: 0, product_type: 'service', state: 'active', service_duration_minutes: 60 }) };
      prisma.users = { findFirst: jest.fn().mockResolvedValue({ id: 5 }) };
      prisma.bookings = { findFirst: jest.fn() };
      prisma.service_allocations = { findFirst: jest.fn() };
      (service as any).allocationCoordinator = { allocateSession: jest.fn(), transferBookingToSession: jest.fn() };
      (service as any).sessionAccess = { createAccessToken: jest.fn().mockResolvedValue({ token: 't', token_id: 1, expires_at: new Date() }) };
      jest.spyOn(service as any, 'prepareIntake').mockResolvedValue(null);
      jest.spyOn(service as any, 'persistIntake').mockResolvedValue(undefined);
      jest.spyOn(service as any, 'buildAccessUrl').mockResolvedValue(null);
      const built = buildOrderTx([]);
      tx = built.tx;
      sessionCreate = jest.fn().mockResolvedValue({ id: 30 });
      orderCreate = jest.fn().mockResolvedValue({ id: 200 });
      tx.service_sessions = { create: sessionCreate, updateMany: jest.fn(), findFirst: jest.fn().mockResolvedValue(null) };
      tx.orders.create = orderCreate;
      tx.order_items.updateMany = jest.fn();
      tx.product_tax_assignments = { findMany: jest.fn().mockResolvedValue([]) };
      tx.bookings = { updateMany: jest.fn().mockResolvedValue({ count: 1 }), findFirst: jest.fn().mockResolvedValue(null) };
      tx.orders.updateMany = jest.fn().mockResolvedValue({ count: 1 });
      tx.invoices = { findFirst: jest.fn().mockResolvedValue(null) };
      // QUI-1166 P2-7: no payment link / prepay request open on the booking order by default.
      tx.payment_requests = { findFirst: jest.fn().mockResolvedValue(null) };
      tx.payment_links = { findFirst: jest.fn().mockResolvedValue(null) };
      return built;
    };
    const walkIn = { station_id: 3, product_id: 10, customer_id: 5 };

    it('con política required y sin anticipo ni saldo de la reserva no abre y nombra el mínimo', async () => {
      stub(RULES);
      await expect(service.open(walkIn as any)).rejects.toMatchObject({
        response: expect.objectContaining({ error_code: 'SERVICE_DEPOSIT_008', message: expect.stringContaining('$400.000') }),
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('con política required exige un cliente identificado', async () => {
      stub(RULES);
      await expect(service.open({ station_id: 3, product_id: 10, deposit: { amount: 400000, method: 'cash', request_id: 'req-open-1' } } as any)).rejects.toMatchObject({
        response: expect.objectContaining({ error_code: 'SERVICE_DEPOSIT_002' }),
      });
    });

    it('un anticipo menor al mínimo tampoco abre', async () => {
      stub(RULES);
      await expect(service.open({ ...walkIn, deposit: { amount: 399999, method: 'cash', request_id: 'req-open-1' } } as any)).rejects.toMatchObject({
        response: expect.objectContaining({ error_code: 'SERVICE_DEPOSIT_008' }),
      });
    });

    it('rechaza un anticipo en una estación que no lo maneja', async () => {
      stub({ id: 3, deposit_policy: 'none', deposit_amount: null, deposit_exhausted_policy: 'overflow', leftover_policy: 'refund_or_credit' });
      await expect(service.open({ ...walkIn, deposit: { amount: 10000, method: 'cash', request_id: 'req-open-1' } } as any)).rejects.toMatchObject({
        response: expect.objectContaining({ error_code: 'SERVICE_DEPOSIT_011' }),
      });
    });

    it('con el anticipo recibido abre: copia las reglas, recibe en la misma transacción y topa la cuenta (recarga)', async () => {
      const { budgets } = stub(RULES);
      deposits.balanceOfInTx.mockResolvedValue(balance(400000));
      const input = { ...walkIn, deposit: { amount: 400000, method: 'cash', request_id: 'req-open-1' } };
      await expect(service.open(input as any)).resolves.toMatchObject({ id: 30, order_id: 200, status: 'open' });
      expect(sessionCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({ deposit_policy: 'required', deposit_required_amount: 400000, deposit_exhausted_policy: 'recharge', leftover_policy: 'minimum_spend' }),
      });
      expect(deposits.receiveInTx).toHaveBeenCalledWith(tx, expect.objectContaining({
        store_id: 1, customer_id: 5, session_id: 30, booking_id: null, amount: 400000, method: 'cash', request_id: 'req-open-1', user_id: 9,
      }));
      const cap = budgets[budgets.length - 1];
      expect(cap).toMatchObject({ session_id: 30, is_system: false, currency: 'COP' });
      expect(Number(cap.amount)).toBe(400000);
      expect(deposits.announceReceived).toHaveBeenCalledWith({ deposit_id: 1 });
    });

    it('en modo desborde (overflow) recibe el anticipo pero no escribe tope', async () => {
      const { budgets } = stub({ ...RULES, deposit_exhausted_policy: 'overflow' });
      deposits.balanceOfInTx.mockResolvedValue(balance(400000));
      await service.open({ ...walkIn, deposit: { amount: 400000, method: 'cash', request_id: 'req-open-1' } } as any);
      expect(deposits.receiveInTx).toHaveBeenCalled();
      expect(budgets.every((b) => b.is_system === true)).toBe(true);
    });

    it('la llegada de una reserva con el anticipo ya pagado abre sin recibir otro, lo vincula y la orden va por POS', async () => {
      stub(RULES);
      prisma.bookings.findFirst.mockResolvedValue({ id: 7, status: 'confirmed', customer_id: 5, product_id: 10, channel: 'ecommerce', order_id: null, checked_in_at: null, customer: { email: null } });
      prisma.service_allocations.findFirst.mockResolvedValue({ id: 3, state: 'confirmed', station_id: 3, provider_id: null, end_at: new Date(Date.now() + 3_600_000) });
      prisma.service_sessions.findFirst.mockResolvedValue(null);
      deposits.balanceOf.mockResolvedValue(balance(400000));
      deposits.balanceOfInTx.mockResolvedValue(balance(400000));
      await expect(service.open({ booking_id: 7 } as any)).resolves.toMatchObject({ id: 30, booking_id: 7 });
      expect(deposits.receiveInTx).not.toHaveBeenCalled();
      expect(deposits.linkBookingToSessionInTx).toHaveBeenCalledWith(tx, 7, 30, 1);
      expect(orderCreate.mock.calls[0][0].data).toMatchObject({ channel: 'pos' });
    });

    it('cierre S1/S3: una atención nueva nace con el anticipo como pago de su cuenta (deposit_on_order) y lo lleva a su orden', async () => {
      stub(RULES);
      deposits.balanceOfInTx.mockResolvedValue(balance(400000));
      await service.open({ ...walkIn, deposit: { amount: 400000, method: 'cash', request_id: 'req-open-2' } } as any);
      expect(sessionCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ deposit_on_order: true }) });
      expect(deposits.moveToOrderInTx).toHaveBeenCalledWith(tx, { store_id: 1, booking_id: null, session_id: 30, order_id: 200, user_id: 9 });
    });

    it('cierre S3: una reserva que ya tenía el anticipo en la billetera abre con el flujo anterior (sin migrar datos)', async () => {
      stub(RULES);
      prisma.bookings.findFirst.mockResolvedValue({ id: 7, status: 'confirmed', customer_id: 5, product_id: 10, channel: 'pos', order_id: null, checked_in_at: null, customer: { email: null } });
      prisma.service_allocations.findFirst.mockResolvedValue({ id: 3, state: 'confirmed', station_id: 3, provider_id: null, end_at: new Date(Date.now() + 3_600_000) });
      prisma.service_sessions.findFirst.mockResolvedValue(null);
      deposits.balanceOf.mockResolvedValue(balance(400000));
      deposits.balanceOfInTx.mockResolvedValue(balance(400000));
      deposits.bookingHoldsWalletDepositsInTx.mockResolvedValue(true);
      await service.open({ booking_id: 7 } as any);
      expect(sessionCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ deposit_on_order: false }) });
      expect(deposits.moveToOrderInTx).not.toHaveBeenCalled();
    });

    describe('QUI-1167 — estación sin servicio ni proveedor', () => {
      it('una estación service_optional abre sin servicio: sesión sin producto, orden propia y sin línea de servicio', async () => {
        stub({ id: 3, service_optional: true });
        prisma.service_station_providers = { findFirst: jest.fn().mockResolvedValue(null) }; // sin personal
        await expect(service.open({ station_id: 3 } as any)).resolves.toMatchObject({ id: 30, order_id: 200, status: 'open' });
        expect(sessionCreate.mock.calls[0][0].data).toMatchObject({ station_id: 3, product_id: null });
        expect(prisma.products.findFirst).not.toHaveBeenCalled();
        expect(tx.order_items.create).not.toHaveBeenCalled();
        expect((service as any).allocationCoordinator.allocateSession).toHaveBeenCalledWith(tx, expect.objectContaining({ stationId: 3, providerId: null }));
      });

      it('P2-3: sin servicio, una estación con personal activo y sin «Usar sin responsable» exige el responsable', async () => {
        stub({ id: 3, service_optional: true, provider_optional: false });
        prisma.service_station_providers = { findFirst: jest.fn().mockResolvedValue({ id: 1 }) };
        await expect(service.open({ station_id: 3 } as any)).rejects.toMatchObject({
          response: expect.objectContaining({ error_code: 'STATION_001', message: 'Esta estación exige un responsable. Elige quién la atiende.' }),
        });
        expect(prisma.service_station_providers.findFirst).toHaveBeenCalledWith(expect.objectContaining({
          where: { store_id: 1, station_id: 3, provider: { is_active: true } },
        }));
        expect(prisma.$transaction).not.toHaveBeenCalled();
      });

      it('P2-3: sin servicio y con «Usar sin responsable» abre sin responsable aunque la estación tenga personal', async () => {
        stub({ id: 3, service_optional: true, provider_optional: true });
        prisma.service_station_providers = { findFirst: jest.fn().mockResolvedValue({ id: 1 }) };
        await expect(service.open({ station_id: 3 } as any)).resolves.toMatchObject({ id: 30 });
        expect(prisma.service_station_providers.findFirst).not.toHaveBeenCalled();
      });

      it('P2-3 no regresión: con servicio y sin responsable abre como siempre en una estación con personal', async () => {
        stub({ id: 3, service_optional: true, provider_optional: false });
        prisma.service_station_providers = { findFirst: jest.fn().mockResolvedValue({ id: 1 }) };
        await expect(service.open({ station_id: 3, product_id: 10 } as any)).resolves.toMatchObject({ id: 30 });
        expect(prisma.service_station_providers.findFirst).not.toHaveBeenCalled();
      });

      it('P1-1: iniciar una reserva sin servicio abre la sesión sin servicio sobre la estación de la reserva', async () => {
        stub({ id: 3, service_optional: true, provider_optional: false });
        prisma.service_station_providers = { findFirst: jest.fn().mockResolvedValue({ id: 1 }) };
        prisma.bookings.findFirst.mockResolvedValue({ id: 8, status: 'confirmed', customer_id: 5, product_id: null, quoted_amount: null, channel: 'pos', order_id: null, checked_in_at: null, customer: { email: null } });
        prisma.service_allocations.findFirst.mockResolvedValue({ id: 3, state: 'confirmed', station_id: 3, provider_id: null, end_at: new Date(Date.now() + 3_600_000) });
        prisma.service_sessions.findFirst.mockResolvedValue(null);
        await expect(service.open({ booking_id: 8 } as any)).resolves.toMatchObject({ id: 30, booking_id: 8 });
        expect(sessionCreate.mock.calls[0][0].data).toMatchObject({ station_id: 3, product_id: null, booking_id: 8 });
        expect(prisma.products.findFirst).not.toHaveBeenCalled();
        // The booking already decided its responsible person: the walk-in rule is not re-applied.
        expect(prisma.service_station_providers.findFirst).not.toHaveBeenCalled();
        expect(tx.order_items.create).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ item_type: 'service' }) }));
      });

      it('P1-1: una reserva sin servicio en una estación que ya no tiene la marca no se inicia', async () => {
        stub({ id: 3, service_optional: false });
        prisma.bookings.findFirst.mockResolvedValue({ id: 8, status: 'confirmed', customer_id: 5, product_id: null, quoted_amount: null, channel: 'pos', order_id: null, checked_in_at: null, customer: { email: null } });
        prisma.service_allocations.findFirst.mockResolvedValue({ id: 3, state: 'confirmed', station_id: 3, provider_id: null, end_at: new Date(Date.now() + 3_600_000) });
        prisma.service_sessions.findFirst.mockResolvedValue(null);
        await expect(service.open({ booking_id: 8 } as any)).rejects.toMatchObject({ errorCode: 'STATION_001' });
        expect(prisma.$transaction).not.toHaveBeenCalled();
      });

      it('P2-5: la orden de una reserva con servicio se valida con el servicio de la reserva (bookingOrderTakeable)', async () => {
        stub({ id: 3 });
        prisma.bookings.findFirst.mockResolvedValue({ id: 7, status: 'confirmed', customer_id: 5, product_id: 10, quoted_amount: null, channel: 'pos', order_id: 500, checked_in_at: null, customer: { email: null } });
        prisma.service_allocations.findFirst.mockResolvedValue({ id: 3, state: 'confirmed', station_id: 3, provider_id: null, end_at: new Date(Date.now() + 3_600_000) });
        prisma.service_sessions.findFirst.mockResolvedValue(null);
        const order = { id: 500, state: 'created', service_session_id: null, channel: 'pos', delivery_type: 'direct_delivery', grand_total: 0, payments: [] };
        tx.orders.findFirst = jest.fn().mockResolvedValue(order);
        tx.order_items.findFirst = jest.fn().mockResolvedValue(null);
        const takeable = jest.spyOn(service as any, 'bookingOrderTakeable').mockRejectedValue(new Error('stop-after-takeable'));
        await expect(service.open({ booking_id: 7 } as any)).rejects.toThrow('stop-after-takeable');
        expect(takeable).toHaveBeenCalledWith(tx, 1, order, 7, 10);
      });

      it('P2-5: bookingOrderTakeable sin servicio solo acepta como propia la línea de alquiler', async () => {
        const order = { id: 500, state: 'created', service_session_id: null, channel: 'pos', delivery_type: 'direct_delivery', payments: [] };
        const txq: any = {
          bookings: { findFirst: jest.fn().mockResolvedValue(null) },
          order_items: { findFirst: jest.fn().mockResolvedValue(null) },
          payment_requests: { findFirst: jest.fn().mockResolvedValue(null) },
          payment_links: { findFirst: jest.fn().mockResolvedValue(null) },
        };
        jest.spyOn(service as any, 'hasLiveInvoice').mockResolvedValue(false);
        await expect((service as any).bookingOrderTakeable(txq, 1, order, 8, null)).resolves.toBe('yes');
        expect(txq.order_items.findFirst.mock.calls[0][0].where).toEqual({
          order_id: 500, cancelled_at: null,
          OR: [{ product_id: { not: null } }, { service_line_kind: { not: 'rental' } }, { service_line_kind: null }],
        });
        await (service as any).bookingOrderTakeable(txq, 1, order, 7, 10);
        expect(txq.order_items.findFirst.mock.calls[1][0].where).toEqual({
          order_id: 500, cancelled_at: null, OR: [{ product_id: null }, { product_id: { not: 10 } }],
        });
      });

      it('una estación sin la marca sigue exigiendo el servicio (regla previa)', async () => {
        stub({ id: 3 });
        await expect(service.open({ station_id: 3 } as any)).rejects.toMatchObject({
          response: expect.objectContaining({ error_code: 'STATION_001', message: 'El walk-in requiere un servicio.' }),
        });
        expect(prisma.$transaction).not.toHaveBeenCalled();
      });

      describe('walk-in POS con anticipo en una estación sin servicios vinculados (bug prod 6-dic)', () => {
        // Cava Nova 11: sin servicios, anticipo obligatorio de $400.000 y sin la marca service_optional.
        const CAVA = { ...RULES, id: 12, service_optional: false, provider_optional: false };
        const payload = {
          station_id: 12, customer_id: 5,
          deposit: { amount: 400000, method: 'cash', store_payment_method_id: 195, request_id: 'req-walkin-1' },
          subject: { subject_type: 'person', label: 'Cliente' },
        };

        it('abre sin servicio y recibe el anticipo como pago (método, caja y cuenta topada)', async () => {
          const { budgets } = stub(CAVA);
          tx.service_subjects = { create: jest.fn() };
          prisma.service_station_services = { findFirst: jest.fn().mockResolvedValue(null) }; // sin servicios
          prisma.service_station_providers = { findFirst: jest.fn().mockResolvedValue(null) }; // sin personal
          deposits.balanceOfInTx.mockResolvedValue(balance(400000));
          await expect(service.open(payload as any)).resolves.toMatchObject({ id: 30, order_id: 200, status: 'open' });
          expect(prisma.service_station_services.findFirst).toHaveBeenCalledWith({ where: { store_id: 1, station_id: 12 }, select: { id: true } });
          expect(sessionCreate.mock.calls[0][0].data).toMatchObject({ station_id: 12, product_id: null, deposit_policy: 'required' });
          expect(cashGate.assertSessionForSales).toHaveBeenCalledWith(9);
          expect(deposits.receiveInTx).toHaveBeenCalledWith(tx, expect.objectContaining({
            session_id: 30, customer_id: 5, amount: 400000, method: 'cash', store_payment_method_id: 195, request_id: 'req-walkin-1', user_id: 9,
          }));
          expect(deposits.announceReceived).toHaveBeenCalledWith({ deposit_id: 1 });
          expect(Number(budgets[budgets.length - 1].amount)).toBe(400000);
          expect(tx.service_subjects.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ session_id: 30, label: 'Cliente' }) }));
        });

        it('sin el anticipo obligatorio no abre y nombra el mínimo', async () => {
          stub(CAVA);
          prisma.service_station_services = { findFirst: jest.fn().mockResolvedValue(null) };
          prisma.service_station_providers = { findFirst: jest.fn().mockResolvedValue(null) };
          await expect(service.open({ station_id: 12, customer_id: 5 } as any)).rejects.toMatchObject({
            response: expect.objectContaining({ error_code: 'SERVICE_DEPOSIT_008', message: expect.stringContaining('$400.000') }),
          });
          expect(prisma.$transaction).not.toHaveBeenCalled();
        });

        it('con personal activo y sin responsable da el mensaje del responsable, no «requiere un servicio»', async () => {
          stub(CAVA);
          prisma.service_station_services = { findFirst: jest.fn().mockResolvedValue(null) };
          prisma.service_station_providers = { findFirst: jest.fn().mockResolvedValue({ id: 1 }) };
          await expect(service.open(payload as any)).rejects.toMatchObject({
            response: expect.objectContaining({ error_code: 'STATION_001', message: 'Esta estación exige un responsable. Elige quién la atiende.' }),
          });
          expect(deposits.receiveInTx).not.toHaveBeenCalled();
        });
      });

      it('sin servicio no acepta una variante', async () => {
        stub({ id: 3, service_optional: true });
        await expect(service.open({ station_id: 3, product_variant_id: 77 } as any)).rejects.toMatchObject({ errorCode: 'STATION_009' });
        expect(prisma.$transaction).not.toHaveBeenCalled();
      });

      it('no regresión: en una estación service_optional, elegir servicio abre con su línea como siempre', async () => {
        stub({ id: 3, service_optional: true });
        await expect(service.open({ station_id: 3, product_id: 10 } as any)).resolves.toMatchObject({ id: 30, order_id: 200 });
        expect(sessionCreate.mock.calls[0][0].data).toMatchObject({ product_id: 10 });
        expect(tx.order_items.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ product_id: 10, item_type: 'service' }) }));
      });
    });

    it('sin anticipo en la estación (atención de siempre) abre sin tocar el libro de anticipos', async () => {
      stub({ id: 3 });
      await expect(service.open({ station_id: 3, product_id: 10 } as any)).resolves.toMatchObject({ id: 30, order_id: 200 });
      expect(sessionCreate.mock.calls[0][0].data).not.toHaveProperty('deposit_policy');
      expect(deposits.balanceOf).not.toHaveBeenCalled();
      expect(deposits.balanceOfInTx).not.toHaveBeenCalled();
      expect(deposits.receiveInTx).not.toHaveBeenCalled();
      expect(deposits.announceReceived).toHaveBeenCalledWith(null);
      expect(orderCreate.mock.calls[0][0].data).toMatchObject({ channel: 'pos' });
    });
    describe('S14 — caja del usuario', () => {
      const required = () => new VendixHttpException(ErrorCodes.CASH_SESSION_REQUIRED_001);
      const input = { ...walkIn, deposit: { amount: 400000, method: 'card', request_id: 'req-open-1' } };

      it('abrir CON anticipo y caja obligatoria sin sesión: CASH_SESSION_REQUIRED_001 y no recibe nada', async () => {
        stub(RULES);
        cashGate.assertSessionForSales.mockRejectedValue(required());
        await expect(service.open(input as any)).rejects.toMatchObject({ errorCode: 'CASH_SESSION_REQUIRED_001' });
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(deposits.receiveInTx).not.toHaveBeenCalled();
      });

      it('abrir con anticipo y sesión abierta: compuerta con el usuario que actúa y el anticipo se recibe a su nombre', async () => {
        const { tx } = stub(RULES);
        deposits.balanceOfInTx.mockResolvedValue(balance(400000));
        await service.open(input as any);
        expect(cashGate.assertSessionForSales).toHaveBeenCalledWith(9);
        expect(deposits.receiveInTx).toHaveBeenCalledWith(tx, expect.objectContaining({ amount: 400000, method: 'card', user_id: 9, session_id: 30 }));
      });

      it('abrir SIN anticipo no exige caja', async () => {
        stub({ id: 3 });
        cashGate.assertSessionForSales.mockRejectedValue(required());
        await expect(service.open({ station_id: 3, product_id: 10 } as any)).resolves.toMatchObject({ id: 30 });
        expect(cashGate.assertSessionForSales).not.toHaveBeenCalled();
      });

      it('sin servicio de caja disponible la compuerta falla cerrada', async () => {
        stub(RULES);
        moduleRef.get.mockImplementation(() => { throw new Error('not found'); });
        await expect(service.open(input as any)).rejects.toMatchObject({ errorCode: 'CASH_SESSION_REQUIRED_001' });
        expect(deposits.receiveInTx).not.toHaveBeenCalled();
      });
    });
  });

  describe('addDeposit — recarga', () => {
    const sessionRow = { id: 30, status: 'open', order_id: 200, booking_id: null, deposit_policy: 'required', deposit_exhausted_policy: 'recharge', settled_at: null };
    const dto = { amount: 100000, method: 'cash', request_id: 'req-top-1' };

    beforeEach(() => {
      prisma.service_sessions.findFirst.mockResolvedValue(sessionRow);
      jest.spyOn(service, 'findOne').mockResolvedValue({ deposit: { balance: 500000 } } as any);
    });

    it('recibe el anticipo y sube el tope al total recibido en la misma transacción', async () => {
      const { tx, budgets } = buildOrderTx([], { budgets: [{ amount: 400000, currency: 'COP', version: 2, is_system: false }] });
      deposits.balanceOfInTx.mockResolvedValue(balance(500000));
      await expect(service.addDeposit(30, dto as any)).resolves.toEqual({ created: true, deposit: { balance: 500000 } });
      expect(deposits.receiveInTx).toHaveBeenCalledWith(tx, expect.objectContaining({ store_id: 1, customer_id: 5, session_id: 30, amount: 100000, request_id: 'req-top-1' }));
      expect(budgets[budgets.length - 1]).toMatchObject({ version: 3, is_system: false });
      expect(Number(budgets[budgets.length - 1].amount)).toBe(500000);
      expect(deposits.announceReceived).toHaveBeenCalledWith({ deposit_id: 1 });
    });

    it('en desborde recibe sin escribir tope', async () => {
      prisma.service_sessions.findFirst.mockResolvedValue({ ...sessionRow, deposit_exhausted_policy: 'overflow' });
      const { budgets } = buildOrderTx([]);
      await service.addDeposit(30, dto as any);
      expect(deposits.receiveInTx).toHaveBeenCalled();
      expect(budgets).toHaveLength(0);
    });

    it('una atención sin anticipo (legacy o none) lo rechaza', async () => {
      prisma.service_sessions.findFirst.mockResolvedValue({ ...sessionRow, deposit_policy: null });
      await expect(service.addDeposit(30, dto as any)).rejects.toMatchObject({ response: expect.objectContaining({ error_code: 'SERVICE_DEPOSIT_011' }) });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('S14: recarga con caja obligatoria sin sesión: CASH_SESSION_REQUIRED_001 y no recibe', async () => {
      cashGate.assertSessionForSales.mockRejectedValue(new VendixHttpException(ErrorCodes.CASH_SESSION_REQUIRED_001));
      await expect(service.addDeposit(30, dto as any)).rejects.toMatchObject({ errorCode: 'CASH_SESSION_REQUIRED_001' });
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(deposits.receiveInTx).not.toHaveBeenCalled();
    });

    it('S14: recarga con sesión abierta: compuerta con el usuario y el anticipo (cualquier método) se recibe a su nombre', async () => {
      const { tx } = buildOrderTx([], { budgets: [] });
      deposits.balanceOfInTx.mockResolvedValue(balance(500000));
      await service.addDeposit(30, { ...dto, method: 'bank_transfer' } as any);
      expect(cashGate.assertSessionForSales).toHaveBeenCalledWith(9);
      expect(deposits.receiveInTx).toHaveBeenCalledWith(tx, expect.objectContaining({ amount: 100000, method: 'bank_transfer', user_id: 9, session_id: 30, in_person_only: true }));
    });

    it('una atención liquidada no recibe más anticipo', async () => {
      prisma.service_sessions.findFirst.mockResolvedValue({ ...sessionRow, settled_at: new Date() });
      await expect(service.addDeposit(30, dto as any)).rejects.toMatchObject({ response: expect.objectContaining({ error_code: 'SERVICE_DEPOSIT_009' }) });
    });

    it('sin cliente identificado en la cuenta no recibe', async () => {
      buildOrderTx([], { customer_id: null });
      await expect(service.addDeposit(30, dto as any)).rejects.toMatchObject({ response: expect.objectContaining({ error_code: 'SERVICE_DEPOSIT_002' }) });
      expect(deposits.receiveInTx).not.toHaveBeenCalled();
    });
  });

  describe('addItems — tope del anticipo (S8/S9)', () => {
    const sessionRow = { id: 30, status: 'open', order_id: 200, booking_id: null, settled_at: null };
    const live = (over: Record<string, unknown> = {}) => ({ settled_at: null, status: 'open', deposit_policy: 'required', deposit_exhausted_policy: 'recharge', ...over });
    const mockRentalOrder = (tx: any, order: any, grandTotal: number, payments: any[]) =>
      tx.orders.findFirst.mockImplementation(({ where }: any) =>
        Promise.resolve(where.id === 77 ? { state: 'processing', grand_total: grandTotal, payments } : { ...order }));

    beforeEach(() => {
      prisma.service_sessions.findFirst.mockResolvedValue(sessionRow);
      jest.spyOn(service as any, 'addItemTx').mockResolvedValue({ id: 99 });
    });

    it('S14: agregar productos o servicios no exige caja (como addItems de mesas)', async () => {
      const { tx } = buildOrderTx([{ name: 'Cerveza', gross: 100000 }]);
      tx.service_sessions.findFirst.mockResolvedValue(live());
      deposits.balanceOfInTx.mockResolvedValue(balance(400000));
      cashGate.assertSessionForSales.mockRejectedValue(new VendixHttpException(ErrorCodes.CASH_SESSION_REQUIRED_001));
      await expect(service.addItem(30, { product_id: 5 } as any)).resolves.toMatchObject({ order_id: 200 });
      expect(cashGate.assertSessionForSales).not.toHaveBeenCalled();
    });

    it('QUI-1458: con «Entregas automáticas» la bebida llega a la barra al agregarla; apagada, no', async () => {
      const kitchenFire = {
        sendDeliveryLinesInTx: jest.fn().mockResolvedValue({ createdTicketIds: [900], joinedTicketIds: [], orderItemIds: [99] }),
        emitDeliveryTicketsAfterCommit: jest.fn().mockResolvedValue(undefined),
      };
      const history = { recordMany: jest.fn().mockResolvedValue(undefined) };
      Object.assign(service as any, { kitchenFire, orderHistory: history });
      const { tx } = buildOrderTx([{ name: 'Cerveza', gross: 10000 }]);
      tx.service_sessions.findFirst.mockResolvedValue(live({ deposit_exhausted_policy: null }));
      await service.addItem(30, { product_id: 5 } as any);
      expect(kitchenFire.sendDeliveryLinesInTx).not.toHaveBeenCalled();
      expect(history.recordMany).not.toHaveBeenCalled();

      tx.store_settings.findFirst.mockResolvedValue({ settings: { restaurant: { auto_delivery: true } } });
      tx.stores = { findFirst: jest.fn().mockResolvedValue({ industries: ['restaurant'] }) };
      await service.addItem(30, { product_id: 5 } as any);
      expect(kitchenFire.sendDeliveryLinesInTx).toHaveBeenCalledWith(tx, 1, 200, { orderItemIds: [99] });
      expect(kitchenFire.emitDeliveryTicketsAfterCommit).toHaveBeenLastCalledWith(1, [900]);
      expect(history.recordMany).toHaveBeenCalledWith(tx, [
        expect.objectContaining({ type: 'item_added', orderItemId: 99 }),
      ]);
    });

    it('QUI-1458: agua y cerveza de barra: la respuesta dice cuál fue a la barra', async () => {
      const kitchenFire = {
        sendDeliveryLinesInTx: jest.fn().mockResolvedValue({ createdTicketIds: [900], joinedTicketIds: [], orderItemIds: [99] }),
        emitDeliveryTicketsAfterCommit: jest.fn().mockResolvedValue(undefined),
      };
      Object.assign(service as any, { kitchenFire, orderHistory: { recordMany: jest.fn().mockResolvedValue(undefined) } });
      (service as any).addItemTx.mockResolvedValueOnce({ id: 98 }).mockResolvedValueOnce({ id: 99 });
      const { tx } = buildOrderTx([{ name: 'Agua', gross: 3000 }, { name: 'Cerveza', gross: 10000 }]);
      tx.service_sessions.findFirst.mockResolvedValue(live({ deposit_exhausted_policy: null }));
      tx.store_settings.findFirst.mockResolvedValue({ settings: { restaurant: { auto_delivery: true } } });
      tx.stores = { findFirst: jest.fn().mockResolvedValue({ industries: ['restaurant'] }) };
      const added = await service.addItemsBulk(30, [{ product_id: 5 }, { product_id: 6 }] as any);
      expect(added.items).toEqual([{ id: 98 }, { id: 99, sent_to_bar: true }]);
    });

    it('en recarga rechaza el consumo que pasa el anticipo y nombra lo que falta', async () => {
      const { tx } = buildOrderTx([{ name: 'Cerveza', gross: 1000000 }]);
      tx.service_sessions.findFirst.mockResolvedValue(live());
      deposits.balanceOfInTx.mockResolvedValue(balance(400000));
      await expect(service.addItem(30, { product_id: 5 } as any)).rejects.toMatchObject({
        response: expect.objectContaining({
          error_code: 'SERVICE_DEPOSIT_007',
          message: expect.stringContaining('$600.000'),
        }),
      });
    });

    it('QUI-1189: una atención de reserva cuenta lo prepagado como anticipo: bloquea al superarlo y deja seguir tras recargar', async () => {
      const bookingSession = { ...sessionRow, booking_id: 7 };
      prisma.service_sessions.findFirst.mockResolvedValue(bookingSession);
      const { tx, order, budgets } = buildOrderTx([
        { name: 'Alquiler Sala 1', gross: 400000, kind: 'rental' },
        { name: 'Cerveza', gross: 50000 },
      ]);
      tx.service_sessions.findFirst.mockResolvedValue(live());
      order.total_paid = 200000; // booking prepayment on the account
      deposits.balanceOfInTx.mockResolvedValue(balance(0));
      await expect(service.addItem(30, { product_id: 5 } as any)).rejects.toMatchObject({
        response: expect.objectContaining({ error_code: 'SERVICE_DEPOSIT_007', message: expect.stringContaining('$250.000') }),
      });
      // Recharge $250.000 from the session: it lands on the order (counted as on-order) and the cap follows prepaid + received.
      prisma.service_sessions.findFirst.mockResolvedValue({ ...bookingSession, deposit_policy: 'required', deposit_exhausted_policy: 'recharge' });
      jest.spyOn(service, 'findOne').mockResolvedValue({ deposit: { balance: 250000 } } as any);
      order.total_paid = 450000;
      deposits.balanceOfInTx.mockResolvedValue(balance(250000));
      deposits.onOrderCentsInTx.mockResolvedValue(25_000_000); // cents
      await service.addDeposit(30, { amount: 250000, method: 'cash', request_id: 'req-rc-1' } as any);
      // r6 P1-1: the cap covers what the account owes (booked rental $400.000) + received $250.000, never less than the item room.
      expect(Number(budgets[budgets.length - 1].amount)).toBe(650000);
      prisma.service_sessions.findFirst.mockResolvedValue(bookingSession);
      await expect(service.addItem(30, { product_id: 5 } as any)).resolves.toMatchObject({ order_id: 200 });
      // (A2) the consumption within the room is chargeable: the budget row does not block «Cobrar».
      await expect((service as any).ensureChargeBudget(tx, 1, 30, 200)).resolves.toEqual({ covered: true });
    });

    it('QUI-1189 (r6): before charging, a payment registered on the account after the last deposit raises a stale cap (raise only)', async () => {
      const { tx, order, budgets } = buildOrderTx([
        { name: 'Alquiler Sala 1', gross: 400000, kind: 'rental' },
        { name: 'Cerveza', gross: 100000 },
      ]);
      budgets.push({ store_id: 1, session_id: 30, version: 1, amount: 400000, currency: 'COP', is_system: false });
      order.total_paid = 500000; // the rental + $100.000 paid on the account later
      deposits.balanceOfInTx.mockResolvedValue(balance(0));
      const session = { id: 30, booking_id: 7, rental_order_id: null, deposit_policy: 'required', deposit_exhausted_policy: 'recharge' };
      await (service as any).refreshBookingDepositBudgetInTx(tx, 1, session, 200);
      expect(Number(budgets[budgets.length - 1].amount)).toBe(500000);
      await expect((service as any).ensureChargeBudget(tx, 1, 30, 200)).resolves.toEqual({ covered: true });
      // A walk-in (no booking) or a station without «recargar» is never touched.
      const before = budgets.length;
      await (service as any).refreshBookingDepositBudgetInTx(tx, 1, { ...session, booking_id: null }, 200);
      await (service as any).refreshBookingDepositBudgetInTx(tx, 1, { ...session, deposit_exhausted_policy: 'charge_difference' }, 200);
      expect(budgets.length).toBe(before);
    });

    it('QUI-1189 (P2-3): the SERVICE_DEPOSIT_007 details carry the received amount (a prepayment that only covers the rental counts 0) and the exact shortfall', async () => {
      const bookingSession = { ...sessionRow, booking_id: 7 };
      prisma.service_sessions.findFirst.mockResolvedValue(bookingSession);
      const { tx, order } = buildOrderTx([{ name: 'Alquiler Sala 1', gross: 400000, kind: 'rental' }, { name: 'Cerveza', gross: 50000 }]);
      tx.service_sessions.findFirst.mockResolvedValue(live());
      order.total_paid = 200000;
      deposits.balanceOfInTx.mockResolvedValue(balance(0));
      await expect(service.addItem(30, { product_id: 5 } as any)).rejects.toMatchObject({
        response: expect.objectContaining({
          error_code: 'SERVICE_DEPOSIT_007',
          details: { received_amount: 0, shortfall_amount: 250000 },
        }),
      });
    });

    it('QUI-1189 (P2-2, D5 revised): separate rental order of $400.000 with $200.000 prepaid gives no room: the first consumption item is blocked and a recharge then allows it', async () => {
      const rentalSession = { ...sessionRow, booking_id: 7, rental_order_id: 77 };
      prisma.service_sessions.findFirst.mockResolvedValue(rentalSession);
      const { tx, order } = buildOrderTx([{ name: 'Cerveza', gross: 250000 }]);
      tx.service_sessions.findFirst.mockResolvedValue(live());
      // The session order has no payment; the rental order holds the $200.000 prepayment (and a deposit advance the ledger already counts).
      mockRentalOrder(tx, order, 400000, [
        { amount: 200000, withheld_amount: 0, state: 'succeeded', transaction_id: 'PAY-1' },
        { amount: 90000, withheld_amount: 0, state: 'succeeded', transaction_id: 'RSV-7-ADVANCE-1' },
      ]);
      deposits.balanceOfInTx.mockResolvedValue(balance(0));
      await expect(service.addItem(30, { product_id: 5 } as any)).rejects.toMatchObject({
        response: expect.objectContaining({
          error_code: 'SERVICE_DEPOSIT_007',
          details: { received_amount: 0, shortfall_amount: 250000 },
        }),
      });
      // The recharge is the room.
      deposits.balanceOfInTx.mockResolvedValue(balance(250000));
      await expect(service.addItem(30, { product_id: 5 } as any)).resolves.toMatchObject({ order_id: 200 });
    });

    it('QUI-1189 (D5 revised): a prepayment above the rental gives exactly the excess as room', async () => {
      const rentalSession = { ...sessionRow, booking_id: 7, rental_order_id: 77 };
      prisma.service_sessions.findFirst.mockResolvedValue(rentalSession);
      const { tx, order } = buildOrderTx([{ name: 'Cerveza', gross: 250000 }]);
      tx.service_sessions.findFirst.mockResolvedValue(live());
      mockRentalOrder(tx, order, 400000, [{ amount: 450000, withheld_amount: 0, state: 'succeeded', transaction_id: 'PAY-1' }]);
      deposits.balanceOfInTx.mockResolvedValue(balance(0));
      await expect(service.addItem(30, { product_id: 5 } as any)).rejects.toMatchObject({
        response: expect.objectContaining({
          error_code: 'SERVICE_DEPOSIT_007',
          details: { received_amount: 50000, shortfall_amount: 200000 },
        }),
      });
      mockRentalOrder(tx, order, 400000, [{ amount: 650000, withheld_amount: 0, state: 'succeeded', transaction_id: 'PAY-1' }]);
      await expect(service.addItem(30, { product_id: 5 } as any)).resolves.toMatchObject({ order_id: 200 });
    });

    it('QUI-1189 (P2-3): the deposit summary of a «recargar» booking session shows the prepayment as received, as the check counts it', async () => {
      const { order } = buildOrderTx([{ name: 'Cerveza', gross: 50000 }]);
      order.total_paid = 200000;
      prisma.orders.findFirst.mockResolvedValue({ ...order });
      prisma.order_items = { findMany: jest.fn().mockResolvedValue([]) };
      prisma.service_sessions.findFirst.mockResolvedValue({ ...sessionRow, booking_id: 7, deposit_policy: 'required', deposit_required_amount: 100000, deposit_exhausted_policy: 'recharge', leftover_policy: 'refund_or_credit' });
      const summary = await (service as any).buildDepositSummary(
        { id: 30, booking_id: 7, rental_order_id: null, deposit_policy: 'required', deposit_required_amount: 100000, deposit_exhausted_policy: 'recharge', leftover_policy: null, settled_at: null },
        { grand_total: 50000, tip_amount: 0, total_paid: 200000, order_items: [{ service_line_kind: null, cancelled_at: null, final_unit_price: 50000, quantity: 1 }] },
        200,
      );
      expect(summary).toMatchObject({ received: 200000, prepaid: 200000 });
    });

    it('QUI-1189 (D5 revised): a prepayment that only covers the rental ($400.000 paid of a $400.000 rental) gives no consumption room until a recharge', async () => {
      const bookingSession = { ...sessionRow, booking_id: 7 };
      prisma.service_sessions.findFirst.mockResolvedValue(bookingSession);
      const { tx, order } = buildOrderTx([{ name: 'Alquiler Sala 1', gross: 400000, kind: 'rental' }, { name: 'Cerveza', gross: 50000 }]);
      tx.service_sessions.findFirst.mockResolvedValue(live());
      order.total_paid = 400000;
      deposits.balanceOfInTx.mockResolvedValue(balance(0));
      await expect(service.addItem(30, { product_id: 5 } as any)).rejects.toMatchObject({
        response: expect.objectContaining({ error_code: 'SERVICE_DEPOSIT_007', details: { received_amount: 0, shortfall_amount: 50000 } }),
      });
      deposits.balanceOfInTx.mockResolvedValue(balance(50000));
      await expect(service.addItem(30, { product_id: 5 } as any)).resolves.toMatchObject({ order_id: 200 });
    });

    it('QUI-1189 (P2-2): booking session at an OPTIONAL-deposit station that only prepaid the rental and received no deposit is not capped, like a walk-in', async () => {
      const bookingSession = { ...sessionRow, booking_id: 7 };
      prisma.service_sessions.findFirst.mockResolvedValue(bookingSession);
      const { tx, order } = buildOrderTx([{ name: 'Alquiler Sala 1', gross: 400000, kind: 'rental' }, { name: 'Cerveza', gross: 50000 }]);
      tx.service_sessions.findFirst.mockResolvedValue(live({ deposit_policy: 'optional' }));
      order.total_paid = 400000;
      deposits.balanceOfInTx.mockResolvedValue(balance(0));
      await expect(service.addItem(30, { product_id: 5 } as any)).resolves.toMatchObject({ order_id: 200 });
    });

    it('in recharge mode the cap uses the settlement base: rental and extension lines count, the tip does not', async () => {
      const { tx, order } = buildOrderTx([
        { name: 'Extensión +60 min', gross: 100000, kind: 'extension' },
        { name: 'Alquiler', gross: 50000, kind: 'rental' },
        { name: 'Cerveza', gross: 150000 },
      ]);
      order.tip_amount = 20000;
      tx.service_sessions.findFirst.mockResolvedValue(live());
      deposits.balanceOfInTx.mockResolvedValue(balance(300000));
      await expect(service.addItem(30, { product_id: 5 } as any)).resolves.toMatchObject({ order_id: 200 });
    });

    it('in recharge mode an item that pushes rental + consumption above the deposit is rejected with the shortfall', async () => {
      const { tx } = buildOrderTx([
        { name: 'Alquiler', gross: 150000, kind: 'rental' },
        { name: 'Cerveza', gross: 250000 },
      ]);
      tx.service_sessions.findFirst.mockResolvedValue(live());
      deposits.balanceOfInTx.mockResolvedValue(balance(300000));
      await expect(service.addItem(30, { product_id: 5 } as any)).rejects.toMatchObject({
        response: expect.objectContaining({ error_code: 'SERVICE_DEPOSIT_007', message: expect.stringContaining('$100.000') }),
      });
    });

    it('P2-2 · recarga con el alquiler «al abrir» en la misma cuenta: si el anticipo no cubre el alquiler, el primer consumo pide recargar por el faltante completo', async () => {
      const { tx } = buildOrderTx([
        { name: 'Alquiler Sala 1', gross: 400000, kind: 'rental' },
        { name: 'Cerveza', gross: 10000 },
      ]);
      tx.service_sessions.findFirst.mockResolvedValue(live());
      deposits.balanceOfInTx.mockResolvedValue(balance(300000));
      await expect(service.addItem(30, { product_id: 5 } as any)).rejects.toMatchObject({
        response: expect.objectContaining({ error_code: 'SERVICE_DEPOSIT_007', message: expect.stringContaining('$110.000') }),
      });
    });

    it('in recharge mode the cap still rejects consumption above the deposit when an extension line exists (shortfall includes it)', async () => {
      const { tx } = buildOrderTx([
        { name: 'Extensión +60 min', gross: 100000, kind: 'extension' },
        { name: 'Cerveza', gross: 350000 },
      ]);
      tx.service_sessions.findFirst.mockResolvedValue(live());
      deposits.balanceOfInTx.mockResolvedValue(balance(300000));
      await expect(service.addItem(30, { product_id: 5 } as any)).rejects.toMatchObject({
        response: expect.objectContaining({ error_code: 'SERVICE_DEPOSIT_007', message: expect.stringContaining('$150.000') }),
      });
    });

    it('en recarga acepta el consumo que cabe en el anticipo', async () => {
      const { tx } = buildOrderTx([{ name: 'Cerveza', gross: 400000 }]);
      tx.service_sessions.findFirst.mockResolvedValue(live());
      deposits.balanceOfInTx.mockResolvedValue(balance(400000));
      await expect(service.addItem(30, { product_id: 5 } as any)).resolves.toMatchObject({ order_id: 200, grand_total: 400000 });
    });

    it('en desborde no hay tope: el consumo pasa del anticipo', async () => {
      const { tx } = buildOrderTx([{ name: 'Cerveza', gross: 1000000 }]);
      tx.service_sessions.findFirst.mockResolvedValue(live({ deposit_exhausted_policy: 'overflow' }));
      await expect(service.addItem(30, { product_id: 5 } as any)).resolves.toMatchObject({ grand_total: 1000000 });
      expect(deposits.balanceOfInTx).not.toHaveBeenCalled();
    });

    it('liquidada: no acepta consumos nuevos', async () => {
      prisma.service_sessions.findFirst.mockResolvedValue({ ...sessionRow, settled_at: new Date() });
      await expect(service.addItem(30, { product_id: 5 } as any)).rejects.toMatchObject({ response: expect.objectContaining({ error_code: 'SERVICE_DEPOSIT_009' }) });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('una atención sin anticipo carga como siempre, sin consultar el libro', async () => {
      const { tx } = buildOrderTx([{ name: 'Cerveza', gross: 1000000 }]);
      tx.service_sessions.findFirst.mockResolvedValue({ settled_at: null, status: 'open', deposit_policy: null, deposit_exhausted_policy: null });
      await expect(service.addItem(30, { product_id: 5 } as any)).resolves.toMatchObject({ grand_total: 1000000 });
      expect(deposits.balanceOfInTx).not.toHaveBeenCalled();
    });
  });

  describe('removeItem — atención liquidada', () => {
    it('rechaza quitar un ítem si la liquidación se confirmó entre la lectura y el bloqueo', async () => {
      prisma.service_sessions.findFirst.mockResolvedValue({ id: 30, store_id: 1, status: 'open', order_id: 200, settled_at: null });
      const { tx } = buildOrderTx([{ name: 'Cerveza', gross: 100000 }]);
      tx.service_sessions.findFirst.mockResolvedValue({ settled_at: new Date() });
      await expect(service.removeItem(30, 1)).rejects.toMatchObject({ response: expect.objectContaining({ error_code: 'SERVICE_DEPOSIT_009' }) });
      expect(tx.order_items.delete).not.toHaveBeenCalled();
    });

    it('QUI-1210: una cuenta con un pago liquidado responde CHARGED y no borra', async () => {
      prisma.service_sessions.findFirst.mockResolvedValue({ id: 30, store_id: 1, status: 'open', order_id: 200, settled_at: null });
      const { tx } = buildOrderTx([{ name: 'Cerveza', gross: 100000 }]);
      tx.service_sessions.findFirst.mockResolvedValue({ settled_at: null });
      tx.payments = { findMany: jest.fn().mockResolvedValue([{ transaction_id: null }]) };
      await expect(service.removeItem(30, 1)).rejects.toMatchObject({
        response: expect.objectContaining({ message: 'Ya está cobrado: reembólsalo desde el detalle de la orden' }),
      });
      expect(tx.order_items.delete).not.toHaveBeenCalled();
    });

    it('QUI-1210: un anticipo de la estación (SVC-…-ADVANCE) no cuenta como cobrado: el ítem se quita', async () => {
      prisma.service_sessions.findFirst.mockResolvedValue({ id: 30, store_id: 1, status: 'open', order_id: 200, settled_at: null });
      const { tx, items } = buildOrderTx([{ name: 'Cerveza', gross: 100000 }]);
      tx.service_sessions.findFirst.mockResolvedValue({ settled_at: null });
      tx.payments = { findMany: jest.fn().mockResolvedValue([{ transaction_id: 'SVC-30-ADVANCE-1' }]) };
      tx.order_items.findFirst.mockResolvedValue({ ...items[0], products: null, product_variants: null, delivered_at: null, inventory_consumed_at_fire: false, kitchen_ticket_items: [] });
      jest.spyOn(service as any, 'recalcOrderTotals').mockResolvedValue({ grand_total: 0 });
      jest.spyOn(service as any, 'writeProgress').mockResolvedValue(undefined);
      await expect(service.removeItem(30, 1)).resolves.toMatchObject({ deleted: true, itemId: 1 });
      expect(tx.order_items.delete).toHaveBeenCalledWith({ where: { id: 1 } });
    });

    describe('QUI-1458: cerveza que espera en la barra', () => {
      const setup = (rows: object[], auto_delivery = true) => {
        prisma.service_sessions.findFirst.mockResolvedValue({ id: 30, store_id: 1, status: 'open', order_id: 200, settled_at: null });
        const { tx, items } = buildOrderTx([{ name: 'Cerveza', gross: 10000 }]);
        tx.store_settings.findFirst.mockResolvedValue({ settings: { restaurant: { auto_delivery } } });
        tx.stores = { findFirst: jest.fn().mockResolvedValue({ industries: ['restaurant'] }) };
        tx.service_sessions.findFirst.mockResolvedValue({ settled_at: null });
        tx.payments = { findMany: jest.fn().mockResolvedValue([]) };
        tx.order_items.findFirst.mockResolvedValue({ ...items[0], products: { product_type: 'physical', track_inventory: true }, product_variants: null, delivered_at: null, inventory_consumed_at_fire: false, kitchen_ticket_items: rows });
        jest.spyOn(service as any, 'recalcOrderTotals').mockResolvedValue({ grand_total: 0 });
        jest.spyOn(service as any, 'writeProgress').mockResolvedValue(undefined);
        const effects = { alreadyCancelled: false };
        const seam = {
          assertMayCancelReopenedDelivery: jest.fn().mockResolvedValue(undefined),
          cancelOrderItemInTx: jest.fn().mockResolvedValue(effects),
          runOrderItemCancelEffectsAfterCommit: jest.fn().mockResolvedValue(undefined),
        };
        Object.assign(orderFlow, seam);
        return { tx, effects, seam };
      };

      it('se quita como en la mesa: cancela su fila de barra y no borra la línea', async () => {
        const { tx, effects, seam } = setup([{ id: 3, status: 'pending', is_delivery_only: true }]);
        await expect(service.removeItem(30, 1)).resolves.toEqual({ deleted: true, itemId: 1, grand_total: 0 });
        expect(seam.assertMayCancelReopenedDelivery).toHaveBeenCalledWith(tx, 200, [1]);
        expect(seam.assertMayCancelReopenedDelivery.mock.invocationCallOrder[0]).toBeLessThan(
          seam.cancelOrderItemInTx.mock.invocationCallOrder[0],
        );
        expect(seam.cancelOrderItemInTx).toHaveBeenCalledWith(tx, expect.objectContaining({ orderItemId: 1, skipTotalsRecalc: true }));
        expect(seam.runOrderItemCancelEffectsAfterCommit).toHaveBeenCalledWith(200, 1, 1, effects);
        expect(tx.order_items.delete).not.toHaveBeenCalled();
      });

      it('con «Entregas automáticas» apagada sigue bloqueada, como antes', async () => {
        const { tx, seam } = setup([{ id: 3, status: 'pending', is_delivery_only: true }], false);
        await expect(service.removeItem(30, 1)).rejects.toMatchObject({ message: 'Ya se envió a cocina / ya se entregó: cancélalo desde el detalle de la orden' });
        expect(seam.cancelOrderItemInTx).not.toHaveBeenCalled();
        expect(tx.order_items.delete).not.toHaveBeenCalled();
      });

      it.each(['pending', 'in_preparation', 'ready'])('un plato %s sigue bloqueado', async (status) => {
        const { seam } = setup([{ id: 3, status, is_delivery_only: false }]);
        await expect(service.removeItem(30, 1)).rejects.toMatchObject({ message: 'Ya se envió a cocina / ya se entregó: cancélalo desde el detalle de la orden' });
        expect(seam.cancelOrderItemInTx).not.toHaveBeenCalled();
      });

      describe('con las reglas reales de la orden', () => {
        const CANCEL_DELIVERED = 'store:orders:order_flow:cancel_delivered';

        /** `reopened`: la barra la entregó con «Listo» y luego lo deshizo; la unidad ya había salido. */
        const real = (o: { reopened: boolean; permissions?: string[]; autoDelivery?: boolean }) => {
          const { tx } = setup([], o.autoDelivery ?? true);
          jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
            store_id: 1, user_id: 9, roles: ['supervisor'], is_super_admin: false,
            permissions: ['store:reservations:update', ...(o.permissions ?? [])],
          } as any);
          const row: any = { id: 3, status: 'pending', is_delivery_only: true, kitchen_ticket_id: 8, kitchen_ticket: { id: 8, status: 'pending' } };
          const line: any = {
            id: 1, product_id: 5, product_variant_id: null, product_name: 'Cerveza', quantity: 1, stock_units_consumed: null,
            products: { product_type: 'physical', track_inventory: true, is_combo: false }, product_variants: null, service_line_kind: null,
            fulfillment_destination: 'stock', addons_consumed_at: null, inventory_consumed_at_fire: false,
            inventory_committed: o.reopened, delivered_at: null, cancelled_at: null, kitchen_ticket_items: [row],
          };
          tx.order_items.findFirst.mockImplementation(async () => ({ ...line }));
          tx.order_items.update.mockImplementation(async ({ data }: any) => Object.assign(line, data));
          const delivered = o.reopened ? [{ id: 1, event_type: 'item_delivered', payload: { stock_cost: 600 } }] : [];
          tx.orders.findFirst.mockResolvedValue({ id: 200, store_id: 1, stores: { organization_id: 1 }, order_events: delivered });
          tx.order_events = { findMany: jest.fn().mockResolvedValue(delivered) };
          tx.audit_logs = { findFirst: jest.fn().mockResolvedValue(o.reopened ? { id: 70 } : null) };
          tx.inventory_transactions = {
            findMany: jest.fn().mockResolvedValue(
              o.reopened ? [{ id: 1, notes: 'Entrega de item de orden', quantity_change: -1, total_cost: 600 }] : [],
            ),
          };
          tx.kitchen_ticket_items = {
            findFirst: jest.fn(async () => ({ ...row })),
            findMany: jest.fn(async () => [{ status: row.status }]),
            update: jest.fn(async ({ data }: any) => Object.assign(row, data)),
          };
          tx.kitchen_tickets = { update: jest.fn().mockResolvedValue({}) };
          const stock = {
            getDefaultLocationForProduct: jest.fn().mockResolvedValue(7),
            updateStock: jest.fn().mockResolvedValue({ cost_snapshot: { unit_cost: 600, total_cost: 600 } }),
            releaseReservationQuantity: jest.fn().mockResolvedValue(0),
          };
          const kds = { emitTicketCancelledEvent: jest.fn(), emitTicketUpdatedEvent: jest.fn() };
          (service as any).orderFlow = new OrderFlowService(
            {} as any, { emit: jest.fn() } as any, {} as any, {} as any, {} as any, stock as any,
            {} as any, {} as any, {} as any, kds as any,
          );
          return { tx, line, row, stock };
        };

        const expectUntouched = ({ tx, line, row, stock }: ReturnType<typeof real>) => {
          expect(line.cancelled_at).toBeNull();
          expect(row.status).toBe('pending');
          expect(tx.order_items.update).not.toHaveBeenCalled();
          expect(tx.order_items.delete).not.toHaveBeenCalled();
          expect(tx.kitchen_tickets.update).not.toHaveBeenCalled();
          expect(stock.updateStock).not.toHaveBeenCalled();
          expect(stock.releaseReservationQuantity).not.toHaveBeenCalled();
          expect((service as any).recalcOrderTotals).not.toHaveBeenCalled();
          expect((service as any).writeProgress).not.toHaveBeenCalled();
        };

        it('entrega deshecha, sin el permiso de cancelar lo entregado: se rechaza y no cambia nada', async () => {
          const ctx = real({ reopened: true });
          await expect(service.removeItem(30, 1)).rejects.toMatchObject({ errorCode: 'ORD_ITEM_CANCEL_DELIVERED_PERM_001' });
          // Pregunta por esta línea de esta orden, dentro de la misma transacción.
          expect(ctx.tx.audit_logs.findFirst).toHaveBeenCalledWith(expect.objectContaining({
            where: expect.objectContaining({
              resource_id: 200,
              OR: [{ metadata: { path: ['order_item_ids'], array_contains: [1] } }],
            }),
          }));
          expectUntouched(ctx);
        });

        it('entrega deshecha, con el permiso: se quita y las existencias vuelven una sola vez', async () => {
          const { tx, line, row, stock } = real({ reopened: true, permissions: [CANCEL_DELIVERED] });
          await expect(service.removeItem(30, 1)).resolves.toEqual({ deleted: true, itemId: 1, grand_total: 0 });
          expect(line.cancelled_at).toBeInstanceOf(Date);
          expect(row.status).toBe('cancelled');
          expect(stock.updateStock).toHaveBeenCalledWith(
            expect.objectContaining({ product_id: 5, location_id: 7, quantity_change: 1, movement_type: 'return' }), tx,
          );
          // Un segundo toque encuentra la línea cancelada: no devuelve otra vez.
          await expect(service.removeItem(30, 1)).rejects.toMatchObject({ message: 'Cerveza se canceló: no se cobra y queda como registro.' });
          expect(stock.updateStock).toHaveBeenCalledTimes(1);
          expect(stock.releaseReservationQuantity).not.toHaveBeenCalled();
        });

        it('una línea que nunca se entregó se quita sin el permiso y solo suelta su reserva', async () => {
          const { tx, line, stock } = real({ reopened: false });
          await expect(service.removeItem(30, 1)).resolves.toEqual({ deleted: true, itemId: 1, grand_total: 0 });
          expect(line.cancelled_at).toBeInstanceOf(Date);
          expect(stock.releaseReservationQuantity).toHaveBeenCalledTimes(1);
          expect(stock.releaseReservationQuantity).toHaveBeenCalledWith('order', 200, 5, undefined, 1, 'cancelled', tx);
          expect(stock.updateStock).not.toHaveBeenCalled();
        });

        it.each([[[]], [[CANCEL_DELIVERED]]])('con la opción apagada sigue bloqueada, con permisos %j', async (permissions: string[]) => {
          const ctx = real({ reopened: true, permissions, autoDelivery: false });
          await expect(service.removeItem(30, 1)).rejects.toMatchObject({ message: 'Ya se envió a cocina / ya se entregó: cancélalo desde el detalle de la orden' });
          expect(ctx.tx.audit_logs.findFirst).not.toHaveBeenCalled();
          expectUntouched(ctx);
        });
      });
    });

    it('sin liquidar quita el ítem como siempre', async () => {
      prisma.service_sessions.findFirst.mockResolvedValue({ id: 30, store_id: 1, status: 'open', order_id: 200, settled_at: null });
      const { tx, items } = buildOrderTx([{ name: 'Cerveza', gross: 100000 }]);
      tx.service_sessions.findFirst.mockResolvedValue({ settled_at: null });
      tx.payments = { findMany: jest.fn().mockResolvedValue([]) };
      tx.order_items.findFirst.mockResolvedValue({ ...items[0], products: null, product_variants: null, delivered_at: null, inventory_consumed_at_fire: false, kitchen_ticket_items: [] });
      jest.spyOn(service as any, 'recalcOrderTotals').mockResolvedValue({ grand_total: 0 });
      jest.spyOn(service as any, 'writeProgress').mockResolvedValue(undefined);
      await expect(service.removeItem(30, 1)).resolves.toMatchObject({ deleted: true, itemId: 1 });
      expect(tx.order_items.delete).toHaveBeenCalledWith({ where: { id: 1 } });
    });
  });

  describe('settle / settlement (S12, S14)', () => {
    const sessionRow = (over: Record<string, unknown> = {}) => ({
      id: 30, status: 'open', order_id: 200, booking_id: null, station_id: 3, opened_at: new Date(Date.now() - 3_600_000),
      deposit_policy: 'required', deposit_exhausted_policy: 'overflow', leftover_policy: 'minimum_spend', settled_at: null, ...over,
    });
    const received = { payment_id: 1, amount: 0 } as any;

    /** The deposit ledger follows the in-memory order: apply = min(balance, remaining), as `applyToOrderInTx` does. */
    const wireLedger = (order: any, receivedAmount: number) => {
      const state = { ...balance(receivedAmount) };
      deposits.balanceOfInTx.mockImplementation(() => Promise.resolve({ ...state }));
      deposits.applyToOrderInTx.mockImplementation(async () => {
        const amount = Math.min(state.balance, Number(order.grand_total) - Number(order.total_paid));
        order.total_paid += amount;
        state.applied += amount;
        state.balance -= amount;
        return { applied: amount > 0, amount, payment_id: 1, deposit_id: 2, payment_received: { ...received, amount }, payments_received: amount > 0 ? [{ ...received, amount }] : [] };
      });
      return state;
    };

    beforeEach(() => {
      prisma.service_sessions.findFirst.mockResolvedValue(sessionRow());
      jest.spyOn(service, 'findOne').mockResolvedValue({ deposit: { balance: 0 } } as any);
      jest.spyOn(service as any, 'emitDepositPaymentReceived').mockResolvedValue(undefined);
    });

    const dto = { request_id: 'settle-1' } as any;

    it.each([
      ['un anticipo recibido por el personal', { service_deposit: {} }, undefined],
      ['un anticipo en línea', { service_deposit: { collected_online: true } }, true],
      ['un cobro de caja posterior, que ya sacó su ticket', { change: 0 }, true],
      ['un pago en línea posterior al anticipo', { transaction: { status: 'APPROVED' } }, true],
    ])('el último pago es %s: dice si no lleva ticket', async (_name, gateway_response, no_ticket) => {
      const { order } = buildOrderTx([{ name: 'Cerveza', gross: 250000 }]);
      wireLedger(order, 400000);
      (prisma as any).payments = {
        ...(prisma as any).payments,
        findFirst: jest.fn().mockResolvedValue({ gateway_response }),
      };
      const result: any = await service.settle(30, dto);
      expect(result.no_ticket).toBe(no_ticket);
    });

    it('consumo de 250.000 con anticipo de 400.000 (consumo mínimo): suma "Gastos de reserva" por 150.000 y la factura queda en 400.000', async () => {
      const { tx, items, order } = buildOrderTx([{ name: 'Cerveza', gross: 250000 }]);
      wireLedger(order, 400000);
      const result: any = await service.settle(30, dto);
      const fee = items.find((i) => i.service_line_kind === 'reservation_fee');
      expect(fee).toMatchObject({ product_id: null, product_name: 'Gastos de reserva', item_type: 'service', quantity: 1, service_session_id: 30 });
      expect(Number(fee.final_unit_price)).toBe(150000);
      expect(items.reduce((sum, i) => sum + Number(i.final_unit_price) * i.quantity, 0)).toBe(400000);
      expect(order.grand_total).toBe(400000);
      expect(deposits.applyToOrderInTx).toHaveBeenCalledWith(tx, expect.objectContaining({ store_id: 1, order_id: 200, session_id: 30, user_id: 9 }));
      expect(result).toMatchObject({ already_settled: false, invoice_total: 400000, fee: 150000, applied: 400000, remaining_to_collect: 0, leftover: { amount: 0, action: null } });
      expect(tx.service_sessions.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 30, store_id: 1, settled_at: null }, data: expect.objectContaining({ settled_at: expect.any(Date) }) }));
      expect(deposits.refundInTx).not.toHaveBeenCalled();
      expect(deposits.releaseInTx).not.toHaveBeenCalled();
      // S14: the account reaches the invoicing seam with the consumption line plus the fee line.
      expect(orderFlow.settlePaidServiceSessionOrder).toHaveBeenCalledWith(200, 9);
      expect((service as any).emitDepositPaymentReceived).toHaveBeenCalledWith(200, [expect.objectContaining({ amount: 400000 })], 'COP', 9);
    });

    it('consumo mínimo: la línea de alquiler y la extensión no cuentan como consumo (pregunta 6), pero sí se facturan', async () => {
      const { items, order } = buildOrderTx([
        { name: 'Alquiler Sala 1', gross: 100000, kind: 'rental' },
        { name: 'Extensión · 1 hora', gross: 20000, kind: 'extension' },
        { name: 'Cerveza', gross: 130000 },
      ]);
      wireLedger(order, 400000);
      const result: any = await service.settle(30, dto);
      const fee = items.find((i) => i.service_line_kind === 'reservation_fee');
      // Only the 130.000 of beer counts against the 400.000 minimum: the fee is 270.000, not 150.000.
      expect(Number(fee.final_unit_price)).toBe(270000);
      expect(result).toMatchObject({ already_settled: false, fee: 270000, invoice_total: 520000 });
      expect(order.grand_total).toBe(520000);
    });

    it('QUI-1362: la propina de un cobro anulado no cuenta para el consumo mínimo y queda por cobrar', async () => {
      const { items, order } = buildOrderTx([{ name: 'Cerveza', gross: 250000 }]);
      order.tip_amount = 10000;
      wireLedger(order, 400000);
      const result: any = await service.settle(30, dto);
      expect(Number(items.find((i) => i.service_line_kind === 'reservation_fee').final_unit_price)).toBe(150000);
      expect(result).toMatchObject({ fee: 150000, invoice_total: 410000, applied: 400000, remaining_to_collect: 10000 });
    });

    it('sin líneas de alquiler (legacy) el consumo mínimo se calcula como siempre', async () => {
      const { items, order } = buildOrderTx([{ name: 'Alquiler Sala 1', gross: 100000 }, { name: 'Cerveza', gross: 150000 }]);
      wireLedger(order, 400000);
      await service.settle(30, dto);
      expect(Number(items.find((i) => i.service_line_kind === 'reservation_fee').final_unit_price)).toBe(150000);
    });

    it('la línea de reserva lleva el impuesto de la categoría de la estación, siempre incluido', async () => {
      const { tx, order } = buildOrderTx([{ name: 'Cerveza', gross: 250000 }]);
      tx.service_stations.findFirst.mockResolvedValue({ name: 'Cava', rental_block_minutes: null, rental_block_price: null, reservation_fee_tax_category_id: 15 });
      wireLedger(order, 400000);
      await service.settle(30, dto);
      expect(shippingTax.taxRowsForCategory).toHaveBeenCalledWith(tx, { tax_category_id: 15, tax_is_inclusive: true, store_id: 1 });
    });

    it('QUI-1413: la línea de reserva lleva el impuesto con que se hizo la reserva aunque la estación lo cambie', async () => {
      const { tx, order } = buildOrderTx([{ name: 'Cerveza', gross: 250000 }]);
      tx.service_stations.findFirst.mockResolvedValue({ name: 'Cava', rental_block_minutes: null, rental_block_price: null, reservation_fee_tax_category_id: 15 });
      tx.service_allocations.findFirst.mockResolvedValue({ station_terms: { product_id: 10, rules: { reservation_fee_tax_category_id: 22 } } });
      wireLedger(order, 400000);
      await service.settle(30, dto);
      expect(shippingTax.taxRowsForCategory).toHaveBeenCalledWith(tx, { tax_category_id: 22, tax_is_inclusive: true, store_id: 1 });
    });

    describe('S14 — devolución del sobrante entra a la caja', () => {
      const refundDto = { ...dto, leftover_action: 'refund', refund_method: 'cash' } as any;
      beforeEach(() => prisma.service_sessions.findFirst.mockResolvedValue(sessionRow({ leftover_policy: 'refund_or_credit' })));

      it('devolver sin sesión de caja con caja obligatoria: CASH_SESSION_REQUIRED_001, no devuelve ni liquida', async () => {
        const { tx, order } = buildOrderTx([{ name: 'Cerveza', gross: 250000 }]);
        wireLedger(order, 400000);
        cashGate.assertSessionForSales.mockRejectedValue(new VendixHttpException(ErrorCodes.CASH_SESSION_REQUIRED_001));
        await expect(service.settle(30, refundDto)).rejects.toMatchObject({ errorCode: 'CASH_SESSION_REQUIRED_001' });
        expect(deposits.refundInTx).not.toHaveBeenCalled();
        expect(tx.service_sessions.updateMany).not.toHaveBeenCalled();
      });

      it('devolver con sesión abierta: compuerta con el usuario y la devolución sale a su nombre', async () => {
        const { tx, order } = buildOrderTx([{ name: 'Cerveza', gross: 250000 }]);
        wireLedger(order, 400000);
        await service.settle(30, refundDto);
        expect(cashGate.assertSessionForSales).toHaveBeenCalledWith(9);
        expect(deposits.refundInTx).toHaveBeenCalledWith(tx, expect.objectContaining({ session_id: 30, method: 'cash', user_id: 9 }));
      });

      it('acreditar el sobrante (sin dinero que salga) y liquidar sin sobrante no exigen caja', async () => {
        cashGate.assertSessionForSales.mockRejectedValue(new VendixHttpException(ErrorCodes.CASH_SESSION_REQUIRED_001));
        const credit = buildOrderTx([{ name: 'Cerveza', gross: 250000 }]);
        wireLedger(credit.order, 400000);
        await expect(service.settle(30, dto)).resolves.toMatchObject({ leftover: { action: 'credit' } });
        const none = buildOrderTx([{ name: 'Cerveza', gross: 400000 }]);
        wireLedger(none.order, 400000);
        await expect(service.settle(30, { ...refundDto, request_id: 'settle-2' })).resolves.toMatchObject({ leftover: { action: null } });
        expect(cashGate.assertSessionForSales).not.toHaveBeenCalled();
      });
    });

    it('consumo de 1.000.000 con anticipo de 400.000: aplica 400.000, quedan 600.000 por cobrar y no pasa por la factura', async () => {
      const { items, order } = buildOrderTx([{ name: 'Cerveza', gross: 1000000 }]);
      wireLedger(order, 400000);
      const result: any = await service.settle(30, dto);
      expect(items.some((i) => i.service_line_kind === 'reservation_fee')).toBe(false);
      expect(result).toMatchObject({ invoice_total: 1000000, fee: 0, applied: 400000, remaining_to_collect: 600000 });
      expect(orderFlow.settlePaidServiceSessionOrder).not.toHaveBeenCalled();
    });

    it('refund_or_credit: el sobrante se acredita por defecto (released) sin crear línea', async () => {
      prisma.service_sessions.findFirst.mockResolvedValue(sessionRow({ leftover_policy: 'refund_or_credit' }));
      const { tx, items, order } = buildOrderTx([{ name: 'Cerveza', gross: 250000 }]);
      wireLedger(order, 400000);
      const result: any = await service.settle(30, dto);
      expect(items.some((i) => i.service_line_kind === 'reservation_fee')).toBe(false);
      expect(deposits.applyToOrderInTx).toHaveBeenCalled();
      expect(deposits.releaseInTx).toHaveBeenCalledWith(tx, expect.objectContaining({ customer_id: 5, session_id: 30, request_id: 'settle-1:release' }));
      expect(deposits.refundInTx).not.toHaveBeenCalled();
      expect(result).toMatchObject({ invoice_total: 250000, applied: 250000, leftover: { amount: 150000, action: 'credit' } });
      expect(orderFlow.settlePaidServiceSessionOrder).toHaveBeenCalledWith(200, 9);
    });

    it('refund_or_credit con la opción devolver: reembolsa el sobrante por el método elegido y avisa a contabilidad', async () => {
      prisma.service_sessions.findFirst.mockResolvedValue(sessionRow({ leftover_policy: 'refund_or_credit' }));
      const { tx, order } = buildOrderTx([{ name: 'Cerveza', gross: 250000 }]);
      wireLedger(order, 400000);
      const result: any = await service.settle(30, { ...dto, leftover_action: 'refund', refund_method: 'bank_transfer', store_payment_method_id: 4 });
      expect(deposits.refundInTx).toHaveBeenCalledWith(tx, expect.objectContaining({
        customer_id: 5, session_id: 30, method: 'bank_transfer', store_payment_method_id: 4, request_id: 'settle-1:refund',
      }));
      expect(deposits.releaseInTx).not.toHaveBeenCalled();
      expect(deposits.announceRefunded).toHaveBeenCalledWith({ deposit_id: 3 });
      expect(result.leftover).toEqual({ amount: 150000, action: 'refund' });
    });

    it('en recarga sube el tope existente al total final (A10) y nunca lo baja', async () => {
      prisma.service_sessions.findFirst.mockResolvedValue(sessionRow({ deposit_exhausted_policy: 'recharge' }));
      const { budgets, order } = buildOrderTx([{ name: 'Cerveza', gross: 450000 }], { budgets: [{ amount: 400000, currency: 'COP', version: 2, is_system: false }] });
      wireLedger(order, 400000);
      await service.settle(30, dto);
      const last = budgets[budgets.length - 1];
      expect(last).toMatchObject({ version: 3, is_system: false });
      expect(Number(last.amount)).toBe(450000);
    });

    it('en recarga sin tope previo no crea uno al liquidar', async () => {
      prisma.service_sessions.findFirst.mockResolvedValue(sessionRow({ deposit_exhausted_policy: 'recharge' }));
      const { budgets, order } = buildOrderTx([{ name: 'Cerveza', gross: 250000 }]);
      wireLedger(order, 400000);
      await service.settle(30, dto);
      expect(budgets.every((b) => b.is_system === true)).toBe(true);
    });

    it('es idempotente: con settled_at no escribe ni mueve dinero', async () => {
      prisma.service_sessions.findFirst.mockResolvedValue(sessionRow({ settled_at: new Date('2026-11-04T12:00:00Z') }));
      prisma.orders.findFirst.mockResolvedValue({ grand_total: 400000, total_paid: 400000 });
      await expect(service.settle(30, dto)).resolves.toMatchObject({ already_settled: true, invoice_total: 400000, remaining_to_collect: 0 });
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(deposits.applyToOrderInTx).not.toHaveBeenCalled();
      expect(orderFlow.settlePaidServiceSessionOrder).not.toHaveBeenCalled();
    });

    it('la vista previa muestra los números del cierre y no escribe nada', async () => {
      const { tx, items, order } = buildOrderTx([{ name: 'Cerveza', gross: 250000 }]);
      wireLedger(order, 400000);
      await expect(service.getSettlement(30)).resolves.toMatchObject({
        already_settled: false, consumption: 250000, fee: 150000, invoice_total: 400000, apply: 400000, to_collect: 0, leftover: 0, leftover_actions: [],
      });
      expect(deposits.applyToOrderInTx).not.toHaveBeenCalled();
      expect(tx.service_sessions.updateMany).not.toHaveBeenCalled();
      expect(items.length).toBe(2); // the fee line lives only inside the rolled-back transaction
    });

    it('una atención sin anticipo no se liquida', async () => {
      prisma.service_sessions.findFirst.mockResolvedValue(sessionRow({ deposit_policy: null }));
      await expect(service.settle(30, dto)).rejects.toMatchObject({ response: expect.objectContaining({ error_code: 'SERVICE_DEPOSIT_011' }) });
    });
  });

  describe('findOne — bloque deposit', () => {
    const open = new Date('2026-11-05T01:00:00Z');
    const base = { id: 30, store_id: 1, station_id: 9, order_id: 200, booking_id: null, status: 'open', opened_at: open };
    const order = { id: 200, grand_total: 250000, tip_amount: 0, customer_id: 5, users: null, order_items: [{ service_line_kind: null, cancelled_at: null, final_unit_price: 250000, quantity: 1 }] };

    beforeEach(() => {
      Object.assign(prisma, {
        service_subjects: { findMany: jest.fn().mockResolvedValue([]) },
        service_allocations: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn() },
        service_progress_events: { findMany: jest.fn().mockResolvedValue([]) },
        // QUI-1169: how the deposit was received, for the charge summary.
        service_deposits: { findMany: jest.fn().mockResolvedValue([{ method: 'cash', store_payment_method_id: null }]) },
        store_payment_methods: { findMany: jest.fn().mockResolvedValue([]) },
      });
      prisma.orders.findFirst.mockResolvedValue(order);
      jest.spyOn(service as any, 'buildIntakeSummary').mockResolvedValue(null);
    });

    it('r11 P2-1: los gastos de reserva de la precuenta salen del anticipo del libro, no del excedente de pagos de la reserva', async () => {
      jest.spyOn(service as any, 'depositMethodLabels').mockResolvedValue([]);
      const charge: any = await (service as any).buildChargeSummary(1, { id: 30, booking_id: 70, opened_at: open, settled_at: null }, {
        order: { payments: [] },
        rentalOrder: null,
        // Ledger 100k + 30k paid over on the booking (counted inside `received` for the «recargar» check).
        deposit: { received: 130000, prepaid: 30000, balance: 100000, on_order: 0, leftover_policy: 'minimum_spend' },
        consumption: { total: 60000, remaining: 30000 },
        rental: null,
        toCollect: 30000,
      });
      // Settlement: received (ledger) 100k − consumption 60k = 40k of fee, never 70k.
      expect(charge.reservation_fee).toBe(40000);
      expect(charge.deposit_leftover).toBe(30000);
    });

    it('QUI-1169: el resumen de cobro muestra el anticipo retenido con su método y lo descuenta del saldo', async () => {
      prisma.service_sessions.findFirst.mockResolvedValue({ ...base, deposit_policy: 'required', deposit_required_amount: 100000, deposit_exhausted_policy: 'recharge', leftover_policy: 'refund_or_credit', settled_at: null });
      deposits.balanceOf.mockResolvedValue(balance(100000));
      const found: any = await service.findOne(30);
      expect(found.charge).toMatchObject({ deposit_held: 100000, due: Math.max(0, found.to_collect - 100000) });
      expect(found.charge.lines).toEqual([expect.objectContaining({ kind: 'deposit', label: 'Anticipo', amount: 100000, pending: true, method: expect.any(String) })]);
    });

    it('expone requerido, recibido, aplicado, saldo y lo que queda por consumir (sin contar la línea de reserva)', async () => {
      prisma.service_sessions.findFirst.mockResolvedValue({ ...base, deposit_policy: 'required', deposit_required_amount: 400000, deposit_exhausted_policy: 'recharge', leftover_policy: 'minimum_spend', settled_at: null });
      deposits.balanceOf.mockResolvedValue(balance(400000));
      const found: any = await service.findOne(30);
      expect(deposits.balanceOf).toHaveBeenCalledWith({ sessionId: 30, bookingId: null });
      expect(found.deposit).toEqual({
        required: 400000, received: 400000, applied: 0, balance: 400000, remaining_for_consumption: 150000,
        policy: 'required', exhausted_policy: 'recharge', leftover_policy: 'minimum_spend', settled_at: null, on_order: 0, prepaid: 0,
      });
    });

    it('rental and extension lines are charged to the deposit: available = deposit - (rental + extension + consumption)', async () => {
      prisma.orders.findFirst.mockResolvedValue({
        ...order,
        grand_total: 250000,
        order_items: [
          { service_line_kind: 'rental', cancelled_at: null, final_unit_price: 100000, quantity: 1 },
          { service_line_kind: 'extension', cancelled_at: null, final_unit_price: 20000, quantity: 1 },
          { service_line_kind: null, cancelled_at: null, final_unit_price: 130000, quantity: 1 },
        ],
      });
      prisma.service_sessions.findFirst.mockResolvedValue({ ...base, deposit_policy: 'required', deposit_required_amount: 400000, deposit_exhausted_policy: 'recharge', leftover_policy: 'refund_or_credit', settled_at: null });
      deposits.balanceOf.mockResolvedValue(balance(400000));
      const found: any = await service.findOne(30);
      expect(found.deposit.remaining_for_consumption).toBe(150000);
    });

    it('the available amount equals the leftover a settlement would leave now (rental lines included)', async () => {
      const { order: settleOrder } = buildOrderTx([
        { name: 'Alquiler Sala 1', gross: 100000, kind: 'rental' },
        { name: 'Cerveza', gross: 150000 },
      ]);
      prisma.orders.findFirst.mockResolvedValue({
        ...order,
        grand_total: 250000,
        order_items: [
          { service_line_kind: 'rental', cancelled_at: null, final_unit_price: 100000, quantity: 1 },
          { service_line_kind: null, cancelled_at: null, final_unit_price: 150000, quantity: 1 },
        ],
      });
      prisma.service_sessions.findFirst.mockResolvedValue({ ...base, deposit_policy: 'required', deposit_required_amount: 400000, deposit_exhausted_policy: 'recharge', leftover_policy: 'refund_or_credit', settled_at: null });
      deposits.balanceOf.mockResolvedValue(balance(400000));
      const found: any = await service.findOne(30);
      const state = { ...balance(400000) };
      deposits.balanceOfInTx.mockImplementation(() => Promise.resolve({ ...state }));
      deposits.applyToOrderInTx.mockImplementation(async () => {
        const amount = Math.min(state.balance, Number(settleOrder.grand_total) - Number(settleOrder.total_paid));
        settleOrder.total_paid += amount; state.applied += amount; state.balance -= amount;
        return { applied: true, amount, payment_id: 1, deposit_id: 2, payment_received: { payment_id: 1, amount }, payments_received: [{ payment_id: 1, amount }] };
      });
      prisma.service_sessions.findFirst.mockResolvedValue({ id: 30, status: 'open', order_id: 200, booking_id: null, station_id: 3, opened_at: new Date(Date.now() - 3_600_000), deposit_policy: 'required', deposit_exhausted_policy: 'recharge', leftover_policy: 'refund_or_credit', settled_at: null });
      jest.spyOn(service, 'findOne').mockResolvedValue({ deposit: { balance: 0 } } as any);
      jest.spyOn(service as any, 'emitDepositPaymentReceived').mockResolvedValue(undefined);
      const result: any = await service.settle(30, { request_id: 'settle-pin' } as any);
      expect(result.applied).toBe(250000);
      expect(result.leftover.amount).toBe(found.deposit.remaining_for_consumption);
      expect(result.leftover.amount).toBe(150000);
    });

    it('with a partial payment already on the account the available amount still equals the settle leftover', async () => {
      const lines = [
        { service_line_kind: 'rental', cancelled_at: null, final_unit_price: 100000, quantity: 1 },
        { service_line_kind: null, cancelled_at: null, final_unit_price: 150000, quantity: 1 },
      ];
      prisma.orders.findFirst.mockResolvedValue({ ...order, grand_total: 250000, total_paid: 100000, order_items: lines });
      prisma.service_sessions.findFirst.mockResolvedValue({ ...base, deposit_policy: 'required', deposit_required_amount: 400000, deposit_exhausted_policy: 'recharge', leftover_policy: 'refund_or_credit', settled_at: null });
      deposits.balanceOf.mockResolvedValue(balance(400000));
      const found: any = await service.findOne(30);
      const { order: settleOrder } = buildOrderTx([
        { name: 'Alquiler Sala 1', gross: 100000, kind: 'rental' },
        { name: 'Cerveza', gross: 150000 },
      ]);
      settleOrder.total_paid = 100000;
      const state = { ...balance(400000) };
      deposits.balanceOfInTx.mockImplementation(() => Promise.resolve({ ...state }));
      deposits.applyToOrderInTx.mockImplementation(async () => {
        const amount = Math.min(state.balance, Number(settleOrder.grand_total) - Number(settleOrder.total_paid));
        settleOrder.total_paid += amount; state.applied += amount; state.balance -= amount;
        return { applied: true, amount, payment_id: 1, deposit_id: 2, payment_received: { payment_id: 1, amount }, payments_received: [{ payment_id: 1, amount }] };
      });
      prisma.service_sessions.findFirst.mockResolvedValue({ id: 30, status: 'open', order_id: 200, booking_id: null, station_id: 3, opened_at: new Date(Date.now() - 3_600_000), deposit_policy: 'required', deposit_exhausted_policy: 'recharge', leftover_policy: 'refund_or_credit', settled_at: null });
      jest.spyOn(service, 'findOne').mockResolvedValue({ deposit: { balance: 0 } } as any);
      jest.spyOn(service as any, 'emitDepositPaymentReceived').mockResolvedValue(undefined);
      const result: any = await service.settle(30, { request_id: 'settle-partial' } as any);
      expect(result.applied).toBe(150000);
      expect(result.leftover.amount).toBe(250000);
      expect(found.deposit.remaining_for_consumption).toBe(result.leftover.amount);
    });

    describe('QUI-1189 (P2-1): liquidar una reserva con alquiler con precio en modo «recargar»', () => {
      const dto = { request_id: 'settle-1' } as any;
      const bookingSession = (over: Record<string, unknown> = {}) => ({
        id: 30, status: 'open', order_id: 200, booking_id: 7, rental_order_id: null, station_id: 3, opened_at: new Date(Date.now() - 3_600_000),
        deposit_policy: 'required', deposit_required_amount: null, deposit_exhausted_policy: 'recharge', leftover_policy: 'refund_or_credit', settled_at: null, ...over,
      });
      const wire = (settleOrder: any, receivedAmount: number) => {
        const state = { ...balance(receivedAmount) };
        deposits.balanceOfInTx.mockImplementation(() => Promise.resolve({ ...state }));
        deposits.applyToOrderInTx.mockImplementation(async () => {
          const amount = Math.min(state.balance, Number(settleOrder.grand_total) - Number(settleOrder.total_paid));
          settleOrder.total_paid += amount; state.applied += amount; state.balance -= amount;
          return { applied: amount > 0, amount, payment_id: 1, deposit_id: 2, payment_received: { payment_id: 1, amount }, payments_received: amount > 0 ? [{ payment_id: 1, amount }] : [] };
        });
      };
      beforeEach(() => {
        jest.spyOn(service, 'findOne').mockResolvedValue({ deposit: { balance: 0 } } as any);
        jest.spyOn(service as any, 'emitDepositPaymentReceived').mockResolvedValue(undefined);
      });

      it('orden de la reserva como cuenta: alquiler $400.000 prepagado + recarga $100.000 + consumo $80.000 aplica solo $80.000 del libro, una vez, y acredita el sobrante de $20.000', async () => {
        prisma.service_sessions.findFirst.mockResolvedValue(bookingSession());
        const { tx, items, order } = buildOrderTx([
          { name: 'Alquiler Sala 1', gross: 400000, kind: 'rental' },
          { name: 'Cerveza', gross: 80000 },
        ], { state: 'processing' });
        order.total_paid = 400000; // the booking prepayment, not in the deposit ledger
        wire(order, 100000);
        const result: any = await service.settle(30, dto);
        expect(deposits.applyToOrderInTx).toHaveBeenCalledTimes(1);
        expect(deposits.applyToOrderInTx).toHaveBeenCalledWith(tx, expect.objectContaining({ order_id: 200, booking_id: 7, session_id: 30 }));
        expect(order.total_paid).toBe(480000); // 400.000 prepayment + 80.000 applied: no double counting
        expect(items.some((i) => i.service_line_kind === 'reservation_fee')).toBe(false);
        expect(deposits.releaseInTx).toHaveBeenCalledWith(tx, expect.objectContaining({ session_id: 30, booking_id: 7, request_id: 'settle-1:release' }));
        expect(result).toMatchObject({ invoice_total: 480000, fee: 0, applied: 80000, remaining_to_collect: 0, leftover: { amount: 20000, action: 'credit' } });
      });

      it('orden de alquiler aparte: la cuenta de consumo solo aplica lo consumido ($80.000) y el prepago del alquiler no entra', async () => {
        prisma.service_sessions.findFirst.mockResolvedValue(bookingSession({ rental_order_id: 300 }));
        const { tx, order } = buildOrderTx([{ name: 'Cerveza', gross: 80000 }], { state: 'processing' });
        wire(order, 100000);
        const result: any = await service.settle(30, dto);
        expect(deposits.applyToOrderInTx).toHaveBeenCalledTimes(1);
        expect(deposits.applyToOrderInTx).toHaveBeenCalledWith(tx, expect.objectContaining({ order_id: 200, session_id: 30 }));
        expect(result).toMatchObject({ invoice_total: 80000, applied: 80000, remaining_to_collect: 0, leftover: { amount: 20000, action: 'credit' } });
      });
    });

    it('una atención ya liquidada no deja nada disponible para consumir', async () => {
      const settledAt = new Date('2026-11-05T03:00:00Z');
      prisma.service_sessions.findFirst.mockResolvedValue({ ...base, deposit_policy: 'required', deposit_required_amount: 400000, deposit_exhausted_policy: 'overflow', leftover_policy: 'minimum_spend', settled_at: settledAt });
      deposits.balanceOf.mockResolvedValue(balance(400000, 400000));
      const found: any = await service.findOne(30);
      expect(found.deposit).toMatchObject({ received: 400000, applied: 400000, balance: 0, remaining_for_consumption: 0, settled_at: settledAt });
    });

    it('una atención anterior al anticipo (legacy) devuelve deposit null y no consulta el libro', async () => {
      prisma.service_sessions.findFirst.mockResolvedValue({ ...base });
      const found: any = await service.findOne(30);
      expect(found.deposit).toBeNull();
      expect(deposits.balanceOf).not.toHaveBeenCalled();
    });
  });

  describe('alquiler: instantánea de apertura, walk-in con variante y orden aparte (S10, S11, S18)', () => {
    const STATION = {
      id: 3, name: 'Sala 1', deposit_policy: null, deposit_amount: null, deposit_exhausted_policy: null, leftover_policy: null,
      rental_billing_mode: 'planned', rental_charge_timing: 'at_end', rental_block_minutes: 30, rental_block_price: 20000,
      rental_tax_category_id: null, rental_tax_is_inclusive: true,
    };
    const RENTAL_PRODUCT = { id: 10, name: 'Alquiler cancha', base_price: 0, sale_price: null, is_on_sale: false, product_type: 'service', state: 'active', service_duration_minutes: 60, rental_pricing_mode: 'fixed_price' };
    const VARIANT = { id: 77, name: '4 horas', sku: 'CAN-4H', price_override: 300000, sale_price: null, is_on_sale: false, service_duration_minutes: 240 };
    let tx: any;
    let sessionCreate: jest.Mock;
    let orderCreate: jest.Mock;

    const stub = (station: Record<string, unknown>, product: Record<string, unknown> = RENTAL_PRODUCT, windows: any[] = []) => {
      prisma.service_stations = { findFirst: jest.fn().mockResolvedValue(station) };
      prisma.service_station_services = { findFirst: jest.fn().mockResolvedValue({ id: 1 }) };
      prisma.service_station_rate_windows = { findMany: jest.fn().mockResolvedValue(windows) };
      prisma.products = { findFirst: jest.fn().mockResolvedValue(product) };
      prisma.product_variants = { findFirst: jest.fn().mockResolvedValue(VARIANT) };
      prisma.users = { findFirst: jest.fn().mockResolvedValue({ id: 5 }) };
      prisma.bookings = { findFirst: jest.fn() };
      prisma.service_allocations = { findFirst: jest.fn() };
      (service as any).allocationCoordinator = { allocateSession: jest.fn(), transferBookingToSession: jest.fn() };
      (service as any).sessionAccess = { createAccessToken: jest.fn().mockResolvedValue({ token: 't', token_id: 1, expires_at: new Date() }) };
      jest.spyOn(service as any, 'prepareIntake').mockResolvedValue(null);
      jest.spyOn(service as any, 'persistIntake').mockResolvedValue(undefined);
      jest.spyOn(service as any, 'buildAccessUrl').mockResolvedValue(null);
      const built = buildOrderTx([]);
      tx = built.tx;
      sessionCreate = jest.fn().mockResolvedValue({ id: 30 });
      orderCreate = jest.fn(({ data }: any) => Promise.resolve({ id: String(data.order_number).endsWith('-R') ? 201 : 200 }));
      tx.service_sessions = { create: sessionCreate, updateMany: jest.fn(), findFirst: jest.fn().mockResolvedValue(null) };
      tx.orders.create = orderCreate;
      tx.order_items.updateMany = jest.fn();
      tx.product_tax_assignments = { findMany: jest.fn().mockResolvedValue([]) };
      tx.bookings = { updateMany: jest.fn().mockResolvedValue({ count: 1 }), findFirst: jest.fn().mockResolvedValue(null) };
      tx.orders.updateMany = jest.fn().mockResolvedValue({ count: 1 });
      tx.invoices = { findFirst: jest.fn().mockResolvedValue(null) };
      // QUI-1166 P2-7: no payment link / prepay request open on the booking order by default.
      tx.payment_requests = { findFirst: jest.fn().mockResolvedValue(null) };
      tx.payment_links = { findFirst: jest.fn().mockResolvedValue(null) };
      return built;
    };
    const itemsFor = (orderId: number) => tx.order_items.create.mock.calls.map((c: any) => c[0].data).filter((d: any) => d.order_id === orderId);
    const allocationSpan = () => {
      const { startAt, endAt } = (service as any).allocationCoordinator.allocateSession.mock.calls[0][1];
      return (endAt.getTime() - startAt.getTime()) / 60_000;
    };

    it('copia la tarifa y las ventanas de la estación a la sesión al abrir (S18)', async () => {
      const windows = [{ weekday: 6, start_time: '20:00', end_time: '23:00', block_price: '50000.00' }];
      stub(STATION, RENTAL_PRODUCT, windows);
      prisma.store_settings = { findFirst: jest.fn().mockResolvedValue({ settings: {}, stores: { timezone: 'America/Bogota' } }) };
      await service.open({ station_id: 3, product_id: 10 } as any);
      expect(prisma.service_station_rate_windows.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { store_id: 1, station_id: 3, is_active: true } }));
      expect(sessionCreate.mock.calls[0][0].data).toMatchObject({
        rental_billing_mode: 'planned',
        rental_charge_timing: 'at_end',
        rental_block_minutes: 30,
        rental_block_price: 20000,
        rate_windows_snapshot: [{ weekday: 6, start_time: '20:00', end_time: '23:00', block_price: 50000 }],
      });
    });

    it('walk-in con variante: la duración de la variante gana, y la línea usa el precio de la variante con kind rental', async () => {
      stub(STATION);
      const opened: any = await service.open({ station_id: 3, product_id: 10, product_variant_id: 77 } as any);
      expect(prisma.product_variants.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 77, product_id: 10 } }));
      expect(allocationSpan()).toBe(240);
      expect(orderCreate).toHaveBeenCalledTimes(1);
      const [line] = itemsFor(200);
      expect(line).toMatchObject({ product_id: 10, product_variant_id: 77, product_name: 'Alquiler cancha - 4 horas', quantity: 1, service_line_kind: 'rental', service_session_id: 30 });
      expect(Number(line.unit_price)).toBe(300000);
      expect(opened).toMatchObject({ id: 30, order_id: 200, rental_order_id: null });
    });

    it('una variante de otro producto se rechaza con PRODUCT_VARIANT_MISMATCH', async () => {
      stub(STATION);
      prisma.product_variants.findFirst.mockResolvedValue(null);
      await expect(service.open({ station_id: 3, product_id: 10, product_variant_id: 99 } as any)).rejects.toMatchObject({ errorCode: 'PRODUCT_VARIANT_MISMATCH' });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('station_rate: la línea del producto es la cotización por bloques de la estación (4 bloques de 30 min)', async () => {
      stub(STATION, { ...RENTAL_PRODUCT, rental_pricing_mode: 'station_rate' });
      prisma.product_variants.findFirst.mockResolvedValue({ ...VARIANT, price_override: 1, service_duration_minutes: 120 });
      await service.open({ station_id: 3, product_id: 10, product_variant_id: 77 } as any);
      const [line] = itemsFor(200);
      expect(line).toMatchObject({ quantity: 1, service_line_kind: 'rental' });
      expect(Number(line.unit_price)).toBe(80000);
    });

    it('station_rate con una duración que no es múltiplo del bloque rechaza con STATION_009', async () => {
      stub(STATION, { ...RENTAL_PRODUCT, rental_pricing_mode: 'station_rate' });
      prisma.product_variants.findFirst.mockResolvedValue({ ...VARIANT, service_duration_minutes: 45 });
      await expect(service.open({ station_id: 3, product_id: 10, product_variant_id: 77 } as any)).rejects.toMatchObject({ errorCode: 'STATION_009' });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('at_end mantiene UNA sola orden SVC: sin orden de alquiler ni rental_order_id', async () => {
      stub(STATION);
      await service.open({ station_id: 3, product_id: 10, product_variant_id: 77 } as any);
      expect(orderCreate).toHaveBeenCalledTimes(1);
      expect(orderCreate.mock.calls[0][0].data).toMatchObject({ order_number: 'SVC-30', service_session_id: 30, channel: 'pos' });
      expect(tx.service_sessions.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ rental_order_id: expect.anything() }) }));
    });

    it('P2-1 · una estación existente con «al abrir» conserva la orden de alquiler aparte SVC-<id>-R (default seguro)', async () => {
      stub({ ...STATION, rental_charge_timing: 'at_start' });
      const opened: any = await service.open({ station_id: 3, product_id: 10, product_variant_id: 77 } as any);
      expect(orderCreate.mock.calls.map((c: any) => c[0].data.order_number)).toEqual(['SVC-30', 'SVC-30-R']);
      expect(itemsFor(200)).toEqual([]);
      expect(itemsFor(201)).toEqual([expect.objectContaining({ product_id: 10, service_line_kind: 'rental', service_session_id: null })]);
      expect(tx.service_sessions.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { rental_order_id: 201 } }));
      expect(opened).toMatchObject({ order_id: 200, rental_order_id: 201 });
    });

    it('paquete S3 · at_start: el alquiler va en la MISMA cuenta SVC-<id> (sin orden SVC-<id>-R ni rental_order_id)', async () => {
      stub({ ...STATION, rental_charge_timing: 'at_start', rental_at_start_same_account: true });
      const opened: any = await service.open({ station_id: 3, product_id: 10, product_variant_id: 77 } as any);
      expect(orderCreate).toHaveBeenCalledTimes(1);
      expect(orderCreate.mock.calls[0][0].data).toMatchObject({ order_number: 'SVC-30', service_session_id: 30 });
      expect(itemsFor(200)).toEqual([expect.objectContaining({ product_id: 10, service_line_kind: 'rental', service_session_id: 30, product_name: 'Alquiler cancha - 4 horas' })]);
      expect(itemsFor(201)).toEqual([]);
      expect(tx.service_sessions.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ rental_order_id: expect.anything() }) }));
      expect(opened).toMatchObject({ order_id: 200, rental_order_id: null });
    });

    it('paquete S3 · at_start con un servicio común y tarifa por tiempo: bloques previstos y servicio en la misma cuenta SVC', async () => {
      stub({ ...STATION, rental_charge_timing: 'at_start', rental_at_start_same_account: true }, { ...RENTAL_PRODUCT, rental_pricing_mode: null, service_duration_minutes: 60 });
      prisma.product_variants.findFirst.mockResolvedValue(null);
      await service.open({ station_id: 3, product_id: 10 } as any);
      expect(itemsFor(201)).toEqual([]);
      const lines = itemsFor(200);
      expect(lines[0]).toMatchObject({ product_id: 10, service_session_id: 30 });
      expect(lines[0]).not.toHaveProperty('service_line_kind');
      const rentalLine = lines.find((line: any) => line.service_line_kind === 'rental');
      expect(rentalLine).toMatchObject({ product_id: null, product_name: 'Alquiler Sala 1', quantity: 2, service_session_id: 30 });
      expect(Number(rentalLine.total_price)).toBe(40000);
    });

    it('paquete S1 · tarifa fija: at_start cobra un solo bloque aunque el servicio dure más', async () => {
      stub({ ...STATION, rental_charge_timing: 'at_start', rental_at_start_same_account: true, pricing_mode: 'fixed' }, { ...RENTAL_PRODUCT, rental_pricing_mode: null, service_duration_minutes: 60 });
      prisma.product_variants.findFirst.mockResolvedValue(null);
      await service.open({ station_id: 3, product_id: 10 } as any);
      const rentalLine = itemsFor(200).find((line: any) => line.service_line_kind === 'rental');
      expect(rentalLine).toMatchObject({ product_name: 'Alquiler Sala 1', quantity: 1 });
      expect(sessionCreate.mock.calls[0][0].data).toMatchObject({ rental_billing_mode: 'planned', rental_flat: true });
    });

    it('P2-1 · tarifa fija con un servicio station_rate: el walk-in cobra un bloque, sin exigir múltiplo del bloque', async () => {
      stub({ ...STATION, pricing_mode: 'fixed' }, { ...RENTAL_PRODUCT, rental_pricing_mode: 'station_rate', service_duration_minutes: 45 });
      prisma.product_variants.findFirst.mockResolvedValue(null);
      await service.open({ station_id: 3, product_id: 10 } as any);
      const line = itemsFor(200).find((l: any) => l.product_id === 10);
      expect(Number(line.total_price)).toBe(20000);
    });

    it('P2-1 · tarifa por tiempo con un servicio station_rate sigue exigiendo un múltiplo del bloque (sin regresión)', async () => {
      stub({ ...STATION, pricing_mode: 'time' }, { ...RENTAL_PRODUCT, rental_pricing_mode: 'station_rate', service_duration_minutes: 45 });
      prisma.product_variants.findFirst.mockResolvedValue(null);
      await expect(service.open({ station_id: 3, product_id: 10 } as any)).rejects.toMatchObject({ errorCode: 'STATION_009' });
    });

    it('paquete S1 · solo con reserva: un walk-in se rechaza con el mensaje de la estación', async () => {
      stub({ ...STATION, booking_only: true });
      await expect(service.open({ station_id: 3, product_id: 10, product_variant_id: 77 } as any)).rejects.toThrow('Esta estación solo se usa con reserva. Agéndala desde Reservas.');
      expect(orderCreate).not.toHaveBeenCalled();
    });

    it('una reserva ya pagada en línea (su orden trae la línea de alquiler) pasa a ser rental_order_id y la cuenta SVC es nueva', async () => {
      stub(STATION);
      prisma.bookings.findFirst.mockResolvedValue({ id: 7, status: 'confirmed', customer_id: 5, product_id: 10, channel: 'ecommerce', order_id: 55, checked_in_at: null, customer: { email: null } });
      prisma.service_allocations.findFirst.mockResolvedValue({ id: 3, state: 'confirmed', station_id: 3, provider_id: null, end_at: new Date(Date.now() + 3_600_000) });
      prisma.service_sessions.findFirst.mockResolvedValue(null);
      tx.orders.findFirst.mockResolvedValueOnce({ id: 55, state: 'processing', service_session_id: null });
      tx.order_items.findFirst.mockResolvedValueOnce({ id: 1 });
      const opened: any = await service.open({ booking_id: 7 } as any);
      expect(sessionCreate.mock.calls[0][0].data).toMatchObject({ order_id: null, rental_order_id: 55 });
      expect(orderCreate).toHaveBeenCalledTimes(1);
      expect(orderCreate.mock.calls[0][0].data).toMatchObject({ order_number: 'SVC-30', service_session_id: 30, channel: 'pos' });
      // The rental line is already on order 55: the SVC order gets no product line, and the booking keeps its order.
      expect(itemsFor(200)).toEqual([]);
      expect(tx.bookings.updateMany.mock.calls.every((c: any) => !('order_id' in c[0].data))).toBe(true);
      expect(opened).toMatchObject({ order_id: 200, rental_order_id: 55 });
    });

    describe('reserva de alquiler: cotización congelada y orden de reserva (B1, B2)', () => {
      const bookingRow = (over: Record<string, unknown> = {}) => ({
        id: 7, status: 'confirmed', customer_id: 5, product_id: 10, channel: 'pos', order_id: null, checked_in_at: null, quoted_amount: null, customer: { email: null }, ...over,
      });
      // `lateMinutes` past the allocation start: the allocation spans 120 min (4 blocks of 30) and ends `remaining` min from now.
      const allocationRow = (remainingMinutes: number) => {
        const end = new Date(Date.now() + remainingMinutes * 60_000);
        return { id: 3, state: 'confirmed', station_id: 3, provider_id: null, start_at: new Date(end.getTime() - 120 * 60_000), end_at: end };
      };
      const stationRateProduct = { ...RENTAL_PRODUCT, rental_pricing_mode: 'station_rate' };
      // QUI-1166: a booking order written by the panel (agenda form, prepay link): POS channel, immediate handover.
      const bookingOrder = (over: Record<string, unknown> = {}) => ({
        id: 55, state: 'created', service_session_id: null, channel: 'pos', delivery_type: 'direct_delivery', grand_total: 400000, payments: [], ...over,
      });
      const orderLines = (lines: any[]) => {
        // Mimics the `OR` of the lookup: a line matches when it satisfies every key of one alternative.
        tx.order_items.findFirst.mockImplementation(({ where }: any) => Promise.resolve(
          lines.find((l) => (where.OR ?? [where]).some((c: any) => Object.entries(c).every(([k, v]) => (v === null ? l[k] == null : l[k] === v)))) ?? null,
        ));
      };

      it('P1: una reserva station_rate abre aunque el check-in no caiga en el borde del bloque (usa la cotización de la asignación)', async () => {
        stub(STATION, stationRateProduct);
        prisma.bookings.findFirst.mockResolvedValue(bookingRow());
        prisma.service_allocations.findFirst.mockResolvedValue(allocationRow(115)); // 5 min late
        prisma.service_sessions.findFirst.mockResolvedValue(null);
        const opened: any = await service.open({ booking_id: 7 } as any);
        expect(opened).toMatchObject({ id: 30 });
        // 4 blocks of 30 min × 20.000 over the whole booked span, not over the remaining 115 min.
        const [line] = itemsFor(200);
        expect(line).toMatchObject({ product_id: 10, service_line_kind: 'rental' });
        expect(Number(line.unit_price)).toBe(80000);
      });

      it('una reserva con quoted_amount congelado se cobra a esa cifra', async () => {
        stub(STATION, stationRateProduct);
        prisma.bookings.findFirst.mockResolvedValue(bookingRow({ quoted_amount: '95000.00' }));
        prisma.service_allocations.findFirst.mockResolvedValue(allocationRow(115));
        prisma.service_sessions.findFirst.mockResolvedValue(null);
        await service.open({ booking_id: 7 } as any);
        expect(Number(itemsFor(200)[0].unit_price)).toBe(95000);
      });

      // H-2: a station_rate rental is taxed with the STATION's rental tax (the one that priced the quote), never the product's.
      const stationTax19Exclusive = () => {
        shippingTax.taxRowsForCategory.mockResolvedValue([{ tax_rate_id: 31, name: 'IVA 19%', rate: 0.19, tax_type: 'iva', is_inclusive: false }]);
        tx.product_tax_assignments.findMany.mockResolvedValue([
          { product_id: 10, is_inclusive: true, tax_categories: { tax_type: 'iva', tax_rates: [{ id: 5, name: 'IVA producto 5%', rate: 0.05 }] } },
        ]);
      };

      it('H-2: la cotización congelada (bruto) se cobra exacta, gravada con el IVA sumado de la estación y no con el del producto', async () => {
        stub({ ...STATION, rental_tax_category_id: 8, rental_tax_is_inclusive: false }, stationRateProduct);
        stationTax19Exclusive();
        prisma.bookings.findFirst.mockResolvedValue(bookingRow({ quoted_amount: '119000.00' }));
        prisma.service_allocations.findFirst.mockResolvedValue(allocationRow(115));
        prisma.service_sessions.findFirst.mockResolvedValue(null);
        await service.open({ booking_id: 7 } as any);
        const [line] = itemsFor(200);
        expect(Number(line.unit_price)).toBe(100000);
        expect(Number(line.tax_amount_item)).toBe(19000);
        expect(Number(line.final_unit_price)).toBe(119000);
        // The stored row keeps the station's real flag (added on top), not the inclusive one used to split the gross.
        expect(line.order_item_taxes.create).toEqual([expect.objectContaining({ tax_rate_id: 31, tax_amount: 19000, is_inclusive: false })]);
        expect(shippingTax.taxRowsForCategory).toHaveBeenCalledWith(tx, { tax_category_id: 8, tax_is_inclusive: false, store_id: 1 });
      });

      describe('QUI-1413: la reserva se atiende como se hizo aunque la estación cambie su cobro', () => {
        const openWithTerms = async (station: any, product: any, booking: any, terms: any, arrange?: () => void) => {
          stub(station, product);
          prisma.bookings.findFirst.mockResolvedValue(bookingRow(booking));
          prisma.service_allocations.findFirst.mockResolvedValue({
            ...allocationRow(115),
            station_terms: { product_id: 10, duration_minutes: 60, rate_windows: [], ...terms },
          });
          prisma.service_sessions.findFirst.mockResolvedValue(null);
          arrange?.();
          return service.open({ booking_id: 7 } as any);
        };
        const free = { rental_pricing_mode: 'fixed_price', rules: { deposit_policy: 'none', rental_block_minutes: null, rental_block_price: null, rental_tax_category_id: null } };
        const chargedProduct = { ...stationRateProduct, base_price: 50000 };

        it('gratis → cobra: abre y no cobra el precio nuevo ni su impuesto', async () => {
          await openWithTerms(STATION, chargedProduct, { quoted_amount: '0.00' }, free);
          const [line] = itemsFor(200);
          expect(Number(line.final_unit_price)).toBe(0);
          expect(line.order_item_taxes).toBeUndefined();
          expect(sessionCreate.mock.calls[0][0].data).toMatchObject({ rental_block_minutes: null, rental_block_price: null });
        });

        it('anticipo consumible → cobra: abre con el anticipo recibido y sus reglas', async () => {
          deposits.balanceOf.mockResolvedValue(balance(200000));
          await openWithTerms(STATION, chargedProduct, { quoted_amount: '0.00' }, {
            ...free,
            rules: { ...free.rules, deposit_policy: 'required', deposit_amount: '200000', leftover_policy: 'minimum_spend' },
          });
          expect(Number(itemsFor(200)[0].final_unit_price)).toBe(0);
          expect(sessionCreate.mock.calls[0][0].data).toMatchObject({ deposit_policy: 'required', leftover_policy: 'minimum_spend' });
        });

        describe('reserva de un servicio manual hecha antes de que la estación ofreciera el suyo', () => {
          // It accepted 50 %; the station asks for the full payment since it was activated.
          const halfPaid = (paid: number) => {
            const payments = [{ amount: paid, withheld_amount: 0, state: 'succeeded' }];
            return openWithTerms(
              { ...STATION, booking_prepay_mode: 'full', booking_prepay_percent: null, booking_prepay_amount: null, deposit_policy: 'none' },
              stationRateProduct,
              { quoted_amount: '80000.00', order_id: 55 },
              { manual_service: true, rental_pricing_mode: 'station_rate', rules: { booking_prepay_mode: 'partial', booking_prepay_percent: '50', booking_prepay_amount: null, rental_block_minutes: 30, rental_block_price: '20000' } },
              () => {
                prisma.orders.findFirst.mockResolvedValue({ state: 'created', payments });
                tx.orders.findFirst.mockResolvedValueOnce(bookingOrder({ payments, grand_total: 80000 }));
                orderLines([{ id: 1, order_id: 55, product_id: 10, service_line_kind: null, cancelled_at: null }]);
              },
            );
          };

          it('abono 50 % → pago completo: abre con los $40.000 que pagó; con menos no', async () => {
            await expect(halfPaid(40000)).resolves.toMatchObject({ id: 30 });
            await expect(halfPaid(30000)).rejects.toMatchObject({ errorCode: 'STATION_BOOKING_021' });
          });

          it('un servicio de precio fijo sigue cobrando su precio y su impuesto del catálogo', async () => {
            await openWithTerms(STATION, { ...RENTAL_PRODUCT, base_price: 50000 }, { quoted_amount: null }, { ...free, manual_service: true }, stationTax19Exclusive);
            const [line] = itemsFor(200);
            expect(Number(line.final_unit_price)).toBe(50000);
            expect(line.order_item_taxes.create).toEqual([expect.objectContaining({ tax_rate_id: 5, is_inclusive: true })]);
          });
        });

        it('cobra → gratis: cobra la cotización guardada con el impuesto con que se cotizó', async () => {
          shippingTax.taxRowsForCategory.mockResolvedValue([{ tax_rate_id: 31, name: 'IVA 19%', rate: 0.19, tax_type: 'iva', is_inclusive: false }]);
          await openWithTerms(
            { ...STATION, rental_block_minutes: null, rental_block_price: null, rental_tax_category_id: null },
            { ...RENTAL_PRODUCT, base_price: 0 },
            { quoted_amount: '119000.00' },
            { rental_pricing_mode: 'station_rate', rules: { rental_block_minutes: 30, rental_block_price: '25000', rental_tax_category_id: 8, rental_tax_is_inclusive: false } },
          );
          const [line] = itemsFor(200);
          expect(Number(line.unit_price)).toBe(100000);
          expect(Number(line.final_unit_price)).toBe(119000);
          expect(shippingTax.taxRowsForCategory).toHaveBeenCalledWith(tx, { tax_category_id: 8, tax_is_inclusive: false, store_id: 1 });
        });
      });

      it('H-2: un walk-in station_rate at_start lleva a la cuenta de la atención el precio por bloques más el IVA sumado de la estación', async () => {
        stub({ ...STATION, rental_charge_timing: 'at_start', rental_at_start_same_account: true, rental_tax_category_id: 8, rental_tax_is_inclusive: false }, stationRateProduct);
        stationTax19Exclusive();
        prisma.product_variants.findFirst.mockResolvedValue({ ...VARIANT, price_override: 1, service_duration_minutes: 120 });
        await service.open({ station_id: 3, product_id: 10, product_variant_id: 77 } as any);
        expect(itemsFor(201)).toEqual([]);
        const [line] = itemsFor(200);
        expect(line).toMatchObject({ product_id: 10, service_line_kind: 'rental', service_session_id: 30 });
        expect(Number(line.unit_price)).toBe(80000);
        expect(Number(line.tax_amount_item)).toBe(15200);
        expect(Number(line.final_unit_price)).toBe(95200);
        expect(line.order_item_taxes.create).toEqual([expect.objectContaining({ tax_rate_id: 31, is_inclusive: false })]);
      });

      it('regresión: un producto fixed_price sigue gravado con el impuesto del producto', async () => {
        stub({ ...STATION, rental_tax_category_id: 8, rental_tax_is_inclusive: false });
        stationTax19Exclusive();
        await service.open({ station_id: 3, product_id: 10, product_variant_id: 77 } as any);
        const [line] = itemsFor(200);
        expect(line.order_item_taxes.create).toEqual([expect.objectContaining({ tax_rate_id: 5, is_inclusive: true })]);
        expect(Number(line.final_unit_price)).toBe(300000);
        expect(shippingTax.taxRowsForCategory).not.toHaveBeenCalled();
      });

      it('regresión: un walk-in station_rate sigue exigiendo el múltiplo del bloque al cotizar', async () => {
        stub(STATION, stationRateProduct);
        prisma.product_variants.findFirst.mockResolvedValue({ ...VARIANT, service_duration_minutes: 45 });
        await expect(service.open({ station_id: 3, product_id: 10, product_variant_id: 77 } as any)).rejects.toMatchObject({ errorCode: 'STATION_009' });
      });

      it('P2: la orden de reserva pagada en línea con una línea sin kind es la orden de alquiler (sin segunda línea de alquiler)', async () => {
        stub({ ...STATION, rental_charge_timing: 'at_start' }, stationRateProduct);
        prisma.bookings.findFirst.mockResolvedValue(bookingRow({ channel: 'ecommerce', order_id: 55 }));
        prisma.service_allocations.findFirst.mockResolvedValue(allocationRow(115));
        prisma.service_sessions.findFirst.mockResolvedValue(null);
        tx.orders.findFirst.mockResolvedValueOnce({ id: 55, state: 'processing', service_session_id: null });
        orderLines([{ id: 1, order_id: 55, product_id: 10, service_line_kind: null, cancelled_at: null }]);
        const opened: any = await service.open({ booking_id: 7 } as any);
        expect(opened).toMatchObject({ rental_order_id: 55 });
        expect(sessionCreate.mock.calls[0][0].data).toMatchObject({ rental_order_id: 55, order_id: null });
        expect(orderCreate.mock.calls.map((c: any) => c[0].data.order_number)).toEqual(['SVC-30']);
        expect(itemsFor(200)).toEqual([]);
        expect(itemsFor(201)).toEqual([]);
        // The legacy line is tagged so the rest of the flow finds it by kind.
        expect(tx.order_items.updateMany).toHaveBeenCalledWith({ where: { id: 1, order_id: 55 }, data: { service_line_kind: 'rental' } });
      });

      it('QUI-1166: una reserva prepagada por enlace (orden created con el alquiler) abre con ESA orden: sin SVC aparte ni orden -R', async () => {
        stub({ ...STATION, rental_charge_timing: 'at_start' }, stationRateProduct);
        prisma.bookings.findFirst.mockResolvedValue(bookingRow({ order_id: 55 }));
        prisma.service_allocations.findFirst.mockResolvedValue(allocationRow(115));
        prisma.service_sessions.findFirst.mockResolvedValue(null);
        tx.orders.findFirst.mockResolvedValueOnce(bookingOrder());
        orderLines([{ id: 1, order_id: 55, product_id: 10, service_line_kind: null, cancelled_at: null }]);
        const opened: any = await service.open({ booking_id: 7 } as any);
        expect(opened).toMatchObject({ order_id: 55, rental_order_id: null });
        expect(sessionCreate.mock.calls[0][0].data).toMatchObject({ order_id: 55 });
        expect(sessionCreate.mock.calls[0][0].data).not.toHaveProperty('rental_order_id');
        expect(orderCreate).not.toHaveBeenCalled();
        // The booking order goes back to draft for the session, and its line is tagged as THE rental.
        expect(tx.orders.updateMany).toHaveBeenCalledWith({
          where: { id: 55, store_id: 1, state: { in: ['draft', 'created'] }, service_session_id: null },
          // Nothing paid yet: the whole booking total is owed (the stored balance of a booking order is not kept).
          data: expect.objectContaining({ service_session_id: 30, state: 'draft', total_paid: 0, remaining_balance: 400000 }),
        });
        expect(tx.order_items.updateMany).toHaveBeenCalledWith({ where: { id: 1, order_id: 55 }, data: { service_line_kind: 'rental' } });
        expect(tx.invoices.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ order_id: 55 }) }));
      });

      it.each([
        ['owed', 400000, 380000, 20000],
        ['discount', 380000, 380000, 0],
      ])('QUI-1397: «Iniciar» conserva el saldo de lo devuelto (%s)', async (order_effect, grand_total, total_paid, remaining_balance) => {
        stub({ ...STATION, rental_charge_timing: 'at_start' }, stationRateProduct);
        prisma.bookings.findFirst.mockResolvedValue(bookingRow({ order_id: 55 }));
        prisma.service_allocations.findFirst.mockResolvedValue(allocationRow(115));
        prisma.service_sessions.findFirst.mockResolvedValue(null);
        tx.orders.findFirst.mockResolvedValueOnce(bookingOrder({
          grand_total, tip_amount: 0,
          payments: [{ id: 1, amount: 400000, withheld_amount: 0, state: 'partially_refunded' }],
          refunds: [{
            state: 'completed', amount: 20000, payment_id: 1, subtotal_refund: 0, tax_refund: 0, shipping_refund: 0,
            order_effect, order_discount_amount: order_effect === 'discount' ? 20000 : null, refund_items: [],
          }],
        }));
        orderLines([{ id: 1, order_id: 55, product_id: 10, service_line_kind: null, cancelled_at: null }]);
        await service.open({ booking_id: 7 } as any);
        expect(tx.orders.updateMany).toHaveBeenCalledWith(expect.objectContaining({
          data: expect.objectContaining({ state: 'draft', total_paid, remaining_balance }),
        }));
      });

      it('QUI-1166: una orden de reserva created SIN alquiler (servicio común) también es la cuenta de la atención', async () => {
        stub(STATION, { ...RENTAL_PRODUCT, rental_pricing_mode: null });
        prisma.bookings.findFirst.mockResolvedValue(bookingRow({ order_id: 55 }));
        prisma.service_allocations.findFirst.mockResolvedValue(allocationRow(115));
        prisma.service_sessions.findFirst.mockResolvedValue(null);
        tx.orders.findFirst.mockResolvedValueOnce(bookingOrder());
        orderLines([{ id: 1, order_id: 55, product_id: 10, service_line_kind: null, cancelled_at: null }]);
        await expect(service.open({ booking_id: 7 } as any)).resolves.toMatchObject({ order_id: 55, rental_order_id: null });
        expect(orderCreate).not.toHaveBeenCalled();
        expect(tx.orders.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ service_session_id: 30, state: 'draft' }) }));
      });

      it('regresión: una orden de reserva ya facturada mantiene el flujo anterior (orden de alquiler + cuenta SVC)', async () => {
        stub({ ...STATION, rental_charge_timing: 'at_start' }, stationRateProduct);
        prisma.bookings.findFirst.mockResolvedValue(bookingRow({ order_id: 55 }));
        prisma.service_allocations.findFirst.mockResolvedValue(allocationRow(115));
        prisma.service_sessions.findFirst.mockResolvedValue(null);
        tx.orders.findFirst.mockResolvedValueOnce(bookingOrder());
        tx.invoices.findFirst.mockResolvedValue({ id: 900 });
        orderLines([{ id: 1, order_id: 55, product_id: 10, service_line_kind: null, cancelled_at: null }]);
        await expect(service.open({ booking_id: 7 } as any)).resolves.toMatchObject({ order_id: 200, rental_order_id: 55 });
        expect(orderCreate.mock.calls.map((c: any) => c[0].data.order_number)).toEqual(['SVC-30']);
      });

      it('regresión: una orden de reserva ya facturada SIN alquiler sigue rechazando con STATION_006', async () => {
        stub(STATION, { ...RENTAL_PRODUCT, rental_pricing_mode: null });
        prisma.bookings.findFirst.mockResolvedValue(bookingRow({ order_id: 55 }));
        prisma.service_allocations.findFirst.mockResolvedValue(allocationRow(115));
        prisma.service_sessions.findFirst.mockResolvedValue(null);
        tx.orders.findFirst.mockResolvedValueOnce(bookingOrder());
        tx.invoices.findFirst.mockResolvedValue({ id: 900 });
        orderLines([{ id: 1, order_id: 55, product_id: 10, service_line_kind: null, cancelled_at: null }]);
        await expect(service.open({ booking_id: 7 } as any)).rejects.toMatchObject({ errorCode: 'STATION_006' });
      });

      describe('QUI-1166 P2-7: «Iniciar» nunca toma una orden de reserva con un cobro en curso', () => {
        const openRental = async (order: Record<string, unknown>) => {
          stub({ ...STATION, rental_charge_timing: 'at_start' }, stationRateProduct);
          prisma.bookings.findFirst.mockResolvedValue(bookingRow({ order_id: 55 }));
          prisma.service_allocations.findFirst.mockResolvedValue(allocationRow(115));
          prisma.service_sessions.findFirst.mockResolvedValue(null);
          tx.orders.findFirst.mockResolvedValueOnce(bookingOrder(order));
          orderLines([{ id: 1, order_id: 55, product_id: 10, service_line_kind: null, cancelled_at: null }]);
          return service.open({ booking_id: 7 } as any);
        };
        const tookBookingOrder = () =>
          tx.orders.updateMany.mock.calls.some((c: any) => c[0].where.id === 55 && c[0].data.service_session_id === 30);
        const expectPreviousFlow = async (opened: Promise<unknown>) => {
          await expect(opened).resolves.toMatchObject({ order_id: 200, rental_order_id: 55 });
          expect(orderCreate.mock.calls.map((c: any) => c[0].data.order_number)).toEqual(['SVC-30']);
          expect(tookBookingOrder()).toBe(false);
        };

        it('un pago por pasarela sin confirmar (pending) deja la orden como orden de alquiler aparte, sin pasarla a borrador', async () => {
          await expectPreviousFlow(openRental({ grand_total: 400000, payments: [{ amount: 400000, withheld_amount: 0, state: 'pending' }] }));
        });

        it('un pago autorizado sin capturar (authorized) tampoco se fusiona', async () => {
          await expectPreviousFlow(openRental({ payments: [{ amount: 400000, withheld_amount: 0, state: 'authorized' }] }));
        });

        it('un enlace de pago abierto sobre la orden deja el flujo anterior', async () => {
          stub({ ...STATION, rental_charge_timing: 'at_start' }, stationRateProduct);
          tx.payment_links.findFirst.mockResolvedValue({ id: 3 });
          prisma.bookings.findFirst.mockResolvedValue(bookingRow({ order_id: 55 }));
          prisma.service_allocations.findFirst.mockResolvedValue(allocationRow(115));
          prisma.service_sessions.findFirst.mockResolvedValue(null);
          tx.orders.findFirst.mockResolvedValueOnce(bookingOrder());
          orderLines([{ id: 1, order_id: 55, product_id: 10, service_line_kind: null, cancelled_at: null }]);
          await expectPreviousFlow(service.open({ booking_id: 7 } as any));
          expect(tx.payment_links.findFirst).toHaveBeenCalledWith({ where: { store_id: 1, order_id: 55, status: 'active' }, select: { id: true } });
        });

        it('una solicitud de prepago abierta o por confirmar (comprobante) deja el flujo anterior', async () => {
          stub({ ...STATION, rental_charge_timing: 'at_start' }, stationRateProduct);
          tx.payment_requests.findFirst.mockResolvedValue({ id: 8 });
          prisma.bookings.findFirst.mockResolvedValue(bookingRow({ order_id: 55 }));
          prisma.service_allocations.findFirst.mockResolvedValue(allocationRow(115));
          prisma.service_sessions.findFirst.mockResolvedValue(null);
          tx.orders.findFirst.mockResolvedValueOnce(bookingOrder());
          orderLines([{ id: 1, order_id: 55, product_id: 10, service_line_kind: null, cancelled_at: null }]);
          await expectPreviousFlow(service.open({ booking_id: 7 } as any));
          expect(tx.payment_requests.findFirst).toHaveBeenCalledWith({
            where: { store_id: 1, purpose: 'service_rental:7', status: { in: ['pending', 'awaiting_confirmation'] } },
            select: { id: true },
          });
        });

        it('una venta POS con pasarela (pending_payment) no pasa a borrador: flujo anterior', async () => {
          await expectPreviousFlow(openRental({ state: 'pending_payment' }));
        });

        it('un servicio sin alquiler con un cobro en curso rechaza con STATION_006 y dice por qué, sin tocar la orden', async () => {
          stub(STATION, { ...RENTAL_PRODUCT, rental_pricing_mode: null });
          prisma.bookings.findFirst.mockResolvedValue(bookingRow({ order_id: 55 }));
          prisma.service_allocations.findFirst.mockResolvedValue(allocationRow(115));
          prisma.service_sessions.findFirst.mockResolvedValue(null);
          tx.orders.findFirst.mockResolvedValueOnce(bookingOrder({ payments: [{ amount: 100000, withheld_amount: 0, state: 'pending' }] }));
          orderLines([{ id: 1, order_id: 55, product_id: 10, service_line_kind: null, cancelled_at: null }]);
          await expect(service.open({ booking_id: 7 } as any)).rejects.toMatchObject({
            errorCode: 'STATION_006',
            message: expect.stringContaining('cobro en curso'),
          });
          expect(tx.orders.updateMany).not.toHaveBeenCalled();
        });
      });

      describe('QUI-1166: solo una venta presencial con entrega inmediata se fusiona', () => {
        const openWith = async (order: Record<string, unknown>) => {
          stub({ ...STATION, rental_charge_timing: 'at_start' }, stationRateProduct);
          prisma.bookings.findFirst.mockResolvedValue(bookingRow({ order_id: 55 }));
          prisma.service_allocations.findFirst.mockResolvedValue(allocationRow(115));
          prisma.service_sessions.findFirst.mockResolvedValue(null);
          tx.orders.findFirst.mockResolvedValueOnce(bookingOrder(order));
          orderLines([{ id: 1, order_id: 55, product_id: 10, service_line_kind: null, cancelled_at: null }]);
          return service.open({ booking_id: 7 } as any);
        };

        it('S2 · una reserva pagada en línea (ecommerce) usa SU orden como la cuenta de la atención y pasa al carril presencial', async () => {
          await expect(openWith({ channel: 'ecommerce' })).resolves.toMatchObject({ order_id: 55, rental_order_id: null });
          expect(orderCreate).not.toHaveBeenCalled();
          expect(tx.orders.updateMany).toHaveBeenCalledWith(expect.objectContaining({
            where: expect.objectContaining({ id: 55 }),
            data: expect.objectContaining({ service_session_id: 30, state: 'draft', delivery_type: 'dine_in' }),
          }));
        });

        it('regresión: una orden POS a domicilio mantiene el flujo anterior', async () => {
          await expect(openWith({ delivery_type: 'home_delivery' })).resolves.toMatchObject({ order_id: 200, rental_order_id: 55 });
        });

        it('regresión: una orden que agrupa otra reserva u otro producto mantiene el flujo anterior', async () => {
          stub({ ...STATION, rental_charge_timing: 'at_start' }, stationRateProduct);
          tx.bookings.findFirst.mockResolvedValue({ id: 8 });
          prisma.bookings.findFirst.mockResolvedValue(bookingRow({ order_id: 55 }));
          prisma.service_allocations.findFirst.mockResolvedValue(allocationRow(115));
          prisma.service_sessions.findFirst.mockResolvedValue(null);
          tx.orders.findFirst.mockResolvedValueOnce(bookingOrder());
          orderLines([{ id: 1, order_id: 55, product_id: 10, service_line_kind: null, cancelled_at: null }]);
          await expect(service.open({ booking_id: 7 } as any)).resolves.toMatchObject({ order_id: 200, rental_order_id: 55 });
          expect(tx.bookings.findFirst).toHaveBeenCalledWith({ where: { store_id: 1, order_id: 55, id: { not: 7 } }, select: { id: true } });
        });

        it('al fusionar, la cuenta arranca con lo pagado de verdad: $200.000 pagados de $400.000 → saldo $200.000', async () => {
          await expect(openWith({ payments: [{ amount: 200000, withheld_amount: 0, state: 'succeeded' }] })).resolves.toMatchObject({ order_id: 55, rental_order_id: null });
          expect(tx.orders.updateMany).toHaveBeenCalledWith({
            where: { id: 55, store_id: 1, state: { in: ['draft', 'created'] }, service_session_id: null },
            data: expect.objectContaining({ service_session_id: 30, state: 'draft', total_paid: 200000, remaining_balance: 200000 }),
          });
        });
      });

      describe('hotfix prod 9-dic: «Iniciar» una reserva vendida en el POS (BKG-20261209-0002)', () => {
        // Cava con anticipo consumible obligatorio de $400.000; servicio a $0; la venta POS (orden 55) ya está cerrada.
        const CAVA = { ...STATION, deposit_policy: 'required', deposit_amount: 400000, deposit_exhausted_policy: 'overflow', leftover_policy: 'refund_or_credit' };
        const SERVICE = { ...RENTAL_PRODUCT, rental_pricing_mode: null };
        const SOLD_LINE = { id: 1, order_id: 55, product_id: 10, service_line_kind: null, cancelled_at: null };
        const openSold = async (order: Record<string, unknown>, booking: Record<string, unknown> = {}, arrange?: () => void) => {
          stub(CAVA, SERVICE);
          arrange?.();
          deposits.balanceOf.mockResolvedValue(balance(500000));
          prisma.bookings.findFirst.mockResolvedValue(bookingRow({ order_id: 55, quoted_amount: '0.00', cart_item_id: 'cart-1', ...booking }));
          prisma.service_allocations.findFirst.mockResolvedValue(allocationRow(115));
          prisma.service_sessions.findFirst.mockResolvedValue(null);
          tx.orders.findFirst.mockResolvedValueOnce(bookingOrder({ state: 'finished', grand_total: 0, ...order }));
          orderLines([SOLD_LINE]);
          return service.open({ booking_id: 7 } as any);
        };
        // The sale is not reopened nor re-linked (no order/booking update). Its deposit advance payment does leave it
        // for the attention account: that is `moveToOrderInTx` (real service: service-deposits.service.spec.ts).
        const touchedSale = () =>
          tx.orders.updateMany.mock.calls.some((c: any) => c[0].where.id === 55) ||
          tx.bookings.updateMany.mock.calls.some((c: any) => 'order_id' in (c[0].data ?? {}));

        it('la venta cerrada ($0, finished) no bloquea: abre su propia cuenta y la cuenta arranca con el anticipo', async () => {
          await expect(openSold({})).resolves.toMatchObject({ id: 30, order_id: 200, rental_order_id: null });
          expect(orderCreate.mock.calls.map((c: any) => c[0].data.order_number)).toEqual(['SVC-30']);
          // El anticipo (pagado en la venta o aún sin orden) pasa a ser pago de la cuenta de la atención.
          expect(deposits.moveToOrderInTx).toHaveBeenCalledWith(tx, { store_id: 1, booking_id: 7, session_id: 30, order_id: 200, user_id: 9 });
          // La venta no se reabre ni se re-enlaza, y el servicio vendido no se cobra otra vez en la cuenta.
          expect(touchedSale()).toBe(false);
          expect(itemsFor(200)).toEqual([]);
          expect(sessionCreate.mock.calls[0][0].data).toMatchObject({ order_id: null, booking_id: 7, deposit_policy: 'required', deposit_on_order: true });
        });

        it('una venta a crédito que agrupa otra reserva (created, no fusionable) también abre su propia cuenta', async () => {
          const otherBooking = () => tx.bookings.findFirst.mockResolvedValue({ id: 8 });
          await expect(openSold({ state: 'created', grand_total: 50000 }, {}, otherBooking)).resolves.toMatchObject({ order_id: 200 });
          expect(touchedSale()).toBe(false);
        });

        it('r2: una venta pagada que espera cocina (processing) no se vuelve la cuenta: la atención abre la suya', async () => {
          await expect(
            openSold({ state: 'processing', grand_total: 30000, payments: [{ amount: 30000, withheld_amount: 0, state: 'succeeded' }] }),
          ).resolves.toMatchObject({ order_id: 200, rental_order_id: null });
          expect(touchedSale()).toBe(false);
          expect(deposits.moveToOrderInTx).toHaveBeenCalledWith(tx, expect.objectContaining({ booking_id: 7, session_id: 30, order_id: 200 }));
        });

        it('r3 regresión: una venta en processing con saldo pendiente sigue la regla anterior (la atención la toma como su cuenta)', async () => {
          await expect(openSold({ state: 'processing', grand_total: 30000, payments: [] })).resolves.toMatchObject({ order_id: 55 });
          expect(orderCreate).not.toHaveBeenCalled();
        });

        it('regresión: una venta cancelada sigue rechazando con STATION_006', async () => {
          await expect(openSold({ state: 'cancelled' })).rejects.toMatchObject({ errorCode: 'STATION_006' });
          expect(orderCreate).not.toHaveBeenCalled();
        });

        it('regresión: una venta que ya es la cuenta de otra atención sigue rechazando con STATION_006', async () => {
          await expect(openSold({ service_session_id: 99 })).rejects.toMatchObject({ errorCode: 'STATION_006' });
          expect(orderCreate).not.toHaveBeenCalled();
        });

        it('regresión: una orden cerrada que no vendió la reserva como línea (agenda) sigue rechazando con STATION_006', async () => {
          await expect(openSold({}, { cart_item_id: null })).rejects.toMatchObject({ errorCode: 'STATION_006' });
          orderLines([]);
          await expect(openSold({}, { cart_item_id: 'cart-2' })).rejects.toMatchObject({ errorCode: 'STATION_006' });
        });

        it('regresión: una venta POS abierta solo con la reserva (created) se sigue tomando como la cuenta', async () => {
          await expect(openSold({ state: 'created', grand_total: 0 })).resolves.toMatchObject({ order_id: 55, rental_order_id: null });
          expect(orderCreate).not.toHaveBeenCalled();
          expect(deposits.moveToOrderInTx).toHaveBeenCalledWith(tx, expect.objectContaining({ booking_id: 7, session_id: 30, order_id: 55 }));
        });
      });

      describe('QUI-1166: estación con alquiler y anticipo obligatorio ($400.000 / $200.000)', () => {
        const DEPOSIT_STATION = { ...STATION, deposit_policy: 'required', deposit_amount: 200000, deposit_exhausted_policy: 'overflow', leftover_policy: 'refund_or_credit' };
        const openWithPaid = async (paid: number) => {
          stub(DEPOSIT_STATION, stationRateProduct);
          prisma.bookings.findFirst.mockResolvedValue(bookingRow({ order_id: 55, quoted_amount: '400000.00' }));
          prisma.service_allocations.findFirst.mockResolvedValue(allocationRow(115));
          prisma.service_sessions.findFirst.mockResolvedValue(null);
          prisma.orders.findFirst.mockResolvedValue({ state: 'created', payments: paid ? [{ amount: paid, withheld_amount: 0, state: 'succeeded' }] : [] });
          tx.orders.findFirst.mockResolvedValueOnce(bookingOrder({ payments: paid ? [{ amount: paid, withheld_amount: 0, state: 'succeeded' }] : [] }));
          orderLines([{ id: 1, order_id: 55, product_id: 10, service_line_kind: null, cancelled_at: null }]);
          return service.open({ booking_id: 7 } as any);
        };

        it('sin el mínimo pagado en la orden, «Iniciar» rechaza con STATION_BOOKING_021 y no abre nada', async () => {
          await expect(openWithPaid(150000)).rejects.toMatchObject({ errorCode: 'STATION_BOOKING_021' });
          expect(prisma.$transaction).not.toHaveBeenCalled();
        });

        it('con el mínimo pagado abre sobre la misma orden y sin reglas de anticipo consumible en la sesión', async () => {
          await expect(openWithPaid(200000)).resolves.toMatchObject({ order_id: 55, rental_order_id: null });
          expect(sessionCreate.mock.calls[0][0].data).not.toHaveProperty('deposit_policy');
          expect(deposits.receiveInTx).not.toHaveBeenCalled();
        });

        it('regresión: con alquiler $0 el anticipo sigue siendo consumible (billetera) y lo exige SERVICE_DEPOSIT_008', async () => {
          stub(DEPOSIT_STATION, { ...RENTAL_PRODUCT, rental_pricing_mode: null });
          prisma.bookings.findFirst.mockResolvedValue(bookingRow({ order_id: null, quoted_amount: '0.00' }));
          prisma.service_allocations.findFirst.mockResolvedValue(allocationRow(115));
          prisma.service_sessions.findFirst.mockResolvedValue(null);
          await expect(service.open({ booking_id: 7 } as any)).rejects.toMatchObject({ errorCode: 'SERVICE_DEPOSIT_008' });
        });
      });

      describe('QUI-1189: reserva de agenda con precio en una estación en modo «recargar»', () => {
        const RECHARGE_STATION = { ...STATION, deposit_policy: 'required', deposit_amount: 200000, deposit_exhausted_policy: 'recharge', leftover_policy: 'refund_or_credit' };
        const openRecharge = async (station: Record<string, unknown>) => {
          stub(station, stationRateProduct);
          prisma.bookings.findFirst.mockResolvedValue(bookingRow({ order_id: 55, quoted_amount: '400000.00' }));
          prisma.service_allocations.findFirst.mockResolvedValue(allocationRow(115));
          prisma.service_sessions.findFirst.mockResolvedValue(null);
          const payments = [{ amount: 200000, withheld_amount: 0, state: 'succeeded' }];
          prisma.orders.findFirst.mockResolvedValue({ state: 'created', payments });
          tx.orders.findFirst.mockResolvedValueOnce(bookingOrder({ payments }));
          // Every later read of the account sees what the booking prepaid.
          tx.orders.findFirst.mockResolvedValue({ customer_id: 5, currency: 'COP', total_paid: 200000, grand_total: 400000, tip_amount: 0 });
          orderLines([{ id: 1, order_id: 55, product_id: 10, service_line_kind: null, cancelled_at: null }]);
          // The booking order carries the booked rental ($400.000): that is the account's booked cost.
          tx.order_items.findMany.mockResolvedValue([{ service_line_kind: 'rental', final_unit_price: 400000, quantity: 1, created_at: null }]);
          return service.open({ booking_id: 7 } as any);
        };
        const budgetsOf = () => tx.service_budgets.create.mock.calls.map((c: any) => c[0].data).filter((d: any) => d.is_system === false);

        it('r6 P1-1 (A): copia las reglas y el tope cubre la cuenta ($400.000 = alquiler), no solo lo prepagado: «Cobrar» no se bloquea; el cupo de consumo lo decide el chequeo', async () => {
          await expect(openRecharge(RECHARGE_STATION)).resolves.toMatchObject({ order_id: 55 });
          expect(sessionCreate.mock.calls[0][0].data).toMatchObject({ deposit_policy: 'required', deposit_exhausted_policy: 'recharge', leftover_policy: 'refund_or_credit' });
          const caps = budgetsOf();
          expect(Number(caps[caps.length - 1].amount)).toBeGreaterThanOrEqual(400000);
          // The charge check compares grand_total ($400.000) with that cap: covered.
          tx.service_budgets.findFirst.mockResolvedValue({ ...caps[caps.length - 1], version: 1 });
          await expect((service as any).ensureChargeBudget(tx, 1, 30, 55)).resolves.toEqual({ covered: true });
        });

        it('r6 P1-1 (B): estación con anticipo opcional y sin anticipo recibido: no escribe tope (la compuerta está inactiva)', async () => {
          await expect(openRecharge({ ...RECHARGE_STATION, deposit_policy: 'optional' })).resolves.toMatchObject({ order_id: 55 });
          expect(budgetsOf()).toHaveLength(0);
        });

        it('P3-2: la sesión de una reserva con precio no guarda «Requerido» (lo cubrió la regla del prepago del alquiler)', async () => {
          await openRecharge(RECHARGE_STATION);
          expect(sessionCreate.mock.calls[0][0].data).toHaveProperty('deposit_required_amount', null);
        });

        it('regresión: con «cobrar la diferencia al final» la sesión sigue sin reglas ni tope', async () => {
          await expect(openRecharge({ ...RECHARGE_STATION, deposit_exhausted_policy: 'overflow' })).resolves.toMatchObject({ order_id: 55 });
          expect(sessionCreate.mock.calls[0][0].data).not.toHaveProperty('deposit_policy');
          expect(budgetsOf()).toHaveLength(0);
        });

        it('consumible: una reserva gratuita con anticipo retenido escribe el tope con lo recibido', async () => {
          stub(RECHARGE_STATION, { ...RENTAL_PRODUCT, rental_pricing_mode: null });
          prisma.bookings.findFirst.mockResolvedValue(bookingRow({ order_id: null, quoted_amount: '0.00' }));
          prisma.service_allocations.findFirst.mockResolvedValue(allocationRow(115));
          prisma.service_sessions.findFirst.mockResolvedValue(null);
          deposits.balanceOf.mockResolvedValue({ received: 200000, applied: 0, refunded: 0, released: 0, balance: 200000 });
          deposits.balanceOfInTx.mockResolvedValue({ received: 200000, applied: 0, refunded: 0, released: 0, balance: 200000 });
          await service.open({ booking_id: 7 } as any);
          const caps = budgetsOf();
          expect(Number(caps[caps.length - 1].amount)).toBe(200000);
        });
      });

      describe('r3 P1-1: «cobro para reservar» 50 % ($400.000), reserva confirmada sin pago y «En sala» (arriving)', () => {
        const PREPAY_STATION = { ...STATION, booking_prepay_mode: 'partial', booking_prepay_percent: '50', booking_prepay_amount: null };
        // «Registrar pago» on the arriving booking leaves `paid` on its order (rental-prepay.service.spec covers that step).
        const openArrivingWithPaid = async (paid: number) => {
          stub(PREPAY_STATION, stationRateProduct);
          prisma.bookings.findFirst.mockResolvedValue(bookingRow({ status: 'arriving', order_id: 55, quoted_amount: '400000.00' }));
          prisma.service_allocations.findFirst.mockResolvedValue(allocationRow(115));
          prisma.service_sessions.findFirst.mockResolvedValue(null);
          const payments = paid ? [{ amount: paid, withheld_amount: 0, state: 'succeeded' }] : [];
          prisma.orders.findFirst.mockResolvedValue({ state: 'created', payments });
          tx.orders.findFirst.mockResolvedValueOnce(bookingOrder({ payments }));
          orderLines([{ id: 1, order_id: 55, product_id: 10, service_line_kind: null, cancelled_at: null }]);
          return service.open({ booking_id: 7 } as any);
        };

        it('sin pago, «Iniciar» responde STATION_BOOKING_021 apuntando a «Registrar pago» y no abre nada', async () => {
          await expect(openArrivingWithPaid(0)).rejects.toMatchObject({
            errorCode: 'STATION_BOOKING_021',
            message: expect.stringContaining('«Registrar pago»'),
          });
          expect(prisma.$transaction).not.toHaveBeenCalled();
        });

        it('tras «Registrar pago» del mínimo ($200.000), «Iniciar» abre sobre la orden de la reserva con saldo $200.000', async () => {
          await expect(openArrivingWithPaid(200000)).resolves.toMatchObject({ order_id: 55, rental_order_id: null });
          expect(tx.orders.updateMany).toHaveBeenCalledWith({
            where: { id: 55, store_id: 1, state: { in: ['draft', 'created'] }, service_session_id: null },
            data: expect.objectContaining({ service_session_id: 30, state: 'draft', total_paid: 200000, remaining_balance: 200000 }),
          });
        });
      });

      describe('QUI-1166 P2-10 regresión: estación SIN anticipo con producto de alquiler', () => {
        const openUnpaid = async (product: Record<string, unknown>) => {
          stub(STATION, product);
          prisma.bookings.findFirst.mockResolvedValue(bookingRow({ order_id: 55, quoted_amount: '400000.00' }));
          prisma.service_allocations.findFirst.mockResolvedValue(allocationRow(115));
          prisma.service_sessions.findFirst.mockResolvedValue(null);
          tx.orders.findFirst.mockResolvedValueOnce(bookingOrder());
          orderLines([{ id: 1, order_id: 55, product_id: 10, service_line_kind: null, cancelled_at: null }]);
          return service.open({ booking_id: 7 } as any);
        };

        it.each([
          ['precio fijo', RENTAL_PRODUCT],
          ['tarifa de la estación', { ...RENTAL_PRODUCT, rental_pricing_mode: 'station_rate' }],
        ])('producto de alquiler a %s: abre sin exigir pago ni anticipo y el alquiler queda una sola vez', async (_label, product) => {
          await expect(openUnpaid(product)).resolves.toMatchObject({ order_id: 55, rental_order_id: null });
          // No deposit is asked or taken, and nothing new is written: the booked line is THE rental.
          expect(deposits.receiveInTx).not.toHaveBeenCalled();
          expect(orderCreate).not.toHaveBeenCalled();
          expect(tx.order_items.create).not.toHaveBeenCalled();
          expect(tx.order_items.updateMany).toHaveBeenCalledWith({ where: { id: 1, order_id: 55 }, data: { service_line_kind: 'rental' } });
          // Nothing was paid: the whole rental stays owed on the session account and blocks the close until collected.
          expect(tx.orders.updateMany).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ service_session_id: 30, state: 'draft', total_paid: 0, remaining_balance: 400000 }),
          }));
        });
      });
    });

    it('una estación anterior a la fase 3 (sin modo de cobro) abre como siempre: sin instantánea y una sola orden', async () => {
      stub({ id: 3, name: 'Sala 1' }, { ...RENTAL_PRODUCT, rental_pricing_mode: null });
      prisma.product_variants.findFirst.mockResolvedValue(null);
      await service.open({ station_id: 3, product_id: 10 } as any);
      const data = sessionCreate.mock.calls[0][0].data;
      expect(Object.keys(data).filter((k) => k.startsWith('rental_') || k === 'rate_windows_snapshot')).toEqual([]);
      expect(prisma.service_station_rate_windows.findMany).not.toHaveBeenCalled();
      expect(orderCreate).toHaveBeenCalledTimes(1);
      expect(itemsFor(200)[0]).not.toHaveProperty('service_line_kind');
    });
  });

  describe('extend — cobro del tiempo extendido (S10)', () => {
    beforeEach(() => {
      (service as any).allocationCoordinator = { releaseNonOccupyingAllocations: jest.fn().mockResolvedValue(0) };
    });
    const NOW = Date.now();
    const oldEnd = new Date(NOW + 3_600_000);
    const newEnd = new Date(NOW + 2 * 3_600_000);
    const sessionRow = (over: Record<string, unknown> = {}) => ({
      id: 21, status: 'open', order_id: 149, station_id: 9, settled_at: null, booking_id: null,
      rental_billing_mode: 'planned', rental_charge_timing: 'at_end', rental_block_minutes: 60, rental_block_price: 80000, rate_windows_snapshot: [], ...over,
    });
    const station = { rental_block_unit: 'hour', rental_tax_category_id: null, rental_tax_is_inclusive: true };

    const buildTx = (opts: { state?: string; settledAt?: Date | null } = {}) => {
      const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([{ id: 149, state: opts.state ?? 'draft' }]),
        service_sessions: {
          findFirst: jest.fn().mockResolvedValue({ settled_at: opts.settledAt ?? null }),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        service_allocations: {
          findFirst: jest.fn()
            .mockResolvedValueOnce({ id: 5, station_id: 9, provider_id: null, start_at: new Date(NOW - 3_600_000), end_at: oldEnd })
            .mockResolvedValueOnce(null),
          updateMany: jest.fn(),
        },
        service_session_tokens: { updateMany: jest.fn() },
        service_progress_events: { create: jest.fn() },
        service_stations: { findFirst: jest.fn().mockResolvedValue(station) },
        order_items: {
          create: jest.fn(),
          findMany: jest.fn().mockResolvedValue([{ total_price: 80000, tax_amount_item: 0, quantity: 1, weight: null, price_unit_quantity: null, order_item_taxes: [] }]),
        },
        orders: {
          findUnique: jest.fn().mockResolvedValue({ total_paid: 0, discount_amount: 0 }),
          update: jest.fn().mockResolvedValue({ store_id: 1, service_session_id: 21 }),
          findFirst: jest.fn().mockResolvedValue({ grand_total: 80000, tip_amount: 0, currency: 'COP' }),
        },
        service_budgets: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn() },
      };
      prisma.$transaction.mockImplementation((fn: any) => fn(tx));
      return tx;
    };

    it('planned con tarifa por tiempo: agrega "Extensión · 1 hora" en la misma transacción y recalcula la cuenta', async () => {
      jest.spyOn(service, 'findOne').mockResolvedValue(sessionRow() as any);
      const tx = buildTx();
      await expect(service.extend(21, newEnd)).resolves.toEqual({ id: 21, planned_end_at: newEnd });
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(tx.service_allocations.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ end_at: newEnd }) }));
      expect(tx.order_items.create).toHaveBeenCalledTimes(1);
      const { data } = tx.order_items.create.mock.calls[0][0];
      expect(data).toMatchObject({ order_id: 149, service_session_id: 21, product_id: null, product_name: 'Extensión · 1 hora', quantity: 1, service_line_kind: 'extension' });
      expect(Number(data.total_price)).toBe(80000);
      expect(tx.orders.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 149 }, data: expect.objectContaining({ grand_total: 80000 }) }));
      // The charged minutes are remembered so the planned rental line never repeats them.
      expect(tx.service_progress_events.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ event_type: 'extended', metadata: { extension_minutes: 60 } }),
      });
    });

    it('elapsed (o sin tarifa por tiempo): extiende sin agregar ninguna línea', async () => {
      jest.spyOn(service, 'findOne').mockResolvedValue(sessionRow({ rental_billing_mode: 'elapsed' }) as any);
      const tx = buildTx();
      await service.extend(21, newEnd);
      expect(tx.order_items.create).not.toHaveBeenCalled();
      expect(tx.orders.update).not.toHaveBeenCalled();
      expect(tx.service_progress_events.create.mock.calls[0][0].data).not.toHaveProperty('metadata');

      jest.spyOn(service, 'findOne').mockResolvedValue(sessionRow({ rental_block_minutes: null, rental_block_price: null }) as any);
      const cava = buildTx();
      await service.extend(21, newEnd);
      expect(cava.order_items.create).not.toHaveBeenCalled();
    });

    it('tarifa fija (rental_flat): extiende sin cobrar bloques; el precio del bloque se cobra una sola vez', async () => {
      jest.spyOn(service, 'findOne').mockResolvedValue(sessionRow({ rental_flat: true }) as any);
      const tx = buildTx();
      await expect(service.extend(21, newEnd)).resolves.toEqual({ id: 21, planned_end_at: newEnd });
      expect(tx.order_items.create).not.toHaveBeenCalled();
      expect(tx.orders.update).not.toHaveBeenCalled();
      expect(tx.service_progress_events.create.mock.calls[0][0].data).not.toHaveProperty('metadata');
    });

    it('una sesión anterior a la fase 3 (instantánea NULL) extiende como siempre, sin línea', async () => {
      jest.spyOn(service, 'findOne').mockResolvedValue(sessionRow({ rental_billing_mode: null, rental_block_minutes: null, rental_block_price: null }) as any);
      const tx = buildTx();
      await service.extend(21, newEnd);
      expect(tx.order_items.create).not.toHaveBeenCalled();
      expect(tx.$queryRaw).not.toHaveBeenCalled();
    });

    it('con la cuenta fuera de borrador rechaza con STATION_006 y no mueve la asignación', async () => {
      jest.spyOn(service, 'findOne').mockResolvedValue(sessionRow() as any);
      const tx = buildTx({ state: 'processing' });
      await expect(service.extend(21, newEnd)).rejects.toMatchObject({ errorCode: 'STATION_006' });
      expect(tx.service_allocations.updateMany).not.toHaveBeenCalled();
      expect(tx.order_items.create).not.toHaveBeenCalled();
    });

    it('liquidada entre la lectura y el bloqueo: rechaza con SERVICE_DEPOSIT_009', async () => {
      jest.spyOn(service, 'findOne').mockResolvedValue(sessionRow() as any);
      const tx = buildTx({ settledAt: new Date() });
      await expect(service.extend(21, newEnd)).rejects.toMatchObject({ errorCode: 'SERVICE_DEPOSIT_009' });
      expect(tx.order_items.create).not.toHaveBeenCalled();
      expect(tx.service_allocations.updateMany).not.toHaveBeenCalled();
    });

    it('un doble clic con el mismo fin no cobra dos veces: STATION_009 sin línea', async () => {
      jest.spyOn(service, 'findOne').mockResolvedValue(sessionRow() as any);
      const tx = buildTx();
      await expect(service.extend(21, oldEnd)).rejects.toMatchObject({ errorCode: 'STATION_009' });
      expect(tx.order_items.create).not.toHaveBeenCalled();
    });
  });

  describe('alquiler en orden aparte: cobro, cierre y findOne (S11)', () => {
    const baseSession = { id: 21, status: 'open', order_id: 149, rental_order_id: 150, station_id: 9, booking_id: null, settled_at: null, deposit: null, opened_at: new Date(Date.now() - 3_600_000), rental_billing_mode: 'planned', rental_charge_timing: 'at_start', rental_block_minutes: 30, rental_block_price: 20000, rate_windows_snapshot: [] };

    const wire = (remaining: { svc: number; rental: number }, states: { svc?: string; rental?: string } = {}) => {
      const tx: any = {
        $queryRaw: jest.fn().mockImplementation(() => Promise.resolve([{ id: 0, state: 'draft' }])),
        orders: {
          findFirst: jest.fn(({ where }: any) => Promise.resolve(where.id === 150
            // The rental order's stored remaining_balance is not trusted (OrdersService.create leaves it at 0):
            // what is owed is grand_total minus its settled payments.
            ? { remaining_balance: remaining.rental, customer_id: 5, grand_total: 100000, tip_amount: 0, currency: 'COP', payments: remaining.rental < 100000 ? [{ amount: 100000 - remaining.rental, state: 'succeeded' }] : [] }
            : { remaining_balance: remaining.svc, customer_id: 5, grand_total: 85000, tip_amount: 0, currency: 'COP' })),
          findUnique: jest.fn().mockResolvedValue({ total_paid: 0, discount_amount: 0 }),
          update: jest.fn().mockResolvedValue({ store_id: 1, service_session_id: null }),
        },
        order_items: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]), create: jest.fn(), update: jest.fn() },
        service_sessions: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        service_allocations: { findFirst: jest.fn().mockResolvedValue(null), updateMany: jest.fn() },
        service_session_tokens: { updateMany: jest.fn() },
        service_budgets: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn() },
        service_progress_events: { create: jest.fn() },
        bookings: { updateMany: jest.fn() },
      };
      void states;
      prisma.$transaction.mockImplementation((fn: any) => fn(tx));
      return tx;
    };

    it('cerrar con el alquiler sin pagar se bloquea con STATION_006 aunque el consumo esté en cero', async () => {
      jest.spyOn(service, 'findOne').mockResolvedValue(baseSession as any);
      const tx = wire({ svc: 0, rental: 100000 });
      await expect(service.transition(21, { action: 'close' } as any)).rejects.toMatchObject({ errorCode: 'STATION_006' });
      expect(tx.service_sessions.updateMany).not.toHaveBeenCalled();
      // `at_start`: the consumption order never receives the station rental line at close.
      expect(tx.order_items.create).not.toHaveBeenCalled();
    });

    it('N2: una orden de alquiler sin pagos bloquea el cierre aunque su remaining_balance guardado sea 0', async () => {
      jest.spyOn(service, 'findOne').mockResolvedValue(baseSession as any);
      const tx = wire({ svc: 0, rental: 100000 });
      const base = tx.orders.findFirst.getMockImplementation();
      tx.orders.findFirst.mockImplementation((args: any) => base!(args).then((row: object) => (args.where.id === 150 ? { ...row, remaining_balance: 0 } : row)));
      await expect(service.transition(21, { action: 'close' } as any)).rejects.toMatchObject({ errorCode: 'STATION_006' });
      expect(tx.service_sessions.updateMany).not.toHaveBeenCalled();
    });

    it('QUI-1397: lo devuelto del alquiler que el cliente sigue debiendo bloquea «Finalizar»', async () => {
      jest.spyOn(service, 'findOne').mockResolvedValue(baseSession as any);
      const tx = wire({ svc: 0, rental: 0 });
      const base = tx.orders.findFirst.getMockImplementation();
      const refund = { state: 'completed', amount: 20000, payment_id: 1, subtotal_refund: 0, tax_refund: 0, shipping_refund: 0, order_effect: 'owed', order_discount_amount: null, refund_items: [] };
      tx.orders.findFirst.mockImplementation((args: any) => base!(args).then((row: object) => (args.where.id === 150
        ? { ...row, payments: [{ id: 1, amount: 100000, withheld_amount: 0, state: 'partially_refunded' }], refunds: [refund] }
        : row)));
      await expect(service.transition(21, { action: 'close' } as any)).rejects.toMatchObject({ errorCode: 'STATION_006' });
      expect(tx.service_sessions.updateMany).not.toHaveBeenCalled();
      await expect(service.closePending(21)).resolves.toMatchObject({ balance_pending: 20000 });
    });

    it('N1: at_end con el alquiler en la orden de la reserva no vuelve a cargar el alquiler en la cuenta de consumo', async () => {
      jest.spyOn(service, 'findOne').mockResolvedValue({ ...baseSession, rental_charge_timing: 'at_end', rental_billing_mode: 'elapsed' } as any);
      const tx = wire({ svc: 0, rental: 0 });
      await service.transition(21, { action: 'close' } as any);
      expect(tx.order_items.create).not.toHaveBeenCalled();
    });

    it('cierra cuando el alquiler y el consumo están saldados', async () => {
      jest.spyOn(service, 'findOne').mockResolvedValue(baseSession as any);
      const tx = wire({ svc: 0, rental: 0 });
      await expect(service.transition(21, { action: 'close' } as any)).resolves.toMatchObject({ status: 'closed' });
      expect(tx.service_sessions.updateMany).toHaveBeenCalledTimes(1);
    });

    it('el consumo pendiente sigue bloqueando aunque el alquiler esté pagado', async () => {
      jest.spyOn(service, 'findOne').mockResolvedValue(baseSession as any);
      wire({ svc: 85000, rental: 0 });
      await expect(service.transition(21, { action: 'close' } as any)).rejects.toMatchObject({ errorCode: 'STATION_006' });
    });

    it('cerrar dejando por cobrar suma los dos saldos', async () => {
      jest.spyOn(service, 'findOne').mockResolvedValue(baseSession as any);
      wire({ svc: 85000, rental: 100000 });
      await expect(service.closePending(21)).resolves.toMatchObject({ status: 'closed', balance_pending: 185000 });
    });

    describe('QUI-1166 P2-10: la orden de la reserva es la única cuenta al cerrar', () => {
      // Session 30 took booking order #200 at «Iniciar»: the booked rental $400.000 with the $200.000 deposit paid
      // (synced as total_paid). Station without a separate rental order, rental charged at the end by plan.
      const merged = {
        id: 30, status: 'open', order_id: 200, rental_order_id: null, station_id: 9, booking_id: 7, settled_at: null, deposit: null,
        opened_at: new Date(Date.now() - 3_600_000), rental_billing_mode: 'planned', rental_charge_timing: 'at_end',
        rental_block_minutes: 30, rental_block_price: 20000, rate_windows_snapshot: [],
      };
      const wireMergedClose = () => {
        const built = buildOrderTx([{ name: 'Alquiler cancha', gross: 400000, kind: 'rental' }]);
        Object.assign(built.order, { total_paid: 200000, remaining_balance: 200000 });
        const { tx } = built;
        // 120 planned minutes: without the booked rental line the close would add «Alquiler Cava» (4 × $20.000).
        tx.service_allocations = { findFirst: jest.fn().mockResolvedValue({ start_at: new Date(Date.now() - 7_200_000), end_at: new Date() }), updateMany: jest.fn() };
        tx.service_progress_events.findMany = jest.fn().mockResolvedValue([]);
        tx.service_session_tokens = { updateMany: jest.fn() };
        tx.bookings = { updateMany: jest.fn() };
        tx.service_sessions.findFirst.mockResolvedValue({ settled_at: null, status: 'open', deposit_policy: null, deposit_exhausted_policy: null });
        prisma.service_sessions.findFirst.mockResolvedValue({ id: 30, status: 'open', order_id: 200, booking_id: 7, settled_at: null });
        // The consumption the cashier loads during the session ($85.000), written on the same order.
        jest.spyOn(service as any, 'addItemTx').mockImplementation(() => tx.order_items.create({
          data: { order_id: 200, service_session_id: 30, product_id: 6, product_name: 'Cerveza', quantity: 1, total_price: 85000, final_unit_price: 85000, tax_amount_item: 0, service_line_kind: null },
        }));
        jest.spyOn(service, 'findOne').mockResolvedValue(merged as any);
        return built;
      };
      const rentalLinesCreated = (tx: any) => tx.order_items.create.mock.calls.filter((c: any) => String(c[0].data.product_name).startsWith('Alquiler'));
      const lockedOrders = (tx: any) => [...new Set(tx.$queryRaw.mock.calls.map((c: any) => c[1]))];

      it('alquiler con anticipo parcial + consumo: el saldo es exacto ($400.000 + $85.000 − $200.000 = $285.000) y vive en una sola orden', async () => {
        const { tx, order } = wireMergedClose();
        await expect(service.addItem(30, { product_id: 6 } as any)).resolves.toMatchObject({ order_id: 200, grand_total: 485000 });
        expect(order).toMatchObject({ grand_total: 485000, total_paid: 200000, remaining_balance: 285000 });

        await expect(service.closePending(30)).resolves.toMatchObject({ status: 'closed', balance_pending: 285000 });
        // No second rental line and no other order (no `-R` rental order): one account, so one invoice when it is paid.
        expect(rentalLinesCreated(tx)).toEqual([]);
        expect(lockedOrders(tx)).toEqual([200]);
        expect(tx.orders.findFirst.mock.calls.every((c: any) => c[0].where.id === 200)).toBe(true);
        expect(orderFlow.settlePaidServiceSessionOrder).not.toHaveBeenCalled();
      });

      it('cerrar sin cobrar el saldo exacto se bloquea con STATION_006 y no libera la estación', async () => {
        const { tx } = wireMergedClose();
        await service.addItem(30, { product_id: 6 } as any);
        await expect(service.transition(30, { action: 'close' } as any)).rejects.toMatchObject({ errorCode: 'STATION_006' });
        expect(tx.service_sessions.updateMany).not.toHaveBeenCalled();
        expect(rentalLinesCreated(tx)).toEqual([]);
      });

      it('con el saldo cobrado en esa misma orden cierra, sin volver a cargar el alquiler', async () => {
        const { tx, order } = wireMergedClose();
        await service.addItem(30, { product_id: 6 } as any);
        // The cashier collects the $285.000 on order #200 (flow/pay keeps total_paid/remaining_balance).
        Object.assign(order, { total_paid: 485000, remaining_balance: 0 });
        await expect(service.transition(30, { action: 'close' } as any)).resolves.toMatchObject({ status: 'closed' });
        expect(tx.service_sessions.updateMany).toHaveBeenCalledTimes(1);
        expect(rentalLinesCreated(tx)).toEqual([]);
        expect(tx.bookings.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'completed' }) }));
      });
    });

    describe('cancelar o no-show con orden de alquiler aparte', () => {
      let release: jest.Mock;
      const wireCancel = (rental: { state: string; total_paid: number }) => {
        release = jest.fn();
        (service as any).stockLevelManager = { releaseReservationsByReference: release };
        const tx = wire({ svc: 0, rental: 100000 });
        tx.$queryRaw.mockImplementation(() => Promise.resolve([{ id: 0, state: rental.state }]));
        tx.orders.updateMany = jest.fn().mockResolvedValue({ count: 1 });
        const base = tx.orders.findFirst.getMockImplementation();
        tx.orders.findFirst.mockImplementation((args: any) => base!(args).then((row: object) => ({ ...row, ...(args.where.id === 150 ? { total_paid: rental.total_paid, payments: rental.total_paid > 0 ? [{ amount: rental.total_paid, state: 'succeeded' }] : [] } : {}) })));
        return tx;
      };
      const rentalCancelCalls = (tx: any) => tx.orders.updateMany.mock.calls.filter((c: any) => c[0].where.id === 150);

      it.each(['cancel', 'no_show'])('%s cancela la orden de alquiler sin pagos y libera sus reservas', async (action) => {
        jest.spyOn(service, 'findOne').mockResolvedValue(baseSession as any);
        const tx = wireCancel({ state: 'draft', total_paid: 0 });
        await expect(service.transition(21, { action } as any)).resolves.toMatchObject({ status: action === 'cancel' ? 'cancelled' : 'no_show' });
        expect(rentalCancelCalls(tx)).toEqual([[expect.objectContaining({ where: expect.objectContaining({ id: 150, store_id: 1 }), data: expect.objectContaining({ state: 'cancelled' }) })]]);
        expect(release).toHaveBeenCalledWith('order', 150, 'cancelled', tx);
      });

      it('una orden de alquiler con un pago se deja como está', async () => {
        jest.spyOn(service, 'findOne').mockResolvedValue(baseSession as any);
        const tx = wireCancel({ state: 'draft', total_paid: 100000 });
        await service.transition(21, { action: 'cancel' } as any);
        expect(rentalCancelCalls(tx)).toEqual([]);
      });

      describe('QUI-1166: la orden de la reserva es la cuenta de la atención', () => {
        // Session 21 took booking order #149 (booked product 77) at «Iniciar», which sealed EVERY line of the order
        // with `service_session_id: 21`, the booked one included. The fake keeps the rows, honours each `where` and
        // enforces the composite FK `order_items_service_session_fkey` (ON UPDATE NO ACTION) like Postgres does.
        const merged = { ...baseSession, rental_order_id: null, booking_id: 7, order_id: 149, product_id: 77 };
        type Line = { id: number; order_id: number; service_session_id: number | null; product_id: number | null; service_line_kind: string | null; cancelled_at: Date | null; total_price: number };
        const removedAt = new Date(Date.now() - 600_000);
        const bookedRental = (): Line => ({ id: 1, order_id: 149, service_session_id: 21, product_id: 77, service_line_kind: 'rental', cancelled_at: null, total_price: 400000 });
        // «Cobro para reservar» of a priced service that is not a rental product: its line has no kind.
        const bookedService = (): Line => ({ ...bookedRental(), service_line_kind: null });
        const drinks = (): Line[] => [
          { id: 2, order_id: 149, service_session_id: 21, product_id: 500, service_line_kind: null, cancelled_at: null, total_price: 50000 },
          { id: 3, order_id: 149, service_session_id: 21, product_id: 501, service_line_kind: null, cancelled_at: null, total_price: 35000 },
          // Removed from the account during the session: already voided, still sealed.
          { id: 4, order_id: 149, service_session_id: 21, product_id: 502, service_line_kind: null, cancelled_at: removedAt, total_price: 12000 },
        ];
        const matchValue = (value: unknown, cond: any): boolean => {
          if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
            if ('in' in cond) return cond.in.includes(value);
            if ('not' in cond) return cond.not === null ? value != null : value !== cond.not;
          }
          return cond === null ? value == null : value === cond;
        };
        const matches = (row: any, where: any = {}): boolean =>
          Object.entries(where).every(([key, cond]: [string, any]) =>
            key === 'OR' ? cond.some((w: any) => matches(row, w))
              : key === 'AND' ? cond.every((w: any) => matches(row, w))
              : key === 'NOT' ? !matches(row, cond)
              : matchValue(row[key], cond));
        const wireMerged = (opts: { paid: number; lines: Line[]; orderNumber?: string }) => {
          const tx = wireCancel({ state: 'draft', total_paid: 0 });
          const lines = opts.lines;
          const live = lines.filter((l) => !l.cancelled_at).reduce((sum, l) => sum + l.total_price, 0);
          const order: any = {
            id: 149, store_id: 1, state: 'draft', service_session_id: 21, order_number: opts.orderNumber ?? 'ORD-149', customer_id: 5,
            grand_total: live, tip_amount: 0, currency: 'COP', total_paid: opts.paid, remaining_balance: Math.max(0, live - opts.paid),
            payments: opts.paid ? [{ amount: opts.paid, withheld_amount: 0, state: 'succeeded' }] : [],
          };
          tx.bookings.findFirst = jest.fn().mockResolvedValue({ order_id: 149 });
          tx.orders.findFirst = jest.fn(({ where }: any) => Promise.resolve(where.id === 149 ? { ...order, payments: [...order.payments] } : null));
          tx.orders.findUnique = jest.fn(() => Promise.resolve({ total_paid: order.total_paid, discount_amount: 0 }));
          tx.orders.update = jest.fn(({ data }: any) => {
            Object.assign(order, data);
            return Promise.resolve({ store_id: 1, service_session_id: order.service_session_id });
          });
          tx.orders.updateMany = jest.fn(({ where, data }: any) => {
            if (!matches(order, where)) return Promise.resolve({ count: 0 });
            if ('service_session_id' in data && data.service_session_id !== order.service_session_id
              && lines.some((l) => l.order_id === order.id && l.service_session_id === order.service_session_id)) {
              return Promise.reject(new Error('update or delete on table "orders" violates foreign key constraint "order_items_service_session_fkey"'));
            }
            Object.assign(order, data);
            return Promise.resolve({ count: 1 });
          });
          tx.order_items.findFirst = jest.fn(({ where }: any) => Promise.resolve(lines.find((l) => matches(l, where)) ?? null));
          tx.order_items.findMany = jest.fn(({ where }: any) => Promise.resolve(
            lines.filter((l) => matches(l, where)).map((l) => ({ ...l, tax_amount_item: 0, quantity: 1, weight: null, price_unit_quantity: null, order_item_taxes: [] })),
          ));
          tx.order_items.updateMany = jest.fn(({ where, data }: any) => {
            const hit = lines.filter((l) => matches(l, where));
            hit.forEach((l) => Object.assign(l, data));
            return Promise.resolve({ count: hit.length });
          });
          return { tx, order, lines };
        };
        const line = (lines: Line[], id: number) => lines.find((l) => l.id === id)!;

        it.each([
          ['cancel', true],
          ['cancel', false],
          ['no_show', true],
          ['no_show', false],
        ])(
          'P1 %s tras «Iniciar» con el anticipo pagado (consumos: %s): la orden de la reserva queda «created» con el alquiler y su pago, nunca cancelada',
          async (action, withDrinks) => {
            jest.spyOn(service, 'findOne').mockResolvedValue(merged as any);
            const { tx, order, lines } = wireMerged({ paid: 200000, lines: [bookedRental(), ...(withDrinks ? drinks() : [])] });
            await expect(service.transition(21, { action } as any)).resolves.toMatchObject({ status: action === 'cancel' ? 'cancelled' : 'no_show' });
            // The booking order is given back as in develop: open, out of the session, with its $200.000.
            expect(order).toMatchObject({ state: 'created', service_session_id: null });
            expect(order.payments).toEqual([{ amount: 200000, withheld_amount: 0, state: 'succeeded' }]);
            // The booked rental line stays live; what the session added is voided.
            expect(line(lines, 1)).toMatchObject({ cancelled_at: null, service_session_id: null });
            if (withDrinks) {
              expect(line(lines, 2).cancelled_at).toBeInstanceOf(Date);
              expect(line(lines, 3).cancelled_at).toBeInstanceOf(Date);
              expect(line(lines, 4).cancelled_at).toBe(removedAt);
            }
            // No line keeps pointing at the session the order left (composite FK).
            expect(lines.some((l) => l.service_session_id === 21)).toBe(false);
            // Totals of the booking: $400.000 of rental with $200.000 paid → $200.000 still owed.
            expect(order).toMatchObject({ grand_total: 400000, remaining_balance: 200000 });
            // The drinks' stock goes back, as with the separate SVC account.
            expect(release).toHaveBeenCalledWith('order', 149, 'cancelled', tx);
            expect(orderFlow.invoicePaidBookingRentalOrder).toHaveBeenCalledWith(149);
            expect(tx.bookings.updateMany).toHaveBeenCalledWith(expect.objectContaining({
              where: expect.objectContaining({ id: 7, store_id: 1 }),
              data: expect.objectContaining({ status: action === 'cancel' ? 'cancelled' : 'no_show' }),
            }));
          },
        );

        it.each(['cancel', 'no_show'])(
          'regresión «cobro para reservar» (%s): un servicio con precio pagado al reservar conserva su línea y su pago tras «Iniciar»',
          async (action) => {
            jest.spyOn(service, 'findOne').mockResolvedValue(merged as any);
            const { order, lines } = wireMerged({ paid: 100000, lines: [bookedService(), ...drinks()] });
            await service.transition(21, { action } as any);
            expect(order).toMatchObject({ state: 'created', service_session_id: null, grand_total: 400000, remaining_balance: 300000 });
            expect(order.payments).toEqual([{ amount: 100000, withheld_amount: 0, state: 'succeeded' }]);
            expect(line(lines, 1)).toMatchObject({ cancelled_at: null, service_session_id: null });
            expect(line(lines, 2).cancelled_at).toBeInstanceOf(Date);
            expect(lines.some((l) => l.service_session_id === 21)).toBe(false);
          },
        );

        it('regresión: sin pagos la orden en borrador se cancela como siempre y libera su stock', async () => {
          jest.spyOn(service, 'findOne').mockResolvedValue(merged as any);
          const { tx, order, lines } = wireMerged({ paid: 0, lines: [bookedRental(), ...drinks()] });
          await service.transition(21, { action: 'cancel' } as any);
          expect(order.state).toBe('cancelled');
          expect(release).toHaveBeenCalledWith('order', 149, 'cancelled', tx);
          expect(tx.order_items.updateMany).not.toHaveBeenCalled();
          expect(lines.every((l) => l.service_session_id === 21)).toBe(true);
          expect(orderFlow.invoicePaidBookingRentalOrder).not.toHaveBeenCalled();
        });

        it('un fallo del emisor al facturar la orden devuelta no deshace la cancelación', async () => {
          jest.spyOn(service, 'findOne').mockResolvedValue(merged as any);
          const { order } = wireMerged({ paid: 400000, lines: [bookedRental(), ...drinks()] });
          orderFlow.invoicePaidBookingRentalOrder.mockRejectedValueOnce(new Error('dian down'));
          await expect(service.transition(21, { action: 'cancel' } as any)).resolves.toMatchObject({ status: 'cancelled' });
          expect(order).toMatchObject({ state: 'created', remaining_balance: 0 });
          expect(orderFlow.invoicePaidBookingRentalOrder).toHaveBeenCalledWith(149);
        });

        it('regresión: la cuenta SVC propia de la atención (no la orden de la reserva) se cancela como siempre aunque tenga un pago', async () => {
          jest.spyOn(service, 'findOne').mockResolvedValue(merged as any);
          const { tx, order } = wireMerged({ paid: 50000, lines: drinks(), orderNumber: 'SVC-21' });
          await service.transition(21, { action: 'no_show' } as any);
          expect(order.state).toBe('cancelled');
          expect(tx.order_items.updateMany).not.toHaveBeenCalled();
        });

        it('regresión: una reserva cuya orden es otra (dos órdenes) no devuelve la cuenta de la atención', async () => {
          jest.spyOn(service, 'findOne').mockResolvedValue(merged as any);
          const { tx, order } = wireMerged({ paid: 200000, lines: drinks() });
          tx.bookings.findFirst.mockResolvedValue({ order_id: 150 });
          await service.transition(21, { action: 'cancel' } as any);
          expect(order.state).toBe('cancelled');
        });
      });

      it('una orden de alquiler que ya no es cancelable (finished) se deja como está', async () => {
        jest.spyOn(service, 'findOne').mockResolvedValue(baseSession as any);
        const tx = wireCancel({ state: 'finished', total_paid: 0 });
        await service.transition(21, { action: 'cancel' } as any);
        expect(rentalCancelCalls(tx)).toEqual([]);
      });
    });

    it('prepare-charge del alquiler deja la orden aparte recalculada y devuelve su id', async () => {
      jest.spyOn(service, 'findOne').mockResolvedValue(baseSession as any);
      const tx = wire({ svc: 0, rental: 100000 });
      tx.order_items.findMany.mockResolvedValue([{ total_price: 100000, tax_amount_item: 0, quantity: 1, weight: null, price_unit_quantity: null, order_item_taxes: [] }]);
      await expect(service.prepareRentalCharge(21)).resolves.toEqual({ order_id: 150 });
      expect(tx.orders.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 150 }, data: expect.objectContaining({ grand_total: 100000 }) }));
    });

    it('prepare-charge sin orden de alquiler rechaza con STATION_006', async () => {
      jest.spyOn(service, 'findOne').mockResolvedValue({ ...baseSession, rental_order_id: null } as any);
      await expect(service.prepareRentalCharge(21)).rejects.toMatchObject({ errorCode: 'STATION_006' });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    describe('findOne', () => {
      beforeEach(() => {
        Object.assign(prisma, {
          service_subjects: { findMany: jest.fn().mockResolvedValue([]) },
          service_allocations: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn() },
          service_progress_events: { findMany: jest.fn().mockResolvedValue([]) },
        });
        jest.spyOn(service as any, 'buildIntakeSummary').mockResolvedValue(null);
      });
      const orderRow = (id: number, total: number, paid: number, remaining: number) => ({ id, state: 'draft', grand_total: total, total_paid: paid, remaining_balance: remaining, tip_amount: 0, customer_id: 5, users: null, order_items: [], payments: paid > 0 ? [{ amount: paid, state: 'succeeded' }] : [] });

      it('N2: una orden de alquiler sin pagos se muestra por cobrar aunque su remaining_balance guardado sea 0', async () => {
        prisma.service_sessions.findFirst.mockResolvedValue({ ...baseSession, store_id: 1 });
        prisma.orders.findFirst.mockImplementation(({ where }: any) => Promise.resolve(where.id === 150 ? orderRow(150, 100000, 0, 0) : orderRow(149, 85000, 0, 85000)));
        const found: any = await service.findOne(21);
        expect(found.rental).toEqual({ order_id: 150, total: 100000, paid: 0, remaining: 100000 });
        expect(found.to_collect).toBe(185000);
      });

      it('devuelve rental, consumo y por cobrar: "Alquiler $100.000 (pagado) · Consumos $85.000 · Por cobrar $85.000"', async () => {
        prisma.service_sessions.findFirst.mockResolvedValue({ ...baseSession, store_id: 1 });
        prisma.orders.findFirst.mockImplementation(({ where }: any) => Promise.resolve(where.id === 150 ? orderRow(150, 100000, 100000, 0) : orderRow(149, 85000, 0, 85000)));
        const found: any = await service.findOne(21);
        expect(found.rental).toEqual({ order_id: 150, total: 100000, paid: 100000, remaining: 0 });
        expect(found.consumption).toEqual({ order_id: 149, total: 85000, paid: 0, remaining: 85000 });
        expect(found.to_collect).toBe(85000);
      });

      it('con el alquiler sin pagar, por cobrar suma ambos saldos', async () => {
        prisma.service_sessions.findFirst.mockResolvedValue({ ...baseSession, store_id: 1 });
        prisma.orders.findFirst.mockImplementation(({ where }: any) => Promise.resolve(where.id === 150 ? orderRow(150, 100000, 0, 100000) : orderRow(149, 85000, 0, 85000)));
        const found: any = await service.findOne(21);
        expect(found.rental).toMatchObject({ remaining: 100000 });
        expect(found.to_collect).toBe(185000);
      });

      it('una sesión de una sola orden devuelve rental null y por cobrar del consumo', async () => {
        prisma.service_sessions.findFirst.mockResolvedValue({ ...baseSession, store_id: 1, rental_order_id: null });
        prisma.orders.findFirst.mockResolvedValue(orderRow(149, 85000, 35000, 50000));
        const found: any = await service.findOne(21);
        expect(found.rental).toBeNull();
        expect(found.to_collect).toBe(50000);
        expect(prisma.orders.findFirst).toHaveBeenCalledTimes(1);
      });
    });
  });

});

describe('ServiceSessionsService — paquete estaciones: cancelar atención (S5) y consumos (S1)', () => {
  let service: any;
  let tx: any;
  let deposits: any;

  beforeEach(() => {
    // QUI-1192 r1: the cancel/no-show «already served» guard has its own tests (service-sessions.delivery.spec.ts).
    jest.spyOn(ServiceSessionsService.prototype as any, 'assertNothingServedBeforeVoid').mockResolvedValue(undefined);
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 1, user_id: 9 } as any);
    // D9: the money move re-checks «nothing served» under the order lock (the check itself is spied above).
    tx = { $queryRaw: jest.fn().mockResolvedValue([{ id: 88, state: 'draft' }]), service_sessions: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) } };
    deposits = {
      balanceOf: jest.fn().mockResolvedValue({ balance: 300000 }),
      refundInTx: jest.fn().mockResolvedValue({ event: { id: 1 } }),
      releaseInTx: jest.fn().mockResolvedValue({ created: true }),
      announceRefunded: jest.fn(),
    };
    service = Object.create(ServiceSessionsService.prototype);
    service.deposits = deposits;
    service.prisma = {
      orders: { findFirst: jest.fn().mockResolvedValue({ customer_id: 5 }) },
      service_deposits: { findFirst: jest.fn() },
      $transaction: jest.fn().mockImplementation((fn: (client: unknown) => unknown) => fn(tx)),
    };
    jest.spyOn(service, 'findOne').mockResolvedValue({ id: 77, status: 'open', order_id: 88, booking_id: null, settled_at: null });
    // D9 (review r7): the deposit decision runs inside the void transaction (`settleDepositInTx`).
    jest.spyOn(service, 'runTransition').mockImplementation(async (_id: unknown, _dto: unknown, _pending: unknown, settleDepositInTx?: (client: unknown) => Promise<void>) => {
      if (settleDepositInTx) await settleDepositInTx(tx);
      return { updated: { id: 77, status: 'cancelled' }, balancePending: 0 };
    });
    jest.spyOn(service, 'assertCashGate').mockResolvedValue(undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it('con anticipo retenido exige decidir qué pasa con él antes de cancelar', async () => {
    await expect(service.cancelSession(77, { request_id: 'cancel-0001' })).rejects.toThrow('Decide qué pasa con el anticipo antes de cancelar.');
    expect(service.runTransition).not.toHaveBeenCalled();
  });

  it('credit deja el anticipo como saldo a favor, liquida la atención y la cancela', async () => {
    await expect(service.cancelSession(77, { request_id: 'cancel-0001', deposit_action: 'credit' })).resolves.toEqual({ id: 77, status: 'cancelled' });
    expect(deposits.releaseInTx).toHaveBeenCalledWith(tx, expect.objectContaining({ customer_id: 5, session_id: 77, request_id: 'cancel-0001:release' }));
    expect(tx.service_sessions.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 77, store_id: 1, settled_at: null } }));
    expect(service.runTransition).toHaveBeenCalledWith(77, expect.objectContaining({ action: 'cancel' }), false, expect.any(Function));
  });

  it('refund devuelve el anticipo por el medio elegido (con caja) y cancela', async () => {
    await service.cancelSession(77, { request_id: 'cancel-0001', deposit_action: 'refund', refund_method: 'bank_transfer' });
    expect(service.assertCashGate).toHaveBeenCalledWith(9);
    expect(deposits.refundInTx).toHaveBeenCalledWith(tx, expect.objectContaining({ method: 'bank_transfer', request_id: 'cancel-0001:refund' }));
    expect(deposits.announceRefunded).toHaveBeenCalledWith({ id: 1 });
  });

  it('retain factura lo retenido como «Gastos de reserva» dentro de la anulación y lo factura después', async () => {
    service.settings = { getStoreCurrency: jest.fn().mockResolvedValue('COP') };
    const retained = { orderId: 500, paymentsReceived: [] };
    const retain = jest.spyOn(service, 'retainDepositInTx').mockResolvedValue(retained);
    const after = jest.spyOn(service, 'afterDepositRetained').mockResolvedValue(undefined);
    await service.cancelSession(77, { request_id: 'cancel-0001', deposit_action: 'retain', retain_amount: 100000 });
    expect(retain).toHaveBeenCalledWith(tx, 1, 77, expect.objectContaining({ customer_id: 5 }), 30_000_000, 10_000_000, 'COP', 'cancel-0001');
    expect(after).toHaveBeenCalledWith(77, retained, 'COP', 9);
  });

  it('P3-2: doble clic en «Retener» (choca con SVC-<id>-G) responde con la atención ya cancelada, como un reintento (no 500)', async () => {
    service.settings = { getStoreCurrency: jest.fn().mockResolvedValue('COP') };
    service.runTransition.mockRejectedValue(Object.assign(new Error('Unique constraint'), { code: 'P2002' }));
    const closedAt = new Date('2026-12-08T16:00:00Z');
    service.prisma.service_sessions = { findFirst: jest.fn().mockResolvedValue({ id: 77, status: 'cancelled', closed_at: closedAt }) };
    const after = jest.spyOn(service, 'afterDepositRetained').mockResolvedValue(undefined);
    await expect(service.cancelSession(77, { request_id: 'cancel-0001', deposit_action: 'retain' })).resolves.toEqual({ id: 77, status: 'cancelled', closed_at: closedAt });
    expect(after).not.toHaveBeenCalled();

    // The other request has not finished yet: a clear message, never a bare error.
    service.prisma.service_sessions.findFirst.mockResolvedValue({ id: 77, status: 'open', closed_at: null });
    await expect(service.cancelSession(77, { request_id: 'cancel-0001', deposit_action: 'retain' })).rejects.toMatchObject({
      errorCode: 'STATION_006',
      message: 'El anticipo se está reteniendo en otra pantalla; actualiza la atención.',
    });
  });

  it('sin anticipo retenido cancela directo (no pide decisión)', async () => {
    deposits.balanceOf.mockResolvedValue({ balance: 0 });
    await service.cancelSession(77, { request_id: 'cancel-0001' });
    expect(deposits.releaseInTx).not.toHaveBeenCalled();
    expect(service.runTransition).toHaveBeenCalled();
  });

  it('S1: una estación que no acumula consumos rechaza agregar productos', async () => {
    service.prisma.service_sessions = { findFirst: jest.fn().mockResolvedValue({ id: 77, status: 'open', order_id: 88, booking_id: null, settled_at: null, accumulates_consumption: false }) };
    await expect(service.addItem(77, { product_id: 1, quantity: 1 })).rejects.toThrow('Esta estación no acumula consumos: cobra los productos en una venta aparte.');
    expect(service.prisma.$transaction).not.toHaveBeenCalled();
  });
});
