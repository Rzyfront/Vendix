import { Prisma } from '@prisma/client';
import { countryCodeOf } from '@common/utils/country-code.util';
import { CONSENT_KINDS, changesFromPermissions, parseConsentCell, recordConsentChanges, type ConsentChanges, type ConsentKind, type ConsentValue } from '../../../customers/consent/customer-consent';
import type { CustomersService } from '../../../customers/customers.service';
import { findDianMunicipality } from '../../../invoicing/providers/dian-direct/constants/dian-geography';
import { changedSincePreview, chosenRowError, writeSavedUnit, type ChosenRowsWriter, type ChosenUnitPlan } from '../../apply/import-chosen-rows';
import type { ImportApplyRowEffect, ImportApplyRowItem, ImportApplyRowResult } from '../../apply/import-apply.types';
import type { ApplyCtx, RevertCtx } from '../../contracts/import-target-handler.types';
import type { ImportRowIssue, ImportRunEffect } from '../../contracts/imports-contract';
import { chosenValue, type ImportChosenRow, type ImportChosenScope } from '../../match/import-existing-choice';
import { changeOf, nameKey, sameDocument, type TypedDocument } from '../../match/import-existing.core';
import { customerLabel } from '../../match/import-existing.reader';
import { IMPORT_MATCHED_OTHER_STORE, type ImportExistingChange } from '../../match/import-existing.types';
import { computeImportAfterHash } from '../bulk-import-target.adapter';
import { COLLATERAL_EFFECT_KIND, collateralEffect } from '../import-adapter.helpers';
import { canonicalPartyDocument, documentTypeCode, isEmptyValue, partyPersonType, type PartyDocumentFields } from './import-party-document';
import { ADDRESS_TABLE, CUSTOMER_ADDRESS, hasIncompleteAddress, incompleteAddressIssue } from './party-existing-address';

/**
 * «Actualizar» and «Reemplazar» over a customer of the store (§18.4.3, u6-17).
 *
 * The rules of the customer (document and email taken by someone else, NIT and
 * its digit, legal person) are the ones of `CustomersService.update`, which
 * writes in the transaction of the page. Names are never cleared, an address
 * is only added, and a permission is only changed by a cell that says so.
 */

export type CustomersChoiceService = Pick<CustomersService, 'update' | 'findStoreLinkConflict' | 'announceContactChange'>;

export const CONSENT_TABLE = 'crm_consent_events';

const NEEDS_NIT = {
  code: 'legal_person_needs_nit',
  message: 'Una persona jurídica se identifica con NIT. Cambia el tipo de documento o el tipo de persona.',
};

export const CONSENT_COLUMNS = {
  whatsapp: 'whatsapp_consent',
  sms: 'sms_consent',
  email: 'email_consent',
  ai_ads: 'ai_ads_consent',
} as const satisfies Record<ConsentKind, string>;

export const CONSENT_SELECT = {
  whatsapp_consent: true,
  sms_consent: true,
  email_consent: true,
  ai_ads_consent: true,
} as const satisfies Prisma.store_usersSelect;

/** Permissions the cells of a row give or take. */
export function consentCells(data: Record<string, unknown>): ConsentChanges {
  const cells = { contact_consent: parseConsentCell(data.contact_consent), smart_ads_consent: parseConsentCell(data.smart_ads_consent) };
  return changesFromPermissions(cells);
}

type Tx = ApplyCtx['tx'];

const customerSelect = (store_id: number) =>
  ({
    id: true,
    first_name: true,
    last_name: true,
    legal_name: true,
    person_type: true,
    document_type: true,
    document_number: true,
    verification_digit: true,
    email: true,
    phone: true,
    state: true,
    addresses: { where: { store_id, type: 'shipping' }, orderBy: { id: 'asc' } },
    store_users: { where: { store_id }, select: CONSENT_SELECT },
  }) satisfies Prisma.usersSelect;

type CustomerRecord = Prisma.usersGetPayload<{ select: ReturnType<typeof customerSelect> }>;

/** What `CustomersService.update` gets, and what goes besides the customer. */
interface CustomerPatch {
  dto: Record<string, unknown>;
  address: Prisma.addressesUncheckedCreateInput | null;
  reactivates: boolean;
  changes: ImportExistingChange[];
  issues: ImportRowIssue[];
}

interface CustomerUnitPlan extends ChosenUnitPlan {
  record: CustomerRecord;
  patch: CustomerPatch;
}

export interface CustomersExistingDeps {
  document: PartyDocumentFields;
  tracked: readonly string[];
  rowDocument(data: Record<string, unknown>): TypedDocument;
  /** The row in the words of the writer: `JURIDICA`/`NATURAL`, and the legal name of a file with one name column. */
  withPerson<R extends { data: Record<string, unknown> }>(row: R): R;
  /** Customer of another store of the organization `row` repeats, read now. */
  otherStoreCustomer(row: ImportChosenRow, ctx: ApplyCtx): Promise<{ id: number; active: boolean } | null>;
}

const text = (value: unknown): string | null => (isEmptyValue(value) ? null : String(value).trim());

/** «Ana María Ruiz Soto» in one cell, split like the writer of new customers does. */
function splitName(value: unknown): { first_name: string; last_name: string } {
  const parts = String(value).trim().split(/\s+/);
  if (parts.length === 1) return { first_name: parts[0], last_name: '-' };
  const half = Math.ceil(parts.length / 2);
  return { first_name: parts.slice(0, half).join(' '), last_name: parts.slice(half).join(' ') };
}

/** The permissions an undone row changed go back, when nobody changed them again. */
export async function withdrawConsents(effects: readonly ImportRunEffect[], store_id: number, ctx: RevertCtx): Promise<void> {
  const ids = effects.flatMap((e) => (e.kind === COLLATERAL_EFFECT_KIND && e.ref_table === CONSENT_TABLE && e.ref_id ? [e.ref_id] : []));
  if (ids.length === 0) return;
  const events = await ctx.tx.crm_consent_events.findMany({ where: { id: { in: ids }, store_id }, orderBy: { id: 'desc' } });
  for (const event of events) {
    const { customer_id } = event;
    // The customer was deleted afterwards: there are no permissions to give back.
    if (customer_id === null) continue;
    const kind = event.consent as ConsentKind;
    const link = await ctx.tx.store_users.findFirst({
      where: { store_id, user_id: customer_id },
      select: CONSENT_SELECT,
    });
    if (!link || link[CONSENT_COLUMNS[kind]] !== event.new_value) continue;
    await recordConsentChanges(ctx.tx as never, {
      store_id,
      customer_id,
      changes: { [kind]: (event.previous_value ?? 'unknown') as ConsentValue },
      source: 'import',
      note: 'Importación deshecha',
    });
  }
}

/** Item of a customer the run added to the store; `state`: the one it had, when the run also brought it back. */
export function linkedCustomerItem(id: number, state: string | null): ImportApplyRowItem {
  const item = { entity: 'customers', entity_id: id, action: 'linked' as const };
  if (state === null) return { ...item, before: null, after: null, after_hash: null };
  const after = { state: 'active' };
  return { ...item, before: { state }, after, after_hash: computeImportAfterHash(after, ['state']) };
}

export class CustomersExistingWriter {
  constructor(
    private readonly deps: CustomersExistingDeps,
    private readonly customers?: CustomersChoiceService,
  ) {}

  /** Preview: what each row changes now. Of a customer of another store nothing is read. */
  async plan(rows: readonly ImportChosenRow[], scope: ImportChosenScope, ctx: ApplyCtx) {
    const own = rows.filter((row) => row.matched_by !== IMPORT_MATCHED_OTHER_STORE && row.existing_id);
    const records = await this.read(ctx.tx, [...new Set(own.map((row) => row.existing_id as number))], ctx);
    const out = new Map<number, { changes: ImportExistingChange[]; issues: ImportRowIssue[] }>();
    for (const row of rows) {
      const record = row.matched_by === IMPORT_MATCHED_OTHER_STORE ? undefined : records.get(row.existing_id ?? 0);
      const patch = record && this.patchOf(row, record, scope, ctx);
      out.set(row.id, { changes: patch?.changes ?? [], issues: patch?.issues ?? [] });
    }
    return out;
  }

  writer(scope: ImportChosenScope, ctx: ApplyCtx): ChosenRowsWriter<CustomerUnitPlan> {
    return {
      entity: 'customers',
      plan: async ([row]) => {
        await ctx.tx.$queryRaw(Prisma.sql`SELECT u."id" FROM "users" u
          WHERE u."id" = ${row.existing_id}::int AND u."organization_id" = ${ctx.snapshot.organization_id} FOR UPDATE`);
        const record = (await this.read(ctx.tx, [row.existing_id as number], ctx)).get(row.existing_id as number);
        if (!record) return null;
        const patch = this.patchOf(row, record, scope, ctx);
        const issue = patch.issues.find((i) => i.severity === 'error');
        return {
          record,
          patch,
          changes: new Map([[row.id, patch.changes]]),
          ...(issue ? { error: { row_id: row.id, code: issue.code, message: issue.message, field: issue.field } } : {}),
        };
      },
      write: async ([row], { record, patch }) => [await this.write(row, record, patch, ctx)],
    };
  }

  private async write(row: ImportChosenRow, record: CustomerRecord, patch: CustomerPatch, ctx: ApplyCtx): Promise<ImportApplyRowResult> {
    if (!this.customers) throw new Error('customers service missing: chosen rows cannot be written');
    const { store_id } = ctx.snapshot;
    const tx = ctx.tx;
    const before = this.columnsOf(record);
    const effects: ImportApplyRowEffect[] = [];
    if (patch.reactivates) {
      await tx.users.updateMany({ where: { id: record.id, organization_id: ctx.snapshot.organization_id }, data: { state: 'active' } });
    }
    const since = await tx.crm_consent_events.aggregate({ where: { store_id, customer_id: record.id }, _max: { id: true } });
    if (Object.keys(patch.dto).length > 0) {
      await this.customers.update(store_id, record.id, { ...patch.dto, consent_source: 'import' } as never, tx as Prisma.TransactionClient, {
        lean: true,
        resolvedPriceTierId: undefined,
      });
    }
    const consents = await tx.crm_consent_events.findMany({
      where: { store_id, customer_id: record.id, id: { gt: since._max.id ?? 0 } },
      select: { id: true },
    });
    effects.push(...consents.map(({ id }) => collateralEffect(CONSENT_TABLE, Number(id))));
    if (patch.address) {
      const address = await tx.addresses.create({ data: patch.address });
      effects.push(collateralEffect(ADDRESS_TABLE, address.id));
    }
    const now = (await this.read(tx, [record.id], ctx)).get(record.id);
    if (!now) return changedSincePreview(row);
    const after = this.columnsOf(now);
    return {
      row_id: BigInt(row.id),
      status: 'updated',
      entity_id: record.id,
      items: [
        { entity: 'customers', entity_id: record.id, action: 'updated', before, after, after_hash: computeImportAfterHash(after, Object.keys(before)) },
      ],
      effects,
      ...(patch.reactivates ? { reactivated: true as const } : {}),
    };
  }

  /**
   * «Actualizar» over a customer of another store of the organization: it is
   * added to this one. None of its data is read, shown nor changed; one that
   * is archived comes back with its link, or this store would not see it.
   */
  async link(row: ImportChosenRow, ctx: ApplyCtx): Promise<ImportApplyRowResult> {
    const [result] = await writeSavedUnit([row], ctx, 'customers', async () => [await this.linkRow(row, ctx)]);
    return result;
  }

  private async linkRow(row: ImportChosenRow, ctx: ApplyCtx): Promise<ImportApplyRowResult> {
    if (!this.customers) throw new Error('customers service missing: chosen rows cannot be written');
    const { store_id } = ctx.snapshot;
    const found = await this.deps.otherStoreCustomer(row, ctx);
    if (found === null) return changedSincePreview(row);
    const { id } = found;
    const conflict = await this.customers.findStoreLinkConflict(id, store_id);
    if (conflict) {
      return chosenRowError(row, 'other_store_conflict', 'No se puede agregar a esta tienda: aquí otro cliente ya tiene ese documento.');
    }
    const { count } = await ctx.tx.store_users.createMany({ data: [{ store_id, user_id: id }], skipDuplicates: true });
    if (count === 0) return changedSincePreview(row);
    if (!found.active) {
      await ctx.tx.users.updateMany({ where: { id, organization_id: ctx.snapshot.organization_id, state: 'archived' }, data: { state: 'active' } });
    }
    return {
      row_id: BigInt(row.id),
      status: 'updated',
      entity_id: id,
      items: [linkedCustomerItem(id, found.active ? null : 'archived')],
    };
  }

  private async read(db: Tx, ids: number[], ctx: ApplyCtx): Promise<Map<number, CustomerRecord>> {
    if (ids.length === 0) return new Map();
    const { store_id, organization_id } = ctx.snapshot;
    const found = await db.users.findMany({
      where: { id: { in: ids }, organization_id, store_users: { some: { store_id } }, user_roles: { some: { roles: { name: 'customer' } } } },
      select: customerSelect(store_id),
    });
    return new Map((found as unknown as CustomerRecord[]).map((record) => [record.id, record]));
  }

  private columnsOf(record: CustomerRecord): Record<string, unknown> {
    return Object.fromEntries(this.deps.tracked.map((column) => [column, (record as Record<string, unknown>)[column] ?? null]));
  }

  /**
   * The person type of the file, else the one the customer has. Without either
   * a NIT means a company, as in `CustomersService.update`: only when nobody
   * wrote the names of a natural person.
   */
  private asWritten(row: ImportChosenRow, record: CustomerRecord): ImportChosenRow {
    if (partyPersonType(row.data.person_type)) return this.deps.withPerson(row);
    if (record.person_type) return this.deps.withPerson({ ...row, data: { ...row.data, person_type: record.person_type } });
    const natural = isEmptyValue(record.legal_name) && !(isEmptyValue(record.first_name) && isEmptyValue(record.last_name));
    return natural ? row : this.deps.withPerson(row);
  }

  private patchOf(
    asked: ImportChosenRow,
    record: CustomerRecord,
    scope: ImportChosenScope,
    ctx: ApplyCtx,
  ): CustomerPatch {
    const row = this.asWritten(asked, record);
    const { data } = row;
    const dto: Record<string, unknown> = {};
    const changes: ImportExistingChange[] = [];
    const issues: ImportRowIssue[] = [];
    const error = (field: string, code: string, message: string) => issues.push({ field, code, message, severity: 'error' });
    const put = (found: ImportExistingChange[], values: Record<string, unknown>) => {
      if (found.length === 0) return;
      changes.push(...found);
      Object.assign(dto, values);
    };

    const person = partyPersonType(data.person_type) ?? record.person_type ?? null;
    const legal = person === 'JURIDICA';
    const becomes = person !== (record.person_type ?? null);
    if (becomes) put(changeOf('person_type', record.person_type, person), { person_type: person });

    // A legal person has no names of its own: its legal name is the one shown.
    if (!legal) {
      const stored = record.last_name === '-' ? null : record.last_name;
      if (!isEmptyValue(data.first_name)) put(changeOf('first_name', record.first_name, text(data.first_name)), { first_name: text(data.first_name) });
      else if (!isEmptyValue(data.full_name) && nameKey(customerLabel(record)) !== nameKey(data.full_name)) {
        put(changeOf('full_name', customerLabel(record), text(data.full_name)), splitName(data.full_name));
      }
      if (!isEmptyValue(data.last_name)) put(changeOf('last_name', stored, text(data.last_name)), { last_name: text(data.last_name) });
    }
    const contactParts = [data.first_name, data.last_name].filter((name) => !isEmptyValue(name)).map((name) => String(name).trim()).join(' ');
    const contactName = contactParts || (!isEmptyValue(data.full_name) ? String(data.full_name).trim() : '');
    const targetLegalName = !isEmptyValue(data.legal_name) ? String(data.legal_name).trim() : (record.legal_name ?? '');
    if (
      legal &&
      contactName &&
      (isEmptyValue(data.legal_name) ? contactParts !== '' || nameKey(contactName) !== nameKey(targetLegalName) : nameKey(contactName) !== nameKey(targetLegalName))
    ) {
      issues.push({
        field: contactParts ? (isEmptyValue(data.first_name) ? 'last_name' : 'first_name') : 'full_name',
        code: 'names_not_used',
        message: 'Es una persona jurídica: su nombre es la razón social. Los nombres y apellidos de la fila no se cargan.',
        severity: 'warning',
      });
    }
    if (legal && becomes) {
      changes.push(...changeOf('first_name', record.first_name, null, 'text', true), ...changeOf('last_name', record.last_name, null, 'text', true));
    }
    const legalName = chosenValue(row, 'legal_name', scope, { required: legal });
    if (legalName !== undefined) put(changeOf('legal_name', record.legal_name, text(legalName), 'text', true), { legal_name: text(legalName) });
    // `CustomersService.update` takes the legal name away from who stops being a company.
    else if (becomes && person === 'NATURAL' && record.person_type === 'JURIDICA') changes.push(...changeOf('legal_name', record.legal_name, null, 'text', true));
    if (legal && isEmptyValue(legalName) && isEmptyValue(record.legal_name)) error('legal_name', 'missing_legal_name', 'Una persona jurídica necesita su razón social.');

    this.documentPatch(row, record, scope, legal, put, error);
    if (legal && becomes && !('document_type' in dto) && record.document_type && record.document_type !== 'NIT' && !issues.some((i) => i.code === NEEDS_NIT.code)) {
      error(this.deps.document.type, NEEDS_NIT.code, NEEDS_NIT.message);
    }

    const email = chosenValue(row, 'email', scope);
    if (email !== undefined) {
      const value = text(email)?.toLowerCase() ?? null;
      put(changeOf('email', record.email?.toLowerCase(), value, 'text', true), { email: value });
    }
    const phone = chosenValue(row, 'phone', scope);
    if (phone !== undefined) put(changeOf('phone', record.phone, text(phone), 'phone', true), { phone: text(phone) });

    this.consentPatch(data, record, put);
    this.keptNotices(row, record, scope, issues);
    const reactivates = record.state === 'archived';
    if (reactivates) changes.push({ field: 'record_state', before: 'Archivado', after: 'Activo' });
    return { dto, changes, issues, reactivates, address: this.addressPatch(data, record, changes, issues, ctx) };
  }

  private documentPatch(
    row: ImportChosenRow,
    record: CustomerRecord,
    scope: ImportChosenScope,
    legal: boolean,
    put: (found: ImportExistingChange[], values: Record<string, unknown>) => void,
    error: (field: string, code: string, message: string) => void,
  ): void {
    const { data } = row;
    const { type, number, dv } = this.deps.document;
    const written = documentTypeCode(data[type]);
    const cell = chosenValue(row, number, scope, { required: legal });
    if (cell === null) {
      const kind = written ?? (chosenValue(row, type, scope) === null ? null : record.document_type);
      put(
        [
          ...changeOf(number, record.document_number, null, 'text', true),
          ...changeOf(dv, record.verification_digit, null, 'text', true),
          ...changeOf(type, record.document_type, kind, 'text', true),
        ],
        { document_type: kind, document_number: null, verification_digit: null },
      );
      return;
    }
    // Without a number, the type and the digit speak of the stored one.
    if (cell === undefined && !(record.document_number && (written || !isEmptyValue(data[dv])))) return;
    const file = this.deps.rowDocument(data);
    const same = cell === undefined || sameDocument(file, { number: record.document_number, type: record.document_type });
    const nextType = written ?? (same ? record.document_type : null) ?? (legal ? 'NIT' : file.type) ?? record.document_type ?? 'CC';
    if (legal && nextType !== 'NIT') {
      error(type, NEEDS_NIT.code, NEEDS_NIT.message);
      return;
    }
    const canonical = canonicalPartyDocument(
      { [type]: nextType, [number]: same ? record.document_number : cell, [dv]: data[dv] },
      this.deps.document,
      'none',
    );
    if (nextType === 'NIT' && canonical.dvMismatch) {
      error(dv, 'nit_dv_mismatch', `El dígito de verificación no corresponde al NIT ${canonical.number}: debería ser ${canonical.expectedDv}.`);
      return;
    }
    const digit = nextType === 'NIT' ? canonical.expectedDv : null;
    // The stored number stays as it is written there; a stored NIT without its digit gets it only when the file writes one.
    const keepsDigit = same && nextType === record.document_type && isEmptyValue(data[dv]);
    const found = [
      ...changeOf(type, record.document_type, nextType),
      ...(same ? [] : changeOf(number, record.document_number, canonical.number)),
      ...(keepsDigit ? [] : changeOf(dv, record.verification_digit, digit, 'text', true)),
    ];
    if (found.length === 0) return;
    put(found, { document_type: nextType, document_number: canonical.number, verification_digit: digit });
  }

  private consentPatch(data: Record<string, unknown>, record: CustomerRecord, put: (found: ImportExistingChange[], values: Record<string, unknown>) => void): void {
    const [link] = record.store_users;
    for (const field of ['contact_consent', 'smart_ads_consent'] as const) {
      const value = parseConsentCell(data[field]);
      if (value === undefined || !link) continue;
      const asked = changesFromPermissions({ [field]: value });
      const kinds = CONSENT_KINDS.filter((kind) => asked[kind] !== undefined);
      if (kinds.every((kind) => link[CONSENT_COLUMNS[kind]] === asked[kind])) continue;
      const now = [...new Set(kinds.map((kind) => link[CONSENT_COLUMNS[kind]]))];
      const before = now.length > 1 ? 'Solo algunos canales' : now[0] === 'opted_in' ? 'Sí' : now[0] === 'opted_out' ? 'No' : null;
      put([{ field, before, after: value ? 'Sí' : 'No' }], { [field]: value });
    }
  }

  /** What «Reemplazar» does not clear although its cell comes empty: the person has to know. */
  private keptNotices(row: ImportChosenRow, record: CustomerRecord, scope: ImportChosenScope, issues: ImportRowIssue[]): void {
    const keep = (field: string, code: string, message: string) => issues.push({ field, code, message, severity: 'warning' });
    if (record.addresses.length > 0 && chosenValue(row, 'address_line_1', scope) === null) {
      keep('address_line_1', 'address_kept', 'La celda viene vacía, pero la dirección del cliente no se borra desde aquí. Quítala en su ficha.');
    }
    const [link] = record.store_users;
    for (const field of ['contact_consent', 'smart_ads_consent'] as const) {
      if (!link || chosenValue(row, field, scope) !== null) continue;
      const kinds = CONSENT_KINDS.filter((kind) => changesFromPermissions({ [field]: true })[kind] !== undefined);
      if (kinds.some((kind) => link[CONSENT_COLUMNS[kind]] === 'opted_in' || link[CONSENT_COLUMNS[kind]] === 'opted_out')) {
        keep(field, 'consent_kept', 'La celda viene vacía: el permiso del cliente queda como está. Escribe «Sí» o «No» para cambiarlo.');
      }
    }
  }

  /** The address of the row, when the customer does not have it yet. */
  private addressPatch(
    data: Record<string, unknown>,
    record: CustomerRecord,
    changes: ImportExistingChange[],
    issues: ImportRowIssue[],
    ctx: ApplyCtx,
  ): CustomerPatch['address'] {
    const line = text(data.address_line_1);
    const city = text(data.city);
    const differs = (saved: CustomerRecord['addresses'][number], more: [unknown, unknown][] = []) =>
      [
        ...more,
        [data.address_line_2, saved.address_line2],
        [data.state, saved.state_province],
        [data.municipality_code, saved.municipality_code],
        [data.location_name, saved.label],
      ].some(([file, stored]) => !isEmptyValue(file) && nameKey(file) !== nameKey(stored));
    if (!line) {
      // What an address of the customer already says is not lost.
      if (hasIncompleteAddress(data, CUSTOMER_ADDRESS) && !record.addresses.some((saved) => !differs(saved, [[city, saved.city]]))) {
        issues.push(incompleteAddressIssue(data, CUSTOMER_ADDRESS, record.addresses.length > 0));
      }
      return null;
    }
    if (!city) {
      issues.push(incompleteAddressIssue(data, CUSTOMER_ADDRESS, record.addresses.length > 0));
      return null;
    }
    const municipality = text(data.municipality_code);
    if (municipality && !findDianMunicipality(municipality)) {
      issues.push({ field: 'municipality_code', code: 'invalid_municipality', message: `El código DANE «${municipality}» no corresponde a ningún municipio.`, severity: 'error' });
      return null;
    }
    const saved = record.addresses.find((a) => nameKey(a.address_line1) === nameKey(line) && nameKey(a.city) === nameKey(city));
    if (saved) {
      if (differs(saved)) {
        issues.push({
          field: 'address_line_1',
          code: 'address_kept',
          message: 'El cliente ya tiene esa dirección: su complemento y departamento no se cambian. Edítalos en su ficha.',
          severity: 'warning',
        });
      }
      return null;
    }
    changes.push({ field: 'address_line_1', before: null, after: `${line}, ${city}` });
    if (record.addresses.length > 0) {
      issues.push({ field: 'address_line_1', code: 'address_added', message: 'Se agrega como otra dirección del cliente: las que ya tiene se conservan.', severity: 'warning' });
    }
    return {
      store_id: ctx.snapshot.store_id,
      user_id: record.id,
      type: 'shipping',
      is_primary: record.addresses.length === 0,
      address_line1: line,
      address_line2: text(data.address_line_2),
      city,
      state_province: text(data.state),
      country_code: countryCodeOf(text(data.country)) ?? 'CO',
      municipality_code: municipality,
      label: text(data.location_name),
    };
  }
}
