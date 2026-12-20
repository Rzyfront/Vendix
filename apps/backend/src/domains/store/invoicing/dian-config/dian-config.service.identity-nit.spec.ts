import { RequestContextService } from '../../../../common/context/request-context.service';
import { DianConfigService } from './dian-config.service';
import { OrgDianConfigService } from '../../../organization/invoicing/dian-config/dian-config.service';

/**
 * C7a (Parte C): la configuración DIAN (tienda y organización) toma NIT/DV/tipo
 * de la identidad fiscal. Un NIT distinto en el payload se rechaza con
 * DIAN_CONFIG_NIT_MISMATCH_001 y nada se guarda.
 *
 * Historia: como dueño de una tienda que factura electrónicamente, quiero
 * escribir NIT y DV una sola vez en Identidad fiscal y que Config DIAN use ese
 * dato, para que la DIAN no rechace facturas por un NIT viejo.
 */
describe('Config DIAN — NIT desde la identidad fiscal (C7a)', () => {
  // NIT 900123456 → DV 8 (módulo 11).
  const IDENTITY_NIT = '900123456';
  const IDENTITY_DV = '8';

  const identityRow = (overrides: Record<string, unknown> = {}) => ({
    tax_id: IDENTITY_NIT,
    nit_type: null,
    store_settings: null,
    ...overrides,
  });

  describe('tienda', () => {
    const build = (identity: Record<string, unknown> | null) => {
      const client: any = {
        dian_configurations: {
          findMany: jest.fn().mockResolvedValue([]),
        },
        stores: { findFirst: jest.fn().mockResolvedValue(identity) },
      };
      const prisma: any = {
        dian_configurations: {
          findFirst: jest.fn().mockResolvedValue(null),
          count: jest.fn().mockResolvedValue(0),
          create: jest
            .fn()
            .mockImplementation(({ data }) => ({ id: 77, ...data })),
          update: jest
            .fn()
            .mockImplementation(({ data }) => ({ id: 10, ...data })),
        },
        withoutScope: jest.fn(() => client),
      };
      const fiscalScope: any = {
        requireFiscalScope: jest.fn().mockResolvedValue('STORE'),
        resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 5 }),
      };
      const service = new DianConfigService(
        prisma,
        { encrypt: jest.fn((v: string) => `enc:${v}`) } as any,
        fiscalScope,
        {} as any,
        {} as any,
        { emit: jest.fn() } as any,
      );
      jest.spyOn(service as any, 'ensureSingleDefault').mockResolvedValue(undefined);
      return { service, prisma };
    };

    const existing = {
      id: 10,
      organization_id: 1,
      store_id: 2,
      nit: IDENTITY_NIT,
      nit_dv: IDENTITY_DV,
      environment: 'test',
    };

    beforeEach(() => {
      jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({ organization_id: 1, store_id: 2 } as any);
    });
    afterEach(() => jest.restoreAllMocks());

    it('create con el NIT igual (con puntos y DV) guarda el de la identidad con su DV', async () => {
      const { service, prisma } = build(identityRow());

      await service.create({
        nit: '900.123.456-8',
        nit_dv: '3',
        nit_type: 'CC',
        name: 'Principal',
      } as any);

      expect(prisma.dian_configurations.create.mock.calls[0][0].data).toMatchObject({
        nit: IDENTITY_NIT,
        nit_dv: IDENTITY_DV,
        nit_type: 'NIT',
      });
    });

    it('create sin NIT en el payload usa el de la identidad (JSON: nit gana sobre tax_id)', async () => {
      const { service, prisma } = build(
        identityRow({
          tax_id: '111111111',
          store_settings: {
            settings: { fiscal_data: { nit: IDENTITY_NIT, tax_id: '999999999', nit_type: 'NIT' } },
          },
        }),
      );

      await service.create({ name: 'Principal' } as any);

      expect(prisma.dian_configurations.create.mock.calls[0][0].data).toMatchObject({
        nit: IDENTITY_NIT,
        nit_dv: IDENTITY_DV,
      });
    });

    it('create con un NIT distinto → DIAN_CONFIG_NIT_MISMATCH_001 (400) y no crea nada', async () => {
      const { service, prisma } = build(identityRow());

      const error: any = await service
        .create({ nit: '811999888', name: 'Principal' } as any)
        .catch((e) => e);

      expect(error.errorCode).toBe('DIAN_CONFIG_NIT_MISMATCH_001');
      expect(error.getStatus()).toBe(400);
      expect(error.getResponse().message).toContain('Identidad fiscal');
      expect(prisma.dian_configurations.create).not.toHaveBeenCalled();
    });

    it('create con la identidad sin NIT → mismo código pidiendo completar Identidad fiscal', async () => {
      const { service, prisma } = build(identityRow({ tax_id: null }));

      const error: any = await service
        .create({ nit: IDENTITY_NIT, name: 'Principal' } as any)
        .catch((e) => e);

      expect(error.errorCode).toBe('DIAN_CONFIG_NIT_MISMATCH_001');
      expect(error.getResponse().message).toContain('no tiene NIT');
      expect(prisma.dian_configurations.create).not.toHaveBeenCalled();
    });

    it('update con el NIT igual guarda el NIT/DV/tipo de la identidad', async () => {
      const { service, prisma } = build(identityRow());
      prisma.dian_configurations.findFirst.mockResolvedValue({ ...existing, nit: '900123456' });

      await service.update(10, { nit: IDENTITY_NIT, nit_dv: '1' } as any);

      expect(prisma.dian_configurations.update.mock.calls[0][0].data).toMatchObject({
        nit: IDENTITY_NIT,
        nit_dv: IDENTITY_DV,
        nit_type: 'NIT',
      });
    });

    it('update con un NIT distinto → DIAN_CONFIG_NIT_MISMATCH_001 y no actualiza', async () => {
      const { service, prisma } = build(identityRow());
      prisma.dian_configurations.findFirst.mockResolvedValue(existing);

      const error: any = await service
        .update(10, { nit: '811999888' } as any)
        .catch((e) => e);

      expect(error.errorCode).toBe('DIAN_CONFIG_NIT_MISMATCH_001');
      expect(prisma.dian_configurations.update).not.toHaveBeenCalled();
    });

    it('update con identidad sin NIT y NIT en el payload → rechaza; sin tocar NIT conserva el NIT de la fila', async () => {
      const { service, prisma } = build(identityRow({ tax_id: null }));
      prisma.dian_configurations.findFirst.mockResolvedValue(existing);

      const error: any = await service
        .update(10, { nit: IDENTITY_NIT } as any)
        .catch((e) => e);
      expect(error.errorCode).toBe('DIAN_CONFIG_NIT_MISMATCH_001');

      await service.update(10, { name: 'Renombrada' } as any);
      const data = prisma.dian_configurations.update.mock.calls[0][0].data;
      expect(data).toMatchObject({ name: 'Renombrada' });
      expect(data).not.toHaveProperty('nit');
      expect(data).not.toHaveProperty('nit_dv');
    });

    it('H20: update sin NIT en el payload sobre una fila que diverge queda con el NIT/DV/tipo de la identidad', async () => {
      const { service, prisma } = build(identityRow());
      prisma.dian_configurations.findFirst.mockResolvedValue({
        ...existing,
        nit: '811999888',
        nit_dv: '1',
        nit_type: 'CC',
      });

      await service.update(10, { name: 'Renombrada' } as any);

      expect(prisma.dian_configurations.update.mock.calls[0][0].data).toMatchObject({
        name: 'Renombrada',
        nit: IDENTITY_NIT,
        nit_dv: IDENTITY_DV,
        nit_type: 'NIT',
      });
    });

    it('H15: update without NIT on a production-enabled config keeps the stored NIT/DV/type', async () => {
      const { service, prisma } = build(identityRow());
      prisma.dian_configurations.findFirst.mockResolvedValue({
        ...existing,
        nit: '811999888',
        nit_dv: '1',
        nit_type: 'CC',
        environment: 'production',
        enablement_status: 'enabled',
      });

      await service.update(10, { name: 'Renamed' } as any);

      const data = prisma.dian_configurations.update.mock.calls[0][0].data;
      expect(data).toMatchObject({ name: 'Renamed' });
      expect(data).not.toHaveProperty('nit');
      expect(data).not.toHaveProperty('nit_dv');
      expect(data).not.toHaveProperty('nit_type');
      expect(data).not.toHaveProperty('accounting_entity_id');
    });

    it('H15: a production-enabled config still rejects an explicit NIT different from the identity', async () => {
      const { service, prisma } = build(identityRow());
      prisma.dian_configurations.findFirst.mockResolvedValue({
        ...existing,
        environment: 'production',
        enablement_status: 'enabled',
      });

      const error: any = await service
        .update(10, { nit: '811999888' } as any)
        .catch((e) => e);

      expect(error.errorCode).toBe('DIAN_CONFIG_NIT_MISMATCH_001');
      expect(prisma.dian_configurations.update).not.toHaveBeenCalled();
    });

    it('H5: production-enabled con NIT en el payload igual a la identidad pero distinto al guardado → 409 DIAN_CONFIG_NIT_REENABLE_001 y no reescribe', async () => {
      const { service, prisma } = build(identityRow());
      prisma.dian_configurations.findFirst.mockResolvedValue({
        ...existing,
        nit: '811999888',
        nit_dv: '1',
        nit_type: 'NIT',
        environment: 'production',
        enablement_status: 'enabled',
      });

      const error: any = await service
        .update(10, { nit: IDENTITY_NIT } as any)
        .catch((e) => e);

      expect(error.errorCode).toBe('DIAN_CONFIG_NIT_REENABLE_001');
      expect(error.getStatus()).toBe(409);
      expect(error.message).toContain('Vuelve a habilitar la DIAN con el NIT nuevo');
      expect(prisma.dian_configurations.update).not.toHaveBeenCalled();
    });

    it('H5: production-enabled con el mismo NIT guardado se actualiza como antes; en test el NIT se reescribe', async () => {
      const { service, prisma } = build(identityRow());
      prisma.dian_configurations.findFirst.mockResolvedValue({
        ...existing,
        nit_type: 'NIT',
        environment: 'production',
        enablement_status: 'enabled',
      });
      await service.update(10, { nit: IDENTITY_NIT, name: 'Igual' } as any);
      expect(prisma.dian_configurations.update.mock.calls[0][0].data).toMatchObject({
        name: 'Igual',
        nit: IDENTITY_NIT,
      });

      prisma.dian_configurations.update.mockClear();
      prisma.dian_configurations.findFirst.mockResolvedValue({
        ...existing,
        nit: '811999888',
        environment: 'test',
        enablement_status: 'enabled',
      });
      await service.update(10, { nit: IDENTITY_NIT } as any);
      expect(prisma.dian_configurations.update.mock.calls[0][0].data).toMatchObject({
        nit: IDENTITY_NIT,
      });
    });

    it('H15: a production config not yet enabled is still re-aligned and recomputes the accounting entity when the NIT changes', async () => {
      const { service, prisma } = build(identityRow());
      prisma.dian_configurations.findFirst.mockResolvedValue({
        ...existing,
        nit: '811999888',
        nit_dv: '1',
        environment: 'production',
        enablement_status: 'testing',
      });

      await service.update(10, { name: 'Renamed' } as any);

      expect(prisma.dian_configurations.update.mock.calls[0][0].data).toMatchObject({
        nit: IDENTITY_NIT,
        nit_dv: IDENTITY_DV,
        accounting_entity_id: 5,
      });
    });

    it('H15: re-aligning without a NIT change does not recompute the accounting entity', async () => {
      const { service, prisma } = build(identityRow());
      prisma.dian_configurations.findFirst.mockResolvedValue({
        ...existing,
        nit_type: 'CC',
      });

      await service.update(10, { name: 'Renamed' } as any);

      const data = prisma.dian_configurations.update.mock.calls[0][0].data;
      expect(data).toMatchObject({ nit: IDENTITY_NIT, nit_type: 'NIT' });
      expect(data).not.toHaveProperty('accounting_entity_id');
    });
  });

  describe('organización', () => {
    const build = (identity: Record<string, unknown> | null) => {
      const client: any = {
        dian_configurations: {
          findFirst: jest.fn().mockResolvedValue(null),
          count: jest.fn().mockResolvedValue(0),
          findMany: jest.fn().mockResolvedValue([]),
          create: jest
            .fn()
            .mockImplementation(({ data }) => ({ id: 88, ...data })),
          update: jest
            .fn()
            .mockImplementation(({ data }) => ({ id: 20, ...data })),
        },
        organizations: { findUnique: jest.fn().mockResolvedValue(identity) },
      };
      const prisma: any = { withoutScope: jest.fn(() => client) };
      const fiscalScope: any = {
        requireFiscalScope: jest.fn().mockResolvedValue('ORGANIZATION'),
        resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 5 }),
      };
      const service = new OrgDianConfigService(
        prisma,
        { encrypt: jest.fn((v: string) => `enc:${v}`) } as any,
        fiscalScope,
      );
      jest.spyOn(service as any, 'ensureSingleDefault').mockResolvedValue(undefined);
      return { service, client };
    };
    // La identidad de las organizaciones de prod vive solo en columnas.
    const orgIdentity = (overrides: Record<string, unknown> = {}) => ({
      tax_id: IDENTITY_NIT,
      organization_settings: null,
      ...overrides,
    });

    beforeEach(() => {
      jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({ organization_id: 1 } as any);
    });
    afterEach(() => jest.restoreAllMocks());

    it('create con el NIT igual guarda el de la identidad (columna de la organización)', async () => {
      const { service, client } = build(orgIdentity());

      await service.create({ nit: '900123456', nit_dv: '0', name: 'Org' } as any);

      expect(client.dian_configurations.create.mock.calls[0][0].data).toMatchObject({
        nit: IDENTITY_NIT,
        nit_dv: IDENTITY_DV,
        nit_type: 'NIT',
      });
    });

    it('create sin NIT en el payload usa el de la identidad', async () => {
      const { service, client } = build(orgIdentity());

      await service.create({ name: 'Org' } as any);

      expect(client.dian_configurations.create.mock.calls[0][0].data.nit).toBe(IDENTITY_NIT);
    });

    it('create con un NIT distinto → DIAN_CONFIG_NIT_MISMATCH_001', async () => {
      const { service, client } = build(orgIdentity());

      const error: any = await service
        .create({ nit: '811999888', name: 'Org' } as any)
        .catch((e) => e);

      expect(error.errorCode).toBe('DIAN_CONFIG_NIT_MISMATCH_001');
      expect(client.dian_configurations.create).not.toHaveBeenCalled();
    });

    it('create con la identidad sin NIT → mismo código pidiendo completar Identidad fiscal', async () => {
      const { service } = build(orgIdentity({ tax_id: null }));

      const error: any = await service
        .create({ nit: IDENTITY_NIT, name: 'Org' } as any)
        .catch((e) => e);

      expect(error.errorCode).toBe('DIAN_CONFIG_NIT_MISMATCH_001');
      expect(error.getResponse().message).toContain('no tiene NIT');
    });

    it('update con NIT igual guarda el de la identidad y con NIT distinto rechaza', async () => {
      const { service, client } = build(orgIdentity());
      client.dian_configurations.findFirst.mockResolvedValue({
        id: 20,
        organization_id: 1,
        store_id: null,
        environment: 'test',
      });

      await service.update(20, { nit: IDENTITY_NIT } as any);
      expect(client.dian_configurations.update.mock.calls[0][0].data).toMatchObject({
        nit: IDENTITY_NIT,
        nit_dv: IDENTITY_DV,
      });

      client.dian_configurations.update.mockClear();
      const error: any = await service
        .update(20, { nit: '811999888' } as any)
        .catch((e) => e);
      expect(error.errorCode).toBe('DIAN_CONFIG_NIT_MISMATCH_001');
      expect(client.dian_configurations.update).not.toHaveBeenCalled();
    });

    it('H20: update sin NIT en el payload sobre una fila que diverge queda con el NIT de la identidad', async () => {
      const { service, client } = build(orgIdentity());
      client.dian_configurations.findFirst.mockResolvedValue({
        id: 20,
        organization_id: 1,
        store_id: null,
        environment: 'test',
        nit: '811999888',
        nit_dv: '1',
      });

      await service.update(20, { name: 'Renombrada' } as any);

      expect(client.organizations.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 1 } }),
      );
      expect(client.dian_configurations.update.mock.calls[0][0].data).toMatchObject({
        name: 'Renombrada',
        nit: IDENTITY_NIT,
        nit_dv: IDENTITY_DV,
        nit_type: 'NIT',
      });
    });

    it('H20: update sin NIT con la identidad sin NIT conserva el NIT de la fila', async () => {
      const { service, client } = build(orgIdentity({ tax_id: null }));
      client.dian_configurations.findFirst.mockResolvedValue({
        id: 20,
        organization_id: 1,
        store_id: null,
        environment: 'test',
        nit: '811999888',
      });

      await service.update(20, { name: 'Renombrada' } as any);

      const data = client.dian_configurations.update.mock.calls[0][0].data;
      expect(data).toMatchObject({ name: 'Renombrada' });
      expect(data).not.toHaveProperty('nit');
    });

    it('H15: update without NIT on a production-enabled config keeps the stored NIT/DV/type', async () => {
      const { service, client } = build(orgIdentity());
      client.dian_configurations.findFirst.mockResolvedValue({
        id: 20,
        organization_id: 1,
        store_id: null,
        environment: 'production',
        enablement_status: 'enabled',
        nit: '811999888',
        nit_dv: '1',
      });

      await service.update(20, { name: 'Renamed' } as any);

      const data = client.dian_configurations.update.mock.calls[0][0].data;
      expect(data).toMatchObject({ name: 'Renamed' });
      expect(data).not.toHaveProperty('nit');
      expect(data).not.toHaveProperty('nit_dv');
      expect(data).not.toHaveProperty('nit_type');
      expect(data).not.toHaveProperty('accounting_entity_id');
    });

    it('H15: a production-enabled config still rejects an explicit NIT different from the identity', async () => {
      const { service, client } = build(orgIdentity());
      client.dian_configurations.findFirst.mockResolvedValue({
        id: 20,
        organization_id: 1,
        store_id: null,
        environment: 'production',
        enablement_status: 'enabled',
        nit: IDENTITY_NIT,
      });

      const error: any = await service
        .update(20, { nit: '811999888' } as any)
        .catch((e) => e);

      expect(error.errorCode).toBe('DIAN_CONFIG_NIT_MISMATCH_001');
      expect(client.dian_configurations.update).not.toHaveBeenCalled();
    });

    it('H5: production-enabled con NIT en el payload igual a la identidad pero distinto al guardado → 409 y no reescribe', async () => {
      const { service, client } = build(orgIdentity());
      client.dian_configurations.findFirst.mockResolvedValue({
        id: 20,
        organization_id: 1,
        store_id: null,
        environment: 'production',
        enablement_status: 'enabled',
        nit: '811999888',
        nit_dv: '1',
        nit_type: 'NIT',
      });

      const error: any = await service
        .update(20, { nit: IDENTITY_NIT } as any)
        .catch((e) => e);

      expect(error.errorCode).toBe('DIAN_CONFIG_NIT_REENABLE_001');
      expect(error.getStatus()).toBe(409);
      expect(client.dian_configurations.update).not.toHaveBeenCalled();
    });

    it('H5: production-enabled con el mismo NIT guardado se actualiza como antes', async () => {
      const { service, client } = build(orgIdentity());
      client.dian_configurations.findFirst.mockResolvedValue({
        id: 20,
        organization_id: 1,
        store_id: null,
        environment: 'production',
        enablement_status: 'enabled',
        nit: IDENTITY_NIT,
        nit_dv: IDENTITY_DV,
        nit_type: 'NIT',
      });
      await service.update(20, { nit: IDENTITY_NIT, name: 'Igual' } as any);
      expect(client.dian_configurations.update.mock.calls[0][0].data).toMatchObject({
        name: 'Igual',
        nit: IDENTITY_NIT,
      });
    });

    it('H15: a non-production config recomputes the accounting entity when re-alignment changes the NIT', async () => {
      const { service, client } = build(orgIdentity());
      client.dian_configurations.findFirst.mockResolvedValue({
        id: 20,
        organization_id: 1,
        store_id: null,
        environment: 'test',
        nit: '811999888',
        nit_dv: '1',
      });

      await service.update(20, { name: 'Renamed' } as any);

      expect(client.dian_configurations.update.mock.calls[0][0].data).toMatchObject({
        nit: IDENTITY_NIT,
        accounting_entity_id: 5,
      });
    });
  });
});
