import type { Prisma } from '@prisma/client';
import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { importScopedTx } from '../common/import-tenant-sql';
import { IMPORT_LIMITS } from '../contracts/import-decisions';
import { importSheetRowRef } from '../contracts/imports-contract';
import type { ImportStagingRepository } from './import-staging.repository';
import { readRaw } from './staging-layout';
import { ADVANCES_TABLE_WHERE, advancesTableKey, type BookingAdvance, type StagingColumnMapEntry, type StagingRunRecord, type StagingTableRecord } from './staging.types';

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

type Table = Pick<StagingTableRecord, 'id' | 'source_id' | 'table_key'>;
const json = (value: unknown): Prisma.InputJsonValue => value as Prisma.InputJsonValue;

/** Tables of advances of the run, whatever their status. */
export const advancesTables = (prisma: StorePrismaService, run_id: number): Promise<StagingTableRecord[]> =>
  prisma.import_tables.findMany({ where: { run_id, ...ADVANCES_TABLE_WHERE }, omit: { row_ledger: true }, orderBy: { id: 'asc' } }) as unknown as Promise<StagingTableRecord[]>;

/**
 * Leaves the table of advances of a sheet with what its bookings bring now:
 * new rows come in, the ones whose booking no longer enters go away, and what
 * the person wrote or left out in the others stays. The row of a booking
 * already in the agenda also stays: «Reintentar errores» brings it without its
 * sheet. Without rows there is no table. `changed`: its rows are others.
 */
export async function saveBookingAdvances(
  deps: { prisma: StorePrismaService; repo: ImportStagingRepository; atomicity: string },
  run: StagingRunRecord,
  sheet: Pick<Table, 'source_id' | 'table_key'> | null,
  table: Table | null,
  wanted: readonly BookingAdvance[],
): Promise<{ table_id: bigint | null; changed: boolean }> {
  const { prisma, repo } = deps;
  const tenant = { store_id: run.store_id, organization_id: run.organization_id };
  const mine = { run_id: run.id, store_id: run.store_id };
  const stored = table
    ? ((await prisma.import_staging_rows.findMany({ where: { ...mine, table_id: table.id }, select: { id: true, raw: true }, orderBy: { id: 'asc' } })) as { id: bigint; raw: unknown }[])
    : [];
  const byBooking = new Map(wanted.map((w) => [w.booking, w]));
  const known = new Set<string>();
  const updates: { id: bigint; raw: ReturnType<typeof readRaw> }[] = [];
  const left: { id: bigint; booking: string }[] = [];
  for (const { id, raw: value } of stored) {
    const raw = readRaw(value);
    const booking = raw.booking ?? '';
    const now = byBooking.get(booking);
    if (!now || known.has(booking)) {
      left.push({ id, booking });
      continue;
    }
    known.add(booking);
    if (JSON.stringify(raw.cells) !== JSON.stringify(now.cells)) updates.push({ id, raw: { ...raw, cells: [...now.cells] } });
  }
  const loaded = new Set(
    left.length === 0
      ? []
      : (
          (await prisma.import_run_items.findMany({
            where: { store_id: run.store_id, entity: BOOKINGS_TARGET, action: 'created', revert_status: { not: 'reverted' }, row_ref: { in: [...new Set(left.map((l) => l.booking))] } },
            select: { row_ref: true },
          })) as { row_ref: string | null }[]
        ).map((i) => i.row_ref),
  );
  const gone = left.filter((l) => !loaded.has(l.booking)).map((l) => l.id);
  const added = wanted.filter((w) => !known.has(w.booking) && !loaded.has(w.booking));
  if (added.length + updates.length + gone.length === 0 && (!table || stored.length > 0)) return { table_id: table?.id ?? null, changed: false };

  if (table && gone.length === stored.length && added.length === 0) {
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
    await prisma.import_tables.updateMany({
      where: { ...mine, id },
      data: { atomicity: deps.atomicity, decided_by: json({ target: { key: BOOKING_ADVANCES_TARGET, decided_by: 'rule' }, movement: { kind: MOVEMENT, decided_by: 'rule' } }) },
    });
  }
  // Before the new ones: two bookings may have changed places.
  if (gone.length > 0) await prisma.import_staging_rows.deleteMany({ where: { ...mine, table_id: id, id: { in: gone } } });
  for (let i = 0; i < updates.length; i += IMPORT_LIMITS.validatePageSize) await repo.updateRows(tenant, run.id, updates.slice(i, i + IMPORT_LIMITS.validatePageSize));
  for (let i = 0; i < added.length; i += IMPORT_LIMITS.stagingWriteChunkRows) {
    await repo.insertChunk(
      tenant,
      run.id,
      id,
      added.slice(i, i + IMPORT_LIMITS.stagingWriteChunkRows).map(({ booking, row_number, cells }) => {
        const row_ref = importSheetRowRef(source_id as number, table_key as string, row_number);
        return { row_ref, row_number, group_key: row_ref, raw: { cells: [...cells], booking } };
      }),
      WRITABLE,
    );
  }
  return { table_id: id, changed: true };
}
