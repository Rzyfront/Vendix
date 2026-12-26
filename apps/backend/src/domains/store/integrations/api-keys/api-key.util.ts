import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import type { Prisma } from '@prisma/client';
import {
  API_KEY_ENVIRONMENTS,
  API_KEY_MAX_LENGTH,
  API_KEY_PREFIXES,
  API_KEY_SCOPE_PERMISSIONS,
  API_KEY_SCOPES,
  ApiKeyEnvironment,
  ApiKeyScope,
  MCP_API_KEY_PREFIX,
  MCP_API_KEY_SCOPES,
  McpApiKeyScope,
  WORKFLOW_API_KEY_SCOPES,
} from './api-key.constants';

export interface GeneratedApiKey {
  /** Full secret. Shown to the caller once and never stored. */
  secret: string;
  /** Visible, non-secret identifier (`vdx_live_ab12cd` / `vdx_test_ab12cd`). */
  prefix: string;
  /** sha256 hex of the full secret: the only thing persisted. */
  key_hash: string;
}

export function hashApiKey(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

/**
 * `vdx_live_<6 hex>_<32 random bytes base64url>` (or `vdx_test_…` for a test
 * key), from a CSPRNG.
 */
export function generateApiKey(
  environment: ApiKeyEnvironment = 'live',
): GeneratedApiKey {
  return generateWithPrefix(API_KEY_PREFIXES[environment]);
}

/** `vdx_mcp_<6 hex>_<32 random bytes base64url>`: key of an external AI. */
export function generateMcpApiKey(): GeneratedApiKey {
  return generateWithPrefix(MCP_API_KEY_PREFIX);
}

function generateWithPrefix(family: string): GeneratedApiKey {
  const prefix = `${family}${randomBytes(3).toString('hex')}`;
  const secret = `${prefix}_${randomBytes(32).toString('base64url')}`;
  return { secret, prefix, key_hash: hashApiKey(secret) };
}

/** Exact shape of an MCP key: anything else never reaches the database. */
const MCP_API_KEY_SHAPE = new RegExp(
  `^${MCP_API_KEY_PREFIX}[0-9a-f]{6}_[A-Za-z0-9_-]{43}$`,
);

export function isMcpApiKey(value: unknown): value is string {
  return typeof value === 'string' && MCP_API_KEY_SHAPE.test(value);
}

export function isMcpApiKeyScope(value: unknown): value is McpApiKeyScope {
  return (MCP_API_KEY_SCOPES as readonly unknown[]).includes(value);
}

/** Constant-time comparison of two sha256 hex digests. */
export function hashesEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  if (left.length !== 32 || right.length !== 32) return false;
  return timingSafeEqual(left, right);
}

/** Environment a presented secret claims by its prefix (null = not a Vendix key). */
export function apiKeyEnvironmentOf(secret: string): ApiKeyEnvironment | null {
  for (const env of API_KEY_ENVIRONMENTS) {
    const p = API_KEY_PREFIXES[env];
    if (secret.startsWith(p) && secret.length > p.length) return env;
  }
  return null;
}

export function isApiKeyEnvironment(
  value: unknown,
): value is ApiKeyEnvironment {
  return (
    typeof value === 'string' &&
    (API_KEY_ENVIRONMENTS as readonly string[]).includes(value)
  );
}

/**
 * Pulls the presented key out of the request headers. Accepts
 * `Authorization: Bearer vdx_live_…` / `vdx_test_…` or `X-Api-Key`. A bearer that is not a
 * Vendix key (a JWT, for instance) is ignored, so a JWT alone never
 * authenticates here. Returns null when nothing usable was presented.
 */
export function extractApiKey(
  headers: Record<string, unknown> | undefined,
): string | null {
  const candidates: unknown[] = [];
  const auth = headers?.authorization;
  if (typeof auth === 'string') {
    const m = /^Bearer\s+(\S+)\s*$/i.exec(auth);
    if (m) candidates.push(m[1]);
  }
  const header = headers?.['x-api-key'];
  if (typeof header === 'string') candidates.push(header.trim());
  for (const c of candidates) {
    if (
      typeof c === 'string' &&
      apiKeyEnvironmentOf(c) !== null &&
      c.length <= API_KEY_MAX_LENGTH
    ) {
      return c;
    }
  }
  return null;
}

export function isApiKeyScope(value: unknown): value is ApiKeyScope {
  return (
    typeof value === 'string' &&
    (API_KEY_SCOPES as readonly string[]).includes(value)
  );
}

/**
 * Whether the store panel manages this key (H11): a `live` key whose scopes are
 * all Flujos scopes. Fiscal keys and `test` keys belong to the partner app, so
 * the store panel neither lists nor revokes them.
 */
export function isStorePanelApiKey(key: {
  environment?: string | null;
  scopes?: readonly string[] | null;
}): boolean {
  if (key.environment === 'test') return false;
  return (key.scopes ?? []).every((s) =>
    (WORKFLOW_API_KEY_SCOPES as readonly string[]).includes(s),
  );
}

/**
 * Prisma filters of each family. The panels of integration keys use `NOT`, so
 * a connection of a person never shows up nor can be revoked there.
 */
export const MCP_KEYS_WHERE = {
  prefix: { startsWith: MCP_API_KEY_PREFIX },
};
export const INTEGRATION_KEYS_WHERE = { NOT: MCP_KEYS_WHERE };

/**
 * Cuts the AI connections of a person (all of them, or those of a store or
 * organization): changing the
 * password or closing every session has to reach them too. Flujos and fiscal
 * keys belong to the store's integrations and are left alone.
 */
export function revokeMcpKeysOfUser(
  db: {
    store_api_keys: {
      updateMany(args: {
        where: Prisma.store_api_keysWhereInput;
        data: Prisma.store_api_keysUncheckedUpdateManyInput;
      }): PromiseLike<{ count: number }>;
    };
  },
  user_id: number,
  within: { store_id?: number; organization_id?: number } = {},
  now = new Date(),
): PromiseLike<{ count: number }> {
  return db.store_api_keys.updateMany({
    where: {
      ...MCP_KEYS_WHERE,
      acting_user_id: user_id,
      revoked_at: null,
      ...within,
    },
    data: { revoked_at: now },
  });
}

/** Permissions the scopes allow (unknown scopes allow nothing). */
export function scopePermissions(scopes: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const s of scopes) {
    if (isApiKeyScope(s))
      API_KEY_SCOPE_PERMISSIONS[s].forEach((p) => out.add(p));
  }
  return out;
}

/** (acting user's permissions) ∩ (scope-allowed permissions). */
export function effectivePermissions(
  userPermissions: readonly string[],
  scopes: readonly string[],
): string[] {
  const allowed = scopePermissions(scopes);
  return [...new Set(userPermissions)].filter((p) => allowed.has(p));
}
