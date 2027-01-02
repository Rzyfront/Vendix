import type { RegisteredTool } from './interfaces/tool.interface';

/**
 * Same switches as `ToolSchedulerService`: setting them to 1 turns this off. A
 * small database pool lowers them the same way, so lists and previews never
 * take every connection.
 */
export function parallelReadsCap(scope: 'OBJECTIVE' | 'GLOBAL'): number {
  const fallback = scope === 'OBJECTIVE' ? 3 : 6;
  const value = Number(
    process.env[`AI_PARALLEL_READS_${scope}_CAP`] ?? fallback,
  );
  const cap =
    Number.isSafeInteger(value) && value > 0
      ? Math.min(value, fallback)
      : fallback;
  const pool = Number(process.env.DATABASE_POOL_MAX);
  if (!Number.isSafeInteger(pool) || pool <= 0) return cap;
  const share = scope === 'OBJECTIVE' ? Math.floor(pool / 2) : pool - 1;
  return Math.min(cap, Math.max(1, share));
}

/**
 * Reads a list a few at a time and yields the answers in the order of the
 * list. The first failure IN THAT ORDER is thrown, as in a plain loop, and a
 * consumer that stops leaves the rest of the list unread.
 */
export async function* readInOrder<I, O>(
  items: readonly I[],
  read: (item: I, index: number) => Promise<O>,
): AsyncGenerator<O> {
  const size = parallelReadsCap('OBJECTIVE');
  for (let start = 0; start < items.length; start += size) {
    const settled = await Promise.allSettled(
      items
        .slice(start, start + size)
        .map(async (item, offset) => read(item, start + offset)),
    );
    for (const item of settled) {
      if (item.status === 'rejected') throw item.reason;
      yield item.value;
    }
  }
}

/**
 * Reads AUDITED to run beside others: handler → service → queries, looking for
 * writes on read, external calls and shared state. `readOnly` alone is not
 * enough: it only says the tool needs no approval.
 *
 * To add one, audit it the same way and move it here from
 * `SERIAL_READS`. `parallel-reads.spec.ts` fails on a read in neither list.
 */
export const PARALLEL_READS: ReadonlySet<string> = new Set([
  // Ventas, caja y clientes
  'get_protected_payments',
  'get_customer_crm_profile',
  'list_customer_notes',
  'propose_crm_segments',
  'find_customers_by_criteria',
  'list_crm_segments',
  'list_crm_tags',
  'list_crm_campaigns',
  'list_crm_tasks',
  'find_customer',
  'get_customer_history',
  'get_customer_segments',
  'get_customer_stats',
  'find_order',
  'get_dispatch_status',
  'get_order_timeline',
  'get_order',
  'list_orders',
  'preview_refund',
  'list_cash_sessions',
  'get_sales_report',
  'get_top_products',
  // Loads a report the way its screen does, access log row included.
  'analyze_report',
  'list_dispatch_notes',
  'list_dispatch_routes',
  'list_promotions',
  'list_coupons',
  'validate_coupon',
  'get_loyalty_program',
  'get_loyalty_results',
  'find_loyalty_card',
  'explain_loyalty_sale',
  'list_expiring_loyalty_rewards',
  'list_quotations',
  'get_quotation',
  // Productos, inventario y compras
  'get_product_pricing',
  'get_product_promotions',
  'list_products',
  'preview_archive_product',
  'list_brands',
  'list_categories',
  'preview_product_price_tiers',
  'get_official_tax_table',
  'review_product_taxes',
  'list_product_tax_changes',
  'find_transfer_products',
  'get_inventory_locations',
  'get_sourcing_suggestion',
  'get_stock_adjustments',
  'get_stock_levels',
  'get_stock_movements',
  'find_products',
  'get_purchase_order',
  'list_purchase_orders',
  'find_supplier',
  'get_supplier_summary',
  'get_supplier',
  'list_expenses',
  'get_expense',
  // Contabilidad, impuestos y cartera
  'get_journal_entry',
  'get_recent_journal_entries',
  'list_entry_failures',
  'find_journal_entries_by_source',
  'get_subsidiary_ledger',
  'get_budget_variance',
  'list_fixed_assets',
  'list_reconciliations',
  'get_emit_readiness',
  'get_invoice_status',
  'get_production_readiness',
  'list_receivables',
  'get_receivable',
  'list_payables',
  'get_payable',
  'get_receivables_aging',
  'get_customer_statement',
  'list_exogenous_configs',
  'preview_exogenous_format',
  'validate_exogenous_readiness',
  'calculate_withholding',
  'preview_withholding',
  'list_withholding_calculations',
  'list_exogenous_reports',
  'list_tax_categories',
  'get_operating_scope',
  'get_fiscal_status',
  // Equipo, nómina, restaurante, reservas y ayuda
  'list_store_roles',
  'get_role_permissions',
  'list_available_permissions',
  'list_store_users',
  'get_store_user',
  'list_payroll_runs',
  'get_payroll_run',
  'list_employees',
  'get_employee',
  'get_employee_fiscal_profile',
  'list_payroll_novelties',
  'get_pila_report',
  'list_pila_submissions',
  'get_payroll_settings',
  'list_cost_centers',
  'get_cost_center_report',
  'list_kitchen_tickets',
  'preview_kitchen_fire',
  'list_tables',
  'get_table_bill',
  'analyze_menu_engineering',
  'quote_lodging_availability',
  'list_membership_plans',
  'list_memberships',
  'get_membership',
  'list_bookings',
  'get_booking',
  'check_booking_availability',
  'get_service_plan',
  'list_subscription_invoices',
  'get_subscription_invoice',
  'workflows_schema_reference',
  'workflows_validate_definition',
  'workflows_explain_instance',
  'workflows_bottlenecks',
  'workflows_diagnose_replies',
  'workflows_list_instances',
  'workflows_list_templates',
  'workflows_approved_messages',
  'list_notifications',
  'list_reminders',
  'get_help_article',
  'get_learning_path',
  'compute',
  // Listas de la tienda: solo la consulta de su pantalla
  'list_expense_categories',
  'list_cash_registers',
  'list_quick_replies',
  'list_custom_fields',
  'list_kitchen_screens',
  'list_service_stations',
  'list_production_plants',
  'list_work_groups',
  'list_product_option_groups',
  'list_lodging_rate_plans',
  'list_lodging_seasons',
  'list_cancellation_policies',
  'list_room_types',
  'list_rooms',
  'list_budgets',
  'list_fixed_asset_categories',
  'list_price_tiers',
  'list_booking_providers',
  'list_reschedule_requests',
  'list_available_shipping_methods',
  'list_payment_methods',
  'list_withholding_concepts',
  'list_settlements',
  'list_return_orders',
  'list_vehicles',
]);

/** Reads that stay one at a time, by reason. */
export const SERIAL_READS: ReadonlyArray<{
  reason: string;
  tools: readonly string[];
}> = [
  {
    reason:
      'Puede crear la entidad contable de la tienda la primera vez que se lee.',
    tools: [
      'list_fiscal_periods',
      'get_income_statement',
      'get_balance_sheet',
      'get_trial_balance',
      'find_puc_account',
      'get_vat_summary',
      'list_account_mappings',
      'list_invoice_resolutions',
      'get_withholding_certificate',
      'diagnose_tax_obligations_by_regime',
      'get_declaration_draft',
      'get_fiscal_overview',
      'list_close_sessions',
      'list_fiscal_obligations',
      'list_invoices',
      'simulate_year_end_close',
      // Its view previews the stock entries (`ImportStockEntryCheck.accounts`).
      'import_status',
    ],
  },
  {
    reason:
      'Refresca la foto de la suscripción (o el informe semanal) al leer.',
    tools: [
      'get_subscription_access',
      'get_subscription_status',
      'get_ai_usage',
      'preview_subscription_checkout',
      'workflows_list',
      'workflows_get',
      'workflows_simulate',
      'get_store_profile',
      'get_business_snapshot',
    ],
  },
  {
    reason: 'Completa los ajustes de la tienda que falten al leerlos.',
    tools: [
      'get_store_settings',
      'get_fiscal_data',
      'get_cash_session_status',
      'list_cash_session_movements',
      'get_cash_session_close_report',
    ],
  },
  {
    reason:
      'Crea o actualiza filas del módulo al leer (embudo, segmento, adelantos, mapa).',
    tools: [
      'get_crm_pipeline',
      'list_crm_opportunities',
      'analyze_crm_opportunities',
      'get_crm_segment_members',
      'list_employee_advances',
      'get_route_map',
    ],
  },
  {
    reason:
      'Sale a un servicio externo (pasarela, DIAN, mapas, transportadora, IA).',
    tools: [
      'get_payment_status',
      'get_payroll_dian_status',
      'quote_shipping',
      'list_shipping_config',
      'semantic_search',
      'search_help',
      'ai_extract_document',
      'ai_summarize',
      'ai_write_copy',
      'ai_generate_image',
    ],
  },
  {
    reason:
      'Genera, guarda o descarga un archivo; algunas dejan constancia de la descarga.',
    tools: [
      'download_fiscal_import_template',
      'prepare_fiscal_import',
      'export_journal_entries',
      'export_subsidiary_ledger',
      'export_cost_center_report',
      'export_payroll_report',
      'export_paystub_pdf',
      'export_payroll_ach',
      'get_pila_flatfile',
      'export_receivables_report',
      'export_report',
      'export_exogenous_report',
      'get_report',
      'read_attachment',
    ],
  },
  {
    reason: 'Prepara cambios o importaciones: su orden importa.',
    tools: [
      'bulk_customers',
      'bulk_suppliers',
      'bulk_memberships',
      'bulk_menu_items',
      'bulk_employees',
      'bulk_products',
      'bulk_recipes',
      'bulk_services',
      'bulk_map_columns',
      'bulk_session_status',
      'bulk_prepare',
      'queue_task',
      'propose_write_batch',
      'validate_extraction',
      'migrate_fiscal_scope',
    ],
  },
  {
    reason:
      'Alcance abierto: puede llamar cualquier lectura o correr un programa.',
    tools: ['call_endpoint', 'run_readonly_script', 'run_analysis', 'run_code'],
  },
  {
    reason:
      'Conduce el turno (plan, búsqueda de herramientas, guías, cierre): va en su orden.',
    tools: [
      'search_tools',
      'list_capabilities',
      'list_endpoints',
      'propose_plan',
      'update_plan_step',
      'verify_deliverables',
      'ask_user',
      'revise_plan',
      'pause_plan',
      'resume_plan',
      'search_playbooks',
      'load_playbook',
      'search_recipes',
      'load_recipe',
      'search_skills',
      'load_skill',
      'suggest_followup',
      'finish_turn',
    ],
  },
  {
    reason:
      'Dibuja o lee la pantalla de Vex: el orden es el que ve la persona.',
    tools: [
      'vex_render_table',
      'vex_render_chart',
      'vex_render_kpi',
      'vex_render_timeline',
      'vex_render_list',
      'vex_render_image',
      'vex_render_file',
      'vex_render_import_handoff',
      'vex_block_read',
      'vex_block_transform',
      'vex_show_help_video',
      'vex_show_help_article',
      'vex_show_learning_path',
      'vex_design_read',
      'vex_email_read',
      'vex_flow_read',
      'vex_print_template_read',
      'vex_print_template_list_images',
      'vex_wa_template_read',
    ],
  },
  {
    reason: 'Lee una foto con cargo a la IA y guarda la consulta que hizo la persona.',
    tools: ['check_payment'],
  },
  {
    reason: 'Sin auditar o sin ganancia: sigue de a una.',
    tools: [
      'list_attachments',
      'get_cart_summary',
      'get_checkout_options',
      'get_consolidation_status',
      'storefront_search_products',
      'storefront_propose_order',
      'storefront_propose_booking',
      'storefront_propose_request',
    ],
  },
];

/** Scheduling contract of an audited read; `undefined` keeps it serial. */
export function auditedScheduling(
  tool: RegisteredTool,
): RegisteredTool['scheduling'] {
  if (
    !PARALLEL_READS.has(tool.name) ||
    tool.readOnly !== true ||
    tool.requiresConfirmation ||
    tool.clientSide
  )
    return undefined;
  return {
    parallelSafe: true,
    idempotent_read: true,
    resource_keys: [],
    // The scheduler's own ceiling: going parallel never rejects a result that
    // the serial circuit would have accepted.
    max_result_bytes: 2 * 1024 * 1024,
  };
}
