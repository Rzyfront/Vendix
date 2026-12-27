/**
 * E-commerce Settings Interface
 * Matches backend EcommerceSettingsDto structure
 */

/**
 * Colores de la sección inicio
 */
export interface InicioColores {
  primary_color?: string;
  secondary_color?: string;
  accent_color?: string;
}

/**
 * Sección Inicio de e-commerce
 */
export interface InicioSettings {
  titulo?: string;
  parrafo?: string;
  logo_url?: string | null;
  favicon_url?: string | null;
  colores?: InicioColores;
}

export interface EcommerceSettings {
  // App type identifier
  app?: string;

  // Sección Inicio
  inicio?: InicioSettings;

  // Configuración General
  general?: {
    currency?: string;
    locale?: string;
    timezone?: string;
    qr_code_url?: string;
    qr_code_data_url?: string;
    qr_code_generated_at?: string;
    /** Disponibilidad pública de la tienda (default true). */
    store_available?: boolean;
    /** Mensaje mostrado a clientes cuando la tienda está desactivada. */
    unavailable_message?: string;
  };

  // Slider Principal
  slider?: {
    enable?: boolean;
    photos?: SliderPhoto[];
    /** QUI-1310: logo de la tienda como foto de perfil del slider (todo el bloque). */
    profile_logo?: {
      enabled?: boolean;
      shape?: 'circle' | 'rounded';
      position?: 'left' | 'right';
    };
  };

  home_sections?: {
    slider?: HomeSectionSettings;
    welcome?: HomeSectionSettings;
    categories?: HomeSectionSettings;
    brands?: HomeSectionSettings;
    featured_products?: HomeSectionSettings;
    promotions?: HomeSectionSettings;
    menus?: HomeSectionSettings;
  };

  // Catálogo
  catalog?: {
    products_per_page?: number;
    show_out_of_stock?: boolean;
    allow_reviews?: boolean;
    show_variants?: boolean;
    show_related_products?: boolean;
    enable_filters?: boolean;
    enable_sale_unit_selector?: boolean;
    show_preparation_time?: boolean;
    enable_quick_filters?: boolean;
  };

  // Carrito
  cart?: {
    allow_guest_checkout?: boolean;
    cart_expiration_hours?: number;
    max_quantity_per_item?: number;
    save_for_later?: boolean;
  };

  // Checkout
  checkout?: {
    require_registration?: boolean;
    allow_guest_booking?: boolean;
    guest_email_required?: boolean;
    create_account_after_order?: boolean;
    terms_required?: boolean;
    guest_newsletter_opt_in?: boolean;
    whatsapp_checkout?: boolean;
    whatsapp_number?: string;
    whatsapp_pitch?: string;
    require_payment_receipt?: boolean;
    /** QUI-1227: «Mostrar impuestos en el detalle del carrito». Oculto por defecto. */
    show_tax_breakdown?: boolean;
    /** QUI-1138: «¿Se te olvidó algo?» antes de pagar. Apagado por defecto. */
    cross_sell?: {
      enabled?: boolean;
      title?: string;
      product_ids?: number[];
      category_ids?: number[];
      max_items?: number;
    };
  };

  // Pedidos (vista pública /pedido/:token)
  orders?: {
    hide_tracking_progress?: boolean;
    hide_prep_eta?: boolean;
  };

  // Envíos
  shipping?: {
    free_shipping_threshold?: number | null;
    calculate_tax_before_shipping?: boolean;
    multiple_shipping_addresses?: boolean;
  };

  // Footer
  footer?: FooterSettings;
}

// ============================================================================
// FOOTER SETTINGS - Configuración del pie de página del ecommerce
// ============================================================================

/**
 * Información de la tienda para el footer
 */
export interface FooterStoreInfo {
  about_us?: string;
  support_email?: string;
  tagline?: string;
}

/**
 * Enlace del footer
 */
export interface FooterLink {
  label: string;
  url: string;
  is_external?: boolean;
}

/**
 * Item de FAQ
 */
export interface FooterFaqItem {
  question: string;
  answer: string;
}

/**
 * Sección de ayuda del footer
 */
export interface FooterHelp {
  faq?: FooterFaqItem[];
  shipping_info?: string;
  returns_info?: string;
  pqr_url?: string;
}

/**
 * Cuenta de red social
 */
export interface FooterSocialAccount {
  username?: string;
  url?: string;
}

/**
 * Redes sociales del footer
 */
export interface FooterSocial {
  facebook?: FooterSocialAccount;
  instagram?: FooterSocialAccount;
  tiktok?: FooterSocialAccount;
}

/**
 * Configuración completa del footer
 */
export interface FooterSettings {
  store_info?: FooterStoreInfo;
  links?: FooterLink[];
  help?: FooterHelp;
  social?: FooterSocial;
  /** Crédito «Tienda creada con Vendix» en el pie. Ausente = visible (SEO-TECH-21). */
  show_powered_by?: boolean;
}

/**
 * Single slider photo configuration
 */
export interface SliderPhoto {
  url?: string | null;
  key?: string | null; // S3 key
  title?: string;
  caption?: string;
  action_type?: SliderActionType;
  action_label?: string;
  action_url?: string;
  product_id?: number | null;
  category_id?: number | null;
  brand_id?: number | null;
  open_in_new_tab?: boolean;
}

export type SliderActionType =
  | 'none'
  | 'internal_url'
  | 'external_url'
  | 'product'
  | 'category'
  | 'brand';

export interface HomeSectionSettings {
  enabled?: boolean;
  title?: string;
  subtitle?: string;
  limit?: number;
  sort_order?: number;
}

/**
 * Slider image for UI state management
 */
export interface SliderImage {
  url?: string;
  key?: string; // S3 key
  thumbnail?: string;
  uploading?: boolean;
  /** Presente mientras la foto no está subida: así no se guarda a medias. */
  upload_id?: string;
  /** No se pudo subir: se ofrece reintentar. */
  failed?: boolean;
  title?: string;
  caption?: string;
  action_type?: SliderActionType;
  action_label?: string;
  action_url?: string;
  product_id?: number | null;
  category_id?: number | null;
  brand_id?: number | null;
  open_in_new_tab?: boolean;
}

/**
 * Response from GET /settings endpoint
 */
export interface SettingsResponse {
  exists: boolean;
  config?: EcommerceSettings;
  branding?: {
    logo_url?: string | null;
    favicon_url?: string | null;
  } | null;
  ecommerceUrl?: string; // URL del dominio de Ecommerce activo
  qrCodeDataUrl?: string | null;
  qrCodeUrl?: string | null;
  qrCodeGeneratedAt?: string | null;
  qrCodeStale?: boolean;
}

export interface EcommerceQrCodeResponse {
  ecommerceUrl: string;
  qrCodeUrl: string;
  qrCodeDataUrl: string;
  qrCodeGeneratedAt: string;
  qrCodeStale: boolean;
}

/**
 * Request body for updating settings
 */
export interface UpdateEcommerceSettingsDto {
  ecommerce: EcommerceSettings;
}

/** Operating rules shared by every sales app of the store (QUI-1228). */
export type EcommerceRules = Pick<
  EcommerceSettings,
  'general' | 'catalog' | 'cart' | 'checkout' | 'orders'
>;

/**
 * Upload response from S3
 */
export interface UploadImageResponse {
  key: string;
  url?: string;
  thumbKey?: string;
}
