import { ajustes, leido, op, renglones, type Campos, type Seccion } from '../mcp-config.types';
import { escribir, leerRuta } from '../mcp-config.text';

const TARIFA: Campos = {
  name: 'Nombre',
  kind: 'Para qué es',
  code: 'Código',
  description: 'Descripción',
  adjustment_type: 'Cómo cambia el precio',
  adjustment_value: 'Valor del ajuste',
  amount_scope: 'El valor es por',
  discount_percentage: 'Descuento (%)',
  is_package_unit: 'Es un paquete',
  units_per_package: 'Unidades por paquete',
  is_default: 'Predeterminada',
  is_active: 'Activa',
  sort_order: 'Orden',
};

const comoCambia = (datos: Record<string, unknown>, actual: unknown): unknown =>
  datos.adjustment_type ?? leerRuta(actual, 'adjustment_type') ?? 'percent_discount';

/** Cada tipo de tarifa cobra con un solo dato e ignora el otro sin avisar. */
function descuentoEnSuDato(
  datos: Record<string, unknown>,
  actual: unknown,
): string | undefined {
  const type = comoCambia(datos, actual);
  if (type === 'percent_discount') {
    return datos.adjustment_value !== undefined
      ? 'En una tarifa por porcentaje de descuento, el porcentaje va en `discount_percentage`.'
      : undefined;
  }
  return Number(datos.discount_percentage) > 0
    ? `Esta tarifa es de ${escribir(type, 'adjustment_type')} y el descuento en porcentaje no cambiaría el precio. Para dar un descuento, cambia también «Cómo cambia el precio» (\`adjustment_type\`) a \`percent_discount\`. Si no, el valor va en \`adjustment_value\`.`
    : undefined;
}

/** Al cambiar de tipo, el precio queda con un valor que nadie escribió. */
async function tarifaCambiaDeTipo(
  _mirar: unknown,
  datos: Record<string, unknown>,
  actual: unknown,
): Promise<string | undefined> {
  const type = comoCambia(datos, actual);
  if (type === comoCambia({}, actual)) return undefined;
  const valor = Number(leerRuta(actual, 'adjustment_value') ?? 0);
  if (type !== 'percent_discount') {
    return valor && datos.adjustment_value === undefined
      ? `El valor del ajuste sigue en ${escribir(valor)}.`
      : undefined;
  }
  const descuento = Number(leerRuta(actual, 'discount_percentage') ?? 0);
  return (
    [
      valor ? `Se borra el valor del ajuste que había: ${escribir(valor)}.` : '',
      datos.discount_percentage === undefined
        ? `El descuento queda en ${escribir(descuento)} %.`
        : '',
    ]
      .filter(Boolean)
      .join(' ') || undefined
  );
}

/** La ruta decide si es un paquete por las unidades e ignora el otro dato. */
function paqueteQueNoCuadra(datos: Record<string, unknown>): string | undefined {
  return datos.is_package_unit === false && Number(datos.units_per_package) >= 2
    ? 'Con `units_per_package`, la tarifa es un paquete. Quita `is_package_unit` o las unidades.'
    : undefined;
}

const tarifaQueNoCuadra = (datos: Record<string, unknown>, actual: unknown) =>
  descuentoEnSuDato(datos, actual) ?? paqueteQueNoCuadra(datos);

export const ventas: Seccion = {
  id: 'ventas',
  label: 'Ventas y POS',
  ajustes: {
    punto_de_venta: ajustes('pos', 'Punto de venta', {
      layout_mode: 'Diseño del punto de venta',
      allow_anonymous_sales: 'Ventas anónimas',
      anonymous_sales_as_default: 'Anónima por defecto',
      allow_alias_sales: 'Venta con nombre o referencia',
      alias_sales_as_default: 'Nombre o referencia por defecto',
      seller_code_enabled: 'Código de vendedor',
      seller_code_required: 'Código de vendedor obligatorio',
      show_onscreen_keypad: 'Teclado táctil',
      'barcode_scanner.enabled': 'Lector de código de barras',
      'scale.enabled': 'Ventas por peso',
      'scale.allow_manual_weight_entry': 'Escribir el peso a mano',
      'scale.default_weight_unit': 'Unidad de peso',
      allow_price_edit: 'Cambiar precios al vender',
      allow_discount: 'Dar descuentos',
      max_discount_percentage: 'Descuento máximo (%)',
      allow_refund_without_approval: 'Devolver sin aprobación',
      auto_print_receipt: 'Imprimir el recibo solo',
      offline_mode_enabled: 'Vender sin internet',
      default_payment_form: 'Forma de pago que aparece primero',
    }),
    propinas: ajustes('pos', 'Propinas', {
      'tips.enabled': 'Registrar propinas',
      'tips.suggested_enabled': 'Propina sugerida',
      'tips.suggested_type': 'La sugerida es',
      'tips.suggested_value': 'Valor sugerido',
    }),
    cola_virtual: ajustes('pos', 'Cola virtual', {
      'customer_queue.enabled': 'Cola virtual',
      'customer_queue.queue_expiry_hours': 'Horas que dura un turno',
      'customer_queue.max_queue_size': 'Máximo de personas en la cola',
      'customer_queue.require_email': 'Pedir el correo',
    }),
    promociones: ajustes('promotions', 'Promociones', {
      evaluation_strategy: 'Cómo se suman los descuentos',
      max_combined_discount_percentage: 'Descuento máximo sumado (%)',
      allow_order_promo_stacking: 'Acumular promociones de la orden',
      exclude_tier_priced_lines: 'No aplicar a productos con tarifa',
      enable_high_conversion_ui: 'Mostrar avisos de descuento al vender',
    }),
    recordatorios_cuotas: ajustes('credit_reminders', 'Recordatorios de cuotas', {
      enabled: 'Recordar las cuotas',
      reminders: 'Cuándo avisar',
    }),
    pedidos_programados: ajustes('scheduled_orders', 'Pedidos programados', {
      enabled: 'Pedidos programados',
      weekly_schedule: 'Horario de la semana',
      slot_duration_minutes: 'Minutos de cada franja',
      slot_capacity: 'Pedidos por franja',
      day_capacity: 'Pedidos por día',
      min_lead_time_hours: 'Horas de anticipación',
      max_days_ahead: 'Días hacia adelante',
      reminders: 'Recordatorios',
      cancellation_policy: renglones('Si se cancela', { tax_category_id: 'impuestos' }),
    }),
    adiciones: ajustes('product_options', 'Adiciones', {
      enabled: 'Usar adiciones',
    }),
    recibos: ajustes('receipts', 'Recibos', {
      print_receipt: 'Imprimir el recibo',
      email_receipt: 'Recibo por correo',
      receipt_header: 'Encabezado',
      receipt_footer: 'Pie',
      invoice_copies: 'Copias de la factura',
      print_pos_ticket: 'Imprimir el tiquete del POS',
      invoice_format: 'Papel de la factura',
      pos_ticket_format: 'Papel del tiquete',
      pos_ticket_copies: 'Copias del tiquete',
      print_dispatch_ticket_enabled: 'Tiquete de reclamo',
      print_dispatch_ticket_auto_with_pos: 'Imprimir el tiquete de reclamo con la venta',
      print_dispatch_ticket_auto_on_postventa: 'Imprimir el tiquete de reclamo en la posventa',
      print_dispatch_ticket_on_counter: 'Tiquete de reclamo en ventas de mostrador',
    }),
    datos_del_cliente: ajustes('checkout', 'Datos y pago al vender', {
      require_customer_data: 'Pedir los datos del cliente',
      allow_partial_payments: 'Aceptar pagos parciales',
      require_payment_confirmation: 'Confirmar cada pago',
    }),
    tarifas: {
      label: 'Precios y tarifas',
      lee: 'GET store/price-tiers',
      uno: 'GET store/price-tiers/:id',
      cambios: {
        crear: op('POST store/price-tiers', 'Crear una tarifa', TARIFA, {
          no_si: tarifaQueNoCuadra,
        }),
        editar: op('PATCH store/price-tiers/:id', 'Cambiar la tarifa', TARIFA, {
          no_si: tarifaQueNoCuadra,
          revisa: { rutas: [], con: tarifaCambiaDeTipo },
        }),
        eliminar: op('DELETE store/price-tiers/:id', 'Eliminar la tarifa', undefined, {
          aviso: 'Deja de usarse, pero no se borra: se puede volver a activar.',
          no_si: (_datos, actual) =>
            leerRuta(actual, 'is_default') === true
              ? 'Es la tarifa predeterminada y no se puede eliminar. Deja otra como predeterminada primero.'
              : undefined,
        }),
      },
    },
    perfiles_cotizacion: {
      label: 'Perfiles de cotización',
      lee: 'GET store/quotation-profiles',
      uno: 'GET store/quotation-profiles/:id',
      ve: { state: 'Estado', is_default: 'Predeterminado' },
      cambios: {
        crear: op('POST store/quotation-profiles', 'Crear un perfil de cotización', {
          name: 'Nombre',
          config: leido('Configuración', 'current_config'),
          state: 'Estado',
          is_default: 'Predeterminado',
        }),
        editar: op('PATCH store/quotation-profiles/:id', 'Cambiar el perfil de cotización', {
          name: 'Nombre',
          config: leido('Configuración', 'current_config'),
        }),
        predeterminar: op(
          'POST store/quotation-profiles/:id/set-default',
          'Dejar como predeterminado el perfil de cotización',
        ),
        activar: op('POST store/quotation-profiles/:id/activate', 'Activar el perfil de cotización'),
        desactivar: op(
          'POST store/quotation-profiles/:id/deactivate',
          'Desactivar el perfil de cotización',
        ),
        eliminar: op('DELETE store/quotation-profiles/:id', 'Eliminar el perfil de cotización'),
      },
      nota: '`config` se reemplaza entera: envíala completa, como viene en la lectura del perfil (`id`).',
    },
    tiempo_preparacion: ajustes('operations', 'Tiempo de preparación', {
      default_preparation_time_minutes: 'Minutos de preparación de un pedido',
    }),
  },
  en_el_panel: {
    'Cuotas, interés y vencimientos de una venta a crédito':
      'No son un ajuste: se escogen en cada venta, al cobrar. Aquí se cambian los recordatorios.',
    'Cupo de crédito de un cliente': 'Vendix no tiene ese ajuste.',
    'Balanza conectada': 'Se empareja con el equipo donde está enchufada, desde ese equipo.',
    'Velocidad y marca de la báscula':
      'Dependen del equipo y se prueban con él, en Ventas y POS › Punto de venta.',
    'Etiquetas de peso del lector':
      'El formato se arma leyendo una etiqueta real con el lector, en Ventas y POS › Punto de venta.',
    'Medidas finas del papel y logo del recibo':
      'Se ajustan viendo la muestra impresa, en Ventas y POS › Recibos. El tamaño del logo sí se cambia en Plantillas.',
  },
};
