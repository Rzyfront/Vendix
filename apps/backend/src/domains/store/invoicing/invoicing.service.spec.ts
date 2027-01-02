import { Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { RequestContextService } from '../../../common/context/request-context.service';
import { InvoicingService } from './invoicing.service';
import {
  CreateInvoiceDto,
  CreateInvoiceItemDto,
} from './dto/create-invoice.dto';
import {
  InvoiceCalculatorAiuInput,
  InvoiceCalculatorResult,
  InvoiceCalculatorService,
} from './services/invoice-calculator.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
jest.mock('../workflows/engine/workflow-trigger.outbox', () => ({ recordTriggerEvent: jest.fn().mockResolvedValue(false) }));

describe('InvoicingService support adjustment notes', () => {
  const requestContext = {
    user_id: 9,
    organization_id: 1,
    store_id: 2,
    is_super_admin: false,
    is_owner: true,
  };

  const supplier = {
    id: 50,
    name: 'Proveedor No Obligado',
    tax_id: '123456789',
    document_type: 'CC',
    tax_regime: 'no_responsable_iva',
    verification_digit: null,
    addresses: {
      address_line1: 'Carrera 4 # 5-6',
      address_line2: null,
      city: 'Bogota',
      state_province: 'Bogota',
      country_code: 'CO',
      postal_code: '110111',
      municipality_code: '11001',
      phone_number: null,
    },
  };

  const dto: CreateInvoiceDto = {
    invoice_type: 'support_adjustment_note',
    supplier_id: 50,
    related_invoice_id: 100,
    issue_date: '2026-03-12',
    currency: 'COP',
    withholding_amount: 0,
    notes: 'Ajuste documento soporte',
    items: [
      {
        description: 'Ajuste servicio',
        quantity: 1,
        unit_price: 1000,
        discount_amount: 0,
        tax_amount: 0,
      },
    ],
    taxes: [],
  };

  const createService = (overrides: any = {}) => {
    // Flujos P1.1: the invoice insert runs in a transaction with its event.
    const prisma: any = {
      $transaction: jest.fn(async (cb: (tx: unknown) => unknown) => cb(prisma)),
      suppliers: {
        findFirst: jest.fn().mockResolvedValue(supplier),
      },
      invoices: {
        findFirst: jest.fn().mockResolvedValue({
          id: 100,
          invoice_number: 'DS100',
          invoice_type: 'support_document',
          status: 'accepted',
          cufe: 'original-cuds',
          total_amount: 1000,
        }),
        aggregate: jest.fn().mockResolvedValue({ _sum: { total_amount: null } }),
        create: jest.fn().mockImplementation(({ data }) => ({
          id: 200,
          invoice_number: data.invoice_number,
          related_invoice_id: data.related_invoice_id,
          customer_name: data.customer_name,
          customer_tax_id: data.customer_tax_id,
          customer_address: data.customer_address,
        })),
      },
      fiscal_close_sessions: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      fiscal_periods: { findFirst: jest.fn().mockResolvedValue(null) },
      // The live-emission check reads the DIAN configuration outside the tenant
      // scope. Returning null means "no habilitación", which is the state these
      // cases assume — they assert numbering and linkage, not transmission.
      withoutScope: () => ({
        dian_configurations: {
          findFirst: jest.fn().mockResolvedValue(null),
        },
      }),
      ...overrides.prisma,
    };
    const generator = {
      generateNextNumber: jest.fn().mockResolvedValue({
        invoice_number: 'NADS100',
        resolution_id: 88,
      }),
    };
    const eventEmitter = { emit: jest.fn() } as unknown as EventEmitter2;
    const fiscalScope = {
      resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 77 }),
      // Default tenant shape: fiscal identity lives at the store, which is what
      // every case in this file assumes.
      requireFiscalScope: jest.fn().mockResolvedValue('STORE'),
      getFiscalScope: jest.fn().mockResolvedValue('STORE'),
      ...overrides.fiscalScope,
    };
    const retryQueue = {
      getRetryStatusByInvoiceIds: jest.fn().mockResolvedValue(new Map()),
      ...overrides.retryQueue,
    };

    // Defaults to "everything enabled" so these tests keep exercising the
    // business flow; a test that wants the gate closed overrides it.
    const fiscalGate = {
      isAreaEnabled: jest.fn().mockResolvedValue(true),
      isSubflowEnabled: jest.fn().mockResolvedValue(true),
      ...overrides.fiscalGate,
    };

    return {
      service: new InvoicingService(
        prisma as any,
        generator as any,
        eventEmitter,
        fiscalScope as any,
        retryQueue as any,
        fiscalGate as any,
        // Compuerta de emisión extraída a `InvoiceEmissionGateService` en el
        // commit `9cb5aff05`: `InvoicingService` ya no lleva el predicado, lo
        // delega. Se pasa permisiva porque ninguno de estos casos prueba la
        // compuerta en sí — la prueban `invoice-emission-gate.service.spec.ts`
        // y sus propios casos. Omitirla no da un fallo de aserción, da un
        // `TS2554` que tumba la suite entera y no aparece en el conteo de
        // `Tests:`, que es como pasó desapercibida.
        {
          assertAreaActive: jest.fn().mockResolvedValue(undefined),
          assertElectronicEmissionLive: jest.fn().mockResolvedValue(undefined),
        } as any,
        // El umbral 5 UVT no participa en ninguno de estos flujos; se pasa
        // desactivado para que el constructor quede completo sin alterarlos.
        {
          evaluate: jest.fn().mockResolvedValue({
            enforced: false,
            uvt_value: null,
            limit_cop: null,
            exceeds: false,
            year: new Date().getFullYear(),
          }),
          assertInvoiceNotRequired: jest.fn(),
        } as any,
        // Instancia REAL, no un doble: el motor aritmético es puro (sin Prisma,
        // sin contexto, sin HTTP) y mockearlo dejaría los importes que persiste
        // `create()` sin cubrir, que es exactamente el defecto que vino a
        // cerrar.
        new InvoiceCalculatorService(),
        // TRM: doble que NUNCA sale a la red. Ninguno de estos casos factura en
        // divisa, y una instancia real dejaría los tests dependiendo de que
        // datos.gov.co responda.
        {
          resolveExchangeRate: jest.fn().mockResolvedValue(null),
          getTrm: jest.fn().mockResolvedValue(null),
          ...overrides.trm,
        } as any,
        // Retenciones: por defecto NO hay ninguna resuelta, que es el caso de
        // una tienda sin conceptos configurados y el que estos flujos asumen.
        {
          resolveSuffered: jest.fn().mockResolvedValue({
            lines: [],
            uvt_value_used: 0,
            counterparty_type: null,
          }),
          // `resolveWithholdingAmount` ahora agrupa por tipo de operación
          // (Step 1, retención sufrida por bienes/servicios) y llama a
          // `resolveSufferedByOperation` en vez de `resolveSuffered`
          // directamente. Todos los casos de este archivo son
          // `support_document`/`support_adjustment_note` (`is_purchase_side`),
          // así que `resolveWithholdingAmount` nunca corre — este doble sólo
          // completa la forma del servicio real.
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
          persistWithholdingLines: jest.fn().mockResolvedValue(undefined),
          ...overrides.withholdingFlow,
        } as any,
      ),
      prisma,
      generator,
      eventEmitter,
      retryQueue,
      fiscalGate,
    };
  };

  it('requires an accepted original support document', async () => {
    const { service, generator } = createService({
      prisma: {
        invoices: {
          findFirst: jest.fn().mockResolvedValue({
            id: 100,
            invoice_number: 'DS100',
            invoice_type: 'support_document',
            status: 'validated',
            cufe: null,
          }),
        },
      },
    });

    await expect(
      RequestContextService.run(requestContext, () => service.create(dto)),
    ).rejects.toMatchObject({ errorCode: 'INVOICING_STATUS_002' });
    expect(generator.generateNextNumber).not.toHaveBeenCalled();
  });

  // QUI-683: el estado `accepted` solo no basta; sin el CUDS del original la
  // nota no tiene a qué referirse y no consume consecutivo.
  it('rejects an adjustment note over an accepted original without CUDS', async () => {
    const { service, generator, prisma } = createService({
      prisma: {
        invoices: {
          findFirst: jest.fn().mockResolvedValue({
            id: 100,
            invoice_number: 'DS100',
            invoice_type: 'support_document',
            status: 'accepted',
            cufe: null,
          }),
          create: jest.fn(),
        },
      },
    });

    await expect(
      RequestContextService.run(requestContext, () => service.create(dto)),
    ).rejects.toMatchObject({
      errorCode: 'INVOICING_STATUS_002',
      response: expect.objectContaining({
        details: expect.objectContaining({ has_cuds: false }),
      }),
    });
    expect(generator.generateNextNumber).not.toHaveBeenCalled();
    expect(prisma.invoices.create).not.toHaveBeenCalled();
  });

  it('blocks creation when the fiscal period is closed', async () => {
    const { service, generator } = createService({
      prisma: {
        // r5 H1: el cierre es el de Contabilidad (`fiscal_periods`).
        fiscal_periods: {
          findFirst: jest
            .fn()
            .mockResolvedValue({ id: 300, name: '2026-03' }),
        },
      },
    });

    await expect(
      RequestContextService.run(requestContext, () => service.create(dto)),
    ).rejects.toMatchObject({ errorCode: 'FISCAL_ACCOUNTING_BLOCKED' });
    expect(generator.generateNextNumber).not.toHaveBeenCalled();
  });

  it('links the adjustment note to the accepted original support document', async () => {
    const { service, prisma, generator } = createService();

    const result = await RequestContextService.run(requestContext, () =>
      service.create(dto),
    );

    expect(generator.generateNextNumber).toHaveBeenCalledWith({
      resolution_id: undefined,
      document_type: 'support_adjustment_note',
      accounting_entity_id: 77,
    });
    expect(prisma.invoices.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          invoice_number: 'NADS100',
          invoice_type: 'support_adjustment_note',
          related_invoice_id: 100,
          customer_name: 'Proveedor No Obligado',
          customer_tax_id: '123456789',
          customer_address: supplier.addresses,
        }),
      }),
    );
    expect(result.related_invoice_id).toBe(100);
  });

  // QUI-1382
  describe('datos propios del documento soporte', () => {
    const original = {
      id: 100,
      invoice_number: 'DS100',
      invoice_type: 'support_document',
      status: 'accepted',
      cufe: 'original-cuds',
      total_amount: 1000,
      expense_account_code: '519595',
    };
    const document: CreateInvoiceDto = {
      ...dto,
      invoice_type: 'support_document',
      related_invoice_id: undefined,
    };
    const concept = {
      id: 7,
      code: 'RF',
      name: 'Servicios',
      withholding_type: 'retefuente',
      account_code: null,
      rate: 0.04,
      min_uvt_threshold: 0,
      official_code: null,
      official_since: null,
    };
    const run = (service: InvoicingService, body: CreateInvoiceDto) =>
      RequestContextService.run(requestContext, () => service.create(body));

    it('guarda las retenciones elegidas sin contarlas todavía en la declaración', async () => {
      const persistWithholdingLines = jest.fn();
      const { service, prisma } = createService({
        prisma: { withholding_concepts: { findMany: jest.fn().mockResolvedValue([concept]) } },
        withholdingFlow: { persistWithholdingLines },
      });
      await run(service, { ...document, withholding_concept_ids: [7] });
      const { data } = prisma.invoices.create.mock.calls[0][0];
      expect(data.supplier_withholdings).toEqual([
        expect.objectContaining({ concept_id: 7, base: 1000, amount: 40, name: 'Servicios' }),
      ]);
      expect(Number(data.withholding_amount)).toBe(40);
      expect(persistWithholdingLines).not.toHaveBeenCalled();
    });

    describe('la ReteIVA sale solo del IVA', () => {
      const reteiva = { ...concept, name: 'ReteIVA', withholding_type: 'reteiva', rate: 0.15 };
      const withConcept = () =>
        createService({
          prisma: { withholding_concepts: { findMany: jest.fn().mockResolvedValue([reteiva]) } },
        });
      const inc = { tax_name: 'INC', tax_rate: 8, tax_type: 'inc' };
      const iva = { tax_name: 'IVA', tax_rate: 19, tax_type: 'iva' };
      const body = (taxes: unknown[]) =>
        ({
          ...document,
          taxes: undefined,
          withholding_concept_ids: [7],
          items: [{ description: 'Compra', quantity: 1, unit_price: 1_000_000, taxes }],
        }) as unknown as CreateInvoiceDto;

      it('con IVA y consumo retiene sobre el IVA', async () => {
        const { service, prisma } = withConcept();
        jest.spyOn(service as any, 'persistLineTaxes').mockResolvedValue(undefined);
        await run(service, body([iva, inc]));
        const { data } = prisma.invoices.create.mock.calls[0][0];
        expect(Number(data.tax_amount)).toBe(270_000);
        expect(data.supplier_withholdings).toEqual([
          expect.objectContaining({ base: 190_000, amount: 28_500 }),
        ]);
      });

      it('solo con consumo pide quitarla y no gasta número', async () => {
        const { service, generator } = withConcept();
        await expect(run(service, body([inc]))).rejects.toMatchObject({
          errorCode: 'INVOICING_VALIDATE_001',
        });
        expect(generator.generateNextNumber).not.toHaveBeenCalled();
      });

      it('al cambiar solo la fecha usa los impuestos guardados', async () => {
        const { service, prisma } = withConcept();
        prisma.invoices.findFirst.mockResolvedValue({
          ...original,
          status: 'draft',
          supplier_id: supplier.id,
          issue_date: new Date('2026-06-09T00:00:00.000Z'),
          subtotal_amount: 1_000_000,
          tax_amount: 270_000,
          total_amount: 1_270_000,
          invoice_items: [],
          invoice_taxes: [
            { tax_type: 'iva', tax_amount: 190_000 },
            { tax_type: 'inc', tax_amount: 80_000 },
          ],
          supplier_withholdings: [{ concept_id: 7 }],
        });
        prisma.invoices.update = jest.fn().mockResolvedValue({});
        await RequestContextService.run(requestContext, () =>
          service.update(100, { issue_date: '2026-06-10' } as never),
        );
        expect(prisma.invoices.update.mock.calls[0][0].data.supplier_withholdings).toEqual([
          expect.objectContaining({ base: 190_000, amount: 28_500 }),
        ]);
      });
    });

    it.each(['support_document', 'support_adjustment_note'] as const)(
      'sin código postal del proveedor residente no gasta número (%s, QUI-1549)',
      async (invoice_type) => {
        const { service, prisma, generator } = createService();
        prisma.suppliers.findFirst.mockResolvedValue({
          ...supplier,
          document_type: 'NIT',
          addresses: { ...supplier.addresses, postal_code: null },
        });
        await expect(
          run(service, { ...dto, invoice_type }),
        ).rejects.toMatchObject({ errorCode: 'INVOICING_SUPPORT_PO_001' });
        expect(generator.generateNextNumber).not.toHaveBeenCalled();
      },
    );

    it('un concepto de otra tienda no gasta número', async () => {
      const { service, generator } = createService({
        prisma: { withholding_concepts: { findMany: jest.fn().mockResolvedValue([]) } },
      });
      await expect(
        run(service, { ...document, withholding_concept_ids: [7] }),
      ).rejects.toMatchObject({ errorCode: 'INVOICING_WITHHOLDING_002' });
      expect(generator.generateNextNumber).not.toHaveBeenCalled();
    });

    it('un valor retenido sin concepto no se acepta ni gasta número', async () => {
      const { service, generator } = createService();
      await expect(
        run(service, { ...document, withholding_amount: 100 }),
      ).rejects.toMatchObject({ errorCode: 'INVOICING_WITHHOLDING_002' });
      expect(generator.generateNextNumber).not.toHaveBeenCalled();
    });

    it('la nota de ajuste lleva la cuenta del original', async () => {
      const { service, prisma } = createService();
      prisma.invoices.findFirst.mockResolvedValue(original);
      await run(service, dto);
      expect(prisma.invoices.create.mock.calls[0][0].data.expense_account_code).toBe('519595');
    });

    it('entre todas las notas no se ajusta más que el total del original', async () => {
      const { service, prisma, generator } = createService();
      prisma.invoices.findFirst.mockResolvedValue(original);
      prisma.invoices.aggregate = jest
        .fn()
        .mockResolvedValue({ _sum: { total_amount: 600 } });
      await expect(run(service, dto)).rejects.toMatchObject({
        errorCode: 'INVOICING_VALIDATE_001',
      });
      expect(generator.generateNextNumber).not.toHaveBeenCalled();
    });

    describe('corregir un rechazado', () => {
      const rejected = {
        ...original,
        status: 'rejected',
        supplier_id: supplier.id,
        issue_date: new Date('2026-06-09T00:00:00.000Z'),
        invoice_items: [],
        invoice_taxes: [],
      };
      const setup = (claimed: number, in_flight: unknown = null) => {
        const { service, prisma, generator } = createService();
        prisma.invoice_items = { ...prisma.invoice_items, deleteMany: jest.fn() };
        prisma.invoice_taxes = { ...prisma.invoice_taxes, deleteMany: jest.fn() };
        prisma.fiscal_transmissions = { findFirst: jest.fn().mockResolvedValue(in_flight) };
        prisma.$transaction = jest.fn((run: any) => run(prisma));
        prisma.invoices.findFirst.mockResolvedValue(rejected);
        prisma.invoices.updateMany = jest.fn().mockResolvedValue({ count: claimed });
        prisma.invoices.update = jest.fn().mockResolvedValue(rejected);
        const correct = (
          options?: { correct_support?: boolean },
          body: Record<string, unknown> = { notes: 'corregido' },
        ) =>
          RequestContextService.run(requestContext, () =>
            service.update(100, body as any, options),
          );
        return { prisma, generator, correct };
      };

      it('conserva el número y descarta el PDF anterior', async () => {
        const { prisma, generator, correct } = setup(1);
        await correct({ correct_support: true });
        expect(prisma.invoices.updateMany).toHaveBeenCalledWith({
          where: { id: 100, status: 'rejected' },
          data: expect.objectContaining({ pdf_url: null }),
        });
        expect(prisma.invoices.update.mock.calls[0][0].data.invoice_number).toBeUndefined();
        expect(generator.generateNextNumber).not.toHaveBeenCalled();
      });

      it('no pisa el documento si cambió mientras se corregía', async () => {
        const { prisma, correct } = setup(0);
        await expect(correct({ correct_support: true })).rejects.toMatchObject({
          errorCode: 'INVOICING_REJECTED_CORRECTION_001',
        });
        expect(prisma.invoices.update).not.toHaveBeenCalled();
      });

      it('no guarda nada si hay un envío en curso', async () => {
        const { prisma, correct } = setup(1, { id: 800 });
        await expect(correct({ correct_support: true })).rejects.toMatchObject({
          errorCode: 'FISCAL_SEND_IN_PROGRESS',
        });
        expect(prisma.invoices.update).not.toHaveBeenCalled();
      });

      it('quitar el IVA borra el impuesto guardado', async () => {
        const { prisma, correct } = setup(1);
        await correct(
          { correct_support: true },
          { items: [{ description: 'Flete', quantity: 1, unit_price: 1000, tax_amount: 0 }] },
        );
        expect(prisma.invoice_taxes.deleteMany).toHaveBeenCalledWith({
          where: { invoice_id: 100 },
        });
        const { data } = prisma.invoices.update.mock.calls[0][0];
        expect(Number(data.tax_amount)).toBe(0);
        expect(Number(data.total_amount)).toBe(1000);
        expect(data.invoice_taxes).toBeUndefined();
      });

      it('con el mes anterior cerrado se corrige con la fecha de hoy', async () => {
        const { prisma, correct } = setup(1);
        // Junio de 2026, el mes del documento, está cerrado.
        prisma.fiscal_periods.findFirst.mockImplementation(({ where }: any) => {
          const day = JSON.stringify(where);
          return Promise.resolve(
            day.includes('2026-06') ? { id: 1, name: 'Junio', status: 'closed' } : null,
          );
        });
        await expect(correct({ correct_support: true })).rejects.toBeDefined();
        await correct(
          { correct_support: true },
          { issue_date: '2026-07-10', notes: 'corregido' },
        );
        expect(prisma.invoices.update).toHaveBeenCalledTimes(1);
      });

      it('si nació de una orden de compra no cambia de proveedor', async () => {
        const { prisma, correct } = setup(1);
        prisma.invoices.findFirst.mockResolvedValue({ ...rejected, purchase_order_id: 9 });
        await expect(
          correct({ correct_support: true }, { supplier_id: 51 }),
        ).rejects.toMatchObject({ errorCode: 'INVOICING_VALIDATE_001' });
        expect(prisma.invoices.update).not.toHaveBeenCalled();
        await correct({ correct_support: true }, { supplier_id: supplier.id });
        expect(prisma.invoices.update).toHaveBeenCalledTimes(1);
      });

      it('la edición normal sigue sin tocar un rechazado', async () => {
        const { prisma, correct } = setup(1);
        await expect(correct()).rejects.toMatchObject({
          errorCode: 'INVOICING_REJECTED_CORRECTION_001',
        });
        expect(prisma.invoices.update).not.toHaveBeenCalled();
      });
    });
  });

  describe('findAll retry_status', () => {
    const invoices = [
      {
        id: 1,
        send_status: 'sent_error',
        transmission_status: 'error',
      },
      {
        id: 2,
        send_status: 'sent_ok',
        transmission_status: 'accepted',
      },
      {
        id: 3,
        send_status: 'sent_error',
        transmission_status: 'error',
      },
    ];

    const createListService = (retryMap: Map<number, any>) =>
      createService({
        prisma: {
          invoices: {
            findMany: jest.fn().mockResolvedValue(invoices),
            count: jest.fn().mockResolvedValue(invoices.length),
          },
        },
        retryQueue: {
          getRetryStatusByInvoiceIds: jest.fn().mockResolvedValue(retryMap),
        },
      });

    it('resolves retry_status in batch only for error/pending invoices, null otherwise', async () => {
      const retry_status = {
        status: 'pending',
        attempts: 1,
        max_attempts: 3,
        last_error: 'ETIMEDOUT',
        next_retry_at: new Date('2026-06-09T12:00:00.000Z'),
      };
      const { service, retryQueue } = createListService(
        new Map([[1, retry_status]]),
      );

      const result = await service.findAll({ page: 1, limit: 10 } as any);

      // One batch call with only the error/pending IDs of the page (no N+1).
      expect(retryQueue.getRetryStatusByInvoiceIds).toHaveBeenCalledTimes(1);
      expect(retryQueue.getRetryStatusByInvoiceIds).toHaveBeenCalledWith([
        1, 3,
      ]);

      expect(result.data[0].retry_status).toEqual(retry_status);
      // Accepted invoice: never queried, retry_status null.
      expect(result.data[1].retry_status).toBeNull();
      // Error invoice not present in the queue: retry_status null.
      expect(result.data[2].retry_status).toBeNull();
    });
  });
});

/**
 * D.4 revisitado — un contrato AIU puede facturar VARIOS servicios, así que el
 * documento admite N líneas `aiu_component: 'contrato'` (Modelo 1). Lo que
 * `recalculateDocument` sigue frenando es MEZCLAR el Modelo 1 con el Modelo 2
 * (líneas por componente), porque el primero lleva el AIU dentro del importe de
 * la línea y el segundo lo suma aparte: combinarlos contaría el mismo AIU dos
 * veces.
 *
 * Se instancia por prototipo, igual que
 * `invoicing.service.aiu-contrato-exclusivity.spec.ts`: `recalculateDocument`
 * sólo toca `this.calculator` y `this.applyTaxCatalogToLine` (que retorna
 * temprano con el catálogo vacío), y el `throw` ocurre antes de cualquier
 * lectura a Prisma. Levantar el grafo de dependencias mediría el grafo, no la
 * regla.
 */
describe('InvoicingService · N líneas Modelo 1 en un documento (D.4)', () => {
  /**
   * Superficie privada bajo prueba, declarada en vez de casteada a `any` para
   * que un cambio de firma de `recalculateDocument` rompa la compilación de
   * esta suite en lugar de dejarla verde midiendo otra cosa.
   */
  interface RecalculateHarness {
    calculator: InvoiceCalculatorService;
    logger: Pick<Logger, 'warn'>;
    recalculateDocument(
      items: CreateInvoiceItemDto[],
      snapshots: { price_unit_quantity?: number }[],
      label: string,
      aiu?: InvoiceCalculatorAiuInput,
    ): InvoiceCalculatorResult;
  }

  const buildHarness = (): RecalculateHarness => {
    const service = Object.create(
      InvoicingService.prototype,
    ) as RecalculateHarness;
    // Instancia REAL: el motor es puro y mockearlo dejaría sin cubrir las
    // divergencias que esta regla decide ignorar o traducir.
    service.calculator = new InvoiceCalculatorService();
    // El logger SÍ hace falta: `recalculateDocument` avisa por él cuando su
    // lectura de la mezcla y la del calculador no coinciden, y sin el doble esa
    // traza tumbaría el caso que debe pasar. El calculador ya NO reporta
    // `aiu_contrato_mutually_exclusive` por el mero conteo de líneas
    // «contrato» —esa es la regla que cambió—: sólo cuando de verdad se
    // mezclan los dos modelos.
    service.logger = { warn: jest.fn() };
    return service;
  };

  const aiu: InvoiceCalculatorAiuInput = {
    taxable_basis: 'aiu',
    components: {
      administracion: 6,
      imprevistos: 1,
      utilidad: 3,
    },
    components_basis: 'contract',
  };

  const item = (
    overrides: Partial<CreateInvoiceItemDto>,
  ): CreateInvoiceItemDto =>
    ({
      description: 'Servicio del contrato',
      quantity: 1,
      unit_price: 10_000_000,
      // Con impuesto declarado para que el caso no caiga en `INVOICING_AIU_004`
      // (componente gravable sin impuesto), que no es lo que estas pruebas
      // aíslan.
      taxes: [{ tax_name: 'IVA', tax_rate: 19, tax_type: 'iva' }],
      ...overrides,
    }) as CreateInvoiceItemDto;

  it('Modelo 1: dos líneas «contrato» en el mismo documento ya NO se rechazan', () => {
    const harness = buildHarness();
    const items = [
      item({ description: 'Aseo', aiu_component: 'contrato' }),
      item({ description: 'Vigilancia', aiu_component: 'contrato' }),
    ];

    expect(() =>
      harness.recalculateDocument(items, [], 'factura', aiu),
    ).not.toThrow();
  });

  it('Modelo 1: las dos líneas «contrato» conservan su propio importe (el total no se consolida)', () => {
    const harness = buildHarness();
    const items = [
      item({
        description: 'Aseo',
        aiu_component: 'contrato',
        unit_price: 2_328_800,
      }),
      item({
        description: 'Vigilancia',
        aiu_component: 'contrato',
        unit_price: 1_000_000,
      }),
    ];

    const result = harness.recalculateDocument(items, [], 'factura', aiu);

    expect(result.lines).toHaveLength(2);
    expect(result.lines[0].line_extension_amount.toString()).toBe('2328800.00');
    expect(result.lines[1].line_extension_amount.toString()).toBe('1000000.00');
  });

  it('Modelo 1 mezclado con Modelo 2 («contrato» + «utilidad») sigue devolviendo INVOICING_AIU_007', () => {
    const harness = buildHarness();
    const items = [
      item({ description: 'Aseo', aiu_component: 'contrato' }),
      item({ description: 'Utilidad', aiu_component: 'utilidad' }),
    ];

    let thrown: unknown;
    try {
      harness.recalculateDocument(items, [], 'factura', aiu);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(VendixHttpException);
    const failure = thrown as VendixHttpException;
    expect(failure.errorCode).toBe(ErrorCodes.INVOICING_AIU_007.code);
    // El mensaje nombra los DOS modelos y la línea infractora: sin eso el
    // operador no sabe cuál de los dos renglones corregir.
    expect(failure.message).toContain('Modelo 1');
    expect(failure.message).toContain('Modelo 2');
    expect(failure.message).toContain('La línea 2');
  });

  it('Modelo 1 mezclado con Modelo 2 se detecta aunque haya VARIAS líneas «contrato»', () => {
    // El calculador corta al contar más de una «contrato» y nunca llega a
    // reportar la mezcla; por eso `recalculateDocument` la deriva de los
    // `items` y no de las divergencias.
    const harness = buildHarness();
    const items = [
      item({ description: 'Aseo', aiu_component: 'contrato' }),
      item({ description: 'Vigilancia', aiu_component: 'contrato' }),
      item({ description: 'Administración', aiu_component: 'administracion' }),
    ];

    let thrown: unknown;
    try {
      harness.recalculateDocument(items, [], 'factura', aiu);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(VendixHttpException);
    expect((thrown as VendixHttpException).errorCode).toBe(
      ErrorCodes.INVOICING_AIU_007.code,
    );
    expect((thrown as VendixHttpException).message).toContain('La línea 3');
  });
});

/**
 * `getEcommerceInvoicingSettings()` — gemela de `getPosInvoicingSettings()`
 * (sin arnés propio hasta ahora). Se instancia por prototipo, igual que el
 * harness de D.4: el método sólo toca `this.prisma.store_settings.findFirst`
 * y el `RequestContextService` ambiental, así que levantar los otros ocho
 * parámetros del constructor mediría el grafo, no la regla.
 */
describe('InvoicingService.getEcommerceInvoicingSettings', () => {
  interface EcommerceSettingsHarness {
    prisma: {
      store_settings: { findFirst: jest.Mock };
    };
    logger: Pick<Logger, 'warn'>;
    getEcommerceInvoicingSettings(): Promise<{ auto_emit: boolean }>;
  }

  const requestContext = {
    user_id: 9,
    organization_id: 1,
    store_id: 2,
    is_super_admin: false,
    is_owner: true,
  };

  const buildHarness = (findFirstImpl: jest.Mock): EcommerceSettingsHarness => {
    const service = Object.create(
      InvoicingService.prototype,
    ) as EcommerceSettingsHarness;
    service.prisma = {
      store_settings: { findFirst: findFirstImpl },
    };
    service.logger = { warn: jest.fn() };
    return service;
  };

  const runWithSettings = (settings: Record<string, any> | null) => {
    const findFirst = jest
      .fn()
      .mockResolvedValue(settings === null ? null : { settings });
    const harness = buildHarness(findFirst);
    return {
      harness,
      findFirst,
      result: RequestContextService.run(requestContext, () =>
        harness.getEcommerceInvoicingSettings(),
      ),
    };
  };

  it('invoicing.ecommerce.auto_emit === false → devuelve false', async () => {
    const { result, findFirst } = runWithSettings({
      invoicing: { ecommerce: { auto_emit: false } },
    });

    await expect(result).resolves.toEqual({ auto_emit: false });
    expect(findFirst).toHaveBeenCalledWith({
      where: { store_id: 2 },
      select: { settings: true },
    });
  });

  it('invoicing.ecommerce.auto_emit === true gana aunque receipts.auto_issue_invoice sea false', async () => {
    const { result } = runWithSettings({
      invoicing: { ecommerce: { auto_emit: true } },
      receipts: { auto_issue_invoice: false },
    });

    await expect(result).resolves.toEqual({ auto_emit: true });
  });

  it('sin bloque invoicing, con receipts.auto_issue_invoice === false → fallback legado en false', async () => {
    const { result } = runWithSettings({
      receipts: { auto_issue_invoice: false },
    });

    await expect(result).resolves.toEqual({ auto_emit: false });
  });

  it('sin bloque invoicing y sin receipts.auto_issue_invoice → default false (solo emite quien lo enciende)', async () => {
    const { result } = runWithSettings({});

    await expect(result).resolves.toEqual({ auto_emit: false });
  });

  it('auto_emit escrito como la cadena "false" no se acepta → cae al legado/default', async () => {
    const { result } = runWithSettings({
      invoicing: { ecommerce: { auto_emit: 'false' as unknown as boolean } },
      receipts: { auto_issue_invoice: false },
    });

    // El booleano explícito no es tal (es un string): el legado manda.
    await expect(result).resolves.toEqual({ auto_emit: false });
  });

  it('sin store_id en el contexto ALS → devuelve el fallback sin consultar Prisma', async () => {
    const findFirst = jest.fn();
    const harness = buildHarness(findFirst);

    const result = await RequestContextService.run(
      { ...requestContext, store_id: undefined },
      () => harness.getEcommerceInvoicingSettings(),
    );

    expect(result).toEqual({ auto_emit: false });
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('si Prisma lanza, devuelve el fallback y NO propaga la excepción', async () => {
    const findFirst = jest.fn().mockRejectedValue(new Error('P2010'));
    const harness = buildHarness(findFirst);

    const result = await RequestContextService.run(requestContext, () =>
      harness.getEcommerceInvoicingSettings(),
    );

    expect(result).toEqual({ auto_emit: false });
    expect(findFirst).toHaveBeenCalledWith({
      where: { store_id: 2 },
      select: { settings: true },
    });
  });
});

describe('InvoicingService.getPosInvoicingSettings — default off', () => {
  interface PosSettingsHarness {
    prisma: { store_settings: { findFirst: jest.Mock } };
    logger: Pick<Logger, 'warn'>;
    getPosInvoicingSettings(): Promise<{ auto_emit: boolean; on_failure: string }>;
  }

  const ctx = {
    user_id: 9,
    organization_id: 1,
    store_id: 2,
    is_super_admin: false,
    is_owner: true,
  };

  const run = (settings: Record<string, any>) => {
    const service = Object.create(InvoicingService.prototype) as PosSettingsHarness;
    service.prisma = {
      store_settings: { findFirst: jest.fn().mockResolvedValue({ settings }) },
    };
    service.logger = { warn: jest.fn() };
    return RequestContextService.run(ctx, () => service.getPosInvoicingSettings());
  };

  it('a store that never set invoicing.pos.auto_emit does not auto-emit', async () => {
    await expect(run({})).resolves.toEqual({ auto_emit: false, on_failure: 'queue' });
  });

  it('a store that explicitly turned it on keeps auto-emitting', async () => {
    await expect(run({ invoicing: { pos: { auto_emit: true } } })).resolves.toEqual({
      auto_emit: true,
      on_failure: 'queue',
    });
  });
});

describe('InvoicingService.refreshOrderDraftPaymentMeans (cod-auto-invoicing S2)', () => {
  interface RefreshHarness {
    prisma: {
      invoices: { findFirst: jest.Mock; update: jest.Mock };
      orders: { findFirst: jest.Mock };
    };
    resolveCreditDueDate: jest.Mock;
    refreshOrderDraftPaymentMeans(invoice_id: number, order_id: number): Promise<void>;
  }

  const paidByTransfer = {
    id: 40,
    payment_form: null,
    payments: [
      {
        state: 'succeeded',
        amount: 100000,
        store_payment_method: {
          display_name: 'Transferencia',
          system_payment_method: { dian_code: '47', display_name: 'Transferencia' },
        },
      },
    ],
  };

  const build = (invoice: Record<string, unknown> | null, order: unknown) => {
    const h = Object.create(InvoicingService.prototype) as RefreshHarness;
    h.prisma = {
      invoices: {
        findFirst: jest.fn().mockResolvedValue(invoice),
        update: jest.fn().mockResolvedValue({}),
      },
      orders: { findFirst: jest.fn().mockResolvedValue(order) },
    };
    h.resolveCreditDueDate = jest.fn().mockResolvedValue(null);
    return h;
  };

  it('a checkout draft born as credit without due date goes out cash with the real means once paid', async () => {
    const h = build(
      {
        id: 7,
        status: 'draft',
        payment_form: '2',
        payment_means_code: '1',
        customer_tax_id: '1020304050',
        due_date: null,
      },
      paidByTransfer,
    );

    await h.refreshOrderDraftPaymentMeans(7, 40);

    expect(h.prisma.invoices.update).toHaveBeenCalledWith({
      where: { id: 7 },
      data: { payment_form: '1', payment_means_code: '47', due_date: null },
    });
  });

  it('keeps the Consumidor final cash «Acuerdo mutuo» draft untouched', async () => {
    const h = build(
      {
        id: 8,
        status: 'draft',
        payment_form: '1',
        payment_means_code: 'ZZZ',
        customer_tax_id: '222222222222',
        due_date: null,
      },
      paidByTransfer,
    );

    await h.refreshOrderDraftPaymentMeans(8, 40);

    expect(h.prisma.orders.findFirst).not.toHaveBeenCalled();
    expect(h.prisma.invoices.update).not.toHaveBeenCalled();
  });

  it('never rewrites a document already sent', async () => {
    const h = build(
      { id: 9, status: 'sent', payment_form: '2', payment_means_code: '1', customer_tax_id: 'x', due_date: null },
      paidByTransfer,
    );

    await h.refreshOrderDraftPaymentMeans(9, 40);

    expect(h.prisma.invoices.update).not.toHaveBeenCalled();
  });

  it('a credit order keeps credit and gets the receivable due date', async () => {
    const due = new Date('2026-11-27T00:00:00Z');
    const h = build(
      { id: 10, status: 'draft', payment_form: '2', payment_means_code: 'ZZZ', customer_tax_id: '1', due_date: null },
      { id: 41, payment_form: '2', payments: [] },
    );
    h.resolveCreditDueDate.mockResolvedValue(due);

    await h.refreshOrderDraftPaymentMeans(10, 41);

    expect(h.prisma.invoices.update).toHaveBeenCalledWith({
      where: { id: 10 },
      data: { payment_form: '2', payment_means_code: 'ZZZ', due_date: due },
    });
  });
});
