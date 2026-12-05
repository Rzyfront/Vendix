import { Injectable } from '@nestjs/common';

import {
  RequestContextService,
  type RequestContext,
} from '@common/context/request-context.service';
import {
  TenantContextRunner,
  type ResolvedTenantScope,
  type RunAsTenantOptions,
  type TenantTarget,
} from '@common/context/tenant-context-runner.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import type { OrganizationOperatingScope } from '@common/services/operating-scope.service';

import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { isApiPartnerOrg } from '../../../auth/helpers/api-partner-scope.helper';

/**
 * Runner del rail «Configurar DIAN» del aliado (C2b).
 *
 * Sustituye a `TenantContextRunner` SOLO dentro de `ApiPartnerFiscalModule`,
 * de modo que los controladores y el servicio de directorio de la consola de
 * super admin se reutilizan tal cual y alcanzan únicamente las tiendas del
 * aliado. Es la única pieza de este rail que decide qué tenant se alcanza.
 *
 * Reglas (todas antes de forjar):
 * 1. La organización sale del contexto autenticado, nunca de la URL.
 * 2. Esa organización debe ser `API_PARTNER` → si no, 403.
 * 3. Solo se alcanzan tiendas (`kind: 'store'`) cuya `organization_id` es la
 *    del contexto. Una tienda ajena o inexistente → 404 indistinguible; un
 *    objetivo de organización también es 404: el aliado no administra otras
 *    organizaciones ni la suya como entidad fiscal desde aquí.
 * 4. La organización debe facturar por tienda (`fiscal_scope = STORE`) → si
 *    no, 409.
 *
 * El contexto forjado es el de la tienda (`store_id` fijo) con
 * `is_super_admin: false`: los servicios de tienda acotan sus lecturas y
 * escrituras a esa tienda por el scope de Prisma. No cambia el `app_type` del
 * aliado: nunca se forja `STORE_ADMIN`, así que esto no abre la puerta de la
 * tienda (K1/K2 siguen intactos).
 */
@Injectable()
export class ApiPartnerStoreContextRunner extends TenantContextRunner {
  constructor(
    private readonly partnerPrisma: GlobalPrismaService,
    private readonly partnerFiscalScope: FiscalScopeService,
  ) {
    super(partnerPrisma, partnerFiscalScope);
  }

  override async resolve(target: TenantTarget): Promise<ResolvedTenantScope> {
    const organizationId = RequestContextService.getContext()?.organization_id;
    if (!Number.isInteger(organizationId) || (organizationId as number) <= 0) {
      throw new VendixHttpException(ErrorCodes.ORG_CONTEXT_001);
    }

    const organization = await this.partnerPrisma.organizations.findUnique({
      where: { id: organizationId as number },
      select: {
        id: true,
        name: true,
        slug: true,
        account_type: true,
        operating_scope: true,
      },
    });
    if (!isApiPartnerOrg(organization as { account_type?: string } | null)) {
      throw new VendixHttpException(ErrorCodes.API_PARTNER_REQUIRED);
    }

    if (
      target.kind !== 'store' ||
      !Number.isInteger(target.store_id) ||
      target.store_id <= 0
    ) {
      throw new VendixHttpException(ErrorCodes.ORG_STORE_001);
    }

    // El filtro por organización va en el `where`: una tienda de otra
    // organización es indistinguible de una inexistente.
    const store = await this.partnerPrisma.stores.findFirst({
      where: { id: target.store_id, organization_id: organizationId as number },
      select: { id: true, name: true, is_active: true },
    });
    if (!store) {
      throw new VendixHttpException(ErrorCodes.ORG_STORE_001);
    }

    const fiscal_scope = await this.partnerFiscalScope.requireFiscalScope(
      organizationId as number,
    );
    if (fiscal_scope !== 'STORE') {
      throw new VendixHttpException(
        ErrorCodes.API_PARTNER_FISCAL_SCOPE_STORE_REQUIRED,
      );
    }

    return {
      organization_id: organizationId as number,
      store_id: store.id,
      fiscal_scope,
      operating_scope: (organization!.operating_scope ??
        'STORE') as OrganizationOperatingScope,
      organization_name: organization!.name,
      organization_slug: organization!.slug ?? null,
      store_name: store.name,
      store_is_active: store.is_active,
    };
  }

  override async runAsTenant<T>(
    target: TenantTarget,
    options: RunAsTenantOptions,
    fn: (scope: ResolvedTenantScope) => Promise<T>,
  ): Promise<T> {
    const scope = await this.resolve(target);
    const ambient = RequestContextService.getContext();

    const forged: RequestContext = {
      user_id: options.actor.user_id,
      email: options.actor.email,
      organization_id: scope.organization_id,
      store_id: scope.store_id ?? undefined,
      // El app_type del aliado (`API_PARTNER_ADMIN`), nunca `STORE_ADMIN`.
      app_type: ambient?.app_type,
      roles: ambient?.roles ?? [],
      permissions: options.permissions,
      is_super_admin: false,
      is_owner: ambient?.is_owner ?? false,
      request_id: RequestContextService.getRequestId(),
      // Sin `access_token`: el api-bridge de IA no debe replayar la credencial
      // del aliado desde un contexto de tienda.
    };

    return RequestContextService.runIsolated(forged, () => fn(scope));
  }
}
