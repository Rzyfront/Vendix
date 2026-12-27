import { BadRequestException, HttpException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import {
  closeTwoStoreHarness,
  describeTwoStores,
  withTwoStores,
  type HarnessRun,
  type HarnessStore,
  type TwoStoreHarness,
} from '../../../../../../test/imports/two-store.harness';
import { ErrorCodes } from '../../../../../common/errors/error-codes';
import { VendixHttpException } from '../../../../../common/errors/vendix-http.exception';
import { ChartOfAccountsService } from '../../../accounting/chart-of-accounts/chart-of-accounts.service';
import {
  IMPORT_TARGET_PERMISSIONS,
  importHandlerPermissionProblems,
  type ImportRunItem,
  type ImportStagingRow,
} from '../../contracts/imports-contract';
import type { ApplyCtx, RevertCtx } from '../../contracts/import-target-handler.types';
import type { ImportApplyRowResult } from '../../apply/import-apply.types';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import {
  CHART_DECISION_VALUES,
  ChartCodeConflictError,
  ChartOfAccountsImportTarget,
  accountsUndoneByImport,
  normalizeChartCode,
  planChartImport,
} from './chart-of-accounts.import-target';

/**
 * u3-09 · plan de cuentas (PUC) con jerarquía, normalización y siembra
 * opcional (odd/tasks/importador-universal.md §6.2, §9.4; D9, R4, R8, D2).
 *
 * Como contador de una tienda que migra desde otro sistema (Contabilidad →
 * «Importar»), quiero subir mi plan de cuentas para que Vendix use mis códigos
 * y nombres sin crearlos uno a uno, y poder deshacer la carga durante 7 días.
 *
 * Pasos en pantalla (cuando exista la UI de O5): Importar → subir el Excel del
 * PUC → revisar las tarjetas («Se crearán 3 cuentas intermedias…», «110505 está
 * en Mapeo de cuentas…») → Cargar → Historial → «Deshacer». Lo que se ve: los
 * códigos `1.105.05` y `1105-05` quedan como `110505`; una correctora nueva
 * bajo 1592 resta del activo (crédito); al deshacer, las cuentas creadas quedan
 * inactivas, la renombrada recupera su nombre y la que ya tiene movimientos
 * queda «Ya tiene movimientos».
 *
 * The pure block runs the planner (the same function `validateRows` and
 * `applyPage` use). The Postgres block runs the REAL writer
 * (`ChartOfAccountsService.importAccountsForEntity`) and the REAL probe inside
 * the two-store harness transaction (always rolled back); it only stubs the
 * fiscal scope resolver (the entity is inserted by the spec), the mapping
 * reader (`getMappings`) and the seeder.
 */

type Acc = Parameters<typeof planChartImport>[0]['plan'] extends Map<string, infer A> ? A : never;

const acc = (code: string, extra: Partial<Acc> = {}): Acc => ({
  id: Number(code),
  code,
  name: `Cuenta ${code}`,
  parent_code: code.length <= 1 ? null : code.length === 2 ? code.slice(0, 1) : code.slice(0, code.length - 2),
  account_type: 'asset',
  nature: 'debit',
  is_active: true,
  accepts_entries: code.length >= 6,
  has_lines: false,
  mapped: [],
  undone_by_import: false,
  ...extra,
});

let nextRow = 1;
const row = (data: Record<string, unknown>, extra: Partial<ImportStagingRow> = {}): ImportStagingRow => {
  const n = nextRow++;
  return {
    id: n,
    table_id: '10',
    row_ref: `1:s1:${n + 1}`,
    row_number: n + 1,
    data,
    action: 'create',
    status: 'valid',
    issues: [],
    ...extra,
  };
};

const planOf = (accounts: Acc[]) => new Map(accounts.map((a) => [a.code, a]));

function plan(
  rows: ImportStagingRow[],
  accounts: Acc[],
  decisions: Record<string, string> = {},
) {
  return planChartImport({
    rows,
    outside: [],
    plan: planOf(accounts),
    empty_plan: accounts.length === 0,
    decisions,
  });
}

const BASE = [
  acc('1'),
  acc('11'),
  acc('1105'),
  acc('110505', { name: 'Caja general' }),
  acc('13'),
  acc('1399', { nature: 'credit', name: 'Provisiones (CR)' }),
  acc('15'),
  acc('1592', { nature: 'credit', name: 'Depreciación acumulada (CR)' }),
];

// ─── Pure contract and planner (always run) ─────────────────────────────────

describe('ChartOfAccountsImportTarget · contrato', () => {
  const target = new ChartOfAccountsImportTarget({} as never, {} as never, {} as never, {} as never, {} as never);

  it('declara los permisos de §5.5, tabla, deshacer exacto, alto impacto y el registro lo acepta', () => {
    expect(importHandlerPermissionProblems(target)).toEqual([]);
    expect(target.requiredPermission).toBe(IMPORT_TARGET_PERMISSIONS.chart_of_accounts.load);
    expect(target.revertPermission).toEqual(IMPORT_TARGET_PERMISSIONS.chart_of_accounts.revert);
    expect(target.movements).toEqual(['chart_upsert']);
    expect(target.atomicity).toBe('table');
    expect(target.undo).toBe('exact');
    expect(target.impact()).toBe('high');
    const registry = new ImportTargetRegistry();
    registry.register(target);
    expect(registry.get('chart_of_accounts')).toBe(target);
  });

  it('normaliza el código a solo dígitos: 1.105.05 y 1105-05 → 110505', () => {
    expect(normalizeChartCode('1.105.05')).toBe('110505');
    expect(normalizeChartCode('1105-05')).toBe('110505');
    expect(normalizeChartCode(' 1105 05 ')).toBe('110505');
    expect(normalizeChartCode(110505)).toBe('110505');
    expect(normalizeChartCode('11A5')).toBeNull();
    expect(normalizeChartCode('')).toBeNull();
    expect(normalizeChartCode('1'.repeat(21))).toBeNull();
  });
});

describe('planChartImport · jerarquía, tipo y naturaleza (§6.2)', () => {
  it('faltan intermedias → tarjeta «Se crearán 3 cuentas intermedias» y la fila espera la decisión', () => {
    const r = row({ code: '1.105.05.01', name: 'Caja menor' });
    const out = plan([r], [acc('1')]);
    const card = out.cards.find((c) => c.kind === 'puc_intermediate');
    expect(card?.message).toBe('Se crearán 3 cuentas intermedias: 11 Disponible, 1105 Caja, 110505 Caja General');
    expect(card).toMatchObject({ impact: 'high', details: { count: 3 } });
    expect(out.rows.get(r.id)).toMatchObject({
      action: 'create',
      data: expect.objectContaining({ code: '11050501', parent_code: '110505' }),
      issues: [expect.objectContaining({ code: 'decision_required', severity: 'warning' })],
    });
    expect(out.creates).toEqual([]);

    const created = plan([r], [acc('1')], { puc_intermediate: CHART_DECISION_VALUES.puc_intermediate.create });
    expect(created.creates.map((a) => [a.code, a.parent_code])).toEqual([
      ['11', '1'],
      ['1105', '11'],
      ['110505', '1105'],
      ['11050501', '110505'],
    ]);
    const omitted = plan([r], [acc('1')], { puc_intermediate: CHART_DECISION_VALUES.puc_intermediate.omit });
    expect(omitted.creates).toEqual([]);
    expect(omitted.rows.get(r.id)?.action).toBe('skip');
  });

  it('159240 nueva bajo 1592 sin naturaleza → asset/credit; 139910 bajo 1399 → asset/credit', () => {
    const a = row({ code: '159240', name: 'Muebles y enseres' });
    const b = row({ code: '139910', name: 'Deudores varios' });
    const out = plan([a, b], BASE);
    const created = new Map(out.creates.map((c) => [c.code, c]));
    expect(created.get('159240')).toMatchObject({ account_type: 'asset', nature: 'credit', parent_code: '1592' });
    expect(created.get('139910')).toMatchObject({ account_type: 'asset', nature: 'credit', parent_code: '1399' });
    expect(out.rows.get(a.id)?.issues).toEqual([]);
  });

  it('naturaleza del archivo contraria al padre → aviso y se usa la del padre', () => {
    const r = row({ code: '159240', name: 'Muebles', nature: 'Débito' });
    const out = plan([r], BASE, { puc_nature_conflict: CHART_DECISION_VALUES.puc_nature_conflict.use_parent });
    expect(out.creates.find((c) => c.code === '159240')?.nature).toBe('credit');
    expect(out.rows.get(r.id)?.issues).toEqual([
      expect.objectContaining({
        code: 'nature_overridden',
        severity: 'warning',
        message: '159240 viene como débito y su padre 1592 es crédito: se usa crédito.',
      }),
    ]);
  });

  it('la plantilla gana sobre el padre: 159205 (en el PUC) queda asset/credit aunque el archivo diga débito', () => {
    const r = row({ code: '159205', name: 'Construcciones', nature: 'D' });
    const out = plan([r], BASE.map((x) => (x.code === '1592' ? { ...x, nature: 'debit' as const } : x)));
    expect(out.creates.find((c) => c.code === '159205')?.nature).toBe('credit');
    expect(out.rows.get(r.id)?.issues[0]?.message).toBe('159205 viene como débito y en el PUC es crédito: se usa crédito.');
  });

  it('clases 8 y 9 se excluyen con aviso', () => {
    const r = row({ code: '8105', name: 'Bienes en poder de terceros' });
    expect(plan([r], BASE).rows.get(r.id)).toMatchObject({
      action: 'skip',
      issues: [expect.objectContaining({ code: 'memorandum_excluded', severity: 'warning' })],
    });
  });

  it('cambiar la naturaleza de una cuenta con movimientos → error de fila explicado', () => {
    const r = row({ code: '110505', name: 'Caja general', nature: 'crédito' });
    const out = plan([r], BASE.map((x) => (x.code === '110505' ? { ...x, has_lines: true } : x)));
    expect(out.rows.get(r.id)).toMatchObject({
      action: 'error',
      issues: [
        expect.objectContaining({
          field: 'nature',
          code: 'account_has_entries',
          message: 'La cuenta 110505 tiene movimientos: no se puede cambiar su naturaleza (débito → crédito).',
        }),
      ],
    });
  });

  it('sin movimientos, la misma diferencia abre puc_existing_conflict; «mantener» solo renombra', () => {
    const r = row({ code: '110505', name: 'Caja principal', nature: 'crédito' });
    const open = plan([r], BASE);
    expect(open.cards.map((c) => c.kind)).toEqual(['puc_existing_conflict']);
    expect(open.updates).toEqual([]);
    const kept = plan([r], BASE, { puc_existing_conflict: CHART_DECISION_VALUES.puc_existing_conflict.keep_existing });
    expect(kept.updates).toEqual([expect.objectContaining({ code: '110505', set: { name: 'Caja principal' } })]);
  });

  it('auxiliar bajo una hoja sin líneas ni mapeo → el padre deja de aceptar movimientos (sin tarjeta)', () => {
    const r = row({ code: '11050501', name: 'Caja menor' });
    const out = plan([r], BASE);
    expect(out.cards).toEqual([]);
    expect(out.flips).toEqual([{ account_id: 110505, code: '110505', row_id: r.id }]);
    expect(out.rows.get(r.id)?.issues).toEqual([
      expect.objectContaining({ code: 'parent_becomes_group', severity: 'warning' }),
    ]);
  });

  it('hoja con líneas → puc_leaf_with_entries; hoja mapeada → puc_leaf_mapped con confirmación escrita', () => {
    const r = row({ code: '11050501', name: 'Caja menor' });
    const withLines = plan([r], BASE.map((x) => (x.code === '110505' ? { ...x, has_lines: true } : x)));
    expect(withLines.cards.map((c) => [c.kind, c.message])).toEqual([
      ['puc_leaf_with_entries', '110505 ya tiene movimientos y el archivo le crea auxiliares'],
    ]);
    expect(withLines.flips).toEqual([]);
    const mapped = plan([r], BASE.map((x) => (x.code === '110505' ? { ...x, mapped: ['Caja general'] } : x)));
    const card = mapped.cards[0];
    expect(card.kind).toBe('puc_leaf_mapped');
    expect(card.message).toContain('110505 está en Mapeo de cuentas (Caja general) y el archivo le crea auxiliares');
    expect(card.details).toMatchObject({ typed_confirmation_for: ['create'] });
    expect(card.options.map((o) => o.value)).toEqual(['omit', 'create']);
  });

  it('una cuenta desactivada por un deshacer vuelve como update; desactivada por una persona abre reactivate_inactive', () => {
    const r = row({ code: '110505', name: 'Caja general' });
    const byUndo = plan([r], BASE.map((x) => (x.code === '110505' ? { ...x, is_active: false, undone_by_import: true } : x)));
    expect(byUndo.cards).toEqual([]);
    expect(byUndo.updates).toEqual([expect.objectContaining({ set: { is_active: true } })]);
    expect(byUndo.rows.get(r.id)?.issues[0]).toMatchObject({ code: 'reactivate', message: 'Se reactivará.' });

    const byPerson = plan([r], BASE.map((x) => (x.code === '110505' ? { ...x, is_active: false } : x)));
    expect(byPerson.cards.map((c) => [c.kind, c.message, c.options.map((o) => o.label)])).toEqual([
      ['reactivate_inactive', 'La cuenta 110505 está inactiva', ['Reactivarlas', 'Omitirlas']],
    ]);
    expect(byPerson.updates).toEqual([]);
  });

  it('desactivar por archivo una cuenta con movimientos o mapeo → error de fila', () => {
    const r = row({ code: '110505', name: 'Caja general', is_active: 'No' });
    const out = plan([r], BASE.map((x) => (x.code === '110505' ? { ...x, mapped: ['Caja general'] } : x)));
    expect(out.rows.get(r.id)?.issues[0]).toMatchObject({
      code: 'cannot_deactivate',
      message: '110505 tiene saldo o está en Mapeo de cuentas: no se puede desactivar.',
    });
  });

  it('marcar «movimiento» en una cuenta con hijas → error de fila; código repetido → error', () => {
    const a = row({ code: '1105', name: 'Caja', accepts_entries: 'Sí' });
    const b = row({ code: '1105-05', name: 'Caja general' });
    const c = row({ code: '110505', name: 'Otra' });
    const out = plan([a, b, c], BASE);
    expect(out.rows.get(a.id)?.issues[0]?.code).toBe('group_account');
    expect(out.rows.get(c.id)?.issues[0]?.code).toBe('duplicate');
  });

  it('plan vacío → puc_seed; «No cargar» omite las filas; «Sembrar» usa la plantilla en la vista previa', () => {
    const r = row({ code: '11050501', name: 'Caja menor' });
    const open = plan([r], []);
    expect(open.cards.map((c) => c.kind)).toEqual(['puc_seed']);
    expect(open.cards[0].options.map((o) => o.label)).toEqual(['Sembrar y seguir', 'No cargar las tablas contables']);
    expect(open.cards[0].options[0].description).toContain('La siembra no se deshace');
    expect(plan([r], [], { puc_seed: 'exclude' }).rows.get(r.id)?.action).toBe('skip');
    const seeded = plan([r], [], { puc_seed: 'seed' });
    expect(seeded.rows.get(r.id)?.data).toMatchObject({ parent_code: '110505' });
  });

  it('reimportar tras deshacer: los ancestros que desactivó el deshacer se reactivan como ítems de la fila', () => {
    const r = row({ code: '22050501', name: 'Proveedores nacionales A' });
    const undone = { is_active: false, undone_by_import: true };
    const accounts = [
      acc('2', { account_type: 'liability', nature: 'credit' }),
      acc('22', { account_type: 'liability', nature: 'credit', ...undone }),
      acc('2205', { account_type: 'liability', nature: 'credit', ...undone }),
      acc('220505', { account_type: 'liability', nature: 'credit', accepts_entries: false, ...undone }),
      acc('22050501', { name: 'Proveedores nacionales A', account_type: 'liability', nature: 'credit', ...undone }),
    ];
    const out = plan([r], accounts);
    expect(out.cards).toEqual([]);
    expect(out.updates).toEqual([expect.objectContaining({ code: '22050501', set: { is_active: true } })]);
    expect(out.reactivations.map((x) => [x.code, x.row_id])).toEqual([
      ['220505', r.id],
      ['2205', r.id],
      ['22', r.id],
    ]);
    expect(out.rows.get(r.id)?.issues.map((i) => i.message)).toEqual([
      'Se reactivará.',
      'Se reactivará la cuenta padre 220505.',
      'Se reactivará la cuenta padre 2205.',
      'Se reactivará la cuenta padre 22.',
    ]);
  });

  it('una cuenta nueva bajo un padre que desactivó una persona abre reactivate_inactive (Reactivar / Omitir)', () => {
    const r = row({ code: '11050501', name: 'Caja menor' });
    const accounts = BASE.map((x) => (x.code === '1105' ? { ...x, is_active: false } : x));
    const open = plan([r], accounts);
    expect(open.cards.map((c) => [c.kind, c.message])).toEqual([['reactivate_inactive', 'La cuenta 1105 está inactiva']]);
    expect(open.creates).toEqual([]);
    expect(open.flips).toEqual([]);
    expect(open.rows.get(r.id)?.issues).toContainEqual(
      expect.objectContaining({ code: 'decision_required', message: 'La cuenta padre 1105 de 11050501 está inactiva: elige en la tarjeta si se reactiva.' }),
    );
    const omitted = plan([r], accounts, { reactivate_inactive: CHART_DECISION_VALUES.reactivate_inactive.omit });
    expect(omitted.rows.get(r.id)?.action).toBe('skip');
    expect(omitted.creates).toEqual([]);
    expect(omitted.reactivations).toEqual([]);
    const reactivated = plan([r], accounts, { reactivate_inactive: CHART_DECISION_VALUES.reactivate_inactive.reactivate });
    expect(reactivated.creates.map((a) => a.code)).toEqual(['11050501']);
    expect(reactivated.reactivations).toEqual([{ account_id: 1105, code: '1105', row_id: r.id }]);
  });

  it('la confirmación escrita de las tarjetas de hoja aplica solo a la opción B; «No recibe movimientos» en una hoja nueva avisa', () => {
    const r = row({ code: '11050501', name: 'Caja menor', accepts_entries: 'No' });
    const mapped = plan([r], BASE.map((x) => (x.code === '110505' ? { ...x, mapped: ['Caja general'] } : x)));
    expect(mapped.cards[0].details).toMatchObject({ typed_confirmation_for: ['create'] });
    const free = plan([r], BASE);
    expect(free.rows.get(r.id)?.issues).toContainEqual(
      expect.objectContaining({ code: 'leaf_accepts_entries', message: '11050501 no tiene subcuentas: se crea recibiendo movimientos.' }),
    );
  });
});

describe('planChartImport · correcciones de la revisión 2', () => {
  it('desactivada por un deshacer = cadena de ítems revertidos hasta un created revertido (también tras un segundo deshacer)', () => {
    const item = (entity_id: number, id: number, action: string, revert_status: string, before: unknown = null) => ({
      entity_id,
      id,
      action,
      revert_status,
      before,
    });
    const undone = accountsUndoneByImport([
      // 1: importar → deshacer.
      item(1, 1, 'created', 'reverted'),
      // 2: importar → deshacer → reimportar (reactiva) → deshacer otra vez.
      item(2, 2, 'created', 'reverted'),
      item(2, 9, 'updated', 'reverted', { is_active: false }),
      // 3: la desactivó una persona; el importador la reactivó y se deshizo.
      item(3, 3, 'updated', 'reverted', { is_active: false }),
      // 4: el último ítem sigue vivo (no lo desactivó un deshacer).
      item(4, 4, 'created', 'reverted'),
      item(4, 10, 'updated', 'pending', { is_active: false }),
      // 5: renombrada en otra carga; se deshizo el renombre y después la creación.
      { ...item(5, 5, 'created', 'reverted'), reverted_at: new Date('2026-12-03') },
      { ...item(5, 11, 'updated', 'reverted', { name: 'Antes' }), reverted_at: new Date('2026-12-02') },
      // 6: la creación se deshizo antes que el renombre: alguien la reactivó y la desactivó en medio.
      { ...item(6, 6, 'created', 'reverted'), reverted_at: new Date('2026-12-01') },
      { ...item(6, 12, 'updated', 'reverted', { name: 'Antes' }), reverted_at: new Date('2026-12-02') },
      // 7: sin la fecha no se sabe: decide la persona.
      item(7, 7, 'created', 'reverted'),
      item(7, 13, 'updated', 'reverted', { name: 'Antes' }),
    ]);
    expect([...undone].sort()).toEqual([1, 2, 5]);
  });

  it('desactivar por archivo una cuenta con subcuentas activas → error; si el archivo también las desactiva, se permite', () => {
    const alone = row({ code: '1105', name: 'Caja', is_active: 'No' });
    const out = plan([alone], BASE);
    expect(out.rows.get(alone.id)?.issues[0]).toMatchObject({
      code: 'cannot_deactivate',
      message: '1105 tiene subcuentas activas (110505): desactívalas primero o no desactives 1105.',
    });
    expect(out.updates).toEqual([]);
    const parent = row({ code: '1105', name: 'Cuenta 1105', is_active: 'No' });
    const child = row({ code: '110505', name: 'Caja general', is_active: 'No' });
    const both = plan([parent, child], BASE);
    expect(both.updates.map((u) => [u.code, u.set])).toEqual([
      ['1105', { is_active: false }],
      ['110505', { is_active: false }],
    ]);
  });

  it('renombrar una cuenta mapeada avisa como la edición manual (mapping_notice) y la renombra', () => {
    const r = row({ code: '110505', name: 'Caja principal' });
    const out = plan([r], BASE.map((x) => (x.code === '110505' ? { ...x, mapped: ['Caja general', 'Caja general'] } : x)));
    expect(out.updates).toEqual([expect.objectContaining({ code: '110505', set: { name: 'Caja principal' } })]);
    expect(out.rows.get(r.id)?.issues).toContainEqual(
      expect.objectContaining({
        code: 'mapping_notice',
        severity: 'warning',
        message: '110505 está en Mapeo de cuentas (Caja general): esos conceptos seguirán usando esta cuenta con el nombre nuevo.',
      }),
    );
  });

  it('«Recibe movimientos» del archivo distinto en una cuenta existente sin subcuentas → aviso y no se cambia', () => {
    const r = row({ code: '110505', name: 'Caja general', accepts_entries: 'No' });
    const out = plan([r], BASE);
    expect(out.updates).toEqual([]);
    expect(out.rows.get(r.id)).toMatchObject({ action: 'skip' });
    expect(out.rows.get(r.id)?.issues).toContainEqual(
      expect.objectContaining({
        code: 'accepts_entries_kept',
        message: 'Se mantiene «Recibe movimientos» en 110505: en Vendix solo las cuentas sin subcuentas reciben movimientos.',
      }),
    );
    // Con subcuentas en el archivo, «No recibe» es justo lo que pasa: sin aviso.
    const parent = row({ code: '110505', name: 'Caja general', accepts_entries: 'No' });
    const child = row({ code: '11050501', name: 'Caja menor' });
    const grouped = plan([parent, child], BASE);
    expect(grouped.rows.get(parent.id)?.issues.map((i) => i.code)).not.toContain('accepts_entries_kept');
  });

  it('plan heredado de la organización sin plan propio → error explicado en cada fila, sin tarjeta de siembra', () => {
    const r = row({ code: '11050501', name: 'Caja menor' });
    const out = planChartImport({
      rows: [r],
      outside: [],
      plan: new Map(),
      empty_plan: true,
      inherited_plan: true,
      decisions: { puc_seed: 'seed' },
    });
    expect(out.cards).toEqual([]);
    expect(out.creates).toEqual([]);
    expect(out.rows.get(r.id)).toMatchObject({ action: 'error' });
    expect(out.rows.get(r.id)?.issues[0]).toMatchObject({
      code: 'inherited_plan',
      message:
        'Tu organización usa un plan de cuentas heredado (sin contabilidad asignada): el importador todavía no puede completarlo, así que no se carga ninguna cuenta. Para cargar el resto del archivo, deja fuera esta tabla.',
    });
  });
});

describe('planChartImport · correcciones de la revisión 3', () => {
  it('plan vacío + «Sembrar» + auxiliares bajo una hoja mapeada de la plantilla → puc_leaf_mapped en la vista previa', () => {
    const r = row({ code: '11050501', name: 'Caja menor' });
    const base = { rows: [r], outside: [], plan: new Map(), empty_plan: true, decisions: { puc_seed: 'seed' } };
    const out = planChartImport({ ...base, template_mapped: new Map([['110505', ['Pagos recibidos en efectivo']]]) });
    expect(out.cards.map((c) => c.kind)).toEqual(['puc_seed', 'puc_leaf_mapped']);
    expect(out.cards[1].message).toContain('110505 está en Mapeo de cuentas (Pagos recibidos en efectivo)');
    expect(out.rows.get(r.id)?.issues).toEqual([expect.objectContaining({ code: 'decision_required' })]);
    expect(out.creates).toEqual([]);
    const omitted = planChartImport({
      ...base,
      decisions: { puc_seed: 'seed', puc_leaf_mapped: 'omit' },
      template_mapped: new Map([['110505', ['Pagos recibidos en efectivo']]]),
    });
    expect(omitted.rows.get(r.id)?.action).toBe('skip');
  });

  it('«Activa = No» en una cuenta nueva: se crea inactiva; con una subcuenta activa en el archivo, se crea activa y avisa', () => {
    const fresh = row({ code: '139910', name: 'Deudores varios', is_active: 'No' });
    const out = plan([fresh], BASE);
    expect(out.creates.map((a) => [a.code, a.inactive])).toEqual([['139910', true]]);
    expect(out.rows.get(fresh.id)?.issues).toEqual([]);

    const group = row({ code: '139915', name: 'Otros deudores', is_active: 'No' });
    const child = row({ code: '13991501', name: 'Empleados' });
    const mixed = plan([group, child], BASE);
    expect(mixed.creates.map((a) => [a.code, a.inactive])).toEqual([['139915', false], ['13991501', false]]);
    expect(mixed.rows.get(group.id)?.issues).toContainEqual(
      expect.objectContaining({ code: 'created_active', severity: 'warning', message: '139915 tiene subcuentas activas (13991501): se crea activa.' }),
    );
  });

  it('una cuenta activa bajo otra que el archivo deja inactiva → error de fila; las dos en «No» se permiten', () => {
    const inactive = BASE.map((x) => (x.code === '1399' ? { ...x, is_active: false } : x));
    const parent = row({ code: '1399', name: 'Provisiones (CR)', is_active: 'No' });
    const child = row({ code: '139915', name: 'Otros deudores' });
    const out = plan([parent, child], inactive);
    expect(out.rows.get(child.id)).toMatchObject({ action: 'error' });
    expect(out.rows.get(child.id)?.issues).toContainEqual(
      expect.objectContaining({ code: 'parent_inactive', message: '139915 queda activa bajo 1399, que tu archivo deja inactiva: activa 1399 o desactiva 139915.' }),
    );
    expect(out.creates).toEqual([]);
    const both = plan([parent, row({ code: '139915', name: 'Otros deudores', is_active: 'No' })], BASE);
    expect(both.updates.map((u) => [u.code, u.set])).toEqual([['1399', { is_active: false }]]);
    expect(both.creates.map((a) => [a.code, a.inactive])).toEqual([['139915', true]]);
  });

  it('un padre declarado más corto que el prefijo existente: queda bajo el prefijo más cercano, con aviso', () => {
    const r = row({ code: '110510', name: 'Caja menor', parent_code: '11' });
    const out = plan([r], BASE);
    expect(out.rows.get(r.id)?.data).toMatchObject({ parent_code: '1105' });
    expect(out.rows.get(r.id)?.issues).toContainEqual(
      expect.objectContaining({ code: 'parent_by_prefix', message: '110510 viene bajo 11, pero 1105 está más cerca en la jerarquía: queda bajo 1105.' }),
    );
  });

  it('código de longitud no estándar (7 dígitos): no inventa la intermedia de 6 y avisa', () => {
    const r = row({ code: '1105001', name: 'Caja sede norte' });
    const out = plan([r], BASE);
    expect(out.cards).toEqual([]);
    expect(out.creates.map((a) => [a.code, a.parent_code])).toEqual([['1105001', '1105']]);
    expect(out.rows.get(r.id)?.issues).toContainEqual(expect.objectContaining({ code: 'nonstandard_length', severity: 'warning' }));
    const deep = plan([row({ code: '1110001', name: 'Banco sede norte' })], BASE);
    expect(deep.cards[0].message).toContain('Se creará 1 cuenta intermedia: 1110');
  });

  it('un código que llega como número decimal: si perdió un cero es error; si es un nivel del PUC, aviso', () => {
    const lost = row({ code: 1105.1, name: 'Caja' });
    const below = row({ code: '110515', name: 'Caja menor' });
    const out = plan([lost, below], BASE);
    expect(out.rows.get(lost.id)).toMatchObject({
      action: 'error',
      issues: [{ code: 'numeric_code', severity: 'error', message: expect.stringContaining('por ejemplo, 110510') }],
    });
    expect(out.creates.map((a) => [a.code, a.parent_code])).toEqual([['110515', '1105']]);
    const whole = row({ code: 1105.15, name: 'Caja' });
    expect(plan([whole], BASE).rows.get(whole.id)).toMatchObject({
      action: 'create',
      issues: [{ code: 'numeric_code', severity: 'warning', message: expect.stringContaining('se lee como 110515') }],
    });
  });
});

describe('planChartImport · lista cerrada (revisiones 4a, 4b y 4c)', () => {
  const codes = (out: ReturnType<typeof plan>, r: ImportStagingRow) => out.rows.get(r.id)?.issues.map((i) => i.code);

  it('avisa que la hoja pasa a agrupación también cuando la activa es la intermedia', () => {
    for (const is_active of ['No', undefined]) {
      const r = row({ code: '1105050101', name: 'Sede', is_active });
      const out = plan([r], BASE, { puc_intermediate: 'create' });
      expect(out.flips.map((f) => f.code)).toEqual(['110505']);
      expect(codes(out, r)).toEqual(['parent_becomes_group']);
    }
  });

  it('una cuenta nueva que está en Mapeo de cuentas y nace con subcuentas lo avisa', () => {
    const parent = row({ code: '110510', name: 'Cajas menores' });
    const child = row({ code: '11051001', name: 'Sede' });
    const run = (rows: ImportStagingRow[]) =>
      planChartImport({ rows, outside: [], plan: planOf(BASE), empty_plan: false, mapped_codes: new Map([['110510', ['Caja menor']]]), decisions: {} });
    expect(codes(run([parent, child]), parent)).toEqual(['mapped_group']);
    expect(codes(run([parent]), parent)).toEqual([]);
  });

  it('desactivar o agrupar una cuenta elegida por su código en un producto avisa', () => {
    const accounts = BASE.map((x) => (x.code === '110505' ? { ...x, used_by: ['productos'] } : x));
    const off = row({ code: '110505', name: 'Caja general', is_active: 'No' });
    expect(codes(plan([off], accounts), off)).toEqual(['used_by_code']);
    const child = row({ code: '11050501', name: 'Sede' });
    expect(codes(plan([child], accounts), child)).toEqual(['parent_becomes_group', 'used_by_code']);
  });

  it('la tarjeta de intermedias dice cuáles vienen en otra hoja del archivo', () => {
    const r = row({ code: '11100501', name: 'Ahorros' });
    const out = planChartImport({ rows: [r], outside: [], plan: planOf(BASE), empty_plan: false, other_sheet_codes: new Set(['1110']), decisions: {} });
    expect(out.cards[0].message).toMatch(/^Se crearán 2 cuentas intermedias: 1110 .*\. 1110 viene en otra hoja de tu archivo/);
  });

  it('con «Omitir» en las intermedias, la hoja de esa rama ya no pregunta', () => {
    const r = row({ code: '1105050101', name: 'Sede' });
    const accounts = BASE.map((x) => (x.code === '110505' ? { ...x, mapped: ['Caja general'] } : x));
    expect(plan([r], accounts).cards.map((c) => c.kind)).toEqual(['puc_intermediate', 'puc_leaf_mapped']);
    const omitted = plan([r], accounts, { puc_intermediate: 'omit' });
    expect(omitted.cards.map((c) => c.kind)).toEqual(['puc_intermediate']);
    expect(omitted.rows.get(r.id)?.action).toBe('skip');
  });

  it('el plan heredado dice cómo cargar el resto del archivo', () => {
    const r = row({ code: '1110', name: 'Bancos' });
    const out = planChartImport({ rows: [r], outside: [], plan: new Map(), empty_plan: true, inherited_plan: true, decisions: {} });
    expect(out.rows.get(r.id)?.issues[0].message).toContain('deja fuera esta tabla');
  });
});

describe('planChartImport · correcciones de la revisión 4', () => {
  it('una intermedia cuyo código significa otra cosa en el 2650 no toma el nombre de Vendix', () => {
    const a = row({ code: '13551501', name: 'Retención en la fuente a favor' });
    const b = row({ code: '23652001', name: 'Comisiones' });
    const out = plan([a, b], [acc('1'), acc('2', { account_type: 'liability', nature: 'credit' })], { puc_intermediate: 'create' });
    const names = new Map(out.creates.map((c) => [c.code, c.name]));
    expect(names.get('135515')).toBe('Agrupación 135515');
    expect(names.get('236520')).toBe('Agrupación 236520');
    expect(names.get('1355')).not.toContain('Agrupación');
  });

  it('un padre declarado que falta en un nivel del PUC se ofrece como intermedia; fuera de los niveles es error', () => {
    const r = row({ code: '111005', name: 'Bancos', parent_code: '1110' });
    const out = plan([r], BASE);
    expect(out.cards.map((c) => c.kind)).toEqual(['puc_intermediate']);
    expect(out.rows.get(r.id)?.action).toBe('create');
    const odd = row({ code: '1110051', name: 'Bancos', parent_code: '11100' });
    expect(plan([odd], BASE).rows.get(odd.id)?.issues).toContainEqual(expect.objectContaining({ code: 'parent_missing' }));
  });

  it('un padre que viene con error en el archivo no se propone como intermedia: la hija dice por qué no carga', () => {
    const parent = row({ code: '1110', name: '' });
    const child = row({ code: '111005', name: 'Bancos' });
    const out = plan([parent, child], BASE);
    expect(out.cards).toEqual([]);
    expect(out.rows.get(child.id)?.issues).toContainEqual(
      expect.objectContaining({ code: 'parent_error', message: 'La cuenta padre 1110 de 111005 tiene un error en el archivo.' }),
    );
    // Al cargar, el runner no entrega la fila con error: llega como contexto.
    const load = planChartImport({
      rows: [child],
      outside: [{ ...parent, status: 'error' }],
      plan: planOf(BASE),
      empty_plan: false,
      decisions: { puc_intermediate: 'create' },
    });
    expect(load.creates).toEqual([]);
    expect(load.rows.get(child.id)).toMatchObject({ action: 'error' });
  });

  it('la fila que la tarjeta de repetidas dejó fuera se omite, no es un error', () => {
    const first = row({ code: '139910', name: 'Deudores varios' });
    const again = row({ code: '1399-10', name: 'Deudores varios' }, {
      issues: [{ code: 'duplicate_in_file', message: 'Repetida', severity: 'warning' }],
    });
    const out = plan([first, again], BASE);
    expect(out.rows.get(again.id)).toMatchObject({ action: 'skip', issues: [] });
    expect(out.creates.map((c) => c.code)).toEqual(['139910']);
  });

  it('«Omitirlas» usa el valor que guarda la revisión para las cuentas inactivas', () => {
    expect(CHART_DECISION_VALUES.reactivate_inactive.omit).toBe('skip');
  });

  it('una hoja con movimientos y además mapeada nombra el mapeo en su tarjeta', () => {
    const r = row({ code: '11050501', name: 'Caja menor' });
    const out = plan([r], BASE.map((x) => (x.code === '110505' ? { ...x, has_lines: true, mapped: ['Caja general'] } : x)));
    expect(out.cards.map((c) => c.message)).toEqual([
      '110505 ya tiene movimientos, está en Mapeo de cuentas (Caja general) y el archivo le crea auxiliares',
    ]);
    expect(out.cards[0].details).toMatchObject({ typed_confirmation_for: ['create'], mapping_labels: ['Caja general'] });
  });

  it('avisa si la hoja que pasa a agrupación es la cuenta contable de un banco', () => {
    const r = row({ code: '11050501', name: 'Caja menor' });
    const bank = plan([r], BASE.map((x) => (x.code === '110505' ? { ...x, bank_linked: true } : x)));
    expect(bank.rows.get(r.id)?.issues.map((i) => i.code)).toEqual(['parent_becomes_group', 'bank_account_leaf']);
  });

  it('pasada la retención (sin `before`), lo que desactivó un deshacer se sigue reconociendo', () => {
    const base = { entity_id: 7, revert_status: 'reverted', before: null };
    expect([
      ...accountsUndoneByImport([
        { ...base, id: 1, action: 'created' },
        { ...base, id: 2, action: 'updated' },
      ]),
    ]).toEqual([7]);
    expect([...accountsUndoneByImport([{ ...base, id: 2, action: 'updated' }])]).toEqual([]);
  });

  it('la tabla entera es un solo grupo: el runner no parte la jerarquía en páginas', async () => {
    const target = new ChartOfAccountsImportTarget({} as never, {} as never, {} as never, {} as never, {} as never);
    const bad = row({ code: 'x' }, { status: 'error' });
    const many = [bad, ...Array.from({ length: 150 }, (_, i) => row({ code: String(110600 + i), name: 'x' }))];
    const groups = await target.previewTree(many);
    expect(groups).toEqual([{ head_row_id: many[1].id, group_key: many[1].row_ref, row_ids: many.slice(1).map((r) => r.id) }]);
  });
});

describe('planChartImport · una rama con dos niveles bajo la hoja', () => {
  const LEAF_KINDS = [
    ['puc_leaf_mapped', { mapped: ['Caja general'] as string[] }],
    ['puc_leaf_with_entries', { has_lines: true }],
  ] as const;
  const undone = { is_active: false, undone_by_import: true };
  /** 110505 y lo que dejó un deshacer debajo. */
  const branch = (leaf: Partial<Acc>, extra: Acc[]) => [
    ...BASE.map((x) => (x.code === '110505' ? { ...x, ...leaf } : x)),
    ...extra,
  ];

  it.each(LEAF_KINDS)('%s: reimportar tras deshacer, con «Omitir» no se reactiva ni se crea nada de la rama', (kind, leaf) => {
    const parent = row({ code: '11050501', name: 'Caja menor' });
    const child = row({ code: '1105050101', name: 'Caja menor norte' });
    const both = branch(leaf, [
      acc('11050501', { name: 'Caja menor', accepts_entries: false, ...undone }),
      acc('1105050101', { name: 'Caja menor norte', ...undone }),
    ]);
    const onlyParent = both.filter((a) => a.code !== '1105050101');
    for (const accounts of [both, onlyParent]) {
      const open = plan([parent, child], accounts);
      expect(open.cards.map((c) => [c.kind, c.details.accounts])).toEqual([[kind, ['110505']]]);
      const omitted = plan([parent, child], accounts, { [kind]: 'omit' });
      expect([parent, child].map((r) => omitted.rows.get(r.id)?.action)).toEqual(['skip', 'skip']);
      expect([omitted.creates, omitted.updates, omitted.reactivations, omitted.flips, omitted.keep_postable]).toEqual([[], [], [], [], []]);
    }
    const accepted = plan([parent, child], both, { [kind]: 'create' });
    expect(accepted.updates.map((u) => u.code)).toEqual(['11050501', '1105050101']);
    expect(accepted.flips).toEqual([]);
  });

  it.each(LEAF_KINDS)('%s: también pregunta cuando el archivo solo trae la cuenta de abajo', (kind, leaf) => {
    const child = row({ code: '1105050101', name: 'Caja menor norte' });
    const accounts = branch(leaf, [acc('11050501', { name: 'Caja menor', accepts_entries: false, ...undone })]);
    const open = plan([child], accounts);
    expect(open.cards.map((c) => c.kind)).toEqual([kind]);
    expect([open.creates, open.reactivations]).toEqual([[], []]);
    expect(open.rows.get(child.id)?.issues).toContainEqual(expect.objectContaining({ code: 'decision_required', message: expect.stringContaining('110505') }));
    const omitted = plan([child], accounts, { [kind]: 'omit' });
    expect(omitted.rows.get(child.id)?.action).toBe('skip');
    expect([omitted.creates, omitted.reactivations]).toEqual([[], []]);
    const accepted = plan([child], accounts, { [kind]: 'create' });
    expect(accepted.reactivations.map((r) => r.code)).toEqual(['11050501']);
    expect(accepted.creates.map((a) => a.code)).toEqual(['1105050101']);
    expect(accepted.flips).toEqual([]);
  });

  it('una hoja libre pasa a agrupación cuando vuelve una subcuenta como ancestro', () => {
    const child = row({ code: '1105050101', name: 'Caja menor norte' });
    const out = plan([child], branch({}, [acc('11050501', { name: 'Caja menor', accepts_entries: false, ...undone })]));
    expect(out.cards).toEqual([]);
    expect(out.reactivations.map((r) => r.code)).toEqual(['11050501']);
    expect(out.flips).toEqual([{ account_id: 110505, code: '110505', row_id: child.id }]);
    expect(out.rows.get(child.id)?.issues.map((i) => i.code)).toEqual(['parent_becomes_group', 'parent_reactivated']);
  });

  it('un auxiliar nuevo inactivo no le quita los movimientos a su cuenta padre', () => {
    const r = row({ code: '11050501', name: 'Caja menor', is_active: 'No' });
    const out = plan([r], BASE);
    expect(out.creates.map((a) => [a.code, a.inactive])).toEqual([['11050501', true]]);
    expect(out.flips).toEqual([]);
    expect(out.keep_postable).toEqual([{ account_id: 110505, code: '110505' }]);
    expect(out.rows.get(r.id)?.issues).toEqual([]);
  });

  it('una subcuenta inactiva no impide «Recibe movimientos = Sí» en su cuenta padre', () => {
    const r = row({ code: '110505', name: 'Caja general', accepts_entries: 'Sí' });
    const out = plan([r], branch({}, [acc('11050501', undone)]));
    expect(out.rows.get(r.id)).toMatchObject({ action: 'skip', issues: [] });
  });

  it('la cuenta contable de un banco no se desactiva desde el archivo', () => {
    const r = row({ code: '110505', name: 'Caja general', is_active: 'No' });
    const out = plan([r], branch({ bank_linked: true }, []));
    expect(out.rows.get(r.id)?.issues[0]).toMatchObject({
      code: 'cannot_deactivate',
      message: '110505 es la cuenta contable de una de tus cuentas bancarias: no se puede desactivar.',
    });
  });

  it('con un padre declarado lejano también se proponen las intermedias', () => {
    const r = row({ code: '11100501', name: 'Bancos', parent_code: '11' });
    const out = plan([r], BASE);
    expect(out.cards[0].message).toContain('Se crearán 2 cuentas intermedias: 1110');
    expect(out.rows.get(r.id)?.data).toMatchObject({ parent_code: '111005' });
  });

  it('una fila cuyo padre declarado no sirve arrastra a sus subcuentas ya en la vista previa', () => {
    const parent = row({ code: '1110', name: 'Bancos', parent_code: '13' });
    const child = row({ code: '111005', name: 'Bancos nacionales' });
    const out = plan([parent, child], BASE);
    expect(out.rows.get(parent.id)?.issues[0]).toMatchObject({ code: 'invalid_parent' });
    expect(out.rows.get(child.id)).toMatchObject({ action: 'error' });
    expect(out.creates).toEqual([]);
  });

  it('plan mixto: una cuenta o una intermedia que solo está en el plan heredado no se duplica (error explicado)', () => {
    const own = row({ code: '139910', name: 'Deudores varios' });
    const same = row({ code: '1110', name: 'Bancos' });
    const below = row({ code: '11200501', name: 'Ahorros' });
    const out = planChartImport({
      rows: [own, same, below],
      outside: [],
      plan: planOf(BASE),
      empty_plan: false,
      inherited_codes: new Set(['1', '1110', '112005']),
      decisions: { puc_intermediate: 'create' },
    });
    expect(out.creates.map((a) => a.code)).toEqual(['139910']);
    expect(out.cards).toEqual([]);
    expect([same, below].map((r) => out.rows.get(r.id)?.issues[0].message)).toEqual([
      expect.stringContaining('La cuenta 1110 ya está en el plan heredado'),
      expect.stringContaining('La cuenta 112005 ya está en el plan heredado'),
    ]);
  });

  it('las tarjetas de hoja con varias cuentas hablan en plural', () => {
    const rows = [row({ code: '11050501', name: 'A' }), row({ code: '11051001', name: 'B' })];
    const accounts = [...BASE, acc('110510')].map((x) => (x.code.length === 6 ? { ...x, mapped: ['Caja general'] } : x));
    expect(plan(rows, accounts).cards[0].message).toContain('110505, 110510 están en Mapeo de cuentas (Caja general) y el archivo les crea auxiliares');
  });

  it('el mismo código escrito distinto es la misma fila repetida', () => {
    const target = new ChartOfAccountsImportTarget({} as never, {} as never, {} as never, {} as never, {} as never);
    expect(target.matchKeyOf({ code: '1105.10' })).toBe(target.matchKeyOf({ code: '110510' }));
    expect(target.matchKeyOf({ code: 'x' })).toBeNull();
  });
});

describe('planChartImport · lo que de verdad pasa con cada subcuenta', () => {
  const group = { accepts_entries: false, is_active: false, undone_by_import: true };

  it('una agrupación que vuelve tras un deshacer sin sus auxiliares recibe movimientos otra vez', () => {
    const accounts = [...BASE, acc('110599', { ...group, name: 'Caja sede' }), acc('11059901', { is_active: false, undone_by_import: true })];
    for (const accepts_entries of [undefined, 'Sí', 'No']) {
      const r = row({ code: '110599', name: 'Caja sede', accepts_entries });
      const out = plan([r], accounts);
      expect(out.updates.map((u) => u.set)).toEqual([{ is_active: true, accepts_entries: true }]);
      expect(out.rows.get(r.id)?.issues.map((i) => i.code)).toEqual(['reactivate', 'leaf_again']);
    }
    // Con su auxiliar en el archivo sigue siendo agrupación.
    const both = plan([row({ code: '110599', name: 'Caja sede' }), row({ code: '11059901', name: 'Cuenta 11059901' })], accounts);
    expect(both.updates.map((u) => [u.code, u.set])).toEqual([
      ['110599', { is_active: true }],
      ['11059901', { is_active: true }],
    ]);
  });

  it('una cuenta activa sin subcuentas que no recibe movimientos: el aviso no dice que las tiene', () => {
    const r = row({ code: '1399', name: 'Provisiones (CR)', accepts_entries: 'Sí' });
    const out = plan([r], BASE);
    expect(out.updates).toEqual([]);
    expect(out.rows.get(r.id)?.issues[0].message).toBe(
      'Se mantiene «No recibe movimientos» en 1399: el importador no lo cambia en una cuenta activa; hazlo en tu plan de cuentas.',
    );
  });

  it('desactivar una rama: si la subcuenta se omite, falla o espera una tarjeta, su padre no se desactiva', () => {
    const parent = row({ code: '1105', name: 'Cuenta 1105', is_active: 'No' });
    const child = row({ code: '110505', name: 'Caja general', is_active: 'No', nature: 'crédito' });
    const omitted = plan([parent, child], BASE, { puc_existing_conflict: 'omit' });
    expect(omitted.updates).toEqual([]);
    expect(omitted.rows.get(child.id)?.action).toBe('skip');
    expect(omitted.rows.get(parent.id)).toMatchObject({ action: 'error', issues: [expect.objectContaining({ code: 'cannot_deactivate' })] });

    const waiting = plan([parent, child], BASE);
    expect(waiting.updates).toEqual([]);
    expect(waiting.rows.get(parent.id)).toMatchObject({ action: 'update', issues: [expect.objectContaining({ code: 'decision_required' })] });

    const kept = plan([parent, child], BASE, { puc_existing_conflict: 'keep_existing' });
    expect(kept.updates.map((u) => [u.code, u.set.is_active])).toEqual([['1105', false], ['110505', false]]);
  });

  it('desactivar una rama con un auxiliar usado: la vista previa dice lo mismo que la carga', () => {
    const accounts = BASE.map((x) => (x.code === '110505' ? { ...x, has_lines: true } : x));
    const top = row({ code: '11', name: 'Cuenta 11', is_active: 'No' });
    const parent = row({ code: '1105', name: 'Cuenta 1105', is_active: 'No' });
    const child = row({ code: '110505', name: 'Caja general', is_active: 'No' });
    const other = row({ code: '139910', name: 'Deudores varios' });
    const preview = plan([top, parent, child, other], accounts);
    expect([top, parent, child, other].map((r) => preview.rows.get(r.id)?.action)).toEqual(['error', 'error', 'error', 'create']);
    // La carga no recibe las filas con error: el resto entra igual.
    const failed = [top, parent, child].map((r) => ({ ...r, status: 'error' as const }));
    const loaded = planChartImport({ rows: [other], outside: failed, plan: planOf(accounts), empty_plan: false, decisions: {} });
    expect(loaded.rows.get(other.id)?.action).toBe('create');
    expect(loaded.updates).toEqual([]);
  });

  it('con la siembra elegida, desactivar una cuenta de la plantilla y su padre se permite ya en la vista previa', () => {
    const parent = row({ code: '1499', name: 'Provisiones (CR)', is_active: 'No' });
    const child = row({ code: '149905', name: 'Provisión para Obsolescencia', is_active: 'No' });
    const out = planChartImport({ rows: [parent, child], outside: [], plan: new Map(), empty_plan: true, decisions: { puc_seed: 'seed' } });
    expect([parent, child].map((r) => out.rows.get(r.id)?.action)).toEqual(['update', 'update']);
  });

  it('una subcuenta con error no cuenta como hija de una cuenta que recibe movimientos', () => {
    const parent = row({ code: '110510', name: 'Caja menor', accepts_entries: 'Sí' });
    const broken = row({ code: '11051001', name: 'Sede', parent_code: '13' });
    const out = plan([parent, broken], BASE);
    expect(out.rows.get(broken.id)?.action).toBe('error');
    expect(out.rows.get(parent.id)).toMatchObject({ action: 'create', issues: [] });
    expect(out.creates.map((a) => a.code)).toEqual(['110510']);
  });
});

describe('planChartImport · naturaleza del archivo frente a la del padre (§6.2)', () => {
  const file = () => [
    row({ code: '1599', name: 'Provisiones', nature: 'Crédito' }),
    row({ code: '159905', name: 'Provisión propiedades', nature: 'Crédito' }),
    row({ code: '159910', name: 'Provisión equipos' }),
  ];
  const natures = (out: ReturnType<typeof plan>) => out.creates.map((a) => [a.code, a.nature]);

  it('pregunta en una tarjeta y la rama espera la respuesta', () => {
    const rows = file();
    const out = plan(rows, BASE);
    expect(out.creates).toEqual([]);
    expect(out.cards).toEqual([
      expect.objectContaining({
        kind: 'puc_nature_conflict',
        impact: 'high',
        message: '2 cuentas vienen con una naturaleza distinta a la de su cuenta padre: 1599 Provisiones, 159905 Provisión propiedades',
      }),
    ]);
    for (const r of rows) expect(out.rows.get(r.id)?.issues.map((i) => i.code)).toContain('decision_required');
  });

  it('«Mantener la de mi archivo»: la correctora queda en crédito y sus subcuentas la heredan', () => {
    const rows = file();
    const out = plan(rows, BASE, { puc_nature_conflict: 'keep_file' });
    expect(natures(out)).toEqual([['1599', 'credit'], ['159905', 'credit'], ['159910', 'credit']]);
    expect(out.rows.get(rows[0].id)?.issues).toEqual([
      expect.objectContaining({ code: 'nature_from_file', message: '1599 viene como crédito y su padre 15 es débito: se usa crédito, como en tu archivo.' }),
    ]);
    // La tarjeta sigue (con su respuesta) mientras haya una diferencia.
    expect(out.cards.map((c) => c.kind)).toEqual(['puc_nature_conflict']);
  });

  it('«Usar la de la cuenta padre»: toda la rama en débito, con aviso', () => {
    expect(natures(plan(file(), BASE, { puc_nature_conflict: 'use_parent' }))).toEqual([['1599', 'debit'], ['159905', 'debit'], ['159910', 'debit']]);
  });
});

describe('planChartImport · confirmación escrita, códigos y avisos', () => {
  it('en la carga, la opción B no cubre una hoja que la tarjeta no mostró', () => {
    const accounts = [...BASE, acc('110510', { mapped: ['Caja menor'] })].map((x) => (x.code === '110505' ? { ...x, mapped: ['Caja general'] } : x));
    const seen = row({ code: '11050501', name: 'A' });
    const unseen = row({ code: '11051001', name: 'B' });
    const out = planChartImport({
      rows: [seen, unseen], outside: [], plan: planOf(accounts), empty_plan: false,
      decisions: { puc_leaf_mapped: 'create' }, confirmed: { puc_leaf_mapped: new Set(['110505']) },
    });
    expect(out.creates.map((a) => a.code)).toEqual(['11050501']);
    expect(out.rows.get(unseen.id)?.issues.map((i) => i.code)).toContain('decision_required');
  });

  it('la tarjeta con confirmación escrita lista todas sus cuentas, también pasadas 50', () => {
    const leaves = Array.from({ length: 60 }, (_, i) => acc(`1106${10 + i}`, { mapped: ['Caja'] }));
    const out = plan(leaves.map((l) => row({ code: `${l.code}01`, name: 'Aux' })), [...BASE, acc('1106'), ...leaves]);
    expect((out.cards.find((c) => c.kind === 'puc_leaf_mapped')?.details.accounts as string[]).length).toBe(60);
  });

  it('los ceros decimales de una hoja no son parte del código', () => {
    expect(['110505.0', '110505.00', '1105.0', '1105.05', '1.105.05'].map(normalizeChartCode)).toEqual(['110505', '110505', '1105', '110505', '110505']);
    const r = row({ code: '110505.0', name: 'Caja general' });
    expect(plan([r], BASE).rows.get(r.id)).toMatchObject({ data: { code: '110505' }, issues: [expect.objectContaining({ code: 'decimal_code', severity: 'warning' })] });
  });

  it('las cuentas de orden se cuentan en un solo mensaje', () => {
    const r = row({ code: '8105', name: 'Bienes' });
    const out = plan([r, row({ code: '9105', name: 'Contra' })], BASE);
    expect(out.rows.get(r.id)?.issues[0].message).toBe('Se excluyeron 2 cuentas de orden (clases 8 y 9): Vendix aún no las maneja.');
  });

  it('renombrar una cuenta mapeada cuyo código significa otra cosa en el 2650 no promete que el mapeo siga', () => {
    const r = row({ code: '236520', name: 'Comisiones' });
    const out = plan([r], [acc('2'), acc('23'), acc('2365'), acc('236520', { name: 'Retención compras', mapped: ['Retención'] })]);
    expect(out.rows.get(r.id)?.issues.find((i) => i.code === 'mapping_notice')?.message).toContain('«Partidas por clasificar»');
  });
});

describe('planChartImport · revisión del 24-dic: hojas, tarjetas y avisos', () => {
  const issuesOf = (out: ReturnType<typeof plan>, r: ImportStagingRow) => out.rows.get(r.id)?.issues.map((i) => i.code);
  const load = (rows: ImportStagingRow[], accounts: Acc[], decisions: Record<string, string>, outside: ImportStagingRow[] = [], confirmed = {}) =>
    planChartImport({ rows, outside, plan: planOf(accounts), empty_plan: false, decisions, confirmed });

  it('un grupo nuevo con todas sus subcuentas inactivas es una hoja: recibe movimientos', () => {
    const group = row({ code: '1110', name: 'Bancos', accepts_entries: 'Sí' });
    const born = plan([group, row({ code: '111005', name: 'Nacionales', is_active: 'No' })], BASE);
    expect(born.creates.map((a) => [a.code, a.leaf])).toEqual([['1110', true], ['111005', true]]);
    expect(issuesOf(born, group)).toEqual([]);
    const already = plan([row({ code: '1110', name: 'Bancos' })], [...BASE, acc('111005', { is_active: false })]);
    expect(already.creates.map((a) => [a.code, a.leaf])).toEqual([['1110', true]]);
    const active = plan([row({ code: '1110', name: 'Bancos' }), row({ code: '111005', name: 'Nacionales' })], BASE);
    expect(active.creates.map((a) => [a.code, a.leaf])).toEqual([['1110', false], ['111005', true]]);
  });

  it.each(['omit', 'create'])('«Recibe movimientos = Sí» en una hoja mapeada con auxiliares, respuesta «%s»: carga su nombre', (answer) => {
    const leaf = row({ code: '110505', name: 'Caja principal', accepts_entries: 'Sí' });
    const child = row({ code: '11050501', name: 'Caja menor' });
    const accounts = BASE.map((a) => (a.code === '110505' ? { ...a, mapped: ['Caja general'] } : a));
    const out = plan([leaf, child], accounts, { puc_leaf_mapped: answer });
    expect(out.updates).toEqual([expect.objectContaining({ code: '110505', set: { name: 'Caja principal' } })]);
    expect(out.rows.get(child.id)?.action).toBe(answer === 'omit' ? 'skip' : 'create');
  });

  it('«Sí» en una hoja libre: error si sus auxiliares se crean, no si la tarjeta de intermedias los omite', () => {
    const leaf = row({ code: '110505', name: 'Caja principal', accepts_entries: 'Sí' });
    const far = row({ code: '1105050101', name: 'Caja menor norte' });
    expect(issuesOf(plan([leaf, far], BASE, { puc_intermediate: 'create' }), leaf)).toEqual(['group_account']);
    expect(plan([leaf, far], BASE, { puc_intermediate: 'omit' }).rows.get(leaf.id)?.action).toBe('update');
  });

  it('un ancestro que desactivó un deshacer no vuelve si su propia fila tiene error', () => {
    const accounts = [...BASE, acc('1110', { is_active: false, undone_by_import: true })];
    const bad = row({ code: '1110', name: '' });
    const child = row({ code: '111005', name: 'Nacionales' });
    const preview = plan([bad, child], accounts);
    expect([preview.reactivations, preview.creates]).toEqual([[], []]);
    expect(issuesOf(preview, child)).toContain('parent_error');
    expect(load([child], accounts, {}, [{ ...bad, status: 'error' }]).reactivations).toEqual([]);
  });

  it('«No cargar las tablas contables» se respeta en la carga aunque ya haya un plan', () => {
    const r = row({ code: '110599', name: 'Otra caja' });
    const out = load([r], BASE, { puc_seed: 'exclude' });
    expect(out.rows.get(r.id)?.action).toBe('skip');
    expect(out.creates).toEqual([]);
    // En Revisar la tarjeta se retira y las filas se ven otra vez.
    expect(plan([r], BASE, { puc_seed: 'exclude' }).rows.get(r.id)?.action).toBe('create');
  });

  it('renombrar una cuenta con movimientos cuyo código significa otra cosa en el 2650 avisa', () => {
    const r = row({ code: '236520', name: 'Comisiones' });
    const accounts = (has_lines: boolean) => [acc('2'), acc('23'), acc('2365'), acc('236520', { name: 'Retención compras', has_lines })];
    expect(issuesOf(plan([r], accounts(true)), r)).toEqual(['clash_rename']);
    expect(issuesOf(plan([r], accounts(false)), r)).toEqual([]);
  });

  it('la plantilla contradice al padre y el nombre es otro → aviso; con el mismo nombre, no', () => {
    const accounts = [acc('6', { account_type: 'expense' }), acc('62', { account_type: 'expense' })];
    const other = row({ code: '6215', name: 'De materiales indirectos' });
    const out = plan([other], accounts);
    expect(out.creates[0]).toMatchObject({ code: '6215', nature: 'credit' });
    const notice = out.rows.get(other.id)?.issues[0];
    expect(notice).toMatchObject({ code: 'nature_from_template', severity: 'warning' });
    const same = row({ code: '6215', name: /«(.+?)»/.exec(notice?.message ?? '')?.[1] });
    expect(issuesOf(plan([same], accounts), same)).toEqual([]);
  });
});

describe('ChartOfAccountsImportTarget · vista previa con siembra lee los mapeos (revisión 3, M1)', () => {
  const build = (getMappings: jest.Mock) => {
    const db = {
      chart_of_accounts: { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) },
      bank_accounts: { findMany: jest.fn().mockResolvedValue([]) },
      $queryRaw: jest.fn().mockResolvedValue([]),
    };
    const prisma = { withoutScope: () => db };
    const fiscal = { findFiscalAccountingEntityId: jest.fn().mockResolvedValue(null) };
    return new ChartOfAccountsImportTarget(prisma as never, {} as never, fiscal as never, { getMappings } as never, {} as never);
  };
  const ctx = { store_id: 70, organization_id: 1, app_type: 'STORE_ADMIN' } as never;
  const rows = [row({ code: '11050501', name: 'Caja menor' })];

  it('tienda sin plan + «Sembrar y seguir»: la tarjeta puc_leaf_mapped sale ya en la vista previa (getMappings)', async () => {
    const getMappings = jest.fn().mockResolvedValue([
      { mapping_key: 'payment.received.cash', account_code: '110505', effective_account_code: null },
    ]);
    const cards = await RequestContextService.run(ctx, () =>
      build(getMappings).decisionCards({ table_id: 'x', decisions: { puc_seed: 'seed' } }, rows),
    );
    expect(cards.map((c) => c.kind)).toEqual(['puc_seed', 'puc_leaf_mapped']);
    expect(getMappings).toHaveBeenCalledWith(1, undefined, 70);
  });

  it('las páginas y las tarjetas de una misma validación comparten una sola evaluación', async () => {
    const getMappings = jest.fn().mockResolvedValue([]);
    const target = build(getMappings);
    const scope = { table_id: 'x', decisions: { puc_seed: 'seed' }, pass: new Map<string, unknown>() };
    await RequestContextService.run(ctx, async () => {
      await target.decisionCards(scope, rows);
      await target.validateRows(rows, scope);
      expect(getMappings).toHaveBeenCalledTimes(1);
      await target.validateRows([row({ code: '110599', name: 'Otra' })], scope);
    });
    expect(getMappings).toHaveBeenCalledTimes(2);
  });

  it('si el lector de mapeos falla, las hojas de la plantilla cuentan como mapeadas (falla cerrado)', async () => {
    const getMappings = jest.fn().mockRejectedValue(new Error('down'));
    const cards = await RequestContextService.run(ctx, () =>
      build(getMappings).decisionCards({ table_id: 'x', decisions: { puc_seed: 'seed' } }, rows),
    );
    expect(cards.map((c) => c.kind)).toEqual(['puc_seed', 'puc_leaf_mapped']);
  });

  it('en la carga, si el lector de mapeos falla la tabla se detiene: «Omitir» no se extiende a hojas que nadie revisó', async () => {
    const target = build(jest.fn().mockRejectedValue(new Error('down')));
    const evaluate = (confirmed?: object) =>
      (target as any).evaluate((target as any).prisma.withoutScope(), rows, [], { puc_seed: 'seed', puc_leaf_mapped: 'omit' }, { organization_id: 1, store_id: 70, accounting_entity_id: null }, confirmed);
    await expect(evaluate({})).rejects.toThrow('down');
    await expect(evaluate()).resolves.toBeDefined();
  });

  it('sin elegir la siembra no lee mapeos (solo la tarjeta puc_seed)', async () => {
    const getMappings = jest.fn();
    const cards = await RequestContextService.run(ctx, () => build(getMappings).decisionCards({ table_id: 'x' }, rows));
    expect(cards.map((c) => c.kind)).toEqual(['puc_seed']);
    expect(getMappings).not.toHaveBeenCalled();
  });
});

describe('ChartOfAccountsImportTarget · P2002 → IMPORT_TABLE_CODE_CONFLICT', () => {
  const p2002 = () =>
    new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
      code: 'P2002',
      clientVersion: 'test',
      meta: { target: 'chart_of_accounts_entity_code_uidx' },
    });

  it('un P2002 del writer se convierte en ChartCodeConflictError con la cuenta', async () => {
    const accounts = { importAccountsForEntity: jest.fn().mockRejectedValue(p2002()) };
    const target = new ChartOfAccountsImportTarget({} as never, accounts as never, {} as never, {} as never, {} as never);
    const r = row({ code: '159240', name: 'Muebles' });
    const p = plan([r], BASE);
    const tx = {
      chart_of_accounts: { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    const err = await (target as any).writeTable(tx, [r], p, 1, 25).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ChartCodeConflictError);
    expect(err.code).toBe('IMPORT_TABLE_CODE_CONFLICT');
    expect(err.account_code).toBe('159240');
    expect(err.message).toBe('Otra operación creó la cuenta 159240 a la vez; vuelve a intentar');
  });
});

describe('ChartOfAccountsImportTarget · siembra opcional solo con el seeder', () => {
  const build = (count: number, entity: number | null = 25) => {
    const seeder = { seed: jest.fn().mockResolvedValue({ accounts_processed: 412 }) };
    const countFn = jest.fn().mockResolvedValue(count);
    const audit = jest.fn().mockResolvedValue({});
    const prisma = { withoutScope: () => ({ chart_of_accounts: { count: countFn }, audit_logs: { create: audit } }) };
    const fiscal = { findFiscalAccountingEntityId: jest.fn().mockResolvedValue(entity) };
    const target = new ChartOfAccountsImportTarget(prisma as never, {} as never, fiscal as never, {} as never, seeder as never);
    return { target, seeder, countFn, audit };
  };
  const snap = { organization_id: 1, store_id: 70 };

  it('«Sembrar y seguir» con plan vacío → DefaultChartOfAccountsSeederService.seed', async () => {
    const { target, seeder } = build(0);
    await expect(target.seedChartIfDecided(snap, { puc_seed: 'seed' })).resolves.toEqual({ seeded: true, accounts_processed: 412 });
    expect(seeder.seed).toHaveBeenCalledWith({ organization_id: 1, store_id: 70 });
  });

  const job = { ...snap, user_id: 9, run_id: 5, public_id: 'run-5' };

  it('la siembra deja su rastro en auditoría con el identificador de la importación; si no siembra, no', async () => {
    const seeded = build(0);
    await seeded.target.prepareTable(job, { puc_seed: 'seed' });
    expect(seeded.audit).toHaveBeenCalledWith({
      data: expect.objectContaining({
        store_id: 70, organization_id: 1, user_id: 9, action: 'import.chart_seeded', resource: 'import_run', resource_id: 5,
        metadata: { public_id: 'run-5', accounts_processed: 412 },
      }),
    });
    const already = build(3);
    await already.target.prepareTable(job, { puc_seed: 'seed' });
    expect(already.audit).not.toHaveBeenCalled();
  });

  it('una tienda sin NIT no se reintenta como falla del servidor: cada fila dice qué falta', async () => {
    const missing = new BadRequestException({ code: 'FISCAL_SCOPE_MISSING_TAX_ID', message: 'Store tax_id is required' });
    const { target, seeder } = build(0, null);
    seeder.seed.mockRejectedValue(missing);
    await expect(target.prepareTable(job, { puc_seed: 'seed' })).resolves.toBeUndefined();
    const fiscal = { resolveAccountingEntityForFiscal: jest.fn().mockRejectedValue(missing) };
    const load = new ChartOfAccountsImportTarget({} as never, {} as never, fiscal as never, {} as never, {} as never);
    const tx = { $queryRaw: jest.fn().mockResolvedValue([{ id: 5 }]) };
    const [result] = await load.applyPage([row({ code: '11', name: 'Disponible' })], {
      tx, snapshot: job, run_public_id: '11111111-1111-1111-1111-111111111111',
    } as never);
    expect(result).toMatchObject({ status: 'error', error: { message: 'Falta el NIT de tu tienda: complétalo en la configuración fiscal y vuelve a cargar.' } });
    seeder.seed.mockRejectedValue(new Error('conexión perdida'));
    await expect(target.prepareTable(job, { puc_seed: 'seed' })).rejects.toThrow('conexión perdida');
  });

  it('si otra persona sembró entre medio, sigue con ese plan; otro rechazo no detiene la importación y lo dicen las filas', async () => {
    const { target, seeder, audit } = build(0);
    for (const error of [new VendixHttpException(ErrorCodes.CHART_ALREADY_SEEDED), new BadRequestException('Store not found')]) {
      seeder.seed.mockRejectedValueOnce(error);
      await expect(target.prepareTable(job, { puc_seed: 'seed' })).resolves.toBeUndefined();
    }
    expect(audit).not.toHaveBeenCalled();
    seeder.seed.mockRejectedValueOnce(new HttpException('lento', 429));
    await expect(target.prepareTable(job, { puc_seed: 'seed' })).rejects.toThrow('lento');

    const fiscal = { resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 25 }) };
    const load = new ChartOfAccountsImportTarget({} as never, {} as never, fiscal as never, { getMappings: async () => [] } as never, {} as never);
    const answers = [[{ id: 5 }], [{ id: 25 }], [{ kind: 'puc_seed', chosen: { value: 'seed' }, suggested: null, table_id: '10' }]];
    const tx = {
      $queryRaw: jest.fn(async () => answers.shift() ?? []),
      $executeRaw: jest.fn().mockResolvedValue(1),
      chart_of_accounts: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const [result] = await load.applyPage([row({ code: '11', name: 'Disponible' })], {
      tx, snapshot: job, run_public_id: '11111111-1111-1111-1111-111111111111',
    } as never);
    expect(result).toMatchObject({ status: 'error', error: { message: expect.stringContaining('No se pudo sembrar el PUC colombiano') } });
  });

  it('el plan heredado de la organización (sin entidad) cuenta como plan existente: no siembra', async () => {
    const { target, seeder, countFn } = build(3);
    await expect(target.seedChartIfDecided(snap, { puc_seed: 'seed' })).resolves.toEqual({ seeded: false, accounts_processed: 0 });
    expect(countFn).toHaveBeenCalledWith({
      where: { organization_id: 1, OR: [{ accounting_entity_id: 25 }, { accounting_entity_id: null }] },
    });
    expect(seeder.seed).not.toHaveBeenCalled();
  });

  it('sin decisión, «No cargar» o con plan existente no siembra', async () => {
    for (const [count, decisions] of [[0, {}], [0, { puc_seed: 'exclude' }], [5, { puc_seed: 'seed' }]] as const) {
      const { target, seeder } = build(count);
      await expect(target.seedChartIfDecided(snap, decisions)).resolves.toEqual({ seeded: false, accounts_processed: 0 });
      expect(seeder.seed).not.toHaveBeenCalled();
    }
  });
});

// ─── Postgres: real writer, real probe ──────────────────────────────────────

interface World {
  h: TwoStoreHarness;
  store: HarnessStore;
  entity: number;
  ids: Map<string, number>;
  target: ChartOfAccountsImportTarget;
  getMappings: jest.Mock;
}

async function world(h: TwoStoreHarness, mapped: Record<string, string> = {}): Promise<World> {
  const store = h.a;
  const entity = (await h.insert('accounting_entities', {
    organization_id: store.organization_id,
    store_id: store.store_id,
    scope: 'STORE',
    name: 'Contabilidad A',
  })) as number;
  const ids = new Map<string, number>();
  for (const a of BASE) {
    const id = (await h.insert('chart_of_accounts', {
      organization_id: store.organization_id,
      accounting_entity_id: entity,
      code: a.code,
      name: a.name,
      account_type: a.account_type,
      nature: a.nature,
      parent_id: a.parent_code ? (ids.get(a.parent_code) ?? null) : null,
      level: a.code.length <= 1 ? 1 : a.code.length <= 2 ? 2 : a.code.length <= 4 ? 3 : 4,
      accepts_entries: a.accepts_entries,
      is_active: true,
    })) as number;
    ids.set(a.code, id);
  }
  const prisma = { withoutScope: () => h.tx } as never;
  const service = new ChartOfAccountsService(prisma, {} as never, {} as never);
  const getMappings = jest.fn(async () =>
    Object.entries(mapped).map(([mapping_key, account_code]) => ({ mapping_key, account_code, source: 'store' })),
  );
  const fiscal = {
    findFiscalAccountingEntityId: async () => entity,
    resolveAccountingEntityForFiscal: async () => ({ id: entity }),
  };
  const target = new ChartOfAccountsImportTarget(prisma, service, fiscal as never, { getMappings } as never, {
    seed: jest.fn(),
  } as never);
  return { h, store, entity, ids, target, getMappings };
}

const ctxOf = (w: World, run: HarnessRun): ApplyCtx => ({
  tx: w.h.tx,
  snapshot: {
    run_id: run.id,
    public_id: run.public_id,
    store_id: run.store_id,
    organization_id: run.organization_id,
    user_id: w.store.user_id,
    roles: [],
    permissions: [],
    request_id: `import-run:${run.public_id}`,
  },
  run_public_id: run.public_id,
});

const dbRow = (run: HarnessRun, n: number, data: Record<string, unknown>): ImportStagingRow => ({
  id: n,
  table_id: String(run.table_id),
  row_ref: `1:s1:${n + 1}`,
  row_number: n + 1,
  data,
  action: 'create',
  status: 'valid',
  issues: [],
});

/** Raw columns (the disposable schema may lag behind `schema.prisma`). */
const mappingRows = (w: World) =>
  w.h.tx.$queryRaw<unknown[]>(Prisma.sql`
    SELECT id, mapping_key, account_id, is_active, store_id, accounting_entity_id, updated_at
    FROM accounting_account_mappings WHERE organization_id = ${w.store.organization_id} ORDER BY id`);

async function decide(w: World, run: HarnessRun, kind: string, value: string): Promise<void> {
  await w.h.insert('import_decisions', {
    run_id: run.id,
    store_id: run.store_id,
    organization_id: run.organization_id,
    table_id: run.table_id,
    kind,
    impact: 'high',
    chosen: { value },
    chosen_by: 'user',
    status: 'resolved',
  });
}

/** What the runner (u2-05) persists: every item of each result. */
async function recordItems(w: World, run: HarnessRun, results: ImportApplyRowResult[]): Promise<ImportRunItem[]> {
  const base = {
    run_id: run.id,
    store_id: run.store_id,
    organization_id: run.organization_id,
    table_id: run.table_id,
    entity: 'chart_of_accounts',
    movement: 'chart_upsert',
    undo_mode: 'exact',
    revert_status: 'pending',
    applied_at: new Date(),
  };
  for (const r of results) {
    const row_ref = `1:s1:${Number(r.row_id) + 1}`;
    for (const s of r.items ?? []) {
      await w.h.insert('import_run_items', {
        ...base,
        row_ref,
        entity_id: s.entity_id,
        action: s.action,
        before: s.before ?? null,
        after: s.after ?? null,
        after_hash: s.after_hash ?? null,
      });
    }
  }
  const found = await w.h.tx.$queryRaw<any[]>(Prisma.sql`
    SELECT * FROM import_run_items WHERE run_id = ${run.id} AND store_id = ${run.store_id} ORDER BY id`);
  return found.map((i) => ({
    ...i,
    id: Number(i.id),
    table_id: String(i.table_id),
    applied_at: new Date(i.applied_at).toISOString(),
    reverted_at: null,
  })) as ImportRunItem[];
}

async function markReverted(w: World, outcomes: { item_id: number; status: string }[]): Promise<void> {
  for (const o of outcomes.filter((x) => x.status === 'reverted')) {
    await w.h.tx.$executeRaw(Prisma.sql`UPDATE import_run_items SET revert_status = 'reverted' WHERE id = ${o.item_id}`);
  }
}

const account = async (w: World, code: string) =>
  w.h.tx.chart_of_accounts.findFirst({
    where: { organization_id: w.store.organization_id, accounting_entity_id: w.entity, code },
  });

const revertCtx = async (w: World, run: HarnessRun): Promise<RevertCtx> => ({
  tx: w.h.tx,
  revert_public_id: await w.h.createRevert(run),
  now: new Date(),
});

async function addLine(w: World, accountId: number): Promise<number> {
  const period = (await w.h.insert('fiscal_periods', {
    organization_id: w.store.organization_id,
    accounting_entity_id: w.entity,
    name: 'P',
    start_date: new Date('2026-01-01'),
    end_date: new Date('2026-12-31'),
  })) as number;
  const entry = (await w.h.insert('accounting_entries', {
    organization_id: w.store.organization_id,
    accounting_entity_id: w.entity,
    fiscal_period_id: period,
    entry_date: new Date(),
  })) as number;
  await w.h.insert('accounting_entry_lines', { entry_id: entry, account_id: accountId, debit_amount: 10, credit_amount: 0 });
  return entry;
}

describeTwoStores('ChartOfAccountsImportTarget · Postgres (writer y sonda reales)', () => {
  afterAll(() => closeTwoStoreHarness());

  const asStore = <T>(w: World, fn: () => Promise<T>) =>
    RequestContextService.run(
      { store_id: w.store.store_id, organization_id: w.store.organization_id, app_type: 'STORE_ADMIN' } as never,
      fn,
    );

  it('validateRows normaliza 1.105.05 y 1105-05 a 110505 y avisa de 3 intermedias', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const run = await h.createRun(w.store);
      for (const raw of ['1.105.05', '1105-05']) {
        const [v] = await asStore(w, () => w.target.validateRows([dbRow(run, 1, { code: raw, name: 'Caja general' })], { table_id: String(run.table_id) }));
        expect(v).toMatchObject({ action: 'skip', status: 'valid', existing_id: w.ids.get('110505'), data: expect.objectContaining({ code: '110505' }) });
      }
      const rows = [dbRow(run, 2, { code: '2.205.05.01', name: 'Proveedores nacionales A' })];
      await h.insert('chart_of_accounts', {
        organization_id: w.store.organization_id, accounting_entity_id: w.entity, code: '2', name: 'Pasivo',
        account_type: 'liability', nature: 'credit', level: 1,
      });
      const cards = await asStore(w, () => w.target.decisionCards({ table_id: String(run.table_id) }, rows));
      expect(cards.map((c) => c.message)).toEqual([
        'Se crearán 3 cuentas intermedias: 22 Proveedores, 2205 Proveedores Nacionales, 220505 Proveedores Nacionales',
      ]);
    });
  });

  it('auxiliares bajo una hoja sin líneas: el padre deja de aceptar movimientos (ítem updated) y el deshacer lo restaura', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const run = await h.createRun(w.store);
      const rows = [
        dbRow(run, 1, { code: '11050501', name: 'Caja menor' }),
        dbRow(run, 2, { code: '11050502', name: 'Caja cafetería' }),
      ];
      const results = await w.target.applyPage(rows, ctxOf(w, run));
      expect(results.map((r) => r.status)).toEqual(['created', 'created']);
      expect(results[0].items).toEqual([
        expect.objectContaining({ action: 'created', entity_id: results[0].entity_id, before: null }),
        expect.objectContaining({ action: 'updated', entity_id: w.ids.get('110505'), before: { accepts_entries: true }, after: { accepts_entries: false } }),
      ]);
      expect(await account(w, '110505')).toMatchObject({ accepts_entries: false });
      expect(await account(w, '11050501')).toMatchObject({ accepts_entries: true, nature: 'debit', level: 5, parent_id: w.ids.get('110505') });

      const items = await recordItems(w, run, results);
      const outcomes = await w.target.revert(items, [], await revertCtx(w, run));
      expect(outcomes.map((o) => o.status)).toEqual(['reverted', 'reverted', 'reverted']);
      expect(await account(w, '110505')).toMatchObject({ accepts_entries: true, is_active: true });
      expect(await account(w, '11050501')).toMatchObject({ is_active: false });
      expect(await account(w, '11050502')).toMatchObject({ is_active: false });
    });
  });

  it('hoja con líneas → puc_leaf_with_entries y la fila no se escribe sin decisión', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      await addLine(w, w.ids.get('110505') as number);
      const run = await h.createRun(w.store);
      const rows = [dbRow(run, 1, { code: '11050501', name: 'Caja menor' })];
      const cards = await asStore(w, () => w.target.decisionCards({ table_id: String(run.table_id) }, rows));
      expect(cards.map((c) => c.kind)).toEqual(['puc_leaf_with_entries']);
      const [r] = await w.target.applyPage(rows, ctxOf(w, run));
      expect(r).toMatchObject({ status: 'error', error: expect.objectContaining({ code: 'IMPORT_ROW_INVALID' }) });
      expect(await account(w, '11050501')).toBeNull();
      expect(await account(w, '110505')).toMatchObject({ accepts_entries: true });
    });
  });

  it('110505 mapeada sin líneas + auxiliares → puc_leaf_mapped; A los omite; B los crea y 110505 sigue imputable; ningún mapeo cambia', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h, { 'cash.general': '110505' });
      await h.insert('accounting_account_mappings', {
        organization_id: w.store.organization_id,
        store_id: w.store.store_id,
        accounting_entity_id: w.entity,
        mapping_key: 'cash.general',
        account_id: w.ids.get('110505') as number,
      });
      const mappingsBefore = await mappingRows(w);
      const rowsOf = (run: HarnessRun) => [
        dbRow(run, 1, { code: '11050501', name: 'Caja menor' }),
        dbRow(run, 2, { code: '11050502', name: 'Caja cafetería' }),
      ];

      const preview = await h.createRun(w.store);
      const cards = await asStore(w, () => w.target.decisionCards({ table_id: String(preview.table_id) }, rowsOf(preview)));
      expect(cards.map((c) => [c.kind, c.details.typed_confirmation_for])).toEqual([['puc_leaf_mapped', ['create']]]);

      const runA = await h.createRun(w.store);
      await decide(w, runA, 'puc_leaf_mapped', CHART_DECISION_VALUES.puc_leaf_mapped.omit);
      const a = await w.target.applyPage(rowsOf(runA), ctxOf(w, runA));
      expect(a.map((r) => r.status)).toEqual(['skipped', 'skipped']);
      expect(await account(w, '11050501')).toBeNull();

      const runB = await h.createRun(w.store);
      await decide(w, runB, 'puc_leaf_mapped', CHART_DECISION_VALUES.puc_leaf_mapped.create);
      const b = await w.target.applyPage(rowsOf(runB), ctxOf(w, runB));
      expect(b.map((r) => r.status)).toEqual(['created', 'created']);
      expect(b.flatMap((r) => r.items ?? []).map((i) => i.action)).toEqual(['created', 'created']);
      expect(await account(w, '11050501')).toMatchObject({ is_active: true, parent_id: w.ids.get('110505') });
      expect(await account(w, '110505')).toMatchObject({ accepts_entries: true });

      const mappingsAfter = await mappingRows(w);
      expect(mappingsAfter).toEqual(mappingsBefore);
      expect(w.getMappings).toHaveBeenCalledWith(w.store.organization_id, undefined, w.store.store_id);
    });
  });

  it('deshacer: 3 creadas → inactivas; 1 renombrada → nombre anterior; 1 creada con líneas posteriores → used_downstream', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const run = await h.createRun(w.store);
      const rows = [
        dbRow(run, 1, { code: '159240', name: 'Muebles y enseres' }),
        dbRow(run, 2, { code: '159245', name: 'Equipo de oficina' }),
        dbRow(run, 3, { code: '139910', name: 'Deudores varios' }),
        dbRow(run, 4, { code: '139915', name: 'Otros deudores' }),
        dbRow(run, 5, { code: '110505', name: 'Caja principal' }),
      ];
      const results = await w.target.applyPage(rows, ctxOf(w, run));
      expect(results.map((r) => r.status)).toEqual(['created', 'created', 'created', 'created', 'updated']);
      expect(results[4].items).toEqual([expect.objectContaining({ before: { name: 'Caja general' }, after: { name: 'Caja principal' } })]);
      expect(await account(w, '159240')).toMatchObject({ account_type: 'asset', nature: 'credit' });
      expect(await account(w, '139910')).toMatchObject({ account_type: 'asset', nature: 'credit' });

      const used = (await account(w, '139915'))!.id;
      const entry = await addLine(w, used);
      const items = await recordItems(w, run, results);
      const later = await w.target.laterActivity(items, await revertCtx(w, run));
      expect(later).toEqual([
        expect.objectContaining({ reason: 'used_downstream', ref: { ref_table: 'accounting_entries', ref_id: entry } }),
      ]);
      // The undo takes the plan lock (`puc:<entity>`) before its guards read.
      const lock = jest.spyOn(w.target as never as { lockPlan: () => Promise<void> }, 'lockPlan');
      const probe = jest.spyOn(w.target, 'laterActivity');
      const outcomes = await w.target.revert(items, [], await revertCtx(w, run));
      expect(lock).toHaveBeenCalledWith(w.h.tx, w.store.organization_id, w.entity);
      expect(lock.mock.invocationCallOrder[0]).toBeLessThan(probe.mock.invocationCallOrder[0]);
      lock.mockRestore();
      probe.mockRestore();
      expect(outcomes.map((o) => [o.status, o.reason ?? null])).toEqual([
        ['reverted', null],
        ['reverted', null],
        ['reverted', null],
        ['blocked', 'used_downstream'],
        ['reverted', null],
      ]);
      for (const code of ['159240', '159245', '139910']) expect(await account(w, code)).toMatchObject({ is_active: false });
      expect(await account(w, '139915')).toMatchObject({ is_active: true });
      expect(await account(w, '110505')).toMatchObject({ name: 'Caja general' });
    });
  });

  it('el deshacer de un renombre editado después queda changed_after_import', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const run = await h.createRun(w.store);
      const results = await w.target.applyPage([dbRow(run, 1, { code: '110505', name: 'Caja principal' })], ctxOf(w, run));
      const items = await recordItems(w, run, results);
      await h.tx.chart_of_accounts.update({ where: { id: w.ids.get('110505') }, data: { name: 'Caja editada a mano' } });
      const [o] = await w.target.revert(items, [], await revertCtx(w, run));
      expect(o).toMatchObject({ status: 'blocked', reason: 'changed_after_import' });
      expect(await account(w, '110505')).toMatchObject({ name: 'Caja editada a mano' });
    });
  });

  it('importar PUC → deshacer → reimportar: las cuentas se reactivan (update is_active=true) y quedan imputables para el saldo inicial', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const rowsOf = (run: HarnessRun) => [
        dbRow(run, 1, { code: '11050501', name: 'Caja menor' }),
        dbRow(run, 2, { code: '159240', name: 'Muebles y enseres' }),
      ];
      const first = await h.createRun(w.store);
      const loaded = await w.target.applyPage(rowsOf(first), ctxOf(w, first));
      const items = await recordItems(w, first, loaded);
      await markReverted(w, await w.target.revert(items, [], await revertCtx(w, first)));
      expect(await account(w, '11050501')).toMatchObject({ is_active: false });

      const second = await h.createRun(w.store);
      const [v] = await asStore(w, () => w.target.validateRows(rowsOf(second).slice(0, 1), { table_id: String(second.table_id) }));
      expect(v).toMatchObject({ action: 'update' });
      expect(v.issues.map((i) => i.message)).toEqual([
        'Se reactivará.',
        '110505 dejará de aceptar movimientos: sus auxiliares los reciben.',
      ]);
      const again = await w.target.applyPage(rowsOf(second), ctxOf(w, second));
      expect(again.map((r) => [r.status, r.items?.[0].before, r.items?.[0].after])).toEqual([
        ['updated', { is_active: false }, { is_active: true }],
        ['updated', { is_active: false }, { is_active: true }],
      ]);
      // What `importEntries` requires of an account (u3-10, `:977`): active and postable.
      expect(await account(w, '11050501')).toMatchObject({ is_active: true, accepts_entries: true });
      expect(await account(w, '159240')).toMatchObject({ is_active: true, accepts_entries: true });
      // The undo gave 110505 its movements back; the reactivated child turns
      // it into a group account again, as a reversible item of that row.
      expect(again[0].items?.slice(1)).toEqual([
        expect.objectContaining({ action: 'updated', entity_id: w.ids.get('110505'), after: { accepts_entries: false } }),
      ]);
      expect(await account(w, '110505')).toMatchObject({ accepts_entries: false });
    });
  });

  it('reimportar tras deshacer reactiva también las intermedias que creó el importador, y deshacer otra vez las desactiva', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      await h.insert('chart_of_accounts', {
        organization_id: w.store.organization_id, accounting_entity_id: w.entity, code: '2', name: 'Pasivo',
        account_type: 'liability', nature: 'credit', level: 1,
      });
      const rowsOf = (run: HarnessRun) => [dbRow(run, 1, { code: '2.205.05.01', name: 'Proveedores nacionales A' })];
      const first = await h.createRun(w.store);
      await decide(w, first, 'puc_intermediate', CHART_DECISION_VALUES.puc_intermediate.create);
      const loaded = await w.target.applyPage(rowsOf(first), ctxOf(w, first));
      const codes = new Map((await h.tx.chart_of_accounts.findMany({ where: { accounting_entity_id: w.entity } })).map((a) => [a.id, a.code]));
      expect(loaded[0].items?.slice(1).map((s) => [s.action, codes.get(s.entity_id)])).toEqual([
        ['created', '22'],
        ['created', '2205'],
        ['created', '220505'],
      ]);
      await markReverted(w, await w.target.revert(await recordItems(w, first, loaded), [], await revertCtx(w, first)));
      for (const code of ['22', '2205', '220505', '22050501']) expect(await account(w, code)).toMatchObject({ is_active: false });

      const second = await h.createRun(w.store);
      const cards = await asStore(w, () => w.target.decisionCards({ table_id: String(second.table_id) }, rowsOf(second)));
      expect(cards).toEqual([]);
      const again = await w.target.applyPage(rowsOf(second), ctxOf(w, second));
      expect(again[0]).toMatchObject({ status: 'updated', items: expect.arrayContaining([expect.objectContaining({ entity_id: again[0].entity_id, before: { is_active: false }, after: { is_active: true } })]) });
      expect(again[0].items?.slice(1).map((s) => [s.action, codes.get(s.entity_id), s.before, s.after])).toEqual([
        ['updated', '220505', { is_active: false }, { is_active: true }],
        ['updated', '2205', { is_active: false }, { is_active: true }],
        ['updated', '22', { is_active: false }, { is_active: true }],
      ]);
      for (const code of ['22', '2205', '220505', '22050501']) expect(await account(w, code)).toMatchObject({ is_active: true });

      const outcomes = await w.target.revert(await recordItems(w, second, again), [], await revertCtx(w, second));
      expect(outcomes.map((o) => o.status)).toEqual(['reverted', 'reverted', 'reverted', 'reverted']);
      for (const code of ['22', '2205', '220505', '22050501']) expect(await account(w, code)).toMatchObject({ is_active: false });

      // Third load after the second undo: still an importer undo, no card.
      await markReverted(w, outcomes);
      const third = await h.createRun(w.store);
      expect(await asStore(w, () => w.target.decisionCards({ table_id: String(third.table_id) }, rowsOf(third)))).toEqual([]);
      const thirdLoad = await w.target.applyPage(rowsOf(third), ctxOf(w, third));
      expect(thirdLoad[0].status).toBe('updated');
      for (const code of ['22', '2205', '220505', '22050501']) expect(await account(w, code)).toMatchObject({ is_active: true });
    });
  });

  it('deshacer una reactivación cuya cuenta ya tiene líneas → used_downstream y la cuenta y su padre siguen como están', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const rowsOf = (run: HarnessRun) => [dbRow(run, 1, { code: '11050501', name: 'Caja menor' })];
      const first = await h.createRun(w.store);
      const loaded = await w.target.applyPage(rowsOf(first), ctxOf(w, first));
      await markReverted(w, await w.target.revert(await recordItems(w, first, loaded), [], await revertCtx(w, first)));

      const second = await h.createRun(w.store);
      const again = await w.target.applyPage(rowsOf(second), ctxOf(w, second));
      const child = (await account(w, '11050501'))!.id;
      const entry = await addLine(w, child);
      const items = await recordItems(w, second, again);
      const outcomes = await w.target.revert(items, [], await revertCtx(w, second));
      const byEntity = new Map(items.map((i, n) => [i.entity_id, outcomes[n]]));
      expect(byEntity.get(child)).toMatchObject({ status: 'blocked', reason: 'used_downstream', ref: { ref_table: 'accounting_entries', ref_id: entry } });
      expect(byEntity.get(w.ids.get('110505') as number)).toMatchObject({ status: 'blocked', reason: 'used_downstream' });
      expect(await account(w, '11050501')).toMatchObject({ is_active: true });
      expect(await account(w, '110505')).toMatchObject({ accepts_entries: false });
    });
  });

  it('el padre no vuelve a aceptar movimientos si una persona le creó otra subcuenta después', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const run = await h.createRun(w.store);
      const results = await w.target.applyPage([dbRow(run, 1, { code: '11050501', name: 'Caja menor' })], ctxOf(w, run));
      const manual = (await h.insert('chart_of_accounts', {
        organization_id: w.store.organization_id, accounting_entity_id: w.entity, code: '11050599', name: 'Caja a mano',
        account_type: 'asset', nature: 'debit', level: 5, parent_id: w.ids.get('110505')!, accepts_entries: true, is_active: true,
      })) as number;
      const items = await recordItems(w, run, results);
      const outcomes = await w.target.revert(items, [], await revertCtx(w, run));
      expect(outcomes.map((o) => [o.status, o.reason ?? null, o.ref ?? null])).toEqual([
        ['reverted', null, null],
        ['blocked', 'used_downstream', { ref_table: 'chart_of_accounts', ref_id: manual }],
      ]);
      expect(await account(w, '11050501')).toMatchObject({ is_active: false });
      expect(await account(w, '110505')).toMatchObject({ accepts_entries: false });
    });
  });

  it('una cuenta creada que ya está en Mapeo de cuentas no se desactiva (se lee con getMappings, nunca con SQL)', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h, { 'fixed.depreciation': '159240' });
      const run = await h.createRun(w.store);
      const results = await w.target.applyPage([dbRow(run, 1, { code: '159240', name: 'Muebles y enseres' })], ctxOf(w, run));
      const items = await recordItems(w, run, results);
      w.getMappings.mockClear();
      const [o] = await w.target.revert(items, [], await revertCtx(w, run));
      expect(o).toMatchObject({ status: 'blocked', reason: 'used_downstream' });
      expect(w.getMappings).toHaveBeenCalledWith(w.store.organization_id, undefined, w.store.store_id);
      expect(await account(w, '159240')).toMatchObject({ is_active: true });
    });
  });

  it('el deshacer de un renombre se aplica aunque una subcuenta creada quede viva por sus líneas', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const run = await h.createRun(w.store);
      const results = await w.target.applyPage(
        [dbRow(run, 1, { code: '1105', name: 'Caja y efectivo' }), dbRow(run, 2, { code: '11050501', name: 'Caja menor' })],
        ctxOf(w, run),
      );
      await addLine(w, (await account(w, '11050501'))!.id);
      const items = await recordItems(w, run, results);
      const outcomes = await w.target.revert(items, [], await revertCtx(w, run));
      expect(items.map((i, n) => [i.action, i.before, outcomes[n].status, outcomes[n].reason ?? null])).toEqual([
        ['updated', { name: 'Cuenta 1105' }, 'reverted', null],
        ['created', null, 'blocked', 'used_downstream'],
        ['updated', { accepts_entries: true }, 'blocked', 'used_downstream'],
      ]);
      expect(await account(w, '1105')).toMatchObject({ name: 'Cuenta 1105' });
      expect(await account(w, '110505')).toMatchObject({ accepts_entries: false });
    });
  });

  it('renombrar y volver de agrupación la misma cuenta en un run deja UN ítem updated con ambos campos', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const run = await h.createRun(w.store);
      const results = await w.target.applyPage(
        [dbRow(run, 1, { code: '110505', name: 'Caja principal' }), dbRow(run, 2, { code: '11050501', name: 'Caja menor' })],
        ctxOf(w, run),
      );
      expect(results[0]).toMatchObject({
        status: 'updated',
        items: [
          {
            before: { name: 'Caja general', accepts_entries: true },
            after: { name: 'Caja principal', accepts_entries: false },
          },
        ],
      });
      expect(results[1].items?.map((i) => i.action)).toEqual(['created']);
      const items = await recordItems(w, run, results);
      const outcomes = await w.target.revert(items, [], await revertCtx(w, run));
      expect(outcomes.map((o) => o.status)).toEqual(['reverted', 'reverted']);
      expect(await account(w, '110505')).toMatchObject({ name: 'Caja general', accepts_entries: true });
      expect(await account(w, '11050501')).toMatchObject({ is_active: false });
    });
  });

  it('lo que guarda la vista previa se puede cargar: padre, tipo y naturaleza siguen como los dio el archivo', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const run = await h.createRun(w.store);
      const rows = [
        dbRow(run, 1, { code: '1.110.05', name: 'Bancos' }),
        dbRow(run, 2, { code: '159240', name: 'Muebles', nature: 'Débito' }),
      ];
      const seen = await asStore(w, () => w.target.validateRows(rows, { table_id: String(run.table_id), decisions: { puc_intermediate: 'create' } }));
      expect(seen.map((v) => v.data)).toEqual([
        { code: '111005', name: 'Bancos' },
        { code: '159240', name: 'Muebles', nature: 'Débito' },
      ]);
      await decide(w, run, 'puc_intermediate', 'create');
      const stored = rows.map((r, i) => ({ ...r, data: seen[i].data as Record<string, unknown> }));
      await decide(w, run, 'puc_nature_conflict', CHART_DECISION_VALUES.puc_nature_conflict.use_parent);
      const results = await w.target.applyPage(stored, ctxOf(w, run));
      expect(results.map((r) => r.status)).toEqual(['created', 'created']);
      expect(await account(w, '111005')).toMatchObject({ parent_id: (await account(w, '1110'))!.id });
      expect(await account(w, '159240')).toMatchObject({ nature: 'credit' });
    });
  });

  it('«Activa = No» crea la cuenta inactiva', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const run = await h.createRun(w.store);
      const [r] = await w.target.applyPage([dbRow(run, 1, { code: '139910', name: 'Deudores varios', is_active: 'No' })], ctxOf(w, run));
      expect(r.items).toEqual([expect.objectContaining({ after: expect.objectContaining({ is_active: false }) })]);
      expect(await account(w, '139910')).toMatchObject({ is_active: false });
    });
  });

  it('un mapeo por defecto que nadie guardó no retiene el deshacer', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      w.getMappings.mockResolvedValue([{ mapping_key: 'fixed.depreciation', account_code: '159240', source: 'default' }]);
      const run = await h.createRun(w.store);
      const items = await recordItems(w, run, await w.target.applyPage([dbRow(run, 1, { code: '159240', name: 'Muebles' })], ctxOf(w, run)));
      const [o] = await w.target.revert(items, [], await revertCtx(w, run));
      expect(o.status).toBe('reverted');
    });
  });

  it('una subcuenta inactiva no retiene el deshacer de su cuenta padre', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const run = await h.createRun(w.store);
      const results = await w.target.applyPage([dbRow(run, 1, { code: '159240', name: 'Muebles' })], ctxOf(w, run));
      const items = await recordItems(w, run, results);
      await h.insert('chart_of_accounts', {
        organization_id: w.store.organization_id, accounting_entity_id: w.entity, code: '15924001', name: 'Ya deshecha',
        account_type: 'asset', nature: 'credit', level: 5, parent_id: results[0].entity_id!, accepts_entries: true, is_active: false,
      });
      const [o] = await w.target.revert(items, [], await revertCtx(w, run));
      expect(o.status).toBe('reverted');
    });
  });

  it('una cuenta creada y editada después a mano → changed_after_import', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const run = await h.createRun(w.store);
      const results = await w.target.applyPage([dbRow(run, 1, { code: '159240', name: 'Muebles' })], ctxOf(w, run));
      const items = await recordItems(w, run, results);
      await h.tx.chart_of_accounts.update({ where: { id: results[0].entity_id as number }, data: { name: 'Editada a mano' } });
      const [o] = await w.target.revert(items, [], await revertCtx(w, run));
      expect(o).toMatchObject({ status: 'blocked', reason: 'changed_after_import' });
      expect(await account(w, '159240')).toMatchObject({ is_active: true });
    });
  });

  it('deshacer una reactivación cuya cuenta ya usa un banco → used_downstream', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const rowsOf = (run: HarnessRun) => [dbRow(run, 1, { code: '11050501', name: 'Caja menor' })];
      const first = await h.createRun(w.store);
      const loaded = await w.target.applyPage(rowsOf(first), ctxOf(w, first));
      await markReverted(w, await w.target.revert(await recordItems(w, first, loaded), [], await revertCtx(w, first)));
      const second = await h.createRun(w.store);
      const again = await w.target.applyPage(rowsOf(second), ctxOf(w, second));
      await h.insert('bank_accounts', {
        organization_id: w.store.organization_id, store_id: w.store.store_id, name: 'Banco', bank_name: 'Banco',
        account_number: `cta-${second.id}`, chart_account_id: again[0].entity_id!,
      });
      const items = await recordItems(w, second, again);
      const outcomes = await w.target.revert(items, [], await revertCtx(w, second));
      const mine = outcomes[items.findIndex((i) => i.entity_id === again[0].entity_id)];
      expect(mine).toMatchObject({ status: 'blocked', reason: 'used_downstream', ref: expect.objectContaining({ ref_table: 'bank_accounts' }) });
      expect(await account(w, '11050501')).toMatchObject({ is_active: true });
    });
  });

  it('deshacer una desactivación bajo un padre que alguien cambió: no queda activa bajo un padre inactivo', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const run = await h.createRun(w.store);
      const file = [dbRow(run, 1, { code: '1105', name: 'Caja y bancos', is_active: 'No' }), dbRow(run, 2, { code: '110505', name: 'Caja general', is_active: 'No' })];
      const items = await recordItems(w, run, await w.target.applyPage(file, ctxOf(w, run)));
      expect(await account(w, '110505')).toMatchObject({ is_active: false });
      const rename = (name: string) => h.tx.chart_of_accounts.update({ where: { id: w.ids.get('1105') as number }, data: { name } });
      await rename('Otro nombre');
      const outcomes = await w.target.revert(items, [], await revertCtx(w, run));
      expect(outcomes.map((o) => [o.status, o.reason])).toEqual([
        ['blocked', 'changed_after_import'],
        ['blocked', 'changed_after_import'],
      ]);
      expect(await account(w, '110505')).toMatchObject({ is_active: false });

      // Sin cambios de por medio vuelven las dos, el padre primero.
      await rename('Caja y bancos');
      const back = await w.target.revert(items, [], await revertCtx(w, run));
      expect(back.map((o) => o.status)).toEqual(['reverted', 'reverted']);
      expect([(await account(w, '1105'))?.is_active, (await account(w, '110505'))?.is_active]).toEqual([true, true]);
    });
  });

  it('una entidad contable de otra organización no toma el lock ni escribe', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const foreignEntity = (await h.insert('accounting_entities', {
        organization_id: h.b.organization_id, store_id: h.b.store_id, scope: 'STORE', name: 'Contabilidad B',
      })) as number;
      const run = await h.createRun(w.store);
      const target = new ChartOfAccountsImportTarget(
        { withoutScope: () => h.tx } as never,
        new ChartOfAccountsService({ withoutScope: () => h.tx } as never, {} as never, {} as never),
        { resolveAccountingEntityForFiscal: async () => ({ id: foreignEntity }) } as never,
        { getMappings: async () => [] } as never,
        { seed: jest.fn() } as never,
      );
      await expect(target.applyPage([dbRow(run, 1, { code: '159240', name: 'Muebles' })], ctxOf(w, run))).rejects.toThrow(
        `accounting entity ${foreignEntity} is not of organization ${w.store.organization_id}`,
      );
    });
  });

  it('una cuenta desactivada por una persona abre reactivate_inactive; con «Reactivar» vuelve activa', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      await h.tx.chart_of_accounts.update({ where: { id: w.ids.get('110505') }, data: { is_active: false } });
      const run = await h.createRun(w.store);
      const rows = [dbRow(run, 1, { code: '110505', name: 'Caja general' })];
      const cards = await asStore(w, () => w.target.decisionCards({ table_id: String(run.table_id) }, rows));
      expect(cards.map((c) => [c.kind, c.message])).toEqual([['reactivate_inactive', 'La cuenta 110505 está inactiva']]);
      await decide(w, run, 'reactivate_inactive', CHART_DECISION_VALUES.reactivate_inactive.reactivate);
      const [r] = await w.target.applyPage(rows, ctxOf(w, run));
      expect(r).toMatchObject({ status: 'updated', items: [expect.objectContaining({ before: { is_active: false }, after: { is_active: true } })] });
    });
  });

  it('cambiar la naturaleza de una cuenta con movimientos → error de fila y la cuenta no cambia', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      await addLine(w, w.ids.get('110505') as number);
      const run = await h.createRun(w.store);
      const rows = [dbRow(run, 1, { code: '110505', name: 'Caja general', nature: 'Crédito' })];
      const [v] = await asStore(w, () => w.target.validateRows(rows, { table_id: String(run.table_id) }));
      expect(v).toMatchObject({
        status: 'error',
        action: 'error',
        issues: [expect.objectContaining({ code: 'account_has_entries', message: 'La cuenta 110505 tiene movimientos: no se puede cambiar su naturaleza (débito → crédito).' })],
      });
      const [r] = await w.target.applyPage(rows, ctxOf(w, run));
      expect(r.status).toBe('error');
      expect(await account(w, '110505')).toMatchObject({ nature: 'debit' });
    });
  });

  it('las filas de otra organización nunca se leen ni se escriben (tenencia)', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const foreign = (await h.insert('chart_of_accounts', {
        organization_id: h.b.organization_id, code: '159240', name: 'Ajena', account_type: 'asset', nature: 'debit', level: 4,
      })) as number;
      const run = await h.createRun(w.store);
      const [r] = await w.target.applyPage([dbRow(run, 1, { code: '159240', name: 'Muebles' })], ctxOf(w, run));
      expect(r.status).toBe('created');
      expect(r.entity_id).not.toBe(foreign);
      expect(await h.tx.chart_of_accounts.findUnique({ where: { id: foreign } })).toMatchObject({ name: 'Ajena', is_active: true });
    });
  });
});
