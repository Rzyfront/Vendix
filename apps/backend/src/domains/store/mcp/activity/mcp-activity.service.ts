import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { MCP_ACTIVITY_MONTHS } from '../mcp.constants';

export type McpOutcome = 'ok' | 'error' | 'denied' | 'limited';

export interface McpActivityEntry {
  store_id: number;
  user_id: number;
  api_key_id: number;
  action: string;
  outcome: McpOutcome;
  error_code?: string | null;
  duration_ms: number;
  args: Record<string, unknown>;
  /** Solo si propuso un cambio: cuál quedó, o `null` si no se aceptó. */
  change_id?: number | null;
}

/** En `params`. Con `_` al inicio, ningún dato de la IA puede llamarse así. */
const CHANGE_ID = '_change_id';

const DATE = /^\d{4}-\d{2}-\d{2}(T[\d:.]+Z?)?$/;
const NUMBER_KEY = /(^|_)(id|limit|page|offset|desde|days|dias|months|meses|year|month)$/;
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;

/**
 * Qué pidió la IA, sin lo que escribió: nombres de los campos y solo valores
 * que no identifican a nadie (fechas, sí/no, números de página o de registro).
 */
export function summarizeMcpArgs(
  args: Record<string, unknown>,
): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(args).slice(0, 30)) {
    if (!FIELD_NAME.test(key)) continue;
    if (typeof value === 'boolean') out[key] = value;
    else if (typeof value === 'string' && DATE.test(value)) out[key] = value;
    else if (
      typeof value === 'number' &&
      Number.isInteger(value) &&
      NUMBER_KEY.test(key)
    )
      out[key] = value;
    else if (Array.isArray(value)) out[key] = `lista (${value.length})`;
    else out[key] = value === null ? 'vacío' : 'con valor';
  }
  return out;
}

/** Registro de lo que consultó cada conexión. */
@Injectable()
export class McpActivityService {
  private readonly logger = new Logger(McpActivityService.name);

  constructor(private readonly prisma: GlobalPrismaService) {}

  /** Lanza si no se pudo guardar: lo que no queda registrado no se entrega. */
  async record({ args, change_id, ...entry }: McpActivityEntry): Promise<void> {
    await this.prisma.mcp_activity.create({
      data: {
        ...entry,
        action: entry.action.slice(0, 80),
        error_code: entry.error_code?.slice(0, 60) ?? null,
        params: {
          ...summarizeMcpArgs(args),
          ...(change_id === undefined ? {} : { [CHANGE_ID]: change_id }),
        } as Prisma.InputJsonObject,
      },
      select: { id: true },
    });
  }

  async list(store_id: number, api_key_id: number, page: number, limit: number) {
    const where = { store_id, api_key_id };
    const [rows, total] = await Promise.all([
      this.prisma.mcp_activity.findMany({
        where,
        orderBy: { id: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        select: {
          id: true,
          action: true,
          outcome: true,
          error_code: true,
          duration_ms: true,
          params: true,
          created_at: true,
        },
      }),
      this.prisma.mcp_activity.count({ where }),
    ]);
    // `id` es BigInt: no viaja en JSON.
    const data = rows.map(({ params, ...row }) => {
      const { [CHANGE_ID]: change_id, ...rest } = (params ?? {}) as Record<
        string,
        unknown
      >;
      return {
        ...row,
        id: Number(row.id),
        params: rest,
        proposal: change_id !== undefined,
        change_id: typeof change_id === 'number' ? change_id : null,
      };
    });
    return { data, total };
  }

  @Cron('40 8 * * *', { timeZone: 'UTC' })
  async purge(now = new Date()): Promise<void> {
    const before = new Date(now);
    before.setUTCMonth(before.getUTCMonth() - MCP_ACTIVITY_MONTHS);
    try {
      const { count } = await this.prisma.mcp_activity.deleteMany({
        where: { created_at: { lt: before } },
      });
      if (count) this.logger.log(`mcp_activity: ${count} filas vencidas borradas`);
      // Guardan completo lo que se propuso, también datos de clientes.
      const changes = await this.prisma.mcp_change_requests.deleteMany({
        where: { created_at: { lt: before } },
      });
      if (changes.count) {
        this.logger.log(`mcp_change_requests: ${changes.count} filas vencidas borradas`);
      }
    } catch (error) {
      this.logger.error(`mcp purge failed: ${(error as Error).message}`);
    }
  }
}
