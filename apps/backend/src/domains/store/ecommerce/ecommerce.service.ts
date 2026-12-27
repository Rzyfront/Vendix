import { Injectable, NotFoundException, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { lockStoreSettings } from '../../../common/utils/store-settings-lock.util';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import {
  EcommerceSettingsDto,
  UpdateEcommerceRulesDto,
  UpdateStoreAvailabilityDto,
} from './dto/ecommerce-settings.dto';
import {
  DomainGeneratorHelper,
  DomainContext,
} from '../../../common/helpers/domain-generator.helper';
import { RequestContextService } from '@common/context/request-context.service';
import { S3Service } from '@common/services/s3.service';
import { S3PathHelper } from '@common/helpers/s3-path.helper';
import { extractS3KeyFromUrl } from '@common/helpers/s3-url.helper';
import { ImageContext } from '@common/config/image-presets';
import { QrService } from '../../../common/services/qr.service';
import { EcommerceSettings } from '../settings/interfaces/store-settings.interface';
import {
  deepMergeSettings,
  mergeStoreSettingsWithDefaults,
} from '../settings/defaults/default-store-settings';
import { sanitizeSliderProfileLogo } from './slider-profile-logo.util';

/** Icon the server made from a logo, not one the merchant uploaded. */
const GENERATED_FAVICON = /\/favicons\/(ecommerce\/)?favicon-\d+\.png$/;

@Injectable()
export class EcommerceService {
  private readonly logger = new Logger(EcommerceService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly domainGeneratorHelper: DomainGeneratorHelper,
    private readonly s3Service: S3Service,
    private readonly s3PathHelper: S3PathHelper,
    private readonly qrService: QrService,
  ) {}

  /**
   * Get e-commerce settings from store_settings (single source of truth)
   * Returns null if no ecommerce config exists (setup mode)
   */
  async getSettings() {
    const store_id = RequestContextService.getStoreId();
    if (!store_id) throw new Error('Store ID not found in context');

    // 1. Read from store_settings.settings.ecommerce (single source of truth)
    const storeSettings = await this.findStoreSettings(store_id);
    const currentSettings = mergeStoreSettingsWithDefaults(
      storeSettings?.settings,
    );

    let ecommerceConfig = currentSettings.ecommerce || null;

    // 2. Find ecommerce domain to get the URL and legacy config fallback
    const domain = await this.findEcommerceDomain(store_id);

    if (!ecommerceConfig) {
      const legacyConfig = await this.findLegacyEcommerceConfig(store_id);

      if (legacyConfig) {
        ecommerceConfig = this.prepareEcommerceForStorage(legacyConfig);

        await this.prisma.store_settings.upsert({
          where: { store_id },
          update: {
            settings: {
              ...currentSettings,
              ecommerce: ecommerceConfig,
            } as any,
            updated_at: new Date(),
          },
          create: {
            store_id,
            settings: {
              ...currentSettings,
              ecommerce: ecommerceConfig,
            } as any,
          },
        });
      }
    }

    if (!ecommerceConfig) {
      // Return null indicates setup mode (no configuration)
      return null;
    }

    // 3. Create a copy to avoid mutating the original
    const config = JSON.parse(JSON.stringify(ecommerceConfig));

    // 4. Sign S3 URLs for slider photos while keeping the raw key available
    if (config.slider?.photos) {
      for (const photo of config.slider.photos) {
        const storedKey = photo.key || photo.url;
        if (storedKey && !storedKey.startsWith('http')) {
          photo.url = await this.s3Service.signUrl(storedKey);
          photo.key = storedKey;
        }
      }
    }

    // 5. Sign logo_url in inicio section
    if (config.inicio?.logo_url && !config.inicio.logo_url.startsWith('http')) {
      config.inicio.logo_url = await this.s3Service.signUrl(
        config.inicio.logo_url,
      );
    }
    if (
      config.inicio?.favicon_url &&
      !config.inicio.favicon_url.startsWith('http')
    ) {
      config.inicio.favicon_url = await this.s3Service.signUrl(
        config.inicio.favicon_url,
      );
    }

    const branding = currentSettings.branding
      ? JSON.parse(JSON.stringify(currentSettings.branding))
      : null;
    if (branding?.logo_url && !branding.logo_url.startsWith('http')) {
      branding.logo_url = await this.s3Service.signUrl(branding.logo_url);
    }
    if (branding?.favicon_url && !branding.favicon_url.startsWith('http')) {
      branding.favicon_url = await this.s3Service.signUrl(branding.favicon_url);
    }

    // 6. Build ecommerce URL from domain hostname
    const ecommerceUrl = domain
      ? this.buildEcommerceUrl(domain.hostname)
      : null;
    const primaryQrDomain = await this.findPrimaryEcommerceDomain(store_id);
    const qrTargetUrl = primaryQrDomain
      ? this.buildEcommerceUrl(primaryQrDomain.hostname)
      : null;
    const qrCode = this.resolveQrCode(config, qrTargetUrl);

    return {
      config,
      branding,
      ecommerceUrl,
      ...qrCode,
    };
  }

  /** Swaps only `ecommerce` in, over what the other screens have saved by now. */
  private async saveEcommerce(store_id: number, ecommerce: EcommerceSettings) {
    await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await lockStoreSettings(tx, store_id);
      const row = await this.findStoreSettings(store_id, tx);
      const settings = { ...mergeStoreSettingsWithDefaults(row?.settings), ecommerce } as any;
      await tx.store_settings.upsert({
        where: { store_id },
        update: { settings, updated_at: new Date() },
        create: { store_id, settings },
      });
    });
  }

  private async findStoreSettings(
    store_id: number,
    client: Pick<Prisma.TransactionClient, 'store_settings'> | StorePrismaService = this.prisma,
  ) {
    return (client as Prisma.TransactionClient).store_settings.findFirst({
      where: { store_id },
    });
  }

  private async findEcommerceDomain(store_id: number) {
    const activeDomain = await this.prisma.domain_settings.findFirst({
      where: {
        store_id,
        domain_type: 'ecommerce',
        status: 'active',
      },
      orderBy: { updated_at: 'desc' },
    });

    if (activeDomain) return activeDomain;

    return this.prisma.domain_settings.findFirst({
      where: {
        store_id,
        domain_type: 'ecommerce',
      },
      orderBy: { updated_at: 'desc' },
    });
  }

  private async findPrimaryEcommerceDomain(store_id: number) {
    return this.prisma.domain_settings.findFirst({
      where: {
        store_id,
        domain_type: 'ecommerce',
        status: 'active',
        is_primary: true,
      },
      orderBy: { updated_at: 'desc' },
    });
  }

  private async findLegacyEcommerceConfig(
    store_id: number,
  ): Promise<Partial<EcommerceSettings> | null> {
    const domains = await this.prisma.domain_settings.findMany({
      where: {
        store_id,
        domain_type: 'ecommerce',
      },
      orderBy: { updated_at: 'desc' },
    });

    for (const domain of domains) {
      const legacyConfig = this.extractLegacyEcommerceConfig(domain.config);
      if (legacyConfig) return legacyConfig;
    }

    return null;
  }

  private extractLegacyEcommerceConfig(
    rawConfig: unknown,
  ): Partial<EcommerceSettings> | null {
    if (!this.isRecord(rawConfig)) return null;

    if (this.isLegacyEcommerceConfig(rawConfig.ecommerce)) {
      return rawConfig.ecommerce as Partial<EcommerceSettings>;
    }

    if (!this.isLegacyEcommerceConfig(rawConfig)) return null;

    const {
      branding: _branding,
      security: _security,
      ...legacyConfig
    } = rawConfig;

    return legacyConfig as Partial<EcommerceSettings>;
  }

  private isLegacyEcommerceConfig(value: unknown): boolean {
    if (!this.isRecord(value)) return false;

    return [
      'inicio',
      'slider',
      'home_sections',
      'catalog',
      'cart',
      'checkout',
      'footer',
    ].some((key) => key in value);
  }

  private isRecord(value: unknown): value is Record<string, any> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }

  private prepareEcommerceForStorage(
    ecommerceDto: EcommerceSettingsDto | Partial<EcommerceSettings>,
  ): EcommerceSettings {
    const settings = this.applyDefaultValues(
      ecommerceDto as EcommerceSettingsDto,
    ) as EcommerceSettings;

    const preparedSettings: EcommerceSettings = {
      ...settings,
      enabled: settings.enabled ?? true,
    };

    if (
      preparedSettings.slider?.photos &&
      Array.isArray(preparedSettings.slider.photos)
    ) {
      preparedSettings.slider.photos = preparedSettings.slider.photos.map(
        (photo: any) => {
          const sanitizedPhoto = { ...photo };
          const sourceValue = photo.key || photo.url;
          const sanitizedKey = extractS3KeyFromUrl(sourceValue);
          if (sanitizedKey) {
            sanitizedPhoto.url = sanitizedKey;
            sanitizedPhoto.key = sanitizedKey;
          }
          return sanitizedPhoto;
        },
      );
    }

    // QUI-1310: logo del slider con forma garantizada (un valor que no es
    // objeto no se guarda).
    if (preparedSettings.slider) {
      sanitizeSliderProfileLogo(preparedSettings.slider);
    }

    if (preparedSettings.inicio?.logo_url) {
      preparedSettings.inicio.logo_url =
        extractS3KeyFromUrl(preparedSettings.inicio.logo_url) ?? undefined;
    }
    if (preparedSettings.inicio?.favicon_url) {
      preparedSettings.inicio.favicon_url =
        extractS3KeyFromUrl(preparedSettings.inicio.favicon_url) ?? undefined;
    }

    return preparedSettings;
  }

  /**
   * Construye la URL completa del dominio de Ecommerce
   */
  private buildEcommerceUrl(hostname: string): string {
    // Si el hostname ya incluye el protocolo, retornarlo tal cual
    if (hostname.startsWith('http://') || hostname.startsWith('https://')) {
      return hostname;
    }

    // Construir la URL con https
    return `https://${hostname}`;
  }

  private resolveQrCode(
    config: EcommerceSettings,
    ecommerceUrl: string | null,
  ) {
    const general = config.general;
    const qrCodeDataUrl = general?.qr_code_data_url || null;
    const qrCodeUrl = general?.qr_code_url || ecommerceUrl;
    const qrCodeGeneratedAt = general?.qr_code_generated_at || null;
    const qrCodeMatchesCurrentDomain =
      !!qrCodeDataUrl && !!ecommerceUrl && qrCodeUrl === ecommerceUrl;

    return {
      qrCodeDataUrl: qrCodeMatchesCurrentDomain ? qrCodeDataUrl : null,
      qrCodeUrl,
      qrCodeGeneratedAt: qrCodeMatchesCurrentDomain ? qrCodeGeneratedAt : null,
      qrCodeStale:
        !!qrCodeDataUrl && !!ecommerceUrl && qrCodeUrl !== ecommerceUrl,
    };
  }

  async generateQrCode() {
    const store_id = RequestContextService.getStoreId();
    if (!store_id) throw new Error('Store ID not found in context');

    const appType = 'STORE_ECOMMERCE';
    const storeSettings = await this.findStoreSettings(store_id);
    const currentSettings = mergeStoreSettingsWithDefaults(
      storeSettings?.settings,
    );

    const domain = await this.findPrimaryEcommerceDomain(store_id);
    if (!domain) {
      throw new Error(
        'No hay un dominio ecommerce principal activo para generar el QR',
      );
    }

    if (domain.app_type !== appType) {
      await this.prisma.domain_settings.updateMany({
        where: { id: domain.id, store_id, domain_type: 'ecommerce' },
        data: { app_type: appType, updated_at: new Date() },
      });
    }

    const ecommerceUrl = this.buildEcommerceUrl(domain.hostname);
    const qrCodeDataUrl = await this.qrService.generateDataUrl(
      ecommerceUrl,
      320,
    );
    const qrCodeGeneratedAt = new Date().toISOString();
    const currentEcommerce =
      currentSettings.ecommerce || ({} as Partial<EcommerceSettings>);
    const updatedEcommerce: EcommerceSettings = {
      ...currentEcommerce,
      enabled: currentEcommerce.enabled ?? true,
      general: {
        ...currentEcommerce.general,
        qr_code_url: ecommerceUrl,
        qr_code_data_url: qrCodeDataUrl,
        qr_code_generated_at: qrCodeGeneratedAt,
      },
    } as EcommerceSettings;

    await this.saveEcommerce(store_id, updatedEcommerce);

    return {
      ecommerceUrl,
      qrCodeUrl: ecommerceUrl,
      qrCodeDataUrl,
      qrCodeGeneratedAt,
      qrCodeStale: false,
    };
  }

  /**
   * Get default template for e-commerce configuration
   */
  async getDefaultTemplate(type: 'basic' | 'advanced' = 'basic') {
    // Siempre retorna la plantilla default
    const templateName = 'ecommerce_default_settings';

    const template = await this.prisma.default_templates.findFirst({
      where: {
        template_name: templateName,
        is_active: true,
        is_system: true,
      },
      orderBy: {
        updated_at: 'desc',
      },
    });

    if (!template) {
      throw new NotFoundException(`Template '${templateName}' not found`);
    }

    return template.template_data as any;
  }

  /**
   * Update or create e-commerce settings
   * Writes to store_settings.settings.ecommerce (single source of truth)
   * Creates/updates domain_settings only for hostname (no config duplication)
   */
  async updateSettings(ecommerceDto: EcommerceSettingsDto) {
    const store_id = RequestContextService.getStoreId();
    if (!store_id) throw new Error('Store ID not found in context');

    const appType = 'STORE_ECOMMERCE';

    // Apply default values and sanitize
    const processedDto = this.applyDefaultValues(ecommerceDto);

    let draft = await this.mergeStoredEcommerce(store_id, processedDto);

    // The online logo makes the icon of the online store only: the panel has
    // its own (QUI-1228, P4). An icon uploaded by the merchant is kept.
    const inicio = draft.ecommerce.inicio;
    const logo = inicio?.logo_url;
    const panelIcon = draft.settings.branding?.favicon_url;
    const canReplaceIcon = (icon?: string | null) =>
      !icon || icon === panelIcon || GENERATED_FAVICON.test(icon);
    if (logo && logo !== draft.storedLogo && canReplaceIcon(inicio?.favicon_url)) {
      const faviconKey = await this.generateOnlineFavicon(store_id, logo);
      // Making the icon takes a while: read again, so what another screen
      // saved meanwhile is not undone by the write below.
      draft = await this.mergeStoredEcommerce(store_id, processedDto);
      const latest = draft.ecommerce.inicio;
      if (faviconKey && latest && canReplaceIcon(latest.favicon_url)) {
        latest.favicon_url = faviconKey;
      }
    }
    const preparedEcommerce = draft.ecommerce;

    // Save to store_settings.settings.ecommerce (single source of truth). The store
    // branding stays unchanged (no sync from ecommerce).
    await this.saveEcommerce(store_id, preparedEcommerce);

    // Ensure ecommerce domain exists (for hostname only, no config duplication)
    let domain = await this.prisma.domain_settings.findFirst({
      where: { store_id, domain_type: 'ecommerce' },
    });

    if (!domain) {
      domain = await this.createEcommerceDomain(store_id, appType);
    } else {
      // Update app_type if needed (no config update)
      await this.prisma.domain_settings.updateMany({
        where: { id: domain.id, store_id, domain_type: 'ecommerce' },
        data: { app_type: appType, updated_at: new Date() },
      });
    }

    return preparedEcommerce;
  }

  /** The stored settings, and their ecommerce block with the request applied. */
  private async mergeStoredEcommerce(
    store_id: number,
    processedDto: ReturnType<EcommerceService['applyDefaultValues']>,
  ) {
    // Read now, not earlier: the whole row is written back.
    const storeSettings = await this.findStoreSettings(store_id);
    const currentSettings = mergeStoreSettingsWithDefaults(
      storeSettings?.settings,
    );
    const legacyEcommerce = currentSettings.ecommerce
      ? null
      : await this.findLegacyEcommerceConfig(store_id);
    const existingEcommerce =
      currentSettings.ecommerce ||
      legacyEcommerce ||
      ({} as Partial<EcommerceSettings>);

    // Merge with existing ecommerce config
    const mergedEcommerce: EcommerceSettings = {
      ...existingEcommerce,
      ...processedDto,
      enabled: true,
      slider: {
        ...existingEcommerce.slider,
        ...processedDto.slider,
        enable:
          processedDto.slider?.enable ??
          existingEcommerce.slider?.enable ??
          false,
        photos:
          processedDto.slider?.photos ?? existingEcommerce.slider?.photos ?? [],
      },
      inicio: {
        ...existingEcommerce.inicio,
        ...processedDto.inicio,
      },
      general: {
        ...existingEcommerce.general,
        ...processedDto.general,
      },
      home_sections: {
        ...existingEcommerce.home_sections,
        ...processedDto.home_sections,
      },
      // Preserve footer from DTO or existing, ensuring it's properly merged
      footer: processedDto.footer ?? existingEcommerce.footer,
    } as EcommerceSettings;

    // Sanitize URLs to S3 keys before storage
    return {
      settings: currentSettings,
      ecommerce: this.prepareEcommerceForStorage(mergedEcommerce),
      storedLogo: existingEcommerce.inicio?.logo_url,
    };
  }

  /**
   * Immediate storefront availability toggle.
   *
   * Deep-merges ONLY into `settings.ecommerce.general` — preserving
   * currency/locale/timezone/qr_* and every other key — and persists the full
   * settings object so no sibling section is dropped. Returns the updated
   * ecommerce settings block.
   */
  async updateAvailability(dto: UpdateStoreAvailabilityDto) {
    const store_id = RequestContextService.getStoreId();
    if (!store_id) throw new Error('Store ID not found in context');

    // 1. Read current settings merged with defaults (raw S3 keys, not signed).
    const storeSettings = await this.findStoreSettings(store_id);
    const currentSettings = mergeStoreSettingsWithDefaults(
      storeSettings?.settings,
    );
    const existingEcommerce =
      currentSettings.ecommerce || ({} as Partial<EcommerceSettings>);

    // 2. Deep-merge ONLY the general block: keep every existing general key and
    //    only overwrite store_available (+ unavailable_message when provided).
    const updatedEcommerce: EcommerceSettings = {
      ...existingEcommerce,
      enabled: existingEcommerce.enabled ?? true,
      general: {
        ...existingEcommerce.general,
        store_available: dto.store_available,
        ...(dto.unavailable_message !== undefined
          ? { unavailable_message: dto.unavailable_message }
          : {}),
      },
    } as EcommerceSettings;

    // 3. Persist the full settings object with only ecommerce swapped in.
    await this.saveEcommerce(store_id, updatedEcommerce);

    return updatedEcommerce;
  }

  /**
   * QUI-1228 — changes only the rules it receives, key by key, over what is
   * stored. Unlike `updateSettings`, it does not switch the online store on nor
   * create its domain: a store may set these rules for its other apps only.
   */
  async updateRules(dto: UpdateEcommerceRulesDto) {
    const store_id = RequestContextService.getStoreId();
    if (!store_id) throw new Error('Store ID not found in context');

    return this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await lockStoreSettings(tx, store_id);
      const row = await this.findStoreSettings(store_id, tx);
      // The stored JSON as it is, so no default is written along with the change.
      const saved: unknown = row?.settings;
      const stored: Record<string, unknown> = this.isRecord(saved)
        ? saved
        : { ...mergeStoreSettingsWithDefaults(null) };
      const ecommerce = deepMergeSettings(
        this.isRecord(stored.ecommerce) ? stored.ecommerce : { enabled: false },
        JSON.parse(JSON.stringify(dto)),
      );
      const settings = { ...stored, ecommerce } as any;

      if (row) {
        await tx.store_settings.updateMany({
          where: { store_id },
          data: { settings, updated_at: new Date() },
        });
      } else {
        await tx.store_settings.create({ data: { store_id, settings } });
      }

      return ecommerce;
    });
  }

  /**
   * Create ecommerce domain with hostname only (no config duplication)
   */
  private async createEcommerceDomain(store_id: number, appType: string) {
    const store = await this.prisma.stores.findUnique({
      where: { id: store_id },
      include: { organizations: true },
    });

    const slug = store?.slug || `${store_id}`;
    const existingDomains = await this.prisma.domain_settings.findMany({
      select: { hostname: true },
    });
    const existingHostnames: Set<string> = new Set(
      existingDomains.map((d) => d.hostname as string),
    );

    const hostname = this.domainGeneratorHelper.generateUnique(
      slug,
      DomainContext.ECOMMERCE,
      existingHostnames,
    );

    // Disable any existing active ecommerce domains
    await this.prisma.domain_settings.updateMany({
      where: {
        store_id,
        domain_type: 'ecommerce',
        status: 'active',
      },
      data: {
        status: 'disabled',
        is_primary: false,
        updated_at: new Date(),
      },
    });

    // Create domain with minimal config (hostname only, no ecommerce settings duplication)
    return this.prisma.domain_settings.create({
      data: {
        hostname,
        store_id,
        domain_type: 'ecommerce',
        app_type: appType,
        is_primary: false,
        ownership: 'vendix_subdomain',
        status: 'active',
        config: {}, // Empty config - settings live in store_settings
      },
    });
  }

  /**
   * Aplica valores por defecto a la configuración de e-commerce
   * Normaliza URLs de imágenes antes de persistir.
   */
  private applyDefaultValues(
    ecommerceDto: EcommerceSettingsDto,
  ): EcommerceSettingsDto {
    const settings = { ...ecommerceDto };

    if (settings.inicio) {
      // Legacy: inicio.colores is deprecated, we now use ecommerce.branding
      // Migration happens in updateSettings() when saving

      // Sanitize logo_url - extract S3 key from any signed URL
      if (settings.inicio.logo_url) {
        settings.inicio.logo_url = extractS3KeyFromUrl(
          settings.inicio.logo_url,
        );
      }
      if (settings.inicio.favicon_url) {
        settings.inicio.favicon_url = extractS3KeyFromUrl(
          settings.inicio.favicon_url,
        );
      }
    }

    // Sanitize slider photos - extract S3 keys from any signed URLs
    if (settings.slider?.photos && Array.isArray(settings.slider.photos)) {
      settings.slider.photos = settings.slider.photos.map((photo: any) => {
        const sanitizedPhoto = { ...photo };
        const sourceValue = photo.key || photo.url;
        const sanitizedKey = extractS3KeyFromUrl(sourceValue);
        if (sanitizedKey) {
          sanitizedPhoto.url = sanitizedKey;
          sanitizedPhoto.key = sanitizedKey;
        }
        return sanitizedPhoto;
      });
    }

    return settings;
  }

  /**
   * Upload slider image to S3
   */
  async uploadSliderImage(file: Buffer, filename: string) {
    const store_id = RequestContextService.getStoreId();
    if (!store_id) throw new Error('Store ID not found in context');

    // Obtener store con org para construir path con slugs
    const store = await this.prisma.stores.findUnique({
      where: { id: store_id },
      select: {
        id: true,
        slug: true,
        organizations: {
          select: { id: true, slug: true },
        },
      },
    });

    if (!store || !store.organizations) {
      throw new Error('Store or organization not found');
    }

    // Generar path organizado con slug-id
    const timestamp = Date.now();
    const clean_filename = filename.replace(/[^a-z0-9.]/gi, '_').toLowerCase();
    const basePath = this.s3PathHelper.buildEcommerceSliderPath(
      store.organizations,
      store,
    );
    const key = `${basePath}/${timestamp}-${clean_filename}`;

    // Cargar y optimizar imagen (S3Service se encarga de convertir a WebP y hacer el thumb)
    const result = await this.s3Service.uploadImage(file, key, {
      generateThumbnail: true,
      context: ImageContext.SLIDER,
      unsaved: true,
    });

    // Generar URL firmada temporal para previsualización inmediata en el frontend
    const signed_url = await this.s3Service.getPresignedUrl(result.key);

    return {
      key: result.key, // Esta es la clave que guardaremos en la DB
      url: signed_url, // Esta es la URL para verla ahora
      thumbKey: result.thumbKey,
    };
  }

  /**
   * Icon of the online store, made from its logo. Lives in its own folder: in
   * `favicons/` it would overwrite the files of the panel's icon. `null` when it
   * could not be made; saving goes on without it.
   */
  private async generateOnlineFavicon(
    store_id: number,
    logoKey: string,
  ): Promise<string | null> {
    if (logoKey.startsWith('http')) return null;
    try {
      const store = await this.prisma.stores.findUnique({
        where: { id: store_id },
        select: {
          id: true,
          slug: true,
          organizations: { select: { id: true, slug: true } },
        },
      });
      if (!store?.organizations) return null;

      const logo = await this.s3Service.downloadImage(logoKey);
      const folder = this.s3PathHelper.buildFaviconPath(
        store.organizations,
        store,
      );
      const result = await this.s3Service.generateAndUploadFaviconFromLogo(
        logo,
        `${folder}/ecommerce`,
      );
      return result?.faviconKey ?? null;
    } catch (error) {
      this.logger.warn(`Online favicon generation failed: ${error.message}`);
      return null;
    }
  }
}
