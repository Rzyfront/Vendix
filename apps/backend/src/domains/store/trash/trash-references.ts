/**
 * Who points at a row of the recycle bin and what happens to that pointer.
 *
 * Many foreign keys towards `products` and `product_variants` are ON DELETE
 * CASCADE (stock movements, purchase and sales lines, cost layers): a plain
 * DELETE would wipe accounting history in silence. So the engine reads the real
 * foreign keys from `pg_constraint` and FAILS CLOSED: a reference that is not
 * declared here as `own` or `unlink` blocks the deletion.
 */
export type TrashReferenceKind =
  /** Part of the item: deleted with it. */
  | 'own'
  /** The other row stays, without the pointer. */
  | 'unlink'
  /** The item is in use: it cannot be deleted. */
  | 'block';

export interface TrashReference {
  /** Table that is pointed at (by its `id`). */
  readonly parent: string;
  readonly table: string;
  readonly column: string;
  readonly kind: TrashReferenceKind;
  /** Extra static condition over alias `c`. */
  readonly when?: string;
}

const refs = (kind: TrashReferenceKind, parent: string, list: string, when?: string): TrashReference[] =>
  list
    .trim()
    .split(/\s+/)
    .map((entry) => {
      const [table, column] = entry.split('.');
      return { parent, table, column, kind, when };
    });

const EMPTY_LEVEL = 'c.quantity_on_hand <> 0 OR c.quantity_reserved <> 0';

export const TRASH_REFERENCES: readonly TrashReference[] = [
  // ── Products ──
  ...refs('own', 'products', `
    product_images.product_id product_categories.product_id product_tax_assignments.product_id
    product_variants.product_id provider_services.product_id recipes.product_id
    product_price_tier_overrides.product_id product_price_tier_assignments.product_id
    product_sale_uoms.product_id stock_levels.product_id supplier_products.product_id
    cart_items.product_id wishlist_items.product_id product_option_group_assignments.product_id
    menu_section_items.product_id data_collection_template_products.product_id
    marketing_ad_creative_products.product_id pos_search_selections.product_id`),
  ...refs('block', 'products', 'stock_levels.product_id', EMPTY_LEVEL),
  ...refs('own', 'products', 'ai_embeddings.entity_id', `c.entity_type = 'product'`),
  // Columns without a foreign key.
  ...refs('block', 'products', `
    membership_plans.product_id order_item_options.component_product_id
    support_tickets.related_product_id`),
  ...refs('own', 'product_variants', `
    product_price_tier_overrides.variant_id stock_levels.product_variant_id recipes.product_variant_id
    cart_items.product_variant_id wishlist_items.product_variant_id
    _product_variantsTosupplier_products.A`),
  ...refs('block', 'product_variants', 'stock_levels.product_variant_id', EMPTY_LEVEL),
  ...refs('block', 'product_variants', `
    order_item_options.component_variant_id production_order_lines.component_variant_id`),
  ...refs('own', 'supplier_products', '_product_variantsTosupplier_products.B'),
  ...refs('unlink', 'product_images', `
    product_variants.image_id marketing_ad_creative_images.product_image_id`),
  // ── Recipes ──
  ...refs('own', 'recipes', 'recipe_items.recipe_id'),
  ...refs('own', 'recipes', 'ai_embeddings.entity_id', `c.entity_type = 'recipe'`),
  // ── Suppliers and taxes ──
  ...refs('own', 'suppliers', 'supplier_products.supplier_id'),
  ...refs('own', 'tax_categories', 'tax_rates.tax_category_id'),
  ...refs('block', 'tax_rates', `
    order_financial_line_taxes.tax_rate_id tax_declaration_lines.tax_rate_id`),
  // ── Memberships ──
  ...refs('block', 'memberships', 'membership_access_logs.membership_id'),
  ...refs('block', 'membership_access_credentials', 'membership_access_logs.credential_id'),
  // ── Customers ──
  ...refs('own', 'users', `
    store_users.user_id user_roles.user_id user_settings.user_id user_sessions.user_id
    refresh_tokens.user_id password_reset_tokens.user_id email_verification_tokens.user_id
    carts.user_id wishlists.user_id notification_subscriptions.user_id push_subscriptions.user_id
    notification_deliveries.user_id addresses.user_id crm_customer_tags.customer_id
    crm_segment_members.customer_id crm_segment_member_events.customer_id
    membership_profiles.customer_id`),
  ...refs('own', 'users', 'entity_metadata_values.entity_id', `c.entity_type = 'customer'`),
  ...refs('own', 'users', 'ai_embeddings.entity_id', `c.entity_type = 'customer'`),
  // The trail of what they did stays; it is no longer tied to the person.
  ...refs('unlink', 'users', 'audit_logs.user_id'),
  ...refs('block', 'users', `
    payments.customer_id refunds.customer_id sales_orders.customer_id payment_checks.user_id
    memberships.customer_id membership_access_credentials.customer_id
    membership_access_logs.customer_id customer_queue.customer_id ai_conversations.user_id
    vexi_public_sessions.customer_user_id`),
  ...refs('own', 'carts', 'cart_items.cart_id'),
  ...refs('own', 'wishlists', 'wishlist_items.wishlist_id'),
  // ── Polymorphic pointers: no foreign key says who they belong to ──
  ...refs('block', 'products', 'dossiers.subject_id', `c.subject_type = 'product'`),
  ...(['customer', 'supplier'] as const).flatMap((kind) => {
    const parent = kind === 'customer' ? 'users' : 'suppliers';
    return [
      ...refs('block', parent, 'dossiers.subject_id workflow_instances.subject_id', `c.subject_type = '${kind}'`),
      ...refs('block', parent, 'accounting_entry_lines.third_party_id', `c.third_party_type = '${kind}'`),
      ...refs('block', parent, 'return_orders.partner_id', `c.partner_type = '${kind}'`),
    ];
  }),
  // ── Flows ──
  ...refs('block', 'workflow_records', 'workflow_instances.subject_id dossiers.subject_id',
    `c.subject_type = 'custom_record'`),
  ...refs('own', 'workflow_definitions', `
    workflow_versions.definition_id workflow_public_links.definition_id workflow_inbound_hooks.definition_id
    workflow_mailboxes.definition_id`),
  ...refs('unlink', 'workflow_definitions', 'workflow_ai_usage.definition_id'),
  ...refs('block', 'workflow_definitions', 'crm_conversation_agent_state.definition_id'),
  ...refs('unlink', 'workflow_versions', 'workflow_definitions.published_version_id'),
  // ── CRM, documents, integrations ──
  ...refs('own', 'crm_pipelines', 'crm_pipeline_stages.pipeline_id crm_pipeline_user_prefs.pipeline_id'),
  ...refs('own', 'document_templates', 'document_template_versions.template_id'),
  ...refs('unlink', 'document_template_versions', 'document_templates.published_version_id'),
];

/** First match wins: what the person reads instead of the table name. */
const REASONS: readonly (readonly [RegExp, string])[] = [
  [/^(invoice|vendor_support_documents|issued_documents|received_doc)/, 'facturas o documentos'],
  [/^(order|sales_order|return_order|layaway|table_sessions|kitchen_ticket)/, 'ventas'],
  [/^(payment|refund|accounts_receivable|wallets|service_deposits|platform_crm_links)/, 'pagos o saldos'],
  [/^(purchase|accounts_payable)/, 'compras'],
  [/^(inventory|stock)/, 'movimientos de inventario'],
  [/^dispatch/, 'despachos'],
  [/^quotation/, 'cotizaciones'],
  [/^contracts/, 'contratos'],
  [/^(booking|service_|lodging|customer_queue)/, 'reservas o servicios'],
  [/^(production|manufacturing)/, 'órdenes de producción'],
  [/^(recipe|product_option)/, 'recetas u opciones de otros productos'],
  [/^(promotion|coupon)/, 'promociones o cupones'],
  [/^loyalty/, 'tarjetas de fidelidad'],
  [/^review/, 'reseñas'],
  [/^membership/, 'membresías o ingresos'],
  [/^document_acceptances/, 'documentos legales aceptados'],
  [/^crm_consent/, 'autorizaciones para recibir mensajes'],
  [/^crm_opportunit/, 'oportunidades de venta'],
  [/^(crm_|ai_conv|vexi_)/, 'conversaciones o actividad de clientes'],
  [/^(accounting|withholding|late_withholdings|tax_|fiscal)/, 'registros contables'],
  [/^support/, 'solicitudes de soporte'],
  [/^workflow_records/, 'registros guardados'],
  [/^dossiers/, 'documentos guardados'],
  [/^api_webhook/, 'un historial de envíos'],
  [/^(workflow|work_group)/, 'solicitudes de flujos'],
  [/^(products$|product_)/, 'productos asociados'],
  [/^(shipping|store_users)/, 'clientes o envíos que lo usan'],
];
export const OTHER_REASON = 'otros registros que dependen de él';

export function reasonOf(table: string): string {
  return REASONS.find(([pattern]) => pattern.test(table))?.[1] ?? OTHER_REASON;
}

export function blockedSentence(reasons: Iterable<string>): string {
  const list = [...new Set(reasons)].sort(
    (a, b) => Number(a === OTHER_REASON) - Number(b === OTHER_REASON) || a.localeCompare(b, 'es'),
  );
  const text = list.length > 1 ? `${list.slice(0, -1).join(', ')} y ${list[list.length - 1]}` : list[0];
  return `No se puede eliminar porque tiene ${text}.`;
}
