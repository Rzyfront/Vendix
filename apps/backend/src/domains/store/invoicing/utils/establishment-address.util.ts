import {
  findDianMunicipality,
  findDianMunicipalityByName,
  type DianMunicipality,
} from '../providers/dian-direct/constants/dian-geography';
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

const normalize = (value: string): string =>
  value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

/**
 * Editar la tienda cambia la ciudad escrita pero no `municipality_code`, así
 * que el código puede ser el de la ciudad anterior. Manda la ciudad escrita; el
 * código solo vale si no la contradice.
 */
function resolveMunicipality(
  row: EstablishmentAddressRow,
): DianMunicipality | null {
  const by_name = findDianMunicipalityByName(
    row.city,
    findDianDepartmentCodeByName(row.state_province),
  );
  if (by_name) return by_name;
  const by_code = findDianMunicipality(row.municipality_code);
  const city = normalize(row.city ?? '');
  if (!by_code || !city) return by_code;
  // Sin departamento reconocible: «Bogotá» y «Bogotá, D.C.» son la misma.
  const official = normalize(by_code.name);
  return official === city ||
    official.startsWith(`${city} `) ||
    city.startsWith(`${official} `)
    ? by_code
    : null;
}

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
    const municipality = resolveMunicipality(row);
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

export type PrintableEstablishmentAddress = Pick<
  EstablishmentAddress,
  'address_line' | 'city_name' | 'department_name'
>;

const XML_ENTITIES: Record<string, string> = {
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
  '&amp;': '&',
};

/** Lugar de la venta que declara el documento ya firmado, o `null`. */
export function readSignedSellingAddress(
  xml: string | null | undefined,
): PrintableEstablishmentAddress | null {
  const inside = (source: string | undefined, tag: string) =>
    source
      ?.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`))?.[1]
      .trim();
  const location = inside(
    inside(xml ?? undefined, 'cac:AccountingSupplierParty'),
    'cac:PhysicalLocation',
  );
  const text = (tag: string) =>
    (inside(location, tag) ?? '').replace(
      /&(?:lt|gt|quot|apos|amp);/g,
      (entity) => XML_ENTITIES[entity],
    );
  const address_line = text('cbc:Line');
  if (!address_line) return null;
  return {
    address_line,
    city_name: text('cbc:CityName'),
    department_name: text('cbc:CountrySubentity'),
  };
}

/**
 * Dirección del local para el papel. Un documento ya firmado se imprime con la
 * que se firmó, aunque la tienda se mude o se haya emitido antes de QUI-1451;
 * uno sin firmar, con la que se va a declarar.
 */
export function resolvePrintedSellingAddress(
  signed_xml: string | null | undefined,
  rows: EstablishmentAddressRow[] | null | undefined,
): PrintableEstablishmentAddress | null {
  return readSignedSellingAddress(signed_xml) ?? pickEstablishmentAddress(rows);
}

/** Renglón listo para pantalla o papel: «Calle 1 # 2-3, Yopal, Casanare». */
export function formatEstablishmentAddress(
  address: PrintableEstablishmentAddress | null,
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
