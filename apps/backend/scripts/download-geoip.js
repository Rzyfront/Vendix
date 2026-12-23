#!/usr/bin/env node
/**
 * QUI-1264 — descarga la base de ubicación por IP (DB-IP «IP to City Lite»,
 * licencia CC BY 4.0) al construir la imagen del backend. La base NO va en git.
 *
 * Intenta la edición del mes en curso y, si aún no está publicada o falla, la
 * del mes anterior. Valida que sea una base MMDB legible antes de dejarla en
 * su lugar. Si nada funciona, sale con 0: la imagen se construye igual y el
 * correo de bloqueo muestra la ubicación como «No disponible».
 *
 * Todo el intento tiene un tope de tiempo (30 s por defecto,
 * GEOIP_DOWNLOAD_TIMEOUT_MS): si db-ip.com no responde, el build sigue.
 *
 * Uso: node scripts/download-geoip.js [destino]
 *   destino por defecto: geoip/dbip-city-lite.mmdb (GEOIP_CITY_DB_PATH en runtime)
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const target = path.resolve(process.argv[2] || 'geoip/dbip-city-lite.mmdb');
const TIMEOUT_MS = Number(process.env.GEOIP_DOWNLOAD_TIMEOUT_MS) > 0
  ? Number(process.env.GEOIP_DOWNLOAD_TIMEOUT_MS)
  : 30_000;
const deadline = Date.now() + TIMEOUT_MS;

// Tope duro: pase lo que pase (red colgada, descompresión lenta), el proceso
// termina con 0 al vencer el plazo y la imagen se construye sin la base.
setTimeout(() => {
  console.warn(
    `[geoip] skipped: download took longer than ${TIMEOUT_MS} ms; emails will show the location as unavailable`,
  );
  process.exit(0);
}, TIMEOUT_MS).unref();

function editions(now = new Date()) {
  const month = (date) =>
    `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
  const previous = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1),
  );
  return [month(now), month(previous)];
}

async function download(edition) {
  const url = `https://download.db-ip.com/free/dbip-city-lite-${edition}.mmdb.gz`;
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error('time budget exhausted');
  const response = await fetch(url, { signal: AbortSignal.timeout(remaining) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const database = zlib.gunzipSync(Buffer.from(await response.arrayBuffer()));
  // Lanza si el archivo no es una base MMDB válida.
  const { Reader } = require('mmdb-lib');
  new Reader(database);
  return database;
}

async function main() {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  for (const edition of editions()) {
    try {
      const database = await download(edition);
      const temporary = `${target}.tmp`;
      fs.writeFileSync(temporary, database);
      fs.renameSync(temporary, target);
      console.log(
        `[geoip] DB-IP City Lite ${edition} -> ${target} (${database.length} bytes)`,
      );
      return;
    } catch (error) {
      console.warn(
        `[geoip] edition ${edition} not available: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  console.warn(
    '[geoip] no IP location database: emails will show the location as unavailable',
  );
}

main().catch((error) => {
  console.warn(`[geoip] skipped: ${error instanceof Error ? error.message : String(error)}`);
});
