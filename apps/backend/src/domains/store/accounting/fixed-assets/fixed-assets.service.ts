import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { FiscalScopeService } from '../../../../common/services/fiscal-scope.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import {
  ORGANIZATION_OWNED_LABEL,
  isOrganizationOwnedForStore,
} from '../../../../common/helpers/store-visibility.helper';
import { AccountingEntryFailureService } from '../auto-entries/accounting-entry-failure.service';
import { DepreciationCalculatorService } from './depreciation-calculator.service';
import {
  DEPRECIATION_TX_TIMEOUT_MS,
  depreciationBooks,
  lockAndFindClosedMonth,
} from './depreciation-closed-month';
import { CreateFixedAssetDto } from './dto/create-fixed-asset.dto';
import { UpdateFixedAssetDto } from './dto/update-fixed-asset.dto';
import { QueryFixedAssetsDto } from './dto/query-fixed-assets.dto';
import { DisposeAssetDto } from './dto/dispose-asset.dto';
import { RunDepreciationDto } from './dto/run-depreciation.dto';

@Injectable()
export class FixedAssetsService {
  private readonly logger = new Logger(FixedAssetsService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly calculator: DepreciationCalculatorService,
    private readonly event_emitter: EventEmitter2,
    private readonly fiscal_scope_service: FiscalScopeService,
    private readonly entry_failures: AccountingEntryFailureService,
  ) {}

  private getContext() {
    const context = RequestContextService.getContext();
    if (!context) {
      throw new Error('No request context found');
    }
    return context;
  }

  /** `store_id` de la petición; `null` en peticiones de organización. */
  private requestStoreId(): number | null {
    const context = this.getContext();
    return context.app_type === 'ORG_ADMIN' ? null : (context.store_id ?? null);
  }

  /**
   * F1 r2 P1-N1: desde una tienda, lo creado es siempre de la tienda del
   * contexto (el cliente no manda `store_id` y no se le cree); solo la
   * organización (ORG_ADMIN) elige la tienda o lo deja de la organización.
   */
  private creationStoreId(dto_store_id?: number | null): number | null {
    return this.requestStoreId() ?? (dto_store_id || null);
  }

  private isOrganizationOwned(row: { store_id?: number | null }): boolean {
    return (
      row.store_id === null &&
      isOrganizationOwnedForStore(row, {
        fiscal_scope: null,
        store_id: this.requestStoreId(),
      })
    );
  }

  /** F1-R6/F1-R9: rotula lo de la organización; lo de la tienda queda igual. */
  private withOwnerLabel<T extends { store_id?: number | null }>(row: T) {
    return this.isOrganizationOwned(row)
      ? {
          ...row,
          owner_scope: 'organization' as const,
          owner_label: ORGANIZATION_OWNED_LABEL,
        }
      : row;
  }

  /** F1-R6: la tienda no modifica lo de la organización (403). */
  private assertNotOrganizationOwned(row: { store_id?: number | null }): void {
    if (this.isOrganizationOwned(row)) {
      throw new VendixHttpException(
        ErrorCodes.ORG_RECORD_READ_ONLY,
        'Este activo fijo es de la organización. Solo se puede consultar desde la tienda.',
      );
    }
  }

  async findAll(query: QueryFixedAssetsDto) {
    const { search, status, category_id, page = 1, limit = 20 } = query;
    const skip = (page - 1) * limit;

    const where: Prisma.fixed_assetsWhereInput = {
      ...(search && {
        OR: [
          { name: { contains: search, mode: 'insensitive' as const } },
          { asset_number: { contains: search, mode: 'insensitive' as const } },
          { description: { contains: search, mode: 'insensitive' as const } },
        ],
      }),
      ...(status && { status: status as any }),
      ...(category_id && { category_id }),
      // store_id filter dropped (phase3-round2): StorePrismaService auto-scopes.
    };

    const [data, total] = await Promise.all([
      this.prisma.fixed_assets.findMany({
        where,
        skip,
        take: limit,
        orderBy: { created_at: 'desc' },
        include: {
          category: {
            select: { id: true, name: true },
          },
        },
      }),
      this.prisma.fixed_assets.count({ where }),
    ]);

    return {
      data: data.map((row) => this.withOwnerLabel(row)),
      meta: {
        total,
        page,
        limit,
        total_pages: Math.ceil(total / limit),
      },
    };
  }

  async findOne(id: number) {
    const asset = await this.prisma.fixed_assets.findFirst({
      where: { id },
      include: {
        category: {
          select: { id: true, name: true },
        },
        depreciation_entries: {
          orderBy: { period_date: 'desc' },
          take: 12,
        },
      },
    });

    if (!asset) {
      throw new VendixHttpException(ErrorCodes.FIXED_ASSET_NOT_FOUND);
    }

    return this.withOwnerLabel(asset);
  }

  /**
   * FA-YYYY-NNNNNN. Fiscal STORE: each store keeps its own books, so the
   * sequence is the store's (the scoped client sees the store's assets plus
   * the organization's). Fiscal ORGANIZATION: one set of books for the whole
   * organization, so ONE sequence across all its stores (unscoped read by
   * organization, like NOM- in payroll-runs.service.ts). The database key is
   * per store (migration 20270306090100); in ORGANIZATION mode this generator
   * is what keeps numbers unique across stores.
   */
  private async nextAssetNumber(organization_id: number): Promise<string> {
    const prefix = `FA-${new Date().getFullYear()}-`;
    const fiscal_scope =
      await this.fiscal_scope_service.getFiscalScope(organization_id);
    const query = {
      where: { asset_number: { startsWith: prefix } },
      orderBy: { asset_number: 'desc' as const },
      select: { asset_number: true },
    };
    const latest =
      fiscal_scope === 'ORGANIZATION'
        ? await this.prisma.withoutScope().fixed_assets.findFirst({
            ...query,
            where: { ...query.where, organization_id },
          })
        : await this.prisma.fixed_assets.findFirst(query);

    let sequence = 1;
    if (latest) {
      const last_number = parseInt(latest.asset_number.replace(prefix, ''), 10);
      if (!isNaN(last_number)) {
        sequence = last_number + 1;
      }
    }
    return `${prefix}${String(sequence).padStart(6, '0')}`;
  }

  async create(dto: CreateFixedAssetDto) {
    const context = this.getContext();

    const asset_number = await this.nextAssetNumber(context.organization_id!);

    // Set depreciation_start_date to acquisition_date if not provided
    const depreciation_start_date = dto.depreciation_start_date
      ? new Date(dto.depreciation_start_date)
      : new Date(dto.acquisition_date);

    // Validate category if provided
    if (dto.category_id) {
      const category = await this.prisma.fixed_asset_categories.findFirst({
        where: { id: dto.category_id },
      });
      if (!category) {
        throw new VendixHttpException(
          ErrorCodes.FIXED_ASSET_CATEGORY_NOT_FOUND,
        );
      }
    }

    const asset = await this.prisma.fixed_assets.create({
      data: {
        organization_id: context.organization_id,
        store_id: this.creationStoreId(dto.store_id),
        category_id: dto.category_id || null,
        asset_number,
        name: dto.name,
        description: dto.description || null,
        acquisition_date: new Date(dto.acquisition_date),
        acquisition_cost: new Prisma.Decimal(dto.acquisition_cost),
        salvage_value: new Prisma.Decimal(dto.salvage_value),
        useful_life_months: dto.useful_life_months,
        depreciation_method: dto.depreciation_method as any,
        depreciation_start_date,
        notes: dto.notes || null,
        created_by_user_id: context.user_id || null,
      },
      include: {
        category: {
          select: { id: true, name: true },
        },
      },
    });

    return asset;
  }

  async update(id: number, dto: UpdateFixedAssetDto) {
    const asset = await this.findOne(id);
    this.assertNotOrganizationOwned(asset);

    if (asset.status !== 'active') {
      throw new VendixHttpException(ErrorCodes.FIXED_ASSET_ALREADY_DISPOSED);
    }

    // Validate category if changing
    if (dto.category_id) {
      const category = await this.prisma.fixed_asset_categories.findFirst({
        where: { id: dto.category_id },
      });
      if (!category) {
        throw new VendixHttpException(
          ErrorCodes.FIXED_ASSET_CATEGORY_NOT_FOUND,
        );
      }
    }

    const update_data: any = {
      updated_at: new Date(),
    };

    if (dto.name !== undefined) update_data.name = dto.name;
    if (dto.description !== undefined)
      update_data.description = dto.description;
    if (dto.category_id !== undefined)
      update_data.category_id = dto.category_id;
    if (dto.acquisition_date !== undefined)
      update_data.acquisition_date = new Date(dto.acquisition_date);
    if (dto.acquisition_cost !== undefined)
      update_data.acquisition_cost = new Prisma.Decimal(dto.acquisition_cost);
    if (dto.salvage_value !== undefined)
      update_data.salvage_value = new Prisma.Decimal(dto.salvage_value);
    if (dto.useful_life_months !== undefined)
      update_data.useful_life_months = dto.useful_life_months;
    if (dto.depreciation_method !== undefined)
      update_data.depreciation_method = dto.depreciation_method as any;
    if (dto.depreciation_start_date !== undefined)
      update_data.depreciation_start_date = new Date(
        dto.depreciation_start_date,
      );
    if (dto.notes !== undefined) update_data.notes = dto.notes;
    // F1 r3 P2-N1: solo la organización (ORG_ADMIN) cambia el dueño; desde
    // una tienda el `store_id` del cliente se ignora (no se inventan dueños).
    if (dto.store_id !== undefined && this.requestStoreId() === null)
      update_data.store_id = dto.store_id;

    return this.prisma.fixed_assets.update({
      where: { id },
      data: update_data,
      include: {
        category: {
          select: { id: true, name: true },
        },
      },
    });
  }

  async retire(id: number) {
    const asset = await this.findOne(id);
    this.assertNotOrganizationOwned(asset);

    if (asset.status !== 'active' && asset.status !== 'fully_depreciated') {
      throw new VendixHttpException(ErrorCodes.FIXED_ASSET_ALREADY_DISPOSED);
    }

    return this.prisma.fixed_assets.update({
      where: { id },
      data: {
        status: 'retired',
        retirement_date: new Date(),
        updated_at: new Date(),
      },
    });
  }

  async dispose(id: number, dto: DisposeAssetDto) {
    const asset = await this.findOne(id);
    this.assertNotOrganizationOwned(asset);
    const context = this.getContext();

    if (asset.status === 'disposed') {
      throw new VendixHttpException(ErrorCodes.FIXED_ASSET_ALREADY_DISPOSED);
    }

    const disposal_amount = dto.disposal_amount || 0;
    const book_value =
      Number(asset.acquisition_cost) - Number(asset.accumulated_depreciation);
    const gain_loss = disposal_amount - book_value;

    const updated = await this.prisma.fixed_assets.update({
      where: { id },
      data: {
        status: 'disposed',
        disposal_date: new Date(dto.disposal_date),
        disposal_amount: new Prisma.Decimal(disposal_amount),
        updated_at: new Date(),
      },
    });

    // Emit disposal event for auto-entry
    this.event_emitter.emit('disposal.fixed_asset', {
      asset_id: id,
      asset_number: asset.asset_number,
      organization_id: asset.organization_id,
      store_id: asset.store_id,
      acquisition_cost: Number(asset.acquisition_cost),
      accumulated_depreciation: Number(asset.accumulated_depreciation),
      disposal_amount,
      book_value,
      gain_loss,
      disposal_date: updated.disposal_date,
      user_id: context.user_id,
    });

    return updated;
  }

  async getDepreciationSchedule(id: number) {
    const asset = await this.findOne(id);

    return this.calculator.generateSchedule({
      acquisition_cost: Number(asset.acquisition_cost),
      salvage_value: Number(asset.salvage_value),
      useful_life_months: asset.useful_life_months,
      depreciation_method: asset.depreciation_method,
      depreciation_start_date: asset.depreciation_start_date,
      accumulated_depreciation: Number(asset.accumulated_depreciation),
    });
  }

  async getDepreciationHistory(id: number) {
    await this.findOne(id); // Validate exists

    return this.prisma.depreciation_entries.findMany({
      where: { fixed_asset_id: id },
      orderBy: { period_date: 'desc' },
    });
  }

  async runMonthlyDepreciation(dto: RunDepreciationDto) {
    const context = this.getContext();
    const { year, month } = dto;
    const period_date = new Date(year, month - 1, 1); // First day of the month

    // C-21: never depreciate over a closed (or closing) period. Before, the
    // depreciation row and the asset were updated and only the entry was
    // rejected, so the books and the asset drifted apart silently.
    const closed_period = await this.prisma.fiscal_periods.findFirst({
      where: {
        status: { in: ['closing', 'closed'] },
        start_date: { lte: period_date },
        end_date: { gte: period_date },
      },
      select: { name: true, status: true },
    });
    if (closed_period) {
      const state =
        closed_period.status === 'closing' ? 'está en cierre' : 'está cerrado';
      throw new VendixHttpException(
        ErrorCodes.ACC_CONFLICT_001,
        `El periodo ${closed_period.name} ${state}: no se puede depreciar ${String(month).padStart(2, '0')}/${year}. ` +
          'Deprecia un mes abierto o reabre el periodo. Si el año ya tiene cierre anual, no se puede reabrir.',
      );
    }

    // Find all active assets for this organization
    // F1-R6: desde una tienda solo se deprecian los activos de la tienda; los
    // de la organización los deprecia la organización.
    const request_store_id = this.requestStoreId();
    const active_assets = await this.prisma.fixed_assets.findMany({
      where: {
        status: 'active',
        depreciation_start_date: { lte: period_date },
        ...(request_store_id != null && { store_id: request_store_id }),
      },
    });

    const entries_retried = await this.retryRejectedEntries(
      context.organization_id,
      request_store_id,
      period_date,
    );

    const results: Array<{
      asset_id: number;
      asset_number: string;
      amount: number;
    }> = [];
    const books = new Map<number | null, number[]>();

    for (const asset of active_assets) {
      // Check if entry already exists for this period
      const existing = await this.prisma.depreciation_entries.findFirst({
        where: {
          fixed_asset_id: asset.id,
          period_date,
        },
      });

      if (existing) {
        this.logger.warn(
          `Depreciation entry already exists for asset ${asset.asset_number} period ${year}-${month}`,
        );
        continue;
      }

      // Calculate monthly amount
      const monthly_amount = this.calculator.calculateMonthlyAmount({
        acquisition_cost: Number(asset.acquisition_cost),
        salvage_value: Number(asset.salvage_value),
        useful_life_months: asset.useful_life_months,
        depreciation_method: asset.depreciation_method,
        accumulated_depreciation: Number(asset.accumulated_depreciation),
      });

      if (monthly_amount <= 0) continue;

      const new_accumulated =
        Math.round(
          (Number(asset.accumulated_depreciation) + monthly_amount) * 100,
        ) / 100;
      const new_book_value =
        Math.round((Number(asset.acquisition_cost) - new_accumulated) * 100) /
        100;

      if (!books.has(asset.store_id)) {
        books.set(
          asset.store_id,
          await depreciationBooks(
            this.prisma.withoutScope(),
            this.fiscal_scope_service,
            asset,
          ),
        );
      }
      const entity_ids = books.get(asset.store_id) ?? [];

      // Create depreciation entry and update asset in transaction.
      // F1 r4 P1-1: only an asset still `active` advances; a retirement or
      // disposal that lands after the read above stops its depreciation.
      // Same for its accumulated value: another run may have moved it.
      const result = await this.prisma.$transaction(async (tx: any) => {
        // QUI-1401: the month may have been closed since the check above.
        const closed = await lockAndFindClosedMonth(
          tx,
          asset.organization_id,
          entity_ids,
          year,
          month,
        );
        if (closed) return { closed, entry: null };

        const update_data: any = {
          accumulated_depreciation: new Prisma.Decimal(new_accumulated),
          updated_at: new Date(),
        };

        // Mark as fully depreciated if book value equals salvage
        if (new_book_value <= Number(asset.salvage_value)) {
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
      }, { timeout: DEPRECIATION_TX_TIMEOUT_MS });

      if (result.closed) {
        const label = `${String(month).padStart(2, '0')}/${year}`;
        const done =
          results.length === 0
            ? 'No se depreció ningún activo.'
            : `${results.length === 1 ? 'Se depreció 1 activo' : `Se depreciaron ${results.length} activos`} antes del cierre; los demás no cambiaron.`;
        throw new VendixHttpException(
          ErrorCodes.ACC_CONFLICT_001,
          result.closed === 'year'
            ? `El año ${year} ya tiene cierre anual: no se puede depreciar ${label}. ${done}`
            : `El mes ${label} está cerrado o en cierre. ${done} Reabre el mes y ejecuta la depreciación otra vez para completarla.`,
        );
      }

      const depreciation_entry = result.entry;
      if (!depreciation_entry) {
        // Another run registered a different month meanwhile: calculate again
        // at the end of this loop, over the current value.
        const current = await this.prisma.fixed_assets.findFirst({
          where: { id: asset.id, status: 'active' },
        });
        if (
          current &&
          Number(current.accumulated_depreciation) !==
            Number(asset.accumulated_depreciation)
        ) {
          active_assets.push(current);
        }
        continue;
      }

      // Emit event for auto accounting entry. `depreciation_entry_id` is the
      // per-asset-and-month idempotency key of the entry (C-09).
      this.event_emitter.emit('depreciation.posted', {
        asset_id: asset.id,
        asset_number: asset.asset_number,
        depreciation_entry_id: depreciation_entry.id,
        organization_id: asset.organization_id,
        store_id: asset.store_id,
        amount: monthly_amount,
        period_date,
        user_id: context.user_id,
      });

      results.push({
        asset_id: asset.id,
        asset_number: asset.asset_number,
        amount: monthly_amount,
      });
    }

    this.logger.log(
      `Monthly depreciation run complete for ${year}-${month}: ${results.length} assets processed`,
    );

    return {
      period: `${year}-${String(month).padStart(2, '0')}`,
      assets_processed: results.length,
      total_depreciation: results.reduce((sum, r) => sum + r.amount, 0),
      entries_retried,
      details: results,
    };
  }

  /**
   * QUI-1401: a close that lands right after the depreciation is saved rejects
   * its journal entry, and nothing retries it. Running the month again, now
   * open, sends that entry back to the queue; the queue never duplicates it.
   * The status of the asset does not matter. A disposed one needs it too: its
   * disposal entry debits the whole accumulated value, so without the credit
   * of the rejected month that account never returns to zero.
   */
  private async retryRejectedEntries(
    organization_id: number | undefined,
    store_id: number | null,
    period_date: Date,
  ): Promise<number> {
    if (!organization_id) return 0;
    try {
      const rows = await this.prisma.withoutScope().depreciation_entries.findMany({
        where: {
          period_date,
          fixed_asset: {
            organization_id,
            ...(store_id != null && { store_id }),
          },
        },
        select: { id: true },
      });
      return await this.entry_failures.retryFailedSources(
        organization_id,
        'depreciation.period',
        rows.map((row) => row.id),
        'http:contabilidad/depreciar',
      );
    } catch (error) {
      // The failures stay recorded: the depreciation itself must not stop.
      this.logger.error(
        `Could not retry the rejected depreciation entries: ${(error as Error).message}`,
      );
      return 0;
    }
  }

  async getAssetReport() {
    const assets = await this.prisma.fixed_assets.findMany({
      orderBy: { asset_number: 'asc' },
      include: {
        category: {
          select: { id: true, name: true },
        },
      },
    });

    return assets.map((asset) => ({
      ...(this.isOrganizationOwned(asset) && {
        owner_scope: 'organization' as const,
        owner_label: ORGANIZATION_OWNED_LABEL,
      }),
      asset_number: asset.asset_number,
      name: asset.name,
      category: asset.category?.name || null,
      acquisition_cost: Number(asset.acquisition_cost),
      accumulated_depreciation: Number(asset.accumulated_depreciation),
      book_value:
        Number(asset.acquisition_cost) - Number(asset.accumulated_depreciation),
      status: asset.status,
    }));
  }
}
