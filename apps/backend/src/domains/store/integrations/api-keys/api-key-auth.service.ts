import { Injectable, Logger } from '@nestjs/common';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { industryAllowsKey } from '../../../../common/access/module-industries';
import { resolveUserStorePermissions } from '../../../../common/utils/user-store-permissions.util';
import {
  API_KEY_LAST_USED_INTERVAL_MS,
  ApiKeyEnvironment,
  WORKFLOW_API_KEY_SCOPES,
} from './api-key.constants';
import type { store_api_keys } from '@prisma/client';
import {
  apiKeyEnvironmentOf,
  effectivePermissions,
  hashApiKey,
  hashesEqual,
  isApiKeyEnvironment,
} from './api-key.util';

/** What the guard attaches to the request once a key is accepted. */
export interface ApiKeyPrincipal {
  api_key_id: number;
  store_id: number;
  organization_id: number;
  /** The store user the key acts as. */
  user_id: number;
  /**
   * `live` = production key; `test` = simulated documents only (I12, P26).
   * Always the stored value, never derived from the request.
   */
  environment: ApiKeyEnvironment;
  scopes: string[];
  /** (acting user's permissions) ∩ (scope-allowed permissions). */
  permissions: string[];
}

/**
 * Resolves a presented API key into a principal. Every "this key is not
 * usable" outcome (unknown, malformed, revoked, expired, inactive store or
 * acting user, organization mismatch) throws the SAME `API_KEY_INVALID` 401,
 * so a caller cannot tell them apart. Only a VALID key on a store without the
 * `administration` industry gets the distinct 403, which reveals nothing the
 * key holder did not already own.
 */
@Injectable()
export class ApiKeyAuthService {
  private readonly logger = new Logger(ApiKeyAuthService.name);

  constructor(private readonly prisma: GlobalPrismaService) {}

  private invalid(): VendixHttpException {
    return new VendixHttpException(ErrorCodes.API_KEY_INVALID);
  }

  /**
   * Row of a presented key that exists, is not revoked and has not expired;
   * `null` otherwise. Read from the database every time, never cached: that is
   * what makes a revocation immediate. Shared with the MCP surface.
   */
  async findUsableKey(
    secret: string,
    now = new Date(),
  ): Promise<store_api_keys | null> {
    const hash = hashApiKey(secret);
    const row = await this.prisma.store_api_keys.findUnique({
      where: { key_hash: hash },
    });
    if (
      !row ||
      !hashesEqual(row.key_hash, hash) ||
      row.revoked_at ||
      (row.expires_at && row.expires_at.getTime() <= now.getTime())
    ) {
      return null;
    }
    return row;
  }

  async authenticate(
    secret: string,
    ip: string,
    now = new Date(),
  ): Promise<ApiKeyPrincipal> {
    const row = await this.findUsableKey(secret, now);
    // The column is NOT NULL DEFAULT 'live' (pre-I12 keys got `live` from the
    // migration). A row without a valid environment is inconsistent: it fails
    // as an invalid key instead of being assumed `live`.
    const environment: unknown = row?.environment;
    if (
      !row ||
      !isApiKeyEnvironment(environment) ||
      // The prefix the caller presented must match the stored environment.
      apiKeyEnvironmentOf(secret) !== environment
    ) {
      throw this.invalid();
    }

    const [store, user] = await Promise.all([
      this.prisma.stores.findUnique({
        where: { id: row.store_id },
        select: {
          id: true,
          is_active: true,
          organization_id: true,
          industries: true,
        },
      }),
      this.prisma.users.findUnique({
        where: { id: row.acting_user_id },
        select: {
          id: true,
          state: true,
          locked_until: true,
          organization_id: true,
        },
      }),
    ]);
    if (
      !store ||
      !store.is_active ||
      store.organization_id !== row.organization_id ||
      !user ||
      user.state !== 'active' ||
      user.organization_id !== row.organization_id ||
      (user.locked_until && user.locked_until.getTime() > now.getTime())
    ) {
      throw this.invalid();
    }

    // Flujos keys keep their industry lock. A key with only fiscal scopes
    // (`fiscal:documents:*`) does not depend on the `flows` module.
    const hasWorkflowScope = row.scopes.some((s) =>
      (WORKFLOW_API_KEY_SCOPES as readonly string[]).includes(s),
    );
    if (hasWorkflowScope && !industryAllowsKey('flows', store.industries)) {
      throw new VendixHttpException(
        ErrorCodes.MODULE_INDUSTRY_001,
        'Este módulo no está disponible para la industria de tu tienda.',
        { key: 'flows' },
      );
    }

    const permissions = effectivePermissions(
      await this.loadUserPermissions(user.id, store.id),
      row.scopes,
    );

    await this.touch(row.id, row.last_used_at, ip, now);

    return {
      api_key_id: row.id,
      store_id: store.id,
      organization_id: row.organization_id,
      user_id: user.id,
      environment,
      scopes: row.scopes,
      permissions,
    };
  }

  /**
   * Same resolution the JWT strategy does at login: role assignments valid in
   * this store (store-specific or organization-wide), then their ACTIVE
   * permission rows.
   */
  async loadUserPermissions(
    userId: number,
    storeId: number,
  ): Promise<string[]> {
    return resolveUserStorePermissions(this.prisma as never, userId, storeId);
  }

  /** At most one write per key per minute; the conditional update is atomic. */
  async touch(
    id: number,
    lastUsedAt: Date | null,
    ip: string,
    now: Date,
  ): Promise<void> {
    const threshold = new Date(now.getTime() - API_KEY_LAST_USED_INTERVAL_MS);
    if (lastUsedAt && lastUsedAt > threshold) return;
    try {
      await this.prisma.store_api_keys.updateMany({
        where: {
          id,
          OR: [{ last_used_at: null }, { last_used_at: { lte: threshold } }],
        },
        data: { last_used_at: now, last_used_ip: ip.slice(0, 64) },
      });
    } catch (err) {
      // Bookkeeping must never fail an otherwise valid request.
      this.logger.warn(
        `api key last_used update failed: ${(err as Error).message}`,
      );
    }
  }
}
