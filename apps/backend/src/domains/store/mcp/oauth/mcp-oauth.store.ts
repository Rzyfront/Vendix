import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma, store_api_keys } from '@prisma/client';
import { AuditResource, AuditService } from '@common/audit/audit.service';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { hashApiKey } from '../../integrations/api-keys/api-key.util';
import type {
  GrantCloseReason,
  OauthRecord,
  OauthStorage,
} from '../protocol/oauth-engine.adapter';

const DAY_MS = 86_400_000;
/** Un programa que se registró y nunca conectó a nadie. */
const UNUSED_CLIENT_DAYS = 7;
/** La conexión más larga dura 365 días. */
const IDLE_CLIENT_DAYS = 400;
/** Renovaciones ya usadas: se guardan para reconocer si alguien las repite. */
const CONSUMED_DAYS = 30;

const live = (now: Date) => ({ revoked_at: null, expires_at: { gt: now } });

/**
 * Lo que el inicio de sesión de una IA necesita recordar. Los valores
 * (solicitud, código, acceso, renovación) nunca se guardan: solo su huella.
 *
 * El permiso (`Grant`) existe mientras su conexión esté viva en
 * `store_api_keys`. Por eso desconectar, cambiar la contraseña o cerrar las
 * sesiones corta también la renovación, sin nada más que borrar.
 */
@Injectable()
export class McpOauthStore implements OauthStorage {
  private readonly logger = new Logger(McpOauthStore.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly audit: AuditService,
  ) {}

  async save(
    kind: string,
    id: string,
    payload: OauthRecord,
    ttlSeconds: number,
    now = new Date(),
  ): Promise<void> {
    const { jti: _value, ...rest } = payload;
    const data = {
      payload: rest as Prisma.InputJsonObject,
      grant_id: payload.grantId ?? null,
      expires_at: new Date(now.getTime() + ttlSeconds * 1000),
    };
    const id_hash = hashApiKey(id);
    await this.prisma.mcp_oauth_records.upsert({
      where: { kind_id_hash: { kind, id_hash } },
      create: { kind, id_hash, ...data },
      update: data,
    });
  }

  async find(
    kind: string,
    id: string,
    now = new Date(),
  ): Promise<OauthRecord | undefined> {
    const row = await this.prisma.mcp_oauth_records.findUnique({
      where: { kind_id_hash: { kind, id_hash: hashApiKey(id) } },
    });
    if (!row) return undefined;
    if (kind === 'Grant' && !(await this.isConnected(id, now))) return undefined;
    return {
      ...(row.payload as OauthRecord),
      jti: id,
      ...(row.consumed_at
        ? { consumed: Math.floor(row.consumed_at.getTime() / 1000) }
        : {}),
    };
  }

  /** `false` si otro intento, aunque sea simultáneo, ya lo usó. */
  async consume(kind: string, id: string, now = new Date()): Promise<boolean> {
    const { count } = await this.prisma.mcp_oauth_records.updateMany({
      where: { kind, id_hash: hashApiKey(id), consumed_at: null },
      data: { consumed_at: now },
    });
    return count === 1;
  }

  async remove(kind: string, id: string): Promise<void> {
    await this.prisma.mcp_oauth_records.deleteMany({
      where: { kind, id_hash: hashApiKey(id) },
    });
  }

  async removeOfGrant(kind: string, grant_id: string): Promise<void> {
    await this.prisma.mcp_oauth_records.deleteMany({ where: { kind, grant_id } });
  }

  /** El registro dice por qué se cerró: la persona no lo pidió. */
  async closeGrant(
    grant_id: string,
    by: GrantCloseReason | 'unfinished',
    now = new Date(),
  ): Promise<void> {
    const row = await this.prisma.store_api_keys.findUnique({
      where: { oauth_grant_id: grant_id },
    });
    if (row && !row.revoked_at) {
      await this.prisma.store_api_keys.updateMany({
        where: { id: row.id, revoked_at: null },
        data: { revoked_at: now },
      });
      await this.audit.log({
        userId: row.acting_user_id,
        storeId: row.store_id,
        organizationId: row.organization_id,
        action: 'MCP_CONNECTION_REVOKED',
        resource: AuditResource.SETTINGS,
        resourceId: row.id,
        newValues: { name: row.name, by },
      });
    }
    await this.prisma.mcp_oauth_records.deleteMany({ where: { grant_id } });
    await this.remove('Grant', grant_id);
  }

  async saveClient(client_id: string, metadata: OauthRecord): Promise<void> {
    const value = metadata as Prisma.InputJsonObject;
    await this.prisma.mcp_oauth_clients.upsert({
      where: { client_id },
      create: { client_id, metadata: value },
      update: { metadata: value },
    });
  }

  async findClient(client_id: string): Promise<OauthRecord | undefined> {
    // Las fichas publicadas por el programa llegan con su dirección como nombre.
    if (client_id.length > 64) return undefined;
    const row = await this.prisma.mcp_oauth_clients.findUnique({
      where: { client_id },
      select: { metadata: true },
    });
    return row ? (row.metadata as OauthRecord) : undefined;
  }

  async touchClient(client_id: string, now = new Date()): Promise<void> {
    await this.prisma.mcp_oauth_clients.updateMany({
      where: { client_id },
      data: { last_used_at: now },
    });
  }

  /**
   * Conexión de un acceso vigente y emitido para `resource`; `null` si no sirve.
   * Se lee de la base en cada petición, igual que las llaves.
   */
  async findConnection(
    token: string,
    resource: string,
    now = new Date(),
  ): Promise<store_api_keys | null> {
    const record = await this.prisma.mcp_oauth_records.findUnique({
      where: {
        kind_id_hash: { kind: 'AccessToken', id_hash: hashApiKey(token) },
      },
    });
    if (
      !record?.grant_id ||
      record.expires_at <= now ||
      (record.payload as OauthRecord).aud !== resource
    ) {
      return null;
    }
    const row = await this.prisma.store_api_keys.findUnique({
      where: { oauth_grant_id: record.grant_id },
    });
    return row &&
      !row.revoked_at &&
      row.expires_at !== null &&
      row.expires_at > now
      ? row
      : null;
  }

  /**
   * Autorizaciones que el programa nunca terminó: ocupan un lugar del tope de la
   * persona sin conectar nada.
   */
  async closeUnfinished(
    owner: { store_id: number; user_id: number },
    now = new Date(),
  ): Promise<void> {
    const rows = await this.prisma.store_api_keys.findMany({
      where: {
        store_id: owner.store_id,
        acting_user_id: owner.user_id,
        auth_method: 'oauth',
        revoked_at: null,
        last_used_at: null,
        created_at: { lt: new Date(now.getTime() - 10 * 60_000) },
      },
      select: { id: true, oauth_grant_id: true },
    });
    for (const { id, oauth_grant_id } of rows) {
      if (!oauth_grant_id) continue;
      const issued = await this.prisma.mcp_oauth_records.count({
        where: { grant_id: oauth_grant_id, kind: 'RefreshToken' },
      });
      if (issued > 0) continue;
      await this.prisma.store_api_keys.updateMany({
        where: { id, revoked_at: null },
        data: { revoked_at: now },
      });
    }
  }

  private async isConnected(grant_id: string, now: Date): Promise<boolean> {
    return (
      (await this.prisma.store_api_keys.count({
        where: { oauth_grant_id: grant_id, ...live(now) },
      })) > 0
    );
  }

  @Cron('50 8 * * *', { timeZone: 'UTC' })
  async purge(now = new Date()): Promise<void> {
    const ago = (days: number) => new Date(now.getTime() - days * DAY_MS);
    try {
      await this.prisma.mcp_oauth_records.deleteMany({
        where: {
          OR: [
            { expires_at: { lt: now } },
            { consumed_at: { lt: ago(CONSUMED_DAYS) } },
          ],
        },
      });
      await this.prisma.mcp_oauth_clients.deleteMany({
        where: {
          OR: [
            { last_used_at: null, created_at: { lt: ago(UNUSED_CLIENT_DAYS) } },
            { last_used_at: { lt: ago(IDLE_CLIENT_DAYS) } },
          ],
        },
      });
    } catch (error) {
      this.logger.error(`mcp_oauth purge failed: ${(error as Error)?.name}`);
    }
  }
}
