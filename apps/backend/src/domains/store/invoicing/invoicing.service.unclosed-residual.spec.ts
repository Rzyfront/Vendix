import { EventEmitter2 } from '@nestjs/event-emitter';
import { RequestContextService } from '../../../common/context/request-context.service';
import { InvoicingService } from './invoicing.service';
import { CreateInvoiceDto } from './dto/create-invoice.dto';
import { InvoiceCalculatorService } from './services/invoice-calculator.service';
import { recalculateNote } from './credit-notes/recalculate-note.util';
import type { NoteSourceInvoiceSnapshot } from './credit-notes/note-source-resolver.util';
jest.mock('../workflows/engine/workflow-trigger.outbox', () => ({ recordTriggerEvent: jest.fn().mockResolvedValue(false) }));

/**
 * A.2 — el residuo inalcanzable y la entrada inválida BLOQUEAN pre-numeración
 * (CP-facturacion-impuesto-incluido-redondeo, ADR-04, F-043/F-060).
 *
 * `recalculateDocument` es el único gate antes de `generateNextNumber`: todos
 * los carriles recalculan primero (ver el comentario de orden en `create`).
 * Sin la rama divergencia→throw, el scope nuevo caía en warn-only y el corto
 * se numeraba. Archivo NUEVO: no toca los specs de A.1.
 */
describe('InvoicingService · bloqueo pre-numeración del residuo (A.2)', () => {
  const requestContext = {
    user_id: 9,
    organization_id: 1,
    store_id: 2,
    is_super_admin: false,
    is_owner: true,
  };

  const createService = () => {
    const created: any[] = [];
    // Flujos P1.1: the invoice insert runs in a transaction with its event.
    const prisma: any = {
      $transaction: jest.fn(async (cb: (tx: unknown) => unknown) => cb(prisma)),
      invoices: {
        create: jest.fn().mockImplementation(({ data }) => {
          created.push(data);
          return { id: 300, invoice_number: data.invoice_number };
        }),
        update: jest.fn().mockImplementation(async ({ data }) => ({ ...data, id: 300 })),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      invoice_items: {
        findMany: jest.fn().mockImplementation(async () =>
          (created[created.length - 1]?.invoice_items.create ?? []).map((_: unknown, index: number) => ({ id: 501 + index })),
        ),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      invoice_taxes: {
        createMany: jest.fn().mockImplementation(async ({ data }) => ({ count: data.length })),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      fiscal_close_sessions: { findFirst: jest.fn().mockResolvedValue(null) },
      fiscal_periods: { findFirst: jest.fn().mockResolvedValue(null) },
      products: { findMany: jest.fn().mockResolvedValue([]) },
      withoutScope: () => ({
        dian_configurations: { findFirst: jest.fn().mockResolvedValue(null) },
        tax_rates: { findMany: jest.fn().mockResolvedValue([]) },
      }),
    };
    const generator = {
      generateNextNumber: jest.fn().mockResolvedValue({
        invoice_number: 'FV1',
        resolution_id: 88,
      }),
    };

    const service = new InvoicingService(
      prisma as any,
      generator as any,
      { emit: jest.fn() } as unknown as EventEmitter2,
      {
        resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 77 }),
        requireFiscalScope: jest.fn().mockResolvedValue('STORE'),
        getFiscalScope: jest.fn().mockResolvedValue('STORE'),
      } as any,
      { getRetryStatusByInvoiceIds: jest.fn() } as any,
      {
        isAreaEnabled: jest.fn().mockResolvedValue(true),
        isSubflowEnabled: jest.fn().mockResolvedValue(true),
      } as any,
      {
        assertAreaActive: jest.fn().mockResolvedValue(undefined),
        assertElectronicEmissionLive: jest.fn().mockResolvedValue(undefined),
      } as any,
      {
        evaluate: jest.fn().mockResolvedValue({
          enforced: false,
          uvt_value: null,
          limit_cop: null,
          exceeds: false,
          year: 2026,
        }),
        assertInvoiceNotRequired: jest.fn(),
      } as any,
      new InvoiceCalculatorService(),
      { resolveExchangeRate: jest.fn().mockResolvedValue(null) } as any,
      {
        resolveSuffered: jest.fn().mockResolvedValue({
          lines: [],
          uvt_value_used: 0,
          counterparty_type: null,
        }),
        resolveSufferedByOperation: jest.fn().mockResolvedValue({
          lines: [],
          uvt_value_used: 0,
          counterparty_type: null,
        }),
        resolveSelf: jest.fn().mockResolvedValue({
          lines: [],
          uvt_value_used: 0,
          counterparty_type: null,
        }),
      } as any,
    );

    return { service, prisma, generator, created };
  };

  const withContext = async <T>(run: () => Promise<T>): Promise<T> =>
    RequestContextService.run(requestContext as any, run);

  const baseDto = (
    items: CreateInvoiceDto['items'],
    extra: Partial<CreateInvoiceDto> = {},
  ): CreateInvoiceDto =>
    ({
      invoice_type: 'sales_invoice',
      customer_name: 'Cliente',
      customer_tax_id: '900123456',
      issue_date: '2026-03-12',
      currency: 'COP',
      items,
      ...extra,
    }) as CreateInvoiceDto;

  it('tarifa imposible (500 %) ⇒ 422 INVOICING_CALC_005 SIN gastar consecutivo', async () => {
    // f(2.83) = 16.98; f(2.84) = 17.04: faltan 2¢ y la cuota sólo admite uno.
    // Con tarifas reales no ocurre (QUI-1490): el gate queda para el dato malo.
    const { service, generator } = createService();

    const thrown: any = await withContext(() =>
      service
        .create(
          baseDto([
            {
              description: 'Inalcanzable',
              quantity: 1,
              unit_price: 17,
              is_inclusive: true,
              tax_amount: 0,
              taxes: [
                {
                  tax_name: 'INC',
                  tax_rate: 500,
                  tax_type: 'inc',
                  taxable_amount: 0,
                  tax_amount: 0,
                  is_inclusive: true,
                },
              ],
            },
          ] as any),
        )
        .then(
          () => null,
          (error) => error,
        ),
    );

    expect(thrown).not.toBeNull();
    expect(thrown).toMatchObject({ errorCode: 'INVOICING_CALC_005' });
    const body = thrown.getResponse?.() as any;
    expect(body?.details).toMatchObject({
      line_index: 0,
      expected: '17.00',
      received: '16.98',
      difference: '-0.02',
    });
    expect(JSON.stringify(body)).toContain('Revisa la tarifa');
    expect(typeof body?.details?.input_hash).toBe('string');
    // LO IMPORTANTE: el número autorizado no se tocó.
    expect(generator.generateNextNumber).not.toHaveBeenCalled();
  });

  it('entrada inválida (unit_price abc) ⇒ 422 INVOICING_CALC_006 SIN gastar consecutivo', async () => {
    const { service, generator } = createService();

    const thrown: any = await withContext(() =>
      service
        .create(
          baseDto([
            {
              description: 'Basura',
              quantity: 1,
              unit_price: 'abc',
              taxes: [{ tax_name: 'IVA', tax_rate: 19, tax_type: 'iva' }],
            },
          ] as any),
        )
        .then(
          () => null,
          (error) => error,
        ),
    );

    expect(thrown).not.toBeNull();
    expect(thrown).toMatchObject({ errorCode: 'INVOICING_CALC_006' });
    const body = thrown.getResponse?.() as any;
    expect(body?.details?.line_index).toBe(0);
    expect(typeof body?.details?.detail).toBe('string');
    expect(generator.generateNextNumber).not.toHaveBeenCalled();
  });

  it('$3.000 con INC 8% cierra exacto: no bloquea, numera una vez y persiste 3000.00', async () => {
    // Contrapeso: el gate sólo muerde lo inalcanzable/inválido. Con payload
    // de panel real (placeholders en cero) la factura nace.
    const { service, generator, created } = createService();

    await withContext(() =>
      service.create(
        baseDto([
          {
            description: 'Cierra exacto',
            quantity: 1,
            unit_price: 3000,
            is_inclusive: true,
            tax_amount: 0,
            taxes: [
              {
                tax_name: 'INC',
                tax_rate: 8,
                tax_type: 'inc',
                taxable_amount: 0,
                tax_amount: 0,
                is_inclusive: true,
              },
            ],
          },
        ] as any),
      ),
    );

    expect(generator.generateNextNumber).toHaveBeenCalledTimes(1);
    expect(Number(created[0].total_amount)).toBe(3000);
    expect(Number(created[0].subtotal_amount)).toBe(2777.78);
  });

  it.each([
    [4, 40000],
    [2, 80000],
    [1, 160000],
  ])('a mano: %d × $%d con IVA incluido nace por $160.000 exactos (QUI-1490)', async (quantity, unit_price) => {
    const { service, generator, created } = createService();

    await withContext(() =>
      service.create(
        baseDto([
          {
            description: 'Horas',
            quantity,
            unit_price,
            is_inclusive: true,
            tax_amount: 0,
            taxes: [
              { tax_name: 'IVA', tax_rate: 19, tax_type: 'iva', taxable_amount: 0, tax_amount: 0, is_inclusive: true },
            ],
          },
        ] as any),
      ),
    );

    expect(generator.generateNextNumber).toHaveBeenCalledTimes(1);
    expect(Number(created[0].subtotal_amount)).toBe(134453.78);
    expect(Number(created[0].tax_amount)).toBe(25546.22);
    expect(Number(created[0].total_amount)).toBe(160000);
  });

  /**
   * La pantalla manda SIEMPRE su propia base en `taxable_amount`. Leída como
   * base fija, la línea se saltaba el núcleo y se guardaba 134453.79 + 25546.21.
   */
  describe('con lo que envía la pantalla (QUI-1490)', () => {
    const IVA = { tax_name: 'IVA', tax_rate: 19, tax_type: 'iva' };
    const INC = { tax_name: 'INC', tax_rate: 8, tax_type: 'inc' };
    const screenLine = (
      quantity: number,
      unit_price: number,
      taxable_amount: number,
      tax: typeof IVA = IVA,
      extra: Record<string, unknown> = {},
    ) => ({
      description: 'Horas',
      quantity,
      unit_price,
      is_inclusive: true,
      taxes: [{ ...tax, taxable_amount, tax_amount: 0, is_inclusive: true }],
      ...extra,
    });
    const figures = (data: any) =>
      [data.subtotal_amount, data.tax_amount, data.total_amount].map((v) => Number(v).toFixed(2));
    const EXACT = ['134453.78', '25546.22', '160000.00'];
    const create = async (items: unknown[]) => {
      const harness = createService();
      await withContext(() => harness.service.create(baseDto(items as any)));
      return { ...harness, saved: harness.created[0] };
    };
    /** La factura tal como quedó guardada, leída por la nota crédito. */
    const asNoteSource = (saved: any): NoteSourceInvoiceSnapshot =>
      ({
        ...saved,
        id: 300,
        invoice_items: saved.invoice_items.create.map((line: any, index: number) => ({
          ...line,
          id: 501 + index,
          invoice_id: 300,
          price_unit_quantity: line.price_unit_quantity ?? 1,
          unit_code: 'NIU',
        })),
        invoice_taxes: saved.invoice_taxes.create.map((tax: any, index: number) => ({
          ...tax,
          id: index + 1,
          invoice_id: 300,
          invoice_item_id: null,
        })),
      }) as NoteSourceInvoiceSnapshot;

    it.each([
      [4, 40000],
      [2, 80000],
      [1, 160000],
    ])('crear %d × $%d guarda las cifras de la pantalla', async (quantity, unit_price) => {
      const { saved } = await create([screenLine(quantity, unit_price, 134453.78)]);
      expect(figures(saved)).toEqual(EXACT);
      expect(Number(saved.invoice_taxes.create[0].taxable_amount)).toBe(134453.78);
    });

    it('la nota crédito por 1 y por 3 unidades suma el total exacto', async () => {
      const { saved } = await create([screenLine(4, 40000, 134453.78)]);
      const note = (quantity: number) =>
        recalculateNote(new InvoiceCalculatorService(), asNoteSource(saved), [
          { source_invoice_item_id: 501, quantity, unit_price: 40000 },
        ]).total_amount.toFixed(2);
      expect([note(1), note(3)]).toEqual(['40000.00', '120000.00']);
    });

    it('IVA e INC en líneas distintas: cada línea guarda su base y su impuesto', async () => {
      const { saved, prisma } = await create([
        screenLine(4, 40000, 134453.78),
        screenLine(2, 80000, 134453.78),
        screenLine(1, 100000, 92592.6, INC),
      ]);
      expect(Number(saved.total_amount)).toBe(420000);
      const rows = prisma.invoice_taxes.createMany.mock.calls[0][0].data;
      expect(rows.map((row: any) => Number(row.taxable_amount))).toEqual([134453.78, 134453.78, 92592.6]);
      saved.invoice_items.create.forEach((line: any, index: number) => {
        const base = Number(line.total_amount) - Number(line.tax_amount);
        expect(base.toFixed(2)).toBe(Number(rows[index].taxable_amount).toFixed(2));
      });
    });

    it('editar el borrador guarda las mismas cifras', async () => {
      const { service, prisma } = createService();
      jest.spyOn(service, 'findOne').mockResolvedValue({
        id: 300,
        status: 'draft',
        invoice_type: 'sales_invoice',
        store_id: 2,
        organization_id: 1,
        issue_date: new Date('2026-03-12'),
        invoice_items: [],
        invoice_taxes: [],
      } as any);
      await withContext(() =>
        service.update(300, { items: [screenLine(4, 40000, 134453.78)] } as any),
      );
      const { data } = prisma.invoices.update.mock.calls[0][0];
      expect(figures(data)).toEqual(EXACT);
    });

    it('validar el borrador proyecta las mismas cifras', async () => {
      const { service } = createService();
      jest.spyOn(service as any, 'peekResolutionForDraft').mockResolvedValue({
        resolution: null,
        projected_number: 'FV1',
        resolution_secret: null,
      });
      jest.spyOn(service as any, 'collectDraftOnlyFindings').mockResolvedValue([]);
      const { invoice } = await withContext(() =>
        service.buildDraftProjection(baseDto([screenLine(4, 40000, 134453.78)] as any)),
      );
      expect(figures(invoice)).toEqual(EXACT);
    });

    it('una base que no es la del precio no cambia lo que se guarda', async () => {
      const { saved } = await create([screenLine(4, 40000, 1000)]);
      expect(figures(saved)).toEqual(EXACT);
    });

    it('con impuesto adicional la base enviada se respeta como antes', async () => {
      const { saved } = await create([
        {
          ...screenLine(1, 100000, 50000),
          is_inclusive: false,
          taxes: [{ ...IVA, taxable_amount: 50000, tax_amount: 0, is_inclusive: false }],
        },
      ]);
      expect(figures(saved)).toEqual(['100000.00', '9500.00', '109500.00']);
    });
  });
});
