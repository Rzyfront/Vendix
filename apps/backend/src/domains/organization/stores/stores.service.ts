import {
  Inject,
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  Logger,
  Optional,
} from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  STORE_SETTINGS_UPDATED_EVENT,
  type StoreSettingsUpdatedEvent,
} from '@common/constants/store-settings-events';
import type { Cache } from 'cache-manager';
import { OrganizationPrismaService } from '../../../prisma/services/organization-prisma.service';
import {
  CreateStoreDto,
  UpdateStoreDto,
  StoreQueryDto,
  UpdateStoreSettingsDto,
  StoreDashboardDto,
} from './dto';
import { Prisma } from '@prisma/client';
import slugify from 'slugify';
import { RequestContextService } from '@common/context/request-context.service';
import {
  DomainGeneratorHelper,
  DomainContext,
} from '../../../common/helpers/domain-generator.helper';
import { BrandingGeneratorHelper } from '../../../common/helpers/branding-generator.helper';
import { getDefaultStoreSettings } from '../../store/settings/defaults/default-store-settings';
import {
  isHomePanelSettings,
  suggestHomePanelSettings,
} from '../../../common/access/home-panels';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { StoreSettings } from '../../store/settings/interfaces/store-settings.interface';
import { StoreBootstrapHelper } from '@common/helpers/store-bootstrap.helper';
import {
  StoreSlugAvailability,
  assertStoreSlugAvailable,
  checkStoreSlugAvailability,
  isStoreSlugUniqueViolation,
} from '@common/helpers/store-slug.helper';
import { SubscriptionTrialService } from '../../store/subscriptions/services/subscription-trial.service';
import { StaffProvisioningService } from '@common/services/staff-provisioning.service';
import { PwaCacheService } from '@common/services/pwa-cache.service';
import { ensureDefaultStoreHomeApp } from '../../store/apps/store-home/store-home-default';
import { SAFE_USER_SELECT } from '@common/utils/safe-user-select.util';
import { keepStoredPanelOrder } from '@common/utils/panel-order.util';
import { VENDIX_BRAND_COLORS } from '@common/constants/vendix-brand-colors';

// Aggregated store dashboards tolerate 1-2 min of staleness → short TTL (ms).
const STORE_DASHBOARD_CACHE_TTL_MS = 120_000;

@Injectable()
export class StoresService {
  private readonly logger = new Logger(StoresService.name);

  constructor(
    private prisma: OrganizationPrismaService,
    private domainGeneratorHelper: DomainGeneratorHelper,
    private brandingGeneratorHelper: BrandingGeneratorHelper,
    private storeBootstrapHelper: StoreBootstrapHelper,
    private readonly subscriptionTrialService: SubscriptionTrialService,
    private readonly staffProvisioning: StaffProvisioningService,
    private readonly pwaCache: PwaCacheService,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
    // Optional: without the event bus (unit tests) the save is the same.
    @Optional() private readonly eventEmitter?: EventEmitter2,
  ) {}

  // ... (lines 27-465 remain unchanged, I will use MultiReplace to target specific blocks)

  async checkCode(code: string): Promise<boolean> {
    const organization_id = RequestContextService.getOrganizationId();
    if (!code) return false;
    const store = await this.prisma.stores.findFirst({
      where: { store_code: code, organization_id },
    });
    return !!store;
  }

  /**
   * QUI-1003 — disponibilidad en vivo del slug para el modal «Editar Tienda»
   * de la organización (al crear, el slug se deriva del nombre: decisión 25A).
   * `excludeStoreId` sólo aplica a una tienda de esta organización (el cliente
   * es scoped): un id ajeno se ignora, así que su slug cuenta como ocupado
   * igual que el de cualquier otra tienda.
   */
  async checkSlugAvailability(
    slug: string,
    excludeStoreId?: number,
  ): Promise<StoreSlugAvailability> {
    const organization_id = RequestContextService.getOrganizationId();
    if (!organization_id) {
      throw new BadRequestException('Organization context is required');
    }
    const visible = excludeStoreId
      ? await this.prisma.stores.findFirst({
          where: { id: excludeStoreId },
          select: { id: true },
        })
      : null;
    return checkStoreSlugAvailability(this.prisma.stores, {
      organization_id,
      store_id: visible ? excludeStoreId : undefined,
      slug,
    });
  }

  async create(createStoreDto: CreateStoreDto) {
    // Obtener organization_id del contexto
    const organization_id = RequestContextService.getOrganizationId();
    const user_id = RequestContextService.getContext()?.user_id;

    if (!organization_id) {
      throw new BadRequestException('Organization context is required');
    }

    // QUI-1003 · decisión 25A (3-dic): al crear, el slug se deriva SIEMPRE del
    // nombre (`slugify` translitera tildes y ñ) y el `slug` del DTO se ignora,
    // así la app móvil sigue creando igual que antes. El slug sólo se cambia
    // después, al editar, con la verificación de disponibilidad.
    const slug = slugify(createStoreDto.name, { lower: true, strict: true });

    // Pre-check for slug conflict so we surface a clear error before the
    // transaction opens. The helper also re-checks via P2002 as a safety
    // net inside the atomic section.
    const existingStore = await this.prisma.stores.findFirst({
      where: { slug },
    });
    if (existingStore) {
      throw new ConflictException(
        'Store slug already exists in this organization',
      );
    }

    // Extract settings, address and operating_hours from DTO and remove from main store data
    const {
      settings,
      address,
      operating_hours,
      organization_id: _ignored,
      ...storeData
    } = createStoreDto as any;

    // Atomic store bootstrap:
    //  1. stores + optional addresses + inventory_locations (via helper)
    //  2. default domain_settings (STORE_ADMIN landing)
    //  3. optional store_settings
    // If any step fails the whole transaction rolls back — no orphan stores,
    // no orphan domains, no stores with default_location_id = NULL.
    const storeId: number = await (this.prisma as any).$transaction(
      async (tx: Prisma.TransactionClient) => {
        // 1) store + default inventory_location (atomic within this tx)
        const { store } =
          await this.storeBootstrapHelper.createStoreWithDefaultLocation(
            {
              organization_id,
              store_data: {
                name: storeData.name,
                slug,
                store_type: storeData.store_type,
                timezone: storeData.timezone ?? null,
                manager_user_id: storeData.manager_user_id ?? null,
                store_code: storeData.store_code ?? null,
                logo_url: storeData.logo_url ?? null,
                industries: storeData.industries,
                is_active: storeData.is_active ?? true,
              },
              address_data: address
                ? {
                    address_line1: (address.address_line1 ?? address.street ?? '').trim(),
                    address_line2: address.address_line2 ?? null,
                    city: (address.city ?? '').trim(),
                    state_province: (address.state_province ?? address.state ?? '').trim() || null,
                    postal_code: (address.postal_code ?? address.zipCode ?? '').trim() || null,
                    country_code: ((address.country_code ?? address.country ?? 'CO').trim().length === 2
                      ? (address.country_code ?? address.country ?? 'CO').trim().toUpperCase()
                      : ((address.country_code ?? address.country ?? '').trim().toLowerCase() === 'colombia' ? 'CO' : 'CO')),
                    phone_number: address.phone_number ?? null,
                    type: 'store_physical',
                    is_primary: true,
                  }
                : undefined,
            },
            tx,
          );

        // 1.b) CD7 — si se asignó un manager, garantizar su MEMBRESÍA en la
        //      tienda. Hasta ahora solo se escribía el puntero
        //      `stores.manager_user_id` (arriba, en store_data) sin crear la
        //      relación `store_users`, dejando al manager sin acceso real
        //      (violación de CD7). Se provisiona DENTRO de la misma tx para
        //      que sea atómico con la creación de la tienda.
        if (storeData.manager_user_id != null) {
          const manager = await tx.users.findUnique({
            where: { id: storeData.manager_user_id },
            include: { user_roles: { include: { roles: true } } },
          });

          if (!manager || manager.organization_id !== organization_id) {
            // Evita membresía cross-tenant: si el manager no existe o
            // pertenece a otra organización, NO provisionamos (el puntero
            // stores.manager_user_id ya quedó escrito como hoy).
            this.logger.warn(
              `create(): manager_user_id=${storeData.manager_user_id} no existe o no pertenece a la organización ${organization_id}; se omite la provisión de membresía.`,
            );
          } else {
            const roleNames = manager.user_roles
              .map((ur) => ur.roles?.name)
              .filter(Boolean) as string[];
            const high =
              StaffProvisioningService.hasHighPrivilege(roleNames);

            if (high) {
              // Alto privilegio (owner/admin/super_admin): solo aseguramos la
              // membresía; NO degradamos su rol/app_type ni pisamos su
              // main_store existente.
              await this.staffProvisioning.provisionStaffMembership(tx, {
                userId: manager.id,
                storeId: store.id,
                organizationId: organization_id,
                setAppType: false,
                setMainStore: 'if-empty',
              });
            } else {
              // Usuario estándar: se convierte en manager de esta tienda.
              await this.staffProvisioning.provisionStaffMembership(tx, {
                userId: manager.id,
                storeId: store.id,
                organizationId: organization_id,
                roleName: 'manager',
                appType: 'STORE_ADMIN',
                setMainStore: true,
              });
            }
          }
        }

        // 2) domain_settings (STORE_ADMIN: {slug}-store.vendix.com)
        await this.createStoreDomain(store.id, store.slug, tx);

        // 3) optional store_settings from DTO
        //    Mirror `industries` into `settings.general.industries` so the
        //    JSON mirror stays in sync with the `stores.industries` column
        //    written by the helper (several frontend readers consult
        //    store_settings.general.industries, not the column). Same
        //    pattern as OnboardingWizardService.setupStore().
        const mergedSettings = { ...(settings ?? {}) };
        if (storeData.industries?.length) {
          mergedSettings.general = {
            ...(mergedSettings.general ?? {}),
            industries: storeData.industries,
          };
          // QUI-967 — a new store opens on the panel suggested for its
          // industries unless the payload already chose a valid one (this
          // `settings` payload is free-form, so it is checked here).
          mergedSettings.home_panel = isHomePanelSettings(
            mergedSettings.home_panel,
          )
            ? mergedSettings.home_panel
            : suggestHomePanelSettings(storeData.industries);
        } else if (
          mergedSettings.home_panel !== undefined &&
          !isHomePanelSettings(mergedSettings.home_panel)
        ) {
          // Without industries there is nothing to suggest: an invalid panel
          // from the free-form payload is dropped (the store keeps the Resumen).
          delete mergedSettings.home_panel;
        }
        if (Object.keys(mergedSettings).length > 0) {
          await tx.store_settings.create({
            data: {
              store_id: store.id,
              settings: mergedSettings,
            },
          });
        }

        // 4) optional operating_hours — update store record directly
        if (operating_hours) {
          await tx.stores.update({
            where: { id: store.id },
            data: { operating_hours: operating_hours },
          });
        }

        // 5) auto-trial bootstrap (one-shot per organization). Runs INSIDE
        //    this tx so the FOR UPDATE lock on organizations and the
        //    has_consumed_trial flip commit atomically with the store. If
        //    the org has already consumed its trial or no default plan is
        //    configured, the service returns null silently and the store
        //    creation continues without a subscription.
        await this.subscriptionTrialService.createTrialForStore(
          store.id,
          organization_id,
          tx,
        );

        return store.id;
      },
    );

    // Final fetch AFTER the transaction so the response includes all
    // side-effects (settings, addresses, domain-derived counts, etc.).
    return this.prisma.stores.findUnique({
      where: { id: storeId },
      include: {
        organizations: { select: { id: true, name: true, slug: true } },
        addresses: true,
        store_settings: true,
        _count: { select: { products: true, orders: true, store_users: true } },
      },
    });
  }

  async findAll(query: StoreQueryDto) {
    const { page = 1, limit = 10, search, store_type, is_active } = query;
    const skip = (page - 1) * limit;

    const where: Prisma.storesWhereInput = {
      ...(search && {
        OR: [
          { name: { contains: search, mode: 'insensitive' } },
          { store_code: { contains: search, mode: 'insensitive' } },
        ],
      }),
      ...(store_type && { store_type }),
      // Default to only active stores if is_active is not specified
      ...(is_active !== undefined ? { is_active } : { is_active: true }),
    };

    const [stores, total] = await Promise.all([
      this.prisma.stores.findMany({
        where,
        skip,
        take: limit,
        include: {
          organizations: { select: { id: true, name: true, slug: true } },
          addresses: { where: { is_primary: true } },
          _count: {
            select: { products: true, orders: true, store_users: true },
          },
        },
        orderBy: { created_at: 'desc' },
      }),
      this.prisma.stores.count({ where }),
    ]);

    return {
      data: stores,
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  async findOne(id: number) {
    const store = await this.prisma.stores.findUnique({
      where: { id },
      include: {
        organizations: true,
        addresses: true,
        store_settings: true,
        store_users: { include: { user: { select: SAFE_USER_SELECT } } },
        _count: {
          select: {
            products: true,
            orders: true,
            categories: true,
            store_users: true,
          },
        },
      },
    });

    if (!store) {
      throw new VendixHttpException(ErrorCodes.ORG_STORE_001);
    }
    return store;
  }

  async update(id: number, updateStoreDto: UpdateStoreDto) {
    const existing = await this.findOne(id);

    // Extract settings, address and operating_hours from DTO
    const { settings, address, operating_hours, ...storeData } =
      updateStoreDto as any;

    // QUI-1003 — el slug se valida ANTES de abrir la transacción (falla
    // rápido con un error claro) y otra vez dentro, antes de escribir. Cambiar
    // el slug sólo toca `stores.slug`: los dominios no se renombran, crean ni
    // borran (se gestionan aparte en Ajustes → Dominios).
    let slugChanged = false;
    if (storeData.slug !== undefined) {
      const trimmed =
        typeof storeData.slug === 'string' ? storeData.slug.trim() : '';
      if (trimmed === existing.slug) {
        delete storeData.slug;
      } else {
        storeData.slug = await assertStoreSlugAvailable(this.prisma.stores, {
          organization_id: existing.organization_id,
          store_id: id,
          slug: storeData.slug,
        });
        slugChanged = true;
      }
    }

    // Handle operating_hours: update store.operating_hours
    if (operating_hours !== undefined) {
      storeData.operating_hours = operating_hours;
    }

    // QUI-1003 r4 — settings, dirección y `stores` se escriben en UNA
    // transacción: un 409 por el slug (o cualquier fallo) revierte todo y no
    // deja el guardado a medias. El cliente de la transacción no lleva el scope
    // de organización, así que cada escritura filtra por la tienda `id`, que
    // `findOne` ya comprobó que es de esta organización.
    let updated;
    try {
      updated = await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        // Se vuelve a validar dentro de la transacción, justo antes de
        // escribir: acorta la ventana con otra tienda que tome el mismo slug.
        // El índice único `(organization_id, slug)` cierra el resto (P2002).
        if (slugChanged) {
          await assertStoreSlugAvailable(tx.stores, {
            organization_id: existing.organization_id,
            store_id: id,
            slug: storeData.slug,
          });
        }

        // Update store settings if provided. Mirror `industries` into
        // `settings.general.industries` to keep the JSON mirror in sync with
        // the `stores.industries` column (same pattern as create()).
        // QUI-983: merge over the STORED settings, section by section (same
        // pattern as SettingsService.updateSettings). Building the JSON from the
        // DTO alone wiped fiscal_data, invoicing, pos, general.timezone, etc.
        if (settings || storeData.industries?.length) {
          // Lock the row like `updateStoreSettings` and the notice flows do
          // (QUI-1196): a flow saved meanwhile is not lost under READ COMMITTED.
          await tx.$queryRaw`SELECT 1 FROM store_settings WHERE store_id = ${id} FOR UPDATE`;
          const current = await tx.store_settings.findUnique({
            where: { store_id: id },
            select: { settings: true },
          });
          const mergedSettings = this.mergeSettingsSections(
            current?.settings,
            settings,
          );
          if (storeData.industries?.length) {
            mergedSettings.general = {
              ...(mergedSettings.general ?? {}),
              industries: storeData.industries,
            };
          }
          await tx.store_settings.upsert({
            where: { store_id: id },
            update: { settings: mergedSettings },
            create: { store_id: id, settings: mergedSettings },
          });
        }

        // Handle address: upsert primary address for the store
        if (address) {
          const orgId = existing.organization_id;
          const line1 = (address.address_line1 ?? address.street ?? '').trim();
          const city = (address.city ?? '').trim();
          const stateProv = (address.state_province ?? address.state ?? '').trim() || null;
          const postCode = (address.postal_code ?? address.zipCode ?? '').trim() || null;
          const countryRaw = (address.country_code ?? address.country ?? 'CO').trim();
          const countryCode = countryRaw.length === 2
            ? countryRaw.toUpperCase()
            : (countryRaw.toLowerCase() === 'colombia' ? 'CO' : 'CO');

          if (line1 && city) {
            const existingPrimary =
              (await tx.addresses.findFirst({
                where: { store_id: id, is_primary: true },
              })) ||
              (await tx.addresses.findFirst({
                where: { store_id: id, type: 'store_physical' },
              }));

            if (existingPrimary) {
              await tx.addresses.update({
                where: { id: existingPrimary.id },
                data: {
                  address_line1: line1,
                  address_line2: address.address_line2 ?? null,
                  city,
                  state_province: stateProv,
                  postal_code: postCode,
                  country_code: countryCode,
                  phone_number: address.phone_number ?? null,
                  type: 'store_physical',
                  is_primary: true,
                },
              });
            } else {
              await tx.addresses.create({
                data: {
                  store_id: id,
                  organization_id: orgId,
                  address_line1: line1,
                  address_line2: address.address_line2 ?? null,
                  city,
                  state_province: stateProv,
                  postal_code: postCode,
                  country_code: countryCode,
                  phone_number: address.phone_number ?? null,
                  type: 'store_physical',
                  is_primary: true,
                },
              });
            }
          }
        }

        return tx.stores.update({
          where: { id },
          data: { ...storeData, updated_at: new Date() },
          include: {
            organizations: true,
            addresses: true,
            store_settings: true,
          },
        });
      });
    } catch (error) {
      // Carrera: otra tienda tomó el slug entre el pre-check y la escritura.
      if (slugChanged && isStoreSlugUniqueViolation(error)) {
        throw new VendixHttpException(ErrorCodes.STORE_SLUG_TAKEN);
      }
      throw error;
    }

    // `stores.logo_url` alimenta el ícono instalable y `stores.name` el nombre
    // del manifest; ambos se cachean en S3 + Redis y no se re-derivan solos.
    if (storeData.logo_url !== undefined || storeData.name !== undefined) {
      await this.pwaCache.invalidateStore(id);
    }
    if (settings || storeData.industries?.length) {
      this.eventEmitter?.emit(STORE_SETTINGS_UPDATED_EVENT, {
        store_id: id,
      } satisfies StoreSettingsUpdatedEvent);
    }

    return updated;
  }

  async remove(id: number) {
    await this.findOne(id);
    const activeOrders = await this.prisma.orders.count({
      where: {
        store_id: id,
        state: { in: ['created', 'pending_payment', 'processing', 'shipped'] },
      },
    });
    if (activeOrders > 0) {
      throw new BadRequestException('Cannot delete store with active orders');
    }

    // Soft delete: Deactivate the store instead of physically deleting it
    // This preserves all relationships and data integrity
    return this.prisma.stores.update({
      where: { id },
      data: {
        is_active: false,
        updated_at: new Date(),
      },
      include: { organizations: true, addresses: true, store_settings: true },
    });
  }

  /**
   * Section-level merge of a settings patch over the stored settings JSON:
   * each top-level section keeps its stored keys and takes the patch keys
   * on top. Non-object values in the patch replace the stored value.
   */
  private mergeSettingsSections(
    stored: unknown,
    patch: Record<string, any> | undefined,
  ): Record<string, any> {
    const isPlainObject = (v: unknown): v is Record<string, any> =>
      typeof v === 'object' && v !== null && !Array.isArray(v);

    const merged: Record<string, any> = isPlainObject(stored)
      ? { ...stored }
      : {};
    for (const [section, value] of Object.entries(patch ?? {})) {
      merged[section] =
        isPlainObject(value) && isPlainObject(merged[section])
          ? { ...merged[section], ...value }
          : value;
    }
    // QUI-1392: el orden del panel solo cambia por su propia entrada.
    keepStoredPanelOrder(merged, stored);
    return merged;
  }

  async updateStoreSettings(
    storeId: number,
    settingsDto: UpdateStoreSettingsDto,
  ) {
    await this.findOne(storeId);
    // PATCH by key (QUI-1196): a section or a key the request does not carry
    // keeps what is stored, so a modal opened before a notice flow saved its
    // bound setting (`notifications.low_stock_alerts`) does not bring the old
    // value back. The row is locked like the notice flows do
    // (`NotificationFlowsService.writeSettings`), so two writers never merge
    // over the same stale copy.
    // The store's own settings PATCH (`store/stores/stores.service.ts`) and
    // the super-admin one still replace what they receive, but keep the
    // flow-bound keys the request leaves out
    // (`keepNotificationFlowSettingsNotSent`); this one merges every key.
    const saved = await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.$queryRaw`SELECT 1 FROM store_settings WHERE store_id = ${storeId} FOR UPDATE`;
      const current = await tx.store_settings.findUnique({
        where: { store_id: storeId },
        select: { settings: true },
      });
      const settings = this.mergeSettingsSections(
        current?.settings,
        settingsDto.settings as Record<string, any>,
      ) as Prisma.InputJsonValue;
      return tx.store_settings.upsert({
        where: { store_id: storeId },
        update: { settings, updated_at: new Date() },
        create: { store_id: storeId, settings },
      });
    });
    // The notice flows cache the default sound and the switches bound to
    // these settings: drop that copy now, not after its TTL (QUI-1196).
    this.eventEmitter?.emit(STORE_SETTINGS_UPDATED_EVENT, {
      store_id: storeId,
    } satisfies StoreSettingsUpdatedEvent);
    return saved;
  }

  async getStoreSettings(storeId: number) {
    // Obtener datos de la tienda desde la tabla stores
    const store = await this.prisma.stores.findUnique({
      where: { id: storeId },
      select: {
        id: true,
        name: true,
        logo_url: true,
        store_type: true,
        timezone: true,
        organization_id: true,
      },
    });

    if (!store) {
      throw new VendixHttpException(ErrorCodes.ORG_STORE_001);
    }

    const storeSettings = await this.prisma.store_settings.findUnique({
      where: { store_id: storeId },
    });

    // Get domain config for the app section
    const domainConfig = await this.getDomainConfig(storeId);
    const branding = domainConfig?.branding || {};

    // Mapear colores del dominio a la estructura de AppSettings
    const primaryColor = branding.primary_color || VENDIX_BRAND_COLORS.primary;
    const secondaryColor =
      branding.secondary_color ||
      branding.surface_color ||
      VENDIX_BRAND_COLORS.secondary;
    const accentColor = branding.accent_color || VENDIX_BRAND_COLORS.accent;
    const theme =
      branding.theme === 'light' ? 'default' : branding.theme || 'default';

    if (!storeSettings || !storeSettings.settings) {
      return {
        ...getDefaultStoreSettings(),
        general: {
          ...getDefaultStoreSettings().general,
          name: store?.name,
          logo_url: store?.logo_url,
          store_type: store?.store_type,
          timezone:
            store?.timezone || getDefaultStoreSettings().general.timezone,
        },
        app: {
          name: branding.name || store?.name || 'Vendix',
          primary_color: primaryColor,
          secondary_color: secondaryColor,
          accent_color: accentColor,
          theme: theme,
          logo_url: branding.logo_url || store?.logo_url,
          favicon_url: branding.favicon_url,
        },
      };
    }

    // Merge existing settings with store data and app config from domain
    const settings = storeSettings.settings as any as StoreSettings;
    return {
      ...settings,
      general: {
        ...settings.general,
        name: store?.name,
        logo_url: store?.logo_url,
        store_type: store?.store_type,
        timezone: store?.timezone || settings.general?.timezone,
      },
      app: {
        name: branding.name || store?.name || 'Vendix',
        primary_color: primaryColor,
        secondary_color: secondaryColor,
        accent_color: accentColor,
        theme: theme,
        logo_url: branding.logo_url || store?.logo_url,
        favicon_url: branding.favicon_url,
      },
    };
  }

  async resetStoreSettings(storeId: number) {
    await this.findOne(storeId);

    // Delete existing settings
    await this.prisma.store_settings
      .delete({
        where: { store_id: storeId },
      })
      .catch(() => {
        // Ignore if settings don't exist
      });
    // The notice flows cache the switches bound to these settings: drop that
    // copy so the defaults apply now, not after its TTL (QUI-1196).
    this.eventEmitter?.emit(STORE_SETTINGS_UPDATED_EVENT, {
      store_id: storeId,
    } satisfies StoreSettingsUpdatedEvent);

    // Return default settings with store data and branding
    return this.getStoreSettings(storeId);
  }

  /**
   * Gets the domain configuration for a store.
   * Prioritizes the primary domain, falls back to any domain associated with the store.
   *
   * @param storeId - Store ID
   * @returns Domain config object or empty object if no domain found
   */
  private async getDomainConfig(storeId: number): Promise<any> {
    // Try to find primary domain first
    const domain = await this.prisma.domain_settings.findFirst({
      where: {
        store_id: storeId,
        is_primary: true,
      },
      select: { config: true },
    });

    // If no primary domain, try to find any domain associated with the store
    if (!domain) {
      const anyDomain = await this.prisma.domain_settings.findFirst({
        where: { store_id: storeId },
        select: { config: true },
      });
      return anyDomain?.config || {};
    }

    return domain?.config || {};
  }

  async getDashboard(id: number, query: StoreDashboardDto) {
    // The store `id` is a global PK → tenant-unique on its own. The raw
    // date-range inputs capture the period; a request without dates shares a
    // stable key and relies on the short TTL for freshness.
    const from = query.start_date
      ? new Date(query.start_date).toISOString()
      : '_';
    const to = query.end_date ? new Date(query.end_date).toISOString() : '_';
    const cacheKey = `store:dashboard:${id}:${from}:${to}`;
    const cached =
      await this.cache.get<
        Awaited<ReturnType<StoresService['computeDashboard']>>
      >(cacheKey);
    if (cached) return cached;

    const result = await this.computeDashboard(id, query);
    await this.cache.set(cacheKey, result, STORE_DASHBOARD_CACHE_TTL_MS);
    return result;
  }

  private async computeDashboard(id: number, query: StoreDashboardDto) {
    const { start_date, end_date } = query;

    // Default last 30 days
    const startDate =
      start_date || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const endDate = end_date || new Date();

    // Base metrics
    const [
      totalOrdersCount,
      totalRevenue,
      productsLowStockCount,
      activeCustomersCount,
      recentOrders,
      topProducts,
      salesByPeriod,
    ] = await Promise.all([
      // Total orders count in period
      this.prisma.orders.count({
        where: {
          store_id: id,
          created_at: { gte: startDate },
          state: { not: 'cancelled' },
        },
      }),

      // Total revenue
      this.prisma.orders.aggregate({
        where: {
          store_id: id,
          created_at: { gte: startDate },
          state: 'finished',
        },
        _sum: { grand_total: true },
      }),

      // Products with low stock (less than 10 units)
      this.prisma.products.count({
        where: {
          store_id: id,
          state: 'active',
          stock_quantity: { lt: 10, gte: 0 },
        },
      }),

      // Active customers (unique customers who made orders)
      this.prisma.orders
        .findMany({
          where: {
            store_id: id,
            created_at: { gte: startDate },
            state: { not: 'cancelled' },
          },
          select: { customer_id: true },
          distinct: ['customer_id'],
        })
        .then((orders) => orders.length),

      // Recent orders (last 10)
      this.prisma.orders.findMany({
        where: { store_id: id },
        include: {
          addresses_orders_billing_address_idToaddresses: {
            select: { id: true, city: true, country_code: true },
          },
        },
        orderBy: { created_at: 'desc' },
        take: 10,
      }),

      // Top selling products
      this.prisma.order_items.groupBy({
        by: ['product_id', 'product_name'],
        where: {
          orders: {
            store_id: id,
            created_at: { gte: startDate },
            state: { not: 'cancelled' },
          },
        },
        _sum: {
          quantity: true,
          total_price: true,
        },
        orderBy: {
          _sum: {
            quantity: 'desc',
          },
        },
        take: 10,
      }),

      // Sales by day for chart (last 7 days)
      this.prisma.orders.findMany({
        where: {
          store_id: id,
          created_at: { gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) },
          state: 'finished',
        },
        select: {
          created_at: true,
          grand_total: true,
        },
        orderBy: { created_at: 'asc' },
      }),
    ]);

    // Process sales by period for chart
    const salesChart = salesByPeriod.reduce(
      (acc, order) => {
        if (order.created_at) {
          const date = order.created_at.toISOString().split('T')[0];
          if (!acc[date]) acc[date] = 0;
          acc[date] += Number(order.grand_total || 0);
        }
        return acc;
      },
      {} as Record<string, number>,
    );

    return {
      store_id: id,
      metrics: {
        total_orders: totalOrdersCount,
        total_revenue: totalRevenue._sum.grand_total || 0,
        low_stock_products: productsLowStockCount,
        active_customers: activeCustomersCount,
        revenue_today: 0, // Placeholder for more complex calculation
        revenue_this_week: Object.values(salesChart).reduce(
          (sum: number, val: number) => sum + val,
          0,
        ),
        average_order_value:
          totalOrdersCount > 0
            ? Number(totalRevenue._sum.grand_total || 0) / totalOrdersCount
            : 0,
      },
      recent_orders: recentOrders.map((order) => ({
        id: order.id,
        order_number: order.order_number,
        grand_total: order.grand_total,
        state: order.state,
        created_at: order.created_at,
        customer_location:
          order.addresses_orders_billing_address_idToaddresses?.country_code ||
          'Unknown',
      })),
      top_products: topProducts.slice(0, 5).map((item) => ({
        product_id: item.product_id,
        product_name: item.product_name,
        total_sold: item._sum.quantity || 0,
        total_revenue: item._sum.total_price || 0,
      })),
      sales_chart: Object.entries(salesChart).map(([date, total]) => ({
        date,
        total,
      })),
    };
  }

  async getGlobalDashboard() {
    // NOTE: despite the name, these counts are org-scoped by
    // OrganizationPrismaService (`stores` is an org_scoped_model), so the
    // result differs per organization. The cache key MUST include
    // organization_id or one tenant's totals would leak to another. When there
    // is no org context we skip the cache entirely (never a global key).
    const organizationId = RequestContextService.getOrganizationId();
    if (!organizationId) {
      return this.computeGlobalDashboard();
    }
    const cacheKey = `stores:global-dashboard:${organizationId}`;
    const cached =
      await this.cache.get<
        Awaited<ReturnType<StoresService['computeGlobalDashboard']>>
      >(cacheKey);
    if (cached) return cached;

    const result = await this.computeGlobalDashboard();
    await this.cache.set(cacheKey, result, STORE_DASHBOARD_CACHE_TTL_MS);
    return result;
  }

  private async computeGlobalDashboard() {
    // Get all stores counts by status (only active stores count for metrics)
    const [
      totalStores,
      activeStores,
      inactiveStores,
      suspendedStores,
      draftStores,
      totalRevenue,
      totalOrders,
      totalProducts,
    ] = await Promise.all([
      // Total stores count - only active stores
      this.prisma.stores.count({
        where: { is_active: true },
      }),

      // Active stores count
      this.prisma.stores.count({
        where: { is_active: true },
      }),

      // Inactive stores count
      this.prisma.stores.count({
        where: { is_active: false },
      }),

      // Suspended stores (assuming suspended means inactive with specific conditions)
      this.prisma.stores.count({
        where: {
          is_active: false,
          // Add additional conditions if needed for suspended status
        },
      }),

      // Draft stores (assuming draft means recently created but not active)
      this.prisma.stores.count({
        where: {
          is_active: false,
          created_at: {
            gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000), // Last 7 days
          },
        },
      }),

      // Total revenue from all finished orders (only from active stores)
      this.prisma.orders.aggregate({
        where: {
          state: 'finished',
          stores: { is_active: true },
        },
        _sum: { grand_total: true },
      }),

      // Total orders count (excluding cancelled, only from active stores)
      this.prisma.orders.count({
        where: {
          state: { not: 'cancelled' },
          stores: { is_active: true },
        },
      }),

      // Total products count (active products from active stores)
      this.prisma.products.count({
        where: {
          state: 'active',
          stores: { is_active: true },
        },
      }),
    ]);

    return {
      total_stores: totalStores,
      active_stores: activeStores,
      inactive_stores: inactiveStores,
      suspended_stores: suspendedStores,
      draft_stores: draftStores,
      total_revenue: totalRevenue._sum.grand_total || 0,
      total_orders: totalOrders,
      total_products: totalProducts,
    };
  }

  /**
   * Create a domain for a store
   * Generates hostname: {slug}-store.vendix.com
   *
   * Accepts an optional Prisma TransactionClient so the caller can
   * atomically create the domain alongside the store row. When omitted
   * the scoped OrganizationPrismaService is used directly.
   */
  private async createStoreDomain(
    storeId: number,
    storeSlug: string,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    const client: any = tx ?? this.prisma;

    // Get all existing hostnames to check for uniqueness
    const existingDomains = await client.domain_settings.findMany({
      select: { hostname: true, config: true },
    });
    const existingHostnames: Set<string> = new Set(
      existingDomains.map((d: any) => d.hostname as string),
    );

    // Generate unique hostname for store
    const hostname = this.domainGeneratorHelper.generateUnique(
      storeSlug,
      DomainContext.STORE,
      existingHostnames,
    );

    // Get branding config from organization domain if exists
    const orgDomain = existingDomains.find(
      (d: any) =>
        d.config && typeof d.config === 'object' && 'branding' in d.config,
    );
    const orgBranding = orgDomain?.config?.branding || null;

    // Generate standardized branding
    const branding = this.brandingGeneratorHelper.generateBranding({
      name: orgBranding?.name || 'Vendix Store', // Default name if not found
      primaryColor: orgBranding?.primary_color,
      secondaryColor: orgBranding?.secondary_color,
      theme: orgBranding?.theme || 'light',
      logoUrl: orgBranding?.logo_url,
      faviconUrl: orgBranding?.favicon_url,
    });

    // Create domain settings for the store with standardized branding
    const domain = await client.domain_settings.create({
      data: {
        hostname,
        store_id: storeId,
        // El app_type de un dominio `-store` es STORE_HOME (Inicio de tienda,
        // nunca el default VENDIX_LANDING del schema). Se deriva del contexto
        // vía el helper.
        app_type: this.domainGeneratorHelper.appTypeForContext(
          DomainContext.STORE,
        ),
        domain_type: 'store',
        is_primary: true,
        ownership: 'vendix_subdomain',
        status: 'active',
        ssl_status: 'none',
        config: {
          branding: branding,
        },
        created_at: new Date(),
        updated_at: new Date(),
      },
      select: { id: true },
    });

    // La tienda nace con Inicio de tienda publicado en ese dominio, dentro de
    // la misma transacción que la tienda: o se crea todo o nada. `store_apps`
    // no está en el scope de organización: sin tx se usa el cliente base (el
    // store_id viene de la tienda recién creada).
    await ensureDefaultStoreHomeApp(
      tx ?? this.prisma.withoutScope(),
      storeId,
      domain.id,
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
    const existingDomains = await this.prisma.domain_settings.findMany({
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

    // Get store to get the name for branding
    const store = await this.prisma.stores.findUnique({
      where: { id: storeId },
      select: { name: true, organization_id: true },
    });

    // Get branding from org domain to maintain consistency
    // We need to fetch it again or pass it, but effectively fetching from all domains is expensive if we just want one.
    // However, we already fetched `existingDomains` locally (only hostname).
    // Let's fetch the org branding explicitly for better accuracy.
    const orgDomain = await this.prisma.domain_settings.findFirst({
      where: {
        organization_id: store?.organization_id,
        ownership: 'vendix_subdomain',
        domain_type: 'organization',
      },
    });

    const orgBranding = orgDomain?.config?.branding || null;

    // Generate standardized branding for ecommerce
    const branding = this.brandingGeneratorHelper.generateBranding({
      name: store?.name || 'Vendix Shop',
      primaryColor: orgBranding?.primary_color,
      secondaryColor: orgBranding?.secondary_color,
      theme: orgBranding?.theme || 'light',
      logoUrl: orgBranding?.logo_url,
      faviconUrl: orgBranding?.favicon_url,
    });

    // Create domain settings for e-commerce
    await this.prisma.domain_settings.create({
      data: {
        hostname,
        store_id: storeId,
        app_type: 'STORE_ECOMMERCE',
        domain_type: 'ecommerce',
        is_primary: false, // E-commerce domains are not primary (store domain is primary)
        ownership: 'vendix_subdomain',
        status: 'active',
        ssl_status: 'none',
        config: {
          branding: branding,
        },
        created_at: new Date(),
        updated_at: new Date(),
      },
    });

    return hostname;
  }
}
