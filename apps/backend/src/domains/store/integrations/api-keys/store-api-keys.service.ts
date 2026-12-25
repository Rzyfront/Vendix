import { Injectable } from '@nestjs/common';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  ApiKeyFamily,
  MAX_ACTIVE_API_KEYS,
  MAX_ACTIVE_MCP_KEYS_PER_STORE,
  MAX_ACTIVE_MCP_KEYS_PER_USER,
} from './api-key.constants';
import {
  generateApiKey,
  generateMcpApiKey,
  INTEGRATION_KEYS_WHERE,
  isApiKeyEnvironment,
  isApiKeyScope,
  isMcpApiKeyScope,
  MCP_KEYS_WHERE,
} from './api-key.util';
import { CreateApiKeyDto } from './dto/create-api-key.dto';

/** Never select the hash: nothing but the guard's lookup may ever read it. */
export const PUBLIC_SELECT = {
  id: true,
  name: true,
  prefix: true,
  environment: true,
  scopes: true,
  created_by_user_id: true,
  acting_user_id: true,
  last_used_at: true,
  last_used_ip: true,
  expires_at: true,
  revoked_at: true,
  created_at: true,
} as const;

const DAY_MS = 86_400_000;

/** Store, organization and acting user a management call works on. */
export interface ApiKeyOwnerScope {
  store_id: number;
  organization_id: number;
  user_id: number;
}

/**
 * Management of the store's API keys (JWT, `store:integrations:api_keys`).
 * `list`/`create`/`revoke` work on the store of the request context; the
 * `*For` variants take the owner explicitly (the partner app manages the keys
 * of a store of its organization after checking it belongs to it).
 *
 * Reads and revocations only reach integration keys: the AI connections of
 * people (`mcp`) are managed by `McpConnectionsService`, which reuses
 * `createFor` with its own family.
 */
@Injectable()
export class StoreApiKeysService {
  constructor(private readonly prisma: StorePrismaService) {}

  private ctx(): ApiKeyOwnerScope {
    const c = RequestContextService.getContext();
    if (!c?.store_id || !c.organization_id || !c.user_id) {
      throw new VendixHttpException(ErrorCodes.API_KEY_NOT_FOUND);
    }
    return {
      store_id: c.store_id,
      organization_id: c.organization_id,
      user_id: c.user_id,
    };
  }

  private activeWhere(store_id: number, now: Date) {
    return {
      store_id,
      revoked_at: null,
      OR: [{ expires_at: null }, { expires_at: { gt: now } }],
    };
  }

  async list() {
    return this.listFor(this.ctx());
  }

  async listFor({ store_id }: ApiKeyOwnerScope) {
    return this.prisma.store_api_keys.findMany({
      where: { store_id, ...INTEGRATION_KEYS_WHERE },
      select: PUBLIC_SELECT,
      orderBy: { created_at: 'desc' },
    });
  }

  /** Returns the secret exactly once, alongside the stored (public) fields. */
  async create(dto: CreateApiKeyDto, now = new Date()) {
    return this.createFor(this.ctx(), dto, now);
  }

  /**
   * `environment` (I12): `live` (default, `vdx_live_`) is the production key;
   * `test` (`vdx_test_`) only gets simulated documents, never the DIAN (P26,
   * B2). It is fixed at creation and cannot be changed afterwards.
   */
  async createFor(
    { store_id, organization_id, user_id }: ApiKeyOwnerScope,
    dto: CreateApiKeyDto,
    now = new Date(),
    family: ApiKeyFamily = 'integration',
    /** Only `mcp`: the person signed in instead of copying a key. */
    oauth?: { grant_id: string; client_name: string },
  ) {
    const isMcp = family === 'mcp';
    const scopes = [...new Set(dto.scopes ?? [])];
    // One family per key: a list with scopes of both is rejected as a whole.
    if (
      scopes.length === 0 ||
      !scopes.every(isMcp ? isMcpApiKeyScope : isApiKeyScope)
    ) {
      throw new VendixHttpException(ErrorCodes.API_KEY_SCOPE_INVALID);
    }
    const environment = isMcp ? 'live' : (dto.environment ?? 'live');
    if (!isApiKeyEnvironment(environment)) {
      throw new VendixHttpException(ErrorCodes.API_KEY_ENVIRONMENT_INVALID);
    }

    // A key ALWAYS acts as the user who creates it. Server-side only: no input
    // can choose another identity.
    const acting_user_id = user_id;

    const generated = isMcp
      ? generateMcpApiKey()
      : generateApiKey(environment);
    // Count + insert under a lock on the store row, so two concurrent creations
    // cannot both pass the cap (same pattern as the workflow reference generator).
    const row = await this.prisma.$transaction(async (tx: any) => {
      await tx.$queryRaw`SELECT id FROM stores WHERE id = ${store_id} FOR NO KEY UPDATE`;
      // A comercio offboarded by its API partner (C6, S19) stops issuing: no new
      // key, from any panel. Only such stores have a row here; the offboarding
      // takes the same lock, so it cannot race this check.
      const offboarded: unknown[] = await tx.$queryRaw`SELECT 1 FROM api_partner_store_offboardings WHERE store_id = ${store_id} LIMIT 1`;
      if (offboarded.length > 0) {
        throw new VendixHttpException(ErrorCodes.API_KEY_STORE_OFFBOARDED);
      }
      const active = await tx.store_api_keys.count({
        where: {
          ...this.activeWhere(store_id, now),
          ...(isMcp ? MCP_KEYS_WHERE : INTEGRATION_KEYS_WHERE),
        },
      });
      if (
        active >= (isMcp ? MAX_ACTIVE_MCP_KEYS_PER_STORE : MAX_ACTIVE_API_KEYS)
      ) {
        throw new VendixHttpException(
          isMcp
            ? ErrorCodes.MCP_CONNECTION_LIMIT_STORE
            : ErrorCodes.API_KEY_LIMIT_REACHED,
        );
      }
      if (isMcp) {
        const own = await tx.store_api_keys.count({
          where: {
            ...this.activeWhere(store_id, now),
            ...MCP_KEYS_WHERE,
            acting_user_id,
          },
        });
        if (own >= MAX_ACTIVE_MCP_KEYS_PER_USER) {
          throw new VendixHttpException(
            ErrorCodes.MCP_CONNECTION_LIMIT_USER,
          );
        }
      }
      return tx.store_api_keys.create({
        data: {
          organization_id,
          store_id,
          name: dto.name.trim(),
          prefix: generated.prefix,
          key_hash: generated.key_hash,
          environment,
          scopes,
          created_by_user_id: user_id,
          acting_user_id,
          expires_at: dto.expires_in_days
            ? new Date(now.getTime() + dto.expires_in_days * DAY_MS)
            : null,
          ...(isMcp && oauth
            ? {
                auth_method: 'oauth',
                client_name: oauth.client_name,
                oauth_grant_id: oauth.grant_id,
              }
            : {}),
        },
        select: PUBLIC_SELECT,
      });
    });

    return { ...row, secret: generated.secret };
  }

  /**
   * Idempotent: revoking an already revoked key keeps its original `revoked_at`.
   * `onlyIf` (store panel, H11): a key it rejects is a 403
   * API_KEY_PARTNER_PANEL_ONLY and nothing is written.
   */
  async revoke(
    id: number,
    now = new Date(),
    onlyIf?: (row: { environment: string; scopes: string[] }) => boolean,
  ) {
    return this.revokeFor(this.ctx(), id, now, onlyIf);
  }

  async revokeFor(
    { store_id }: ApiKeyOwnerScope,
    id: number,
    now = new Date(),
    onlyIf?: (row: { environment: string; scopes: string[] }) => boolean,
  ) {
    const row = await this.prisma.store_api_keys.findFirst({
      where: { id, store_id, ...INTEGRATION_KEYS_WHERE },
      select: PUBLIC_SELECT,
    });
    if (!row) throw new VendixHttpException(ErrorCodes.API_KEY_NOT_FOUND);
    if (onlyIf && !onlyIf(row)) {
      throw new VendixHttpException(ErrorCodes.API_KEY_PARTNER_PANEL_ONLY);
    }
    if (row.revoked_at) return row;
    await this.prisma.store_api_keys.updateMany({
      where: { id, store_id, revoked_at: null },
      data: { revoked_at: now },
    });
    return this.prisma.store_api_keys.findFirst({
      where: { id, store_id },
      select: PUBLIC_SELECT,
    });
  }
}
