// El servicio real arrastra mailparser/nodemailer (no instalados en el
// worktree); para el contrato del handler basta con la clase mockeada.
jest.mock('../memberships/member-bulk-scanner.service', () => ({
  MemberBulkScannerService: class MemberBulkScannerService {},
}));

import { BulkColumnMapperService } from './services/bulk-column-mapper.service';
import { MembershipsBulkImportHandler } from './handlers/memberships-bulk-import.handler';

/**
 * Contrato real de `MemberBulkScannerService`: `ExtractedMember` usa
 * first_name/last_name (no full_name), el commit recibe `plan_ref_index` (no
 * plan_ref) y `CommitMemberResult.status` es success|error|skipped. Estos
 * tests fijan esa traducción para que no vuelva a romperse en silencio.
 */
function buildHandler(overrides: { analyze?: any; commit?: any } = {}) {
  const scanner = {
    analyzeRoster: jest.fn(
      overrides.analyze ??
        (async (scan: any) => ({
          plans: scan.detected_plans.map((p: any, i: number) => ({
            ref_index: i,
            status: 'existing',
            matched_plan_id: 55 + i,
            confidence: 100,
            candidates: [],
          })),
          members: scan.members.map((m: any, i: number) => ({
            ...m,
            row_number: m.source_row ?? i + 1,
            action: 'create',
            plan_ref: 55 + i,
            resolved_status: 'active',
            resolved_period_start: '2026-12-01',
            resolved_period_end: '2027-01-01',
            status: 'ready',
            warnings: [],
            errors: [],
          })),
          ready_count: scan.members.length,
          with_warnings_count: 0,
          with_errors_count: 0,
          global_warnings: [],
        })),
    ),
    commitRoster: jest.fn(
      overrides.commit ??
        (async (dto: any) => ({
          ready: dto.members.length,
          succeeded: dto.members.length,
          failed: 0,
          results: dto.members.map((m: any) => ({
            row_number: m.row_number,
            status: 'success',
            membership_id: 900 + m.row_number,
            customer_id: 300 + m.row_number,
          })),
          plan_errors: [],
          plans_resolved: [],
        })),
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

function ctx(rows: Array<Record<string, string>>): any {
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
    input: { uniqueness_rule: 'reject' },
  };
}

describe('MembershipsBulkImportHandler — contrato de socios', () => {
  it('reparte "nombre completo" en nombre y apellido y resuelve el plan', async () => {
    const { handler, scanner } = buildHandler();
    const out = await handler.dryRun(
      ctx([{ full_name: 'Ana María Pérez Gómez', plan_name: 'Mensual' }]),
    );

    const sent = scanner.analyzeRoster.mock.calls[0][0];
    expect(sent.members[0]).toMatchObject({
      first_name: 'Ana María',
      last_name: 'Pérez Gómez',
      plan_name: 'Mensual',
    });
    expect(out.rows[0].data).toMatchObject({
      first_name: 'Ana María',
      last_name: 'Pérez Gómez',
      plan_ref_index: 0,
      status: 'active',
    });
    expect(out.rows[0].action).toBe('create');
    expect(out.handler_meta?.commit_plans).toEqual([
      expect.objectContaining({ ref_index: 0, status: 'existing', plan_id: 55 }),
    ]);
  });

  it('respeta nombre y apellido cuando vienen en columnas separadas', async () => {
    const { handler, scanner } = buildHandler();
    await handler.dryRun(
      ctx([
        {
          first_name: 'Juan',
          last_name: 'Restrepo',
          plan_name: 'Mensual',
        },
      ]),
    );
    expect(scanner.analyzeRoster.mock.calls[0][0].members[0]).toMatchObject({
      first_name: 'Juan',
      last_name: 'Restrepo',
    });
  });

  it('marca error si la fila no trae plan (no inventa uno)', async () => {
    const { handler, scanner } = buildHandler();
    const out = await handler.dryRun(ctx([{ full_name: 'Sin Plan' }]));

    expect(scanner.analyzeRoster.mock.calls[0][0].detected_plans).toEqual([]);
    expect(out.rows[0].action).toBe('error');
    expect(out.rows[0].issues).toEqual([
      expect.objectContaining({ code: 'PLAN_REQUIRED', severity: 'error' }),
    ]);
  });

  it('salta duplicados de documento con regla "suffix"', async () => {
    const { handler } = buildHandler();
    const c = ctx([
      { full_name: 'Uno', plan_name: 'Mensual', document_number: '1' },
      { full_name: 'Dos', plan_name: 'Mensual', document_number: '1' },
    ]);
    c.input.uniqueness_rule = 'suffix';
    const out = await handler.dryRun(c);
    expect(out.rows.map((r: any) => r.action)).toEqual(['create', 'skip']);
  });

  it('apply: success→created/updated por fila y error→failed, sin desalinear', async () => {
    const { handler } = buildHandler({
      commit: async (dto: any) => ({
        ready: dto.members.length,
        succeeded: 2,
        failed: 1,
        results: [
          {
            row_number: dto.members[1].row_number,
            status: 'success',
            membership_id: 902,
            customer_id: 302,
          },
          { row_number: dto.members[0].row_number, status: 'error', error: 'Cédula inválida' },
          {
            row_number: dto.members[2].row_number,
            status: 'success',
            membership_id: 903,
            customer_id: 303,
          },
        ],
        plan_errors: [],
      }),
    });

    const out = await handler.applyPage(
      {
        session_id: 's-1',
        file_name: 'socios.xlsx',
        file_hash: 'h',
        handler_meta: { commit_plans: [] },
      } as any,
      [
        {
          row_number: 1,
          data: { row_number: 1, first_name: 'Nuevo', plan_ref_index: 0, status: 'active' },
          action: 'create',
          issues: [],
        },
        {
          row_number: 2,
          data: {
            row_number: 2,
            first_name: 'Viejo',
            existing_customer_id: 77,
            plan_ref_index: 0,
            status: 'active',
          },
          action: 'update',
          existing_id: 77,
          issues: [],
        },
        {
          row_number: 3,
          data: { row_number: 3, first_name: 'Otro', plan_ref_index: 0, status: 'active' },
          action: 'create',
          issues: [],
        },
      ],
      {} as any,
    );

    expect(out).toEqual([
      expect.objectContaining({ row: 1, status: 'failed', code: 'MEMBER_COMMIT_FAILED' }),
      expect.objectContaining({ row: 2, status: 'updated', id: 902 }),
      expect.objectContaining({ row: 3, status: 'created', id: 903 }),
    ]);
  });

  it('apply: si el plan no se pudo crear, todas las filas fallan con aviso', async () => {
    const { handler } = buildHandler({
      commit: async () => ({
        ready: 1,
        succeeded: 0,
        failed: 0,
        results: [],
        plan_errors: [{ ref_index: 0, error: 'Código duplicado' }],
      }),
    });

    const out = await handler.applyPage(
      { session_id: 's', file_name: 'f', file_hash: 'h', handler_meta: { commit_plans: [] } } as any,
      [
        {
          row_number: 5,
          data: { row_number: 5, first_name: 'Ana', plan_ref_index: 0, status: 'active' },
          action: 'create',
          issues: [],
        },
      ],
      {} as any,
    );

    expect(out).toEqual([
      expect.objectContaining({
        row: 5,
        status: 'failed',
        code: 'MEMBER_PLAN_COMMIT_FAILED',
      }),
    ]);
  });
});
