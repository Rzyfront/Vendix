import type { ImportArchiveState } from '../../services/archive.api';
import { importThousands } from './common';
import { importShortDate } from './history';

interface KindCopy {
  label: string;
  one: string;
  many: string;
  found_one: string;
  found_many: string;
  number: string;
  party: string;
  /** Who a row is of, when it is not a customer. */
  who?: string;
}

/** How the most common types are called here; the rest use the name the server gives them. */
const KINDS: Readonly<Record<string, KindCopy>> = {
  historical_sales: {
    label: 'Ventas',
    one: 'venta',
    many: 'ventas',
    found_one: 'encontrada',
    found_many: 'encontradas',
    number: 'Factura',
    party: 'Cliente',
  },
  purchases_history: {
    label: 'Compras',
    one: 'compra',
    many: 'compras',
    found_one: 'encontrada',
    found_many: 'encontradas',
    number: 'Factura',
    party: 'Proveedor',
    who: 'proveedor',
  },
  payments_history: {
    label: 'Pagos',
    one: 'pago',
    many: 'pagos',
    found_one: 'encontrado',
    found_many: 'encontrados',
    number: 'Recibo',
    party: 'Cliente o proveedor',
  },
  quotes: {
    label: 'Cotizaciones',
    one: 'cotización',
    many: 'cotizaciones',
    found_one: 'encontrada',
    found_many: 'encontradas',
    number: 'Cotización',
    party: 'Cliente',
  },
};

const OTHER: KindCopy = {
  label: '',
  one: 'fila',
  many: 'filas',
  found_one: 'encontrada',
  found_many: 'encontradas',
  number: 'Número',
  party: 'Nombre',
};

export const importArchiveKindCopy = (kind: string): KindCopy => KINDS[kind] ?? OTHER;

const who = (kind: string): string => importArchiveKindCopy(kind).who ?? 'cliente';

/** Names of the systems a file is recognized from; any other is shown without its code. */
const SYSTEMS: Readonly<Record<string, string>> = {
  siigo: 'Siigo',
  alegra: 'Alegra',
  world_office: 'World Office',
  loggro: 'Loggro',
  shopify: 'Shopify',
  square: 'Square',
  woocommerce: 'WooCommerce',
  vendix_template: 'Plantilla de Vendix',
};

const WAYS = { number: 'número', document: 'documento', name: 'nombre', date: 'fecha', month: 'mes', year: 'año' } as const;
type ImportArchiveWay = keyof typeof WAYS;

/** Screen «Datos del sistema anterior» (ODD §18.5). */
export const IMPORT_ARCHIVE_COPY = {
  title: 'Datos del sistema anterior',
  readOnly: 'Solo consulta',
  loading: 'Cargando los datos de tu sistema anterior',
  kindsLabel: 'Tipos de dato',
  lockedKind: 'Necesitas un permiso para ver estos datos',
  lockedSome: 'Hay más datos de este tipo que piden un permiso que no tienes. Pídeselo al dueño del negocio.',
  lockedTitle: 'No tienes permiso para ver estos datos',
  lockedDescription: 'Pídele al dueño del negocio el permiso de Nómina.',
  searchPlaceholder: (kind: string): string => `Número, ${who(kind)}, documento o fecha`,
  searchLabel: (label: string, kind: string): string => `Buscar en ${label}: número, ${who(kind)}, documento o fecha`,
  searching: 'Buscando',
  count: (kind: string, total: number, searched: boolean): string => {
    const copy = importArchiveKindCopy(kind);
    const noun = total === 1 ? copy.one : copy.many;
    const found = searched ? ` ${total === 1 ? copy.found_one : copy.found_many}` : '';
    return `${importThousands(total)} ${noun}${found}`;
  },
  /** How what was typed was looked for: the box does not ask which. */
  readAs: (typed: string, ways: readonly ImportArchiveWay[]): string =>
    `Buscamos «${typed}» por ${ways.map((way) => WAYS[way]).join(', ').replace(/, ([^,]*)$/, ' y $1')}`,
  searchAs: (way: ImportArchiveWay): string => `Buscar por ${WAYS[way]}`,
  colDate: 'Fecha',
  colTotal: 'Total',
  colState: 'Estado',
  none: '—',
  row: (n: number): string => `Fila ${importThousands(n)}`,
  open: (what: string): string => `Ver ${what}`,
  more: 'Ver más',
  moreError: 'No pudimos traer más filas; intenta de nuevo',
  footer: 'No suma en tus reportes ni en la DIAN',
  download: 'Descargar',

  filter: 'Filtrar',
  filterPeriod: (period: string): string => `Filtrar. Fechas: ${period}`,
  allDates: 'Todas las fechas',
  since: (date: string): string => `Desde ${date}`,
  until: (date: string): string => `Hasta ${date}`,
  period: (from: string, to: string): string => (from === to ? from : `${from} a ${to}`),
  filterFrom: 'Desde',
  filterTo: 'Hasta',
  filterMin: 'Total mínimo',
  filterMax: 'Total máximo',
  filterState: 'Qué pasó en Vendix',
  filterAnyState: 'Todo',
  filterDates: 'La fecha «Desde» es posterior a «Hasta»',
  filterTotals: 'El total mínimo es mayor que el máximo',
  apply: 'Aplicar',
  cancel: 'Cancelar',
  clearFilters: 'Quitar filtros',

  emptyTitle: 'Aquí verás los datos de tu sistema anterior',
  emptyDescription:
    'Cuando importes un archivo, guardamos aquí sus filas para consultarlas: también ventas, compras y pagos anteriores, que no se cargan en Vendix.',
  emptyAction: 'Nueva importación',
  unsavedTitles: {
    saving: 'Estamos guardando tus datos anteriores',
    failed: 'Todavía no pudimos guardar tus datos anteriores',
    lost: 'No pudimos leer uno de tus archivos',
  },
  saving: (n: number): string => `Estamos guardando las filas de la importación #${n}. Aparecerán aquí en unos minutos.`,
  failed: (n: number): string =>
    `Las filas de la importación #${n} todavía no están aquí. Lo que se cargó en Vendix está bien, y nuestro equipo ya recibió el aviso.`,
  lost: (n: number): string =>
    `No pudimos leer el archivo de la importación #${n}, así que sus filas no quedaron aquí. Lo que se cargó en Vendix está bien. Sube el archivo de nuevo para consultarlas.`,
  checkAgain: 'Volver a revisar',
  emptyKindTitle: 'Todavía no hay filas de este tipo',
  emptyKindDescription: 'Si acabas de importar, espera unos minutos: las estamos guardando.',
  notFoundTitle: 'No encontramos nada con esa búsqueda',
  notFoundNumber: (kind: string): string =>
    `Ningún registro tiene ese número. Busca por el nombre del ${who(kind)}, su documento, la fecha o el total: algunos archivos no traen número.`,
  /** Vendix found no number in the rows of what was searched: nobody can say that it is not there. */
  noNumberToFind: (kind: string): string =>
    `En estos archivos no reconocimos una columna con el número, así que aquí no se puede buscar por él. Busca por el nombre del ${who(kind)}, su documento, la fecha o el total.`,
  someWithoutNumber: (kind: string): string =>
    `No lo encontramos, pero en algunos de tus archivos no reconocimos una columna con el número y puede estar ahí. Busca por el nombre del ${who(kind)}, su documento, la fecha o el total.`,
  notFoundDocument:
    'Escribe el documento completo de la persona. Si buscas una factura, escribe también su prefijo, como «FV-10482», o busca por nombre, fecha o total.',
  /** What was typed is a date outside the ones of «Filtrar». */
  notFoundPeriod: (typed: string, period: string): string =>
    `Buscaste ${typed} y en «Filtrar» elegiste «${period}»: ninguna fecha cumple las dos. Cambia una de las dos.`,
  notFoundOther: 'Prueba con el número o el documento, o cambia los filtros.',
  errorTitle: 'No pudimos cargar estos datos',
  errorDescription: 'Revisa tu conexión e intenta de nuevo.',
  searchError: 'No pudimos buscar; intenta de nuevo',

  rowLoading: 'Cargando la fila',
  rowError: 'No pudimos abrir esta fila; intenta de nuevo',
  rowState: 'Qué pasó en Vendix',
  rowColumns: 'Como venía en tu archivo',
  rowPage: (n: number): string => `Página ${n} del documento`,
  rowNoColumns: 'Sus columnas no se pueden mostrar aquí.',
  rowRecord: {
    products: 'Ver el producto en Vendix',
    customers: 'Ver el cliente en Vendix',
    suppliers: 'Ver el proveedor en Vendix',
    purchase_orders: 'Ver la compra en Vendix',
    inventory_adjustments: 'Ver el ajuste en Vendix',
  } as Readonly<Record<string, string>>,

  filesTitle: (kind: string): string => `Descargar ${kind.toLocaleLowerCase('es')}`,
  filesFiltered: 'El Excel trae solo lo que buscaste. Para bajar todo, quita la búsqueda y los filtros.',
  filesWhole: 'Cada archivo que importaste se descarga por separado, con todas sus columnas.',
  filesLoading: 'Cargando los archivos',
  filesError: 'No pudimos cargar los archivos; intenta de nuevo',
  filesSystem: 'Sistema',
  filesPeriod: 'Fechas',
  filesRows: 'Filas',
  filesImport: 'Importación',
  filesNoDates: 'Sin fechas',
  filesNoSystem: 'Sin identificar',
  filesAbove: 'Encima de la tabla decía',
  filesAboveLoading: 'Cargando lo que traía la hoja',
  filesAboveError: 'No pudimos cargar lo que la hoja traía encima de la tabla',
  filesLocked: 'Para ver este archivo necesitas permiso para ver Nómina',
  seeImport: (n: number): string => `Ver la importación #${n}`,
  seeThatImport: 'Ver esa importación',
  system: (code: string): string => SYSTEMS[code] ?? code.replace(/_/g, ' '),

  importReady: 'Vendix ya puede importar estos datos, sin volver a subir el archivo.',
  importOf: (name: string, n: number): string => `${name} · Importación #${n}`,
  importMore: (n: number): string => (n === 1 ? 'Hay 1 archivo más en «Descargar».' : `Hay ${importThousands(n)} archivos más en «Descargar».`),
  importNow: 'Importar ahora',
  importNowOf: (name: string): string => `Importar ahora: ${name}`,
  importAgain: 'Importar otra vez',
  importAgainOf: (name: string): string => `Importar otra vez: ${name}`,
  importError: 'No pudimos preparar la importación; intenta de nuevo',

  exportAsk: 'Descargar en Excel',
  exportAskOf: (name: string): string => `Descargar ${name} en Excel`,
  exportMaking: 'Estamos armando el archivo',
  exportProgress: (done: number, rows: number): string =>
    `Estamos armando el archivo: ${importThousands(done)} de ${importThousands(rows)} filas`,
  exportMadeAt: (when: string): string => `Tu Excel está listo. Se armó el ${when}`,
  exportGet: 'Bajar el Excel',
  exportAgain: 'Pedirlo otra vez',
  exportError: 'No pudimos armar el Excel; intenta de nuevo',
  exportGetError: 'No pudimos bajar el Excel; intenta de nuevo',
  exportNoPermission: 'Para descargar en Excel necesitas un permiso. Pídeselo al dueño del negocio.',

  original: 'Descargar archivo original',
  originalOf: (name: string): string => `Descargar archivo original: ${name}`,
  originalGone: 'Su archivo original ya no está guardado',
  originalError: 'No pudimos descargar el archivo original; intenta de nuevo',

  retry: 'Reintentar',
  close: 'Cerrar',
} as const;

/** What a row did in Vendix, in the words of the filter. */
export const IMPORT_ARCHIVE_STATE_OPTIONS: readonly { value: ImportArchiveState; label: string }[] = [
  { value: 'archive_only', label: 'Solo se guardó para consulta' },
  { value: 'loaded', label: 'Se cargó' },
  { value: 'reverted', label: 'Se cargó y se deshizo' },
  { value: 'erased', label: 'Dato eliminado' },
];

/** «12 nov. 2026» of a `YYYY-MM-DD`. */
export const importArchiveDate = (date: string | null): string =>
  date ? importShortDate(date.split('-').reverse().join('/'), '') : IMPORT_ARCHIVE_COPY.none;
