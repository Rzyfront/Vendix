import { Test, TestingModule } from '@nestjs/testing';
import { AuthService } from './auth.service';
import { GlobalPrismaService as PrismaService } from '../../prisma/services/global-prisma.service';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { EmailService } from '../../email/email.service';
import { EmailBrandingService } from '../../email/services/email-branding.service';
import { AuditService } from '../../common/audit/audit.service';
import { OnboardingService } from '../organization/onboarding/onboarding.service';
import { CustomersService } from '../store/customers/customers.service';
import { DefaultPanelUIService } from '../../common/services/default-panel-ui.service';
import { LoginLockoutService } from './services/login-lockout.service';
import { GeoIpService } from '@common/geoip/geoip.service';
import { TestLoginLockoutService } from '../../testing/fake-lockout-redis';
import { ConcurrentSessionsService } from './services/concurrent-sessions.service';
import { CustomerFlowSenderService } from '../store/template-flows/customer-flow-sender.service';
import { S3Service } from '../../common/services/s3.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  ConflictException,
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { SENSITIVE_USER_FIELDS } from '@common/utils/safe-user-select.util';

describe('AuthService - Owner Registration Flow', () => {
  let service: AuthService;
  let prismaService: PrismaService;
  let emailService: EmailService;
  let jwtService: JwtService;
  let auditService: AuditService;

  const mockPrismaService = {
    subscription_plans: {
      findFirst: jest.fn(),
    },
    organizations: {
      findUnique: jest.fn(),
      create: jest.fn(),
    },
    users: {
      findFirst: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      findUnique: jest.fn(),
    },
    roles: {
      findFirst: jest.fn(),
    },
    user_roles: {
      findFirst: jest.fn(),
      create: jest.fn(),
    },
    user_settings: {
      create: jest.fn(),
      findUnique: jest.fn(),
    },
    email_verification_tokens: {
      create: jest.fn(),
      findUnique: jest.fn(),
      updateMany: jest.fn(),
      update: jest.fn(),
    },
    refresh_tokens: {
      create: jest.fn(),
    },
    login_attempts: {
      create: jest.fn(),
    },
    store_users: {
      findFirst: jest.fn(),
    },
    stores: {
      findFirst: jest.fn(),
    },
    $transaction: jest.fn((cb) => cb(mockPrismaService)),
  };

  const mockEmailService = {
    sendVerificationEmail: jest.fn(),
    sendWelcomeEmail: jest.fn(),
  };

  // As a store without configuration: the default welcome goes out.
  const mockCustomerFlows = {
    send: jest.fn().mockResolvedValue({ send_default_email: true, email: null, whatsapp: null }),
  };

  const mockJwtService = {
    sign: jest.fn(() => 'mock-access-token'),
    verify: jest.fn(() => ({ sub: 1, organization_id: 1, store_id: null })),
  };

  const mockConfigService = {
    get: jest.fn((key: string) => {
      const config = {
        JWT_SECRET: 'test-secret',
        JWT_REFRESH_SECRET: 'test-refresh-secret',
        JWT_REFRESH_EXPIRES_IN: '7d',
      };
      return config[key];
    }),
  };

  const mockAuditService = {
    logCreate: jest.fn(),
    logAuth: jest.fn(),
    logUpdate: jest.fn(),
  };

  const mockOnboardingService = {
    getUserOnboardingStatus: jest.fn(),
  };

  // AuthService also injects these (added over time); registerOwner only calls
  // defaultPanelUIService.generatePanelUI, the rest are provided for DI only.
  const mockDefaultPanelUIService = {
    generatePanelUI: jest
      .fn()
      .mockResolvedValue({ panel_ui: {}, preferences: {} }),
  };
  const mockEmailBrandingService = {};
  const mockS3Service = {};
  const mockEventEmitter = { emit: jest.fn() };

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
        {
          provide: DefaultPanelUIService,
          useValue: mockDefaultPanelUIService,
        },
        {
          provide: EmailBrandingService,
          useValue: mockEmailBrandingService,
        },
        { provide: S3Service, useValue: mockS3Service },
        { provide: EventEmitter2, useValue: mockEventEmitter },
        // DEPENDENCIA MUERTA: AuthService inyecta CustomersService y no llama a
        // ningún método suyo (grep `customersService` en auth.service.ts → solo
        // la línea del constructor). Arrastra el módulo de clientes al grafo de
        // auth sin motivo. El stub vacío deja pasar la resolución; el ctor
        // debería perder el parámetro.
        { provide: CustomersService, useValue: {} },
        // Pre-existing gap: AuthService also injects ConcurrentSessionsService.
        {
          provide: LoginLockoutService,
          useValue: new TestLoginLockoutService(),
        },
        { provide: GeoIpService, useValue: new GeoIpService() },
        {
          provide: ConcurrentSessionsService,
          useValue: { newSessionKey: () => 'sid-test' },
        },
        // The customer welcome asks its flow first; as a store without configuration.
        { provide: CustomerFlowSenderService, useValue: mockCustomerFlows },
      ],
    }).compile();

    service = module.get<AuthService>(AuthService);
    prismaService = module.get<PrismaService>(PrismaService);
    emailService = module.get<EmailService>(EmailService);
    jwtService = module.get<JwtService>(JwtService);
    auditService = module.get<AuditService>(AuditService);

    // Reset all mocks
    jest.clearAllMocks();
  });

  describe('registerOwner', () => {
    const validOwnerData = {
      organization_name: 'Test Organization',
      email: 'owner@test.com',
      password: 'Password@123',
      first_name: 'John',
      last_name: 'Doe',
      phone: '+1234567890',
    };

    const clientInfo = {
      ip_address: '127.0.0.1',
      user_agent: 'Test-Agent',
    };

    it('should register owner successfully with complete flow', async () => {
      // Arrange
      const hashedPassword = await bcrypt.hash(validOwnerData.password, 12);
      const mockOrganization = {
        id: 1,
        name: validOwnerData.organization_name,
        slug: 'test-organization',
        email: validOwnerData.email,
        state: 'draft',
      };
      const mockUser = {
        id: 1,
        email: validOwnerData.email,
        first_name: validOwnerData.first_name,
        last_name: validOwnerData.last_name,
        password: hashedPassword,
        email_verified: false,
        organization_id: 1,
        username: 'owner@test.com',
        two_factor_secret: 'JBSWY3DPEHPK3PXP',
        failed_login_attempts: 0,
        locked_until: null,
        user_roles: [
          {
            roles: {
              name: 'owner',
              role_permissions: [],
            },
          },
        ],
      };
      const mockUserSettings = {
        user_id: 1,
        app_type: 'ORG_ADMIN',
        config: {
          panel_ui: {
            stores: true,
            users: true,
            dashboard: true,
            orders: true,
            analytics: true,
            reports: true,
            inventory: true,
            billing: true,
            ecommerce: true,
            audit: true,
            settings: true,
          },
        },
      };
      const mockOwnerRole = { id: 1, name: 'owner' };

      mockPrismaService.organizations.findUnique
        .mockResolvedValueOnce(null) // First call: check if org exists by slug
        .mockResolvedValueOnce({ slug: 'test-organization' }); // Second call: get org for email service
      mockPrismaService.users.findFirst.mockResolvedValue(null); // No existing user
      mockPrismaService.roles.findFirst.mockResolvedValue(mockOwnerRole);
      mockPrismaService.organizations.create.mockResolvedValue(
        mockOrganization,
      );
      mockPrismaService.users.create.mockResolvedValue(mockUser);
      mockPrismaService.user_settings.create.mockResolvedValue(
        mockUserSettings,
      );
      mockPrismaService.user_roles.findFirst.mockResolvedValue(null);
      mockPrismaService.user_roles.create.mockResolvedValue({});
      mockPrismaService.users.findUnique.mockResolvedValue(mockUser);
      mockPrismaService.email_verification_tokens.create.mockResolvedValue({});
      mockPrismaService.refresh_tokens.create.mockResolvedValue({});
      mockPrismaService.login_attempts.create.mockResolvedValue({});
      mockPrismaService.user_settings.findUnique.mockResolvedValue(
        mockUserSettings,
      );

      // Act
      const result = await service.registerOwner(validOwnerData, clientInfo);

      // Assert
      expect(result).toBeDefined();
      expect(result.user.email).toBe(validOwnerData.email);
      expect(result.user.first_name).toBe(validOwnerData.first_name);
      expect(result.user.last_name).toBe(validOwnerData.last_name);
      expect(result.user.email_verified).toBe(false);
      expect(result.user.roles).toContain('owner');
      expect(result.access_token).toBe('mock-access-token');
      expect(result.refresh_token).toBeDefined();
      expect(result.wasExistingUser).toBe(false);
      for (const field of SENSITIVE_USER_FIELDS) {
        expect(result.user).not.toHaveProperty(field);
      }

      // Verify service calls
      expect(mockPrismaService.organizations.findUnique).toHaveBeenCalledWith({
        where: { slug: 'test-organization' },
      });
      // Registration happens before the user picks store-vs-organization, so the
      // org is created in the safest, upgradeable scope: SINGLE_STORE/STORE/STORE.
      // (`selectAppType` later locks the final scope.)
      expect(mockPrismaService.organizations.create).toHaveBeenCalledWith({
        data: {
          name: validOwnerData.organization_name,
          slug: 'test-organization',
          email: validOwnerData.email,
          state: 'draft',
          account_type: 'SINGLE_STORE',
          operating_scope: 'STORE',
          fiscal_scope: 'STORE',
        },
      });
      expect(mockEmailService.sendVerificationEmail).toHaveBeenCalledWith(
        validOwnerData.email,
        expect.any(String),
        'John Doe',
        'test-organization',
      );
      expect(mockAuditService.logCreate).toHaveBeenCalledTimes(2);
      // QUI-1394: the token and its row share the key, so «Seguridad» knows
      // which session is this one from the first minute.
      expect(mockJwtService.sign).toHaveBeenCalledWith(
        expect.objectContaining({ sid: 'sid-test', app_type: 'ORG_ADMIN' }),
        expect.anything(),
      );
      expect(mockPrismaService.refresh_tokens.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          session_key: 'sid-test',
          app_type: 'ORG_ADMIN',
          store_id: null,
        }),
      });
    });

    it('persists intended_plan in user_settings.config next to the panel config', async () => {
      const mockUser = {
        id: 1,
        email: validOwnerData.email,
        first_name: 'John',
        last_name: 'Doe',
        email_verified: false,
        organization_id: 1,
        username: 'owner@test.com',
        user_roles: [{ roles: { name: 'owner', role_permissions: [] } }],
      };
      mockPrismaService.organizations.findUnique
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ slug: 'test-organization' });
      mockPrismaService.users.findFirst.mockResolvedValue(null);
      mockPrismaService.roles.findFirst.mockResolvedValue({ id: 1 });
      mockPrismaService.organizations.create.mockResolvedValue({
        id: 1,
        name: 'Test Organization',
        slug: 'test-organization',
        email: validOwnerData.email,
        state: 'draft',
      });
      mockPrismaService.users.create.mockResolvedValue(mockUser);
      mockPrismaService.user_settings.create.mockResolvedValue({});
      mockPrismaService.user_roles.findFirst.mockResolvedValue(null);
      mockPrismaService.user_roles.create.mockResolvedValue({});
      mockPrismaService.users.findUnique.mockResolvedValue(mockUser);
      mockPrismaService.email_verification_tokens.create.mockResolvedValue({});
      mockPrismaService.refresh_tokens.create.mockResolvedValue({});
      mockPrismaService.login_attempts.create.mockResolvedValue({});
      mockPrismaService.user_settings.findUnique.mockResolvedValue({
        config: {},
      });
      mockPrismaService.subscription_plans.findFirst.mockResolvedValue({
        code: 'emprendedor',
      });

      await service.registerOwner(
        {
          ...validOwnerData,
          intended_plan: {
            plan: 'emprendedor',
            billing_cycle: 'annual',
            source: 'pricing',
          },
        } as any,
        clientInfo,
      );

      const created =
        mockPrismaService.user_settings.create.mock.calls[0][0].data;
      expect(created.config.panel_ui).toBeDefined();
      expect(created.config.intended_plan).toMatchObject({
        plan: 'emprendedor',
        billing_cycle: 'annual',
        source: 'pricing',
        reminder_sent_at: null,
      });
      expect(typeof created.config.intended_plan.chosen_at).toBe('string');
    });

    it('stores the signup source on the organization with the channel derived server-side (OPS-37)', async () => {
      const mockUser = {
        id: 1,
        email: validOwnerData.email,
        first_name: 'John',
        last_name: 'Doe',
        email_verified: false,
        organization_id: 1,
        username: 'owner@test.com',
        user_roles: [{ roles: { name: 'owner', role_permissions: [] } }],
      };
      mockPrismaService.organizations.findUnique
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ slug: 'test-organization' });
      mockPrismaService.users.findFirst.mockResolvedValue(null);
      mockPrismaService.roles.findFirst.mockResolvedValue({ id: 1 });
      mockPrismaService.organizations.create.mockResolvedValue({
        id: 1,
        name: 'Test Organization',
        slug: 'test-organization',
        email: validOwnerData.email,
        state: 'draft',
      });
      mockPrismaService.users.create.mockResolvedValue(mockUser);
      mockPrismaService.user_settings.create.mockResolvedValue({});
      mockPrismaService.user_roles.findFirst.mockResolvedValue(null);
      mockPrismaService.user_roles.create.mockResolvedValue({});
      mockPrismaService.users.findUnique.mockResolvedValue(mockUser);
      mockPrismaService.email_verification_tokens.create.mockResolvedValue({});
      mockPrismaService.refresh_tokens.create.mockResolvedValue({});
      mockPrismaService.login_attempts.create.mockResolvedValue({});
      mockPrismaService.user_settings.findUnique.mockResolvedValue({
        config: {},
      });

      await service.registerOwner(
        {
          ...validOwnerData,
          signup_attribution: {
            referrer_host: 'www.google.com',
            landing_path: '/comparativas/software-pos-colombia',
            // A client-sent channel is ignored: the server derives it.
            channel: 'paid',
          },
        } as any,
        clientInfo,
      );

      const data = mockPrismaService.organizations.create.mock.calls[0][0].data;
      expect(data.signup_attribution).toMatchObject({
        channel: 'organic_search',
        referrer_host: 'google.com',
        landing_path: '/comparativas/software-pos-colombia',
        has_gclid: false,
      });
      expect(typeof data.signup_attribution.recorded_at).toBe('string');
    });

    it('drops an unknown or inactive intended plan instead of trusting the browser', async () => {
      const mockUser = {
        id: 1,
        email: validOwnerData.email,
        first_name: 'John',
        last_name: 'Doe',
        email_verified: false,
        organization_id: 1,
        username: 'owner@test.com',
        user_roles: [{ roles: { name: 'owner', role_permissions: [] } }],
      };
      mockPrismaService.organizations.findUnique
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ slug: 'test-organization' });
      mockPrismaService.users.findFirst.mockResolvedValue(null);
      mockPrismaService.roles.findFirst.mockResolvedValue({ id: 1 });
      mockPrismaService.organizations.create.mockResolvedValue({
        id: 1,
        name: 'Test Organization',
        slug: 'test-organization',
        email: validOwnerData.email,
        state: 'draft',
      });
      mockPrismaService.users.create.mockResolvedValue(mockUser);
      mockPrismaService.user_settings.create.mockResolvedValue({});
      mockPrismaService.user_roles.findFirst.mockResolvedValue(null);
      mockPrismaService.user_roles.create.mockResolvedValue({});
      mockPrismaService.users.findUnique.mockResolvedValue(mockUser);
      mockPrismaService.email_verification_tokens.create.mockResolvedValue({});
      mockPrismaService.refresh_tokens.create.mockResolvedValue({});
      mockPrismaService.login_attempts.create.mockResolvedValue({});
      mockPrismaService.user_settings.findUnique.mockResolvedValue({
        config: {},
      });
      mockPrismaService.subscription_plans.findFirst.mockResolvedValue(null);

      await service.registerOwner(
        {
          ...validOwnerData,
          intended_plan: { plan: 'plan-borrador', source: 'pricing' },
        } as any,
        clientInfo,
      );

      const lookup =
        mockPrismaService.subscription_plans.findFirst.mock.calls[0][0];
      expect(lookup.where).toMatchObject({ state: 'active' });
      const created =
        mockPrismaService.user_settings.create.mock.calls[0][0].data;
      expect(created.config.panel_ui).toBeDefined();
      expect(created.config.intended_plan).toBeUndefined();
    });

    it('should throw ConflictException if organization already exists', async () => {
      // Arrange
      const existingOrg = {
        id: 1,
        name: 'Existing Org',
        slug: 'test-organization',
      };
      mockPrismaService.organizations.findUnique.mockResolvedValue(existingOrg);

      // Act & Assert
      await expect(
        service.registerOwner(validOwnerData, clientInfo),
      ).rejects.toThrow(ConflictException);

      expect(mockPrismaService.organizations.findUnique).toHaveBeenCalledWith({
        where: { slug: 'test-organization' },
      });
    });

    it('should throw ConflictException if user has pending onboarding', async () => {
      // Arrange
      const existingUser = {
        id: 1,
        email: validOwnerData.email,
        organization_id: 1,
        user_roles: [{ roles: { name: 'owner' } }],
        organizations: { onboarding: false },
      };
      const existingOrg = {
        id: 1,
        name: 'Pending Org',
        slug: 'pending-org',
        email: validOwnerData.email,
        state: 'draft',
        created_at: new Date(),
      };

      mockPrismaService.organizations.findUnique
        .mockResolvedValueOnce(null) // First call: check if org exists by slug
        .mockResolvedValueOnce(existingOrg); // Second call: get org details for error response
      mockPrismaService.users.findFirst.mockResolvedValue(existingUser);

      // Act & Assert
      await expect(
        service.registerOwner(validOwnerData, clientInfo),
      ).rejects.toThrow(ConflictException);

      expect(mockPrismaService.users.findFirst).toHaveBeenCalledWith({
        where: {
          email: { equals: validOwnerData.email, mode: 'insensitive' },
          organizations: { onboarding: false },
          user_roles: {
            some: { roles: { name: 'owner' } },
          },
        },
        include: {
          user_roles: { include: { roles: true } },
        },
      });
    });

    it('should throw BadRequestException if owner role not found', async () => {
      // Arrange
      mockPrismaService.organizations.findUnique.mockResolvedValue(null);
      mockPrismaService.users.findFirst.mockResolvedValue(null);
      mockPrismaService.roles.findFirst.mockResolvedValue(null);

      // Act & Assert
      await expect(
        service.registerOwner(validOwnerData, clientInfo),
      ).rejects.toThrow('Role not found'); // ErrorCodes.AUTH_ROLE_001
    });

    it('should handle email service failure gracefully', async () => {
      // Arrange
      const hashedPassword = await bcrypt.hash(validOwnerData.password, 12);
      const mockOrganization = {
        id: 1,
        name: validOwnerData.organization_name,
        slug: 'test-organization',
        email: validOwnerData.email,
        state: 'draft',
      };
      const mockUser = {
        id: 1,
        email: validOwnerData.email,
        first_name: validOwnerData.first_name,
        last_name: validOwnerData.last_name,
        password: hashedPassword,
        email_verified: false,
        organization_id: 1,
        username: 'owner@test.com',
        user_roles: [
          {
            roles: {
              name: 'owner',
              role_permissions: [],
            },
          },
        ],
      };
      const mockUserSettings = {
        user_id: 1,
        app_type: 'ORG_ADMIN',
        config: { panel_ui: {} },
      };
      const mockOwnerRole = { id: 1, name: 'owner' };

      mockPrismaService.organizations.findUnique.mockResolvedValue(null);
      mockPrismaService.users.findFirst.mockResolvedValue(null);
      mockPrismaService.roles.findFirst.mockResolvedValue(mockOwnerRole);
      mockPrismaService.organizations.create.mockResolvedValue(
        mockOrganization,
      );
      mockPrismaService.users.create.mockResolvedValue(mockUser);
      mockPrismaService.user_settings.create.mockResolvedValue(
        mockUserSettings,
      );
      mockPrismaService.user_roles.findFirst.mockResolvedValue(null);
      mockPrismaService.user_roles.create.mockResolvedValue({});
      mockPrismaService.users.findUnique.mockResolvedValue(mockUser);
      mockPrismaService.email_verification_tokens.create.mockResolvedValue({});
      mockPrismaService.refresh_tokens.create.mockResolvedValue({});
      mockPrismaService.login_attempts.create.mockResolvedValue({});
      mockPrismaService.user_settings.findUnique.mockResolvedValue(
        mockUserSettings,
      );

      // Mock email service to throw error
      mockEmailService.sendVerificationEmail.mockRejectedValue(
        new Error('Email service failed'),
      );

      // Act
      const result = await service.registerOwner(validOwnerData, clientInfo);

      // Assert - Should still complete registration despite email failure
      expect(result).toBeDefined();
      expect(result.user.email).toBe(validOwnerData.email);
      expect(mockEmailService.sendVerificationEmail).toHaveBeenCalled();
    });
  });

  describe('verifyEmail', () => {
    const validToken = 'valid-verification-token';
    const expiredToken = 'expired-verification-token';
    const invalidToken = 'invalid-verification-token';

    it('should verify email successfully', async () => {
      // Arrange
      const mockVerificationToken = {
        id: 1,
        token: validToken,
        user_id: 1,
        verified: false,
        expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000), // 24 hours from now
        users: {
          id: 1,
          email: 'owner@test.com',
          // verifyEmail only activates users waiting for verification
          // (pending_verification); an 'inactive' user stays inactive.
          state: 'pending_verification',
        },
      };

      mockPrismaService.email_verification_tokens.findUnique.mockResolvedValue(
        mockVerificationToken,
      );
      mockPrismaService.email_verification_tokens.update.mockResolvedValue({});
      mockPrismaService.users.update.mockResolvedValue({});

      // Act
      const result = await service.verifyEmail(validToken);

      // Assert
      expect(result).toEqual({ message: 'Email verificado exitosamente' });
      expect(
        mockPrismaService.email_verification_tokens.findUnique,
      ).toHaveBeenCalledWith({
        where: { token: validToken },
        include: { users: true },
      });
      expect(
        mockPrismaService.email_verification_tokens.update,
      ).toHaveBeenCalledWith({
        where: { id: 1 },
        data: { verified: true },
      });
      expect(mockPrismaService.users.update).toHaveBeenCalledWith({
        where: { id: 1 },
        data: {
          email_verified: true,
          state: 'active',
        },
      });
    });

    it('should throw BadRequestException for invalid token', async () => {
      // Arrange
      mockPrismaService.email_verification_tokens.findUnique.mockResolvedValue(
        null,
      );

      // Act & Assert
      // Los tres modos de fallo (inexistente, ya usado, expirado) responden con
      // el MISMO código AUTH_TOKEN_001. Es defensa contra enumeración:
      // distinguirlos le confirma al atacante que el token existió.
      await expect(service.verifyEmail(invalidToken)).rejects.toThrow(
        'Invalid or expired token',
      );
    });

    it('should throw BadRequestException for already used token', async () => {
      // Arrange
      const mockVerificationToken = {
        id: 1,
        token: validToken,
        user_id: 1,
        verified: true, // Already used
        expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000),
        users: { id: 1, email: 'owner@test.com' },
      };

      mockPrismaService.email_verification_tokens.findUnique.mockResolvedValue(
        mockVerificationToken,
      );

      // Act & Assert
      await expect(service.verifyEmail(validToken)).rejects.toThrow(
        'Invalid or expired token',
      );
    });

    it('should throw BadRequestException for expired token', async () => {
      // Arrange
      const mockVerificationToken = {
        id: 1,
        token: expiredToken,
        user_id: 1,
        verified: false,
        expires_at: new Date(Date.now() - 60 * 60 * 1000), // 1 hour ago (expired)
        users: { id: 1, email: 'owner@test.com' },
      };

      mockPrismaService.email_verification_tokens.findUnique.mockResolvedValue(
        mockVerificationToken,
      );

      // Act & Assert
      await expect(service.verifyEmail(expiredToken)).rejects.toThrow(
        'Invalid or expired token',
      );
    });
  });

  describe('sendEmailVerification · welcome of a customer (S8.7)', () => {
    const customer = {
      id: 7,
      email: 'ana@cliente.co',
      first_name: 'Ana',
      email_verified: false,
      organization_id: null,
      main_store_id: null,
    };

    beforeEach(() => {
      mockPrismaService.users.findUnique.mockResolvedValue(customer);
      mockPrismaService.email_verification_tokens.updateMany.mockResolvedValue({});
      mockPrismaService.email_verification_tokens.create.mockResolvedValue({});
      mockEmailService.sendVerificationEmail.mockResolvedValue({ success: true });
      mockEmailService.sendWelcomeEmail.mockResolvedValue({ success: true });
    });

    it('asks the flow of the store where the customer registered, not the main store', async () => {
      const flows = mockCustomerFlows;
      flows.send.mockResolvedValueOnce({ send_default_email: false, email: null, whatsapp: null });
      mockPrismaService.user_roles.findFirst.mockResolvedValueOnce({ id: 1 });
      mockPrismaService.store_users.findFirst.mockResolvedValueOnce({ store_id: 31 });

      await service.sendEmailVerification(customer.id);

      expect(flows.send).toHaveBeenCalledWith(expect.objectContaining({ storeId: 31, flow_key: 'account_welcome' }));
      expect(mockEmailService.sendWelcomeEmail).not.toHaveBeenCalled();
    });

    it('if the customer role cannot be read, the verification still succeeds with the usual welcome', async () => {
      mockPrismaService.user_roles.findFirst.mockRejectedValueOnce(new Error('db down'));

      await expect(service.sendEmailVerification(customer.id)).resolves.toBeUndefined();

      expect(mockEmailService.sendVerificationEmail).toHaveBeenCalled();
      expect(mockEmailService.sendWelcomeEmail).toHaveBeenCalledWith(customer.email, customer.first_name);
    });
  });

  describe('resendEmailVerification', () => {
    const testEmail = 'owner@test.com';

    it('should resend verification email successfully', async () => {
      // Arrange
      const mockUser = {
        id: 1,
        email: testEmail,
        first_name: 'John',
        email_verified: false,
        organization_id: 1,
      };

      mockPrismaService.users.findFirst.mockResolvedValue(mockUser);
      mockPrismaService.email_verification_tokens.updateMany.mockResolvedValue(
        {},
      );
      mockPrismaService.email_verification_tokens.create.mockResolvedValue({});
      mockPrismaService.organizations.findUnique.mockResolvedValue({
        slug: 'test-org',
      });
      mockEmailService.sendVerificationEmail.mockResolvedValue({
        success: true,
      });
      mockEmailService.sendWelcomeEmail.mockResolvedValue({ success: true });

      // Mock sendEmailVerification method
      jest.spyOn(service, 'sendEmailVerification').mockResolvedValue(undefined);

      // Act
      const result = await service.resendEmailVerification(testEmail);

      // Assert
      // `alreadyVerified` es parte del contrato: el frontend decide con ese flag
      // si manda al login o deja al usuario esperando el correo.
      expect(result).toEqual({
        message: 'Email de verificación enviado',
        alreadyVerified: false,
      });
      expect(mockPrismaService.users.findFirst).toHaveBeenCalledWith({
        where: { email: { equals: testEmail, mode: 'insensitive' } },
      });
      expect(service.sendEmailVerification).toHaveBeenCalledWith(1);
    });

    it('should return generic message for non-existent email', async () => {
      // Arrange
      mockPrismaService.users.findFirst.mockResolvedValue(null);

      // Act
      const result = await service.resendEmailVerification(
        'nonexistent@test.com',
      );

      // Assert
      // Mensaje deliberadamente vago y con la misma forma que el caso exitoso:
      // si difiriera, el endpoint serviría para enumerar cuentas registradas.
      expect(result).toEqual({
        message: 'Si el email existe, recibirás instrucciones',
        alreadyVerified: false,
      });
    });

    it('should throw BadRequestException for already verified email', async () => {
      // Arrange
      const mockUser = {
        id: 1,
        email: testEmail,
        email_verified: true, // Already verified
      };

      mockPrismaService.users.findFirst.mockResolvedValue(mockUser);

      // Un email ya verificado NO es un error: reenviar es idempotente y el
      // usuario que reclama el correo dos veces recibe una indicación de que ya
      // puede entrar, en lugar de un 400 que parece una falla del sistema.
      const result = await service.resendEmailVerification(testEmail);

      expect(result.alreadyVerified).toBe(true);
      expect(result.message).toContain('ya ha sido verificado');
    });
  });
});
