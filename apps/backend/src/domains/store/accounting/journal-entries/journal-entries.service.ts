import { Injectable, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { dateOnlyFilter } from '@common/utils/store-timezone.util';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { withStoreVisibility } from '../../../../common/helpers/store-visibility.helper';
import { resolveStoreVisibilityContext } from '../../../../common/helpers/store-visibility-context';
import { CreateJournalEntryDto } from './dto/create-journal-entry.dto';
import { UpdateJournalEntryDto } from './dto/update-journal-entry.dto';
import {
  QueryEntriesBySourceDto,
  QueryJournalEntryDto,
  QuerySourceDocumentsDto,
  QueryThirdPartiesDto,
} from './dto/query-journal-entry.dto';
import {
  DocumentRef,
  DocumentScope,
  RawQueryClient,
  SourceDocumentResolverService,
} from '../source-documents/source-document-resolver.service';
import {
  MANUAL_ENTRY_MARKS,
  MANUAL_SOURCE_TYPE,
  SOURCE_DOCUMENT_TYPES,
  SourceDocumentType,
  getSourceTypeEntry,
  storedEntryType,
} from '../source-documents/source-document-registry';
import {
  findLockedYear,
  yearsOfRange,
} from '../fiscal-periods/fiscal-period-lifecycle.service';
import { entryLineStoreId } from '../shared/entry-line-store';
import {
  hidePayrollPeople,
  hidesPayrollPeople,
  nonPayrollEntryWhere,
} from '../shared/payroll-privacy';
import { searchThirdParties, thirdPartyExactLineWhere } from '../third-parties/third-party-search';
import { lineStoreOf, storeLineWhere } from '../reports/accounting-reports.service';
import { recordTriggerEvent } from '../../workflows/engine/workflow-trigger.outbox';
import { lockEntryNumbering } from '../../imports/accounting/import-entry-reversal.adapter';
import { IMPORT_OPENING_LEGACY_MIN_ACCOUNTS } from '../../imports/contracts/import-decisions';

const ENTRY_INCLUDE = {
  accounting_entry_lines: {
    include: {
      account: {
        select: {
          id: true,
          code: true,
          name: true,
          account_type: true,
          nature: true,
        },
      },
      // FV6 fix1: centro de costo de la línea, por código y nombre (DT-68).
      cost_center: { select: { code: true, name: true } },
    },
    orderBy: { id: 'asc' as const },
  },
  fiscal_period: {
    select: {
      id: true,
      name: true,
      start_date: true,
      end_date: true,
      status: true,
    },
  },
  created_by_user: {
    select: { id: true, first_name: true, last_name: true },
  },
  posted_by_user: {
    select: { id: true, first_name: true, last_name: true },
  },
  store: {
    select: { id: true, name: true },
  },
};

/**
 * FT1 · RT1.4/RT2.1: filtros de origen compartidos por tienda y organización.
 * Devuelve condiciones para combinar con AND (nunca pisa el OR de `search`).
 */
export function sourceFilterConditions(
  resolver: SourceDocumentResolverService,
  query: Pick<QueryJournalEntryDto, 'source_status' | 'source_document_type'>,
): Prisma.accounting_entriesWhereInput[] {
  const conditions: Prisma.accounting_entriesWhereInput[] = [];
  if (query.source_status === 'without_source') {
    conditions.push(resolver.withoutSourceWhere());
  } else if (query.source_status === 'manual') {
    conditions.push(resolver.manualWhere());
  }
  if (query.source_document_type) {
    conditions.push(resolver.documentTypeWhere(query.source_document_type as SourceDocumentType));
  }
  return conditions;
}

/**
 * FT2 · RT2.1: todos los filtros de la lista de asientos que comparten tienda y
 * organización (origen, número de documento, cuenta con subcuentas, tercero,
 * fechas y montos). Condiciones para combinar con AND.
 *
 * Cuenta, tercero y `line_scope` (la tienda de la línea, en organización) se
 * cruzan en UNA misma línea del asiento, igual que el libro auxiliar.
 */
export async function entryFilterConditions(
  resolver: SourceDocumentResolverService,
  db: RawQueryClient,
  scope: DocumentScope,
  query: Omit<QueryJournalEntryDto, 'store_id'>,
  line_scope?: Prisma.accounting_entry_linesWhereInput,
): Promise<Prisma.accounting_entriesWhereInput[]> {
  const conditions = sourceFilterConditions(resolver, query);
  const type_condition = query.entry_type ? resolver.entryTypeWhere(query.entry_type) : null;
  if (type_condition) conditions.push(type_condition);
  const number = query.source_document_number?.trim();
  if (number) {
    conditions.push(
      await resolver.documentNumberWhere(
        db,
        scope,
        number,
        (query.source_document_type as SourceDocumentType | undefined) ?? null,
      ),
    );
  }
  const line_conditions: Prisma.accounting_entry_linesWhereInput[] = [];
  const account_code = query.account_code?.trim();
  if (account_code) {
    line_conditions.push({ account: { code: { startsWith: account_code } } });
  }
  // El valor viene del buscador (NIT sin puntos ni DV, o el nombre exacto):
  // se compara exacto, aceptando el NIT guardado con puntos o con DV.
  const third_party = query.third_party?.trim();
  if (third_party) line_conditions.push(thirdPartyExactLineWhere(third_party));
  // FV6 fix1 (P-FV6.2 = A): centro de costo por su código, en la misma línea.
  const cost_center = query.cost_center?.trim().toUpperCase();
  if (cost_center) line_conditions.push({ cost_center: { code: cost_center } });
  if (line_scope) line_conditions.push(line_scope);
  if (line_conditions.length > 0) {
    conditions.push({
      accounting_entry_lines: {
        some: line_conditions.length === 1 ? line_conditions[0] : { AND: line_conditions },
      },
    });
  }
  const entry_date = dateOnlyFilter(query.date_from, query.date_to);
  if (entry_date) conditions.push({ entry_date });
  if (query.amount_min != null || query.amount_max != null) {
    conditions.push({
      total_debit: {
        ...(query.amount_min != null && { gte: query.amount_min }),
        ...(query.amount_max != null && { lte: query.amount_max }),
      },
    });
  }
  return conditions;
}

/** FV8 · TV8: one line of an imported entry (already resolved to its account). */
export interface ImportedJournalLine {
  account_id: number;
  description?: string | null;
  debit_amount: number;
  credit_amount: number;
  third_party_document_type?: string | null;
  third_party_tax_id?: string | null;
  third_party_dv?: string | null;
  third_party_name?: string | null;
  /** Customer or supplier of the store the line belongs to, when it is known. */
  third_party_id?: number | null;
  third_party_type?: 'customer' | 'supplier' | null;
}

/** FV8 · TV8: one imported entry, as reviewed in the import preview. */
export interface ImportedJournalEntry {
  /** Entry number in the file («A-001», «SALDOS-INICIALES»). */
  reference: string;
  fiscal_period_id: number;
  /** AAAA-MM-DD. */
  entry_date: string;
  description?: string | null;
  lines: ImportedJournalLine[];
}

export interface ImportedJournalEntryResult {
  reference: string;
  /** Id of the created entry. */
  entry_id: number;
  entry_number: string;
  entry_date: string;
  total_debit: number;
  total_credit: number;
  line_count: number;
}

/**
 * What the universal importer asks of the single entry writer (§6.1, D4).
 * Without options `importEntries` behaves as it always did.
 */
export interface ImportEntriesOptions {
  /** Every read and write goes through this transaction. */
  tx?: Prisma.TransactionClient;
  /** Same effect as `post()`, in the same transaction. Default: draft. */
  post?: boolean;
  /** Default `manual`. */
  entry_type?: 'manual' | 'adjustment';
  /** Must be registered in `SOURCE_TYPE_CATALOG`. */
  source_type?: string;
  /** One for every entry, or one per entry in the order of the input. */
  source_id?: number | readonly number[];
  /** One live opening balance per accounting entity (§6.3), checked under lock. */
  enforce_opening_uniqueness?: boolean;
  /**
   * Older manual entries that look like an opening balance and the person
   * accepted to keep («Cargar igual»). An `import_opening` is never accepted.
   */
  accepted_opening_entry_ids?: readonly number[];
  /**
   * `IMP-<run_public_id>-`: numbers without reading the maximum. The caller
   * MUST finish with `renumberProvisionalEntries` in the same transaction;
   * the `journal_entry.posted` event waits for it, to carry the final number.
   */
  provisional_number_prefix?: string;
}

/** `Decimal(12, 2)` of `total_debit` / `total_credit` (Q26). */
export const ENTRY_TOTAL_MAX = new Prisma.Decimal('9999999999.99');
export const ENTRY_TOTAL_MAX_MESSAGE =
  'El balance supera el máximo de un asiento (9.999.999.999,99)';

/** `accounting_entries.source_id` is a Postgres `Int`. */
const SOURCE_ID_MAX = 2_147_483_647;
const LINES_PER_INSERT = 1_000;

type NewEntryLine = Omit<
  Prisma.accounting_entry_linesCreateManyInput,
  'debit_amount' | 'credit_amount'
> & { debit_amount: Prisma.Decimal; credit_amount: Prisma.Decimal };

/** Every column {@link insertLinesAtOnce} writes from a line; the entry is the same one of all of them. */
const LINE_FIELDS: ReadonlySet<string> = new Set<keyof NewEntryLine | 'entry_id'>([
  'entry_id',
  'account_id',
  'description',
  'debit_amount',
  'credit_amount',
  'third_party_id',
  'third_party_type',
  'third_party_name',
  'third_party_tax_id',
  'third_party_dv',
  'third_party_document_type',
  'store_id',
]);

/**
 * Lines of a big entry of an import, in one statement and in their order. They
 * are the ones `createMany` writes, column by column (a spec compares both):
 * the whole table is one transaction that holds the lock of the openings, and
 * building 50.000 lines block by block kept another load waiting for 9 s.
 */
export async function insertLinesAtOnce(
  tx: Prisma.TransactionClient,
  entry_id: number,
  lines: readonly NewEntryLine[],
): Promise<void> {
  // A field nobody added to the statement would be lost without a word.
  for (const line of lines) {
    const lost = Object.entries(line).find(([field, value]) => value !== null && value !== undefined && !LINE_FIELDS.has(field));
    if (lost) throw new Error(`importEntries: a line of entry #${entry_id} brings «${lost[0]}», which this insert does not write`);
  }
  const text = (field: keyof NewEntryLine) =>
    Prisma.sql`${lines.map((line) => line[field] ?? null)}::text[]`;
  const ints = (field: keyof NewEntryLine) =>
    Prisma.sql`${lines.map((line) => line[field] ?? null)}::int[]`;
  const written = await tx.$executeRaw(Prisma.sql`
    INSERT INTO accounting_entry_lines (entry_id, account_id, description, debit_amount, credit_amount,
      third_party_id, third_party_type, third_party_name, third_party_tax_id, third_party_dv, third_party_document_type,
      store_id, created_at)
    SELECT ${entry_id}::int, l.account_id, l.description, l.debit::numeric, l.credit::numeric,
      l.party_id, l.party_type, l.party_name, l.tax_id, l.dv, l.document_type, l.store_id, (now() AT TIME ZONE 'UTC')
    FROM unnest(${ints('account_id')}, ${text('description')},
        ${lines.map((line) => line.debit_amount.toFixed())}::text[], ${lines.map((line) => line.credit_amount.toFixed())}::text[],
        ${ints('third_party_id')}, ${text('third_party_type')}, ${text('third_party_name')}, ${text('third_party_tax_id')},
        ${text('third_party_dv')}, ${text('third_party_document_type')}, ${ints('store_id')})
      WITH ORDINALITY AS l(account_id, description, debit, credit, party_id, party_type, party_name, tax_id, dv,
        document_type, store_id, position)
    ORDER BY l.position`);
  if (written !== lines.length) {
    throw new Error(`importEntries: ${written} of ${lines.length} lines of entry #${entry_id} written`);
  }
}

/** `source_type` of the opening balance; the receivables/payables openings have their own. */
export const OPENING_SOURCE_TYPE = 'import_opening';

/** Lock that serializes the opening balances of one accounting entity (§6.1). */
export const openingLockKey = (accounting_entity_id: number): string =>
  `je-opening:${accounting_entity_id}`;

export interface ExistingOpening {
  /** `import`: loaded by the importer. `legacy`: a manual entry that looks like one. */
  kind: 'import' | 'legacy';
  entry_id: number;
  entry_number: string;
  /** AAAA-MM-DD. */
  entry_date: string;
  status: 'draft' | 'posted';
  /** Run that loaded it (`import` only). */
  source_id: number | null;
  account_count: number;
}

type RawReader = Pick<Prisma.TransactionClient, '$queryRaw'>;

/**
 * §6.3 «Saldo inicial existente»: the single predicate, for the preview and
 * again under `je-opening`, whatever the date. The old way left no mark, so a
 * legacy opening is recognized by its shape: written by hand (manual without
 * source, or an adjustment marked `manual_journal_entry`), with
 * lines in classes 1, 2 AND 3 and at least 8 accounts. One saved as «Apertura»
 * says so itself and needs no shape.
 */
export async function findExistingOpenings(
  db: RawReader,
  scope: { organization_id: number; accounting_entity_id: number },
): Promise<ExistingOpening[]> {
  const rows = await db.$queryRaw<
    {
      id: number;
      entry_number: string;
      entry_date: string;
      status: string;
      source_type: string | null;
      source_id: number | null;
      account_count: number;
    }[]
  >(Prisma.sql`
    SELECT e.id, e.entry_number, to_char(e.entry_date, 'YYYY-MM-DD') AS entry_date,
           e.status::text AS status, e.source_type, e.source_id,
           COUNT(DISTINCT l.account_id)::int AS account_count
    FROM accounting_entries e
    LEFT JOIN accounting_entry_lines l ON l.entry_id = e.id
    LEFT JOIN chart_of_accounts a ON a.id = l.account_id
    WHERE e.organization_id = ${scope.organization_id}
      AND e.accounting_entity_id = ${scope.accounting_entity_id}
      AND e.status <> 'voided'
      AND (e.source_type IN (${OPENING_SOURCE_TYPE}, ${MANUAL_ENTRY_MARKS.opening})
        OR (e.source_type IS NULL AND e.entry_type = 'manual')
        OR (e.source_type = ${MANUAL_SOURCE_TYPE} AND e.entry_type = 'adjustment'))
    GROUP BY e.id
    HAVING e.source_type IN (${OPENING_SOURCE_TYPE}, ${MANUAL_ENTRY_MARKS.opening})
      OR (COUNT(DISTINCT l.account_id) >= ${IMPORT_OPENING_LEGACY_MIN_ACCOUNTS}
        AND bool_or(a.code LIKE '1%') AND bool_or(a.code LIKE '2%') AND bool_or(a.code LIKE '3%'))
    ORDER BY e.entry_date DESC, e.id DESC`);
  return rows.map((row) => ({
    kind: row.source_type === OPENING_SOURCE_TYPE ? 'import' : 'legacy',
    entry_id: Number(row.id),
    entry_number: row.entry_number,
    entry_date: row.entry_date,
    status: row.status === 'posted' ? 'posted' : 'draft',
    source_id: row.source_id === null ? null : Number(row.source_id),
    account_count: Number(row.account_count),
  }));
}

/** An opening that stops another one: a legacy draft only deserves a notice. */
export const blocksNewOpening = (opening: ExistingOpening): boolean =>
  opening.kind === 'import' || opening.status === 'posted';

/**
 * Another writer took the same `AE-…` number: unique violation of
 * `accounting_entries_entity_number_uidx`, from the client (`P2002`) or from
 * raw SQL (`P2010`). The transaction is lost; the caller runs it again.
 */
export function isEntryNumberConflict(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { code, message, meta } = error as { code?: unknown; message?: unknown; meta?: unknown };
  if (code !== 'P2002' && code !== 'P2010') return false;
  const detail = `${String(message ?? '')} ${JSON.stringify(meta ?? null)}`;
  if (code === 'P2010' && !/23505|unique/i.test(detail)) return false;
  return detail.includes('accounting_entries_entity_number_uidx') || detail.includes('entry_number');
}

/** QUI-1112: status names in user-facing messages, never raw enum values. */
const FISCAL_PERIOD_STATUS_LABELS: Record<string, string> = {
  open: 'abierto',
  closing: 'en cierre',
  closed: 'cerrado',
  locked: 'bloqueado',
};
function fiscalPeriodStatusLabel(status: string | null | undefined): string {
  return FISCAL_PERIOD_STATUS_LABELS[String(status)] ?? String(status ?? '');
}
const JOURNAL_ENTRY_STATUS_LABELS: Record<string, string> = {
  draft: 'en borrador',
  posted: 'contabilizado',
  voided: 'anulado',
};
function journalEntryStatusLabel(status: string | null | undefined): string {
  return JOURNAL_ENTRY_STATUS_LABELS[String(status)] ?? String(status ?? '');
}

@Injectable()
export class JournalEntriesService {
  /** FT1 · RT1.1: catálogo y resolvedor del documento origen (sin dependencias). */
  private readonly source_documents = new SourceDocumentResolverService();

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly fiscalScope: FiscalScopeService,
  ) {}

  private getContext() {
    const context = RequestContextService.getContext();
    if (!context) {
      throw new Error('No request context found');
    }
    return context;
  }

  async findAll(query: QueryJournalEntryDto) {
    const {
      page = 1,
      limit = 10,
      search,
      sort_by = 'created_at',
      sort_order = 'desc',
      fiscal_period_id,
      entry_type,
      status,
    } = query;

    const skip = (page - 1) * limit;

    const context = this.getContext();
    const filter_conditions = await entryFilterConditions(
      this.source_documents,
      this.raw(),
      this.documentScope(context),
      query,
    );
    const base_where: Prisma.accounting_entriesWhereInput = {
      ...(filter_conditions.length > 0 && { AND: filter_conditions }),
      ...(search && {
        OR: [
          { entry_number: { contains: search, mode: 'insensitive' as const } },
          {
            description: { contains: search, mode: 'insensitive' as const },
            // Buscar a una persona no debe encontrar su liquidación.
            ...(hidesPayrollPeople() && { AND: [nonPayrollEntryWhere()] }),
          },
        ],
      }),
      ...(fiscal_period_id && { fiscal_period_id }),
      ...(entry_type && { entry_type: storedEntryType(entry_type) as any }),
      ...(status && { status: status as any }),
      // store_id filter dropped (phase3-round2): StorePrismaService auto-scopes.
      // Fechas y demás filtros RT2.1 van en `filter_conditions`.
    };

    // F1 · T1.3 (R7): bajo fiscal_scope ORGANIZATION la tienda solo ve sus
    // asientos; los de la entidad, solo desde la organización.
    const where = withStoreVisibility(
      base_where,
      'accounting_entries',
      await resolveStoreVisibilityContext(this.fiscalScope),
    );

    const [data, total] = await Promise.all([
      this.prisma.accounting_entries.findMany({
        where,
        skip,
        take: limit,
        orderBy: { [sort_by]: sort_order },
        include: ENTRY_INCLUDE,
      }),
      this.prisma.accounting_entries.count({ where }),
    ]);

    return {
      data: await this.decorate(data),
      meta: {
        total,
        page,
        limit,
        total_pages: Math.ceil(total / limit),
      },
    };
  }

  async findOne(id: number) {
    const entry = await this.prisma.accounting_entries.findFirst({
      where: withStoreVisibility(
        { id },
        'accounting_entries',
        await resolveStoreVisibilityContext(this.fiscalScope),
      ),
      include: ENTRY_INCLUDE,
    });

    if (!entry) {
      throw new VendixHttpException(ErrorCodes.ACC_FIND_002);
    }

    const [decorated] = await this.decorate([entry]);
    return decorated;
  }

  /**
   * FT1 · RT1.3: asientos de un documento (venta, costo, pagos, devoluciones y
   * reversiones). Documento de otra tienda u organización → 404.
   */
  async findBySource(query: QueryEntriesBySourceDto) {
    const context = this.getContext();
    const ref: DocumentRef = {
      type: query.document_type as SourceDocumentType,
      id: Number(query.document_id),
    };
    const document = await this.source_documents.findDocument(
      this.raw(),
      ref,
      this.documentScope(context),
    );
    if (!document) {
      throw new VendixHttpException(ErrorCodes.ACC_SOURCE_DOC_002);
    }
    const organization_id = context.organization_id!;
    const refs = await this.source_documents.relatedDocuments(this.raw(), organization_id, ref);
    const visibility = await resolveStoreVisibilityContext(this.fiscalScope);
    const documents_where = await this.source_documents.entriesWhereForDocuments(
      this.raw(),
      organization_id,
      refs,
    );
    const entries = await this.prisma.accounting_entries.findMany({
      where: withStoreVisibility(documents_where, 'accounting_entries', visibility),
      include: ENTRY_INCLUDE,
      orderBy: [{ entry_date: 'asc' }, { id: 'asc' }],
    });
    const ids = entries.map((e: any) => e.id);
    const reversals = ids.length
      ? await this.prisma.accounting_entries.findMany({
          where: withStoreVisibility(
            {
              id: { notIn: ids },
              OR: [
                { reversal_of_entry_id: { in: ids } },
                { source_type: 'reversal', source_id: { in: ids } },
              ],
            },
            'accounting_entries',
            visibility,
          ),
          include: ENTRY_INCLUDE,
          orderBy: [{ entry_date: 'asc' }, { id: 'asc' }],
        })
      : [];
    const all = [...entries, ...reversals];
    return {
      document: {
        label: document.label,
        reference: document.reference,
        display: document.reference ? `${document.label} ${document.reference}` : document.label,
      },
      entries: await this.decorate(all),
      totals: {
        count: all.length,
        total_debit: all.reduce((sum: number, e: any) => sum + Number(e.total_debit), 0),
        total_credit: all.reduce((sum: number, e: any) => sum + Number(e.total_credit), 0),
      },
    };
  }

  /** FT1 · RT1.5: documentos existentes para el origen del asiento manual. */
  async searchSourceDocuments(query: QuerySourceDocumentsDto) {
    const context = this.getContext();
    const type = query.document_type as SourceDocumentType;
    const rows = await this.source_documents.searchDocuments(
      this.raw(),
      type,
      this.documentScope(context),
      query,
    );
    return rows.map((d) => ({
      document_type: d.type,
      document_id: d.id,
      label: d.label,
      reference: d.reference,
      display: d.reference ? `${d.label} ${d.reference}` : d.label,
      third_party_name: d.third_party_name,
      third_party_tax_id: d.third_party_tax_id,
      document_date: d.document_date,
    }));
  }

  /** FT1 · RT1.4: cuántos asientos quedan «Sin documento origen» (calidad de datos). */
  async sourceSummary() {
    const visibility = await resolveStoreVisibilityContext(this.fiscalScope);
    const [total, without_source, manual] = await Promise.all([
      this.prisma.accounting_entries.count({
        where: withStoreVisibility({}, 'accounting_entries', visibility),
      }),
      this.prisma.accounting_entries.count({
        where: withStoreVisibility(
          this.source_documents.withoutSourceWhere(),
          'accounting_entries',
          visibility,
        ),
      }),
      this.prisma.accounting_entries.count({
        where: withStoreVisibility(this.source_documents.manualWhere(), 'accounting_entries', visibility),
      }),
    ]);
    return { total, without_source, manual };
  }

  /**
   * FT2 · RT2.2: terceros por NIT o nombre (líneas, clientes, proveedores y
   * empleados) de la organización y, desde la tienda, solo de la tienda.
   */
  async searchThirdParties(query: QueryThirdPartiesDto) {
    const context = this.getContext();
    const visibility = await resolveStoreVisibilityContext(this.fiscalScope);
    const scope = this.documentScope(context);
    const lines_where: Prisma.accounting_entry_linesWhereInput = {
      AND: [
        { entry: withStoreVisibility({}, 'accounting_entries', visibility) },
        storeLineWhere(lineStoreOf(visibility)),
      ],
    };
    return searchThirdParties(
      this.raw(),
      this.prisma,
      lines_where,
      scope,
      query.search,
      query.limit,
    );
  }

  /** Tipos de documento que se pueden elegir como origen (RT1.5). */
  sourceDocumentTypes() {
    return Object.entries(SOURCE_DOCUMENT_TYPES)
      .filter(([, def]) => def.selectable)
      .map(([value, def]) => ({ value, label: def.label }));
  }

  private async decorate<T extends Record<string, any>>(entries: T[]) {
    const context = this.getContext();
    const decorated = await this.source_documents.decorateEntries(
      this.raw(),
      context.organization_id!,
      entries as any[],
    );
    return hidesPayrollPeople() ? decorated.map(hidePayrollPeople) : decorated;
  }

  private raw(): RawQueryClient {
    return this.prisma as unknown as RawQueryClient;
  }

  private documentScope(context: { app_type?: string; organization_id?: number; store_id?: number }): DocumentScope {
    return {
      organization_id: context.organization_id!,
      store_id: context.app_type === 'ORG_ADMIN' ? null : (context.store_id ?? null),
    };
  }

  /**
   * FT1 · RT1.5 (DT-46): origen del asiento manual solo de la lista de
   * documentos existentes; si no existe o es ajeno → 400 en español, sin id.
   */
  private async resolveManualSource(
    dto: CreateJournalEntryDto,
    context: { app_type?: string; organization_id?: number; store_id?: number },
  ) {
    const none = {
      source_type: null as string | null,
      source_id: null as number | null,
      source_document_type: null as string | null,
      source_document_id: null as number | null,
      source_reference: null as string | null,
    };
    // «Apertura» y «Cierre» conservan su marca también con documento origen.
    const mark = MANUAL_ENTRY_MARKS[dto.entry_type ?? ''] ?? null;
    let ref: DocumentRef | null = null;
    if (dto.source_document_type != null || dto.source_document_id != null) {
      if (!dto.source_document_type || dto.source_document_id == null) {
        throw new VendixHttpException(ErrorCodes.ACC_SOURCE_DOC_001);
      }
      ref = { type: dto.source_document_type as SourceDocumentType, id: Number(dto.source_document_id) };
    } else if (dto.source_type || dto.source_id != null) {
      // Contrato viejo (source_type/source_id): solo si apunta a un documento del catálogo.
      const entry = getSourceTypeEntry(dto.source_type);
      if (!entry?.document_type || dto.source_id == null) {
        throw new VendixHttpException(ErrorCodes.ACC_SOURCE_DOC_001);
      }
      const refs = await this.source_documents.toDocumentRefs(this.raw(), context.organization_id!, [
        { source_type: dto.source_type!, source_id: Number(dto.source_id) },
      ]);
      ref = refs.get(`${dto.source_type}:${Number(dto.source_id)}`) ?? null;
      if (!ref) throw new VendixHttpException(ErrorCodes.ACC_SOURCE_DOC_001);
    }
    if (!ref) {
      // QUI-1112 (FQ7): sin documento origen, el asiento es una «Nota de
      // contabilidad» (ajustes, saldos iniciales, cierres) y su soporte es el
      // concepto: nunca queda sin explicación.
      const entry_type = dto.entry_type ?? 'manual';
      const is_adjustment = entry_type === 'adjustment';
      if ((storedEntryType(entry_type) === 'manual' || is_adjustment) && !dto.description?.trim()) {
        throw new VendixHttpException(ErrorCodes.ACC_NOTE_CONCEPT_REQUIRED);
      }
      // Los ajustes automáticos comparten tipo: la marca dice que este lo
      // escribió una persona. «Manual» no la necesita y queda como siempre.
      const source_type = mark ?? (is_adjustment ? MANUAL_SOURCE_TYPE : null);
      return { ...none, source_type };
    }
    const document = await this.source_documents.findDocument(
      this.raw(),
      ref,
      this.documentScope(context),
    );
    if (!document) {
      throw new VendixHttpException(ErrorCodes.ACC_SOURCE_DOC_001);
    }
    return {
      source_type: mark ?? (dto.source_type || null),
      source_id: !mark && dto.source_type ? Number(dto.source_id) : null,
      source_document_type: ref.type,
      source_document_id: ref.id,
      source_reference: document.reference?.slice(0, 80) ?? null,
    };
  }

  async create(create_dto: CreateJournalEntryDto) {
    const context = this.getContext();
    // F1 r1 P2-6: desde una tienda, la tienda es siempre la del contexto; solo
    // la organización (ORG_ADMIN) elige la tienda con `store_id`.
    // F9-R4: la organización puede mandar `store_id: null` («Sin
    // establecimiento (organización)»): el asiento queda sin tienda.
    const store_id =
      context.app_type !== 'ORG_ADMIN' && context.store_id
        ? context.store_id
        : create_dto.store_id === null
          ? null
          : create_dto.store_id || context.store_id || null;
    const accounting_entity =
      await this.fiscalScope.resolveAccountingEntityForFiscal({
        organization_id: context.organization_id!,
        store_id,
      });

    // Validate fiscal period exists and is open
    const fiscal_period = await this.prisma.fiscal_periods.findFirst({
      where: { id: create_dto.fiscal_period_id },
    });

    if (!fiscal_period) {
      throw new VendixHttpException(ErrorCodes.ACC_FIND_003);
    }

    if (fiscal_period.status !== 'open') {
      throw new ConflictException(
        `No se pueden crear asientos en el periodo «${fiscal_period.name}» porque está ${fiscalPeriodStatusLabel(fiscal_period.status)}.`,
      );
    }

    if (
      fiscal_period.accounting_entity_id &&
      fiscal_period.accounting_entity_id !== accounting_entity.id
    ) {
      throw new VendixHttpException(
        ErrorCodes.ACC_VALIDATE_001,
        'El periodo fiscal elegido no pertenece a esta contabilidad.',
      );
    }

    // r5 H5: el año cerrado se verifica con la entidad del asiento, también
    // si el período legado no tiene `accounting_entity_id`.
    const entry_day = new Date(create_dto.entry_date);
    if (!Number.isNaN(entry_day.getTime())) {
      const locked_year = await findLockedYear(
        this.prisma.withoutScope(),
        accounting_entity.id,
        yearsOfRange(entry_day, entry_day),
      );
      if (locked_year !== null) {
        throw new VendixHttpException(
          ErrorCodes.FISCAL_PERIOD_YEAR_LOCKED,
          `El año ${locked_year} está cerrado (FISCAL_PERIOD_YEAR_LOCKED): no se pueden crear asientos en una fecha de ese año. Un año cerrado no se reabre.`,
        );
      }
    }

    // Validate double-entry: sum(debit) === sum(credit)
    const total_debit = create_dto.lines.reduce(
      (sum, line) => sum + Number(line.debit_amount),
      0,
    );
    const total_credit = create_dto.lines.reduce(
      (sum, line) => sum + Number(line.credit_amount),
      0,
    );

    if (Math.abs(total_debit - total_credit) > 0.001) {
      throw new VendixHttpException(
        ErrorCodes.ACC_VALIDATE_001,
        `El asiento no cuadra: el total débito (${total_debit}) debe ser igual al total crédito (${total_credit}).`,
      );
    }

    // Validate each line has either debit or credit (not both, not neither)
    for (const line of create_dto.lines) {
      const has_debit = Number(line.debit_amount) > 0;
      const has_credit = Number(line.credit_amount) > 0;

      if (has_debit && has_credit) {
        throw new VendixHttpException(
          ErrorCodes.ACC_VALIDATE_001,
          'Una línea no puede tener valor en débito y en crédito a la vez.',
        );
      }

      if (!has_debit && !has_credit) {
        throw new VendixHttpException(
          ErrorCodes.ACC_VALIDATE_001,
          'Cada línea debe tener un valor en débito o en crédito.',
        );
      }
    }

    await this.assertLineCostCenters(create_dto.lines, store_id);

    // Validate all accounts exist and accept entries
    const account_ids = create_dto.lines.map((line) => line.account_id);
    const accounts = await this.prisma.chart_of_accounts.findMany({
      where: {
        id: { in: account_ids },
      },
    });

    if (accounts.length !== new Set(account_ids).size) {
      throw new VendixHttpException(
        ErrorCodes.ACC_FIND_001,
        'Una o más cuentas no existen en el plan de cuentas.',
      );
    }

    const non_entry_accounts = accounts.filter((acc) => !acc.accepts_entries);
    if (non_entry_accounts.length > 0) {
      throw new VendixHttpException(
        ErrorCodes.ACC_VALIDATE_001,
        `Las cuentas ${non_entry_accounts.map((a) => a.code).join(', ')} son de agrupación y no aceptan movimientos. Usa una cuenta auxiliar.`,
      );
    }

    // FT1 · RT1.5: origen elegido de la lista (validado antes de escribir).
    const source = await this.resolveManualSource(create_dto, context);

    // Generate entry number
    const entry_number = await this.generateEntryNumber(
      context.organization_id!,
      accounting_entity.id,
    );

    // Create entry with lines in a transaction
    const entry = await this.prisma.$transaction(async (tx: any) => {
      const created_entry = await tx.accounting_entries.create({
        data: {
          organization_id: context.organization_id,
          store_id,
          accounting_entity_id: accounting_entity.id,
          entry_number,
          entry_type: storedEntryType(create_dto.entry_type ?? 'manual') as any,
          status: 'draft',
          fiscal_period_id: create_dto.fiscal_period_id,
          entry_date: new Date(create_dto.entry_date),
          description: create_dto.description || null,
          ...source,
          total_debit: new Prisma.Decimal(total_debit),
          total_credit: new Prisma.Decimal(total_credit),
          created_by_user_id: context.user_id,
        },
      });

      // Create entry lines
      await tx.accounting_entry_lines.createMany({
        data: create_dto.lines.map((line) => ({
          entry_id: created_entry.id,
          account_id: line.account_id,
          description: line.description || null,
          debit_amount: new Prisma.Decimal(line.debit_amount),
          credit_amount: new Prisma.Decimal(line.credit_amount),
          store_id: entryLineStoreId(null, created_entry.store_id),
          ...(line.cost_center_id != null && { cost_center_id: line.cost_center_id }),
        })),
      });

      return created_entry;
    });

    // Return with full includes
    return this.findOne(entry.id);
  }

  /**
   * FV6 fix1 (P-FV6.2 = A): el centro de costo de una línea es opcional y,
   * si viene, tiene que ser un centro activo de la tienda del asiento.
   */
  private async assertLineCostCenters(
    lines: Array<{ cost_center_id?: number | null }>,
    store_id: number | null,
  ): Promise<void> {
    const ids = [
      ...new Set(lines.map((l) => l.cost_center_id).filter((v): v is number => v != null)),
    ];
    if (ids.length === 0) return;
    const centers = await this.prisma
      .withoutScope()
      .cost_centers.findMany({
        where: {
          id: { in: ids },
          organization_id: this.getContext().organization_id,
          is_active: true,
          ...(store_id != null && { store_id }),
        },
        select: { id: true },
      });
    if (store_id == null || centers.length !== ids.length) {
      throw new VendixHttpException(
        ErrorCodes.ACC_VALIDATE_001,
        'El centro de costo de una línea no existe en la tienda del asiento o está inactivo.',
      );
    }
  }

  async update(id: number, update_dto: UpdateJournalEntryDto) {
    const entry = await this.findOne(id);

    // Only allow editing draft entries
    if (entry.status !== 'draft') {
      throw new ConflictException(
        `Este asiento está ${journalEntryStatusLabel(entry.status)}: solo se pueden editar asientos en borrador.`,
      );
    }

    // If changing fiscal period, validate it's open
    if (
      update_dto.fiscal_period_id &&
      update_dto.fiscal_period_id !== entry.fiscal_period_id
    ) {
      const fiscal_period = await this.prisma.fiscal_periods.findFirst({
        where: { id: update_dto.fiscal_period_id },
      });

      if (!fiscal_period) {
        throw new VendixHttpException(ErrorCodes.ACC_FIND_003);
      }

      if (fiscal_period.status !== 'open') {
        throw new ConflictException(
          `No se puede mover el asiento al periodo «${fiscal_period.name}» porque está ${fiscalPeriodStatusLabel(fiscal_period.status)}.`,
        );
      }

      if (
        fiscal_period.accounting_entity_id &&
        fiscal_period.accounting_entity_id !== entry.accounting_entity_id
      ) {
        throw new VendixHttpException(
          ErrorCodes.ACC_VALIDATE_001,
          'El periodo fiscal elegido no pertenece a la contabilidad de este asiento.',
        );
      }
    }

    // If updating lines, validate double-entry balance
    if (update_dto.lines) {
      const total_debit = update_dto.lines.reduce(
        (sum, line) => sum + Number(line.debit_amount),
        0,
      );
      const total_credit = update_dto.lines.reduce(
        (sum, line) => sum + Number(line.credit_amount),
        0,
      );

      if (Math.abs(total_debit - total_credit) > 0.001) {
        throw new VendixHttpException(
          ErrorCodes.ACC_VALIDATE_001,
          `El asiento no cuadra: el total débito (${total_debit}) debe ser igual al total crédito (${total_credit}).`,
        );
      }

      await this.assertLineCostCenters(update_dto.lines, entry.store_id ?? null);

      // Validate accounts
      const account_ids = update_dto.lines.map((line) => line.account_id);
      const accounts = await this.prisma.chart_of_accounts.findMany({
        where: { id: { in: account_ids } },
      });

      if (accounts.length !== new Set(account_ids).size) {
        throw new VendixHttpException(
          ErrorCodes.ACC_FIND_001,
          'Una o más cuentas no existen en el plan de cuentas.',
        );
      }

      const non_entry_accounts = accounts.filter((acc) => !acc.accepts_entries);
      if (non_entry_accounts.length > 0) {
        throw new VendixHttpException(
          ErrorCodes.ACC_VALIDATE_001,
          `Las cuentas ${non_entry_accounts.map((a) => a.code).join(', ')} son de agrupación y no aceptan movimientos. Usa una cuenta auxiliar.`,
        );
      }

      // Update in transaction: delete old lines, create new ones
      await this.prisma.$transaction(async (tx: any) => {
        await tx.accounting_entry_lines.deleteMany({
          where: { entry_id: id },
        });

        await tx.accounting_entries.update({
          where: { id },
          data: {
            ...(update_dto.entry_date && {
              entry_date: new Date(update_dto.entry_date),
            }),
            ...(update_dto.description !== undefined && {
              description: update_dto.description,
            }),
            ...(update_dto.fiscal_period_id && {
              fiscal_period_id: update_dto.fiscal_period_id,
            }),
            total_debit: new Prisma.Decimal(total_debit),
            total_credit: new Prisma.Decimal(total_credit),
          },
        });

        await tx.accounting_entry_lines.createMany({
          data: update_dto.lines!.map((line) => ({
            entry_id: id,
            account_id: line.account_id,
            description: line.description || null,
            debit_amount: new Prisma.Decimal(line.debit_amount),
            credit_amount: new Prisma.Decimal(line.credit_amount),
            store_id: entryLineStoreId(null, entry.store_id),
            ...(line.cost_center_id != null && { cost_center_id: line.cost_center_id }),
          })),
        });
      });
    } else {
      // Update only header fields
      await this.prisma.accounting_entries.update({
        where: { id },
        data: {
          ...(update_dto.entry_date && {
            entry_date: new Date(update_dto.entry_date),
          }),
          ...(update_dto.description !== undefined && {
            description: update_dto.description,
          }),
          ...(update_dto.fiscal_period_id && {
            fiscal_period_id: update_dto.fiscal_period_id,
          }),
        },
      });
    }

    return this.findOne(id);
  }

  async remove(id: number) {
    const entry = await this.findOne(id);

    if (entry.status !== 'draft') {
      throw new ConflictException(
        `Este asiento está ${journalEntryStatusLabel(entry.status)}: solo se pueden eliminar asientos en borrador.`,
      );
    }

    // Lines are deleted by cascade
    await this.prisma.accounting_entries.delete({
      where: { id },
    });
  }

  /**
   * FV8 · TV8 (R6, R11 · RV0.8): imports a set of manual entries ALL OR
   * NOTHING. Every rule of `create` is checked again for every entry before
   * the first write (open period of the store's accounting entity, date
   * inside the period, double entry, one side per line, accounts that exist,
   * are active and accept entries); then all entries and their lines are
   * written in ONE transaction. Any failure → nothing is written.
   *
   * Entries are born in draft, like the manual screen: they do not touch the
   * books until someone posts them.
   *
   * §6.1 (D4): the universal importer writes through here too, with
   * `options`. Without them nothing changes.
   */
  async importEntries(
    entries: ImportedJournalEntry[],
    options?: ImportEntriesOptions,
  ): Promise<ImportedJournalEntryResult[]> {
    const outer = options?.tx;
    if (!entries.length) {
      throw new VendixHttpException(
        ErrorCodes.ACC_VALIDATE_001,
        'No hay asientos para importar.',
      );
    }
    const source_ids = this.importSourceIds(entries, options);
    const context = this.getContext();
    const store_id =
      context.app_type !== 'ORG_ADMIN' && context.store_id
        ? context.store_id
        : null;
    const accounting_entity =
      await this.fiscalScope.resolveAccountingEntityForFiscal({
        organization_id: context.organization_id!,
        store_id,
        ...(outer && { tx: outer }),
      });
    // The scoped client filters by itself; a caller's transaction does not.
    const reader: any = outer ?? this.prisma;

    const period_ids = [...new Set(entries.map((e) => e.fiscal_period_id))];
    const periods = await reader.fiscal_periods.findMany({
      where: {
        id: { in: period_ids },
        ...(outer && { organization_id: context.organization_id }),
      },
    });
    const period_by_id = new Map(periods.map((p: any) => [p.id, p]));

    const account_ids = [
      ...new Set(entries.flatMap((e) => e.lines.map((l) => l.account_id))),
    ];
    const accounts = await reader.chart_of_accounts.findMany({
      where: {
        id: { in: account_ids },
        accounting_entity_id: accounting_entity.id,
        ...(outer && { organization_id: context.organization_id }),
      },
    });
    const account_by_id = new Map(accounts.map((a: any) => [a.id, a]));

    const prepared = entries.map((entry) => {
      const where = `Asiento ${entry.reference}`;
      const period: any = period_by_id.get(entry.fiscal_period_id);
      if (!period) {
        throw new VendixHttpException(
          ErrorCodes.ACC_FIND_003,
          `${where}: no existe el período contable de su fecha.`,
        );
      }
      if (period.status !== 'open') {
        throw new VendixHttpException(
          ErrorCodes.ACC_VALIDATE_001,
          `${where}: el período ${period.name} no está abierto.`,
        );
      }
      if (
        period.accounting_entity_id &&
        period.accounting_entity_id !== accounting_entity.id
      ) {
        throw new VendixHttpException(
          ErrorCodes.ACC_VALIDATE_001,
          `${where}: el período ${period.name} no es de la contabilidad de esta tienda.`,
        );
      }
      const day = new Date(`${entry.entry_date}T00:00:00.000Z`);
      if (
        Number.isNaN(day.getTime()) ||
        day < new Date(new Date(period.start_date).toISOString().slice(0, 10)) ||
        day > new Date(new Date(period.end_date).toISOString().slice(0, 10))
      ) {
        throw new VendixHttpException(
          ErrorCodes.ACC_VALIDATE_001,
          `${where}: la fecha ${entry.entry_date} no cae dentro del período ${period.name}.`,
        );
      }
      if (entry.lines.length < 2) {
        throw new VendixHttpException(
          ErrorCodes.ACC_VALIDATE_001,
          `${where}: necesita al menos dos líneas.`,
        );
      }
      let total_debit = new Prisma.Decimal(0);
      let total_credit = new Prisma.Decimal(0);
      for (const line of entry.lines) {
        const debit = new Prisma.Decimal(line.debit_amount || 0);
        const credit = new Prisma.Decimal(line.credit_amount || 0);
        if (debit.isNegative() || credit.isNegative()) {
          throw new VendixHttpException(
            ErrorCodes.ACC_VALIDATE_001,
            `${where}: los valores van en positivo, en débito o en crédito.`,
          );
        }
        if (debit.gt(0) === credit.gt(0)) {
          throw new VendixHttpException(
            ErrorCodes.ACC_VALIDATE_001,
            `${where}: cada línea lleva valor en débito o en crédito, no en los dos ni en ninguno.`,
          );
        }
        const account: any = account_by_id.get(line.account_id);
        if (!account) {
          throw new VendixHttpException(
            ErrorCodes.ACC_FIND_001,
            `${where}: una de sus cuentas no existe en el plan de cuentas.`,
          );
        }
        if (!account.accepts_entries || account.is_active === false) {
          throw new VendixHttpException(
            ErrorCodes.ACC_VALIDATE_001,
            `${where}: la cuenta ${account.code} ${account.name} no acepta movimientos.`,
          );
        }
        total_debit = total_debit.plus(debit);
        total_credit = total_credit.plus(credit);
      }
      if (!total_debit.equals(total_credit)) {
        throw new VendixHttpException(
          ErrorCodes.ACC_VALIDATE_001,
          `${where}: no cuadra (débitos ${total_debit.toFixed(2)}, créditos ${total_credit.toFixed(2)}).`,
        );
      }
      if (options && total_debit.gt(ENTRY_TOTAL_MAX)) {
        throw new VendixHttpException(
          ErrorCodes.ACC_VALIDATE_001,
          ENTRY_TOTAL_MAX_MESSAGE,
        );
      }
      return { entry, day, total_debit, total_credit };
    });

    // r5 H5: año cerrado según la entidad resuelta, no la del período.
    const years_to_check = [
      ...new Set(prepared.map((p) => p.day.getUTCFullYear())),
    ].sort((x, y) => x - y);
    for (const year of years_to_check) {
      const locked_year = await findLockedYear(
        outer ?? this.prisma.withoutScope(),
        accounting_entity.id,
        [year],
      );
      if (locked_year !== null) {
        throw new VendixHttpException(
          ErrorCodes.FISCAL_PERIOD_YEAR_LOCKED,
          `El año ${locked_year} está cerrado (FISCAL_PERIOD_YEAR_LOCKED): no se pueden importar asientos en una fecha de ese año. Un año cerrado no se reabre.`,
        );
      }
    }

    const write = async (
      tx: any,
      number_at: (index: number) => string,
    ): Promise<ImportedJournalEntryResult[]> => {
      if (options?.enforce_opening_uniqueness) {
        await this.assertNoOpening(tx, accounting_entity.id, options);
      }
      const out: ImportedJournalEntryResult[] = [];
      const posted_at = new Date();
      for (const [index, item] of prepared.entries()) {
        const entry_number = number_at(index);
        const row = await tx.accounting_entries.create({
          data: {
            organization_id: context.organization_id,
            store_id,
            accounting_entity_id: accounting_entity.id,
            entry_number,
            entry_type: options?.entry_type ?? 'manual',
            status: options?.post ? 'posted' : 'draft',
            fiscal_period_id: item.entry.fiscal_period_id,
            entry_date: item.day,
            description: item.entry.description || null,
            total_debit: item.total_debit,
            total_credit: item.total_credit,
            created_by_user_id: context.user_id,
            ...(options?.post && {
              posted_by_user_id: context.user_id,
              posted_at,
            }),
            ...(options?.source_type && {
              source_type: options.source_type,
              source_id: source_ids[index],
            }),
          },
        });
        const lines = item.entry.lines.map((line) => ({
          entry_id: row.id,
          account_id: line.account_id,
          description: line.description || null,
          debit_amount: new Prisma.Decimal(line.debit_amount || 0),
          credit_amount: new Prisma.Decimal(line.credit_amount || 0),
          store_id: entryLineStoreId(null, row.store_id),
          third_party_document_type: line.third_party_document_type || null,
          third_party_tax_id: line.third_party_tax_id || null,
          third_party_dv: line.third_party_dv || null,
          third_party_name: line.third_party_name || null,
          ...(line.third_party_id && {
            third_party_id: line.third_party_id,
            third_party_type: line.third_party_type || null,
          }),
        }));
        if (outer && lines.length > LINES_PER_INSERT) {
          await insertLinesAtOnce(tx, row.id, lines);
        } else {
          for (let from = 0; from < lines.length; from += LINES_PER_INSERT) {
            await tx.accounting_entry_lines.createMany({
              data: lines.slice(from, from + LINES_PER_INSERT),
            });
          }
        }
        // A provisional number is not news: the renumbering announces it.
        if (options?.post && !options.provisional_number_prefix) {
          await recordTriggerEvent(tx, 'journal_entry.posted', {
            store_id: row.store_id ?? context.store_id,
            journal_entry_id: row.id,
            entry_number,
            entry_type: options.entry_type ?? 'manual',
            total_debit: item.total_debit,
          });
        }
        out.push({
          reference: item.entry.reference,
          entry_id: row.id,
          entry_number,
          entry_date: item.entry.entry_date,
          total_debit: Number(item.total_debit.toFixed(2)),
          total_credit: Number(item.total_credit.toFixed(2)),
          line_count: item.entry.lines.length,
        });
      }
      return out;
    };

    const provisional = options?.provisional_number_prefix;
    let number_at = (index: number) => `${provisional}${index + 1}`;
    if (!provisional) {
      const first_number = await this.generateEntryNumber(
        context.organization_id!,
        accounting_entity.id,
        reader,
      );
      const prefix = first_number.slice(0, first_number.lastIndexOf('-') + 1);
      const first_sequence = parseInt(first_number.slice(prefix.length), 10);
      number_at = (index) =>
        `${prefix}${String(first_sequence + index).padStart(6, '0')}`;
    }
    return outer
      ? write(outer, number_at)
      : this.prisma.$transaction((tx: any) => write(tx, number_at));
  }

  /**
   * Last step before the commit of a load (§6.1 «Locks y número»): takes the
   * numbering lock, reads the maximum once and gives every `IMP-…` entry its
   * final number, in the order they were created. The writers that do not
   * take the lock (manual, automatic) may still win the number: the unique
   * violation aborts the transaction and the caller runs it again.
   */
  async renumberProvisionalEntries(
    tx: Prisma.TransactionClient,
    accounting_entity_id: number,
    prefix: string,
  ): Promise<{ entry_id: number; entry_number: string }[]> {
    if (!prefix) throw new Error('renumberProvisionalEntries: empty prefix');
    const context = this.getContext();
    const organization_id = context.organization_id!;
    // The same lock the undo takes (§6.6 step 5), scoped by organization.
    if (!(await lockEntryNumbering(tx, organization_id, accounting_entity_id))) {
      throw new VendixHttpException(ErrorCodes.ACC_FIND_003);
    }
    const first_number = await this.generateEntryNumber(
      organization_id,
      accounting_entity_id,
      tx,
    );
    const base = first_number.slice(0, first_number.lastIndexOf('-') + 1);
    const first_sequence = parseInt(first_number.slice(base.length), 10);
    const rows = await tx.$queryRaw<
      {
        id: number;
        entry_number: string;
        status: string;
        entry_type: string;
        store_id: number | null;
        total_debit: Prisma.Decimal;
      }[]
    >(Prisma.sql`
      UPDATE accounting_entries e
      SET entry_number = ${base}::text || lpad(n.seq::text, GREATEST(6, length(n.seq::text)), '0')
      FROM (
        SELECT id, ${first_sequence}::bigint - 1 + row_number() OVER (ORDER BY id) AS seq
        FROM accounting_entries
        WHERE organization_id = ${organization_id}
          AND accounting_entity_id = ${accounting_entity_id}
          AND starts_with(entry_number, ${prefix}::text)
      ) n
      WHERE e.id = n.id AND e.organization_id = ${organization_id}
      RETURNING e.id, e.entry_number, e.status::text AS status,
        e.entry_type::text AS entry_type, e.store_id, e.total_debit`);
    rows.sort((a, b) => a.id - b.id);
    for (const row of rows) {
      if (row.status !== 'posted') continue;
      await recordTriggerEvent(tx as any, 'journal_entry.posted', {
        store_id: row.store_id ?? context.store_id,
        journal_entry_id: row.id,
        entry_number: row.entry_number,
        entry_type: row.entry_type,
        total_debit: row.total_debit,
      });
    }
    return rows.map((r) => ({ entry_id: r.id, entry_number: r.entry_number }));
  }

  /** `source_id` of each entry, checked before anything is read or written. */
  private importSourceIds(
    entries: ImportedJournalEntry[],
    options?: ImportEntriesOptions,
  ): (number | null)[] {
    if (!options?.source_type) return entries.map(() => null);
    const { source_id } = options;
    const ids = Array.isArray(source_id)
      ? [...(source_id as readonly number[])]
      : entries.map(() => source_id as number);
    if (ids.length !== entries.length) {
      throw new Error('importEntries: one source_id per entry is required');
    }
    if (ids.some((id) => !Number.isInteger(id) || id < 1 || id > SOURCE_ID_MAX)) {
      throw new VendixHttpException(ErrorCodes.IMPORT_TABLE_SOURCE_ID_RANGE);
    }
    return ids;
  }

  private async assertNoOpening(
    tx: Prisma.TransactionClient,
    accounting_entity_id: number,
    options: ImportEntriesOptions,
  ): Promise<void> {
    await tx.$executeRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${openingLockKey(accounting_entity_id)}::text))`,
    );
    const accepted = new Set(options.accepted_opening_entry_ids ?? []);
    const live = (
      await findExistingOpenings(tx, {
        organization_id: this.getContext().organization_id!,
        accounting_entity_id,
      })
    ).find(
      (o) => blocksNewOpening(o) && !(o.kind === 'legacy' && accepted.has(o.entry_id)),
    );
    if (!live) return;
    const [year, month, day] = live.entry_date.split('-');
    throw new VendixHttpException(
      ErrorCodes.IMPORT_TABLE_OPENING_EXISTS,
      `Ya tienes saldos iniciales al ${day}/${month}/${year} (${live.entry_number}).`,
      { entry_id: live.entry_id, entry_number: live.entry_number },
    );
  }

  private async generateEntryNumber(
    organization_id: number,
    accounting_entity_id: number,
    db: Pick<Prisma.TransactionClient, 'accounting_entries'> = this
      .prisma as any,
  ): Promise<string> {
    const year = new Date().getFullYear();
    const prefix = `AE-${year}-`;

    // Find the latest entry number for this organization and year
    const latest = await db.accounting_entries.findFirst({
      where: {
        organization_id,
        accounting_entity_id,
        entry_number: { startsWith: prefix },
      },
      orderBy: { entry_number: 'desc' },
    });

    let sequence = 1;
    if (latest) {
      const last_number = parseInt(latest.entry_number.replace(prefix, ''), 10);
      if (!isNaN(last_number)) {
        sequence = last_number + 1;
      }
    }

    return `${prefix}${String(sequence).padStart(6, '0')}`;
  }
}
