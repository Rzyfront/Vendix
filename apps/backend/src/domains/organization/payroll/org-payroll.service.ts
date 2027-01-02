import { Prisma } from '@prisma/client';
import { ForbiddenException, Injectable } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { importUndoneEmployeeIds } from '@common/utils/import-undone-employees.util';
import { FiscalProcessReadinessService } from '@common/services/fiscal-process-readiness.service';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { OrganizationPrismaService } from '../../../prisma/services/organization-prisma.service';
import { EmployeesService } from '../../store/payroll/employees/employees.service';
import { PayrollRunsService } from '../../store/payroll/payroll-runs/payroll-runs.service';
import {
  PAYROLL_REGULARIZABLE_STATUSES,
  PayrollFlowService,
  WITHHOLDING_CONCEPTS_PLACE_ES,
} from '../../store/payroll/payroll-runs/payroll-flow.service';
import { NoveltiesService } from '../../store/payroll/novelties/novelties.service';
import { SettlementsService } from '../../store/payroll/settlements/settlements.service';
import { livePayrollAccrualWhere } from '../../store/accounting/auto-entries/payroll-accrual.util';
import { SettlementFlowService } from '../../store/payroll/settlements/settlement-flow.service';
import { PlanEmissionGateService } from '../../store/subscriptions/services/plan-emission-gate.service';
import { OrgAccountingScopeService } from '../accounting/org-accounting-scope.service';
import { OrgStoreOperationsGate } from '../accounting/org-store-operations.gate';
import { CreatePayrollRunDto } from '../../store/payroll/payroll-runs/dto/create-payroll-run.dto';
import { CreateNoveltyDto } from '../../store/payroll/novelties/dto/create-novelty.dto';
import { UpdateNoveltyDto } from '../../store/payroll/novelties/dto/update-novelty.dto';
import { CreateSettlementDto } from '../../store/payroll/settlements/dto/create-settlement.dto';
import { ApproveSettlementDto } from '../../store/payroll/settlements/dto/approve-settlement.dto';
import {
  CreateOrgEmployeeDto,
  QueryOrgEmployeeDto,
  QueryOrgNoveltyDto,
  QueryOrgPayrollRunDto,
  QueryOrgSettlementDto,
  UpdateOrgEmployeeDto,
} from './dto/org-payroll.dto';

const MONTHS_ES = [
  'enero',
  'febrero',
  'marzo',
  'abril',
  'mayo',
  'junio',
  'julio',
  'agosto',
  'septiembre',
  'octubre',
  'noviembre',
  'diciembre',
];

/** QUI-1417: where the organization panel keeps its withholding concepts. */
const ORG_WITHHOLDING_CONCEPTS_PLACE_ES =
  'Contabilidad → Retenciones y declaraciones → Retención en la fuente';

export const UNASSIGNED_STORE_LABEL = 'Sin establecimiento';

/**
 * Advisory-lock namespace that serializes the creation of the organization's
 * payroll run of a period (F7-R12): `pg_advisory_xact_lock(KEY, organization_id)`.
 * Distinct from the accrual lock (471207) of the auto entries.
 */
export const PAYROLL_ORG_RUN_CREATE_LOCK_KEY = 471208;

/**
 * QUI-1144: most runs judged by «Retención por regularizar» of the
 * organization. Only runs approved before the (past) cutoff qualify, and they
 * are read first, so the bound never hides one in practice.
 */
export const WITHHOLDINGS_PENDING_SCAN_LIMIT = 500;

/** `2026-12-01` + `2026-12-31` -> `diciembre de 2026` (a readable period, never ids). */
export function formatPayrollPeriod(period_start: string, period_end: string): string {
  const start = new Date(period_start);
  const end = new Date(period_end);
  const sy = start.getUTCFullYear();
  const sm = start.getUTCMonth();
  const sd = start.getUTCDate();
  const ey = end.getUTCFullYear();
  const em = end.getUTCMonth();
  const ed = end.getUTCDate();
  if (sy === ey && sm === em) {
    const last_day = new Date(Date.UTC(sy, sm + 1, 0)).getUTCDate();
    if (sd === 1 && ed === last_day) return `${MONTHS_ES[sm]} de ${sy}`;
    return `${sd} al ${ed} de ${MONTHS_ES[sm]} de ${sy}`;
  }
  return `${sd} de ${MONTHS_ES[sm]} de ${sy} al ${ed} de ${MONTHS_ES[em]} de ${ey}`;
}

export interface BreakdownTotals {
  employee_count: number;
  total_earnings: number;
  total_deductions: number;
  total_employer_costs: number;
  total_net_pay: number;
}

const emptyTotals = (): BreakdownTotals => ({
  employee_count: 0,
  total_earnings: 0,
  total_deductions: 0,
  total_employer_costs: 0,
  total_net_pay: 0,
});

const ITEM_EMPLOYEE_SELECT = {
  select: {
    id: true,
    first_name: true,
    last_name: true,
    employee_stores: {
      where: { status: 'active' as const },
      select: {
        store_id: true,
        is_primary: true,
        status: true,
        store: { select: { id: true, name: true } },
      },
    },
  },
};

export type ItemEmployee = {
  id: number;
  first_name: string;
  last_name: string;
  employee_stores?: Array<{
    store_id: number;
    is_primary: boolean;
    store?: { id: number; name: string } | null;
  }>;
};

const fullName = (e: { first_name: string; last_name: string }) =>
  `${e.first_name} ${e.last_name}`.trim();

const primaryStoreOf = (employee: ItemEmployee) =>
  employee.employee_stores?.find((s) => s.is_primary) ?? null;

/**
 * F7b · T7.3 (F7-R1, F7-R12..R15): payroll operated from the organization.
 *
 * Pattern (F7-R1): validate that the store / run / employee belongs to the
 * organization of the token (scoped `OrganizationPrismaService`, or the global
 * client with an explicit `organization_id`), answer 404 otherwise, and run the
 * EXISTING store service in a child context. No calculation is duplicated.
 *
 * Contexts: a run of a store runs in the immutable child context of that store;
 * a run of the organization (`payroll_runs.store_id = null`, fiscal scope
 * ORGANIZATION) runs in an organization context WITHOUT a store, which the
 * store services already treat as the whole fiscal entity (the visibility
 * helpers do not filter an ORG_ADMIN request).
 */
@Injectable()
export class OrgPayrollService {
  constructor(
    private readonly orgPrisma: OrganizationPrismaService,
    private readonly globalPrisma: GlobalPrismaService,
    private readonly fiscalScope: FiscalScopeService,
    private readonly employees: EmployeesService,
    private readonly runs: PayrollRunsService,
    private readonly flow: PayrollFlowService,
    private readonly novelties: NoveltiesService,
    private readonly settlements: SettlementsService,
    private readonly settlementFlow: SettlementFlowService,
    private readonly planGate: PlanEmissionGateService,
    private readonly readiness: FiscalProcessReadinessService,
    private readonly storeGate: OrgStoreOperationsGate,
  ) {}

  // ─── tenant helpers ──────────────────────────────────────────────

  private requireOrgId(): number {
    const organization_id = RequestContextService.getOrganizationId();
    if (!organization_id) {
      throw new ForbiddenException('Organization context required');
    }
    return organization_id;
  }

  /** The store must belong to the organization of the token: 404 otherwise. */
  private async assertStore(store_id: number) {
    const organization_id = this.requireOrgId();
    const store = await this.globalPrisma.stores.findFirst({
      where: { id: store_id, organization_id },
      select: { id: true, name: true },
    });
    if (!store) {
      throw new VendixHttpException(
        ErrorCodes.STORE_FIND_001,
        'No encontramos ese establecimiento.',
      );
    }
    return store;
  }

  private inStoreContext<T>(store_id: number, callback: () => Promise<T>) {
    return OrgAccountingScopeService.runInChildStoreContext(store_id, callback);
  }

  /** Organization context with NO store (the whole fiscal entity). */
  private inOrganizationContext<T>(callback: () => Promise<T>): Promise<T> {
    const ctx = RequestContextService.asyncLocalStorage.getStore();
    if (!ctx) throw new ForbiddenException('Request context not available');
    return RequestContextService.runIsolated(
      {
        ...ctx,
        roles: ctx.roles ? [...ctx.roles] : ctx.roles,
        permissions: ctx.permissions ? [...ctx.permissions] : ctx.permissions,
        store_id: undefined,
      },
      callback,
    );
  }

  private inContextOf<T>(store_id: number | null | undefined, callback: () => Promise<T>) {
    return store_id != null
      ? this.inStoreContext(store_id, callback)
      : this.inOrganizationContext(callback);
  }

  /**
   * B2 · P1-1: every WRITE on a store made from the organization passes the
   * store's subscription gate first (`StoreOperationsGuard` only covers
   * `/api/store/`), with the same codes and message the store panel answers.
   * A write without a store (run, novelty or settlement of the organization)
   * has no store subscription to judge: it is not gated here (open question
   * in the PR); the DIAN transmission judges each primary store itself.
   */
  private async writeInContextOf<T>(
    store_id: number | null | undefined,
    callback: () => Promise<T>,
  ): Promise<T> {
    if (store_id != null) await this.storeGate.assertStoreOperable(store_id);
    return this.inContextOf(store_id, callback);
  }

  /** Pins a run id to the organization of the token (404 otherwise). */
  async getRunHeader(id: number) {
    return this.assertRun(id);
  }

  private async assertRun(id: number) {
    const organization_id = this.requireOrgId();
    const run = await this.orgPrisma.payroll_runs.findFirst({
      where: { id, organization_id },
      select: {
        id: true,
        organization_id: true,
        store_id: true,
        status: true,
        send_status: true,
        accounting_entity_id: true,
      },
    });
    if (!run) throw new VendixHttpException(ErrorCodes.PAYROLL_FIND_002);
    return run;
  }

  private async assertEmployee(id: number) {
    const organization_id = this.requireOrgId();
    const employee = await this.orgPrisma.employees.findFirst({
      where: { id, organization_id },
      include: {
        employee_stores: {
          where: { status: 'active' as const },
          select: {
            store_id: true,
            is_primary: true,
            status: true,
            store: { select: { id: true, name: true } },
          },
        },
      },
    });
    if (!employee) throw new VendixHttpException(ErrorCodes.PAYROLL_FIND_001);
    return employee as unknown as ItemEmployee & Record<string, unknown>;
  }

  /** Same 422 the store answers through `ProcessReadinessGuard` (R10 · DT-38). */
  private async assertProcessReady(run: { store_id: number | null }) {
    const result = await this.readiness.isProcessReady('payroll_settlement', {
      organization_id: this.requireOrgId(),
      store_id: run.store_id ?? null,
    });
    if (result.ready) return;
    const list = result.missing.map((m) => m.message).join(' ');
    throw new VendixHttpException(
      ErrorCodes.FISCAL_PROCESS_NOT_READY,
      `Para ${result.action_label} te falta: ${list}`,
      { missing: result.missing },
    );
  }

  // ─── employees ───────────────────────────────────────────────────

  private withPrimaryStore<T extends ItemEmployee>(employee: T) {
    const primary = primaryStoreOf(employee);
    return {
      ...employee,
      primary_store: primary?.store
        ? { id: primary.store.id, name: primary.store.name }
        : null,
      store_name: primary?.store?.name ?? null,
    };
  }

  async listEmployees(query: QueryOrgEmployeeDto) {
    const organization_id = this.requireOrgId();
    const {
      page = 1,
      limit = 10,
      search,
      sort_by = 'created_at',
      sort_order = 'desc',
      status,
      department,
      store_id,
    } = query;
    if (store_id) await this.assertStore(store_id);
    // Quien salió al deshacer su importación no está en ninguna tienda ni en la nómina: tampoco en esta lista.
    const undone = await importUndoneEmployeeIds(this.globalPrisma, organization_id);
    const where = {
      organization_id,
      ...(undone.length && { id: { notIn: undone } }),
      ...(store_id && {
        employee_stores: { some: { store_id, status: 'active' as const } },
      }),
      ...(search && {
        OR: [
          { first_name: { contains: search, mode: 'insensitive' as const } },
          { last_name: { contains: search, mode: 'insensitive' as const } },
          { employee_code: { contains: search, mode: 'insensitive' as const } },
          { document_number: { contains: search, mode: 'insensitive' as const } },
        ],
      }),
      ...(status && { status: status as any }),
      ...(department && {
        department: { contains: department, mode: 'insensitive' as const },
      }),
    };
    const [rows, total] = await Promise.all([
      this.orgPrisma.employees.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: { [sort_by]: sort_order },
        include: {
          employee_stores: {
            where: { status: 'active' as const },
            select: {
              id: true,
              store_id: true,
              is_primary: true,
              status: true,
              store: { select: { id: true, name: true } },
            },
          },
          user: { select: { id: true, first_name: true, last_name: true, email: true } },
        },
      }),
      this.orgPrisma.employees.count({ where }),
    ]);
    return {
      data: (rows as unknown as ItemEmployee[]).map((e) => this.withPrimaryStore(e)),
      meta: { total, page, limit, total_pages: Math.ceil(total / limit) },
    };
  }

  async getEmployee(id: number) {
    return this.withPrimaryStore(await this.assertEmployee(id));
  }

  async createEmployee(dto: CreateOrgEmployeeDto) {
    const { primary_store_id, ...employee_dto } = dto;
    const store = await this.assertStore(primary_store_id);
    return this.writeInContextOf(store.id, () => this.employees.create(employee_dto));
  }

  async updateEmployee(id: number, dto: UpdateOrgEmployeeDto) {
    const employee = await this.assertEmployee(id);
    const { primary_store_id, ...employee_dto } = dto;
    const store = primary_store_id ? await this.assertStore(primary_store_id) : null;
    // B2: the employee's current primary store and the store it moves to.
    const current = primaryStoreOf(employee)?.store_id;
    if (current != null) await this.storeGate.assertStoreOperable(current);
    if (store && store.id !== current) await this.storeGate.assertStoreOperable(store.id);
    if (Object.keys(employee_dto).length > 0) {
      await this.inOrganizationContext(() => this.employees.update(id, employee_dto));
    }
    if (store) {
      await this.assignPrimaryStore(id, store.id);
    }
    return this.getEmployee(id);
  }

  async terminateEmployee(id: number) {
    const employee = await this.assertEmployee(id);
    const current = primaryStoreOf(employee)?.store_id;
    if (current != null) await this.storeGate.assertStoreOperable(current);
    return this.inOrganizationContext(() => this.employees.terminate(id));
  }

  // ─── runs ────────────────────────────────────────────────────────

  async listRuns(query: QueryOrgPayrollRunDto) {
    const organization_id = this.requireOrgId();
    const {
      page = 1,
      limit = 10,
      search,
      sort_by = 'created_at',
      sort_order = 'desc',
      status,
      frequency,
      date_from,
      date_to,
      store_id,
    } = query;
    if (store_id) await this.assertStore(store_id);
    const where = {
      organization_id,
      ...(store_id && { store_id }),
      ...(search && {
        payroll_number: { contains: search, mode: 'insensitive' as const },
      }),
      ...(status && { status: status as any }),
      ...(frequency && { frequency: frequency as any }),
      ...((date_from || date_to) && {
        period_start: {
          ...(date_from && { gte: new Date(date_from) }),
          ...(date_to && { lte: new Date(date_to) }),
        },
      }),
    };
    const [data, total] = await Promise.all([
      this.orgPrisma.payroll_runs.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: { [sort_by]: sort_order },
        include: { store: { select: { id: true, name: true } } },
      }),
      this.orgPrisma.payroll_runs.count({ where }),
    ]);
    return {
      data: await this.withCanTransmit(data),
      meta: { total, page, limit, total_pages: Math.ceil(total / limit) },
    };
  }

  /**
   * QUI-1417: `can_transmit` of each listed run, by the same rule as its
   * detail, so «Transmitir a la DIAN» is only offered when it can work. Read
   * once per store and fiscal entity.
   */
  private async withCanTransmit<
    T extends {
      organization_id: number | null;
      store_id: number | null;
      accounting_entity_id: number | null;
    },
  >(runs: T[]): Promise<Array<T & { can_transmit: boolean }>> {
    const verdicts = new Map<string, Promise<boolean>>();
    return Promise.all(
      runs.map(async (run) => {
        const key = `${run.store_id}:${run.accounting_entity_id}`;
        let verdict = verdicts.get(key);
        if (!verdict) {
          verdict = this.inContextOf(run.store_id, () => this.flow.canTransmitPayroll(run));
          verdicts.set(key, verdict);
        }
        return { ...run, can_transmit: await verdict };
      }),
    );
  }

  async getRun(id: number) {
    const run = await this.assertRun(id);
    return this.inContextOf(run.store_id, async () => {
      const full = await this.runs.findOne(id);
      const detail = await this.flow.withTransmission(full);
      return { ...detail, store_breakdown: await this.storeBreakdown(id) };
    });
  }

  /**
   * F7-R12: in ORGANIZATION mode the run is the organization's (`store_id`
   * null), one per period and entity. In STORE mode the run is the chosen
   * store's, exactly as in the store panel. Runs created before this rule are
   * left untouched (P-F7.2 = A): only a NEW run is checked.
   */
  async createRun(dto: CreatePayrollRunDto) {
    const organization_id = this.requireOrgId();
    const scope = await this.fiscalScope.getFiscalScope(organization_id);
    const { store_id, ...run_dto } = dto;

    if (scope === 'ORGANIZATION') {
      return this.createOrganizationRun(organization_id, run_dto as CreatePayrollRunDto);
    }

    if (!store_id) {
      throw new VendixHttpException(
        ErrorCodes.PAYROLL_VALIDATE_001,
        'Elige el establecimiento de la nómina.',
      );
    }
    const store = await this.assertStore(store_id);
    return this.writeInContextOf(store.id, () => this.runs.create({ ...run_dto, store_id: store.id }));
  }

  /**
   * P2-1: «one run of the organization per period» is atomic. The check and
   * the insert run while this transaction holds
   * `pg_advisory_xact_lock(KEY, organization_id)`: a second click waits for the
   * first to commit and then sees its run (409). The insert goes through the
   * store service on its own connection and completes BEFORE this transaction
   * commits, so the lock covers it. No unique index: runs created before this
   * rule may already repeat a period (P-F7.2 = A) and must stay untouched.
   */
  private createOrganizationRun(organization_id: number, run_dto: CreatePayrollRunDto) {
    return this.globalPrisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${PAYROLL_ORG_RUN_CREATE_LOCK_KEY}::integer, ${organization_id}::integer)`;
        const existing = await tx.payroll_runs.findFirst({
          where: {
            organization_id,
            store_id: null,
            period_start: new Date(run_dto.period_start),
            period_end: new Date(run_dto.period_end),
            status: { not: 'cancelled' as const },
          },
          select: { id: true },
        });
        if (existing) {
          throw new VendixHttpException(
            ErrorCodes.PAYROLL_ORG_PERIOD_DUP_001,
            `Ya existe la nómina de ${formatPayrollPeriod(run_dto.period_start, run_dto.period_end)} de la organización.`,
          );
        }
        return this.inOrganizationContext(() => this.runs.create(run_dto));
      },
      { timeout: 30000 },
    );
  }

  async deleteRun(id: number) {
    const run = await this.assertRun(id);
    return this.writeInContextOf(run.store_id, () => this.runs.remove(id));
  }

  async calculate(id: number) {
    const run = await this.assertRun(id);
    await this.assertProcessReady(run);
    const result = await this.writeInContextOf(run.store_id, () => this.flow.calculate(id));
    return { ...(result as object), store_breakdown: await this.storeBreakdown(id) };
  }

  /**
   * QUI-1417: the payroll notices name the store's screen. Here the concepts
   * are in another tab, which shows one establishment at a time: a store's run
   * needs the concept of that store.
   */
  private withOrgNotices<T extends object>(run: { store_id: number | null }, result: T): T {
    const warnings = (result as { accounting_warnings?: string[] }).accounting_warnings;
    if (!warnings?.length) return result;
    return {
      ...result,
      accounting_warnings: warnings.map((warning) => this.withOrgPlace(run, warning)),
    };
  }

  private withOrgPlace(run: { store_id: number | null }, text: string): string {
    const place =
      run.store_id != null
        ? `${ORG_WITHHOLDING_CONCEPTS_PLACE_ES} (elige la tienda de esta nómina en «Establecimiento»)`
        : ORG_WITHHOLDING_CONCEPTS_PLACE_ES;
    return text.split(WITHHOLDING_CONCEPTS_PLACE_ES).join(place);
  }

  async approve(id: number) {
    const run = await this.assertRun(id);
    await this.assertProcessReady(run);
    return this.withOrgNotices(
      run,
      await this.writeInContextOf(run.store_id, () => this.flow.approve(id)),
    );
  }

  async revertApproval(id: number, reason?: string) {
    const run = await this.assertRun(id);
    return this.writeInContextOf(run.store_id, () => this.flow.revertApproval(id, reason));
  }

  /** «Marcar pagada»: never asks for the plan (R10). */
  async markPaid(id: number) {
    const run = await this.assertRun(id);
    return this.withOrgNotices(
      run,
      await this.writeInContextOf(run.store_id, () => this.flow.pay(id)),
    );
  }

  async cancel(id: number) {
    const run = await this.assertRun(id);
    return this.writeInContextOf(run.store_id, () => this.flow.cancel(id));
  }

  /**
   * QUI-1144: «Regularizar retención» from the organization, with the same
   * result as from the store (QUI-1125 · DT-88). It runs the store flow inside
   * the context of the run's store (or of the organization when the run has
   * no store), after the store's subscription gate, like «Marcar pagada».
   */
  async regularizeWithholdings(id: number, note?: string) {
    const run = await this.assertRun(id);
    try {
      return await this.writeInContextOf(run.store_id, () =>
        this.flow.regularizeWithholdings(id, note),
      );
    } catch (error) {
      // QUI-1417: here the missing concept is an error, not a notice.
      if (
        error instanceof VendixHttpException &&
        error.errorCode === ErrorCodes.WHT_CONCEPT_NOT_FOUND.code
      ) {
        throw new VendixHttpException(
          ErrorCodes.WHT_CONCEPT_NOT_FOUND,
          this.withOrgPlace(run, error.message),
        );
      }
      throw error;
    }
  }

  /**
   * QUI-1144: runs of every store of the organization (and of the
   * organization itself) whose labor withholding must be regularized: approved
   * before the withholding tracking cutoff and never booked. Each candidate is
   * judged by the same rule the store applies; the run items are only read to
   * judge it and never returned. Oldest approvals first (the cutoff is in the
   * past, so the affected runs come first), at most
   * {@link WITHHOLDINGS_PENDING_SCAN_LIMIT} candidates.
   */
  async listWithholdingsPending(query: { store_id?: number } = {}) {
    const organization_id = this.requireOrgId();
    if (query.store_id) await this.assertStore(query.store_id);
    const candidates = await this.orgPrisma.payroll_runs.findMany({
      where: {
        organization_id,
        ...(query.store_id && { store_id: query.store_id }),
        status: { in: PAYROLL_REGULARIZABLE_STATUSES },
        dian_status: { not: 'accepted' as const },
      },
      orderBy: [{ approved_at: 'asc' }, { id: 'asc' }],
      take: WITHHOLDINGS_PENDING_SCAN_LIMIT,
      select: {
        id: true,
        payroll_number: true,
        status: true,
        frequency: true,
        period_start: true,
        period_end: true,
        approved_at: true,
        dian_status: true,
        store_id: true,
        total_net_pay: true,
        applied_rules: true,
        store: { select: { id: true, name: true } },
        payroll_items: { select: { deductions: true } },
      },
    });

    type PendingRun = Omit<(typeof candidates)[number], 'payroll_items' | 'applied_rules'> & {
      total_retention: number;
      withholdings_regularization_required: boolean;
      withholdings_cutoff_unverifiable: boolean;
    };
    const pending: PendingRun[] = [];
    for (const candidate of candidates) {
      const state = await this.flow.getWithholdingsRegularizationState(candidate);
      if (state === 'not_needed') continue;
      const { payroll_items, applied_rules: _rules, ...run } = candidate;
      const items = (payroll_items ?? []) as Array<{ deductions?: unknown }>;
      const total_retention = items.reduce(
        (sum, item) =>
          sum + Number((item.deductions as { retention?: unknown } | null)?.retention || 0),
        0,
      );
      pending.push({
        ...run,
        total_retention,
        withholdings_regularization_required: state === 'required',
        withholdings_cutoff_unverifiable: state === 'cutoff_unverifiable',
      });
    }
    return pending;
  }

  async getDianStatus(id: number) {
    const run = await this.assertRun(id);
    return this.withOrgNotices(
      run,
      await this.inContextOf(run.store_id, () => this.flow.getDianStatus(id)),
    );
  }

  /**
   * F7-R15: each employee's document is judged with the plan (and the
   * subscription) of their PRIMARY store, never with the organization's «any
   * store has emission» rule. Conservative behavior while P-F7.1 stays open:
   * if one employee cannot be transmitted (store without electronic payroll or
   * blocked, or no primary store), nothing is sent and the answer names the
   * stores to fix. A run of one store is judged by that store alone.
   */
  async sendToDian(id: number) {
    const run = await this.assertRun(id);
    if (run.store_id != null) {
      await this.storeGate.assertStoreOperable(run.store_id);
      return this.withOrgNotices(
        run,
        await this.inStoreContext(run.store_id, () => this.flow.sendToDian(id)),
      );
    }
    const organization_id = this.requireOrgId();
    const items = (await this.orgPrisma.payroll_items.findMany({
      where: { payroll_run_id: id },
      select: {
        employee_id: true,
        dian_status: true,
        employee: ITEM_EMPLOYEE_SELECT,
      },
    })) as unknown as Array<{
      employee_id: number;
      dian_status: string;
      employee: ItemEmployee;
    }>;

    const verdict_by_store = new Map<number, VendixHttpException | null>();
    let first_denial: VendixHttpException | null = null;
    const blocked_stores = new Set<string>();
    const unassigned: string[] = [];

    for (const item of items) {
      const name = fullName(item.employee);
      const primary = primaryStoreOf(item.employee);
      if (!primary) {
        unassigned.push(name);
        continue;
      }
      if (!verdict_by_store.has(primary.store_id)) {
        await this.storeGate.assertStoreOperable(primary.store_id);
        try {
          await this.planGate.assertIncludes('payroll', {
            organization_id,
            store_id: primary.store_id,
          });
          verdict_by_store.set(primary.store_id, null);
        } catch (error) {
          if (
            error instanceof VendixHttpException &&
            error.errorCode === ErrorCodes.PLAN_MODULE_NOT_INCLUDED.code
          ) {
            verdict_by_store.set(primary.store_id, error);
            first_denial ??= error;
          } else {
            throw error;
          }
        }
      }
      if (verdict_by_store.get(primary.store_id)) {
        blocked_stores.add(primary.store?.name ?? 'sin nombre');
      }
    }

    if (first_denial) {
      const names = [...blocked_stores].join(', ');
      const response = first_denial.getResponse() as { details?: Record<string, unknown> };
      throw new VendixHttpException(
        ErrorCodes.PLAN_MODULE_NOT_INCLUDED,
        `No se transmitió la nómina: el plan de ${names} no incluye la nómina electrónica. Mejora el plan de esas tiendas o cambia la tienda principal de sus empleados para transmitir.`,
        { ...(response?.details ?? {}), blocked_stores: [...blocked_stores] },
      );
    }
    if (unassigned.length) {
      throw new VendixHttpException(
        ErrorCodes.PAYROLL_STATUS_001,
        `No se transmitió la nómina: ${unassigned.map((n) => `asigna la tienda de ${n}`).join('; ')}.`,
      );
    }

    return this.withOrgNotices(
      run,
      await this.inOrganizationContext(() => this.flow.sendToDian(id)),
    );
  }

  /**
   * F7-R13 · P2-2: once the run is booked (accrual entry not voided), the
   * store of each employee is the F9 line dimension of that entry
   * (`COALESCE(line.store_id, entry.store_id)`), so a booked or paid run never
   * changes establishment when the employee moves. Lines without a store go to
   * «Sin establecimiento» like the F9 reports.
   *
   * Before booking (draft/calculated) the run is still editable, so the cost
   * goes by the employee's current PRIMARY store. Employees without one go to
   * «Sin establecimiento» and raise «Asigna la tienda de {nombre}», which never
   * blocks calculating.
   */
  private async bookedStoreByEmployee(
    run_id: number,
  ): Promise<Map<number, { id: number; name: string } | null> | null> {
    const entry = (await this.orgPrisma.accounting_entries.findFirst({
      where: livePayrollAccrualWhere(run_id),
      select: { id: true, store: { select: { id: true, name: true } } },
    })) as { id: number; store: { id: number; name: string } | null } | null;
    if (!entry) return null;
    const lines = (await this.orgPrisma.accounting_entry_lines.findMany({
      where: { entry_id: entry.id, third_party_type: 'employee' },
      select: { third_party_id: true, store: { select: { id: true, name: true } } },
    })) as Array<{ third_party_id: number | null; store: { id: number; name: string } | null }>;
    const by_employee = new Map<number, { id: number; name: string } | null>();
    for (const line of lines) {
      if (line.third_party_id == null || by_employee.get(line.third_party_id)) continue;
      by_employee.set(line.third_party_id, line.store ?? entry.store ?? null);
    }
    return by_employee;
  }

  async storeBreakdown(run_id: number) {
    const items = (await this.orgPrisma.payroll_items.findMany({
      where: { payroll_run_id: run_id },
      select: {
        employee_id: true,
        total_earnings: true,
        total_deductions: true,
        total_employer_costs: true,
        net_pay: true,
        employee: ITEM_EMPLOYEE_SELECT,
      },
    })) as unknown as Array<{
      employee_id: number;
      total_earnings: unknown;
      total_deductions: unknown;
      total_employer_costs: unknown;
      net_pay: unknown;
      employee: ItemEmployee;
    }>;

    const add = (target: BreakdownTotals, item: (typeof items)[number]) => {
      target.employee_count += 1;
      target.total_earnings += Number(item.total_earnings ?? 0);
      target.total_deductions += Number(item.total_deductions ?? 0);
      target.total_employer_costs += Number(item.total_employer_costs ?? 0);
      target.total_net_pay += Number(item.net_pay ?? 0);
    };

    const by_store = new Map<number, { store_id: number; store_name: string } & BreakdownTotals>();
    const unassigned = emptyTotals();
    const totals = emptyTotals();
    const pending: Array<{ code: string; employee_id: number; message: string }> = [];
    const booked = await this.bookedStoreByEmployee(run_id);

    for (const item of items) {
      add(totals, item);
      const store = booked
        ? (booked.get(item.employee_id) ?? null)
        : (primaryStoreOf(item.employee)?.store ?? null);
      if (!store) {
        add(unassigned, item);
        if (booked) continue;
        pending.push({
          code: 'employee.primary_store',
          employee_id: item.employee_id,
          message: `Asigna la tienda de ${fullName(item.employee)}`,
        });
        continue;
      }
      let bucket = by_store.get(store.id);
      if (!bucket) {
        bucket = { store_id: store.id, store_name: store.name, ...emptyTotals() };
        by_store.set(store.id, bucket);
      }
      add(bucket, item);
    }

    return {
      stores: [...by_store.values()].sort((a, b) => a.store_name.localeCompare(b.store_name)),
      unassigned: unassigned.employee_count > 0 ? { label: UNASSIGNED_STORE_LABEL, ...unassigned } : null,
      totals,
      pending,
    };
  }

  // ─── novelties ───────────────────────────────────────────────────

  async listNovelties(query: QueryOrgNoveltyDto) {
    const organization_id = this.requireOrgId();
    const {
      page = 1,
      limit = 10,
      sort_by = 'date_start',
      sort_order = 'desc',
      employee_id,
      novelty_type,
      status,
      store_id,
    } = query;
    if (store_id) await this.assertStore(store_id);
    const where = {
      organization_id,
      ...(store_id && { store_id }),
      ...(employee_id && { employee_id }),
      ...(novelty_type && { novelty_type: novelty_type as any }),
      ...(status && { status: status as any }),
    };
    const [data, total] = await Promise.all([
      this.orgPrisma.payroll_novelties.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: { [sort_by]: sort_order },
        include: {
          employee: { select: { id: true, first_name: true, last_name: true } },
          store: { select: { id: true, name: true } },
        },
      }),
      this.orgPrisma.payroll_novelties.count({ where }),
    ]);
    return { data, meta: { total, page, limit, total_pages: Math.ceil(total / limit) } };
  }

  private async assertNovelty(id: number) {
    const organization_id = this.requireOrgId();
    const novelty = await this.orgPrisma.payroll_novelties.findFirst({
      where: { id, organization_id },
      select: { id: true, store_id: true },
    });
    if (!novelty) throw new VendixHttpException(ErrorCodes.NOV_FIND_001);
    return novelty;
  }

  async getNovelty(id: number) {
    const novelty = await this.assertNovelty(id);
    return this.inContextOf(novelty.store_id, () => this.novelties.findOne(id));
  }

  /** The novelty belongs to the employee's primary store (organization-owned when none). */
  async createNovelty(dto: CreateNoveltyDto) {
    const employee = await this.assertEmployee(dto.employee_id);
    const primary = primaryStoreOf(employee);
    return this.writeInContextOf(primary?.store_id, () => this.novelties.create(dto));
  }

  async updateNovelty(id: number, dto: UpdateNoveltyDto) {
    const novelty = await this.assertNovelty(id);
    if (dto.employee_id) await this.assertEmployee(dto.employee_id);
    return this.writeInContextOf(novelty.store_id, () => this.novelties.update(id, dto));
  }

  async removeNovelty(id: number) {
    const novelty = await this.assertNovelty(id);
    return this.writeInContextOf(novelty.store_id, () => this.novelties.remove(id));
  }

  // ─── settlements ─────────────────────────────────────────────────

  async listSettlements(query: QueryOrgSettlementDto) {
    const organization_id = this.requireOrgId();
    if (query.store_id) await this.assertStore(query.store_id);
    return this.findSettlementsOfOrganization(organization_id, query);
  }

  private async assertSettlement(id: number) {
    const settlement = await this.globalPrisma.payroll_settlements.findFirst({
      where: { id, organization_id: this.requireOrgId() },
      select: { id: true, store_id: true },
    });
    if (!settlement) throw new VendixHttpException(ErrorCodes.SETTLEMENT_FIND_001);
    return settlement;
  }

  async getSettlement(id: number) {
    const settlement = await this.assertSettlement(id);
    return this.inContextOf(settlement.store_id, () => this.settlements.findOne(id));
  }

  async createSettlement(dto: CreateSettlementDto) {
    const organization_id = this.requireOrgId();
    const employee = await this.assertEmployee(dto.employee_id);
    const primary = primaryStoreOf(employee);
    if (!primary && (await this.fiscalScope.getFiscalScope(organization_id)) === 'STORE') {
      throw new VendixHttpException(
        ErrorCodes.PAYROLL_VALIDATE_001,
        `Asigna la tienda de ${fullName(employee)}`,
      );
    }
    return this.writeInContextOf(primary?.store_id, () => this.settlementFlow.createAndCalculate(dto));
  }

  async recalculateSettlement(id: number) {
    const settlement = await this.assertSettlement(id);
    return this.writeInContextOf(settlement.store_id, () => this.settlementFlow.recalculate(id));
  }

  async approveSettlement(id: number, dto: ApproveSettlementDto) {
    const settlement = await this.assertSettlement(id);
    return this.writeInContextOf(settlement.store_id, () => this.settlementFlow.approve(id, dto));
  }

  async paySettlement(id: number) {
    const settlement = await this.assertSettlement(id);
    return this.writeInContextOf(settlement.store_id, () => this.settlementFlow.pay(id));
  }

  async cancelSettlement(id: number) {
    const settlement = await this.assertSettlement(id);
    return this.writeInContextOf(settlement.store_id, () => this.settlementFlow.cancel(id));
  }
  // ─── organization-wide reads/writes without a store service ──────
  // F7-R1 forbids `withoutScope`: these use the unscoped global client with
  // a mandatory, explicit `organization_id` predicate instead.

  /**
   * F7-R13: makes `storeId` the employee's only primary store. The employee
   * and the store were validated against the token's organization by the
   * caller; the employee is re-checked here with the organization filter.
   */
  private async assignPrimaryStore(employeeId: number, storeId: number): Promise<void> {
    const organization_id = this.requireOrgId();
    const employee = await this.globalPrisma.employees.findFirst({
      where: { id: employeeId, organization_id },
      select: { id: true },
    });
    if (!employee) throw new VendixHttpException(ErrorCodes.PAYROLL_FIND_001);
    await this.globalPrisma.$transaction(async (tx) => {
      await tx.employee_stores.updateMany({
        where: { employee_id: employeeId, is_primary: true, store_id: { not: storeId } },
        data: { is_primary: false },
      });
      await tx.employee_stores.upsert({
        where: { employee_id_store_id: { employee_id: employeeId, store_id: storeId } },
        create: { employee_id: employeeId, store_id: storeId, is_primary: true, status: 'active' },
        update: { is_primary: true, status: 'active' },
      });
    });
  }

  /** Settlements of every store of the organization (consolidated list). */
  private async findSettlementsOfOrganization(
    organization_id: number,
    query: QueryOrgSettlementDto,
  ) {
    const {
      page = 1,
      limit = 10,
      sort_by = 'created_at',
      sort_order = 'desc',
      status,
      employee_id,
      store_id,
    } = query as QueryOrgSettlementDto & Record<string, any>;
    const where: Prisma.payroll_settlementsWhereInput = {
      organization_id,
      ...(status && { status: status as Prisma.payroll_settlementsWhereInput['status'] }),
      ...(employee_id && { employee_id }),
      ...(store_id && { store_id }),
    };
    const [data, total] = await Promise.all([
      this.globalPrisma.payroll_settlements.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: { [sort_by]: sort_order },
        include: {
          employee: {
            select: {
              id: true,
              employee_code: true,
              first_name: true,
              last_name: true,
              document_type: true,
              document_number: true,
              position: true,
              department: true,
            },
          },
          approved_by_user: { select: { id: true, first_name: true, last_name: true } },
          created_by_user: { select: { id: true, first_name: true, last_name: true } },
          store: { select: { id: true, name: true } },
        },
      }),
      this.globalPrisma.payroll_settlements.count({ where }),
    ]);
    return { data, meta: { total, page, limit, total_pages: Math.ceil(total / limit) } };
  }
}
