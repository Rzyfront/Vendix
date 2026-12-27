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
const ESTABLISHMENT_TYPES = [
  'store_physical',
  'branch_office',
  'billing',
] as const;
const TYPE_ORDER: readonly string[] = ESTABLISHMENT_TYPES;
const rank = (row: EstablishmentAddressRow): number =>
  TYPE_ORDER.indexOf(String(row.type));

/**
 * Direcciones de la tienda que pueden ser el establecimiento. Sin `user_id`: los
 * clientes guardan la suya con el mismo `store_id`.
 */
export const ESTABLISHMENT_ADDRESS_WHERE = {
  user_id: null,
  type: { in: [...ESTABLISHMENT_TYPES] },
};

/**
 * Para el papel, que también usa la principal cuando cada tienda tiene su NIT.
 * Deja fuera los envíos: cada domicilio a un comprador sin cuenta guarda una
 * fila con la tienda, y traerlas todas en cada impresión no tiene límite.
 */
export const PRINTED_STORE_ADDRESS_WHERE = {
  user_id: null,
  NOT: { type: 'shipping' as const, is_primary: false },
};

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
 * Otras formas de escribir el departamento. Solo las que no admiten dos
 * lecturas; el resto se compara con la lista de la DIAN.
 */
const DEPARTMENT_ALIASES: Readonly<Record<string, string>> = {
  'bogota d c': '11',
  'bogota dc': '11',
  'santafe de bogota': '11',
  'distrito capital': '11',
  'd c': '11',
  dc: '11',
  valle: '76',
  guajira: '44',
  'norte santander': '54',
  'san andres': '88',
  'archipielago de san andres providencia y santa catalina': '88',
  'san andres providencia y santa catalina': '88',
};

const BOGOTA = '11001';
const BOGOTA_NAMES: ReadonlySet<string> = new Set([
  'bogota',
  'bogota d c',
  'bogota dc',
  'bogota distrito capital',
  'santafe de bogota',
  'santa fe de bogota',
]);

/**
 * Nombre de uso diario → código DANE, dentro de su departamento. Lista cerrada
 * a propósito: buscar por parecido declararía un municipio equivocado (en
 * Bolívar, «Bolívar» se parece a «El Carmen de Bolívar»).
 */
const CITY_ALIASES: Readonly<Record<string, string>> = {
  '05:carmen de viboral': '05148',
  '13:cartagena': '13001',
  '13:carmen de bolivar': '13244',
  '13:mompox': '13468',
  '25:ubate': '25843',
  '52:tumaco': '52835',
  '52:san juan de pasto': '52001',
  '54:cucuta': '54001',
  '68:carmen de chucuri': '68235',
  '70:since': '70742',
  '73:mariquita': '73443',
  '76:buga': '76111',
  '76:santiago de cali': '76001',
};

/**
 * Municipio por lo que escribió la persona. Crear o editar la tienda no guarda
 * el código, así que «Bogotá / Cundinamarca» (el ejemplo del formulario) tiene
 * que bastar. `null` si no se reconoce: nunca se adivina.
 */
function findMunicipalityAsWritten(
  city: string | null | undefined,
  department: string | null | undefined,
): DianMunicipality | null {
  const city_key = normalize(city ?? '');
  const department_key = normalize(department ?? '');
  const department_code =
    findDianDepartmentCodeByName(department) ??
    DEPARTMENT_ALIASES[department_key];
  // Bogotá no se repite en el país, pero sí se escribe con Cundinamarca o sin
  // departamento. Con cualquier otro, la dirección se contradice.
  if (
    BOGOTA_NAMES.has(city_key) &&
    (!department_key || department_code === '11' || department_code === '25')
  ) {
    return findDianMunicipality(BOGOTA);
  }
  return (
    findDianMunicipalityByName(city, department_code) ??
    findDianMunicipality(CITY_ALIASES[`${department_code}:${city_key}`])
  );
}

/**
 * Editar la tienda cambia la ciudad escrita pero no `municipality_code`, así
 * que el código puede ser el de la ciudad anterior. Manda la ciudad escrita; el
 * código solo vale si no la contradice.
 */
function resolveMunicipality(
  row: EstablishmentAddressRow,
): DianMunicipality | null {
  const by_name = findMunicipalityAsWritten(row.city, row.state_province);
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

/** Direcciones con calle y en Colombia, en el orden en que se prefieren. */
function declarableRows(
  rows: EstablishmentAddressRow[] | null | undefined,
): EstablishmentAddressRow[] {
  return (rows ?? [])
    .filter(
      (row) =>
        rank(row) >= 0 &&
        (row.address_line1 ?? '').trim() !== '' &&
        isColombia(row.country_code),
    )
    .sort(
      (a, b) =>
        rank(a) - rank(b) ||
        Number(b.is_primary ?? false) - Number(a.is_primary ?? false) ||
        (a.id ?? 0) - (b.id ?? 0),
    );
}

/**
 * Ciudad escrita que no se reconoce, para decir qué corregir. `null` si hay una
 * dirección que se puede declarar o si lo que falta es la calle o la ciudad.
 */
export function findUnrecognizedCity(
  rows: EstablishmentAddressRow[] | null | undefined,
): string | null {
  if (pickEstablishmentAddress(rows)) return null;
  for (const row of declarableRows(rows)) {
    const city = (row.city ?? '').trim();
    if (city) return city;
  }
  return null;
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
 * Las filas deben venir filtradas con `ESTABLISHMENT_ADDRESS_WHERE` o
 * `PRINTED_STORE_ADDRESS_WHERE`.
 */
export function pickEstablishmentAddress(
  rows: EstablishmentAddressRow[] | null | undefined,
): EstablishmentAddress | null {
  for (const row of declarableRows(rows)) {
    const address_line = (row.address_line1 ?? '').trim();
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
