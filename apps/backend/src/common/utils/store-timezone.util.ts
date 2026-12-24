/**
 * Store timezone — SINGLE SOURCE OF TRUTH.
 *
 * Analytics/report timestamp columns (orders.created_at, expenses.expense_date,
 * carts.created_at, product_reviews.created_at, inventory_*.created_at,
 * purchase_orders.created_at, cash_register_sessions.opened_at, ...) are all
 * `timestamp without time zone` (`@db.Timestamp(6)`), and Prisma normalizes every
 * `DateTime` to UTC on write/read — so each column physically holds the UTC
 * wall-clock. A bare `DATE_TRUNC('day', col)` therefore truncates in UTC, and a
 * sale at 23:00 store-local time (e.g. America/Bogota, UTC-5 → 04:00Z next day)
 * lands in the wrong calendar bucket. This module centralizes every timezone
 * concern used by analytics/report bucketing so the fix lives in exactly one place.
 *
 * Because the columns are NAIVE timestamps holding a UTC wall-clock (NOT
 * `timestamptz`), the correct conversion is the DOUBLE idiom
 * `col AT TIME ZONE 'UTC' AT TIME ZONE tz`: the first step reinterprets the naive
 * value as UTC (yielding a `timestamptz`), the second renders that instant as the
 * store's local wall-clock. (A single `col AT TIME ZONE tz` would be correct only
 * for a genuine `timestamptz` column; applying it here would be wrong.) Verified:
 * no analytics bucket column is `timestamptz` — every `Timestamptz(6)` in the
 * schema belongs to infra/domain/notification/subscription tables.
 *
 * Design decisions (verified, not assumed):
 *  - The authoritative period label is produced IN SQL as TEXT via
 *    `to_char(DATE_TRUNC(unit, col AT TIME ZONE 'UTC' AT TIME ZONE tz), fmt)`.
 *    Emitting text avoids the `pg` driver re-parsing a `timestamp without time
 *    zone` (wall-clock) back into a tz-ambiguous JS Date.
 *  - The zero-fill walk (`enumerateLocalPeriodKeys`) walks the store's LOCAL
 *    calendar and MUST produce byte-identical labels to what the SQL produces
 *    for the same local period. `localPeriodSql` and `localPeriodKey` are driven
 *    by the same internal `periodSpec` so they cannot diverge.
 *  - Dependency-free: the backend has no luxon/date-fns. All wall-clock <-> UTC
 *    conversion is derived from `Intl.DateTimeFormat`, so it works for ANY IANA
 *    timezone (including DST zones), not only Colombia.
 *
 * No NestJS DI: this is a pure utility. `resolveStoreTimezone` receives the
 * already-injected `StorePrismaService` as an argument.
 */
import { Prisma } from '@prisma/client';
import type { StorePrismaService } from '../../prisma/services/store-prisma.service';

/** Fallback timezone when a store has no configured/valid IANA timezone. */
export const DEFAULT_STORE_TIMEZONE = 'America/Bogota';

/**
 * Granularity understood by the period helpers. Kept as a domain-agnostic
 * string union (NOT coupled to the analytics `Granularity` enum) so this util
 * can live in `common`. The analytics enum values ('hour'|'day'|'week'|'month'
 * |'year') are structurally assignable to this type.
 */
export type TimeGranularity = 'hour' | 'day' | 'week' | 'month' | 'year';

/** Charset guard: only characters valid in IANA tz names. Prevents SQL injection
 * because `tz` is inlined into raw SQL via `Prisma.raw`. */
const SAFE_TZ_REGEX = /^[A-Za-z0-9_/+-]+$/;

/**
 * Returns `tz` if it is a syntactically safe IANA-like identifier, otherwise the
 * default. Never throws — analytics must degrade gracefully to the default.
 */
export function assertSafeTimezone(tz?: string | null): string {
  if (tz && SAFE_TZ_REGEX.test(tz)) {
    return tz;
  }
  return DEFAULT_STORE_TIMEZONE;
}

/**
 * Resolves the effective timezone from the ordered candidate sources, COLUMN
 * FIRST. Returns the first candidate that is a syntactically safe IANA-like
 * identifier; a null/empty/whitespace/invalid candidate is skipped (it falls
 * through to the next source) so a store whose settings JSON is still the seeded
 * default never masks a real timezone stored in `stores.timezone`. When no
 * candidate qualifies, returns {@link DEFAULT_STORE_TIMEZONE}.
 *
 * Source of truth: `stores.timezone` (the column the settings service writes and
 * the settings read/UI serve column-first) is authoritative over the
 * `store_settings.settings.general.timezone` JSON mirror.
 */
export function resolveTimezoneCascade(
  ...candidates: Array<string | null | undefined>
): string {
  for (const candidate of candidates) {
    if (candidate && SAFE_TZ_REGEX.test(candidate)) {
      return candidate;
    }
  }
  return DEFAULT_STORE_TIMEZONE;
}

/**
 * Resolves a store's IANA timezone COLUMN-FIRST:
 *   1. `stores.timezone` (the authoritative column the settings service writes
 *      and the settings read/UI serve first),
 *   2. `store_settings.settings.general.timezone` (legacy JSON mirror),
 *   3. {@link DEFAULT_STORE_TIMEZONE}.
 *
 * This closes the silent bug where a store whose real timezone lives in the
 * column but whose settings JSON is still the seeded `America/Bogota` default
 * would resolve to Bogota. Read in a single query via the `store_settings ->
 * stores` relation so the column is fetched alongside the JSON. This is the ONE
 * reader every analytics/report service must use (do not reimplement privately).
 */
export async function resolveStoreTimezone(
  prisma: StorePrismaService,
  storeId: number,
): Promise<string> {
  const settings = await prisma.store_settings.findFirst({
    where: { store_id: storeId },
    select: { settings: true, stores: { select: { timezone: true } } },
  });
  const columnTz = settings?.stores?.timezone;
  const jsonTz = (settings?.settings as any)?.general?.timezone as
    | string
    | null
    | undefined;
  return resolveTimezoneCascade(columnTz, jsonTz);
}

/**
 * Zona horaria de la tienda para flujos que no deben fallar por no poder leerla
 * (cobros, avisos). Sin tienda o si la lectura falla, usa
 * {@link DEFAULT_STORE_TIMEZONE}.
 */
export async function resolveStoreTimezoneOrDefault(
  prisma: Pick<StorePrismaService, 'store_settings'>,
  storeId: number | null | undefined,
  onError?: (error: unknown) => void,
): Promise<string> {
  if (storeId == null) return DEFAULT_STORE_TIMEZONE;
  try {
    return await resolveStoreTimezone(
      prisma as StorePrismaService,
      Number(storeId),
    );
  } catch (error) {
    onError?.(error);
    return DEFAULT_STORE_TIMEZONE;
  }
}

/**
 * Año civil en `tz`. El reloj del servidor está en UTC: el 31 de diciembre desde
 * las 7 p. m. de Colombia `getFullYear()` ya devuelve el año siguiente.
 */
export function localYear(date: Date, tz: string): number {
  return localCivil(date, tz).year;
}

/**
 * Minimal structural reader for a `store_settings` delegate, so this helper can
 * accept either the scoped `StorePrismaService` or an unscoped base client
 * (e.g. `organizationPrisma.withoutScope()`), which is what org-level dashboards
 * need to reach across every store of the organization.
 */
interface StoreSettingsReader {
  store_settings: {
    findFirst: (args: unknown) => Promise<{
      settings: unknown;
      stores?: { timezone: string | null } | null;
    } | null>;
  };
}

/**
 * Resolves a representative IANA timezone for an ORGANIZATION dashboard that
 * aggregates across its stores, COLUMN-FIRST for the org's first active store:
 *   1. `stores.timezone` (authoritative column),
 *   2. `store_settings.settings.general.timezone` (legacy JSON mirror),
 *   3. {@link DEFAULT_STORE_TIMEZONE}.
 * Org-level views are cross-store; in practice an organization's stores share a
 * country/timezone, so the first store's tz is the correct business-day anchor.
 * Must be called with an UNSCOPED client (`withoutScope()`) so the
 * `store_settings` -> `stores` join can filter by `organization_id` without the
 * store-scope guard rejecting it.
 */
export async function resolveOrganizationTimezone(
  prisma: StoreSettingsReader,
  organizationId: number,
): Promise<string> {
  const settings = await prisma.store_settings.findFirst({
    where: { stores: { organization_id: organizationId, is_active: true } },
    select: { settings: true, stores: { select: { timezone: true } } },
    orderBy: { store_id: 'asc' },
  } as unknown);
  const columnTz = settings?.stores?.timezone;
  const jsonTz = (settings?.settings as any)?.general?.timezone as
    | string
    | null
    | undefined;
  return resolveTimezoneCascade(columnTz, jsonTz);
}

/**
 * {@link resolveOrganizationTimezone} for a list filter: a failed settings read
 * must not take the whole list down, so it falls back to the default timezone.
 */
export async function resolveOrganizationTimezoneOrDefault(
  prisma: { withoutScope: () => unknown },
  organizationId: number | null | undefined,
): Promise<string> {
  if (organizationId == null) return DEFAULT_STORE_TIMEZONE;
  try {
    return await resolveOrganizationTimezone(
      prisma.withoutScope() as StoreSettingsReader,
      organizationId,
    );
  } catch {
    return DEFAULT_STORE_TIMEZONE;
  }
}

// ---------------------------------------------------------------------------
// Wall-clock <-> UTC conversion (Intl-based, dependency-free, DST-safe)
// ---------------------------------------------------------------------------

interface CivilDateTime {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  hour: number; // 0-23
  minute: number; // 0-59
  second: number; // 0-59
}

/** Extracts the wall-clock civil parts of a UTC instant in the given tz. */
function getTimeZoneParts(date: Date, tz: string): CivilDateTime {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const map: Record<string, string> = {};
  for (const part of dtf.formatToParts(date)) {
    if (part.type !== 'literal') {
      map[part.type] = part.value;
    }
  }
  // Guard the container ICU quirk where midnight can format as hour "24".
  const hour = parseInt(map.hour, 10) % 24;
  return {
    year: parseInt(map.year, 10),
    month: parseInt(map.month, 10),
    day: parseInt(map.day, 10),
    hour: Number.isNaN(hour) ? 0 : hour,
    minute: parseInt(map.minute, 10),
    second: parseInt(map.second, 10),
  };
}

/** Public accessor for a UTC instant's local wall-clock parts. */
export function localCivil(date: Date, tz: string): CivilDateTime {
  return getTimeZoneParts(date, assertSafeTimezone(tz));
}

/**
 * Formats the UTC offset of `tz` at `date` as `+HH:MM` / `-HH:MM`.
 *
 * Derived from the SAME conversion that produces the wall-clock parts, so the
 * offset can never contradict the time it labels. Writing the offset by hand
 * (e.g. concatenating a literal `-05:00` to a UTC clock) yields a string that
 * parses fine but describes a different instant — the exact defect this exists
 * to prevent.
 */
export function localOffsetString(date: Date, tz: string): string {
  const offset_ms = tzOffsetMs(date.getTime(), assertSafeTimezone(tz));
  const total_minutes = Math.round(offset_ms / 60000);
  const sign = total_minutes < 0 ? '-' : '+';
  const abs_minutes = Math.abs(total_minutes);
  const hh = String(Math.floor(abs_minutes / 60)).padStart(2, '0');
  const mm = String(abs_minutes % 60).padStart(2, '0');
  return `${sign}${hh}:${mm}`;
}

/** Local civil date of a UTC instant as `YYYY-MM-DD`. */
export function localDateString(date: Date, tz: string): string {
  const p = localCivil(date, tz);
  return [
    String(p.year).padStart(4, '0'),
    String(p.month).padStart(2, '0'),
    String(p.day).padStart(2, '0'),
  ].join('-');
}

/**
 * Civil date `YYYY-MM-DD` of a date-only column (`@db.Date` or a value written
 * as midnight UTC), read in UTC. Also accepts what `$queryRawUnsafe` returns.
 * NEVER use `localDateString` for these columns: it shifts them back one day.
 */
export function dateOnlyString(date: Date): string {
  return new Date(date).toISOString().slice(0, 10);
}

/**
 * Calendar days `to - from` between two `YYYY-MM-DD` strings (exact integer,
 * independent of the server timezone).
 */
export function daysBetweenDateStrings(from: string, to: string): number {
  const toUtc = (s: string) => {
    const [y, m, d] = s.split('-').map(Number);
    return Date.UTC(y, m - 1, d);
  };
  return Math.round((toUtc(to) - toUtc(from)) / 86_400_000);
}

/**
 * Local wall-clock time of a UTC instant as `HH:MM:SS` plus its real offset,
 * e.g. `18:15:44-05:00`. This is the shape DIAN expects for `IssueTime` and the
 * `HorFac` component of the CUFE.
 */
export function localTimeString(date: Date, tz: string): string {
  const p = localCivil(date, tz);
  const hms = [
    String(p.hour).padStart(2, '0'),
    String(p.minute).padStart(2, '0'),
    String(p.second).padStart(2, '0'),
  ].join(':');
  return `${hms}${localOffsetString(date, tz)}`;
}

/**
 * Offset (localWallClock - UTC) in ms for a given UTC instant in tz.
 *
 * The wall-clock parts only carry second precision, so the probe instant is
 * floored to whole seconds before subtracting. Timezone offsets are always a
 * whole number of minutes, so this yields a clean offset and — crucially —
 * prevents the sub-second remainder of `utcMs` (e.g. the .999 of an end-of-day
 * boundary) from leaking into the offset and shifting the result by ~1s.
 */
function tzOffsetMs(utcMs: number, tz: string): number {
  const p = getTimeZoneParts(new Date(utcMs), tz);
  const asIfUtc = Date.UTC(
    p.year,
    p.month - 1,
    p.day,
    p.hour,
    p.minute,
    p.second,
  );
  const utcSeconds = Math.floor(utcMs / 1000) * 1000;
  return asIfUtc - utcSeconds;
}

/**
 * Converts a LOCAL wall-clock time (in `tz`) to the corresponding UTC instant.
 * DST-safe: derives the offset at the target instant and refines once so it is
 * correct across a DST transition. Works for any IANA timezone.
 */
export function zonedWallClockToUtc(
  year: number,
  month: number, // 1-12
  day: number,
  hour: number,
  minute: number,
  second: number,
  millisecond: number,
  tz: string,
): Date {
  const safeTz = assertSafeTimezone(tz);
  const asUtc = Date.UTC(year, month - 1, day, hour, minute, second, millisecond);
  const offset1 = tzOffsetMs(asUtc, safeTz);
  let utc = asUtc - offset1;
  const offset2 = tzOffsetMs(utc, safeTz);
  if (offset2 !== offset1) {
    utc = asUtc - offset2;
  }
  return new Date(utc);
}

// ---------------------------------------------------------------------------
// Period spec — the ONE place that defines both the SQL and the JS labeling
// ---------------------------------------------------------------------------

interface PeriodSpec {
  /** Postgres DATE_TRUNC unit. */
  pgUnit: string;
  /** Postgres to_char format that yields the authoritative label string. */
  pgFormat: string;
}

function periodSpec(granularity: string): PeriodSpec {
  switch (granularity) {
    case 'hour':
      return { pgUnit: 'hour', pgFormat: 'YYYY-MM-DD"T"HH24:00' };
    case 'week':
      return { pgUnit: 'week', pgFormat: 'YYYY-MM-DD' };
    case 'month':
      return { pgUnit: 'month', pgFormat: 'YYYY-MM' };
    case 'year':
      return { pgUnit: 'year', pgFormat: 'YYYY' };
    case 'day':
    default:
      return { pgUnit: 'day', pgFormat: 'YYYY-MM-DD' };
  }
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

// ---------------------------------------------------------------------------
// SQL fragments
// ---------------------------------------------------------------------------

/**
 * Returns the safe SQL fragment `(column AT TIME ZONE 'UTC' AT TIME ZONE 'tz')`
 * that renders a naive `timestamp` column (which Prisma fills with the UTC
 * wall-clock) as the store's local wall clock. `column` is a trusted
 * code-supplied identifier (e.g. 'o.created_at'); `tz` is charset-validated
 * before being inlined.
 */
export function localBucketSql(column: string, tz: string): Prisma.Sql {
  const safeTz = assertSafeTimezone(tz);
  return Prisma.sql`(${Prisma.raw(column)} AT TIME ZONE 'UTC' AT TIME ZONE ${Prisma.raw(`'${safeTz}'`)})`;
}

/**
 * Returns the SQL fragment that produces the authoritative LOCAL period label as
 * TEXT: `to_char(DATE_TRUNC(unit, col AT TIME ZONE 'UTC' AT TIME ZONE tz), fmt)`.
 * Use this in SELECT and `GROUP BY 1` / `ORDER BY 1`. The label matches exactly
 * what {@link localPeriodKey} / {@link enumerateLocalPeriodKeys} produce in JS.
 */
export function localPeriodSql(
  column: string,
  tz: string,
  granularity: string,
): Prisma.Sql {
  const safeTz = assertSafeTimezone(tz);
  const { pgUnit, pgFormat } = periodSpec(granularity);
  return Prisma.sql`to_char(DATE_TRUNC(${Prisma.raw(`'${pgUnit}'`)}, ${localBucketSql(column, safeTz)}), ${Prisma.raw(`'${pgFormat}'`)})`;
}

/**
 * Period label for a DATE-ONLY business column, whose value is ALREADY the local
 * calendar date stored as naive midnight (`expenses.expense_date`, ...). Emits
 * `to_char(DATE_TRUNC(unit, col), fmt)` with NO `AT TIME ZONE` conversion.
 *
 * Applying {@link localPeriodSql} here would shift an already-local date by the
 * store offset and bucket it one day early — the chart counterpart of the range
 * bug documented on {@link resolveLocalDateOnlyRange}. The labels this emits are
 * byte-identical to {@link localPeriodSql}'s for the same calendar period, so a
 * date-only series and a timestamp series can be merged key-by-key.
 */
export function dateOnlyPeriodSql(
  column: string,
  granularity: string,
): Prisma.Sql {
  const { pgUnit, pgFormat } = periodSpec(granularity);
  // tz-audit:ignore — ALREADY-LOCAL business date: converting it would shift the bucket.
  return Prisma.sql`to_char(DATE_TRUNC(${Prisma.raw(`'${pgUnit}'`)}, ${Prisma.raw(column)}), ${Prisma.raw(`'${pgFormat}'`)})`;
}

// ---------------------------------------------------------------------------
// Local-calendar labeling & zero-fill (mirror of the SQL labels)
// ---------------------------------------------------------------------------

interface CivilCursor {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number; // 0-23
}

/** Aligns civil parts down to the start of the granularity period (local). */
function truncateCivil(c: CivilDateTime, granularity: string): CivilCursor {
  switch (granularity) {
    case 'hour':
      return { year: c.year, month: c.month, day: c.day, hour: c.hour };
    case 'week': {
      const base = new Date(Date.UTC(c.year, c.month - 1, c.day));
      const dow = base.getUTCDay(); // 0=Sun..6=Sat
      const diff = dow === 0 ? 6 : dow - 1; // days since Monday (ISO, matches PG)
      base.setUTCDate(base.getUTCDate() - diff);
      return {
        year: base.getUTCFullYear(),
        month: base.getUTCMonth() + 1,
        day: base.getUTCDate(),
        hour: 0,
      };
    }
    case 'month':
      return { year: c.year, month: c.month, day: 1, hour: 0 };
    case 'year':
      return { year: c.year, month: 1, day: 1, hour: 0 };
    case 'day':
    default:
      return { year: c.year, month: c.month, day: c.day, hour: 0 };
  }
}

/** Formats an aligned cursor to the same label the SQL `to_char` produces. */
function formatCivilKey(c: CivilCursor, granularity: string): string {
  switch (granularity) {
    case 'hour':
      return `${c.year}-${pad(c.month)}-${pad(c.day)}T${pad(c.hour)}:00`;
    case 'month':
      return `${c.year}-${pad(c.month)}`;
    case 'year':
      return `${c.year}`;
    case 'week':
    case 'day':
    default:
      return `${c.year}-${pad(c.month)}-${pad(c.day)}`;
  }
}

/** Advances an aligned cursor by exactly one period unit (local calendar). */
function advanceCivil(c: CivilCursor, granularity: string): CivilCursor {
  const base = new Date(Date.UTC(c.year, c.month - 1, c.day, c.hour));
  switch (granularity) {
    case 'hour':
      base.setUTCHours(base.getUTCHours() + 1);
      break;
    case 'week':
      base.setUTCDate(base.getUTCDate() + 7);
      break;
    case 'month':
      base.setUTCMonth(base.getUTCMonth() + 1);
      break;
    case 'year':
      base.setUTCFullYear(base.getUTCFullYear() + 1);
      break;
    case 'day':
    default:
      base.setUTCDate(base.getUTCDate() + 1);
      break;
  }
  return {
    year: base.getUTCFullYear(),
    month: base.getUTCMonth() + 1,
    day: base.getUTCDate(),
    hour: base.getUTCHours(),
  };
}

/**
 * The LOCAL period label for a single UTC instant — identical to the label the
 * SQL `to_char(DATE_TRUNC(...))` produces for the same order. This is the
 * bucketing contract used to prove correctness.
 */
export function localPeriodKey(
  date: Date,
  granularity: string,
  tz: string,
): string {
  const safeTz = assertSafeTimezone(tz);
  const aligned = truncateCivil(getTimeZoneParts(date, safeTz), granularity);
  return formatCivilKey(aligned, granularity);
}

/**
 * Enumerates every LOCAL period label between two UTC instants (inclusive),
 * walking the store's local calendar. Used by the zero-fill so every expected
 * bucket appears even when the SQL GROUP BY returned no row for it. The labels
 * are byte-identical to {@link localPeriodSql}'s output.
 */
export function enumerateLocalPeriodKeys(
  startDate: Date,
  endDate: Date,
  granularity: string,
  tz: string,
): string[] {
  const safeTz = assertSafeTimezone(tz);
  const keys: string[] = [];
  let cursor = truncateCivil(getTimeZoneParts(startDate, safeTz), granularity);
  const endMs = endDate.getTime();
  const MAX_ITERATIONS = 200000; // safety cap (~22 years of hourly buckets)
  for (let i = 0; i < MAX_ITERATIONS; i++) {
    const startUtc = zonedWallClockToUtc(
      cursor.year,
      cursor.month,
      cursor.day,
      cursor.hour,
      0,
      0,
      0,
      safeTz,
    );
    if (startUtc.getTime() > endMs) {
      break;
    }
    keys.push(formatCivilKey(cursor, granularity));
    cursor = advanceCivil(cursor, granularity);
  }
  return keys;
}

// ---------------------------------------------------------------------------
// Presentation formatters (B17) — printed/displayed date & time, NOT the
// DIAN XML/CUFE path (that stays on `invoice-flow.service.ts`'s
// `formatIssueDate`/`formatIssueTime`, untouched).
// ---------------------------------------------------------------------------

/**
 * Civil date for DISPLAY (`DD/MM/YYYY`), store-tz aware.
 *
 * Mirrors the SAME bifurcation as `invoice-flow.service.ts`'s
 * `formatIssueDate`, because it feeds columns with the same ambiguity
 * (`invoices.issue_date`/`due_date`, `invoice_resolutions.*`): some rows hold
 * a genuine instant, others hold a civil date written as exact UTC midnight
 * (`2026-08-16 00:00:00`). Converting the midnight-only rows with the store
 * offset would push them to the PREVIOUS calendar day (`2026-08-15
 * 19:00-05:00` for Bogotá) — the same one-day-early defect `formatIssueDate`
 * exists to avoid. So: real time-of-day → convert to the store's local
 * calendar date; exact UTC midnight → read the UTC components verbatim (it
 * is already a calendar date, not an instant). For a column that ALWAYS
 * carries a genuine instant (`orders.created_at`), the first branch is the
 * only one that ever fires, so this is safe to use everywhere a `date` is
 * printed.
 */
export function formatStoreDate(date: Date, tz: string): string {
  const safeTz = assertSafeTimezone(tz);
  const hasRealTime =
    date.getUTCHours() !== 0 ||
    date.getUTCMinutes() !== 0 ||
    date.getUTCSeconds() !== 0;
  if (hasRealTime) {
    const p = localCivil(date, safeTz);
    return `${pad(p.day)}/${pad(p.month)}/${p.year}`;
  }
  return [
    pad(date.getUTCDate()),
    pad(date.getUTCMonth() + 1),
    String(date.getUTCFullYear()),
  ].join('/');
}

/**
 * Wall-clock time for DISPLAY, store-tz aware. Only meant for columns that
 * ALWAYS carry a genuine instant (`orders.created_at`, `invoices.created_at`)
 * — NOT for `issue_date`/`due_date`, whose ambiguous midnight rows have no
 * real time to show (use {@link formatStoreDate} for those and omit the
 * time field, same as the current print models already do).
 *
 * Keeps the pre-existing `es-CO` 12h display (`hh:mm a. m./p. m.`) that every
 * call site already used — only the timezone source changes, from the
 * container's local TZ to the store's configured one.
 */
export function formatStoreTime(date: Date, tz: string): string {
  const safeTz = assertSafeTimezone(tz);
  return new Intl.DateTimeFormat('es-CO', {
    timeZone: safeTz,
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

// ---------------------------------------------------------------------------
// Fiscal issue date/time (DIAN `cbc:IssueDate`/`cbc:IssueTime`, ISO shape)
// ---------------------------------------------------------------------------

/**
 * `cbc:IssueDate` (ISO `YYYY-MM-DD`) en la zona de la tienda emisora.
 *
 * Relocated verbatim from `InvoiceFlowService.formatIssueDate` (Step 8,
 * order-truth-and-invoice-tz-plan.md) so every fiscal-date read site — no sólo
 * el de reenvío — comparte una sola fuente de verdad. La bifurcación NO se
 * toca: es la misma que exige `fiscalIssueTime` y la que ya cablea el CUFE.
 *
 * - Con hora real (`getUTCHours/Minutes/Seconds !== 0`) el valor es un
 *   instante genuino: se convierte a la fecha civil de `timezone`.
 * - En medianoche UTC exacta el valor es una fecha de calendario guardada de
 *   forma naive: se lee tal cual en UTC, NUNCA se reconvierte — hacerlo
 *   correría un día hacia atrás en husos negativos como `America/Bogota`.
 * - Sin `timezone` no hay conversión posible: se mantiene la lectura UTC.
 */
export function fiscalIssueDate(value: Date, timezone?: string): string {
  const has_real_time =
    value.getUTCHours() !== 0 ||
    value.getUTCMinutes() !== 0 ||
    value.getUTCSeconds() !== 0;
  if (has_real_time && timezone) return localDateString(value, timezone);

  return [
    String(value.getUTCFullYear()).padStart(4, '0'),
    String(value.getUTCMonth() + 1).padStart(2, '0'),
    String(value.getUTCDate()).padStart(2, '0'),
  ].join('-');
}

/**
 * `cbc:IssueTime` (`HH:mm:ss±HH:mm`) en la zona de la tienda emisora.
 *
 * Relocated verbatim from `InvoiceFlowService.formatIssueTime` (Step 8). Ver
 * `fiscalIssueDate` para la bifurcación de fecha, que esta función reutiliza
 * para decidir si `created_at` describe honestamente la misma fecha civil que
 * se declara en `value`.
 */
export function fiscalIssueTime(
  value: Date,
  timezone: string,
  created_at?: Date | null,
): string {
  const has_real_time =
    value.getUTCHours() !== 0 ||
    value.getUTCMinutes() !== 0 ||
    value.getUTCSeconds() !== 0;
  if (has_real_time) return localTimeString(value, timezone);

  const civil_date = fiscalIssueDate(value);
  if (created_at && localDateString(created_at, timezone) === civil_date) {
    return localTimeString(created_at, timezone);
  }

  // Mediodía UTC como sonda del desfase: evita que un cambio de horario de
  // verano en la medianoche misma etiquete la hora con el desfase del día
  // contiguo. Colombia no lo tiene, pero el emisor no siempre será Colombia.
  const probe = new Date(
    Date.UTC(
      value.getUTCFullYear(),
      value.getUTCMonth(),
      value.getUTCDate(),
      12,
    ),
  );
  return `00:00:00${localOffsetString(probe, timezone)}`;
}

// ---------------------------------------------------------------------------
// Date range resolution (TZ-aware replacement for the UTC parseDateRange)
// ---------------------------------------------------------------------------

interface CalendarDate {
  year: number;
  month: number; // 1-12
  day: number;
}

/** Parses a 'YYYY-MM-DD' (optionally with time) string as a calendar date. */
function parseCalendarDate(value: string): CalendarDate {
  const [y, m, d] = value.slice(0, 10).split('-').map((x) => parseInt(x, 10));
  return { year: y, month: m, day: d };
}

/**
 * `YYYY-MM-DDTHH:mm`: a store-LOCAL day AND minute (QUI-1354). Deliberately
 * strict: an ISO instant (`Z`, offset or seconds) keeps meaning "that whole
 * calendar day", exactly as before hours were supported.
 */
const LOCAL_DATE_TIME = /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):([0-5]\d)$/;

interface WallClockMinute {
  hour: number;
  minute: number;
}

/** The `HH:mm` a range end carries, or `null` when it selects the whole day. */
export function parseRangeTime(
  value: string | null | undefined,
): WallClockMinute | null {
  const match = LOCAL_DATE_TIME.exec(value ?? '');
  return match ? { hour: Number(match[1]), minute: Number(match[2]) } : null;
}

/** `YYYY-MM-DD` of a range end, dropping its hour. For date-only columns. */
export function rangeCalendarDay(value: string): string;
export function rangeCalendarDay(value: string | undefined): string | undefined;
export function rangeCalendarDay(value: string | undefined): string | undefined {
  return value === undefined ? undefined : value.slice(0, 10);
}

/**
 * True when the range is backwards. Days are compared as written; on the same
 * day the hour decides, where an end without hour covers the whole day.
 */
export function isInvertedRange(from: string, to: string): boolean {
  const fromDay = from.slice(0, 10);
  const toDay = to.slice(0, 10);
  if (fromDay !== toDay) return fromDay > toDay;
  const start = parseRangeTime(from) ?? { hour: 0, minute: 0 };
  const end = parseRangeTime(to) ?? { hour: 23, minute: 59 };
  return start.hour * 60 + start.minute > end.hour * 60 + end.minute;
}

function addCivilDays(c: CalendarDate, n: number): CalendarDate {
  const base = new Date(Date.UTC(c.year, c.month - 1, c.day));
  base.setUTCDate(base.getUTCDate() + n);
  return {
    year: base.getUTCFullYear(),
    month: base.getUTCMonth() + 1,
    day: base.getUTCDate(),
  };
}

function mondayOfCivil(c: CalendarDate): CalendarDate {
  const base = new Date(Date.UTC(c.year, c.month - 1, c.day));
  const dow = base.getUTCDay();
  const diff = dow === 0 ? 6 : dow - 1;
  base.setUTCDate(base.getUTCDate() - diff);
  return {
    year: base.getUTCFullYear(),
    month: base.getUTCMonth() + 1,
    day: base.getUTCDate(),
  };
}

/** The LOCAL calendar span a query selects, before it is turned into instants. */
interface LocalCalendarRange {
  start: CalendarDate;
  end: CalendarDate;
  /**
   * True for the "current period" presets (today/thisWeek/thisMonth/thisYear),
   * whose upper bound is `now` rather than the end of `end`. Timestamp ranges
   * honour this (so growth compares "same time last period"); DATE-ONLY ranges
   * ignore it, because a date-only value carries no time to compare against.
   */
  openEnd: boolean;
  /** Hour picked for each end of an explicit range; `null`/absent = whole day. */
  startTime?: WallClockMinute | null;
  endTime?: WallClockMinute | null;
}

/**
 * Resolves the LOCAL calendar span a query selects. Single owner of the preset
 * semantics, so the timestamp range and the date-only range can never drift
 * apart on what "this month" means.
 */
function localCalendarRange(
  query: { date_from?: string; date_to?: string; date_preset?: string },
  safeTz: string,
): LocalCalendarRange {
  // Explicit custom range — calendar dates in the store timezone.
  if (query.date_from && query.date_to) {
    return {
      start: parseCalendarDate(query.date_from),
      end: parseCalendarDate(query.date_to),
      openEnd: false,
      startTime: parseRangeTime(query.date_from),
      endTime: parseRangeTime(query.date_to),
    };
  }

  const todayParts = getTimeZoneParts(new Date(), safeTz);
  const today: CalendarDate = {
    year: todayParts.year,
    month: todayParts.month,
    day: todayParts.day,
  };

  switch (query.date_preset) {
    case 'today':
      return { start: today, end: today, openEnd: true };
    case 'yesterday': {
      const y = addCivilDays(today, -1);
      return { start: y, end: y, openEnd: false };
    }
    // Día específico: los llamadores siempre lo acompañan con date_from/date_to
    // explícitos (rama de arriba); este fallback solo cubre un 'day' huérfano.
    case 'day':
      return { start: today, end: today, openEnd: false };
    case 'thisWeek':
      return { start: mondayOfCivil(today), end: today, openEnd: true };
    case 'lastWeek': {
      const thisMonday = mondayOfCivil(today);
      return {
        start: addCivilDays(thisMonday, -7),
        end: addCivilDays(thisMonday, -1),
        openEnd: false,
      };
    }
    case 'lastMonth': {
      const lastMonthLastDay = addCivilDays(
        { year: today.year, month: today.month, day: 1 },
        -1,
      );
      return {
        start: {
          year: lastMonthLastDay.year,
          month: lastMonthLastDay.month,
          day: 1,
        },
        end: lastMonthLastDay,
        openEnd: false,
      };
    }
    case 'thisYear':
      return {
        start: { year: today.year, month: 1, day: 1 },
        end: today,
        openEnd: true,
      };
    case 'lastYear':
      return {
        start: { year: today.year - 1, month: 1, day: 1 },
        end: { year: today.year - 1, month: 12, day: 31 },
        openEnd: false,
      };
    case 'thisMonth':
    default:
      return {
        start: { year: today.year, month: today.month, day: 1 },
        end: today,
        openEnd: true,
      };
  }
}

/**
 * The two ends a query selects, as the person reads them: `YYYY-MM-DD` or, when
 * that end carries an hour, `YYYY-MM-DDTHH:mm`. Presets are resolved against the
 * store's day, so file names and headings match the data of the report.
 */
export function describeLocalRange(
  query: { date_from?: string; date_to?: string; date_preset?: string },
  tz: string,
): { from: string; to: string } {
  const range = localCalendarRange(query, assertSafeTimezone(tz));
  const pad = (n: number) => String(n).padStart(2, '0');
  const label = (d: CalendarDate, time?: WallClockMinute | null) =>
    `${d.year}-${pad(d.month)}-${pad(d.day)}` +
    (time ? `T${pad(time.hour)}:${pad(time.minute)}` : '');
  return {
    from: label(range.start, range.startTime),
    to: label(range.end, range.endTime),
  };
}

/**
 * TZ-aware date range for TIMESTAMP columns (orders.created_at, cart/review
 * timestamps, cash_register_sessions.opened_at, ...). Interprets
 * `date_from`/`date_to` as CALENDAR dates in the store timezone, and computes
 * presets against the store's LOCAL clock. Returns UTC instants for the LOCAL
 * boundaries:
 *   - bounded ranges: [local 00:00:00.000, local 23:59:59.999]
 *   - an end with an hour (`YYYY-MM-DDTHH:mm`, store wall clock) is inclusive to
 *     the minute: from `HH:mm:00.000`, to `HH:mm:59.999`.
 *   - open/"current" presets (today/thisWeek/thisMonth/thisYear): end = now
 *     (preserves "vs same time in previous period" growth semantics).
 *
 * `date_preset` values match the analytics `DatePreset` enum
 * (today|yesterday|thisWeek|lastWeek|thisMonth|lastMonth|thisYear|lastYear|custom).
 *
 * DO NOT use this for a DATE-ONLY column — see
 * {@link resolveLocalDateOnlyRange}.
 */
export function resolveLocalDateRange(
  query: { date_from?: string; date_to?: string; date_preset?: string },
  tz: string,
): { startDate: Date; endDate: Date } {
  const safeTz = assertSafeTimezone(tz);
  const { start, end, openEnd, startTime, endTime } = localCalendarRange(
    query,
    safeTz,
  );

  return {
    startDate: zonedWallClockToUtc(
      start.year,
      start.month,
      start.day,
      startTime?.hour ?? 0,
      startTime?.minute ?? 0,
      0,
      0,
      safeTz,
    ),
    endDate: openEnd
      ? new Date()
      : zonedWallClockToUtc(
          end.year,
          end.month,
          end.day,
          endTime?.hour ?? 23,
          endTime?.minute ?? 59,
          59,
          999,
          safeTz,
        ),
  };
}

/** `YYYY-MM-DD` or `YYYY-MM-DDTHH:mm`: a day (and minute) of the store. */
const LOCAL_RANGE_END = /^\d{4}-\d{2}-\d{2}(T([01]\d|2[0-3]):[0-5]\d)?$/;

/** True when the range end needs the store timezone (it is not an instant). */
export function isLocalRangeEnd(value: string | null | undefined): boolean {
  return !!value && LOCAL_RANGE_END.test(value);
}

/**
 * Prisma filter for the optional `Desde`/`Hasta` of a list over a TIMESTAMP
 * column (`created_at`, `opened_at`, ...). Each end applies on its own. A day
 * or a day with hour is read in the store timezone and the last day (or minute)
 * is included whole; a full ISO instant (other clients of the same endpoint) is
 * applied as is. Returns `undefined` when there is nothing to filter by.
 */
export function localInstantFilter(
  from: string | null | undefined,
  to: string | null | undefined,
  tz: string,
): { gte?: Date; lte?: Date } | undefined {
  if (!from && !to) return undefined;
  const bound = (value: string, end: 'startDate' | 'endDate') =>
    isLocalRangeEnd(value)
      ? resolveLocalDateRange({ date_from: value, date_to: value }, tz)[end]
      : new Date(value);
  return {
    ...(from && { gte: bound(from, 'startDate') }),
    ...(to && { lte: bound(to, 'endDate') }),
  };
}

/**
 * Same as {@link localInstantFilter} for a DATE-ONLY column (`entry_date`,
 * `expense_date`): whole days in the column's own naive space, any hour ignored.
 */
export function dateOnlyFilter(
  from: string | null | undefined,
  to: string | null | undefined,
): { gte?: Date; lte?: Date } | undefined {
  if (!from && !to) return undefined;
  return {
    // tz-audit:ignore — naive-space boundaries for an ALREADY-LOCAL business date.
    ...(from && { gte: new Date(`${rangeCalendarDay(from)}T00:00:00.000Z`) }),
    // tz-audit:ignore — naive-space boundaries for an ALREADY-LOCAL business date.
    ...(to && { lte: new Date(`${rangeCalendarDay(to)}T23:59:59.999Z`) }),
  };
}

/**
 * Filter over a column that mixes real instants with bare calendar dates stored
 * as naive UTC midnight (`invoices.issue_date`, `purchase_orders.order_date`).
 * An instant is compared in the store timezone; a bare date belongs to the day
 * it says, whatever hour is asked, because it has none.
 */
export function mixedDateFilter<C extends string>(
  column: C,
  from: string | null | undefined,
  to: string | null | undefined,
  tz: string,
): { OR: Array<Record<C, Record<string, unknown>>> } | undefined {
  const instants = localInstantFilter(from, to, tz);
  if (!instants) return undefined;
  const on = (condition: Record<string, unknown>) =>
    ({ [column]: condition }) as Record<C, Record<string, unknown>>;
  const naive = (value: string, plus = 0) => {
    // tz-audit:ignore — naive midnight of an ALREADY-LOCAL calendar date.
    const date = new Date(`${rangeCalendarDay(value)}T00:00:00.000Z`);
    date.setUTCDate(date.getUTCDate() + plus);
    return date;
  };
  const localFrom = from && isLocalRangeEnd(from) ? from : null;
  const localTo = to && isLocalRangeEnd(to) ? to : null;
  // Bare dates of the asked days that the instant window leaves out: the first
  // day's always (west of UTC), the second's when the range starts late in the
  // evening, and the last day's when it ends early (east of UTC).
  const outside = new Map<number, Date>();
  for (const date of [
    ...(localFrom ? [naive(localFrom), naive(localFrom, 1)] : []),
    ...(localTo ? [naive(localTo)] : []),
  ]) {
    const asked =
      (!localFrom || date >= naive(localFrom)) &&
      (!localTo || date <= naive(localTo));
    const seen =
      (!instants.gte || date >= instants.gte) &&
      (!instants.lte || date <= instants.lte);
    if (asked && !seen) outside.set(date.getTime(), date);
  }
  return {
    OR: [
      on({
        ...instants,
        // The day after's bare date falls inside the last local evening.
        ...(localTo && { not: naive(localTo, 1) }),
      }),
      ...[...outside.values()].map((date) => on({ equals: date })),
    ],
  };
}

/**
 * {@link mixedDateFilter} by FISCAL day over `invoices.issue_date`: same split
 * as {@link fiscalIssueDate}, so a document is found on the day it declares.
 */
export function fiscalDayFilter(
  from: string | null | undefined,
  to: string | null | undefined,
  tz: string,
) {
  return mixedDateFilter(
    'issue_date',
    from ? rangeCalendarDay(from) : undefined,
    to ? rangeCalendarDay(to) : undefined,
    tz,
  );
}

/**
 * Range for a DATE-ONLY business column — one whose value is already the local
 * calendar date, stored as naive midnight (`expenses.expense_date`,
 * `accounting_entries.entry_date`, `purchase_orders.supplier_invoice_date`).
 *
 * WHY THIS EXISTS. Such a column holds `2026-08-03 00:00:00`, and Prisma reads
 * a naive timestamp as that same UTC wall-clock. Feeding it the
 * {@link resolveLocalDateRange} window — which for Bogotá's Aug 3 is
 * `[2026-08-03 05:00, 2026-08-04 04:59:59.999]` — puts the value BELOW the lower
 * bound, so the record silently lands one day EARLIER (and, on the 1st of a
 * month, one MONTH earlier). Measured before this fix: every expense created
 * through the UI was off by exactly one day.
 *
 * The value carries no time and no offset, so the window must be built in the
 * SAME naive space: `Date.UTC` of the local calendar boundaries, with no tz
 * shift applied. `openEnd` is deliberately ignored — a date-only value has no
 * clock to compare against `now`, so the selected last day is always whole.
 */
export function resolveLocalDateOnlyRange(
  query: { date_from?: string; date_to?: string; date_preset?: string },
  tz: string,
): { startDate: Date; endDate: Date } {
  const safeTz = assertSafeTimezone(tz);
  const { start, end } = localCalendarRange(query, safeTz);

  return {
    // tz-audit:ignore — naive-space boundaries for an ALREADY-LOCAL business date.
    startDate: new Date(Date.UTC(start.year, start.month - 1, start.day, 0, 0, 0, 0)),
    // tz-audit:ignore — naive-space boundaries for an ALREADY-LOCAL business date.
    endDate: new Date(Date.UTC(end.year, end.month - 1, end.day, 23, 59, 59, 999)),
  };
}
