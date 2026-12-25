import { IMPORT_DEFERRED_LABELS, IMPORT_UNSUPPORTED_LABELS } from '../classify/cascade/target-labels';
import type { ImportRowOutcome } from '../contracts/imports-contract';
import { IMPORT_EXISTING_CODES } from '../match/import-existing.types';
import { IMPORT_OUTCOME_CODES } from './import-row-outcomes.types';

/** Why a product was saved without its stock (`stock_reasons` of the count, `reason` of the notice). */
const STOCK_REASON_TEXTS: Readonly<Record<string, string>> = {
  variants_without_quantity: 'El producto tiene variantes y la cantidad del archivo no dice de cuál es.',
  multi_variant_cell: 'La fila trae varias variantes en una celda y no se sabe de cuál es la cantidad.',
  stock_busy: 'Otra operación estaba usando el producto en ese momento.',
};

export const importStockReasonText = (reason: string): string =>
  STOCK_REASON_TEXTS[reason] ?? 'No se pudo registrar la existencia.';

/** Tables analysed before their rows were counted. */
export const IMPORT_TALLY_NEEDS_ANALYSIS =
  'Esta tabla se leyó antes de que Vendix contara las filas. Vuelve a analizar el archivo para ver su recuento.';

const REASON_TEXTS: Readonly<Record<string, string>> = {
  [IMPORT_EXISTING_CODES.existing]: 'Ya existe en la tienda.',
  [IMPORT_EXISTING_CODES.possible]: 'Posible repetido: ya hay un registro muy parecido.',
  [IMPORT_EXISTING_CODES.otherStore]: 'Ya está registrado en otra tienda de tu organización.',
  [IMPORT_OUTCOME_CODES.stockOfExisting]:
    'Este producto ya existe: su inventario no cambia. Cárgalo en Inventario → Ajustes → Carga con plantilla.',
  [IMPORT_OUTCOME_CODES.duplicateInFile]: 'Se repite en el archivo y se dejó otra fila en su lugar.',
  [IMPORT_OUTCOME_CODES.tableSkipped]: 'Elegiste no importar esta hoja.',
  [IMPORT_OUTCOME_CODES.notWritten]: 'La fila no se cargó.',
  stock_not_loaded: 'Se guardó el producto, pero no su inventario.',
  blank: 'Fila vacía.',
  total: 'Fila de totales.',
  footer: 'Pie de la tabla.',
  repeated_header: 'Encabezado repetido.',
};

/** Clear text of the code of a row; `null` when its result says it all. */
export function importOutcomeReasonText(outcome: ImportRowOutcome, code: string | null): string | null {
  if (outcome === 'out_of_scope') {
    const kind =
      (IMPORT_UNSUPPORTED_LABELS as Readonly<Record<string, string>>)[code ?? ''] ??
      (IMPORT_DEFERRED_LABELS as Readonly<Record<string, string>>)[code ?? ''];
    return kind ? `${kind}: todavía no se carga aquí.` : 'Todavía no se carga aquí.';
  }
  if (code && REASON_TEXTS[code]) return REASON_TEXTS[code];
  return outcome === 'error' ? 'La fila tenía un error y no se cargó.' : null;
}
