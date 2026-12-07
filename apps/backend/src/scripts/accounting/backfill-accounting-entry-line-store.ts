import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';
import {
  BackfillDb,
  backfillLineStore,
  parseBackfillArgs,
} from './backfill-accounting-entry-line-store.logic';

/**
 * FT1 · M6 (fix P2-1) — relleno por lotes de `accounting_entry_lines.store_id`.
 * ============================================================================
 *
 * Fuera de `prisma migrate deploy` porque Prisma corre cada migration.sql como
 * un solo script en una transacción: un COMMIT por lote dentro de la migración
 * falla con «invalid transaction termination» (probado en PostgreSQL 15).
 * Aquí cada lote es su propia transacción, con pausa entre lotes.
 *
 * No es necesario para que la app funcione: los lectores usan
 * COALESCE(línea.store_id, asiento.store_id). Correrlo después del deploy.
 *
 * QUI-1146: vive en `src/` para que el build de Docker lo compile a
 * `dist/src/scripts/accounting/backfill-accounting-entry-line-store.js`. La
 * imagen de producción no trae `scripts/`, `ts-node` ni `dotenv` (se podan con
 * `npm prune --production`), así que aquí solo se usan dependencias de
 * producción: `pg`, `@prisma/adapter-pg` y `@prisma/client`.
 *
 * Uso en producción (dentro del contenedor de la API):
 *   node dist/src/scripts/accounting/backfill-accounting-entry-line-store.js            (dry-run)
 *   node dist/src/scripts/accounting/backfill-accounting-entry-line-store.js --run
 * Uso en desarrollo:
 *   npm run migrate:accounting-line-store -w apps/backend                         (dry-run)
 *   npm run migrate:accounting-line-store -w apps/backend -- --run --batch-size=2000 --pause-ms=500
 *   npm run migrate:accounting-line-store -w apps/backend -- --run --from-id=180001   (reanudar)
 *
 * Guía completa: apps/backend/scripts/RUNBOOK-backfill-accounting-line-store.md
 */
export async function runBackfillCli(argv: string[]): Promise<void> {
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL no está definida.');
  }
  const options = parseBackfillArgs(argv);
  // Prisma 7 exige driver adapter (mismo patrón que BasePrismaService). Un
  // solo socket: el relleno es secuencial y no debe competir con la API.
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  const db: BackfillDb = {
    query: <T>(sql: string, params: unknown[]) =>
      prisma.$queryRawUnsafe<T[]>(sql, ...params),
    execute: (sql, params) => prisma.$executeRawUnsafe(sql, ...params),
  };
  try {
    const report = await backfillLineStore(db, options, undefined, (message) =>
      console.log(message),
    );
    console.log(JSON.stringify(report, null, 2));
    console.log(
      report.dry_run
        ? `DRY-RUN: ${report.pending_before} líneas por rellenar. Usa --run para escribir.`
        : `APLICADO: ${report.updated} líneas en ${report.batches} lotes; pendientes ${report.pending_after}.`,
    );
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
}

if (require.main === module) {
  runBackfillCli(process.argv.slice(2)).catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
