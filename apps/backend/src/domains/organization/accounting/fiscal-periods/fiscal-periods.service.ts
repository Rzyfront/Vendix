import { Injectable } from '@nestjs/common';

import { OrganizationPrismaService } from '../../../../prisma/services/organization-prisma.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';

import { FiscalPeriodsService as StoreFiscalPeriodsService } from '../../../store/accounting/fiscal-periods/fiscal-periods.service';
import { yearsOfRange } from '../../../store/accounting/fiscal-periods/fiscal-period-lifecycle.service';
import { CreateFiscalPeriodDto } from '../../../store/accounting/fiscal-periods/dto/create-fiscal-period.dto';
import { UpdateFiscalPeriodDto } from '../../../store/accounting/fiscal-periods/dto/update-fiscal-period.dto';

import { OrgAccountingScopeService } from '../org-accounting-scope.service';

/**
 * Org-native fiscal periods.
 *
 * - fiscal_scope=ORGANIZATION → reads/writes the org-level
 *   `accounting_entity` directly via `OrganizationPrismaService`.
 * - fiscal_scope=STORE → delegates to the store service via
 *   `runWithStoreContext`, which resolves the per-store accounting_entity.
 *   `?store_id` selects the target store; otherwise the org's only active store
 *   is used.
 */
@Injectable()
export class OrgFiscalPeriodsService {
  constructor(
    private readonly orgPrisma: OrganizationPrismaService,
    private readonly fiscalScope: FiscalScopeService,
    private readonly orgScope: OrgAccountingScopeService,
    private readonly storeFiscalPeriods: StoreFiscalPeriodsService,
  ) {}

  async findAll(store_id_filter?: number) {
    const scope = await this.orgScope.resolveEffectiveFiscalScope({
      store_id_filter,
    });

    if (scope.fiscal_scope === 'STORE') {
      return this.orgScope.runWithStoreContext(scope.store_id!, () =>
        this.storeFiscalPeriods.findAll(),
      );
    }

    const accountingEntity =
      await this.fiscalScope.resolveAccountingEntityForFiscal({
        organization_id: scope.organization_id,
        store_id: null,
      });

    const periods = await this.orgPrisma.fiscal_periods.findMany({
      where: { accounting_entity_id: accountingEntity.id },
      orderBy: { start_date: 'desc' },
      include: {
        closed_by_user: {
          select: { id: true, first_name: true, last_name: true },
        },
        _count: { select: { accounting_entries: true } },
      },
    });
    // C1 (r1 H13): misma marca de año cerrado que el panel de tienda
    // (`year_locked` si el año del mes ya tiene cierre anual cerrado).
    const sessions = await this.orgPrisma.fiscal_close_sessions.findMany({
      where: {
        accounting_entity_id: accountingEntity.id,
        close_type: 'annual',
        status: 'closed',
      },
      select: { period_year: true },
    });
    const lockedYears = new Set(sessions.map((session) => session.period_year));
    return periods.map((period) => ({
      ...period,
      // r3 H9: a period crossing the year is locked when ANY of its years is.
      year_locked: yearsOfRange(period.start_date, period.end_date).some(
        (year) => lockedYears.has(year),
      ),
    }));
  }

  async findOne(id: number, store_id_filter?: number) {
    const scope = await this.orgScope.resolveEffectiveFiscalScope({
      store_id_filter,
    });

    if (scope.fiscal_scope === 'STORE') {
      return this.orgScope.runWithStoreContext(scope.store_id!, () =>
        this.storeFiscalPeriods.findOne(id),
      );
    }

    const accountingEntity =
      await this.fiscalScope.resolveAccountingEntityForFiscal({
        organization_id: scope.organization_id,
        store_id: null,
      });

    const period = await this.orgPrisma.fiscal_periods.findFirst({
      where: { id, accounting_entity_id: accountingEntity.id },
      include: {
        closed_by_user: {
          select: { id: true, first_name: true, last_name: true },
        },
        _count: { select: { accounting_entries: true } },
      },
    });

    if (!period) {
      throw new VendixHttpException(ErrorCodes.ACC_FIND_003);
    }
    return period;
  }

  async create(dto: CreateFiscalPeriodDto, store_id_filter?: number) {
    const scope = await this.orgScope.resolveEffectiveFiscalScope({
      store_id_filter,
    });
    return this.orgScope.runWithStoreContext(
      scope.store_id ?? (await this.pickPivotStoreId()),
      () => this.storeFiscalPeriods.create(dto),
    );
  }

  async update(
    id: number,
    dto: UpdateFiscalPeriodDto,
    store_id_filter?: number,
  ) {
    const scope = await this.orgScope.resolveEffectiveFiscalScope({
      store_id_filter,
    });
    return this.orgScope.runWithStoreContext(
      scope.store_id ?? (await this.pickPivotStoreId()),
      () => this.storeFiscalPeriods.update(id, dto),
    );
  }

  async close(id: number, store_id_filter?: number) {
    const scope = await this.orgScope.resolveEffectiveFiscalScope({
      store_id_filter,
    });
    return this.orgScope.runWithStoreContext(
      scope.store_id ?? (await this.pickPivotStoreId()),
      () => this.storeFiscalPeriods.close(id, 'organization'),
    );
  }

  /** C1 (Parte C) — reapertura por el mismo ciclo de vida que la tienda. */
  async reopen(id: number, reason: string, store_id_filter?: number) {
    const scope = await this.orgScope.resolveEffectiveFiscalScope({
      store_id_filter,
    });
    return this.orgScope.runWithStoreContext(
      scope.store_id ?? (await this.pickPivotStoreId()),
      () => this.storeFiscalPeriods.reopen(id, reason, 'organization'),
    );
  }

  async remove(id: number, store_id_filter?: number) {
    const scope = await this.orgScope.resolveEffectiveFiscalScope({
      store_id_filter,
    });
    return this.orgScope.runWithStoreContext(
      scope.store_id ?? (await this.pickPivotStoreId()),
      () => this.storeFiscalPeriods.remove(id),
    );
  }

  private async pickPivotStoreId(): Promise<number> {
    const storeIds = await this.orgScope.getStoreIdsForOrg();
    if (storeIds.length === 0) {
      throw new VendixHttpException(
        ErrorCodes.STORE_CONTEXT_001,
        'Organization has no active stores',
      );
    }
    return storeIds[0];
  }
}
