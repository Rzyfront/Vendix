import { resolveDianMunicipality } from '../providers/dian-direct/constants/dian-geography';
import { findDianDepartmentCodeByName } from '../providers/dian-direct/xml/ubl-common.builder';

/** Columnas de `addresses` que hacen falta para declarar un establecimiento. */
export const ESTABLISHMENT_ADDRESS_SELECT = {
  id: true,
  type: true,
  is_primary: true,
  address_line1: true,
  city: true,
  state_province: true,
  municipality_code: true,
  country_code: true,
  postal_code: true,
  phone_number: true,
} as const;

export interface EstablishmentAddressRow {
  id?: number;
  type?: string | null;
  is_primary?: boolean | null;
  address_line1?: string | null;
  city?: string | null;
  state_province?: string | null;
  municipality_code?: string | null;
  country_code?: string | null;
  postal_code?: string | null;
}

export interface EstablishmentAddress {
  address_line: string;
  city_code: string;
  city_name: string;
  department_code: string;
  department_name: string;
  country_code: 'CO';
  postal_code?: string;
}

/**
 * Primero el local físico, luego la sede y la de facturación. Ningún otro tipo
 * vale: un envío a un comprador sin cuenta también se guarda con la tienda.
 */
const TYPE_ORDER = ['store_physical', 'branch_office', 'billing'];
const rank = (row: EstablishmentAddressRow): number =>
  TYPE_ORDER.indexOf(String(row.type));

const isColombia = (country?: string | null): boolean => {
  const value = (country ?? 'CO').trim().toUpperCase();
  return value === '' || value === 'CO' || value === 'COL';
};

/**
 * QUI-1451 · Dirección de la tienda que vende, para la factura de una
 * organización con un solo NIT. Los datos legales siguen siendo los de la
 * organización; esto es solo el lugar de la venta.
 *
 * Devuelve `null` si ninguna dirección tiene calle y un municipio que la DIAN
 * reconozca. Quien llama conserva entonces la de la organización: una tienda
 * con la dirección a medias no deja de facturar.
 *
 * El XML y las tres impresiones usan ESTA función, para que digan lo mismo.
 * Las filas deben venir filtradas por `user_id: null` (los clientes guardan la
 * suya con el mismo `store_id`).
 */
export function pickEstablishmentAddress(
  rows: EstablishmentAddressRow[] | null | undefined,
): EstablishmentAddress | null {
  const ordered = (rows ?? []).filter((row) => rank(row) >= 0).sort(
    (a, b) =>
      rank(a) - rank(b) ||
      Number(b.is_primary ?? false) - Number(a.is_primary ?? false) ||
      (a.id ?? 0) - (b.id ?? 0),
  );
  for (const row of ordered) {
    const address_line = (row.address_line1 ?? '').trim();
    if (!address_line || !isColombia(row.country_code)) continue;
    const municipality = resolveDianMunicipality({
      city_code: row.municipality_code,
      city_name: row.city,
      department_code: findDianDepartmentCodeByName(
        row.state_province ?? undefined,
      ),
    });
    if (!municipality) continue;
    const postal_code = (row.postal_code ?? '').trim();
    return {
      address_line,
      city_code: municipality.code,
      city_name: municipality.name,
      department_code: municipality.department_code,
      department_name: municipality.department_name,
      country_code: 'CO',
      ...(postal_code ? { postal_code } : {}),
    };
  }
  return null;
}

/** Renglón listo para pantalla o papel: «Calle 1 # 2-3, Yopal, Casanare». */
export function formatEstablishmentAddress(
  address: EstablishmentAddress | null,
): string | null {
  if (!address) return null;
  return [address.address_line, address.city_name, address.department_name]
    .filter(Boolean)
    .join(', ');
}

/** ¿El documento declara el local de venta? El soporte es una compra. */
export function declaresSellingStore(invoice_type?: string | null): boolean {
  return !['support_document', 'support_adjustment_note'].includes(
    invoice_type ?? '',
  );
}
