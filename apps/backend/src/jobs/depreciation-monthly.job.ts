import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../prisma/services/global-prisma.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { FiscalScopeService } from '../common/services/fiscal-scope.service';
import {
  findLockedYear,
  lockFiscalYear,
} from '../domains/store/accounting/fiscal-periods/fiscal-period-lifecycle.service';
import { NotificationsService } from '../domains/store/notifications/notifications.service';

/** Notice of this job: `data.alert_type`, `data.flow_variant` and flow key. */
const PENDING_NOTICE = 'depreciation_pending_closed_month';
/** Assets named one by one in the notice; the rest are counted. */
const MAX_ASSETS_IN_NOTICE = 30;
/** Waits before each new attempt: the job has no second run for the month. */
const NOTICE_RETRY_DELAYS_MS = [5_000, 30_000];
/** Room to wait for a close that holds the lock of the year. */
const TRANSACTION_TIMEOUT_MS = 30_000;

interface PendingAsset {
  organization_id: number;
  store_id: number | null;
  label: string;
  /** The year has its annual close: the month can never be reopened. */
  year_locked: boolean;
}

@Injectable()
export class DepreciationMonthlyJob {
  private readonly logger = new Logger(DepreciationMonthlyJob.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly event_emitter: EventEmitter2,
    private readonly fiscal_scope: FiscalScopeService,
    private readonly notifications: NotificationsService,
  ) {}

  @Cron('0 6 1 * *') // 1st of each month at 6 AM
  async handleMonthlyDepreciation() {
    this.logger.log('Running monthly depreciation job...');

    // Calculate for previous month
    const now = new Date();
    const year =
      now.getMonth() === 0 ? now.getFullYear() - 1 : now.getFullYear();
    const month = now.getMonth() === 0 ? 12 : now.getMonth(); // previous month
    const period_date = new Date(year, month - 1, 1);

    try {
      // Find all active fixed assets across all organizations
      const active_assets = await this.prisma.fixed_assets.findMany({
        where: {
          status: 'active',
          depreciation_start_date: { lte: period_date },
        },
      });

      let processed = 0;
      let skipped = 0;
      const pending: PendingAsset[] = [];
      const books = new Map<string, number | null>();

      for (const asset of active_assets) {
        try {
          // Check if entry already exists
          const existing = await this.prisma.depreciation_entries.findFirst({
            where: {
              fixed_asset_id: asset.id,
              period_date,
            },
          });

          if (existing) {
            skipped++;
            continue;
          }

          // Calculate monthly depreciation
          const cost = Number(asset.acquisition_cost);
          const salvage = Number(asset.salvage_value);
          const accumulated = Number(asset.accumulated_depreciation);
          const months = asset.useful_life_months;

          let monthly_amount: number;
          if (asset.depreciation_method === 'declining_balance') {
            const useful_life_years = months / 12;
            const rate = 2 / useful_life_years;
            const book_value = cost - accumulated;
            if (book_value <= salvage) continue;
            monthly_amount = Math.min(
              (rate * book_value) / 12,
              book_value - salvage,
            );
          } else {
            // straight_line
            if (cost - accumulated <= salvage) continue;
            monthly_amount = (cost - salvage) / months;
            const max_remaining = cost - accumulated - salvage;
            monthly_amount = Math.min(monthly_amount, max_remaining);
          }

          if (monthly_amount <= 0) continue;

          monthly_amount = Math.round(monthly_amount * 100) / 100;
          const new_accumulated =
            Math.round((accumulated + monthly_amount) * 100) / 100;
          const new_book_value =
            Math.round((cost - new_accumulated) * 100) / 100;

          const books_key = `${asset.organization_id}:${asset.store_id ?? 'org'}`;
          if (!books.has(books_key)) {
            books.set(books_key, await this.booksOf(asset));
          }
          const entity_id = books.get(books_key) ?? null;

          // Create entry and update asset.
          // F1 r4 P1-1: the asset advances only while it is still `active`. A
          // retirement or disposal that lands after the snapshot above stops
          // the depreciation (no entry, no event) instead of being overwritten.
          // Same for its accumulated value: a manual run may have moved it.
          const result = await this.prisma.$transaction(async (tx: any) => {
            // QUI-1401: a closed month receives nothing. Neither the entry nor
            // the asset moves; the accountant is told what stayed pending.
            // Read under the lock that closing a month takes, so a close
            // cannot land between this check and the write.
            if (entity_id !== null) await lockFiscalYear(tx, entity_id, year);
            const closed = await this.closedMonth(
              tx,
              asset.organization_id,
              entity_id,
              year,
              month,
            );
            if (closed) return { closed, entry: null };

            const update_data: any = {
              accumulated_depreciation: new Prisma.Decimal(new_accumulated),
              updated_at: new Date(),
            };

            if (new_book_value <= salvage) {
              update_data.status = 'fully_depreciated';
            }

            const moved = await tx.fixed_assets.updateMany({
              where: {
                id: asset.id,
                status: 'active',
                accumulated_depreciation: asset.accumulated_depreciation,
              },
              data: update_data,
            });
            if (moved.count === 0) return { closed: null, entry: null };

            const entry = await tx.depreciation_entries.create({
              data: {
                fixed_asset_id: asset.id,
                period_date,
                depreciation_amount: new Prisma.Decimal(monthly_amount),
                accumulated_total: new Prisma.Decimal(new_accumulated),
                book_value: new Prisma.Decimal(new_book_value),
                status: 'posted',
              },
            });
            return { closed: null, entry };
          }, { timeout: TRANSACTION_TIMEOUT_MS });

          if (result.closed) {
            pending.push({
              organization_id: asset.organization_id,
              store_id: asset.store_id,
              label: `${asset.asset_number} ${asset.name}`,
              year_locked: result.closed === 'year',
            });
            continue;
          }

          const depreciation_entry = result.entry;
          if (!depreciation_entry) {
            // A manual run registered another month meanwhile: calculate again
            // at the end of this loop, over the current value.
            const current = await this.prisma.fixed_assets.findFirst({
              where: { id: asset.id, status: 'active' },
            });
            if (
              current &&
              Number(current.accumulated_depreciation) !== accumulated
            ) {
              active_assets.push(current);
              continue;
            }
            skipped++;
            continue;
          }

          // Emit event for auto accounting entry
          this.event_emitter.emit('depreciation.posted', {
            asset_id: asset.id,
            asset_number: asset.asset_number,
            depreciation_entry_id: depreciation_entry.id,
            organization_id: asset.organization_id,
            store_id: asset.store_id,
            amount: monthly_amount,
            period_date,
          });

          processed++;
        } catch (error) {
          this.logger.error(
            `Error processing depreciation for asset ${asset.asset_number}: ${error.message}`,
            error.stack,
          );
        }
      }

      this.logger.log(
        `Monthly depreciation complete: ${processed} processed, ${skipped} skipped (already existed), ${pending.length} pending (closed month)`,
      );

      if (pending.length > 0) await this.notifyPending(pending, year, month);
    } catch (error) {
      this.logger.error('Error in monthly depreciation job', error);
    }
  }

  /**
   * Accounting entity whose books receive the entry of the asset, resolved like
   * the automatic entries do (`resolveAccountingEntityForFiscal`) but without
   * creating it. With STORE fiscal scope, an asset of the organization goes to
   * the only active store; with several stores it has no books, so the close of
   * one of them does not stop it.
   */
  private async booksOf(asset: {
    organization_id: number;
    store_id: number | null;
  }): Promise<number | null> {
    const { organization_id } = asset;
    let store_id = asset.store_id;
    if (
      store_id === null &&
      (await this.fiscal_scope.getFiscalScope(organization_id)) === 'STORE'
    ) {
      const stores = await this.prisma.stores.findMany({
        where: { organization_id, is_active: true },
        select: { id: true },
        take: 2,
      });
      if (stores.length !== 1) return null;
      store_id = stores[0].id;
    }
    return this.fiscal_scope.findFiscalAccountingEntityId({
      organization_id,
      store_id,
    });
  }

  /**
   * Same rule as the manual run (`FixedAssetsService.runMonthlyDepreciation`)
   * and the automatic entries: the month is closed (or closing) in the books
   * of the asset, or its year has the annual close.
   */
  private async closedMonth(
    tx: Prisma.TransactionClient,
    organization_id: number,
    entity_id: number | null,
    year: number,
    month: number,
  ): Promise<'month' | 'year' | null> {
    if ((await findLockedYear(tx, entity_id, [year])) !== null) return 'year';

    const day = new Date(Date.UTC(year, month - 1, 1));
    const closed_period = await tx.fiscal_periods.findFirst({
      where: {
        organization_id,
        OR: [
          { accounting_entity_id: null },
          ...(entity_id !== null ? [{ accounting_entity_id: entity_id }] : []),
        ],
        status: { in: ['closing', 'closed'] },
        start_date: { lte: day },
        end_date: { gte: day },
      },
      select: { id: true },
    });
    return closed_period ? 'month' : null;
  }

  /**
   * One notice per store and month. The assets of the organization (without
   * store) are told to every active store, like the accounting failures alert.
   */
  private async notifyPending(
    pending: PendingAsset[],
    year: number,
    month: number,
  ): Promise<void> {
    const by_store = new Map<number, PendingAsset[]>();
    const add = (store_id: number, asset: PendingAsset) =>
      by_store.set(store_id, [...(by_store.get(store_id) ?? []), asset]);

    const org_ids = new Set(
      pending.filter((a) => a.store_id === null).map((a) => a.organization_id),
    );
    const org_stores = org_ids.size
      ? await this.prisma.stores.findMany({
          where: { organization_id: { in: [...org_ids] }, is_active: true },
          select: { id: true, organization_id: true },
        })
      : [];
    for (const asset of pending) {
      if (asset.store_id !== null) {
        add(asset.store_id, asset);
        continue;
      }
      for (const store of org_stores) {
        if (store.organization_id === asset.organization_id) add(store.id, asset);
      }
    }

    const period = `${year}-${String(month).padStart(2, '0')}`;
    for (const [store_id, assets] of by_store) {
      try {
        await this.withRetry(() =>
          this.notifyStore(store_id, assets, period, year, month),
        );
      } catch (error) {
        this.logger.error(
          `Pending depreciation notice failed for store ${store_id} (${period}): ${error.message}`,
          error.stack,
        );
      }
    }
  }

  private async notifyStore(
    store_id: number,
    assets: PendingAsset[],
    period: string,
    year: number,
    month: number,
  ): Promise<void> {
    // Running the job again for the same month does not repeat the notice.
    const announced = await this.prisma.notifications.findFirst({
      where: {
        store_id,
        type: 'weekly_report',
        AND: [
          { data: { path: ['alert_type'], equals: PENDING_NOTICE } },
          { data: { path: ['period'], equals: period } },
        ],
      },
      select: { id: true },
    });
    if (announced) return;

    const { title, body } = this.pendingNotice(assets, year, month);
    await this.notifications.createAndBroadcast(
      store_id,
      // Same carrier type as `accounting_entry_failures`: the variant
      // selects its own flow, without a new enum value.
      'weekly_report',
      title,
      body,
      {
        alert_type: PENDING_NOTICE,
        // Literal on purpose: the flow catalog guard looks for this text.
        flow_variant: 'depreciation_pending_closed_month',
        period,
        total_assets: assets.length,
        route: '/admin/accounting/fixed-assets',
      },
      // Without `rethrow` a failed write returns null and cannot be retried.
      { dedupe_key: `${PENDING_NOTICE}:${store_id}:${period}`, rethrow: true },
    );
  }

  private async withRetry(send: () => Promise<void>): Promise<void> {
    for (const delay of NOTICE_RETRY_DELAYS_MS) {
      try {
        return await send();
      } catch (error) {
        this.logger.warn(`Pending depreciation notice, retrying: ${error.message}`);
        await this.wait(delay);
      }
    }
    return send();
  }

  private wait(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private pendingNotice(assets: PendingAsset[], year: number, month: number) {
    const month_name = new Intl.DateTimeFormat('es-CO', {
      month: 'long',
      timeZone: 'UTC',
    });
    const label = `${month_name.format(new Date(Date.UTC(year, month - 1, 1)))} de ${year}`;
    const next_month = month_name.format(new Date(Date.UTC(year, month, 1)));
    const next_run = month_name.format(new Date(Date.UTC(year, month + 1, 1)));

    const names = assets
      .slice(0, MAX_ASSETS_IN_NOTICE)
      .map((a) => (a.store_id === null ? `${a.label} (de la organización)` : a.label));
    const more = assets.length - names.length;
    const count =
      assets.length === 1 ? '1 activo quedó' : `${assets.length} activos quedaron`;

    const sentences = [
      `El mes de ${label} está cerrado: ${count} sin depreciar y su valor no cambió.`,
      `Pendientes: ${names.join(', ')}${more > 0 ? ` y ${more} más` : ''}.`,
    ];
    if (assets.some((a) => a.store_id !== null && !a.year_locked)) {
      sentences.push(
        `Si reabres el mes, ejecuta la depreciación de ${label} en Contabilidad > Activos fijos.`,
        // Declining balance reads the current value: out of order, each month
        // would take the amount of the other.
        `Hazlo antes de depreciar ${next_month}, que se registra solo el 1 de ${next_run}: así cada mes queda con su valor.`,
      );
    }
    if (assets.some((a) => a.year_locked)) {
      sentences.push(`El año ${year} ya tiene cierre anual y no se puede reabrir.`);
    }
    if (assets.some((a) => a.store_id === null)) {
      sentences.push('Los activos de la organización no se deprecian desde la tienda.');
    }
    return {
      title: `Depreciación de ${label} pendiente`,
      body: sentences.join(' '),
    };
  }
}
