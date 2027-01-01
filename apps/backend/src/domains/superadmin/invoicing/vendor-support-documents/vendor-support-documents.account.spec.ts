import { VendorSupportDocumentsService } from './vendor-support-documents.service';

/**
 * r9 H3 — Como superadmin, quiero que la cuenta que elijo para un documento
 * soporte de la plataforma sea una auxiliar activa de gasto o costo del plan
 * de la plataforma, porque es la cuenta donde se contabiliza el gasto al
 * aprobarlo (no solo un código que exista).
 */
describe('VendorSupportDocumentsService · cuenta del documento soporte (r9 H3)', () => {
  const ACCOUNTS = [
    { code: '513530', name: 'Energía Eléctrica', is_active: true, accepts_entries: true, accounting_entity_id: 5 },
    { code: '5135', name: 'Servicios', is_active: true, accepts_entries: false, accounting_entity_id: 5 },
    { code: '413505', name: 'Venta de Mercancías', is_active: true, accepts_entries: true, accounting_entity_id: 5 },
    { code: '519530', name: 'Útiles y papelería', is_active: true, accepts_entries: true, accounting_entity_id: null },
  ];

  const build = () => {
    const create = jest.fn(async ({ data }: any) => ({ id: 1, ...data }));
    const db = {
      chart_of_accounts: {
        findFirst: jest.fn(async ({ where }: any) =>
          ACCOUNTS.find(
            (a) => a.code === where.code && a.accounting_entity_id === where.accounting_entity_id,
          ) ?? null,
        ),
      },
      vendor_support_documents: {
        create,
        findFirst: jest.fn().mockResolvedValue({ id: 1, organization_id: 1, status: 'pending' }),
      },
      fiscal_transmissions: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const service = new VendorSupportDocumentsService(
      { withoutScope: () => db } as any,
      { getPlatformContext: jest.fn().mockResolvedValue({ organization_id: 1, accounting_entity_id: 5 }) } as any,
      {} as any,
      { emitAsync: jest.fn() } as any,
    );
    return { service, create };
  };

  const dto = (account_code: string) =>
    ({
      vendor_document_type: '31',
      vendor_nit: '900123456',
      vendor_name: 'Proveedor SAS',
      vendor_person_type: '1',
      vendor_country_code: 'CO',
      vendor_city_code: '05001',
      vendor_address: 'Calle 10 # 20-30',
      vendor_postal_code: '050021',
      invoice_number: 'FV-1',
      issue_date: '2026-06-01',
      items: [{ description: 'Energía', quantity: 1, unit_price: 100000 }],
      tax_rate: 0,
      payment_form: '1',
      payment_means_code: '47',
      account_code,
    }) as any;

  it.each([
    ['una auxiliar de gasto de la plataforma', '513530'],
    ['una auxiliar heredada sin entidad', '519530'],
  ])('guarda con %s', async (_c, code) => {
    const { service, create } = build();
    await service.create(dto(code), 9);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ account_code: code }) }),
    );
  });

  it.each([
    ['de agrupación', '5135', 'es de agrupación'],
    ['de ingreso', '413505', 'debe ser una cuenta de gasto o costo'],
    ['inexistente', '519999', 'no existe en el plan de cuentas'],
  ])('rechaza una cuenta %s con 400 y no guarda', async (_c, code, text) => {
    const { service, create } = build();
    const error: any = await service.create(dto(code), 9).catch((e) => e);
    expect(error.getStatus()).toBe(400);
    expect(JSON.stringify(error.getResponse())).toContain('ACC_ENTITY_ACCOUNT_001');
    expect(error.message).toContain('El documento soporte no se guardó');
    expect(error.message).toContain(text);
    expect(create).not.toHaveBeenCalled();
  });
});
