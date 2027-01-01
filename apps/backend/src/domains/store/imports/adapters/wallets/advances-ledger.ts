import { Prisma } from '@prisma/client';
import { findExistingOpenings } from '../../../accounting/journal-entries/journal-entries.service';
import { historyOfPortfolio } from '../../accounting/portfolio-overlap';
import { ImportTableError } from '../../apply/import-apply.types';
import { importScopedSql, tenantSql } from '../../common/import-tenant-sql';
import { ADVANCES_KIND } from '../../staging/staging.types';
import { query, record, type AccountingTableReader, type Db, type Tenant } from '../accounting/accounting-table-reader';
import { balanceOfRun, type OpeningBalancesImportTarget } from '../accounting/opening-balances.import-target';
import { isIsoDay } from '../accounting/opening-balances.plan';
import type { ComingHistoryReader } from '../accounting/receivables-opening.import-target';
import { advancesCards, advancesColumn, advancesWithoutEntry, type AdvancesBooks, type AdvancesCard, type AdvancesPart } from './advances';

/**
 * The account of the advances against the books (PERLA-O6 c), for the
 * balances in favour (u6-09) and the layaway plans (u6-10): the card of the
 * review, and whether its answer still holds when the table loads.
 */

/** What one target brings in this import, in the account its key resolves to. */
export interface RunAdvances extends Pick<AdvancesPart, 'source' | 'account' | 'amount' | 'included' | 'late'> {
  cutoff: string;
  /** Stores that share the books; `null`: each one keeps its own. */
  shared: number | null;
  entity_id: number | null;
}

export interface BringsAdvances {
  advancesPart(tenant: Tenant, run_id: number): Promise<RunAdvances | null>;
}

export interface AdvancesTexts {
  /** «estos saldos a favor» */
  these: string;
  /** «Los saldos a favor»: what other imports loaded without entry. */
  taken: string;
}

export interface AdvancesLedgerDeps {
  /** Read when they are needed: another module may register them later. */
  history?: () => ComingHistoryReader | null;
  opening?: () => Pick<OpeningBalancesImportTarget, 'comingOpening'> | null;
}

const D = (value: unknown): Prisma.Decimal => new Prisma.Decimal((value as Prisma.Decimal.Value | null | undefined) ?? 0);
const SOURCES = ['wallets', 'layaway'] as const satisfies readonly AdvancesPart['source'][];
/** Who shares the account of the advances: the store, or the organization when it keeps one set of books. */
const booksTenant = (tenant: Tenant, shared: number | null): { store_id: number } | { organization_id: number } =>
  shared === null ? { store_id: tenant.store_id } : { organization_id: tenant.organization_id };

export class AdvancesLedger {
  constructor(
    private readonly reader: AccountingTableReader,
    private readonly base: () => Db,
    private readonly deps: AdvancesLedgerDeps,
  ) {}

  /** One card per account, adding what every source brings and what was already loaded without entry. */
  async cards(tenant: Tenant, run_id: number, sources: readonly BringsAdvances[]): Promise<AdvancesCard[]> {
    const db = this.base();
    const brought: RunAdvances[] = [];
    for (const source of sources) {
      const part = await source.advancesPart(tenant, run_id);
      if (part) brought.push(part);
    }
    const cards: AdvancesCard[] = [];
    for (const code of new Set(brought.map((p) => p.account.code))) {
      const own = brought.filter((p) => p.account.code === code);
      const [{ account, shared, entity_id }] = own;
      const cutoff = own.map((p) => p.cutoff).sort().pop() as string;
      const books = await this.booksOf(db, tenant, entity_id, run_id, code, cutoff, false);
      if (!books) continue;
      const parts: AdvancesPart[] = [];
      for (const source of SOURCES) {
        const asked = { account_codes: [code], source };
        parts.push({
          source,
          account,
          amount: own.filter((p) => p.source === source).reduce((sum, p) => sum.plus(p.amount), D(0)),
          included: own.filter((p) => p.source === source).reduce((sum, p) => sum.plus(p.included ?? p.amount), D(0)),
          late: own.filter((p) => p.source === source).reduce((sum, p) => sum.plus(p.late ?? 0), D(0)),
          already: (await advancesWithoutEntry(db, booksTenant(tenant, shared), asked)).amount,
          elsewhere: (await advancesWithoutEntry(db, booksTenant(tenant, shared), { ...asked, not_run_id: run_id })).amount,
        });
      }
      cards.push(...advancesCards(parts, new Map([[code, books]]), cutoff));
    }
    return cards;
  }

  /**
   * What the balance and the historical entries leave in the account of the
   * advances up to the cut-off: the ones in the books and, in the preview, the
   * ones of this same import. `null` = neither: there is nothing to ask.
   */
  async booksOf(db: Db, tenant: Tenant, entity_id: number | null, run_id: number, code: string, until: string, loading: boolean): Promise<AdvancesBooks | null> {
    // At the load they already went first: a sheet that failed brings nothing.
    const balance = loading ? null : await balanceOfRun(db, this.reader, tenant.store_id, run_id);
    const comes = !!balance && balance.status !== 'applied';
    const coming = comes ? (await this.deps.opening?.()?.comingOpening(db, tenant, entity_id, run_id)) ?? null : null;
    const replaced = comes ? Number(/^replace:(\d+)/.exec(balance.answers.opening_exists ?? '')?.[1] ?? 0) : 0;
    const live = entity_id === null
      ? []
      : (await findExistingOpenings(db, { organization_id: tenant.organization_id, accounting_entity_id: entity_id })).filter((o) => o.status === 'posted' && o.entry_id !== replaced);
    let net = D(0);
    if (live.length > 0) {
      const [found] = await query<{ net: unknown }>(
        db,
        importScopedSql`SELECT SUM(l."credit_amount" - l."debit_amount")::text AS net FROM "accounting_entries" e
          JOIN "accounting_entry_lines" l ON l."entry_id" = e."id" JOIN "chart_of_accounts" c ON c."id" = l."account_id"
          WHERE ${tenantSql({ organization_id: tenant.organization_id }, 'e')} AND e."id" = ANY(${live.map((o) => o.entry_id)}::int[]) AND c."code" = ${code}`,
      );
      net = net.plus(D(found?.net));
    }
    for (const line of coming?.lines ?? []) if (line.account_code === code) net = net.plus(line.credit).minus(line.debit);
    // The account of the key (a leaf), not its 4 digits: 2805 also has advances that are not of these customers.
    const booked = entity_id === null ? null : await historyOfPortfolio(db, { organization_id: tenant.organization_id, accounting_entity_id: entity_id }, code, until);
    const brought = loading ? null : (await this.deps.history?.()?.comingNet(db, tenant, entity_id, run_id, code, until)) ?? null;
    for (const history of [booked, brought]) if (history) net = net.minus(history.net);
    // A balance of this import that cannot be read yet says nothing: it blocks
    // the import, and once it is corrected its card is asked with its figures.
    if (live.length === 0 && !coming && !booked && !brought) return null;
    return { net, opening_dates: [...new Set([...live.map((o) => o.entry_date), ...(coming ? [coming.date] : [])])].sort(), history: !!booked || !!brought };
  }

  /**
   * The answer about the advances still speaks of the books of now: a balance
   * that failed, or that somebody loaded or undid after the review, would
   * leave these advances in no books, or twice. And what other imports loaded
   * without entry takes its share of that account without moving it: two
   * reviewed at once would both count on the same money.
   */
  async assertAnswer(
    tx: Db,
    tenant: Tenant,
    entity_id: number,
    { includes, answer, code, run_id, cutoff, shared }: { includes: boolean; answer: string | undefined; code: string; run_id: number; cutoff: string; shared: number | null },
    { these, taken }: AdvancesTexts,
  ): Promise<void> {
    const asksAgain = (message: string): ImportTableError => new ImportTableError('decision_required', message);
    const changed = `La cuenta de anticipos de clientes cambió en tu contabilidad después de que revisaste la importación. Responde otra vez si ya incluye ${these} y vuelve a cargar esta tabla`;
    const [card] = await query<{ suggested: unknown }>(
      tx,
      importScopedSql`SELECT d."suggested" FROM "import_decisions" d
        WHERE d."run_id" = ${run_id} AND ${tenantSql({ store_id: tenant.store_id }, 'd')} AND d."table_id" IS NULL AND d."kind" = ${ADVANCES_KIND}
          AND d."status" = 'resolved' AND d."suggested" ->> 'column' = ${advancesColumn(code)}
        ORDER BY d."id" DESC LIMIT 1`,
    );
    const seen = record(record(card?.suggested).details);
    const until = isIsoDay(seen.cutoff_date) ? seen.cutoff_date : cutoff;
    const books = await this.booksOf(tx, tenant, entity_id, run_id, code, until, true);
    if (includes) {
      if (!books || books.net.lte(0)) {
        throw asksAgain(`Dijiste que tu contabilidad ya incluye ${these}, pero ningún balance ni asiento publicado los trae en esa cuenta. No los cargamos para no dejarlos sin contabilizar: carga primero el balance o los asientos, o responde que no los incluye, y vuelve a cargar esta tabla`);
      }
      if (!books.net.eq(D(seen.balance))) throw asksAgain(changed);
      const elsewhere = await advancesWithoutEntry(tx, booksTenant(tenant, shared), { account_codes: [code], not_run_id: run_id });
      if (!elsewhere.amount.eq(D(seen.loaded_elsewhere))) {
        throw asksAgain(`${taken} que otras importaciones cargaron sin asiento cambiaron después de que revisaste esta: cuentan con el mismo saldo de tu contabilidad. Responde otra vez si ya incluye ${these} y vuelve a cargar esta tabla`);
      }
      return;
    }
    // They post their entries: only books that have MORE than what the person saw may bring them now.
    if (books?.net.gt(answer === undefined ? 0 : D(seen.balance))) throw asksAgain(changed);
  }
}
