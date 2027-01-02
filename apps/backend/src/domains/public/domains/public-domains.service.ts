import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { app_type_enum, domain_type_enum } from '@prisma/client';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { S3Service } from '@common/services/s3.service';
import { isApiPartnerOrg } from '../../auth/helpers/api-partner-scope.helper';
import { computeNextOpenMessage } from '../../store/settings/utils/next-open-time.util';
import { VENDIX_BRAND_COLORS } from '@common/constants/vendix-brand-colors';

/**
 * 🌐 Public Domains Service
 *
 * Handles domain resolution logic for public endpoints.
 * Uses GlobalPrismaService to avoid organization context requirements.
 *
 * NUEVO ESTÁNDAR: app_type es la única fuente de verdad para el tipo de aplicación.
 * El branding se obtiene desde store_settings (no desde domain.config).
 */
@Injectable()
export class PublicDomainsService {
  private readonly logger = new Logger(PublicDomainsService.name);

  constructor(
    private readonly globalPrisma: GlobalPrismaService,
    private readonly s3Service: S3Service,
  ) {}

  /**
   * Resolve domain configuration by hostname
   *
   * NUEVO ESTÁNDAR:
   * - app_type viene directo del domain (no hay mapping)
   * - branding viene de store_settings (no de domain.config)
   * - ecommerce settings vienen de store_settings
   */
  async resolveDomain(hostname: string, subdomain?: string) {
    hostname = hostname.trim().toLowerCase();
    this.logger.log(`🔍 Resolving domain: ${hostname}`);

    const domain = await this.globalPrisma.domain_settings.findFirst({
      where: {
        hostname: { equals: hostname, mode: 'insensitive' },
        status: 'active',
      },
      include: {
        organization: {
          select: {
            id: true,
            name: true,
            slug: true,
            account_type: true,
          },
        },
        store: {
          select: {
            id: true,
            name: true,
            slug: true,
            logo_url: true,
          },
        },
      },
    });

    if (!domain) {
      throw new NotFoundException(`Domain ${hostname} not found`);
    }

    // S14 (K1): las tiendas de una organización API_PARTNER no se publican
    // (tienda online, landing ni apps de tienda): responden como un dominio
    // inexistente. Los dominios de la organización (sin tienda) no cambian.
    if (domain.store_id && isApiPartnerOrg(domain.organization)) {
      throw new NotFoundException(`Domain ${hostname} not found`);
    }

    // DERIVE-IN-READ: el tipo de app se deriva de `domain_type` (la fuente de
    // verdad sin sesión), NO se lee crudo de `app_type`. El `app_type`
    // almacenado puede haber quedado en el default VENDIX_LANDING del schema
    // para filas históricas; VENDIX_LANDING solo es válido para dominios core
    // de Vendix (domain_type === 'vendix_core'). Cualquier subdominio de
    // tienda/organización DEBE resolver a su app concreta.
    const appType = this.deriveAppType(
      domain.domain_type,
      domain.app_type,
      domain.store_id,
      domain.organization_id,
    );

    // Fetch settings based on domain type
    let branding: any = null;
    let ecommerceSettings: any = null;
    let publicationSettings: any = null;
    let fontsSettings: any = null;
    let generalSettings: any = null;

    // 1. If it's a STORE domain → read from store_settings
    if (domain.store_id) {
      const storeSettings = await this.globalPrisma.store_settings.findUnique({
        where: { store_id: domain.store_id },
      });

      if (storeSettings) {
        const settingsData = storeSettings.settings as any;
        const storeBranding = settingsData?.branding;
        ecommerceSettings = settingsData?.ecommerce;
        publicationSettings = settingsData?.publication;
        fontsSettings = settingsData?.fonts;
        generalSettings = settingsData?.general;

        // CLAVE: Para dominios STORE_ECOMMERCE, usar ecommerce.inicio como fuente de verdad
        // Se usa el app_type DERIVADO para ser robusto ante filas con app_type
        // almacenado obsoleto (VENDIX_LANDING) en dominios ecommerce.
        if (appType === 'STORE_ECOMMERCE' && ecommerceSettings?.inicio) {
          // Construir branding desde inicio (única fuente de verdad para ecommerce)
          const inicioColores = ecommerceSettings.inicio.colores || {};
          branding = {
            // Colores desde inicio.colores
            primary_color:
              inicioColores.primary_color ||
              storeBranding?.primary_color ||
              VENDIX_BRAND_COLORS.primary,
            secondary_color:
              inicioColores.secondary_color ||
              storeBranding?.secondary_color ||
              VENDIX_BRAND_COLORS.secondary,
            accent_color:
              inicioColores.accent_color ||
              storeBranding?.accent_color ||
              VENDIX_BRAND_COLORS.accent,
            // Colores de fondo/texto con defaults
            background_color: VENDIX_BRAND_COLORS.background,
            surface_color: VENDIX_BRAND_COLORS.surface,
            text_color: VENDIX_BRAND_COLORS.text,
            text_secondary_color: VENDIX_BRAND_COLORS.textSecondary,
            text_muted_color: VENDIX_BRAND_COLORS.textMuted,
            // Logo y favicon desde inicio o store branding
            name: storeBranding?.name,
            logo_url:
              ecommerceSettings.inicio.logo_url || storeBranding?.logo_url,
            favicon_url:
              ecommerceSettings.inicio.favicon_url ||
              storeBranding?.favicon_url,
          };
        } else {
          // For non-ecommerce domains (STORE_ADMIN, etc.), use store branding
          branding = storeBranding;
        }

        // Sign branding images
        if (branding?.logo_url && !branding.logo_url.startsWith('http')) {
          branding.logo_url = await this.s3Service.signUrl(branding.logo_url);
        }
        if (branding?.favicon_url && !branding.favicon_url.startsWith('http')) {
          branding.favicon_url = await this.s3Service.signUrl(
            branding.favicon_url,
          );
        }

        // Sign ecommerce images
        if (ecommerceSettings) {
          await this.signEcommerceImages(ecommerceSettings);
        }

        // Store-unavailable fallback message: if the store is explicitly
        // closed for checkout and no custom message was configured, derive a
        // "next open" hint from the POS business hours so the storefront can
        // tell the customer when the store reopens.
        if (
          ecommerceSettings?.general?.store_available === false &&
          !ecommerceSettings.general.unavailable_message?.trim()
        ) {
          const timezone =
            generalSettings?.timezone ||
            settingsData?.general?.timezone ||
            'America/Bogota';
          const nextOpenMessage = computeNextOpenMessage(
            settingsData?.pos?.business_hours,
            timezone,
            settingsData?.pos?.schedule_mode,
          );
          if (nextOpenMessage) {
            ecommerceSettings.general.unavailable_message = nextOpenMessage;
          }
        }
      }
    }
    // 2. If it's an ORGANIZATION domain (no store_id) → read from organization_settings
    else if (domain.organization_id) {
      const orgSettings =
        await this.globalPrisma.organization_settings.findUnique({
          where: { organization_id: domain.organization_id },
        });

      if (orgSettings) {
        const settingsData = orgSettings.settings as any;
        branding = settingsData?.branding;
        fontsSettings = settingsData?.fonts;
        // Organizations don't have ecommerce/publication settings

        // Sign branding images
        if (branding?.logo_url && !branding.logo_url.startsWith('http')) {
          branding.logo_url = await this.s3Service.signUrl(branding.logo_url);
        }
        if (branding?.favicon_url && !branding.favicon_url.startsWith('http')) {
          branding.favicon_url = await this.s3Service.signUrl(
            branding.favicon_url,
          );
        }
      }
    }

    // Legacy: Procesar config existente para compatibilidad
    const config = (domain.config as any) || {};

    // Legacy: Firmar imágenes en config si existen (para compatibilidad)
    if (
      domain.domain_type === 'ecommerce' ||
      domain.app_type === 'STORE_ECOMMERCE'
    ) {
      await this.signEcommerceImages(config);
    }

    // Lookup currency details from the currencies table
    let currencyDetails: any = null;
    if (generalSettings?.currency) {
      currencyDetails = await this.globalPrisma.currencies.findUnique({
        where: { code: generalSettings.currency },
        select: {
          code: true,
          name: true,
          symbol: true,
          decimal_places: true,
          position: true,
          format_style: true,
          state: true,
        },
      });
    }

    // Firmar logo de la tienda
    const signedStoreLogo = domain.store?.logo_url
      ? await this.s3Service.signUrl(domain.store.logo_url)
      : null;

    return {
      id: domain.id,
      hostname: domain.hostname,
      organization_id: domain.organization_id!,
      store_id: domain.store_id ?? undefined,

      // DERIVADO de domain_type (ver deriveAppType). VENDIX_LANDING solo se
      // emite para dominios core; tiendas/organizaciones resuelven su app real.
      app: appType,

      // NUEVO: Branding desde store_settings
      branding,
      fonts: fontsSettings,

      // NUEVO: Ecommerce settings desde store_settings
      ecommerce: ecommerceSettings,

      // NUEVO: Publication settings desde store_settings
      publication: publicationSettings,

      // Currency details from the currencies table
      currency: currencyDetails,

      // Config sin app (app_type es campo directo)
      config: config || {},

      created_at: domain.created_at?.toISOString() || new Date().toISOString(),
      updated_at: domain.updated_at?.toISOString() || new Date().toISOString(),
      store_name: domain.store?.name,
      store_slug: domain.store?.slug,
      store_logo_url: signedStoreLogo,
      organization_name: domain.organization?.name,
      organization_slug: domain.organization?.slug,
      domain_type: domain.domain_type, // Legacy: mantener para compatibilidad
      status: domain.status,
      ssl_status: domain.ssl_status,
      is_primary: domain.is_primary,
      ownership: domain.ownership,
    };
  }

  /**
   * Deriva el app_type a devolver en la resolución de dominio a partir de
   * `domain_type` (fuente de verdad sin sesión).
   *
   * Regla dura: `VENDIX_LANDING` SOLO se emite para dominios core de Vendix
   * (`domain_type === 'vendix_core'`). Cualquier subdominio de tienda u
   * organización resuelve a su app concreta:
   *   - store        → STORE_LANDING
   *   - organization → ORG_LANDING
   *   - ecommerce    → STORE_ECOMMERCE
   *
   * Defensivo: si `domain_type` es null/desconocido, cae al `app_type`
   * almacenado, pero NUNCA emite VENDIX_LANDING para un dominio que tiene
   * store_id (→ STORE_LANDING) u organization_id (→ ORG_LANDING).
   */
  private deriveAppType(
    domainType: domain_type_enum | null | undefined,
    storedAppType: app_type_enum | null | undefined,
    storeId: number | null | undefined,
    organizationId: number | null | undefined,
  ): app_type_enum {
    // Regla dura: VENDIX_LANDING SOLO es válido para dominios core de Vendix.
    // Corrección QUIRÚRGICA: únicamente reparamos el caso defectuoso — una fila
    // NO-core cuyo app_type quedó en el default VENDIX_LANDING — derivando el app
    // concreto desde domain_type. Cualquier otro app_type almacenado es INTENCIONAL
    // y se PRESERVA: los dominios de admin dedicados (admin-*.vendix.com) tienen
    // domain_type='store'/'organization' pero app_type=STORE_ADMIN/ORG_ADMIN, y NO
    // deben degradarse a landing. También se preservan STORE_LANDING/ORG_LANDING/
    // STORE_ECOMMERCE ya correctos y VENDIX_ADMIN en dominios core.
    const isLeakedLanding =
      storedAppType === 'VENDIX_LANDING' && domainType !== 'vendix_core';

    if (!isLeakedLanding) {
      return (
        storedAppType ??
        this.fallbackAppType(domainType, storeId, organizationId)
      );
    }

    // Fila NO-core con VENDIX_LANDING obsoleto → derivar el app correcto.
    return this.fallbackAppType(domainType, storeId, organizationId);
  }

  /**
   * Deriva el app_type "landing/ecommerce" correcto para un dominio no-core a
   * partir de su `domain_type` (o de la presencia de store_id/organization_id
   * como red de seguridad). NUNCA emite VENDIX_LANDING para un dominio con dueño.
   */
  private fallbackAppType(
    domainType: domain_type_enum | null | undefined,
    storeId: number | null | undefined,
    organizationId: number | null | undefined,
  ): app_type_enum {
    switch (domainType) {
      case 'store':
        return 'STORE_LANDING';
      case 'organization':
        return 'ORG_LANDING';
      case 'ecommerce':
        return 'STORE_ECOMMERCE';
      case 'vendix_core':
        return 'VENDIX_LANDING';
      default:
        if (storeId) return 'STORE_LANDING';
        if (organizationId) return 'ORG_LANDING';
        return 'VENDIX_LANDING';
    }
  }

  /**
   * Firma recursivamente las URLs de imágenes en la configuración de ecommerce
   */
  private async signEcommerceImages(config: any) {
    if (!config) return;

    // 1. Firmar Slider
    if (config.slider?.photos && Array.isArray(config.slider.photos)) {
      for (const photo of config.slider.photos) {
        if (photo.url && !photo.url.startsWith('http')) {
          photo.url = await this.s3Service.signUrl(photo.url);
        }
      }
    }

    // 2. Firmar Logo en Inicio (fuente de verdad para ecommerce)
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
  }

  async resolveByStoreId(
    storeId: number,
  ): Promise<{ store_id: number; organization_id: number }> {
    // Only active stores can be selected through `x-store-id` / `?store_id=`.
    const store = await this.globalPrisma.stores.findFirst({
      where: { id: storeId, is_active: true },
      select: {
        id: true,
        organization_id: true,
        organizations: { select: { account_type: true } },
      },
    });

    // S14 (K1): una tienda de aliado API no se elige por `x-store-id`.
    if (!store || isApiPartnerOrg(store.organizations)) {
      throw new NotFoundException(`Store ${storeId} not found`);
    }

    return {
      store_id: store.id,
      organization_id: store.organization_id,
    };
  }

  /**
   * Check if a hostname is available
   */
  async checkHostnameAvailability(hostname: string) {
    this.logger.log(`🔍 Checking hostname availability: ${hostname}`);

    const existing = await this.globalPrisma.domain_settings.findFirst({
      where: {
        hostname,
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

    return {
      available: !existing,
      reason: existing ? 'Hostname already exists' : undefined,
    };
  }
}
