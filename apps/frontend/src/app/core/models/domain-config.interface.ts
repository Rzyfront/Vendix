// Re-export from environment.enum.ts for compatibility
export { DomainType, AppType, AppEnvironment } from './environment.enum';
import { AppType as AppTypeImport } from './environment.enum';
import { Currency } from '../../shared/pipes/currency/currency.pipe';
import { ImageSizes } from '../../shared/utils/image-sizes.util';

// ============================================================================
// Domain Config (Frontend internal state)
// ============================================================================
export interface DomainConfig {
  domainType: string; // DomainType enum value
  environment: AppTypeImport; // AppType enum value
  organization_slug?: string;
  organization_name?: string;
  store_slug?: string;
  store_name?: string;
  organization_id?: number;
  store_id?: number;
  customConfig?: DomainCustomConfig;
  store_logo_url?: string;
  store_logo_url_sizes?: ImageSizes | null;
  isVendixDomain: boolean;
  isMainVendixDomain: boolean;
  hostname: string;
}

// ============================================================================
// Custom Config (data from backend)
// ============================================================================
export interface DomainCustomConfig {
  // NUEVO: Branding desde store_settings
  branding?: BrandingConfig;
  fonts?: FontsConfig;
  ecommerce?: EcommerceConfig;
  publication?: PublicationConfig;
  currency?: Currency;

  // Legacy: Security y routing metadata
  security?: {
    cors_origins?: string[];
    session_timeout?: number;
    max_login_attempts?: number;
  };
  routing?: {
    is_primary?: boolean;
    custom_hostname_redirect?: string;
  };

  // Legacy: Landing page config (para compatibilidad con org-landing y store-landing)
  title?: string;
  description?: string;
  features?: Record<string, any>;
}

// ============================================================================
// Branding Config (desde store_settings.branding)
// ============================================================================
export interface BrandingConfig {
  name: string;
  primary_color: string;
  secondary_color: string;
  accent_color: string;
  background_color: string;
  surface_color: string;
  text_color: string;
  text_secondary_color: string;
  text_muted_color: string;
  logo_url?: string;
  favicon_url?: string;
  custom_css?: string;
}

// ============================================================================
// Fonts Config (desde store_settings.fonts)
// ============================================================================
export interface FontsConfig {
  primary: string;
  secondary: string;
  headings: string;
}

// ============================================================================
// Publication Config (desde store_settings.publication)
// ============================================================================
export interface PublicationConfig {
  store_published: boolean;
  ecommerce_enabled: boolean;
  landing_enabled: boolean;
  maintenance_mode: boolean;
  maintenance_message?: string;
  allow_public_access: boolean;
}

// ============================================================================
// Ecommerce Config (desde store_settings.ecommerce)
// ============================================================================
export interface EcommerceConfig {
  enabled: boolean;
  /**
   * General storefront availability, resolved by the backend from the manual
   * toggle or the calculated business-hours window. When `store_available` is
   * `false`, the public storefront (STORE_ECOMMERCE) surfaces the full-screen
   * "store unavailable" banner. `unavailable_message` already comes resolved
   * (manual message or calculated schedule text). Backend also hard-blocks
   * checkout with HTTP 403 + `error_code: 'ECOM_CHECKOUT_004'`.
   */
  general?: {
    store_available?: boolean;
    unavailable_message?: string;
    currency?: string;
    locale?: string;
    timezone?: string;
  };
  slider?: {
    enable: boolean;
    photos: Array<{
      url?: string;
      title?: string;
      caption?: string;
      action_type?: 'none' | 'internal_url' | 'external_url' | 'product' | 'category' | 'brand';
      action_label?: string;
      action_url?: string;
      product_id?: number;
      category_id?: number;
      brand_id?: number;
      open_in_new_tab?: boolean;
    }>;
  };
  home_sections?: {
    slider?: EcommerceHomeSectionConfig;
    welcome?: EcommerceHomeSectionConfig;
    categories?: EcommerceHomeSectionConfig;
    brands?: EcommerceHomeSectionConfig;
    featured_products?: EcommerceHomeSectionConfig;
  };
  inicio?: {
    titulo?: string;
    parrafo?: string;
    logo_url?: string;
    colores?: {
      primary_color: string;
      secondary_color: string;
      accent_color: string;
    };
  };
  catalog?: {
    products_per_page: number;
    show_out_of_stock: boolean;
    allow_reviews: boolean;
    show_variants: boolean;
    show_related_products: boolean;
    enable_filters: boolean;
    // Opt-in: selector de presentación de venta (multi-tarifa) en la ficha de
    // producto. Default `false`, así que se lee con `=== true` (ausente ⇒ off),
    // NO con el patrón `!== false` que usa `show_variants` (default `true`).
    enable_sale_unit_selector: boolean;
    // Opt-in: muestra el tiempo de preparación del producto en el catálogo
    // público (lista y detalle). Ausente ⇒ apagado (se lee `=== true`).
    show_preparation_time?: boolean;
    // Opt-in (QUI-1292): filtros rápidos por categoría bajo el navbar.
    enable_quick_filters?: boolean;
  };
  cart?: {
    allow_guest_checkout: boolean;
    cart_expiration_hours: number;
    max_quantity_per_item: number;
    save_for_later: boolean;
  };
  checkout?: {
    require_registration: boolean;
    // Opt-in: reservar sin iniciar sesión. Ausente ⇒ apagado (`=== true`).
    allow_guest_booking?: boolean;
    guest_email_required: boolean;
    create_account_after_order: boolean;
    terms_required: boolean;
    guest_newsletter_opt_in: boolean;
    whatsapp_checkout?: boolean;
    whatsapp_number?: string;
    whatsapp_pitch?: string;
    require_payment_receipt?: boolean;
    // Opt-in (QUI-1227): «Mostrar impuestos en el detalle del carrito».
    // Ausente ⇒ oculto (se lee `=== true`).
    show_tax_breakdown?: boolean;
    // Opt-in (QUI-1138): paso «¿Se te olvidó algo?» antes de pagar.
    // Ausente o `enabled !== true` ⇒ el checkout no cambia.
    cross_sell?: {
      enabled?: boolean;
      title?: string;
      product_ids?: number[];
      category_ids?: number[];
      max_items?: number;
    };
  };
  orders?: {
    // Opt-out: oculta la barra de progreso de seguimiento en /pedido/:token.
    // Ausente ⇒ visible: se lee con `!== true`.
    hide_tracking_progress?: boolean;
    // Opt-out: oculta el ETA de preparación en /pedido/:token.
    // Ausente ⇒ visible: se lee con `!== true`.
    hide_prep_eta?: boolean;
  };
  shipping?: {
    free_shipping_threshold?: number;
    calculate_tax_before_shipping: boolean;
    multiple_shipping_addresses: boolean;
  };
}

export interface EcommerceHomeSectionConfig {
  enabled?: boolean;
  title?: string;
  subtitle?: string;
  limit?: number;
  sort_order?: number;
}

// ============================================================================
// Domain Resolution Response (API response)
// ============================================================================
export interface DomainResolutionResponse {
  success: boolean;
  message: string;
  data: DomainResolution;
}

// ============================================================================
// Domain Resolution (data from backend /public/domains/resolve)
// ============================================================================
export interface DomainResolution {
  id: number;
  hostname: string;
  organization_id: number;
  store_id?: number;

  // NUEVO: app_type directo del backend (única fuente de verdad)
  app: string; // AppType enum value from backend

  // NUEVO: Branding desde store_settings
  branding?: BrandingConfig;
  fonts?: FontsConfig;

  // NUEVO: Ecommerce settings desde store_settings
  ecommerce?: EcommerceConfig;

  // NUEVO: Publication settings desde store_settings
  publication?: PublicationConfig;

  // Currency details from store settings
  currency?: Currency;

  // Config (sin app - app_type es campo directo)
  config?: {
    branding?: any;
    security?: any;
  };

  created_at: string;
  updated_at: string;
  organization_name: string;
  organization_slug: string;
  domain_type: string; // Legacy: domain_type_enum value
  raw_domain_type?: 'vendix_core' | 'organization' | 'store' | 'ecommerce';
  status: string;
  ssl_status: string;
  is_primary: boolean;
  store_slug?: string;
  store_name?: string;
  store_logo_url?: string;
  store_logo_url_sizes?: ImageSizes | null;
  ownership?: string;
}
