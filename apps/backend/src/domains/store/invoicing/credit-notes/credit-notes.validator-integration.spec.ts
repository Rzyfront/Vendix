import { Prisma } from '@prisma/client';
import { CreditNotesService } from './credit-notes.service';
import type { CreateCreditNoteDto } from './dto/create-credit-note.dto';
import {
  createPrismaMock,
  mockRequestContext,
} from '../../../../testing/prisma-mock';
import { buildInvoice } from '../../../../testing/money-fixtures';
import { FiscalDocumentValidator } from '../validators/fiscal-document.validator';
import { InvoiceCalculatorService } from '../services/invoice-calculator.service';

// Flujos P1.3: no flow governs operations in these unit doubles.
jest.mock('../../workflows/gates/approval-gate', () => ({
  ...jest.requireActual('../../workflows/gates/approval-gate'),
  operationIsGoverned: jest.fn(async () => false),
}));


/**
 * Agente E, Task 2 — integra `createNote` (nota crédito) con el prevalidador
 * REAL (`FiscalDocumentValidator`), no con aritmética propia del test. Cada
 * escenario reproduce un cierre de restaurante ya cubierto en
 * `credit-notes.service.createnote.spec.ts` (mismos mocks/fixtures: ver
 * `setup()` abajo, calcado de ese archivo) y corre el documento RESULTANTE
 * —tal como `createCreditNote` lo persistió, no una reconstrucción manual—
 * contra `validate()`. Se verifica la AUSENCIA de los cuatro hallazgos de
 * descuadre aritmético que bloquearían la emisión:
 * `HEADER_LINE_EXTENSION_MISMATCH`, `HEADER_TAX_TOTAL_MISMATCH`,
 * `PAYABLE_AMOUNT_MISMATCH`, `TAX_SUBTOTAL_MISMATCH`. Si alguno apareciera
 * sería un bug real de `credit-notes.service.ts`, no un defecto del test.
 *
 * `document_type: 'credit_note'` no exige rango autorizado
 * (`requires_authorized_range: false` en `fiscal-document-requirements.ts`),
 * así que `resolution: null` no dispara `RESOLUTION_MISSING` — a diferencia
 * de `invoicing.service.order-emission-coherence.spec.ts` (factura de
 * venta), acá SÍ se puede afirmar `emittable` sin ese blocker de por medio.
 *
 * P2(b) — `credit_note.emits_document_allowance_charge` pasó de `false` a
 * `true` (`ubl-credit-note.builder.ts` ya emite `cac:AllowanceCharge` de
 * documento, igual que la factura). El escenario que antes quedaba señalado
 * aquí como hallazgo sin corregir — una factura padre con descuento de
 * CABECERA no explicado por sus líneas, copiada VERBATIM por `is_total_copy`
 * — ahora tiene su propio test más abajo («descuento de cabecera») que
 * afirma la AUSENCIA de `ALLOWANCE_TOTAL_UNBACKED`, además de los 4 códigos
 * de descuadre aritmético.
 */
describe('CreditNotesService.createCreditNote — integración con FiscalDocumentValidator real (Agente E, Task 2)', () => {
  const money = (v: number | string) => new Prisma.Decimal(v);
  const ENTITY_ID = 3;
  const STORE_ID = 100;
  const NOTE_ID = 9500;

  function setup(parent: Record<string, any>) {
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
    (prisma as unknown as { withoutScope: () => unknown }).withoutScope = () =>
      prisma;

    const created_taxes: Array<Record<string, any>> = [];
    let next_item_id = 1;
    let last_created_data: Record<string, any> | null = null;
    const last_created_items: Array<Record<string, any>> = [];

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
      invoice_items: last_created_items,
      invoice_taxes: created_taxes,
    });

    prisma.invoices.findFirst.mockImplementation(async ({ where }: any) => {
      if (where?.id === parent.id) return parent;
      if (where?.id === NOTE_ID) return noteSnapshot();
      return null;
    });
    prisma.dian_document_events.findFirst.mockResolvedValue(null);
    prisma.dispatch_route_stops.findMany.mockResolvedValue([]);
    prisma.invoices.findMany.mockResolvedValue([]);
    prisma.store_settings.findFirst.mockResolvedValue(null);
    prisma.tax_rates.findMany.mockResolvedValue([]);
    prisma.products.findMany.mockImplementation(async ({ where }: any) =>
      ((where?.id?.in ?? []) as number[]).map((id) => ({ id })),
    );
    prisma.product_variants.findMany.mockImplementation(
      async ({ where }: any) =>
        ((where?.id?.in ?? []) as number[]).map((id) => ({ id })),
    );

    prisma.invoices.create.mockImplementation(
      async ({ data }: { data: Record<string, any> }) => {
        last_created_data = data;
        return noteSnapshot();
      },
    );
    prisma.invoice_items.createMany.mockImplementation(
      async ({ data }: { data: Array<Record<string, any>> }) => {
        last_created_items.push(...data.map((item) => ({ id: next_item_id++, ...item })));
        return { count: data.length };
      },
    );
    prisma.invoice_items.findMany.mockImplementation(async ({ where }: any) =>
      last_created_items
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

    const service = new CreditNotesService(
      prisma as never,
      invoice_number_generator as never,
      { emit: jest.fn() } as never,
      {
        findFiscalAccountingEntityId: jest.fn(async () => ENTITY_ID),
      } as never,
      { assertAreaActive: jest.fn(async () => undefined) } as never,
      {} as never,
      new InvoiceCalculatorService(),
      { assertCanCreate: jest.fn().mockResolvedValue(undefined), remaining: jest.fn().mockResolvedValue(null) } as never,
    );

    return { service };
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
  const noteLine = (source_invoice_item_id: number, quantity: number, unit_price: number) =>
    ({ source_invoice_item_id, quantity, unit_price });

  /** El mismo prevalidador REAL que emitiría/rechazaría el documento en `send()`. */
  const validateNote = (note: Record<string, any>) =>
    new FiscalDocumentValidator().validate({
      document_type: 'credit_note',
      subtotal_amount: note.subtotal_amount,
      discount_amount: note.discount_amount ?? '0.00',
      tax_amount: note.tax_amount,
      total_amount: note.total_amount,
      items: (note.invoice_items as Array<Record<string, any>>).map(
        (line, index) => ({
          line_number: index + 1,
          quantity: line.quantity,
          unit_price: line.unit_price,
          discount_amount: line.discount_amount,
          tax_amount: line.tax_amount,
          price_unit_quantity: line.price_unit_quantity ?? undefined,
        }),
      ),
      taxes: (note.invoice_taxes as Array<Record<string, any>>).map(
        (row) => ({
          tax_name: row.tax_name,
          tax_type: row.tax_type,
          tax_rate: row.tax_rate,
          taxable_amount: row.taxable_amount,
          tax_amount: row.tax_amount,
        }),
      ),
      resolution: null,
    });

  const expectNoArithmeticMismatch = (
    report: ReturnType<FiscalDocumentValidator['validate']>,
  ) => {
    const codes = report.findings.map((f) => f.code);
    expect(codes).not.toContain('HEADER_LINE_EXTENSION_MISMATCH');
    expect(codes).not.toContain('HEADER_TAX_TOTAL_MISMATCH');
    expect(codes).not.toContain('PAYABLE_AMOUNT_MISMATCH');
    expect(codes).not.toContain('TAX_SUBTOTAL_MISMATCH');
    // P2(b) — quinto código: descuento de cabecera que la nota copia VERBATIM
    // (`is_total_copy`) sin que sus líneas lo expliquen. Ver el describe de
    // `emits_document_allowance_charge` arriba.
    expect(codes).not.toContain('ALLOWANCE_TOTAL_UNBACKED');
  };

  it('1×24500 INC 8% inclusivo (base 22685.19, cuota 1814.81) — NC TOTAL', async () => {
    const parent = baseParent({
      id: 8100,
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
      related_invoice_id: 8100,
      reason: 'Anulación total',
    } as unknown as CreateCreditNoteDto);

    const report = validateNote(note);
    expectNoArithmeticMismatch(report);
  });

  describe('NC TOTAL — inclusividad de la gemela legada', () => {
    const legacyParent = (unit_price: number) =>
      baseParent({
        id: 8150,
        subtotal_amount: money(22685.19),
        discount_amount: money(0),
        tax_amount: money(1814.81),
        total_amount: money(24500),
        invoice_items: [
          {
            id: 651,
            product_id: null,
            product_variant_id: null,
            description: '1 EJECUTIVO',
            quantity: money(1),
            unit_price: money(unit_price),
            discount_amount: money(0),
            tax_amount: money(1814.81),
            total_amount: money(24500),
            is_inclusive: true,
            unit_code: 'NIU',
            price_unit_quantity: null,
            stock_units_consumed: null,
            serial_numbers_snapshot: null,
          },
        ],
        invoice_taxes: [
          {
            tax_rate_id: 70,
            tax_name: 'INC',
            tax_rate: money(8),
            tax_type: 'inc',
            taxable_amount: money(22685.19),
            tax_amount: money(1814.81),
          },
        ],
      });

    it('factura manual anterior con el BRUTO persistido (PAVS36: 24500, is_inclusive=true) conserva is_inclusive=true', async () => {
      const { service } = setup(legacyParent(24500));
      const note = await service.createCreditNote({
        related_invoice_id: 8150,
        reason: 'Anulación total',
      } as unknown as CreateCreditNoteDto);

      const line = (note.invoice_items as Array<Record<string, any>>)[0];
      expect(line.is_inclusive).toBe(true);
      expect(String(line.unit_price)).toBe('24500');
      expect(String(note.subtotal_amount)).toBe('22685.19');
    });

    it('flag legado mentiroso (unit_price YA base con is_inclusive=true) se copia como no inclusivo', async () => {
      const { service } = setup(legacyParent(22685.19));
      const note = await service.createCreditNote({
        related_invoice_id: 8150,
        reason: 'Anulación total',
      } as unknown as CreateCreditNoteDto);

      const line = (note.invoice_items as Array<Record<string, any>>)[0];
      expect(line.is_inclusive).toBe(false);
      expectNoArithmeticMismatch(validateNote(note));
    });
  });

  it('1×24500 INC 8% inclusivo (base 22685.19, cuota 1814.81) — NC PARCIAL (misma línea completa vía kernel)', async () => {
    const parent = baseParent({
      id: 8101,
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
      related_invoice_id: 8101,
      reason: 'Devolución del menú',
      items: [noteLine(602, 1, 22685.19)],
    } as unknown as CreateCreditNoteDto);

    const report = validateNote(note);
    expectNoArithmeticMismatch(report);
  });

  it('3×1300 INC 8% inclusivo (base 3611.11, cuota 288.89) — NC TOTAL', async () => {
    const parent = baseParent({
      id: 8102,
      subtotal_amount: money(3611.11),
      discount_amount: money(0),
      tax_amount: money(288.89),
      total_amount: money(3900),
      invoice_items: [
        {
          id: 603,
          product_id: 301,
          product_variant_id: null,
          description: 'Limonada de coco (x3)',
          quantity: money(1),
          unit_price: money(3611.11),
          discount_amount: money(0),
          tax_amount: money(288.89),
          total_amount: money(3900),
          is_inclusive: false,
          unit_code: 'UND',
          price_unit_quantity: 1,
        },
      ],
      invoice_taxes: [
        {
          tax_rate_id: 68,
          tax_name: 'INC 8%',
          tax_rate: money(8),
          tax_type: 'inc',
          taxable_amount: money(3611.11),
          tax_amount: money(288.89),
        },
      ],
    });
    const { service } = setup(parent);

    const note = await service.createCreditNote({
      related_invoice_id: 8102,
      reason: 'Anulación total',
    } as unknown as CreateCreditNoteDto);

    const report = validateNote(note);
    expectNoArithmeticMismatch(report);
  });

  it('2×25000 con descuento de orden de 5000 (distribuido a la línea) — NC TOTAL', async () => {
    // El descuento vive a nivel de LÍNEA (como ya lo persiste
    // `createFromOrder` vía `projectOrderInvoiceLines`), no sólo en la
    // cabecera: así lo explican tanto la factura padre como la nota, y
    // ninguno de los dos dispara `ALLOWANCE_TOTAL_UNBACKED` (ver nota del
    // docblock del describe).
    const parent = baseParent({
      id: 8103,
      subtotal_amount: money(45000),
      discount_amount: money(5000),
      tax_amount: money(8550),
      total_amount: money(53550),
      invoice_items: [
        {
          id: 604,
          product_id: 21,
          product_variant_id: null,
          description: 'Combo pareja',
          quantity: money(2),
          unit_price: money(25000),
          discount_amount: money(5000),
          tax_amount: money(8550),
          total_amount: money(53550),
          is_inclusive: false,
          unit_code: 'UND',
          price_unit_quantity: 1,
        },
      ],
      invoice_taxes: [
        {
          tax_rate_id: 1,
          tax_name: 'IVA 19%',
          tax_rate: money(19),
          tax_type: 'iva',
          taxable_amount: money(45000),
          tax_amount: money(8550),
        },
      ],
    });
    const { service } = setup(parent);

    const note = await service.createCreditNote({
      related_invoice_id: 8103,
      reason: 'Anulación total',
    } as unknown as CreateCreditNoteDto);

    const report = validateNote(note);
    expectNoArithmeticMismatch(report);
  });

  it('mezcla IVA 19% + INC 8% (plato + envío) — NC PARCIAL: cada tributo con su propia fila', async () => {
    const parent = baseParent({
      id: 8104,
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
    const { service } = setup(parent);

    const note = await service.createCreditNote({
      related_invoice_id: 8104,
      reason: 'Devolución parcial del plato + envío completo',
      items: [noteLine(701, 1, 25000), noteLine(702, 1, 12605.04)],
    } as unknown as CreateCreditNoteDto);

    expect(note.invoice_taxes).toHaveLength(2);
    const report = validateNote(note);
    expectNoArithmeticMismatch(report);
  });

  // ---------------------------------------------------------------------------
  // P2(d) — tres escenarios nuevos: mezcla de tributos en NC TOTAL (P2(a)),
  // descuento de cabecera en NC TOTAL (P2(b)), y la NC espejo de una IDR ahora
  // como TOTAL sin items (P2(c)).
  // ---------------------------------------------------------------------------

  it('mezcla IVA 19% + INC 8% (plato + envío) — NC TOTAL: P2(a) religa cada tributo copiado a SU línea', async () => {
    const parent = baseParent({
      id: 8105,
      subtotal_amount: money(62605.04),
      discount_amount: money(0),
      tax_amount: money(6394.96),
      total_amount: money(69000),
      invoice_items: [
        {
          id: 711,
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
          id: 712,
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
          invoice_item_id: 711,
        },
        {
          tax_rate_id: 1,
          tax_name: 'IVA 19%',
          tax_rate: money(19),
          tax_type: 'iva',
          taxable_amount: money(12605.04),
          tax_amount: money(2394.96),
          invoice_item_id: 712,
        },
      ],
    });
    const { service } = setup(parent);

    // Nota TOTAL: sin `items` ni `taxes` propios, igual que la NC espejo de
    // una IDR tras P2(c) — dispara `is_total_copy`, copia las 2 líneas Y los
    // 2 tributos de la factura padre.
    const note = await service.createCreditNote({
      related_invoice_id: 8105,
      reason: 'Anulación total',
    } as unknown as CreateCreditNoteDto);

    expect(note.invoice_items).toHaveLength(2);
    expect(note.invoice_taxes).toHaveLength(2);
    // P2(a): cada tributo copiado queda ligado a SU línea (no los 2 colgados
    // de la cabecera con `invoice_item_id: null`, que es el defecto que este
    // fix corrige).
    const item_ids = note.invoice_items.map((i: { id: number }) => i.id);
    for (const tax_row of note.invoice_taxes as Array<{
      invoice_item_id: number | null;
    }>) {
      expect(tax_row.invoice_item_id).not.toBeNull();
      expect(item_ids).toContain(tax_row.invoice_item_id);
    }

    const report = validateNote(note);
    expectNoArithmeticMismatch(report);
  });

  it('descuento de CABECERA no explicado por las líneas (cupón de orden) — NC TOTAL: P2(b) ya no dispara ALLOWANCE_TOTAL_UNBACKED', async () => {
    const parent = baseParent({
      id: 8106,
      subtotal_amount: money(45000),
      discount_amount: money(5000),
      tax_amount: money(7600),
      total_amount: money(47600),
      invoice_items: [
        {
          id: 721,
          product_id: 21,
          product_variant_id: null,
          description: 'Combo pareja',
          quantity: money(2),
          unit_price: money(22500),
          // La línea NO explica el descuento: vive sólo en la cabecera
          // (cupón de orden), a diferencia del escenario "2×25000" de arriba.
          discount_amount: money(0),
          tax_amount: money(7600),
          total_amount: money(47600),
          is_inclusive: false,
        },
      ],
      invoice_taxes: [
        {
          tax_rate_id: 1,
          tax_name: 'IVA 19%',
          tax_rate: money(19),
          tax_type: 'iva',
          taxable_amount: money(40000),
          tax_amount: money(7600),
        },
      ],
    });
    const { service } = setup(parent);

    const note = await service.createCreditNote({
      related_invoice_id: 8106,
      reason: 'Anulación total',
    } as unknown as CreateCreditNoteDto);

    // Verbatim: la nota copia el mismo descuento de cabecera que sus líneas
    // (copiadas igual de verbatim) no explican — exactamente el caso que
    // `ALLOWANCE_TOTAL_UNBACKED` bloqueaba antes de P2(b).
    expect(String(note.discount_amount)).toBe('5000');
    const report = validateNote(note);
    expectNoArithmeticMismatch(report);
  });

  it('NC espejo de una IDR (P2(c)): factura con tributos mixtos Y descuento de cabecera — TOTAL sin items/taxes propios, nunca PARCIAL', async () => {
    // Reproduce la forma exacta del DTO que `issueMirrorCreditNote` envía
    // tras P2(c): sólo `related_invoice_id`/`reason` (issue_date/currency
    // opcionales aquí) — nunca `items`, así que cae SIEMPRE al copiado TOTAL
    // (`is_total_copy`), heredando de un solo golpe el fix de P2(a) (tributos
    // ligados a su línea) y el de P2(b) (descuento de cabecera respaldado):
    // un cupón de 5000 de cabecera que ninguna línea explica, sobre una
    // factura con INC en una línea e IVA en la otra.
    const parent = baseParent({
      id: 8107,
      subtotal_amount: money(65000),
      discount_amount: money(5000),
      tax_amount: money(6450),
      total_amount: money(66450),
      invoice_items: [
        {
          id: 731,
          product_id: 11,
          product_variant_id: null,
          description: 'Plato',
          quantity: money(1),
          unit_price: money(50000),
          discount_amount: money(0),
          tax_amount: money(3600),
          total_amount: money(53600),
          is_inclusive: false,
        },
        {
          id: 732,
          product_id: null,
          product_variant_id: null,
          description: 'Envío',
          quantity: money(1),
          unit_price: money(15000),
          discount_amount: money(0),
          tax_amount: money(2850),
          total_amount: money(17850),
          is_inclusive: false,
        },
      ],
      invoice_taxes: [
        {
          tax_rate_id: 68,
          tax_name: 'INC 8%',
          tax_rate: money(8),
          tax_type: 'inc',
          taxable_amount: money(45000),
          tax_amount: money(3600),
          invoice_item_id: 731,
        },
        {
          tax_rate_id: 1,
          tax_name: 'IVA 19%',
          tax_rate: money(19),
          tax_type: 'iva',
          taxable_amount: money(15000),
          tax_amount: money(2850),
          invoice_item_id: 732,
        },
      ],
    });
    const { service } = setup(parent);

    const note = await service.createCreditNote({
      related_invoice_id: 8107,
      reason: 'Reembolso a comprador nuevo (IDR mirror)',
      currency: 'COP',
    } as unknown as CreateCreditNoteDto);

    // TOTAL, no parcial: el mismo número de líneas Y de tributos que la
    // factura padre — una NC espejo parcial-por-kernel (la forma pre-P2(c))
    // habría podido perder o recalcular alguno de los dos.
    expect(note.invoice_items).toHaveLength(parent.invoice_items.length);
    expect(note.invoice_taxes).toHaveLength(parent.invoice_taxes.length);

    const report = validateNote(note);
    expectNoArithmeticMismatch(report);
  });
});
