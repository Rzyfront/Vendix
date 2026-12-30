import { Injectable } from '@nestjs/common';
import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';

/**
 * DefaultPanelUIService
 *
 * Servicio centralizado que proporciona configuraciones por defecto
 * para el panel UI de usuarios.
 *
 * @remarks
 * Este servicio lee configuraciones desde un template UNIFICADO (user_settings_default)
 * en la tabla default_templates, permitiendo editar las configuraciones desde el SuperAdmin.
 *
 * Arquitectura:
 * - Template unificado: user_settings_default contiene panel_ui para TODOS los app_types
 * - Cache: 5 minutos TTL para mejorar rendimiento
 * - Fallback: Configuraciones hardcoded si DB falla
 *
 * Nota: El campo 'app' ya NO se incluye en el retorno porque ahora es un campo
 * directo en user_settings (app_type), no dentro de config.
 */
@Injectable()
export class DefaultPanelUIService {
  /**
   * Cache para almacenar la configuración completa del template unificado
   */
  private templateCache: {
    data: any;
    expiry: number;
  } | null = null;
  private readonly CACHE_TTL = 5 * 60 * 1000; // 5 minutos

  /**
   * Nombre del template unificado en la base de datos
   */
  private readonly UNIFIED_TEMPLATE_NAME = 'user_settings_default';

  /**
   * Configuraciones de panel UI por tipo de aplicación (FALLBACK).
   * Estas configuraciones se usan solo si la base de datos falla.
   *
   * **CONTRATO — fuente de defaults (NO whitelist):** este mapa siembra
   * los valores iniciales que `getUnifiedTemplate()` y el merge suave por
   * rol rellenan cuando faltan. `PanelUiKeysWhitelist`
   * (`apps/backend/src/common/utils/panel-ui.util.ts`) solo valida forma
   * (mapa anidado por `app_type` con hojas booleanas): cualquier `app_type`
   * y cualquier clave se acepta, así que una clave ausente aquí NUNCA
   * produce HTTP 400 (`SYS_VALIDATION_001`) en
   * `PATCH /store/users/management/:id/panel-ui`. Agregar aquí las claves
   * nuevas del catálogo del frontend (`APP_MODULES` en
   * `apps/frontend/src/app/shared/constants/app-modules.constant.ts` o
   * `store-module-catalog.constant.ts`) sigue siendo buena higiene para que
   * aparezcan por defecto, pero ya no es requisito para guardar.
   */
  private readonly PANEL_UI_FALLBACK: Record<string, Record<string, boolean>> =
    {
      ORG_ADMIN: {
        dashboard: true,
        stores: true,
        users: true,
        domains: true,
        audit: true,
        settings: true,
        settings_operations: true,
        settings_application: true,
        settings_payment_methods: true,
        settings_fiscal_scope: true,
        settings_fiscal_management: true,
        accounting: true,
        payroll: true,
        // D37: default_visible_for_privileged_users=true and
        // show_new_badge=yes. Received fiscal documents are a read surface
        // independent of emission enablement. Privileged users discover the
        // existing Facturación module by default; explicit per-user false
        // remains authoritative in mergePanelUIWithFallback.
        invoicing: true,
        fiscal_operations: true,
        fiscal_dashboard: true,
        fiscal_obligations: true,
        fiscal_declarations: true,
        fiscal_close: true,
        fiscal_audit: true,
        // @deprecated — fusionadas en fiscal_audit; se conservan porque
        // settings persistidos de usuarios pueden referenciarlas.
        fiscal_evidence: true,
        fiscal_history: true,
        fiscal_rules: true,
      },
      STORE_ADMIN: {
        dashboard: true,
        pos: true,
        products: true,
        products_list: true,
        products_categories: true,
        products_brands: true,
        products_option_groups: true,
        ecommerce: true,
        orders: true,
        orders_sales: true,
        orders_purchase_orders: true,
        orders_quotations: true,
        orders_scheduled: true,
        // QUI-1197 · Pagos. Plan decisions: `default_visible_for_privileged_users=true`
        // (owner/admin lo ven sin backfill; el permiso `store:payments:view`
        // sigue mandando), `show_new_badge=yes`.
        payments: true,
        // Contratos de obra (A.2, ADR-02, FB-02).
        // Plan decisions: `default_visible_for_privileged_users=true`
        // (owner/admin de una constructora ven "Contratos" en el proximo
        // login sin backfill), `show_new_badge=yes` (banner del dropdown +
        // Settings → "Módulos del Panel" lo muestran como nuevo hasta que
        // el usuario lo toque). El gating por industria vive en
        // `INDUSTRY_HIDDEN_MODULES` (todas menos `construction` lo ocultan);
        // esta key es el default, no la compuerta.
        orders_contracts: true,
        orders_layaway: true,
        orders_reservations: true,
        orders_service_stations: true,
        orders_dispatch_notes: true,
        orders_dispatch_routes: true,
        // Despacho (módulo padre agrupador) + Flota.
        // Plan decisions: `default_visible_for_privileged_users=true`
        // (owner/admin/super_admin ven el padre "Despacho" y el submódulo
        // "Flota" en el próximo login sin backfill), `show_new_badge=yes`
        // (el banner del dropdown de usuario y Settings → "Módulos del Panel"
        // los muestran como nuevos hasta que el usuario los active/toque).
        // `dispatch` es key de PADRE: MenuFilterService Case 2 oculta el padre
        // si su key no está en visibleModules, por eso debe ser `true` aquí.
        // Las keys hijas reubicadas (orders_dispatch_notes,
        // orders_dispatch_routes, settings_shipping) se conservan intactas.
        dispatch: true,
        dispatch_fleet: true,
        inventory: true,
        inventory_pop: true,
        inventory_adjustments: true,
        inventory_locations: true,
        inventory_suppliers: true,
        inventory_movements: true,
        inventory_transfers: true,
        inventory_serials: true,
        customers: true,
        customers_all: true,
        customers_reviews: true,
        customers_data_collection: true,
        // CRM Landing (QUI-719): incluido por defecto (decisión de plan:
        // default_visible_for_privileged_users=true, show_new_badge=yes)
        customers_crm: true,
        // CRM real (Bandeja, Pipeline, Tareas, Segmentos) — apps-module T0.
        // Antes iban en el sidebar con `alwaysVisible` y sin key; ahora tienen
        // key para poder ocultarse. Default `true`: nadie pierde la entrada.
        customers_inbox: true,
        customers_pipeline: true,
        customers_tasks: true,
        customers_segments: true,
        // Catálogo de apps (apps-module T6/T7). Solo aparece con
        // `store_settings.apps.enabled`; esta key permite ocultarlo por
        // usuario. Default `true`: con `false` el catálogo quedaría oculto para todos.
        apps: true,
        marketing: true,
        marketing_promotions: true,
        marketing_coupons: true,
        // QUI-1492. default_visible_for_privileged_users=true: aparece sola cuando
        // Vendix la ofrece a la tienda. show_new_badge=no (`UNANNOUNCED_PANEL_KEYS`):
        // mientras no se ofrezca, el aviso anunciaría un módulo que no se ve.
        marketing_loyalty: true,
        marketing_anuncios: true,
        marketing_email_templates: true,
        marketing_social_sales: true,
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
        expenses: true,
        // Restaurant Operations (Restaurant Suite — Fase I).
        // Phase I decisions: `default_visible_for_privileged_users=true`
        // (owner/admin see the parent + submodules on next login for any
        // restaurant industry store), `show_new_badge=yes` (user dropdown
        // banner + Settings → "Módulos del Panel" surface the keys as
        // new until the privileged user activates/toggles them).
        // Industry gating is enforced separately in
        // `INDUSTRY_HIDDEN_MODULES` (retail/manufacturing/service hide it
        // outright; `restaurant` keeps it visible).
        restaurant_ops: true,
        restaurant_ops_recipes: true,
        restaurant_ops_production: true,
        restaurant_ops_kds: true,
        restaurant_ops_tables: true,
        restaurant_ops_menus: true,
        // Manufactura (MVP). Visible solo para industria `manufacturing`
        // (gating en `INDUSTRY_HIDDEN_MODULES` del frontend).
        manufacturing: true,
        manufacturing_formulas: true,
        manufacturing_orders: true,
        manufacturing_settings: true,
        // Memberships (generalized membership core).
        // `default_visible_for_privileged_users=true` (owner/admin see the
        // parent + submodules on next login), `show_new_badge=yes` (user
        // dropdown banner + Settings → "Módulos del Panel" surface the keys
        // as new until the privileged user activates/toggles them).
        // Industry gating is enforced separately in `INDUSTRY_HIDDEN_MODULES`:
        // visible cuando la industria incluye `gym` o `service`; el resto de
        // industrias lo ocultan por defecto.
        memberships: true,
        memberships_plans: true,
        memberships_members: true,
        memberships_access: true,
        // Hotelería (Hospitality Suite, H0.1).
        // Plan decisions: `default_visible_for_privileged_users=true`
        // (owner/admin de un hotel ven "Hotelería" en el próximo login sin
        // backfill), `show_new_badge=yes` (banner del dropdown + Settings →
        // "Módulos del Panel" lo muestran como nuevo hasta que se toque).
        // El gating por industria vive en `INDUSTRY_HIDDEN_MODULES` (todas
        // menos `hospitality` lo ocultan); esta key es el default, no la
        // compuerta.
        hospitality: true,
        hospitality_rooms: true,
        hospitality_reservations: true,
        hospitality_rates: true,
        // Administración (flujos-documental S1): default visible; the gate is
        // the `administration` industry (MODULE_INDUSTRIES, always enforced).
        // P5.7: one key per sidebar child, default on for every role; the
        // role's permissions decide which children it actually sees.
        flows: true,
        flows_list: true,
        flows_inbox: true,
        flows_board: true,
        flows_insights: true,
        flows_templates: true,
        flows_records: true,
        flows_connectors: true,
        flows_integrations: true,
        flows_usage: true,
        flows_audit: true,
        flows_exports: true,
        flows_help: true,
        documents: true,
        documents_dossiers: true,
        documents_search: true,
        documents_folders: true,
        documents_expiring: true,
        documents_retention: true,
        documents_templates: true,
        reports: true,
        reports_dispatch: true,
        invoicing: true,
        invoicing_invoices: true,
        invoicing_resolutions: true,
        invoicing_dian_config: true,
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
        payroll: true,
        payroll_employees: true,
        payroll_runs: true,
        payroll_settlements: true,
        // Añadidas para cerrar una deriva real: existían en
        // `APP_MODULES.STORE_ADMIN` (el editor "Módulos del Panel" las
        // renderiza) pero no aquí, así que a los usuarios cuyo `panel_ui` se
        // creó antes nunca se les activaba por defecto y el submódulo quedaba
        // invisible sin causa consultable. El spec de deriva lo vigila ahora.
        payroll_novelties: true,
        payroll_pila: true,
        payroll_advances: true,
        payroll_settings: true,
        settings: true,
        settings_general: true,
        settings_payments: true,
        settings_price_tiers: true,
        settings_appearance: true,
        settings_security: true,
        settings_domains: true,
        settings_shipping: true,
        settings_legal_documents: true,
        settings_support: true,
        settings_users: true,
        settings_roles: true,
        settings_cash_registers: true,
        // `settings_print_formats`: módulo real del carril de impresión (cristian).
        // Se agrega al whitelist backend porque existía en `APP_MODULES.STORE_ADMIN`
        // del frontend (catalog + editor de panel_ui), pero NO aquí; eso hacía que
        // cualquier guardado de `panel_ui` de un usuario que tuviera ese árbol completo
        // disparara `SYS_VALIDATION_001` desde `PanelUiKeysWhitelist`.
        settings_print_formats: true,
        // QUI-1199: Configuración → Plantillas. Opt-out in the sidebar; each
        // tab keeps the verdict of the entry it replaced (D4).
        settings_templates: true,
        // Importador universal (T0.2): clave reservada sin entrada visible; el
        // menú, la ruta y su respaldo en el frontend llegan en la entrega O5 (u5-01).
        settings_imports: true,
        settings_fiscal_management: true,
        accounting_withholding_tax: true,
        accounting_exogenous: true,
        taxes_ica: true,
        // Impuestos (tax_categories). Decisiones de plan:
        // default_visible_for_privileged_users=true ("config fiscal esencial:
        // sin él los comercios no pueden marcar impuestos incluidos");
        // show_new_badge=yes ("descubribilidad: el módulo es nuevo y los
        // usuarios lo pidieron").
        taxes: true,
        fiscal_operations: true,
        fiscal_dashboard: true,
        fiscal_obligations: true,
        fiscal_declarations: true,
        fiscal_close: true,
        fiscal_audit: true,
        // @deprecated — fusionadas en fiscal_audit; se conservan porque
        // settings persistidos de usuarios pueden referenciarlas.
        fiscal_evidence: true,
        fiscal_history: true,
        fiscal_rules: true,
        help: true,
        help_support: true,
        help_center: true,
        help_videos: true,
        // PQRs (Peticiones, Quejas y Reclamos) — child of `help`.
        // Routed to /admin/pqrs. Follows the parent_child convention
        // already used by help_support and help_center so the user can
        // toggle PQRs independently from Soporte / Centro de Ayuda.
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
      VENDIX_LANDING: {},
    };

  constructor(private readonly prisma: GlobalPrismaService) {}

  /**
   * Deep-merges PANEL_UI_FALLBACK into a DB-loaded panel_ui object.
   *
   * For each app_type in PANEL_UI_FALLBACK:
   *   - Ensures the app_type exists in the result (defaults to {} if missing).
   *   - For each fallback key: if the DB value is `undefined`, takes the
   *     fallback value; otherwise respects the DB value (including `false`).
   *
   * This auto-fills missing keys without re-seeding the DB so that new modules
   * added to PANEL_UI_FALLBACK appear immediately for all users/tenants.
   */
  private mergePanelUIWithFallback(
    dbPanelUI: Record<string, Record<string, boolean>>,
  ): Record<string, Record<string, boolean>> {
    const merged: Record<string, Record<string, boolean>> = {
      ...(dbPanelUI || {}),
    };

    for (const appType of Object.keys(this.PANEL_UI_FALLBACK)) {
      const fallbackForApp = this.PANEL_UI_FALLBACK[appType] || {};
      const dbForApp = (dbPanelUI && dbPanelUI[appType]) || {};
      const mergedForApp: Record<string, boolean> = { ...dbForApp };

      for (const key of Object.keys(fallbackForApp)) {
        if (mergedForApp[key] === undefined) {
          mergedForApp[key] = fallbackForApp[key];
        }
      }

      merged[appType] = mergedForApp;
    }

    return merged;
  }

  /**
   * Obtiene el template unificado desde la base de datos (con cache).
   *
   * Auto-fills missing keys from PANEL_UI_FALLBACK so new modules appear
   * without re-seeding the BD. The DB value always wins when it is defined
   * (including explicit `false`); the fallback only provides values for
   * keys that are missing entirely.
   *
   * The merged result is what gets cached for {@link CACHE_TTL}.
   */
  private async getUnifiedTemplate(): Promise<{
    panel_ui: Record<string, Record<string, boolean>>;
    preferences: Record<string, any>;
  }> {
    // Check cache
    if (this.templateCache && Date.now() < this.templateCache.expiry) {
      return this.templateCache.data;
    }

    try {
      const template = await this.prisma.default_templates.findFirst({
        where: {
          template_name: this.UNIFIED_TEMPLATE_NAME,
          configuration_type: 'user_settings',
          is_active: true,
          is_system: true,
        },
      });

      const templateData = template?.template_data as any;
      if (templateData?.panel_ui) {
        // Merge BD template with fallback so newly-added keys in
        // PANEL_UI_FALLBACK appear automatically without re-seeding.
        const mergedPanelUI = this.mergePanelUIWithFallback(
          templateData.panel_ui,
        );

        const result = {
          panel_ui: mergedPanelUI,
          preferences: templateData.preferences || {
            language: 'es',
            theme: 'default',
          },
        };

        // Cache the merged result
        this.templateCache = {
          data: result,
          expiry: Date.now() + this.CACHE_TTL,
        };

        return result;
      }
    } catch (error: any) {
      // Silent fallback to hardcoded config
    }

    // Fallback to hardcoded configs (no DB template available)
    return {
      panel_ui: this.PANEL_UI_FALLBACK,
      preferences: {
        language: 'es',
        theme: 'default',
      },
    };
  }

  /**
   * Genera la configuración completa de usuario para un tipo de aplicación
   *
   * @param _app_type - Tipo de aplicación (ignorado, se retorna todo el panel_ui)
   * @returns Objeto con panel_ui completo para TODOS los app_types y preferencias
   *
   * @remarks
   * El parámetro app_type se mantiene por compatibilidad pero ya no se usa para filtrar.
   * Ahora siempre retornamos el panel_ui completo con todos los app_types.
   *
   * El campo 'app' ya NO se incluye porque ahora es un campo directo
   * en user_settings (app_type), no dentro de config.
   *
   * Formato de retorno:
   * {
   *   panel_ui: {
   *     ORG_ADMIN: { dashboard: true, ... },
   *     STORE_ADMIN: { ... },
   *     STORE_ECOMMERCE: { ... },
   *     VENDIX_LANDING: {}
   *   },
   *   preferences: {
   *     language: 'es',
   *     theme: 'default'
   *   }
   * }
   */
  async generatePanelUI(_app_type: string): Promise<{
    panel_ui: Record<string, Record<string, boolean>>;
    preferences?: Record<string, any>;
  }> {
    const template = await this.getUnifiedTemplate();

    return {
      panel_ui: template.panel_ui,
      preferences: template.preferences,
    };
  }

  /**
   * Genera la configuración de panel UI para múltiples tipos de aplicación
   *
   * @param _app_types - Array de tipos de aplicación (ignorado, se retorna todo)
   * @param _primary_app - App type principal (ignorado)
   * @returns Objeto con panel_ui completo y preferencias
   *
   * @remarks
   * Este método ahora es equivalente a generatePanelUI ya que siempre
   * retornamos el panel_ui completo con todos los app_types.
   */
  async generatePanelUIMulti(
    _app_types: string[],
    _primary_app?: string,
  ): Promise<{
    panel_ui: Record<string, Record<string, boolean>>;
    preferences?: Record<string, any>;
  }> {
    return this.generatePanelUI('');
  }

  /**
   * Invalida el cache de configuraciones
   *
   * @remarks
   * Este método debe llamarse cuando se actualiza el template en la base de datos
   * para asegurar que la próxima lectura obtenga la configuración actualizada.
   */
  invalidateCache(): void {
    this.templateCache = null;
  }

  /**
   * Verifica si un tipo de aplicación es válido
   *
   * @param app_type - Tipo de aplicación a verificar
   * @returns true si el tipo de aplicación existe en las configuraciones
   */
  isValidAppType(app_type: string): boolean {
    return app_type in this.PANEL_UI_FALLBACK;
  }

  /**
   * Obtiene todos los tipos de aplicación disponibles
   *
   * @returns Array con todos los tipos de aplicación soportados
   */
  getAvailableAppTypes(): string[] {
    return Object.keys(this.PANEL_UI_FALLBACK);
  }
}
