import { HttpException, Logger } from '@nestjs/common';
import {
  RequestContextService,
  type RequestContext,
} from '../../../../../common/context/request-context.service';
import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import type { CrmSegmentMembersService, MatchIdentifiersResult } from '../../../customers/crm/segments/crm-segment-members.service';
import type { ImportApplyPageCtx } from '../../apply/import-apply.types';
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
import { cellText } from '../../normalize/value-parsers';
import {
  PosteriorActivityProbe,
  mergeLaterActivity,
  type PosteriorProbeRun,
} from '../../revert/posterior-activity.probe';
import { collateralEffect, contextStoreId, loadCollateralRefs } from '../import-adapter.helpers';

/**
 * Segment members target of the universal importer (odd/tasks/importador-
 * universal.md §2.3 row M12, §5.3.3 row «Segmentos CRM»; unit u3-20).
 *
 * - A row = one customer of the store (document, email or phone, in its own
 *   column or in a generic «Identificador») plus the segment. It never
 *   creates customers: «No es cliente de esta tienda» is a row error.
 * - Same matching and same writer as the segment screen (C1, D4):
 *   `CrmSegmentMembersService.matchIdentifiers` and `addMany`. They run on
 *   their own connection (`undo: 'best_effort'`).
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
  | { ok: false; issues: ImportRowIssue[] };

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

export class CrmSegmentMembersImportTarget implements ImportTargetHandler {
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
  ): Promise<Map<number, Resolution>> {
    const out = new Map<number, Resolution>();
    if (rows.length === 0) return out;
    const segments = await this.segmentsOf(db, storeId);
    const found = await this.members.matchIdentifiers(
      rows.flatMap((row) => this.identifiersOf(row).map((i) => i.value)),
    );
    const chosen = chosenSegmentOf(decisions);
    for (const row of rows) {
      const customer = this.resolveCustomer(row, found);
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

  private resolveCustomer(
    row: ImportStagingRow,
    { matched, shared }: MatchIdentifiersResult,
  ): { id: number | null; issues: ImportRowIssue[] } {
    const given = this.identifiersOf(row);
    if (given.length === 0) {
      return { id: null, issues: [issue('document', 'required', 'Indica el documento, el correo o el teléfono del cliente')] };
    }
    const found = given.filter((i) => matched.has(i.value));
    if (found.length === 0) {
      return { id: null, issues: [issue(given[0].field, 'not_found', CRM_SEGMENT_MEMBER_TEXTS.notCustomer)] };
    }
    // Customers every datum of the row agrees on.
    const [id, another] = found
      .map((i) => shared.get(i.value) ?? [matched.get(i.value) as number])
      .reduce((all, ids) => all.filter((candidate) => ids.includes(candidate)));
    if (id === undefined) {
      return {
        id: null,
        issues: [issue(found[0].field, 'match_conflict', 'Los datos de la fila son de clientes distintos; deja solo los del cliente correcto')],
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
    const missing = given.filter((i) => !matched.has(i.value));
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
  ): Promise<Map<string, { created_by_user_id: number | null }>> {
    if (found.length === 0) return new Map();
    const rows = await rowsOf<{ segment_id: number; customer_id: number; created_by_user_id: number | null }>(
      db,
      importScopedSql`SELECT m."segment_id", m."customer_id", m."created_by_user_id" FROM "crm_segment_members" m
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
    const current = await this.currentMembers(db, storeId, [...resolutions.values()].flatMap((r) => (r.ok ? [r] : [])));
    // A customer repeated in another page of the table also enters once.
    const seen = (scope.pass?.get(SEEN_PASS_KEY) as Map<string, string> | undefined) ?? new Map<string, string>();
    scope.pass?.set(SEEN_PASS_KEY, seen);

    return subset.map((row): ImportRowValidation => {
      const resolution = resolutions.get(row.id);
      if (!resolution) {
        return { row_id: row.id, status: 'valid', action: 'skip', existing_id: row.existing_id ?? null, issues: [] };
      }
      if (!resolution.ok) {
        return { row_id: row.id, status: 'error', action: 'error', existing_id: null, issues: resolution.issues };
      }
      const key = memberKey(resolution.segment.id, resolution.customer_id);
      const first = seen.get(key);
      if (first) {
        return {
          row_id: row.id,
          status: 'warning',
          action: 'skip',
          existing_id: null,
          issues: [issue(undefined, 'duplicate_in_file', `El cliente se repite en otra fila del archivo (${first}); entra una sola vez`, 'warning')],
        };
      }
      seen.set(key, row.row_ref);
      if (current.has(key)) {
        return {
          row_id: row.id,
          status: 'warning',
          action: 'skip',
          existing_id: resolution.customer_id,
          issues: [issue(undefined, 'already_member', CRM_SEGMENT_MEMBER_TEXTS.alreadyMember, 'warning')],
        };
      }
      return {
        row_id: row.id,
        status: resolution.warnings.length > 0 ? 'warning' : 'valid',
        action: 'create',
        existing_id: null,
        issues: resolution.warnings,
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
  async applyPage(stagingRows: ImportStagingRow[], ctx: ApplyCtx): Promise<ApplyRowResult[]> {
    const { tx, snapshot } = ctx;
    // The writer reads the store and the author from the request context.
    const storeId = this.requestStoreId();
    if (storeId !== snapshot.store_id) {
      throw new Error(`segment members import: request context store ${storeId} is not the run store ${snapshot.store_id}`);
    }
    const results: ApplyRowResult[] = [];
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
    const resolutions = await this.resolveRows(tx, storeId, candidates, decisions);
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
      for (const [customerId, row] of rows) {
        if (gone.has(customerId)) {
          fail(row, issue(this.identifiersOf(row)[0]?.field, 'not_found', CRM_SEGMENT_MEMBER_TEXTS.notCustomer));
        } else if (after && after.get(memberKey(segment.id, customerId))?.created_by_user_id !== snapshot.user_id) {
          skip(row);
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

  /** Nothing is updated: there is no `before`. */
  async snapshotBefore(): Promise<Record<number, object>> {
    return {};
  }

  /** No column of the customer changes: the effects say which segments it entered. */
  async captureAfter(): Promise<Record<number, object>> {
    return {};
  }

  // ── Undo (§9.3, §9.4) ──────────────────────────────────────────────────────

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
