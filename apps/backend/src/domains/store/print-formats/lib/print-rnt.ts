/**
 * QUI-1441 — RNT (Registro Nacional de Turismo) printed under the NIT.
 *
 * One value per store, `settings.hospitality.rnt_number`, shared by Hotelería
 * and the legal information of the store. It only exists on paper and PDF: the
 * XML sent to the DIAN never carries it.
 */
import type { PrintFormatDefinition } from '../interfaces/print-format.interface';
import type { StandardPrintDataModel } from '../interfaces/standard-print-data.model';
import { RntSettings, storeRnt } from '../../hospitality/compliance/rnt';

/** Field id of the RNT in the header sections. */
export const RNT_FIELD_ID = 'f_rnt';

/** Sale tickets, orders, invoices and notes: the only formats that print it. */
export const RNT_PRINT_FORMATS: ReadonlySet<string> = new Set([
  'pos_sale_ticket',
  'sales_order_invoice',
  'pos_electronic_invoice',
  'fiscal_electronic_invoice',
  'credit_note',
  'fiscal_credit_note',
]);

const HEADER_SECTION_TYPES: ReadonlySet<string> = new Set(['header', 'fiscal_header']);

/** "RNT" typed as part of the number: every print already puts it in front. */
export const TYPED_RNT_PREFIX = /^RNT[\s:.#-]*/i;

/** RNT to print from a `store_settings.settings` JSON; `null` when the store has none. */
export function rntFromSettings(settings: unknown): string | null {
  const rnt = storeRnt((settings as { hospitality?: RntSettings } | null | undefined)?.hospitality);
  return rnt?.replace(TYPED_RNT_PREFIX, '') || null;
}

/** The print data with the store's current RNT, or without any when it has none. */
export function withStoreRnt(data: StandardPrintDataModel, rnt: string | null): StandardPrintDataModel {
  if (!data?.store || (!rnt && data.store.rnt === undefined)) return data;
  const { rnt: _previous, ...store } = data.store;
  return { ...data, store: rnt ? { ...store, rnt } : store };
}

/**
 * Whether a print of this template shows the RNT: a hand-made design only does
 * when it asks for `{{store.rnt}}`, the rest unless it is turned off.
 */
export function printsRnt(definition: Pick<PrintFormatDefinition, 'sections' | 'custom_template'>): boolean {
  const design = definition.custom_template?.trim();
  return design ? design.includes('store.rnt') : !isRntTurnedOff(definition);
}

/** The owner turned the RNT off in this template. On unless it says otherwise. */
export function isRntTurnedOff(definition: Pick<PrintFormatDefinition, 'sections'> | null | undefined): boolean {
  const sections = Array.isArray(definition?.sections) ? definition.sections : [];
  return sections.some(
    (section) =>
      HEADER_SECTION_TYPES.has(section?.type) &&
      (section.fields ?? []).some((field) => field?.id === RNT_FIELD_ID && field.enabled === false),
  );
}
