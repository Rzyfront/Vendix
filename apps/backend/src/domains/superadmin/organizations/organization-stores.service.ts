import { Injectable, NotFoundException } from '@nestjs/common';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';

/** `API_PARTNER` may not be in the generated enum yet: compare the literal. */
const API_PARTNER = 'API_PARTNER';

export interface OrganizationStoreDian {
  configuration_type: string;
  environment: string;
  enablement_status: string;
}

export interface OrganizationStoreRow {
  id: number;
  name: string;
  slug: string;
  is_active: boolean;
  legal_name: string | null;
  nit: string | null;
  dv: string | null;
  subscription: {
    state: string;
    plan_name: string | null;
    current_period_end: Date | null;
  } | null;
  dian: OrganizationStoreDian[];
}

export interface OrganizationStoreFiscalEntry {
  organization: { id: number; name: string; account_type: string | null; is_api_partner: boolean };
  store: { id: number; name: string; is_active: boolean };
  fiscal_scope: 'STORE' | 'ORGANIZATION';
  /** Tenant-console target (`superadmin/tenants/:scope/:tenantId`) holding the fiscal configuration. */
  target: { scope: 'stores' | 'organizations'; tenant_id: number };
}

/**
 * «Tiendas» tab of the organization profile in the Super Admin console (S19,
 * C5): every store of the organization with its NIT, subscription state and
 * DIAN status per document type. Partner organizations read «Aliado API».
 * Read only; the controller is Super Admin only.
 */
@Injectable()
export class OrganizationStoresService {
  constructor(private readonly prisma: GlobalPrismaService) {}

  async list(organizationId: number) {
    const organization = await this.prisma.organizations.findUnique({
      where: { id: organizationId },
      select: { id: true, name: true, account_type: true },
    });
    if (!organization) {
      throw new NotFoundException('Organization not found');
    }

    const stores = await this.prisma.stores.findMany({
      where: { organization_id: organizationId },
      select: {
        id: true,
        name: true,
        slug: true,
        is_active: true,
        legal_name: true,
        tax_id: true,
        tax_id_dv: true,
        subscription: {
          select: {
            state: true,
            current_period_end: true,
            plan: { select: { name: true } },
          },
        },
        dian_configurations: {
          select: {
            configuration_type: true,
            environment: true,
            enablement_status: true,
            is_default: true,
          },
          orderBy: [{ configuration_type: 'asc' }, { is_default: 'desc' }],
        },
      },
      orderBy: { name: 'asc' },
    });

    return {
      organization: {
        id: organization.id,
        name: organization.name,
        account_type: (organization.account_type as string | null) ?? null,
        is_api_partner: (organization.account_type as string | null) === API_PARTNER,
      },
      stores: stores.map((s: any): OrganizationStoreRow => ({
        id: s.id,
        name: s.name,
        slug: s.slug,
        is_active: s.is_active,
        legal_name: s.legal_name ?? null,
        nit: s.tax_id ?? null,
        dv: s.tax_id_dv ?? null,
        subscription: s.subscription
          ? {
              state: s.subscription.state,
              plan_name: s.subscription.plan?.name ?? null,
              current_period_end: s.subscription.current_period_end ?? null,
            }
          : null,
        dian: this.onePerType(s.dian_configurations ?? []),
      })),
    };
  }

  /**
   * «Configuración fiscal» of one store of the organization (Super Admin).
   *
   * The store is looked up INSIDE the organization (`id` + `organization_id`
   * in the same where): a store id of another organization is a 404, exactly
   * like an unknown one, so the route never confirms that a foreign store
   * exists. The platform organization is not administered from the tenant
   * console, so it is a 404 too.
   *
   * Returns where the fiscal configuration lives: the store itself, or the
   * organization when it owns a single fiscal identity (`fiscal_scope =
   * ORGANIZATION`). Same fallback ladder as `FiscalScopeService`.
   */
  async fiscalEntry(organizationId: number, storeId: number): Promise<OrganizationStoreFiscalEntry> {
    const organization = await this.prisma.organizations.findUnique({
      where: { id: organizationId },
      select: {
        id: true,
        name: true,
        account_type: true,
        is_platform: true,
        fiscal_scope: true,
        operating_scope: true,
      },
    });
    if (!organization || organization.is_platform) {
      throw new NotFoundException('Organization not found');
    }

    const store = await this.prisma.stores.findFirst({
      where: { id: storeId, organization_id: organizationId },
      select: { id: true, name: true, is_active: true },
    });
    if (!store) {
      throw new NotFoundException('Store not found in this organization');
    }

    const accountType = (organization.account_type as string | null) ?? null;
    const fiscalScope = (organization.fiscal_scope ??
      organization.operating_scope ??
      (accountType === 'MULTI_STORE_ORG' ? 'ORGANIZATION' : 'STORE')) as 'STORE' | 'ORGANIZATION';

    return {
      organization: {
        id: organization.id,
        name: organization.name,
        account_type: accountType,
        is_api_partner: accountType === API_PARTNER,
      },
      store: { id: store.id, name: store.name, is_active: store.is_active },
      fiscal_scope: fiscalScope,
      target:
        fiscalScope === 'ORGANIZATION'
          ? { scope: 'organizations', tenant_id: organization.id }
          : { scope: 'stores', tenant_id: store.id },
    };
  }

  /** One row per document type: the default configuration wins (ordered first). */
  private onePerType(configs: Array<OrganizationStoreDian & { is_default?: boolean }>): OrganizationStoreDian[] {
    const byType = new Map<string, OrganizationStoreDian>();
    for (const c of configs) {
      if (byType.has(c.configuration_type)) continue;
      byType.set(c.configuration_type, {
        configuration_type: c.configuration_type,
        environment: c.environment,
        enablement_status: c.enablement_status,
      });
    }
    return [...byType.values()];
  }
}
