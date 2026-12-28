import type { IconName } from '../../../../../../shared/components/icon/icons.registry';

/**
 * Menú «…» de cada ítem en «Ítems de la Orden» (rediseño items-orden-stitch).
 *
 * Función pura: recibe los MISMOS predicados que antes decidían qué botón se
 * pintaba en la fila (`canDeliver`, `canResend`, `canCancelItem`, permisos,
 * cuenta dividida, orden cobrada…) y devuelve la lista ordenada de acciones.
 * No decide reglas de negocio nuevas: solo traduce visibilidad → menú.
 */
export type OrderItemMenuCode =
  | 'deliver'
  | 'fire'
  | 'toggle_fire_selection'
  | 'resend'
  | 'note'
  | 'view_kds'
  | 'view_production'
  | 'create_recipe'
  | 'refund'
  | 'reverse_delivered'
  | 'cancel';

export type OrderItemMenuTone = 'default' | 'success' | 'warning' | 'danger';

export interface OrderItemMenuAction {
  code: OrderItemMenuCode;
  label: string;
  icon: IconName;
  tone: OrderItemMenuTone;
  /** Va debajo del divisor (zona de reembolso/reversa/cancelación). */
  destructive: boolean;
  disabled: boolean;
  /** Motivo visible en tooltip cuando está deshabilitada (o ayuda breve). */
  reason?: string;
}

export interface OrderItemMenuContext {
  cancelled: boolean;
  hasNote: boolean;
  canEditNote: boolean;
  canDeliver: boolean;
  delivering: boolean;
  /**
   * Plato `prepared` aún no disparado: MISMO predicado que pintaba la casilla
   * «Enviar a cocina» de la fila en develop (selección para el lote).
   */
  canFire: boolean;
  /**
   * El plato está en `pendingKitchenItems()` (lo que el endpoint de disparo
   * acepta): solo entonces se ofrece «Enviar a cocina» por plato.
   */
  canFireNow: boolean;
  selectedForFire: boolean;
  firing: boolean;
  canResend: boolean;
  canUseResend: boolean;
  resendDisabledReason: string;
  /** Estado del enlace al KDS: sin badge KDS, con ticket o sin ticket aún. */
  kdsTicket: 'none' | 'linked' | 'missing';
  canViewProduction: boolean;
  canCreateRecipe: boolean;
  /** Mismo predicado que pintaba «Orden cobrada … Abrir Reembolso». */
  showRefund: boolean;
  canReverse: boolean;
  canUseReverse: boolean;
  reverseDisabledReason: string;
  canCancel: boolean;
  /** Cancelación en vuelo de este ítem (antes `[loading]` del botón). */
  cancelling: boolean;
  /** Reversa en vuelo de este ítem (antes `[loading]` del botón). */
  reversing: boolean;
  splitLocked: boolean;
  splitLockedReason: string;
}

export function buildOrderItemMenu(
  c: OrderItemMenuContext,
): OrderItemMenuAction[] {
  const out: OrderItemMenuAction[] = [];
  const main = (
    a: Omit<OrderItemMenuAction, 'destructive' | 'tone'> & { tone?: OrderItemMenuTone },
  ) => out.push({ tone: 'default', ...a, destructive: false });
  const danger = (a: Omit<OrderItemMenuAction, 'destructive'>) =>
    out.push({ ...a, destructive: true });

  if (c.canDeliver) {
    main({
      code: 'deliver',
      label: c.delivering ? 'Entregando…' : 'Entregar ítem',
      icon: 'check-circle',
      tone: 'success',
      disabled: c.delivering,
      reason: 'Marca este ítem como entregado al cliente',
    });
  }
  if (c.canFire) {
    if (c.canFireNow) {
      main({
        code: 'fire',
        label: 'Enviar a cocina',
        icon: 'chef-hat',
        disabled: c.firing,
        reason: 'Envía solo este plato a cocina ahora',
      });
    }
    main({
      code: 'toggle_fire_selection',
      label: c.selectedForFire ? 'Quitar de la selección' : 'Seleccionar para enviar',
      icon: 'list-checks',
      disabled: c.firing,
      reason: 'Junta varios platos y envíalos en una sola comanda desde el encabezado',
    });
  }
  if (c.canResend) {
    main({
      code: 'resend',
      label: 'Reenviar a cocina',
      icon: 'refresh-cw',
      disabled: !c.canUseResend,
      reason: c.canUseResend
        ? 'La comanda se perdió o hay que rehacer el plato'
        : c.resendDisabledReason,
    });
  }
  if (c.canEditNote) {
    main({
      code: 'note',
      label: c.hasNote ? 'Editar nota' : 'Agregar nota',
      icon: 'notebook-pen',
      disabled: false,
    });
  }
  if (c.kdsTicket !== 'none') {
    main({
      code: 'view_kds',
      label: 'Ver en el KDS',
      icon: 'external-link',
      disabled: c.kdsTicket === 'missing',
      reason:
        c.kdsTicket === 'missing'
          ? 'Este plato todavía no tiene ticket en la pantalla de cocina'
          : 'Abre el ticket de este plato en la pantalla de cocina',
    });
  }
  if (c.canViewProduction) {
    main({
      code: 'view_production',
      label: 'Ver orden de producción',
      icon: 'external-link',
      disabled: false,
    });
  }
  if (c.canCreateRecipe) {
    main({
      code: 'create_recipe',
      label: 'Crear receta',
      icon: 'book-open',
      tone: 'warning',
      disabled: false,
      reason: 'Esta línea va a producción y no tiene receta vigente',
    });
  }

  if (c.showRefund) {
    danger({
      code: 'refund',
      label: 'Procesar reembolso',
      icon: 'rotate-ccw',
      tone: 'warning',
      disabled: false,
      reason: 'Devuelve el dinero de este ítem al cliente',
    });
  }
  if (c.canReverse) {
    const disabled = c.splitLocked || !c.canUseReverse || c.reversing;
    danger({
      code: 'reverse_delivered',
      label: 'Cancelar ítem',
      icon: 'x-circle',
      tone: 'danger',
      disabled,
      reason: c.splitLocked
        ? c.splitLockedReason
        : c.reversing
          ? 'Cancelación en curso…'
          : c.canUseReverse
            ? 'Cancelar este producto ya entregado (pide motivo y qué pasó con él)'
            : c.reverseDisabledReason,
    });
  }
  // Igual que develop: «Cancelar» solo con `canCancelItem` y habilitado salvo
  // cuenta dividida. En una orden cobrada sigue habilitado: `cancelItem`
  // avisa y abre Reembolso (`cancellationBlockedByPayment`).
  if (!c.cancelled && c.canCancel) {
    danger({
      code: 'cancel',
      label: 'Cancelar ítem',
      icon: 'x-circle',
      tone: 'danger',
      disabled: c.splitLocked || c.cancelling,
      reason: c.splitLocked
        ? c.splitLockedReason
        : c.cancelling
          ? 'Cancelación en curso…'
          : 'Cancelar este ítem del pedido (queda visible, se excluye del total)',
    });
  }
  return out;
}

/** «2» → «2×»; cantidades con unidad («300 g») se muestran tal cual. */
export function orderItemQuantityBadge(label: string): string {
  return /^\d+([.,]\d+)?$/.test(label.trim()) ? `${label.trim()}×` : label;
}
