import 'dotenv/config';

import { GlobalPrismaService } from '../src/prisma/services/global-prisma.service';
import { backfillLineStore, parseBackfillArgs } from './backfill-accounting-entry-line-store.logic';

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
 * Uso:
 *   npm run migrate:accounting-line-store                        (dry-run: solo cuenta)
 *   npm run migrate:accounting-line-store -- --run               (5.000 ids por lote, 200 ms de pausa)
 *   npm run migrate:accounting-line-store -- --run --batch-size=2000 --pause-ms=500
 *   npm run migrate:accounting-line-store -- --run --from-id=180001   (reanudar)
 */
async function main() {
  const options = parseBackfillArgs(process.argv.slice(2));
  const globalPrisma = new GlobalPrismaService();
  await globalPrisma.$connect();
  const base = globalPrisma.withoutScope() as any;
  try {
    const report = await backfillLineStore(
      {
        query: (sql, params) => base.$queryRawUnsafe(sql, ...params),
        execute: (sql, params) => base.$executeRawUnsafe(sql, ...params),
      },
      options,
      undefined,
      (message) => console.log(message),
    );
    console.log(JSON.stringify(report, null, 2));
    console.log(
      report.dry_run
        ? `DRY-RUN: ${report.pending_before} líneas por rellenar. Usa --run para escribir.`
        : `APLICADO: ${report.updated} líneas en ${report.batches} lotes; pendientes ${report.pending_after}.`,
    );
  } finally {
    await globalPrisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
