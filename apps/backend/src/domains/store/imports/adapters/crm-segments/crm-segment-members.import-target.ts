import { HttpException, Logger } from '@nestjs/common';
import {
  RequestContextService,
  type RequestContext,
} from '../../../../../common/context/request-context.service';
import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import type { CrmSegmentMembersService, MatchIdentifiersResult } from '../../../customers/crm/segments/crm-segment-members.service';
import type { ImportApplyPageCtx, ImportApplyRowResult } from '../../apply/import-apply.types';
import {
  importScopedQueryRaw,
  importScopedSql,
  tenantSql,
  type ImportScopedSql,
} from '../../common/import-tenant-sql';
import type {
  ApplyCtx,
  ApplyRowResult,
  ImportTargetHandler,
  ImportValidateScope,
  RevertCtx,
} from '../../contracts/import-target-handler.types';
import {
  IMPORT_TARGET_PERMISSIONS,
  type FieldSpec,
  type ImportDecisionKind,
  type ImportDecisionOption,
  type ImportRowIssue,
  type ImportRowValidation,
  type ImportRunEffect,
  type ImportRunItem,
  type ImportStagingRow,
  type LaterActivity,
  type MovementKind,
  type RelationSpec,
  type RevertBlockReason,
  type RevertOutcome,
} from '../../contracts/imports-contract';
import type { ExistingRawClient } from '../../match/import-existing.reader';
import { createdDuring, keepEvidence, type AdoptedRows, type ImportAdoptionHook, type InterruptedRows } from '../../match/import-interrupted';
import { cellText } from '../../normalize/value-parsers';
import {
  PosteriorActivityProbe,
  mergeLaterActivity,
  type PosteriorProbeRun,
  type RevertItemReference,
} from '../../revert/posterior-activity.probe';
import { collateralEffect, contextStoreId, declareReferences, loadCollateralRefs } from '../import-adapter.helpers';

/**
 * Segment members target of the universal importer (odd/tasks/importador-
 * universal.md §2.3 row M12, §5.3.3 row «Segmentos CRM»; unit u3-20).
 *
 * - A row = one customer of the store (document, email or phone, in its own
 *   column or in a generic «Identificador») plus the segment. It never
 *   creates customers: «No es cliente de esta tienda» is a row error, unless
 *   a customers table of the same import brings the person (u3-22).
 * - Same writer as the segment screen (C1, D4), `addMany`, and its matcher
 *   for what mixes every datum. Both run on their own connection
 *   (`undo: 'best_effort'`).
 * - Segment: the row's «Segmento», else the table card, else the only
 *   segment of the store.
 * - A membership has no id of its own (key: segment + customer), so the item
 *   is the CUSTOMER (`entity_id`) and each segment it entered is a
 *   `relation_link` effect. A customer already in the segment writes nothing
 *   and leaves no item.
 * - Undo: `removeMany` of the memberships the run added and nobody removed
 *   since. One that a person removed, even if added again by hand later, is
 *   no longer of the run → `reverted` with `already_reverted`.
 */

// ─── Catalog ────────────────────────────────────────────────────────────────

/**
 * Card of the table with the chosen segment id. The staging opens and closes
 * it with {@link CrmSegmentMembersImportTarget.segmentOptions}.
 */
export const CRM_SEGMENT_DECISION = 'segment' satisfies ImportDecisionKind;

function chosenSegmentOf(decisions: unknown): string | null {
  const chosen = (decisions as Partial<Record<string, string>> | undefined)?.[CRM_SEGMENT_DECISION];
  return typeof chosen === 'string' && chosen !== '' ? chosen : null;
}

/** Table of the effects: the segment each customer entered. */
export const CRM_SEGMENT_REF_TABLE = 'crm_segments';

export const CRM_SEGMENT_MEMBER_TEXTS = {
  notCustomer: 'No es cliente de esta tienda',
  alreadyMember: 'Ya estaba en el segmento',
  notLoaded: 'El cliente de esta fila viene en esta misma importación y no quedó cargado: corrige su ficha y vuelve a intentarlo. No se agregó a nadie más por el dato que comparten',
  conflict: 'Los datos de la fila son de clientes distintos; deja solo los del cliente correcto',
  authorUnknown: 'Está en el segmento, pero alguien con tu usuario agregaba clientes al mismo tiempo y no se pudo comprobar si lo agregó la importación. Si la deshaces, este cliente sigue en el segmento',
  inImport: 'Todavía no es cliente: entra al segmento cuando se cargue su ficha, que viene en esta misma importación',
} as const;

/** Copy keys of the undo outcomes (the history screen builds the text, §4.4). */
export const CRM_SEGMENT_MEMBER_REVERT_MESSAGE_KEYS = {
  removed: 'imports.revert.crm_segment_members.removed',
} as const;

export const CRM_SEGMENT_MEMBER_IMPORT_FIELDS: readonly FieldSpec[] = [
  {
    key: 'document',
    label: 'Documento',
    type: 'document',
    required: false,
    max_length: 50,
    synonyms: ['documento', 'numero documento', 'numero de documento', 'cedula', 'nit', 'cc', 'identificacion', 'rut', 'doc'],
    examples: ['1020304050'],
    description: 'Documento de un cliente de la tienda.',
  },
  {
    key: 'email',
    label: 'Correo',
    type: 'email',
    required: false,
    max_length: 255,
    synonyms: ['correo', 'correo electronico', 'email', 'e mail', 'mail'],
    examples: ['ana@correo.com'],
    description: 'Correo de un cliente de la tienda.',
  },
  {
    key: 'phone',
    label: 'Teléfono',
    type: 'phone',
    required: false,
    max_length: 50,
    synonyms: ['telefono', 'celular', 'movil', 'whatsapp', 'tel', 'phone', 'mobile'],
    examples: ['3001234567'],
    description: 'Teléfono de un cliente de la tienda.',
  },
  {
    key: 'identifier',
    label: 'Identificador',
    type: 'string',
    required: false,
    max_length: 255,
    synonyms: ['identificador', 'identificadores', 'correo documento o telefono', 'documento correo o telefono', 'dato del cliente'],
    examples: ['ana@correo.com', '1020304050', '3001234567'],
    description: 'Correo, documento o teléfono, cuando una sola columna los mezcla.',
  },
  {
    key: 'segment',
    label: 'Segmento',
    type: 'reference',
    required: false,
    max_length: 120,
    synonyms: ['segmento', 'segmentos', 'segmento de clientes', 'nombre del segmento', 'segment'],
    examples: ['Mayoristas'],
    description: 'Nombre de un segmento que ya existe en la tienda.',
  },
  {
    key: 'customer_name',
    label: 'Nombre del cliente',
    type: 'string',
    required: false,
    max_length: 255,
    synonyms: ['nombre', 'nombres', 'nombre completo', 'cliente', 'razon social'],
    description: 'Solo de referencia: no se usa para buscar ni para cambiar al cliente.',
  },
];

/** Columns that identify the customer, the most reliable first. */
const IDENTIFIER_FIELDS = ['document', 'email', 'phone', 'identifier'] as const;
type IdentifierField = (typeof IDENTIFIER_FIELDS)[number];

const FIELD_LABELS: Record<IdentifierField, string> = {
  document: 'el documento',
  email: 'el correo',
  phone: 'el teléfono',
  identifier: 'el identificador',
};

// ─── Helpers ────────────────────────────────────────────────────────────────

const issue = (
  field: string | undefined,
  code: string,
  message: string,
  severity: 'error' | 'warning' = 'error',
): ImportRowIssue => ({ ...(field ? { field } : {}), code, message, severity });

/** The person of the row comes in a customers table of the same import. */
const CUSTOMER_IN_IMPORT = 'customer_in_import';

/** Members the pages of one validation pass already found (`scope.pass`). */
const SEEN_PASS_KEY = 'crm_segment_members.seen';

/** Accent- and case-insensitive key of a segment name. */
const looseKey = (value: string): string =>
  value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

/** Where the mark of a page keeps the members it added to a segment (`import_tables.page_mark`, `evidence`). */
const addedTo = (segmentId: number): string => `segment_members:${segmentId}`;

const memberKey = (segmentId: number, customerId: number): string => `${segmentId}:${customerId}`;

function rowsOf<T>(db: unknown, query: ImportScopedSql): Promise<T[]> {
  return importScopedQueryRaw<T[]>(db as Parameters<typeof importScopedQueryRaw>[0], query);
}

interface SegmentRef {
  id: number;
  name: string;
}

/** Customer and segment of a row, or why it has none. */
type Resolution =
  | { ok: true; customer_id: number; segment: SegmentRef; warnings: ImportRowIssue[] }
  /** `new_customer`: staging row of the customers table of this import that brings the person. */
  | { ok: false; issues: ImportRowIssue[]; new_customer?: { row_id: string; segment: SegmentRef; warnings: ImportRowIssue[] } };

/** A row of the customers tables of the import; `existing_id`: the customer of the store it changes. */
interface ImportPerson {
  id: string;
  existing_id: number | null;
}

/** Customers with each datum of the rows, by column and value. */
type FoundCustomers = ReadonlyMap<string, readonly number[]>;

const datumKey = (field: IdentifierField, value: string): string => `${field}:${value}`;

/** Same form as `CrmSegmentMembersService.matchIdentifiers` compares: digits, and the last 10 of a phone. */
const digitsOf = (value: string): string => value.replace(/[^0-9]/g, '');
const phoneDigits = (value: string): string => {
  const digits = digitsOf(value).slice(-10);
  return digits.length >= 7 ? digits : '';
};

/** What the undo knows of the items of a run. */
interface UndoAssessment {
  probe: PosteriorActivityProbe | null;
  blocks: LaterActivity[];
  /** Item → segments where its customer is still there because of the run. */
  live: Map<number, number[]>;
  /** Items without the segments they entered: nothing can be undone safely. */
  unreadable: Set<number>;
}

// ─── Adapter ────────────────────────────────────────────────────────────────

export class CrmSegmentMembersImportTarget implements ImportTargetHandler, ImportAdoptionHook {
  private readonly logger = new Logger(CrmSegmentMembersImportTarget.name);

  readonly key = 'crm_segment_members' as const;
  readonly movements: readonly MovementKind[] = ['create'];
  readonly fields = CRM_SEGMENT_MEMBER_IMPORT_FIELDS;
  readonly relations: readonly RelationSpec[] = [];
  readonly dependsOn = ['customers'] as const;
  /** A repeated customer is harmless (it enters once): no duplicates card. */
  readonly matchKeys: readonly (readonly string[])[] = [];
  readonly requiredPermission = IMPORT_TARGET_PERMISSIONS.crm_segment_members.load;
  readonly revertPermission = IMPORT_TARGET_PERMISSIONS.crm_segment_members.revert as readonly string[];
  readonly atomicity = 'page' as const;
  /** `addMany` and `removeMany` take no `tx`. */
  readonly undo = 'best_effort' as const;
  /** `removeMany` counts the whole segment each time: once per page, not per member. */
  readonly revertUnit = 'page' as const;

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly members: CrmSegmentMembersService,
  ) {}

  /** D13: only stock and accounting are high impact. */
  impact(): 'low' {
    return 'low';
  }

  // ── Row → customer and segment ─────────────────────────────────────────────

  private identifiersOf(row: ImportStagingRow): { field: IdentifierField; value: string }[] {
    return IDENTIFIER_FIELDS.flatMap((field) => {
      const value = cellText(row.data[field]);
      return value ? [{ field, value }] : [];
    });
  }

  private async resolveRows(
    db: unknown,
    storeId: number,
    rows: readonly ImportStagingRow[],
    decisions: unknown,
    /** The customers of the import are already loaded: a row that waits for one takes nobody else. */
    loading = false,
  ): Promise<Map<number, Resolution>> {
    const out = new Map<number, Resolution>();
    if (rows.length === 0) return out;
    const segments = await this.segmentsOf(db, storeId);
    const found = await this.findCustomers(db, storeId, rows);
    const chosen = chosenSegmentOf(decisions);
    for (const row of rows) {
      const customer = this.resolveCustomer(row, found);
      // The datum «Revisar» knew the person by: if it is still of nobody, their record did not load,
      // and whoever the rest of the row finds is somebody else. Any other datum may just be missing.
      const awaited = loading ? (row.issues ?? []).find((i) => i.code === CUSTOMER_IN_IMPORT)?.field : undefined;
      const lost = awaited !== undefined && !found.has(datumKey(awaited as IdentifierField, cellText(row.data[awaited])));
      if (lost && customer.issues.some((i) => i.code !== 'not_found')) {
        out.set(row.id, { ok: false, issues: [issue(awaited, 'not_found', CRM_SEGMENT_MEMBER_TEXTS.notLoaded)] });
        continue;
      }
      const segment = this.resolveSegment(row, segments, chosen);
      const issues = [...customer.issues, ...segment.issues];
      out.set(
        row.id,
        customer.id !== null && segment.ref !== null
          ? { ok: true, customer_id: customer.id, segment: segment.ref, warnings: issues }
          : { ok: false, issues },
      );
    }
    return out;
  }

  /**
   * Customers of the store with each datum of the rows. The matcher of the
   * segment screen takes one list that mixes everything, so a number that is
   * the phone of one customer and the document of another is the document. A
   * column that says which one it is is only looked for there; the email and
   * the generic «Identificador» go through the matcher (D4).
   */
  private async findCustomers(db: unknown, storeId: number, rows: readonly ImportStagingRow[]): Promise<FoundCustomers> {
    const given = rows.flatMap((row) => this.identifiersOf(row));
    const { matched, shared }: MatchIdentifiersResult = await this.members.matchIdentifiers(
      given.flatMap(({ field, value }) => (field === 'document' || field === 'phone' ? [] : [value])),
    );
    const documents = [...new Set(given.flatMap((i) => (i.field === 'document' ? digitsOf(i.value) || [] : [])))];
    const phones = [...new Set(given.flatMap((i) => (i.field === 'phone' ? phoneDigits(i.value) || [] : [])))];
    const people =
      documents.length + phones.length === 0
        ? []
        : await rowsOf<{ id: number; document: string; phone: string }>(
            db,
            importScopedSql`SELECT p."id", p."document", p."phone" FROM (
                SELECT u."id"::int AS id,
                  regexp_replace(COALESCE(u."document_number", ''), '[^0-9]', '', 'g') AS document,
                  right(regexp_replace(COALESCE(u."phone", ''), '[^0-9]', '', 'g'), 10) AS phone
                FROM "store_users" su JOIN "users" u ON u."id" = su."user_id"
                WHERE ${tenantSql({ store_id: storeId }, 'su')} AND u."state"::text <> 'archived') p
              WHERE p."document" = ANY(${documents}::text[]) OR p."phone" = ANY(${phones}::text[])
              ORDER BY p."id"`,
          );
    const out = new Map<string, readonly number[]>();
    for (const { field, value } of given) {
      const ids =
        field === 'document'
          ? people.filter((person) => person.document !== '' && person.document === digitsOf(value)).map((person) => Number(person.id))
          : field === 'phone'
            ? people.filter((person) => person.phone !== '' && person.phone === phoneDigits(value)).map((person) => Number(person.id))
            : (shared.get(value) ?? (matched.has(value) ? [matched.get(value) as number] : []));
      if (ids.length > 0) out.set(datumKey(field, value), ids);
    }
    return out;
  }

  /**
   * People the rows did not find in the store and the customers tables of
   * this same import bring: they will be there when these rows load, after
   * them (`dependsOn`), and are looked for again then.
   */
  private async findInImport(tableId: string, storeId: number, rows: readonly ImportStagingRow[]): Promise<ReadonlyMap<string, readonly ImportPerson[]>> {
    const out = new Map<string, readonly ImportPerson[]>();
    if (rows.length === 0 || !/^\d+$/.test(tableId)) return out;
    const given = rows.flatMap((row) => this.identifiersOf(row));
    const isEmail = ({ field, value }: { field: IdentifierField; value: string }) => field === 'email' || (field === 'identifier' && value.includes('@'));
    const emails = given.filter(isEmail).map((i) => i.value.toLowerCase());
    const numbers = given.filter((i) => !isEmail(i));
    const documents = numbers.filter((i) => i.field !== 'phone').flatMap((i) => digitsOf(i.value) || []);
    const phones = numbers.filter((i) => i.field !== 'document').flatMap((i) => phoneDigits(i.value) || []);
    const people = await rowsOf<{ id: string; existing_id: number | null; email: string; document: string; phone: string }>(
      this.prisma.withoutScope(),
      importScopedSql`SELECT p.* FROM (
          SELECT r."id"::text AS id, r."existing_id"::int AS existing_id, lower(btrim(COALESCE(r."data" ->> 'email', ''))) AS email,
            regexp_replace(COALESCE(r."data" ->> 'document_number', ''), '[^0-9]', '', 'g') AS document,
            right(regexp_replace(COALESCE(r."data" ->> 'phone', ''), '[^0-9]', '', 'g'), 10) AS phone
          FROM "import_staging_rows" r
          JOIN "import_tables" t ON t."id" = r."table_id" AND t."run_id" = r."run_id"
          WHERE ${tenantSql({ store_id: storeId }, 'r')} AND t."target_key" = 'customers'
            AND r."run_id" = (SELECT own."run_id" FROM "import_tables" own
              WHERE own."id" = ${BigInt(tableId)} AND ${tenantSql({ store_id: storeId }, 'own')})
            AND t."status" NOT IN ('failed', 'skipped', 'deferred', 'unsupported')
            AND r."excluded" = false AND r."status" <> 'error' AND r."action" NOT IN ('skip', 'error')) p
        WHERE p."email" = ANY(${emails}::text[]) OR p."document" = ANY(${documents}::text[]) OR p."phone" = ANY(${phones}::text[])
        ORDER BY p."id"::bigint`,
    );
    for (const datum of given) {
      const { field, value } = datum;
      const having = (test: (person: (typeof people)[number]) => boolean) => people.filter(test);
      const byDocument = field === 'phone' || !digitsOf(value) ? [] : having((person) => person.document === digitsOf(value));
      const byPhone = field === 'document' || !phoneDigits(value) ? [] : having((person) => person.phone === phoneDigits(value));
      const ids = isEmail(datum) ? having((person) => person.email === value.toLowerCase()) : byDocument.length > 0 ? byDocument : byPhone;
      if (ids.length > 0) out.set(datumKey(field, value), ids);
    }
    return out;
  }

  private resolveCustomer(
    row: ImportStagingRow,
    customers: FoundCustomers,
  ): { id: number | null; issues: ImportRowIssue[] } {
    const given = this.identifiersOf(row);
    if (given.length === 0) {
      return { id: null, issues: [issue('document', 'required', 'Indica el documento, el correo o el teléfono del cliente')] };
    }
    const found = given.filter((i) => customers.has(datumKey(i.field, i.value)));
    if (found.length === 0) {
      return { id: null, issues: [issue(given[0].field, 'not_found', CRM_SEGMENT_MEMBER_TEXTS.notCustomer)] };
    }
    // Customers every datum of the row agrees on.
    const [id, another] = this.common(found, customers);
    if (id === undefined) {
      return {
        id: null,
        issues: [issue(found[0].field, 'match_conflict', CRM_SEGMENT_MEMBER_TEXTS.conflict)],
      };
    }
    if (another !== undefined) {
      return {
        id: null,
        issues: [
          issue(
            found[0].field,
            'ambiguous',
            `Varios clientes de la tienda tienen ${FIELD_LABELS[found[0].field]} de la fila; usa otro dato del cliente o agrégalo desde el segmento`,
          ),
        ],
      };
    }
    // Matched by one datum while another is not on file: say it, because it
    // may be somebody else who shares, for example, the phone.
    const missing = given.filter((i) => !customers.has(datumKey(i.field, i.value)));
    return {
      id,
      issues: missing.map((i) =>
        issue(
          i.field,
          'partial_match',
          `Se encontró al cliente por ${FIELD_LABELS[found[0].field]}, pero ${FIELD_LABELS[i.field]} de la fila no está en su ficha; revisa que sea la misma persona`,
          'warning',
        ),
      ),
    };
  }

  /** What every datum of the row agrees on. */
  private common<T>(data: readonly { field: IdentifierField; value: string }[], found: ReadonlyMap<string, readonly T[]>): readonly T[] {
    const lists = data.flatMap((i) => [found.get(datumKey(i.field, i.value)) ?? []]);
    return lists.length === 0 ? [] : lists.reduce((all, ids) => all.filter((candidate) => ids.includes(candidate)));
  }

  /**
   * The rows with a datum nobody in the store has and that a customers table
   * of the import brings: that person is who the row means, also when another
   * datum (a phone at home) is of a customer of the store. When the rest of
   * the row is not of that person, nobody is chosen in silence.
   */
  private async withNewCustomers(
    resolutions: Map<number, Resolution>,
    rows: readonly ImportStagingRow[],
    scope: ImportValidateScope,
    storeId: number,
  ): Promise<void> {
    const lost = rows.filter((row) => {
      const resolution = resolutions.get(row.id);
      return resolution && (resolution.ok ? resolution.warnings : resolution.issues).some((i) => ['not_found', 'partial_match', 'ambiguous'].includes(i.code));
    });
    const found = await this.findInImport(String(scope.table_id ?? ''), storeId, lost);
    if (found.size === 0) return;
    const segments = await this.segmentsOf(this.prisma.withoutScope(), storeId);
    const here = await this.findCustomers(this.prisma.withoutScope(), storeId, lost);
    for (const row of lost) {
      const given = this.identifiersOf(row);
      // Only a datum the store does not have says it is somebody new.
      const news = given.filter((i) => found.has(datumKey(i.field, i.value)) && !here.has(datumKey(i.field, i.value)));
      const [person, another] = this.common(news, found);
      if (person === undefined || another !== undefined) continue;
      const segment = this.resolveSegment(row, segments, chosenSegmentOf(scope.decisions));
      // Every other datum the store knows has to be of that person too: in its own row, or as the customer it changes.
      const conflict = given.find((i) => {
        const owners = here.get(datumKey(i.field, i.value));
        if (!owners || (person.existing_id !== null && owners.includes(person.existing_id))) return false;
        return !(found.get(datumKey(i.field, i.value)) ?? []).some((other) => other.id === person.id);
      });
      if (conflict) {
        resolutions.set(row.id, { ok: false, issues: [issue(conflict.field, 'match_conflict', CRM_SEGMENT_MEMBER_TEXTS.conflict), ...segment.issues] });
        continue;
      }
      // The customer of the store the import changes: the row already found them.
      if (person.existing_id !== null && resolutions.get(row.id)?.ok) continue;
      resolutions.set(
        row.id,
        segment.ref
          ? {
              ok: false,
              issues: [],
              new_customer: {
                row_id: person.id,
                segment: segment.ref,
                warnings: [...segment.issues, issue(news[0].field, CUSTOMER_IN_IMPORT, CRM_SEGMENT_MEMBER_TEXTS.inImport, 'warning')],
              },
            }
          : { ok: false, issues: segment.issues },
      );
    }
  }

  private resolveSegment(
    row: ImportStagingRow,
    segments: readonly SegmentRef[],
    chosen: string | null,
  ): { ref: SegmentRef | null; issues: ImportRowIssue[] } {
    const name = cellText(row.data.segment);
    if (name) {
      const exact = segments.filter((s) => s.name === name);
      const found = exact.length > 0 ? exact : segments.filter((s) => looseKey(s.name) === looseKey(name));
      if (found.length === 1) return { ref: found[0], issues: [] };
      return {
        ref: null,
        issues: [
          found.length === 0
            ? issue('segment', 'segment_not_found', `No hay un segmento «${name}» en la tienda; créalo en Segmentos o corrige el nombre`)
            : issue('segment', 'ambiguous', `Hay varios segmentos parecidos a «${name}»; escribe el nombre tal como está en Segmentos`),
        ],
      };
    }
    if (chosen !== null) {
      const ref = segments.find((s) => String(s.id) === chosen) ?? null;
      return {
        ref,
        issues: ref ? [] : [issue('segment', 'segment_not_found', 'El segmento elegido ya no está en la tienda; elige otro')],
      };
    }
    if (segments.length === 1) {
      return {
        ref: segments[0],
        issues: [issue('segment', 'only_segment', `Entrará en «${segments[0].name}», el único segmento de la tienda`, 'warning')],
      };
    }
    return {
      ref: null,
      issues: [
        segments.length === 0
          ? issue('segment', 'segment_not_found', 'La tienda no tiene segmentos; crea uno en Segmentos y vuelve a revisar')
          : issue('segment', 'decision_required', 'Elige el segmento de estas filas en la tarjeta de la tabla'),
      ],
    };
  }

  private async segmentsOf(db: unknown, storeId: number): Promise<SegmentRef[]> {
    const rows = await rowsOf<SegmentRef>(
      db,
      importScopedSql`SELECT s."id", s."name" FROM "crm_segments" s
        WHERE ${tenantSql({ store_id: storeId }, 's')} ORDER BY s."id"`,
    );
    return rows.map((s) => ({ id: Number(s.id), name: s.name }));
  }

  /**
   * Segments of the store the person chooses from, or `null` when there is
   * nothing to ask: fewer than two, or every row with a customer datum says
   * its own.
   */
  async segmentOptions(storeId: number, runId: number, table: { id: bigint }): Promise<ImportDecisionOption[] | null> {
    const db = this.prisma.withoutScope();
    const segments = await this.segmentsOf(db, storeId);
    if (segments.length < 2) return null;
    const [found] = await rowsOf<{ asks: boolean }>(
      db,
      importScopedSql`SELECT EXISTS (SELECT 1 FROM "import_staging_rows" r
        WHERE ${tenantSql({ store_id: storeId }, 'r')} AND r."run_id" = ${runId} AND r."table_id" = ${table.id}
          AND r."excluded" = false
          AND COALESCE(btrim(r."data" ->> 'segment'), '') = ''
          AND btrim(concat(r."data" ->> 'document', r."data" ->> 'email', r."data" ->> 'phone', r."data" ->> 'identifier')) <> '') AS asks`,
    );
    return found?.asks ? segments.map((s) => ({ value: String(s.id), label: s.name })) : null;
  }

  /** Members added by hand, among the given customers (`segment:customer`). */
  private async currentMembers(
    db: unknown,
    storeId: number,
    found: readonly { customer_id: number; segment: SegmentRef }[],
  ): Promise<Map<string, { created_by_user_id: number | null; at: string }>> {
    if (found.length === 0) return new Map();
    const rows = await rowsOf<{ segment_id: number; customer_id: number; created_by_user_id: number | null; at: string }>(
      db,
      importScopedSql`SELECT m."segment_id", m."customer_id", m."created_by_user_id", m."created_at"::text AS at FROM "crm_segment_members" m
        WHERE ${tenantSql({ store_id: storeId }, 'm')}
          AND m."segment_id" = ANY(${[...new Set(found.map((f) => f.segment.id))]}::int[])
          AND m."customer_id" = ANY(${[...new Set(found.map((f) => f.customer_id))]}::int[])`,
    );
    return new Map(rows.map((r) => [memberKey(Number(r.segment_id), Number(r.customer_id)), r]));
  }

  // ── Validation ─────────────────────────────────────────────────────────────

  async validateRows(stagingRows: ImportStagingRow[], scope: ImportValidateScope): Promise<ImportRowValidation[]> {
    const storeId = this.requestStoreId();
    const subset = stagingRows.filter((row) => row.status !== 'excluded');
    if (subset.length === 0) return [];
    const db = this.prisma.withoutScope();
    const resolutions = await this.resolveRows(
      db,
      storeId,
      subset.filter((row) => row.action !== 'skip'),
      scope.decisions,
    );
    await this.withNewCustomers(resolutions, subset, scope, storeId);
    const current = await this.currentMembers(db, storeId, [...resolutions.values()].flatMap((r) => (r.ok ? [r] : [])));
    // A customer repeated in another page of the table also enters once.
    const seen = (scope.pass?.get(SEEN_PASS_KEY) as Map<string, string> | undefined) ?? new Map<string, string>();
    scope.pass?.set(SEEN_PASS_KEY, seen);

    return subset.map((row): ImportRowValidation => {
      const resolution = resolutions.get(row.id);
      if (!resolution) {
        return { row_id: row.id, status: 'valid', action: 'skip', existing_id: row.existing_id ?? null, issues: [] };
      }
      const loadable = resolution.ok ? resolution : resolution.new_customer;
      if (!loadable) {
        return { row_id: row.id, status: 'error', action: 'error', existing_id: null, issues: resolution.ok ? [] : resolution.issues };
      }
      const key = resolution.ok ? memberKey(loadable.segment.id, resolution.customer_id) : `${loadable.segment.id}:new:${resolution.new_customer?.row_id}`;
      // Found by one datum while another is of nobody: it may be somebody else.
      const partial = loadable.warnings.filter((i) => i.code === 'partial_match');
      const first = seen.get(key);
      if (first) {
        return {
          row_id: row.id,
          status: 'warning',
          action: 'skip',
          existing_id: null,
          issues: [
            issue(undefined, 'duplicate_in_file', `El cliente se repite en otra fila del archivo (${first}); entra una sola vez`, 'warning'),
            ...partial,
          ],
        };
      }
      seen.set(key, row.row_ref);
      if (resolution.ok && current.has(key)) {
        return {
          row_id: row.id,
          status: 'warning',
          action: 'skip',
          existing_id: resolution.customer_id,
          issues: [issue(undefined, 'already_member', CRM_SEGMENT_MEMBER_TEXTS.alreadyMember, 'warning'), ...partial],
        };
      }
      return {
        row_id: row.id,
        status: loadable.warnings.length > 0 ? 'warning' : 'valid',
        action: 'create',
        existing_id: null,
        issues: loadable.warnings,
      };
    });
  }

  /** Store of the request context (API or the worker's `runIsolated`). */
  private requestStoreId(): number {
    const storeId = contextStoreId();
    if (storeId === null) {
      throw new Error('segment members import target needs a store in the request context');
    }
    return storeId;
  }

  // ── Load ───────────────────────────────────────────────────────────────────

  /**
   * Customers, segments and memberships are read again: only a customer that
   * was not in the segment is `created`. `addMany` commits on its own
   * connection, one call per segment.
   */
  async applyPage(stagingRows: ImportStagingRow[], ctx: ApplyCtx): Promise<ImportApplyRowResult[]> {
    const { tx, snapshot } = ctx;
    // The writer reads the store and the author from the request context.
    const storeId = this.requestStoreId();
    if (storeId !== snapshot.store_id) {
      throw new Error(`segment members import: request context store ${storeId} is not the run store ${snapshot.store_id}`);
    }
    const results: ImportApplyRowResult[] = [];
    const fail = (row: ImportStagingRow, found: ImportRowIssue | undefined): void => {
      results.push({
        row_id: BigInt(row.id),
        status: 'error',
        error: {
          code: found?.code ?? 'invalid_row',
          message: found?.message ?? 'La fila tiene errores; corrígela en Revisar',
          ...(found?.field ? { field: found.field } : {}),
        },
      });
    };
    const skip = (row: ImportStagingRow): void => {
      results.push({ row_id: BigInt(row.id), status: 'skipped' });
    };

    const candidates: ImportStagingRow[] = [];
    for (const row of stagingRows) {
      if (row.action === 'skip' || row.status === 'excluded') skip(row);
      else if (row.action === 'error' || row.status === 'error') fail(row, (row.issues ?? []).find((i) => i.severity === 'error'));
      else candidates.push(row);
    }
    const decisions = (ctx as Partial<ImportApplyPageCtx>).options?.decisions;
    const resolutions = await this.resolveRows(tx, storeId, candidates, decisions, true);
    const current = await this.currentMembers(tx, storeId, [...resolutions.values()].flatMap((r) => (r.ok ? [r] : [])));

    const bySegment = new Map<number, { segment: SegmentRef; rows: Map<number, ImportStagingRow> }>();
    for (const row of candidates) {
      const resolution = resolutions.get(row.id) as Resolution;
      if (!resolution.ok) {
        fail(row, resolution.issues.find((i) => i.severity === 'error'));
        continue;
      }
      const { segment, customer_id } = resolution;
      const group = bySegment.get(segment.id) ?? { segment, rows: new Map<number, ImportStagingRow>() };
      if (current.has(memberKey(segment.id, customer_id)) || group.rows.has(customer_id)) {
        skip(row);
        continue;
      }
      group.rows.set(customer_id, row);
      bySegment.set(segment.id, group);
    }

    for (const { segment, rows } of bySegment.values()) {
      const customerIds = [...rows.keys()];
      let written: Awaited<ReturnType<CrmSegmentMembersService['addMany']>>;
      try {
        written = await this.members.addMany(segment.id, customerIds);
      } catch (error) {
        // Its business errors come before it writes (the segment was deleted).
        if (!(error instanceof HttpException)) throw error;
        for (const row of rows.values()) {
          fail(row, issue('segment', 'segment_not_found', `El segmento «${segment.name}» ya no está en la tienda`));
        }
        continue;
      }
      const gone = new Set(written.not_found);
      const expected = customerIds.filter((id) => !gone.has(id));
      // Somebody added some of them at the same time: those are not of the run.
      const after =
        written.added === expected.length
          ? null
          : await this.currentMembers(tx, storeId, expected.map((customer_id) => ({ customer_id, segment })));
      const authored = after ? expected.filter((id) => after.get(memberKey(segment.id, id))?.created_by_user_id === snapshot.user_id) : expected;
      // More than it added: the same person was adding by hand, and nothing tells which ones.
      const proved = authored.length <= written.added;
      if (proved) await this.keepAdded(segment, authored, stagingRows[0].table_id, ctx);
      const own = new Set(authored);
      for (const [customerId, row] of rows) {
        if (gone.has(customerId)) {
          fail(row, issue(this.identifiersOf(row)[0]?.field, 'not_found', CRM_SEGMENT_MEMBER_TEXTS.notCustomer));
        } else if (!own.has(customerId)) {
          skip(row);
        } else if (!proved) {
          results.push({ row_id: BigInt(row.id), status: 'skipped', notices: [issue(undefined, 'member_author_unknown', CRM_SEGMENT_MEMBER_TEXTS.authorUnknown, 'warning')] });
        } else {
          results.push({
            row_id: BigInt(row.id),
            status: 'created',
            entity_id: customerId,
            effects: [collateralEffect(CRM_SEGMENT_REF_TABLE, segment.id)],
          });
        }
      }
    }
    return results;
  }

  /**
   * The members `addMany` just added, said in the mark of the page as soon as
   * they are in: a cut page leaves them without an item, and nothing in a
   * membership tells who added it from the same person adding it by hand. Best
   * effort: without it they are of nobody, and their rows say so.
   */
  private async keepAdded(segment: SegmentRef, customerIds: readonly number[], tableId: string, ctx: ApplyCtx): Promise<void> {
    try {
      const members = await this.currentMembers(ctx.tx, ctx.snapshot.store_id, customerIds.map((customer_id) => ({ customer_id, segment })));
      const added = Object.fromEntries(
        customerIds.flatMap((id) => {
          const member = members.get(memberKey(segment.id, id));
          return member?.created_by_user_id === ctx.snapshot.user_id ? [[id, { at: member.at }]] : [];
        }),
      );
      if (Object.keys(added).length > 0) {
        await keepEvidence(this.prisma.withoutScope() as unknown as ExistingRawClient, tableId, addedTo(segment.id), added, 'last', ctx);
      }
    } catch (error) {
      this.logger.warn(`segment ${segment.id}: members of the page not kept in its mark: ${(error as Error)?.message ?? String(error)}`);
    }
  }

  /**
   * Customers an interrupted page put in their segment (§13.4). A membership
   * from before the page was never of this import: its row goes on and says
   * «Ya estaba en el segmento». One made since the page started is of the
   * import only when the page said it added that very one ({@link keepAdded});
   * if that cannot be proved nobody takes it, and the row says so.
   */
  async adoptCreated({ unmatched, attempts, evidence }: InterruptedRows, ctx: ApplyCtx): Promise<AdoptedRows> {
    const out: AdoptedRows = new Map();
    const { store_id, organization_id } = ctx.snapshot;
    const decisions = (ctx as Partial<ImportApplyPageCtx>).options?.decisions;
    const resolved = await this.resolveRows(ctx.tx, store_id, unmatched, decisions, true);
    const wanted = [...resolved.values()].flatMap((r) => (r.ok ? [r] : []));
    if (wanted.length === 0) return out;
    const made = await rowsOf<{ segment_id: number; customer_id: number; at: string; recorded: boolean }>(
      ctx.tx,
      importScopedSql`SELECT r."segment_id", r."customer_id", r."created_at"::text AS at,
          EXISTS (SELECT 1 FROM "import_run_items" i
            JOIN "import_run_effects" f ON f."item_id" = i."id" AND f."ref_table" = ${CRM_SEGMENT_REF_TABLE} AND f."ref_id" = r."segment_id"
            WHERE ${tenantSql({ organization_id }, 'i')} AND i."entity" = ${this.key} AND i."entity_id" = r."customer_id"
              AND (i."applied_at" AT TIME ZONE 'UTC') >= r."created_at") AS recorded
        FROM "crm_segment_members" r
        WHERE ${tenantSql({ store_id }, 'r')} AND ${createdDuring(attempts)}
          AND r."segment_id" = ANY(${[...new Set(wanted.map((r) => r.segment.id))]}::int[])
          AND r."customer_id" = ANY(${[...new Set(wanted.map((r) => r.customer_id))]}::int[])`,
    );
    const byKey = new Map(made.map((m) => [memberKey(Number(m.segment_id), Number(m.customer_id)), m]));
    for (const row of unmatched) {
      const resolution = resolved.get(row.id);
      if (!resolution?.ok) continue;
      const key = memberKey(resolution.segment.id, resolution.customer_id);
      const membership = byKey.get(key);
      // Of another import, or repeated in the page: the row finds them in.
      if (!membership || membership.recorded) continue;
      byKey.delete(key);
      out.set(
        row.id,
        evidence?.[addedTo(resolution.segment.id)]?.[resolution.customer_id]?.at === membership.at
          ? {
              row_id: BigInt(row.id),
              status: 'created',
              entity_id: resolution.customer_id,
              effects: [collateralEffect(CRM_SEGMENT_REF_TABLE, resolution.segment.id)],
            }
          : null,
      );
    }
    return out;
  }

  /** Nothing is updated: there is no `before`. */
  async snapshotBefore(): Promise<Record<number, object>> {
    return {};
  }

  /** No column of the customer changes: the effects say which segments it entered. */
  async captureAfter(): Promise<Record<number, object>> {
    return {};
  }

  // ── Undo (§9.3, §9.4) ──────────────────────────────────────────────────────

  /** §9.5: the member of a segment is a customer, that this import may have created too. */
  revertReferences(items: ImportRunItem[], ctx: Pick<RevertCtx, 'tx'>): Promise<RevertItemReference[]> {
    return declareReferences(
      items,
      this.key,
      ['customers'],
      ctx,
      (ids, store) => importScopedSql`
        SELECT su."user_id"::int AS id, 'customers' AS entity, su."user_id"::int AS entity_id
        FROM "store_users" su WHERE su."user_id" = ANY(${ids}::int[]) AND ${tenantSql(store, 'su')}`,
    );
  }

  /**
   * Nothing a person does with a member blocks its undo. A membership somebody
   * already removed is `already_reverted`. Read only, inside `ctx.tx`.
   */
  async laterActivity(items: ImportRunItem[], ctx: RevertCtx): Promise<LaterActivity[]> {
    return (await this.assess(items, ctx)).blocks;
  }

  private async assess(items: ImportRunItem[], ctx: RevertCtx): Promise<UndoAssessment> {
    const live = new Map<number, number[]>();
    const unreadable = new Set<number>();
    const notFound = (item: ImportRunItem): LaterActivity => ({ item_id: item.id, reason: 'not_found' });
    const probe = await PosteriorActivityProbe.open(items, ctx);
    if (!probe) return { probe, blocks: items.map(notFound), live, unreadable };

    const isOwn = (item: ImportRunItem): boolean =>
      item.entity === this.key && item.action === 'created' && item.entity_id !== null;
    const known = probe.probed(items).filter(isOwn);
    const refs = await loadCollateralRefs(ctx.tx, {
      run_id: probe.run.run_id,
      store_id: probe.run.store_id,
      entity: this.key,
      ref_tables: [CRM_SEGMENT_REF_TABLE],
      item_ids: known.map((item) => item.id),
    });
    const removedAt = await this.memberships(probe.run, known, refs.map((ref) => ref.ref_id), ctx);
    const gone: LaterActivity[] = [];
    for (const item of known) {
      const segmentIds = [...new Set(refs.filter((ref) => ref.item_id === item.id).map((ref) => ref.ref_id))];
      if (segmentIds.length === 0) {
        unreadable.add(item.id);
        continue;
      }
      const appliedAt = Date.parse(item.applied_at);
      const mine = segmentIds.filter((segmentId) => {
        const key = memberKey(segmentId, item.entity_id as number);
        return removedAt.has(key) && !((removedAt.get(key) ?? 0) > appliedAt);
      });
      if (mine.length > 0) live.set(item.id, mine);
      else gone.push({ item_id: item.id, reason: 'already_reverted', ref: { ref_table: CRM_SEGMENT_REF_TABLE, ref_id: segmentIds[0] } });
    }
    const blocks = mergeLaterActivity(
      probe.outOfRun(items),
      items.filter((item) => !isOwn(item)).map(notFound),
      probe.windowExpired(items),
      gone,
    );
    return { probe, blocks, live, unreadable };
  }

  /**
   * Memberships that exist today, with the last time somebody removed that
   * customer from that segment (epoch ms, `null` = never): removed after the
   * load and there again means a person added it.
   */
  private async memberships(
    run: PosteriorProbeRun,
    items: readonly ImportRunItem[],
    segmentIds: readonly number[],
    ctx: RevertCtx,
  ): Promise<Map<string, number | null>> {
    if (items.length === 0 || segmentIds.length === 0) return new Map();
    const rows = await rowsOf<{ segment_id: number; customer_id: number; removed_at: number | null }>(
      ctx.tx,
      importScopedSql`SELECT m."segment_id", m."customer_id", (
          SELECT (EXTRACT(EPOCH FROM MAX(e."created_at") AT TIME ZONE 'UTC') * 1000)::float8
          FROM "crm_segment_member_events" e
          WHERE e."store_id" = m."store_id" AND e."segment_id" = m."segment_id"
            AND e."customer_id" = m."customer_id" AND e."action" = 'removed'
        ) AS removed_at
        FROM "crm_segment_members" m
        WHERE ${tenantSql({ store_id: run.store_id }, 'm')}
          AND m."segment_id" = ANY(${[...new Set(segmentIds)]}::int[])
          AND m."customer_id" = ANY(${items.map((item) => item.entity_id as number)}::int[])`,
    );
    return new Map(
      rows.map((r) => [memberKey(Number(r.segment_id), Number(r.customer_id)), r.removed_at === null ? null : Number(r.removed_at)]),
    );
  }

  /**
   * Removes, with one `removeMany` per segment, what the run added and is
   * still there. The writer commits on its own connection: if `ctx.tx` rolls
   * back afterwards, the retry finds the membership gone (`already_reverted`).
   */
  async revert(items: ImportRunItem[], _effects: ImportRunEffect[], ctx: RevertCtx): Promise<RevertOutcome[]> {
    const { probe, blocks, live, unreadable } = await this.assess(items, ctx);
    const blocked = new Map(blocks.map((b) => [b.item_id, b]));
    const settled = (item: ImportRunItem) => item.revert_status === 'reverted' || item.revert_status === 'not_applicable';
    const failed = (item: ImportRunItem): RevertOutcome => ({ item_id: item.id, status: 'failed', message_key: 'imports.revert.failed' });

    const bySegment = new Map<number, Set<number>>();
    for (const item of items) {
      if (settled(item) || blocked.has(item.id)) continue;
      for (const segmentId of live.get(item.id) ?? []) {
        bySegment.set(segmentId, (bySegment.get(segmentId) ?? new Set()).add(item.entity_id as number));
      }
    }
    const wrote =
      !probe || bySegment.size === 0
        ? true
        : await this.asRunStore(probe.run, ctx, async () => {
            for (const [segmentId, customerIds] of [...bySegment].sort(([a], [b]) => a - b)) {
              await this.members.removeMany(segmentId, [...customerIds]);
            }
          });

    return items.map((item): RevertOutcome => {
      if (settled(item)) {
        return {
          item_id: item.id,
          status: item.revert_status as 'reverted' | 'not_applicable',
          ...(item.revert_status === 'reverted' ? { reason: 'already_reverted' as const } : {}),
        };
      }
      const block = blocked.get(item.id);
      if (block || !probe) return this.blockedOutcome(item, block?.reason ?? 'not_found', block?.ref);
      if (!wrote || unreadable.has(item.id)) return failed(item);
      return { item_id: item.id, status: 'reverted', message_key: CRM_SEGMENT_MEMBER_REVERT_MESSAGE_KEYS.removed };
    });
  }

  /**
   * The writer reads the store and the author from the request context. A job
   * without one runs as the person who asked for the undo; a context of
   * another store writes nothing (`false`).
   */
  private async asRunStore(run: PosteriorProbeRun, ctx: RevertCtx, write: () => Promise<void>): Promise<boolean> {
    const context = RequestContextService.asyncLocalStorage.getStore();
    if (context?.store_id && context.store_id !== run.store_id) {
      this.logger.warn(`undo of segment members, run ${run.public_id}: context store ${context.store_id} is not the run store; left untouched`);
      return false;
    }
    if (context?.store_id && context.user_id) {
      await write();
      return true;
    }
    const [revert] = await rowsOf<{ user_id: number | null }>(
      ctx.tx,
      importScopedSql`SELECT v."user_id" FROM "import_reverts" v
        WHERE v."public_id"::text = ${ctx.revert_public_id} AND v."run_id" = ${run.run_id}
          AND ${tenantSql({ store_id: run.store_id }, 'v')}`,
    );
    if (!revert?.user_id) {
      this.logger.warn(`undo of segment members, run ${run.public_id}: no author; left untouched`);
      return false;
    }
    await RequestContextService.runIsolated(
      {
        store_id: run.store_id,
        organization_id: run.organization_id,
        user_id: Number(revert.user_id),
        is_super_admin: false,
        is_owner: false,
      } as RequestContext,
      write,
    );
    return true;
  }

  private blockedOutcome(
    item: ImportRunItem,
    reason: RevertBlockReason,
    ref?: { ref_table: string; ref_id: number },
  ): RevertOutcome {
    if (reason === 'not_found') {
      return { item_id: item.id, status: 'not_applicable', reason, message_key: 'imports.revert.blocked.not_found' };
    }
    if (reason === 'already_reverted') {
      return { item_id: item.id, status: 'reverted', reason, ...(ref ? { ref } : {}) };
    }
    return { item_id: item.id, status: 'blocked', reason, message_key: `imports.revert.blocked.${reason}`, ...(ref ? { ref } : {}) };
  }
}
