import { readFileSync } from 'fs';
import { join } from 'path';
import { Pool } from 'pg';
import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../../testing/destructive-e2e.guard';
import { assertOrderNotInvoiceLocked } from '../../orders/utils/invoice-lock.util';
import { InvoiceNumberGenerator } from '../utils/invoice-number-generator';
import { InvoiceFlowService } from './invoice-flow.service';

/**
 * QUI-1261 — como cajero, quiero validar la factura de una orden sin que se
 * quede pegada, y que nunca salga con un producto reembolsado.
 *
 * Lo que una base simulada no demuestra: validar, numerar y reembolsar usan
 * conexiones distintas, y el trigger `financial_invoice_source_guard` bloquea
 * la orden en cada escritura de `invoices`. Con el número guardado por otra
 * conexión mientras la validación tiene el candado, todo se detiene 30 s y
 * falla. El esquema de CI sale de `migrate diff`, que no trae triggers: se
 * instala aquí desde su migración.
 */
const TRIGGER_MIGRATION = join(
  __dirname,
  '../../../../../prisma/migrations/20260920063000_order_financial_splits/migration.sql',
);

describeDestructiveE2E('Validar la factura de una orden contra Postgres real (QUI-1261)', () => {
  jest.setTimeout(60_000);
  const prisma = new StorePrismaService();
  const db = prisma.withoutScope();
  const run = Date.now();
  const vault = { reveal: (row: any) => row?.technical_key ?? null };
  let organizationId: number;
  let storeId: number;
  let entityId: number;
  let resolutionId: number;
  let sequence = 0;

  /** Las puertas que no son de este ticket tienen sus propios specs. */
  const buildService = () => {
    const generator = new InvoiceNumberGenerator(prisma, {} as any, vault as any);
    const service = new InvoiceFlowService(
      prisma,
      {} as any,
      { emit: jest.fn() } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { validate: () => ({ emittable: true, blockers: [], warnings: [] }) } as any,
      {} as any,
      vault as any,
      generator,
      {} as any,
    );
    for (const gate of ['assertOrderPaidForEmission', 'assertFiscalPeriodOpen']) {
      jest.spyOn(service as any, gate).mockResolvedValue(undefined);
    }
    for (const gate of ['assertDraftArithmeticClosable', 'assertNoZeroValueLines']) {
      jest.spyOn(service as any, gate).mockReturnValue(undefined);
    }
    jest.spyOn(service as any, 'buildAcquirerIdentityInput').mockReturnValue({});
    // Como la de verdad, lee la clave técnica a través de la factura guardada.
    const fiscal = jest
      .spyOn(service as any, 'assertFiscalDocumentEmittable')
      .mockImplementation(async (invoice: any) => {
        const key = await (service as any).revealResolutionTechnicalKey(invoice.id);
        if (!key) throw new Error('CLAVE_TECNICA_NO_VISIBLE');
      });
    return { service, generator, fiscal };
  };

  const asStore = <T>(fn: () => Promise<T>): Promise<T> =>
    RequestContextService.runIsolated(
      {
        store_id: storeId,
        organization_id: organizationId,
        is_super_admin: false,
        is_owner: true,
        permissions: [],
      } as never,
      fn,
    );

  /** Orden con 2 camisas y 1 gorra, y su factura en borrador sin número. */
  async function createDraft() {
    sequence += 1;
    const order = await db.orders.create({
      data: {
        store_id: storeId,
        order_number: `IT-${run}-${sequence}`,
        subtotal_amount: 300,
        grand_total: 300,
      },
    });
    const shirt = await db.order_items.create({
      data: { order_id: order.id, product_name: 'Camisa', quantity: 2, unit_price: 100, total_price: 200 },
    });
    const cap = await db.order_items.create({
      data: { order_id: order.id, product_name: 'Gorra', quantity: 1, unit_price: 100, total_price: 100 },
    });
    const invoice = await db.invoices.create({
      data: {
        organization_id: organizationId,
        store_id: storeId,
        accounting_entity_id: entityId,
        order_id: order.id,
        invoice_type: 'sales_invoice',
        fiscal_document_type: 'sales_invoice',
        status: 'draft',
        issue_date: new Date(),
        invoice_items: {
          create: [
            { description: 'Camisa', quantity: 2, unit_price: 100, total_amount: 200 },
            { description: 'Gorra', quantity: 1, unit_price: 100, total_amount: 100 },
          ],
        },
      },
    });
    return { orderId: order.id, shirtId: shirt.id, capId: cap.id, invoiceId: invoice.id };
  }

  /** Candado, guarda real y baja de la línea, en el orden de `RefundFlowService`. */
  const refundCap = (draft: { orderId: number; capId: number }) =>
    db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM orders WHERE id = ${draft.orderId} FOR UPDATE`;
        await assertOrderNotInvoiceLocked(tx as never, draft.orderId);
        await tx.refunds.create({
          data: {
            order_id: draft.orderId,
            amount: 100,
            state: 'completed',
            refund_items: { create: [{ order_item_id: draft.capId, quantity: 1 }] },
          },
        });
        await tx.order_items.update({
          where: { id: draft.capId },
          data: { cancelled_at: new Date() },
        });
      },
      { maxWait: 10_000, timeout: 20_000 },
    );

  const readInvoice = (id: number) =>
    db.invoices.findUniqueOrThrow({
      where: { id },
      select: { status: true, invoice_number: true },
    });
  const cursor = async () =>
    (await db.invoice_resolutions.findUniqueOrThrow({ where: { id: resolutionId } }))
      .current_number;
  const freeNumbers = () =>
    db.invoice_number_recycles.count({
      where: { resolution_id: resolutionId, status: 'available' },
    });

  beforeAll(async () => {
    assertDisposableDatabase();
    const sql = readFileSync(TRIGGER_MIGRATION, 'utf8');
    const start = sql.indexOf('CREATE OR REPLACE FUNCTION enforce_financial_invoice_source()');
    const end_mark = 'EXECUTE FUNCTION enforce_financial_invoice_source();';
    const end = sql.indexOf(end_mark, start);
    if (start < 0 || end < 0) throw new Error('No se encontró el trigger en la migración');
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    await pool.query(sql.slice(start, end + end_mark.length));
    await pool.end();

    const org = await db.organizations.create({
      data: { name: `Fac ${run}`, slug: `fac-${run}`, email: `fac-${run}@example.com` },
    });
    organizationId = org.id;
    const store = await db.stores.create({
      data: { name: `Fac ${run}`, slug: `fac-${run}`, organization_id: org.id },
    });
    storeId = store.id;
    const entity = await db.accounting_entities.create({
      data: {
        organization_id: org.id,
        store_id: store.id,
        scope: 'STORE',
        fiscal_scope: 'STORE',
        name: `Fac ${run}`,
      },
    });
    entityId = entity.id;
    const resolution = await db.invoice_resolutions.create({
      data: {
        organization_id: org.id,
        store_id: store.id,
        accounting_entity_id: entity.id,
        document_type: 'sales_invoice',
        resolution_number: '18760000001',
        resolution_date: new Date('2026-01-01'),
        prefix: 'IT',
        range_from: 1,
        range_to: 1000,
        valid_from: new Date('2020-01-01'),
        valid_to: new Date('2099-01-01'),
        technical_key: 'a'.repeat(64),
      },
    });
    resolutionId = resolution.id;
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('el trigger está instalado: escribir la factura por otra conexión espera a la orden', async () => {
    const draft = await createDraft();
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM orders WHERE id = ${draft.orderId} FOR UPDATE`;
      await expect(
        db.$transaction(async (other) => {
          await other.$executeRaw`SET LOCAL lock_timeout = '300ms'`;
          await other.invoices.update({ where: { id: draft.invoiceId }, data: { notes: 'x' } });
        }),
      ).rejects.toThrow();
    });
  });

  it('numera y valida sin esperarse a sí misma', async () => {
    const { service } = buildService();
    const draft = await createDraft();
    const before = await cursor();
    const started = Date.now();
    await asStore(() => service.validate(draft.invoiceId));
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(await readInvoice(draft.invoiceId)).toEqual({
      status: 'validated',
      invoice_number: `IT${before + 1}`,
    });
  });

  it('dos validaciones a la vez gastan un solo número', async () => {
    const { service } = buildService();
    const draft = await createDraft();
    const before = await cursor();
    const results = await Promise.allSettled([
      asStore(() => service.validate(draft.invoiceId)),
      asStore(() => service.validate(draft.invoiceId)),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await cursor()).toBe(before + 1);
    expect((await readInvoice(draft.invoiceId)).status).toBe('validated');
  });

  it('si la prevalidación fiscal la frena, conserva el número y el reintento no gasta otro', async () => {
    const { service, fiscal } = buildService();
    const draft = await createDraft();
    const before = await cursor();
    fiscal.mockRejectedValueOnce(new Error('FAU14'));
    await expect(asStore(() => service.validate(draft.invoiceId))).rejects.toThrow('FAU14');
    expect(await readInvoice(draft.invoiceId)).toEqual({
      status: 'draft',
      invoice_number: `IT${before + 1}`,
    });
    await asStore(() => service.validate(draft.invoiceId));
    expect(await cursor()).toBe(before + 1);
  });

  it('si el borrador no se guarda después de numerar, el número vuelve a la bolsa y se reutiliza', async () => {
    const { service, generator } = buildService();
    const draft = await createDraft();
    const generate = generator.generateNextNumber.bind(generator) as any;
    // El número queda confirmado, pero el que se intenta guardar no cabe.
    let real = '';
    jest.spyOn(generator, 'generateNextNumber').mockImplementationOnce(async (options: any) => {
      const assigned = await generate(options);
      real = assigned.invoice_number;
      let reads = 0;
      return Object.defineProperty({ ...assigned }, 'invoice_number', {
        get: () => (reads++ === 0 ? 'X'.repeat(500) : real),
      });
    });
    await expect(asStore(() => service.validate(draft.invoiceId))).rejects.toThrow();
    expect(await readInvoice(draft.invoiceId)).toEqual({ status: 'draft', invoice_number: null });
    expect(await freeNumbers()).toBe(1);

    const spent = await cursor();
    await asStore(() => service.validate(draft.invoiceId));
    expect(await readInvoice(draft.invoiceId)).toEqual({
      status: 'validated',
      invoice_number: real,
    });
    expect(await cursor()).toBe(spent);
    expect(await freeNumbers()).toBe(0);
  });

  it('un reembolso anterior frena la factura sin gastar número', async () => {
    const { service } = buildService();
    const draft = await createDraft();
    const before = await cursor();
    await refundCap(draft);
    await expect(asStore(() => service.validate(draft.invoiceId))).rejects.toMatchObject({
      errorCode: 'INVOICING_ORDER_REFUNDED_LINES_001',
    });
    expect(await cursor()).toBe(before);
    expect(await readInvoice(draft.invoiceId)).toEqual({ status: 'draft', invoice_number: null });
  });

  it('a la vez con un reembolso, gana uno solo: nunca quedan los dos', async () => {
    const { service } = buildService();
    for (let round = 0; round < 8; round++) {
      const draft = await createDraft();
      const validation = asStore(() => service.validate(draft.invoiceId));
      await new Promise((resolve) => setTimeout(resolve, round * 4));
      const refund = refundCap(draft);
      const [validated, refunded] = await Promise.allSettled([validation, refund]);

      expect([validated.status, refunded.status].sort()).toEqual(['fulfilled', 'rejected']);
      const invoice = await readInvoice(draft.invoiceId);
      const line = await db.order_items.findUniqueOrThrow({ where: { id: draft.capId } });
      expect(invoice.status).toBe(validated.status === 'fulfilled' ? 'validated' : 'draft');
      expect(line.cancelled_at != null).toBe(refunded.status === 'fulfilled');
    }
  });
});
