/**
 * QUI-1286 · Decisiones sobre banners informativos guardadas en la cuenta del
 * usuario (`user_settings.config.banner_dismissals`), para que valgan en
 * cualquier equipo o navegador.
 *
 * Llave: `<scope>:<banner_id>` (scope = `store-<id>`, `org-<id>` o `global`).
 * Como vive en la configuración del propio usuario, la decisión es por
 * persona y por tienda u organización.
 */

export interface BannerDismissalRecord {
  type: 'snoozed' | 'forever';
  at: string;
  until?: string;
  version?: string;
}

export interface BannerDismissalInput extends BannerDismissalRecord {
  scope: string;
  banner_id: string;
}

export const BANNER_DISMISSALS_CONFIG_KEY = 'banner_dismissals';
/** Tope de llaves guardadas: se conservan las decisiones más recientes. */
export const BANNER_DISMISSALS_MAX_ENTRIES = 200;

function isRecord(value: unknown): value is BannerDismissalRecord {
  if (!value || typeof value !== 'object') return false;
  const record = value as BannerDismissalRecord;
  return (
    (record.type === 'snoozed' || record.type === 'forever') &&
    typeof record.at === 'string'
  );
}

function expired(record: BannerDismissalRecord, now: number): boolean {
  if (record.type !== 'snoozed') return false;
  if (!record.until) return true; // un "posponer" sin fecha no se guarda en la cuenta
  const until = new Date(record.until).getTime();
  return !Number.isFinite(until) || until <= now;
}

/**
 * Mezcla las decisiones nuevas con las guardadas: descarta registros
 * corruptos y posposiciones vencidas, y conserva como máximo
 * {@link BANNER_DISMISSALS_MAX_ENTRIES} llaves (las más recientes).
 */
export function mergeBannerDismissals(
  current: unknown,
  items: readonly BannerDismissalInput[],
  now = Date.now(),
): Record<string, BannerDismissalRecord> {
  const merged: Record<string, BannerDismissalRecord> = {};
  if (current && typeof current === 'object' && !Array.isArray(current)) {
    for (const [key, value] of Object.entries(current as Record<string, unknown>)) {
      if (isRecord(value) && !expired(value, now)) merged[key] = value;
    }
  }

  for (const item of items) {
    const key = `${item.scope}:${item.banner_id}`;
    const record: BannerDismissalRecord = { type: item.type, at: item.at };
    if (item.type === 'snoozed' && item.until) record.until = item.until;
    if (item.version) record.version = item.version;
    if (expired(record, now)) continue;
    merged[key] = record;
  }

  const keys = Object.keys(merged);
  if (keys.length <= BANNER_DISMISSALS_MAX_ENTRIES) return merged;
  const newest = keys
    .sort((a, b) => (merged[b].at ?? '').localeCompare(merged[a].at ?? ''))
    .slice(0, BANNER_DISMISSALS_MAX_ENTRIES);
  return Object.fromEntries(newest.map((key) => [key, merged[key]]));
}
