import { Injectable } from '@nestjs/common';
import { PlatformOrgService } from '../../../../common/services/platform-org.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import {
  AccountMappingService,
  mappingConceptLabel,
} from '../../../store/accounting/account-mappings/account-mapping.service';
import { mappingAllowedPrefixes } from '../../../store/accounting/account-mappings/account-mapping-resolver';

type PlatformMappingList = Awaited<ReturnType<AccountMappingService['getMappings']>>;

/**
 * Row of the platform Mapeos screen: exactly what the single resolver
 * (`AccountMappingService.getMappings`) returns, plus the PUC classes the
 * account picker may offer. Balance-group members also carry `follows_key`
 * and `follows_label` (same account as the canonical key, edited there).
 */
export type PlatformMappingRow = PlatformMappingList[number] & {
  /**
   * L13 — «Evento · rol» of the concept (`mappingConceptLabel`). `description`
   * keeps its meaning for existing consumers (account name when the row is
   * saved, concept text when it is a default).
   */
  concept_label: string;
  /** Name of the configured account in the plan; null when it is not in the plan. */
  account_name: string | null;
  /** PUC classes the account picker may offer for this key (empty = any). */
  allowed_prefixes: string[];
  follows_key?: string;
  follows_label?: string;
  follows_notice?: string;
};

@Injectable()
export class AccountMappingsService {
  constructor(
    private readonly platformOrg: PlatformOrgService,
    private readonly mappings: AccountMappingService,
  ) {}

  private async requireContext() {
    return this.platformOrg.requirePlatformContext();
  }

  /**
   * List the mappings of the platform org. Reads and decisions belong to the
   * single resolver behind `AccountMappingService.getMappings` (same plan,
   * legacy entity-less accounts included); this only adds the picker classes.
   */
  async getMappings(prefix?: string): Promise<PlatformMappingRow[]> {
    const ctx = await this.requireContext();
    const rows = await this.mappings.getMappings(ctx.organization_id, prefix);
    return rows.map((row) => ({
      ...row,
      concept_label: mappingConceptLabel(row.mapping_key),
      account_name: row.plan_account_name ?? null,
      allowed_prefixes: mappingAllowedPrefixes(row.mapping_key),
    }));
  }

  /**
   * Set/update the platform-level override for a given mapping key. The
   * validation (existing key, active auxiliary account of the entity, type
   * rule) and the cache invalidation live in `AccountMappingService`.
   */
  async setOverride(mapping_key: string, account_id: number) {
    const ctx = await this.requireContext();
    return this.mappings.upsertMapping(
      ctx.organization_id,
      mapping_key,
      account_id,
      undefined,
      'user',
    );
  }

  /**
   * Delete the platform-level override of one key, falling back to the system
   * default. The delete and the cache invalidation live in
   * `AccountMappingService.resetMapping` (single write path).
   */
  async resetOverride(mapping_key: string) {
    const ctx = await this.requireContext();
    const count = await this.mappings.resetMapping(
      ctx.organization_id,
      mapping_key,
    );

    if (count === 0) {
      throw new VendixHttpException(
        ErrorCodes.SYS_NOT_FOUND_001,
        `No hay una cuenta guardada para el concepto '${mapping_key}'.`,
      );
    }

    return { mapping_key, reset: true };
  }
}
