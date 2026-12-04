import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '@common/errors';
import { SettingsService } from './settings.service';

/**
 * Como aliado (organización API_PARTNER) en la ficha fiscal de un comercio,
 * quiero que cambiar su NIT a uno que ya tiene otro de mis comercios (u otro
 * aliado) responda el mismo 409 que el alta, para no terminar con dos comercios
 * del mismo NIT por la puerta de la edición.
 *
 * Camino: `PATCH /organization/settings/fiscal-data?store_id=<id>` →
 * `SettingsService.updateFiscalDataWithCalendar` (rama tienda).
 */
describe('SettingsService — NIT único por aliado al editar la identidad fiscal', () => {
  const ORG_ID = 10;
  const OTHER_PARTNER_ORG_ID = 99;
  const STANDARD_ORG_ID = 20;
  const STORE_ID = 55;
  const DUPLICATE_MESSAGE = 'Ya tienes un comercio con este NIT.';
  const OTHER_PARTNER_MESSAGE =
    'Este comercio ya está con otro aliado. El cambio lo hace soporte de Vendix.';

  type Store = { id: number; organization_id: number; tax_id: string | null };

  const accountTypes: Record<number, string> = {
    [ORG_ID]: 'API_PARTNER',
    [OTHER_PARTNER_ORG_ID]: 'API_PARTNER',
    [STANDARD_ORG_ID]: 'MULTI_STORE_ORG',
  };

  let stores: Store[];
  let db: any;
  let tx: any;
  let prisma: any;
  let service: SettingsService;

  // Evalúa los `where` que usan el servicio y el helper sobre `stores`.
  const matches = (store: Store, where: Record<string, any>) =>
    Object.entries(where).every(([key, cond]) => {
      if (key === 'organizations') {
        return accountTypes[store.organization_id] === cond.account_type;
      }
      if (key === 'is_active') return true;
      const value = (store as any)[key];
      if (cond && typeof cond === 'object' && 'not' in cond) {
        return value !== cond.not;
      }
      return value === cond;
    });

  const storesClient = (rows: () => Store[]) => ({
    findFirst: jest.fn(async ({ where }: any) => {
      const row = rows().find((s) => matches(s, where));
      return row ? { id: row.id, tax_id: row.tax_id } : null;
    }),
    update: jest.fn().mockResolvedValue({}),
  });

  const useOrg = (organizationId: number) =>
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ organization_id: organizationId } as any);

  beforeEach(() => {
    stores = [
      { id: STORE_ID, organization_id: ORG_ID, tax_id: '800111222' },
      { id: 56, organization_id: ORG_ID, tax_id: '900123456' },
      { id: 70, organization_id: OTHER_PARTNER_ORG_ID, tax_id: '811000111' },
      { id: 80, organization_id: STANDARD_ORG_ID, tax_id: '800111222' },
      { id: 81, organization_id: STANDARD_ORG_ID, tax_id: '900123456' },
    ];
    db = {
      stores: storesClient(() => stores),
      organizations: {
        findUnique: jest.fn(async ({ where }: any) => ({
          account_type: accountTypes[where.id],
        })),
      },
      store_settings: {
        findUnique: jest.fn().mockResolvedValue({ id: 1, settings: {} }),
        upsert: jest.fn().mockResolvedValue({}),
      },
    };
    tx = {
      $executeRawUnsafe: jest.fn().mockResolvedValue(1),
      stores: storesClient(() => stores),
      store_settings: { upsert: jest.fn().mockResolvedValue({}) },
    };
    prisma = {
      withoutScope: jest.fn(() => db),
      $transaction: jest.fn(async (fn: any) => fn(tx)),
    };
    const fiscalScope = {
      requireFiscalScope: jest.fn().mockResolvedValue('STORE'),
    };
    service = new SettingsService(
      prisma,
      { logUpdate: jest.fn() } as any,
      {} as any,
      fiscalScope as any,
      {} as any,
    );
    useOrg(ORG_ID);
  });

  afterEach(() => jest.restoreAllMocks());

  const patch = (nit: string, storeId = STORE_ID) =>
    service.updateFiscalDataWithCalendar({ nit, nit_type: 'NIT' }, storeId);

  const expectNothingWritten = () => {
    expect(db.store_settings.upsert).not.toHaveBeenCalled();
    expect(tx.store_settings.upsert).not.toHaveBeenCalled();
    expect(db.stores.update).not.toHaveBeenCalled();
    expect(tx.stores.update).not.toHaveBeenCalled();
  };

  it('NIT ya usado por otro comercio de la misma organización: 409 con el mismo mensaje del alta y no guarda nada', async () => {
    const err = await patch('900.123.456-7').catch((e) => e);

    expect(err).toBeInstanceOf(VendixHttpException);
    expect(err.getStatus()).toBe(409);
    expect(err.errorCode).toBe('API_PARTNER_MERCHANT_DUPLICATE');
    expect(err.getResponse().message).toBe(DUPLICATE_MESSAGE);
    expectNothingWritten();
  });

  it('NIT ya en un comercio de otro aliado: 409 de otro aliado y no guarda nada', async () => {
    const err = await patch('811000111').catch((e) => e);

    expect(err.getStatus()).toBe(409);
    expect(err.errorCode).toBe('API_PARTNER_MERCHANT_OTHER_PARTNER');
    expect(err.getResponse().message).toBe(OTHER_PARTNER_MESSAGE);
    expectNothingWritten();
  });

  it('NIT libre: guarda (200) bajo el bloqueo de organización + NIT, con el NIT normalizado', async () => {
    const result = await patch('901.555.666-1');

    expect(result.fiscal_data).toEqual(
      expect.objectContaining({ nit: '901.555.666-1' }),
    );
    expect(tx.$executeRawUnsafe).toHaveBeenCalledWith(
      'SELECT pg_advisory_xact_lock(hashtext($1))',
      `api_partner_merchant_nit:${ORG_ID}:901555666`,
    );
    expect(tx.stores.update).toHaveBeenCalledWith({
      where: { id: STORE_ID },
      data: expect.objectContaining({ tax_id: '901555666' }),
    });
    expect(tx.store_settings.upsert).toHaveBeenCalled();
    // Bloqueo antes de re-verificar y de escribir.
    expect(tx.$executeRawUnsafe.mock.invocationCallOrder[0]).toBeLessThan(
      tx.stores.findFirst.mock.invocationCallOrder[0],
    );
  });

  it('edición simultánea: otro comercio tomó el NIT antes del bloqueo → 409 y no escribe', async () => {
    // Pasa la verificación previa; dentro de la transacción ya existe.
    tx.stores = storesClient(() => [
      ...stores,
      { id: 57, organization_id: ORG_ID, tax_id: '901555666' },
    ]);

    const err = await patch('901555666').catch((e) => e);

    expect(err.getStatus()).toBe(409);
    expect(err.getResponse().message).toBe(DUPLICATE_MESSAGE);
    expectNothingWritten();
  });

  it('mismo NIT que ya tiene la tienda: guarda sin verificar ni bloquear (no es un cambio de NIT)', async () => {
    stores.push({ id: 58, organization_id: ORG_ID, tax_id: '800111222' });

    await patch('800.111.222');

    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(db.stores.update).toHaveBeenCalledWith({
      where: { id: STORE_ID },
      data: expect.objectContaining({ tax_id: '800111222' }),
    });
  });

  it('organización que no es aliado: sin cambio de comportamiento, guarda aunque otra tienda tenga el NIT', async () => {
    useOrg(STANDARD_ORG_ID);

    await patch('900.123.456-7', 80);

    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(db.stores.update).toHaveBeenCalledWith({
      where: { id: 80 },
      data: expect.objectContaining({ tax_id: '900123456' }),
    });
  });
});
