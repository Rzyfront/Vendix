import { createHash } from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import type { ApiKeyEnvironment } from '../../store/integrations/api-keys/api-key.constants';
import type { ApiKeyPrincipal } from '../../store/integrations/api-keys/api-key-auth.service';
import {
  CONTRACT_TYPE_MAP,
  DEFAULT_COUNTRY_CODE,
  DOCUMENT_TYPE_MAP,
  PAYMENT_METHOD_MAP,
  WORKER_TYPE_MAP,
} from '../../store/payroll/providers/dian-payroll/constants/nomina-codes';
import { DianPayrollProvider } from '../../store/payroll/providers/dian-payroll/dian-payroll.provider';
import type {
  NominaDeduccionesData,
  NominaDevengadosData,
  NominaPagoData,
  NominaTrabajadorData,
} from '../../store/payroll/providers/dian-payroll/interfaces/nomina-data.interface';
import {
  sumNominaDeductions,
  sumNominaEarnings,
} from '../../store/payroll/providers/dian-payroll/nomina-totals';
import { PlanEmissionGateService } from '../../store/subscriptions/services/plan-emission-gate.service';
import {
  PAYROLL_FREQUENCY_CODES,
  V1CreatePayrollDocumentDto,
  V1PayrollDocumentsQueryDto,
} from '../dto/api-v1-payroll.dto';
import { ApiV1FiscalEnvironmentService } from './api-v1-fiscal-environment.service';
import {
  describeEmissionError,
  parseLiveId,
  rejectReservedFields,
  V1Emission,
} from './api-v1-fiscal.util';
import {
  ApiV1IdempotencyService,
  IDEMPOTENCY_PENDING_TTL_MS,
  IdempotencyScope,
  requestHash,
} from './api-v1-idempotency.service';
import { ApiV1TestModeService, TEST_CUFE_PREFIX, TEST_ID_PREFIX, TEST_NUMBER_PREFIX } from './api-v1-test-mode.service';
import { FieldErrors, validateV1Body, validationError } from './api-v1-validation';

/** Prefix of the payroll documents `/v1` numbers (Nómina Electrónica API). */
export const V1_PAYROLL_PREFIX = 'NEA';
/** Prefix of a simulated payroll number. */
export const V1_PAYROLL_TEST_NUMBER_PREFIX = `${TEST_NUMBER_PREFIX}NE-`;

const RESERVED_FIELDS = ['store_id', 'organization_id'] as const;

/**
 * Public shape of a `/v1` payroll document. A contract: fields are only
 * added. Never exposes the XML, the request body nor provider internals.
 */
export interface V1PayrollDocument {
  /** Integer for real documents; `test_…` string for simulated ones. */
  id: number | string;
  kind: 'payroll';
  environment: ApiKeyEnvironment;
  /** `true` only on simulations: no fiscal validity, never sent to the DIAN. */
  test: boolean;
  number: string | null;
  /** pending | accepted | rejected | error */
  status: string;
  /** accepted | rejected (null while the DIAN has not answered). */
  dian_status: string | null;
  cune: string | null;
  currency: 'COP';
  period: { start: string; end: string; payment_date: string };
  employee: { document_type: string; document_number: string; name: string };
  totals: { earnings: number; deductions: number; net: number };
  sent_at: string | null;
  created_at: string | null;
}

const cents = (n: number) => Math.round((n + Number.EPSILON) * 100);
const round2 = (n: number) => cents(n) / 100;
const money = (n: number) => round2(n).toFixed(2);
const dateOnly = (v: unknown): string =>
  v instanceof Date ? v.toISOString().slice(0, 10) : String(v ?? '').slice(0, 10);
/** Civil date at noon UTC: `localDateString` (Bogotá) never shifts it a day. */
const civil = (d: string) => new Date(`${d}T12:00:00.000Z`);

const fullName = (e: V1CreatePayrollDocumentDto['employee']) =>
  [e.first_name, e.other_names, e.last_name, e.second_last_name]
    .filter((p) => p && p.trim())
    .map((p) => (p as string).trim())
    .join(' ');

/** The partner's earnings and deductions, in the engine's own structures. */
export function toEngineData(dto: V1CreatePayrollDocumentDto): {
  worker: NominaTrabajadorData;
  payment: NominaPagoData;
  earnings: NominaDevengadosData;
  deductions: NominaDeduccionesData;
} {
  const e = dto.employee;
  const worker: NominaTrabajadorData = {
    worker_type: WORKER_TYPE_MAP[e.worker_type ?? 'employee'],
    sub_type: e.worker_subtype ?? '00',
    high_risk_pension: e.high_risk_pension ?? false,
    document_type: DOCUMENT_TYPE_MAP[e.document_type],
    document_number: e.document_number,
    first_name: e.first_name.trim(),
    other_names: e.other_names?.trim() || undefined,
    last_name: e.last_name.trim(),
    second_last_name: e.second_last_name?.trim() || undefined,
    work_country: DEFAULT_COUNTRY_CODE,
    work_department: e.work_location.department,
    work_city: e.work_location.city,
    work_address: e.work_location.address.trim(),
    integral_salary: e.integral_salary ?? false,
    contract_type: CONTRACT_TYPE_MAP[e.contract_type],
    salary: e.salary,
    employee_code: e.code?.trim() || e.document_number,
    hire_date: e.hire_date,
    termination_date: e.termination_date,
  };
  const payment: NominaPagoData = {
    form: '1',
    method: PAYMENT_METHOD_MAP[dto.payment.method],
    payment_dates: [dto.period.payment_date],
  };
  const x = dto.earnings;
  const earnings: NominaDevengadosData = {
    worked_days: x.worked_days,
    base_salary: x.base_salary,
    transport_subsidy: x.transport_subsidy,
    travel_allowance_taxable: x.travel_allowance_taxable,
    travel_allowance_non_taxable: x.travel_allowance_non_taxable,
    commissions: x.commissions,
    overtime: x.overtime?.map((o) => ({ type: 'HED', hours: o.hours, percentage: o.percentage, amount: o.amount })),
    bonuses: x.bonuses?.map((b) => ({ taxable: b.taxable, non_taxable: b.non_taxable })),
    primas: x.primas && { ...x.primas },
    cesantias: x.cesantias && { ...x.cesantias },
    vacations: x.vacations?.map((v) => ({ ...v })),
    disabilities: x.disabilities?.map((d) => ({ ...d })),
    licenses: x.licenses?.map((l) => ({ ...l })),
  };
  const d = dto.deductions;
  const deductions: NominaDeduccionesData = {
    health_pct: d.health_pct,
    health_amount: d.health_amount,
    pension_pct: d.pension_pct,
    pension_amount: d.pension_amount,
    solidarity_fund_pct: d.solidarity_fund_pct,
    solidarity_fund_amount: d.solidarity_fund_amount,
    subsistence_fund_pct: d.subsistence_fund_pct,
    subsistence_fund_amount: d.subsistence_fund_amount,
    retention: d.retention,
    other_deductions: d.other_deductions?.map((o) => ({ description: o.description, amount: o.amount })),
  };
  return { worker, payment, earnings, deductions };
}

/**
 * The document must add up (S2). It does NOT liquidate anything: it only
 * checks that what the partner declares is coherent with its own lines,
 * with the same sums the engine writes into the XML (`nomina-totals.ts`),
 * and that its dates are in order. Any failure: 400
 * `API_V1_PAYROLL_INCONSISTENT` with one message per field.
 */
export function checkPayrollConsistency(dto: V1CreatePayrollDocumentDto): void {
  const { earnings, deductions } = toEngineData(dto);
  const fields: FieldErrors = {};
  const add = (k: string, m: string) => (fields[k] = [...(fields[k] ?? []), m]);

  const sumE = sumNominaEarnings(earnings);
  const sumD = sumNominaDeductions(deductions);
  if (cents(dto.totals.earnings) !== cents(sumE)) {
    add('totals.earnings', `No cuadra: la suma de los devengos es ${money(sumE)} y totals.earnings es ${money(dto.totals.earnings)}.`);
  }
  if (cents(dto.totals.deductions) !== cents(sumD)) {
    add('totals.deductions', `No cuadra: la suma de las deducciones es ${money(sumD)} y totals.deductions es ${money(dto.totals.deductions)}.`);
  }
  const net = round2(sumE) - round2(sumD);
  if (cents(dto.totals.net) !== cents(net)) {
    add('totals.net', `No cuadra: devengos menos deducciones es ${money(net)} y totals.net es ${money(dto.totals.net)}.`);
  }

  const p = dto.period;
  if (p.end < p.start) add('period.end', 'El periodo termina antes de empezar (period.end < period.start).');
  const e = dto.employee;
  if (e.hire_date > p.end) add('employee.hire_date', 'La fecha de ingreso es posterior al fin del periodo.');
  if (e.termination_date && e.termination_date < e.hire_date) {
    add('employee.termination_date', 'La fecha de retiro es anterior a la fecha de ingreso.');
  }
  for (const group of ['vacations', 'disabilities', 'licenses'] as const) {
    (dto.earnings[group] ?? []).forEach((r, i) => {
      if (r.end_date < r.start_date) {
        add(`earnings.${group}.${i}.end_date`, 'end_date es anterior a start_date.');
      }
    });
  }
  if (Object.keys(fields).length) {
    throw new VendixHttpException(ErrorCodes.API_V1_PAYROLL_INCONSISTENT, undefined, { fields });
  }
}

/**
 * Electronic payroll over `/v1` (post-pilot F2): ONE individual document
 * (DSPNE NominaIndividual) that arrives already liquidated by the partner's
 * software. No calculation, no PILA, no benefits: it validates, numbers
 * (`NEA` + row id), and emits with the ERP engine
 * (`DianPayrollProvider.sendLiquidatedDocument`). It never creates employees
 * nor payroll runs.
 *
 * Idempotency has the two barriers invoices and notes have: the
 * `api_v1_idempotency_keys` row (same key + same body → same document;
 * another body → 409), and the document row itself, unique per (store,
 * environment, Idempotency-Key): a crashed first request is replayed by the
 * TTL takeover instead of numbering a second document.
 *
 * A retry with the same key also finishes what the first request left
 * undone, on the same row (`resume`): a document left `pending` by a crashed
 * request (no number, or numbered but never sent) is numbered and sent, and a
 * document whose send failed (`error`: configuration, certificate,
 * connection) is sent again. A DIAN rejection (`rejected`: the data is
 * invalid) is final: the same key answers the same document, never resent.
 *
 * Test keys only get simulations (P26): the same validation (422/400), and
 * nothing is stored, numbered nor sent.
 */
@Injectable()
export class ApiV1PayrollService {
  private readonly logger = new Logger(ApiV1PayrollService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly provider: DianPayrollProvider,
    private readonly planGate: PlanEmissionGateService,
    private readonly environment: ApiV1FiscalEnvironmentService,
    private readonly idempotency: ApiV1IdempotencyService,
    private readonly testMode: ApiV1TestModeService,
  ) {}

  async create(
    principal: ApiKeyPrincipal,
    key: string,
    body: Record<string, unknown>,
  ): Promise<{ document: V1PayrollDocument & { emission?: V1Emission }; replayed: boolean }> {
    const reserved = rejectReservedFields(body ?? {}, RESERVED_FIELDS);
    if (Object.keys(reserved).length) throw validationError(reserved);
    const dto = await validateV1Body(V1CreatePayrollDocumentDto, body);
    checkPayrollConsistency(dto);

    if (principal.environment === 'test') {
      return { document: this.simulate(principal, key, body, dto), replayed: false };
    }

    await this.environment.assertCanEmit(principal, 'payroll');
    await this.planGate.assertIncludes(
      'payroll',
      { organization_id: principal.organization_id, store_id: principal.store_id },
      { document: 'payroll' },
    );

    const scope: IdempotencyScope = {
      store_id: principal.store_id,
      environment: principal.environment,
      resource: 'payroll-documents',
      key,
      api_key_id: principal.api_key_id,
    };
    const start = await this.idempotency.begin(scope, requestHash(body));
    if (start.kind === 'replay') {
      return this.resume(principal, await this.findRow(principal, start.document_id), dto);
    }

    // Second barrier: a document already created with this key (its first
    // request died before completing the row) is never renumbered nor
    // duplicated: it is replayed, or finished if it was left halfway.
    const prior = await this.findByKey(principal, key);
    if (prior) {
      await this.idempotency.complete(start.row_id, prior.id);
      return this.resume(principal, prior, dto);
    }

    const table = this.prisma.api_v1_payroll_documents;
    let row: Record<string, any>;
    try {
      row = await table.create({
        data: {
          store_id: principal.store_id,
          organization_id: principal.organization_id,
          environment: principal.environment,
          idempotency_key: key,
          api_key_id: principal.api_key_id,
          prefix: V1_PAYROLL_PREFIX,
          status: 'pending',
          period_start: civil(dto.period.start),
          period_end: civil(dto.period.end),
          payment_date: civil(dto.period.payment_date),
          employee_document_type: dto.employee.document_type,
          employee_document_number: dto.employee.document_number,
          employee_name: fullName(dto.employee).slice(0, 255),
          total_earnings: dto.totals.earnings,
          total_deductions: dto.totals.deductions,
          net_amount: dto.totals.net,
          payload: body as Prisma.InputJsonValue,
        },
      });
    } catch (err) {
      if ((err as { code?: string })?.code === 'P2002') {
        const winner = await this.findByKey(principal, key);
        if (winner) {
          await this.idempotency.complete(start.row_id, winner.id);
          return this.resume(principal, winner, dto);
        }
      }
      await this.idempotency.release(start.row_id);
      throw err;
    }

    row = await this.assignNumber(row);
    await this.idempotency.complete(start.row_id, row.id);
    return { document: await this.emit(row.id, dto), replayed: false };
  }

  /**
   * The document a retry with the same key finds (same body: the hash was
   * already checked). A finished one (`accepted`, `rejected`) or one still in
   * flight is answered as it is. One left unfinished is completed on the same
   * row, after an atomic claim so two retries never send it twice:
   *  - `error` (the send failed: configuration, certificate, connection):
   *    sent again;
   *  - `pending` and untouched for longer than the idempotency TTL (its
   *    request died before numbering or before sending): numbered if it has
   *    no number yet, then sent.
   */
  private async resume(
    principal: ApiKeyPrincipal,
    row: Record<string, any>,
    dto: V1CreatePayrollDocumentDto,
  ): Promise<{ document: V1PayrollDocument & { emission?: V1Emission }; replayed: true }> {
    const now = new Date();
    const table = this.prisma.api_v1_payroll_documents;
    let claim: Record<string, unknown> | null = null;
    if (row.status === 'error') {
      claim = { id: row.id, status: 'error' };
    } else if (row.status === 'pending' && !row.sent_at) {
      const touched = new Date(row.updated_at ?? row.created_at).getTime();
      if (now.getTime() - touched > IDEMPOTENCY_PENDING_TTL_MS) {
        claim = {
          id: row.id,
          status: 'pending',
          updated_at: { lt: new Date(now.getTime() - IDEMPOTENCY_PENDING_TTL_MS) },
        };
      }
    }
    if (!claim) return { document: toV1Payroll(row), replayed: true };

    const taken = await table.updateMany({
      where: claim,
      data: { status: 'pending', updated_at: now },
    });
    if (taken.count !== 1) {
      // Another retry claimed it first: answer its current state.
      return { document: toV1Payroll(await this.findRow(principal, row.id)), replayed: true };
    }
    this.logger.log(`/v1 payroll document ${row.id} resumed from ${row.status} by a retry`);
    const numbered = await this.assignNumber({ ...row, status: 'pending' });
    return { document: await this.emit(numbered.id, dto), replayed: true };
  }

  /** `NEA` + row id, only once: a numbered row keeps its number. */
  private async assignNumber(row: Record<string, any>): Promise<Record<string, any>> {
    if (row.number) return row;
    return this.prisma.api_v1_payroll_documents.update({
      where: { id: row.id },
      data: { number: `${V1_PAYROLL_PREFIX}${row.id}` },
    });
  }

  /** Sends the numbered row and stores the DIAN result on it. */
  private async emit(
    id: number,
    dto: V1CreatePayrollDocumentDto,
  ): Promise<V1PayrollDocument & { emission: V1Emission }> {
    const { emission, data } = await this.send(id, dto);
    const sent = await this.prisma.api_v1_payroll_documents.update({ where: { id }, data });
    return { ...toV1Payroll(sent), emission };
  }

  /** Emits with the ERP engine; never throws (the result goes in `emission`). */
  private async send(
    id: number,
    dto: V1CreatePayrollDocumentDto,
  ): Promise<{ emission: V1Emission; data: Record<string, unknown> }> {
    try {
      const r = await this.provider.sendLiquidatedDocument({
        prefix: V1_PAYROLL_PREFIX,
        consecutive: String(id),
        period_start: civil(dto.period.start),
        period_end: civil(dto.period.end),
        payroll_period: PAYROLL_FREQUENCY_CODES[dto.period.frequency],
        ...toEngineData(dto),
      });
      const base = {
        cune: r.cune ?? null,
        xml_document: r.xml ?? null,
        dian_message: r.message ?? null,
      };
      if (r.success) {
        return {
          emission: { attempted: true, success: true, phase: null, error_code: null, message: null },
          data: { ...base, status: 'accepted', dian_status: 'accepted', sent_at: new Date(), emission_error_code: null },
        };
      }
      // No verdict (no answer, service fault): a retry with the same key asks
      // the DIAN first and only sends it again if it does not have it.
      if (r.dian_status === 'pending' || r.dian_status === 'error') {
        return {
          emission: { attempted: true, success: false, phase: 'send', error_code: null, message: r.message ?? 'La DIAN no respondió.' },
          data: { ...base, status: 'error', dian_status: null, emission_error_code: null },
        };
      }
      return {
        emission: { attempted: true, success: false, phase: 'send', error_code: null, message: r.message ?? 'La DIAN rechazó el documento.' },
        data: { ...base, status: 'rejected', dian_status: 'rejected', sent_at: new Date(), emission_error_code: null },
      };
    } catch (err) {
      const emission = describeEmissionError(err, 'send');
      this.logger.warn(`/v1 payroll document ${id} not sent: ${emission.message}`);
      return {
        emission,
        data: { status: 'error', dian_message: emission.message, emission_error_code: emission.error_code },
      };
    }
  }

  async get(principal: ApiKeyPrincipal, rawId: string): Promise<V1PayrollDocument> {
    const id = await this.liveId(principal, rawId);
    return toV1Payroll(await this.findRow(principal, id));
  }

  async xml(principal: ApiKeyPrincipal, rawId: string): Promise<string> {
    const id = await this.liveId(principal, rawId);
    const row = await this.findRow(principal, id);
    if (!row.xml_document) {
      throw new VendixHttpException(ErrorCodes.API_V1_XML_NOT_AVAILABLE);
    }
    return row.xml_document;
  }

  async list(principal: ApiKeyPrincipal, query: unknown) {
    const q = await validateV1Body(V1PayrollDocumentsQueryDto, query ?? {});
    const page = q.page ?? 1;
    const limit = q.limit ?? 20;
    if (principal.environment !== 'live') {
      return { data: [] as V1PayrollDocument[], total: 0, page, limit };
    }
    const where = {
      store_id: principal.store_id,
      environment: principal.environment,
      ...(q.status && { status: q.status }),
      ...(q.employee_document && { employee_document_number: q.employee_document }),
      ...((q.period_from || q.period_to) && {
        period_end: {
          ...(q.period_from && { gte: new Date(`${q.period_from}T00:00:00.000Z`) }),
          ...(q.period_to && { lte: new Date(`${q.period_to}T00:00:00.000Z`) }),
        },
      }),
    };
    const table = this.prisma.api_v1_payroll_documents;
    const [rows, total] = await Promise.all([
      table.findMany({
        where,
        orderBy: { created_at: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      table.count({ where }),
    ]);
    return { data: rows.map(toV1Payroll), total, page, limit };
  }

  /**
   * `:id` like the other `/v1` documents: a live key gets the 400 of a
   * non-integer id; a test key never sees stored documents and its payroll
   * simulations are not stored, so every id is a 404.
   */
  private async liveId(principal: ApiKeyPrincipal, rawId: string): Promise<number> {
    if (principal.environment !== 'live') {
      throw new VendixHttpException(ErrorCodes.API_V1_DOCUMENT_NOT_FOUND);
    }
    return parseLiveId(rawId);
  }

  /** Row of the key's store and environment, or 404. */
  private async findRow(principal: ApiKeyPrincipal, id: number) {
    const row = await this.prisma.api_v1_payroll_documents.findFirst({
      where: { id, store_id: principal.store_id, environment: principal.environment },
    });
    if (!row) throw new VendixHttpException(ErrorCodes.API_V1_DOCUMENT_NOT_FOUND);
    return row;
  }

  private findByKey(principal: ApiKeyPrincipal, key: string) {
    return this.prisma.api_v1_payroll_documents.findFirst({
      where: { store_id: principal.store_id, environment: principal.environment, idempotency_key: key },
    });
  }

  /**
   * Test key (P26): the document as a real emission would answer it, built
   * from the request only. Same key + same body → same document; nothing is
   * numbered, stored, signed nor sent.
   */
  private simulate(
    principal: ApiKeyPrincipal,
    key: string,
    body: Record<string, unknown>,
    dto: V1CreatePayrollDocumentDto,
  ): V1PayrollDocument & { emission: V1Emission } {
    const h = createHash('sha256')
      .update(`api-v1-test:${principal.store_id}:payroll:${key}:${requestHash(body)}`)
      .digest('hex');
    const n = parseInt(h.slice(0, 8), 16) % 100_000_000;
    const cune = createHash('sha384').update(`api-v1-test-cune:${principal.store_id}:${h}`).digest('hex');
    return {
      id: `${TEST_ID_PREFIX}nomina_${h.slice(0, 24)}`,
      kind: 'payroll',
      environment: 'test',
      test: true,
      number: `${V1_PAYROLL_TEST_NUMBER_PREFIX}${String(n).padStart(8, '0')}`,
      status: 'accepted',
      dian_status: 'accepted',
      cune: `${TEST_CUFE_PREFIX}${cune.slice(0, 92)}`,
      currency: 'COP',
      period: { start: dto.period.start, end: dto.period.end, payment_date: dto.period.payment_date },
      employee: {
        document_type: dto.employee.document_type,
        document_number: dto.employee.document_number,
        name: fullName(dto.employee),
      },
      totals: { earnings: dto.totals.earnings, deductions: dto.totals.deductions, net: dto.totals.net },
      sent_at: null,
      created_at: null,
      emission: this.testMode.emission(),
    };
  }
}

export function toV1Payroll(row: Record<string, any>): V1PayrollDocument {
  return {
    id: row.id,
    kind: 'payroll',
    environment: row.environment ?? 'live',
    test: false,
    number: row.number ?? null,
    status: row.status,
    dian_status: row.dian_status ?? null,
    cune: row.cune ?? null,
    currency: 'COP',
    period: {
      start: dateOnly(row.period_start),
      end: dateOnly(row.period_end),
      payment_date: dateOnly(row.payment_date),
    },
    employee: {
      document_type: row.employee_document_type,
      document_number: row.employee_document_number,
      name: row.employee_name,
    },
    totals: {
      earnings: Number(row.total_earnings),
      deductions: Number(row.total_deductions),
      net: Number(row.net_amount),
    },
    sent_at: row.sent_at ? new Date(row.sent_at).toISOString() : null,
    created_at: row.created_at ? new Date(row.created_at).toISOString() : null,
  };
}
