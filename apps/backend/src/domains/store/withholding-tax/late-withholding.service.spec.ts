import { VendixHttpException } from '@common/errors/vendix-http.exception';
import { ErrorCodes } from '@common/errors/error-codes';
import { WithholdingLine } from '@common/interfaces/withholding-breakdown.interface';
import { RequestContextService } from '@common/context/request-context.service';
import { storeVisibilityWhere } from '@common/helpers/store-visibility.helper';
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
  const orders = new Map<
    number,
    { total_amount: number; order_number: string; store_id?: number | null }
  >();
  const payments: Array<{ purchase_order_id: number; amount: number }> = [];

  const matches = (row: Late, where: Record<string, any>): boolean =>
    Object.entries(where).every(([key, value]) => {
      if (key === 'OR') {
        return (value as Record<string, any>[]).some((w) => matches(row, w));
      }
      if (key === 'AND') {
        return (value as Record<string, any>[]).every((w) => matches(row, w));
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
    $queryRaw: jest.fn(async (_sql: TemplateStringsArray, org: number, invoice_id: number) =>
      lates.filter((r) => r.organization_id === org && r.invoice_id === invoice_id),
    ),
    late_withholdings,
    withholding_calculations,
    // Documento soporte: 31-dic 23:30 en Bogotá ya es 1-ene en UTC.
    invoices: {
      findFirst: jest.fn(async (): Promise<{ issue_date: Date } | null> => ({
        issue_date: new Date('2027-01-01T04:30:00Z'),
      })),
    },
    purchase_orders: {
      findFirst: jest.fn(async ({ where }: any) => {
        const po = orders.get(where.id);
        return po
          ? {
              total_amount: po.total_amount,
              location: { store_id: po.store_id ?? null },
            }
          : null;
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

  describe('lo que descontaría un pago, antes de hacerlo (QUI-1380)', () => {
    const quote = (payment_amount: number) =>
      service.previewOnPayment({
        organization_id: ORG,
        purchase_order_id: 100,
        supplier_id: SUPPLIER,
        payment_amount,
      });

    it.each([1_190_000, 25_000, 24_999])('dice lo mismo que descuenta el pago de %d', async (amount) => {
      await seedPending();
      const quoted = await quote(amount);
      // Preguntar no aplica nada.
      expect(db.lates[0].status).toBe('pending');
      expect(db.calculations).toHaveLength(0);
      expect((await pay(100, 900, amount)).withholding_amount).toBe(quoted);
      expect(quoted).toBe(amount >= 25_000 ? 25_000 : 0);
    });

    it('QUI-1422: lista las que descuenta el pago, en su orden y con la misma suma', async () => {
      await seedPending(200);
      db.lates[0].status = 'deferred';
      await seedPending(100);
      resolvePracticed.mockImplementation(async () => ({
        lines: [LINE],
        uvt_value_used: 49_799,
        counterparty_type: 'juridica',
      }));
      const deductions = await service.paymentDeductions({
        organization_id: ORG,
        purchase_order_id: 100,
        supplier_id: SUPPLIER,
      });
      expect(deductions).toEqual([
        { amount: 25_000, own: false },
        { amount: 25_000, own: true },
      ]);
      expect(await quote(1_190_000)).toBe(50_000);
      // No alcanza para las dos: se descuenta la más antigua, la aplazada.
      expect(await quote(40_000)).toBe(25_000);
      expect((await pay(100, 900, 40_000)).late_withholding_ids).toEqual([db.lates[0].id]);
      expect(db.lates[1].status).toBe('pending');
    });

    it('sin retención pendiente o sin la UVT del año no descuenta', async () => {
      expect(await quote(500_000)).toBe(0);
      await seedPending();
      resolvePracticed.mockRejectedValue(uvtMissing());
      expect(await quote(500_000)).toBe(0);
    });
  });

  describe('nota de ajuste sobre el documento que la dejó pendiente (QUI-1382)', () => {
    const adjust = (subtotal_amount: number, tax_amount: number) =>
      service.adjustForSupportNote(db.client as any, {
        organization_id: ORG,
        related_invoice_id: 55,
        invoice_number: 'NA1',
        subtotal_amount,
        tax_amount,
      });

    it('una nota parcial baja la base y el pago retiene sobre lo que queda', async () => {
      await seedPending();
      await expect(adjust(400_000, 76_000)).resolves.toBeNull();
      expect(db.lates[0].status).toBe('pending');

      await pay(100, 900, 500_000);
      const { base, ivaAmount } = resolvePracticed.mock.calls[0][0];
      expect([Number(base), Number(ivaAmount)]).toEqual([600_000, 114_000]);
    });

    it('una nota total la cierra: el pago ya no retiene', async () => {
      await seedPending();
      await adjust(1_000_000, 190_000);
      expect(db.lates[0].status).toBe('not_applicable');
      expect((await pay(100, 900, 1_190_000)).withholding_amount).toBe(0);
    });

    it('si un pago ya la descontó, la entrega para devolverla y no la cambia', async () => {
      await seedPending();
      await pay(100, 900, 1_190_000);
      await expect(adjust(400_000, 76_000)).resolves.toEqual({
        purchase_order_id: 100,
        subtotal_amount: 1_000_000,
        tax_amount: 190_000,
      });
      expect(db.lates[0]).toMatchObject({ status: 'applied', base_amount: 1_000_000 });
    });

    it('si la base bajó mientras se calculaba el pago, ese pago no la descuenta', async () => {
      await seedPending();
      resolvePracticed.mockImplementationOnce(async () => {
        await adjust(400_000, 76_000);
        return { lines: [LINE], uvt_value_used: 49_799, counterparty_type: 'juridica' };
      });
      expect((await pay(100, 900, 1_190_000)).withholding_amount).toBe(0);
      expect(db.lates[0].status).toBe('pending');
      expect(db.calculations).toHaveLength(0);
    });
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
          // Fecha civil de Colombia: decide la versión oficial (QUI-1208).
          on_date: '2026-12-31',
        }),
      );
    });

    it.each([
      ['la de la factura del proveedor', { supplier_invoice_date: new Date('2027-03-10T00:00:00Z'), order_date: new Date('2027-02-01T15:00:00Z') }, '2027-03-10'],
      ['la del pedido', { supplier_invoice_date: null, order_date: new Date('2027-02-02T03:00:00Z') }, '2027-02-01'],
      ['ninguna si es de otro año gravable', { supplier_invoice_date: null, order_date: new Date('2026-11-01T15:00:00Z') }, undefined],
    ])('sin documento soporte usa la fecha de la compra: %s (QUI-1208)', async (_case, purchase, on_date) => {
      await seedPending();
      db.client.invoices.findFirst.mockResolvedValueOnce(null);
      db.client.purchase_orders.findFirst.mockResolvedValueOnce(purchase as any);

      await pay(100, 900, 500_000);

      expect(resolvePracticed.mock.calls[0][0].on_date).toBe(on_date);
    });

    it('dice al motor qué se compró: del documento soporte o de la compra (QUI-1208)', async () => {
      await seedPending();
      db.client.invoices.findFirst.mockResolvedValueOnce({
        issue_date: new Date('2027-03-10T00:00:00Z'),
        invoice_items: [
          { total_amount: 1190, tax_amount: 190, product: { product_type: 'service' } },
          { total_amount: 500, tax_amount: 0, product: null },
        ],
      } as any);
      await pay(100, 900, 10_000);
      expect(resolvePracticed.mock.calls[0][0].items).toEqual([
        { product_type: 'service', base: 1000, ivaAmount: 190 },
        { product_type: null, base: 500, ivaAmount: 0 },
      ]);

      db.client.invoices.findFirst.mockResolvedValueOnce(null);
      db.client.purchase_orders.findFirst.mockResolvedValueOnce({
        supplier_invoice_date: null,
        order_date: new Date('2027-02-02T15:00:00Z'),
        purchase_order_items: [
          { quantity_ordered: 3, unit_cost: 200, tax_amount: 114, products: { product_type: 'physical' } },
        ],
      } as any);
      await pay(100, 901, 10_000);
      expect(resolvePracticed.mock.calls[1][0].items).toEqual([
        { product_type: 'physical', base: 600, ivaAmount: 114 },
      ]);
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

  /**
   * QUI-1142 — «Como encargado de una tienda, quiero ver solo las retenciones
   * tardías de las compras de mi tienda, para no resolver por error las de
   * otra tienda.»
   *
   * El cliente de cada tienda aplica a `late_withholdings` el mismo filtro que
   * `StorePrismaService` (`storeVisibilityWhere`). Las compras de ambas tiendas
   * quedan visibles a propósito: el aislamiento lo da el filtro de la
   * retención, no el saldo de la compra.
   */
  describe('QUI-1142 · aislamiento por tienda', () => {
    const STORE_A = 10;
    const STORE_B = 20;

    /** Contexto de una petición de tienda, como lo deja el guard. */
    const asStore = <T>(
      store_id: number,
      fn: () => Promise<T>,
      organization_id = ORG,
    ): Promise<T> =>
      RequestContextService.runIsolated(
        { organization_id, store_id, is_super_admin: false, is_owner: false },
        fn,
      );

    /**
     * Cliente con alcance como `StorePrismaService` en producción: el filtro de
     * `late_withholdings` se arma con el contexto vigente cuando la consulta SE
     * EJECUTA (también `updateMany`), y `$transaction` entrega ese mismo
     * cliente con alcance como `tx` (override de `store-prisma.service.ts`).
     * `withoutScope()` es el cliente sin filtro.
     *
     * Como `PrismaPromise`, cada operación devuelve un thenable perezoso: no
     * corre al llamarla sino cuando alguien hace `await` (`.then`). Así, un
     * `await` hecho fuera de un contexto hijo ve el contexto de fuera, igual
     * que la extensión de alcance de Prisma 7 (revisión ronda 3, P1-1/P2-1).
     */
    const lazy = <T>(run: () => Promise<T>): PromiseLike<T> => ({
      then: (onfulfilled, onrejected) => run().then(onfulfilled, onrejected),
    });
    const buildScopedClient = () => {
      const withScope = (where: Record<string, unknown> | undefined) => {
        const ctx = RequestContextService.getContext();
        return {
          AND: [
            where ?? {},
            { organization_id: ctx?.organization_id },
            storeVisibilityWhere('late_withholdings', {
              fiscal_scope: 'ORGANIZATION',
              store_id: ctx?.store_id,
            }),
          ],
        };
      };
      const late = db.client.late_withholdings;
      const scoped: Record<string, any> = {
        ...db.client,
        late_withholdings: {
          ...late,
          findFirst: (args: any) =>
            lazy(() => late.findFirst({ ...args, where: withScope(args?.where) })),
          findMany: (args: any) =>
            lazy(() => late.findMany({ ...args, where: withScope(args?.where) })),
          updateMany: (args: any) =>
            lazy(() =>
              late.updateMany({ ...args, where: withScope(args?.where) }),
            ),
        },
        withoutScope: () => db.client,
      };
      scoped.$transaction = async (cb: (tx: unknown) => unknown) => cb(scoped);
      return scoped;
    };

    let scopedClient: ReturnType<typeof buildScopedClient>;
    let scoped: LateWithholdingService;
    /** Alcance fiscal de la organización (`FiscalScopeService`). */
    let fiscalScope: { getFiscalScope: jest.Mock };

    const seedFor = (store_id: number, purchase_order_id: number) =>
      service.registerPending({
        organization_id: ORG,
        store_id,
        purchase_order_id,
        supplier_id: SUPPLIER,
        invoice_id: purchase_order_id,
        year: 2027,
        base_amount: 1_000_000,
        iva_amount: 190_000,
      });

    beforeEach(async () => {
      scopedClient = buildScopedClient();
      fiscalScope = {
        getFiscalScope: jest.fn().mockResolvedValue('ORGANIZATION'),
      };
      scoped = new LateWithholdingService(
        scopedClient as any,
        flow,
        audit as any,
        events as any,
        fiscalScope as any,
      );
      await seedFor(STORE_A, 100); // id 1
      await seedFor(STORE_B, 200); // id 2
      db.payments.push({ purchase_order_id: 100, amount: 1_190_000 });
      db.payments.push({ purchase_order_id: 200, amount: 500_000 });
    });

    afterEach(() => jest.restoreAllMocks());

    it('con dos tiendas y una retención tardía en cada una, cada tienda ve solo la suya', async () => {
      const fromA = await asStore(STORE_A, () => scoped.list({}));
      const fromB = await asStore(STORE_B, () => scoped.list({}));

      expect(fromA).toHaveLength(1);
      expect(fromA[0]).toMatchObject({
        id: 1,
        store_id: STORE_A,
        purchase_order_number: 'OC-100',
      });
      expect(fromB).toHaveLength(1);
      expect(fromB[0]).toMatchObject({
        id: 2,
        store_id: STORE_B,
        purchase_order_number: 'OC-200',
      });
      // Pedirla por la compra de la otra tienda tampoco la trae.
      expect(
        await asStore(STORE_A, () => scoped.list({ purchase_order_id: 200 })),
      ).toEqual([]);
    });

    it.each([
      ['not_applicable', 'No aplica'],
      ['absorb', undefined],
      ['defer', undefined],
    ] as const)(
      'resolver la de otra tienda («%s») devuelve error de permiso y no la toca',
      async (action, note) => {
        const error = await asStore(STORE_A, () =>
          scoped.resolve(2, action, note),
        ).catch((e) => e);

        expect(error).toBeInstanceOf(VendixHttpException);
        expect(error).toMatchObject({ errorCode: 'WHT_LATE_OTHER_STORE' });
        expect(error.getStatus()).toBe(403);
        expect(db.lates[1]).toMatchObject({
          status: 'pending',
          resolution_note: null,
          resolved_at: null,
        });
        expect(db.calculations).toHaveLength(0);
        expect(audit.logCustom).not.toHaveBeenCalled();
        expect(events.emit).not.toHaveBeenCalled();
      },
    );

    it('la tienda dueña sí resuelve la suya', async () => {
      const row = await asStore(STORE_A, () =>
        scoped.resolve(1, 'not_applicable', 'Autorretenedor'),
      );

      expect(row).toMatchObject({
        id: 1,
        store_id: STORE_A,
        status: 'not_applicable',
      });
      expect(db.lates[1].status).toBe('pending');
    });

    it('una retención que no existe en la organización sigue siendo «no encontrada»', async () => {
      await expect(
        asStore(STORE_A, () => scoped.resolve(999, 'not_applicable', 'x')),
      ).rejects.toMatchObject({ errorCode: 'WHT_LATE_NOT_FOUND' });

      // La de otra organización tampoco se delata como «de otra tienda».
      await expect(
        asStore(STORE_A, () => scoped.resolve(2, 'not_applicable', 'x'), 2),
      ).rejects.toMatchObject({ errorCode: 'WHT_LATE_NOT_FOUND' });
    });

    describe('pago: de qué tiendas se descuenta la aplazada según el alcance fiscal', () => {
      const STORE_A_PURCHASE = 300;

      /** Pago de una compra, dentro del `$transaction` con alcance de la tienda. */
      const payFrom = (
        store_id: number,
        purchase_order_id: number,
        payment_id: number,
      ) =>
        asStore(store_id, () =>
          scopedClient.$transaction((tx: unknown) =>
            scoped.applyOnPaymentInTx(tx as any, {
              organization_id: ORG,
              purchase_order_id,
              supplier_id: SUPPLIER,
              payment_id,
              payment_amount: 300_000,
            }),
          ),
        ) as Promise<
          Awaited<ReturnType<LateWithholdingService['applyOnPaymentInTx']>>
        >;

      beforeEach(async () => {
        db.orders.set(STORE_A_PURCHASE, {
          total_amount: 300_000,
          order_number: 'OC-300',
        });
        // La compra de B ya está pagada: el contador la aplaza desde B.
        await asStore(STORE_B, () => scoped.resolve(2, 'defer'));
        expect(db.lates[1].status).toBe('deferred');
      });

      it('NIT de organización: el pago de la tienda A al mismo proveedor descuenta la aplazada de la tienda B, una sola vez', async () => {
        // `invoices` solo se lee desde su propia tienda, como en producción.
        const invoice_stores: unknown[] = [];
        db.client.invoices.findFirst.mockImplementation(async () => {
          const store_id = RequestContextService.getContext()?.store_id;
          invoice_stores.push(store_id);
          return store_id === STORE_B
            ? { issue_date: new Date('2027-01-01T04:30:00Z') }
            : null;
        });
        const deduction = await payFrom(STORE_A, STORE_A_PURCHASE, 901);

        expect(deduction).toMatchObject({
          withholding_amount: 25_000,
          late_withholding_ids: [2],
        });
        expect(db.lates[1]).toMatchObject({
          status: 'applied',
          withholding_amount: 25_000,
          applied_payment_id: 901,
        });
        // Queda registrada en la compra de B, con la tienda de B.
        expect(db.calculations).toEqual([
          expect.objectContaining({
            purchase_order_id: 200,
            store_id: STORE_B,
            role: 'practiced',
          }),
        ]);
        // Con la fecha del documento de B, que la tienda A no puede ver.
        expect(invoice_stores).toEqual([STORE_B]);
        expect(resolvePracticed).toHaveBeenCalledWith(
          expect.objectContaining({ on_date: '2026-12-31' }),
        );
        // La pendiente de OTRA compra (la 100) no la toma este pago.
        expect(db.lates[0].status).toBe('pending');

        // Un segundo pago (de cualquier tienda) ya no la vuelve a descontar.
        expect(await payFrom(STORE_B, 200, 902)).toMatchObject({
          withholding_amount: 0,
          late_withholding_ids: [],
        });
        expect(db.calculations).toHaveLength(1);
      });

      it('solo esa búsqueda va a nivel de organización: el cálculo corre en la tienda del pago y A sigue sin ver la de B', async () => {
        const stores_seen: Array<number | undefined> = [];
        resolvePracticed.mockImplementation(async () => {
          stores_seen.push(RequestContextService.getStoreId());
          return {
            lines: [LINE],
            uvt_value_used: 49_799,
            counterparty_type: 'juridica',
          };
        });

        await payFrom(STORE_A, STORE_A_PURCHASE, 901);

        expect(stores_seen).toEqual([STORE_A]);
        const fromA = await asStore(STORE_A, () =>
          scoped.list({ include_resolved: true }),
        );
        expect(fromA.map((row) => row.id)).toEqual([1]);
      });

      describe('NIT por tienda (fiscal_scope STORE): «cada NIT practica sus retenciones»', () => {
        const STORE_B_PURCHASE = 400;

        beforeEach(() => {
          fiscalScope.getFiscalScope.mockResolvedValue('STORE');
          db.orders.set(STORE_B_PURCHASE, {
            total_amount: 300_000,
            order_number: 'OC-400',
            store_id: STORE_B,
          });
        });

        it('el pago de la tienda A NO descuenta la aplazada de la tienda B: sale completo y la de B sigue aplazada', async () => {
          const deduction = await payFrom(STORE_A, STORE_A_PURCHASE, 901);

          expect(fiscalScope.getFiscalScope).toHaveBeenCalledWith(ORG);
          expect(deduction).toMatchObject({
            withholding_amount: 0,
            late_withholding_ids: [],
          });
          expect(db.lates[1]).toMatchObject({
            status: 'deferred',
            withholding_amount: null,
            applied_payment_id: null,
          });
          expect(db.calculations).toHaveLength(0);
        });

        it('el siguiente pago de la MISMA tienda B al proveedor sí la descuenta', async () => {
          await payFrom(STORE_A, STORE_A_PURCHASE, 901);
          const deduction = await payFrom(STORE_B, STORE_B_PURCHASE, 902);

          expect(deduction).toMatchObject({
            withholding_amount: 25_000,
            late_withholding_ids: [2],
          });
          expect(db.lates[1]).toMatchObject({
            status: 'applied',
            applied_payment_id: 902,
          });
          expect(db.calculations).toEqual([
            expect.objectContaining({ purchase_order_id: 200, store_id: STORE_B }),
          ]);
        });

        it('pagando desde la organización (sin tienda), cuenta la tienda de la bodega de la compra', async () => {
          const asOrganization = <T>(fn: () => Promise<T>) =>
            RequestContextService.runIsolated(
              { organization_id: ORG, is_super_admin: false, is_owner: false },
              fn,
            );
          const payFromOrg = (purchase_order_id: number, payment_id: number) =>
            asOrganization(() =>
              scopedClient.$transaction((tx: unknown) =>
                scoped.applyOnPaymentInTx(tx as any, {
                  organization_id: ORG,
                  purchase_order_id,
                  supplier_id: SUPPLIER,
                  payment_id,
                  payment_amount: 300_000,
                }),
              ),
            ) as Promise<
              Awaited<ReturnType<LateWithholdingService['applyOnPaymentInTx']>>
            >;

          // La compra 300 es de una bodega central (sin tienda): con NIT por
          // tienda no se sabe quién paga, así que no toca la aplazada (sigue
          // aplazada, no se pierde).
          expect(await payFromOrg(STORE_A_PURCHASE, 901)).toMatchObject({
            late_withholding_ids: [],
          });
          expect(db.lates[1].status).toBe('deferred');

          // La compra 400 es de B: ese pago sí la descuenta.
          expect(await payFromOrg(STORE_B_PURCHASE, 902)).toMatchObject({
            withholding_amount: 25_000,
            late_withholding_ids: [2],
          });
        });

        it('la pendiente de la compra que se paga se descuenta siempre', async () => {
          db.payments.length = 0; // la compra 100 (de A) vuelve a tener saldo
          const deduction = await payFrom(STORE_A, 100, 903);

          expect(deduction.late_withholding_ids).toEqual([1]);
          expect(db.lates[0].status).toBe('applied');
          expect(db.lates[1].status).toBe('deferred');
        });
      });
    });

    it('registrar la pendiente desde el contexto de otra tienda no la duplica', async () => {
      const create = db.client.late_withholdings.create;
      create.mockClear(); // el sembrado del beforeEach ya la usó

      await asStore(STORE_B, () =>
        scoped.registerPending({
          organization_id: ORG,
          store_id: STORE_A,
          purchase_order_id: 100,
          supplier_id: SUPPLIER,
          year: 2027,
          base_amount: 1_000_000,
        }),
      );

      expect(create).not.toHaveBeenCalled();
      expect(db.lates).toHaveLength(2);
    });
  });
});
