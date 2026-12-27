import {
  Injectable,
  Logger,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { OrganizationPrismaService } from '../../../prisma/services/organization-prisma.service';
import { UpdateSettingsDto, UpdateOrgInventorySettingsDto } from './dto';
import { RequestContextService } from '@common/context/request-context.service';
import { S3Service } from '@common/services/s3.service';
import { PwaCacheService } from '@common/services/pwa-cache.service';
import { extractS3KeyFromUrl } from '@common/helpers/s3-url.helper';
import {
  OrganizationSettings,
  OrganizationBranding,
  InventoryMode,
  OrganizationInventorySettings,
  OrganizationFiscalData,
} from './interfaces/organization-settings.interface';
import { getDefaultOrganizationInventorySettings } from './defaults/default-organization-settings';
import { getDefaultStoreSettings } from '../../store/settings/defaults/default-store-settings';
import {
  NIT_NOT_SHARED,
  checkSameNit,
  type SameNitCheck,
} from '../../store/invoicing/dian-config/same-organization-nit.util';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { AuditService, AuditResource } from '@common/audit/audit.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { buildTenantFiscalColumns, mergeFiscalData } from '@common/helpers/organization-fiscal-columns.helper';
import {
  buildDianNitChangedWarning,
  type FiscalDataSaveWarning,
  pickIdentityNit,
  resolveCiiu,
  resolveIdentityNit,
} from '@common/helpers/fiscal-identity.helper';
import {
  API_PARTNER_ACCOUNT_TYPE,
  assertApiPartnerNitAvailable,
  lockApiPartnerNit,
} from '@common/helpers/api-partner-nit.helper';
import { Prisma } from '@prisma/client';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  FISCAL_DATA_UPDATED_EVENT,
  FiscalCalendarSummary,
  FiscalDataUpdatedEvent,
  VatCalendarChangeDecision,
  pickFiscalCalendarSummary,
} from '@common/constants/fiscal-data-events';

@Injectable()
export class SettingsService {
  private readonly logger = new Logger(SettingsService.name);

  constructor(
    private prisma: OrganizationPrismaService,
    private auditService: AuditService,
    private s3Service: S3Service,
    private fiscalScope: FiscalScopeService,
    private pwaCache: PwaCacheService,
    // Opcional: sin bus de eventos (tests unitarios) el guardado sigue igual y
    // el calendario tributario simplemente no corre.
    @Optional() private eventEmitter?: EventEmitter2,
  ) {}

  async findOne() {
    const settings = await this.prisma.organization_settings.findFirst();
    if (!settings) {
      throw new VendixHttpException(ErrorCodes.ORG_FIND_001);
    }
    return {
      ...settings,
      settings: await this.signSettingsAssets(settings.settings),
    };
  }

  async update(updateDto: UpdateSettingsDto) {
    const existing = await this.prisma.organization_settings.findFirst();
    const settingsForStorage = this.sanitizeSettingsAssets(
      updateDto.settings ?? ((existing?.settings as Record<string, any>) || {}),
    );
    let result: any;

    if (existing) {
      result = await this.prisma.organization_settings.update({
        where: { id: existing.id },
        data: { settings: settingsForStorage, updated_at: new Date() },
      });
    } else {
      const context = RequestContextService.getContext();
      if (!context?.organization_id) {
        throw new VendixHttpException(ErrorCodes.ORG_CONTEXT_001);
      }

      result = await this.prisma.organization_settings.create({
        data: {
          settings: settingsForStorage,
          organization_id: context.organization_id,
        },
      });
    }

    // The installable app icon and the manifest are derived from this branding
    // and cached in S3 + Redis. Without this drop the ORG_LANDING / ORG_ADMIN
    // PWA keeps the previous logo indefinitely (see PwaCacheService).
    if (
      this.brandingAffectsPwa(
        existing?.settings as Record<string, any> | undefined,
        settingsForStorage,
      )
    ) {
      await this.pwaCache.invalidateOrganization(result.organization_id);
    }

    return {
      ...result,
      settings: await this.signSettingsAssets(result.settings),
    };
  }

  /**
   * Whether the branding fields the manifest and the app icon are built from
   * actually changed. Compared field by field instead of invalidating on every
   * settings write: this endpoint also carries inventory, fiscal and panel_ui
   * sections, and each needless invalidation costs a re-derivation of four PNGs
   * for the tenant's next visitor.
   */
  private brandingAffectsPwa(
    before: Record<string, any> | undefined,
    after: Record<string, any>,
  ): boolean {
    const read = (settings: Record<string, any> | undefined) => {
      const branding = settings?.['branding'] ?? {};
      return [
        branding['logo_url'],
        branding['favicon_url'],
        branding['primary_color'],
      ].join('|');
    };

    return read(before) !== read(after);
  }

  /**
   * Update branding configuration
   * Source of truth: organization_settings.settings.branding
   */
  async updateBranding(brandingDto: Partial<OrganizationBranding>) {
    const existing = await this.prisma.organization_settings.findFirst();
    const currentSettings = (existing?.settings as OrganizationSettings) || {
      branding: {} as OrganizationBranding,
    };

    const updatedSettings: OrganizationSettings = {
      ...currentSettings,
      branding: {
        ...currentSettings.branding,
        ...brandingDto,
      },
    };

    return this.update({ settings: updatedSettings as any });
  }

  /**
   * Get branding configuration
   * Source of truth: organization_settings.settings.branding
   */
  async getBranding(): Promise<OrganizationBranding | null> {
    try {
      const settings = await this.findOne();
      const orgSettings = settings.settings as OrganizationSettings;
      return orgSettings?.branding || null;
    } catch {
      return null;
    }
  }

  private sanitizeSettingsAssets(
    settings: Record<string, any>,
  ): Record<string, any> {
    const sanitized = { ...settings };
    const branding = sanitized['branding'];

    if (branding && typeof branding === 'object') {
      sanitized['branding'] = {
        ...branding,
        ...(Object.prototype.hasOwnProperty.call(branding, 'logo_url') && {
          logo_url: this.sanitizeAssetUrl(branding['logo_url']),
        }),
        ...(Object.prototype.hasOwnProperty.call(branding, 'favicon_url') && {
          favicon_url: this.sanitizeAssetUrl(branding['favicon_url']),
        }),
      };
    }

    return sanitized;
  }

  private sanitizeAssetUrl(value: unknown): string | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string') return undefined;
    if (value.trim() === '') return '';
    return extractS3KeyFromUrl(value) ?? '';
  }

  private async signSettingsAssets(settings: unknown): Promise<unknown> {
    if (!settings || typeof settings !== 'object') return settings;

    const signed = { ...(settings as Record<string, any>) };
    const branding = signed['branding'];

    if (branding && typeof branding === 'object') {
      const signedBranding = { ...branding };
      const signedLogo = await this.s3Service.signUrl(
        signedBranding['logo_url'],
      );
      const signedFavicon = await this.s3Service.signUrl(
        signedBranding['favicon_url'],
      );

      if (signedLogo !== undefined) signedBranding['logo_url'] = signedLogo;
      if (signedFavicon !== undefined) {
        signedBranding['favicon_url'] = signedFavicon;
      }

      signed['branding'] = signedBranding;
    }

    return signed;
  }

  /**
   * Cambia el modo de inventario de la organización con validaciones pre-switch
   * estrictas.
   *
   * Reglas:
   * - Si `newMode === currentMode` retorna `{ changed: false }` (idempotente).
   * - Al pasar de `organizational -> independent`, bloquea el cambio si:
   *   1. Existen transferencias cross-store abiertas (status = `draft` o
   *      `in_transit`). Evita dejar transfers huérfanas imposibles de completar
   *      bajo el nuevo régimen de aislamiento.
   *   2. Existen `inventory_locations` org-wide (store_id = NULL) sin asignar
   *      a una store concreta. Bajo `independent`, las locations deben
   *      pertenecer a una store para respetar el aislamiento.
   *
   * El cambio en sentido `independent -> organizational` no requiere
   * validaciones: relaja el modelo, no lo restringe.
   *
   * NOTA — Audit log:
   *   No existe aún infra de audit log transversal (ver Fase 2). Este cambio
   *   de configuración crítica debería registrarse, pero se deja como gap y
   *   se emite un `logger.warn` con metadatos para trazabilidad mínima hasta
   *   que Fase 6 implemente `organization_settings_audit`.
   */
  async setInventoryMode(
    newMode: InventoryMode,
  ): Promise<{ mode: InventoryMode; changed: boolean }> {
    const context = RequestContextService.getContext();
    if (!context?.organization_id) {
      throw new VendixHttpException(ErrorCodes.ORG_CONTEXT_001);
    }
    const organization_id = context.organization_id;

    const existing = await this.prisma.organization_settings.findFirst();
    const currentSettings =
      (existing?.settings as OrganizationSettings | null) ?? null;
    const defaults = getDefaultOrganizationInventorySettings();
    const currentInventory: OrganizationInventorySettings =
      currentSettings?.inventory ?? defaults;
    const currentMode: InventoryMode = currentInventory.mode ?? defaults.mode;

    // Idempotente — no cambio, no validaciones.
    if (currentMode === newMode) {
      return { mode: newMode, changed: false };
    }

    // Validaciones pre-switch solo al restringir el modelo
    // (organizational -> independent).
    if (currentMode === 'organizational' && newMode === 'independent') {
      // Validación 1: transferencias cross-store abiertas.
      // `transfer_status_enum` (M3) = pending | approved | in_transit | received | cancelled,
      // con legacy `draft` (= alias pre-M3 de pending) y `completed` (= alias pre-M3 de received).
      // "abiertas" = no-terminales: pending | approved | in_transit | draft.
      // NOTA sobre scoping: OrganizationPrismaService inyecta automáticamente
      // `organization_id` en el WHERE, por lo que no se duplica aquí.
      const openTransfers = await this.prisma.stock_transfers.findMany({
        where: {
          status: { in: ['pending', 'approved', 'in_transit', 'draft'] },
        },
        select: {
          id: true,
          transfer_number: true,
          status: true,
          from_location: { select: { id: true, store_id: true } },
          to_location: { select: { id: true, store_id: true } },
        },
      });

      // Cross-store = from.store_id !== to.store_id (incluye el caso en que
      // alguno sea NULL = org-wide, considerado cross-store bajo independent).
      const crossStore = openTransfers.filter(
        (t) =>
          (t.from_location?.store_id ?? null) !==
          (t.to_location?.store_id ?? null),
      );

      if (crossStore.length > 0) {
        throw new VendixHttpException(
          ErrorCodes.INV_MODE_CHANGE_BLOCKED_BY_TRANSFERS,
          `Cross-store transfers abiertas: ${crossStore.length}`,
          {
            transfers: crossStore.map((t) => ({
              id: t.id,
              transfer_number: t.transfer_number,
              status: t.status,
              from_location_id: t.from_location?.id,
              from_store_id: t.from_location?.store_id ?? null,
              to_location_id: t.to_location?.id,
              to_store_id: t.to_location?.store_id ?? null,
            })),
          },
        );
      }

      // Validación 2: bodegas org-wide (store_id=null) que quedarían huérfanas
      // al aplicar aislamiento por store.
      const orphanLocations = await this.prisma.inventory_locations.findMany({
        where: { store_id: null },
        select: { id: true, name: true, code: true },
      });

      if (orphanLocations.length > 0) {
        throw new VendixHttpException(
          ErrorCodes.INV_MODE_CHANGE_BLOCKED_BY_ORPHAN_LOCATIONS,
          `Bodegas org-wide sin asignar a store: ${orphanLocations.length}`,
          {
            orphan_count: orphanLocations.length,
            locations: orphanLocations,
          },
        );
      }
    }

    // Cambio permitido — merge in-place de la sección `inventory`, respetando
    // defaults y el resto de secciones existentes (branding, fonts, etc.).
    const nextSettings: OrganizationSettings = {
      ...(currentSettings as OrganizationSettings),
      inventory: {
        ...defaults,
        ...currentInventory,
        mode: newMode,
      },
    } as OrganizationSettings;

    if (existing) {
      await this.prisma.organization_settings.update({
        where: { id: existing.id },
        data: { settings: nextSettings as any, updated_at: new Date() },
      });
    } else {
      await this.prisma.organization_settings.create({
        data: {
          organization_id,
          settings: nextSettings as any,
        },
      });
    }

    await this.auditService.logUpdate(
      context.user_id!,
      AuditResource.SETTINGS,
      existing?.id ?? 0,
      { inventory_mode: currentMode },
      { inventory_mode: newMode },
      {
        action: 'set_inventory_mode',
        organization_id,
        from: currentMode,
        to: newMode,
      },
    );

    return { mode: newMode, changed: true };
  }

  // ---------------------------------------------------------------------------
  // Fiscal Data section (legal/tax identity)
  // ---------------------------------------------------------------------------

  /** QUI-1451: mismo aviso que la tienda, al configurar una tienda desde aquí. */
  async checkFiscalNit(nit: string, store_id?: number): Promise<SameNitCheck> {
    const context = RequestContextService.getContext();
    if (!context?.organization_id) {
      throw new VendixHttpException(ErrorCodes.ORG_CONTEXT_001);
    }
    const target = await this.resolveFiscalDataTarget(
      context.organization_id,
      store_id,
    );
    if (target.scope === 'organization') return NIT_NOT_SHARED;
    return checkSameNit(this.prisma, {
      organization_id: context.organization_id,
      store_id: target.store_id,
      user_id: context.user_id,
      nit,
    });
  }

  async getFiscalData(store_id?: number): Promise<OrganizationFiscalData> {
    const context = RequestContextService.getContext();
    if (!context?.organization_id) {
      throw new VendixHttpException(ErrorCodes.ORG_CONTEXT_001);
    }

    const target = await this.resolveFiscalDataTarget(
      context.organization_id,
      store_id,
    );

    if (target.scope === 'store') {
      const [row, store] = await Promise.all([
        this.prisma.withoutScope().store_settings.findUnique({
          where: { store_id: target.store_id },
          select: { settings: true },
        }),
        this.prisma.withoutScope().stores.findUnique({
          where: { id: target.store_id },
          select: { municipality_code: true, ciiu_code: true, tax_id: true },
        }),
      ]);
      const fiscalData = ((row?.settings as any)?.fiscal_data ??
        {}) as OrganizationFiscalData;
      // C7d (r1 H6): regla única del CIIU, proyectada en `ciiu` y `ciiu_code`.
      const storeCiiu =
        resolveCiiu({
          fiscal_data: fiscalData as Record<string, unknown>,
          ciiu_code: store?.ciiu_code,
          ica_ciiu_code: (row?.settings as any)?.ica?.ciiu_code,
        }) ?? undefined;
      return {
        ...fiscalData,
        ...this.identityNitPair(fiscalData, store?.tax_id),
        municipality_code:
          store?.municipality_code ?? fiscalData.municipality_code,
        ...(storeCiiu ? { ciiu: storeCiiu } : {}),
        ciiu_code: storeCiiu,
      };
    }

    const [row, organization] = await Promise.all([
      this.prisma.organization_settings.findFirst(),
      this.prisma.withoutScope().organizations.findUnique({
        where: { id: context.organization_id },
        select: { ciiu_code: true, tax_id: true },
      }),
    ]);
    const fiscalData = ((row?.settings as any)?.fiscal_data ??
      {}) as OrganizationFiscalData;
    const organizationCiiu =
      resolveCiiu({
        fiscal_data: fiscalData as Record<string, unknown>,
        ciiu_code: organization?.ciiu_code,
        ica_ciiu_code: (row?.settings as any)?.ica?.ciiu_code,
      }) ?? undefined;
    return {
      ...fiscalData,
      ...this.identityNitPair(fiscalData, organization?.tax_id),
      ...(organizationCiiu ? { ciiu: organizationCiiu } : {}),
      ciiu_code: organizationCiiu,
    };
  }

  /**
   * C7d (r1 H6): el par `nit`/`tax_id` sale con un solo valor (`nit` gana) para
   * que el formulario no muestre ni re-guarde un NIT viejo de la clave
   * secundaria.
   */
  private identityNitPair(
    fiscalData: OrganizationFiscalData,
    columnNit?: string | null,
  ): Partial<OrganizationFiscalData> {
    // H3: single rule with the projected column (`tax_id`) as fallback.
    const nit = resolveIdentityNit(
      fiscalData as Record<string, unknown>,
      columnNit,
    );
    return nit ? { nit, tax_id: nit } : {};
  }

  /**
   * Patch-style update for `settings.fiscal_data`. Shallow-merges over the
   * existing section via `mergeFiscalData` (helper en `common/helpers/`) and
   * preserves every other key (branding, fonts, inventory, payroll, panel_ui,
   * fiscal_status). Superficial a propósito: `tax_responsibilities` es un array
   * y una fusión profunda lo concatenaría en vez de reemplazarlo.
   *
   * Canonical endpoint: `PATCH /organization/settings/fiscal-data`.
   *
   * This sidesteps the generic `update()` flow which overwrites the whole
   * `settings` JSON — see Plan: fiscal_legal_data step persistence.
   */
  async updateFiscalData(
    dto: Record<string, unknown>,
    store_id?: number,
  ): Promise<OrganizationFiscalData> {
    return (await this.updateFiscalDataWithCalendar(dto, store_id)).fiscal_data;
  }

  /**
   * Igual que `updateFiscalData` y además devuelve el resumen del calendario
   * tributario (obligaciones + recordatorios en la bitácora) que se generó
   * DESPUÉS de persistir. Un fallo del calendario nunca rompe el guardado.
   */
  async updateFiscalDataWithCalendar(
    dto: Record<string, unknown>,
    store_id?: number,
  ): Promise<{
    fiscal_data: OrganizationFiscalData;
    fiscal_calendar: FiscalCalendarSummary | null;
    /** C7e: avisos aditivos (nunca bloquean el guardado). */
    warnings: FiscalDataSaveWarning[];
  }> {
    const context = RequestContextService.getContext();
    if (!context?.organization_id) {
      throw new VendixHttpException(ErrorCodes.ORG_CONTEXT_001);
    }
    const decision = (dto.vat_calendar_change ?? null) as VatCalendarChangeDecision | null;
    const { target, previous, next, warnings } = await this.persistFiscalData(
      dto,
      store_id,
    );
    const fiscal_calendar = await this.emitFiscalDataUpdated({
      organization_id: context.organization_id,
      store_id: target.scope === 'store' ? target.store_id : null,
      user_id: context.user_id ?? null,
      previous_fiscal_data: previous as Record<string, unknown>,
      next_fiscal_data: next as Record<string, unknown>,
      vat_calendar_change: decision,
    });
    return { fiscal_data: next, fiscal_calendar, warnings };
  }

  private async emitFiscalDataUpdated(
    event: FiscalDataUpdatedEvent,
  ): Promise<FiscalCalendarSummary | null> {
    if (!this.eventEmitter) return null;
    try {
      return pickFiscalCalendarSummary(
        await this.eventEmitter.emitAsync(FISCAL_DATA_UPDATED_EVENT, event),
      );
    } catch (err) {
      this.logger.warn(
        `Fiscal calendar after fiscal_data save failed: ${(err as Error).message}`,
      );
      return null;
    }
  }

  private async persistFiscalData(
    dto: Record<string, unknown>,
    store_id?: number,
  ): Promise<{
    target: { scope: 'organization' } | { scope: 'store'; store_id: number };
    previous: OrganizationFiscalData;
    next: OrganizationFiscalData;
    warnings: FiscalDataSaveWarning[];
  }> {
    const context = RequestContextService.getContext();
    if (!context?.organization_id) {
      throw new VendixHttpException(ErrorCodes.ORG_CONTEXT_001);
    }

    const target = await this.resolveFiscalDataTarget(
      context.organization_id,
      store_id,
    );
    const cleanDto = { ...dto };
    delete (cleanDto as any).store_id;
    // Decisión del diálogo de periodicidad: viaja en la petición, no se guarda.
    delete (cleanDto as any).vat_calendar_change;

    if (target.scope === 'store') {
      const existing = await this.prisma.withoutScope().store_settings.findUnique({
        where: { store_id: target.store_id },
        select: { id: true, settings: true },
      });
      const currentSettings =
        (existing?.settings as Record<string, any> | null) ?? {};
      const previousFiscalData =
        (currentSettings.fiscal_data ?? {}) as OrganizationFiscalData;
      // Fusión superficial centralizada en `mergeFiscalData` para que este
      // escritor produzca el mismo estado que `store/settings` por el mismo
      // payload (ver §"Approach Chosen" del plan de identidad fiscal SSOT).
      const nextFiscalData = mergeFiscalData(
        previousFiscalData as Record<string, unknown>,
        cleanDto,
      ) as OrganizationFiscalData;
      const nextSettings = {
        ...getDefaultStoreSettings(),
        ...currentSettings,
        fiscal_data: nextFiscalData,
      };

      // Proyección única de columnas del alcance tienda vía
      // `buildTenantFiscalColumns`. Antes este bloque inlineaba la lectura de
      // cada campo del DTO y la escritura de cada columna, así que el mismo
      // payload podía producir columnas distintas si el orden de campos o el
      // saneado cambiaban en un escritor y no en el otro.
      const storeColumns = buildTenantFiscalColumns(
        'store',
        cleanDto,
        nextFiscalData as Record<string, unknown>,
      );

      // C7e: NIT anterior (JSON o columna) leído antes de reescribir la columna.
      const previousNit = await this.readPreviousIdentityNit(
        previousFiscalData as Record<string, unknown>,
        { organization_id: context.organization_id, store_id: target.store_id },
      );

      const writeStoreFiscal = async (db: any) => {
        await db.store_settings.upsert({
          where: { store_id: target.store_id },
          create: {
            store_id: target.store_id,
            settings: nextSettings as any,
          },
          update: {
            settings: nextSettings as any,
            updated_at: new Date(),
          },
        });
        if (Object.keys(storeColumns).length > 0) {
          await db.stores.update({
            where: { id: target.store_id },
            data: { ...storeColumns, updated_at: new Date() },
          });
        }
      };

      // Un NIT, un comercio por aliado: la edición aplica la misma regla y el
      // mismo bloqueo que el alta (`ApiPartnerMerchantsService.create`).
      const organizationId = context.organization_id;
      const partnerNit = await this.apiPartnerNitChange(
        organizationId,
        target.store_id,
        storeColumns.tax_id,
      );
      if (partnerNit) {
        const check = {
          organizationId,
          nit: partnerNit,
          excludeStoreId: target.store_id,
        };
        // Verificación previa: 409 rápido sin abrir transacción.
        await assertApiPartnerNitAvailable(this.prisma.withoutScope(), check);
        await this.prisma.$transaction(async (tx: any) => {
          await lockApiPartnerNit(tx, organizationId, partnerNit);
          await assertApiPartnerNitAvailable(tx, check);
          await writeStoreFiscal(tx);
        });
      } else {
        await writeStoreFiscal(this.prisma.withoutScope());
      }

      if (context.user_id) {
        try {
          await this.auditService.logUpdate(
            context.user_id,
            AuditResource.SETTINGS,
            existing?.id ?? 0,
            { fiscal_data: previousFiscalData },
            { fiscal_data: nextFiscalData },
            {
              action: 'update_fiscal_data',
              organization_id: context.organization_id,
              store_id: target.store_id,
            },
          );
        } catch (err) {
          this.logger.warn(
            `Audit log for store fiscal_data update failed: ${(err as Error).message}`,
          );
        }
      }

      const warnings = await this.collectNitChangeWarnings(
        { organization_id: context.organization_id, store_id: target.store_id },
        previousNit,
        storeColumns.tax_id ??
          pickIdentityNit(nextFiscalData as Record<string, unknown>),
      );

      return {
        target,
        previous: previousFiscalData,
        next: nextFiscalData,
        warnings,
      };
    }

    const existing = await this.prisma.organization_settings.findFirst();
    const currentSettings =
      (existing?.settings as OrganizationSettings | null) ?? null;
    const previousFiscalData: OrganizationFiscalData =
      currentSettings?.fiscal_data ?? {};

    // Fusión superficial centralizada en `mergeFiscalData` (ver §"Approach
    // Chosen" del plan). Antes este spread se hacía inline — mismo resultado,
    // pero el nombre no declaraba la intención.
    const nextFiscalData: OrganizationFiscalData = mergeFiscalData(
      previousFiscalData as Record<string, unknown>,
      cleanDto,
    ) as OrganizationFiscalData;

    // C7e: NIT anterior (JSON o columna) leído antes de reescribir la columna.
    const previousNit = await this.readPreviousIdentityNit(
      previousFiscalData as Record<string, unknown>,
      { organization_id: context.organization_id, store_id: null },
    );

    const nextSettings: OrganizationSettings = {
      ...((currentSettings as OrganizationSettings | null) ??
        ({} as OrganizationSettings)),
      fiscal_data: nextFiscalData,
    } as OrganizationSettings;

    if (existing) {
      await this.prisma.organization_settings.update({
        where: { id: existing.id },
        data: { settings: nextSettings as any, updated_at: new Date() },
      });
    } else {
      await this.prisma.organization_settings.create({
        data: {
          organization_id: context.organization_id,
          settings: nextSettings as any,
        },
      });
    }

    // La identidad fiscal también persiste en las columnas reales de
    // `organizations`. No es duplicación gratuita: el emisor electrónico lee las
    // columnas (`cac:AccountingCustomerParty`) y el checklist lee el JSON, así
    // que escribir solo uno de los dos deja al tenant con dos identidades
    // distintas — el síntoma es un formulario que "se guarda" pero no aparece
    // en ningún otro lado. Traducción de vocabularios en el helper.
    //
    // No hay columna `municipality_code` a nivel organización: el ICA siempre se
    // declara por tienda, así que ese campo solo aplica al target 'store'.
    const fiscalColumns = buildTenantFiscalColumns(
      'organization',
      cleanDto,
      nextFiscalData as Record<string, unknown>,
    );
    if (Object.keys(fiscalColumns).length > 0) {
      try {
        await this.prisma.withoutScope().organizations.update({
          where: { id: context.organization_id },
          data: { ...fiscalColumns, updated_at: new Date() },
        });
      } catch (err) {
        // `organizations.tax_id` es @unique. Sin este mapeo el usuario recibe un
        // 500 opaco al teclear un NIT que ya pertenece a otro tenant.
        if (
          err instanceof Prisma.PrismaClientKnownRequestError &&
          err.code === 'P2002'
        ) {
          throw new VendixHttpException(
            ErrorCodes.ORG_TAX_ID_CONFLICT_001,
            `El NIT ${fiscalColumns.tax_id} ya está registrado por otra organización`,
            { tax_id: fiscalColumns.tax_id },
          );
        }
        throw err;
      }
    }

    if (context.user_id) {
      try {
        await this.auditService.logUpdate(
          context.user_id,
          AuditResource.SETTINGS,
          existing?.id ?? 0,
          { fiscal_data: previousFiscalData },
          { fiscal_data: nextFiscalData },
          {
            action: 'update_fiscal_data',
            organization_id: context.organization_id,
          },
        );
      } catch (err) {
        this.logger.warn(
          `Audit log for fiscal_data update failed: ${(err as Error).message}`,
        );
      }
    }

    const warnings = await this.collectNitChangeWarnings(
      { organization_id: context.organization_id, store_id: null },
      previousNit,
      fiscalColumns.tax_id ??
        pickIdentityNit(nextFiscalData as Record<string, unknown>),
    );

    return {
      target,
      previous: previousFiscalData,
      next: nextFiscalData,
      warnings,
    };
  }

  /**
   * C7e — NIT anterior de la identidad: par `nit`/`tax_id` del JSON o, si no
   * había, la columna proyectada. Se lee ANTES de que el guardado la reescriba.
   * Nunca lanza: sin NIT anterior simplemente no hay aviso.
   */
  private async readPreviousIdentityNit(
    previousFiscalData: Record<string, unknown>,
    owner: { organization_id: number; store_id: number | null },
  ): Promise<string | null | undefined> {
    const fromJson = pickIdentityNit(previousFiscalData);
    if (fromJson) return fromJson;
    try {
      const db = this.prisma.withoutScope() as any;
      const row =
        owner.store_id != null
          ? await db.stores.findUnique({
              where: { id: owner.store_id },
              select: { tax_id: true },
            })
          : await db.organizations.findUnique({
              where: { id: owner.organization_id },
              select: { tax_id: true },
            });
      return row?.tax_id;
    } catch {
      return null;
    }
  }

  /**
   * C7e — aviso (no bloqueo) si el NIT cambió con la DIAN ya activa. Un fallo
   * aquí nunca rompe el guardado de la identidad.
   */
  private async collectNitChangeWarnings(
    owner: { organization_id: number; store_id: number | null },
    previousNit: string | null | undefined,
    nextNit: string | null | undefined,
  ): Promise<FiscalDataSaveWarning[]> {
    try {
      const warning = await buildDianNitChangedWarning(
        this.prisma.withoutScope(),
        owner,
        previousNit,
        nextNit,
      );
      return warning ? [warning] : [];
    } catch (err) {
      this.logger.warn(
        `DIAN NIT-change warning failed: ${(err as Error).message}`,
      );
      return [];
    }
  }

  /**
   * NIT normalizado que la edición va a escribir en una tienda de un aliado,
   * solo si cambia respecto al actual; `null` si la regla de NIT único no
   * aplica (sin NIT, mismo NIT, u organización que no es aliado).
   */
  private async apiPartnerNitChange(
    organization_id: number,
    store_id: number,
    nextTaxId: string | null | undefined,
  ): Promise<string | null> {
    if (!nextTaxId) return null;
    const db = this.prisma.withoutScope() as any;
    const current = await db.stores.findFirst({
      where: { id: store_id, organization_id },
      select: { tax_id: true },
    });
    if (current?.tax_id === nextTaxId) return null;
    const org = await db.organizations.findUnique({
      where: { id: organization_id },
      select: { account_type: true },
    });
    return (org?.account_type as string | undefined) === API_PARTNER_ACCOUNT_TYPE
      ? nextTaxId
      : null;
  }

  private async resolveFiscalDataTarget(
    organization_id: number,
    store_id?: number,
  ): Promise<
    | { scope: 'organization' }
    | { scope: 'store'; store_id: number }
  > {
    const fiscalScope = await this.fiscalScope.requireFiscalScope(
      organization_id,
    );

    if (fiscalScope === 'ORGANIZATION') {
      // Defensive observability: a caller passing `store_id` while the org is
      // fiscally consolidated is a programming error (per-store fiscal data is
      // meaningless under fiscal_scope=ORGANIZATION). We keep routing to the
      // organization scope, but surface the mismatch instead of swallowing it.
      if (typeof store_id === 'number') {
        this.logger.warn(
          `resolveFiscalDataTarget: store_id=${store_id} ignored because organization_id=${organization_id} has fiscal_scope=ORGANIZATION; routing fiscal data to organization scope.`,
        );
      }
      return { scope: 'organization' };
    }

    if (store_id) {
      const store = await this.prisma.withoutScope().stores.findFirst({
        where: { id: store_id, organization_id, is_active: true },
        select: { id: true },
      });
      if (!store) {
        throw new BadRequestException(
          'Store does not belong to the current organization',
        );
      }
      return { scope: 'store', store_id: store.id };
    }

    const stores = await this.prisma.withoutScope().stores.findMany({
      where: { organization_id, is_active: true },
      select: { id: true },
      take: 2,
    });
    if (stores.length === 1) {
      return { scope: 'store', store_id: stores[0].id };
    }

    throw new BadRequestException(
      'store_id is required when fiscal_scope is STORE',
    );
  }

  // ---------------------------------------------------------------------------
  // Inventory section helpers (Plan Unificado P3.2 — costing_method)
  // ---------------------------------------------------------------------------

  /**
   * Devuelve la sección `inventory` mergeada con defaults para la organización
   * vigente del request. Idempotente — no persiste nada si no existe la fila.
   *
   * Comportamiento:
   * - Si no existe `organization_settings` → retorna defaults sin
   *   `costing_method` (undefined → resolver cae al store/default).
   * - Si existe pero `inventory` no está poblado → retorna defaults.
   * - Si existe `inventory` → mergea sobre defaults para garantizar que los
   *   campos requeridos (`mode`, `low_stock_alerts_scope`, etc.) siempre estén
   *   definidos al lector.
   */
  async getInventory(): Promise<OrganizationInventorySettings> {
    const existing = await this.prisma.organization_settings.findFirst();
    const settings = existing?.settings as OrganizationSettings | null;
    const defaults = getDefaultOrganizationInventorySettings();
    return {
      ...defaults,
      ...(settings?.inventory ?? {}),
    };
  }

  /**
   * Actualiza únicamente la sub-sección `inventory.costing_method` preservando
   * el resto (`mode`, `low_stock_alerts_scope`, `fallback_on_stockout`).
   *
   * Restricciones de validación adicionales a las del DTO:
   * - `lifo` → rechazado por DTO (`@IsEnum`).
   * - `cpp` → rechazado por DTO (no es valor válido a nivel ORG).
   *
   * NOTA: el merge se hace in-place sobre `organization_settings.settings`
   * para no pisar otras secciones (branding, fonts, panel_ui, payroll).
   */
  async updateInventory(
    dto: UpdateOrgInventorySettingsDto,
  ): Promise<OrganizationInventorySettings> {
    const context = RequestContextService.getContext();
    if (!context?.organization_id) {
      throw new VendixHttpException(ErrorCodes.ORG_CONTEXT_001);
    }

    const existing = await this.prisma.organization_settings.findFirst();
    const currentSettings =
      (existing?.settings as OrganizationSettings | null) ?? null;
    const defaults = getDefaultOrganizationInventorySettings();
    const currentInventory: OrganizationInventorySettings = {
      ...defaults,
      ...(currentSettings?.inventory ?? {}),
    };

    const nextInventory: OrganizationInventorySettings = {
      ...currentInventory,
      ...(dto.costing_method !== undefined
        ? { costing_method: dto.costing_method }
        : {}),
    };

    const nextSettings: OrganizationSettings = {
      ...((currentSettings as OrganizationSettings | null) ??
        ({} as OrganizationSettings)),
      inventory: nextInventory,
    } as OrganizationSettings;

    if (existing) {
      await this.prisma.organization_settings.update({
        where: { id: existing.id },
        data: { settings: nextSettings as any, updated_at: new Date() },
      });
    } else {
      await this.prisma.organization_settings.create({
        data: {
          organization_id: context.organization_id,
          settings: nextSettings as any,
        },
      });
    }

    if (dto.costing_method !== undefined && context.user_id) {
      try {
        await this.auditService.logUpdate(
          context.user_id,
          AuditResource.SETTINGS,
          existing?.id ?? 0,
          { costing_method: currentInventory.costing_method ?? null },
          { costing_method: dto.costing_method },
          {
            action: 'update_inventory_costing_method',
            organization_id: context.organization_id,
            from: currentInventory.costing_method ?? null,
            to: dto.costing_method,
          },
        );
      } catch (err) {
        this.logger.warn(
          `Audit log for inventory costing_method update failed: ${(err as Error).message}`,
        );
      }
    }

    return nextInventory;
  }
}
