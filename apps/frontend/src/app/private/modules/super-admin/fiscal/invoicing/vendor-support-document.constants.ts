import type { Decimal } from '@money-kernel/decimal';
import {
  dianAmount,
  dianLineExtension,
  toDecimal,
} from '@money-kernel/dian-money';
import type { SelectorOption } from '../../../../../shared/components';
import type {
  VendorSupportClosedDeclaration,
  VendorSupportDocument,
  VendorSupportFiscalOutcome,
} from '../../subscriptions/interfaces/fiscal-billing.interface';
import { formatDateOnly } from './platform-invoicing.constants';

export const COLOMBIA = 'CO';
export const NIT = '31';
export const FOREIGN_NIT = '50';

/**
 * Los que admite la DIAN en un documento soporte: NIT para residentes, los demás
 * para no residentes. Cédula y PPT no están porque los rechaza.
 */
export const VENDOR_DOCUMENT_TYPE_OPTIONS: SelectorOption[] = [
  { value: '31', label: 'NIT' },
  { value: '22', label: 'Cédula de extranjería' },
  { value: '21', label: 'Tarjeta de extranjería' },
  { value: '41', label: 'Pasaporte' },
  { value: '42', label: 'Documento extranjero' },
  { value: '47', label: 'PEP' },
  { value: '50', label: 'NIT de otro país' },
];

/** Con dirección en Colombia no aplica el NIT de otro país, y al revés. */
export const vendorDocumentTypeOptions = (
  in_colombia: boolean,
): SelectorOption[] =>
  VENDOR_DOCUMENT_TYPE_OPTIONS.filter(
    ({ value }) => value !== (in_colombia ? FOREIGN_NIT : NIT),
  );

/**
 * Importe de la línea con la misma función que usa el servidor (trunca al
 * centavo): la pantalla no puede mostrar un valor distinto del que se guarda.
 */
export const supportLineAmount = (item: {
  quantity: number | null;
  unit_price: number | null;
}): Decimal =>
  toDecimal(
    dianLineExtension({
      quantity: String(Number(item.quantity) || 0),
      unit_price: dianAmount(Number(item.unit_price) || 0),
      discount_amount: '0.00',
    }),
  );

export const VAT_RATE_OPTIONS: SelectorOption[] = [
  { value: 0, label: 'Sin IVA (0 %)' },
  { value: 5, label: '5 %' },
  { value: 19, label: '19 %' },
];

/** ISO 3166-1: el proveedor puede estar en cualquier país. */
const COUNTRY_CODES =
  'AD AE AF AG AI AL AM AO AR AT AU AW AZ BA BB BD BE BF BG BH BI BJ BM BN BO BR BS BT BW BY BZ CA CD CF CG CH CI CL CM CN CO CR CU CV CW CY CZ DE DJ DK DM DO DZ EC EE EG ER ES ET FI FJ FM FR GA GB GD GE GH GI GM GN GQ GR GT GW GY HK HN HR HT HU ID IE IL IN IQ IR IS IT JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MG MH MK ML MM MN MO MR MT MU MV MW MX MY MZ NA NE NG NI NL NO NP NR NZ OM PA PE PG PH PK PL PR PS PT PW PY QA RO RS RU RW SA SB SC SD SE SG SI SK SL SM SN SO SR SS ST SV SY SZ TD TG TH TJ TL TM TN TO TR TT TV TW TZ UA UG US UY UZ VA VC VE VG VN VU WS YE ZA ZM ZW'.split(
    ' ',
  );

const countryNames = new Intl.DisplayNames(['es'], { type: 'region' });

export const countryName = (code?: string | null): string =>
  code ? (countryNames.of(code) ?? code) : '—';

export const COUNTRY_OPTIONS: SelectorOption[] = COUNTRY_CODES.map((code) => ({
  value: code,
  label: countryName(code),
})).sort((a, b) => a.label.localeCompare(b.label, 'es'));

export const DOCUMENT_STATUS_LABELS: Record<
  VendorSupportDocument['status'],
  string
> = {
  pending: 'Pendiente',
  approved: 'Aprobado',
  paid: 'Pagado',
  void: 'Anulado',
};

export const DOCUMENT_STATUS_COLORS: Record<string, string> = {
  pending: 'var(--color-warning)',
  approved: 'var(--color-info)',
  paid: 'var(--color-success)',
  void: 'var(--color-text-secondary)',
};

export const FISCAL_OUTCOME_LABELS: Record<VendorSupportFiscalOutcome, string> =
  {
    none: 'Sin enviar',
    accepted: 'Aceptado',
    accepted_test: 'Aceptado (prueba)',
    in_progress: 'Enviando',
    uncertain: 'Por confirmar',
    rejected: 'Rechazado',
    failed: 'No se envió',
    cancelled: 'Anulado',
  };

export const FISCAL_OUTCOME_COLORS: Record<string, string> = {
  none: 'var(--color-text-secondary)',
  accepted: 'var(--color-success)',
  accepted_test: 'var(--color-info)',
  in_progress: 'var(--color-warning)',
  uncertain: 'var(--color-warning)',
  rejected: 'var(--color-error)',
  failed: 'var(--color-error)',
  cancelled: 'var(--color-text-secondary)',
};

/** Mismos nombres que Retenciones y declaraciones. */
const DECLARATION_LABELS: Record<string, string> = {
  vat: 'IVA',
  withholding: 'Retención en la fuente',
  reteiva: 'Retención de IVA',
  reteica: 'Retención de ICA',
  income_tax_precierre: 'Pre-cierre de renta',
};

const declarationNames = (
  declarations: VendorSupportClosedDeclaration[],
): string =>
  [
    ...new Set(
      declarations.map(
        (item) =>
          `${DECLARATION_LABELS[item.declaration_type] ?? 'Declaración'} del ${formatDateOnly(item.period_start)} al ${formatDateOnly(item.period_end)}`,
      ),
    ),
  ].join('; ');

/** Aviso de una nota cuyo mes se declaró sin ella; vacío si no pasa. */
export const missedDeclarationsWarning = (
  issue_date: string,
  declarations: VendorSupportClosedDeclaration[] | undefined,
): string =>
  declarations?.length
    ? `Atención: la fecha de esta nota (${formatDateOnly(issue_date)}) es de un período que ya se declaró sin ella (${declarationNames(declarations)}). Ese valor no se descuenta en ninguna declaración: revisa con tu contador si hay que corregirla.`
    : '';

/** Aviso al anular una compra ya declarada; vacío si no lo está. */
export const closedDeclarationsWarning = (
  declarations: VendorSupportClosedDeclaration[] | undefined,
  change = 'Anularla',
): string => {
  if (!declarations?.length) return '';
  return ` Atención: esta compra ya entró en una declaración aprobada o presentada (${declarationNames(declarations)}). ${change} no cambia esa declaración: revisa con tu contador si hay que corregirla.`;
};

/** Tabla 16.2.4 de la DIAN, sin la anulación, que es de todo el documento. */
export const ADJUSTMENT_CONCEPT_OPTIONS: SelectorOption[] = [
  { value: '1', label: 'Devolución de una parte' },
  { value: '3', label: 'Rebaja o descuento' },
  { value: '4', label: 'Ajuste de precio' },
  { value: '5', label: 'Otra corrección' },
];

/** Por qué el servidor no envió el documento. */
export const SKIPPED_SEND_LABELS: Record<string, string> = {
  vendor_support_fiscal_disabled:
    'La emisión está apagada. Actívala en «Configuración de Emisión» y vuelve a enviar.',
  vendor_support_not_approved: 'Aprueba el documento antes de enviarlo.',
};
