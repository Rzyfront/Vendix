import { createHash } from 'node:crypto';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { AuditService } from '../../../common/audit/audit.service';
import { RequestContextService } from '../../../common/context/request-context.service';
import { FiscalCloseService } from '../../../domains/fiscal-operations/services/fiscal-close.service';
import { FiscalPeriodLifecycleService } from '../../../domains/store/accounting/fiscal-periods/fiscal-period-lifecycle.service';
import { WriteBatchService } from '../../../domains/store/vex/services/write-batch.service';
import { VexFiscalAuditService } from '../../../domains/store/vex/services/vex-fiscal-audit.service';
import { AIToolRegistry } from '../ai-tool-registry';
import { FISCAL_WRITE_APPLIED_EVENT } from '../fiscal-write-applied.event';
import {
  NO_CLOSING_ENTRY_NOTE,
  createYearEndCloseVexTools,
} from './year-end-close-vex.tools';

// Reloj fijo: el cierre anual solo se permite con el año terminado (P1-2).
beforeAll(() => {
  jest.useFakeTimers({
    now: new Date('2027-01-15T15:00:00.000Z'),
    doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'setTimeout'],
  });
});
afterAll(() => jest.useRealTimers());

/**
 * FV7 · TV7 (R1, R3, R13 · RV1.1) — Vex en el cierre de año. Specs con efectos
 * reales: el `FiscalCloseService` de verdad sobre una base en memoria, el
 * registro real (propuesta → token → aplicar) y el auditor real de FV0.
 *  - simular no escribe (hash de las tablas igual antes y después);
 *  - cerrar dos veces el mismo año se rechaza;
 *  - reabrir sin motivo se rechaza;
 *  - ni cerrar ni reabrir entran en un lote;
 *  - lo que se muestra va sin ids internos (DT-68) y no inventa asientos.
 */

const PERMISSIONS = ['store:fiscal:close:read', 'store:fiscal:close:write'];
const ctx = {
  user_id: 3,
  store_id: 7,
  organization_id: 2,
  permissions: PERMISSIONS,
  roles: ['owner'],
  is_owner: true,
  is_super_admin: false,
};
const scope = <T>(work: () => Promise<T>) =>
  RequestContextService.runIsolated(ctx, work) as Promise<T>;

const FISCAL_CTX = {
  organization_id: 2,
  store_id: 7,
  request_store_id: 7,
  fiscal_scope: 'STORE',
  operating_scope: 'STORE',
  accounting_entity_id: 55,
  accounting_entity: {
    id: 55,
    legal_name: 'Tienda Centro SAS',
    tax_id: '900123456',
  },
};

// ─── Base en memoria ────────────────────────────────────────────────────

type Row = Record<string, any>;

const comparable = (value: unknown) =>
  value instanceof Date ? value.getTime() : value;

/** Un filtro de columna de Prisma: valor exacto u operadores (`in`, `lt`…). */
function matchesValue(actual: unknown, cond: unknown): boolean {
  if (cond === null) return actual == null;
  if (cond instanceof Date || typeof cond !== 'object')
    return comparable(actual) === comparable(cond);
  return Object.entries(cond as Row).every(([op, arg]) => {
    const a = comparable(actual) as any;
    const b = comparable(arg) as any;
    switch (op) {
      case 'in':
        return (arg as unknown[]).some((item) => comparable(item) === a);
      case 'not':
        return !matchesValue(actual, arg);
      case 'lt':
        return actual != null && a < b;
      case 'lte':
        return actual != null && a <= b;
      case 'gt':
        return actual != null && a > b;
      case 'gte':
        return actual != null && a >= b;
      default:
        throw new Error(`fake db: operador no soportado «${op}»`);
    }
  });
}

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (key === 'AND' || key === 'OR' || key === 'NOT') return true;
    return matchesValue(row[key], value);
  });
}

/** Mes contable como lo crea el motor: 00:00 → último día 23:59:59.999. */
function monthRow(
  month: number,
  status: 'open' | 'closed' = 'closed',
): Row {
  return {
    id: 100 + month,
    organization_id: 2,
    accounting_entity_id: 55,
    name: `2026-${String(month).padStart(2, '0')}`,
    start_date: new Date(Date.UTC(2026, month - 1, 1, 0, 0, 0, 0)),
    end_date: new Date(Date.UTC(2026, month, 0, 23, 59, 59, 999)),
    status,
    closed_by_user_id: status === 'closed' ? 3 : null,
    closed_at: status === 'closed' ? new Date(Date.UTC(2026, month, 5)) : null,
  };
}

/** Id de la fila del mes de noviembre de 2026 en el fixture. */
const NOVEMBER_ID = 111;

interface SeedOptions {
  blocking?: number;
  /** Meses (1-12) que siguen abiertos. */
  openMonths?: number[];
  /** Meses (1-12) que no existen como fila mensual. */
  missingMonths?: number[];
}

function seed(over: SeedOptions = {}) {
  // D2: no hay período anual; el año son sus 12 meses, cerrados por defecto.
  const months = Array.from({ length: 12 }, (_, i) => i + 1)
    .filter((m) => !over.missingMonths?.includes(m))
    .map((m) => monthRow(m, over.openMonths?.includes(m) ? 'open' : 'closed'));
  const db: Record<string, Row[]> = {
    fiscal_close_sessions: [],
    fiscal_close_checks: [],
    fiscal_periods: months,
    audit_logs: [],
    fiscal_audit: [],
    fiscal_operation_events: [],
  };
  // Movimientos del año ya agrupados por cuenta (lo que lee el estado de resultados).
  const grouped = [
    { account_id: 1, _sum: { debit_amount: 0, credit_amount: 10_000_000 } },
    { account_id: 2, _sum: { debit_amount: 6_000_000, credit_amount: 0 } },
    { account_id: 3, _sum: { debit_amount: 1_500_000, credit_amount: 0 } },
    { account_id: 4, _sum: { debit_amount: 500_000, credit_amount: 0 } },
    { account_id: 5, _sum: { debit_amount: 2_000_000, credit_amount: 0 } },
  ];
  const accounts = [
    {
      id: 1,
      code: '413501',
      name: 'Comercio al por menor',
      account_type: 'revenue',
    },
    { id: 2, code: '613501', name: 'Costo de ventas', account_type: 'expense' },
    { id: 3, code: '510506', name: 'Sueldos', account_type: 'expense' },
    { id: 4, code: '710501', name: 'Materia prima', account_type: 'expense' },
    { id: 5, code: '110505', name: 'Caja general', account_type: 'asset' },
  ];
  let nextId = 900;

  const table = (name: string) => ({
    findFirst: jest.fn(async (args: Row = {}) => {
      const found = db[name]
        .filter((r) => matches(r, args.where))
        .sort((a, b) =>
          args.orderBy?.id === 'desc' ? b.id - a.id : a.id - b.id,
        )[0];
      if (!found) return null;
      if (name !== 'fiscal_close_sessions') return { ...found };
      return {
        ...found,
        ...(args.include?.checks
          ? {
              checks: db.fiscal_close_checks.filter(
                (c) => c.close_session_id === found.id,
              ),
            }
          : {}),
        ...(args.include?.fiscal_period
          ? {
              fiscal_period:
                db.fiscal_periods.find(
                  (p) => p.id === found.fiscal_period_id,
                ) ?? null,
            }
          : {}),
      };
    }),
    findMany: jest.fn(async (args: Row = {}) =>
      db[name]
        .filter((r) => matches(r, args.where))
        .map((r) =>
          name === 'fiscal_close_sessions' && args.include?.checks
            ? {
                ...r,
                checks: db.fiscal_close_checks.filter(
                  (c) => c.close_session_id === r.id,
                ),
              }
            : { ...r },
        ),
    ),
    create: jest.fn(async ({ data }: Row) => {
      const row = { id: ++nextId, status: 'draft', ...data };
      db[name].push(row);
      return { ...row };
    }),
    update: jest.fn(async ({ where, data }: Row) => {
      const row = db[name].find((r) => r.id === where.id)!;
      Object.assign(row, data);
      return { ...row };
    }),
    upsert: jest.fn(async ({ where, create, update }: Row) => {
      const key = where.close_session_id_check_key;
      const row = db[name].find(
        (r) =>
          r.close_session_id === key.close_session_id &&
          r.check_key === key.check_key,
      );
      if (row) Object.assign(row, update);
      else db[name].push({ id: ++nextId, ...create });
      return row;
    }),
    count: jest.fn(async () => 0),
    findUnique: jest.fn(async ({ where }: Row) => {
      const found = db[name].find((r) => r.id === where.id);
      return found ? { ...found } : null;
    }),
    findUniqueOrThrow: jest.fn(async ({ where }: Row) => {
      const found = db[name].find((r) => r.id === where.id);
      if (!found) throw new Error('not found');
      return { ...found };
    }),
    updateMany: jest.fn(async ({ where, data }: Row) => {
      const rows = db[name].filter((r) => matches(r, where));
      rows.forEach((r) => Object.assign(r, data));
      return { count: rows.length };
    }),
  });

  const fakeDb: any = {
    fiscal_operation_events: table('fiscal_operation_events'),
    workflow_definitions: { findFirst: jest.fn(async () => null) },
    fiscal_close_sessions: table('fiscal_close_sessions'),
    fiscal_close_checks: table('fiscal_close_checks'),
    fiscal_periods: table('fiscal_periods'),
    accounting_entry_lines: {
      groupBy: jest.fn(async () => grouped),
      findMany: jest.fn(async () => []),
    },
    chart_of_accounts: {
      findMany: jest.fn(async ({ where }: Row) =>
        accounts.filter((a) => where.id.in.includes(a.id)),
      ),
    },
    // Facturas DIAN pendientes del año: la revisión que bloquea el cierre.
    fiscal_transmissions: {
      count: jest.fn(async ({ where }: Row) =>
        where.document_type === 'sales_invoice' ? (over.blocking ?? 0) : 0,
      ),
    },
    // Bloqueo por (entidad, año): en memoria no hay concurrencia.
    $executeRaw: jest.fn(async () => 0),
    // Como Postgres: si la transacción falla, nada de lo escrito queda.
    $transaction: jest.fn(async (work: (tx: any) => Promise<unknown>) => {
      const snapshot = structuredClone(db);
      try {
        return await work(fakeDb);
      } catch (error) {
        for (const key of Object.keys(db)) {
          db[key].splice(0, db[key].length, ...snapshot[key]);
        }
        throw error;
      }
    }),
  };
  // Cualquier otra tabla que lean las revisiones: vacía.
  for (const model of [
    'payroll_runs',
    'bank_reconciliations',
    'inventory_valuation_snapshots',
    'fiscal_obligations',
    'accounting_entries',
    'accounts_receivable',
    'accounts_payable',
    'products',
  ]) {
    fakeDb[model] = {
      count: jest.fn(async () => 0),
      findMany: jest.fn(async () => []),
    };
  }

  const fiscalAudit = {
    logForResource: jest.fn(async (_resource: unknown, event: Row) => {
      db.fiscal_audit.push(event);
    }),
  };
  const closeService = new FiscalCloseService(
    fakeDb,
    { emit: jest.fn() } as any,
    fiscalAudit as any,
    new FiscalPeriodLifecycleService(fakeDb),
  );
  const hash = () =>
    createHash('sha256').update(JSON.stringify(db)).digest('hex');
  return { db, fakeDb, closeService, hash };
}

function build(over: SeedOptions & { fiscal_scope?: string } = {}) {
  const store = seed(over);
  const deps = {
    contextResolver: {
      resolveForStore: jest.fn().mockResolvedValue({
        ...FISCAL_CTX,
        fiscal_scope: over.fiscal_scope ?? 'STORE',
      }),
    },
    fiscalScopeService: {
      findFiscalAccountingEntityId: jest.fn().mockResolvedValue(55),
    },
    closeService: store.closeService,
  };

  const auditPrisma = {
    audit_logs: {
      create: jest.fn(async ({ data }: any) => {
        store.db.audit_logs.push(data);
        return data;
      }),
    },
    organizations: {
      findUnique: jest.fn(async () => ({
        name: 'Tech Solutions',
        fiscal_scope: 'STORE',
      })),
    },
    stores: { findUnique: jest.fn(async () => ({ name: 'Tienda Centro' })) },
  };
  const auditor = new VexFiscalAuditService(
    new AuditService(auditPrisma as any),
    auditPrisma as any,
  );
  const events = new EventEmitter2();
  events.on(FISCAL_WRITE_APPLIED_EVENT, (e) => auditor.onFiscalWriteApplied(e));
  const confirmations = {
    issue: jest.fn().mockResolvedValue('tok'),
    redeem: jest.fn().mockResolvedValue('ok'),
  };
  const registry = new AIToolRegistry(confirmations as any, events);
  registry.registerMany(createYearEndCloseVexTools(deps as any));
  return { ...store, deps, registry, confirmations };
}

async function proposal(
  registry: AIToolRegistry,
  tool: string,
  args: Record<string, unknown>,
) {
  const error: any = await registry.executeTool(tool, args).catch((e) => e);
  return { error, preview: error?.getResponse?.()?.details?.preview };
}

async function apply(
  registry: AIToolRegistry,
  tool: string,
  args: Record<string, unknown>,
) {
  return JSON.parse(
    await registry.executeTool(tool, args, { confirmationToken: 'tok' }),
  );
}

async function read(
  registry: AIToolRegistry,
  tool: string,
  args: Record<string, unknown>,
) {
  return JSON.parse(await registry.executeTool(tool, args));
}

const REASON = 'Ajustes de diciembre que pidió el contador antes de la renta';

// ─── simulate_year_end_close ────────────────────────────────────────────

describe('simulate_year_end_close · simula y no escribe', () => {
  it('no cambia ninguna tabla (hash igual), no pide confirmación y no audita', () =>
    scope(async () => {
      const { registry, confirmations, hash, db } = build();
      const before = hash();
      const answer = await read(registry, 'simulate_year_end_close', {
        period_year: 2026,
      });
      expect(hash()).toBe(before);
      expect(answer.simulation).toBe(true);
      expect(confirmations.issue).not.toHaveBeenCalled();
      expect(db.audit_logs).toHaveLength(0);
      expect(db.fiscal_close_sessions).toHaveLength(0);
    }));

  it('muestra el estado, las revisiones (incluidos los meses), que ningún período contable cambia y los saldos reales del año', () =>
    scope(async () => {
      const { registry } = build();
      const answer = await read(registry, 'simulate_year_end_close', {
        period_year: 2026,
      });
      expect(answer.year).toBe(2026);
      expect(answer.period).toBe(
        'Del 1 de enero de 2026 al 31 de diciembre de 2026',
      );
      expect(answer.close_status_today).toBe('Sin iniciar');
      expect(answer.can_close).toBe(true);
      expect(answer.summary).toBe('El año 2026 se puede cerrar.');
      expect(answer.checks.map((c: any) => c.revision)).toContain(
        'Facturas aceptadas por la DIAN',
      );
      // D2: el cierre anual no cierra ningún período contable (no hay uno anual).
      expect(answer.what_the_close_does[1]).toBe(
        'No hay un período contable que cubra el año completo: ningún período contable cambia (los meses se cierran en Contabilidad).',
      );
      expect(answer.checks).toContainEqual(
        expect.objectContaining({
          revision: 'Todos los meses del año están cerrados',
          resultado: expect.any(String),
          bloquea: true,
        }),
      );
      // Saldos de resultados leídos de los libros (clases 4-7); la caja (1) no entra.
      expect(
        answer.results_of_the_year.cuentas.map((c: any) => c.cuenta),
      ).toEqual([
        '413501 Comercio al por menor',
        '510506 Sueldos',
        '613501 Costo de ventas',
        '710501 Materia prima',
      ]);
      expect(answer.results_of_the_year.resultado_del_ejercicio).toMatch(
        /2\.000\.000/,
      );
      expect(answer.results_of_the_year.costos_de_produccion).toMatch(
        /500\.000/,
      );
    }));

  it('no inventa asientos: el cierre de hoy no registra ninguno y lo dice', () =>
    scope(async () => {
      const { registry } = build();
      const answer = await read(registry, 'simulate_year_end_close', {
        period_year: 2026,
      });
      expect(answer.closing_entries).toEqual([]);
      expect(answer.closing_entries_note).toBe(NO_CLOSING_ENTRY_NOTE);
      expect(answer.balances_after_close).toBe(
        'Iguales a los de hoy: el cierre no mueve saldos.',
      );
    }));

  it('con una revisión que bloquea, dice que no se puede cerrar y que no lo propongas', () =>
    scope(async () => {
      const { registry, hash } = build({ blocking: 2 });
      const before = hash();
      const answer = await read(registry, 'simulate_year_end_close', {
        period_year: 2026,
      });
      expect(hash()).toBe(before);
      expect(answer.can_close).toBe(false);
      expect(answer.summary).toBe(
        'Hoy no se puede cerrar el año 2026: 1 revisión(es) lo bloquean.',
      );
      expect(answer.next_step).toBe(
        'Resuelve primero lo que bloquea; no propongas cerrar.',
      );
    }));

  it.each([
    ['un mes abierto', { openMonths: [11] }],
    ['un mes sin crear', { missingMonths: [12] }],
  ])(
    'con %s del año, dice que no se puede cerrar por los meses',
    (_case, months) =>
      scope(async () => {
        const { registry, hash } = build(months);
        const before = hash();
        const answer = await read(registry, 'simulate_year_end_close', {
          period_year: 2026,
        });
        expect(hash()).toBe(before);
        expect(answer.can_close).toBe(false);
        expect(answer.summary).toBe(
          'Hoy no se puede cerrar el año 2026: 1 revisión(es) lo bloquean.',
        );
        expect(answer.checks).toContainEqual({
          revision: 'Todos los meses del año están cerrados',
          resultado: expect.any(String),
          bloquea: true,
          detalle: 'Revisión pendiente: 1',
        });
        expect(answer.next_step).toBe(
          'Resuelve primero lo que bloquea; no propongas cerrar.',
        );
      }),
  );

  it('sin ids internos en lo que ve la persona (DT-68)', () =>
    scope(async () => {
      const { registry } = build();
      const text = JSON.stringify(
        await read(registry, 'simulate_year_end_close', { period_year: 2026 }),
      );
      expect(text).not.toMatch(/"id"|_id|session|check_key|Vexi/);
    }));

  it('en una tienda bajo el NIT de la organización: sin cifras y sin poder cerrar (P2 = A)', () =>
    scope(async () => {
      const { registry } = build({ fiscal_scope: 'ORGANIZATION' });
      const answer = await read(registry, 'simulate_year_end_close', {
        period_year: 2026,
      });
      expect(answer.can_close).toBe(false);
      expect(answer.results_of_the_year).toBeUndefined();
      expect(answer.summary).toMatch(/lo hace la organización/);
    }));
});

// ─── execute_year_end_close ─────────────────────────────────────────────

describe('execute_year_end_close · irreversible, de a uno y una sola vez por año', () => {
  it('la tarjeta es fiscal reforzada, con vista previa antes/después y sin escribir', () =>
    scope(async () => {
      const { registry, hash } = build();
      const before = hash();
      const { preview } = await proposal(registry, 'execute_year_end_close', {
        period_year: 2026,
      });
      expect(hash()).toBe(before);
      expect(preview.status).toBe('warning');
      expect(preview.fiscalResponsibility).toBe('strict');
      expect(preview.target).toBe('Cierre del año 2026');
      expect(preview.changes).toEqual([
        {
          field: 'annual_close',
          label: 'Cierre del año',
          from: 'Sin iniciar',
          to: 'Cerrado',
        },
        // D2: no promete cerrar un período contable que el cierre no toca.
        {
          field: 'accounting_period',
          label: 'Período contable del año',
          from: 'No hay un período contable del año completo',
          to: 'Sin cambio',
        },
        expect.objectContaining({ field: 'net_income' }),
      ]);
      expect(preview.message).toContain(NO_CLOSING_ENTRY_NOTE);
      // P2-4: la tarjeta no promete una reapertura que no existe.
      expect(preview.message).toContain(
        'Cerrar el año 2026 es irreversible: un año cerrado no se puede reabrir (C. Comercio art. 57).',
      );
      expect(preview.message).not.toMatch(/se reabre con/);
    }));

  it('P1-2: con el año sin terminar, la simulación, la tarjeta y el intento lo rechazan sin escribir', () =>
    scope(async () => {
      jest.setSystemTime(new Date('2026-12-15T15:00:00.000Z'));
      try {
        const { registry, db, hash } = build();
        const before = hash();
        const text = /^El año 2026 todavía no ha terminado/;
        const simulation = await read(registry, 'simulate_year_end_close', {
          period_year: 2026,
        });
        expect(simulation.can_close).toBe(false);
        expect(simulation.summary).toMatch(text);
        expect(simulation.next_step).toBe('No propongas cerrar.');
        const { preview } = await proposal(registry, 'execute_year_end_close', {
          period_year: 2026,
        });
        expect(preview.status).toBe('error');
        expect(preview.message).toMatch(text);
        const result = await apply(registry, 'execute_year_end_close', {
          period_year: 2026,
        });
        expect(result.error).toMatch(text);
        expect(hash()).toBe(before);
        expect(db.fiscal_close_sessions).toHaveLength(0);
      } finally {
        jest.setSystemTime(new Date('2027-01-15T15:00:00.000Z'));
      }
    }));

  it('al confirmar cierra el año (sus 12 meses ya cerrados no cambian) y deja auditoría con antes y después', () =>
    scope(async () => {
      const { registry, db } = build();
      const monthsBefore = structuredClone(db.fiscal_periods);
      const result = await apply(registry, 'execute_year_end_close', {
        period_year: 2026,
      });
      expect(result).toMatchObject({
        applied: true,
        action: 'Año 2026 cerrado',
        close_status: 'Cerrado',
      });
      expect(db.fiscal_close_sessions).toHaveLength(1);
      expect(db.fiscal_close_sessions[0]).toMatchObject({
        close_type: 'annual',
        period_year: 2026,
        status: 'closed',
        closed_by_user_id: 3,
      });
      expect(result.accounting_period).toBe(
        'Ningún período contable cambió (no hay uno del año completo)',
      );
      // D2: el cierre anual no crea, enlaza ni cierra meses.
      expect(db.fiscal_close_sessions[0].fiscal_period_id ?? null).toBeNull();
      expect(db.fiscal_periods).toEqual(monthsBefore);
      expect(db.fiscal_operation_events).toHaveLength(0);
      expect(db.fiscal_audit.map((e) => e.event_type)).toContain(
        'fiscal.close.closed',
      );
      expect(db.audit_logs).toHaveLength(1);
      const row = db.audit_logs[0];
      expect(JSON.stringify(row.old_values)).toContain('Sin iniciar');
      expect(JSON.stringify(row.new_values)).toContain('Año 2026 cerrado');
    }));

  it('cerrar dos veces el mismo año se rechaza: la segunda tarjeta y el segundo intento no escriben', () =>
    scope(async () => {
      const { registry, db, hash } = build();
      await apply(registry, 'execute_year_end_close', { period_year: 2026 });
      const before = hash();

      const { preview } = await proposal(registry, 'execute_year_end_close', {
        period_year: 2026,
      });
      expect(preview.status).toBe('error');
      expect(preview.message).toMatch(
        /^El año 2026 ya se cerró el .* No se cierra dos veces/,
      );
      expect(preview.message).toContain('es irreversible');
      expect(preview.message).not.toMatch(/reabr/);

      const second = await apply(registry, 'execute_year_end_close', {
        period_year: 2026,
      });
      expect(second.error).toMatch(/ya se cerró/);
      expect(hash()).toBe(before);
      expect(db.fiscal_close_sessions).toHaveLength(1);
      expect(db.audit_logs).toHaveLength(1);
    }));

  it('con una revisión que bloquea: la tarjeta no deja confirmar y el intento no crea nada', () =>
    scope(async () => {
      const { registry, db, hash } = build({ blocking: 3 });
      const before = hash();
      const { preview } = await proposal(registry, 'execute_year_end_close', {
        period_year: 2026,
      });
      expect(preview.status).toBe('error');
      expect(preview.message).toContain('«Facturas aceptadas por la DIAN»');
      const result = await apply(registry, 'execute_year_end_close', {
        period_year: 2026,
      });
      expect(result.error).toMatch(/No se puede cerrar el año 2026/);
      expect(hash()).toBe(before);
      expect(db.fiscal_close_sessions).toHaveLength(0);
    }));

  it('con un mes del año abierto: la tarjeta no deja confirmar y el intento no crea ni cierra nada', () =>
    scope(async () => {
      const { registry, db, hash } = build({ openMonths: [11] });
      const before = hash();
      const { preview } = await proposal(registry, 'execute_year_end_close', {
        period_year: 2026,
      });
      expect(preview.status).toBe('error');
      expect(preview.message).toContain(
        '«Todos los meses del año están cerrados»',
      );
      const result = await apply(registry, 'execute_year_end_close', {
        period_year: 2026,
      });
      expect(result.error).toMatch(/No se puede cerrar el año 2026/);
      expect(hash()).toBe(before);
      expect(db.fiscal_close_sessions).toHaveLength(0);
      expect(db.fiscal_periods.find((p) => p.id === NOVEMBER_ID)?.status).toBe(
        'open',
      );
    }));

  it('aunque la revisión de los meses esté justificada a mano, el año no se cierra con un mes abierto', () =>
    scope(async () => {
      const { registry, db } = build({ openMonths: [11] });
      // Sesión anual lista con la revisión de meses marcada como resuelta.
      db.fiscal_close_sessions.push({
        id: 501,
        organization_id: 2,
        store_id: 7,
        accounting_entity_id: 55,
        fiscal_period_id: null,
        close_type: 'annual',
        period_year: 2026,
        period_month: null,
        period_start: new Date('2026-01-01T00:00:00Z'),
        period_end: new Date('2026-12-31T00:00:00Z'),
        status: 'ready',
      });
      db.fiscal_close_checks.push({
        id: 600,
        close_session_id: 501,
        check_key: 'year_months_closed',
        title: 'Todos los meses del año están cerrados',
        blocking: true,
        status: 'manually_overridden',
        override_reason: 'Justificado por el contador',
        metadata: {},
      });
      const result = await apply(registry, 'execute_year_end_close', {
        period_year: 2026,
      });
      expect(result.applied).toBeUndefined();
      expect(result.error).toBeDefined();
      // La transacción se deshace: la sesión no queda cerrada.
      expect(db.fiscal_close_sessions[0].status).not.toBe('closed');
      expect(db.fiscal_close_sessions[0].closed_at ?? null).toBeNull();
      expect(db.fiscal_audit.map((e) => e.event_type)).not.toContain(
        'fiscal.close.closed',
      );
      expect(db.audit_logs).toHaveLength(0);
    }));

  it('con el cierre del año ya abierto sin período ligado, no promete cerrar un período que no cierra', () =>
    scope(async () => {
      const { registry, db } = build();
      // La sesión anual se abrió en pantalla (sin período ligado: D2).
      const monthsBefore = structuredClone(db.fiscal_periods);
      db.fiscal_close_sessions.push({
        id: 500,
        organization_id: 2,
        store_id: 7,
        accounting_entity_id: 55,
        fiscal_period_id: null,
        close_type: 'annual',
        period_year: 2026,
        period_month: null,
        period_start: new Date('2026-01-01T00:00:00Z'),
        period_end: new Date('2026-12-31T00:00:00Z'),
        status: 'ready',
      });
      const { preview } = await proposal(registry, 'execute_year_end_close', {
        period_year: 2026,
      });
      expect(preview.changes[1]).toEqual({
        field: 'accounting_period',
        label: 'Período contable del año',
        from: 'No hay un período contable del año completo',
        to: 'Sin cambio',
      });
      const result = await apply(registry, 'execute_year_end_close', {
        period_year: 2026,
      });
      expect(result.accounting_period).toBe(
        'Ningún período contable cambió (no hay uno del año completo)',
      );
      expect(db.fiscal_close_sessions[0].status).toBe('closed');
      expect(db.fiscal_periods).toEqual(monthsBefore);
    }));
});

// ─── reopen_fiscal_period ───────────────────────────────────────────────

describe('reopen_fiscal_period · motivo obligatorio, aviso reforzado y de a uno', () => {
  it('sin motivo se rechaza y no escribe', () =>
    scope(async () => {
      const { registry, db, hash } = build();
      await apply(registry, 'execute_year_end_close', { period_year: 2026 });
      const before = hash();

      const missing = await read(registry, 'reopen_fiscal_period', {
        period_year: 2026,
      });
      expect(missing.error).toBeDefined();

      const { preview } = await proposal(registry, 'reopen_fiscal_period', {
        period_year: 2026,
        reason: 'ajuste',
      });
      expect(preview.status).toBe('error');
      expect(preview.message).toBe(
        'El motivo es obligatorio para reabrir: escribe por qué lo reabres (mínimo 20 caracteres). No se reabrió nada.',
      );
      const result = await apply(registry, 'reopen_fiscal_period', {
        period_year: 2026,
        reason: '   ',
      });
      expect(result.error).toMatch(/El motivo es obligatorio/);
      expect(hash()).toBe(before);
      expect(db.fiscal_close_sessions[0].status).toBe('closed');
    }));

  /**
   * Un mes ya cerrado en Operación fiscal: la sesión mensual de noviembre
   * ligada a su fila mensual (ya sembrada y cerrada por `seed`).
   */
  const seedClosedMonth = (db: Record<string, Record<string, any>[]>) => {
    db.fiscal_close_sessions.push({
      id: 80,
      organization_id: 2,
      store_id: 7,
      accounting_entity_id: 55,
      fiscal_period_id: NOVEMBER_ID,
      status: 'closed',
      close_type: 'monthly',
      period_year: 2026,
      period_month: 11,
      period_start: new Date('2026-11-01T00:00:00Z'),
      period_end: new Date('2026-11-30T00:00:00Z'),
    });
  };

  it('con motivo: tarjeta reforzada, reabre el mes y su período, y audita el motivo', () =>
    scope(async () => {
      const { registry, db } = build();
      seedClosedMonth(db);
      const november = () => db.fiscal_periods.find((p) => p.id === NOVEMBER_ID);
      expect(november()?.status).toBe('closed');

      const { preview } = await proposal(registry, 'reopen_fiscal_period', {
        period_year: 2026,
        period_month: 11,
        reason: REASON,
      });
      expect(preview.fiscalResponsibility).toBe('strict');
      expect(preview.target).toBe('Cierre del mes de noviembre de 2026');
      expect(preview.changes).toEqual([
        {
          field: 'close_status',
          label: 'Cierre del mes de noviembre de 2026',
          from: 'Cerrado',
          to: 'Reabierto',
        },
        {
          field: 'accounting_period',
          label: 'Período contable vinculado',
          from: 'Cerrado',
          to: 'Abierto (vuelve a aceptar asientos)',
        },
        { field: 'reason', label: 'Motivo', from: null, to: REASON },
      ]);

      const result = await apply(registry, 'reopen_fiscal_period', {
        period_year: 2026,
        period_month: 11,
        reason: REASON,
      });
      expect(result).toMatchObject({
        applied: true,
        close_status: 'Reabierto',
        reason: REASON,
      });
      expect(db.fiscal_close_sessions[0]).toMatchObject({
        status: 'reopened',
        reopen_reason: REASON,
      });
      expect(november()).toMatchObject({
        status: 'open',
        closed_by_user_id: null,
        closed_at: null,
      });
      // Solo noviembre se reabre; los otros meses siguen cerrados.
      expect(
        db.fiscal_periods.filter((p) => p.status === 'open').map((p) => p.id),
      ).toEqual([NOVEMBER_ID]);
      // C1 (Parte C): la reapertura del mes queda en fiscal_operation_events.
      expect(db.fiscal_operation_events).toHaveLength(1);
      expect(db.fiscal_operation_events[0]).toMatchObject({
        event_type: 'fiscal_period_reopened',
        resource_type: 'fiscal_period',
        resource_id: NOVEMBER_ID,
        metadata: { reason: REASON, source: 'vex' },
      });
      expect(db.audit_logs).toHaveLength(1);
      expect(JSON.stringify(db.audit_logs[0].new_values)).toContain(REASON);
    }));

  it('un año cerrado no se reabre (C. Comercio art. 57): rechaza sin escribir', () =>
    scope(async () => {
      const { registry, db, hash } = build();
      await apply(registry, 'execute_year_end_close', { period_year: 2026 });
      const before = hash();

      const { preview } = await proposal(registry, 'reopen_fiscal_period', {
        period_year: 2026,
        reason: REASON,
      });
      expect(preview.status).toBe('error');
      expect(preview.message).toBe(
        'Un año cerrado no se puede reabrir (C. Comercio art. 57). No se reabrió nada.',
      );
      const result = await apply(registry, 'reopen_fiscal_period', {
        period_year: 2026,
        reason: REASON,
      });
      expect(result.error).toMatch(/art\. 57/);
      expect(hash()).toBe(before);
      expect(db.fiscal_close_sessions[0].status).toBe('closed');
      expect(db.fiscal_periods.every((p) => p.status === 'closed')).toBe(true);
    }));

  it('un mes de un año cerrado tampoco se reabre', () =>
    scope(async () => {
      const { registry, db, hash } = build();
      await apply(registry, 'execute_year_end_close', { period_year: 2026 });
      seedClosedMonth(db);
      const before = hash();
      const result = await apply(registry, 'reopen_fiscal_period', {
        period_year: 2026,
        period_month: 11,
        reason: REASON,
      });
      expect(result.error).toBeDefined();
      expect(hash()).toBe(before);
      expect(db.fiscal_periods.find((p) => p.id === NOVEMBER_ID)?.status).toBe(
        'closed',
      );
    }));

  it('sin ser dueño ni administrador no se reabre nada', () =>
    RequestContextService.runIsolated(
      { ...ctx, is_owner: false, roles: ['manager'] },
      async () => {
        const { registry, db, hash } = build();
        seedClosedMonth(db);
        const before = hash();
        const { preview } = await proposal(registry, 'reopen_fiscal_period', {
          period_year: 2026,
          period_month: 11,
          reason: REASON,
        });
        expect(preview.status).toBe('error');
        expect(preview.message).toBe(
          'Solo el dueño o un administrador puede reabrir un cierre. No se reabrió nada.',
        );
        expect(hash()).toBe(before);
      },
    ) as Promise<void>);

  it('sin un cierre cerrado de ese período, no hay nada que reabrir', () =>
    scope(async () => {
      const { registry, hash } = build();
      const before = hash();
      const { preview } = await proposal(registry, 'reopen_fiscal_period', {
        period_year: 2026,
        period_month: 11,
        reason: REASON,
      });
      expect(preview.status).toBe('error');
      expect(preview.message).toBe(
        'No hay un cierre del mes de noviembre de 2026 cerrado en Operación fiscal; no hay nada que reabrir.',
      );
      expect(hash()).toBe(before);
    }));
});

// ─── Nunca en un lote ───────────────────────────────────────────────────

describe('cerrar y reabrir nunca entran en un lote (R3 · DT-54)', () => {
  function batchService(registry: AIToolRegistry) {
    const fakeDb = {
      ai_agent_write_batches: {
        createMany: jest.fn(),
        findFirst: jest.fn(),
        updateMany: jest.fn(),
      },
      ai_conversations: {
        findFirst: jest.fn(async (a: any) => ({ id: a.where.id })),
      },
    } as any;
    const batchRegistry = {
      canonicalName: (n: string) => n,
      get: (n: string) => registry.get(n),
      isIrreversible: (n: string) => registry.isIrreversible(n),
      previewForConsent: jest.fn(),
      getToolVersion: () => '1',
    } as any;
    const planApproval = {
      classifySteps: jest.fn().mockReturnValue({ reconfirm: [] }),
    } as any;
    const blocks = { create: jest.fn(), toUiBlock: jest.fn() } as any;
    return {
      service: new WriteBatchService(
        fakeDb,
        batchRegistry,
        planApproval,
        blocks,
      ),
      fakeDb,
    };
  }

  it.each([
    ['execute_year_end_close', { period_year: 2026 }],
    ['reopen_fiscal_period', { period_year: 2026, reason: REASON }],
  ])('%s se rechaza en un lote y va sola con su tarjeta', (tool, args) =>
    scope(async () => {
      const { registry } = build();
      const { service, fakeDb } = batchService(registry);
      const res: any = await service.propose({
        conversationId: 1,
        goal: 'Cierre',
        steps: [{ tool, arguments: args, label: 'Paso de cierre' }],
      });
      expect(res).toMatchObject({
        refused: true,
        reason: 'irreversible',
        step_order: 1,
      });
      expect(fakeDb.ai_agent_write_batches.createMany).not.toHaveBeenCalled();
    }),
  );
});
