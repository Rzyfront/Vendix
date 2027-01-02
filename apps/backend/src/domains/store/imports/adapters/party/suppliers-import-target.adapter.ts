import { ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { DOCUMENT_TYPE_CODES } from '@common/constants/document-types';
import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import type { BulkImportEntityHandler } from '../../../bulk-import/bulk-import.types';
import type { ApplyCtx, ImportValidateScope, RevertCtx } from '../../contracts/import-target-handler.types';
import type {
  FieldSpec,
  ImportRowIssue,
  ImportRowValidation,
  ImportRunEffect,
  ImportRunItem,
  ImportStagingRow,
  LaterActivity,
} from '../../contracts/imports-contract';
import {
  changeOf,
  decideRow,
  derivedIssue,
  documentForms,
  nameKey,
  nitBeforeHyphen,
  nitWithGluedDv,
  sameDocument,
  textKey,
  type TypedDocument,
  type ExistingCandidate,
  type ExistingKey,
} from '../../match/import-existing.core';
import {
  candidatesOf,
  loadReadScope,
  partiesWithDocument,
  readExistingSuppliers,
  requestReadScope,
  type ExistingRawClient,
  type ExistingReadScope,
} from '../../match/import-existing.reader';
import {
  importKeepsExisting,
  type ImportExistingDetail,
  type ImportExistingHooks,
  type ImportExistingVerdicts,
  type ImportMatchRow,
} from '../../match/import-existing.types';
import { givesBack, type ImportReturnedKey } from '../../match/import-taken-keys';
import { fileRowOf, fileRowsWith, sameDocumentRows, type ImportFileRepeatHooks, type ImportFileScope } from '../../match/import-file-repeats';
import type { CreatedDependentsSpec, PosteriorActivityProbe } from '../../revert/posterior-activity.probe';
import {
  canonicalPartyDocument,
  isEmptyValue,
  type PartyDocumentFields,
} from './import-party-document';
import { hasIncompleteAddress, incompleteAddressIssue, SUPPLIER_ADDRESS, unknownCountryIssue, withdrawAddresses } from './party-existing-address';
import {
  PartyImportTargetAdapter,
  profileSynonyms,
  recomputeValidation,
} from './party-import-target.adapter';
import { parseSupplierState } from '../../../bulk-import/handlers/suppliers-bulk-import.handler';
import { changedAddresses, supplierAddressOf } from './party-written-address';

const syn = profileSynonyms('suppliers');

/** Destination schema; synonyms come from the legacy mapper (single source). */
export const SUPPLIER_IMPORT_FIELDS: readonly FieldSpec[] = [
  { key: 'name', label: 'Nombre o razón social', type: 'string', required: true, synonyms: syn('name'), max_length: 255 },
  { key: 'code', label: 'Código del proveedor', type: 'string', required: true, synonyms: syn('code'), max_length: 50 },
  { key: 'document_type', label: 'Tipo de documento', type: 'enum', required: false, synonyms: syn('document_type'), enum_values: [...DOCUMENT_TYPE_CODES] },
  { key: 'tax_id', label: 'NIT o documento', type: 'document', required: false, synonyms: syn('tax_id'), max_length: 50, examples: ['900.123.456-7'] },
  { key: 'verification_digit', label: 'Dígito de verificación', type: 'string', required: false, synonyms: syn('verification_digit'), max_length: 1 },
  { key: 'person_type', label: 'Tipo de persona', type: 'string', required: false, synonyms: syn('person_type'), examples: ['NATURAL', 'JURIDICA'] },
  { key: 'tax_regime', label: 'Régimen tributario', type: 'string', required: false, synonyms: syn('tax_regime'), max_length: 50 },
  { key: 'contact_person', label: 'Persona de contacto', type: 'string', required: false, synonyms: syn('contact_person'), max_length: 255 },
  { key: 'email', label: 'Correo', type: 'email', required: false, synonyms: syn('email'), max_length: 255 },
  { key: 'phone', label: 'Teléfono', type: 'phone', required: false, synonyms: syn('phone'), max_length: 50 },
  { key: 'mobile', label: 'Celular', type: 'phone', required: false, synonyms: syn('mobile'), max_length: 50 },
  { key: 'website', label: 'Sitio web', type: 'string', required: false, synonyms: syn('website'), max_length: 255 },
  { key: 'payment_terms', label: 'Condiciones de pago', type: 'string', required: false, synonyms: syn('payment_terms'), max_length: 255 },
  { key: 'currency', label: 'Moneda', type: 'string', required: false, synonyms: syn('currency'), max_length: 10 },
  { key: 'lead_time_days', label: 'Días de entrega', type: 'integer', required: false, synonyms: syn('lead_time_days') },
  { key: 'notes', label: 'Notas', type: 'text', required: false, synonyms: syn('notes') },
  { key: 'state', label: 'Estado', type: 'string', required: false, synonyms: syn('state'), examples: ['activo', 'inactivo'] },
  { key: 'supplier_category', label: 'Categoría', type: 'string', required: false, synonyms: syn('supplier_category'), examples: ['bienes', 'transportadora', 'servicios'] },
  { key: 'bank_name', label: 'Banco', type: 'string', required: false, synonyms: syn('bank_name'), max_length: 120 },
  { key: 'bank_account_number', label: 'Número de cuenta', type: 'string', required: false, synonyms: syn('bank_account_number'), max_length: 60 },
  { key: 'bank_account_type', label: 'Tipo de cuenta', type: 'string', required: false, synonyms: syn('bank_account_type'), examples: ['ahorros', 'corriente'] },
  { key: 'address_line1', label: 'Dirección', type: 'string', required: false, synonyms: syn('address_line1') },
  { key: 'address_line2', label: 'Complemento de dirección', type: 'string', required: false, synonyms: syn('address_line2') },
  { key: 'city', label: 'Ciudad', type: 'string', required: false, synonyms: syn('city') },
  { key: 'state_province', label: 'Departamento', type: 'string', required: false, synonyms: syn('state_province') },
  { key: 'country_code', label: 'País', type: 'string', required: false, synonyms: syn('country_code') },
  { key: 'postal_code', label: 'Código postal', type: 'string', required: false, synonyms: syn('postal_code') },
];

/**
 * Dependents of a created supplier for the v2 probe (§9.3, u3-01): the uses
 * of the supplier in documents, with the tenant column of each table, plus
 * the linked products (§5.3.1 «productos ligados»): a product linked later
 * from the supplier's page blocks. The purchase orders, opening payables and
 * product links of live items of the same run never block: they are undone
 * first (§5.4, §9.5). `supplier_products` has no tenant column; the
 * ownership of the supplier carries it.
 */
export const SUPPLIER_PROBE_DEPENDENTS: CreatedDependentsSpec = {
  entity_table: { table: 'suppliers', tenant: 'organization_id' },
  dependents: [
    {
      table: 'purchase_orders',
      column: 'supplier_id',
      tenant: 'organization_id',
      own_items: { entity: 'purchase_orders', column: 'id' },
    },
    {
      table: 'accounts_payable',
      column: 'supplier_id',
      tenant: 'organization_id',
      own_items: { entity: 'payables_opening', column: 'id' },
    },
    {
      table: 'supplier_products',
      column: 'supplier_id',
      tenant: 'none',
      own_items: { entity: 'products', column: 'product_id' },
    },
    { table: 'invoices', column: 'supplier_id', tenant: 'organization_id' },
    { table: 'received_documents', column: 'supplier_id', tenant: 'organization_id' },
    { table: 'dispatch_notes', column: 'supplier_id', tenant: 'store_id' },
    { table: 'withholding_calculations', column: 'supplier_id', tenant: 'organization_id' },
    { table: 'late_withholdings', column: 'supplier_id', tenant: 'organization_id' },
    { table: 'purchase_vat_contributions', column: 'supplier_id', tenant: 'organization_id' },
    { table: 'service_plan_activities', column: 'supplier_id', tenant: 'store_id' },
    { table: 'shipping_methods', column: 'default_carrier_supplier_id', tenant: 'store_id' },
    { table: 'dispatch_routes', column: 'external_carrier_supplier_id', tenant: 'store_id' },
  ],
};

export const SUPPLIER_DOCUMENT: PartyDocumentFields = {
  type: 'document_type',
  number: 'tax_id',
  dv: 'verification_digit',
  personType: 'person_type',
};

/** Store and organization of the request; the worker sets them (`runIsolated`). */
function requestTenant(): { storeId: number; organizationId: number } {
  const context = RequestContextService.getContext();
  const storeId = Number(context?.store_id);
  const organizationId = Number(context?.organization_id);
  if (
    !Number.isInteger(storeId) ||
    storeId <= 0 ||
    !Number.isInteger(organizationId) ||
    organizationId <= 0
  ) {
    throw new ForbiddenException(
      'Access denied - store context required for suppliers import',
    );
  }
  return { storeId, organizationId };
}

/**
 * Suppliers the store sees, like the legacy writer: organization suppliers
 * (`store_id` null) plus the store's own, archived ones included (the writer
 * matches and updates them too).
 */
function visibleSuppliersWhere(): Record<string, unknown> {
  const { storeId, organizationId } = requestTenant();
  return {
    organization_id: organizationId,
    OR: [{ store_id: null }, { store_id: storeId }],
  };
}

/** Neither a code nor a NIT to take it from (R21-4): the importer never invents one. */
const CODE_REQUIRED_MESSAGE = 'Falta el código del proveedor. Escribe su código o su NIT.';

/** Text fields shown when the file says something else than the stored supplier. */
const COMPARED_TEXT_FIELDS = [
  'name',
  'code',
  'document_type',
  'tax_regime',
  'contact_person',
  'email',
  'website',
  'payment_terms',
  'currency',
  'notes',
  'bank_name',
  'bank_account_number',
] as const;

interface SupplierByDocument {
  id: number;
  code: string;
  name: string;
  tax_id: string | null;
  document_type: string | null;
}

/** Document of a row or of a stored supplier, to compare it: a NIT without its DV, any other as written. */
export function supplierDocument(data: Record<string, unknown>): TypedDocument {
  const { number, type } = canonicalPartyDocument(data, SUPPLIER_DOCUMENT, 'nit_when_hyphenated');
  return { number: type === 'NIT' ? number : number && String(data.tax_id), type };
}

const alphanumeric = (value: string): string =>
  value.toUpperCase().replace(/[^0-9A-Z]/g, '');

/**
 * Suppliers target of the universal importer (T0.4, S4 · S7) over the legacy
 * `SuppliersBulkImportHandler` (writer untouched; it updates through
 * `SuppliersService.update` with the `existing_id` of its own dry run).
 *
 * - Movements: `create`, `update`, `upsert`.
 * - Match key: the supplier code, like the writer, among the suppliers the
 *   store sees. The NIT/document is not a match key: the writer never matches
 *   by it. In «Crear o actualizar», a row whose NIT already belongs to another
 *   visible supplier gets a warning instead (`tax_id_other_supplier`),
 *   comparing the canonical NIT on both sides (`tax_id` is stored as typed,
 *   e.g. `900.123.456-7`). A table that only creates leaves that row out as
 *   «Ya existe» (`compareExisting`).
 * - Undo: a created supplier is archived (`state = archived`, same as
 *   «Eliminar») unless a document of the organization uses it; an updated one
 *   gets its previous values back while nobody changed it after the import.
 *   The address of the row is always another record the supplier points to,
 *   in a table that updates («Crear y actualizar», «Actualizar») as in a
 *   chosen row: the previous one comes back whole and the new one is taken
 *   away while nothing else uses it. Somebody edited the new one: the supplier
 *   is not undone (`changed_after_import`).
 */
export class SuppliersImportTargetAdapter extends PartyImportTargetAdapter implements ImportExistingHooks, ImportFileRepeatHooks {
  readonly derivedFields = ['code'] as const;
  readonly fileRepeatCodes = ['tax_id_repeated_in_file'] as const;
  readonly repeatsAcrossFiles = true;

  constructor(inner: BulkImportEntityHandler, prisma: StorePrismaService) {
    super(inner, prisma, {
      key: 'suppliers',
      movements: ['create', 'update', 'upsert'],
      fields: SUPPLIER_IMPORT_FIELDS,
      relations: [],
      dependsOn: [],
      matchKeys: [['code']],
      model: 'suppliers',
      columns: [
        'name',
        'code',
        'contact_person',
        'email',
        'phone',
        'mobile',
        'website',
        'tax_id',
        'document_type',
        'verification_digit',
        'tax_regime',
        'person_type',
        'payment_terms',
        'currency',
        'lead_time_days',
        'notes',
        'state',
        'supplier_category',
        'bank_name',
        'bank_account_number',
        'bank_account_type',
        'address_id',
      ],
      matchTenant: 'organization_id',
      matchColumns: { code: 'code' },
      get matchWhere() {
        return visibleSuppliersWhere();
      },
      archive: () => ({ state: 'archived' }),
      // Checked organization-wide by `probe`.
      dependents: [],
      document: SUPPLIER_DOCUMENT,
      untypedDocument: 'nit_when_hyphenated',
      tenantWhere: visibleSuppliersWhere,
      probe: SUPPLIER_PROBE_DEPENDENTS,
      reactivation: {
        inactiveStates: ['inactive', 'archived'],
        archivedState: 'archived',
        activeState: 'active',
      },
    });
  }

  /** Code and tax id the suppliers had before; the code of an archived one is not free either. */
  protected override async returnedKeys(
    items: ImportRunItem[],
    run: PosteriorActivityProbe['run'],
    ctx: RevertCtx,
  ): Promise<ImportReturnedKey[]> {
    const documentOf = (values: Record<string, unknown> | null): TypedDocument => ({
      number: (values?.tax_id as string | null) ?? null,
      type: (values?.document_type as string | null) ?? null,
    });
    const codes = items.filter((item) => givesBack(item, 'code'));
    const taxIds = items.filter((item) => givesBack(item, 'tax_id') && !sameDocument(documentOf(item.before), documentOf(item.after)));
    if (codes.length + taxIds.length === 0) return [];
    const found = await readExistingSuppliers(ctx.tx as unknown as ExistingRawClient, run, {
      codes: codes.map((item) => textKey(item.before?.code)),
      tax_ids: taxIds.flatMap((item) => documentForms(documentOf(item.before))),
      names: [],
    });
    const owners = (item: ImportRunItem, candidates: readonly ExistingCandidate[]) =>
      candidates
        .filter((c) => c.id !== item.entity_id)
        .map((c) => ({ entity: this.key, id: c.id, ref: { ref_table: 'suppliers', ref_id: c.id } }));
    return [
      ...codes.map((item) => ({ item, field: 'code', owners: owners(item, candidatesOf(found.code, [textKey(item.before?.code)])) })),
      ...taxIds.map((item) => ({ item, field: 'tax_id', owners: owners(item, partiesWithDocument(found.tax_id, documentOf(item.before)).filter((c) => c.active)) })),
    ];
  }

  override async validateRows(
    rows: ImportStagingRow[],
    scope: ImportValidateScope,
  ): Promise<ImportRowValidation[]> {
    const validations = (await super.validateRows(rows, scope)).map((validation) => ({
      ...validation,
      issues: validation.issues.map((issue) =>
        issue.code === 'required' && issue.field === 'code' ? { ...issue, message: CODE_REQUIRED_MESSAGE } : issue,
      ),
    }));
    const active = validations.filter((v) => v.action !== 'skip');
    if (active.length === 0) return validations;
    // A supplier the writer matches by code may be inactive or archived
    // (§5.3.1): `withReactivation` runs on every return path below.

    const dataById = await this.rowData(
      rows,
      active.map((v) => v.row_id),
    );
    if (importKeepsExisting(scope.movement)) {
      // A NIT of the store is «Ya existe» there; the other rows of the file with it are in `fileRepeats`.
      return this.withReactivation(validations, scope, new Map(), ['exists_in_store']);
    }
    const documents = new Map<number, { number: string; nitWithDv: string | null }>();
    for (const validation of active) {
      const data = dataById.get(validation.row_id);
      if (!data) continue;
      const doc = canonicalPartyDocument(data, SUPPLIER_DOCUMENT, 'nit_when_hyphenated');
      if (!doc.number) continue;
      documents.set(validation.row_id, {
        number: alphanumeric(doc.number),
        nitWithDv:
          doc.type === 'NIT' && doc.expectedDv
            ? alphanumeric(doc.number) + doc.expectedDv
            : null,
      });
    }
    const holders = await this.suppliersByDocument(
      [...documents.values()].map((d) => d.number),
    );
    if (holders.length === 0) {
      return this.withReactivation(validations, scope, new Map(), [
        'exists_in_store',
      ]);
    }

    const checked = validations.map((validation) => {
      const doc = documents.get(validation.row_id);
      if (validation.action === 'skip' || !doc) return validation;
      const holder = holders.find(
        (supplier) =>
          supplier.id !== (validation.existing_id ?? null) &&
          this.sameDocument(supplier, doc),
      );
      if (!holder) return validation;
      return recomputeValidation(
        validation,
        [
          ...validation.issues,
          {
            field: 'tax_id',
            code: 'tax_id_other_supplier',
            message: `El documento «${doc.number}» ya es del proveedor «${holder.name}» (código «${holder.code}»). Esta fila no lo actualiza: el proveedor se identifica por su código.`,
            severity: 'warning',
          },
        ],
        scope.movement,
      );
    });
    return this.withReactivation(checked, scope, new Map(), ['exists_in_store']);
  }

  // ─── Repeated rows (§18.4.1) ────────────────────────────────────────────

  /** A supplier without a code takes its NIT, without separators nor verification digit. */
  deriveKeys(data: Record<string, unknown>): { data: Record<string, unknown>; issue?: ImportRowIssue } {
    if (!isEmptyValue(data.code)) return { data };
    const doc = canonicalPartyDocument(data, SUPPLIER_DOCUMENT, 'nit_when_hyphenated');
    // `9001234567` typed with its verification digit glued, and nowhere else.
    const number =
      (doc.dv === null && nitWithGluedDv(doc.number, doc.type)) || nitBeforeHyphen(data.tax_id, doc.type) || doc.number;
    if (!number) return { data };
    return {
      data: { ...data, code: number },
      issue: derivedIssue('code', `La fila no trae código: se usará su ${doc.type === null || doc.type === 'NIT' ? 'NIT' : 'documento'} ${number}. Puedes cambiarlo.`),
    };
  }

  findExisting(rows: ImportMatchRow[]): Promise<ImportExistingVerdicts> {
    return this.compareExisting(
      this.prisma.withoutScope() as unknown as ExistingRawClient,
      requestReadScope(this.key),
      rows,
    );
  }

  recheckExisting(rows: ImportMatchRow[], ctx: ApplyCtx): Promise<ImportExistingVerdicts> {
    return this.compareExisting(ctx.tx as unknown as ExistingRawClient, loadReadScope(ctx), rows);
  }

  /** A supplier depends on no other row: the ones with its NIT are only noticed (`fileRepeats`). */
  rowsTogether(): Promise<number[]> {
    return Promise.resolve([]);
  }

  /**
   * Two rows of the file that leave one NIT in two suppliers, new or chosen to
   * change: both are loaded, and the person knows.
   */
  async fileRepeats(scope: ImportFileScope): Promise<Map<number, ImportRowIssue>> {
    const rows = await fileRowsWith(this.prisma.withoutScope() as unknown as ExistingRawClient, scope, 'tax_id', { chosen: true });
    const order = new Map(rows.map((row, at) => [row.id, at]));
    const pairs = sameDocumentRows(rows, supplierDocument, (row, other) => {
      if (row.existing_id !== null && other.existing_id !== null) return row.existing_id !== other.existing_id;
      if (row.table_id !== other.table_id) return true;
      const [code, theirs] = [textKey(row.data.code), textKey(other.data.code)];
      return !!code && !!theirs && code !== theirs;
    });
    return new Map(
      [...pairs].map(([id, { row, other }]) => {
        const [code, theirs] = [textKey(row.data.code), textKey(other.data.code)];
        const differentCode = !!code && !!theirs && code !== theirs;
        return [
          id,
          {
            field: 'tax_id',
            code: this.fileRepeatCodes[0],
            message:
              row.existing_id !== null && other.existing_id !== null
                ? `La ${fileRowOf(other, row)} deja el mismo NIT en otro proveedor que ya tienes: los dos quedan con ese NIT. Corrige el que no sea.`
                : differentCode
                  ? `La ${fileRowOf(other, row)} trae el mismo NIT con otro código: son dos proveedores distintos para Vendix. Si es el mismo, excluye una de las dos.`
                  : `La ${fileRowOf(other, row)} trae este mismo proveedor y se carga ${order.get(other.id)! < order.get(row.id)! ? 'primero' : 'después'}. Si es el mismo, excluye solo una de las dos.`,
            severity: 'warning' as const,
          },
        ];
      }),
    );
  }

  private async compareExisting(
    db: ExistingRawClient,
    scope: ExistingReadScope,
    rows: ImportMatchRow[],
  ): Promise<ImportExistingVerdicts> {
    const facts = rows.map((row) => ({ row, document: supplierDocument(row.data) }));
    const found = await readExistingSuppliers(db, scope, {
      codes: rows.map((row) => textKey(row.data.code)),
      tax_ids: facts.flatMap(({ document }) => documentForms(document)),
      names: rows.map((row) => nameKey(row.data.name)),
    });
    const out: ImportExistingVerdicts = new Map();
    for (const { row, document } of facts) {
      const keys: ExistingKey[] = [];
      const code = textKey(row.data.code);
      if (code) {
        keys.push({
          by: 'code',
          field: 'code',
          value: String(row.data.code).trim(),
          derived: documentForms(document).includes(code),
          candidates: candidatesOf(found.code, [code]),
        });
      }
      if (document.number) {
        keys.push({
          by: 'nit',
          field: 'tax_id',
          value: String(row.data.tax_id).trim(),
          candidates: partiesWithDocument(found.tax_id, document),
        });
      }
      const verdict = decideRow({
        noun: 'proveedor',
        keys,
        name: isEmptyValue(row.data.name) ? null : { field: 'name', value: String(row.data.name).trim() },
        homonyms: candidatesOf(found.name, [nameKey(row.data.name)]),
      });
      if (verdict) out.set(row.id, verdict);
    }
    return out;
  }

  protected override undoUses(): CreatedDependentsSpec {
    return SUPPLIER_PROBE_DEPENDENTS;
  }

  protected override extraLaterActivity(probe: PosteriorActivityProbe, items: ImportRunItem[], ctx: RevertCtx): Promise<LaterActivity[]> {
    return changedAddresses(probe, items, supplierAddressOf, ctx);
  }

  /** The address the row added goes with its item (§9.3, §18.4.3). */
  protected override revertEffects(item: ImportRunItem, effects: ImportRunEffect[], ctx: RevertCtx): Promise<void> {
    return withdrawAddresses(effects, item.store_id, ctx);
  }

  async describeExisting(
    rows: { id: number; existing_id: number; data: Record<string, unknown> }[],
    ctx: ApplyCtx,
  ): Promise<Map<number, ImportExistingDetail>> {
    const out = new Map<number, ImportExistingDetail>();
    if (rows.length === 0) return out;
    const { store_id, organization_id } = ctx.snapshot;
    const records = await ctx.tx.suppliers.findMany({
      where: {
        id: { in: [...new Set(rows.map((row) => row.existing_id))] },
        organization_id,
        OR: [{ store_id: null }, { store_id }],
      },
    });
    const byId = new Map(records.map((record) => [record.id, record as unknown as Record<string, unknown>]));
    for (const { id, existing_id, data } of rows) {
      const record = byId.get(existing_id);
      if (!record) continue;
      const sameNit = sameDocument(supplierDocument(data), supplierDocument(record));
      out.set(id, {
        label: String(record.name ?? ''),
        changes: [
          ...COMPARED_TEXT_FIELDS.flatMap((field) => changeOf(field, record[field], data[field])),
          ...(sameNit ? [] : changeOf('tax_id', record.tax_id, data.tax_id)),
          ...changeOf('phone', record.phone, data.phone, 'phone'),
          ...changeOf('mobile', record.mobile, data.mobile, 'phone'),
          ...changeOf('lead_time_days', record.lead_time_days, data.lead_time_days, 'number'),
        ],
      });
    }
    return out;
  }

  /** Canonical document of a stored supplier equals the row's. */
  private sameDocument(
    supplier: SupplierByDocument,
    doc: { number: string; nitWithDv: string | null },
  ): boolean {
    const stored = canonicalPartyDocument(
      { tax_id: supplier.tax_id, document_type: supplier.document_type },
      SUPPLIER_DOCUMENT,
      'nit_when_hyphenated',
    );
    if (!stored.number) return false;
    const storedNumber = alphanumeric(stored.number);
    // A NIT stored with its DV glued (`9001234567`) is the same NIT.
    return storedNumber === doc.number || storedNumber === doc.nitWithDv;
  }

  /**
   * Non-archived suppliers the store sees whose document starts with one of
   * `numbers` once separators are removed (exact comparison in memory). Raw
   * SQL with an explicit tenant filter: the stored `tax_id` keeps its dots and
   * hyphen, so Prisma filters cannot compare it.
   */
  private async suppliersByDocument(
    numbers: string[],
  ): Promise<SupplierByDocument[]> {
    const prefixes = [...new Set(numbers)].map((n) => `${n}%`);
    if (prefixes.length === 0) return [];
    const { storeId, organizationId } = requestTenant();
    const raw = this.prisma.withoutScope() as unknown as {
      $queryRaw<T>(query: Prisma.Sql): Promise<T>;
    };
    return raw.$queryRaw<SupplierByDocument[]>(Prisma.sql`
      SELECT id, code, name, tax_id, document_type::text AS document_type
      FROM suppliers
      WHERE organization_id = ${organizationId}
        AND (store_id IS NULL OR store_id = ${storeId})
        AND state::text <> 'archived'
        AND regexp_replace(upper(coalesce(tax_id, '')), '[^0-9A-Z]', '', 'g') LIKE ANY(${prefixes}::text[])
      LIMIT 1000`);
  }

  protected override validateRowData(
    row: ImportStagingRow,
    scope: ImportValidateScope,
  ): ImportRowIssue[] {
    const issues = super.validateRowData(row, scope);
    if (!isEmptyValue(row.data.state) && parseSupplierState(row.data.state) === null) {
      issues.push({
        field: 'state',
        code: 'unknown_supplier_state',
        message: `Estado «${String(row.data.state).trim()}» no reconocido: usa «Activo» o «Inactivo» (sin corregirlo, un proveedor nuevo queda activo).`,
        severity: 'warning',
      });
    }
    // The supplier goes in without an address, never with half of one (D21).
    if (hasIncompleteAddress(row.data, SUPPLIER_ADDRESS)) issues.push(incompleteAddressIssue(row.data, SUPPLIER_ADDRESS));
    else {
      const country = unknownCountryIssue(row.data, 'country_code');
      if (country) issues.push(country);
    }
    return issues;
  }
}
