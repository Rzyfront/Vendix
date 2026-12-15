import { assertOrderNotInvoiceLocked } from '../../orders/utils/invoice-lock.util';
import { InvoiceFlowService } from './invoice-flow.service';

/**
 * QUI-1261 — numerar un borrador contra la orden vigente, y la carrera con el
 * reembolso. `FakeDb` guarda el estado confirmado y da a `SELECT … FOR UPDATE`
 * la semántica que importa: la segunda transacción espera a que la primera
 * termine. El reembolso toma el mismo candado y la MISMA guarda real
 * (`assertOrderNotInvoiceLocked`) que `RefundFlowService`.
 */
class FakeDb {
  invoice: any = {
    id: 100,
    organization_id: 1,
    store_id: 2,
    accounting_entity_id: 77,
    order_id: 9,
    financial_account_id: null,
    invoice_type: 'sales_invoice',
    status: 'draft',
    invoice_number: null,
    issue_date: new Date('2026-12-15T12:00:00Z'),
    invoice_items: [
      { product_id: 1, product_variant_id: null, description: 'Camisa', quantity: 2 },
      { product_id: 2, product_variant_id: null, description: 'Gorra', quantity: 1 },
      { product_id: null, product_variant_id: null, description: 'Envío', quantity: 1 },
    ],
    invoice_taxes: [],
  };
  lines: any[] = [
    this.line({ id: 11, product_id: 1, product_name: 'Camisa', quantity: 2 }),
    this.line({ id: 12, product_id: 2, product_name: 'Gorra', quantity: 1 }),
  ];
  private tail: Promise<void> = Promise.resolve();

  line(data: any) {
    return {
      product_variant_id: null,
      total_price: 1000,
      cancelled_at: null,
      refunds: [],
      ...data,
    };
  }

  readonly invoices = {
    findFirst: jest.fn(async ({ where }: any) => {
      if (where.status?.in && !where.status.in.includes(this.invoice.status)) return null;
      return { ...this.invoice };
    }),
    update: jest.fn(async ({ data }: any) => {
      this.invoice = { ...this.invoice, ...data };
      return { ...this.invoice };
    }),
  };

  async $transaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    let release: () => void = () => undefined;
    const tx = {
      $queryRaw: async (sql: TemplateStringsArray) => {
        expect(sql.join('?')).toMatch(/FROM orders .*FOR UPDATE/);
        const previous = this.tail;
        this.tail = new Promise<void>((resolve) => (release = resolve));
        await previous;
        return [];
      },
      invoices: this.invoices,
      order_items: {
        findMany: async ({ select }: any) =>
          this.lines.map((line) => ({
            ...line,
            refund_items: line.refunds
              .filter(
                (r: any) => !select.refund_items.where.refunds.state.notIn.includes(r.state),
              )
              .map((r: any) => ({ quantity: r.quantity })),
          })),
      },
    };
    try {
      return await fn(tx);
    } finally {
      release();
    }
  }

  /** Lo que hace el reembolso con una línea sin entregar, en su mismo orden. */
  refundUndelivered(line_id: number) {
    return this.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM orders WHERE id = ${9} AND store_id = ${2} FOR UPDATE`;
      await assertOrderNotInvoiceLocked(tx, 9);
      await new Promise((resolve) => setTimeout(resolve, 5));
      const line = this.lines.find((l) => l.id === line_id);
      line.cancelled_at = new Date();
      line.refunds.push({ state: 'processing', quantity: line.quantity });
    });
  }
}

describe('InvoiceFlowService.validate — borrador contra la orden vigente (QUI-1261)', () => {
  const setup = () => {
    const db = new FakeDb();
    const generator = {
      generateNextNumber: jest.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { invoice_number: 'FV-1', resolution_id: 5 };
      }),
    };
    const service = new InvoiceFlowService(
      { invoices: db.invoices, withoutScope: () => db } as any,
      {} as any,
      { emit: jest.fn() } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { validate: () => ({ emittable: true, blockers: [], warnings: [] }) } as any,
      {} as any,
      {} as any,
      generator as any,
      {} as any,
    );
    // Las demás puertas tienen sus propios specs.
    for (const gate of [
      'assertOrderPaidForEmission',
      'assertFiscalPeriodOpen',
      'assertFiscalDocumentEmittable',
    ]) {
      jest.spyOn(service as any, gate).mockResolvedValue(undefined);
    }
    for (const gate of ['assertDraftArithmeticClosable', 'assertNoZeroValueLines']) {
      jest.spyOn(service as any, gate).mockReturnValue(undefined);
    }
    jest.spyOn(service as any, 'buildAcquirerIdentityInput').mockReturnValue({});
    return { db, service, generator };
  };

  const REFUSED = { errorCode: 'INVOICING_ORDER_REFUNDED_LINES_001' };

  const expectRefused = async (ctx: ReturnType<typeof setup>) => {
    await expect(ctx.service.validate(100)).rejects.toMatchObject(REFUSED);
    expect(ctx.generator.generateNextNumber).not.toHaveBeenCalled();
    expect(ctx.db.invoice).toMatchObject({ status: 'draft', invoice_number: null });
  };

  it('sin reembolsos se numera y se valida como hoy', async () => {
    const { db, service, generator } = setup();
    await expect(service.validate(100)).resolves.toMatchObject({ status: 'validated' });
    expect(generator.generateNextNumber).toHaveBeenCalledTimes(1);
    expect(db.invoice.invoice_number).toBe('FV-1');
  });

  it('un borrador editado a mano en una orden sin reembolsos no se juzga', async () => {
    const { db, service } = setup();
    db.invoice.invoice_items[0].quantity = 5;
    await expect(service.validate(100)).resolves.toMatchObject({ status: 'validated' });
  });

  it('ítem cancelado por reembolso antes de entregar: rechaza sin gastar número', async () => {
    const ctx = setup();
    await ctx.db.refundUndelivered(12);
    await expectRefused(ctx);
  });

  it('ítem entregado y reembolsado en parte: rechaza e informa cantidades', async () => {
    const ctx = setup();
    ctx.db.lines[0].refunds.push({ state: 'completed', quantity: 1 });
    await expectRefused(ctx);
    const error: any = await ctx.service.validate(100).catch((e) => e);
    expect(JSON.stringify(error.getResponse())).toContain(
      '{"description":"Camisa","draft_quantity":2,"order_quantity":1}',
    );
  });

  it('el borrador corregido a lo que queda en la orden sí se numera', async () => {
    const { db, service } = setup();
    db.lines[0].refunds.push({ state: 'completed', quantity: 1 });
    db.invoice.invoice_items[0].quantity = 1;
    await expect(service.validate(100)).resolves.toMatchObject({ status: 'validated' });
  });

  it.each(['failed', 'cancelled'])('un reembolso %s no cuenta', async (state) => {
    const { db, service } = setup();
    db.lines[0].refunds.push({ state, quantity: 2 });
    await expect(service.validate(100)).resolves.toMatchObject({ status: 'validated' });
  });

  it('producto sin ficha: se reconoce por su nombre', async () => {
    const ctx = setup();
    ctx.db.lines.push(
      ctx.db.line({ id: 13, product_id: null, product_name: 'Arreglo', quantity: 1, cancelled_at: new Date() }),
    );
    ctx.db.invoice.invoice_items.push({ product_id: null, description: 'Arreglo', quantity: 1 });
    await expectRefused(ctx);
  });

  it('una línea en $0 del mismo producto no tapa la pagada que se reembolsó', async () => {
    const ctx = setup();
    ctx.db.lines.push(ctx.db.line({ id: 13, product_id: 2, product_name: 'Gorra', quantity: 1, total_price: 0 }));
    await ctx.db.refundUndelivered(12);
    await expectRefused(ctx);
  });

  it('una cuenta dividida no se compara con las líneas de la orden', async () => {
    const { db, service } = setup();
    db.lines[0].refunds.push({ state: 'completed', quantity: 1 });
    db.invoice.financial_account_id = 3;
    await expect(service.validate(100)).resolves.toMatchObject({ status: 'validated' });
  });

  it('a la vez, llega primero la validación: factura completa y el reembolso se rechaza', async () => {
    const { db, service } = setup();
    const validation = service.validate(100);
    // La validación ya tiene el candado y está pidiendo el número.
    await new Promise((resolve) => setTimeout(resolve, 2));
    const refund = db.refundUndelivered(12);
    const [validated, refunded] = await Promise.allSettled([validation, refund]);

    expect(validated.status).toBe('fulfilled');
    expect(refunded).toMatchObject({
      status: 'rejected',
      reason: { errorCode: 'ORD_INVOICED_LOCKED_001' },
    });
    expect(db.invoice.status).toBe('validated');
    expect(db.lines[1].cancelled_at).toBeNull();
  });

  it('a la vez, llega primero el reembolso: se cancela el ítem y no se gasta número', async () => {
    const ctx = setup();
    const refund = ctx.db.refundUndelivered(12);
    const validation = ctx.service.validate(100);
    const [refunded, validated] = await Promise.allSettled([refund, validation]);

    expect(refunded.status).toBe('fulfilled');
    expect(validated).toMatchObject({ status: 'rejected', reason: REFUSED });
    expect(ctx.generator.generateNextNumber).not.toHaveBeenCalled();
    expect(ctx.db.invoice).toMatchObject({ status: 'draft', invoice_number: null });
  });

  it('dos validaciones a la vez gastan un solo número', async () => {
    const { service, generator } = setup();
    const results = await Promise.allSettled([service.validate(100), service.validate(100)]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(generator.generateNextNumber).toHaveBeenCalledTimes(1);
  });
});
