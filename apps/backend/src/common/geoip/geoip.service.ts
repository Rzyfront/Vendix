import { Injectable, Logger } from '@nestjs/common';
import { readFileSync } from 'fs';
import { BlockList, isIP } from 'net';
import { resolve } from 'path';
import { CityResponse, Reader } from 'mmdb-lib';

/** Ruta por defecto, relativa al directorio de trabajo del backend. */
export const DEFAULT_GEOIP_CITY_DB_PATH = 'geoip/dbip-city-lite.mmdb';

/** Atribución que exige la licencia CC BY 4.0 de DB-IP Lite. */
export const GEOIP_ATTRIBUTION = {
  label: 'IP Geolocation by DB-IP',
  url: 'https://db-ip.com',
} as const;

const IPV4_MAPPED_PREFIX = '::ffff:';

/** Direcciones que no son de internet: nunca tienen ubicación. */
const NON_PUBLIC = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  NON_PUBLIC.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  NON_PUBLIC.addSubnet(network, prefix, 'ipv6');
}

/**
 * QUI-1264 — ubicación aproximada de una IP con una base descargable
 * (DB-IP «IP to City Lite», formato MMDB). La base se lee una sola vez, en
 * el primer uso (no al arrancar: así el proceso que nunca envía el correo no
 * la carga en memoria), y se consulta en memoria: la IP nunca sale del
 * servidor.
 *
 * Sin base, o con una IP privada, local o desconocida, responde `null` y el
 * correo muestra «No disponible».
 */
@Injectable()
export class GeoIpService {
  private readonly logger = new Logger(GeoIpService.name);
  private reader: Reader<CityResponse> | null = null;
  private loaded = false;

  /** Carga la base de la variable de entorno la primera vez que se necesita. */
  private ensureLoaded(): void {
    if (this.loaded) return;
    this.load(
      process.env.GEOIP_CITY_DB_PATH?.trim() || DEFAULT_GEOIP_CITY_DB_PATH,
    );
  }

  /** Carga la base; si falta o está dañada, la ubicación queda desactivada. */
  load(path: string): boolean {
    this.loaded = true;
    try {
      this.reader = new Reader<CityResponse>(readFileSync(resolve(path)));
      this.logger.log(
        `IP location database loaded (${this.reader.metadata.databaseType}, ${this.reader.metadata.buildEpoch.toISOString().slice(0, 10)})`,
      );
      return true;
    } catch (error) {
      this.reader = null;
      this.logger.warn(
        `IP location database not available: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  get available(): boolean {
    this.ensureLoaded();
    return this.reader !== null;
  }

  /** «Ciudad, Región, País (aproximada)», o `null` si no se conoce. */
  describe(ip: string | null | undefined): string | null {
    const address = this.publicAddress(ip);
    if (!address) return null;
    this.ensureLoaded();
    if (!this.reader) return null;
    let found: CityResponse | null;
    try {
      found = this.reader.get(address);
    } catch {
      return null;
    }
    if (!found) return null;
    const parts = [
      found.city?.names,
      found.subdivisions?.[0]?.names,
      found.country?.names,
    ]
      .map((names) => (names?.es || names?.en || '').trim())
      .filter((name, index, all) => name && all.indexOf(name) === index);
    return parts.length ? `${parts.join(', ')} (aproximada)` : null;
  }

  private publicAddress(ip: string | null | undefined): string | null {
    let address = ip?.trim().toLowerCase();
    if (!address) return null;
    if (
      address.startsWith(IPV4_MAPPED_PREFIX) &&
      isIP(address.slice(7)) === 4
    ) {
      address = address.slice(IPV4_MAPPED_PREFIX.length);
    }
    const version = isIP(address);
    if (!version) return null;
    return NON_PUBLIC.check(address, version === 4 ? 'ipv4' : 'ipv6')
      ? null
      : address;
  }
}
