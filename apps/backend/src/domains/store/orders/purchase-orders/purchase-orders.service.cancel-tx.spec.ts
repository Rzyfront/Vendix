import { Logger } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { VatResponsibilityService } from '@common/helpers/vat-responsibility.helper';
import { PurchaseOrdersService } from './purchase-orders.service';

/**
 * u4-07 · `create` y `cancel` con `{ tx? }`
 * (odd/tasks/importador-universal.md §5.3.3 «Órdenes de compra», H18; D2, D18).
 *
 * Como administradora de una tienda en Vendix, quiero deshacer la importación
 * de mis facturas de proveedor para que sus órdenes en borrador queden
 * anuladas, sin que cambie nada al anular una orden desde Compras.
 *
 * Con `tx` todo pasa por ese cliente y no se abre otra transacción; sin `tx`,
 * igual que antes.
 */

const STORE = 10;
const ORG = 1;
const USER = 7;

/** Falla con cualquier uso: prueba que un camino nunca lo toca. */
const forbidden = (name: string): any =>
  new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (prop === 'then') return undefined;
        throw new Error(`${name}.${String(prop)} no debía usarse`);
      },
    },
  );

function build(prisma: unknown, audit: unknown, events: unknown): PurchaseOrdersService {
  const none = {} as any;
  return new PurchaseOrdersService(
    prisma as any,
    none,
    none,
    none,
    none,
    none,
    audit as any,
    none,
    none,
    none,
    events as any,
    none,
    none,
    none,
    none,
  );
}

const inStore = <T>(fn: () => Promise<T>): Promise<T> =>
  RequestContextService.runIsolated(
    { store_id: STORE, organization_id: ORG, user_id: USER } as never,
    fn,
  );

const draft = {
  id: 5,
  status: 'draft',
  order_number: 'PO-20261225-001',
  internal_notes: 'Nota previa',
};

describe('PurchaseOrdersService.cancel · con { tx }', () => {
  const txOf = (order: Record<string, unknown> | null, count = 1) => ({
    purchase_orders: {
      findFirst: jest.fn(async () => order),
      updateMany: jest.fn(async (_args: any) => ({ count })),
    },
    audit_logs: { create: jest.fn(async (_args: any) => ({ id: 1 })) },
  });
  const cancel = (tx: unknown, reason?: string) =>
    inStore(() =>
      build(forbidden('prisma'), forbidden('audit'), forbidden('events')).cancel(5, reason, {
        tx: tx as never,
      }),
    );

  it('0 transacciones propias: lee, anula y audita con el cliente recibido, con la tienda explícita', async () => {
    const tx = txOf(draft);
    await cancel(tx, 'Reversión de importación #12');

    const where = { id: 5, organization_id: ORG, location: { store_id: STORE } };
    expect(tx.purchase_orders.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where }));
    expect(tx.purchase_orders.updateMany).toHaveBeenCalledWith({
      where: { ...where, status: 'draft' },
      data: {
        status: 'cancelled',
        internal_notes: 'Nota previa\nAnulada: Reversión de importación #12',
      },
    });
    expect(tx.audit_logs.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'PO_CANCELLED',
        resource: 'purchase_orders',
        resource_id: 5,
        store_id: STORE,
        organization_id: ORG,
        user_id: USER,
      }),
    });
  });

  it.each(['partial', 'received', 'cancelled'])('una orden «%s» no se anula ni se escribe', async (status) => {
    const tx = txOf({ ...draft, status });
    await expect(cancel(tx)).rejects.toMatchObject({
      errorCode: status === 'cancelled' ? 'PO_STATUS_001' : 'PO_CANCEL_RECEIVED_001',
    });
    expect(tx.purchase_orders.updateMany).not.toHaveBeenCalled();
    expect(tx.audit_logs.create).not.toHaveBeenCalled();
  });

  it('una orden de otra tienda no existe para este camino', async () => {
    const tx = txOf(null);
    await expect(cancel(tx)).rejects.toMatchObject({ errorCode: 'PO_FIND_001' });
    expect(tx.purchase_orders.updateMany).not.toHaveBeenCalled();
  });

  it('si la aprobaron entre la lectura y la escritura, falla y no queda auditada', async () => {
    const tx = txOf(draft, 0);
    await expect(cancel(tx)).rejects.toMatchObject({ errorCode: 'PO_STATUS_001' });
    expect(tx.audit_logs.create).not.toHaveBeenCalled();
  });

  it('un error de la base sale hacia el llamador: su transacción decide', async () => {
    const tx = txOf(draft);
    tx.purchase_orders.updateMany.mockRejectedValueOnce(new Error('conexión perdida'));
    await expect(cancel(tx)).rejects.toThrow('conexión perdida');
  });
});

describe('PurchaseOrdersService.cancel · sin tx, igual que hoy', () => {
  it('abre su propia transacción y audita después con el servicio de auditoría', async () => {
    const own = {
      purchase_orders: {
        findUnique: jest.fn(async () => draft),
        update: jest.fn(async (_args: any) => ({ id: 5, status: 'cancelled' })),
      },
    };
    const prisma = {
      $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>, _options: any) => fn(own)),
    };
    const audit = { logCustom: jest.fn(async () => undefined) };
    const result = await inStore(() =>
      build(prisma, audit, forbidden('events')).cancel(5, 'Ya no la necesito'),
    );

    expect(result).toEqual({ id: 5, status: 'cancelled' });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(own.purchase_orders.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 5 },
        data: { status: 'cancelled', internal_notes: 'Nota previa\nAnulada: Ya no la necesito' },
      }),
    );
    expect(audit.logCustom).toHaveBeenCalledWith(
      USER,
      'PO_CANCELLED',
      'purchase_orders',
      { purchase_order_id: 5 },
      5,
    );
  });
});

describe('PurchaseOrdersService.create · con { tx }', () => {
  const dto = {
    supplier_id: 3,
    location_id: 4,
    items: [{ product_id: 11, quantity: 2, unit_price: 1000 }],
  };
  const created = { id: 90, order_number: 'PO-X', supplier_id: 3, total_amount: 2000, organization_id: ORG };
  const txOf = () => ({
    inventory_locations: { findFirst: jest.fn(async (_args: any) => ({ id: 4 }) as { id: number } | null) },
    suppliers: { findFirst: jest.fn(async (_args: any) => ({ id: 3 }) as { id: number } | null) },
    products: { count: jest.fn(async (_args: any) => 1), findMany: jest.fn(async () => []) },
    product_variants: { findMany: jest.fn(async () => []) },
    purchase_orders: {
      findMany: jest.fn(async (_args: any) => [] as { order_number: string }[]),
      create: jest.fn(async (_args: any) => created),
    },
    store_settings: { findFirst: jest.fn(async () => null) },
    purchase_order_payments: forbidden('purchase_order_payments'),
    purchase_order_payment_schedules: forbidden('purchase_order_payment_schedules'),
    audit_logs: { create: jest.fn(async (_args: any) => ({ id: 1 })) },
    // No approval flow governs this store.
    stores: { findFirst: jest.fn(async () => ({ industries: ['administration'] })) },
    workflow_definitions: { findMany: jest.fn(async () => []), findFirst: jest.fn(async () => null) },
  });
  const create = (tx: unknown, extra: Record<string, unknown> = {}) =>
    inStore(() =>
      build(forbidden('prisma'), forbidden('audit'), forbidden('events')).create(
        { ...dto, ...extra } as never,
        { tx: tx as never },
      ),
    );

  it('0 transacciones propias y sin aviso al personal: orden en borrador y auditoría con el cliente recibido', async () => {
    const tx = txOf();
    await expect(create(tx)).resolves.toBe(created);
    expect(tx.purchase_orders.create.mock.calls[0][0].data).toMatchObject({
      status: 'draft',
      approved_by_user_id: null,
      organization_id: ORG,
      supplier_id: 3,
      location_id: 4,
      total_amount: 2000,
    });
    expect(tx.audit_logs.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ action: 'PO_CREATED', resource_id: 90, store_id: STORE }),
    });
    expect(tx.inventory_locations.findFirst.mock.calls[0][0].where).toMatchObject({
      store_id: STORE,
      organization_id: ORG,
      is_active: true,
    });
  });

  it('la auditoría sella la decisión fiscal y el método de costeo, como sin tx (C.11)', async () => {
    const tx = txOf();
    const service = build(forbidden('prisma'), forbidden('audit'), forbidden('events'));
    Object.assign(service, {
      settingsService: { getFiscalData: jest.fn(async () => ({})) },
      vatService: new VatResponsibilityService(),
      costingMethodResolver: { resolveCostingMethod: jest.fn(async () => 'weighted_average') },
    });
    await inStore(() => service.create(dto as never, { tx: tx as never }));
    const { metadata } = tx.audit_logs.create.mock.calls[0][0].data;
    expect(metadata.costing_method).toEqual(expect.any(String));
    expect(metadata.fiscal_explanation).toEqual(expect.objectContaining({ treatment: expect.any(String) }));
  });

  it('si no se puede leer el contexto fiscal, la orden y su auditoría se escriben igual', async () => {
    const tx = txOf();
    await expect(create(tx)).resolves.toBe(created);
    expect(tx.audit_logs.create.mock.calls[0][0].data.metadata).not.toHaveProperty('fiscal_explanation');
  });

  it.each([
    ['anticipo', { down_payment_amount: 100 }],
    ['plan de pago', { payment_plan: 'deferred' }],
    ['fecha de pago', { payment_due_date: '2027-01-01' }],
    ['cuotas', { payment_installments: [{ amount: 1, scheduled_date: '2027-01-01' }] }],
  ])('rechaza %s sin escribir', async (_label, extra) => {
    const tx = txOf();
    await expect(create(tx, extra)).rejects.toThrow('no admite anticipo ni plan de pago');
    expect(tx.purchase_orders.create).not.toHaveBeenCalled();
  });

  it('una bodega, un proveedor o un producto de otra tienda no pasan', async () => {
    const location = txOf();
    location.inventory_locations.findFirst.mockResolvedValue(null);
    await expect(create(location)).rejects.toThrow('La bodega con ID 4');
    const supplier = txOf();
    supplier.suppliers.findFirst.mockResolvedValue(null);
    await expect(create(supplier)).rejects.toThrow('El proveedor con ID 3');
    const product = txOf();
    product.products.count.mockResolvedValue(0);
    await expect(create(product)).rejects.toThrow('no existe en esta tienda');
    for (const tx of [location, supplier, product]) {
      expect(tx.purchase_orders.create).not.toHaveBeenCalled();
    }
  });

  it('una línea sin producto no crea catálogo', async () => {
    const tx = txOf();
    await expect(
      create(tx, { items: [{ product_id: 0, product_name: 'Nuevo', quantity: 1, unit_price: 1 }] }),
    ).rejects.toThrow('no existe en esta tienda');
  });

  it('elige un número de orden libre aunque el del día ya esté tomado', async () => {
    const tx = txOf();
    const random = jest.spyOn(Math, 'random').mockReturnValue(0.999);
    tx.purchase_orders.findMany.mockImplementation(async (args: any) => {
      const prefix = args.where.order_number.startsWith as string;
      return [{ order_number: `${prefix}999` }, { order_number: `${prefix}000` }];
    });
    try {
      await create(tx);
    } finally {
      random.mockRestore();
    }
    expect(tx.purchase_orders.create.mock.calls[0][0].data.order_number).toMatch(/-001$/);
  });
});

beforeAll(() => jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined));
afterAll(() => jest.restoreAllMocks());
