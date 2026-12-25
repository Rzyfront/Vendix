import {
  RequestContext,
  RequestContextService,
} from '@common/context/request-context.service';

/**
 * QUI-1284 · Persona de la tienda que está cobrando, para
 * `payments.collected_by_user_id`. `null` cuando nadie de la tienda cobra: un
 * webhook, un proceso automático, una llave de API o un cliente en la tienda en
 * línea.
 *
 * Lee SOLO el contexto de esta petición. `RequestContextService.getUserId()`
 * cae al último contexto conocido cuando no hay petición, y en un proceso
 * automático eso atribuiría el cobro a otra persona.
 */
export function currentCollectorUserId(): number | null {
  return collectorOf(RequestContextService.asyncLocalStorage?.getStore?.());
}

function collectorOf(context: RequestContext | undefined): number | null {
  const userId = context?.user_id;
  if (!userId || !Number.isInteger(userId) || userId < 1) return null;
  if (context.auth_source === 'api_key') return null;
  if (context.app_type === 'STORE_ECOMMERCE') return null;
  const roles = context.roles ?? [];
  if (roles.length > 0 && roles.every((role) => role === 'customer')) return null;
  return userId;
}
