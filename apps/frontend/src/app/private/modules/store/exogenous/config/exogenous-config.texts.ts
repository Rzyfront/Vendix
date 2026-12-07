/**
 * FF3 (QUI-1110): textos del configurador de la exógena por año, en un solo
 * lugar para poder traducirlos. Nunca llevan ids internos (DT-68).
 */
export const EXOGENOUS_CONFIG_TEXTS = {
  title: 'Configuración de la exógena por año',
  subtitle:
    'Elige qué cuentas alimentan cada formato, concepto y columna. Cada año es independiente: cambiar uno no afecta a otro.',
  year: 'Año gravable',
  format: 'Formato',
  notConfiguredSuffix: ' (sin configurar)',
  noTemplates: (year: number) =>
    `Vendix aún no publica las plantillas de exógena del año ${year}. Cuando las publique podrás configurarlo, copiar otro año o restaurar los valores por defecto.`,
  readOnly:
    'Solo puedes consultar esta configuración. Para editarla necesitas el permiso de configuración de la exógena.',
  notConfigured:
    'Este formato aún no tiene configuración para el año. Créala desde la plantilla de Vendix o cópiala de otro año.',
  createFromTemplate: 'Crear desde la plantilla de Vendix',
  copyFromYear: 'Copiar de otro año',
  restoreFormat: 'Restaurar por defecto',
  templateInfo: (name: string, formatVersion: string, resolution: string, configVersion: number) =>
    `${name} · versión del formato ${formatVersion} · ${resolution} · versión de tu configuración ${configVersion}`,
  loading: 'Cargando configuración...',
  concept: {
    source: 'Fuente',
    addRule: 'Agregar regla',
    restore: 'Restaurar concepto',
    save: 'Guardar concepto',
    saving: 'Guardando...',
    discard: 'Descartar cambios',
    noRules: 'Sin reglas: este concepto no toma valores.',
    unsaved: 'Cambios sin guardar',
  },
  ruleColumns: {
    column: 'Columna',
    source: 'Fuente',
    account: 'Cuenta (PUC)',
    match: 'Comparación',
    exclude: 'Excluir',
    movement: 'Tipo de movimiento',
    payrollField: 'Dato de nómina',
    remove: 'Quitar regla',
  },
  sources: {
    ACCOUNTING: 'Contabilidad',
    PAYROLL: 'Nómina',
  },
  matchTypes: {
    PREFIX: 'Empieza por',
    EXACT: 'Cuenta exacta',
  },
  movements: {
    DEBIT: 'Débito',
    CREDIT: 'Crédito',
    BALANCE_AT_CUTOFF: 'Saldo a corte',
    NET_DEBIT_CREDIT: 'Neto (débito − crédito)',
    NET_CREDIT_DEBIT: 'Neto (crédito − débito)',
  },
  /** Datos que la fuente «Nómina» sabe entregar (igual que el motor). */
  payrollFields: {
    base_salary: 'Salario básico',
    total_earnings: 'Total devengado',
    total_deductions: 'Total deducciones',
    total_employer_costs: 'Aportes y costos del empleador',
    net_pay: 'Neto pagado',
    health: 'Aporte a salud del empleado',
    pension: 'Aporte a pensión del empleado',
    retention: 'Retención en la fuente',
  } as Record<string, string>,
  copy: {
    title: 'Copiar la configuración de otro año',
    help: (target: number) =>
      `Se copian a ${target} todos los formatos configurados en el año de origen. Si ${target} ya tenía configuración, sus reglas se reemplazan. El año de origen no cambia y todo queda en el historial.`,
    sourceYear: 'Año de origen',
    confirm: 'Copiar',
    copying: 'Copiando...',
    cancel: 'Cancelar',
    resultTitle: 'Resultado de la copia',
    copied: (formats: string) => `Formatos copiados: ${formats}.`,
    skippedFormats: 'Formatos que no se copiaron',
    skippedRules: 'Reglas que no se copiaron',
  },
  restoreFormatConfirm: {
    title: 'Restaurar por defecto',
    message: (format: string, year: number) =>
      `Las reglas del formato ${format} de ${year} vuelven a las de la plantilla de Vendix y el tope de cuantías menores vuelve al predeterminado. Tus cambios quedan en el historial.`,
    confirm: 'Restaurar',
  },
  restoreConceptConfirm: {
    title: 'Restaurar concepto',
    message: (concept: string) =>
      `Las reglas del concepto ${concept} vuelven a las sugeridas por la plantilla de Vendix. Los demás conceptos no cambian. El cambio queda en el historial.`,
    confirm: 'Restaurar',
  },
  cancel: 'Cancelar',
  history: {
    title: 'Historial de cambios',
    empty: 'Sin cambios registrados.',
    unknownUser: 'Usuario no disponible',
    version: (n: number) => `versión ${n}`,
    concept: (code: string) => `concepto ${code}`,
    fromYear: (year: number) => `desde ${year}`,
    rules: (before: number | null, after: number | null) =>
      before == null ? `${after ?? 0} reglas` : `${before} → ${after ?? 0} reglas`,
    actions: {
      CREATE_FROM_TEMPLATE: 'Creada desde la plantilla de Vendix',
      COPY_FROM_YEAR: 'Copiada de otro año',
      UPDATE_CONCEPT: 'Concepto editado',
      RESTORE_CONCEPT: 'Concepto restaurado por defecto',
      RESTORE_FORMAT: 'Formato restaurado por defecto',
      UPDATE_MINOR_AMOUNT_BASIS: 'Tope de cuantías menores cambiado',
    },
  },
  success: {
    saved: 'Concepto guardado.',
    restoredConcept: 'Concepto restaurado a los valores por defecto.',
    restoredFormat: 'Formato restaurado a los valores por defecto.',
    created: 'Configuración creada desde la plantilla de Vendix.',
    copied: 'Configuración copiada.',
  },
  errors: {
    load: 'No se pudo cargar la configuración.',
    formats: 'No se pudieron consultar los formatos del año.',
    history: 'No se pudo cargar el historial.',
    save: 'No se pudo guardar el concepto.',
    restore: 'No se pudo restaurar.',
    create: 'No se pudo crear la configuración.',
    copy: 'No se pudo copiar la configuración.',
    sourceYear: 'Elige un año de origen distinto al año que estás configurando.',
  },
} as const;
