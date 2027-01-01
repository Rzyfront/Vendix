import { Prisma } from '@prisma/client';
import { countryCodeOf } from '@common/utils/country-code.util';
import { changedSincePreview, type ChosenRowsWriter, type ChosenUnitPlan } from '../../apply/import-chosen-rows';
import type { ImportApplyRowEffect, ImportApplyRowResult } from '../../apply/import-apply.types';
import { importScopedExecuteRaw, importScopedSql, tenantSql } from '../../common/import-tenant-sql';
import type { ApplyCtx } from '../../contracts/import-target-handler.types';
import type { ImportRowIssue } from '../../contracts/imports-contract';
import { chosenValue, type ImportChosenRow, type ImportChosenScope } from '../../match/import-existing-choice';
import { editableSupplierSql, partiesWithDocument, readExistingSuppliers, type ExistingRawClient } from '../../match/import-existing.reader';
import { changeOf, documentForms, nameKey, sameDocument, textKey, type ChangeKind, type TypedDocument } from '../../match/import-existing.core';
import type { ImportExistingChange } from '../../match/import-existing.types';
import { computeImportAfterHash } from '../bulk-import-target.adapter';
import { collateralEffect } from '../import-adapter.helpers';
import { canonicalPartyDocument, isEmptyValue, type PartyDocumentFields } from './import-party-document';
import { parseSupplierState } from '../../../bulk-import/handlers/suppliers-bulk-import.handler';
import { ADDRESS_TABLE, incompleteAddressIssue, SUPPLIER_ADDRESS } from './party-existing-address';

/**
 * «Actualizar» and «Reemplazar» over a supplier the store sees (§18.4.3,
 * u6-17). The values of the row are the ones the writer of suppliers makes of
 * it («5.0» days are 5, «Bienes» is `goods`). Another address is a new record
 * the supplier points to: the previous one stays for the undo and for whoever
 * already uses it.
 */

/** Columns the store cannot do without: «Reemplazar» never clears them. */
const REQUIRED = ['name', 'code', 'state', 'supplier_category'] as const;

const OPTIONAL: readonly (readonly [field: string, kind: ChangeKind])[] = [
  ['contact_person', 'text'],
  ['email', 'text'],
  ['phone', 'phone'],
  ['mobile', 'phone'],
  ['website', 'text'],
  ['tax_regime', 'text'],
  ['person_type', 'text'],
  ['payment_terms', 'text'],
  ['currency', 'text'],
  ['lead_time_days', 'number'],
  ['notes', 'text'],
  ['bank_name', 'text'],
  ['bank_account_number', 'text'],
  ['bank_account_type', 'text'],
];

const ADDRESS_FIELDS = ['address_line1', 'address_line2', 'city', 'state_province', 'country_code', 'postal_code'] as const;
type AddressField = (typeof ADDRESS_FIELDS)[number];
type AddressValues = Record<AddressField, string | null>;

const LABELS: Readonly<Record<string, string>> = {
  active: 'Activo',
  inactive: 'Inactivo',
  archived: 'Archivado',
  goods: 'Bienes',
  carrier: 'Transportadora',
  service: 'Servicios',
  savings: 'Ahorros',
  checking: 'Corriente',
};
const label = (value: unknown): unknown => LABELS[String(value)] ?? value;

type SupplierRecord = Record<string, unknown> & { id: number; address_id: number | null; addresses: Record<string, unknown> | null };

interface SupplierPatch {
  data: Record<string, unknown>;
  /** `null`: the supplier ends without an address. Missing: it keeps its own. */
  address?: AddressValues | null;
  reactivates: boolean;
  changes: ImportExistingChange[];
  issues: ImportRowIssue[];
}

interface SupplierUnitPlan extends ChosenUnitPlan {
  record: SupplierRecord;
  patch: SupplierPatch;
}

export interface SuppliersExistingDeps {
  document: PartyDocumentFields;
  tracked: readonly string[];
  documentOf(data: Record<string, unknown>): TypedDocument;
  /** Each row as the writer of suppliers reads it, by row id. */
  normalize(rows: readonly ImportChosenRow[], ctx: ApplyCtx): Promise<Map<number, Record<string, unknown>>>;
}

const text = (value: unknown): string | null => (isEmptyValue(value) ? null : String(value).trim());

export class SuppliersExistingWriter {
  constructor(private readonly deps: SuppliersExistingDeps) {}

  async plan(rows: readonly ImportChosenRow[], scope: ImportChosenScope, ctx: ApplyCtx) {
    const own = rows.filter((row) => row.existing_id);
    const values = await this.deps.normalize(own, ctx);
    const records = await this.read(own.map((row) => row.existing_id as number), ctx);
    return new Map(
      rows.map((row) => {
        const record = records.get(row.existing_id ?? 0);
        const patch = record && this.patchOf(row, record, values.get(row.id) ?? {}, scope);
        return [row.id, { changes: patch?.changes ?? [], issues: patch?.issues ?? [] }];
      }),
    );
  }

  async writer(rows: readonly ImportChosenRow[], scope: ImportChosenScope, ctx: ApplyCtx): Promise<ChosenRowsWriter<SupplierUnitPlan>> {
    const values = await this.deps.normalize(rows, ctx);
    return {
      entity: 'suppliers',
      plan: async ([row]) => {
        const locked = await ctx.tx.$queryRaw<{ id: number }[]>(Prisma.sql`SELECT s."id" FROM "suppliers" s
          WHERE s."id" = ${row.existing_id}::int AND s."organization_id" = ${ctx.snapshot.organization_id}
            AND ${editableSupplierSql(ctx.snapshot)} FOR UPDATE`);
        // Not one this store may edit in Suppliers.
        if (locked.length === 0) return null;
        const record = (await this.read([row.existing_id as number], ctx)).get(row.existing_id as number);
        if (!record) return null;
        const patch = this.patchOf(row, record, values.get(row.id) ?? {}, scope);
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

  private async write(row: ImportChosenRow, record: SupplierRecord, patch: SupplierPatch, ctx: ApplyCtx): Promise<ImportApplyRowResult> {
    const before = this.columnsOf(record);
    const data = { ...patch.data };
    if (data[this.deps.document.number]) await this.noticeTakenDocument(row, record, data, ctx);
    const effects: ImportApplyRowEffect[] = [];
    if (patch.address === null) data.address_id = null;
    if (patch.address) {
      const address = await ctx.tx.addresses.create({
        data: {
          ...patch.address,
          address_line1: patch.address.address_line1 as string,
          city: patch.address.city as string,
          country_code: patch.address.country_code as string,
          organization_id: ctx.snapshot.organization_id,
          store_id: ctx.snapshot.store_id,
        },
      });
      data.address_id = address.id;
      effects.push(collateralEffect(ADDRESS_TABLE, address.id));
    }
    await ctx.tx.suppliers.updateMany({ where: this.where([record.id], ctx), data: { ...data, updated_at: new Date() } });
    const now = (await this.read([record.id], ctx)).get(record.id);
    if (!now) return changedSincePreview(row);
    const after = this.columnsOf(now);
    return {
      row_id: BigInt(row.id),
      status: 'updated',
      entity_id: record.id,
      items: [{ entity: 'suppliers', entity_id: record.id, action: 'updated', before, after, after_hash: computeImportAfterHash(after, Object.keys(before)) }],
      effects,
      ...(patch.reactivates ? { reactivated: true as const } : {}),
    };
  }

  /**
   * Another supplier may have taken the NIT after the preview. Two suppliers
   * with one NIT are allowed, as in the rest of the importer
   * (`tax_id_other_supplier`): the row is loaded and says so.
   */
  private async noticeTakenDocument(row: ImportChosenRow, record: SupplierRecord, data: Record<string, unknown>, ctx: ApplyCtx): Promise<void> {
    const { store_id, organization_id, run_id } = ctx.snapshot;
    const document = this.deps.documentOf({ ...record, ...data });
    const found = await readExistingSuppliers(ctx.tx as unknown as ExistingRawClient, { store_id, organization_id }, {
      codes: [],
      tax_ids: documentForms(document),
      names: [],
    });
    const owner = partiesWithDocument(found.tax_id, document).find((supplier) => supplier.active && supplier.id !== record.id);
    if (!owner) return;
    const issue: ImportRowIssue & { stage: 'apply' } = {
      field: this.deps.document.number,
      code: 'tax_id_other_supplier',
      message: `El documento «${data[this.deps.document.number]}» también es del proveedor «${owner.label}»: los dos quedaron con él. Corrige el que no sea.`,
      severity: 'warning',
      stage: 'apply',
    };
    await importScopedExecuteRaw(
      ctx.tx as never,
      importScopedSql`UPDATE "import_staging_rows" AS s
        SET "errors" = COALESCE(s."errors", '[]'::jsonb) || ${JSON.stringify([issue])}::jsonb
        WHERE s."id" = ${BigInt(row.id)} AND s."run_id" = ${run_id} AND ${tenantSql({ store_id }, 's')}`,
    );
  }

  private where(ids: number[], ctx: ApplyCtx): Prisma.suppliersWhereInput {
    const { store_id, organization_id } = ctx.snapshot;
    return { id: { in: ids }, organization_id, OR: [{ store_id: null }, { store_id }] };
  }

  private async read(ids: number[], ctx: ApplyCtx): Promise<Map<number, SupplierRecord>> {
    if (ids.length === 0) return new Map();
    const found = await ctx.tx.suppliers.findMany({ where: this.where([...new Set(ids)], ctx), include: { addresses: true } });
    return new Map((found as unknown as SupplierRecord[]).map((record) => [record.id, record]));
  }

  private columnsOf(record: SupplierRecord): Record<string, unknown> {
    return Object.fromEntries(this.deps.tracked.map((column) => [column, record[column] ?? null]));
  }

  private patchOf(row: ImportChosenRow, record: SupplierRecord, values: Record<string, unknown>, scope: ImportChosenScope): SupplierPatch {
    const patch: SupplierPatch = { data: {}, reactivates: record.state === 'archived', changes: [], issues: [] };
    const put = (found: ImportExistingChange[], written: Record<string, unknown>) => {
      if (found.length === 0) return;
      patch.changes.push(...found);
      Object.assign(patch.data, written);
    };
    const document = this.deps.documentOf(row.data);
    for (const field of REQUIRED) {
      let next = isEmptyValue(row.data[field]) ? undefined : values[field];
      // A code taken from the NIT identifies the row: it does not rename the supplier.
      if (field === 'code' && next !== undefined && documentForms(document).includes(textKey(next) ?? '')) next = undefined;
      if (field === 'state' && !isEmptyValue(row.data.state) && parseSupplierState(row.data.state) === null) {
        next = undefined;
        patch.issues.push({
          field: 'state',
          code: 'unknown_supplier_state',
          message: `Estado «${String(row.data.state).trim()}» no reconocido: se dejó el estado actual del proveedor. Usa «Activo» o «Inactivo».`,
          severity: 'warning',
        });
      }
      if (field === 'state' && next === undefined && patch.reactivates) next = 'active';
      if (next !== undefined) put(changeOf(field, label(record[field]), label(next)), { [field]: next });
    }
    for (const [field, kind] of OPTIONAL) {
      const written = chosenValue(row, field, scope);
      // A cell the writer cannot read is left out, never clears.
      const next = written === null || written === undefined ? written : values[field];
      const show = field === 'bank_account_type' ? label : (v: unknown) => v;
      if (next !== undefined) put(changeOf(field, show(record[field]), show(next), kind, true), { [field]: next });
    }
    this.documentPatch(row, record, document, scope, put);
    this.addressPatch(row, record, values, scope, patch);
    return patch;
  }

  private documentPatch(
    row: ImportChosenRow,
    record: SupplierRecord,
    file: TypedDocument,
    scope: ImportChosenScope,
    put: (found: ImportExistingChange[], values: Record<string, unknown>) => void,
  ): void {
    const { type, number, dv } = this.deps.document;
    const { data } = row;
    const value = chosenValue(row, number, scope);
    const written = text(data[type])?.toUpperCase() ?? null;
    if (value === null) {
      const kind = written ?? (chosenValue(row, type, scope) === null ? null : record[type]);
      put(
        [
          ...changeOf(number, record[number], null, 'text', true),
          ...changeOf(dv, record[dv], null, 'text', true),
          ...changeOf(type, record[type], kind, 'text', true),
        ],
        { [number]: null, [dv]: null, [type]: kind },
      );
      return;
    }
    if (value === undefined && !(written && record[number])) return;
    const same = value === undefined || sameDocument(file, this.deps.documentOf(record));
    const nextType = written ?? (same ? ((record[type] as string | null) ?? null) : file.type);
    const canonical = canonicalPartyDocument({ [type]: nextType, [number]: same ? record[number] : value, [dv]: same ? null : data[dv] }, this.deps.document, 'nit_when_hyphenated');
    const digit = nextType === 'NIT' ? canonical.expectedDv : same ? record[dv] : text(data[dv]);
    // A NIT stored without its digit gets it only when the file writes one.
    const keepsDigit = same && nextType === record[type] && isEmptyValue(data[dv]);
    put(
      [
        ...changeOf(type, record[type], nextType),
        ...(same ? [] : changeOf(number, record[number], nextType === 'NIT' ? canonical.number : value)),
        ...(keepsDigit ? [] : changeOf(dv, record[dv], digit, 'text', true)),
      ],
      {
        ...(nextType ? { [type]: nextType } : {}),
        ...(same ? {} : { [number]: nextType === 'NIT' ? canonical.number : text(value) }),
        ...(keepsDigit ? {} : { [dv]: digit }),
      },
    );
  }

  private addressPatch(row: ImportChosenRow, record: SupplierRecord, values: Record<string, unknown>, scope: ImportChosenScope, patch: SupplierPatch): void {
    const written = Object.fromEntries(ADDRESS_FIELDS.map((field) => [field, chosenValue(row, field, scope)])) as Record<AddressField, unknown>;
    if (ADDRESS_FIELDS.every((field) => written[field] === undefined)) return;
    const stored = record.addresses;
    const now = (field: AddressField): string | null => text(stored?.[field]);
    const sent = (values.address ?? {}) as Partial<AddressValues>;
    if (this.isPartialAddress(written, now)) {
      patch.issues.push(incompleteAddressIssue(written, SUPPLIER_ADDRESS, !!stored));
      return;
    }
    // The details of an address belong to it: another street starts without them.
    const same = isEmptyValue(written.address_line1) || nameKey(written.address_line1) === nameKey(now('address_line1'));
    const next = Object.fromEntries(
      ADDRESS_FIELDS.map((field) => {
        const value = written[field];
        if (value === undefined) return [field, same ? now(field) : null];
        return [field, value === null ? null : (text(sent[field]) ?? text(value))];
      }),
    ) as AddressValues;
    if (!next.address_line1) {
      if (written.address_line1 !== null || !stored) {
        // Only a department or a postal code, and no address to complete.
        if (ADDRESS_FIELDS.some((field) => !isEmptyValue(written[field]))) patch.issues.push(incompleteAddressIssue(written, SUPPLIER_ADDRESS, !!stored));
        return;
      }
      // «Reemplazar» with an empty address: the supplier ends without one.
      patch.changes.push(...ADDRESS_FIELDS.flatMap((field) => changeOf(field, now(field), null, 'text', true)));
      patch.address = null;
      return;
    }
    next.city ??= now('city');
    next.country_code = countryCodeOf(next.country_code) ?? (next.country_code ?? now('country_code') ?? 'CO').toUpperCase();
    if (!next.city) {
      patch.issues.push(incompleteAddressIssue(written, SUPPLIER_ADDRESS, !!stored));
      return;
    }
    const changes = ADDRESS_FIELDS.flatMap((field) => changeOf(field, now(field), next[field], 'text', true));
    if (changes.length === 0) return;
    patch.changes.push(...changes);
    patch.address = next;
  }

  /**
   * The file brings something of an address without its street. Another city
   * is not put on the stored street, and an empty street does not clear the
   * address when the rest of it is written. The same city, or only details,
   * complete the stored one.
   */
  private isPartialAddress(written: Record<AddressField, unknown>, now: (field: AddressField) => string | null): boolean {
    if (!isEmptyValue(written.address_line1)) return false;
    // «Reemplazar» with the street empty.
    if (written.address_line1 === null) return (['address_line2', 'city', 'state_province', 'country_code', 'postal_code'] as const).some((field) => !isEmptyValue(written[field]));
    return !isEmptyValue(written.city) && (!now('address_line1') || nameKey(written.city) !== nameKey(now('city')));
  }
}
