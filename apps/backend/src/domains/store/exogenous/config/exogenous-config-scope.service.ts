import { Injectable } from '@nestjs/common';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import type { ExogenousConfigContext } from './exogenous-config.service';

export type ExogenousConfigAccess = 'read' | 'write';

/**
 * FF1 (A1, A5 · S15; RF0.2): de qué entidad fiscal (NIT) es la configuración.
 *
 * - `fiscal_scope` ORGANIZATION: la entidad es la de la organización. La
 *   organización la edita; la tienda solo la consulta.
 * - `fiscal_scope` STORE: la entidad es la de la tienda; la editan la tienda y
 *   la organización (apuntando a esa tienda).
 */
@Injectable()
export class ExogenousConfigScopeService {
  constructor(private readonly fiscal_scope: FiscalScopeService) {}

  /**
   * @param caller `store` cuando la petición llega por `/store/exogenous/config`.
   * @returns `null` solo en lectura, cuando la entidad aún no existe.
   */
  async resolve(params: {
    caller: 'store' | 'organization';
    access: ExogenousConfigAccess;
    organization_id: number;
    store_id: number | null;
    user_id?: number | null;
  }): Promise<ExogenousConfigContext | null> {
    const scope = await this.fiscal_scope.getFiscalScope(params.organization_id);
    if (
      params.caller === 'store' &&
      params.access === 'write' &&
      scope !== 'STORE'
    ) {
      throw new VendixHttpException(ErrorCodes.EXOGENOUS_CONFIG_READ_ONLY);
    }
    const store_id = scope === 'STORE' ? params.store_id : null;

    if (params.access === 'read') {
      const accounting_entity_id =
        await this.fiscal_scope.findFiscalAccountingEntityId({
          organization_id: params.organization_id,
          store_id,
        });
      if (accounting_entity_id == null) return null;
      return {
        organization_id: params.organization_id,
        accounting_entity_id,
        user_id: params.user_id ?? null,
      };
    }

    const entity = await this.fiscal_scope.resolveAccountingEntityForFiscal({
      organization_id: params.organization_id,
      store_id,
    });
    if (!entity?.id) {
      throw new VendixHttpException(ErrorCodes.EXOGENOUS_FISCAL_ENTITY_MISSING);
    }
    return {
      organization_id: params.organization_id,
      accounting_entity_id: entity.id,
      user_id: params.user_id ?? null,
    };
  }

  /** Lectura que necesita la entidad (detalle, historial). */
  requireContext(ctx: ExogenousConfigContext | null): ExogenousConfigContext {
    if (!ctx) {
      throw new VendixHttpException(ErrorCodes.EXOGENOUS_FISCAL_ENTITY_MISSING);
    }
    return ctx;
  }
}
