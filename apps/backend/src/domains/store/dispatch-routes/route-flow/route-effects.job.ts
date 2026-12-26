import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { StoreContextRunner } from '@common/context/store-context-runner.service';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import {
  PendingEffectsRow,
  ROUTE_EFFECTS_MAX_ATTEMPTS,
  finishEffects,
} from '../utils/route-effects.util';
import { RouteFlowService } from './route-flow.service';

/** The normal path finishes in seconds; younger notes are still being worked. */
const GRACE_MS = 15 * 60_000;
const ROUTES_PER_RUN = 50;

/**
 * QUI-1376 — finishes what a settle or a route close left pending because the
 * server stopped right after saving it: payments, stock, entries, returns.
 * Runs only in the worker (the API drops its `@Cron`). Each route is claimed
 * before working on it, so two workers never take the same one.
 */
@Injectable()
export class RouteEffectsJob {
  private readonly logger = new Logger(RouteEffectsJob.name);
  private running = false;

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly storeContext: StoreContextRunner,
    private readonly routeFlow: RouteFlowService,
  ) {}

  @Cron(CronExpression.EVERY_10_MINUTES)
  async handle(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const routes = await this.run(new Date());
      if (routes > 0) this.logger.log(`Efectos pendientes retomados en ${routes} ruta(s)`);
    } catch (error) {
      this.logger.error(`No se pudieron retomar efectos de rutas: ${(error as Error)?.message}`);
    } finally {
      this.running = false;
    }
  }

  /** Returns how many routes it worked on. */
  async run(now: Date): Promise<number> {
    const cutoff = new Date(now.getTime() - GRACE_MS).toISOString();
    const found = await this.prisma.$queryRaw<{ route_id: number; store_id: number }[]>(Prisma.sql`
      SELECT s.route_id, r.store_id
      FROM dispatch_route_stop_history h
      JOIN dispatch_route_stops s ON s.id = h.stop_id
      JOIN dispatch_routes r ON r.id = s.route_id
      WHERE h.action IN ('settle', 'close')
        AND h.metadata->'effects'->>'state' = 'pending'
        AND h.metadata->'effects'->>'at' < ${cutoff}
      GROUP BY s.route_id, r.store_id
      ORDER BY MIN(h.id)
      LIMIT ${ROUTES_PER_RUN}
    `);
    let worked = 0;
    for (const { route_id, store_id } of found) {
      try {
        const rows = await this.claim(route_id, store_id, cutoff, now);
        if (rows.length === 0) continue;
        worked += 1;
        await this.storeContext.runInStoreContext(store_id, () =>
          this.routeFlow.resumePendingEffects(route_id, rows),
        );
      } catch (error) {
        this.logger.error(
          `Ruta #${route_id}: no se pudieron retomar sus efectos: ${(error as Error)?.message}`,
          (error as Error)?.stack,
        );
      }
    }
    return worked;
  }

  /** Takes the notes of one route, in the order they were saved. */
  private async claim(
    route_id: number,
    store_id: number,
    cutoff: string,
    now: Date,
  ): Promise<PendingEffectsRow[]> {
    const claimed = await this.prisma.$queryRaw<
      Array<{
        id: number;
        action: PendingEffectsRow['action'];
        stop_id: number;
        effects: Pick<PendingEffectsRow, 'input' | 'steps' | 'attempts'>;
      }>
    >(Prisma.sql`
      UPDATE dispatch_route_stop_history h
      SET metadata = jsonb_set(
        h.metadata, '{effects}',
        h.metadata->'effects' || jsonb_build_object(
          'at', ${now.toISOString()}::text,
          'attempts', COALESCE((h.metadata->'effects'->>'attempts')::int, 0) + 1
        )
      )
      FROM dispatch_route_stops s
      WHERE s.id = h.stop_id
        AND s.route_id = ${route_id}
        AND h.action IN ('settle', 'close')
        AND h.metadata->'effects'->>'state' = 'pending'
        AND h.metadata->'effects'->>'at' < ${cutoff}
      RETURNING h.id, h.action, h.stop_id, h.metadata->'effects' AS effects
    `);
    const rows: PendingEffectsRow[] = [];
    for (const row of claimed.sort((a, b) => a.id - b.id)) {
      if (row.effects.attempts > ROUTE_EFFECTS_MAX_ATTEMPTS) {
        await finishEffects(this.prisma, row.id, 'failed');
        this.logger.error(
          `Ruta #${route_id} parada #${row.stop_id}: '${row.action}' sigue incompleto tras ${ROUTE_EFFECTS_MAX_ATTEMPTS} intentos; hay que revisarlo a mano`,
        );
        continue;
      }
      rows.push({
        id: row.id,
        action: row.action,
        stop_id: row.stop_id,
        route_id,
        store_id,
        input: row.effects.input,
        steps: row.effects.steps ?? {},
        attempts: row.effects.attempts,
      });
    }
    return rows;
  }
}
