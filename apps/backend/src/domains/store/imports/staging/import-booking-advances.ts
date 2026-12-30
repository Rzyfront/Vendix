import { Prisma } from '@prisma/client';
import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { importScopedQueryRaw, importScopedSql, importScopedTx, tenantSql } from '../common/import-tenant-sql';
import { IMPORT_LIMITS } from '../contracts/import-decisions';
import { importSheetRowRef } from '../contracts/imports-contract';
import type { ImportStagingRepository } from './import-staging.repository';
import { columnRef, readRaw } from './staging-layout';
import {
  ADVANCES_HEADER_KEY,
  ADVANCES_TABLE_WHERE,
  STAGING_IGNORED_TABLE_STATUSES,
  advancesTableKey,
  type AdvanceCustomer,
  type BookingAdvance,
  type KeptAdvance,
  type StagingRaw,
  type StagingColumnMapEntry,
  type StagingRunRecord,
  type StagingTableRecord,
} from './staging.types';

/**
 * The balances in favour that a sheet of future bookings brings, kept as one
 * more table of the import (odd/tasks/importador-universal.md §18.3; u6-38).
 *
 * Como dueño que llega a Vendix con la agenda llena, quiero que los anticipos
 * de mis citas entren como saldo a favor de cada cliente, sin volver a
 * escribirlos, y verlos en Revisar antes de cargar.
 *
 * It only writes the staging: the table is of `wallets_opening`, and that
 * target decides about it like about any other of its sheets.
 */

export const BOOKINGS_TARGET = 'bookings_opening';
export const BOOKING_ADVANCES_TARGET = 'wallets_opening';
const MOVEMENT = 'opening_balance';
export const ADVANCES_TABLE_NAME = 'Anticipos de las reservas';

/** In the order of {@link BookingAdvance.cells}. The booking is only to read. */
const COLUMNS: readonly StagingColumnMapEntry[] = (
  [['Documento', 'party_tax_id'], ['Cliente', 'party_name'], ['Saldo a favor', 'balance'], ['Cita', null]] as const
).map(([header, field], column_index) => ({ column_index, header, field, decided_by: 'rule' }));

/** While the import can still be reviewed. */
const WRITABLE = ['analyzing', 'needs_input', 'ready'] as const;

/** The bookings target says which balances its sheet brings; `null` = none may load in this import. */
export interface BringsAdvances {
  advancesSheet(scope: { table_id: string; run_id?: number }): Promise<BookingAdvance[] | null>;
}

type Table = Pick<StagingTableRecord, 'id' | 'source_id' | 'table_key' | 'decided_by' | 'document_header'>;
const json = (value: unknown): Prisma.InputJsonValue => value as Prisma.InputJsonValue;

/** Tables of advances of the run, whatever their status. */
export const advancesTables = (prisma: StorePrismaService, run_id: number): Promise<StagingTableRecord[]> =>
  prisma.import_tables.findMany({ where: { run_id, ...ADVANCES_TABLE_WHERE }, omit: { row_ledger: true }, orderBy: { id: 'asc' } }) as unknown as Promise<StagingTableRecord[]>;

/** {@link AdvanceRoute} of a row of the table of advances, as SQL over the alias of `import_staging_rows`. */
export const advanceRouteSql = (alias: 'r'): Prisma.Sql => {
  const row = Prisma.raw(`"${alias}"`);
  return Prisma.sql`CASE WHEN ${row}."excluded" THEN 'apart' WHEN ${row}."action" = 'skip' THEN 'left' WHEN ${row}."status" = 'error' THEN 'stuck' ELSE 'table' END`;
};

/** Sheets of bookings with a row that says of its advance something else than how the balance is now. */
export async function sheetsSayingOtherwise(prisma: StorePrismaService, run: StagingRunRecord): Promise<bigint[]> {
  const store = { store_id: run.store_id };
  if ((await prisma.import_tables.count({ where: { run_id: run.id, ...ADVANCES_TABLE_WHERE } })) === 0) return [];
  const found = await importScopedQueryRaw<{ id: bigint }[]>(
    prisma.withoutScope(),
    importScopedSql`SELECT DISTINCT b."table_id" AS id FROM "import_staging_rows" r
      JOIN "import_tables" t ON t."id" = r."table_id" AND t."run_id" = r."run_id"
      JOIN "import_staging_rows" b ON b."run_id" = r."run_id" AND b."row_ref" = r."raw" ->> 'booking' AND b."table_id" <> r."table_id"
      JOIN "import_tables" s ON s."id" = b."table_id"
      WHERE r."run_id" = ${run.id} AND ${tenantSql(store, 'r')} AND ${tenantSql(store, 'b')}
        AND t."is_manual" = true AND starts_with(t."table_key", ${ADVANCES_TABLE_WHERE.table_key.startsWith}) AND s."target_key" = ${BOOKINGS_TARGET}
        AND t."status" <> ALL(${[...STAGING_IGNORED_TABLE_STATUSES, 'applied']}::text[]) AND s."status" <> ALL(${[...STAGING_IGNORED_TABLE_STATUSES, 'applied']}::text[])
        AND b."excluded" = false
        AND NOT b."errors" @> jsonb_build_array(jsonb_build_object('code', 'advance_' || ${advanceRouteSql('r')}))`,
  );
  return found.map((t) => BigInt(t.id));
}

const PAGE = IMPORT_LIMITS.validatePageSize;
const pages = <T>(list: readonly T[]): T[][] => Array.from({ length: Math.ceil(list.length / PAGE) }, (_, i) => list.slice(i * PAGE, (i + 1) * PAGE));
const [DOCUMENT, NAME] = [columnRef(0), columnRef(1)];
const samePerson = (a: AdvanceCustomer | null, b: AdvanceCustomer | null): boolean =>
  (a?.id ?? null) === (b?.id ?? null) && (a?.document ?? null) === (b?.document ?? null) && (a?.name ?? null) === (b?.name ?? null);

/** What the person wrote over an advance, without what they wrote over a cell that says something else now. */
function editsFor(before: Pick<KeptAdvance, 'cells' | 'customer' | 'edits'>, now: BookingAdvance): Record<string, string> {
  const same = (ref: string) => before.cells[Number(ref)] === now.cells[Number(ref)];
  // The document and the name say who it is: one without the other would name two people.
  const person = same(DOCUMENT) && same(NAME) && samePerson(before.customer, now.customer);
  return Object.fromEntries(Object.entries(before.edits).filter(([ref]) => (ref === DOCUMENT || ref === NAME ? person : same(ref))));
}

/**
 * Leaves the table of advances of a sheet with what its bookings bring now:
 * new rows come in and the ones whose booking no longer enters go away. What
 * the person wrote or left out stays, also when the booking comes back later,
 * unless the booking now says something else there. The row of a booking
 * already in the agenda also stays: «Reintentar errores» brings it without its
 * sheet. Without rows there is no table. `changed`: its rows are others.
 */
export async function saveBookingAdvances(
  deps: { prisma: StorePrismaService; repo: ImportStagingRepository; atomicity: string },
  run: StagingRunRecord,
  sheet: Pick<Table, 'id' | 'source_id' | 'table_key' | 'decided_by'> | null,
  table: Table | null,
  wanted: readonly BookingAdvance[],
): Promise<{ table_id: bigint | null; changed: boolean }> {
  const { prisma, repo } = deps;
  const tenant = { store_id: run.store_id, organization_id: run.organization_id };
  const mine = { run_id: run.id, store_id: run.store_id };
  const stored = table
    ? ((await prisma.import_staging_rows.findMany({ where: { ...mine, table_id: table.id }, select: { id: true, raw: true, excluded: true }, orderBy: { id: 'asc' } })) as { id: bigint; raw: unknown; excluded: boolean }[])
    : [];
  const byBooking = new Map(wanted.map((w) => [w.booking, w]));
  const known = new Set<string>();
  const updates: { id: bigint; raw: StagingRaw }[] = [];
  const left: { id: bigint; booking: string; kept: KeptAdvance }[] = [];
  for (const { id, raw: value, excluded } of stored) {
    const raw = readRaw(value);
    const booking = raw.booking ?? '';
    const now = byBooking.get(booking);
    const before = { cells: raw.cells, customer: raw.customer ?? null, edits: raw.edits ?? {} };
    if (!now || known.has(booking)) {
      left.push({ id, booking, kept: { ...before, excluded } });
      continue;
    }
    known.add(booking);
    if (JSON.stringify(raw.cells) !== JSON.stringify(now.cells) || !samePerson(before.customer, now.customer)) {
      updates.push({ id, raw: { ...raw, cells: [...now.cells], customer: now.customer, edits: editsFor(before, now) } });
    }
  }
  const loaded = new Set<string | null>();
  for (const refs of pages([...new Set(left.map((l) => l.booking))])) {
    const items = (await prisma.import_run_items.findMany({
      where: { store_id: run.store_id, entity: BOOKINGS_TARGET, action: 'created', revert_status: { not: 'reverted' }, row_ref: { in: refs } },
      select: { row_ref: true },
    })) as { row_ref: string | null }[];
    items.forEach((i) => loaded.add(i.row_ref));
  }
  const goes = left.filter((l) => !loaded.has(l.booking));
  const gone = goes.map((l) => l.id);
  const added = wanted.filter((w) => !known.has(w.booking) && !loaded.has(w.booking));
  if (added.length + updates.length + gone.length === 0 && (!table || stored.length > 0)) return { table_id: table?.id ?? null, changed: false };
  await keepDecisions(deps, run, goes.filter((l) => !known.has(l.booking)));

  if (table && gone.length === stored.length && added.length === 0) {
    if (sheet && table.document_header) {
      const decided = (await prisma.import_tables.findFirst({ where: { ...mine, id: sheet.id }, select: { decided_by: true } })) as Pick<Table, 'decided_by'> | null;
      await prisma.import_tables.updateMany({ where: { ...mine, id: sheet.id }, data: { decided_by: json({ ...((decided?.decided_by as object | null) ?? {}), [ADVANCES_HEADER_KEY]: table.document_header }) } });
    }
    // The order of its foreign keys: rows, cards, table.
    await importScopedTx(prisma, { store_id: run.store_id }, async (tx) => {
      await tx.import_staging_rows.deleteMany({ where: { ...mine, table_id: table.id } });
      await tx.import_decisions.deleteMany({ where: { ...mine, table_id: table.id } });
      await tx.import_tables.deleteMany({ where: { ...mine, id: table.id } });
    });
    return { table_id: null, changed: true };
  }

  let id = table?.id ?? null;
  let table_key = table?.table_key;
  let source_id = table?.source_id;
  if (id === null) {
    if (!sheet) return { table_id: null, changed: false };
    source_id = sheet.source_id;
    table_key = advancesTableKey(sheet.table_key);
    id = await repo.ensureTable(
      tenant,
      run.id,
      { source_id, table_key, locator: ADVANCES_TABLE_NAME, layout: 'grid', is_manual: true, target_key: BOOKING_ADVANCES_TARGET, movement: MOVEMENT, column_map: [...COLUMNS] },
      WRITABLE,
    );
    // Cancelled meanwhile.
    if (id === null) return { table_id: null, changed: false };
    const header = (sheet.decided_by as Record<string, unknown> | null)?.[ADVANCES_HEADER_KEY];
    await prisma.import_tables.updateMany({
      where: { ...mine, id },
      data: {
        atomicity: deps.atomicity,
        decided_by: json({ target: { key: BOOKING_ADVANCES_TARGET, decided_by: 'rule' }, movement: { kind: MOVEMENT, decided_by: 'rule' } }),
        ...(header ? { document_header: json(header) } : {}),
      },
    });
  }
  const own = { ...mine, table_id: id };
  // Before the new ones: two bookings may have changed places.
  for (const ids of pages(gone)) await prisma.import_staging_rows.deleteMany({ where: { ...own, id: { in: ids } } });
  for (const page of pages(updates)) await repo.updateRows(tenant, run.id, page);
  for (const ids of pages(updates.filter((u) => Object.keys(u.raw.edits ?? {}).length === 0).map((u) => u.id))) {
    await prisma.import_staging_rows.updateMany({ where: { ...own, id: { in: ids }, edited: true }, data: { edited: false } });
  }
  const refOf = (row_number: number) => importSheetRowRef(source_id as number, table_key as string, row_number);
  for (const page of pages(added)) {
    const decided = new Map((await bookingRows(prisma, run, page.map((a) => a.booking))).map((r) => [r.row_ref, r.raw.advance]));
    const back = page.map((advance) => {
      const kept = decided.get(advance.booking);
      return { advance, row_ref: refOf(advance.row_number), excluded: !!kept?.excluded, edits: kept ? editsFor(kept, advance) : {} };
    });
    await repo.insertChunk(
      tenant,
      run.id,
      id,
      back.map(({ advance: { booking, row_number, cells, customer }, row_ref, edits }) => ({
        row_ref, row_number, group_key: row_ref, raw: { cells: [...cells], booking, customer, ...(Object.keys(edits).length > 0 ? { edits } : {}) },
      })),
      WRITABLE,
    );
    const edited = back.filter((b) => Object.keys(b.edits).length > 0).map((b) => b.row_ref);
    const excluded = back.filter((b) => b.excluded).map((b) => b.row_ref);
    if (edited.length > 0) await prisma.import_staging_rows.updateMany({ where: { ...own, row_ref: { in: edited } }, data: { edited: true } });
    if (excluded.length > 0) await prisma.import_staging_rows.updateMany({ where: { ...own, row_ref: { in: excluded } }, data: { excluded: true, status: 'excluded' } });
  }
  return { table_id: id, changed: true };
}

async function bookingRows(prisma: StorePrismaService, run: StagingRunRecord, refs: readonly string[]): Promise<{ id: bigint; row_ref: string; raw: StagingRaw }[]> {
  const found = (await prisma.import_staging_rows.findMany({
    where: { run_id: run.id, store_id: run.store_id, row_ref: { in: [...refs] } },
    select: { id: true, row_ref: true, raw: true },
  })) as { id: bigint; row_ref: string; raw: unknown }[];
  return found.map((r) => ({ ...r, raw: readRaw(r.raw) }));
}

/** What the person had decided about the advances that go away stays with their bookings, for when they come back. */
async function keepDecisions(deps: { prisma: StorePrismaService; repo: ImportStagingRepository }, run: StagingRunRecord, goes: readonly { booking: string; kept: KeptAdvance }[]): Promise<void> {
  for (const page of pages(goes)) {
    const kept = new Map(page.map((g) => [g.booking, g.kept]));
    const updates = (await bookingRows(deps.prisma, run, [...kept.keys()])).flatMap(({ id, row_ref, raw }) => {
      const { advance: old, ...rest } = raw;
      const now = kept.get(row_ref) as KeptAdvance;
      const decided = now.excluded || Object.keys(now.edits).length > 0;
      return decided || old ? [{ id, raw: decided ? { ...rest, advance: now } : rest }] : [];
    });
    if (updates.length > 0) await deps.repo.updateRows({ store_id: run.store_id, organization_id: run.organization_id }, run.id, updates);
  }
}
