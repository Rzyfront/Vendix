import { Test, TestingModule } from '@nestjs/testing';
import { ConflictException } from '@nestjs/common';
import { AuthService } from './auth.service';
import { LoginLockoutService } from './services/login-lockout.service';
import { GeoIpService } from '@common/geoip/geoip.service';
import { TestLoginLockoutService } from '../../testing/fake-lockout-redis';
import { ConcurrentSessionsService } from './services/concurrent-sessions.service';
import { CustomerFlowSenderService } from '../store/template-flows/customer-flow-sender.service';
import { GlobalPrismaService as PrismaService } from '../../prisma/services/global-prisma.service';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { EmailService } from '../../email/email.service';
import { AuditService } from '../../common/audit/audit.service';
import { OnboardingService } from '../organization/onboarding/onboarding.service';
import { EmailBrandingService } from '../../email/services/email-branding.service';
import { DefaultPanelUIService } from '../../common/services/default-panel-ui.service';
import { CustomersService } from '../store/customers/customers.service';
import { S3Service } from '@common/services/s3.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import * as bcrypt from 'bcrypt';

// El spec principal de auth no corre en este árbol (nodemailer no resuelve):
// se sustituye el servicio de correo, que el login del aliado no usa.
jest.mock('../../email/email.service', () => ({ EmailService: class {} }));

describe('AuthService.login — aliado API (S14)', () => {
  let service: AuthService;
  let prismaService: PrismaService;

  // QUI-1093: tope de sesiones concurrentes del plan.
  const mockConcurrentSessions = {
    assertCanOpen: jest.fn().mockResolvedValue({ closed: [] }),
    assertCanKeep: jest.fn().mockResolvedValue(undefined),
    newSessionKey: jest.fn(() => 'sid-test'),
    endReason: jest.fn().mockResolvedValue(null),
    limitDroppedMessage: jest.fn(() => 'caída por el tope'),
    releaseFailedLogin: jest.fn().mockResolvedValue(undefined),
    // Candado por tienda: la transacción del mock es el mismo cliente.
    withStoreLock: jest.fn(
      (_storeId: number, fn: (tx: unknown) => Promise<unknown>) =>
        fn(mockPrismaService),
    ),
  };

  const mockPrismaService = {
    users: {
      // `login` entra por findUserAccountsByEmail, que lee con findMany: un
      // mismo email puede tener cuenta en varias organizaciones, así que primero
      // se resuelven las candidatas y solo después se elige una. findFirst
      // sigue declarado porque otros caminos del servicio lo usan.
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    user_settings: {
      findUnique: jest.fn(),
      update: jest.fn(),
      upsert: jest.fn(),
    },
    organizations: {
      findUnique: jest.fn(),
    },
    stores: {
      findUnique: jest.fn(),
      // `login` resuelve la organización a partir del store_slug cuando el
      // cliente no manda organization_slug, y esa lectura es findFirst: el slug
      // de tienda solo es único DENTRO de la organización, no globalmente.
      findFirst: jest.fn(),
      // QUI-943: la recuperación de staff acepta el V-link de la tienda; como
      // el slug de tienda solo es único dentro de la organización, se leen
      // TODAS las tiendas con ese slug.
      findMany: jest.fn().mockResolvedValue([]),
    },
    store_users: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
    },
    refresh_tokens: {
      create: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn(),
      deleteMany: jest.fn(),
    },
    login_attempts: {
      create: jest.fn(),
    },
    password_reset_tokens: {
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      create: jest.fn().mockResolvedValue({}),
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    email_verification_tokens: {
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    user_roles: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn(),
    },
    // Acepta las dos formas de Prisma: callback interactivo y arreglo de
    // operaciones (resetPassword de staff usa el arreglo).
    $transaction: jest.fn((arg) =>
      Array.isArray(arg) ? Promise.all(arg) : arg(mockPrismaService),
    ),
  };

  const mockJwtService = {
    sign: jest.fn(() => 'token'),
    verify: jest.fn(),
  };

  const mockConfigService = {
    get: jest.fn(),
  };

  const mockEmailService = {
    sendPasswordResetEmail: jest.fn().mockResolvedValue({ success: true }),
  };
  const mockAuditService = {
    logAuth: jest.fn(),
  };
  const mockOnboardingService = {};
  // El login firma el snapshot de sesión: resuelve branding, genera el panel_ui
  // por defecto para el app_type y firma las URLs de avatar/logo. Sin estos
  // dobles el módulo no compila y ninguna aserción de login corre.
  const mockEmailBrandingService = {
    getStoreBranding: jest.fn().mockResolvedValue({}),
    getOrganizationBranding: jest.fn().mockResolvedValue({}),
    getStoreEcommerceUrl: jest.fn().mockResolvedValue('https://tienda.test'),
  };
  const mockDefaultPanelUIService = {
    generatePanelUI: jest.fn().mockReturnValue({}),
  };
  // signUrl devuelve la entrada: la firma de S3 es contrato de S3Service y
  // tiene sus propios tests; una firma falsa solo ensuciaría las aserciones.
  const mockS3Service = {
    signUrl: jest.fn((url) => url),
    sanitizeForStorage: jest.fn((url) => url),
  };
  const mockEventEmitter = { emit: jest.fn() };

  /**
   * Fila de `users` tal como la trae findUserAccountsByEmail: con la
   * organización embebida y `user_roles.roles.role_permissions.permissions`,
   * porque login() deriva los permisos planos desde esa misma consulta en vez de
   * hacer un segundo fetch.
   */
  function accountRow(overrides: Record<string, any> = {}) {
    return {
      id: 1,
      email: 'test@test.com',
      password: 'hashed',
      organization_id: 1,
      state: 'active',
      failed_login_attempts: 0,
      organizations: {
        id: 1,
        name: 'Org A',
        slug: 'org-a',
        logo_url: null,
      },
      user_roles: [],
      ...overrides,
    };
  }

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: PrismaService, useValue: mockPrismaService },
        { provide: JwtService, useValue: mockJwtService },
        { provide: ConfigService, useValue: mockConfigService },
        { provide: EmailService, useValue: mockEmailService },
        { provide: AuditService, useValue: mockAuditService },
        { provide: OnboardingService, useValue: mockOnboardingService },
        { provide: EmailBrandingService, useValue: mockEmailBrandingService },
        {
          provide: DefaultPanelUIService,
          useValue: mockDefaultPanelUIService,
        },
        { provide: S3Service, useValue: mockS3Service },
        { provide: EventEmitter2, useValue: mockEventEmitter },
        // DEPENDENCIA MUERTA: inyectada en AuthService y nunca usada.
        { provide: CustomersService, useValue: {} },
        {
          provide: LoginLockoutService,
          useValue: new TestLoginLockoutService(),
        },
        { provide: GeoIpService, useValue: new GeoIpService() },
        {
          provide: ConcurrentSessionsService,
          useValue: mockConcurrentSessions,
        },
        // The customer welcome asks its flow first; as a store without configuration.
        {
          provide: CustomerFlowSenderService,
          useValue: {
            send: jest.fn().mockResolvedValue({ send_default_email: true, email: null, whatsapp: null }),
          },
        },
      ],
    }).compile();

    service = module.get<AuthService>(AuthService);
    prismaService = module.get<PrismaService>(PrismaService);
  });

  describe('aliado API fuera de las apps de Vendix (S14, K1, K2)', () => {
    async function partnerRow(account_type: string) {
      return accountRow({
        email: 'aliado@test.com',
        password: await bcrypt.hash('123', 4),
        organizations: {
          id: 1,
          name: 'Org A',
          slug: 'org-a',
          logo_url: null,
          account_type,
        },
        user_roles: [{ roles: { name: 'owner', role_permissions: [] } }],
      });
    }

    beforeEach(() => {
      mockPrismaService.refresh_tokens.create.mockResolvedValue({});
      mockPrismaService.users.update.mockResolvedValue({});
      mockPrismaService.refresh_tokens.create.mockClear();
      mockPrismaService.user_settings.upsert.mockReset();
      mockPrismaService.stores.findFirst.mockReset();
      mockPrismaService.store_users.findFirst.mockReset();
    });

    it('el aliado con app ORG_ADMIN guardada entra solo a API_PARTNER_ADMIN, sin tienda', async () => {
      mockPrismaService.users.findMany.mockResolvedValue([
        await partnerRow('API_PARTNER'),
      ]);
      mockPrismaService.user_settings.findUnique.mockResolvedValue({
        id: 5,
        user_id: 1,
        app_type: 'ORG_ADMIN',
        config: {},
      });
      mockPrismaService.user_settings.upsert.mockResolvedValue({
        id: 5,
        user_id: 1,
        app_type: 'API_PARTNER_ADMIN',
        config: {},
      });

      const result: any = await service.login({
        email: 'aliado@test.com',
        password: '123',
      });

      expect(mockPrismaService.user_settings.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: { app_type: 'API_PARTNER_ADMIN' },
        }),
      );
      expect(result.user_settings.app_type).toBe('API_PARTNER_ADMIN');
      expect(mockPrismaService.refresh_tokens.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            app_type: 'API_PARTNER_ADMIN',
            store_id: null,
          }),
        }),
      );
      expect(mockPrismaService.stores.findFirst).not.toHaveBeenCalled();
    });

    it('el aliado con store_slug no obtiene token de tienda: 403', async () => {
      mockPrismaService.users.findMany.mockResolvedValue([
        await partnerRow('API_PARTNER'),
      ]);
      mockPrismaService.stores.findFirst.mockResolvedValue({
        id: 10,
        slug: 'store-a',
        organization_id: 1,
        organizations: { slug: 'org-a' },
      });
      mockPrismaService.stores.findUnique.mockResolvedValue({
        id: 10,
        slug: 'store-a',
        organization_id: 1,
        is_active: true,
      });
      mockPrismaService.store_users.findFirst.mockResolvedValue({
        store: { id: 10, organizations: { id: 1 } },
      });
      mockPrismaService.user_settings.findUnique.mockResolvedValue({
        id: 5,
        user_id: 1,
        app_type: 'API_PARTNER_ADMIN',
        config: {},
      });

      await expect(
        service.login({
          email: 'aliado@test.com',
          password: '123',
          store_slug: 'store-a',
        }),
      ).rejects.toMatchObject({
        message: 'Este comercio se administra desde el panel de aliado',
      });
      expect(mockPrismaService.refresh_tokens.create).not.toHaveBeenCalled();
    });

    it('una cuenta no aliada con API_PARTNER_ADMIN guardado no entra a esa app: 403', async () => {
      mockPrismaService.users.findMany.mockResolvedValue([
        await partnerRow('MULTI_STORE_ORG'),
      ]);
      mockPrismaService.user_settings.findUnique.mockResolvedValue({
        id: 5,
        user_id: 1,
        app_type: 'API_PARTNER_ADMIN',
        config: {},
      });

      await expect(
        service.login({ email: 'aliado@test.com', password: '123' }),
      ).rejects.toMatchObject({
        message: 'Esta app es solo para aliados de Vendix Factura API',
      });
      expect(mockPrismaService.refresh_tokens.create).not.toHaveBeenCalled();
    });

    it('una cuenta MULTI_STORE_ORG normal entra como hoy, sin tocar user_settings', async () => {
      mockPrismaService.users.findMany.mockResolvedValue([
        await partnerRow('MULTI_STORE_ORG'),
      ]);
      mockPrismaService.user_settings.findUnique.mockResolvedValue({
        id: 5,
        user_id: 1,
        app_type: 'ORG_ADMIN',
        config: {},
      });

      const result: any = await service.login({
        email: 'aliado@test.com',
        password: '123',
      });

      expect(result.access_token).toBe('token');
      expect(mockPrismaService.user_settings.upsert).not.toHaveBeenCalled();
      expect(mockPrismaService.refresh_tokens.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ app_type: 'ORG_ADMIN' }),
        }),
      );
    });
  });
});
