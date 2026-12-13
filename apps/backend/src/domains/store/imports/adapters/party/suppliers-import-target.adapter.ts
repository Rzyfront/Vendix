import { ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { DOCUMENT_TYPE_CODES } from '@common/constants/document-types';
import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import type { BulkImportEntityHandler } from '../../../bulk-import/bulk-import.types';
import type { ImportValidateScope } from '../../contracts/import-target-handler.types';
import type {
  FieldSpec,
  ImportRowIssue,
  ImportRowValidation,
  ImportStagingRow,
} from '../../contracts/imports-contract';
import type { CreatedDependentsSpec } from '../../revert/posterior-activity.probe';
import type {
  ImportRunItemF0 as ImportRunItem,
  RevertOutcomeF0 as RevertOutcome,
} from '../../contracts/imports-f0-legacy.types';
import {
  canonicalPartyDocument,
  isEmptyValue,
  type PartyDocumentFields,
} from './import-party-document';
import {
  type OrgWideDependent,
  PartyImportTargetAdapter,
  profileSynonyms,
  recomputeValidation,
} from './party-import-target.adapter';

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
 * Documents of the organization that make a supplier "already used" (§9.2,
 * F0 path). Product links (`supplier_products`) are left out here: F0 cannot
 * tell the links of the same run apart (a products import of the run links
 * them). The v2 probe below does, through `own_items`, and checks them.
 */
export const SUPPLIER_IMPORT_DEPENDENTS: readonly OrgWideDependent[] = [
  { table: 'purchase_orders', column: 'supplier_id', label: 'órdenes de compra' },
  { table: 'accounts_payable', column: 'supplier_id', label: 'cuentas por pagar' },
  { table: 'invoices', column: 'supplier_id', label: 'facturas' },
  { table: 'received_documents', column: 'supplier_id', label: 'documentos recibidos' },
  { table: 'dispatch_notes', column: 'supplier_id', label: 'remisiones' },
  { table: 'withholding_calculations', column: 'supplier_id', label: 'retenciones' },
  { table: 'late_withholdings', column: 'supplier_id', label: 'retenciones' },
  { table: 'purchase_vat_contributions', column: 'supplier_id', label: 'IVA de compras' },
  { table: 'service_plan_activities', column: 'supplier_id', label: 'planes de servicio' },
  { table: 'shipping_methods', column: 'default_carrier_supplier_id', label: 'métodos de envío' },
  { table: 'dispatch_routes', column: 'external_carrier_supplier_id', label: 'rutas de despacho' },
];

/**
 * Dependents of a created supplier for the v2 probe (§9.3, u3-01): the uses
 * of `SUPPLIER_IMPORT_DEPENDENTS` with the tenant column of each table, plus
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

const DOCUMENT: PartyDocumentFields = {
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

interface SupplierByDocument {
  id: number;
  code: string;
  name: string;
  tax_id: string | null;
  document_type: string | null;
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
 *   by it. A row whose NIT already belongs to another visible supplier gets a
 *   warning instead (`tax_id_other_supplier`), comparing the canonical NIT on
 *   both sides (`tax_id` is stored as typed, e.g. `900.123.456-7`).
 * - Undo: a created supplier is archived (`state = archived`, same as
 *   «Eliminar») unless a document of the organization uses it; an updated one
 *   gets its previous values back while nobody changed it after the import.
 *   The address is edited in place by the writer and is not restored.
 */
export class SuppliersImportTargetAdapter extends PartyImportTargetAdapter {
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
      matchColumns: { code: 'code' },
      get matchWhere() {
        return visibleSuppliersWhere();
      },
      archive: () => ({ state: 'archived' }),
      // Checked organization-wide by `orgWideDependents`.
      dependents: [],
      document: DOCUMENT,
      untypedDocument: 'nit_when_hyphenated',
      orgWideDependents: SUPPLIER_IMPORT_DEPENDENTS,
      tenantWhere: visibleSuppliersWhere,
      probe: SUPPLIER_PROBE_DEPENDENTS,
      reactivation: {
        inactiveStates: ['inactive', 'archived'],
        archivedState: 'archived',
        activeState: 'active',
      },
    });
  }

  override async validateRows(
    rows: ImportStagingRow[],
    scope: ImportValidateScope,
  ): Promise<ImportRowValidation[]> {
    const validations = await super.validateRows(rows, scope);
    const active = validations.filter((v) => v.action !== 'skip');
    if (active.length === 0) return validations;
    // A supplier the writer matches by code may be inactive or archived
    // (§5.3.1): `withReactivation` runs on every return path below.

    const dataById = await this.rowData(
      rows,
      active.map((v) => v.row_id),
    );
    const documents = new Map<number, { number: string; nitWithDv: string | null }>();
    for (const validation of active) {
      const data = dataById.get(validation.row_id);
      if (!data) continue;
      const doc = canonicalPartyDocument(data, DOCUMENT, 'nit_when_hyphenated');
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

  /** Canonical document of a stored supplier equals the row's. */
  private sameDocument(
    supplier: SupplierByDocument,
    doc: { number: string; nitWithDv: string | null },
  ): boolean {
    const stored = canonicalPartyDocument(
      { tax_id: supplier.tax_id, document_type: supplier.document_type },
      DOCUMENT,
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

  /** The writer edits the address in place; undo says it is not restored. */
  protected override async revertUpdated(
    item: ImportRunItem,
    tx: Record<string, unknown>,
  ): Promise<RevertOutcome> {
    const outcome = await super.revertUpdated(item, tx);
    return outcome.status === 'reverted'
      ? {
          ...outcome,
          message:
            'Se restauraron los datos anteriores del proveedor. Si la importación cambió su dirección, revísala: la dirección no se restaura.',
        }
      : outcome;
  }

  protected override validateRowData(
    row: ImportStagingRow,
    scope: ImportValidateScope,
  ): ImportRowIssue[] {
    const issues = super.validateRowData(row, scope);
    const { address_line1: line, city } = row.data;
    if (
      (!isEmptyValue(line) || !isEmptyValue(city)) &&
      (isEmptyValue(line) || isEmptyValue(city))
    ) {
      issues.push({
        field: isEmptyValue(line) ? 'address_line1' : 'city',
        code: 'incomplete_address',
        message:
          'Si incluyes la dirección del proveedor, indica tanto la dirección como la ciudad.',
        severity: 'error',
      });
    }
    return issues;
  }
}
