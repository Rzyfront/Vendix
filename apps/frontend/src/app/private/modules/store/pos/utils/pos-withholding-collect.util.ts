/**
 * QUI-576 — Retención que reduce un cobro POS de contado.
 *
 * Decisión del dueño (1-dic-2026): un cliente agente retenedor nos retiene
 * igual de contado que a crédito, así que el POS cobra el NETO (total −
 * retención). El backend sólo descuenta la retención en el cobro directo que
 * entra por `POST /store/payments/pos` (`processPosPaymentTransaction`):
 * efectivo, tarjeta, transferencia o multimétodo de 2+ tramos. Pasarela
 * (Wompi/Wallet escalar), contra entrega, `flow/pay` y `POST /store/payments`
 * (orden adoptada) siguen cobrando el total, y aquí deben hacer lo mismo para
 * que el monto que ve el cajero sea el que se cobra.
 */

/**
 * Endpoint al que va el submit del cobro POS. Se decide en UN solo lugar
 * (`resolvePosChargeRoute`) para que el monto mostrado (neto o bruto) y la
 * ruta real nunca se desincronicen.
 *
 * - `pos_payments`: `POST /store/payments/pos` (descuenta la retención).
 * - `flow_pay`: orden existente por `POST /flow/pay` (cobra el bruto).
 * - `existing_digital_tip`: orden existente con propina digital (bruto).
 * - `adopted_order`: carrito adoptado (`linkedOrderId`) cobrado por
 *   `chargeAdoptedOrder` → `flow/pay` o `POST /store/payments` (bruto).
 */
export type PosChargeRoute =
  | 'pos_payments'
  | 'flow_pay'
  | 'existing_digital_tip'
  | 'adopted_order';

export interface PosChargeRouteInput {
  /** `delivery` siempre va por `processShippingSale` → `/store/payments/pos`. */
  checkoutIntent: string | null | undefined;
  /** Borrador reabierto y editado (`PUT /editor`). */
  editingOrderId: number | null;
  /** Orden adoptada en el carrito (`cartState.linkedOrderId`). */
  linkedOrderId: number | null | undefined;
  /** Para llevar con seriales: captura inmediata por la transacción POS. */
  immediateSerials: boolean;
  /** Multimétodo con tramo Wallet sobre un borrador reabierto. */
  walletMultiInExistingOrder: boolean;
  /** Borrador reabierto con propina y método Wompi/Wallet. */
  editingDigitalTip: boolean;
}

export function resolvePosChargeRoute(input: PosChargeRouteInput): PosChargeRoute {
  if (input.checkoutIntent === 'delivery') return 'pos_payments';
  const forcePosTransaction =
    input.immediateSerials || input.walletMultiInExistingOrder;
  if (input.editingOrderId != null) {
    if (input.editingDigitalTip) return 'existing_digital_tip';
    return forcePosTransaction ? 'pos_payments' : 'flow_pay';
  }
  // `processSaleWithPayment` desvía un carrito adoptado a `chargeAdoptedOrder`
  // salvo que se fuerce la transacción POS (`usePosOrderTransaction`).
  if (input.linkedOrderId != null && !forcePosTransaction) return 'adopted_order';
  return 'pos_payments';
}

/** Método de un cobro (escalar o de un tramo) para decidir si descuenta. */
export interface PosWithholdingMethod {
  type?: string | null;
  processingMode?: string | null;
}

export interface PosWithholdingCollectInput {
  /** Retención del preview del backend (`summary.withholdingAmount`). */
  withholding: number;
  /** El submit va a `POST /store/payments/pos` (ver `resolvePosChargeRoute`). */
  usesPosPaymentsEndpoint: boolean;
  /** Modo del collector: sólo `contado` cobra en el acto. */
  mode: string | null | undefined;
  /** Multimétodo de contado activo en el collector. */
  multiEnabled: boolean;
  /**
   * Tramos activos del multimétodo. Con 2+ el submit lleva `payments[]` y
   * descuenta; con 1 el collector lo degrada a un submit escalar y aplica la
   * regla del método de ese tramo.
   */
  multiLegs?: ReadonlyArray<{ methodType?: string | null; processingMode?: string | null }> | null;
  /** Método escalar elegido. */
  method?: PosWithholdingMethod | null;
}

const NON_DIRECT_METHOD_TYPES = new Set(['wompi', 'wallet', 'cash_on_delivery', 'addi']);

function isNonDirectMethod(method: PosWithholdingMethod | null | undefined): boolean {
  if (!method) return false;
  return (
    NON_DIRECT_METHOD_TYPES.has(String(method.type ?? '')) ||
    method.processingMode === 'ON_DELIVERY'
  );
}

export function resolvePosWithholdingToCollect(
  input: PosWithholdingCollectInput,
): number {
  const withholding = Number(input.withholding ?? 0) || 0;
  if (withholding <= 0) return 0;
  if (!input.usesPosPaymentsEndpoint) return 0;
  if (input.mode !== 'contado') return 0;
  if (input.multiEnabled) {
    const legs = input.multiLegs ?? [];
    // Un solo tramo se envía como escalar: misma regla que el método escalar.
    if (legs.length === 1) {
      return isNonDirectMethod({
        type: legs[0].methodType,
        processingMode: legs[0].processingMode,
      })
        ? 0
        : withholding;
    }
    return withholding;
  }
  return isNonDirectMethod(input.method) ? 0 : withholding;
}

/**
 * Neto a cobrar = bruto − retención. Si la retención no es menor que el bruto
 * (dato imposible) se cobra el bruto, igual que el backend.
 */
export function applyPosWithholding(gross: number, withholding: number): number {
  return withholding > 0 && withholding < gross
    ? Math.round((gross - withholding) * 100) / 100
    : gross;
}

export interface PosSaleWithholdingInput {
  /** Retención del preview del backend (`summary.withholdingAmount`). */
  withholding: number | null | undefined;
  /** «Guardar borrador» (`is_draft`): el backend no persiste retención. */
  isDraft: boolean;
}

/**
 * QUI-576 — Retención sufrida que la VENTA va a llevar (la que el backend
 * persiste como `role='suffered'`), sin importar si reduce el cobro.
 *
 * Distinta de {@link resolvePosWithholdingToCollect}: un cliente agente
 * retenedor retiene igual a crédito, contra entrega o con un método no
 * directo, aunque ahí se cobre el bruto. Esta cifra decide el aviso del
 * certificado y si el archivo pendiente se sube al terminar la venta; la otra,
 * sólo si se cobra el neto.
 */
export function resolvePosSaleWithholding(input: PosSaleWithholdingInput): number {
  if (input.isDraft) return 0;
  const withholding = Number(input.withholding ?? 0) || 0;
  return withholding > 0 ? withholding : 0;
}
