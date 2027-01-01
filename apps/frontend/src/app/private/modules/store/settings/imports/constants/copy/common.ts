import { importFormatOffMessage } from '../../../../../../../shared/constants/import-decisions';
import type {
  ImportDuplicateVia,
  ImportRunActionId,
  ImportRunFailureCode,
  ImportSourceErrorCode,
  ImportTargetKey,
} from '../../../../../../../shared/constants/imports-contract';

/**
 * Texts shared by every screen of «Importación inteligente» (ODD §14.9).
 * Screens only read texts from `constants/copy/`; each screen unit owns its
 * own `copy/<pantalla>.ts` and the parent adds one line to `copy/index.ts`.
 * Business language, informal «tú», no technical words.
 */

export const IMPORT_COMMON_COPY = {
  tabNew: 'Nueva importación',
  tabNewShort: 'Nueva',
  tabHistory: 'Historial',
  tabArchive: 'Datos del sistema anterior',
  tabArchiveShort: 'Anteriores',
  tabsAriaLabel: 'Secciones de la importación',
  pageTitleNew: 'Nueva importación - Vendix',
  pageTitleRun: 'Importación - Vendix',
  pageTitleHistory: 'Historial de importaciones - Vendix',
  pageTitleArchive: 'Datos del sistema anterior - Vendix',
  steps: ['Subir', 'Revisar', 'Cargar', 'Listo'] as const,
  stepsAriaLabel: 'Pasos de la importación',
  headerTitle: 'Importar datos',
  stepOf: (n: number, total: number): string => `Paso ${n} de ${total}`,
  stepDone: '(hecho)',
  stepPending: 'Con pendientes',
  discard: 'Descartar importación',
  discardConfirmTitle: '¿Descartar esta importación?',
  discardConfirmMessage: 'Se borran el borrador y sus archivos. La IA usada no se devuelve.',
  discardConfirmAction: 'Descartar',
  discardConfirmBack: 'Volver',
  discardError: 'No pudimos descartar la importación; intenta de nuevo',
  foreignAuthor: (name: string): string =>
    `Importación de ${name}: solo esa persona puede cargarla, descartarla o guardarla más tiempo`,
  loading: 'Cargando la importación',
  connectionLost: 'Perdimos la conexión; seguimos intentando',
  notFoundTitle: 'No encontramos esta importación',
  notFoundDescription: 'Revisa el enlace o búscala en tu historial.',
  notFoundAction: 'Ir al historial',
  networkErrorTitle: 'No pudimos cargar la importación',
  networkErrorDescription: 'Revisa tu conexión e intenta de nuevo.',
  closureFailedTitle: 'No pudimos completar esta importación',
  closureCancelledTitle: 'Descartaste esta importación',
  closureExpiredTitle: 'Este borrador venció: sube el archivo de nuevo para empezar otra vez',
  uploadAgain: 'Subir de nuevo',
  seeHistory: 'Ver historial',
  backTo: (module: string): string => `Volver a ${module}`,
} as const;

/** Text and action of the `failed` closure by `failure_code` (§14.9). */
export const IMPORT_FAILURE_COPY: Readonly<
  Record<ImportRunFailureCode, { text: string; action: 'upload_again' | 'history' }>
> = {
  upload_unverified: {
    text: 'No pudimos verificar el archivo que subiste',
    action: 'upload_again',
  },
  file_unreadable: {
    text: 'No podemos leer tus archivos: están dañados, protegidos con contraseña o en un formato que no leemos. Expórtalos a Excel o CSV',
    action: 'upload_again',
  },
  analysis_infra: {
    text: 'Tuvimos un problema de nuestro lado; ya lo estamos revisando',
    action: 'history',
  },
  apply_nothing_applied: {
    text: 'La carga se detuvo y no se escribió nada. Tu archivo quedó guardado',
    action: 'upload_again',
  },
};

/**
 * Exact label of each `available_actions` id (§14.9 «Acciones por motivo»).
 * Single source: the screens, Vex and the specs use these labels.
 */
export const IMPORT_ACTION_LABELS: Readonly<Record<ImportRunActionId, string>> = {
  read_all: 'Leer con IA',
  read_range: 'Elegir páginas',
  skip_ai: 'Seguir sin IA',
  read_at_reset: 'Leer cuando vuelva tu saldo',
  resume_now: 'Reanudar ahora',
  resume_at_reset: 'Reanudar cuando vuelva tu saldo',
  buy_topup: 'Comprar recarga',
  continue_partial: 'Continuar con lo leído',
  manual_entry: 'Escribir a mano',
  go_to_subscription: 'Ir a mi suscripción',
  retry_pages: 'Volver a intentar',
  exclude_pages: 'Excluir estas páginas',
  improve_pages: 'Mejorar con IA',
};

/** «Primaria» of each screen (§14.3); `{n}` is replaced by the screen. */
export const IMPORT_SCREEN_PRIMARY = {
  upload: 'Analizar {n} archivos',
  review: 'Cargar {n} registros',
  approval: 'Revisar aprobaciones',
  done: 'Ver historial',
  partial: 'Continuar',
  closure: 'Subir de nuevo',
} as const;

/** Module names («Desde: Productos», «Volver a Productos»). */
export const IMPORT_TARGET_LABELS: Readonly<Record<ImportTargetKey, string>> = {
  chart_of_accounts: 'Plan de cuentas',
  locations: 'Bodegas',
  suppliers: 'Proveedores',
  customers: 'Clientes',
  memberships: 'Socios',
  crm_segment_members: 'Segmentos',
  employees: 'Empleados',
  products: 'Productos',
  service_stations: 'Estaciones',
  services: 'Servicios',
  menu_items: 'Menús',
  recipes: 'Recetas',
  price_tier_overrides: 'Listas de precio',
  serial_numbers: 'Seriales',
  product_images_zip: 'Imágenes de productos',
  rooms: 'Habitaciones',
  inventory_batches: 'Lotes y vencimientos',
  inventory_adjustments: 'Ajustes de inventario',
  org_inventory_adjustments: 'Ajustes de inventario de la organización',
  purchase_orders: 'Compras',
  expenses: 'Gastos',
  bank_statement: 'Bancos',
  receivables_opening: 'Cuentas por cobrar',
  payables_opening: 'Cuentas por pagar',
  opening_balances: 'Saldos iniciales',
  wallets_opening: 'Saldos a favor',
  layaway_opening: 'Planes separe vigentes',
  bookings_opening: 'Reservas futuras',
  journal_entries: 'Asientos',
  document_lines: 'Remisiones y POP',
  received_documents_xml: 'Documentos recibidos',
};

/** Screen «Subir» (§14.4). */
export const IMPORT_UPLOAD_COPY = {
  title: 'Trae tus datos',
  contextHint: (module: string): string => `Desde: ${module}`,
  removeContextHint: (module: string): string => `Quitar la pista Desde: ${module}`,
  dropDesktop: 'Suelta aquí tu Excel',
  dropMobile: 'Elige tu Excel',
  dropLead: 'Yo organizo las columnas y tú confirmas antes de guardar',
  dropMore: 'Suelta o pega aquí otro archivo',
  dropOver: 'Suelta para subir',
  pick: 'Elegir archivo',
  pickMore: 'Agregar archivo',
  filesTitle: (n: number): string => (n === 1 ? 'Tu archivo' : 'Tus archivos'),
  bringTitle: '¿Qué puedes traer?',
  /** What each module takes from the file, in the words of the person; shown only while it loads. */
  bring: [
    { target: 'products', text: 'Precio, costo, categoría y cantidad' },
    { target: 'customers', text: 'Nombre, documento y contacto' },
    { target: 'suppliers', text: 'NIT, nombre y contacto' },
  ] as const,
  noFileTitle: '¿No tienes un archivo?',
  noFileBody: 'Baja la plantilla y llénala en Excel.',
  maxRecords: (n: string): string => `hasta ${n} registros`,
  maxFiles: (n: number): string => `hasta ${n} archivos`,
  /** Each example shows only while the importer reads its format (`IMPORT_ENABLED_SCOPE`). */
  examples: [
    { text: 'Tu lista de productos en Excel', format: 'xlsx' },
    { text: 'Una factura de proveedor en PDF', format: 'pdf' },
    { text: 'La exportación de tu sistema anterior', format: 'csv' },
  ] as const,
  pasteText: 'Pegar texto',
  takePhoto: 'Tomar foto',
  downloadTemplate: 'Descargar plantilla',
  downloadTemplateError: 'No pudimos descargar la plantilla; intenta de nuevo',
  removeFile: (name: string): string => `Quitar ${name}`,
  uploading: (percent: number): string => `${percent} %, subiendo`,
  uploadFailed: 'No pudimos subir este archivo. Quítalo y vuelve a intentarlo',
  /** Next to a file that is already in another open import. */
  openImport: (n: number | null): string => (n === null ? 'Abrir esa importación' : `Abrir la importación #${n}`),
  noAiPlan: 'Tu plan no incluye saldo de IA: podrás escribir sus datos a mano.',
  otherSystemTitle: '¿Vienes de otro sistema?',
  otherSystemBody:
    'Exporta tus datos a Excel o CSV desde Siigo, Alegra, World Office, Loggro u otro sistema y súbelos aquí tal cual: reconocemos el formato',
  analyze: (n: number): string => `Analizar ${n} ${n === 1 ? 'archivo' : 'archivos'}`,
  analyzeError: 'No pudimos empezar el análisis; intenta de nuevo',
  createError: 'No pudimos empezar la importación; intenta de nuevo',
  removeError: 'No pudimos quitar el archivo; intenta de nuevo',
  hintError: 'No pudimos quitar la pista; intenta de nuevo',
  duplicateOf: (when: string, via: ImportDuplicateVia): string =>
    `Este archivo ya se cargó el ${when} por ${IMPORT_DUPLICATE_VIA_LABELS[via]}`,
  analyzeAnyway: 'Analizar igual',
  remove: 'Quitar',
  /** Only when the server sends no `row_limit.reason` (it writes the exact text of §14.9). */
  rowLimit: (rows: string, max: string): string =>
    `Tu archivo tiene ${rows} filas y podemos leer hasta ${max}. Divide el archivo y súbelo por partes`,
  removeSourceFile: 'Quitar archivo',
  pasteModalTitle: 'Pegar texto',
  pasteModalLabel: 'Texto a importar',
  pasteModalPlaceholder: 'Pega aquí tu lista, tabla o texto',
  pasteModalPlaceholderColumns: 'Pega una tabla con columnas, por ejemplo copiada de Excel',
  pasteCounter: (used: string, max: string): string => `${used} de ${max} caracteres`,
  pasteOverLimit: (max: string): string =>
    `Tu texto pasa de ${max} caracteres: divídelo o súbelo como archivo de Excel o CSV`,
  formatWords: {
    sheet: 'Excel',
    csv: 'CSV',
    pdf: 'PDF',
    photos: 'fotos',
    json: 'JSON',
    text: 'texto',
    textColumns: 'texto con columnas',
  },
  formatsJoin: (words: readonly string[]): string =>
    words.length <= 1 ? (words[0] ?? '') : `${words.slice(0, -1).join(', ')} o ${words[words.length - 1]}`,
  pasteAdd: 'Agregar texto',
  pasteCancel: 'Cancelar',
  pastedFileName: (n: number): string => `texto-pegado-${n}.txt`,
} as const;

/** Name of each «Vía», in every screen: «Este archivo ya se cargó … por <vía>», the history and its badge. */
export const IMPORT_DUPLICATE_VIA_LABELS: Readonly<Record<ImportDuplicateVia, string>> = {
  importer: 'Importación inteligente',
  template: 'Carga con plantilla',
  vex: 'Vex',
};

/** What happened to a file and what to do (§7.4, §12.1). */
export const IMPORT_FILE_ERROR_COPY = {
  tooBig: (max: string): string => `Pesa más de ${max}: divídelo o reduce su tamaño y vuelve a subirlo`,
  tooMany: (max: number): string => `Ya tienes ${max} archivos en esta importación: quita uno para agregar otro`,
  runTooBig: (max: string): string => `Entre todos tus archivos pasarías de ${max}: sube este en otra importación`,
  empty: 'Este archivo está vacío: revisa que tenga datos y vuelve a subirlo',
} as const;

/** Source errors reported by the server (`sources[].error.code`). */
export const IMPORT_SOURCE_ERROR_COPY: Readonly<Record<ImportSourceErrorCode, string>> = {
  heic_unsupported: 'No podemos leer fotos HEIC: tómala de nuevo en JPG o escribe sus datos a mano',
  file_unreadable:
    'No podemos leer este archivo: está dañado o protegido con contraseña. Expórtalo de nuevo y vuelve a subirlo',
  format_unsupported: importFormatOffMessage(''),
  ai_config_error: 'No pudimos leer este documento por un problema nuestro; ya lo estamos revisando',
};

/** A source error code this screen does not know yet: still says what happened and what to do. */
export const IMPORT_SOURCE_ERROR_FALLBACK =
  'No pudimos usar este archivo: quítalo y vuelve a subirlo, o escribe sus datos a mano';

/** Labels of «Descargar plantilla» (§14.4). */
export const IMPORT_TEMPLATE_LABELS = {
  products: 'Productos',
  services: 'Servicios',
  customers: 'Clientes',
  employees: 'Empleados',
  inventory_adjustments: 'Ajustes de inventario',
} as const;

/** Text of the status badge (§14.3); variant and icon live in `import-status-badge.ts`. */
export const IMPORT_STATUS_BADGE_LABELS = {
  needs_input: {
    decisions: 'Requiere tu decisión',
    ai_consent: 'Esperando tu permiso para usar IA',
    ai_quota: 'IA en pausa',
    ai_unavailable: 'Sin saldo de IA',
    subscription_state: 'Suscripción inactiva',
    approval: 'Esperando aprobación',
  },
  status: {
    uploaded: 'Borrador',
    analyzing: 'Analizando',
    ready: 'Lista para cargar',
    queued: 'Esperando turno',
    applying: 'Cargando',
    completed: 'Completada',
    partial: 'Cargada en parte',
    reverting: 'Deshaciendo',
    partially_reverted: 'Deshecha en parte',
    reverted: 'Deshecha',
    failed: 'Falló',
    cancelled: 'Descartada',
    expired: 'Vencida',
  },
} as const;

/** «73.412»: thousands with a dot, also for 4 digits («1.240», §14.9). */
export const importThousands = (value: number): string =>
  Math.round(value)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, '.');

/** «2,1 MB» · «840 KB». */
export const importFileSize = (bytes: number): string => {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1).replace('.', ',')} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
};
