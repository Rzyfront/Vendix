import { createHmac, timingSafeEqual } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuditService } from '@common/audit/audit.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { importScopedQueryRaw, importScopedSql, tenantSql } from '../../common/import-tenant-sql';
import { IMPORT_PERMISSIONS } from '../../contracts/imports-contract';
import { ImportRunAccessService } from '../../staging/import-run-access.service';
import { canonicalImportDocument, importArchiveSecret, importNameWords } from '../import-archive-index';
import { IMPORT_ARCHIVE_AUDIT_ACTIONS, ImportArchiveQueryService, columnNames, type ImportArchiveChunk, type ImportArchiveSet } from '../import-archive-query.service';
import { SalesHistoryColumns, isOfReturns, saleKey, saleTotalOf, saysReturns, settledLines, type SaleLineCells, type SaleNumber } from './sales-history-columns';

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
/** Rows of the index looked at for a number. */
const MAX_FOUND = MAX_LINES * 4;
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
const NO_TOTAL_TEXT = 'No encontramos el total de esta compra en el archivo.';
const MANY_TOTALS_TEXT = 'El archivo trae varios totales y no deja claro cuál es el de esta compra.';
const LOOSE_TEXT = 'Hay más productos con este número y el archivo no deja claro si son de esta compra. Búscalos en los datos del sistema anterior.';
const LONG_TEXT = 'Hay filas sin número de factura que no pudimos separar aquí. Búscalas en los datos del sistema anterior.';
const NO_LINES_TEXT = 'El archivo no trae los productos de esta compra.';
const LINES_NOT_FOUND_TEXT = 'No encontramos los productos de esta compra en el archivo.';
const AMBIGUOUS_TEXT = 'Hay más de una venta con este número y el archivo no deja claro qué productos son de esta compra. Búscalos en los datos del sistema anterior.';
const TOO_LONG_TEXT = 'La hoja de productos es muy grande para encontrar aquí los de esta compra. Búscalos en los datos del sistema anterior.';
const MANY_LINES_TEXT = `Tiene más de ${MAX_LINES} productos y no sumamos aquí su total.`;
const RETURNED_TEXT = 'El archivo dice que algo de esta compra se devolvió.';
const RETURNED_TOTAL_TEXT = `${RETURNED_TEXT} No deja claro el total.`;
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
  /** Of a document: the mark of a number that is not in clear (`importNumberHmac`) says nothing of whose the row is, as if there were none. */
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
  /** One row per sale that names a product: its rows may tell it is one per product ({@link CustomerSalesHistoryService.withLines}). */
  may_have_lines: boolean;
  /** The index has the number of each row that says one. */
  in_index: boolean;
  /** Its number comes in two columns, and the index has it without its prefix. */
  prefix: boolean;
  /** The index has the number of the sale, not the one of its order. */
  indexed: boolean;
  /** «Cédula vendedor»: a document of the index may be of whoever sold. */
  somebody_else: boolean;
  /** Its rows are returns: they have the number of a sale and are not another one. `null`: only its rows tell ({@link CustomerSalesHistoryService.withReturns}). */
  returns: boolean | null;
  /** The index has the total of the sale, not its cost nor its gross. */
  indexed_total: boolean;
}

/** Where a page ended. */
type Cursor = Pick<Entry, 'entry_date' | 'archive_id' | 'row_number'>;

interface SaleRow {
  entry: Entry;
  number: SaleNumber | null;
  line: SaleLineCells | null;
  /** The row is of the customer; `null`: it does not say whose. */
  theirs: boolean | null;
  /** Who bought, by their name; `null`: it does not say. */
  customer: string | null;
  /** Of the whole sale, when the row is all of it. */
  total: string | null;
  /** It has several totals, and none is sure. */
  many_totals: boolean;
  /** It says something came back. */
  returned: boolean;
}

/** The rows of a sale. `loose`: there are more with its number, and nobody knows whose they are. */
interface Sale {
  rows: SaleRow[];
  loose: boolean;
}

/** A row with what the one above it says for it. */
interface PlacedRow {
  row: ReadRow;
  day: string | null;
  theirs: boolean | null;
  customer: string | null;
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
    const chunks = new Chunks(this.archive);
    const all = documents.length ? await this.withReturns(related(await this.archive.openSets([SALES_KIND])), chunks) : [];
    const kept = all.filter((s) => !s.returns);
    const coming = documents.length > 0 && (kept.some(({ set }) => set.status === 'pending' || set.status === 'writing') || (await this.isToBeKept()));
    const left = await this.leftOut(all, documents);
    if (kept.length === 0) {
      const notice = [...(coming ? [PENDING_TEXT] : []), ...left].join(' ');
      return { data: [], next_cursor: null, ...(notice ? { notice } : {}) };
    }
    const whose = this.whose(kept[0].set, documents);
    const sets = await this.withLines(kept, whose);
    const { rows: foreign, unchecked } = await this.ofSomebodyElse(sets, whose, chunks);
    const groups = await this.groups(sets, whose, foreign, after, limit + 1);
    const shown = groups.slice(0, limit);
    const found = await Promise.all(shown.map((group) => this.viewsOf(group, sets, whose, chunks)));
    if (after === null) await this.recordList(customerId, shown);
    const notices = [
      ...(coming ? [PENDING_TEXT] : []),
      // For good, so only to who bought here; not when another import of that file has it whole.
      ...((groups.length > 0 || after !== null) && sets.some(({ set, copy }) => set.status === 'failed' && !sets.some((s) => s.copy === copy && s.set.status === 'complete')) ? [FAILED_TEXT] : []),
      ...(unchecked ? [UNCHECKED_TEXT] : []),
      ...(found.some((group) => group.cut) ? [LONG_TEXT] : []),
      ...left,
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
    const chunks = new Chunks(this.archive);
    const found = documents.length ? await this.withReturns(related(await this.archive.openSets(LINES_KINDS)), chunks) : [];
    const sets = found.length ? await this.withLines(found, this.whose(found[0].set, documents)) : [];
    const own = sets.find(({ set, returns }) => !returns && set.id === archiveId && set.kind === SALES_KIND);
    const whose = own ? this.whose(own.set, documents) : { documents: new Set<string>(), hmacs: [] };
    const [entry] = own ? await this.entries(Prisma.sql`e."archive_id" = ${archiveId} AND e."row_number" = ${rowNumber} AND e."document_hmac" = ANY(${[...whose.hmacs]}::text[])`, 1) : [];
    if (!own || !entry) throw new VendixHttpException(ErrorCodes.IMPORT_SOURCE_NOT_FOUND, PURCHASE_TEXT);

    const [head] = await this.read([entry], sets, whose, chunks);
    if (!head.theirs) throw new VendixHttpException(ErrorCodes.IMPORT_SOURCE_NOT_FOUND, PURCHASE_TEXT);
    const { rows: sale, loose } = own.lines ? await this.saleFrom(head, sets, whose, chunks) : { rows: [head], loose: false };
    // One row that names a product may be the whole sale, with its products in another sheet.
    const by_itself = own.lines && !(own.may_have_lines && sale.length === 1);
    const elsewhere = by_itself ? { rows: sale, note: null } : await this.linesElsewhere(own, head, sets, whose, chunks);
    const { rows, note } = own.may_have_lines && head.line && elsewhere.note === NO_LINES_TEXT ? { rows: sale, note: null } : elsewhere;
    const sold = rows.flatMap((row) => (row.line ? [{ row_number: row.entry.row_number, line: row.line }] : []));
    const { total, by_line } = saleTotalOf(sold.map(({ line }) => line), by_itself || head.total === null ? null : Number(head.total));
    // Cut, the sum of its lines is not its total.
    const mixed = by_itself && by_line === true && isMixed(rows);
    const said = loose || mixed ? null : by_itself ? (sold.length > MAX_LINES && by_line ? null : textOf(total)) : head.total;
    const shown = sold.slice(0, MAX_LINES);
    const totals = settledLines(sold.map(({ line }) => line)).map((line) => line.total);
    const untold = by_line === null && totals.some((one) => one !== null) ? TOTAL_TEXT : null;
    const products = await this.productsOf(shown.flatMap(({ line }) => (line.sku ? [line.sku] : [])));
    await this.archive.record(own.set, IMPORT_ARCHIVE_AUDIT_ACTIONS.row_viewed, { row_number: rowNumber, customer_id: customerId });
    return {
      archive_id: archiveId,
      row_number: rowNumber,
      date: entry.entry_date ?? dateOf(sale),
      number: numberOf(head, whose),
      total: said,
      source_state: head.state,
      note: loose ? LOOSE_TEXT : !by_itself && head.many_totals ? MANY_TOTALS_TEXT : (returnOf(by_itself ? rows : [head], mixed) ?? noteOf(said, by_itself && by_line === null, by_itself && sold.length > MAX_LINES)),
      lines: shown.map(({ row_number, line }, at) => ({
        row_number,
        sku: line.sku,
        name: line.name,
        quantity: line.quantity,
        unit_price: line.unit_price,
        total: by_line ? totals[at] : null,
        product: (line.sku && products.get(line.sku.toLowerCase())) || null,
      })),
      lines_note: sold.length > MAX_LINES ? LINES_CUT_TEXT : (note ?? (by_itself ? null : (untold ?? (head.returned ? null : returnOf(rows, false))))),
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

  /** Whether some import with past sales has not kept any of them yet. */
  private async isToBeKept(): Promise<boolean> {
    const { store_id, organization_id, user_id } = this.access.context();
    const run = await this.prisma.import_runs.findFirst({
      where: {
        store_id,
        organization_id,
        ...(this.access.canOpen({ user_id: 0 }) ? {} : { user_id }),
        archive_status: { in: ['pending', 'writing'] },
        tables: { some: { unsupported_kind: SALES_KIND } },
        archives: { none: {} },
      },
      select: { id: true },
    });
    return run !== null;
  }

  /**
   * «Factura, Cliente, Producto, Total» may have a row per sale or per
   * product. For this customer it is per product when a number of theirs is in
   * several rows of a day, or the row below leaves blank the number or whose it
   * is; not next to a sheet that does have the products.
   */
  private async withLines(sets: readonly SalesSet[], whose: Whose): Promise<SalesSet[]> {
    const sales = sets.filter((s) => s.set.kind === SALES_KIND && !s.returns);
    const beside = (s: SalesSet, same: (other: SalesSet) => boolean) => sales.some((other) => other.lines && same(other));
    const doubtful = sales.filter((s) => s.may_have_lines && !beside(s, (other) => other.set.source.sha256 === s.set.source.sha256));
    if (doubtful.length === 0) return [...sets];
    const alone = doubtful.filter((s) => !beside(s, (other) => other.book === s.book));
    const store = { store_id: this.access.context().store_id };
    const theirs = [...whose.hmacs];
    const found = await importScopedQueryRaw<{ archive_id: number }[]>(
      this.prisma.withoutScope(),
      importScopedSql`SELECT DISTINCT e."archive_id" FROM (
          SELECT * FROM "import_archive_entries" x WHERE ${tenantSql(store, 'x')} AND x."document_hmac" = ANY(${theirs}::text[]) OFFSET 0
        ) e
        WHERE e."archive_id" = ANY(${idsOf(doubtful)}::int[]) AND e."state" <> 'erased' AND (EXISTS (
          SELECT 1 FROM "import_archive_entries" o WHERE ${tenantSql(store, 'o')} AND o."document_number" = e."document_number" AND o."archive_id" = e."archive_id" AND o."row_number" <> e."row_number"
            AND o."state" <> 'erased' AND (o."document_hmac" = ANY(${theirs}::text[]) OR ((o."document_hmac" IS NULL OR o."document_hmac" LIKE 'n%') AND o."row_number" = e."row_number" + 1)) AND (o."entry_date" IS NULL OR e."entry_date" IS NULL OR o."entry_date" = e."entry_date")
        ) OR (e."document_number" IS NOT NULL AND e."archive_id" = ANY(${idsOf(alone)}::int[]) AND EXISTS (
          SELECT 1 FROM "import_archive_entries" o WHERE ${tenantSql(store, 'o')} AND o."archive_id" = e."archive_id" AND o."row_number" = e."row_number" + 1 AND o."document_number" IS NULL
            AND o."state" <> 'erased' AND ((o."document_hmac" IS NULL OR o."document_hmac" LIKE 'n%') OR o."document_hmac" = ANY(${theirs}::text[])) AND (o."entry_date" IS NULL OR o."entry_date" = e."entry_date")
        )))`,
    );
    const copies = new Set(found.map((row) => setOf(sets, row).copy));
    return sets.map((s) => (copies.has(s.copy) && s.may_have_lines ? { ...s, lines: true } : s));
  }

  /**
   * Which sheets of sales are of returns, when only their rows tell: the ones
   * of their first object. One that cannot be read stays: its sales say that
   * they could not be read.
   */
  private async withReturns(sets: readonly SalesSet[], chunks: Chunks): Promise<SalesSet[]> {
    const doubtful = sets.filter((s) => s.returns === null && s.set.kind === SALES_KIND);
    if (doubtful.length === 0) return [...sets];
    const firsts = await importScopedQueryRaw<{ archive_id: number; chunk: number }[]>(
      this.prisma.withoutScope(),
      importScopedSql`SELECT e."archive_id", MIN(e."chunk")::int AS "chunk" FROM "import_archive_entries" e
        WHERE ${tenantSql({ store_id: this.access.context().store_id }, 'e')} AND e."archive_id" = ANY(${idsOf(doubtful)}::int[]) AND e."chunk" IS NOT NULL AND e."state" <> 'erased' GROUP BY e."archive_id"`,
    );
    const returns = new Set<number>();
    await Promise.all(
      firsts.map(async (first) => {
        const { set } = setOf(sets, first);
        try {
          const { chunk } = await chunks.of(set, first.chunk);
          if (isOfReturns(set.name, chunk.columns, [...chunk.rows.values()].map((row) => row.cells))) returns.add(set.id);
        } catch (error) {
          // Already told by `readChunk`.
          if (!(error instanceof VendixHttpException)) throw error;
        }
      }),
    );
    return sets.map((s) => (s.returns === null ? { ...s, returns: returns.has(s.set.id) } : s));
  }

  /** The sheets of returns that have rows of the customer: they are not shown, and it is said. */
  private async leftOut(sets: readonly SalesSet[], documents: readonly string[]): Promise<string[]> {
    const returns = sets.filter((s) => s.returns);
    if (returns.length === 0) return [];
    const theirs = await importScopedQueryRaw<{ archive_id: number }[]>(
      this.prisma.withoutScope(),
      importScopedSql`SELECT DISTINCT e."archive_id" FROM (
          SELECT * FROM "import_archive_entries" x WHERE ${tenantSql({ store_id: this.access.context().store_id }, 'x')} AND x."document_hmac" = ANY(${[...this.whose(returns[0].set, documents).hmacs]}::text[]) OFFSET 0
        ) e WHERE e."archive_id" = ANY(${idsOf(returns)}::int[]) AND e."state" <> 'erased'`,
    );
    const names = [...new Set(theirs.map((row) => `«${setOf(sets, row).set.name}»`))].sort();
    return names.length ? [`No mostramos como compras lo de ${names.join(', ')}, porque parecen devoluciones. Búscalo en los datos del sistema anterior.`] : [];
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
    // The newest first: if not all of them can be read, the old ones are left.
    for (const entry of [...entries].sort((a, b) => (b.entry_date ?? '').localeCompare(a.entry_date ?? ''))) {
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
   * written, and not on another day. Two exports that overlap have the same
   * sale: that number, day and total are shown once.
   *
   * No sale is compared with all the others: what is the same is put together
   * by a window or looked up in a hash, whatever the database believes there
   * is in the table. A wholesaler has thousands of them.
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
          SELECT * FROM unnest(${sets.map((s) => s.set.id)}::int[], ${sets.map((s) => s.copy)}::int[], ${sets.map((s) => s.book)}::int[], ${sets.map((s) => s.lines)}::boolean[], ${sets.map((s) => s.prefix)}::boolean[], ${sets.map((s) => s.in_index)}::boolean[], ${sets.map((s) => sets.some((other) => other.lines && other.book === s.book))}::boolean[]) AS s(id, copy, book, lines, prefix, in_index, whole)
        ), somebody_else AS (
          SELECT * FROM unnest(${foreign.map((row) => row.copy)}::int[], ${foreign.map((row) => row.row_number)}::int[]) AS f(copy, row_number)
        ), once AS MATERIALIZED (
          SELECT DISTINCT ON (s.copy, e."row_number") s.copy, s.book, s.lines, s.prefix, s.in_index, s.whole, ${keySql(Prisma.sql`e."document_number"`)} AS key, e.*
          FROM (SELECT * FROM "import_archive_entries" x WHERE ${tenantSql(store, 'x')} AND x."document_hmac" = ANY(${[...whose.hmacs]}::text[]) OFFSET 0) e
          JOIN sets s ON s.id = e."archive_id"
          WHERE e."state" <> 'erased' AND e."chunk" IS NOT NULL AND (s.copy, e."row_number") NOT IN (SELECT f.copy, f.row_number FROM somebody_else f)
          ORDER BY s.copy, e."row_number", e."archive_id" DESC
        ), absorbed AS (
          -- A row without its number is of the numbered one above when all between them are ({@link following}).
          SELECT o.copy, o."row_number" FROM once o
          CROSS JOIN LATERAL (
            SELECT p."row_number", p."entry_date" FROM "import_archive_entries" p
            WHERE ${tenantSql(store, 'p')} AND p."archive_id" = o."archive_id" AND p."row_number" < o."row_number" AND p."row_number" >= o."row_number" - ${MAX_LINES}::int AND p."document_number" IS NOT NULL
            ORDER BY p."row_number" DESC LIMIT 1
          ) h
          WHERE o.lines AND o.in_index AND o."document_number" IS NULL AND ((o.copy, h."row_number") NOT IN (SELECT t.copy, t."row_number" FROM once t)) IS FALSE
            AND o."row_number" - h."row_number" = (
              SELECT COUNT(*) FROM "import_archive_entries" m
              WHERE ${tenantSql(store, 'm')} AND m."archive_id" = o."archive_id" AND m."row_number" > h."row_number" AND m."row_number" <= o."row_number" AND m."state" <> 'erased' AND m."chunk" IS NOT NULL
                AND ((m."document_hmac" IS NULL OR m."document_hmac" LIKE 'n%') OR m."document_hmac" = ANY(${[...whose.hmacs]}::text[])) AND (m."entry_date" IS NULL OR m."entry_date" = h."entry_date")
            )
        ), dated AS (
          SELECT o.*, COALESCE(o."entry_date", CASE WHEN o.lines AND o."document_number" IS NOT NULL AND MIN(o."entry_date") OVER sale = MAX(o."entry_date") OVER sale THEN MIN(o."entry_date") OVER sale END) AS day
          FROM once o WHERE (o.copy, o."row_number") NOT IN (SELECT a.copy, a."row_number" FROM absorbed a) WINDOW sale AS (PARTITION BY o.copy, o."document_number")
        ), marked AS (
          SELECT o.*, CASE
              WHEN NOT o.lines THEN o."row_number"
              WHEN o."document_number" IS NULL THEN o."row_number" - ROW_NUMBER() OVER (PARTITION BY o.copy, o.lines, o."document_number", o.day ORDER BY o."row_number")
            END AS run
          FROM dated o
        ), g AS (
          SELECT m.copy, m.book, m.lines, m.prefix, m.whole, STRING_AGG(COALESCE(m."total"::text, ''), '|' ORDER BY m."row_number") AS totals, m.key, m.day AS "entry_date", m."document_number", COUNT(*)::int AS rows, MIN(m."row_number") AS "row_number", m.in_index,
            (ARRAY_AGG(m."archive_id" ORDER BY m."row_number"))[1] AS "archive_id",
            (ARRAY_AGG(m."chunk" ORDER BY m."row_number"))[1] AS "chunk",
            (ARRAY_AGG(m."document_hmac" ORDER BY m."row_number"))[1] AS "document_hmac",
            (ARRAY_AGG(m."total" ORDER BY m."row_number"))[1] AS "total"
          FROM marked m GROUP BY m.copy, m.book, m.lines, m.prefix, m.in_index, m.whole, m.key, m."document_number", m.day, m.run
        ), said AS (
          -- Each sale of a sheet of sales, by its number («k»), by the figure of it («t», «x»: one of the two has the prefix apart) and by its day.
          SELECT h.book, s.label, s.day FROM (SELECT o.*, ${tailSql(Prisma.sql`o.key`)} AS tail, COALESCE(o."entry_date"::text, '') AS day FROM once o WHERE NOT o.lines) h
          CROSS JOIN LATERAL (VALUES
            ('k' || h.key, h.day), ('k' || h.key, 'any'), ('x' || h.tail, h.day), ('x' || h.tail, 'any'),
            (CASE WHEN h.prefix THEN 't' || h.key END, h.day), (CASE WHEN h.prefix THEN 't' || h.key END, 'any'),
            ('day', h.day), (CASE WHEN h.key IS NULL THEN 'unnumbered' END, h.day)
          ) AS s(label, day) WHERE s.label IS NOT NULL
        ), labels AS (
          SELECT l."archive_id", l."row_number", l.book, s.label, s.day
          FROM (SELECT g.*, ${tailSql(Prisma.sql`g.key`)} AS tail, COALESCE(g."entry_date"::text, '') AS day FROM g WHERE g.lines) l
          CROSS JOIN LATERAL (VALUES
            ('k' || l.key), ('t' || l.tail), (CASE WHEN l.prefix THEN 'x' || l.key END)
          ) AS n(label)
          -- The same day, or one of the two does not say it. One without a number is of a sale of its day only if the index could not have it.
          CROSS JOIN LATERAL (VALUES (n.label, l.day), (n.label, CASE WHEN l.day = '' THEN 'any' ELSE '' END), (CASE WHEN l.key IS NULL AND NOT l.in_index THEN 'day' ELSE 'unnumbered' END, l.day)) AS s(label, day)
        ), hidden AS (
          SELECT p."archive_id", p."row_number" FROM (
            SELECT a."archive_id", a."row_number", BOOL_OR(a."archive_id" IS NULL) OVER (PARTITION BY a.book, a.label, a.day) AS is_said
            FROM (SELECT * FROM labels WHERE label IS NOT NULL UNION ALL SELECT NULL, NULL, h.book, h.label, h.day FROM said h) a
          ) p WHERE p.is_said AND p."archive_id" IS NOT NULL
        ), exported AS (
          -- The same sale in another export: the one that has its products, or the newest.
          SELECT b."archive_id", b."row_number" FROM (
            SELECT g.*, FIRST_VALUE(g.copy) OVER same AS best_copy, FIRST_VALUE(g.whole) OVER same AS best_whole, FIRST_VALUE(g."archive_id") OVER same AS best_id
            FROM g WHERE NOT g.prefix AND g.key IS NOT NULL AND g."entry_date" IS NOT NULL
            WINDOW same AS (PARTITION BY g.key, g."entry_date", g.lines, g.totals ORDER BY g.whole DESC, g."archive_id" DESC)
          ) b WHERE b.best_copy <> b.copy AND (b.best_whole, b.best_id) > (b.whole, b."archive_id")
        )
        SELECT g."archive_id", g."row_number", g."chunk", g."entry_date"::text AS "entry_date", g."document_number", g."document_hmac", g."total"::text AS "total", g.rows
        FROM g
        WHERE (g."archive_id", g."row_number") NOT IN (SELECT d."archive_id", d."row_number" FROM hidden d)
          AND (g."archive_id", g."row_number") NOT IN (SELECT x."archive_id", x."row_number" FROM exported x) ${beyond}
        ORDER BY g."entry_date" DESC NULLS LAST, g."archive_id" DESC, g."row_number" DESC LIMIT ${take}`,
    );
  }

  /** What a list shows of a group. If its object cannot be read, what the index says and why there is no more. */
  private async viewsOf(group: Group, sets: readonly SalesSet[], whose: Whose, chunks: Chunks): Promise<{ views: CustomerPurchaseView[]; cut: boolean }> {
    const { lines, may_have_lines, indexed_total } = setOf(sets, group);
    const view = { archive_id: group.archive_id, row_number: group.row_number, date: group.entry_date, number: group.document_number, total: lines ? null : group.total, source_state: null, note: null };
    try {
      if (!lines) {
        const [head] = await this.read([group], sets, whose, chunks);
        return { views: [{ ...view, number: numberOf(head, whose), total: head.total, source_state: head.state, note: head.many_totals ? MANY_TOTALS_TEXT : (returnOf([head], false) ?? noteOf(head.total)) }], cut: false };
      }
      const views: CustomerPurchaseView[] = [];
      const add = async (head: ReadRow): Promise<SaleRow[]> => {
        const { rows, loose } = await this.saleFrom(head, sets, whose, chunks);
        const whole = may_have_lines && rows.length === 1;
        const { total, by_line } = saleTotalOf(rows.flatMap((row) => (row.line ? [row.line] : [])));
        const mixed = !whole && by_line === true && isMixed(rows);
        const said = loose || mixed ? null : whole ? head.total : rows.length > MAX_LINES && by_line ? null : textOf(total);
        views.push({
          ...view,
          archive_id: head.entry.archive_id,
          row_number: head.entry.row_number,
          date: group.entry_date ?? dateOf(rows),
          number: numberOf(head, whose),
          total: said,
          source_state: head.state,
          note: loose ? LOOSE_TEXT : whole && head.many_totals ? MANY_TOTALS_TEXT : (returnOf(rows, mixed) ?? noteOf(said, !whole && by_line === null, rows.length > MAX_LINES)),
        });
        return rows;
      };
      if (group.document_number !== null) {
        // «9» may be FE-9 and POS-9, with the prefix in another column.
        const heads = new Map<string | undefined, ReadRow>();
        const { rows, cut } = await this.sameNumber(group, group.entry_date, sets, whose, chunks);
        // It is opened by a row with their document.
        for (const { row, theirs } of rows) if (theirs && row.theirs && !heads.has(row.number?.key)) heads.set(row.number?.key, row);
        if (cut && heads.size === 0) heads.set(undefined, (await this.read([group], sets, whose, chunks))[0]);
        // None: they are of the row above them, in the sale of its day.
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
      return { views: [{ ...view, total: indexed_total ? view.total : null, note: UNREAD_TEXT }], cut: false };
    }
  }

  // ─── Rows of a sale ─────────────────────────────────────────────────────

  /**
   * Every row of the sale `head` starts, in its own sheet: the ones with its
   * number, or the ones that follow it when the index does not have the number.
   */
  private async saleFrom(head: ReadRow, sets: readonly SalesSet[], whose: Whose, chunks: Chunks): Promise<Sale> {
    if (head.entry.document_number === null) return { rows: await this.withNext([head], sets, whose, chunks), loose: false };
    const { rows, cut } = await this.sameNumber(head.entry, undefined, sets, whose, chunks);
    const same = rows.filter(({ row }) => row.number?.key === head.number?.key);
    const theirs = same.flatMap(({ row, theirs: own }) => (own ? [row] : []));
    return { rows: await this.withNext(theirs.length ? theirs : [head], sets, whose, chunks), loose: cut || same.some((row) => row.theirs === null) };
  }

  /**
   * The rows of its sheet with the number the index has, that are of the
   * customer on that day or may be: other sales may have that number, of
   * somebody else or of another year, so all of them are looked at to know
   * whose is each one ({@link placed}). `day`: by default, the one of `entry`.
   * `cut`: there may be more.
   */
  private async sameNumber(entry: Entry, day: string | null | undefined, sets: readonly SalesSet[], whose: Whose, chunks: Chunks): Promise<{ rows: PlacedRow[]; cut: boolean }> {
    const { copy } = setOf(sets, entry);
    const entries = await this.withNumber(sets.filter((s) => s.copy === copy), [entry.document_number!]);
    const placed = this.placed(await this.read(entries, sets, whose, chunks), sets);
    const of = day === undefined ? (placed.find(({ row }) => row.entry.row_number === entry.row_number)?.day ?? null) : day;
    const theirs = placed.filter((row) => row.theirs);
    // As the list groups them ({@link groups}): by the days of the rows with their document. A blank one is the one of the others, when they have only one.
    const days = [...new Set(theirs.flatMap(({ row, day: own }) => (row.theirs && own) || []))];
    const said = days.length > 1 ? of : (days[0] ?? null);
    const own = theirs.filter((row) => (days.length > 1 ? row.day === said : sameOrBlank(row.day, said)));
    return { rows: [...own, ...placed.filter((row) => row.theirs === null && sameOrBlank(row.day, said))], cut: entries.length >= MAX_FOUND };
  }

  private async withNumber(sheets: readonly SalesSet[], numbers: readonly string[]): Promise<Entry[]> {
    const found = await this.entries(
      Prisma.sql`e."archive_id" = ANY(${idsOf(sheets)}::int[])`,
      MAX_FOUND,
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
        (row) => row.line === null || (row.customer !== null && head.customer !== null && !isSameName(row.customer, head.customer)) || (row.number ? row.number.key !== head.number?.key : head.number === null && (row.entry.document_hmac !== null || row.entry.entry_date !== null)),
      );
      found.push(...(stop < 0 ? rows : rows.slice(0, stop)));
      if (end >= 0 || stop >= 0 || next.length < NEXT_ROWS) break;
      from = next[next.length - 1];
    }
    return found.slice(0, room);
  }

  /**
   * The products of a sale, in a sheet of products: of its same file, and only
   * if it has none, of another one of the import. They are shown when nothing
   * else may own them: the number of a sale may start again each year, or be
   * the one of another branch.
   */
  private async linesElsewhere(own: SalesSet, head: SaleRow, sets: readonly SalesSet[], whose: Whose, chunks: Chunks): Promise<{ rows: SaleRow[]; note: string | null }> {
    const inFile = (s: SalesSet): boolean => s.set.source.sha256 === own.set.source.sha256;
    const ofSales = (s: SalesSet): boolean => s.set.kind === SALES_KIND && !s.returns;
    const all = sets.filter((s) => s.book === own.book && s.lines && !s.may_have_lines && s.copy !== own.copy && (ofSales(s) || !PURCHASES_SHEET.test(s.set.name)));
    const sheets = all.some((s) => inFile(s) && ofSales(s)) ? all.filter(inFile) : all;
    if (sheets.length === 0) return { rows: [], note: NO_LINES_TEXT };
    const { number } = head;
    if (!number) return { rows: [], note: LINES_NOT_FOUND_TEXT };
    let cut = false;
    // A return or a movement has the number of its sale too: it is looked at only without the sheet of what was sold.
    for (const among of [inFile, (s: SalesSet) => !inFile(s)]) {
      for (const kind of [ofSales, (s: SalesSet) => !ofSales(s)]) {
        const some = sheets.filter((s) => among(s) && kind(s));
        if (some.length === 0) continue;
        const found = await this.linesIn(some, number, head.entry, sets, whose, chunks);
        cut ||= found.cut;
        if (found.rows.length) return this.onlyOfThis(found.rows, own, head, number, sets, whose, chunks);
      }
    }
    return { rows: [], note: cut ? TOO_LONG_TEXT : LINES_NOT_FOUND_TEXT };
  }

  /** The rows of those sheets with the number of the sale. `cut`: not all of them were looked at. */
  private async linesIn(sheets: readonly SalesSet[], number: SaleNumber, { document_number }: Entry, sets: readonly SalesSet[], whose: Whose, chunks: Chunks): Promise<{ rows: PlacedRow[]; cut: boolean }> {
    // «FV» in a column and «120» in another, and only «120» with the products.
    const isIt = (row: SaleRow): boolean => row.number !== null && (row.number.key === number.key || (isBare(row.number) && row.number.key === saleKey(number.bare)));
    // The index may have the order instead: the sheet of sales has the same one.
    const numbers = [...writtenAs(number), ...(document_number === null ? [] : [document_number])];
    // The ones of somebody else say whose are the blank ones below them.
    const among = async (entries: readonly Entry[]) => this.placed((await this.read(entries, sets, whose, chunks)).filter(isIt), sets).filter((row) => row.theirs !== false);
    let rows = await among(await this.withNumber(sheets, numbers));
    if (rows.length === 0) rows = await among(await this.alike(sheets, number));
    if (rows.length > 0) return { rows, cut: false };
    // «Número», «Documento»: the index does not take them for the number of a sale.
    const { entries, more } = await this.withoutNumber(sheets);
    return { rows: await among(entries), cut: more };
  }

  /** Those rows with the ones below them, if they are of this sale and of no other with its number. */
  private async onlyOfThis(placed: readonly PlacedRow[], own: SalesSet, head: SaleRow, number: SaleNumber, sets: readonly SalesSet[], whose: Whose, chunks: Chunks): Promise<{ rows: SaleRow[]; note: string | null }> {
    const { entry_date } = head.entry;
    const sameDay = placed.filter(({ day }) => sameOrBlank(day, entry_date));
    // On another day it is another sale with that number, unless the same file says it («Fecha de entrega»).
    const rows = sameDay.length ? sameDay : placed.filter(({ row }) => row.theirs === null && setOf(sets, row.entry).set.source.sha256 === own.set.source.sha256);
    if (rows.length === 0) return { rows: [], note: LINES_NOT_FOUND_TEXT };

    const files = new Set(rows.map(({ row }) => setOf(sets, row.entry).set.source.sha256));
    const oneFile = files.size === 1 && files.has(own.set.source.sha256);
    const sales = sets.filter((s) => s.book === own.book && (!s.lines || s.may_have_lines) && s.set.kind === SALES_KIND && !s.returns && (!oneFile || s.set.source.sha256 === own.set.source.sha256));
    const { rows: others, cut } = await this.salesWith(number, sales, sets, whose, chunks);
    if (cut) return { rows: [], note: TOO_LONG_TEXT };
    // The same sale in another export, or twice in this one, is not another sale.
    const isSame = ({ entry, number: said, theirs, total }: SaleRow): boolean => said!.key === number.key && theirs !== false && sameOrBlank(entry.entry_date, entry_date) && sameOrBlank(total, head.total);
    const rivals = others.filter((other) => !isSame(other));
    const mayBeOf = ({ row, day, theirs }: PlacedRow, rival: SaleRow): boolean =>
      (row.number!.key === rival.number!.key || (isBare(row.number!) && row.number!.key === saleKey(rival.number!.bare))) &&
      !(theirs === true && rival.theirs === false) &&
      // The day of what was delivered does not tell one sale from another.
      !(sameDay.length > 0 && !sameOrBlank(day, rival.entry.entry_date));
    if (rows.some((row) => rivals.some((rival) => mayBeOf(row, rival)))) return { rows: [], note: AMBIGUOUS_TEXT };

    const copies = [...new Set(rows.map(({ row }) => setOf(sets, row.entry).copy))];
    const versions = await Promise.all(copies.map((copy) => this.withNext(rows.flatMap(({ row }) => (setOf(sets, row.entry).copy === copy ? [row] : [])), sets, whose, chunks)));
    // Two sheets with the products of the same sale have to say the same.
    return new Set(versions.map(soldIn)).size > 1 ? { rows: [], note: AMBIGUOUS_TEXT } : { rows: versions[0], note: null };
  }

  /**
   * Each row with its day and whose it is. One that leaves them blank has the
   * ones of the row above it, if it goes on with the same number and nothing
   * says it is another sale: another day, or the name of somebody else
   * («Consumidor final», without a document). Apart from them, only a name
   * tells: `theirs` is `null` when nothing does.
   */
  private placed(rows: readonly ReadRow[], sets: readonly SalesSet[]): PlacedRow[] {
    const byPlace = new Map<string, PlacedRow>();
    const names = rows.flatMap((row) => (row.theirs && row.customer !== null ? [row.customer] : []));
    return [...rows]
      .sort((a, b) => a.entry.row_number - b.entry.row_number)
      .map((row) => {
        const { copy } = setOf(sets, row.entry);
        const above = byPlace.get(`${copy}:${row.entry.row_number - 1}`);
        const goesOn =
          above?.row.number?.key === row.number?.key &&
          above !== undefined &&
          sameOrBlank(row.entry.entry_date, above.day) &&
          (row.theirs === null || row.theirs === above.theirs) &&
          (row.customer === null || (above.customer !== null && isSameName(row.customer, above.customer)));
        const same = goesOn ? above : undefined;
        const byName = row.customer === null || names.length === 0 ? null : names.some((name) => isSameName(name, row.customer!));
        const placed = { row, day: row.entry.entry_date ?? same?.day ?? null, theirs: row.theirs ?? same?.theirs ?? byName, customer: row.customer ?? same?.customer ?? null };
        byPlace.set(`${copy}:${row.entry.row_number}`, placed);
        return placed;
      });
  }

  /** The sales of those sheets with that number, of any customer. `cut`: there may be more. */
  private async salesWith(number: SaleNumber, sheets: readonly SalesSet[], sets: readonly SalesSet[], whose: Whose, chunks: Chunks): Promise<{ rows: SaleRow[]; cut: boolean }> {
    const alike = await this.alike(sheets, number);
    const unknown = sheets.filter((s) => !s.in_index);
    const rest = unknown.length ? await this.withoutNumber(unknown) : { entries: [], more: false };
    const cut = alike.length >= MAX_FOUND || rest.more;
    if (cut) return { rows: [], cut };
    const keys = [number.key, saleKey(number.bare)];
    const rows = await this.read(onceEach([...alike, ...rest.entries], sheets), sets, whose, chunks);
    return { rows: rows.filter((row) => row.number !== null && (keys.includes(row.number.key) || keys.includes(saleKey(row.number.bare)))), cut };
  }

  /** The rows with that number written in any other way («FV 0120» of «FV-120»). */
  private async alike(sheets: readonly SalesSet[], number: SaleNumber): Promise<Entry[]> {
    const keys = [...new Set([number.key, saleKey(number.bare)])];
    return onceEach(await this.entries(Prisma.sql`e."archive_id" = ANY(${idsOf(sheets)}::int[]) AND ${keySql(Prisma.sql`e."document_number"`)} = ANY(${keys}::text[])`, MAX_FOUND), sheets);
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
      importScopedSql`SELECT e."archive_id", e."row_number", e."chunk", e."entry_date"::text AS "entry_date", e."document_number", CASE WHEN e."document_hmac" LIKE 'n%' THEN NULL ELSE e."document_hmac" END AS "document_hmac", e."total"::text AS "total"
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
        const { total, unclear } = columns.headTotalOf(cells, entry.total);
        return { entry, number: columns.numberOf(cells), line: columns.lineOf(cells), theirs, customer: columns.customerOf(cells), total, many_totals: unclear, returned: columns.isReturn(cells), state: columns.stateOf(cells)?.slice(0, STATE_CHARS) ?? null };
      }),
    );
  }

  // ─── Products and trace ─────────────────────────────────────────────────

  /** The products of the store by SKU, also by the one of a variant. An archived one may have the SKU of another that is not: it is the last choice. */
  private async productsOf(skus: readonly string[]): Promise<Map<string, { id: number; name: string }>> {
    if (skus.length === 0) return new Map();
    const { store_id } = this.access.context();
    const sku = { in: [...new Set(skus)], mode: 'insensitive' as const };
    const [products, variants] = await Promise.all([
      this.prisma.products.findMany({ where: { store_id, sku }, select: { id: true, name: true, sku: true, state: true } }),
      this.prisma.product_variants.findMany({ where: { sku, products: { store_id } }, select: { sku: true, products: { select: { id: true, name: true, state: true } } } }),
    ]);
    const all = [...variants.map((variant) => ({ ...variant.products, sku: variant.sku })), ...products];
    const isArchived = ({ state }: { state: string | null }): boolean => state === 'archived';
    // Of a SKU, the last one stays.
    return new Map([...all.filter(isArchived), ...all.filter((product) => !isArchived(product))].flatMap(({ id, name, sku: own }) => (own ? [[own.toLowerCase(), { id, name }] as const] : [])));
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
    const secret = importArchiveSecret();
    // Never signed with an empty key: anybody could fabricate a cursor to skip first-page auditing.
    if (!secret) throw new VendixHttpException(ErrorCodes.IMPORT_INFRA_UNAVAILABLE, 'El archivo histórico no se puede recorrer por páginas en este momento. Avísale a soporte.');
    const place = `${entry_date ?? ''}:${archive_id}:${row_number}`;
    const signature = createHmac('sha256', secret)
      .update(`cursor:${JSON.stringify([store_id, user_id, 'customer-purchases', customerId, place])}`)
      .digest('hex')
      .slice(0, 32);
    return Buffer.from(`${place}:${signature}`).toString('base64url');
  }

  private cursorFrom(customerId: number, cursor: string): Cursor {
    const [, date, archive, row] = /^(\d{4}-\d{2}-\d{2})?:(\d{1,10}):(\d{1,10}):[a-f0-9]{32}$/.exec(Buffer.from(cursor, 'base64url').toString('utf8')) ?? [];
    if (!archive) throw new VendixHttpException(ErrorCodes.SYS_VALIDATION_001, CURSOR_TEXT);
    const place = { entry_date: date ?? null, archive_id: Number(archive), row_number: Number(row) };
    const expected = Buffer.from(this.cursorTo(customerId, place), 'utf8');
    const actual = Buffer.from(cursor, 'utf8');
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      throw new VendixHttpException(ErrorCodes.SYS_VALIDATION_001, CURSOR_TEXT);
    }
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
    return [{ set, book: top(at), copy: copies.get(key)!, lines, may_have_lines: columns.mayHaveLines, in_index: columns.inIndex, prefix: columns.hasPrefix, indexed: columns.indexed, somebody_else: columns.mayBeOfSomebodyElse, returns: saysReturns(set.name, columnNames(set.columns)), indexed_total: columns.indexedTotal }];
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

const sameOrBlank = (a: string | null, b: string | null): boolean => a === null || b === null || a === b;

/** One has the words of the other: «Laura Gómez» and «GÓMEZ RUIZ, LAURA». */
function isSameName(a: string, b: string): boolean {
  const [some, all] = [importNameWords(a), importNameWords(b)].sort((x, y) => x.length - y.length);
  return some.length === 0 || some.every((word) => all.includes(word));
}

/** Without the prefix that other sheets have. */
const isBare = ({ text, bare }: SaleNumber): boolean => text === bare;

/** What those rows sold, in any order. */
const soldIn = (rows: readonly SaleRow[]): string =>
  JSON.stringify(rows.flatMap(({ line }) => (line ? [`${(line.sku ?? line.name ?? '').toLowerCase()}|${line.quantity ?? ''}`] : [])).sort());

/** Why a sale has no total: `untold`, the file has one and does not say of what; `cut`, not all of it was read. */
const noteOf = (total: string | null, untold = false, cut = false): string | null => (untold ? TOTAL_TEXT : total !== null ? null : cut ? MANY_LINES_TEXT : NO_TOTAL_TEXT);

/** Some of its rows say they came back: they may be what was sold or its return, and adding them up is a guess. */
const isMixed = (rows: readonly SaleRow[]): boolean => rows.some((row) => row.returned) && rows.some((row) => !row.returned);
const returnOf = (rows: readonly SaleRow[], mixed: boolean): string | null => (mixed ? RETURNED_TOTAL_TEXT : rows.some((row) => row.returned) ? RETURNED_TEXT : null);

const textOf = (total: number | null): string | null => (total === null ? null : String(total));
