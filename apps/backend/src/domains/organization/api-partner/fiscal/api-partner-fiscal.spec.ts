import { NotFoundException, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';

import {
  RequestContextService,
  type RequestContext,
} from '@common/context/request-context.service';
import { TenantContextRunner } from '@common/context/tenant-context-runner.service';
import { ResponseService } from '@common/responses/response.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { S3Service } from '@common/services/s3.service';

import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { ManualCertificateIssuerAdapter } from '../../../store/invoicing/dian-config/certificates/manual-certificate-issuer.adapter';
import { DianConfigService } from '../../../store/invoicing/dian-config/dian-config.service';
import { DianTestService } from '../../../store/invoicing/dian-config/dian-test.service';
import { ResolutionsService } from '../../../store/invoicing/resolutions/resolutions.service';
import { TenantDianConfigController } from '../../../superadmin/tenant-config/tenant-dian-config.controller';
import { TenantDirectoryService } from '../../../superadmin/tenant-config/tenant-directory.service';
import { TenantResolutionsController } from '../../../superadmin/tenant-config/tenant-resolutions.controller';
import { OrgDianConfigService } from '../../invoicing/dian-config/dian-config.service';

import { ApiPartnerDianController } from './api-partner-dian.controller';
import { ApiPartnerResolutionsController } from './api-partner-resolutions.controller';
import { ApiPartnerStoreContextRunner } from './api-partner-store-context.runner';

/**
 * «Configurar DIAN» del aliado (C2b) — aislamiento por organización.
 *
 * App Nest real: guards reales (`PermissionsGuard`, `RolesGuard`), runner real
 * del aliado y los controladores REALES de la consola de super admin a los que
 * delega el rail. Solo los servicios de facturación de tienda y Prisma son
 * dobles: lo que se prueba es QUÉ tienda se alcanza y QUIÉN puede alcanzarla.
 *
 * Ataques cubiertos:
 *   - id de tienda de otra organización (aliada o no) → 404, sin tocar servicios;
 *   - organización del token que no es aliada → 403;
 *   - un objetivo de organización en lugar de tienda → 404;
 *   - rol insuficiente (manager con permisos) → 403;
 *   - owner sin el permiso de escritura → 403 en escrituras;
 *   - organización con NIT único (fiscal_scope ORGANIZATION) → 409.
 */
describe('Aliado · Configurar DIAN (rail organization/api-partner)', () => {
  const PARTNER_ORG = 10;
  const OTHER_PARTNER_ORG = 20;
  const REGULAR_ORG = 30;

  const ORGS: Record<number, { account_type: string; fiscal_scope: string }> = {
    [PARTNER_ORG]: { account_type: 'API_PARTNER', fiscal_scope: 'STORE' },
    [OTHER_PARTNER_ORG]: { account_type: 'API_PARTNER', fiscal_scope: 'STORE' },
    [REGULAR_ORG]: { account_type: 'STANDARD', fiscal_scope: 'STORE' },
  };

  const STORES = [
    { id: 101, organization_id: PARTNER_ORG, name: 'Comercio Propio', is_active: true },
    { id: 201, organization_id: OTHER_PARTNER_ORG, name: 'Comercio Ajeno', is_active: true },
    { id: 301, organization_id: REGULAR_ORG, name: 'Tienda Regular', is_active: true },
  ];

  const perm = (name: string) => ({ name, status: 'active', path: '/x', method: 'GET' });

  const OWNER_PERMS = [
    perm('organization:stores:read'),
    perm('organization:invoicing:dian:read'),
    perm('organization:invoicing:dian:write'),
    perm('organization:invoicing:resolutions:read'),
    perm('organization:invoicing:resolutions:write'),
  ];

  interface Actor {
    user: { id: number; email: string; roles: string[]; permissions: any[] };
    organization_id: number;
  }

  const owner = (organization_id = PARTNER_ORG, permissions = OWNER_PERMS): Actor => ({
    user: { id: 7, email: 'duena@aliado.co', roles: ['owner'], permissions },
    organization_id,
  });

  let app: INestApplication;
  let actor: Actor;
  let fiscalScopeOverride: string | null;
  let storeDian: Record<string, jest.Mock>;
  let resolutions: Record<string, jest.Mock>;
  let dianTest: Record<string, jest.Mock>;
  let seenContexts: Array<RequestContext | undefined>;
  let directory: TenantDirectoryService;

  const recordContext = (value: unknown) =>
    jest.fn(async () => {
      seenContexts.push(RequestContextService.getContext());
      return value;
    });

  beforeEach(async () => {
    actor = owner();
    fiscalScopeOverride = null;
    seenContexts = [];

    const globalPrisma = {
      organizations: {
        findUnique: jest.fn(async ({ where }: any) =>
          ORGS[where.id]
            ? {
                id: where.id,
                name: `Org ${where.id}`,
                slug: `org-${where.id}`,
                account_type: ORGS[where.id].account_type,
                operating_scope: 'STORE',
              }
            : null,
        ),
      },
      stores: {
        // Filtra por TODO el where, como Prisma: si el runner olvidara el
        // `organization_id`, el test de tienda ajena lo delataría con un 200.
        findFirst: jest.fn(async ({ where }: any) => {
          const row = STORES.find(
            (s) =>
              s.id === where.id &&
              (where.organization_id === undefined ||
                s.organization_id === where.organization_id),
          );
          return row ? { id: row.id, name: row.name, is_active: row.is_active } : null;
        }),
      },
    };

    const fiscalScope = {
      requireFiscalScope: jest.fn(
        async (orgId: number) => fiscalScopeOverride ?? ORGS[orgId].fiscal_scope,
      ),
    };

    storeDian = {
      getFiscalReadiness: recordContext({ fiscal_scope: 'STORE', axes: [] }),
      getConfigs: recordContext([]),
      create: recordContext({ id: 1 }),
      // Dentro del contexto forjado, solo la configuración 41 es de la tienda.
      getConfigById: jest.fn(async (configId: number) => {
        if (configId !== 41) throw new NotFoundException('DIAN configuration not found');
        return { id: 41 };
      }),
    };

    // La cola es compartida por todos los tenants: el servicio solo compara
    // `config_id` del job, así que devolvería el job de cualquier tienda.
    dianTest = {
      getTestSetJobStatus: jest.fn(async (jobId: string, configId: number) => ({
        job: jobId,
        config_id: configId,
        zip_key: 'ZIP-DE-OTRO-CONTRIBUYENTE',
      })),
    };

    resolutions = {
      findAll: recordContext([{ id: 5, prefix: 'FE', technical_key: 'CLTEC-SECRETA' }]),
    };

    const moduleRef = await Test.createTestingModule({
      controllers: [ApiPartnerDianController, ApiPartnerResolutionsController],
      providers: [
        { provide: TenantContextRunner, useClass: ApiPartnerStoreContextRunner },
        TenantDianConfigController,
        TenantResolutionsController,
        TenantDirectoryService,
        { provide: GlobalPrismaService, useValue: globalPrisma },
        { provide: FiscalScopeService, useValue: fiscalScope },
        { provide: DianConfigService, useValue: storeDian },
        { provide: OrgDianConfigService, useValue: {} },
        { provide: DianTestService, useValue: dianTest },
        { provide: ManualCertificateIssuerAdapter, useValue: {} },
        { provide: StorePrismaService, useValue: {} },
        { provide: S3Service, useValue: {} },
        { provide: ResolutionsService, useValue: resolutions },
        ResponseService,
      ],
    }).compile();

    directory = moduleRef.get(TenantDirectoryService);

    app = moduleRef.createNestApplication();
    // Simula JwtAuthGuard + el middleware de contexto: el usuario y su
    // organización salen del token, nunca de la URL.
    app.use((req: any, _res: any, next: any) => {
      req.user = actor.user;
      RequestContextService.run(
        {
          user_id: actor.user.id,
          email: actor.user.email,
          organization_id: actor.organization_id,
          app_type: 'API_PARTNER_ADMIN' as any,
          roles: actor.user.roles,
          permissions: actor.user.permissions.map((p) => p.name),
          is_super_admin: false,
          is_owner: actor.user.roles.includes('owner'),
        },
        () => next(),
      );
    });
    await app.init();
  });

  afterEach(async () => {
    await app?.close();
    jest.clearAllMocks();
  });

  const base = (storeId: number) => `/organization/api-partner/merchants/${storeId}`;

  describe('tienda propia', () => {
    it('fiscal-readiness corre en el contexto forjado de ESA tienda, sin super admin', async () => {
      const res = await request(app.getHttpServer())
        .get(`${base(101)}/invoicing/dian-config/fiscal-readiness`)
        .expect(200);

      expect(res.body.success).toBe(true);
      expect(storeDian.getFiscalReadiness).toHaveBeenCalledTimes(1);
      expect(seenContexts[0]).toMatchObject({
        organization_id: PARTNER_ORG,
        store_id: 101,
        is_super_admin: false,
        user_id: 7,
      });
      expect(seenContexts[0]?.app_type).not.toBe('STORE_ADMIN');
    });

    it('una escritura (crear habilitación) también queda anclada a la tienda propia', async () => {
      await request(app.getHttpServer())
        .post(`${base(101)}/invoicing/dian-config`)
        .send({ configuration_type: 'invoicing' })
        .expect(201);

      expect(storeDian.create).toHaveBeenCalledTimes(1);
      expect(seenContexts[0]).toMatchObject({ organization_id: PARTNER_ORG, store_id: 101 });
    });

    it('las resoluciones salen sin la clave técnica', async () => {
      const res = await request(app.getHttpServer())
        .get(`${base(101)}/invoicing/resolutions`)
        .expect(200);

      expect(seenContexts[0]).toMatchObject({ store_id: 101 });
      expect(JSON.stringify(res.body)).not.toContain('CLTEC-SECRETA');
      expect(res.body.data[0].technical_key_set).toBe(true);
    });

    it('el perfil publica capacidades derivadas de los permisos de organización', async () => {
      jest
        .spyOn(directory, 'getProfile')
        .mockResolvedValue({ header: { store_name: 'Comercio Propio' } } as any);

      const res = await request(app.getHttpServer())
        .get(`${base(101)}/fiscal-profile`)
        .expect(200);

      expect(res.body.data.capabilities).toMatchObject({
        'superadmin:tenants:dian:read': true,
        'superadmin:tenants:dian:write': true,
        'superadmin:tenants:dian:promote': true,
        'superadmin:tenants:resolutions:write': true,
        'superadmin:tenants:settings:write': false,
      });
    });
  });

  describe('ataques', () => {
    it('id de tienda de OTRA organización aliada → 404 y ningún servicio se ejecuta', async () => {
      await request(app.getHttpServer())
        .get(`${base(201)}/invoicing/dian-config/fiscal-readiness`)
        .expect(404);
      await request(app.getHttpServer())
        .post(`${base(201)}/invoicing/dian-config`)
        .send({ configuration_type: 'invoicing' })
        .expect(404);
      await request(app.getHttpServer())
        .get(`${base(201)}/invoicing/resolutions`)
        .expect(404);

      expect(storeDian.getFiscalReadiness).not.toHaveBeenCalled();
      expect(storeDian.create).not.toHaveBeenCalled();
      expect(resolutions.findAll).not.toHaveBeenCalled();
    });

    it('id de tienda de una organización regular → 404, también en el perfil', async () => {
      await request(app.getHttpServer())
        .get(`${base(301)}/invoicing/dian-config`)
        .expect(404);
      await request(app.getHttpServer()).get(`${base(301)}/fiscal-profile`).expect(404);
      expect(storeDian.getConfigs).not.toHaveBeenCalled();
    });

    it('tienda inexistente → 404 igual que una ajena', async () => {
      await request(app.getHttpServer())
        .get(`${base(999)}/invoicing/dian-config`)
        .expect(404);
    });

    it('token de una organización que NO es aliada → 403 aunque la tienda sea suya', async () => {
      actor = owner(REGULAR_ORG);
      await request(app.getHttpServer())
        .get(`${base(301)}/invoicing/dian-config`)
        .expect(403);
      expect(storeDian.getConfigs).not.toHaveBeenCalled();
    });

    it('un organization_id ajeno en query o body no cambia la organización alcanzada', async () => {
      await request(app.getHttpServer())
        .post(`${base(201)}/invoicing/dian-config?organization_id=${OTHER_PARTNER_ORG}`)
        .send({ configuration_type: 'invoicing', organization_id: OTHER_PARTNER_ORG })
        .expect(404);
      expect(storeDian.create).not.toHaveBeenCalled();
    });

    it('el runner rechaza un objetivo de organización (ajena o propia) con 404', async () => {
      const runner = app.get(TenantContextRunner);
      for (const organization_id of [OTHER_PARTNER_ORG, PARTNER_ORG]) {
        await expect(
          RequestContextService.run(
            { organization_id: PARTNER_ORG, is_super_admin: false, is_owner: true },
            () => runner.resolve({ kind: 'organization', organization_id }),
          ),
        ).rejects.toMatchObject({ status: 404 });
      }
    });

    it('rol insuficiente: un manager con todos los permisos recibe 403', async () => {
      actor = {
        user: { id: 8, email: 'gerente@aliado.co', roles: ['manager'], permissions: OWNER_PERMS },
        organization_id: PARTNER_ORG,
      };
      await request(app.getHttpServer())
        .get(`${base(101)}/invoicing/dian-config/fiscal-readiness`)
        .expect(403);
      await request(app.getHttpServer())
        .get(`${base(101)}/invoicing/resolutions`)
        .expect(403);
      expect(storeDian.getFiscalReadiness).not.toHaveBeenCalled();
      expect(resolutions.findAll).not.toHaveBeenCalled();
    });

    it('owner sin el permiso de escritura DIAN → 403 al escribir, 200 al leer', async () => {
      actor = owner(PARTNER_ORG, [perm('organization:invoicing:dian:read')]);
      await request(app.getHttpServer())
        .post(`${base(101)}/invoicing/dian-config`)
        .send({ configuration_type: 'invoicing' })
        .expect(403);
      await request(app.getHttpServer())
        .get(`${base(101)}/invoicing/dian-config/fiscal-readiness`)
        .expect(200);
      expect(storeDian.create).not.toHaveBeenCalled();
    });

    it('configId de otra tienda en el estado del job del set de pruebas → 404 sin leer la cola', async () => {
      const res = await request(app.getHttpServer())
        .get(`${base(101)}/invoicing/dian-config/999/run-test-set/5`)
        .expect(404);
      expect(JSON.stringify(res.body)).not.toContain('ZIP-DE-OTRO-CONTRIBUYENTE');
      expect(dianTest.getTestSetJobStatus).not.toHaveBeenCalled();
    });

    it('configId propio en el estado del job → 200', async () => {
      await request(app.getHttpServer())
        .get(`${base(101)}/invoicing/dian-config/41/run-test-set/5`)
        .expect(200);
      expect(dianTest.getTestSetJobStatus).toHaveBeenCalledWith('5', 41);
    });

    it('organización con NIT único (fiscal_scope ORGANIZATION) → 409', async () => {
      fiscalScopeOverride = 'ORGANIZATION';
      const res = await request(app.getHttpServer())
        .get(`${base(101)}/invoicing/dian-config/fiscal-readiness`)
        .expect(409);
      expect(JSON.stringify(res.body)).toContain('API_PARTNER_FISCAL_SCOPE_STORE_REQUIRED');
      expect(storeDian.getFiscalReadiness).not.toHaveBeenCalled();
    });
  });
});
