import { Prisma } from '@prisma/client';
import { CreditNotesService } from './credit-notes.service';
import type { CreateCreditNoteDto } from './dto/create-credit-note.dto';
import {
  createPrismaMock,
  mockRequestContext,
} from '../../../../testing/prisma-mock';
import { buildInvoice } from '../../../../testing/money-fixtures';
import { InvoiceCalculatorService } from '../services/invoice-calculator.service';
import { recordTriggerEvent } from '../../workflows/engine/workflow-trigger.outbox';
import { enforceApproval, operationIsGoverned } from '../../workflows/gates/approval-gate';

// Flujos P1.3: no flow governs operations in these unit doubles.
jest.mock('../../workflows/gates/approval-gate', () => ({
  ...jest.requireActual('../../workflows/gates/approval-gate'),
  operationIsGoverned: jest.fn(async () => false),
  enforceApproval: jest.fn(),
}));

jest.mock('../../workflows/engine/workflow-trigger.outbox', () => ({
  recordTriggerEvent: jest.fn().mockResolvedValue(false),
}));

/**
 * F-INC6 — pruebas de extremo a extremo de `createNote` (nota crédito), no
 * del kernel puro (`credit-notes.b1-partial-kernel.spec.ts` ya cubre
 * exhaustivamente `derivePartialNoteLinesViaKernel` en aislamiento).
 *
 * Este archivo prueba que el SERVICIO ensambla correctamente lo que el
 * kernel deriva: la cabecera en `Prisma.Decimal` sin fuga de float (P0), la
 * copia verbatim de una nota TOTAL (incluido un descuento a nivel de orden
 * que ninguna línea carga), el snapshot de identidad completo del
 * adquiriente, y —el fix más grande de esta ronda— que
 * `invoice_taxes.invoice_item_id` quede ligado al id REAL de la línea
 * recién creada en la NOTA (no en la factura padre) cuando el documento
 * mezcla ≥2 tributos.
 */
describe('CreditNotesService — createNote extremo a extremo (F-INC6)', () => {
  const money = (v: number | string) => new Prisma.Decimal(v);
  const ENTITY_ID = 3;
  const STORE_ID = 100;
  const NOTE_ID = 9001;

  function setup(parent: Record<string, any>, balanceOverrides: Record<string, any> = {}) {
    mockRequestContext({ store_id: STORE_ID });

    const prisma = createPrismaMock({
      invoices: ['findFirst', 'findMany', 'create'],
      invoice_items: ['createMany', 'findMany'],
      invoice_taxes: ['createMany'],
      dian_document_events: ['findFirst'],
      dispatch_route_stops: ['findMany'],
      products: ['findMany'],
      product_variants: ['findMany'],
      store_settings: ['findFirst'],
      tax_rates: ['findMany'],
    });
    // `resolveNoteTaxTypes` y la fase 2 del create (`invoice_taxes.createMany`)
    // van por `withoutScope()`. Mismo mock, mismos handles.
    (prisma as unknown as { withoutScope: () => unknown }).withoutScope = () =>
      prisma;

    const created: Array<Record<string, any>> = [];
    const created_taxes: Array<Record<string, any>> = [];
    let next_item_id = 1;
    let last_created_data: Record<string, any> | null = null;
    const created_items: Array<Record<string, any>> = [];

    const noteSnapshot = () => ({
      id: NOTE_ID,
      invoice_number: last_created_data?.invoice_number,
      invoice_type: last_created_data?.invoice_type,
      status: last_created_data?.status,
      subtotal_amount: last_created_data?.subtotal_amount,
      discount_amount: last_created_data?.discount_amount,
      tax_amount: last_created_data?.tax_amount,
      total_amount: last_created_data?.total_amount,
      customer_id: last_created_data?.customer_id,
      customer_name: last_created_data?.customer_name,
      customer_tax_id: last_created_data?.customer_tax_id,
      customer_document_type: last_created_data?.customer_document_type,
      customer_verification_digit:
        last_created_data?.customer_verification_digit,
      customer_email: last_created_data?.customer_email,
      customer_phone: last_created_data?.customer_phone,
      customer_tax_regime: last_created_data?.customer_tax_regime,
      customer_fiscal_responsibilities:
        last_created_data?.customer_fiscal_responsibilities,
      invoice_items: created_items,
      invoice_taxes: created_taxes,
    });

    // Distingue la búsqueda de la factura PADRE de la RE-LECTURA de la nota
    // recién creada (segunda fase, tras `invoice_taxes.createMany`).
    prisma.invoices.findFirst.mockImplementation(async ({ where }: any) => {
      if (where?.id === parent.id) return parent;
      if (where?.id === NOTE_ID) return noteSnapshot();
      return null;
    });
    prisma.invoices.findMany.mockResolvedValue([]);
    prisma.store_settings.findFirst.mockResolvedValue(null);
    prisma.tax_rates.findMany.mockResolvedValue([]);
    prisma.dian_document_events.findFirst.mockResolvedValue(null);
    prisma.dispatch_route_stops.findMany.mockResolvedValue([]);
    prisma.products.findMany.mockImplementation(async ({ where }: any) =>
      ((where?.id?.in ?? []) as number[]).map((id) => ({ id })),
    );
    prisma.product_variants.findMany.mockImplementation(
      async ({ where }: any) =>
        ((where?.id?.in ?? []) as number[]).map((id) => ({ id })),
    );

    prisma.invoices.create.mockImplementation(
      async ({ data }: { data: Record<string, any> }) => {
        created.push(data);
        last_created_data = data;
        return noteSnapshot();
      },
    );
    prisma.invoice_items.createMany.mockImplementation(
      async ({ data }: { data: Array<Record<string, any>> }) => {
        created_items.push(...data.map((item) => ({ id: next_item_id++, ...item })));
        return { count: data.length };
      },
    );
    prisma.invoice_items.findMany.mockImplementation(async ({ where }: any) =>
      created_items
        .filter((item) => item.invoice_id === where?.invoice_id)
        .map(({ id, source_invoice_item_id }) => ({ id, source_invoice_item_id })),
    );
    prisma.invoice_taxes.createMany.mockImplementation(
      async ({ data }: { data: Array<Record<string, any>> }) => {
        created_taxes.push(...data);
        return { count: data.length };
      },
    );

    const invoice_number_generator = {
      generateNextNumber: jest.fn(async () => ({
        invoice_number: 'NC1',
        resolution_id: 40,
      })),
    };

    const credit_note_balance = {
      assertCanCreate: jest.fn().mockResolvedValue(undefined),
      remaining: jest.fn().mockResolvedValue(null),
      ...balanceOverrides,
    };
    const emission_gate = { assertAreaActive: jest.fn(async (): Promise<void> => undefined) };
    const service = new CreditNotesService(
      prisma as never,
      invoice_number_generator as never,
      { emit: jest.fn() } as never,
      {
        findFiscalAccountingEntityId: jest.fn(async () => ENTITY_ID),
      } as never,
      emission_gate as never,
      {} as never,
      new InvoiceCalculatorService(),
      credit_note_balance as never,
    );

    return { service, prisma, created, created_items, created_taxes, invoice_number_generator, credit_note_balance, emission_gate };
  }

  const baseParent = (overrides: Record<string, any> = {}) => {
    const invoice = buildInvoice({
      invoice_type: 'sales_invoice',
      invoice_number: 'FV-1',
      status: 'accepted',
      accounting_entity_id: ENTITY_ID,
      currency: 'COP',
      ...overrides,
    });
    return {
      ...invoice,
      invoice_items: (invoice.invoice_items ?? []).map((item: Record<string, any>, index: number) => ({
        ...item,
        id: item.id ?? 900000 + index,
        invoice_id: invoice.id,
        unit_code: 'NIU',
        price_unit_quantity: item.price_unit_quantity ?? 1,
      })),
    };
  };
  const noteLine = (
    source_invoice_item_id: number,
    quantity: number,
    unit_price: number,
    extra: Record<string, unknown> = {},
  ) => ({ source_invoice_item_id, quantity, unit_price, ...extra });

  it.each(['033', '034'])('blocks NC creation before numbering when original has accepted RADIAN event %s', async (event_code) => {
    const parent = baseParent({
      id: 7100,
      total_amount: money(3900),
      invoice_items: [{ id: 900000, description: 'Almuerzo', quantity: money(1), unit_price: money(3900), discount_amount: money(0), tax_amount: money(0), total_amount: money(3900) }],
      invoice_taxes: [],
    });
    const h = setup(parent);
    h.prisma.dian_document_events.findFirst.mockResolvedValue({ id: 90, event_code });

    await expect(h.service.createCreditNote({
      related_invoice_id: 7100, reason: 'Anulación parcial',
      items: [{ source_invoice_item_id: 900000, quantity: 1, unit_price: 100, unit_code: 'NIU' }],
    } as unknown as CreateCreditNoteDto)).rejects.toMatchObject({ errorCode: 'INVOICING_STATUS_002' });

    expect(h.invoice_number_generator.generateNextNumber).not.toHaveBeenCalled();
    expect(h.prisma.invoices.create).not.toHaveBeenCalled();
    expect(h.prisma.dian_document_events.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        invoice_id: 7100, organization_id: parent.organization_id,
        OR: [{ store_id: parent.store_id }, { store_id: null }],
        event_code: { in: ['033', '034'] }, status: 'accepted',
      }),
    }));
  });

  describe('QUI-1370 — reembolsos que la venta ya tenía', () => {
    const PARENT_ID = 7370;
    /** Venta de 10 unidades a $100 más IVA, con un reembolso de `units`. */
    const sale = (units = 2) => {
      const h = setup({
        ...baseParent({
          id: PARENT_ID,
          order_id: 70,
          subtotal_amount: money(1000),
          tax_amount: money(190),
          total_amount: money(1190),
          invoice_items: [{
            id: 1, product_id: 5, product_variant_id: null, description: 'Camisa',
            quantity: money(10), unit_price: money(100), discount_amount: money(0),
            tax_amount: money(190), total_amount: money(1190), is_inclusive: false,
          }],
          invoice_taxes: [{
            invoice_item_id: 1, tax_rate_id: 1, tax_name: 'IVA', tax_rate: money(19),
            taxable_amount: money(1000), tax_amount: money(190), tax_type: 'iva', is_inclusive: false,
          }],
        }),
        order_id: 70,
        financial_account_id: null,
        created_at: null,
      });
      const refunds = [{
        id: 31, state: 'completed', refund_method: 'cash', gateway_response: null,
        amount: money(units * 119), subtotal_refund: money(units * 100), tax_refund: money(units * 19),
        shipping_refund: money(0), created_at: new Date('2026-12-20T15:00:00Z'),
        refund_items: [{
          order_item_id: 11, quantity: units, refund_amount: money(units * 119),
          order_items: { product_id: 5, product_variant_id: null, product_name: 'Camisa' },
        }],
      }];
      const answers = { createMany: jest.fn(async () => ({ count: 1 })) };
      Object.assign(h.prisma, {
        refunds: { findMany: jest.fn(async () => refunds) },
        order_items: { findMany: jest.fn(async () => [
          { id: 11, product_id: 5, product_variant_id: null, product_name: 'Camisa', refund_items: [] },
          { id: 12, product_id: 6, product_variant_id: null, product_name: 'Gorra', refund_items: [] },
        ]) },
        credit_note_refund_answers: answers,
      });
      const create = (quantity: number, refund_answers?: unknown) =>
        h.service.createCreditNote({
          related_invoice_id: PARENT_ID,
          reason: 'Devolución',
          items: [noteLine(1, quantity, 100, { unit_code: 'NIU' })],
          ...(refund_answers === undefined ? {} : { refund_answers }),
        } as unknown as CreateCreditNoteDto);
      return { ...h, refunds, answers, create };
    };

    it('muestra el reembolso con su fecha, valor y productos', async () => {
      expect(await sale().service.getRefundOptions(PARENT_ID)).toEqual([{
        id: 31, created_at: new Date('2026-12-20T15:00:00Z'), amount: '238.00',
        items: [{ product_name: 'Camisa', quantity: 2 }], included_in: null,
      }]);
    });

    it('sin reembolsos no hay nada que preguntar', async () => {
      const h = sale();
      h.refunds.length = 0;
      expect(await h.service.getRefundOptions(PARENT_ID)).toEqual([]);
    });

    it('no pregunta por el que ya tiene su nota ni por el que espera a la pasarela', async () => {
      const linked = sale();
      linked.prisma.invoices.findMany.mockResolvedValue([
        { id: 20, invoice_number: 'NC-20', refund_id: 31, refund_answers: [] },
      ]);
      expect(await linked.service.getRefundOptions(PARENT_ID)).toEqual([]);

      const waiting = sale();
      Object.assign(waiting.refunds[0], { state: 'processing', gateway_response: { awaiting_gateway: true } });
      expect(await waiting.service.getRefundOptions(PARENT_ID)).toEqual([]);
    });

    it('avisa cuando otra nota manual ya lo incluye', async () => {
      const h = sale();
      h.prisma.invoices.findMany.mockResolvedValue([
        { id: 20, invoice_number: 'NC-20', refund_id: null, refund_answers: [{ refund_id: 31 }] },
      ]);
      expect(await h.service.getRefundOptions(PARENT_ID)).toEqual([
        expect.objectContaining({ id: 31, included_in: 'NC-20' }),
      ]);
    });

    it.each([true, false])('guarda la respuesta con la nota (incluye: %s)', async (is_included) => {
      const h = sale();
      const note = await h.create(3, [{ refund_id: 31, is_included }]);
      expect(note.total_amount.toString()).toBe('357');
      expect(h.answers.createMany).toHaveBeenCalledWith({
        data: [{ credit_note_id: NOTE_ID, refund_id: 31, is_included }],
      });
    });

    it('sin respuesta la nota se crea igual que siempre', async () => {
      const h = sale();
      await h.create(3);
      expect(h.answers.createMany).not.toHaveBeenCalled();
      expect(h.created).toHaveLength(1);
    });

    it('«otra devolución» que junto al reembolso pasa de lo vendido no se crea', async () => {
      const h = sale(3);
      await expect(h.create(8, [{ refund_id: 31, is_included: false }])).rejects.toMatchObject({
        errorCode: 'INVOICING_NOTE_REFUND_002',
      });
      expect(h.invoice_number_generator.generateNextNumber).not.toHaveBeenCalled();
      await h.create(7, [{ refund_id: 31, is_included: false }]);
      expect(h.created).toHaveLength(1);
    });

    it('si el reembolso elegido ya no está, pide elegir de nuevo', async () => {
      const h = sale();
      await expect(h.create(3, [{ refund_id: 99, is_included: true }])).rejects.toMatchObject({
        errorCode: 'INVOICING_NOTE_REFUND_001',
      });
      expect(h.created).toHaveLength(0);
    });

    it.each([
      { name: 'se respondió por otro', answers: [{ refund_id: 31, is_included: true }] },
      { name: 'al abrir la nota no había ninguno', answers: [] },
    ])('si aparece un reembolso con la nota abierta, pregunta por él ($name)', async ({ answers }) => {
      const h = sale();
      h.refunds.push({ ...h.refunds[0], id: 32 });
      await expect(h.create(3, answers)).rejects.toMatchObject({
        errorCode: 'INVOICING_NOTE_REFUND_001',
      });
      expect(h.created).toHaveLength(0);
    });

    it('respuesta vacía y sin reembolsos: la nota se crea y no guarda respuestas', async () => {
      const h = sale();
      h.refunds.length = 0;
      await h.create(3, []);
      expect(h.created).toHaveLength(1);
      expect(h.answers.createMany).not.toHaveBeenCalled();
    });

    it('no puede incluir un reembolso de productos que la nota no tiene', async () => {
      const h = sale();
      Object.assign(h.refunds[0].refund_items[0], {
        order_item_id: 12,
        order_items: { product_id: 6, product_variant_id: null, product_name: 'Gorra' },
      });
      await expect(h.create(3, [{ refund_id: 31, is_included: true }])).rejects.toMatchObject({
        errorCode: 'INVOICING_NOTE_REFUND_004',
      });
      expect(h.created).toHaveLength(0);
      await h.create(3, [{ refund_id: 31, is_included: false }]);
      expect(h.created).toHaveLength(1);
    });

    it('un reembolso por valor, sin productos, sí se puede incluir', async () => {
      const h = sale();
      h.refunds[0].refund_items = [];
      await h.create(3, [{ refund_id: 31, is_included: true }]);
      expect(h.created).toHaveLength(1);
    });

    it('un reembolso sin productos anterior a la factura no se ofrece ni se puede incluir', async () => {
      const h = sale();
      const parent = await h.prisma.invoices.findFirst({ where: { id: PARENT_ID } });
      h.refunds[0].refund_items = [];
      parent.created_at = new Date('2026-12-20T14:00:00Z');
      expect(await h.service.getRefundOptions(PARENT_ID)).toHaveLength(1);

      parent.created_at = new Date('2026-12-20T16:00:00Z');
      expect(await h.service.getRefundOptions(PARENT_ID)).toEqual([]);
      await expect(h.create(3, [{ refund_id: 31, is_included: true }])).rejects.toMatchObject({
        errorCode: 'INVOICING_NOTE_REFUND_001',
      });
      expect(h.created).toHaveLength(0);
    });

    it('tampoco se ofrece el de solo envío anterior a la factura', async () => {
      const h = sale();
      const parent = await h.prisma.invoices.findFirst({ where: { id: PARENT_ID } });
      Object.assign(h.refunds[0], {
        refund_items: [], subtotal_refund: money(0), tax_refund: money(0), shipping_refund: money(50),
      });
      parent.created_at = new Date('2026-12-20T16:00:00Z');
      expect(await h.service.getRefundOptions(PARENT_ID)).toEqual([]);
    });

    describe('dos personas a la vez', () => {
      /** La otra persona guarda su nota después de la revisión y antes de guardar esta. */
      const whileSaving = (h: ReturnType<typeof sale>, other: () => void) =>
        h.prisma.$transaction.mockImplementation(async (work: any) => {
          h.prisma.$queryRaw.mockImplementation(async () => {
            other();
            return [{ id: 70 }];
          });
          return work(h.prisma);
        });
      const lock = (h: ReturnType<typeof sale>) =>
        h.prisma.$queryRaw.mock.calls.map(([sql]: any) => sql.join('?')).join();

      it('la nota manual no se crea si la guiada ya acreditó el reembolso', async () => {
        const h = sale();
        whileSaving(h, () => h.prisma.invoices.findMany.mockResolvedValue([
          { id: 20, invoice_number: 'NC-20', refund_id: 31, refund_answers: [] },
        ]));
        await expect(h.create(3, [{ refund_id: 31, is_included: true }])).rejects.toMatchObject({
          errorCode: 'INVOICING_NOTE_REFUND_001',
        });
        expect(h.created).toHaveLength(0);
        expect(lock(h)).toMatch(/FROM orders .*FOR UPDATE/);
      });

      it('la nota manual no se crea si mientras tanto se hizo otro reembolso', async () => {
        const h = sale();
        whileSaving(h, () => h.refunds.push({ ...h.refunds[0], id: 32 }));
        await expect(h.create(3, [{ refund_id: 31, is_included: false }])).rejects.toMatchObject({
          errorCode: 'INVOICING_NOTE_REFUND_001',
        });
        expect(h.created).toHaveLength(0);
      });

      it.each([
        { name: 'manual que lo incluye', field: 'refund_answers', errorCode: 'INVOICING_NOTE_REFUND_003' },
        { name: 'guiada', field: 'refund_id', errorCode: 'INVOICING_CALC_001' },
      ])('la guiada no se crea si ya hay una nota $name', async ({ field, errorCode }) => {
        const h = sale();
        Object.assign(h.prisma.refunds, {
          findFirst: jest.fn(async () => ({
            ...h.refunds[0], order_id: 70, reason: null,
            refund_items: [{
              id: 201, order_item_id: 11, quantity: money(2), refund_amount: money(238),
              discount_amount: money(0), tax_amount: money(38),
            }],
          })),
        });
        h.prisma.order_items.findMany.mockResolvedValue([
          { id: 11, product_id: 5, product_variant_id: null, product_name: 'Camisa', quantity: 10 },
        ]);
        Object.assign(h.prisma, {
          credit_note_refund_items: { createMany: jest.fn() },
          dispatch_route_stops: { findMany: jest.fn(async () => []) },
        });
        const guided = () => h.service.createCreditNote({
          related_invoice_id: PARENT_ID, refund_id: 31, reason: 'Devolución',
        } as unknown as CreateCreditNoteDto);
        const read = h.prisma.invoices.findFirst.getMockImplementation()!;

        await guided();
        expect(h.created).toHaveLength(1);

        whileSaving(h, () => h.prisma.invoices.findFirst.mockImplementation(async (args: any) =>
          args.where[field] ? { id: 20, invoice_number: 'NC-20', status: 'draft' } : read(args),
        ));
        await expect(guided()).rejects.toMatchObject({ errorCode });
        expect(h.created).toHaveLength(1);
        expect(lock(h)).toMatch(/FROM orders .*FOR UPDATE/);
      });
    });

    describe('con aprobación de notas activa', () => {
      const pending = Object.assign(new Error('pendiente'), { errorCode: 'WORKFLOW_APPROVAL_PENDING' });
      beforeEach(() => {
        jest.mocked(operationIsGoverned).mockResolvedValue(true);
        jest.mocked(enforceApproval).mockReset().mockRejectedValue(pending);
      });
      afterEach(() => jest.mocked(operationIsGoverned).mockResolvedValue(false));
      const governed = () => {
        const h = sale(3);
        Object.assign(h.prisma, { users: { findFirst: jest.fn(async () => null) } });
        return h;
      };

      it('una respuesta que no cabe se rechaza antes de pedir la aprobación', async () => {
        const h = governed();
        await expect(h.create(8, [{ refund_id: 31, is_included: false }])).rejects.toMatchObject({
          errorCode: 'INVOICING_NOTE_REFUND_002',
        });
        expect(enforceApproval).not.toHaveBeenCalled();
      });

      it('una respuesta válida pide la aprobación y no numera ni crea la nota', async () => {
        const h = governed();
        await expect(h.create(7, [{ refund_id: 31, is_included: false }])).rejects.toBe(pending);
        expect(enforceApproval).toHaveBeenCalledTimes(1);
        expect(h.invoice_number_generator.generateNextNumber).not.toHaveBeenCalled();
        expect(h.created).toHaveLength(0);
      });

      it.each(['pendiente', 'aprobada'])('con el área fiscal apagada se rechaza sin tocar la aprobación (%s)', async (state) => {
        const h = governed();
        const consume = jest.fn(async () => ({ count: 1 }));
        Object.assign(h.prisma, { workflow_approval_gates: { updateMany: consume } });
        if (state === 'aprobada') {
          jest.mocked(enforceApproval).mockResolvedValue({ status: 'approved', gate: { id: 55 } } as never);
        }
        const area_off = Object.assign(new Error('área apagada'), { errorCode: 'INVOICING_AREA_001' });
        h.emission_gate.assertAreaActive.mockRejectedValue(area_off);

        await expect(h.create(7, [{ refund_id: 31, is_included: false }])).rejects.toBe(area_off);
        expect(enforceApproval).not.toHaveBeenCalled();
        expect(consume).not.toHaveBeenCalled();
        expect(h.invoice_number_generator.generateNextNumber).not.toHaveBeenCalled();
        expect(h.created).toHaveLength(0);
      });

      it('con el área encendida y aprobada: área, aprobación, número y un solo consumo en la transacción', async () => {
        const h = governed();
        const steps: string[] = [];
        jest.mocked(enforceApproval).mockImplementation(async () => {
          steps.push('aprobación');
          return { status: 'approved', gate: { id: 55 } } as never;
        });
        h.emission_gate.assertAreaActive.mockImplementation(async () => { steps.push('área'); });
        h.invoice_number_generator.generateNextNumber.mockImplementation(async () => {
          steps.push('número');
          return { invoice_number: 'NC1', resolution_id: 40 };
        });
        const consume = jest.fn(async () => { steps.push('consumo'); return { count: 1 }; });
        Object.assign(h.prisma, { workflow_approval_gates: { updateMany: consume } });
        const run = h.prisma.$transaction.getMockImplementation()!;
        h.prisma.$transaction.mockImplementation(async (...args: unknown[]) => {
          steps.push('transacción');
          return run(...args);
        });

        await h.create(7, [{ refund_id: 31, is_included: false }]);
        expect(steps).toEqual(['área', 'aprobación', 'número', 'transacción', 'consumo']);
        expect(consume).toHaveBeenCalledWith(expect.objectContaining({
          where: { id: 55, status: 'approved', consumed_at: null },
        }));
        expect(h.created).toHaveLength(1);
      });
    });

    it('la nota guiada por un reembolso no admite además la respuesta', async () => {
      await expect(sale().service.createCreditNote({
        related_invoice_id: PARENT_ID, refund_id: 31,
        refund_answers: [{ refund_id: 31, is_included: true }],
      } as unknown as CreateCreditNoteDto)).rejects.toMatchObject({ errorCode: 'INVOICING_NOTE_SOURCE_001' });
    });
  });

  it('P0 — 3×1300 INC: aplica el truncamiento fiscal canónico de las cuotas', async () => {
    // 1203.70 × 8% = 96.296; el motor fiscal trunca cada cuota a 96.29.
    // La fuente conserva su snapshot histórico firmado (96.30 por línea);
    // la selección parcial recalculada deriva cuotas canónicas. El payload sólo
    // elige líneas y valores comerciales, nunca fija tax_amount/taxes.
    const parent = baseParent({
      id: 7100,
      subtotal_amount: money(3611.1),
      tax_amount: money(288.9),
      total_amount: money(3900),
      invoice_items: [1, 2, 3].map((id) => ({
        id,
        product_id: null,
        product_variant_id: null,
        description: 'Almuerzo',
        quantity: money(1),
        unit_price: money(1203.7),
        discount_amount: money(0),
        tax_amount: money(96.3),
        total_amount: money(1300),
        is_inclusive: false,
        unit_code: 'NIU',
      })),
      invoice_taxes: [1, 2, 3].map((id) => ({
        invoice_item_id: id,
        tax_rate_id: 68,
        tax_name: 'INC 8%',
        tax_rate: money(8),
        taxable_amount: money(1203.7),
        tax_amount: money(96.3),
        tax_type: 'inc',
        is_inclusive: false,
      })),
    });
    const { service } = setup(parent);

    const note = await service.createCreditNote({
      related_invoice_id: 7100,
      reason: 'Anulación parcial',
      items: [1, 2, 3].map((id) => noteLine(id, 1, 1203.7, { unit_code: 'NIU' })),
    } as unknown as CreateCreditNoteDto);

    expect(note.subtotal_amount.toString()).toBe('3611.1');
    expect(note.tax_amount.toString()).toBe('288.87');
    expect(note.total_amount.toString()).toBe('3899.97');
  });

  it('rejects client-supplied fiscal taxes before numbering', async () => {
    const parent = baseParent({
      id: 7102,
      total_amount: money(100),
      invoice_items: [{
        id: 71021, description: 'Línea', quantity: money(1), unit_price: money(100),
        discount_amount: money(0), tax_amount: money(0), total_amount: money(100),
      }],
      invoice_taxes: [],
    });
    const { service, prisma, invoice_number_generator } = setup(parent);

    await expect(service.createCreditNote({
      related_invoice_id: 7102,
      reason: 'La tasa no puede venir del cliente',
      items: [{
        source_invoice_item_id: 71021,
        quantity: 1,
        unit_price: 100,
        tax_amount: 0,
      }],
      taxes: [],
    } as unknown as CreateCreditNoteDto)).rejects.toMatchObject({
      errorCode: 'INVOICING_NOTE_SOURCE_001',
    });
    expect(invoice_number_generator.generateNextNumber).not.toHaveBeenCalled();
    expect(prisma.invoices.create).not.toHaveBeenCalled();
  });

  it('P0 — el guard de saldo rechaza con INVOICING_CREDIT_NOTE_001 exacto cuando SÍ excede', async () => {
    const parent = baseParent({
      id: 7101,
      total_amount: money(100),
      invoice_items: [{
        id: 71011, description: 'Línea', quantity: money(1), unit_price: money(100),
        discount_amount: money(0), tax_amount: money(0), total_amount: money(100),
      }],
      invoice_taxes: [],
    });
    const { service, prisma, invoice_number_generator, credit_note_balance } = setup(parent, {
      assertCanCreate: jest.fn().mockRejectedValue(
        Object.assign(new Error('Credit note exceeds source balance'), {
          errorCode: 'INVOICING_CREDIT_NOTE_001',
        }),
      ),
    });

    await expect(
      service.createCreditNote({
        related_invoice_id: 7101,
        reason: 'Excede el saldo',
        items: [noteLine(71011, 1, 150, { unit_code: 'NIU' })],
      } as unknown as CreateCreditNoteDto),
    ).rejects.toMatchObject({ errorCode: 'INVOICING_CREDIT_NOTE_001' });

    // Falla ANTES de numerar: un consecutivo autorizado no se devuelve.
    expect(invoice_number_generator.generateNextNumber).not.toHaveBeenCalled();
    expect(prisma.invoices.create).not.toHaveBeenCalled();
    expect(credit_note_balance.assertCanCreate).toHaveBeenCalledTimes(1);
  });

  it('P0/P2 — NC TOTAL con descuento a nivel de orden: copia la cabecera verbatim, no recompone Σ(líneas)', async () => {
    // El descuento vive SÓLO en la cabecera del padre (cupón de orden); la
    // única línea no carga ningún descuento. Recomponer por línea (el
    // defecto original, FAU02) perdía los 200 del descuento.
    const parent = baseParent({
      id: 7200,
      subtotal_amount: money(1000),
      discount_amount: money(200),
      tax_amount: money(152),
      total_amount: money(952),
      invoice_items: [
        {
          id: 501,
          product_id: 5,
          product_variant_id: null,
          description: 'Combo con cupón de orden',
          quantity: money(1),
          unit_price: money(1000),
          discount_amount: money(0),
          tax_amount: money(152),
          total_amount: money(1152),
          is_inclusive: false,
          unit_code: 'UND',
          price_unit_quantity: 1,
          stock_units_consumed: null,
          serial_numbers_snapshot: null,
        },
      ],
      invoice_taxes: [
        {
          tax_rate_id: 1,
          tax_name: 'IVA 19%',
          tax_rate: money(19),
          tax_type: 'iva',
          taxable_amount: money(800),
          tax_amount: money(152),
        },
      ],
    });
    const { service } = setup(parent);

    const note = await service.createCreditNote({
      related_invoice_id: 7200,
      reason: 'Anulación total',
    } as unknown as CreateCreditNoteDto);

    expect(note.discount_amount.toString()).toBe('200');
    expect(note.subtotal_amount.toString()).toBe('1000');
    expect(note.total_amount.toString()).toBe('952');
  });

  it('F-INC6 — NC TOTAL de una factura INC 8% de $24.500: Σ líneas = subtotal, forma BASE preservada', async () => {
    const parent = baseParent({
      id: 7300,
      subtotal_amount: money(22685.19),
      discount_amount: money(0),
      tax_amount: money(1814.81),
      total_amount: money(24500),
      invoice_items: [
        {
          id: 601,
          product_id: 9,
          product_variant_id: null,
          description: 'Menú ejecutivo',
          quantity: money(1),
          unit_price: money(22685.19),
          discount_amount: money(0),
          tax_amount: money(1814.81),
          total_amount: money(24500),
          is_inclusive: false,
          unit_code: 'UND',
          price_unit_quantity: 1,
          stock_units_consumed: 1,
          serial_numbers_snapshot: null,
        },
      ],
      invoice_taxes: [
        {
          tax_rate_id: 70,
          tax_name: 'INC 8%',
          tax_rate: money(8),
          tax_type: 'inc',
          taxable_amount: money(22685.19),
          tax_amount: money(1814.81),
        },
      ],
    });
    const { service } = setup(parent);

    const note = await service.createCreditNote({
      related_invoice_id: 7300,
      reason: 'Anulación total',
    } as unknown as CreateCreditNoteDto);

    const item = note.invoice_items[0];
    expect(item.unit_price.toString()).toBe('22685.19');
    expect(item.is_inclusive).toBe(false);
    const lineSum = (note.invoice_items as Array<Record<string, any>>).reduce(
      (acc, i) =>
        acc.plus(
          new Prisma.Decimal(i.quantity).times(i.unit_price).minus(i.discount_amount ?? 0),
        ),
      new Prisma.Decimal(0),
    );
    expect(lineSum.toString()).toBe(note.subtotal_amount.toString());
    expect(note.total_amount.toString()).toBe('24500');
  });

  it('POR TIENDA — numera con la serie de la tienda de la factura origen y guarda la nota en esa tienda', async () => {
    // El servicio exige que la factura sea de la tienda del contexto; la nota
    // se numera y se guarda con esa tienda (la de la factura origen).
    const parent = baseParent({
      id: 7301,
      subtotal_amount: money(1000),
      tax_amount: money(0),
      total_amount: money(1000),
      invoice_items: [
        {
          id: 1,
          product_id: null,
          product_variant_id: null,
          description: 'Almuerzo',
          quantity: money(1),
          unit_price: money(1000),
          discount_amount: money(0),
          tax_amount: money(0),
          total_amount: money(1000),
          is_inclusive: false,
          unit_code: 'NIU',
        },
      ],
      invoice_taxes: [],
    });
    const { service, invoice_number_generator, created } = setup(parent);

    await service.createCreditNote({
      related_invoice_id: 7301,
      reason: 'Devolución',
      items: [noteLine(1, 1, 1000, { unit_code: 'NIU' })],
    } as unknown as CreateCreditNoteDto);

    expect(invoice_number_generator.generateNextNumber).toHaveBeenCalledWith(
      expect.objectContaining({
        document_type: 'credit_note',
        accounting_entity_id: parent.accounting_entity_id,
        store_id: STORE_ID,
      }),
    );
    expect(parent.store_id).toBe(STORE_ID);
    expect(created[0].store_id).toBe(STORE_ID);
  });

  it('F-INC6 — NC PARCIAL (kernel) sobre la misma factura INC 8%: Σ líneas = subtotal, unit_price re-solved en forma BASE', async () => {
    const parent = baseParent({
      id: 7301,
      subtotal_amount: money(22685.19),
      discount_amount: money(0),
      tax_amount: money(1814.81),
      total_amount: money(24500),
      invoice_items: [
        {
          id: 602,
          product_id: 9,
          product_variant_id: null,
          description: 'Menú ejecutivo',
          quantity: money(1),
          unit_price: money(22685.19),
          discount_amount: money(0),
          tax_amount: money(1814.81),
          total_amount: money(24500),
          is_inclusive: false,
          unit_code: 'UND',
          price_unit_quantity: 1,
          stock_units_consumed: 1,
          serial_numbers_snapshot: null,
        },
      ],
      invoice_taxes: [
        {
          tax_rate_id: 70,
          tax_name: 'INC 8%',
          tax_rate: money(8),
          tax_type: 'inc',
          taxable_amount: money(22685.19),
          tax_amount: money(1814.81),
        },
      ],
    });
    const { service } = setup(parent);

    const note = await service.createCreditNote({
      related_invoice_id: 7301,
      reason: 'Devolución del menú',
      items: [noteLine(602, 1, 22685.19)],
    } as unknown as CreateCreditNoteDto);

    const item = note.invoice_items[0];
    expect(item.is_inclusive).toBe(false);
    expect(item.unit_price.toString()).toBe('22685.19');
    expect(item.tax_amount.toString()).toBe('1814.81');
    const lineSum = (note.invoice_items as Array<Record<string, any>>).reduce(
      (acc, i) =>
        acc.plus(
          new Prisma.Decimal(i.quantity).times(i.unit_price).minus(i.discount_amount ?? 0),
        ),
      new Prisma.Decimal(0),
    );
    expect(lineSum.toString()).toBe(note.subtotal_amount.toString());
    expect(note.total_amount.toString()).toBe('24500');
  });

  it('F-INC6 (Fix G) — mezcla INC+IVA: cada tributo queda ligado al invoice_item_id REAL de la línea de la NOTA, no de la factura padre', async () => {
    // Mismos números que el kernel puro ya prueba en
    // `credit-notes.b1-partial-kernel.spec.ts` («NC parcial de plato +
    // Envío»); acá se prueba que el SERVICIO persiste el vínculo
    // `invoice_taxes.invoice_item_id` contra los ids NUEVOS de la nota.
    // El snapshot fuente preserva IVA histórico 2394.96; la selección parcial
    // recalcula la cuota canónica 2394.95 sobre la base seleccionada.
    const parent = baseParent({
      id: 7400,
      subtotal_amount: money(62605.04),
      discount_amount: money(0),
      tax_amount: money(6394.96),
      total_amount: money(69000),
      invoice_items: [
        {
          id: 701,
          product_id: 11,
          product_variant_id: null,
          description: 'Plato',
          quantity: money(1),
          unit_price: money(50000),
          discount_amount: money(0),
          tax_amount: money(4000),
          total_amount: money(54000),
          is_inclusive: false,
        },
        {
          id: 702,
          product_id: null,
          product_variant_id: null,
          description: 'Envío',
          quantity: money(1),
          unit_price: money(12605.04),
          discount_amount: money(0),
          tax_amount: money(2394.96),
          total_amount: money(15000),
          is_inclusive: false,
        },
      ],
      invoice_taxes: [
        {
          tax_rate_id: 68,
          tax_name: 'INC 8%',
          tax_rate: money(8),
          tax_type: 'inc',
          taxable_amount: money(50000),
          tax_amount: money(4000),
          invoice_item_id: 701,
        },
        {
          tax_rate_id: 1,
          tax_name: 'IVA 19%',
          tax_rate: money(19),
          tax_type: 'iva',
          taxable_amount: money(12605.04),
          tax_amount: money(2394.96),
          invoice_item_id: 702,
        },
      ],
    });
    const { service, created_taxes } = setup(parent);

    const note = await service.createCreditNote({
      related_invoice_id: 7400,
      reason: 'Devolución parcial del plato + envío completo',
      items: [noteLine(701, 1, 25000), noteLine(702, 1, 12605.04)],
    } as unknown as CreateCreditNoteDto);

    expect(created_taxes).toHaveLength(2);
    const platoItem = (note.invoice_items as Array<Record<string, any>>).find(
      (i) => i.product_id === 11,
    );
    const envioItem = (note.invoice_items as Array<Record<string, any>>).find(
      (i) => i.product_id === null,
    );
    expect(platoItem).toBeDefined();
    expect(envioItem).toBeDefined();
    // Ninguno de los dos ids nuevos coincide con los de la factura PADRE
    // (701/702): si el vínculo hubiera quedado apuntando al padre, esta
    // aserción de desigualdad fallaría y delataría el bug que Fix G corrige.
    expect(platoItem!.id).not.toBe(701);
    expect(envioItem!.id).not.toBe(702);

    const incRow = created_taxes.find((t) => t.tax_type === 'inc')!;
    const ivaRow = created_taxes.find((t) => t.tax_type === 'iva')!;
    expect(incRow).toBeDefined();
    expect(ivaRow).toBeDefined();
    expect(incRow.invoice_item_id).toBe(platoItem!.id);
    expect(ivaRow.invoice_item_id).toBe(envioItem!.id);
    expect(incRow.taxable_amount.toString()).toBe('25000');
    expect(incRow.tax_amount.toString()).toBe('2000');
    expect(ivaRow.taxable_amount.toString()).toBe('12605.04');
    expect(ivaRow.tax_amount.toString()).toBe('2394.95');
  });

  it('P1 — factura legada con is_inclusive=true pero unit_price ya en forma BASE: no vuelve a despejar el impuesto', async () => {
    // gross = qty×unit_price = 3000; declared_base = total(3240) − cuota(240)
    // = 3000. gross ≈ declared_base ⇒ `twinIsGenuinelyInclusive` detecta que
    // el `unit_price` YA es base pese al flag y NO lo despeja de nuevo. El
    // defecto original habría dado base=2777.78/cuota=222.22 (mitad de la
    // cuota real) por tratar 3000 como si llevara el 8% mezclado adentro.
    const parent = baseParent({
      id: 7500,
      subtotal_amount: money(3000),
      discount_amount: money(0),
      tax_amount: money(240),
      total_amount: money(3240),
      invoice_items: [
        {
          id: 801,
          product_id: 77,
          product_variant_id: null,
          description: 'Combo legado (pre 8f8427f4b)',
          quantity: money(1),
          unit_price: money(3000),
          discount_amount: money(0),
          tax_amount: money(240),
          total_amount: money(3240),
          is_inclusive: true,
        },
      ],
      invoice_taxes: [
        {
          tax_rate_id: 68,
          tax_name: 'INC 8%',
          tax_rate: money(8),
          tax_type: 'inc',
          taxable_amount: money(3000),
          tax_amount: money(240),
          invoice_item_id: 801,
        },
      ],
    });
    const { service } = setup(parent);

    const note = await service.createCreditNote({
      related_invoice_id: 7500,
      reason: 'Devolución total del combo legado',
      items: [noteLine(801, 1, 3000)],
    } as unknown as CreateCreditNoteDto);

    const item = note.invoice_items[0];
    expect(item.is_inclusive).toBe(false);
    expect(item.unit_price.toString()).toBe('3000');
    expect(item.tax_amount.toString()).toBe('240');
    expect(item.total_amount.toString()).toBe('3240');
  });

  it('Identidad — copia snapshot COMPLETO del adquiriente (no sólo nombre/NIT)', async () => {
    // Repro Pollo Arabe → Óptica Panorama SAS: sin estos campos la NC salía a
    // la DIAN como CC + persona natural, sin DV ni email/teléfono.
    const parent = baseParent({
      id: 7600,
      customer_id: 42,
      customer_name: 'Óptica Panorama SAS',
      customer_tax_id: '800214345',
      customer_document_type: '31',
      customer_verification_digit: '7',
      customer_email: 'facturacion@panorama.example.com',
      customer_phone: '+57 3001234567',
      customer_tax_regime: '48',
      customer_fiscal_responsibilities: ['O-48', 'O-13'],
      subtotal_amount: money(1000),
      tax_amount: money(0),
      total_amount: money(1000),
      invoice_items: [
        {
          id: 901,
          product_id: 3,
          product_variant_id: null,
          description: 'Consulta',
          quantity: money(1),
          unit_price: money(1000),
          discount_amount: money(0),
          tax_amount: money(0),
          total_amount: money(1000),
          is_inclusive: false,
        },
      ],
      invoice_taxes: [],
    });
    const { service } = setup(parent);

    const note = await service.createCreditNote({
      related_invoice_id: 7600,
      reason: 'Anulación total',
    } as unknown as CreateCreditNoteDto);

    expect(note.customer_id).toBe(42);
    expect(note.customer_name).toBe('Óptica Panorama SAS');
    expect(note.customer_tax_id).toBe('800214345');
    expect(note.customer_document_type).toBe('31');
    expect(note.customer_verification_digit).toBe('7');
    expect(note.customer_email).toBe('facturacion@panorama.example.com');
    expect(note.customer_phone).toBe('+57 3001234567');
    expect(note.customer_tax_regime).toBe('48');
    expect(note.customer_fiscal_responsibilities).toEqual(['O-48', 'O-13']);
  });

  describe('Flujos P1.1 — credit_note.created', () => {
    const wholeInvoice = () =>
      baseParent({
        id: 7700,
        subtotal_amount: money(1000),
        tax_amount: money(0),
        total_amount: money(1000),
        invoice_items: [
          {
            id: 902,
            product_id: 3,
            product_variant_id: null,
            description: 'Consulta',
            quantity: money(1),
            unit_price: money(1000),
            discount_amount: money(0),
            tax_amount: money(0),
            total_amount: money(1000),
            is_inclusive: false,
          },
        ],
        invoice_taxes: [],
      });

    beforeEach(() => (recordTriggerEvent as jest.Mock).mockClear());

    it('records the event with the transaction client that wrote the note', async () => {
      const { service, prisma } = setup(wholeInvoice());

      await service.createCreditNote({
        related_invoice_id: 7700,
        reason: 'Anulación total',
      } as unknown as CreateCreditNoteDto);

      expect(recordTriggerEvent).toHaveBeenCalledTimes(1);
      expect(recordTriggerEvent).toHaveBeenCalledWith(
        prisma,
        'credit_note.created',
        expect.objectContaining({
          credit_note_id: NOTE_ID,
          related_invoice_id: 7700,
        }),
      );
    });

    it('does not deliver the note when the event write fails', async () => {
      const { service } = setup(wholeInvoice());
      (recordTriggerEvent as jest.Mock).mockRejectedValueOnce(
        new Error('outbox down'),
      );

      await expect(
        service.createCreditNote({
          related_invoice_id: 7700,
          reason: 'Anulación total',
        } as unknown as CreateCreditNoteDto),
      ).rejects.toThrow('outbox down');
    });
  });
});
