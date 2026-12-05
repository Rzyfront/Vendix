/**
 * FF2 (RF3.1, RF3.2): textos de la vista previa de la exógena, en un solo
 * lugar para poder traducirlos. Nunca llevan ids internos (DT-68).
 */
export const EXOGENOUS_PREVIEW_TEXTS = {
  title: 'Vista previa de la exógena',
  subtitle:
    'Calculada desde la contabilidad con la configuración del año. No guarda nada.',
  year: 'Año gravable',
  format: 'Formato',
  noConfigs:
    'Aún no hay formatos configurados para este año. Crea la configuración desde la plantilla de Vendix.',
  createFromTemplate: 'Crear desde la plantilla de Vendix',
  creating: 'Creando...',
  load: 'Ver vista previa',
  loading: 'Calculando...',
  export: 'Exportar a Excel',
  exporting: 'Exportando...',
  noPermission:
    'No tienes permiso para ver la vista previa de la exógena. Puedes consultar los formatos, pero no calcularlos.',
  noticeHeading: 'No garantizado para presentar',
  blockingHeading: 'Bloqueantes por corregir',
  warningsHeading: 'Advertencias',
  readyToGenerate: 'Sin bloqueantes: la vista previa está lista para generar.',
  /** Año no garantizado sin bloqueantes: neutro, nunca «lista» (R6 · Q37 · DT-71). */
  reviewClean: 'Sin bloqueantes en la revisión.',
  concept: 'Concepto',
  thirdParty: 'Tercero',
  total: 'Total',
  totals: 'Totales',
  emptyRows: 'Este formato no tiene valores para el año.',
  cellTitle: 'Líneas que componen el valor',
  cellLoading: 'Cargando líneas...',
  minorAmounts: 'Cuantías menores',
  blockedSuffix: ' (bloqueado)',
  /** EXO-T0: cómo se mide el tope de cuantías menores. */
  minorBasis: {
    legend: 'Tope de cuantías menores',
    help:
      'Define cuándo un tercero se reporta sumado en el NIT genérico de cuantías menores.',
    defaultTag: '(predeterminado)',
    saving: 'Guardando...',
    options: {
      total_tercero: {
        label: 'Sobre el total del tercero',
        description:
          'Suma todo lo pagado o abonado al tercero en el formato. Si el total queda por debajo del tope, va a cuantías menores.',
      },
      por_columna: {
        label: 'Por columna',
        description:
          'Compara cada valor por separado. El tercero va a cuantías menores si todos sus valores quedan por debajo del tope.',
      },
    },
  },
  lineColumns: {
    date: 'Fecha',
    thirdParty: 'Tercero',
    origin: 'Fuente',
    document: 'Documento origen',
    entry: 'Comprobante',
    account: 'Cuenta',
    description: 'Descripción',
    amount: 'Valor tomado',
  },
  errors: {
    load: 'No se pudo calcular la vista previa.',
    configs: 'No se pudieron consultar los formatos del año.',
    cell: 'No se pudieron cargar las líneas de la celda.',
    export: 'No se pudo exportar la vista previa.',
    create: 'No se pudo crear la configuración.',
    minorBasis: 'No se pudo guardar cómo se mide el tope de cuantías menores.',
  },
} as const;
