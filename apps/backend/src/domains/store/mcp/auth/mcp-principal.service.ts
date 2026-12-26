import { Injectable } from '@nestjs/common';
import { createHash } from 'crypto';
import type { Request } from 'express';
import type { RequestContext } from '../../../../common/context/request-context.service';
import { extractClientIp } from '../../../../common/utils/client-ip.util';
import { resolveStoreAccessContext } from '../../../../common/utils/user-store-permissions.util';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { ApiKeyAuthService } from '../../integrations/api-keys/api-key-auth.service';
import { ApiKeyFailureLimiter } from '../../integrations/api-keys/api-key-failure-limiter';
import { isMcpApiKey } from '../../integrations/api-keys/api-key.util';
import { SubscriptionGateConfig } from '../../subscriptions/config/subscription-gate.config';
import { SubscriptionAccessService } from '../../subscriptions/services/subscription-access.service';
import {
  MCP_CONNECT_PERMISSION,
  MCP_IP_FAILURES_PER_MINUTE,
  MCP_PERSONAL_DATA_SCOPE,
  MCP_PROPOSE_SCOPE,
} from '../mcp.constants';
import { McpHttpError } from '../mcp-error';
import { McpOauthStore } from '../oauth/mcp-oauth.store';
import { isOauthAccessToken } from '../protocol/oauth-engine.adapter';
import { isMcpOpen, McpSettingsService } from '../settings/mcp-settings.service';

/** Con quién habla la IA en esta petición. Nunca lleva la llave. */
export interface McpSession {
  api_key_id: number;
  store_id: number;
  user_id: number;
  expires_at: Date | null;
  /** La llave permite ver contacto, documento y salarios. */
  personal_data: boolean;
  /** Si puede proponer cambios; aprobarlos, nunca. */
  changes: 'on' | 'not_in_key' | 'off_in_store';
  context: RequestContext;
}

/** Solo huellas; al llenarse se vacía y cada llave vuelve a entrar sola. */
const MAX_KNOWN_KEYS = 10_000;

const CREDENTIAL_PARAM = /token|key|secret|auth|pass|bearer|jwt|credential/i;
const CREDENTIAL_VALUE = /vdx_|^bearer|\beyJ[\w-]+\./i;

/** Una credencial en la dirección queda en historiales y registros: se rechaza. */
export function hasCredentialInUrl(url: string): boolean {
  const at = url.indexOf('?');
  if (at < 0) return false;
  for (const [key, value] of new URLSearchParams(url.slice(at + 1))) {
    if (CREDENTIAL_PARAM.test(key) || CREDENTIAL_VALUE.test(value)) return true;
  }
  return false;
}

/**
 * Llave de conexión, o acceso de quien inició sesión (solo en `Authorization`);
 * `null` si no hay o es de otra familia.
 */
export function presentedMcpCredential(
  headers: Record<string, unknown>,
): string | null {
  const bearer =
    typeof headers.authorization === 'string'
      ? /^Bearer\s+(\S+)\s*$/i.exec(headers.authorization)?.[1]
      : undefined;
  if (isOauthAccessToken(bearer)) return bearer;
  const header = headers['x-api-key'];
  const candidate =
    bearer ?? (typeof header === 'string' ? header.trim() : undefined);
  return isMcpApiKey(candidate) ? candidate : null;
}

/**
 * Control de acceso de `/api/mcp`. En cada petición lee de la base la llave, la
 * persona, su vínculo con la tienda, sus permisos, los interruptores y el plan:
 * lo que se retire deja de valer en la siguiente.
 *
 * Todo lo que falle hasta reconocer a la persona es el MISMO 401. Los avisos
 * claros (403) son solo para quien ya demostró tener una llave válida.
 */
@Injectable()
export class McpPrincipalService {
  /**
   * Fallos por huella de llave e IP: los programas de IA comparten salida, y
   * los errores de otro no deben cerrar una llave buena.
   */
  private readonly failures = new ApiKeyFailureLimiter();
  /**
   * Fallos de la IP entera, para que inventar una llave distinta cada vez no
   * consulte la base sin límite. No frena a las que ya entraron desde ahí.
   */
  private readonly ipFailures = new ApiKeyFailureLimiter();
  private readonly known = new Set<string>();

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly keys: ApiKeyAuthService,
    private readonly settings: McpSettingsService,
    private readonly access: SubscriptionAccessService,
    private readonly gate: SubscriptionGateConfig,
    private readonly oauth: McpOauthStore,
  ) {}

  async authenticate(req: Request, now = new Date()): Promise<McpSession> {
    const secret = hasCredentialInUrl(req.originalUrl ?? req.url ?? '')
      ? null
      : presentedMcpCredential(req.headers);
    if (!secret) throw McpHttpError.of('MCP_UNAUTHORIZED');

    const ip = extractClientIp(req);
    const attempt = `${createHash('sha256').update(secret).digest('hex').slice(0, 32)}:${ip}`;
    if (
      this.failures.isBlocked(attempt) ||
      (!this.known.has(attempt) &&
        this.ipFailures.isBlocked(
          ip ?? '',
          now.getTime(),
          MCP_IP_FAILURES_PER_MINUTE,
        ))
    ) {
      throw McpHttpError.of('MCP_RATE_LIMITED', 60);
    }

    const key = isOauthAccessToken(secret)
      ? await this.oauth.findConnection(
          secret,
          McpSettingsService.endpoint(),
          now,
        )
      : await this.keys.findUsableKey(secret, now);
    const context =
      key && key.scopes.includes('mcp:read')
        ? await resolveStoreAccessContext(
            this.prisma,
            key.acting_user_id,
            key.store_id,
            now,
          )
        : null;
    if (
      !key ||
      !context ||
      context.organization_id !== key.organization_id ||
      // Perder el permiso de conectar apaga la llave.
      !context.permissions?.includes(MCP_CONNECT_PERMISSION)
    ) {
      this.known.delete(attempt);
      this.failures.recordFailure(attempt);
      this.ipFailures.recordFailure(ip ?? '', now.getTime());
      throw McpHttpError.of('MCP_UNAUTHORIZED');
    }
    if (this.known.size >= MAX_KNOWN_KEYS) this.known.clear();
    this.known.add(attempt);

    const switches = await this.settings.switches(key.store_id);
    if (!isMcpOpen(switches)) {
      throw McpHttpError.of('MCP_DISABLED');
    }
    await this.assertPlan(key.store_id);
    await this.keys.touch(key.id, key.last_used_at, ip, now);

    return {
      api_key_id: key.id,
      store_id: key.store_id,
      user_id: key.acting_user_id,
      expires_at: key.expires_at,
      personal_data: key.scopes.includes(MCP_PERSONAL_DATA_SCOPE),
      changes: !key.scopes.includes(MCP_PROPOSE_SCOPE)
        ? 'not_in_key'
        : switches.changes_enabled
          ? 'on'
          : 'off_in_store',
      context: { ...context, auth_source: 'api_key', api_key_id: key.id },
    };
  }

  /** Mismo criterio que las operaciones de la tienda: la gracia deja pasar. */
  private async assertPlan(store_id: number): Promise<void> {
    const result = await this.access.canUseModule(store_id, 'store-operations');
    if (result.mode !== 'block' || !this.gate.isEnforce()) return;
    throw McpHttpError.of(
      result.reason === 'SUBSCRIPTION_INTERNAL_ERROR'
        ? 'MCP_UNAVAILABLE'
        : 'MCP_PLAN_INACTIVE',
    );
  }
}
