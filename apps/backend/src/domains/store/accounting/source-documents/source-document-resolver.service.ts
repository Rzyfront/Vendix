import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  CATALOG_DOCUMENT_SOURCE_TYPES,
  CATALOG_SOURCE_TYPES,
  ENTRY_STATUS_LABELS,
  ENTRY_TYPE_LABELS,
  INVOICE_TYPE_LABELS,
  MANUAL_ENTRY_MARKS,
  MANUAL_SOURCE_TYPES,
  REVERSAL_SOURCE_TYPE,
  SOURCE_DOCUMENT_TYPES,
  SourceDocumentRoute,
  SourceDocumentType,
  SourceDocumentVia,
  getSourceTypeEntry,
  isSourceDocumentType,
  sourceTypesForDocument,
  visibleEntryType,
} from './source-document-registry';

/** Cualquier cliente Prisma (servicio con scope o transacción) con SQL crudo. */
export interface RawQueryClient {
  $queryRaw<T = unknown>(query: Prisma.Sql): Promise<T>;
}

export interface DocumentRef {
  type: SourceDocumentType;
  id: number;
}

export interface ResolvedDocument {
  type: SourceDocumentType;
  id: number;
  /** Número legible (FE-1045, ORD-0001…); null si el documento no tiene. */
  reference: string | null;
  label: string;
  third_party_name: string | null;
  third_party_tax_id: string | null;
  document_date: Date | null;
  organization_id: number;
  store_id: number | null;
  route: SourceDocumentRoute | null;
}

export type EntrySourceStatus =
  | 'linked'
  | 'unavailable'
  | 'typed'
  | 'manual'
  | 'without_source';

/** Documento origen tal como lo ve el usuario (sin ids en el texto, DT-68). */
export interface EntrySource {
  status: EntrySourceStatus;
  /** Texto a mostrar: «Factura FE-1045», «Manual», «Sin documento origen»… */
  display: string;
  label: string;
  /** Operación del catálogo («Costo de venta», «Pago de nómina»…), si aplica. */
  operation: string | null;
  reference: string | null;
  document_type: SourceDocumentType | null;
  /** Solo para navegar o filtrar; nunca se pinta. */
  document_id: number | null;
  third_party: { name: string | null; tax_id: string | null } | null;
  route: SourceDocumentRoute | null;
  /** Número del asiento revertido cuando este es una reversión. */
  reversal_of_entry_number: string | null;
}

export interface EntryForSource {
  id: number;
  entry_type: string;
  source_type: string | null;
  source_id: number | null;
  source_document_type?: string | null;
  source_document_id?: number | null;
  source_reference?: string | null;
  reversal_of_entry_id?: number | null;
}

export interface DocumentScope {
  organization_id: number;
  /** Tienda del contexto; null = toda la organización. */
  store_id: number | null;
}

/** Documentos que entran al filtro por número (RT2.1); un número exacto trae 1. */
const DOCUMENT_NUMBER_MATCH_LIMIT = 20;

export const WITHOUT_SOURCE_LABEL = 'Sin documento origen';
export const UNAVAILABLE_LABEL = 'Documento no disponible';
export const MANUAL_LABEL = 'Manual';

const PERSON_NAME = (alias: string) =>
  Prisma.raw(
    `NULLIF(TRIM(CONCAT_WS(' ', ${alias}.first_name, ${alias}.last_name)), '')`,
  );

/**
 * Una consulta por tipo de documento. Todas devuelven las mismas columnas:
 * id, reference, variant, third_party_name, third_party_tax_id, document_date,
 * organization_id, store_id, link_id (id del documento navegable).
 */
const DOCUMENT_SQL: Record<SourceDocumentType, Prisma.Sql> = {
  invoice: Prisma.sql`
    SELECT i.id, i.invoice_number AS reference, i.invoice_type::text AS variant,
           COALESCE(NULLIF(i.customer_name, ''), s.name, ${PERSON_NAME('u')}) AS third_party_name,
           COALESCE(NULLIF(i.customer_tax_id, ''), s.tax_id, u.document_number) AS third_party_tax_id,
           i.issue_date AS document_date, i.organization_id, i.store_id, i.id AS link_id
      FROM invoices i
      LEFT JOIN users u ON u.id = i.customer_id
      LEFT JOIN suppliers s ON s.id = i.supplier_id`,
  order: Prisma.sql`
    SELECT o.id, o.order_number AS reference, NULL::text AS variant,
           ${PERSON_NAME('u')} AS third_party_name, u.document_number AS third_party_tax_id,
           o.created_at AS document_date, st.organization_id, o.store_id, o.id AS link_id
      FROM orders o
      JOIN stores st ON st.id = o.store_id
      LEFT JOIN users u ON u.id = o.customer_id`,
  payment: Prisma.sql`
    SELECT p.id, o.order_number AS reference, NULL::text AS variant,
           ${PERSON_NAME('u')} AS third_party_name, u.document_number AS third_party_tax_id,
           p.created_at AS document_date, st.organization_id, o.store_id, o.id AS link_id
      FROM payments p
      JOIN orders o ON o.id = p.order_id
      JOIN stores st ON st.id = o.store_id
      LEFT JOIN users u ON u.id = COALESCE(p.customer_id, o.customer_id)`,
  refund: Prisma.sql`
    SELECT r.id, o.order_number AS reference, NULL::text AS variant,
           ${PERSON_NAME('u')} AS third_party_name, u.document_number AS third_party_tax_id,
           r.created_at AS document_date, st.organization_id, o.store_id, o.id AS link_id
      FROM refunds r
      JOIN orders o ON o.id = r.order_id
      JOIN stores st ON st.id = o.store_id
      LEFT JOIN users u ON u.id = COALESCE(r.customer_id, o.customer_id)`,
  return_order: Prisma.sql`
    SELECT ro.id, o.order_number AS reference, NULL::text AS variant,
           ${PERSON_NAME('u')} AS third_party_name, u.document_number AS third_party_tax_id,
           ro.created_at AS document_date, ro.organization_id, o.store_id, o.id AS link_id
      FROM return_orders ro
      LEFT JOIN orders o ON o.id = ro.related_order_id
      LEFT JOIN users u ON u.id = o.customer_id`,
  expense: Prisma.sql`
    SELECT e.id, LEFT(e.description, 80) AS reference, NULL::text AS variant,
           NULL::text AS third_party_name, NULL::text AS third_party_tax_id,
           e.expense_date AS document_date, e.organization_id, e.store_id, e.id AS link_id
      FROM expenses e`,
  purchase_order: Prisma.sql`
    SELECT po.id, po.order_number AS reference, NULL::text AS variant,
           s.name AS third_party_name, s.tax_id AS third_party_tax_id,
           po.created_at AS document_date, po.organization_id, il.store_id, po.id AS link_id
      FROM purchase_orders po
      LEFT JOIN suppliers s ON s.id = po.supplier_id
      LEFT JOIN inventory_locations il ON il.id = po.location_id`,
  payroll_run: Prisma.sql`
    SELECT pr.id, pr.payroll_number AS reference, NULL::text AS variant,
           NULL::text AS third_party_name, NULL::text AS third_party_tax_id,
           pr.period_end AS document_date, pr.organization_id, pr.store_id, pr.id AS link_id
      FROM payroll_runs pr`,
  payroll_settlement: Prisma.sql`
    SELECT ps.id, ps.settlement_number AS reference, NULL::text AS variant,
           ${PERSON_NAME('emp')} AS third_party_name, emp.document_number AS third_party_tax_id,
           ps.created_at AS document_date, ps.organization_id, ps.store_id, ps.id AS link_id
      FROM payroll_settlements ps
      LEFT JOIN employees emp ON emp.id = ps.employee_id`,
  fixed_asset: Prisma.sql`
    SELECT fa.id, fa.asset_number AS reference, NULL::text AS variant,
           NULL::text AS third_party_name, NULL::text AS third_party_tax_id,
           fa.acquisition_date AS document_date, fa.organization_id, fa.store_id, fa.id AS link_id
      FROM fixed_assets fa`,
  inventory_adjustment: Prisma.sql`
    SELECT ia.id, LEFT(ia.description, 80) AS reference, ia.adjustment_type::text AS variant,
           NULL::text AS third_party_name, NULL::text AS third_party_tax_id,
           ia.created_at AS document_date, ia.organization_id, il.store_id, ia.id AS link_id
      FROM inventory_adjustments ia
      LEFT JOIN inventory_locations il ON il.id = ia.location_id`,
};

/**
 * `source_id` → id del documento, para los tipos con `via`. Siempre dentro de
 * la organización (FT1 fix P1-1): los ids de otra organización no se resuelven.
 */
const VIA_SQL: Record<SourceDocumentVia, (ids: number[], organization_id: number) => Prisma.Sql> = {
  depreciation_entry: (ids, org) => Prisma.sql`
    SELECT de.id AS source_id, de.fixed_asset_id AS document_id
      FROM depreciation_entries de
      JOIN fixed_assets fa ON fa.id = de.fixed_asset_id
     WHERE de.id = ANY(${ids}::int[]) AND fa.organization_id = ${org}`,
  purchase_order_reception: (ids, org) => Prisma.sql`
    SELECT por.id AS source_id, por.purchase_order_id AS document_id
      FROM purchase_order_receptions por
      JOIN purchase_orders po ON po.id = por.purchase_order_id
     WHERE por.id = ANY(${ids}::int[]) AND po.organization_id = ${org}`,
  purchase_order_payment: (ids, org) => Prisma.sql`
    SELECT pop.id AS source_id, pop.purchase_order_id AS document_id
      FROM purchase_order_payments pop
      JOIN purchase_orders po ON po.id = pop.purchase_order_id
     WHERE pop.id = ANY(${ids}::int[]) AND po.organization_id = ${org}`,
};

/** Inverso de VIA_SQL: ids de origen que pertenecen a un documento de la organización. */
const VIA_REVERSE_SQL: Record<SourceDocumentVia, (document_id: number, organization_id: number) => Prisma.Sql> = {
  depreciation_entry: (id, org) => Prisma.sql`
    SELECT de.id FROM depreciation_entries de
      JOIN fixed_assets fa ON fa.id = de.fixed_asset_id
     WHERE de.fixed_asset_id = ${id} AND fa.organization_id = ${org}`,
  purchase_order_reception: (id, org) => Prisma.sql`
    SELECT por.id FROM purchase_order_receptions por
      JOIN purchase_orders po ON po.id = por.purchase_order_id
     WHERE por.purchase_order_id = ${id} AND po.organization_id = ${org}`,
  purchase_order_payment: (id, org) => Prisma.sql`
    SELECT pop.id FROM purchase_order_payments pop
      JOIN purchase_orders po ON po.id = pop.purchase_order_id
     WHERE pop.purchase_order_id = ${id} AND po.organization_id = ${org}`,
};

interface DocumentRow {
  id: number;
  reference: string | null;
  variant: string | null;
  third_party_name: string | null;
  third_party_tax_id: string | null;
  document_date: Date | null;
  organization_id: number;
  store_id: number | null;
  link_id: number | null;
}

const refKey = (type: string, id: number) => `${type}:${id}`;

@Injectable()
export class SourceDocumentResolverService {
  private readonly logger = new Logger(SourceDocumentResolverService.name);

  /**
   * Lote: una consulta por tipo de documento (sin N+1), siempre filtrada por
   * la organización del contexto (FT1 fix P1-1).
   */
  async resolveDocuments(
    db: RawQueryClient,
    organization_id: number,
    refs: DocumentRef[],
  ): Promise<Map<string, ResolvedDocument>> {
    const by_type = new Map<SourceDocumentType, Set<number>>();
    for (const ref of refs) {
      if (!isSourceDocumentType(ref.type) || !Number.isInteger(ref.id)) continue;
      if (!by_type.has(ref.type)) by_type.set(ref.type, new Set());
      by_type.get(ref.type)!.add(ref.id);
    }
    const result = new Map<string, ResolvedDocument>();
    for (const [type, id_set] of by_type) {
      const ids = [...id_set];
      const rows = await db.$queryRaw<DocumentRow[]>(
        Prisma.sql`SELECT * FROM (${DOCUMENT_SQL[type]}) d
                    WHERE d.id = ANY(${ids}::int[]) AND d.organization_id = ${organization_id}`,
      );
      for (const row of rows) {
        if (Number(row.organization_id) !== organization_id) continue;
        result.set(refKey(type, Number(row.id)), this.toResolved(type, row));
      }
    }
    return result;
  }

  /** Lote: `(source_type, source_id)` → documento de la organización (una consulta por `via`). */
  async toDocumentRefs(
    db: RawQueryClient,
    organization_id: number,
    sources: Array<{ source_type: string | null; source_id: number | null }>,
  ): Promise<Map<string, DocumentRef | null>> {
    const result = new Map<string, DocumentRef | null>();
    const pending = new Map<SourceDocumentVia, Set<number>>();
    for (const { source_type, source_id } of sources) {
      if (!source_type || source_id == null) continue;
      const entry = getSourceTypeEntry(source_type);
      const key = refKey(source_type, source_id);
      if (!entry?.document_type) {
        result.set(key, null);
        continue;
      }
      if (!entry.via) {
        result.set(key, { type: entry.document_type, id: source_id });
        continue;
      }
      if (!pending.has(entry.via)) pending.set(entry.via, new Set());
      pending.get(entry.via)!.add(source_id);
    }
    for (const [via, id_set] of pending) {
      const ids = [...id_set];
      const rows = await db.$queryRaw<Array<{ source_id: number; document_id: number }>>(
        VIA_SQL[via](ids, organization_id),
      );
      const mapped = new Map(rows.map((r) => [Number(r.source_id), Number(r.document_id)]));
      for (const { source_type, source_id } of sources) {
        const entry = getSourceTypeEntry(source_type);
        if (entry?.via !== via || source_id == null) continue;
        const document_id = mapped.get(source_id);
        result.set(
          refKey(source_type!, source_id),
          document_id != null
            ? { type: entry.document_type!, id: document_id }
            : via === 'purchase_order_payment'
              ? // Asientos viejos sin payment_id guardaron el id de la orden;
                // resolveDocuments la valida contra la organización.
                { type: entry.document_type!, id: source_id }
              : null,
        );
      }
    }
    return result;
  }

  /**
   * Origen de cada asiento (RT1.2, RT1.4). Usa las columnas M4 cuando existen
   * y, para los viejos, resuelve al leer desde `source_type`/`source_id`
   * (P1 = A): lo que se encuentra se completa, el resto queda «Sin documento
   * origen». Un documento borrado sale «Documento no disponible».
   */
  async describeEntries(
    db: RawQueryClient,
    organization_id: number,
    entries: EntryForSource[],
  ): Promise<Map<number, EntrySource>> {
    const result = new Map<number, EntrySource>();
    if (entries.length === 0) return result;

    // Reversiones: el documento es el del asiento original.
    const original_ids = new Set<number>();
    for (const e of entries) {
      const original = this.reversalOriginalId(e);
      if (original != null) original_ids.add(original);
    }
    const originals = new Map<number, EntryForSource & { entry_number: string }>();
    if (original_ids.size > 0) {
      const ids = [...original_ids];
      const rows = await db.$queryRaw<Array<EntryForSource & { entry_number: string }>>(
        Prisma.sql`
          SELECT id, entry_number, entry_type::text AS entry_type, source_type, source_id,
                 source_document_type, source_document_id, source_reference, reversal_of_entry_id
            FROM accounting_entries
           WHERE id = ANY(${ids}::int[]) AND organization_id = ${organization_id}`,
      );
      for (const row of rows) originals.set(Number(row.id), row);
    }

    const effective = new Map<number, EntryForSource>();
    for (const e of entries) {
      const original_id = this.reversalOriginalId(e);
      const original = original_id != null ? originals.get(original_id) : undefined;
      effective.set(e.id, original && !e.source_document_type ? original : e);
    }

    // Referencias a documentos: columnas M4 primero, si no, el catálogo.
    const legacy = [...effective.values()].filter(
      (e) => !e.source_document_type && e.source_type && e.source_id != null,
    );
    const legacy_refs = await this.toDocumentRefs(db, organization_id, legacy);
    const ref_of = (e: EntryForSource): DocumentRef | null => {
      if (e.source_document_type && e.source_document_id != null) {
        return isSourceDocumentType(e.source_document_type)
          ? { type: e.source_document_type, id: e.source_document_id }
          : null;
      }
      if (!e.source_type || e.source_id == null) return null;
      return legacy_refs.get(refKey(e.source_type, e.source_id)) ?? null;
    };
    const refs = [...effective.values()]
      .map(ref_of)
      .filter((r): r is DocumentRef => r !== null);
    const documents = await this.resolveDocuments(db, organization_id, refs);

    for (const e of entries) {
      const source = effective.get(e.id)!;
      const original_id = this.reversalOriginalId(e);
      const reversal_of_entry_number =
        original_id != null ? (originals.get(original_id)?.entry_number ?? null) : null;
      const ref = ref_of(source);
      const catalog = getSourceTypeEntry(source.source_type);
      let described: EntrySource;
      if (ref) {
        const document = documents.get(refKey(ref.type, ref.id));
        if (document) {
          const label = document.label;
          const reference = document.reference ?? source.source_reference ?? null;
          described = {
            status: 'linked',
            display: reference ? `${label} ${reference}` : label,
            label,
            operation: catalog?.label ?? null,
            reference,
            document_type: ref.type,
            document_id: ref.id,
            third_party: document.third_party_name || document.third_party_tax_id
              ? { name: document.third_party_name, tax_id: document.third_party_tax_id }
              : null,
            route: document.route,
            reversal_of_entry_number,
          };
        } else {
          const label = catalog?.label ?? SOURCE_DOCUMENT_TYPES[ref.type].label;
          described = {
            status: 'unavailable',
            display: UNAVAILABLE_LABEL,
            label,
            operation: catalog?.label ?? null,
            reference: source.source_reference ?? null,
            document_type: ref.type,
            document_id: null,
            third_party: null,
            route: null,
            reversal_of_entry_number,
          };
        }
      } else if (catalog && !catalog.document_type && catalog.label !== MANUAL_LABEL) {
        described = this.plain('typed', catalog.label, reversal_of_entry_number);
      } else if (
        (source.source_type && MANUAL_SOURCE_TYPES.includes(source.source_type)) ||
        e.entry_type === 'manual' ||
        source.entry_type === 'manual'
      ) {
        described = this.plain('manual', MANUAL_LABEL, reversal_of_entry_number);
      } else {
        described = this.plain('without_source', WITHOUT_SOURCE_LABEL, reversal_of_entry_number);
      }
      result.set(e.id, described);
    }
    return result;
  }

  /** Columnas M4 de un asiento nuevo (RT1.6). Nunca bloquea el asiento. */
  async describeForWrite(
    db: RawQueryClient,
    organization_id: number,
    source_type: string | null | undefined,
    source_id: number | null | undefined,
    hint?: DocumentRef | null,
  ): Promise<{
    source_document_type: string | null;
    source_document_id: number | null;
    source_reference: string | null;
  }> {
    const empty = { source_document_type: null, source_document_id: null, source_reference: null };
    try {
      let ref: DocumentRef | null = hint ?? null;
      if (!ref && source_type && source_id != null) {
        const refs = await this.toDocumentRefs(db, organization_id, [{ source_type, source_id }]);
        ref = refs.get(refKey(source_type, source_id)) ?? null;
      }
      if (!ref) return empty;
      const documents = await this.resolveDocuments(db, organization_id, [ref]);
      const document = documents.get(refKey(ref.type, ref.id));
      // Documento de otra organización (o inexistente): no se enlaza.
      if (!document) return empty;
      return {
        source_document_type: ref.type,
        source_document_id: ref.id,
        source_reference: document.reference?.slice(0, 80) ?? null,
      };
    } catch (error) {
      this.logger.warn(
        `Source document not resolved for ${source_type}#${source_id}: ${(error as Error).message}`,
      );
      return empty;
    }
  }

  /**
   * Tipo de documento y DV de los terceros de las líneas (RT1.6, M5): una
   * consulta por tipo de tercero. Nunca bloquea el asiento.
   */
  async thirdPartyIdentities(
    db: RawQueryClient,
    parties: Array<{ id?: number | null; type?: string | null } | null | undefined>,
  ): Promise<Map<string, { document_type: string | null; dv: string | null }>> {
    const result = new Map<string, { document_type: string | null; dv: string | null }>();
    const ids: Record<'customer' | 'supplier' | 'employee', Set<number>> = {
      customer: new Set(),
      supplier: new Set(),
      employee: new Set(),
    };
    for (const party of parties) {
      if (!party?.id || !party.type || !(party.type in ids)) continue;
      ids[party.type as keyof typeof ids].add(party.id);
    }
    const sql: Record<keyof typeof ids, (list: number[]) => Prisma.Sql> = {
      customer: (list) => Prisma.sql`
        SELECT id, document_type::text AS document_type, verification_digit AS dv
          FROM users WHERE id = ANY(${list}::int[])`,
      supplier: (list) => Prisma.sql`
        SELECT id, document_type, verification_digit AS dv
          FROM suppliers WHERE id = ANY(${list}::int[])`,
      employee: (list) => Prisma.sql`
        SELECT id, document_type, NULL::text AS dv
          FROM employees WHERE id = ANY(${list}::int[])`,
    };
    try {
      for (const type of Object.keys(ids) as Array<keyof typeof ids>) {
        const list = [...ids[type]];
        if (list.length === 0) continue;
        const rows = await db.$queryRaw<Array<{ id: number; document_type: string | null; dv: string | null }>>(
          sql[type](list),
        );
        for (const row of rows) {
          result.set(`${type}:${Number(row.id)}`, {
            document_type: row.document_type ? String(row.document_type).toUpperCase().slice(0, 10) : null,
            dv: row.dv ? String(row.dv).slice(0, 1) : null,
          });
        }
      }
    } catch (error) {
      this.logger.warn(`Third party identity not resolved: ${(error as Error).message}`);
    }
    return result;
  }

  /**
   * Agrega a cada asiento lo que el usuario lee (RT1.2): `source`, etiquetas
   * en español del tipo y el estado, y por línea el tercero (nombre, NIT-DV,
   * tipo de documento) y la tienda (COALESCE(línea, asiento)).
   */
  async decorateEntries<
    T extends EntryForSource & {
      status?: string | null;
      store_id?: number | null;
      store?: { id: number; name: string } | null;
      accounting_entry_lines?: Array<Record<string, any>>;
    },
  >(db: RawQueryClient, organization_id: number, entries: T[]) {
    const sources = await this.describeEntries(db, organization_id, entries);
    const store_ids = new Set<number>();
    for (const entry of entries) {
      for (const line of entry.accounting_entry_lines ?? []) {
        if (line.store_id != null && line.store_id !== entry.store_id) store_ids.add(Number(line.store_id));
      }
    }
    const store_names = new Map<number, string>();
    if (store_ids.size > 0) {
      const ids = [...store_ids];
      const rows = await db.$queryRaw<Array<{ id: number; name: string }>>(
        Prisma.sql`SELECT id, name FROM stores WHERE id = ANY(${ids}::int[]) AND organization_id = ${organization_id}`,
      );
      for (const row of rows) store_names.set(Number(row.id), row.name);
    }
    return entries.map((entry) => ({
      ...entry,
      entry_type_label: this.entryTypeLabel(entry.entry_type, entry.source_type),
      status_label: this.entryStatusLabel(entry.status),
      source: sources.get(entry.id) ?? this.plain('without_source', WITHOUT_SOURCE_LABEL, null),
      accounting_entry_lines: (entry.accounting_entry_lines ?? []).map((line) => {
        const line_store_id = line.store_id ?? entry.store_id ?? null;
        const store_name =
          line_store_id == null
            ? null
            : line_store_id === entry.store_id
              ? (entry.store?.name ?? null)
              : (store_names.get(Number(line_store_id)) ?? null);
        return {
          ...line,
          third_party_display: this.thirdPartyDisplay(line),
          store_name,
        };
      }),
    }));
  }

  /** «ACME S.A.S. · NIT 900123456-7» — nunca el id interno. */
  thirdPartyDisplay(line: Record<string, any>): string | null {
    const name: string | null = line.third_party_name ?? null;
    const tax_id: string | null = line.third_party_tax_id ?? null;
    if (!name && !tax_id) return null;
    const doc_type = line.third_party_document_type ? String(line.third_party_document_type).toUpperCase() : 'NIT';
    const number = tax_id
      ? line.third_party_dv && !tax_id.includes('-') ? `${tax_id}-${line.third_party_dv}` : tax_id
      : null;
    return [name, number ? `${doc_type} ${number}` : null].filter(Boolean).join(' · ');
  }

  /** Documento dentro del alcance del usuario (organización y tienda), o null. */
  async findDocument(
    db: RawQueryClient,
    ref: DocumentRef,
    scope: DocumentScope,
  ): Promise<ResolvedDocument | null> {
    if (!isSourceDocumentType(ref.type) || !Number.isInteger(ref.id)) return null;
    const document = (await this.resolveDocuments(db, scope.organization_id, [ref])).get(
      refKey(ref.type, ref.id),
    );
    if (!document || !this.inScope(document, scope)) return null;
    return document;
  }

  /** Buscador del selector de origen del asiento manual (RT1.5). */
  async searchDocuments(
    db: RawQueryClient,
    type: SourceDocumentType,
    scope: DocumentScope,
    filters: {
      search?: string;
      date_from?: string;
      date_to?: string;
      limit?: number;
      /** FT2 · RT2.1: buscar solo por número del documento. */
      reference_only?: boolean;
    },
  ): Promise<ResolvedDocument[]> {
    const conditions: Prisma.Sql[] = [Prisma.sql`d.organization_id = ${scope.organization_id}`];
    if (scope.store_id != null) {
      conditions.push(Prisma.sql`(d.store_id = ${scope.store_id} OR d.store_id IS NULL)`);
    }
    const search = filters.search?.trim();
    if (search) {
      const like = `%${search}%`;
      const day = parseSearchDate(search);
      const by_date = day
        ? Prisma.sql` OR (d.document_date >= ${day} AND d.document_date < ${new Date(day.getTime() + 86_400_000)})`
        : Prisma.empty;
      conditions.push(
        filters.reference_only
          ? Prisma.sql`d.reference ILIKE ${like}`
          : Prisma.sql`(d.reference ILIKE ${like} OR d.third_party_name ILIKE ${like} OR d.third_party_tax_id ILIKE ${like}${by_date})`,
      );
    }
    if (filters.date_from) {
      conditions.push(Prisma.sql`d.document_date >= ${new Date(filters.date_from)}`);
    }
    if (filters.date_to) {
      const to = new Date(filters.date_to);
      to.setUTCHours(23, 59, 59, 999);
      conditions.push(Prisma.sql`d.document_date <= ${to}`);
    }
    const limit = Math.min(Math.max(filters.limit ?? 20, 1), 50);
    const rows = await db.$queryRaw<DocumentRow[]>(
      Prisma.sql`SELECT * FROM (${DOCUMENT_SQL[type]}) d
                  WHERE ${Prisma.join(conditions, ' AND ')}
                  ORDER BY d.document_date DESC NULLS LAST, d.id DESC
                  LIMIT ${limit}`,
    );
    return rows.map((row) => this.toResolved(type, row));
  }

  /**
   * Documentos cuyos asientos se muestran en el panel de `ref` (RT1.3): el
   * propio documento más los que lo completan (la factura trae su orden y los
   * pagos de esa orden; la orden, sus pagos, devoluciones y facturas).
   */
  async relatedDocuments(
    db: RawQueryClient,
    organization_id: number,
    ref: DocumentRef,
  ): Promise<DocumentRef[]> {
    const refs: DocumentRef[] = [ref];
    const push = (type: SourceDocumentType, rows: Array<{ id: number | null }>) => {
      for (const r of rows) if (r.id != null) refs.push({ type, id: Number(r.id) });
    };
    let order_ids: number[] = [];
    if (ref.type === 'invoice') {
      const rows = await db.$queryRaw<Array<{ id: number | null }>>(
        Prisma.sql`SELECT order_id AS id FROM invoices
                    WHERE id = ${ref.id} AND order_id IS NOT NULL AND organization_id = ${organization_id}`,
      );
      push('order', rows);
      order_ids = rows.map((r) => Number(r.id));
    } else if (ref.type === 'order') {
      order_ids = [ref.id];
      push('invoice', await db.$queryRaw<Array<{ id: number }>>(
        Prisma.sql`SELECT id FROM invoices WHERE order_id = ${ref.id} AND organization_id = ${organization_id}`,
      ));
      push('refund', await db.$queryRaw<Array<{ id: number }>>(
        Prisma.sql`SELECT r.id FROM refunds r
                    JOIN orders o ON o.id = r.order_id
                    JOIN stores st ON st.id = o.store_id
                   WHERE r.order_id = ${ref.id} AND st.organization_id = ${organization_id}`,
      ));
      push('return_order', await db.$queryRaw<Array<{ id: number }>>(
        Prisma.sql`SELECT id FROM return_orders
                   WHERE related_order_id = ${ref.id} AND organization_id = ${organization_id}`,
      ));
    }
    if (order_ids.length > 0) {
      push('payment', await db.$queryRaw<Array<{ id: number }>>(
        Prisma.sql`SELECT p.id FROM payments p
                    JOIN orders o ON o.id = p.order_id
                    JOIN stores st ON st.id = o.store_id
                   WHERE p.order_id = ANY(${order_ids}::int[]) AND st.organization_id = ${organization_id}`,
      ));
    }
    return refs;
  }

  /**
   * Filtro de asientos de un conjunto de documentos: columnas M4 o, en los
   * viejos, el par `source_type`/`source_id` del catálogo.
   */
  async entriesWhereForDocuments(
    db: RawQueryClient,
    organization_id: number,
    refs: DocumentRef[],
  ): Promise<Prisma.accounting_entriesWhereInput> {
    const or: Prisma.accounting_entriesWhereInput[] = [];
    for (const ref of refs) {
      or.push({ source_document_type: ref.type, source_document_id: ref.id });
      const sources = sourceTypesForDocument(ref.type);
      const { via } = sources;
      let direct = sources.direct;
      // FT1 fix P2-2: el fallback «source_id = id de la orden» de los pagos de
      // compra viejos solo aplica si ese número no es el id de un pago de la
      // organización; si lo es, el asiento es de ese pago (y de su orden), que
      // ya se busca por `via` con el id de la orden. Así lo lee describeEntries.
      if (via.purchase_order_payment?.length) {
        const clash = await db.$queryRaw<Array<{ id: number }>>(
          VIA_SQL.purchase_order_payment([ref.id], organization_id),
        );
        if (clash.length > 0) {
          const payment_types = new Set(via.purchase_order_payment);
          direct = direct.filter((t) => !payment_types.has(t));
        }
      }
      if (direct.length > 0) {
        or.push({
          source_document_type: null,
          source_type: { in: direct },
          source_id: ref.id,
        });
      }
      for (const [via_key, types] of Object.entries(via) as Array<[SourceDocumentVia, string[]]>) {
        const rows = await db.$queryRaw<Array<{ id: number }>>(
          VIA_REVERSE_SQL[via_key](ref.id, organization_id),
        );
        const ids = rows.map((r) => Number(r.id));
        if (ids.length > 0) {
          or.push({ source_document_type: null, source_type: { in: types }, source_id: { in: ids } });
        }
      }
    }
    return { OR: or };
  }

  /**
   * FT2 · RT2.1: asientos cuyo documento origen tiene ese número. Los nuevos
   * lo guardan en `source_reference`; con el tipo elegido también se buscan
   * los documentos de ese número dentro del alcance (tienda u organización) y
   * sus asientos viejos, que resuelven el origen al leer.
   */
  async documentNumberWhere(
    db: RawQueryClient,
    scope: DocumentScope,
    number: string,
    type: SourceDocumentType | null,
  ): Promise<Prisma.accounting_entriesWhereInput> {
    const or: Prisma.accounting_entriesWhereInput[] = [
      {
        source_reference: { contains: number, mode: 'insensitive' },
        ...(type && { source_document_type: type }),
      },
    ];
    if (type && isSourceDocumentType(type)) {
      const documents = await this.searchDocuments(db, type, scope, {
        search: number,
        limit: DOCUMENT_NUMBER_MATCH_LIMIT,
        reference_only: true,
      });
      if (documents.length > 0) {
        or.push(
          await this.entriesWhereForDocuments(
            db,
            scope.organization_id,
            documents.map((d) => ({ type, id: d.id })),
          ),
        );
      }
    }
    return { OR: or };
  }

  /**
   * Asientos «Sin documento origen» (RT1.4), para filtrar y contar. Sigue la
   * misma regla que describeEntries (FT1 fix P3-1): sin columnas M4, no manual
   * y con un origen que no se puede resolver (sin tipo, tipo fuera del
   * catálogo o tipo de documento sin `source_id`); una reversión con
   * `reversal_of_entry_id` hereda el origen de su asiento original.
   */
  withoutSourceWhere(): Prisma.accounting_entriesWhereInput {
    const not_manual = { source_document_type: null, entry_type: { not: 'manual' as const } };
    return {
      ...not_manual,
      OR: [
        { reversal_of_entry_id: null, ...this.unresolvedSourceWhere() },
        { reversal_of_entry: { is: { ...not_manual, ...this.unresolvedSourceWhere() } } },
      ],
    };
  }

  /** `source_type`/`source_id` que no llevan a ningún documento ni operación tipada. */
  private unresolvedSourceWhere(): Prisma.accounting_entriesWhereInput {
    return {
      OR: [
        { source_type: null },
        { source_type: { notIn: [...CATALOG_SOURCE_TYPES, REVERSAL_SOURCE_TYPE] } },
        { source_type: { in: CATALOG_DOCUMENT_SOURCE_TYPES }, source_id: null },
      ],
    };
  }

  /** Asientos cuyo documento origen es de un tipo (columnas M4 o catálogo). */
  documentTypeWhere(type: SourceDocumentType): Prisma.accounting_entriesWhereInput {
    const { direct, via } = sourceTypesForDocument(type);
    const legacy = [...new Set([...direct, ...Object.values(via).flat()])];
    return {
      OR: [
        { source_document_type: type },
        { source_document_type: null, source_type: { in: legacy } },
      ],
    };
  }

  /** Asientos manuales sin documento elegido, también «Ajuste», «Apertura» y «Cierre». */
  manualWhere(): Prisma.accounting_entriesWhereInput {
    return {
      source_document_type: null,
      OR: [
        { entry_type: 'manual', ...this.unresolvedSourceWhere() },
        { source_type: { in: [...MANUAL_SOURCE_TYPES] } },
      ],
    };
  }

  /**
   * Separa «Manual» de «Apertura» y «Cierre», que en la base comparten tipo
   * (el tipo guardado va aparte). `null`: el tipo se basta solo.
   */
  entryTypeWhere(entry_type: string): Prisma.accounting_entriesWhereInput | null {
    const mark = MANUAL_ENTRY_MARKS[entry_type];
    if (mark) return { source_type: mark };
    if (entry_type !== 'manual') return null;
    // Un `notIn` solo descartaría los asientos sin `source_type`.
    return {
      OR: [
        { source_type: null },
        { source_type: { notIn: Object.values(MANUAL_ENTRY_MARKS) } },
      ],
    };
  }

  entryTypeLabel(entry_type: string | null | undefined, source_type?: string | null): string {
    return (entry_type && ENTRY_TYPE_LABELS[visibleEntryType(entry_type, source_type)]) || 'Otro';
  }

  entryStatusLabel(status: string | null | undefined): string {
    return (status && ENTRY_STATUS_LABELS[status]) || 'Otro';
  }

  private inScope(document: ResolvedDocument, scope: DocumentScope): boolean {
    if (document.organization_id !== scope.organization_id) return false;
    if (scope.store_id == null) return true;
    return document.store_id == null || document.store_id === scope.store_id;
  }

  private reversalOriginalId(e: EntryForSource): number | null {
    if (e.reversal_of_entry_id != null) return e.reversal_of_entry_id;
    if (e.source_type === REVERSAL_SOURCE_TYPE && e.source_id != null) return e.source_id;
    return null;
  }

  private plain(
    status: EntrySourceStatus,
    label: string,
    reversal_of_entry_number: string | null,
  ): EntrySource {
    return {
      status,
      display: label,
      label,
      operation: null,
      reference: null,
      document_type: null,
      document_id: null,
      third_party: null,
      route: null,
      reversal_of_entry_number,
    };
  }

  private toResolved(type: SourceDocumentType, row: DocumentRow): ResolvedDocument {
    const label =
      type === 'invoice' && row.variant
        ? (INVOICE_TYPE_LABELS[row.variant] ?? SOURCE_DOCUMENT_TYPES.invoice.label)
        : SOURCE_DOCUMENT_TYPES[type].label;
    return {
      type,
      id: Number(row.id),
      reference: row.reference ?? null,
      label,
      third_party_name: row.third_party_name ?? null,
      third_party_tax_id: row.third_party_tax_id ?? null,
      document_date: row.document_date ?? null,
      organization_id: Number(row.organization_id),
      store_id: row.store_id == null ? null : Number(row.store_id),
      route: row.link_id != null ? SOURCE_DOCUMENT_TYPES[type].route(Number(row.link_id)) : null,
    };
  }
}

/**
 * Fecha escrita en el buscador del origen («2026-03-10» o «10/03/2026»), como
 * día UTC; null si el texto no es una fecha válida.
 */
export function parseSearchDate(text: string): Date | null {
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  const local = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text);
  const [year, month, day] = iso
    ? [Number(iso[1]), Number(iso[2]), Number(iso[3])]
    : local
      ? [Number(local[3]), Number(local[2]), Number(local[1])]
      : [0, 0, 0];
  if (!year) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? date : null;
}
