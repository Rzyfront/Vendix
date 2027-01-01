import { computed, inject, type Signal } from '@angular/core';
import type { Router } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { parseApiError } from '../../../../../core/utils/parse-api-error';
import type { ToastService } from '../../../../../shared/components/index';
import type {
  DeliveredFromOrder,
  DispatchNotesService,
} from '../../dispatch-notes/services/dispatch-notes.service';
import type { DispatchMethod } from '../components/dispatch-method-selector-modal/dispatch-method-selector-modal.component';
import type { Order } from '../interfaces/order.interface';

/** Lo que comparten el POS, el detalle y el listado para despachar una orden. */

interface DispatchMethodFlags {
  enable_dispatch_with_remision?: boolean;
  enable_dispatch_direct_delivery?: boolean;
  enable_dispatch_to_pool?: boolean;
}

/**
 * QUI-844 — métodos que la tienda ofrece, con `?? true` para tiendas
 * persistidas antes de estos flags (todo habilitado, como antes).
 */
export function enabledDispatchMethods(
  dispatch: DispatchMethodFlags | null | undefined,
): DispatchMethod[] {
  const methods: Array<{ method: DispatchMethod; flag: boolean }> = [
    { method: 'with-note', flag: dispatch?.enable_dispatch_with_remision ?? true },
    { method: 'direct', flag: dispatch?.enable_dispatch_direct_delivery ?? true },
    { method: 'to-dispatch', flag: dispatch?.enable_dispatch_to_pool ?? true },
  ];
  return methods.filter((m) => m.flag).map((m) => m.method);
}

/**
 * Con qué método arranca «Despachar» sin preguntar: el único activo en la
 * tienda o su predeterminado, si la persona puede usarlo (`available`).
 * `null`: preguntar. Tener permiso para uno solo no basta.
 */
export function presetDispatchMethod(
  available: DispatchMethod[],
  dispatch:
    | (DispatchMethodFlags & { default_method?: DispatchMethod | 'ask' | null })
    | null
    | undefined,
): DispatchMethod | null {
  const store = enabledDispatchMethods(dispatch);
  const preset = store.length === 1 ? store[0] : dispatch?.default_method;
  return available.find((method) => method === preset) ?? null;
}

/**
 * Formas de despacho activas que además puede usar esta persona. Se llama en
 * un contexto de inyección (campo de un componente).
 */
export function injectOrderDispatchMethods(): Signal<DispatchMethod[]> {
  const auth = inject(AuthFacade);
  const settings = inject(StoreSettingsFacade);
  return computed(() => {
    if (!auth.hasPermission('store:dispatch_notes:create')) return [];
    const canDeliver = auth.hasPermission('store:dispatch_notes:deliver');
    return enabledDispatchMethods(settings.dispatch()).filter(
      (method) => method !== 'direct' || canDeliver,
    );
  });
}

/** Por qué no hay ninguna forma de despachar: la tienda las apagó o falta el permiso. */
export function noDispatchMethodMessage(
  dispatch: DispatchMethodFlags | null | undefined,
): string {
  return enabledDispatchMethods(dispatch).length > 0
    ? 'No tienes permiso para despachar órdenes.'
    : 'Esta tienda no tiene ningún método de despacho habilitado. Actívalo en Configuración → Industria → Despachos.';
}

/**
 * La orden admite «Enviar». La regla la decide el servidor: `can_send` en las
 * filas del listado y `available_actions` en la orden completa. El estado se
 * mira aparte porque el stream en vivo solo cambia ese campo de la fila.
 */
export function canSendOrder(order: Order): boolean {
  if (order.state !== 'processing' && order.state !== 'pending_payment') return false;
  if (order.can_send !== undefined) return order.can_send;
  return (
    order.dispatch_fulfillment !== 'full' &&
    !!order.available_actions?.some((a) => a.code === 'dispatch_order' && a.enabled)
  );
}

/**
 * Un domicilio no se despacha sin dirección de entrega. La misma regla del
 * servidor: una dirección guardada sin la calle no cuenta.
 */
export function isMissingShippingAddress(order: Order): boolean {
  if (order.delivery_type !== 'home_delivery') return false;
  const snapshot = order.shipping_address_snapshot;
  const street = snapshot?.['address_line1'] ?? snapshot?.['line1'] ?? snapshot?.['address'];
  if (typeof street === 'string' && street.trim()) return false;
  const saved = order.addresses_orders_shipping_address_idToaddresses;
  // Con solo el id no se sabe si trae la calle: decide el servidor.
  return saved ? !saved.address_line1?.trim() : !order.shipping_address_id;
}

/**
 * «Entrega completa»: platos, remisión SIN ruta con todo lo pendiente y entrega,
 * en una sola operación del servidor. El estado final de la orden lo deriva él.
 */
export function deliverWholeOrder(
  dispatchNotes: DispatchNotesService,
  orderId: number,
  courierName: string,
): Promise<DeliveredFromOrder> {
  return firstValueFrom(
    dispatchNotes.deliverFromOrder(orderId, { courier_name: courierName }),
  );
}

/** Un borrador no despacha: ni entrega platos, ni imprime, ni cambia la orden. */
export const DRAFT_NOTE_SAVED =
  'Remisión guardada en borrador. Confírmala para despachar la orden.';

export const NOTE_GENERATED = 'Remisión generada';

/**
 * Qué decir tras generar una remisión confirmada, con la orden ya releída: el
 * servidor la marca enviada solo si con ella salió todo lo que faltaba. Con
 * todo remitido y la orden aún en preparación, falta que salgan todas sus
 * remisiones (confirmar un borrador, o la ruta).
 */
export function generatedNoteMessage(
  order: Pick<Order, 'state' | 'dispatch_fulfillment'>,
): string {
  if (order.state === 'shipped') return 'Orden despachada y marcada como enviada';
  if (order.state === 'processing' || order.state === 'pending_payment') {
    if (order.dispatch_fulfillment === 'full') {
      return 'Remisión generada. La orden queda enviada cuando salgan todas sus remisiones.';
    }
    return 'Remisión generada. La orden sigue en preparación: falta despachar el resto.';
  }
  return NOTE_GENERATED;
}

/** Aviso de un despacho fallido: qué producto falta, qué dato falta o por qué. */
export function showDispatchError(
  ui: { toast: ToastService; router: Router; addAddress?: () => void },
  error: unknown,
  fallback: string,
): void {
  const raw = (error as { cause?: unknown } | null)?.cause ?? error;
  const parsed = parseApiError(raw);
  if (parsed.stockShortages?.length) {
    // Todas las líneas cortas a la vista; el botón lleva al primer producto.
    const product = parsed.stockShortages.find((item) => item.product_id > 0);
    ui.toast.show({
      description: parsed.userMessage,
      variant: 'error',
      duration: 8000,
      ...(product
        ? {
            action: {
              label: 'Ver producto',
              onClick: () =>
                void ui.router.navigate(['/admin/products/edit', product.product_id]),
            },
          }
        : {}),
    });
    return;
  }
  const { addAddress } = ui;
  if (parsed.errorCode === 'DISPATCH_NOTE_NO_SHIPPING_ADDRESS' && addAddress) {
    ui.toast.show({
      description: parsed.userMessage,
      variant: 'error',
      duration: 10000,
      action: { label: 'Agregar dirección', onClick: () => addAddress() },
    });
    return;
  }
  // El `message` de un error HTTP es «Http failure response for …»: primero va
  // la explicación del servidor.
  ui.toast.error(
    (parsed.errorCode ? parsed.userMessage : null) ||
      (error as Error | null)?.message ||
      parsed.userMessage ||
      fallback,
  );
}
