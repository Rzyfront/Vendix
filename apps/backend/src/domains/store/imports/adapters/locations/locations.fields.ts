import type { location_type_enum } from '@prisma/client';
import type { FieldSpec } from '../../contracts/imports-contract';
import { nameKey } from '../../match/import-existing.core';

/** Widths of `inventory_locations` and `addresses`. */
export const LOCATION_NAME_MAX = 255;
export const LOCATION_CODE_MAX = 50;

/** What people call each type of warehouse; the first one is the name Vendix shows. */
const LOCATION_TYPE_WORDS: Readonly<Record<location_type_enum, readonly string[]>> = {
  warehouse: ['bodega', 'almacen', 'deposito', 'principal', 'bodega principal', 'secundaria', 'warehouse'],
  store: ['tienda', 'local', 'punto de venta', 'sucursal', 'sede', 'store'],
  production_area: ['produccion', 'area de produccion', 'zona de produccion', 'taller', 'production area'],
  receiving_area: ['recepcion', 'area de recepcion', 'zona de recepcion', 'recibo', 'receiving area'],
  shipping_area: ['despacho', 'despachos', 'area de despacho', 'zona de despacho', 'area de envio', 'area de envios', 'shipping area'],
  quarantine: ['cuarentena', 'quarantine'],
  damaged_goods: ['averias', 'averiados', 'productos averiados', 'mercancia averiada', 'productos danados', 'dañados', 'danados', 'damaged goods'],
};

const TYPE_BY_WORD: ReadonlyMap<string, location_type_enum> = new Map(
  (Object.entries(LOCATION_TYPE_WORDS) as [location_type_enum, readonly string[]][]).flatMap(([type, words]) =>
    [type.replace(/_/g, ' '), ...words].map((word) => [nameKey(word) as string, type] as const),
  ),
);

/** Type of a cell; `undefined` when it says none Vendix knows. */
export const locationTypeOf = (value: unknown): location_type_enum | undefined =>
  TYPE_BY_WORD.get((nameKey(value) ?? '').replace(/_/g, ' '));

/** Code of a warehouse the file brings without one: its name, as people write codes. */
export function locationCodeOf(name: unknown): string {
  return String(name ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, LOCATION_CODE_MAX)
    .replace(/-+$/, '');
}

export const LOCATIONS_IMPORT_FIELDS: readonly FieldSpec[] = [
  {
    key: 'name',
    label: 'Bodega',
    type: 'string',
    required: true,
    max_length: LOCATION_NAME_MAX,
    synonyms: [
      'nombre bodega', 'nombre de la bodega', 'nombre de bodega', 'bodega', 'bodegas', 'almacen', 'nombre almacen',
      'nombre del almacen', 'nombre', 'ubicacion', 'sede', 'nombre sede', 'nombre de la sede', 'sucursal', 'nombre sucursal', 'warehouse', 'location',
      'warehouse name', 'location name',
    ],
    examples: ['Bodega Norte'],
    description: 'Una bodega que ya tienes con el mismo nombre no se repite: se usa esa.',
  },
  {
    key: 'code',
    label: 'Código',
    type: 'string',
    required: true,
    max_length: LOCATION_CODE_MAX,
    synonyms: [
      'codigo bodega', 'codigo de bodega', 'codigo de la bodega', 'cod bodega', 'codigo almacen', 'codigo del almacen',
      'codigo', 'cod', 'codigo sede', 'warehouse code', 'location code', 'code',
    ],
    examples: ['BOD-NORTE'],
    description: 'No se repite en la tienda. Si falta, se toma del nombre.',
  },
  {
    key: 'type',
    label: 'Tipo de bodega',
    type: 'string',
    required: false,
    max_length: 100,
    synonyms: ['tipo de bodega', 'tipo bodega', 'tipo de almacen', 'tipo almacen', 'tipo de ubicacion', 'tipo', 'warehouse type', 'location type'],
    examples: ['Bodega', 'Tienda', 'Despacho', 'Averías'],
    description: 'Bodega, tienda, producción, recepción, despacho, cuarentena o averías. Si falta, bodega.',
  },
  {
    key: 'address_line1',
    label: 'Dirección',
    type: 'string',
    required: false,
    max_length: 255,
    synonyms: ['direccion', 'direccion bodega', 'direccion de la bodega', 'direccion 1', 'domicilio', 'address', 'address line 1'],
    examples: ['Calle 10 # 5-20'],
    description: 'Se guarda junto con la ciudad.',
  },
  {
    key: 'address_line2',
    label: 'Complemento',
    type: 'string',
    required: false,
    max_length: 255,
    synonyms: ['complemento', 'direccion 2', 'complemento de direccion', 'barrio', 'address line 2'],
    examples: ['Local 3'],
  },
  {
    key: 'city',
    label: 'Ciudad',
    type: 'string',
    required: false,
    max_length: 100,
    synonyms: ['ciudad', 'municipio', 'ciudad bodega', 'city'],
    examples: ['Medellín'],
  },
  {
    key: 'state_province',
    label: 'Departamento',
    type: 'string',
    required: false,
    max_length: 100,
    synonyms: ['departamento', 'estado provincia', 'provincia', 'region', 'state'],
    examples: ['Antioquia'],
  },
  {
    key: 'postal_code',
    label: 'Código postal',
    type: 'string',
    required: false,
    max_length: 20,
    synonyms: ['codigo postal', 'cod postal', 'zip', 'postal code', 'zip code'],
    examples: ['050001'],
  },
  {
    key: 'country_code',
    label: 'País',
    type: 'string',
    required: false,
    max_length: 60,
    synonyms: ['pais', 'codigo pais', 'codigo de pais', 'country', 'country code'],
    examples: ['COL'],
    description: 'Código del país. Si falta, Colombia.',
  },
];
