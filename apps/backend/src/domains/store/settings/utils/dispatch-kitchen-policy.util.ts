import { normalizeKitchenMode } from '../../kitchen-fire/kitchen-mode.util';

/**
 * Qué platos entrega el despacho:
 * - `off`: ninguno; la cocina los entrega antes, como siempre.
 * - `ready`: los que la pantalla marcó listos.
 * - `all`: todos los enviados a cocina (física: nadie los marca listos).
 */
export type DeliverDishesPolicy = 'off' | 'ready' | 'all';

/**
 * Lo elegido por la tienda manda. Sin elección se decide con el modo de cocina
 * ACTUAL: cambiar de modo cambia el valor de entrada sin reescribir ajustes.
 */
export function resolveDeliverDishesPolicy(settings: unknown): DeliverDishesPolicy {
  const { dispatch, restaurant } = (settings ?? {}) as {
    dispatch?: { deliver_dishes_on_dispatch?: unknown } | null;
    restaurant?: { kitchen_mode?: unknown } | null;
  };
  const physical = normalizeKitchenMode(restaurant?.kitchen_mode) === 'physical';
  const chosen = dispatch?.deliver_dishes_on_dispatch;
  const enabled = typeof chosen === 'boolean' ? chosen : physical;
  if (!enabled) return 'off';
  return physical ? 'all' : 'ready';
}

/**
 * ¿El tiquete sale solo al despachar? Sin elección, solo en cocina física. La
 * misma regla que `printsTicketOnDispatch` en la web.
 */
export function printsTicketOnDispatch(settings: unknown): boolean {
  const { dispatch, restaurant } = (settings ?? {}) as {
    dispatch?: { ticket_print?: unknown } | null;
    restaurant?: { kitchen_mode?: unknown } | null;
  };
  const choice = dispatch?.ticket_print;
  if (choice == null) return normalizeKitchenMode(restaurant?.kitchen_mode) === 'physical';
  return choice === 'on_dispatch' || choice === 'both';
}

/** `client`: un `tx` o un servicio prisma con scope. */
export async function loadDeliverDishesPolicy(
  client: {
    store_settings: {
      findFirst(args: {
        where: { store_id: number };
        select: { settings: true };
      }): PromiseLike<{ settings: unknown } | null>;
    };
  },
  store_id: number,
): Promise<DeliverDishesPolicy> {
  const row = await client.store_settings.findFirst({
    where: { store_id },
    select: { settings: true },
  });
  return resolveDeliverDishesPolicy(row?.settings);
}
