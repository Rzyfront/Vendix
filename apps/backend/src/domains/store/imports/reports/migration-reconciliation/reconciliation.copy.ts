import type { ReconciliationLineView } from './reconciliation.types';

/** Words of the files that the screen has in its own copy (`pages/run/reconciliation/reconciliation.copy.ts`). */
export const OUTCOME_LABELS: Readonly<Record<string, string>> = {
  created: 'Creadas',
  updated: 'Actualizadas',
  unchanged: 'Sin cambios',
  existing: 'Ya existían',
  excluded: 'Por fuera',
  error: 'Con error',
  pending: 'Sin cargar',
  out_of_scope: 'Para consultar',
  discarded: 'No son datos',
};

export function countText(n: number, unit = true): string {
  const digits = String(n).replace(/\B(?=(\d{3})+$)/g, '.');
  return unit ? `${digits} ${n === 1 ? 'fila' : 'filas'}` : digits;
}

const ORIGIN_NOTES: Readonly<Record<string, string>> = {
  person: 'El total del sistema anterior lo escribió quien hizo la importación.',
  file_total: 'El total del sistema anterior es el que trae el archivo.',
};

/** Where the figure of the previous system comes from: an accountant asks. */
export const originNote = (line: Pick<ReconciliationLineView, 'origin_from'>): string | null => ORIGIN_NOTES[line.origin_from ?? ''] ?? null;
