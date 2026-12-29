import { normalizeNit } from '@common/utils/nit.util';
import {
  AcquirerAddressCandidate,
  resolveAcquirerAddress,
} from '../../invoicing/providers/dian-direct/acquirer-address.resolver';

/** Fila de `addresses` que entra a la cascada del adquiriente. */
export interface AcquirerAddressRow {
  address_line1: string;
  address_line2: string | null;
  city: string;
  state_province: string | null;
  country_code: string;
  postal_code: string | null;
  municipality_code: string | null;
  type: string;
}

/** Lo que se le exige a una organización para facturarle. */
export interface AcquirerFiscalRow {
  tax_id: string | null;
  document_type: string | null;
  legal_name: string | null;
  email: string | null;
  addresses: AcquirerAddressRow[];
}

/** Nombre en pantalla de cada dato que devuelve `missingAcquirerData`. */
export const ACQUIRER_DATA_LABELS: Record<string, string> = {
  organization: 'la organización',
  tax_id: 'el NIT o documento',
  verification_digit: 'el dígito de verificación',
  legal_name: 'la razón social',
  email: 'el correo',
  billing_address: 'la dirección',
  'billing_address.municipality_code': 'el municipio de la dirección',
};

/**
 * Fila de `addresses` → candidato de la cascada.
 *
 * Existe porque los dos contratos NO comparten nombres: la tabla guarda
 * `address_line1` / `city` / `municipality_code`, y el resolvedor lee
 * `address_line` / `city_name` / `city_code`. Un `as AcquirerAddressCandidate`
 * sobre la fila cruda compila y deja los TRES campos en `undefined`: la cascada
 * descarta cada fila y toda organización queda sin dirección.
 */
export function acquirerAddressCandidates(
  rows: AcquirerAddressRow[],
): AcquirerAddressCandidate[] {
  return rows.map((row) => ({
    type: row.type,
    address_line: [row.address_line1, row.address_line2].filter(Boolean).join(' '),
    city_code: row.municipality_code ?? undefined,
    city_name: row.city,
    // El departamento se DERIVA del municipio, que es su prefijo Divipola.
    // Resolverlo por nombre descartaría una fila con código bueno y
    // departamento mal escrito.
    department_code: row.municipality_code
      ? row.municipality_code.slice(0, 2)
      : undefined,
    department_name: row.state_province ?? undefined,
    country_code: row.country_code,
    postal_code: row.postal_code ?? undefined,
  }));
}

/**
 * Fields DIAN needs from the adquiriente that Vendix cannot invent, as a list
 * of what is missing (empty = complete).
 *
 * The ONE rule: the emission asks it before taking a number, and the AI top-up
 * asks it before charging. With two copies a store can pay for something whose
 * invoice then never comes out.
 *
 * `person_type` and `document_type` are NOT required: the UBL builder derives
 * both from the NIT when absent, and that derivation is correct for the only
 * two shapes a paying organization can take.
 */
export function missingAcquirerData(org: AcquirerFiscalRow | null): string[] {
  if (!org) return ['organization'];
  const missing: string[] = [];

  const { number, dv } = normalizeNit(org.tax_id);
  if (!number) missing.push('tax_id');
  // A NIT without its DV cannot fill CompanyID/@schemeID. Other document
  // types (CC, CE) legitimately have no DV, so only demand it for NIT.
  const documentType = org.document_type ?? (org.tax_id ? '31' : null);
  if (documentType === '31' && !dv) missing.push('verification_digit');
  if (!org.legal_name?.trim()) missing.push('legal_name');
  if (!org.email?.trim()) missing.push('email');

  // LA MISMA cascada que va a emitir. Se pregunta ANTES de asignar el
  // consecutivo, porque un documento sin dirección de adquiriente lo quema
  // igual: la DIAN lo rechaza para un adquiriente con NIT.
  //
  // La cascada exige que la dirección sea EMITIBLE (`canEmitAddress`), y para
  // una dirección colombiana eso significa municipio de la lista DANE. No se
  // relaja: emitir es estricto —el papel se va con el cliente y no se
  // retracta—, al contrario de la LECTURA del perfil de checkout, que sí
  // devuelve la fila cruda para que el tenant complete lo que falta.
  const rows = org.addresses ?? [];
  if (rows.length === 0) {
    missing.push('billing_address');
  } else if (
    !resolveAcquirerAddress({
      candidates: acquirerAddressCandidates(rows),
      store_address: null,
    })
  ) {
    // Hay direcciones, pero NINGUNA es emitible. Para una dirección
    // colombiana la única causa es el municipio DANE, que es también lo único
    // que el tenant puede corregir.
    missing.push('billing_address.municipality_code');
  }
  return missing;
}
