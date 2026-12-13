import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import Redis from 'ioredis';
import { REDIS_CLIENT } from '../../../../common/redis/redis.module';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { PlatformOrgService } from '../../../../common/services/platform-org.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import {
  DEFAULT_ACCOUNT_MAPPINGS,
  decisionStatus,
  mappingAccountStatus,
  MappingAccountStatus,
  mappingAccountTypeProblem,
  PLAN_ACCOUNT_SELECT,
  toPlanAccountMap,
} from '../../../store/accounting/account-mappings/account-mapping.service';
import {
  decideMappingAccount,
  equivalentPrefix,
  mappingAllowedPrefixes,
  MappingOrigin,
} from '../../../store/accounting/account-mappings/account-mapping-resolver';

type MappingSource = 'organization' | 'default';

export interface PlatformMappingRow {
  mapping_key: string;
  account_code: string;
  account_id?: number;
  description: string;
  source: MappingSource;
  /** S8 — same contract as the store Mapeos screen (single resolver). */
  origin: MappingOrigin;
  account_status: MappingAccountStatus;
  effective_account_code?: string;
  effective_account_name?: string;
  reason_text?: string;
  /** PUC classes the account picker may offer for this key (empty = any). */
  allowed_prefixes: string[];
}

@Injectable()
export class AccountMappingsService {
  private readonly logger = new Logger(AccountMappingsService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly platformOrg: PlatformOrgService,
    @Optional() @Inject(REDIS_CLIENT) private readonly redis?: Redis,
  ) {}

  /**
   * r11 B7 — the engine caches each mapping for 300 s (`acctmap:` keys of
   * AccountMappingService); a platform override must apply right away.
   */
  private async invalidateCache(organization_id: number): Promise<void> {
    if (!this.redis) return;
    try {
      const keys = await this.redis.keys(`acctmap:${organization_id}:*`);
      if (keys.length > 0) await this.redis.del(...keys);
    } catch (err) {
      this.logger.warn(`Could not invalidate mapping cache: ${(err as Error).message}`);
    }
  }

  private async requireContext() {
    return this.platformOrg.requirePlatformContext();
  }

  /**
   * List the mapping cascade for the platform org.
   * Order: DB override → DEFAULT_ACCOUNT_MAPPINGS fallback.
   * If prefix is provided, filters by mapping_key.startsWith(prefix).
   */
  async getMappings(prefix?: string): Promise<PlatformMappingRow[]> {
    const ctx = await this.requireContext();
    const base = this.prisma.withoutScope();

    const org_mappings = await base.accounting_account_mappings.findMany({
      where: {
        organization_id: ctx.organization_id,
        store_id: null,
        is_active: true,
        ...(prefix && { mapping_key: { startsWith: prefix } }),
      },
      select: {
        mapping_key: true,
        origin: true,
        account: { select: { id: true, code: true, name: true } },
      },
    });
    const row_by_key = new Map(org_mappings.map((m) => [m.mapping_key, m]));

    const configured = Object.entries(DEFAULT_ACCOUNT_MAPPINGS)
      .filter(([key]) => !prefix || key.startsWith(prefix))
      .map(([mapping_key, def]) => {
        const row = row_by_key.get(mapping_key);
        return row
          ? {
              mapping_key,
              code: row.account.code,
              description: row.account.name,
              source: 'organization' as const,
              origin: (row.origin === 'system' ? 'system' : 'user') as MappingOrigin,
            }
          : {
              mapping_key,
              code: def.code,
              description: def.description,
              source: 'default' as const,
              origin: 'system' as MappingOrigin,
            };
      });

    // Plan of the platform entity: configured codes plus the PUC accounts
    // that may hold an equivalent (only the 4-digit accounts of the codes).
    const prefixes = new Set<string>();
    for (const c of configured) {
      const p = equivalentPrefix(c.mapping_key, c.code);
      if (p) prefixes.add(p);
    }
    const plan = toPlanAccountMap(
      await base.chart_of_accounts.findMany({
        where: {
          organization_id: ctx.organization_id,
          accounting_entity_id: ctx.accounting_entity_id,
          OR: [
            { code: { in: [...new Set(configured.map((c) => c.code))] } },
            ...[...prefixes].map((p) => ({ code: { startsWith: p } })),
          ],
        },
        select: PLAN_ACCOUNT_SELECT,
      }),
      ctx.accounting_entity_id,
    );
    const all = [...plan.values()];

    return configured.map((c) => {
      const account = plan.get(c.code) ?? null;
      const p = equivalentPrefix(c.mapping_key, c.code);
      const decision = decideMappingAccount({
        mapping_key: c.mapping_key,
        code: c.code,
        origin: c.origin,
        account,
        candidates: p ? all.filter((a) => a.code.startsWith(p)) : [],
      });
      return {
        mapping_key: c.mapping_key,
        account_code: c.code,
        account_id: account?.id,
        description: c.description,
        source: c.source,
        origin: c.origin,
        account_status: decisionStatus(decision),
        allowed_prefixes: mappingAllowedPrefixes(c.mapping_key),
        ...(decision.status === 'equivalent' &&
          decision.account && {
            effective_account_code: decision.account.code,
            effective_account_name: decision.account.name,
          }),
        ...(decision.reason_text && { reason_text: decision.reason_text }),
      };
    });
  }

  /**
   * Set/update the org-level override for a given mapping key.
   */
  async setOverride(mapping_key: string, account_id: number) {
    const ctx = await this.requireContext();
    const base = this.prisma.withoutScope();

    if (!DEFAULT_ACCOUNT_MAPPINGS[mapping_key]) {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        `Invalid mapping_key '${mapping_key}'. Must be one of the DEFAULT_ACCOUNT_MAPPINGS keys.`,
      );
    }

    const account = await base.chart_of_accounts.findFirst({
      where: {
        id: account_id,
        accounting_entity_id: ctx.accounting_entity_id,
        organization_id: ctx.organization_id,
      },
      select: {
        id: true,
        code: true,
        name: true,
        account_type: true,
        is_active: true,
        accepts_entries: true,
      },
    });

    if (!account) {
      throw new VendixHttpException(
        ErrorCodes.ACC_FIND_001,
        `Account with id ${account_id} not found in the platform chart of accounts`,
      );
    }

    // C1 (r7 H4): same rule as the store mapping — SaaS entries read this
    // mapping, so a grouping or inactive account would leave them unposted.
    const status = mappingAccountStatus(account);
    if (status === 'inactive') {
      throw new VendixHttpException(
        ErrorCodes.ACC_MAPPING_001,
        `No se guardó el cambio. La cuenta ${account.code} ${account.name} está inactiva. Elige una cuenta auxiliar activa del plan de cuentas.`,
      );
    }
    if (status === 'not_postable') {
      throw new VendixHttpException(
        ErrorCodes.ACC_MAPPING_001,
        `No se guardó el cambio. La cuenta ${account.code} ${account.name} es de agrupación y no acepta movimientos. Elige una cuenta auxiliar activa del plan de cuentas.`,
      );
    }
    // r4 H3: same type rule (D6) as the store and organization Mapeos.
    const type_problem = mappingAccountTypeProblem(mapping_key, account);
    if (type_problem) {
      throw new VendixHttpException(
        ErrorCodes.ACC_MAPPING_001,
        `No se guardó el cambio: ${type_problem}. Elige una cuenta auxiliar activa del plan de cuentas.`,
      );
    }

    const existing = await base.accounting_account_mappings.findFirst({
      where: {
        organization_id: ctx.organization_id,
        store_id: null,
        mapping_key,
      },
    });

    if (existing) {
      const updated = await base.accounting_account_mappings.update({
        where: { id: existing.id },
        data: {
          account_id,
          accounting_entity_id: ctx.accounting_entity_id,
          origin: 'user',
          is_active: true,
          updated_at: new Date(),
        },
      });
      await this.invalidateCache(ctx.organization_id);
      return updated;
    }

    const created = await base.accounting_account_mappings.create({
      data: {
        organization_id: ctx.organization_id,
        store_id: null,
        accounting_entity_id: ctx.accounting_entity_id,
        mapping_key,
        account_id,
        origin: 'user',
        is_active: true,
      },
    });
    await this.invalidateCache(ctx.organization_id);
    return created;
  }

  /**
   * Delete the org-level override, falling back to DEFAULT_ACCOUNT_MAPPINGS.
   */
  async resetOverride(mapping_key: string) {
    const ctx = await this.requireContext();
    const base = this.prisma.withoutScope();

    const existing = await base.accounting_account_mappings.findFirst({
      where: {
        organization_id: ctx.organization_id,
        store_id: null,
        mapping_key,
      },
    });

    if (!existing) {
      throw new VendixHttpException(
        ErrorCodes.SYS_NOT_FOUND_001,
        `No override exists for mapping_key '${mapping_key}'`,
      );
    }

    await base.accounting_account_mappings.delete({
      where: { id: existing.id },
    });
    await this.invalidateCache(ctx.organization_id);

    return { mapping_key, reset: true };
  }
}
