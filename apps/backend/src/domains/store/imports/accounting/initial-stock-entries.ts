import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PRESENTED_DECLARATION_STATUSES } from '../../accounting/journal-entries/journal-entry-flow.service';
import { importScopedExecuteRaw, importScopedQueryRaw, importScopedSql, tenantSql } from '../common/import-tenant-sql';
import type { RevertBlockReason } from '../contracts/imports-contract';
import { readEntryChains, type EntryChainState } from './entry-reversal-chain';
import { INITIAL_STOCK_REGISTER, INITIAL_STOCK_REGISTER_EFFECT } from './initial-stock-period';
import {
  ImportEntryReversalAdapter,
  withEntryReversalRetry,
  type EntryReversalAttempt,
  type ImportEntryReversalResult,
} from './import-entry-reversal.adapter';

/**
 * Initial stock against historical entries (odd/tasks/importador-universal.md
 * §6.5.1, u3-11). When a store loads the entries of its former system, the
 * entry of its initial stock (`inventory.adjusted` of an `initial_load`) would
 * count the same goods twice. The person chooses which loads to take out; each
 * one is reversed by itself with {@link ImportEntryReversalAdapter}, and comes
 * back when the historical entries are undone.
 *
 * What a run took out is written down in one item of the run
 * ({@link INITIAL_STOCK_REGISTER}) with one effect per load:
 * `ref_id` = the original entry, `compensated_by_ref_id` = the entry that made
 * it count again. That item is not something the person undoes, so the undo
 * and the counters of the run leave it out.
 */

type Db = Prisma.TransactionClient;

const REGISTER_ACTION = 'linked';

/** Most loads reversed in the transaction of the entries; with more, by pages before it (§6.5.1 point 1.3). */
export const INITIAL_STOCK_IN_TABLE_MAX = 500;
export const INITIAL_STOCK_PAGE = 100;

const SOURCE_TYPE = 'inventory.adjusted';

export interface EntityScope {
  organization_id: number;
  accounting_entity_id: number;
}

export interface InitialStockRun {
  id: number;
  public_id: string;
  number: number;
  store_id: number;
  organization_id: number;
  user_id: number | null;
}

/** An entry whose effect may have to go out or come back. */
export interface EntryFacts {
  id: number;
  entry_number: string;
  /** AAAA-MM-DD. */
  entry_date: string;
  period_id: number;
  period_name: string;
  period_open: boolean;
  declared: boolean;
  reconciled: boolean;
}

export interface InitialStockLoad {
  /** The original entry. */
  entry_id: number;
  chain: EntryChainState;
  /** AAAA-MM-DD of the entry. */
  date: string;
  /** What it leaves in the inventory accounts. */
  amount: Prisma.Decimal;
  store_id: number;
  store_name: string;
  /** Import that loaded it, if one did. */
  run_id: number | null;
  run_number: number | null;
  facts: EntryFacts;
  /** This load of entries already took it out: it goes on where it was cut. */
  out: boolean;
}

export interface InitialStockRegisterHead {
  item_id: bigint;
  table_id: bigint;
  /** Code that starts every inventory account. */
  prefix: string;
}
export interface InitialStockRegister extends InitialStockRegisterHead {
  loads: { effect_id: bigint; entry_id: number; restored_by: number | null; stock_undone: boolean }[];
}

/** Why the effect of an entry cannot move with its own date (§6.5.1 point 1.2). */
export function factsProblem(f: Pick<EntryFacts, 'reconciled' | 'declared' | 'period_open' | 'period_name'>): { reason: RevertBlockReason; message: string } | null {
  if (f.reconciled) return { reason: 'entry_reconciled', message: 'está en una conciliación bancaria' };
  if (f.declared) return { reason: 'declaration_presented', message: 'ya presentaste la declaración de su periodo' };
  if (!f.period_open) return { reason: 'period_closed', message: `el periodo ${f.period_name} está cerrado` };
  return null;
}

const isoDay = (date: Date): string => date.toISOString().slice(0, 10);
const chunks = <T>(items: readonly T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let at = 0; at < items.length; at += size) out.push(items.slice(at, at + size));
  return out;
};

/** A load that could not go out or come back: the transaction that asked for it rolls back. */
export class InitialStockBlockedError extends Error {
  constructor(
    readonly reason: RevertBlockReason,
    readonly entry_id: number,
    message: string,
  ) {
    super(message);
    this.name = 'InitialStockBlockedError';
  }
}

@Injectable()
export class InitialStockEntries {
  private readonly logger = new Logger(InitialStockEntries.name);

  constructor(private readonly reversal: ImportEntryReversalAdapter = new ImportEntryReversalAdapter()) {}

  // ── Reads ──────────────────────────────────────────────────────────────────

  /** Facts of entries of one entity, by id. */
  async facts(db: Db, scope: EntityScope, ids: readonly number[]): Promise<Map<number, EntryFacts>> {
    const out = new Map<number, EntryFacts>();
    for (const part of chunks([...new Set(ids)], 1000)) {
      const rows = await importScopedQueryRaw<(Omit<EntryFacts, 'entry_date'> & { entry_date: Date })[]>(
        db,
        importScopedSql`SELECT e."id", e."entry_number", e."entry_date", p."id" AS period_id, p."name" AS period_name,
            (p."status"::text = 'open') AS period_open,
            EXISTS (SELECT 1 FROM "bank_reconciliation_matches" m WHERE m."accounting_entry_id" = e."id") AS reconciled,
            EXISTS (SELECT 1 FROM "tax_declaration_drafts" d
              WHERE d."organization_id" = e."organization_id" AND d."accounting_entity_id" = e."accounting_entity_id"
                AND d."status"::text = ANY(${[...PRESENTED_DECLARATION_STATUSES]}::text[])
                AND d."period_start" < date_trunc('day', e."entry_date") + interval '1 day'
                AND d."period_end" >= date_trunc('day', e."entry_date")) AS declared
          FROM "accounting_entries" e JOIN "fiscal_periods" p ON p."id" = e."fiscal_period_id"
          WHERE e."id" = ANY(${part}::int[]) AND e."accounting_entity_id" = ${scope.accounting_entity_id}
            AND ${tenantSql({ organization_id: scope.organization_id }, 'e')}`,
      );
      for (const r of rows) out.set(Number(r.id), { ...r, id: Number(r.id), period_id: Number(r.period_id), entry_date: isoDay(new Date(r.entry_date)) });
    }
    return out;
  }

  /**
   * Every initial load of the entity that still counts, whoever made it
   * (§6.5.1 point 1.1), and the ones of `taken`: what the run took out before
   * it was cut is part of what the person compared.
   */
  async live(db: Db, scope: EntityScope, prefix: string, taken: ReadonlySet<number> = new Set()): Promise<InitialStockLoad[]> {
    const rows = await importScopedQueryRaw<
      { id: number; entry_date: Date; amount: Prisma.Decimal; store_id: number | null; store_name: string | null; run_id: number | null; run_number: number | null }[]
    >(
      db,
      importScopedSql`SELECT e."id", e."entry_date", COALESCE(l.amount, 0) AS amount, s."id" AS store_id, s."name" AS store_name,
          r."id" AS run_id, r."number" AS run_number
        FROM "accounting_entries" e
        JOIN "inventory_adjustments" a ON a."id" = e."source_id" AND a."organization_id" = e."organization_id" AND a."adjustment_type"::text = 'initial_load'
        JOIN "inventory_locations" w ON w."id" = a."location_id"
        LEFT JOIN "stores" s ON s."id" = COALESCE(e."store_id", w."store_id") AND s."organization_id" = e."organization_id"
        LEFT JOIN LATERAL (
          SELECT SUM(x."debit_amount" - x."credit_amount") AS amount FROM "accounting_entry_lines" x
          JOIN "chart_of_accounts" c ON c."id" = x."account_id"
          WHERE x."entry_id" = e."id" AND starts_with(c."code", ${prefix})
        ) l ON true
        LEFT JOIN LATERAL (
          SELECT f."run_id" FROM "import_run_effects" f
          WHERE f."kind" = 'inventory_adjustment' AND f."ref_id" = a."id" AND f."organization_id" = e."organization_id"
          ORDER BY f."id" LIMIT 1
        ) i ON true
        LEFT JOIN "import_runs" r ON r."id" = i."run_id" AND r."organization_id" = e."organization_id"
        WHERE ${tenantSql({ organization_id: scope.organization_id }, 'e')} AND e."accounting_entity_id" = ${scope.accounting_entity_id}
          AND e."source_type" = ${SOURCE_TYPE} AND e."status"::text IN ('posted', 'voided')
        ORDER BY e."entry_date", e."id"`,
    );
    const chains = await readEntryChains(db, scope, rows.map((r) => Number(r.id)));
    const out = (id: number): boolean => taken.has(id) && chains.get(id)?.kind === 'reverted';
    const live = rows.filter((r) => chains.get(Number(r.id))?.kind === 'live' || out(Number(r.id)));
    const facts = await this.facts(db, scope, live.map((r) => chains.get(Number(r.id))!.last_id));
    return live.flatMap((r) => {
      const chain = chains.get(Number(r.id))!;
      const own = facts.get(chain.last_id);
      if (!own) return [];
      return [{
        entry_id: Number(r.id),
        chain,
        date: isoDay(new Date(r.entry_date)),
        amount: new Prisma.Decimal(r.amount),
        store_id: Number(r.store_id ?? 0),
        store_name: r.store_name ?? 'Bodega central',
        run_id: r.run_id === null ? null : Number(r.run_id),
        run_number: r.run_number === null ? null : Number(r.run_number),
        facts: own,
        out: out(Number(r.id)),
      }];
    });
  }

  /** Initial loads of this same run whose entry is not in the books yet: it is posted after their commit. */
  async unposted(db: Db, run: Pick<InitialStockRun, 'id' | 'store_id'>): Promise<number> {
    const [found] = await importScopedQueryRaw<{ n: number }[]>(
      db,
      importScopedSql`SELECT COUNT(*)::int AS n FROM "import_run_effects" f
        JOIN "inventory_adjustments" a ON a."id" = f."ref_id" AND a."organization_id" = f."organization_id" AND a."adjustment_type"::text = 'initial_load'
        WHERE f."run_id" = ${run.id} AND ${tenantSql({ store_id: run.store_id }, 'f')} AND f."kind" = 'inventory_adjustment'
          AND f."compensated_by_ref_id" IS NULL
          AND EXISTS (SELECT 1 FROM "import_run_effects" g WHERE g."item_id" = f."item_id" AND g."run_id" = f."run_id"
            AND g."kind" = 'accounting_entry' AND g."ref_status" IN ('emit_pending', 'pending') AND COALESCE(g."amount", 0) <> 0)
          AND NOT EXISTS (SELECT 1 FROM "accounting_entries" e WHERE e."organization_id" = f."organization_id"
            AND e."source_type" = ${SOURCE_TYPE} AND e."source_id" = a."id")`,
    );
    return Number(found?.n ?? 0);
  }

  // ── What a run took out ────────────────────────────────────────────────────

  /** The register without its loads: an undo asks for it once per entry. */
  async head(db: Db, run: Pick<InitialStockRun, 'id' | 'store_id'>, table_id: bigint): Promise<InitialStockRegisterHead | null> {
    const [item] = await importScopedQueryRaw<{ id: bigint; table_id: bigint; group_key: string }[]>(
      db,
      importScopedSql`SELECT i."id", i."table_id", i."group_key" FROM "import_run_items" i
        WHERE i."run_id" = ${run.id} AND ${tenantSql({ store_id: run.store_id }, 'i')} AND i."entity" = ${INITIAL_STOCK_REGISTER}
          AND i."table_id" = ${table_id}
        ORDER BY i."id" LIMIT 1`,
    );
    return item ? { item_id: BigInt(item.id), table_id: BigInt(item.table_id), prefix: item.group_key } : null;
  }

  async register(db: Db, run: Pick<InitialStockRun, 'id' | 'store_id'>, table_id: bigint): Promise<InitialStockRegister | null> {
    const store = { store_id: run.store_id };
    const head = await this.head(db, run, table_id);
    if (!head) return null;
    const loads = await importScopedQueryRaw<{ id: bigint; ref_id: number; compensated_by_ref_id: number | null; stock_undone: boolean }[]>(
      db,
      importScopedSql`SELECT f."id", f."ref_id", f."compensated_by_ref_id",
          EXISTS (SELECT 1 FROM "accounting_entries" e
            JOIN "import_run_effects" a ON a."organization_id" = e."organization_id" AND a."kind" = 'inventory_adjustment'
              AND a."ref_id" = e."source_id" AND a."compensated_by_ref_id" IS NOT NULL
            WHERE e."id" = f."ref_id" AND e."organization_id" = f."organization_id") AS stock_undone
        FROM "import_run_effects" f
        WHERE f."run_id" = ${run.id} AND ${tenantSql(store, 'f')} AND f."item_id" = ${head.item_id} AND f."kind" = ${INITIAL_STOCK_REGISTER_EFFECT}
        ORDER BY f."id"`,
    );
    return {
      ...head,
      loads: loads.map((l) => ({
        effect_id: BigInt(l.id),
        entry_id: Number(l.ref_id),
        restored_by: l.compensated_by_ref_id === null ? null : Number(l.compensated_by_ref_id),
        stock_undone: l.stock_undone,
      })),
    };
  }

  /** Tables of the run that took loads out. */
  async registers(db: Db, run: Pick<InitialStockRun, 'id' | 'store_id'>): Promise<InitialStockRegister[]> {
    const items = await importScopedQueryRaw<{ table_id: bigint }[]>(
      db,
      importScopedSql`SELECT i."table_id" FROM "import_run_items" i
        WHERE i."run_id" = ${run.id} AND ${tenantSql({ store_id: run.store_id }, 'i')} AND i."entity" = ${INITIAL_STOCK_REGISTER} ORDER BY i."id"`,
    );
    const out: InitialStockRegister[] = [];
    for (const { table_id } of items) {
      const found = await this.register(db, run, BigInt(table_id));
      if (found) out.push(found);
    }
    return out;
  }

  /**
   * Historical entries of the run that still count and move inventory. `but`:
   * items whose undo is being written now.
   */
  async historical(db: Db, run: Pick<InitialStockRun, 'id' | 'store_id'>, register: Pick<InitialStockRegister, 'table_id' | 'prefix'>, but: readonly number[] = []): Promise<{ published: boolean; live: number[] }> {
    const store = { store_id: run.store_id };
    const [any] = await importScopedQueryRaw<{ id: bigint }[]>(
      db,
      importScopedSql`SELECT i."id" FROM "import_run_items" i
        WHERE i."run_id" = ${run.id} AND ${tenantSql(store, 'i')} AND i."table_id" = ${register.table_id}
          AND i."entity" = 'journal_entries' AND i."action" = 'posted' LIMIT 1`,
    );
    if (!any) return { published: false, live: [] };
    const rows = await importScopedQueryRaw<{ id: bigint }[]>(
      db,
      importScopedSql`SELECT i."id" FROM "import_run_items" i
        JOIN "accounting_entries" e ON e."id" = i."entity_id" AND e."organization_id" = i."organization_id"
        WHERE i."run_id" = ${run.id} AND ${tenantSql(store, 'i')} AND i."table_id" = ${register.table_id}
          AND i."entity" = 'journal_entries' AND i."action" = 'posted' AND i."revert_status" <> 'reverted'
          AND e."status"::text = 'posted' AND i."id" <> ALL(${but.map(BigInt)}::bigint[])
          AND EXISTS (SELECT 1 FROM "accounting_entry_lines" l JOIN "chart_of_accounts" c ON c."id" = l."account_id"
            WHERE l."entry_id" = e."id" AND starts_with(c."code", ${register.prefix}))
        ORDER BY i."id"`,
    );
    return { published: true, live: rows.map((r) => Number(r.id)) };
  }

  /**
   * Loads that have to count again, and the first one that cannot (§6.5.1
   * point 1.4). A load whose stock was undone meanwhile stays out.
   */
  async toRestore(db: Db, scope: EntityScope, register: InitialStockRegister): Promise<{ entry_ids: number[]; problem: { reason: RevertBlockReason; entry_id: number } | null }> {
    const wanted = register.loads.filter((l) => l.restored_by === null && !l.stock_undone).map((l) => l.entry_id);
    const chains = await readEntryChains(db, scope, wanted);
    const out = wanted.filter((id) => chains.get(id)?.kind === 'reverted');
    const facts = await this.facts(db, scope, out.map((id) => chains.get(id)!.last_id));
    for (const id of out) {
      const own = facts.get(chains.get(id)!.last_id);
      const problem = own ? factsProblem(own) : { reason: 'not_found' as const };
      if (problem) return { entry_ids: out, problem: { reason: problem.reason, entry_id: id } };
    }
    return { entry_ids: out, problem: null };
  }

  // ── Writes ─────────────────────────────────────────────────────────────────

  /**
   * Reverses `entry_ids` inside `tx` and writes them down. All or nothing: one
   * that cannot throws {@link InitialStockBlockedError}. Idempotent: a load
   * already out by the chain writes no second reversal.
   */
  async takeOut(
    tx: Db,
    run: InitialStockRun,
    scope: EntityScope,
    table_id: bigint,
    prefix: string,
    entry_ids: readonly number[],
    amounts: ReadonlyMap<number, Prisma.Decimal>,
    attempt?: EntryReversalAttempt,
  ): Promise<void> {
    if (entry_ids.length === 0) return;
    const item_id = (await this.head(tx, run, table_id))?.item_id ?? (await this.open(tx, run, table_id, prefix));
    for (const entry_id of entry_ids) {
      const done = await this.move('revert', tx, run, scope, entry_id, attempt);
      this.assertDone(done, entry_id);
      await importScopedExecuteRaw(
        tx,
        importScopedSql`INSERT INTO "import_run_effects" ("run_id", "store_id", "organization_id", "item_id", "kind", "ref_table", "ref_id", "amount", "ref_status")
          SELECT i."run_id", i."store_id", i."organization_id", i."id", ${INITIAL_STOCK_REGISTER_EFFECT}, 'accounting_entries', ${entry_id}::int, ${amounts.get(entry_id)?.toFixed(2) ?? null}::numeric, 'posted'
          FROM "import_run_items" i
          WHERE i."id" = ${item_id} AND ${tenantSql({ store_id: run.store_id }, 'i')}
            AND NOT EXISTS (SELECT 1 FROM "import_run_effects" f WHERE f."item_id" = i."id" AND f."ref_id" = ${entry_id} AND f."kind" = ${INITIAL_STOCK_REGISTER_EFFECT} AND f."compensated_by_ref_id" IS NULL)`,
      );
    }
  }

  private async open(tx: Db, run: InitialStockRun, table_id: bigint, prefix: string): Promise<bigint> {
    // One register per sheet of entries (`table_id`); it is no record of the store, so it has no `entity_id`.
    const [item] = await importScopedQueryRaw<{ id: bigint }[]>(
      tx,
      importScopedSql`INSERT INTO "import_run_items" ("run_id", "store_id", "organization_id", "table_id", "entity", "entity_id", "action", "group_key", "undo_mode", "revert_status")
        SELECT r."id", r."store_id", r."organization_id", ${table_id}, ${INITIAL_STOCK_REGISTER}, NULL, ${REGISTER_ACTION}, ${prefix}, 'exact', 'not_applicable'
        FROM "import_runs" r WHERE r."id" = ${run.id} AND ${tenantSql({ store_id: run.store_id }, 'r')}
        RETURNING "id"`,
    );
    if (!item) throw new Error(`import run ${run.id} is not of store ${run.store_id}`);
    return BigInt(item.id);
  }

  /** Makes `entry_ids` count again inside `tx`, once each. */
  async bringBack(tx: Db, run: InitialStockRun, scope: EntityScope, register: InitialStockRegister, entry_ids: readonly number[], attempt?: EntryReversalAttempt): Promise<void> {
    for (const entry_id of entry_ids) {
      const done = await this.move('restore', tx, run, scope, entry_id, attempt);
      this.assertDone(done, entry_id);
      await importScopedExecuteRaw(
        tx,
        importScopedSql`UPDATE "import_run_effects" SET "compensated_by_ref_id" = ${done.compensation.ref_id}
          WHERE "run_id" = ${run.id} AND ${tenantSql({ store_id: run.store_id })} AND "item_id" = ${register.item_id}
            AND "kind" = ${INITIAL_STOCK_REGISTER_EFFECT} AND "ref_id" = ${entry_id} AND "compensated_by_ref_id" IS NULL`,
      );
    }
  }

  private move(
    way: 'revert' | 'restore',
    tx: Db,
    run: InitialStockRun,
    scope: EntityScope,
    entry_id: number,
    attempt?: EntryReversalAttempt,
  ): Promise<ImportEntryReversalResult> {
    const input = {
      entry_id,
      ...scope,
      user_id: run.user_id,
      run_number: run.number,
      open_period_only: true,
      reason:
        way === 'revert'
          ? `El inventario inicial ya viene en los asientos de la importación #${run.number}`
          : `Se deshicieron los asientos de la importación #${run.number}: el inventario inicial vuelve a contar`,
    };
    const ctx = { tx, revert_public_id: run.public_id, now: new Date() };
    const write = (proof: EntryReversalAttempt) =>
      way === 'revert' ? this.reversal.revert(input, { ...ctx, attempt: proof }) : this.reversal.restore(input, { ...ctx, attempt: proof });
    // Without a proof, whoever opened the transaction runs it again on a conflict.
    return attempt ? write(attempt) : withEntryReversalRetry(write, { delays_ms: [] });
  }

  private assertDone(done: ImportEntryReversalResult, entry_id: number): asserts done is Extract<ImportEntryReversalResult, { status: 'reverted' }> {
    if (done.status === 'reverted') return;
    const said = done.status === 'blocked' ? done.message : undefined;
    throw new InitialStockBlockedError(done.reason, entry_id, said ?? `No se pudo mover la carga inicial (asiento ${entry_id}): ${done.reason}`);
  }

  /**
   * Leaves the initial stock of a run as it must be (§6.5.1 points 1.3 and
   * 1.4), in pages: what it took out comes back when its entries were never
   * published, or when none that moves inventory is left. Idempotent and
   * resumable: `page` opens one transaction per page. Returns how many loads
   * came back and how many still wait.
   */
  async settle(
    db: Db,
    run: InitialStockRun,
    page: <T>(fn: (tx: Db, attempt: EntryReversalAttempt) => Promise<T>) => Promise<T>,
  ): Promise<{ restored: number; waiting: number }> {
    const out = { restored: 0, waiting: 0 };
    for (const { table_id } of await this.registers(db, run)) {
      for (;;) {
        const step = await page(async (tx, attempt) => {
          const register = await this.register(tx, run, table_id);
          if (!register) return { done: true, restored: 0, waiting: 0 };
          const { published, live } = await this.historical(tx, run, register);
          if (live.length > 0) return { done: true, restored: 0, waiting: 0 };
          const scope = await this.scopeOf(tx, run, register);
          const ids = scope ? (await this.toRestore(tx, scope, register)).entry_ids : [];
          const part = ids.slice(0, INITIAL_STOCK_PAGE);
          if (scope) await this.bringBack(tx, run, scope, register, part, attempt);
          const left = ids.length - part.length;
          // A load that never got its entries starts from zero the next time.
          if (left === 0) await (published ? this.close(tx, run, register) : this.forget(tx, run, register));
          return { done: left === 0, restored: part.length, waiting: 0 };
        }).catch((error: unknown) => {
          if (!(error instanceof InitialStockBlockedError)) throw error;
          this.logger.warn(`import ${run.public_id}: initial stock not restored: ${error.message}`);
          return { done: true, restored: 0, waiting: 1 };
        });
        out.restored += step.restored;
        out.waiting += step.waiting;
        if (step.done) break;
      }
    }
    return out;
  }

  /** Entity of the loads: the one of their entries. */
  async scopeOf(db: Db, run: Pick<InitialStockRun, 'organization_id'>, register: InitialStockRegister): Promise<EntityScope | null> {
    if (register.loads.length === 0) return null;
    const entry = await db.accounting_entries.findFirst({
      where: { id: register.loads[0].entry_id, organization_id: run.organization_id },
      select: { accounting_entity_id: true },
    });
    return entry?.accounting_entity_id ? { organization_id: run.organization_id, accounting_entity_id: entry.accounting_entity_id } : null;
  }

  /** Nothing else will come back: what stays out lost its stock, or somebody already put it back. */
  private async close(tx: Db, run: InitialStockRun, register: InitialStockRegister): Promise<void> {
    await importScopedExecuteRaw(
      tx,
      importScopedSql`UPDATE "import_run_effects" SET "ref_status" = 'none'
        WHERE "run_id" = ${run.id} AND ${tenantSql({ store_id: run.store_id })} AND "item_id" = ${register.item_id} AND "compensated_by_ref_id" IS NULL`,
    );
  }

  private async forget(tx: Db, run: InitialStockRun, register: InitialStockRegister): Promise<void> {
    const store = { store_id: run.store_id };
    await importScopedExecuteRaw(
      tx,
      importScopedSql`DELETE FROM "import_run_effects" WHERE "run_id" = ${run.id} AND ${tenantSql(store)} AND "item_id" = ${register.item_id}`,
    );
    await importScopedExecuteRaw(
      tx,
      importScopedSql`DELETE FROM "import_run_items" WHERE "run_id" = ${run.id} AND ${tenantSql(store)} AND "id" = ${register.item_id} AND "entity" = ${INITIAL_STOCK_REGISTER}`,
    );
  }
}
