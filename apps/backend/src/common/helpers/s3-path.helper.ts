import { Injectable } from '@nestjs/common';
import { isSafeS3Key } from './s3-url.helper';

/**
 * Path segments that identify a BRANDING asset (logo / favicon).
 * Only these may be used as the source of a derived PWA icon.
 */
const BRANDING_KEY_SEGMENTS = ['/logos/', '/favicons/'] as const;

/**
 * Path segments explicitly rejected as branding sources. Content images
 * (products, sliders, ads, receipts, avatars) must never become the app icon.
 */
const NON_BRANDING_KEY_SEGMENTS = [
  '/ecommerce/slider/',
  '/products/',
  '/categories/',
  '/marketing/',
  '/receipts/',
  '/avatars/',
] as const;

/**
 * `organizations/{org_slug}-{org_id}/stores/{store_slug}-{store_id}/` — el
 * `[^/]+` es codicioso, así que el id capturado es siempre el último `-N`.
 */
const STORE_FOLDER_PREFIX = /^organizations\/[^/]+-(\d+)\/stores\/[^/]+-(\d+)\//;

/**
 * Quita los slugs de la carpeta de la tienda y deja sólo los ids
 * (`organizations/{org_id}/stores/{store_id}/...`).
 *
 * Las claves ya guardadas conservan el slug con el que se subieron; si la
 * tienda (o la organización) cambia de slug (QUI-1003), un `startsWith` contra
 * el prefijo reconstruido con el slug NUEVO las daría por ajenas. Comparar con
 * esta forma mantiene la pertenencia anclada en los ids, que no cambian.
 */
export function withoutStoreFolderSlugs(key: string): string {
  return key.replace(STORE_FOLDER_PREFIX, 'organizations/$1/stores/$2/');
}

/**
 * Original privado de buena calidad que acompaña a una imagen pública (misma
 * carpeta, como `thumb_`). De él salen los tamaños; nunca se entrega.
 */
export const ORIGINAL_IMAGE_PREFIX = 'original_';

export function originalImageKey(key: string): string {
  return key.replace(/[^/]+$/, `${ORIGINAL_IMAGE_PREFIX}$&`);
}

/**
 * Interface for organization data needed to build S3 paths
 */
export interface S3OrgContext {
  id: number;
  slug: string;
}

/**
 * Interface for store data needed to build S3 paths
 */
export interface S3StoreContext {
  id: number;
  slug: string;
}

/**
 * S3 Path Helper
 *
 * Centralizes the construction of S3 paths for assets.
 * Uses slug-id format to ensure uniqueness across environments.
 *
 * @example
 * // Path: organizations/my-org-1/stores/my-store-2/products
 * const path = s3PathHelper.buildProductPath(org, store);
 */
@Injectable()
export class S3PathHelper {
  /**
   * Builds the base path for an organization
   * @returns organizations/{slug}-{id}
   */
  buildOrgPath(org: S3OrgContext): string {
    return `organizations/${org.slug}-${org.id}`;
  }

  /**
   * Builds the base path for a store within an organization
   * @returns organizations/{org_slug}-{org_id}/stores/{store_slug}-{store_id}
   */
  buildStorePath(org: S3OrgContext, store: S3StoreContext): string {
    return `${this.buildOrgPath(org)}/stores/${store.slug}-${store.id}`;
  }

  /**
   * Builds the path for product assets
   * @returns organizations/{org_slug}-{org_id}/stores/{store_slug}-{store_id}/products
   */
  buildProductPath(org: S3OrgContext, store: S3StoreContext): string {
    return `${this.buildStorePath(org, store)}/products`;
  }

  /**
   * Builds the path for category assets
   * @returns organizations/{org_slug}-{org_id}/stores/{store_slug}-{store_id}/categories
   */
  buildCategoryPath(org: S3OrgContext, store: S3StoreContext): string {
    return `${this.buildStorePath(org, store)}/categories`;
  }

  /**
   * Builds the path for hospitality assets (room type photos)
   * @returns organizations/{org_slug}-{org_id}/stores/{store_slug}-{store_id}/lodging
   */
  buildLodgingPath(org: S3OrgContext, store: S3StoreContext): string {
    return `${this.buildStorePath(org, store)}/lodging`;
  }

  /**
   * Builds the path for brand assets
   * @returns organizations/{org_slug}-{org_id}/stores/{store_slug}-{store_id}/brands
   */
  buildBrandPath(org: S3OrgContext, store: S3StoreContext): string {
    return `${this.buildStorePath(org, store)}/brands`;
  }

  /**
   * Builds the path for store logos
   * @returns organizations/{org_slug}-{org_id}/stores/{store_slug}-{store_id}/logos
   */
  buildStoreLogoPath(org: S3OrgContext, store: S3StoreContext): string {
    return `${this.buildStorePath(org, store)}/logos`;
  }

  /**
   * Builds the path for ecommerce slider images
   * @returns organizations/{org_slug}-{org_id}/stores/{store_slug}-{store_id}/ecommerce/slider
   */
  buildEcommerceSliderPath(org: S3OrgContext, store: S3StoreContext): string {
    return `${this.buildStorePath(org, store)}/ecommerce/slider`;
  }

  /**
   * Builds the path for AI-generated marketing ad assets
   * @returns organizations/{org_slug}-{org_id}/stores/{store_slug}-{store_id}/marketing/anuncios
   */
  buildMarketingAnunciosPath(org: S3OrgContext, store: S3StoreContext): string {
    return `${this.buildStorePath(org, store)}/marketing/anuncios`;
  }

  /**
   * Builds the path for images of the store email templates (QUI-1131)
   * @returns organizations/{org_slug}-{org_id}/stores/{store_slug}-{store_id}/marketing/email-templates
   */
  buildEmailTemplatesPath(org: S3OrgContext, store: S3StoreContext): string {
    return `${this.buildStorePath(org, store)}/marketing/email-templates`;
  }

  /**
   * Builds the path for favicon assets
   * @returns organizations/{org_slug}-{org_id}/stores/{store_slug}-{store_id}/favicons
   */
  buildFaviconPath(org: S3OrgContext, store: S3StoreContext): string {
    return `${this.buildStorePath(org, store)}/favicons`;
  }

  /**
   * Builds the path for user avatars
   * @returns organizations/{org_slug}-{org_id}/users/{user_id}/avatars
   */
  buildAvatarPath(org: S3OrgContext, userId: number): string {
    return `${this.buildOrgPath(org)}/users/${userId}/avatars`;
  }

  /**
   * Builds the path for organization-level assets (brands, logos)
   * @returns organizations/{org_slug}-{org_id}/{entityType}
   */
  buildOrgEntityPath(org: S3OrgContext, entityType: string): string {
    return `${this.buildOrgPath(org)}/${entityType}`;
  }

  /**
   * Builds the path for support ticket attachments
   * @returns organizations/{org_slug}-{org_id}/support/{ticket_id}
   */
  buildSupportPath(org: S3OrgContext, ticketId: number): string {
    return `${this.buildOrgPath(org)}/support/${ticketId}`;
  }

  /**
   * Builds the path for expense receipt uploads
   * @returns organizations/{org_slug}-{org_id}/stores/{store_slug}-{store_id}/receipts
   */
  buildReceiptPath(org: S3OrgContext, store: S3StoreContext): string {
    return `${this.buildStorePath(org, store)}/receipts`;
  }

  /**
   * QUI-1330 — extractos bancarios originales. Privados: solo se bajan con un
   * enlace firmado corto, nunca se publican.
   * @returns {storePath}/bank-statements
   */
  buildBankStatementPath(org: S3OrgContext, store: S3StoreContext): string {
    return `${this.buildStorePath(org, store)}/bank-statements`;
  }

  /**
   * QUI-855 — documentos de factura de compra escaneados con IA (antes de que
   * exista la orden de compra que los liga).
   * @returns {storePath}/purchase-orders/scans
   */
  buildPurchaseOrderScanPath(org: S3OrgContext, store: S3StoreContext): string {
    return `${this.buildStorePath(org, store)}/purchase-orders/scans`;
  }

  /**
   * QUI-855 — adjuntos de una orden de compra.
   * @returns {storePath}/purchase-orders/attachments/{poId}
   */
  buildPurchaseOrderAttachmentPath(
    org: S3OrgContext,
    store: S3StoreContext,
    purchaseOrderId: number,
  ): string {
    return `${this.buildStorePath(org, store)}/purchase-orders/attachments/${purchaseOrderId}`;
  }

  /**
   * QUI-1382 — soporte que entregó el proveedor de un documento soporte.
   * @returns {storePath}/support-documents/{invoiceId}
   */
  buildSupportDocumentAttachmentPath(
    org: S3OrgContext,
    store: S3StoreContext,
    invoiceId: number,
  ): string {
    return `${this.buildStorePath(org, store)}/support-documents/${invoiceId}`;
  }

  /**
   * QUI-1524 — fotos y documentos que la tienda envía desde la Bandeja.
   * @returns {storePath}/crm/whatsapp-media/outbound/{conversationId}
   */
  buildCrmOutboundMediaPath(
    org: S3OrgContext,
    store: S3StoreContext,
    conversationId: number,
  ): string {
    return `${this.buildStorePath(org, store)}/crm/whatsapp-media/outbound/${conversationId}`;
  }

  /**
   * Builds the path for bank account logo uploads
   * @returns organizations/{org_slug}-{org_id}/stores/{store_slug}-{store_id}/bank-account-logos
   */
  buildBankAccountLogoPath(org: S3OrgContext, store: S3StoreContext): string {
    return `${this.buildStorePath(org, store)}/bank-account-logos`;
  }

  /**
   * Builds the path for global help center article images (no org/store scope)
   * @returns global/help-center/articles
   */
  buildHelpCenterPath(): string {
    return 'global/help-center/articles';
  }

  /**
   * Builds the path for global video library assets (no org/store scope).
   * @returns global/video-library/videos
   */
  buildVideoLibraryPath(): string {
    return 'global/video-library/videos';
  }

  /**
   * Biblioteca oficial de documentos fiscales (global, sin organización).
   * @returns global/fiscal-library
   */
  buildFiscalLibraryPath(): string {
    return 'global/fiscal-library';
  }

  /**
   * Builds the path for global notification sound assets (no org/store scope).
   * @returns global/notification-sounds
   */
  buildNotificationSoundsPath(): string {
    return 'global/notification-sounds';
  }

  /**
   * Builds the path for PWA icons derived from a tenant logo.
   * `basePath` is normally the store path (see `buildStorePath`).
   *
   * @returns `{basePath}/branding/pwa`
   */
  buildPwaIconPath(basePath: string): string {
    const normalized = (basePath ?? '').trim().replace(/\/+$/, '');
    return `${normalized}/branding/pwa`;
  }

  /**
   * Whether an S3 key points to a BRANDING asset (tenant logo or favicon),
   * i.e. something legitimate to derive a PWA app icon from.
   *
   * Accepts keys whose path contains the `/logos/` or `/favicons/` segment and
   * rejects content asset paths (slider, products, categories, marketing,
   * receipts, avatars) as well as unsafe keys (path traversal).
   */
  isBrandingAssetKey(key: string | null | undefined): boolean {
    if (!key || typeof key !== 'string') {
      return false;
    }

    const trimmed = key.trim();
    if (!trimmed || !isSafeS3Key(trimmed)) {
      return false;
    }

    // Wrap in slashes so leading/trailing segments also match the `/x/` form
    const normalized = `/${trimmed.replace(/^\/+/, '').replace(/\/+$/, '')}/`;

    if (NON_BRANDING_KEY_SEGMENTS.some((seg) => normalized.includes(seg))) {
      return false;
    }

    return BRANDING_KEY_SEGMENTS.some((seg) => normalized.includes(seg));
  }
}

/**
 * Whether an S3 key belongs to a store's product image space:
 * - Product uploads built by `S3PathHelper.buildProductPath`:
 *   `organizations/{org_slug}-{org_id}/stores/{store_slug}-{store_id}/products/{file}`
 * - Images generated by Vex/Vexi (`ai_generate_image`):
 *   `vexi-generated/stores/{store_id}/{file}`
 *
 * Rejects unsafe keys (path traversal, null bytes, query/fragment/backslash),
 * URLs, keys from another store/organization, and keys outside those folders.
 */
export function isStoreProductImageKey(
  key: string | null | undefined,
  storeId: number | null | undefined,
  organizationId?: number | null,
): boolean {
  if (!key || typeof key !== 'string') return false;
  if (
    typeof storeId !== 'number' ||
    !Number.isInteger(storeId) ||
    storeId <= 0
  ) {
    return false;
  }

  const trimmed = key.trim();
  if (
    !trimmed ||
    trimmed !== key ||
    !isSafeS3Key(trimmed) ||
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    trimmed.includes('\\') ||
    /^https?:\/\//i.test(trimmed)
  ) {
    return false;
  }

  const generatedPattern = new RegExp(
    `^vexi-generated/stores/${storeId}/[^/]+(?:/[^/]+)*$`,
  );
  if (generatedPattern.test(trimmed)) {
    return true;
  }

  const orgSegment =
    typeof organizationId === 'number' &&
    Number.isInteger(organizationId) &&
    organizationId > 0
      ? `[^/]+-${organizationId}`
      : `[^/]+-\\d+`;
  const productPattern = new RegExp(
    `^organizations/${orgSegment}/stores/[^/]+-${storeId}/products/[^/]+(?:/[^/]+)*$`,
  );
  return productPattern.test(trimmed);
}
