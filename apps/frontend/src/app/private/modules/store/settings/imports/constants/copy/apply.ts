import { IMPORT_ENABLED_SCOPE } from '../../../../../../../shared/constants/import-decisions';
import type { ImportRowOutcome } from '../../../../../../../shared/constants/imports-contract';
import { importThousands } from './common';

/**
 * Texts of «Confirmar», «Cargando» and «Listo» (ODD §14.4, §14.9). The ones about
 * undoing follow the delivery: while it is off (§14.9 «Entrega básica») none of
 * them says that a load can be undone.
 */

const plural = (n: number, one: string, many: string): string => `${importThousands(n)} ${n === 1 ? one : many}`;

type StockMovement = 'initial_stock' | 'stock_count' | 'stock_adjustment';
const STOCK_KINDS: Readonly<Record<StockMovement, string>> = {
  initial_stock: 'Stock inicial',
  stock_count: 'Conteo',
  stock_adjustment: 'Ajuste de inventario',
};

/** «18 categorías y 1 marca» */
const references = (categories: number, brands: number): string =>
  [categories > 0 && plural(categories, 'categoría', 'categorías'), brands > 0 && plural(brands, 'marca', 'marcas')]
    .filter(Boolean)
    .join(' y ');

export const IMPORT_CONFIRM_COPY = {
  back: 'Volver a revisar',
  linesLabel: 'Lo que va a pasar',
  /** «Crear 51 · Actualizar 28 · Dejar 1» */
  tally: (n: { create: number; update: number; replace: number; keep: number }): string =>
    [
      n.create && `Crear ${importThousands(n.create)}`,
      n.update && `Actualizar ${importThousands(n.update)}`,
      n.replace && `Reemplazar ${importThousands(n.replace)}`,
      n.keep && `Dejar ${importThousands(n.keep)}`,
    ]
      .filter(Boolean)
      .join(' · '),
  line: (module: string, create: number, update: number, replace: number): string =>
    `${module}: ${[
      create && `${plural(create, 'se crea', 'se crean')}`,
      update && `${plural(update, 'se actualiza', 'se actualizan')}`,
      replace && `${plural(replace, 'se reemplaza', 'se reemplazan')}`,
    ]
      .filter(Boolean)
      .join(' · ')}`,
  /** «Crear 18 categorías y 3 marcas» */
  references: (categories: number, brands: number): string => `Crear ${references(categories, brands)}`,
  existing: (n: number): string => plural(n, 'ya existe y se deja como está', 'ya existen y se dejan como están'),
  possible: (n: number): string =>
    plural(n, 'posible repetido no se carga', 'posibles repetidos no se cargan'),
  otherStore: (n: number): string =>
    plural(n, 'ya existe en otra tienda y no se carga', 'ya existen en otra tienda y no se cargan'),
  errors: (n: number): string => plural(n, 'fila con error no se cargará', 'filas con error no se cargarán'),
  leftOut: (n: number): string =>
    plural(n, 'fila queda por fuera: solo se guarda en tu archivo', 'filas quedan por fuera: solo se guardan en tu archivo'),
  stock: 'Se cargan existencias: cambia tu inventario',
  /** «Stock inicial de 409 productos desde la columna «Cantidad», en Bodega Principal: cambia tu inventario» */
  stockColumn: (
    movement: StockMovement,
    from: { products: number; variants: boolean; column: string; location: string },
  ): string => {
    const products =
      from.products > 0
        ? ` de ${from.variants ? plural(from.products, 'producto o variante', 'productos o variantes') : plural(from.products, 'producto', 'productos')}`
        : '';
    const column = from.column ? ` desde la columna «${from.column}»` : ' desde una columna de Productos';
    return `${STOCK_KINDS[movement]}${products}${column}${from.location ? `, en ${from.location}` : ''}: cambia tu inventario`;
  },
  /** «Conteo de 120 filas de existencias, en Bodega Principal: cambia tu inventario» */
  stockSheet: (movement: StockMovement, rows: number, location: string, batches = false): string =>
    `${STOCK_KINDS[movement]} de ${batches ? plural(rows, 'lote', 'lotes') : `${plural(rows, 'fila', 'filas')} de existencias`}${location ? `, en ${location}` : ''}: cambia tu inventario`,
  /** `n` is `null` when one file may bring several invoices: nobody has counted them yet. */
  purchaseOrders: (n: number | null): string =>
    n === null
      ? 'Las órdenes de compra quedan en borrador: no mueven tu inventario ni tu contabilidad hasta recibirlas'
      : `${plural(n, 'orden de compra', 'órdenes de compra')} en borrador: no ${n === 1 ? 'mueve' : 'mueven'} tu inventario ni tu contabilidad hasta ${n === 1 ? 'recibirla' : 'recibirlas'}`,
  accesses: (n: number): string =>
    n === 1
      ? 'Se creará 1 acceso a Vendix: la persona recibirá un correo para crear su contraseña'
      : `Se crearán ${importThousands(n)} accesos a Vendix: cada persona recibirá un correo para crear su contraseña`,
  /** `date`: «31/12/2026», empty when the import does not say it. */
  openingBalances: (n: number, date: string, squares: boolean): string =>
    `Saldos iniciales${date ? ` al ${date}` : ''}: ${plural(n, 'cuenta', 'cuentas')}${squares ? ', cuadra' : ' y una línea de cuadre'}`,
  periods: (...names: readonly string[]): string =>
    names.length === 1
      ? `Se creará el periodo ${names[0]} (queda aunque deshagas)`
      : `Se crearán los periodos ${names.slice(0, -1).join(', ')} y ${names[names.length - 1]} (quedan aunque deshagas)`,
  pucSeed: 'Se sembrará el PUC colombiano (queda aunque deshagas)',
  noAi: 'Cargar no usa IA.',
  aiReviewed: 'Revisé las tablas leídas por IA',
  /** A retry whose original has no copy: said before loading (§14.9 «Reintento»). */
  retryOriginal: {
    original_deleted: 'El archivo original ya se eliminó. Puedes cargar estas filas, pero no quedará copia',
    original_unavailable:
      'La importación de origen no guardó su archivo original. Puedes cargar estas filas, pero no quedará copia',
  },
  stockCounts: 'En los productos que ya tienes, la cantidad queda como en tu archivo',
  replaceConfirm: (n: number): string =>
    `Entiendo que ${plural(n, 'registro se reemplaza', 'registros se reemplazan')} y que una celda vacía de mi archivo borra ese dato`,
  replaceMissing: 'Marca la casilla para reemplazar, o vuelve a revisar y elige otra opción',
  get stockEntriesStay(): string {
    return IMPORT_ENABLED_SCOPE.undo ? 'Si deshaces la carga, también se anulan' : 'Esta versión todavía no los anula en bloque';
  },
  /** «Tienda Norte: se registrarán 3 asientos…» */
  stockOfStore: (store: string, text: string): string => `${store}: ${text}`,
  /** Stock of several stores: the sum of what each line above says. */
  stockAllStores: (n: number, total: string): string =>
    `En total ${n === 1 ? 'se registrará 1 asiento' : `se registrarán ${importThousands(n)} asientos`} por ${total}, en la contabilidad de cada tienda`,
  stockWithoutBooks: 'No registra asientos de inventario: solo cambia la existencia',
  /** D17 = «Sí» for this store: its line says why it has no entries. */
  stockInBalance: 'Entra sin asiento, porque dijiste que sus saldos ya incluyen este inventario',
  /** The same, of a store whose other rows do make entries (counts). */
  stockPartInBalance: (n: number): string =>
    `El inventario inicial de ${plural(n, 'producto o variante entra', 'productos o variantes entra')} sin asiento, porque dijiste que sus saldos ya lo incluyen`,
  stockWithoutLocation: (n: number): string =>
    `${plural(n, 'fila no tiene bodega', 'filas no tienen bodega')}: su inventario no se cargará`,
  /** `until`: «15 dic.» */
  notUndone(until: string): string {
    return IMPORT_ENABLED_SCOPE.undo
      ? `Podrás deshacerlo hasta el ${until}, salvo lo que ya tenga ventas o movimientos`
      : 'Esta versión todavía no deshace la carga. Revisa antes de cargar: lo que ya existe no se toca';
  },
  // «Guardar sin cargar»
  saveTitle: '¿Guardar el archivo?',
  saveText: 'No se crea ni se cambia ningún registro',
  saveAction: 'Guardar archivo',
  // Errors
  error: 'No pudimos empezar la carga; intenta de nuevo',
  saveError: 'No pudimos guardar el archivo; intenta de nuevo',
} as const;

export const IMPORT_APPLY_COPY = {
  // Cargando
  title: 'Cargando tus datos',
  savingTitle: 'Guardando tu archivo',
  progressLabel: 'Avance de la carga',
  queued: 'Esperando a que termine otra importación de esta tienda',
  tablesLabel: 'Lo que se está cargando',
  tableState: { done: 'cargado', current: 'cargando' },
  tableWaiting: 'en espera',
  /** «220 de 409 · 2 con error» */
  tableRows: (done: number, total: number, errors: number): string =>
    `${importThousands(done)} de ${importThousands(total)}${errors > 0 ? ` · ${importThousands(errors)} con error` : ''}`,
  /** Read out when a module ends, never per percentage. */
  tableAnnouncement: (finished: string, module: string): string =>
    finished ? `${finished}: cargado. Cargando ${module}` : `Cargando ${module}`,
  created: (n: number): string => plural(n, 'creado', 'creados'),
  updated: (n: number): string => plural(n, 'actualizado', 'actualizados'),
  skipped: (n: number): string => plural(n, 'sin cambios', 'sin cambios'),
  errors: (n: number): string => `${importThousands(n)} con error`,
  canLeave: 'Puedes salir: te avisamos en la campana al terminar.',
  stop: 'Detener',
  stopTitle: '¿Detener la carga?',
  get stopText(): string {
    return IMPORT_ENABLED_SCOPE.undo
      ? 'Lo ya cargado se queda: podrás deshacerlo o continuar después'
      : 'Lo ya cargado se queda; podrás continuar después';
  },
  stopBack: 'Seguir cargando',
  stopping: 'Deteniendo la carga: termina lo que ya empezó a guardar',
  stopError: 'No pudimos detener la carga; intenta de nuevo',
  approvalTitle: 'Esperando aprobación',
  approvalText: (n: number): string =>
    `Esta tienda exige aprobar los ajustes de inventario${
      n > 0 ? `: ${plural(n, 'fila espera', 'filas esperan')} aprobación` : ''
    }`,
  approved: (done: number, total: number): string => `Aprobadas ${importThousands(done)} de ${importThousands(total)}`,
  approvalUnchanged: 'Todavía faltan aprobaciones',
  approvalChecking: 'Estamos revisando las aprobaciones; puede tardar unos minutos',
  approvalError: 'No pudimos revisar las aprobaciones; intenta de nuevo',
  exclude: 'Excluir ajustes y seguir',
  excludeTitle: '¿Excluir los ajustes y seguir?',
  /** `approved`: the ones already approved are left out too. */
  excludeText: (n: number, approved: number): string =>
    `${n === 1 ? 'No se cargará 1 ajuste' : `No se cargarán ${importThousands(n)} ajustes`}; lo demás sigue${
      approved > 0 ? `. Incluye ${plural(approved, 'que ya está aprobado', 'que ya están aprobados')}` : ''
    }`,
  excludeBack: 'Volver',
  excludeChanged: 'La carga ya no esperaba aprobaciones: no se excluyó nada',
  excludeStale: 'La importación cambió mientras la veías; revisa el número e intenta de nuevo',
  excludeNotLaunched: 'Los ajustes ya quedaron excluidos, pero la carga no pudo seguir. Vuelve a iniciarla en unos minutos',
  excludeError: 'No pudimos excluir los ajustes; intenta de nuevo',
  approvalNext: 'La carga sigue sola cuando se aprueben; puede tardar unos minutos en verse aquí',

  // Listo
  done: 'Importación completada',
  doneWritten: (written: number): string => (written === 1 ? '¡Listo! Ya está en tu tienda' : '¡Listo! Ya están en tu tienda'),
  partial: 'Se cargó una parte',
  partialUntil: (date: string): string => `Se cargó una parte. Puedes continuar hasta el ${date}`,
  partialForeignUntil: (date: string): string => `Se cargó una parte. Quien la empezó puede continuar hasta el ${date}`,
  partialForeign: 'Lo último que se estaba cargando puede estar ya en tu tienda sin aparecer todavía en este recuento',
  partialPending:
    'Lo último que se estaba cargando puede estar ya en tu tienda sin aparecer todavía en este recuento. Al continuar se completa sin repetirse',
  partialClosed: 'El plazo para continuar ya pasó. Lo que falta puedes subirlo en otra importación',
  saved: 'Archivo guardado. No se cargó ningún registro',
  nothingNew: 'No había nada nuevo: todo ya estaba en tu tienda',
  reverting: 'Deshaciendo la importación',
  partiallyReverted: 'Deshiciste una parte',
  reverted: 'Deshiciste esta importación',
  replacedBy: (n: number): string => `Saldos iniciales reemplazados por la importación #${n}`,
  continue: 'Continuar',
  /** `until`: «15 dic.» */
  continueUndo: (until: string): string => `Lo que cargues ahora también se podrá deshacer hasta el ${until}`,
  nextPart: (part: number): string => `Seguir con la parte ${part}`,
  continueError: 'No pudimos continuar la carga; intenta de nuevo',
  back: 'Volver',
  newImport: 'Nueva importación',
  /** «Ver lo importado» (§16.5): the list with only the records of this import. */
  seeImported: { products: 'Ver productos importados', customers: 'Ver clientes importados' },
  importedLabel: 'Ver lo importado',
  /** Filter chip of those lists; the number is missing for who cannot see that import. */
  importedChip: (n: number | null): string => (n === null ? 'Importación' : `Importación #${n}`),
  importedChipRemove: 'Quitar el filtro de la importación',
  createdBy: (n: number): string => `Creado por la importación #${n}`,
  /** The module the records went to; it only opens it. */
  seeModule: { products: 'Ver mis productos', customers: 'Ver mis clientes', suppliers: 'Ver mis proveedores' },
  retryOf: (n: number): string => `Reintento de la importación #${n}`,
  summaryOnly:
    'Detalle resumido: pasados 7 días solo guardamos qué se cargó, cuándo y quién, sin los datos de las filas',

  // Count
  stats: {
    created: 'Creados',
    createdHint: 'registros nuevos',
    existing: 'Ya existían',
    existingHint: 'quedaron como estaban',
    updated: 'Actualizados',
    updatedHint: 'registros que ya tenías',
    error: 'Por corregir',
    errorHint: 'filas que no se cargaron',
  },
  /** They come from the columns of Productos: they are not rows, so they are never added to the count. */
  references: (categories: number, brands: number): string =>
    `También ${categories + brands === 1 ? 'se creó' : 'se crearon'} ${references(categories, brands)}`,
  countTitle: 'Qué pasó con cada fila',
  countRows: (n: number): string => plural(n, 'fila en tu archivo', 'filas en tu archivo'),
  countTotal: 'Total',
  mismatch: (received: number, sum: number): string =>
    `El recuento no cuadra: tu archivo trajo ${plural(received, 'fila', 'filas')} y aquí suman ${importThousands(sum)}. Escríbenos con el número de esta importación para revisarlo`,
  uncounted: (n: number): string => plural(n, 'tabla quedó sin recuento', 'tablas quedaron sin recuento'),
  noCount: 'Esta importación no tiene el recuento de sus filas',
  outcomes: {
    created: (n) => plural(n, 'creado', 'creados'),
    updated: (n) => plural(n, 'actualizado', 'actualizados'),
    unchanged: (n) => `${importThousands(n)} sin cambios`,
    existing: (n) => plural(n, 'ya existía', 'ya existían'),
    excluded: (n) => plural(n, 'excluida', 'excluidas'),
    error: (n) => `${importThousands(n)} por corregir`,
    pending: (n) => `${importThousands(n)} sin cargar todavía`,
    out_of_scope: (n) => `${importThousands(n)} fuera de alcance`,
    discarded: (n) => plural(n, 'vacía o de totales', 'vacías o de totales'),
  } satisfies Record<ImportRowOutcome, (n: number) => string>,

  // Created without stock
  withoutStock: (created: number, without: number): string =>
    `${plural(created, 'creado', 'creados')} · ${importThousands(without)} sin inventario`,
  withoutStockText: (n: number): string =>
    n === 1
      ? 'El producto se creó, pero su inventario no se cargó. Cárgalo en Inventario → Ajustes'
      : 'Los productos se crearon, pero su inventario no se cargó. Cárgalo en Inventario → Ajustes',
  updatedWithoutStock: (n: number): string =>
    n === 1
      ? '1 producto que ya tenías quedó con el inventario de antes'
      : `${importThousands(n)} productos que ya tenías quedaron con el inventario de antes`,
  updatedWithoutStockText: (n: number): string =>
    n === 1
      ? 'Su cantidad del archivo no se cargó. Cárgala en Inventario → Ajustes'
      : 'Sus cantidades del archivo no se cargaron. Cárgalas en Inventario → Ajustes',
  withoutStockRows: 'Cuáles quedaron sin inventario',
  withoutStockReason: (n: number, text: string): string => `${importThousands(n)}: ${text}`,
  stockOfExisting: (n: number): string =>
    n === 1
      ? '1 cantidad es de un producto que ya existe: su inventario no cambia. Para que quede la de tu archivo, vuelve a subirlo y elige «Conteo» en Revisar'
      : `${importThousands(n)} cantidades son de productos que ya existen: su inventario no cambia. Para que queden las de tu archivo, vuelve a subirlo y elige «Conteo» en Revisar`,

  // Loaded, or left as it was, with something left to check
  loadedWithNotice: (n: number): string => plural(n, 'fila quedó con un aviso', 'filas quedaron con un aviso'),
  loadedWithNoticeText: 'Su impuesto no cambió porque lo aprueba el dueño o el contador, o su NIT ya lo tiene otro proveedor',
  loadedWithNoticeFile: 'Mira cuáles son en «Descargar errores»',

  // Entries of the initial stock
  entries: (n: number): string => plural(n, 'asiento registrado', 'asientos registrados'),
  entriesInProcess: (done: number, total: number): string =>
    `Registrando asientos: ${importThousands(done)} de ${importThousands(total)}`,
  entriesMissing: (n: number): string =>
    n === 1 ? 'Falta 1 asiento por registrar' : `Faltan ${importThousands(n)} asientos por registrar`,
  /** Stock of several stores: in whose accounting to look. */
  entriesOfStore: (store: string, n: number): string => `${store}: ${importThousands(n)}`,
  entriesMissingMore: (n: number): string => `y ${importThousands(n)} más`,
  inventoryReconciliation: (inventory: string, account: string, balance: string): string =>
    `Inventario valorizado ${inventory} · Saldo ${account} en contabilidad ${balance}`,
  inventoryUnreconciled: 'No coinciden. Mira de dónde sale la diferencia en Contabilidad → Reportes → Conciliación Inventario',
  inventoryOpeningMissing: 'Tus saldos iniciales no se cargaron y este inventario quedó en existencias, sin asiento en contabilidad. Corrígelos y vuelve a cargarlos',
  entriesUnclassified: (n: number): string =>
    n === 1
      ? '1 asiento quedó en «Partidas por clasificar» porque una cuenta dejó de servir después de «Cargar»'
      : `${importThousands(n)} asientos quedaron en «Partidas por clasificar» porque una cuenta dejó de servir después de «Cargar»`,

  // The first row to correct, in the main card
  toFix: (n: number): string => plural(n, 'fila por corregir', 'filas por corregir'),
  toFixMore: (n: number): string => plural(n, 'fila más por corregir', 'filas más por corregir'),
  /** Without `stores`, the only one of the import. */
  entriesUnread: (stores?: string): string =>
    `No pudimos comprobar si quedaron asientos en «Partidas por clasificar»${stores ? ` en ${stores}` : ''}. Recarga la página para volver a intentarlo`,

  // Rows
  rowsTitle: 'Filas que no se cargaron',
  rowsFilterLabel: 'Resultado de las filas',
  row: (locator: string, row: number): string => `${locator ? `${locator} · ` : ''}fila ${importThousands(row)}`,
  rowsLoading: 'Buscando las filas',
  rowsMore: 'Ver más',
  rowsError: 'No pudimos cargar las filas; intenta de nuevo',
  rowsRetry: 'Reintentar',

  // Actions
  downloadErrors: 'Descargar errores',
  downloadErrorsError: 'No pudimos descargar los errores; intenta de nuevo',
  downloadImported: 'Descargar lo importado',
  downloadImportedError: 'No pudimos descargar lo importado; intenta de nuevo',
  toFixHint: 'Se abren en una importación nueva, solo con lo que falta.',
  /** It opens Revisar with those rows, to be corrected and loaded. */
  retryErrors: 'Corregir ahora',
  retryErrorsError: 'No pudimos preparar el reintento; intenta de nuevo',
  errorsFile: (n: number): string => `importacion-${n}-errores.xlsx`,
  importedFile: (n: number): string => `importacion-${n}.xlsx`,
} as const;

/** The file the person uploaded, kept as it came (§18.2). */
export const IMPORT_ORIGINAL_COPY = {
  title: 'Archivo original',
  download: 'Descargar archivo original',
  downloadOf: (name: string): string => `Descargar archivo original ${name}`,
  downloadError: 'No pudimos descargar el archivo; intenta de nuevo',
  delete: 'Eliminar archivo original',
  deleteOf: (name: string): string => `Eliminar archivo original ${name}`,
  confirmTitle: '¿Eliminar el archivo original?',
  confirmText:
    'No se puede recuperar. Lo que ya cargaste no cambia, y las filas que guardamos en «Datos del sistema anterior» siguen ahí.',
  confirmRows: 'Eliminar también esas filas',
  confirmWord: 'ELIMINAR',
  confirmLabel: 'Escribe ELIMINAR para confirmar',
  confirmMismatch: 'Escribe ELIMINAR tal como aparece',
  confirmAction: 'Eliminar archivo',
  confirmBack: 'Cancelar',
  deleted: 'El archivo original ya se eliminó',
  notKept: 'No quedó copia de este archivo',
  notices: {
    original_deleted: 'El archivo original ya se eliminó',
    original_unavailable: 'La importación de origen no guardó su archivo original, así que no quedó copia',
    upload_incomplete: 'Un archivo no terminó de subir: no se guardó ni se cargó. Si lo necesitas, súbelo en otra importación',
  },
  deleteError: 'No pudimos eliminar el archivo; intenta de nuevo',
  loadError: 'No pudimos cargar los archivos; intenta de nuevo',
  loading: 'Cargando los archivos',
} as const;
