import { Prisma } from '@prisma/client';
import { ValidationPipe } from '@nestjs/common';
import { SplitOrderService } from './split-order.service';
import {
  SplitPreviewDto,
  SplitByAmountDto,
  SplitAccountPayDto,
} from './dto/split-order.dto';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from 'src/common/errors';

/** Unit ledger harness. SQL locking itself is covered by the integration suite. */
describe('SplitOrderService financial ledger', () => {
  let service: SplitOrderService;
  let db: any;
  let source: any;
  let groups: any[];
  let accounts: any[];
  let lines: any[];
  let taxes: any[];
  let sourcePayments: any[];
  let newPayments: any[];
  let invoices: any[];
  const context = {
    store_id: 10,
    organization_id: 6,
    user_id: 15,
    is_super_admin: false,
    is_owner: true,
  };

  const matches = (row: any, where: any): boolean =>
    Object.entries(where ?? {}).every(([key, value]: [string, any]) => {
      if (value && typeof value === 'object') {
        if ('in' in value) return value.in.includes(row[key]);
        if ('notIn' in value) return !value.notIn.includes(row[key]);
      }
      return row[key] === value;
    });

  beforeEach(() => {
    groups = [];
    accounts = [];
    lines = [];
    taxes = [];
    newPayments = [];
    invoices = [];
    sourcePayments = [
      { id: 1, amount: '40.00', state: 'succeeded', order_id: 100 },
    ];
    source = {
      id: 100,
      store_id: 10,
      state: 'draft',
      order_number: 'QA-F006',
      currency: 'COP',
      customer_id: 8,
      customer_alias: null,
      active_financial_split_id: null,
      subtotal_amount: '100.00',
      discount_amount: '0.00',
      tax_amount: '19.00',
      shipping_cost: '5.00',
      tip_amount: '6.00',
      grand_total: '130.00',
      total_paid: '40.00',
      payments: sourcePayments,
      invoices: [],
      refunds: [],
      order_installments: [],
      order_items: [1, 2].map((id) => ({
        id,
        product_id: 1000 + id,
        product_name: `Item ${id}`,
        quantity: 1,
        unit_price: '50.00',
        total_price: '50.00',
        inventory_consumed_at_fire: true,
        order_item_taxes: [
          {
            id,
            tax_rate_id: 3,
            tax_name: 'IVA',
            tax_type: 'iva',
            tax_rate: '0.19',
            tax_amount: '9.50',
            is_inclusive: false,
            is_compound: false,
          },
        ],
      })),
    };
    db = {
      $queryRaw: jest.fn(async () => [{ id: 100 }]),
      $transaction: jest.fn(async (callback) => callback(db)),
      orders: {
        findFirst: jest.fn(async ({ where }) =>
          where.id === source.id && where.store_id === source.store_id
            ? source
            : null,
        ),
        create: jest.fn(),
        updateMany: jest.fn(async ({ where, data }) => {
          if (!matches(source, where)) return { count: 0 };
          Object.assign(source, data);
          return { count: 1 };
        }),
      },
      order_items: { create: jest.fn(), updateMany: jest.fn() },
      accounts_receivable: { findFirst: jest.fn(async () => null) },
      users: {
        findFirst: jest.fn(async ({ where }) =>
          where.organization_id === 6 && where.id === 8 ? { id: 8 } : null,
        ),
      },
      payments: {
        findMany: jest.fn(async ({ where }) =>
          newPayments.filter((p) => matches(p, where)),
        ),
        count: jest.fn(
          async ({ where }) =>
            newPayments.filter((p) => matches(p, where)).length,
        ),
        updateMany: jest.fn(),
      },
      invoices: {
        findMany: jest.fn(async ({ where }) =>
          invoices.filter((i) => matches(i, where)),
        ),
        count: jest.fn(
          async ({ where }) => invoices.filter((i) => matches(i, where)).length,
        ),
        updateMany: jest.fn(async ({ where, data }) => {
          const hit = invoices.filter(
            (i) => matches(i, { ...where, store_id: undefined }) || false,
          );
          hit.forEach((i) => Object.assign(i, data));
          return { count: hit.length };
        }),
      },
      order_financial_splits: {
        findFirst: jest.fn(async ({ where, include, orderBy }) => {
          const list = groups.filter((g) => matches(g, where));
          const group = orderBy
            ? list.sort((a, b) => b.version - a.version)[0]
            : list[0];
          return (
            group && {
              ...group,
              ...(include
                ? { accounts: accounts.filter((a) => a.split_id === group.id) }
                : {}),
            }
          );
        }),
        create: jest.fn(async ({ data }) => {
          const row = { id: groups.length + 1, ...data };
          groups.push(row);
          return row;
        }),
        updateMany: jest.fn(async ({ where, data }) => {
          groups
            .filter((g) => matches(g, where))
            .forEach((g) => Object.assign(g, data));
          return { count: 1 };
        }),
      },
      order_financial_accounts: {
        findFirst: jest.fn(async ({ where }) =>
          accounts.find((a) => matches(a, where)),
        ),
        create: jest.fn(async ({ data }) => {
          const row = { id: accounts.length + 1, ...data };
          accounts.push(row);
          return row;
        }),
        updateMany: jest.fn(async ({ where, data }) => {
          accounts
            .filter((a) => matches(a, where))
            .forEach((a) => Object.assign(a, data));
          return { count: 1 };
        }),
      },
      order_financial_lines: {
        create: jest.fn(async ({ data }) => {
          const row = { id: lines.length + 1, ...data };
          lines.push(row);
          return row;
        }),
        findMany: jest.fn(async ({ where }) =>
          lines.filter((l) => matches(l, where)),
        ),
      },
      order_financial_line_taxes: {
        create: jest.fn(async ({ data }) => {
          taxes.push(data);
          return data;
        }),
      },
    };
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue(context);
    service = new SplitOrderService(db);
  });
  afterEach(() => jest.restoreAllMocks());

  async function confirm(extra: Partial<SplitByAmountDto> = {}) {
    const preview = await service.preview(100, { mode: 'equal', n_splits: 2 });
    return service.splitByAmount(100, {
      mode: 'equal',
      n_splits: 2,
      source_version: preview.source_version,
      idempotency_key: 'same-source-key',
      ...extra,
    });
  }

  it('previews only R=90 with P=40 retained, without writes', async () => {
    const result = await service.preview(100, { mode: 'equal', n_splits: 2 });
    expect(result).toMatchObject({
      original_total: '130.00',
      preserved_paid: '40.00',
      pending_to_split: '90.00',
      kitchen_fire: null,
    });
    expect(result.accounts.map((a) => a.grand_total)).toEqual([
      '45.00',
      '45.00',
    ]);
    expect(result.retained_account).toMatchObject({
      grand_total: '40.00',
      payment_state: 'paid',
    });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('persists immutable financial snapshots, never child orders/items or rewrites prior payments', async () => {
    const paymentsBefore = JSON.stringify(sourcePayments);
    const itemsBefore = JSON.stringify(source.order_items);
    const result = await confirm({
      accounts: [
        { customer_id: 8, label: 'Titular A' },
        { customer_alias: 'Invitado' },
      ],
    });
    expect(result.accounts).toHaveLength(2);
    expect(result.accounts[0]).toMatchObject({
      customer_id: 8,
      total_paid: '0.00',
    });
    expect(result.accounts[1]).toMatchObject({
      customer_id: null,
      customer_alias: 'Invitado',
    });
    expect(result.retained_account).toMatchObject({
      customer_id: 8,
      total_paid: '40.00',
    });
    expect(source.state).toBe('draft');
    expect(source.grand_total).toBe('130.00');
    expect(JSON.stringify(sourcePayments)).toBe(paymentsBefore);
    expect(JSON.stringify(source.order_items)).toBe(itemsBefore);
    expect(db.orders.create).not.toHaveBeenCalled();
    expect(db.order_items.create).not.toHaveBeenCalled();
    expect(db.order_items.updateMany).not.toHaveBeenCalled();
    expect(db.payments.updateMany).not.toHaveBeenCalled();
    expect(groups[0].original_payment_ids).toEqual([1]);
    expect(lines.length).toBeGreaterThan(0);
    expect(
      taxes.every((tax) => tax.tax_type === 'iva' && tax.tax_rate === '0.19'),
    ).toBe(true);
    expect(db.$queryRaw.mock.calls[0].slice(1)).toEqual([100, 10]);
  });

  it('never silently copies source customer into payable accounts', async () => {
    const result = await confirm();
    expect(
      result.accounts.every(
        (a) => a.customer_id === null && a.customer_alias === null,
      ),
    ).toBe(true);
  });

  it('idempotent confirm returns same group and refuses changed allocation with same key', async () => {
    const first = await confirm();
    const same = await service.splitByAmount(100, {
      mode: 'equal',
      n_splits: 2,
      source_version: first.source_version,
      idempotency_key: 'same-source-key',
    });
    expect(same.split_group_id).toBe(first.split_group_id);
    expect(groups).toHaveLength(1);
    await expect(
      service.splitByAmount(100, {
        mode: 'equal',
        n_splits: 3,
        source_version: first.source_version,
        idempotency_key: 'same-source-key',
      }),
    ).rejects.toBeInstanceOf(VendixHttpException);
    expect(groups).toHaveLength(1);
  });

  it('maps simultaneous cross-order split key collision to canonical 409', async () => {
    db.$transaction.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('unique', {
        code: 'P2002',
        clientVersion: 'test',
        meta: { target: ['store_id', 'idempotency_key'] },
      }),
    );
    await expect(confirm()).rejects.toMatchObject({
      errorCode: 'SPLIT_IDEMPOTENCY_CONFLICT',
      status: 409,
    });
  });

  it('rejects stale source version after a new received payment', async () => {
    const preview = await service.preview(100, { mode: 'equal', n_splits: 2 });
    source.payments.push({ id: 2, amount: '10.00', state: 'succeeded' });
    await expect(
      service.splitByAmount(100, {
        n_splits: 2,
        source_version: preview.source_version,
        idempotency_key: 'stale-source-key',
      }),
    ).rejects.toThrow('cambió');
    expect(groups).toHaveLength(0);
  });

  it.each([
    'pending',
    'authorized',
    'partially_refunded',
    'refunded',
    'disputed',
  ])('rejects source payment state %s', async (state) => {
    source.payments.push({ id: 2, amount: '5.00', state });
    await expect(
      service.preview(100, { mode: 'equal', n_splits: 2 }),
    ).rejects.toBeInstanceOf(VendixHttpException);
  });

  it.each(['draft', 'validated', 'accepted', 'sent'])(
    'rejects live source invoice including %s',
    async (status) => {
      source.invoices = [{ id: 1, status }];
      await expect(
        service.preview(100, { mode: 'equal', n_splits: 2 }),
      ).rejects.toThrow('fiscal');
    },
  );

  it.each([
    { payment_form: '2' },
    { credit_type: 'free' },
    { order_installments: [{ id: 1 }] },
    { refunds: [{ id: 1 }] },
  ])('rejects materialized debt/refunds %j', async (extra) => {
    Object.assign(source, extra);
    await expect(
      service.preview(100, { mode: 'equal', n_splits: 2 }),
    ).rejects.toBeInstanceOf(VendixHttpException);
  });

  it('rejects materialized receivable and foreign customer/store', async () => {
    db.accounts_receivable.findFirst.mockResolvedValueOnce({ id: 1 });
    await expect(
      service.preview(100, { mode: 'equal', n_splits: 2 }),
    ).rejects.toThrow('cartera');
    await expect(
      service.preview(100, {
        mode: 'equal',
        n_splits: 2,
        accounts: [{ customer_id: 999 }, {}],
      }),
    ).rejects.toThrow('organización');
    await expect(
      service.preview(999, { mode: 'equal', n_splits: 2 }),
    ).rejects.toBeInstanceOf(VendixHttpException);
  });

  it('rejects overpaid source, stale denormalized amount does not determine P', async () => {
    source.total_paid = '999.99';
    expect(
      (await service.preview(100, { mode: 'equal', n_splits: 2 }))
        .preserved_paid,
    ).toBe('40.00');
    source.payments[0].amount = '140.00';
    await expect(
      service.preview(100, { mode: 'equal', n_splits: 2 }),
    ).rejects.toBeInstanceOf(VendixHttpException);
  });

  it('rejects scalar-only or untyped fiscal taxes rather than inventing IVA', async () => {
    source.order_items[0].order_item_taxes[0].tax_type = null;
    await expect(
      service.preview(100, { mode: 'equal', n_splits: 2 }),
    ).rejects.toThrow('desglose fiscal');
    source.order_items[0].order_item_taxes = [];
    source.order_items[0].tax_amount_item = '9.50';
    await expect(
      service.preview(100, { mode: 'equal', n_splits: 2 }),
    ).rejects.toThrow('desglose fiscal');
  });

  it('divides a taxed shipment using the immutable gross and fiscal snapshot', async () => {
    // Fixture base: envío 5 sin copia de impuesto ⇒ se divide.
    await expect(
      service.preview(100, { mode: 'equal', n_splits: 2 }),
    ).resolves.toMatchObject({ original_total: '130.00' });

    // Mismo envío con copia INC 8 % congelada en la orden.
    source.shipping_tax_rate_id = 68;
    source.shipping_tax_name = 'INC 8%';
    source.shipping_tax_type = 'inc';
    source.shipping_tax_rate = '0.08000';
    source.shipping_tax_amount = '0.37';
    const preview = await service.preview(100, { mode: 'equal', n_splits: 2 });
    expect(preview.accounts).toHaveLength(2);
    const result = await service.splitByAmount(100, {
      mode: 'equal',
      n_splits: 2,
      source_version: preview.source_version,
      idempotency_key: 'taxed-shipping-key',
    });
    expect(result.accounts).toHaveLength(2);
    expect(accounts.reduce((sum, row) => sum + Number(row.shipping_cost), 0)).toBe(5);
    expect(source.grand_total).toBe('130.00');
    expect(db.orders.create).not.toHaveBeenCalled();
    expect(db.order_items.create).not.toHaveBeenCalled();

    // Copy missing tax details must fail before creating an account.
  });

  it('rejects malformed taxable-shipping copy before financial writes', async () => {
    source.shipping_tax_amount = '0.37';
    source.shipping_tax_type = 'unsupported';
    source.shipping_tax_rate = '0.08';
    await expect(
      service.preview(100, { mode: 'equal', n_splits: 2 }),
    ).rejects.toThrow('impuesto del envío es incoherente');
    expect(db.order_financial_accounts.create).not.toHaveBeenCalled();
  });

  it('invalidates a preview if the frozen shipping-tax copy changes', async () => {
    const preview = await service.preview(100, { mode: 'equal', n_splits: 2 });
    source.shipping_tax_amount = '0.37';
    source.shipping_tax_rate = '0.08';
    source.shipping_tax_type = 'inc';
    await expect(
      service.splitByAmount(100, {
        mode: 'equal',
        n_splits: 2,
        source_version: preview.source_version,
        idempotency_key: 'source-tax-changed',
      }),
    ).rejects.toThrow('La cuenta cambió');
    expect(db.order_financial_accounts.create).not.toHaveBeenCalled();
  });

  it('rejects a cent-level split that would silently drop shipping tax', async () => {
    source.payments = [];
    source.shipping_cost = '0.02';
    source.grand_total = '125.02';
    source.shipping_tax_amount = '0.01';
    source.shipping_tax_rate = '0.19';
    source.shipping_tax_type = 'iva';
    await expect(
      service.preview(100, { mode: 'equal', n_splits: 2 }),
    ).rejects.toThrow('sin perder centavos');
    expect(db.order_financial_accounts.create).not.toHaveBeenCalled();
  });

  /** Promo de producto ya asignada a la línea 1 (contrato nuevo, caso pinchos). */
  function withLineDiscountOnItem1() {
    source.payments = [];
    source.total_paid = '0.00';
    source.discount_amount = '10.00';
    source.tax_amount = '17.10';
    source.grand_total = '118.10';
    source.order_items[0].discount_amount = '10.00';
    source.order_items[0].order_item_taxes[0].tax_amount = '7.60';
    source.order_items[1].discount_amount = '0.00';
  }

  it('dividir por ítems deja la promo de producto solo en la cuenta de su línea', async () => {
    withLineDiscountOnItem1();
    const result = await service.preview(100, {
      mode: 'items',
      item_groups: [{ order_item_ids: [1] }, { order_item_ids: [2] }],
    });
    expect(result.accounts.map((a) => a.discount_amount)).toEqual([
      '10.00',
      '0.00',
    ]);
    const total = result.accounts.reduce(
      (sum, a) => sum.plus(new Prisma.Decimal(a.grand_total)),
      new Prisma.Decimal(0),
    );
    expect(total.toFixed(2)).toBe('118.10');
  });

  it('al confirmar la división registra la promo de la cuenta abierta (order_promotions + uso)', async () => {
    withLineDiscountOnItem1();
    const registerAppliedInTx = jest.fn(async () => 1);
    service = new SplitOrderService(db, { registerAppliedInTx } as any);
    const preview = await service.preview(100, {
      mode: 'items',
      item_groups: [{ order_item_ids: [1] }, { order_item_ids: [2] }],
    });
    await service.splitByItems(100, {
      mode: 'items',
      item_groups: [{ order_item_ids: [1] }, { order_item_ids: [2] }],
      source_version: preview.source_version,
      idempotency_key: 'promo-split-key',
    } as any);
    expect(registerAppliedInTx).toHaveBeenCalledTimes(1);
    expect(registerAppliedInTx).toHaveBeenCalledWith(db, 100);
  });

  it('QUI-1277: las adiciones viajan con su línea y las cuentas suman el total', async () => {
    // Pizza $45.000 + 2 adiciones de $5.000 = $55.000; la otra línea, $20.000.
    sourcePayments.length = 0;
    Object.assign(source, {
      subtotal_amount: '75000.00', tax_amount: '0.00', shipping_cost: '0.00',
      tip_amount: '0.00', grand_total: '75000.00', total_paid: '0.00',
    });
    ['55000.00', '20000.00'].forEach((total, i) =>
      Object.assign(source.order_items[i], {
        unit_price: total, total_price: total, order_item_taxes: [],
      }),
    );

    const { accounts: byItems } = await service.preview(100, {
      mode: 'items',
      item_groups: [{ order_item_ids: [1] }, { order_item_ids: [2] }],
    });
    expect(byItems.map((a) => a.grand_total)).toEqual(['55000.00', '20000.00']);
  });

  it('supports items and custom remainder, rejecting duplicate/omitted items', async () => {
    expect(
      (
        await service.preview(100, {
          mode: 'custom',
          n_splits: 2,
          amounts: [30, 60],
        })
      ).accounts.map((a) => a.grand_total),
    ).toEqual(['30.00', '60.00']);
    expect(
      (
        await service.preview(100, {
          mode: 'items',
          item_groups: [{ order_item_ids: [1] }, { order_item_ids: [2] }],
        })
      ).accounts,
    ).toHaveLength(2);
    await expect(
      service.preview(100, {
        mode: 'items',
        item_groups: [{ order_item_ids: [1] }, { order_item_ids: [1] }],
      }),
    ).rejects.toBeInstanceOf(VendixHttpException);
  });

  it('cancel restores editability with original P intact, then allows a new version', async () => {
    const group = await confirm();
    await service.cancel(100, { source_version: group.source_version });
    expect(source.active_financial_split_id).toBeNull();
    expect(source.payments).toEqual(sourcePayments);
    expect(groups[0].state).toBe('cancelled');
    await confirm({ idempotency_key: 'second-group-key' });
    expect(groups[1].version).toBe(2);
  });

  it.each(['pending', 'authorized', 'succeeded', 'captured', 'refunded'])(
    'does not cancel when a new account has %s payment',
    async (state) => {
      const result = await confirm();
      newPayments.push({
        id: 10,
        financial_account_id: result.accounts[0].id,
        state,
        amount: '5.00',
        order_id: 100,
      });
      const error: any = await service
        .cancel(100, { source_version: result.source_version })
        .catch((e) => e);
      expect(error).toBeInstanceOf(VendixHttpException);
      expect(error.getResponse()).toMatchObject({
        error_code: 'SPLIT_CANCEL_BLOCKED',
        message:
          'No se puede quitar la división: Cuenta 1 ya tiene un pago registrado.',
      });
      expect(source.active_financial_split_id).toBe(result.split_group_id);
    },
  );

  it.each(['failed', 'cancelled'])(
    'cancel ignores %s payments on a new account',
    async (state) => {
      const result = await confirm();
      newPayments.push({
        id: 10,
        financial_account_id: result.accounts[0].id,
        state,
        amount: '5.00',
      });
      await service.cancel(100, { source_version: result.source_version });
      expect(source.active_financial_split_id).toBeNull();
    },
  );

  it('cancel is allowed when only the retained account has payments', async () => {
    const result = await confirm();
    newPayments.push({
      id: 11,
      financial_account_id: result.retained_account!.id,
      state: 'succeeded',
      amount: '40.00',
    });
    const read = await service.getSplit(100);
    expect(read!.undo).toEqual({
      allowed: true,
      blockers: [],
      invoices_to_discard: [],
    });
    await service.cancel(100, { source_version: result.source_version });
    expect(source.active_financial_split_id).toBeNull();
  });

  it('cancel discards draft/validated account invoices in the same transaction', async () => {
    const result = await confirm({ accounts: [{ customer_id: 8 }, {}] });
    const [a1, a2] = result.accounts.map((a) => a.id!);
    invoices.push(
      { id: 9, financial_account_id: a1, order_id: 100, status: 'draft' },
      { id: 12, financial_account_id: a2, order_id: 100, status: 'validated' },
    );
    expect((await service.getSplit(100))!.undo).toMatchObject({
      allowed: true,
      invoices_to_discard: [
        { account_id: a1, account_label: 'Cuenta 1', invoice_id: 9 },
        { account_id: a2, account_label: 'Cuenta 2', invoice_id: 12 },
      ],
    });
    await service.cancel(100, { source_version: result.source_version });
    expect(invoices.map((i) => i.status)).toEqual(['cancelled', 'cancelled']);
    expect(source.active_financial_split_id).toBeNull();
  });

  it.each(['sent', 'accepted'])(
    'cancel is blocked by an account invoice in %s',
    async (status) => {
      const result = await confirm();
      invoices.push({
        id: 9,
        financial_account_id: result.accounts[1].id,
        order_id: 100,
        status,
      });
      expect((await service.getSplit(100))!.undo.blockers).toEqual([
        {
          account_id: result.accounts[1].id,
          account_label: 'Cuenta 2',
          reason: 'invoice_transmitted',
          amount: null,
        },
      ]);
      const error: any = await service
        .cancel(100, { source_version: result.source_version })
        .catch((e) => e);
      expect(error.getResponse()).toMatchObject({
        error_code: 'SPLIT_CANCEL_BLOCKED',
      });
      expect(invoices[0].status).toBe(status);
    },
  );

  it('cancel aborts with SPLIT_SOURCE_CONFLICT when a draft changed under the tx', async () => {
    const result = await confirm();
    invoices.push({
      id: 9,
      financial_account_id: result.accounts[0].id,
      order_id: 100,
      status: 'draft',
    });
    db.invoices.updateMany.mockResolvedValueOnce({ count: 0 });
    const error: any = await service
      .cancel(100, { source_version: result.source_version })
      .catch((e) => e);
    expect(error.getResponse()).toMatchObject({
      error_code: 'SPLIT_SOURCE_CONFLICT',
    });
  });

  it('summary exposes mode, per-account lines, invoice and payment detail', async () => {
    const result = await confirm({ accounts: [{ customer_id: 8 }, {}] });
    const accountId = result.accounts[0].id!;
    invoices.push({
      id: 9,
      financial_account_id: accountId,
      order_id: 100,
      status: 'draft',
      invoice_number: 'SETT1',
      dian_status: 'not_applicable',
      total_amount: '45',
    });
    newPayments.push({
      id: 10,
      order_id: 100,
      financial_account_id: accountId,
      amount: '10.00',
      state: 'succeeded',
      created_at: new Date('2026-10-01T10:00:00Z'),
      paid_at: new Date('2026-10-01T10:05:00Z'),
      store_payment_method: { display_name: 'Efectivo' },
    });
    const read = (await service.getSplit(100))!;
    expect(read.mode).toBe('equal');
    expect(read.accounts[0].invoice).toEqual({
      id: 9,
      invoice_number: 'SETT1',
      status: 'draft',
      dian_status: 'not_applicable',
      grand_total: '45.00',
    });
    expect(read.accounts[0].invoice_id).toBe(9);
    expect(read.accounts[0].payments[0]).toMatchObject({
      payment_method_name: 'Efectivo',
      created_at: '2026-10-01T10:00:00.000Z',
      paid_at: '2026-10-01T10:05:00.000Z',
    });
    expect(read.accounts[0].lines.length).toBeGreaterThan(0);
    expect(read.accounts[0].lines[0]).toMatchObject({
      order_item_id: expect.any(Number),
      product_name: expect.stringContaining('Item'),
      variant_name: null,
      share_ratio: '0.3462',
    });
    expect(read.undo.allowed).toBe(false);
    expect(read.undo.blockers[0]).toMatchObject({
      reason: 'payment_registered',
      amount: '10.00',
    });
  });

  it('cannot change payer after collection; label-only retains payer', async () => {
    const result = await confirm({ accounts: [{ customer_id: 8 }, {}] });
    const accountId = result.accounts[0].id!;
    await service.updateCustomer(100, accountId, { label: 'Mesa A' });
    expect(accounts.find((a) => a.id === accountId).customer_id).toBe(8);
    invoices.push({
      id: 9,
      financial_account_id: accountId,
      order_id: 100,
      status: 'draft',
    });
    await expect(
      service.updateCustomer(100, accountId, { customer_alias: 'Otro' }),
    ).rejects.toThrow('titular');
  });

  it('read derives account balances from real payments and distinguishes pending/manual gateway', async () => {
    const result = await confirm();
    newPayments.push(
      {
        id: 10,
        order_id: 100,
        financial_account_id: result.accounts[0].id,
        amount: '10.00',
        state: 'succeeded',
      },
      {
        id: 11,
        order_id: 100,
        financial_account_id: result.accounts[0].id,
        amount: '5.00',
        state: 'pending',
        store_payment_method: {
          system_payment_method: { type: 'wompi', processing_mode: 'ONLINE' },
        },
      },
    );
    const read = await service.getSplit(100);
    expect(read!.accounts[0]).toMatchObject({
      total_paid: '10.00',
      remaining_balance: '35.00',
      available_to_pay: '30.00',
      payment_state: 'partial',
    });
    expect(read!.accounts[0].payments[1].can_confirm).toBe(false);
  });
});

describe('financial split DTO input boundary', () => {
  const pipe = new ValidationPipe({
    transform: true,
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  const validate = (value: any, metatype: any) =>
    pipe.transform(value, { type: 'body', metatype });
  it('accepts preview and tokenized Wompi object', async () => {
    await expect(
      validate({ mode: 'equal', n_splits: 2 }, SplitPreviewDto),
    ).resolves.toBeInstanceOf(SplitPreviewDto);
    await expect(
      validate(
        {
          amount: 10,
          store_payment_method_id: 1,
          idempotency_key: 'wompi-001',
          wompi_payment_method: { type: 'NEQUI', phone_number: '3000000000' },
        },
        SplitAccountPayDto,
      ),
    ).resolves.toBeInstanceOf(SplitAccountPayDto);
  });
  it.each([-1, 0, 0.001, 'NaN', Infinity])(
    'rejects payment amount %s',
    async (amount) => {
      await expect(
        validate(
          {
            amount,
            store_payment_method_id: 1,
            idempotency_key: 'request-001',
          },
          SplitAccountPayDto,
        ),
      ).rejects.toThrow();
    },
  );
  it.each([
    {},
    { type: 'NEQUI' },
    { type: 'CARD', token: 'PAN-123', installments: 1 },
    { type: 'PSE', user_type: 5 },
    {
      type: 'NEQUI',
      phone_number: '3000000000',
      card_number: 'never-accepted',
    },
  ])('rejects malformed Wompi payload %j', async (wompi_payment_method) => {
    await expect(
      validate(
        {
          amount: 10,
          store_payment_method_id: 1,
          idempotency_key: 'request-001',
          wompi_payment_method,
        },
        SplitAccountPayDto,
      ),
    ).rejects.toThrow();
  });
  it('rejects excess splits, duplicate IDs and external financial fields', async () => {
    await expect(
      validate({ mode: 'equal', n_splits: 21 }, SplitPreviewDto),
    ).rejects.toThrow();
    await expect(
      validate(
        {
          mode: 'items',
          item_groups: [{ order_item_ids: [1, 1] }, { order_item_ids: [2] }],
        },
        SplitPreviewDto,
      ),
    ).rejects.toThrow();
    await expect(
      validate({ mode: 'equal', n_splits: 2, grand_total: 1 }, SplitPreviewDto),
    ).rejects.toThrow();
  });
});
