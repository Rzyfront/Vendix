import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { DianTestService } from '../dian-config/dian-test.service';
import { DianDirectProvider } from './dian-direct/dian-direct.provider';
import { FiscalProductionReadinessService } from './fiscal-production-readiness.service';

/**
 * Como dueño de una tienda que factura con su propio NIT, quiero que mis
 * facturas salgan con la dirección de mi negocio y nunca con la de un cliente,
 * aunque el cajero guarde una dirección de facturación principal desde el POS.
 *
 * El doble aplica `where`, `orderBy` y `take` de la consulta real de cada lector.
 */
interface Row {
  id: number;
  user_id: number | null;
  type: string;
  is_primary: boolean;
  address_line1: string;
  city: string;
  state_province: string;
  municipality_code: string;
  postal_code: string;
  phone_number: string;
}

const CUSTOMER: Row = {
  id: 1,
  user_id: 101,
  type: 'billing',
  is_primary: true,
  address_line1: 'Casa del cliente',
  city: 'Medellín',
  state_province: 'Antioquia',
  municipality_code: '05001',
  postal_code: '050001',
  phone_number: '3000000000',
};
const STORE: Row = {
  id: 2,
  user_id: null,
  type: 'billing',
  is_primary: false,
  address_line1: 'Local de la tienda',
  city: 'Yopal',
  state_province: 'Casanare',
  municipality_code: '85001',
  postal_code: '850001',
  phone_number: '3111111111',
};

const NIT = '900123456';
const INCOMPLETE = { errorCode: ErrorCodes.FISCAL_IDENTITY_INCOMPLETE.code };

/** Entidad STORE sin municipio ni departamento en `fiscal_data`. */
function entityReader(rows: Row[]) {
  return jest.fn(async (args: any) => {
    const { where, take } = (args.include ?? args.select).store.include.addresses;
    const addresses = rows
      .filter((r) =>
        Object.entries(where).every(([k, v]) => r[k as keyof Row] === v),
      )
      .sort(
        (a, b) => Number(b.is_primary) - Number(a.is_primary) || a.id - b.id,
      )
      .slice(0, take);
    return {
      id: 5,
      fiscal_scope: 'STORE',
      name: 'Licores',
      legal_name: 'Licores SAS',
      organization: {
        legal_name: 'Licores SAS',
        name: 'Licores',
        email: 'a@b.co',
        phone: null,
        organization_settings: null,
        addresses: [],
      },
      store: {
        store_settings: {
          settings: { fiscal_data: { nit: NIT, legal_name: 'Licores SAS' } },
        },
        addresses,
      },
    };
  });
}

describe('El emisor DIAN nunca sale de la dirección de un cliente', () => {
  afterEach(() => jest.restoreAllMocks());

  describe('factura electrónica (DianDirectProvider)', () => {
    const load = (rows: Row[]) => {
      const prisma = {
        withoutScope: () => ({
          accounting_entities: { findFirst: entityReader(rows) },
        }),
      };
      const provider = new (DianDirectProvider as any)(prisma);
      return provider.loadIssuerData({
        id: 27,
        organization_id: 1,
        accounting_entity_id: 5,
        nit: NIT,
        configuration_type: 'invoicing',
        environment: 'test',
      });
    };

    it('usa la de la tienda aunque la del cliente sea la principal', async () => {
      const issuer = JSON.stringify(await load([CUSTOMER, STORE]));
      expect(issuer).toContain(STORE.address_line1);
      expect(issuer).toContain(STORE.phone_number);
      expect(issuer).not.toContain(CUSTOMER.address_line1);
      expect(issuer).not.toContain(CUSTOMER.phone_number);
    });

    it('sin dirección propia pide completar los datos, no usa la del cliente', async () => {
      await expect(load([CUSTOMER])).rejects.toMatchObject(INCOMPLETE);
    });
  });

  describe('revisión previa a emitir (FiscalProductionReadinessService)', () => {
    const check = (rows: Row[]) => {
      const prisma = {
        withoutScope: () => ({
          accounting_entities: { findFirst: entityReader(rows) },
        }),
      };
      const service = new (FiscalProductionReadinessService as any)(prisma, {});
      return service.assertIssuerIdentityResolvable(
        { organization_id: 1, store_id: 2, accounting_entity_id: 5 },
        { nit: NIT },
      );
    };

    it('acepta la de la tienda y avisa cuando solo hay la de un cliente', async () => {
      await expect(check([CUSTOMER, STORE])).resolves.toBeUndefined();
      await expect(check([CUSTOMER])).rejects.toMatchObject(INCOMPLETE);
    });
  });

  describe('set de pruebas (DianTestService)', () => {
    const run = (rows: Row[]) => {
      jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({ organization_id: 1 } as any);
      const prisma = {
        dian_configurations: {
          findFirst: jest.fn().mockResolvedValue({
            id: 27,
            name: 'Licores',
            nit: NIT,
            test_set_id: '1b4e28ba-2fa1-41d2-883f-0016d3cca427',
            software_id: '0f8fad5b-d9cb-469f-a165-70867728950e',
            enablement_status: 'testing',
            last_test_result: null,
            configuration_type: 'invoicing',
            environment: 'test',
            operation_mode: 'own_software',
            software_pin_encrypted: 'pin',
            certificate_password_encrypted: 'enc',
            certificate_s3_key: 'certs/27.p12',
            accounting_entity_id: 5,
          }),
          update: jest.fn(),
        },
        invoice_resolutions: {
          findFirst: jest.fn(async ({ where }: any) =>
            where.id === 9
              ? {
                  id: 9,
                  organization_id: 1,
                  accounting_entity_id: 5,
                  document_type: 'sales_invoice',
                  resolution_number: '18760000001',
                  prefix: 'SETP',
                  range_from: 990000000,
                  range_to: 995000000,
                  current_number: 0,
                  is_active: true,
                  valid_from: new Date('2020-01-01'),
                  valid_to: new Date('2099-01-01'),
                }
              : null,
          ),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        organizations: { findFirst: jest.fn().mockResolvedValue(null) },
        withoutScope: () => ({
          invoices: { count: jest.fn().mockResolvedValue(0) },
          accounting_entities: { findFirst: entityReader(rows) },
        }),
      };
      const service = new (DianTestService as any)(
        prisma,
        { decrypt: jest.fn().mockReturnValue('x') },
        {},
        {},
        // Llegar a la descarga del certificado = la identidad ya se resolvió.
        {
          downloadImage: jest
            .fn()
            .mockRejectedValue(new VendixHttpException(ErrorCodes.DIAN_CERT_001)),
        },
        {},
        { upgradeInPlace: jest.fn() },
        { reveal: jest.fn().mockReturnValue('0123456789abcdef'.repeat(3).slice(0, 40)) },
        {},
      );
      return service.executeTestSet(27, 9, { smoke: true });
    };

    it('acepta la de la tienda y se detiene cuando solo hay la de un cliente', async () => {
      await expect(run([CUSTOMER, STORE])).rejects.toMatchObject({
        errorCode: 'DIAN_CERT_001',
      });
      await expect(run([CUSTOMER])).rejects.toMatchObject(INCOMPLETE);
    });
  });
});

/**
 * QUI-1451 · Como cliente de una de las tiendas, quiero que mi factura traiga
 * los datos legales de la empresa y la dirección del local donde compré.
 */
describe('Organización con un solo NIT: dirección de la tienda que vende', () => {
  const load = (addresses: any[], fiscal_scope = 'ORGANIZATION', store_id?: number) => {
    const findMany = jest.fn().mockResolvedValue(addresses);
    const prisma = {
      withoutScope: () => ({
        accounting_entities: {
          findFirst: jest.fn().mockResolvedValue({
            id: 5,
            fiscal_scope,
            name: 'Comercial Ejemplo',
            legal_name: 'Comercial Ejemplo SAS',
            organization: {
              legal_name: 'Comercial Ejemplo SAS',
              name: 'Comercial Ejemplo',
              email: 'a@b.co',
              phone: null,
              organization_settings: {
                settings: { fiscal_data: { nit: NIT, legal_name: 'Comercial Ejemplo SAS' } },
              },
              addresses: [{ ...CUSTOMER, user_id: null, address_line1: 'Oficina principal' }],
            },
            store: {
              store_settings: {
                settings: { fiscal_data: { nit: NIT, legal_name: 'Comercial Ejemplo SAS' } },
              },
              addresses: [STORE],
            },
          }),
        },
        addresses: { findMany },
      }),
    };
    const issuer = new (DianDirectProvider as any)(prisma).loadIssuerData(
      { id: 27, organization_id: 1, accounting_entity_id: 5, nit: NIT },
      store_id,
    );
    return { issuer, findMany };
  };
  const PHYSICAL = { ...STORE, type: 'store_physical' };

  it('declara el local y conserva la dirección legal de la organización', async () => {
    const { issuer, findMany } = load([PHYSICAL], 'ORGANIZATION', 11);
    await expect(issuer).resolves.toMatchObject({
      nit: NIT,
      address_line: 'Oficina principal',
      physical_address: { address_line: 'Local de la tienda', city_code: '85001' },
    });
    expect(findMany.mock.calls[0][0].where).toEqual({
      store_id: 11,
      user_id: null,
      type: { in: ['store_physical', 'branch_office', 'billing'] },
      stores: { organization_id: 1 },
    });
  });

  it('con la dirección de la tienda incompleta no se frena: sale la de la organización', async () => {
    const { issuer } = load(
      [{ ...PHYSICAL, municipality_code: null, city: 'Sin municipio' }],
      'ORGANIZATION',
      11,
    );
    const result = await issuer;
    expect(result.address_line).toBe('Oficina principal');
    expect(result.physical_address).toBeUndefined();
  });

  it('documento soporte (sin tienda que vende) y NIT por tienda: igual que antes', async () => {
    const support = load([PHYSICAL]);
    expect((await support.issuer).physical_address).toBeUndefined();
    const own_nit = load([PHYSICAL], 'STORE', 11);
    expect((await own_nit.issuer).physical_address).toBeUndefined();
    expect(own_nit.findMany).not.toHaveBeenCalled();
  });
});
