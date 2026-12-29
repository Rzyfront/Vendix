import { HttpException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '../../../../../common/errors/vendix-http.exception';
import { computeNitDv } from '../../../../../common/utils/nit.util';
import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { presentedDeclarationLabel, PRESENTED_DECLARATION_STATUSES } from '../../../accounting/journal-entries/journal-entry-flow.service';
import { splitStoredTaxId } from '../../../accounting/third-parties/third-party-search';
import { EntryPeriodClosedError } from '../../accounting/entry-periods';
import { mayInBooks } from '../../accounting/shared-books';
import { PrismaImportApplyPermissions } from '../../apply/import-apply.providers';
import { ImportTableError } from '../../apply/import-apply.types';
import { importScopedExecuteRaw, importScopedQueryRaw, importScopedSql, tenantSql, type ImportScopedSql } from '../../common/import-tenant-sql';
import type { ImportJobSnapshot } from '../../contracts/import-target-handler.types';
import type { ImportStagingRow, ImportTargetKey } from '../../contracts/imports-contract';
import { decisionColumn } from '../../staging/import-staging-decisions.service';
import { STAGING_IGNORED_TABLE_STATUSES, importDecisionKey } from '../../staging/staging.types';
import { chosenValue, type ChartOfAccountsImportTarget, type ComingAccount } from './chart-of-accounts.import-target';
import type { OpeningAccount as PlanAccount, OpeningCutoffInput } from './opening-balances.plan';

/**
 * What the targets that post entries read the same way (§6.1): their table and
 * the chart sheets of its run, the chart of accounts as this import leaves it,
 * who loads and the third parties of the lines. Taken out of the opening
 * balances (u3-10) when the historical entries (u3-11) needed it too.
 */

export type Db = Prisma.TransactionClient;

export const NUMBER_RETRIES = 3;
export const numberConflict = () =>
  new ImportTableError('IMPORT_TABLE_NUMBER_CONFLICT', 'Otra operación numeró asientos a la vez; vuelve a intentar', { retries: NUMBER_RETRIES });

/** `IMP-<run>-`: the number an entry of a run has until its table ends (§6.1). */
export const provisionalPrefix = (run_public_id: string): string => `IMP-${run_public_id}-`;

export const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
export const isoDay = (date: Date): string => date.toISOString().slice(0, 10);
export const query = <T>(db: Pick<Db, '$queryRaw'>, sql: ImportScopedSql): Promise<T[]> => importScopedQueryRaw<T[]>(db, sql);

/**
 * A stored document that is one of `wanted(digits)`, with or without its check
 * digit. By equality: thousands of documents against thousands of people.
 */
export const storedDigitsWanted = (column: Prisma.Sql): Prisma.Sql => {
  const digits = Prisma.sql`regexp_replace(COALESCE(${column}, ''), '\\D', '', 'g')`;
  return Prisma.sql`(${digits} IN (SELECT w.digits FROM wanted w) OR left(${digits}, -1) IN (SELECT w.digits FROM wanted w))`;
};

/** What `third_party_tax_id` holds in the lines and in the documents. */
export const PARTY_TAX_ID_MAX = 50;

/**
 * Number and check digit of a document, however the file writes it: the same
 * company is one third party in the opening balance, in the historical entries
 * and in the portfolio («900123456-8», «900.123.456», «9001234568»). A check
 * digit stuck to the number is told only for a company NIT whose digit is
 * right: an id card of 10 digits is left as it is.
 */
export function partyTaxId(tax_id: string | null | undefined): { digits: string; dv: string | null } {
  const { digits, dv } = splitStoredTaxId(tax_id);
  const number = digits.slice(0, 9);
  return dv === null && /^[89]\d{9}$/.test(digits) && computeNitDv(number) === digits[9] ? { digits: number, dv: digits[9] } : { digits, dv };
}

/** The document a line would keep does not fit in its column: it would throw the whole sheet away. */
export const partyTaxIdTooLong = (tax_id: string | null): boolean => (partyTaxId(tax_id).digits || (tax_id ?? '')).length > PARTY_TAX_ID_MAX;
export const PARTY_TAX_ID_TOO_LONG = `el documento del tercero tiene más de ${PARTY_TAX_ID_MAX} caracteres`;

/** Message of a refusal of a writer, as the person reads it. */
export function refusal(error: unknown): ImportTableError | null {
  if (!(error instanceof HttpException) || error.getStatus() >= 500) return null;
  const said = record(error.getResponse()).message;
  const code = error instanceof VendixHttpException ? error.errorCode : 'IMPORT_ROW_INVALID';
  return new ImportTableError(code, typeof said === 'string' ? said : error.message, { http_status: error.getStatus() });
}

/**
 * The month was closed while the sheet was loading (PERLA-U311 Q1): `nothing`
 * says what did not go in. Any other error goes on as it is.
 */
export function periodClosedMeanwhile(error: unknown, nothing: string): unknown {
  if (!(error instanceof EntryPeriodClosedError)) return error;
  return new ImportTableError(
    'IMPORT_ROW_INVALID',
    `El periodo ${error.period.name} se cerró mientras cargabas: ${nothing}. Reábrelo en Contabilidad → Periodos y vuelve a cargar`,
  );
}

export interface TableInfo {
  run_id: number;
  document_header: unknown;
  /** Another table of the run, before this one, brings an opening balance. */
  repeated: boolean;
  /** Other included tables of the run for the same target. */
  siblings: { id: string; status: string }[];
  /** Included chart tables of the run. */
  chart_tables: string[];
  puc_seed: string | null;
  targets: Set<string>;
}

export interface Tenant {
  organization_id: number;
  store_id: number;
}

export type Granted = readonly string[] | 'all';
/** Who previews (the request) or loads (what the runner read again). */
export interface Person {
  user_id: number;
  granted: Granted;
}
export type ComingChartReader = Pick<ChartOfAccountsImportTarget, 'comingChart'>;

/** The permission `POST /store/accounting/fiscal-periods` asks for. */
export const CREATE_PERIOD = 'store:accounting:fiscal_periods:create';
/** In books of the organization also its pair (§5.5). */
export const mayCreatePeriod = (granted: Granted, shared_stores: number | null): boolean => mayInBooks(granted, CREATE_PERIOD, shared_stores);

export const pickAccount = ({ code, name, account_type, nature, parent_code, is_active, accepts_entries }: ComingAccount) =>
  ({ code, name, account_type, nature, parent_code, is_active, accepts_entries });

export type AccountingCalendar = Pick<OpeningCutoffInput, 'periods' | 'locked_years' | 'declarations'>;

/** Third party of a line, as the file writes it. */
export interface PartyLine {
  third_party_tax_id: string | null;
  third_party_name: string | null;
}

/**
 * Every row an entry took, in its item: «Lo importado» and its download show
 * the whole entry, with its counterpart, and not only its first line. In one
 * statement: one row at a time would read the growing list again each time.
 */
export async function recordItemRows(db: Db, store_id: number, rows: readonly { item_id: bigint; row_id: number }[]): Promise<void> {
  if (rows.length === 0) return;
  await importScopedExecuteRaw(
    db,
    importScopedSql`UPDATE "import_run_items" i SET "normalized_row" = v.lines
      FROM (SELECT m.item_id, jsonb_agg(jsonb_build_object('row_ref', s."row_ref", 'data', s."data") ORDER BY s."row_number", s."id") AS lines
        FROM unnest(${rows.map((r) => r.item_id)}::bigint[], ${rows.map((r) => BigInt(r.row_id))}::bigint[]) AS m(item_id, row_id)
        -- Each row by its key, whatever the statistics say (OFFSET 0): it read the staged rows of
        -- every store with the openings of the books locked.
        CROSS JOIN LATERAL (
          SELECT r."id", r."row_ref", r."row_number", r."data" FROM "import_staging_rows" r
          WHERE r."id" = m.row_id AND ${tenantSql({ store_id }, 'r')} OFFSET 0
        ) s
        GROUP BY m.item_id) v
      WHERE i."id" = v.item_id AND ${tenantSql({ store_id }, 'i')}`,
  );
}

export class AccountingTableReader {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly key: ImportTargetKey,
    /** The chart target, once every module registered the one it has. */
    private readonly chart: () => ComingChartReader | null,
  ) {}

  async tableInfo(db: Db, tenant: Tenant, table_id: string): Promise<TableInfo> {
    const store = { store_id: tenant.store_id };
    const [me] = await query<{ run_id: number; document_header: unknown }>(
      db,
      importScopedSql`SELECT t."run_id", t."document_header" FROM "import_tables" t
        WHERE t."id" = ${BigInt(table_id)} AND ${tenantSql(store, 't')}`,
    );
    if (!me) throw new Error(`import table ${table_id} is not of store ${tenant.store_id}`);
    const run_id = Number(me.run_id);
    const others = await query<{ id: string; target_key: string; status: string }>(
      db,
      importScopedSql`SELECT t."id"::text AS id, t."target_key", t."status" FROM "import_tables" t
        WHERE t."run_id" = ${run_id} AND ${tenantSql(store, 't')} AND t."id" <> ${BigInt(table_id)}
          AND t."target_key" IS NOT NULL AND t."status" <> ALL(${[...STAGING_IGNORED_TABLE_STATUSES]}::text[])
          AND (t."decided_by" -> 'replaced_by') IS NULL
        ORDER BY t."id"`,
    );
    const chart_tables = others.filter((t) => t.target_key === 'chart_of_accounts').map((t) => t.id);
    const [seed] = await query<{ chosen: unknown }>(
      db,
      importScopedSql`SELECT d."chosen" FROM "import_decisions" d
        WHERE d."run_id" = ${run_id} AND ${tenantSql(store, 'd')} AND d."kind" = 'puc_seed' AND d."status" = 'resolved'
        ORDER BY d."id" DESC LIMIT 1`,
    );
    return {
      run_id,
      document_header: me.document_header,
      repeated: others.some((t) => t.target_key === this.key && BigInt(t.id) < BigInt(table_id)),
      siblings: others.filter((t) => t.target_key === this.key).map(({ id, status }) => ({ id, status })),
      chart_tables,
      puc_seed: seed ? chosenValue(seed.chosen) : null,
      targets: new Set(others.map((t) => t.target_key)),
    };
  }

  /** `excluded`: only the rows the person left out, which may still tell something of the others. */
  async tableRows(db: Db, store_id: number, table_id: string, { excluded = false } = {}): Promise<ImportStagingRow[]> {
    const found = await query<{ id: bigint; row_number: number; data: Record<string, unknown> | null; status: string; row_ref: string }>(
      db,
      importScopedSql`SELECT s."id", s."row_number", s."data", s."status", s."row_ref" FROM "import_staging_rows" s
        WHERE s."table_id" = ${BigInt(table_id)} AND ${tenantSql({ store_id }, 's')}
          AND (s."excluded" = false AND s."status" <> 'excluded') = ${!excluded}::boolean
        ORDER BY s."row_number", s."id"`,
    );
    return found.map((r) => ({
      id: Number(r.id),
      table_id,
      row_ref: r.row_ref,
      row_number: r.row_number,
      data: r.data ?? {},
      action: 'create',
      status: r.status as ImportStagingRow['status'],
      issues: [],
    }));
  }

  /** Rows of a table that the preview left out. */
  async leftOutRows(db: Db, store_id: number, table_id: string): Promise<Set<number>> {
    const found = await query<{ id: bigint }>(
      db,
      importScopedSql`SELECT s."id" FROM "import_staging_rows" s
        WHERE s."table_id" = ${BigInt(table_id)} AND ${tenantSql({ store_id }, 's')} AND s."excluded" = false AND s."action" = 'skip'`,
    );
    return new Set(found.map((r) => Number(r.id)));
  }

  /** Answers of a table, as the staging keeps them. */
  async answersOf(db: Db, store_id: number, run_id: number, table_id: string): Promise<Partial<Record<string, string>>> {
    const found = await query<{ kind: string; chosen: unknown; suggested: unknown }>(
      db,
      importScopedSql`SELECT d."kind", d."chosen", d."suggested" FROM "import_decisions" d
        WHERE d."run_id" = ${run_id} AND d."table_id" = ${BigInt(table_id)} AND ${tenantSql({ store_id }, 'd')} AND d."status" = 'resolved'
        ORDER BY d."id"`,
    );
    return Object.fromEntries(found.flatMap(({ kind, chosen, suggested }) => { const value = chosenValue(chosen); return value === null ? [] : [[importDecisionKey(kind, decisionColumn(suggested)), value]]; }));
  }

  async planAccounts(db: Db, organization_id: number, entity_id: number | null): Promise<Map<string, PlanAccount>> {
    const out = new Map<string, PlanAccount>();
    if (entity_id === null) return out;
    const accounts = await db.chart_of_accounts.findMany({
      where: { organization_id, accounting_entity_id: entity_id },
      select: {
        id: true, code: true, name: true, account_type: true, nature: true, accepts_entries: true, is_active: true,
        parent: { select: { code: true } },
      },
    });
    const banks = new Set(
      (await db.bank_accounts.findMany({
        where: { organization_id, chart_account_id: { not: null } },
        select: { chart_account_id: true },
      })).map((b) => b.chart_account_id),
    );
    for (const a of accounts) {
      out.set(a.code, {
        id: a.id,
        code: a.code,
        name: a.name,
        account_type: a.account_type,
        nature: a.nature,
        accepts_entries: a.accepts_entries,
        is_active: a.is_active,
        parent_code: a.parent?.code ?? null,
        bank_linked: banks.has(a.id),
      });
    }
    return out;
  }

  /**
   * Preview only: the plan as the chart sheets of this import will leave it.
   * The chart target decides it with the rules of its own load: what it
   * creates, what it brings back (§6.7 «PUC → deshacer → reimportar») and the
   * accounts that become groups. A row its cards leave out changes nothing.
   */
  async addComingAccounts(db: Db, tenant: Tenant, entity_id: number | null, info: TableInfo, accounts: Map<string, PlanAccount>): Promise<void> {
    const chart = info.chart_tables.length > 0 ? this.chart() : null;
    if (!chart) return;
    const sheets = await chart.comingChart(db, { ...tenant, accounting_entity_id: entity_id }, info.run_id, info.chart_tables, info.puc_seed);
    // The seed goes first, before the sheets of the file.
    const seed = sheets.length - info.chart_tables.length;
    const added = new Map<string, number>();
    for (const [sheet, { creates, changes }] of sheets.entries()) {
      for (const account of creates) {
        if (accounts.has(account.code)) continue;
        added.set(account.code, sheet);
        accounts.set(account.code, { id: null, ...pickAccount(account) });
      }
      for (const { code, set } of changes) {
        const account = accounts.get(code);
        if (account) accounts.set(code, { ...account, ...set });
      }
    }
    // Another sheet may bring the subaccounts of an account this import creates.
    for (const { code, is_active } of [...accounts.values()]) {
      const own = added.get(code);
      if (!is_active || own === undefined) continue;
      for (let n = 1; n < code.length; n += 1) {
        const above = accounts.get(code.slice(0, n));
        const from = above && added.get(above.code);
        if (above && from !== undefined && from >= seed && from !== own) above.accepts_entries = false;
      }
    }
  }

  /** Periods, years with an annual close and presented declarations of the entity. */
  async calendar(db: Db, organization_id: number, entity_id: number): Promise<AccountingCalendar> {
    const where = { organization_id, accounting_entity_id: entity_id };
    const [periods, closes, declarations] = [
      await db.fiscal_periods.findMany({ where, select: { id: true, name: true, status: true, start_date: true, end_date: true }, orderBy: { start_date: 'asc' } }),
      await db.fiscal_close_sessions.findMany({ where: { accounting_entity_id: entity_id, close_type: 'annual', status: 'closed' }, select: { period_year: true } }),
      await db.tax_declaration_drafts.findMany({
        where: { ...where, status: { in: [...PRESENTED_DECLARATION_STATUSES] } },
        select: { declaration_type: true, period_start: true, period_end: true },
      }),
    ];
    return {
      periods: periods.map((p) => ({ id: p.id, name: p.name, status: p.status, start: isoDay(p.start_date), end: isoDay(p.end_date) })),
      locked_years: new Set(closes.map((c) => c.period_year)),
      declarations: declarations.map((d) => ({ start: isoDay(d.period_start), end: isoDay(d.period_end), label: presentedDeclarationLabel(d) })),
    };
  }

  /**
   * Who previews. An analysis the system resumes by itself (the AI came back)
   * carries the author without permissions: they are read as the load does.
   */
  async personOf(store_id: number): Promise<Person> {
    const context = RequestContextService.getContext();
    const user_id = Number(context?.user_id);
    if (context?.is_super_admin) return { user_id, granted: 'all' };
    if (context?.permissions?.length || !Number.isInteger(user_id)) return { user_id, granted: context?.permissions ?? [] };
    return { user_id, granted: await new PrismaImportApplyPermissions(this.prisma).current({ user_id, store_id } as ImportJobSnapshot) };
  }

  // ── Third parties: linked, never created ───────────────────────────────────

  /** Number without punctuation nor check digit → the only customer or supplier that has it. */
  async partiesOf(tx: Db, tenant: Tenant, lines: readonly Pick<PartyLine, 'third_party_tax_id'>[]) {
    const wanted = new Set<string>();
    for (const line of lines) {
      const { digits } = partyTaxId(line.third_party_tax_id);
      if (digits) wanted.add(digits);
    }
    const out = new Map<string, { id: number; type: 'customer' | 'supplier' } | null>();
    if (wanted.size === 0) return out;
    const found = await query<{ id: number; type: 'customer' | 'supplier'; tax_id: string }>(
      tx,
      // Stored with or without its check digit: narrowed here, compared below.
      importScopedSql`WITH wanted AS (SELECT unnest(${[...wanted]}::text[]) AS digits)
        SELECT u."id", 'customer' AS type, u."document_number" AS tax_id FROM "users" u
          WHERE ${tenantSql({ organization_id: tenant.organization_id }, 'u')} AND u."document_number" IS NOT NULL
            AND EXISTS (SELECT 1 FROM "store_users" su WHERE su."user_id" = u."id" AND su."store_id" = ${tenant.store_id})
            AND EXISTS (SELECT 1 FROM "user_roles" ur JOIN "roles" r ON r."id" = ur."role_id" WHERE ur."user_id" = u."id" AND r."name" = 'customer')
            AND ${storedDigitsWanted(Prisma.sql`u."document_number"`)}
        UNION ALL
        SELECT s."id", 'supplier', s."tax_id" FROM "suppliers" s
          WHERE ${tenantSql({ organization_id: tenant.organization_id }, 's')} AND s."tax_id" IS NOT NULL
            AND (s."store_id" = ${tenant.store_id} OR s."store_id" IS NULL)
            AND ${storedDigitsWanted(Prisma.sql`s."tax_id"`)}`,
    );
    for (const { id, type, tax_id } of found) {
      const { digits } = partyTaxId(tax_id);
      if (wanted.has(digits)) out.set(digits, out.has(digits) ? null : { id: Number(id), type });
    }
    return out;
  }

  partyOf(line: PartyLine, parties: ReadonlyMap<string, { id: number; type: 'customer' | 'supplier' } | null>) {
    const { digits, dv } = partyTaxId(line.third_party_tax_id);
    const party = digits ? parties.get(digits) : null;
    return {
      third_party_tax_id: digits || line.third_party_tax_id,
      third_party_dv: dv,
      third_party_document_type: dv ? 'NIT' : null,
      // What the column holds: a longer name would throw the whole sheet away.
      third_party_name: line.third_party_name?.slice(0, 255) ?? null,
      ...(party ? { third_party_id: party.id, third_party_type: party.type } : {}),
    };
  }
}
