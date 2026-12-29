import { createHmac } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuditService } from '@common/audit/audit.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { importScopedQueryRaw, importScopedSql, tenantSql } from '../../common/import-tenant-sql';
import { IMPORT_PERMISSIONS } from '../../contracts/imports-contract';
import { ImportRunAccessService } from '../../staging/import-run-access.service';
import { canonicalImportDocument, importArchiveSecret } from '../import-archive-index';
import { IMPORT_ARCHIVE_AUDIT_ACTIONS, ImportArchiveQueryService, columnNames, type ImportArchiveChunk, type ImportArchiveSet } from '../import-archive-query.service';
import { SalesHistoryColumns, saleKey, saleTotalOf, type SaleLineCells, type SaleNumber } from './sales-history-columns';

export const CUSTOMERS_READ = 'store:customers:read';
/** «Ventas y facturas anteriores» of §18.3. */
const SALES_KIND = 'historical_sales';
/** What a sheet with only the products of the sales may be kept as: it names neither a customer nor a date. */
const LINES_KINDS = [SALES_KIND, 'inventory_movements', 'other', 'unknown'];
const PURCHASES_SHEET = /compra|proveedor/i;
const WORKBOOK = /\.(xlsx|xlsm|xls|ods)( · |$)/i;

/** Objects of S3 read at once. */
const READS = 8;
/** Objects looked at for a sale whose number the index does not have (50.000 rows). */
const MAX_SCANNED_CHUNKS = 100;
/** Rows of one sale: past them it says it has more. */
const MAX_LINES = 500;
/** Rows looked at at once past the last one of a sale. */
const NEXT_ROWS = 50;
/** Below this it may be a code of the other system or a placeholder, not a document. */
const DOCUMENT_LENGTH = 5;
const STATE_CHARS = 120;

const CUSTOMER_TEXT = 'No encontramos ese cliente.';
const PURCHASE_TEXT = 'No encontramos esa compra.';
const CURSOR_TEXT = 'La página que pides no es de estos datos. Vuelve a abrir el cliente.';
const UNREAD_TEXT = 'No pudimos leer todo lo de esta compra. Intenta de nuevo en un momento.';
const PENDING_TEXT = 'Todavía estamos guardando datos de tu sistema anterior: pueden faltar compras.';
const FAILED_TEXT = 'No pudimos guardar todos los datos de tu sistema anterior: pueden faltar compras.';
const UNCHECKED_TEXT = 'Hay ventas que no pudimos comprobar si son de este cliente, y no las mostramos.';
const TOTAL_TEXT = 'El archivo no deja claro si el total es de cada producto o de toda la compra.';
const LONG_TEXT = 'Hay filas sin número de factura que no pudimos separar aquí. Búscalas en los datos del sistema anterior.';
const NO_LINES_TEXT = 'El archivo no trae los productos de esta compra.';
const LINES_NOT_FOUND_TEXT = 'No encontramos los productos de esta compra en el archivo.';
const TOO_LONG_TEXT = 'La hoja de productos es muy grande para encontrar aquí los de esta compra. Búscalos en los datos del sistema anterior.';
const LINES_CUT_TEXT = `Esta compra tiene más productos: aquí ves los primeros ${MAX_LINES}.`;

export interface CustomerPurchaseView {
  /** With `row_number`, which one it is. */
  archive_id: number;
  row_number: number;
  /** `YYYY-MM-DD`. */
  date: string | null;
  number: string | null;
  /** `null`: the file does not say it. */
  total: string | null;
  /** What the previous system said of it («Anulada»). */
  source_state: string | null;
  /** Why something is missing, when it could not be read. */
  note: string | null;
}

export interface CustomerPurchaseLineView {
  row_number: number;
  sku: string | null;
  name: string | null;
  quantity: number | null;
  unit_price: number | null;
  total: number | null;
  /** The product of the store that has that SKU today. */
  product: { id: number; name: string } | null;
}

export interface CustomerPurchaseDetailView extends CustomerPurchaseView {
  lines: CustomerPurchaseLineView[];
  /** Why there are no lines, or not all of them. */
  lines_note: string | null;
}

/** A row of the index. */
interface Entry {
  archive_id: number;
  row_number: number;
  chunk: number;
  entry_date: string | null;
  document_number: string | null;
  document_hmac: string | null;
  total: string | null;
}

/** Rows of the customer that are one sale, or several that follow each other without a number. */
interface Group extends Entry {
  rows: number;
}

interface SalesSet {
  set: ImportArchiveSet;
  /** Imports of the same file, or files of the same import: their sheets are related. */
  book: number;
  /** The same table of the same file, kept by each import of it: a row of it is one, however many times it was imported. */
  copy: number;
  lines: boolean;
  /** Its number comes in two columns, and the index has it without its prefix. */
  prefix: boolean;
  /** The index has the number of the sale, not the one of its order. */
  indexed: boolean;
  /** «Cédula vendedor»: a document of the index may be of whoever sold. */
  somebody_else: boolean;
}

/** Where a page ended. */
type Cursor = Pick<Entry, 'entry_date' | 'archive_id' | 'row_number'>;

interface SaleRow {
  entry: Entry;
  number: SaleNumber | null;
  line: SaleLineCells | null;
  /** The row is of the customer; `null`: it does not say whose. */
  theirs: boolean | null;
}

/** The customer asked for: their documents, canonical, and the HMAC of each one. */
interface Whose {
  documents: ReadonlySet<string>;
  hmacs: readonly string[];
}

interface ReadRow extends SaleRow {
  state: string | null;
}

/** The objects read for one request, each one once. */
class Chunks {
  private readonly read = new Map<string, Promise<{ chunk: ImportArchiveChunk; columns: SalesHistoryColumns }>>();
  private readonly waiting: (() => void)[] = [];
  private busy = 0;

  constructor(private readonly archive: Pick<ImportArchiveQueryService, 'readChunk'>) {}

  of(set: ImportArchiveSet, at: number): Promise<{ chunk: ImportArchiveChunk; columns: SalesHistoryColumns }> {
    const key = `${set.id}:${at}`;
    const read = this.read.get(key) ?? this.load(set, at);
    this.read.set(key, read);
    return read;
  }

  private async load(set: ImportArchiveSet, at: number) {
    if (this.busy >= READS) await new Promise<void>((resolve) => this.waiting.push(resolve));
    else this.busy += 1;
    try {
      const chunk = await this.archive.readChunk(set, at);
      const sample = [...chunk.rows.values()].slice(0, 200).map((row) => row.cells);
      return { chunk, columns: new SalesHistoryColumns(chunk.columns, sample, WORKBOOK.test(set.source.file_name) || WORKBOOK.test(set.name)) };
    } finally {
      // The place goes to the next one, if any.
      const next = this.waiting.shift();
      if (next) next();
      else this.busy -= 1;
    }
  }
}

/**
 * «Compras anteriores» of a customer (§18.3, u6-06; D21, S25): the sales the
 * store brought from its previous system, found by the document of the
 * customer in the historical archive.
 *
 * Como dueño de un negocio que se cambió a Vendix, quiero ver en el perfil de
 * un cliente lo que me compró en el sistema anterior, para responderle por una
 * factura vieja sin pagar el otro programa.
 *
 * It only reads: the customer and the products are looked up each time, so
 * one created later has its purchases without touching what was kept, and
 * nothing here is an order, an invoice, a payment nor a figure of a report.
 *
 * Who: `store:imports:archive:read` AND `store:customers:read`, over the
 * imports the person may see (`ImportArchiveQueryService`).
 */
@Injectable()
export class CustomerSalesHistoryService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly access: ImportRunAccessService,
    private readonly archive: ImportArchiveQueryService,
    private readonly audit: AuditService,
  ) {}

  /** The newest first, and the ones without a date at the end. */
  async purchases(customerId: number, query: { cursor?: string; limit?: number }): Promise<{ data: CustomerPurchaseView[]; next_cursor: string | null; notice?: string }> {
    this.assertMayRead();
    const documents = await this.documentsOf(customerId);
    const limit = query.limit ?? 10;
    const after = query.cursor === undefined ? null : this.cursorFrom(customerId, query.cursor);
    const sets = documents.length ? related(await this.archive.openSets([SALES_KIND])) : [];
    if (sets.length === 0) return { data: [], next_cursor: null };
    const whose = this.whose(sets[0].set, documents);
    const chunks = new Chunks(this.archive);
    const { rows: foreign, unchecked } = await this.ofSomebodyElse(sets, whose, chunks);
    const groups = await this.groups(sets, whose, foreign, after, limit + 1);
    const shown = groups.slice(0, limit);
    const found = await Promise.all(shown.map((group) => this.viewsOf(group, sets, whose, chunks)));
    if (after === null) await this.recordList(customerId, shown);
    const notices = [
      ...(sets.some(({ set }) => set.status === 'pending' || set.status === 'writing') ? [PENDING_TEXT] : []),
      ...(sets.some(({ set }) => set.status === 'failed') ? [FAILED_TEXT] : []),
      ...(unchecked ? [UNCHECKED_TEXT] : []),
      ...(found.some((group) => group.cut) ? [LONG_TEXT] : []),
    ];
    return {
      data: found.flatMap((group) => group.views),
      next_cursor: groups.length > limit ? this.cursorTo(customerId, shown[shown.length - 1]) : null,
      ...(notices.length ? { notice: notices.join(' ') } : {}),
    };
  }

  /** One of them, with its products. */
  async purchase(customerId: number, archiveId: number, rowNumber: number): Promise<CustomerPurchaseDetailView> {
    this.assertMayRead();
    const documents = await this.documentsOf(customerId);
    const sets = documents.length ? related(await this.archive.openSets(LINES_KINDS)) : [];
    const own = sets.find(({ set }) => set.id === archiveId && set.kind === SALES_KIND);
    const whose = own ? this.whose(own.set, documents) : { documents: new Set<string>(), hmacs: [] };
    const [entry] = own ? await this.entries(Prisma.sql`e."archive_id" = ${archiveId} AND e."row_number" = ${rowNumber} AND e."document_hmac" = ANY(${[...whose.hmacs]}::text[])`, 1) : [];
    if (!own || !entry) throw new VendixHttpException(ErrorCodes.IMPORT_SOURCE_NOT_FOUND, PURCHASE_TEXT);

    const chunks = new Chunks(this.archive);
    const [head] = await this.read([entry], sets, whose, chunks);
    if (!head.theirs) throw new VendixHttpException(ErrorCodes.IMPORT_SOURCE_NOT_FOUND, PURCHASE_TEXT);
    const { rows, note } = own.lines ? { rows: await this.saleFrom(head, sets, whose, chunks), note: null } : await this.linesElsewhere(own, head, sets, whose, chunks);
    const sold = rows.flatMap((row) => (row.line ? [{ row_number: row.entry.row_number, line: row.line }] : []));
    const { total, by_line } = saleTotalOf(sold.map(({ line }) => line), own.lines || entry.total === null ? null : Number(entry.total));
    const shown = sold.slice(0, MAX_LINES);
    const products = await this.productsOf(shown.flatMap(({ line }) => (line.sku ? [line.sku] : [])));
    await this.archive.record(own.set, IMPORT_ARCHIVE_AUDIT_ACTIONS.row_viewed, { row_number: rowNumber, customer_id: customerId });
    return {
      archive_id: archiveId,
      row_number: rowNumber,
      date: own.lines ? dateOf(rows) : entry.entry_date,
      number: numberOf(head, whose),
      // Cut, the sum of its lines is not its total.
      total: own.lines ? (sold.length > MAX_LINES && by_line ? null : textOf(total)) : entry.total,
      source_state: head.state,
      note: own.lines && by_line === null ? TOTAL_TEXT : null,
      lines: shown.map(({ row_number, line }) => ({
        row_number,
        sku: line.sku,
        name: line.name,
        quantity: line.quantity,
        unit_price: line.unit_price,
        total: by_line ? line.total : null,
        product: (line.sku && products.get(line.sku.toLowerCase())) || null,
      })),
      lines_note: sold.length > MAX_LINES ? LINES_CUT_TEXT : note,
    };
  }

  // ─── Who and whose ──────────────────────────────────────────────────────

  /** `PermissionsGuard` takes any of the permissions of a route: here both are needed (§18.5). */
  private assertMayRead(): void {
    const ctx = this.access.context();
    if (ctx.is_super_admin) return;
    const missing = [IMPORT_PERMISSIONS.archive_read, CUSTOMERS_READ].filter((permission) => !(ctx.permissions ?? []).includes(permission));
    if (missing.length) {
      throw new VendixHttpException(ErrorCodes.SYS_FORBIDDEN_001, undefined, { missing_permissions: missing.map((permission) => ({ permission })) });
    }
  }

  /** The document of the customer, as the other system may have written it; `[]` = they have none. */
  private async documentsOf(customerId: number): Promise<string[]> {
    const customer = await this.prisma.users.findFirst({
      where: {
        id: customerId,
        store_users: { some: { store_id: this.access.context().store_id } },
        user_roles: { some: { roles: { name: 'customer' } } },
      },
      select: { document_number: true },
    });
    if (!customer) throw new VendixHttpException(ErrorCodes.CUST_FIND_001, CUSTOMER_TEXT);
    const document = canonicalImportDocument(customer.document_number ?? '');
    if (document === null || document.length < DOCUMENT_LENGTH) return [];
    // The NIT of a company with its check digit stuck to it («9001234567»), there or here. No cédula looks like that.
    const stuck = /^[89]\d{8}$/.test(document) ? Array.from({ length: 10 }, (_, last) => `${document}${last}`) : [];
    return [...new Set([document, ...stuck, ...(/^[89]\d{9}$/.test(document) ? [document.slice(0, 9)] : [])])];
  }

  private whose(set: ImportArchiveSet, documents: readonly string[]): Whose {
    return { documents: new Set(documents), hmacs: documents.map((document) => this.archive.filterOf(set, { document }).document_hmac!) };
  }

  // ─── Sales of the customer ──────────────────────────────────────────────

  /**
   * Rows the index gives for the document of the customer because they sold
   * them, not because they bought: the index has the document of the seller
   * when the one of the third party is blank. Only the row says it, so the
   * ones of the tables with both columns are read; one that cannot be checked
   * is not shown as theirs.
   */
  private async ofSomebodyElse(sets: readonly SalesSet[], whose: Whose, chunks: Chunks): Promise<{ rows: { copy: number; row_number: number }[]; unchecked: boolean }> {
    const doubtful = sets.filter((s) => s.somebody_else);
    if (doubtful.length === 0) return { rows: [], unchecked: false };
    const entries = onceEach(await this.entries(Prisma.sql`e."archive_id" = ANY(${idsOf(doubtful)}::int[]) AND e."document_hmac" = ANY(${[...whose.hmacs]}::text[])`, null), doubtful);
    const copyOf = new Map(doubtful.map(({ set, copy }) => [set.id, copy]));
    const objects = new Map<string, Entry[]>();
    for (const entry of entries) {
      const key = `${entry.archive_id}:${entry.chunk}`;
      objects.set(key, [...(objects.get(key) ?? []), entry]);
    }
    let unchecked = false;
    const found = await Promise.all(
      [...objects.values()].map(async (of, i) => {
        try {
          if (i < MAX_SCANNED_CHUNKS) return (await this.read(of, sets, whose, chunks)).filter((row) => !row.theirs).map((row) => row.entry);
        } catch (error) {
          // Already told by `readChunk`.
          if (!(error instanceof VendixHttpException)) throw error;
        }
        unchecked = true;
        return of;
      }),
    );
    return { rows: found.flat().map((entry) => ({ copy: copyOf.get(entry.archive_id)!, row_number: entry.row_number })), unchecked };
  }

  /**
   * One row per sale of the customer, from the index of documents. In a sheet
   * with their products the rows of a number and a day are one sale (a blank
   * day is the one of its other rows), and it is left out when the sheet of
   * sales of the same book already has it: the same number, however it is
   * written, and not on another day.
   */
  private async groups(sets: readonly SalesSet[], whose: Whose, foreign: readonly { copy: number; row_number: number }[], after: Cursor | null, take: number): Promise<Group[]> {
    const store = { store_id: this.access.context().store_id };
    const past = after && Prisma.sql`(g."archive_id", g."row_number") < (${after.archive_id}::int, ${after.row_number}::int)`;
    const beyond = !after
      ? Prisma.empty
      : after.entry_date === null
        ? Prisma.sql`AND g."entry_date" IS NULL AND ${past}`
        : Prisma.sql`AND (g."entry_date" < ${after.entry_date}::date OR g."entry_date" IS NULL OR (g."entry_date" = ${after.entry_date}::date AND ${past}))`;
    return importScopedQueryRaw<Group[]>(
      this.prisma.withoutScope(),
      importScopedSql`WITH sets AS (
          SELECT * FROM unnest(${sets.map((s) => s.set.id)}::int[], ${sets.map((s) => s.copy)}::int[], ${sets.map((s) => s.book)}::int[], ${sets.map((s) => s.lines)}::boolean[], ${sets.map((s) => s.prefix)}::boolean[]) AS s(id, copy, book, lines, prefix)
        ), somebody_else AS (
          SELECT * FROM unnest(${foreign.map((row) => row.copy)}::int[], ${foreign.map((row) => row.row_number)}::int[]) AS f(copy, row_number)
        ), once AS MATERIALIZED (
          SELECT DISTINCT ON (s.copy, e."row_number") s.copy, s.book, s.lines, s.prefix, ${keySql(Prisma.sql`e."document_number"`)} AS key, e.*
          FROM (SELECT * FROM "import_archive_entries" x WHERE ${tenantSql(store, 'x')} AND x."document_hmac" = ANY(${[...whose.hmacs]}::text[]) OFFSET 0) e
          JOIN sets s ON s.id = e."archive_id"
          WHERE e."state" <> 'erased' AND e."chunk" IS NOT NULL AND (s.copy, e."row_number") NOT IN (SELECT f.copy, f.row_number FROM somebody_else f)
          ORDER BY s.copy, e."row_number", e."archive_id" DESC
        ), dated AS (
          SELECT o.*, COALESCE(o."entry_date", CASE WHEN o.lines AND o."document_number" IS NOT NULL AND MIN(o."entry_date") OVER sale = MAX(o."entry_date") OVER sale THEN MIN(o."entry_date") OVER sale END) AS day
          FROM once o WINDOW sale AS (PARTITION BY o.copy, o."document_number")
        ), marked AS (
          SELECT o.*, CASE
              WHEN NOT o.lines THEN o."row_number"
              WHEN o."document_number" IS NULL THEN o."row_number" - ROW_NUMBER() OVER (PARTITION BY o.copy, o.lines, o."document_number", o.day ORDER BY o."row_number")
            END AS run
          FROM dated o
        ), g AS (
          SELECT m.book, m.lines, m.prefix, m.key, m.day AS "entry_date", m."document_number", COUNT(*)::int AS rows, MIN(m."row_number") AS "row_number",
            (ARRAY_AGG(m."archive_id" ORDER BY m."row_number"))[1] AS "archive_id",
            (ARRAY_AGG(m."chunk" ORDER BY m."row_number"))[1] AS "chunk",
            (ARRAY_AGG(m."document_hmac" ORDER BY m."row_number"))[1] AS "document_hmac",
            (ARRAY_AGG(m."total" ORDER BY m."row_number"))[1] AS "total"
          FROM marked m GROUP BY m.copy, m.book, m.lines, m.prefix, m.key, m."document_number", m.day, m.run
        ), said AS (
          -- Each sale of a sheet of sales, by its number («k»), by the figure of it («t», «x»: one of the two has the prefix apart) and by its day.
          SELECT h.book, s.label, s.day FROM (SELECT o.*, ${tailSql(Prisma.sql`o.key`)} AS tail, COALESCE(o."entry_date"::text, '') AS day FROM once o WHERE NOT o.lines) h
          CROSS JOIN LATERAL (VALUES
            ('k' || h.key, h.day), ('k' || h.key, 'any'), ('x' || h.tail, h.day), ('x' || h.tail, 'any'),
            (CASE WHEN h.prefix THEN 't' || h.key END, h.day), (CASE WHEN h.prefix THEN 't' || h.key END, 'any'),
            ('day', h.day), (CASE WHEN h.key IS NULL THEN 'unnumbered' END, h.day)
          ) AS s(label, day) WHERE s.label IS NOT NULL
        ), hidden AS (
          SELECT DISTINCT p."archive_id", p."row_number" FROM (
            SELECT l."archive_id", l."row_number", l.book, s.label, s.day
            FROM (SELECT g.*, ${tailSql(Prisma.sql`g.key`)} AS tail, COALESCE(g."entry_date"::text, '') AS day FROM g WHERE g.lines) l
            CROSS JOIN LATERAL (VALUES
              ('k' || l.key), ('t' || l.tail), (CASE WHEN l.prefix THEN 'x' || l.key END)
            ) AS n(label)
            -- The same day, or one of the two does not say it.
            CROSS JOIN LATERAL (VALUES (n.label, l.day), (n.label, CASE WHEN l.day = '' THEN 'any' ELSE '' END), (CASE WHEN l.key IS NULL THEN 'day' ELSE 'unnumbered' END, l.day)) AS s(label, day)
          ) p JOIN said h ON h.book = p.book AND h.label = p.label AND h.day = p.day
        )
        SELECT g."archive_id", g."row_number", g."chunk", g."entry_date"::text AS "entry_date", g."document_number", g."document_hmac", g."total"::text AS "total", g.rows
        FROM g
        WHERE NOT EXISTS (SELECT 1 FROM hidden d WHERE d."archive_id" = g."archive_id" AND d."row_number" = g."row_number") ${beyond}
        ORDER BY g."entry_date" DESC NULLS LAST, g."archive_id" DESC, g."row_number" DESC LIMIT ${take}`,
    );
  }

  /** What a list shows of a group. If its object cannot be read, what the index says and why there is no more. */
  private async viewsOf(group: Group, sets: readonly SalesSet[], whose: Whose, chunks: Chunks): Promise<{ views: CustomerPurchaseView[]; cut: boolean }> {
    const { lines } = setOf(sets, group);
    const view = { archive_id: group.archive_id, row_number: group.row_number, date: group.entry_date, number: group.document_number, total: lines ? null : group.total, source_state: null, note: null };
    try {
      if (!lines) {
        const [head] = await this.read([group], sets, whose, chunks);
        return { views: [{ ...view, number: numberOf(head, whose), source_state: head.state }], cut: false };
      }
      const views: CustomerPurchaseView[] = [];
      const add = async (head: ReadRow): Promise<SaleRow[]> => {
        const rows = await this.saleFrom(head, sets, whose, chunks);
        const { total, by_line } = saleTotalOf(rows.flatMap((row) => (row.line ? [row.line] : [])));
        views.push({
          ...view,
          archive_id: head.entry.archive_id,
          row_number: head.entry.row_number,
          number: numberOf(head, whose),
          total: rows.length > MAX_LINES && by_line ? null : textOf(total),
          source_state: head.state,
          note: by_line === null ? TOTAL_TEXT : null,
        });
        return rows;
      };
      if (group.document_number !== null) {
        // «9» may be FE-9 and POS-9, with the prefix in another column.
        const heads = new Map<string | undefined, ReadRow>();
        for (const row of await this.sameNumber(group, sets, whose, chunks)) if (row.theirs && !heads.has(row.number?.key)) heads.set(row.number?.key, row);
        for (const head of heads.values()) await add(head);
        return { views, cut: false };
      }
      let next: Entry | undefined = group;
      const last = group.row_number + group.rows - 1;
      let seen = 0;
      while (next && seen < MAX_LINES) {
        const rows = await add((await this.read([next], sets, whose, chunks))[0]);
        seen += rows.length;
        const end = rows[rows.length - 1].entry;
        // Without a number in the index, more than one sale may follow.
        next = end.row_number < last ? (await this.after(end, sets, 1))[0] : undefined;
      }
      return { views, cut: next !== undefined };
    } catch (error) {
      // Already told by `readChunk`.
      if (!(error instanceof VendixHttpException)) throw error;
      return { views: [{ ...view, note: UNREAD_TEXT }], cut: false };
    }
  }

  // ─── Rows of a sale ─────────────────────────────────────────────────────

  /**
   * Every row of the sale `head` starts, in its own sheet: the ones with its
   * number, or the ones that follow it when the index does not have the number.
   */
  private async saleFrom(head: ReadRow, sets: readonly SalesSet[], whose: Whose, chunks: Chunks): Promise<SaleRow[]> {
    if (head.entry.document_number === null) return this.withNext([head], sets, whose, chunks);
    const rows = (await this.sameNumber(head.entry, sets, whose, chunks)).filter((row) => row.number?.key === head.number?.key);
    return this.withNext(rows.length ? rows : [head], sets, whose, chunks);
  }

  /** The rows of its sheet with the number the index has, of its day: a blank one is the one of the others. */
  private async sameNumber(entry: Entry, sets: readonly SalesSet[], whose: Whose, chunks: Chunks): Promise<ReadRow[]> {
    const { copy } = setOf(sets, entry);
    const rows = await this.numbered(sets.filter((s) => s.copy === copy), [entry.document_number!], sets, whose, chunks);
    const days = new Set(rows.flatMap((row) => row.entry.entry_date ?? []));
    return days.size <= 1 ? rows : rows.filter((row) => row.entry.entry_date === entry.entry_date);
  }

  /** Rows with one of those numbers, one of each row of the file. A sale of somebody else is left out. */
  private async numbered(sheets: readonly SalesSet[], numbers: readonly string[], sets: readonly SalesSet[], whose: Whose, chunks: Chunks): Promise<ReadRow[]> {
    // In a sheet with the document of the seller, only the row says whose it is.
    const sure = idsOf(sheets.filter((s) => !s.somebody_else));
    const entries = await this.withNumber(
      sheets,
      numbers,
      Prisma.sql`AND (e."document_hmac" IS NULL OR e."document_hmac" = ANY(${[...whose.hmacs]}::text[]) OR NOT (e."archive_id" = ANY(${sure}::int[])))`,
    );
    return (await this.read(entries, sets, whose, chunks)).filter((row) => row.theirs !== false);
  }

  private async withNumber(sheets: readonly SalesSet[], numbers: readonly string[], where: Prisma.Sql = Prisma.empty): Promise<Entry[]> {
    const found = await this.entries(
      Prisma.sql`e."archive_id" = ANY(${idsOf(sheets)}::int[]) ${where}`,
      MAX_LINES * 4,
      Prisma.sql`(SELECT f.* FROM unnest(${[...numbers]}::text[]) AS n(number) CROSS JOIN LATERAL (
        SELECT * FROM "import_archive_entries" x WHERE ${tenantSql({ store_id: this.access.context().store_id }, 'x')} AND x."document_number" = n.number OFFSET 0
      ) f)`,
    );
    return onceEach(found, sheets);
  }

  /** The rows below that leave the number blank because it is the one above, at the end of each stretch of rows. */
  private async withNext(rows: readonly SaleRow[], sets: readonly SalesSet[], whose: Whose, chunks: Chunks): Promise<SaleRow[]> {
    const all: SaleRow[] = [];
    for (const [i, row] of rows.entries()) {
      all.push(row);
      if (all.length > MAX_LINES) break;
      if (rows[i + 1]?.entry.row_number === row.entry.row_number + 1) continue;
      all.push(...(await this.following(row, rows[0], sets, whose, chunks, MAX_LINES + 1 - all.length)));
    }
    return all;
  }

  private async following(last: SaleRow, head: SaleRow, sets: readonly SalesSet[], whose: Whose, chunks: Chunks, room: number): Promise<SaleRow[]> {
    const found: SaleRow[] = [];
    const ofTheSale = (entry: Entry): boolean =>
      entry.document_number === null &&
      (entry.document_hmac === null || whose.hmacs.includes(entry.document_hmac)) &&
      (entry.entry_date === null || entry.entry_date === head.entry.entry_date);
    for (let from = last.entry; found.length < room; ) {
      const next = await this.after(from, sets, NEXT_ROWS);
      const end = next.findIndex((entry, i) => entry.row_number !== from.row_number + 1 + i || !ofTheSale(entry));
      const rows = await this.read(end < 0 ? next : next.slice(0, end), sets, whose, chunks);
      // Without a number to tell, a row that says whose it is or when starts another sale.
      const stop = rows.findIndex(
        (row) => row.line === null || (row.number ? row.number.key !== head.number?.key : head.number === null && (row.entry.document_hmac !== null || row.entry.entry_date !== null)),
      );
      found.push(...(stop < 0 ? rows : rows.slice(0, stop)));
      if (end >= 0 || stop >= 0 || next.length < NEXT_ROWS) break;
      from = next[next.length - 1];
    }
    return found.slice(0, room);
  }

  /** The products of a sale, in the sheet of products of the same book. */
  private async linesElsewhere(own: SalesSet, head: SaleRow, sets: readonly SalesSet[], whose: Whose, chunks: Chunks): Promise<{ rows: SaleRow[]; note: string | null }> {
    const sheets = sets.filter((s) => s.book === own.book && s.lines && s.set.id !== own.set.id && (s.set.kind === SALES_KIND || !PURCHASES_SHEET.test(s.set.name)));
    if (sheets.length === 0) return { rows: [], note: NO_LINES_TEXT };
    if (!head.number) return { rows: [], note: LINES_NOT_FOUND_TEXT };
    const { number } = head;
    // «FV» in a column and «120» in another, and only «120» with the products: only if no other sale has that number.
    const sameSheet = sets.filter((s) => s.copy === own.copy);
    const bareIsOne = number.bare !== number.text && (await this.withNumber(sameSheet, [number.bare])).length === 1;
    const isIt = (row: SaleRow): boolean =>
      row.number?.key === number.key || (bareIsOne && row.number !== null && row.number.text === row.number.bare && row.number.key === saleKey(number.bare));

    // The index may have the order instead: the sheet of sales has the same one.
    const numbers = [...writtenAs(number), ...(head.entry.document_number === null ? [] : [head.entry.document_number])];
    let rows = (await this.numbered(sheets, numbers, sets, whose, chunks)).filter(isIt);
    if (rows.length === 0) rows = (await this.read(await this.alike(sheets, number), sets, whose, chunks)).filter((row) => row.theirs !== false && isIt(row));
    let cut = false;
    if (rows.length === 0) {
      // «Número», «Documento»: the index does not take them for the number of a sale.
      const { entries, more } = await this.withoutNumber(sheets);
      cut = more;
      rows = (await this.read(entries, sets, whose, chunks)).filter((row) => row.theirs !== false && isIt(row));
    }
    if (rows.length === 0) return { rows, note: cut ? TOO_LONG_TEXT : LINES_NOT_FOUND_TEXT };
    const { entry_date } = head.entry;
    const sameDay = rows.filter((row) => row.entry.entry_date === null || entry_date === null || row.entry.entry_date === entry_date);
    // On another day it is another sale with that number, unless the same file says it («Fecha de entrega»).
    rows = sameDay.length ? sameDay : rows.filter((row) => row.theirs === null && setOf(sets, row.entry).set.source.sha256 === own.set.source.sha256);
    if (rows.length === 0) return { rows, note: LINES_NOT_FOUND_TEXT };
    // Two sheets with the products of the same sale say the same.
    const first = setOf(sets, rows[0].entry).copy;
    return { rows: await this.withNext(rows.filter((row) => setOf(sets, row.entry).copy === first), sets, whose, chunks), note: null };
  }

  /** The rows with that number written in any other way («FV 0120» of «FV-120»). */
  private async alike(sheets: readonly SalesSet[], number: SaleNumber): Promise<Entry[]> {
    const keys = [...new Set([number.key, saleKey(number.bare)])];
    return onceEach(await this.entries(Prisma.sql`e."archive_id" = ANY(${idsOf(sheets)}::int[]) AND ${keySql(Prisma.sql`e."document_number"`)} = ANY(${keys}::text[])`, MAX_LINES * 4), sheets);
  }

  /** The rows of those sheets whose number the index does not have, or has another one for, of a few objects. */
  private async withoutNumber(sheets: readonly SalesSet[]): Promise<{ entries: Entry[]; more: boolean }> {
    const store = { store_id: this.access.context().store_id };
    const ids = idsOf(sheets);
    const unknown = Prisma.sql`(e."document_number" IS NULL OR e."archive_id" = ANY(${idsOf(sheets.filter((s) => !s.indexed))}::int[]))`;
    const chunks = await importScopedQueryRaw<{ archive_id: number; chunk: number }[]>(
      this.prisma.withoutScope(),
      importScopedSql`SELECT DISTINCT e."archive_id", e."chunk" FROM "import_archive_entries" e
        WHERE ${tenantSql(store, 'e')} AND e."archive_id" = ANY(${ids}::int[]) AND ${unknown} AND e."chunk" IS NOT NULL AND e."state" <> 'erased'
        ORDER BY e."archive_id" DESC, e."chunk" LIMIT ${MAX_SCANNED_CHUNKS + 1}`,
    );
    const read = chunks.slice(0, MAX_SCANNED_CHUNKS);
    if (read.length === 0) return { entries: [], more: false };
    const entries = await this.entries(
      Prisma.sql`e."archive_id" = ANY(${ids}::int[]) AND ${unknown}
        AND (e."archive_id", e."chunk") IN (SELECT * FROM unnest(${read.map((c) => c.archive_id)}::int[], ${read.map((c) => c.chunk)}::int[]))`,
      null,
    );
    return { entries: onceEach(entries, sheets), more: chunks.length > MAX_SCANNED_CHUNKS };
  }

  private async after(entry: Entry, sets: readonly SalesSet[], take: number): Promise<Entry[]> {
    const { copy } = setOf(sets, entry);
    const same = sets.filter((s) => s.copy === copy);
    const found = await this.entries(
      Prisma.sql`e."archive_id" = ANY(${idsOf(same)}::int[]) AND e."row_number" > ${entry.row_number}::int AND e."row_number" <= ${entry.row_number + take}::int`,
      null,
    );
    return onceEach(found, same);
  }

  private async entries(where: Prisma.Sql, take: number | null, from: Prisma.Sql = Prisma.sql`"import_archive_entries"`): Promise<Entry[]> {
    return importScopedQueryRaw<Entry[]>(
      this.prisma.withoutScope(),
      importScopedSql`SELECT e."archive_id", e."row_number", e."chunk", e."entry_date"::text AS "entry_date", e."document_number", e."document_hmac", e."total"::text AS "total"
        FROM ${from} e
        WHERE ${tenantSql({ store_id: this.access.context().store_id }, 'e')} AND e."state" <> 'erased' AND e."chunk" IS NOT NULL AND ${where}
        ORDER BY e."row_number", e."archive_id" DESC ${take === null ? Prisma.empty : Prisma.sql`LIMIT ${take}`}`,
    );
  }

  private async read(entries: readonly Entry[], sets: readonly SalesSet[], whose: Whose, chunks: Chunks): Promise<ReadRow[]> {
    return Promise.all(
      entries.map(async (entry) => {
        const { set, somebody_else } = setOf(sets, entry);
        const { chunk, columns } = await chunks.of(set, entry.chunk);
        const row = chunk.rows.get(entry.row_number);
        if (!row) throw this.archive.unreadable(set, new Error(`row ${entry.row_number} is not in chunk ${entry.chunk} of archive ${set.id}`), true);
        const { cells } = row;
        const theirs = somebody_else ? columns.isOf(cells, whose.documents) : entry.document_hmac === null ? null : whose.hmacs.includes(entry.document_hmac);
        return { entry, number: columns.numberOf(cells), line: columns.lineOf(cells), theirs, state: columns.stateOf(cells)?.slice(0, STATE_CHARS) ?? null };
      }),
    );
  }

  // ─── Products and trace ─────────────────────────────────────────────────

  /** The products of the store by SKU, also by the one of a variant. */
  private async productsOf(skus: readonly string[]): Promise<Map<string, { id: number; name: string }>> {
    if (skus.length === 0) return new Map();
    const { store_id } = this.access.context();
    const sku = { in: [...new Set(skus)], mode: 'insensitive' as const };
    const [products, variants] = await Promise.all([
      this.prisma.products.findMany({ where: { store_id, sku }, select: { id: true, name: true, sku: true } }),
      this.prisma.product_variants.findMany({ where: { sku, products: { store_id } }, select: { sku: true, products: { select: { id: true, name: true } } } }),
    ]);
    return new Map([
      ...variants.map((variant) => [variant.sku.toLowerCase(), { id: variant.products.id, name: variant.products.name }] as const),
      ...products.flatMap((product) => (product.sku ? [[product.sku.toLowerCase(), { id: product.id, name: product.name }] as const] : [])),
    ]);
  }

  /** Whose purchases were looked at, never their document. */
  private async recordList(customerId: number, groups: readonly Group[]): Promise<void> {
    const { user_id, store_id, organization_id } = this.access.context();
    await this.audit.log({
      userId: user_id,
      storeId: store_id,
      organizationId: organization_id,
      action: IMPORT_ARCHIVE_AUDIT_ACTIONS.searched,
      resource: 'import_run',
      metadata: { kind: SALES_KIND, customer_id: customerId, archive_ids: [...new Set(groups.map((group) => group.archive_id))] },
    });
  }

  // ─── Pages ──────────────────────────────────────────────────────────────

  /**
   * Signed for who asks and the customer, as the one of the archive: only the
   * first page is audited, and nobody makes up a «next» one to skip it.
   */
  private cursorTo(customerId: number, { entry_date, archive_id, row_number }: Cursor): string {
    const { store_id, user_id } = this.access.context();
    const place = `${entry_date ?? ''}:${archive_id}:${row_number}`;
    const signature = createHmac('sha256', importArchiveSecret() ?? '')
      .update(`cursor:${JSON.stringify([store_id, user_id, 'customer-purchases', customerId, place])}`)
      .digest('hex')
      .slice(0, 32);
    return Buffer.from(`${place}:${signature}`).toString('base64url');
  }

  private cursorFrom(customerId: number, cursor: string): Cursor {
    const [, date, archive, row] = /^(\d{4}-\d{2}-\d{2})?:(\d{1,10}):(\d{1,10}):[a-f0-9]{32}$/.exec(Buffer.from(cursor, 'base64url').toString('utf8')) ?? [];
    const place = { entry_date: date ?? null, archive_id: Number(archive), row_number: Number(row) };
    if (!archive || this.cursorTo(customerId, place) !== cursor) throw new VendixHttpException(ErrorCodes.SYS_VALIDATION_001, CURSOR_TEXT);
    return place;
  }
}

/** Which sets are of the same book, and which are the same table kept twice. */
function related(sets: readonly ImportArchiveSet[]): SalesSet[] {
  const books = new Map<string, number>();
  const parent = sets.map((_, at) => at);
  const top = (at: number): number => (parent[at] === at ? at : (parent[at] = top(parent[at])));
  sets.forEach((set, at) => {
    for (const key of [`run:${set.run.id}`, `file:${set.source.sha256}`]) {
      const other = books.get(key);
      if (other === undefined) books.set(key, at);
      else parent[top(at)] = top(other);
    }
  });
  const copies = new Map<string, number>();
  return sets.flatMap((set, at) => {
    const columns = new SalesHistoryColumns(columnNames(set.columns));
    const lines = columns.hasLines;
    // Another type is only of use for the products of a sale, by its number.
    if (set.kind !== SALES_KIND && !(lines && columns.hasNumber)) return [];
    const key = `${set.source.sha256}:${set.table_key}`;
    if (!copies.has(key)) copies.set(key, copies.size);
    return [{ set, book: top(at), copy: copies.get(key)!, lines, prefix: columns.hasPrefix, indexed: columns.indexed, somebody_else: columns.mayBeOfSomebodyElse }];
  });
}

/** {@link saleKey} of a column of the index, `null` without a number. */
const keySql = (number: Prisma.Sql): Prisma.Sql => Prisma.sql`NULLIF(trim(BOTH '-' FROM regexp_replace(regexp_replace(regexp_replace(regexp_replace(
  regexp_replace(upper(${number}), '^([0-9]+)[.,]0+$', '\\1'), '[^A-Z0-9]+', '-', 'g'), '([A-Z])([0-9])', '\\1-\\2', 'g'), '([0-9])([A-Z])', '\\1-\\2', 'g'), '(^|-)0+(?=[0-9])', '\\1', 'g')), '')`;
/** «120» of «FV-120». */
const tailSql = (key: Prisma.Sql): Prisma.Sql => Prisma.sql`regexp_replace(${key}, '^.*-', '')`;

const setOf = (sets: readonly SalesSet[], { archive_id }: Pick<Entry, 'archive_id'>): SalesSet => sets.find(({ set }) => set.id === archive_id)!;

const idsOf = (sheets: readonly SalesSet[]): number[] => sheets.map(({ set }) => set.id);

/** Rows by their place in the file; of a row kept twice, the newest (they come first). */
function onceEach(entries: readonly Entry[], sheets: readonly SalesSet[]): Entry[] {
  const copyOf = new Map(sheets.map(({ set, copy }) => [set.id, copy]));
  const seen = new Set<string>();
  return entries.filter(({ archive_id, row_number }) => {
    const key = `${copyOf.get(archive_id)}:${row_number}`;
    return !seen.has(key) && seen.add(key);
  });
}

/** The ways the other sheet may have the same number. */
function writtenAs({ text, bare }: SaleNumber): string[] {
  const parts = text.match(/\p{L}+|\d+/gu) ?? [];
  const all = [text, bare, ...(parts.length === 2 ? ['', '-', ' '].map((separator) => parts.join(separator)) : [])];
  const plain = all.map((number) => number.replace(/^0+(?=\d)/, ''));
  return [...new Set([...all, ...plain].flatMap((number) => [number, number.toUpperCase(), number.toLowerCase()]))];
}

/** «Documento» may hold the one of the customer: it is not the number of their sale. */
function numberOf({ number, entry }: SaleRow, { documents }: Whose): string | null {
  if (number === null) return entry.document_number;
  return documents.has(canonicalImportDocument(number.bare) ?? '') ? null : number.text;
}

/** The day of a sale may only be in one of its rows. */
const dateOf = (rows: readonly SaleRow[]): string | null => rows.find((row) => row.entry.entry_date !== null)?.entry.entry_date ?? null;

const textOf = (total: number | null): string | null => (total === null ? null : String(total));
