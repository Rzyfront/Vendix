// The handler contract only needs the scanner as an injected double, so the
// real class (and its heavy import chain) is replaced by an empty class.
jest.mock('../../memberships/member-bulk-scanner.service', () => ({
  MemberBulkScannerService: class MemberBulkScannerService {},
}));

import { BulkColumnMapperService } from '../services/bulk-column-mapper.service';
import { MembershipsBulkImportHandler } from './memberships-bulk-import.handler';

// The writes of this writer live in MemberBulkScannerService.commitRoster (the
// handler never touches prisma): this spec pins the exact payload it hands over.
// commitRoster itself is NOT characterized here; a unit that changes
// member-bulk-scanner.service.ts must add its own no-regression spec.

function analyzedMember(m: any, i: number, extra: Record<string, unknown> = {}) {
  return {
    ...m,
    row_number: m.source_row ?? i + 1,
    action: 'create',
    resolved_status: 'active',
    resolved_period_start: '2026-12-01',
    resolved_period_end: '2027-01-01',
    status: 'ready',
    warnings: [],
    errors: [],
    ...extra,
  };
}

function buildHandler(
  overrides: {
    memberExtra?: (m: any, i: number) => Record<string, unknown>;
    plans?: (scan: any) => any[];
    commit?: (dto: any) => any;
  } = {},
) {
  const scanner = {
    analyzeRoster: jest.fn(async (scan: any) => ({
      plans: overrides.plans
        ? overrides.plans(scan)
        : scan.detected_plans.map((_p: any, i: number) => ({
            ref_index: i,
            status: 'existing',
            matched_plan_id: 55 + i,
          })),
      members: scan.members.map((m: any, i: number) =>
        analyzedMember(m, i, overrides.memberExtra?.(m, i)),
      ),
    })),
    commitRoster: jest.fn(async (dto: any) =>
      overrides.commit
        ? overrides.commit(dto)
        : {
            results: dto.members.map((m: any) => ({
              row_number: m.row_number,
              status: 'success',
              membership_id: 900 + m.row_number,
              customer_id: 300 + m.row_number,
            })),
            plan_errors: [],
          },
    ),
  };
  return {
    scanner,
    handler: new MembershipsBulkImportHandler(
      scanner as any,
      new BulkColumnMapperService(),
    ),
  };
}

function ctx(rows: Array<Record<string, string>>, rule = 'reject'): any {
  return {
    store_id: 10,
    organization_id: 1,
    user_id: 7,
    permissions: ['store:memberships:bulk_import'],
    raw_rows: rows.map((mapped, i) => ({
      row_number: i + 1,
      raw: mapped,
      mapped,
    })),
    headers: Object.keys(rows[0] ?? {}),
    mapped_columns: [],
    unmapped_with_data: [],
    missing_required: [],
    untrusted_warnings: [],
    input: { uniqueness_rule: rule },
  };
}

const SESSION: any = {
  session_id: 's-1',
  file_name: 'socios.xlsx',
  file_hash: 'hash-1',
  handler_meta: {
    commit_plans: [{ ref_index: 0, status: 'existing', plan_id: 55, name: 'Mensual' }],
  },
};

function prepared(row: number, data: Record<string, unknown>): any {
  return { row_number: row, data: { row_number: row, ...data }, action: 'create', issues: [] };
}

// u0-06 characterization (rule C2): pins the legacy behavior; do not edit from the unit that changes this writer.
describe('u0-06 characterization — MembershipsBulkImportHandler: happy path', () => {
  it('dryRun: builds the analyzeRoster payload and the exact prepared row', async () => {
    const { handler, scanner } = buildHandler();
    const out = await handler.dryRun(
      ctx([
        {
          full_name: 'Ana Pérez',
          document_type: 'cc',
          document_number: ' 100 ',
          email: ' ANA@Mail.COM ',
          phone: '300',
          plan_name: 'Mensual',
          price: '50000',
          start_date: '2026-12-01',
          end_date: '2027-01-01',
          notes: 'nota',
        },
      ]),
    );

    expect(scanner.analyzeRoster).toHaveBeenCalledTimes(1);
    expect(scanner.analyzeRoster.mock.calls[0][0]).toEqual({
      document_type: 'member_roster',
      detected_plans: [{ name: 'Mensual', price: 50000 }],
      members: [
        {
          first_name: 'Ana',
          last_name: 'Pérez',
          document_type: 'CC',
          document_number: '100',
          email: 'ana@mail.com',
          phone: '300',
          date_of_birth: null,
          gender: null,
          emergency_contact_name: null,
          emergency_contact_phone: null,
          medical_notes: 'nota',
          goals: null,
          height_cm: null,
          weight_kg: null,
          plan_name: 'Mensual',
          membership_start_date: '2026-12-01',
          membership_end_date: '2027-01-01',
          raw_row: null,
          source_row: 1,
        },
      ],
      warnings: [],
      confidence: 1,
    });

    expect(out.issues).toEqual([]);
    expect(out.duplicates).toEqual([]);
    expect(out.pending_decisions).toEqual([]);
    expect(out.rows).toEqual([
      {
        row_number: 1,
        action: 'create',
        existing_id: undefined,
        issues: [],
        data: {
          row_number: 1,
          existing_customer_id: undefined,
          first_name: 'Ana',
          last_name: 'Pérez',
          document_type: 'CC',
          document_number: '100',
          email: 'ana@mail.com',
          phone: '300',
          plan_ref_index: 0,
          status: 'active',
          period_start: '2026-12-01',
          period_end: '2027-01-01',
          medical_notes: 'nota',
        },
      },
    ]);
    expect(out.handler_meta?.commit_plans).toEqual([
      { ref_index: 0, status: 'existing', plan_id: 55, name: 'Mensual' },
    ]);
  });

  it('dryRun: an unknown plan is proposed as new (30 days, price 0 when missing) with a warning', async () => {
    const { handler } = buildHandler({
      plans: (scan) =>
        scan.detected_plans.map((_p: any, i: number) => ({ ref_index: i, status: 'new' })),
    });
    const out = await handler.dryRun(
      ctx([
        { full_name: 'Uno', plan_name: 'Trimestral', price: '90000' },
        { full_name: 'Dos', plan_name: 'Anual' },
      ]),
    );
    expect(out.handler_meta?.commit_plans).toEqual([
      { ref_index: 0, status: 'new', name: 'Trimestral', price: 90000, duration_days: 30 },
      { ref_index: 1, status: 'new', name: 'Anual', price: 0, duration_days: 30 },
    ]);
    expect(out.issues).toEqual([
      {
        row: 1,
        field: 'plan_name',
        code: 'NEW_MEMBERSHIP_PLANS',
        severity: 'warning',
        message: 'Se crearán 2 plan(es) de membresía nuevos: Trimestral, Anual.',
      },
    ]);
  });

  it('applyPage: hands plans/members/session to commitRoster and returns created with the membership id', async () => {
    const { handler, scanner } = buildHandler();
    const out = await handler.applyPage(
      SESSION,
      [prepared(1, { first_name: 'Ana', last_name: 'Pérez', plan_ref_index: 0 })],
      {} as any,
    );

    expect(scanner.commitRoster).toHaveBeenCalledTimes(1);
    expect(scanner.commitRoster).toHaveBeenCalledWith({
      plans: SESSION.handler_meta.commit_plans,
      members: [{ row_number: 1, first_name: 'Ana', last_name: 'Pérez', plan_ref_index: 0 }],
      session_id: 's-1',
      file_name: 'socios.xlsx',
      file_hash: 'hash-1',
    });
    expect(out).toEqual([
      { row: 1, status: 'created', id: 901, label: 'Ana Pérez', message: undefined },
    ]);
  });
});

// u0-06 characterization (rule C2): pins the legacy behavior; do not edit from the unit that changes this writer.
describe('u0-06 characterization — MembershipsBulkImportHandler: invalid row', () => {
  it('dryRun: missing required columns emit MISSING_REQUIRED_COLUMNS at row 1', async () => {
    const { handler } = buildHandler();
    const c = ctx([{ full_name: 'X', plan_name: 'Mensual' }]);
    c.missing_required = [['first_name', 'full_name'], ['plan_name']];
    const out = await handler.dryRun(c);
    expect(out.issues[0]).toEqual({
      row: 1,
      code: 'MISSING_REQUIRED_COLUMNS',
      severity: 'error',
      message: 'Faltan columnas obligatorias para socios: first_name o full_name, plan_name.',
    });
  });

  it('dryRun: no rows returns everything empty and does not call the scanner', async () => {
    const { handler, scanner } = buildHandler();
    const out = await handler.dryRun(ctx([]));
    expect(out).toEqual({ rows: [], issues: [], duplicates: [], pending_decisions: [] });
    expect(scanner.analyzeRoster).not.toHaveBeenCalled();
  });

  it('dryRun: scanner errors and warnings become MEMBER_INVALID/MEMBER_WARNING and the row is an error', async () => {
    const { handler } = buildHandler({
      memberExtra: (_m, i) =>
        i === 0
          ? { errors: ['Documento inválido'], warnings: ['Email sospechoso'], plan_name: 'Mensual' }
          : { plan_name: 'Mensual' },
    });
    const out = await handler.dryRun(
      ctx([
        { full_name: 'Mal', plan_name: 'Mensual' },
        { full_name: 'Bien', plan_name: 'Mensual' },
      ]),
    );
    expect(out.rows.map((r) => r.action)).toEqual(['error', 'create']);
    expect(out.rows[0].issues).toEqual([
      { row: 1, code: 'MEMBER_INVALID', severity: 'error', message: 'Documento inválido' },
      { row: 1, code: 'MEMBER_WARNING', severity: 'warning', message: 'Email sospechoso' },
    ]);
    expect(out.issues).toHaveLength(2);
  });

  it('dryRun: a row without plan emits PLAN_REQUIRED with the exact message and plan_ref_index undefined', async () => {
    const { handler } = buildHandler();
    const out = await handler.dryRun(ctx([{ full_name: 'Sin Plan' }]));
    expect(out.rows[0].action).toBe('error');
    expect(out.rows[0].data.plan_ref_index).toBeUndefined();
    expect(out.issues).toEqual([
      {
        row: 1,
        field: 'plan_name',
        code: 'PLAN_REQUIRED',
        severity: 'error',
        message: 'Falta indicar el plan de membresía del socio.',
      },
    ]);
  });

  it('applyPage: a service item error -> failed MEMBER_COMMIT_FAILED with its message (or the generic one)', async () => {
    const { handler } = buildHandler({
      commit: (dto) => ({
        results: [
          { row_number: 1, status: 'error', error: 'Cédula inválida' },
          { row_number: 2, status: 'error' },
        ],
        plan_errors: [],
      }),
    });
    const out = await handler.applyPage(
      SESSION,
      [prepared(1, { first_name: 'A' }), prepared(2, {})],
      {} as any,
    );
    expect(out).toEqual([
      { row: 1, status: 'failed', label: 'A', code: 'MEMBER_COMMIT_FAILED', message: 'Cédula inválida' },
      { row: 2, status: 'failed', label: 'Fila 2', code: 'MEMBER_COMMIT_FAILED', message: 'Error al registrar socio.' },
    ]);
  });

  it('applyPage: a row without result -> failed MEMBER_NO_RESULT', async () => {
    const { handler } = buildHandler({ commit: () => ({ results: [], plan_errors: [] }) });
    const out = await handler.applyPage(SESSION, [prepared(4, { first_name: 'Z' })], {} as any);
    expect(out).toEqual([
      {
        row: 4,
        status: 'failed',
        label: 'Z',
        code: 'MEMBER_NO_RESULT',
        message: 'Sin respuesta del servicio de membresías.',
      },
    ]);
  });

  it('applyPage: plan_errors fail every row with the exact detail', async () => {
    const { handler } = buildHandler({
      commit: () => ({
        results: [],
        plan_errors: [
          { ref_index: 0, error: 'Código duplicado' },
          { ref_index: 2, error: 'Precio inválido' },
        ],
      }),
    });
    const out = await handler.applyPage(
      SESSION,
      [prepared(1, { first_name: 'A' }), prepared(2, { first_name: 'B' })],
      {} as any,
    );
    const message =
      'No se pudo crear el plan de membresía (plan #1: Código duplicado; plan #3: Precio inválido). No se registró ningún socio.';
    expect(out).toEqual([
      { row: 1, status: 'failed', label: 'A', code: 'MEMBER_PLAN_COMMIT_FAILED', message },
      { row: 2, status: 'failed', label: 'B', code: 'MEMBER_PLAN_COMMIT_FAILED', message },
    ]);
  });
});

// u0-06 characterization (rule C2): pins the legacy behavior; do not edit from the unit that changes this writer.
describe('u0-06 characterization — MembershipsBulkImportHandler: duplicates', () => {
  const dupRows = [
    { full_name: 'Uno', plan_name: 'Mensual', document_number: 'ABC' },
    { full_name: 'Dos', plan_name: 'Mensual', document_number: ' abc ' },
  ];

  it('rule reject: BOTH rows of the group are DUPLICATE_MEMBER (error), the first one too, and the group is reported', async () => {
    const { handler } = buildHandler();
    const out = await handler.dryRun(ctx(dupRows, 'reject'));
    expect(out.rows.map((r) => r.action)).toEqual(['error', 'error']);
    expect(out.rows[0].issues.map((i) => i.code)).toEqual(['DUPLICATE_MEMBER']);
    expect(out.rows[1].issues).toEqual([
      {
        row: 2,
        field: 'document_number',
        code: 'DUPLICATE_MEMBER',
        severity: 'error',
        message: 'Documento de socio repetido en el archivo.',
      },
    ]);
    expect(out.duplicates).toHaveLength(1);
    expect(out.duplicates[0]).toEqual(
      expect.objectContaining({ field: 'document_number', rows: [1, 2] }),
    );
  });

  it('rule skip: the second row is skip with warning DUPLICATE_MEMBER_SKIPPED', async () => {
    const { handler } = buildHandler();
    const out = await handler.dryRun(ctx(dupRows, 'skip'));
    expect(out.rows.map((r) => r.action)).toEqual(['create', 'skip']);
    expect(out.rows[1].issues).toEqual([
      {
        row: 2,
        field: 'document_number',
        code: 'DUPLICATE_MEMBER_SKIPPED',
        severity: 'warning',
        message: 'Socio duplicado en el archivo; fila omitida.',
      },
    ]);
  });

  it('rule suffix behaves as skip (documents are not suffixed today)', async () => {
    const { handler } = buildHandler();
    const out = await handler.dryRun(ctx(dupRows, 'suffix'));
    expect(out.rows.map((r) => r.action)).toEqual(['create', 'skip']);
  });

  it('existing customer: the row is update with existing_customer_id/existing_id', async () => {
    const { handler } = buildHandler({
      memberExtra: () => ({ action: 'reuse', existing_customer_id: 77, plan_name: 'Mensual' }),
    });
    const out = await handler.dryRun(
      ctx([{ full_name: 'Viejo', plan_name: 'Mensual', document_number: '9' }]),
    );
    expect(out.rows[0].action).toBe('update');
    expect(out.rows[0].existing_id).toBe(77);
    expect(out.rows[0].data.existing_customer_id).toBe(77);
  });

  it('applyPage: existing customer -> updated with message; service skipped -> skipped with its error', async () => {
    const { handler } = buildHandler({
      commit: () => ({
        results: [
          { row_number: 1, status: 'success', membership_id: 910, customer_id: 77 },
          { row_number: 2, status: 'skipped', error: 'Ya tiene membresía activa' },
          { row_number: 3, status: 'success', customer_id: 303 },
        ],
        plan_errors: [],
      }),
    });
    const out = await handler.applyPage(
      SESSION,
      [
        prepared(1, { first_name: 'Viejo', existing_customer_id: 77 }),
        prepared(2, { first_name: 'Dup', existing_customer_id: 78 }),
        prepared(3, { first_name: 'Nuevo' }),
      ],
      {} as any,
    );
    expect(out).toEqual([
      {
        row: 1,
        status: 'updated',
        id: 910,
        label: 'Viejo',
        message: 'Membresía registrada para el socio existente.',
      },
      { row: 2, status: 'skipped', label: 'Dup', message: 'Ya tiene membresía activa' },
      { row: 3, status: 'created', id: 303, label: 'Nuevo', message: undefined },
    ]);
  });
});
