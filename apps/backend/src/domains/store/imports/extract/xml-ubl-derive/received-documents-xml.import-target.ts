import type { Prisma } from '@prisma/client';
import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { contextStoreId } from '../../adapters/import-adapter.helpers';
import { importScopedQueryRaw, importScopedSql, tenantSql } from '../../common/import-tenant-sql';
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
  type FieldSpecType,
  type ImportRowIssue,
  type ImportRowValidation,
  type ImportRunEffect,
  type ImportRunItem,
  type ImportStagingRow,
  type LaterActivity,
  type MovementKind,
  type RevertOutcome,
} from '../../contracts/imports-contract';
import { UBL_HEADERS } from '../tabular/xml.extractor';

const LABELS: Record<(typeof UBL_HEADERS)[number], [label: string, type: FieldSpecType]> = {
  document_type: ['Tipo de documento', 'string'],
  number: ['Número', 'string'],
  cufe: ['CUFE', 'string'],
  issue_date: ['Fecha', 'date'],
  currency: ['Moneda', 'string'],
  supplier_nit: ['NIT del emisor', 'string'],
  supplier_name: ['Emisor', 'string'],
  customer_nit: ['NIT del adquirente', 'string'],
  customer_name: ['Adquirente', 'string'],
  tax_total: ['Impuestos', 'money'],
  total: ['Total', 'money'],
  lines: ['Líneas', 'integer'],
};

/** What the preview shows of the document: the header the XML extractor reads. */
export const RECEIVED_XML_IMPORT_FIELDS: readonly FieldSpec[] = UBL_HEADERS.map((key) => ({
  key,
  label: LABELS[key][0],
  type: LABELS[key][1],
  required: false,
  synonyms: [key],
}));

const ALREADY_REGISTERED: ImportRowIssue = {
  field: 'cufe',
  code: 'already_registered',
  message: 'Ya estaba en Vendix',
  severity: 'warning',
};

const cufeOf = (row: ImportStagingRow): string | null => String(row.data?.cufe ?? '').trim().toLowerCase() || null;

/**
 * An electronic document (UBL XML) dropped in the importer (odd/tasks/
 * importador-universal.md §5.3.3 «XML UBL (E12)»; unit u3-18). The importer
 * only derives it: 0 rows, 0 items and no undo, because the document belongs
 * to Received documents (fiscal). Every row is `skip`, so it adds nothing to
 * «Cargar»; «Registrar en Documentos recibidos» is `ImportReceivedXmlService`.
 */
export class ReceivedDocumentsXmlImportTarget implements ImportTargetHandler {
  readonly key = 'received_documents_xml' as const;
  readonly movements: readonly MovementKind[] = ['create'];
  readonly fields = RECEIVED_XML_IMPORT_FIELDS;
  readonly relations = [] as const;
  readonly dependsOn = [] as const;
  readonly matchKeys = [] as const;
  readonly requiredPermission = IMPORT_TARGET_PERMISSIONS.received_documents_xml.load;
  readonly revertPermission = null;
  readonly atomicity = 'page' as const;
  readonly undo = 'exact' as const;

  constructor(private readonly prisma: StorePrismaService) {}

  impact(): 'low' {
    return 'low';
  }

  async validateRows(rows: ImportStagingRow[], _scope: ImportValidateScope): Promise<ImportRowValidation[]> {
    const storeId = contextStoreId();
    if (storeId === null) throw new Error('received XML import target needs a store in the request context');
    const live = rows.filter((row) => row.status !== 'excluded');
    const cufes = [...new Set(live.flatMap((row) => cufeOf(row) ?? []))];
    const known = cufes.length
      ? await importScopedQueryRaw<{ cufe: string }[]>(
          this.prisma.withoutScope() as unknown as Prisma.TransactionClient,
          importScopedSql`SELECT lower(d."document_key") AS cufe FROM "received_documents" d
            WHERE ${tenantSql({ store_id: storeId }, 'd')} AND lower(d."document_key") = ANY(${cufes}::text[])`,
        )
      : [];
    const registered = new Set(known.map((document) => document.cufe));
    return live.map((row) => {
      const repeated = registered.has(cufeOf(row) ?? '');
      return {
        row_id: row.id,
        status: repeated ? 'warning' : 'valid',
        action: 'skip',
        existing_id: null,
        issues: repeated ? [ALREADY_REGISTERED] : [],
      };
    });
  }

  /** Never writes: a mixed run that is loaded skips the document. */
  async applyPage(rows: ImportStagingRow[], _ctx: ApplyCtx): Promise<ApplyRowResult[]> {
    return rows.map((row) => ({ row_id: BigInt(row.id), status: 'skipped' }));
  }

  async snapshotBefore(): Promise<Record<number, object>> {
    return {};
  }

  async captureAfter(): Promise<Record<number, object>> {
    return {};
  }

  async laterActivity(_items: ImportRunItem[], _ctx: RevertCtx): Promise<LaterActivity[]> {
    return [];
  }

  /** The run never has items of this target. */
  async revert(items: ImportRunItem[], _effects: ImportRunEffect[], _ctx: RevertCtx): Promise<RevertOutcome[]> {
    return items.map((item) => ({ item_id: item.id, status: 'not_applicable' }));
  }
}
