import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { WorkflowInstanceRow } from '../workflow-engine.types';
import { WorkflowPurchasingActions } from './purchasing.actions';
import {
  WorkflowActionContext,
  WorkflowActionInputError,
} from './workflow-action.types';

const PERMISSIONS = ['store:orders:purchase_orders:create'];

describe('WorkflowPurchasingActions', () => {
  let seen: Array<Record<string, unknown> | undefined>;
  const snapshot = () => {
    seen.push(
      RequestContextService.getContext() as unknown as Record<string, unknown>,
    );
  };
  const expenses = { create: jest.fn() };
  const expenseFlow = { approve: jest.fn(), pay: jest.fn() };
  const purchaseOrders = {
    create: jest.fn(),
    approve: jest.fn(),
    cancel: jest.fn(),
    registerPayment: jest.fn(),
    findOne: jest.fn(),
    receive: jest.fn(),
  };
  const accountsPayable = { registerPayment: jest.fn() };
  const prisma = { store_settings: { findFirst: jest.fn() } };
  let actions: WorkflowPurchasingActions;

  const ctx = (map: Record<string, unknown>): WorkflowActionContext => ({
    instance: {
      id: 9,
      store_id: 1,
      organization_id: 2,
      reference: 'FLU-000001',
    } as unknown as WorkflowInstanceRow,
    map,
    actingUserId: 5,
    permissions: PERMISSIONS,
    asPublisher: (fn) =>
      RequestContextService.runIsolated(
        {
          store_id: 1,
          organization_id: 2,
          user_id: 5,
          is_super_admin: false,
          is_owner: false,
          permissions: PERMISSIONS,
        },
        fn,
      ),
  });
  const run = (action: keyof WorkflowPurchasingActions['handlers'], map: Record<string, unknown>) =>
    actions.handlers[action]!(ctx(map));

  beforeEach(() => {
    jest.resetAllMocks();
    prisma.store_settings.findFirst.mockResolvedValue({
      settings: {},
      stores: { timezone: 'America/Bogota' },
    });
    seen = [];
    expenses.create.mockImplementation(async () => (snapshot(), { id: 31 }));
    expenseFlow.approve.mockImplementation(async () => (snapshot(), { id: 32 }));
    expenseFlow.pay.mockImplementation(async () => (snapshot(), { id: 33 }));
    purchaseOrders.create.mockImplementation(async () => (snapshot(), { id: 501 }));
    purchaseOrders.approve.mockImplementation(async () => (snapshot(), { id: 502 }));
    purchaseOrders.cancel.mockImplementation(async () => (snapshot(), { id: 503 }));
    purchaseOrders.registerPayment.mockImplementation(
      async () => (snapshot(), { id: 701 }),
    );
    accountsPayable.registerPayment.mockImplementation(
      async () => (snapshot(), { payment: { id: 801 }, ap: { id: 40 } }),
    );
    actions = new WorkflowPurchasingActions(
      expenses as never,
      expenseFlow as never,
      purchaseOrders as never,
      accountsPayable as never,
      prisma as never,
    );
  });

  const expectPublisherContext = () =>
    expect(seen[0]).toMatchObject({
      store_id: 1,
      organization_id: 2,
      user_id: 5,
      is_owner: false,
      is_super_admin: false,
    });

  it('registers a handler for every purchasing action', () => {
    expect(Object.keys(actions.handlers).sort()).toEqual(
      [
        'vendix.expense.approve',
        'vendix.expense.create',
        'vendix.expense.pay',
        'vendix.payable.register_payment',
        'vendix.purchase_order.approve',
        'vendix.purchase_order.cancel',
        'vendix.purchase_order.create_draft',
        'vendix.purchase_order.receive',
        'vendix.purchase_order.register_payment',
      ].sort(),
    );
  });

  describe('gastos', () => {
    it('create: calls the service with the DTO in the publisher context', async () => {
      const result = await run('vendix.expense.create', {
        amount: '125000.456',
        category_id: '4',
        description: 'Papelería',
        expense_date: '2026-11-05',
      });
      expect(result).toEqual({ record_id: 31 });
      expect(expenses.create).toHaveBeenCalledWith({
        amount: 125000.46,
        category_id: 4,
        description: 'Papelería',
        expense_date: '2026-11-05',
      });
      expectPublisherContext();
    });

    it('create: category and date are optional (date defaults to today)', async () => {
      await run('vendix.expense.create', { amount: 10, description: 'X' });
      const dto = expenses.create.mock.calls[0][0];
      expect(dto.category_id).toBeUndefined();
      expect(dto.expense_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    it('QUI-1419: sin fecha usa el día de la tienda, también la última noche del mes', async () => {
      // 30 de noviembre, 8 p. m. en Colombia: en UTC ya es 1 de diciembre.
      jest.useFakeTimers({ now: new Date('2026-12-01T01:00:00.000Z'), doNotFake: ['nextTick', 'setImmediate'] });
      try {
        await run('vendix.expense.create', { amount: 10, description: 'X' });
        await run('vendix.purchase_order.register_payment', {
          purchase_order_id: 8, amount: 10, payment_method: 'cash',
        });
      } finally {
        jest.useRealTimers();
      }
      expect(expenses.create.mock.calls[0][0].expense_date).toBe('2026-11-30');
      expect(purchaseOrders.registerPayment.mock.calls[0][1].payment_date).toBe('2026-11-30');
    });

    it('approve and pay: call the flow service and return the expense id', async () => {
      expect(await run('vendix.expense.approve', { expense_id: '12' })).toEqual({
        record_id: 32,
      });
      expect(expenseFlow.approve).toHaveBeenCalledWith(12);
      expect(await run('vendix.expense.pay', { expense_id: 12 })).toEqual({
        record_id: 33,
      });
      expect(expenseFlow.pay).toHaveBeenCalledWith(12);
      expect(seen).toHaveLength(2);
      expectPublisherContext();
    });

    it('approve: un gasto importado anterior a los saldos iniciales queda pendiente con el motivo, sin reintentar', async () => {
      expenseFlow.approve.mockRejectedValue(
        new VendixHttpException(ErrorCodes.EXPENSE_BEFORE_OPENING_BALANCE, undefined, {
          opening_cutoff: '2026-12-31',
        }),
      );
      const failed = run('vendix.expense.approve', { expense_id: 12 });
      await expect(failed).rejects.toBeInstanceOf(WorkflowActionInputError);
      await expect(failed).rejects.toThrow(
        /gasto #12 sigue pendiente.*corte 31\/12\/2026.*apruébalo desde Gastos/,
      );
      expect(expenseFlow.approve.mock.calls).toEqual([[12]]);
    });

    it('approve: cualquier otro error pasa tal cual', async () => {
      const other = new VendixHttpException(ErrorCodes.WORKFLOW_APPROVAL_PENDING);
      expenseFlow.approve.mockRejectedValue(other);
      await expect(run('vendix.expense.approve', { expense_id: 12 })).rejects.toBe(other);
    });

    it('invalid input fails without calling the service', async () => {
      for (const map of [
        { description: 'X' },
        { amount: 'caro', description: 'X' },
        { amount: '-1', description: 'X' },
        { amount: 5 },
        { amount: 5, description: 'X', category_id: 'abc' },
        { amount: 5, description: 'X', expense_date: '05/11/2026' },
      ]) {
        await expect(run('vendix.expense.create', map)).rejects.toBeInstanceOf(
          WorkflowActionInputError,
        );
      }
      for (const action of ['vendix.expense.approve', 'vendix.expense.pay'] as const) {
        await expect(run(action, { expense_id: '' })).rejects.toBeInstanceOf(
          WorkflowActionInputError,
        );
        await expect(run(action, { expense_id: '0' })).rejects.toBeInstanceOf(
          WorkflowActionInputError,
        );
      }
      expect(expenses.create).not.toHaveBeenCalled();
      expect(expenseFlow.approve).not.toHaveBeenCalled();
      expect(expenseFlow.pay).not.toHaveBeenCalled();
    });

    it('QUI-1419: with the month closed, the accounting warning is not lost', async () => {
      const accounting_warnings = ['El gasto quedó aprobado, pero noviembre está cerrado.'];
      expenseFlow.approve.mockResolvedValue({ id: 32, accounting_warnings });
      expenseFlow.pay.mockResolvedValue({ id: 33, accounting_warnings });
      expect(await run('vendix.expense.approve', { expense_id: 12 })).toEqual({
        record_id: 32, warnings: accounting_warnings,
      });
      expect(await run('vendix.expense.pay', { expense_id: 12 })).toEqual({
        record_id: 33, warnings: accounting_warnings,
      });
    });

    it('a service without an id never reports success', async () => {
      expenseFlow.approve.mockResolvedValue({});
      await expect(run('vendix.expense.approve', { expense_id: 1 })).rejects.toThrow(
        'returned no id',
      );
    });
  });

  describe('órdenes de compra', () => {
    const PO_MAP = {
      supplier_id: 7,
      location_id: 3,
      product_id: '11',
      quantity: '4',
      unit_price: '2500.504',
      notes: 'Solicitud FLU-000001',
    };

    it('OC: crea el BORRADOR por PurchaseOrdersService con los valores resueltos, en la tienda y como quien publicó', async () => {
      const result = await run('vendix.purchase_order.create_draft', PO_MAP);
      expect(result).toEqual({ record_id: 501 });
      const dto = purchaseOrders.create.mock.calls[0][0];
      expect(dto).toMatchObject({
        supplier_id: 7,
        location_id: 3,
        items: [{ product_id: 11, quantity: 4, unit_price: 2500.5 }],
        notes: 'Solicitud FLU-000001',
        internal_notes: 'Creada por el flujo FLU-000001',
      });
      expect(dto.status).toBeUndefined();
      expect(dto.expected_date).toBeUndefined();
      expectPublisherContext();
    });

    it('OC: passes the expected date when given', async () => {
      await run('vendix.purchase_order.create_draft', {
        ...PO_MAP,
        expected_date: '2026-12-01',
      });
      expect(purchaseOrders.create.mock.calls[0][0].expected_date).toBe(
        '2026-12-01',
      );
    });

    it('OC: valores inválidos fallan SIN llamar al servicio', async () => {
      for (const bad of [
        { supplier_id: '' },
        { supplier_id: 'abc' },
        { location_id: '0' },
        { product_id: '1.5' },
        { quantity: '-2' },
        { quantity: '0' },
        { unit_price: '' },
        { unit_price: 'caro' },
        { unit_price: '-1' },
        { expected_date: 'mañana' },
      ]) {
        await expect(
          run('vendix.purchase_order.create_draft', { ...PO_MAP, ...bad }),
        ).rejects.toBeInstanceOf(WorkflowActionInputError);
      }
      expect(purchaseOrders.create).not.toHaveBeenCalled();
    });

    it('OC: si el servicio rechaza, el error sube tal cual', async () => {
      purchaseOrders.create.mockRejectedValue(new Error('Supplier not found'));
      await expect(
        run('vendix.purchase_order.create_draft', PO_MAP),
      ).rejects.toThrow('Supplier not found');
    });

    it('OC: a service without an id never reports success', async () => {
      purchaseOrders.create.mockResolvedValue({});
      await expect(
        run('vendix.purchase_order.create_draft', PO_MAP),
      ).rejects.toThrow('returned no id');
    });

    it('approve and cancel call the service with the order id', async () => {
      expect(
        await run('vendix.purchase_order.approve', { purchase_order_id: '8' }),
      ).toEqual({ record_id: 502 });
      expect(purchaseOrders.approve).toHaveBeenCalledWith(8);
      expect(
        await run('vendix.purchase_order.cancel', {
          purchase_order_id: 8,
          reason: 'duplicada',
        }),
      ).toEqual({ record_id: 503 });
      expect(purchaseOrders.cancel).toHaveBeenCalledWith(8, 'duplicada');
      expect(seen).toHaveLength(2);
      await run('vendix.purchase_order.cancel', { purchase_order_id: 8 });
      expect(purchaseOrders.cancel).toHaveBeenLastCalledWith(8, 'Anulada por el flujo FLU-000001');
      expectPublisherContext();
    });

    it('approve and cancel reject a missing order id without calling the service', async () => {
      for (const action of [
        'vendix.purchase_order.approve',
        'vendix.purchase_order.cancel',
      ] as const) {
        await expect(run(action, {})).rejects.toBeInstanceOf(WorkflowActionInputError);
        await expect(
          run(action, { purchase_order_id: 'x' }),
        ).rejects.toBeInstanceOf(WorkflowActionInputError);
      }
      expect(purchaseOrders.approve).not.toHaveBeenCalled();
      expect(purchaseOrders.cancel).not.toHaveBeenCalled();
    });

    it('register_payment: builds the payment DTO and returns the payment id', async () => {
      const result = await run('vendix.purchase_order.register_payment', {
        purchase_order_id: '8',
        amount: '1500.5',
        payment_method: 'bank_transfer',
        reference: 'TRX-9',
      });
      expect(result).toEqual({ record_id: 701 });
      const [orderId, dto] = purchaseOrders.registerPayment.mock.calls[0];
      expect(orderId).toBe(8);
      expect(dto).toMatchObject({
        amount: 1500.5,
        payment_method: 'bank_transfer',
        reference: 'TRX-9',
        notes: 'Registrado por el flujo FLU-000001',
      });
      expect(dto.payment_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expectPublisherContext();
    });

    it('register_payment: invalid input fails without calling the service', async () => {
      const ok = {
        purchase_order_id: 8,
        amount: 10,
        payment_method: 'cash',
      };
      for (const bad of [
        { purchase_order_id: '' },
        { amount: '' },
        { amount: '0' },
        { amount: '0.001' },
        { amount: '-3' },
        { amount: '99999999999' },
        { payment_method: '' },
      ]) {
        await expect(
          run('vendix.purchase_order.register_payment', { ...ok, ...bad }),
        ).rejects.toBeInstanceOf(WorkflowActionInputError);
      }
      expect(purchaseOrders.registerPayment).not.toHaveBeenCalled();
    });
  });

  describe('QUI-1225 · recibir orden de compra', () => {
    beforeEach(() => {
      purchaseOrders.findOne.mockImplementation(async () => (snapshot(), {
        id: 77,
        purchase_order_items: [
          { id: 1, quantity_ordered: 10, quantity_received: 4 },
          { id: 2, quantity_ordered: 5, quantity_received: 5 },
          { id: 3, quantity_ordered: 2, quantity_received: 0 },
        ],
      }));
      purchaseOrders.receive.mockImplementation(async () => (snapshot(), { id: 77 }));
    });

    it('recibe todo lo pendiente de cada línea por PurchaseOrdersService, como quien publicó', async () => {
      const result = await run('vendix.purchase_order.receive', {
        purchase_order_id: '77',
        supplier_invoice_number: 'FV-123',
        supplier_invoice_date: '2026-12-10',
      });
      expect(result).toEqual({ record_id: 77 });
      expect(purchaseOrders.findOne).toHaveBeenCalledWith(77);
      expect(purchaseOrders.receive).toHaveBeenCalledWith(77, {
        items: [
          { id: 1, quantity_received: 6 },
          { id: 3, quantity_received: 2 },
        ],
        notes: 'Recibida por el flujo FLU-000001',
        supplier_invoice_number: 'FV-123',
        supplier_invoice_date: '2026-12-10',
      });
      expectPublisherContext();
      expect(seen[1]).toMatchObject({ user_id: 5, store_id: 1 });
    });

    it('sin unidades pendientes falla sin llamar a recibir (nunca un éxito falso)', async () => {
      purchaseOrders.findOne.mockResolvedValueOnce({
        id: 77,
        purchase_order_items: [{ id: 2, quantity_ordered: 5, quantity_received: 5 }],
      });
      await expect(
        run('vendix.purchase_order.receive', { purchase_order_id: '77' }),
      ).rejects.toBeInstanceOf(WorkflowActionInputError);
      expect(purchaseOrders.receive).not.toHaveBeenCalled();
    });

    it('con una línea pendiente de un producto serializado falla sin recibir (no crea seriales de relleno)', async () => {
      purchaseOrders.findOne.mockResolvedValueOnce({
        id: 77,
        purchase_order_items: [
          { id: 1, quantity_ordered: 10, quantity_received: 4, products: { name: 'Tornillo', requires_serial_numbers: false } },
          { id: 3, quantity_ordered: 2, quantity_received: 0, products: { name: 'Celular X', requires_serial_numbers: true } },
        ],
      });
      const failure = run('vendix.purchase_order.receive', { purchase_order_id: '77' });
      await expect(failure).rejects.toBeInstanceOf(WorkflowActionInputError);
      await expect(failure).rejects.toThrow(/Celular X/);
      expect(purchaseOrders.receive).not.toHaveBeenCalled();
    });

    it('una línea serializada ya recibida por completo no impide recibir lo demás', async () => {
      purchaseOrders.findOne.mockResolvedValueOnce({
        id: 77,
        purchase_order_items: [
          { id: 1, quantity_ordered: 10, quantity_received: 4, products: { name: 'Tornillo', requires_serial_numbers: false } },
          { id: 2, quantity_ordered: 2, quantity_received: 2, products: { name: 'Celular X', requires_serial_numbers: true } },
        ],
      });
      await run('vendix.purchase_order.receive', { purchase_order_id: '77' });
      expect(purchaseOrders.receive).toHaveBeenCalledWith(
        77,
        expect.objectContaining({ items: [{ id: 1, quantity_received: 6 }] }),
      );
    });
  });

  describe('cuentas por pagar', () => {
    it('register_payment: calls the service as the publisher and returns the payment id', async () => {
      const result = await run('vendix.payable.register_payment', {
        payable_id: '40',
        amount: '300',
        payment_method: 'cash',
      });
      expect(result).toEqual({ record_id: 801 });
      const [id, dto, userId] = accountsPayable.registerPayment.mock.calls[0];
      expect(id).toBe(40);
      expect(userId).toBe(5);
      expect(dto).toMatchObject({
        amount: 300,
        payment_method: 'cash',
        notes: 'Registrado por el flujo FLU-000001',
      });
      expect(dto.reference).toBeUndefined();
      expectPublisherContext();
    });

    it('register_payment: invalid input fails without calling the service', async () => {
      const ok = { payable_id: 40, amount: 10, payment_method: 'cash' };
      for (const bad of [
        { payable_id: 'abc' },
        { amount: '0' },
        { amount: 'x' },
        { payment_method: '' },
      ]) {
        await expect(
          run('vendix.payable.register_payment', { ...ok, ...bad }),
        ).rejects.toBeInstanceOf(WorkflowActionInputError);
      }
      expect(accountsPayable.registerPayment).not.toHaveBeenCalled();
    });

    it('a payment without id never reports success', async () => {
      accountsPayable.registerPayment.mockResolvedValue({ payment: {} });
      await expect(
        run('vendix.payable.register_payment', {
          payable_id: 40,
          amount: 1,
          payment_method: 'cash',
        }),
      ).rejects.toThrow('returned no id');
    });
  });
});
