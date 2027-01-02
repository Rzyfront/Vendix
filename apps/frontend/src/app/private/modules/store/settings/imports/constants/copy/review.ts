import {
  type ImportAiBatchReason,
  type ImportDecisionView,
  type ImportLookupEntity,
  type ImportRelationTarget,
  type ImportRowChoice,
  type ImportTargetKey,
  type ImportUnsupportedKind,
  type MovementKind,
  isImportTargetKey,
} from '../../../../../../../shared/constants/imports-contract';
import { IMPORT_ENABLED_SCOPE } from '../../../../../../../shared/constants/import-decisions';
import { IMPORT_TARGET_LABELS, importThousands } from './common';

/** Texts of «Revisar» (ODD §14.4, §14.5, §14.9 «Entrega básica»). */

const plural = (n: number, one: string, many: string): string => `${importThousands(n)} ${n === 1 ? one : many}`;

/** The phase lets the person choose what to do with the repeated ones; before, they are only shown. */
export const importChoicesOn = (): boolean => IMPORT_ENABLED_SCOPE.existing_choices.some((choice) => choice !== 'keep');

/** The data of a document inside a sentence. */
const HEADER_NAMES: Readonly<Record<string, string>> = {
  supplier: 'el proveedor',
  nit: 'el NIT',
  invoice_number: 'el número de factura',
  date: 'la fecha',
  total: 'el total',
};

/** Stock of several stores posts to the accounts of each one: together, or with one side in common, there is no pair to name. */
const entryAccounts = (debit: string, credit: string): string => (debit && credit ? `: ${debit} contra ${credit}` : '');

/** What the title counts when everything goes to one module. */
const FOUND_NAMES: Readonly<Record<string, readonly [string, string]>> = {
  products: ['producto', 'productos'],
  customers: ['cliente', 'clientes'],
  suppliers: ['proveedor', 'proveedores'],
};

/** Names said before «y 2 más». */
export const IMPORT_CREATES_SHOWN = 3;

const listOf = (names: readonly string[], all = false): string => {
  const shown = names.slice(0, all ? undefined : IMPORT_CREATES_SHOWN).map((name) => `«${name}»`);
  const more = names.length - shown.length;
  if (more > 0) return `${shown.join(', ')} y ${more} más`;
  return shown.length > 1 ? `${shown.slice(0, -1).join(', ')} y ${shown[shown.length - 1]}` : shown[0];
};

/** «El valor de «Cantidad» no es un número entero.» → «Usa un número entero»: the cell already says which data it is. */
export function importCellError(message: string): string {
  const type = /^El valor de «.+» no es (.+)\.$/.exec(message)?.[1];
  if (!type) return message;
  if (type === 'un número entero') return 'Usa un número entero';
  if (type === 'un número' || type === 'un valor monetario') return 'Escribe solo números';
  return type === 'válido' ? 'Este dato no es válido' : `Escribe ${type}`;
}

/** The same words of the cell, with the data they are about: «Cantidad»: usa un número entero. */
export function importGroupError(message: string): string {
  const field = /^El valor de («.+») no es .+\.$/.exec(message)?.[1];
  if (!field) return message;
  const text = importCellError(message);
  return `${field}: ${text.charAt(0).toLowerCase()}${text.slice(1)}`;
}

export const IMPORT_REVIEW_COPY = {
  title: 'Revisa lo que encontramos',
  found: (rows: number, target: ImportTargetKey | null): string => {
    const [one, many] = FOUND_NAMES[target ?? ''] ?? ['registro', 'registros'];
    return `Encontré ${plural(rows, one, many)}`;
  },
  foundIn: (modules: number): string => `Encontré ${plural(modules, 'módulo', 'módulos')}`,
  /** While somebody has to say what one of them is. */
  foundTables: (tables: number): string => `Encontré ${plural(tables, 'tabla', 'tablas')}`,
  foundInHint: (files: number, rows: number): string =>
    `${plural(files, 'archivo', 'archivos')} · ${plural(rows, 'registro', 'registros')}. Toca cualquiera para revisarlo`,
  /** Before any table, with several modules. */
  panorama: {
    loads: 'Queda funcionando en Vendix',
    kept: 'Queda guardado o aún no se carga',
    records: (n: number): string => plural(n, 'registro', 'registros'),
    ready: 'Listo',
    toFix: (n: number): string => `${importThousands(n)} por corregir`,
    toAnswer: 'Por responder',
    back: 'Todos los módulos',
  },

  // Draft
  savedUntil: (when: string): string => `Borrador guardado hasta el ${when}`,
  expiresSoon: (when: string): string => `Este borrador vence el ${when}. Cárgalo o guárdalo más tiempo`,
  extend: 'Guardar 2 días más',
  extended: 'Listo: guardamos tu borrador 2 días más',
  extendError: 'No pudimos guardar el borrador más tiempo; intenta de nuevo',

  // Notices
  conflict: 'Los datos cambiaron mientras revisabas',
  seeChanges: 'Ver cambios',
  loadInterrupted: 'La carga se interrumpió antes de empezar: no se escribió nada. Puedes cargar de nuevo',
  removeAfterChanges: 'Los datos cambiaron mientras revisabas. Ya ves lo último: si quieres, quita el archivo otra vez',
  saveError: 'No pudimos guardar el cambio; intenta de nuevo',
  loadError: 'No pudimos cargar las filas; intenta de nuevo',
  retry: 'Reintentar',
  busy: 'Estamos guardando un cambio. Intenta de nuevo en unos segundos',
  cannotConfirm:
    'Todavía no podemos cargar esta importación. Vuelve a intentarlo; si sigue igual, deja por fuera la hoja con problemas o sube otra vez el archivo',
  subscriptionState: 'Tu suscripción no está activa: no podemos usar IA ni cargar datos',
  goToSubscription: 'Ir a mi suscripción',
  noPermission: (module: string): string => `No tienes permiso para cargar ${module}: no se cargarán`,
  noPermissionColumn: (header: string): string =>
    `No tienes permiso para cargar inventario: la columna «${header}» no se cargará`,
  leaveOut: 'Dejar por fuera',
  sameNameAcrossFiles: (module: string): string =>
    `Trajiste ${module.toLowerCase()} en más de un archivo: los que se llaman igual se avisan dentro de un mismo archivo, no entre archivos`,

  // Summary
  changeColumns: 'Cambiar columnas',
  summaryLabel: 'Resumen de lo que encontramos',
  summary: {
    create: 'Se crean',
    update: 'Se actualizan',
    replace: 'Se reemplazan',
    existing: 'Ya existen',
    possible: 'Posibles repetidos',
    other_store: 'En otra tienda',
    left_out: 'Quedan por fuera',
  },
  /** Under the repeated ones once the person chooses what to do with them. */
  keptHint: 'se dejan como están',
  otherStoreSummary: (n: number): string => `${plural(n, 'ya existe', 'ya existen')} en otra tienda`,
  leftOutParts: (parts: { errors: number; excluded: number; skipped: number; leftOut: number; kept: number; outOfScope: number }): string =>
    [
      parts.errors && `${importThousands(parts.errors)} con error`,
      parts.excluded && plural(parts.excluded, 'excluida', 'excluidas'),
      parts.skipped && plural(parts.skipped, 'omitida', 'omitidas'),
      parts.leftOut && `${importThousands(parts.leftOut)} en hojas que dejaste por fuera`,
      parts.kept && plural(parts.kept, 'se guarda para consulta', 'se guardan para consulta'),
      parts.outOfScope && `${importThousands(parts.outOfScope)} fuera de alcance`,
    ]
      .filter(Boolean)
      .join(' · '),
  nothingToLoad: (reasons: string): string =>
    `No hay registros nuevos por cargar${reasons ? `: ${reasons}` : ''}. Guarda el archivo para conservarlo completo`,
  nothingReasons: (n: { existing: number; kept: number; outOfScope: number; errors: number; leftOut: number }): string =>
    [
      n.existing && plural(n.existing, 'ya existe', 'ya existen'),
      n.kept && plural(n.kept, 'se guarda para consulta', 'se guardan para consulta'),
      n.outOfScope && `${importThousands(n.outOfScope)} fuera de alcance`,
      n.errors && `${importThousands(n.errors)} con error`,
      n.leftOut && plural(n.leftOut, 'dejado por fuera', 'dejados por fuera'),
    ]
      .filter(Boolean)
      .join(' · '),
  allOutTitle: 'Nada de esto se puede cargar todavía',
  otherFile: 'Subir otro archivo',

  // Initial stock
  stockEntries: (n: number, total: string, debit: string, credit: string): string =>
    n === 1
      ? `Se registrará 1 asiento por ${total}${entryAccounts(debit, credit)}`
      : `Se registrarán ${importThousands(n)} asientos, uno por producto o variante, por ${total} en total${entryAccounts(debit, credit)}`,
  /** Counts of products the store already had: what is over and what is missing post to different accounts. */
  stockCountEntries: (kind: 'surplus' | 'shrinkage', n: number, total: string, debit: string, credit: string): string =>
    `Productos que ya tienes: ${n === 1 ? 'se registrará 1 asiento' : `se registrarán ${importThousands(n)} asientos`} por las unidades que ${
      kind === 'surplus' ? 'se suman' : 'se restan'
    }, por ${total}${entryAccounts(debit, credit)}`,
  stockWithoutCost: (n: number): string =>
    `${plural(n, 'fila de inventario no trae costo', 'filas de inventario no traen costo')}. Sin costo no se registra asiento`,
  stockWithoutLocation: (n: number): string =>
    `${plural(n, 'fila con inventario espera', 'filas con inventario esperan')} que elijas su bodega`,
  stockBlocked: 'No podemos cargar el inventario',
  goToMapping: 'Ir a Mapeo de cuentas',

  // Files
  filesTitle: 'Archivos',
  filesSummary: (files: number, tables: number): string =>
    `${plural(files, 'archivo', 'archivos')} · ${plural(tables, 'tabla', 'tablas')}`,
  filesKept: (n: number): string => plural(n, 'hoja se guarda para consulta', 'hojas se guardan para consulta'),
  filesNotLoaded: (n: number): string => plural(n, 'hoja no se importa', 'hojas no se importan'),
  addFile: 'Agregar archivo',
  removeFile: (name: string): string => `Quitar archivo ${name}`,
  uploading: (percent: number): string => `Subiendo: ${percent} %`,
  pendingAnalysis: (n: number): string =>
    n === 1 ? 'Falta analizar 1 archivo: sus datos todavía no están abajo' : `Falta analizar ${n} archivos: sus datos todavía no están abajo`,
  pendingFile: 'Falta analizarlo',
  detected: (system: string, module: string): string => `Detectado: exportación de ${system} · ${module}`,
  tableGoesTo: (module: string): string => `Va a ${module}`,
  tableUndecided: 'Falta decir qué datos tiene',
  rowsRead: (n: number): string => plural(n, 'fila', 'filas'),
  ignored: { totals: 'No se importa: totales', empty: 'No se importa: vacía', duplicate: 'No se importa: duplicada' },
  leftOutTable: 'No se importa: la dejaste por fuera',
  importSheet: 'Importar esta hoja',
  importSheetAs: (name: string): string => `¿Qué datos tiene «${name}»?`,
  cancel: 'Cancelar',
  hiddenSheet: 'Hoja oculta: no se carga. Si la necesitas, muéstrala en Excel y vuelve a subir el archivo',
  /** A sheet of the archive (§18.3); one nobody knew has no name of its own. */
  archived: (label: string | null): string => `${label ?? 'Este tipo de dato'}: Se guarda para consulta`,
  changeDestination: 'Cambiar destino',
  changeDestinationOf: (name: string): string => `Cambiar destino de ${name}`,
  deferred: (label: string): string => `${label}: aún no se importa aquí`,
  deferredAccounting: (label: string): string =>
    `${label}: por ahora queda en solo consulta. Puedes verla y buscarla, pero no cambia tu contabilidad`,
  accountingScopeHeading: 'Tu contabilidad queda en solo consulta',
  accountingScopeNotice: (names: string): string =>
    `Tus hojas de ${names} se guardan para que las consultes, pero todavía no cambian tu contabilidad. Por ahora se cargan clientes, proveedores, productos, existencias y empleados.`,
  useTemplate: 'Usar Carga con plantilla',

  // Decisions
  questionOf: (n: number, total: number, module: string): string =>
    `Pregunta ${n} de ${total}${module ? ` · ${module}` : ''}`,
  answeredAll: (n: number): string => `Ver las ${importThousands(n)}`,
  questionPrevious: 'Pregunta anterior',
  questionNext: 'Pregunta siguiente',
  questionsHint: 'Lo demás ya lo reconocí.',
  fixTitle: 'Casi listo',
  errorsHint: 'Corrige lo que está en rojo o déjalo por fuera.',
  thenErrorsHint: 'Después corrige lo que está en rojo o déjalo por fuera.',
  blockedHint: 'Antes de cargar hay que resolver el aviso que ves en esta pantalla.',
  readyTitle: 'Todo en orden',
  readyHint: 'Dale una mirada a la tabla y carga cuando quieras.',
  nothingTitle: 'Nada nuevo por cargar',
  nothingHint: 'Puedes guardar el archivo para conservarlo completo.',
  answeredTitle: 'Ya respondiste',
  recognizedTitle: 'Lo que ya reconocí',
  decisionsTitle: (n: number): string => (n === 1 ? 'Te hago una pregunta' : `Te hago ${n} preguntas`),
  change: 'Cambiar',
  changeOf: (what: string): string => `Cambiar ${what}`,
  saveDecision: 'Guardar decisión',
  chooseOne: 'Elige una opción',
  saved: (what: string, option: string): string => `Guardado: ${what}: ${option}`,
  otherOption: 'Otro…',
  recommended: 'Recomendada',
  suggested: 'Sugerida',
  typedLabel: 'Escribe CARGAR para confirmar',
  typedWord: 'CARGAR',
  typedError: 'Escribe CARGAR para confirmar',
  origin: { rule: 'Lo reconocimos', cache: 'Recordado', classifier: 'Sugerido por IA', none: 'Elige tú' },
  highImpact: 'Esto cambia tu inventario: elige tú.',
  otherLocation: 'Elige una bodega',
  pendingColumns: (n: number, headers: readonly string[]): string => {
    const names = headers.slice(0, 3).map((header) => `«${header}»`).join(', ');
    const rest = headers.length - 3;
    const more = rest > 0 ? ` y ${rest} más` : '';
    return n === 1 ? `Elige qué hacer con la columna ${names}` : `Elige qué hacer con ${n} columnas: ${names}${more}`;
  },
  chooseColumns: 'Elegir',
  ignoreColumns: 'No importar estas columnas',
  ignoreColumn: 'No importar esta columna',
  retryAnalysis: 'Reintentar análisis',
  checkAgain: 'Validar de nuevo',
  accountingReady: 'Contabilidad lista: validamos tus datos otra vez',
  accountingWaits: 'Todavía falta configurar Contabilidad',
  discardOther: 'Descartar',
  discardOtherOf: (n: number): string => `Descartar la importación #${n}`,
  discardedOther: (n: number): string => `Descartaste la importación #${n}`,
  goToAccounting: 'Ir a Contabilidad',
  uploadReduced: 'Subir versión reducida',
  uploadCorrected: 'Subir versión corregida',
  uploadCorrectedOf: (name: string): string => `Subir versión corregida de ${name}`,
  /** Under a card whose answer was «Corregir el archivo». */
  fixHint: 'Corrige el archivo y súbelo otra vez: solo cambian sus filas',
  openImport: (n: number): string => `Abrir la importación #${n}`,

  // Table bar
  tablesLabel: 'Tablas encontradas',
  tableTab: (label: string, rows: number, errors: number): string =>
    `${label} ${importThousands(rows)}${errors ? ` · ${importThousands(errors)} con error` : ''}`,
  module: 'Módulo',
  moduleNone: 'No importar esta hoja',
  modulePlaceholder: 'Elige un módulo',
  movement: 'Qué hacer',
  movementPlaceholder: 'Elige',
  columns: 'Columnas',
  missingColumn: (field: string): string => `Falta elegir la columna de «${field}»`,
  optionalColumn: (field: string): string =>
    `Tu archivo no trae «${field}». Para guardarlo no hace falta; si está en otra columna, elígela`,
  choose: 'Elegir',
  columnsTruncated: (max: string): string =>
    `Se leyeron las primeras ${max} columnas. Las demás quedan en tu archivo guardado`,
  supplierColumn:
    'Columna «Proveedor»: Para crear proveedores, sube una hoja con su NIT o código. El dato queda en tu archivo guardado',
  priceTotal: (columns: string): string =>
    `${columns} puede ser el total de la fila. Impórtala como precio o costo solo si es de una unidad; si no, elige «No importar esta columna»`,
  priceTax: (columns: string): string =>
    `${columns}: el precio se guarda tal como está escrito. Revisa en Impuestos si el tuyo ya va incluido en el precio; si no coincide con el archivo, se cobrará de más o de menos`,
  countUsed: (used: string, columns: string): string => `La cantidad se toma de ${used}, que es lo contado, y no de ${columns}`,
  bringsTarget: (module: string): string => `Este archivo trae ${module}`,
  remembered: (when: string): string => `Recordado de tu importación del ${when}`,
  openingTotals: (debits: string, credits: string, difference: string): string =>
    `Débitos $${debits} · Créditos $${credits} · Diferencia $${difference}`,
  /** What was already recorded against what the file brings (§6.5, `opening_double_count`). */
  doubleCount: {
    caption: 'Saldos del archivo y ya registrados, por cuenta',
    account: 'Cuenta',
    file: 'En el archivo',
    recorded: 'Ya registrado',
    loads: 'Se carga',
    from: (codes: readonly string[]): string => `registrado en ${codes.join(', ')}`,
    first: (n: number): string => `Se muestran hasta ${n} cuentas`,
    subtree: 'Subcuenta del archivo',
  },
  /** What the balance brings against the customer advances of the import (§18.6.1, `opening_includes_advances`). */
  advances: {
    caption: 'Anticipos de clientes en tu balance y en esta importación',
    balance: 'Tu contabilidad trae',
    wallets: 'Saldos a favor',
    layaway: 'Planes separe',
    total: 'Suma de la importación',
    difference: 'Diferencia',
  },
  /** How the products sold by weight or measure are loaded (`format` of the whole table). */
  measure: {
    caption: 'Así quedan los productos',
    quantity: 'Cantidad en inventario',
    price: 'Precio de venta',
    cost: 'Costo',
    stockCost: 'Costo que se guarda',
    value: 'Valor del inventario',
    inexact: 'El costo no da exacto en la unidad pequeña: se guarda redondeado a dos decimales',
  },
  /** Which initial loads the history replaces (§6.5.1, `auto_entries_overlap`). */
  stockLoads: {
    title: 'O elige qué cargas de inventario inicial reemplaza tu archivo',
    hint: 'Primero verás cómo queda tu inventario; nada se carga todavía',
    detail: (from: string, to: string, count: number): string =>
      `${from === to ? from : `${from} a ${to}`} · ${plural(count, 'asiento', 'asientos')}`,
    otherStore: (store: string): string => `Es de otra tienda: ${store}`,
    see: 'Ver cómo quedaría',
    missing: 'Elige al menos una carga',
    picked: 'Ya ves cómo quedaría con las cargas que elegiste: escoge una opción y guarda la decisión',
  },
  /** A column nobody filled, with «Reemplazar» chosen for some repeated row. */
  emptyNotCleared: (header: string, field: string): string =>
    `La columna «${header}» viene vacía en todas las filas: con «Reemplazar», ese dato no se toca. Para borrarlo, asígnale «${field}» en Columnas`,
  /** The line that squares an opening balance: a row of the table nobody wrote (§14.5, D16). */
  plug: {
    added: 'La agrega Vendix',
    side: (amount: string, side: string): string => `$${amount} al ${side}`,
    change: 'Cambiar cuenta',
    option: 'Agregar una línea de cuadre',
    account: 'Cuenta del cuadre',
    equity: 'Apertura: patrimonio',
    refused: 'Esa cuenta no sirve para el cuadre: elige una cuenta de patrimonio que acepte movimientos',
  },
  doubtfulFormat: 'Hay columnas con un formato dudoso: revísalas en Columnas',

  // Columns
  columnsModalTitle: 'Así entendí tu archivo',
  columnsModalSubtitle: (known: number, total: number): string =>
    `Reconocí ${known} de ${plural(total, 'columna', 'columnas')}. Cambia la que no esté bien`,
  columnsHead: { file: 'En tu archivo', sample: 'Ejemplo', field: 'En Vendix' },
  columnState: { used: 'Se importa', out: 'No se importa', open: 'Falta elegir' },
  columnSamples: (samples: readonly string[]): string => (samples.length ? samples.join(' · ') : 'Sin datos en las primeras filas'),
  columnSelect: (header: string): string => `Dato de la columna «${header}»`,
  columnPlaceholder: 'Elige un dato',
  columnUnnamed: (position: number): string => `Columna ${position}`,
  columnDuplicate: (field: string): string => `«${field}» estaba en otra columna: esa queda sin importar`,
  required: 'obligatorio',
  close: 'Listo',

  // Filters
  filtersLabel: 'Filtrar filas',
  filters: {
    all: 'Todas',
    error: 'Por corregir',
    warning: 'Con dudas',
    repeated: 'Repetidos en el archivo',
    create: 'Nuevos',
    update: 'Se actualizan',
    changed: 'Se actualizan o reemplazan',
    existing: 'Ya existen',
    possible: 'Posibles repetidos',
    other_store: 'En otra tienda',
    excluded: 'Excluidas',
  },

  // Table
  tableLabel: (name: string): string => `Filas de ${name}`,
  rowNumber: 'Fila',
  whatToDo: 'Qué hacer',
  rowActions: 'Acciones',
  noRows: 'No hay filas con este filtro',
  noRowsAtAll: 'Esta tabla no tiene filas',
  /** By the data of the notice (`will_create_reference`). */
  createdNouns: { category_names: 'categoría', brand_name: 'marca' } as Readonly<Record<string, string | undefined>>,
  /** Categories and brands the load creates, once for all the rows on screen. */
  creates: (
    groups: readonly { noun: string; names: readonly string[] }[],
    { everything, allNames }: { everything: boolean; allNames: boolean },
  ): string => {
    const parts = groups.map(({ noun, names }) =>
      names.length === 1 ? `la ${noun} ${listOf(names)}` : `las ${noun}s ${listOf(names, allNames)}`,
    );
    const all = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} y ${parts[parts.length - 1]}` : parts[0];
    const verb = groups.length === 1 && groups[0].names.length === 1 ? 'se crea' : 'se crean';
    return everything ? `También ${verb} ${all}` : `En estas filas también ${verb} ${all}`;
  },
  createsAll: 'Ver todos los nombres',
  createsLess: 'Ver menos',
  /** In the cell that names it; `whole`: it is all the cell says. */
  createdNote: (names: readonly string[], whole: boolean): string =>
    whole
      ? 'Nueva: se crea al cargar'
      : names.length === 1
        ? `Nueva: ${listOf(names)} se crea al cargar`
        : `Nuevas: ${listOf(names, true)} se crean al cargar`,
  ignoredColumns: (names: readonly string[]): string =>
    `${plural(names.length, 'columna no se importa', 'columnas no se importan')}: ${listOf(names)}. ${names.length === 1 ? 'La ves' : 'Las ves'} en Columnas`,
  undecidedColumn: 'Elige qué es',
  exclude: 'Excluir',
  include: 'Incluir',
  excludeRow: (name: string): string => `Excluir ${name}`,
  includeRow: (name: string): string => `Incluir ${name}`,
  rowName: (n: number): string => `fila ${n}`,
  fix: 'Corregir',
  fixRow: (name: string): string => `Corregir ${name}`,
  moreFields: (n: number): string => `Ver ${plural(n, 'campo más', 'campos más')}`,
  editCell: (header: string, row: number): string => `${header}, fila ${row}`,
  gridHelp: 'Muévete con las flechas. Enter corrige la celda y Esc cancela. En «Qué hacer», Enter entra a las opciones, izquierda y derecha las recorren y Esc vuelve. Alt y flecha abajo va al siguiente pendiente',
  saveRow: 'Guardar cambios',
  rowNotSaved: 'No se guardó. Lo que escribiste sigue aquí: inténtalo de nuevo.',
  emptyCell: 'Sin dato',
  derived: { sku: 'Usamos el código de barras como SKU', code: 'Usamos el NIT como código del proveedor', phone: 'Lo tomamos del celular' } as Readonly<
    Record<string, string>
  >,
  derivedOther: 'Lo tomamos de otro dato de la fila',
  status: {
    create: 'Se crea',
    update: 'Se actualiza',
    replace: 'Se reemplaza',
    link: 'Se agrega a tu tienda',
    needs_key: 'Falta un código propio',
    error: 'Con error',
    excluded: 'Excluida',
    skip: 'No se carga',
    existing: 'Ya existe',
    possible: 'Posible repetido',
    other_store: 'En otra tienda',
  },
  errorsLabel: 'Motivos de los errores',
  errorGroup: (n: number | null, reason: string): string =>
    n === null ? reason : `${plural(n, 'fila', 'filas')}: ${reason}`,
  errorsLeft: (n: number): string => `y ${plural(n, 'motivo', 'motivos')} más: ${n === 1 ? 'sale' : 'salen'} aquí a medida que resuelvas estos`,
  sameValue: (n: number | null): string => (n === null || n === 1 ? 'Poner un valor' : `Poner el mismo valor a las ${importThousands(n)}`),
  excludeRows: (n: number | null): string =>
    n === null ? 'Excluir estas filas' : n === 1 ? 'Excluir esta fila' : `Excluir estas ${importThousands(n)} filas`,
  sameValueTitle: (field: string, n: number | null): string => (n === null ? field : `${field} para ${plural(n, 'fila', 'filas')}`),
  sameValueApply: (n: number | null): string => (n === null ? 'Aplicar' : `Aplicar a ${plural(n, 'fila', 'filas')}`),
  sameValueEmpty: 'Escribe un valor',

  // Repeated rows
  match: {
    get otherStore(): string {
      return importChoicesOn()
        ? 'Ya existe en otra tienda de tu organización'
        : 'Ya existe en otra tienda de tu organización. Podrás agregarlo a esta tienda en la próxima versión';
    },
    exists: (by: string, value: string): string => `Ya existe: mismo ${by} ${value}`.trim(),
    possible: (name: string): string => `Posible repetido: se llama igual que ${name}. Si es otro, escríbele su código o documento`,
    /** With the choices beside it, what to do is said by them. */
    possibleShort: (name: string): string => `Posible repetido: se llama igual que ${name}`,
    by: {
      sku: 'SKU',
      barcode: 'código de barras',
      document: 'documento',
      email: 'correo',
      code: 'código',
      nit: 'NIT',
      name: 'nombre',
    },
    open: (name: string): string => `Ver ${name}`,
    openHint: 'se abre en otra pestaña',
    openRecord: 'Ver el registro',
    get keep(): string {
      return importChoicesOn() ? 'Se deja como está' : 'Se deja como está. Pronto podrás actualizarlo o reemplazarlo';
    },
    changesTitle: 'Tu archivo trae distinto:',
    changingTitle: 'Lo que cambia:',
    noChanges: 'Tu archivo trae los mismos datos',
    empty: 'vacío',
    beforeLabel: 'Hoy:',
    afterLabel: 'En tu archivo:',
    changedLabel: 'Queda:',
    cleared: 'se borra',
    inLocation: (field: string, location: string): string => `${field} en ${location}`,
    changesStock: 'cambia tu inventario',
  },

  // What to do with the repeated ones (§18.4.3)
  choice: {
    labels: {
      update: 'Actualizar',
      replace: 'Reemplazar',
      create_separate: 'Crear aparte',
      keep: 'Dejar como está',
    } satisfies Record<ImportRowChoice, string>,
    /** Of a customer of another store only the link is added. */
    link: 'Agregar a esta tienda',
    ofRow: (row: number): string => `Qué hacer con la fila ${row}`,
    allTitle: 'Para todos los repetidos',
    allHelp:
      '«Actualizar» cambia solo lo que trae tu archivo. «Reemplazar» también borra lo que venga vacío. «Crear aparte» pide un código o documento nuevo en cada fila',
    groups: {
      existing: (n: number): string => `${plural(n, 'ya existe', 'ya existen')}: mismo código o documento`,
      possible: (n: number): string => `${plural(n, 'posible repetido', 'posibles repetidos')}: solo se llaman igual`,
      other_store: (n: number): string => `${plural(n, 'cliente', 'clientes')} de otra tienda de tu organización`,
    },
    now: (n: { update: number; replace: number; create_separate: number; keep: number; pending: number }, link: boolean): string =>
      [
        n.update && (link ? plural(n.update, 'se agrega', 'se agregan') : plural(n.update, 'se actualiza', 'se actualizan')),
        n.replace && plural(n.replace, 'se reemplaza', 'se reemplazan'),
        n.create_separate && plural(n.create_separate, 'espera un código propio', 'esperan un código propio'),
        n.keep && plural(n.keep, 'se deja como está', 'se dejan como están'),
        n.pending && `${importThousands(n.pending)} por corregir`,
      ]
        .filter(Boolean)
        .join(' · '),
    writeKey: (field: string): string => `Escribir ${field}`,
    noKeyColumn: (field: string): string =>
      `Tu archivo no trae la columna «${field}». Elige otra opción, o agrégala y sube el archivo otra vez`,
    savedRow: (row: number, choice: string, together: number): string =>
      `Guardado: fila ${row}: ${choice}${together > 0 ? `. También en ${plural(together, 'fila más', 'filas más')} del mismo producto` : ''}`,
    savedAll: (n: number, choice: string): string => `Guardado: ${plural(n, 'fila', 'filas')}: ${choice}`,
    left: (n: number): string =>
      n === 1
        ? '1 fila no admite esa opción y queda como estaba: repite otra fila de tu archivo'
        : `${importThousands(n)} filas no admiten esa opción y quedan como estaban: repiten otras filas de tu archivo`,
  },

  // Pages and AI
  pagesUnread: (pages: string): string => `${pages} sin leer`,
  writeByHand: 'Escribir a mano',
  aiUnavailable: 'Tu plan no incluye saldo de IA',
  aiUnavailableHelp: 'Puedes mapear todo a mano y escribir los datos de fotos y escaneados',
  withoutAi: 'Sin IA: las páginas sin leer se pueden escribir a mano',
  failedLeft: (pages: readonly string[]): string => `No pudimos excluir ${pages.join('; ')}. Lo demás sí quedó excluido`,
  failedLeftAll: (pages: readonly string[]): string => `No pudimos excluir ${pages.join('; ')}. Intenta de nuevo`,
  pagesOf: (pages: string, file: string): string => `${pages} de ${file}`,
  failedPages: (pages: string, file: string): string => `No pudimos leer ${pages} de ${file}`,
  rereadFailed: (pages: string, file: string): string => `No pudimos mejorar ${pages} de ${file}: conservan lo que tenían`,
  emptyManual: (page: string, file: string): string =>
    `Todavía no escribiste nada de ${page} de ${file}: sus datos no se cargarán`,
  writeIt: 'Escribirla',
  excludeOnePage: 'Excluir esta página',

  // Split (u2-10)
  splitTitle: 'Dividir en 2 importaciones',
  splitError: 'No pudimos dividir el archivo; intenta de nuevo',
  part: (part: number, total: number): string => `Parte ${part} de ${total}`,
  siblingPart: (part: number, n: number): string => `Ir a la parte ${part} (importación #${n})`,
  partOrder: (part: number): string => `Carga primero la parte ${part}: esta parte usa registros que se crean allí`,
  goToPart: (part: number): string => `Ir a la parte ${part}`,

  // Electronic documents
  received: {
    pending: 'Factura electrónica: se registra en Documentos recibidos',
    registering: 'Registrando en Documentos recibidos…',
    registered: 'Registrada en Documentos recibidos',
    failed: (why: string): string => `No pudimos registrarla en Documentos recibidos${why ? `: ${why}` : ''}`,
    register: 'Registrar en Documentos recibidos',
    retry: 'Reintentar',
  },

  // Assistant
  toPurchase: 'Llevar a la orden de compra',
  toDispatch: 'Llevar a la remisión',

  // Document
  document: {
    title: 'Datos del documento',
    invoiceTitle: 'Datos de la factura',
    origin: { sheet: 'Leído del archivo', pdf_text: 'Leído del PDF', ai: 'Leído por IA', manual: 'Escrito por ti' },
    missing: (key: string, label: string): string =>
      `Falta ${HEADER_NAMES[key] ?? `«${label}»`}`,
    matches: (name: string): string => `Coincide con: ${name}`,
    willCreate: 'Se creará',
    totalUnchecked: 'No pudimos comparar el total impreso con la suma de las líneas: revísalo contra el documento',
    save: 'Guardar datos',
    saved: 'Guardamos los datos del documento',
    doubt: 'Revisa este dato',
  },

  // Viewer
  viewer: {
    title: 'Documento original',
    open: 'Ver documento',
    hide: 'Ocultar documento',
    pageOf: (page: number, total: number | null): string => (total ? `pág. ${page} de ${total}` : `pág. ${page}`),
    previous: 'Página anterior',
    next: 'Página siguiente',
    enlarge: 'Ampliar',
    exclude: 'Excluir página',
    excluded: (rows: number): string => `Página excluida${rows > 0 ? `: ${plural(rows, 'fila quitada', 'filas quitadas')}` : ''}`,
    improve: 'Mejorar con IA',
    loading: 'Cargando la página',
    error: 'No pudimos mostrar esta página; intenta de nuevo',
    empty: 'Esta página no tiene texto para mostrar',
    truncatedText: 'Mostramos solo el comienzo del texto de esta página',
    imageAlt: (page: number, file: string): string => `Página ${page} de ${file}`,
    origin: { sheet: '', pdf_text: 'Leído del PDF', ai: 'Leído por IA', manual: 'Escrito a mano' },
  },

  // Corrections that go with the pages left out (how many: `reread.replaced`)
  editsLost: {
    exclude: { title: '¿Excluir y perder tus correcciones?', confirm: 'Excluir' },
    skip_ai: { title: '¿Seguir sin IA y perder tus correcciones?', confirm: 'Seguir sin IA' },
    error: 'No pudimos revisar si perderías correcciones; intenta de nuevo',
  },

  // Reading again with AI
  reread: {
    improveTitle: 'Mejorar con IA',
    retryTitle: 'Volver a intentar',
    confirm: 'Leer con IA',
    text: (kind: 'improve' | 'retry', n: number, percent: string | null): string => {
      const verb = kind === 'improve' ? 'Mejorar' : 'Volver a leer';
      const what = plural(n, 'página', 'páginas');
      return percent === null ? `${verb} ${what} usa saldo de IA` : `${verb} ${what} usa ${percent} de tu saldo de IA`;
    },
    /** Without the balance left: the part of what the plan brings in a month. */
    ofMonth: (kind: 'improve' | 'retry', n: number, percent: string): string =>
      `${kind === 'improve' ? 'Mejorar' : 'Volver a leer'} ${plural(n, 'página', 'páginas')} usa ${percent} del saldo de IA que tu plan trae en un mes`,
    lessThanOne: 'menos del 1 %',
    percent: (value: number): string => `≈ ${value} %`,
    replaced: (rows: number, edits: number): string => {
      if (rows <= 0) return edits > 0 ? `Perderás ${plural(edits, 'edición', 'ediciones')}` : '';
      const start = rows === 1 ? 'Se reemplazará 1 fila' : `Se reemplazarán ${importThousands(rows)} filas`;
      return `${start}${edits > 0 ? ` y perderás ${plural(edits, 'edición', 'ediciones')}` : ''}`;
    },
    left: (n: number): string =>
      n === 1 ? 'Quedará 1 página para la siguiente vez' : `Quedarán ${importThousands(n)} páginas para la siguiente vez`,
    noBalance: 'Tu saldo de IA todavía no alcanza para leer estas páginas',
    error: 'No pudimos preparar la lectura; intenta de nuevo',
    nothing: 'No hay páginas que se puedan leer otra vez',
    overLimit: (max: number): string =>
      `Se pueden leer hasta ${max} páginas a la vez y aquí hay más. Elige las que necesites desde «Ver documento»`,
  },

  // By hand
  manual: {
    title: (file: string): string => `Escribir a mano · ${file}`,
    question: '¿Qué datos hay en esta imagen?',
    questionPage: '¿Qué datos hay en esta página?',
    page: 'Página',
    pageOption: (page: number): string => `pág. ${page}`,
    start: 'Empezar a escribir',
    chooseModule: 'Elige qué datos hay',
    addRow: 'Agregar fila',
    removeRow: 'Quitar fila',
    removeRowOf: (name: string): string => `Quitar ${name}`,
    photo: 'Foto del documento',
    showPhoto: 'Ver la foto',
    hidePhoto: 'Ocultar la foto',
  },

  // Relations
  relations: {
    title: 'Lo que encontramos',
    /** Beside the modules, which already have their own cards. */
    linksTitle: 'Cómo se relaciona',
    linksSummary: (n: number): string => plural(n, 'relación', 'relaciones'),
    summary: (n: number): string => plural(n, 'módulo', 'módulos'),
    records: (n: number): string => plural(n, 'registro', 'registros'),
    edge: (from: string, to: string): string => `${from} usa ${to}`,
    counts: (matched: number, created: number): string =>
      [matched > 0 && plural(matched, 'coincide', 'coinciden'), created > 0 && plural(created, 'nueva', 'nuevas')]
        .filter(Boolean)
        .join(' · ') || 'Sin coincidencias',
    willCreate: (names: readonly string[], more: number): string =>
      `Se crearán: ${names.join(', ')}${more > 0 ? ` y ${importThousands(more)} más` : ''}`,
    withErrors: (n: number): string => `${importThousands(n)} con error`,
    edit: 'Cambiar relación',
    relate: 'Relacionar con…',
    list: 'Relaciones',
    question: (from: string, to: string): string => `¿Cómo se relacionan ${from} y ${to}?`,
    questionOpen: (from: string): string => `¿Con qué se relaciona ${from}?`,
    column: (from: string): string => `Columna de ${from}`,
    other: 'Se relaciona con',
    field: (to: string): string => `Campo de ${to}`,
    save: 'Guardar relación',
    none: 'No relacionar',
    missing: 'Elige la columna y con qué se relaciona',
    saved: 'Relación guardada',
    relatedTo: (module: string): string => `Se relaciona con ${module}`,
  },

  // Adjusting the columns of a document
  layout: {
    merge: 'Unir con la siguiente',
    mergeOf: (header: string): string => `Unir «${header}» con la siguiente`,
    split: 'Partir…',
    splitOf: (header: string): string => `Partir la columna «${header}»`,
    separator: 'Partir por',
    separators: {
      spaces: 'Dos o más espacios',
      semicolon: 'Punto y coma ( ; )',
      pipe: 'Barra ( | )',
      tab: 'Tabulación',
      text: 'Otro texto…',
    },
    separatorText: 'Texto que separa',
    separatorHelp: 'Entre 1 y 10 caracteres, con sus espacios. Ejemplo: « talla »',
    separatorMissing: 'Escribe el texto que separa, de 1 a 10 caracteres',
    preview: 'Así quedará',
    previewSame: 'Con ese separador la columna queda igual',
    apply: 'Partir columna',
    undoSplit: 'Volver a unir',
    undoSplitOf: (header: string): string => `Volver a unir «${header}»`,
    rowsTitle: 'Filas de la tabla',
    header: 'Usar esta fila como encabezados',
    headerOf: (row: number): string => `Usar la fila ${row} como encabezados`,
    selectRow: (row: number): string => `Marcar la fila ${row} para quitarla`,
    drop: (n: number): string => (n === 1 ? 'Quitar esta fila' : `Quitar estas filas${n > 0 ? ` (${n})` : ''}`),
    columnsMoved: 'El ajuste anterior unió columnas y cambió su orden: revisa la tabla y repite este ajuste',
    editsLost: (n: number): string =>
      `Cambiaste la forma de la tabla: ${n === 1 ? 'se perdió 1 edición' : `se perdieron ${importThousands(n)} ediciones`}`,
  },

  // Accounts nobody has yet (accounting rows)
  accountMissing: 'Elegir cuenta',
  createInChart: 'Crear en el PUC',
  accountFor: (code: string): string => `Cuenta para ${code}`,

  // Bar
  barLabel: 'Pendientes y carga',
  /** `others`: what keeps it from loading and is not a question, like a permission or an account. */
  counters: (errors: number, decisions: number, others: number): string =>
    [
      decisions && plural(decisions, 'pregunta por responder', 'preguntas por responder'),
      others && plural(others, 'pendiente por resolver', 'pendientes por resolver'),
      errors && plural(errors, 'fila con error quedará por fuera', 'filas con error quedarán por fuera'),
    ]
      .filter(Boolean)
      .join(' · ') || 'Sin pendientes',
  nextPending: 'Siguiente pendiente',
  nextWord: 'Siguiente',
  pendingWord: 'pendiente',
  load: (n: number, target: ImportTargetKey | null = null): string => {
    const [one, many] = FOUND_NAMES[target ?? ''] ?? ['registro', 'registros'];
    return n > 0 ? `Cargar ${plural(n, one, many)}` : 'Cargar registros';
  },
  saveFile: 'Guardar archivo',
} as const;

/** Why some pages could not be read with AI (§14.9). */
export const IMPORT_AI_PAGE_REASONS: Readonly<Record<ImportAiBatchReason, string>> = {
  provider_error: 'La IA no respondió a tiempo',
  rate_limited: 'La IA está ocupada; intenta en unos minutos',
  invalid_output: 'La IA devolvió algo que no pudimos entender',
  truncated:
    'La página tiene demasiados datos para leerla de una sola vez. Tu archivo está bien: puedes volver a intentar, escribirla a mano o excluirla',
  deferred: 'La IA todavía no lee este tipo de documento',
  skipped: 'No alcanzamos a leerlas',
};

/** «la pág. 3» · «las págs. 3–5 y 8». */
export function importPageList(pages: readonly number[], article = true): string {
  const sorted = [...new Set(pages)].sort((a, b) => a - b);
  const ranges: string[] = [];
  for (let i = 0; i < sorted.length; i += 1) {
    const from = sorted[i];
    while (sorted[i + 1] === sorted[i] + 1) i += 1;
    ranges.push(from === sorted[i] ? `${from}` : `${from}–${sorted[i]}`);
  }
  const list = ranges.length > 1 ? `${ranges.slice(0, -1).join(', ')} y ${ranges[ranges.length - 1]}` : (ranges[0] ?? '');
  const one = sorted.length === 1;
  return `${article ? (one ? 'la ' : 'las ') : ''}${one ? 'pág.' : 'págs.'} ${list}`;
}

/** Names of the movements (§5); a card of the server may bring only the key. */
export const IMPORT_MOVEMENT_LABELS: Readonly<Record<MovementKind, string>> = {
  create: 'Crear registros nuevos',
  update: 'Actualizar registros existentes',
  upsert: 'Crear los nuevos y actualizar los existentes',
  price_update: 'Actualizar solo precios',
  initial_stock: 'Stock inicial: crea tu inventario desde cero',
  stock_count: 'Conteo: reemplaza tu stock por esta cantidad',
  stock_adjustment: 'Ajuste: suma o resta al stock que ya tienes',
  purchase: 'Compra',
  document_lines: 'Líneas de documento',
  opening_balance: 'Saldo inicial',
  bank_statement: 'Extracto bancario',
  chart_upsert: 'Crear o actualizar cuentas',
  journal_entry: 'Asiento contable',
};

/** What a column points to without being a module that is imported. */
export const IMPORT_LOOKUP_LABELS: Readonly<Record<ImportLookupEntity, string>> = {
  categories: 'Categorías',
  brands: 'Marcas',
  locations: 'Bodegas',
  tax_categories: 'Impuestos',
  menus: 'Cartas',
  menu_sections: 'Secciones de la carta',
  roles: 'Roles',
  membership_plans: 'Planes de membresía',
};

export const importRelationLabel = (target: ImportRelationTarget): string =>
  isImportTargetKey(target) ? IMPORT_TARGET_LABELS[target] : IMPORT_LOOKUP_LABELS[target];

/** Data Vendix recognizes and does not load yet (§18.3). */
export const IMPORT_UNSUPPORTED_LABELS: Readonly<Record<ImportUnsupportedKind, string>> = {
  historical_sales: 'Ventas históricas',
  quotes: 'Cotizaciones',
  fixed_assets: 'Activos fijos',
  locations: 'Bodegas',
  bank_accounts: 'Cuentas bancarias',
  cost_centers: 'Centros de costo',
  payroll_history: 'Nómina liquidada',
  purchases_history: 'Compras anteriores',
  payments_history: 'Recibos y pagos anteriores',
  credit_notes: 'Notas crédito y débito',
  inventory_movements: 'Movimientos de inventario',
  cash_sessions: 'Cierres de caja',
  lodging_reservations: 'Reservas de alojamiento',
  commissions: 'Comisiones',
  settled_receivables: 'Cartera ya pagada',
  coupons: 'Cupones',
  promotions: 'Promociones',
  crm_records: 'Oportunidades, tareas y notas',
  vehicles: 'Vehículos',
  shipping_rates: 'Tarifas de envío',
  employee_advances: 'Anticipos de empleados',
  layaway_history: 'Planes separe terminados',
  bookings_history: 'Reservas anteriores',
  attachments: 'Documentos adjuntos',
  hidden_sheet: 'Hoja oculta',
  other: 'Este tipo de dato',
};

/** Values of a card that leave the sheet or the column out. */
export const IMPORT_LEAVE_OUT_VALUES: readonly string[] = ['skip', 'none', 'ignore'];

/** The name of an option as the person reads it. */
export function importOptionLabel(decision: Pick<ImportDecisionView, 'kind' | 'options'>, value: string): string {
  if (decision.kind === 'column_movement' && IMPORT_LEAVE_OUT_VALUES.includes(value)) {
    return 'No es stock: no importar esta columna';
  }
  if (decision.kind === 'puc_seed' && value === 'exclude') return 'No cargar las tablas contables';
  if (decision.kind === 'movement' || decision.kind === 'column_movement') {
    return IMPORT_MOVEMENT_LABELS[value as MovementKind] ?? value;
  }
  return decision.options.find((option) => option.value === value)?.label ?? value;
}

/** What each answer of the approval card does; the server only sends its name. */
export const IMPORT_APPROVAL_HINTS: Readonly<Record<string, string>> = {
  request: 'La carga espera a que los aprueben y sigue sola',
  exclude: 'Ese inventario queda como está; lo demás se carga',
};

/** What a card is about: its title when open and its name once decided. */
export interface ImportDecisionText {
  title: string;
  name: string;
}

/** Cards of accounting and governance: the server writes their message; the title here stands in without it. */
const MESSAGE_CARDS: Readonly<Partial<Record<ImportDecisionView['kind'], ImportDecisionText>>> = {
  approval: { title: 'Esta tienda exige aprobación para ajustes de inventario', name: 'Aprobación de ajustes' },
  period: { title: '¿A qué fecha son estos saldos?', name: 'Fecha de corte' },
  balance_columns: { title: '¿Qué columnas son el saldo al corte?', name: 'Columnas del saldo' },
  balance_sign: { title: '¿Cómo vienen los signos de los saldos?', name: 'Signo de los saldos' },
  result_accounts: { title: 'Tu balance trae cuentas de resultado', name: 'Cuentas de resultado' },
  opening_plug: { title: 'El balance no cuadra', name: 'Cuadre de apertura' },
  opening_includes_subledgers: {
    title: '¿Tus saldos contables ya incluyen el inventario y la cartera?',
    name: 'Inventario y cartera',
  },
  opening_double_count: {
    title: 'Ya registraste inventario o cartera con asiento: el balance los contaría dos veces',
    name: 'Saldos ya registrados',
  },
  opening_includes_advances: {
    title: '¿Tu balance ya incluye los anticipos de clientes?',
    name: 'Anticipos de clientes',
  },
  opening_includes_expenses: {
    title: '¿Tus saldos iniciales ya incluyen estos gastos?',
    name: 'Gastos anteriores a tus saldos iniciales',
  },
  layaway_stock: {
    title: 'No hay unidades suficientes para reservar los productos de estos planes separe',
    name: 'Unidades para planes separe',
  },
  opening_exists: { title: 'Parece que ya cargaste saldos iniciales', name: 'Saldos iniciales anteriores' },
  opening_overlap: {
    title: 'Ya hay asientos hasta esa fecha; los saldos iniciales se sumarán a ellos',
    name: 'Asientos anteriores',
  },
  auto_entries_overlap: {
    title: 'Vendix ya contabilizó asientos automáticos en esos periodos',
    name: 'Asientos automáticos',
  },
  journal_repeated: { title: 'Hay asientos que ya cargaste con otra importación', name: 'Asientos repetidos' },
  stock_difference: {
    title: 'Tus asientos no traen completo el inventario inicial que reemplazaron',
    name: 'Diferencia de inventario',
  },
  portfolio_overlap: {
    title: 'Tu cartera de apertura y tus asientos históricos mueven la misma cuenta: contaría dos veces',
    name: 'Cartera y asientos históricos',
  },
  puc_seed: {
    title: 'Tu tienda no tiene plan de cuentas: sembraremos el PUC colombiano y lo completaremos con tu archivo. La siembra no se deshace',
    name: 'Plan de cuentas',
  },
  puc_intermediate: { title: 'Se crearán las cuentas intermedias que faltan', name: 'Cuentas intermedias' },
  puc_existing_conflict: {
    title: 'Hay cuentas que ya existen con otros datos',
    name: 'Cuentas que ya existen',
  },
  puc_nature_conflict: {
    title: 'Hay cuentas con una naturaleza distinta a la de su cuenta padre',
    name: 'Naturaleza de las cuentas',
  },
  puc_leaf_with_entries: {
    title: 'Hay cuentas con movimientos: no pueden tener subcuentas nuevas',
    name: 'Cuentas con movimientos',
  },
  puc_leaf_mapped: {
    title: 'Hay cuentas de Mapeo de cuentas a las que tu archivo les crea subcuentas',
    name: 'Cuentas de Mapeo de cuentas',
  },
  reactivate_inactive: { title: 'Hay registros que estaban desactivados. ¿Qué hacemos con ellos?', name: 'Desactivados' },
};

const detail = (decision: Pick<ImportDecisionView, 'details'>, key: string): string => {
  const value = decision.details?.[key];
  return typeof value === 'string' ? value.trim() : '';
};

/** D17 asks apart for each part of the balance; `column` says which. */
const SUBLEDGER_CARDS: Readonly<Record<string, ImportDecisionText>> = {
  stock: { title: '¿Tus saldos contables ya incluyen el inventario?', name: 'Inventario del balance' },
  receivables: { title: '¿Tus saldos contables ya incluyen la cartera de clientes?', name: 'Cartera de clientes del balance' },
  payables: { title: '¿Tus saldos contables ya incluyen la cartera de proveedores?', name: 'Cartera de proveedores del balance' },
};

/** The card of opening portfolio about documents already in Cartera or in the file, not about balances. */
const repeatsDocuments = (decision: Pick<ImportDecisionView, 'kind' | 'details'>): boolean =>
  decision.kind === 'opening_double_count' && Number(decision.details?.['documents'] ?? 0) > 0;

/** The card of the customers that already have an opening balance in their favour (§18.6.1). */
const repeatsBalances = (decision: Pick<ImportDecisionView, 'kind' | 'details'>): boolean =>
  decision.kind === 'opening_double_count' && Number(decision.details?.['wallets'] ?? 0) > 0;

/** «¿Se vende por peso?»: a `format` of the whole table, which no column answers. */
export const importIsMeasureDecision = (decision: { kind: ImportDecisionView['kind']; column?: string | null }): boolean =>
  decision.kind === 'format' && decision.column === 'measure';

/** The card of the layaway plans that look like one already there (u6-10). */
const repeatsLayaways = (decision: Pick<ImportDecisionView, 'kind' | 'details'>): boolean =>
  decision.kind === 'opening_double_count' && Number(decision.details?.['plans'] ?? 0) > 0;

/** Title of each card (§14.5). `sheet` and `column` as the file names them; `target` tells a purchase from an adjustment. */
export function importDecisionText(
  decision: Pick<ImportDecisionView, 'kind' | 'details' | 'options'> & { column?: string | null },
  where: { sheet: string; column: string; target?: ImportTargetKey | null },
): ImportDecisionText {
  const keys = Number(decision.details?.['keys'] ?? 0);
  const offers = (value: string): boolean => decision.options.some((option) => option.value === value);
  const card = MESSAGE_CARDS[decision.kind];
  if (decision.kind === 'opening_double_count' && card) {
    // One card per account: each one says which, also once it is answered.
    const code = detail(decision, 'account_code');
    if (code) {
      return { title: detail(decision, 'message') || `¿En qué subcuenta del archivo está ${code}?`, name: `Ya registrado en ${code}` };
    }
    // The same kind asks, apart, whether the accounts that end on the other side are right.
    if (decision.column === 'sides') return { title: detail(decision, 'message') || card.title, name: 'Cuentas con el saldo al otro lado' };
    if (decision.column === 'absent') return { title: detail(decision, 'message') || card.title, name: 'Cuentas que dijiste que no están' };
  }
  if (decision.kind === 'opening_includes_subledgers') {
    const own = SUBLEDGER_CARDS[decision.column ?? ''];
    if (own) return { title: detail(decision, 'message') || own.title, name: own.name };
  }
  if (decision.kind === 'opening_includes_advances' && card) {
    // One card per account: each one says which.
    const code = detail(decision, 'account_code');
    return { title: detail(decision, 'message') || card.title, name: code ? `${card.name} en ${code}` : card.name };
  }
  if (card) {
    const name = repeatsDocuments(decision)
      ? 'Documentos repetidos'
      : repeatsBalances(decision)
        ? 'Saldos a favor repetidos'
        : repeatsLayaways(decision)
          ? 'Planes separe repetidos'
          : card.name;
    return { title: detail(decision, 'message') || card.title, name };
  }
  switch (decision.kind) {
    case 'target':
      return { title: `¿Qué datos tiene «${where.sheet}»?`, name: `Datos de «${where.sheet}»` };
    case 'movement':
      return { title: '¿Qué hacemos con estas cantidades?', name: `Cantidades de «${where.sheet}»` };
    case 'column_movement':
      return { title: `¿Qué hacemos con la columna «${where.column}»?`, name: `Columna «${where.column}»` };
    case 'location': {
      // «Crear esta bodega»: the warehouses the sheet names and the store does not have.
      if (decision.column === 'new') {
        const named = decision.details?.['names'];
        const names = Array.isArray(named) ? named.map(String) : [];
        return names.length === 1
          ? { title: `No tienes la bodega «${names[0]}». ¿La creamos?`, name: 'Bodega nueva' }
          : { title: `Hay ${names.length} bodegas que no tienes. ¿Las creamos?`, name: 'Bodegas nuevas' };
      }
      return where.target === 'purchase_orders'
        ? { title: '¿A qué bodega llega esta compra?', name: 'Bodega de la compra' }
        : { title: '¿A qué bodega entra este inventario?', name: 'Bodega' };
    }
    case 'supplier':
      return { title: '¿Quién es el proveedor de esta factura?', name: 'Proveedor' };
    case 'purchase_lines': {
      const lines = Number(decision.details?.['lines'] ?? 0);
      return {
        title:
          lines > 0
            ? `${plural(lines, 'línea no está', 'líneas no están')} en tu catálogo. ¿Qué hacemos con ${lines === 1 ? 'ella' : 'ellas'}?`
            : '¿Qué hacemos con las líneas que no están en tu catálogo?',
        name: 'Líneas sin producto',
      };
    }
    case 'segment':
      return { title: '¿A qué segmento entran estos clientes?', name: 'Segmento' };
    case 'relation': {
      // A service of the opening bookings is not a column of the file: the card says which one it is.
      const about = detail(decision, 'service') || where.column || where.sheet;
      return { title: detail(decision, 'message') || `¿Con qué se relaciona «${about}»?`, name: `Relación de «${about}»` };
    }
    case 'duplicate':
      return {
        title: keys > 0 ? `${plural(keys, 'registro se repite', 'registros se repiten')} en el archivo` : 'Hay registros repetidos en el archivo',
        name: 'Duplicados',
      };
    case 'price_change':
      return { title: 'Hay precios que cambian más de la mitad', name: 'Cambios de precio' };
    case 'column':
      return { title: `¿Qué es la columna «${where.column}»?`, name: `Columna «${where.column}»` };
    case 'format':
      if (importIsMeasureDecision(decision)) return { title: detail(decision, 'message') || '¿Se venden por peso o medida?', name: 'Cómo se venden' };
      if (offers('dmy')) return { title: `¿Cómo vienen las fechas de «${where.column}»?`, name: `Fechas de «${where.column}»` };
      if (offers('comma')) return { title: `¿Cómo vienen los decimales de «${where.column}»?`, name: `Decimales de «${where.column}»` };
      if (offers('split')) return { title: `¿Partimos la columna «${where.column}»?`, name: `Partir «${where.column}»` };
      return { title: `¿Quitamos la unidad de «${where.column}»?`, name: `Unidad de «${where.column}»` };
    case 'row_limit': {
      const reason = detail(decision, 'reason');
      // Too big for one import, and not asked to divide in 2 (u6-12).
      if (reason && Array.isArray(decision.details?.['large_options'])) return { title: reason, name: 'Archivo muy grande' };
      return { title: `No pudimos dividir tu archivo${reason ? `: ${reason}` : ''}`, name: 'Máximo de filas' };
    }
    case 'staging_capacity':
      return {
        title: `Tienes ${importThousands(Number(decision.details?.['live_rows'] ?? 0))} filas en importaciones abiertas; termina o descarta una para analizar esta`,
        name: 'Importaciones abiertas',
      };
    case 'fiscal_not_ready': {
      const missing = decision.details?.['missing'];
      const list = Array.isArray(missing) ? missing.filter((item): item is string => typeof item === 'string') : [];
      return {
        title: `Antes de cargar contabilidad${list.length ? `: ${list.join(' · ')}` : ', termina de configurarla'}`,
        name: 'Contabilidad',
      };
    }
    case 'document_total':
      // The batches of a file against its stock (u6-08): the server says both figures.
      if (decision.column === 'batches') return { title: detail(decision, 'message') || 'Los lotes no suman la existencia de tu archivo', name: 'Lotes y existencia' };
      return { title: detail(decision, 'reason') || 'El total impreso no coincide con la suma de las líneas', name: 'Total del documento' };
    default:
      return { title: detail(decision, 'message') || 'Necesitamos que elijas cómo seguir', name: 'Decisión' };
  }
}

/** What the person accepts by typing CARGAR; it is shown next to the field. */
const TYPED_CONSEQUENCE: Readonly<Partial<Record<ImportDecisionView['kind'], string>>> = {
  opening_double_count: 'Inventario y cartera quedarán dos veces',
  opening_includes_advances: 'Tu contabilidad trae menos de lo que dices que incluye: al usar esos anticipos, la cuenta quedará en contra por lo que falta',
  opening_exists: 'Los saldos iniciales quedarán dos veces',
  opening_overlap: 'Los saldos iniciales se sumarán a lo que ya está contabilizado',
  result_accounts: 'Las cuentas de resultado quedarán con saldo en el año nuevo',
  journal_repeated: 'Esos asientos quedarán contados dos veces',
  stock_difference: 'El inventario quedará con esa diferencia, que ajusta tu contador, y podrás cerrar el mes',
  opening_includes_subledgers: 'Se carga sin asiento y tu contabilidad quedará con esa diferencia, que ajusta tu contador',
  portfolio_overlap: 'Esa cuenta quedará con los dos valores sumados',
  puc_leaf_with_entries: 'La cuenta tiene movimientos y pasará a agrupar subcuentas',
  puc_leaf_mapped: 'Los asientos automáticos seguirán cayendo en la cuenta que agrupa',
};

/** «Sí» of D17, `yes:<balance>:<load>` per set of books, read like the server does (`adapters/import-subledgers-answer.ts`). */
const SUBLEDGERS_YES = /^yes:(-?\d+\.\d{2}:\d+\.\d{2}(?:\+-?\d+\.\d{2}:\d+\.\d{2})*)$/;
function needsTypedSubledgers(value: string): boolean {
  const pairs = SUBLEDGERS_YES.exec(value)?.[1].split('+') ?? [];
  return pairs.some((pair) => {
    const [balance, load] = pair.split(':');
    return balance !== load;
  });
}

/** Answers of `portfolio_overlap` that carry amounts, read like the server does (`accounting/portfolio-overlap.ts`). */
const PORTFOLIO_INCLUDED = /^included:(-?\d+\.\d{2}):(\d+\.\d{2})$/;
const PORTFOLIO_POST = /^post:(-?\d+\.\d{2})$/;
function needsTypedPortfolio(value: string): boolean {
  if (value.startsWith('load:')) return true;
  const [, entries, documents] = PORTFOLIO_INCLUDED.exec(value) ?? [];
  if (entries !== undefined) return entries !== documents;
  return Number(PORTFOLIO_POST.exec(value)?.[1] ?? 0) > 0;
}

export function importTypedConsequence(decision: Pick<ImportDecisionView, 'kind' | 'details'>, value: string | null = null): string {
  if (repeatsDocuments(decision)) return 'Esos documentos quedarán dos veces en Cartera';
  if (decision.kind === 'opening_double_count' && value?.startsWith('absent_ok:')) return 'Si es lo mismo, esas cuentas quedarán dos veces';
  if (repeatsBalances(decision)) return 'Esos clientes quedarán con los dos saldos a favor';
  if (repeatsLayaways(decision)) return 'Esos planes separe quedarán dos veces: sus productos apartados y lo abonado se cuentan de nuevo';
  const sources = decision.details?.['sources'];
  if (decision.kind === 'opening_double_count' && Array.isArray(sources) && (sources.includes('advances') || sources.includes('layaway'))) {
    return 'Lo que ya registraste quedará dos veces en tu contabilidad';
  }
  if (decision.kind === 'portfolio_overlap' && PORTFOLIO_INCLUDED.test(value ?? '')) {
    return 'La cartera se carga sin asiento y la cuenta quedará con esa diferencia, que ajusta tu contador';
  }
  if (decision.kind !== 'auto_entries_overlap') return TYPED_CONSEQUENCE[decision.kind] ?? '';
  const answer = importAutoEntriesAnswer(value);
  return [
    answer?.autos === 'import_anyway' && 'Esos periodos quedarán contabilizados dos veces',
    answer?.stock?.kind === 'keep' && 'El inventario quedará contado dos veces',
    answer?.stock?.kind === 'revert' && answer.stock.differs && 'El inventario quedará con una diferencia que ajusta tu contador',
  ]
    .filter(Boolean)
    .join('. ');
}

/**
 * Answer of `auto_entries_overlap`, read like the server does
 * (`accounting/auto-entries-choice.ts`): what to do with the automatic entries
 * and, after `;`, with the initial stock. `marked`: it accepts figures already
 * seen; without the mark it only picks groups, to see theirs.
 */
export interface ImportAutoEntriesAnswer {
  autos: 'exclude' | 'import_anyway' | null;
  stock: { kind: 'keep' } | { kind: 'revert'; groups: string[]; differs: boolean; marked: boolean } | null;
}

const GROUP_KEY = /^[rd]\d+s\d+$/;
const REVERT = /^revert=([^!~]+)(!?)(?:~([0-9a-f]{12}))?$/;

export function importAutoEntriesAnswer(value: string | null | undefined): ImportAutoEntriesAnswer | null {
  if (!value) return null;
  const out: ImportAutoEntriesAnswer = { autos: null, stock: null };
  for (const part of value.split(';')) {
    if ((part === 'exclude' || part === 'import_anyway') && !out.autos && !out.stock) out.autos = part;
    else if (part === 'keep' && !out.stock) out.stock = { kind: 'keep' };
    else if (!out.stock) {
      const [, listed, differs, mark] = REVERT.exec(part) ?? [];
      const groups = listed?.split('+') ?? [];
      if (groups.length === 0 || new Set(groups).size !== groups.length || !groups.every((key) => GROUP_KEY.test(key))) return null;
      out.stock = { kind: 'revert', groups, differs: differs === '!', marked: !!mark };
    } else return null;
  }
  return out;
}

/** Only picks other initial loads: the card comes back with their figures. */
export function importPicksLoads(decision: Pick<ImportDecisionView, 'kind'>, value: string | null): boolean {
  const stock = decision.kind === 'auto_entries_overlap' ? importAutoEntriesAnswer(value)?.stock : null;
  return stock?.kind === 'revert' && !stock.marked;
}

/** The answers that load anyway: only they ask to type CARGAR (§14.5), like the server checks them. */
export function importNeedsTyped(
  decision: Pick<ImportDecisionView, 'kind' | 'requires_typed_confirmation'> & Partial<Pick<ImportDecisionView, 'details'>>,
  value: string | null,
): boolean {
  if (!decision.requires_typed_confirmation || !value) return false;
  switch (decision.kind) {
    case 'opening_exists':
      // Replacing one that lives beside another leaves those balances twice.
      return value === 'load_anyway' || /^replace:\d+\+/.test(value);
    case 'opening_double_count':
      return value === 'load_anyway' || value.startsWith('absent_ok:');
    case 'opening_overlap':
      return value === 'load_anyway';
    case 'opening_includes_advances': {
      // Only the answers that declare more than the books bring.
      const short = decision.details?.['missing'] as Record<string, unknown> | undefined;
      return Number(short?.[value] ?? 0) > 0;
    }
    case 'journal_repeated':
      return value.startsWith('load_anyway:');
    case 'stock_difference':
      return true;
    case 'opening_includes_subledgers':
      return needsTypedSubledgers(value);
    case 'portfolio_overlap':
      return needsTypedPortfolio(value);
    case 'result_accounts':
      return value === 'load_december';
    case 'auto_entries_overlap': {
      const answer = importAutoEntriesAnswer(value);
      if (!answer || importPicksLoads(decision, value)) return false;
      return answer.autos === 'import_anyway' || answer.stock?.kind === 'keep' || (answer.stock?.kind === 'revert' && answer.stock.differs);
    }
    case 'puc_leaf_with_entries':
    case 'puc_leaf_mapped':
      return value === 'create';
    default:
      return !IMPORT_LEAVE_OUT_VALUES.includes(value) && value !== 'fix' && value !== 'exclude';
  }
}

/** What stays after undoing the import. */
export const importLastingText = (decision: Pick<ImportDecisionView, 'kind' | 'options'>): string => {
  if (decision.kind === 'puc_seed') return 'Este cambio queda aunque deshagas la importación';
  return '';
};
