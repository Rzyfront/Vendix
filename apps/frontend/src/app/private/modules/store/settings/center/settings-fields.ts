import type { SettingChoiceOption } from './components/setting-choice.component';

/** What a field asks about the rest: other values, and the kind of store. */
export interface FieldContext {
  value<T>(path: string, fallback?: T): T;
  /** The one in the server, whatever is on screen. */
  saved<T>(path: string, fallback?: T): T;
  readonly restaurant: boolean;
}

interface FieldBase {
  /** Setting of the catalog it belongs to; gives the name and the hint when absent here. */
  readonly setting: string;
  /** Where it is saved in the store settings. */
  readonly path: string;
  /** What an absent value means, as in the server (`default-store-settings.ts`). */
  readonly fallback?: unknown | ((context: FieldContext) => unknown);
  readonly name?: string;
  readonly hint?: string;
  /** A detail of another setting: not there while it does not apply. */
  readonly when?: (context: FieldContext) => boolean;
  /** A setting of its own that cannot change now. */
  readonly disabled?: (context: FieldContext) => boolean;
  /** Consequence to know before leaving it like this. */
  readonly warning?: (context: FieldContext) => string;
}

export type SettingField =
  | (FieldBase & {
      readonly kind: 'toggle';
      /** What it shows when that is not its own value. */
      readonly shows?: (context: FieldContext) => boolean;
    })
  | (FieldBase & { readonly kind: 'choice'; readonly options: readonly SettingChoiceOption[] })
  | (FieldBase & {
      readonly kind: 'select';
      readonly options: readonly SettingChoiceOption[];
      readonly placeholder?: string;
    })
  | (FieldBase & {
      readonly kind: 'number';
      readonly min: number;
      readonly max?: number;
      readonly step?: number;
      readonly unit?: string;
      readonly money?: boolean;
    })
  | (FieldBase & { readonly kind: 'text'; readonly multiline?: boolean; readonly placeholder?: string });

const POS = 'pos';
const CASH = `${POS}.cash_register`;
const TIPS = `${POS}.tips`;
const QUEUE = `${POS}.customer_queue`;
const SCALE = `${POS}.scale`;
const COSTING = 'inventory.costing_method';

const cashOn = ({ value }: FieldContext): boolean => value(`${CASH}.enabled`, false);
const cashOff = (context: FieldContext): boolean => !cashOn(context);
const queueOn = ({ value }: FieldContext): boolean => value(`${QUEUE}.enabled`, false);
const scaleOn = ({ value }: FieldContext): boolean => value(`${SCALE}.enabled`, false);
const suggestedTip = ({ value }: FieldContext): boolean => value(`${TIPS}.suggested_enabled`, false);
const fixedTip = ({ value }: FieldContext): boolean => value<string>(`${TIPS}.suggested_type`, 'percentage') === 'fixed';

/**
 * QUI-1228 (T5) · The settings of General that are one value each, by tab.
 * Values, limits and absences are those of the forms of General.
 */
export const SETTINGS_FIELDS = {
  'modulo-apps': [{ kind: 'toggle', setting: 'activar-apps', path: 'apps.enabled', fallback: false }],
  'punto-venta': [
    {
      kind: 'select', setting: 'diseno-venta', path: `${POS}.layout_mode`, fallback: 'graphic',
      options: [
        { value: 'graphic', label: 'POS gráfico (con fotos)' },
        { value: 'table', label: 'POS no gráfico (orden y tabla)' },
      ],
    },
    { kind: 'toggle', setting: 'ventas-anonimas', path: `${POS}.allow_anonymous_sales`, fallback: true },
    {
      kind: 'toggle', setting: 'anonima-defecto', path: `${POS}.anonymous_sales_as_default`, fallback: true,
      disabled: ({ value }) => !value(`${POS}.allow_anonymous_sales`, true),
    },
    { kind: 'toggle', setting: 'venta-referencia', path: `${POS}.allow_alias_sales`, fallback: false },
    { kind: 'toggle', setting: 'codigo-vendedor', path: `${POS}.seller_code_enabled`, fallback: false },
    {
      kind: 'toggle', setting: 'codigo-vendedor', path: `${POS}.seller_code_required`, fallback: false,
      name: 'Exigir el código', hint: 'Sin código no se cobra',
      when: ({ value }) => value(`${POS}.seller_code_enabled`, false),
    },
    { kind: 'toggle', setting: 'teclado-tactil', path: `${POS}.show_onscreen_keypad`, fallback: true },
    { kind: 'toggle', setting: 'lector-barras', path: `${POS}.barcode_scanner.enabled`, fallback: false },
    { kind: 'toggle', setting: 'venta-peso', path: `${SCALE}.enabled`, fallback: false },
    {
      kind: 'toggle', setting: 'venta-peso', path: `${SCALE}.allow_manual_weight_entry`, fallback: true,
      name: 'Escribir el peso', hint: 'Si la báscula no responde', when: scaleOn,
    },
    {
      kind: 'select', setting: 'venta-peso', path: `${SCALE}.default_weight_unit`, fallback: 'kg',
      name: 'Unidad de peso', hint: 'La misma del precio', when: scaleOn,
      options: [
        { value: 'kg', label: 'Kilogramos (kg)' },
        { value: 'g', label: 'Gramos (g)' },
        { value: 'lb', label: 'Libras (lb)' },
      ],
    },
    {
      kind: 'select', setting: 'venta-peso', path: `${SCALE}.device.baud_rate`, fallback: 9600,
      name: 'Velocidad de la báscula', hint: 'Está en su manual', when: scaleOn,
      options: [9600, 19200, 38400, 115200].map((value) => ({ value, label: String(value) })),
    },
    {
      kind: 'select', setting: 'venta-peso', path: `${SCALE}.device.protocol`, fallback: 'generic',
      name: 'Marca de la báscula', hint: 'Si no está, usa Genérico', when: scaleOn,
      options: [
        { value: 'generic', label: 'Genérico' },
        { value: 'cas', label: 'CAS' },
        { value: 'ohaus', label: 'OHAUS' },
      ],
    },
  ],
  propinas: [
    {
      kind: 'toggle', setting: 'registrar-propinas', path: `${TIPS}.enabled`,
      fallback: ({ restaurant }: FieldContext) => restaurant,
    },
    { kind: 'toggle', setting: 'propina-sugerida', path: `${TIPS}.suggested_enabled`, fallback: false },
    {
      kind: 'choice', setting: 'propina-sugerida', path: `${TIPS}.suggested_type`, fallback: 'percentage',
      name: 'Tipo de propina', hint: 'Cómo se calcula', when: suggestedTip,
      options: [
        { value: 'percentage', label: 'Porcentaje' },
        { value: 'fixed', label: 'Monto fijo' },
      ],
    },
    {
      kind: 'number', setting: 'propina-sugerida', path: `${TIPS}.suggested_value`, fallback: 10,
      name: 'Porcentaje sugerido', hint: 'Sobre la cuenta', min: 0, max: 100, step: 0.5, unit: '%',
      when: (context) => suggestedTip(context) && !fixedTip(context),
    },
    {
      kind: 'number', setting: 'propina-sugerida', path: `${TIPS}.suggested_value`, fallback: 10,
      name: 'Monto sugerido', hint: 'El mismo en cada cuenta', min: 0, step: 0.01, money: true,
      when: (context) => suggestedTip(context) && fixedTip(context),
    },
  ],
  'cola-virtual': [
    { kind: 'toggle', setting: 'cola-virtual', path: `${QUEUE}.enabled`, fallback: false },
    {
      kind: 'toggle', setting: 'cola-virtual', path: `${QUEUE}.require_email`, fallback: false,
      name: 'Pedir correo', hint: 'Obligatorio para entrar', when: queueOn,
    },
    {
      kind: 'number', setting: 'cola-virtual', path: `${QUEUE}.queue_expiry_hours`, fallback: 12,
      name: 'Vencimiento', hint: 'Cuánto dura un turno', min: 1, max: 48, unit: 'horas', when: queueOn,
    },
    {
      kind: 'number', setting: 'cola-virtual', path: `${QUEUE}.max_queue_size`, fallback: 0,
      name: 'Máximo en la cola', hint: '0 es sin límite', min: 0, max: 100, unit: 'personas', when: queueOn,
    },
  ],
  promociones: [
    {
      kind: 'choice', setting: 'acumular-promociones', path: 'promotions.evaluation_strategy', fallback: 'winner_takes_all',
      options: [
        { value: 'winner_takes_all', label: 'Solo la mejor' },
        { value: 'stacking_groups', label: 'Se acumulan' },
      ],
    },
    {
      kind: 'number', setting: 'acumular-promociones', path: 'promotions.max_combined_discount_percentage', fallback: 50,
      name: 'Descuento máximo', hint: 'Sumando promociones', min: 1, max: 90, unit: '%',
    },
    {
      kind: 'toggle', setting: 'acumular-promociones', path: 'promotions.allow_order_promo_stacking', fallback: true,
      name: 'Sumar las del pedido', hint: 'Encima de las de cada producto',
    },
    {
      kind: 'toggle', setting: 'acumular-promociones', path: 'promotions.exclude_tier_priced_lines', fallback: false,
      name: 'Excluir precios mayoristas', hint: 'No reciben otro descuento',
    },
    { kind: 'toggle', setting: 'mostrar-promociones', path: 'promotions.enable_high_conversion_ui', fallback: true },
  ],
  recibos: [
    { kind: 'toggle', setting: 'recibo-correo', path: 'receipts.email_receipt', fallback: false },
    {
      kind: 'text', setting: 'encabezado-pie', path: 'receipts.receipt_header', fallback: '', multiline: true,
      name: 'Encabezado', hint: 'Al comienzo del recibo', placeholder: 'Nombre, dirección, NIT…',
    },
    {
      kind: 'text', setting: 'encabezado-pie', path: 'receipts.receipt_footer', fallback: '¡Gracias por su compra!', multiline: true,
      name: 'Pie de página', hint: 'Al final del recibo', placeholder: 'Gracias por su compra',
    },
    { kind: 'toggle', setting: 'tiquete-reclamo', path: 'receipts.print_dispatch_ticket_on_counter', fallback: false },
  ],
  'tiempos-pedido': [
    {
      kind: 'number', setting: 'tiempo-preparacion', path: 'operations.default_preparation_time_minutes', fallback: 15,
      min: 0, unit: 'min',
    },
  ],
  'reglas-caja': [
    { kind: 'toggle', setting: 'habilitar-caja', path: `${CASH}.enabled`, fallback: false },
    {
      // Cash registers in use always ask for an open one.
      kind: 'toggle', setting: 'sesion-obligatoria', path: `${CASH}.require_session_for_sales`, fallback: false,
      shows: cashOn, disabled: () => true,
    },
    { kind: 'toggle', setting: 'conteo-cierre', path: `${CASH}.require_closing_count`, fallback: true, disabled: cashOff },
    { kind: 'toggle', setting: 'cierre-ciego', path: `${CASH}.blind_close`, fallback: false, disabled: cashOff },
    { kind: 'toggle', setting: 'pagos-no-efectivo', path: `${CASH}.track_non_cash_payments`, fallback: true, disabled: cashOff },
    { kind: 'toggle', setting: 'varias-sesiones', path: `${CASH}.allow_multiple_sessions_per_user`, fallback: false, disabled: cashOff },
    { kind: 'toggle', setting: 'productos-cierre', path: `${CASH}.include_products_in_close`, fallback: false, disabled: cashOff },
    { kind: 'toggle', setting: 'canceladas-cierre', path: `${CASH}.reversals_detail_in_close`, fallback: true, disabled: cashOff },
    { kind: 'toggle', setting: 'caja-defecto', path: `${CASH}.auto_create_default_register`, fallback: true, disabled: cashOff },
  ],
  transferencias: [
    {
      kind: 'choice', setting: 'cobro-transferencia', path: 'transfer_verification.on_charge', fallback: 'close',
      options: [
        { value: 'close', label: 'Cerrar la venta y verificar después' },
        { value: 'wait', label: 'Esperar la confirmación' },
      ],
      warning: ({ value }) =>
        value<string>('transfer_verification.on_charge', 'close') === 'wait'
          ? 'La venta queda pendiente hasta verificar la transferencia; después finalizas la orden. No aplica a cuentas divididas, recepción del hotel ni estaciones.'
          : '',
    },
    {
      kind: 'number', setting: 'alerta-transferencia', path: 'transfer_verification.alert_minutes', fallback: 10,
      min: 1, max: 720, unit: 'min',
    },
  ],
  emision: [
    {
      kind: 'toggle', setting: 'emision-automatica', path: 'invoicing.pos.auto_emit', fallback: false,
      name: 'Facturar en el POS', hint: 'Al cerrar cada venta',
    },
    {
      kind: 'toggle', setting: 'emision-automatica', path: 'invoicing.ecommerce.auto_emit', fallback: false,
      name: 'Facturar en línea', hint: 'Al cerrar cada pedido',
    },
    {
      kind: 'toggle', setting: 'envio-documento-soporte', path: 'invoicing.support_document.auto_emit', fallback: false,
      hint: 'Encendido: el documento y su nota de ajuste se envían a la DIAN al crearlos. Apagado: quedan en borrador y los envías desde su detalle',
    },
    {
      kind: 'choice', setting: 'fallo-emision', path: 'invoicing.pos.on_failure', fallback: 'queue',
      options: [
        { value: 'queue', label: 'Dejar pendiente' },
        { value: 'ignore', label: 'No avisar' },
      ],
      warning: ({ value }) =>
        value<string>('invoicing.pos.on_failure', 'queue') === 'ignore' ? 'La venta queda sin factura y nadie se entera' : '',
    },
  ],
  existencias: [
    {
      kind: 'select', setting: 'diseno-compra', path: 'inventory.purchase_layout_mode', fallback: 'table',
      options: [
        { value: 'table', label: 'No gráfico (orden y tabla)' },
        { value: 'graphic', label: 'Gráfico (con fotos)' },
      ],
    },
    {
      kind: 'number', setting: 'stock-bajo', path: 'inventory.low_stock_threshold', fallback: 10,
      hint: 'Avisa al llegar a esta cantidad', min: 0, unit: 'unidades',
    },
    {
      kind: 'select', setting: 'stock-bajo', path: 'inventory.low_stock_alerts_scope', fallback: 'main_location',
      name: 'Bodegas de la alerta', hint: 'Las que se cuentan',
      options: [
        { value: 'main_location', label: 'Solo la principal' },
        { value: 'all_locations', label: 'Todas las bodegas' },
      ],
    },
    {
      kind: 'select', setting: 'origen-stock', path: 'inventory.pos_stock_scope', fallback: 'main_location',
      options: [
        { value: 'main_location', label: 'Bodega principal' },
        { value: 'all_locations', label: 'Todas las bodegas' },
        { value: 'register_location', label: 'Bodega de la caja' },
      ],
    },
    {
      kind: 'select', setting: 'sin-stock', path: 'inventory.out_of_stock_action', fallback: 'hide',
      options: [
        { value: 'hide', label: 'Ocultar producto' },
        { value: 'show', label: 'Mostrar como agotado' },
        { value: 'disable', label: 'Deshabilitar compras' },
        { value: 'allow_backorder', label: 'Permitir pedidos pendientes' },
      ],
    },
    { kind: 'toggle', setting: 'sobreventa', path: 'inventory.allow_negative_stock', fallback: false },
    { kind: 'toggle', setting: 'sobreuso-insumos', path: 'inventory.allow_ingredient_overuse', fallback: true },
  ],
  costeo: [
    {
      kind: 'choice', setting: 'costeo-inventario', path: COSTING, fallback: 'cpp',
      options: [
        { value: 'cpp', label: 'Costo promedio' },
        { value: 'fifo', label: 'Primero en entrar' },
      ],
      warning: ({ value, saved }) =>
        value(COSTING, 'cpp') === saved(COSTING, 'cpp')
          ? ''
          : 'Cambia tu contabilidad y no recalcula lo anterior. Consulta a tu contador',
    },
  ],
} as const satisfies Record<string, readonly SettingField[]>;

export type SettingsFieldsGroup = keyof typeof SETTINGS_FIELDS;

export function settingsFieldsOf(group: SettingsFieldsGroup): readonly SettingField[] {
  return SETTINGS_FIELDS[group];
}
