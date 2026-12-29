import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { EventEmitter2 } from '@nestjs/event-emitter';

import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import { AutoEntryService } from '../../domains/store/accounting/auto-entries/auto-entry.service';
import { AuditService } from '../audit/audit.service';
import {
  ErrorCodes,
  FiscalScopeBlockerCode,
  FiscalScopeBlockerCodes,
  NON_FORCEABLE_FISCAL_SCOPE_BLOCKERS,
  VendixHttpException,
} from '../errors';
import { isPostgresTimeoutError } from '../errors/prisma-busy.util';
import {
  FiscalScopeService,
  OrganizationFiscalScope,
} from './fiscal-scope.service';
import { FiscalStatusResolverService } from './fiscal-status-resolver.service';
import { assertNotPlatformOrganizationScopeChange } from './platform-org-scope.guard';
import type { OrganizationOperatingScope } from './operating-scope.service';
import {
  applyFiscalScopeTransfer,
  hasOpenSupplierAdvances,
  OPEN_SUPPLIER_ADVANCES_NOTICE,
  type FiscalScopeTransferOptions,
  type FiscalScopeTransferPlan,
  type FiscalScopeTransferSummary,
  lockFiscalScopeTransfer,
  lockSupplierReception,
  moveSupplierReception,
  planFiscalScopeTransfer,
} from './fiscal-scope-transfer';

/** Límites de la transacción única, en milisegundos. */
const FISCAL_SCOPE_TX_LIMITS = {
  maxWait: 5_000,
  timeout: 40_000,
  lockTimeout: 5_000,
};

/** Avisos que esperan a un origen que puede no estar en la contabilidad. */
const NOTICES_WAITING_FOR_ORIGIN = ['SKIPPED_ORIGIN_UNPOSTED', 'SKIPPED_SALE_COST_NOT_BOOKED'];
const NOTICES_CHECKED_AT_ONCE = 10;
/** Tope por comprobación, para caber en la transacción. Los que pasan de aquí siguen frenando. */
const NOTICES_CHECKED_MAX = 500;

/**
 * Bloqueos que se resuelven solos o con tiempo: no impiden dejar el cambio listo.
 * Las retenciones pendientes no están: no se quitan solas y el día 1 lo frenarían.
 */
const SCHEDULABLE_BLOCKERS: readonly FiscalScopeBlockerCode[] = [
  FiscalScopeBlockerCodes.NOT_PERIOD_START,
  FiscalScopeBlockerCodes.PREVIOUS_PERIODS_OPEN,
  FiscalScopeBlockerCodes.PENDING_ACCOUNTING_ENTRIES,
  FiscalScopeBlockerCodes.PENDING_PAYROLL_RUNS,
  FiscalScopeBlockerCodes.PENDING_PAYROLL_SETTLEMENTS,
];

export interface FiscalScopeChangeOptions extends FiscalScopeTransferOptions {
  /** Cambio programado que se está aplicando: se marca en la misma transacción. */
  scheduled_change_id?: number;
}

export interface FiscalScopeMigrationPreview {
  organization_id: number;
  current_fiscal_scope: OrganizationFiscalScope;
  target_fiscal_scope: OrganizationFiscalScope;
  current_operating_scope: OrganizationOperatingScope;
  direction: 'NOOP' | 'UP' | 'DOWN';
  can_apply: boolean;
  warnings: string[];
  blockers: Array<{
    code: FiscalScopeBlockerCode;
    message: string;
    details?: any;
  }>;
  /** Qué cambia, qué se conserva y qué falta (solo al pasar a la organización). */
  transfer?: FiscalScopeTransferSummary;
  /** Día en que se podría aplicar solo, si hoy no se puede por la fecha. */
  schedulable_for?: string | null;
}

export interface FiscalScopeMigrationResult {
  organization_id: number;
  previous_fiscal_scope: OrganizationFiscalScope;
  new_fiscal_scope: OrganizationFiscalScope;
  audit_log_id: number;
  applied_at: Date;
}

@Injectable()
export class FiscalScopeMigrationService {
  private readonly logger = new Logger(FiscalScopeMigrationService.name);

  constructor(
    private readonly globalPrisma: GlobalPrismaService,
    private readonly fiscalScope: FiscalScopeService,
    private readonly audit: AuditService,
    @Optional()
    private readonly eventEmitter?: EventEmitter2,
    @Optional()
    private readonly fiscalStatusResolver?: FiscalStatusResolverService,
    @Optional()
    private readonly moduleRef?: ModuleRef,
  ) {}

  async proposeChange(
    organization_id: number,
    new_scope: OrganizationFiscalScope,
    _userId: number,
    _reason?: string,
    options: FiscalScopeTransferOptions = {},
  ): Promise<FiscalScopeMigrationPreview> {
    this.assertScopeValue(new_scope);

    const baseClient = this.globalPrisma.withoutScope();
    const organization = await baseClient.organizations.findUnique({
      where: { id: organization_id },
      select: {
        id: true,
        fiscal_scope: true,
        operating_scope: true,
        account_type: true,
      },
    });
    if (!organization) {
      throw new NotFoundException(`Organization ${organization_id} not found`);
    }

    const current_fiscal_scope: OrganizationFiscalScope =
      (organization.fiscal_scope as OrganizationFiscalScope) ??
      ((organization.operating_scope as OrganizationFiscalScope | null) ||
        (organization.account_type === 'MULTI_STORE_ORG'
          ? 'ORGANIZATION'
          : 'STORE'));
    const current_operating_scope: OrganizationOperatingScope =
      (organization.operating_scope as OrganizationOperatingScope) ??
      (organization.account_type === 'MULTI_STORE_ORG'
        ? 'ORGANIZATION'
        : 'STORE');

    const preview: FiscalScopeMigrationPreview = {
      organization_id,
      current_fiscal_scope,
      target_fiscal_scope: new_scope,
      current_operating_scope,
      direction:
        current_fiscal_scope === new_scope
          ? 'NOOP'
          : new_scope === 'ORGANIZATION'
            ? 'UP'
            : 'DOWN',
      can_apply: true,
      warnings: [],
      blockers: [],
    };

    await this.collectCommonBlockers(preview);

    if (preview.direction === 'NOOP') {
      preview.warnings.push('La organización ya está en ese modo.');
      preview.can_apply = preview.blockers.length === 0;
      return preview;
    }

    if (preview.direction === 'UP') {
      await this.collectUpBlockers(organization_id, baseClient, preview, options);
    } else {
      await this.collectDownBlockers(organization_id, baseClient, preview);
      if (await hasOpenSupplierAdvances(baseClient, organization_id)) {
        preview.warnings.push(OPEN_SUPPLIER_ADVANCES_NOTICE);
      }
    }

    preview.can_apply = preview.blockers.length === 0;
    preview.schedulable_for =
      preview.direction === 'UP' &&
      preview.blockers.some(
        (b) => b.code === FiscalScopeBlockerCodes.NOT_PERIOD_START,
      ) &&
      preview.blockers.every((b) => SCHEDULABLE_BLOCKERS.includes(b.code))
        ? startOfNextMonthBogota(new Date())
        : null;
    return preview;
  }

  async applyChange(
    organization_id: number,
    new_scope: OrganizationFiscalScope,
    userId: number,
    reason?: string,
    force = false,
    options: FiscalScopeChangeOptions = {},
  ): Promise<FiscalScopeMigrationResult & { forced: boolean; noop: boolean }> {
    this.assertScopeValue(new_scope);
    if (!userId || !Number.isFinite(userId)) {
      throw new BadRequestException('userId is required to apply a fiscal scope change');
    }

    if (force === true && (!reason || reason.trim().length < 10)) {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_SCOPE_FORCE_REASON_REQUIRED,
        'Force fiscal scope change requires a reason (minimum 10 characters)',
      );
    }

    const going_up = new_scope === 'ORGANIZATION';
    const result = await this.globalPrisma.$transaction(async (tx: any) => {
      if (going_up) {
        await tx.$executeRawUnsafe(
          `SET LOCAL lock_timeout = '${FISCAL_SCOPE_TX_LIMITS.lockTimeout}ms'`,
        );
      }
      await lockSupplierReception(tx, organization_id);
      // `NO KEY UPDATE` al subir: excluye a otro cambio de modo, pero deja que un
      // documento que se está numerando termine (su reserva apunta a esta fila) en
      // vez de esperarse mutuamente.
      const lockedRows = (await tx.$queryRawUnsafe(
        `SELECT id,
                fiscal_scope::text AS fiscal_scope,
                operating_scope::text AS operating_scope,
                account_type::text AS account_type,
                is_platform
           FROM organizations
          WHERE id = $1
          ${going_up ? 'FOR NO KEY UPDATE' : 'FOR UPDATE'}`,
        organization_id,
      )) as Array<{
        id: number;
        fiscal_scope: string;
        operating_scope: string;
        account_type: string;
        is_platform: boolean | null;
      }>;
      if (!lockedRows?.length) {
        throw new NotFoundException(`Organization ${organization_id} not found`);
      }

      const locked = lockedRows[0];
      // Fresh read inside the tx: the platform org never changes its scope
      // from organization routes (settings controller and agent tool).
      assertNotPlatformOrganizationScopeChange(locked);
      const previous_fiscal_scope: OrganizationFiscalScope =
        (locked.fiscal_scope as OrganizationFiscalScope) ??
        ((locked.operating_scope as OrganizationFiscalScope | null) ||
          (locked.account_type === 'MULTI_STORE_ORG'
            ? 'ORGANIZATION'
            : 'STORE'));
      const current_operating_scope: OrganizationOperatingScope =
        (locked.operating_scope as OrganizationOperatingScope) ??
        (locked.account_type === 'MULTI_STORE_ORG' ? 'ORGANIZATION' : 'STORE');

      if (previous_fiscal_scope === new_scope) {
        return {
          organization_id,
          previous_fiscal_scope,
          new_fiscal_scope: new_scope,
          audit_log_id: 0,
          applied_at: new Date(),
          noop: true,
          forced: false,
          forcedBlockerSnapshot: null as any,
          pending: [] as string[],
        };
      }

      const inTxPreview: FiscalScopeMigrationPreview = {
        organization_id,
        current_fiscal_scope: previous_fiscal_scope,
        target_fiscal_scope: new_scope,
        current_operating_scope,
        direction: new_scope === 'ORGANIZATION' ? 'UP' : 'DOWN',
        can_apply: true,
        warnings: [],
        blockers: [],
      };

      // La numeración se bloquea ANTES de comprobar: lo que se decide sobre ella
      // es lo que se traslada.
      let organization_entity_id: number | null = null;
      let plan: FiscalScopeTransferPlan | null = null;
      await this.collectCommonBlockers(inTxPreview);
      if (inTxPreview.direction === 'UP') {
        if (inTxPreview.blockers.length === 0) {
          const entity =
            await this.fiscalScope.ensureOrganizationFiscalAccountingEntity(
              organization_id,
              tx,
            );
          organization_entity_id = entity.id;
          await lockFiscalScopeTransfer(
            tx,
            await planFiscalScopeTransfer(tx, organization_id, options),
            entity.id,
          );
        }
        plan = await this.collectUpBlockers(
          organization_id,
          tx,
          inTxPreview,
          options,
        );
      } else {
        await this.collectDownBlockers(organization_id, tx, inTxPreview);
      }

      const invalidCombination = inTxPreview.blockers.some(
        (b) => b.code === FiscalScopeBlockerCodes.INVALID_COMBINATION,
      );
      if (invalidCombination) {
        throw new ConflictException({
          error_code: ErrorCodes.FISCAL_SCOPE_INVALID_COMBINATION.code,
          message:
            'Primero cambia la forma de trabajar de las tiendas a modo organización.',
          code: ErrorCodes.FISCAL_SCOPE_INVALID_COMBINATION.code,
          blockers: inTxPreview.blockers,
        });
      }

      const hadBlockers = inTxPreview.blockers.length > 0;
      // F8 · DT-79: el inicio de periodo y las resoluciones asignadas con
      // numeración usada no se pueden forzar.
      const hasNonForceable = inTxPreview.blockers.some((b) =>
        NON_FORCEABLE_FISCAL_SCOPE_BLOCKERS.includes(b.code),
      );
      const canForce =
        inTxPreview.direction === 'DOWN' && force === true && !hasNonForceable;

      if (hadBlockers && !canForce) {
        throw new ConflictException({
          error_code: ErrorCodes.FISCAL_SCOPE_CHANGE_BLOCKED.code,
          message:
            'Todavía no se puede cambiar el modo. Revisa lo que falta y vuelve a intentarlo; no se cambió nada.',
          code: ErrorCodes.FISCAL_SCOPE_CHANGE_BLOCKED.code,
          blockers: inTxPreview.blockers,
        });
      }

      const forcedBlockerSnapshot = hadBlockers && canForce
        ? inTxPreview.blockers.map((b) => ({
            code: b.code,
            message: b.message,
            details: b.details ?? null,
          }))
        : null;

      if (inTxPreview.direction === 'UP') {
        await applyFiscalScopeTransfer(tx, plan!, organization_entity_id!);
        await this.fiscalStatusResolver?.consolidateFiscalStatusToOrganization(
          organization_id,
          tx,
        );
      } else {
        await this.applyDownMutations(organization_id, tx);
        await this.fiscalStatusResolver?.splitFiscalStatusToStores(
          organization_id,
          tx,
        );
      }

      await tx.organizations.update({
        where: { id: organization_id },
        data: { fiscal_scope: new_scope as any, updated_at: new Date() },
      });

      const audit = await tx.fiscal_scope_audit_log.create({
        data: {
          organization_id,
          previous_value: previous_fiscal_scope as any,
          new_value: new_scope as any,
          changed_by_user_id: userId,
          reason: reason?.trim() || null,
          blocker_snapshot: forcedBlockerSnapshot as any,
        },
        select: { id: true, changed_at: true },
      });
      await this.settleScheduledChange(
        tx,
        organization_id,
        audit.id,
        options.scheduled_change_id,
      );

      return {
        organization_id,
        previous_fiscal_scope,
        new_fiscal_scope: new_scope,
        audit_log_id: audit.id,
        applied_at: audit.changed_at as Date,
        noop: false,
        forced: canForce && hadBlockers,
        forcedBlockerSnapshot,
        pending: plan?.summary.missing.map((m) => m.message) ?? [],
      };
    }, {
      maxWait: FISCAL_SCOPE_TX_LIMITS.maxWait,
      timeout: FISCAL_SCOPE_TX_LIMITS.timeout,
    }).catch((error: unknown) => {
      // La transacción se deshizo entera: nada cambió.
      if (!isPostgresTimeoutError(error)) throw error;
      throw new VendixHttpException(ErrorCodes.SYS_BUSY_001);
    });

    this.fiscalScope.invalidateFiscalScopeCache(organization_id);

    if (!result.noop) {
      this.eventEmitter?.emit('organization.fiscal_scope_changed', {
        organization_id,
        previous_fiscal_scope: result.previous_fiscal_scope,
        new_fiscal_scope: result.new_fiscal_scope,
        changed_by_user_id: userId,
        audit_log_id: result.audit_log_id,
        forced: result.forced,
        applied_at: result.applied_at,
        // Lo que queda por hacer: el programado se aplica sin nadie mirando.
        pending: result.pending,
      });

      try {
        await this.audit.log({
          userId,
          organizationId: organization_id,
          action: result.forced
            ? 'FISCAL_SCOPE_CHANGE_FORCED'
            : 'FISCAL_SCOPE_CHANGED',
          resource: 'organizations',
          resourceId: organization_id,
          oldValues: { fiscal_scope: result.previous_fiscal_scope },
          newValues: { fiscal_scope: result.new_fiscal_scope },
          metadata: {
            audit_log_id: result.audit_log_id,
            reason: reason ?? null,
            forced: result.forced,
            overridden_blockers: result.forcedBlockerSnapshot ?? undefined,
          },
        });
      } catch (err: any) {
        this.logger.warn(
          `fiscal_scope audit_logs entry failed for org=${organization_id}: ${err?.message ?? err}`,
        );
      }
    }

    this.logger.log(
      result.noop
        ? `fiscal_scope unchanged for org=${organization_id} (noop ${new_scope})`
        : `fiscal_scope migrated org=${organization_id} ${result.previous_fiscal_scope} -> ${result.new_fiscal_scope} by user=${userId}`,
    );

    return {
      organization_id: result.organization_id,
      previous_fiscal_scope: result.previous_fiscal_scope,
      new_fiscal_scope: result.new_fiscal_scope,
      audit_log_id: result.audit_log_id,
      applied_at: result.applied_at,
      forced: result.forced,
      noop: result.noop,
    };
  }

  /**
   * El programado que se aplica queda `applied` en esta misma transacción: no
   * puede aplicarse dos veces. Un cambio hecho a mano deja sin efecto el
   * pendiente.
   */
  private async settleScheduledChange(
    tx: any,
    organization_id: number,
    audit_log_id: number,
    scheduled_change_id?: number,
  ): Promise<void> {
    const now = new Date();
    if (scheduled_change_id != null) {
      const { count } = await tx.fiscal_scope_scheduled_changes.updateMany({
        where: { id: scheduled_change_id, organization_id, status: 'pending' },
        data: { status: 'applied', applied_at: now, audit_log_id, updated_at: now },
      });
      if (count !== 1) {
        throw new VendixHttpException(ErrorCodes.FISCAL_SCOPE_SCHEDULE_NOT_FOUND);
      }
      return;
    }
    await tx.fiscal_scope_scheduled_changes.updateMany({
      where: { organization_id, status: 'pending' },
      data: { status: 'cancelled', cancelled_at: now, updated_at: now },
    });
  }

  async getRecentAuditLog(organization_id: number, take = 10) {
    const baseClient = this.globalPrisma.withoutScope() as any;
    return baseClient.fiscal_scope_audit_log.findMany({
      where: { organization_id },
      orderBy: { changed_at: 'desc' },
      take,
      select: {
        id: true,
        previous_value: true,
        new_value: true,
        changed_by_user_id: true,
        changed_at: true,
        reason: true,
        blocker_snapshot: true,
      },
    });
  }

  private async collectCommonBlockers(preview: FiscalScopeMigrationPreview) {
    if (
      preview.current_operating_scope === 'STORE' &&
      preview.target_fiscal_scope === 'ORGANIZATION'
    ) {
      preview.blockers.push({
        code: FiscalScopeBlockerCodes.INVALID_COMBINATION,
        message:
          'Hoy cada tienda trabaja por separado. Para facturar como una sola empresa, primero cambia la forma de trabajar a modo organización; después sigue este cambio.',
        details: {
          operating_scope: preview.current_operating_scope,
          target_fiscal_scope: preview.target_fiscal_scope,
          remediation_link: '/admin/settings/operating-scope',
        },
      });
    }
  }

  private async collectUpBlockers(
    organization_id: number,
    client: any,
    preview: FiscalScopeMigrationPreview,
    options: FiscalScopeTransferOptions,
  ): Promise<FiscalScopeTransferPlan> {
    const plan = await planFiscalScopeTransfer(client, organization_id, options);
    preview.blockers.push(...plan.blockers);
    preview.warnings.push(...plan.warnings);
    preview.transfer = plan.summary;

    await this.collectPendingPayrollBlockers(organization_id, client, preview);
    await this.collectPendingWithholdingBlockers(organization_id, client, preview);
    await this.collectPeriodStartBlockers(organization_id, client, preview);

    // F8 (F8-P2 = B): en modo organización ninguna tienda emite sin una
    // numeración propia. Las que ya la tienen la conservan (QUI-1451).
    preview.warnings.push(
      'Cada tienda factura solo con su propia numeración. Una tienda sin numeración no puede facturar hasta que la organización le asigne una en Facturación → Resoluciones.',
    );
    return plan;
  }

  /**
   * F8 · DT-79 (Q42): el modo fiscal solo cambia al inicio de un periodo, con
   * los meses anteriores cerrados y sin pendientes en la cola de asientos.
   * «Inicio de periodo» = en el mes en curso (hora de Colombia) la
   * organización todavía no emitió ningún documento fiscal.
   */
  private async collectPeriodStartBlockers(
    organization_id: number,
    client: any,
    preview: FiscalScopeMigrationPreview,
  ) {
    const month_start = startOfCurrentMonthBogota(new Date());

    const going_up = preview.direction === 'UP';
    const can_wait = !preview.blockers.some(
      (b) => b.code === FiscalScopeBlockerCodes.PENDING_WITHHOLDINGS,
    );
    const documentsThisMonth = await client.invoices.count({
      where: {
        organization_id,
        status: { not: 'draft' },
        OR: [
          { issue_date: { gte: month_start } },
          // Fecha sin hora: se guarda a medianoche UTC, que en Colombia todavía
          // es el día anterior. El documento es del día 1.
          { issue_date: startOfCurrentMonthDate(month_start) },
        ],
      },
    });
    if (documentsThisMonth > 0) {
      preview.blockers.push({
        code: FiscalScopeBlockerCodes.NOT_PERIOD_START,
        message: `El modo fiscal solo se cambia al inicio de un periodo y este mes ya se emitieron ${documentsThisMonth} documentos fiscales. ${going_up && can_wait ? 'Déjalo programado para el primer día del próximo mes, o vuelve a hacerlo ese día antes de emitir.' : 'Vuelve a hacerlo el primer día del próximo mes (idealmente el 1 de enero), antes de emitir.'}`,
        details: { count: documentsThisMonth, action: 'schedule' },
      });
    }

    const previous_open_where = {
      organization_id,
      status: { in: ['open', 'closing'] },
      end_date: { lt: month_start },
      // Un cobro viejo puede abrir un mes en el libro que hoy no es el vigente.
      // Ese mes se ve y se cierra después del cambio, no antes. Los periodos sin
      // libro propio cuentan siempre.
      NOT: { accounting_entity: { store_id: going_up ? null : { not: null } } },
    };
    const previousOpen = await client.fiscal_periods.count({
      where: previous_open_where,
    });
    if (previousOpen > 0) {
      const store_names = going_up
        ? await this.storesWithOpenPeriods(previous_open_where, client)
        : [];
      preview.blockers.push({
        code: FiscalScopeBlockerCodes.PREVIOUS_PERIODS_OPEN,
        message: `Hay ${previousOpen} ${previousOpen === 1 ? 'mes anterior' : 'meses anteriores'} sin cerrar en la contabilidad${store_names.length > 0 ? ` de ${store_names.map((name) => `«${name}»`).join(', ')}` : ''}. ${previousOpen === 1 ? 'Ciérralo' : 'Ciérralos'} antes de cambiar de modo.`,
        details: {
          count: previousOpen,
          store_names,
          remediation_link: '/admin/accounting/fiscal-periods',
        },
      });
    }

    const pending_where = {
      organization_id,
      resolved_at: null,
      // Su asiento ya existe: no hay nada por registrar.
      NOT: { error_message: { startsWith: 'DETECTED_' } },
      id: { notIn: await this.noticesWithoutEntry(organization_id, client) },
    };
    const pendingEntries = await client.accounting_entry_failures.count({
      where: pending_where,
    });
    if (pendingEntries > 0) {
      const store_names = await this.storesWithPendingEntries(
        organization_id,
        pending_where,
        client,
      );
      preview.blockers.push({
        code: FiscalScopeBlockerCodes.PENDING_ACCOUNTING_ENTRIES,
        message: `Hay ${pendingEntries} asientos contables pendientes${store_names.length > 0 ? ` en ${store_names.map((name) => `«${name}»`).join(', ')}` : ''}. Entra a la contabilidad de ${store_names.length === 1 ? 'esa tienda' : 'cada tienda'}, resuélvelos y vuelve aquí.`,
        details: {
          count: pendingEntries,
          store_names,
          remediation_link: '/admin/stores',
        },
      });
    }
  }

  /**
   * Avisos abiertos de los que hoy se comprueba que no hay asiento por hacer: su origen no
   * está en la contabilidad ni pendiente de entrar. Si no se puede comprobar, no está aquí.
   */
  private async noticesWithoutEntry(
    organization_id: number,
    client: any,
  ): Promise<number[]> {
    if (!this.moduleRef) return [];
    const notices: Array<{
      id: number;
      organization_id: number;
      source_type: string | null;
      error_message: string;
      event_payload: unknown;
    }> = await client.accounting_entry_failures.findMany({
      where: {
        organization_id,
        resolved_at: null,
        OR: NOTICES_WAITING_FOR_ORIGIN.map((cause) => ({
          error_message: { startsWith: cause },
        })),
      },
      select: {
        id: true,
        organization_id: true,
        source_type: true,
        error_message: true,
        event_payload: true,
      },
      orderBy: { id: 'asc' },
      take: NOTICES_CHECKED_MAX,
    });
    const ids: number[] = [];
    for (let i = 0; i < notices.length; i += NOTICES_CHECKED_AT_ONCE) {
      await Promise.all(
        notices.slice(i, i + NOTICES_CHECKED_AT_ONCE).map(async (notice) => {
          try {
            const entries = this.moduleRef!.get(AutoEntryService, { strict: false });
            if (!(await entries.noticeCanPost(notice))) ids.push(notice.id);
          } catch (error) {
            this.logger.warn(
              `Accounting notice #${notice.id} could not be checked, it still counts: ${(error as Error).message}`,
            );
          }
        }),
      );
    }
    return ids;
  }

  /** Tiendas con meses anteriores abiertos, para no buscarlas una por una. */
  private async storesWithOpenPeriods(
    where: object,
    client: any,
  ): Promise<string[]> {
    const rows: Array<{
      accounting_entity: { store: { name: string } | null } | null;
    }> = await client.fiscal_periods.findMany({
      where,
      distinct: ['accounting_entity_id'],
      select: { accounting_entity: { select: { store: { select: { name: true } } } } },
      orderBy: { accounting_entity_id: 'asc' },
    });
    return rows.flatMap((row) => row.accounting_entity?.store?.name ?? []);
  }

  /** Para nombrar las tiendas: la persona sabe a cuál entrar. */
  private async storesWithPendingEntries(
    organization_id: number,
    where: object,
    client: any,
  ): Promise<string[]> {
    const rows: Array<{ store_id: number | null }> =
      await client.accounting_entry_failures.findMany({
        where: { ...where, store_id: { not: null } },
        distinct: ['store_id'],
        select: { store_id: true },
      });
    if (rows.length === 0) return [];
    const stores: Array<{ name: string }> = await client.stores.findMany({
      where: { organization_id, id: { in: rows.map((r) => r.store_id) } },
      select: { name: true },
      orderBy: { id: 'asc' },
    });
    return stores.map((s) => s.name);
  }

  private async collectDownBlockers(
    organization_id: number,
    client: any,
    preview: FiscalScopeMigrationPreview,
  ) {
    const pendingInvoices = await client.invoices.count({
      where: {
        organization_id,
        send_status: { in: ['pending', 'sending', 'sent_error'] },
      },
    });
    if (pendingInvoices > 0) {
      preview.blockers.push({
        code: FiscalScopeBlockerCodes.PENDING_INVOICES,
        message: `${pendingInvoices} facturas tienen envío DIAN pendiente o fallido.`,
        details: { count: pendingInvoices, remediation_link: '/admin/invoicing' },
      });
    }

    const pendingDianResponses = await client.invoices.count({
      where: {
        organization_id,
        send_status: 'sent_ok',
        accepted_at: null,
      },
    });
    if (pendingDianResponses > 0) {
      preview.blockers.push({
        code: FiscalScopeBlockerCodes.PENDING_DIAN_RESPONSE,
        message: `${pendingDianResponses} facturas enviadas no tienen aceptación DIAN registrada.`,
        details: {
          count: pendingDianResponses,
          remediation_link: '/admin/invoicing',
        },
      });
    }

    const openPeriods = await client.fiscal_periods.count({
      where: {
        organization_id,
        status: { in: ['open', 'closing'] },
        accounting_entity: { store_id: null },
      },
    });
    if (openPeriods > 0) {
      preview.blockers.push({
        code: FiscalScopeBlockerCodes.OPEN_PERIODS,
        message: `${openPeriods} periodos fiscales consolidados están abiertos o en cierre.`,
        details: {
          count: openPeriods,
          remediation_link: '/admin/accounting/fiscal-periods',
        },
      });
    }

    const activeStores = await client.stores.findMany({
      where: { organization_id, is_active: true },
      select: { id: true, name: true, tax_id: true },
    });

    if (activeStores.length === 0) {
      preview.blockers.push({
        code: FiscalScopeBlockerCodes.NO_ACTIVE_STORES,
        message: 'No hay tiendas activas para separar fiscalmente.',
      });
      return;
    }

    const configs = await client.dian_configurations.findMany({
      where: {
        organization_id,
        configuration_type: 'invoicing',
        store_id: { in: activeStores.map((s: any) => s.id) },
      },
      select: { store_id: true },
    });
    const configStoreIds = new Set(configs.map((c: any) => c.store_id));
    const missingDianStores = activeStores.filter(
      (store: any) => !configStoreIds.has(store.id),
    );
    if (missingDianStores.length > 0) {
      preview.blockers.push({
        code: FiscalScopeBlockerCodes.MISSING_DIAN_CONFIG,
        message: `${missingDianStores.length} tiendas activas no tienen configuración DIAN de facturación.`,
        details: {
          count: missingDianStores.length,
          store_ids: missingDianStores.map((s: any) => s.id),
          remediation_link: '/admin/invoicing/dian-config',
        },
      });
    }

    const missingTaxStores = activeStores.filter(
      (store: any) => !String(store.tax_id ?? '').trim(),
    );
    if (missingTaxStores.length > 0) {
      preview.blockers.push({
        code: FiscalScopeBlockerCodes.MISSING_TAX_ID,
        message: `${missingTaxStores.length} tiendas activas no tienen su propio NIT.`,
        details: {
          count: missingTaxStores.length,
          store_ids: missingTaxStores.map((s: any) => s.id),
          remediation_link: '/admin/stores',
        },
      });
    }

    const openConsolidations = await client.consolidation_sessions.count({
      where: {
        organization_id,
        status: { in: ['draft', 'in_progress'] },
      },
    });
    // QUI-1400: the balance of a stock transfer belongs to no consolidation
    // session, so nothing there can close it; it is a normal debt between two
    // stores with separate books and does not stop the change.
    const openIntercompany = await client.intercompany_transactions.count({
      where: {
        organization_id,
        origin: { not: 'stock_transfer' },
        OR: [{ status: 'open' }, { eliminated: false }],
      },
    });
    if (openConsolidations > 0 || openIntercompany > 0) {
      preview.blockers.push({
        code: FiscalScopeBlockerCodes.OPEN_INTERCOMPANY,
        message:
          'Hay cuentas abiertas entre tus tiendas o una consolidación sin terminar. Ciérralas antes de cambiar de modo.',
        details: {
          open_consolidation_sessions: openConsolidations,
          open_intercompany_transactions: openIntercompany,
          remediation_link: '/admin/accounting/consolidation',
        },
      });
    }

    await this.collectPendingPayrollBlockers(organization_id, client, preview);
    await this.collectPendingWithholdingBlockers(organization_id, client, preview);

    await this.collectDownPeriodAndResolutionBlockers(
      organization_id,
      client,
      preview,
    );
  }

  /** F8 · Bloqueos de DT-79 de organización a tienda. */
  private async collectDownPeriodAndResolutionBlockers(
    organization_id: number,
    client: any,
    preview: FiscalScopeMigrationPreview,
  ) {
    await this.collectPeriodStartBlockers(organization_id, client, preview);

    // F8 · DT-79: de organización a tienda se bloquea mientras haya
    // resoluciones asignadas a establecimientos con numeración usada.
    // «Numeración usada» = el cursor alcanzó el piso del rango (misma regla
    // que `RES_005`); Prisma no compara dos columnas, por eso se filtra aquí.
    const assigned: Array<{
      prefix: string | null;
      current_number: number;
      range_from: number;
    }> = await client.invoice_resolutions.findMany({
      where: {
        organization_id,
        archived_at: null,
        establishments: { some: {} },
      },
      select: { prefix: true, current_number: true, range_from: true },
    });
    const assignedInUse = assigned.filter(
      (r) => r.current_number >= r.range_from,
    );
    if (assignedInUse.length > 0) {
      preview.blockers.push({
        code: FiscalScopeBlockerCodes.ASSIGNED_RESOLUTIONS_IN_USE,
        message: `Tienes ${assignedInUse.length} resoluciones asignadas a establecimientos con numeración usada; archívalas o solicita nuevas resoluciones para cada tienda antes de cambiar de modo`,
        details: {
          count: assignedInUse.length,
          prefixes: assignedInUse.map((r) => r.prefix ?? ''),
          remediation_link: '/admin/invoicing/resolutions',
        },
      });
    }
  }

  private async applyDownMutations(organization_id: number, tx: any) {
    const stores = await tx.stores.findMany({
      where: { organization_id, is_active: true },
      select: { id: true, name: true, legal_name: true, tax_id: true },
    });
    const storeIds = stores.map((store: any) => store.id);

    if (storeIds.length === 0) return;

    const existingEntities = await tx.accounting_entities.findMany({
      where: {
        organization_id,
        scope: 'STORE',
        fiscal_scope: 'STORE',
        store_id: { in: storeIds },
        is_active: true,
      },
      select: { id: true, store_id: true },
    });
    const entityStoreIds = new Set(
      existingEntities.map((entity: any) => entity.store_id),
    );
    const missingStores = stores.filter(
      (store: any) => !entityStoreIds.has(store.id),
    );

    if (missingStores.length > 0) {
      await tx.accounting_entities.createMany({
        data: missingStores.map((store: any) => ({
          organization_id,
          store_id: store.id,
          scope: 'STORE',
          fiscal_scope: 'STORE',
          name: store.name,
          legal_name: store.legal_name || store.name,
          tax_id: store.tax_id || null,
        })),
        skipDuplicates: true,
      });
    }

    // Los buzones de facturas de proveedores vuelven con su tienda.
    const entities = await tx.accounting_entities.findMany({
      where: {
        organization_id,
        scope: 'STORE',
        fiscal_scope: 'STORE',
        store_id: { in: storeIds },
        is_active: true,
      },
      select: { id: true, store_id: true },
    });
    for (const entity of entities) {
      await moveSupplierReception(tx, organization_id, entity.id, entity.store_id);
    }
  }

  private async collectPendingPayrollBlockers(
    organization_id: number,
    client: any,
    preview: FiscalScopeMigrationPreview,
  ) {
    const pendingPayrollRuns = await client.payroll_runs.count({
      where: {
        organization_id,
        status: { notIn: ['paid', 'cancelled'] },
      },
    });
    if (pendingPayrollRuns > 0) {
      preview.blockers.push({
        code: FiscalScopeBlockerCodes.PENDING_PAYROLL_RUNS,
        message: `Hay ${pendingPayrollRuns} nóminas sin cerrar o sin pagar. Termínalas o anúlalas antes de cambiar de modo.`,
        details: {
          count: pendingPayrollRuns,
          remediation_link: '/admin/payroll/nominas',
        },
      });
    }

    const pendingPayrollSettlements = await client.payroll_settlements.count({
      where: {
        organization_id,
        status: { notIn: ['paid', 'cancelled'] },
      },
    });
    if (pendingPayrollSettlements > 0) {
      preview.blockers.push({
        code: FiscalScopeBlockerCodes.PENDING_PAYROLL_SETTLEMENTS,
        message: `Hay ${pendingPayrollSettlements} liquidaciones de empleados sin cerrar o sin pagar. Termínalas o anúlalas antes de cambiar de modo.`,
        details: {
          count: pendingPayrollSettlements,
          remediation_link: '/admin/payroll',
        },
      });
    }
  }

  /**
   * Las retenciones de nómina no cuentan: nunca llevan factura y su asiento es el
   * de la nómina, que ya bloquea si está sin pagar o si su asiento quedó pendiente.
   * `IS DISTINCT FROM`: una fila sin tipo de tercero sigue contando.
   */
  private async collectPendingWithholdingBlockers(
    organization_id: number,
    client: any,
    preview: FiscalScopeMigrationPreview,
  ) {
    const rows = await client.$queryRawUnsafe(
      `
        SELECT COUNT(*)::int AS count
        FROM withholding_calculations wc
        WHERE wc.organization_id = $1
          AND wc.counterparty_type IS DISTINCT FROM 'employee'
          AND (
            wc.accounting_entity_id IS NULL
            OR wc.invoice_id IS NULL
            OR NOT EXISTS (
              SELECT 1
              FROM accounting_entries ae
              WHERE ae.organization_id = wc.organization_id
                AND ae.source_type = 'withholding.applied'
                AND ae.source_id = wc.invoice_id
            )
          )
      `,
      organization_id,
    );
    const pendingWithholdings = Number(rows?.[0]?.count ?? 0);

    if (pendingWithholdings > 0) {
      preview.blockers.push({
        code: FiscalScopeBlockerCodes.PENDING_WITHHOLDINGS,
        message: `Hay ${pendingWithholdings} retenciones sin registrar en la contabilidad. ${preview.direction === 'UP' ? 'Mientras sigan así no se puede cambiar de modo, ni hoy ni dejándolo programado.' : 'Regístralas antes de cambiar de modo.'}`,
        details: {
          count: pendingWithholdings,
          remediation_link: '/admin/accounting/withholding-tax',
        },
      });
    }
  }

  private assertScopeValue(scope: OrganizationFiscalScope) {
    if (scope !== 'STORE' && scope !== 'ORGANIZATION') {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_SCOPE_INVALID_VALUE,
        `fiscal_scope must be 'STORE' or 'ORGANIZATION' (received: ${scope})`,
      );
    }
  }
}

/**
 * Primer instante del mes en curso en Colombia (UTC-5, sin horario de
 * verano), expresado en UTC.
 */
export function startOfCurrentMonthBogota(now: Date): Date {
  const BOGOTA_OFFSET_MS = 5 * 60 * 60 * 1000;
  const local = new Date(now.getTime() - BOGOTA_OFFSET_MS);
  return new Date(
    Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1) + BOGOTA_OFFSET_MS,
  );
}

/** El día 1 de ese mes como fecha sin hora: medianoche UTC. */
function startOfCurrentMonthDate(month_start: Date): Date {
  return new Date(`${month_start.toISOString().slice(0, 10)}T00:00:00.000Z`);
}

/** Primer día del mes siguiente en Colombia, `AAAA-MM-DD`. */
export function startOfNextMonthBogota(now: Date): string {
  const current = startOfCurrentMonthBogota(now);
  return new Date(
    Date.UTC(current.getUTCFullYear(), current.getUTCMonth() + 1, 1),
  )
    .toISOString()
    .slice(0, 10);
}
