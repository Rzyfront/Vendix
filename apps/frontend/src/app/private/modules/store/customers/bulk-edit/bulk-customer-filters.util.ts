/**
 * QUI-1411 — filtros para encontrar cualquier grupo de clientes, con la misma
 * experiencia de las ediciones masivas de productos (QUI-1410).
 *
 * Módulo puro: qué filtros hay, qué valor tienen y cómo se ven al estar activos.
 */
import type { SelectorOption } from '../../../../../shared/components/index';
import { DOCUMENT_TYPES } from '../../../../../shared/constants/document-types';
import { TAX_REGIMES } from '../../../../../shared/constants/tax-regime.constants';
import { CRM_SOURCE_LABELS } from '../crm/shared/crm.utils';
import {
  EMPTY_BULK_CUSTOMER_FILTERS,
  type BulkCustomerFilters,
  type BulkCustomerOptions,
  type BulkFilterMatch,
} from './bulk-edit-customers.interface';
import {
  CUSTOMER_STATE_LABELS,
  PERSON_TYPE_OPTIONS,
} from './bulk-editable-customer-fields.constant';

/** «Sin tarifa», «Sin canal»… dentro de su filtro. */
export const WITHOUT_VALUE = 'none';

/** Listas de la tienda con las que se arman los filtros. */
export interface BulkCustomerFilterCatalogs {
  segments: readonly SelectorOption[];
  tags: readonly SelectorOption[];
  priceTiers: readonly SelectorOption[];
  cities: readonly SelectorOption[];
  stateProvinces: readonly SelectorOption[];
  canFilterDebt: boolean;
  canFilterCredit: boolean;
}

export const EMPTY_BULK_CUSTOMER_FILTER_CATALOGS: BulkCustomerFilterCatalogs = {
  segments: [],
  tags: [],
  priceTiers: [],
  cities: [],
  stateProvinces: [],
  canFilterDebt: false,
  canFilterCredit: false,
};

type CatalogKey = Exclude<
  keyof BulkCustomerFilterCatalogs,
  'canFilterDebt' | 'canFilterCredit'
>;
type TextListKey =
  | 'state'
  | 'person_type'
  | 'tax_regime'
  | 'document_type'
  | 'source'
  | 'missing'
  | 'city'
  | 'state_province';
type IdListKey = 'segment_ids' | 'tag_ids' | 'price_tier_id';
type YesNoKey = 'has_purchases' | 'has_debt' | 'has_credit';
type MatchKey = 'segment_match' | 'tag_match' | 'city_match' | 'missing_match';

interface FilterDefBase {
  label: string;
  /** Siempre a la vista en computador; los demás van en «Más filtros». */
  primary?: boolean;
}
export type BulkCustomerFilterDef =
  | (FilterDefBase & {
      kind: 'list';
      key: TextListKey | IdListKey;
      placeholder: string;
      /** Opciones fijas, o el nombre de la lista de la tienda. */
      options: readonly SelectorOption[] | CatalogKey;
      /** «Todos» solo existe donde un cliente puede tener varios valores. */
      match?: MatchKey;
    })
  | (FilterDefBase & {
      kind: 'yes-no';
      key: YesNoKey;
      placeholder: string;
      yes: string;
      no: string;
      visible?: 'canFilterDebt' | 'canFilterCredit';
    })
  | (FilterDefBase & {
      kind: 'dates';
      key: 'created' | 'last_purchase';
      from: 'created_from' | 'last_purchase_from';
      to: 'created_to' | 'last_purchase_to';
    })
  | (FilterDefBase & { kind: 'amount'; key: 'spent' });

const without = (label: string): SelectorOption => ({
  value: WITHOUT_VALUE,
  label,
});

export const BULK_CUSTOMER_FILTER_DEFS: readonly BulkCustomerFilterDef[] = [
  {
    kind: 'list',
    key: 'state',
    label: 'Estado',
    placeholder: 'Todos los estados',
    primary: true,
    options: Object.entries(CUSTOMER_STATE_LABELS).map(([value, label]) => ({
      value,
      label,
    })),
  },
  {
    kind: 'list',
    key: 'segment_ids',
    match: 'segment_match',
    label: 'Segmentos',
    placeholder: 'Todos los segmentos',
    primary: true,
    options: 'segments',
  },
  {
    kind: 'list',
    key: 'tag_ids',
    match: 'tag_match',
    label: 'Etiquetas',
    placeholder: 'Todas las etiquetas',
    primary: true,
    options: 'tags',
  },
  {
    kind: 'list',
    key: 'price_tier_id',
    label: 'Tarifas',
    placeholder: 'Todas las tarifas',
    primary: true,
    options: 'priceTiers',
  },
  {
    kind: 'list',
    key: 'state_province',
    label: 'Departamento',
    placeholder: 'Todos los departamentos',
    primary: true,
    options: 'stateProvinces',
  },
  {
    kind: 'list',
    key: 'city',
    match: 'city_match',
    label: 'Ciudad',
    placeholder: 'Todas las ciudades',
    primary: true,
    options: 'cities',
  },
  {
    kind: 'dates',
    key: 'created',
    from: 'created_from',
    to: 'created_to',
    label: 'Fecha de alta',
    primary: true,
  },
  {
    kind: 'list',
    key: 'person_type',
    label: 'Tipo de persona',
    placeholder: 'Cualquier tipo',
    options: [...PERSON_TYPE_OPTIONS, without('Sin definir')],
  },
  {
    kind: 'list',
    key: 'tax_regime',
    label: 'Régimen',
    placeholder: 'Cualquier régimen',
    options: [
      ...TAX_REGIMES.map(({ value, label }) => ({ value, label })),
      without('Sin definir'),
    ],
  },
  {
    kind: 'list',
    key: 'document_type',
    label: 'Tipo de documento',
    placeholder: 'Cualquier documento',
    options: DOCUMENT_TYPES.map(({ code, label }) => ({ value: code, label })),
  },
  {
    kind: 'list',
    key: 'source',
    label: 'Canal por el que llegó',
    placeholder: 'Cualquier canal',
    options: [
      ...Object.entries(CRM_SOURCE_LABELS).map(([value, label]) => ({
        value,
        label,
      })),
      without('Sin canal'),
    ],
  },
  {
    kind: 'list',
    key: 'missing',
    match: 'missing_match',
    label: 'Le falta',
    placeholder: 'Correo, teléfono o documento',
    options: [
      { value: 'email', label: 'Correo' },
      { value: 'phone', label: 'Teléfono' },
      { value: 'document', label: 'Documento' },
    ],
  },
  {
    kind: 'yes-no',
    key: 'has_purchases',
    label: 'Compras',
    placeholder: 'Con y sin compras',
    yes: 'Ha comprado',
    no: 'Nunca ha comprado',
  },
  {
    kind: 'yes-no',
    key: 'has_debt',
    label: 'Deuda',
    placeholder: 'Con y sin deuda',
    yes: 'Debe',
    no: 'No debe',
    visible: 'canFilterDebt',
  },
  {
    kind: 'yes-no',
    key: 'has_credit',
    label: 'Saldo a favor',
    placeholder: 'Con y sin saldo a favor',
    yes: 'Tiene saldo a favor',
    no: 'Sin saldo a favor',
    visible: 'canFilterCredit',
  },
  {
    kind: 'dates',
    key: 'last_purchase',
    from: 'last_purchase_from',
    to: 'last_purchase_to',
    label: 'Última compra',
  },
  { kind: 'amount', key: 'spent', label: 'Cuánto ha comprado' },
];

export type BulkFilterValue = string | number;

/** Filtros que esta persona puede usar en esta tienda. */
export function visibleCustomerFilterDefs(
  catalogs: BulkCustomerFilterCatalogs,
): readonly BulkCustomerFilterDef[] {
  return BULK_CUSTOMER_FILTER_DEFS.filter(
    (def) => def.kind !== 'yes-no' || !def.visible || catalogs[def.visible],
  );
}

/** Opciones que se ofrecen en un filtro de lista o de sí/no. */
export function customerFilterOptions(
  def: BulkCustomerFilterDef,
  catalogs: BulkCustomerFilterCatalogs,
): SelectorOption[] {
  if (def.kind === 'yes-no') {
    return [
      { value: 'yes', label: def.yes },
      { value: 'no', label: def.no },
    ];
  }
  if (def.kind !== 'list') return [];
  const options =
    typeof def.options === 'string' ? catalogs[def.options] : def.options;
  return [
    ...(def.key === 'price_tier_id' ? [without('Sin tarifa')] : []),
    ...options.map(({ value, label }) => ({ value, label })),
  ];
}

/** Valores elegidos en un filtro de lista o de sí/no. */
export function customerFilterValues(
  filters: BulkCustomerFilters,
  def: BulkCustomerFilterDef,
): BulkFilterValue[] {
  if (def.kind === 'yes-no') {
    const value = filters[def.key];
    return value === null ? [] : [value ? 'yes' : 'no'];
  }
  if (def.kind !== 'list') return [];
  return [
    ...(def.key === 'price_tier_id' && filters.without_price_tier
      ? [WITHOUT_VALUE]
      : []),
    ...filters[def.key],
  ];
}

/** Copia de los filtros con esos valores en uno de ellos. */
export function withCustomerFilterValues(
  filters: BulkCustomerFilters,
  def: BulkCustomerFilterDef,
  values: readonly BulkFilterValue[],
): BulkCustomerFilters {
  if (def.kind === 'yes-no') {
    return {
      ...filters,
      [def.key]: values.length === 0 ? null : values[0] === 'yes',
    };
  }
  if (def.kind !== 'list') return filters;
  switch (def.key) {
    case 'price_tier_id':
      return {
        ...filters,
        price_tier_id: values.filter((v) => v !== WITHOUT_VALUE).map(Number),
        without_price_tier: values.includes(WITHOUT_VALUE),
      };
    case 'segment_ids':
    case 'tag_ids':
      return { ...filters, [def.key]: values.map(Number) };
    default:
      return { ...filters, [def.key]: values.map(String) };
  }
}

/** Alguno / todos, solo cuando hay más de un valor que combinar. */
export function customerFilterMatch(
  filters: BulkCustomerFilters,
  def: BulkCustomerFilterDef,
): BulkFilterMatch | null {
  return def.kind === 'list' && def.match && filters[def.key].length > 1
    ? filters[def.match]
    : null;
}

/** Un filtro activo, para mostrarlo y quitarlo con un toque. */
export interface ActiveCustomerFilter {
  id: string;
  label: string;
  /** Los filtros que quedan al quitarlo. */
  remaining: BulkCustomerFilters;
}

export function activeCustomerFilters(
  filters: BulkCustomerFilters,
  catalogs: BulkCustomerFilterCatalogs,
  formatMoney: (amount: number) => string,
): ActiveCustomerFilter[] {
  return BULK_CUSTOMER_FILTER_DEFS.flatMap((def): ActiveCustomerFilter[] => {
    if (def.kind === 'dates') {
      const ends = [
        { key: def.from, word: 'desde' },
        { key: def.to, word: 'hasta' },
      ];
      return ends
        .filter(({ key }) => filters[key])
        .map(({ key, word }) => ({
          id: key,
          label: `${def.label} ${word}: ${formatFilterDate(filters[key])}`,
          remaining: { ...filters, [key]: '' },
        }));
    }
    if (def.kind === 'amount') {
      const { spent_min: min, spent_max: max } = filters;
      return [
        ...(min !== null
          ? [
              {
                id: 'spent_min',
                label: `Ha comprado desde ${formatMoney(min)}`,
                remaining: { ...filters, spent_min: null },
              },
            ]
          : []),
        ...(max !== null
          ? [
              {
                id: 'spent_max',
                label: `Ha comprado hasta ${formatMoney(max)}`,
                remaining: { ...filters, spent_max: null },
              },
            ]
          : []),
      ];
    }
    const options = customerFilterOptions(def, catalogs);
    const values = customerFilterValues(filters, def);
    const all = customerFilterMatch(filters, def) === 'all';
    return values.map((value) => {
      const name =
        options.find((option) => String(option.value) === String(value))
          ?.label ?? String(value);
      return {
        id: `${def.key}:${value}`,
        label:
          def.kind === 'yes-no'
            ? name
            : `${def.label}${all ? ' (todos)' : ''}: ${name}`,
        remaining: withCustomerFilterValues(
          filters,
          def,
          values.filter((other) => other !== value),
        ),
      };
    });
  });
}

/** Sin filtros; la búsqueda por texto tiene su propio campo y no se toca. */
export function clearedCustomerFilters(
  filters: BulkCustomerFilters,
): BulkCustomerFilters {
  return { ...EMPTY_BULK_CUSTOMER_FILTERS, search: filters.search };
}

/** Listas de la tienda → opciones de los filtros. */
export function customerFilterCatalogs(
  options: BulkCustomerOptions,
  priceTiers: readonly SelectorOption[],
): BulkCustomerFilterCatalogs {
  const names = (values: readonly string[]) =>
    values.map((value) => ({ value, label: value }));
  const byId = (items: readonly { id: number; name: string }[]) =>
    items.map(({ id, name }) => ({ value: id, label: name }));
  return {
    segments: byId(options.segments),
    tags: byId(options.tags),
    priceTiers,
    cities: names(options.cities),
    stateProvinces: names(options.state_provinces),
    canFilterDebt: options.can_filter_debt,
    canFilterCredit: options.can_filter_credit,
  };
}

/** `2026-11-25` → `25/11/2026`; con hora elegida, `25/11/2026 08:00`. */
function formatFilterDate(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}:\d{2}))?/.exec(value);
  if (!match) return value;
  return `${match[3]}/${match[2]}/${match[1]}${match[4] ? ` ${match[4]}` : ''}`;
}
