/**
 * Doble de pruebas (sin jest) de la transacción de Prisma que usan el generador
 * de consecutivos, la selección de resoluciones y el reciclaje de números.
 *
 * Base en memoria con un evaluador mínimo del `where` (solo los operadores que
 * usan esos módulos). Así los tests afirman sobre números emitidos y filas
 * resultantes —no sobre la forma exacta de cada consulta—. Lleva un registro de
 * llamadas (`calls`, `locks`) para los pocos casos que sí importan: orden de
 * candados y escrituras que no debieron ocurrir.
 *
 * `$transaction` restaura las tablas si el callback lanza, como haría Postgres.
 */

export type Row = Record<string, any>;

export interface FakeCall {
  table: string;
  op: string;
  args: any;
}

type Tables = Record<string, Row[]>;

const TABLES = [
  'invoice_resolutions',
  'invoice_resolution_establishments',
  'invoices',
  'invoice_number_recycles',
  'invoice_number_reservations',
  'accounting_entities',
  'stores',
] as const;

const isPlainObject = (v: any) =>
  v !== null &&
  typeof v === 'object' &&
  !(v instanceof Date) &&
  !Array.isArray(v);

const cmpValue = (a: any, b: any): number => {
  const na = a instanceof Date ? a.getTime() : a;
  const nb = b instanceof Date ? b.getTime() : b;
  if (na === nb) return 0;
  if (na == null) return -1;
  if (nb == null) return 1;
  return na < nb ? -1 : 1;
};

const eq = (a: any, b: any) =>
  a == null || b == null ? a == null && b == null : cmpValue(a, b) === 0;

export class FakeDb {
  tables: Tables = {};
  calls: FakeCall[] = [];
  /** Cada `$executeRawUnsafe`: [sql, ...params]. */
  locks: any[][] = [];
  /** Cada `$executeRaw` (plantilla): los valores, p. ej. la llave del emisor. */
  issuerLocks: any[][] = [];
  /**
   * Orden real de candados y consultas en una sola lista: `series:<llave>`
   * (tienda/entidad), `issuer:<llave>` (emisor), `row:<id>` (resolución) y
   * `<tabla>.<operación>`. Para afirmar «el candado X va antes de leer Y».
   */
  timeline: string[] = [];
  /**
   * `true` emula `pg_advisory_xact_lock` ENTRE transacciones: cada
   * `$transaction` tiene su dueño, una llave tomada por otra transacción espera
   * hasta que esa termine (commit o rollback). Para probar carreras con
   * `Promise.all`. Usar con `rollback = false`.
   */
  advisoryLocks = false;
  private heldLocks = new Map<string, symbol>();
  private lockWaiters: Array<() => void> = [];
  private seq = 1000;
  /** `false` para probar concurrencia sin que un rollback pise a la otra transacción. */
  rollback = true;
  /** Gancho para simular a otro proceso moviendo datos entre lectura y escritura. */
  hooks: {
    afterFindUnique?: (table: string, row: Row | null, db: FakeDb) => void;
    /** Se llama al tomar cada candado (`$executeRawUnsafe`). */
    onLock?: (args: any[], db: FakeDb) => void;
    /** Se espera tras tomar cada candado del emisor (`$executeRaw`). */
    afterIssuerLock?: (values: any[], db: FakeDb) => Promise<void> | void;
  } = {};

  constructor(seed: Partial<Tables> = {}) {
    for (const t of TABLES) this.tables[t] = [];
    for (const [t, rows] of Object.entries(seed)) {
      this.tables[t] = (rows ?? []).map((r) => ({ ...r }));
    }
    // Defaults de las filas de resolución para que los fixtures sean cortos.
    this.tables.invoice_resolutions = this.tables.invoice_resolutions.map(
      (r) => ({
        range_from: 1,
        range_to: 1000,
        current_number: 0,
        technical_key: null,
        archived_at: null,
        is_active: true,
        store_id: null,
        valid_from: new Date('2020-01-01T00:00:00Z'),
        valid_to: new Date('2099-01-01T00:00:00Z'),
        created_at: new Date('2020-01-01T00:00:00Z'),
        ...r,
      }),
    );
  }

  rows(table: string): Row[] {
    return this.tables[table];
  }

  row(table: string, id: number): Row {
    return this.tables[table].find((r) => r.id === id)!;
  }

  callsOf(table: string, op: string): FakeCall[] {
    return this.calls.filter((c) => c.table === table && c.op === op);
  }

  // ---- evaluador de `where` ------------------------------------------------

  private relationRows(table: string, row: Row, field: string): Row[] | null {
    if (table === 'invoice_resolutions' && field === 'establishments') {
      return this.tables.invoice_resolution_establishments.filter(
        (e) => e.invoice_resolution_id === row.id,
      );
    }
    return null;
  }

  matches(table: string, row: Row, where: any): boolean {
    if (!where) return true;
    for (const [key, cond] of Object.entries(where)) {
      if (key === 'OR') {
        if (!(cond as any[]).some((w) => this.matches(table, row, w))) {
          return false;
        }
        continue;
      }
      if (key === 'AND') {
        const list = Array.isArray(cond) ? cond : [cond];
        if (!list.every((w) => this.matches(table, row, w))) return false;
        continue;
      }
      if (key === 'NOT') {
        if (this.matches(table, row, cond)) return false;
        continue;
      }
      const rel = this.relationRows(table, row, key);
      if (rel) {
        const c = cond as any;
        if (c.some && !rel.some((r) => this.matches('rel', r, c.some))) {
          return false;
        }
        if (c.none && rel.some((r) => this.matches('rel', r, c.none))) {
          return false;
        }
        continue;
      }
      const value = row[key];
      if (!isPlainObject(cond)) {
        if (!eq(value, cond)) return false;
        continue;
      }
      for (const [op, arg] of Object.entries(cond as Row)) {
        switch (op) {
          case 'lt':
            if (!(value != null && cmpValue(value, arg) < 0)) return false;
            break;
          case 'lte':
            if (!(value != null && cmpValue(value, arg) <= 0)) return false;
            break;
          case 'gt':
            if (!(value != null && cmpValue(value, arg) > 0)) return false;
            break;
          case 'gte':
            if (!(value != null && cmpValue(value, arg) >= 0)) return false;
            break;
          case 'not':
            // SQL: NULL <> x no es verdadero.
            if (value == null || eq(value, arg)) return false;
            break;
          case 'in':
            if (!(arg as any[]).some((a) => eq(value, a))) return false;
            break;
          case 'startsWith':
            if (!String(value ?? '').startsWith(String(arg))) return false;
            break;
          case 'some':
            // Relación en línea en la fila (`dian_configurations: [{ nit }]`).
            if (!((value as Row[]) ?? []).some((r) => this.matches('rel', r, arg))) {
              return false;
            }
            break;
          default:
            throw new Error(`FakeDb: operador no soportado «${op}» en ${key}`);
        }
      }
    }
    return true;
  }

  private sorted(rows: Row[], orderBy: any): Row[] {
    if (!orderBy) return rows;
    const list: Array<Record<string, 'asc' | 'desc'>> = Array.isArray(orderBy)
      ? orderBy
      : [orderBy];
    return [...rows].sort((a, b) => {
      for (const o of list) {
        const [field, dir] = Object.entries(o)[0];
        const c = cmpValue(a[field], b[field]);
        if (c !== 0) return dir === 'desc' ? -c : c;
      }
      return 0;
    });
  }

  // ---- delegado por tabla --------------------------------------------------

  private delegate(table: string) {
    const record = (op: string, args: any) => {
      this.calls.push({ table, op, args });
      this.timeline.push(`${table}.${op}`);
    };
    const t = () => this.tables[table];
    return {
      findMany: async (args: any = {}) => {
        record('findMany', args);
        let rows = this.sorted(
          t().filter((r) => this.matches(table, r, args.where)),
          args.orderBy,
        );
        if (args.distinct) {
          const seen = new Set<string>();
          rows = rows.filter((r) => {
            const k = JSON.stringify(args.distinct.map((f: string) => r[f]));
            if (seen.has(k)) return false;
            seen.add(k);
            return true;
          });
        }
        if (args.take != null) rows = rows.slice(0, args.take);
        return rows.map((r) => ({ ...r }));
      },
      deleteMany: async (args: any = {}) => {
        record('deleteMany', args);
        const before = t().length;
        this.tables[table] = t().filter((r) => !this.matches(table, r, args.where));
        return { count: before - this.tables[table].length };
      },
      createMany: async (args: any = {}) => {
        record('createMany', args);
        const rows = Array.isArray(args.data) ? args.data : [args.data];
        let count = 0;
        for (const data of rows) {
          const dup = t().find(
            (r) =>
              // Único de `invoice_number_reservations`: (emisor, prefijo, número).
              r.accounting_entity_id === data.accounting_entity_id &&
              r.prefix === data.prefix &&
              r.number === data.number,
          );
          if (dup) {
            if (args.skipDuplicates) continue;
            throw Object.assign(new Error('unique'), { code: 'P2002' });
          }
          t().push({ id: ++this.seq, created_at: new Date(), ...data });
          count += 1;
        }
        return { count };
      },
      findFirst: async (args: any = {}) => {
        record('findFirst', args);
        const rows = this.sorted(
          t().filter((r) => this.matches(table, r, args.where)),
          args.orderBy,
        );
        return rows[0] ? { ...rows[0] } : null;
      },
      findUnique: async (args: any) => {
        record('findUnique', args);
        const row = t().find((r) => this.matches(table, r, args.where));
        const out = row ? { ...row } : null;
        this.hooks.afterFindUnique?.(table, out, this);
        return out;
      },
      count: async (args: any = {}) => {
        record('count', args);
        return t().filter((r) => this.matches(table, r, args.where)).length;
      },
      create: async (args: any) => {
        record('create', args);
        const row = { id: ++this.seq, ...args.data };
        if (table === 'invoice_resolutions') {
          Object.assign(row, {
            archived_at: null,
            created_at: new Date(),
            ...args.data,
          });
        }
        if (table === 'invoice_number_recycles') {
          const dup = t().find(
            (r) =>
              r.resolution_id === row.resolution_id &&
              r.number === row.number &&
              r.reused_at == null,
          );
          if (dup) {
            throw Object.assign(new Error('unique'), { code: 'P2002' });
          }
          Object.assign(row, {
            status: 'available',
            reused_at: null,
            reused_by_document_id: null,
            ...args.data,
          });
        }
        t().push(row);
        return { ...row };
      },
      update: async (args: any) => {
        record('update', args);
        const row = t().find((r) => this.matches(table, r, args.where));
        if (!row) throw new Error(`FakeDb: ${table} no encontrada`);
        Object.assign(row, args.data);
        return { ...row };
      },
      updateMany: async (args: any) => {
        record('updateMany', args);
        const hit = t().filter((r) => this.matches(table, r, args.where));
        for (const r of hit) Object.assign(r, args.data);
        return { count: hit.length };
      },
    };
  }

  private async acquire(key: string, owner: symbol | undefined): Promise<void> {
    if (!this.advisoryLocks || !owner) return;
    for (;;) {
      const holder = this.heldLocks.get(key);
      if (holder === undefined || holder === owner) {
        this.heldLocks.set(key, owner);
        return;
      }
      await new Promise<void>((resolve) => this.lockWaiters.push(resolve));
    }
  }

  private releaseAll(owner: symbol): void {
    for (const [key, holder] of [...this.heldLocks.entries()]) {
      if (holder === owner) this.heldLocks.delete(key);
    }
    const waiters = this.lockWaiters.splice(0, this.lockWaiters.length);
    for (const wake of waiters) wake();
  }

  /** `tx` listo para pasar a las funciones bajo prueba. */
  tx(owner?: symbol): any {
    const tx: any = {
      $executeRaw: async (_sql: TemplateStringsArray, ...values: any[]) => {
        this.issuerLocks.push(values);
        this.timeline.push(`issuer:${values[0]}`);
        await this.acquire(`issuer:${values[0]}`, owner);
        await this.hooks.afterIssuerLock?.(values, this);
        return 0;
      },
      $executeRawUnsafe: async (...args: any[]) => {
        this.locks.push(args);
        const key =
          args.length >= 3 ? `row:${args[2]}` : `series:${args[1]}`;
        this.timeline.push(key);
        await this.acquire(key, owner);
        this.hooks.onLock?.(args, this);
        return 0;
      },
    };
    for (const t of TABLES) tx[t] = this.delegate(t);
    return tx;
  }

  /** Cliente con `$transaction` (rollback si el callback lanza). */
  client(): any {
    const tx = this.tx();
    return {
      ...tx,
      $transaction: async (cb: (tx: any) => Promise<any>) => {
        const copy: Tables = {};
        for (const [name, rows] of Object.entries(this.tables)) {
          copy[name] = rows.map((r) => ({ ...r }));
        }
        const owner = this.advisoryLocks ? Symbol('tx') : undefined;
        try {
          return await cb(owner ? this.tx(owner) : tx);
        } catch (error) {
          if (!this.rollback) throw error;
          for (const name of Object.keys(this.tables)) {
            this.tables[name].splice(
              0,
              this.tables[name].length,
              ...copy[name],
            );
          }
          throw error;
        } finally {
          if (owner) this.releaseAll(owner);
        }
      },
    };
  }
}
