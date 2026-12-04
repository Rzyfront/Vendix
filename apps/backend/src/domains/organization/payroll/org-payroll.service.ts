import { Prisma } from '@prisma/client';
import { ForbiddenException, Injectable } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { FiscalProcessReadinessService } from '@common/services/fiscal-process-readiness.service';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { OrganizationPrismaService } from '../../../prisma/services/organization-prisma.service';
import { EmployeesService } from '../../store/payroll/employees/employees.service';
import { PayrollRunsService } from '../../store/payroll/payroll-runs/payroll-runs.service';
import { PayrollFlowService } from '../../store/payroll/payroll-runs/payroll-flow.service';
import { NoveltiesService } from '../../store/payroll/novelties/novelties.service';
import { SettlementsService } from '../../store/payroll/settlements/settlements.service';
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

export const UNASSIGNED_STORE_LABEL = 'Sin establecimiento';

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

interface BreakdownTotals {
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

type ItemEmployee = {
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
    const where = {
      organization_id,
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
    return this.inStoreContext(store.id, () => this.employees.create(employee_dto));
  }

  async updateEmployee(id: number, dto: UpdateOrgEmployeeDto) {
    await this.assertEmployee(id);
    const { primary_store_id, ...employee_dto } = dto;
    const store = primary_store_id ? await this.assertStore(primary_store_id) : null;
    if (Object.keys(employee_dto).length > 0) {
      await this.inOrganizationContext(() => this.employees.update(id, employee_dto));
    }
    if (store) {
      await this.assignPrimaryStore(id, store.id);
    }
    return this.getEmployee(id);
  }

  async terminateEmployee(id: number) {
    await this.assertEmployee(id);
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
      ...(date_from && {
        period_start: {
          gte: new Date(date_from),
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
    return { data, meta: { total, page, limit, total_pages: Math.ceil(total / limit) } };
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
      const existing = await this.orgPrisma.payroll_runs.findFirst({
        where: {
          organization_id,
          store_id: null,
          period_start: new Date(dto.period_start),
          period_end: new Date(dto.period_end),
          status: { not: 'cancelled' as const },
        },
        select: { id: true },
      });
      if (existing) {
        throw new VendixHttpException(
          ErrorCodes.PAYROLL_ORG_PERIOD_DUP_001,
          `Ya existe la nómina de ${formatPayrollPeriod(dto.period_start, dto.period_end)} de la organización.`,
        );
      }
      return this.inOrganizationContext(() => this.runs.create(run_dto as CreatePayrollRunDto));
    }

    if (!store_id) {
      throw new VendixHttpException(
        ErrorCodes.PAYROLL_VALIDATE_001,
        'Elige el establecimiento de la nómina.',
      );
    }
    const store = await this.assertStore(store_id);
    return this.inStoreContext(store.id, () => this.runs.create({ ...run_dto, store_id: store.id }));
  }

  async deleteRun(id: number) {
    const run = await this.assertRun(id);
    return this.inContextOf(run.store_id, () => this.runs.remove(id));
  }

  async calculate(id: number) {
    const run = await this.assertRun(id);
    await this.assertProcessReady(run);
    const result = await this.inContextOf(run.store_id, () => this.flow.calculate(id));
    return { ...(result as object), store_breakdown: await this.storeBreakdown(id) };
  }

  async approve(id: number) {
    const run = await this.assertRun(id);
    await this.assertProcessReady(run);
    return this.inContextOf(run.store_id, () => this.flow.approve(id));
  }

  async revertApproval(id: number, reason?: string) {
    const run = await this.assertRun(id);
    return this.inContextOf(run.store_id, () => this.flow.revertApproval(id, reason));
  }

  /** «Marcar pagada»: never asks for the plan (R10). */
  async markPaid(id: number) {
    const run = await this.assertRun(id);
    return this.inContextOf(run.store_id, () => this.flow.pay(id));
  }

  async cancel(id: number) {
    const run = await this.assertRun(id);
    return this.inContextOf(run.store_id, () => this.flow.cancel(id));
  }

  async getDianStatus(id: number) {
    const run = await this.assertRun(id);
    return this.inContextOf(run.store_id, () => this.flow.getDianStatus(id));
  }

  /**
   * P-F7.1 = A (F7-R15): the electronic payroll is one document per employee,
   * so the plan decides EACH employee through the plan of its primary store
   * (`PlanEmissionGateService.assertIncludes`, never the «any store has
   * emission» rule of the organization). The others stay «Sin transmitir por el
   * plan de {tienda}». No employee transmittable by plan -> the 403 of F2.
   * A run of one store is judged by that store alone (the flow does it).
   */
  /**
   * F7-R15 · P-F7.1: each employee's document is judged with the plan (and the
   * subscription) of their PRIMARY store, never with the organization's «any
   * store has emission» rule. Transmission is all-or-nothing: if any employee
   * cannot be transmitted (store without electronic payroll, or no primary
   * store), nothing is sent and the answer names the stores to fix. A partial
   * send would leave the run without its accrual and withholdings (the run is
   * booked once, on full DIAN acceptance), so it is not offered until that
   * accounting rule is decided.
   */
  async sendToDian(id: number) {
    const run = await this.assertRun(id);
    if (run.store_id != null) {
      await this.storeGate.assertStoreOperable(run.store_id);
      return this.inStoreContext(run.store_id, () => this.flow.sendToDian(id));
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

    return this.inOrganizationContext(() => this.flow.sendToDian(id));
  }

  /**
   * F7-R13: costs by the PRIMARY store of each employee (`employee_stores`),
   * not by the accounting line (F9 is not merged). Employees without a primary
   * store go to «Sin establecimiento» and raise «Asigna la tienda de {nombre}»,
   * which never blocks calculating.
   */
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

    for (const item of items) {
      add(totals, item);
      const primary = primaryStoreOf(item.employee);
      if (!primary?.store) {
        add(unassigned, item);
        pending.push({
          code: 'employee.primary_store',
          employee_id: item.employee_id,
          message: `Asigna la tienda de ${fullName(item.employee)}`,
        });
        continue;
      }
      let bucket = by_store.get(primary.store.id);
      if (!bucket) {
        bucket = { store_id: primary.store.id, store_name: primary.store.name, ...emptyTotals() };
        by_store.set(primary.store.id, bucket);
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
    return this.inContextOf(primary?.store_id, () => this.novelties.create(dto));
  }

  async updateNovelty(id: number, dto: UpdateNoveltyDto) {
    const novelty = await this.assertNovelty(id);
    if (dto.employee_id) await this.assertEmployee(dto.employee_id);
    return this.inContextOf(novelty.store_id, () => this.novelties.update(id, dto));
  }

  async removeNovelty(id: number) {
    const novelty = await this.assertNovelty(id);
    return this.inContextOf(novelty.store_id, () => this.novelties.remove(id));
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
    return this.inContextOf(primary?.store_id, () => this.settlementFlow.createAndCalculate(dto));
  }

  async recalculateSettlement(id: number) {
    const settlement = await this.assertSettlement(id);
    return this.inContextOf(settlement.store_id, () => this.settlementFlow.recalculate(id));
  }

  async approveSettlement(id: number, dto: ApproveSettlementDto) {
    const settlement = await this.assertSettlement(id);
    return this.inContextOf(settlement.store_id, () => this.settlementFlow.approve(id, dto));
  }

  async paySettlement(id: number) {
    const settlement = await this.assertSettlement(id);
    return this.inContextOf(settlement.store_id, () => this.settlementFlow.pay(id));
  }

  async cancelSettlement(id: number) {
    const settlement = await this.assertSettlement(id);
    return this.inContextOf(settlement.store_id, () => this.settlementFlow.cancel(id));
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
      ...(status && { status }),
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
