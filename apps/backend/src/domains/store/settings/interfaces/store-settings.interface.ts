import type { HomePanelSettings } from '../../../../common/access/home-panels';
import type { StoredPanelOrder } from '@common/utils/panel-order.util';
import type { FiscalStatusBlock } from '@common/interfaces/fiscal-status.interface';
import type { StoreIndustry } from '../../stores/dto/index';
import type { KdsDeliverableTypes } from '../../kitchen-fire/kds-deliverable-types';

// ============================================================================
// FISCAL DATA - Legal/tax identity of the store (NIT, regime, address, etc.)
// ============================================================================
export interface FiscalDataSettings {
  nit?: string;
  nit_dv?: string;
  tax_id?: string;
  tax_id_dv?: string;
  nit_type?: 'NIT' | 'CC' | 'CE' | 'TI' | 'PP' | 'NIT_EXTRANJERIA';
  legal_name?: string;
  person_type?: 'NATURAL' | 'JURIDICA';
  tax_regime?: 'COMUN' | 'SIMPLIFICADO' | 'GRAN_CONTRIBUYENTE';
  ciiu?: string;
  fiscal_address?: string;
  country?: string;
  department?: string;
  city?: string;
  tax_responsibilities?: string[];
  // IVA declaration periodicity (art. 600 ET). Only meaningful when the
  // tenant is responsable de IVA (O-48). Absent ⇒ defaults to 'bimonthly'.
  vat_periodicity?: 'monthly' | 'bimonthly' | 'four_monthly';
  // DIAN issuer tax scheme code ('O-13' Gran Contribuyente, 'O-15'
  // Autorretenedor, 'R-99-PN', etc.). Currently hardcoded in the DIAN
  // provider; captured here for the pending provider-wiring follow-up.
  tax_scheme?: string;
  // Withholding (retención) role flags. Absent ⇒ treated as false.
  // is_withholding_agent: tenant retains on purchases (Caso 1, retenedor).
  // is_self_withholder: tenant may be subject to being withheld (Caso 2, autorretenedor).
  is_withholding_agent?: boolean;
  is_self_withholder?: boolean;
  // ICA location (Colombia). Mirrors the real columns `stores.municipality_code`
  // / `stores.ciiu_code` (read/write symmetry with getFiscalData/updateFiscalData
  // and with tax-declaration-draft.service.ts:calculateIca).
  municipality_code?: string;
  ciiu_code?: string;
  /**
   * CP-PURCHASE-TRANSPARENCY B.2 — origen DERIVADO de la responsabilidad y del
   * régimen que devuelve la lectura: `'store'` si la tienda los declaró,
   * `'organization'` si los heredó de su organización.
   *
   * Estrictamente de LECTURA. `updateFiscalData` los descarta antes de mezclar,
   * así que un formulario que haga GET y devuelva el objeto entero no puede
   * persistirlos ni convertir un valor heredado en uno propio por accidente.
   */
  tax_responsibilities_source?: 'store' | 'organization';
  tax_regime_source?: 'store' | 'organization';
}

// ============================================================================
// BRANDING - Única fuente de verdad para colores, logo y theming
// ============================================================================
export interface BrandingSettings {
  name: string;
  primary_color: string;
  secondary_color: string;
  accent_color: string;
  background_color: string;
  surface_color: string;
  text_color: string;
  text_secondary_color: string;
  text_muted_color: string;
  // Tri-estado: `undefined` = sin tocar, `null` = borrado, string = clave S3.
  logo_url?: string | null;
  favicon_url?: string | null;
  custom_css?: string;
}

// ============================================================================
// FONTS - Configuración de fuentes
// ============================================================================
export interface FontsSettings {
  primary: string;
  secondary: string;
  headings: string;
}

// ============================================================================
// PUBLICATION - Estado de publicación de la tienda
// ============================================================================
export interface PublicationSettings {
  store_published: boolean;
  ecommerce_enabled: boolean;
  landing_enabled: boolean;
  maintenance_mode: boolean;
  maintenance_message?: string;
  allow_public_access: boolean;
}

// ============================================================================
// ECOMMERCE - Configuración del ecommerce (movido desde domain.config)
// ============================================================================
export interface EcommerceSliderPhoto {
  url?: string;
  key?: string;
  title?: string;
  caption?: string;
  action_type?: 'none' | 'internal_url' | 'external_url' | 'product' | 'category' | 'brand';
  action_label?: string;
  action_url?: string;
  product_id?: number;
  category_id?: number;
  brand_id?: number;
  open_in_new_tab?: boolean;
}

/** QUI-1310 — logo de la tienda como foto de perfil del slider (todo el bloque). */
export interface EcommerceSliderProfileLogo {
  /** Ausente o `false` ⇒ no se muestra. */
  enabled?: boolean;
  shape?: 'circle' | 'rounded';
  position?: 'left' | 'right';
}

export interface EcommerceHomeSectionSettings {
  enabled?: boolean;
  title?: string;
  subtitle?: string;
  limit?: number;
  sort_order?: number;
}

export interface EcommerceHomeSectionsSettings {
  slider?: EcommerceHomeSectionSettings;
  welcome?: EcommerceHomeSectionSettings;
  categories?: EcommerceHomeSectionSettings;
  brands?: EcommerceHomeSectionSettings;
  featured_products?: EcommerceHomeSectionSettings;
  // Opt-in "Promociones activas" banner/section. Disabled by default so
  // existing storefronts do not surface it until the store enables it.
  promotions?: EcommerceHomeSectionSettings;
  // Restaurant menus (cartas) section — only honored when the store industry
  // includes "restaurant". Typing gap that mirrors the existing DTO field.
  menus?: EcommerceHomeSectionSettings;
}

export interface EcommerceSettings {
  enabled: boolean;
  general?: {
    currency?: string;
    locale?: string;
    timezone?: string;
    qr_code_url?: string;
    qr_code_data_url?: string;
    qr_code_generated_at?: string;
    // Storefront checkout availability master switch. When explicitly `false`
    // the store rejects checkout (StoreAvailabilityGuard → ECOM_CHECKOUT_004).
    // Absent/`true` ⇒ checkout allowed (default `true`).
    store_available?: boolean;
    // Optional message shown to the customer when the store is unavailable.
    // If empty, PublicDomainsService computes a "next open" fallback message.
    unavailable_message?: string;
  };
  slider?: {
    enable: boolean;
    photos: EcommerceSliderPhoto[];
    profile_logo?: EcommerceSliderProfileLogo;
  };
  home_sections?: EcommerceHomeSectionsSettings;
  inicio?: {
    titulo?: string;
    parrafo?: string;
    logo_url?: string;
    favicon_url?: string;
    // Legacy: colores para compatibilidad (migrar a branding)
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
    // Opt-in: habilita el selector de presentación de venta (multi-tarifa
    // `price_tiers.kind='sale_unit'`) en la ficha de producto del storefront.
    // Ausente ⇒ apagado (default `false`); se lee con `=== true`.
    enable_sale_unit_selector: boolean;
    // Opt-in: muestra el tiempo de preparación del producto en el catálogo
    // público (lista y detalle). Ausente ⇒ apagado (default `false`).
    show_preparation_time?: boolean;
    // Opt-in (QUI-1292): fila de categorías bajo el navbar de la tienda en
    // línea. Ausente ⇒ apagado (se lee `=== true`).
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
    // Opt-in: reservar (y pagar) un servicio sin iniciar sesión. Ausente ⇒ apagado.
    allow_guest_booking?: boolean;
    guest_email_required: boolean;
    create_account_after_order: boolean;
    terms_required: boolean;
    guest_newsletter_opt_in: boolean;
    // Opt-in: cierra el pedido por WhatsApp en vez del checkout web.
    whatsapp_checkout?: boolean;
    // Número destino del pedido por WhatsApp (formato libre E.164-ish).
    whatsapp_number?: string;
    // Pitch de bienvenida para compartir (no va en el mensaje del pedido). Acepta {tienda} y {web}.
    whatsapp_pitch?: string;
    // Opt-in: comprobante obligatorio para bank_transfer en el checkout
    // ecommerce (voucher no recibe comprobante). Ausente ⇒ opcional (default `false`).
    require_payment_receipt?: boolean;
    // Opt-in (QUI-1227): «Mostrar impuestos en el detalle del carrito».
    // Ausente ⇒ oculto (precios con impuesto incluido).
    show_tax_breakdown?: boolean;
    // Opt-in (QUI-1138): paso «¿Se te olvidó algo?» antes de pagar.
    // Ausente o `enabled !== true` ⇒ el checkout no cambia.
    cross_sell?: EcommerceCrossSellSettings;
  };
  orders?: {
    // Opt-out: oculta la barra de progreso de seguimiento en la vista
    // pública del pedido (/pedido/:token). Ausente ⇒ visible (`!== true`).
    hide_tracking_progress?: boolean;
    // Opt-out: oculta el ETA de preparación en la vista pública del pedido.
    // Ausente ⇒ visible (`!== true`).
    hide_prep_eta?: boolean;
  };
  shipping?: {
    free_shipping_threshold?: number;
    calculate_tax_before_shipping: boolean;
    multiple_shipping_addresses: boolean;
  };
  footer?: FooterSettings;
}

// ============================================================================
// FOOTER - Configuración del pie de página del ecommerce
// ============================================================================
export interface FooterStoreInfo {
  about_us?: string;
  support_email?: string;
  tagline?: string;
}

export interface FooterLink {
  label: string;
  url: string;
  is_external?: boolean;
}

export interface FooterFaqItem {
  question: string;
  answer: string;
}

export interface FooterHelp {
  faq?: FooterFaqItem[];
  shipping_info?: string;
  returns_info?: string;
}

export interface FooterSocialAccount {
  username?: string;
  url?: string;
}

export interface FooterSocial {
  facebook?: FooterSocialAccount;
  instagram?: FooterSocialAccount;
  tiktok?: FooterSocialAccount;
}

export interface FooterSettings {
  store_info?: FooterStoreInfo;
  links?: FooterLink[];
  help?: FooterHelp;
  social?: FooterSocial;
}

// Legacy: Mantener por compatibilidad temporal
export interface AppSettings {
  name: string;
  primary_color: string;
  secondary_color: string;
  accent_color: string;
  theme: 'default' | 'aura' | 'glass' | 'monocromo';
  logo_url?: string;
  favicon_url?: string;
}

// ============================================================================
// PANEL UI - Control de módulos disponibles a nivel de tienda
// ============================================================================
export interface PanelUISettings {
  STORE_ADMIN?: Record<string, boolean>;
  STORE_ECOMMERCE?: Record<string, boolean>;
}

// ============================================================================
// ACCOUNTING FLOWS - Controls which flows generate auto-entries
// ============================================================================
export interface AccountingFlowsSettings {
  invoicing: boolean;
  payments: boolean;
  expenses: boolean;
  payroll: boolean;
  credit_sales: boolean;
  inventory: boolean;
  returns: boolean;
  purchases: boolean;
  layaway: boolean;
  fixed_assets: boolean;
  withholding: boolean;
  settlements: boolean;
  wallet: boolean;
  cash_register: boolean;
  stock_transfers: boolean;
  commissions: boolean;
  ar_ap: boolean;
  installments: boolean;
}

// ============================================================================
// MODULE FLOWS - Master toggles + per-module flow settings
// ============================================================================
export interface AccountingModuleFlows {
  enabled: boolean;
  invoicing: boolean;
  payments: boolean;
  expenses: boolean;
  payroll: boolean;
  credit_sales: boolean;
  inventory: boolean;
  returns: boolean;
  purchases: boolean;
  layaway: boolean;
  fixed_assets: boolean;
  withholding: boolean;
  settlements: boolean;
  wallet: boolean;
  cash_register: boolean;
  stock_transfers: boolean;
  commissions: boolean;
  ar_ap: boolean;
  installments: boolean;
}

export interface PayrollModuleFlows {
  enabled: boolean;
}

export interface InvoicingModuleFlows {
  enabled: boolean;
}

export interface ModuleFlowsSettings {
  accounting: AccountingModuleFlows;
  payroll: PayrollModuleFlows;
  invoicing: InvoicingModuleFlows;
}

// ============================================================================
// INVOICING - Parámetros fiscales de emisión que la LEY deja al contribuyente
// ============================================================================

/**
 * Régimen de IVA aplicable a un contrato facturado bajo la modalidad AIU
 * (Administración, Imprevistos y Utilidad), `cbc:CustomizationID = '09'`.
 *
 * SON DOS RÉGIMENES CON BASES GRAVABLES DISTINTAS, Y CONFUNDIRLOS NO PRODUCE
 * NINGÚN ERROR VISIBLE. La DIAN acepta el documento en los dos casos: lo único
 * que cambia es cuánto IVA declara, y una factura que declaró de menos sólo se
 * corrige con nota crédito y reemisión. Por eso esto es una decisión EXPLÍCITA
 * del contribuyente y no algo que el motor deduzca de las líneas.
 *
 * · `et_462_1` — E.T. art. 462-1. Servicios de aseo y cafetería, vigilancia
 *   autorizada por la Supervigilancia, servicios temporales de empleo prestados
 *   por EST autorizadas, y cooperativas de trabajo asociado. La base gravable
 *   es el AIU **COMPLETO** (A + I + U) y, por mandato del mismo artículo, **no
 *   puede ser inferior al 10 % del valor del contrato**.
 *
 * · `decreto_1372_1992` — Decreto 1372/1992 art. 3. Contratos de construcción
 *   de bien inmueble. La base gravable es **ÚNICAMENTE la Utilidad** del
 *   constructor; administración e imprevistos quedan fuera del IVA.
 *
 * Cuál aplica depende del CONTRATO, no del producto ni del cliente: la misma
 * tienda podría, en teoría, tener contratos de los dos tipos. Por eso el valor
 * vive en la configuración de la tienda y el default es el conservador.
 */
export type AiuVatRegime = 'et_462_1' | 'decreto_1372_1992';

export interface AiuSettings {
  /**
   * Régimen aplicable. Default `et_462_1`, que es el CONSERVADOR: grava el AIU
   * completo, o sea declara MÁS IVA que el otro. Si el default estuviera
   * equivocado, el contribuyente pagó de más —recuperable— en vez de haber
   * declarado de menos ante la DIAN, que es sanción e intereses.
   */
  regime?: AiuVatRegime;
  /**
   * Objeto del contrato que se concatena al literal obligatorio
   * «Contrato de servicios AIU por concepto de: » en el `cbc:Note` de la línea
   * de ADMINISTRACIÓN (Anexo Técnico 1.9, regla CAV03).
   *
   * La regla exige entre 20 y 5000 caracteres CONTANDO el prefijo literal, así
   * que un objeto vacío no sirve: hay que describir el contrato.
   */
  contract_object?: string;
  /**
   * Aplica el piso legal del 10 % del valor del contrato sobre la base gravable
   * (E.T. art. 462-1). Default `true`. Sólo tiene sentido bajo `et_462_1`: el
   * Decreto 1372/1992 no fija piso alguno sobre la utilidad.
   *
   * No corrige la base en silencio — cuando el AIU declarado queda por debajo
   * del piso, la emisión se RECHAZA y se le dice al usuario cuánto falta.
   * Inflar la base automáticamente cambiaría el importe que el cliente firmó.
   */
  enforce_minimum_base?: boolean;
  /** Porcentaje del piso legal. Default 10. Configurable sólo por si la ley cambia. */
  minimum_base_percent?: number;
}

/**
 * Parámetros de emisión fiscal de la tienda.
 *
 * Escribible por `PATCH /store/settings`. Para que siga siéndolo, la sección
 * tiene que estar en LOS DOS sitios: `KNOWN_SECTIONS` (`settings.service.ts`) y
 * la propiedad `invoicing` de `UpdateSettingsDto` (tipada como
 * `InvoicingSettingsDto`). `sanitizeAndValidate` descarta toda clave de primer
 * nivel ausente de la lista y responde 200 igual, y el `ValidationPipe` corre
 * con `whitelist: true` y borra lo que el DTO no declare — así que quitar
 * cualquiera de las dos devuelve la sección al fallo silencioso que ya sufrieron
 * `vexi`, `availability` y `receipts.printing`.
 */
/**
 * Comportamiento fiscal del carril del POS.
 *
 * Lo único que separa la superficie del cajero de la del contador: qué pasa al
 * cerrar una venta de mostrador. Las reglas de validación y el documento que se
 * emite son los mismos en ambas — duplicarlas por superficie es cómo se llegó a
 * que el CUFE y el XML clasificaran impuestos distinto.
 */
/**
 * Qué hace el carril del POS con una venta que quedó SIN documento fiscal.
 *
 * ## Lo que NINGUNO de los dos valores hace: bloquear la venta
 *
 * No existe un valor `block`, y su ausencia es la decisión, no un olvido. El
 * evento `pos.sale.completed` se emite DESPUÉS del commit del cobro —el pedido,
 * el pago, el inventario y la caja ya están confirmados—, así que cuando esta
 * política se lee no queda nada que bloquear: la venta ocurrió. Ofrecer `block`
 * obligaría a mover la emisión DENTRO de la transacción del cobro, que es
 * exactamente lo que este carril existe para impedir: una caída de la DIAN
 * dejaría al cajero sin poder cobrar. Y su única alternativa —un modal que el
 * cajero tiene que cerrar para seguir vendiendo— es justo lo que el indicador
 * no modal descarta por diseño.
 *
 * Lo que sí varía, y es lo que estos dos valores eligen, es si el fallo QUEDA
 * REGISTRADO en un sitio que alguien pueda consultar después.
 */
export type PosDianFailurePolicy =
  /**
   * **Default.** El documento que no se pudo emitir queda anotado en
   * `invoice_retry_queue` con su motivo. Ahí lo ven el indicador del POS, el
   * listado de facturas (`retry_status`) y `getQueueStats()`, y desde ahí se
   * reintenta. Es el valor seguro porque es el único que cumple la regla que
   * de verdad importa: una venta cuya factura nunca se transmitió y de la que
   * nadie se entera es peor que un error en pantalla.
   */
  | 'queue'
  /**
   * El fallo se registra sólo en el log. Para la tienda que emite a mano desde
   * la superficie fiscal (`auto_emit: false`) y no quiere que cada borrador a
   * medio capturar aparezca como pendiente en la cola.
   */
  | 'ignore';

export interface PosInvoicingSettings {
  /**
   * Emitir el documento electrónico automáticamente al cerrar la venta.
   *
   * Default `false` (ver `DEFAULT_POS_AUTO_EMIT`): sólo emite sola la tienda
   * que lo enciende explícitamente. Apagado, el documento se pide a mano con
   * «Facturar». La emisión ocurre SIEMPRE fuera de la transacción del cobro.
   */
  auto_emit?: boolean;
  /**
   * Qué se hace con una venta de mostrador que quedó sin documento fiscal.
   * Default `'queue'` (ver `DEFAULT_POS_DIAN_FAILURE_POLICY`). NUNCA bloquea la
   * venta — ver `PosDianFailurePolicy` para por qué no existe ese valor.
   */
  on_failure?: PosDianFailurePolicy;
}

/**
 * Comportamiento fiscal del carril de e-commerce (tienda en línea).
 *
 * Hasta esta sección el carril emitía SIEMPRE, sin bandera que lo gobernara —
 * a diferencia del POS, que ya respetaba `pos.auto_emit`. La leen
 * `InvoicingService.getEcommerceInvoicingSettings()` y, a través de ella, las
 * dos compuertas del carril: `CheckoutService.createInvoiceIfConfigured()` y
 * `WebhookHandlerService.autoSendOrderInvoice()`.
 */
export interface EcommerceInvoicingSettings {
  /**
   * Emitir el documento electrónico automáticamente al cerrar la venta online.
   *
   * Default `false` (ver `DEFAULT_ECOMMERCE_AUTO_EMIT`): sólo emite sola la
   * tienda que lo enciende explícitamente.
   */
  auto_emit?: boolean;
}

export interface InvoicingSettings {
  /** Régimen de IVA para contratos AIU (`operation_type = '09'`). */
  aiu?: AiuSettings;
  /** Comportamiento fiscal de la venta de mostrador. */
  pos?: PosInvoicingSettings;
  /** Comportamiento fiscal de la venta en línea (e-commerce). */
  ecommerce?: EcommerceInvoicingSettings;
  /** Documento soporte creado a mano. Sin valor: se envía a mano. */
  support_document?: { auto_emit?: boolean };
}

/**
 * Emisión automática al cerrar la venta: APAGADA salvo que la tienda la encienda.
 *
 * Decisión de negocio (2026-10-28): sólo emite automáticamente la tienda que
 * lo enciende explícitamente (`invoicing.pos.auto_emit = true`). Sin valor
 * guardado, la factura se emite a mano con «Facturar». Cambiar este default
 * no toca datos: las tiendas que guardaron `true` siguen emitiendo.
 */
export const DEFAULT_POS_AUTO_EMIT = false;

/**
 * Ante un fallo de emisión en el POS, dejar constancia.
 *
 * El default NO es «no hacer nada» porque el riesgo de las dos opciones no es
 * simétrico: anotar de más produce una fila en una cola que alguien revisa;
 * anotar de menos produce una venta sin soporte fiscal que sólo aparece en la
 * declaración del mes siguiente, cuando el consecutivo ya está gastado y el
 * plazo vencido.
 */
export const DEFAULT_POS_DIAN_FAILURE_POLICY: PosDianFailurePolicy = 'queue';

/**
 * Emisión automática de e-commerce: APAGADA salvo que la tienda la encienda.
 *
 * Misma decisión que `DEFAULT_POS_AUTO_EMIT` (2026-10-28): sólo emite sola la
 * tienda con `invoicing.ecommerce.auto_emit = true` guardado.
 */
export const DEFAULT_ECOMMERCE_AUTO_EMIT = false;

export interface StoreSettings {
  /**
   * Internal schema version for migrations. See `SettingsMigratorService`.
   * Stamped on every persist. Optional on read for legacy rows.
   */
  _schema_version?: number;
  /**
   * QUI-1003 r4 — proyección de sólo lectura de `stores.slug` en el GET. Va
   * fuera de `general` para que un cliente que reenvía `general` completo (la
   * app móvil) nunca reenvíe el slug. No se persiste en el JSON.
   */
  store_slug?: string;
  /**
   * QUI-1375 — proyección de sólo lectura de `stores.attendance_enabled`. No se
   * persiste en el JSON; se cambia en `PUT /store/attendance/settings`.
   */
  attendance?: { enabled: boolean };

  // NUEVAS SECCIONES - Única fuente de verdad
  branding: BrandingSettings;
  fonts: FontsSettings;
  publication: PublicationSettings;
  ecommerce?: EcommerceSettings;

  // Panel UI - Control de módulos disponibles a nivel de tienda
  panel_ui?: PanelUISettings;

  /** QUI-1392 - Order of the panel; only `PUT /store/settings/panel-order` writes it */
  panel_order?: StoredPanelOrder;

  /** @deprecated Use module_flows.accounting instead */
  accounting_flows?: AccountingFlowsSettings;

  // Module flows - Master toggles + per-module flow settings
  module_flows?: ModuleFlowsSettings;

  // Fiscal status - semantic fiscal responsibility switches
  fiscal_status?: FiscalStatusBlock;

  // Fiscal data - legal/tax identity (NIT, regime, address, responsibilities)
  fiscal_data?: FiscalDataSettings;

  // Invoicing - parámetros de emisión que la ley deja al contribuyente (AIU).
  invoicing?: InvoicingSettings;

  // Services - where the service is performed (home vs shop) + shop address
  services?: ServicesSettings;

  // Reservations - Booking reminders, confirmation, and check-in
  reservations?: ReservationsSettings;

  // Availability - Slot generation behavior for fallback schedule
  availability?: AvailabilitySettings;

  // Operations - Preparation and delivery defaults
  operations?: OperationsSettings;

  // Dispatch - DSD route / dispatch behavior toggles
  dispatch?: DispatchSettings;

  // Carrier - Default tariff of the carriers without one of their own
  carrier?: CarrierSettings;

  // Restaurant - restaurant suite behavior toggles
  restaurant?: RestaurantSettings;

  // Membership - gym/membership suite behavior toggles
  membership?: MembershipSettings;

  // Hotelería - check-in/check-out hours and RNT
  hospitality?: HospitalitySettings;

  // Vexi - the AI assistant's master switch
  vexi?: VexiSettings;

  // Vex - the whole-business agent's master switch, independent from Vexi's
  vex?: VexSettings;

  // Vexi público (F2) - customer-facing chat on the public apps
  vexi_public?: VexiPublicSettings;

  // Apps module switch (apps-module T8)
  apps?: AppsSettings;

  // Promotions - Evaluation strategy (winner_takes_all vs stacking_groups) & display settings
  promotions?: PromotionsSettings;

  // Pedidos programados (venta por encargo) - agenda de cumplimiento
  scheduled_orders?: ScheduledOrdersSettings;

  // Adiciones de producto (grupos de opciones con destino de componente)
  product_options?: ProductOptionsSettings;

  // Recordatorios de cuotas de venta a crédito (CreditInstallmentRemindersJob)
  credit_reminders?: CreditRemindersSettings;

  // Panel Principal de la tienda (QUI-967): sin clave = Resumen (tiendas existentes)
  home_panel?: HomePanelSettings;

  // Voz de toda la tienda (QUI-1466): sin clave = la del dispositivo, gratis
  voice?: VoiceSettings;

  // Bandeja de clientes (QUI-1198): respuestas de correo hacia la Bandeja
  crm?: CrmSettings;

  // Conciliación bancaria nueva (QUI-1330): sin clave = encendida (QUI-1438)
  bank_reconciliation?: BankReconciliationSettings;

  // Anuncio de pagos en voz alta (QUI-1465): sin clave = apagado
  payment_voice?: PaymentVoiceSettings;

  // Transferencias por verificar (QUI-1488): sin clave = cerrar la venta y verificar después
  transfer_verification?: TransferVerificationSettings;

  // Avisos de pago de los meseros (QUI-1519): sin clave = apagado
  reported_payments?: ReportedPaymentsSettings;

  // Compras a cuotas (QUI-1453): sin clave = vencen a los 30 días. Se guarda por
  // `PUT store/purchase-due-rule`, no por el PATCH de ajustes.
  purchases?: PurchasesSettings;

  // Secciones existentes
  general: GeneralSettings;
  inventory: InventorySettings;
  checkout: CheckoutSettings;
  notifications: NotificationsSettings;
  pos: PosSettings;
  receipts: ReceiptsSettings;

  // Legacy: Mantener por compatibilidad temporal (redundante con branding)
  app?: AppSettings;
}

/** QUI-1519 — «Los meseros pueden avisar pagos». No da permiso de cobro. */
export interface ReportedPaymentsSettings {
  enabled?: boolean;
  /** Nombres de los roles que pueden avisar. */
  roles?: string[];
}

export interface PurchasesSettings {
  due_rule?: 'next_installment' | 'last_installment' | 'days';
  due_days?: number;
}

/**
 * Master switch for the Vexi assistant.
 *
 * Defaults to `false`: Vexi acts on the commerce's own data with the operator's
 * permissions, so each store opts in deliberately. Anything other than an explicit
 * `true` — absent block, absent settings row — reads as off.
 *
 * A store with it off gets no dock at all rather than a disabled one: an assistant
 * that appears and does not answer reads as a fault.
 */
/** Vexi público (F2): only an explicit `true` publishes the chat. */
export interface VexiPublicSettings {
  enabled: boolean;
}

export interface VexiSettings {
  enabled: boolean;

  /**
   * Which engine answers a voice turn.
   *
   * - `realtime` — WebRTC speech-to-speech straight to the provider. One hop, but
   *   audio tokens, and it cannot execute writes: the tools that need
   *   confirmation have no approval surface on that path.
   * - `pipeline` — transcribe, answer with the chat's own text agent, dictate.
   *   Slower on paper and cheaper in practice, and it *inherits* the whole tool
   *   catalog, the confirmation card, the conversation and the write audit,
   *   because a voice turn is literally a chat turn.
   *
   * Defaults to `realtime` so the behaviour of every existing store is unchanged
   * until its numbers say otherwise. This is a separate axis from the interface:
   * the panel toggles chat ⇄ voice at runtime regardless of which engine answers.
   */
  voice_engine?: 'realtime' | 'pipeline';
}

/**
 * Master switch for the Vex agent.
 *
 * Same fail-closed contract as `VexiSettings`, different agent: Vex burns far
 * more budget per turn (longer iterations, bigger catalog), so a store that
 * only opted into the Vexi dock must not inherit Vex. Defaults to `false`;
 * only an explicit `true` — persisted in this block — enables it. Absent
 * block, absent settings row and explicit `false` all read as off.
 */
export interface VexSettings {
  enabled: boolean;
  /**
   * Floating Vex avatar in the admin (agentes-admin S3). It is NOT a chat:
   * tapping it navigates to `/admin/vex`. Off by default; only shown while
   * Vex itself is on.
   */
  floating_avatar?: boolean;
}

/**
 * Apps module switch (odd/tasks/apps-module.md, D3). `false` (default) keeps
 * the store-admin sidebar exactly as it was before the module existed.
 */
export interface AppsSettings {
  enabled: boolean;
}

export interface GeneralSettings {
  timezone: string;
  currency: string;
  language: string;
  tax_included: boolean;
  // Campos de la tabla stores (sincronizados)
  name?: string;
  /**
   * QUI-1003 — sólo entrada (PATCH): la web lo envía cuando el usuario cambia
   * el slug y se escribe en `stores.slug`. El GET no lo devuelve aquí, sino en
   * `StoreSettings.store_slug`.
   */
  slug?: string;
  // `null` = borrado explícito del logo; `undefined` = no vino en el payload.
  logo_url?: string | null;
  store_type?: 'physical' | 'online' | 'hybrid' | 'popup' | 'kiosko';
  industries?: StoreIndustry[];
}

export type InventoryScope = 'main_location' | 'all_locations';

/**
 * POS-only scope. `register_location` pins the POS to the warehouse of the
 * operator's open cash register (`cash_registers.location_id`): display,
 * validation, reservation and delivery commit use ONLY that location.
 */
export type PosStockScope = InventoryScope | 'register_location';

/** QUI-1224 — catálogo con fotos (`graphic`) o documento con tabla (`table`). */
export const LAYOUT_MODES = ['graphic', 'table'] as const;
export type LayoutMode = (typeof LAYOUT_MODES)[number];

export interface InventorySettings {
  low_stock_threshold: number;
  out_of_stock_action: 'hide' | 'show' | 'disable' | 'allow_backorder';
  track_inventory: boolean;
  /**
   * "Permitir sobreventa" (docs/plans/no-overselling-stock-guard-plan.md, step
   * 9). Default `false`. Read by `StockValidatorService.resolveInventoryPolicy`:
   * ON lets product lines skip the no-overselling guard (`assertLinesAvailable`
   * warns instead of throwing), reserves with `allow_negative_available=true`,
   * and commits delivery with `blockOnInsufficient=false` writing NEGATIVE
   * on_hand/available (no clamp to 0). OFF (default) keeps the strict guard
   * every store had before this switch existed.
   */
  allow_negative_stock: boolean;
  costing_method: 'cpp' | 'fifo';
  /**
   * Scope used by POS when looking up stock for sale.
   * - `main_location`: POS only consumes stock from `stores.default_location_id`.
   * - `all_locations`: POS may consume stock from any active location of the store.
   * - `register_location`: POS shows and sells only from the open register's
   *   location; requires `pos.cash_register.enabled` and a register location.
   * Default: `main_location`.
   */
  pos_stock_scope: PosStockScope;
  /**
   * Scope used by low-stock alert evaluation.
   * - `main_location`: alerts only consider stock at `stores.default_location_id`.
   * - `all_locations`: alerts aggregate stock across all active locations.
   * Default: `main_location`.
   */
  low_stock_alerts_scope: InventoryScope;
  /**
   * "Permitir sobre-uso de insumos" (docs/plans/no-overselling-stock-guard-plan.md,
   * step 9). Default `true` — missing/null resolves to `true` (never `?? false`),
   * so a store that never touched this key keeps the pre-switch kitchen
   * behavior. ON: the tracked-ingredient guard in fire/resend/production warns
   * (`logger.warn` + `stock_warnings`) instead of blocking, and the consumption
   * is recorded in FULL, leaving the ingredient's stock NEGATIVE (no clamp to
   * 0). OFF: the named 409 `INV_STOCK_INSUFFICIENT_LINES` guard blocks as
   * before.
   */
  allow_ingredient_overuse: boolean;
  /** QUI-1224 — «Diseño del punto de compra». Default `table`. */
  purchase_layout_mode?: LayoutMode;
}

export interface CheckoutSettings {
  require_customer_data: boolean;
  allow_guest_checkout: boolean;
  allow_partial_payments: boolean;
  require_payment_confirmation: boolean;
}

export interface NotificationsSettings {
  email_enabled: boolean;
  sms_enabled: boolean;
  low_stock_alerts: boolean;
  new_order_alerts: boolean;
  low_stock_alerts_email: string | null;
  new_order_alerts_email: string | null;
  low_stock_alerts_phone: string | null;
  new_order_alerts_phone: string | null;
  sound_id: string | null;
  sound_volume: number;
  sound_muted: boolean;
  /**
   * Anticipación del aviso de vencimiento de cuotas de CxP, en días (0-30).
   * La consume `ApDueNotificationsJob`: por cada tienda, una cuota planificada
   * genera `ap_installment.due_soon` cuando cae dentro de esta ventana antes de
   * la fecha; `0` desactiva el aviso anticipado (la vencida se re-emite siempre).
   */
  ap_due_soon_days: number;
  /**
   * Días antes del vencimiento de una membresía en que llega "Membresía por
   * vencer" (1-30, default 3). `MembershipExpiryNotifierJob` lo lee por tienda;
   * fuera de rango cae al default.
   */
  membership_expiring_days: number;
  /**
   * Minutos antes del vencimiento de una tarea CRM en que llega "Tarea por
   * vencer" (5-1440, default 60). `ReminderScheduler` lo lee por tienda.
   */
  task_due_soon_minutes: number;
  /** Hora local (0-23, default 7) del resumen diario de tareas por correo. */
  daily_digest_hour: number;
}

export interface CustomerQueueSettings {
  enabled: boolean;
  queue_expiry_hours: number;
  max_queue_size: number;
  require_email: boolean;
}

export interface CashRegisterSettings {
  enabled: boolean;
  require_session_for_sales: boolean;
  allow_multiple_sessions_per_user: boolean;
  auto_create_default_register: boolean;
  require_closing_count: boolean;
  track_non_cash_payments: boolean;
  /**
   * QUI-1171 — «Cierre de caja ciego». Activo: quien cierra solo escribe el
   * efectivo contado; el servidor calcula el esperado y la diferencia, no los
   * devuelve al navegador y envía el detalle del cierre al correo del dueño.
   * Ausente = `false` (cierre normal).
   */
  blind_close?: boolean;
  /**
   * QUI-1288 — «Incluir productos vendidos en el cierre». Ausente = `false`:
   * el cierre impreso no cambia.
   */
  include_products_in_close?: boolean;
  /**
   * QUI-1378 — «Canceladas y devueltas» del cierre impreso y del correo: listado
   * corto o solo los totales. Ausente = `true` (con listado).
   */
  reversals_detail_in_close?: boolean;
}

export interface TipsSettings {
  /** Registrar propinas (captura manual). Sin valor → se resuelve por industria: restaurante=true, resto=false. */
  enabled?: boolean;
  suggested_enabled: boolean;
  suggested_type: 'percentage' | 'fixed';
  suggested_value: number;
}

export type VariableBarcodePreset =
  | 'rongta_07'
  | 'rongta_09'
  | 'rongta_17'
  | 'rongta_27'
  | 'custom';

/** Formato de etiqueta de balanza (peso variable). Posiciones base 0. */
export interface VariableBarcodeFormat {
  id: string;
  name: string;
  enabled: boolean;
  preset: VariableBarcodePreset;
  length: 13;
  prefixes: string[];
  prefix_length: number;
  product_code_start: number;
  product_code_length: number;
  value_start: number;
  value_length: number;
  value_decimals: number;
  value_unit: 'kg' | 'g';
  max_weight_kg?: number;
}

export interface VariableBarcodesSettings {
  enabled: boolean;
  formats: VariableBarcodeFormat[];
}

export interface BarcodeScannerSettings {
  enabled: boolean;
  /** Ausente se trata como deshabilitado. */
  variable_barcodes?: VariableBarcodesSettings;
}

export interface PosSettings {
  allow_anonymous_sales: boolean;
  anonymous_sales_as_default: boolean;
  /** QUI-727 (B.4) — ventas por alias (nombre/mesa) sin cliente formal. */
  allow_alias_sales?: boolean;
  alias_sales_as_default?: boolean;
  /** QUI-1284 — «Registrar ventas con código de vendedor». Ausente = apagado. */
  seller_code_enabled?: boolean;
  /** QUI-1284 — «Exigir el código para registrar ventas». Solo con la anterior. */
  seller_code_required?: boolean;
  /** @deprecated ADR-10: clave legacy aceptada en JSON, sin efecto en el cobro. */
  tax_line_gate?: 'block' | 'warn' | 'off';
  business_hours: Record<string, BusinessHours>;
  schedule_mode?: 'continuous' | 'custom';
  enable_schedule_validation: boolean;
  offline_mode_enabled: boolean;
  auto_print_receipt: boolean;
  allow_price_edit: boolean;
  allow_discount: boolean;
  max_discount_percentage: number;
  allow_refund_without_approval: boolean;
  scale?: ScaleSettings;
  cash_register?: CashRegisterSettings;
  tips?: TipsSettings;
  barcode_scanner?: BarcodeScannerSettings;
  default_payment_form?: 'contado' | 'credito';
  show_onscreen_keypad: boolean;
  /** QUI-1224 — «Diseño del punto de venta». Default `graphic`. */
  layout_mode?: LayoutMode;
  customer_queue?: CustomerQueueSettings;
}

export interface ScaleSettings {
  enabled: boolean;
  allow_manual_weight_entry: boolean;
  default_weight_unit: 'kg' | 'g' | 'lb';
  device?: ScaleDeviceConfig;
}

export interface ScaleDeviceConfig {
  baud_rate: number;
  data_bits: 7 | 8;
  stop_bits: 1 | 2;
  parity: 'none' | 'even' | 'odd';
  protocol: 'generic' | 'cas' | 'ohaus';
}

/**
 * Paper formats a printed sale document may take. Closed set on purpose: the
 * invoice's graphic representation carries mandatory content (issuer legal data,
 * CUFE, QR), so the format may change the box but never the contents — a
 * free-text template would let a merchant emit an invalid document.
 *
 * `thermal_*` are roll widths in millimetres; `half_letter` is the common
 * half-page invoice; `letter` is the current hardcoded default.
 */
export const PRINT_FORMATS = [
  'letter',
  'half_letter',
  'a4',
  'thermal_80',
  'thermal_58',
] as const;

/** Derived from the runtime list so `@IsEnum` and the type never drift apart. */
export type PrintFormat = (typeof PRINT_FORMATS)[number];

/**
 * Every document the application can print, as its own configurable unit.
 *
 * The configurable unit is the store × the document type, not the store alone:
 * a dispatch note, a route sheet, a quotation and a POS sale are different
 * papers with different jobs, so one global format would be wrong for most of
 * them. A single global setting was the shape the system grew into by accident
 * — ten emitters each hardcoding their own `@page` — and it is what this list
 * replaces.
 */
export const PRINT_DOCUMENTS = [
  'pos_ticket',
  'invoice',
  /** Short hand-carried dispatch slip for `direct_delivery` (see QUI-659). */
  'dispatch_ticket',
  'dispatch_note',
  'dispatch_route',
  'sales_order',
  'purchase_order',
  'quotation',
  'reservation',
  'layaway',
  'guest_order',
  'withholding_certificate',
] as const;

export type PrintDocument = (typeof PRINT_DOCUMENTS)[number];

/**
 * Per-document print settings. `margin_mm` is ignored for `thermal_*`, whose
 * page is a roll (`<width>mm auto`) with no page margin to speak of.
 */
export interface PrintDocumentConfig {
  format: PrintFormat;
  /** Page margin in millimetres. Ignored on roll formats. */
  margin_mm?: number;
  /** Printable width of a roll in mm (kernel clamps to [paper-16, paper-4]). */
  printable_width_mm?: number;
  /** Printed copies. 0 = do not print. */
  copies?: number;
}

/**
 * Per-store, per-document print configuration — the single source of truth the
 * shared print service reads. Scope is the STORE: two stores of the same
 * organization may print differently, and nothing is inherited from the
 * organization. Absent entries fall back to `PRINT_DEFAULTS`.
 */
export type PrintingSettings = Partial<
  Record<PrintDocument, PrintDocumentConfig>
>;

/**
 * System defaults, taken from what the desktop build already does today so a
 * store that never opens this screen keeps printing exactly as before.
 *
 * `dispatch_route` keeps its deliberately thin margin — it needs printable
 * width, and its builder already used a 24 pt margin for that reason.
 *
 * `invoice` is the one entry that CHANGES live behaviour rather than recording
 * it. `invoice_format` is read by `invoice-pdf.service.ts` (`resolveInvoiceFormat`)
 * and defaults to `letter` in `default-store-settings.ts`, so stores already
 * issuing electronic invoices print letter today. Moving the default to an
 * 80 mm roll is a deliberate product decision, not a formalisation — and the
 * graphic representation carries mandatory DIAN content (issuer data, CUFE,
 * QR), so the roll layout must still fit all of it.
 */
export const PRINT_DEFAULTS: Record<PrintDocument, PrintDocumentConfig> = {
  pos_ticket: { format: 'thermal_80', copies: 1 },
  invoice: { format: 'thermal_80', copies: 1 },
  dispatch_ticket: { format: 'thermal_80', copies: 1 },
  dispatch_note: { format: 'a4', margin_mm: 20, copies: 1 },
  dispatch_route: { format: 'a4', margin_mm: 8, copies: 1 },
  sales_order: { format: 'a4', margin_mm: 20, copies: 1 },
  purchase_order: { format: 'a4', margin_mm: 20, copies: 1 },
  quotation: { format: 'a4', margin_mm: 20, copies: 1 },
  reservation: { format: 'a4', margin_mm: 20, copies: 1 },
  layaway: { format: 'a4', margin_mm: 20, copies: 1 },
  guest_order: { format: 'a4', margin_mm: 20, copies: 1 },
  withholding_certificate: { format: 'a4', margin_mm: 20, copies: 1 },
};

/**
 * Page geometry per format. `page_size` is the CSS `@page size` rule; without
 * it the browser falls back to its own default and silently ignores the
 * configured paper. `width_mm` is null on roll formats, whose height is `auto`.
 *
 * [print-editor-dsk P1.6] Antes de P1.6 este objeto vivía inline en los 3
 * apps (backend, frontend, mobile) y divergía: `half_letter.width_mm` salía
 * 216 aquí, 216 en frontend, pero mobile no lo declaraba con la misma
 * convención; `css_page_size` nunca existía como concepto compartido.
 *
 * Ahora la fuente única es `libs/print-formats/schemas/page-geometry.json`,
 * copiada byte-a-byte a cada app por `scripts/sync-print-geometry.ts`. Este
 * shim re-exporta el objeto bajo el mismo nombre `PRINT_PAGE_GEOMETRY` para
 * no romper consumidores (`document-print.service.ts`, `paper-defaults.ts`).
 */
export { PRINT_PAGE_GEOMETRY } from '../../print-formats/lib/page-geometry';

export interface ReceiptsSettings {
  print_receipt: boolean;
  email_receipt: boolean;
  receipt_header: string;
  receipt_footer: string;
  /** Printed copies per sale. 0 = do not print. */
  invoice_copies?: number;
  print_pos_ticket?: boolean;
  /**
   * @deprecated Superseded by `printing.invoice`. Kept so settings rows written
   * before the per-document block stay valid and can be migrated; it was never
   * read by any printer, so nothing depended on it.
   */
  invoice_format?: PrintFormat;
  /**
   * @deprecated Superseded by `printing.pos_ticket`. Still honoured as a
   * fallback while stores are migrated.
   */
  pos_ticket_format?: PrintFormat;
  /** @deprecated Superseded by `printing.pos_ticket.copies`. */
  pos_ticket_copies?: number;
  /**
   * Per-document print configuration. Lives under `receipts` rather than as a
   * new top-level section on purpose: `KNOWN_SECTIONS` silently drops unknown
   * sections while still answering 200, so a new section would look saved and
   * never persist. `receipts` is already registered.
   */
  printing?: PrintingSettings;
  /**
   * Habilita la impresión del tiquete de despacho (dispatch_ticket).
   * Si false, los 2 disparadores (POS auto + orden manual) NO imprimen.
   * ADR-7: flat bajo `receipts` raíz (no en `printing.dispatch_ticket`) para
   * evitar drop por KNOWN_SECTIONS.
   */
  print_dispatch_ticket_enabled?: boolean;
  /**
   * Si true y print_dispatch_ticket_enabled=true, el POS encadena auto el
   * tiquete de despacho junto con ticket POS/factura cuando la venta tiene envío.
   * Default false (opt-in por admin).
   */
  print_dispatch_ticket_auto_with_pos?: boolean;
  /**
   * Si true y print_dispatch_ticket_enabled=true, al confirmar una venta
   * postventa se auto-imprime el tiquete de despacho (dispatch_ticket) junto
   * con el documento de venta. Default false (opt-in por admin).
   */
  print_dispatch_ticket_auto_on_postventa?: boolean;
  /**
   * Decisión del usuario 2026-08-31: habilita el tiquete de despacho
   * como tiquete de reclamo en ventas de mostrador (`direct_delivery`)
   * y para llevar (`pickup`). Enmienda a ADR-6; default false.
   */
  print_dispatch_ticket_on_counter?: boolean;
}

export interface BusinessHoursBlock {
  open: string;
  close: string;
}

export interface BusinessHours {
  open: string;
  close: string;
  blocks?: BusinessHoursBlock[];
}

// ============================================================================
// RESERVATIONS - Booking reminders, confirmation, and check-in settings
// ============================================================================
export interface BookingReminderRule {
  time_before: string; // '30m' | '1h' | '2h' | '24h' | '48h' | '1w'
  channels: ('email' | 'push' | 'whatsapp' | 'in_app')[];
  enabled: boolean;
}

export interface BookingConfirmationSettings {
  enabled: boolean;
  send_at: string;
  channels: ('email' | 'push' | 'whatsapp')[];
  auto_cancel_if_unconfirmed: boolean;
  cancel_after: string;
}

export interface BookingCheckInSettings {
  enabled: boolean;
  allow_customer_check_in: boolean;
  allow_staff_check_in: boolean;
  notify_provider_on_check_in: boolean;
}

export interface ReservationsSettings {
  reminders: BookingReminderRule[];
  confirmation: BookingConfirmationSettings;
  check_in: BookingCheckInSettings;
  /**
   * When true (default), customers can reschedule a booking directly from
   * the ecommerce portal in a single click — the booking moves to the new
   * slot immediately and the admin gets an in-app broadcast.
   *
   * When false, the customer's reschedule becomes a PENDING REQUEST stored
   * in `booking_reschedule_requests`. The booking's actual date/time stays
   * unchanged until an admin approves it. The customer gets notified on
   * approve/reject.
   *
   * Default: true (preserves the historical behavior where every reschedule
   * was applied directly). Stores that want tighter control flip this off.
   */
  allow_direct_reschedule: boolean;
  /**
   * CP-POS-SVC-PERF-001 — store-level policy that controls whether a
   * POS cashier can persist a `bookings` row for a service line on a
   * draft order (Guardar) or whether scheduling only becomes legal
   * after payment clears (Cobrar / flow/pay).
   *
   *  - true (default): a cashier can attach a booking to a draft
   *    order. POS POSTs /api/store/reservations with the freshly-created
   *    order_id as soon as the draft is saved. Useful for service-
   *    heavy stores (salons, clinics, repair shops) where the cashier
   *    books the slot first and collects payment later.
   *  - false: bookings are only persisted on the Cobrar path. The
   *    draft order survives without a booking until the cashier
   *    charges it; the editor atomic block then attaches the booking.
   *    Useful for stores that want payment guaranteed before any
   *    technician's calendar is locked.
   *
   * Mirrors `ReservationsSettings.allow_bookings_without_payment` in
   * `settings-schemas.dto.ts`.
   */
  allow_bookings_without_payment: boolean;
}

/**
 * The technician's shop address — the "En el local" option of the booking
 * flow. Mirrors `ServicesAddressDto` in `settings-schemas.dto.ts`.
 */
export interface ServicesLocalAddress {
  address_line1: string;
  address_line2: string;
  city: string;
  state_province: string;
  country_code: string;
  postal_code: string;
}

/**
 * Phase 1 of the appointment redesign: where the service is performed.
 *
 * The ecommerce booking flow reads `offer_home_service` to decide whether the
 * "A domicilio" option is shown, and `local_address` as the shop address for
 * the "En el local" option. Captured in Configuración → General → Servicios.
 */
export interface ServicesSettings {
  /**
   * Whether the technician travels to the customer's address. When false the
   * booking flow only offers "En el local". Default: true.
   */
  offer_home_service: boolean;

  /** Shop address used by the "En el local" option. */
  local_address: ServicesLocalAddress;
}

// ============================================================================
// AVAILABILITY - Slot generation behavior when no provider schedule exists
// ============================================================================
export interface AvailabilitySettings {
  /**
   * Days of the week on which the store wants generic slot generation to
   * produce slots. ISO-ish: 0=Sunday, 1=Monday, ..., 6=Saturday. Default
   * is Mon-Fri (1-5) — matches the historic hardcoded behavior in
   * `AvailabilityService.generateGenericSlots` (which used to skip both
   * Saturday and Sunday). Stores that open on weekends should add `0`
   * and/or `6` to override.
   *
   * Used only as a fallback by `generateGenericSlots` when no
   * `provider_schedules` row covers the date. Per-provider schedules
   * remain the source of truth when they exist.
   */
  working_days: number[];
}

// ============================================================================
// PROMOTIONS - Evaluation strategy (winner_takes_all vs stacking_groups) & UI
// ============================================================================
export type PromotionEvaluationStrategy = 'winner_takes_all' | 'stacking_groups';

export interface PromotionsSettings {
  /**
   * Evaluacion de promociones en cotizaciones, carrito, checkout y POS.
   * - `winner_takes_all` (default): 1 sola promocion ganadora por orden segun priority.
   * - `stacking_groups`: Promociones de alcance disjunto (producto/categoria) se aplican concurrentemente.
   */
  evaluation_strategy: PromotionEvaluationStrategy;
  /**
   * Tope maximo porcentual de descuento acumulado permitido sobre la orden (default 50, rango 1-90).
   * Evita perdidas por acumulacion descontrolada de promociones.
   */
  max_combined_discount_percentage: number;
  /**
   * Permite que las promociones de orden (scope='order') se apliquen sobre el subtotal residual
   * tras los descuentos por item. Default true.
   */
  allow_order_promo_stacking: boolean;
  /**
   * Excluye productos que ya cuenten con una tarifa mayorista (`price_tiers.kind='customer_tier'`)
   * aplicada de recibir promociones automaticas adicionales. Default false.
   */
  exclude_tier_priced_lines: boolean;
  /**
   * Activa la visualizacion gamificada de alta conversion (escalas, badges de ahorro, barra de progreso)
   * en el storefront y POS. Default true.
   */
  enable_high_conversion_ui?: boolean;
}

export interface OperationsSettings {
  default_preparation_time_minutes: number;
  ticket_closing_hour?: number;
}

// ============================================================================
// HOSPITALITY (Hotelería) - hotel operation settings
// ============================================================================
export interface HospitalitySettings {
  /** Check-in time, `HH:mm` in the store time zone. Default `15:00`. */
  check_in_time?: string;
  /** Check-out time, `HH:mm` in the store time zone. Default `12:00`. */
  check_out_time?: string;
  /**
   * Time (`HH:mm`, store time zone) of the day after arrival when a confirmed
   * reservation whose guest never arrived becomes no-show. Default `06:00`.
   */
  no_show_time?: string;
  /**
   * H3.4 — `HH:mm` (store time): from this time the night audit charges the
   * nights before the current business day to each in-house folio.
   */
  night_audit_time?: string;
  /** Registro Nacional de Turismo number. Empty until the owner sets it. */
  rnt_number?: string;
  /** H4.3 — notify every March to renew the RNT before March 31. Default true. */
  rnt_renewal_reminder?: boolean;
  /**
   * H4.1 — report each check-in and check-out to the MinCIT TRA. Never blocks
   * the desk (D14); off = no submission is recorded. Default true.
   */
  tra_enabled?: boolean;
  /**
   * H4.2 — list each entry and exit of a foreign guest for the SIRE (assisted,
   * Migración Colombia). Never blocks the desk (D14); off = nothing is recorded.
   */
  sire_enabled?: boolean;
  /** H4.2 — hours after which a pending SIRE movement is shown in red. Default 24. */
  sire_overdue_hours?: number;
  /**
   * H4.4 — Fontur contribution rate in per mil (‰) used by the quarterly
   * estimate. Default `2.5`; editable because the lodging rate is only
   * verified by secondary sources.
   */
  fontur_rate_per_mil?: number;
  /**
   * Overbooking allowance a new room type starts with: reservations it may
   * sell above its active rooms (H1.6). Default `0`.
   */
  default_overbooking_allowance?: number;
  /** H3.6 — folio origin of a POS or table room charge. Default "Restaurante". */
  room_charge_origin?: string;
  /** H3.7 / D11 — the folio invoice waits for a verifier's review. Default true. */
  folio_invoice_verification?: boolean;
  /** H6.6 — minutes a web booking holds its rooms waiting for the payment. Default 15. */
  booking_hold_minutes?: number;
  /** QUI-1063c — minutes to resend a receipt rejected after the web hold expired (15-1440). Default 120. */
  payment_resubmit_minutes?: number;
  /** H6.2 — minutes between two automatic syncs of an imported iCal calendar. Default 15. */
  ical_import_interval_minutes?: number;
  /** H8.2 — email the guest when a desk reservation is confirmed. Default true. */
  guest_email_confirmation?: boolean;
  /** H8.2 — email a reminder with the online check-in link before arrival. Default true. */
  guest_email_pre_arrival?: boolean;
  /** H8.2 — hours before the check-in time the reminder goes out (12-168). Default 48. */
  guest_email_pre_arrival_hours?: number;
  /** H8.2 — email a thank-you after check-out. Default true. */
  guest_email_post_stay?: boolean;
  /** H8.5 — the thank-you asks for a private rating of the stay. Default true. */
  guest_email_post_stay_review?: boolean;
}

// ============================================================================
// RESTAURANT - Restaurant suite behavior toggles
// ============================================================================
export type KitchenMode = 'virtual' | 'physical' | 'hybrid';
/**
 * QUI-1301 — cuándo se imprime sola la comanda en cocina híbrida.
 * - `manual` (default): nunca sola; solo con «Imprimir comanda».
 * - `on_fire`: al enviar a cocina, en el equipo que envió.
 * - `on_preparation`: cuando el ticket pasa de «En espera» a «En preparación»
 *   en el KDS, en el KDS que lo inició. Una sola vez por ticket.
 */
export type HybridPrintTrigger = 'manual' | 'on_fire' | 'on_preparation';

/** QUI-1301 — impresión de comandas en cocina híbrida. */
export interface HybridPrintingSettings {
  print_trigger?: HybridPrintTrigger;
  /** Estaciones (kds.id) que solo muestran en pantalla y nunca imprimen solas. */
  screen_only_kds_ids?: number[];
}
/** QUI-1484 — orígenes de «Enviar a cocina al pedir» que no tenían ajuste propio. */
export type KitchenAutoFireSource =
  | 'counter'
  | 'online'
  | 'delivery_chat'
  | 'scheduled'
  | 'vex';

/** QUI-1484 — «Enviar a cocina al pedir». Leer con `kitchen-auto-fire.util.ts`. */
export interface KitchenAutoFireSettings {
  /** Ausente = apagado. */
  enabled?: boolean;
  /** Ausente = incluido. Mesas y QR: `tables_auto_fire_on_add` y `qr_auto_fire`. */
  sources?: Partial<Record<KitchenAutoFireSource, boolean>>;
  /** Mesas y QR como estaban antes de encender: apagar los devuelve. */
  before?: { tables_auto_fire_on_add?: boolean; qr_auto_fire?: boolean };
}
export type QrScanBehavior = 'menu_only' | 'mark_occupied' | 'open_tab' | 'require_staff';

export interface RestaurantSettings {
  /**
   * Enables paying/closing a table check directly from the table screen
   * (table checkout). When false (default), the check is only paid via
   * the normal POS payment flow.
   */
  enable_table_checkout: boolean;
  /**
   * Behavior when a customer scans a table QR code.
   * - `menu_only` (default): show the digital menu only; no table state change.
   * - `mark_occupied`: mark the table as occupied (no tab opened).
   * - `open_tab`: mark occupied and open a tab (draft order) for the table.
   * - `require_staff`: a staff member must confirm before any action.
   */
  qr_scan_behavior: QrScanBehavior;
  /**
   * When true, scanning the QR auto-fires the order items to KDS/kitchen
   * (same as the POS "fire" action). Default `false` — items stay as a
   * draft until staff fires them.
   */
  qr_auto_fire: boolean;
  /**
   * When true, items added from the table session «Agregar a la cuenta» modal
   * are fired to the KDS automatically on confirm. Default false.
   */
  tables_auto_fire_on_add?: boolean;
  /**
   * Kitchen mode. `virtual` (default; absent/null => virtual) uses the KDS
   * board. `physical`: no KDS screen — the ticket is printed on paper and
   * dishes are marked delivered by hand. `hybrid` (QUI-1301): the KDS board
   * works exactly like `virtual` and the paper ticket is printed too, per
   * `hybrid_printing`.
   */
  kitchen_mode?: KitchenMode;
  /** QUI-1301 — solo aplica con `kitchen_mode: 'hybrid'`. */
  hybrid_printing?: HybridPrintingSettings;
  /**
   * QUI-1484 — «Enviar a cocina al pedir» (absent/null => off): the order goes
   * to the kitchen by itself and the ticket prints where the printer is.
   */
  kitchen_auto_fire?: KitchenAutoFireSettings;
  /**
   * QUI-1272 — spoken KDS announcements (absent/null => off). Spends the AI
   * quota of the plan; each screen still turns its own voice on.
   */
  kds_voice_enabled?: boolean;
  /**
   * QUI-1457 — the KDS asks for confirmation before «Iniciar» and «Listo»
   * (absent/null => ON). Read via `kitchen-fire/kitchen-mode.util.ts`.
   */
  kds_confirm_status_change?: boolean;
  /**
   * QUI-1505 — «Qué se entrega desde cocina»: which orders the KDS screen may
   * mark as delivered (absent/null key => its default: everything but tables).
   * Interface only: it never changes permissions nor rejects a delivery. Read
   * via `kitchen-fire/kds-deliverable-types.ts`. Not to be confused with
   * `kds_delivery_mode` (products that are not prepared) nor `auto_delivery`.
   */
  kds_deliverable_types?: Partial<KdsDeliverableTypes>;
  /**
   * QUI-1278 — «Enviar al KDS productos que no se preparan» (absent/null =>
   * 'off'). `selected`: only products marked «Sí»; `all`: every physical
   * product unless it is marked «No». Read only via
   * `kitchen-fire/kds-delivery.util.ts`.
   */
  kds_delivery_mode?: KdsDeliveryMode;
  /**
   * QUI-1518 — «Incluir en la comanda productos que no se preparan» (absent/null
   * => 'off'). Paper only, physical and hybrid kitchens; unrelated to
   * `kds_delivery_mode`. Read only via `kitchen-fire/kds-delivery.util.ts`.
   */
  paper_delivery_mode?: KdsDeliveryMode;
  /**
   * QUI-1313 — «No permitir cerrar mesa sin pago» (absent/null => off). When
   * on, closing a table session or freeing its table is rejected while its
   * order still has a balance to collect. Read via
   * `tables/utils/table-unpaid-balance.util.ts`.
   */
  block_close_without_payment?: boolean;
  /**
   * QUI-1321 — «Buscar productos por categorías» en el modal «Agregar a la
   * cuenta» de la mesa (absent/null => off). Cuando está encendido, el modal
   * abre en la lista de categorías de la tienda; al tocar una se listan sus
   * productos (con flecha atrás) y al agregar uno se sigue en los productos de esa categoría.
   * Escribir en el buscador sigue buscando productos por texto. Solo cambia
   * la vista del modal: el mesero ve la selección igual que hoy.
   */
  table_search_by_categories?: boolean;
  /**
   * QUI-1458 — «Entregas automáticas» (absent/null => off). Lo que no se
   * prepara queda entregado al agregarlo; lo de cocina y barra, apenas le dan
   * «Listo». Read only via `kitchen-fire/auto-delivery.util.ts`.
   */
  auto_delivery?: boolean;
}

export type KdsDeliveryMode = 'off' | 'selected' | 'all';

export interface FingerprintDeviceConfig {
  /**
   * Reader integration mode for fingerprint access validation.
   * - `id_wrapper` (Tipo A, default): the reader emits an opaque ID directly;
   *   Vendix stores/looks up credentials as `external_ref` and never sees
   *   the biometric template.
   * - `template_sdk` (Tipo B, plan only): the reader ships a template/image
   *   to a configured SDK provider that returns an opaque ID. The endpoint
   *   and SDK are NOT implemented yet — see plan anotación 3c.
   */
  reader_type: 'id_wrapper' | 'template_sdk';
  /**
   * SDK provider to delegate fingerprint template processing to.
   * Only relevant when `reader_type === 'template_sdk'`.
   */
  sdk_provider?: 'zkteco' | 'digitalpersona' | 'generic_http';
  /**
   * URL of the SDK adapter for `template_sdk` mode (HTTP endpoint for
   * `generic_http`, or vendor-specific host for `zkteco`/`digitalpersona`).
   */
  endpoint?: string;
  /**
   * Reference to an API key (NOT the key itself) used to authenticate
   * against the configured SDK endpoint. Secrets are resolved via the
   * settings secrets store; the reference identifies the entry.
   */
  api_key_ref?: string;
  /** Request timeout in milliseconds when calling the SDK. */
  timeout_ms?: number;
  /** Per-verification timeout in milliseconds (latency cap per check). */
  verify_timeout_ms?: number;
}

/** Bloque horario de un día de la semana (0 = domingo … 6 = sábado), "HH:mm" en hora de tienda. */
export interface ScheduledOrdersWeeklyBlock {
  day_of_week: number;
  start_time: string;
  end_time: string;
}

/** Regla de recordatorio: minutos antes del inicio de la franja. */
export interface ScheduledOrderReminderRule {
  minutes_before: number;
  enabled: boolean;
  notify_staff: boolean;
  notify_customer: boolean;
}

/** What happens with the advance payment when a scheduled order is cancelled (QUI-1015). */
export type ScheduledOrderCancellationMode =
  | 'refund_all'
  | 'retain_percent'
  | 'retain_fixed'
  | 'retain_all';

export interface ScheduledOrderCancellationPolicy {
  mode: ScheduledOrderCancellationMode;
  /** 0-100; required with `retain_percent`. */
  percent: number | null;
  /** Pesos; required with `retain_fixed`. */
  fixed_amount: number | null;
  /** Tax of the "Gastos de reserva" line; `null` = no tax. */
  tax_category_id: number | null;
  /**
   * Where the part that is NOT retained goes: back through the original payment
   * (today) or to the customer's wallet as store credit. Optional on read: a
   * policy saved before reads `original_payment`.
   */
  refund_destination?: ScheduledOrderRefundDestination;
  /**
   * The retention applies only when the order is cancelled less than this many
   * hours before its scheduled time, after it, or when the customer did not
   * pick it up (no show). `null` = always (today's behavior).
   */
  retain_within_hours?: number | null;
  /** Print the policy on the ticket of a scheduled order. */
  show_on_ticket?: boolean;
  /** Show the policy in the online store when the customer schedules an order. */
  show_online?: boolean;
  /** Text shown to the customer; `null`/empty = generated from the policy. */
  customer_notice?: string | null;
}

export type ScheduledOrderRefundDestination = 'original_payment' | 'store_credit';

/**
 * Agenda de cumplimiento de pedidos programados. Apagada por defecto: con
 * `enabled: false` ningún flujo (POS, checkout, producción) cambia.
 * El cupo se cuenta en PEDIDOS, no en unidades de producto.
 */
export interface ScheduledOrdersSettings {
  enabled: boolean;
  weekly_schedule: ScheduledOrdersWeeklyBlock[];
  slot_duration_minutes: number;
  slot_capacity: number;
  /** `null` = sin tope diario. */
  day_capacity: number | null;
  min_lead_time_hours: number;
  max_days_ahead: number;
  /**
   * Obsoleto: la entrega la ofrecen los métodos de envío de la tienda. Se
   * conserva opcional porque ajustes guardados y clientes en caché aún lo traen;
   * nadie lo lee.
   */
  fulfillment_types?: Array<'pickup' | 'delivery'>;
  reminders: ScheduledOrderReminderRule[];
  /** Optional on read: stores saved before QUI-1015 lack it and read `refund_all`. */
  cancellation_policy?: ScheduledOrderCancellationPolicy;
}

/** Regla de recordatorio de cuota a crédito: N días antes del vencimiento. */
export interface CreditReminderRule {
  /** 0 = el mismo día del vencimiento. */
  days_before: number;
  enabled: boolean;
  notify_staff: boolean;
  notify_customer: boolean;
}

/**
 * Recordatorios de cuotas de venta a crédito. Apagado por defecto: ninguna
 * tienda recibe ni envía avisos hasta activarlo en Configuración → Venta.
 */
export interface CreditRemindersSettings {
  enabled: boolean;
  reminders: CreditReminderRule[];
}

/**
 * Bandeja de clientes (QUI-1198 P6). `email_replies_to_inbox` apagado por
 * defecto: los correos a clientes conservan el `Reply-To` de hoy (el correo
 * de la tienda). Encendido, y solo si la recepción de correo está activa en el
 * entorno, salen con `Reply-To` al buzón de la Bandeja y las respuestas de los
 * clientes llegan a su conversación en lugar del correo de la tienda.
 */
export interface CrmSettings {
  email_replies_to_inbox: boolean;
}

/**
 * QUI-1330 — interruptor por tienda de la conciliación bancaria nueva. Apagado
 * por defecto: la tienda sigue con la pantalla y las reglas de siempre.
 */
export interface BankReconciliationSettings {
  enabled: boolean;
  /** P11: en `false`, nadie reabre una conciliación cerrada. Sin clave, sí. */
  allow_reopen?: boolean;
}

/** Adiciones de producto. Apagadas por defecto. */
export interface ProductOptionsSettings {
  enabled: boolean;
  /**
   * QUI-1005 — «Permitir adiciones en la tienda en línea». Solo gobierna el
   * canal en línea (vitrina y checkout público); el POS y los canales internos
   * no lo leen. Default `true` (comportamiento previo), por eso se lee con
   * `!== false`: una tienda que guardó la sección antes del flag no lo tiene.
   */
  allow_online?: boolean;
}

export interface MembershipSettings {
  /**
   * Enables ambient (background) access validation for gym memberships.
   * Only relevant when the store's `general.industries` includes `'gym'`.
   * When false (default), ambient access validation is disabled.
   */
  ambient_access_enabled: boolean;
  /**
   * Kiosk mode: keeps the QR scanner always-on (continuous loop) on the Aforo
   * tab for an unattended reception tablet. When false (default), the scanner
   * opens on demand and closes after a single decode.
   */
  qr_kiosk_mode?: boolean;
  /**
   * Default display mode for the Aforo QR scanner on open. `fullscreen`
   * (default) shows the full overlay; `floating` opens a movable window/bubble.
   * Per-device overrides are remembered client-side in localStorage.
   */
  qr_scanner_default_mode?: 'fullscreen' | 'floating';
  /**
   * Enables capacity (aforo) control for the membership area.
   * When false (default), capacity control is disabled.
   */
  capacity_control_enabled?: boolean;
  /**
   * Maximum number of people allowed inside (aforo máximo).
   * Default `0`.
   */
  max_capacity?: number;
  /**
   * When true, a turnstile controls entries/exits and automatic leveling is
   * disabled. Default `false`.
   */
  turnstile_mode?: boolean;
  /**
   * Enables automatic capacity leveling (time-based decrement of the
   * occupancy count). Default `false`.
   */
  auto_leveling_enabled?: boolean;
  /**
   * Interval in hours after which automatic leveling decrements the occupancy
   * count by 1 person. Allowed values: `1` or `2`. Default `2`.
   */
  auto_leveling_interval_hours?: number;
  /**
   * Fingerprint reader device configuration for access validation.
   * Default (`reader_type: 'id_wrapper'`) preserves the current behavior
   * where the reader emits an opaque ID and Vendix never sees the template.
   */
  fingerprint_device?: FingerprintDeviceConfig;
  /**
   * Re-entry detection policy. When a member is granted access again within
   * `re_entry_window_hours` of their last `granted` access:
   *   - `off`   → no detection (current behavior).
   *   - `warn`  → still grant, but flag it (`warning: true` + `re_entry_minutes`)
   *               without re-counting aforo or re-consuming quota. Default.
   *   - `block` → deny with `denied_re_entry` (anti pass-back).
   * Default `'warn'`.
   */
  re_entry_mode?: 'off' | 'warn' | 'block';
  /**
   * Window in hours used by `re_entry_mode` to consider an access a re-entry.
   * Default `2`.
   */
  re_entry_window_hours?: number;
}

/** Read by `CarrierDeliveryService`; absent = the carrier earns 0. */
export interface CarrierSettings {
  default_tariff?: {
    mode: 'per_stop' | 'per_route';
    /** Decimal string, never a float. */
    amount: string;
    currency?: string;
  };
}

// ============================================================================
// DISPATCH - DSD route / dispatch behavior toggles
// ============================================================================
export interface DispatchSettings {
  /**
   * How a COD order's state is advanced while settling a dispatch route.
   * - `live`: the linked order reflects `delivered` in real time when each
   *   stop is settled with result `delivered`/`partial` (during settleStop).
   * - `on_close`: the order advances `shipped → delivered → finished` only when
   *   the route is closed (legacy/default behavior).
   * Default: `on_close`.
   */
  order_state_update_mode?: 'live' | 'on_close';

  // Plan Despacho Economía — FASE 2 paso 9. Defaults globales de la tienda
  // usados como fallback cuando un método de envío no define política.
  default_payment_timing?: 'prepaid' | 'on_delivery';
  default_settlement_type?: 'none' | 'per_delivery' | 'per_route';
  default_cost_settlement_timing?: 'immediate_on_close';
  default_origin_location_id?: number;
  requires_dispatch_address?: boolean;

  /**
   * Which dispatch methods the store offers in the order dispatch chooser
   * (QUI-844). All default to `true`; the logistics settings form requires
   * at least one to stay enabled. Missing keys merge to `true`.
   */
  enable_dispatch_with_remision?: boolean;
  enable_dispatch_direct_delivery?: boolean;
  enable_dispatch_to_pool?: boolean;

  // Despacho rápido. Sin valor en los defaults a propósito: ausente o `null` es
  // «la tienda no ha elegido» y lo que rige depende del modo de cocina actual.
  /**
   * Al despachar se entregan los platos. Sin elegir: encendido en cocina
   * física, apagado en las demás. Se lee con `resolveDeliverDishesPolicy`.
   */
  deliver_dishes_on_dispatch?: boolean | null;
  /**
   * Cuándo se imprime solo el tiquete de despacho. Sin elegir: la venta sigue
   * el `paper.auto_print` de `dispatch_ticket`; el despacho, encendido solo en
   * cocina física.
   */
  ticket_print?: DispatchTicketPrint | null;
  /** Método con que abre «Despachar». Sin elegir o inactivo: preguntar. */
  default_method?: DispatchDefaultMethod | null;
}

export type DispatchTicketPrint = 'never' | 'on_sale' | 'on_dispatch' | 'both';
export type DispatchDefaultMethod = 'ask' | 'direct' | 'with-note' | 'to-dispatch';

/**
 * Venta cruzada antes de pagar (QUI-1138). Productos puntuales y/o categorías
 * que se sugieren en el checkout de la tienda en línea.
 */
export interface EcommerceCrossSellSettings {
  enabled?: boolean;
  /** Título del paso; vacío ⇒ «¿Se te olvidó algo?». */
  title?: string;
  product_ids?: number[];
  category_ids?: number[];
  /** Máximo de productos a mostrar; ausente ⇒ 6. */
  max_items?: number;
}

/** Voces del panel: `vendix` y `auto` gastan saldo de IA y se eligen a mano. */
export const VOICE_MODES = ['device', 'vendix', 'auto'] as const;
export type VoiceMode = (typeof VOICE_MODES)[number];

/** Voz de la tienda en el JSON guardado; sin elegir, la del dispositivo (gratis). */
export function storeVoiceMode(settings: unknown): VoiceMode {
  const saved = (settings as { voice?: { default_mode?: unknown } } | null | undefined)?.voice
    ?.default_mode;
  return VOICE_MODES.find((mode) => mode === saved) ?? 'device';
}

/** QUI-1466 · Voz de los equipos que no eligieron la suya. */
export interface VoiceSettings {
  default_mode?: VoiceMode;
}

/** QUI-1488 — qué pasa con la venta mientras la transferencia no aparece en el banco. */
export interface TransferVerificationSettings {
  /** `close`: se cobra y se verifica después. `wait`: la venta sigue pendiente hasta verificar. Ausente = `close`. */
  on_charge?: 'close' | 'wait';
  /** Minutos sin aviso del banco para alertar. Ausente = 10. */
  alert_minutes?: number;
}

/** QUI-1465 — la caja dice en voz alta cuando entra un pago. */
export interface PaymentVoiceSettings {
  /** Ausente = apagado. Cada equipo se puede callar aparte. */
  enabled?: boolean;
  /** Qué dice, cada opción suma a la anterior: valor, banco, mesa y cliente. Ausente = solo el valor. */
  detail?: 'amount' | 'bank' | 'table' | 'customer';
  announce_confirmed?: boolean;
  /** «Transferencia por verificar», al registrarla. Ausente = igual que los confirmados. */
  announce_unverified?: boolean;
  announce_repeated?: boolean;
  announce_review?: boolean;
}
