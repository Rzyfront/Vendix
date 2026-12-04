import { BadRequestException, Injectable } from '@nestjs/common';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import {
  FiscalScopeService,
  OrganizationFiscalScope,
} from '@common/services/fiscal-scope.service';
import {
  OperatingScopeService,
  OrganizationOperatingScope,
} from '@common/services/operating-scope.service';

export interface FiscalOperationsContext {
  organization_id: number;
  store_id: number | null;
  fiscal_scope: OrganizationFiscalScope;
  operating_scope: OrganizationOperatingScope;
  accounting_entity_id: number;
  accounting_entity: any;
  /**
   * Tienda de la petición cuando viene del panel de tienda (la fija
   * `resolveForStore`). `store_id` queda en null con fiscal_scope ORGANIZATION,
   * así que el filtro por tienda (F1-R4) lee este campo. Ausente en
   * peticiones de organización, jobs y listeners.
   */
  request_store_id?: number | null;
}

@Injectable()
export class FiscalContextResolverService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly fiscalScope: FiscalScopeService,
    private readonly operatingScope: OperatingScopeService,
  ) {}

  async resolveForStore(): Promise<FiscalOperationsContext> {
    const context = RequestContextService.getContext();
    if (!context?.organization_id || !context?.store_id) {
      throw new BadRequestException('Store fiscal context is required');
    }

    const resolved = await this.resolve({
      organization_id: context.organization_id,
      store_id: context.store_id,
      require_single_entity: true,
    });
    return { ...resolved, request_store_id: context.store_id };
  }

  async resolveForOrganization(params?: {
    store_id?: number | null;
    require_single_entity?: boolean;
  }): Promise<FiscalOperationsContext> {
    const context = RequestContextService.getContext();
    if (!context?.organization_id) {
      throw new BadRequestException('Organization fiscal context is required');
    }

    return this.resolve({
      organization_id: context.organization_id,
      store_id: params?.store_id ?? null,
      require_single_entity: params?.require_single_entity ?? true,
    });
  }

  async resolveManyForOrganization(): Promise<FiscalOperationsContext[]> {
    const context = RequestContextService.getContext();
    if (!context?.organization_id) {
      throw new BadRequestException('Organization fiscal context is required');
    }

    const operating_scope = await this.operatingScope.requireOperatingScope(
      context.organization_id,
    );
    const fiscal_scope = await this.fiscalScope.requireFiscalScope(
      context.organization_id,
    );

    if (fiscal_scope === 'ORGANIZATION') {
      return [
        await this.resolve({
          organization_id: context.organization_id,
          store_id: null,
          require_single_entity: true,
        }),
      ];
    }

    const stores = await this.prisma.stores.findMany({
      where: { organization_id: context.organization_id, is_active: true },
      select: { id: true },
      orderBy: { id: 'asc' },
    });

    const contexts = await Promise.all(
      stores.map((store) =>
        this.resolve({
          organization_id: context.organization_id!,
          store_id: store.id,
          require_single_entity: true,
          known_scopes: { fiscal_scope, operating_scope },
        }),
      ),
    );

    return contexts;
  }

  /**
   * Contexto fiscal de un tenant SIN request (job diario del calendario
   * tributario, hook de settings). `store_id` solo cuenta con fiscal_scope
   * STORE; con ORGANIZATION se resuelve la entidad consolidada.
   */
  async resolveForTenant(params: {
    organization_id: number;
    store_id?: number | null;
  }): Promise<FiscalOperationsContext> {
    return this.resolve({
      organization_id: params.organization_id,
      store_id: params.store_id ?? null,
      require_single_entity: true,
    });
  }

  private async resolve(params: {
    organization_id: number;
    store_id?: number | null;
    require_single_entity: boolean;
    known_scopes?: {
      fiscal_scope: OrganizationFiscalScope;
      operating_scope: OrganizationOperatingScope;
    };
  }): Promise<FiscalOperationsContext> {
    const fiscal_scope =
      params.known_scopes?.fiscal_scope ??
      (await this.fiscalScope.requireFiscalScope(params.organization_id));
    const operating_scope =
      params.known_scopes?.operating_scope ??
      (await this.operatingScope.requireOperatingScope(params.organization_id));

    if (operating_scope === 'STORE' && fiscal_scope === 'ORGANIZATION') {
      throw new BadRequestException(
        'Invalid scope combination: operating_scope=STORE cannot use fiscal_scope=ORGANIZATION',
      );
    }

    if (
      params.require_single_entity &&
      fiscal_scope === 'STORE' &&
      !params.store_id
    ) {
      // FQ4 (RQ4.2 · O-02): la organización declara por tienda; la UI pone el
      // foco en el selector de tienda con `details.field = store_id`.
      throw new VendixHttpException(ErrorCodes.FISCAL_STORE_REQUIRED_001);
    }

    const accounting_entity =
      await this.fiscalScope.resolveAccountingEntityForFiscal({
        organization_id: params.organization_id,
        store_id: fiscal_scope === 'STORE' ? params.store_id : null,
      });

    return {
      organization_id: params.organization_id,
      store_id: fiscal_scope === 'STORE' ? params.store_id! : null,
      fiscal_scope,
      operating_scope,
      accounting_entity_id: accounting_entity.id,
      accounting_entity,
    };
  }
}
