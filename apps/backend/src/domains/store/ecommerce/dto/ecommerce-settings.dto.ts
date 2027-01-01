import {
  IsString,
  IsOptional,
  IsBoolean,
  IsIn,
  IsObject,
  IsHexColor,
  IsNumber,
  IsArray,
  MaxLength,
  ValidateNested,
  IsInt,
  Min,
  IsEmail,
  IsUrl,
  Matches,
  ValidateIf,
  Max,
  ArrayMaxSize,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ApiPropertyOptional } from '@nestjs/swagger';

/**
 * DTO para los colores de la sección inicio (única fuente de verdad para branding ecommerce)
 */
export class InicioColoresDto {
  @ApiPropertyOptional({
    example: '#3B82F6',
    description: 'Primary color',
  })
  @IsOptional()
  @IsHexColor()
  primary_color?: string;

  @ApiPropertyOptional({
    example: '#10B981',
    description: 'Secondary color',
  })
  @IsOptional()
  @IsHexColor()
  secondary_color?: string;

  @ApiPropertyOptional({
    example: '#F59E0B',
    description: 'Accent color',
  })
  @IsOptional()
  @IsHexColor()
  accent_color?: string;
}

/**
 * DTO para la sección inicio de e-commerce
 */
export class InicioDto {
  @ApiPropertyOptional({
    example: 'Bienvenido a Mi Tienda',
    description: 'Título de la página de inicio',
  })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  titulo?: string;

  @ApiPropertyOptional({
    example:
      'Encuentra aquí todo lo que buscas y si no lo encuentras pregúntanos...',
    description: 'Párrafo descriptivo de la página de inicio',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  parrafo?: string;

  @ApiPropertyOptional({
    example: 'https://ejemplo.com/logo.png',
    description: 'URL del logo',
  })
  @IsOptional()
  @IsString()
  logo_url?: string | null;

  @ApiPropertyOptional({
    example: 'https://ejemplo.com/favicon.png',
    description: 'URL del favicon del ecommerce',
  })
  @IsOptional()
  @IsString()
  favicon_url?: string | null;

  @ApiPropertyOptional({
    description: 'Colores de la marca',
    type: InicioColoresDto,
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => InicioColoresDto)
  colores?: InicioColoresDto;
}

/**
 * DTO para las configuraciones generales de e-commerce
 */
export class EcommerceGeneralDto {
  @ApiPropertyOptional({
    example: 'COP',
    description: 'Currency code (ISO 4217)',
  })
  @IsOptional()
  @IsString()
  currency?: string;

  @ApiPropertyOptional({
    example: 'es-CO',
    description: 'Locale code (BCP 47)',
  })
  @IsOptional()
  @IsString()
  locale?: string;

  @ApiPropertyOptional({
    example: 'America/Bogota',
    description: 'Timezone (IANA)',
  })
  @IsOptional()
  @IsString()
  timezone?: string;

  @ApiPropertyOptional({
    example: true,
    description:
      'Storefront checkout availability master switch. When false the store rejects checkout.',
  })
  @IsOptional()
  @IsBoolean()
  store_available?: boolean;

  @ApiPropertyOptional({
    example: 'Estamos cerrados temporalmente. Reabrimos pronto.',
    description: 'Message shown to the customer when the store is unavailable',
  })
  @IsOptional()
  @IsString()
  @MaxLength(280)
  unavailable_message?: string;
}

/**
 * DTO para una foto del slider
 */
export class SliderPhotoDto {
  @ApiPropertyOptional({ description: 'Image URL (S3 key or public URL)' })
  @IsOptional()
  @IsString()
  url?: string | null;

  @ApiPropertyOptional({ description: 'Raw S3 key for persisted images' })
  @IsOptional()
  @IsString()
  key?: string | null;

  @ApiPropertyOptional({ description: 'Title to display over the image' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  title?: string;

  @ApiPropertyOptional({ description: 'Caption/description for the image' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  caption?: string;

  @ApiPropertyOptional({
    description: 'Action executed when the slide is clicked',
    enum: ['none', 'internal_url', 'external_url', 'product', 'category', 'brand'],
  })
  @IsOptional()
  @IsIn(['none', 'internal_url', 'external_url', 'product', 'category', 'brand'])
  action_type?: 'none' | 'internal_url' | 'external_url' | 'product' | 'category' | 'brand';

  @ApiPropertyOptional({ description: 'Optional CTA label for the slide' })
  @IsOptional()
  @IsString()
  @MaxLength(80)
  action_label?: string;

  @ApiPropertyOptional({ description: 'URL used by internal_url or external_url actions' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  action_url?: string;

  @ApiPropertyOptional({ description: 'Product target ID for product actions' })
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  product_id?: number;

  @ApiPropertyOptional({ description: 'Category target ID for category actions' })
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  category_id?: number;

  @ApiPropertyOptional({ description: 'Brand target ID for brand actions' })
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  brand_id?: number;

  @ApiPropertyOptional({ description: 'Open URL action in a new browser tab' })
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  open_in_new_tab?: boolean;
}

/**
 * QUI-1310 — logo de la tienda como "foto de perfil" del slider. Una sola
 * configuración para todo el bloque (no por banner). Ausente ⇒ apagado.
 */
export class EcommerceSliderProfileLogoDto {
  @ApiPropertyOptional({
    example: false,
    description: 'Show the store logo over the bottom edge of the slider',
  })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiPropertyOptional({
    example: 'circle',
    enum: ['circle', 'rounded'],
    description: 'Logo shape: circle or rounded square',
  })
  @IsOptional()
  @IsIn(['circle', 'rounded'])
  shape?: 'circle' | 'rounded';

  @ApiPropertyOptional({
    example: 'left',
    enum: ['left', 'right'],
    description: 'Logo position: left or right',
  })
  @IsOptional()
  @IsIn(['left', 'right'])
  position?: 'left' | 'right';
}

/**
 * DTO para la configuración del slider
 */
export class EcommerceSliderDto {
  @ApiPropertyOptional({ example: false, description: 'Enable slider' })
  @IsOptional()
  @IsBoolean()
  enable?: boolean;

  @ApiPropertyOptional({ description: 'Array of slider photos (max 5)' })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => SliderPhotoDto)
  photos?: SliderPhotoDto[];

  @ApiPropertyOptional({
    description: 'Store logo shown as a profile picture over the slider',
    type: EcommerceSliderProfileLogoDto,
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => EcommerceSliderProfileLogoDto)
  profile_logo?: EcommerceSliderProfileLogoDto;
}

export class EcommerceHomeSectionDto {
  @ApiPropertyOptional({ example: true, description: 'Show the section on home' })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiPropertyOptional({ description: 'Section title' })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  title?: string;

  @ApiPropertyOptional({ description: 'Section subtitle' })
  @IsOptional()
  @IsString()
  @MaxLength(240)
  subtitle?: string;

  @ApiPropertyOptional({ example: 8, description: 'Maximum items to show' })
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(1)
  limit?: number;

  @ApiPropertyOptional({
    example: 10,
    description: 'Relative section order on the storefront home',
  })
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(1)
  sort_order?: number;

  @ApiPropertyOptional({
    example: 'hide',
    enum: ['hide', 'badge'],
    description:
      'Cartas only: how to render dishes outside their schedule — hide them or show a "Disponible a las HH:mm" badge',
  })
  @IsOptional()
  @IsString()
  @IsIn(['hide', 'badge'])
  availability_display?: string;
}

export class EcommerceHomeSectionsDto {
  @ApiPropertyOptional({ type: EcommerceHomeSectionDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => EcommerceHomeSectionDto)
  slider?: EcommerceHomeSectionDto;

  @ApiPropertyOptional({ type: EcommerceHomeSectionDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => EcommerceHomeSectionDto)
  welcome?: EcommerceHomeSectionDto;

  @ApiPropertyOptional({ type: EcommerceHomeSectionDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => EcommerceHomeSectionDto)
  categories?: EcommerceHomeSectionDto;

  @ApiPropertyOptional({ type: EcommerceHomeSectionDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => EcommerceHomeSectionDto)
  brands?: EcommerceHomeSectionDto;

  @ApiPropertyOptional({ type: EcommerceHomeSectionDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => EcommerceHomeSectionDto)
  featured_products?: EcommerceHomeSectionDto;

  @ApiPropertyOptional({
    type: EcommerceHomeSectionDto,
    description:
      'Active promotions section — opt-in (disabled by default) banner that surfaces the store\'s active promotions on the storefront home',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => EcommerceHomeSectionDto)
  promotions?: EcommerceHomeSectionDto;

  @ApiPropertyOptional({
    type: EcommerceHomeSectionDto,
    description:
      'Restaurant menus (cartas) section — only honored when the store industry includes "restaurant"',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => EcommerceHomeSectionDto)
  menus?: EcommerceHomeSectionDto;
}

/**
 * DTO para la configuración del catálogo
 */
export class EcommerceCatalogDto {
  @ApiPropertyOptional({ example: 12, description: 'Products per page' })
  @IsOptional()
  @IsNumber()
  products_per_page?: number;

  @ApiPropertyOptional({
    example: false,
    description: 'Show out of stock products',
  })
  @IsOptional()
  @IsBoolean()
  show_out_of_stock?: boolean;

  @ApiPropertyOptional({ example: true, description: 'Allow product reviews' })
  @IsOptional()
  @IsBoolean()
  allow_reviews?: boolean;

  @ApiPropertyOptional({ example: true, description: 'Show product variants' })
  @IsOptional()
  @IsBoolean()
  show_variants?: boolean;

  @ApiPropertyOptional({ example: true, description: 'Show related products' })
  @IsOptional()
  @IsBoolean()
  show_related_products?: boolean;

  @ApiPropertyOptional({ example: true, description: 'Enable product filters' })
  @IsOptional()
  @IsBoolean()
  enable_filters?: boolean;

  @ApiPropertyOptional({
    example: false,
    description:
      'Habilita el selector de presentación de venta en la ficha de producto: muestra las presentaciones configuradas (bulto, kilo, rollo…) con su precio para que el comprador elija en cuál comprar. Opt-in: ausente ⇒ apagado.',
  })
  @IsOptional()
  @IsBoolean()
  enable_sale_unit_selector?: boolean;

  @ApiPropertyOptional({
    example: false,
    description:
      'Muestra el tiempo de preparación del producto en el catálogo público (lista y detalle). Opt-in: ausente ⇒ apagado.',
  })
  @IsOptional()
  @IsBoolean()
  show_preparation_time?: boolean;

  @ApiPropertyOptional({
    example: false,
    description:
      'Muestra bajo la barra de navegación de la tienda en línea una fila de categorías (filtros rápidos) que abren los productos filtrados. Opt-in: ausente ⇒ apagado.',
  })
  @IsOptional()
  @IsBoolean()
  enable_quick_filters?: boolean;
}

/**
 * DTO para la configuración del carrito
 */
export class EcommerceCartDto {
  @ApiPropertyOptional({ example: true, description: 'Allow guest checkout' })
  @IsOptional()
  @IsBoolean()
  allow_guest_checkout?: boolean;

  @ApiPropertyOptional({ example: 24, description: 'Cart expiration in hours' })
  @IsOptional()
  @IsNumber()
  cart_expiration_hours?: number;

  @ApiPropertyOptional({ example: 10, description: 'Max quantity per item' })
  @IsOptional()
  @IsNumber()
  max_quantity_per_item?: number;

  @ApiPropertyOptional({ example: true, description: 'Enable save for later' })
  @IsOptional()
  @IsBoolean()
  save_for_later?: boolean;
}

/**
 * Venta cruzada antes de pagar (QUI-1138): «¿Se te olvidó algo?».
 */
export class EcommerceCrossSellDto {
  @ApiPropertyOptional({
    example: false,
    description: 'Suggest products before payment. Absent ⇒ off.',
  })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiPropertyOptional({
    example: '¿Se te olvidó algo?',
    description: 'Step title. Empty ⇒ default title.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(80, {
    message: 'El título de la venta cruzada no puede superar los 80 caracteres',
  })
  title?: string;

  @ApiPropertyOptional({ example: [12, 15], description: 'Suggested products' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsInt({ each: true })
  product_ids?: number[];

  @ApiPropertyOptional({ example: [3], description: 'Suggested categories' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsInt({ each: true })
  category_ids?: number[];

  @ApiPropertyOptional({
    example: 6,
    description: 'Max products shown (1-12). Absent ⇒ 6.',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(12)
  max_items?: number;
}

/**
 * DTO para la configuración del checkout
 */
export class EcommerceCheckoutDto {
  @ApiPropertyOptional({ example: false, description: 'Require registration' })
  @IsOptional()
  @IsBoolean()
  require_registration?: boolean;

  @ApiPropertyOptional({
    example: false,
    description: 'Allow booking a service without logging in',
  })
  @IsOptional()
  @IsBoolean()
  allow_guest_booking?: boolean;

  @ApiPropertyOptional({ example: true, description: 'Guest email required' })
  @IsOptional()
  @IsBoolean()
  guest_email_required?: boolean;

  @ApiPropertyOptional({
    example: true,
    description: 'Create account after order',
  })
  @IsOptional()
  @IsBoolean()
  create_account_after_order?: boolean;

  @ApiPropertyOptional({ example: false, description: 'Terms required' })
  @IsOptional()
  @IsBoolean()
  terms_required?: boolean;

  @ApiPropertyOptional({
    example: true,
    description: 'Guest newsletter opt-in',
  })
  @IsOptional()
  @IsBoolean()
  guest_newsletter_opt_in?: boolean;

  @ApiPropertyOptional({
    example: false,
    description: 'Send the buyer to the store WhatsApp once the order is placed',
  })
  @IsOptional()
  @IsBoolean()
  whatsapp_checkout?: boolean;

  @ApiPropertyOptional({
    example: '+57 300 123 4567',
    description: 'WhatsApp number for checkout orders',
  })
  @IsOptional()
  @IsString()
  @Matches(/^[\d+#*\s()-]*$/, {
    message:
      'El número de WhatsApp solo puede contener números y los símbolos + # * ( ) -',
  })
  whatsapp_number?: string;

  @ApiPropertyOptional({
    example: 'Hola, bienvenido a {tienda} 🛍️',
    description:
      'Pitch recomendado de la tienda (texto de bienvenida para compartir). No se usa en el mensaje automático del pedido por WhatsApp. Acepta {tienda} y {web} como plantillas.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500, {
    message: 'El pitch de WhatsApp no puede superar los 500 caracteres',
  })
  whatsapp_pitch?: string;

  @ApiPropertyOptional({
    example: false,
    description:
      'Hace obligatorio el soporte/comprobante de pago en checkout bank_transfer (voucher/datáfono no recibe comprobante). Ausente ⇒ opcional (default false).',
  })
  @IsOptional()
  @IsBoolean()
  require_payment_receipt?: boolean;

  @ApiPropertyOptional({
    example: false,
    description:
      'QUI-1227: muestra «Impuestos incluidos» en el detalle del carrito de la tienda en línea. Ausente ⇒ oculto (default false).',
  })
  @IsOptional()
  @IsBoolean()
  show_tax_breakdown?: boolean;

  @ApiPropertyOptional({
    type: () => EcommerceCrossSellDto,
    description: 'Cross-sell step before payment (QUI-1138)',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => EcommerceCrossSellDto)
  cross_sell?: EcommerceCrossSellDto;
}

/**
 * DTO para la configuración de la vista de pedidos (tracking guest /pedido/:token)
 */
export class EcommerceOrdersDto {
  @ApiPropertyOptional({
    example: false,
    description:
      'Oculta la barra de progreso de seguimiento en la vista pública del pedido. Opt-out: ausente ⇒ visible.',
  })
  @IsOptional()
  @IsBoolean()
  hide_tracking_progress?: boolean;

  @ApiPropertyOptional({
    example: false,
    description:
      'Oculta el tiempo estimado de preparación en la vista pública del pedido. Opt-out: ausente ⇒ visible.',
  })
  @IsOptional()
  @IsBoolean()
  hide_prep_eta?: boolean;
}

/**
 * DTO para la configuración de envíos
 */
export class EcommerceShippingDto {
  @ApiPropertyOptional({ example: 100, description: 'Free shipping threshold' })
  @IsOptional()
  @IsNumber()
  free_shipping_threshold?: number | null;

  @ApiPropertyOptional({
    example: true,
    description: 'Calculate tax before shipping',
  })
  @IsOptional()
  @IsBoolean()
  calculate_tax_before_shipping?: boolean;

  @ApiPropertyOptional({
    example: false,
    description: 'Multiple shipping addresses',
  })
  @IsOptional()
  @IsBoolean()
  multiple_shipping_addresses?: boolean;
}

/**
 * DTO para la configuración de la lista de deseos
 */
export class EcommerceWishlistDto {
  @ApiPropertyOptional({ example: true, description: 'Wishlist enabled' })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiPropertyOptional({ example: false, description: 'Public wishlist' })
  @IsOptional()
  @IsBoolean()
  public_wishlist?: boolean;

  @ApiPropertyOptional({ example: true, description: 'Share wishlist' })
  @IsOptional()
  @IsBoolean()
  share_wishlist?: boolean;
}

// ============================================================================
// FOOTER DTOs - Configuración del pie de página del ecommerce
// ============================================================================

/**
 * DTO para información de la tienda en el footer
 */
export class FooterStoreInfoDto {
  @ApiPropertyOptional({
    example: 'Somos una tienda dedicada a ofrecer productos de alta calidad...',
    description: 'Descripción sobre la tienda (se muestra en modal About Us)',
  })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  about_us?: string;

  @ApiPropertyOptional({
    example: 'soporte@mitienda.com',
    description: 'Email de soporte para customers',
  })
  @IsOptional()
  @ValidateIf((o) => !!o.support_email)
  @IsEmail()
  support_email?: string;

  @ApiPropertyOptional({
    example: 'Tu tienda de confianza para productos de calidad',
    description: 'Frase corta que aparece en el footer',
  })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  tagline?: string;
}

/**
 * DTO para un enlace del footer
 */
export class FooterLinkDto {
  @ApiPropertyOptional({
    example: 'Productos',
    description: 'Texto del enlace',
  })
  @IsString()
  @MaxLength(50)
  label: string;

  @ApiPropertyOptional({
    example: '/products',
    description: 'URL del enlace (interna o externa)',
  })
  @IsString()
  @MaxLength(500)
  url: string;

  @ApiPropertyOptional({
    example: false,
    description: 'Si es un enlace externo (abre en nueva ventana)',
  })
  @IsOptional()
  @IsBoolean()
  is_external?: boolean;
}

/**
 * DTO para un item de FAQ
 */
export class FooterFaqItemDto {
  @ApiPropertyOptional({
    example: '¿Cómo puedo realizar un pedido?',
    description: 'Pregunta frecuente',
  })
  @IsString()
  @MaxLength(300)
  question: string;

  @ApiPropertyOptional({
    example: 'Puedes realizar tu pedido navegando por nuestro catálogo...',
    description: 'Respuesta a la pregunta',
  })
  @IsString()
  @MaxLength(2000)
  answer: string;
}

/**
 * DTO para la sección de ayuda del footer
 */
export class FooterHelpDto {
  @ApiPropertyOptional({
    description: 'Lista de preguntas frecuentes',
    type: [FooterFaqItemDto],
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => FooterFaqItemDto)
  faq?: FooterFaqItemDto[];

  @ApiPropertyOptional({
    example: 'Realizamos envíos a todo el país. El tiempo de entrega varía...',
    description: 'Información sobre envíos',
  })
  @IsOptional()
  @IsString()
  @MaxLength(5000)
  shipping_info?: string;

  @ApiPropertyOptional({
    example:
      'Si no estás satisfecho con tu compra, puedes solicitar una devolución...',
    description: 'Política de devoluciones',
  })
  @IsOptional()
  @IsString()
  @MaxLength(5000)
  returns_info?: string;
}

/**
 * DTO para una cuenta de red social
 */
export class FooterSocialAccountDto {
  @ApiPropertyOptional({
    example: 'mitienda',
    description: 'Nombre de usuario en la red social',
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  username?: string;

  @ApiPropertyOptional({
    example: 'https://facebook.com/mitienda',
    description: 'URL del perfil en la red social',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  url?: string;
}

/**
 * DTO para las redes sociales del footer
 */
export class FooterSocialDto {
  @ApiPropertyOptional({
    description: 'Cuenta de Facebook',
    type: FooterSocialAccountDto,
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => FooterSocialAccountDto)
  facebook?: FooterSocialAccountDto;

  @ApiPropertyOptional({
    description: 'Cuenta de Instagram',
    type: FooterSocialAccountDto,
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => FooterSocialAccountDto)
  instagram?: FooterSocialAccountDto;

  @ApiPropertyOptional({
    description: 'Cuenta de TikTok',
    type: FooterSocialAccountDto,
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => FooterSocialAccountDto)
  tiktok?: FooterSocialAccountDto;
}

/**
 * DTO principal para la configuración del footer
 */
export class FooterSettingsDto {
  @ApiPropertyOptional({
    description: 'Información de la tienda',
    type: FooterStoreInfoDto,
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => FooterStoreInfoDto)
  store_info?: FooterStoreInfoDto;

  @ApiPropertyOptional({
    description: 'Enlaces de interés (máx 5)',
    type: [FooterLinkDto],
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => FooterLinkDto)
  links?: FooterLinkDto[];

  @ApiPropertyOptional({
    description: 'Sección de ayuda (FAQ, envíos, devoluciones)',
    type: FooterHelpDto,
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => FooterHelpDto)
  help?: FooterHelpDto;

  @ApiPropertyOptional({
    description: 'Redes sociales',
    type: FooterSocialDto,
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => FooterSocialDto)
  social?: FooterSocialDto;

  @ApiPropertyOptional({
    description:
      'Mostrar el crédito «Tienda creada con Vendix» en el pie (por defecto true; el comerciante puede ocultarlo)',
    example: true,
  })
  @IsOptional()
  @IsBoolean()
  show_powered_by?: boolean;
}

/**
 * DTO principal para configuración de e-commerce
 * Contiene todas las secciones de configuración
 */
export class EcommerceSettingsDto {
  @ApiPropertyOptional({
    example: 'STORE_ECOMMERCE',
    description: 'App type identifier',
  })
  @IsOptional()
  @IsString()
  @IsIn(['STORE_ECOMMERCE'])
  app?: string;

  @ApiPropertyOptional({
    example: true,
    description: 'Enable ecommerce module',
  })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  // Sección Inicio - Contiene colores (único source of truth para branding)
  @ApiPropertyOptional({
    description: 'Configuración de inicio (título, párrafo, logo, colores)',
    type: InicioDto,
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => InicioDto)
  inicio?: InicioDto;

  // Configuración General
  @ApiPropertyOptional({
    description: 'General settings (currency, locale, timezone)',
    type: EcommerceGeneralDto,
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => EcommerceGeneralDto)
  general?: EcommerceGeneralDto;

  // Slider
  @ApiPropertyOptional({
    description: 'Slider configuration with photos',
    type: EcommerceSliderDto,
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => EcommerceSliderDto)
  slider?: EcommerceSliderDto;

  // Secciones del inicio
  @ApiPropertyOptional({
    description: 'Home merchandising sections',
    type: EcommerceHomeSectionsDto,
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => EcommerceHomeSectionsDto)
  home_sections?: EcommerceHomeSectionsDto;

  // Catálogo
  @ApiPropertyOptional({
    description: 'Catalog settings',
    type: EcommerceCatalogDto,
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => EcommerceCatalogDto)
  catalog?: EcommerceCatalogDto;

  // Carrito
  @ApiPropertyOptional({ description: 'Cart settings', type: EcommerceCartDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => EcommerceCartDto)
  cart?: EcommerceCartDto;

  // Checkout
  @ApiPropertyOptional({
    description: 'Checkout settings',
    type: EcommerceCheckoutDto,
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => EcommerceCheckoutDto)
  checkout?: EcommerceCheckoutDto;

  // Pedidos (tracking guest)
  @ApiPropertyOptional({
    description: 'Order tracking settings (guest /pedido/:token visibility)',
    type: EcommerceOrdersDto,
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => EcommerceOrdersDto)
  orders?: EcommerceOrdersDto;

  // Envíos
  @ApiPropertyOptional({
    description: 'Shipping settings',
    type: EcommerceShippingDto,
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => EcommerceShippingDto)
  shipping?: EcommerceShippingDto;

  // Footer
  @ApiPropertyOptional({
    description: 'Footer settings',
    type: FooterSettingsDto,
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => FooterSettingsDto)
  footer?: FooterSettingsDto;

  // Branding - Colores de marca para ecommerce (legacy, usar inicio.colores)
  @ApiPropertyOptional({
    description: 'Branding colors (deprecated, use inicio.colores instead)',
    type: InicioColoresDto,
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => InicioColoresDto)
  branding?: InicioColoresDto;
}

export class UpdateEcommerceSettingsDto {
  @IsObject()
  ecommerce: EcommerceSettingsDto;
}

/**
 * DTO for the immediate storefront availability toggle.
 * Deep-merges ONLY into `settings.ecommerce.general` (store_available +
 * unavailable_message), preserving currency/locale/timezone and other keys.
 */
export class UpdateStoreAvailabilityDto {
  @ApiPropertyOptional({
    example: false,
    description: 'Whether the storefront accepts checkout',
  })
  @IsBoolean()
  store_available: boolean;

  @ApiPropertyOptional({
    example: 'Estamos cerrados temporalmente. Reabrimos pronto.',
    description: 'Optional message shown to the customer while unavailable',
  })
  @IsOptional()
  @IsString()
  @MaxLength(280)
  unavailable_message?: string;
}

/**
 * QUI-1228 — operating rules shared by every sales app of the store
 * (Configuración › Comercio electrónico). Only what is sent changes. Nothing
 * visual (home, slider, brand, footer) is accepted here.
 */
export class UpdateEcommerceRulesDto {
  @ApiPropertyOptional({ type: EcommerceGeneralDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => EcommerceGeneralDto)
  general?: EcommerceGeneralDto;

  @ApiPropertyOptional({ type: EcommerceCatalogDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => EcommerceCatalogDto)
  catalog?: EcommerceCatalogDto;

  @ApiPropertyOptional({ type: EcommerceCartDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => EcommerceCartDto)
  cart?: EcommerceCartDto;

  @ApiPropertyOptional({ type: EcommerceCheckoutDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => EcommerceCheckoutDto)
  checkout?: EcommerceCheckoutDto;

  @ApiPropertyOptional({ type: EcommerceOrdersDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => EcommerceOrdersDto)
  orders?: EcommerceOrdersDto;
}
