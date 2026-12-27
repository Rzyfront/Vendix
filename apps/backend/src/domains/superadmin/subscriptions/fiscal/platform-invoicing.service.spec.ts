import { PlatformInvoicingService } from './platform-invoicing.service';
import { computeNitDv } from '../../../../common/utils/nit.util';

/**
 * Step 8 (order-truth-and-invoice-tz-plan.md) — `mapToStoreCreateInvoiceDto`
 * fechaba la factura con `new Date().toISOString().slice(0, 10)`: fecha
 * civil de UTC, no la de la plataforma (`PLATFORM_TIMEZONE`). Ahora usa
 * `localDateString(new Date(), PLATFORM_TIMEZONE)`.
 *
 * `mapToStoreCreateInvoiceDto` sólo depende de otros métodos PUROS de la
 * misma clase (`mapTenantToCustomerFields`, `mapLineToStoreLine`,
 * `taxNameCatalog`) — ninguno toca `this.prisma` ni ningún servicio
 * inyectado. `Object.create(PlatformInvoicingService.prototype)` evita
 * tener que mockear los 8 constructor params de la fachada (patrón ya usado
 * en `dian-signing-instant.spec.ts` para `DianDirectProvider`).
 */
describe('PlatformInvoicingService.mapToStoreCreateInvoiceDto — fecha en zona de plataforma', () => {
  const service = Object.create(PlatformInvoicingService.prototype) as any;

  const validTenant = {
    kind: 'store',
    id: 1,
    legal_name: 'Tenant Demo SAS',
    tax_id: '900123456',
    tax_id_dv: '1',
  };

  it('fecha la factura con la fecha civil de HOY en la zona de la plataforma (YYYY-MM-DD)', () => {
    const dto = service.mapToStoreCreateInvoiceDto({ items: [] }, validTenant);

    // PLATFORM_TIMEZONE === DEFAULT_STORE_TIMEZONE (America/Bogota, UTC-5).
    // Cerca de medianoche UTC el día civil en Bogotá puede ir un día detrás
    // del de UTC — por eso se compara contra el mismo cálculo, no contra
    // `new Date().toISOString().slice(0, 10)` (el bug que este test cierra).
    const expected = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Bogota',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());

    expect(dto.issue_date).toBe(expected);
    expect(dto.issue_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe('PlatformInvoicingService — identidad del cliente externo (release 921)', () => {
  const upsert = jest.fn();
  const createPlatformInvoice = jest.fn();
  let service: PlatformInvoicingService;

  beforeEach(() => {
    jest.clearAllMocks();
    upsert.mockResolvedValue({ id: 1 });
    createPlatformInvoice.mockResolvedValue({
      transmission_id: 10,
      fiscal_number: 'FV10',
      accepted: true,
      transmission_status: 'accepted',
      dian_status: 'accepted',
      cufe: 'cufe',
      error_message: null,
    });
    service = new PlatformInvoicingService(
      { platform_customers: { upsert } } as never,
      null as never,
      null as never,
      null as never,
      null as never,
      { createPlatformInvoice } as never,
      null as never,
      null as never,
      null as never,
    );
  });

  const emit = (customer: Record<string, unknown>) => service.createSalesInvoice({
    organizationId: 1,
    accountingEntityId: 1,
    dianConfigurationId: 1,
    actorUserId: 1,
    dto: {
      customer: {
        kind: 'external',
        legal_name: 'Adquiriente SAS',
        tax_id: '900123456',
        email: 'compras@adquiriente.co',
        ...customer,
      },
      items: [{ description: 'Suscripción', quantity: 1, unit_price: 100 }],
    },
  });

  it.each(['900.123.456-8', ' 900123456 ', '900123456-0'])(
    'normaliza %s a la misma clave y calcula DV, nunca usa el digitado ni default 0',
    async (tax_id) => {
      await emit({ tax_id });
      expect(upsert.mock.calls[0][0]).toMatchObject({
        where: { document_type_tax_id: { document_type: '31', tax_id: '900123456' } },
        create: { tax_id: '900123456', tax_id_dv: computeNitDv('900123456') },
        update: { tax_id_dv: computeNitDv('900123456') },
      });
      expect(createPlatformInvoice.mock.calls[0][0].customer).toMatchObject({
        tax_id: '900123456',
        tax_id_dv: computeNitDv('900123456'),
      });
    },
  );

  it('CC de diez dígitos no pierde su último dígito y no exige ni persiste DV', async () => {
    await emit({ tax_id: '1.020.304.050', document_type: 'CC', tax_id_dv: '0' });
    expect(upsert.mock.calls[0][0]).toMatchObject({
      where: { document_type_tax_id: { document_type: '13', tax_id: '1020304050' } },
      create: { tax_id: '1020304050', tax_id_dv: null },
    });
    expect(createPlatformInvoice.mock.calls[0][0].customer).toMatchObject({
      document_type: '13', tax_id: '1020304050', tax_id_dv: '',
    });
  });

  it('los defaults para emitir no sobrescriben campos fiscales buenos no elegidos', async () => {
    await emit({});
    const { create, update } = upsert.mock.calls[0][0];
    expect(create).toMatchObject({
      person_type: '2', tax_regime_code: '49', fiscal_responsibilities: ['R-99-PN'],
    });
    expect(update).not.toHaveProperty('person_type');
    expect(update).not.toHaveProperty('tax_regime_code');
    expect(update).not.toHaveProperty('fiscal_responsibilities');
    expect(update).not.toHaveProperty('phone');
    expect(update).not.toHaveProperty('address_line');
  });

  it('persiste los campos fiscales cuando el operador sí los eligió', async () => {
    await emit({
      person_type: '1', tax_regime_code: '48', fiscal_responsibilities: ['O-48', 'O-13'],
    });
    expect(upsert.mock.calls[0][0].update).toMatchObject({
      person_type: '1', tax_regime_code: '48', fiscal_responsibilities: ['O-48', 'O-13'],
    });
  });

  it('no borra valores opcionales guardados con cadenas o listas vacías', async () => {
    await emit({
      person_type: '', tax_regime_code: '  ', fiscal_responsibilities: [],
      phone: '', address: { line: ' ' },
    });
    const { update } = upsert.mock.calls[0][0];
    for (const field of [
      'person_type', 'tax_regime_code', 'fiscal_responsibilities', 'phone', 'address_line',
    ]) expect(update).not.toHaveProperty(field);
  });

  it('rechaza documento sin dígitos antes de emitir o recordar el cliente', async () => {
    await expect(emit({ tax_id: '...- ' })).rejects.toMatchObject({
      errorCode: 'SYS_VALIDATION_001',
    });
    expect(createPlatformInvoice).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
  });
});

describe('PlatformInvoicingService.enrichNoteRows', () => {
  const { PlatformInvoicingService: Svc } = require('./platform-invoicing.service');

  it('adds the original number and the note total to note rows only', async () => {
    const prismaClient = {
      fiscal_transmissions: {
        findMany: jest.fn().mockResolvedValue([{ id: 5, document_number: 'FV5' }]),
      },
      fiscal_evidences: {
        findMany: jest.fn().mockResolvedValue([
          {
            fiscal_transmission_id: 8,
            metadata: { kind: 'platform_invoice_snapshot', totals: { total: 119 } },
          },
        ]),
      },
    };
    const rows = [
      { id: 8, source_type: 'platform_credit_note', document_type: 'credit_note', related_transmission_id: 5, total: null },
      { id: 5, source_type: 'platform_invoice', document_type: 'sales_invoice', total: '238.00' },
    ];
    const out = await Svc.prototype.enrichNoteRows.call({ prismaClient }, rows);
    expect(out[0]).toMatchObject({
      related_transmission_id: 5,
      related_document_number: 'FV5',
      total: '119.00',
    });
    expect(out[1]).toMatchObject({
      related_transmission_id: null,
      related_document_number: null,
      total: '238.00',
    });
  });
});

/** QUI-1208 — la lista propone la tarifa que rige en la fecha de la factura. */
describe('PlatformInvoicingService.listWithholdingConceptsForPlatform — tabla oficial', () => {
  const row = (over: Record<string, unknown>) => ({
    id: 1,
    code: 'RTE',
    name: 'Compras',
    rate: '0.0250',
    withholding_type: 'retefuente',
    account_code: null,
    min_uvt_threshold: '27',
    official_code: null,
    official_since: null,
    ...over,
  });
  const official = {
    id: 90,
    code: 'compras',
    name: 'Compras generales',
    data: {
      concept_type: 'retefuente',
      withholding_type: 'retefuente',
      applies_to: 'purchase',
      operation: 'purchases',
      rate: 0.03,
      min_uvt_threshold: 10,
    },
    effective_from: new Date('2026-01-01T00:00:00.000Z'),
    source_ref: null,
    source_url: null,
  };
  const findVersions = jest.fn();
  const list = (rows: unknown[], on_date?: string) => {
    const service = new PlatformInvoicingService(
      {
        withholding_concepts: { findMany: jest.fn().mockResolvedValue(rows) },
        official_fiscal_versions: { findMany: findVersions },
        uvt_values: { findMany: jest.fn().mockResolvedValue([]) },
        official_uvt_values: {
          findFirst: jest.fn().mockResolvedValue({ year: 2026, value_cop: 50000 }),
        },
      } as never,
      ...(Array(8).fill(null) as [never, never, never, never, never, never, never, never]),
    );
    return service.listWithholdingConceptsForPlatform(1, on_date);
  };

  beforeEach(() => findVersions.mockReset().mockResolvedValue([official]));

  const linked = row({
    official_code: 'compras',
    official_since: new Date('2026-12-20T00:00:00.000Z'),
  });

  it('un concepto que sigue la tabla trae la tarifa y la base mínima oficiales', async () => {
    const { data } = await list([linked], '2026-12-24');
    expect(data[0]).toMatchObject({
      rate: 0.03,
      min_uvt_threshold: 10,
      min_base: 500000,
    });
    expect(data[0]).not.toHaveProperty('official_code');
    expect(findVersions.mock.calls[0][0].where.effective_from).toEqual({
      lte: new Date('2026-12-24T00:00:00.000Z'),
    });
  });

  it('con una fecha anterior a la aceptación conserva la tarifa propia', async () => {
    const { data } = await list([linked], '2026-12-19');
    expect(data[0]).toMatchObject({ rate: 0.025, min_uvt_threshold: 27 });
  });

  it('un concepto propio no cambia ni consulta la tabla', async () => {
    const { data } = await list([row({})]);
    expect(data).toEqual([
      {
        id: 1,
        code: 'RTE',
        name: 'Compras',
        rate: 0.025,
        withholding_type: 'retefuente',
        account_code: null,
        min_uvt_threshold: 27,
        min_base: 1350000,
      },
    ]);
    expect(findVersions).not.toHaveBeenCalled();
  });

  it('rechaza una fecha que no existe', async () => {
    await expect(list([linked], '2027-02-30')).rejects.toMatchObject({
      errorCode: 'OFFICIAL_FISCAL_INVALID',
    });
  });
});
