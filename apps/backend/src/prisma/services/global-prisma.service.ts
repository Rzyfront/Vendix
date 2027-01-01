import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { BasePrismaService } from '../base/base-prisma.service';

@Injectable()
export class GlobalPrismaService extends BasePrismaService {
  // Global service provides access to ALL models without any scoping
  // This is used for superadmin operations that need cross-tenant access

  /**
   * Runs a tagged SQL query on the deliberately unscoped global client.
   * Every caller must include and validate explicit organization/entity/store
   * predicates where the queried data is tenant-owned.
   */
  $queryRaw<T = unknown>(query: Prisma.Sql): Promise<T> {
    return this.baseClient.$queryRaw<T>(query);
  }

  // Organization-scoped models (accessible without scoping in global service)
  get users() {
    return this.baseClient.users;
  }

  get stores() {
    return this.baseClient.stores;
  }

  // API keys: the `/api/v1` guard resolves a key BEFORE any tenant context
  // exists, so it must read the unscoped table (lookup by key_hash only).
  get store_api_keys() {
    return this.baseClient.store_api_keys;
  }

  // `/api/v1` idempotency rows carry their own store_id and are always queried
  // with it explicitly (store of the API key).
  get api_v1_idempotency_keys() {
    return this.baseClient.api_v1_idempotency_keys;
  }

  // `/api/v1/payroll-documents` rows: same rule, always queried with the
  // store (and environment) of the API key.
  get api_v1_payroll_documents() {
    return this.baseClient.api_v1_payroll_documents;
  }

  // Vendix Print: the agent guard resolves a token BEFORE any tenant context
  // exists (lookup by token_hash only); the sweep job visits every store.
  get print_agents() {
    return this.baseClient.print_agents;
  }

  get print_jobs() {
    return this.baseClient.print_jobs;
  }

  // QUI-1484: el repaso de comandas recorre todas las tiendas.
  get kitchen_print_tasks() {
    return this.baseClient.kitchen_print_tasks;
  }

  /** Copias públicas de imágenes: se consultan por ruta de S3, sin tienda. */
  get public_image_sizes() {
    return this.baseClient.public_image_sizes;
  }

  /** Fotos subidas y aún sin guardar: la limpieza nocturna las revisa. */
  get unsaved_image_uploads() {
    return this.baseClient.unsaved_image_uploads;
  }

  get suppliers() {
    return this.baseClient.suppliers;
  }

  get domain_settings() {
    return this.baseClient.domain_settings;
  }

  /** Apps: public product page and its sitemap read published rows by store. */
  get store_apps() {
    return this.baseClient.store_apps;
  }

  /**
   * Apps · biblioteca de medios: el endpoint público resuelve la imagen por id
   * (sin contexto de tienda), así que necesita el cliente global.
   */
  get store_app_media() {
    return this.baseClient.store_app_media;
  }

  /**
   * Apps · landing page (Fase 6): the public read and the sitemap check that
   * the landing still has published content, by store_id.
   */
  get crm_landing_pages() {
    return this.baseClient.crm_landing_pages;
  }

  get domain_roots() {
    return this.baseClient.domain_roots;
  }

  get domain_blocklist() {
    return this.baseClient.domain_blocklist;
  }

  get addresses() {
    return this.baseClient.addresses;
  }

  get audit_logs() {
    return this.baseClient.audit_logs;
  }

  // Store-scoped models (accessible without scoping in global service)
  get store_users() {
    return this.baseClient.store_users;
  }

  get store_settings() {
    return this.baseClient.store_settings;
  }

  get inventory_locations() {
    return this.baseClient.inventory_locations;
  }

  get inventory_batches() {
    return this.baseClient.inventory_batches;
  }

  get inventory_serial_numbers() {
    return this.baseClient.inventory_serial_numbers;
  }

  get stock_reservations() {
    return this.baseClient.stock_reservations;
  }

  get purchase_orders() {
    return this.baseClient.purchase_orders;
  }

  get purchase_vat_contributions() {
    return this.baseClient.purchase_vat_contributions;
  }

  get purchase_order_items() {
    return this.baseClient.purchase_order_items;
  }

  get sales_orders() {
    return this.baseClient.sales_orders;
  }

  get sales_order_items() {
    return this.baseClient.sales_order_items;
  }

  get stock_transfers() {
    return this.baseClient.stock_transfers;
  }

  get stock_transfer_items() {
    return this.baseClient.stock_transfer_items;
  }

  get stock_transfer_events() {
    return this.baseClient.stock_transfer_events;
  }

  get return_orders() {
    return this.baseClient.return_orders;
  }

  get return_order_items() {
    return this.baseClient.return_order_items;
  }

  get categories() {
    return this.baseClient.categories;
  }

  get products() {
    return this.baseClient.products;
  }

  get tax_rates() {
    return this.baseClient.tax_rates;
  }

  get orders() {
    return this.baseClient.orders;
  }

  get payments() {
    return this.baseClient.payments;
  }

  get store_payment_methods() {
    return this.baseClient.store_payment_methods;
  }

  get product_categories() {
    return this.baseClient.product_categories;
  }

  get product_images() {
    return this.baseClient.product_images;
  }

  get product_tax_assignments() {
    return this.baseClient.product_tax_assignments;
  }

  get product_variants() {
    return this.baseClient.product_variants;
  }

  get refund_items() {
    return this.baseClient.refund_items;
  }

  get refunds() {
    return this.baseClient.refunds;
  }

  get reviews() {
    return this.baseClient.reviews;
  }
  get order_reviews() {
    return this.baseClient.order_reviews;
  }

  get user_settings() {
    return this.baseClient.user_settings;
  }

  get user_sessions() {
    return this.baseClient.user_sessions;
  }

  get tax_categories() {
    return this.baseClient.tax_categories;
  }

  get email_verification_tokens() {
    return this.baseClient.email_verification_tokens;
  }

  get refresh_tokens() {
    return this.baseClient.refresh_tokens;
  }

  get roles() {
    return this.baseClient.roles;
  }

  get user_roles() {
    return this.baseClient.user_roles;
  }

  get password_reset_tokens() {
    return this.baseClient.password_reset_tokens;
  }

  get permissions() {
    return this.baseClient.permissions;
  }

  get role_permissions() {
    return this.baseClient.role_permissions;
  }

  get stock_levels() {
    return this.baseClient.stock_levels;
  }

  get inventory_adjustments() {
    return this.baseClient.inventory_adjustments;
  }

  get supplier_products() {
    return this.baseClient.supplier_products;
  }

  get inventory_movements() {
    return this.baseClient.inventory_movements;
  }

  get inventory_transactions() {
    return this.baseClient.inventory_transactions;
  }

  get login_attempts() {
    return this.baseClient.login_attempts;
  }

  get order_items() {
    return this.baseClient.order_items;
  }

  get order_item_taxes() {
    return this.baseClient.order_item_taxes;
  }

  get organization_settings() {
    return this.baseClient.organization_settings;
  }

  // Global models (no scoping ever applied)
  get organizations() {
    return this.baseClient.organizations;
  }

  // QUI-1081: historial append-only del onboarding fiscal. Lo escribe el
  // listener (también desde jobs, sin contexto de tienda) con organization_id
  // y store_id explícitos.
  get fiscal_onboarding_events() {
    return this.baseClient.fiscal_onboarding_events;
  }

  get subscription_plans() {
    return this.baseClient.subscription_plans;
  }

  get subscription_terms_acceptances() {
    return this.baseClient.subscription_terms_acceptances;
  }

  // Units of Measure catalog (Fase UoM). Global read-only data — same
  // rationale as `countries` / `currencies` / `brands`. See
  // uom-display.helper.ts and the units_of_measure migration.
  get units_of_measure() {
    return this.baseClient.units_of_measure;
  }

  get currencies() {
    return this.baseClient.currencies;
  }

  get brands() {
    return this.baseClient.brands;
  }

  get system_payment_methods() {
    return this.baseClient.system_payment_methods;
  }

  get organization_payment_policies() {
    return this.baseClient.organization_payment_policies;
  }

  // Ecommerce models
  get carts() {
    return this.baseClient.carts;
  }

  get cart_items() {
    return this.baseClient.cart_items;
  }

  get wishlists() {
    return this.baseClient.wishlists;
  }

  get wishlist_items() {
    return this.baseClient.wishlist_items;
  }

  // Default templates
  get default_templates() {
    return this.baseClient.default_templates;
  }

  // Shipping & Logistics models
  get shipping_methods() {
    return this.baseClient.shipping_methods;
  }

  get shipping_zones() {
    return this.baseClient.shipping_zones;
  }

  get shipping_rates() {
    return this.baseClient.shipping_rates;
  }

  get legal_documents() {
    return this.baseClient.legal_documents;
  }

  get document_acceptances() {
    return this.baseClient.document_acceptances;
  }

  get expenses() {
    return this.baseClient.expenses;
  }

  get expense_categories() {
    return this.baseClient.expense_categories;
  }

  // Notifications models
  get notifications() {
    return this.baseClient.notifications;
  }

  get notification_subscriptions() {
    return this.baseClient.notification_subscriptions;
  }

  get push_subscriptions() {
    return this.baseClient.push_subscriptions;
  }

  // QUI-658 — Web Push of the super-admin platform feed (no store).
  get platform_push_subscriptions() {
    return this.baseClient.platform_push_subscriptions;
  }

  // Outbox de entregas de avisos personales y disparos programados: los usan
  // el despachador y los crons sin contexto de tienda. Cada fila nombra su
  // tienda y toda consulta debe filtrar por ella explícitamente.
  get notification_deliveries() {
    return this.baseClient.notification_deliveries;
  }

  // QUI-1380: WhatsApp propio de Vendix. Sin scope: cada lectura de una
  // tienda filtra `store_id` de forma explícita.
  get platform_whatsapp_links() {
    return this.baseClient.platform_whatsapp_links;
  }

  get platform_whatsapp_link_codes() {
    return this.baseClient.platform_whatsapp_link_codes;
  }

  get platform_whatsapp_consents() {
    return this.baseClient.platform_whatsapp_consents;
  }

  get platform_whatsapp_messages() {
    return this.baseClient.platform_whatsapp_messages;
  }

  get platform_whatsapp_approvals() {
    return this.baseClient.platform_whatsapp_approvals;
  }

  get platform_whatsapp_preferences() {
    return this.baseClient.platform_whatsapp_preferences;
  }

  get platform_whatsapp_store_settings() {
    return this.baseClient.platform_whatsapp_store_settings;
  }

  get store_mcp_settings() {
    return this.baseClient.store_mcp_settings;
  }

  get mcp_activity() {
    return this.baseClient.mcp_activity;
  }

  get mcp_change_requests() {
    return this.baseClient.mcp_change_requests;
  }

  get mcp_oauth_clients() {
    return this.baseClient.mcp_oauth_clients;
  }

  get mcp_oauth_records() {
    return this.baseClient.mcp_oauth_records;
  }

  get platform_whatsapp_usage() {
    return this.baseClient.platform_whatsapp_usage;
  }

  get platform_whatsapp_templates() {
    return this.baseClient.platform_whatsapp_templates;
  }

  // QUI-1124: el recordatorio de rutas pendientes corre sin contexto y
  // filtra siempre por `store_id` explícito.
  get dispatch_routes() {
    return this.baseClient.dispatch_routes;
  }

  get scheduled_reminders() {
    return this.baseClient.scheduled_reminders;
  }

  get notification_sounds() {
    return this.baseClient.notification_sounds;
  }

  // Booking models
  get bookings() {
    return this.baseClient.bookings;
  }

  get service_providers() {
    return this.baseClient.service_providers;
  }

  get provider_services() {
    return this.baseClient.provider_services;
  }

  get provider_schedules() {
    return this.baseClient.provider_schedules;
  }

  get provider_exceptions() {
    return this.baseClient.provider_exceptions;
  }

  // Support models
  get support_tickets() {
    return this.baseClient.support_tickets;
  }

  // QUI-1010 — bot de monitoreo (registro de plataforma, sin tenant).
  get platform_alerts() {
    return this.baseClient.platform_alerts;
  }

  get support_attachments() {
    return this.baseClient.support_attachments;
  }

  get support_comments() {
    return this.baseClient.support_comments;
  }

  get support_status_history() {
    return this.baseClient.support_status_history;
  }

  get support_notifications() {
    return this.baseClient.support_notifications;
  }

  // AI Engine models
  get ai_engine_configs() {
    return this.baseClient.ai_engine_configs;
  }

  get ai_api_keys() {
    return this.baseClient.ai_api_keys;
  }

  get ai_engine_applications() {
    return this.baseClient.ai_engine_applications;
  }

  get ai_agents() {
    return this.baseClient.ai_agents;
  }

  get ai_engine_logs() {
    return this.baseClient.ai_engine_logs;
  }

  get ai_conversations() {
    return this.baseClient.ai_conversations;
  }

  get ai_messages() {
    return this.baseClient.ai_messages;
  }

  get ai_knowledge_documents() {
    return this.baseClient.ai_knowledge_documents;
  }

  get ai_embeddings() {
    return this.baseClient.ai_embeddings;
  }

  // Sin scoping: lo usa el worker de la cola `ai-agent`, que corre fuera de
  // cualquier request y por tanto sin contexto ALS de tienda. El filtro por
  // `store_id` lo pone explícitamente quien consulta desde ahí.
  get ai_attachments() {
    return this.baseClient.ai_attachments;
  }

  // System telemetry writer supplies explicit immutable tenant/system scope.
  get ai_agent_trace_spans() {
    return this.baseClient.ai_agent_trace_spans;
  }

  // System sink only. Tenant access uses SandboxAuditRepository's org/store/user
  // predicates, never a generic store/org delegate (which lacks owner ACL).
  // F system-only curated publication and private metering sink.
  get ai_agent_recipes() {
    return this.baseClient.ai_agent_recipes;
  }
  get ai_agent_recipe_events() {
    return this.baseClient.ai_agent_recipe_events;
  }

  // Sin scoping: lo usa el job de reintento de S3, que corre sin contexto de
  // tienda. Filtra por la propia fila de la constancia.
  get ai_conversation_purges() {
    return this.baseClient.ai_conversation_purges;
  }

  // F4 T31: sin scoping. Solo para el borrado de una conversación (filtra por
  // source_conversation_id de la propia constancia) y tareas de sistema; el
  // tráfico de la tienda va por StorePrismaService.ai_agent_memories.
  get ai_agent_memories() {
    return this.baseClient.ai_agent_memories;
  }

  // F4 T32–T33: skills de Vex (contenido global administrado en superadmin).
  get ai_voice_profiles() {
    return this.baseClient.ai_voice_profiles;
  }

  get ai_agent_skills() {
    return this.baseClient.ai_agent_skills;
  }

  get ai_agent_skill_versions() {
    return this.baseClient.ai_agent_skill_versions;
  }

  // F4 T27: series de videos y progreso de aprendizaje (contenido global; el
  // progreso se filtra por user_id en el servicio).
  get video_series() {
    return this.baseClient.video_series;
  }

  get video_series_items() {
    return this.baseClient.video_series_items;
  }

  get user_learning_progress() {
    return this.baseClient.user_learning_progress;
  }

  // QUI-1503: rutas por diapositivas. Solo Global a propósito: los comentarios se
  // comparten entre tiendas y lo de cada persona se filtra por `learner_id`, que
  // LearnerService resuelve con la persona y la tienda de la sesión.
  get learning_route_slides() {
    return this.baseClient.learning_route_slides;
  }

  get learning_route_versions() {
    return this.baseClient.learning_route_versions;
  }

  get learning_route_media() {
    return this.baseClient.learning_route_media;
  }

  get learning_route_media_requests() {
    return this.baseClient.learning_route_media_requests;
  }

  get learning_learners() {
    return this.baseClient.learning_learners;
  }

  get learning_route_progress() {
    return this.baseClient.learning_route_progress;
  }

  get learning_route_exam_results() {
    return this.baseClient.learning_route_exam_results;
  }

  get learning_route_ratings() {
    return this.baseClient.learning_route_ratings;
  }

  get learning_route_comments() {
    return this.baseClient.learning_route_comments;
  }

  get learning_route_questions() {
    return this.baseClient.learning_route_questions;
  }

  get ai_agent_script_runs() {
    return this.baseClient.ai_agent_script_runs;
  }

  get ai_agent_tasks() {
    return this.baseClient.ai_agent_tasks;
  }

  // Help Center models (global - no scoping)
  get help_article_categories() {
    return this.baseClient.help_article_categories;
  }

  get help_articles() {
    return this.baseClient.help_articles;
  }

  // Video Library models (global - no scoping)
  get video_categories() {
    return this.baseClient.video_categories;
  }

  get videos() {
    return this.baseClient.videos;
  }

  // Layaway models
  get layaway_plans() {
    return this.baseClient.layaway_plans;
  }

  // Qué planes separe cargó hoy el importador: lo leen los trabajos de
  // separados, que recorren todas las tiendas.
  get import_run_items() {
    return this.baseClient.import_run_items;
  }

  get layaway_installments() {
    return this.baseClient.layaway_installments;
  }

  get layaway_payments() {
    return this.baseClient.layaway_payments;
  }

  // Fixed Assets models
  get fixed_asset_categories() {
    return this.baseClient.fixed_asset_categories;
  }

  get fixed_assets() {
    return this.baseClient.fixed_assets;
  }

  get depreciation_entries() {
    return this.baseClient.depreciation_entries;
  }

  // Invoicing models
  get invoices() {
    return this.baseClient.invoices;
  }

  /** QUI-580 — the reminder due job resolves quotation links (explicit store predicate). */
  get quotations() {
    return this.baseClient.quotations;
  }

  get accounting_entries() {
    return this.baseClient.accounting_entries;
  }

  get accounting_entry_lines() {
    return this.baseClient.accounting_entry_lines;
  }

  get fiscal_periods() {
    return this.baseClient.fiscal_periods;
  }

  get employees() {
    return this.baseClient.employees;
  }

  get payroll_runs() {
    return this.baseClient.payroll_runs;
  }

  get payroll_settlements() {
    return this.baseClient.payroll_settlements;
  }

  get uvt_values() {
    return this.baseClient.uvt_values;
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

  get fiscal_status_audit_log() {
    return (this.baseClient as any).fiscal_status_audit_log;
  }

  get invoice_items() {
    return this.baseClient.invoice_items;
  }

  // Escritura de entrega de factura (E.10) — usada por los DOS caminos de
  // correo con adjunto: el reenvío de conveniencia (E.6, alcance de tienda,
  // vía StorePrismaService.withoutScope()) y la entrega primaria disparada
  // por evento interno en notifications-events.listener.ts. Getter
  // deliberadamente sin scope, igual que el resto de esta clase: los IDs que
  // se escriben salen de una fila de `invoices` ya cargada por el llamador,
  // nunca de un parámetro de petición sin verificar.
  get invoice_delivery_events() {
    return this.baseClient.invoice_delivery_events;
  }

  get fiscal_transmissions() {
    return this.baseClient.fiscal_transmissions;
  }

  get fiscal_evidences() {
    return this.baseClient.fiscal_evidences;
  }

  get fiscal_obligations() {
    return this.baseClient.fiscal_obligations;
  }

  get tax_declaration_drafts() {
    return this.baseClient.tax_declaration_drafts;
  }

  get tax_declaration_lines() {
    return this.baseClient.tax_declaration_lines;
  }

  get fiscal_close_sessions() {
    return this.baseClient.fiscal_close_sessions;
  }

  get fiscal_close_checks() {
    return this.baseClient.fiscal_close_checks;
  }

  get fiscal_rule_sets() {
    return this.baseClient.fiscal_rule_sets;
  }

  get fiscal_operation_events() {
    return this.baseClient.fiscal_operation_events;
  }

  get bank_reconciliations() {
    return this.baseClient.bank_reconciliations;
  }

  get inventory_valuation_snapshots() {
    return this.baseClient.inventory_valuation_snapshots;
  }

  get withholding_calculations() {
    return this.baseClient.withholding_calculations;
  }

  get withholding_concepts() {
    return this.baseClient.withholding_concepts;
  }

  get exogenous_reports() {
    return this.baseClient.exogenous_reports;
  }

  // FF1 (RF2.1, RF4.1): configuración de formatos de exógena por año. Las
  // plantillas son globales; las copias se filtran siempre por organización y
  // entidad fiscal en `ExogenousConfigService` (RF0.2).
  get exogenous_format_templates() {
    return this.baseClient.exogenous_format_templates;
  }

  get exogenous_concept_templates() {
    return this.baseClient.exogenous_concept_templates;
  }

  get exogenous_configs() {
    return this.baseClient.exogenous_configs;
  }

  get exogenous_config_rules() {
    return this.baseClient.exogenous_config_rules;
  }

  get exogenous_config_audit() {
    return this.baseClient.exogenous_config_audit;
  }

  // FF2 (RF0.2): el motor de la exógena lee el plan de cuentas y la nómina
  // de UNA entidad fiscal, siempre con organization_id y accounting_entity_id
  // explícitos en `ExogenousEngineService` (nunca withoutScope()).
  get chart_of_accounts() {
    return this.baseClient.chart_of_accounts;
  }

  get payroll_items() {
    return this.baseClient.payroll_items;
  }

  // ICA Municipal Rates (global - no scoping)
  get ica_municipal_rates() {
    return this.baseClient.ica_municipal_rates;
  }

  // Invoice retry queue
  get invoice_retry_queue() {
    return this.baseClient.invoice_retry_queue;
  }

  // DIAN configurations
  get dian_configurations() {
    return this.baseClient.dian_configurations;
  }

  // QUI-1083 — `FiscalAlertsJob` reads every active numbering resolution
  // across tenants (read-only) to warn about ranges running out.
  get invoice_resolutions() {
    return this.baseClient.invoice_resolutions;
  }

  // Accounts Receivable models
  get accounts_receivable() {
    return this.baseClient.accounts_receivable;
  }

  get ar_payments() {
    return this.baseClient.ar_payments;
  }

  get payment_agreements() {
    return this.baseClient.payment_agreements;
  }

  get agreement_installments() {
    return this.baseClient.agreement_installments;
  }

  // Wallet models
  get wallets() {
    return this.baseClient.wallets;
  }

  get wallet_transactions() {
    return this.baseClient.wallet_transactions;
  }

  // Accounts Payable models
  get accounts_payable() {
    return this.baseClient.accounts_payable;
  }

  get ap_payments_records() {
    return this.baseClient.ap_payments;
  }

  get ap_payment_schedules() {
    return this.baseClient.ap_payment_schedules;
  }

  // Commission models
  get commission_rules() {
    return this.baseClient.commission_rules;
  }

  get commission_calculations() {
    return this.baseClient.commission_calculations;
  }

  // Payroll system defaults (global - no scoping)
  get payroll_system_defaults() {
    return this.baseClient.payroll_system_defaults;
  }

  // Customer Queue
  get customer_queue() {
    return this.baseClient.customer_queue;
  }

  // Email Templates (store_id nullable - system defaults have null)
  get email_templates() {
    return this.baseClient.email_templates;
  }

  get template_assignments() {
    return this.baseClient.template_assignments;
  }

  get store_notification_flows() {
    return this.baseClient.store_notification_flows;
  }

  // QUI-1379 · destinatarios elegidos por la tienda para un aviso y sus envíos
  get cash_registers() {
    return this.baseClient.cash_registers;
  }

  get cash_register_sessions() {
    return this.baseClient.cash_register_sessions;
  }

  get notice_recipients() {
    return this.baseClient.notice_recipients;
  }

  get notice_recipient_deliveries() {
    return this.baseClient.notice_recipient_deliveries;
  }

  // Booking reminder logs
  get booking_reminder_logs() {
    return this.baseClient.booking_reminder_logs;
  }

  // Booking proximity notifications (dedup log for AppointmentProximityJob)
  get proximity_notification_log() {
    return this.baseClient.proximity_notification_log;
  }

  // Per-store business hours (used by availability.service.ts)
  get store_business_hours() {
    return this.baseClient.store_business_hours;
  }

  // Messaging channels
  get messaging_channels() {
    return this.baseClient.messaging_channels;
  }

  // Social Sales Hub
  get social_channels() {
    return this.baseClient.social_channels;
  }

  get social_webhook_events() {
    return this.baseClient.social_webhook_events;
  }

  // CRM: los workers de mensajería (webhook entrante, envío, campañas y
  // sincronización de plantillas) corren sin contexto de tienda y fijan el
  // `store_id` desde el canal resuelto. Sin scope: cada escritura lo nombra.
  get crm_conversations() {
    return this.baseClient.crm_conversations;
  }

  get crm_messages() {
    return this.baseClient.crm_messages;
  }

  // QUI-1198: el registro de correos salientes corre después del envío, sin
  // contexto de tienda (jobs, listeners, consumidor de eventos SES); cada
  // escritura nombra el `store_id` del mensaje.
  get crm_message_events() {
    return this.baseClient.crm_message_events;
  }

  get crm_message_attachments() {
    return this.baseClient.crm_message_attachments;
  }

  // QUI-1198 P6: el buzón de respuestas se resuelve antes del envío y en el
  // consumidor de correo entrante, ambos sin contexto de tienda.
  get crm_email_mailboxes() {
    return this.baseClient.crm_email_mailboxes;
  }

  get crm_campaigns() {
    return this.baseClient.crm_campaigns;
  }

  get crm_ads() {
    return this.baseClient.crm_ads;
  }

  get crm_ad_chats() {
    return this.baseClient.crm_ad_chats;
  }

  get crm_consent_events() {
    return this.baseClient.crm_consent_events;
  }

  get crm_conversation_agent_state() {
    return this.baseClient.crm_conversation_agent_state;
  }

  // QUI-1131: the campaign email renderer (outbound worker, no request) reads
  // the campaign segment name and the token resolver the campaign coupon,
  // both filtered by store_id explicitly.
  get crm_segments() {
    return this.baseClient.crm_segments;
  }

  get coupons() {
    return this.baseClient.coupons;
  }

  get crm_message_templates() {
    return this.baseClient.crm_message_templates;
  }

  // Aviso de tareas vencidas (cron sin contexto de tienda).
  get crm_tasks() {
    return this.baseClient.crm_tasks;
  }

  // QUI-580 — due reminders job (cron without store context). Each row names
  // its store and user; the job only claims and notifies their owner.
  get user_reminders() {
    return this.baseClient.user_reminders;
  }

  // QUI-1395 — a held e-mail goes out only if its step is still open (cron
  // without store context; filtered by store_id explicitly).
  get workflow_tasks() {
    return this.baseClient.workflow_tasks;
  }

  // Subscription / SaaS billing models — global access (no tenant scope)
  // because SaaS billing operations cross stores (cron jobs, listeners,
  // platform-level webhook reconciliation, etc.).
  get store_subscriptions() {
    return this.baseClient.store_subscriptions;
  }

  get subscription_invoices() {
    return this.baseClient.subscription_invoices;
  }

  get subscription_payments() {
    return this.baseClient.subscription_payments;
  }

  get subscription_events() {
    return this.baseClient.subscription_events;
  }

  get subscription_payment_methods() {
    return this.baseClient.subscription_payment_methods;
  }

  // Cuotas de IA T7 — paid AI token top-ups (cross-store reconciliation).
  get store_ai_topups() {
    return this.baseClient.store_ai_topups;
  }

  // QUI-1475 — platform catalog of AI top-up sizes.
  get ai_topup_offers() {
    return this.baseClient.ai_topup_offers;
  }

  // QUI-1531 — rewards given to stores with an active subscription.
  get store_subscription_rewards() {
    return this.baseClient.store_subscription_rewards;
  }

  // QUI-1502 — electronic invoice of each AI top-up.
  get ai_topup_invoices() {
    return this.baseClient.ai_topup_invoices;
  }

  get partner_commissions() {
    return this.baseClient.partner_commissions;
  }

  get partner_payout_batches() {
    return this.baseClient.partner_payout_batches;
  }

  get partner_plan_overrides() {
    return this.baseClient.partner_plan_overrides;
  }

  get plan_module_rules() {
    return this.baseClient.plan_module_rules;
  }

  get plan_ai_entitlements() {
    return this.baseClient.plan_ai_entitlements;
  }

  get platform_settings() {
    return this.baseClient.platform_settings;
  }

  // Clientes externos del riel de facturación de plataforma (tabla global).
  get platform_customers() {
    return this.baseClient.platform_customers;
  }

  get commission_accrual_pending() {
    return this.baseClient.commission_accrual_pending;
  }

  get webhook_event_dedup() {
    return this.baseClient.webhook_event_dedup;
  }

  // Bitácora forense del endpoint de webhooks de plataforma. Global y sin
  // tenant scope como webhook_event_dedup: el evento llega ANTES de que se
  // sepa a qué tienda pertenece —y a veces no pertenece a ninguna, que es
  // justo el caso que hay que poder registrar.
  get platform_webhook_log() {
    return this.baseClient.platform_webhook_log;
  }

  // Dedupe table for billing-warning notifications + emails
  // (auto_renew_disabled_no_credential + renewal_failed). Mirrors
  // webhook_event_dedup pattern: global, no tenant scope.
  get billing_warning_logs() {
    return this.baseClient.billing_warning_logs;
  }

  get redemption_consumptions() {
    return this.baseClient.redemption_consumptions;
  }

  get organization_trial_consumptions() {
    return this.baseClient.organization_trial_consumptions;
  }

  get saas_metrics_snapshot() {
    return this.baseClient.saas_metrics_snapshot;
  }

  // Received supplier documents and auditable fiscal settlement. Callers must
  // always supply and validate explicit organization/entity predicates because
  // this service intentionally bypasses tenant scoping.
  get received_documents() {
    return this.baseClient.received_documents;
  }

  get received_tax_qualifications() {
    return this.baseClient.received_tax_qualifications;
  }

  get received_tax_effects() {
    return this.baseClient.received_tax_effects;
  }

  get received_document_files() {
    return this.baseClient.received_document_files;
  }

  get received_document_items() {
    return this.baseClient.received_document_items;
  }

  get received_document_taxes() {
    return this.baseClient.received_document_taxes;
  }

  get received_document_match_allocations() {
    return this.baseClient.received_document_match_allocations;
  }

  get received_document_match_tax_allocations() {
    return this.baseClient.received_document_match_tax_allocations;
  }

  get received_document_links() {
    return this.baseClient.received_document_links;
  }

  get received_document_events() {
    return this.baseClient.received_document_events;
  }

  get received_document_event_attempts() {
    return this.baseClient.received_document_event_attempts;
  }

  // Email reception delegates: system callers must provide explicit tenant predicates.
  get document_reception_email_inboxes() {
    return this.baseClient.document_reception_email_inboxes;
  }

  get document_reception_email_messages() {
    return this.baseClient.document_reception_email_messages;
  }

  get document_reception_connections() {
    return this.baseClient.document_reception_connections;
  }

  get document_reception_runs() {
    return this.baseClient.document_reception_runs;
  }

  get fiscal_tax_credits() {
    return this.baseClient.fiscal_tax_credits;
  }

  get fiscal_credit_applications() {
    return this.baseClient.fiscal_credit_applications;
  }

  get fiscal_tax_payments() {
    return this.baseClient.fiscal_tax_payments;
  }

  // Inbound vendor support documents (super-admin step 5)
  get vendor_support_documents() {
    return this.baseClient.vendor_support_documents;
  }

  // Weekly report snapshots (Tu Semana en Vendix / cron)
  get store_weekly_reports() {
    return this.baseClient.store_weekly_reports;
  }

  // Hospitality (H6.1) — public iCal feed resolves the room by its secret
  // token, outside any store context; callers filter by store_id/unit_id.
  get lodging_units() {
    return this.baseClient.lodging_units;
  }

  // QUI-1131: template tokens (`stay.*`) read the hotel reservation of a
  // store; the resolver always filters by store_id.
  get lodging_reservations() {
    return this.baseClient.lodging_reservations;
  }

  // Apps: the public booking page counts active room types by store_id
  // before deciding whether the page exists.
  get lodging_unit_types() {
    return this.baseClient.lodging_unit_types;
  }

  // Apps: booking policies read the active rate plan by store_id.
  get lodging_rate_plans() {
    return this.baseClient.lodging_rate_plans;
  }

  get lodging_room_nights() {
    return this.baseClient.lodging_room_nights;
  }

  get lodging_inventory_blocks() {
    return this.baseClient.lodging_inventory_blocks;
  }

  // QUI-1375 — Asistencia
  get attendance_settings() {
    return this.baseClient.attendance_settings;
  }

  get attendance_exclusions() {
    return this.baseClient.attendance_exclusions;
  }

  get attendance_workdays() {
    return this.baseClient.attendance_workdays;
  }

  get attendance_records() {
    return this.baseClient.attendance_records;
  }

  get attendance_marks() {
    return this.baseClient.attendance_marks;
  }

  get attendance_consents() {
    return this.baseClient.attendance_consents;
  }

  // Tarjeta de fidelidad (QUI-1492): rutas públicas y trabajos filtran a mano.
  get store_loyalty_settings() {
    return this.baseClient.store_loyalty_settings;
  }

  get loyalty_programs() {
    return this.baseClient.loyalty_programs;
  }

  get loyalty_program_versions() {
    return this.baseClient.loyalty_program_versions;
  }

  get loyalty_program_items() {
    return this.baseClient.loyalty_program_items;
  }

  get loyalty_program_stores() {
    return this.baseClient.loyalty_program_stores;
  }

  get loyalty_program_store_items() {
    return this.baseClient.loyalty_program_store_items;
  }

  get loyalty_accounts() {
    return this.baseClient.loyalty_accounts;
  }

  get loyalty_cards() {
    return this.baseClient.loyalty_cards;
  }

  get loyalty_card_orders() {
    return this.baseClient.loyalty_card_orders;
  }

  get loyalty_ledger() {
    return this.baseClient.loyalty_ledger;
  }

  get loyalty_evaluations() {
    return this.baseClient.loyalty_evaluations;
  }

  get loyalty_rewards() {
    return this.baseClient.loyalty_rewards;
  }

  get loyalty_wallet_issuers() {
    return this.baseClient.loyalty_wallet_issuers;
  }

  get loyalty_passes() {
    return this.baseClient.loyalty_passes;
  }

  get loyalty_benefits() {
    return this.baseClient.loyalty_benefits;
  }

  get loyalty_benefit_accounts() {
    return this.baseClient.loyalty_benefit_accounts;
  }

  get loyalty_notices() {
    return this.baseClient.loyalty_notices;
  }
}
