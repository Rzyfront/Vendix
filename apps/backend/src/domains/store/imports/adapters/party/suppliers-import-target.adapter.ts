import { ForbiddenException } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { DOCUMENT_TYPE_CODES } from '@common/constants/document-types';
import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import type { BulkImportEntityHandler } from '../../../bulk-import/bulk-import.types';
import type { ImportValidateScope } from '../../contracts/import-target-handler.types';
import type {
  FieldSpec,
  ImportRowIssue,
  ImportStagingRow,
} from '../../contracts/imports-contract';
import { isEmptyValue } from './import-party-document';
import {
  type OrgWideDependent,
  PartyImportTargetAdapter,
  profileSynonyms,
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
 * Documents of the organization that make a supplier "already used" (§9.2).
 * Product links (`supplier_products`) are left out on purpose: they are not a
 * document, and a products import of the same run links them; undoing that run
 * archives the products first and must still be able to archive the supplier.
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
 * Suppliers visible to the store, like the legacy dry run: organization
 * suppliers (`store_id` null) plus the store's own. The scoped client already
 * limits `suppliers` to the organization.
 */
function visibleSuppliersWhere(): Record<string, unknown> {
  const storeId = Number(RequestContextService.getContext()?.store_id);
  if (!Number.isInteger(storeId) || storeId <= 0) {
    throw new ForbiddenException(
      'Access denied - store context required for suppliers import',
    );
  }
  return {
    state: { not: 'archived' },
    OR: [{ store_id: null }, { store_id: storeId }],
  };
}

/**
 * Suppliers target of the universal importer (T0.4, S4 · S7) over the legacy
 * `SuppliersBulkImportHandler` (writer untouched; it updates through
 * `SuppliersService.update` with the row's `existing_id`).
 *
 * - Movements: `create`, `update`, `upsert`.
 * - Match keys: supplier code and NIT/document (`tax_id`, without its DV when
 *   it is a NIT), among the non-archived suppliers the store sees.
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
      matchKeys: [['code'], ['tax_id']],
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
      matchColumns: { code: 'code', tax_id: 'tax_id' },
      get matchWhere() {
        return visibleSuppliersWhere();
      },
      archive: () => ({ state: 'archived' }),
      // Checked organization-wide by `orgWideDependents`.
      dependents: [],
      document: {
        type: 'document_type',
        number: 'tax_id',
        dv: 'verification_digit',
        personType: 'person_type',
      },
      defaultDocumentType: false,
      orgWideDependents: SUPPLIER_IMPORT_DEPENDENTS,
    });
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
