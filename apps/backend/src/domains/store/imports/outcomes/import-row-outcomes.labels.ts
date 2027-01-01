import { IMPORT_APPLY_INTERRUPTED, IMPORT_STOCK_NOT_LOADED } from '../apply/import-apply.types';
import { IMPORT_DEFERRED_LABELS, IMPORT_UNSUPPORTED_LABELS } from '../classify/cascade/target-labels';
import type { ImportRowOutcome } from '../contracts/imports-contract';
import { IMPORT_CHOICE_CODES } from '../match/import-existing-choice';
import { IMPORT_EXISTING_CODES } from '../match/import-existing.types';
import { IMPORT_OUTCOME_CODES, STOCK_BY_HAND, type ImportExclusionCode } from './import-row-outcomes.types';

/** Why a product was saved without its stock (`stock_reasons` of the count, `reason` of the notice). */
const STOCK_REASON_TEXTS: Readonly<Record<string, string>> = {
  variants_without_quantity: 'El producto tiene variantes y la cantidad del archivo no dice de cuál es.',
  multi_variant_cell: 'La fila trae varias variantes en una celda y no se sabe de cuál es la cantidad.',
  stock_not_tracked: 'El producto no controla inventario.',
  count_excluded: 'Elegiste no cargar los conteos: su inventario no cambió.',
  IMPORT_APPROVAL_REJECTED: 'El conteo no fue aprobado: su inventario no cambió.',
  opening_unanswered: `Tus saldos iniciales ya no son los que revisaste y falta decir si incluyen este inventario. ${STOCK_BY_HAND}.`,
  stock_busy: 'Otra operación estaba usando el producto en ese momento.',
  stock_no_time: 'No alcanzó el tiempo para cargar su cantidad. Cárgala en Inventario → Ajustes → Carga con plantilla.',
  stock_moved: 'Hubo movimientos de este producto durante la carga: su inventario no se cambió. Vuelve a contarlo, sube la cantidad y elige «Conteo» en Revisar.',
  [IMPORT_APPLY_INTERRUPTED.code]: 'La carga se interrumpió antes de registrar su cantidad.',
  [IMPORT_OUTCOME_CODES.stockOfExisting]:
    'El producto ya estaba en la tienda: su inventario no cambia. Para que quede la cantidad de tu archivo, vuelve a subirlo y elige «Conteo» en Revisar.',
};

export const importStockReasonText = (reason: string): string =>
  STOCK_REASON_TEXTS[reason] ?? 'No se pudo registrar la existencia.';

/** Tables analysed before their rows were counted. */
export const IMPORT_TALLY_NEEDS_ANALYSIS =
  'Esta tabla se leyó antes de que Vendix contara las filas. Vuelve a analizar el archivo para ver su recuento.';

/** Why a row of a catalog or of a customer list did not load, by the code of its module. */
const ERROR_TEXTS: Readonly<Record<string, string>> = {
  // Precio y cantidades
  price_invalid: 'El precio no es un número válido.',
  invalid_price: 'El precio no es válido: debe ser un número mayor o igual a 0.',
  price_required: 'La fila no trae precio.',
  invalid_cost: 'El costo no es un número válido.',
  invalid_stock: 'La cantidad en inventario no es válida.',
  negative_stock: 'La cantidad en inventario no puede ser negativa.',
  // Códigos y repetidos
  barcode_in_use: 'El código de barras ya lo usa otro producto de la tienda.',
  exists_in_store: 'Ya existe un registro con ese código y quedó igual.',
  not_found_for_update: 'No existe un registro con ese código para actualizar.',
  orphan_variant: 'La fila es una variante y no se encontró su producto.',
  match_conflict: 'La fila coincide con más de un registro de la tienda.',
  reference_missing: 'La marca o la categoría que dice la fila no existe o está archivada.',
  tax_not_found: 'El impuesto que dice la fila no existe en la tienda.',
  not_found: 'Un dato de la fila no existe en la tienda.',
  sku_repeated_in_file: 'Otra hoja del archivo trae el mismo SKU.',
  key_in_use: 'Un código o documento de la fila ya lo usa otro registro.',
  // Repetidos que se actualizan, se reemplazan o se crean aparte
  [IMPORT_CHOICE_CODES.keyInUse]: 'Para crearlo aparte, la fila necesita un código o documento que no esté en uso.',
  [IMPORT_CHOICE_CODES.keyRequired]: 'Para crearlo aparte, la fila necesita su propio código o documento.',
  invalid_sale_price: 'El precio de oferta debe ser mayor que 0 y menor que el precio de venta.',
  tax_not_allowed: 'Los impuestos de la fila no se pueden usar juntos en un producto.',
  lodging_product: 'Es la noche de un tipo de habitación: su nombre y su estado se cambian desde Hotelería.',
  sale_not_allowed: 'Un insumo no lleva precio de venta ni oferta, y un producto de uso interno no lleva oferta.',
  tax_not_approved: 'Cambiar el impuesto de un producto lo aprueba el dueño o el contador.',
  variant_not_allowed: 'A ese producto no se le pueden agregar variantes ahora.',
  variant_repeated: 'El producto ya tiene esa variante con otro SKU.',
  variant_product_data_kept: 'La marca, la categoría o el impuesto de la fila son del producto, no de la variante, y no cambiaron.',
  incomplete_address: 'Falta la dirección o la ciudad.',
  invalid_country: 'El país de la dirección no se reconoce.',
  contact_name_dropped: 'De una empresa solo se guarda la razón social: el nombre de la persona no quedó.',
  record_busy: 'Otra operación estaba usando ese registro.',
  page_time_exhausted: 'La fila no se alcanzó a cargar: vuelve a intentarlo.',
  writer_rejected: 'Un dato de la fila no se puede guardar en ese registro.',
  // Existencias y lotes (u6-08)
  stock_already_loaded: 'El producto ya tenía existencia en esa bodega.',
  counted_in_another_sheet: 'Otra fila, hoja o archivo también cuenta ese producto en la misma bodega, y solo queda la última cantidad.',
  batch_repeated: 'El lote ya viene en otra fila del archivo, y Vendix guarda cada lote de un producto una sola vez y en una sola bodega.',
  batch_exists: 'Ese producto ya tiene un lote con ese número.',
  // Clientes
  document_repeated_in_file: 'Otra fila del archivo trae el mismo documento.',
  other_store_conflict: 'No se pudo agregar a esta tienda un cliente de otra tienda.',
  legal_person_needs_nit: 'Una persona jurídica se identifica con NIT.',
  missing_legal_name: 'A la persona jurídica le falta la razón social.',
  missing_city: 'A la dirección le falta la ciudad.',
  invalid_municipality: 'El código DANE del municipio no existe.',
  customer_exists: 'Ya hay un cliente con ese documento.',
  email_in_use: 'El correo ya lo usa otra persona.',
  name_or_document_required: 'Falta el nombre o el documento.',
  invalid_dv: 'El dígito de verificación no es válido.',
  nit_dv_mismatch: 'El dígito de verificación no corresponde al NIT.',
  // Proveedores
  tax_id_other_supplier: 'El NIT ya es de otro proveedor de la tienda.',
  tax_id_repeated_in_file: 'Otra fila del archivo trae el mismo NIT con otro código.',
  // Reservas
  booking_pending: 'La cita quedó pendiente: ábrela en Reservas para confirmarla.',
  // Cualquier columna
  required: 'Falta un dato obligatorio.',
  invalid: 'Un dato de la fila no es válido.',
  invalid_row: 'La fila tenía datos por corregir en Revisar.',
  invalid_type: 'Un dato no es del tipo que pide su columna: por ejemplo, un precio o una cantidad con letras.',
  invalid_enum: 'Un dato de la fila no es una de las opciones permitidas.',
  too_long: 'Un texto de la fila es más largo de lo permitido.',
  // Durante la carga
  [IMPORT_APPLY_INTERRUPTED.code]: IMPORT_APPLY_INTERRUPTED.message,
  IMPORT_TABLE_ROLLED_BACK: 'Esta tabla se carga completa o nada, y otra fila tuvo un error.',
};

/** Why an accounting entry stayed out: it never loads in part. */
const EXCLUSION_TEXTS: Readonly<Record<ImportExclusionCode, string>> = {
  unbalanced: 'El asiento no cuadra: sus débitos y sus créditos son distintos.',
  too_many_lines: 'El asiento tiene más líneas de las permitidas.',
  empty_entry: 'Todas las líneas del asiento están en cero.',
  amount_too_big: 'El asiento supera el valor máximo permitido.',
  invalid_amount: 'Una línea del asiento trae un valor que no es válido.',
  invalid_date: 'Una línea del asiento no trae una fecha válida.',
  account_missing: 'Una cuenta del asiento no está en tu plan de cuentas.',
  account_not_postable: 'Una cuenta del asiento está inactiva o no acepta movimiento.',
  third_party_too_long: 'El documento del tercero de una línea tiene más de 50 caracteres.',
  issued_after_cutoff: 'El documento se emitió después de la fecha de corte de tu balance, que no puede incluirlo.',
  period_closed: 'El periodo del asiento está cerrado.',
  period_missing: 'Ningún periodo contable cubre la fecha del asiento.',
  declaration_presented: 'Ya presentaste la declaración del periodo del asiento.',
  opening_overlap: 'El asiento es anterior a tus saldos iniciales, que ya lo incluyen.',
  auto_entries_overlap: 'Vendix ya contabilizó ese periodo.',
  excluded_by_decision: 'Elegiste no cargarla.',
  total_row: 'Fila de totales.',
  zero_balance: 'La línea está en cero.',
};

const REASON_TEXTS: Readonly<Record<string, string>> = {
  [IMPORT_EXISTING_CODES.existing]: 'Ya existe en la tienda.',
  [IMPORT_EXISTING_CODES.possible]: 'Posible repetido: ya hay un registro muy parecido.',
  [IMPORT_EXISTING_CODES.otherStore]: 'Ya está registrado en otra tienda de tu organización.',
  [IMPORT_OUTCOME_CODES.stockOfExisting]:
    'Este producto ya existe: su inventario no cambia. Para que quede la cantidad de tu archivo, vuelve a subirlo y elige «Conteo» en Revisar.',
  [IMPORT_OUTCOME_CODES.duplicateInFile]: 'Se repite en el archivo y se dejó otra fila en su lugar.',
  [IMPORT_OUTCOME_CODES.tableSkipped]: 'Elegiste no importar esta hoja.',
  [IMPORT_OUTCOME_CODES.pageExcluded]: 'Dejaste esta página por fuera.',
  [IMPORT_OUTCOME_CODES.registered]: 'Quedó registrado en Documentos recibidos.',
  [IMPORT_OUTCOME_CODES.notWritten]: 'La fila no se cargó.',
  [IMPORT_OUTCOME_CODES.stockInBatches]: 'La existencia de este producto se carga con sus lotes.',
  [IMPORT_OUTCOME_CODES.batchNotChosen]: 'Elegiste cargar la existencia de este producto sin sus lotes.',
  [IMPORT_OUTCOME_CODES.batchEmpty]: 'El lote no tiene unidades: no hay nada que cargar.',
  [IMPORT_CHOICE_CODES.changed]: 'Cambió en tu tienda después de la vista previa y se dejó como está.',
  [IMPORT_CHOICE_CODES.repeated]: 'Otra fila de la importación ya cambió este registro.',
  [IMPORT_CHOICE_CODES.nothing]: 'El archivo dice lo mismo que ya tienes.',
  stock_not_loaded: 'Se guardó el producto, pero no su inventario.',
  blank: 'Fila vacía.',
  total: 'Fila de totales.',
  footer: 'Pie de la tabla.',
  repeated_header: 'Encabezado repetido.',
  ...EXCLUSION_TEXTS,
  ...ERROR_TEXTS,
};

/** What to do, when several codes ask for the same. */
const WRITE_NUMBER = 'Escribe solo el número: 12000.';
const WRITE_ANOTHER = 'Escribe otro o deja la celda vacía.';
const KEEP_ONE = 'Deja una sola fila con ese dato.';
const FIX_DATA = 'Corrige el dato y vuelve a cargar la fila.';

/** What to do about each code (u5-54); the ones whose text already says it, or that nobody has to fix, are not here. */
const FIX_TEXTS: Readonly<Record<string, string>> = {
  price_invalid: WRITE_NUMBER,
  invalid_price: WRITE_NUMBER,
  price_required: 'Escribe el precio de venta.',
  invalid_cost: WRITE_NUMBER,
  invalid_stock: 'Escribe un número entero: 12.',
  negative_stock: 'Escribe 0 o un número mayor.',
  barcode_in_use: WRITE_ANOTHER,
  email_in_use: WRITE_ANOTHER,
  key_in_use: 'Escribe uno que no esté en uso.',
  exists_in_store: 'Si es otro registro, escribe un código que no esté en uso.',
  [IMPORT_CHOICE_CODES.keyInUse]: 'Escribe otro en la fila.',
  [IMPORT_CHOICE_CODES.keyRequired]: 'Escríbelo en la fila.',
  invalid_sale_price: 'Corrige el precio de oferta o deja la celda vacía.',
  tax_not_allowed: 'Deja solo los que ese producto lleva.',
  tax_not_approved: 'Pídele a uno de los dos que lo cambie, o deja el impuesto que ya tiene.',
  sale_not_allowed: 'Deja vacíos esos precios o cambia el tipo de producto.',
  lodging_product: 'Cámbialos allí y deja la fila por fuera.',
  variant_not_allowed: 'Revisa ese producto en tu tienda, o escribe la fila como un producto aparte.',
  variant_repeated: 'Escribe el SKU que ya tiene o corrige la variante.',
  variant_product_data_kept: 'Cámbialos en el producto.',
  other_store_conflict: 'Revisa sus datos en la otra tienda y vuelve a cargar la fila.',
  writer_rejected: 'Revisa sus datos y vuelve a cargar la fila.',
  customer_exists: 'Corrige el documento si es otra persona.',
  tax_id_other_supplier: 'Corrige el NIT si es otro proveedor.',
  not_found_for_update: 'Corrige el código, o cárgalo como un registro nuevo.',
  orphan_variant: 'Agrega la fila de su producto o corrige el código del producto.',
  match_conflict: 'Corrige el código o el documento para que sea de uno solo.',
  reference_missing: 'Escribe una que exista, o créala o reactívala primero.',
  tax_not_found: 'Escríbelo como aparece en tu tienda, o créalo primero.',
  not_found: 'Escríbelo como aparece en tu tienda, o créalo primero.',
  sku_repeated_in_file: KEEP_ONE,
  document_repeated_in_file: KEEP_ONE,
  tax_id_repeated_in_file: KEEP_ONE,
  duplicate_in_file: KEEP_ONE,
  stock_already_loaded: 'Deja la cantidad en un solo lugar del archivo.',
  counted_in_another_sheet: 'Si son dos zonas de la misma bodega, escribe el total en una fila y excluye la otra.',
  batch_repeated: 'Si es la misma bodega, junta las cantidades en una fila; si es otra, escríbelo con otro número.',
  batch_exists: 'Escribe otro número de lote.',
  legal_person_needs_nit: 'Cambia el tipo de documento o el tipo de persona.',
  missing_legal_name: 'Escribe la razón social.',
  missing_city: 'Escribe la ciudad.',
  incomplete_address: 'Completa la dirección y la ciudad.',
  contact_name_dropped: 'Si quieres guardar también a la persona, agrégala como otro cliente.',
  invalid_country: 'Escribe su nombre o su código de dos letras, como «Colombia» o «CO».',
  invalid_municipality: 'Corrige el código del municipio.',
  name_or_document_required: 'Escribe al menos uno de los dos.',
  invalid_dv: 'Escribe un solo número, del 0 al 9.',
  nit_dv_mismatch: 'Corrige el NIT o su dígito de verificación.',
  record_busy: 'Vuelve a intentarlo: no hay nada que corregir.',
  required: 'Escribe ese dato en la fila.',
  invalid: FIX_DATA,
  invalid_type: FIX_DATA,
  invalid_enum: FIX_DATA,
  invalid_row: 'Corrígelos y vuelve a cargar la fila.',
  too_long: 'Escríbelo más corto.',
  IMPORT_TABLE_ROLLED_BACK: 'Corrige esa fila y vuelve a cargar la tabla.',
  // Accounting: the entry loads whole or not at all.
  unbalanced: 'Corrige los valores para que sumen lo mismo.',
  too_many_lines: 'Divídelo en asientos más cortos.',
  empty_entry: 'Escribe los valores de sus líneas.',
  amount_too_big: 'Corrige el valor.',
  invalid_amount: 'Escribe solo el número, sin letras.',
  invalid_date: 'Escríbela como año-mes-día: 2026-01-31.',
  account_missing: 'Crea la cuenta en tu plan de cuentas o corrige su código.',
  account_not_postable: 'Activa la cuenta o usa una que acepte movimiento.',
  third_party_too_long: 'Escríbelo más corto.',
  period_closed: 'Si debe entrar, reabre el periodo y vuelve a cargarla.',
  period_missing: 'Crea el periodo contable y vuelve a cargarla.',
  issued_after_cutoff: 'Corrige la fecha si está mal; si no, déjalo por fuera de tu balance inicial.',
  declaration_presented: 'Revísalo con tu contador antes de registrarlo.',
  opening_overlap: 'Si falta algo, corrige tus saldos iniciales en vez de cargar el asiento.',
  auto_entries_overlap: 'Revisa ese periodo en Contabilidad antes de registrar algo más.',
};

/** Codes of a row that did not load and somebody may have to fix: each one says what to do. */
export const IMPORT_FIXABLE_CODES: readonly string[] = Object.keys({ ...ERROR_TEXTS, ...EXCLUSION_TEXTS }).filter(
  // `booking_pending` is a notice of a booking that did load (u6-11).
  (code) => !['excluded_by_decision', 'total_row', 'zero_balance', 'booking_pending'].includes(code),
);

/** What to do about a code: `''` when its text already says it, or for a row nobody has to fix. */
export function importRowFixText(code: string | null, ofColumn = false): string {
  if (code && FIX_TEXTS[code]) return FIX_TEXTS[code];
  if (code && REASON_TEXTS[code]) return '';
  return ofColumn ? FIX_DATA : 'Revisa la fila y vuelve a intentarlo.';
}

/** {@link importOutcomeReasonText} with what to do, for a row that did not load and has no detail to show. */
export function importNotLoadedText(outcome: 'error' | 'excluded', code: string | null): string | null {
  const text = importOutcomeReasonText(outcome, code);
  if (!text || (outcome === 'excluded' && !(code && FIX_TEXTS[code]))) return text;
  return `${text}${/[.!?]$/.test(text) ? '' : '.'} ${importRowFixText(code)}`.trim();
}

/** Text of a module's own code for the download; `null` for a code without one: never the code itself. */
export const importRowIssueText = (code: unknown): string | null =>
  (typeof code === 'string' ? REASON_TEXTS[code] : undefined) ?? null;

/** Clear text of the code of a row; `null` when its result says it all. */
export function importOutcomeReasonText(outcome: ImportRowOutcome, code: string | null): string | null {
  if (outcome === 'out_of_scope') {
    const consulted = (IMPORT_UNSUPPORTED_LABELS as Readonly<Record<string, string>>)[code ?? ''];
    if (consulted) return `${consulted}: se guarda solo para consulta.`;
    const kind = (IMPORT_DEFERRED_LABELS as Readonly<Record<string, string>>)[code ?? ''];
    return kind ? `${kind}: todavía no se carga aquí.` : 'Todavía no se carga aquí.';
  }
  if (outcome === 'unchanged' && code === IMPORT_STOCK_NOT_LOADED) return 'El producto quedó como estaba: su inventario no se pudo cambiar.';
  if (code && REASON_TEXTS[code]) return REASON_TEXTS[code];
  return outcome === 'error' ? 'La fila tenía un error y no se cargó.' : null;
}
