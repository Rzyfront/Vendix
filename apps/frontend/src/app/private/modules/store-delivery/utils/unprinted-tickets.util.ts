import type { ToastService } from '../../../../shared/components/toast/toast.service';

/**
 * El tiquete de despacho sale en la impresora de la tienda. Si no salió, el
 * repartidor lo pide allá: su app no imprime. El aviso no se va solo. Sin órdenes
 * en la lista, el servidor falló antes de saber cuáles.
 */
export function warnUnprintedTickets(
  toast: Pick<ToastService, 'show'>,
  orders: readonly string[] | undefined,
): void {
  if (!orders) return;
  const one = orders.length === 1;
  toast.show({
    title: 'Tiquete de despacho',
    description: !orders.length
      ? 'No se pudieron imprimir los tiquetes. Pídelos en la tienda.'
      : one
      ? `No se imprimió el de la orden ${orders[0]}. Pídelo en la tienda.`
      : `No se imprimieron los de las órdenes ${orders.join(', ')}. Pídelos en la tienda.`,
    variant: 'warning',
    duration: 0,
  });
}
