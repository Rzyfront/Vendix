import type { ImportDuplicateVia } from '../../../../../../../shared/constants/imports-contract';
import { importThousands } from './common';

/** «Vía» of a history row (ODD §14.7); its names are `IMPORT_DUPLICATE_VIA_LABELS`. */
export type ImportHistoryVia = ImportDuplicateVia;

/** Groups of the «Estado» filter, in the order the person reads them. */
export const IMPORT_HISTORY_STATUS_LABELS = {
  draft: 'Sin cargar',
  running: 'En curso',
  completed: 'Completada',
  partial: 'Cargada en parte',
  failed: 'Falló',
  discarded: 'Descartada o vencida',
  undone: 'Deshecha',
} as const;

/** Screen «Historial» (ODD §14.7, §14.6). */
export const IMPORT_HISTORY_COPY = {
  listName: 'Historial de importaciones',
  statMonth: 'Este mes',
  statMonthHint: 'importaciones y cargas',
  statRecords: 'Registros este mes',
  statRecordsHint: 'creados o actualizados',
  statAi: 'IA este mes',
  statAiHint: 'de tu saldo del mes',
  statUndo: 'Se pueden deshacer',
  statUndoHint: 'en los próximos días',
  searchPlaceholder: 'Buscar por archivo…',
  filterStatus: 'Estado',
  filterModule: 'Módulo',
  filterVia: 'Vía',
  filterAll: 'Todos',
  filterAllVias: 'Todas',
  colNumber: '#',
  colDate: 'Fecha',
  colWho: 'Quién',
  colFiles: 'Archivos',
  colModules: 'Módulos',
  colAi: 'IA',
  colStatus: 'Estado',
  colVia: 'Vía',
  none: '—',
  noFiles: 'Sin archivos',
  aiUnderOne: 'menos del 1 %',
  percent: (value: number): string => `${Math.round(value)} %`,
  module: (label: string, count: number): string => `${label} ${importThousands(count)}`,
  moreFiles: (name: string, more: number): string => `${name} y ${more} más`,
  chatFileDeleted: 'Archivo del chat eliminado tras importar',
  chatFileKept: 'El archivo se conserva porque está guardado en otro registro',
  inProgress: 'Hay cargas en curso: esta lista se actualiza sola',
  see: 'Ver',
  seeImport: (n: number): string => `Ver importación #${n}`,
  seeLoad: (file: string): string => `Ver carga de ${file}`,
  originalFile: 'Archivo original',
  originalFileOf: (n: number): string => `Archivo original de la importación #${n}`,
  /** «Descartar» arrived when the load had already started: what the server answered it did. */
  discardedPartial: 'La carga ya había empezado: quedó cargada en parte',
  discardedLoading: 'La carga ya había empezado: se está deteniendo',
  discardedFinished: 'La carga ya había terminado: no se descartó',
  discardImport: (n: number): string => `Descartar importación #${n}`,
  emptyTitle: 'Todavía no has importado nada',
  emptyDescription: 'Aquí verás cada archivo que importes y lo que se cargó.',
  emptyAction: 'Nueva importación',
  filteredTitle: 'Nada coincide con tu búsqueda',
  filteredDescription: 'Prueba con otro nombre de archivo o quita los filtros.',
  errorTitle: 'No pudimos cargar el historial',
  errorDescription: 'Revisa tu conexión e intenta de nuevo.',
  loadTitle: 'Detalle de la carga',
  loadLoading: 'Cargando el detalle',
  loadError: 'No pudimos cargar el detalle; intenta de nuevo',
  loadTotal: 'Filas del archivo',
  loadSaved: 'Cargadas',
  loadCreated: 'Creadas',
  loadFailed: 'Con error',
  loadSkipped: 'Omitidas',
  loadReference: 'Referencia',
  close: 'Cerrar',
  retry: 'Reintentar',
} as const;

const MONTHS = ['ene.', 'feb.', 'mar.', 'abr.', 'may.', 'jun.', 'jul.', 'ago.', 'sept.', 'oct.', 'nov.', 'dic.'];

/** «4 dic.» · «4 dic. 2025» when it is not from this year. Dates as `DD/MM/YYYY`. */
export const importShortDate = (date: string, today: string): string => {
  const [day, month, year] = date.split('/').map(Number);
  if (!day || !month || !year) return IMPORT_HISTORY_COPY.none;
  const short = `${day} ${MONTHS[month - 1]}`;
  return year === Number(today.split('/')[2]) ? short : `${short} ${year}`;
};
