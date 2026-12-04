import { RequestContextService } from '../context/request-context.service';
import type { StoreVisibilityContext } from './store-visibility.helper';

/** Lo mínimo de `FiscalScopeService` que hace falta (evita un import circular). */
interface FiscalScopeReader {
  getFiscalScope(organization_id: number): Promise<'STORE' | 'ORGANIZATION'>;
}

/**
 * Contexto de `storeVisibilityWhere` para la petición en curso. Una petición
 * de organización (`ORG_ADMIN` o sin tienda) devuelve `store_id: null`: no
 * filtra nada, igual que la base.
 */
export async function resolveStoreVisibilityContext(
  fiscalScope: FiscalScopeReader | undefined,
): Promise<StoreVisibilityContext> {
  const context = RequestContextService.getContext();
  const store_id = context?.store_id ?? null;
  const organization_id = context?.organization_id;
  if (!store_id || !organization_id || context?.app_type === 'ORG_ADMIN') {
    return { fiscal_scope: null, store_id: null };
  }
  // Sin lector (solo specs que construyen con `new`): falla cerrado, con la
  // regla más estricta. En la app el servicio siempre se inyecta.
  const fiscal_scope = fiscalScope
    ? await fiscalScope.getFiscalScope(organization_id)
    : 'ORGANIZATION';
  return { fiscal_scope, store_id };
}
