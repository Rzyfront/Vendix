import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import type { Request } from 'express';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { extractClientIp } from '@common/utils/client-ip.util';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { ApiKeyFailureLimiter } from '../integrations/api-keys/api-key-failure-limiter';
import { AGENT_SEEN_THROTTLE_MS } from './vendix-print.constants';
import { agentTokenHashFromHeader } from './utils/print-credentials.util';

export interface PrintAgentPrincipal {
  id: number;
  store_id: number;
}
export type PrintAgentRequest = Request & { user?: unknown; printAgent?: PrintAgentPrincipal };

/**
 * Única puerta de las rutas de la app (son `@Public()` para el JWT global).
 *
 * El token identifica un EQUIPO, no una persona: el contexto lleva su tienda y
 * nada más (sin usuario, roles ni permisos), así que fuera de estas rutas no
 * abre nada. Solo se acepta por cabecera, nunca en la URL.
 */
@Injectable()
export class PrintAgentGuard implements CanActivate {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly failures: ApiKeyFailureLimiter,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<PrintAgentRequest>();
    delete req.user;
    delete req.printAgent;

    const token_hash = agentTokenHashFromHeader(req.headers?.authorization);
    const agent =
      token_hash &&
      (await this.prisma.print_agents.findFirst({
        where: { token_hash, revoked_at: null },
        select: {
          id: true,
          store_id: true,
          last_seen_at: true,
          store: { select: { organization_id: true } },
        },
      }));
    if (!agent) {
      // Un token válido nunca se bloquea: los equipos de un local salen por la
      // misma IP y uno mal configurado no puede frenar a los demás.
      const ip = extractClientIp(req);
      if (this.failures.isBlocked(ip)) {
        throw new VendixHttpException(ErrorCodes.VENDIX_PRINT_RATE_LIMITED_001);
      }
      this.failures.recordFailure(ip);
      throw new VendixHttpException(ErrorCodes.VENDIX_PRINT_AGENT_UNAUTHORIZED_001);
    }

    const now = Date.now();
    if (now - (agent.last_seen_at?.getTime() ?? 0) > AGENT_SEEN_THROTTLE_MS) {
      await this.prisma.print_agents.updateMany({
        where: { id: agent.id, token_hash },
        data: { last_seen_at: new Date(now) },
      });
    }

    req.printAgent = { id: agent.id, store_id: agent.store_id };
    req.user = {
      store_id: agent.store_id,
      organization_id: agent.store.organization_id,
      app_type: 'STORE_ADMIN',
      roles: [],
      permissions: [],
      is_super_admin: false,
      is_owner: false,
    };
    return true;
  }
}
