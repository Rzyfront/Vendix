import type {
  ImportDecisionView,
  ImportRowChoice,
  ImportTargetKey,
  ImportUnsupportedKind,
  MovementKind,
} from '../../../../../../../shared/constants/imports-contract';
import { IMPORT_ENABLED_SCOPE } from '../../../../../../../shared/constants/import-decisions';
import { importThousands } from './common';

/** Texts of «Revisar» (ODD §14.4, §14.5, §14.9 «Entrega básica»). */

const plural = (n: number, one: string, many: string): string => `${importThousands(n)} ${n === 1 ? one : many}`;

/** The phase lets the person choose what to do with the repeated ones; before, they are only shown. */
export const importChoicesOn = (): boolean => IMPORT_ENABLED_SCOPE.existing_choices.some((choice) => choice !== 'keep');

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

export const IMPORT_REVIEW_COPY = {
  title: 'Revisa lo que encontramos',
  found: (rows: number, target: ImportTargetKey | null): string => {
    const [one, many] = FOUND_NAMES[target ?? ''] ?? ['registro', 'registros'];
    return `Encontré ${plural(rows, one, many)}`;
  },
  foundIn: (rows: number, tables: number): string =>
    `Encontré ${plural(rows, 'registro', 'registros')} en ${tables} tablas`,
  foundModules: (rows: number, modules: number): string =>
    `Encontré ${plural(rows, 'registro', 'registros')} en ${modules} módulos`,

  // One card per module, when the file brings several
  overview: {
    label: 'Lo que encontramos, por módulo',
    hint: 'Toca cualquiera para revisarlo.',
    back: 'Ver todos los módulos',
    records: (n: number): string => plural(n, 'registro', 'registros'),
    parts: ({ create, update, kept }: { create: number; update: number; kept: number }): string =>
      [
        create && plural(create, 'nuevo', 'nuevos'),
        update && plural(update, 'se actualiza', 'se actualizan'),
        kept && plural(kept, 'ya existe', 'ya existen'),
      ]
        .filter(Boolean)
        .join(' · '),
    state: (
      state: 'ready' | 'nothing_new' | 'question' | 'errors' | 'column' | 'blocked' | 'undecided',
      errors: number,
    ): string =>
      ({
        ready: 'Listo',
        nothing_new: 'Nada nuevo por cargar',
        question: 'Falta tu respuesta',
        errors: `${importThousands(errors)} por corregir`,
        column: 'Falta elegir una columna',
        blocked: 'Sin permiso para cargarlo',
        undecided: 'Falta decir qué datos tiene',
      })[state],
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
  removeAfterChanges: 'Los datos cambiaron mientras revisabas. Ya ves lo último: si quieres, quita el archivo otra vez',
  saveError: 'No pudimos guardar el cambio; intenta de nuevo',
  loadError: 'No pudimos cargar las filas; intenta de nuevo',
  retry: 'Reintentar',
  busy: 'Estamos guardando un cambio. Intenta de nuevo en unos segundos',
  cannotConfirm:
    'Todavía no podemos cargar esta importación. Vuelve a intentarlo; si sigue igual, deja por fuera la hoja con problemas o sube otra vez el archivo',
  subscriptionState: 'Tu suscripción no está activa: no podemos cargar datos',
  goToSubscription: 'Ir a mi suscripción',
  noPermission: (module: string): string => `No tienes permiso para cargar ${module}: no se cargarán`,
  noPermissionColumn: (header: string): string =>
    `No tienes permiso para cargar inventario: la columna «${header}» no se cargará`,
  leaveOut: 'Dejar por fuera',
  sameNameAcrossFiles: (module: string): string =>
    `Trajiste ${module.toLowerCase()} en más de un archivo: los que se llaman igual se avisan dentro de un mismo archivo, no entre archivos`,

  // Summary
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
  leftOutParts: (parts: { errors: number; excluded: number; skipped: number; leftOut: number; outOfScope: number }): string =>
    [
      parts.errors && `${importThousands(parts.errors)} con error`,
      parts.excluded && plural(parts.excluded, 'excluida', 'excluidas'),
      parts.skipped && plural(parts.skipped, 'omitida', 'omitidas'),
      parts.leftOut && `${importThousands(parts.leftOut)} en hojas que dejaste por fuera`,
      parts.outOfScope && `${importThousands(parts.outOfScope)} fuera de alcance`,
    ]
      .filter(Boolean)
      .join(' · '),
  nothingToLoad: (reasons: string): string =>
    `No hay registros nuevos por cargar${reasons ? `: ${reasons}` : ''}. Guarda el archivo para conservarlo completo`,
  nothingReasons: (n: { existing: number; outOfScope: number; errors: number; leftOut: number }): string =>
    [
      n.existing && plural(n.existing, 'ya existe', 'ya existen'),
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
      ? `Se registrará 1 asiento por ${total}: ${debit} contra ${credit}`
      : `Se registrarán ${importThousands(n)} asientos, uno por producto o variante, por ${total} en total: ${debit} contra ${credit}`,
  /** Counts of products the store already had: what is over and what is missing post to different accounts. */
  stockCountEntries: (kind: 'surplus' | 'shrinkage', n: number, total: string, debit: string, credit: string): string =>
    `Productos que ya tienes: ${n === 1 ? 'se registrará 1 asiento' : `se registrarán ${importThousands(n)} asientos`} por las unidades que ${
      kind === 'surplus' ? 'se suman' : 'se restan'
    }, por ${total}: ${debit} contra ${credit}`,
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
  unsupported: (label: string): string => `${label}: Se podrá cargar en la próxima versión. Tu archivo queda guardado.`,
  deferred: (label: string): string => `${label}: aún no se importa aquí`,
  useTemplate: 'Usar Carga con plantilla',

  // Decisions
  questionOf: (n: number, total: number): string => `Pregunta ${n} de ${total}`,
  questionPrevious: 'Pregunta anterior',
  questionNext: 'Pregunta siguiente',
  questionsHint: 'Lo demás ya lo reconocí.',
  fixTitle: 'Casi listo',
  fixHint: 'Corrige lo que está en rojo o déjalo por fuera.',
  blockedHint: 'Antes de cargar hay que resolver el aviso que ves en esta pantalla.',
  readyTitle: 'Todo en orden',
  readyHint: 'Dale una mirada a la tabla y carga cuando quieras.',
  nothingTitle: 'Nada nuevo por cargar',
  nothingHint: 'Puedes guardar el archivo para conservarlo completo.',
  answeredTitle: 'Ya respondiste',
  recognizedTitle: 'Lo que ya reconocí',
  decisionsTitle: (n: number): string => (n === 1 ? 'Necesitamos 1 decisión' : `Necesitamos ${n} decisiones`),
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
  bringsTarget: (module: string): string => `Este archivo trae ${module}`,
  remembered: (when: string): string => `Recordado de tu importación del ${when}`,
  openingTotals: (debits: string, credits: string, difference: string): string =>
    `Débitos $${debits} · Créditos $${credits} · Diferencia $${difference}`,
  openingPlug: (line: string, account: string, side: string, amount: string): string =>
    `Vendix agrega la línea «${line}» en ${account}: $${amount} al ${side}`,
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
  ignoredColumns: (n: number): string =>
    `${plural(n, 'columna no se importa', 'columnas no se importan')}: ${n === 1 ? 'la ves' : 'las ves'} en Columnas`,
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
  emptyCell: 'Sin dato',
  derived: { sku: 'Usamos el código de barras como SKU', code: 'Usamos el NIT como código del proveedor' } as Readonly<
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
  load: (n: number): string => (n > 0 ? `Cargar ${plural(n, 'registro', 'registros')}` : 'Cargar registros'),
  saveFile: 'Guardar archivo',
} as const;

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

/** «¿Se vende por peso?»: a `format` of the whole table, which no column answers. */
export const importIsMeasureDecision = (decision: { kind: ImportDecisionView['kind']; column?: string | null }): boolean =>
  decision.kind === 'format' && decision.column === 'measure';

/** Title of each card (§14.5). `sheet` and `column` as the file names them. */
export function importDecisionText(
  decision: Pick<ImportDecisionView, 'kind' | 'details' | 'options'>,
  where: { sheet: string; column: string },
): ImportDecisionText {
  const keys = Number(decision.details?.['keys'] ?? 0);
  const offers = (value: string): boolean => decision.options.some((option) => option.value === value);
  switch (decision.kind) {
    case 'target':
      return { title: `¿Qué datos tiene «${where.sheet}»?`, name: `Datos de «${where.sheet}»` };
    case 'movement':
      return { title: '¿Qué hacemos con estas cantidades?', name: `Cantidades de «${where.sheet}»` };
    case 'column_movement':
      return { title: `¿Qué hacemos con la columna «${where.column}»?`, name: `Columna «${where.column}»` };
    case 'location':
      return { title: '¿A qué bodega entra este inventario?', name: 'Bodega' };
    case 'duplicate':
      return {
        title: keys > 0 ? `${plural(keys, 'registro se repite', 'registros se repiten')} en el archivo` : 'Hay registros repetidos en el archivo',
        name: 'Duplicados',
      };
    case 'reactivate_inactive':
      return { title: 'Hay registros que estaban desactivados. ¿Qué hacemos con ellos?', name: 'Desactivados' };
    case 'approval':
      return {
        title: typeof decision.details?.['message'] === 'string' ? (decision.details['message'] as string) : 'Esta tienda exige aprobación para ajustes de inventario',
        name: 'Aprobación de ajustes',
      };
    case 'price_change':
      return { title: 'Hay precios que cambian más de la mitad', name: 'Cambios de precio' };
    case 'column':
      return { title: `¿Qué es la columna «${where.column}»?`, name: `Columna «${where.column}»` };
    case 'format':
      if (importIsMeasureDecision(decision)) {
        const message = decision.details?.['message'];
        return { title: typeof message === 'string' && message ? message : '¿Se venden por peso o medida?', name: 'Cómo se venden' };
      }
      if (offers('dmy')) return { title: `¿Cómo vienen las fechas de «${where.column}»?`, name: `Fechas de «${where.column}»` };
      if (offers('comma')) return { title: `¿Cómo vienen los decimales de «${where.column}»?`, name: `Decimales de «${where.column}»` };
      if (offers('split')) return { title: `¿Partimos la columna «${where.column}»?`, name: `Partir «${where.column}»` };
      return { title: `¿Quitamos la unidad de «${where.column}»?`, name: `Unidad de «${where.column}»` };
    case 'row_limit':
      return {
        title: typeof decision.details?.['reason'] === 'string' ? (decision.details['reason'] as string) : 'Este archivo trae más filas de las que se pueden cargar',
        name: 'Máximo de filas',
      };
    case 'staging_capacity':
      return {
        title: `Tienes ${importThousands(Number(decision.details?.['live_rows'] ?? 0))} filas en importaciones abiertas; termina o descarta una para analizar esta`,
        name: 'Importaciones abiertas',
      };
    case 'document_total':
      return {
        title: typeof decision.details?.['reason'] === 'string' ? (decision.details['reason'] as string) : 'El total impreso no coincide con la suma de las líneas',
        name: 'Total del documento',
      };
    default:
      return { title: 'Necesitamos que elijas cómo seguir', name: 'Decisión' };
  }
}
