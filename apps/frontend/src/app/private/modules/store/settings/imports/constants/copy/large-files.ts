import type { ImportLargeMode } from '../../../../../../../shared/constants/imports-contract';

const MONTHS = ['ene.', 'feb.', 'mar.', 'abr.', 'may.', 'jun.', 'jul.', 'ago.', 'sep.', 'oct.', 'nov.', 'dic.'];
const month = (value: string): string => MONTHS[Number(value.slice(5, 7)) - 1] ?? value;

/** Files over the reading cap (ODD §18.2, u6-12). */
export const IMPORT_LARGE_COPY = {
  options: {
    archive: 'Guardar todo para consulta',
    periods: 'Cargar los asientos por periodos',
  } satisfies Record<ImportLargeMode, string>,
  hints: {
    archive: 'Queda en el archivo histórico: puedes buscarlo cuando quieras y no cambia tus datos.',
    periods: 'Los repartimos por año y mes, sin partir un comprobante. Confirmas una sola vez.',
  } satisfies Record<ImportLargeMode, string>,
  chooseError: 'No pudimos guardar tu respuesta; intenta de nuevo',

  title: 'Asientos por periodos',
  /** Before the only confirmation. */
  before: (parts: number): string =>
    `Son ${parts} partes. Al confirmar la primera, las demás se cargan solas y en orden. Si algo necesita tu respuesta, nos detenemos ahí.`,
  answers: 'Lo que respondas aquí sobre el tipo de movimiento, crear periodos contables y agrupar asientos vale para todas las partes.',
  running: (part: number, total: number): string => `Cargando la parte ${part} de ${total}`,
  done: 'Todos los periodos se cargaron',
  doneWithout: (parts: number): string =>
    parts === 1 ? 'Terminamos. Una parte quedó sin cargar completa.' : `Terminamos. ${parts} partes quedaron sin cargar completas.`,
  /** Lines that did not load of parts that did. */
  leftOut: (lines: string, one: boolean): string =>
    one ? 'Una línea quedó por fuera: abre su parte para ver por qué.' : `${lines} líneas quedaron por fuera: abre su parte para ver por qué.`,
  /** While it waits: the files of the parts left are not kept for ever. */
  filesUntil: (when: string): string =>
    `Los archivos de las partes que faltan se borran ${when}. Si no continúas antes, tendrás que volver a subirlos.`,
  filesGone: 'Ya venció el plazo de los archivos de las partes que faltan. Si no puedes continuar, vuelve a subirlos: lo ya cargado no se repite.',
  stopped: (part: number, total: number): string => `Nos detuvimos en la parte ${part} de ${total}. Lo ya cargado no se repite.`,
  rows: (done: string, total: string): string => `${done} de ${total} líneas`,
  resume: 'Continuar',
  open: (part: number): string => `Abrir la parte ${part}`,
  resumeError: 'No pudimos continuar; intenta de nuevo',
  detail: 'Ver los periodos',
  years: 'Totales del archivo por año',
  noDate: 'Sin fecha',
  year: 'Año',
  lines: 'Líneas',
  debit: 'Débitos',
  credit: 'Créditos',
  /** «ene. a mar. 2024». */
  period: (from: string | null, to: string | null): string => {
    if (!from || !to) return 'Sin fecha';
    if (from === to) return `${month(from)} ${from.slice(0, 4)}`;
    return `${month(from)} a ${month(to)} ${to.slice(0, 4)}`;
  },
  status: { done: 'Cargada', running: 'En curso', waiting: 'En espera', stopped: 'Te espera', out: 'No se carga', half: 'Cargada a medias', undone: 'Deshecha', undoneHalf: 'Deshecha en parte' },
  doneState: (leftOut: string): string => `Cargada, ${leftOut} por fuera`,
} as const;
