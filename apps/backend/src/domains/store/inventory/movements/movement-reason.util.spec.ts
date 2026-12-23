import { movementTypeLabel, parseMovementReason } from './movement-reason.util';

describe('parseMovementReason (QUI-1367)', () => {
  it.each([
    [
      'Fire-to-kitchen add-on (order #12 – item #34)',
      'Adición enviada a cocina',
      { order_id: 12, order_item_id: 34 },
    ],
    [
      'Fire-to-kitchen (order #12 – item #34)',
      'Preparación enviada a cocina',
      { order_id: 12, order_item_id: 34 },
    ],
    [
      'REUSO-INSUMO: orden #1762 ítem #2661 (1 de 4, Fallo impresora)',
      'Cancelación de 1 de 4, vuelve al inventario: Fallo impresora',
      { order_id: 1762, order_item_id: 2661 },
    ],
    [
      'REUSO-INSUMO: orden #1 ítem #2 (se cayó (dos veces))',
      'Producto cancelado, vuelve al inventario: se cayó (dos veces)',
      { order_id: 1, order_item_id: 2 },
    ],
    [
      'REUSO-INSUMO: ticket KDS #7, ítem #8',
      'Cancelado en cocina, vuelve al inventario',
      { kitchen_ticket_id: 7, order_item_id: 8 },
    ],
    [
      'Adiciones de la línea 9 (POS Sale)',
      'Adiciones del producto: Venta',
      { order_item_id: 9 },
    ],
    [
      'Adiciones de la línea 9 (reembolso #3)',
      'Adiciones del producto: devolución',
      { order_item_id: 9, refund_id: 3 },
    ],
    ['POS Sale', 'Venta', {}],
    ['POS Sale - Order POS-1-22', 'Venta', { order_number: 'POS-1-22' }],
    ['POS Sale (pago digital confirmado) · combo Almuerzo', 'Venta · combo Almuerzo', {}],
    ['Order completed from cash session close', 'Orden finalizada', {}],
    ['Order POS-1-2 completed', 'Orden finalizada', { order_number: 'POS-1-2' }],
    ['Refund #5: llegó roto', 'Devolución: llegó roto', { refund_id: 5 }],
    [
      'Refund #5 restock plato (orden #6 ítem #7): frío',
      'Devolución: frío',
      { refund_id: 5, order_id: 6, order_item_id: 7 },
    ],
    ['Purchase order receipt', 'Recepción de compra', { is_purchase: true }],
    [
      'Purchase receipt remisión #4 [DN-RCP#4]',
      'Recepción de compra con remisión',
      { dispatch_note_id: 4 },
    ],
    ['Reversa anulación [VOID-REV#4]', 'Remisión anulada', { dispatch_note_id: 4 }],
    [
      'Stock transfer TR-0009 - source',
      'Traslado: salida de la bodega de origen',
      { transfer_number: 'TR-0009' },
    ],
    [
      'Transfer TR-0009 cancelled — return to origin',
      'Traslado cancelado, vuelve a la bodega de origen',
      { transfer_number: 'TR-0009' },
    ],
    [
      'Transfer TR-9 dispatched (auto-fulfillment order #55)',
      'Traslado para una orden: salida',
      { transfer_number: 'TR-9', order_id: 55 },
    ],
    ['Producción #3 – Pan – integral', 'Producción de Pan – integral', { production_order_id: 3 }],
    [
      'Producción #3 – adiciones (pedido #8)',
      'Adiciones usadas en producción',
      { production_order_id: 3, order_id: 8 },
    ],
    [
      'Adjustment: count_variance (Batch ID: 2) - No description',
      'Diferencia de conteo',
      { adjustment_type: 'count_variance' },
    ],
    ['Entrega de plan de separado #12', 'Entrega de un plan de separado', { layaway_plan: '#12' }],
    [
      'Devolución #6 · reingreso · estado good motivo 2',
      'Devolución: vuelve al inventario',
      { return_order_id: 6 },
    ],
  ])('%s', (reason, label, refs) => {
    expect(parseMovementReason(reason)).toEqual({ label, refs });
  });

  it('respeta lo que escribió una persona y no toma referencias de su texto', () => {
    const text = 'Conteo del lunes, ver orden #99';
    expect(parseMovementReason(text)).toEqual({ label: text, refs: {} });
    expect(parseMovementReason('Refund #5: cambio por la orden #99').refs).toEqual({
      refund_id: 5,
    });
  });

  it('sin motivo no inventa uno', () => {
    expect(parseMovementReason(null)).toEqual({ label: null, refs: {} });
  });

  it('separa la cancelación de la devolución', () => {
    expect(
      movementTypeLabel({ movement_type: 'return', source_module: 'order_item_cancellation' }),
    ).toBe('Cancelación');
    expect(movementTypeLabel({ movement_type: 'return' })).toBe('Devolución');
  });
});
