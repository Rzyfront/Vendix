import { importThousands } from '../../../constants/copy/common';

const rows = (n: number): string => `${importThousands(n)} ${n === 1 ? 'fila' : 'filas'}`;

/** Texts of the report that compares with the previous system (ODD §18.2, u6-13). The figures and reasons come written from the server. */
export const IMPORT_RECONCILIATION_COPY = {
  open: 'Comparar con mi sistema anterior',
  title: 'Tu negocio ya está en Vendix',
  /** What was loaded matches, and the file also brought figures that were not loaded: the subtitle says which. */
  titlePartial: 'Lo que cargaste ya está en Vendix',
  /** There are differences or missing rows to review before closing the migration. */
  titleReview: 'Revisa las diferencias con tu sistema anterior',
  /** Nothing got to Vendix or totals are not yet compared: the business is not confirmed there yet. */
  titleEmpty: 'Compara con tu sistema anterior',
  loading: 'Comparando los totales',
  errorTitle: 'No pudimos abrir el informe',
  error: 'Revisa tu conexión e intenta de nuevo.',
  back: 'Volver al resultado',
  empty: 'Esta importación no trae totales que se puedan comparar.',

  concept: 'Total',
  origin: 'Sistema anterior',
  vendix: 'Vendix',
  difference: 'Diferencia',
  status: 'Estado',
  /** Where the figure of the previous system comes from. */
  origins: {
    person: 'El total del sistema anterior lo escribió quien hizo la importación.',
    file_total: 'El total del sistema anterior es el que trae el archivo.',
  } as Readonly<Record<string, string>>,
  whenLoaded: 'Los totales de Vendix son los del momento de la carga.',
  rows,

  write: 'Escribir total',
  change: 'Cambiar total',
  writeFor: (label: string): string => `Escribir el total de ${label}`,
  changeFor: (label: string): string => `Cambiar el total de ${label}`,
  totalTitle: (label: string): string => `${label} en tu sistema anterior`,
  totalHint: 'Escribe el total tal como sale en el reporte de tu sistema anterior, a la fecha en que sacaste el archivo.',
  totalLabel: 'Total del sistema anterior',
  totalInvalid: 'Escribe solo el número, con máximo dos decimales.',
  unitsInvalid: 'Escribe solo el número, mayor o igual a cero, con máximo 9 cifras enteras y seis decimales.',
  countInvalid: 'Escribe solo un número entero mayor o igual a cero, con máximo 9 cifras.',
  totalError: 'No pudimos guardar el total; intenta de nuevo',
  remove: 'Quitar',
  save: 'Guardar',
  cancel: 'Cancelar',

  seeRows: 'Ver filas',
  seeRowsFor: (label: string): string => `Ver las filas que faltan en ${label}`,
  solveOne: 'Resolver la que falta',
  solveMany: 'Resolver lo que falta',
  seeOne: 'Ver la que falta',
  seeMany: 'Ver lo que falta',
  rowsTitle: 'Lo que no quedó en Vendix',
  rowsFilter: 'Total que quieres revisar',
  row: (number: number, file: string, locator: string, row: number): string =>
    [`Importación #${number}`, file, locator, `fila ${importThousands(row)}`].filter(Boolean).join(' · '),
  rowsEmpty: 'Ya no falta ninguna fila.',
  rowsError: 'No pudimos cargar las filas; intenta de nuevo',
  rowsRetry: 'Reintentar',
  rowsMore: 'Ver más',
  fix: (number: number): string => `Corregir en la importación #${number}`,
  fixError: 'No pudimos abrir las filas para corregirlas; intenta de nuevo',
  /** The preview is purged seven days after the load. */
  fixLate: 'Algunas filas ya no se pueden corregir desde aquí. Corrígelas en tu archivo, súbelo de nuevo y agrega esa importación con «Sumar otras importaciones».',
  openImport: 'Abrir importación',
  close: 'Cerrar',

  archive: 'Ver datos anteriores',
  download: 'Descargar informe para mi contador',
  pdf: 'PDF',
  xlsx: 'Excel',
  downloadError: 'No pudimos descargar el informe; intenta de nuevo',
  fileName: (number: number, format: string): string => `cuadre-importacion-${number}.${format}`,

  importsTitle: 'Qué pasó con cada fila',
  importName: (number: number): string => `Importación #${number}`,
  noCount: 'Sin recuento',
  consultTitle: 'Guardado solo para consultar',
  group: 'Sumar otras importaciones',
  groupTitle: 'Importaciones de esta migración',
  groupHint: 'Marca las que también vienen de tu sistema anterior: sus totales se suman en un solo informe.',
  groupWith: (numbers: readonly number[]): string => `Incluye también ${numbers.map((n) => `#${n}`).join(', ')}`,
  /** The list brings the last hundred. */
  groupLimit: 100,
  groupMore: 'Aquí salen las 100 importaciones más recientes.',
  groupEmpty: 'No hay otras importaciones para sumar.',
  groupError: 'No pudimos guardar los cambios; intenta de nuevo',
} as const;
