import { BadRequestException } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '@common/errors';
import { ApiPartnerMerchantsService } from './merchants.service';

/**
 * Como aliado (organización API_PARTNER) en mi panel, quiero listar y buscar
 * mis comercios, agregar uno con su identidad fiscal y ver su ficha, para
 * configurar su emisión y pagar su plan por comercio (S4, S6).
 */
describe('ApiPartnerMerchantsService', () => {
  const ORG_ID = 10;
  const OTHER_ORG_ID = 99;
  const OTHER_PARTNER_MESSAGE =
    'Este comercio ya está con otro aliado. El cambio lo hace soporte de Vendix.';

  let db: any;
  let tx: any;
  let prisma: any;
  let bootstrap: { createStoreWithDefaultLocation: jest.Mock };
  let settings: { updateFiscalData: jest.Mock };
  let trial: { createTrialForStore: jest.Mock };
  let service: ApiPartnerMerchantsService;
  let accountType: string;

  beforeEach(() => {
    accountType = 'API_PARTNER';
    jest
      .spyOn(RequestContextService, 'getOrganizationId')
      .mockReturnValue(ORG_ID);
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ user_id: 1, organization_id: ORG_ID } as any);

    tx = {
      $executeRawUnsafe: jest.fn().mockResolvedValue(1),
      stores: {
        update: jest.fn().mockResolvedValue({}),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      store_subscriptions: { create: jest.fn() },
    };
    db = {
      stores: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
    };
    prisma = {
      organizations: {
        findUnique: jest.fn(async () => ({ account_type: accountType })),
      },
      withoutScope: jest.fn(() => db),
      $transaction: jest.fn(async (fn: any) => fn(tx)),
    };
    bootstrap = {
      createStoreWithDefaultLocation: jest
        .fn()
        .mockResolvedValue({ store: { id: 55, slug: 'tienda-uno' } }),
    };
    settings = { updateFiscalData: jest.fn().mockResolvedValue({}) };
    trial = { createTrialForStore: jest.fn() };
    service = new ApiPartnerMerchantsService(
      prisma,
      bootstrap as any,
      settings as any,
    );
  });

  afterEach(() => jest.restoreAllMocks());

  const dto = {
    nit: '900.123.456-7',
    legal_name: 'Tienda Uno SAS',
    tax_regime: 'COMUN' as const,
    email: 'tienda@uno.co',
    phone: '3001234567',
  };

  describe('solo organizaciones API_PARTNER', () => {
    it.each(['SINGLE_STORE', 'MULTI_STORE_ORG'])(
      'responde 403 si la organización es %s',
      async (type) => {
        accountType = type;
        const calls = [
          () => service.list({}),
          () => service.create(dto),
          () => service.findOne(1),
        ];
        for (const call of calls) {
          const err = await call().catch((e) => e);
          expect(err).toBeInstanceOf(VendixHttpException);
          expect(err.getStatus()).toBe(403);
        }
        expect(db.stores.findFirst).not.toHaveBeenCalled();
        expect(prisma.$transaction).not.toHaveBeenCalled();
      },
    );
  });

  describe('agregar comercio', () => {
    it('NIT ya en otro aliado: 409 con el texto exacto y no crea nada', async () => {
      db.stores.findFirst.mockResolvedValueOnce({ id: 7 });

      const err = await service.create(dto).catch((e) => e);

      expect(err).toBeInstanceOf(VendixHttpException);
      expect(err.getStatus()).toBe(409);
      expect(err.getResponse().message).toBe(OTHER_PARTNER_MESSAGE);
      // Busca el NIT normalizado (sin DV) en otras organizaciones API_PARTNER.
      expect(db.stores.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            tax_id: '900123456',
            organization_id: { not: ORG_ID },
            organizations: { account_type: 'API_PARTNER' },
          }),
        }),
      );
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(bootstrap.createStoreWithDefaultLocation).not.toHaveBeenCalled();
    });

    it('NIT ya en una tienda del mismo aliado: 409 propio, no crea', async () => {
      db.stores.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 8 });

      const err = await service.create(dto).catch((e) => e);

      expect(err.getStatus()).toBe(409);
      expect(err.getResponse().message).toBe('Ya tienes un comercio con este NIT.');
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('crea la tienda en la organización del aliado con su identidad fiscal, sin prueba ni usuarios', async () => {
      const result = await service.create(dto);

      const input = bootstrap.createStoreWithDefaultLocation.mock.calls[0][0];
      expect(input.organization_id).toBe(ORG_ID);
      expect(input.store_data.name).toBe('Tienda Uno SAS');
      expect(input.store_data.manager_user_id ?? null).toBeNull();
      // Columnas fiscales por el proyector único (NIT sin DV + DV derivado).
      expect(tx.stores.update).toHaveBeenCalledWith({
        where: { id: 55 },
        data: expect.objectContaining({
          legal_name: 'Tienda Uno SAS',
          tax_id: '900123456',
          tax_id_dv: '8',
          nit_type: 'NIT',
        }),
      });
      // fiscal_data por el camino existente de configuración fiscal.
      expect(settings.updateFiscalData).toHaveBeenCalledWith(
        expect.objectContaining({
          nit: '900.123.456-7',
          legal_name: 'Tienda Uno SAS',
          tax_regime: 'COMUN',
          email: 'tienda@uno.co',
          phone: '3001234567',
        }),
        55,
      );
      // H8: sin prueba gratis, el comercio queda sin plan.
      expect(trial.createTrialForStore).not.toHaveBeenCalled();
      expect(tx.store_subscriptions.create).not.toHaveBeenCalled();
      expect(result).toEqual(expect.objectContaining({ id: 55 }));
    });

    it('dos altas simultáneas del mismo NIT en el mismo aliado: la segunda espera el bloqueo y responde 409 sin crear', async () => {
      // Ambas pasan la verificación previa; la primera ya creó la tienda
      // cuando la segunda obtiene el bloqueo y vuelve a mirar.
      tx.stores.findFirst.mockResolvedValueOnce({ id: 8 });

      const err = await service.create(dto).catch((e) => e);

      expect(err).toBeInstanceOf(VendixHttpException);
      expect(err.getStatus()).toBe(409);
      expect(err.getResponse().message).toBe('Ya tienes un comercio con este NIT.');
      // Bloqueo por organización + NIT, tomado antes de volver a verificar.
      expect(tx.$executeRawUnsafe).toHaveBeenCalledWith(
        'SELECT pg_advisory_xact_lock(hashtext($1))',
        `api_partner_merchant_nit:${ORG_ID}:900123456`,
      );
      expect(tx.$executeRawUnsafe.mock.invocationCallOrder[0]).toBeLessThan(
        tx.stores.findFirst.mock.invocationCallOrder[0],
      );
      expect(tx.stores.findFirst).toHaveBeenCalledWith({
        where: { tax_id: '900123456', organization_id: ORG_ID },
        select: { id: true },
      });
      expect(bootstrap.createStoreWithDefaultLocation).not.toHaveBeenCalled();
      expect(tx.stores.update).not.toHaveBeenCalled();
    });

    it('el mismo NIT en otra organización no bloquea ni choca: el bloqueo y la re-verificación son de esta organización', async () => {
      // Una tienda con ese NIT en otra organización (no aliado) no aparece
      // en la re-verificación, que filtra por la organización del contexto.
      await service.create(dto);

      const [, key] = tx.$executeRawUnsafe.mock.calls[0];
      expect(key).toBe(`api_partner_merchant_nit:${ORG_ID}:900123456`);
      expect(key).not.toContain(`:${OTHER_ORG_ID}:`);
      expect(tx.stores.findFirst.mock.calls[0][0].where.organization_id).toBe(
        ORG_ID,
      );
      expect(bootstrap.createStoreWithDefaultLocation).toHaveBeenCalledTimes(1);
    });

    it('rechaza un NIT sin dígitos', async () => {
      await expect(service.create({ ...dto, nit: 'abc' })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });
  });

  describe('ficha', () => {
    it('una tienda de otra organización responde 404 (no revela existencia)', async () => {
      db.stores.findFirst.mockResolvedValueOnce(null);

      const err = await service.findOne(123).catch((e) => e);

      expect(err).toBeInstanceOf(VendixHttpException);
      expect(err.getStatus()).toBe(404);
      expect(db.stores.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 123, organization_id: ORG_ID },
        }),
      );
    });

    it('devuelve datos fiscales y suscripción con fecha y hora de vencimiento', async () => {
      const end = new Date('2027-12-03T15:30:00.000Z');
      db.stores.findFirst.mockResolvedValueOnce({
        id: 5,
        name: 'Tienda Uno',
        slug: 'tienda-uno',
        legal_name: 'Tienda Uno SAS',
        tax_id: '900123456',
        tax_id_dv: '7',
        nit_type: 'NIT',
        is_active: true,
        store_settings: {
          settings: {
            fiscal_data: { tax_regime: 'COMUN', email: 'a@b.co', phone: '300' },
          },
        },
        subscription: {
          state: 'active',
          current_period_start: new Date('2026-12-03T15:30:00.000Z'),
          current_period_end: end,
          plan: { id: 3, name: 'API' },
        },
      });

      const ficha = await service.findOne(5);

      expect(ficha.fiscal).toEqual(
        expect.objectContaining({
          nit: '900123456',
          dv: '7',
          legal_name: 'Tienda Uno SAS',
          tax_regime: 'COMUN',
          email: 'a@b.co',
          phone: '300',
        }),
      );
      expect(ficha.subscription).toEqual(
        expect.objectContaining({
          state: 'active',
          plan_name: 'API',
          current_period_end: end,
        }),
      );
      expect(ficha.requires_payment).toBe(false);
    });

    it('C7 r1 H6: con dos CIIU devuelve el de la identidad fiscal (JSON gana a la columna)', async () => {
      db.stores.findFirst.mockResolvedValueOnce({
        id: 5,
        name: 'T',
        slug: 't',
        tax_id: '900123456',
        ciiu_code: '4711',
        store_settings: {
          settings: { fiscal_data: { ciiu: '5611' }, ica: { ciiu_code: '4719' } },
        },
        subscription: null,
      });
      expect((await service.findOne(5)).fiscal.ciiu_code).toBe('5611');

      db.stores.findFirst.mockResolvedValueOnce({
        id: 5,
        name: 'T',
        slug: 't',
        tax_id: '900123456',
        ciiu_code: null,
        store_settings: { settings: { ica: { ciiu_code: '4719' } } },
        subscription: null,
      });
      expect((await service.findOne(5)).fiscal.ciiu_code).toBe('4719');
    });

    it('H3: the NIT follows the single rule (JSON nit > tax_id > column) with its derived DV', async () => {
      db.stores.findFirst.mockResolvedValueOnce({
        id: 5,
        name: 'T',
        slug: 't',
        tax_id: '911111111',
        tax_id_dv: '3',
        nit_type: 'NIT',
        store_settings: {
          settings: { fiscal_data: { nit: '900123456', tax_id: '902056589' } },
        },
        subscription: null,
      });
      const ficha = await service.findOne(5);
      expect(ficha.fiscal.nit).toBe('900123456');
      expect(ficha.fiscal.dv).toBe('8');

      db.stores.findFirst.mockResolvedValueOnce({
        id: 5,
        name: 'T',
        slug: 't',
        tax_id: '900123456',
        tax_id_dv: '8',
        store_settings: null,
        subscription: null,
      });
      expect((await service.findOne(5)).fiscal.nit).toBe('900123456');
    });

    it('sin suscripción: sin plan y requiere pago', async () => {
      db.stores.findFirst.mockResolvedValueOnce({
        id: 5,
        name: 'T',
        slug: 't',
        tax_id: '900123456',
        store_settings: null,
        subscription: null,
      });

      const ficha = await service.findOne(5);

      expect(ficha.subscription).toBeNull();
      expect(ficha.status_label).toBe('sin plan');
      expect(ficha.requires_payment).toBe(true);
    });
  });

  describe('listar y buscar', () => {
    it('sin q lista solo los comercios de la organización, con estado y plan', async () => {
      db.stores.findMany.mockResolvedValueOnce([
        {
          id: 1,
          name: 'A',
          legal_name: 'A SAS',
          tax_id: '900111222',
          tax_id_dv: '1',
          subscription: {
            state: 'active',
            current_period_end: new Date('2027-01-01T00:00:00Z'),
            plan: { id: 3, name: 'API' },
          },
        },
        {
          id: 2,
          name: 'B',
          legal_name: null,
          tax_id: '900333444',
          tax_id_dv: '2',
          subscription: null,
        },
      ]);
      db.stores.count.mockResolvedValueOnce(2);

      const result = await service.list({});

      expect(db.stores.findMany.mock.calls[0][0].where).toEqual({
        organization_id: ORG_ID,
      });
      expect(result.total).toBe(2);
      expect(result.data[0]).toEqual(
        expect.objectContaining({ status_label: 'active', plan_name: 'API' }),
      );
      expect(result.data[1]).toEqual(
        expect.objectContaining({ status_label: 'sin plan', plan_name: null }),
      );
    });

    it('q con NIT filtra por tax_id', async () => {
      await service.list({ q: '900.123.456-7' });

      const where = db.stores.findMany.mock.calls[0][0].where;
      expect(where.organization_id).toBe(ORG_ID);
      expect(where.OR).toEqual(
        expect.arrayContaining([{ tax_id: { contains: '900123456' } }]),
      );
    });

    it('q con texto filtra por nombre y razón social', async () => {
      await service.list({ q: 'Tienda' });

      const where = db.stores.findMany.mock.calls[0][0].where;
      expect(where.OR).toEqual(
        expect.arrayContaining([
          { name: { contains: 'Tienda', mode: 'insensitive' } },
          { legal_name: { contains: 'Tienda', mode: 'insensitive' } },
        ]),
      );
      // Sin dígitos no busca por NIT.
      expect(where.OR.some((c: any) => c.tax_id)).toBe(false);
    });
  });
});
