import {
  PANEL_HIDDEN_KEY,
  PANEL_ORDER_KEY,
  type HideablePanel,
  type PanelOrder,
} from '@common/access/panel-order';
import { toStoredPanelOrder, type StoredPanelOrder } from '@common/utils/panel-order.util';
import {
  READING_CONFIG_KEY,
  mergeReadingPreferences,
  toStoredReading,
  type ReadingPreferences,
} from './utils/reading-preferences.util';
import {
  VEX_PREFERENCES_CONFIG_KEY,
  mergeVexPreferences,
  toStoredVexPreferences,
  type VexPreferences,
} from './utils/vex-preferences.util';
import {
  BANNER_DISMISSALS_CONFIG_KEY,
  BannerDismissalInput,
  BannerDismissalRecord,
  mergeBannerDismissals,
} from './utils/banner-dismissals.util';
import { NOTICE_SILENCE_CONFIG_KEY } from '../store/notifications/silence/notice-silence.util';
import {
  START_MENU_CONFIG_KEY,
  toStoredStartMenu,
  type StartMenuPreference,
  type StoredStartMenu,
} from './utils/start-menu.util';
import {
  Injectable,
  Logger,
  ConflictException,
  UnauthorizedException,
  BadRequestException,
  NotFoundException,
  HttpException,
  ForbiddenException,
  Optional,
} from '@nestjs/common';
import {
  buildIntendedPlan,
  resolveIntendedPlanCode,
} from './services/intended-plan.service';
import { JwtService } from '@nestjs/jwt';
import { revokeMcpKeysOfUser } from '../store/integrations/api-keys/api-key.util';
import { ConfigService } from '@nestjs/config';
import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import { EmailService } from '../../email/email.service';
import { EmailBrandingService } from '../../email/services/email-branding.service';
import { PasswordResetEmailOptions } from '../../email/interfaces/branding.interface';
import * as bcrypt from 'bcrypt';
import { LoginDto } from './dto/login.dto';
import { storeVoiceMode, type VoiceMode } from '../store/settings/interfaces/store-settings.interface';
import { RegisterOwnerDto } from './dto/register-owner.dto';
import { buildSignupAttribution } from './utils/signup-attribution';
import { RegisterCustomerDto } from './dto/register-customer.dto';
import { RegisterStaffDto } from './dto/register-staff.dto';
import { RefreshTokenDto } from './dto/refresh-token.dto';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import {
  AuditService,
  AuditAction,
  AuditResource,
} from '../../common/audit/audit.service';
import { OnboardingService } from '../organization/onboarding/onboarding.service';
import { DefaultPanelUIService } from '../../common/services/default-panel-ui.service';
import { toTitleCase } from '@common/utils/format.util';
import { GEOIP_ATTRIBUTION, GeoIpService } from '@common/geoip/geoip.service';
import { emailEquals, normalizeEmail } from '@common/utils/email.util';
import { generateUniqueUsername } from '@common/utils/username.util';
import { mergeUserConfigPanelUi } from '../../common/utils/panel-ui-merge.util';
import { changeUserConfig, lockUserSettings } from '@common/utils/user-config.util';
import {
  resolvePanelHidden,
  toStoredPanelHidden,
  type StoredPanelHidden,
} from '@common/utils/panel-hidden.util';
import type { AuthenticatedRequest } from '@common/interfaces/authenticated-request.interface';
import type { SavePanelHiddenDto } from './dto/save-panel-hidden.dto';
import { buildActiveUserRolesWhere } from '@common/utils/role-scope.util';
import { omitSensitiveUserFields } from '@common/utils/safe-user-select.util';
import {
  isStrongPassword,
  passwordPolicyMessage,
} from '@common/validators/password-policy';
import {
  TOKEN_DEFAULTS,
  getRefreshTokenHmacSecret,
  hmacSha256,
} from './constants/token.constants';
import { STORE_AUTH_DOMAINS_INCLUDE } from './constants/store-public-domains.constants';
import {
  PASSWORD_RECOVERY_USER_STATES,
  SESSION_BLOCKED_USER_STATES,
  canRecoverPassword,
  isSessionBlockedState,
} from './constants/account-state.constants';
import { CustomersService } from '../store/customers/customers.service';
import { CustomerFlowSenderService } from '../store/template-flows/customer-flow-sender.service';
import { S3Service } from '@common/services/s3.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma, organizations } from '@prisma/client';
import {
  changesFromPermissions,
  recordConsentChanges,
} from '../store/customers/consent/customer-consent';
import { recordTriggerEvent } from '../store/workflows/engine/workflow-trigger.outbox';
import { mergeStoreSettingsWithDefaults } from '../store/settings/defaults/default-store-settings';
import { signUserAvatar } from './helpers/sign-user-avatar.helper';
import {
  API_PARTNER_APP_ONLY_MESSAGE,
  API_PARTNER_APP_TYPE,
  API_PARTNER_STORE_BLOCKED_MESSAGE,
  isApiPartnerOrg,
} from './helpers/api-partner-scope.helper';
import {
  ConcurrentSessionsService,
  SESSION_CLOSED_BY_OWNER_REASON,
  SESSION_CLOSED_FROM_SECURITY_REASON,
  describeDevice,
  SESSION_LIMIT_REASON,
  SessionsDb,
  STORE_ADMIN_APP_TYPE,
} from './services/concurrent-sessions.service';
import {
  PasswordRecoveryAccount,
  sanitizeEmailFailureReason,
} from './helpers/password-recovery-audit.util';
import { parseUserDocumentType } from '../../common/constants/document-types';
import { bucketHash } from '@common/utils/client-ip.util';
import {
  LOGIN_COUNT_TTL_MS,
  LOGIN_LOCKED_MESSAGE,
  LOGIN_LOCK_MAX_ATTEMPTS,
  LOGIN_LOCK_MS,
  LoginSurface,
} from '@common/utils/login-lockout.util';
import { resolveTimezoneCascade } from '@common/utils/store-timezone.util';
import {
  LoginAttempt,
  LoginClientInfo,
  LoginFailure,
  LoginLockoutService,
} from './services/login-lockout.service';
import { accountLockedEmail } from '../../email/templates/account-locked-email.template';

const CUSTOMER_INVALID_CREDENTIALS = 'Credenciales inválidas';

/** Largo de la parte aleatoria (hex) de un token de restablecimiento. */
const RESET_TOKEN_RANDOM_LENGTH = 64;

/** Cuenta sobre la que recae un intento fallido de ingreso. */
interface LoginAccount {
  id: number;
  email: string | null;
  first_name: string;
  state: string;
  organization_id: number;
  main_store_id: number | null;
  failed_login_attempts: number;
  locked_until: Date | null;
}

/** Datos que el ingreso va resolviendo y que usa el registro del fallo. */
interface GuardedLogin {
  attempt: LoginAttempt;
  account: LoginAccount | null;
  /** Solo en la tienda en línea. */
  store: { id: number; name: string } | null;
  /** Tienda escrita en el ingreso del panel, si es de la organización de la cuenta. */
  panelStore: { id: number; name: string } | null;
  /** La contraseña ya coincidió: lo que falle después no cuenta. */
  passwordMatched: boolean;
}

/**
 * Result of organization lookup with smart fallback logic
 */
export interface OrganizationLookupResult {
  organization: organizations | null;
  candidates: Array<{
    id: number;
    name: string;
    slug: string;
    logo_url: string | null;
  }> | null;
  matchType:
    | 'slug_exact'
    | 'name_single'
    | 'name_filtered_by_email'
    | 'disambiguation_required'
    | 'not_found';
}

/**
 * Result of user account lookup for multi-account support
 * Handles cases where a single email has accounts in multiple organizations
 */
export interface UserAccountLookupResult {
  /** The resolved user account (null if disambiguation required or not found) */
  user: any | null;
  /** List of accounts for disambiguation (null if single account or resolved) */
  accounts: Array<{
    id: number;
    organization_id: number;
    organization_name: string;
    organization_slug: string;
    organization_logo_url: string | null;
  }> | null;
  /** Type of match result */
  matchType:
    | 'single_account' // Only one account exists → direct login
    | 'account_resolved' // Multi-account + org specified → resolved to specific account
    | 'account_disambiguation' // Multi-account + no org → show selector
    | 'no_account_in_org' // User has no account in requested organization
    | 'not_found'; // Email doesn't exist in system
}

@Injectable()
export class AuthService {
  // Hotfix post-PR-576: P1 referenciaba this.logger.warn() en
  // forgotPasswordCustomer y resetCustomerPassword sin que la clase lo
  // declarara. TS2345: 'Property logger does not exist on type AuthService'.
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prismaService: GlobalPrismaService,
    private readonly jwtService: JwtService,
    private readonly emailService: EmailService,
    private readonly emailBrandingService: EmailBrandingService,
    private readonly configService: ConfigService,
    private readonly auditService: AuditService,
    private readonly onboardingService: OnboardingService,
    private readonly defaultPanelUIService: DefaultPanelUIService,
    private readonly s3Service: S3Service,
    private readonly eventEmitter: EventEmitter2,
    private readonly customersService: CustomersService,
    private readonly concurrentSessions: ConcurrentSessionsService,
    // QUI-1196: the store can switch off (or template) the customer welcome.
    private readonly customerFlows: CustomerFlowSenderService,
    private readonly loginLockout: LoginLockoutService,
    private readonly geoIp: GeoIpService,
  ) {}

  /**
   * Smart Fallback: Find organization by identifier (slug or name)
   * 1. First tries exact slug match
   * 2. If no slug match, searches by name (case-insensitive)
   * 3. If multiple matches, filters by user's email domain
   * 4. Returns disambiguation candidates if still ambiguous
   */
  async findOrganizationByIdentifier(
    identifier: string,
    userEmail: string,
  ): Promise<OrganizationLookupResult> {
    const normalizedIdentifier = identifier.toLowerCase().trim();

    // 1. Try exact slug match first (most common case)
    const bySlug = await this.prismaService.organizations.findUnique({
      where: { slug: normalizedIdentifier },
    });

    if (bySlug) {
      return {
        organization: bySlug,
        candidates: null,
        matchType: 'slug_exact',
      };
    }

    // 2. Search by name (case-insensitive, partial match)
    const byName = await this.prismaService.organizations.findMany({
      where: {
        name: { contains: identifier.trim(), mode: 'insensitive' },
        state: { in: ['active', 'draft'] },
      },
      select: {
        id: true,
        name: true,
        slug: true,
        email: true,
        logo_url: true,
      },
    });

    if (byName.length === 0) {
      return { organization: null, candidates: null, matchType: 'not_found' };
    }

    if (byName.length === 1) {
      const fullOrg = await this.prismaService.organizations.findUnique({
        where: { id: byName[0].id },
      });
      return {
        organization: fullOrg,
        candidates: null,
        matchType: 'name_single',
      };
    }

    // 3. Multiple results: filter by user's email domain
    const emailDomain = userEmail.split('@')[1]?.toLowerCase();

    if (emailDomain) {
      const filtered = byName.filter((org) =>
        org.email?.toLowerCase().endsWith(`@${emailDomain}`),
      );

      if (filtered.length === 1) {
        const fullOrg = await this.prismaService.organizations.findUnique({
          where: { id: filtered[0].id },
        });
        return {
          organization: fullOrg,
          candidates: null,
          matchType: 'name_filtered_by_email',
        };
      }

      // If filter reduced candidates, use filtered list for disambiguation
      if (filtered.length > 0 && filtered.length < byName.length) {
        return {
          organization: null,
          candidates: filtered.map((org) => ({
            id: org.id,
            name: org.name,
            slug: org.slug,
            logo_url: org.logo_url,
          })),
          matchType: 'disambiguation_required',
        };
      }
    }

    // 4. Requires manual disambiguation (return all candidates without email)
    return {
      organization: null,
      candidates: byName.map((org) => ({
        id: org.id,
        name: org.name,
        slug: org.slug,
        logo_url: org.logo_url,
      })),
      matchType: 'disambiguation_required',
    };
  }

  /**
   * Find ALL user accounts by email address
   * Handles multi-account scenarios where one email exists in multiple organizations
   *
   * @param email - User's email address
   * @param organizationIdentifier - Optional org slug/name to filter by
   * @returns UserAccountLookupResult with resolved user or disambiguation candidates
   */
  async findUserAccountsByEmail(
    email: string,
    organizationIdentifier?: string,
  ): Promise<UserAccountLookupResult> {
    const normalizedEmail = normalizeEmail(email);

    // 1. Find ALL accounts with this email (excluding inactive/suspended/archived,
    //    QUI-1045: an account the admin deactivated cannot sign in)
    const allAccounts = await this.prismaService.users.findMany({
      where: {
        email: emailEquals(normalizedEmail),
        state: { notIn: [...SESSION_BLOCKED_USER_STATES] },
      },
      include: {
        // Se trae roles.role_permissions.permissions en la MISMA consulta para
        // que login() derive los permisos planos desde memoria (sin un segundo
        // fetch). No cambia la semántica: es exactamente la forma que consumía
        // el fetch eliminado (getPermissionsFromRoles).
        //
        // QUI-72 — ORG-WIDE A PROPÓSITO: en este punto todavía no existe
        // "tienda activa" (se resuelve en login(), después de elegir la cuenta).
        // Además el criterio staff-vs-customer de abajo DEBE mirar todas las
        // asignaciones: una cuenta es staff si tiene algún rol no-customer en
        // CUALQUIER tienda. Scopear aquí convertiría a un cajero de la tienda B
        // en "customer" al entrar por la A y lo mandaría al login equivocado.
        // El scope por tienda se aplica en login(), sobre `target_store_id`.
        user_roles: {
          include: {
            roles: {
              include: {
                role_permissions: {
                  include: { permissions: true },
                },
              },
            },
          },
        },
        organizations: {
          include: {
            organization_settings: true,
            domain_settings: {
              where: {
                is_primary: true,
                status: 'active',
              },
            },
          },
        },
        addresses: true,
        main_store: {
          include: {
            organizations: {
              include: {
                domain_settings: {
                  where: {
                    is_primary: true,
                    status: 'active',
                  },
                },
              },
            },
            domain_settings: STORE_AUTH_DOMAINS_INCLUDE,
          },
        },
      },
    });

    // A1: conservar SOLO cuentas staff/owner (al menos un rol != 'customer').
    // Las cuentas puramente customer usan /auth/login-customer y pueden
    // repetir email entre orgs sin colisionar con el staff. Un email queda
    // así con a lo sumo UNA cuenta staff → login email-only determinista.
    const accounts = allAccounts.filter((a: any) =>
      a.user_roles?.some(
        (ur: any) => ur.roles?.name && ur.roles.name !== 'customer',
      ),
    );

    // 2. No accounts found → not_found
    if (accounts.length === 0) {
      return { user: null, accounts: null, matchType: 'not_found' };
    }

    // 3. Single account → direct login (no disambiguation needed)
    if (accounts.length === 1) {
      return { user: accounts[0], accounts: null, matchType: 'single_account' };
    }

    // 4. Multiple accounts WITH organizationIdentifier → resolve to specific account
    if (organizationIdentifier) {
      // Use existing smart fallback to find the organization
      const lookupResult = await this.findOrganizationByIdentifier(
        organizationIdentifier,
        normalizedEmail,
      );

      // Organization not found at all
      if (lookupResult.matchType === 'not_found') {
        return { user: null, accounts: null, matchType: 'no_account_in_org' };
      }

      // Organization requires disambiguation (multiple orgs match the identifier)
      if (lookupResult.matchType === 'disambiguation_required') {
        // Filter candidates to only include orgs where the user HAS an account
        const userOrgIds = new Set(accounts.map((a) => a.organization_id));
        const validCandidates = lookupResult.candidates?.filter((c) =>
          userOrgIds.has(c.id),
        );

        // No valid candidates (user has no account in any matching org)
        if (!validCandidates || validCandidates.length === 0) {
          return { user: null, accounts: null, matchType: 'no_account_in_org' };
        }

        // Single valid candidate after filtering → resolve
        if (validCandidates.length === 1) {
          const matchedAccount = accounts.find(
            (a) => a.organization_id === validCandidates[0].id,
          );
          if (matchedAccount) {
            return {
              user: matchedAccount,
              accounts: null,
              matchType: 'account_resolved',
            };
          }
        }

        // Still multiple candidates → return for disambiguation (only orgs where user has account)
        return {
          user: null,
          accounts: accounts
            .filter((a) =>
              validCandidates.some((c) => c.id === a.organization_id),
            )
            .map((a: any) => ({
              id: a.id,
              organization_id: a.organization_id,
              organization_name: a.organizations.name,
              organization_slug: a.organizations.slug,
              organization_logo_url: a.organizations.logo_url,
            })),
          matchType: 'account_disambiguation',
        };
      }

      // Organization found → check if user has account in that org
      const targetOrgId = lookupResult.organization!.id;
      const matchedAccount = accounts.find(
        (a) => a.organization_id === targetOrgId,
      );

      if (!matchedAccount) {
        // User doesn't have an account in the requested organization
        return { user: null, accounts: null, matchType: 'no_account_in_org' };
      }

      return {
        user: matchedAccount,
        accounts: null,
        matchType: 'account_resolved',
      };
    }

    // 5. Multiple accounts WITHOUT organizationIdentifier → disambiguation required
    return {
      user: null,
      accounts: accounts.map((a: any) => ({
        id: a.id,
        organization_id: a.organization_id,
        organization_name: a.organizations.name,
        organization_slug: a.organizations.slug,
        organization_logo_url: a.organizations.logo_url,
      })),
      matchType: 'account_disambiguation',
    };
  }

  /** Normaliza/valida `document_type` para `users` (ver parseUserDocumentType). */
  private toUserDocumentType(value: unknown) {
    try {
      return parseUserDocumentType(value);
    } catch (error) {
      throw new BadRequestException(error.message);
    }
  }

  async updateProfile(
    userId: number,
    updateProfileDto: any,
    activeStoreId?: number | null,
  ) {
    const {
      first_name,
      last_name,
      phone,
      address,
      document_type,
      document_number,
      avatar_url,
    } = updateProfileDto;

    // 1. Actualizar datos básicos del usuario
    const updateData: any = {};
    if (first_name) updateData.first_name = first_name;
    if (last_name) updateData.last_name = last_name;
    if (phone !== undefined) updateData.phone = phone;
    // `identification_type_enum` es MAYÚSCULAS: normalizar ("cc" → "CC"),
    // null/"" limpia el campo y un código desconocido es un 400 en español
    // en vez del error crudo de Prisma.
    if (document_type !== undefined)
      updateData.document_type = this.toUserDocumentType(document_type);
    if (document_number !== undefined)
      updateData.document_number =
        typeof document_number === 'string'
          ? document_number.trim() || null
          : document_number;

    // Manejar avatar_url - sanitizar para almacenar solo el key de S3, no la URL firmada
    if (avatar_url !== undefined) {
      updateData.avatar_url = this.s3Service.sanitizeForStorage(avatar_url);
    }

    const user = await this.prismaService.users.update({
      where: { id: userId },
      data: updateData,
    });

    // 2. Manejar la dirección si se proporciona
    if (address) {
      // Buscar si el usuario ya tiene una dirección (priorizar la principal)
      const existingAddress = await this.prismaService.addresses.findFirst({
        where: { user_id: userId },
        orderBy: { is_primary: 'desc' }, // Primero la principal si existe
      });

      if (existingAddress) {
        // Actualizar existente
        const addressUpdateData: any = {
          address_line1: address.address_line_1,
          address_line2: address.address_line_2,
          city: address.city,
          country_code: address.country,
          postal_code: address.postal_code,
          state_province: address.state,
          latitude: address.latitude ? parseFloat(address.latitude) : undefined,
          longitude: address.longitude
            ? parseFloat(address.longitude)
            : undefined,
        };

        await this.prismaService.addresses.update({
          where: { id: existingAddress.id },
          data: addressUpdateData,
        });
      } else {
        // Crear nueva
        await this.prismaService.addresses.create({
          data: {
            user_id: userId,
            address_line1: address.address_line_1,
            address_line2: address.address_line_2,
            city: address.city,
            country_code: address.country,
            postal_code: address.postal_code,
            state_province: address.state,
            is_primary: true,
            type: 'shipping', // Default type
            latitude: address.latitude ? parseFloat(address.latitude) : null,
            longitude: address.longitude ? parseFloat(address.longitude) : null,
            // Necesitamos el organization_id del usuario
            organization_id: user.organization_id,
          },
        });
      }
    }

    // Retornar perfil actualizado (mismo scope de tienda que la sesión)
    return this.getProfile(userId, activeStoreId);
  }

  /**
   * @param activeStoreId tienda activa del token (`req.user.store_id`). El
   *        panel_ui se resuelve por ROL, así que debe verse el mismo conjunto
   *        de roles que el resto de la sesión. `null`/`undefined` ⇒ sólo
   *        asignaciones org-wide (QUI-72, fail-closed).
   */
  async getSettings(userId: number, activeStoreId?: number | null) {
    const [settings, defaults, userRoles] = await Promise.all([
      this.prismaService.user_settings.findUnique({
        where: { user_id: userId },
      }),
      this.defaultPanelUIService.generatePanelUI(''),
      this.prismaService.user_roles.findMany({
        where: buildActiveUserRolesWhere(userId, activeStoreId),
        include: { roles: { select: { name: true } } },
      }),
    ]);

    if (!settings) {
      return null;
    }

    const roleNames = userRoles
      .map((ur) => ur.roles?.name)
      .filter((n): n is string => !!n);
    const mergedConfig = mergeUserConfigPanelUi(
      settings.config as any,
      defaults.panel_ui,
      roleNames,
    );

    return {
      ...settings,
      config: mergedConfig,
      default_panel_ui: defaults.panel_ui,
    };
  }

  async updateSettings(userId: number, updateSettingsDto: any) {
    const { config } = updateSettingsDto;

    // QUI-1286 · `banner_dismissals` solo lo escribe `PUT /auth/banner-dismissals`
    // y las preferencias propias, cada una por su ruta: `panel_order` y
    // `panel_hidden` (QUI-1392) en `PUT /auth/panel-order` y
    // `PUT /auth/panel-hidden`; `start_menu` (QUI-1395) en
    // `PUT /auth/settings/start-menu`, y `notice_silence` y `reading`
    // (QUI-1395) y `vex` (QUI-1446), cada una en la suya. El cliente manda aquí su `config`
    // completo, que puede venir viejo de otra sesión: se
    // ignoran esas llaves y se conservan las del servidor.
    const isObject = config && typeof config === 'object' && !Array.isArray(config);

    // La fila se bloquea mientras tanto: un orden guardado a la vez no se pierde.
    return this.prismaService.$transaction(async (tx) => {
      await lockUserSettings(tx, userId);
      let nextConfig = config;
      if (isObject) {
        const existing = await tx.user_settings.findUnique({
          where: { user_id: userId },
          select: { config: true },
        });
        const stored: Record<string, any> =
          existing?.config && typeof existing.config === 'object'
            ? (existing.config as Record<string, any>)
            : {};
        nextConfig = { ...config };
        for (const key of [
          BANNER_DISMISSALS_CONFIG_KEY,
          PANEL_ORDER_KEY,
          PANEL_HIDDEN_KEY,
          START_MENU_CONFIG_KEY,
          NOTICE_SILENCE_CONFIG_KEY,
          READING_CONFIG_KEY,
          VEX_PREFERENCES_CONFIG_KEY,
        ]) {
          delete nextConfig[key];
          if (stored[key] !== undefined) nextConfig[key] = stored[key];
        }
      }

      return tx.user_settings.upsert({
        where: { user_id: userId },
        update: {
          config: nextConfig ? nextConfig : undefined,
          updated_at: new Date(),
        },
        create: {
          user_id: userId,
          config: nextConfig || {},
          created_at: new Date(),
          updated_at: new Date(),
        },
      });
    });
  }

  /**
   * QUI-1286 · Guarda decisiones sobre banners informativos ("recordar más
   * tarde" / "no volver a mostrar") en la configuración del usuario, sin
   * pisar el resto de sus preferencias. Devuelve el mapa resultante.
   */
  async saveBannerDismissals(
    userId: number,
    items: BannerDismissalInput[],
  ): Promise<Record<string, BannerDismissalRecord>> {
    let dismissals: Record<string, BannerDismissalRecord> = {};
    await changeUserConfig(this.prismaService, userId, (config) => {
      dismissals = mergeBannerDismissals(config[BANNER_DISMISSALS_CONFIG_KEY], items);
      return { ...config, [BANNER_DISMISSALS_CONFIG_KEY]: dismissals };
    });
    return dismissals;
  }

  /**
   * QUI-1395 · Guarda «Lectura y listas» de quien inició sesión: solo los
   * campos enviados y sin tocar el resto de su configuración. La fila se
   * bloquea para que dos toques seguidos no se pisen.
   */
  async saveReadingPreferences(
    userId: number,
    changes: Partial<ReadingPreferences>,
  ): Promise<ReadingPreferences> {
    return this.prismaService.$transaction(async (tx: any) => {
      await tx.$queryRaw`SELECT 1 FROM user_settings WHERE user_id = ${userId} FOR UPDATE`;
      const existing = await tx.user_settings.findUnique({
        where: { user_id: userId },
        select: { config: true },
      });
      const { [READING_CONFIG_KEY]: previous, ...config } = (existing?.config ??
        {}) as Record<string, any>;
      const next = mergeReadingPreferences(previous, changes);
      const stored = toStoredReading(next);
      if (!stored && previous === undefined) return next;

      const updated = stored ? { ...config, [READING_CONFIG_KEY]: stored } : config;
      await tx.user_settings.upsert({
        where: { user_id: userId },
        update: { config: updated, updated_at: new Date() },
        create: { user_id: userId, config: updated },
      });
      return next;
    });
  }

  /**
   * QUI-1446 · Guarda cómo ve y oye a Vex quien inició sesión: solo los campos
   * enviados y sin tocar el resto de su configuración.
   */
  async saveVexPreferences(
    userId: number,
    changes: Partial<VexPreferences>,
  ): Promise<VexPreferences> {
    let next = mergeVexPreferences(undefined, changes);
    await changeUserConfig(
      this.prismaService,
      userId,
      ({ [VEX_PREFERENCES_CONFIG_KEY]: previous, ...config }) => {
        next = mergeVexPreferences(previous, changes);
        const stored = toStoredVexPreferences(next);
        if (!stored && previous === undefined) return null;
        return stored
          ? { ...config, [VEX_PREFERENCES_CONFIG_KEY]: stored }
          : config;
      },
    );
    return next;
  }

  /**
   * QUI-1392 · Guarda el orden del panel de quien inició sesión, sin tocar el
   * resto de su configuración (`panel_ui` incluido). Sin orden que guardar se
   * quita la llave y vuelve a seguir el de la tienda. La fila se bloquea para
   * que dos guardados seguidos no se pisen.
   */
  async savePanelOrder(
    userId: number,
    order: PanelOrder,
  ): Promise<StoredPanelOrder | null> {
    const next = toStoredPanelOrder(order);

    await changeUserConfig(this.prismaService, userId, ({ [PANEL_ORDER_KEY]: previous, ...config }) => {
      if (!next && previous === undefined) return null;
      return next ? { ...config, [PANEL_ORDER_KEY]: next } : config;
    });
    return next;
  }

  /**
   * QUI-1392 · Guarda lo que oculta de su menú quien inició sesión. Vive aparte
   * de `panel_ui`: el menú resta esta lista de lo que la persona ya puede ver,
   * así que nunca da acceso ni se mezcla con lo que cambie un administrador.
   * Devuelve lo que quedó guardado.
   */
  async savePanelHidden(
    user: Pick<AuthenticatedRequest['user'], 'id' | 'user_roles'>,
    { app_type: panel, modules, submodules }: SavePanelHiddenDto,
  ): Promise<StoredPanelHidden | null> {
    const isOwner = (user.user_roles ?? []).some((assignment) => assignment.roles?.name === 'owner');
    const hidden = resolvePanelHidden({ modules, submodules }, { panel, isOwner });
    if (!hidden) throw new VendixHttpException(ErrorCodes.AUTH_PANEL_HIDDEN_001);

    let saved: StoredPanelHidden | undefined;
    await changeUserConfig(this.prismaService, user.id, ({ [PANEL_HIDDEN_KEY]: stored, ...rest }) => {
      saved = toStoredPanelHidden(stored, panel, hidden);
      if (!saved && stored === undefined) return null;
      return saved ? { ...rest, [PANEL_HIDDEN_KEY]: saved } : rest;
    });
    return saved ?? null;
  }

  /**
   * QUI-1395 · Guarda la pantalla de inicio y los favoritos de quien inició
   * sesión, sin tocar el resto de su configuración. Todo de fábrica quita la
   * llave. La fila se bloquea para que dos guardados seguidos no se pisen.
   */
  async saveStartMenu(
    userId: number,
    preference: StartMenuPreference,
  ): Promise<StoredStartMenu | null> {
    const next = toStoredStartMenu(preference);

    await changeUserConfig(
      this.prismaService,
      userId,
      ({ [START_MENU_CONFIG_KEY]: previous, ...config }) => {
        if (!next && previous === undefined) return null;
        return next ? { ...config, [START_MENU_CONFIG_KEY]: next } : config;
      },
    );
    return next;
  }

  /**
   * Marca keys de panel_ui como "vistas" para el usuario actual.
   * Usado por el badge "Nuevo" del sidebar — al primer click el badge
   * desaparece persistentemente.
   *
   * Idempotente: no falla si la key ya estaba marcada.
   */
  async markPanelUiSeen(
    userId: number,
    keys: string[],
    appType: string,
    activeStoreId?: number | null,
  ): Promise<Record<string, any>> {
    const ALLOWED_APP_TYPES = [
      'STORE_ADMIN',
      'ORG_ADMIN',
      'STORE_ECOMMERCE',
      'STORE_DELIVERY',
      'API_PARTNER_ADMIN',
      'VENDIX_LANDING',
      'VENDIX_ADMIN',
    ];

    if (!keys?.length || keys.some((key) => !key || typeof key !== 'string' || key.length > 100)) {
      throw new BadRequestException('key inválida');
    }
    if (!appType || !ALLOWED_APP_TYPES.includes(appType)) {
      throw new BadRequestException('app_type inválido');
    }

    const upserted = await changeUserConfig(this.prismaService, userId, (config) => {
      const seen: Record<string, string[]> =
        config.panel_ui_seen_keys && typeof config.panel_ui_seen_keys === 'object'
          ? config.panel_ui_seen_keys
          : {};
      const seenForApp = Array.isArray(seen[appType]) ? seen[appType] : [];
      return {
        ...config,
        panel_ui_seen_keys: {
          ...seen,
          [appType]: [...new Set([...seenForApp, ...keys])],
        },
      };
    });

    // Recalcular new_keys con merge para retornar al cliente.
    // QUI-72: mismos roles efectivos que el resto de la sesión (tienda activa).
    const [defaults, userRoles] = await Promise.all([
      this.defaultPanelUIService.generatePanelUI(''),
      this.prismaService.user_roles.findMany({
        where: buildActiveUserRolesWhere(userId, activeStoreId),
        include: { roles: { select: { name: true } } },
      }),
    ]);

    const roleNames = userRoles
      .map((ur) => ur.roles?.name)
      .filter((n): n is string => !!n);
    const mergedConfig = mergeUserConfigPanelUi(
      upserted.config as any,
      defaults.panel_ui,
      roleNames,
    );

    return mergedConfig;
  }

  async registerOwner(
    registerOwnerDto: RegisterOwnerDto,
    client_info?: { ip_address?: string; user_agent?: string },
  ) {
    const {
      email: rawEmail,
      password,
      first_name,
      last_name,
      organization_name,
      phone,
      intended_plan,
      signup_attribution,
    } = registerOwnerDto as any;
    // OPS-37: signup source, derived server-side. Null when the client sent
    // nothing (the column stays NULL = «sin dato» in the monthly close).
    const signupAttribution = buildSignupAttribution(signup_attribution);
    const email = normalizeEmail(rawEmail);

    // Preparar datos críticos antes de la transacción
    const organization_slug = this.generateSlugFromName(organization_name);

    // Verificar si slug de organización ya existe
    const existing_org = await this.prismaService.organizations.findUnique({
      where: { slug: organization_slug },
    });
    if (existing_org) {
      throw new ConflictException(
        'Una organización con este nombre ya existe.',
      );
    }

    const hashedPassword = await bcrypt.hash(password, 12);

    // Convertir nombres a Title Case
    const formatted_first_name = toTitleCase(first_name || '');
    const formatted_last_name = toTitleCase(last_name || '');
    const formatted_organization_name = toTitleCase(organization_name || '');

    // Buscar si ya existe un OWNER con este email con onboarding incompleto
    // IMPORTANTE: Solo considerar owners, NO customers u otros roles
    const existingUser = await this.prismaService.users.findFirst({
      where: {
        email: emailEquals(email),
        organizations: {
          onboarding: false,
        },
        user_roles: {
          some: {
            roles: {
              name: 'owner',
            },
          },
        },
      },
      include: {
        user_roles: {
          include: {
            roles: true,
          },
        },
      },
    });
    if (existingUser) {
      const existingOrganization =
        await this.prismaService.organizations.findUnique({
          where: { id: existingUser.organization_id },
          select: {
            id: true,
            name: true,
            slug: true,
            email: true,
            state: true,
            created_at: true,
          },
        });

      //Retornar mesaje con informacion del onboarding pendiente
      throw new ConflictException({
        message: 'Ya tienes un onboarding pendiente',
        pendingOnboarding: existingOrganization,
        user: omitSensitiveUserFields(existingUser),
      });
    }

    // Crear organización + usuario + roles en una transacción atómica
    const result = await this.prismaService.$transaction(async (tx) => {
      // Buscar rol owner dentro de la transacción
      const ownerRole = await tx.roles.findFirst({
        where: { name: 'owner', organization_id: null, is_system_role: true },
      });
      if (!ownerRole) {
        throw new VendixHttpException(ErrorCodes.AUTH_ROLE_001);
      }

      // Onboarding scope fix — `operating_scope` derives from the chosen
      // `account_type` instead of being hardcoded:
      //   - SINGLE_STORE  → STORE  (each store isolated)
      //   - MULTI_STORE_ORG → ORGANIZATION (consolidated)
      // Registration happens BEFORE the user picks store-vs-organization in the
      // onboarding welcome step, so the scope is genuinely undecided here. We
      // default to the SAFEST, "upgradeable" combination SINGLE_STORE/STORE/STORE
      // (matches the Prisma schema defaults): STORE→ORGANIZATION is an allowed
      // upgrade, while ORGANIZATION→STORE is the dangerous downgrade that is
      // blocked. The onboarding wizard (`selectAppType`) is the single source of
      // truth that locks the final scope. The DTO does not yet expose
      // `account_type` / `operating_scope` overrides, so we honor optional fields
      // if the caller passes them (forward-compatible). Partners
      // (`is_partner=true`) are forced to STORE — but a partner organization
      // cannot be created from this owner-registration flow (the `is_partner`
      // flag is set later by super-admin), so the partner override is a
      // defensive guard not expected to trigger here.
      const incomingAccountType = (registerOwnerDto as any).account_type;
      const accountType =
        incomingAccountType === 'SINGLE_STORE' ||
        incomingAccountType === 'MULTI_STORE_ORG'
          ? incomingAccountType
          : 'SINGLE_STORE';

      const requestedScope = (registerOwnerDto as any).operating_scope as
        | 'STORE'
        | 'ORGANIZATION'
        | undefined;
      const defaultScope: 'STORE' | 'ORGANIZATION' =
        accountType === 'SINGLE_STORE' ? 'STORE' : 'ORGANIZATION';
      let resolvedScope: 'STORE' | 'ORGANIZATION' =
        requestedScope === 'STORE' || requestedScope === 'ORGANIZATION'
          ? requestedScope
          : defaultScope;

      const isPartnerCreation = (registerOwnerDto as any).is_partner === true;
      if (isPartnerCreation && resolvedScope !== 'STORE') {
        // eslint-disable-next-line no-console
        console.warn(
          `[registerOwner] Partner organization requested operating_scope=${resolvedScope}; forcing STORE.`,
        );
        resolvedScope = 'STORE';
      }

      const requestedFiscalScope = (registerOwnerDto as any).fiscal_scope as
        | 'STORE'
        | 'ORGANIZATION'
        | undefined;
      const resolvedFiscalScope: 'STORE' | 'ORGANIZATION' =
        requestedFiscalScope === 'STORE' ||
        requestedFiscalScope === 'ORGANIZATION'
          ? requestedFiscalScope
          : resolvedScope;
      if (resolvedScope === 'STORE' && resolvedFiscalScope === 'ORGANIZATION') {
        throw new BadRequestException(
          'Invalid scope combination: STORE operation cannot use consolidated fiscal scope.',
        );
      }

      const organization = await tx.organizations.create({
        data: {
          name: formatted_organization_name,
          slug: organization_slug,
          email: email,
          state: 'draft', // Organización creada en estado draft hasta completar onboarding
          account_type: accountType, // Default Multi-Store; respeta override si llega
          operating_scope: resolvedScope as any,
          fiscal_scope: resolvedFiscalScope as any,
          ...(isPartnerCreation ? { is_partner: true } : {}),
          ...(signupAttribution
            ? {
                signup_attribution:
                  signupAttribution as unknown as Prisma.InputJsonValue,
              }
            : {}),
        },
      });

      let user;
      const wasExistingUser = false;

      // Verificar si ya existe usuario en esta organización (doble check)
      const existingUserInOrg = await tx.users.findFirst({
        where: { email: emailEquals(email), organization_id: organization.id },
      });
      if (existingUserInOrg) {
        throw new ConflictException(
          'Ya existe un usuario con este email en la organización',
        );
      }

      // Verificar si existe un usuario con mismo email pero como CUSTOMER
      // En este caso, permitir crear el OWNER (diferente organización)
      const existingCustomer = await tx.users.findFirst({
        where: {
          email: emailEquals(email),
          user_roles: {
            some: {
              roles: {
                name: 'customer',
              },
            },
          },
        },
        include: {
          user_roles: {
            include: {
              roles: true,
            },
          },
          organizations: true,
        },
      });

      if (existingCustomer) {
        // Es un customer en otra organización, permitir crear owner
      }

      // Crear nuevo usuario
      user = await tx.users.create({
        data: {
          email,
          password: hashedPassword,
          first_name: formatted_first_name,
          last_name: formatted_last_name,
          phone,
          username: await this.generateUniqueUsername(email),
          email_verified: false,
          organization_id: organization.id,
        },
      });
      // Crear user_settings para el owner usando el servicio centralizado
      const ownerConfig =
        await this.defaultPanelUIService.generatePanelUI('ORG_ADMIN');
      // S1: the plan picked on the landing travels with the signup and is
      // remembered (7 days) next to the panel config.
      // The plan is re-resolved here (never trusted from the browser): an
      // unknown or inactive plan is dropped instead of failing the signup.
      const intendedPlanCode = intended_plan?.plan
        ? await resolveIntendedPlanCode(
            (where) =>
              tx.subscription_plans.findFirst({
                where,
                select: { code: true },
              }),
            intended_plan.plan,
          )
        : null;
      const ownerSettingsConfig = intendedPlanCode
        ? {
            ...ownerConfig,
            intended_plan: buildIntendedPlan({
              ...intended_plan,
              plan: intendedPlanCode,
            }),
          }
        : ownerConfig;
      await tx.user_settings.create({
        data: {
          user_id: user.id,
          app_type: 'ORG_ADMIN',
          config: ownerSettingsConfig,
        },
      });

      // Asignar rol owner al usuario (si no lo tiene ya).
      // QUI-72: el owner es dueño de TODA la organización, así que su
      // asignación es org-wide (`store_id: null`) — vale en cualquier tienda,
      // presente o futura. Atarlo a una tienda lo dejaría fuera de las demás.
      const existingUserRole = await tx.user_roles.findFirst({
        where: { user_id: user.id, role_id: ownerRole.id, store_id: null },
      });
      if (!existingUserRole) {
        await tx.user_roles.create({
          data: { user_id: user.id, role_id: ownerRole.id, store_id: null },
        });
      }

      return { organization, user, wasExistingUser };
    });

    const user = result.user;

    // Obtener usuario con roles incluidos
    const userWithRoles = await this.prismaService.users.findUnique({
      where: { id: user.id },
      include: {
        user_roles: {
          include: {
            roles: {
              include: {
                role_permissions: {
                  include: {
                    permissions: true,
                  },
                },
              },
            },
          },
        },
        organizations: true,
      },
    });

    if (!userWithRoles) {
      throw new VendixHttpException(ErrorCodes.AUTH_CREATE_001);
    }

    // Registrar auditoría para creación de organización
    await this.auditService.logCreate(
      userWithRoles.id,
      AuditResource.ORGANIZATIONS,
      result.organization.id,
      {
        name: result.organization.name,
        slug: result.organization.slug,
        email: result.organization.email,
      },
      {
        registration_type: result.wasExistingUser
          ? 'existing_user'
          : 'new_user',
        ip_address: client_info?.ip_address,
        user_agent: client_info?.user_agent,
      },
    );

    // Registrar auditoría para creación/actualización de usuario
    await this.auditService.logCreate(
      userWithRoles.id,
      AuditResource.USERS,
      userWithRoles.id,
      {
        email: userWithRoles.email,
        first_name: userWithRoles.first_name,
        last_name: userWithRoles.last_name,
        organization_id: userWithRoles.organization_id,
      },
      {
        registration_type: result.wasExistingUser
          ? 'existing_user_assigned'
          : 'new_registration',
        ip_address: client_info?.ip_address,
        user_agent: client_info?.user_agent,
      },
    );

    // Generar tokens — registro de owner es ORG_ADMIN (consistente con user_settings.app_type)
    // Con llave, como el ingreso: así Seguridad reconoce «Esta sesión» y cambiar
    // de panel reutiliza la misma fila.
    const session_scope = {
      store_id: null,
      app_type: 'ORG_ADMIN' as const,
      session_key: this.concurrentSessions.newSessionKey(),
    };
    const tokens = await this.generateTokens(userWithRoles, {
      organization_id: result.organization.id,
      ...session_scope,
    });
    await this.createUserSession(
      userWithRoles.id,
      tokens.refresh_token,
      {
        ip_address: client_info?.ip_address || '127.0.0.1',
        user_agent: client_info?.user_agent || 'Registration-Device',
      },
      session_scope,
    );

    // Registrar intento de login exitoso
    await this.logLoginAttempt(userWithRoles.id, true);

    // Generar token de verificación de email
    const verificationToken = this.generateRandomToken();

    // Guardar token de verificación en la base de datos
    await this.prismaService.email_verification_tokens.create({
      data: {
        user_id: userWithRoles.id,
        token: verificationToken,
        expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000), // 24 horas
      },
    });

    // Obtener el slug de la organización para el vLink
    let organizationSlug: string | undefined;
    try {
      if (userWithRoles.organization_id) {
        const organization = await this.prismaService.organizations.findUnique({
          where: { id: userWithRoles.organization_id },
          select: { slug: true },
        });
        organizationSlug = organization?.slug;
      }
    } catch (error) {
      // Continuar sin organization slug si hay error
    }

    // Enviar email de verificación (solo si el usuario tiene correo)
    if (userWithRoles.email) {
      try {
        await this.emailService.sendVerificationEmail(
          userWithRoles.email,
          verificationToken,
          `${userWithRoles.first_name} ${userWithRoles.last_name}`,
          organizationSlug,
        );
      } catch (error) {
        // No fallar el registro si el email no se puede enviar
      }
    }

    // Transformar user_roles a roles array simple para compatibilidad
    const { user_roles, ...userWithoutRoles } = userWithRoles;
    const roles = user_roles?.map((ur) => ur.roles?.name).filter(Boolean) || [];
    const userWithRolesArray = {
      ...userWithoutRoles,
      roles, // Array simple: ["owner", "admin"]
    };

    // Sin credenciales ni contadores de bloqueo en la respuesta
    const userWithRolesAndPassword = omitSensitiveUserFields(userWithRolesArray);

    // Obtener user_settings del usuario creado
    const userSettings = await this.prismaService.user_settings.findUnique({
      where: { user_id: userWithRoles.id },
    });

    if (!userSettings) {
      throw new Error('User settings not found after registration');
    }

    const defaultsForRegister =
      await this.defaultPanelUIService.generatePanelUI('');
    const userSettingsForResponse = {
      id: userSettings.id,
      user_id: userSettings.user_id,
      app_type: userSettings.app_type,
      config: mergeUserConfigPanelUi(
        userSettings.config as any,
        defaultsForRegister.panel_ui,
        roles,
      ),
    };

    return {
      user: userWithRolesAndPassword,
      user_settings: userSettingsForResponse,
      permissions: this.getPermissionsFromRoles(userWithRoles.user_roles ?? []),
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      token_type: tokens.token_type,
      expires_in: tokens.expires_in,
      wasExistingUser: result.wasExistingUser,
    };
  }

  async registerCustomer(
    registerCustomerDto: RegisterCustomerDto,
    client_info?: { ip_address?: string; user_agent?: string },
    app: string = 'STORE_ECOMMERCE',
  ) {
    const {
      email: rawEmail,
      password,
      first_name,
      last_name,
      phone,
      document_type,
      document_number,
      store_id,
    } = registerCustomerDto;
    const email = normalizeEmail(rawEmail);

    // Buscar la tienda por ID
    const store = await this.prismaService.stores.findUnique({
      where: { id: store_id },
    });
    if (!store) {
      throw new VendixHttpException(ErrorCodes.AUTH_STORE_001);
    }

    // Verificar si el usuario ya existe en la tienda
    const existingUser = await this.prismaService.users.findFirst({
      where: {
        email: emailEquals(email),
        organization_id: store.organization_id,
      },
    });
    if (existingUser) {
      // Distinguish "account exists and can be claimed via password reset"
      // from a generic 409. Per the issue ("conciliar la cuenta mediante
      // una recuperación de contraseña"), the CTA should fire whenever a
      // pre-existing customer tries to register on the ecommerce — even
      // if they're already linked to the store but haven't activated
      // their account (state=pending_verification). The frontend uses
      // the AUTH_CUSTOMER_CLAIMABLE_001 code to offer the recovery
      // CTA instead of dead-ending the flow.
      const isCustomer = await this.prismaService.user_roles.findFirst({
        where: {
          user_id: existingUser.id,
          roles: { name: 'customer' },
        },
      });
      if (isCustomer) {
        const alreadyLinked = await this.prismaService.store_users.findFirst({
          where: { user_id: existingUser.id, store_id: store.id },
        });
        const isActive = existingUser.state === 'active';
        // Fire the recovery CTA when:
        //   - the customer is not yet linked to this ecommerce store, OR
        //   - the customer is linked but still pending_verification (the
        //     POS-created account they can't log in to).
        //
        // Hotfix post-PR-576 + QUI-1045: NO dispares el CTA para clientes
        // que no pueden recuperar su clave (inactivos, suspendidos,
        // archivados). Es decisión del comerciante; el flujo público no
        // debe reactivar ni sugerir "reclamar" esa cuenta, ni exponer al
        // mundo que existe.
        const canClaim = canRecoverPassword(existingUser.state);
        if ((!alreadyLinked || !isActive) && canClaim) {
          throw new VendixHttpException(ErrorCodes.AUTH_CUSTOMER_CLAIMABLE_001);
        }
      }
      throw new ConflictException(
        'El usuario con este email ya existe en esta organización/tienda',
      );
    }

    // Buscar rol customer
    const customerRole = await this.prismaService.roles.findFirst({
      where: { name: 'customer', organization_id: null, is_system_role: true },
    });
    if (!customerRole) {
      throw new VendixHttpException(ErrorCodes.AUTH_ROLE_001);
    }

    // Generar contraseña si no se proporciona
    const finalPassword = password || this.generateTemporaryPassword();
    // Hash de la contraseña
    const hashedPassword = await bcrypt.hash(finalPassword, 12);

    // Convertir nombres a Title Case
    const formatted_first_name = toTitleCase(first_name || '');
    const formatted_last_name = toTitleCase(last_name || '');

    // Crear usuario (no hay store_id directo en users; se asocia en store_users)
    const user = await this.prismaService.users.create({
      data: {
        email,
        password: hashedPassword,
        first_name: formatted_first_name,
        last_name: formatted_last_name,
        phone,
        document_type: this.toUserDocumentType(document_type) ?? null,
        document_number,
        username: await this.generateUniqueUsername(email),
        email_verified: false,
        organization_id: store.organization_id,
      },
    });

    // Crear user_settings para el usuario customer usando el servicio centralizado
    const customerConfig =
      await this.defaultPanelUIService.generatePanelUI(app);
    await this.prismaService.user_settings.create({
      data: {
        user_id: user.id,
        app_type: 'STORE_ECOMMERCE',
        config: customerConfig,
      },
    });

    // Asignar rol customer al usuario.
    // QUI-72: `customer` se mantiene ORG-WIDE (`store_id: null`) a propósito.
    // No es un rol operativo sino el marcador de "esta cuenta NO es staff", y
    // se consulta antes de conocer la tienda (login-customer, unicidad de
    // email en staff-provisioning). El acceso real a cada tienda lo gobierna
    // `store_users`, no este rol.
    await this.prismaService.user_roles.create({
      data: {
        user_id: user.id,
        role_id: customerRole.id,
        store_id: null,
      },
    });

    // Asociar al usuario con la tienda mediante store_users
    // The customer belongs to the store from this row on.
    await this.prismaService.$transaction(
      async (tx: Prisma.TransactionClient) => {
        await tx.store_users.create({
          data: {
            store_id: store.id,
            user_id: user.id,
          },
        });
        // QUI-1217: the permissions the customer marked when signing up.
        await recordConsentChanges(tx, {
          store_id: store.id,
          customer_id: user.id,
          changes: changesFromPermissions(registerCustomerDto),
          source: 'customer_register',
          actor_user_id: user.id,
        });
        await recordTriggerEvent(tx, 'customer.created', {
          store_id: store.id,
          customer_id: user.id,
          first_name: formatted_first_name,
          last_name: formatted_last_name,
          email: user.email,
        });
      },
    );

    // Obtener usuario con roles incluidos
    const userWithRoles = await this.prismaService.users.findFirst({
      where: { id: user.id },
      include: {
        user_roles: {
          include: {
            roles: true,
          },
        },
        user_settings: true,
        organizations: {
          include: {
            domain_settings: {
              where: {
                is_primary: true,
                status: 'active',
              },
            },
          },
        },
      },
    });

    if (!userWithRoles) {
      throw new VendixHttpException(ErrorCodes.AUTH_FIND_001);
    }

    // Generar tokens — registro de customer es STORE_ECOMMERCE
    // store_id se pinea al store de registro (mismo patrón que loginCustomer)
    // para que el scoping multi-tenant filtre por tienda desde el primer request.
    const tokens = await this.generateTokens(userWithRoles, {
      organization_id: store.organization_id,
      store_id: store.id,
      app_type: 'STORE_ECOMMERCE',
    });
    await this.createUserSession(userWithRoles.id, tokens.refresh_token, {
      ip_address: client_info?.ip_address || '127.0.0.1',
      user_agent: client_info?.user_agent || 'Registration-Device',
    });

    // Registrar intento de login exitoso
    await this.logLoginAttempt(userWithRoles.id, true);

    // Registrar auditoría de creación de cliente
    await this.auditService.logCreate(
      userWithRoles.id,
      AuditResource.USERS,
      userWithRoles.id,
      {
        email: userWithRoles.email,
        first_name: userWithRoles.first_name,
        last_name: userWithRoles.last_name,
        role: 'customer',
        store_id: store.id,
        organization_id: store.organization_id,
      },
      {
        store_id: store.id,
        organization_id: store.organization_id,
        registration_method: 'store_registration',
      },
    );

    // Emitir evento para el sistema de notificaciones
    this.eventEmitter.emit('customer.created', {
      store_id: store.id,
      customer_id: user.id,
      first_name: formatted_first_name,
      last_name: formatted_last_name,
      email: user.email,
    });

    // Obtener el slug de la organización para el vLink
    let organizationSlug: string | undefined;
    try {
      if (userWithRoles.organization_id) {
        const organization = await this.prismaService.organizations.findUnique({
          where: { id: userWithRoles.organization_id },
          select: { slug: true },
        });
        organizationSlug = organization?.slug;
      }
    } catch (error) {
      // Continuar sin organization slug si hay error
    }

    // Enviar solo email de bienvenida de tienda para customers
    try {
      // Obtener branding de la tienda para el email de bienvenida
      let branding;
      let storeName;
      let organizationName;
      try {
        const storeWithBranding = await this.prismaService.stores.findUnique({
          where: { id: store_id },
          select: {
            name: true,
            organizations: {
              select: { name: true, slug: true },
            },
          },
        });
        if (storeWithBranding) {
          storeName = storeWithBranding.name;
          organizationName = storeWithBranding.organizations?.name;
          branding = await this.emailBrandingService.getStoreBranding(store_id);
        }
      } catch (error) {
        // Continuar sin branding si hay error
      }

      // Customers reciben email con branding de la tienda (si tienen correo),
      // salvo que la tienda apague el flujo «Bienvenida» o lo cambie por su
      // plantilla (QUI-1196).
      const welcome = await this.customerFlows.send({
        storeId: store_id,
        flow_key: 'account_welcome',
        recipient: { customer_id: user.id, email: userWithRoles.email },
        context: { customer_id: user.id },
      });
      if (userWithRoles.email && (welcome?.send_default_email ?? true)) {
        await this.emailService.sendWelcomeEmail(
          userWithRoles.email,
          userWithRoles.first_name,
          {
            userType: 'customer',
            branding,
            storeName,
            organizationName,
            organizationSlug,
            // QUI-1198: welcome of a store customer → recorded in the inbox.
            outbound_log: {
              store_id,
              origin: 'notification',
              origin_key: 'account_welcome',
              customer_id: userWithRoles.id,
            },
          },
        );
      }
    } catch (error) {
      // No fallar el registro si el email no se puede enviar
    }

    // Obtener user_settings del usuario creado
    const userSettings = await this.prismaService.user_settings.findUnique({
      where: { user_id: userWithRoles.id },
    });

    if (!userSettings) {
      throw new Error('User settings not found after registration');
    }

    // Transformar user_roles a roles array simple para compatibilidad
    const { user_roles, ...userWithoutRoles } = userWithRoles;
    const roles = user_roles?.map((ur) => ur.roles?.name).filter(Boolean) || [];
    const userWithRolesArray = {
      ...userWithoutRoles,
      roles, // Array simple: ["owner", "admin"]
    };

    // Sin credenciales ni contadores de bloqueo en la respuesta
    const userWithRolesAndPassword = omitSensitiveUserFields(userWithRolesArray);

    const defaultsForCustomerRegister =
      await this.defaultPanelUIService.generatePanelUI('');
    const userSettingsForResponse = {
      id: userSettings.id,
      user_id: userSettings.user_id,
      app_type: userSettings.app_type,
      config: mergeUserConfigPanelUi(
        userSettings.config as any,
        defaultsForCustomerRegister.panel_ui,
        roles,
      ),
    };

    // Hidratar permisos planos para el frontend (gating de UI vía hasPermission()).
    // El include de registerCustomer no trae role_permissions, por eso refetcheamos.
    // QUI-72: el token que se acaba de emitir lleva `store_id: null`, así que
    // los permisos se resuelven en el mismo alcance (sólo org-wide).
    const userRolesWithPermissions =
      await this.prismaService.user_roles.findMany({
        where: buildActiveUserRolesWhere(userWithRoles.id, null),
        include: {
          roles: {
            include: {
              role_permissions: {
                include: { permissions: true },
              },
            },
          },
        },
      });
    const permissions = this.getPermissionsFromRoles(userRolesWithPermissions);

    return {
      user: userWithRolesAndPassword,
      user_settings: userSettingsForResponse,
      permissions,
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      token_type: tokens.token_type,
      expires_in: tokens.expires_in,
    };
  }

  async registerStaff(
    registerStaffDto: RegisterStaffDto,
    admin_user_id: number,
    app: string = 'STORE_ADMIN',
  ) {
    const {
      email: rawEmail,
      password,
      first_name,
      last_name,
      role,
      store_id,
    } = registerStaffDto;
    const email = normalizeEmail(rawEmail);

    // Verificar que el usuario admin tenga permisos
    const adminUser = await this.prismaService.users.findUnique({
      where: { id: admin_user_id },
      include: {
        user_roles: {
          include: {
            roles: true,
          },
        },
      },
    });

    if (!adminUser) {
      throw new VendixHttpException(ErrorCodes.AUTH_FIND_001);
    }

    // Verificar que el admin tenga rol de owner, admin o super_admin
    const hasPermission = adminUser.user_roles.some(
      (ur) =>
        ur.roles?.name === 'owner' ||
        ur.roles?.name === 'admin' ||
        ur.roles?.name === 'super_admin',
    );

    if (!hasPermission) {
      throw new VendixHttpException(ErrorCodes.AUTH_PERM_001);
    }

    // Obtener organización del admin
    const adminOrganization = await this.prismaService.organizations.findFirst({
      where: { id: adminUser.organization_id },
    });

    if (!adminOrganization) {
      throw new VendixHttpException(ErrorCodes.ORG_FIND_001);
    }

    // Verificar si el usuario ya existe en la organización
    const existingUser = await this.prismaService.users.findFirst({
      where: {
        email: emailEquals(email),
        organization_id: adminUser.organization_id,
      },
    });

    if (existingUser) {
      throw new ConflictException(
        'El usuario con este email ya existe en esta organización',
      );
    }

    // Verificar rol válido (solo roles de staff que puede asignar un admin).
    // Fase B2: `carrier` (Vendix Repartos) es asignable y fuerza
    // app_type=STORE_DELIVERY más abajo.
    const validRoles = ['manager', 'supervisor', 'employee', 'carrier'];
    if (!validRoles.includes(role)) {
      throw new VendixHttpException(ErrorCodes.AUTH_VALIDATE_001);
    }

    // Buscar rol en la base de datos
    const staffRole = await this.prismaService.roles.findFirst({
      where: { name: role, organization_id: null, is_system_role: true },
    });

    if (!staffRole) {
      throw new VendixHttpException(ErrorCodes.ORG_ROLE_001);
    }

    // Verificar store si se proporciona
    if (store_id) {
      const store = await this.prismaService.stores.findFirst({
        where: {
          id: store_id,
          organization_id: adminUser.organization_id,
        },
      });

      if (!store) {
        throw new VendixHttpException(ErrorCodes.ORG_STORE_001);
      }
    }

    // Hash de la contraseña
    const hashedPassword = await bcrypt.hash(password, 12);

    // Convertir nombres a Title Case
    const formatted_first_name = toTitleCase(first_name || '');
    const formatted_last_name = toTitleCase(last_name || '');

    // Crear usuario
    const user = await this.prismaService.users.create({
      data: {
        email,
        password: hashedPassword,
        first_name: formatted_first_name,
        last_name: formatted_last_name,
        username: await this.generateUniqueUsername(email),
        organization_id: adminUser.organization_id,
        email_verified: true, // Staff creado por admin, email ya verificado
        state: 'active',
      },
    });

    // Crear user_settings para el usuario staff usando el servicio centralizado.
    // Fase B2: el app_type depende del rol — `carrier` (Vendix Repartos) ⇒
    // STORE_DELIVERY; el resto de staff ⇒ STORE_ADMIN.
    const staffAppType: 'STORE_ADMIN' | 'STORE_DELIVERY' =
      role === 'carrier' ? 'STORE_DELIVERY' : 'STORE_ADMIN';
    const staffConfig =
      await this.defaultPanelUIService.generatePanelUI(staffAppType);
    await this.prismaService.user_settings.create({
      data: {
        user_id: user.id,
        app_type: staffAppType,
        config: staffConfig,
      },
    });

    // Asignar rol.
    // QUI-72: `validRoles` aquí son SIEMPRE roles operativos de tienda
    // (manager/supervisor/employee/carrier), nunca owner/admin. Si el alta
    // indica tienda, la asignación queda atada a ella: un cajero dado de alta
    // en la tienda A no debe cobrar en la B. Sin tienda indicada cae a
    // org-wide, que es el comportamiento previo y el único posible sin destino.
    await this.prismaService.user_roles.create({
      data: {
        user_id: user.id,
        role_id: staffRole.id,
        store_id: store_id ?? null,
      },
    });

    // Asignar a tienda si se especificó
    if (store_id) {
      await this.prismaService.store_users.create({
        data: {
          store_id,
          user_id: user.id,
        },
      });
    }

    // Obtener usuario con roles incluidos
    const userWithRoles = await this.prismaService.users.findFirst({
      where: { id: user.id },
      include: {
        user_roles: {
          include: {
            roles: {
              include: {
                role_permissions: {
                  include: {
                    permissions: true,
                  },
                },
              },
            },
          },
        },
      },
    });

    // Registrar auditoría
    await this.auditService.logCreate(
      admin_user_id,
      AuditResource.USERS,
      user.id,
      {
        email,
        first_name,
        last_name,
        role,
        store_id,
        created_by: admin_user_id,
      },
      {
        description: `Usuario staff creado por administrador ${adminUser.email}`,
      },
    );

    // Enviar email de bienvenida con branding de la tienda/organización
    try {
      // Obtener branding para el email de bienvenida
      let branding;
      let storeName;
      let organizationName;
      let organizationSlug;
      try {
        if (store_id) {
          const storeWithBranding = await this.prismaService.stores.findUnique({
            where: { id: store_id },
            select: {
              name: true,
              organizations: {
                select: { name: true, slug: true },
              },
            },
          });
          if (storeWithBranding) {
            storeName = storeWithBranding.name;
            organizationName = storeWithBranding.organizations?.name;
            organizationSlug = storeWithBranding.organizations?.slug;
            branding =
              await this.emailBrandingService.getStoreBranding(store_id);
          }
        } else {
          // Si no hay store_id, usar branding de la organización
          const orgWithBranding =
            await this.prismaService.organizations.findUnique({
              where: { id: adminUser.organization_id },
              select: { name: true, slug: true },
            });
          if (orgWithBranding) {
            organizationName = orgWithBranding.name;
            organizationSlug = orgWithBranding.slug;
            branding = await this.emailBrandingService.getOrganizationBranding(
              adminUser.organization_id,
            );
          }
        }
      } catch (error) {
        // Continuar sin branding si hay error
      }

      // Staff recibe email con branding de la tienda/organización (si tiene correo)
      if (userWithRoles && userWithRoles.email) {
        await this.emailService.sendWelcomeEmail(
          userWithRoles.email,
          userWithRoles.first_name,
          {
            userType: 'staff',
            branding,
            storeName,
            organizationName,
            organizationSlug,
          },
        );
      }
    } catch (error) {
      // No fallar el registro si el email no se puede enviar
    }

    // La consulta trae la fila completa: la respuesta va sin credenciales ni
    // contadores de bloqueo.
    const userWithoutPassword = userWithRoles
      ? omitSensitiveUserFields(userWithRoles)
      : null;

    return {
      message: `Usuario ${role} creado exitosamente`,
      user: userWithoutPassword,
      permissions: this.getPermissionsFromRoles(
        userWithoutPassword?.user_roles ?? [],
      ),
    };
  }

  async login(
    loginDto: LoginDto,
    client_info?: { ip_address?: string; user_agent?: string },
  ) {
    return this.runGuardedLogin('panel', loginDto.email, client_info, (guard) =>
      this.performLogin(loginDto, client_info, guard),
    );
  }

  private async performLogin(
    loginDto: LoginDto,
    client_info: LoginClientInfo | undefined,
    guard: GuardedLogin,
  ) {
    const {
      email,
      password,
      organization_slug,
      store_slug,
      close_session_ids,
    } = loginDto;

    // CD1/CD2: los slugs son OPCIONALES. Sin slug, la tienda de arranque se
    // resuelve por main_store_id (más abajo). Solo se rechaza enviar AMBOS a
    // la vez (ambiguo: org y tienda concretas simultáneas).
    if (organization_slug && store_slug) {
      throw new VendixHttpException(ErrorCodes.AUTH_VALIDATE_001);
    }

    // 🆕 MULTI-ACCOUNT SUPPORT: Find ALL accounts for this email
    // When store_slug is provided, resolve the org slug from the store first
    // so multi-account disambiguation works correctly
    let orgIdentifierForLookup = organization_slug;
    let requestedStore: { id: number; name: string; organization_id: number } | null =
      null;
    if (store_slug && !organization_slug) {
      const storeForLookup = await this.prismaService.stores.findFirst({
        where: { slug: store_slug },
        include: { organizations: { select: { slug: true } } },
      });
      if (storeForLookup) {
        requestedStore = storeForLookup;
        orgIdentifierForLookup = storeForLookup.organizations.slug;
      }
    }

    const accountLookup = await this.findUserAccountsByEmail(
      email,
      orgIdentifierForLookup, // Pass org identifier for resolution (from org_slug or resolved from store)
    );

    // Handle account lookup results
    if (accountLookup.matchType === 'not_found') {
      await this.loginLockout.compareWithoutAccount(password);
      throw new VendixHttpException(ErrorCodes.AUTH_CREDENTIALS_001);
    }

    if (accountLookup.matchType === 'no_account_in_org') {
      await this.loginLockout.compareWithoutAccount(password);
      throw new VendixHttpException(ErrorCodes.AUTH_CREDENTIALS_001);
    }

    if (accountLookup.matchType === 'account_disambiguation') {
      // QUI-1264: el selector de organización solo se muestra a quien conoce
      // la contraseña de alguna de las cuentas.
      const candidates = await this.prismaService.users.findMany({
        where: { id: { in: accountLookup.accounts!.map((a) => a.id) } },
        select: { password: true },
      });
      const matches = await Promise.all(
        candidates.map((c) => bcrypt.compare(password, c.password)),
      );
      if (!matches.includes(true)) {
        throw new VendixHttpException(ErrorCodes.AUTH_CREDENTIALS_001);
      }

      // HTTP 300 Multiple Choices - Frontend shows account selector
      const HTTP_MULTIPLE_CHOICES = 300;
      throw new HttpException(
        {
          statusCode: HTTP_MULTIPLE_CHOICES,
          message: 'Seleccione la organización',
          disambiguation_required: true,
          account_type: 'multi_account',
          candidates: accountLookup.accounts!.map((a) => ({
            organization_name: a.organization_name,
            organization_slug: a.organization_slug,
            organization_logo_url: a.organization_logo_url,
          })),
        },
        HTTP_MULTIPLE_CHOICES,
      );
    }

    // Account resolved (single_account or account_resolved) → continue with login
    const user = accountLookup.user!;
    guard.account = user;
    if (requestedStore?.organization_id === user.organization_id) {
      guard.panelStore = requestedStore;
    }

    // QUI-1264: la contraseña se valida ANTES que el estado, la tienda o la
    // organización: sin ella, toda respuesta es la misma que la de un correo
    // sin cuenta y nada de la cuenta cambia.
    guard.passwordMatched =
      (await bcrypt.compare(password, user.password)) &&
      !this.isLockedInDatabase(guard);
    if (!guard.passwordMatched) {
      throw new VendixHttpException(ErrorCodes.AUTH_CREDENTIALS_001);
    }

    // Obtener user_settings por separado para las validaciones
    let userSettings = await this.prismaService.user_settings.findUnique({
      where: { user_id: user.id },
    });

    // Transformar user_roles a roles array simple para compatibilidad con frontend.
    //
    // QUI-72: `roles` aquí es la vista ORG-WIDE (todas las asignaciones del
    // usuario) y se usa a propósito para (a) distinguir cuenta staff vs
    // customer y (b) calcular `hasHighPrivilege`, que es lo que HABILITA la
    // resolución de tienda de arranque más abajo. Hay una dependencia circular
    // real: sin roles no se puede elegir la tienda, y sin tienda no se pueden
    // scopear los roles. Se rompe resolviendo primero la tienda con la vista
    // org-wide y recalculando DESPUÉS los roles/permisos efectivos de la sesión
    // (ver `effective_roles` justo antes de construir la respuesta).
    const { user_roles, ...userWithoutRoles } = user;
    const roles =
      user_roles?.map((ur: any) => ur.roles?.name).filter(Boolean) || [];

    const userWithRolesArray = {
      ...userWithoutRoles,
      roles, // Array simple: ["owner", "admin"]
    };

    // ✅ Validar que el usuario no esté inactive, suspended o archived (QUI-1045)
    // Note: findUserAccountsByEmail already filters these, but double-check for safety
    if (isSessionBlockedState(user.state)) {
      await this.logLoginAttempt(user.id, false);
      throw new VendixHttpException(ErrorCodes.AUTH_VALIDATE_001);
    }

    // Validar consistencia entre slugs y user_settings.app_type
    // S14 (K1, K2): una cuenta de organización `API_PARTNER` entra solo a la
    // app del aliado; nunca resuelve tienda ni recibe app de tienda/org. El
    // valor guardado se corrige y se rechaza tras validar la contraseña.
    const is_api_partner = isApiPartnerOrg(user.organizations);
    const user_app_type: string | undefined = is_api_partner
      ? API_PARTNER_APP_TYPE
      : userSettings?.app_type;
    // Use the resolved organization slug from the user's org (important for name-based lookups)
    let effective_organization_slug = organization_slug
      ? user.organizations.slug
      : undefined;
    let effective_store_slug = store_slug;

    // 🔒 VALIDACIÓN ESTRICTA DE PERTENENCIA (Organizational Chain)
    const hasHighPrivilege = roles.some(
      (r: string) => r && ['owner', 'admin', 'super_admin'].includes(r),
    );

    // For organization_slug login, user is already validated by findUserAccountsByEmail
    // Only need to validate store_slug access
    if (store_slug) {
      const targetStore = await this.prismaService.stores.findUnique({
        where: {
          organization_id_slug: {
            organization_id: user.organization_id,
            slug: store_slug,
          },
        },
        include: { organizations: true },
      });

      if (
        !targetStore ||
        targetStore.organization_id !== user.organization_id
      ) {
        throw new VendixHttpException(ErrorCodes.AUTH_CREDENTIALS_001);
      }

      if (!hasHighPrivilege) {
        const isStoreUser = await this.prismaService.store_users.findFirst({
          where: {
            store_id: targetStore.id,
            user_id: user.id,
          },
        });

        if (!isStoreUser) {
          throw new VendixHttpException(ErrorCodes.AUTH_CREDENTIALS_001);
        }
      }

      // El login por dominio/slug de una tienda inactiva se bloquea (regla de
      // producto, incidente vendix-centro). El aviso específico solo sale con
      // la contraseña y la membresía ya validadas. Un owner/admin que quiera
      // revisarla o reactivarla entra a la organización y la abre desde el
      // panel (cambio de tienda explícito).
      if (!targetStore.is_active) {
        await this.logLoginAttempt(user.id, false);
        throw new VendixHttpException(ErrorCodes.AUTH_STORE_INACTIVE_001);
      }
    }

    // 1. Resolución de tienda de arranque (CD3).
    //    Corre para CUALQUIER usuario acotado a tienda sin objetivo explícito —
    //    incluido el login email-only (sin slug). main_store_id es el driver
    //    (Estrategia 1); Estrategias 2/3 son fallback.
    //    A4 (invariante CD7): la puerta NO se ancla a `app_type` (valor que puede
    //    estar stale, p.ej. VENDIX_LANDING pre-backfill), sino al ROL. Todo
    //    no-customer no-privilegiado debe quedar acotado a una tienda; si su
    //    app_type no es un scope admin reconocido, igual entra aquí para que el
    //    bloqueo A4 dispare y no obtenga un token huérfano.
    const isRecognizedAdminScope =
      user_app_type === 'STORE_ADMIN' ||
      user_app_type === 'ORG_ADMIN' ||
      user_app_type === 'VENDIX_ADMIN';
    const needsStoreScope =
      user_app_type === 'STORE_ADMIN' ||
      (!hasHighPrivilege && !isRecognizedAdminScope);
    if (needsStoreScope) {
      // hasHighPrivilege ya calculado arriba

      // Intentar encontrar una tienda para este usuario si no ha especificado una
      // Esto es crítico para que generateTokens reciba un store_id válido
      if (!effective_store_slug) {
        // Estrategia 1: Main Store (si existe)
        if (user.main_store_id) {
          const main_store = await this.prismaService.stores.findUnique({
            where: { id: user.main_store_id },
          });

          // Una main_store inactiva se ignora: se cae a las Estrategias 2/3,
          // que también descartan tiendas inactivas.
          if (main_store && main_store.is_active) {
            // Verificar si pertenece a la misma organización
            if (main_store.organization_id === user.organization_id) {
              // Verificar acceso o si es High Privilege
              const has_access =
                await this.prismaService.store_users.findUnique({
                  where: {
                    store_id_user_id: {
                      store_id: main_store.id,
                      user_id: user.id,
                    },
                  },
                });

              if (has_access || hasHighPrivilege) {
                effective_organization_slug = undefined;
                effective_store_slug = main_store.slug;
                user.main_store = main_store;

                // AUTO-RELATION: Si es High Privilege y no tiene acceso, crear la relación
                if (hasHighPrivilege && !has_access) {
                  await this.prismaService.store_users.create({
                    data: {
                      store_id: main_store.id,
                      user_id: user.id,
                    },
                  });
                }
              }
            }
          }
        }

        // Estrategia 2: Si no hay Main Store o no se pudo seleccionar, buscar la primera tienda disponible donde YA tiene acceso
        if (!effective_store_slug) {
          const first_store_user =
            await this.prismaService.store_users.findFirst({
              where: {
                user_id: user.id,
                store: {
                  organization_id: user.organization_id, // Asegurar que sea de la misma org
                  is_active: true,
                },
              },
              include: { store: true },
              orderBy: { store_id: 'asc' },
            });

          if (first_store_user && first_store_user.store) {
            effective_organization_slug = undefined;
            effective_store_slug = first_store_user.store.slug;
          }
        }

        // Estrategia 3: High Privilege Fallback - Buscar CUALQUIER tienda de la org
        if (!effective_store_slug && hasHighPrivilege) {
          const first_org_store = await this.prismaService.stores.findFirst({
            where: { organization_id: user.organization_id, is_active: true },
            orderBy: { id: 'asc' },
          });

          if (first_org_store) {
            effective_organization_slug = undefined;
            effective_store_slug = first_org_store.slug;

            // AUTO-RELATION: Crear relación explícita
            await this.prismaService.store_users.create({
              data: {
                store_id: first_org_store.id,
                user_id: user.id,
              },
            });
          }
        }
      }

      // A4: usuario no-privilegiado sin ninguna tienda resoluble es un huérfano
      // (main_store NULL y sin membresías), sin importar su app_type. Se bloquea
      // el login con error claro en vez de emitir un token con store_id nulo que
      // luego produce 403 en /api/store/*. El backfill (paso 5) deja limpios los
      // datos; a partir de ahí este camino no debería dispararse.
      if (!effective_store_slug && !hasHighPrivilege) {
        await this.logLoginAttempt(user.id, false);
        throw new VendixHttpException(ErrorCodes.AUTH_PERM_001);
      }
    }

    // 2. Lógica para ORG_ADMIN intentando login con Store Slug
    if (
      !is_api_partner &&
      store_slug &&
      userSettings &&
      userSettings.app_type === 'ORG_ADMIN'
    ) {
      // Actualizar app_type en base de datos
      userSettings = await this.prismaService.user_settings.update({
        where: { id: userSettings.id },
        data: { app_type: 'STORE_ADMIN' },
      });

      // El flujo continúa normalmente con effective_store_slug
    }

    // Validar que el usuario pertenezca a la organización o tienda especificada
    let target_organization_id: number | null = null;
    let target_store_id: number | null = null;
    let login_context: string = '';
    let active_store: {
      id: number;
      name: string;
      slug: string;
      logo_url: string | null;
      store_type: string;
      onboarding: boolean;
      default_location_id: number | null;
      organizations: any;
      store_settings?: any;
      domain_settings?: any;
    } | null = null;
    let active_store_settings: any = null;

    if (effective_organization_slug) {
      // Verificar que el usuario pertenezca a la organización especificada
      if (user.organization_id) {
        const userOrganization =
          await this.prismaService.organizations.findUnique({
            where: { id: user.organization_id },
          });

        if (
          !userOrganization ||
          userOrganization.slug !== effective_organization_slug
        ) {
          await this.logLoginAttempt(user.id, false);
          throw new VendixHttpException(ErrorCodes.AUTH_PERM_001);
        }

        target_organization_id = userOrganization.id;
        login_context = `organization:${effective_organization_slug}`;
      } else {
        await this.logLoginAttempt(user.id, false);
        throw new VendixHttpException(ErrorCodes.AUTH_PERM_001);
      }
    } else if (effective_store_slug) {
      // Verificar que el usuario tenga acceso a la tienda especificada
      let storeUser = await this.prismaService.store_users.findFirst({
        where: {
          user_id: user.id,
          store: {
            slug: effective_store_slug,
            organization_id: user.organization_id, // Asegurar consistencia organizacional
            is_active: true,
          },
        },
        include: {
          store: {
            include: {
              store_settings: true,
              organizations: {
                include: {
                  organization_settings: true,
                  domain_settings: {
                    where: {
                      is_primary: true,
                      status: 'active',
                    },
                  },
                },
              },
              domain_settings: STORE_AUTH_DOMAINS_INCLUDE,
            },
          },
        },
      });

      // AUTO-RELATION: Si es High Privilege y la tienda existe en su organización, permitir y crear relación
      if (!storeUser && hasHighPrivilege) {
        const targetStore = await this.prismaService.stores.findUnique({
          where: {
            organization_id_slug: {
              organization_id: user.organization_id,
              slug: effective_store_slug,
            },
          },
          include: {
            store_settings: true,
            organizations: {
              include: {
                organization_settings: true,
                domain_settings: {
                  where: {
                    is_primary: true,
                    status: 'active',
                  },
                },
              },
            },
            domain_settings: STORE_AUTH_DOMAINS_INCLUDE,
          },
        });

        if (targetStore && targetStore.is_active) {
          // Crear la relación automáticamente para futuros accesos
          await this.prismaService.store_users.create({
            data: {
              store_id: targetStore.id,
              user_id: user.id,
            },
          });

          // Simular el objeto storeUser para continuar con el flujo normal
          storeUser = { store: targetStore } as any;
        }
      }

      if (!storeUser) {
        await this.logLoginAttempt(user.id, false);
        throw new VendixHttpException(ErrorCodes.AUTH_PERM_001);
      }

      target_organization_id = storeUser.store.organizations.id;
      target_store_id = storeUser.store.id;
      active_store = storeUser.store; // Guardar la tienda activa
      active_store_settings = mergeStoreSettingsWithDefaults(
        storeUser.store.store_settings?.settings,
      );
      active_store_settings.attendance = {
        enabled: !!storeUser.store.attendance_enabled,
      };
      login_context = `store:${effective_store_slug}`;
    }

    // S14: con la contraseña validada se aplica la regla del aliado. Aliado: ni
    // slug de tienda ni app guardada distinta a la suya (se corrige). Cuenta no
    // aliada con la app del aliado guardada: no entra a ella.
    if (is_api_partner) {
      if (store_slug) {
        throw new ForbiddenException(API_PARTNER_STORE_BLOCKED_MESSAGE);
      }
      if (userSettings?.app_type !== API_PARTNER_APP_TYPE) {
        userSettings = await this.prismaService.user_settings.upsert({
          where: { user_id: user.id },
          update: { app_type: API_PARTNER_APP_TYPE as any },
          create: {
            user_id: user.id,
            app_type: API_PARTNER_APP_TYPE as any,
            config: {},
          },
        });
      }
    } else if (userSettings?.app_type === (API_PARTNER_APP_TYPE as any)) {
      throw new ForbiddenException(API_PARTNER_APP_ONLY_MESSAGE);
    }

    // Reset intentos fallidos en login exitoso
    await this.resetFailedLogins(user, guard, client_info);

    // CD6: si no se resolvió un target explícito (p.ej. ORG_ADMIN sin slug),
    // el token arranca en la organización del usuario.
    if (target_organization_id == null) {
      target_organization_id = user.organization_id;
    }

    // QUI-1093 — tope de sesiones concurrentes del plan: sólo la app de
    // administración de la tienda. Con el cupo lleno el no-owner queda
    // bloqueado y el owner recibe la lista para cerrar una (close_session_ids).
    // El conteo y el alta de la fila de la sesión van en una transacción con
    // candado por tienda (`withStoreLock`): dos logins simultáneos con tope 1
    // no pueden pasar los dos.
    const session_app_type =
      userSettings?.app_type || (target_store_id ? 'STORE_ADMIN' : 'ORG_ADMIN');
    const session_capped =
      session_app_type === STORE_ADMIN_APP_TYPE && !!target_store_id;
    const session_key = this.concurrentSessions.newSessionKey();
    const session_client = {
      ip_address: client_info?.ip_address || '127.0.0.1',
      user_agent: client_info?.user_agent || 'Login-Device',
    };
    const session_scope = {
      store_id: target_store_id,
      app_type: session_app_type,
      session_key,
    };
    // Los tokens sólo firman (sin escrituras): se emiten antes del candado
    // para guardar la fila de la sesión dentro de él.
    const tokens = await this.generateTokens(user, {
      organization_id: target_organization_id,
      store_id: target_store_id,
      app_type: (userSettings?.app_type as any) || undefined,
      session_key,
    });
    // Validación temprana: user_settings es requerido para construir la respuesta.
    // Va antes del candado: sin ella no se guarda ninguna sesión.
    if (!userSettings) {
      throw new VendixHttpException(ErrorCodes.AUTH_FIND_001);
    }

    if (session_capped) {
      await this.concurrentSessions.withStoreLock(
        target_store_id!,
        async (tx) => {
          await this.concurrentSessions.assertCanOpen({
            actor: {
              userId: user.id,
              organizationId: user.organization_id,
              roleNames: roles,
            },
            storeId: target_store_id!,
            closeSessionIds: close_session_ids,
            db: tx,
          });
          await this.createUserSession(
            user.id,
            tokens.refresh_token,
            session_client,
            session_scope,
            tx,
          );
        },
      );
    }

    // QUI-1093 — con tope, la fila de la sesión ya se guardó bajo el candado.
    // Si un paso posterior falla, el cliente no recibe tokens: se revoca esa
    // fila para que no retenga un cupo hasta quedar inactiva.
    try {
      // CD4: cada login STORE_ADMIN persiste su tienda de arranque como
      // main_store_id (driver único de la resolución futura). Así el próximo
      // login sin slug cae determinista en la misma tienda.
      if (
        user_app_type === 'STORE_ADMIN' &&
        target_store_id &&
        user.main_store_id !== target_store_id
      ) {
        await this.prismaService.users.update({
          where: { id: user.id },
          data: { main_store_id: target_store_id },
        });
      }

      // Store de arranque para firmar el logo (S3) y limpiar el payload.
      const storeToUse = active_store || user.main_store;

      // Operaciones INDEPENDIENTES del login ejecutadas en paralelo para reducir
      // la latencia total:
      //  - persistencia de la sesión (refresh token),
      //  - registro del intento de login exitoso,
      //  - auditoría del evento LOGIN,
      //  - actualización de last_login,
      //  - firma del logo del store en S3,
      //  - generación del panel_ui por defecto.
      // Ninguna depende del resultado de otra ni escribe la misma fila
      // (last_login es la única escritura sobre `users` en este tramo, tras los
      // updates secuenciales previos), por lo que es seguro paralelizarlas.
      const [, , , , signedLogoUrl, defaults] = await Promise.all([
        // Con tope, la fila ya se guardó bajo el candado de la tienda.
        session_capped
          ? Promise.resolve()
          : this.createUserSession(
              user.id,
              tokens.refresh_token,
              session_client,
              session_scope,
            ),
        this.logLoginAttempt(user.id, true),
        this.auditService.logAuth(
          user.id,
          AuditAction.LOGIN,
          {
            login_method: 'password',
            success: true,
            login_context: login_context,
            organization_id: target_organization_id ?? undefined,
            store_id: target_store_id ?? undefined,
          },
          client_info?.ip_address || '127.0.0.1',
          client_info?.user_agent || 'Login-Device',
        ),
        this.prismaService.users.update({
          where: { id: user.id },
          data: { last_login: new Date() },
        }),
        this.s3Service.signUrl(storeToUse?.logo_url),
        this.defaultPanelUIService.generatePanelUI(''),
      ]);

      // Remover password del response
      // Nota: domain_settings ya viene incluido en la relación de store.organizations
      // Limpiar store para evitar duplicación de store_settings (ya se envía a nivel raíz)
      const cleanStore = storeToUse
        ? {
            id: storeToUse.id,
            name: storeToUse.name,
            slug: storeToUse.slug,
            logo_url: signedLogoUrl,
            store_type: storeToUse.store_type,
            onboarding: storeToUse.onboarding,
            default_location_id: storeToUse.default_location_id,
            organizations: storeToUse.organizations,
            domain_settings: storeToUse.domain_settings,
            // store_settings OMITIDO - ya se envía a nivel raíz como store_settings
          }
        : null;

      // QUI-72 — A partir de aquí la tienda activa ya está resuelta
      // (`target_store_id`), así que la sesión se cierra con los roles/permisos
      // EFECTIVOS en esa tienda: asignaciones org-wide + las de esta tienda. Un
      // usuario que es Cajero en la tienda A y nada en la B ya no arrastra el rol
      // de A al iniciar sesión en B.
      const effective_user_roles = this.filterUserRolesForActiveStore(
        (user_roles ?? []) as any[],
        target_store_id,
      );
      const effective_roles = effective_user_roles
        .map((ur: any) => ur.roles?.name)
        .filter(Boolean);

      const userWithRolesAndPassword = omitSensitiveUserFields({
        ...userWithRolesArray,
        roles: effective_roles,
        store: cleanStore,
      });

      const userSettingsForResponse = {
        id: userSettings.id,
        user_id: userSettings.user_id,
        app_type: userSettings.app_type,
        config: mergeUserConfigPanelUi(
          userSettings.config as any,
          defaults.panel_ui,
          effective_roles,
        ),
      };

      // Hidratar permisos planos para el frontend (gating de UI vía hasPermission()).
      // findUserAccountsByEmail ya trae roles.role_permissions.permissions, así que
      // derivamos los permisos del `user` cargado en memoria (sin segundo fetch),
      // filtrando por la tienda activa.
      const permissions = this.getPermissionsFromRoles(effective_user_roles);

      return {
        // Usar usuario con roles array simple y store activo. QUI-982: el avatar
        // viaja firmado; la key cruda se resolvía contra el host del frontend.
        user: await signUserAvatar(this.s3Service, userWithRolesAndPassword),
        user_settings: userSettingsForResponse,
        store_settings: active_store_settings,
        default_panel_ui: defaults.panel_ui,
        permissions,
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token,
        token_type: tokens.token_type,
        expires_in: tokens.expires_in,
      };
    } catch (error) {
      if (session_capped) {
        await this.concurrentSessions
          .releaseFailedLogin(session_key)
          .catch((releaseError: unknown) =>
            this.logger.warn(
              `QUI-1093: no se pudo liberar la sesión de un login fallido: ${
                releaseError instanceof Error
                  ? releaseError.message
                  : String(releaseError)
              }`,
            ),
          );
      }
      throw error;
    }
  }

  async refreshToken(
    refreshTokenDto: RefreshTokenDto,
    client_info?: {
      ip_address?: string;
      user_agent?: string;
    },
  ): Promise<{
    user: any;
    permissions: string[];
    access_token: string;
    refresh_token: string;
    token_type: string;
    expires_in: number;
    attendance_enabled: boolean;
    panel_order?: StoredPanelOrder | null;
    voice_mode?: VoiceMode;
  }> {
    const { refresh_token } = refreshTokenDto;

    try {
      // Obtener el secret del refresh token
      const refreshSecret =
        this.configService.get<string>('JWT_REFRESH_SECRET') ||
        this.configService.get<string>('JWT_SECRET');

      if (!refreshSecret) {
        throw new VendixHttpException(ErrorCodes.AUTH_TOKEN_001);
      }

      // Verificar el refresh token JWT (firma y expiración)
      const payload = this.jwtService.verify(refresh_token, {
        secret: refreshSecret,
      });

      // Lookup DIRECTO por hash HMAC-SHA256 (determinista) en lugar del loop
      // O(n) de bcrypt.compare sobre todos los tokens activos del usuario.
      const hashedIncomingToken = hmacSha256(
        refresh_token,
        getRefreshTokenHmacSecret(),
      );
      const tokenRecord = await this.prismaService.refresh_tokens.findFirst({
        where: {
          token: hashedIncomingToken,
          user_id: payload.sub,
          revoked: false,
          expires_at: { gt: new Date() },
        },
        include: {
          users: {
            include: {
              user_roles: {
                include: {
                  roles: {
                    include: {
                      role_permissions: {
                        include: {
                          permissions: true,
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      });

      if (!tokenRecord) {
        // QUI-1093: si el owner cerró esta sesión para entrar, o se cayó
        // porque la tienda superó el tope, el cliente recibe el motivo para
        // avisar a la persona en el login.
        const end_reason = await this.concurrentSessions.endReason(payload.sid);
        if (end_reason === SESSION_CLOSED_BY_OWNER_REASON) {
          throw new VendixHttpException(ErrorCodes.AUTH_SESSION_CLOSED_001);
        }
        if (end_reason === SESSION_CLOSED_FROM_SECURITY_REASON) {
          throw new VendixHttpException(ErrorCodes.AUTH_SESSION_CLOSED_002);
        }
        if (end_reason === SESSION_LIMIT_REASON) {
          throw new VendixHttpException(
            ErrorCodes.AUTH_SESSION_LIMIT_001,
            this.concurrentSessions.limitDroppedMessage(),
          );
        }
        throw new VendixHttpException(ErrorCodes.AUTH_TOKEN_001);
      }

      // 🔒 VALIDACIONES DE SEGURIDAD ADICIONALES
      await this.validateRefreshTokenSecurity(tokenRecord, client_info);

      // 🔒 VERIFICAR QUE EL TOKEN TIENE USUARIO ASOCIADO
      const user = tokenRecord.users;
      if (!user) {
        throw new VendixHttpException(ErrorCodes.AUTH_TOKEN_001);
      }

      // QUI-1045 — una cuenta desactivada, suspendida o archivada no renueva
      // la sesión que tenía abierta: se cierra al vencer el access token.
      if (isSessionBlockedState(user.state)) {
        throw new VendixHttpException(ErrorCodes.AUTH_TOKEN_001);
      }

      // 🔒 VALIDACIÓN DE ORGANIZACIÓN: Asegurar que el token scope corresponde al usuario
      if (Number(payload.organization_id) !== user.organization_id) {
        throw new VendixHttpException(ErrorCodes.AUTH_TOKEN_001);
      }

      // Una sesión abierta en una tienda que se desactivó no se renueva
      // (obliga a iniciar sesión de nuevo y caer en una tienda activa), salvo
      // para owner/admin: ellos pueden abrirla a propósito desde el panel de
      // la organización para revisarla o reactivarla.
      let attendance_enabled = false;
      let panel_order: StoredPanelOrder | null | undefined;
      let voice_mode: VoiceMode | undefined;
      if (payload.store_id) {
        const scopedStore = await this.prismaService.stores.findUnique({
          where: { id: Number(payload.store_id) },
          select: {
            is_active: true,
            attendance_enabled: true,
            ...(payload.app_type === STORE_ADMIN_APP_TYPE && {
              store_settings: { select: { settings: true } },
            }),
          },
        });
        attendance_enabled = !!scopedStore?.attendance_enabled;
        if (payload.app_type === STORE_ADMIN_APP_TYPE) {
          const settings = (scopedStore as any)?.store_settings?.settings;
          panel_order = settings?.[PANEL_ORDER_KEY] ?? null;
          voice_mode = storeVoiceMode(settings);
        }
        const isHighPrivilege = (user.user_roles ?? []).some((ur: any) =>
          ['owner', 'admin', 'super_admin'].includes(ur.roles?.name),
        );
        if (!scopedStore?.is_active && !isHighPrivilege) {
          throw new VendixHttpException(ErrorCodes.AUTH_STORE_INACTIVE_001);
        }
      }

      // QUI-1093 — el refresh también valida el tope de sesiones del plan:
      // una sesión que vuelve de inactividad cuando otra ya ocupó el cupo no
      // se renueva. Las sesiones previas al cambio (sin llave) se etiquetan
      // aquí con su tienda, app y llave.
      const refresh_store_id = payload.store_id ? Number(payload.store_id) : null;
      if (payload.app_type === STORE_ADMIN_APP_TYPE && refresh_store_id) {
        await this.concurrentSessions.assertCanKeep({
          actor: {
            userId: user.id,
            organizationId: user.organization_id,
            roleNames: (user.user_roles ?? [])
              .map((ur: any) => ur.roles?.name)
              .filter(Boolean),
          },
          storeId: refresh_store_id,
          sessionId: tokenRecord.id,
        });
      }
      const session_key =
        tokenRecord.session_key || this.concurrentSessions.newSessionKey();

      // Generar nuevos tokens — preservar app_type del refresh token original
      // para no perder el dominio durante el refresh.
      const tokens = await this.generateTokens(user, {
        organization_id: payload.organization_id,
        store_id: payload.store_id,
        app_type: payload.app_type,
        session_key,
      });

      // La relación `users` trae la fila completa: la respuesta va sin
      // credenciales ni contadores de bloqueo.
      const userWithoutPassword = omitSensitiveUserFields(user);

      // Actualizar el refresh token en la base de datos
      const refreshTokenExpiry =
        this.configService.get<string>('JWT_REFRESH_EXPIRES_IN') ||
        TOKEN_DEFAULTS.REFRESH_TOKEN_EXPIRY;
      const expiryMs = this.parseExpiryToMilliseconds(refreshTokenExpiry);

      // Hashear el nuevo refresh token antes de guardarlo (HMAC-SHA256).
      const hashedNewToken = hmacSha256(
        tokens.refresh_token,
        getRefreshTokenHmacSecret(),
      );

      await this.prismaService.refresh_tokens.update({
        where: { id: tokenRecord.id },
        data: {
          token: hashedNewToken,
          expires_at: new Date(Date.now() + expiryMs),
          // Actualizar información de seguridad
          ip_address: client_info?.ip_address || tokenRecord.ip_address,
          user_agent: client_info?.user_agent || tokenRecord.user_agent,
          last_used: new Date(),
          store_id: refresh_store_id,
          app_type: payload.app_type ?? null,
          session_key,
        },
      });

      // QUI-72 — El refresh CONSERVA el scope del token original
      // (`payload.store_id`), así que los permisos re-hidratados deben
      // resolverse contra esa misma tienda activa. Sin esto, refrescar la
      // sesión reintroducía los roles de las tiendas hermanas.
      const refreshed_user_roles = this.filterUserRolesForActiveStore(
        ((userWithoutPassword as any).user_roles ?? []) as any[],
        payload.store_id ?? null,
      );

      return {
        user: await signUserAvatar(this.s3Service, {
          ...userWithoutPassword,
          user_roles: refreshed_user_roles,
        }),
        permissions: this.getPermissionsFromRoles(refreshed_user_roles),
        // QUI-1375: interruptor de Asistencia al día, sin otra consulta.
        attendance_enabled,
        // QUI-1392: orden del menú de la tienda, para quien no puede leer sus
        // ajustes. `null` = sin orden; ausente fuera del panel de tienda.
        ...(panel_order !== undefined && { panel_order }),
        // QUI-1466: la voz de la tienda, para que los equipos que la siguen
        // dejen de gastar saldo cuando el dueño vuelve a la gratis.
        ...(voice_mode && { voice_mode }),
        ...tokens,
      };
    } catch (error) {
      // El cierre por tienda inactiva conserva su código para que el front
      // muestre el motivo; cualquier otro fallo sigue siendo token inválido.
      if (
        error instanceof VendixHttpException &&
        (error.errorCode === ErrorCodes.AUTH_STORE_INACTIVE_001.code ||
          error.errorCode === ErrorCodes.AUTH_SESSION_LIMIT_001.code ||
          error.errorCode === ErrorCodes.AUTH_SESSION_CLOSED_001.code ||
          error.errorCode === ErrorCodes.AUTH_SESSION_CLOSED_002.code)
      ) {
        throw error;
      }
      throw new VendixHttpException(ErrorCodes.AUTH_TOKEN_001);
    }
  }

  /**
   * @param activeStoreId tienda activa del token (`req.user.store_id`). El
   *        perfil expone `user_roles` al frontend; debe reflejar los roles
   *        VIGENTES en la tienda activa, no todas las asignaciones (QUI-72).
   */
  async getProfile(userId: number, activeStoreId?: number | null) {
    const [user, userRoles] = await Promise.all([
      this.prismaService.users.findUnique({
        where: { id: userId },
        include: { addresses: true },
      }),
      this.prismaService.user_roles.findMany({
        where: buildActiveUserRolesWhere(userId, activeStoreId),
        include: {
          roles: {
            include: {
              role_permissions: {
                include: {
                  permissions: true,
                },
              },
            },
          },
        },
      }),
    ]);

    if (!user) {
      throw new VendixHttpException(ErrorCodes.AUTH_FIND_001);
    }

    // Sin credenciales ni contadores de bloqueo en la respuesta
    const userWithoutPassword = omitSensitiveUserFields(user);

    // Firmar el avatar_url si existe (convertir key de S3 a URL firmada)
    const signedAvatarUrl = await this.s3Service.signUrl(user.avatar_url);

    return {
      ...userWithoutPassword,
      // Misma forma que consumía el `include` anterior, ya scopeada por tienda.
      user_roles: userRoles,
      avatar_url: signedAvatarUrl || null,
    };
  }

  async logout(
    user_id: number,
    refresh_token?: string,
    all_sessions: boolean = true, // Por defecto cerrar todas las sesiones para mayor seguridad
  ) {
    const now = new Date();

    if (all_sessions) {
      // Cerrar TODAS las sesiones activas del usuario (máxima seguridad)
      const result = await this.prismaService.refresh_tokens.updateMany({
        where: {
          user_id: user_id,
          revoked: false,
        },
        data: {
          revoked: true,
          revoked_at: now,
        },
      });

      // También eliminar cualquier refresh token expirado (limpieza completa)
      await this.prismaService.refresh_tokens.deleteMany({
        where: {
          user_id: user_id,
          expires_at: { lt: now },
        },
      });

      // Registrar auditoría completa
      await this.auditService.logAuth(user_id, AuditAction.LOGOUT, {
        action: 'logout_all_sessions',
        sessions_revoked: result.count,
        security_level: 'maximum',
        all_tokens_invalidated: true,
      });

      return {
        message: `Todas las sesiones han sido cerradas por seguridad.`,
        data: {
          sessions_revoked: result.count,
          security_level: 'maximum',
          all_sessions_closed: true,
        },
      };
    }

    if (refresh_token) {
      // Hashear el refresh token para comparación (HMAC-SHA256, determinista:
      // ahora el match por token específico sí acierta, a diferencia de bcrypt).
      const hashedRefreshToken = hmacSha256(
        refresh_token,
        getRefreshTokenHmacSecret(),
      );

      // Revocar el token específico Y todos los demás del usuario (seguridad mejorada)
      try {
        // Primero revocar el token específico
        const specificResult =
          await this.prismaService.refresh_tokens.updateMany({
            where: {
              user_id: user_id,
              token: hashedRefreshToken,
              revoked: false,
            },
            data: {
              revoked: true,
              revoked_at: now,
            },
          });

        // Luego revocar todos los demás tokens del usuario (previene session hijacking)
        const otherTokensResult =
          await this.prismaService.refresh_tokens.updateMany({
            where: {
              user_id: user_id,
              id: { not: undefined }, // No podemos excluir por hash porque es diferente cada vez
              revoked: false,
            },
            data: {
              revoked: true,
              revoked_at: now,
            },
          });

        const totalRevoked = specificResult.count + otherTokensResult.count;

        // Registrar auditoría de seguridad mejorada
        await this.auditService.logAuth(user_id, AuditAction.LOGOUT, {
          action: 'logout_with_security_cleanup',
          specific_token_revoked: specificResult.count,
          other_tokens_revoked: otherTokensResult.count,
          total_sessions_revoked: totalRevoked,
          security_level: 'enhanced',
        });

        return {
          message:
            'Sesión cerrada exitosamente. Todas las sesiones han sido invalidadas por seguridad.',
          data: {
            sessions_revoked: totalRevoked,
            security_level: 'enhanced',
            all_sessions_invalidated: true,
          },
        };
      } catch (error) {
        throw new VendixHttpException(ErrorCodes.AUTH_VALIDATE_001);
      }
    }

    // Si no hay token específico ni all_sessions, cerrar todo por defecto (fallback seguro)
    const fallbackResult = await this.prismaService.refresh_tokens.updateMany({
      where: {
        user_id: user_id,
        revoked: false,
      },
      data: {
        revoked: true,
        revoked_at: now,
      },
    });

    await this.auditService.logAuth(user_id, AuditAction.LOGOUT, {
      action: 'logout_fallback_security',
      sessions_revoked: fallbackResult.count,
      reason: 'no_token_provided',
    });

    return {
      message: 'Por seguridad, todas las sesiones han sido cerradas.',
      data: { sessions_revoked: fallbackResult.count },
    };
  }

  // ===== FUNCIONES DE VERIFICACIÓN DE EMAIL =====

  async sendEmailVerification(userId: number): Promise<void> {
    const user = await this.prismaService.users.findUnique({
      where: { id: userId },
    });

    if (!user) {
      throw new VendixHttpException(ErrorCodes.AUTH_FIND_001);
    }

    if (user.email_verified) {
      throw new VendixHttpException(ErrorCodes.AUTH_VERIFY_001);
    }

    // Invalidar tokens anteriores
    await this.prismaService.email_verification_tokens.updateMany({
      where: { user_id: userId, verified: false },
      data: { verified: true }, // Los marcamos como usados
    });

    // Crear nuevo token
    const token = this.generateRandomToken();
    const expiresAt = new Date();
    expiresAt.setHours(expiresAt.getHours() + 24); // Expira en 24 horas

    await this.prismaService.email_verification_tokens.create({
      data: {
        user_id: userId,
        token,
        expires_at: expiresAt,
      },
    });

    // Obtener el slug de la organización para el vLink
    let organizationSlug: string | undefined;
    try {
      if (user.organization_id) {
        const organization = await this.prismaService.organizations.findUnique({
          where: { id: user.organization_id },
          select: { slug: true },
        });
        organizationSlug = organization?.slug;
      }
    } catch (error) {
      // Continuar sin organization slug si hay error
    }

    // Enviar email de verificación y bienvenida (solo si el usuario tiene correo)
    if (user.email) {
      await this.emailService.sendVerificationEmail(
        user.email,
        token,
        user.first_name,
        organizationSlug,
      );

      // También enviamos email de bienvenida después del registro. Un cliente
      // de una tienda la recibe solo si la tienda no apagó «Bienvenida» o no
      // la cambió por su plantilla (QUI-1196).
      if (await this.welcomeDefaultOnResend(user)) {
        await this.emailService.sendWelcomeEmail(user.email, user.first_name);
      }
    }
  }

  /**
   * The welcome of a verification resend asks the flow «Bienvenida» of the
   * store where the customer registered (its first store membership; the
   * main store when it has none). Any other account keeps today's welcome,
   * and so does a customer whose store cannot be read: the verification
   * email already went out, so the resend never fails here (S8.7). Only the
   * email of the flow goes out again, never its WhatsApp.
   */
  private async welcomeDefaultOnResend(user: {
    id: number;
    email: string | null;
    main_store_id: number | null;
  }): Promise<boolean> {
    try {
      const isCustomer = await this.prismaService.user_roles.findFirst({
        where: { user_id: user.id, roles: { name: 'customer' } },
        select: { id: true },
      });
      if (!isCustomer) return true;
      const registration = await this.prismaService.store_users.findFirst({
        where: { user_id: user.id },
        orderBy: { id: 'asc' },
        select: { store_id: true },
      });
      const storeId = registration?.store_id ?? user.main_store_id;
      if (!storeId) return true;
      const welcome = await this.customerFlows.send({
        storeId,
        flow_key: 'account_welcome',
        recipient: { customer_id: user.id, email: user.email },
        context: { customer_id: user.id },
        // Anyone who knows the address can ask for a resend: the welcome
        // WhatsApp already went out at registration and is never repeated.
        email_only: true,
      });
      return welcome.send_default_email;
    } catch (error) {
      this.logger.warn(
        `Welcome flow of user ${user.id} unresolved on resend; the default welcome goes out: ${(error as Error)?.message}`,
      );
      return true;
    }
  }

  async verifyEmail(token: string): Promise<{ message: string }> {
    const verificationToken =
      await this.prismaService.email_verification_tokens.findUnique({
        where: { token },
        include: { users: true },
      });

    if (!verificationToken) {
      throw new VendixHttpException(ErrorCodes.AUTH_TOKEN_001);
    }

    if (verificationToken.verified) {
      throw new VendixHttpException(ErrorCodes.AUTH_TOKEN_001);
    }

    if (new Date() > verificationToken.expires_at) {
      throw new VendixHttpException(ErrorCodes.AUTH_TOKEN_001);
    }

    // Marcar token como usado
    await this.prismaService.email_verification_tokens.update({
      where: { id: verificationToken.id },
      data: { verified: true },
    });

    // Marcar email como verificado y activar usuario. QUI-1045: solo se
    // activa una cuenta pendiente; una desactivada, suspendida o archivada
    // conserva su estado (un enlace público no deshace la decisión del admin).
    await this.prismaService.users.update({
      where: { id: verificationToken.user_id },
      data: {
        email_verified: true,
        ...(verificationToken.users?.state === 'pending_verification'
          ? { state: 'active' as const }
          : {}),
      },
    });

    return { message: 'Email verificado exitosamente' };
  }

  async resendEmailVerification(email: string): Promise<{
    message: string;
    alreadyVerified?: boolean;
  }> {
    const user = await this.prismaService.users.findFirst({
      where: { email: emailEquals(email) },
    });

    if (!user) {
      // Por seguridad, siempre devolvemos el mismo mensaje para evitar enumeración
      return {
        message: 'Si el email existe, recibirás instrucciones',
        alreadyVerified: false,
      };
    }

    // Si el email ya está verificado, retornamos un mensaje informativo sin error
    if (user.email_verified) {
      return {
        message:
          'Este email ya ha sido verificado anteriormente. Puedes continuar con el inicio de sesión.',
        alreadyVerified: true,
      };
    }

    // Enviar email de verificación
    await this.sendEmailVerification(user.id);

    return {
      message: 'Email de verificación enviado',
      alreadyVerified: false,
    };
  }

  async checkEmailVerificationStatus(
    email: string,
  ): Promise<{ exists: boolean; verified: boolean }> {
    const user = await this.prismaService.users.findFirst({
      where: { email: emailEquals(email) },
      select: { email_verified: true },
    });

    return {
      exists: !!user,
      verified: user?.email_verified || false,
    };
  }

  // ===== FUNCIONES DE RECUPERACIÓN DE CONTRASEÑA =====

  /**
   * Recuperación de contraseña para cuentas de staff/propietario.
   *
   * QUI-943: el login de staff acepta el V-link de la organización, el de la
   * tienda o ninguno (CD1/CD2), pero la recuperación solo aceptaba el slug de
   * la organización: un usuario de tienda que escribía el V-link de su tienda
   * (o no lo sabía) recibía el mensaje genérico y nunca el correo. La cuenta
   * se resuelve ahora con las mismas reglas que el login
   * (`resolvePasswordRecoveryAccount`).
   *
   * Anti-enumeración: la respuesta es SIEMPRE el mismo mensaje genérico.
   */
  async forgotPassword(
    email: string,
    vlink?: string,
  ): Promise<{ message: string }> {
    const genericMessage =
      'Si el email existe, recibirás instrucciones para restablecer tu contraseña';

    const recovery = await this.resolvePasswordRecoveryAccount(email, vlink);
    if (!recovery) {
      await this.logSuppressedPasswordRecovery(email);
      return { message: genericMessage };
    }
    const { user, storeId } = recovery;

    // QUI-1045 — una cuenta que no puede usar el enlace no lo recibe: sin
    // token ni correo, con el mismo mensaje genérico (anti-enumeración).
    if (!canRecoverPassword(user.state)) {
      this.logger.warn(
        `forgotPassword: user ${user.id} is ${user.state} — reset suppressed`,
      );
      return { message: genericMessage };
    }

    const token = await this.issuePasswordResetToken(user);

    const delivery = await this.deliverPasswordResetEmail(
      user,
      token,
      'forgotPassword',
      this.panelResetOutboundLog(user.id, storeId),
    );

    // Registrar auditoría de solicitud de recuperación. QUI-943: la petición
    // es pública (sin contexto de tenant), así que la organización y la tienda
    // del usuario viajan explícitas; sin ellas la fila quedaba con
    // organization_id nulo y el dueño no la veía en su auditoría.
    await this.auditService.logAuth(
      user.id,
      AuditAction.PASSWORD_RESET,
      {
        method: 'forgot_password_request',
        success: true,
        email_sent: delivery.sent,
        ...(delivery.failureReason && {
          email_failure_reason: delivery.failureReason,
        }),
        organization_id: user.organization_id ?? undefined,
        store_id: storeId ?? undefined,
      },
      undefined, // IP no disponible en este contexto
      undefined, // User-Agent no disponible en este contexto
    );

    return { message: genericMessage };
  }

  /**
   * Envía a una cuenta recién creada el mismo enlace de `forgotPassword` para
   * que la persona cree su contraseña. Nunca lanza: devuelve si salió. Si no,
   * la persona lo pide de nuevo en «¿Olvidaste tu contraseña?».
   */
  async sendAccessLink(account: {
    id: number;
    email: string;
    first_name: string;
    organization_id: number;
    store_id: number;
  }): Promise<boolean> {
    try {
      const token = await this.issuePasswordResetToken(account);
      const delivery = await this.deliverPasswordResetEmail(
        account,
        token,
        'sendAccessLink',
      );
      await this.auditService.logAuth(account.id, AuditAction.PASSWORD_RESET, {
        method: 'account_access_link',
        success: true,
        email_sent: delivery.sent,
        ...(delivery.failureReason && {
          email_failure_reason: delivery.failureReason,
        }),
        organization_id: account.organization_id,
        store_id: account.store_id,
      });
      return delivery.sent;
    } catch (error) {
      this.logger.error(
        `sendAccessLink: link for user ${account.id} was not issued: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return false;
    }
  }

  /**
   * QUI-1045 — Las ramas de V-link de tienda y sin V-link descartan en la
   * consulta las cuentas que no pueden recuperar su clave, así que llegan a
   * `forgotPassword` como "sin cuenta". Deja constancia en el log (id y
   * estado, nunca el correo) igual que la rama de organización. Nunca
   * propaga errores: la respuesta al cliente sigue siendo la genérica.
   */
  private async logSuppressedPasswordRecovery(email: string): Promise<void> {
    try {
      const blocked = await this.prismaService.users.findMany({
        where: {
          email: emailEquals(email),
          state: { notIn: [...PASSWORD_RECOVERY_USER_STATES] },
        },
        select: { id: true, state: true },
        take: 10,
      });
      for (const account of blocked) {
        if (canRecoverPassword(account.state)) continue;
        this.logger.warn(
          `forgotPassword: user ${account.id} is ${account.state} — reset suppressed`,
        );
      }
    } catch {
      // Solo es trazabilidad: un fallo aquí no cambia la respuesta.
    }
  }

  /**
   * Resuelve la cuenta de staff/propietario que pide recuperar su contraseña.
   *
   * 1. V-link = slug de organización → cuenta del email en esa organización
   *    (comportamiento histórico, incluye cualquier rol).
   * 2. V-link = slug de tienda → cuenta del email en la organización de esa
   *    tienda. El slug de tienda solo es único dentro de su organización, así
   *    que se aceptan varias tiendas y se exige UNA sola cuenta candidata.
   * 3. Sin V-link, o si el V-link no llevó a ninguna cuenta → misma regla que
   *    el login email-only: la única cuenta staff del email.
   *
   * Nunca adivina: con varias candidatas devuelve null. El token solo viaja al
   * correo de la propia cuenta, así que resolverla no expone nada al
   * solicitante.
   */
  private async resolvePasswordRecoveryAccount(
    email: string,
    vlink?: string,
  ): Promise<{ user: PasswordRecoveryAccount; storeId: number | null } | null> {
    const slug = vlink?.trim();

    if (slug) {
      const organization = await this.prismaService.organizations.findUnique({
        where: { slug },
      });

      if (organization) {
        const orgUser = await this.prismaService.users.findFirst({
          where: {
            email: emailEquals(email),
            organization_id: organization.id,
          },
        });
        if (orgUser) {
          return { user: orgUser, storeId: orgUser.main_store_id ?? null };
        }
      } else {
        const stores = await this.prismaService.stores.findMany({
          where: { slug },
          select: { id: true, organization_id: true },
        });
        const organizationIds = [
          ...new Set(stores.map((store) => store.organization_id)),
        ];

        if (organizationIds.length > 0) {
          const storeAccounts = await this.prismaService.users.findMany({
            where: {
              email: emailEquals(email),
              organization_id: { in: organizationIds },
              state: { in: [...PASSWORD_RECOVERY_USER_STATES] },
            },
          });
          if (storeAccounts.length === 1) {
            const account = storeAccounts[0];
            // El slug de tienda es único dentro de su organización: la tienda
            // del V-link es la de la organización de la cuenta.
            const store = stores.find(
              (candidate) =>
                candidate.organization_id === account.organization_id,
            );
            return {
              user: account,
              storeId: store?.id ?? account.main_store_id ?? null,
            };
          }
        }
      }
    }

    const lookup = await this.findUserAccountsByEmail(email);
    if (lookup.matchType !== 'single_account' || !lookup.user) return null;
    return { user: lookup.user, storeId: lookup.user.main_store_id ?? null };
  }

  /**
   * QUI-1198 r8 H4: the panel recovery also answers a store customer who
   * types the email there. An account whose every role is `customer`, with a
   * store (the V-link's or its main one), is recorded in that store's inbox
   * without the token, like `forgotPasswordCustomer`. The role lookup runs in
   * the recorder after the send (`exclude_recipient`): staff, platform
   * accounts or a failed lookup record nothing, and the send is the same.
   */
  private panelResetOutboundLog(
    userId: number,
    storeId: number | null,
  ): PasswordResetEmailOptions | undefined {
    if (!storeId) return undefined;
    return {
      outbound_log: {
        store_id: storeId,
        origin: 'notification',
        origin_key: 'account_password_reset',
        customer_id: userId,
        protected_content: true,
        exclude_recipient: async () => {
          const roles = await this.prismaService.user_roles.findMany({
            where: { user_id: userId },
            select: { roles: { select: { name: true } } },
          });
          const onlyCustomer =
            roles.length > 0 &&
            roles.every((role) => role.roles?.name === 'customer');
          return !onlyCustomer;
        },
      },
    };
  }

  /**
   * Envía el correo de restablecimiento sin propagar fallos del proveedor.
   *
   * Los providers devuelven `{ success: false }` en vez de lanzar; antes ese
   * resultado se ignoraba y la auditoría registraba `email_sent: true` aunque
   * el correo no hubiera salido (QUI-943). El log usa el id de usuario, nunca
   * el email, y la respuesta al cliente sigue siendo la genérica.
   *
   * @returns `sent` true solo si el proveedor confirmó el envío; si no,
   *   `failureReason` con el motivo apto para auditoría (sin correos ni
   *   credenciales, ver `sanitizeEmailFailureReason`).
   */
  private async deliverPasswordResetEmail(
    user: { id: number; email: string | null; first_name: string },
    token: string,
    flow: 'forgotPassword' | 'forgotPasswordCustomer' | 'sendAccessLink',
    options?: PasswordResetEmailOptions,
  ): Promise<{ sent: boolean; failureReason?: string }> {
    if (!user.email) {
      this.logger.warn(`${flow}: user ${user.id} has no email — reset not sent`);
      return { sent: false, failureReason: 'no_email' };
    }

    try {
      const result = await this.emailService.sendPasswordResetEmail(
        user.email,
        token,
        user.first_name,
        options,
      );

      if (!result?.success) {
        const reason = sanitizeEmailFailureReason(
          'provider_rejected',
          result?.error,
        );
        this.logger.error(
          `${flow}: reset email for user ${user.id} was not sent: ${reason}`,
        );
        return { sent: false, failureReason: reason };
      }
      return { sent: true };
    } catch (error) {
      const reason = sanitizeEmailFailureReason(
        'provider_error',
        error instanceof Error ? error.message : String(error),
      );
      this.logger.error(
        `${flow}: reset email for user ${user.id} failed: ${reason}`,
      );
      return { sent: false, failureReason: reason };
    }
  }

  /**
   * Recuperación de contraseña para clientes de ecommerce (store-scoped).
   * Combina la resolución store-scoped de `loginCustomer` con la generación de
   * token de `forgotPassword`. Anti-enumeración: siempre devuelve el mismo
   * mensaje genérico, sin revelar si la tienda/usuario/rol/asociación falló.
   */
  async forgotPasswordCustomer(
    email: string,
    store_id: number,
  ): Promise<{ message: string }> {
    const genericMessage =
      'Si el email existe, recibirás instrucciones para restablecer tu contraseña';

    // 1. Resolver la tienda (scope multi-tenant ecommerce)
    const store = await this.prismaService.stores.findUnique({
      where: { id: store_id },
    });

    // Anti-enumeración: mismo mensaje genérico si la tienda no existe
    if (!store) {
      return { message: genericMessage };
    }

    // 2. Resolver el usuario dentro de la organización de la tienda,
    // con roles y asociación a la tienda filtrada por store_id
    const user = await this.prismaService.users.findFirst({
      where: {
        email: emailEquals(email),
        organization_id: store.organization_id,
      },
      include: {
        user_roles: {
          include: {
            roles: true,
          },
        },
        store_users: {
          where: { store_id: store.id },
        },
      },
    });

    // 3. Anti-enumeración: mismo mensaje genérico si el usuario no existe
    // o no tiene rol `customer`. NO exigimos que ya esté asociado a esta
    // tienda: un cliente creado en POS/backoffice (state pending_verification)
    // aún no tiene store_users para el ecommerce y debe poder reclamar su
    // cuenta vía recuperación. El scope de organización ya está garantizado
    // por el filtro organization_id de la query anterior.
    const roles = user?.user_roles?.map((ur) => ur.roles?.name) || [];
    const isCustomer = roles.includes('customer');

    if (!user || !isCustomer) {
      return { message: genericMessage };
    }

    // Hotfix post-PR-576 + QUI-1045: clientes inactivos, suspendidos o
    // archivados no reciben token de recuperación. Es decisión del
    // comerciante; el flujo público los trata como inexistentes y NO emite
    // nada que sugiera reactivarlos. El log no lleva el correo.
    if (!canRecoverPassword(user.state)) {
      this.logger.warn(
        `forgotPasswordCustomer: user ${user.id} is ${user.state} — token suppressed`,
      );
      return { message: genericMessage };
    }

    // 4. Nuevo token; los anteriores dejan de servir
    const token = await this.issuePasswordResetToken(user);

    // 5. Resolver URL de reseteo con el hostname del ecommerce de la tienda
    const base = await this.emailBrandingService.getStoreEcommerceUrl(store_id);
    const resetUrl = base
      ? `${base}/reset-password?token=${token}&store_id=${store_id}`
      : `${process.env.FRONTEND_URL || 'http://localhost:4200'}/reset-password?token=${token}&store_id=${store_id}`;

    // 6. Branding de la tienda para personalizar el email
    const branding = await this.emailBrandingService.getStoreBranding(store_id);

    // 7. Enviar email de recuperación (fallos del proveedor quedan en log).
    // Con plantilla de la tienda para «Recuperación de contraseña» que use
    // {{account.reset_url}} sale esa plantilla; si no, el correo de siempre
    // (QUI-1196, D39).
    // QUI-1198: store customer → recorded in the inbox, without the token.
    const template_log = {
      origin: 'notification' as const,
      origin_key: 'account_password_reset',
      customer_id: user.id,
      protected_content: true,
    };
    const templated = await this.customerFlows.send({
      storeId: store_id,
      flow_key: 'account_password_reset',
      recipient: { customer_id: user.id, email: user.email },
      context: {
        customer_id: user.id,
        extra: { account: { reset_url: resetUrl } },
      },
      outbound_log: template_log,
    });
    const delivery: { sent: boolean; failureReason?: string } = templated
      ?.email?.sent
      ? { sent: true }
      : await this.deliverPasswordResetEmail(
          user,
          token,
          'forgotPasswordCustomer',
          {
            resetUrl,
            branding,
            storeName: store.name,
            outbound_log: { store_id, ...template_log },
          },
        );

    // 8. Registrar auditoría de solicitud de recuperación
    await this.auditService.logAuth(
      user.id,
      AuditAction.PASSWORD_RESET,
      {
        method: 'forgot_password_customer_request',
        success: true,
        email_sent: delivery.sent,
        ...(delivery.failureReason && {
          email_failure_reason: delivery.failureReason,
        }),
        organization_id: store.organization_id,
        store_id: store.id,
      },
      undefined, // IP no disponible en este contexto
      undefined, // User-Agent no disponible en este contexto
    );

    // 9. Mensaje genérico (mismo shape que forgotPassword)
    return { message: genericMessage };
  }

  async resetPassword(
    token: string,
    newPassword: string,
  ): Promise<{ message: string }> {
    const resetToken =
      await this.prismaService.password_reset_tokens.findUnique({
        where: { token },
        include: { users: true },
      });

    if (!resetToken) {
      throw new VendixHttpException(ErrorCodes.AUTH_RESET_TOKEN_001);
    }

    if (resetToken.used) {
      throw new VendixHttpException(ErrorCodes.AUTH_RESET_TOKEN_001);
    }

    if (new Date() > resetToken.expires_at) {
      throw new VendixHttpException(ErrorCodes.AUTH_RESET_TOKEN_001);
    }

    // Verificar que el usuario aún existe y puede recuperar su clave.
    // QUI-1045: `pending_verification` también (dueños y empleados que nunca
    // verificaron fijan así su clave).
    if (!resetToken.users || !canRecoverPassword(resetToken.users.state)) {
      throw new VendixHttpException(ErrorCodes.AUTH_FIND_001);
    }
    if (!this.wasSentToCurrentEmail(token, resetToken.users.email)) {
      throw new VendixHttpException(ErrorCodes.AUTH_RESET_TOKEN_001);
    }

    // Validar fortaleza de la nueva contraseña
    if (!this.validatePasswordStrength(newPassword)) {
      throw new BadRequestException(passwordPolicyMessage(newPassword));
    }

    // Verificar que la nueva contraseña no sea igual a la actual
    const isSamePassword = await bcrypt.compare(
      newPassword,
      resetToken.users.password,
    );
    if (isSamePassword) {
      throw new BadRequestException(
        'La nueva contraseña no puede ser igual a la contraseña actual',
      );
    }

    // Hashear nueva contraseña
    const hashedPassword = await bcrypt.hash(newPassword, 12);

    // QUI-1264: abrir el enlace prueba que la persona recibe ese correo, así
    // que al guardar queda verificado y una cuenta pendiente queda activa.
    const email_verified_now = !resetToken.users.email_verified;
    const consumed = await this.consumeResetToken(
      resetToken,
      hashedPassword,
      email_verified_now || resetToken.users.state === 'pending_verification',
    );
    if (!consumed) {
      throw new VendixHttpException(ErrorCodes.AUTH_RESET_TOKEN_001);
    }
    await this.unlockAfterPasswordReset(resetToken.users);

    // Registrar auditoría de reset de contraseña
    await this.auditService.logAuth(
      resetToken.user_id,
      AuditAction.PASSWORD_RESET,
      {
        method: 'password_reset_token',
        success: true,
        token_used: true,
        email_verified_now,
        // QUI-943: visible en la auditoría de la organización del usuario.
        organization_id: resetToken.users.organization_id,
      },
      undefined, // IP no disponible en este contexto
      undefined, // User-Agent no disponible en este contexto
    );

    return { message: 'Contraseña restablecida exitosamente' };
  }

  /**
   * Reset-password flow for ecommerce customers.
   *
   * Differs from `resetPassword` in that it also activates the account
   * when the user was left in `pending_verification` (the typical state
   * for customers created in the POS / backoffice with a temp password).
   * This is what closes the customer-consolidation loop: the customer
   * claims their account by proving control of the email + setting a
   * real password, and from then on they can log in to ecommerce.
   */
  async resetCustomerPassword(
    token: string,
    newPassword: string,
    store_id?: number,
  ): Promise<{ message: string; activated: boolean }> {
    const resetToken =
      await this.prismaService.password_reset_tokens.findUnique({
        where: { token },
        include: { users: true },
      });

    if (!resetToken || resetToken.used || new Date() > resetToken.expires_at) {
      throw new VendixHttpException(ErrorCodes.AUTH_RESET_TOKEN_001);
    }

    if (!resetToken.users) {
      throw new VendixHttpException(ErrorCodes.AUTH_FIND_001);
    }

    if (!this.wasSentToCurrentEmail(token, resetToken.users.email)) {
      throw new VendixHttpException(ErrorCodes.AUTH_RESET_TOKEN_001);
    }

    // Confirm this token was issued via the customer flow — defensive
    // guard so an owner-token can't be reused through this entrypoint.
    const isCustomer = await this.prismaService.user_roles.findFirst({
      where: {
        user_id: resetToken.user_id,
        roles: { name: 'customer' },
      },
    });
    if (!isCustomer) {
      throw new VendixHttpException(ErrorCodes.AUTH_PERM_001);
    }

    if (!this.validatePasswordStrength(newPassword)) {
      throw new BadRequestException(passwordPolicyMessage(newPassword));
    }

    const isSamePassword = await bcrypt.compare(
      newPassword,
      resetToken.users.password,
    );
    if (isSamePassword) {
      throw new BadRequestException(
        'La nueva contraseña no puede ser igual a la contraseña actual',
      );
    }

    const hashedPassword = await bcrypt.hash(newPassword, 12);

    // Hotfix post-PR-576: clientes archivados NO se reactivan vía reset.
    // La rama vieja promovía cualquier state !== 'active' (incluyendo
    // 'archived') a 'active'. Archivar es decisión del comerciante y
    // solo el comerciante la revierte (vía backoffice o el seed manual).
    if (resetToken.users.state === 'archived') {
      // Invalidamos el token para que no se pueda reintentar.
      await this.prismaService.password_reset_tokens.updateMany({
        where: { id: resetToken.id, used: false },
        data: { used: true },
      });
      this.logger.warn(
        `resetCustomerPassword: archived user ${resetToken.users.id} — activation blocked`,
      );
      throw new VendixHttpException(
        ErrorCodes.AUTH_CUSTOMER_ARCHIVED_001,
        'Esta cuenta está archivada. Contacta al comerciante para reactivarla.',
      );
    }

    // QUI-1045: un cliente inactivo o suspendido tampoco se reactiva con el
    // enlace público. Se rechaza como un token inválido y el token muere.
    if (!canRecoverPassword(resetToken.users.state)) {
      await this.prismaService.password_reset_tokens.updateMany({
        where: { id: resetToken.id, used: false },
        data: { used: true },
      });
      this.logger.warn(
        `resetCustomerPassword: user ${resetToken.users.id} is ${resetToken.users.state} — reset rejected`,
      );
      throw new VendixHttpException(ErrorCodes.AUTH_RESET_TOKEN_001);
    }

    // Activate the account if it was left in pending_verification. The
    // email is considered verified because the customer proved control
    // by receiving the reset token in their inbox.
    const wasPending = resetToken.users.state === 'pending_verification';
    const wasUnverified = !resetToken.users.email_verified;

    const consumed = await this.consumeResetToken(
      resetToken,
      hashedPassword,
      wasPending || wasUnverified,
    );
    if (!consumed) {
      throw new VendixHttpException(ErrorCodes.AUTH_RESET_TOKEN_001);
    }
    await this.unlockAfterPasswordReset(resetToken.users);

    // Link the customer to the ecommerce store (idempotent). Activation is
    // already handled by the $transaction above, so we only need the link.
    // Use the base Prisma client because this @Public route has no store
    // context, and validate that the store belongs to the customer's own
    // organization — otherwise a valid token plus a foreign store_id could
    // link the account into another tenant's store (cross-store IDOR).
    if (store_id) {
      const store = await this.prismaService.stores.findUnique({
        where: { id: store_id },
        select: { organization_id: true },
      });
      if (store && store.organization_id === resetToken.users.organization_id) {
        const existingLink = await this.prismaService.store_users.findFirst({
          where: { user_id: resetToken.user_id, store_id },
        });
        if (!existingLink) {
          await this.prismaService.store_users.create({
            data: { user_id: resetToken.user_id, store_id },
          });
        }
      }
    }

    await this.auditService.logAuth(
      resetToken.user_id,
      AuditAction.PASSWORD_RESET,
      {
        method: 'customer_password_reset_token',
        success: true,
        organization_id: resetToken.users.organization_id,
        account_activated: wasPending || wasUnverified,
      },
    );

    return {
      message:
        wasPending || wasUnverified
          ? 'Cuenta activada y contraseña restablecida exitosamente'
          : 'Contraseña restablecida exitosamente',
      activated: wasPending || wasUnverified,
    };
  }

  /**
   * Guarda la contraseña nueva, desbloquea la cuenta y cierra las sesiones.
   *
   * Atomic consume: only mark `used = true` if the row is still unused. If two
   * concurrent requests race, only the first one updates the row — the second
   * sees count = 0 and changes nothing. The account state and email are part
   * of the write condition, so an account suspended (or whose email changed)
   * meanwhile is not touched either.
   *
   * @returns `false` si el enlace ya no servía.
   */
  private async consumeResetToken(
    resetToken: {
      id: number;
      user_id: number;
      users: { email: string | null };
    },
    hashedPassword: string,
    activate: boolean,
  ): Promise<boolean> {
    return this.prismaService.$transaction(async (tx) => {
      const { count } = await tx.password_reset_tokens.updateMany({
        where: {
          id: resetToken.id,
          used: false,
          expires_at: { gt: new Date() },
        },
        data: { used: true },
      });
      if (count === 0) return false;

      const updated = await tx.users.updateMany({
        where: {
          id: resetToken.user_id,
          email: resetToken.users.email,
          state: { in: [...PASSWORD_RECOVERY_USER_STATES] },
        },
        data: {
          password: hashedPassword,
          failed_login_attempts: 0,
          locked_until: null,
          ...(activate
            ? { state: 'active' as const, email_verified: true }
            : {}),
        },
      });
      if (updated.count === 0) return false;

      await tx.refresh_tokens.deleteMany({
        where: { user_id: resetToken.user_id },
      });
      await revokeMcpKeysOfUser(tx, resetToken.user_id);
      return true;
    });
  }

  async changePassword(
    user_id: number,
    current_password: string,
    new_password: string,
  ): Promise<{ message: string }> {
    const user = await this.prismaService.users.findUnique({
      where: { id: user_id },
    });

    if (!user) {
      throw new VendixHttpException(ErrorCodes.AUTH_FIND_001);
    }

    // Verificar contraseña actual
    const isCurrentPasswordValid = await bcrypt.compare(
      current_password,
      user.password,
    );
    if (!isCurrentPasswordValid) {
      throw new VendixHttpException(ErrorCodes.AUTH_PASSWORD_001);
    }

    // Validar fortaleza de la nueva contraseña
    if (!this.validatePasswordStrength(new_password)) {
      throw new VendixHttpException(ErrorCodes.AUTH_VALIDATE_001);
    }

    // Verificar que la nueva contraseña no sea igual a la actual
    const isSamePassword = await bcrypt.compare(new_password, user.password);
    if (isSamePassword) {
      throw new VendixHttpException(ErrorCodes.AUTH_VALIDATE_001);
    }

    // Hashear nueva contraseña
    const hashedPassword = await bcrypt.hash(new_password, 12);

    // Actualizar contraseña
    await this.prismaService.users.update({
      where: { id: user_id },
      data: { password: hashedPassword },
    });

    // Invalidar todas las sesiones activas del usuario (seguridad adicional)
    await this.prismaService.refresh_tokens.deleteMany({
      where: { user_id: user_id },
    });
    await revokeMcpKeysOfUser(this.prismaService, user_id);

    // Registrar auditoría de cambio de contraseña
    await this.auditService.logAuth(
      user_id,
      AuditAction.PASSWORD_CHANGE,
      {
        method: 'current_password_verification',
        success: true,
        sessions_invalidated: true,
      },
      undefined, // IP no disponible en este contexto
      undefined, // User-Agent no disponible en este contexto
    );

    return {
      message:
        'Contraseña cambiada exitosamente. Todas las sesiones han sido invalidadas por seguridad.',
    };
  }

  // Método auxiliar para verificar tokens de cambio de contraseña (para futura implementación)
  async verifyPasswordChangeToken(token: string): Promise<{ message: string }> {
    // Este método puede implementarse más adelante si se decide agregar verificación por email
    throw new BadRequestException('Funcionalidad no implementada aún');
  }

  // ===== FUNCIONES DE SUPER ADMIN =====

  async verifyUserEmailAsSuperAdmin(
    targetUserId: number,
    superAdminId: number,
  ): Promise<{ message: string; user: any }> {
    // Verificar que el super admin tenga permisos
    const superAdmin = await this.prismaService.users.findUnique({
      where: { id: superAdminId },
      include: {
        user_roles: {
          include: {
            roles: true,
          },
        },
      },
    });

    if (!superAdmin) {
      throw new NotFoundException('Super administrador no encontrado');
    }

    // Verificar que sea super admin
    const isSuperAdmin = superAdmin.user_roles.some(
      (ur) => ur.roles?.name === 'super_admin',
    );

    if (!isSuperAdmin) {
      throw new UnauthorizedException(
        'No tienes permisos para realizar esta acción',
      );
    }

    // Buscar el usuario objetivo
    const targetUser = await this.prismaService.users.findUnique({
      where: { id: targetUserId },
    });

    if (!targetUser) {
      throw new NotFoundException('Usuario no encontrado');
    }

    if (targetUser.email_verified) {
      throw new BadRequestException('El email del usuario ya está verificado');
    }

    // Marcar email como verificado
    const updatedUser = await this.prismaService.users.update({
      where: { id: targetUserId },
      data: {
        email_verified: true,
        state: 'active', // Activar usuario si estaba inactivo
        updated_at: new Date(),
      },
    });

    // Invalidar tokens de verificación de email pendientes
    await this.prismaService.email_verification_tokens.updateMany({
      where: { user_id: targetUserId, verified: false },
      data: { verified: true },
    });

    // Registrar auditoría
    await this.auditService.logUpdate(
      superAdminId,
      AuditResource.USERS,
      targetUserId,
      { email_verified: false, state: targetUser.state },
      { email_verified: true, state: 'active' },
      {
        action: 'super_admin_email_verification',
        verified_by: superAdminId,
        verified_by_email: superAdmin.email,
      },
    );

    // Sin credenciales ni contadores de bloqueo en la respuesta
    const userWithoutPassword = omitSensitiveUserFields(updatedUser);

    return {
      message: 'Email verificado exitosamente por super administrador',
      user: userWithoutPassword,
    };
  }

  /**
   * Delega en la política única (`common/validators/password-policy`). La
   * versión anterior no exigía símbolo, así que aceptaba contraseñas que los
   * DTOs de registro rechazaban: dos verdades distintas en el mismo backend.
   */
  private validatePasswordStrength(password: string): boolean {
    return isStrongPassword(password);
  }

  // ===== FUNCIONES DE ORGANIZACIÓN DESPUÉS DEL REGISTRO =====

  async canCreateOrganization(user_id: number): Promise<boolean> {
    const status =
      await this.onboardingService.getUserOnboardingStatus(user_id);
    return status.can_create_organization;
  }

  // ===== FUNCIONES AUXILIARES =====

  private generateSlugFromName(name: string): string {
    return name
      .toLowerCase()
      .replace(/[^a-z0-9 -]/g, '') // Remover caracteres especiales
      .replace(/\s+/g, '-') // Reemplazar espacios con guiones
      .replace(/-+/g, '-') // Remover guiones múltiples
      .trim();
  }

  /**
   * Enlace de restablecimiento: un solo uso, 1 hora, y reemplaza los previos.
   *
   * QUI-1264: el token termina con la huella del correo al que se envía. Como
   * el valor completo debe existir en la base, nadie puede alterarla, y al
   * usarlo se comprueba que el correo de la cuenta sigue siendo ese.
   */
  private async issuePasswordResetToken(user: {
    id: number;
    email: string | null;
  }): Promise<string> {
    await this.prismaService.password_reset_tokens.updateMany({
      where: { user_id: user.id },
      data: { used: true },
    });

    const token = `${this.generateRandomToken()}${bucketHash(user.email ?? '')}`;
    await this.prismaService.password_reset_tokens.create({
      data: {
        user_id: user.id,
        token,
        expires_at: new Date(Date.now() + 60 * 60 * 1000),
      },
    });
    return token;
  }

  /** Un token sin huella (emitido antes de QUI-1264) se acepta hasta que vence. */
  private wasSentToCurrentEmail(token: string, email: string | null): boolean {
    const fingerprint = token.slice(RESET_TOKEN_RANDOM_LENGTH);
    return !fingerprint || fingerprint === bucketHash(email ?? '');
  }

  private generateRandomToken(): string {
    return require('crypto').randomBytes(32).toString('hex');
  }

  private async generateTokens(
    user: any,
    scope: {
      organization_id: number | null;
      store_id?: number | null;
      app_type?:
        | 'VENDIX_LANDING'
        | 'VENDIX_ADMIN'
        | 'ORG_LANDING'
        | 'ORG_ADMIN'
        | 'STORE_LANDING'
        | 'STORE_ADMIN'
        | 'STORE_ECOMMERCE'
        | 'STORE_DELIVERY'
        | 'API_PARTNER_ADMIN';
      /** QUI-1093: device session key, carried as `sid`. */
      session_key?: string | null;
    },
  ): Promise<{
    access_token: string;
    refresh_token: string;
    token_type: string;
    expires_in: number;
  }> {
    // ✅ Resolver app_type para el claim del JWT.
    // Prioridad: scope.app_type explícito → user.user_settings.app_type → default por scope.
    // Default: si hay store_id → STORE_ADMIN; si no → ORG_ADMIN.
    // Esto es CRÍTICO para DomainScopeGuard. Sin este claim, el guard rechaza la request.
    const resolvedAppType =
      scope.app_type ||
      user?.user_settings?.app_type ||
      (scope.store_id ? 'STORE_ADMIN' : 'ORG_ADMIN');

    const payload = {
      sub: user.id,
      organization_id: scope.organization_id,
      store_id: scope.store_id,
      app_type: resolvedAppType,
      ...(scope.session_key ? { sid: scope.session_key } : {}),
    };

    const accessTokenExpiry =
      this.configService.get<string>('JWT_EXPIRES_IN') ||
      TOKEN_DEFAULTS.ACCESS_TOKEN_EXPIRY;

    const refreshTokenExpiry =
      this.configService.get<string>('JWT_REFRESH_EXPIRES_IN') ||
      TOKEN_DEFAULTS.REFRESH_TOKEN_EXPIRY;

    const refreshSecret =
      this.configService.get<string>('JWT_REFRESH_SECRET') ||
      this.configService.get<string>('JWT_SECRET');

    const accessToken = this.jwtService.sign(payload, {
      expiresIn: accessTokenExpiry as any,
    });

    const refreshToken = this.jwtService.sign(payload, {
      secret: refreshSecret as string,
      expiresIn: refreshTokenExpiry as any,
    });

    return {
      access_token: accessToken,
      refresh_token: refreshToken,
      token_type: 'Bearer',
      expires_in: this.parseExpiryToMilliseconds(accessTokenExpiry),
    };
  }
  private async createUserSession(
    user_id: number,
    refresh_token: string,
    client_info?: {
      ip_address?: string;
      user_agent?: string;
    },
    session_scope?: {
      store_id?: number | null;
      app_type?: string | null;
      session_key?: string | null;
    },
    /** QUI-1093: transacción del candado por tienda; el cliente global si no. */
    db: SessionsDb = this.prismaService,
  ) {
    // Obtener duración del refresh token del entorno
    const refreshTokenExpiry =
      this.configService.get<string>('JWT_REFRESH_EXPIRES_IN') ||
      TOKEN_DEFAULTS.REFRESH_TOKEN_EXPIRY;
    const expiryMs = this.parseExpiryToMilliseconds(refreshTokenExpiry);

    // Generar fingerprint del dispositivo
    const device_fingerprint = this.generateDeviceFingerprint(client_info);

    // Hashear el refresh token para almacenamiento seguro (HMAC-SHA256).
    const hashedRefreshToken = hmacSha256(
      refresh_token,
      getRefreshTokenHmacSecret(),
    );

    await db.refresh_tokens.create({
      data: {
        user_id: user_id,
        token: hashedRefreshToken, // Guardar hash en lugar del token en claro
        expires_at: new Date(Date.now() + expiryMs),
        ip_address: client_info?.ip_address || null,
        user_agent: client_info?.user_agent || null,
        device_fingerprint: device_fingerprint,
        last_used: new Date(),
        revoked: false,
        // QUI-1093: tienda/app de la sesión y su llave (`sid` del JWT).
        store_id: session_scope?.store_id ?? null,
        app_type: session_scope?.app_type ?? null,
        session_key: session_scope?.session_key ?? null,
      },
    });
  }

  /**
   * QUI-1264 — compuerta del ingreso, igual para el panel y la tienda en línea.
   *
   * Todo lo que ve quien intenta ingresar depende solo del correo escrito: el
   * conteo, el bloqueo, el mensaje y el tiempo son los mismos exista o no la
   * cuenta. Lo que sí depende de la cuenta (columnas, auditoría y correo) corre
   * fuera de la respuesta.
   */
  private async runGuardedLogin<T>(
    surface: LoginSurface,
    email: string,
    client_info: LoginClientInfo | undefined,
    run: (guard: GuardedLogin) => Promise<T>,
  ): Promise<T> {
    const attempt = await this.loginLockout.begin(surface, email);
    if (!attempt) throw this.loginLockedError();

    const guard: GuardedLogin = {
      attempt,
      account: null,
      store: null,
      panelStore: null,
      passwordMatched: false,
    };
    try {
      const result = await run(guard);
      await this.loginLockout.clear(attempt);
      return result;
    } catch (error) {
      if (!this.isInvalidCredentials(error)) {
        await this.loginLockout.release(attempt);
        throw error;
      }
      if (guard.passwordMatched) {
        // Contraseña correcta en una tienda que no es la suya: mismo mensaje y
        // mismo tiempo, pero no es un intento fallido de contraseña.
        await this.loginLockout.release(attempt);
        await this.loginLockout.settle(attempt);
        throw error;
      }

      const failure = await this.loginLockout.fail(attempt, client_info);
      if (failure) {
        void this.recordFailedLogin(guard, failure, client_info);
      } else {
        // Sin Redis el bloqueo vive en la cuenta y la respuesta es siempre la
        // de credenciales incorrectas, exista o no.
        attempt.degraded = true;
        const counted = await this.countFailureInDatabase(guard, client_info);
        if (counted) void this.recordFailedLogin(guard, counted, client_info);
      }
      await this.loginLockout.settle(attempt);
      throw (failure?.count ?? 0) >= LOGIN_LOCK_MAX_ATTEMPTS
        ? this.loginLockedError()
        : error;
    }
  }

  private loginLockedError(): VendixHttpException {
    return new VendixHttpException(
      ErrorCodes.AUTH_ACCOUNT_LOCKED_001,
      LOGIN_LOCKED_MESSAGE,
    );
  }

  private isInvalidCredentials(error: unknown): boolean {
    return (
      (error instanceof VendixHttpException &&
        error.errorCode === ErrorCodes.AUTH_CREDENTIALS_001.code) ||
      (error instanceof UnauthorizedException &&
        error.message === CUSTOMER_INVALID_CREDENTIALS)
    );
  }

  /** Solo cuando Redis no responde: el bloqueo se lee de la cuenta. */
  private isLockedInDatabase({ attempt, account }: GuardedLogin): boolean {
    return (
      attempt.degraded &&
      !!account?.locked_until &&
      account.locked_until > new Date()
    );
  }

  /**
   * Conteo y bloqueo en la base cuando Redis no responde. `null` si no hay
   * cuenta o ya estaba bloqueada. Solo un intento recibe `justLocked`.
   *
   * El conteo sigue el último `LOGIN_FAILED` de la auditoría, que guarda la
   * cuenta exacta, dónde fue el intento, su número y su hora. `updated_at` no
   * sirve como hora del fallo: es la última edición de la persona.
   */
  private async countFailureInDatabase(
    guard: GuardedLogin,
    client_info?: LoginClientInfo,
  ): Promise<LoginFailure | null> {
    const { account, attempt } = guard;
    if (!account || this.isLockedInDatabase(guard)) return null;
    try {
      return await this.prismaService.$transaction(async (tx) => {
        // Retiene la fila hasta el final: un intento simultáneo espera y ya
        // encuentra registrado este fallo, así que no reinicia de nuevo.
        const row = await tx.users.update({
          where: { id: account.id },
          data: { failed_login_attempts: { increment: 1 } },
          select: { failed_login_attempts: true, locked_until: true },
        });
        const now = Date.now();
        if (row.locked_until && row.locked_until.getTime() > now) return null;

        const last = await tx.audit_logs.findFirst({
          where: {
            user_id: account.id,
            action: AuditAction.LOGIN_FAILED,
            created_at: { gt: new Date(now - LOGIN_COUNT_TTL_MS) },
            metadata: { path: ['surface'], equals: attempt.surface },
          },
          orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
          select: { created_at: true, metadata: true },
        });
        // En cero antes de este intento: un ingreso correcto, un cambio de
        // contraseña o soporte reiniciaron el conteo.
        const restarted = row.failed_login_attempts === 1 || !!row.locked_until;
        const previous =
          last && !restarted
            ? Number((last.metadata as any)?.attempt_number) || 0
            : 0;
        const lockEnd = new Date(
          (last?.created_at?.getTime() ?? 0) + LOGIN_LOCK_MS,
        );
        const wasLocked = previous >= LOGIN_LOCK_MAX_ATTEMPTS;
        if (wasLocked && lockEnd.getTime() > now) {
          // Bloqueo que Redis tenía al caer: ya se avisó. Se mantiene hasta su
          // misma hora, sin otro correo.
          await tx.users.update({
            where: { id: account.id },
            data: { failed_login_attempts: previous, locked_until: lockEnd },
          });
          return null;
        }

        // Un bloqueo o un conteo vencido se reinicia: otra vez hay 5 intentos.
        const count = wasLocked ? 1 : previous + 1;
        const justLocked = count >= LOGIN_LOCK_MAX_ATTEMPTS;
        const lockedUntil = justLocked ? new Date(now + LOGIN_LOCK_MS) : null;
        if (
          count !== row.failed_login_attempts ||
          lockedUntil ||
          row.locked_until
        ) {
          await tx.users.update({
            where: { id: account.id },
            data: { failed_login_attempts: count, locked_until: lockedUntil },
          });
        }
        const { organization_id, store_id, ...metadata } =
          this.failedLoginMetadata(guard, account, count);
        await tx.audit_logs.create({
          data: {
            user_id: account.id,
            action: AuditAction.LOGIN_FAILED,
            resource: AuditResource.AUTH,
            organization_id,
            store_id,
            metadata,
            ip_address: client_info?.ip_address?.slice(0, 45),
            user_agent: client_info?.user_agent,
            created_at: new Date(now),
          },
        });
        return {
          count,
          justLocked,
          lockedUntil,
          attempts: [this.loginLockout.describeAttempt(client_info)],
        };
      });
    } catch (error) {
      this.logFailedLoginEffect(error);
      return null;
    }
  }

  /** Organización y tienda a las que se atribuye el intento. */
  private loginTenant(guard: GuardedLogin, account: LoginAccount) {
    return {
      organization_id: account.organization_id,
      store_id:
        (guard.store ?? guard.panelStore)?.id ??
        account.main_store_id ??
        undefined,
    };
  }

  /** `surface` y `attempt_number` sostienen el conteo cuando falta Redis. */
  private failedLoginMetadata(
    guard: GuardedLogin,
    account: LoginAccount,
    count: number,
  ) {
    return {
      email: account.email,
      reason: 'Invalid credentials',
      surface: guard.attempt.surface,
      attempt_number: count,
      ...this.loginTenant(guard, account),
    };
  }

  /**
   * El bloqueo de la tienda en línea vive en Redis y no llena `locked_until`:
   * en la cuenta solo queda el conteo completo.
   */
  private hadCustomerLock(
    { attempt }: GuardedLogin,
    account: LoginAccount,
  ): boolean {
    return (
      attempt.surface !== 'panel' &&
      !account.locked_until &&
      account.failed_login_attempts >= LOGIN_LOCK_MAX_ATTEMPTS
    );
  }

  /**
   * Efectos de un intento fallido sobre la cuenta. Nunca lanza: corre fuera de
   * la respuesta y un fallo aquí no levanta el bloqueo.
   */
  private async recordFailedLogin(
    guard: GuardedLogin,
    failure: LoginFailure,
    client_info?: LoginClientInfo,
  ): Promise<void> {
    try {
      const account =
        guard.account ??
        (failure.justLocked && guard.attempt.surface === 'panel'
          ? await this.findPanelAccountToNotify(guard.attempt.email)
          : null);
      if (!account) return;

      const tenant = this.loginTenant(guard, account);
      const ip = client_info?.ip_address;
      const user_agent = client_info?.user_agent;
      const expired = account.locked_until
        ? account.locked_until <= new Date()
        : failure.count === 1 && this.hadCustomerLock(guard, account);

      // Un fallo al guardar el registro no puede dejar sin aviso ni auditoría
      // un bloqueo que ya ocurrió.
      await this.saveFailedLogin(guard, account, failure, expired).catch(
        (error) => this.logFailedLoginEffect(error),
      );
      if (expired) await this.auditUnlock(account, 'lock_expired', client_info);
      // Sin Redis ya quedó registrado junto con el conteo.
      if (!guard.attempt.degraded) {
        await this.auditService.logAuth(
          account.id,
          AuditAction.LOGIN_FAILED,
          this.failedLoginMetadata(guard, account, failure.count),
          ip,
          user_agent,
        );
      }
      if (!failure.justLocked) return;

      await this.auditService.logAuth(
        account.id,
        AuditAction.ACCOUNT_LOCKED,
        {
          reason: 'Too many failed login attempts',
          failed_attempts: failure.count,
          locked_until: failure.lockedUntil,
          ...tenant,
        },
        ip,
        user_agent,
      );
      await this.notifyAccountLocked(account, guard, failure, tenant);
    } catch (error) {
      this.logFailedLoginEffect(error);
    }
  }

  private logFailedLoginEffect(error: unknown): void {
    this.logger.error(
      `Failed login side effects not completed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  private async saveFailedLogin(
    guard: GuardedLogin,
    account: LoginAccount,
    failure: LoginFailure,
    expired: boolean,
  ): Promise<void> {
    if (!guard.attempt.degraded) {
      // En la tienda en línea el bloqueo es solo del ingreso y vive en Redis;
      // `locked_until` refleja el del panel.
      const locks = failure.justLocked && guard.attempt.surface === 'panel';
      await this.prismaService.users.update({
        where: { id: account.id },
        data: {
          failed_login_attempts: failure.count,
          ...(locks
            ? { locked_until: failure.lockedUntil }
            : expired
              ? { locked_until: null }
              : {}),
        },
      });
    }
    await this.logLoginAttempt(account.id, false);
  }

  /**
   * El correo tiene cuenta en el panel pero el ingreso no la resolvió (varias
   * organizaciones sin elegir una): se avisa a la de uso más reciente.
   */
  private async findPanelAccountToNotify(
    email: string,
  ): Promise<LoginAccount | null> {
    return this.prismaService.users.findFirst({
      where: {
        email: emailEquals(normalizeEmail(email)),
        state: { in: [...PASSWORD_RECOVERY_USER_STATES] },
        user_roles: { some: { roles: { name: { not: 'customer' } } } },
      },
      orderBy: { last_login: { sort: 'desc', nulls: 'last' } },
    });
  }

  /** Correo del bloqueo, con un enlace de restablecimiento de un solo uso. */
  private async notifyAccountLocked(
    account: LoginAccount,
    { store, panelStore }: GuardedLogin,
    failure: LoginFailure,
    tenant: { organization_id: number; store_id?: number },
  ): Promise<void> {
    if (!canRecoverPassword(account.state)) {
      this.logger.warn(
        `Account locked: user ${account.id} is ${account.state} — email suppressed`,
      );
      return;
    }

    let sent = false;
    let failureReason: string | undefined = account.email
      ? undefined
      : 'no_email';
    if (account.email) {
      try {
        const token = await this.issuePasswordResetToken(account);
        const [names, place, branding, ecommerceUrl] = await Promise.all([
          this.emailBrandingService.getNames(
            tenant.organization_id,
            tenant.store_id,
          ),
          tenant.store_id
            ? this.prismaService.stores.findUnique({
                where: { id: tenant.store_id },
                select: { timezone: true },
              })
            : null,
          // Los clientes ven la marca de su tienda; el panel, la de Vendix.
          store ? this.emailBrandingService.getStoreBranding(store.id) : null,
          store
            ? this.emailBrandingService.getStoreEcommerceUrl(store.id)
            : null,
        ]);
        const frontend = process.env.FRONTEND_URL || 'http://localhost:4200';
        // La tienda solo se nombra si el intento fue en ella.
        const storeName = (store ?? panelStore)?.name;
        // En memoria y en este servidor: la IP no sale a ningún servicio. La
        // base se lee de forma asíncrona, una sola vez.
        const attemptsWithLocation = await Promise.all(
          failure.attempts.map(async (attempt) => ({
            ...attempt,
            location: await this.geoIp.describe(attempt.ip),
          })),
        );
        const locationAvailable = await this.geoIp.isAvailable();
        const email = accountLockedEmail({
          firstName: account.first_name,
          placeLabel: storeName
            ? `la tienda ${storeName}`
            : names.organizationName
              ? `la organización ${names.organizationName}`
              : 'Vendix',
          brandName: store?.name ?? 'Vendix',
          branding: branding ?? undefined,
          resetUrl: store
            ? `${ecommerceUrl || frontend}/reset-password?token=${token}&store_id=${store.id}`
            : `${frontend}/auth/reset-owner-password?token=${token}`,
          lockedUntil: failure.lockedUntil!,
          timezone: resolveTimezoneCascade(place?.timezone),
          attemptCount: failure.count,
          attempts: attemptsWithLocation,
          locationSource: locationAvailable ? GEOIP_ATTRIBUTION : null,
        });
        const result = await this.emailService.sendEmail(
          account.email,
          email.subject,
          email.html,
          email.text,
          undefined,
          store
            ? {
                outbound_log: {
                  store_id: store.id,
                  origin: 'notification',
                  origin_key: 'account_locked',
                  customer_id: account.id,
                  protected_content: true,
                },
              }
            : undefined,
        );
        sent = !!result?.success;
        if (!sent) {
          failureReason = sanitizeEmailFailureReason(
            'provider_rejected',
            result?.error,
          );
        }
      } catch (error) {
        failureReason = sanitizeEmailFailureReason(
          'provider_error',
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    if (!sent) {
      this.logger.error(
        `Account locked email for user ${account.id} was not sent: ${failureReason}`,
      );
    }
    await this.auditService.logAuth(
      account.id,
      AuditAction.PASSWORD_RESET,
      {
        method: 'account_locked_email',
        success: sent,
        email_sent: sent,
        ...(failureReason && { email_failure_reason: failureReason }),
        ...tenant,
      },
    );
  }

  /** Ingreso correcto: limpia el conteo de la cuenta y audita el desbloqueo. */
  private async resetFailedLogins(
    account: LoginAccount,
    guard: GuardedLogin,
    client_info?: LoginClientInfo,
  ): Promise<void> {
    if (!account.failed_login_attempts && !account.locked_until) return;
    await this.prismaService.users.update({
      where: { id: account.id },
      data: { failed_login_attempts: 0, locked_until: null },
    });
    if (account.locked_until || this.hadCustomerLock(guard, account)) {
      // Con Redis, la compuerta solo deja pasar si el bloqueo ya terminó.
      const expired = account.locked_until
        ? account.locked_until <= new Date()
        : !guard.attempt.degraded;
      await this.auditUnlock(
        account,
        expired ? 'lock_expired' : 'login',
        client_info,
      );
    }
  }

  private async auditUnlock(
    account: Pick<LoginAccount, 'id' | 'organization_id' | 'main_store_id'>,
    method: 'password_reset' | 'lock_expired' | 'login',
    client_info?: LoginClientInfo,
  ): Promise<void> {
    await this.auditService.logAuth(
      account.id,
      AuditAction.ACCOUNT_UNLOCKED,
      {
        method,
        organization_id: account.organization_id,
        store_id: account.main_store_id ?? undefined,
      },
      client_info?.ip_address,
      client_info?.user_agent,
    );
  }

  /** Tras restablecer la contraseña se puede ingresar de inmediato. */
  private async unlockAfterPasswordReset(account: LoginAccount): Promise<void> {
    const wasLocked = await this.loginLockout.clearAccount(account);
    if (
      wasLocked ||
      (account.locked_until && account.locked_until > new Date())
    ) {
      await this.auditUnlock(account, 'password_reset');
    }
  }

  private async logLoginAttempt(
    user_id: number | null,
    successful: boolean,
    email?: string,
  ) {
    // Obtener el email del usuario si no se proporciona
    let emailToLog = email;
    if (!emailToLog && user_id) {
      const user = await this.prismaService.users.findUnique({
        where: { id: user_id },
        select: { email: true },
      });
      emailToLog = user?.email || '';
    }

    // Determinar store_id requerido por el modelo login_attempts
    let store_id_to_log: number | null = null;
    if (user_id) {
      // Buscar relación store_users
      const su = await this.prismaService.store_users.findFirst({
        where: { user_id: user_id },
      });
      if (su) store_id_to_log = su.store_id;

      // Si no hay store_users, intentar obtener una tienda de la organización del usuario
      if (!store_id_to_log) {
        const user = await this.prismaService.users.findUnique({
          where: { id: user_id },
        });
        if (user) {
          const store = await this.prismaService.stores.findFirst({
            where: { organization_id: user.organization_id },
          });
          if (store) store_id_to_log = store.id;
        }
      }
    }

    // Fallback: si no encontramos ninguna tienda, usar null (se manejará en el schema)
    if (!store_id_to_log) {
      store_id_to_log = null; // No hay store disponible
    }

    // Solo crear el login attempt si tenemos un store_id válido
    if (store_id_to_log) {
      await this.prismaService.login_attempts.create({
        data: {
          email: emailToLog ? normalizeEmail(emailToLog) : '',
          store_id: store_id_to_log,
          success: successful,
          ip_address: '', // Se puede obtener del request en el controller
          user_agent: '', // Se puede obtener del request en el controller
          failure_reason: successful ? null : 'Invalid credentials',
        },
      });
    }
  }

  /**
   * Carga cruda del usuario con TODAS sus asignaciones de rol.
   *
   * QUI-72: intencionalmente SIN dimensión de tienda — no participa en la
   * resolución de sesión (no la consume ningún guard ni el JwtStrategy) y no
   * recibe contexto de tienda. Si algún día se usa para autorizar, debe pasar
   * por `buildActiveUserRolesWhere`.
   */
  async validateUser(user_id: number) {
    const user = await this.prismaService.users.findUnique({
      where: { id: user_id },
      include: {
        user_roles: {
          include: {
            roles: {
              include: {
                role_permissions: {
                  include: {
                    permissions: true,
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!user) {
      return null;
    }

    const { password, ...userWithoutPassword } = user;
    return userWithoutPassword;
  }

  /**
   * @param activeStoreId tienda activa del token (`req.user.store_id`).
   *        `/auth/me` alimenta el gating de UI del frontend, así que debe
   *        devolver los roles vigentes en esa tienda (QUI-72).
   */
  async getCurrentUser(user_id: number, activeStoreId?: number | null) {
    const [user, userRoles] = await Promise.all([
      this.prismaService.users.findUnique({
        where: { id: user_id },
        include: {
          organizations: {
            include: {
              organization_settings: true,
              domain_settings: {
                where: {
                  is_primary: true,
                  status: 'active',
                },
              },
            },
          },
        },
      }),
      this.prismaService.user_roles.findMany({
        where: buildActiveUserRolesWhere(user_id, activeStoreId),
        include: { roles: { select: { name: true } } },
      }),
    ]);

    if (!user) {
      return null;
    }

    const userWithoutPassword = omitSensitiveUserFields(user);
    const roles = userRoles.map((ur) => ur.roles?.name).filter(Boolean);

    return signUserAvatar(this.s3Service, {
      ...userWithoutPassword,
      roles,
    });
  }

  /**
   * Dispositivos con sesión abierta de la propia persona («Mi perfil ›
   * Seguridad»). `session_key` es la llave de la sesión que pregunta.
   */
  async getUserSessions(user_id: number, session_key?: string | null) {
    const sessions = await this.prismaService.refresh_tokens.findMany({
      where: {
        user_id: user_id,
        revoked: false,
        expires_at: { gt: new Date() },
      },
      orderBy: { last_used: 'desc' },
      select: {
        id: true,
        device_fingerprint: true,
        ip_address: true,
        user_agent: true,
        last_used: true,
        created_at: true,
        session_key: true,
      },
    });

    // Parsear información del dispositivo para cada sesión
    return sessions.map((session) => ({
      id: session.id,
      device: this.parseDeviceInfo(session.user_agent || ''),
      deviceName: describeDevice(session.user_agent),
      ipAddress: session.ip_address,
      lastUsed: session.last_used,
      created_at: session.created_at,
      isCurrentSession: !!session_key && session.session_key === session_key,
    }));
  }

  async revokeUserSession(user_id: number, session_id: number) {
    // Verificar que la sesión pertenece al usuario
    const session = await this.prismaService.refresh_tokens.findFirst({
      where: {
        id: session_id,
        user_id: user_id,
        revoked: false,
      },
    });

    if (!session) {
      throw new NotFoundException(
        'Sesión no encontrada o no pertenece al usuario',
      );
    }

    // Con motivo, el dispositivo cerrado sale en su siguiente petición en vez
    // de seguir adentro hasta que venza su token (QUI-1228).
    await this.prismaService.refresh_tokens.update({
      where: { id: session_id },
      data: {
        revoked: true,
        revoked_at: new Date(),
        revoked_reason: SESSION_CLOSED_FROM_SECURITY_REASON,
      },
    });

    // Registrar auditoría
    await this.auditService.log({
      userId: user_id,
      action: AuditAction.UPDATE,
      resource: AuditResource.USERS,
      resourceId: user_id,
      oldValues: { session_active: true },
      newValues: { session_active: false },
      metadata: {
        session_id: session_id,
        action: 'revoke_session',
      },
      ipAddress: session.ip_address || undefined,
      userAgent: session.user_agent || undefined,
    });

    return {
      message: 'Sesión revocada exitosamente',
      data: { session_revoked: session_id },
    };
  }

  // Método auxiliar para convertir duraciones JWT a segundos
  private parseExpiryToSeconds(expiry: string): number {
    const match = expiry.match(/^(\d+)([smhd])$/);
    if (!match) {
      return 900; // Default: 15 minutos
    }

    const value = parseInt(match[1]);
    const unit = match[2];

    switch (unit) {
      case 's':
        return value;
      case 'm':
        return value * 60;
      case 'h':
        return value * 60 * 60;
      case 'd':
        return value * 24 * 60 * 60;
      default:
        return 900; // Default: 15 minutos
    }
  }

  // Método auxiliar para convertir duraciones JWT a milisegundos
  private parseExpiryToMilliseconds(expiry: string): number {
    const match = expiry.match(/^(\d+)([smhd])$/);
    if (!match) {
      return 7 * 24 * 60 * 60 * 1000; // Default: 7 días
    }

    const value = parseInt(match[1]);
    const unit = match[2];

    switch (unit) {
      case 's':
        return value * 1000;
      case 'm':
        return value * 60 * 1000;
      case 'h':
        return value * 60 * 60 * 1000;
      case 'd':
        return value * 24 * 60 * 60 * 1000;
      default:
        return 7 * 24 * 60 * 60 * 1000; // Default: 7 días
    }
  }

  // 🔒 VALIDACIONES DE SEGURIDAD PARA REFRESH TOKEN
  private async validateRefreshTokenSecurity(
    tokenRecord: any,
    client_info?: { ip_address?: string; user_agent?: string },
  ): Promise<void> {
    // Si no hay información del cliente, permitir (compatibilidad con versiones anteriores)
    if (!client_info) {
      return;
    }

    const config = {
      strictIpCheck:
        this.configService.get<boolean>('STRICT_IP_CHECK') || false,
      strictDeviceCheck:
        this.configService.get<boolean>('STRICT_DEVICE_CHECK') || true,
      allowCrossDevice:
        this.configService.get<boolean>('ALLOW_CROSS_DEVICE_REFRESH') || false,
    };

    // 🔍 VERIFICAR IP ADDRESS
    if (tokenRecord.ip_address && client_info.ip_address) {
      if (tokenRecord.ip_address !== client_info.ip_address) {
        if (config.strictIpCheck) {
          throw new UnauthorizedException(
            'Token usage from different IP address detected',
          );
        }
      }
    }

    // 🔍 VERIFICAR DEVICE FINGERPRINT (Más importante que IP)
    if (tokenRecord.device_fingerprint && client_info.user_agent) {
      const current_fingerprint = this.generateDeviceFingerprint(client_info);

      if (tokenRecord.device_fingerprint !== current_fingerprint) {
        if (config.strictDeviceCheck && !config.allowCrossDevice) {
          // Revocar el token sospechoso
          await this.prismaService.refresh_tokens.update({
            where: { id: tokenRecord.id },
            data: {
              revoked: true,
              revoked_at: new Date(),
            },
          });

          throw new UnauthorizedException(
            '🛡️ Token usage from different device detected. For security, please log in again.',
          );
        }
      }
    }

    // 🔍 VERIFICAR FRECUENCIA DE USO
    if (tokenRecord.last_used) {
      const timeSinceLastUse =
        Date.now() - new Date(tokenRecord.last_used).getTime();
      const minTimeBetweenRefresh =
        (this.configService.get<number>('MAX_REFRESH_FREQUENCY') || 30) * 1000;

      if (timeSinceLastUse < minTimeBetweenRefresh) {
        throw new UnauthorizedException(
          'Token refresh rate exceeded. Please wait before trying again.',
        );
      }
    }

    // 🔍 VERIFICAR SI EL TOKEN FUE REVOCADO
    if (tokenRecord.revoked) {
      throw new UnauthorizedException('Refresh token has been revoked');
    }

    // ✅ Log exitoso para monitoreo
  }

  // Extraer navegador principal del User Agent
  private extractBrowserFromUserAgent(userAgent: string): string {
    if (!userAgent) return 'unknown';

    if (userAgent.includes('Chrome')) return 'Chrome';
    if (userAgent.includes('Firefox')) return 'Firefox';
    if (userAgent.includes('Safari') && !userAgent.includes('Chrome'))
      return 'Safari';
    if (userAgent.includes('Edge')) return 'Edge';
    if (userAgent.includes('Opera')) return 'Opera';

    return 'other';
  }

  // Generar fingerprint único del dispositivo
  private generateDeviceFingerprint(client_info?: {
    ip_address?: string;
    user_agent?: string;
  }): string {
    if (!client_info) {
      return 'unknown-device';
    }

    // Extraer información básica del User Agent
    const browser = this.extractBrowserFromUserAgent(
      client_info.user_agent || '',
    );
    const os = this.extractOSFromUserAgent(client_info.user_agent || '');

    // Crear fingerprint básico (sin ser invasivo)
    const fingerprint = `${browser}-${os}-${client_info.ip_address?.split('.')[0] || 'unknown'}`;

    // Hash para ofuscar información sensible
    const crypto = require('crypto');
    return crypto
      .createHash('sha256')
      .update(fingerprint)
      .digest('hex')
      .substring(0, 32);
  }

  // Extraer sistema operativo del User Agent
  private extractOSFromUserAgent(userAgent: string): string {
    if (!userAgent) return 'unknown';

    if (userAgent.includes('Windows NT 10.0')) return 'Windows10';
    if (userAgent.includes('Windows NT')) return 'Windows';
    if (userAgent.includes('Mac OS X')) return 'macOS';
    if (userAgent.includes('Linux')) return 'Linux';
    if (userAgent.includes('Android')) return 'Android';
    if (userAgent.includes('iPhone') || userAgent.includes('iPad'))
      return 'iOS';

    return 'other';
  }

  // Generar username único basado en email (≤ 50 caracteres, ver username.util)
  private async generateUniqueUsername(email: string): Promise<string> {
    return generateUniqueUsername(
      email.split('@')[0],
      async (username) =>
        !!(await this.prismaService.users.findFirst({ where: { username } })),
    );
  }

  private generateTemporaryPassword(): string {
    // Generar una contraseña temporal segura
    const chars =
      'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!@#$%^&*';
    let password = '';
    for (let i = 0; i < 12; i++) {
      password += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return password;
  }

  // Parsear información del dispositivo desde User Agent
  private parseDeviceInfo(userAgent: string) {
    if (!userAgent) {
      return {
        browser: 'Unknown',
        os: 'Unknown',
        type: 'Unknown',
      };
    }

    const browser = this.extractBrowserFromUserAgent(userAgent);
    const os = this.extractOSFromUserAgent(userAgent);
    const type = this.detectDeviceType(userAgent);

    return {
      browser,
      os,
      type,
    };
  }

  // Detectar tipo de dispositivo
  private detectDeviceType(userAgent: string): string {
    if (
      userAgent.includes('Mobile') ||
      userAgent.includes('Android') ||
      userAgent.includes('iPhone')
    ) {
      return 'Mobile';
    }
    if (userAgent.includes('Tablet') || userAgent.includes('iPad')) {
      return 'Tablet';
    }
    return 'Desktop';
  }

  /**
   * QUI-72 — Gemelo EN MEMORIA de `buildActiveUserRolesWhere`.
   *
   * Los flujos de login/refresh ya traen `user_roles` completo en el mismo
   * fetch (optimización deliberada para no pegarle dos veces a la BD), pero la
   * respuesta debe exponer SÓLO los roles vigentes en la tienda activa. Filtrar
   * en memoria evita el segundo query sin romper el contrato.
   *
   * `store_id` NULL = asignación org-wide → siempre aplica.
   * `store_id` = tienda activa → aplica sólo ahí.
   * Sin tienda activa → sólo org-wide (fail-closed, nunca "todas").
   *
   * DEBE mantenerse equivalente a `buildActiveUserRolesWhere`
   * (`@common/utils/role-scope.util`). Si esa función cambia, ésta también.
   */
  private filterUserRolesForActiveStore<T extends { store_id?: number | null }>(
    userRoles: T[],
    activeStoreId?: number | null,
  ): T[] {
    if (activeStoreId == null) {
      return userRoles.filter((ur) => ur.store_id == null);
    }
    return userRoles.filter(
      (ur) => ur.store_id == null || ur.store_id === activeStoreId,
    );
  }

  // Método auxiliar para obtener permisos de roles
  private getPermissionsFromRoles(userRoles: any[]): string[] {
    const permissions = new Set<string>();

    for (const userRole of userRoles) {
      if (userRole.roles?.role_permissions) {
        for (const rolePermission of userRole.roles.role_permissions) {
          if (rolePermission.permissions?.name) {
            permissions.add(rolePermission.permissions.name);
          }
        }
      }
    }

    return Array.from(permissions);
  }

  // ===== MÉTODOS DE CAMBIO DE ENTORNO =====

  async switchEnvironment(
    userId: number,
    targetEnvironment: 'STORE_ADMIN' | 'ORG_ADMIN',
    storeSlug?: string,
  ) {
    // Validar que el usuario exista
    const user = await this.prismaService.users.findUnique({
      where: { id: userId },
      include: {
        user_roles: {
          include: {
            roles: {
              include: {
                role_permissions: {
                  include: {
                    permissions: true,
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!user) {
      throw new UnauthorizedException('Usuario no encontrado');
    }

    // Validar el entorno objetivo
    if (targetEnvironment === 'STORE_ADMIN' && !storeSlug) {
      throw new BadRequestException(
        'Se requiere el slug de la tienda para cambiar a STORE_ADMIN',
      );
    }

    // Verificar que el usuario tenga los roles necesarios.
    // QUI-72: esta lectura es deliberadamente ORG-WIDE — es la puerta de
    // "¿puede este usuario entrar al entorno X en alguna parte?", previa a
    // conocer la tienda. Los roles/permisos EFECTIVOS de la sesión se
    // recalculan más abajo, ya con `store_id` resuelto.
    const userRoles = user.user_roles
      .map((ur) => ur.roles?.name)
      .filter(Boolean);

    let store_id: number | null = null;
    let store: any = null; // Declarar en scope más amplio para usarlo más adelante
    if (targetEnvironment === 'STORE_ADMIN') {
      const hasStoreRole =
        userRoles.includes('store_admin') ||
        userRoles.includes('owner') ||
        userRoles.includes('manager');

      if (!hasStoreRole) {
        throw new UnauthorizedException(
          'No tienes permisos para acceder al entorno de tienda',
        );
      }

      // Verificar que la tienda exista y el usuario tenga acceso
      store = await this.prismaService.stores.findFirst({
        where: {
          slug: storeSlug,
          organization_id: user.organization_id,
        },
        include: {
          organizations: {
            include: {
              domain_settings: {
                where: {
                  is_primary: true,
                  status: 'active',
                },
              },
            },
          },
          domain_settings: STORE_AUTH_DOMAINS_INCLUDE,
        },
      });

      if (!store) {
        throw new NotFoundException('Tienda no encontrada');
      }

      // Verificar que el usuario pertenezca a la organización de la tienda
      const hasAccess =
        userRoles.includes('super_admin') || userRoles.includes('owner');

      if (!hasAccess) {
        throw new UnauthorizedException('No tienes acceso a esta tienda');
      }

      store_id = store.id;
    }

    if (targetEnvironment === 'ORG_ADMIN') {
      const hasOrgRole =
        userRoles.includes('org_admin') ||
        userRoles.includes('owner') ||
        userRoles.includes('super_admin');

      if (!hasOrgRole) {
        throw new UnauthorizedException(
          'No tienes permisos para acceder al entorno de organización',
        );
      }
    }

    // Generar tokens con el MISMO formato que el JwtStrategy espera
    // Usar el MISMO formato que generateTokens para consistencia total
    let organization_id: number;
    let activeStore: any = null;
    let organizations: any = null;

    if (store_id) {
      // Switch a STORE_ADMIN: usar la org del store seleccionado
      // Ya tenemos el store con todas las relaciones del query anterior
      activeStore = store; // Ya incluye domain_settings
      organizations = store.organizations; // Ya incluye domain_settings
      organization_id = store.organization_id;
    } else {
      // Switch a ORG_ADMIN: volver a la org original del usuario
      // Necesitamos obtener la organización con sus domain_settings
      const org = await this.prismaService.organizations.findUnique({
        where: { id: user.organization_id },
        include: {
          domain_settings: {
            where: {
              is_primary: true,
              status: 'active',
            },
          },
        },
      });
      organizations = org;
      organization_id = user.organization_id;
    }

    const payload = {
      sub: user.id,
      organization_id: organization_id, // ✅ snake_case como en generateTokens
      store_id: store_id, // ✅ snake_case como en generateTokens
    };

    const accessToken = this.jwtService.sign(payload, {
      expiresIn:
        this.configService.get('JWT_EXPIRES_IN') ||
        TOKEN_DEFAULTS.ACCESS_TOKEN_EXPIRY,
    });

    const refreshToken = this.jwtService.sign(payload, {
      expiresIn:
        this.configService.get('JWT_REFRESH_EXPIRES_IN') ||
        TOKEN_DEFAULTS.REFRESH_TOKEN_EXPIRY,
    });

    const tokens = {
      accessToken,
      refreshToken,
    };

    // Obtener permisos y roles actualizados.
    // QUI-72: ya conocemos la tienda destino (`store_id`); la sesión resultante
    // sólo puede llevar las asignaciones vigentes en ella (+ las org-wide).
    const effective_user_roles = this.filterUserRolesForActiveStore(
      user.user_roles as any[],
      store_id,
    );
    const permissions = this.getPermissionsFromRoles(effective_user_roles);
    const roles = effective_user_roles
      .map((ur: any) => ur.roles?.name)
      .filter(Boolean);

    // Registrar el cambio de entorno en auditoría
    await this.auditService.log({
      userId: userId,
      action: AuditAction.UPDATE,
      resource: AuditResource.USERS,
      metadata: {
        action: 'environment_switch',
        targetEnvironment,
        storeSlug: storeSlug || null,
      },
    });

    // Construir el usuario completo con la misma estructura que el login
    const userWithEnvironment = {
      ...omitSensitiveUserFields(user),
      user_roles: effective_user_roles, // QUI-72: scopeado a la tienda destino
      store: activeStore, // Store con domain_settings incluido
      organizations: organizations, // Organization con domain_settings incluido
    };

    return {
      user: userWithEnvironment,
      tokens,
      permissions,
      roles,
      updatedEnvironment: targetEnvironment,
    };
  }

  async loginCustomer(
    loginCustomerDto: any,
    client_info?: { ip_address?: string; user_agent?: string },
  ) {
    // Buscar la tienda
    const store = await this.prismaService.stores.findUnique({
      where: { id: loginCustomerDto.store_id },
    });

    if (!store) {
      throw new BadRequestException('Tienda no encontrada');
    }

    return this.runGuardedLogin(
      `customer:${store.organization_id}`,
      loginCustomerDto.email,
      client_info,
      (guard) => {
        guard.store = store;
        return this.performCustomerLogin(
          loginCustomerDto,
          store,
          client_info,
          guard,
        );
      },
    );
  }

  private async performCustomerLogin(
    loginCustomerDto: any,
    store: { id: number; organization_id: number },
    client_info: LoginClientInfo | undefined,
    guard: GuardedLogin,
  ) {
    const { email, password } = loginCustomerDto;

    // Buscar usuario
    const user = await this.prismaService.users.findFirst({
      where: {
        email: emailEquals(email),
        organization_id: store.organization_id,
      },
      include: {
        user_roles: {
          include: {
            roles: true,
          },
        },
        user_settings: true,
        organizations: {
          include: {
            domain_settings: {
              where: {
                is_primary: true,
                status: 'active',
              },
            },
          },
        },
        store_users: {
          where: { store_id: store.id },
        },
      },
    });

    if (!user) {
      await this.loginLockout.compareWithoutAccount(password);
      throw new UnauthorizedException(CUSTOMER_INVALID_CREDENTIALS);
    }
    // Una cuenta que no es de cliente no se bloquea ni recibe correo por
    // intentos hechos en la tienda en línea.
    if (user.user_roles?.some((ur) => ur.roles?.name === 'customer')) {
      guard.account = user;
    }

    // Validar contraseña
    guard.passwordMatched =
      (await bcrypt.compare(password, user.password)) &&
      !this.isLockedInDatabase(guard);
    if (!guard.passwordMatched) {
      throw new UnauthorizedException(CUSTOMER_INVALID_CREDENTIALS);
    }

    // Validar que el usuario no esté inactivo, suspendido o archivado (QUI-1045)
    if (isSessionBlockedState(user.state)) {
      await this.logLoginAttempt(user.id, false);
      throw new UnauthorizedException('Cuenta suspendida o archivada');
    }

    // Validar que sea un cliente
    const roles = user.user_roles?.map((ur) => ur.roles?.name) || [];
    if (!roles.includes('customer')) {
      throw new UnauthorizedException('Acceso restringido a clientes');
    }

    // Validar que esté asociado a esta tienda
    if (user.store_users.length === 0) {
      throw new UnauthorizedException('No tienes acceso a esta tienda');
    }

    await this.resetFailedLogins(user, guard, client_info);

    // Generar tokens — customer login siempre es STORE_ECOMMERCE
    const tokens = await this.generateTokens(user, {
      organization_id: store.organization_id,
      store_id: store.id,
      app_type: 'STORE_ECOMMERCE',
    });

    await this.createUserSession(user.id, tokens.refresh_token, {
      ip_address: client_info?.ip_address || '127.0.0.1',
      user_agent: client_info?.user_agent || 'Customer-Device',
    });

    await this.logLoginAttempt(user.id, true);

    // Hidratar permisos planos para el frontend (gating de UI vía hasPermission()).
    // El include de loginCustomer no trae role_permissions, por eso refetcheamos.
    // QUI-72: el token de customer siempre nace acotado a `store.id`, así que
    // los permisos se resuelven contra esa tienda (+ asignaciones org-wide).
    const userRolesWithPermissions =
      await this.prismaService.user_roles.findMany({
        where: buildActiveUserRolesWhere(user.id, store.id),
        include: {
          roles: {
            include: {
              role_permissions: {
                include: { permissions: true },
              },
            },
          },
        },
      });
    const permissions = this.getPermissionsFromRoles(userRolesWithPermissions);

    return {
      user: omitSensitiveUserFields(user),
      user_settings: user.user_settings,
      permissions,
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      token_type: 'Bearer',
      expires_in: tokens.expires_in,
      roles,
      updatedEnvironment: 'STORE_ECOMMERCE',
    };
  }
}
