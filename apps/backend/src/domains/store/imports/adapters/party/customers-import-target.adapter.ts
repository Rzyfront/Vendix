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
  ImportRunItem,
  ImportStagingRow,
  RevertOutcome,
} from '../../contracts/imports-contract';
import {
  isEmptyValue,
  isJuridicaPersonType,
  type PartyDocumentFields,
} from './import-party-document';
import {
  type OrgWideDependent,
  PartyImportTargetAdapter,
  profileSynonyms,
  recomputeValidation,
} from './party-import-target.adapter';

const syn = profileSynonyms('customers');

const DOCUMENT: PartyDocumentFields = {
  type: 'document_type',
  number: 'document_number',
  dv: 'verification_digit',
  personType: 'person_type',
};

/** Destination schema; synonyms come from the legacy mapper (single source). */
export const CUSTOMER_IMPORT_FIELDS: readonly FieldSpec[] = [
  { key: 'first_name', label: 'Nombres', type: 'string', required: false, synonyms: syn('first_name'), max_length: 100 },
  { key: 'last_name', label: 'Apellidos', type: 'string', required: false, synonyms: syn('last_name'), max_length: 100 },
  { key: 'full_name', label: 'Nombre completo', type: 'string', required: false, synonyms: syn('full_name'), description: 'Se reparte en nombres y apellidos cuando no vienen por separado.' },
  { key: 'legal_name', label: 'Razón social', type: 'string', required: false, synonyms: syn('legal_name'), max_length: 255, description: 'Obligatoria para personas jurídicas (NIT).' },
  { key: 'person_type', label: 'Tipo de persona', type: 'string', required: false, synonyms: syn('person_type'), examples: ['NATURAL', 'JURIDICA'] },
  { key: 'document_type', label: 'Tipo de documento', type: 'enum', required: false, synonyms: syn('document_type'), enum_values: [...DOCUMENT_TYPE_CODES], description: 'Sin tipo: NIT para persona jurídica, CC en otro caso.' },
  { key: 'document_number', label: 'Número de documento', type: 'document', required: false, synonyms: syn('document_number'), max_length: 50, examples: ['1020304050', '900.123.456-7'] },
  { key: 'verification_digit', label: 'Dígito de verificación', type: 'string', required: false, synonyms: syn('verification_digit'), max_length: 1 },
  { key: 'email', label: 'Correo', type: 'email', required: false, synonyms: syn('email'), max_length: 255 },
  { key: 'phone', label: 'Teléfono', type: 'phone', required: false, synonyms: syn('phone'), max_length: 50 },
  { key: 'location_name', label: 'Nombre de la sede', type: 'string', required: false, synonyms: syn('location_name') },
  { key: 'address_line_1', label: 'Dirección', type: 'string', required: false, synonyms: syn('address_line_1') },
  { key: 'address_line_2', label: 'Complemento de dirección', type: 'string', required: false, synonyms: syn('address_line_2') },
  { key: 'city', label: 'Ciudad', type: 'string', required: false, synonyms: syn('city'), description: 'Obligatoria cuando la fila trae dirección.' },
  { key: 'state', label: 'Departamento', type: 'string', required: false, synonyms: syn('state') },
  { key: 'municipality_code', label: 'Código DANE del municipio', type: 'string', required: false, synonyms: syn('municipality_code') },
  { key: 'country', label: 'País', type: 'string', required: false, synonyms: syn('country') },
];

/**
 * Uses of a customer anywhere in the organization that block archiving it on
 * undo (§9.2): sales and documents, receivables, bookings and active
 * memberships, plus a link to another store of the organization.
 */
export const CUSTOMER_IMPORT_DEPENDENTS: readonly OrgWideDependent[] = [
  { table: 'orders', column: 'customer_id', label: 'ventas' },
  { table: 'sales_orders', column: 'customer_id', label: 'órdenes de venta' },
  { table: 'invoices', column: 'customer_id', label: 'facturas' },
  { table: 'quotations', column: 'customer_id', label: 'cotizaciones' },
  { table: 'accounts_receivable', column: 'customer_id', label: 'cuentas por cobrar' },
  { table: 'layaway_plans', column: 'customer_id', label: 'planes separé' },
  { table: 'bookings', column: 'customer_id', label: 'reservas' },
  { table: 'dispatch_notes', column: 'customer_id', label: 'remisiones' },
  {
    table: 'memberships',
    column: 'customer_id',
    label: 'membresías activas',
    where: Prisma.sql`deleted_at IS NULL AND status NOT IN ('cancelled', 'expired')`,
  },
  {
    table: 'store_users',
    column: 'user_id',
    label: 'otra tienda de la organización',
    where: () => Prisma.sql`store_id <> ${requestStoreId()}`,
  },
];

/** Store of the request; the undo runs inside `runIsolated` with it. */
function requestStoreId(): number {
  const storeId = Number(RequestContextService.getContext()?.store_id);
  if (!Number.isInteger(storeId) || storeId <= 0) {
    throw new ForbiddenException(
      'Access denied - store context required for customers import',
    );
  }
  return storeId;
}

/**
 * Tenant filter of `users`: `StorePrismaService.users` is the unscoped base
 * client (users are organization-wide), so every read and write of this
 * adapter is limited to the customers of the request's organization.
 */
function customerTenantWhere(): Record<string, unknown> {
  const organizationId = RequestContextService.getContext()?.organization_id;
  if (!organizationId) {
    throw new ForbiddenException(
      'Access denied - organization context required for customers import',
    );
  }
  return {
    organization_id: organizationId,
    user_roles: { some: { roles: { name: 'customer' } } },
  };
}

const DOCUMENT_TYPES: ReadonlySet<string> = new Set(DOCUMENT_TYPE_CODES);

/**
 * `users.document_type` is a Postgres enum: Prisma rejects the
 * case-insensitive `equals` the base adapter writes for string keys, so the
 * value is turned into an exact enum match (canonical rows are upper case).
 */
function rewriteEnumFilters(where: unknown): unknown {
  if (Array.isArray(where)) return where.map(rewriteEnumFilters);
  if (!where || typeof where !== 'object') return where;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(where as Record<string, unknown>)) {
    if (
      key === 'document_type' &&
      value &&
      typeof value === 'object' &&
      'equals' in (value as Record<string, unknown>)
    ) {
      const code = String((value as { equals: unknown }).equals)
        .trim()
        .toUpperCase();
      out[key] = DOCUMENT_TYPES.has(code) ? code : { in: [] };
    } else {
      out[key] = rewriteEnumFilters(value);
    }
  }
  return out;
}

type UsersDelegate = Record<
  string,
  (args?: { where?: Record<string, unknown> } & Record<string, unknown>) => unknown
>;

const SCOPED_USER_METHODS = new Set([
  'findMany',
  'findFirst',
  'count',
  'updateMany',
]);

function scopedUsers(users: UsersDelegate): UsersDelegate {
  return new Proxy(users, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof prop !== 'string' || !SCOPED_USER_METHODS.has(prop)) {
        // Unique-key methods (findUnique, update, delete…) cannot take the
        // tenant filter; the adapter never uses them.
        return typeof value === 'function' ? undefined : value;
      }
      return (args: { where?: Record<string, unknown> } = {}) =>
        (value as (a: unknown) => unknown).call(target, {
          ...args,
          where: {
            AND: [rewriteEnumFilters(args.where ?? {}), customerTenantWhere()],
          },
        });
    },
  });
}

/** Client whose `users` (also inside `$transaction`) is tenant-filtered. */
function withScopedUsers<T extends object>(client: T): T {
  return new Proxy(client, {
    get(target, prop) {
      if (prop === 'users') {
        return scopedUsers(
          Reflect.get(target, prop, target) as UsersDelegate,
        );
      }
      if (prop === '$transaction') {
        const transaction = Reflect.get(target, prop, target) as (
          fn: unknown,
          options?: unknown,
        ) => unknown;
        return (fn: unknown, options?: unknown) =>
          typeof fn === 'function'
            ? transaction.call(
                target,
                (tx: object) =>
                  (fn as (tx: object) => unknown)(withScopedUsers(tx)),
                options,
              )
            : transaction.call(target, fn, options);
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

const hasAddressAndDocument = (data: Record<string, unknown>): boolean =>
  !isEmptyValue(data.address_line_1) && !isEmptyValue(data.document_number);

/**
 * Customers target of the universal importer (T0.4, S4 · S7) over the legacy
 * `CustomersBulkImportHandler` (writer untouched).
 *
 * - Movements: `create` and `upsert`. The writer never changes the data of an
 *   existing customer: an existing customer (same document or email in the
 *   organization) only receives the row's address as a new location, which
 *   it reports as `updated`. `update` is not offered until a writer can
 *   update customers.
 * - Match keys: document (type + number; NIT without its DV) and email,
 *   organization-wide and excluding archived customers, like
 *   `CustomersService.create`.
 * - In-file duplicates: a repeated document or email on a row that brings an
 *   address and a document is another location of the same customer (the
 *   writer's continuation rows), so it is not an error.
 * - Undo: a created customer is archived (`state = archived`) unless the
 *   organization already used it; an `updated` row only added a location and
 *   there is no customer data to restore.
 */
export class CustomersImportTargetAdapter extends PartyImportTargetAdapter {
  constructor(inner: BulkImportEntityHandler, prisma: StorePrismaService) {
    super(inner, withScopedUsers(prisma), {
      key: 'customers',
      movements: ['create', 'upsert'],
      fields: CUSTOMER_IMPORT_FIELDS,
      relations: [],
      dependsOn: [],
      matchKeys: [['document_type', 'document_number'], ['email']],
      model: 'users',
      columns: [
        'first_name',
        'last_name',
        'legal_name',
        'person_type',
        'document_type',
        'document_number',
        'verification_digit',
        'email',
        'phone',
      ],
      matchColumns: {
        document_type: 'document_type',
        document_number: 'document_number',
        email: 'email',
      },
      matchWhere: { state: { not: 'archived' } },
      archive: () => ({ state: 'archived' }),
      // Checked organization-wide by `orgWideDependents`.
      dependents: [],
      document: DOCUMENT,
      defaultDocumentType: true,
      orgWideDependents: CUSTOMER_IMPORT_DEPENDENTS,
    });
  }

  override async validateRows(
    rows: ImportStagingRow[],
    scope: ImportValidateScope,
  ): Promise<ImportRowValidation[]> {
    const validations = await super.validateRows(rows, scope);
    const flagged = validations.filter((v) =>
      v.issues.some((issue) => issue.code === 'duplicate_in_file'),
    );
    if (flagged.length === 0) return validations;

    const dataById = await this.rowData(
      rows,
      flagged.map((v) => v.row_id),
    );
    return validations.map((validation) => {
      const data = dataById.get(validation.row_id);
      if (!data || !hasAddressAndDocument(data)) return validation;
      const issues = validation.issues.filter(
        (issue) => issue.code !== 'duplicate_in_file',
      );
      return issues.length === validation.issues.length
        ? validation
        : recomputeValidation(validation, issues, scope.movement);
    });
  }

  protected override validateRowData(
    row: ImportStagingRow,
    scope: ImportValidateScope,
  ): ImportRowIssue[] {
    const issues = super.validateRowData(row, scope);
    const data = row.data;
    if (
      isEmptyValue(data.first_name) &&
      isEmptyValue(data.full_name) &&
      isEmptyValue(data.legal_name) &&
      isEmptyValue(data.document_number)
    ) {
      issues.push({
        field: 'first_name',
        code: 'name_or_document_required',
        message: 'Se requiere al menos el nombre o el número de documento.',
        severity: 'error',
      });
    }
    const juridica =
      isJuridicaPersonType(data.person_type) ||
      (isEmptyValue(data.person_type) &&
        String(data.document_type ?? '').trim().toUpperCase() === 'NIT');
    if (juridica && isEmptyValue(data.legal_name)) {
      issues.push({
        field: 'legal_name',
        code: 'missing_legal_name',
        message: 'La razón social es obligatoria para personas jurídicas.',
        severity: 'error',
      });
    }
    if (!isEmptyValue(data.address_line_1) && isEmptyValue(data.city)) {
      issues.push({
        field: 'city',
        code: 'missing_city',
        message: 'La ciudad es obligatoria cuando la fila trae una dirección.',
        severity: 'error',
      });
    }
    return issues;
  }

  /** The writer only added a location to an existing customer. */
  protected override async revertUpdated(
    _item: ImportRunItem,
    _tx: Record<string, unknown>,
  ): Promise<RevertOutcome> {
    return {
      status: 'skipped',
      message:
        'La importación solo agregó una dirección a este cliente existente; sus datos no cambiaron.',
    };
  }

  /** Data of the validated rows: the subset in memory, siblings from staging. */
  private async rowData(
    subset: ImportStagingRow[],
    ids: number[],
  ): Promise<Map<number, Record<string, unknown>>> {
    const result = new Map<number, Record<string, unknown>>();
    for (const row of subset) result.set(row.id, row.data);
    const missing = ids.filter((id) => !result.has(id));
    if (missing.length === 0) return result;
    const staging = (
      this.prisma as unknown as {
        import_staging_rows: {
          findMany(args: unknown): Promise<{ id: bigint | number; data: unknown }[]>;
        };
      }
    ).import_staging_rows;
    const found = await staging.findMany({
      where: { id: { in: missing.map((id) => BigInt(id)) } },
      select: { id: true, data: true },
    });
    for (const row of found) {
      result.set(Number(row.id), (row.data ?? {}) as Record<string, unknown>);
    }
    return result;
  }
}
