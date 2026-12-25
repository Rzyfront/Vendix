/**
 * QUI-1367 · Lee el motivo que el sistema escribe en cada movimiento.
 *
 * `inventory_movements` no guarda su origen en columnas: `source_order_id` está
 * vacío en todas las filas y el único rastro propio es un texto técnico como
 * «Fire-to-kitchen (order #12 – item #34)». De ese texto salen dos cosas: una
 * frase para la persona y los ids que permiten llegar al documento.
 *
 * Todos los patrones van anclados al inicio: el resto del texto puede ser una
 * nota escrita a mano y no debe confundirse con una referencia. Un texto que no
 * coincide se devuelve tal cual, porque lo escribió una persona.
 */
export interface MovementRefs {
  order_id?: number;
  order_number?: string;
  order_item_id?: number;
  kitchen_ticket_id?: number;
  refund_id?: number;
  dispatch_note_id?: number;
  production_order_id?: number;
  return_order_id?: number;
  transfer_number?: string;
  layaway_plan?: string;
  adjustment_type?: string;
  is_purchase?: boolean;
  /** Entrega cancelada: el motivo no nombra la línea, pero se canceló a la vez. */
  is_undelivered_line?: boolean;
}

export interface ParsedMovementReason {
  label: string | null;
  refs: MovementRefs;
}

const ADJUSTMENT_LABELS: Record<string, string> = {
  damage: 'Daño',
  loss: 'Pérdida',
  theft: 'Robo',
  expiration: 'Vencimiento',
  count_variance: 'Diferencia de conteo',
  manual_correction: 'Corrección manual',
  initial_load: 'Carga inicial',
};

const FIXED_LABELS: Record<string, string> = {
  'Entrega de item de orden': 'Entrega del producto de la orden',
  'Entrega parcial de línea de orden': 'Entrega parcial del producto de la orden',
  'Reversa cancelación ítem orden — antes de disparar':
    'Producto cancelado antes de prepararlo',
  'Stock quantity updated from variant edit':
    'Existencias cambiadas al editar la variante',
  'Stock quantity updated from product edit (legacy)':
    'Existencias cambiadas al editar el producto',
  'Initial stock on variant creation': 'Existencias iniciales de la variante',
  'Initial stock on product creation (legacy)':
    'Existencias iniciales del producto',
  'Direct stock level update': 'Existencias cambiadas directamente',
};

const n = (value: string): number => Number(value);

/** «Frase: nota», o solo la frase cuando no hay nota. */
function withNote(label: string, note: string | undefined): string {
  const text = note?.trim();
  return text ? `${label}: ${text}` : label;
}

type Rule = [RegExp, (m: RegExpMatchArray) => ParsedMovementReason];

const RULES: Rule[] = [
  [
    /^Fire-to-kitchen( add-on)? \(order #(\d+) – item #(\d+)\)/,
    (m) => ({
      label: m[1] ? 'Adición enviada a cocina' : 'Preparación enviada a cocina',
      refs: { order_id: n(m[2]), order_item_id: n(m[3]) },
    }),
  ],
  [
    /^REUSO-INSUMO: orden #(\d+) ítem #(\d+)(?: \((?:(\d+) de (\d+), )?([\s\S]*)\))?$/,
    (m) => ({
      label: withNote(
        m[3]
          ? `Cancelación de ${m[3]} de ${m[4]}, vuelve al inventario`
          : 'Producto cancelado, vuelve al inventario',
        m[5],
      ),
      refs: { order_id: n(m[1]), order_item_id: n(m[2]) },
    }),
  ],
  [
    /^REUSO-INSUMO: ticket KDS #(\d+), ítem #(\d+)/,
    (m) => ({
      label: 'Cancelado en cocina, vuelve al inventario',
      refs: { kitchen_ticket_id: n(m[1]), order_item_id: n(m[2]) },
    }),
  ],
  [
    /^Adiciones de la línea (\d+) \(([\s\S]*)\)$/,
    (m) => {
      const inner = parseMovementReason(m[2]);
      return {
        label: withNote('Adiciones del producto', inner.label ?? undefined),
        refs: { ...inner.refs, order_item_id: n(m[1]) },
      };
    },
  ],
  [
    /^POS Sale(?: - Order (\S+))?(?: \((?:cuentas financieras cobradas|pago digital confirmado)\))?(?: · combo ([\s\S]+))?$/,
    (m) => ({
      label: m[2] ? `Venta · combo ${m[2]}` : 'Venta',
      refs: m[1] ? { order_number: m[1] } : {},
    }),
  ],
  [
    /^Order (?:(\S+) )?(completed|delivered)(?: from cash session close| \(ORG-scope auto-fulfillment\))?(?: · combo ([\s\S]+))?$/,
    (m) => {
      const label = m[2] === 'delivered' ? 'Orden entregada' : 'Orden finalizada';
      return {
        label: m[3] ? `${label} · combo ${m[3]}` : label,
        refs: m[1] ? { order_number: m[1] } : {},
      };
    },
  ],
  [
    /^Refund #(\d+) restock plato \(orden #(\d+) ítem #(\d+)\)(?:: ([\s\S]*))?$/,
    (m) => ({
      label: withNote('Devolución', m[4]),
      refs: {
        refund_id: n(m[1]),
        order_id: n(m[2]),
        order_item_id: n(m[3]),
      },
    }),
  ],
  [
    /^Refund write-off #(\d+)(?:: ([\s\S]*))?$/,
    (m) => ({
      label: withNote('Devolución dada de baja', m[2]),
      refs: { refund_id: n(m[1]) },
    }),
  ],
  [
    /^Refund #(\d+)(?:: ([\s\S]*))?$/,
    (m) => ({
      label: withNote('Devolución', m[2]),
      refs: { refund_id: n(m[1]) },
    }),
  ],
  [
    /^reembolso #(\d+)$/,
    (m) => ({ label: 'devolución', refs: { refund_id: n(m[1]) } }),
  ],
  [
    /^Reversa entrega ítem orden — restock(?: \(([\s\S]*)\))?$/,
    (m) => ({
      label: withNote('Entrega cancelada, vuelve al inventario', m[1]),
      refs: { is_undelivered_line: true },
    }),
  ],
  [
    /^Purchase order receipt$/,
    () => ({ label: 'Recepción de compra', refs: { is_purchase: true } }),
  ],
  [
    /^(Despacho|Purchase receipt|Transfer-in|Customer return) remisión #(\d+)(?: \[DN-RCP#\d+\])?(?: · combo ([\s\S]+))?$/,
    (m) => {
      const label = {
        Despacho: 'Despacho con remisión',
        'Purchase receipt': 'Recepción de compra con remisión',
        'Transfer-in': 'Traslado recibido con remisión',
        'Customer return': 'Devolución del cliente con remisión',
      }[m[1]] as string;
      return {
        label: m[3] ? `${label} · combo ${m[3]}` : label,
        refs: { dispatch_note_id: n(m[2]) },
      };
    },
  ],
  [
    /^Reversa anulación \[VOID-REV#(\d+)\]/,
    (m) => ({
      label: 'Remisión anulada',
      refs: { dispatch_note_id: n(m[1]) },
    }),
  ],
  [
    /^Transfer (\S+) (dispatched|received) \(auto-fulfillment order #(\d+)\)$/,
    (m) => ({
      label:
        m[2] === 'dispatched'
          ? 'Traslado para una orden: salida'
          : 'Traslado para una orden: entrada',
      refs: { transfer_number: m[1], order_id: n(m[3]) },
    }),
  ],
  [
    /^(?:Stock transfer|Transfer) (\S+)(?: -)? (source|destination|dispatched|received|cancelled)\b/,
    (m) => ({
      label:
        m[2] === 'cancelled'
          ? 'Traslado cancelado, vuelve a la bodega de origen'
          : m[2] === 'source' || m[2] === 'dispatched'
            ? 'Traslado: salida de la bodega de origen'
            : 'Traslado: entrada a la bodega de destino',
      refs: { transfer_number: m[1] },
    }),
  ],
  [
    /^Merma de transferencia ([^\s:]+)(?:: ([\s\S]*))?$/,
    (m) => ({
      label: withNote('Pérdida en un traslado', m[2]),
      refs: { transfer_number: m[1] },
    }),
  ],
  [
    /^Merma de producción #(\d+) por cancelación de la orden #(\d+)(?:: ([\s\S]*))?$/,
    (m) => ({
      label: withNote('Producción perdida por orden cancelada', m[3]),
      refs: { production_order_id: n(m[1]), order_id: n(m[2]) },
    }),
  ],
  [
    /^Producción #(\d+) – adiciones \(pedido #(\d+)\)$/,
    (m) => ({
      label: 'Adiciones usadas en producción',
      refs: { production_order_id: n(m[1]), order_id: n(m[2]) },
    }),
  ],
  [
    /^Producción #(\d+)(?: – ([\s\S]+)| completada tras la entrega(?: · combo [\s\S]+)?)?$/,
    (m) => ({
      label: m[2] ? `Producción de ${m[2]}` : 'Producción',
      refs: { production_order_id: n(m[1]) },
    }),
  ],
  [
    /^Producción pedido programado \(orden #(\d+)\)$/,
    (m) => ({
      label: 'Producción de un pedido programado',
      refs: { order_id: n(m[1]) },
    }),
  ],
  [
    /^Entrega de plan de separado (\S+)$/,
    (m) => ({
      label: 'Entrega de un plan de separado',
      refs: { layaway_plan: m[1] },
    }),
  ],
  [
    /^Devolución #(\d+) · (reingreso|baja|reparación) · /,
    (m) => ({
      label: {
        reingreso: 'Devolución: vuelve al inventario',
        baja: 'Devolución: producto dado de baja',
        reparación: 'Devolución: producto para reparar',
      }[m[2]] as string,
      refs: { return_order_id: n(m[1]) },
    }),
  ],
  [
    /^Adjustment: (\w+)(?: \(Batch ID: \d+\))? - ([\s\S]*)$/,
    (m) => ({
      label: withNote(
        ADJUSTMENT_LABELS[m[1]] ?? 'Ajuste',
        m[2] === 'No description' ? undefined : m[2],
      ),
      refs: { adjustment_type: m[1] },
    }),
  ],
  [
    // El ajuste ya se eliminó: se nombra, pero no hay documento que abrir.
    /^Reversión del ajuste #\d+$/,
    () => ({ label: 'Ajuste eliminado', refs: {} }),
  ],
  [
    /^(Initial stock on product creation|Stock adjusted from product edit)(?:: ([\s\S]*))?$/,
    (m) => ({
      label: withNote(
        m[1].startsWith('Initial')
          ? 'Existencias iniciales del producto'
          : 'Existencias cambiadas al editar el producto',
        m[2],
      ),
      refs: {},
    }),
  ],
  [
    /^Batch (.+) (received|quantity used|transferred out|transferred in)$/,
    (m) => ({
      label: `Lote ${m[1]}: ${
        {
          received: 'recibido',
          'quantity used': 'unidades usadas',
          'transferred out': 'salida por traslado',
          'transferred in': 'entrada por traslado',
        }[m[2]]
      }`,
      refs: {},
    }),
  ],
];

export function parseMovementReason(
  reason: string | null | undefined,
): ParsedMovementReason {
  const text = reason?.trim();
  if (!text) return { label: null, refs: {} };
  if (FIXED_LABELS[text]) return { label: FIXED_LABELS[text], refs: {} };
  for (const [pattern, build] of RULES) {
    const match = text.match(pattern);
    if (match) return build(match);
  }
  return { label: text, refs: {} };
}

const TYPE_LABELS: Record<string, string> = {
  stock_in: 'Entrada',
  stock_out: 'Salida',
  transfer: 'Transferencia',
  adjustment: 'Ajuste',
  sale: 'Venta',
  return: 'Devolución',
  damage: 'Daño',
  expiration: 'Vencimiento',
  production: 'Producción',
  consumption: 'Consumo de insumos',
};

/** Módulos que reponen stock porque se canceló algo, no porque lo devolvieran. */
const CANCELLATION_MODULES = new Set([
  'order_item_cancellation',
  'order_item_cancel_delivered',
  'kitchen_ticket_cancellation',
]);

interface MovementKind {
  movement_type: string;
  source_module?: string | null;
}

export function isCancellationMovement(movement: MovementKind): boolean {
  return (
    movement.movement_type === 'return' &&
    CANCELLATION_MODULES.has(movement.source_module ?? '')
  );
}

export function movementTypeLabel(movement: MovementKind): string {
  if (isCancellationMovement(movement)) return 'Cancelación';
  return TYPE_LABELS[movement.movement_type] ?? movement.movement_type;
}
