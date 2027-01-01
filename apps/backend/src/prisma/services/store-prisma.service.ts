import {
  storeVisibilityWhere,
  type StoreVisibilityModel,
} from '../../common/helpers/store-visibility.helper';
import {
  Injectable,
  UnauthorizedException,
  ForbiddenException,
} from '@nestjs/common';
import { BasePrismaService } from '../base/base-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';

@Injectable()
export class StorePrismaService extends BasePrismaService {
  private readonly store_scoped_models = [
    'order_return_decisions',
    // Operational store ownership is independent of fiscal entity scope.
    'document_reception_email_inboxes',
    'document_reception_email_messages',
    'store_users',
    'store_settings',
    'inventory_locations',
    'categories',
    'tax_categories',
    'products',
    // E.4 (F-069) — telemetría CTR append-only: `store_id` propio NOT NULL.
    'pos_search_selections',
    'tax_rates',
    'orders',
    'order_financial_splits',
    'order_financial_accounts',
    'order_financial_lines',
    'order_financial_line_taxes',
    // Plan order-truth-and-invoice-tz, paso 4: historial veraz de orden.
    // store_id propio y NO nullable — igual que `orders`, scoping directo.
    'order_events',

    'store_payment_methods',
    'addresses',
    'domain_settings',
    'domain_roots',
    'shipping_zones',
    'shipping_methods',
    'expenses',
    'notifications',
    'notification_subscriptions',
    'push_subscriptions',
    // Recordatorios y notificaciones (plan §3.1): `store_id` propio NOT NULL.
    'notification_deliveries',
    'scheduled_reminders',
    'invoices',
    // QUI — perfiles de facturación. `store_id` propio y NO nullable: el
    // invariante «un solo predeterminado por (store_id, operation_type)» se
    // apoya en un índice único PARCIAL, y en Postgres dos NULL son distintos.
    // Su tabla de versiones NO va acá —no tiene `store_id`—: se scopea
    // relacionalmente a través del perfil, más abajo.
    'invoice_profiles',
    // dian_configurations is intentionally NOT here. Since
    // organizations.fiscal_scope can be ORGANIZATION (store_id IS NULL on the
    // row) or STORE (store_id NOT NULL), we apply a relational OR-scope below
    // so store callers can see both the store-scoped config and the
    // organization-scoped config that applies to their store. It IS listed in
    // `all_scoped_models` — the relational entry alone does nothing unless the
    // model is registered there.
    'promotions',
    'coupons',
    'marketing_ad_creatives',
    'quotations',
    // QUI-1004 — registro de cargas masivas: `store_id` propio y NO nullable.
    // La tienda sale SIEMPRE del contexto (create la inyecta, where la filtra).
    'bulk_upload_logs',
    // Importador universal v2 (ODD importador-universal §4.2 regla 1, u1-01):
    // las nueve tablas llevan `store_id` y `organization_id` propios NOT NULL.
    // Las hijas del run además están atadas a su tienda por la FK compuesta
    // (run_id, store_id) y, entre ellas, a su run por (x_id, run_id).
    'import_runs',
    'import_sources',
    'import_tables',
    'import_decisions',
    'import_staging_rows',
    'import_run_items',
    'import_run_effects',
    'import_reverts',
    'import_mapping_cache',
    // Resultado por fila (§18.1, u6-21): misma regla que las demás hijas del run.
    'import_row_outcomes',
    // Archivo histórico (§18.2, u6-02): la entrada además está atada a la tienda
    // de su archivo por la FK compuesta (archive_id, store_id).
    'import_archives',
    'import_archive_entries',
    'import_archive_attachments',
    // Migración que agrupa importaciones y sus totales de origen (u6-13).
    'import_migrations',
    // B.1 — perfiles de cotización. `store_id` propio y NO nullable: el
    // invariante «un solo predeterminado por store» se apoya en el índice
    // único PARCIAL `quotation_profiles_store_default_uq`. Su tabla de
    // versiones NO va acá —no tiene `store_id`—: se scopea relacionalmente
    // a través del perfil, más abajo (igual que `invoice_profile_versions`).
    'quotation_profiles',
    // C.1 — ficha del contrato (DB-04). `store_id` propio y NO nullable:
    // scoping directo por tienda. `quotation_id` UNIQUE es la llave de
    // idempotencia (un contrato por cotización).
    'contracts',
    'cash_registers',
    'cash_register_sessions',
    'cash_register_movements',
    // QUI-651 — estaciones de preparacion. Ambos tienen `store_id` propio, asi
    // que el auto-scope por tienda aplica igual que en cash_registers.
    'kds',
    'kds_sessions',
    // Sesión de producción del día: `store_id` propio, auto-scope por tienda.
    'production_sessions',
    'layaway_plans',
    'exogenous_reports',
    'bookings',
    'service_stations',
    'service_station_type_rules',
    'service_station_services',
    'service_station_providers',
    'service_station_schedules',
    'service_station_exceptions',
    'service_allocations',
    'service_sessions',
    'service_contact_attempts',
    'service_session_email_deliveries',
    'service_proposal_decisions',
    'service_change_proposals',
    'service_budgets',
    // Estaciones fase 2: anticipo consumible y solicitudes de pago
    'service_deposits',
    'payment_requests',
    // Estaciones fase 3: tarifas por franja y reservas recurrentes
    'service_station_rate_windows',
    'booking_series',
    // QUI-1060 modo Plan: salidas y tramos de precio llevan `store_id` propio.
    'service_plan_departures',
    'service_plan_pax_prices',
    'service_plan_activities',
    // QUI-1060 F3: enlace reserva × actividad → tarea CRM.
    'service_plan_booking_tasks',
    'service_progress_events',
    'service_session_tokens',
    'service_subjects',
    'service_reminder_logs',
    // Tiene columna `store_id` propia. Sin este registro el getter
    // `booking_reschedule_requests` devolvía un delegate SIN scoping, y
    // `cancelRescheduleRequest` hacía `update({ where: { id } })` antes de
    // cualquier `findOne` scopeado: un admin de la tienda A podía cancelar
    // la solicitud pendiente de la tienda B.
    'booking_reschedule_requests',
    'service_providers',
    'reviews',
    'order_reviews',
    'ai_conversations',
    // Vexi público F2: both tables carry their own `store_id`.
    'vexi_public_sessions',
    'vexi_public_messages',
    'ai_embeddings',
    // Ambas tienen `store_id` propio. Sin registro, el getter devolvería un
    // delegate SIN scoping y un adjunto o una tarea de otra tienda serían
    // legibles por id — justo el dato que dice qué documento originó qué
    // registro.
    'ai_attachments',
    'ai_agent_tasks',
    'ai_agent_objectives',
    'ai_agent_recipes',
    'ai_agent_recipe_events',
    'ai_agent_tool_results',
    'ai_agent_effects',
    'ai_agent_write_batches',
    // Explicit store ownership excludes system-only (NULL tenant) trace spans.
    'ai_agent_trace_spans',
    // Bloques UI de Vex. `store_id` propio y NO nullable: scoping directo por
    // tienda, igual que `ai_attachments`. Sin este registro el getter
    // devolvería un delegate SIN scoping y un bloque sería legible por id
    // desde otra tienda.
    'ai_ui_blocks',
    // Constancia de borrado de conversaciones: `store_id` propio, sin contenido.
    'ai_conversation_purges',
    // F4 T31: memoria de la tienda de Vex. `store_id` propio y NO nullable:
    // sin este registro un recuerdo sería legible por id desde otra tienda.
    'ai_agent_memories',
    // FV6 fix1: centros de costo, `store_id` propio y NO nullable.
    'cost_centers',
    'dispatch_notes',
    'dispatch_couriers',
    'employee_stores',
    'accounts_receivable',
    'payment_agreements',
    // QUI-1113: gestiones de cobro, `store_id` propio y NO nullable.
    'ar_collection_activities',
    'wallets',
    'commission_rules',
    'commission_calculations',
    'payment_links',
    'entity_metadata_fields',
    'entity_metadata_values',
    'data_collection_templates',
    'data_collection_submissions',
    'booking_metadata_snapshots',
    'customer_consultation_notes',
    'booking_confirmation_tokens',
    'store_business_hours',
    'email_templates',
    'template_assignments',
    'store_notification_flows',
    'notice_recipients',
    'notice_recipient_deliveries',
    'messaging_channels',
    'social_channels',
    'social_webhook_events',
    'brands',
    'store_subscriptions',
    'subscription_invoices',
    'subscription_payments',
    'subscription_events',
    'price_tiers',
    // Hospitality Suite (H0.2)
    'lodging_unit_types',
    'lodging_units',
    // Hospitality Suite (H1.1)
    'lodging_reservations',
    'lodging_reservation_rooms',
    'lodging_room_nights',
    // Hospitality Suite (H1.2)
    'lodging_reservation_events',
    // Hospitality Suite (H8.2)
    'lodging_guest_message_logs',
    // Hospitality Suite (H8.4)
    'lodging_key_handovers',
    // Hospitality Suite (H4.1)
    'lodging_compliance_submissions',
    'lodging_compliance_credentials',
    // Hospitality Suite (H2.1)
    'lodging_rate_plans',
    'lodging_rate_prices',
    // Hospitality Suite (H2.2)
    'lodging_seasons',
    // Hospitality Suite (H2.3)
    'lodging_restrictions',
    // Hospitality Suite (H2.4)
    'lodging_cancellation_policies',
    // Hospitality Suite (H2.5)
    'lodging_allotments',
    // Hospitality Suite (H3.1)
    'lodging_guests',
    // Hospitality Suite (H3.2)
    'lodging_folios',
    // Hospitality Suite (H3.5)
    'lodging_deposits',
    // Hospitality Suite (H3.6)
    'lodging_room_charges',
    // Hospitality Suite (H5.2)
    'lodging_housekeeping_tasks',
    // Hospitality Suite (H5.3)
    'lodging_inventory_blocks',
    // Hospitality Suite (H6.2)
    'lodging_ical_imports',
    // H6.6 — online payments of web bookings.
    'lodging_reservation_payments',
    // Hospitality Suite (H7.1)
    'lodging_night_audits',
    // ===== Restaurant Suite Foundation (Fase A) =====
    // Only the 8 models that carry a direct store_id column use direct-store
    // scoping. The 3 child tables (recipe_items, kitchen_ticket_items,
    // menu_section_items) have NO store_id column — they are scoped
    // relationally via their parent (see `relational_scopes` below). Listing
    // them here would inject `store_id` into their where/data and Prisma would
    // reject it with "Unknown argument store_id".
    'recipes',
    'production_orders',
    'tables',
    'table_sessions',
    'kitchen_tickets',
    'menus',
    'menu_sections',
    'menu_availability_windows',
    // ===== Manufacturing module (MVP) =====
    'manufacturing_settings',
    'store_sequences',
    // QUI-1013: production plants (direct store_id).
    'manufacturing_plants',
    // QUI-1013 fase 2: people with access to a plant (direct store_id).
    'manufacturing_plant_users',
    // QUI-1013 fase 2: dated production deliveries (direct store_id).
    'production_order_outputs',
    'production_order_output_lines',
    // ===== Membership core (generalized) =====
    // Las 5 tablas de membresía llevan store_id directo → scoping directo por
    // tienda. membership_access_logs también scopea por store_id (bitácora).
    'membership_plans',
    'memberships',
    'membership_profiles',
    'membership_access_credentials',
    'membership_access_logs',
    'membership_access_occupancy',
    'store_print_format_configs',
    // ===== CRM Landing (QUI-719) =====
    // 1:1 con la tienda (store_id @unique) → scoping directo por tienda.
    'crm_landing_pages',
    // ===== Apps (odd/tasks/apps-module.md) =====
    // `store_id` propio NOT NULL → scoping directo por tienda.
    'store_apps',
    'store_app_media',
    // ===== Flujos y Documentos (odd/tasks/flujos-documental.md) =====
    // Flujos (T3/S3): todas llevan `store_id` propio NOT NULL → scoping directo.
    'workflow_definitions',
    'workflow_versions',
    'work_groups',
    'work_group_members',
    'workflow_instances',
    'workflow_tasks',
    'workflow_task_votes',
    'workflow_instance_events',
    'workflow_outbox',
    // Documental D1 (T5/S5): todas llevan `store_id` propio NOT NULL.
    'stored_files',
    'dossiers',
    'dossier_items',
    // Operación de Flujos (bloque 8): ambas llevan `store_id` propio NOT NULL.
    'workflow_instance_comments',
    'workflow_public_links',
    // API keys por tienda (bloque 13): `store_id` propio NOT NULL.
    'store_api_keys',
    // Conexión de una IA externa (QUI-1385): todas con `store_id` NOT NULL.
    'store_mcp_settings',
    'mcp_activity',
    'mcp_change_requests',
    // Webhooks salientes de Flujos (bloque 13): ambas llevan `store_id` NOT NULL.
    'workflow_webhook_endpoints',
    'workflow_webhook_deliveries',
    // Webhooks de Vendix Factura API (post-piloto F4): ambas con `store_id` NOT NULL.
    'api_webhook_subscriptions',
    'api_webhook_deliveries',
    // Candado de aprobación de Flujos (flujos-adm P1.3): `store_id` NOT NULL.
    'workflow_approval_gates',
    // Externos e inéditos de Flujos (flujos-adm P3): todas con `store_id` NOT NULL.
    'workflow_inbound_hooks',
    'workflow_inbound_requests',
    'workflow_secrets',
    'workflow_mailboxes',
    'workflow_mailbox_messages',
    'workflow_upload_sessions',
    'workflow_tracking_links',
    'workflow_collections',
    'workflow_records',
    // Documental completo (flujos-adm P4): todas llevan `store_id` NOT NULL.
    'document_templates',
    'document_template_versions',
    'issued_documents',
    'signature_requests',
    'signature_signers',
    'signature_evidence_events',
    'document_checks',
    'document_file_profiles',
    'document_retention_policies',
    'document_purge_runs',
    'document_purge_items',
    // IA dentro de Flujos (flujos-adm P6): store_id propio NOT NULL.
    'workflow_ai_usage',
    'workflow_ai_summaries',
    // Operación de producción (flujos-adm P7): store_id propio NOT NULL.
    'workflow_usage_counters',
    // QUI-1258: regla «no repetir» de los flujos; `store_id` NOT NULL.
    'workflow_entry_claims',
    'workflow_audit_log',
    'workflow_exports',
    // ===== CRM (PLAN-CRM §2.3) =====
    // Todas llevan `store_id` propio NOT NULL → scoping directo por tienda.
    'crm_conversations',
    'crm_messages',
    // QUI-1198: historial de entrega y adjuntos de correos salientes.
    'crm_message_events',
    'crm_message_attachments',
    // QUI-1198 P6: buzón de respuestas de la Bandeja.
    'crm_email_mailboxes',
    'crm_tags',
    'crm_customer_tags',
    'crm_segment_members',
    'crm_segment_member_events',
    'crm_segments',
    'crm_pipelines',
    'crm_pipeline_stages',
    'crm_stage_templates',
    'crm_opportunities',
    'crm_tasks',
    'crm_task_assignees',
    // QUI-1220 — auxiliares, productos, adjuntos y pipeline fijado (store_id NOT NULL).
    'crm_opportunity_assignees',
    'crm_opportunity_products',
    'crm_opportunity_attachments',
    'crm_pipeline_user_prefs',
    'user_reminders',
    // QUI-1197 — módulo Pagos / asistente de validación (todas con store_id
    // propio NOT NULL).
    'payment_assistant_settings',
    'payment_assistant_destination_accounts',
    'payment_disclaimer_acceptances',
    'bank_payment_notices',
    'bank_payment_notice_uses',
    // QUI-1467 — un correo se lee siempre por sus tiendas: esta fila trae `store_id`.
    'payment_notice_source_stores',
    'payment_validation_records',
    'payment_validation_events',
    'payment_order_finishes',
    'payment_assistant_ai_usage',
    // QUI-1197 F4 — IA opcional (store_id propio NOT NULL).
    'payment_ai_analyses',
    'payment_receipt_fingerprints',
    'payment_checks',
    'payment_blocked_attempts',
    'crm_notes',
    'crm_campaigns',
    'crm_message_templates',
    'crm_quick_replies',
    // QUI-1216 — origen por anuncio de Meta (store_id propio NOT NULL).
    'crm_ad_campaigns',
    'crm_ads',
    'crm_ad_chats',
    // QUI-1217 — historial de permisos de contacto (store_id propio NOT NULL).
    'crm_consent_events',
    // QUI-1215 — estado de la IA de los flujos por chat (store_id propio NOT NULL).
    'crm_conversation_agent_state',
    // ===== Plantillas unificadas (QUI-1199 D9) =====
    // Historial de versiones de impresión, correo y WhatsApp; `store_id` NOT NULL.
    'template_versions',
    // ===== Pedidos programados + adiciones =====
    // Todas llevan `store_id` propio NOT NULL → scoping directo por tienda.
    'fulfillment_schedule_exceptions',
    'order_fulfillment_schedules',
    'order_fulfillment_changes',
    'scheduled_order_reminder_logs',
    // Recordatorios de cuotas a crédito — `store_id` propio NOT NULL.
    'credit_installment_reminder_logs',
    'product_option_groups',
    'product_options',
    'product_option_group_assignments',
    'order_item_options',
    // ===== Vendix Print (impresión directa) — `store_id` propio NOT NULL =====
    'print_agents',
    'print_printers',
    'print_routes',
    'print_sheet_routes',
    'print_jobs',
    // QUI-1484: cola de comandas y equipo que las imprime
    'kitchen_print_tasks',
    'kitchen_print_devices',
    // ===== Tarjeta de fidelidad (QUI-1492) — `store_id` propio NOT NULL =====
    'store_loyalty_settings',
    'loyalty_program_stores',
    'loyalty_program_store_items',
    'loyalty_ledger',
    'loyalty_evaluations',
    'loyalty_benefits',
    'loyalty_notices',
  ];

  private readonly fiscal_entity_scoped_models = [
    'invoice_resolutions',
    'invoice_number_recycles',
    'chart_of_accounts',
    'fiscal_periods',
    'accounting_entries',
    'accounting_account_mappings',
    'fiscal_transmissions',
    'fiscal_evidences',
    'payroll_runs',
    'payroll_settlements',
    'withholding_concepts',
    'withholding_calculations',
    'uvt_values',
    'fiscal_obligations',
    'tax_declaration_drafts',
    'fiscal_close_sessions',
    'fiscal_rule_sets',
    'fiscal_operation_events',
  ];

  // Models whose accounting_entity_id column is NOT NULL in schema.prisma —
  // they cannot carry legacy (null-entity) rows and Prisma rejects null filters.
  private readonly fiscal_entity_required_models = [
    'invoice_resolutions',
    'invoice_number_recycles',
    'fiscal_transmissions',
    'fiscal_evidences',
    'payroll_runs',
    'fiscal_obligations',
    'tax_declaration_drafts',
    'fiscal_close_sessions',
    'fiscal_operation_events',
  ];

  /**
   * FQ1 · TQ1.4 (K-07). Modelos de alcance organización con `store_id`
   * opcional que, bajo `fiscal_scope` STORE, una tienda solo ve si son suyos
   * o de la organización (`store_id null`: compras recibidas en la bodega
   * central, gastos aprobados desde la organización). Nunca los de otra
   * tienda. Antes se filtraban solo por `organization_id`, así que la tienda A
   * listaba y pagaba cuentas por pagar de la tienda B.
   *
   * Clave = modelo consultado; valor = ruta de relaciones hasta el modelo que
   * lleva `store_id` (`[]` si es el mismo). T1.4 (F1a) agrega aquí los demás
   * modelos y el caso ORGANIZATION reutilizando `buildOrgModelStoreScope`.
   */
  private readonly org_models_store_filtered_in_store_scope: Record<
    string,
    string[]
  > = {
    accounts_payable: [],
    ap_payments: ['accounts_payable'],
    ap_payment_schedules: ['accounts_payable'],
    // F1 · T1.4 (R10 · DT-80): presupuestos, activos fijos y novedades de
    // nómina — lo de la tienda y lo de la organización, nunca otra tienda.
    payroll_novelties: [],
    fixed_assets: [],
    budgets: [],
    // R9 · DT-76 — la retención tardía es de la compra de UNA tienda: otra
    // tienda de la organización no la ve ni la decide. QUI-1142: el filtro
    // vive en `storeVisibilityWhere` (antes no tenía caso y devolvía `{}`).
    late_withholdings: [],
  };

  private readonly fiscal_entity_models_with_store_id = [
    'invoice_resolutions',
    'invoice_number_recycles',
    'accounting_entries',
    'accounting_account_mappings',
    'fiscal_transmissions',
    'fiscal_evidences',
    'payroll_runs',
    'payroll_settlements',
    'withholding_calculations',
    'fiscal_obligations',
    'tax_declaration_drafts',
    'fiscal_close_sessions',
    'fiscal_operation_events',
  ];

  private readonly fiscal_entity_relational_models: Record<
    string,
    { relation: string; target_model: string }
  > = {
    accounting_entry_lines: {
      relation: 'entry',
      target_model: 'accounting_entries',
    },
    payroll_items: {
      relation: 'payroll_run',
      target_model: 'payroll_runs',
    },
    tax_declaration_lines: {
      relation: 'declaration',
      target_model: 'tax_declaration_drafts',
    },
    fiscal_close_checks: {
      relation: 'close_session',
      target_model: 'fiscal_close_sessions',
    },
    consolidation_sessions: {
      relation: 'fiscal_period',
      target_model: 'fiscal_periods',
    },
    intercompany_transactions: {
      relation: 'entry',
      target_model: 'accounting_entries',
    },
  };

  constructor() {
    super();
    this.setupStoreScoping();
  }

  get organizationWhere() {
    const context = RequestContextService.getContext();
    return {
      organization_id: context?.organization_id,
    };
  }

  get storeWhere() {
    const context = RequestContextService.getContext();
    return {
      organization_id: context?.organization_id,
      store_id: context?.store_id,
    };
  }

  private setupStoreScoping() {
    const extensions = this.createStoreQueryExtensions();
    this.scoped_client = this.baseClient.$extends({ query: extensions });
  }

  private createStoreQueryExtensions() {
    const extensions: any = {};
    const operations = [
      'findUnique',
      'findFirst',
      'findMany',
      'count',
      'aggregate',
      'groupBy',
      'update',
      'updateMany',
      'delete',
      'deleteMany',
      'create',
      'createMany',
    ];

    const all_scoped_models = [
      ...this.store_scoped_models,
      'stock_levels', // Relational
      'inventory_batches', // Relational
      'inventory_serial_numbers', // Relational
      'sales_document_serials', // Relational (via serial -> inventory_locations.store_id)
      'order_items', // Relational
      'product_variants', // Relational
      'suppliers', // Org scoped
      'payments', // Relational
      'product_images', // Relational
      'stock_transfers', // Org scoped
      'stock_transfer_items', // Relational
      'stock_transfer_events', // Relational
      'sales_orders', // Org scoped
      'return_orders', // Org scoped
      'sales_order_items', // Relational
      'refunds', // Relational
      'order_installments', // Relational
      'inventory_adjustments', // Relational
      'inventory_movements', // Relational
      'stock_reservations', // Relational
      'inventory_transactions', // Relational
      'inventory_cost_layers', // Relational
      'inventory_valuation_snapshots', // Store/org scoped
      'purchase_orders', // Relational
      'supplier_products', // Relational
      'shipping_rates', // Relational
      'expense_categories', // Org scoped
      'product_tax_assignments', // Relational
      'invoice_resolutions', // Fiscal entity scoped
      'invoice_number_recycles', // Fiscal entity scoped (R5 numeración)
      // Versiones de perfil de facturación. Scoped RELACIONALMENTE a través del
      // perfil: la tabla no tiene `store_id` a propósito, porque duplicarlo
      // permitiría que una versión declarara una tienda distinta de la de su
      // perfil. El perfil es el ancla de tenant y no hay segunda fuente que
      // pueda divergir.
      'invoice_profile_versions', // Relational
      'invoice_items', // Relational
      'invoice_taxes', // Relational
      // Relational OR-scope (organization_id + store_id|null). Without this
      // registration the `dian_configurations` entry in `relational_scopes`
      // was dead code, leaving every `where: { id }` lookup in the DIAN
      // domain (test-set status, certificate upload, promote-to-production)
      // readable and writable across tenants.
      'dian_configurations',
      'dian_audit_logs', // Relational
      // RADIAN events. Scoped RELATIONALLY through the invoice rather than by
      // its own nullable `store_id`: the invoice is the tenant anchor, so a row
      // written with a wrong store_id still cannot be read across tenants.
      'dian_document_events', // Relational
      'fiscal_transmissions', // Fiscal entity scoped
      'fiscal_evidences', // Fiscal entity scoped
      'accounting_entry_lines', // Relational
      'payroll_items', // Relational
      'promotion_products', // Relational
      'promotion_categories', // Relational
      'order_promotions', // Relational
      'coupon_products', // Relational
      'coupon_categories', // Relational
      'coupon_uses', // Relational
      'marketing_ad_creative_products', // Relational
      'marketing_ad_creative_images', // Relational
      'quotation_items', // Relational
      // B.1 — versiones de perfil de cotización. Scoped RELACIONALMENTE a
      // través del perfil: la tabla no tiene `store_id` a propósito, porque
      // duplicarlo permitiría que una versión declarara una tienda distinta
      // de la de su perfil. El perfil es el ancla de tenant.
      'quotation_profile_versions', // Relational
      'chart_of_accounts', // Org scoped
      'fiscal_periods', // Org scoped
      'accounting_entries', // Org scoped
      'accounting_account_mappings', // Org/store scoped
      'employees', // Org scoped (multi-store via employee_stores junction)
      'employee_stores', // Store scoped (junction table)
      'payroll_runs', // Org scoped
      'payroll_novelties', // Org scoped (organization_id + optional store_id)
      'payroll_settlements', // Fiscal entity scoped
      'layaway_items', // Relational
      'layaway_installments', // Relational
      'layaway_payments', // Relational
      'bank_accounts', // Org scoped
      'bank_account_stores', // Org scoped (QUI-1061 — asignación de cuentas de org a tiendas)
      'fixed_asset_categories', // Org scoped
      'fixed_assets', // Org scoped
      'budgets', // Org scoped
      'consolidation_sessions', // Org scoped
      'intercompany_transactions', // Org scoped
      'bank_statements', // Org scoped (QUI-1330 — extractos originales)
      'bank_transactions', // Relational
      'bank_reconciliations', // Relational
      'bank_reconciliation_matches', // Relational
      'bank_reconciliation_match_items', // Relational (QUI-1330)
      'bank_reconciliation_adjustments', // Relational (QUI-1330)
      'bank_reconciliation_closings', // Relational (QUI-1330)
      'depreciation_entries', // Relational
      'budget_lines', // Relational
      'consolidation_adjustments', // Relational
      'withholding_calculations', // Org scoped (organization_id + optional store_id)
      'withholding_concepts', // Org scoped
      'uvt_values', // Org scoped
      'fiscal_obligations', // Fiscal entity scoped
      'tax_declaration_drafts', // Fiscal entity scoped
      'tax_declaration_lines', // Relational
      'fiscal_close_sessions', // Fiscal entity scoped
      'fiscal_close_checks', // Relational
      'fiscal_rule_sets', // Fiscal entity scoped
      'fiscal_operation_events', // Fiscal entity scoped
      'review_responses', // Relational
      'review_votes', // Relational
      'review_reports', // Relational
      'ai_messages', // Relational
      'dispatch_note_items', // Relational
      'ar_payments', // Relational
      'agreement_installments', // Relational
      'wallet_transactions', // Relational
      'accounts_payable', // Org scoped
      'late_withholdings', // Org scoped (R9 · DT-76)
      'ap_payments', // Relational
      'ap_payment_schedules', // Relational
      'data_collection_sections', // Relational
      'data_collection_items', // Relational
      'data_collection_template_products', // Relational
      'booking_reminder_logs', // Relational
      'proximity_notification_log', // Relational (via booking.store_id)
      'subscription_invoices', // Store scoped
      'subscription_payments', // Relational
      'subscription_events', // Relational
      'product_price_tier_overrides', // Relational (via product.store_id)
      'product_price_tier_assignments', // Relational (via product.store_id)
      'product_sale_uoms', // Relational (via product.store_id) — QUI-978
      // ===== Restaurant Suite child tables (no store_id, relational scope) =====
      'recipe_items', // Relational (via recipe.store_id)
      'kitchen_ticket_items', // Relational (via kitchen_ticket.store_id)
      'menu_section_items', // Relational (via menu_section.store_id)
      'table_waiters', // Relational (via tables.store_id)
      'production_order_lines', // Relational (via production_orders.store_id)
      // QUI-1038 — child tables of service_providers (no own store_id, relational scope)
      'provider_schedules', // Relational (via provider.store_id)
      'provider_exceptions', // Relational (via provider.store_id)
      'provider_services', // Relational (via provider.store_id)
      // QUI-1492 — son de la organización: solo los programas de esta sede.
      'loyalty_programs', // Relational (via loyalty_programs)
      'loyalty_program_versions', // Relational (via loyalty_programs)
      'loyalty_program_items', // Relational (via loyalty_programs)
      'loyalty_accounts', // Relational (via loyalty_programs)
      'loyalty_cards', // Relational (via loyalty_programs)
      'loyalty_card_orders', // Relational (via loyalty_programs)
      'loyalty_rewards', // Relational (via loyalty_programs)
      'loyalty_passes', // Relational (via loyalty_programs)
      'loyalty_benefit_accounts', // Relational (via loyalty_programs)
    ];

    for (const model of all_scoped_models) {
      extensions[model] = {};
      for (const operation of operations) {
        extensions[model][operation] = async ({ args, query }: any) => {
          return this.applyStoreScoping(model, operation, args, query);
        };
      }
    }

    return extensions;
  }

  private async applyStoreScoping(
    model: string,
    operation: string,
    args: any,
    query: any,
  ) {
    const context = RequestContextService.getContext();

    if (!context) {
      throw new UnauthorizedException(
        'Unauthorized access - no request context',
      );
    }

    const scoped_args = { ...args };

    // Handle Create Operations
    if (operation === 'create' || operation === 'createMany') {
      if (this.store_scoped_models.includes(model)) {
        if (!context.store_id) {
          throw new ForbiddenException(
            'Access denied - store context required for creation',
          );
        }

        if (operation === 'create') {
          scoped_args.data = {
            ...scoped_args.data,
            store_id: context.store_id,
          };
        } else if (operation === 'createMany') {
          if (Array.isArray(scoped_args.data)) {
            scoped_args.data = scoped_args.data.map((item: any) => ({
              ...item,
              store_id: context.store_id,
            }));
          } else {
            scoped_args.data = {
              ...scoped_args.data,
              store_id: context.store_id,
            };
          }
        }
      }
      return query(scoped_args);
    }

    // Handle Read/Update/Delete Operations (Where clause)
    // Un programa es de la organización y varias sedes lo comparten: una tienda ve
    // el suyo o aquel en el que participa, nunca los demás de la organización.
    const loyalty_program = {
      organization_id: context.organization_id,
      OR: [
        { owner_store_id: context.store_id },
        { stores: { some: { store_id: context.store_id, active: true } } },
      ],
    };
    const loyalty_scopes: Record<string, any> = {
      loyalty_programs: loyalty_program,
      loyalty_program_versions: { program: loyalty_program },
      loyalty_program_items: { program_version: { program: loyalty_program } },
      loyalty_accounts: { program: loyalty_program },
      loyalty_cards: { account: { program: loyalty_program } },
      loyalty_card_orders: { card: { account: { program: loyalty_program } } },
      loyalty_rewards: { account: { program: loyalty_program } },
      loyalty_passes: { card: { account: { program: loyalty_program } } },
      loyalty_benefit_accounts: { account: { program: loyalty_program } },
    };
    if (
      loyalty_scopes[model] &&
      !(context.store_id && context.organization_id)
    ) {
      // Sin tienda, Prisma ignoraría el filtro y mostraría las de todos.
      throw new ForbiddenException('Access denied - store context required');
    }
    const relational_scopes: Record<string, any> = {
      ...loyalty_scopes,
      stock_levels: { inventory_locations: { store_id: context.store_id } },
      inventory_batches: {
        inventory_locations: { store_id: context.store_id },
      },
      inventory_serial_numbers: {
        inventory_locations: { store_id: context.store_id },
      },
      sales_document_serials: {
        serial: { inventory_locations: { store_id: context.store_id } },
      },
      order_items: { orders: { store_id: context.store_id } },
      product_variants: { products: { store_id: context.store_id } },
      payments: { orders: { store_id: context.store_id } },
      product_images: { products: { store_id: context.store_id } },
      sales_order_items: {
        sales_orders: { organization_id: context.organization_id },
      }, // Changed to Org Scope
      refunds: { orders: { store_id: context.store_id } },
      order_installments: { orders: { store_id: context.store_id } },
      inventory_adjustments: {
        inventory_locations: { store_id: context.store_id },
      },
      stock_reservations: {
        inventory_locations: { store_id: context.store_id },
      },
      purchase_orders: { location: { store_id: context.store_id } },
      inventory_movements: {
        OR: [
          { products: { store_id: context.store_id } },
          { from_location: { store_id: context.store_id } },
          { to_location: { store_id: context.store_id } },
        ],
      },
      inventory_transactions: { products: { store_id: context.store_id } },
      inventory_cost_layers: {
        inventory_locations: { store_id: context.store_id },
      },
      inventory_valuation_snapshots: { store_id: context.store_id },
      shipping_rates: { shipping_zone: { store_id: context.store_id } },
      product_tax_assignments: { products: { store_id: context.store_id } },
      invoice_profile_versions: {
        profile: { store_id: context.store_id },
      },
      invoice_items: { invoice: { store_id: context.store_id } },
      invoice_taxes: { invoice: { store_id: context.store_id } },
      // DIAN configs may be store-scoped (store_id = current store) or
      // organization-scoped (store_id IS NULL, anchored only to organization_id).
      // From a store context, both are visible: per-store rows for this store,
      // plus org-wide rows for the same organization.
      dian_configurations: {
        organization_id: context.organization_id,
        OR: [{ store_id: context.store_id }, { store_id: null }],
      },
      dian_audit_logs: {
        dian_configuration: {
          organization_id: context.organization_id,
          OR: [{ store_id: context.store_id }, { store_id: null }],
        },
      },
      dian_document_events: { invoice: { store_id: context.store_id } },
      accounting_entry_lines: {
        entry: { organization_id: context.organization_id },
      },
      accounting_account_mappings: {
        organization_id: context.organization_id,
        OR: [{ store_id: context.store_id }, { store_id: null }],
      },
      supplier_products: {
        suppliers: { organization_id: context.organization_id },
      },
      stock_transfer_items: {
        stock_transfers: { organization_id: context.organization_id },
      },
      stock_transfer_events: {
        stock_transfers: { organization_id: context.organization_id },
      },
      payroll_items: {
        payroll_run: { organization_id: context.organization_id },
      },
      employee_advance_payments: {
        advance: { organization_id: context.organization_id },
      },
      employee_advance_installments: {
        advance: { organization_id: context.organization_id },
      },
      promotion_products: { promotions: { store_id: context.store_id } },
      promotion_categories: { promotions: { store_id: context.store_id } },
      order_promotions: { orders: { store_id: context.store_id } },
      coupon_products: { coupon: { store_id: context.store_id } },
      coupon_categories: { coupon: { store_id: context.store_id } },
      coupon_uses: { coupon: { store_id: context.store_id } },
      marketing_ad_creative_products: {
        creative: { store_id: context.store_id },
      },
      marketing_ad_creative_images: {
        creative: { store_id: context.store_id },
      },
      quotation_items: { quotation: { store_id: context.store_id } },
      quotation_profile_versions: {
        profile: { store_id: context.store_id },
      },
      layaway_items: { layaway_plan: { store_id: context.store_id } },
      layaway_installments: { layaway_plan: { store_id: context.store_id } },
      layaway_payments: { layaway_plan: { store_id: context.store_id } },
      bank_transactions: {
        bank_account: { organization_id: context.organization_id },
      },
      bank_reconciliations: {
        bank_account: { organization_id: context.organization_id },
      },
      bank_reconciliation_matches: {
        reconciliation: {
          bank_account: { organization_id: context.organization_id },
        },
      },
      bank_reconciliation_match_items: {
        match: {
          reconciliation: {
            bank_account: { organization_id: context.organization_id },
          },
        },
      },
      bank_reconciliation_adjustments: {
        reconciliation: {
          bank_account: { organization_id: context.organization_id },
        },
      },
      bank_reconciliation_closings: {
        reconciliation: {
          bank_account: { organization_id: context.organization_id },
        },
      },
      depreciation_entries: {
        fixed_asset: { organization_id: context.organization_id },
      },
      budget_lines: { budget: { organization_id: context.organization_id } },
      consolidation_adjustments: {
        session: { organization_id: context.organization_id },
      },
      review_responses: { reviews: { store_id: context.store_id } },
      review_votes: { reviews: { store_id: context.store_id } },
      review_reports: { reviews: { store_id: context.store_id } },
      ai_messages: {
        conversation: {
          store_id: context.store_id,
          organization_id: context.organization_id,
        },
      },
      dispatch_note_items: { dispatch_note: { store_id: context.store_id } },
      ar_payments: { accounts_receivable: { store_id: context.store_id } },
      agreement_installments: {
        payment_agreement: { store_id: context.store_id },
      },
      wallet_transactions: { wallet: { store_id: context.store_id } },
      ap_payments: {
        accounts_payable: { organization_id: context.organization_id },
      },
      ap_payment_schedules: {
        accounts_payable: { organization_id: context.organization_id },
      },
      data_collection_tabs: { template: { store_id: context.store_id } },
      data_collection_sections: { template: { store_id: context.store_id } },
      data_collection_items: {
        section: { template: { store_id: context.store_id } },
      },
      data_collection_template_products: {
        template: { store_id: context.store_id },
      },
      booking_reminder_logs: { booking: { store_id: context.store_id } },
      proximity_notification_log: {
        booking: { store_id: context.store_id },
      },
      subscription_payments: { invoice: { store_id: context.store_id } },
      subscription_events: {
        store_subscription: { store_id: context.store_id },
      },
      product_price_tier_overrides: {
        product: { store_id: context.store_id },
      },
      product_price_tier_assignments: {
        product: { store_id: context.store_id },
      },
      // QUI-978 — UoMs de venta del producto
      product_sale_uoms: {
        product: { store_id: context.store_id },
      },
      // ===== Restaurant Suite child tables (scoped via parent store_id) =====
      recipe_items: { recipe: { store_id: context.store_id } },
      kitchen_ticket_items: {
        kitchen_ticket: { store_id: context.store_id },
      },
      menu_section_items: { menu_section: { store_id: context.store_id } },
      production_order_lines: { order: { store_id: context.store_id } },
      // table_waiters is the N:M pivot (table_id ↔ user_id) with no direct
      // store_id column. Scope it via its parent `tables` so a direct query
      // like `table_waiters.findMany({ where: { user_id } })` (the reverse
      // lookup that the @@index([user_id]) invites) cannot leak assignments
      // across tenants. create/createMany fall through unmodified (relational
      // models are not in store_scoped_models), so syncTableWaiters still works.
      table_waiters: { table: { store_id: context.store_id } },
      // QUI-1038 — child tables of service_providers carry no own store_id;
      // scope them relationally through `provider` as defense in depth.
      provider_schedules: { provider: { store_id: context.store_id } },
      provider_exceptions: { provider: { store_id: context.store_id } },
      provider_services: { provider: { store_id: context.store_id } },
    };

    const security_filter: Record<string, any> = {};

    // Models requiring Organization scope (no store_id, but owned by Org)
    const org_scoped_models = [
      'suppliers',
      'stock_transfers',
      'sales_orders',
      'return_orders',
      'expense_categories',
      'chart_of_accounts',
      'fiscal_periods',
      'accounting_entries',
      'employees',
      'payroll_runs',
      'payroll_novelties',
      'employee_advances',
      'bank_accounts',
      'bank_account_stores',
      'bank_statements',
      'fixed_asset_categories',
      'fixed_assets',
      'budgets',
      'withholding_concepts',
      'withholding_calculations',
      'uvt_values',
      'accounts_payable',
      'late_withholdings',
      'accounting_entities',
    ];

    if (this.fiscal_entity_scoped_models.includes(model)) {
      if (!context.organization_id) {
        throw new ForbiddenException(
          'Access denied - organization context required',
        );
      }
      const fiscal_entity = await this.resolveFiscalEntityForContext(context);
      Object.assign(
        security_filter,
        this.buildFiscalEntityDirectScope(
          model,
          context.organization_id,
          fiscal_entity.id,
          fiscal_entity.fiscal_scope,
          context.store_id,
        ),
      );
    } else if (this.fiscal_entity_relational_models[model]) {
      if (!context.organization_id) {
        throw new ForbiddenException(
          'Access denied - organization context required',
        );
      }
      const fiscal_entity = await this.resolveFiscalEntityForContext(context);
      const relation_scope = this.fiscal_entity_relational_models[model];
      security_filter[relation_scope.relation] =
        this.buildFiscalEntityDirectScope(
          relation_scope.target_model,
          context.organization_id,
          fiscal_entity.id,
          fiscal_entity.fiscal_scope,
          context.store_id,
        );
    } else if (this.store_scoped_models.includes(model)) {
      if (!context.store_id) {
        throw new ForbiddenException('Access denied - store context required');
      }
      security_filter.store_id = context.store_id;
    } else if (relational_scopes[model]) {
      if (!context.store_id && !relational_scopes[model].sales_orders) {
        // Logic for relational scopes
      }
      Object.assign(security_filter, relational_scopes[model]);
    } else if (org_scoped_models.includes(model)) {
      if (!context.organization_id) {
        throw new ForbiddenException(
          'Access denied - organization context required',
        );
      }
      security_filter.organization_id = context.organization_id;
    }

    const store_path = this.org_models_store_filtered_in_store_scope[model];
    if (store_path && context.organization_id && context.store_id) {
      const fiscal_scope = await this.resolveFiscalScope(
        context.organization_id,
      );
      this.applyNestedFilter(
        security_filter,
        store_path,
        this.buildOrgModelStoreScope(
          fiscal_scope,
          context.store_id,
          (store_path[store_path.length - 1] ?? model) as StoreVisibilityModel,
        ),
      );
    }

    if (Object.keys(security_filter).length > 0) {
      scoped_args.where = this.mergeScopedWhere(
        scoped_args.where,
        security_filter,
      );
    }

    return query(scoped_args);
  }

  private async resolveFiscalEntityForContext(context: {
    organization_id?: number | null;
    store_id?: number | null;
    previous_book_entity_id?: number;
  }): Promise<{
    id: number | null;
    fiscal_scope: 'STORE' | 'ORGANIZATION';
  }> {
    if (!context.organization_id) {
      return { id: null, fiscal_scope: 'STORE' };
    }
    if (context.previous_book_entity_id) {
      return { id: context.previous_book_entity_id, fiscal_scope: 'STORE' };
    }

    const fiscal_scope = await this.resolveFiscalScope(context.organization_id);
    if (!fiscal_scope) return { id: null, fiscal_scope: 'STORE' };

    if (fiscal_scope === 'ORGANIZATION') {
      const entity = await this.baseClient.accounting_entities.findFirst({
        where: {
          organization_id: context.organization_id,
          store_id: null,
          scope: 'ORGANIZATION',
          fiscal_scope: 'ORGANIZATION',
          is_active: true,
        },
        select: { id: true },
      });
      return { id: entity?.id ?? null, fiscal_scope: 'ORGANIZATION' };
    }

    if (!context.store_id) {
      throw new ForbiddenException(
        'Access denied - store context required for STORE fiscal scope',
      );
    }

    const entity = await this.baseClient.accounting_entities.findFirst({
      where: {
        organization_id: context.organization_id,
        store_id: context.store_id,
        scope: 'STORE',
        fiscal_scope: 'STORE',
        is_active: true,
      },
      select: { id: true },
    });

    return { id: entity?.id ?? null, fiscal_scope: 'STORE' };
  }

  /**
   * FQ1 · P2-2: `fiscal_scope` memorizado por petición. La clave es el objeto
   * del AsyncLocalStorage de esa petición (o de esa ejecución aislada de
   * Vex), así que muere con ella y nunca se comparte entre peticiones. Se
   * guarda la promesa para que los agregados en paralelo (`Promise.all` del
   * resumen de cuentas por pagar) hagan una sola consulta.
   */
  private readonly fiscal_scope_by_request = new WeakMap<
    object,
    Map<number, Promise<'STORE' | 'ORGANIZATION' | null>>
  >();

  /**
   * `fiscal_scope` efectivo de la organización (con el mismo respaldo de
   * siempre: `operating_scope` y luego `account_type`). `null` si la
   * organización no existe. Dentro de una petición se consulta una vez; sin
   * AsyncLocalStorage (jobs, o el respaldo estático de `getContext()`, que
   * es el contexto de la última petición) se consulta siempre, para no
   * arrastrar un valor viejo.
   */
  private resolveFiscalScope(
    organization_id: number,
  ): Promise<'STORE' | 'ORGANIZATION' | null> {
    const request_store = RequestContextService.asyncLocalStorage.getStore();
    if (!request_store) return this.loadFiscalScope(organization_id);

    let by_organization = this.fiscal_scope_by_request.get(request_store);
    if (!by_organization) {
      by_organization = new Map();
      this.fiscal_scope_by_request.set(request_store, by_organization);
    }
    const cached = by_organization.get(organization_id);
    if (cached) return cached;

    const pending = this.loadFiscalScope(organization_id);
    by_organization.set(organization_id, pending);
    // Un fallo no queda memorizado: la siguiente consulta lo reintenta.
    pending.catch(() => by_organization.delete(organization_id));
    return pending;
  }

  private async loadFiscalScope(
    organization_id: number,
  ): Promise<'STORE' | 'ORGANIZATION' | null> {
    const organization = await this.baseClient.organizations.findUnique({
      where: { id: organization_id },
      select: {
        fiscal_scope: true,
        operating_scope: true,
        account_type: true,
      },
    });

    if (!organization) return null;

    return (organization.fiscal_scope ||
      organization.operating_scope ||
      (organization.account_type === 'MULTI_STORE_ORG'
        ? 'ORGANIZATION'
        : 'STORE')) as 'STORE' | 'ORGANIZATION';
  }

  /**
   * FQ1 · TQ1.4 + F1 · T1.4 — predicado por tienda de un modelo de alcance
   * organización con `store_id` opcional: lo de la tienda y lo de la
   * organización (`store_id null`), en STORE y en ORGANIZATION (R10). Delega
   * en `storeVisibilityWhere`, fuente única de las tablas A y B.
   */
  buildOrgModelStoreScope(
    fiscal_scope: 'STORE' | 'ORGANIZATION' | null,
    store_id: number,
    model: StoreVisibilityModel = 'accounts_payable',
  ): Record<string, unknown> | null {
    const where = storeVisibilityWhere(model, { fiscal_scope, store_id });
    return Object.keys(where).length > 0 ? where : null;
  }

  /** Mezcla `filter` dentro de `target` siguiendo la ruta de relaciones. */
  private applyNestedFilter(
    target: Record<string, any>,
    path: string[],
    filter: Record<string, unknown> | null,
  ) {
    if (!filter) return;
    let node = target;
    for (const relation of path) {
      node[relation] = { ...(node[relation] ?? {}) };
      node = node[relation];
    }
    Object.assign(node, filter);
  }

  private buildFiscalEntityDirectScope(
    model: string,
    organization_id: number,
    fiscal_entity_id: number | null,
    fiscal_scope: 'STORE' | 'ORGANIZATION',
    store_id?: number | null,
  ) {
    if (this.fiscal_entity_required_models.includes(model)) {
      // accounting_entity_id is NOT NULL on these models: no legacy rows exist
      // and Prisma rejects `accounting_entity_id: null` filters on required fields.
      if (!fiscal_entity_id) {
        return { organization_id, accounting_entity_id: { in: [] } };
      }
      return { organization_id, accounting_entity_id: fiscal_entity_id };
    }

    const legacyScope: Record<string, any> = {
      accounting_entity_id: null,
    };

    if (this.fiscal_entity_models_with_store_id.includes(model)) {
      if (fiscal_scope === 'STORE' && store_id) {
        legacyScope.OR = [{ store_id }, { store_id: null }];
      } else {
        legacyScope.store_id = null;
      }
    }

    if (!fiscal_entity_id) {
      return {
        organization_id,
        ...legacyScope,
      };
    }

    return {
      organization_id,
      OR: [{ accounting_entity_id: fiscal_entity_id }, legacyScope],
    };
  }

  private mergeScopedWhere(existingWhere: any, securityFilter: any) {
    if (!existingWhere || Object.keys(existingWhere).length === 0) {
      return securityFilter;
    }

    if (!securityFilter || Object.keys(securityFilter).length === 0) {
      return existingWhere;
    }

    const mergedWhere: Record<string, any> = { ...existingWhere };
    const deferredFilters: any[] = [];

    for (const [key, value] of Object.entries(securityFilter)) {
      if (key in mergedWhere) {
        if (this.areWhereValuesEqual(mergedWhere[key], value)) continue;
        deferredFilters.push({ [key]: value });
      } else {
        mergedWhere[key] = value;
      }
    }

    if (deferredFilters.length > 0) {
      const existingAnd = mergedWhere.AND;
      const existingAndFilters =
        existingAnd === undefined
          ? []
          : Array.isArray(existingAnd)
            ? existingAnd
            : [existingAnd];
      mergedWhere.AND = [...existingAndFilters, ...deferredFilters];
    }

    // Prisma findUnique/update/delete require the unique field to remain at the
    // top level. Returning only `{ AND: [...] }` makes Prisma 7 reject valid
    // scoped calls such as `store_settings.findUnique({ where: { store_id } })`.
    if (Object.keys(mergedWhere).length > 0) {
      return mergedWhere;
    }

    return {
      AND: [existingWhere, securityFilter],
    };
  }

  private areWhereValuesEqual(left: any, right: any): boolean {
    if (left === right) return true;

    try {
      return JSON.stringify(left) === JSON.stringify(right);
    } catch {
      return false;
    }
  }

  private scoped_client: any;

  // Store-scoped models with automatic filtering
  get store_users() {
    return this.scoped_client.store_users;
  }

  get store_settings() {
    return this.scoped_client.store_settings;
  }

  get inventory_locations() {
    return this.scoped_client.inventory_locations;
  }

  get categories() {
    return this.scoped_client.categories;
  }

  get tax_categories() {
    return this.scoped_client.tax_categories;
  }

  get products() {
    return this.scoped_client.products;
  }

  // E.4 (F-069) — log CTR-por-posición (scoped: lecturas/escrituras por tienda).
  get pos_search_selections() {
    return this.scoped_client.pos_search_selections;
  }

  get tax_rates() {
    return this.scoped_client.tax_rates;
  }

  get orders() {
    return this.scoped_client.orders;
  }

  get store_payment_methods() {
    return this.scoped_client.store_payment_methods;
  }

  get order_items() {
    return this.scoped_client.order_items;
  }

  get product_variants() {
    return this.scoped_client.product_variants;
  }

  get stock_levels() {
    return this.scoped_client.stock_levels;
  }

  get inventory_batches() {
    return this.scoped_client.inventory_batches;
  }

  get inventory_serial_numbers() {
    return this.scoped_client.inventory_serial_numbers;
  }

  get sales_document_serials() {
    return this.scoped_client.sales_document_serials;
  }

  get payments() {
    return this.scoped_client.payments;
  }

  get product_images() {
    return this.scoped_client.product_images;
  }

  get sales_order_items() {
    return this.scoped_client.sales_order_items;
  }

  get refunds() {
    return this.scoped_client.refunds;
  }

  get order_return_decisions() {
    return this.scoped_client.order_return_decisions;
  }

  get stock_transfers() {
    return this.scoped_client.stock_transfers;
  }

  get stock_transfer_items() {
    return this.scoped_client.stock_transfer_items;
  }

  get stock_transfer_events() {
    return this.scoped_client.stock_transfer_events;
  }

  get sales_orders() {
    return this.scoped_client.sales_orders;
  }

  get return_orders() {
    return this.scoped_client.return_orders;
  }

  get product_tax_assignments() {
    return this.scoped_client.product_tax_assignments;
  }

  get bulk_upload_logs() {
    return this.scoped_client.bulk_upload_logs;
  }

  get import_runs() {
    return this.scoped_client.import_runs;
  }

  get import_sources() {
    return this.scoped_client.import_sources;
  }

  get import_tables() {
    return this.scoped_client.import_tables;
  }

  get import_decisions() {
    return this.scoped_client.import_decisions;
  }

  get import_staging_rows() {
    return this.scoped_client.import_staging_rows;
  }

  get import_run_items() {
    return this.scoped_client.import_run_items;
  }

  get import_run_effects() {
    return this.scoped_client.import_run_effects;
  }

  get import_reverts() {
    return this.scoped_client.import_reverts;
  }

  get import_row_outcomes() {
    return this.scoped_client.import_row_outcomes;
  }

  get import_archives() {
    return this.scoped_client.import_archives;
  }

  get import_archive_entries() {
    return this.scoped_client.import_archive_entries;
  }

  get import_migrations() {
    return this.scoped_client.import_migrations;
  }

  get import_archive_attachments() {
    return this.scoped_client.import_archive_attachments;
  }

  get import_mapping_cache() {
    return this.scoped_client.import_mapping_cache;
  }

  get inventory_adjustments() {
    return this.scoped_client.inventory_adjustments;
  }

  get inventory_movements() {
    return this.scoped_client.inventory_movements;
  }

  get stock_reservations() {
    return this.scoped_client.stock_reservations;
  }

  get inventory_transactions() {
    return this.scoped_client.inventory_transactions;
  }

  get purchase_orders() {
    return this.scoped_client.purchase_orders;
  }

  // Purchase order sub-resources (accessed via PO's FK, no direct org scope needed)
  get purchase_order_receptions() {
    return this.baseClient.purchase_order_receptions;
  }

  get purchase_order_reception_items() {
    return this.baseClient.purchase_order_reception_items;
  }

  get purchase_order_attachments() {
    return this.baseClient.purchase_order_attachments;
  }

  get purchase_order_payments() {
    return this.baseClient.purchase_order_payments;
  }

  get inventory_cost_layers() {
    return this.scoped_client.inventory_cost_layers;
  }

  get inventory_valuation_snapshots() {
    return this.scoped_client.inventory_valuation_snapshots;
  }

  // Global models (no scoping applied)
  get organizations() {
    return this.baseClient.organizations;
  }

  // Units of Measure catalog (Fase UoM). Global read-only data — same
  // rationale as `countries` / `currencies` / `organizations`. Used to derive
  // products.purchase_to_stock_factor from factor_to_base at create/update.
  get units_of_measure() {
    return this.baseClient.units_of_measure;
  }

  get brands() {
    return this.scoped_client.brands;
  }

  get product_categories() {
    return this.baseClient.product_categories;
  }

  get system_payment_methods() {
    return this.baseClient.system_payment_methods;
  }

  get organization_payment_policies() {
    return this.baseClient.organization_payment_policies;
  }

  // Organization-scoped models (accessible but not scoped in store service)
  get users() {
    return this.baseClient.users;
  }

  get stores() {
    return this.baseClient.stores;
  }

  get accounting_entities() {
    return this.scoped_client.accounting_entities;
  }

  get suppliers() {
    return this.scoped_client.suppliers;
  }

  get supplier_products() {
    return this.scoped_client.supplier_products;
  }

  // Addresses is now scoped
  get addresses() {
    return this.scoped_client.addresses;
  }

  get audit_logs() {
    return this.baseClient.audit_logs;
  }

  // Auth and permission models
  get roles() {
    return this.scoped_client.roles;
  }

  get permissions() {
    return this.scoped_client.permissions;
  }

  get user_roles() {
    return this.scoped_client.user_roles;
  }

  get role_permissions() {
    return this.scoped_client.role_permissions;
  }

  get user_settings() {
    return this.scoped_client.user_settings;
  }

  get refresh_tokens() {
    return this.scoped_client.refresh_tokens;
  }

  get password_reset_tokens() {
    return this.scoped_client.password_reset_tokens;
  }

  get email_verification_tokens() {
    return this.scoped_client.email_verification_tokens;
  }

  get user_sessions() {
    return this.scoped_client.user_sessions;
  }

  get login_attempts() {
    return this.scoped_client.login_attempts;
  }

  get organization_settings() {
    return this.scoped_client.organization_settings;
  }

  get expense_categories() {
    return this.scoped_client.expense_categories;
  }

  get domain_settings() {
    return this.scoped_client.domain_settings;
  }

  get domain_roots() {
    return this.scoped_client.domain_roots;
  }

  get shipping_zones() {
    return this.scoped_client.shipping_zones;
  }

  get shipping_methods() {
    return this.scoped_client.shipping_methods;
  }

  get shipping_rates() {
    return this.scoped_client.shipping_rates;
  }

  get expenses() {
    return this.scoped_client.expenses;
  }

  get notifications() {
    return this.scoped_client.notifications;
  }

  get notification_subscriptions() {
    return this.scoped_client.notification_subscriptions;
  }

  get push_subscriptions() {
    return this.scoped_client.push_subscriptions;
  }

  get notification_deliveries() {
    return this.scoped_client.notification_deliveries;
  }

  get scheduled_reminders() {
    return this.scoped_client.scheduled_reminders;
  }

  // Invoicing models
  get invoices() {
    return this.scoped_client.invoices;
  }

  get invoice_items() {
    return this.scoped_client.invoice_items;
  }

  get invoice_taxes() {
    return this.scoped_client.invoice_taxes;
  }

  get invoice_resolutions() {
    return this.scoped_client.invoice_resolutions;
  }

  get invoice_number_recycles() {
    return this.scoped_client.invoice_number_recycles;
  }

  get invoice_profiles() {
    return this.scoped_client.invoice_profiles;
  }

  /**
   * `scoped_client`, no `baseClient` — contraejemplo vivo en
   * `get invoice_data_requests()`, que devuelve el cliente sin scope y deja
   * cualquier `where: { id }` legible entre tenants.
   *
   * Acá el riesgo es mayor que una fuga de lectura: el `config` de una versión
   * es la configuración fiscal con la que se calcula un documento. Leer la de
   * otro tenant no filtraría datos ajenos, calcularía IVA con las tarifas de
   * otra empresa.
   */
  get invoice_profile_versions() {
    return this.scoped_client.invoice_profile_versions;
  }

  get dian_configurations() {
    return this.scoped_client.dian_configurations;
  }

  get dian_audit_logs() {
    return this.scoped_client.dian_audit_logs;
  }

  get dian_document_events() {
    return this.scoped_client.dian_document_events;
  }

  get fiscal_transmissions() {
    return this.scoped_client.fiscal_transmissions;
  }

  get fiscal_evidences() {
    return this.scoped_client.fiscal_evidences;
  }

  // Promotions models
  get promotions() {
    return this.scoped_client.promotions;
  }

  get promotion_products() {
    return this.scoped_client.promotion_products;
  }

  get promotion_categories() {
    return this.scoped_client.promotion_categories;
  }

  get order_promotions() {
    return this.scoped_client.order_promotions;
  }

  // Marketing ad creative models
  get marketing_ad_creatives() {
    return this.scoped_client.marketing_ad_creatives;
  }

  get marketing_ad_creative_products() {
    return this.scoped_client.marketing_ad_creative_products;
  }

  get marketing_ad_creative_images() {
    return this.scoped_client.marketing_ad_creative_images;
  }

  // Accounting models
  get chart_of_accounts() {
    return this.scoped_client.chart_of_accounts;
  }

  get fiscal_periods() {
    return this.scoped_client.fiscal_periods;
  }

  get accounting_entries() {
    return this.scoped_client.accounting_entries;
  }

  get accounting_entry_lines() {
    return this.scoped_client.accounting_entry_lines;
  }

  get accounting_account_mappings() {
    return this.scoped_client.accounting_account_mappings;
  }

  // Bank Reconciliation models
  get bank_accounts() {
    return this.scoped_client.bank_accounts;
  }

  get bank_account_stores() {
    return this.scoped_client.bank_account_stores;
  }

  get bank_statements() {
    return this.scoped_client.bank_statements;
  }

  get bank_transactions() {
    return this.scoped_client.bank_transactions;
  }

  get bank_reconciliations() {
    return this.scoped_client.bank_reconciliations;
  }

  get bank_reconciliation_matches() {
    return this.scoped_client.bank_reconciliation_matches;
  }

  get bank_reconciliation_match_items() {
    return this.scoped_client.bank_reconciliation_match_items;
  }

  get bank_reconciliation_adjustments() {
    return this.scoped_client.bank_reconciliation_adjustments;
  }

  get bank_reconciliation_closings() {
    return this.scoped_client.bank_reconciliation_closings;
  }

  // Fixed Assets models
  get fixed_asset_categories() {
    return this.scoped_client.fixed_asset_categories;
  }

  get fixed_assets() {
    return this.scoped_client.fixed_assets;
  }

  get depreciation_entries() {
    return this.scoped_client.depreciation_entries;
  }

  // Budget models
  get budgets() {
    return this.scoped_client.budgets;
  }

  get budget_lines() {
    return this.scoped_client.budget_lines;
  }

  // Consolidation models
  get consolidation_sessions() {
    return this.scoped_client.consolidation_sessions;
  }

  get intercompany_transactions() {
    return this.scoped_client.intercompany_transactions;
  }

  get consolidation_adjustments() {
    return this.scoped_client.consolidation_adjustments;
  }

  // Payroll models
  get employees() {
    return this.scoped_client.employees;
  }

  get cost_centers() {
    return this.scoped_client.cost_centers;
  }

  get employee_stores() {
    return this.scoped_client.employee_stores;
  }

  get payroll_runs() {
    return this.scoped_client.payroll_runs;
  }

  get payroll_items() {
    return this.scoped_client.payroll_items;
  }

  get payroll_settlements() {
    return this.scoped_client.payroll_settlements;
  }

  get payroll_novelties() {
    return this.scoped_client.payroll_novelties;
  }

  get employee_advances() {
    return this.scoped_client.employee_advances;
  }

  get employee_advance_payments() {
    return this.scoped_client.employee_advance_payments;
  }

  get employee_advance_installments() {
    return this.scoped_client.employee_advance_installments;
  }

  // Quotations models
  get quotations() {
    return this.scoped_client.quotations;
  }

  // B.1 — perfiles de cotización (scope directo por `store_id` propio).
  get quotation_profiles() {
    return this.scoped_client.quotation_profiles;
  }

  // B.1 — versiones de perfil (`scoped_client`, no `baseClient`: el `config`
  // de una versión es con qué números se cotizó; leer el de otro tenant
  // calcularía con las cifras de otra empresa).
  get quotation_profile_versions() {
    return this.scoped_client.quotation_profile_versions;
  }

  // C.1 — ficha del contrato (DB-04, scope directo por `store_id` propio).
  get contracts() {
    return this.scoped_client.contracts;
  }

  // Coupons models
  get coupons() {
    return this.scoped_client.coupons;
  }

  get coupon_products() {
    return this.scoped_client.coupon_products;
  }

  get coupon_categories() {
    return this.scoped_client.coupon_categories;
  }

  get coupon_uses() {
    return this.scoped_client.coupon_uses;
  }

  // Cash Register models
  get cash_registers() {
    return this.scoped_client.cash_registers;
  }

  get cash_register_sessions() {
    return this.scoped_client.cash_register_sessions;
  }

  get cash_register_movements() {
    return this.scoped_client.cash_register_movements;
  }

  // KDS models (QUI-651)
  get kds() {
    return this.scoped_client.kds;
  }

  get kds_sessions() {
    return this.scoped_client.kds_sessions;
  }

  // Sesión de producción del día (tienda + usuario + día de negocio)
  get production_sessions() {
    return this.scoped_client.production_sessions;
  }

  // Layaway models
  get layaway_plans() {
    return this.scoped_client.layaway_plans;
  }

  get layaway_items() {
    return this.scoped_client.layaway_items;
  }

  get layaway_installments() {
    return this.scoped_client.layaway_installments;
  }

  get layaway_payments() {
    return this.scoped_client.layaway_payments;
  }

  // Withholding Tax models (org scoped)
  get withholding_concepts() {
    return this.scoped_client.withholding_concepts;
  }

  get withholding_calculations() {
    return this.scoped_client.withholding_calculations;
  }

  get uvt_values() {
    return this.scoped_client.uvt_values;
  }

  // QUI-1207: UVT oficial de la plataforma (global, sin alcance de tienda)
  get official_uvt_values() {
    return this.baseClient.official_uvt_values;
  }

  // QUI-1208: biblioteca oficial de documentos (global, sin alcance)
  get official_reference_documents() {
    return this.baseClient.official_reference_documents;
  }

  // QUI-1208: tabla oficial fiscal de la plataforma (global, sin alcance)
  get official_fiscal_versions() {
    return this.baseClient.official_fiscal_versions;
  }

  get fiscal_obligations() {
    return this.scoped_client.fiscal_obligations;
  }

  get tax_declaration_drafts() {
    return this.scoped_client.tax_declaration_drafts;
  }

  get tax_declaration_lines() {
    return this.scoped_client.tax_declaration_lines;
  }

  get fiscal_close_sessions() {
    return this.scoped_client.fiscal_close_sessions;
  }

  get fiscal_close_checks() {
    return this.scoped_client.fiscal_close_checks;
  }

  get fiscal_rule_sets() {
    return this.scoped_client.fiscal_rule_sets;
  }

  get fiscal_operation_events() {
    return this.scoped_client.fiscal_operation_events;
  }

  // Bookings models
  get bookings() {
    return this.scoped_client.bookings;
  }

  get service_providers() {
    return this.scoped_client.service_providers;
  }

  get provider_services() {
    return this.scoped_client.provider_services;
  }

  get provider_schedules() {
    return this.scoped_client.provider_schedules;
  }

  get provider_exceptions() {
    return this.scoped_client.provider_exceptions;
  }

  // Service stations & service-session models (CP A.2). Child records are
  // relationally scoped through their service session/proposal.
  get service_stations() {
    return this.scoped_client.service_stations;
  }
  get service_station_type_rules() {
    return this.scoped_client.service_station_type_rules;
  }
  get service_station_services() {
    return this.scoped_client.service_station_services;
  }
  get service_station_providers() {
    return this.scoped_client.service_station_providers;
  }
  get service_station_schedules() {
    return this.scoped_client.service_station_schedules;
  }
  get service_station_exceptions() {
    return this.scoped_client.service_station_exceptions;
  }
  get service_allocations() {
    return this.scoped_client.service_allocations;
  }
  get service_sessions() {
    return this.scoped_client.service_sessions;
  }
  get service_subjects() {
    return this.scoped_client.service_subjects;
  }
  get service_session_tokens() {
    return this.scoped_client.service_session_tokens;
  }
  get service_progress_events() {
    return this.scoped_client.service_progress_events;
  }
  get service_budgets() {
    return this.scoped_client.service_budgets;
  }
  get service_deposits() {
    return this.scoped_client.service_deposits;
  }
  get payment_requests() {
    return this.scoped_client.payment_requests;
  }
  get service_station_rate_windows() {
    return this.scoped_client.service_station_rate_windows;
  }
  get booking_series() {
    return this.scoped_client.booking_series;
  }
  get service_plan_departures() {
    return this.scoped_client.service_plan_departures;
  }
  get service_plan_pax_prices() {
    return this.scoped_client.service_plan_pax_prices;
  }
  get service_plan_activities() {
    return this.scoped_client.service_plan_activities;
  }
  get service_plan_booking_tasks() {
    return this.scoped_client.service_plan_booking_tasks;
  }
  get service_change_proposals() {
    return this.scoped_client.service_change_proposals;
  }
  get service_proposal_decisions() {
    return this.scoped_client.service_proposal_decisions;
  }
  get service_contact_attempts() {
    return this.scoped_client.service_contact_attempts;
  }
  get service_session_email_deliveries() {
    return this.scoped_client.service_session_email_deliveries;
  }
  get service_reminder_logs() {
    return this.scoped_client.service_reminder_logs;
  }

  // Reviews models
  get reviews() {
    return this.scoped_client.reviews;
  }
  get order_reviews() {
    return this.scoped_client.order_reviews;
  }

  get review_responses() {
    return this.scoped_client.review_responses;
  }

  get review_votes() {
    return this.scoped_client.review_votes;
  }

  get review_reports() {
    return this.scoped_client.review_reports;
  }

  // AI Chat models
  get ai_conversations() {
    return this.scoped_client.ai_conversations;
  }

  get ai_messages() {
    return this.scoped_client.ai_messages;
  }

  get vexi_public_sessions() {
    return this.scoped_client.vexi_public_sessions;
  }

  get vexi_public_messages() {
    return this.scoped_client.vexi_public_messages;
  }

  get ai_embeddings() {
    return this.scoped_client.ai_embeddings;
  }

  get ai_attachments() {
    return this.scoped_client.ai_attachments;
  }

  get ai_agent_trace_spans() {
    return this.scoped_client.ai_agent_trace_spans;
  }

  // F global recipes are never reached through StorePrisma. Repository ALSO filters owner.
  get ai_agent_recipes() {
    return this.scoped_client.ai_agent_recipes;
  }
  get ai_agent_recipe_events() {
    return this.scoped_client.ai_agent_recipe_events;
  }

  get ai_agent_objectives() {
    return this.scoped_client.ai_agent_objectives;
  }

  get ai_agent_tool_results() {
    return this.scoped_client.ai_agent_tool_results;
  }

  get ai_agent_effects() {
    return this.scoped_client.ai_agent_effects;
  }

  get ai_agent_write_batches() {
    return this.scoped_client.ai_agent_write_batches;
  }

  get ai_agent_tasks() {
    return this.scoped_client.ai_agent_tasks;
  }

  get ai_ui_blocks() {
    return this.scoped_client.ai_ui_blocks;
  }

  get ai_conversation_purges() {
    return this.scoped_client.ai_conversation_purges;
  }

  get ai_agent_memories() {
    return this.scoped_client.ai_agent_memories;
  }

  // Order Installments
  get order_installments() {
    return this.scoped_client.order_installments;
  }

  // Dispatch Notes models
  get dispatch_notes() {
    return this.scoped_client.dispatch_notes;
  }

  get dispatch_note_items() {
    return this.scoped_client.dispatch_note_items;
  }

  get dispatch_couriers() {
    return this.scoped_client.dispatch_couriers;
  }

  // Dispatch Routes (Planillas) models
  get dispatch_routes() {
    return this.scoped_client.dispatch_routes;
  }

  get dispatch_route_stops() {
    return this.scoped_client.dispatch_route_stops;
  }

  get dispatch_route_stop_history() {
    return this.scoped_client.dispatch_route_stop_history;
  }

  get vehicles() {
    return this.scoped_client.vehicles;
  }

  // Accounts Receivable models
  get accounts_receivable() {
    return this.scoped_client.accounts_receivable;
  }

  get ar_payments() {
    return this.scoped_client.ar_payments;
  }

  get payment_agreements() {
    return this.scoped_client.payment_agreements;
  }

  get ar_collection_activities() {
    return this.scoped_client.ar_collection_activities;
  }

  get agreement_installments() {
    return this.scoped_client.agreement_installments;
  }

  // Wallet models
  get wallets() {
    return this.scoped_client.wallets;
  }

  get wallet_transactions() {
    return this.scoped_client.wallet_transactions;
  }

  // Accounts Payable models
  /** R9 · DT-76 — retenciones tardías de compras (org scoped). */
  get late_withholdings() {
    return this.scoped_client.late_withholdings;
  }

  get accounts_payable() {
    return this.scoped_client.accounts_payable;
  }

  get ap_payments() {
    return this.scoped_client.ap_payments;
  }

  get ap_payment_schedules() {
    return this.scoped_client.ap_payment_schedules;
  }

  // Payment Links
  get payment_links() {
    return this.scoped_client.payment_links;
  }

  // Commission models
  get commission_rules() {
    return this.scoped_client.commission_rules;
  }

  get commission_calculations() {
    return this.scoped_client.commission_calculations;
  }

  // Customer Queue (manually scoped by store_id in service layer)
  get customer_queue() {
    return this.baseClient.customer_queue;
  }

  // Invoice Data Requests (manually scoped by store_id in service layer, public access by token)
  get invoice_data_requests() {
    return this.baseClient.invoice_data_requests;
  }

  // Checkout Idempotency Keys (manually scoped by store_id in service layer, compound unique key)
  get checkout_idempotency_keys() {
    return this.baseClient.checkout_idempotency_keys;
  }

  // Entity Metadata models
  get entity_metadata_fields() {
    return this.scoped_client.entity_metadata_fields;
  }

  get entity_metadata_values() {
    return this.scoped_client.entity_metadata_values;
  }

  // Data Collection models
  get data_collection_templates() {
    return this.scoped_client.data_collection_templates;
  }

  get data_collection_sections() {
    return this.scoped_client.data_collection_sections;
  }

  get data_collection_items() {
    return this.scoped_client.data_collection_items;
  }

  get data_collection_template_products() {
    return this.scoped_client.data_collection_template_products;
  }

  get data_collection_submissions() {
    return this.scoped_client.data_collection_submissions;
  }

  get data_collection_tabs() {
    return this.scoped_client.data_collection_tabs;
  }

  // Consultation History models
  get booking_metadata_snapshots() {
    return this.scoped_client.booking_metadata_snapshots;
  }

  get customer_consultation_notes() {
    return this.scoped_client.customer_consultation_notes;
  }

  // Booking Confirmation & Reminders
  get booking_confirmation_tokens() {
    return this.scoped_client.booking_confirmation_tokens;
  }

  get booking_reminder_logs() {
    return this.scoped_client.booking_reminder_logs;
  }

  /**
   * Appointment redesign phase 2 — pending reschedule requests when
   * `settings.reservations.allow_direct_reschedule === false`. The
   * scoped client applies the automatic `store_id` predicate; queries
   * here don't need to add it manually.
   */
  get booking_reschedule_requests() {
    return this.scoped_client.booking_reschedule_requests;
  }

  // Email Templates (store_id nullable - system defaults have null)
  get email_templates() {
    return this.scoped_client.email_templates;
  }

  // QUI-1131 · Template assignments to business flows (per channel)
  get template_assignments() {
    return this.scoped_client.template_assignments;
  }

  get store_notification_flows() {
    return this.scoped_client.store_notification_flows;
  }

  get notice_recipients() {
    return this.scoped_client.notice_recipients;
  }

  get notice_recipient_deliveries() {
    return this.scoped_client.notice_recipient_deliveries;
  }

  // Messaging Channels
  get messaging_channels() {
    return this.scoped_client.messaging_channels;
  }

  // Social Sales Hub
  get social_channels() {
    return this.scoped_client.social_channels;
  }

  get social_webhook_events() {
    return this.scoped_client.social_webhook_events;
  }

  // Flujos y Documentos (odd/tasks/flujos-documental.md)
  get workflow_definitions() {
    return this.scoped_client.workflow_definitions;
  }

  get workflow_versions() {
    return this.scoped_client.workflow_versions;
  }

  get work_groups() {
    return this.scoped_client.work_groups;
  }

  get work_group_members() {
    return this.scoped_client.work_group_members;
  }

  get workflow_instances() {
    return this.scoped_client.workflow_instances;
  }

  get workflow_tasks() {
    return this.scoped_client.workflow_tasks;
  }

  get workflow_task_votes() {
    return this.scoped_client.workflow_task_votes;
  }

  get workflow_instance_events() {
    return this.scoped_client.workflow_instance_events;
  }

  get store_api_keys() {
    return this.scoped_client.store_api_keys;
  }

  get store_mcp_settings() {
    return this.scoped_client.store_mcp_settings;
  }

  get mcp_activity() {
    return this.scoped_client.mcp_activity;
  }

  get mcp_change_requests() {
    return this.scoped_client.mcp_change_requests;
  }

  get workflow_webhook_endpoints() {
    return this.scoped_client.workflow_webhook_endpoints;
  }

  get workflow_webhook_deliveries() {
    return this.scoped_client.workflow_webhook_deliveries;
  }

  get api_webhook_subscriptions() {
    return this.scoped_client.api_webhook_subscriptions;
  }

  get api_webhook_deliveries() {
    return this.scoped_client.api_webhook_deliveries;
  }

  get workflow_inbound_hooks() {
    return this.scoped_client.workflow_inbound_hooks;
  }

  get workflow_inbound_requests() {
    return this.scoped_client.workflow_inbound_requests;
  }

  get workflow_secrets() {
    return this.scoped_client.workflow_secrets;
  }

  get workflow_mailboxes() {
    return this.scoped_client.workflow_mailboxes;
  }

  get workflow_mailbox_messages() {
    return this.scoped_client.workflow_mailbox_messages;
  }

  get workflow_upload_sessions() {
    return this.scoped_client.workflow_upload_sessions;
  }

  get workflow_tracking_links() {
    return this.scoped_client.workflow_tracking_links;
  }

  get workflow_collections() {
    return this.scoped_client.workflow_collections;
  }

  get workflow_records() {
    return this.scoped_client.workflow_records;
  }

  get workflow_outbox() {
    return this.scoped_client.workflow_outbox;
  }

  get workflow_approval_gates() {
    return this.scoped_client.workflow_approval_gates;
  }

  get document_templates() {
    return this.scoped_client.document_templates;
  }

  get document_template_versions() {
    return this.scoped_client.document_template_versions;
  }

  get issued_documents() {
    return this.scoped_client.issued_documents;
  }

  get signature_requests() {
    return this.scoped_client.signature_requests;
  }

  get signature_signers() {
    return this.scoped_client.signature_signers;
  }

  get signature_evidence_events() {
    return this.scoped_client.signature_evidence_events;
  }

  get document_checks() {
    return this.scoped_client.document_checks;
  }

  get document_file_profiles() {
    return this.scoped_client.document_file_profiles;
  }

  get document_retention_policies() {
    return this.scoped_client.document_retention_policies;
  }

  get document_purge_runs() {
    return this.scoped_client.document_purge_runs;
  }

  get document_purge_items() {
    return this.scoped_client.document_purge_items;
  }

  get workflow_ai_usage() {
    return this.scoped_client.workflow_ai_usage;
  }

  get workflow_ai_summaries() {
    return this.scoped_client.workflow_ai_summaries;
  }

  get workflow_entry_claims() {
    return this.scoped_client.workflow_entry_claims;
  }

  get workflow_usage_counters() {
    return this.scoped_client.workflow_usage_counters;
  }

  get workflow_audit_log() {
    return this.scoped_client.workflow_audit_log;
  }

  get workflow_exports() {
    return this.scoped_client.workflow_exports;
  }

  get stored_files() {
    return this.scoped_client.stored_files;
  }

  get dossiers() {
    return this.scoped_client.dossiers;
  }

  get dossier_items() {
    return this.scoped_client.dossier_items;
  }

  get workflow_instance_comments() {
    return this.scoped_client.workflow_instance_comments;
  }

  get workflow_public_links() {
    return this.scoped_client.workflow_public_links;
  }

  // CRM (PLAN-CRM §2.3)
  get crm_conversations() {
    return this.scoped_client.crm_conversations;
  }

  get crm_messages() {
    return this.scoped_client.crm_messages;
  }

  get crm_message_events() {
    return this.scoped_client.crm_message_events;
  }

  get crm_message_attachments() {
    return this.scoped_client.crm_message_attachments;
  }

  get crm_email_mailboxes() {
    return this.scoped_client.crm_email_mailboxes;
  }

  get crm_tags() {
    return this.scoped_client.crm_tags;
  }

  get crm_customer_tags() {
    return this.scoped_client.crm_customer_tags;
  }

  get crm_segment_members() {
    return this.scoped_client.crm_segment_members;
  }

  get crm_segment_member_events() {
    return this.scoped_client.crm_segment_member_events;
  }

  get crm_segments() {
    return this.scoped_client.crm_segments;
  }

  get crm_pipelines() {
    return this.scoped_client.crm_pipelines;
  }

  get crm_pipeline_stages() {
    return this.scoped_client.crm_pipeline_stages;
  }

  get crm_stage_templates() {
    return this.scoped_client.crm_stage_templates;
  }

  get crm_opportunities() {
    return this.scoped_client.crm_opportunities;
  }

  get crm_tasks() {
    return this.scoped_client.crm_tasks;
  }

  get crm_task_assignees() {
    return this.scoped_client.crm_task_assignees;
  }

  get crm_opportunity_assignees() {
    return this.scoped_client.crm_opportunity_assignees;
  }

  get crm_opportunity_products() {
    return this.scoped_client.crm_opportunity_products;
  }

  get crm_opportunity_attachments() {
    return this.scoped_client.crm_opportunity_attachments;
  }

  get crm_pipeline_user_prefs() {
    return this.scoped_client.crm_pipeline_user_prefs;
  }

  get user_reminders() {
    return this.scoped_client.user_reminders;
  }

  // QUI-1197 — módulo Pagos / asistente de validación de pagos.
  get payment_assistant_settings() {
    return this.scoped_client.payment_assistant_settings;
  }

  get payment_assistant_destination_accounts() {
    return this.scoped_client.payment_assistant_destination_accounts;
  }

  get payment_disclaimer_acceptances() {
    return this.scoped_client.payment_disclaimer_acceptances;
  }

  get bank_payment_notices() {
    return this.scoped_client.bank_payment_notices;
  }

  get bank_payment_notice_uses() {
    return this.scoped_client.bank_payment_notice_uses;
  }

  get payment_notice_source_stores() {
    return this.scoped_client.payment_notice_source_stores;
  }

  get payment_validation_records() {
    return this.scoped_client.payment_validation_records;
  }

  get payment_validation_events() {
    return this.scoped_client.payment_validation_events;
  }

  get payment_order_finishes() {
    return this.scoped_client.payment_order_finishes;
  }

  get payment_assistant_ai_usage() {
    return this.scoped_client.payment_assistant_ai_usage;
  }

  get payment_ai_analyses() {
    return this.scoped_client.payment_ai_analyses;
  }

  get payment_receipt_fingerprints() {
    return this.scoped_client.payment_receipt_fingerprints;
  }

  get payment_checks() {
    return this.scoped_client.payment_checks;
  }

  get payment_blocked_attempts() {
    return this.scoped_client.payment_blocked_attempts;
  }

  get crm_notes() {
    return this.scoped_client.crm_notes;
  }

  get crm_campaigns() {
    return this.scoped_client.crm_campaigns;
  }

  get crm_message_templates() {
    return this.scoped_client.crm_message_templates;
  }

  get crm_quick_replies() {
    return this.scoped_client.crm_quick_replies;
  }

  get crm_ad_campaigns() {
    return this.scoped_client.crm_ad_campaigns;
  }

  get crm_ads() {
    return this.scoped_client.crm_ads;
  }

  get crm_ad_chats() {
    return this.scoped_client.crm_ad_chats;
  }

  get crm_consent_events() {
    return this.scoped_client.crm_consent_events;
  }

  get crm_conversation_agent_state() {
    return this.scoped_client.crm_conversation_agent_state;
  }

  get template_versions() {
    return this.scoped_client.template_versions;
  }

  // Subscription models
  get store_business_hours() {
    return this.scoped_client.store_business_hours;
  }

  get store_subscriptions() {
    return this.scoped_client.store_subscriptions;
  }

  get subscription_invoices() {
    return this.scoped_client.subscription_invoices;
  }

  get subscription_payments() {
    return this.scoped_client.subscription_payments;
  }

  get subscription_events() {
    return this.scoped_client.subscription_events;
  }

  // Price Tiers (multi-tarifa)
  get price_tiers() {
    return this.scoped_client.price_tiers;
  }

  // Hospitality Suite (H0.2)
  get lodging_unit_types() {
    return this.scoped_client.lodging_unit_types;
  }

  get lodging_units() {
    return this.scoped_client.lodging_units;
  }

  // Hospitality Suite (H1.1)
  get lodging_reservations() {
    return this.scoped_client.lodging_reservations;
  }

  get lodging_reservation_rooms() {
    return this.scoped_client.lodging_reservation_rooms;
  }

  get lodging_room_nights() {
    return this.scoped_client.lodging_room_nights;
  }

  get lodging_reservation_events() {
    return this.scoped_client.lodging_reservation_events;
  }

  // Hospitality Suite (H8.2)
  get lodging_guest_message_logs() {
    return this.scoped_client.lodging_guest_message_logs;
  }

  // Hospitality Suite (H8.4)
  get lodging_key_handovers() {
    return this.scoped_client.lodging_key_handovers;
  }

  get lodging_compliance_submissions() {
    return this.scoped_client.lodging_compliance_submissions;
  }

  get lodging_compliance_credentials() {
    return this.scoped_client.lodging_compliance_credentials;
  }

  // Hospitality Suite (H2.1)
  get lodging_rate_plans() {
    return this.scoped_client.lodging_rate_plans;
  }

  get lodging_rate_prices() {
    return this.scoped_client.lodging_rate_prices;
  }

  get lodging_seasons() {
    return this.scoped_client.lodging_seasons;
  }

  get lodging_restrictions() {
    return this.scoped_client.lodging_restrictions;
  }

  // Hospitality Suite (H2.4)
  get lodging_cancellation_policies() {
    return this.scoped_client.lodging_cancellation_policies;
  }

  // Hospitality Suite (H2.5)
  get lodging_allotments() {
    return this.scoped_client.lodging_allotments;
  }

  // Hospitality Suite (H3.1)
  get lodging_guests() {
    return this.scoped_client.lodging_guests;
  }

  // Hospitality Suite (H3.2)
  get lodging_folios() {
    return this.scoped_client.lodging_folios;
  }

  // Hospitality Suite (H3.5)
  get lodging_deposits() {
    return this.scoped_client.lodging_deposits;
  }

  // Hospitality Suite (H3.6)
  get lodging_room_charges() {
    return this.scoped_client.lodging_room_charges;
  }

  // Hospitality Suite (H5.2)
  get lodging_housekeeping_tasks() {
    return this.scoped_client.lodging_housekeeping_tasks;
  }

  // Hospitality Suite (H5.3)
  get lodging_inventory_blocks() {
    return this.scoped_client.lodging_inventory_blocks;
  }

  // Hospitality Suite (H6.2)
  get lodging_ical_imports() {
    return this.scoped_client.lodging_ical_imports;
  }

  get lodging_reservation_payments() {
    return this.scoped_client.lodging_reservation_payments;
  }

  // Hospitality Suite (H7.1)
  get lodging_night_audits() {
    return this.scoped_client.lodging_night_audits;
  }

  get product_price_tier_overrides() {
    return this.scoped_client.product_price_tier_overrides;
  }

  get product_price_tier_assignments() {
    return this.scoped_client.product_price_tier_assignments;
  }

  /** QUI-978 — UoMs de venta (principal + adicionales), scope vía product. */
  get product_sale_uoms() {
    return this.scoped_client.product_sale_uoms;
  }

  // ===== Restaurant Suite Foundation (Fase A) =====
  get recipes() {
    return this.scoped_client.recipes;
  }

  get recipe_items() {
    return this.scoped_client.recipe_items;
  }

  get production_orders() {
    return this.scoped_client.production_orders;
  }

  // ===== Manufacturing module (MVP) =====
  get production_order_lines() {
    return this.scoped_client.production_order_lines;
  }

  get manufacturing_settings() {
    return this.scoped_client.manufacturing_settings;
  }

  get store_sequences() {
    return this.scoped_client.store_sequences;
  }

  get manufacturing_plants() {
    return this.scoped_client.manufacturing_plants;
  }

  get manufacturing_plant_users() {
    return this.scoped_client.manufacturing_plant_users;
  }

  get production_order_outputs() {
    return this.scoped_client.production_order_outputs;
  }

  get production_order_output_lines() {
    return this.scoped_client.production_order_output_lines;
  }

  // ===== Pedidos programados + adiciones =====
  get fulfillment_schedule_exceptions() {
    return this.scoped_client.fulfillment_schedule_exceptions;
  }

  get order_fulfillment_schedules() {
    return this.scoped_client.order_fulfillment_schedules;
  }

  get order_fulfillment_changes() {
    return this.scoped_client.order_fulfillment_changes;
  }

  get scheduled_order_reminder_logs() {
    return this.scoped_client.scheduled_order_reminder_logs;
  }

  get credit_installment_reminder_logs() {
    return this.scoped_client.credit_installment_reminder_logs;
  }

  get product_option_groups() {
    return this.scoped_client.product_option_groups;
  }

  get product_options() {
    return this.scoped_client.product_options;
  }

  get product_option_group_assignments() {
    return this.scoped_client.product_option_group_assignments;
  }

  get order_item_options() {
    return this.scoped_client.order_item_options;
  }

  get tables() {
    return this.scoped_client.tables;
  }

  get order_financial_splits() {
    return this.scoped_client.order_financial_splits;
  }

  get order_financial_accounts() {
    return this.scoped_client.order_financial_accounts;
  }

  get order_financial_lines() {
    return this.scoped_client.order_financial_lines;
  }

  get order_financial_line_taxes() {
    return this.scoped_client.order_financial_line_taxes;
  }

  // Plan order-truth-and-invoice-tz, paso 4/5: historial veraz de orden.
  // Escrito únicamente por OrderHistoryService, casi siempre dentro de una
  // transacción (tx sin scope: ver OrderHistoryService.record).
  get order_events() {
    return this.scoped_client.order_events;
  }

  get table_sessions() {
    return this.scoped_client.table_sessions;
  }

  get kitchen_tickets() {
    return this.scoped_client.kitchen_tickets;
  }

  get kitchen_ticket_items() {
    return this.scoped_client.kitchen_ticket_items;
  }

  get menus() {
    return this.scoped_client.menus;
  }

  get menu_sections() {
    return this.scoped_client.menu_sections;
  }

  get menu_section_items() {
    return this.scoped_client.menu_section_items;
  }

  get menu_availability_windows() {
    return this.scoped_client.menu_availability_windows;
  }

  // ===== Membership core (generalized) — scoped getters =====
  get membership_plans() {
    return this.scoped_client.membership_plans;
  }

  get memberships() {
    return this.scoped_client.memberships;
  }

  get membership_profiles() {
    return this.scoped_client.membership_profiles;
  }

  get membership_access_credentials() {
    return this.scoped_client.membership_access_credentials;
  }

  get membership_access_logs() {
    return this.scoped_client.membership_access_logs;
  }

  get membership_access_occupancy() {
    return this.scoped_client.membership_access_occupancy;
  }

  // Print Formats Hub
  get store_print_format_configs() {
    return this.scoped_client.store_print_format_configs;
  }

  get print_templates() {
    return this.baseClient.print_templates;
  }

  // ===== CRM Landing (QUI-719) — scoped getter =====
  get crm_landing_pages() {
    return this.scoped_client.crm_landing_pages;
  }

  // ===== Apps (odd/tasks/apps-module.md) — scoped getter =====
  get store_apps() {
    return this.scoped_client.store_apps;
  }

  // ===== Apps media (docs/apps/apps-customization-plan.md F1.1) — scoped getter =====
  get store_app_media() {
    return this.scoped_client.store_app_media;
  }

  // ===== Vendix Print =====
  get print_agents() {
    return this.scoped_client.print_agents;
  }

  get print_printers() {
    return this.scoped_client.print_printers;
  }

  get print_routes() {
    return this.scoped_client.print_routes;
  }

  get print_sheet_routes() {
    return this.scoped_client.print_sheet_routes;
  }

  get print_jobs() {
    return this.scoped_client.print_jobs;
  }

  get kitchen_print_tasks() {
    return this.scoped_client.kitchen_print_tasks;
  }

  get kitchen_print_devices() {
    return this.scoped_client.kitchen_print_devices;
  }

  // Email reception remains scoped to the operational tenant, not a shared NIT.
  get document_reception_email_inboxes() {
    return this.scoped_client.document_reception_email_inboxes;
  }

  get document_reception_email_messages() {
    return this.scoped_client.document_reception_email_messages;
  }

  /**
   * Escape hatch to the UNSCOPED base client. There is NO automatic tenant
   * scoping here: every query MUST carry an explicit `store_id` predicate.
   * Use only for cross-scope/global reads or models without a scoped getter.
   */
  withoutScope() {
    return this.baseClient;
  }

  // Tarjeta de fidelidad (QUI-1492)
  get store_loyalty_settings() {
    return this.scoped_client.store_loyalty_settings;
  }

  get loyalty_programs() {
    return this.scoped_client.loyalty_programs;
  }

  get loyalty_program_versions() {
    return this.scoped_client.loyalty_program_versions;
  }

  get loyalty_program_items() {
    return this.scoped_client.loyalty_program_items;
  }

  get loyalty_program_stores() {
    return this.scoped_client.loyalty_program_stores;
  }

  get loyalty_program_store_items() {
    return this.scoped_client.loyalty_program_store_items;
  }

  get loyalty_accounts() {
    return this.scoped_client.loyalty_accounts;
  }

  get loyalty_cards() {
    return this.scoped_client.loyalty_cards;
  }

  get loyalty_card_orders() {
    return this.scoped_client.loyalty_card_orders;
  }

  get loyalty_ledger() {
    return this.scoped_client.loyalty_ledger;
  }

  get loyalty_evaluations() {
    return this.scoped_client.loyalty_evaluations;
  }

  get loyalty_rewards() {
    return this.scoped_client.loyalty_rewards;
  }

  get loyalty_passes() {
    return this.scoped_client.loyalty_passes;
  }

  get loyalty_benefits() {
    return this.scoped_client.loyalty_benefits;
  }

  get loyalty_benefit_accounts() {
    return this.scoped_client.loyalty_benefit_accounts;
  }

  get loyalty_notices() {
    return this.scoped_client.loyalty_notices;
  }

  // Global tables (no store scoping)
  get platform_settings() {
    return this.baseClient.platform_settings;
  }

  get default_templates() {
    return this.baseClient.default_templates;
  }

  override $transaction(arg: any, options?: any) {
    return this.scoped_client.$transaction(arg, options);
  }
}
