import { StoreSettings } from '../interfaces/store-settings.interface';
import { CURRENT_SCHEMA_VERSION } from '../migrations/settings-migrator.service';
import { createDefaultFiscalStatusBlock } from '@common/interfaces/fiscal-status.interface';
import { StoreIndustry } from '../../stores/dto/index';
import { KDS_DELIVERABLE_DEFAULTS } from '../../kitchen-fire/kds-deliverable-types';
import { VENDIX_BRAND_COLORS } from '@common/constants/vendix-brand-colors';

/**
 * Colores de fábrica anteriores a la paleta de Vex (ene-2027). Muchas tiendas los
 * guardaron sin haberlos elegido: siguen sin contar como marca propia.
 */
const PREVIOUS_FACTORY_BRANDING: Readonly<Record<string, string>> = {
  primary_color: '#7ED7A5',
  secondary_color: '#2F6F4E',
  accent_color: '#FFFFFF',
  background_color: '#F4F4F4',
  surface_color: '#FFFFFF',
  text_color: '#222222',
  text_secondary_color: '#666666',
  text_muted_color: '#999999',
};

/** ¿Ese color de marca es uno de fábrica (actual o anterior) y no uno elegido? */
export function isFactoryBrandingColor(key: string, value: string): boolean {
  const current = getDefaultStoreSettings().branding as unknown as Record<
    string,
    unknown
  >;
  const color = value.trim().toLowerCase();
  return [current[key], PREVIOUS_FACTORY_BRANDING[key]].some(
    (factory) => typeof factory === 'string' && factory.toLowerCase() === color,
  );
}

export function getDefaultStoreSettings(): StoreSettings {
  return {
    // Schema version stamp — used by SettingsMigratorService for lazy migrations.
    _schema_version: CURRENT_SCHEMA_VERSION,

    // ============================================================================
    // NUEVAS SECCIONES - Única fuente de verdad
    // ============================================================================

    // Branding completo (reemplaza domain.config.branding)
    branding: {
      name: 'Vendix',
      primary_color: VENDIX_BRAND_COLORS.primary,
      secondary_color: VENDIX_BRAND_COLORS.secondary,
      accent_color: VENDIX_BRAND_COLORS.accent,
      background_color: VENDIX_BRAND_COLORS.background,
      surface_color: VENDIX_BRAND_COLORS.surface,
      text_color: VENDIX_BRAND_COLORS.text,
      text_secondary_color: VENDIX_BRAND_COLORS.textSecondary,
      text_muted_color: VENDIX_BRAND_COLORS.textMuted,
      logo_url: undefined,
      favicon_url: undefined,
      custom_css: undefined,
    },

    // Fonts
    fonts: {
      primary: 'Inter, sans-serif',
      secondary: 'Inter, sans-serif',
      headings: 'Inter, sans-serif',
    },

    // Publication settings
    publication: {
      store_published: false,
      ecommerce_enabled: false,
      landing_enabled: true,
      maintenance_mode: false,
      maintenance_message: undefined,
      allow_public_access: false,
    },

    // Ecommerce storefront — solo defaults de los bloques checkout y orders.
    // Todo en `false` preserva el comportamiento actual (las lecturas usan
    // `!!` o comparan contra `false`). `require_payment_receipt` es opt-in:
    // ausente ⇒ comprobante opcional. `orders.hide_*` es opt-out: ausente
    // ⇒ sección visible (las lecturas comparan `!== true`).
    ecommerce: {
      enabled: false,
      checkout: {
        require_registration: false,
        // Opt-in: lets a visitor book (and pay) a service without logging in.
        // Absent => off (read with `=== true`).
        allow_guest_booking: false,
        guest_email_required: false,
        create_account_after_order: false,
        terms_required: false,
        guest_newsletter_opt_in: false,
        require_payment_receipt: false,
        // QUI-1227: impuestos del detalle del carrito, ocultos por defecto.
        show_tax_breakdown: false,
      },
      orders: {
        hide_tracking_progress: false,
        hide_prep_eta: false,
      },
    },

    // ============================================================================
    // SECCIONES EXISTENTES
    // ============================================================================

    general: {
      timezone: 'America/Bogota',
      currency: 'COP',
      language: 'es',
      tax_included: false,
      industries: [StoreIndustry.RETAIL],
    },
    // Phase 1 of the appointment redesign: offer_home_service + the
    // technician's shop address. Captured in Configuración → General →
    // Servicios and consumed by the ecommerce booking flow.
    services: {
      offer_home_service: true,
      local_address: {
        address_line1: '',
        address_line2: '',
        city: '',
        state_province: '',
        country_code: 'CO',
        postal_code: '',
      },
    },
    inventory: {
      low_stock_threshold: 10,
      out_of_stock_action: 'hide',
      track_inventory: true,
      allow_negative_stock: false,
      costing_method: 'cpp',
      // POS limited to the store's main location by default; override to
      // `all_locations` to allow POS sales to consume from any active location.
      pos_stock_scope: 'main_location',
      // Low-stock alerts evaluate the main location only by default; override
      // to `all_locations` to aggregate stock across the entire store.
      low_stock_alerts_scope: 'main_location',
      // docs/plans/no-overselling-stock-guard-plan.md (step 9, 2026-09-26) —
      // default true so no store's kitchen changes behavior on deploy: Pollo
      // Arabe (store 105) cooks today with 18 of 24 tracked ingredients at 0.
      // Missing/null must resolve to `true` (see mergeStoreSettingsWithDefaults
      // and StockValidatorService.resolveInventoryPolicy) — never `?? false`.
      allow_ingredient_overuse: true,
      // QUI-1224 (35A) — el punto de compra arranca en tabla en todas las
      // tiendas; `graphic` es la vista con tarjetas de siempre.
      purchase_layout_mode: 'table',
    },
    checkout: {
      require_customer_data: true,
      allow_guest_checkout: false,
      allow_partial_payments: false,
      require_payment_confirmation: true,
    },
    notifications: {
      email_enabled: true,
      sms_enabled: false,
      low_stock_alerts: true,
      new_order_alerts: true,
      low_stock_alerts_email: null,
      new_order_alerts_email: null,
      low_stock_alerts_phone: null,
      new_order_alerts_phone: null,
      sound_id: null,
      sound_volume: 70,
      sound_muted: false,
      // Anticipación del aviso de vencimiento de cuotas de CxP, en días. El
      // cron `ApDueNotificationsJob` la lee por tienda; 0 desactiva el aviso
      // anticipado (la vencida se sigue emitiendo).
      ap_due_soon_days: 1,
      // Días antes del vencimiento de una membresía en que llega "Membresía
      // por vencer". 3 era la ventana fija antes de QUI-1196; la lee
      // `MembershipExpiryNotifierJob` por tienda.
      membership_expiring_days: 3,
      // Tareas CRM: minutos antes del vencimiento en que llega "Tarea por
      // vencer" (D2: 60) y hora local de la tienda del resumen diario por
      // correo. Los lee `ReminderScheduler`; fuera de rango cae al default.
      task_due_soon_minutes: 60,
      daily_digest_hour: 7,
    },
    pos: {
      allow_anonymous_sales: true,
      anonymous_sales_as_default: true,
      // QUI-737 (B.4) — alias de venta rápida, opt-in (default false). El par
      // `alias_sales_as_default` queda false por defecto y la regla cruzada del
      // DTO garantiza que nunca se guarde true con allow_alias_sales=false.
      allow_alias_sales: false,
      alias_sales_as_default: false,
      // QUI-1284 — código de vendedor en el cobro, apagado por defecto.
      seller_code_enabled: false,
      seller_code_required: false,
      business_hours: getDefaultBusinessHours(),
      schedule_mode: 'continuous',
      enable_schedule_validation: false,
      offline_mode_enabled: false,
      // pos-venta-completada R5: legado en web (la autoridad es el flag del
      // formato de impresión), pero la app móvil aún lo lee para auto-imprimir.
      // Apagado por defecto, como el ticket POS.
      auto_print_receipt: false,
      allow_price_edit: true,
      allow_discount: true,
      max_discount_percentage: 15,
      allow_refund_without_approval: false,
      scale: {
        enabled: false,
        allow_manual_weight_entry: true,
        default_weight_unit: 'kg',
        device: {
          baud_rate: 9600,
          data_bits: 8,
          stop_bits: 1,
          parity: 'none',
          protocol: 'generic',
        },
      },
      cash_register: {
        enabled: false,
        require_session_for_sales: false,
        allow_multiple_sessions_per_user: false,
        auto_create_default_register: true,
        require_closing_count: true,
        track_non_cash_payments: true,
        blind_close: false,
        include_products_in_close: false,
        reversals_detail_in_close: true,
      },
      // `enabled` se OMITE a propósito: sin valor la tienda resuelve por
      // industria (restaurante=true, resto=false). Un `enabled` aquí lo
      // estamparía en toda fila al hacer merge y anularía ese fallback.
      tips: {
        suggested_enabled: false,
        suggested_type: 'percentage',
        suggested_value: 10,
      },
      barcode_scanner: {
        enabled: false,
        variable_barcodes: { enabled: false, formats: [] },
      },
      customer_queue: {
        enabled: false,
        queue_expiry_hours: 12,
        max_queue_size: 0,
        require_email: false,
      },
      default_payment_form: 'contado',
      // Existing stores that never saved this key keep the touch keypad (as
      // before #1794). New stores created from the organization panel save
      // `false` explicitly, so they start without it.
      show_onscreen_keypad: true,
      // QUI-1224 — el POS conserva la vista gráfica salvo que la tienda elija
      // la vista en tabla.
      layout_mode: 'graphic',
    },
    receipts: {
      print_receipt: true,
      email_receipt: false,
      receipt_header: '',
      receipt_footer: '¡Gracias por su compra!',
      // `auto_issue_invoice` / `send_invoice_email` / `deliver_printed` fueron
      // retirados (v3->v4): eran un interruptor MUDO — ningún lector los
      // consultaba, sólo vivían en DTO/defaults/interfaz y en un formulario de
      // UI ya retirado. El control real de emisión automática vive en
      // `invoicing.{pos,ecommerce}.auto_emit`.
      invoice_copies: 1,
      print_pos_ticket: false,
      // 80 mm roll, matching `PRINT_DEFAULTS.invoice`. This is a deliberate
      // change of behaviour, not a mirror of the old value: the previous seed
      // was `letter`, it IS read (`invoice-pdf.service.ts:resolveInvoiceFormat`),
      // and the resolution cascade consults this legacy mirror BEFORE
      // `PRINT_DEFAULTS` — so leaving it at `letter` would have pinned every
      // store to letter and made the new default unreachable.
      invoice_format: 'thermal_80' as const,
      // 80 mm mirrors the previous hardcoded POS ticket width.
      pos_ticket_format: 'thermal_80' as const,
      pos_ticket_copies: 1,
      // ADR-7 / CP-DTLP-20260827 — Tiquete de despacho (dispatch_ticket).
      // Flat bajo `receipts` raíz (no en `printing.dispatch_ticket`) para que
      // `KNOWN_SECTIONS` no lo drope silenciosamente. Defaults opt-in para el
      // POS auto: enabled sí para que la tienda nueva pueda imprimirlo manual,
      // pero auto_with_pos=false para que el POS no encadene por sorpresa.
      print_dispatch_ticket_enabled: true,
      print_dispatch_ticket_auto_with_pos: false,
      print_dispatch_ticket_auto_on_postventa: false,
      // Decisión del usuario 2026-08-31: opt-in. El admin que quiera que el
      // tiquete de despacho funcione como tiquete de reclamo en mostrador
      // (direct_delivery) y para llevar (pickup) lo prende; por defecto
      // el comportamiento sigue siendo el de ADR-6.
      print_dispatch_ticket_on_counter: false,
    },

    // Panel UI - Control de módulos disponibles a nivel de tienda
    // Todos los módulos habilitados por defecto
    panel_ui: {
      STORE_ADMIN: {
        // Módulos principales
        dashboard: true,
        pos: true,
        products: true,
        ecommerce: true,

        // Órdenes
        orders: true,
        orders_sales: true,
        orders_purchase_orders: true,
        orders_quotations: true,
        payments: true,
        orders_layaway: true,
        orders_reservations: true,
        orders_service_stations: true,
        orders_dispatch_notes: true,
        orders_dispatch_routes: true,

        // Despacho (vehículos / flota)
        dispatch_fleet: true,

        // Inventario
        inventory: true,
        inventory_pop: true,
        inventory_adjustments: true,
        inventory_locations: true,
        inventory_suppliers: true,
        inventory_movements: true,

        // Clientes
        customers: true,
        customers_all: true,
        customers_reviews: true,
        customers_data_collection: true,

        // Marketing
        marketing: true,
        marketing_promotions: true,
        marketing_coupons: true,
        marketing_loyalty: true,
        marketing_anuncios: true,
        marketing_email_templates: true,
        marketing_social_sales: true,

        // Analíticas
        analytics: true,
        analytics_sales: true,
        analytics_purchases: true,
        analytics_reviews: true,
        analytics_overview: true,
        analytics_inventory: true,
        analytics_products: true,
        analytics_customers: true,
        analytics_financial: true,
        analytics_dispatch: true,

        // Reportes
        reports: true,
        reports_dispatch: true,

        // Gastos
        expenses: true,

        // Facturación
        invoicing: true,
        invoicing_invoices: true,
        invoicing_resolutions: true,
        invoicing_dian_config: true,

        // Contabilidad
        accounting: true,
        accounting_journal_entries: true,
        accounting_fiscal_periods: true,
        accounting_chart_of_accounts: true,
        accounting_account_mappings: true,
        accounting_flows_dashboard: true,
        cartera_dashboard: true,
        cartera_receivables: true,
        cartera_payables: true,
        cartera_aging: true,
        accounting_withholding_tax: true,
        accounting_exogenous: true,
        taxes_ica: true,

        // Nómina
        payroll: true,
        payroll_employees: true,
        payroll_runs: true,
        payroll_settlements: true,
        payroll_advances: true,
        payroll_settings: true,

        // Configuración
        settings: true,
        settings_general: true,
        settings_payments: true,
        settings_price_tiers: true,
        settings_appearance: true,
        settings_security: true,
        settings_domains: true,
        settings_shipping: true,
        settings_legal_documents: true,
        settings_users: true,
        settings_roles: true,
        settings_cash_registers: true,
        settings_imports: true,
        settings_fiscal_management: true,

        // Ayuda
        help: true,
        help_support: true,
        help_center: true,
        help_videos: true,
        // PQRs (Peticiones, Quejas y Reclamos) — child of `help`.
        // Keep in sync with PANEL_UI_FALLBACK.STORE_ADMIN.help_pqrs
        // and the seed user_settings_default.template_data.
        help_pqrs: true,
      },
      STORE_ECOMMERCE: {
        profile: true,
        history: true,
        dashboard: true,
        favorites: true,
        orders: true,
        settings: true,
      },
    },

    // Accounting flows — controls which flows generate auto-entries
    accounting_flows: {
      invoicing: true,
      payments: true,
      expenses: true,
      payroll: true,
      credit_sales: true,
      inventory: true,
      returns: true,
      purchases: true,
      layaway: true,
      fixed_assets: true,
      withholding: true,
      settlements: true,
      wallet: true,
      cash_register: true,
      stock_transfers: true,
      commissions: true,
      ar_ap: true,
      installments: true,
    },

    // Module flows — master toggles for entire modules (disabled by default for new stores)
    module_flows: {
      accounting: {
        enabled: false,
        invoicing: true,
        payments: true,
        expenses: true,
        payroll: true,
        credit_sales: true,
        inventory: true,
        returns: true,
        purchases: true,
        layaway: true,
        fixed_assets: true,
        withholding: true,
        settlements: true,
        wallet: true,
        cash_register: true,
        stock_transfers: true,
        commissions: true,
        ar_ap: true,
        installments: true,
      },
      payroll: {
        enabled: false,
      },
      invoicing: {
        enabled: false,
      },
    },

    fiscal_status: createDefaultFiscalStatusBlock(),

    // Fiscal data - legal/tax identity (empty defaults; populated by wizard)
    fiscal_data: {},

    // Reservations - Booking reminders and confirmation
    reservations: {
      reminders: [
        { time_before: '24h', channels: ['email', 'push'], enabled: true },
        { time_before: '1h', channels: ['push'], enabled: true },
      ],
      confirmation: {
        enabled: false,
        send_at: '48h',
        channels: ['email', 'push'],
        auto_cancel_if_unconfirmed: false,
        cancel_after: '12h',
      },
      // Appointment redesign phase 2: whether customers can reschedule
      // directly. Default true preserves the legacy 1-click reschedule UX;
      // stores that need approval-first flip it to false (which routes the
      // request through `booking_reschedule_requests` instead of mutating
      // `bookings` immediately).
      allow_direct_reschedule: true,
      // CP-POS-SVC-PERF-001 / Annotation-4: whether the POS cashier
      // can persist a `bookings` row for a service line on a draft
      // order (Guardar) or whether scheduling only becomes legal
      // after payment clears (Cobrar). Default true preserves the
      // pre-toggle UX where Guardar also schedules. Stores that want
      // payment guaranteed before any technician's calendar is locked
      // flip it to false.
      allow_bookings_without_payment: true,
    },

    // Availability - Generic-slot fallback. Mon-Fri matches the historic
    // hardcoded skip-weekend behavior in `AvailabilityService.generateGenericSlots`;
    // stores that open on weekends override via this setting.
    availability: {
      working_days: [1, 2, 3, 4, 5],
    },

    // Operations - Preparation and delivery defaults
    operations: {
      default_preparation_time_minutes: 15,
      ticket_closing_hour: 3,
    },

    // Dispatch - DSD route behavior. `on_close` preserves the legacy flow where
    // the linked COD order only advances to delivered/finished when the route
    // is closed. Set to `live` to reflect delivery in real time on each settle.
    dispatch: {
      order_state_update_mode: 'on_close',
      // Plan Despacho Economía — FASE 2 paso 9. Defaults globales; los métodos
      // de envío pueden sobreescribir en su política tipada.
      default_payment_timing: 'on_delivery',
      default_settlement_type: 'none',
      default_cost_settlement_timing: 'immediate_on_close',
      requires_dispatch_address: true,
      // QUI-844 — métodos ofrecidos en el selector de despacho. Opt-out: la
      // tienda apaga los que no usa; el merge con defaults cubre tiendas
      // existentes sin estos keys.
      enable_dispatch_with_remision: true,
      enable_dispatch_direct_delivery: true,
      enable_dispatch_to_pool: true,
    },

    // Hotelería (H0.5) - check-in/check-out hours a hotel can change, and its
    // RNT number (empty until the owner fills it).
    hospitality: {
      check_in_time: '15:00',
      check_out_time: '12:00',
      no_show_time: '06:00',
      // H3.4 - night audit: from this time the nights that already passed
      // (the business day before) are charged to each in-house folio.
      night_audit_time: '02:00',
      rnt_number: '',
      // H4.3 - every March, remind to renew the RNT before March 31.
      rnt_renewal_reminder: true,
      // H4.1 - report each check-in and check-out to the MinCIT TRA (informative,
      // never blocks the desk; off = nothing is recorded).
      tra_enabled: true,
      // H4.2 - list each entry and exit of a foreign guest for the SIRE
      // (assisted, never blocks the desk; off = nothing is recorded) and the
      // hours after which a pending one is shown in red (no verified deadline).
      sire_enabled: true,
      sire_overdue_hours: 24,
      // H4.4 - Fontur contribution rate (per mil) of the quarterly estimate.
      fontur_rate_per_mil: 2.5,
      // H1.6 - overbooking a new room type starts with (0 = never oversell).
      default_overbooking_allowance: 0,
      // H3.6 - folio origin of a POS or table room charge.
      room_charge_origin: 'Restaurante',
      // H3.7 / D11 - the folio invoice waits for a review by a user holding
      // store:lodging:folio:verify. Off: the desk invoices without it.
      folio_invoice_verification: true,
      // H6.6 - minutes a web booking holds its rooms waiting for the payment.
      booking_hold_minutes: 15,
      // QUI-1063c - minutes to resend a receipt rejected after the hold expired.
      payment_resubmit_minutes: 120,
      // H6.2 - minutes between two automatic syncs of an imported iCal calendar.
      ical_import_interval_minutes: 15,
      // H8.2 - automatic guest emails: confirmation, a reminder with the online
      // check-in link this many hours before arrival, and a thank-you after
      // check-out.
      guest_email_confirmation: true,
      guest_email_pre_arrival: true,
      guest_email_pre_arrival_hours: 48,
      guest_email_post_stay: true,
      // H8.5 - the thank-you asks the guest for a private rating of the stay.
      guest_email_post_stay_review: true,
    },

    // Restaurant - restaurant suite behavior toggles. Table checkout is
    // opt-in (false by default) so existing stores keep paying via POS.
    // QR scan defaults to `menu_only` (show menu, no table state change)
    // and `qr_auto_fire` off so staff explicitly fires items to kitchen.
    restaurant: {
      enable_table_checkout: false,
      qr_scan_behavior: 'menu_only',
      qr_auto_fire: false,
      tables_auto_fire_on_add: false,
      kitchen_mode: 'virtual',
      // QUI-1301 — solo aplica en cocina híbrida: nada se imprime solo y
      // todas las estaciones imprimen cuando se pide.
      hybrid_printing: { print_trigger: 'manual', screen_only_kds_ids: [] },
      // QUI-1484 — apagado: se envía a cocina y se imprime como hoy.
      kitchen_auto_fire: { enabled: false },
      kds_voice_enabled: false,
      // QUI-1457 — encendido: «Iniciar» y «Listo» abren la ventana de confirmación.
      kds_confirm_status_change: true,
      // QUI-1505 — cocina entrega todo menos lo de mesa, como siempre.
      kds_deliverable_types: { ...KDS_DELIVERABLE_DEFAULTS },
      kds_delivery_mode: 'off',
      // QUI-1518 — apagado: la comanda de papel solo lista platos.
      paper_delivery_mode: 'off',
      // QUI-1313 — apagado: cerrar/liberar una mesa con saldo sigue como hoy.
      block_close_without_payment: false,
      // QUI-1321 — apagado: el modal de agregar productos a la mesa sigue
      // listando y buscando productos como hoy (sin vista de categorías).
      table_search_by_categories: false,
      // QUI-1458 — apagado: cada línea se entrega a mano, como hoy.
      auto_delivery: false,
    },

    // Pedidos programados - apagado por defecto: ninguna tienda cambia hasta
    // activarlo. Cupo contado en pedidos.
    scheduled_orders: {
      enabled: false,
      weekly_schedule: [1, 2, 3, 4, 5, 6].map((day_of_week) => ({
        day_of_week,
        start_time: '08:00',
        end_time: '18:00',
      })),
      slot_duration_minutes: 120,
      slot_capacity: 3,
      day_capacity: null,
      min_lead_time_hours: 24,
      max_days_ahead: 30,
      reminders: [
        { minutes_before: 1440, enabled: true, notify_staff: true, notify_customer: true },
        { minutes_before: 120, enabled: true, notify_staff: true, notify_customer: false },
      ],
      cancellation_policy: {
        mode: 'refund_all',
        percent: null,
        fixed_amount: null,
        tax_category_id: null,
        refund_destination: 'original_payment',
        retain_within_hours: null,
        show_on_ticket: false,
        show_online: false,
        customer_notice: null,
      },
    },

    // Adiciones de producto - apagadas por defecto. `allow_online` (QUI-1005)
    // nace encendido: activar adiciones las ofrece también en la tienda en línea.
    product_options: {
      enabled: false,
      allow_online: true,
    },

    // Bandeja (QUI-1198 P6): las respuestas de correo siguen llegando al correo
    // de la tienda hasta que ella active la recepción en la Bandeja.
    crm: {
      email_replies_to_inbox: false,
    },

    // Recordatorios de cuotas a crédito - apagados por defecto. Al activarlos
    // el formulario siembra estas mismas reglas.
    credit_reminders: {
      enabled: false,
      reminders: [
        { days_before: 3, enabled: true, notify_staff: true, notify_customer: true },
        { days_before: 0, enabled: true, notify_staff: true, notify_customer: false },
      ],
    },

    // Membership - gym/membership suite behavior toggles. Ambient access
    // validation is opt-in (false by default) and only surfaced for `gym`.
    // Capacity (aforo) control and its auto-leveling are also opt-in.
    membership: {
      ambient_access_enabled: false,
      qr_kiosk_mode: false,
      qr_scanner_default_mode: 'fullscreen',
      capacity_control_enabled: false,
      max_capacity: 0,
      turnstile_mode: false,
      auto_leveling_enabled: false,
      auto_leveling_interval_hours: 2,
      // Re-entry detection: warn by default (grant but flag repeated access
      // within the window without re-counting aforo/quota). Window in hours.
      re_entry_mode: 'warn',
      re_entry_window_hours: 2,
      // Default reader mode = Tipo A (id_wrapper). Reader emits an opaque ID
      // directly; Vendix stores credentials as `external_ref` and never sees
      // the biometric template. The `template_sdk` (Tipo B) flow is planned
      // in anotación 3c of the membership-access plan and is NOT yet wired
      // to any endpoint — see settings plan for the documented design.
      fingerprint_device: {
        reader_type: 'id_wrapper',
      },
    },

    // Vexi — off by default, and this line is what actually decides it.
    //
    // Vexi writes into the commerce's own data with the operator's permissions, so
    // turning it on is a decision an owner takes for their store, never a default
    // they inherit. The guard and the dock both refuse anything that is not an
    // explicit `true`, and this default is the third leg of that: the defaults are
    // the BASE of `mergeStoreSettingsWithDefaults`, so `true` here would hand
    // `vexi.enabled: true` to every store that never persisted the block — and
    // `updateSettings` writes the merged object back, so saving an unrelated
    // section (receipts, POS) would stamp it into the row permanently.
    vexi: {
      enabled: false,
      // Sin `voice_engine` (T16/N5): el motor de voz ya no es ajuste de la
      // tienda; lo define superadmin y la voz es solo por API.
    },

    // Vex — off by default, same three-legged contract as `vexi` above: the
    // guards refuse anything but an explicit `true`, and this default is the
    // base of `mergeStoreSettingsWithDefaults`, so `true` here would hand Vex
    // to every store that never persisted the block — and `updateSettings`
    // would stamp it into the row on the next unrelated save. Vex and Vexi
    // are independent: enabling one never enables the other.
    // `floating_avatar` (agentes-admin S3): the admin avatar that only links to
    // /admin/vex. Off by default, like the agent itself.
    vex: {
      enabled: false,
      floating_avatar: false,
    },

    // Vexi público (F2) — the customer-facing chat on the store's public apps.
    // Independent from `vexi.enabled` (the retired admin dock): reusing that key
    // would publish Vexi on every store that has the dock on today. Off by
    // default for new and existing stores; only an explicit `true` turns it on.
    vexi_public: {
      enabled: false,
    },

    // Voz (QUI-1466): la del dispositivo, gratis. Las que gastan saldo de IA
    // solo suenan si alguien las activa.
    voice: {
      default_mode: 'device',
    },

    // Módulo Apps (apps-module D3/T8; apps-vistas-f1 S1) — estándar, encendido
    // por defecto. El interruptor se conserva: con `false` el menú lateral queda
    // exactamente como antes del módulo (garantía de rollback).
    apps: {
      enabled: true,
    },

    // Promotions - Evaluation strategy (winner_takes_all vs stacking_groups) & UI
    promotions: {
      evaluation_strategy: 'winner_takes_all',
      max_combined_discount_percentage: 50,
      allow_order_promo_stacking: true,
      exclude_tier_priced_lines: false,
      enable_high_conversion_ui: true,
    },

    // Legacy: Mantener por compatibilidad (redundante con branding)
    app: {
      name: 'Vendix',
      primary_color: VENDIX_BRAND_COLORS.primary,
      secondary_color: VENDIX_BRAND_COLORS.secondary,
      accent_color: VENDIX_BRAND_COLORS.accent,
      theme: 'default',
    },
  };
}

export function getPersistableDefaultStoreSettings(): StoreSettings {
  const { app: _legacyApp, ...settings } = getDefaultStoreSettings();
  return settings as StoreSettings;
}

export function mergeStoreSettingsWithDefaults(raw: unknown): StoreSettings {
  const source = isPlainObject(raw) ? { ...raw } : {};
  delete source.app;
  // QUI-1544 — `reservations.check_in` was a switch nothing ever read. Stores
  // that saved it must not show it: Vex took it for what blocked the check-in.
  if (isPlainObject(source.reservations)) {
    const { check_in: _unused, ...reservations } = source.reservations;
    source.reservations = reservations;
  }

  return deepMergeSettings(
    getPersistableDefaultStoreSettings() as unknown as SettingsRecord,
    source,
  ) as unknown as StoreSettings;
}

/** Key by key: what `overrides` does not name (or names `undefined`) stays. */
export function deepMergeSettings(
  defaults: SettingsRecord,
  overrides: SettingsRecord,
): SettingsRecord {
  const merged: SettingsRecord = { ...defaults };

  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) continue;

    const defaultValue = merged[key];
    if (isPlainObject(defaultValue) && isPlainObject(value)) {
      merged[key] = deepMergeSettings(defaultValue, value);
    } else if (isPlainObject(defaultValue) && !isPlainObject(value)) {
      merged[key] = defaultValue;
    } else {
      merged[key] = value;
    }
  }

  return merged;
}

function isPlainObject(value: unknown): value is SettingsRecord {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Date)
  );
}

export type SettingsRecord = Record<string, unknown>;

function getDefaultBusinessHours(): Record<
  string,
  { open: string; close: string }
> {
  return {
    monday: { open: '09:00', close: '19:00' },
    tuesday: { open: '09:00', close: '19:00' },
    wednesday: { open: '09:00', close: '19:00' },
    thursday: { open: '09:00', close: '19:00' },
    friday: { open: '09:00', close: '20:00' },
    saturday: { open: '10:00', close: '18:00' },
    sunday: { open: '11:00', close: '16:00' },
  };
}
