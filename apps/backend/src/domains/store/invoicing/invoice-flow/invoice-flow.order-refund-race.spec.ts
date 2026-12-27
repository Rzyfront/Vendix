import { assertOrderNotInvoiceLocked } from '../../orders/utils/invoice-lock.util';
import { InvoiceFlowService } from './invoice-flow.service';

/**
 * QUI-1261 — numerar un borrador contra la orden vigente, y la carrera con el
 * reembolso. `FakeDb` guarda el estado confirmado y da a `SELECT … FOR UPDATE`
 * la semántica que importa: la segunda transacción espera a que la primera
 * termine. El reembolso toma el mismo candado y la MISMA guarda real
 * (`assertOrderNotInvoiceLocked`) que `RefundFlowService`.
 *
 * El trigger `financial_invoice_source_guard` vuelve a bloquear la orden en cada
 * escritura de `invoices`: por fuera de la transacción que tiene el candado, esa
 * escritura se esperaría a sí misma para siempre. Aquí falla de inmediato. El
 * trigger de verdad se prueba en `invoice-order-lock.postgres.integration.spec.ts`.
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

  private lock_holder: object | null = null;
  /** `invoices` visto desde `tx`, o desde otra conexión si no se pasa. */
  private invoicesFrom(tx: { pending: any } | null) {
    return {
      findFirst: jest.fn(async ({ where }: any) => {
        const row = { ...this.invoice, ...tx?.pending };
        if (where.status?.in && !where.status.in.includes(row.status)) return null;
        return row;
      }),
      update: jest.fn(async ({ data }: any) => {
        if (this.lock_holder && this.lock_holder !== tx) {
          throw new Error('DEADLOCK: invoices escrita por otra conexión con la orden bloqueada');
        }
        if (tx) tx.pending = { ...tx.pending, ...data };
        else this.invoice = { ...this.invoice, ...data };
        return { ...this.invoice, ...tx?.pending };
      }),
    };
  }

  readonly invoices = this.invoicesFrom(null);
  failCommit: Error | null = null;

  async $transaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    let release: () => void = () => undefined;
    const own = { pending: {} as any };
    const tx = {
      $queryRaw: async (sql: TemplateStringsArray) => {
        expect(sql.join('?')).toMatch(/FROM orders .*FOR UPDATE/);
        const previous = this.tail;
        this.tail = new Promise<void>((resolve) => (release = resolve));
        await previous;
        this.lock_holder = own;
        return [];
      },
      invoices: this.invoicesFrom(own),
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
    let result: T;
    try {
      result = await fn(tx);
      if (this.failCommit) throw this.failCommit;
      this.invoice = { ...this.invoice, ...own.pending };
    } finally {
      if (this.lock_holder === own) this.lock_holder = null;
      release();
    }
    return result;
  }

  assertOrderFree() {
    expect(this.lock_holder).toBeNull();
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
        return { invoice_number: 'FV-1', resolution_id: 5, recycle_id: 8 };
      }),
      // Como el de verdad, escribe por su propia conexión.
      releaseAfterFailedCreation: jest.fn(async () => db.assertOrderFree()),
      linkRecycled: jest.fn(),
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

  // QUI-1451 — la numeración pasó a la organización con el cambio de modo.
  describe('borrador anterior al paso al modo de la organización', () => {
    const migrated = (
      ctx: ReturnType<typeof setup>,
      organization_nit = '900111222',
      collected_in: number | null = null,
    ) => {
      const entities = [
        { id: 77, organization_id: 1, store_id: 2, fiscal_scope: 'STORE', tax_id: '900111222' },
        { id: 20, organization_id: 1, store_id: null, fiscal_scope: 'ORGANIZATION', tax_id: organization_nit },
      ];
      Object.assign(ctx.db, {
        payments: { findMany: async () => [{ id: 3 }] },
        lodging_folios: { findFirst: async () => null },
        accounting_entries: {
          findFirst: async () => collected_in && { accounting_entity_id: collected_in },
        },
        organizations: { findUnique: async () => ({ fiscal_scope: 'ORGANIZATION' }) },
        accounting_entities: {
          findUnique: async ({ where }: any) => entities.find((e) => e.id === where.id),
          findFirst: async ({ where }: any) =>
            entities.find((e) => (where.id ? e.id === where.id : e.store_id === null)),
          findMany: async () => entities,
        },
      });
      ctx.db.invoice.resolution = { accounting_entity_id: 20 };
      return ctx;
    };

    it('al validarse queda en la entidad que declara', async () => {
      const { db, service } = migrated(setup());
      await service.validate(100);
      expect(db.invoice).toMatchObject({ status: 'validated', accounting_entity_id: 20 });
    });

    it('si el pedido ya se cobró, se queda donde ese cobro acreditó la cartera', async () => {
      const { db, service } = migrated(setup(), undefined, 77);
      await service.validate(100);
      expect(db.invoice).toMatchObject({ status: 'validated', accounting_entity_id: 77 });
    });

    it('con otro NIT no se mueve', async () => {
      const { db, service } = migrated(setup(), '800333444');
      await service.validate(100);
      expect(db.invoice).toMatchObject({ status: 'validated', accounting_entity_id: 77 });
    });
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

  describe('línea de factura sin variante (P3-2)', () => {
    const withVariants = (draft_quantity: number) => {
      const ctx = setup();
      ctx.db.lines = [
        ctx.db.line({ id: 11, product_id: 1, product_variant_id: 71, product_name: 'Camisa', quantity: 2 }),
        ctx.db.line({ id: 12, product_id: 1, product_variant_id: 72, product_name: 'Camisa', quantity: 1, refunds: [{ state: 'completed', quantity: 1 }] }),
      ];
      ctx.db.invoice.invoice_items = [
        { product_id: 1, product_variant_id: null, description: 'Camisa', quantity: draft_quantity },
      ];
      return ctx;
    };
    it('se compara el producto completo: la variante reembolsada no pasa', async () => {
      await expectRefused(withVariants(3));
    });
    it('con lo que queda del producto, se numera', async () => {
      await expect(withVariants(2).service.validate(100)).resolves.toMatchObject({ status: 'validated' });
    });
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
    // El reembolso llega con la segunda pasada en marcha: ya tiene el candado.
    let refund: Promise<void> = Promise.resolve();
    const gate = (service as any).assertFiscalDocumentEmittable as jest.Mock;
    gate.mockImplementationOnce(async () => {
      refund = db.refundUndelivered(12);
      refund.catch(() => undefined);
    });
    const validation = service.validate(100);
    await validation;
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

  it('el doble de la base rechaza escribir la factura por fuera con la orden bloqueada', async () => {
    const { db } = setup();
    await expect(
      db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM orders WHERE id = ${9} FOR UPDATE`;
        return db.invoices.update({ data: { invoice_number: 'X' } });
      }),
    ).rejects.toThrow('DEADLOCK');
  });

  it('si el borrador no se guarda después de numerar, el número se devuelve', async () => {
    const { db, service, generator } = setup();
    db.failCommit = new Error('P2028');
    await expect(service.validate(100)).rejects.toThrow('P2028');
    expect(db.invoice).toMatchObject({ status: 'draft', invoice_number: null });
    expect(generator.releaseAfterFailedCreation).toHaveBeenCalledWith(
      expect.objectContaining({ invoice_number: 'FV-1' }),
      { organization_id: 1, accounting_entity_id: 77, store_id: 2, document_type: 'sales_invoice' },
    );
    expect(generator.linkRecycled).not.toHaveBeenCalled();
  });

  it('si la prevalidación fiscal lo frena, el borrador conserva su número y el reintento no gasta otro', async () => {
    const { db, service, generator } = setup();
    const gate = (service as any).assertFiscalDocumentEmittable as jest.Mock;
    gate.mockRejectedValueOnce(new Error('FAU14'));
    await expect(service.validate(100)).rejects.toThrow('FAU14');
    expect(db.invoice).toMatchObject({ status: 'draft', invoice_number: 'FV-1' });
    expect(generator.releaseAfterFailedCreation).not.toHaveBeenCalled();

    await expect(service.validate(100)).resolves.toMatchObject({ status: 'validated' });
    expect(generator.generateNextNumber).toHaveBeenCalledTimes(1);
  });

  it('un reembolso que espera mientras se numera entra antes de validar: frena la factura, que conserva su número', async () => {
    const { db, service, generator } = setup();
    const validation = service.validate(100);
    await new Promise((resolve) => setTimeout(resolve, 2));
    const refund = db.refundUndelivered(12);
    const [validated, refunded] = await Promise.allSettled([validation, refund]);

    expect(refunded.status).toBe('fulfilled');
    expect(validated).toMatchObject({ status: 'rejected', reason: REFUSED });
    expect(db.invoice).toMatchObject({ status: 'draft', invoice_number: 'FV-1' });
    expect(generator.releaseAfterFailedCreation).not.toHaveBeenCalled();
  });
});
