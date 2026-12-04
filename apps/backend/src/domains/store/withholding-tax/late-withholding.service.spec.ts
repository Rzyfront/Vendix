import { VendixHttpException } from '@common/errors/vendix-http.exception';
import { ErrorCodes } from '@common/errors/error-codes';
import { WithholdingLine } from '@common/interfaces/withholding-breakdown.interface';
import { LateWithholdingService } from './late-withholding.service';
import { WithholdingFlowService } from './withholding-flow.service';

/**
 * R9 · DT-76 — «Automática solo si la compra todavía tiene saldo por pagar. Si
 * ya se pagó, decide el contador: descontarla del próximo pago, asumirla como
 * gasto o marcar “no aplica”.»
 *
 * Base en memoria: `late_withholdings`, `withholding_calculations` (única por
 * compra + concepto, como el índice de la migración), órdenes y pagos.
 */

const ORG = 1;
const SUPPLIER = 7;

type Late = {
  id: number;
  organization_id: number;
  store_id: number | null;
  accounting_entity_id: number | null;
  purchase_order_id: number;
  supplier_id: number;
  invoice_id: number | null;
  year: number;
  base_amount: number;
  iva_amount: number;
  reason: string;
  status: string;
  withholding_amount: number | null;
  applied_payment_id: number | null;
  resolution_note: string | null;
  resolved_by_user_id: number | null;
  resolved_at: Date | null;
  created_at: Date;
};

const LINE: WithholdingLine = {
  withholding_type: 'retefuente',
  concept_code: 'COMPRAS',
  concept_id: 3,
  rate: 0.025,
  base: 1_000_000,
  amount: 25_000,
  role: 'practiced',
  account_role: 'withholding.practiced.retefuente_payable',
};

function buildDb() {
  const lates: Late[] = [];
  const calculations: Array<Record<string, unknown>> = [];
  const orders = new Map<number, { total_amount: number; order_number: string }>();
  const payments: Array<{ purchase_order_id: number; amount: number }> = [];

  const matches = (row: Late, where: Record<string, any>): boolean =>
    Object.entries(where).every(([key, value]) => {
      if (key === 'OR') {
        return (value as Record<string, any>[]).some((w) => matches(row, w));
      }
      if (value && typeof value === 'object' && 'in' in value) {
        return (value.in as unknown[]).includes((row as any)[key]);
      }
      return (row as any)[key] === value;
    });

  const late_withholdings = {
    findFirst: jest.fn(async ({ where }: any) => {
      const row = lates.find((r) => matches(r, where));
      if (!row) return null;
      return {
        ...row,
        supplier: { id: row.supplier_id, name: 'Proveedor SAS', tax_id: '900' },
      };
    }),
    findMany: jest.fn(async ({ where }: any) =>
      lates
        .filter((r) => matches(r, where ?? {}))
        .map((r) => ({
          ...r,
          purchase_order: {
            id: r.purchase_order_id,
            order_number: orders.get(r.purchase_order_id)?.order_number,
          },
          supplier: { id: r.supplier_id, name: 'Proveedor SAS' },
        })),
    ),
    create: jest.fn(async ({ data }: any) => {
      const row: Late = {
        id: lates.length + 1,
        store_id: null,
        accounting_entity_id: null,
        invoice_id: null,
        withholding_amount: null,
        applied_payment_id: null,
        resolution_note: null,
        resolved_by_user_id: null,
        resolved_at: null,
        created_at: new Date(),
        ...data,
        base_amount: Number(data.base_amount),
        iva_amount: Number(data.iva_amount),
      };
      lates.push(row);
      return row;
    }),
    update: jest.fn(async ({ where, data }: any) => {
      const row = lates.find((r) => r.id === where.id)!;
      Object.assign(row, data, {
        ...(data.withholding_amount != null
          ? { withholding_amount: Number(data.withholding_amount) }
          : {}),
      });
      return row;
    }),
    updateMany: jest.fn(async ({ where, data }: any) => {
      const rows = lates.filter((r) => matches(r, where));
      rows.forEach((row) =>
        Object.assign(row, data, {
          ...(data.withholding_amount != null
            ? { withholding_amount: Number(data.withholding_amount) }
            : {}),
        }),
      );
      return { count: rows.length };
    }),
  };

  const withholding_calculations = {
    createMany: jest.fn(async ({ data, skipDuplicates }: any) => {
      let count = 0;
      for (const row of data) {
        const dup = calculations.some(
          (c) =>
            row.purchase_order_id != null &&
            c.purchase_order_id === row.purchase_order_id &&
            c.concept_id === row.concept_id,
        );
        if (dup && !skipDuplicates) throw new Error('unique violation');
        if (dup) continue;
        calculations.push(row);
        count += 1;
      }
      return { count };
    }),
  };

  const client = {
    late_withholdings,
    withholding_calculations,
    purchase_orders: {
      findFirst: jest.fn(async ({ where }: any) => {
        const po = orders.get(where.id);
        return po ? { total_amount: po.total_amount } : null;
      }),
    },
    purchase_order_payments: {
      aggregate: jest.fn(async ({ where }: any) => ({
        _sum: {
          amount: payments
            .filter((p) => p.purchase_order_id === where.purchase_order_id)
            .reduce((sum, p) => sum + p.amount, 0),
        },
      })),
    },
    $transaction: jest.fn(async (cb: (tx: unknown) => unknown) => cb(client)),
  };

  return { client, lates, calculations, orders, payments };
}

describe('LateWithholdingService — retención tardía (R9 · DT-76)', () => {
  let db: ReturnType<typeof buildDb>;
  let flow: WithholdingFlowService;
  let resolvePracticed: jest.SpyInstance;
  let audit: { logCustom: jest.Mock };
  let events: { emit: jest.Mock };
  let service: LateWithholdingService;

  const uvtMissing = () =>
    new VendixHttpException(ErrorCodes.WHT_UVT_NOT_FOUND, 'falta UVT');

  beforeEach(() => {
    db = buildDb();
    flow = new WithholdingFlowService(
      undefined as any,
      undefined as any,
      undefined as any,
      undefined as any,
    );
    resolvePracticed = jest.spyOn(flow, 'resolvePracticed').mockResolvedValue({
      lines: [LINE],
      uvt_value_used: 49_799,
      counterparty_type: 'juridica',
    });
    audit = { logCustom: jest.fn().mockResolvedValue(undefined) };
    events = { emit: jest.fn() };
    service = new LateWithholdingService(
      db.client as any,
      flow,
      audit as any,
      events as any,
    );
    db.orders.set(100, { total_amount: 1_190_000, order_number: 'OC-100' });
    db.orders.set(200, { total_amount: 500_000, order_number: 'OC-200' });
  });

  const seedPending = (purchase_order_id = 100) =>
    service.registerPending({
      organization_id: ORG,
      purchase_order_id,
      supplier_id: SUPPLIER,
      invoice_id: 55,
      year: 2027,
      base_amount: 1_000_000,
      iva_amount: 190_000,
    });

  const pay = (purchase_order_id: number, payment_id: number, amount: number) =>
    service.applyOnPaymentInTx(db.client as any, {
      organization_id: ORG,
      purchase_order_id,
      supplier_id: SUPPLIER,
      payment_id,
      payment_amount: amount,
    });

  describe('(a) pago de una compra con saldo → se aplica sola y una vez', () => {
    it('descuenta la retención del pago, la registra en la compra y la marca aplicada', async () => {
      await seedPending();

      const deduction = await pay(100, 900, 1_190_000);

      expect(deduction.withholding_amount).toBe(25_000);
      expect(deduction.lines).toEqual([LINE]);
      expect(db.calculations).toHaveLength(1);
      expect(db.calculations[0]).toMatchObject({
        purchase_order_id: 100,
        supplier_id: SUPPLIER,
        concept_id: 3,
        role: 'practiced',
        year: 2027,
      });
      expect(db.lates[0]).toMatchObject({
        status: 'applied',
        withholding_amount: 25_000,
        applied_payment_id: 900,
      });
      expect(resolvePracticed).toHaveBeenCalledWith(
        expect.objectContaining({
          supplier_id: SUPPLIER,
          base: 1_000_000,
          ivaAmount: 190_000,
          year: 2027,
        }),
      );
    });

    it('si aún falta la UVT, el pago sigue sin descuento y la retención queda pendiente', async () => {
      await seedPending();
      resolvePracticed.mockRejectedValueOnce(uvtMissing());

      const deduction = await pay(100, 900, 500_000);

      expect(deduction.withholding_amount).toBe(0);
      expect(db.lates[0].status).toBe('pending');
      expect(db.calculations).toHaveLength(0);
    });

    it('si el pago no alcanza a cubrirla, queda pendiente para el siguiente pago', async () => {
      await seedPending();

      const deduction = await pay(100, 900, 10_000);

      expect(deduction.withholding_amount).toBe(0);
      expect(db.lates[0].status).toBe('pending');
    });
  });

  describe('(b) compra ya pagada → no se aplica y aparece el pendiente con las tres acciones', () => {
    it('lista el pendiente con monto, compra y las tres salidas del contador', async () => {
      await seedPending();
      db.payments.push({ purchase_order_id: 100, amount: 1_190_000 });

      const [row] = await service.list({ purchase_order_id: 100 });

      expect(row).toMatchObject({
        purchase_order_number: 'OC-100',
        supplier_name: 'Proveedor SAS',
        status: 'pending',
        estimated_amount: 25_000,
        purchase_balance: 0,
        actions_available: ['defer', 'absorb', 'not_applicable'],
      });
      expect(db.calculations).toHaveLength(0);
    });

    it('con saldo no ofrece acciones y rechaza decidir: se descuenta sola en el próximo pago', async () => {
      await seedPending();
      db.payments.push({ purchase_order_id: 100, amount: 500_000 });

      const [row] = await service.list({ purchase_order_id: 100 });
      expect(row.actions_available).toEqual([]);

      await expect(service.resolve(1, 'absorb')).rejects.toMatchObject({
        errorCode: 'WHT_LATE_PURCHASE_HAS_BALANCE',
      });
    });

    it('«descontar del próximo pago»: el siguiente pago a ese proveedor la descuenta', async () => {
      await seedPending();
      db.payments.push({ purchase_order_id: 100, amount: 1_190_000 });

      await service.resolve(1, 'defer', 'Se cruza con la OC-200');
      expect(db.lates[0].status).toBe('deferred');

      const deduction = await pay(200, 901, 500_000);

      expect(deduction.withholding_amount).toBe(25_000);
      expect(db.lates[0]).toMatchObject({
        status: 'applied',
        applied_payment_id: 901,
      });
      // La retención sigue siendo de la compra que la causó.
      expect(db.calculations[0]).toMatchObject({ purchase_order_id: 100 });
      expect(audit.logCustom).toHaveBeenCalledWith(
        expect.any(Number),
        'LATE_WITHHOLDING_RESOLVED',
        'late_withholdings',
        expect.objectContaining({ action: 'defer', previous_status: 'pending' }),
        1,
      );
    });

    it('«asumirla como gasto»: registra la retención y emite el asiento de gasto', async () => {
      await seedPending();
      db.payments.push({ purchase_order_id: 100, amount: 1_190_000 });

      const row = await service.resolve(1, 'absorb');

      expect(row).toMatchObject({ status: 'absorbed', withholding_amount: 25_000 });
      expect(db.calculations).toHaveLength(1);
      expect(events.emit).toHaveBeenCalledWith(
        'withholding.late_absorbed',
        expect.objectContaining({
          late_withholding_id: 1,
          purchase_order_id: 100,
          amount: 25_000,
          withholding_breakdown: [LINE],
        }),
      );
      expect(audit.logCustom).toHaveBeenCalledWith(
        expect.any(Number),
        'LATE_WITHHOLDING_RESOLVED',
        'late_withholdings',
        expect.objectContaining({ action: 'absorb', amount: 25_000 }),
        1,
      );
    });
  });

  describe('(c) aplicar dos veces no duplica', () => {
    it('un segundo pago no vuelve a descontar ni a registrar la retención', async () => {
      await seedPending();

      const first = await pay(100, 900, 600_000);
      const second = await pay(100, 901, 590_000);

      expect(first.withholding_amount).toBe(25_000);
      expect(second.withholding_amount).toBe(0);
      expect(db.calculations).toHaveLength(1);
    });

    it('la escritura por compra + concepto omite el concepto que la compra ya tiene', async () => {
      await flow.persistWithholdingLines({
        organization_id: ORG,
        purchase_order_id: 100,
        supplier_id: SUPPLIER,
        role: 'practiced',
        uvt_value_used: 49_799,
        lines: [LINE],
        client: db.client as any,
      });
      await flow.persistWithholdingLines({
        organization_id: ORG,
        purchase_order_id: 100,
        supplier_id: SUPPLIER,
        role: 'practiced',
        uvt_value_used: 49_799,
        lines: [LINE],
        client: db.client as any,
      });

      expect(db.calculations).toHaveLength(1);
    });

    it('registrar el pendiente dos veces deja una sola fila', async () => {
      await seedPending();
      await seedPending();

      expect(db.lates).toHaveLength(1);
    });

    it('una decisión ya tomada no se puede repetir', async () => {
      await seedPending();
      db.payments.push({ purchase_order_id: 100, amount: 1_190_000 });
      await service.resolve(1, 'absorb');

      await expect(service.resolve(1, 'absorb')).rejects.toMatchObject({
        errorCode: 'WHT_LATE_ALREADY_RESOLVED',
      });
      expect(db.calculations).toHaveLength(1);
      expect(events.emit).toHaveBeenCalledTimes(1);
    });
  });

  describe('(d) «no aplica» deja rastro y no reintenta', () => {
    it('exige el motivo', async () => {
      await seedPending();
      db.payments.push({ purchase_order_id: 100, amount: 1_190_000 });

      await expect(service.resolve(1, 'not_applicable', '  ')).rejects.toMatchObject({
        errorCode: 'WHT_LATE_NOTE_REQUIRED',
      });
      expect(db.lates[0].status).toBe('pending');
    });

    it('guarda motivo, usuario y fecha, audita y ningún pago la vuelve a aplicar', async () => {
      await seedPending();
      db.payments.push({ purchase_order_id: 100, amount: 1_190_000 });

      const row = await service.resolve(
        1,
        'not_applicable',
        'El proveedor es autorretenedor',
      );

      expect(row).toMatchObject({
        status: 'not_applicable',
        resolution_note: 'El proveedor es autorretenedor',
        actions_available: [],
      });
      expect(db.lates[0].resolved_at).toBeInstanceOf(Date);
      expect(audit.logCustom).toHaveBeenCalledWith(
        expect.any(Number),
        'LATE_WITHHOLDING_RESOLVED',
        'late_withholdings',
        expect.objectContaining({
          action: 'not_applicable',
          note: 'El proveedor es autorretenedor',
        }),
        1,
      );

      const deduction = await pay(200, 902, 500_000);
      expect(deduction.withholding_amount).toBe(0);
      expect(db.calculations).toHaveLength(0);
      expect(resolvePracticed).not.toHaveBeenCalled();
      expect(await service.list({})).toEqual([]);
    });
  });

  describe('carreras y alcance (verificación independiente)', () => {
    it('B1: si otra operación ya tomó la diferida, este pago no la descuenta otra vez', async () => {
      await seedPending();
      db.payments.push({ purchase_order_id: 100, amount: 1_190_000 });
      await service.resolve(1, 'defer', 'Se cruza con la OC-200');

      // Otro pago (u «asumir») la resuelve entre la lectura y la escritura.
      const findMany = db.client.late_withholdings.findMany;
      findMany.mockImplementationOnce(async (args: any) => {
        const rows = await findMany.getMockImplementation()!(args);
        db.lates[0].status = 'applied';
        return rows;
      });

      const deduction = await pay(200, 903, 500_000);

      expect(deduction.withholding_amount).toBe(0);
      expect(db.calculations).toHaveLength(0);
      expect(db.lates[0].applied_payment_id).toBeNull();
    });

    it('B2: una compra fuera del alcance de la tienda no se trata como pagada ni se lista', async () => {
      await seedPending();
      db.client.purchase_orders.findFirst.mockResolvedValue(null);

      await expect(
        service.resolve(1, 'not_applicable', 'x'),
      ).rejects.toMatchObject({ errorCode: 'WHT_LATE_NOT_FOUND' });
      expect(db.lates[0].status).toBe('pending');
      expect(await service.list({})).toEqual([]);
    });

    it('sin retención con la UVT del año: queda «no aplica» automático y se audita', async () => {
      await seedPending();
      resolvePracticed.mockResolvedValueOnce({
        lines: [],
        uvt_value_used: 49_799,
        counterparty_type: 'juridica',
      });

      const deduction = await pay(100, 900, 500_000);
      await service.auditPaymentDeduction(deduction, {
        purchase_order_id: 100,
        payment_id: 900,
      });

      expect(deduction.withholding_amount).toBe(0);
      expect(db.lates[0].status).toBe('not_applicable');
      expect(audit.logCustom).toHaveBeenCalledWith(
        expect.any(Number),
        'LATE_WITHHOLDING_RESOLVED',
        'late_withholdings',
        expect.objectContaining({ action: 'auto_not_applicable', payment_id: 900 }),
        1,
      );
    });
  });
});

