import { Inject, Injectable } from '@nestjs/common';
import type { Request, Response } from 'express';
import type Redis from 'ioredis';
import {
  RequestContext,
  RequestContextService,
} from '../../../../common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { REDIS_CLIENT } from '../../../../common/redis/redis.module';
import { resolveStoreAccessContext } from '../../../../common/utils/user-store-permissions.util';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { McpConnectionsService } from '../connections/mcp-connections.service';
import type { ApproveMcpAuthorizationDto } from '../dto/mcp-connections.dto';
import { mcpException } from '../mcp-error';
import {
  MCP_CONNECT_PERMISSION,
  MCP_CONSENT_TEXT,
  MCP_CONSENT_VERSION,
} from '../mcp.constants';
import { OauthEngine, PendingRequest } from '../protocol/oauth-engine.adapter';
import { McpSettingsService } from '../settings/mcp-settings.service';
import { describeOauthClient } from './mcp-oauth-client';
import { McpOauthService } from './mcp-oauth.service';
import { McpOauthStore } from './mcp-oauth.store';

/** Dentro del panel; un comprador o un domiciliario no conectan nada. */
const PANEL_APPS = new Set(['STORE_ADMIN', 'ORG_ADMIN']);
const DECISION_LOCK_SECONDS = 60;

/**
 * La persona, con su sesión de Vendix, decide si una IA entra a una de sus
 * tiendas. La solicitud solo vale en el navegador donde empezó: un enlace
 * enviado por otro no se puede aprobar.
 */
@Injectable()
export class McpAuthorizationService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly oauth: McpOauthService,
    private readonly store: McpOauthStore,
    private readonly settings: McpSettingsService,
    private readonly connections: McpConnectionsService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  async describe(uid: string, req: Request, res: Response) {
    const user_id = this.person();
    const request = await this.pending(uid, req, res);
    const user = await this.prisma.users.findUnique({
      where: { id: user_id },
      select: { first_name: true, last_name: true, email: true },
    });
    return {
      program: describeOauthClient(request.client_name, request.redirect_uri),
      // La contraseña que vale es la de esta persona, no la de quien mira.
      user: {
        name: [user?.first_name, user?.last_name].filter(Boolean).join(' '),
        email: user?.email ?? '',
      },
      stores: await this.storesOf(user_id),
      consent: { version: MCP_CONSENT_VERSION, text: MCP_CONSENT_TEXT },
    };
  }

  async approve(
    uid: string,
    dto: ApproveMcpAuthorizationDto,
    req: Request,
    res: Response,
    now = new Date(),
  ): Promise<{ return_to: string }> {
    const user_id = this.person();
    return this.decide(uid, req, res, async (request) => {
      // Se vuelve a leer: la lista de la pantalla no autoriza nada.
      const context = await this.accessTo(user_id, dto.store_id, now);
      if (!context) throw new VendixHttpException(ErrorCodes.AUTH_PERM_001);

      const owner = {
        user_id,
        store_id: dto.store_id,
        organization_id: context.organization_id as number,
      };
      const program = describeOauthClient(
        request.client_name,
        request.redirect_uri,
      );
      const grant_id = OauthEngine.newGrantId();
      const { store_id: _store, ...choice } = dto;
      await this.store.closeUnfinished(owner, now);
      const connection = await RequestContextService.runIsolated(context, () =>
        this.connections.connect(
          owner,
          { ...choice, name: program.name },
          { grant_id, client_name: program.name },
          now,
        ),
      );
      try {
        const return_to = await this.oauth.engine.approve(req, res, {
          grant_id,
          client_id: request.client_id,
          user_id,
          scopes: connection.scopes,
          expires_at: connection.expires_at as Date,
        });
        await this.store.touchClient(request.client_id, now);
        return { return_to };
      } catch (error) {
        // Sin permiso entregado, la conexión no puede quedar abierta.
        await this.store.closeGrant(grant_id, 'unfinished', now);
        throw error;
      }
    });
  }

  async deny(uid: string, req: Request, res: Response) {
    this.person();
    return this.decide(uid, req, res, async () => ({
      return_to: await this.oauth.engine.deny(req, res),
    }));
  }

  /** Una sola decisión por solicitud, aunque lleguen dos a la vez. */
  private async decide<T>(
    uid: string,
    req: Request,
    res: Response,
    run: (request: PendingRequest) => Promise<T>,
  ): Promise<T> {
    const lock = `mcp:oauth:decide:${uid}`;
    if (
      (await this.redis.set(lock, 1, 'EX', DECISION_LOCK_SECONDS, 'NX')) !== 'OK'
    ) {
      throw mcpException('MCP_AUTHORIZATION_EXPIRED');
    }
    try {
      return await run(await this.pending(uid, req, res));
    } finally {
      await this.redis.del(lock);
    }
  }

  private async pending(
    uid: string,
    req: Request,
    res: Response,
  ): Promise<PendingRequest> {
    if (!(await this.settings.platformEnabled())) throw mcpException('MCP_DISABLED');
    const request = await this.oauth.engine.pending(req, res);
    if (!request || request.uid !== uid || request.decided) {
      throw mcpException('MCP_AUTHORIZATION_EXPIRED');
    }
    return request;
  }

  private person(): number {
    const context = RequestContextService.getContext();
    if (
      !context?.user_id ||
      context.auth_source === 'api_key' ||
      !PANEL_APPS.has(context.app_type ?? '')
    ) {
      throw new VendixHttpException(ErrorCodes.AUTH_PERM_001);
    }
    return context.user_id;
  }

  /** Tiendas con la conexión encendida donde la persona puede conectar una IA. */
  private async storesOf(user_id: number) {
    const stores = await this.prisma.stores.findMany({
      where: { is_active: true, store_users: { some: { user_id } } },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
      take: 200,
    });
    const open = await this.prisma.store_mcp_settings.findMany({
      where: {
        store_id: { in: stores.map(({ id }) => id) },
        enabled: true,
        blocked: false,
      },
      select: { store_id: true, changes_enabled: true },
    });
    const enabled = new Map(
      open.map((row) => [row.store_id, row.changes_enabled]),
    );
    const mine: { id: number; name: string; changes_enabled: boolean }[] = [];
    for (const { id, name } of stores) {
      const changes_enabled = enabled.get(id);
      if (changes_enabled !== undefined && (await this.accessTo(user_id, id))) {
        mine.push({ id, name, changes_enabled });
      }
    }
    return mine;
  }

  private async accessTo(
    user_id: number,
    store_id: number,
    now = new Date(),
  ): Promise<RequestContext | null> {
    const context = await resolveStoreAccessContext(
      this.prisma,
      user_id,
      store_id,
      now,
    );
    return context?.permissions?.includes(MCP_CONNECT_PERMISSION)
      ? context
      : null;
  }
}
