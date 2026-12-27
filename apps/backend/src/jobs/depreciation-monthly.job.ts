import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../prisma/services/global-prisma.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { FiscalScopeService } from '../common/services/fiscal-scope.service';
import { NotificationsService } from '../domains/store/notifications/notifications.service';

/** Notice of this job: `data.alert_type`, `data.flow_variant` and flow key. */
const PENDING_NOTICE = 'depreciation_pending_closed_month';
/** Assets named one by one in the notice; the rest are counted. */
const MAX_ASSETS_IN_NOTICE = 30;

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

          // QUI-1401: a closed month receives nothing. Neither the entry nor
          // the asset moves; the accountant is told what stayed pending.
          const closed = await this.closedMonth(asset, year, month);
          if (closed) {
            pending.push({
              organization_id: asset.organization_id,
              store_id: asset.store_id,
              label: `${asset.asset_number} ${asset.name}`,
              year_locked: closed === 'year',
            });
            continue;
          }

          // Create entry and update asset.
          // F1 r4 P1-1: the asset advances only while it is still `active`. A
          // retirement or disposal that lands after the snapshot above stops
          // the depreciation (no entry, no event) instead of being overwritten.
          const depreciation_entry = await this.prisma.$transaction(async (tx: any) => {
            const update_data: any = {
              accumulated_depreciation: new Prisma.Decimal(new_accumulated),
              updated_at: new Date(),
            };

            if (new_book_value <= salvage) {
              update_data.status = 'fully_depreciated';
            }

            const moved = await tx.fixed_assets.updateMany({
              where: { id: asset.id, status: 'active' },
              data: update_data,
            });
            if (moved.count === 0) return null;

            return tx.depreciation_entries.create({
              data: {
                fixed_asset_id: asset.id,
                period_date,
                depreciation_amount: new Prisma.Decimal(monthly_amount),
                accumulated_total: new Prisma.Decimal(new_accumulated),
                book_value: new Prisma.Decimal(new_book_value),
                status: 'posted',
              },
            });
          });

          if (!depreciation_entry) {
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
   * Same rule as the manual run (`FixedAssetsService.runMonthlyDepreciation`)
   * and the automatic entries: the month is closed (or closing) in the books
   * of the asset, or its year has the annual close. An asset of the
   * organization with STORE fiscal scope has no books of its own: it waits
   * while any store of the organization has the month closed.
   */
  private async closedMonth(
    asset: { organization_id: number; store_id: number | null },
    year: number,
    month: number,
  ): Promise<'month' | 'year' | null> {
    const { organization_id, store_id } = asset;
    const any_books =
      store_id === null &&
      (await this.fiscal_scope.getFiscalScope(organization_id)) === 'STORE';
    // Read-only lookup: a store that never used accounting has no entity.
    const entity_id = any_books
      ? null
      : await this.fiscal_scope.findFiscalAccountingEntityId({
          organization_id,
          store_id,
        });

    if (any_books || entity_id !== null) {
      const annual_close = await this.prisma.fiscal_close_sessions.findFirst({
        where: {
          organization_id,
          ...(entity_id !== null && { accounting_entity_id: entity_id }),
          close_type: 'annual',
          status: 'closed',
          period_year: year,
        },
        select: { id: true },
      });
      if (annual_close) return 'year';
    }

    const day = new Date(Date.UTC(year, month - 1, 1));
    const closed_period = await this.prisma.fiscal_periods.findFirst({
      where: {
        organization_id,
        ...(!any_books && {
          OR: [
            { accounting_entity_id: null },
            ...(entity_id !== null ? [{ accounting_entity_id: entity_id }] : []),
          ],
        }),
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
        if (announced) continue;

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
            flow_variant: 'depreciation_pending_closed_month',
            period,
            total_assets: assets.length,
            route: '/admin/accounting/fixed-assets',
          },
          { dedupe_key: `${PENDING_NOTICE}:${store_id}:${period}` },
        );
      } catch (error) {
        this.logger.error(
          `Pending depreciation notice failed for store ${store_id}: ${error.message}`,
          error.stack,
        );
      }
    }
  }

  private pendingNotice(assets: PendingAsset[], year: number, month: number) {
    const month_name = new Intl.DateTimeFormat('es-CO', {
      month: 'long',
      timeZone: 'UTC',
    }).format(new Date(Date.UTC(year, month - 1, 1)));
    const label = `${month_name} de ${year}`;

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
