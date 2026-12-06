// `nodemailer` no está instalado en este árbol y EmailService solo se usa como
// tipo del constructor: se sustituye para poder cargar el servicio.
jest.mock('../../../email/email.service', () => ({ EmailService: class {} }));

import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { VendixHttpException } from '@common/errors';
import {
  API_PARTNER_PANEL_REDIRECT,
  OnboardingWizardService,
} from './onboarding-wizard.service';
import { hashTermsText } from '../../store/subscriptions/services/subscription-terms.service';

/**
 * Como persona que eligió el plan Vendix Factura API en /precios, quiero un
 * onboarding que solo me pida lo del modo aliado, sin tienda ni prueba, para
 * entrar a mi panel de aliado y luego agregar y pagar mis comercios
 * (S3, K8, K11, H8, D16, D17, P9 = A).
 *
 * Prisma se mockea con literales: el cliente compartido aún no trae
 * `API_PARTNER` / `API_PARTNER_ADMIN`.
 */
describe('OnboardingWizardService · onboarding de aliado y registro normal', () => {
  const USER_ID = 7;
  const ORG_ID = 42;
  const TERMS = 'Términos del plan de API';

  function apiPlan(overrides: Record<string, unknown> = {}) {
    return {
      id: 9,
      state: 'active',
      archived_at: null,
      is_api_plan: true,
      terms_text: TERMS,
      terms_version: 3,
      ...overrides,
    };
  }

  function build(opts: {
    plan?: Record<string, unknown> | null;
    emailVerified?: boolean;
    legalDocs?: any[];
    acceptances?: Record<number, boolean>;
    taxIdTaken?: boolean;
    roleName?: string;
    creatorId?: number;
    orgOnboarding?: boolean;
    storeCount?: number;
    updatedCount?: number;
  } = {}) {
    const prisma: any = {
      users: {
        findUnique: jest.fn().mockResolvedValue({
          organization_id: ORG_ID,
          email_verified: opts.emailVerified ?? true,
          user_roles: [{ roles: { name: opts.roleName ?? 'owner' } }],
        }),
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: opts.creatorId ?? USER_ID }),
      },
      organizations: {
        findFirst: jest
          .fn()
          .mockResolvedValue(opts.taxIdTaken ? { id: 99 } : null),
        findUnique: jest
          .fn()
          .mockResolvedValue({ onboarding: opts.orgOnboarding ?? false }),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest
          .fn()
          .mockResolvedValue({ count: opts.updatedCount ?? 1 }),
      },
      organization_settings: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({}),
        update: jest.fn().mockResolvedValue({}),
      },
      user_settings: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ config: { selected_app_type: 'ORG_ADMIN' } }),
        upsert: jest.fn().mockResolvedValue({}),
      },
      stores: {
        create: jest.fn(),
        findFirst: jest.fn(),
        count: jest.fn().mockResolvedValue(opts.storeCount ?? 0),
      },
    };
    // La transacción recibe el mismo mock como `tx`.
    prisma.$transaction = jest.fn(async (fn: (tx: any) => unknown) =>
      fn(prisma),
    );
    const globalPrisma: any = {
      subscription_plans: {
        findUnique: jest
          .fn()
          .mockResolvedValue(opts.plan === undefined ? apiPlan() : opts.plan),
      },
      legal_documents: {
        findMany: jest.fn().mockResolvedValue(opts.legalDocs ?? []),
      },
      document_acceptances: {
        findFirst: jest.fn(async ({ where }: any) =>
          opts.acceptances?.[where.document_id] ? { id: 1 } : null,
        ),
      },
    };
    const trial = { createTrialForStore: jest.fn().mockResolvedValue(null) };
    const service = new OnboardingWizardService(
      prisma,
      globalPrisma,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      trial as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const roleSpy = jest
      .spyOn(service, 'createDefaultOrgAdminRole')
      .mockResolvedValue(undefined);
    return { service, prisma, globalPrisma, trial, roleSpy };
  }

  const dto = {
    legal_name: 'Aliado S.A.S.',
    tax_id: '900123456-8',
    plan_id: 9,
    terms_accepted: true,
    terms_version: 3,
  };

  /** Ninguna escritura: ni ajustes, ni organización, ni rol, ni user_settings. */
  function expectNoWrites(prisma: any, roleSpy?: jest.SpyInstance) {
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.organization_settings.create).not.toHaveBeenCalled();
    expect(prisma.organization_settings.update).not.toHaveBeenCalled();
    expect(prisma.organizations.update).not.toHaveBeenCalled();
    expect(prisma.organizations.updateMany).not.toHaveBeenCalled();
    expect(prisma.user_settings.upsert).not.toHaveBeenCalled();
    if (roleSpy) expect(roleSpy).not.toHaveBeenCalled();
  }

  async function expectRejectedWithCode(
    promise: Promise<unknown>,
    code: string,
    status: number,
  ) {
    const error = await promise.then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(VendixHttpException);
    expect((error as VendixHttpException).errorCode).toBe(code);
    expect((error as VendixHttpException).getStatus()).toBe(status);
  }

  describe('setupApiPartner', () => {
    it('deja la organización API_PARTNER/STORE, app API_PARTNER_ADMIN, sin tienda ni prueba', async () => {
      const { service, prisma, trial, roleSpy } = build();

      const res = await service.setupApiPartner(USER_ID, dto);

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      const orgUpdate = prisma.organizations.updateMany.mock.calls[0][0];
      expect(orgUpdate.where).toEqual({ id: ORG_ID, onboarding: false });
      expect(orgUpdate.data).toMatchObject({
        account_type: 'API_PARTNER',
        fiscal_scope: 'STORE',
        operating_scope: 'STORE',
        onboarding: true,
        state: 'active',
        name: 'Aliado S.A.S.',
        legal_name: 'Aliado S.A.S.',
        tax_id: '900123456',
        verification_digit: '8',
      });
      expect(roleSpy).toHaveBeenCalledWith(ORG_ID, USER_ID, prisma);

      const settings = prisma.user_settings.upsert.mock.calls[0][0];
      expect(settings.update.app_type).toBe('API_PARTNER_ADMIN');
      expect(settings.update.config).toMatchObject({
        selected_app_type: 'API_PARTNER_ADMIN',
        onboarding_completed: true,
      });
      expect(settings.update.config.api_plan_terms_acceptance).toMatchObject({
        plan_id: 9,
        terms_version: 3,
        terms_hash: hashTermsText(TERMS),
        user_id: USER_ID,
      });

      expect(prisma.stores.create).not.toHaveBeenCalled();
      expect(trial.createTrialForStore).not.toHaveBeenCalled();
      expect(res).toMatchObject({
        onboarding_completed: true,
        app_type: 'API_PARTNER_ADMIN',
        redirect_to: API_PARTNER_PANEL_REDIRECT,
      });
    });

    it('la identidad fiscal pasa por fiscal_data (no se escribe tax_id a mano)', async () => {
      const { service, prisma } = build();

      await service.setupApiPartner(USER_ID, dto);

      const created = prisma.organization_settings.create.mock.calls[0][0];
      expect(created.data.settings.fiscal_data).toMatchObject({
        nit: '900123456-8',
        legal_name: 'Aliado S.A.S.',
      });
    });

    it('plan sin is_api_plan -> 400 y no toca la organización', async () => {
      const { service, prisma } = build({
        plan: apiPlan({ is_api_plan: false }),
      });

      await expect(service.setupApiPartner(USER_ID, dto)).rejects.toThrow(
        BadRequestException,
      );
      expectNoWrites(prisma);
    });

    it('plan inexistente o inactivo -> 400', async () => {
      await expect(
        build({ plan: null }).service.setupApiPartner(USER_ID, dto),
      ).rejects.toThrow(BadRequestException);
      await expect(
        build({ plan: apiPlan({ state: 'inactive' }) }).service.setupApiPartner(
          USER_ID,
          dto,
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('términos de versión vieja -> 400', async () => {
      const { service, prisma } = build();

      await expect(
        service.setupApiPartner(USER_ID, { ...dto, terms_version: 2 }),
      ).rejects.toThrow(BadRequestException);
      expectNoWrites(prisma);
    });

    it('términos sin aceptar -> 400', async () => {
      const { service } = build();

      await expect(
        service.setupApiPartner(USER_ID, { ...dto, terms_accepted: false }),
      ).rejects.toThrow(BadRequestException);
    });

    it('correo sin verificar -> 400', async () => {
      const { service } = build({ emailVerified: false });

      await expect(service.setupApiPartner(USER_ID, dto)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('exige los documentos legales de plataforma como completeWizard', async () => {
      const { service, prisma } = build({
        legalDocs: [{ id: 5, title: 'Términos de servicio', version: '2' }],
      });

      await expect(service.setupApiPartner(USER_ID, dto)).rejects.toThrow(
        /Debe aceptar los Términos de servicio/,
      );
      expectNoWrites(prisma);
    });

    it('NIT ya usado por otra organización -> 409', async () => {
      const { service, prisma } = build({ taxIdTaken: true });

      await expect(service.setupApiPartner(USER_ID, dto)).rejects.toThrow(
        ConflictException,
      );
      expectNoWrites(prisma);
    });

    describe('guardias: solo el dueño de una organización nueva', () => {
      it('organización que ya terminó el onboarding -> 409 sin escrituras', async () => {
        const { service, prisma, roleSpy } = build({ orgOnboarding: true });

        await expectRejectedWithCode(
          service.setupApiPartner(USER_ID, dto),
          'API_PARTNER_ONBOARDING_ORG_COMPLETED',
          409,
        );
        expectNoWrites(prisma, roleSpy);
      });

      it('organización con tiendas -> 409 sin escrituras', async () => {
        const { service, prisma, roleSpy } = build({ storeCount: 1 });

        await expectRejectedWithCode(
          service.setupApiPartner(USER_ID, dto),
          'API_PARTNER_ONBOARDING_ORG_HAS_STORES',
          409,
        );
        expect(prisma.stores.count).toHaveBeenCalledWith({
          where: { organization_id: ORG_ID },
        });
        expectNoWrites(prisma, roleSpy);
      });

      it('empleado sin rol owner -> 403 sin escrituras', async () => {
        const { service, prisma, roleSpy } = build({ roleName: 'cashier' });

        await expectRejectedWithCode(
          service.setupApiPartner(USER_ID, dto),
          'API_PARTNER_ONBOARDING_NOT_OWNER',
          403,
        );
        expectNoWrites(prisma, roleSpy);
      });

      it('owner que no creó la organización -> 403 sin escrituras', async () => {
        const { service, prisma, roleSpy } = build({ creatorId: 1 });

        await expectRejectedWithCode(
          service.setupApiPartner(USER_ID, dto),
          'API_PARTNER_ONBOARDING_NOT_OWNER',
          403,
        );
        expectNoWrites(prisma, roleSpy);
      });

      it('otra petición terminó el onboarding en medio -> 409 y la transacción se revierte', async () => {
        const { service, prisma, roleSpy } = build({ updatedCount: 0 });

        await expectRejectedWithCode(
          service.setupApiPartner(USER_ID, dto),
          'API_PARTNER_ONBOARDING_ORG_COMPLETED',
          409,
        );
        expect(roleSpy).not.toHaveBeenCalled();
        expect(prisma.user_settings.upsert).not.toHaveBeenCalled();
      });
    });

    describe('NIT', () => {
      it.each([
        ['letras', 'ABC123456'],
        ['solo separadores', '...--'],
        ['muy corto', '1234'],
        ['dígito de verificación que no coincide', '900123456-7'],
      ])('%s -> 400 sin escrituras', async (_label, taxId) => {
        const { service, prisma, roleSpy } = build();

        await expectRejectedWithCode(
          service.setupApiPartner(USER_ID, { ...dto, tax_id: taxId }),
          'API_PARTNER_ONBOARDING_INVALID_TAX_ID',
          400,
        );
        expectNoWrites(prisma, roleSpy);
      });

      it('acepta el NIT con puntos y sin DV', async () => {
        const { service, prisma } = build();

        await service.setupApiPartner(USER_ID, {
          ...dto,
          tax_id: '900.123.456',
        });

        expect(prisma.organizations.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { tax_id: '900123456', id: { not: ORG_ID } },
          }),
        );
        expect(prisma.organizations.updateMany).toHaveBeenCalledTimes(1);
      });
    });

    it('plan sin texto de términos -> registra igual la aceptación con su versión', async () => {
      const { service, prisma } = build({
        plan: apiPlan({ terms_text: null, terms_version: 1 }),
      });

      await service.setupApiPartner(USER_ID, {
        ...dto,
        terms_accepted: undefined,
        terms_version: undefined,
      });

      const settings = prisma.user_settings.upsert.mock.calls[0][0];
      expect(settings.update.config.api_plan_terms_acceptance).toMatchObject({
        plan_id: 9,
        terms_version: 1,
        terms_hash: null,
        user_id: USER_ID,
      });
    });

    it('NIT tomado en carrera (P2002) -> 409', async () => {
      const { service, prisma } = build();
      prisma.organizations.updateMany.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('dup', {
          code: 'P2002',
          clientVersion: 'test',
        }),
      );

      await expect(service.setupApiPartner(USER_ID, dto)).rejects.toThrow(
        ConflictException,
      );
      expect(prisma.user_settings.upsert).not.toHaveBeenCalled();
    });
  });

  describe('registro normal (sin cambios)', () => {
    it('setupStore sigue llamando createTrialForStore con la tienda y la organización', async () => {
      const { service, prisma, trial } = build();
      prisma.stores.findFirst.mockResolvedValue(null);
      (prisma as any).$transaction = jest.fn(async (fn: any) => fn({}));
      (service as any).generateUniqueStoreSlug = jest
        .fn()
        .mockResolvedValue('mi-tienda');
      (service as any).storeBootstrapHelper = {
        createStoreWithDefaultLocation: jest
          .fn()
          .mockResolvedValue({ store: { id: 77, slug: 'mi-tienda' } }),
      };
      (service as any).staffProvisioning = {
        provisionStaffMembership: jest.fn().mockResolvedValue(undefined),
      };
      (service as any).settingsService = {
        ensureDefaults: jest.fn().mockResolvedValue(undefined),
      };
      prisma.stores.findUnique = jest.fn().mockResolvedValue({ id: 77 });
      const tx = {
        store_settings: { upsert: jest.fn().mockResolvedValue({}) },
      };
      (prisma as any).$transaction = jest.fn(async (fn: any) => fn(tx));

      await service.setupStore(USER_ID, { name: 'Mi tienda' } as any);

      expect(trial.createTrialForStore).toHaveBeenCalledWith(77, ORG_ID, tx);
    });
  });
});
