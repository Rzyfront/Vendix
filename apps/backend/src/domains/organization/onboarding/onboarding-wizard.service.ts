import {
  Injectable,
  Logger,
  BadRequestException,
  ConflictException,
  Optional,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  STORE_SETTINGS_UPDATED_EVENT,
  type StoreSettingsUpdatedEvent,
} from '@common/constants/store-settings-events';
import { Prisma, domain_settings } from '@prisma/client';
import { ensureDefaultStoreHomeApp } from '../../store/apps/store-home/store-home-default';
import { OrganizationPrismaService } from '../../../prisma/services/organization-prisma.service';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { EmailService } from '../../../email/email.service';
import { SetupUserWizardDto } from './dto/setup-user-wizard.dto';
import { SetupOrganizationWizardDto } from './dto/setup-organization-wizard.dto';
import { SetupStoreWizardDto } from './dto/setup-store-wizard.dto';
import { SetupAppConfigWizardDto } from './dto/setup-app-config-wizard.dto';
import { SelectAppTypeDto } from './dto/select-app-type.dto';
import { SetupApiPartnerWizardDto } from './dto/setup-api-partner-wizard.dto';
import { hashTermsText } from '../../store/subscriptions/services/subscription-terms.service';
import { normalizeNit } from '@common/utils/nit.util';
import { VendixHttpException, ErrorCodes } from '@common/errors';
import {
  buildTenantFiscalColumns,
  mergeFiscalData,
} from '@common/helpers/organization-fiscal-columns.helper';
import { DomainConfigService } from '@common/config/domain.config';
import { DefaultPanelUIService } from '../../../common/services/default-panel-ui.service';
import { StaffProvisioningService } from '../../../common/services/staff-provisioning.service';
import { UserRoleAssignmentService } from '@common/services/user-role-assignment.service';
import {
  DomainGeneratorHelper,
  DomainContext,
} from '../../../common/helpers/domain-generator.helper';
import { BrandingGeneratorHelper } from '../../../common/helpers/branding-generator.helper';
import { getDefaultStoreSettings } from '../../store/settings/defaults/default-store-settings';
import { suggestHomePanelSettings } from '../../../common/access/home-panels';
import { StoreBootstrapHelper } from '@common/helpers/store-bootstrap.helper';
import { SubscriptionTrialService } from '../../store/subscriptions/services/subscription-trial.service';
import { OrgLocationsService } from '../inventory/locations/org-locations.service';
import { SettingsService } from '../../store/settings/settings.service';
import { SettingsService as OrgSettingsService } from '../settings/settings.service';
import { BASE_SYSTEM_PAYMENT_METHOD_NAMES } from './base-payment-methods.const';
import {
  PLATFORM_PERMISSION_PREFIX,
  SUPERADMIN_PERMISSION_PREFIX,
} from '../../../common/constants/platform-permissions.constant';
import { omitSensitiveUserFields } from '@common/utils/safe-user-select.util';
import {
  normalizeFiscalStatusBlock,
  type FiscalStatusBlock,
} from '@common/interfaces/fiscal-status.interface';

/**
 * Destino del panel de aliado tras el onboarding. La ruta real la define F-C
 * (app del aliado); mientras tanto es solo una constante.
 */
export const API_PARTNER_PANEL_REDIRECT = '/partner';

interface WizardValidation {
  isValid: boolean;
  missingSteps: string[];
}

@Injectable()
export class OnboardingWizardService {
  private readonly logger = new Logger(OnboardingWizardService.name);

  /**
   * Filtro que deja fuera el dominio core de la plataforma (`vendix_core` /
   * `VENDIX_LANDING`). El wizard solo administra dominios de organización,
   * tienda y e-commerce; el core lo gestiona únicamente el superadmin.
   */
  static readonly NOT_CORE_DOMAIN = {
    domain_type: { not: 'vendix_core' as const },
    app_type: { not: 'VENDIX_LANDING' as const },
  };

  static isCoreDomain(domain: {
    domain_type?: string | null;
    app_type?: string | null;
  }): boolean {
    return (
      domain.domain_type === 'vendix_core' ||
      domain.app_type === 'VENDIX_LANDING'
    );
  }

  constructor(
    private readonly prismaService: OrganizationPrismaService,
    private readonly globalPrisma: GlobalPrismaService,
    private readonly emailService: EmailService,
    private readonly defaultPanelUIService: DefaultPanelUIService,
    private readonly domainGeneratorHelper: DomainGeneratorHelper,
    private readonly brandingGeneratorHelper: BrandingGeneratorHelper,
    private readonly storeBootstrapHelper: StoreBootstrapHelper,
    private readonly subscriptionTrialService: SubscriptionTrialService,
    private readonly orgLocationsService: OrgLocationsService,
    private readonly settingsService: SettingsService,
    private readonly orgSettingsService: OrgSettingsService,
    private readonly staffProvisioning: StaffProvisioningService,
    private readonly userRoleAssignment: UserRoleAssignmentService,
    @Optional() private readonly eventEmitter?: EventEmitter2,
  ) {}

  /**
   * Get wizard status for a user
   */
  async getWizardStatus(userId: number) {
    const user = await this.prismaService.users.findUnique({
      where: { id: userId },
      include: {
        organizations: {
          include: {
            addresses: true,
            stores: {
              include: {
                addresses: true,
              },
            },
            domain_settings: true,
          },
        },
        addresses: true,
        user_settings: true,
      },
    });

    if (!user) {
      throw new BadRequestException('User not found');
    }

    const userConfig = user.user_settings?.config;

    return {
      user_id: userId,
      email_verified: user.email_verified,
      onboarding_completed: user.organizations?.onboarding || false,
      has_user_data: !!(user.first_name && user.last_name),
      has_user_address: user.addresses && user.addresses.length > 0,
      has_organization: !!user.organizations,
      has_organization_address:
        user.organizations?.addresses &&
        user.organizations.addresses.length > 0,
      has_store:
        user.organizations?.stores && user.organizations.stores.length > 0,
      has_store_address:
        user.organizations?.stores?.[0]?.addresses &&
        user.organizations.stores[0].addresses.length > 0,
      has_app_config:
        user.organizations?.domain_settings &&
        user.organizations.domain_settings.length > 0,
      step_app_config_completed: !!userConfig?.step_app_config_completed,
      onboarding_data: userConfig?.onboarding_data || null,
      current_step: this.determineCurrentStep(user),
      user_settings: user.user_settings,
    };
  }

  /**
   * Check email verification status
   */
  async checkEmailVerification(userId: number) {
    const user = await this.prismaService.users.findUnique({
      where: { id: userId },
      select: { email_verified: true, state: true, email: true },
    });

    if (!user) {
      throw new BadRequestException('User not found');
    }

    return {
      verified: user.email_verified || false,
      state: user.state || 'pending',
      email: user.email,
    };
  }

  /**
   * Select application type for the user
   * Also sets the organization's account_type based on selection
   */
  async selectAppType(userId: number, selectAppTypeDto: SelectAppTypeDto) {
    const user = await this.prismaService.users.findUnique({
      where: { id: userId },
      include: { user_settings: true },
    });

    if (!user) {
      throw new BadRequestException('User not found');
    }

    await this.assertNotPlatformOrganization(user.organization_id);

    // Map app_type to organization account_type
    const accountType =
      selectAppTypeDto.app_type === 'ORG_ADMIN'
        ? 'MULTI_STORE_ORG'
        : 'SINGLE_STORE';
    const operatingScope =
      selectAppTypeDto.app_type === 'ORG_ADMIN' ? 'ORGANIZATION' : 'STORE';
    const fiscalScope =
      selectAppTypeDto.app_type === 'ORG_ADMIN'
        ? (selectAppTypeDto.fiscal_scope ?? 'ORGANIZATION')
        : 'STORE';

    if (operatingScope === 'STORE' && fiscalScope === 'ORGANIZATION') {
      throw new BadRequestException(
        'Invalid scope combination: STORE operation cannot use consolidated fiscal scope.',
      );
    }

    // Check if already selected the same type
    const userConfig = user.user_settings?.config;
    if (
      userConfig?.selected_app_type === selectAppTypeDto.app_type &&
      (userConfig?.selected_fiscal_scope ?? fiscalScope) === fiscalScope
    ) {
      return {
        success: true,
        app_type: selectAppTypeDto.app_type,
        account_type: accountType,
        operating_scope: operatingScope,
        fiscal_scope: fiscalScope,
        message: 'Application type already selected',
        already_completed: true,
      };
    }

    // Update organization's account_type if user has an organization
    if (user.organization_id) {
      const organization = await this.prismaService.organizations.findUnique({
        where: { id: user.organization_id },
        select: {
          account_type: true,
          operating_scope: true,
          fiscal_scope: true,
          onboarding: true,
        },
      });

      // The "manual review" downgrade guard only applies to organizations that
      // ALREADY finished onboarding (they may hold committed fiscal/operational
      // data). While still onboarding (`onboarding=false`) the user is choosing
      // their path for the first time and may freely switch — including going
      // back in the welcome step to re-pick — so scope changes are allowed and
      // `selectAppType` is the single source of truth for the final scope.
      const onboardingComplete = organization?.onboarding === true;

      if (
        organization &&
        onboardingComplete &&
        selectAppTypeDto.app_type !== 'ORG_ADMIN' &&
        (organization.account_type === 'MULTI_STORE_ORG' ||
          organization.operating_scope === 'ORGANIZATION')
      ) {
        throw new BadRequestException(
          'Changing from consolidated organization to single-store operation requires manual review.',
        );
      }

      await this.prismaService.organizations.update({
        where: { id: user.organization_id },
        data: {
          account_type: accountType,
          operating_scope: operatingScope as any,
          fiscal_scope: fiscalScope as any,
          updated_at: new Date(),
        },
      });

      // Auto-provision central warehouse when the org becomes ORGANIZATION-scoped.
      // Idempotent: safe to call repeatedly; reactivates a previously
      // deactivated central if one exists.
      if (operatingScope === 'ORGANIZATION') {
        try {
          await this.orgLocationsService.ensureCentralWarehouse(
            user.organization_id,
          );
        } catch (err: any) {
          this.logger.warn(
            `selectAppType: ensureCentralWarehouse failed for org=${user.organization_id}: ${err?.message ?? err}`,
          );
        }
      }
    }

    // Update or create user_settings with selected app type
    const config = {
      selected_app_type: selectAppTypeDto.app_type,
      selected_fiscal_scope: fiscalScope,
      selected_business_model:
        selectAppTypeDto.app_type === 'STORE_ADMIN'
          ? 'SINGLE_STORE'
          : fiscalScope === 'ORGANIZATION'
            ? 'ORG_CONSOLIDATED'
            : 'ORG_FISCAL_SEPARATED',
      selection_notes: selectAppTypeDto.notes || '',
      selected_at: new Date().toISOString(),
    };

    if (user.user_settings) {
      const existingConfig = user.user_settings.config || {};

      await this.prismaService.user_settings.update({
        where: { user_id: userId },
        data: {
          app_type: selectAppTypeDto.app_type,
          config: {
            ...existingConfig,
            ...config,
          },
          updated_at: new Date(),
        },
      });
    } else {
      await this.prismaService.user_settings.create({
        data: {
          user_id: userId,
          app_type: selectAppTypeDto.app_type,
          config: config as any,
        },
      });
    }

    return {
      success: true,
      app_type: selectAppTypeDto.app_type,
      account_type: accountType,
      operating_scope: operatingScope,
      fiscal_scope: fiscalScope,
      message: 'Application type selected successfully',
    };
  }

  /**
   * Setup user with address
   */
  async setupUser(userId: number, setupUserDto: SetupUserWizardDto) {
    const user = await this.prismaService.users.findUnique({
      where: { id: userId },
      include: { addresses: { where: { type: 'home' } } },
    });

    if (!user) throw new BadRequestException('User not found');

    const isSameUserData =
      user.first_name === setupUserDto.first_name &&
      user.last_name === setupUserDto.last_name &&
      user.phone === setupUserDto.phone;

    const existingAddress = user.addresses?.[0];
    const isSameAddress =
      !setupUserDto.address_line1 ||
      (existingAddress &&
        existingAddress.address_line1 === setupUserDto.address_line1 &&
        existingAddress.city === setupUserDto.city &&
        existingAddress.postal_code === setupUserDto.postal_code);

    if (isSameUserData && isSameAddress) {
      return { ...omitSensitiveUserFields(user), already_completed: true };
    }

    // Update user data
    const updatedUser = await this.prismaService.users.update({
      where: { id: userId },
      data: {
        first_name: setupUserDto.first_name,
        last_name: setupUserDto.last_name,
        phone: setupUserDto.phone,
        updated_at: new Date(),
      },
    });

    // Create or update user address if provided
    if (setupUserDto.address_line1) {
      const existingAddress = await this.prismaService.addresses.findFirst({
        where: {
          user_id: userId,
          type: 'home',
        },
      });

      if (existingAddress) {
        await this.prismaService.addresses.update({
          where: { id: existingAddress.id },
          data: {
            address_line1: setupUserDto.address_line1,
            address_line2: setupUserDto.address_line2,
            city: setupUserDto.city,
            state_province: setupUserDto.state_province,
            postal_code: setupUserDto.postal_code,
            country_code: setupUserDto.country_code || 'MX',
            is_primary: true,
            updated_at: new Date(),
          },
        });
      } else {
        await this.prismaService.addresses.create({
          data: {
            user_id: userId,
            address_line1: setupUserDto.address_line1,
            address_line2: setupUserDto.address_line2,
            city: setupUserDto.city,
            state_province: setupUserDto.state_province,
            postal_code: setupUserDto.postal_code,
            country_code: setupUserDto.country_code || 'MX',
            type: 'home',
            is_primary: true,
          },
        });
      }
    }

    return omitSensitiveUserFields(updatedUser);
  }

  /**
   * Setup organization with address
   */
  async setupOrganization(
    userId: number,
    setupOrgDto: SetupOrganizationWizardDto,
  ) {
    const user = await this.prismaService.users.findUnique({
      where: { id: userId },
      select: { organization_id: true },
    });

    if (!user?.organization_id) {
      throw new BadRequestException('User has no organization');
    }

    await this.assertNotPlatformOrganization(user.organization_id);

    const organization = await this.prismaService.organizations.findUnique({
      where: { id: user.organization_id },
      include: { addresses: { where: { type: 'billing' } } },
    });

    // Scope is locked by `selectAppType` (the single source of truth). This
    // endpoint belongs exclusively to the ORGANIZATION flow; a SINGLE_STORE /
    // STORE-scoped account must never reach it. Reject instead of silently
    // flipping the org to consolidated mode.
    if (organization && organization.operating_scope !== 'ORGANIZATION') {
      throw new BadRequestException(
        'setupOrganization is only available for organization-scoped accounts. Select the organization path first.',
      );
    }

    if (organization) {
      const isSameOrgData =
        organization.name === setupOrgDto.name &&
        organization.tax_id === setupOrgDto.tax_id &&
        organization.email === setupOrgDto.email;

      const existingAddress = organization.addresses?.[0];
      const isSameAddress =
        !setupOrgDto.address_line1 ||
        (existingAddress &&
          existingAddress.address_line1 === setupOrgDto.address_line1 &&
          existingAddress.city === setupOrgDto.city);

      if (isSameOrgData && isSameAddress) {
        return { ...organization, already_completed: true };
      }
    }

    // Check if tax_id is already in use by another organization
    if (setupOrgDto.tax_id) {
      const existingOrgWithTaxId =
        await this.prismaService.organizations.findFirst({
          where: {
            tax_id: setupOrgDto.tax_id,
            id: { not: user.organization_id }, // Exclude current organization
          },
        });

      if (existingOrgWithTaxId) {
        throw new ConflictException(
          `El identificador fiscal (tax_id) '${setupOrgDto.tax_id}' ya está en uso por otra organización. Por favor verifica el RFC o utiliza uno diferente.`,
        );
      }
    }

    // Update organization
    // Note: This step is only for ORG_ADMIN flow, so ensure account_type is MULTI_STORE_ORG
    //
    // `tax_id` en la columna `organizations.tax_id` YA NO se escribe desde este
    // campo del DTO. La identidad fiscal pasa por `fiscal_data` y el proyector
    // único (`buildTenantFiscalColumns`); permitir que `setupOrgDto.tax_id` se
    // escriba como origen producía dos verdades cuando el RUT scanner llenaba
    // `fiscal_data` después: el NIT en la columna podía quedar rancio y el del
    // JSON correcto, explicando exactamente el estado defectuoso que se encontró
    // en producción (organizations.tax_id = '900123456-7', un par NIT+DV
    // imposible).
    //
    // Precedencia (ver §"Approach Chosen" del plan):
    //   - Si el DTO trae `fiscal_data` → ese es el origen, `tax_id` del DTO se
    //     ignora. La columna sale del proyector.
    //   - Si solo trae `tax_id` → sembramos `fiscal_data.nit = tax_id` para que
    //     pase por el mismo camino del proyector. La columna nunca se asigna
    //     directa desde el DTO.
    let updatedOrg;
    try {
      updatedOrg = await this.prismaService.organizations.update({
        where: { id: user.organization_id },
        data: {
          name: setupOrgDto.name,
          description: setupOrgDto.description,
          email: setupOrgDto.email,
          phone: setupOrgDto.phone,
          website: setupOrgDto.website,
          // account_type / operating_scope are intentionally NOT written here.
          // `selectAppType` is the single source of truth for scope and already
          // locked it to MULTI_STORE_ORG / ORGANIZATION before this step (the
          // guard above enforces it). Re-writing them here created a second,
          // fragile source of truth that could silently override the user's
          // choice — removed.
          updated_at: new Date(),
        },
      });

      // Auto-provision central warehouse for the ORGANIZATION-scoped org.
      // Idempotent: a previous wizard step (selectAppType) may already have
      // created/reactivated it.
      try {
        await this.orgLocationsService.ensureCentralWarehouse(
          user.organization_id,
        );
      } catch (err: any) {
        this.logger.warn(
          `setupOrganization: ensureCentralWarehouse failed for org=${user.organization_id}: ${err?.message ?? err}`,
        );
      }
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        // Handle unique constraint violations
        if (error.code === 'P2002') {
          const target = (error.meta?.target as string[]) || [];
          if (target.includes('tax_id')) {
            throw new ConflictException(
              `El identificador fiscal (tax_id) '${setupOrgDto.tax_id}' ya está en uso. Por favor utiliza un RFC diferente o verifica la información.`,
            );
          }
          if (target.includes('slug')) {
            throw new ConflictException(
              `El slug de la organización ya está en uso. Por favor intenta con un nombre diferente.`,
            );
          }
          throw new ConflictException(
            `Ya existe una organización con alguno de estos datos únicos. Por favor verifica la información proporcionada.`,
          );
        }
      }
      throw error;
    }

    // Create or update organization address if provided
    if (setupOrgDto.address_line1) {
      const existingAddress = await this.prismaService.addresses.findFirst({
        where: {
          organization_id: user.organization_id,
          type: 'billing',
        },
      });

      if (existingAddress) {
        await this.prismaService.addresses.update({
          where: { id: existingAddress.id },
          data: {
            address_line1: setupOrgDto.address_line1,
            address_line2: setupOrgDto.address_line2,
            city: setupOrgDto.city,
            state_province: setupOrgDto.state_province,
            postal_code: setupOrgDto.postal_code,
            // Colombia por defecto: esta es la dirección FISCAL de la
            // organización y de acá sale el país que declara la factura
            // electrónica. El `'MX'` heredado dejaba a una empresa colombiana
            // que no enviara el país con un domicilio en México, y la DIAN
            // exige el literal «CO» en el emisor (FAJ16).
            country_code: setupOrgDto.country_code || 'CO',
            is_primary: true,
            updated_at: new Date(),
          },
        });
      } else {
        await this.prismaService.addresses.create({
          data: {
            organization_id: user.organization_id,
            address_line1: setupOrgDto.address_line1,
            address_line2: setupOrgDto.address_line2,
            city: setupOrgDto.city,
            state_province: setupOrgDto.state_province,
            postal_code: setupOrgDto.postal_code,
            // Ver la nota del `update` de arriba: la dirección `billing` de la
            // organización es la que viaja a la factura electrónica, así que su
            // país por defecto es Colombia, no México.
            country_code: setupOrgDto.country_code || 'CO',
            type: 'billing',
            is_primary: true,
          },
        });
      }
    }

    // OPTIONAL fiscal_data — consolidated ORG flow ⇒ persist at ORGANIZATION
    // scope (no store_id). Failures here must NOT leave the org half-set, so we
    // surface a clear error after the org/address writes have already committed
    // (they are independent statements, not a single tx, mirroring the existing
    // flow which already commits org + address separately).
    //
    // Si el DTO solo trae `tax_id` (sin `fiscal_data`), sembramos
    // `fiscal_data = { nit: tax_id }` para que la identidad pase por el
    // proyector único y la columna salga derivada, no de una asignación
    // directa. Esta es la única ruta por la que el `tax_id` del DTO llega a la
    // columna, y va siempre a través del proyector.
    const seededFiscalData = this.seedFiscalDataFromTaxId(setupOrgDto);
    const effectiveFiscalData = setupOrgDto.fiscal_data
      ? (setupOrgDto.fiscal_data as Record<string, unknown>)
      : seededFiscalData;

    if (effectiveFiscalData) {
      try {
        await this.persistWizardFiscalData(
          user.organization_id,
          effectiveFiscalData,
        );
      } catch (err: any) {
        this.logger.error(
          `setupOrganization: persistWizardFiscalData failed for org=${user.organization_id}: ${err?.message ?? err}`,
        );
        throw new BadRequestException(
          'La organización se guardó, pero no se pudo registrar la información fiscal opcional. Inténtalo de nuevo desde la configuración fiscal.',
        );
      }
    }

    return updatedOrg;
  }

  /**
   * Si el DTO trae `tax_id` pero no trae `fiscal_data`, devuelve un `fiscal_data`
   * mínimo `{ nit: tax_id }` para que la identidad pase por el proyector único.
   * Si trae ambos o ninguno, devuelve `undefined` — el caller ya sabe qué hacer.
   *
   * Esta es la única forma en que `tax_id` del DTO llega a la columna
   * `organizations.tax_id` durante el wizard: siempre vía `fiscal_data.nit`
   * y el `buildTenantFiscalColumns`, nunca vía asignación directa. Eso cierra
   * el defecto del estado rancio en producción.
   */
  private seedFiscalDataFromTaxId(
    dto: SetupOrganizationWizardDto,
  ): Record<string, unknown> | undefined {
    if (dto.fiscal_data) return undefined;
    if (!dto.tax_id) return undefined;
    return { nit: dto.tax_id };
  }

  /**
   * Create a domain for a store
   * Generates hostname: {slug}-store.vendix.com
   */
  private async createStoreDomainInternal(
    storeId: number,
    storeSlug: string,
  ): Promise<void> {
    // Get all existing hostnames to check for uniqueness
    const existingDomains = await this.prismaService.domain_settings.findMany({
      select: { hostname: true },
    });
    const existingHostnames: Set<string> = new Set(
      existingDomains.map((d) => d.hostname as string),
    );

    // Generate unique hostname for store
    const hostname = this.domainGeneratorHelper.generateUnique(
      storeSlug,
      DomainContext.STORE,
      existingHostnames,
    );

    // Ensure only one active domain of this type
    await this.prismaService.domain_settings.updateMany({
      where: {
        store_id: storeId,
        domain_type: 'store',
        status: 'active',
      },
      data: {
        status: 'disabled',
        is_primary: false,
        updated_at: new Date(),
      },
    });

    // Create domain settings for the store
    await this.prismaService.domain_settings.create({
      data: {
        hostname,
        store_id: storeId,
        // app_type EXPLÍCITO: dominio `-store` → STORE_HOME. Sin esto caería
        // en el default VENDIX_LANDING del schema (reservado a dominios core).
        app_type: this.domainGeneratorHelper.appTypeForContext(
          DomainContext.STORE,
        ),
        domain_type: 'store',
        is_primary: true,
        ownership: 'vendix_subdomain',
        status: 'active',
        ssl_status: 'none',
        config: {},
        created_at: new Date(),
        updated_at: new Date(),
      },
    });
  }

  /**
   * Sincroniza el mirror JSON store_settings.settings.general (currency +
   * industries) con lo que trae el wizard, para RE-ENTRADAS del wizard.
   *
   * store_settings se accede vía baseClient (getter NO-scoped en
   * OrganizationPrismaService), por lo que `.update({ where: { store_id } })`
   * es scope-safe (store_id es @unique y no se envuelve en AND). Idempotente:
   * corre en AMBAS ramas (nombre igual y nombre cambiado). Sólo escribe si el
   * DTO trae currency o industries (industries !== undefined preserva la
   * semántica "campo ausente ⇒ no tocar").
   */
  private async syncStoreSettingsGeneralMirror(
    storeId: number,
    setupStoreDto: SetupStoreWizardDto,
  ): Promise<void> {
    if (!setupStoreDto.currency && setupStoreDto.industries === undefined) {
      return;
    }
    const storeSettings = await this.prismaService.store_settings.findUnique({
      where: { store_id: storeId },
    });
    if (!storeSettings) {
      return;
    }
    const settings = storeSettings.settings as any;
    settings.general = settings.general || {};
    if (setupStoreDto.currency) {
      settings.general.currency = setupStoreDto.currency;
    }
    if (setupStoreDto.industries !== undefined) {
      settings.general.industries = setupStoreDto.industries;
    }
    await this.prismaService.store_settings.update({
      where: { store_id: storeId },
      data: { settings, updated_at: new Date() },
    });
    this.eventEmitter?.emit(STORE_SETTINGS_UPDATED_EVENT, { store_id: storeId });
  }

  /**
   * Setup store with address
   *
   * Atomic flow for the FIRST store of an organization (onboarding wizard):
   *   1. stores + optional addresses + inventory_locations (via StoreBootstrapHelper)
   *   2. store_settings with wizard-provided currency/timezone
   *   3. auto-trial bootstrap (one-shot per organization)
   *
   * If any step fails the whole transaction rolls back — no orphan stores,
   * no stores with default_location_id = NULL, no half-consumed trials.
   *
   * NOTE: Store domain is NOT created here because we need branding info
   * (colors, app_type) which is provided later in setupAppConfig.
   */
  async setupStore(userId: number, setupStoreDto: SetupStoreWizardDto) {
    const user = await this.prismaService.users.findUnique({
      where: { id: userId },
      select: { organization_id: true },
    });

    if (!user?.organization_id) {
      throw new BadRequestException('User has no organization');
    }

    const organization_id = user.organization_id;

    await this.assertNotPlatformOrganization(organization_id);

    // Check if store already exists for this organization
    const existingStore = await this.prismaService.stores.findFirst({
      where: { organization_id },
      include: { addresses: { where: { type: 'store_physical' } } },
    });

    if (existingStore) {
      const isSameStoreData = existingStore.name === setupStoreDto.name;
      // You might want more strict check here, but name is the main one in DTO

      if (isSameStoreData) {
        // Store already created in a previous wizard step — do NOT re-trigger
        // trial bootstrap (it was already attempted when this store was first
        // created, and trial is one-shot per organization anyway).
        //
        // BUG B: aunque el nombre no cambie, una RE-ENTRADA al wizard puede
        // traer un cambio de industrias. Antes se hacía un early-return sin
        // tocar ni la columna stores.industries ni el mirror JSON, así que el
        // cambio se perdía. Sincronizamos AMBOS (columna + mirror) igual que la
        // rama de "nombre cambiado", respetando la semántica: sólo se escribe si
        // el DTO trae `industries` (undefined ⇒ no tocar).
        if (setupStoreDto.industries !== undefined) {
          await this.prismaService.stores.update({
            where: { id: existingStore.id },
            data: {
              industries: setupStoreDto.industries,
              updated_at: new Date(),
            },
          });
        }
        await this.syncStoreSettingsGeneralMirror(
          existingStore.id,
          setupStoreDto,
        );
        // CD7: garantiza el vínculo owner↔tienda también en RE-ENTRADAS del
        //      wizard (la tienda ya existía). Fuera de la tx atómica de creación
        //      ⇒ usamos el cliente global sin scope como `tx`. Idempotente, así
        //      que re-ejecutarlo es seguro. `roleName` omitido (mismo motivo que
        //      en la creación).
        await this.staffProvisioning.provisionStaffMembership(
          this.globalPrisma.withoutScope(),
          {
            userId,
            storeId: existingStore.id,
            organizationId: organization_id,
            setAppType: false,
            setMainStore: true,
          },
        );
        return {
          ...existingStore,
          ...(setupStoreDto.industries !== undefined && {
            industries: setupStoreDto.industries,
          }),
          already_completed: true,
        };
      }

      // If name changed, update it. Trial is NOT re-triggered: the store
      // already existed, so any trial that was going to be created has
      // already been handled in the first creation path.
      // `industries` is only written when the DTO actually carried a value —
      // the DTO's `@ArrayMinSize(1)` makes a 400 explicit, so an absent
      // field here means "don't touch the column" and a present array means
      // "sync it". This mirrors the same-shape pattern used by `store_type`.
      const updatedStore = await this.prismaService.stores.update({
        where: { id: existingStore.id },
        data: {
          name: setupStoreDto.name,
          store_type: setupStoreDto.store_type || 'physical',
          ...(setupStoreDto.industries !== undefined && {
            industries: setupStoreDto.industries,
          }),
          updated_at: new Date(),
        },
      });

      // Mirror wizard-provided currency + industries into store_settings.general
      // so the JSON mirror (read by MenuFilterService and the settings UI) stays
      // in sync with the stores.industries column updated above. Without the
      // industries mirror the store kept showing only the default 'retail'.
      // Factorizado en syncStoreSettingsGeneralMirror para compartirlo con la
      // rama isSameStoreData (BUG B).
      await this.syncStoreSettingsGeneralMirror(existingStore.id, setupStoreDto);

      // CD7: mismo vínculo owner↔tienda en la rama "nombre cambiado". Fuera de
      //      tx (cliente global sin scope como `tx`). Idempotente. `roleName`
      //      omitido a propósito (el owner ya trae su rol desde el registro).
      await this.staffProvisioning.provisionStaffMembership(
        this.globalPrisma.withoutScope(),
        {
          userId,
          storeId: existingStore.id,
          organizationId: organization_id,
          setAppType: false,
          setMainStore: true,
        },
      );

      return { ...updatedStore, updated: true };
    }

    // Generate unique slug from name (resolved BEFORE the transaction so a
    // slug collision pre-empts opening tx work — the helper still validates
    // uniqueness via P2002 inside the tx as a safety net).
    const slug = await this.generateUniqueStoreSlug(
      setupStoreDto.name,
      organization_id,
    );

    // Compose default store_settings with wizard-provided currency/timezone
    // up-front so the JSON value is ready to insert inside the transaction.
    const defaultSettings = getDefaultStoreSettings();
    if (setupStoreDto.currency) {
      defaultSettings.general.currency = setupStoreDto.currency;
    }
    if (setupStoreDto.timezone) {
      defaultSettings.general.timezone = setupStoreDto.timezone;
    }
    // Mirror the wizard-picked industries into the settings JSON so it matches
    // the stores.industries column written by createStoreWithDefaultLocation.
    // MenuFilterService and the general-settings UI read this mirror (not the
    // column), so skipping it left the store showing only the default 'retail'.
    if (setupStoreDto.industries) {
      defaultSettings.general.industries = setupStoreDto.industries;
    }
    // QUI-967 — a new store opens on the panel suggested for its industries
    // (a hotel on the rack, a salon on the agenda…). Existing stores never
    // get the key and keep the "Resumen".
    defaultSettings.home_panel = suggestHomePanelSettings(
      defaultSettings.general.industries,
    );

    // Atomic store bootstrap (matches the pattern used by StoresService.create
    // in the organization domain). All writes commit together or roll back
    // together — including the trial subscription and has_consumed_trial flip.
    const storeId: number = await (this.prismaService as any).$transaction(
      async (tx: Prisma.TransactionClient) => {
        // 1) store + optional addresses + inventory_locations (atomic).
        //    The helper guarantees default_location_id is wired on the store.
        //    `industries` carries the wizard-picked industry list; the
        //    backend's `['retail']` fallback keeps existing tenants unchanged
        //    when the DTO is silent (DTO enforces non-empty when present).
        const { store } =
          await this.storeBootstrapHelper.createStoreWithDefaultLocation(
            {
              organization_id,
              store_data: {
                name: setupStoreDto.name,
                slug,
                store_type: (setupStoreDto.store_type as any) || 'physical',
                timezone: setupStoreDto.timezone || 'America/Mexico_City',
                industries: (setupStoreDto.industries as any) ?? ['retail'],
              },
              address_data: setupStoreDto.address_line1
                ? {
                    address_line1: setupStoreDto.address_line1,
                    address_line2: setupStoreDto.address_line2 ?? null,
                    city: setupStoreDto.city ?? '',
                    state_province: setupStoreDto.state_province ?? null,
                    postal_code: setupStoreDto.postal_code ?? null,
                    // Esta es la dirección del EMISOR de la factura electrónica.
                    // La DIAN exige el literal `CO` en el domicilio fiscal del
                    // emisor (FAJ16 lanza), así que el `'MX'` heredado dejaba a
                    // una tienda colombiana sin poder emitir.
                    country_code: setupStoreDto.country_code || 'CO',
                    type: 'store_physical',
                    is_primary: true,
                  }
                : undefined,
            },
            tx,
          );

        // 1.5) Vincula al OWNER a su PRIMERA tienda (CD7). Sin esto el wizard
        //      deja al owner sin `store_users` ni `main_store_id`. Corre DENTRO
        //      de la tx para que el vínculo commitee atómicamente con la tienda.
        //      OMITIMOS `roleName` a propósito: el owner ya tiene su rol 'owner'
        //      desde el registro, y un `roles.findUnique` fallido lanzaría
        //      AUTH_ROLE_001 haciendo rollback de la creación de la PRIMERA
        //      tienda. `setAppType:false` para no pelear con setupAppConfig/
        //      selectAppType (dueños del app_type). `setMainStore:true` porque
        //      es su única tienda (CD3).
        await this.staffProvisioning.provisionStaffMembership(tx, {
          userId,
          storeId: store.id,
          organizationId: organization_id,
          setAppType: false,
          setMainStore: true,
        });

        // 2) store_settings — currency/timezone come from wizard input.
        //    Use upsert in case a previous partial run left a row behind.
        await tx.store_settings.upsert({
          where: { store_id: store.id },
          create: { store_id: store.id, settings: defaultSettings as any },
          update: {
            settings: defaultSettings as any,
            updated_at: new Date(),
          },
        });

        // 3) auto-trial bootstrap (one-shot per organization). Runs INSIDE
        //    this tx so the FOR UPDATE lock on organizations and the
        //    has_consumed_trial flip commit atomically with the store.
        //    Returns null silently if the org already consumed its trial
        //    or no default plan is configured — store creation continues.
        await this.subscriptionTrialService.createTrialForStore(
          store.id,
          organization_id,
          tx,
        );

        this.logger.log(
          `onboarding setupStore: created store ${store.id} (slug=${store.slug}) for org ${organization_id}`,
        );

        return store.id;
      },
    );

    // Idempotent safety net: guarantees a store_settings row exists with the
    // current default schema version stamped. Cheap upsert with `update: {}`.
    try {
      await this.settingsService.ensureDefaults(storeId);
    } catch (err: any) {
      this.logger.warn(
        `setupStore: ensureDefaults failed for store=${storeId}: ${err?.message ?? err}`,
      );
    }

    // OPTIONAL fiscal_data — STORE flow ⇒ persist at STORE scope (store_id).
    // Runs AFTER the atomic store bootstrap commits so a fiscal_data failure
    // never rolls back the store/trial/settings. The store stays fully created;
    // we surface a clear error so the wizard can retry the fiscal step.
    if (setupStoreDto.fiscal_data) {
      try {
        await this.persistWizardFiscalData(
          organization_id,
          setupStoreDto.fiscal_data as Record<string, unknown>,
          storeId,
        );
      } catch (err: any) {
        this.logger.error(
          `setupStore: persistWizardFiscalData failed for store=${storeId}: ${err?.message ?? err}`,
        );
        throw new BadRequestException(
          'La tienda se creó, pero no se pudo registrar la información fiscal opcional. Inténtalo de nuevo desde la configuración fiscal.',
        );
      }
    }

    // Final fetch AFTER the transaction so the response reflects all
    // committed side-effects (default_location_id, address, settings).
    return this.prismaService.stores.findUnique({
      where: { id: storeId },
      include: {
        addresses: { where: { type: 'store_physical' } },
        store_settings: true,
      },
    });
  }

  /**
   * Persist OPTIONAL wizard fiscal_data into `settings.fiscal_data` of the
   * correct scope and flip the `has_fiscal_identity` detector signal — WITHOUT
   * activating the fiscal gate (fiscal_status.state stays untouched).
   *
   * Scope resolution is delegated to the organization `SettingsService`:
   *   - fiscal_scope=ORGANIZATION → call with no store_id → organization_settings.
   *   - fiscal_scope=STORE       → call with store_id      → store_settings.
   *
   * `organization_id`/`user_id` are read by `SettingsService` from the active
   * request context (same context the wizard already relies on).
   *
   * @param store_id Pass the created store id ONLY for the STORE flow. Leave
   *   undefined for the consolidated ORG flow.
   */
  private async persistWizardFiscalData(
    organizationId: number,
    fiscalData: Record<string, unknown>,
    store_id?: number,
  ): Promise<void> {
    // 1) Shallow-merge fiscal_data into the resolved scope via `mergeFiscalData`
    //    (helper en `common/helpers/`). La fusión es superficial a propósito:
    //    `tax_responsibilities` es un array y una fusión profunda lo concatenaría.
    await this.orgSettingsService.updateFiscalData(fiscalData, store_id);

    // 2) Flip the has_fiscal_identity detector signal on the SAME scope.
    //    Minimal read-modify-write over the existing fiscal_status block; never
    //    touches `state`/`activated_at` so the strict fiscal gate is unaffected.
    if (typeof store_id === 'number') {
      const existing = await this.prismaService
        .withoutScope()
        .store_settings.findUnique({
          where: { store_id },
          select: { settings: true },
        });
      const settings =
        (existing?.settings as Record<string, unknown> | null) ?? {};
      const nextSettings = this.withFiscalIdentitySignal(settings);
      await this.prismaService.withoutScope().store_settings.update({
        where: { store_id },
        data: { settings: nextSettings as any, updated_at: new Date() },
      });
      this.eventEmitter?.emit(STORE_SETTINGS_UPDATED_EVENT, { store_id });
    } else {
      const existing = await this.prismaService.organization_settings.findFirst({
        where: { organization_id: organizationId },
        select: { id: true, settings: true },
      });
      const settings =
        (existing?.settings as Record<string, unknown> | null) ?? {};
      const nextSettings = this.withFiscalIdentitySignal(settings);
      if (existing) {
        await this.prismaService.organization_settings.update({
          where: { id: existing.id },
          data: { settings: nextSettings as any, updated_at: new Date() },
        });
      } else {
        await this.prismaService.organization_settings.create({
          data: {
            organization_id: organizationId,
            settings: nextSettings as any,
          },
        });
      }
    }
  }

  /**
   * Returns a shallow copy of a settings JSON with
   * `fiscal_status.<area>.detector_signals.has_fiscal_identity = true` for
   * every fiscal area, normalizing the block so missing keys default safely.
   * `state` and `activated_at` are preserved as-is.
   */
  private withFiscalIdentitySignal(
    settings: Record<string, unknown>,
  ): Record<string, unknown> {
    const block: FiscalStatusBlock = normalizeFiscalStatusBlock(
      (settings as any)?.fiscal_status,
    );
    (Object.keys(block) as Array<keyof FiscalStatusBlock>).forEach((area) => {
      block[area] = {
        ...block[area],
        detector_signals: {
          ...block[area].detector_signals,
          has_fiscal_identity: true,
        },
        updated_at: new Date().toISOString(),
      };
    });
    return {
      ...settings,
      fiscal_status: block,
    };
  }

  /**
   * Setup app configuration and domain
   */
  async setupAppConfig(
    userId: number,
    setupAppConfigDto: SetupAppConfigWizardDto,
  ) {
    const user = await this.prismaService.users.findUnique({
      where: { id: userId },
      select: {
        organization_id: true,
        organizations: { select: { slug: true, name: true } },
      },
    });

    if (!user?.organization_id) {
      throw new BadRequestException('User has no organization');
    }

    await this.assertNotPlatformOrganization(user.organization_id);

    // Get the store to create its domain with branding config
    const store = await this.prismaService.stores.findFirst({
      where: { organization_id: user.organization_id },
    });

    if (!store) {
      throw new BadRequestException(
        'Store not found. Please complete store setup first.',
      );
    }

    // 1. Handle Automatic Subdomain (ALWAYS created/updated as primary initially)
    let autoSubdomain: string;

    // Generate standardized branding config (for organization_settings)
    const branding = this.brandingGeneratorHelper.generateBranding({
      name: user.organizations?.name || 'Organization',
      primaryColor: setupAppConfigDto.primary_color,
      secondaryColor: setupAppConfigDto.secondary_color,
      accentColor: setupAppConfigDto.accent_color,
      theme: 'light',
    });

    // Check if we already have an auto-domain for this org
    const existingAutoDomain =
      await this.prismaService.domain_settings.findFirst({
        where: {
          organization_id: user.organization_id,
          // Removed ownership constraint to find any active/inactive org domain
          // El dominio core de la plataforma (vendix.online, VENDIX_LANDING)
          // también cuelga de su organización: el wizard NUNCA puede tomarlo
          // como «auto-dominio» y renombrarlo, o la landing pública se cae.
          ...OnboardingWizardService.NOT_CORE_DOMAIN,
        },
      });

    if (existingAutoDomain) {
      // Check if the existing domain has the correct suffix (-org)
      const hasCorrectSuffix = existingAutoDomain.hostname.includes('-org.');
      autoSubdomain = existingAutoDomain.hostname;

      if (!hasCorrectSuffix) {
        // Domain exists but has OLD format (without -org suffix)
        // Generate new hostname with correct suffix
        const newHostname = this.domainGeneratorHelper.generate(
          user.organizations?.slug || 'org',
          DomainContext.ORGANIZATION,
        );

        // Check if new hostname is available
        const newHostnameExists =
          await this.prismaService.domain_settings.findFirst({
            where: { hostname: newHostname },
          });

        if (!newHostnameExists) {
          // Update existing domain to new format
          await this.prismaService.domain_settings.updateMany({
            where: { id: existingAutoDomain.id },
            data: {
              hostname: newHostname,
              app_type: 'ORG_LANDING',
              is_primary: true,
              status: 'active',
              config: {}, // Branding lives in organization_settings, not here
              updated_at: new Date(),
            },
          });
          autoSubdomain = newHostname;
        } else {
          // New hostname already taken, try with unique
          const existingDomains =
            await this.prismaService.domain_settings.findMany({
              select: { hostname: true },
            });
          const existingHostnames: Set<string> = new Set(
            existingDomains.map((d) => d.hostname as string),
          );
          const uniqueHostname = this.domainGeneratorHelper.generateUnique(
            user.organizations?.slug || 'org',
            DomainContext.ORGANIZATION,
            existingHostnames,
          );

          await this.prismaService.domain_settings.updateMany({
            where: { id: existingAutoDomain.id },
            data: {
              hostname: uniqueHostname,
              app_type: 'ORG_LANDING',
              is_primary: true,
              status: 'active',
              config: {}, // Branding lives in organization_settings, not here
              updated_at: new Date(),
            },
          });
          autoSubdomain = uniqueHostname;
        }
      } else {
        // Domain already has correct format, just ensure it's primary/active
        await this.prismaService.domain_settings.updateMany({
          where: { id: existingAutoDomain.id },
          data: {
            app_type: 'ORG_LANDING',
            is_primary: true,
            status: 'active',
            config: {}, // Branding lives in organization_settings, not here
            updated_at: new Date(),
          },
        });
      }
    } else {
      // Generate and create new unique subdomain
      autoSubdomain = await this.generateUniqueSubdomain(
        user.organizations?.slug || 'org',
        setupAppConfigDto.app_type,
      );

      // Ensure only one active domain of this type
      await this.prismaService.domain_settings.updateMany({
        where: {
          organization_id: user.organization_id,
          domain_type: 'organization',
          status: 'active',
          // Nunca desactivar el dominio core de la plataforma.
          app_type: OnboardingWizardService.NOT_CORE_DOMAIN.app_type,
        },
        data: {
          status: 'disabled',
          is_primary: false,
          updated_at: new Date(),
        },
      });

      await this.prismaService.domain_settings.create({
        data: {
          hostname: autoSubdomain,
          organization_id: user.organization_id,
          app_type: 'ORG_LANDING',
          config: {}, // Branding lives in organization_settings, not here
          domain_type: 'organization',
          is_primary: true, // Auto domain is primary by default until custom is verified
          ownership: 'vendix_subdomain',
          status: 'active',
          created_at: new Date(),
          updated_at: new Date(),
        },
      });
    }

    // organization_settings.branding: SOLO se crea cuando la organización aún
    // no tiene branding propio. Antes era un upsert que reescribía TODO
    // `settings` (branding + fonts, perdiendo cualquier otra clave) con los
    // colores del wizard: al completar el onboarding de la org plataforma
    // (2026-11-18) los colores de la tienda del CRM pisaron la marca de Vendix.
    // Los colores del wizard se aplican siempre a la tienda (store_settings,
    // más abajo); la marca de una organización existente se edita en su panel.
    const orgBranding = {
      name: user.organizations?.name || 'Organization',
      primary_color: setupAppConfigDto.primary_color || branding.primary_color,
      secondary_color:
        setupAppConfigDto.secondary_color || branding.secondary_color,
      accent_color: setupAppConfigDto.accent_color || branding.accent_color,
      background_color: branding.background_color,
      surface_color: branding.surface_color,
      text_color: branding.text_color,
      text_secondary_color: branding.text_secondary_color,
      text_muted_color: branding.text_muted_color,
      logo_url: branding.logo_url,
      favicon_url: branding.favicon_url,
    };
    const defaultOrgFonts = {
      primary: 'Inter, sans-serif',
      secondary: 'Inter, sans-serif',
      headings: 'Inter, sans-serif',
    };
    const existingOrgSettings =
      await this.prismaService.organization_settings.findUnique({
        where: { organization_id: user.organization_id },
      });

    if (!existingOrgSettings) {
      await this.prismaService.organization_settings.create({
        data: {
          organization_id: user.organization_id,
          settings: { branding: orgBranding, fonts: defaultOrgFonts },
        },
      });
    } else {
      const currentSettings =
        existingOrgSettings.settings &&
        typeof existingOrgSettings.settings === 'object' &&
        !Array.isArray(existingOrgSettings.settings)
          ? (existingOrgSettings.settings as Record<string, any>)
          : {};
      const currentBranding = currentSettings.branding;
      const hasOwnBranding =
        currentBranding &&
        typeof currentBranding === 'object' &&
        Object.keys(currentBranding).length > 0;

      if (!hasOwnBranding) {
        // Fila existente sin branding (p. ej. creada por el paso fiscal):
        // se agrega la marca conservando el resto de claves.
        await this.prismaService.organization_settings.update({
          where: { organization_id: user.organization_id },
          data: {
            settings: {
              ...currentSettings,
              branding: orgBranding,
              fonts: currentSettings.fonts ?? defaultOrgFonts,
            },
            updated_at: new Date(),
          },
        });
      }
    }

    // 3. Create/Update Store Domain with branding config
    let storeDomainRecord = null;
    if (store) {
      const existingStoreDomain =
        await this.prismaService.domain_settings.findFirst({
          where: {
            store_id: store.id,
            domain_type: 'store',
            // Removed ownership constraint to find any active/inactive store domain
          },
        });

      // Generate standardized branding config for store (used in store_settings)
      const storeBranding = this.brandingGeneratorHelper.generateBranding({
        name: store.name,
        primaryColor: setupAppConfigDto.primary_color,
        secondaryColor: setupAppConfigDto.secondary_color,
        accentColor: setupAppConfigDto.accent_color,
        theme: 'light',
      });

      // Read existing store_settings to preserve currency/timezone/industries set during setupStore
      const existingStoreSettings =
        await this.prismaService.store_settings.findUnique({
          where: { store_id: store.id },
        });
      const existing = (existingStoreSettings?.settings as any) || {};

      // Create/Update store_settings with branding and default settings
      const defaultSettings = getDefaultStoreSettings();
      const storeSettingsData = {
        ...defaultSettings,
        general: {
          ...defaultSettings.general,
          currency:
            existing?.general?.currency || defaultSettings.general.currency,
          timezone:
            existing?.general?.timezone || defaultSettings.general.timezone,
          // Preserve the wizard-picked industries mirror written by setupStore.
          // Without this, this branding step rebuilds `general` from fresh
          // defaults (industries: ['retail']) and clobbers the multi-industry
          // selection — MenuFilterService and the settings UI read this mirror.
          industries:
            Array.isArray(existing?.general?.industries) &&
            existing.general.industries.length > 0
              ? existing.general.industries
              : defaultSettings.general.industries,
        },
        branding: {
          name: store.name,
          primary_color:
            setupAppConfigDto.primary_color || storeBranding.primary_color,
          secondary_color:
            setupAppConfigDto.secondary_color || storeBranding.secondary_color,
          accent_color:
            setupAppConfigDto.accent_color || storeBranding.accent_color,
          background_color: storeBranding.background_color,
          surface_color: storeBranding.surface_color,
          text_color: storeBranding.text_color,
          text_secondary_color: storeBranding.text_secondary_color,
          text_muted_color: storeBranding.text_muted_color,
          logo_url: storeBranding.logo_url,
          favicon_url: storeBranding.favicon_url,
        },
        fonts: defaultSettings.fonts,
        publication: defaultSettings.publication,
        // QUI-967 — keep the suggested panel written by setupStore (or
        // suggest it now from the preserved industries).
        home_panel:
          existing?.home_panel ??
          suggestHomePanelSettings(
            Array.isArray(existing?.general?.industries) &&
              existing.general.industries.length > 0
              ? existing.general.industries
              : defaultSettings.general.industries,
          ),
      };

      await this.prismaService.store_settings.upsert({
        where: { store_id: store.id },
        create: {
          store_id: store.id,
          settings: storeSettingsData as any, // Cast to any for Prisma Json type
        },
        update: {
          settings: storeSettingsData as any, // Cast to any for Prisma Json type
          updated_at: new Date(),
        },
      });
      // The settings above restart from the defaults (default sound, bound
      // notice switches): the notice flows gate drops its cached copy.
      this.eventEmitter?.emit(STORE_SETTINGS_UPDATED_EVENT, {
        store_id: store.id,
      } satisfies StoreSettingsUpdatedEvent);

      // El dominio `-store` por defecto nace como Inicio de tienda (STORE_HOME),
      // la portada que lleva al panel tras el login, y su fila de store_apps
      // queda publicada en la misma transacción: o se crea todo o nada. Los
      // reintentos del wizard reusan el dominio y la fila (sin duplicados).
      const storeAppType = this.domainGeneratorHelper.appTypeForContext(
        DomainContext.STORE,
      );
      storeDomainRecord = await this.prismaService.$transaction(
        async (tx: Prisma.TransactionClient) => {
          let record: domain_settings | null = null;

          if (existingStoreDomain) {
            // Update existing store domain - branding lives in store_settings now
            await tx.domain_settings.updateMany({
              where: { id: existingStoreDomain.id },
              data: {
                app_type: storeAppType,
                config: {}, // Branding lives in store_settings, not here
                is_primary: true,
                status: 'active',
                updated_at: new Date(),
              },
            });
            record = await tx.domain_settings.findFirst({
              where: { id: existingStoreDomain.id },
            });
          } else {
            // Generate new store domain hostname
            const existingDomains =
              await this.prismaService.domain_settings.findMany({
                select: { hostname: true },
              });
            const existingHostnames: Set<string> = new Set(
              existingDomains.map((d) => d.hostname as string),
            );
            const storeHostname = this.domainGeneratorHelper.generateUnique(
              store.slug,
              DomainContext.STORE,
              existingHostnames,
            );

            // Ensure only one active domain of this type
            await tx.domain_settings.updateMany({
              where: {
                store_id: store.id,
                domain_type: 'store',
                status: 'active',
              },
              data: {
                status: 'disabled',
                is_primary: false,
                updated_at: new Date(),
              },
            });

            // Create new store domain with branding config
            // Check if hostname already exists (to handle retries/back navigation)
            const collidingDomain =
              await this.prismaService.domain_settings.findFirst({
                where: {
                  hostname: storeHostname,
                  status: {
                    notIn: [
                      'disabled',
                      'failed_ownership',
                      'failed_certificate',
                      'failed_alias',
                    ],
                  },
                },
              });

            if (collidingDomain && collidingDomain.store_id === store.id) {
              // Domain exists and belongs to this store -> Update it
              await tx.domain_settings.updateMany({
                where: { id: collidingDomain.id },
                data: {
                  app_type: storeAppType,
                  config: {}, // Branding lives in store_settings, not here
                  is_primary: true,
                  ownership: 'vendix_subdomain',
                  status: 'active',
                  updated_at: new Date(),
                },
              });
              record = await tx.domain_settings.findFirst({
                where: { id: collidingDomain.id },
              });
            } else {
              // Create new store domain
              let finalHostname = storeHostname;

              // If collision exists (but belongs to someone else), regenerate!
              if (collidingDomain) {
                const latestDomains =
                  await this.prismaService.domain_settings.findMany({
                    select: { hostname: true },
                  });
                const latestHostnames: Set<string> = new Set(
                  latestDomains.map((d) => d.hostname as string),
                );

                finalHostname = this.domainGeneratorHelper.generateUnique(
                  store.slug,
                  DomainContext.STORE,
                  latestHostnames,
                );
              }

              record = await tx.domain_settings.create({
                data: {
                  hostname: finalHostname,
                  store_id: store.id,
                  app_type: storeAppType,
                  domain_type: 'store',
                  config: {}, // Branding lives in store_settings, not here
                  is_primary: true,
                  ownership: 'vendix_subdomain',
                  status: 'active',
                  ssl_status: 'none',
                  created_at: new Date(),
                  updated_at: new Date(),
                },
              });
            }
          }

          if (record) {
            await ensureDefaultStoreHomeApp(tx, store.id, record.id);
          }
          return record;
        },
      );
    }

    // 4. Handle Custom Domain (Optional)
    let customDomainRecord = null;
    if (
      setupAppConfigDto.use_custom_domain &&
      setupAppConfigDto.custom_domain
    ) {
      const customDomain = setupAppConfigDto.custom_domain.toLowerCase().trim();

      // Check for ownership conflict
      const existingCustom = await this.prismaService.domain_settings.findFirst(
        {
          where: {
            hostname: customDomain,
            status: {
              notIn: [
                'disabled',
                'failed_ownership',
                'failed_certificate',
                'failed_alias',
              ],
            },
          },
        },
      );

      // El dominio core de la plataforma no se reutiliza como dominio propio,
      // aunque pertenezca a la misma organización.
      if (
        existingCustom &&
        OnboardingWizardService.isCoreDomain(existingCustom)
      ) {
        throw new ConflictException(
          `The domain ${customDomain} is reserved by the platform.`,
        );
      }

      if (
        existingCustom &&
        existingCustom.organization_id !== user.organization_id
      ) {
        throw new ConflictException(
          `The domain ${customDomain} is already in use by another organization.`,
        );
      }

      // Determine app_type for custom domain based on context
      const customAppType =
        setupAppConfigDto.app_type === 'ORG_ADMIN'
          ? 'ORG_LANDING'
          : 'STORE_LANDING';

      if (existingCustom) {
        // Update existing record for this org
        await this.prismaService.domain_settings.updateMany({
          where: { id: existingCustom.id },
          data: {
            app_type: customAppType as any,
            config: {}, // Branding lives in organization_settings or store_settings
            is_primary: false, // Custom domain starts as non-primary (pending)
            status: 'pending_dns',
            updated_at: new Date(),
          },
        });
        customDomainRecord = await this.prismaService.domain_settings.findFirst({
          where: { id: existingCustom.id },
        });
      } else {
        // Create new custom domain record
        customDomainRecord = await this.prismaService.domain_settings.create({
          data: {
            hostname: customDomain,
            organization_id: user.organization_id,
            app_type: customAppType as any,
            config: {}, // Branding lives in organization_settings or store_settings
            domain_type: 'organization',
            is_primary: false,
            ownership: 'custom_domain', // Using enum value 'custom_domain' not 'custom'
            status: 'pending_dns',
            created_at: new Date(),
            updated_at: new Date(),
          },
        });
      }
    }

    // Update user settings using centralized service
    const existingSettings = await this.prismaService.user_settings.findUnique({
      where: { user_id: userId },
    });

    const uiConfig = await this.defaultPanelUIService.generatePanelUI(
      setupAppConfigDto.app_type,
    );

    const existingConfig = existingSettings?.config || {};

    const updatedConfig = {
      ...existingConfig,
      ...uiConfig,
      step_app_config_completed: true,
      onboarding_data: setupAppConfigDto,
    };

    if (existingSettings) {
      await this.prismaService.user_settings.update({
        where: { user_id: userId },
        data: {
          app_type: setupAppConfigDto.app_type,
          config: updatedConfig,
          updated_at: new Date(),
        },
      });
    } else {
      await this.prismaService.user_settings.create({
        data: {
          user_id: userId,
          app_type: setupAppConfigDto.app_type,
          config: updatedConfig,
        },
      });
    }

    return {
      auto_domain: autoSubdomain,
      store_domain: storeDomainRecord,
      custom_domain: customDomainRecord,
      subdomain: autoSubdomain, // Legacy support
      needs_dns_verification: !!customDomainRecord,
      panel_ui: uiConfig.panel_ui,
    };
  }

  /**
   * Complete wizard and activate all entities
   */
  async completeWizard(userId: number) {
    const owner = await this.prismaService.users.findUnique({
      where: { id: userId },
      select: { organization_id: true },
    });
    await this.assertNotPlatformOrganization(owner?.organization_id);

    // Verificar términos OBLIGATORIOS de la plataforma antes de completar
    await this.assertPlatformLegalAccepted(userId);

    // Validate completion
    const validation = await this.validateWizardCompletion(userId);
    if (!validation.isValid) {
      throw new BadRequestException(
        `Cannot complete wizard. Missing steps: ${validation.missingSteps.join(', ')}`,
      );
    }

    const user = await this.prismaService.users.findUnique({
      where: { id: userId },
      select: { organization_id: true },
    });

    // Get app type to determine if we need to create ORG_ADMIN role
    const userSettings = await this.prismaService.user_settings.findUnique({
      where: { user_id: userId },
    });
    const config = userSettings?.config || {};
    const selectedAppType = config.selected_app_type;

    // Mark organization as onboarded and activate it
    if (user?.organization_id) {
      await this.prismaService.organizations.update({
        where: { id: user.organization_id },
        data: {
          onboarding: true,
          state: 'active',
          updated_at: new Date(),
        },
      });

      // Create default ORG_ADMIN role for the creator if this is ORG_ADMIN flow
      if (selectedAppType === 'ORG_ADMIN') {
        await this.createDefaultOrgAdminRole(user.organization_id, userId);
      }

      // Mark first store as onboarded
      const store = await this.prismaService.stores.findFirst({
        where: { organization_id: user.organization_id },
      });

      if (store) {
        await this.prismaService.stores.update({
          where: { id: store.id },
          data: {
            onboarding: true,
            updated_at: new Date(),
          },
        });

        // Setup base payment methods for the store and organization
        await this.setupBasePaymentMethods(user.organization_id, store.id);
      }
    }

    // Update user settings
    await this.prismaService.user_settings.update({
      where: { user_id: userId },
      data: {
        config: {
          ...(await this.getUserSettingsConfig(userId)),
          onboarding_completed: true,
        },
        updated_at: new Date(),
      },
    });
    return {
      onboarding_completed: true,
      redirect_to: '/admin/dashboard',
    };
  }

  /**
   * Guarda dura: la organización plataforma (`is_platform`) nunca pasa por el
   * onboarding. Cada paso del wizard reescribe la organización del usuario
   * (`account_type`, `operating_scope`, `fiscal_scope`, `onboarding`, tienda,
   * dominio, marca); sobre la plataforma eso cambia la entidad fiscal que emite
   * las facturas de suscripción. El 18-nov-2026 la cuenta de ventas recién
   * creada entró al wizard, eligió «una tienda» y dejó la plataforma en
   * STORE/STORE/SINGLE_STORE: la resolución de facturación dejó de resolverse
   * y una venta de suscripción quedó sin factura electrónica.
   *
   * Va en el servicio (el punto de escritura), no solo en la UI: rechaza antes
   * de cualquier escritura.
   */
  private async assertNotPlatformOrganization(
    organizationId: number | null | undefined,
  ): Promise<void> {
    if (!organizationId) return;
    const organization = await this.prismaService.organizations.findUnique({
      where: { id: organizationId },
      select: { is_platform: true },
    });
    if (organization?.is_platform === true) {
      throw new VendixHttpException(
        ErrorCodes.ONBOARDING_PLATFORM_ORG_FORBIDDEN,
      );
    }
  }

  /**
   * Exige que el usuario haya aceptado los documentos legales OBLIGATORIOS de la
   * plataforma (términos de servicio y política de privacidad vigentes). Lo usan
   * `completeWizard` y `setupApiPartner`: una sola verificación para ambos.
   */
  private async assertPlatformLegalAccepted(userId: number): Promise<void> {
    const termsCheck = await this.globalPrisma.legal_documents.findMany({
      where: {
        is_system: true,
        document_type: {
          in: ['TERMS_OF_SERVICE', 'PRIVACY_POLICY'],
        },
        is_active: true,
        organization_id: null,
        store_id: null,
      },
    });

    // Verificar aceptaciones para cada documento requerido
    for (const document of termsCheck) {
      const acceptance = await this.globalPrisma.document_acceptances.findFirst(
        {
          where: {
            user_id: userId,
            document_id: document.id,
            acceptance_version: document.version,
          },
        },
      );

      if (!acceptance) {
        throw new BadRequestException(
          `Debe aceptar los ${document.title} (versión ${document.version}) antes de completar la configuración`,
        );
      }
    }
  }

  /**
   * Onboarding del aliado (plan Vendix Factura API; S3, K8, H8, D16, D17, P9 = A).
   *
   * Deja la organización que creó el registro como `API_PARTNER` con
   * `fiscal_scope = STORE` y `operating_scope = STORE` (cada comercio opera y
   * factura con su NIT; sin bodega central). NO crea tienda y NO crea prueba
   * gratis (no llama a `SubscriptionTrialService`): el aliado entra a su panel
   * sin pagar y paga cada comercio al agregarlo.
   *
   * La identidad fiscal del aliado pasa por el MISMO proyector que el resto del
   * wizard (`mergeFiscalData` + `buildTenantFiscalColumns`); `organizations.tax_id`
   * nunca se escribe a mano. No se usa `persistWizardFiscalData` porque con
   * `fiscal_scope = STORE` y sin tiendas el servicio de ajustes exige `store_id`.
   */
  async setupApiPartner(userId: number, dto: SetupApiPartnerWizardDto) {
    const user = await this.prismaService.users.findUnique({
      where: { id: userId },
      select: {
        organization_id: true,
        email_verified: true,
        user_roles: { select: { roles: { select: { name: true } } } },
      },
    });
    if (!user) {
      throw new BadRequestException('No encontramos tu usuario. Vuelve a iniciar sesión.');
    }
    if (!user.organization_id) {
      throw new BadRequestException('Tu usuario no tiene una organización asociada.');
    }
    const organizationId = user.organization_id;

    await this.assertNotPlatformOrganization(organizationId);

    // Solo el dueño que creó una organización aún en onboarding y sin tiendas.
    // Sin esto, cualquier usuario de un comercio activo podría convertirlo en
    // aliado (cambia identidad y alcance) y darse ORG_ADMIN.
    await this.assertApiPartnerOnboardingAllowed(
      userId,
      organizationId,
      user.user_roles,
    );

    if (!user.email_verified) {
      throw new BadRequestException(
        'Debes verificar tu correo antes de continuar',
      );
    }
    const nit = this.parseApiPartnerNit(dto.tax_id);

    const plan = await this.globalPrisma.subscription_plans.findUnique({
      where: { id: dto.plan_id },
      select: {
        id: true,
        state: true,
        archived_at: true,
        is_api_plan: true,
        terms_text: true,
        terms_version: true,
      },
    });
    if (
      !plan ||
      plan.state !== 'active' ||
      plan.archived_at ||
      plan.is_api_plan !== true
    ) {
      throw new BadRequestException(
        'El plan elegido no es un plan de API activo',
      );
    }

    // Términos del plan: solo si el plan tiene texto propio.
    const termsText = plan.terms_text?.trim() || null;
    if (termsText) {
      if (dto.terms_accepted !== true) {
        throw new BadRequestException(
          'Debes aceptar los términos y condiciones del plan',
        );
      }
      if (dto.terms_version !== plan.terms_version) {
        throw new BadRequestException(
          'Los términos y condiciones del plan cambiaron. Recarga la página y acéptalos de nuevo',
        );
      }
    }

    // Documentos legales de plataforma, igual que `completeWizard`.
    await this.assertPlatformLegalAccepted(userId);

    // NIT ya usado por otra organización: 409, como `setupOrganization`.
    const existingOrg = await this.prismaService.organizations.findFirst({
      where: { tax_id: nit, id: { not: organizationId } },
      select: { id: true },
    });
    if (existingOrg) {
      throw new ConflictException(
        `El identificador fiscal (tax_id) '${dto.tax_id}' ya está en uso por otra organización. Por favor verifica el NIT o utiliza uno diferente.`,
      );
    }

    // Identidad fiscal del aliado por el proyector único.
    const fiscalPatch: Record<string, unknown> = {
      legal_name: dto.legal_name,
      nit: dto.tax_id,
    };

    // Aceptación de los términos del plan. `subscription_terms_acceptances`
    // exige `store_id` y el aliado aún no tiene tienda: va en
    // `user_settings.config.api_plan_terms_acceptance`. Se registra siempre,
    // con la versión del plan, aunque el plan no tenga texto propio.
    const termsAcceptance = {
      plan_id: plan.id,
      terms_version: plan.terms_version,
      terms_hash: termsText ? hashTermsText(termsText) : null,
      accepted_at: new Date().toISOString(),
      user_id: userId,
    };

    // Todas las escrituras en una transacción: un P2002 (NIT tomado por una
    // carrera) o cualquier fallo no deja ajustes, organización, rol ni
    // `user_settings` a medias. El `$transaction` usa el cliente base: cada
    // escritura lleva su `organization_id` / `user_id` explícito.
    try {
      await this.prismaService.$transaction(
        async (tx: Prisma.TransactionClient) => {
          const existingSettings = await tx.organization_settings.findFirst({
            where: { organization_id: organizationId },
            select: { id: true, settings: true },
          });
          const currentSettings: Record<string, unknown> =
            (existingSettings?.settings as Record<string, unknown> | null) ??
            {};
          const nextFiscalData = mergeFiscalData(
            (currentSettings.fiscal_data ?? {}) as Record<string, unknown>,
            fiscalPatch,
          );
          const nextSettings = this.withFiscalIdentitySignal({
            ...currentSettings,
            fiscal_data: nextFiscalData,
          }) as Prisma.InputJsonValue;
          if (existingSettings) {
            await tx.organization_settings.update({
              where: { id: existingSettings.id },
              data: { settings: nextSettings, updated_at: new Date() },
            });
          } else {
            await tx.organization_settings.create({
              data: { organization_id: organizationId, settings: nextSettings },
            });
          }
          const fiscalColumns = buildTenantFiscalColumns(
            'organization',
            fiscalPatch,
            nextFiscalData,
          );

          // Condicionado a `onboarding = false`: si otra petición terminó el
          // onboarding entre la verificación y aquí, no se pisa nada.
          const { count } = await tx.organizations.updateMany({
            where: { id: organizationId, onboarding: false },
            data: {
              name: dto.legal_name,
              ...fiscalColumns,
              account_type: 'API_PARTNER',
              fiscal_scope: 'STORE',
              operating_scope: 'STORE',
              onboarding: true,
              state: 'active',
              updated_at: new Date(),
            },
          });
          if (count !== 1) {
            throw new VendixHttpException(
              ErrorCodes.API_PARTNER_ONBOARDING_ORG_COMPLETED,
            );
          }

          // Rol de administrador de la organización para el creador.
          await this.createDefaultOrgAdminRole(organizationId, userId, tx);

          const currentUserSettings = await tx.user_settings.findUnique({
            where: { user_id: userId },
            select: { config: true },
          });
          const nextConfig = {
            ...((currentUserSettings?.config ?? {}) as Record<string, unknown>),
            selected_app_type: 'API_PARTNER_ADMIN',
            onboarding_completed: true,
            api_plan_terms_acceptance: termsAcceptance,
          } as Prisma.InputJsonValue;
          await tx.user_settings.upsert({
            where: { user_id: userId },
            update: {
              app_type: 'API_PARTNER_ADMIN',
              config: nextConfig,
              updated_at: new Date(),
            },
            create: {
              user_id: userId,
              app_type: 'API_PARTNER_ADMIN',
              config: nextConfig,
            },
          });
        },
      );
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException(
          `El identificador fiscal (tax_id) '${dto.tax_id}' ya está en uso. Por favor utiliza un NIT diferente o verifica la información.`,
        );
      }
      throw error;
    }

    return {
      onboarding_completed: true,
      account_type: 'API_PARTNER',
      app_type: 'API_PARTNER_ADMIN',
      redirect_to: API_PARTNER_PANEL_REDIRECT,
    };
  }

  /**
   * Guardia del onboarding del aliado. Rechaza (4xx, sin escribir nada) si:
   * - quien llama no es el dueño (`owner`) que creó la organización (primer
   *   usuario de la organización);
   * - la organización ya terminó su onboarding (`onboarding = true`), mismo
   *   criterio que la protección de `selectAppType`;
   * - la organización ya tiene tiendas.
   */
  private async assertApiPartnerOnboardingAllowed(
    userId: number,
    organizationId: number,
    userRoles: Array<{ roles: { name: string } | null }>,
  ): Promise<void> {
    const isOwner = userRoles.some((ur) => ur.roles?.name === 'owner');
    const creator = isOwner
      ? await this.prismaService.users.findFirst({
          where: { organization_id: organizationId },
          orderBy: { id: 'asc' },
          select: { id: true },
        })
      : null;
    if (!isOwner || creator?.id !== userId) {
      throw new VendixHttpException(
        ErrorCodes.API_PARTNER_ONBOARDING_NOT_OWNER,
      );
    }

    const organization = await this.prismaService.organizations.findUnique({
      where: { id: organizationId },
      select: { onboarding: true },
    });
    if (!organization || organization.onboarding !== false) {
      throw new VendixHttpException(
        ErrorCodes.API_PARTNER_ONBOARDING_ORG_COMPLETED,
      );
    }

    const storeCount = await this.prismaService.stores.count({
      where: { organization_id: organizationId },
    });
    if (storeCount > 0) {
      throw new VendixHttpException(
        ErrorCodes.API_PARTNER_ONBOARDING_ORG_HAS_STORES,
      );
    }
  }

  /**
   * NIT del aliado: solo dígitos (con puntos/espacios opcionales) y un DV
   * opcional tras guion. El DV se deriva con `normalizeNit`; si el usuario lo
   * escribió y no coincide, se rechaza. Devuelve el número sin DV.
   */
  private parseApiPartnerNit(raw: string): string {
    const value = (raw ?? '').trim();
    const { number, dv_mismatch } = normalizeNit(value);
    if (
      !/^\d[\d.\s]*(-\s*\d)?$/.test(value) ||
      number.length < 5 ||
      number.length > 15 ||
      dv_mismatch
    ) {
      throw new VendixHttpException(
        ErrorCodes.API_PARTNER_ONBOARDING_INVALID_TAX_ID,
      );
    }
    return number;
  }

  /**
   * Setup base payment methods (cash and vouchers) for an organization and store
   */
  private async setupBasePaymentMethods(
    organizationId: number,
    storeId: number,
  ) {
    try {
      // 1. Get base payment methods from system
      const baseMethods =
        await this.prismaService.system_payment_methods.findMany({
          where: {
            name: { in: [...BASE_SYSTEM_PAYMENT_METHOD_NAMES] },
            is_active: true,
          },
        });

      if (baseMethods.length === 0) return;

      const methodIds = baseMethods.map((m) => m.id.toString());

      // 2. Setup Organization Payment Policy
      await this.prismaService.organization_payment_policies.upsert({
        where: { organization_id: organizationId },
        update: {
          allowed_methods: methodIds,
          updated_at: new Date(),
        },
        create: {
          organization_id: organizationId,
          allowed_methods: methodIds,
          enforce_policies: false,
          allow_store_overrides: true,
        },
      });

      // 3. Enable methods for the store
      for (const method of baseMethods) {
        await this.prismaService.store_payment_methods.upsert({
          where: {
            store_id_system_payment_method_id: {
              store_id: storeId,
              system_payment_method_id: method.id,
            },
          },
          update: {
            state: 'enabled',
            updated_at: new Date(),
          },
          create: {
            store_id: storeId,
            system_payment_method_id: method.id,
            display_name: method.display_name,
            custom_config: method.default_config || {},
            state: 'enabled',
            display_order: 0,
          },
        });
      }
    } catch (error) {
      // Don't block onboarding if payment setup fails, but log it
      console.error(
        'Error setting up base payment methods during onboarding:',
        error,
      );
    }
  }

  // ===== HELPER METHODS =====

  /**
   * Determine current wizard step (1-7)
   * Returns steps that match the frontend flow:
   * - STORE_ADMIN: 1-6 steps
   * - ORG_ADMIN: 1-7 steps
   */
  private determineCurrentStep(user: any): number {
    const userConfig = user.user_settings?.config || {};
    const selectedAppType = userConfig?.selected_app_type;

    // Step 1: App type selection
    if (!selectedAppType) return 1;

    // Step 2: Email verification
    if (!user.email_verified) return 2;

    // Step 3: User setup with address
    const hasUserData = !!(user.first_name && user.last_name);
    const hasUserAddress = user.addresses && user.addresses.length > 0;
    if (!hasUserData || !hasUserAddress) return 3;

    // Conditional flow based on app type
    if (selectedAppType === 'STORE_ADMIN') {
      // Store first flow (6 steps total)
      // Step 4: Store setup
      const hasStore =
        user.organizations?.stores && user.organizations.stores.length > 0;
      if (!hasStore) return 4;

      // Step 5: App config
      const hasAppConfig =
        user.organizations?.domain_settings &&
        user.organizations.domain_settings.length > 0;
      if (!hasAppConfig) return 5;

      // Step 6: Completion
      if (!user.organizations?.onboarding) return 6;

      // All completed
      return 6;
    } else if (selectedAppType === 'ORG_ADMIN') {
      // Organization first flow (7 steps total)
      // Step 4: Organization setup
      const hasOrganization = !!user.organizations?.name;
      if (!hasOrganization) return 4;

      // Step 5: Store setup (preloaded)
      const hasStore =
        user.organizations?.stores && user.organizations.stores.length > 0;
      if (!hasStore) return 5;

      // Step 6: App config
      const hasAppConfig =
        user.organizations?.domain_settings &&
        user.organizations.domain_settings.length > 0;
      if (!hasAppConfig) return 6;

      // Step 7: Completion
      if (!user.organizations?.onboarding) return 7;

      // All completed
      return 7;
    }

    // Fallback to step 1 if app type is unknown
    return 1;
  }

  /**
   * Validate wizard completion
   */
  private async validateWizardCompletion(
    userId: number,
  ): Promise<WizardValidation> {
    const missingSteps: string[] = [];

    const user = await this.prismaService.users.findUnique({
      where: { id: userId },
      include: {
        user_settings: {
          select: {
            config: true,
          },
        },
        organizations: {
          include: {
            addresses: true,
            stores: {
              include: {
                addresses: true,
              },
            },
            domain_settings: true,
          },
        },
      },
    });

    if (!user?.email_verified) {
      missingSteps.push('email_verification');
    }

    // Get app type from user settings to match determineCurrentStep logic
    const userConfig = user?.user_settings?.config || {};
    const selectedAppType = userConfig?.selected_app_type;

    // If user has organization and store, they're good to go regardless of app_type
    // This makes validation more flexible and prevents blocking on minor config issues
    const hasBasicSetup =
      user?.organizations?.name && user?.organizations?.stores?.length > 0;

    if (!selectedAppType && !hasBasicSetup) {
      // Only require app_type if they don't have basic setup completed
      missingSteps.push('app_type_selection');
    }

    // Validate core requirements regardless of app type
    if (!user?.organizations?.name) {
      missingSteps.push('organization_setup');
    }

    if (!user?.organizations?.stores?.length) {
      missingSteps.push('store_setup');
    }

    // Domain settings are optional - don't block completion on this
    // if (!user?.organizations?.domain_settings?.length) {
    //   missingSteps.push('app_configuration');
    // }

    return {
      isValid: missingSteps.length === 0,
      missingSteps,
    };
  }

  /**
   * Generate unique subdomain with availability check
   * Uses DomainGeneratorHelper for standardized suffix-based generation
   */
  private async generateUniqueSubdomain(
    orgSlug: string,
    appType?: string,
  ): Promise<string> {
    // Determine context based on app type
    // Default to ORGANIZATION context for org domains
    const context = DomainContext.ORGANIZATION;

    // Get all existing hostnames to check for uniqueness
    const existingDomains = await this.prismaService.domain_settings.findMany({
      select: { hostname: true },
    });
    const existingHostnames: Set<string> = new Set(
      existingDomains.map((d) => d.hostname as string),
    );

    // Generate unique hostname using helper
    return this.domainGeneratorHelper.generateUnique(
      orgSlug,
      context,
      existingHostnames,
    );
  }

  /**
   * Create an e-commerce domain for a store
   * Generates hostname: {slug}-shop.vendix.com
   */
  async createEcommerceDomain(
    storeId: number,
    storeSlug: string,
  ): Promise<string> {
    // Get all existing hostnames to check for uniqueness
    const existingDomains = await this.prismaService.domain_settings.findMany({
      select: { hostname: true },
    });
    const existingHostnames: Set<string> = new Set(
      existingDomains.map((d) => d.hostname as string),
    );

    // Generate unique hostname for e-commerce
    const hostname = this.domainGeneratorHelper.generateUnique(
      storeSlug,
      DomainContext.ECOMMERCE,
      existingHostnames,
    );

    // Ensure only one active domain of this type
    await this.prismaService.domain_settings.updateMany({
      where: {
        store_id: storeId,
        domain_type: 'ecommerce',
        status: 'active',
      },
      data: {
        status: 'disabled',
        is_primary: false,
        updated_at: new Date(),
      },
    });

    // Create domain settings for e-commerce
    await this.prismaService.domain_settings.create({
      data: {
        hostname,
        store_id: storeId,
        // app_type EXPLÍCITO: dominio `-shop` → STORE_ECOMMERCE. Sin esto caería
        // en el default VENDIX_LANDING del schema (reservado a dominios core).
        app_type: this.domainGeneratorHelper.appTypeForContext(
          DomainContext.ECOMMERCE,
        ),
        domain_type: 'ecommerce',
        is_primary: false, // E-commerce domains are not primary (store domain is primary)
        ownership: 'vendix_subdomain',
        status: 'active',
        ssl_status: 'none',
        config: {},
        created_at: new Date(),
        updated_at: new Date(),
      },
    });

    return hostname;
  }

  /**
   * Generate a unique slug for stores within an organization
   */
  private async generateUniqueStoreSlug(
    storeName: string,
    organizationId: number,
  ): Promise<string> {
    const baseName = this.generateSlug(storeName);
    const maxAttempts = 10;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let slug: string;

      if (attempt === 1) {
        // First attempt: direct slug
        slug = baseName;
      } else {
        // Subsequent attempts: append random string
        const randomString = this.generateRandomString(4);
        slug = `${baseName}-${randomString}`;
      }

      // Check if slug is available within this organization
      const existing = await this.prismaService.stores.findFirst({
        where: {
          slug: slug,
        },
      });

      if (!existing) {
        return slug;
      }
    }

    // Fallback to timestamp-based generation
    const timestamp = Date.now().toString(36);
    return `${baseName}-${timestamp}`;
  }

  /**
   * Generate random string for subdomain uniqueness
   */
  private generateRandomString(length: number): string {
    const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
    let result = '';
    for (let i = 0; i < length; i++) {
      result += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return result;
  }

  /**
   * Legacy method for backward compatibility
   */
  private generateSubdomain(orgName: string, appType: string): string {
    const cleanName = orgName
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');
    const timestamp = Date.now().toString(36);
    return `${cleanName}-${timestamp}.${DomainConfigService.getBaseDomain()}`;
  }

  /**
   * Generate slug from name
   */
  private generateSlug(name: string): string {
    return name
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');
  }

  /**
   * Get user settings config
   */
  private async getUserSettingsConfig(userId: number): Promise<any> {
    const settings = await this.prismaService.user_settings.findUnique({
      where: { user_id: userId },
    });
    return settings?.config || {};
  }

  /**
   * Resend verification email for authenticated user
   * This method uses the authenticated user's ID instead of requiring email in body
   * Implements 60-second cooldown to prevent spam
   */
  async resendVerificationEmail(userId: number): Promise<{
    message: string;
    alreadyVerified?: boolean;
    cooldownRemaining?: number;
  }> {
    const user = await this.prismaService.users.findUnique({
      where: { id: userId },
    });

    if (!user) {
      throw new BadRequestException('User not found');
    }

    if (user.email_verified) {
      return {
        message: 'Este email ya ha sido verificado anteriormente.',
        alreadyVerified: true,
      };
    }

    // Check cooldown using onboarding state table
    const COOLDOWN_SECONDS = 60;
    if (user.organization_id) {
      const onboardingState =
        await this.prismaService.organization_onboarding_state.findUnique({
          where: { organization_id: user.organization_id },
        });

      if (onboardingState?.last_resend_at) {
        const lastResend = new Date(onboardingState.last_resend_at).getTime();
        const now = Date.now();
        const elapsed = Math.floor((now - lastResend) / 1000);

        if (elapsed < COOLDOWN_SECONDS) {
          return {
            message: `Por favor espera ${COOLDOWN_SECONDS - elapsed} segundos antes de reenviar`,
            cooldownRemaining: COOLDOWN_SECONDS - elapsed,
          };
        }
      }
    }

    // Invalidar tokens anteriores
    await this.globalPrisma.email_verification_tokens.updateMany({
      where: { user_id: userId, verified: false },
      data: { verified: true },
    });

    // Crear nuevo token
    const token = this.generateRandomToken();
    const expiresAt = new Date();
    expiresAt.setHours(expiresAt.getHours() + 24);

    await this.globalPrisma.email_verification_tokens.create({
      data: {
        user_id: userId,
        token,
        expires_at: expiresAt,
      },
    });

    // Obtener organization slug para el vLink
    let organizationSlug: string | undefined;
    if (user.organization_id) {
      const organization = await this.prismaService.organizations.findUnique({
        where: { id: user.organization_id },
        select: { slug: true },
      });
      organizationSlug = organization?.slug;

      // Update last_resend_at in onboarding state
      await this.prismaService.organization_onboarding_state.upsert({
        where: { organization_id: user.organization_id },
        create: {
          organization_id: user.organization_id,
          last_resend_at: new Date(),
          email_verification_sent_at: new Date(),
        },
        update: {
          last_resend_at: new Date(),
          email_verification_sent_at: new Date(),
        },
      });
    }

    // Enviar email usando EmailService
    await this.emailService.sendVerificationEmail(
      user.email,
      token,
      user.first_name,
      organizationSlug,
    );

    return {
      message: 'Email de verificación enviado',
      alreadyVerified: false,
    };
  }

  /**
   * Generate random token for email verification
   */
  private generateRandomToken(): string {
    return require('crypto').randomBytes(32).toString('hex');
  }

  /**
   * Save wizard draft data for a specific step
   * Called on each step navigation to persist state
   */
  async saveWizardDraft(
    userId: number,
    step: string,
    data: any,
  ): Promise<void> {
    const user = await this.prismaService.users.findUnique({
      where: { id: userId },
      select: { organization_id: true },
    });

    if (!user?.organization_id) {
      throw new BadRequestException('User has no organization');
    }

    const updateData: any = {
      updated_at: new Date(),
    };

    switch (step) {
      case 'user':
        updateData.user_data_draft = data;
        break;
      case 'organization':
        updateData.organization_data_draft = data;
        break;
      case 'store':
        updateData.store_data_draft = data;
        break;
      case 'app_config':
        updateData.app_config_draft = data;
        break;
    }

    await this.prismaService.organization_onboarding_state.upsert({
      where: { organization_id: user.organization_id },
      create: {
        organization_id: user.organization_id,
        current_step: 1,
        ...updateData,
      },
      update: updateData,
    });
  }

  /**
   * Get wizard draft data for a specific step
   */
  async getWizardDraft(userId: number, step: string): Promise<any> {
    const user = await this.prismaService.users.findUnique({
      where: { id: userId },
      select: { organization_id: true },
    });

    if (!user?.organization_id) {
      return null;
    }

    const state =
      await this.prismaService.organization_onboarding_state.findUnique({
        where: { organization_id: user.organization_id },
      });

    if (!state) return null;

    switch (step) {
      case 'user':
        return state.user_data_draft;
      case 'organization':
        return state.organization_data_draft;
      case 'store':
        return state.store_data_draft;
      case 'app_config':
        return state.app_config_draft;
      default:
        return null;
    }
  }

  /**
   * Update current step in wizard state
   */
  async updateWizardStep(userId: number, step: number): Promise<void> {
    const user = await this.prismaService.users.findUnique({
      where: { id: userId },
      select: { organization_id: true },
    });

    if (!user?.organization_id) {
      return;
    }

    await this.prismaService.organization_onboarding_state.upsert({
      where: { organization_id: user.organization_id },
      create: {
        organization_id: user.organization_id,
        current_step: step,
      },
      update: {
        current_step: step,
        updated_at: new Date(),
      },
    });
  }

  /**
   * Create default ORG_ADMIN role for the organization creator
   * Assigns full org-level permissions
   */
  async createDefaultOrgAdminRole(
    organizationId: number,
    creatorUserId: number,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    // `tx` (opcional): cliente de una transacción en curso (`setupApiPartner`).
    const db = tx ?? this.prismaService;
    // Check if role already exists
    const existingRole = await db.roles.findFirst({
      where: {
        name: 'ORG_ADMIN',
        organization_id: organizationId,
      },
    });

    if (existingRole) {
      // Role already exists, just assign it to the user
      await this.assignRoleToUser(creatorUserId, existingRole.id, tx);
      return;
    }

    // Get all system permissions for org-level access.
    // Vendix Platform (candado 3): `platform:*` también es de sistema pero
    // pertenece solo a la org plataforma; ningún ORG_ADMIN nuevo lo recibe.
    // QUI-771: lo mismo con `superadmin:*` (de sistema desde esa migración):
    // es exclusivo del súper administrador.
    const allPermissions = await db.permissions.findMany({
      where: {
        is_system_permission: true,
        NOT: [
          { name: { startsWith: PLATFORM_PERMISSION_PREFIX } },
          { name: { startsWith: SUPERADMIN_PERMISSION_PREFIX } },
        ],
      },
    });

    // Create the ORG_ADMIN role
    const orgAdminRole = await db.roles.create({
      data: {
        name: 'ORG_ADMIN',
        description: 'Administrador de Organización con permisos completos',
        is_system_role: false,
        organization_id: organizationId,
      },
    });

    // Create role permissions for all system permissions
    if (allPermissions.length > 0) {
      await db.role_permissions.createMany({
        data: allPermissions.map((perm) => ({
          role_id: orgAdminRole.id,
          permission_id: perm.id,
          granted: true,
        })),
      });
    }

    // Assign the role to the creator user
    await this.assignRoleToUser(creatorUserId, orgAdminRole.id, tx);
  }

  /**
   * Assign a role to a user.
   *
   * QUI-72 — Alcance: ORG-WIDE (`store_id: null`).
   *
   * El único llamador es `createDefaultOrgAdminRole`, que crea el rol
   * `ORG_ADMIN` de la organización y se lo asigna a su creador. Por definición
   * ese rol gobierna la organización entera, no una tienda — y en este punto
   * del onboarding puede que todavía no exista ninguna tienda a la que atarlo.
   *
   * Se delega en `UserRoleAssignmentService.ensureAssignmentUnchecked`: es
   * aprovisionamiento del sistema (no hay actor humano cuyo nivel validar) y
   * centraliza la idempotencia. Sustituye al `findUnique({ user_id_role_id })`
   * anterior, que dejó de existir cuando `store_id` entró al unique compuesto.
   */
  private async assignRoleToUser(
    userId: number,
    roleId: number,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    await this.userRoleAssignment.ensureAssignmentUnchecked(
      {
        user_id: userId,
        role_id: roleId,
        store_id: null,
      },
      tx,
    );
  }
}
