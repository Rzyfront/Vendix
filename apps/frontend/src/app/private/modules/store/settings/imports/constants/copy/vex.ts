import { importThousands } from './common';

const plural = (n: number, one: string, many: string): string => `${importThousands(n)} ${n === 1 ? one : many}`;
const percent = (value: number): string => (value > 0 && value < 1 ? 'menos del 1 %' : `≈ ${Math.round(value)} %`);

/** Icon of each reason of the handoff (§14.9); the ids are the ones of `ImportVexHandoffReason`. */
export const IMPORT_HANDOFF_REASON_ICONS: Readonly<Record<string, string>> = {
  stock: 'warehouse',
  accounting: 'landmark',
  rows: 'table',
  ai_consent: 'sparkles',
  ai_unavailable: 'sparkles',
  ai_review: 'sparkles',
  ai_rows: 'sparkles',
  layout: 'columns-2',
  file: 'file-plus',
  importer_action: 'upload-cloud',
  unsupported: 'ban',
};

/** Block of the chat of Vex and notice of the importer when the person comes from it (§14.9, §14.13). */
export const IMPORT_VEX_COPY = {
  title: 'Revisa y confirma en el Importador',
  loading: 'Cargando la importación',
  open: 'Abrir en el Importador',
  openToRead: 'Abrir el Importador para leer con IA',
  see: 'Ver en el Importador',
  uploadAgain: 'Subir de nuevo',
  ended: { failed: 'Este análisis falló', cancelled: 'Descartaste esta importación', expired: 'Este análisis venció' },
  askAgain: 'También puedes pedirle a Vex que lo analice de nuevo',
  noAccess: 'No tienes acceso a esta importación',
  networkError: 'No pudimos ver cómo va esta importación',
  /** Reasons the import reaches after the block was written. */
  aiConsent: 'Hay contenido por leer con IA: acepta el costo en el Importador',
  aiUnavailable: 'Tu plan no incluye saldo de IA: escríbelo a mano en el Importador',
  aiReview: 'Hay datos leídos con IA: revísalos antes de cargar',
  module: (label: string, rows: number): string => `${label} ${importThousands(rows)}`,
  cost: (pages: number, value: number): string =>
    `${pages > 0 ? `Leer ${plural(pages, 'página', 'páginas')}` : 'Leer con IA'} usa ${percent(value)} de tu saldo de IA`,
  /** §14.9: the balance in words of the person, never «tokens» nor «saldo mensual». */
  estimate: (units: number): string => `Hasta ${plural(units, 'unidad', 'unidades')} de tu saldo de IA`,
  planMonth: (value: number): string => `${percent(value)} de lo que trae tu plan al mes`,
  progress: (value: number): string => `${value} %`,
  progressLabel: 'Avance de la carga',
  completed: (created: number, updated: number): string =>
    `Importación completada: ${[
      ...(created > 0 || updated === 0 ? [plural(created, 'creado', 'creados')] : []),
      ...(updated > 0 ? [plural(updated, 'actualizado', 'actualizados')] : []),
    ].join(' y ')}`,
  loadedInPart: (created: number, updated: number): string =>
    `Cargada en parte: ${plural(created + updated, 'registro', 'registros')}`,
  bannerText: 'Viene de tu conversación con Vex',
  /** When it cannot be known whose conversation it was, or whether it was with Vex. */
  bannerNeutral: 'Viene de una conversación del chat',
  bannerBack: 'Volver a Vex',
} as const;
