/**
 * FT1 · M6 (fix P2-1) — lógica del relleno de `accounting_entry_lines.store_id`.
 *
 * Recorre la clave primaria en rangos de `batch_size` ids; cada rango es UNA
 * sentencia en autocommit (su propia transacción), seguida de una pausa. Los
 * bloqueos y el WAL se liberan por lote: un asiento automático concurrente
 * espera como mucho un lote, nunca la tabla entera.
 *
 * Solo escribe `store_id` de líneas con `store_id IS NULL` cuyo asiento tiene
 * tienda (copia `accounting_entries.store_id`). Idempotente y reanudable: si
 * se corta, se vuelve a correr (o se pasa `--from-id`) y sigue.
 */

export interface BackfillDb {
  /** SELECT con parámetros posicionales ($1, $2…). */
  query<T>(sql: string, params: unknown[]): Promise<T[]>;
  /** UPDATE en autocommit; devuelve filas afectadas. */
  execute(sql: string, params: unknown[]): Promise<number>;
}

export interface BackfillOptions {
  dry_run: boolean;
  batch_size: number;
  pause_ms: number;
  from_id?: number;
}

export interface BackfillReport {
  dry_run: boolean;
  pending_before: number;
  updated: number;
  batches: number;
  pending_after: number;
  last_id: number | null;
}

export const PENDING_COUNT_SQL = `
  SELECT count(*)::int AS n
    FROM accounting_entry_lines l
    JOIN accounting_entries e ON e.id = l.entry_id
   WHERE l.store_id IS NULL AND e.store_id IS NOT NULL`;

const RANGE_SQL = `SELECT MIN(id)::int AS min_id, MAX(id)::int AS max_id FROM accounting_entry_lines`;

export const BATCH_UPDATE_SQL = `
  UPDATE accounting_entry_lines l
     SET store_id = e.store_id
    FROM accounting_entries e
   WHERE l.entry_id = e.id
     AND l.id >= $1
     AND l.id < $2
     AND l.store_id IS NULL
     AND e.store_id IS NOT NULL`;

export const MAX_BATCH_SIZE = 20_000;

export function parseBackfillArgs(argv: string[]): BackfillOptions {
  const num = (name: string) => {
    const raw = argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
    const value = raw == null ? NaN : Number(raw);
    return Number.isInteger(value) && value >= 0 ? value : undefined;
  };
  const batch_size = Math.min(Math.max(num('batch-size') ?? 5_000, 1), MAX_BATCH_SIZE);
  return {
    dry_run: !argv.includes('--run'),
    batch_size,
    pause_ms: num('pause-ms') ?? 200,
    from_id: num('from-id'),
  };
}

export async function backfillLineStore(
  db: BackfillDb,
  options: BackfillOptions,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  log: (message: string) => void = () => undefined,
): Promise<BackfillReport> {
  const count = async () => (await db.query<{ n: number }>(PENDING_COUNT_SQL, []))[0]?.n ?? 0;
  const pending_before = Number(await count());
  const report: BackfillReport = {
    dry_run: options.dry_run,
    pending_before,
    updated: 0,
    batches: 0,
    pending_after: pending_before,
    last_id: null,
  };
  if (options.dry_run || pending_before === 0) return report;

  const [range] = await db.query<{ min_id: number | null; max_id: number | null }>(RANGE_SQL, []);
  if (range?.min_id == null || range.max_id == null) return report;
  // Las líneas creadas después de este punto ya se escriben con store_id (RT1.6).
  const max_id = Number(range.max_id);
  let cursor = Math.max(Number(range.min_id), options.from_id ?? 0);
  while (cursor <= max_id) {
    const end = cursor + options.batch_size;
    report.updated += await db.execute(BATCH_UPDATE_SQL, [cursor, end]);
    report.batches += 1;
    report.last_id = Math.min(end - 1, max_id);
    log(`lote ${report.batches}: ids ${cursor}-${report.last_id}, actualizadas ${report.updated}`);
    cursor = end;
    if (cursor <= max_id && options.pause_ms > 0) await sleep(options.pause_ms);
  }
  report.pending_after = Number(await count());
  return report;
}
