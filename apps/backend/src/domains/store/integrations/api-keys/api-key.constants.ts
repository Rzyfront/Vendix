/**
 * Environment of a key (I12): `live` = production key; `test` = simulated
 * documents only, never sent to the DIAN (P26, implemented by `/v1` in B2).
 */
export const API_KEY_ENVIRONMENTS = ['test', 'live'] as const;
export type ApiKeyEnvironment = (typeof API_KEY_ENVIRONMENTS)[number];

/** Prefix of each environment's keys (secret and visible prefix). */
export const API_KEY_PREFIXES: Record<ApiKeyEnvironment, string> = {
  live: 'vdx_live_',
  test: 'vdx_test_',
};

/** Prefix of production keys: every key that existed before test keys. */
export const API_KEY_PREFIX = API_KEY_PREFIXES.live;

/** Hard cap on the length of a presented key (anything longer is garbage). */
export const API_KEY_MAX_LENGTH = 128;

export const MAX_ACTIVE_API_KEYS = 20;

/**
 * Family of a key. `integration` = Flujos and fiscal keys (`/api/v1`); `mcp` =
 * a person's own connection of an external AI (`/api/mcp`). They share the
 * table and nothing else: prefix, scopes, cap and management screens differ,
 * and neither surface accepts the other's keys.
 */
export type ApiKeyFamily = 'integration' | 'mcp';

export const MCP_API_KEY_PREFIX = 'vdx_mcp_';

/**
 * Kept out of `API_KEY_SCOPES` on purpose: that list is what the Flujos and
 * partner panels accept, so neither can create a key of this family.
 *  - `mcp:read`: consult.
 *  - `mcp:personal_data`: also see contact details, documents and employees.
 *  - `mcp:propose`: propose changes; the person approves each one in Vendix.
 */
export const MCP_API_KEY_SCOPES = [
  'mcp:read',
  'mcp:personal_data',
  'mcp:propose',
] as const;
export type McpApiKeyScope = (typeof MCP_API_KEY_SCOPES)[number];

/** Active connections allowed; they do not use up the cap of the other keys. */
export const MAX_ACTIVE_MCP_KEYS_PER_USER = 5;
export const MAX_ACTIVE_MCP_KEYS_PER_STORE = 50;

/** Requests per key per window (the global per-IP throttler still applies). */
export const API_KEY_THROTTLE = { limit: 120, ttl: 60_000 } as const;

/** `last_used_at` / `last_used_ip` are written at most once per this interval. */
export const API_KEY_LAST_USED_INTERVAL_MS = 60_000;

export const API_KEY_SCOPES = [
  'workflows:read',
  'workflows:write',
  'fiscal:documents:read',
  'fiscal:documents:write',
] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

/**
 * Store permissions each scope allows. The effective permission set of a
 * request is (acting user's permissions) ∩ (union of the key's scope sets):
 * a scope can never grant what the acting user does not hold.
 *
 * `workflows:write` grants exactly start + task (it does not imply `read`;
 * list/detail routes accept start or task, so a write key can follow its own
 * requests). Design, manage and publish are not reachable over API keys.
 */
export const API_KEY_SCOPE_PERMISSIONS: Record<ApiKeyScope, readonly string[]> =
  {
    'workflows:read': ['store:workflows:read'],
    'workflows:write': ['store:workflows:start', 'store:workflows:task'],
    // Electronic invoices and their credit/debit notes over `/api/v1` (S7).
    // Same permissions the store panel's invoicing routes require. `write`
    // does not imply `read`; `/v1` reads accept either, so a write key can
    // follow the documents it emitted.
    // Post-pilot F3: supplier invoices received over `/v1/received-invoices`
    // use the panel's reception permissions (`read` lists, `import` uploads).
    // Still intersected with the acting user's permissions.
    'fiscal:documents:read': ['invoicing:read', 'invoicing:received:read'],
    'fiscal:documents:write': ['invoicing:write', 'invoicing:received:import'],
  };

/** Scopes that belong to Flujos: only these require the `flows` industry. */
export const WORKFLOW_API_KEY_SCOPES: readonly ApiKeyScope[] = [
  'workflows:read',
  'workflows:write',
];

/** Permission that gates the management API (`store/integrations/api-keys`). */
export const API_KEYS_MANAGE_PERMISSION = 'store:integrations:api_keys';

/**
 * `organizations.account_type` of a Vendix Factura API partner (H11). Only
 * these organizations may create fiscal keys or `test` keys. String literal on
 * purpose: the enum value is added by F-A (#1532), and the check must behave
 * the same with or without the regenerated Prisma client. Same value as
 * `API_PARTNER_ACCOUNT_TYPE` in `domains/auth/helpers/api-partner-scope.helper.ts`.
 */
export const API_PARTNER_ACCOUNT_TYPE = 'API_PARTNER';
