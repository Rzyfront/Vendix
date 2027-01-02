import { ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { DOCUMENT_TYPE_CODES } from '@common/constants/document-types';
import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import type { BulkImportEntityHandler } from '../../../bulk-import/bulk-import.types';
import {
  importScopedQueryRaw,
  importScopedSql,
  tenantSql,
} from '../../common/import-tenant-sql';
import type {
  ApplyCtx,
  ImportValidateScope,
  RevertCtx,
} from '../../contracts/import-target-handler.types';
import type {
  FieldSpec,
  ImportRowIssue,
  ImportRowValidation,
  ImportRunEffect,
  ImportRunItem as ImportRunItemV2,
  ImportStagingRow,
  LaterActivity,
  RevertOutcome,
} from '../../contracts/imports-contract';
import {
  changeOf,
  coarseNameKey,
  decideRow,
  documentForms,
  nameKey,
  phoneKey,
  sameDocument,
  textKey,
  type ExistingCandidate,
  type ExistingKey,
  type TypedDocument,
} from '../../match/import-existing.core';
import {
  candidatesOf,
  customerLabel,
  customerNames,
  loadReadScope,
  partiesWithDocument,
  idsByText,
  MANY_VALUES,
  readExistingCustomers,
  requestReadScope,
  type ExistingRawClient,
  type ExistingReadScope,
} from '../../match/import-existing.reader';
import { IMPORT_MATCHED_OTHER_STORE } from '../../match/import-existing.types';
import type {
  ImportExistingDetail,
  ImportExistingHooks,
  ImportExistingVerdicts,
  ImportHomonym,
  ImportMatchRow,
  ImportTogetherScope,
} from '../../match/import-existing.types';
import { givesBack, type ImportReturnedKey } from '../../match/import-taken-keys';
import { fileRowOf, fileRowsWith, sameDocumentRows, type ImportFileRepeatHooks, type ImportFileRow, type ImportFileScope } from '../../match/import-file-repeats';
import type {
  CreatedDependentsSpec,
  PosteriorActivityProbe,
} from '../../revert/posterior-activity.probe';
import { COLLATERAL_EFFECT_KIND } from '../import-adapter.helpers';
import { CONSENT_TABLE, withdrawConsents } from './customers-existing.writer';
import {
  documentTypeCode,
  canonicalPartyDocument,
  isEmptyValue,
  deducedPerson,
  isJuridicaPersonType,
  partyPersonType,
  type PartyDocumentFields,
} from './import-party-document';
import { ODD_NAME_CODE, oddNameWarning } from '../../../bulk-import/services/surnames-first';
import { ADDRESS_TABLE, CUSTOMER_ADDRESS, capitalized, hasIncompleteAddress, incompleteAddressIssue, listed, unknownCountryIssue, withdrawAddresses, withoutIncompleteAddress } from './party-existing-address';
import {
  PARTY_WILL_REACTIVATE_CODE,
  PartyImportTargetAdapter,
  type PartyReactivation,
  profileSynonyms,
  recomputeValidation,
  v2Outcome,
} from './party-import-target.adapter';
import { changedAddresses, customerAddressOf, withAddedAddress } from './party-written-address';

const syn = profileSynonyms('customers');

/** Columns of a customer an item keeps, and its undo compares. */
export const CUSTOMER_TRACKED_COLUMNS = [
  'first_name',
  'last_name',
  'legal_name',
  'person_type',
  'document_type',
  'document_number',
  'verification_digit',
  'email',
  'phone',
  'state',
] as const;

export const CUSTOMER_DOCUMENT: PartyDocumentFields = {
  type: 'document_type',
  number: 'document_number',
  dv: 'verification_digit',
  personType: 'person_type',
  legalName: 'legal_name',
};

/** Destination schema; synonyms come from the legacy mapper (single source). */
export const CUSTOMER_IMPORT_FIELDS: readonly FieldSpec[] = [
  { key: 'first_name', label: 'Nombres', type: 'string', required: false, synonyms: syn('first_name'), max_length: 100 },
  { key: 'last_name', label: 'Apellidos', type: 'string', required: false, synonyms: syn('last_name'), max_length: 100 },
  { key: 'full_name', label: 'Nombre completo', type: 'string', required: false, synonyms: syn('full_name'), description: 'Se reparte en nombres y apellidos cuando no vienen por separado.' },
  { key: 'legal_name', label: 'Razón social', type: 'string', required: false, synonyms: syn('legal_name'), max_length: 255, description: 'Obligatoria para personas jurídicas (NIT).' },
  { key: 'person_type', label: 'Tipo de persona', type: 'string', required: false, synonyms: syn('person_type'), examples: ['NATURAL', 'JURIDICA'] },
  { key: 'document_type', label: 'Tipo de documento', type: 'enum', required: false, synonyms: syn('document_type'), enum_values: [...DOCUMENT_TYPE_CODES], description: 'Sin tipo: NIT para persona jurídica o si el número es de un NIT, CC en otro caso.' },
  { key: 'document_number', label: 'Número de documento', type: 'document', required: false, synonyms: syn('document_number'), max_length: 50, examples: ['1020304050', '900.123.456-7'] },
  { key: 'verification_digit', label: 'Dígito de verificación', type: 'string', required: false, synonyms: syn('verification_digit'), max_length: 1 },
  { key: 'email', label: 'Correo', type: 'email', required: false, synonyms: syn('email'), max_length: 255 },
  { key: 'phone', label: 'Teléfono', type: 'phone', required: false, synonyms: syn('phone'), max_length: 50 },
  { key: 'location_name', label: 'Nombre de la sede', type: 'string', required: false, synonyms: syn('location_name') },
  { key: 'address_line_1', label: 'Dirección', type: 'string', required: false, synonyms: syn('address_line_1') },
  { key: 'address_line_2', label: 'Complemento de dirección', type: 'string', required: false, synonyms: syn('address_line_2') },
  { key: 'city', label: 'Ciudad', type: 'string', required: false, synonyms: syn('city'), description: 'Sin ella, la dirección de la fila no se guarda.' },
  // `state` here is the address «Departamento», not `users.state`: the
  // tracked `state` column is only written by `applyReactivations`, and
  // `snapshotBefore` reads nothing so the two never mix (see below).
  { key: 'state', label: 'Departamento', type: 'string', required: false, synonyms: syn('state') },
  { key: 'municipality_code', label: 'Código DANE del municipio', type: 'string', required: false, synonyms: syn('municipality_code') },
  { key: 'country', label: 'País', type: 'string', required: false, synonyms: syn('country') },
  // QUI-1217: permissions captured with the customer (empty = no data).
  { key: 'contact_consent', label: 'Permiso para comunicarnos', type: 'boolean', required: false, synonyms: syn('contact_consent'), examples: ['Sí', 'No'], description: 'El cliente acepta recibir novedades y promociones por WhatsApp, SMS y correo.' },
  { key: 'smart_ads_consent', label: 'Publicidad inteligente', type: 'boolean', required: false, synonyms: syn('smart_ads_consent'), examples: ['Sí', 'No'], description: 'El cliente acepta que sistemas inteligentes personalicen la publicidad que recibe.' },
];

/** Credit `wt` an opening balance (`wi`) wrote in wallet `d` (u6-09). */
const OPENING_CREDIT = `wi."store_id" = d."store_id" AND wi."entity" = 'wallets_opening' AND wi."entity_id" = wt."id"
  AND wt."type"::text = 'credit' AND wt."reference_type" = 'import_opening'`;
/** Its import created the customer too, and nobody has decided it yet: the undo takes it out first (§9.5). */
const CREDIT_STILL_TO_FALL = `wi."revert_status" = 'pending' AND EXISTS (SELECT 1 FROM "import_run_items" ci
  WHERE ci."run_id" = wi."run_id" AND ci."store_id" = wi."store_id" AND ci."entity" = 'customers' AND ci."action" = 'created' AND ci."entity_id" = d."customer_id")`;

/**
 * Dependents of a created customer for the v2 probe (§9.3, u3-01): sales
 * and documents, receivables, bookings, CRM records, active memberships…, with
 * the tenant column of each table (a use in another store of the organization
 * blocks). Every foreign key `customer… → users` of the schema is here or in
 * `CUSTOMER_PROBE_EXCLUSIONS` (drift spec over `pg_constraint`). Rows of live items of
 * the same run never block: its memberships (members' customers, created by
 * the memberships writer) and its opening receivables are undone first in
 * reverse order (§5.4, §9.5). The link to another store is checked apart
 * (`extraLaterActivity`): it needs the run's store.
 */
export const CUSTOMER_PROBE_DEPENDENTS: CreatedDependentsSpec = {
  entity_table: { table: 'users', tenant: 'organization_id' },
  dependents: [
    { table: 'orders', column: 'customer_id', tenant: 'store_id' },
    { table: 'sales_orders', column: 'customer_id', tenant: 'organization_id' },
    { table: 'invoices', column: 'customer_id', tenant: 'organization_id' },
    { table: 'quotations', column: 'customer_id', tenant: 'store_id' },
    {
      table: 'accounts_receivable',
      column: 'customer_id',
      tenant: 'organization_id',
      own_items: { entity: 'receivables_opening', column: 'id' },
    },
    { table: 'layaway_plans', column: 'customer_id', tenant: 'store_id', own_items: { entity: 'layaway_opening', column: 'id' } },
    { table: 'bookings', column: 'customer_id', tenant: 'store_id' },
    { table: 'dispatch_notes', column: 'customer_id', tenant: 'store_id' },
    { table: 'payments', column: 'customer_id', tenant: 'none' },
    { table: 'refunds', column: 'customer_id', tenant: 'none' },
    { table: 'service_deposits', column: 'customer_id', tenant: 'store_id' },
    { table: 'contracts', column: 'customer_id', tenant: 'organization_id' },
    { table: 'coupon_uses', column: 'customer_id', tenant: 'none' },
    { table: 'booking_series', column: 'customer_id', tenant: 'store_id' },
    { table: 'lodging_reservations', column: 'customer_id', tenant: 'store_id' },
    { table: 'lodging_guests', column: 'customer_id', tenant: 'store_id' },
    { table: 'lodging_allotments', column: 'customer_id', tenant: 'store_id' },
    { table: 'data_collection_submissions', column: 'customer_id', tenant: 'store_id' },
    { table: 'platform_crm_links', column: 'customer_id', tenant: 'store_id' },
    { table: 'service_reminder_logs', column: 'customer_id', tenant: 'store_id' },
    { table: 'order_financial_accounts', column: 'customer_id', tenant: 'store_id' },
    { table: 'membership_access_logs', column: 'customer_id', tenant: 'store_id' },
    // An empty wallet is created on first view (`getOrCreateWallet`): only a
    // balance or a movement is a use. Not the opening balance the import that
    // created the customer gave them, still to be undone or undone already
    // (u6-09): it goes first. One that stays counts.
    {
      table: 'wallets',
      column: 'customer_id',
      tenant: 'organization_id',
      where: `(d."held_balance" <> 0
        OR d."balance" <> COALESCE((SELECT SUM(wt."amount") FROM "wallet_transactions" wt JOIN "import_run_items" wi ON ${OPENING_CREDIT}
          WHERE wt."wallet_id" = d."id" AND ${CREDIT_STILL_TO_FALL}), 0)
        OR EXISTS (SELECT 1 FROM "wallet_transactions" wt WHERE wt."wallet_id" = d."id" AND NOT EXISTS (
          SELECT 1 FROM "wallet_transactions" wc JOIN "import_run_items" wi ON ${OPENING_CREDIT.replace(/wt\./g, 'wc.')}
          WHERE wc."wallet_id" = d."id" AND wt."reference_type" = 'import_opening'
            AND ((wt."id" = wc."id" AND (wi."revert_status" = 'reverted' OR ${CREDIT_STILL_TO_FALL}))
              OR (wt."type"::text = 'debit' AND wt."reference_id" = wc."id" AND wi."revert_status" = 'reverted')))))`,
    },
    { table: 'withholding_calculations', column: 'customer_id', tenant: 'organization_id' },
    { table: 'loyalty_accounts', column: 'customer_id', tenant: 'organization_id' },
    // The segments this same import put the customer in are undone before the
    // customer (the item of a membership is the customer itself); one a person
    // added by hand is a use, also of a customer the import put in another.
    {
      table: 'crm_segment_members',
      column: 'customer_id',
      ref_column: 'segment_id',
      tenant: 'store_id',
      own_items: { entity: 'crm_segment_members', column: 'customer_id' },
    },
    {
      table: 'crm_segment_members',
      column: 'customer_id',
      ref_column: 'segment_id',
      tenant: 'store_id',
      where: `NOT EXISTS (SELECT 1 FROM "import_run_items" si JOIN "import_run_effects" sf ON sf."item_id" = si."id"
        WHERE si."store_id" = d."store_id" AND si."entity" = 'crm_segment_members' AND si."entity_id" = d."customer_id"
          AND sf."ref_table" = 'crm_segments' AND sf."ref_id" = d."segment_id")`,
    },
    {
      table: 'crm_customer_tags',
      column: 'customer_id',
      ref_column: 'tag_id',
      tenant: 'store_id',
    },
    { table: 'crm_notes', column: 'customer_id', tenant: 'store_id' },
    { table: 'crm_tasks', column: 'customer_id', tenant: 'store_id' },
    { table: 'crm_opportunities', column: 'customer_id', tenant: 'store_id' },
    { table: 'crm_conversations', column: 'customer_id', tenant: 'store_id' },
    { table: 'customer_consultation_notes', column: 'customer_id', tenant: 'store_id' },
    {
      table: 'membership_access_credentials',
      column: 'customer_id',
      tenant: 'store_id',
      where: `d."deleted_at" IS NULL`,
    },
    {
      table: 'memberships',
      column: 'customer_id',
      tenant: 'store_id',
      own_items: { entity: 'memberships', column: 'id' },
      where: `d."deleted_at" IS NULL AND d."status"::text NOT IN ('cancelled', 'expired')`,
    },
  ],
};

/**
 * Foreign keys `customer… → users` that are not a use of their own, with the
 * reason. A new one breaks the drift spec until it is classified.
 */
export const CUSTOMER_PROBE_EXCLUSIONS: Readonly<Record<string, string>> = {
  booking_metadata_snapshots: 'detail of a booking, already a dependent',
  booking_reschedule_requests: 'detail of a booking, already a dependent',
  order_promotions: 'detail of an order, already a dependent',
  order_reviews: 'detail of an order, already a dependent',
  crm_consent_events: 'written by the load itself (contact permissions)',
  crm_segment_member_events: 'history of `crm_segment_members`, already a dependent',
  membership_profiles: 'written by the members load; undone with its membership',
};

/** Dependents without `store_id` that reach the store through their order. */
const STORE_THROUGH_ORDER: ReadonlySet<string> = new Set([
  'payments',
  'refunds',
  'coupon_uses',
]);

/** Dependents with no store at all: they cannot prove activity in ONE store. */
const WITHOUT_STORE: ReadonlySet<string> = new Set(['sales_orders']);

/**
 * Activity of a customer in store `storeId` only: what keeps the link the run
 * created (`linked` item). Its uses in the store it came from do not count.
 */
export function customerLinkDependents(storeId: number): CreatedDependentsSpec {
  if (!Number.isSafeInteger(storeId) || storeId <= 0) {
    throw new Error('customerLinkDependents: a store id is required');
  }
  return {
    entity_table: CUSTOMER_PROBE_DEPENDENTS.entity_table,
    dependents: CUSTOMER_PROBE_DEPENDENTS.dependents
      .filter((dependent) => !WITHOUT_STORE.has(dependent.table))
      .map((dependent) => {
        const inStore = STORE_THROUGH_ORDER.has(dependent.table)
          ? `EXISTS (SELECT 1 FROM "orders" o WHERE o."id" = d."order_id" AND o."store_id" = ${storeId})`
          : dependent.table === 'loyalty_accounts'
            ? // The card is shared by the stores of its program.
              `(d."enrolled_store_id" = ${storeId} OR EXISTS (SELECT 1 FROM "loyalty_ledger" l WHERE l."account_id" = d."id" AND l."store_id" = ${storeId}))`
            : `d."store_id" = ${storeId}`;
        return {
          ...dependent,
          where: dependent.where ? `${inStore} AND (${dependent.where})` : inStore,
        };
      }),
  };
}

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
 * Organization filter of `users`: `StorePrismaService.users` is the unscoped
 * base client (users are organization-wide), so every read and write of this
 * adapter is limited to the request's organization.
 */
function organizationWhere(): Record<string, unknown> {
  const organizationId = RequestContextService.getContext()?.organization_id;
  if (!organizationId) {
    throw new ForbiddenException(
      'Access denied - organization context required for customers import',
    );
  }
  return { organization_id: organizationId };
}

const CUSTOMER_ROLE_WHERE = {
  user_roles: { some: { roles: { name: 'customer' } } },
};

/** Customers of the request's organization: what undo may archive or restore. */
function customerTenantWhere(): Record<string, unknown> {
  return { ...organizationWhere(), ...CUSTOMER_ROLE_WHERE };
}

/** Inactive `users.state` values a reactivation starts from. */
const CUSTOMER_INACTIVE_STATES: readonly string[] = ['inactive', 'archived'];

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
            AND: [rewriteEnumFilters(args.where ?? {}), organizationWhere()],
          },
        });
    },
  });
}

/** Client whose `users` (also inside `$transaction`) is organization-filtered. */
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

const normalizedEmail = (value: unknown): string | null =>
  isEmptyValue(value) ? null : String(value).trim().toLowerCase();

/** Document of a row; the type only when the file says it. */
export function rowDocument(data: Record<string, unknown>): TypedDocument {
  const doc = canonicalPartyDocument(data, CUSTOMER_DOCUMENT, 'by_person_type');
  const written = !isEmptyValue(data.document_type) || isJuridicaPersonType(data.person_type);
  if (written && doc.type === 'NIT') return { number: doc.number, type: doc.type };
  // As written: its hyphen may set off a verification digit.
  return { number: doc.number && String(data.document_number), type: written ? doc.type : null };
}

/**
 * Person the writer saves: the type the file says, or a legal one for a NIT
 * without it. Its preview and its load read it from here, so both agree.
 */
function customerPersonType(data: Record<string, unknown>): 'JURIDICA' | 'NATURAL' | null {
  const nit = documentTypeCode(data.document_type) === 'NIT';
  return partyPersonType(data.person_type) ?? (nit ? 'JURIDICA' : null);
}

/** The name of a row that brings a single one: «Nombre completo», or «Nombre» without last names. */
function onlyName(data: Record<string, unknown>): string | null {
  if (!isEmptyValue(data.full_name)) return String(data.full_name).trim();
  return isEmptyValue(data.first_name) || !isEmptyValue(data.last_name) ? null : String(data.first_name).trim();
}

/**
 * Row in the words of the writer: `JURIDICA`/`NATURAL`, and the legal name of
 * a company whose file has a single name column («Nombre o razón social» of
 * Alegra, «Nombre tercero» of Siigo). The staging row is never mutated.
 */
export function withCustomerPerson<R extends { data: Record<string, unknown> }>(row: R): R {
  const data = { ...row.data, ...deducedPerson(row.data, CUSTOMER_DOCUMENT) };
  const person_type = customerPersonType(data);
  if (person_type === null) return row;
  const name = person_type === 'JURIDICA' && isEmptyValue(data.legal_name) ? onlyName(data) : null;
  return { ...row, data: { ...data, person_type, ...(name ? { legal_name: name } : {}) } };
}

/** A person keeps no legal name: when it is not the name of the row either, whoever imports knows it is left out. */
function unusedLegalName(raw: Record<string, unknown>): ImportRowIssue[] {
  const { data } = withCustomerPerson({ data: raw });
  const legal = isEmptyValue(data.legal_name) ? '' : String(data.legal_name).trim();
  const name = isEmptyValue(data.first_name) ? String(data.full_name ?? '').trim() : [data.first_name, data.last_name].filter((part) => !isEmptyValue(part)).join(' ').trim();
  if (!legal || !name || data.person_type === 'JURIDICA' || nameKey(legal) === nameKey(name)) return [];
  return [{ field: 'legal_name', code: 'legal_name_not_used', message: `Es una persona: se guardará como «${name}» y la razón social «${legal}» no se guarda. Si su nombre es ese, corrígelo; si es una empresa, pon el tipo de persona Jurídica.`, severity: 'warning' }];
}

/** Street and city, what tells an address from another; `null` when the row does not bring both. */
export function addressPlace(data: Record<string, unknown>): string | null {
  return isEmptyValue(data.address_line_1) || isEmptyValue(data.city) ? null : `${nameKey(data.address_line_1)}\n${nameKey(data.city)}`;
}

/** Both rows bring a whole address, and not the same one: the writer adds the second to the customer. */
export function bringsAnotherAddress(row: Record<string, unknown>, other: Record<string, unknown>): boolean {
  const [one, two] = [addressPlace(row), addressPlace(other)];
  return one !== null && two !== null && one !== two;
}

/** Type and number customers are matched by; `null` without a number. */
export function customerDocumentKey(data: Record<string, unknown>): string | null {
  const { type, number } = canonicalPartyDocument(data, CUSTOMER_DOCUMENT, 'by_person_type');
  return number ? `${type ?? ''}:${number.toUpperCase()}` : null;
}

/** What `second` says of the customer and is not used, because `first` creates it with other data. */
function unusedData(first: Record<string, unknown>, second: Record<string, unknown>): string[] {
  const [names, theirs] = [customerNames(second), customerNames(first)];
  const [email, phone] = [normalizedEmail(second.email), phoneKey(second.phone)];
  return [
    ...(names.length > 0 && !names.some((name) => theirs.includes(name)) ? ['el nombre'] : []),
    ...(email !== null && email !== normalizedEmail(first.email) ? ['el correo'] : []),
    ...(phone !== null && phone !== phoneKey(first.phone) ? ['el teléfono'] : []),
  ];
}

interface EmailOwner {
  id: number;
  email: string | null;
  document_type: string | null;
  document_number: string | null;
  /** Only the `customer` role; empty for staff. */
  user_roles: { id: number }[];
}

/**
 * Customers target of the universal importer (T0.4, S4 · S7) over the legacy
 * `CustomersBulkImportHandler` (writer untouched). The preview follows what
 * `CustomersBulkService.uploadCustomers` does with each row:
 *
 * - Movements: `create` and `upsert`. The writer never changes the data of an
 *   existing customer: a row whose document matches a customer of the
 *   store only adds its address as a new location (reported as
 *   `updated`); without an address the writer rejects it. `update` is not
 *   offered until a writer can update customers.
 * - Existing customer: document (type + number; NIT without its DV) among the
 *   non-archived customers of the store (`findByDocumentInOrganization`).
 * - Email: a new customer whose email already belongs to a non-archived user
 *   of the organization, of any role, is rejected (`CustomersService.create`),
 *   unless it is the same person (same document) coming from another store and
 *   the row has an address: the writer adds that customer to this store.
 * - In-file duplicates: a repeated document or email is an error, like the
 *   writer's dry run.
 * - Undo: a created customer is archived (`state = archived`) unless the
 *   organization already used it. A row of a customer the store had
 *   («Actualizar», «Reemplazar») gets its values back while nobody changed
 *   them after the import. The rows of «Crear y actualizar» only add an address
 *   and permissions. In both, the address the import added is taken away
 *   while nothing uses it, and the permissions go back. Somebody edited that
 *   address: the customer is not undone (`changed_after_import`).
 */
export class CustomersImportTargetAdapter extends PartyImportTargetAdapter implements ImportExistingHooks, ImportFileRepeatHooks {
  readonly derivedFields: readonly string[] = [];
  readonly fileRepeatCodes = ['document_repeated_in_file'] as const;
  readonly repeatsAcrossFiles = true;

  constructor(inner: BulkImportEntityHandler, prisma: StorePrismaService) {
    super(inner, withScopedUsers(prisma), {
      key: 'customers',
      movements: ['create', 'upsert'],
      fields: CUSTOMER_IMPORT_FIELDS,
      relations: [],
      dependsOn: [],
      matchKeys: [['document_type', 'document_number'], ['email']],
      model: 'users',
      columns: [...CUSTOMER_TRACKED_COLUMNS],
      // Only the document resolves an existing customer; the email is checked
      // apart against every user of the organization (see `validateRows`).
      matchTenant: 'organization_id',
      matchColumns: {
        document_type: 'document_type',
        document_number: 'document_number',
      },
      matchWhere: {
        state: { not: 'archived' },
        ...CUSTOMER_ROLE_WHERE,
        // Read per query (the adapter is a singleton): the request's store.
        get store_users() {
          return { some: { store_id: requestStoreId() } };
        },
      },
      archive: () => ({ state: 'archived' }),
      // Checked organization-wide by `probe`.
      dependents: [],
      document: CUSTOMER_DOCUMENT,
      untypedDocument: 'by_person_type',
      tenantWhere: customerTenantWhere,
      probe: CUSTOMER_PROBE_DEPENDENTS,
      reactivation: {
        inactiveStates: CUSTOMER_INACTIVE_STATES,
        archivedState: 'archived',
        activeState: 'active',
      },
    });
  }

  override async validateRows(
    rows: ImportStagingRow[],
    scope: ImportValidateScope,
  ): Promise<ImportRowValidation[]> {
    const validations = await this.withOtherAddresses(await super.validateRows(rows, scope), rows, scope);
    const active = validations.filter((v) => v.action !== 'skip');
    if (active.length === 0) return validations;

    const dataById = await this.rowData(
      rows,
      active.map((v) => v.row_id),
    );
    const takenEmails = await this.emailsInUse(
      active
        .filter((v) => (v.existing_id ?? null) === null)
        .map((v) => normalizedEmail(dataById.get(v.row_id)?.email))
        .filter((email): email is string => email !== null),
    );

    const checked = validations.map((validation) => {
      const written = dataById.get(validation.row_id);
      if (validation.action === 'skip' || !written) return validation;
      // As the writer gets it: half an address is none.
      const { data } = withoutIncompleteAddress({ data: written }, CUSTOMER_ADDRESS);
      const samePerson = this.samePersonElsewhere(validation, data, takenEmails);
      if (samePerson !== null && scope.movement !== 'create') {
        return recomputeValidation(
          { ...validation, existing_id: samePerson },
          validation.issues,
          scope.movement,
        );
      }
      const extra = [...this.writerConflicts(validation, data, takenEmails), ...unusedLegalName(data)];
      return extra.length === 0
        ? validation
        : recomputeValidation(
            validation,
            [...validation.issues, ...extra],
            scope.movement,
          );
    });
    // A reactivated customer is updated by `applyReactivations`, not by the
    // writer: the writer's «solo puede agregarle una dirección» does not apply.
    const back = await this.withReactivation(
      checked,
      scope,
      await this.archivedByDocument(checked, dataById),
      ['customer_exists', 'exists_in_store'],
    );
    return this.withStoreLink(back);
  }

  /** A customer that comes back from another store joins this one too: whoever imports knows it. */
  private async withStoreLink(validations: ImportRowValidation[]): Promise<ImportRowValidation[]> {
    const returns = (v: ImportRowValidation) => v.existing_id && v.issues.some((issue) => issue.code === PARTY_WILL_REACTIVATE_CODE);
    const ids = validations.flatMap((v) => (returns(v) ? [v.existing_id as number] : []));
    if (ids.length === 0) return validations;
    const away = await this.notInStore(ids, requestStoreId(), this.rawClient());
    return validations.map((v) =>
      returns(v) && away.has(v.existing_id as number)
        ? { ...v, issues: [...v.issues, { code: 'reactivates_from_other_store', message: 'Estaba archivado en otra tienda de tu organización: se agrega también a esta, y volverá a verse activo en la otra.', severity: 'warning' as const }] }
        : v,
    );
  }

  /** Customers among `ids` without a link to the store. */
  private async notInStore(ids: readonly number[], store_id: number, db: unknown): Promise<Set<number>> {
    const here = await importScopedQueryRaw<{ user_id: number }[]>(
      db as ExistingRawClient,
      importScopedSql`SELECT su."user_id" FROM "store_users" su WHERE ${tenantSql({ store_id }, 'su')} AND su."user_id" = ANY(${[...new Set(ids)]}::int[])`,
    );
    const linked = new Set(here.map((row) => Number(row.user_id)));
    return new Set(ids.filter((id) => !linked.has(id)));
  }

  /** One that was archived in another store also gets its link with this one: without it the store would not see it. */
  override async applyReactivations(ids: number[], ctx: ApplyCtx): Promise<Record<number, PartyReactivation>> {
    const written = await super.applyReactivations(ids, ctx);
    const back = Object.keys(written).map(Number);
    if (back.length === 0) return written;
    const { store_id } = ctx.snapshot;
    const away = await this.notInStore(back, store_id, ctx.tx);
    if (away.size === 0) return written;
    await ctx.tx.store_users.createMany({ data: [...away].map((user_id) => ({ store_id, user_id })), skipDuplicates: true });
    return Object.fromEntries(back.map((id) => [id, away.has(id) ? { ...written[id], linked: true as const } : written[id]]));
  }

  /**
   * Rows of one sheet that repeat a customer to bring each one another address
   * are no mistake: the writer creates the customer once and adds the rest.
   * Any other repeated document or email stays an error.
   */
  private async withOtherAddresses(
    validations: ImportRowValidation[],
    rows: ImportStagingRow[],
    scope: ImportValidateScope,
  ): Promise<ImportRowValidation[]> {
    const repeated = validations.filter((v) => v.issues.some((i) => i.code === 'duplicate_in_file'));
    if (repeated.length === 0 || scope.run_id === undefined) return validations;
    const dataById = await this.rowData(rows, repeated.map((v) => v.row_id));
    const numberOf = (data: Record<string, unknown>) => canonicalPartyDocument(data, CUSTOMER_DOCUMENT, 'by_person_type').number;
    const asked = [...dataById.values()].filter((data) => numberOf(data) && !isEmptyValue(data.address_line_1) && !isEmptyValue(data.city));
    if (asked.length === 0) return validations;
    const digits = (value: unknown) => String(value).toUpperCase().replace(/[^0-9A-Z]/g, '');
    const file = await fileRowsWith(
      this.rawClient(),
      { run_id: scope.run_id, store_id: requestStoreId(), table_ids: [scope.table_id] },
      null,
      {
        // The number may be written with dots and its verification digit.
        only: Prisma.sql`AND (regexp_replace(upper(coalesce(r."data" ->> 'document_number', '')), '[^0-9A-Z]', '', 'g') LIKE ANY(${[...new Set(asked.map((data) => `${digits(numberOf(data))}%`))]}::text[])
          OR lower(btrim(coalesce(r."data" ->> 'email', ''))) = ANY(${[...new Set(asked.flatMap((data) => normalizedEmail(data.email) ?? []))]}::text[]))`,
      },
    );
    // Indexed once: hundreds of rows may share a document («222222222222»).
    const places = new Map<string, Map<string | null, number[]>>();
    const owners = new Map<string, Set<string | null>>();
    for (const { id, data } of file) {
      const [document, email, place] = [customerDocumentKey(data), normalizedEmail(data.email), addressPlace(data)];
      if (email !== null) owners.set(email, (owners.get(email) ?? new Set()).add(document));
      if (document === null) continue;
      const own = places.get(document) ?? new Map<string | null, number[]>();
      places.set(document, own.set(place, own.get(place) ?? []));
      own.get(place)?.push(id);
    }
    return validations.map((validation) => {
      const data = dataById.get(validation.row_id);
      if (!data || !repeated.includes(validation)) return validation;
      const [document, email, place] = [customerDocumentKey(data), normalizedEmail(data.email), addressPlace(data)];
      const twins = document === null ? undefined : places.get(document);
      const another = (ids: readonly number[] = []) => ids.some((id) => id !== validation.row_id);
      const adds =
        !!twins &&
        place !== null &&
        [...twins.keys()].some((other) => other !== place) &&
        !another(twins.get(place)) &&
        !twins.has(null) &&
        (email === null || [...(owners.get(email) ?? [])].every((owner) => owner === document));
      return adds ? recomputeValidation(validation, validation.issues.filter((i) => i.code !== 'duplicate_in_file'), scope.movement) : validation;
    });
  }

  // ─── Repeated rows (§18.4.1) ────────────────────────────────────────────

  /** A customer has no key to take from another field. */
  deriveKeys(data: Record<string, unknown>): { data: Record<string, unknown> } {
    return { data };
  }

  findExisting(rows: ImportMatchRow[]): Promise<ImportExistingVerdicts> {
    return this.compareExisting(this.rawClient(), requestReadScope(this.key), rows);
  }

  recheckExisting(rows: ImportMatchRow[], ctx: ApplyCtx): Promise<ImportExistingVerdicts> {
    return this.compareExisting(ctx.tx as unknown as ExistingRawClient, loadReadScope(ctx), rows);
  }

  /** Two new customers of the file with one document: a cédula and its NIT, or the same one in two sheets. */
  async fileRepeats(scope: ImportFileScope): Promise<Map<number, ImportRowIssue>> {
    const rows = await fileRowsWith(this.rawClient(), scope, 'document_number');
    const facts = new Map(
      rows.map((row, order) => {
        const { type } = canonicalPartyDocument(row.data, CUSTOMER_DOCUMENT, 'by_person_type');
        return [row.id, { order, type, document: customerDocumentKey(row.data), place: addressPlace(row.data) }] as const;
      }),
    );
    const factsOf = (row: ImportFileRow) => facts.get(row.id) as NonNullable<ReturnType<typeof facts.get>>;
    // Looked up, not compared one by one: hundreds of rows may share a document.
    const saying = new Map<string, ImportFileRow[]>();
    const oneOfEach = new Map<string | null, ImportFileRow>();
    for (const row of rows) {
      const { document, place } = factsOf(row);
      const key = `${document}\n${place}`;
      saying.set(key, saying.get(key) ?? []);
      saying.get(key)?.push(row);
      if (!oneOfEach.has(document)) oneOfEach.set(document, row);
    }
    const otherType = sameDocumentRows([...oneOfEach.values()], rowDocument, (row, other) => factsOf(row).type !== factsOf(other).type);
    // A row that says nothing new counts first: excluding that one loses nothing.
    const nothingNew = (row: ImportFileRow): ImportFileRow | undefined => {
      const { document, place } = factsOf(row);
      return (
        saying.get(`${document}\n${place}`)?.find((other) => other.id !== row.id) ??
        (place === null ? undefined : saying.get(`${document}\n${null}`)?.[0]) ??
        otherType.get(oneOfEach.get(document)?.id ?? 0)?.other
      );
    };
    const repeats = new Map(
      [...sameDocumentRows(rows, rowDocument)].map(([id, { row, other: first }]): [number, ImportRowIssue] => {
        const other = nothingNew(row) ?? first;
        const [own, theirs] = [factsOf(row), factsOf(other)];
        const both = own.type !== theirs.type;
        const adds = !both && own.place !== null && theirs.place !== null && own.place !== theirs.place;
        const later = own.order > theirs.order;
        const unused = adds ? (later ? unusedData(other.data, row.data) : unusedData(row.data, other.data)) : [];
        const lost = unused.length > 0 ? ` ${capitalized(listed(unused))} de ${later ? 'esta fila' : `la ${fileRowOf(other, row)}`} no se ${unused.length > 1 ? 'usan' : 'usa'}: el cliente queda con los datos de la primera.` : '';
        const message = adds
          ? `La ${fileRowOf(other, row)} trae el mismo documento con otra dirección: el cliente se crea una sola vez y la segunda se agregará como otra dirección.${lost}`
          : both
            ? `La ${fileRowOf(other, row)} trae el mismo número con otro tipo de documento: se crean dos clientes. Si es la misma persona, excluye una de las dos.`
            : `La ${fileRowOf(other, row)} trae el mismo documento: el cliente se crea una sola vez. Si es la misma persona, excluye una de las dos.`;
        return [id, this.fileRepeat(message)];
      }),
    );
    return new Map([...repeats, ...(await this.addressesLeftOut(scope))]);
  }

  private fileRepeat(message: string, field = 'document_number'): ImportRowIssue {
    return { field, code: this.fileRepeatCodes[0], message, severity: 'warning' };
  }

  /**
   * A customer of the store in several rows of a sheet is changed by one of
   * them, the one the card keeps. The address of the others is not saved:
   * both sides say which one, before loading.
   */
  private async addressesLeftOut(scope: ImportFileScope): Promise<Map<number, ImportRowIssue>> {
    type Side = Pick<ImportFileRow, 'row_number' | 'data'>;
    const pairs = await importScopedQueryRaw<{ kept: bigint | number; kept_row: number; kept_data: Side['data'] | null; user_id: number; id: bigint | number; row_number: number; data: Side['data'] | null }[]>(
      this.rawClient(),
      importScopedSql`
        SELECT k."id" AS kept, k."row_number" AS kept_row, k."data" AS kept_data, k."existing_id" AS user_id, l."id", l."row_number", l."data"
        FROM "import_staging_rows" k
        JOIN "import_staging_rows" l ON l."run_id" = k."run_id" AND l."store_id" = k."store_id" AND l."table_id" = k."table_id"
          AND l."match_key" = k."match_key" AND l."id" <> k."id" AND l."excluded" = false AND l."action" = 'skip'
        WHERE ${tenantSql({ store_id: scope.store_id }, 'k')} AND k."run_id" = ${scope.run_id}
          AND k."table_id"::text = ANY(${[...scope.table_ids]}::text[])
          AND k."excluded" = false AND k."action" <> 'skip' AND k."existing_choice" IN ('update', 'replace')
          AND k."existing_id" IS NOT NULL AND k."matched_by" IS NOT NULL AND k."matched_by" <> ${IMPORT_MATCHED_OTHER_STORE}
        ORDER BY l."row_number", l."id"`,
    );
    const out = new Map<number, ImportRowIssue>();
    if (pairs.length === 0) return out;
    const saved = await importScopedQueryRaw<{ user_id: number; address_line_1: string | null; city: string | null }[]>(
      this.rawClient(),
      importScopedSql`SELECT a."user_id", a."address_line1" AS address_line_1, a."city" FROM "addresses" a
        WHERE ${tenantSql({ store_id: scope.store_id }, 'a')} AND a."type" = 'shipping' AND a."user_id" = ANY(${[...new Set(pairs.map((p) => Number(p.user_id)))]}::int[])`,
    );
    const known = new Set(saved.map((address) => `${address.user_id}\n${addressPlace(address)}`));
    const addressOf = (data: Side['data']) => `«${String(data.address_line_1).trim()}, ${String(data.city).trim()}»`;
    const lost = new Map<number, Side[]>();
    for (const pair of pairs) {
      const data = pair.data ?? {};
      const place = addressPlace(data);
      if (place === null || place === addressPlace(pair.kept_data ?? {}) || known.has(`${pair.user_id}\n${place}`)) continue;
      const kept = Number(pair.kept);
      lost.set(kept, [...(lost.get(kept) ?? []), { row_number: Number(pair.row_number), data }]);
      out.set(
        Number(pair.id),
        this.fileRepeat(`La dirección de esta fila, ${addressOf(data)}, no se guarda: del cliente que ya tienes solo se usa la fila ${pair.kept_row}. Si la necesitas, agrégala en su ficha.`, 'address_line_1'),
      );
    }
    for (const [kept, rows] of lost) {
      const [first, ...more] = rows;
      const message =
        more.length === 0
          ? `La fila ${first.row_number} trae otra dirección de este cliente, ${addressOf(first.data)}, que no se guarda: solo se usa esta fila. Si la necesitas, agrégala en su ficha.`
          : `Otras filas traen direcciones de este cliente que no se guardan: ${rows.slice(0, 3).map((row) => `${addressOf(row.data)} (fila ${row.row_number})`).join(', ')}${rows.length > 3 ? ` y ${rows.length - 3} más` : ''}. Solo se usa esta fila. Si las necesitas, agrégalas en su ficha.`;
      out.set(kept, this.fileRepeat(message, 'address_line_1'));
    }
    return out;
  }

  homonymOf(data: Record<string, unknown>): ImportHomonym {
    return {
      names: customerNames(data),
      phone: phoneKey(data.phone),
      strong: rowDocument(data).number !== null || !isEmptyValue(data.email),
    };
  }

  /**
   * Rows of the file (`table_ids`) that share a name with `rows`: the first one
   * that will be created decides for the next ones.
   */
  async rowsTogether(rows: ImportMatchRow[], scope: ImportTogetherScope): Promise<number[]> {
    if (scope.run_id === undefined) return [];
    const { store_id } = requestReadScope(this.key);
    const names = new Set(rows.flatMap((row) => customerNames(row.data)));
    const ids = new Set<number>();
    let pending = [...names];
    // A row may join two names (full name and legal name): follow them.
    while (pending.length > 0) {
      const field = (key: string) => Prisma.sql`coalesce(r."data" ->> ${key}::text, '')`;
      const letters = (value: Prisma.Sql) =>
        Prisma.sql`regexp_replace(lower(normalize(${value}, NFD)), '[^a-z0-9]', '', 'g')`;
      // Names with no latin letter nor digit have nothing to narrow by.
      const whole = (value: Prisma.Sql) => Prisma.sql`lower(btrim(${value}))`;
      const coarse = [...new Set(pending.map(coarseNameKey))].filter(Boolean);
      const found = await importScopedQueryRaw<{ id: bigint | number; data: Record<string, unknown> | null }[]>(
        this.rawClient(),
        importScopedSql`
          SELECT r."id", r."data" FROM "import_staging_rows" r
          WHERE ${tenantSql({ store_id }, 'r')} AND r."run_id" = ${scope.run_id}
            AND r."table_id"::text = ANY(${[...(scope.table_ids ?? [scope.table_id])]}::text[]) AND r."excluded" = false
            AND (${letters(Prisma.sql`${field('first_name')} || ${field('last_name')}`)} = ANY(${coarse}::text[])
              OR ${letters(field('full_name'))} = ANY(${coarse}::text[])
              OR ${letters(field('legal_name'))} = ANY(${coarse}::text[])
              OR ${whole(Prisma.sql`${field('first_name')} || ' ' || ${field('last_name')}`)} = ANY(${pending}::text[])
              OR ${whole(field('full_name'))} = ANY(${pending}::text[])
              OR ${whole(field('legal_name'))} = ANY(${pending}::text[]))`,
      );
      const next = new Set<string>();
      for (const row of found) {
        const own = customerNames(row.data ?? {});
        if (!own.some((name) => names.has(name))) continue;
        ids.add(Number(row.id));
        for (const name of own) if (!names.has(name)) next.add(name);
      }
      for (const name of next) names.add(name);
      pending = [...next];
    }
    return [...ids];
  }

  /** Customers this run created, or the ones in `also`, that carry the document or the email of each row. */
  async customersOfRun(rows: readonly ImportMatchRow[], also: readonly number[], ctx: ApplyCtx): Promise<Map<number, number>> {
    const { store_id, organization_id, run_id } = ctx.snapshot;
    const found = await readExistingCustomers(ctx.tx as unknown as ExistingRawClient, { store_id, organization_id }, {
      documents: rows.flatMap((row) => documentForms(rowDocument(row.data))),
      emails: rows.map((row) => textKey(row.data.email)),
      names: [],
    });
    const items = await ctx.tx.import_run_items.findMany({
      where: { run_id, store_id, entity: this.key, action: 'created', entity_id: { not: null } },
      select: { entity_id: true },
    });
    const own = new Set([...also, ...items.map((item) => item.entity_id as number)]);
    const out = new Map<number, number>();
    for (const row of rows) {
      const document = partiesWithDocument(found.document, rowDocument(row.data));
      const ids = [...new Set((document.length > 0 ? document : candidatesOf(found.email, [textKey(row.data.email)])).map((c) => c.id))];
      if (ids.length === 1 && own.has(ids[0])) out.set(row.id, ids[0]);
    }
    return out;
  }

  /** Rows of `rows` whose address an earlier row of the run already carries for the same person. */
  async addressesBefore(rows: readonly ImportMatchRow[], ctx: ApplyCtx): Promise<Set<number>> {
    const { store_id, run_id } = ctx.snapshot;
    const lines = [...new Set(rows.map((row) => String(row.data.address_line_1).trim().toLowerCase()))];
    const found = await importScopedQueryRaw<{ id: bigint | number; data: Record<string, unknown> }[]>(
      ctx.tx as unknown as ExistingRawClient,
      importScopedSql`
        SELECT r."id", r."data" FROM "import_staging_rows" r JOIN "import_tables" t ON t."id" = r."table_id"
        WHERE ${tenantSql({ store_id }, 'r')} AND r."run_id" = ${run_id} AND t."target_key" = ${this.key}
          AND r."excluded" = false AND r."action" <> 'error'
          AND lower(btrim(r."data" ->> 'address_line_1')) = ANY(${lines}::text[])`,
    );
    const samePerson = (a: Record<string, unknown>, b: Record<string, unknown>) =>
      sameDocument(rowDocument(a), rowDocument(b)) || (textKey(a.email) !== null && textKey(a.email) === textKey(b.email));
    return new Set(
      rows
        .filter((row) =>
          found.some(({ id, data }) => Number(id) < row.id && textKey(data.city) === textKey(row.data.city) && samePerson(data, row.data)),
        )
        .map((row) => row.id),
    );
  }

  private rawClient(): ExistingRawClient {
    return (this.prisma as unknown as { withoutScope(): unknown }).withoutScope() as ExistingRawClient;
  }

  private async compareExisting(
    db: ExistingRawClient,
    scope: ExistingReadScope,
    rows: ImportMatchRow[],
  ): Promise<ImportExistingVerdicts> {
    const facts = rows.map((row) => ({ row, document: rowDocument(row.data), names: customerNames(row.data) }));
    const found = await readExistingCustomers(db, scope, {
      documents: facts.flatMap(({ document }) => documentForms(document)),
      emails: rows.map((row) => textKey(row.data.email)),
      names: facts.flatMap(({ names }) => names),
    });
    const out: ImportExistingVerdicts = new Map();
    for (const { row, document, names } of facts) {
      const keys: ExistingKey[] = [];
      if (document.number) {
        keys.push({
          by: 'document',
          field: 'document_number',
          value: String(row.data.document_number).trim(),
          candidates: partiesWithDocument(found.document, document),
        });
      }
      const email = textKey(row.data.email);
      if (email) {
        keys.push({ by: 'email', field: 'email', value: email, candidates: candidatesOf(found.email, [email]) });
      }
      const nameField = ['first_name', 'full_name', 'legal_name'].find((field) => !isEmptyValue(row.data[field]));
      const verdict = decideRow({
        noun: 'cliente',
        keys,
        name: nameField
          ? {
              field: nameField,
              value:
                nameField === 'first_name'
                  ? customerLabel({
                      first_name: String(row.data.first_name).trim(),
                      last_name: isEmptyValue(row.data.last_name) ? null : String(row.data.last_name).trim(),
                      legal_name: null,
                    })
                  : String(row.data[nameField]).trim(),
            }
          : null,
        homonyms: candidatesOf(found.name, names),
      });
      if (verdict) out.set(row.id, verdict);
    }
    return out;
  }

  /** Only customers of this store: nothing of another store is ever read here. */
  async describeExisting(
    rows: { id: number; existing_id: number; data: Record<string, unknown> }[],
    ctx: ApplyCtx,
  ): Promise<Map<number, ImportExistingDetail>> {
    const out = new Map<number, ImportExistingDetail>();
    if (rows.length === 0) return out;
    const { store_id, organization_id } = ctx.snapshot;
    const records = await ctx.tx.users.findMany({
      where: {
        id: { in: [...new Set(rows.map((row) => row.existing_id))] },
        organization_id,
        store_users: { some: { store_id } },
      },
      select: {
        id: true,
        first_name: true,
        last_name: true,
        legal_name: true,
        document_type: true,
        document_number: true,
        email: true,
        phone: true,
      },
    });
    const byId = new Map(records.map((record) => [record.id, record]));
    for (const { id, existing_id, data } of rows) {
      const record = byId.get(existing_id);
      if (!record) continue;
      const label = customerLabel(record);
      const document = { number: record.document_number, type: record.document_type };
      out.set(id, {
        label,
        changes: [
          ...changeOf('first_name', record.first_name, data.first_name),
          ...changeOf('last_name', record.last_name === '-' ? null : record.last_name, data.last_name),
          ...changeOf('full_name', label, isEmptyValue(data.first_name) ? data.full_name : null),
          ...changeOf('legal_name', record.legal_name, data.legal_name),
          ...changeOf(
            'document_type',
            record.document_type,
            documentTypeCode(data.document_type),
          ),
          ...(sameDocument(rowDocument(data), document)
            ? []
            : changeOf('document_number', record.document_number, data.document_number)),
          ...changeOf('email', record.email?.toLowerCase(), normalizedEmail(data.email)),
          ...changeOf('phone', record.phone, data.phone, 'phone'),
        ],
      });
    }
    return out;
  }

  /**
   * Archived customers of the organization whose document matches a row the
   * base found no customer for (the matching ignores archived ones), by row
   * id. With several, the newest one. `this.prisma.users` is the
   * organization-filtered delegate of `withScopedUsers` (constructor), so a
   * customer of another organization with the same document never matches.
   */
  private async archivedByDocument(
    validations: ImportRowValidation[],
    dataById: Map<number, Record<string, unknown>>,
  ): Promise<Map<number, number>> {
    const wanted = new Map<number, { type: string; number: string }>();
    for (const validation of validations) {
      if (validation.action === 'skip') continue;
      if ((validation.existing_id ?? null) !== null) continue;
      const data = dataById.get(validation.row_id);
      if (!data) continue;
      const doc = canonicalPartyDocument(data, CUSTOMER_DOCUMENT, 'by_person_type');
      if (doc.type && doc.number) {
        wanted.set(validation.row_id, { type: doc.type, number: doc.number });
      }
    }
    const result = new Map<number, number>();
    if (wanted.size === 0) return result;
    const users = (
      this.prisma as unknown as {
        users: {
          findMany(args: unknown): Promise<
            { id: number; document_type: string | null; document_number: string | null }[]
          >;
        };
      }
    ).users;
    const found = await users.findMany({
      where: {
        state: 'archived',
        ...CUSTOMER_ROLE_WHERE,
        OR: [...wanted.values()].map((doc) => ({
          document_type: { equals: doc.type },
          document_number: { equals: doc.number, mode: 'insensitive' },
        })),
      },
      select: { id: true, document_type: true, document_number: true },
      orderBy: { id: 'desc' },
    });
    for (const [rowId, doc] of wanted) {
      const match = found.find(
        (user) =>
          String(user.document_type ?? '').toUpperCase() === doc.type &&
          String(user.document_number ?? '').toUpperCase() ===
            doc.number.toUpperCase(),
      );
      if (match) result.set(rowId, Number(match.id));
    }
    return result;
  }

  /**
   * The writer never changes an existing customer's data (it only adds a
   * location), so nothing is read before the load. It also keeps the
   * «Departamento» field (`state` key) from reading `users.state`, which only
   * `applyReactivations` writes into `before`.
   */
  override async snapshotBefore(
    _ids: number[],
    _fields: string[],
  ): Promise<Record<number, Record<string, unknown>>> {
    return {};
  }

  /** The address and the permissions a repeated row added go with its item (§18.4.3). */
  protected override async revertEffects(item: ImportRunItemV2, effects: ImportRunEffect[], ctx: RevertCtx): Promise<void> {
    // A customer the run created keeps its own things, archived with it.
    if (item.action === 'created') return;
    await withdrawAddresses(effects, item.store_id, ctx);
    await withdrawConsents(effects, item.store_id, ctx);
  }

  /** «Crear y actualizar» changes no column of the customer: only what it added goes back. */
  protected override withdrawsMore(_item: ImportRunItemV2, effects: ImportRunEffect[]): boolean {
    return effects.some((effect) => effect.kind === COLLATERAL_EFFECT_KIND && (effect.ref_table === ADDRESS_TABLE || effect.ref_table === CONSENT_TABLE));
  }

  /**
   * Customer of another store of the organization a row repeats, by its
   * document or email, looked for again: the preview never says which one.
   */
  async otherStoreCustomer(row: ImportMatchRow, ctx: ApplyCtx): Promise<{ id: number; active: boolean } | null> {
    const document = rowDocument(row.data);
    const email = textKey(row.data.email);
    const found = await readExistingCustomers(ctx.tx as unknown as ExistingRawClient, loadReadScope(ctx), {
      documents: documentForms(document),
      emails: [email],
      names: [],
    });
    const away = [...partiesWithDocument(found.document, document), ...candidatesOf(found.email, [email])];
    if (away.length === 0 || away.some((customer) => customer.here)) return null;
    // An archived one only counts when nobody active has those keys.
    const alive = away.filter((customer) => customer.active);
    const ids = [...new Set((alive.length > 0 ? alive : away).map((customer) => customer.id))];
    return ids.length === 1 ? { id: ids[0], active: alive.length > 0 } : null;
  }

  /**
   * Customer of the store with the document of the row. The writer does not
   * say who the row was when it linked them from another store and something
   * else of the row failed.
   */
  async customerOfDocument(row: ImportStagingRow, ctx: ApplyCtx): Promise<number | null> {
    const document = rowDocument(row.data);
    if (document.number === null) return null;
    const { store_id, organization_id } = ctx.snapshot;
    const found = await readExistingCustomers(ctx.tx as unknown as ExistingRawClient, { store_id, organization_id }, {
      documents: documentForms(document),
      emails: [],
      names: [],
    });
    const here = partiesWithDocument(found.document, document).filter((customer) => customer.here && customer.active);
    return here.length === 1 ? here[0].id : null;
  }

  protected override async extraLaterActivity(
    probe: PosteriorActivityProbe,
    items: ImportRunItemV2[],
    ctx: RevertCtx,
  ): Promise<LaterActivity[]> {
    return [
      ...(await this.linkedElsewhere(probe, items, ctx)),
      ...(await this.linkActivity(probe, items, ctx)),
      ...(await this.linkOfOthers(probe, items, ctx)),
      ...(await changedAddresses(probe, items, customerAddressOf, ctx)),
    ];
  }

  /** Document and email the customers had before, looked for in the whole organization. */
  protected override async returnedKeys(
    items: ImportRunItemV2[],
    run: PosteriorActivityProbe['run'],
    ctx: RevertCtx,
  ): Promise<ImportReturnedKey[]> {
    const documentOf = (values: Record<string, unknown> | null): TypedDocument => ({
      number: (values?.document_number as string | null) ?? null,
      type: (values?.document_type as string | null) ?? null,
    });
    const documents = items.filter((item) => givesBack(item, 'document_number') && !sameDocument(documentOf(item.before), documentOf(item.after)));
    const emails = items.filter((item) => givesBack(item, 'email'));
    if (documents.length + emails.length === 0) return [];
    const found = await readExistingCustomers(ctx.tx as unknown as ExistingRawClient, run, {
      documents: documents.flatMap((item) => documentForms(documentOf(item.before))),
      emails: emails.map((item) => textKey(item.before?.email)),
      names: [],
    });
    const owners = (item: ImportRunItemV2, candidates: readonly ExistingCandidate[]) =>
      candidates
        .filter((c) => c.active && c.id !== item.entity_id)
        // Of a customer of another store nothing is said, not even its id.
        .map((c) => ({ entity: this.key, id: c.id, ...(c.here ? { ref: { ref_table: 'users', ref_id: c.id } } : {}) }));
    return [
      ...documents.map((item) => ({ item, field: 'document_number', owners: owners(item, partiesWithDocument(found.document, documentOf(item.before))) })),
      ...emails.map((item) => ({ item, field: 'email', owners: owners(item, candidatesOf(found.email, [textKey(item.before?.email)])) })),
    ];
  }

  /**
   * Links the run created (`linked` items, §5.3.1 «retirar el vínculo creado
   * si no tiene actividad»): gone → `already_reverted`, unless the address the
   * run added is still there to be taken away; the customer was used
   * in this store → `used_downstream`; the link itself carries data someone
   * gave it here (price tier, CRM owner or stage, contact permissions…) →
   * `changed_after_import`.
   */
  private async linkActivity(
    probe: PosteriorActivityProbe,
    items: ImportRunItemV2[],
    ctx: RevertCtx,
  ): Promise<LaterActivity[]> {
    const linked = probe
      .probed(items)
      .filter((item) => item.action === 'linked' && item.entity_id !== null);
    if (linked.length === 0) return [];
    const ids = [...new Set(linked.map((item) => item.entity_id as number))];
    const rows = await importScopedQueryRaw<
      { id: number; user_id: number; edited: boolean }[]
    >(
      ctx.tx as unknown as { $queryRaw<T>(q: Prisma.Sql): Promise<T> },
      importScopedSql`
        SELECT su."id"::int AS id, su."user_id"::int AS user_id,
          (su."price_tier_id" IS NOT NULL OR su."crm_owner_user_id" IS NOT NULL
            OR su."crm_stage_id" IS NOT NULL OR su."crm_data_template_id" IS NOT NULL
            OR su."crm_last_contact_at" IS NOT NULL OR su."crm_ad_id" IS NOT NULL
            OR su."whatsapp_username" IS NOT NULL OR su."seller_code" IS NOT NULL
            OR (su."consent_updated_at" IS NOT NULL
              AND su."consent_source" IS DISTINCT FROM 'import')) AS edited
        FROM "store_users" su
        WHERE su."user_id" = ANY(${ids}::int[])
          AND ${tenantSql({ store_id: probe.run.store_id }, 'su')}`,
    );
    const links = new Map(rows.map((row) => [Number(row.user_id), row]));
    const used = await probe.createdDependents(
      linked.map((item) => ({ ...item, action: 'created' as const })),
      customerLinkDependents(probe.run.store_id),
    );
    const usedIds = new Set(used.map((signal) => signal.item_id));
    const own: LaterActivity[] = [];
    const left = await withAddedAddress(probe.run, this.key, ids.filter((id) => !links.has(id)), ctx);
    for (const item of linked) {
      const link = links.get(item.entity_id as number);
      if (!link) {
        if (left.has(item.entity_id as number)) continue;
        own.push({ item_id: item.id, reason: 'already_reverted' });
      } else if (link.edited && !usedIds.has(item.id)) {
        own.push({
          item_id: item.id,
          reason: 'changed_after_import',
          ref: { ref_table: 'store_users', ref_id: Number(link.id) },
        });
      }
    }
    // First: a link that is gone has nothing left to keep.
    return [...own, ...used];
  }

  /**
   * Another address of a customer the run linked with the store is another
   * item: the link and every address go together, so what keeps the link keeps
   * them all. A link already withdrawn keeps nothing.
   */
  private async linkOfOthers(probe: PosteriorActivityProbe, items: ImportRunItemV2[], ctx: RevertCtx): Promise<LaterActivity[]> {
    const mine = probe.probed(items).filter((item) => item.action === 'updated' && item.entity_id !== null);
    if (mine.length === 0) return [];
    const { run_id, store_id } = probe.run;
    const linked = await ctx.tx.import_run_items.findMany({
      where: {
        run_id,
        store_id,
        entity: this.key,
        action: 'linked',
        entity_id: { in: mine.map((item) => item.entity_id as number) },
        revert_status: { notIn: ['reverted', 'not_applicable'] },
      },
      select: { entity_id: true },
    });
    const ids = new Set(linked.map((item) => item.entity_id));
    const signals = await this.linkActivity(
      probe,
      mine.filter((item) => ids.has(item.entity_id)).map((item) => ({ ...item, action: 'linked' as const })),
      ctx,
    );
    return signals.filter((signal) => signal.reason !== 'already_reverted');
  }

  /**
   * Removes the link the run created. The customer is not touched, unless the
   * run also brought it back from the archive: it returns there while nobody
   * deactivated it since nor another store added it.
   */
  protected override async revertLinked(
    item: ImportRunItemV2,
    ctx: RevertCtx,
  ): Promise<RevertOutcome> {
    const { count } = await ctx.tx.store_users.deleteMany({
      where: {
        store_id: item.store_id,
        user_id: item.entity_id as number,
        user: organizationWhere() as Prisma.usersWhereInput,
      },
    });
    const state = item.before?.state;
    if (count > 0 && state !== undefined && CUSTOMER_INACTIVE_STATES.includes(String(state))) {
      const added = await ctx.tx.store_users.count({ where: { user_id: item.entity_id as number, createdAt: { gt: new Date(item.applied_at) } } });
      if (added === 0) {
        await ctx.tx.users.updateMany({
          where: { id: item.entity_id as number, state: 'active', ...(customerTenantWhere() as Prisma.usersWhereInput) },
          data: { state: String(state) as Prisma.usersUpdateManyMutationInput['state'] },
        });
      }
    }
    return count > 0
      ? v2Outcome(item.id, 'reverted')
      : v2Outcome(item.id, 'reverted', 'already_reverted');
  }

  /**
   * §9.3: a customer created by the run that another store of the
   * organization already links (`store_users`) is in use there.
   */
  private async linkedElsewhere(
    probe: PosteriorActivityProbe,
    items: ImportRunItemV2[],
    ctx: RevertCtx,
  ): Promise<LaterActivity[]> {
    const created = probe
      .probed(items)
      .filter((item) => item.action === 'created' && item.entity_id !== null);
    if (created.length === 0) return [];
    const ids = [...new Set(created.map((item) => item.entity_id as number))];
    const rows = await importScopedQueryRaw<{ user_id: number; id: number }[]>(
      ctx.tx as unknown as { $queryRaw<T>(q: Prisma.Sql): Promise<T> },
      importScopedSql`
        SELECT DISTINCT ON (su."user_id") su."user_id"::int AS user_id, su."id"::int AS id
        FROM "store_users" su
        JOIN "stores" s ON s."id" = su."store_id"
        WHERE su."user_id" = ANY(${ids}::int[])
          AND su."store_id" <> ${probe.run.store_id}
          AND ${tenantSql({ organization_id: probe.run.organization_id }, 's')}
        ORDER BY su."user_id", su."id"`,
    );
    const linked = new Map(rows.map((row) => [Number(row.user_id), Number(row.id)]));
    return created
      .filter((item) => linked.has(item.entity_id as number))
      .map((item) => ({
        item_id: item.id,
        reason: 'used_downstream' as const,
        ref: {
          ref_table: 'store_users',
          ref_id: linked.get(item.entity_id as number) as number,
        },
      }));
  }

  /**
   * Customer of another store with the row's email AND document (QUI-1265):
   * with an address, the writer adds it to this store instead of rejecting it.
   */
  private samePersonElsewhere(
    validation: ImportRowValidation,
    data: Record<string, unknown>,
    takenEmails: ReadonlyMap<string, EmailOwner>,
  ): number | null {
    const email = normalizedEmail(data.email);
    const owner = email === null ? undefined : takenEmails.get(email);
    if (
      !owner?.document_number ||
      owner.user_roles.length === 0 ||
      (validation.existing_id ?? null) !== null ||
      isEmptyValue(data.address_line_1)
    ) {
      return null;
    }
    const doc = canonicalPartyDocument(data, CUSTOMER_DOCUMENT, 'by_person_type');
    return doc.type === owner.document_type &&
      doc.number === owner.document_number
      ? owner.id
      : null;
  }

  /** Rows the writer rejects although their fields are valid. */
  private writerConflicts(
    validation: ImportRowValidation,
    data: Record<string, unknown>,
    takenEmails: ReadonlyMap<string, EmailOwner>,
  ): ImportRowIssue[] {
    if ((validation.existing_id ?? null) !== null) {
      return isEmptyValue(data.address_line_1)
        ? [
            {
              field: 'document_number',
              code: 'customer_exists',
              message:
                'Este cliente ya existe; la importación solo puede agregarle una dirección. Agrega la dirección o quita la fila.',
              severity: 'error',
            },
          ]
        : [];
    }
    const email = normalizedEmail(data.email);
    return email !== null && takenEmails.has(email)
      ? [
          {
            field: 'email',
            code: 'email_in_use',
            message: `El correo «${email}» ya está registrado en la organización.`,
            severity: 'error',
          },
        ]
      : [];
  }

  private idsWithEmail(emails: string[]): Promise<number[]> {
    const { organization_id } = requestReadScope(this.key);
    return idsByText(this.rawClient(), { organization_id }, 'users', [[{ column: 'email', values: emails }]]);
  }

  /** Emails of non-archived users of the organization, any role. */
  private async emailsInUse(
    emails: string[],
  ): Promise<Map<string, EmailOwner>> {
    const unique = [...new Set(emails)];
    if (unique.length === 0) return new Map();
    const users = (
      this.prisma as unknown as {
        users: {
          findMany(args: unknown): Promise<EmailOwner[]>;
        };
      }
    ).users;
    const found = await users.findMany({
      where: {
        ...(unique.length < MANY_VALUES
          ? { email: { in: unique, mode: 'insensitive' } }
          : { id: { in: await this.idsWithEmail(unique) } }),
        state: { not: 'archived' },
      },
      select: {
        id: true,
        email: true,
        document_type: true,
        document_number: true,
        user_roles: {
          where: { roles: { name: 'customer' } },
          select: { id: true },
        },
      },
    });
    const owners = new Map<string, EmailOwner>();
    for (const user of found) {
      const email = normalizedEmail(user.email);
      if (email !== null) owners.set(email, user);
    }
    return owners;
  }

  protected override validateRowData(
    row: ImportStagingRow,
    scope: ImportValidateScope,
  ): ImportRowIssue[] {
    const issues = super.validateRowData(row, scope);
    const data = row.data;
    if (
      customerNames(data).length === 0 &&
      isEmptyValue(data.document_number)
    ) {
      issues.push({
        field: 'first_name',
        code: 'name_or_document_required',
        message: 'Se requiere al menos el nombre o el número de documento.',
        severity: 'error',
      });
    } else if (customerNames(data).length === 0) {
      issues.push({
        field: 'first_name',
        code: 'customer_without_name',
        message: 'Sin nombre: el cliente quedará solo con su documento. Si el archivo trae el nombre en otra columna, elígela como «Nombre completo».',
        severity: 'warning',
      });
    }
    const oddName = oddNameWarning(data);
    if (oddName) issues.push({ field: 'full_name', code: ODD_NAME_CODE, message: oddName, severity: 'warning' });
    // A company with a single name column takes it as its legal name (`withCustomerPerson`).
    if (customerPersonType(data) === 'JURIDICA' && isEmptyValue(data.legal_name) && onlyName(data) === null) {
      issues.push({
        field: 'legal_name',
        code: 'missing_legal_name',
        message: 'La razón social es obligatoria para personas jurídicas.',
        severity: 'error',
      });
    }
    // A company is saved with its legal name only: the person of contact has no place of its own.
    const contactParts = [data.first_name, data.last_name].filter((name) => !isEmptyValue(name)).map((name) => String(name).trim()).join(' ');
    const contact = contactParts || (!isEmptyValue(data.full_name) ? String(data.full_name).trim() : '');
    if (contact && !isEmptyValue(data.legal_name) && customerPersonType(data) === 'JURIDICA' && nameKey(contact) !== nameKey(data.legal_name)) {
      issues.push({
        field: contactParts ? (isEmptyValue(data.first_name) ? 'last_name' : 'first_name') : 'full_name',
        code: 'contact_name_dropped',
        message: `«${contact}» no se guarda: de una empresa solo se guarda la razón social.`,
        severity: 'warning',
      });
    }
    // The customer goes in without an address, never with half of one (D21).
    if (hasIncompleteAddress(data, CUSTOMER_ADDRESS)) issues.push(incompleteAddressIssue(data, CUSTOMER_ADDRESS));
    else {
      const country = unknownCountryIssue(data, 'country');
      if (country) issues.push(country);
    }
    return issues;
  }
}
