import { HttpException, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestContextService, type RequestContext } from '../../../../../common/context/request-context.service';
import { dayLongServiceMinutes, isDateOnlyBooking, isPlanSale } from '../../../../../common/utils/service-rules.util';
import { addDaysToDateString, bookingEndDateFor, bookingMinuteSpan, bookingsOverlappingRangeWhere, daysReachedBy, spansOverlap } from '../../../../../common/utils/schedule-window.util';
import { localDateString, localTimeString, resolveStoreTimezone } from '../../../../../common/utils/store-timezone.util';
import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { occupyingBookingWhere } from '../../../reservations/booking-occupancy.util';
import { SLOT_UNAVAILABLE_MESSAGE } from '../../../reservations/booking-request-validator';
import type { BusinessHoursService } from '../../../reservations/business-hours/business-hours.service';
import { providerDisplayName } from '../../../reservations/providers/provider-name.util';
import type { ReservationsService } from '../../../reservations/reservations.service';
import type { ImportApplyPageCtx, ImportApplyRowResult } from '../../apply/import-apply.types';
import { importScopedSql, tenantSql } from '../../common/import-tenant-sql';
import type { ApplyCtx, ApplyRowResult, ImportTargetHandler, ImportValidateScope, RevertCtx } from '../../contracts/import-target-handler.types';
import {
  IMPORT_TARGET_PERMISSIONS,
  importCanLoad,
  importTargetEnabled,
  type ImportRowIssue,
  type ImportRowValidation,
  type ImportRunEffect,
  type ImportRunItem,
  type ImportStagingRow,
  type ImportTableNotice,
  type LaterActivity,
  type MovementKind,
  type RevertBlockReason,
  type RevertOutcome,
} from '../../contracts/imports-contract';
import { documentKey, nameKey, phoneKey } from '../../match/import-existing.core';
import { createdDuring, type AdoptedRows, type ImportAdoptionHook, type InterruptedRows } from '../../match/import-interrupted';
import { customerLabel, customerNames } from '../../match/import-existing.reader';
import type { ImportTargetRegistry } from '../../registry/import-target-registry';
import { PosteriorActivityProbe, mergeLaterActivity, type ProbeDependent } from '../../revert/posterior-activity.probe';
import { advanceRouteSql } from '../../staging/import-booking-advances';
import { IMPORT_TARGET_NOTICES, STAGING_IGNORED_TABLE_STATUSES, advancesTableKey, type AdvanceRoute, type BookingAdvance, type ImportTargetCard, type ImportValidationPass } from '../../staging/staging.types';
import { AccountingTableReader, query, type Db, type Tenant } from '../accounting/accounting-table-reader';
import { formatAmount } from '../accounting/opening-balances.plan';
import { OPENING_CUSTOMERS } from '../accounting/receivables-opening.import-target';
import { contextStoreId, declareReferences } from '../import-adapter.helpers';
import {
  Agenda,
  BOOKINGS_DECISION_KINDS,
  BOOKINGS_OPENING_FIELDS,
  CustomerDirectory,
  ServiceDirectory,
  decideBooking,
  planBookings,
  shownDay,
  storedPerson,
  withAdvance,
  type AgendaEntry,
  type BookableService,
  type BookingCustomer,
  type BookingProvider,
  type BookingsCatalog,
  type BookingsPlan,
  type PlannedBooking,
} from './bookings-opening.plan';

const KEY = 'bookings_opening' as const;
/** One call of the writer per row, each one in its own transaction. */
const ROWS_PER_PAGE = 25;
export const BOOKINGS_REVERT_MESSAGE_KEY = 'imports.revert.bookings.cancelled';
/** What the preview tells about the messages, before «Cargar». */
export const QUIET_LOAD_NOTICE =
  'Hoy tus clientes no reciben ningún mensaje por esta carga: ni correos, ni WhatsApp, ni tus Flujos. Desde mañana sí salen los recordatorios normales de estas citas, según la configuración de tu tienda.';

/** On a row whose booking the file says confirmed and its station left pending (`LOADED_NOTICES`). */
const LEFT_PENDING: ImportRowIssue = {
  code: 'booking_pending',
  field: 'status',
  message: 'La cita quedó pendiente, no confirmada: su estación puede pedir un anticipo. Ábrela en Reservas para confirmarla; mientras tanto no recibe recordatorios.',
  severity: 'warning',
};

/** What somebody did with a booking since: it is no longer only of the import. */
const USES: readonly ProbeDependent[] = (
  ['service_sessions', 'service_deposits', 'customer_consultation_notes', 'booking_reschedule_requests', 'data_collection_submissions'] as const
).map((table) => ({ table, column: 'booking_id', tenant: 'store_id' }));

type Decisions = Partial<Record<string, string>>;

const ADVANCES_TARGET = 'wallets_opening' as const;
/** What the sheet says of the money its bookings bring, by where it goes. */
const ADVANCES_NOTICE: Readonly<Record<AdvanceRoute, string>> = {
  table: 'Van en la tabla «Saldos a favor» de esta misma importación: revísala antes de cargar. Si no quieres cargarlos, déjala por fuera.',
  denied: 'Las citas entran, pero los anticipos no: no tienes permiso para cargar saldos a favor. Pídele a quien lo tenga que los cargue como «Saldos a favor».',
  stuck: 'Todavía no pueden cargar: corrígelos en la tabla «Saldos a favor». Las citas entran igual.',
  left: 'No se cargan: así lo elegiste en la tabla «Saldos a favor».',
  apart: 'No entran con la agenda: cárgalos como «Saldos a favor» para que tus clientes los usen al pagar.',
};
/** A cell the reader of the staging takes as that amount whatever the format of the file. */
const moneyCell = (value: number): string => (Number.isInteger(value) ? String(value) : value.toFixed(2));
type Scope = ImportValidateScope & ImportValidationPass;

/** Columns of `bookings` kept in `after`: the undo compares them. Dates as text. */
interface TrackedBooking {
  customer_id: number | null;
  product_id: number | null;
  provider_id: number | null;
  date: string;
  end_date: string | null;
  start_time: string;
  end_time: string;
  status: string;
  notes: string | null;
}

const day = (value: Date): string => value.toISOString().slice(0, 10);
/** Days still to come that the rows ask for, in order. */
const daysOf = (rows: readonly ImportStagingRow[], today: string): string[] =>
  rows.map((r) => String(r.data?.date ?? '')).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && d >= today).sort();
/** The writer refuses the hour of a professional: taken, or outside the schedule. It does not say which. */
const REFUSED_HOUR = /^El horario (?:solicitado|ya) no está disponible/;

/** Reason of a writer's refusal (its 4xx), `null` for a failure of the infrastructure. */
function refusalOf(error: unknown): string | null {
  if (!(error instanceof HttpException) || error.getStatus() >= 500) return null;
  const response = error.getResponse() as string | { message?: unknown };
  const message = typeof response === 'string' ? response : response?.message;
  if (Array.isArray(message)) return message.join('. ');
  return typeof message === 'string' ? message : error.message;
}

/**
 * Future bookings of the previous system (odd/tasks/importador-universal.md
 * §18.3; unit u6-11).
 *
 * Como dueño que llega a Vendix con la agenda llena, quiero cargar mis citas
 * futuras para atenderlas aquí, sin que a mis clientes les llegue un mensaje
 * ese día ni queden dos citas a la misma hora con la misma persona.
 *
 * - One row = one booking, through `ReservationsService.create` (the writer of
 *   the agenda, D4) with `{ source: 'import', notify: false }`: no message, no
 *   Flujos, and the reminders due on the day of the load are not sent. The
 *   ones of the following days are, and the preview says so.
 * - Only what is still to come, in the zone of the store: a past, cancelled or
 *   attended booking is skipped with its reason and stays in the history (D21).
 * - The service has to exist: a name the store does not have asks a card.
 * - Two bookings at one hour with one person: the first row enters, the other
 *   one is an error with its reason, in the preview and again in the writer.
 *   An hour outside the schedule, with its professional, was already agreed
 *   with the customer: it enters with a warning. Without one, the writer looks
 *   for who is free, after the rows that do name theirs.
 * - No order nor charge: what the file brings paid in advance is a balance in
 *   favour of the customer, which has its own target (`wallets_opening`) with
 *   its own permissions, cards and entry. This one never writes it: it says
 *   which balances its bookings bring ({@link advancesSheet}), the staging
 *   keeps them as a table of that target in the same import (u6-38), and each
 *   row says where its money goes. With that target off, it is only said.
 * - The writer commits on its own connection (`best_effort`): a refusal is an
 *   error of its row, never of the page.
 */
export class BookingsOpeningImportTarget implements ImportTargetHandler, ImportAdoptionHook {
  private readonly logger = new Logger(BookingsOpeningImportTarget.name);
  private readonly reader: AccountingTableReader;

  readonly key = KEY;
  readonly movements: readonly MovementKind[] = ['create'];
  readonly fields = BOOKINGS_OPENING_FIELDS;
  readonly relations = [] as const;
  readonly dependsOn = ['customers', 'services'] as const;
  /** A customer may book twice the same day: nothing is a duplicate by itself. */
  readonly matchKeys = [] as const;
  readonly requiredPermission = IMPORT_TARGET_PERMISSIONS[KEY].load;
  readonly revertPermission = IMPORT_TARGET_PERMISSIONS[KEY].revert as readonly string[];
  readonly atomicity = 'page' as const;
  readonly undo = 'best_effort' as const;
  readonly maxRowsPerPage = ROWS_PER_PAGE;
  readonly decisionKinds = BOOKINGS_DECISION_KINDS;

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly reservations: Pick<ReservationsService, 'create' | 'cancelImported'>,
    private readonly businessHours: Pick<BusinessHoursService, 'loadStoreHours' | 'loadProviderBlocks'>,
    /** Where the target of the balances in favour is, if it is on. */
    private readonly registry?: Pick<ImportTargetRegistry, 'get'>,
  ) {
    this.reader = new AccountingTableReader(prisma, KEY, () => null);
  }

  /** D13: only stock and accounting are high impact. */
  impact(): 'low' {
    return 'low';
  }

  private base(): Db {
    return this.prisma.withoutScope() as unknown as Db;
  }

  /** Store of the request (API, or the worker's `runIsolated`); closed without one. */
  private requestTenant(): Tenant {
    const store_id = contextStoreId();
    const organization_id = Number(RequestContextService.getOrganizationId());
    if (store_id === null || !organization_id) throw new Error(`${KEY} import target needs a store in the request context`);
    return { store_id, organization_id };
  }

  // ── What the store has ─────────────────────────────────────────────────────

  /** `run_id`: the import whose other sheets count too (preview); `null` at the load, when they already went first. */
  private async catalog(db: Db, tenant: Tenant, rows: readonly ImportStagingRow[], run_id: number | null): Promise<BookingsCatalog> {
    const { store_id } = tenant;
    const timezone = await resolveStoreTimezone(this.prisma, store_id);
    const now = new Date();
    const today = localDateString(now, timezone);
    const [services, providers, stored, coming_services, coming_customers] = [
      await this.servicesOf(db, store_id),
      await this.providersOf(db, store_id),
      await this.customersOf(db, tenant, rows),
      run_id === null ? [] : await this.comingRows(db, store_id, run_id, 'services'),
      run_id === null ? [] : await this.comingRows(db, store_id, run_id, 'customers'),
    ];
    const text = (value: unknown): string | null => (value === null || value === undefined ? null : String(value).trim() || null);
    return {
      services: new ServiceDirectory(services),
      coming_services: new Set(coming_services.flatMap(({ data }) => nameKey(data?.name) ?? [])),
      providers,
      customers: new CustomerDirectory([
        ...stored,
        ...coming_customers
          // One that updates a customer of the store is already in `stored`.
          .filter((row) => row.existing_id === null)
          .map(({ data }): BookingCustomer => ({
            id: null,
            names: customerNames(data ?? {}),
            label: customerLabel({ first_name: text(data?.first_name), last_name: text(data?.last_name), legal_name: text(data?.legal_name) }) || text(data?.full_name) || undefined,
            party_name: OPENING_CUSTOMERS.comingParty(data ?? {}).names[0],
            document: text(data?.document_number),
            phone: text(data?.phone),
            email: text(data?.email),
          })),
      ]),
      agenda: new Agenda(await this.agendaOf(db, store_id, rows, today, services)),
      today,
      now: localTimeString(now, timezone).slice(0, 5),
      // Only the preview warns of them.
      hours: run_id === null ? null : await this.businessHours.loadStoreHours(store_id),
      ...(run_id === null ? {} : { off: await this.daysOff(db, store_id, providers, rows, today) }),
    };
  }

  /** Who has the day off: an exception of that day, or a week that leaves it out (without any week, it is not known). */
  private async daysOff(db: Db, store_id: number, providers: readonly BookingProvider[], rows: readonly ImportStagingRow[], today: string): Promise<BookingsCatalog['off']> {
    const said = new Set(rows.flatMap((r) => nameKey(r.data?.provider) ?? []));
    const ids = providers.filter((p) => p.names.some((n) => said.has(nameKey(n) ?? ''))).map((p) => p.id);
    const days = daysOf(rows, today);
    if (ids.length === 0 || days.length === 0) return undefined;
    const week = new Map<number, Set<number>>();
    for (const { provider_id, day_of_week } of await this.businessHours.loadProviderBlocks(ids)) week.set(provider_id, (week.get(provider_id) ?? new Set()).add(day_of_week));
    const exceptions = await db.provider_exceptions.findMany({
      where: { provider_id: { in: ids }, provider: { store_id }, date: { gte: new Date(days[0]), lte: new Date(days[days.length - 1]) } },
      select: { provider_id: true, date: true, is_unavailable: true },
    });
    const away = new Set(exceptions.filter((e) => e.is_unavailable).map((e) => `${e.provider_id}:${day(e.date)}`));
    return (provider_id, date) => {
      const works = week.get(provider_id);
      return away.has(`${provider_id}:${date}`) || (!!works && !works.has(new Date(`${date}T00:00:00.000Z`).getUTCDay()));
    };
  }

  private async servicesOf(db: Db, store_id: number): Promise<BookableService[]> {
    const found = await db.products.findMany({
      where: { store_id, state: { not: 'archived' }, OR: [{ product_type: 'service' }, { requires_booking: true }] },
      select: {
        id: true, name: true, sku: true, state: true, product_type: true, requires_booking: true, requires_station: true, booking_mode: true,
        service_pricing_type: true, service_duration_minutes: true, service_duration_unit: true, plan_duration_days: true, service_arrival_time: true, booking_slot_capacity: true,
        plan_departure_mode: true, plan_price_mode: true,
        provider_services: { select: { provider_id: true } },
      },
      orderBy: { id: 'asc' },
    });
    return found.map((product) => ({
      id: product.id,
      name: product.name,
      sku: product.sku,
      refused: product.state !== 'active'
        ? 'está inactivo: actívalo en Productos.'
        : isPlanSale(product)
          ? 'es un plan o paquete: sus cupos se reservan al venderlo, no desde un archivo.'
          : !product.requires_booking
            ? 'no se agenda: activa sus reservas en Productos.'
            : null,
      minutes: dayLongServiceMinutes(product) ?? product.service_duration_minutes,
      arrival: isDateOnlyBooking(product) ? product.service_arrival_time ?? '00:00' : null,
      seats: product.booking_slot_capacity !== null,
      assigns: product.booking_mode === 'provider_required',
      providers: new Set(product.provider_services.map((p) => p.provider_id)),
    }));
  }

  private async providersOf(db: Db, store_id: number): Promise<BookingProvider[]> {
    const person = { select: { first_name: true, last_name: true } };
    const found = await db.service_providers.findMany({
      where: { store_id },
      select: { id: true, is_active: true, allows_concurrent_services: true, display_name: true, user: person, employee: person },
      orderBy: { id: 'asc' },
    });
    return found.map((p) => ({
      id: p.id,
      // The one the agenda shows goes first.
      names: [providerDisplayName(p), providerDisplayName({ user: p.user }), providerDisplayName({ employee: p.employee })].filter(Boolean),
      is_active: p.is_active,
      concurrent: p.allows_concurrent_services,
    }));
  }

  /** Customers of THIS store that share a document, an email, a phone or a name with the rows. */
  private async customersOf(db: Db, tenant: Tenant, rows: readonly ImportStagingRow[]): Promise<BookingCustomer[]> {
    const keys = (read: (data: Record<string, unknown>) => string | null) => [...new Set(rows.flatMap((r) => read(r.data ?? {}) ?? []))];
    const documents = keys((d) => documentKey(d.customer_document));
    const emails = keys((d) => nameKey(d.customer_email));
    const phones = keys((d) => phoneKey(d.customer_phone)).map((p) => p.slice(-10));
    const names = keys((d) => nameKey(d.customer_name));
    if (documents.length + emails.length + phones.length + names.length === 0) return [];
    const plain = (column: Prisma.Sql) => Prisma.sql`translate(lower(regexp_replace(btrim(${column}), '\\s+', ' ', 'g')), 'áéíóúü', 'aeiouu')`;
    const found = await query<{ id: number; document_number: string | null; phone: string | null; email: string | null; first_name: string | null; last_name: string | null; legal_name: string | null }>(
      db,
      importScopedSql`SELECT u."id", u."document_number", u."phone", u."email", u."first_name", u."last_name", u."legal_name" FROM "users" u
        WHERE ${tenantSql({ organization_id: tenant.organization_id }, 'u')} AND u."state"::text <> 'archived'
          AND EXISTS (SELECT 1 FROM "store_users" su WHERE su."user_id" = u."id" AND su."store_id" = ${tenant.store_id})
          AND EXISTS (SELECT 1 FROM "user_roles" ur JOIN "roles" r ON r."id" = ur."role_id" WHERE ur."user_id" = u."id" AND r."name" = 'customer')
          AND (lower(regexp_replace(u."document_number", '[^0-9A-Za-z]', '', 'g')) = ANY(${documents}::text[])
            OR lower(btrim(u."email")) = ANY(${emails}::text[])
            OR right(regexp_replace(u."phone", '[^0-9]', '', 'g'), 10) = ANY(${phones}::text[])
            OR ${plain(Prisma.sql`concat_ws(' ', u."first_name", u."last_name")`)} = ANY(${names}::text[])
            OR ${plain(Prisma.sql`u."legal_name"`)} = ANY(${names}::text[]))
        ORDER BY u."id"`,
    );
    return found.map((u) => ({
      id: Number(u.id),
      names: customerNames(u),
      label: customerLabel(u) || undefined,
      document: u.document_number,
      phone: u.phone,
      email: u.email,
    }));
  }

  /** Rows other sheets of this import load before this one. */
  private comingRows(db: Db, store_id: number, run_id: number, target: 'customers' | 'services') {
    return query<{ data: Record<string, unknown> | null; existing_id: number | null }>(
      db,
      importScopedSql`SELECT r."data", r."existing_id" FROM "import_staging_rows" r
        JOIN "import_tables" t ON t."id" = r."table_id" AND t."run_id" = r."run_id"
        WHERE r."run_id" = ${run_id} AND ${tenantSql({ store_id }, 'r')} AND t."target_key" = ${target}
          AND t."status" <> ALL(${[...STAGING_IGNORED_TABLE_STATUSES, 'failed']}::text[]) AND (t."decided_by" -> 'replaced_by') IS NULL
          AND r."excluded" = false AND r."status" NOT IN ('excluded', 'error') AND r."action" NOT IN ('skip', 'error')
        ORDER BY r."id"`,
    );
  }

  /** Bookings that take their hour on the days of the rows. */
  private async agendaOf(db: Db, store_id: number, rows: readonly ImportStagingRow[], today: string, services: readonly BookableService[]): Promise<AgendaEntry[]> {
    const days = daysOf(rows, today);
    if (days.length === 0) return [];
    const reach = daysReachedBy(services.reduce((most, s) => Math.max(most, s.minutes ?? 0), 0));
    const found = await db.bookings.findMany({
      // The day before too: one that crosses midnight.
      where: { store_id, ...bookingsOverlappingRangeWhere(addDaysToDateString(days[0], -1), addDaysToDateString(days[days.length - 1], reach)), ...occupyingBookingWhere() },
      select: {
        booking_number: true, date: true, end_date: true, start_time: true, end_time: true, product_id: true, provider_id: true,
        customer_id: true, contact_name: true, contact_phone: true,
      },
      orderBy: { id: 'asc' },
    });
    return found.map((b) => ({
      date: day(b.date),
      end_date: b.end_date ? day(b.end_date) : bookingEndDateFor(day(b.date), b.start_time, b.end_time),
      start_time: b.start_time,
      end_time: b.end_time,
      product_id: b.product_id,
      provider_id: b.provider_id,
      person: storedPerson(b.customer_id, b.contact_name, b.contact_phone),
      label: `la reserva ${b.booking_number}`,
      stored: true,
    }));
  }

  // ── Preview ────────────────────────────────────────────────────────────────

  /** The whole table once per validation: which of two rows at one hour enters depends on all of them. */
  private async preview(rows: ImportStagingRow[], scope: Scope): Promise<BookingsPlan> {
    const known = scope.pass?.get(KEY) as BookingsPlan | undefined;
    if (known && rows.every((r) => known.rows.has(r.id))) return known;
    const tenant = this.requestTenant();
    const db = this.base();
    const { run_id } = await this.reader.tableInfo(db, tenant, scope.table_id);
    // The page carries what was just edited; the rest comes from the staging.
    const own = new Map(rows.map((r) => [r.id, r]));
    const stored = await this.reader.tableRows(db, tenant.store_id, scope.table_id);
    const ids = new Set(stored.map((r) => r.id));
    const all = [...stored.map((r) => own.get(r.id) ?? r), ...rows.filter((r) => !ids.has(r.id))];
    const catalog = await this.catalog(db, tenant, all, run_id);
    const advances = await this.advancesRoute(db, tenant, scope.table_id);
    const plan = planBookings(all, { ...catalog, advances }, (scope.decisions ?? {}) as Decisions);
    scope.pass?.set(KEY, plan);
    return plan;
  }

  async validateRows(rows: ImportStagingRow[], scope: Scope): Promise<ImportRowValidation[]> {
    const live = rows.filter((r) => r.status !== 'excluded');
    if (live.length === 0) return [];
    const plan = await this.preview(live, scope);
    return live.map((row) => {
      const { action, issues } = plan.rows.get(row.id)!;
      return {
        row_id: row.id,
        status: action === 'error' ? 'error' : issues.length > 0 ? 'warning' : 'valid',
        action,
        existing_id: null,
        data: row.data,
        issues,
      };
    });
  }

  /** «¿Cuál es este servicio?», one per name the store does not have. */
  async decisionCards(scope: Scope): Promise<ImportTargetCard[]> {
    return (await this.preview([], scope)).cards;
  }

  /** What to know before «Cargar»: nobody hears of it today, and what was paid in advance goes apart. */
  async tableNotices(scope: Scope): Promise<ImportTableNotice[]> {
    const entering = [...(await this.preview([], scope)).rows.values()].filter((r) => r.action === 'create');
    if (entering.length === 0) return [];
    const paid = entering.filter((r) => r.advance > 0);
    const notice = (message: string): ImportTableNotice => ({ key: IMPORT_TARGET_NOTICES.bookings, params: { message } });
    return [
      notice(QUIET_LOAD_NOTICE),
      ...(['table', 'stuck', 'left', 'denied', 'apart'] as const).flatMap((route) => {
        const those = paid.filter((r) => r.route === route);
        if (those.length === 0) return [];
        const what = `${those.length === 1 ? 'Una cita trae un anticipo' : `${those.length} citas traen anticipos`} por $${formatAmount(those.reduce((sum, r) => sum + r.advance, 0))}`;
        return [notice(`${what}. ${ADVANCES_NOTICE[route]}`)];
      }),
    ];
  }

  // ── What was paid in advance (u6-38) ───────────────────────────────────────

  /** Where the money of each booking of the sheet goes, as whoever is asking may load it. */
  private async advancesRoute(db: Db, tenant: Tenant, table_id: string): Promise<(row_ref: string) => AdvanceRoute> {
    const target = importTargetEnabled(ADVANCES_TARGET) ? this.registry?.get(ADVANCES_TARGET) : undefined;
    if (!target) return () => 'apart';
    const { granted } = await this.reader.personOf(tenant.store_id);
    if (granted !== 'all') {
      const besides = (await (target as { loadPermissions?: (tenant: Pick<Tenant, 'organization_id'>) => Promise<string[]> }).loadPermissions?.(tenant)) ?? [];
      if (!importCanLoad(ADVANCES_TARGET, 'opening_balance', granted) || !besides.every((permission) => granted.includes(permission))) return () => 'denied';
    }
    // The person may have left out the whole table of balances, or some of its rows.
    const [sheet] = await query<{ run_id: number; source_id: number; table_key: string }>(
      db,
      importScopedSql`SELECT t."run_id", t."source_id", t."table_key" FROM "import_tables" t WHERE t."id" = ${BigInt(table_id)} AND ${tenantSql({ store_id: tenant.store_id }, 't')}`,
    );
    if (!sheet) return () => 'table';
    const out = await query<{ whole: boolean; booking: string | null; route: AdvanceRoute }>(
      db,
      importScopedSql`SELECT t."status" = ANY(${[...STAGING_IGNORED_TABLE_STATUSES]}::text[]) AS whole, r."raw" ->> 'booking' AS booking, ${advanceRouteSql('r')} AS route
        FROM "import_tables" t LEFT JOIN "import_staging_rows" r ON r."table_id" = t."id" AND r."run_id" = t."run_id" AND ${advanceRouteSql('r')} <> 'table'
        WHERE t."run_id" = ${sheet.run_id} AND ${tenantSql({ store_id: tenant.store_id }, 't')} AND t."source_id" = ${sheet.source_id}
          AND t."is_manual" = true AND t."table_key" = ${advancesTableKey(sheet.table_key)}`,
    );
    if (out.some((r) => r.whole)) return () => 'apart';
    const routes = new Map(out.map((r) => [r.booking, r.route]));
    return (row_ref) => routes.get(row_ref) ?? 'table';
  }

  /**
   * The balances in favour the bookings that enter bring, one per booking, for
   * the staging to keep them as a table of `wallets_opening`. `null`: that
   * target is off, or whoever is asking may not load it.
   */
  async advancesSheet(scope: Scope): Promise<BookingAdvance[] | null> {
    const tenant = this.requestTenant();
    const db = this.base();
    const { run_id } = await this.reader.tableInfo(db, tenant, scope.table_id);
    const decisions = await this.reader.answersOf(db, tenant.store_id, run_id, scope.table_id);
    const pass: ImportValidationPass['pass'] = scope.pass ?? new Map();
    const { rows, sheet } = await this.preview([], { ...scope, decisions, pass });
    if (!importTargetEnabled(ADVANCES_TARGET) || !this.registry?.get(ADVANCES_TARGET) || [...rows.values()].some((r) => r.route === 'denied')) return null;
    const services = new Map((await this.servicesOf(db, tenant.store_id)).map((s) => [s.id, s.name]));
    return sheet.flatMap((row) => {
      const { booking, advance } = rows.get(row.id) ?? {};
      if (!booking || !advance) return [];
      const { customer, contact } = booking;
      const reach = contact?.phone ?? contact?.email;
      // Not a customer: with how to reach them, so the balance is not given to somebody with the same name.
      const name = customer ? customer.label ?? customer.names[0] ?? '' : contact?.name ? `${contact.name}${reach ? ` (${reach})` : ''}` : reach ?? '';
      const what = (booking.product_id === null ? undefined : services.get(booking.product_id)) ?? String(row.data?.service ?? '').trim();
      return [{
        booking: row.row_ref,
        row_number: row.row_number,
        customer: customer ? { id: customer.id, document: customer.document, name: customer.party_name ?? name } : null,
        cells: [customer ? customer.document ?? '' : String(row.data?.customer_document ?? '').trim(), name, moneyCell(advance), `${what} · ${shownDay(booking.date)} ${booking.start_time}`],
      }];
    });
  }

  // ── Load ───────────────────────────────────────────────────────────────────

  async applyPage(rows: ImportStagingRow[], ctx: ApplyCtx): Promise<ImportApplyRowResult[]> {
    const tenant = this.runTenant(ctx);
    const { decisions } = (ctx as ImportApplyPageCtx).options;
    const live = rows.filter((r) => r.action !== 'skip' && r.status !== 'excluded');
    const ahead = await this.namedAhead(ctx.tx, tenant.store_id, live);
    const catalog = live.length > 0 ? await this.catalog(ctx.tx, tenant, [...live, ...ahead], null) : null;
    // Hours the rows of the next pages ask for, by name.
    const wanted = catalog ? ahead.flatMap((row) => decideBooking(row, catalog, (decisions ?? {}) as Decisions).booking?.entry ?? []) : [];
    const results: ImportApplyRowResult[] = [];
    // The ones that name who attends go first: a row without a name takes whoever is left.
    const named = (row: ImportStagingRow) => (String(row.data?.provider ?? '').trim() ? 0 : 1);
    for (const row of [...rows].sort((a, b) => named(a) - named(b))) {
      const row_id = BigInt(row.id);
      if (!catalog || row.action === 'skip' || row.status === 'excluded') {
        results.push({ row_id, status: 'skipped' });
        continue;
      }
      // Decided again, over the agenda as it is now.
      const { action, issues, booking, advance } = decideBooking(row, catalog, (decisions ?? {}) as Decisions);
      if (action === 'skip') {
        results.push({ row_id, status: 'skipped', notices: issues });
        continue;
      }
      const why = issues.find((i) => i.severity === 'error');
      if (!booking || why) {
        results.push({ row_id, status: 'error', error: { code: why?.code ?? 'invalid_row', ...(why?.field ? { field: why.field } : {}), message: why?.message ?? 'La fila tiene errores; corrígela en Revisar.' } });
        continue;
      }
      if (booking.product_id === null) {
        results.push({ row_id, status: 'error', error: { code: 'service_missing', field: 'service', message: withAdvance('El servicio de esta cita no se cargó: revísalo en su hoja y vuelve a cargar.', advance) } });
        continue;
      }
      const service = catalog.services.all.find((s) => s.id === booking.product_id);
      const written = await this.writeWithSomeone(row_id, booking, booking.product_id, service, catalog, wanted, results);
      results.push(written.error ? { ...written, error: { ...written.error, message: withAdvance(written.error.message, advance) } } : written);
      if (written.status === 'created') catalog.agenda.add(booking.entry);
    }
    return results;
  }

  /**
   * Rows of the next pages that name their professional on the days this page
   * has rows without one: whoever they ask for is not given to these.
   */
  private async namedAhead(db: Db, store_id: number, live: readonly ImportStagingRow[]): Promise<ImportStagingRow[]> {
    const days = [...new Set(live.filter((r) => !String(r.data?.provider ?? '').trim()).map((r) => String(r.data?.date ?? '')))];
    if (days.length === 0) return [];
    const found = await query<{ id: bigint; row_number: number; data: Record<string, unknown> }>(
      db,
      importScopedSql`SELECT s."id", s."row_number", s."data" FROM "import_staging_rows" s
        WHERE s."table_id" = ${BigInt(live[0].table_id)} AND ${tenantSql({ store_id }, 's')} AND s."id" > ${BigInt(Math.max(...live.map((r) => r.id)))}
          AND s."excluded" = false AND s."status" NOT IN ('excluded', 'error') AND s."action" = 'create'
          AND s."data" ->> 'date' = ANY(${days}::text[]) AND btrim(coalesce(s."data" ->> 'provider', '')) <> ''
        ORDER BY s."id"`,
    );
    return found.map((r) => ({ ...live[0], id: Number(r.id), row_ref: '', row_number: r.row_number, data: r.data }));
  }

  /**
   * A booking without a professional, of a service that requires one: the
   * writer takes the first who is free. When a row ahead asks for one of them
   * at that hour, the others are tried by name; the writer checks each one.
   */
  private async writeWithSomeone(
    row_id: bigint,
    booking: PlannedBooking,
    product_id: number,
    service: BookableService | undefined,
    catalog: BookingsCatalog,
    wanted: readonly AgendaEntry[],
    before: readonly ApplyRowResult[],
  ): Promise<ImportApplyRowResult> {
    if (booking.provider_id !== null || !service?.assigns) return this.write(row_id, booking, product_id, before);
    const span = bookingMinuteSpan(booking.entry, booking.date);
    const asked = new Set(wanted.filter((other) => spansOverlap(span, bookingMinuteSpan(other, booking.date))).map((other) => other.provider_id));
    const offers = catalog.providers.filter((p) => p.is_active && service.providers.has(p.id));
    const free = offers.filter((p) => p.concurrent || !asked.has(p.id));
    let written: ImportApplyRowResult | null = null;
    if (free.length === offers.length) written = await this.write(row_id, booking, product_id, before);
    else {
      for (const { id } of free) {
        written = await this.write(row_id, { ...booking, provider_id: id }, product_id, before);
        // Any other reason is of the booking, not of who attends it.
        if (written.error?.code !== 'writer_rejected' || !REFUSED_HOUR.test(written.error.message)) break;
      }
    }
    if (written && (written.error?.code !== 'writer_rejected' || !REFUSED_HOUR.test(written.error.message))) return written;
    const { date, start_time, end_time } = booking;
    const near = catalog.agenda.near(booking.entry).filter((other) => spansOverlap(span, bookingMinuteSpan(other, date)));
    // Taken by the agenda or by a row ahead; whoever is not, does not attend at that hour.
    const nobody = offers.every((p) => !free.includes(p) || (!p.concurrent && near.some((other) => other.provider_id === p.id)));
    return {
      row_id,
      status: 'error',
      error: nobody
        ? { code: 'provider_busy', field: 'time', message: `Ningún profesional de «${service.name}» está libre el ${shownDay(date)} de ${start_time} a ${end_time}: cambia la hora o escribe quién la atiende.` }
        : { code: 'writer_rejected', field: 'time', message: `${SLOT_UNAVAILABLE_MESSAGE} Si ya la acordaste con el cliente, escribe quién la atiende.` },
    };
  }

  /** The writer takes the store from the request: never another one than the run's. */
  private runTenant(ctx: ApplyCtx): Tenant {
    const { store_id, organization_id } = ctx.snapshot;
    const requested = contextStoreId();
    if (requested !== store_id) throw new Error(`${KEY} import: request context store ${requested} is not the run store ${store_id}`);
    return { store_id, organization_id };
  }

  /**
   * One booking. When the infrastructure fails with bookings of the page
   * already created, throwing would lose their items (and their undo), so the
   * row fails instead.
   */
  private async write(row_id: bigint, booking: PlannedBooking, product_id: number, before: readonly ApplyRowResult[]): Promise<ImportApplyRowResult> {
    try {
      const created = await this.reservations.create(
        {
          product_id,
          date: booking.date,
          start_time: booking.start_time,
          end_time: booking.end_time,
          ...(booking.entry.end_date ? { end_date: booking.entry.end_date } : {}),
          ...(booking.customer_id !== null ? { customer_id: booking.customer_id } : {}),
          ...(booking.provider_id !== null ? { provider_id: booking.provider_id } : {}),
          ...(booking.notes ? { notes: booking.notes } : {}),
          ...(booking.agreed ? { skip_availability_check: true } : {}),
          // Nothing is sold: an order would book it, charge it and tell the customer.
          skip_order_creation: true,
        },
        { source: 'import', notify: false, status: booking.status, ...(booking.contact ? { contact: booking.contact } : {}) },
      );
      // Whoever the writer chose has that hour taken for the rows that follow.
      booking.entry.provider_id ??= created.provider_id ?? null;
      const left_pending = booking.status === 'confirmed' && created.status === 'pending';
      return { row_id, status: 'created', entity_id: created.id, ...(left_pending ? { notices: [LEFT_PENDING] } : {}) };
    } catch (error) {
      const refusal = refusalOf(error);
      if (refusal !== null) return { row_id, status: 'error', error: { code: 'writer_rejected', field: 'time', message: refusal } };
      if (!before.some((r) => r.status === 'created')) throw error;
      this.logger.error(`${KEY} import: writer failed with bookings of the page already created: ${(error as Error)?.message}`);
      return { row_id, status: 'error', error: { code: 'writer_unavailable', message: 'No pudimos crear esta cita; revisa si quedó en Reservas e intenta de nuevo.' } };
    }
  }

  /**
   * Bookings an interrupted page left (§13.4): made by the person of the run
   * in the time of the page, in no import, with the service, the day, the hour
   * and the person of the row. One that somebody changed before «Continuar»,
   * or two alike, go to a person.
   */
  async adoptCreated({ unmatched, attempts }: InterruptedRows, ctx: ApplyCtx): Promise<AdoptedRows> {
    const out: AdoptedRows = new Map();
    if (unmatched.length === 0) return out;
    const tenant = this.runTenant(ctx);
    const rows = unmatched as unknown as ImportStagingRow[];
    // Without the agenda: their own bookings are in it. Nor the cut of what already
    // passed: the page created them when their hour was still to come.
    const catalog = { ...(await this.catalog(ctx.tx, tenant, rows, null)), agenda: new Agenda(), today: '', now: '00:00' };
    const decisions = ((ctx as ImportApplyPageCtx).options?.decisions ?? {}) as Decisions;
    const left = await query<{ id: number; product_id: number; provider_id: number | null; customer_id: number | null; contact_name: string | null; contact_phone: string | null; date: string; start_time: string; end_time: string; status: string }>(
      ctx.tx,
      importScopedSql`SELECT r."id", r."product_id", r."provider_id", r."customer_id", r."contact_name", r."contact_phone", r."date"::text AS date, r."start_time", r."end_time", r."status"::text AS status
        FROM "bookings" r
        WHERE ${tenantSql({ store_id: tenant.store_id }, 'r')} AND r."created_by_user_id" = ${ctx.snapshot.user_id} AND r."order_id" IS NULL AND ${createdDuring(attempts)}
          AND NOT EXISTS (SELECT 1 FROM "import_run_items" i
            WHERE ${tenantSql({ organization_id: tenant.organization_id }, 'i')} AND i."entity" = ${KEY} AND i."entity_id" = r."id")
        ORDER BY r."id"`,
    );
    const claimed = new Set<number>();
    for (const row of rows) {
      const { booking } = decideBooking(row, catalog, decisions);
      if (!booking) continue;
      const { entry } = booking;
      const own = left.filter(
        (b) => !claimed.has(b.id) && b.product_id === booking.product_id && b.date === booking.date && b.start_time === booking.start_time
          && storedPerson(b.customer_id, b.contact_name, b.contact_phone) === entry.person
          && (booking.provider_id === null || b.provider_id === booking.provider_id),
      );
      if (own.length === 0) continue;
      own.forEach((b) => claimed.add(b.id));
      // A station may leave pending the one the file says confirmed.
      const whole = own.length === 1 && own[0].end_time === booking.end_time && ['pending', 'confirmed'].includes(own[0].status);
      const notices = own[0].status === 'pending' && booking.status === 'confirmed' ? { notices: [LEFT_PENDING] } : {};
      out.set(row.id, whole ? { row_id: BigInt(row.id), status: 'created', entity_id: own[0].id, ...notices } : null);
    }
    return out;
  }

  snapshotBefore(ids: number[], _fields: string[], ctx: ApplyCtx): Promise<Record<number, object>> {
    return this.tracked(ctx.tx, ctx.snapshot.store_id, ids);
  }

  captureAfter(ids: number[], _fields: string[], ctx: ApplyCtx): Promise<Record<number, object>> {
    return this.tracked(ctx.tx, ctx.snapshot.store_id, ids);
  }

  private async tracked(db: Db, store_id: number, ids: readonly number[]): Promise<Record<number, TrackedBooking>> {
    if (ids.length === 0) return {};
    const found = await db.bookings.findMany({
      where: { id: { in: [...new Set(ids)] }, store_id },
      select: { id: true, customer_id: true, product_id: true, provider_id: true, date: true, end_date: true, start_time: true, end_time: true, status: true, notes: true },
    });
    return Object.fromEntries(found.map(({ id, date, end_date, ...rest }) => [id, { ...rest, date: day(date), end_date: end_date ? day(end_date) : null }]));
  }

  // ── Undo (§9.3, §9.4, §9.5) ────────────────────────────────────────────────

  /** A booking uses its customer and its service: undoing one of them takes only its bookings. */
  revertReferences(items: ImportRunItem[], ctx: Pick<RevertCtx, 'tx'>) {
    return declareReferences(items, KEY, ['customers', 'services'], ctx, (ids, store) => importScopedSql`
      SELECT b."id" AS id, 'customers' AS entity, b."customer_id" AS entity_id FROM "bookings" b
        WHERE b."id" = ANY(${ids}::int[]) AND b."customer_id" IS NOT NULL AND ${tenantSql(store, 'b')}
      UNION ALL SELECT b."id", 'services', b."product_id" FROM "bookings" b
        WHERE b."id" = ANY(${ids}::int[]) AND b."product_id" IS NOT NULL AND ${tenantSql(store, 'b')}`);
  }

  async laterActivity(items: ImportRunItem[], ctx: RevertCtx): Promise<LaterActivity[]> {
    return (await this.assess(items, ctx)).blocks;
  }

  private async assess(items: ImportRunItem[], ctx: RevertCtx): Promise<{ probe: PosteriorActivityProbe | null; blocks: LaterActivity[] }> {
    const because = (list: readonly ImportRunItem[], reason: RevertBlockReason): LaterActivity[] => list.map((item) => ({ item_id: item.id, reason }));
    const probe = await PosteriorActivityProbe.open(items, ctx);
    if (!probe) return { probe, blocks: because(items, 'not_found') };
    const isBooking = (item: ImportRunItem) => item.entity === KEY && item.action === 'created' && item.entity_id !== null;
    const own = probe.probed(items).filter(isBooking);
    const ids = own.map((item) => item.entity_id as number);
    const store_id = probe.run.store_id;
    const now = await this.tracked(ctx.tx, store_id, ids);
    const used = new Map(
      (ids.length === 0 ? [] : await ctx.tx.bookings.findMany({
        where: { id: { in: ids }, store_id, OR: [{ order_id: { not: null } }, { checked_in_at: { not: null } }, { arrival_at: { not: null } }] },
        select: { id: true, order_id: true },
      })).map((b) => [b.id, b.order_id]),
    );
    const at = (item: ImportRunItem) => now[item.entity_id as number];
    const live = own.filter((item) => at(item) && at(item).status !== 'cancelled');
    const changed = live.filter((item) => {
      const after = (item.after ?? {}) as Partial<Record<keyof TrackedBooking, unknown>>;
      return (Object.keys(at(item)) as (keyof TrackedBooking)[]).some((field) => field in after && (after[field] ?? null) !== at(item)[field]);
    });
    const blocks = mergeLaterActivity(
      probe.outOfRun(items),
      because(items.filter((item) => !isBooking(item)), 'not_found'),
      because(own.filter((item) => !at(item)), 'not_found'),
      // Somebody already cancelled it: there is nothing left to undo.
      because(own.filter((item) => at(item)?.status === 'cancelled'), 'already_reverted'),
      probe.windowExpired(items),
      live
        .filter((item) => used.has(item.entity_id as number))
        .map((item): LaterActivity => {
          const order = used.get(item.entity_id as number);
          return { item_id: item.id, reason: 'used_downstream', ...(order ? { ref: { ref_table: 'orders', ref_id: order } } : {}) };
        }),
      await probe.createdDependents(live, { entity_table: { table: 'bookings', tenant: 'store_id' }, dependents: USES }),
      because(changed, 'changed_after_import'),
    );
    return { probe, blocks };
  }

  /** Decides the blocks again, without writing; only a booking nobody touched is cancelled. */
  async revert(items: ImportRunItem[], _effects: ImportRunEffect[], ctx: RevertCtx): Promise<RevertOutcome[]> {
    const { probe, blocks } = await this.assess(items, ctx);
    const blocked = new Map(blocks.map((block) => [block.item_id, block]));
    const outcomes: RevertOutcome[] = [];
    for (const item of items) {
      const block = blocked.get(item.id);
      if (item.revert_status === 'reverted' || item.revert_status === 'not_applicable') {
        outcomes.push({ item_id: item.id, status: item.revert_status, ...(item.revert_status === 'reverted' ? { reason: 'already_reverted' as const } : {}) });
      } else if (block || !probe) {
        outcomes.push(this.blockedOutcome(item, block?.reason ?? 'not_found', block?.ref));
      } else {
        outcomes.push(await this.cancel(item, probe.run));
      }
    }
    return outcomes;
  }

  private blockedOutcome(item: ImportRunItem, reason: RevertBlockReason, ref?: LaterActivity['ref']): RevertOutcome {
    if (reason === 'already_reverted') return { item_id: item.id, status: 'reverted', reason };
    return {
      item_id: item.id,
      status: reason === 'not_found' ? 'not_applicable' : 'blocked',
      reason,
      message_key: `imports.revert.blocked.${reason}`,
      ...(ref ? { ref } : {}),
    };
  }

  /**
   * The writer reads the store from the request and commits on its own
   * connection. If the item's transaction fails afterwards, the next attempt
   * finds the booking cancelled (`already_reverted`).
   */
  private async cancel(item: ImportRunItem, run: { store_id: number; organization_id: number }): Promise<RevertOutcome> {
    const failed: RevertOutcome = { item_id: item.id, status: 'failed', message_key: 'imports.revert.failed' };
    const requested = contextStoreId();
    if (requested !== null && requested !== run.store_id) {
      this.logger.warn(`undo of booking item ${item.id}: context store ${requested} is not the run store ${run.store_id}; left untouched`);
      return failed;
    }
    const write = () => this.reservations.cancelImported(item.entity_id as number);
    try {
      if (requested !== null) await write();
      else {
        const context = { store_id: run.store_id, organization_id: run.organization_id, is_super_admin: false, is_owner: false };
        await RequestContextService.runIsolated(context as RequestContext, write);
      }
    } catch (error) {
      if (refusalOf(error) === null) throw error;
      // Attended or moved between the check and the write.
      this.logger.warn(`undo of booking item ${item.id}: ${(error as Error).message}`);
      return failed;
    }
    return { item_id: item.id, status: 'reverted', message_key: BOOKINGS_REVERT_MESSAGE_KEY };
  }
}
