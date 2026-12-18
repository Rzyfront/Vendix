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
 * Uso: node scripts/download-geoip.js [destino]
 *   destino por defecto: geoip/dbip-city-lite.mmdb (GEOIP_CITY_DB_PATH en runtime)
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const target = path.resolve(process.argv[2] || 'geoip/dbip-city-lite.mmdb');
const TIMEOUT_MS = 120_000;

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
  const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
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
