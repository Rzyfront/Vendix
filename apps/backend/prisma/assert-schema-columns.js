#!/usr/bin/env node
/**
 * Compuerta post-migración: verifica contra la BASE DE DATOS que existan las
 * columnas que el código va a escribir.
 *
 * POR QUÉ ESTE ARCHIVO EXISTE
 * ---------------------------
 * El 14/08/2026 un deploy de producción quedó marcado como "success" con la
 * base desincronizada: `prisma migrate deploy` no aplicó
 * `20260814170000_order_items_sale_unit_snapshot`, pero el cliente Prisma —que
 * se genera desde `schema.prisma` en tiempo de build— sí traía las columnas
 * nuevas. Resultado: el cliente creía que `order_items.sale_unit_code_snapshot`
 * existía, la base no la tenía, y el primer INSERT devolvió `ColumnNotFound`.
 * Para el usuario eso fue un 500 (`SYS_INTERNAL_001`) al cobrar en el POS.
 *
 * El guard que se añadió entonces al workflow interrogaba `Prisma.dmmf`, es
 * decir EL CLIENTE. Pero el cliente siempre tiene los campos: se genera del
 * schema. Ese guard habría pasado limpio durante el mismo incidente que
 * pretendía evitar. La única fuente que puede desmentir al schema es la base.
 *
 * Por eso este script consulta `information_schema.columns` con `pg` y no toca
 * el cliente Prisma.
 *
 * CÓMO MANTENERLO
 * ---------------
 * Añadí una entrada a REQUIRED_COLUMNS cuando escribás código que persista una
 * columna nueva en una ruta crítica. No hace falta listar el esquema entero: la
 * lista cubre lo que rompería en caliente si la migración no llegó a correr.
 * El chequeo genérico de deriva (abajo) cubre el resto de forma informativa.
 *
 * Uso:  node prisma/assert-schema-columns.js
 * Sale con código 1 y nombra cada columna ausente si algo falta.
 */

const { Client } = require('pg');

/**
 * Columnas cuya ausencia produce un 500 en caliente, no un fallo de arranque.
 * Formato: 'tabla.columna'.
 */
const REQUIRED_COLUMNS = [
  // --- QUI-1531 plan superior de regalo (20270706130000) ---
  // Prisma las nombra en cada lectura de la suscripción: sin ellas no abre ninguna tienda.
  'store_subscriptions.reward_plan_id',
  'store_subscriptions.reward_plan_until',
  // --- Recompensas: aviso visto y días propios en pausa (20270708100000) ---
  'store_subscription_rewards.seen_at',
  'store_subscription_rewards.period_end',
  // --- QUI-1517 mensajes de WhatsApp editados (20270629110000) ---
  // Prisma las nombra en cada lectura de mensajes: sin la migración, la Bandeja da 500.
  'crm_messages.edited_at',
  'crm_messages.body_before_edit',
  // --- QUI-1492 tarjeta de fidelidad (20270626090400, 20270626091100 y 20270704100000) ---
  'coupons.loyalty_reward_id',
  'coupons.max_units',
  'crm_campaigns.loyalty_program_id',
  'crm_campaigns.confirmed_recipients',
  'crm_campaigns.confirmed_prize_cost',
  // Avisos de la tarjeta (20270705090000): Prisma las nombra al encender una tienda.
  'store_loyalty_settings.notice_channel',
  'store_loyalty_settings.notice_template_id',
  'store_loyalty_settings.notices_per_week',
  'store_loyalty_settings.away_days',
  'loyalty_programs.paused_at',
  'loyalty_programs.resumed_at',
  // --- QUI-1474 proveedor que atendió cada llamada de IA (20270622090500) ---
  // Se escribe en cada llamada de IA: sin la migración se pierde el registro.
  'ai_engine_logs.provider',
  // --- QUI-1475 recargas de IA en tres tamaños (20270622110000) ---
  // Prisma las nombra en cada lectura de recargas: sin la migración, la bolsa de IA falla.
  'store_ai_topups.offer_code',
  'store_ai_topups.validity_days',
  'store_ai_topups.payment_method',
  'store_ai_topups.gateway_payment_method',
  // --- QUI-1461 llave Bre-B de la cuenta (20270614100000) ---
  // Prisma la nombra en cada lectura de cuentas: sin la migración, cobrar por transferencia da 500.
  'bank_accounts.bre_b_key',
  // --- QUI-1398 intereses decididos en cada devolución (20270610110000) ---
  // Prisma las nombra en cada lectura de reembolsos: sin la migración dan 500.
  'refunds.interest_refund',
  'refunds.interest_forgiven',
  'refunds.interest_kept_owed',
  'refunds.interest_kept_paid',
  // --- API Keys guardadas del motor de IA (20270621090000, QUI-1479) ---
  // El motor las lee al arrancar: sin la migración no carga ningún modelo.
  'ai_engine_configs.api_key_id',
  'ai_api_keys.value_encrypted',
  // --- Orden de las mesas (20270603090000, QUI-1386) ---
  // Prisma la nombra en cada lectura de mesas: sin la migración, el plano da 500.
  'tables.sort_order',
  // --- QUI-1385 cambios propuestos por una IA externa (20270604140100) ---
  'store_mcp_settings.changes_enabled',
  // --- QUI-1380 consultas por WhatsApp (20270505110000) ---
  'platform_whatsapp_links.active_store_id',
  'platform_whatsapp_store_settings.assistant_enabled',
  'platform_whatsapp_store_settings.approvals_enabled',
  // --- Vendix Print (20270427090000) ---
  // Cada impresión consulta las reglas: sin la migración da 500.
  'print_routes.printer_id',
  'print_jobs.dedupe_key',
  // --- UVT oficial por año (20270423120700, QUI-1207) ---
  // Retenciones, nómina y el centro fiscal la leen: sin la migración dan 500.
  'official_uvt_values.value_cop',
  // --- Tabla oficial fiscal (QUI-1208) ---
  // Prisma nombra todas las columnas en cada SELECT: sin las migraciones, las
  // retenciones dan 500.
  'official_fiscal_versions.data',
  'withholding_concepts.official_since',
  'products.iva_excluded',
  'invoice_items.iva_excluded',
  'official_reference_documents.file_key',
  // --- Vendedor y cobrador (20270410120000, QUI-1284) ---
  // Prisma nombra todas las columnas en cada SELECT: sin la migración, vender y
  // listar órdenes, pagos y usuarios dan 500.
  'orders.seller_user_id',
  'payments.collected_by_user_id',
  'store_users.seller_code',
  // --- Cuentas contables de raíz (PR #1836: 20270310090100, 20270310090200,
  // 20270312090000, 20270312100000 y 20270312110000) ---
  // Prisma nombra todas las columnas en cada SELECT: sin la migración, Mapeos,
  // categorías de productos, gastos y activos fijos y los conceptos de
  // retención dan 500, y cada asiento automático falla al leer su mapeo.
  'accounting_account_mappings.origin',
  'categories.account_code',
  'expense_categories.account_code',
  'fixed_asset_categories.asset_account_code',
  'withholding_concepts.account_origin',
  // --- Fuente del alta (OPS-37, 20270310090000) ---
  // Prisma nombra todas las columnas en cada SELECT de organizations: sin la
  // migración, el login, el registro y casi todo el panel dan 500.
  'organizations.signup_attribution',
  // --- Notificaciones por flujo (20270305090100, QUI-1196) ---
  // Prisma nombra todas las columnas en cada SELECT: sin la migración, la
  // pestaña Notificaciones y guardar un flujo dan 500.
  'store_notification_flows.flow_key',
  'store_notification_flows.needs_attention',
  'store_notification_flows.attention_reason',
  // --- Eventos RADIAN de plataforma (20270305090000, QUI-1188) ---
  // Tabla nueva: sin la migración, la tarjeta «Aceptación RADIAN» de las
  // facturas de plataforma da 500.
  'platform_dian_events.fiscal_transmission_id',
  'platform_dian_events.event_date',
  // --- Plantillas de WhatsApp: ciclo de vida y encabezado multimedia
  // (20270301090000 y 20270301090100, QUI-1132) ---
  // Prisma nombra todas las columnas en cada SELECT: sin la migración, listar
  // plantillas de WhatsApp y las campañas de WhatsApp dan 500.
  'crm_message_templates.variable_bindings',
  'crm_message_templates.header_media',
  // --- Plantillas unificadas (20270305090100, QUI-1199) ---
  // Prisma nombra todas las columnas en cada SELECT: sin la migración, imprimir
  // (plantilla efectiva), enviar correos con plantilla y listar o enviar
  // plantillas de WhatsApp dan 500.
  'print_templates.store_id',
  'crm_message_templates.is_active',
  'crm_message_templates.edited_at',
  // --- Servicio automático de la estación (20270609130000, QUI-1413) ---
  // Prisma nombra todas las columnas en cada SELECT: sin la migración, listar
  // estaciones, reservar y abrir una atención dan 500.
  'service_stations.is_bookable',
  'service_stations.booking_product_id',
  'service_allocations.station_terms',
  // --- Paquete estaciones (20270302090000) ---
  // Prisma nombra todas las columnas en cada SELECT: sin la migración, listar
  // estaciones y abrir una atención dan 500.
  'service_stations.cancel_retention_mode',
  'service_stations.cancel_retention_value',
  'service_stations.deposit_amount_mode',
  'service_stations.deposit_percent',
  'service_stations.accumulates_consumption',
  'service_stations.pricing_mode',
  'service_stations.booking_only',
  'service_stations.inherits_type_rules',
  'service_sessions.accumulates_consumption',
  'service_sessions.rental_flat',
  // --- Anticipo como pago de la orden (20270302090100) ---
  'service_sessions.deposit_on_order',
  'service_deposits.on_order',
  'service_stations.rental_at_start_same_account',
  // --- Campañas prediseñadas y lanzamientos a varios segmentos (QUI-1133,
  // 20270223090000) ---
  // Prisma nombra todas las columnas en cada SELECT: sin la migración, listar
  // campañas y el dispatcher del CRM dan 500.
  'crm_campaigns.is_prepared',
  'crm_campaigns.launched_from_id',
  'crm_campaigns.segment_ids',
  // --- Biblioteca de plantillas de correo (QUI-1131, 20270226090000 y 20270226090100) ---
  // Prisma nombra todas las columnas en cada SELECT: sin la migración, la
  // pantalla de plantillas de correo da 500.
  'email_templates.kind',
  'email_templates.name',
  'email_templates.design_json',
  'template_assignments.enabled',
  'crm_campaigns.coupon_id',
  // --- Bandeja con todos los correos enviados (QUI-1198, 20270304090100) ---
  // Prisma nombra todas las columnas en cada SELECT de crm_messages: sin la
  // migración, la Bandeja, las campañas y el registro de correos dan 500.
  'crm_messages.origin',
  'crm_messages.is_automatic',
  'crm_messages.html_s3_key',
  'crm_messages.provider_message_id_alt',
  'crm_messages.resent_from_message_id',
  'crm_message_events.provider_event_id',
  'crm_message_attachments.s3_key',
  // Respuestas de clientes a la Bandeja (QUI-1198 P6, 20270304090200).
  'crm_messages.from_address',
  'crm_messages.sender_verified',
  'crm_email_mailboxes.local_part',
  // Descripción del adjunto tal como salió (QUI-1198 r10 H3, 20270304090600).
  'crm_message_attachments.description',
  // --- Contacto de la compra/reserva sin sesión (20270222090000) ---
  // Prisma nombra todas las columnas en cada SELECT: sin la migración, listar
  // órdenes, la agenda y el checkout dan 500.
  'orders.contact_name',
  'bookings.contact_name',
  // --- Compra sin sesión: marca de invitado y documento escrito (20270224090000) ---
  'orders.is_guest_checkout',
  'orders.contact_document_number',
  // --- Documento origen del asiento y tercero de la línea (FT1 · M4/M5,
  // 20270207090000 y 20270207090100) ---
  // Prisma nombra todas las columnas en cada SELECT: sin la migración, crear o
  // listar asientos (incluidos todos los automáticos) da 500.
  'accounting_entries.source_document_type',
  'accounting_entries.reversal_of_entry_id',
  'accounting_entry_lines.third_party_dv',
  // --- Tienda por línea del asiento (20270205090000, F9 M5a) ---
  // Prisma nombra todas las columnas de accounting_entry_lines en cada SELECT:
  // sin la migración, cualquier asiento y todos los reportes contables dan 500.
  'accounting_entry_lines.store_id',
  // --- Retención tardía en compras (20270204090000, FQ5 R9 · DT-76) ---
  // Prisma nombra todas las columnas en cada SELECT: sin la migración, pagar
  // una orden de compra y listar retenciones dan 500.
  'purchase_order_payments.withholding_amount',
  'withholding_calculations.purchase_order_id',
  // --- Archivar categorías de impuesto (20270127090000, FQ5 RQ5.8) ---
  // Prisma nombra todas las columnas de tax_categories en cada SELECT: sin la
  // migración, listar impuestos, el POS y los productos dan 500.
  'tax_categories.archived_at',
  // --- Baja de comercio del aliado (20270125100000, Factura API C6) ---
  // Crear cualquier API key consulta esta tabla: sin la migración, crear
  // llaves (panel de tienda o de aliado) da 500.
  'api_partner_store_offboardings.store_id',
  // --- Pago por cuota en OC (20270116090000, QUI-714) ---
  // Prisma nombra todas las columnas del modelo en cada SELECT: sin la
  // migración, abrir el detalle de una OC, pagarla o abrir una CxP da 500.
  'purchase_order_payment_schedules.paid_amount',
  'purchase_order_payment_schedules.ap_payment_schedule_id',
  'ap_payment_schedules.paid_amount',
  'purchase_order_payment_allocations.amount',
  // --- Retención sufrida saldada y reversada (20270116091000_withholding_settlement_columns) ---
  // Prisma nombra todas las columnas de `payments` y `refunds` en cada
  // SELECT: sin la migración, cobrar, listar órdenes, abrir caja o devolver
  // da 500.
  'payments.withheld_amount',
  'refunds.withholding_reversed',
  // --- Emisión electrónica por configuración del plan (20270115120000) ---
  // Prisma nombra todas las columnas de subscription_plans en cada SELECT:
  // sin la migración, resolver la suscripción, el catálogo de planes y el
  // gate de emisión dan 500.
  'subscription_plans.electronic_emission_enabled',
  // --- Interruptores por plan (20270117090000, QUI-1092) ---
  // Mismo motivo: todo SELECT de subscription_plans los nombra.
  'subscription_plans.vex_editor_enabled',
  'subscription_plans.auto_accounting_enabled',
  // --- Validación automática de pagos por plan (20270702090000, QUI-1522) ---
  'subscription_plans.auto_payment_validation_enabled',
  // --- Sesión de producción del día y planta por defecto (20270112120000) ---
  // Todo movimiento de inventario, toda orden de producción y las plantas
  // nombran estas columnas en su SELECT/RETURNING: sin la migración, mover
  // stock, listar plantas o abrir la sesión da 500.
  'inventory_transactions.production_session_id',
  'inventory_transactions.production_plant_id',
  'inventory_transactions.production_business_date',
  'production_orders.production_session_id',
  'production_sessions.business_date',
  'production_sessions.plant_id',
  'manufacturing_plants.is_default',
  'manufacturing_plants.code',
  // --- QUI-1013 fase 2: personas con acceso a una planta (20270125090000) ---
  // Cada lectura de Planta (órdenes, día, sesión, reportes) consulta las
  // plantas del usuario: sin la tabla, toda la pantalla de Planta da 500.
  'manufacturing_plant_users.user_id',
  'manufacturing_plant_users.plant_id',
  // --- QUI-1013 fase 2: entregas de producción con fecha (20270125090100) ---
  // Cada `complete()` de una orden escribe aquí: sin la tabla, producir da 500.
  'production_order_outputs.produced_at',
  'production_order_output_lines.produced_at',
  // --- Centros de costo (20270210090000) ---
  // Alta y edición de empleados, la liquidación de nómina y sus asientos leen
  // o escriben el centro de costo: sin las columnas, nómina da 500.
  'cost_centers.kind',
  'cost_centers.is_active',
  'employees.cost_center_id',
  'accounting_entry_lines.cost_center_id',
  // --- Promociones por días de la semana (20261216090000) ---
  // Prisma nombra todas las columnas del modelo en cada SELECT: sin la
  // migración, cotizar, cobrar en POS o abrir el carrito ecommerce da 500.
  'promotions.active_weekdays',
  // --- Transferencias multi-producto: transporte y remisión (20261215090000) ---
  // El despacho/recepción y las listas leen estas columnas: sin la migración,
  // despachar o recibir da 500 y el listado de transferencias también.
  'stock_transfers.movement_mode',
  'stock_transfers.transport_method',
  'stock_transfers.vehicle_id',
  'stock_transfers.dispatch_note_id',
  'stock_transfers.receipt_note_id',
  'stock_transfers.is_external_destination',
  'stock_transfers.no_support_alert',
  'stock_transfers.shipping_cost',
  // Prisma nombra TODAS las columnas del modelo en cada SELECT/RETURNING: si
  // falta una sola, cualquier lectura o escritura de transferencias da 500.
  'stock_transfers.driver_user_id',
  'stock_transfers.driver_name',
  'stock_transfers.shipping_method_id',
  'stock_transfers.carrier_name',
  'stock_transfers.tracking_number',
  'stock_transfers.external_destination_name',
  'stock_transfers.external_destination_tax_id',
  'stock_transfers.external_destination_address',
  'stock_transfers.support_document_type',
  'stock_transfers.support_document_id',
  'stock_transfers.exit_reason',
  'stock_transfers.loss_closed_at',
  'stock_transfers.loss_closed_by_user_id',
  'stock_transfers.loss_reason',
  'stock_transfer_items.quantity_dispatched',
  'stock_transfer_items.quantity_lost',
  'stock_transfer_items.batch_id',
  // QUI-1452 (20270612145200): lo que falta de un traslado y su historia.
  'stock_transfer_items.quantity_returned',
  'stock_transfer_items.quantity_resend_requested',
  'stock_transfer_items.quantity_resent',
  'stock_transfer_items.quantity_replaced',
  'stock_transfer_items.quantity_recovered',
  // --- CRM: origen por anuncio de Meta (20270317090000, QUI-1216) ---
  // Toda lectura de crm_conversations (buzón, webhook entrante) y de
  // store_users (clientes, segmentos) trae estas columnas: sin la migración el
  // buzón, el webhook de WhatsApp y la ficha del cliente darían 500.
  'crm_conversations.ad_id',
  'crm_conversations.ad_referred_at',
  'store_users.crm_ad_id',
  'store_users.crm_ad_at',
  'crm_ad_chats.first_chat_at',
  'crm_ads.investment_amount',
  'crm_ad_campaigns.investment_amount',
  // --- CRM: grupo y descripción de etiquetas (20261218090000) ---
  // Prisma nombra todas las columnas del modelo en cada SELECT: sin la
  // migración, el gestor de etiquetas y el selector del cliente darían 500, y
  // además el alta o la edición de una etiqueta no podrían guardar grupo ni
  // «cuándo se pone».
  'crm_tags.group_name',
  'crm_tags.description',
  // --- CRM: apoyo en tareas y etapa destino (20261210090000) ---
  // Toda lectura de crm_tasks (lista, hoy, panel del cliente) trae
  // move_to_stage_id y las personas de apoyo: sin ellas Tareas da 500.
  'crm_tasks.move_to_stage_id',
  'crm_task_assignees.user_id',
  // --- CRM: plantillas de etapas y planilla del cliente (20261209090000, QUI-1043) ---
  // Toda lectura de data_collection_templates (listado, editor, reservas) trae
  // is_crm_default; la ficha del cliente y el detalle de la oportunidad leen
  // store_users.crm_data_template_id; el pipeline lee crm_stage_templates.
  'data_collection_templates.is_crm_default',
  'store_users.crm_data_template_id',
  'crm_stage_templates.stages',
  // --- Manufactura: varias plantas (20261208090000, QUI-1013) ---
  // Toda lectura de production_orders trae plant_id (restaurante incluido): sin
  // ella cocina, Planta y pedidos programados dan 500. La planta resuelve las
  // bodegas de insumos/terminado al completar.
  'production_orders.plant_id',
  'manufacturing_plants.input_location_id',
  'manufacturing_plants.output_location_id',
  // --- Dónde se produce cada producto (20261217090000) ---
  // La lista de productos, el resolvedor de destino y Producción/Planta leen
  // estas columnas: sin ellas el catálogo y ambas pantallas dan 500.
  'products.production_site',
  'products.production_plant_id',
  'production_orders.production_site',
  // --- CRM Vendix Platform: enlace a una tienda (20261207090000) ---
  // Toda lectura y escritura de platform_crm_links la selecciona: sin ella el
  // bloque «Cuenta Vendix» de la ficha del prospecto da 500.
  'platform_crm_links.linked_store_id',
  // --- Registro de cargas masivas (20261202090000, QUI-1004) ---
  // El historial y el aviso de archivo repetido lo leen en cada carga.
  'bulk_upload_logs.file_hash',
  'bulk_upload_logs.session_id',
  'bulk_upload_logs.result_reference',
  'bulk_upload_logs.created_rows',
  // --- Notas crédito/débito de plataforma (20261130090000) ---
  // Toda lectura de fiscal_transmissions de plataforma la selecciona: sin ella
  // el listado y el detalle de facturas de plataforma dan 500.
  'fiscal_transmissions.related_transmission_id',
  // --- Clientes con múltiples ubicaciones (20261129090000) ---
  'addresses.label',
  'quotations.customer_address_id',
  'quotations.customer_address_snapshot',
  'contracts.customer_address_id',
  'contracts.customer_address_snapshot',
  // --- Estaciones S10: estación preferida del proveedor (20261115090000) ---
  'service_providers.default_station_id',
  'service_providers.uses_store_hours',
  // --- QUI-1168: proveedor con servicios simultáneos (20270211090000) ---
  'service_providers.allows_concurrent_services',
  'service_allocations.provider_concurrent',
  // --- Fase 1 · contrato de datos DIAN (migración 20260815120000) ---------
  // El frontend ya envía estos campos y el flujo de emisión los persiste; sin
  // la columna, crear o emitir una factura revienta con ColumnNotFound.
  'invoices.customer_email',
  'invoices.customer_phone',
  'invoices.customer_document_type',
  'invoices.customer_verification_digit',
  'invoices.customer_tax_regime',
  'invoices.customer_fiscal_responsibilities',
  'invoices.payment_form',
  'invoices.payment_means_code',
  'invoices.operation_type',
  'invoices.foreign_currency',
  'invoices.foreign_total_amount',
  'invoices.exchange_rate_date',
  'invoices.exchange_rate',
  'invoices.contingency_deadline',
  'invoices.xml_document',
  'invoices.purchase_order_id',
  'invoice_items.unit_code',
  'invoice_items.account_code',
  'invoice_items.aiu_component',
  'invoice_items.price_unit_quantity',
  'invoice_items.is_inclusive',
  'invoice_resolutions.technical_key_encrypted',

  // --- Huella de clave técnica (migración 20260815150000) -----------------
  // Índice ciego que detecta ClTec compartida entre resoluciones. Lo escribe
  // `TechnicalKeyVaultService.sealForWrite`, o sea CADA alta o edición de
  // resolución en los tres carriles (tienda, organización, super admin).
  'invoice_resolutions.technical_key_fingerprint',
  'invoice_resolutions.is_test_numbering',

  // --- Subcuenta contable por producto (migración 20260815130000) ---------
  // Sin ellas, guardar un producto con cuenta PUC propia revienta al escribir,
  // y el asiento mixto de la factura pierde el override de cuenta por línea.
  'products.account_code',
  'product_variants.account_code',

  // --- Impuesto ligado a su línea (migración 20260815160000) --------------
  // El desglose por línea escribe esta FK en CADA factura con impuestos
  // tipados. Ausente, el INSERT de `invoice_taxes` falla y la factura entera
  // se cae: es la ruta más transitada del módulo.
  'invoice_taxes.invoice_item_id',

  // --- Incidente 14/08/2026 · el que originó este guard -------------------
  'order_items.sale_unit_code_snapshot',
  'order_items.sale_quantity_snapshot',
  // QUI-1096 (migración 20261231190000): unidad del precio al vender.
  'order_items.price_unit_code_snapshot',
  // QUI-1000 (migración 20261124100000): Prisma selecciona la columna en toda
  // lectura de order_items; sin ella cualquier pedido revienta con ColumnNotFound.
  'order_items.addons_consumed_at',
  // QUI-994 (migración 20261124090000): nota por adición vendida. Prisma la
  // selecciona en toda lectura de order_item_options (carrito, recibo, KDS).
  'order_item_options.note',
  // QUI-999 (migración 20261125090000): destino de cada línea de venta de
  // restaurante; Prisma la selecciona en toda lectura de order_items.
  'order_items.fulfillment_destination',
  // QUI-995 (migración 20261126090000): enlace de la orden de producción con
  // su venta; Prisma la selecciona en toda lectura de production_orders.
  'production_orders.order_id',
  // QUI-1002 (migración 20261127090000): tiempo estimado editable por orden;
  // Prisma la selecciona en toda lectura de production_orders.
  'production_orders.estimated_minutes',
  // QUI-995 (migración 20261128090000): variante vendida que fabrica la orden.
  'production_orders.product_variant_id',

  // --- Unidad suelta en la vitrina (migración 20260818180000) -------------
  // Prisma selecciona TODOS los escalares del modelo cuando la consulta no
  // enumera `select`, así que sin esta columna no falla una escritura rara:
  // falla CUALQUIER lectura de producto — catálogo público, POS y editor.
  'products.offer_loose_unit',

  // --- Naturaleza de uso (migración 20261104120000) -----------------------
  // Igual que offer_loose_unit: Prisma la selecciona en toda lectura de
  // producto; sin ella se cae el catálogo, el POS y el editor.
  'products.usage_nature',

  // --- Código de balanza (migración 20261108090000) -----------------------
  // Prisma lo selecciona en toda lectura de producto; sin la columna se cae
  // el catálogo, el POS y el editor.
  'products.scale_code',

  // --- Alcance fiscal (lo que cubría el guard anterior, ahora del lado DB) -
  'organizations.fiscal_scope',
  'accounting_entities.fiscal_scope',
  'dian_configurations.accounting_entity_id',

  // --- ADR-12 · anulación de fiado sin condonar deuda ni duplicar refund ---
  'accounts_receivable.cancelled_amount',
  'accounts_receivable.cancelled_at',
  'accounts_receivable.cancellation_reason',
  'refunds.ar_payment_id',

  // --- Hotelería H1.5 · cancelar una habitación de una reserva multi-habitación
  'lodging_reservation_rooms.cancelled_at',

  // --- Hotelería H2.1 · plan tarifario con el que se vendió cada habitación
  'lodging_reservation_rooms.rate_plan_id',

  // --- Hotelería H2.2 · precio de un plan dentro de una temporada
  'lodging_rate_prices.season_id',

  // --- Hotelería H2.4 · política de cancelación y depósito
  'lodging_rate_plans.cancellation_policy_id',
  'lodging_reservation_rooms.cancellation_policy_snapshot',
  'lodging_reservations.cancellation_penalty_amount',

  // --- Hotelería H2.5 · cupos para agencias y empresas
  'lodging_allotments.release_days',

  // --- Hotelería H3.1 · registro de huéspedes y acompañantes
  'lodging_guests.travel_purpose',

  // --- Hotelería H3.2 · check-in que abre el folio
  'lodging_folios.order_id',

  // --- Hotelería H3.4 · noches y cargos manuales en el folio
  'lodging_room_nights.posted_order_item_id',

  // --- Hotelería H3.5 · depósitos y anticipos
  'lodging_deposits.wallet_transaction_id',

  // --- Hotelería H3.6 · cargo a habitación desde POS y mesa
  'lodging_folios.charges_blocked',
  'lodging_room_charges.item_ids',

  // --- Hotelería H3.7 · check-out con cobro y factura
  'lodging_folios.verified_total',
  'lodging_folios.closed_by_user_id',
  // H7.1 — night posting skips the nights of a closed business day.
  'lodging_night_audits.status',
  // H6.6 — penalty kept from an online payment of a cancelled reservation.
  'lodging_reservation_payments.retained_amount',
  // Manufactura MVP (migración 20261103120000): Prisma selecciona estas
  // columnas en toda lectura de recetas y órdenes de producción, incluido el
  // restaurante; sin ellas recetas/producción revientan con ColumnNotFound.
  'recipes.code',
  'recipes.version',
  'recipes.status',
  'production_orders.order_number',
  'production_orders.unit_cost',
  // Alquiler por bloque (migración 20261104120000): cerrar o cobrar una atención
  // lee la tarifa de la estación; toda lectura de estaciones selecciona estas columnas.
  'service_stations.rental_block_minutes',
  'service_stations.rental_block_price',
  // Impuesto del alquiler (migración 20261105120000): mismas lecturas de estación.
  'service_stations.rental_tax_category_id',
  'service_stations.rental_tax_is_inclusive',
  // Cierre pendiente tras cobro (migración 20261106100400): el pago y su
  // barrido escriben y filtran esta columna.
  'orders.finish_pending_at',
  // CRM M2 (migración 20261106100100): Prisma selecciona estas columnas en toda
  // lectura de store_users (login, clientes, POS); sin ellas revientan con
  // ColumnNotFound aunque nadie use el CRM todavía.
  'store_users.crm_owner_user_id',
  'store_users.crm_source',
  'store_users.crm_stage_id',
  'store_users.crm_last_contact_at',
  'store_users.whatsapp_consent',
  'store_users.sms_consent',
  'store_users.email_consent',
  'store_users.consent_updated_at',
  // CRM PR 6 (migración 20261106100300): Prisma selecciona estas columnas en
  // toda lectura de social_channels (webhook de WhatsApp, embedded signup,
  // MessagingService); sin ellas WhatsApp revienta con ColumnNotFound.
  'social_channels.monthly_spend_limit',
  'social_channels.monthly_spend_used',
  'social_channels.spend_period_start',
  // CRM PR 10 (migración 20261106100500): toda lectura de crm_campaigns/crm_messages las selecciona.
  'crm_campaigns.template_variables',
  'crm_messages.subject',
  // QUI-1135 (migración 20270224090000): STAGE_SELECT las nombra en el tablero,
  // las etapas y el detalle de oportunidad; sin la migración el pipeline da 500.
  'crm_pipeline_stages.on_enter_add_segment_id',
  'crm_pipeline_stages.on_enter_remove_segment_id',
  // Proveedores de servicio como usuarios de tienda (migración 20261112090000):
  // crear un proveedor persiste `user_id`.
  'service_providers.user_id',
  // Observabilidad de IA (migración 20261221090000): cada llamada de IA escribe
  // estas columnas en ai_engine_logs. Sin ellas el log falla en silencio (se
  // pierde costo y auditoría) y el tablero de salud por app da 500.
  'ai_engine_logs.finish_reason',
  'ai_engine_logs.attempt',
  'ai_engine_logs.validation_error',
  // QUI-1060 modo Plan (migración 20261229090000): toda lectura de products y
  // bookings selecciona estas columnas; sin ellas el catálogo y la agenda dan 500.
  'products.plan_duration_days',
  'products.plan_duration_nights',
  'products.plan_departure_mode',
  'products.plan_min_pax',
  'products.plan_max_pax',
  'products.plan_includes',
  'products.plan_excludes',
  'products.plan_recommendations',
  // QUI-1278 — entrega por KDS (20270418090000): toda lectura de products y de
  // tickets de cocina nombra estas columnas; sin ellas catálogo y KDS dan 500.
  'products.kds_delivery',
  // QUI-1518 — comanda física (20270630090000): mismo caso que la anterior.
  'products.paper_delivery',
  'kitchen_ticket_items.is_delivery_only',
  // QUI-1333 (migración 20270421090000): unidades canceladas de una comanda
  // viva; Prisma la selecciona en toda lectura de kitchen_ticket_items (KDS).
  'kitchen_ticket_items.cancelled_quantity',
  // QUI-1301 — KDS híbrido (20270420100000): toda lectura de tickets de cocina
  // nombra la columna; sin ella el KDS y el envío a cocina dan 500.
  'kitchen_tickets.auto_printed_at',
  // QUI-1333 (20270421100000): impresión manual de la comanda (híbrida).
  'kitchen_tickets.manual_printed_at',
  // QUI-1329 — tiempos de entrega y cancelación del ticket de cocina
  'kitchen_tickets.delivered_at',
  'kitchen_tickets.cancelled_at',
  'bookings.departure_id',
  'bookings.pax_adults',
  'bookings.pax_children',
  // QUI-1060 F3 — tercero del itinerario elegido de los proveedores (20261230150000).
  'service_plan_activities.supplier_id',
  // QUI-658 — scope explícito de notificaciones (20270114100000): el feed de
  // superadmin filtra y el emisor de plataforma escribe esta columna.
  'notifications.scope',
  // QUI-1093 — tope de sesiones concurrentes (20270117090100): login y refresh
  // escriben estas columnas de refresh_tokens, y todo SELECT de
  // subscription_plans nombra max_concurrent_sessions. Sin la migración el
  // login cae con 500 para todos.
  'refresh_tokens.session_key',
  'refresh_tokens.store_id',
  'refresh_tokens.app_type',
  'subscription_plans.max_concurrent_sessions',
  // QUI-1090 — hora de llegada de servicios de varios días (20270118080000):
  // catálogo, carrito y reservas la seleccionan.
  'products.service_arrival_time',
  // Planes: modo de cobro y hora de salida (20270119090000).
  'products.plan_price_mode',
  'service_plan_departures.departure_time',
  // Cuotas de IA · T5 (20270119110000): cada paso de IA de un flujo escribe su
  // costo; el reporte de costos de Súper Admin lo lee.
  'workflow_ai_usage.cost_usd',
  // cuotas-ia-planes F1 — bolsa de IA por plan (20270121090000): todo SELECT
  // de subscription_plans nombra estas columnas y el gate de IA las lee.
  'subscription_plans.ai_tier',
  'subscription_plans.ai_monthly_tokens',
  // PR A planes — impuesto, términos y plan de API (20270121100000): todo
  // SELECT de subscription_plans nombra estas columnas.
  'subscription_plans.tax_rate_pct',
  'subscription_plans.terms_text',
  'subscription_plans.terms_version',
  'subscription_plans.is_api_plan',
  // Ticket B agenda híbrida (20270220090000): todo SELECT de products la nombra.
  'products.booking_slot_capacity',
  // QUI-1227 (20270321120000): todo SELECT de invoice_data_requests la nombra
  // (checkout sin cuenta, facturación y el enlace «Datos de factura»).
  'invoice_data_requests.legal_name',
  // QUI-1254 (20270404120000): todo SELECT de crm_notes las nombra (notas y
  // línea de tiempo del perfil) y guardar una nota interna en la Bandeja las
  // escribe: sin ellas, las notas del cliente y la nota del chat dan 500.
  'crm_notes.source_conversation_id',
  'crm_notes.source_message_id',
  // QUI-1256 (20270405120000): todo SELECT de crm_conversations la nombra
  // (Bandeja y webhook de WhatsApp) y cada mensaje entrante la escribe.
  'crm_conversations.contact_name',
  // QUI-1257 (20270406120000): mismo motivo; `store_users` la leen el login y
  // toda lista de clientes o usuarios.
  'crm_conversations.wa_user_id',
  'crm_conversations.contact_username',
  'store_users.whatsapp_username',
];

/** Tablas cuya ausencia completa es igual de fatal. */
const REQUIRED_TABLES = [
  // QUI-1452 (20270612145200): abrir o recibir un traslado lee y escribe aquí.
  'stock_transfer_events',
  // QUI-1379 (20270504133700): cada cierre de caja y cada estado de WhatsApp
  // sin mensaje en la bandeja las consulta.
  'notice_recipients',
  'notice_recipient_deliveries',
  // QUI-1199 (20270305090100): historial de versiones de plantillas; guardar
  // una plantilla desde Configuración → Plantillas escribe aquí.
  'template_versions',
  // Paquete estaciones (20270302090000): plantilla de reglas por tipo.
  'service_station_type_rules',
  // QUI-1135 (migración 20270224090000): historial de segmentos del cliente;
  // agregar/quitar de un segmento y la línea de tiempo la usan.
  'crm_segment_member_events',
  // QUI-1081 — historial del onboarding fiscal (20270227090000): el listener
  // lo escribe en cada transición; sin la tabla el registro falla (sin romper
  // el flujo, pero se pierde el historial en silencio).
  'fiscal_onboarding_events',
  // FQ5 R9 · DT-76 — retenciones tardías (20270204090000).
  'late_withholdings',
  'fiscal_scope_audit_log',
  // QUI-1451 (20270613110000): la pantalla de modo fiscal la lee al abrir.
  'fiscal_scope_scheduled_changes',
  // F8 (migración 20270204100000): sin la tabla, toda emisión de factura,
  // documento soporte o POS en modo ORGANIZATION revienta con 500.
  'invoice_resolution_establishments',
  // CP-pos-smart-search E.4 — telemetría CTR (migración
  // 20260917131000_add_pos_search_selections): el POS la escribe en cada
  // agregar-al-carrito bajo search (fire-and-forget). Sin la tabla, el
  // endpoint 201 revienta en caliente (el frontend lo traga, pero la señal
  // CTR del gate de 1 semana se pierde en silencio).
  'pos_search_selections',
  // Manufactura MVP (migración 20261103120000).
  'production_order_lines',
  'manufacturing_settings',
  'store_sequences',
  // QUI-1013 — varias plantas (migración 20261208090000_manufacturing_plants).
  'manufacturing_plants',
  // QUI-1013 fase 2 — acceso por planta (migración 20270125090000).
  'manufacturing_plant_users',
  // QUI-1013 fase 2 — entregas de producción (migración 20270125090100).
  'production_order_outputs',
  'production_order_output_lines',
  // QUI-1010 — bot de monitoreo (migración 20261205100000_platform_alerts): el
  // filtro global de errores y el barrido de colas escriben aquí en caliente.
  'platform_alerts',
  // QUI-1060 — salidas y tramos de precio de planes (migración 20261229090000).
  'service_plan_departures',
  'service_plan_pax_prices',
  // QUI-1060 F2 — itinerario del plan (migración 20261230090000).
  'service_plan_activities',
  // QUI-1060 F3 — tareas CRM generadas por las actividades del plan (20261230150000).
  'service_plan_booking_tasks',
  // QUI-658 — Web Push del feed de plataforma (20270114100000).
  'platform_push_subscriptions',
  // Cuotas de IA T7 — recarga paga de tokens (20270119100000).
  'store_ai_topups',
  // QUI-1475 — tamaños de recarga (20270622110000).
  'ai_topup_offers',
  // QUI-1502 — factura de cada recarga (20270629090000): el historial y el cobro la leen.
  'ai_topup_invoices',
  // QUI-1531 — recompensas a tiendas (20270706130000).
  'store_subscription_rewards',
  // PR A planes — aceptación de términos en el checkout (20270121100000).
  'subscription_terms_acceptances',
  // Centros de costo por tienda (20270210090000).
  'cost_centers',
  // QUI-1258 — regla «no repetir» de los flujos (20270406120000): el motor
  // escribe aquí al iniciar solicitudes por eventos.
  'workflow_entry_claims',
  // QUI-1113 FQ8 — gestiones de cobro de cartera (20270228090000).
  'ar_collection_activities',
  // QUI-1380 — WhatsApp propio de Vendix (20270505090100).
  'platform_whatsapp_links',
  'platform_whatsapp_link_codes',
  'platform_whatsapp_consents',
  'platform_whatsapp_messages',
  'platform_whatsapp_preferences',
  'platform_whatsapp_store_settings',
  'platform_whatsapp_usage',
  'platform_whatsapp_templates',
  // QUI-1385 — conexión de una IA externa (20270604110000).
  'store_mcp_settings',
  'mcp_activity',
  // QUI-1385 — cambios propuestos por una IA externa (20270604140100).
  'mcp_change_requests',
  // QUI-1385 — conectar una IA iniciando sesión (20270604130000).
  'mcp_oauth_clients',
  'mcp_oauth_records',
  // QUI-1492 — tarjeta de fidelidad (20270626090000 a 20270626091000).
  'store_loyalty_settings',
  'loyalty_programs',
  'loyalty_program_versions',
  'loyalty_program_items',
  'loyalty_program_stores',
  'loyalty_program_store_items',
  'loyalty_accounts',
  'loyalty_cards',
  'loyalty_card_orders',
  'loyalty_ledger',
  'loyalty_evaluations',
  'loyalty_rewards',
  'loyalty_wallet_issuers',
  'loyalty_passes',
  'loyalty_benefits',
  'loyalty_benefit_accounts',
  'loyalty_notices',
  // QUI-1380 — cambios aprobados por WhatsApp (20270602110000).
  'platform_whatsapp_approvals',
];

/** Tipos enum que el schema referencia y la base debe conocer. */
const REQUIRED_ENUM_TYPES = [
  'late_withholding_status_enum',
  'aiu_component_enum',
  'order_item_fulfillment_destination_enum',
  // Transferencias: modo, transporte y documento soporte (20261215090000).
  'transfer_movement_mode_enum',
  'transfer_transport_method_enum',
  'transfer_support_document_type_enum',
  'transfer_event_type_enum',
  'transfer_loss_bearer_enum',
  // QUI-1060 — modo Plan (20261229090000).
  'service_plan_departure_mode_enum',
  'service_plan_departure_status_enum',
  // QUI-658 — scope de notificaciones (20270114100000).
  'notification_scope_enum',
];

/**
 * Valores concretos que un enum YA EXISTENTE debe tener.
 *
 * Existe aparte de REQUIRED_ENUM_TYPES por un punto ciego real: una migración
 * `ALTER TYPE ... ADD VALUE` no crea el tipo, así que el chequeo de existencia
 * la da por buena aunque nunca haya corrido. El síntoma en caliente es
 * `invalid input value for enum` — un 500, no un fallo de arranque; el mismo
 * modo de fallo que originó este archivo, sólo que por la puerta del enum.
 *
 * Formato: 'nombre_del_enum': ['valor', ...] — sólo los valores AÑADIDOS por
 * migración posterior a la creación del tipo. No hace falta listar el enum
 * entero: si el tipo se creó, sus valores originales vinieron con él.
 */
const REQUIRED_ENUM_VALUES = {
  // `self` = autorretención (migración 20260815140000). Lo escribe
  // `resolveSelfWithholding()` cuando el emisor es autorretenedor: sin el
  // valor, la primera factura de un autorretenedor revienta al persistir
  // `withholding_calculations.role`.
  withholding_role_enum: ['self'],
  order_installment_state_enum: ['cancelled'],
  production_order_state_enum: ['released', 'partially_completed'],
  product_type_enum: ['manufactured', 'semi_finished'],
  // CRM PR 6: aviso del tope de SMS (20261106100300) y reclamo de la fila
  // antes de enviar (20261106100400).
  notification_type_enum: ['crm_sms_spend_limit_reached', 'vendix_whatsapp_limit_reached', 'mcp_change_approval', 'stock_transfer_shortage', 'learning_question_new', 'learning_question_answered'],
  // QUI-1380 (20270505090000).
  notification_channel_enum: ['vendix_whatsapp'],
  crm_message_status_enum: ['sending'],
  // Transferencias: recepción parcial y cierre con pérdida (20261215090000).
  transfer_status_enum: ['partially_received', 'closed_with_loss'],
  // Ticket B agenda híbrida (20270220090000): profesional opcional por servicio.
  booking_mode_enum: ['hybrid'],
};

/** La identidad única de un abono CxC manual evita refund duplicado por retry. */
const REQUIRED_INDEXES = [
  'refunds_ar_payment_id_key',
  // QUI-1258: sin el índice único, dos eventos simultáneos entran dos veces.
  'workflow_entry_claims_store_id_definition_id_entity_entity_key',
  // QUI-1380: un celular activo por usuario y un usuario por celular.
  'platform_whatsapp_links_active_user_key',
  'platform_whatsapp_links_active_phone_key',
];
const REQUIRED_FOREIGN_KEYS = [
  'refunds_ar_payment_id_fkey',
  'fiscal_transmissions_related_transmission_id_fkey',
  // F8: ON DELETE RESTRICT. Sin estas FKs, borrar una tienda dejaría
  // asignaciones huérfanas en vez de responder STORE_HAS_ASSIGNED_RESOLUTION.
  'invoice_resolution_establishments_resolution_fkey',
  'invoice_resolution_establishments_store_fkey',
];

/**
 * Índices que además de existir deben ser PARCIALES (llevar `WHERE`).
 *
 * `production_orders_order_id_product_id_product_variant_id_key` (migración
 * 20261128090000) es único con NULLS NOT DISTINCT y `WHERE order_id IS NOT
 * NULL`. Sin la cláusula parcial dejaría de permitir dos órdenes manuales del
 * mismo producto; sin el índice, la venta podría abrir dos órdenes de
 * producción del mismo plato. Un `CREATE INDEX IF NOT EXISTS` previo con otra
 * forma (o una migración saltada) pasa el chequeo de existencia, por eso se
 * lee la definición.
 */
const REQUIRED_PARTIAL_INDEXES = [
  'production_orders_order_id_product_id_product_variant_id_key',
];

/**
 * Devuelve la descripción de cada índice parcial requerido que falta o que
 * existe sin `UNIQUE`, sin `NULLS NOT DISTINCT` o sin `WHERE`. `rows` son filas `{ indexname, indexdef }` de pg_indexes.
 */
function findBrokenPartialIndexes(rows, required = REQUIRED_PARTIAL_INDEXES) {
  const defs = new Map(rows.map((r) => [r.indexname, String(r.indexdef || '')]));
  return required.flatMap((name) => {
    if (!defs.has(name)) return [`índice parcial ${name} (no existe)`];
    const def = defs.get(name);
    const missing = [
      !/^\s*CREATE\s+UNIQUE\s+INDEX\b/i.test(def) && 'UNIQUE',
      !/\sNULLS\s+NOT\s+DISTINCT\b/i.test(def) && 'NULLS NOT DISTINCT',
      !/\sWHERE\s/i.test(def) && 'cláusula WHERE (parcial)',
    ].filter(Boolean);
    return missing.length === 0
      ? []
      : [`índice ${name} existe sin: ${missing.join(', ')}`];
  });
}

/**
 * Índices creados con `CREATE INDEX CONCURRENTLY IF NOT EXISTS` (QUI-1198,
 * 20270304090110-090160, 090310, 090500 y 090510). Si su construcción se interrumpe, Postgres
 * deja el índice INVALID; el reintento con `IF NOT EXISTS` lo salta y la
 * migración queda aplicada con un índice que el planificador nunca usa. El
 * deploy falla para que el operador lo reconstruya:
 *   DROP INDEX CONCURRENTLY "<nombre>"; y volver a correr su CREATE.
 * Otros índices INVALID del esquema solo se avisan (no son de este cambio).
 */
const REQUIRED_VALID_INDEXES = [
  'crm_messages_store_id_channel_direction_created_at_idx',
  'crm_messages_store_id_status_created_at_idx',
  'crm_messages_store_id_origin_created_at_idx',
  'crm_messages_provider_message_id_alt_idx',
  'crm_messages_resent_from_message_id_idx',
  'crm_messages_store_id_business_ref_type_business_ref_id_idx',
  'users_email_idx',
  // r6 H5: búsqueda por asunto y destinatario (GIN trigram, 090500 y 090510).
  'crm_messages_email_subject_trgm_idx',
  'crm_messages_email_to_address_trgm_idx',
  // QUI-1257: sin él, dos clientes de la tienda podrían repetir el usuario.
  'store_users_store_id_whatsapp_username_key',
  'crm_conversations_store_id_wa_user_id_idx',
];

/**
 * Separa los índices INVALID en `failing` (de REQUIRED_VALID_INDEXES) y
 * `warnings` (el resto). `rows` son filas `{ indexname, indisvalid }`.
 */
function findInvalidIndexes(rows, required = REQUIRED_VALID_INDEXES) {
  const invalid = rows
    .filter((r) => r.indisvalid === false)
    .map((r) => r.indexname);
  const requiredSet = new Set(required);
  return {
    failing: invalid
      .filter((name) => requiredSet.has(name))
      .map(
        (name) =>
          `índice ${name} INVALID (construcción CONCURRENTLY interrumpida): DROP INDEX CONCURRENTLY "${name}" y volver a crearlo`,
      ),
    warnings: invalid.filter((name) => !requiredSet.has(name)),
  };
}

/**
 * Columnas ampliadas por una migración (QUI-1198 r7 N4): existir no basta.
 * `crm_messages.subject` pasa de VARCHAR(200) a VARCHAR(998) en 20270304090400;
 * si esa migración no corrió, el asunto de un correo largo se recorta al
 * registrarlo como si la columna ya midiera 998.
 */
const REQUIRED_MIN_COLUMN_LENGTHS = {
  'crm_messages.subject': 998,
};

/**
 * Describe cada columna de REQUIRED_MIN_COLUMN_LENGTHS más corta de lo que
 * espera el código. Una columna ausente la reporta REQUIRED_COLUMNS, no esta.
 * `rows` son filas `{ table_name, column_name, character_maximum_length }`.
 */
function findShortColumns(rows, required = REQUIRED_MIN_COLUMN_LENGTHS) {
  const lengths = new Map(
    rows.map((r) => [`${r.table_name}.${r.column_name}`, r.character_maximum_length]),
  );
  return Object.entries(required).flatMap(([column, min]) => {
    if (!lengths.has(column)) return [];
    const length = lengths.get(column);
    // NULL = sin límite (TEXT o VARCHAR sin largo): cabe cualquier valor.
    if (length == null || Number(length) >= min) return [];
    return [`columna ${column} mide ${length}, el código espera al menos ${min}`];
  });
}

async function main() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error(
      'DATABASE_URL no está definida: no hay contra qué verificar el esquema.',
    );
  }

  const client = new Client({ connectionString });
  await client.connect();

  try {
    // One pg Client must not run concurrent query() calls (pg@9 removes that
    // deprecated behavior); this gate runs only once per deploy.
    const columns = await client.query(
        `SELECT table_name, column_name, character_maximum_length
           FROM information_schema.columns
          WHERE table_schema = current_schema()`,
      );
    const tables = await client.query(
        `SELECT table_name
           FROM information_schema.tables
          WHERE table_schema = current_schema()`,
      );
    const enums = await client.query(`SELECT typname FROM pg_type WHERE typtype = 'e'`);
    const enumValues = await client.query(
        `SELECT t.typname, e.enumlabel
           FROM pg_type t
           JOIN pg_enum e ON e.enumtypid = t.oid
          WHERE t.typtype = 'e'`,
      );
    const indexes = await client.query(`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = current_schema()`);
    const foreignKeys = await client.query(`SELECT conname FROM pg_constraint WHERE contype = 'f' AND connamespace = current_schema()::regnamespace`);
    const indexValidity = await client.query(
        `SELECT c.relname AS indexname, i.indisvalid
           FROM pg_index i
           JOIN pg_class c ON c.oid = i.indexrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = current_schema()`,
      );
    const invalidIndexes = findInvalidIndexes(indexValidity.rows);
    if (invalidIndexes.warnings.length > 0) {
      console.warn(
        `Aviso: índices INVALID fuera de la lista requerida: ${invalidIndexes.warnings.join(', ')}`,
      );
    }

    const haveColumns = new Set(
      columns.rows.map((r) => `${r.table_name}.${r.column_name}`),
    );
    const haveTables = new Set(tables.rows.map((r) => r.table_name));
    const haveEnums = new Set(enums.rows.map((r) => r.typname));
    const haveEnumValues = new Set(
      enumValues.rows.map((r) => `${r.typname}.${r.enumlabel}`),
    );
    const haveIndexes = new Set(indexes.rows.map((r) => r.indexname));
    const haveForeignKeys = new Set(foreignKeys.rows.map((r) => r.conname));

    const missingEnumValues = Object.entries(REQUIRED_ENUM_VALUES).flatMap(
      ([enum_name, values]) =>
        values
          .filter((value) => !haveEnumValues.has(`${enum_name}.${value}`))
          .map((value) => `valor '${value}' del enum ${enum_name}`),
    );

    const missing = [
      ...REQUIRED_COLUMNS.filter((c) => !haveColumns.has(c)).map(
        (c) => `columna ${c}`,
      ),
      ...REQUIRED_TABLES.filter((t) => !haveTables.has(t)).map(
        (t) => `tabla ${t}`,
      ),
      ...REQUIRED_ENUM_TYPES.filter((e) => !haveEnums.has(e)).map(
        (e) => `tipo enum ${e}`,
      ),
      ...missingEnumValues,
      ...REQUIRED_INDEXES.filter((i) => !haveIndexes.has(i)).map(
        (i) => `índice ${i}`,
      ),
      ...REQUIRED_FOREIGN_KEYS.filter((f) => !haveForeignKeys.has(f)).map(
        (f) => `clave foránea ${f}`,
      ),
      ...findShortColumns(columns.rows),
      ...findBrokenPartialIndexes(indexes.rows),
      ...invalidIndexes.failing,
    ];

    if (missing.length > 0) {
      // El mensaje nombra QUÉ falta y QUÉ hacer: quien lea esto está mirando
      // un deploy rojo a las tres de la mañana.
      throw new Error(
        `La base de datos no tiene ${missing.length} objeto(s) que el código sí espera:\n` +
          missing.map((m) => `  · ${m}`).join('\n') +
          `\n\nEl cliente Prisma se genera desde schema.prisma, así que él SÍ los tiene:` +
          `\nseguir adelante produciría ColumnNotFound —o 'invalid input value for enum'` +
          `\nsi lo que falta es un valor de enum— con HTTP 500 en la primera escritura.` +
          `\n\nCausa habitual: 'prisma migrate deploy' no aplicó su migración.` +
          `\nRevisar con:  SELECT migration_name, finished_at FROM _prisma_migrations ORDER BY started_at DESC LIMIT 10;` +
          `\nUna fila con finished_at NULL es una migración a medio aplicar.`,
      );
    }

    const enumValueCount = Object.values(REQUIRED_ENUM_VALUES).reduce(
      (total, values) => total + values.length,
      0,
    );

    console.log(
      `✅ Esquema verificado contra la base: ${REQUIRED_COLUMNS.length} columnas, ` +
        `${REQUIRED_TABLES.length} tabla(s), ${REQUIRED_ENUM_TYPES.length} tipo(s) enum ` +
        `${enumValueCount} valor(es) de enum, ${REQUIRED_INDEXES.length + REQUIRED_PARTIAL_INDEXES.length} índice(s) ` +
        `y ${REQUIRED_FOREIGN_KEYS.length} clave(s) foránea(s) presentes.`,
    );
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`\n❌ VERIFICACIÓN DE ESQUEMA FALLIDA\n\n${error.message}\n`);
    process.exit(1);
  });
}

module.exports = {
  findShortColumns,
  REQUIRED_MIN_COLUMN_LENGTHS,
  findBrokenPartialIndexes,
  findInvalidIndexes,
  REQUIRED_VALID_INDEXES,
  REQUIRED_PARTIAL_INDEXES,
  REQUIRED_COLUMNS,
  REQUIRED_ENUM_TYPES,
  REQUIRED_ENUM_VALUES,
};
