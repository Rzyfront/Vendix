export interface ErrorCodeEntry {
  code: string;
  httpStatus: number;
  devMessage: string;
  /** Acción sugerida al usuario; viaja en `details.suggested_action`. `route` es una ruta del frontend, nunca una URL con ids. `environment` va solo si la ruta es de OTRO panel: hay que cambiar de ambiente antes de abrirla. */
  suggested_action?: { label: string; route: string; environment?: 'ORG_ADMIN' };
  /** Campo del formulario al que apunta el error; viaja en `details.field`. */
  field?: string;
}

export const ErrorCodes = {
  // Dedicated email intake; independent of API/webhook connection contracts.
  EMAIL_RECEPTION_UNAVAILABLE: { code: 'EMAIL_RECEPTION_UNAVAILABLE', httpStatus: 503, devMessage: 'La recepción por correo no está disponible para esta tienda.' },
  EMAIL_RECEPTION_CONSENT_REQUIRED: { code: 'EMAIL_RECEPTION_CONSENT_REQUIRED', httpStatus: 400, devMessage: 'Confirma la política vigente para activar o cambiar tu dirección.' },
  EMAIL_RECEPTION_FISCAL_GATE: { code: 'EMAIL_RECEPTION_FISCAL_GATE', httpStatus: 403, devMessage: 'Completa la configuración fiscal de tu negocio para recibir facturas.' },
  EMAIL_RECEPTION_SUBSCRIPTION_BLOCKED: { code: 'EMAIL_RECEPTION_SUBSCRIPTION_BLOCKED', httpStatus: 403, devMessage: 'La suscripción no permite agregar documentos ahora.' },
  EMAIL_RECEPTION_PAUSED: { code: 'EMAIL_RECEPTION_PAUSED', httpStatus: 409, devMessage: 'La recepción por correo está pausada.' },
  EMAIL_RECEPTION_NOT_FOUND: { code: 'EMAIL_RECEPTION_NOT_FOUND', httpStatus: 404, devMessage: 'No se encontró la configuración de recepción por correo.' },
  EMAIL_RECEPTION_VERSION_CONFLICT: { code: 'EMAIL_RECEPTION_VERSION_CONFLICT', httpStatus: 409, devMessage: 'La configuración cambió. Vuelve a cargarla antes de guardar.' },
  // QUI-1131 · Biblioteca de plantillas de correo de la tienda.
  EMAIL_TEMPLATE_NOT_FOUND: { code: 'EMAIL_TEMPLATE_NOT_FOUND', httpStatus: 404, devMessage: 'No se encontró la plantilla de correo.' },
  EMAIL_TEMPLATE_INACTIVE: { code: 'EMAIL_TEMPLATE_INACTIVE', httpStatus: 409, devMessage: 'La plantilla de correo está inactiva.' },
  EMAIL_TEMPLATE_DESIGN_INVALID: { code: 'EMAIL_TEMPLATE_DESIGN_INVALID', httpStatus: 400, devMessage: 'El diseño de la plantilla no es válido.' },
  EMAIL_TEMPLATE_NO_TEST_RECIPIENT: { code: 'EMAIL_TEMPLATE_NO_TEST_RECIPIENT', httpStatus: 400, devMessage: 'Tu usuario no tiene un correo para recibir la prueba.' },
  EMAIL_TEMPLATE_TEST_RATE_LIMITED: { code: 'EMAIL_TEMPLATE_TEST_RATE_LIMITED', httpStatus: 429, devMessage: 'Alcanzaste el límite de 10 correos de prueba por hora. Inténtalo más tarde.' },
  EMAIL_TEMPLATE_TEST_SEND_FAILED: { code: 'EMAIL_TEMPLATE_TEST_SEND_FAILED', httpStatus: 502, devMessage: 'No se pudo enviar el correo de prueba. Inténtalo de nuevo.' },
  // QUI-1131 · Asignación de plantillas a flujos (producto, orden, campaña, workflow).
  TEMPLATE_ASSIGNMENT_INVALID: { code: 'TEMPLATE_ASSIGNMENT_INVALID', httpStatus: 400, devMessage: 'La asignación de plantilla no es válida.' },
  // QUI-1199 · Catálogo único de variables de plantillas (impresión, correo, WhatsApp).
  TEMPLATE_VARIABLE_INVALID_001: { code: 'TEMPLATE_VARIABLE_INVALID_001', httpStatus: 422, devMessage: 'La plantilla usa variables que no existen. Revisa details.issues.' },
  // QUI-1199 P5 · Configuración → Plantillas (uso, versiones, fábrica).
  TEMPLATE_NOT_FOUND_001: { code: 'TEMPLATE_NOT_FOUND_001', httpStatus: 404, devMessage: 'No se encontró la plantilla.' },
  TEMPLATE_IN_USE_001: { code: 'TEMPLATE_IN_USE_001', httpStatus: 409, devMessage: 'La plantilla está en uso y no se puede eliminar. Revisa details.uses.' },
  TEMPLATE_VERSION_NOT_FOUND_001: { code: 'TEMPLATE_VERSION_NOT_FOUND_001', httpStatus: 404, devMessage: 'No se encontró esa versión de la plantilla.' },
  TEMPLATE_FACTORY_UNAVAILABLE_001: { code: 'TEMPLATE_FACTORY_UNAVAILABLE_001', httpStatus: 409, devMessage: 'Esta plantilla todavía no se ha editado: lo que ves ya es su versión original, no hay otra a la que volver.' },
  TEMPLATE_VERSION_CAPTURE_001: { code: 'TEMPLATE_VERSION_CAPTURE_001', httpStatus: 503, devMessage: 'No se pudo guardar el historial de la plantilla; el cambio no se aplicó para no perder lo que había. Intenta de nuevo.' },
  TEMPLATE_ACTION_UNSUPPORTED_001: { code: 'TEMPLATE_ACTION_UNSUPPORTED_001', httpStatus: 400, devMessage: 'Esta acción no aplica a este tipo de plantilla.' },
  // QUI-1199 P12 · «Diseñar con Vex» del editor de plantillas de impresión.
  TEMPLATE_DESIGN_INVALID_001: { code: 'TEMPLATE_DESIGN_INVALID_001', httpStatus: 400, devMessage: 'No se pudo abrir «Diseñar con Vex» para esta plantilla.' },
  PRINT_TEMPLATE_NOT_EDITABLE_001: { code: 'PRINT_TEMPLATE_NOT_EDITABLE_001', httpStatus: 403, devMessage: 'Esta plantilla es de la organización. Duplícala para editarla en tu tienda.' },
  CRM_CAMPAIGN_EMAIL_TEMPLATE_INVALID: { code: 'CRM_CAMPAIGN_EMAIL_TEMPLATE_INVALID', httpStatus: 400, devMessage: 'La plantilla de correo elegida no existe o está inactiva.' },


  // Pedidos programados (venta por encargo)
  SCHED_DISABLED: { code: 'SCHED_DISABLED', httpStatus: 400, devMessage: 'Los pedidos programados no están activos en esta tienda.' },
  SCHED_SLOT_FULL: { code: 'SCHED_SLOT_FULL', httpStatus: 409, devMessage: 'No hay cupo en esa franja. Elige otra hora.' },
  SCHED_LEAD_TIME: { code: 'SCHED_LEAD_TIME', httpStatus: 400, devMessage: 'Este pedido requiere más anticipación.' },
  SCHED_DAY_BLOCKED: { code: 'SCHED_DAY_BLOCKED', httpStatus: 400, devMessage: 'La tienda no recibe pedidos para ese día.' },
  SCHED_OUT_OF_HOURS: { code: 'SCHED_OUT_OF_HOURS', httpStatus: 400, devMessage: 'Esa franja no existe en el horario de pedidos programados.' },
  SCHED_TOO_FAR: { code: 'SCHED_TOO_FAR', httpStatus: 400, devMessage: 'Esa fecha está demasiado lejos para programar un pedido.' },
  SCHED_INVALID_RANGE: { code: 'SCHED_INVALID_RANGE', httpStatus: 400, devMessage: 'El rango de fechas no es válido.' },
  SCHED_FULFILLMENT_TYPE: { code: 'SCHED_FULFILLMENT_TYPE', httpStatus: 400, devMessage: 'La tienda no ofrece ese tipo de entrega para pedidos programados.' },
  SCHED_CUSTOMER_REQUIRED: { code: 'SCHED_CUSTOMER_REQUIRED', httpStatus: 400, devMessage: 'El pedido programado necesita un cliente.' },
  SCHED_NOT_FOUND: { code: 'SCHED_NOT_FOUND', httpStatus: 404, devMessage: 'Pedido programado no encontrado.' },
  SCHED_ALREADY_SCHEDULED: { code: 'SCHED_ALREADY_SCHEDULED', httpStatus: 409, devMessage: 'Esta orden ya tiene un agendamiento.' },
  SCHED_ORDER_NOT_SCHEDULABLE: { code: 'SCHED_ORDER_NOT_SCHEDULABLE', httpStatus: 409, devMessage: 'Esta orden ya no se puede programar: está entregada, cancelada o anulada, o es una venta cerrada que ya se entregó.' },
  SCHED_INVALID_TRANSITION: { code: 'SCHED_INVALID_TRANSITION', httpStatus: 409, devMessage: 'Ese cambio de estado no está permitido para el pedido.' },
  SCHED_EXCEPTION_NOT_FOUND: { code: 'SCHED_EXCEPTION_NOT_FOUND', httpStatus: 404, devMessage: 'Excepción de agenda no encontrada.' },
  SCHED_KITCHEN_NOT_ALLOWED: { code: 'SCHED_KITCHEN_NOT_ALLOWED', httpStatus: 409, devMessage: 'Un pedido cancelado, entregado o no recogido no se puede enviar a cocina.' },
  SCHED_NOTHING_TO_SEND: { code: 'SCHED_NOTHING_TO_SEND', httpStatus: 409, devMessage: 'Este pedido no tiene platos pendientes por enviar a cocina.' },
  SCHED_RETENTION_NOT_APPLICABLE: { code: 'SCHED_RETENTION_NOT_APPLICABLE', httpStatus: 400, devMessage: 'Este pedido no admite retención del anticipo al cancelar.' },
  SCHED_RETENTION_EXCEEDS: { code: 'SCHED_RETENTION_EXCEEDS', httpStatus: 400, devMessage: 'La retención no puede superar lo pagado y retenible del pedido.' },
  SCHED_RETENTION_REASON_REQUIRED: { code: 'SCHED_RETENTION_REASON_REQUIRED', httpStatus: 400, devMessage: 'Cambiar la retención sugerida exige indicar el motivo.' },
  SCHED_RETENTION_OVERRIDE_FORBIDDEN: { code: 'SCHED_RETENTION_OVERRIDE_FORBIDDEN', httpStatus: 403, devMessage: 'No tienes permiso para cambiar la retención sugerida del anticipo. Si la política o los pagos cambiaron, cierra y vuelve a abrir «Cancelar» para ver la sugerencia actual.' },
  SCHED_RETENTION_STORE_CREDIT_NO_CUSTOMER: { code: 'SCHED_RETENTION_STORE_CREDIT_NO_CUSTOMER', httpStatus: 400, devMessage: 'El pedido no tiene cliente: lo que no se retiene no puede quedar como saldo a favor.' },
  SCHED_RETENTION_POLICY_INVALID: { code: 'SCHED_RETENTION_POLICY_INVALID', httpStatus: 400, devMessage: 'La política de cancelación no es válida: falta el porcentaje o el valor fijo a retener.' },
  SCHED_RETENTION_REACTIVATE_BLOCKED: { code: 'SCHED_RETENTION_REACTIVATE_BLOCKED', httpStatus: 409, devMessage: 'Esta cancelación retuvo parte del anticipo en una orden de gastos de reserva: anúlala o reembólsala antes de reactivar el pedido.' },

  // Adiciones de producto
  OPT_DISABLED: { code: 'OPT_DISABLED', httpStatus: 400, devMessage: 'Las adiciones no están activas en esta tienda.' },
  OPT_COMPONENT_REQUIRED: { code: 'OPT_COMPONENT_REQUIRED', httpStatus: 400, devMessage: 'Cada adición debe tener un insumo, una preparación o un producto asociado.' },
  OPT_GROUP_NOT_FOUND: { code: 'OPT_GROUP_NOT_FOUND', httpStatus: 404, devMessage: 'Grupo de adiciones no encontrado.' },
  OPT_NOT_FOUND: { code: 'OPT_NOT_FOUND', httpStatus: 404, devMessage: 'Adición no encontrada.' },
  OPT_GROUP_RULES: { code: 'OPT_GROUP_RULES', httpStatus: 400, devMessage: 'Las reglas del grupo no son válidas (mínimo, máximo u obligatorio).' },
  OPT_ASSIGNMENT_TARGET: { code: 'OPT_ASSIGNMENT_TARGET', httpStatus: 400, devMessage: 'El grupo se engancha a un producto o a una categoría, no a ambos.' },
  OPT_REQUIRES_SCHEDULE: { code: 'OPT_REQUIRES_SCHEDULE', httpStatus: 400, devMessage: 'Las adiciones solo se venden en pedidos programados: agenda el pedido o quita las adiciones.' },
  OPT_SELECTION_INVALID: { code: 'OPT_SELECTION_INVALID', httpStatus: 400, devMessage: 'Las adiciones elegidas no cumplen las reglas del producto.' },
  // QUI-1005: «Permitir adiciones en la tienda en línea» apagado. Solo el canal en línea.
  OPT_ONLINE_DISABLED: { code: 'OPT_ONLINE_DISABLED', httpStatus: 400, devMessage: 'Esta tienda no permite adiciones en la tienda en línea: quita las adiciones del producto para continuar.' },
  OPT_DRAFT_LINE_LOCKED: { code: 'OPT_DRAFT_LINE_LOCKED', httpStatus: 409, devMessage: 'Esta línea del borrador tiene adiciones y no se puede cambiar aquí: quítala y vuelve a agregarla con sus adiciones.' },
  // QUI-1000 R5: la unidad de la adición debe convertirse a la unidad de inventario de su insumo.
  OPT_UOM_INCOMPATIBLE: { code: 'OPT_UOM_INCOMPATIBLE', httpStatus: 400, devMessage: 'La unidad de la adición no se puede convertir a la unidad de inventario de su insumo. Corrige la unidad de la adición.' },
  OPT_UOM_UNKNOWN: { code: 'OPT_UOM_UNKNOWN', httpStatus: 400, devMessage: 'La unidad de la adición no existe en el catálogo de unidades. Corrige la unidad de la adición.' },
  OPT_DRAFT_ADD_LOCKED: { code: 'OPT_DRAFT_ADD_LOCKED', httpStatus: 409, devMessage: 'Este pedido ya está guardado: no se le pueden agregar productos con adiciones. Cóbralo o cancélalo y registra las adiciones en un pedido nuevo.' },
  // API keys por tienda (/api/v1)
  API_KEY_INVALID: { code: 'API_KEY_INVALID', httpStatus: 401, devMessage: 'API key inválida o expirada.' },
  API_KEY_NOT_FOUND: { code: 'API_KEY_NOT_FOUND', httpStatus: 404, devMessage: 'No se encontró la API key.' },
  API_KEY_LIMIT_REACHED: { code: 'API_KEY_LIMIT_REACHED', httpStatus: 409, devMessage: 'Alcanzaste el máximo de 20 API keys activas. Revoca una para crear otra.' },
  API_KEY_SCOPE_INVALID: { code: 'API_KEY_SCOPE_INVALID', httpStatus: 400, devMessage: 'Los alcances de la API key no son válidos.' },
  API_KEY_FORBIDDEN: { code: 'API_KEY_FORBIDDEN', httpStatus: 403, devMessage: 'Esta API key no tiene permiso para esta operación.' },
  API_KEY_ACTING_USER_INVALID: { code: 'API_KEY_ACTING_USER_INVALID', httpStatus: 400, devMessage: 'El usuario con el que actúa la API key no pertenece a esta tienda.' },
  API_KEY_RATE_LIMITED: { code: 'API_KEY_RATE_LIMITED', httpStatus: 429, devMessage: 'Demasiadas solicitudes con esta API key. Intenta de nuevo en un minuto.' },
  API_KEY_ENVIRONMENT_INVALID: { code: 'API_KEY_ENVIRONMENT_INVALID', httpStatus: 400, devMessage: 'El ambiente de la API key debe ser test o live.' },
  API_KEY_STORE_OFFBOARDED: { code: 'API_KEY_STORE_OFFBOARDED', httpStatus: 409, devMessage: 'Este comercio fue dado de baja: ya no se le pueden crear llaves.' },
  API_KEY_PARTNER_PANEL_ONLY: { code: 'API_KEY_PARTNER_PANEL_ONLY', httpStatus: 403, devMessage: 'Las llaves fiscales y las llaves de prueba solo se administran desde el panel de aliado.' },
  // API pública de facturación /api/v1 (factura y notas, F-B). Códigos estables: el contrato es público.
  API_V1_VALIDATION: { code: 'API_V1_VALIDATION', httpStatus: 422, devMessage: 'La solicitud tiene campos inválidos. Revisa details.fields.' },
  API_V1_IDEMPOTENCY_KEY_REQUIRED: { code: 'API_V1_IDEMPOTENCY_KEY_REQUIRED', httpStatus: 422, devMessage: 'Envía el header Idempotency-Key (1 a 80 caracteres) para crear documentos.' },
  API_V1_IDEMPOTENCY_CONFLICT: { code: 'API_V1_IDEMPOTENCY_CONFLICT', httpStatus: 409, devMessage: 'Esta Idempotency-Key ya se usó con otro cuerpo. Usa una llave nueva para un documento distinto.' },
  API_V1_IDEMPOTENCY_IN_PROGRESS: { code: 'API_V1_IDEMPOTENCY_IN_PROGRESS', httpStatus: 409, devMessage: 'Ya hay una solicitud en curso con esta Idempotency-Key. Consulta el documento en unos segundos.' },
  API_V1_DOCUMENT_NOT_FOUND: { code: 'API_V1_DOCUMENT_NOT_FOUND', httpStatus: 404, devMessage: 'No se encontró el documento.' },
  API_V1_XML_NOT_AVAILABLE: { code: 'API_V1_XML_NOT_AVAILABLE', httpStatus: 409, devMessage: 'Este documento todavía no tiene XML: aún no se ha enviado a la DIAN.' },
  API_V1_LIVE_KEY_NO_PRODUCTION_CONFIG: { code: 'API_V1_LIVE_KEY_NO_PRODUCTION_CONFIG', httpStatus: 409, devMessage: 'Esta es una llave de producción (vdx_live_) y este comercio no tiene configuración DIAN de producción. Una llave de producción nunca emite contra habilitación.' },
  API_V1_LIVE_KEY_TEST_CONFIG_IN_USE: { code: 'API_V1_LIVE_KEY_TEST_CONFIG_IN_USE', httpStatus: 409, devMessage: 'Esta es una llave de producción (vdx_live_) y la configuración DIAN que usaría la emisión de este comercio es la de habilitación. Marca como predeterminada la configuración de producción: una llave de producción nunca emite contra habilitación.' },
  API_V1_PAYROLL_INCONSISTENT: { code: 'API_V1_PAYROLL_INCONSISTENT', httpStatus: 400, devMessage: 'El documento de nómina no cuadra: revisa details.fields (totales, periodo y fechas).' },
  API_V1_RECEIVED_DOCUMENT_CONFLICT: { code: 'API_V1_RECEIVED_DOCUMENT_CONFLICT', httpStatus: 409, devMessage: 'Ya se recibió un documento con el mismo CUFE (o el mismo NIT emisor, tipo, número y fecha) pero con datos fiscales diferentes.' },
  API_V1_RECEIVED_DOCUMENT_OTHER_STORE: { code: 'API_V1_RECEIVED_DOCUMENT_OTHER_STORE', httpStatus: 409, devMessage: 'Esta factura ya fue recibida en otra tienda de la misma empresa.' },
  // Webhooks salientes de Flujos
  WEBHOOK_NOT_FOUND: { code: 'WEBHOOK_NOT_FOUND', httpStatus: 404, devMessage: 'No se encontró el webhook.' },
  WEBHOOK_URL_INVALID: { code: 'WEBHOOK_URL_INVALID', httpStatus: 400, devMessage: 'La URL del webhook no es válida o no está permitida (solo https público).' },
  WEBHOOK_LIMIT_REACHED: { code: 'WEBHOOK_LIMIT_REACHED', httpStatus: 409, devMessage: 'Alcanzaste el máximo de 10 webhooks activos. Desactiva uno para crear otro.' },
  WEBHOOK_EVENT_INVALID: { code: 'WEBHOOK_EVENT_INVALID', httpStatus: 400, devMessage: 'Uno de los eventos del webhook no existe.' },
  WEBHOOK_INACTIVE: { code: 'WEBHOOK_INACTIVE', httpStatus: 409, devMessage: 'El webhook está desactivado.' },
  WEBHOOK_DELIVERY_NOT_RETRYABLE: { code: 'WEBHOOK_DELIVERY_NOT_RETRYABLE', httpStatus: 409, devMessage: 'Solo se pueden reintentar entregas fallidas o agotadas.' },
  WEBHOOK_DELIVERY_NOT_FOUND: { code: 'WEBHOOK_DELIVERY_NOT_FOUND', httpStatus: 404, devMessage: 'No se encontró la entrega del webhook.' },
  // Flujos (vendix.workflow/v1)
  WORKFLOW_STALE: { code: 'WORKFLOW_STALE', httpStatus: 409, devMessage: 'Esta solicitud cambió; recarga.' },
  WORKFLOW_NOT_FOUND: { code: 'WORKFLOW_NOT_FOUND', httpStatus: 404, devMessage: 'No se encontró la solicitud.' },
  WORKFLOW_DEFINITION_NOT_FOUND: { code: 'WORKFLOW_DEFINITION_NOT_FOUND', httpStatus: 404, devMessage: 'No se encontró el flujo.' },
  WORKFLOW_TASK_NOT_FOUND: { code: 'WORKFLOW_TASK_NOT_FOUND', httpStatus: 404, devMessage: 'No se encontró la tarea.' },
  WORKFLOW_TASK_FORBIDDEN: { code: 'WORKFLOW_TASK_FORBIDDEN', httpStatus: 403, devMessage: 'Esta tarea no está asignada a ti.' },
  WORKFLOW_TASK_CLOSED: { code: 'WORKFLOW_TASK_CLOSED', httpStatus: 409, devMessage: 'Esta tarea ya fue atendida o cerrada.' },
  WORKFLOW_ALREADY_VOTED: { code: 'WORKFLOW_ALREADY_VOTED', httpStatus: 409, devMessage: 'Ya registraste tu voto en esta tarea.' },
  WORKFLOW_CLAIM_NOT_ALLOWED: { code: 'WORKFLOW_CLAIM_NOT_ALLOWED', httpStatus: 409, devMessage: 'Esta tarea no se puede tomar.' },
  WORKFLOW_REQUIREMENT_PENDING: { code: 'WORKFLOW_REQUIREMENT_PENDING', httpStatus: 409, devMessage: 'Faltan requisitos para avanzar.' },
  WORKFLOW_NO_TRANSITION: { code: 'WORKFLOW_NO_TRANSITION', httpStatus: 422, devMessage: 'No hay una transición definida para este resultado.' },
  WORKFLOW_COMMENT_REQUIRED: { code: 'WORKFLOW_COMMENT_REQUIRED', httpStatus: 422, devMessage: 'Esta decisión requiere un comentario.' },
  WORKFLOW_FORM_INVALID: { code: 'WORKFLOW_FORM_INVALID', httpStatus: 422, devMessage: 'Los datos del formulario no son válidos.' },
  WORKFLOW_OUTCOME_INVALID: { code: 'WORKFLOW_OUTCOME_INVALID', httpStatus: 422, devMessage: 'El resultado no es válido para esta etapa.' },
  WORKFLOW_NOT_ACTIVE: { code: 'WORKFLOW_NOT_ACTIVE', httpStatus: 409, devMessage: 'El flujo no está publicado y activo.' },
  WORKFLOW_DISABLED: { code: 'WORKFLOW_DISABLED', httpStatus: 409, devMessage: 'El flujo está apagado.' },
  WORKFLOW_MANUAL_START_DISABLED: { code: 'WORKFLOW_MANUAL_START_DISABLED', httpStatus: 409, devMessage: 'Este flujo no tiene el disparador «Inicio manual»: se inicia solo con sus otros disparadores.' },
  WORKFLOW_ENTRY_REPEATED: { code: 'WORKFLOW_ENTRY_REPEATED', httpStatus: 409, devMessage: 'El mismo cliente o registro ya entró a este flujo dentro de la ventana «no repetir».' },
  WORKFLOW_GUARD_BLOCKED: { code: 'WORKFLOW_GUARD_BLOCKED', httpStatus: 409, devMessage: 'Una guarda de la etapa impide avanzar.' },
  WORKFLOW_MIGRATION_INVALID: { code: 'WORKFLOW_MIGRATION_INVALID', httpStatus: 422, devMessage: 'El mapa de migración no es válido.' },
  WORKFLOW_ACTION_NOT_RETRYABLE: { code: 'WORKFLOW_ACTION_NOT_RETRYABLE', httpStatus: 409, devMessage: 'La acción no está fallida o ya se reintentó.' },
  WORKFLOW_SUBJECT_NOT_FOUND: { code: 'WORKFLOW_SUBJECT_NOT_FOUND', httpStatus: 404, devMessage: 'El registro asociado a la solicitud no existe en esta tienda.' },
  WORKFLOW_START_FORBIDDEN: { code: 'WORKFLOW_START_FORBIDDEN', httpStatus: 403, devMessage: 'Tu rol no puede iniciar este flujo.' },
  WORKFLOW_INSTANCE_CLOSED: { code: 'WORKFLOW_INSTANCE_CLOSED', httpStatus: 409, devMessage: 'La solicitud ya está cerrada.' },
  WORKFLOW_STAGE_NOT_FOUND: { code: 'WORKFLOW_STAGE_NOT_FOUND', httpStatus: 422, devMessage: 'La etapa indicada no existe en este flujo.' },
  WORKFLOW_GROUP_NOT_FOUND: { code: 'WORKFLOW_GROUP_NOT_FOUND', httpStatus: 404, devMessage: 'No se encontró el grupo de trabajo.' },
  WORKFLOW_GROUP_DUPLICATE: { code: 'WORKFLOW_GROUP_DUPLICATE', httpStatus: 409, devMessage: 'Ya existe un grupo con ese nombre o clave.' },
  WORKFLOW_GROUP_MEMBER_INVALID: { code: 'WORKFLOW_GROUP_MEMBER_INVALID', httpStatus: 422, devMessage: 'La persona no pertenece a esta tienda.' },
  WORKFLOW_KEY_TAKEN: { code: 'WORKFLOW_KEY_TAKEN', httpStatus: 409, devMessage: 'Ya existe un flujo con esa clave.' },
  WORKFLOW_TEMPLATE_NOT_FOUND: { code: 'WORKFLOW_TEMPLATE_NOT_FOUND', httpStatus: 404, devMessage: 'No se encontró esa plantilla de flujo.' },
  WORKFLOW_DRAFT_CONFLICT: { code: 'WORKFLOW_DRAFT_CONFLICT', httpStatus: 409, devMessage: 'Otro usuario modificó el borrador; recarga para ver sus cambios.' },
  WORKFLOW_DRAFT_INVALID: { code: 'WORKFLOW_DRAFT_INVALID', httpStatus: 422, devMessage: 'El borrador debe ser un objeto JSON de hasta 256 KB.' },
  WORKFLOW_INVALID: { code: 'WORKFLOW_INVALID', httpStatus: 422, devMessage: 'La definición del flujo tiene errores; corrígelos para publicar.' },
  WORKFLOW_VERSION_NOT_FOUND: { code: 'WORKFLOW_VERSION_NOT_FOUND', httpStatus: 404, devMessage: 'No se encontró esa versión del flujo.' },
  WORKFLOW_IDEMPOTENCY_KEY_REQUIRED: { code: 'WORKFLOW_IDEMPOTENCY_KEY_REQUIRED', httpStatus: 400, devMessage: 'Falta el encabezado Idempotency-Key (máximo 80 caracteres).' },
  WORKFLOW_IDEMPOTENCY_KEY_CONFLICT: { code: 'WORKFLOW_IDEMPOTENCY_KEY_CONFLICT', httpStatus: 409, devMessage: 'Esta clave de idempotencia ya se usó para otra operación.' },
  // Operación de Flujos (bloque 8)
  WORKFLOW_PUBLIC_NOT_FOUND: { code: 'WORKFLOW_PUBLIC_NOT_FOUND', httpStatus: 404, devMessage: 'Este enlace no existe o ya no está disponible.' },
  WORKFLOW_PUBLIC_LINK_UNAVAILABLE: { code: 'WORKFLOW_PUBLIC_LINK_UNAVAILABLE', httpStatus: 422, devMessage: 'Este flujo no puede publicarse como formulario por enlace.' },
  WORKFLOW_PUBLIC_CONSENT_REQUIRED: { code: 'WORKFLOW_PUBLIC_CONSENT_REQUIRED', httpStatus: 422, devMessage: 'Debes aceptar el aviso de privacidad para enviar el formulario.' },
  WORKFLOW_PUBLIC_PAYLOAD_TOO_LARGE: { code: 'WORKFLOW_PUBLIC_PAYLOAD_TOO_LARGE', httpStatus: 413, devMessage: 'El formulario enviado es demasiado grande.' },
  // Candado de aprobación (flujos-adm P1.3)
  WORKFLOW_APPROVAL_PENDING: { code: 'WORKFLOW_APPROVAL_PENDING', httpStatus: 409, devMessage: 'Esta operación quedó pendiente de aprobación; se ejecuta cuando la solicitud se apruebe.' },
  WORKFLOW_APPROVAL_USED: { code: 'WORKFLOW_APPROVAL_USED', httpStatus: 409, devMessage: 'Esta aprobación ya se usó; vuelve a intentar la operación para pedir otra.' },
  WORKFLOW_APPROVAL_REJECTED: { code: 'WORKFLOW_APPROVAL_REJECTED', httpStatus: 409, devMessage: 'La solicitud de aprobación de esta operación fue rechazada.' },
  WORKFLOW_APPROVAL_REQUIRED: { code: 'WORKFLOW_APPROVAL_REQUIRED', httpStatus: 409, devMessage: 'Esta operación necesita aprobación y no puede hacerse por esta ruta; usa la ruta que abre la solicitud.' },
  // Flujos P3 · T1
  WORKFLOW_INBOUND_UNAVAILABLE: { code: 'WORKFLOW_INBOUND_UNAVAILABLE', httpStatus: 422, devMessage: 'Este flujo no declara el disparador necesario o no está publicado.' },
  WORKFLOW_INBOUND_ALREADY_ACTIVE: { code: 'WORKFLOW_INBOUND_ALREADY_ACTIVE', httpStatus: 409, devMessage: 'Ya está activo; rota el secreto si necesitas uno nuevo.' },
  WORKFLOW_INBOUND_NOT_ACTIVATED: { code: 'WORKFLOW_INBOUND_NOT_ACTIVATED', httpStatus: 404, devMessage: 'Este flujo todavía no tiene esta conexión.' },
  WORKFLOW_INBOUND_NOT_FOUND: { code: 'WORKFLOW_INBOUND_NOT_FOUND', httpStatus: 404, devMessage: 'Este webhook no existe o está desactivado.' },
  WORKFLOW_INBOUND_SIGNATURE_INVALID: { code: 'WORKFLOW_INBOUND_SIGNATURE_INVALID', httpStatus: 401, devMessage: 'Firma ausente, inválida o vencida.' },
  WORKFLOW_INBOUND_RATE_LIMITED: { code: 'WORKFLOW_INBOUND_RATE_LIMITED', httpStatus: 429, devMessage: 'Superaste el límite de llamadas por minuto de este webhook.' },
  WORKFLOW_INBOUND_PAYLOAD_INVALID: { code: 'WORKFLOW_INBOUND_PAYLOAD_INVALID', httpStatus: 400, devMessage: 'El cuerpo debe ser un JSON con la forma {"values": {...}}.' },
  WORKFLOW_INBOUND_PAYLOAD_TOO_LARGE: { code: 'WORKFLOW_INBOUND_PAYLOAD_TOO_LARGE', httpStatus: 413, devMessage: 'El cuerpo supera los 64 KB permitidos.' },
  WORKFLOW_INBOUND_KEY_REQUIRED: { code: 'WORKFLOW_INBOUND_KEY_REQUIRED', httpStatus: 400, devMessage: 'Falta el encabezado Idempotency-Key (de 1 a 120 caracteres).' },
  // Flujos P3 · T2
  WORKFLOW_SECRET_NOT_FOUND: { code: 'WORKFLOW_SECRET_NOT_FOUND', httpStatus: 404, devMessage: 'No se encontró el secreto.' },
  WORKFLOW_SECRET_DUPLICATE: { code: 'WORKFLOW_SECRET_DUPLICATE', httpStatus: 409, devMessage: 'Ya existe un secreto con ese nombre.' },
  WORKFLOW_SECRET_IN_USE: { code: 'WORKFLOW_SECRET_IN_USE', httpStatus: 409, devMessage: 'El secreto lo usan flujos publicados; quítalo de ellos antes de borrarlo.' },
  // Flujos P3 · T3
  WORKFLOW_CONNECTOR_NOT_FOUND: { code: 'WORKFLOW_CONNECTOR_NOT_FOUND', httpStatus: 404, devMessage: 'No se encontró ese conector.' },
  WORKFLOW_CONNECTOR_NOT_TESTABLE: { code: 'WORKFLOW_CONNECTOR_NOT_TESTABLE', httpStatus: 422, devMessage: 'Este conector se prueba desde su flujo.' },
  // Flujos P3 · T5
  WORKFLOW_COLLECTION_NOT_FOUND: { code: 'WORKFLOW_COLLECTION_NOT_FOUND', httpStatus: 404, devMessage: 'No se encontró la colección.' },
  WORKFLOW_COLLECTION_INVALID: { code: 'WORKFLOW_COLLECTION_INVALID', httpStatus: 422, devMessage: 'La colección tiene datos no válidos.' },
  WORKFLOW_COLLECTION_KEY_TAKEN: { code: 'WORKFLOW_COLLECTION_KEY_TAKEN', httpStatus: 409, devMessage: 'Ya existe una colección con esa clave.' },
  WORKFLOW_COLLECTION_ARCHIVED: { code: 'WORKFLOW_COLLECTION_ARCHIVED', httpStatus: 409, devMessage: 'La colección está archivada.' },
  WORKFLOW_COLLECTION_FIELD_IN_USE: { code: 'WORKFLOW_COLLECTION_FIELD_IN_USE', httpStatus: 409, devMessage: 'Un campo lo usan flujos publicados; quítalo de ellos antes de cambiarlo.' },
  WORKFLOW_RECORD_NOT_FOUND: { code: 'WORKFLOW_RECORD_NOT_FOUND', httpStatus: 404, devMessage: 'No se encontró el registro.' },
  WORKFLOW_RECORD_INVALID: { code: 'WORKFLOW_RECORD_INVALID', httpStatus: 422, devMessage: 'Los datos del registro no son válidos.' },
  // Flujos P3 · T4
  WORKFLOW_PUBLIC_CAPTCHA_INVALID: { code: 'WORKFLOW_PUBLIC_CAPTCHA_INVALID', httpStatus: 422, devMessage: 'No pudimos verificar que no eres un robot. Intenta de nuevo.' },
  WORKFLOW_PUBLIC_UPLOAD_PROOF_REQUIRED: { code: 'WORKFLOW_PUBLIC_UPLOAD_PROOF_REQUIRED', httpStatus: 403, devMessage: 'Resuelve la verificación antes de subir archivos.' },
  WORKFLOW_UPLOAD_TOO_MANY: { code: 'WORKFLOW_UPLOAD_TOO_MANY', httpStatus: 429, devMessage: 'Demasiadas subidas abiertas en este enlace. Termina o espera a que venzan las anteriores.' },
  WORKFLOW_UPLOAD_INVALID: { code: 'WORKFLOW_UPLOAD_INVALID', httpStatus: 422, devMessage: 'La subida del archivo no es válida.' },
  WORKFLOW_UPLOAD_NOT_FOUND: { code: 'WORKFLOW_UPLOAD_NOT_FOUND', httpStatus: 404, devMessage: 'La subida no existe o ya venció.' },
  WORKFLOW_TRACKING_LINK_NOT_FOUND: { code: 'WORKFLOW_TRACKING_LINK_NOT_FOUND', httpStatus: 404, devMessage: 'No se encontró el enlace de seguimiento.' },
  // IA dentro de Flujos (flujos-adm P6)
  WORKFLOW_AI_STAGE_INVALID: { code: 'WORKFLOW_AI_STAGE_INVALID', httpStatus: 422, devMessage: 'Esa etapa no es un paso de IA de este flujo.' },
  WORKFLOW_AI_TEST_INVALID: { code: 'WORKFLOW_AI_TEST_INVALID', httpStatus: 422, devMessage: 'Los datos de prueba del paso de IA no son válidos.' },
  WORKFLOW_AI_USAGE_MONTH_INVALID: { code: 'WORKFLOW_AI_USAGE_MONTH_INVALID', httpStatus: 422, devMessage: 'El mes debe tener el formato AAAA-MM y estar dentro de los últimos 12 meses.' },
  WORKFLOW_INSIGHTS_RATE_LIMITED: { code: 'WORKFLOW_INSIGHTS_RATE_LIMITED', httpStatus: 429, devMessage: 'Ya se generó un resumen hace menos de una hora.' },
  // Operación de producción (flujos-adm P7)
  WORKFLOW_PLAN_LIMIT_REACHED: { code: 'WORKFLOW_PLAN_LIMIT_REACHED', httpStatus: 402, devMessage: 'Llegaste al límite de tu plan para Flujos este mes.' },
  WORKFLOW_INTAKE_UNAVAILABLE: { code: 'WORKFLOW_INTAKE_UNAVAILABLE', httpStatus: 503, devMessage: 'Este formulario no está recibiendo solicitudes en este momento. Intenta más tarde.' },
  WORKFLOW_LIMITS_INVALID: { code: 'WORKFLOW_LIMITS_INVALID', httpStatus: 422, devMessage: 'Los límites de Flujos del plan no son válidos.' },
  WORKFLOW_ACCESS_INVALID: { code: 'WORKFLOW_ACCESS_INVALID', httpStatus: 422, devMessage: 'Los permisos del flujo no son válidos.' },
  WORKFLOW_DESIGN_FORBIDDEN: { code: 'WORKFLOW_DESIGN_FORBIDDEN', httpStatus: 403, devMessage: 'No tienes permiso para diseñar este flujo.' },
  WORKFLOW_STAGE_ACT_FORBIDDEN: { code: 'WORKFLOW_STAGE_ACT_FORBIDDEN', httpStatus: 403, devMessage: 'Esta etapa solo la pueden decidir las personas que el flujo indica.' },
  WORKFLOW_AUDIT_UNAVAILABLE: { code: 'WORKFLOW_AUDIT_UNAVAILABLE', httpStatus: 503, devMessage: 'No se pudo registrar la auditoría; la acción no se realizó. Intenta de nuevo.' },
  WORKFLOW_AUDIT_FILTER_INVALID: { code: 'WORKFLOW_AUDIT_FILTER_INVALID', httpStatus: 422, devMessage: 'Los filtros de la auditoría no son válidos.' },
  WORKFLOW_EXPORT_IN_PROGRESS: { code: 'WORKFLOW_EXPORT_IN_PROGRESS', httpStatus: 409, devMessage: 'Ya hay una exportación en curso.' },
  WORKFLOW_EXPORT_NOT_FOUND: { code: 'WORKFLOW_EXPORT_NOT_FOUND', httpStatus: 404, devMessage: 'No se encontró la exportación.' },
  WORKFLOW_EXPORT_NOT_READY: { code: 'WORKFLOW_EXPORT_NOT_READY', httpStatus: 409, devMessage: 'La exportación todavía no está lista.' },
  WORKFLOW_EXPORT_EXPIRED: { code: 'WORKFLOW_EXPORT_EXPIRED', httpStatus: 410, devMessage: 'La exportación venció. Solicita una nueva.' },
  REPORT_EXPORT_EMPTY: { code: 'REPORT_EXPORT_EMPTY', httpStatus: 422, devMessage: 'No hay datos para descargar con los filtros seleccionados.' },
  REPORT_EXPORT_TIMEOUT: { code: 'REPORT_EXPORT_TIMEOUT', httpStatus: 504, devMessage: 'El Excel tardó demasiado en armarse. Prueba con un rango de fechas más corto.' },
  // Documental D1 (flujos-documental S5)
  DOCUMENT_TOO_LARGE: { code: 'DOCUMENT_TOO_LARGE', httpStatus: 413, devMessage: 'El archivo supera el tamaño máximo permitido.' },
  DOCUMENT_TYPE_NOT_ALLOWED: { code: 'DOCUMENT_TYPE_NOT_ALLOWED', httpStatus: 415, devMessage: 'Este tipo de archivo no está permitido.' },
  DOCUMENT_TYPE_MISMATCH: { code: 'DOCUMENT_TYPE_MISMATCH', httpStatus: 422, devMessage: 'El contenido del archivo no corresponde a su extensión o tipo.' },
  DOCUMENT_NOT_FOUND: { code: 'DOCUMENT_NOT_FOUND', httpStatus: 404, devMessage: 'No se encontró el documento.' },
  DOCUMENT_FILE_REQUIRED: { code: 'DOCUMENT_FILE_REQUIRED', httpStatus: 400, devMessage: 'Adjunta un archivo en el campo "file".' },
  DOCUMENT_TARGET_INVALID: { code: 'DOCUMENT_TARGET_INVALID', httpStatus: 422, devMessage: 'El requisito o campo indicado no corresponde a la etapa actual de la solicitud.' },
  DOCUMENT_RETAINED: { code: 'DOCUMENT_RETAINED', httpStatus: 409, devMessage: 'El archivo está bajo retención legal o su periodo de retención sigue vigente; no se puede borrar.' },
  // Firma electrónica simple (flujos-adm P4.2)
  SIGNATURE_DOCUMENT_NOT_SIGNABLE: { code: 'SIGNATURE_DOCUMENT_NOT_SIGNABLE', httpStatus: 409, devMessage: 'Solo se puede enviar a firmar un documento emitido.' },
  SIGNATURE_REQUEST_NOT_FOUND: { code: 'SIGNATURE_REQUEST_NOT_FOUND', httpStatus: 404, devMessage: 'No se encontró la solicitud de firma.' },
  SIGNATURE_SIGNER_INVALID: { code: 'SIGNATURE_SIGNER_INVALID', httpStatus: 422, devMessage: 'Los datos del firmante no son válidos.' },
  SIGNATURE_NO_WHATSAPP_CHANNEL: { code: 'SIGNATURE_NO_WHATSAPP_CHANNEL', httpStatus: 422, devMessage: 'La tienda no tiene un canal de WhatsApp conectado.' },
  SIGNATURE_NO_PUBLIC_DOMAIN: { code: 'SIGNATURE_NO_PUBLIC_DOMAIN', httpStatus: 422, devMessage: 'La tienda no tiene un dominio público para enviar el enlace de firma.' },
  SIGNATURE_DELIVERY_FAILED: { code: 'SIGNATURE_DELIVERY_FAILED', httpStatus: 502, devMessage: 'No se pudo enviar el mensaje al firmante.' },
  SIGNATURE_REQUEST_CLOSED: { code: 'SIGNATURE_REQUEST_CLOSED', httpStatus: 409, devMessage: 'La solicitud de firma ya no admite cambios.' },
  SIGNATURE_PUBLIC_NOT_FOUND: { code: 'SIGNATURE_PUBLIC_NOT_FOUND', httpStatus: 404, devMessage: 'Este enlace no está disponible.' },
  SIGNATURE_OTP_INVALID: { code: 'SIGNATURE_OTP_INVALID', httpStatus: 422, devMessage: 'Código incorrecto.' },
  SIGNATURE_OTP_REQUIRED: { code: 'SIGNATURE_OTP_REQUIRED', httpStatus: 422, devMessage: 'Verifica el código que te enviamos antes de firmar.' },
  SIGNATURE_OTP_RATE_LIMIT: { code: 'SIGNATURE_OTP_RATE_LIMIT', httpStatus: 429, devMessage: 'Espera un momento antes de pedir otro código.' },
  SIGNATURE_BLOCKED: { code: 'SIGNATURE_BLOCKED', httpStatus: 403, devMessage: 'Se superó el número de intentos. Pide un nuevo enlace a quien te envió el documento.' },
  SIGNATURE_CONSENT_REQUIRED: { code: 'SIGNATURE_CONSENT_REQUIRED', httpStatus: 422, devMessage: 'Debes aceptar el consentimiento para firmar.' },
  SIGNATURE_IMAGE_INVALID: { code: 'SIGNATURE_IMAGE_INVALID', httpStatus: 422, devMessage: 'El trazo de la firma no es válido.' },
  SIGNATURE_ALREADY_SIGNED: { code: 'SIGNATURE_ALREADY_SIGNED', httpStatus: 409, devMessage: 'Este documento ya fue firmado con este enlace.' },
  // Lectura con IA de documentos (flujos-adm P4.3)
  DOCUMENT_CHECK_NOT_FOUND: { code: 'DOCUMENT_CHECK_NOT_FOUND', httpStatus: 404, devMessage: 'No se encontró la lectura del documento.' },
  DOCUMENT_CHECK_FIELDS_INVALID: { code: 'DOCUMENT_CHECK_FIELDS_INVALID', httpStatus: 422, devMessage: 'Los campos a leer no corresponden al formulario de la etapa actual de la solicitud.' },
  DOCUMENT_CHECK_FILE_UNSUPPORTED: { code: 'DOCUMENT_CHECK_FILE_UNSUPPORTED', httpStatus: 422, devMessage: 'La IA solo puede leer imágenes y PDF.' },
  DOCUMENT_CHECK_AI_FAILED: { code: 'DOCUMENT_CHECK_AI_FAILED', httpStatus: 502, devMessage: 'La IA no pudo leer el documento. Inténtalo de nuevo.' },
  DOCUMENT_CHECK_AI_TIMEOUT: { code: 'DOCUMENT_CHECK_AI_TIMEOUT', httpStatus: 504, devMessage: 'La lectura del documento tardó demasiado. Inténtalo de nuevo.' },
  // Documental P4.1 · plantillas y documentos emitidos
  DOCTPL_NOT_FOUND: { code: 'DOCTPL_NOT_FOUND', httpStatus: 404, devMessage: 'No se encontró la plantilla.' },
  DOCTPL_KEY_TAKEN: { code: 'DOCTPL_KEY_TAKEN', httpStatus: 409, devMessage: 'Ya existe una plantilla con esa clave en la tienda.' },
  DOCTPL_INVALID: { code: 'DOCTPL_INVALID', httpStatus: 422, devMessage: 'El contenido de la plantilla no es válido.' },
  DOCTPL_ARCHIVED: { code: 'DOCTPL_ARCHIVED', httpStatus: 409, devMessage: 'La plantilla está archivada.' },
  DOCTPL_NOT_PUBLISHED: { code: 'DOCTPL_NOT_PUBLISHED', httpStatus: 422, devMessage: 'La plantilla no tiene una versión publicada.' },
  DOCTPL_BASE_PDF_REQUIRED: { code: 'DOCTPL_BASE_PDF_REQUIRED', httpStatus: 422, devMessage: 'Sube el PDF base de la plantilla antes de continuar.' },
  DOCISSUE_DATA_MISSING: { code: 'DOCISSUE_DATA_MISSING', httpStatus: 422, devMessage: 'Falta un dato para emitir el documento.' },
  DOCISSUE_NOT_FOUND: { code: 'DOCISSUE_NOT_FOUND', httpStatus: 404, devMessage: 'No se encontró el documento emitido.' },
  DOCISSUE_STATE: { code: 'DOCISSUE_STATE', httpStatus: 409, devMessage: 'El documento no está en un estado que permita esta operación.' },
  DOCISSUE_INSTANCE_CLOSED: { code: 'DOCISSUE_INSTANCE_CLOSED', httpStatus: 409, devMessage: 'La solicitud ya no está activa.' },

  // Documental P4.4/P4.6/P4.7 · retención, vencimientos, perfil y búsqueda
  DOCUMENT_PURGED: { code: 'DOCUMENT_PURGED', httpStatus: 410, devMessage: 'Documento purgado por política de retención.' },
  DOCRET_POLICY_NOT_FOUND: { code: 'DOCRET_POLICY_NOT_FOUND', httpStatus: 404, devMessage: 'No se encontró la política de retención.' },
  DOCRET_POLICY_KEY_TAKEN: { code: 'DOCRET_POLICY_KEY_TAKEN', httpStatus: 409, devMessage: 'Ya existe una política de retención con esa clave en la tienda.' },
  DOCRET_RUN_NOT_FOUND: { code: 'DOCRET_RUN_NOT_FOUND', httpStatus: 404, devMessage: 'No se encontró la corrida de purga.' },
  DOCRET_RUN_IN_PROGRESS: { code: 'DOCRET_RUN_IN_PROGRESS', httpStatus: 409, devMessage: 'Ya hay una purga en curso para esta tienda.' },
  DOCPROFILE_INVALID: { code: 'DOCPROFILE_INVALID', httpStatus: 422, devMessage: 'Los datos del perfil del documento no son válidos.' },

  // System
  SYS_INTERNAL_001: {
    code: 'SYS_INTERNAL_001',
    httpStatus: 500,
    devMessage: 'Unexpected internal error',
  },
  SYS_VALIDATION_001: {
    code: 'SYS_VALIDATION_001',
    httpStatus: 422,
    devMessage: 'DTO validation failed',
  },
  // D.3 (ERR-22): throttle global IP (@nestjs/throttler) excedido.
  // Lo asigna AllExceptionsFilter a TODO 429 no-Vendix (el guard de fábrica
  // no trae error_code); los 429 de dominio (SUP_PQR_005, REV_*, AI_APP_004…)
  // conservan su código porque son VendixHttpException.
  RATE_LIMIT_001: {
    code: 'RATE_LIMIT_001',
    httpStatus: 429,
    devMessage: 'Too many requests, slow down and retry',
  },
  SYS_NOT_FOUND_001: {
    code: 'SYS_NOT_FOUND_001',
    httpStatus: 404,
    devMessage: 'Resource not found',
  },
  /**
   * FQ2 (RQ2.2) — el filtro global traduce Prisma P2002 (único repetido) a 409.
   * El texto crudo de Prisma (tabla/columna) nunca viaja al cliente.
   */
  SYS_DUPLICATE_001: {
    code: 'SYS_DUPLICATE_001',
    httpStatus: 409,
    devMessage:
      'Ya existe un registro con ese valor. Cambia el dato repetido e inténtalo de nuevo.',
  },
  /**
   * FQ2 (RQ2.2, fix P1-1) — Prisma P2025 escapado de un servicio a 404, con
   * código propio: `SYS_NOT_FOUND_001` lo lanzan ~190 servicios a propósito, y
   * el frontend necesita distinguir «el servicio dijo que no existe» de «la base
   * no encontró un registro que la operación necesitaba».
   */
  SYS_RECORD_MISSING_001: {
    code: 'SYS_RECORD_MISSING_001',
    httpStatus: 404,
    devMessage:
      'No encontramos el registro que buscas. Puede que se haya eliminado.',
  },
  /** FQ2 (RQ2.2) — Prisma P2003 (llave foránea: otro registro lo usa) a 409. */
  SYS_IN_USE_001: {
    code: 'SYS_IN_USE_001',
    httpStatus: 409,
    devMessage:
      'No se puede completar porque otro registro lo está usando.',
  },
  /**
   * FQ2 (RQ2.5, R3) — el proceso fiscal no puede continuar porque falta algo.
   * Contrato: `details.missing: [{ code, message, action_route }]`. Los guardas
   * que lo lanzan llegan en F1a/F1b.
   */
  FISCAL_PROCESS_NOT_READY: {
    code: 'FISCAL_PROCESS_NOT_READY',
    httpStatus: 422,
    devMessage:
      'Falta completar la configuración fiscal para continuar. Revisa la lista de pendientes y complétalos.',
    // FQ2 (P2-2 r2): el asistente existe en tienda y en organización con la
    // misma ruta; cada pendiente de `details.missing` trae además la suya.
    suggested_action: {
      label: 'Completar la configuración fiscal',
      route: '/admin/fiscal/wizard',
    },
  },
  /**
   * F1 · T1.4 (F1-R6, F1-R9) — la tienda ve en lectura lo que es de la
   * organización (presupuestos, activos fijos, novedades) y no lo modifica.
   * Cada servicio pasa su propio mensaje en español, sin identificadores.
   */
  ORG_RECORD_READ_ONLY: {
    code: 'ORG_RECORD_READ_ONLY',
    httpStatus: 403,
    devMessage:
      'Este registro es de la organización. Solo se puede consultar desde la tienda.',
  },
  /** FQ2 (RQ2.3) — eliminar una categoría de impuesto que usan productos. */
  TAX_CATEGORY_IN_USE_001: {
    code: 'TAX_CATEGORY_IN_USE_001',
    httpStatus: 409,
    devMessage:
      'Este impuesto está en uso por productos. Quítalo de esos productos o desactívalo en lugar de eliminarlo.',
    // FQ2 (P2-2 r2): ruta del panel de tienda, sin ids (DT-68). El panel de
    // organización no tiene esa ruta: su servicio quita la acción al lanzar.
    suggested_action: { label: 'Ver productos', route: '/admin/products' },
  },
  /** FQ2 (RQ2.3) — la organización administra los impuestos de todas sus tiendas. */
  TAX_MANAGED_BY_ORGANIZATION_001: {
    code: 'TAX_MANAGED_BY_ORGANIZATION_001',
    httpStatus: 400,
    devMessage:
      'Los impuestos de esta organización se administran a nivel de la organización. Haz el cambio desde el panel de la organización.',
    // Sin `suggested_action` a propósito (P2-2 r2): se lanza desde el panel de
    // tienda y ninguna ruta de ese panel lleva al de la organización (pasar de
    // uno a otro es un cambio de entorno, no una navegación).
  },
  /**
   * A3/A5 (impuestos-venta) — una retención (withholding/reteiva/reteica) no es
   * un impuesto de venta: sus conceptos viven en Contabilidad → Retenciones y
   * declaraciones (`withholding_concepts`). Lo lanzan el API de tienda y de
   * organización, por lo que también lo reciben Vex y el wizard fiscal.
   */
  TAX_WITHHOLDING_NOT_SALES_TAX_001: {
    code: 'TAX_WITHHOLDING_NOT_SALES_TAX_001',
    httpStatus: 400,
    devMessage:
      'Las retenciones no se crean como impuesto de venta. Las retenciones se configuran en Contabilidad → Retenciones y declaraciones.',
    suggested_action: {
      label: 'Ir a Retenciones y declaraciones',
      route: '/admin/accounting/taxes',
    },
    field: 'tax_type',
  },
  /**
   * C3 (impuestos-venta, Parte C) — el ICA no se cobra en el precio: lo paga el
   * negocio. No se crea como impuesto de venta; su tarifa vive en Contabilidad
   * → Retenciones y declaraciones → Tarifas ICA (la ReteICA sigue siendo una
   * retención de la factura).
   */
  TAX_ICA_NOT_SALES_TAX_001: {
    code: 'TAX_ICA_NOT_SALES_TAX_001',
    httpStatus: 400,
    devMessage:
      'El ICA no se cobra en el precio: lo paga el negocio. Consulta tu tarifa en Retenciones y declaraciones → Tarifas ICA.',
    suggested_action: {
      label: 'Ir a Tarifas ICA',
      route: '/admin/accounting/taxes/ica',
    },
    field: 'tax_type',
  },
  /** FQ2 (RQ2.3) — falta indicar la tienda al trabajar impuestos por tienda. */
  TAX_STORE_REQUIRED_001: {
    code: 'TAX_STORE_REQUIRED_001',
    httpStatus: 400,
    devMessage:
      'Elige la tienda a la que pertenece el impuesto e inténtalo de nuevo.',
  },
  /** FQ2 (RQ2.3) — la tienda indicada no es de esta organización. */
  // F7-R1: a store of another organization is a 404 that does not reveal it exists.
  TAX_STORE_NOT_IN_ORGANIZATION_001: {
    code: 'TAX_STORE_NOT_IN_ORGANIZATION_001',
    httpStatus: 404,
    devMessage:
      'La tienda elegida no pertenece a esta organización. Elige una de tus tiendas.',
  },
  SYS_FORBIDDEN_001: {
    code: 'SYS_FORBIDDEN_001',
    httpStatus: 403,
    devMessage: 'Access denied',
  },
  SYS_UNAUTHORIZED_001: {
    code: 'SYS_UNAUTHORIZED_001',
    httpStatus: 401,
    devMessage: 'Authentication required',
  },
  SYS_CONFLICT_001: {
    code: 'SYS_CONFLICT_001',
    httpStatus: 409,
    devMessage: 'Resource conflict',
  },
  /**
   * La base está saturada: la transacción interactiva venció (Prisma P2028),
   * no hubo conexión libre en el pool (P2024) o una escritura dentro de la tx
   * volvió sin fila porque la tx se cerró bajo ella. Prisma ya hizo rollback:
   * no quedó nada a medias y reintentar es seguro. 503 y no 500 porque la
   * petición es válida; lo que falta es capacidad en este momento.
   *
   * El mensaje es el texto que ve el usuario (S4 de
   * odd/tasks/transacciones-colgadas-cancelaciones.md); el frontend lo repite
   * en `error-messages.ts`.
   */
  SYS_BUSY_001: {
    code: 'SYS_BUSY_001',
    httpStatus: 503,
    devMessage: 'El sistema está ocupado, intenta de nuevo en unos segundos',
  },
  /**
   * RED DE SEGURIDAD DEL FILTRO GLOBAL — Prisma P2020 («value out of range»).
   *
   * Por qué existe: `ParseIntPipe` acepta `999999999999999999` porque ES un
   * entero sintácticamente válido; quien lo rechaza es Postgres, ya dentro de la
   * consulta, con `22003` sobre una columna `int4`. Sin este código, cualquier
   * `:id` desmesurado —o un bot barriendo la API— produce un 500 que ensucia la
   * observabilidad con falsos incidentes de servidor.
   *
   * Por qué 400 y no 404: la petición nunca llegó a ser una búsqueda. Postgres
   * se negó a comparar el valor, así que responder 404 afirmaría que se buscó y
   * no se encontró, cuando lo cierto es que el identificador no es legal para la
   * columna.
   *
   * El texto crudo de Prisma NO viaja al cliente: incluye el fragmento de la
   * invocación con nombres de tabla y columna. Ese detalle va al log.
   */
  SYS_VALUE_OUT_OF_RANGE_001: {
    code: 'SYS_VALUE_OUT_OF_RANGE_001',
    httpStatus: 400,
    devMessage:
      'A value in the request exceeds the range the database column can store (Prisma P2020)',
  },
  /**
   * RED DE SEGURIDAD DEL FILTRO GLOBAL — subconjunto ESTRECHO de
   * `PrismaClientValidationError`: solo el desajuste de TIPO de un valor.
   *
   * `PrismaClientValidationError` cubre dos poblaciones muy distintas y
   * mezclarlas sería el peor de los arreglos. «Unknown argument» o «Argument X
   * is missing» son consultas que Vendix construyó mal: bugs del servidor, y
   * deben seguir siendo 500 para que sigan doliendo y se vean. Solo el caso
   * «Invalid value provided. Expected Int, provided String» tiene su origen en
   * el dato que mandó el cliente, y ese es el único que este código traduce.
   */
  SYS_INVALID_FIELD_VALUE_001: {
    code: 'SYS_INVALID_FIELD_VALUE_001',
    httpStatus: 400,
    devMessage:
      'A request value does not match the type the model field expects (narrow PrismaClientValidationError subset)',
  },

  // Role scope (QUI-72) — shared by superadmin / organization / store levels.
  // Live next to SYS_* on purpose: the scope matrix is cross-domain, so the
  // three levels must answer with the SAME code for the same violation.
  ROLE_SCOPE_001: {
    code: 'ROLE_SCOPE_001',
    httpStatus: 403,
    devMessage: 'Role is read-only at this level (scope/edit matrix)',
  },
  ROLE_SCOPE_002: {
    code: 'ROLE_SCOPE_002',
    httpStatus: 403,
    devMessage: 'Organization context required to resolve role scope',
  },
  ROLE_SCOPE_003: {
    code: 'ROLE_SCOPE_003',
    httpStatus: 403,
    devMessage: 'Store context required to resolve role scope',
  },
  ROLE_SCOPE_004: {
    code: 'ROLE_SCOPE_004',
    httpStatus: 404,
    devMessage: 'Role not found or not visible at this level',
  },
  ROLE_ASSIGN_001: {
    code: 'ROLE_ASSIGN_001',
    httpStatus: 403,
    devMessage: 'Role cannot be assigned to a user outside its scope',
  },
  ROLE_ASSIGN_002: {
    code: 'ROLE_ASSIGN_002',
    httpStatus: 403,
    devMessage: 'Immutable role cannot be assigned or removed through this API',
  },
  ROLE_ASSIGN_003: {
    code: 'ROLE_ASSIGN_003',
    httpStatus: 403,
    devMessage:
      'System role not assignable at this level (see ASSIGNABLE_SYSTEM_ROLES)',
  },
  ROLE_ASSIGN_004: {
    code: 'ROLE_ASSIGN_004',
    httpStatus: 404,
    devMessage: 'Role assignment not found',
  },
  ROLE_ASSIGN_005: {
    code: 'ROLE_ASSIGN_005',
    httpStatus: 409,
    devMessage: 'Role is already assigned to this user in this scope',
  },
  ROLE_ASSIGN_006: {
    code: 'ROLE_ASSIGN_006',
    httpStatus: 404,
    devMessage: 'Target user not found in this scope',
  },
  ROLE_ASSIGN_007: {
    code: 'ROLE_ASSIGN_007',
    httpStatus: 403,
    devMessage: 'Assignment store does not belong to the role organization',
  },

  // Uploads
  UPLOAD_FILE_001: {
    code: 'UPLOAD_FILE_001',
    httpStatus: 400,
    devMessage: 'Upload file is required',
  },
  UPLOAD_CONTEXT_001: {
    code: 'UPLOAD_CONTEXT_001',
    httpStatus: 400,
    devMessage: 'Organization context required for upload',
  },
  UPLOAD_STORE_CONTEXT_001: {
    code: 'UPLOAD_STORE_CONTEXT_001',
    httpStatus: 400,
    devMessage: 'Store context required for upload',
  },
  UPLOAD_ORG_001: {
    code: 'UPLOAD_ORG_001',
    httpStatus: 404,
    devMessage: 'Upload organization not found',
  },
  UPLOAD_STORE_001: {
    code: 'UPLOAD_STORE_001',
    httpStatus: 404,
    devMessage: 'Upload store not found',
  },
  UPLOAD_TYPE_001: {
    code: 'UPLOAD_TYPE_001',
    httpStatus: 400,
    devMessage: 'Unsupported upload entity type',
  },
  UPLOAD_FORBIDDEN_001: {
    code: 'UPLOAD_FORBIDDEN_001',
    httpStatus: 403,
    devMessage: 'Upload file access denied',
  },
  UPLOAD_FAILED_001: {
    code: 'UPLOAD_FAILED_001',
    httpStatus: 502,
    devMessage: 'File upload failed',
  },
  UPLOAD_IMAGE_UNREADABLE_001: {
    code: 'UPLOAD_IMAGE_UNREADABLE_001',
    httpStatus: 422,
    devMessage: 'Image is damaged or its format cannot be read',
  },
  UPLOAD_REMOTE_URL_001: {
    code: 'UPLOAD_REMOTE_URL_001',
    httpStatus: 400,
    devMessage: 'Remote image URL is invalid',
  },
  UPLOAD_REMOTE_FORBIDDEN_001: {
    code: 'UPLOAD_REMOTE_FORBIDDEN_001',
    httpStatus: 403,
    devMessage: 'Remote image URL is not allowed',
  },
  UPLOAD_REMOTE_TYPE_001: {
    code: 'UPLOAD_REMOTE_TYPE_001',
    httpStatus: 415,
    devMessage: 'Remote URL did not return a supported image',
  },
  UPLOAD_REMOTE_SIZE_001: {
    code: 'UPLOAD_REMOTE_SIZE_001',
    httpStatus: 413,
    devMessage: 'Remote image is too large',
  },
  UPLOAD_REMOTE_FETCH_001: {
    code: 'UPLOAD_REMOTE_FETCH_001',
    httpStatus: 502,
    devMessage: 'Remote image could not be downloaded',
  },
  VALIDATION_FILE_TYPE: {
    code: 'VALIDATION_FILE_TYPE',
    httpStatus: 400,
    devMessage:
      'Uploaded file type is not allowed (expected one of: image/jpeg, image/png, image/webp, application/pdf)',
  },

  // Print Formats Hub & Gateway (QUI-780)
  PRINT_FORMAT_NOT_FOUND_001: {
    code: 'PRINT_FORMAT_NOT_FOUND_001',
    httpStatus: 404,
    devMessage: 'Print format type not found in catalog',
  },
  PRINT_TEMPLATE_NOT_FOUND_001: {
    code: 'PRINT_TEMPLATE_NOT_FOUND_001',
    httpStatus: 404,
    devMessage: 'Print template not found or inaccessible for organization',
  },
  PRINT_TEMPLATE_SYSTEM_PROTECTED_001: {
    code: 'PRINT_TEMPLATE_SYSTEM_PROTECTED_001',
    httpStatus: 403,
    devMessage: 'System master print templates cannot be modified or deleted',
  },
  PRINT_TEMPLATE_ACCESS_DENIED_001: {
    code: 'PRINT_TEMPLATE_ACCESS_DENIED_001',
    httpStatus: 403,
    devMessage: 'Access denied to organization print template',
  },
  PRINT_CONFIG_VALIDATION_001: {
    code: 'PRINT_CONFIG_VALIDATION_001',
    httpStatus: 422,
    devMessage: 'Print format definition or overrides schema validation failed',
  },
  PRINT_AUTO_PRINT_REQUIRES_AUTO_EMIT_001: {
    code: 'PRINT_AUTO_PRINT_REQUIRES_AUTO_EMIT_001',
    httpStatus: 400,
    devMessage:
      'POS electronic invoice auto-print requires invoicing.pos.auto_emit to be enabled',
  },
  PRINT_TOKEN_SYNTAX_001: {
    code: 'PRINT_TOKEN_SYNTAX_001',
    httpStatus: 422,
    devMessage: 'Custom template syntax error or unclosed token tag',
  },
  PRINT_DOCUMENT_NOT_FOUND_001: {
    code: 'PRINT_DOCUMENT_NOT_FOUND_001',
    httpStatus: 404,
    devMessage: 'Source document to render was not found in domain',
  },
  // 501 y no 404 ni 500 a propósito: el formato SÍ está registrado y el
  // documento SÍ puede existir; lo que falta es el lector real de ese dominio.
  // Un 404 mentiría diciendo que el documento no existe y un 500 haría pensar en
  // una caída. Sustituye a devolver la muestra fabricada, que respondía 200 con
  // datos de un tercero.
  PRINT_DOCUMENT_READER_MISSING_001: {
    code: 'PRINT_DOCUMENT_READER_MISSING_001',
    httpStatus: 501,
    devMessage:
      'Print format is registered but has no real document reader yet; refusing to serve sample data on the real print path',
  },
  PRINT_DATA_PROVIDER_MISSING_001: {
    code: 'PRINT_DATA_PROVIDER_MISSING_001',
    httpStatus: 500,
    devMessage: 'No document data provider registered for the requested format type',
  },
  PRINT_FISCAL_STRUCTURE_VIOLATION_001: {
    code: 'PRINT_FISCAL_STRUCTURE_VIOLATION_001',
    httpStatus: 422,
    devMessage: 'Fiscal electronic invoice template violates DIAN mandatory graphic representation requirements',
  },
  PRINT_TICKET_DISCLAIMER_REQUIRED_001: {
    code: 'PRINT_TICKET_DISCLAIMER_REQUIRED_001',
    httpStatus: 422,
    devMessage: 'POS sale ticket must declare it is not an electronic invoice (footer disclaimer field or custom token)',
  },
  PRINT_GATEWAY_RENDER_FAILED_001: {
    code: 'PRINT_GATEWAY_RENDER_FAILED_001',
    httpStatus: 500,
    devMessage: 'Print gateway document render failed',
  },
  PRINT_PERM_MANAGE_REQUIRED_001: {
    code: 'PRINT_PERM_MANAGE_REQUIRED_001',
    httpStatus: 403,
    devMessage: 'Permission store:settings:manage or store:print_formats:manage required',
  },
  PRINT_LIBRARY_SHARE_FORBIDDEN_001: {
    code: 'PRINT_LIBRARY_SHARE_FORBIDDEN_001',
    httpStatus: 403,
    devMessage: 'Only organization administrators can share templates with other stores',
  },
  PRINT_CLONE_FAILED_001: {
    code: 'PRINT_CLONE_FAILED_001',
    httpStatus: 409,
    devMessage: 'Cannot clone template due to existing configuration conflict',
  },
  PRINT_PREVIEW_TIMEOUT_001: {
    code: 'PRINT_PREVIEW_TIMEOUT_001',
    httpStatus: 504,
    devMessage: 'Print preview compilation timed out',
  },
  // CP-DTLP-20260827 — IDOR fix (H-1 finding). The print gateway must not
  // accept a render request whose `x-store-id` header resolves to a store that
  // belongs to a DIFFERENT organization than the one on the JWT. Without this
  // gate a token from `tech-solutions` (org=2) with `x-store-id: 999` would
  // render the order hosted by `org=3`. 403 because identity/auth are fine —
  // the failure is scope/tenant isolation, the same family as `ROLE_SCOPE_001`.
  PRINT_RENDER_TENANT_MISMATCH_001: {
    code: 'PRINT_RENDER_TENANT_MISMATCH_001',
    httpStatus: 403,
    devMessage:
      'x-store-id does not belong to the JWT organization_id. Cross-tenant render blocked.',
  },
  // Vendix Print — impresión directa por área y caja.
  VENDIX_PRINT_CODE_INVALID_001: {
    code: 'VENDIX_PRINT_CODE_INVALID_001',
    httpStatus: 400,
    devMessage: 'El código no es válido o ya venció. Genera uno nuevo en Vendix.',
  },
  VENDIX_PRINT_AGENT_UNAUTHORIZED_001: {
    code: 'VENDIX_PRINT_AGENT_UNAUTHORIZED_001',
    httpStatus: 401,
    devMessage: 'Este equipo no está vinculado a Vendix. Vincúlalo de nuevo.',
  },
  VENDIX_PRINT_RATE_LIMITED_001: {
    code: 'VENDIX_PRINT_RATE_LIMITED_001',
    httpStatus: 429,
    devMessage: 'Demasiados intentos. Espera un minuto y vuelve a intentar.',
  },
  VENDIX_PRINT_AGENT_NOT_FOUND_001: {
    code: 'VENDIX_PRINT_AGENT_NOT_FOUND_001',
    httpStatus: 404,
    devMessage: 'No encontramos ese equipo.',
  },
  VENDIX_PRINT_PRINTER_NOT_FOUND_001: {
    code: 'VENDIX_PRINT_PRINTER_NOT_FOUND_001',
    httpStatus: 404,
    devMessage: 'No encontramos esa impresora.',
  },
  VENDIX_PRINT_PRINTER_UNUSABLE_001: {
    code: 'VENDIX_PRINT_PRINTER_UNUSABLE_001',
    httpStatus: 409,
    devMessage: 'Esa impresora está desactivada o su equipo ya no está vinculado.',
  },
  VENDIX_PRINT_ROUTE_INVALID_001: {
    code: 'VENDIX_PRINT_ROUTE_INVALID_001',
    httpStatus: 400,
    devMessage: 'La regla no es válida para ese documento.',
  },
  VENDIX_PRINT_ROUTE_NOT_FOUND_001: {
    code: 'VENDIX_PRINT_ROUTE_NOT_FOUND_001',
    httpStatus: 404,
    devMessage: 'No encontramos esa regla.',
  },
  VENDIX_PRINT_JOB_NOT_FOUND_001: {
    code: 'VENDIX_PRINT_JOB_NOT_FOUND_001',
    httpStatus: 404,
    devMessage: 'No encontramos esa impresión.',
  },
  VENDIX_PRINT_JOB_STATE_001: {
    code: 'VENDIX_PRINT_JOB_STATE_001',
    httpStatus: 409,
    devMessage: 'Esa impresión ya cambió de estado. Actualiza y vuelve a intentar.',
  },
  VENDIX_PRINT_SHEET_INVALID_001: {
    code: 'VENDIX_PRINT_SHEET_INVALID_001',
    httpStatus: 422,
    devMessage: 'Vendix Print no puede recibir esta hoja. Imprímela desde el navegador.',
  },
  // QUI-1455 — hojas carta y media carta.
  VENDIX_PRINT_PAPER_MISMATCH_001: {
    code: 'VENDIX_PRINT_PAPER_MISMATCH_001',
    httpStatus: 409,
    devMessage:
      'El papel no coincide: un documento de hoja va a una impresora de hojas, y uno de rollo, a una de rollo.',
  },
  VENDIX_PRINT_PAPER_IN_USE_001: {
    code: 'VENDIX_PRINT_PAPER_IN_USE_001',
    httpStatus: 409,
    devMessage:
      'Esta impresora ya tiene documentos de otro papel. Pásalos a otra en «Qué imprime aquí» y vuelve a intentar.',
  },
  // QUI-1494 — dos equipos eligen lo mismo.
  VENDIX_PRINT_CONFLICT_001: {
    code: 'VENDIX_PRINT_CONFLICT_001',
    httpStatus: 409,
    devMessage: 'Otro equipo ya imprime esto. Elige cuál manda o si sale en los dos.',
  },
  VENDIX_PRINT_SHEETS_UNSUPPORTED_001: {
    code: 'VENDIX_PRINT_SHEETS_UNSUPPORTED_001',
    httpStatus: 409,
    devMessage:
      'Para imprimir en hojas, la impresora debe estar instalada en Windows y su equipo tener Vendix Print 1.1 o más reciente.',
  },
  // QUI-1200 (S4) — print image library (store gallery used by print formats).
  PRINT_IMAGE_NOT_FOUND_001: {
    code: 'PRINT_IMAGE_NOT_FOUND_001',
    httpStatus: 404,
    devMessage: 'No encontramos esa imagen en la galería de la tienda.',
  },
  PRINT_IMAGE_INVALID_001: {
    code: 'PRINT_IMAGE_INVALID_001',
    httpStatus: 415,
    devMessage: 'Solo PNG, JPG o WebP de hasta 5 MB.',
  },
  PRINT_IMAGE_TOO_LARGE_001: {
    code: 'PRINT_IMAGE_TOO_LARGE_001',
    httpStatus: 413,
    devMessage: 'La imagen supera los 5 MB. Solo PNG, JPG o WebP de hasta 5 MB.',
  },
  PRINT_IMAGE_IN_USE_001: {
    code: 'PRINT_IMAGE_IN_USE_001',
    httpStatus: 409,
    devMessage: 'La imagen está en uso en formatos de impresión y no se puede eliminar. Revisa details.uses.',
  },

  // Payments
  PAY_INVALID_ORDER_001: {
    code: 'PAY_INVALID_ORDER_001',
    httpStatus: 400,
    devMessage: 'Invalid or non-existent order',
  },
  PAY_INVALID_AMOUNT_001: {
    code: 'PAY_INVALID_AMOUNT_001',
    httpStatus: 400,
    devMessage: 'Invalid payment amount',
  },
  PAY_METHOD_DISABLED_001: {
    code: 'PAY_METHOD_DISABLED_001',
    httpStatus: 400,
    devMessage: 'Payment method disabled',
  },
  // QUI-1405: gateways of Conectores › Pagos.
  PAY_GATEWAY_NOT_FOUND_001: {
    code: 'PAY_GATEWAY_NOT_FOUND_001',
    httpStatus: 404,
    devMessage: 'Esta pasarela de pago no está disponible.',
  },
  PAY_GATEWAY_NOT_CONNECTED_001: {
    code: 'PAY_GATEWAY_NOT_CONNECTED_001',
    httpStatus: 400,
    devMessage: 'Conecta la pasarela en Conectores antes de activarla.',
  },
  PAY_GATEWAY_KEYS_001: {
    code: 'PAY_GATEWAY_KEYS_001',
    httpStatus: 400,
    devMessage: 'Revisa las llaves de la pasarela.',
  },
  PAY_GATEWAY_UNREACHABLE_001: {
    code: 'PAY_GATEWAY_UNREACHABLE_001',
    httpStatus: 503,
    devMessage: 'No pudimos comunicarnos con la pasarela. Intenta de nuevo en unos minutos.',
  },
  PAY_GATEWAY_CHARGE_IN_PROGRESS_001: {
    code: 'PAY_GATEWAY_CHARGE_IN_PROGRESS_001',
    httpStatus: 409,
    devMessage: 'Ya hay un pago en línea en proceso. Espera a que se confirme antes de volver a pagar.',
  },
  // QUI-1406 — pagos con Addi.
  PAY_ADDI_UNAVAILABLE_001: {
    code: 'PAY_ADDI_UNAVAILABLE_001',
    httpStatus: 409,
    devMessage: 'Addi no está disponible en esta tienda. Elige otro medio de pago.',
  },
  PAY_ADDI_REFUSED_001: {
    code: 'PAY_ADDI_REFUSED_001',
    httpStatus: 409,
    devMessage: 'Addi no pudo recibir la solicitud. Elige otro medio de pago.',
  },
  PAY_ADDI_UNREACHABLE_001: {
    code: 'PAY_ADDI_UNREACHABLE_001',
    httpStatus: 503,
    devMessage: 'No pudimos comunicarnos con Addi. Intenta de nuevo en un momento: no se hará un segundo cobro.',
  },
  PAY_ADDI_STARTING_001: {
    code: 'PAY_ADDI_STARTING_001',
    httpStatus: 409,
    devMessage: 'Ya estamos abriendo tu solicitud en Addi. Espera un momento.',
  },
  PAY_ADDI_EXPIRED_001: {
    code: 'PAY_ADDI_EXPIRED_001',
    httpStatus: 409,
    devMessage: 'Esta solicitud de Addi venció. Vuelve al carrito para pagar de nuevo.',
  },
  PAY_ADDI_CLOSED_001: {
    code: 'PAY_ADDI_CLOSED_001',
    httpStatus: 409,
    devMessage: 'Este pago con Addi ya se cerró. Actualiza la página para ver cómo quedó.',
  },
  PAY_ADDI_ONLINE_ONLY_001: {
    code: 'PAY_ADDI_ONLINE_ONLY_001',
    httpStatus: 409,
    devMessage: 'Addi solo recibe pagos en la tienda en línea y en los enlaces de pago. Elige otro medio.',
  },
  PAY_ADDI_APPROVED_001: {
    code: 'PAY_ADDI_APPROVED_001',
    httpStatus: 409,
    devMessage: 'Addi acaba de aprobar tu compra anterior. Revisa tus pedidos antes de comprar de nuevo.',
  },
  PAY_ADDI_REVIEW_001: {
    code: 'PAY_ADDI_REVIEW_001',
    httpStatus: 409,
    devMessage: 'Addi aprobó un valor distinto al de la compra y la tienda lo está revisando. No pagues de nuevo.',
  },
  PAY_ADDI_RETURNING_001: {
    code: 'PAY_ADDI_RETURNING_001',
    httpStatus: 409,
    devMessage: 'Se le está pidiendo a Addi que cancele la compra de este pedido. Espera su respuesta e intenta de nuevo en unos minutos.',
  },
  PAY_ADDI_LATE_RESOLVED_001: {
    code: 'PAY_ADDI_LATE_RESOLVED_001',
    httpStatus: 409,
    devMessage: 'Esta compra de Addi ya se resolvió. Actualiza la página para ver cómo quedó.',
  },
  PAY_ADDI_LATE_CHARGE_001: {
    code: 'PAY_ADDI_LATE_CHARGE_001',
    httpStatus: 409,
    devMessage: 'Este pedido tiene otro cobro en curso. Confírmalo o anúlalo antes de registrar el pago de Addi.',
  },
  PAY_ADDI_WAITING_001: {
    code: 'PAY_ADDI_WAITING_001',
    httpStatus: 409,
    devMessage: 'Hay una solicitud con Addi en curso. Termínala o elige «Pagar de otra forma».',
  },
  PAY_PROCESSOR_001: {
    code: 'PAY_PROCESSOR_001',
    httpStatus: 502,
    devMessage: 'Payment processor error',
  },
  PAY_DUPLICATE_001: {
    code: 'PAY_DUPLICATE_001',
    httpStatus: 409,
    devMessage: 'Duplicate payment',
  },
  PAY_FIND_001: {
    code: 'PAY_FIND_001',
    httpStatus: 404,
    devMessage: 'Payment not found',
  },
  PAY_VALIDATE_001: {
    code: 'PAY_VALIDATE_001',
    httpStatus: 400,
    devMessage: 'Payment validation failed',
  },
  PAY_PERM_001: {
    code: 'PAY_PERM_001',
    httpStatus: 403,
    devMessage: 'Access denied to payment resource',
  },
  PAY_RECEIPT_NOT_FOUND_001: {
    code: 'PAY_RECEIPT_NOT_FOUND_001',
    httpStatus: 404,
    devMessage: 'Payment receipt not uploaded',
  },
  // Gastos: comprobante (QUI-1369)
  EXP_FIND_001: {
    code: 'EXP_FIND_001',
    httpStatus: 404,
    devMessage: 'Expense not found',
  },
  EXP_RECEIPT_NOT_FOUND_001: {
    code: 'EXP_RECEIPT_NOT_FOUND_001',
    httpStatus: 404,
    devMessage: 'The expense has no receipt or its file no longer exists',
  },
  EXP_RECEIPT_UNAVAILABLE_001: {
    code: 'EXP_RECEIPT_UNAVAILABLE_001',
    httpStatus: 503,
    devMessage: 'Receipt storage could not be reached',
  },
  EXP_RECEIPT_PREVIEW_001: {
    code: 'EXP_RECEIPT_PREVIEW_001',
    httpStatus: 422,
    devMessage: 'This receipt page cannot be shown; download the file',
  },
  PAYMENT_NOT_OWNED: {
    code: 'PAYMENT_NOT_OWNED',
    httpStatus: 403,
    devMessage: 'Payment does not belong to the requesting user',
  },

  PAY_METHOD_MISCONFIGURED: {
    code: 'PAY_METHOD_MISCONFIGURED',
    httpStatus: 400,
    devMessage:
      'Payment method has no system_payment_method.type; it cannot be classified for cash register movements',
  },

  // B09/BL-2: venta POS a crédito con cuota inicial y caja habilitada sin medio
  // de pago: sin él no se puede asentar el `sale` de la cuota en la caja.
  PAY_CREDIT_INITIAL_METHOD_REQUIRED_001: {
    code: 'PAY_CREDIT_INITIAL_METHOD_REQUIRED_001',
    httpStatus: 400,
    devMessage: 'Elige el medio de pago de la cuota inicial',
  },

  PAY_CREDIT_INITIAL_BANK_ACCOUNT_REQUIRED_001: {
    code: 'PAY_CREDIT_INITIAL_BANK_ACCOUNT_REQUIRED_001',
    httpStatus: 400,
    devMessage:
      'Elige la cuenta bancaria a la que el cliente transfirió el abono',
  },

  PAY_CREDIT_INITIAL_EXCEEDS_TOTAL_001: {
    code: 'PAY_CREDIT_INITIAL_EXCEEDS_TOTAL_001',
    httpStatus: 400,
    devMessage:
      'El abono inicial debe ser menor que el total de la venta a crédito',
  },

  PAY_REFUND_USE_ORDER_FLOW: {
    code: 'PAY_REFUND_USE_ORDER_FLOW',
    httpStatus: 409,
    devMessage:
      'Counter payments (cash, bank transfer, manual card) and wallet payments cannot be refunded directly; use POST /store/orders/:id/flow/refund so the cash register, ledger and refund cap are updated',
  },

  // Multi-tender cash payments (pago multimétodo de contado)
  PAY_MULTI_TENDER_SUM_MISMATCH: {
    code: 'PAY_MULTI_TENDER_SUM_MISMATCH',
    httpStatus: 400,
    devMessage: 'Multi-tender legs must add up to the payable amount',
  },
  PAY_MULTI_TENDER_METHOD_NOT_ALLOWED: {
    code: 'PAY_MULTI_TENDER_METHOD_NOT_ALLOWED',
    httpStatus: 400,
    devMessage:
      'Only direct payment methods are allowed in a multi-tender cash payment',
  },
  PAY_MULTI_TENDER_MULTIPLE_CASH: {
    code: 'PAY_MULTI_TENDER_MULTIPLE_CASH',
    httpStatus: 400,
    devMessage: 'Only one cash leg is allowed in a multi-tender cash payment',
  },
  PAY_MULTI_TENDER_CASH_INSUFFICIENT: {
    code: 'PAY_MULTI_TENDER_CASH_INSUFFICIENT',
    httpStatus: 400,
    devMessage: 'Cash received is less than the cash leg amount',
  },
  PAY_MULTI_TENDER_WALLET_INSUFFICIENT: {
    code: 'PAY_MULTI_TENDER_WALLET_INSUFFICIENT',
    httpStatus: 400,
    devMessage: 'Wallet balance does not cover the wallet legs in this atomic POS payment',
  },
  // QUI-1287 — abono a crédito (uno o varios métodos)
  PAY_CREDIT_EXCEEDS_BALANCE: {
    code: 'PAY_CREDIT_EXCEEDS_BALANCE',
    httpStatus: 400,
    devMessage:
      'Credit payment exceeds the pending balance, counting online payments awaiting confirmation',
  },
  PAY_CREDIT_IDEMPOTENCY_CONFLICT: {
    code: 'PAY_CREDIT_IDEMPOTENCY_CONFLICT',
    httpStatus: 409,
    devMessage: 'The idempotency key was already used for a different credit payment',
  },
  // QUI-1360 — sobrante «Por conciliar» de un pago en línea a crédito.
  PAY_SURPLUS_NOT_FOUND_001: {
    code: 'PAY_SURPLUS_NOT_FOUND_001',
    httpStatus: 409,
    devMessage: 'Este pago no tiene dinero por conciliar. Actualiza la orden.',
  },
  PAY_SURPLUS_CHANGED_001: {
    code: 'PAY_SURPLUS_CHANGED_001',
    httpStatus: 409,
    devMessage: 'El dinero por conciliar o la deuda cambiaron. Actualiza la orden y vuelve a intentarlo.',
  },
  PAY_SURPLUS_RESOLVED_001: {
    code: 'PAY_SURPLUS_RESOLVED_001',
    httpStatus: 409,
    devMessage:
      'El sobrante de este pago ya se devolvió o se aplicó a una venta: la pasarela no puede devolver el pago completo.',
  },
  PAY_SURPLUS_BLOCKED_001: {
    code: 'PAY_SURPLUS_BLOCKED_001',
    httpStatus: 409,
    devMessage: 'Este pago tiene una devolución en curso o ya devuelta por la pasarela. Revísala antes de usar el sobrante.',
  },
  PAY_SURPLUS_TARGET_001: {
    code: 'PAY_SURPLUS_TARGET_001',
    httpStatus: 409,
    devMessage: 'El sobrante solo se puede aplicar a una venta a crédito del mismo cliente que todavía deba.',
  },
  PAY_CREDIT_DISCARD_UNVERIFIED: {
    code: 'PAY_CREDIT_DISCARD_UNVERIFIED',
    httpStatus: 409,
    devMessage:
      'Wompi could not be asked about this online payment, so it was not discarded',
  },
  // Fase 2 paso 5 (pos-draft-without-cash-session-plan) — carril "registrar
  // pago": el parcial (`dto.amount` < saldo) sólo se admite sobre una orden en
  // `pending_payment`. Sobre cualquier otro estado el operador debe cobrar el
  // saldo completo; se rechaza en voz alta en vez de ignorar el monto y
  // cobrar de más. 400 como el resto de la familia PAY_ (regla del carril,
  // mismo criterio que PAY_MULTI_TENDER_METHOD_NOT_ALLOWED), sin envolver.
  PAY_AWAIT_ONE_TRANSFER_001: {
    code: 'PAY_AWAIT_ONE_TRANSFER_001',
    httpStatus: 409,
    devMessage:
      'Tu tienda espera a que la transferencia llegue al banco: solo puede haber una por verificar en la venta. Verifícala en Pagos o cobra el resto con otro medio.',
  },
  POS_TABLE_AWAITING_TRANSFER_001: {
    code: 'POS_TABLE_AWAITING_TRANSFER_001',
    httpStatus: 409,
    devMessage:
      'Esta cuenta ya espera una transferencia por verificar. Verifícala o recházala en Pagos antes de cobrarla otra vez.',
  },
  PAY_PARTIAL_NOT_ALLOWED_001: {
    code: 'PAY_PARTIAL_NOT_ALLOWED_001',
    httpStatus: 400,
    devMessage:
      'Partial registration is only allowed on orders in pending_payment; charge the full outstanding balance instead',
  },

  // Payment Sources (Card-On-File / Wompi recurrent)
  PAYMENT_SOURCE_NOT_FOUND: {
    code: 'PAYMENT_SOURCE_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Payment source not found in gateway',
  },
  PAYMENT_SOURCE_REVOKED: {
    code: 'PAYMENT_SOURCE_REVOKED',
    httpStatus: 422,
    devMessage: 'Payment source revoked by issuer',
  },
  PAYMENT_SOURCE_NOT_AVAILABLE: {
    code: 'PAYMENT_SOURCE_NOT_AVAILABLE',
    httpStatus: 422,
    devMessage: 'Payment source not available for charges',
  },
  PAYMENT_SOURCE_INVALID_ACCEPTANCE_TOKEN: {
    code: 'PAYMENT_SOURCE_INVALID_ACCEPTANCE_TOKEN',
    httpStatus: 400,
    devMessage: 'Acceptance token rejected by gateway',
  },
  PAYMENT_METHOD_NOT_MIGRATED: {
    code: 'PAYMENT_METHOD_NOT_MIGRATED',
    httpStatus: 412,
    devMessage: 'Payment method requires re-tokenization',
  },

  // Authentication
  AUTH_FIND_001: {
    code: 'AUTH_FIND_001',
    httpStatus: 404,
    devMessage: 'User not found',
  },
  AUTH_CREATE_001: {
    code: 'AUTH_CREATE_001',
    httpStatus: 400,
    devMessage: 'Error creating user',
  },
  AUTH_VALIDATE_001: {
    code: 'AUTH_VALIDATE_001',
    httpStatus: 400,
    devMessage: 'Authentication validation failed',
  },
  AUTH_ACCOUNT_LOCKED_001: {
    code: 'AUTH_ACCOUNT_LOCKED_001',
    httpStatus: 423,
    devMessage:
      'Account temporarily locked due to repeated failed login attempts',
  },
  AUTH_DUP_001: {
    code: 'AUTH_DUP_001',
    httpStatus: 409,
    devMessage: 'User already exists',
  },
  AUTH_CUSTOMER_CLAIMABLE_001: {
    code: 'AUTH_CUSTOMER_CLAIMABLE_001',
    httpStatus: 409,
    devMessage:
      'Ya existe una cuenta de cliente con este correo — puedes recuperarla restableciendo tu contraseña.',
  },
  AUTH_CUSTOMER_ARCHIVED_001: {
    code: 'AUTH_CUSTOMER_ARCHIVED_001',
    httpStatus: 403,
    devMessage:
      'La cuenta del cliente está archivada. Solo el comerciante puede reactivarla desde el backoffice.',
  },
  AUTH_PERM_001: {
    code: 'AUTH_PERM_001',
    httpStatus: 403,
    devMessage: 'Access denied',
  },
  AUTH_PANEL_HIDDEN_001: {
    code: 'AUTH_PANEL_HIDDEN_001',
    httpStatus: 400,
    devMessage: 'Deja al menos un módulo visible en tu panel.',
  },
  AUTH_PERM_ADJUSTMENTS_001: {
    code: 'AUTH_PERM_ADJUSTMENTS_001',
    httpStatus: 403,
    devMessage: 'Solo el dueño o el contador pueden aprobar ajustes.',
  },
  AUTH_PERM_PAYMENT_METHODS_001: {
    code: 'AUTH_PERM_PAYMENT_METHODS_001',
    httpStatus: 403,
    devMessage:
      'No tienes permiso para configurar Métodos de pago. Pídeselo al dueño de la tienda.',
  },
  AUTH_STORE_INACTIVE_001: {
    code: 'AUTH_STORE_INACTIVE_001',
    httpStatus: 403,
    devMessage:
      'The store is inactive: it cannot be opened nor receive users or customers',
  },
  // QUI-1093: concurrent store-administration sessions capped by the plan.
  AUTH_SESSION_LIMIT_001: {
    code: 'AUTH_SESSION_LIMIT_001',
    httpStatus: 403,
    devMessage:
      'The store reached the concurrent session limit of its plan',
  },
  AUTH_SESSION_LIMIT_OWNER_001: {
    code: 'AUTH_SESSION_LIMIT_OWNER_001',
    httpStatus: 409,
    devMessage:
      'The store reached the concurrent session limit of its plan: the owner must close a session to enter',
  },
  AUTH_SESSION_CLOSED_001: {
    code: 'AUTH_SESSION_CLOSED_001',
    httpStatus: 401,
    devMessage: 'The session was closed by the store owner',
  },
  // QUI-1228: store sessions closed from Configuración → Seguridad.
  AUTH_SESSION_CLOSED_002: {
    code: 'AUTH_SESSION_CLOSED_002',
    httpStatus: 401,
    devMessage: 'The session was closed from the store security settings',
  },
  STORE_SECURITY_SESSION_NOT_FOUND_001: {
    code: 'STORE_SECURITY_SESSION_NOT_FOUND_001',
    httpStatus: 404,
    devMessage: 'The session does not exist in this store or is already closed',
  },
  STORE_SECURITY_CURRENT_SESSION_001: {
    code: 'STORE_SECURITY_CURRENT_SESSION_001',
    httpStatus: 409,
    devMessage: 'The current session cannot be closed from security settings',
  },
  STORE_SECURITY_RANK_001: {
    code: 'STORE_SECURITY_RANK_001',
    httpStatus: 403,
    devMessage: 'The actor cannot close sessions of a higher-ranked person',
  },
  // QUI-1375 — Asistencia del personal
  ATTENDANCE_DISABLED_001: {
    code: 'ATTENDANCE_DISABLED_001',
    httpStatus: 409,
    devMessage: 'Attendance is turned off in this store',
  },
  ATTENDANCE_NOT_REQUIRED_001: {
    code: 'ATTENDANCE_NOT_REQUIRED_001',
    httpStatus: 403,
    devMessage: 'This person does not have to mark attendance in this store',
  },
  ATTENDANCE_CLOSED_001: {
    code: 'ATTENDANCE_CLOSED_001',
    httpStatus: 409,
    devMessage: 'Check-in is not open right now',
  },
  ATTENDANCE_CONSENT_001: {
    code: 'ATTENDANCE_CONSENT_001',
    httpStatus: 409,
    devMessage: 'The current location notice has not been accepted',
  },
  ATTENDANCE_LOCATION_REQUIRED_001: {
    code: 'ATTENDANCE_LOCATION_REQUIRED_001',
    httpStatus: 400,
    devMessage: 'A device location is required to mark',
  },
  ATTENDANCE_LOW_ACCURACY_001: {
    code: 'ATTENDANCE_LOW_ACCURACY_001',
    httpStatus: 422,
    devMessage: 'The location is stale or not accurate enough to decide',
  },
  ATTENDANCE_OUT_OF_RANGE_001: {
    code: 'ATTENDANCE_OUT_OF_RANGE_001',
    httpStatus: 422,
    devMessage: 'The location is outside the store range',
  },
  ATTENDANCE_NOT_OPEN_001: {
    code: 'ATTENDANCE_NOT_OPEN_001',
    httpStatus: 409,
    devMessage: 'There is no open attendance to check out',
  },
  ATTENDANCE_SETTINGS_001: {
    code: 'ATTENDANCE_SETTINGS_001',
    httpStatus: 400,
    devMessage: 'The attendance settings are not valid',
  },
  ATTENDANCE_CORRECTION_001: {
    code: 'ATTENDANCE_CORRECTION_001',
    httpStatus: 400,
    devMessage: 'The attendance correction is not valid',
  },
  ATTENDANCE_NOT_FOUND_001: {
    code: 'ATTENDANCE_NOT_FOUND_001',
    httpStatus: 404,
    devMessage: 'The attendance resource does not exist in this store',
  },
  AUTH_TOKEN_001: {
    code: 'AUTH_TOKEN_001',
    httpStatus: 401,
    devMessage: 'Invalid or expired token',
  },
  // QUI-1044: password-reset link that does not exist, was already used or
  // expired. 400 (not 401) so the frontend auth interceptor does not treat it
  // as an expired session and sign out whoever opened the link.
  AUTH_RESET_TOKEN_001: {
    code: 'AUTH_RESET_TOKEN_001',
    httpStatus: 400,
    devMessage: 'El enlace no es válido o caducó. Pide uno nuevo.',
  },
  AUTH_STREAM_TICKET_UNAVAILABLE: {
    code: 'AUTH_STREAM_TICKET_UNAVAILABLE',
    httpStatus: 503,
    devMessage: 'Stream ticket service temporarily unavailable',
  },
  AUTH_CREDENTIALS_001: {
    code: 'AUTH_CREDENTIALS_001',
    httpStatus: 401,
    devMessage: 'Invalid credentials',
  },
  AUTH_PASSWORD_001: {
    code: 'AUTH_PASSWORD_001',
    httpStatus: 400,
    devMessage: 'Invalid password',
  },
  AUTH_ROLE_001: {
    code: 'AUTH_ROLE_001',
    httpStatus: 404,
    devMessage: 'Role not found',
  },
  AUTH_STORE_001: {
    code: 'AUTH_STORE_001',
    httpStatus: 404,
    devMessage: 'Store not found',
  },
  AUTH_VERIFY_001: {
    code: 'AUTH_VERIFY_001',
    httpStatus: 400,
    devMessage: 'Email verification failed',
  },
  AUTH_CONTEXT_001: {
    code: 'AUTH_CONTEXT_001',
    httpStatus: 400,
    devMessage: 'Context required',
  },

  // Ecommerce
  ECOM_CART_001: {
    code: 'ECOM_CART_001',
    httpStatus: 400,
    devMessage: 'Cart is empty',
  },
  ECOM_CART_002: {
    code: 'ECOM_CART_002',
    httpStatus: 400,
    devMessage: 'Invalid cart item',
  },
  ECOM_CART_003: {
    code: 'ECOM_CART_003',
    httpStatus: 400,
    devMessage: 'Insufficient stock',
  },
  ECOM_CART_004: {
    code: 'ECOM_CART_004',
    httpStatus: 404,
    devMessage: 'Cart not found',
  },
  ECOM_CART_005: {
    code: 'ECOM_CART_005',
    httpStatus: 400,
    devMessage: 'Cart item update requires quantity or notes',
  },
  ECOM_CART_NOTES_001: {
    code: 'ECOM_CART_NOTES_001',
    httpStatus: 400,
    devMessage: 'Item notes cannot contain reserved markers',
  },
  ECOM_PRODUCT_001: {
    code: 'ECOM_PRODUCT_001',
    httpStatus: 404,
    devMessage: 'Product not found',
  },
  ECOM_PRODUCT_002: {
    code: 'ECOM_PRODUCT_002',
    httpStatus: 400,
    devMessage: 'Product not available',
  },
  ECOM_CHECKOUT_001: {
    code: 'ECOM_CHECKOUT_001',
    httpStatus: 400,
    devMessage: 'Checkout validation failed',
  },
  ECOM_CHECKOUT_002: {
    code: 'ECOM_CHECKOUT_002',
    httpStatus: 400,
    devMessage: 'Invalid payment method',
  },
  ECOM_CHECKOUT_003: {
    code: 'ECOM_CHECKOUT_003',
    httpStatus: 400,
    devMessage: 'Invalid shipping method',
  },
  ECOM_CHECKOUT_004: {
    code: 'ECOM_CHECKOUT_004',
    httpStatus: 403,
    devMessage: 'Store is unavailable for checkout',
  },
  // QUI-467: la billetera es saldo prepago por cliente, así que exige
  // identidad autenticada. Se mantiene en 400 (era un BadRequestException) para
  // no disparar el interceptor de refresh/logout que sí reacciona al 401.
  ECOM_CHECKOUT_005: {
    code: 'ECOM_CHECKOUT_005',
    httpStatus: 400,
    devMessage: 'Wallet payment requires an authenticated customer',
  },
  // A.4 CP-facturacion-fixes: second submit while the first is still processing.
  // 409 (not 200-with-old-data): the client must retry, not assume success.
  ECOM_CHECKOUT_006: {
    code: 'ECOM_CHECKOUT_006',
    httpStatus: 409,
    devMessage: 'Checkout already in progress for this Idempotency-Key, retry shortly',
  },
  // S1: a scheduled booking of the checkout lost its slot/seat (last seat taken
  // by another customer). The checkout is aborted before any order exists.
  CHECKOUT_BOOKING_TAKEN_001: {
    code: 'CHECKOUT_BOOKING_TAKEN_001',
    httpStatus: 409,
    devMessage:
      'Ese horario/cupo se acaba de ocupar. Elige otro horario o fecha para continuar.',
  },
  // Checkout WhatsApp con envío por asignar (pending_shipping_assignment):
  // exige channel='whatsapp', sin shipping_method_id/shipping_rate_id, y la
  // tienda con ecommerce.checkout.whatsapp_checkout=true + whatsapp_number
  // configurado. Cualquier violación cae en este único código 400.
  ECOM_CHECKOUT_PENDING_SHIPPING_001: {
    code: 'ECOM_CHECKOUT_PENDING_SHIPPING_001',
    httpStatus: 400,
    devMessage:
      'pending_shipping_assignment requires channel=whatsapp, no shipping_method_id/shipping_rate_id, and store WhatsApp checkout enabled with a configured number',
  },
  ECOM_ACCOUNT_001: {
    code: 'ECOM_ACCOUNT_001',
    httpStatus: 404,
    devMessage: 'Account not found',
  },
  ECOM_ACCOUNT_002: {
    code: 'ECOM_ACCOUNT_002',
    httpStatus: 400,
    devMessage: 'Invalid password',
  },
  ECOM_WISHLIST_001: {
    code: 'ECOM_WISHLIST_001',
    httpStatus: 404,
    devMessage: 'Wishlist not found',
  },
  ECOM_WISHLIST_002: {
    code: 'ECOM_WISHLIST_002',
    httpStatus: 404,
    devMessage: 'Item not in wishlist',
  },
  // El comprador mandó una presentación de venta (price_tier_id) pero la tienda
  // no publicó el selector. 422 y no 403: no es un problema de identidad del
  // comprador — ningún comprador puede elegir presentación mientras el comercio
  // tenga la capacidad apagada.
  ECOM_SALE_UNIT_001: {
    code: 'ECOM_SALE_UNIT_001',
    httpStatus: 422,
    devMessage:
      'Esta tienda no permite elegir la presentación de venta del producto',
  },

  // Support
  SUP_TICKET_001: {
    code: 'SUP_TICKET_001',
    httpStatus: 404,
    devMessage:
      'No encontramos esta solicitud. Es posible que haya sido eliminada o que el enlace sea incorrecto.',
  },
  SUP_COMMENT_001: {
    code: 'SUP_COMMENT_001',
    httpStatus: 404,
    devMessage:
      'No encontramos este comentario. Es posible que haya sido eliminado.',
  },
  SUP_COMMENT_002: {
    code: 'SUP_COMMENT_002',
    httpStatus: 403,
    devMessage:
      'Solo el autor del comentario puede editarlo. Si necesitas corregir algo, responde con un nuevo comentario.',
  },
  SUP_COMMENT_003: {
    code: 'SUP_COMMENT_003',
    httpStatus: 403,
    devMessage:
      'Este comentario ya fue enviado al solicitante, así que no se puede editar para mantener la coherencia con el correo original. Responde con un nuevo comentario si necesitas agregar algo.',
  },
  SUP_ORG_001: {
    code: 'SUP_ORG_001',
    httpStatus: 404,
    devMessage: 'Organization not found',
  },
  SUP_USER_001: {
    code: 'SUP_USER_001',
    httpStatus: 404,
    devMessage: 'User not found',
  },
  // SUP_PQR_001/002 llegan a visitantes anónimos: el texto no nombra la causa
  // interna; esa queda en el log de PqrService (QUI-1202).
  SUP_PQR_001: {
    code: 'SUP_PQR_001',
    httpStatus: 500,
    devMessage:
      'No pudimos procesar tu solicitud en este momento. Intenta de nuevo en unos minutos.',
  },
  SUP_PQR_002: {
    code: 'SUP_PQR_002',
    httpStatus: 500,
    devMessage:
      'No pudimos procesar tu solicitud en este momento. Intenta de nuevo en unos minutos.',
  },
  SUP_PQR_003: {
    code: 'SUP_PQR_003',
    httpStatus: 404,
    devMessage:
      'No encontramos esta solicitud. Es posible que haya sido eliminada o que el enlace sea incorrecto.',
  },
  SUP_PQR_004: {
    code: 'SUP_PQR_004',
    httpStatus: 403,
    devMessage:
      'No tienes permisos para acceder a esta solicitud. Verifica que pertenezca a tu tienda u organización.',
  },
  SUP_PQR_005: {
    code: 'SUP_PQR_005',
    httpStatus: 429,
    devMessage:
      'Has enviado demasiadas solicitudes en poco tiempo. Espera unos minutos antes de intentar de nuevo.',
  },
  SUP_PQR_006: {
    code: 'SUP_PQR_006',
    httpStatus: 400,
    devMessage:
      'No se puede cambiar al estado solicitado desde el estado actual de la solicitud.',
  },
  SUP_PQR_007: {
    code: 'SUP_PQR_007',
    httpStatus: 422,
    devMessage:
      'No pudimos identificar el correo del solicitante en la solicitud. Pídele que registre la solicitud de nuevo con sus datos completos.',
  },

  // Organization
  ORG_FIND_001: {
    code: 'ORG_FIND_001',
    httpStatus: 404,
    devMessage: 'Organization not found',
  },
  ORG_CREATE_001: {
    code: 'ORG_CREATE_001',
    httpStatus: 400,
    devMessage: 'Error creating organization',
  },
  ORG_VALIDATE_001: {
    code: 'ORG_VALIDATE_001',
    httpStatus: 400,
    devMessage: 'Organization validation failed',
  },
  ORG_PERM_001: {
    code: 'ORG_PERM_001',
    httpStatus: 403,
    devMessage: 'Access denied to organization',
  },
  ORG_CONTEXT_001: {
    code: 'ORG_CONTEXT_001',
    httpStatus: 400,
    devMessage: 'Organization context required',
  },
  ORG_CONTEXT_002: {
    code: 'ORG_CONTEXT_002',
    httpStatus: 500,
    devMessage:
      'Failed to resolve inventory_mode from organization_settings. Check DB connectivity and that the organization row exists.',
  },
  ORG_USER_001: {
    code: 'ORG_USER_001',
    httpStatus: 404,
    devMessage: 'Organization user not found',
  },
  ORG_USER_002: {
    code: 'ORG_USER_002',
    httpStatus: 409,
    devMessage: 'User with this email already exists',
  },
  ORG_USER_003: {
    code: 'ORG_USER_003',
    httpStatus: 400,
    devMessage: 'Invalid user state for this operation',
  },
  // Seguridad multi-tienda: la tienda principal o las tiendas de un usuario
  // solo pueden ser tiendas de la organización del usuario.
  ORG_USER_STORE_001: {
    code: 'ORG_USER_STORE_001',
    httpStatus: 404,
    devMessage:
      'La tienda elegida no pertenece a esta organización. Elige una de tus tiendas.',
  },
  // Seguridad multi-tienda: un admin de organización solo crea usuarios en
  // SU organización; un `organization_id` ajeno en el body se trata como
  // inexistente (404) para no revelar otras organizaciones.
  ORG_USER_ORG_001: {
    code: 'ORG_USER_ORG_001',
    httpStatus: 404,
    devMessage:
      'La organización indicada no es la tuya. Los usuarios solo se crean en tu organización.',
  },
  // La organización plataforma (`is_platform`) no pasa por el onboarding: el
  // wizard reescribe su alcance y con él la entidad fiscal que emite las
  // facturas de suscripción (incidente del 18-nov-2026).
  ONBOARDING_PLATFORM_ORG_FORBIDDEN: {
    code: 'ONBOARDING_PLATFORM_ORG_FORBIDDEN',
    httpStatus: 403,
    devMessage:
      'La organización plataforma de Vendix no pasa por el onboarding: su configuración (alcance fiscal, operación y tipo de cuenta) solo se cambia desde Súper Admin.',
  },
  // La organización plataforma tampoco cambia su alcance desde los ajustes de
  // la organización (fiscal-scope/apply, operating-scope/apply, PATCH
  // operating-scope, upgrade de tipo de cuenta, tool del agente).
  ORG_PLATFORM_SCOPE_FORBIDDEN: {
    code: 'ORG_PLATFORM_SCOPE_FORBIDDEN',
    httpStatus: 403,
    devMessage:
      'El alcance de la organización plataforma de Vendix (alcance fiscal, operación y tipo de cuenta) no se puede cambiar desde los ajustes de la organización: emite las facturas de suscripción y debe quedar en ORGANIZATION / ORGANIZATION / MULTI_STORE_ORG.',
  },
  // Onboarding del aliado (plan Vendix Factura API): solo el dueño de una
  // organización recién registrada, aún en onboarding y sin tiendas.
  API_PARTNER_ONBOARDING_NOT_OWNER: {
    code: 'API_PARTNER_ONBOARDING_NOT_OWNER',
    httpStatus: 403,
    devMessage:
      'Solo el dueño que creó la organización puede configurarla como aliado',
  },
  API_PARTNER_ONBOARDING_ORG_COMPLETED: {
    code: 'API_PARTNER_ONBOARDING_ORG_COMPLETED',
    httpStatus: 409,
    devMessage:
      'La organización ya terminó su configuración inicial y no puede convertirse en aliado',
  },
  API_PARTNER_ONBOARDING_ORG_HAS_STORES: {
    code: 'API_PARTNER_ONBOARDING_ORG_HAS_STORES',
    httpStatus: 409,
    devMessage:
      'La organización ya tiene tiendas y no puede convertirse en aliado',
  },
  API_PARTNER_ONBOARDING_INVALID_TAX_ID: {
    code: 'API_PARTNER_ONBOARDING_INVALID_TAX_ID',
    httpStatus: 400,
    devMessage:
      'El NIT no es válido. Escríbelo solo con números (por ejemplo 900123456 o 900123456-8)',
  },
  // `users.username` is globally @unique. Surfaced explicitly (pre-check and
  // P2002 safety net) so panels never leak a Prisma P2002 as a 500.
  // QUI-1257: único por tienda, entre clientes y usuarios.
  CUST_WHATSAPP_USER_001: {
    code: 'CUST_WHATSAPP_USER_001',
    httpStatus: 409,
    devMessage:
      'Ese usuario de WhatsApp ya lo tiene otro cliente o usuario de esta tienda.',
  },
  USER_USERNAME_TAKEN: {
    code: 'USER_USERNAME_TAKEN',
    httpStatus: 409,
    devMessage: 'Ese nombre de usuario ya está en uso',
  },
  ORG_STORE_001: {
    code: 'ORG_STORE_001',
    httpStatus: 404,
    devMessage: 'Store not found',
  },
  // `stores` es único por (organization_id, slug). Se valida antes de guardar
  // (pre-check y red de seguridad P2002) para no filtrar un P2002 como 500.
  STORE_SLUG_TAKEN: {
    code: 'STORE_SLUG_TAKEN',
    httpStatus: 409,
    devMessage: 'Ese slug ya está en uso en otra tienda de la organización.',
  },
  STORE_SLUG_INVALID: {
    code: 'STORE_SLUG_INVALID',
    httpStatus: 400,
    devMessage:
      'El slug solo admite minúsculas, números y guiones, sin guion al inicio ni al final (ej. tienda-central).',
  },
  ORG_ROLE_001: {
    code: 'ORG_ROLE_001',
    httpStatus: 404,
    devMessage: 'Role not found',
  },
  ORG_DOMAIN_001: {
    code: 'ORG_DOMAIN_001',
    httpStatus: 404,
    devMessage: 'Domain not found',
  },
  ORG_DOMAIN_002: {
    code: 'ORG_DOMAIN_002',
    httpStatus: 400,
    devMessage: 'Invalid domain',
  },
  ORG_DOMAIN_003: {
    code: 'ORG_DOMAIN_003',
    httpStatus: 422,
    devMessage: 'Hostname is blocked by policy',
  },
  ORG_DOMAIN_004: {
    code: 'ORG_DOMAIN_004',
    httpStatus: 403,
    devMessage: 'Pending domain registration limit exceeded',
  },
  // `organizations.tax_id` is @unique: two tenants cannot claim the same NIT.
  // Surfaced explicitly so the fiscal identity form says "ese NIT ya está
  // registrado" instead of leaking a Prisma P2002 as a 500.
  ORG_TAX_ID_CONFLICT_001: {
    code: 'ORG_TAX_ID_CONFLICT_001',
    httpStatus: 409,
    devMessage: 'Another organization is already registered with this NIT',
  },
  // Comercios del aliado API (ODD vendix-factura-api, S4, I1, I2).
  API_PARTNER_REQUIRED: {
    code: 'API_PARTNER_REQUIRED',
    httpStatus: 403,
    devMessage: 'Esta sección es solo para cuentas de aliado.',
  },
  API_PARTNER_MERCHANT_OTHER_PARTNER: {
    code: 'API_PARTNER_MERCHANT_OTHER_PARTNER',
    httpStatus: 409,
    devMessage:
      'Este comercio ya está con otro aliado. El cambio lo hace soporte de Vendix.',
  },
  API_PARTNER_MERCHANT_DUPLICATE: {
    code: 'API_PARTNER_MERCHANT_DUPLICATE',
    httpStatus: 409,
    devMessage: 'Ya tienes un comercio con este NIT.',
  },
  // Configurar DIAN del aliado (C2b): el rail solo administra tiendas que
  // facturan con su propio NIT (`organizations.fiscal_scope = STORE`).
  API_PARTNER_FISCAL_SCOPE_STORE_REQUIRED: {
    code: 'API_PARTNER_FISCAL_SCOPE_STORE_REQUIRED',
    httpStatus: 409,
    devMessage:
      'Tu organización factura con un NIT único: la configuración DIAN por comercio solo aplica a la operación fiscal por tienda.',
  },

  // Store
  STORE_FIND_001: {
    code: 'STORE_FIND_001',
    httpStatus: 404,
    devMessage: 'Store not found',
  },
  STORE_CREATE_001: {
    code: 'STORE_CREATE_001',
    httpStatus: 400,
    devMessage: 'Error creating store',
  },
  STORE_VALIDATE_001: {
    code: 'STORE_VALIDATE_001',
    httpStatus: 400,
    devMessage: 'Store validation failed',
  },
  STORE_PERM_001: {
    code: 'STORE_PERM_001',
    httpStatus: 403,
    devMessage: 'Access denied to store',
  },
  STORE_CONTEXT_001: {
    code: 'STORE_CONTEXT_001',
    httpStatus: 400,
    devMessage: 'Store context required',
  },
  ADDR_PRIMARY_REQUIRES_CUSTOMER_001: {
    code: 'ADDR_PRIMARY_REQUIRES_CUSTOMER_001',
    httpStatus: 400,
    devMessage: 'A primary address requires a customer',
  },
  ADDR_CUSTOMER_NOT_IN_STORE_001: {
    code: 'ADDR_CUSTOMER_NOT_IN_STORE_001',
    httpStatus: 400,
    devMessage: 'Customer does not belong to this store',
  },
  ADDR_STORE_MANAGED_001: {
    code: 'ADDR_STORE_MANAGED_001',
    httpStatus: 403,
    devMessage: 'Changing an address of the store itself requires store:settings:update',
  },

  // Marketing
  MKT_AD_STORAGE_001: {
    code: 'MKT_AD_STORAGE_001',
    httpStatus: 503,
    devMessage: 'Marketing ad creatives storage is not available',
  },
  MKT_AD_RATE_LIMIT_001: {
    code: 'MKT_AD_RATE_LIMIT_001',
    httpStatus: 429,
    devMessage: 'Daily marketing ad generation limit reached',
  },
  MKT_AD_RATE_LIMIT_002: {
    code: 'MKT_AD_RATE_LIMIT_002',
    httpStatus: 503,
    devMessage: 'Marketing ad generation rate limit is not available',
  },

  // Products
  PROD_FIND_001: {
    code: 'PROD_FIND_001',
    httpStatus: 404,
    devMessage: 'Producto no encontrado',
  },
  // QUI-1097 — «Archivado» = eliminado (soft delete): no hay camino para
  // desarchivar ni para archivar fuera del flujo de eliminar.
  PROD_ARCHIVED_001: {
    code: 'PROD_ARCHIVED_001',
    httpStatus: 404,
    devMessage:
      'Este producto fue eliminado: no se puede abrir, editar ni cambiar de estado.',
  },
  PROD_ARCHIVE_VIA_DELETE_001: {
    code: 'PROD_ARCHIVE_VIA_DELETE_001',
    httpStatus: 400,
    devMessage:
      'Un producto solo se elimina (archiva) con la opción Eliminar: así se da de baja su inventario y queda registrado.',
  },
  PROD_TAX_APPROVE_001: {
    code: 'PROD_TAX_APPROVE_001',
    httpStatus: 403,
    devMessage:
      'Solo el dueño o el contador pueden aprobar cambios de impuestos de varios productos.',
  },
  PROD_BULK_INITIAL_LOAD_ACK_001: {
    code: 'PROD_BULK_INITIAL_LOAD_ACK_001',
    httpStatus: 400,
    devMessage:
      'Esta carga contiene inventario inicial: debes confirmar que eres consciente de que es una carga inicial.',
  },
  BULK_IMPORT_SHEET_NOT_FOUND_001: {
    code: 'BULK_IMPORT_SHEET_NOT_FOUND_001',
    httpStatus: 400,
    devMessage: 'La hoja indicada no existe en el archivo de carga masiva.',
  },
  PROD_CREATE_001: {
    code: 'PROD_CREATE_001',
    httpStatus: 400,
    devMessage: 'Error al crear el producto',
  },
  PROD_VALIDATE_001: {
    code: 'PROD_VALIDATE_001',
    httpStatus: 400,
    devMessage: 'La validación del producto falló',
  },
  PROD_PERM_001: {
    code: 'PROD_PERM_001',
    httpStatus: 403,
    devMessage: 'Acceso denegado al producto',
  },
  PROD_DUP_001: {
    code: 'PROD_DUP_001',
    httpStatus: 409,
    devMessage: 'El producto ya existe',
  },
  PROD_BARCODE_DUP_001: {
    code: 'PROD_BARCODE_DUP_001',
    httpStatus: 409,
    devMessage: 'El código de barras ya está en uso en esta tienda',
  },
  PROD_SCALE_CODE_DUP_001: {
    code: 'PROD_SCALE_CODE_DUP_001',
    httpStatus: 409,
    devMessage: 'El código de balanza ya está en uso en esta tienda',
  },
  PROD_IMAGE_001: {
    code: 'PROD_IMAGE_001',
    httpStatus: 404,
    devMessage: 'Imagen no encontrada',
  },
  PROD_CAT_001: {
    code: 'PROD_CAT_001',
    httpStatus: 400,
    devMessage: 'Categoría o marca inválida',
  },
  PROD_SVC_001: {
    code: 'PROD_SVC_001',
    httpStatus: 400,
    devMessage:
      'Los servicios no pueden tener atributos físicos (peso, dimensiones, inventario)',
  },
  PROD_SVC_002: {
    code: 'PROD_SVC_002',
    httpStatus: 400,
    devMessage: 'No se puede cambiar el tipo de un producto existente',
  },
  PROD_VALIDATE_002: {
    code: 'PROD_VALIDATE_002',
    httpStatus: 400,
    devMessage:
      'El producto debe tener un SKU configurado antes de activar variantes',
  },
  PROD_VALIDATE_003: {
    code: 'PROD_VALIDATE_003',
    httpStatus: 400,
    devMessage: 'El SKU de la variante no puede estar vacío',
  },
  PROD_VALIDATE_004: {
    code: 'PROD_VALIDATE_004',
    httpStatus: 400,
    devMessage:
      'Los campos específicos de servicio solo pueden asignarse en variantes de productos tipo SERVICIO',
  },

  // Product/Service & Variants Validation
  PROD_SVC_VARIANTS_001: {
    code: 'PROD_SVC_VARIANTS_001',
    httpStatus: 400,
    devMessage: 'Los productos tipo SERVICIO no pueden tener variantes',
  },
  PROD_SVC_HAS_VARIANTS_001: {
    code: 'PROD_SVC_HAS_VARIANTS_001',
    httpStatus: 409,
    devMessage:
      'No se puede cambiar a SERVICE un producto con variantes existentes',
  },
  PROD_TRACKING_CHANGE_001: {
    code: 'PROD_TRACKING_CHANGE_001',
    httpStatus: 400,
    devMessage:
      'Cambiar track_inventory con variantes requiere stock_transfer_mode',
  },
  PROD_SALE_PRICE_001: {
    code: 'PROD_SALE_PRICE_001',
    httpStatus: 400,
    devMessage:
      'sale_price inválido: debe ser > 0 y < base_price cuando is_on_sale=true',
  },
  PROD_NATURE_NOT_SELLABLE: {
    code: 'PROD_NATURE_NOT_SELLABLE',
    httpStatus: 422,
    devMessage:
      'El producto es Insumo o Uso interno (usage_nature != sale) y no puede venderse en ningún canal',
  },
  MENU_ITEM_NOT_SALE_NATURE: {
    code: 'MENU_ITEM_NOT_SALE_NATURE',
    httpStatus: 422,
    devMessage:
      'Solo los productos de Venta pueden ir en una carta (usage_nature != sale)',
  },
  PROD_VAR_SALE_PRICE_001: {
    code: 'PROD_VAR_SALE_PRICE_001',
    httpStatus: 400,
    devMessage:
      'sale_price de variante inválido: debe ser > 0 y < precio de referencia',
  },
  PROD_VAR_PRICE_001: {
    code: 'PROD_VAR_PRICE_001',
    httpStatus: 400,
    devMessage: 'price_override de variante debe ser null o mayor que 0',
  },
  PROD_VAR_REMOVE_001: {
    code: 'PROD_VAR_REMOVE_001',
    httpStatus: 400,
    devMessage:
      'Eliminar variantes con stock requiere variant_removal_stock_mode',
  },
  PROD_HAS_RESERVATIONS_001: {
    code: 'PROD_HAS_RESERVATIONS_001',
    httpStatus: 409,
    devMessage: 'Operación bloqueada: existen reservas de stock activas',
  },
  /**
   * Borrar una variante reasigna su histórico al producto base y elimina sus
   * filas de `stock_levels`. Con existencias vivas eso DESTRUYE inventario sin
   * dejar ni ajuste ni movimiento que lo explique. La guarda previa sólo miraba
   * reservas activas —que son un subconjunto—, así que una variante con 40
   * unidades y ninguna reserva se borraba sin fricción.
   */
  PROD_VARIANT_HAS_STOCK_001: {
    code: 'PROD_VARIANT_HAS_STOCK_001',
    httpStatus: 409,
    devMessage:
      'Operación bloqueada: la variante tiene existencias. Ajusta el stock a 0 antes de eliminarla.',
  },
  PROD_SKU_COLLISION_001: {
    code: 'PROD_SKU_COLLISION_001',
    httpStatus: 409,
    devMessage: 'SKU colisiona con SKU de variante en la misma tienda',
  },
  INV_VARIANT_TRACKING_001: {
    code: 'INV_VARIANT_TRACKING_001',
    httpStatus: 400,
    devMessage: 'track_inventory_override inválido',
  },

  /**
   * `products.account_code` / `product_variants.account_code` — subcuenta PUC de
   * ingreso escrita a mano sobre el catálogo.
   *
   * Hasta aquí sólo se validaba la FORMA (`PUC_ACCOUNT_CODE_REGEX`: 4-20
   * dígitos). Un código con forma válida pero que no existe en el
   * `chart_of_accounts` de la organización se guardaba sin queja y, al facturar,
   * `AutoEntryService.resolveInvoiceRevenueLines()` lo descartaba y acreditaba
   * la cuenta de ingreso POR DEFECTO dejando sólo un `logger.warn`. El
   * comerciante creía tener su venta separada en una subcuenta y su contabilidad
   * decía otra cosa, sin ningún síntoma visible.
   *
   * Los tres casos van separados porque exigen acciones distintas del usuario:
   * crear la cuenta, activarla, o bajar a una subcuenta hija. 400 y no 422 para
   * alinear con el resto del bloque `PROD_*`: el frontend discrimina por
   * `error_code`, no por status.
   */
  PROD_ACCOUNT_CODE_NOT_FOUND_001: {
    code: 'PROD_ACCOUNT_CODE_NOT_FOUND_001',
    httpStatus: 400,
    devMessage:
      'La cuenta contable indicada no existe en el plan de cuentas (PUC) de esta organización',
  },
  PROD_ACCOUNT_CODE_INACTIVE_001: {
    code: 'PROD_ACCOUNT_CODE_INACTIVE_001',
    httpStatus: 400,
    devMessage:
      'La cuenta contable indicada está inactiva y no puede recibir movimientos',
  },
  PROD_ACCOUNT_CODE_NOT_POSTABLE_001: {
    code: 'PROD_ACCOUNT_CODE_NOT_POSTABLE_001',
    httpStatus: 400,
    devMessage:
      'La cuenta contable indicada es de agrupación y no admite movimientos; se requiere una subcuenta',
  },
  /**
   * S9 / D6: the override must be a revenue account (41/42, without 4175
   * Devoluciones en ventas), the same rule as the product category.
   */
  PROD_ACCOUNT_CODE_TYPE_001: {
    code: 'PROD_ACCOUNT_CODE_TYPE_001',
    httpStatus: 400,
    devMessage:
      'La cuenta contable indicada no es una cuenta de ingreso (41 o 42, sin 4175 devoluciones)',
  },

  // Quotations
  QUOTE_DESTINATION_001: {
    code: 'QUOTE_DESTINATION_001',
    httpStatus: 422,
    devMessage: 'Quotation destination cannot be changed after creation',
  },
  QUOTE_CONVERT_STATUS_001: {
    code: 'QUOTE_CONVERT_STATUS_001',
    httpStatus: 422,
    devMessage: 'Quotation must be accepted before conversion',
  },
  QUOTE_CONVERT_CUSTOMER_001: {
    code: 'QUOTE_CONVERT_CUSTOMER_001',
    httpStatus: 400,
    devMessage: 'Quotation must have a customer before conversion',
  },
  // C.1 (DB-04, FB-06, ERR-05, ADR-01): una cotizacion admite UN solo
  // contrato. El segundo POST concurrente o reintentado responde 409 con
  // el contrato existente en `details` para que el frontend navegue a la
  // ficha en vez de mostrar un error generico.
  QUOTE_CONTRACT_001: {
    code: 'QUOTE_CONTRACT_001',
    httpStatus: 409,
    devMessage: 'Quotation already has a contract',
  },

  // B.1 (ADR-03, DB-02, DB-03, ERR-04): perfiles de cotizacion opcionales
  // por store, versionados. El `config` congelado en
  // `quotation_profile_versions` es lo que C.1 copia al contrato y D.1 a
  // la factura AIU (snapshot, nunca referencia viva).
  QPROFILE_NOT_FOUND_001: {
    code: 'QPROFILE_NOT_FOUND_001',
    httpStatus: 404,
    devMessage: 'Quotation profile not found',
  },
  QPROFILE_STORE_001: {
    code: 'QPROFILE_STORE_001',
    httpStatus: 400,
    devMessage: 'Quotation profile does not belong to this store',
  },
  QPROFILE_NAME_001: {
    code: 'QPROFILE_NAME_001',
    httpStatus: 409,
    devMessage: 'Quotation profile name already taken in this store',
  },
  QPROFILE_DEFAULT_001: {
    code: 'QPROFILE_DEFAULT_001',
    httpStatus: 409,
    devMessage: 'Quotation profile cannot be made default in its current state',
  },
  QPROFILE_DELETE_001: {
    code: 'QPROFILE_DELETE_001',
    httpStatus: 409,
    devMessage: 'Quotation profile is referenced and cannot be deleted',
  },
  QPROFILE_VERSION_001: {
    code: 'QPROFILE_VERSION_001',
    httpStatus: 404,
    devMessage: 'Requested version of a quotation profile does not exist',
  },
  QPROFILE_CONFIG_001: {
    code: 'QPROFILE_CONFIG_001',
    httpStatus: 422,
    devMessage: 'Quotation profile configuration is invalid',
  },

  // A.2 (ADR-02, ERR-03): el flujo de contratos (cotizacion con destino
  // `contract`, ficha de contrato, factura AIU) es regimen especial de
  // obra. Un store sin la industria `construction` recibe 403 aunque
  // manipule la UI: la visibilidad del menu es solo UX, este codigo es
  // la frontera real de autorizacion.
  CONTRACT_INDUSTRY_001: {
    code: 'CONTRACT_INDUSTRY_001',
    httpStatus: 403,
    devMessage: 'Store industry does not support contracts (construction required)',
  },
  // C.2/D.1 (ERR-06, ERR-07): consolidados desde `contract-invoice.errors.ts`
  // al terminar el trabajo paralelo. Mismo code, mismo HTTP, mismos details:
  // el wire no cambia un byte.
  CONTRACT_STATUS_001: {
    code: 'CONTRACT_STATUS_001',
    httpStatus: 422,
    devMessage: 'Invalid contract status transition',
  },
  CONTRACT_INVOICE_001: {
    code: 'CONTRACT_INVOICE_001',
    httpStatus: 409,
    devMessage: 'Contract already has an invoice',
  },

  // Orders
  ORD_FIND_001: {
    code: 'ORD_FIND_001',
    httpStatus: 404,
    devMessage: 'Order not found',
  },
  ORD_EXPORT_TOO_LARGE: {
    code: 'ORD_EXPORT_TOO_LARGE',
    httpStatus: 422,
    devMessage:
      'Hay demasiadas órdenes para exportar de una vez (máximo 10.000). Acota las fechas o los filtros.',
  },
  ORD_CREATE_001: {
    code: 'ORD_CREATE_001',
    httpStatus: 400,
    devMessage: 'Error creating order',
  },
  ORD_VALIDATE_001: {
    code: 'ORD_VALIDATE_001',
    httpStatus: 400,
    devMessage: 'Order validation failed',
  },
  ORD_PERM_001: {
    code: 'ORD_PERM_001',
    httpStatus: 403,
    devMessage: 'Access denied to order',
  },
  ORD_STATUS_001: {
    code: 'ORD_STATUS_001',
    httpStatus: 400,
    devMessage: 'Invalid order status',
  },
  // QUI-1063 — la orden nace de una reserva de hotel (folio): su ciclo lo
  // manda la reserva. Reactivarla desde Órdenes dejaría las dos desincronizadas.
  ORD_RESERVATION_LOCKED_001: {
    code: 'ORD_RESERVATION_LOCKED_001',
    httpStatus: 409,
    devMessage:
      'Esta orden pertenece a una reserva de hotel: se gestiona desde la reserva, no se reactiva aquí',
  },
  // QUI-1361 — solo «Reactivar» devuelve la deuda a Cartera, cuotas y libros.
  ORD_CREDIT_REACTIVATE_REQUIRED_001: {
    code: 'ORD_CREDIT_REACTIVATE_REQUIRED_001',
    httpStatus: 409,
    devMessage:
      'Esta venta a crédito está cancelada. Para volver a usarla, abre la orden y elige «Reactivar»: así su deuda vuelve también a Cartera y a la contabilidad.',
  },
  ORD_CREDIT_CLOSED_001: {
    code: 'ORD_CREDIT_CLOSED_001',
    httpStatus: 409,
    devMessage:
      'Esta venta a crédito está cancelada o reembolsada: no se le pueden registrar abonos.',
  },
  ORD_DELIVERED_REVERSAL_REASON_REQUIRED_001: {
    code: 'ORD_DELIVERED_REVERSAL_REASON_REQUIRED_001',
    httpStatus: 400,
    devMessage: 'A user-provided reason is required to return a delivered order to processing',
  },
  ORD_DELIVERED_REVERSAL_OWNER_001: {
    code: 'ORD_DELIVERED_REVERSAL_OWNER_001',
    httpStatus: 400,
    devMessage: 'Only the kitchen reversal bridge may use delivered to processing as a legal transition',
  },
  ORD_FINISH_UNPAID_BALANCE_001: {
    code: 'ORD_FINISH_UNPAID_BALANCE_001',
    httpStatus: 409,
    devMessage: 'La orden tiene un saldo por cobrar. Registra el cobro antes de finalizarla.',
  },
  ORD_EDIT_LINES_LOCKED_001: {
    code: 'ORD_EDIT_LINES_LOCKED_001',
    httpStatus: 409,
    devMessage:
      'Esta orden tiene productos ya enviados a cocina o con movimientos de inventario. Modifícalos desde el detalle de la orden (Modificar productos), que conserva su historial.',
  },
  ORD_EDIT_BELOW_PAID_001: {
    code: 'ORD_EDIT_BELOW_PAID_001',
    httpStatus: 409,
    devMessage:
      'El nuevo total de la orden queda por debajo de lo ya cobrado. Registra una devolución antes de reducir la orden.',
  },
  ORD_CANCEL_STOCK_COMMITTED_001: {
    code: 'ORD_CANCEL_STOCK_COMMITTED_001',
    httpStatus: 409,
    devMessage: 'Order has committed inventory or delivery evidence; cancellation requires reconciliation or a formal return',
  },
  ORD_CANCEL_PAYMENT_REVERSAL_REQUIRED_001: {
    code: 'ORD_CANCEL_PAYMENT_REVERSAL_REQUIRED_001',
    httpStatus: 409,
    devMessage: 'Confirmed payment requires a processor reversal or reconciliation, not local cancellation',
  },
  ORD_CANCEL_OPEN_TABLE_001: {
    code: 'ORD_CANCEL_OPEN_TABLE_001',
    httpStatus: 409,
    devMessage: 'La orden pertenece a una mesa abierta; cierra la cuenta desde Mesas antes de cancelarla.',
  },
  ORD_EMPTIED_REFUND_PENDING_001: {
    code: 'ORD_EMPTIED_REFUND_PENDING_001',
    httpStatus: 409,
    devMessage:
      'La orden tiene una devolución en curso. Termínala antes de cancelar o modificar la orden.',
  },
  ORD_EMPTIED_MONEY_RETAINED_001: {
    code: 'ORD_EMPTIED_MONEY_RETAINED_001',
    httpStatus: 409,
    devMessage:
      'Queda dinero cobrado sin devolver en esta orden. Devuélvelo antes de agregarle ítems, o cancela la orden para devolverlo.',
  },
  ORD_EMPTIED_DRAFT_INVOICE_001: {
    code: 'ORD_EMPTIED_DRAFT_INVOICE_001',
    httpStatus: 409,
    devMessage:
      'La orden tiene una factura en borrador con los ítems anteriores. Elimina el borrador en Facturación antes de modificar la orden.',
  },
  ORD_EMPTIED_DISPATCH_PENDING_001: {
    code: 'ORD_EMPTIED_DISPATCH_PENDING_001',
    httpStatus: 409,
    devMessage:
      'La orden tiene una remisión sin entregar. Anúlala antes de cancelar o modificar la orden; si está en una planilla de despacho, también sale de ella.',
  },
  ORD_EMPTIED_NO_ITEMS_001: {
    code: 'ORD_EMPTIED_NO_ITEMS_001',
    httpStatus: 409,
    devMessage:
      'La orden no tiene ítems activos: no recibe abonos ni condonaciones, ni se puede finalizar. Cancélala para anular la deuda o devolver el dinero.',
  },
  ORD_EMPTIED_CONTINUED_001: {
    code: 'ORD_EMPTIED_CONTINUED_001',
    httpStatus: 409,
    devMessage: 'La orden ya continúa en otra orden. Agrega los ítems allí.',
  },
  ORD_EMPTIED_NEW_ORDER_001: {
    code: 'ORD_EMPTIED_NEW_ORDER_001',
    httpStatus: 409,
    devMessage:
      'La orden no tiene ítems activos y ya tuvo un cobro: los ítems nuevos van en otra orden. Usa «Modificar» en el detalle de la orden.',
  },
  TABLE_SESSION_MONEY_RETAINED_001: {
    code: 'TABLE_SESSION_MONEY_RETAINED_001',
    httpStatus: 409,
    devMessage:
      'La cuenta de la mesa se quedó sin ítems y conserva un pago sin devolver. Cierra la mesa, abre una cuenta nueva y cancela la orden anterior para devolver el dinero.',
  },
  ORD_EMPTIED_SERVICE_SESSION_001: {
    code: 'ORD_EMPTIED_SERVICE_SESSION_001',
    httpStatus: 409,
    devMessage:
      'La orden tiene una atención de estación abierta. Ciérrala en Estaciones de Servicio antes de agregarle ítems, o cancela la orden.',
  },
  ORD_EMPTIED_CREDIT_001: {
    code: 'ORD_EMPTIED_CREDIT_001',
    httpStatus: 409,
    devMessage:
      'Esta venta es a crédito: la deuda y las cuotas no se ajustarían a los ítems nuevos. Usa «Hacer venta nueva para este cliente» en el detalle de la orden.',
  },
  ORD_REPLACE_NOT_AVAILABLE_001: {
    code: 'ORD_REPLACE_NOT_AVAILABLE_001',
    httpStatus: 409,
    devMessage:
      'La venta a crédito anterior cambió y ya no se puede reemplazar. Ábrela para revisarla.',
  },
  // Documento equivalente POS o factura rechazada: no hay nota crédito que emitir.
  ORD_REPLACE_INVOICE_001: {
    code: 'ORD_REPLACE_INVOICE_001',
    httpStatus: 409,
    devMessage:
      'La orden tiene un documento POS o una factura rechazada por la DIAN, que no se corrigen con nota crédito. Cancélala y registra la venta nueva aparte.',
  },
  ORD_REACTIVATE_REPLACED_001: {
    code: 'ORD_REACTIVATE_REPLACED_001',
    httpStatus: 409,
    devMessage:
      'Otra venta reemplazó esta orden y su deuda quedó anulada: no se puede reactivar.',
  },
  ORD_REPLACE_CUSTOMER_001: {
    code: 'ORD_REPLACE_CUSTOMER_001',
    httpStatus: 409,
    devMessage: 'La venta nueva debe ser para el mismo cliente de la venta a crédito que reemplaza.',
  },
  ORD_REPLACE_SALE_001: {
    code: 'ORD_REPLACE_SALE_001',
    httpStatus: 409,
    devMessage:
      'Esta venta reemplaza una venta a crédito y debe quedar confirmada en el momento: regístrala a crédito o cóbrala con un medio que no sea en línea ni saldo a favor. No se puede guardar como borrador.',
  },
  ORD_CANCEL_CREDIT_NOTE_REQUIRED_001: {
    code: 'ORD_CANCEL_CREDIT_NOTE_REQUIRED_001',
    httpStatus: 409,
    devMessage: 'Order has a DIAN-accepted electronic invoice without an accepted credit note; issue the credit note before cancelling',
  },
  ORD_FISCAL_NOTE_IN_PROGRESS_001: {
    code: 'ORD_FISCAL_NOTE_IN_PROGRESS_001',
    httpStatus: 409,
    devMessage: 'Another request is already issuing a fiscal note for this order; retry in a few seconds',
  },
  ORD_STOCK_COMMIT_STATE_001: {
    code: 'ORD_STOCK_COMMIT_STATE_001',
    httpStatus: 409,
    devMessage: 'No se puede entregar inventario de una orden cancelada o reembolsada.',
  },
  ORD_SHIP_001: {
    code: 'ORD_SHIP_001',
    httpStatus: 404,
    devMessage: 'Shipping method not found',
  },
  ORD_SHIP_REQUIRED_001: {
    code: 'ORD_SHIP_REQUIRED_001',
    httpStatus: 400,
    devMessage: 'Shipping method is required to ship this order',
  },
  ORD_SHIP_INVALID_METHOD_001: {
    code: 'ORD_SHIP_INVALID_METHOD_001',
    httpStatus: 400,
    devMessage: 'Invalid or inactive shipping method',
  },
  ORD_SHIP_RATE_MISMATCH_001: {
    code: 'ORD_SHIP_RATE_MISMATCH_001',
    httpStatus: 400,
    devMessage: 'Shipping rate does not belong to the selected method',
  },
  // A.2 CP-facturacion-fixes: charging a physical order without shipping method.
  // Creation (whatsapp/assisted) stays open by design — the gate lives here, at charge time.
  ORD_SHIP_CHARGE_001: {
    code: 'ORD_SHIP_CHARGE_001',
    httpStatus: 422,
    devMessage:
      'Shipping method is required to charge this order: assign it first (Elige el método de envío antes de cobrar)',
  },
  // Paso 2 (checkout-whatsapp-location-fallback): una orden con pagos ya
  // aplicados (total_paid > 0) no puede cambiar su shipping_cost vía
  // assignShipping — desincroniza total_paid/remaining_balance porque el
  // pago ya se aplicó sobre el grand_total anterior.
  ORD_SHIP_CHARGED_COST_CHANGE_001: {
    code: 'ORD_SHIP_CHARGED_COST_CHANGE_001',
    httpStatus: 400,
    devMessage:
      'Cannot change shipping cost on an order with applied payments (assign a method with the same cost, or reverse the payment first)',
  },
  // Impresión masiva (QUI-599). El bulk print es tolerante por diseño: omite
  // las órdenes no imprimibles y sigue con el resto. Este código solo se lanza
  // cuando NO queda ninguna orden imprimible en la selección — devolver un PDF
  // en blanco en ese caso le miente al operador.
  ORD_BULK_PRINT_001: {
    code: 'ORD_BULK_PRINT_001',
    httpStatus: 400,
    devMessage: 'No printable orders in the selection (all skipped)',
  },

  // Purchase Orders
  // QUI-486: comprar/recibir contra la línea base (product_variant_id = NULL)
  // de un producto que TIENE variantes recibe mercancía a un limbo contable.
  // enforceStockLevelsMode borra las filas base de stock_levels en cuanto el
  // producto tiene variantes (invariante base XOR variante), pero
  // getOrCreateStockLevel la vuelve a crear al recibir — y syncProductStock
  // filtra `product_variant_id: { not: null }` cuando hay variantes, así que
  // esas unidades quedan en una fila que NINGÚN agregado lee: no aparecen en
  // products.stock_quantity, no se pueden vender, y el dinero ya se gastó.
  // Se rechaza aguas arriba en vez de recibir stock invisible.
  PO_VARIANT_001: {
    code: 'PO_VARIANT_001',
    httpStatus: 400,
    devMessage:
      'Un producto con variantes debe comprarse por variante, no contra su línea base',
  },

  // Ciclo de vida de la orden de compra.
  // El estado vive en `PurchaseOrdersService.VALID_TRANSITIONS`; estos códigos
  // son la cara HTTP de esa única fuente de la verdad. Son 409 y no 400 porque
  // la petición está bien formada: choca con el estado real del recurso.
  PO_STATUS_001: {
    code: 'PO_STATUS_001',
    httpStatus: 409,
    devMessage:
      'Transición de estado no permitida para esta orden de compra',
  },
  PO_STATUS_002: {
    code: 'PO_STATUS_002',
    httpStatus: 409,
    devMessage:
      'Solo una orden de compra en borrador puede editarse o eliminarse',
  },
  PO_TAX_UNCONFIRMED_001: {
    code: 'PO_TAX_UNCONFIRMED_001',
    httpStatus: 409,
    devMessage:
      'La orden de compra tiene líneas sin impuesto confirmado y no puede aprobarse',
  },
  // Cancelar una OC con mercancía ya ingresada exigiría deshacer capas de costeo
  // FIFO, asientos automáticos e IVA descontable ya reconocido. Ese trabajo es
  // del módulo de devoluciones (`return_order_type_enum.purchase_return`), así
  // que aquí se bloquea y se nombra el camino correcto.
  PO_CANCEL_RECEIVED_001: {
    code: 'PO_CANCEL_RECEIVED_001',
    httpStatus: 409,
    devMessage:
      'Una orden con mercancía recibida se revierte con una devolución a proveedor, no cancelándola',
  },
  // QUI-684 — `invoices.purchase_order_id` es FK ON DELETE RESTRICT: la traza
  // fiscal (incluso de un documento anulado) sobrevive al borrador. Sin esta
  // guarda el borrado chocaba con la FK y salía como 500 (P2003).
  PO_DELETE_SUPPORT_DOCUMENT_001: {
    code: 'PO_DELETE_SUPPORT_DOCUMENT_001',
    httpStatus: 409,
    devMessage:
      'La orden de compra tiene un documento soporte asociado y no se puede eliminar; cancélala si ya no la necesitas',
  },
  PO_FIND_001: {
    code: 'PO_FIND_001',
    httpStatus: 404,
    devMessage: 'Orden de compra no encontrada',
  },
  // QUI-893 B1 — a customer return (goods and money back to a customer) only
  // exists as "Reembolsar" from the order detail (RefundFlowService: cash
  // session gate + drawer movement + refund entry). `return-orders` keeps
  // supplier returns only.
  RETURN_ORDER_SALES_USE_REFUND_001: {
    code: 'RETURN_ORDER_SALES_USE_REFUND_001',
    httpStatus: 409,
    devMessage:
      'Las devoluciones de clientes se hacen con Reembolsar desde el detalle de la orden.',
  },

  // QUI-647 — plan de pago al crear la OC. Red final del wizard: el frontend
  // valida inline, pero estos códigos son la cara HTTP cuando un request
  // inválido llega por API directa. Reemplazan los BadRequestException de
  // texto suelto que existían antes del ticket.
  PO_PAYMENT_001: {
    code: 'PO_PAYMENT_001',
    httpStatus: 400,
    devMessage: 'Un abono parcial requiere un monto abonado mayor que cero',
  },
  PO_PAYMENT_002: {
    code: 'PO_PAYMENT_002',
    httpStatus: 400,
    devMessage: 'El abono no puede superar el total de la orden',
  },
  PO_PAYMENT_003: {
    code: 'PO_PAYMENT_003',
    httpStatus: 400,
    devMessage: 'Un pago diferido requiere una fecha de pago',
  },
  PO_PAYMENT_004: {
    code: 'PO_PAYMENT_004',
    httpStatus: 400,
    devMessage: 'La fecha de pago no puede ser anterior a hoy',
  },
  PO_PAYMENT_005: {
    code: 'PO_PAYMENT_005',
    httpStatus: 400,
    devMessage: 'Las cuotas programadas deben sumar el saldo de la orden',
  },
  PO_PAYMENT_006: {
    code: 'PO_PAYMENT_006',
    httpStatus: 400,
    devMessage:
      'El calendario de cuotas requiere al menos una cuota con monto mayor que cero',
  },
  // CP-ID-VNDX-2026-08-18-PO-PROD — ADR-001: sort_by cerrado en PO List.
  // Antes el DTO aceptaba cualquier string y el cliente podía inyectar columnas
  // Prisma inexistentes (`?sort_by=next_payment_date`) que reventaban la query
  // como 500 silencioso. El enum cerrado lo bloquea en validación.
  PO_INVALID_SORT_BY: {
    code: 'PO_INVALID_SORT_BY',
    httpStatus: 400,
    devMessage:
      'El parámetro sort_by no es válido. Usa: order_date, next_payment_date, supplier_name, total o status',
  },

  // Inventory
  INV_FIND_001: {
    code: 'INV_FIND_001',
    httpStatus: 404,
    devMessage: 'Inventory item not found',
  },
  INV_CREATE_001: {
    code: 'INV_CREATE_001',
    httpStatus: 400,
    devMessage: 'Error creating inventory record',
  },
  INV_VALIDATE_001: {
    code: 'INV_VALIDATE_001',
    httpStatus: 400,
    devMessage: 'Inventory validation failed',
  },
  INV_PERM_001: {
    code: 'INV_PERM_001',
    httpStatus: 403,
    devMessage: 'Access denied to inventory',
  },
  INV_CONTEXT_001: {
    code: 'INV_CONTEXT_001',
    httpStatus: 400,
    devMessage: 'Organization context required',
  },
  // QUI-575: release of a single reservation by id (product detail).
  INV_RESERVATION_FIND_001: {
    code: 'INV_RESERVATION_FIND_001',
    httpStatus: 404,
    devMessage: 'Reservation not found in this store or no longer active',
  },
  INV_RESERVATION_RELEASE_001: {
    code: 'INV_RESERVATION_RELEASE_001',
    httpStatus: 409,
    devMessage:
      'Only order reservations can be released one by one; manage the others from their document',
  },
  INV_STOCK_001: {
    code: 'INV_STOCK_001',
    httpStatus: 400,
    devMessage: 'Insufficient stock',
  },
  INV_STOCK_002: {
    code: 'INV_STOCK_002',
    httpStatus: 409,
    devMessage:
      'Insufficient available stock to deliver order (no reservation and available stock is not enough)',
  },
  // No-overselling guard (docs/plans/no-overselling-stock-guard-plan.md) — usado
  // por StockValidatorService.assertLinesAvailable/assertIngredientsAvailable
  // para bloquear ANTES de reservar/comprometer, nombrando cada línea/insumo
  // con stock insuficiente en `details.items`.
  INV_STOCK_INSUFFICIENT_LINES: {
    code: 'INV_STOCK_INSUFFICIENT_LINES',
    httpStatus: 409,
    devMessage: 'Stock insuficiente para uno o más productos',
  },
  POS_STOCK_INSUFFICIENT_001: {
    code: 'POS_STOCK_INSUFFICIENT_001',
    httpStatus: 409,
    devMessage: 'Stock insuficiente para una o más líneas del POS',
  },
  // QUI-832 / F-070 — el guard de override del POS móvil. El móvil manda el
  // NETO en la línea (F-001); con el fix ese neto difiere del catálogo y el
  // guard lo confunde con una edición de precio. Sin `error_code` el móvil
  // no distingue esta causa de cualquier otro 400 y soporte no puede
  // pivotar. Se mantiene 400 (mismo status observable que antes), se gana
  // el código. Copy de cliente: ver `error-messages.ts` (carril C.5/C.6).
  POS_PRICE_OVERRIDE_NOT_ALLOWED_001: {
    code: 'POS_PRICE_OVERRIDE_NOT_ALLOWED_001',
    httpStatus: 400,
    devMessage:
      'El producto no permite editar el precio en POS y el precio enviado difiere del catálogo',
  },
  // CP-POS-CREAR-EDITAR-COBRAR-001 — gate obligatorio de cliente en POS.
  // Política canónica: `settings.checkout.require_customer_data=true`. Una orden
  // POS sin cliente queda huérfana y no se puede cobrar, facturar ni atender
  // soporte. Se valida en backend ANTES de abrir la transacción de pago.
  // QUI-1284 — código de vendedor
  SELLER_CODE_REQUIRED_001: {
    code: 'SELLER_CODE_REQUIRED_001',
    httpStatus: 422,
    devMessage: 'Digita el código de vendedor para registrar la venta',
  },
  SELLER_CODE_NOT_FOUND_001: {
    code: 'SELLER_CODE_NOT_FOUND_001',
    httpStatus: 422,
    devMessage: 'Ese código de vendedor no existe en esta tienda',
  },
  SELLER_CODE_INACTIVE_001: {
    code: 'SELLER_CODE_INACTIVE_001',
    httpStatus: 422,
    devMessage: 'Ese código pertenece a un usuario inactivo',
  },
  SELLER_CODE_TAKEN_001: {
    code: 'SELLER_CODE_TAKEN_001',
    httpStatus: 409,
    devMessage: 'Ese código de vendedor ya lo tiene otra persona de la tienda',
  },
  SELLER_FEATURE_OFF_001: {
    code: 'SELLER_FEATURE_OFF_001',
    httpStatus: 422,
    devMessage:
      'Activa «Registrar ventas con código de vendedor» para corregir el vendedor',
  },
  SELLER_INVALID_001: {
    code: 'SELLER_INVALID_001',
    httpStatus: 422,
    devMessage: 'El vendedor debe ser un usuario activo de esta tienda',
  },
  POS_CUSTOMER_REQUIRED_001: {
    code: 'POS_CUSTOMER_REQUIRED_001',
    httpStatus: 422,
    devMessage:
      'POS order requires a valid customer_id when checkout.require_customer_data is enabled',
  },
  // CP-POS-CREAR-EDITAR-COBRAR-001 — invariante draft/payment. `is_draft=true`
  // significa "guardar orden pendiente de cobro"; combinarlo con `requires_payment=true`
  // es contradictorio y debe rechazarse antes de tomar numeración o escribir pagos.
  POS_DRAFT_REQUIRES_PAYMENT_001: {
    code: 'POS_DRAFT_REQUIRES_PAYMENT_001',
    httpStatus: 409,
    devMessage:
      'A draft (is_draft=true) cannot be combined with requires_payment=true; save the order first, then charge it via flow/pay',
  },
  // S7 (abono general) — `is_partial_payment` only makes sense on a cash sale
  // that is charged now: a draft, a credit sale, a table bill, a serialized
  // hand-over or a sale with customer withholding cannot be left open with a
  // balance by the POS charge.
  POS_PARTIAL_NOT_ALLOWED_001: {
    code: 'POS_PARTIAL_NOT_ALLOWED_001',
    httpStatus: 422,
    devMessage:
      'is_partial_payment is only allowed on a cash POS sale charged now (not a draft, credit sale, table bill, serialized hand-over or sale with withholding)',
  },
  // S7 — a partial payment must register a real amount (> 0 and < total).
  POS_PARTIAL_AMOUNT_001: {
    code: 'POS_PARTIAL_AMOUNT_001',
    httpStatus: 422,
    devMessage:
      'is_partial_payment requires a paid amount greater than 0 (payments[].amount, or amount_received for a single method)',
  },
  POS_DRAFT_DUPLICATE_ORDER_001: {
    code: 'POS_DRAFT_DUPLICATE_ORDER_001',
    httpStatus: 409,
    devMessage: 'The referenced POS order has already been paid or cannot be charged',
  },
  // CP-POS-SVC-PERF-001 / C.4 hardening — atomic booking requires a
  // customer. `bookings.customer_id` is NOT NULL in the schema; an
  // anonymous order carrying a `booking` block would violate FK and
  // surface as a raw 500. We reject explicitly with 422.
  POS_BOOKING_REQUIRES_CUSTOMER: {
    code: 'POS_BOOKING_REQUIRES_CUSTOMER',
    httpStatus: 422,
    devMessage:
      'Booking a service in the editor requires a customer to be assigned to the order; `bookings.customer_id` is NOT NULL.',
  },
  // CP-POS-SVC-PERF-001 / C.4 hardening — booking payload missing
  // required fields (date, start_time, end_time). Silent skip would
  // leave a service line without a reservation, breaking the order
  // detail "Citas agendadas" section.
  POS_BOOKING_INVALID: {
    code: 'POS_BOOKING_INVALID',
    httpStatus: 422,
    devMessage:
      'Service booking block must include `date` (YYYY-MM-DD), `start_time` and `end_time` (HH:mm).',
  },
  // CP-POS-SVC-PERF-001 / C.4 hardening — booking_id from the cashier
  // doesn't belong to this order (or another tenant). Refuse cross-tenant
  // updates at the service boundary.
  POS_BOOKING_NOT_FOUND: {
    code: 'POS_BOOKING_NOT_FOUND',
    httpStatus: 404,
    devMessage:
      'The booking_id provided does not belong to this order / store.',
  },
  // QUI-1089 — the professional of a booking sent with the order was booked
  // by someone else between scheduling and charging.
  POS_BOOKING_SLOT_TAKEN: {
    code: 'POS_BOOKING_SLOT_TAKEN',
    httpStatus: 409,
    devMessage:
      'The provider already has an active booking overlapping the requested slot.',
  },
  // QUI-1089 / QUI-966 — a booking can only be created or linked to an order
  // of the store in context.
  BOOKING_ORDER_STORE_001: {
    code: 'BOOKING_ORDER_STORE_001',
    httpStatus: 422,
    devMessage: 'The order_id does not belong to the store in context.',
  },
  // QUI-1089 r2 — PUT /items would cancel a booking that holds a deposit
  // (service_deposits): its money is settled from Reservations, never here.
  ORDER_BOOKING_HAS_DEPOSIT: {
    code: 'ORDER_BOOKING_HAS_DEPOSIT',
    httpStatus: 409,
    devMessage:
      'Removing this line would cancel a booking with a deposit; cancel it from Reservations.',
  },
  // QUI-1089 — booking blocks travel only with a new POS sale; an adopted
  // order schedules its lines through PUT /store/orders/:id/items.
  POS_BOOKING_ADOPTED_ORDER: {
    code: 'POS_BOOKING_ADOPTED_ORDER',
    httpStatus: 422,
    devMessage:
      'Line booking blocks are not accepted when charging an existing order.',
  },
  // QUI-1089 — the server cannot create the bookings that travel with the
  // order (the booking service is not wired in this module).
  POS_BOOKING_UNAVAILABLE: {
    code: 'POS_BOOKING_UNAVAILABLE',
    httpStatus: 503,
    devMessage:
      'OrderLineBookingsService is not available: the order cannot create its line bookings.',
  },
  // CP-POS-CREAR-EDITAR-COBRAR-001 — race en editor. Otro operador cambió la
  // orden de `created`/`draft` mientras editábamos. 409 porque la petición está
  // bien formada; lo que cambió es el estado del recurso.
  ORD_EDIT_STATE_CHANGED_001: {
    code: 'ORD_EDIT_STATE_CHANGED_001',
    httpStatus: 409,
    devMessage:
      'Order state changed while it was being edited; refresh and retry',
  },
  // CP-POS-CREAR-EDITAR-COBRAR-001 — la orden ya no es editable (pending, finished,
  // cancelled, refunded…). El editor no debe ni siquiera cargarla.
  ORD_EDIT_NOT_ALLOWED_001: {
    code: 'ORD_EDIT_NOT_ALLOWED_001',
    httpStatus: 409,
    devMessage:
      'This order is no longer in an editable state (created/draft required)',
  },
  // ADR-07 / G.1 — future table-reassignment route uses these policy outcomes.
  ORD_TABLE_REASSIGN_ORDER_STATE_001: {
    code: 'ORD_TABLE_REASSIGN_ORDER_STATE_001',
    httpStatus: 409,
    devMessage: 'Cancelled or refunded orders cannot be returned to a table',
  },
  ORD_TABLE_REASSIGN_NOT_ELIGIBLE_001: {
    code: 'ORD_TABLE_REASSIGN_NOT_ELIGIBLE_001',
    httpStatus: 409,
    devMessage: 'This order has financial activity that prevents table reassignment',
  },
  // CP-POS-CREAR-EDITAR-COBRAR-001 — el customer_id que manda el frontend no
  // pertenece a la tienda del contexto. 403 (no es problema de autenticación, es
  // de scope/tenant).
  ORD_EDIT_CUSTOMER_STORE_MISMATCH_001: {
    code: 'ORD_EDIT_CUSTOMER_STORE_MISMATCH_001',
    httpStatus: 403,
    devMessage: 'The selected customer does not belong to the current store',
  },
  // Orden con factura electrónica vigente (validated/sent/accepted/rejected):
  // sus líneas, precios, descuentos y envío quedan congelados; la corrección
  // es la nota crédito. Abonos, despacho y notas siguen permitidos. 409 por
  // el mismo motivo que `ORD_TITULAR_INVOICED_001`.
  ORD_INVOICED_LOCKED_001: {
    code: 'ORD_INVOICED_LOCKED_001',
    httpStatus: 409,
    devMessage:
      'Esta orden ya tiene factura electrónica. Para corregirla emite una nota crédito.',
  },
  // Release-853 paso 10 — la orden ya tiene factura `sales_invoice` vigente
  // (cualquier estado fuera de draft/voided/cancelled) y su adquiriente es
  // inmutable; la vía de corrección es la nota crédito. 409 porque la
  // petición está bien formada; lo que cambió es el estado fiscal del recurso.
  ORD_TITULAR_INVOICED_001: {
    code: 'ORD_TITULAR_INVOICED_001',
    httpStatus: 409,
    devMessage:
      'This order already has an issued sales invoice and its holder cannot be changed',
  },
  // El titular no cambia mientras la orden tenga saldo abierto en cartera:
  // `accounts_receivable.customer_id` quedaría con el cliente anterior.
  ORD_TITULAR_OPEN_RECEIVABLE_001: {
    code: 'ORD_TITULAR_OPEN_RECEIVABLE_001',
    httpStatus: 409,
    devMessage:
      'This order has an open accounts receivable balance and its holder cannot be changed',
  },
  // CP-POS-CREAR-EDITAR-COBRAR-001 — dirección/método/rate de envío inválidos,
  // método inactivo, rate no pertenece al método, o costo negativo.
  ORD_EDIT_INVALID_SHIPPING_001: {
    code: 'ORD_EDIT_INVALID_SHIPPING_001',
    httpStatus: 422,
    devMessage:
      'Shipping address, method, rate or cost is invalid for the current order',
  },
  // CP-POS-CREAR-EDITAR-COBRAR-001 — claim atómico del estado de la orden
  // perdió la carrera. Diferente de ORD_EDIT_STATE_CHANGED_001: aquí no sabemos
  // cuál fue el estado final, sólo que la transición atómica no se aplicó.
  ORD_EDIT_INVALID_STATE_001: {
    code: 'ORD_EDIT_INVALID_STATE_001',
    httpStatus: 409,
    devMessage: 'Order could not be claimed for editing; reload and try again',
  },
  // QUI-650 — el change-set de líneas (add/update/remove) es inválido: vacío,
  // ids repetidos, línea ajena/cancelada, producto no vendible, falta motivo o
  // versión esperada. 422: la petición está bien formada pero no es aplicable.
  ORD_ITEM_CHANGES_INVALID_001: {
    code: 'ORD_ITEM_CHANGES_INVALID_001',
    httpStatus: 422,
    devMessage: 'The order item change set is invalid or cannot be applied',
  },
  // CP-POS-CREAR-EDITAR-COBRAR-001 — promoción o cupón seleccionado ya no aplica
  // al carrito editado. 422 porque la petición está bien formada; lo que cambió
  // es la elegibilidad del descuento.
  ORD_EDIT_PROMOTION_INVALID_001: {
    code: 'ORD_EDIT_PROMOTION_INVALID_001',
    httpStatus: 422,
    devMessage:
      'Selected promotion or coupon no longer applies to the edited order',
  },
  // CP-POS-CREAR-EDITAR-COBRAR-001 — race al confirmar el cupón en el cobro.
  // El cupón ya fue consumido por otro cargo concurrente y no debe duplicarse.
  ORD_EDIT_COUPON_COMMIT_001: {
    code: 'ORD_EDIT_COUPON_COMMIT_001',
    httpStatus: 409,
    devMessage:
      'Coupon could not be committed; it may have been consumed by a concurrent charge',
  },
  // QUI-1307 — la orden de $0 (cupón del 100 %) se cierra sin cobro y su cupón
  // ya no tiene usos: se bloquea el cierre en vez de regalar otra venta. 409.
  ORD_ZERO_TOTAL_COUPON_EXHAUSTED_001: {
    code: 'ORD_ZERO_TOTAL_COUPON_EXHAUSTED_001',
    httpStatus: 409,
    devMessage:
      'El cupón de esta orden ya no tiene usos disponibles. Quítalo de la orden para poder finalizarla.',
  },
  // CP-POS-CREAR-EDITAR-COBRAR-001 — el servicio detectó que la fila persistida
  // difiere de la respuesta autoritativa. Nunca devolver éxito falso.
  ORD_EDIT_RESPONSE_MISMATCH_001: {
    code: 'ORD_EDIT_RESPONSE_MISMATCH_001',
    httpStatus: 500,
    devMessage:
      'Order was persisted but the response payload does not match the stored row; refresh and verify',
  },
  // CP-POS-CREAR-EDITAR-COBRAR-001 — el cobro canónico (flow/pay) falló por
  // estado, monto o condición pendiente. La orden sigue lista para pagar.
  ORD_FLOW_PAYMENT_FAILED_001: {
    code: 'ORD_FLOW_PAYMENT_FAILED_001',
    httpStatus: 409,
    devMessage:
      'Order payment could not be processed; the order remains ready-to-pay',
  },
  ORD_PAY_ALREADY_PAID_001: {
    code: 'ORD_PAY_ALREADY_PAID_001',
    httpStatus: 409,
    devMessage: 'Order is already fully paid',
  },
  // B4/B8 follow-up — una orden `delivered`/`finished` con payment_form='2'
  // (venta a crédito, ver `registerCreditPayment`) NO puede cobrarse de
  // contado por `payOrder`: dejaría CxC/cuotas abiertas huérfanas. El abono
  // debe pasar por el flujo de crédito (`registerCreditPayment` /
  // `installment_payment.received`).
  ORD_PAY_CREDIT_ORDER_001: {
    code: 'ORD_PAY_CREDIT_ORDER_001',
    httpStatus: 409,
    devMessage:
      'La orden es a crédito (payment_form=2); registre el abono por el flujo de crédito, no por cobro de contado.',
  },
  // Fase 2 paso 5 (pos-draft-without-cash-session-plan) — lo consume el paso 6
  // en `confirmPayment`: un pago `pending` de confirmación manual
  // (`isManualConfirmationPending`) no se confirma con un clic; el personal lo
  // REGISTRA por `flow/pay` (monto + método recibidos, con vuelto o saldo).
  // Sólo el webhook (`source: 'webhook'`) sigue confirmando. 409: conflicto
  // con el carril requerido.
  ORD_MANUAL_PAYMENT_REQUIRES_REGISTER_001: {
    code: 'ORD_MANUAL_PAYMENT_REQUIRES_REGISTER_001',
    httpStatus: 409,
    devMessage:
      'El pago pendiente es de confirmación manual: regístralo por flow/pay con el monto y método recibidos; solo el webhook puede confirmarlo.',
  },
  // Confirmar pago sin pago registrado: la orden no tiene un pago `pending` y
  // aún debe saldo; el personal debe registrar el cobro por `flow/pay`. 409.
  ORD_CONFIRM_PAYMENT_NO_PAYMENT_001: {
    code: 'ORD_CONFIRM_PAYMENT_NO_PAYMENT_001',
    httpStatus: 409,
    devMessage:
      'Esta orden no tiene un pago registrado. Usa Registrar pago con el monto y método recibidos.',
  },
  // CP-POS-MODAL-SCOPE-001 / Phase C.4 — edit→pay sin cliente cuando el escape
  // hatch está apagado. 409: el cashier debe seleccionar cliente (vía
  // Actualizar) antes de cobrar.
  ORD_EDIT_PAY_NOT_ALLOWED_001: {
    code: 'ORD_EDIT_PAY_NOT_ALLOWED_001',
    httpStatus: 409,
    devMessage:
      'Order cannot be paid: customer is required and pos.allow_anonymous_sales is disabled',
  },
  // CP-pos-exclusive-tax-double-charge (QUI-832), C.8 — F-035 (major) /
  // F-047 (blocker). `order_item_taxes` no tiene `onDelete` en su FK hacia
  // `order_items` (requerida). `updateOrderItems`/`updateOrderFromEditor`
  // reemplazan las líneas con un `deleteMany`; sobre una orden que ya
  // persistió su desglose fiscal ese `deleteMany` violaría la FK (P2003).
  // Este código se lanza ANTES de tocar una sola fila, así que ninguna
  // transacción llega a intentar el `deleteMany`.
  ORD_EDIT_TAX_BREAKDOWN_LOCKED_001: {
    code: 'ORD_EDIT_TAX_BREAKDOWN_LOCKED_001',
    httpStatus: 409,
    devMessage:
      'Order already has a persisted tax breakdown (order_item_taxes); replacing its items via this endpoint is not supported and would violate a database constraint',
  },
  // CP-pos-exclusive-tax-double-charge (QUI-832), C.8 — F-068 (major). El
  // editor recalcula subtotal/impuesto/total server-side y los persiste
  // dentro de la MISMA transacción; este código se lanza si la relectura
  // (todavía dentro de la transacción, antes de comprometerla) no coincide
  // con lo recién escrito — invariante interno que nunca debería violarse.
  // A diferencia de `ORD_EDIT_RESPONSE_MISMATCH_001` (que se lanzaba
  // DESPUÉS del commit, con la orden ya guardada), esta comprobación corre
  // ANTES de que la transacción cierre: si lanza, Prisma revierte todo y la
  // orden queda exactamente como estaba.
  ORD_EDIT_TOTALS_ROLLBACK_001: {
    code: 'ORD_EDIT_TOTALS_ROLLBACK_001',
    httpStatus: 409,
    devMessage:
      'Order edit was not committed: recalculated totals did not match the row about to be persisted; the transaction was rolled back and nothing changed',
  },
  INV_LOC_001: {
    code: 'INV_LOC_001',
    httpStatus: 404,
    devMessage: 'Location not found',
  },
  INV_MOVEMENT_LOCATION_001: {
    code: 'INV_MOVEMENT_LOCATION_001',
    httpStatus: 400,
    devMessage:
      'Movement is missing the location leg its type requires (stock_in/return need to_location_id; stock_out/damage/expiration/adjustment need from_location_id; transfer needs both)',
  },
  INV_ADJ_001: {
    code: 'INV_ADJ_001',
    httpStatus: 404,
    devMessage: 'Adjustment not found',
  },
  /** El producto (o la variante) tiene apagado el control de inventario. */
  INV_ADJ_CONTROL_OFF_001: {
    code: 'INV_ADJ_CONTROL_OFF_001',
    httpStatus: 409,
    devMessage:
      'El producto no maneja inventario: enciende el control para poder ajustar sus existencias.',
  },
  /** Una venta o entrada movió el saldo que la persona aprobó cambiar. */
  INV_ADJ_STOCK_CHANGED_001: {
    code: 'INV_ADJ_STOCK_CHANGED_001',
    httpStatus: 409,
    devMessage:
      'Las existencias cambiaron después de aprobar: confirma la cantidad antes de ajustar.',
  },
  /** Servicio, combo, preparado o archivado: no llevan existencias propias. */
  INV_ADJ_CONTROL_NOT_ALLOWED_001: {
    code: 'INV_ADJ_CONTROL_NOT_ALLOWED_001',
    httpStatus: 400,
    devMessage: 'Este producto no puede manejar existencias propias.',
  },
  INV_ADJ_BULK_INITIAL_LOAD_ACK_001: {
    code: 'INV_ADJ_BULK_INITIAL_LOAD_ACK_001',
    httpStatus: 400,
    devMessage:
      'Este ajuste crea productos nuevos: debes confirmar que es una carga inicial.',
  },
  INV_BULK_001: {
    code: 'INV_BULK_001',
    httpStatus: 400,
    devMessage: 'Empty file or no valid data',
  },
  INV_BULK_002: {
    code: 'INV_BULK_002',
    httpStatus: 400,
    devMessage: 'Bulk upload batch size exceeded (max 10000)',
  },
  INV_LOCATION_NOT_IN_STORE: {
    code: 'INV_LOCATION_NOT_IN_STORE',
    httpStatus: 403,
    devMessage:
      'Inventory location does not belong to the current store (independent inventory_mode)',
  },
  INV_LOCATION_NOT_IN_ORG: {
    code: 'INV_LOCATION_NOT_IN_ORG',
    httpStatus: 403,
    devMessage:
      'Inventory location does not belong to the current organization',
  },
  INV_DEFAULT_LOCATION_DELETE_BLOCKED: {
    code: 'INV_DEFAULT_LOCATION_DELETE_BLOCKED',
    httpStatus: 409,
    devMessage: 'Cannot delete a location that is set as store default',
  },
  INV_NO_DEFAULT_LOCATION: {
    code: 'INV_NO_DEFAULT_LOCATION',
    httpStatus: 409,
    devMessage:
      'Store has no default inventory location configured; cannot infer location_id',
  },
  INV_SESSION_CLOSED: {
    code: 'INV_SESSION_CLOSED',
    httpStatus: 409,
    devMessage:
      'Cash register session is not open; cannot resolve sale location from it',
  },
  INV_SESSION_STORE_MISMATCH: {
    code: 'INV_SESSION_STORE_MISMATCH',
    httpStatus: 403,
    devMessage: 'Cash register session does not belong to the current store',
  },
  INV_CROSS_STORE_TRANSFER_FORBIDDEN: {
    code: 'INV_CROSS_STORE_TRANSFER_FORBIDDEN',
    httpStatus: 403,
    devMessage:
      'Cross-store transfers are not allowed in independent inventory mode',
  },
  INV_CROSS_STORE_TRANSFER_PERMISSION: {
    code: 'INV_CROSS_STORE_TRANSFER_PERMISSION',
    httpStatus: 403,
    devMessage:
      'User lacks permission to create/approve cross-store inventory transfers',
  },
  INV_MODE_CHANGE_BLOCKED_BY_TRANSFERS: {
    code: 'INV_MODE_CHANGE_BLOCKED_BY_TRANSFERS',
    httpStatus: 409,
    devMessage:
      'No se puede cambiar a modo independent con transferencias cross-store abiertas',
  },
  INV_MODE_CHANGE_BLOCKED_BY_ORPHAN_LOCATIONS: {
    code: 'INV_MODE_CHANGE_BLOCKED_BY_ORPHAN_LOCATIONS',
    httpStatus: 409,
    devMessage:
      'No se puede cambiar a modo independent con bodegas org-wide (store_id=null) sin asignar a tienda',
  },
  INV_TRANSFER_VALIDATE_001: {
    code: 'INV_TRANSFER_VALIDATE_001',
    httpStatus: 400,
    devMessage: 'Source and destination locations must be different',
  },
  INV_TRANSFER_STOCK_001: {
    code: 'INV_TRANSFER_STOCK_001',
    httpStatus: 400,
    devMessage: 'Insufficient stock at source location for one or more items',
  },
  INV_TRANSFER_STATUS_001: {
    code: 'INV_TRANSFER_STATUS_001',
    httpStatus: 400,
    devMessage: 'Invalid transfer state transition',
  },
  INV_TRANSFER_FIND_001: {
    code: 'INV_TRANSFER_FIND_001',
    httpStatus: 404,
    devMessage: 'Stock transfer not found',
  },
  INV_TRANSFER_EXTERNAL_REQUIRES_DISPATCH_NOTE: {
    code: 'INV_TRANSFER_EXTERNAL_REQUIRES_DISPATCH_NOTE',
    httpStatus: 400,
    devMessage:
      'External destination transfers require remisiones (with_dispatch_notes)',
  },
  INV_TRANSFER_QUICK_EXTERNAL_FORBIDDEN: {
    code: 'INV_TRANSFER_QUICK_EXTERNAL_FORBIDDEN',
    httpStatus: 400,
    devMessage:
      'Quick stock movements only run between own warehouses, not to external destinations',
  },
  INV_TRANSFER_NOT_DISPATCHED: {
    code: 'INV_TRANSFER_NOT_DISPATCHED',
    httpStatus: 400,
    devMessage: 'Stock transfer has not been dispatched yet',
  },
  INV_TRANSFER_LOSS_NOT_DUE: {
    code: 'INV_TRANSFER_LOSS_NOT_DUE',
    httpStatus: 400,
    devMessage:
      'The loss can only be closed after the expected delivery date',
  },
  INV_TRANSFER_LOSS_REASON_REQUIRED: {
    code: 'INV_TRANSFER_LOSS_REASON_REQUIRED',
    httpStatus: 400,
    devMessage: 'A reason is required to close the pending balance as a loss',
  },

  // Serial number tracking (QUI-431)
  SERIAL_REQUIRED_001: {
    code: 'SERIAL_REQUIRED_001',
    httpStatus: 400,
    devMessage:
      'This product requires serial numbers; the provided serials do not match the requested quantity',
  },
  SERIAL_PARITY_001: {
    code: 'SERIAL_PARITY_001',
    httpStatus: 409,
    devMessage:
      'Serial number parity violation: in-stock serial count does not match stock on hand for this product/location',
  },
  SERIAL_DUP_001: {
    code: 'SERIAL_DUP_001',
    httpStatus: 409,
    devMessage:
      'Serial number already committed to this document type (duplicate sale detected)',
  },
  SERIAL_DELETE_BLOCKED_409: {
    code: 'SERIAL_DELETE_BLOCKED_409',
    httpStatus: 409,
    devMessage:
      'Cannot delete this serial: it is not in_stock or it is already linked to a sales/dispatch document',
  },

  // Cash Registers
  CR_FIND_001: {
    code: 'CR_FIND_001',
    httpStatus: 404,
    devMessage: 'Cash register not found',
  },
  CR_DUP_001: {
    code: 'CR_DUP_001',
    httpStatus: 409,
    devMessage: 'A cash register with this code already exists',
  },

  // Customers
  CUST_FIND_001: {
    code: 'CUST_FIND_001',
    httpStatus: 404,
    devMessage: 'Customer not found',
  },
  CUST_PRICE_TIER_001: {
    code: 'CUST_PRICE_TIER_001',
    httpStatus: 400,
    devMessage:
      'The price tier does not exist in this store or is not a customer tier',
  },
  CUST_CREATE_001: {
    code: 'CUST_CREATE_001',
    httpStatus: 400,
    devMessage: 'Error creating customer',
  },
  CUST_VALIDATE_001: {
    code: 'CUST_VALIDATE_001',
    httpStatus: 400,
    devMessage: 'Customer validation failed',
  },
  CUST_PERM_001: {
    code: 'CUST_PERM_001',
    httpStatus: 403,
    devMessage: 'Access denied to customer',
  },
  // QUI-1255 — the shared «Consumidor final» record (DIAN 222222222222) is not
  // edited from the POS quick edit: it is the same record for every sale.
  CUST_GENERIC_READONLY_001: {
    code: 'CUST_GENERIC_READONLY_001',
    httpStatus: 409,
    devMessage:
      'The shared final consumer customer cannot be edited from the POS quick edit',
  },
  CUST_GENERIC_DOCUMENT_001: {
    code: 'CUST_GENERIC_DOCUMENT_001',
    httpStatus: 400,
    devMessage:
      'A real customer cannot take the shared final consumer document (222222222222) from the POS quick edit',
  },
  CUST_BULK_001: {
    code: 'CUST_BULK_001',
    httpStatus: 400,
    devMessage: 'Bulk upload batch size exceeded',
  },
  CUST_BULK_002: {
    code: 'CUST_BULK_002',
    httpStatus: 400,
    devMessage: 'Bulk upload row validation failed',
  },
  CUST_BULK_003: {
    code: 'CUST_BULK_003',
    httpStatus: 409,
    devMessage: 'Duplicate email in bulk upload batch',
  },
  CUST_BULK_004: {
    code: 'CUST_BULK_004',
    httpStatus: 400,
    devMessage: 'Store context required for bulk upload',
  },
  // QUI-728 — DIAN Anexo Técnico 19 customer fiscal data: reason-social,
  // NIT DV, and RUT responsabilidad validation. Surfaced explicitly so the
  // frontend can map these to inline form errors without leaking a Prisma
  // P2002 / generic 400.
  CUSTOMER_LEGAL_NAME_REQUIRED: {
    code: 'CUSTOMER_LEGAL_NAME_REQUIRED',
    httpStatus: 400,
    devMessage:
      'La razón social es obligatoria cuando el tipo de persona es JURIDICA',
  },
  CUSTOMER_NIT_DV_MISMATCH: {
    code: 'CUSTOMER_NIT_DV_MISMATCH',
    httpStatus: 400,
    devMessage: 'El dígito de verificación no corresponde al NIT digitado',
  },
  CUSTOMER_INVALID_FISCAL_RESPONSIBILITY: {
    code: 'CUSTOMER_INVALID_FISCAL_RESPONSIBILITY',
    httpStatus: 400,
    devMessage: 'fiscal_responsibilities contiene códigos fuera del catálogo RUT',
  },

  // Shipping
  SHIP_FIND_001: {
    code: 'SHIP_FIND_001',
    httpStatus: 404,
    devMessage: 'Shipping method not found',
  },
  SHIP_CREATE_001: {
    code: 'SHIP_CREATE_001',
    httpStatus: 400,
    devMessage: 'Error creating shipping method',
  },
  SHIP_VALIDATE_001: {
    code: 'SHIP_VALIDATE_001',
    httpStatus: 400,
    devMessage: 'Shipping validation failed',
  },
  SHIP_PERM_001: {
    code: 'SHIP_PERM_001',
    httpStatus: 403,
    devMessage: 'Access denied to shipping',
  },

  // Categories & Brands
  CAT_FIND_001: {
    code: 'CAT_FIND_001',
    httpStatus: 404,
    devMessage: 'Category not found',
  },
  CAT_DELETE_HAS_PRODUCTS: {
    code: 'CAT_DELETE_HAS_PRODUCTS',
    httpStatus: 409,
    devMessage: 'Category has assigned products',
  },
  BRAND_FIND_001: {
    code: 'BRAND_FIND_001',
    httpStatus: 404,
    devMessage: 'Brand not found',
  },
  BRAND_DELETE_HAS_PRODUCTS: {
    code: 'BRAND_DELETE_HAS_PRODUCTS',
    httpStatus: 409,
    devMessage: 'Brand has assigned products',
  },
  SUPPLIER_FIND_001: {
    code: 'SUPPLIER_FIND_001',
    httpStatus: 404,
    devMessage: 'Supplier not found',
  },
  SUPPLIER_ARCHIVE_HAS_OPEN_DOCUMENTS: {
    code: 'SUPPLIER_ARCHIVE_HAS_OPEN_DOCUMENTS',
    httpStatus: 409,
    devMessage:
      'Supplier has open purchase orders, payables or dispatch notes',
  },
  SUPPLIER_STATE_INVALID_TRANSITION: {
    code: 'SUPPLIER_STATE_INVALID_TRANSITION',
    httpStatus: 400,
    devMessage:
      'Supplier state transition not allowed; archiving goes through DELETE',
  },
  CAT_NAME_EXISTS_001: {
    code: 'CAT_NAME_EXISTS_001',
    httpStatus: 409,
    devMessage: 'Category name/slug already exists in this store',
  },
  BRAND_NAME_EXISTS_001: {
    code: 'BRAND_NAME_EXISTS_001',
    httpStatus: 409,
    devMessage: 'Brand name/slug already exists in this store',
  },

  // Media uploads (shared)
  MEDIA_FILE_REQUIRED_001: {
    code: 'MEDIA_FILE_REQUIRED_001',
    httpStatus: 400,
    devMessage: 'File is required',
  },
  MEDIA_FILE_TYPE_001: {
    code: 'MEDIA_FILE_TYPE_001',
    httpStatus: 400,
    devMessage: 'Only image files are allowed',
  },
  MEDIA_UPLOAD_FAILED_001: {
    code: 'MEDIA_UPLOAD_FAILED_001',
    httpStatus: 400,
    devMessage: 'Error uploading file',
  },

  // Refunds
  REF_FIND_001: {
    code: 'REF_FIND_001',
    httpStatus: 404,
    devMessage: 'Refund not found',
  },
  REF_CREATE_001: {
    code: 'REF_CREATE_001',
    httpStatus: 400,
    devMessage: 'Error creating refund',
  },
  REF_VALIDATE_001: {
    code: 'REF_VALIDATE_001',
    httpStatus: 400,
    devMessage: 'Refund validation failed',
  },
  REF_ORDER_EFFECT_SPLIT_001: {
    code: 'REF_ORDER_EFFECT_SPLIT_001',
    httpStatus: 409,
    devMessage: 'La cuenta está dividida. Devuelve los productos en vez de solo dinero.',
  },
  REF_ORDER_EFFECT_DISCOUNT_001: {
    code: 'REF_ORDER_EFFECT_DISCOUNT_001',
    httpStatus: 409,
    devMessage:
      'El descuento no puede pasar del valor de los productos. Baja el valor o deja que el cliente lo siga debiendo.',
  },
  REF_ORDER_EFFECT_PRODUCTS_001: {
    code: 'REF_ORDER_EFFECT_PRODUCTS_001',
    httpStatus: 409,
    devMessage:
      'Lo devuelto pasa del valor de los productos, y el descuento no cubre el envío ni la propina. El cliente lo sigue debiendo.',
  },
  REF_ORDER_EFFECT_NO_DEBT_001: {
    code: 'REF_ORDER_EFFECT_NO_DEBT_001',
    httpStatus: 409,
    devMessage: 'Esta devolución no dejó nada por cobrar.',
  },
  REF_ORDER_EFFECT_PAID_001: {
    code: 'REF_ORDER_EFFECT_PAID_001',
    httpStatus: 409,
    devMessage: 'Después de esta devolución entró otro pago, y ese pago cubre primero lo devuelto. Ya no se puede dejar como descuento.',
  },
  REF_ORDER_EFFECT_CHARGING_001: {
    code: 'REF_ORDER_EFFECT_CHARGING_001',
    httpStatus: 409,
    devMessage: 'Hay un pago en curso por este valor. Espera a que termine o anúlalo.',
  },
  REF_ORDER_EFFECT_TABLE_001: {
    code: 'REF_ORDER_EFFECT_TABLE_001',
    httpStatus: 409,
    devMessage:
      'La mesa sigue abierta y al cobrarla se perdería el descuento. Ciérrala primero o deja que el cliente lo siga debiendo.',
  },
  REF_ORDER_EFFECT_CHANGED_001: {
    code: 'REF_ORDER_EFFECT_CHANGED_001',
    httpStatus: 409,
    devMessage: 'El pedido cambió mientras lo revisabas. Mira cómo queda e intenta otra vez.',
  },
  RET_DECISION_STOCK_001: {
    code: 'RET_DECISION_STOCK_001',
    httpStatus: 409,
    devMessage: 'No hay existencias para reponer. Elige otra opción o repónlo cuando llegue.',
  },
  // QUI-1398 — intereses de una venta a crédito devuelta: siempre decide una persona.
  REFUND_INTEREST_DECISION_001: {
    code: 'REFUND_INTEREST_DECISION_001',
    httpStatus: 409,
    devMessage:
      'Esta venta a crédito tiene intereses. Elige qué hacemos con ellos antes de devolver los productos.',
  },
  REFUND_INTEREST_CHANGED_001: {
    code: 'REFUND_INTEREST_CHANGED_001',
    httpStatus: 409,
    devMessage:
      'Los intereses de esta venta cambiaron mientras la revisabas. Mira los valores nuevos y confirma otra vez.',
  },
  REFUND_INTEREST_USE_RETURNS_001: {
    code: 'REFUND_INTEREST_USE_RETURNS_001',
    httpStatus: 409,
    devMessage:
      'Esta venta a crédito tiene intereses y así no se puede elegir qué hacer con ellos. En el detalle de la orden usa «Devolver», elige los productos y devuelve todo su dinero, no una parte.',
  },
  RET_DECISION_CHANGED_001: {
    code: 'RET_DECISION_CHANGED_001',
    httpStatus: 409,
    devMessage: 'El pedido cambió mientras lo revisabas. Mira cómo quedó e intenta otra vez.',
  },
  RET_DECISION_QUANTITY_001: {
    code: 'RET_DECISION_QUANTITY_001',
    httpStatus: 409,
    devMessage: 'No quedan tantas unidades por decidir de este producto.',
  },
  RET_DECISION_ALREADY_BACK_001: {
    code: 'RET_DECISION_ALREADY_BACK_001',
    httpStatus: 409,
    devMessage: 'Estas unidades ya volvieron a la tienda. Elige «No volvió» para no sumarlas dos veces.',
  },
  RET_DECISION_NOT_DELIVERED_001: {
    code: 'RET_DECISION_NOT_DELIVERED_001',
    httpStatus: 409,
    devMessage: 'Este producto todavía no se ha entregado: solo se puede devolver su dinero.',
  },
  RET_DECISION_PENDING_001: {
    code: 'RET_DECISION_PENDING_001',
    httpStatus: 409,
    devMessage: 'Esta reposición ya no está pendiente.',
  },
  RET_DECISION_SERIAL_001: {
    code: 'RET_DECISION_SERIAL_001',
    httpStatus: 400,
    devMessage: 'Elige los seriales.',
  },
  REF_PAYOUT_REQUIRED_001: {
    code: 'REF_PAYOUT_REQUIRED_001',
    httpStatus: 400,
    devMessage: 'Completed manual refund requires payout reference and channel',
  },
  REF_RESOLUTION_CONFLICT_001: {
    code: 'REF_RESOLUTION_CONFLICT_001',
    httpStatus: 409,
    devMessage: 'Refund resolution conflicts with its current state or payout reference',
  },
  REFUND_ALLOCATION_MISMATCH: {
    code: 'REFUND_ALLOCATION_MISMATCH',
    httpStatus: 409,
    devMessage:
      'Refund amount cannot be fully allocated across the order payments (remaining capacity is lower than the refund)',
  },
  // QUI-1287 — venta con un abono a crédito en línea, o con un pago en línea y otros métodos.
  REFUND_ORIGINAL_MIXED_ONLINE_001: {
    code: 'REFUND_ORIGINAL_MIXED_ONLINE_001',
    httpStatus: 409,
    devMessage:
      'Esta venta tiene un pago en línea que «Pago original» no puede devolver. Elige efectivo, transferencia o billetera del cliente.',
  },
  // QUI-1359 — devolución por «Pago original» a través de la pasarela.
  REFUND_GATEWAY_FULL_ONLY_001: {
    code: 'REFUND_GATEWAY_FULL_ONLY_001',
    httpStatus: 409,
    devMessage:
      'Wompi solo devuelve el pago completo. Para devolver una parte, elige efectivo, transferencia o billetera del cliente.',
  },
  REFUND_ADDI_ONCE_001: {
    code: 'REFUND_ADDI_ONCE_001',
    httpStatus: 409,
    devMessage:
      'Este pago ya tuvo una devolución y Addi solo recibe una por compra. La siguiente se gestiona directamente con Addi (soporte_aliados@addi.com), o elige efectivo, transferencia o billetera del cliente.',
  },
  REFUND_GATEWAY_CARD_ONLY_001: {
    code: 'REFUND_GATEWAY_CARD_ONLY_001',
    httpStatus: 409,
    devMessage:
      'Wompi solo devuelve pagos hechos con tarjeta. Elige efectivo, transferencia o billetera del cliente.',
  },
  REFUND_GATEWAY_NOT_FOUND_001: {
    code: 'REFUND_GATEWAY_NOT_FOUND_001',
    httpStatus: 409,
    devMessage:
      'No encontramos este pago en la pasarela, así que no se le puede pedir la devolución. Elige efectivo, transferencia o billetera del cliente.',
  },
  REFUND_GATEWAY_REJECTED_001: {
    code: 'REFUND_GATEWAY_REJECTED_001',
    httpStatus: 409,
    devMessage:
      'La pasarela no aceptó la devolución. El pago sigue vigente: puedes reintentar o elegir efectivo, transferencia o billetera del cliente.',
  },
  REFUND_CANCELLED_REJECTED_001: {
    code: 'REFUND_CANCELLED_REJECTED_001',
    httpStatus: 409,
    devMessage:
      'La pasarela no devolvió el dinero de esta venta cancelada. Puedes pedírselo otra vez, o devolvérselo al cliente por otro medio y usar «Resolver manualmente».',
  },
  REFUND_CANCELLED_UNRETURNED_001: {
    code: 'REFUND_CANCELLED_UNRETURNED_001',
    httpStatus: 409,
    devMessage:
      'Esta venta está cancelada y su dinero sigue sin devolverse, así que no se puede marcar como «Fallido». Devuélveselo al cliente y márcalo como «Completado».',
  },
  REFUND_GATEWAY_IN_PROGRESS_001: {
    code: 'REFUND_GATEWAY_IN_PROGRESS_001',
    httpStatus: 409,
    devMessage:
      'Ya hay una devolución en proceso para esta venta. Actualiza la orden y revísala en el historial de reembolsos.',
  },
  ORD_CANCEL_GATEWAY_REFUND_001: {
    code: 'ORD_CANCEL_GATEWAY_REFUND_001',
    httpStatus: 409,
    devMessage:
      'Esta orden tiene una devolución por la pasarela «En proceso» y no se puede cancelar todavía. Revísala en el historial de reembolsos de la orden: cuando quede «Completado» o «Fallido», podrás continuar.',
  },
  REFUND_GATEWAY_ANSWERING_001: {
    code: 'REFUND_GATEWAY_ANSWERING_001',
    httpStatus: 409,
    devMessage:
      'La pasarela todavía está respondiendo esta devolución. Espera unos minutos, actualiza la orden y revisa cómo quedó.',
  },
  REFUND_GATEWAY_NOT_CLOSED_001: {
    code: 'REFUND_GATEWAY_NOT_CLOSED_001',
    httpStatus: 409,
    devMessage:
      'La devolución ya se pidió a la pasarela, pero no se pudo terminar de registrar en Vendix. No la pidas otra vez: revísala en el historial de reembolsos de la orden y usa «Resolver manualmente».',
  },
  REFUND_GATEWAY_PAYMENT_STATE_001: {
    code: 'REFUND_GATEWAY_PAYMENT_STATE_001',
    httpStatus: 409,
    devMessage:
      '«Pago original» no puede devolver este pago: ya tuvo una devolución o no está confirmado. Elige efectivo, transferencia o billetera del cliente.',
  },
  REFUND_GATEWAY_SERIAL_001: {
    code: 'REFUND_GATEWAY_SERIAL_001',
    httpStatus: 409,
    devMessage:
      'Todavía no se devolvió dinero: un serial de esta venta ya no figura como vendido y no puede volver al inventario. Elige «No devolver» en ese producto o corrige el estado del serial.',
  },
  REFUND_GATEWAY_REVERSED_001: {
    code: 'REFUND_GATEWAY_REVERSED_001',
    httpStatus: 409,
    devMessage:
      'La pasarela ya devolvió este dinero: no se puede marcar como «Fallido». Márcalo como «Completado».',
  },
  REFUND_GATEWAY_UNCHECKED_001: {
    code: 'REFUND_GATEWAY_UNCHECKED_001',
    httpStatus: 409,
    devMessage:
      'No pudimos consultar en la pasarela si este dinero ya salió, así que todavía no se puede marcar como «Fallido». Inténtalo de nuevo en unos minutos. Si ya lo devolviste por otro medio, márcalo como «Completado» con ese canal.',
  },
  REFUND_GATEWAY_STILL_APPROVED_001: {
    code: 'REFUND_GATEWAY_STILL_APPROVED_001',
    httpStatus: 409,
    devMessage:
      'Wompi responde que este pago sigue aprobado: todavía no ha devuelto el dinero, así que no se puede completar por «Pasarela de pago». Si ya lo devolviste por otro medio, elige ese canal. Si no, márcalo como «Fallido» y vuelve a intentarlo.',
  },
  REFUND_GATEWAY_STILL_APPROVED_002: {
    code: 'REFUND_GATEWAY_STILL_APPROVED_002',
    httpStatus: 409,
    devMessage:
      'Wompi responde que este pago sigue aprobado: no ha devuelto el dinero, así que no se puede completar por «Pasarela de pago». Devuélveselo al cliente por otro medio y elige ese canal, o anúlalo en Wompi y vuelve a completarlo.',
  },
  REFUND_GATEWAY_WAIT_001: {
    code: 'REFUND_GATEWAY_WAIT_001',
    httpStatus: 409,
    devMessage:
      'Wompi todavía puede confirmar esta devolución. Espera antes de marcarla como «Fallido» o de completarla por otro medio: si Wompi la confirma después, el cliente recibiría el dinero dos veces.',
  },
  REFUND_PAYMENT_VOIDED_001: {
    code: 'REFUND_PAYMENT_VOIDED_001',
    httpStatus: 409,
    devMessage:
      'Wompi avisó que ya le devolvió al cliente un pago de esta venta. Si lo reembolsas por otro medio, puede recibir el dinero dos veces. Revísalo en Wompi y confirma en el resumen del reembolso que quieres continuar.',
  },
  REFUND_GATEWAY_CHANNEL_001: {
    code: 'REFUND_GATEWAY_CHANNEL_001',
    httpStatus: 409,
    devMessage:
      'La pasarela ya devolvió este dinero: complétalo con el canal «Pasarela de pago».',
  },
  REF_TAX_BREAKDOWN_MISSING_001: {
    code: 'REF_TAX_BREAKDOWN_MISSING_001',
    httpStatus: 409,
    devMessage: 'Refund tax breakdown cannot be reconstructed safely',
  },

  // Superadmin
  SUP_ADMIN_USER_001: {
    code: 'SUP_ADMIN_USER_001',
    httpStatus: 404,
    devMessage: 'Superadmin user not found',
  },
  SUP_ADMIN_ORG_001: {
    code: 'SUP_ADMIN_ORG_001',
    httpStatus: 404,
    devMessage: 'Superadmin organization not found',
  },
  SUP_ADMIN_ROLE_001: {
    code: 'SUP_ADMIN_ROLE_001',
    httpStatus: 404,
    devMessage: 'Superadmin role not found',
  },
  SUP_ADMIN_ROLE_002: {
    code: 'SUP_ADMIN_ROLE_002',
    httpStatus: 403,
    devMessage:
      'The customer role cannot be assigned from the Super Admin (end customers are not Vendix users)',
  },
  SUP_ADMIN_PERM_001: {
    code: 'SUP_ADMIN_PERM_001',
    httpStatus: 403,
    devMessage: 'Superadmin permission denied',
  },

  // AI Engine
  AI_CONFIG_001: {
    code: 'AI_CONFIG_001',
    httpStatus: 404,
    devMessage: 'AI configuration not found',
  },
  AI_PROVIDER_001: {
    code: 'AI_PROVIDER_001',
    httpStatus: 502,
    devMessage: 'AI provider connection failed',
  },
  AI_PROVIDER_002: {
    code: 'AI_PROVIDER_002',
    httpStatus: 400,
    devMessage: 'No default AI provider configured',
  },
  // QUI-1020: the provider refused for billing (402, insufficient_quota, credit
  // balance too low). 4xx on purpose: the AI job queues treat it as final (a
  // retry never refills the balance) and alert Vendix once.
  AI_PROVIDER_003: {
    code: 'AI_PROVIDER_003',
    httpStatus: 402,
    devMessage: 'AI provider has no credits or quota left',
  },
  // QUI-1020: the provider kept answering 429 after the job's retries. 429 on
  // purpose: the AI job queues retry it like any rate limit before giving up.
  AI_PROVIDER_004: {
    code: 'AI_PROVIDER_004',
    httpStatus: 429,
    devMessage: 'AI provider rate limit kept refusing the request',
  },
  AI_REQUEST_001: {
    code: 'AI_REQUEST_001',
    httpStatus: 500,
    devMessage: 'AI provider request failed',
  },
  // ai-ingest (ia-cargas F1): document-side failures, never retried as a job.
  AI_INGEST_PARSE_FAIL: {
    code: 'AI_INGEST_PARSE_FAIL',
    httpStatus: 422,
    devMessage:
      'AI output did not match the extraction schema even after one repair attempt',
  },
  AI_INGEST_INCOMPLETE: {
    code: 'AI_INGEST_INCOMPLETE',
    httpStatus: 422,
    devMessage:
      'AI output was truncated (finish_reason=length) and the input cannot be split further',
  },
  AI_INGEST_INVALID_FILE: {
    code: 'AI_INGEST_INVALID_FILE',
    httpStatus: 400,
    devMessage: 'Uploaded file is unreadable, empty or of an unsupported type',
  },
  AI_INGEST_TOO_MANY_PAGES: {
    code: 'AI_INGEST_TOO_MANY_PAGES',
    httpStatus: 400,
    devMessage: 'PDF has more pages than the load profile accepts',
  },
  AI_INGEST_UNSUPPORTED_TYPE: {
    code: 'AI_INGEST_UNSUPPORTED_TYPE',
    httpStatus: 400,
    devMessage: 'Image format cannot be decoded on the server (HEIC/HEVC)',
  },
  AI_INGEST_NO_PAGES: {
    code: 'AI_INGEST_NO_PAGES',
    httpStatus: 422,
    devMessage:
      'PDF has no usable native text and none of its pages could be rendered',
  },
  AI_CONFIG_002: {
    code: 'AI_CONFIG_002',
    httpStatus: 409,
    devMessage: 'AI configuration already exists (duplicate provider+model)',
  },
  // QUI-1479: API Keys guardadas del motor de IA.
  AI_KEY_001: {
    code: 'AI_KEY_001',
    httpStatus: 404,
    devMessage: 'Esa clave guardada ya no existe.',
  },
  AI_KEY_002: {
    code: 'AI_KEY_002',
    httpStatus: 503,
    devMessage:
      'La clave no se guardó: a este servidor le falta la llave con la que se protegen las claves. Hay que configurarla antes de guardar.',
  },
  AI_KEY_003: {
    code: 'AI_KEY_003',
    httpStatus: 400,
    devMessage: 'La clave guardada y el modelo son de proveedores distintos.',
  },
  AI_KEY_004: {
    code: 'AI_KEY_004',
    httpStatus: 409,
    devMessage:
      'La clave está en uso. Cámbiala en sus modelos antes de eliminarla.',
  },
  AI_KEY_005: {
    code: 'AI_KEY_005',
    httpStatus: 400,
    devMessage: 'El proveedor rechazó la clave. No se guardó.',
  },
  AI_CONFIG_003: {
    code: 'AI_CONFIG_003',
    httpStatus: 400,
    devMessage:
      'Only a text configuration can be the default provider: the default is ' +
      'global and does not discriminate by model_type, so every application ' +
      'with no explicit config would resolve to a model that cannot serve it',
  },

  // Vexi pipeline voice mode (STT -> chat agent -> TTS). Kept separate from the
  // document scanners' codes because the surfaces fail for different reasons and
  // the client reacts differently: a rejected audio container is a recording
  // problem the user can retry, a scanner rejection is a file choice.
  VEXI_VOICE_NO_AUDIO: {
    code: 'VEXI_VOICE_NO_AUDIO',
    httpStatus: 400,
    devMessage: 'No audio was received for the voice turn',
  },
  VEXI_VOICE_INVALID_AUDIO: {
    code: 'VEXI_VOICE_INVALID_AUDIO',
    httpStatus: 400,
    devMessage:
      'Unsupported audio container — the transcription endpoint sniffs the ' +
      'filename extension to pick a decoder, so an unrecognized container is ' +
      'refused here rather than forwarded',
  },
  VEXI_VOICE_TOO_LARGE: {
    code: 'VEXI_VOICE_TOO_LARGE',
    httpStatus: 413,
    devMessage: 'The voice turn audio exceeds the allowed size',
  },
  VEXI_VOICE_TRANSCRIBE_FAILED: {
    code: 'VEXI_VOICE_TRANSCRIBE_FAILED',
    httpStatus: 502,
    devMessage: 'The transcription provider did not return text',
  },
  // N5: realtime voice is withdrawn from every surface. Only the creation of a
  // NEW session answers this; tool-call and session/close stay alive so a
  // session opened before the deploy still closes and bills.
  VEXI_REALTIME_UNAVAILABLE: {
    code: 'VEXI_REALTIME_UNAVAILABLE',
    httpStatus: 410,
    devMessage:
      'Realtime voice is no longer available for new sessions; use dictation ' +
      'and spoken replies (pipeline voice) instead',
  },
  // Vexi público F2: the customer-facing chat on the store's public apps.
  // Each refusal has its own code because the widget shows a different state.
  VEXI_PUBLIC_DISABLED: {
    code: 'VEXI_PUBLIC_DISABLED',
    httpStatus: 403,
    devMessage: 'Vexi is not published on this store (vexi_public.enabled is not true)',
  },
  VEXI_PUBLIC_UNAVAILABLE: {
    code: 'VEXI_PUBLIC_UNAVAILABLE',
    httpStatus: 503,
    devMessage:
      'The public Vexi agent is missing, inactive or not allowed by the plan; never falls back to an internal agent',
  },
  VEXI_PUBLIC_SESSION_INVALID: {
    code: 'VEXI_PUBLIC_SESSION_INVALID',
    httpStatus: 404,
    devMessage: 'Unknown, expired or foreign public chat session',
  },
  VEXI_PUBLIC_CONSENT_REQUIRED: {
    code: 'VEXI_PUBLIC_CONSENT_REQUIRED',
    httpStatus: 400,
    devMessage: 'The visitor must accept the data-processing notice first',
  },
  VEXI_PUBLIC_RATE_LIMITED: {
    code: 'VEXI_PUBLIC_RATE_LIMITED',
    httpStatus: 429,
    devMessage: 'Too many public chat requests from this visitor',
  },
  VEXI_PUBLIC_DAILY_CAP: {
    code: 'VEXI_PUBLIC_DAILY_CAP',
    httpStatus: 429,
    devMessage: "The store reached today's public chat message cap",
  },
  AI_APP_001: {
    code: 'AI_APP_001',
    httpStatus: 404,
    devMessage: 'AI application not found',
  },
  AI_APP_002: {
    code: 'AI_APP_002',
    httpStatus: 409,
    devMessage: 'AI application key already exists',
  },
  AI_APP_003: {
    code: 'AI_APP_003',
    httpStatus: 400,
    devMessage: 'AI application is disabled',
  },
  // A vision app with a NULL config_id silently falls through to the default
  // text config, which answers without seeing the image. For fiscal scanners a
  // plausible invented value is worse than a failure, so it is refused up front.
  AI_VISION_001: {
    code: 'AI_VISION_001',
    httpStatus: 409,
    devMessage:
      'This scanner has no vision model linked; link one in the AI panel before scanning documents',
  },
  AI_APP_004: {
    code: 'AI_APP_004',
    httpStatus: 429,
    devMessage: 'AI application rate limit exceeded',
  },
  AI_APP_005: {
    code: 'AI_APP_005',
    httpStatus: 400,
    devMessage: 'Config model_type does not match app model_type',
  },
  AI_APP_006: {
    code: 'AI_APP_006',
    httpStatus: 409,
    devMessage: 'System AI application cannot be deleted',
  },
  AI_APP_RETENTION_PROVIDER_REQUIRED: {
    code: 'AI_APP_RETENTION_PROVIDER_REQUIRED',
    httpStatus: 422,
    devMessage:
      'Esta app solo puede usar OpenRouter: es la única configuración que pide no retener las imágenes',
  },

  // AI Queue
  AI_QUEUE_001: {
    code: 'AI_QUEUE_001',
    httpStatus: 500,
    devMessage: 'Failed to enqueue AI job',
  },
  AI_QUEUE_002: {
    code: 'AI_QUEUE_002',
    httpStatus: 404,
    devMessage: 'AI job not found',
  },
  AI_CACHE_001: {
    code: 'AI_CACHE_001',
    httpStatus: 500,
    devMessage: 'AI cache operation failed',
  },

  // AI Logging
  AI_LOG_001: {
    code: 'AI_LOG_001',
    httpStatus: 500,
    devMessage: 'Failed to log AI request',
  },

  // AI Streaming
  AI_STREAM_001: {
    code: 'AI_STREAM_001',
    httpStatus: 400,
    devMessage: 'Streaming not supported by this provider',
  },
  AI_STREAM_002: {
    code: 'AI_STREAM_002',
    httpStatus: 500,
    devMessage: 'AI streaming failed',
  },

  // AI Chat
  AI_CHAT_001: {
    code: 'AI_CHAT_001',
    httpStatus: 404,
    devMessage: 'AI conversation not found',
  },
  AI_CHAT_002: {
    code: 'AI_CHAT_002',
    httpStatus: 400,
    devMessage: 'Conversation is archived',
  },
  AI_CHAT_003: {
    code: 'AI_CHAT_003',
    httpStatus: 403,
    devMessage: 'Not authorized to access this conversation',
  },
  AI_CHAT_004: {
    code: 'AI_CHAT_004',
    httpStatus: 400,
    devMessage: 'Message content is required',
  },
  AI_CHAT_005: {
    code: 'AI_CHAT_005',
    httpStatus: 409,
    devMessage:
      'Conversation has a running or pending task; stop it before deleting',
  },
  AI_CHAT_006: {
    code: 'AI_CHAT_006',
    httpStatus: 404,
    devMessage: 'Follow-up suggestion not found in this conversation',
  },
  AI_CHAT_007: {
    code: 'AI_CHAT_007',
    httpStatus: 409,
    devMessage: 'Follow-up suggestion was already dismissed',
  },
  AI_CHAT_008: {
    code: 'AI_CHAT_008',
    httpStatus: 409,
    devMessage: 'Another turn is still running in this conversation',
  },
  AI_CHAT_009: {
    code: 'AI_CHAT_009',
    httpStatus: 409,
    devMessage: 'The turn was interrupted before finishing (process restart)',
  },

  // Vex store memory (F4 T31)
  AI_MEMORY_LIMIT_001: {
    code: 'AI_MEMORY_LIMIT_001',
    httpStatus: 409,
    devMessage:
      'La memoria de la tienda llegó a su tope (40 recuerdos o 2000 caracteres contando la clave de cada uno). Edita o borra uno antes de agregar otro.',
  },
  AI_MEMORY_FORBIDDEN_001: {
    code: 'AI_MEMORY_FORBIDDEN_001',
    httpStatus: 422,
    devMessage:
      'No guardo contraseñas, datos de pago ni documentos de identidad en la memoria.',
  },
  AI_MEMORY_NOT_FOUND_001: {
    code: 'AI_MEMORY_NOT_FOUND_001',
    httpStatus: 404,
    devMessage: 'El recuerdo no existe en la memoria de esta tienda.',
  },

  // Invoicing
  INVOICING_FIND_001: {
    code: 'INVOICING_FIND_001',
    httpStatus: 404,
    devMessage: 'Invoice not found',
  },
  INVOICING_PDF_001: {
    code: 'INVOICING_PDF_001',
    httpStatus: 404,
    devMessage: 'La factura todavía no tiene PDF generado.',
  },
  INVOICING_FIND_002: {
    code: 'INVOICING_FIND_002',
    httpStatus: 404,
    devMessage: 'Invoice resolution not found',
  },
  INVOICING_FIND_003: {
    code: 'INVOICING_FIND_003',
    httpStatus: 404,
    devMessage: 'Order not found',
  },
  INVOICING_FIND_004: {
    code: 'INVOICING_FIND_004',
    httpStatus: 404,
    devMessage: 'Sales order not found',
  },
  INVOICING_CREATE_001: {
    code: 'INVOICING_CREATE_001',
    httpStatus: 400,
    devMessage: 'Error creating invoice',
  },
  /**
   * El documento de origen YA TIENE una factura viva.
   *
   * 409 y no 400: la petición está bien formada, lo que está mal es el estado
   * del recurso. El cliente no tiene nada que corregir en el cuerpo — tiene que
   * mirar la factura que ya existe.
   *
   * Existe porque `createFromOrder` / `createFromSalesOrder` NO tenían guarda:
   * iban derecho a `generateNextNumber()`, que toma el consecutivo autorizado
   * bajo `pg_advisory_xact_lock` e incrementa `current_number` en el acto. Dos
   * clics en «Emitir factura electrónica» —o un botón que nunca se esconde
   * porque su predicado leía un campo que la proyección no trae— quemaban
   * numeración autorizada de la DIAN por cada intento, y esa numeración no se
   * recupera.
   *
   * `details.invoice_id` / `details.invoice_number` viajan para que la UI pueda
   * enlazar la factura existente en vez de dejar al usuario en un callejón.
   */
  INVOICING_CREATE_002: {
    code: 'INVOICING_CREATE_002',
    httpStatus: 409,
    devMessage: 'Source document already has a live invoice',
  },
  /**
   * El pedido de venta no puede facturarse porque no lleva desglose de
   * impuestos.
   *
   * `sales_order_items` no tiene columna de impuesto ni tabla hermana
   * equivalente a `order_item_taxes`, y `products` no enlaza una `tax_rates`.
   * La ruta emitía todas las líneas con `tax = 0`: una factura con IVA cero,
   * `ValImp1` incorrecto DENTRO del hash CUFE —que la DIAN recomputa desde el
   * XML— y rechazo por la regla aritmética, después de haber quemado el
   * consecutivo.
   *
   * Se rechaza ANTES de tomar numeración. Cuando exista el módulo de pedidos de
   * venta con su desglose tributario, esta guarda se retira.
   */
  INVOICING_CREATE_003: {
    code: 'INVOICING_CREATE_003',
    httpStatus: 422,
    devMessage: 'Sales orders carry no tax breakdown; cannot be invoiced',
  },
  /**
   * QUI-1161 — la orden no tiene NADA que facturar: todas sus líneas vigentes
   * quedan en $0 sin impuesto (cortesía, servicio de estación sin tarifa,
   * cupón del 100 %) y no hay envío cobrado. La DIAN rechaza una línea en cero
   * sin precio de referencia (FAW01), así que el documento no se crea y no se
   * gasta consecutivo. No es un fallo de la venta: la orden sigue cobrada y
   * sus líneas siguen en el ticket y el detalle.
   */
  INVOICING_CREATE_004: {
    code: 'INVOICING_CREATE_004',
    httpStatus: 422,
    devMessage:
      'Order has nothing to invoice: every line is zero-valued and untaxed; no document created, no consecutive used',
  },
  /**
   * Factura de venta CREADA A MANO sin correo del adquiriente.
   *
   * El correo es el destino del `AttachedDocument` que la norma obliga a
   * entregar: una factura nominativa sin él se emite ante la DIAN pero el
   * cliente nunca la recibe. Sólo lo exigen los puntos de entrada manuales
   * (`POST store/invoicing`, `POST superadmin/.../sales-invoices` y
   * `POST superadmin/subscriptions/fiscal/invoices`); los flujos automáticos
   * (POS, desde orden, cuenta, pedido, contrato, SaaS) NO pasan por esta
   * compuerta. Consumidor final (`222222222222` o venta sin adquiriente
   * declarado) queda exento. Se lanza ANTES de numerar o escribir.
   */
  INVOICING_ACQUIRER_EMAIL_REQUIRED: {
    code: 'INVOICING_ACQUIRER_EMAIL_REQUIRED',
    httpStatus: 400,
    devMessage:
      'El correo del adquiriente es obligatorio para crear una factura electrónica manual.',
  },
  /**
   * El correo efectivo del adquiriente (el del formulario, o el heredado de la
   * ficha del cliente / tenant) no tiene forma de correo. Mismo alcance que
   * `INVOICING_ACQUIRER_EMAIL_REQUIRED`.
   */
  INVOICING_ACQUIRER_EMAIL_INVALID: {
    code: 'INVOICING_ACQUIRER_EMAIL_INVALID',
    httpStatus: 400,
    devMessage:
      'El correo del adquiriente no es un correo válido (ej. cliente@dominio.com).',
  },
  /**
   * El área fiscal «invoicing» está inactiva para el tenant.
   *
   * Las dos compuertas de abajo lanzaban `ForbiddenException` a secas. Un 403
   * sin `error_code` deja a `parseApiError` sin nada que mapear —devuelve
   * `DEFAULT_ERROR_MESSAGE`— y el mensaje en español que el backend ya había
   * escrito no llegaba nunca a la pantalla: el comerciante veía «Ocurrió un
   * error» en lugar de «completa el set de pruebas y activa producción».
   *
   * Es el defecto §C.1 #6 del plan, aplicado a la puerta que MÁS se dispara.
   */
  INVOICING_AREA_001: {
    code: 'INVOICING_AREA_001',
    httpStatus: 403,
    devMessage: 'Fiscal area "invoicing" is inactive for this tenant',
  },
  /**
   * El tenant configuró facturación electrónica pero su habilitación no está
   * viva (ambiente ≠ producción o `enablement_status` ≠ `enabled`).
   *
   * Separado de `INVOICING_AREA_001` porque la acción correctiva es distinta:
   * allá se activa el área fiscal, acá se termina el set de pruebas ante la
   * DIAN. Un solo código obligaría a un mensaje que no sirve para ninguno.
   */
  /**
   * F5-R8 (Q6 = A): the invoicing area was activated with pending items and
   * one of them still blocks emission. Nothing goes to the DIAN until it is
   * completed; `details.pending` lists what is missing.
   */
  INVOICING_PENDING_001: {
    code: 'INVOICING_PENDING_001',
    httpStatus: 403,
    devMessage:
      'Electronic emission is held until the pending fiscal setup items are completed',
    suggested_action: {
      label: 'Ver qué falta',
      route: '/admin/fiscal',
    },
  },
  INVOICING_ENABLEMENT_001: {
    code: 'INVOICING_ENABLEMENT_001',
    httpStatus: 403,
    devMessage: 'DIAN enablement is not live (production + enabled) yet',
  },
  INVOICING_DOCUMENT_TYPE_UNSUPPORTED_V1: {
    code: 'INVOICING_DOCUMENT_TYPE_UNSUPPORTED_V1',
    httpStatus: 501,
    devMessage: 'Document type not supported in V1 of the platform invoicing MVP',
  },
  INVOICING_TRANSITION_001: {
    code: 'INVOICING_TRANSITION_001',
    httpStatus: 409,
    devMessage: 'Cannot cancel a transmission in its current state',
  },
  PDF_NOT_READY: {
    code: 'PDF_NOT_READY',
    httpStatus: 503,
    devMessage: 'PDF generation pipeline not yet wired (phase B.5)',
  },
  INVOICING_PLATFORM_READINESS_001: {
    code: 'INVOICING_PLATFORM_READINESS_001',
    httpStatus: 409,
    devMessage: 'Platform invoice transmission has no fiscal number assigned',
  },
  INVOICING_PLATFORM_READINESS_002: {
    code: 'INVOICING_PLATFORM_READINESS_002',
    httpStatus: 409,
    devMessage: 'Platform invoice not yet emitted to DIAN (no CUFE)',
  },
  INVOICING_VALIDATE_001: {
    code: 'INVOICING_VALIDATE_001',
    httpStatus: 400,
    devMessage: 'Invoice validation failed',
  },
  /**
   * Adquiriente nominativo (tiene número Y nombre) sin tipo de identificación
   * declarado. Antes se completaba con 'CC' en silencio en
   * `acquirer-rail.resolver.ts` (persistencia) y `dian-direct.provider.ts`
   * (emisión) — así se transmitió a la DIAN una Cédula de Ciudadanía para un
   * NIT real (incidente Óptica Panorama SAS / Pollo Árabe). Ahora bloquea
   * ANTES de tomar el consecutivo en vez de inventar el tipo.
   */
  INVOICING_ACQUIRER_DOCUMENT_TYPE_REQUIRED: {
    code: 'INVOICING_ACQUIRER_DOCUMENT_TYPE_REQUIRED',
    httpStatus: 400,
    devMessage:
      'Nominative acquirer (has document number and name) without a declared document type',
  },
  INVOICING_ORDER_UNPAID_001: {
    code: 'INVOICING_ORDER_UNPAID_001',
    httpStatus: 409,
    devMessage:
      'La orden tiene saldo pendiente; registra el pago antes de emitir la factura, o márcala como venta a crédito.',
  },
  // QUI-1261: el borrador trae unidades que la orden ya reembolsó o canceló. Se
  // juzga antes de numerar.
  INVOICING_ORDER_REFUNDED_LINES_001: {
    code: 'INVOICING_ORDER_REFUNDED_LINES_001',
    httpStatus: 409,
    devMessage:
      'La factura en borrador todavía incluye productos que ya se reembolsaron o cancelaron. Abre la factura, pulsa «Cancelar» y vuelve a facturar desde la orden: saldrá solo con lo que el cliente conserva. No se usó ningún número nuevo.',
  },
  // Facturar a crédito una orden sin cobrar: el `credit` del cuerpo del emit
  // no se puede honrar. 409 (estado de la orden) salvo la fecha, que es 400.
  INVOICING_CREDIT_CUSTOMER_REQUIRED_001: {
    code: 'INVOICING_CREDIT_CUSTOMER_REQUIRED_001',
    httpStatus: 409,
    devMessage: 'Asigna un cliente identificado para facturar a crédito.',
  },
  INVOICING_CREDIT_PARTIAL_PAYMENT_001: {
    code: 'INVOICING_CREDIT_PARTIAL_PAYMENT_001',
    httpStatus: 409,
    devMessage:
      'La orden tiene abonos; registra el saldo o anula los abonos para facturar a crédito.',
  },
  INVOICING_CREDIT_ORDER_STATE_001: {
    code: 'INVOICING_CREDIT_ORDER_STATE_001',
    httpStatus: 409,
    devMessage: 'La orden está cancelada o reembolsada y no se puede facturar a crédito.',
  },
  INVOICING_CREDIT_DUE_DATE_001: {
    code: 'INVOICING_CREDIT_DUE_DATE_001',
    httpStatus: 400,
    devMessage: 'La fecha de vencimiento no puede ser anterior a hoy.',
  },
  // Facturación masiva de órdenes: el titular resuelto al ejecutar ya no es el
  // que se mostró en la vista previa.
  INVOICING_BULK_HOLDER_CHANGED_001: {
    code: 'INVOICING_BULK_HOLDER_CHANGED_001',
    httpStatus: 409,
    devMessage: 'El titular cambió desde la vista previa; vuelve a revisar.',
  },
  // Lease por orden (Redis): otra operación (facturación, transición, ruta)
  // ya la está procesando.
  ORDERS_BULK_LOCKED_001: {
    code: 'ORDERS_BULK_LOCKED_001',
    httpStatus: 409,
    devMessage:
      'Esta orden se está procesando en otra operación; inténtalo cuando termine.',
  },
  INVOICING_BULK_HOLDER_INCOMPLETE_001: {
    code: 'INVOICING_BULK_HOLDER_INCOMPLETE_001',
    httpStatus: 409,
    devMessage:
      'El cliente de la orden no tiene datos suficientes para una factura nominativa.',
  },
  INVOICING_BULK_EMISSION_FAILED_001: {
    code: 'INVOICING_BULK_EMISSION_FAILED_001',
    httpStatus: 422,
    devMessage: 'La emisión de la factura no se completó.',
  },
  // Facturar una orden cuyo cliente (o datos de invitado) no alcanza para una
  // factura nominativa: la factura saldría a Consumidor final en silencio.
  INVOICING_HOLDER_INCOMPLETE_001: {
    code: 'INVOICING_HOLDER_INCOMPLETE_001',
    httpStatus: 409,
    devMessage:
      'El cliente no tiene los datos completos para facturar a su nombre; la factura saldría a Consumidor final.',
  },
  INVOICING_STATUS_001: {
    code: 'INVOICING_STATUS_001',
    httpStatus: 400,
    devMessage: 'Invalid invoice state transition',
  },
  INVOICING_STATUS_002: {
    code: 'INVOICING_STATUS_002',
    httpStatus: 400,
    devMessage: 'Cannot modify invoice in current state',
  },
  // QUI-1114 — a DIAN-rejected invoice only accepts corrections that keep the
  // amount charged (acquirer data, codes, descriptions); anything else is
  // void + re-invoice.
  INVOICING_REJECTED_CORRECTION_001: {
    code: 'INVOICING_REJECTED_CORRECTION_001',
    httpStatus: 400,
    devMessage:
      'A rejected invoice only accepts acquirer, code and description corrections',
  },
  INVOICING_RESOLUTION_001: {
    code: 'INVOICING_RESOLUTION_001',
    httpStatus: 400,
    devMessage: 'No active resolution available for invoice numbering',
  },
  INVOICING_RESOLUTION_002: {
    code: 'INVOICING_RESOLUTION_002',
    httpStatus: 400,
    devMessage: 'Resolution range exhausted',
  },
  INVOICING_RESOLUTION_003: {
    code: 'INVOICING_RESOLUTION_003',
    httpStatus: 409,
    devMessage:
      'Resolution has issued documents and cannot be deleted; deactivate it instead',
  },
  INVOICING_RESOLUTION_004: {
    code: 'INVOICING_RESOLUTION_004',
    httpStatus: 409,
    devMessage:
      'Resolution is referenced by the active fiscal configuration; point the configuration elsewhere first',
  },
  INVOICING_RESOLUTION_005: {
    code: 'INVOICING_RESOLUTION_005',
    httpStatus: 400,
    devMessage:
      'Resolution field is immutable once DIAN numbers have been consumed',
  },
  INVOICING_RESOLUTION_006: {
    code: 'INVOICING_RESOLUTION_006',
    httpStatus: 409,
    devMessage:
      'Platform fiscal identity has no active accounting entity; a resolution cannot be scoped without one',
  },
  INVOICING_RESOLUTION_007: {
    code: 'INVOICING_RESOLUTION_007',
    httpStatus: 409,
    devMessage:
      'An active resolution with the same prefix and document type already exists for this accounting entity',
  },
  /**
   * The resolution contradicts what `FISCAL_DOCUMENT_REQUIREMENTS` declares for
   * its `document_type`: a missing DIAN authorization number, a missing ClTec on
   * the sales invoice, or — the dangerous one — a ClTec stored on a document
   * whose key is built with the Software-PIN. That last case is not cosmetic:
   * `invoice-flow.service.ts` injects `resolution.technical_key` for every type
   * and `dian-direct.provider.ts` prefers it over `config.software_pin`, so the
   * CUDS/CUDE gets signed with the wrong 14th field, the DIAN rejects the
   * document and the authorized consecutive it consumed is gone for good.
   * 422 rather than 400: the payload is well-formed, the fiscal combination is not.
   */
  INVOICING_RESOLUTION_008: {
    code: 'INVOICING_RESOLUTION_008',
    httpStatus: 422,
    devMessage:
      'Resolution contradicts the DIAN requirements declared for its fiscal document type',
  },
  INVOICING_RESOLUTION_009: {
    code: 'INVOICING_RESOLUTION_009',
    httpStatus: 400,
    devMessage:
      'Authorized numbering range is incoherent (bounds below 1, inverted, or shrunk under an already consumed number)',
  },
  INVOICING_RESOLUTION_010: {
    code: 'INVOICING_RESOLUTION_010',
    httpStatus: 400,
    devMessage: 'Resolution validity window is inverted or empty',
  },
  /**
   * La clave técnica (ClTec) no tiene la FORMA que emite la DIAN: 40 o 64
   * caracteres hexadecimales, el hex de un SHA-1 o de un SHA-256.
   *
   * Son DOS anchuras exactas, no «lo que diga la DIAN». El servicio de rangos de
   * numeración devuelve la de 64, y darle 40 por única posible rechazaba claves
   * legítimas (FAD06 de HIDRO). Pero la lista sigue cerrada a esas dos: un hash no
   * tiene longitud variable, así que las de 36/38/39 que reportó el mismo
   * contribuyente eran la misma clave con caracteres perdidos al copiarla.
   *
   * No es una validación cosmética — es la que faltaba. En producción se guardó
   * una ClTec de 38 caracteres (todos hex, sin espacios: un par de caracteres
   * perdidos al copiar o al leerla por OCR). Nadie la revisó porque el DTO solo
   * pedía `@IsString() @MaxLength(255)`. El CUFE se calculó con ella, la DIAN lo
   * recomputó con la verdadera, los hashes difirieron y respondió «Valor del CUFE
   * no está calculado correctamente» — con el consecutivo autorizado ya gastado,
   * que es irrecuperable.
   *
   * La ClTec es la única entrada del hash que el XML NO lleva, así que la DIAN es
   * el primer sistema capaz de detectar que está mal. Por eso su forma se valida
   * al ESCRIBIRLA: es la última oportunidad barata.
   *
   * 422 y no 400: el payload está bien formado, el valor fiscal no.
   */
  INVOICING_RESOLUTION_011: {
    code: 'INVOICING_RESOLUTION_011',
    httpStatus: 422,
    devMessage:
      'Technical key (ClTec) must be exactly 40 (SHA-1) or 64 (SHA-256) hexadecimal characters as issued by the DIAN numbering-range web service',
  },
  // Archivado lógico de resoluciones (invoice_resolutions.archived_at). 409: el
  // estado actual del recurso impide la operación; el usuario puede resolverlo.
  INVOICING_RESOLUTION_012: {
    code: 'INVOICING_RESOLUTION_012',
    httpStatus: 409,
    devMessage:
      'Resolution has in-flight documents (pending transmission or retry queue); cannot archive',
  },
  INVOICING_RESOLUTION_013: {
    code: 'INVOICING_RESOLUTION_013',
    httpStatus: 409,
    devMessage:
      'Resolution is wired to the platform fiscal configuration (invoice_resolution_id); cannot archive',
  },
  INVOICING_RESOLUTION_014: {
    code: 'INVOICING_RESOLUTION_014',
    httpStatus: 409,
    devMessage:
      'DIAN test set in progress (enablement_status=testing) on the same configuration axis; cannot archive',
  },
  INVOICING_RESOLUTION_015: {
    code: 'INVOICING_RESOLUTION_015',
    httpStatus: 409,
    devMessage:
      'Resolution is the note series in use; provide a replacement series to archive it (also used for an invalid or already-taken replacement prefix)',
  },
  INVOICING_RESOLUTION_016: {
    code: 'INVOICING_RESOLUTION_016',
    httpStatus: 409,
    devMessage: 'Resolution is archived and read-only',
  },
  INVOICING_RESOLUTION_017: {
    code: 'INVOICING_RESOLUTION_017',
    httpStatus: 409,
    devMessage:
      'Numbering range overlaps another resolution with the same issuer NIT, prefix and document type on the platform',
  },
  /**
   * Regla de Rafael (11-dic-2026): el prefijo puede repetirse entre tiendas
   * porque la numeración es independiente por emisor. Lo que se rechaza es que
   * otra serie del MISMO NIT (misma entidad o entidad hermana con igual
   * `tax_id`), vigente o consumida, tenga el mismo prefijo y tipo con un rango
   * que se cruza. Cubre también las series internas (NCVS/NDVS…).
   */
  INVOICING_RESOLUTION_018: {
    code: 'INVOICING_RESOLUTION_018',
    httpStatus: 409,
    devMessage:
      'Numbering range overlaps another series of the same organization with the same issuer NIT, prefix and document type (in force or consumed)',
  },
  /** F8 · En modo fiscal STORE la resolución ya es de su tienda. */
  INVOICING_RESOLUTION_ESTABLISHMENT_001: {
    code: 'INVOICING_RESOLUTION_ESTABLISHMENT_001',
    httpStatus: 400,
    devMessage:
      'Store fiscal scope: a resolution cannot be assigned to establishments other than its own store',
  },
  /**
   * F8 · Modo ORGANIZATION: la tienda no tiene resolución asignada para este
   * tipo de documento. Sin respaldo compartido (decisión de Rafael, Q11); no
   * se consume consecutivo.
   */
  INVOICING_RESOLUTION_ESTABLISHMENT_002: {
    code: 'INVOICING_RESOLUTION_ESTABLISHMENT_002',
    httpStatus: 403,
    devMessage:
      'Organization fiscal scope: the store has no invoice resolution assigned for this document type',
  },
  /** F8 · La tienda asignada no pertenece a la organización de la resolución. */
  INVOICING_RESOLUTION_ESTABLISHMENT_003: {
    code: 'INVOICING_RESOLUTION_ESTABLISHMENT_003',
    httpStatus: 400,
    devMessage:
      'Invalid establishment assignment (store outside the organization or document type without per-store numbering)',
  },
  /** F8 · Borrar una tienda con resolución asignada (FK RESTRICT). */
  STORE_HAS_ASSIGNED_RESOLUTION: {
    code: 'STORE_HAS_ASSIGNED_RESOLUTION',
    httpStatus: 409,
    devMessage: 'Store has an invoice resolution assigned; unassign it first',
  },
  INVOICING_DUP_001: {
    code: 'INVOICING_DUP_001',
    httpStatus: 409,
    devMessage: 'Duplicate invoice number',
  },
  INVOICING_TENANT_NOT_FOUND: {
    code: 'INVOICING_TENANT_NOT_FOUND',
    httpStatus: 404,
    devMessage:
      'Tenant (store or organization) referenced in the platform invoice request does not exist or does not belong to the platform org',
  },
  INVOICING_TENANT_FISCAL_DATA_INCOMPLETE: {
    code: 'INVOICING_TENANT_FISCAL_DATA_INCOMPLETE',
    httpStatus: 422,
    devMessage:
      'Tenant lacks required fiscal data (legal_name, tax_id, dv, address, regimen, responsabilidades)',
  },
  INVOICING_PROVIDER_001: {
    code: 'INVOICING_PROVIDER_001',
    httpStatus: 502,
    devMessage: 'Invoice provider communication error',
  },
  INVOICING_PROVIDER_002: {
    code: 'INVOICING_PROVIDER_002',
    httpStatus: 412,
    devMessage: 'DIAN own-software fiscal configuration is not enabled',
  },
  INVOICING_PROVIDER_003: {
    code: 'INVOICING_PROVIDER_003',
    httpStatus: 412,
    devMessage: 'DIAN own-software production prerequisites are incomplete',
  },
  INVOICING_PROVIDER_004: {
    code: 'INVOICING_PROVIDER_004',
    httpStatus: 422,
    devMessage: 'Invoice provider rejected the document',
  },
  /**
   * Los campos que se hashearon en el CUFE/CUDE no coinciden con los que quedaron
   * escritos en el XML que se iba a transmitir.
   *
   * La DIAN recomputa la huella LEYENDO EL XML. Si el hash se armó con un valor y
   * el XML declara otro —el NIT del adquiriente con dígito de verificación en un
   * lado y sin él en el otro, el IVA clasificado por nombre acá y por `tax_type`
   * allá, un total que se recalculó después de hashear— el documento se rechaza y
   * el consecutivo autorizado se pierde.
   *
   * Este código existe para que esa divergencia se detecte ANTES de firmar y
   * transmitir, comparando lo hasheado contra el XML ya construido. Es un fallo de
   * coherencia interna, no del contribuyente: `details` nombra el campo divergente
   * y ambos valores para que sea depurable sin leer el XML entero.
   */
  INVOICING_CUFE_001: {
    code: 'INVOICING_CUFE_001',
    httpStatus: 422,
    devMessage:
      'Document key was computed from values that diverge from the built XML; transmission aborted before consuming numbering',
  },
  /**
   * El XML construido no respeta el modelo de contenido de los XSD de la DIAN:
   * un elemento fuera del orden que fija `xsd:sequence`, uno que el tipo no
   * admite, o uno obligatorio que falta.
   *
   * UBL ordena los hijos de cada elemento por secuencia, y ese orden lo sostenían
   * comentarios en los builders, no una compuerta. La consecuencia real fue una
   * familia de defectos silenciosos: `cbc:ID` al final de `cac:Person` en vez de
   * al principio, `cac:Contact` detrás de `cac:Person`, `cbc:DueDate` detrás de
   * `cbc:LineCountNumeric`. Cada uno produce un documento con TODO el contenido
   * correcto que la DIAN rechaza por estructura, con un mensaje que no dice qué
   * elemento sobra ni dónde — y el consecutivo autorizado ya se gastó.
   *
   * Se corta antes de firmar y transmitir: acá no hay nada perdido, el borrador
   * conserva su número y se reemite en cuanto se corrija. `details` nombra la
   * ruta del elemento y qué esperaba el esquema.
   *
   * Es un fallo de coherencia interna del generador, nunca del contribuyente:
   * ningún dato que capture un usuario puede provocarlo.
   */
  INVOICING_XSD_001: {
    code: 'INVOICING_XSD_001',
    httpStatus: 422,
    devMessage:
      'Built XML violates the DIAN UBL content model; transmission aborted before signing',
  },
  /**
   * El XML construido es estructuralmente válido pero su TOTALIZACIÓN no cierra
   * contra las reglas que la DIAN evalúa por XPath.
   *
   * Hermano de `INVOICING_XSD_001` y separado de él a propósito: aquel habla de
   * qué elementos hay y en qué orden; este, de si los importes que declaran se
   * respaldan entre sí. Cubre hoy dos reglas, y las dos se descubrieron con un
   * rechazo real el 17/08/2026 sobre una operación excluida de IVA:
   *
   *  · `FAS01b` — aparece `cac:TaxTotal` sin ningún `cac:TaxSubtotal`. Un ítem
   *    EXCLUIDO (art. 476 ET) no está sujeto y no informa el grupo; un EXENTO
   *    (art. 477 ET) sí lo informa, con `cbc:Percent` en 0,00.
   *  · `FAU04` — `cbc:TaxExclusiveAmount` no iguala la suma de las bases que
   *    declaran las líneas. Una línea que omite su grupo de tributos no aporta
   *    base gravable y no puede sumar en la cabecera.
   *
   * Por qué necesita compuerta propia: el prevalidador de entrada recomputa los
   * importes con las MISMAS funciones que los escriben —deliberadamente, para no
   * aprobar un documento distinto del que viaja—, así que un defecto compartido
   * con el emisor le resulta invisible por construcción. Esta comprobación LEE
   * el XML que se va a transmitir, y por eso sí lo ve.
   *
   * Se corta antes de firmar: la numeración autorizada queda intacta.
   *
   * Es un fallo de coherencia interna del generador, nunca del contribuyente.
   */
  INVOICING_XSD_002: {
    code: 'INVOICING_XSD_002',
    httpStatus: 422,
    devMessage:
      'Built XML fails DIAN totalization rules (FAS01b / FAU04); transmission aborted before signing',
  },
  /**
   * Una línea declara importe de impuesto pero no declara NINGUNA tarifa de la
   * que derivarlo.
   *
   * Desde que el servidor recalcula toda la aritmética (`InvoiceCalculatorService`)
   * el `tax_amount` que manda el cliente es informativo: se contrasta y, si
   * difiere, gana el servidor. Este caso es el único irrecuperable — sin tarifa
   * no hay nada que recalcular, y un importe de impuesto suelto no puede
   * producir un `cac:TaxSubtotal` válido porque la DIAN exige `cbc:Percent` y
   * valida `TaxAmount = TaxableAmount × Percent/100`.
   *
   * Se corta al crear/actualizar, no al emitir: acá todavía no se ha gastado
   * numeración autorizada. `details` nombra la línea y el importe huérfano.
   */
  INVOICING_CALC_001: {
    code: 'INVOICING_CALC_001',
    httpStatus: 422,
    devMessage:
      'Invoice line declares a tax amount without any tax rate to derive it from',
  },
  /**
   * `tax_rate_id` QUE NO EXISTE EN `tax_rates`, O QUE ES DE OTRO TENANT.
   *
   * `invoice_taxes.tax_rate_id` tiene FK a `tax_rates(id)`. Sin esta compuerta,
   * un identificador equivocado sólo se descubría cuando Postgres rechazaba el
   * INSERT — y para entonces `InvoiceNumberGenerator` YA había avanzado
   * `current_number`, así que el error se llevaba por delante un consecutivo
   * autorizado y devolvía un `SYS_INTERNAL_001` sin decir qué campo era.
   *
   * El identificador equivocado no es hipotético: `GET /store/taxes` devuelve
   * `tax_categories` con sus `tax_rates` ANIDADAS, y las dos filas tienen `id`.
   * Mandar el de la categoría en vez del de la tarifa es un error de una línea
   * en cualquier integración, y el que este código nombra.
   *
   * Se verifica ANTES de tomar la numeración, junto con la pertenencia al
   * tenant: una tarifa de otra organización tampoco puede entrar al documento
   * aunque el FK la acepte.
   */
  INVOICING_CALC_002: {
    code: 'INVOICING_CALC_002',
    httpStatus: 422,
    devMessage:
      'Invoice declares a tax_rate_id that does not exist in tax_rates or belongs to another tenant',
  },
  /**
   * `product_id` / `product_variant_id` QUE NO EXISTE, O QUE ES DE OTRA TIENDA.
   *
   * Misma familia y mismo motivo que `INVOICING_CALC_002`, sobre las otras dos
   * llaves foráneas que una línea puede traer. `invoice_items` tiene FK a
   * `products(id)` y a `product_variants(id)`: sin compuerta, un id inexistente
   * sólo se descubría cuando Postgres rechazaba el INSERT (P2003) y salía como
   * `SYS_INTERNAL_001` / 500 — con el consecutivo autorizado ya gastado.
   *
   * Y lo inverso es peor: un id de OTRA tienda SÍ satisface la FK, así que
   * entraba en silencio y quedaba escrito en la factura. Por eso la compuerta
   * no pregunta «¿existe?» sino «¿lo devuelve el catálogo de ESTA tienda?»: el
   * scope de `StorePrismaService` ya filtra, de modo que ausente-del-mapa cubre
   * los dos casos con una sola comprobación.
   */
  INVOICING_CALC_003: {
    code: 'INVOICING_CALC_003',
    httpStatus: 422,
    devMessage:
      'Invoice line references a product or variant that does not exist or belongs to another store',
  },
  /**
   * `customer_id` QUE NO EXISTE, O QUE ES DE OTRA ORGANIZACIÓN.
   *
   * `users` NO está scopeado en `StorePrismaService` —su getter devuelve el
   * `baseClient`—, así que la pertenencia se comprueba a mano. Sin ella,
   * `invoices_customer_id_fkey` producía un 500 para el id inexistente, y el id
   * de otra organización pasaba la FK y quedaba grabado: una factura de la
   * tienda A apuntando al cliente de la organización B.
   */
  INVOICING_CALC_004: {
    code: 'INVOICING_CALC_004',
    httpStatus: 422,
    devMessage:
      'Invoice references a customer that does not exist or belongs to another organization',
  },
  /**
   * El bruto con impuesto incluido es INALCANZABLE (A.2, ADR-04): `f(base)`
   * salta el precio cobrado por escalón —multi-tasa, $17 con INC 8 %, brutos
   * no representables tras el descuento— y el kernel persistió el
   * closest-below sin sobrecobrar. Emitir el corto en silencio descuadra
   * TOTAL, letras, XML y CUFE contra lo cobrado; sobrecobrar 1¢ no es una
   * opción. Se corta al crear/actualizar/validar, ANTES de tomar numeración:
   * `details` trae línea, bruto (`expected`), cierre (`received`) y residuo
   * (`difference`, ≤ 0).
   */
  INVOICING_CALC_005: {
    code: 'INVOICING_CALC_005',
    httpStatus: 422,
    devMessage:
      'Invoice line with tax-included price cannot close to the charged total (unreachable gross); check the tax rates of that line',
  },
  /**
   * La línea trae entradas numéricas INVÁLIDAS (A.2, fail-closed): no finitas,
   * neto negativo por sobre-descuento, `price_unit_quantity` no entero ≥ 1,
   * tarifa negativa o no finita, `rate_basis`/`tax_type` desconocidos. Los
   * totales conservan la coerción legacy por compatibilidad —este código es
   * lo que impide que nazcan en cero silencioso—. Se corta ANTES de tomar
   * numeración; `details` trae línea y el código fail-closed (`detail`).
   */
  INVOICING_CALC_006: {
    code: 'INVOICING_CALC_006',
    httpStatus: 422,
    devMessage:
      'Invoice line carries invalid numeric input (non-finite, over-discount, bad price-unit or unknown rate basis/tax type); correct the line instead of billing a silent zero',
  },
  /**
   * PREVALIDACIÓN FISCAL — los cuatro códigos siguientes traducen el veredicto de
   * `FiscalDocumentValidator` (`validators/fiscal-document.validator.ts`), la
   * puerta que rechaza en LOCAL lo que la DIAN rechazaría.
   *
   * POR QUÉ SON CUATRO Y NO UNO. El validador emite ~30 hallazgos distintos, pero
   * quien está frente al formulario solo necesita saber A DÓNDE IR: los totales,
   * la resolución, la clave técnica o el contenido del documento. Cada código es
   * una de esas cuatro pantallas. El hallazgo exacto —qué regla del Anexo, qué
   * línea, qué importe se esperaba— viaja íntegro en `details.blockers[]`, con su
   * `problem` y su `fix` redactados, así que el frontend debe preferirlos sobre
   * el texto genérico del catálogo.
   *
   * POR QUÉ NO ES UN 500 NI UN 400 GENÉRICO. El payload está bien formado; lo que
   * no cuadra es el documento fiscal. Un 500 diría que Vendix se rompió y no
   * dejaría nada que corregir, que es exactamente lo que el operador recibía
   * antes: «error interno» y una factura que la DIAN rechazaba después.
   *
   * LO QUE ESTOS CÓDIGOS AHORRAN. Un rechazo de la DIAN no cuesta un reintento —
   * cuesta un consecutivo autorizado, que es irrecuperable y deja un hueco en la
   * numeración que hay que justificar. Fallar acá no gasta nada.
   */
  INVOICING_PREVALIDATION_001: {
    code: 'INVOICING_PREVALIDATION_001',
    httpStatus: 422,
    devMessage:
      'Document arithmetic does not satisfy the DIAN rules (FAU14 header vs lines, TaxAmount = TaxableAmount x Percent/100, or PayableAmount identity)',
  },
  INVOICING_PREVALIDATION_002: {
    code: 'INVOICING_PREVALIDATION_002',
    httpStatus: 412,
    devMessage:
      'The numbering resolution does not back the document being issued (inactive, out of validity at issue date, exhausted range, or prefix/sequence mismatch)',
  },
  /**
   * El código que cierra el incidente del 14/08/2026: una ClTec de 38 caracteres
   * hizo rechazar una factura real y quemó un consecutivo autorizado.
   *
   * La ClTec es la ÚNICA entrada del CUFE que el XML no transporta, así que la
   * DIAN es el primer sistema capaz de notar que está mal — a menos que se mire
   * antes de firmar. Ni el mensaje, ni los `details`, ni los logs llevan nunca su
   * VALOR: solo su longitud, que es el único dato necesario para corregirla.
   */
  INVOICING_PREVALIDATION_003: {
    code: 'INVOICING_PREVALIDATION_003',
    httpStatus: 422,
    devMessage:
      'Technical key (ClTec) is missing or malformed for a document type whose key is built from it; never log or return its value, only its length',
  },
  INVOICING_PREVALIDATION_004: {
    code: 'INVOICING_PREVALIDATION_004',
    httpStatus: 422,
    devMessage:
      'Document content is not emittable (currency other than COP, unit of measure outside the DIAN list, missing/invalid lines, or CustomizationID incoherent with the AIU lines)',
  },

  /**
   * Retenciones DECLARADAS POR EL CLIENTE al crear la factura.
   *
   * El cliente puede mandar un `withholdings[]` con `concept_id` + `base` + `rate`
   * + `amount` cuando su sistema contable ya calculó las retenciones. La
   * validación es una invariante de NEGOCIO (no de tipo) porque la verificación
   * de que el concepto pertenece al tenant no la hace class-validator: un 400
   * genérico de "id no existe" deja al cliente sin saber si el concepto está
   * borrado, inactivo, o es de otra tienda.
   *
   * El 422 (no 400) sigue la convención del dominio: el cuerpo del request es
   * sintácticamente válido —los campos son del tipo y rango correctos— y el
   * fallo es de coherencia con el estado del tenant, no de forma.
   */
  INVOICING_WITHHOLDING_002: {
    code: 'INVOICING_WITHHOLDING_002',
    httpStatus: 422,
    devMessage:
      'One or more declared withholdings reference concepts that do not exist, are inactive, or belong to another tenant',
  },
  INVOICING_WITHHOLDING_003: {
    code: 'INVOICING_WITHHOLDING_003',
    httpStatus: 422,
    devMessage:
      'Declared withholding amount differs from base x rate by more than 1 centavo: a larger difference is not a rounding artifact, it is a data entry error',
  },
  /**
   * AIU — los tres códigos siguientes cubren el contrato de servicios AIU
   * (`cbc:CustomizationID = '09'`), donde el error NO se manifiesta como un
   * rechazo sino como una factura ACEPTADA que declara menos IVA del debido.
   *
   * Por qué merecen códigos propios y no un `INVOICING_VALIDATE_001` genérico:
   * el AIU tiene dos regímenes de base gravable incompatibles —E.T. art. 462-1
   * (base = A+I+U completo, piso del 10 % del valor del contrato) y Decreto
   * 1372/1992 art. 3 (base = sólo la Utilidad)— y cuál aplica depende del
   * CONTRATO, no del producto. Elegir el equivocado no produce ningún síntoma
   * visible: la DIAN acepta el documento y el faltante sólo se corrige con nota
   * crédito, ya con la sanción corriendo. Por eso la elección es configuración
   * explícita de la tienda (`store_settings.invoicing.aiu`) y por eso estos
   * errores nombran la configuración a tocar, no «el dato».
   */
  INVOICING_AIU_001: {
    code: 'INVOICING_AIU_001',
    httpStatus: 422,
    devMessage:
      'AIU taxable base is below the legal floor (E.T. art. 462-1: the AIU cannot be less than 10% of the contract value); the base is never inflated silently because that would change the amount the customer signed',
  },
  INVOICING_AIU_002: {
    code: 'INVOICING_AIU_002',
    httpStatus: 422,
    devMessage:
      'AIU contract object is missing or out of range; rule CAV03 requires the Administracion line cbc:Note to start with the literal prefix and be 20-5000 characters including it',
  },
  INVOICING_AIU_003: {
    code: 'INVOICING_AIU_003',
    httpStatus: 422,
    devMessage:
      'Line declares an aiu_component on a document whose operation_type is not the AIU one (09); the component would be silently ignored and the line taxed as standard',
  },
  /**
   * Los tres códigos siguientes cierran la vía por la que una factura AIU
   * ACEPTADA declara menos IVA del debido, que es el daño que el bloque de
   * arriba nombra pero no impedía.
   *
   * El hueco no era un descuido de cálculo. Bajo `et_462_1` la base es el AIU
   * completo, así que Imprevistos y Utilidad sin IVA sub-declaran el impuesto;
   * el calculador lo DETECTA (divergencia `aiu_taxable_line_without_tax`) pero
   * no podía imponer el importe porque **no conocía la tarifa**: depende del
   * bien o servicio y ese servicio no lo sabe. Con la divergencia reducida a un
   * `logger.warn`, quien capturaba la factura decidía la base gravable por
   * omisión. Evidencia real: la factura 83 (`QA102`, régimen `et_462_1`)
   * declaró 190.000 donde correspondían 285.000 — 95.000 de IVA faltantes.
   *
   * La cadena real, de punta a punta (paso 10 del plan AIU):
   *
   * - la tarifa la resuelve el FRONTEND contra el catálogo de la tienda
   *   (`resolveAiuBucketTaxes`): si la encuentra, la línea viaja con el
   *   impuesto; si no la encuentra, la línea viaja SIN impuesto y el recuadro
   *   lo nombra antes de gastar consecutivo (bloqueo del paso 8);
   * - el calculador sólo multiplica lo que la línea trae
   *   (`for (const tax of item.taxes ?? [])`): jamás impone una tarifa que no
   *   vino declarada;
   * - esta compuerta (`INVOICING_AIU_004`) es la última: rechaza la línea
   *   gravable sin impuesto ANTES de tomar consecutivo, porque emitir
   *   sub-declarando es peor que parar (la DIAN acepta el documento y el
   *   faltante solo se corrige con nota crédito, ya con la sanción corriendo).
   *
   * De ahí la asimetría deliberada de estos códigos:
   *
   * - con perfil y tarifa resuelta en el catálogo ⇒ la línea trae el impuesto,
   *   no hay error;
   * - sin perfil ⇒ `INVOICING_AIU_004`, por lo dicho arriba;
   * - con perfil pero el cliente declara otra tarifa ⇒ `INVOICING_AIU_005`,
   *   porque contradecir la configuración congelada señala un bug de cliente o
   *   manipulación, y eso debe ser ruidoso y no resolverse en silencio.
   *
   * No bloquean el flujo del panel: el formulario NO pone IVA en todas las
   * líneas —`appendItem` nace con `taxes: []` y cada porción sólo lleva el
   * impuesto que el catálogo resolvió—. El caso simétrico
   * (`aiu_untaxable_line_declares_tax`) sí se resuelve quitando el impuesto
   * sin bloquear.
   */
  INVOICING_AIU_004: {
    code: 'INVOICING_AIU_004',
    httpStatus: 422,
    devMessage:
      'AIU taxable line declares no tax and no billing profile supplies the rate for its component: the server cannot infer the rate and refuses to emit an under-declared document (the DIAN would accept it and the shortfall would only be fixable by credit note)',
  },
  INVOICING_AIU_005: {
    code: 'INVOICING_AIU_005',
    httpStatus: 422,
    devMessage:
      'A per-line tax contradicts the AIU taxable base for that component: the base is determined by the regime, never by what the line declares. Two sites raise it. At CAPTURE, the declared tax disagrees with the tax matrix frozen in the billing profile version (different rate, or a tax on a component the regime does not tax). At EMISSION, a line whose component the regime does not tax carries a tax PERSISTED under a different regime: the XML would drop that line cac:TaxTotal while the amount stays in the header total and cbc:PayableAmount, and FAU04 contrasts one against the sum of the other',
  },
  /**
   * D.4 (ADR-6) — `aiu_component: 'contrato'` (Modelo 1 / `no_sumada`) declara
   * que la línea ES el AIU completo del contrato, en vez de venir partido en
   * tres renglones (Modelo 2 / `'sumada'`). Las dos formas no pueden convivir
   * en el mismo documento, ni puede haber dos líneas `'contrato'`: cualquiera
   * de las dos cosas deja sin definir cuánto vale el AIU que el piso legal del
   * 10 % (E.T. art. 462-1) necesita comparar contra el contrato. No se elige
   * una de las dos declaraciones por precedencia — sería adivinar cuál de las
   * dos miente — se rechaza antes de gastar numeración.
   *
   * No confundir con `INVOICING_AIU_001` (AIU por debajo del piso legal): ese
   * código asume un ÚNICO AIU bien formado y sólo cuestiona si alcanza el 10 %;
   * éste dispara ANTES, cuando el documento ni siquiera declara un AIU único.
   */
  INVOICING_AIU_007: {
    code: 'INVOICING_AIU_007',
    httpStatus: 422,
    devMessage:
      "Document mixes Modelo 1 (aiu_component: 'contrato') with Modelo 2 component lines (administracion/imprevistos/utilidad), or declares more than one 'contrato' line; a 'contrato' line already IS the whole contract AIU, so either combination leaves the AIU value the art. 462-1 floor compares against undefined",
  },

  /**
   * Configuración de un perfil de facturación que no se puede guardar.
   *
   * 422 y no 400: la forma es válida —el DTO ya pasó— y lo que falla es una
   * regla FISCAL. La distinción importa para el editor, que ante un 400 muestra
   * «revisa los datos» y ante esto puede marcar el campo exacto: `details.issues`
   * trae la ruta con puntos dentro del snapshot (`aiu.components.utilidad`).
   *
   * Devuelve TODOS los problemas, no el primero. El editor tiene 7 secciones y
   * uno por vez obligaría al usuario a guardar siete veces para descubrir siete
   * errores.
   *
   * La regla que justifica el código es la última de la lista, y es la que este
   * plan entero existe para hacer cumplir: **la matriz de impuestos no puede
   * contradecir la base gravable del perfil.** La base decide, línea por línea,
   * cuál emite `cac:TaxTotal`; los importes salen de los tributos persistidos.
   * Si las dos mitades salen de bases distintas, el XML declara una
   * gravabilidad que contradice sus propios números y la DIAN lo rechaza por
   * FAU04 con el consecutivo ya gastado. Un perfil guardado con esa
   * contradicción la reproduciría en cada factura que lo use.
   *
   * Se dice la BASE y no el régimen porque son tres y no dos, y porque la
   * tercera —«subtotal»— no tiene régimen legal al que colapsar: declina el
   * tratamiento AIU y grava el contrato completo, costo reembolsable incluido.
   * Un mensaje redactado sobre el régimen imprimía el heredado, o `undefined`,
   * sobre un perfil cuya base era otra.
   *
   * Consecuencia práctica para quien construya el control de base gravable: la
   * base y la matriz son UN SOLO cambio. Escribir sólo `taxable_basis` deja la
   * matriz apuntando a las porciones de la base anterior, y este código salta
   * sobre una casilla que la persona no tocó. Bajo «subtotal» el costo
   * reembolsable ENTRA en la base, así que `costo.taxable = false` —que es el
   * valor por omisión— es una contradicción desde el primer guardado.
   */
  INVOICING_PROFILE_005: {
    code: 'INVOICING_PROFILE_005',
    httpStatus: 422,
    devMessage:
      'Billing profile configuration is fiscally invalid: AIU component percentages must sum to exactly 100, the minimum taxable base cannot fall below the 10% legal floor when the base is aiu (E.T. art. 462-1), and the tax matrix must agree with the declared taxable_basis (aiu taxes A+I+U; utilidad taxes only Utilidad, Decreto 1372/1992; subtotal declines AIU treatment and taxes the whole contract including the reimbursable cost). AIU_TAXABLE_BUCKETS_BY_BASIS is the single table that decides which buckets enter the base per basis, so changing taxable_basis without reprojecting the matrix in the same write raises this on a field the user never touched. All offending fields are returned in details.issues with their dotted path so the editor can mark them',
  },

  /**
   * Perfil de facturación inexistente — o de otro tenant.
   *
   * **Los dos casos devuelven exactamente esto, y es deliberado.** El servicio
   * busca con el cliente scopeado, así que el perfil de otra tienda simplemente
   * no aparece en el resultado: para el llamador es indistinguible de un id que
   * no existe. Distinguirlos —403 para «existe pero no es tuyo»— convertiría el
   * endpoint en un oráculo de enumeración: probando ids se podría inventariar
   * cuántos perfiles tiene la competencia.
   */
  /**
   * Perfil de facturación inexistente — o de otra tienda.
   *
   * Las dos situaciones responden lo mismo A PROPÓSITO. El cliente scopeado no
   * devuelve filas de otra tienda, así que el servicio no puede distinguirlas;
   * y aunque pudiera, responder 403 al id ajeno y 404 al inexistente convertiría
   * el endpoint en un oráculo de enumeración: barriendo ids se aprendería
   * cuáles existen en tiendas ajenas.
   *
   * El texto que ve el usuario NO sale de aquí: lo construye
   * `profileNotFound()` en `profiles/profile-errors.ts`, en español y sin
   * explicar el mecanismo. Este `devMessage` es la red de seguridad para un
   * `throw` que olvide pasarlo — por eso es corto y no revela el razonamiento.
   */
  INVOICING_PROFILE_001: {
    code: 'INVOICING_PROFILE_001',
    httpStatus: 404,
    devMessage: 'Billing profile not found',
  },

  /**
   * Carrera perdida al marcar predeterminado.
   *
   * El invariante «un solo predeterminado por (`store_id`, `operation_type`)» lo
   * sostiene un índice único PARCIAL, no el código. Dos `set-default`
   * simultáneos sobre perfiles del mismo tipo entran los dos, desmarcan los dos
   * y marcan los dos: una de las dos transacciones choca con el índice y
   * Postgres la aborta con `23505` (`P2002` en Prisma).
   *
   * 409 y no 500: el estado final es correcto —hay exactamente un
   * predeterminado— y lo único que ocurrió es que este cliente perdió la
   * carrera. Reintentar en el servidor sería peor: el usuario pidió que ganara
   * SU perfil, y un reintento automático decidiría por él en función de quién
   * llegó último. El frontend refresca y muestra cuál quedó.
   */
  INVOICING_PROFILE_002: {
    code: 'INVOICING_PROFILE_002',
    httpStatus: 409,
    devMessage:
      'Another profile of the same operation type was set as default concurrently: the partial unique index rejected this write',
  },

  /**
   * Marcar predeterminado un perfil INACTIVO.
   *
   * Es un 409 de estado y no un 422 de validación: el `:id` es válido, el
   * permiso es correcto y el cuerpo está vacío — lo que impide la operación es
   * en qué estado está el recurso.
   *
   * Por qué se prohíbe en vez de activar y marcar de una: el predeterminado es
   * lo que el wizard elige SOLO. Activar de rebote convertiría un clic en
   * «Predeterminar» en dos efectos —uno pedido y otro no— y el perfil recién
   * activado entraría al catálogo de facturación sin que nadie lo revisara.
   * Activar es un paso aparte y visible.
   */
  INVOICING_PROFILE_007: {
    code: 'INVOICING_PROFILE_007',
    httpStatus: 409,
    devMessage: 'An inactive billing profile cannot be made the default one',
  },

  /**
   * Se intentó timbrar una factura contra un perfil INACTIVO.
   *
   * ## Por qué 409 y no 422
   *
   * El cuerpo de la petición es válido: el `profile_id` existe, es de este
   * tenant, y su configuración es correcta. Lo que no se puede es usarlo AHORA,
   * porque alguien lo desactivó. Es un conflicto con el estado del recurso, no
   * un error de forma, y la diferencia importa para el frontend: un 422 lo
   * mandaría a resaltar un campo del formulario, cuando lo que hay que hacer es
   * volver a pedir el catálogo y ofrecer los perfiles que sí están activos.
   *
   * ## Por qué se rechaza en vez de caer al flujo manual
   *
   * Caer al flujo manual —ignorar el perfil y leer `store_settings`— es la
   * opción cómoda y es la peligrosa: la factura se emitiría con el régimen AIU
   * de la tienda en vez del del perfil que el usuario eligió, y los dos
   * regímenes gravan bases INCOMPATIBLES (E.T. 462-1 grava A+I+U; Decreto
   * 1372/1992 grava sólo la Utilidad). El usuario vería un 201, la DIAN
   * recibiría un IVA distinto del que quiso declarar, y no quedaría rastro de
   * que hubo una sustitución. Un consecutivo gastado con la base equivocada se
   * corrige sólo con nota crédito y con la sanción ya corriendo.
   *
   * Un perfil desactivado DESPUÉS de emitir no invalida nada: la factura quedó
   * apuntando a `(profile_id, profile_version)` y esa versión es inmutable.
   * Este código sólo gobierna la emisión NUEVA.
   *
   * `details` lleva `profile_id` y `operation_type` para que el frontend pueda
   * repedir el catálogo del tipo correcto sin adivinar.
   */
  INVOICING_PROFILE_006: {
    code: 'INVOICING_PROFILE_006',
    httpStatus: 409,
    devMessage:
      'An inactive billing profile cannot be used to stamp a new invoice: falling back to store settings would silently swap the VAT taxable base, because the two AIU regimes (E.T. 462-1 vs Decreto 1372/1992) are incompatible',
  },

  /**
   * El `operation_type` de la factura y el del perfil no coinciden.
   *
   * ## Qué se rompe si esto no se valida
   *
   * Un perfil pertenece a UN tipo de operación: su configuración AIU, sus reglas
   * de tributo por componente y sus cuentas contables sólo tienen sentido para
   * ese tipo. Congelar un perfil AIU en una factura estándar —o al revés— deja
   * `(profile_id, profile_version)` apuntando a una configuración que NO es la
   * que gobernó el cálculo, y ahí muere la reproducibilidad fiscal que las dos
   * columnas existen para dar: reconstruir el documento desde su versión daría
   * un XML distinto del que la DIAN validó, con el consecutivo ya gastado.
   *
   * Y es silencioso. Con un perfil AIU en una factura estándar,
   * `resolveAiuContext` devuelve `{}` porque el documento no es AIU, así que las
   * tres columnas `aiu_*` quedan NULL y nada falla: la factura sale, parece
   * correcta, y su procedencia declarada es falsa.
   *
   * ## Por qué no se coacciona el tipo de la factura al del perfil
   *
   * Porque `operation_type` es el `cbc:CustomizationID` del UBL y cambia cómo la
   * DIAN calcula la base gravable del documento entero. Cambiarlo por detrás
   * para que cuadre con el perfil es reescribir el hecho fiscal que el usuario
   * declaró. Se rechaza y se le dice cuál de los dos corregir.
   */
  INVOICING_PROFILE_008: {
    code: 'INVOICING_PROFILE_008',
    httpStatus: 409,
    devMessage:
      "The invoice operation_type does not match the profile's: freezing (profile_id, profile_version) from a profile of another type would make the stamped provenance false, and the aiu_* columns would stay NULL with no error",
  },

  /**
   * El perfil existe y está activo, pero no tiene ninguna versión comprometida.
   *
   * ## Por qué esto no puede ser un 500
   *
   * `invoice_profiles.current_version` es `@default(0)`, así que la fila puede
   * existir apuntando a nada. Por la API no debería pasar —la creación
   * compromete la versión 1 en la misma transacción— pero un `INSERT` por SQL o
   * una transacción a medias lo produce. Sin este código, la lectura de la
   * versión devolvería `null` y el `.config` de un `null` saldría como
   * `TypeError` → 500 crudo, sin código sobre el que el frontend pueda ramificar
   * y sin decirle a nadie qué hacer.
   *
   * ## Por qué NO se cae al flujo manual
   *
   * Misma razón que `INVOICING_PROFILE_006`: emitir leyendo `store_settings`
   * cuando el usuario pidió un perfil sustituye el régimen de base gravable sin
   * dejar rastro. Aquí es incluso más claro, porque no hay NINGUNA configuración
   * congelada que respaldar: las dos columnas quedarían NULL en una factura que
   * dice haberse emitido bajo un perfil.
   *
   * La salida es guardar el perfil una vez desde el editor, lo que compromete la
   * versión 1. El mensaje lo dice explícitamente.
   */
  INVOICING_PROFILE_009: {
    code: 'INVOICING_PROFILE_009',
    httpStatus: 409,
    devMessage:
      'The billing profile has no committed version (current_version = 0), so there is no frozen config to stamp: emission is refused instead of silently falling back to live store settings',
  },

  /**
   * Compuerta de cuentas PUC del perfil contra `chart_of_accounts` (F.13, paso
   * dueño de DB-07).
   *
   * ## Qué rechaza
   *
   * Guardar un perfil cuya sección `accounting` trae un código que NO existe en
   * el plan de cuentas que gobierna ese perfil, o que existe pero es de
   * AGRUPACIÓN (`accepts_entries = false`) y por tanto no admite asientos. Son
   * las dos mitades del invariante de DB-07; la segunda es la que faltaba: una
   * cuenta de agrupación guardada produce un asiento imposible en la emisión,
   * cuando el fallo ya es tarde y el documento está emitido.
   *
   * ## Por qué 422 y no aviso
   *
   * Decisión de negocio escrita el 2026-08-25 (rzy): RECHAZAR desde ya. La
   * consecuencia aceptada es que editar por un motivo ajeno uno de los perfiles
   * vivos con códigos inválidos exige corregir primero la cuenta; los perfiles
   * afectados quedan identificables por la consulta de DB-07 y su corrección
   * ocurre por edición normal, que crea versión nueva append-only — nunca un
   * UPDATE sobre versiones existentes, que son inmutables por diseño.
   *
   * ## Por qué su propio código y no INVOICING_PROFILE_005
   *
   * El 005 significa «la forma/fiscalidad interna del snapshot es inválida» y
   * lo calcula un contrato puro espejado al frontend; esta compuerta es de
   * EXISTENCIA contra una tabla de la base, no puede vivir ahí ni debe
   * confundirse con ella. La FORMA de la respuesta sí se copia del editor:
   * `details.issues[]` con `{field, code, message}` y la ruta con puntos
   * (`accounting.revenue_account_by_bucket.costo`,
   * `accounting.vat_payable_account`), para que el mismo pintado de campo del
   * editor sirva sin cambios.
   *
   * ## Alcance del PUC contra el que se valida
   *
   * Lo decide `organizations.fiscal_scope`, con el mismo resolutor que usa el
   * módulo de contabilidad (FiscalScopeService): ORGANIZATION ⇒ PUC de nivel
   * organización; STORE ⇒ PUC de la entidad contable de la tienda del perfil.
   * Validar contra otro PUC aceptaría un código que no existe donde el asiento
   * va a caer, que es exactamente el defecto que esta compuerta adelanta al
   * guardado.
   */
  INVOICING_PROFILE_010: {
    code: 'INVOICING_PROFILE_010',
    httpStatus: 422,
    devMessage:
      'A billing profile account code does not exist in the chart of accounts that governs it, or exists as a grouping account with accepts_entries=false. Resolved by organizations.fiscal_scope via FiscalScopeService (ORGANIZATION => org-level PUC, STORE => the profile store entity PUC); all offending fields are returned in details.issues with their dotted path',
  },

  /**
   * Nombre de perfil ya usado en la misma tienda.
   *
   * ## Por qué esto ES la idempotencia de la creación
   *
   * El requerimiento pedía que un doble submit no creara dos perfiles. La forma
   * barata sería una cabecera `Idempotency-Key` con su tabla de claves y su TTL;
   * la forma correcta es notar que el nombre YA identifica al perfil para la
   * persona que lo elige en el wizard, y hacer que la base lo haga cumplir. Con
   * `(store_id, lower(name))` único, dos POST idénticos en paralelo terminan
   * necesariamente en una sola fila, sin estado extra que expirar.
   *
   * ## Por qué 409 y no 200 con el perfil existente
   *
   * Devolver 200 con el perfil que ya existía es la respuesta cómoda y es
   * peligrosa: quien envía "AIU obras" con una configuración nueva recibiría un
   * 200 y un cuerpo con la configuración VIEJA, y creería que sus tarifas se
   * guardaron. En un módulo cuya salida es un XML con el IVA que se declara a la
   * DIAN, un guardado que no ocurrió y se anuncia como exitoso es peor que un
   * error visible.
   *
   * El 409 lleva `existing_profile_id` en `details` justamente para que el
   * frontend pueda distinguir los dos casos que llegan por la misma puerta: el
   * doble clic accidental —mismo nombre, nada más que informar, se navega al
   * perfil creado— y el choque real de nombres, donde hay que pedir otro.
   *
   * ## Por qué también lo emiten editar y clonar
   *
   * Renombrar un perfil al nombre de otro, o clonar hacia un nombre tomado,
   * violan el mismo índice. Si sólo la creación tradujera el error, las otras
   * dos rutas devolverían 500 por el mismo hecho.
   */
  INVOICING_PROFILE_004: {
    code: 'INVOICING_PROFILE_004',
    httpStatus: 409,
    devMessage:
      'A billing profile with that name already exists in this store (unique index on store_id + lower(name))',
  },

  /**
   * Borrado de un perfil que facturas ya timbradas referencian.
   *
   * 409 y no 400: la petición está bien formada y el permiso es correcto; lo que
   * la impide es el ESTADO del recurso. La FK
   * `invoices.profile_id → invoice_profiles(id) ON DELETE RESTRICT` ya lo
   * bloquearía a nivel de base, pero como error de Prisma sin traducir sería un
   * 500 sin explicación. Este código es la versión legible del mismo NO, con el
   * conteo en `details` para que el diálogo diga cuántas facturas y ofrezca
   * desactivar en su lugar.
   *
   * El historial de versiones NO se puede borrar aunque el perfil sí: es lo que
   * hace reproducible una factura de hace dos años.
   */
  INVOICING_PROFILE_003: {
    code: 'INVOICING_PROFILE_003',
    httpStatus: 409,
    devMessage:
      'Billing profile cannot be deleted because stamped invoices reference it. The FK is ON DELETE RESTRICT, so the database would refuse it anyway — this code is the readable version of the same refusal, with the invoice count in details and deactivation offered as the alternative',
  },

  /**
   * Versión inexistente de un perfil que sí existe.
   *
   * Separado de `INVOICING_PROFILE_001` porque el frontend hace dos cosas
   * distintas: ante el perfil ausente vuelve al listado, ante la versión ausente
   * se queda en el historial y sólo muestra un toast. Un solo código obligaría a
   * adivinar cuál de las dos por el texto del mensaje.
   */
  INVOICING_PROFILE_VERSION_001: {
    code: 'INVOICING_PROFILE_VERSION_001',
    httpStatus: 404,
    devMessage:
      'Requested version of an existing billing profile does not exist. Kept apart from INVOICING_PROFILE_001 because the frontend reacts differently: a missing profile sends the user back to the list, a missing version only raises a toast inside the history view',
  },
  /**
   * La PREVISUALIZACIÓN alcanzó un camino que reserva numeración.
   *
   * ## Qué protege
   *
   * `POST /profiles/:id/preview` proyecta el XML que produciría un perfil sin
   * transmitirlo (ADR-5). No numera, no firma, no persiste: por eso se puede
   * llamar N veces mientras el operador ajusta las tarifas, y por eso funciona
   * en una tienda que todavía no está habilitada ante la DIAN.
   *
   * `InvoiceNumberGenerator.generateNextNumber` mueve
   * `invoice_resolutions.current_number` DENTRO de un `pg_advisory_xact_lock`, y
   * un consecutivo autorizado que se toma y no se usa **no se recupera**: deja un
   * hueco en la numeración que la DIAN no perdona y que nadie nota hasta la
   * auditoría. Una previsualización que llegara a ese camino quemaría un
   * consecutivo por cada clic en «ver factura de muestra».
   *
   * ## Por qué es un error y no una guarda silenciosa
   *
   * `ProfilesModule` sustituye el token `InvoiceNumberGenerator` por
   * `PreviewNumberingGuard`, cuyo `generateNextNumber` lanza ESTE código. Así,
   * si mañana alguien añade al camino de previsualización una llamada que reserve
   * —directamente o a través de un servicio nuevo— el resultado es un 409
   * ruidoso, no un hueco en la numeración. Devolver un número inventado en vez de
   * fallar sería peor: el XML proyectado afirmaría un consecutivo que la
   * resolución no otorgó y quien lo compare contra la base creería que hay
   * corrupción.
   *
   * 409 y no 500: el servidor no falló. El estado del sistema —un camino de
   * lectura conectado a un camino de escritura fiscal— es lo que hace imposible
   * completar la operación, y eso es un conflicto, no un error interno.
   */
  INVOICING_PREVIEW_001: {
    code: 'INVOICING_PREVIEW_001',
    httpStatus: 409,
    devMessage:
      'The profile preview path reached numbering reservation. Preview must never move invoice_resolutions.current_number: an authorized consecutive taken and not used is unrecoverable. ProfilesModule swaps the InvoiceNumberGenerator token for PreviewNumberingGuard so this fails loudly instead of burning a consecutive per preview',
  },

  /**
   * La muestra de la previsualización no es utilizable.
   *
   * Cubre exactamente dos formas de muestra imposible, y las dos son ambigüedad
   * sobre el VALOR DEL CONTRATO —el número del que dependen la base gravable y
   * el piso legal del art. 462-1—, así que ninguna se puede resolver adivinando:
   *
   * · `lines` y `contract_value` a la vez. Los dos definen el contrato y no hay
   *   forma de saber cuál manda. Elegir uno por precedencia produciría un
   *   desglose que cuadra consigo mismo mientras contradice lo que el operador
   *   escribió — que es justo la confianza falsa que la previsualización existe
   *   para no dar.
   * · Ninguno de los dos. No hay nada que proyectar.
   * · La porción AIU declarada excede el valor del contrato. No es ambigüedad
   *   sino imposibilidad aritmética —el AIU es una PARTE del contrato, no un
   *   recargo—, y el resultado sería una línea de costo reembolsable negativa.
   *
   * Es 422 y no 400 porque la petición está bien FORMADA: el DTO valida cada
   * campo por separado sin problema. Lo que falla es la relación entre ellos,
   * que es semántica. La distinción importa en el frontend: un 400 se muestra
   * como «revisa el formulario» y un 422 puede señalar la contradicción concreta.
   *
   * No confundir con `INVOICING_PREVIEW_001`, que es el caso en que la
   * previsualización intentó CONSUMIR numeración fiscal: ése es un defecto del
   * servidor, no de la muestra.
   */
  INVOICING_PREVIEW_002: {
    code: 'INVOICING_PREVIEW_002',
    httpStatus: 422,
    devMessage:
      'The preview sample is unusable: it declares both `lines` and `contract_value` (which both define the contract value, leaving the taxable base and the art. 462-1 floor ambiguous), neither of them, or an aiu_value larger than the contract (which would make the reimbursable-cost line negative). Do not pick one by precedence — the resulting breakdown would be self-consistent and still contradict what the operator typed',
  },

  INVOICING_AIU_006: {
    code: 'INVOICING_AIU_006',
    httpStatus: 422,
    devMessage:
      'The invoice declares an aiu_regime that is none of the THREE known taxable bases: emission is refused rather than coerced to a default, because E.T. 462-1 (taxes A+I+U, 10% legal floor), Decreto 1372/1992 (taxes only Utilidad, no floor) and subtotal (declines AIU treatment and taxes the whole contract including the reimbursable cost, no floor) are incompatible bases, and picking one would change the VAT declared with no trace that it was guessed. A MISSING base is not this error: it falls back to the store setting, and then to the same conservative et_462_1 default the creation path uses, both logged. The column is still named aiu_regime for compatibility; what it holds is the base, and subtotal is a legal value in it with no regime to collapse to',
  },
  /**
   * DIVISA — la factura electrónica colombiana se emite SIEMPRE en pesos
   * (Res. DIAN 000042/2020 art. 73; Oficios 901544 y 903436 de 2020; Concepto
   * 1509 de 2024). La divisa no cambia `cbc:DocumentCurrencyCode`: se DECLARA
   * en `cac:PaymentExchangeRate`. Estos dos códigos cubren los únicos casos en
   * que esa declaración no se puede construir, y ninguno de los dos puede
   * resolverse adivinando una tasa: una tasa inventada es una factura con un
   * valor en pesos que no corresponde a la operación.
   */
  INVOICING_TRM_001: {
    code: 'INVOICING_TRM_001',
    httpStatus: 422,
    devMessage:
      'Could not resolve the official TRM for the exchange rate date and no manual rate was supplied; never guess a rate',
  },
  INVOICING_CURRENCY_001: {
    code: 'INVOICING_CURRENCY_001',
    httpStatus: 422,
    devMessage:
      'Non-USD currency requires either a manual exchange rate or the USD cross rate for the date: the TRM only quotes USD/COP, so any other currency needs a second leg Vendix does not source',
  },
  /**
   * SOLICITUD DE FACTURA NOMINATIVA INEXISTENTE O YA RECLAMADA.
   *
   * `processRequest` era el único controlador de la familia que lanzaba
   * `NotFoundException('INVOICE_DATA_REQUEST_NOT_FOUND_OR_NOT_SUBMITTED')` —un
   * identificador en mayúsculas, no un mensaje—. Sin `error_code` el frontend no
   * tenía catálogo al que ir y le pintaba al comerciante el nombre literal de la
   * constante. Un solo código cubre los dos casos porque la acción del usuario
   * es la misma en ambos: refrescar la lista y mirar en qué estado quedó.
   */
  INVOICING_DATA_REQUEST_001: {
    code: 'INVOICING_DATA_REQUEST_001',
    httpStatus: 404,
    devMessage:
      'Invoice data request not found for this store, or it is no longer in the submitted state',
  },
  /**
   * ENLACE PÚBLICO INVÁLIDO. El token no corresponde a ninguna solicitud.
   *
   * Los tres códigos que siguen viajan al CLIENTE FINAL, no al comerciante: son
   * los del formulario público post-venta donde el comprador escribe sus datos
   * fiscales. Por eso se separan por causa —enlace inválido, enlace vencido,
   * enlace ya usado—: las tres tienen salidas distintas y decirle «error» a las
   * tres deja al comprador sin saber si debe pedir un enlace nuevo o si su
   * factura ya está emitida.
   */
  INVOICING_DATA_REQUEST_002: {
    code: 'INVOICING_DATA_REQUEST_002',
    httpStatus: 404,
    devMessage: 'Invoice data request link is invalid or no longer exists',
  },
  /** Enlace vencido: `expires_at` en el pasado, o estado `expired`. */
  INVOICING_DATA_REQUEST_003: {
    code: 'INVOICING_DATA_REQUEST_003',
    httpStatus: 410,
    devMessage: 'Invoice data request link has expired',
  },
  /** Enlace ya usado: los datos se enviaron o la factura ya se emitió. */
  INVOICING_DATA_REQUEST_004: {
    code: 'INVOICING_DATA_REQUEST_004',
    httpStatus: 409,
    devMessage:
      'Invoice data request has already been submitted or completed; the link accepts data only once',
  },
  /**
   * P1-B — mismo `document_number` ya existe en la organización con un
   * `document_type` DECLARADO que difiere del que el comprador acaba de
   * escribir en el formulario público del token. Reusar esa ficha
   * sobrescribiendo en silencio inventaría un hecho sobre un cliente que la
   * tienda ya conocía con otro tipo; crear un segundo usuario duplicaría el
   * `document_number` bajo la misma organización. Se bloquea para que un
   * humano decida — no hay una tercera opción segura.
   */
  INVOICING_DATA_REQUEST_005: {
    code: 'INVOICING_DATA_REQUEST_005',
    httpStatus: 409,
    devMessage:
      'Existing customer with this document_number already has a declared document_type that differs from the one submitted in the token form',
  },
  /**
   * REENVÍO DE FACTURA (E.6, `POST /store/invoicing/:id/deliver`).
   *
   * Los tres códigos cubren el ciclo del reenvío a un correo distinto del
   * capturado en la factura. Deliberadamente NO se usa `@IsEmail()` en el DTO:
   * eso haría que Nest respondiera 400 `SYS_VALIDATION_001` antes de llegar al
   * servicio, y el contrato de esta feature pide un 422 de dominio con código
   * propio. La validación de formato vive en el servicio con `isEmail()` de
   * `class-validator` en modo standalone.
   */
  INVOICING_DELIVERY_001: {
    code: 'INVOICING_DELIVERY_001',
    httpStatus: 422,
    devMessage: 'Destination email is missing or has an invalid format',
  },
  /** Una factura en `draft` no se puede reenviar: todavía no es un documento emitido. */
  INVOICING_DELIVERY_002: {
    code: 'INVOICING_DELIVERY_002',
    httpStatus: 409,
    devMessage: 'Cannot deliver a draft invoice; it has not been issued yet',
  },
  /**
   * El proveedor de correo (`EmailService`) devolvió `success: false`. La traza
   * en `invoice_delivery_events` ya quedó escrita con `status: 'error'` y
   * `provider_error` ANTES de lanzar esta excepción, para que el fallo del
   * proveedor no borre la evidencia de que se intentó.
   */
  INVOICING_DELIVERY_003: {
    code: 'INVOICING_DELIVERY_003',
    httpStatus: 502,
    devMessage: 'Email provider failed to send the invoice delivery',
  },
  /**
   * LA NOTA CRÉDITO EXCEDE EL SALDO ACREDITABLE DE SU FACTURA — la suma de
   * esta nota más las notas ya `accepted` contra la misma factura padre supera
   * el `total_amount` de esa factura.
   *
   * POR QUÉ ACUMULADO Y NO NOTA A NOTA. Validar cada nota contra el total de
   * la factura deja pasar N notas que individualmente caben y en conjunto no:
   * tres notas del 50 % sobre una factura de $100 son $150 acreditados sobre
   * $100 facturados. El límite es del CONJUNTO, así que el cálculo tiene que
   * partir del saldo restante, no del total bruto.
   *
   * POR QUÉ SÓLO LAS `accepted` CUENTAN. Una nota en `draft` o `rejected` no
   * acreditó nada: incluirla bloquearía notas legítimas por documentos que la
   * DIAN nunca recibió o devolvió. El saldo se mide por lo que efectivamente
   * quedó emitido.
   *
   * 422 y no 400: el cuerpo está bien formado y es válido por sí mismo; lo que
   * falla es la regla de negocio contra el estado acumulado del padre.
   */
  INVOICING_CREDIT_NOTE_001: {
    code: 'INVOICING_CREDIT_NOTE_001',
    httpStatus: 422,
    devMessage:
      'Credit note exceeds the remaining creditable balance of its parent invoice',
  },
  INVOICING_NOTE_SOURCE_001: {
    code: 'INVOICING_NOTE_SOURCE_001',
    httpStatus: 422,
    devMessage:
      'Invoice note source item is missing, ambiguous, or does not belong to the corrected invoice',
  },
  /** QUI-1370 — reembolsos que una nota crédito manual dice incluir. */
  INVOICING_NOTE_REFUND_001: {
    code: 'INVOICING_NOTE_REFUND_001',
    httpStatus: 409,
    devMessage:
      'Los reembolsos de esta venta cambiaron. Vuelve a elegir cuáles incluye la nota.',
  },
  INVOICING_NOTE_REFUND_002: {
    code: 'INVOICING_NOTE_REFUND_002',
    httpStatus: 422,
    devMessage:
      'Esas unidades ya se devolvieron en un reembolso. Marca que la nota lo incluye o corrige las cantidades.',
  },
  INVOICING_NOTE_REFUND_003: {
    code: 'INVOICING_NOTE_REFUND_003',
    httpStatus: 409,
    devMessage:
      'Otra nota crédito ya incluye este reembolso. Si falta una parte, crea la nota desde la factura.',
  },
  INVOICING_NOTE_REFUND_004: {
    code: 'INVOICING_NOTE_REFUND_004',
    httpStatus: 422,
    devMessage:
      'La nota no tiene ningún producto de ese reembolso. Desmárcalo o agrega esos productos a la nota.',
  },
  // QUI-1383 — nota crédito por lo que volvió de una entrega parcial.
  INVOICING_RETURN_NOTE_001: {
    code: 'INVOICING_RETURN_NOTE_001',
    httpStatus: 409,
    devMessage: 'Esta devolución ya se resolvió. Actualiza la pantalla para ver cómo quedó.',
  },
  INVOICING_RETURN_NOTE_002: {
    code: 'INVOICING_RETURN_NOTE_002',
    httpStatus: 409,
    devMessage:
      'Estos productos ya se están reponiendo al cliente. Anula primero la reposición para hacer la nota crédito.',
  },
  INVOICING_RETURN_NOTE_003: {
    code: 'INVOICING_RETURN_NOTE_003',
    httpStatus: 409,
    devMessage:
      'La nota crédito de la entrega parcial ya incluye productos de este reembolso. No necesita otra nota.',
  },
  INVOICING_RETURN_NOTE_004: {
    code: 'INVOICING_RETURN_NOTE_004',
    httpStatus: 409,
    devMessage:
      'La nota crédito de la entrega parcial ya incluye una parte de este reembolso. Para lo que falta, crea la nota desde la factura con esas unidades.',
  },
  INVOICING_RETURN_NOTE_005: {
    code: 'INVOICING_RETURN_NOTE_005',
    httpStatus: 409,
    devMessage:
      'Ya hay una nota crédito sin aceptar por estas unidades de una entrega parcial. Confirma que son otras (confirm_repeated_units) para crear una nota más.',
  },
  INVOICING_REFUND_UNCONFIRMED_001: {
    code: 'INVOICING_REFUND_UNCONFIRMED_001',
    httpStatus: 409,
    devMessage:
      'La pasarela todavía no confirma este reembolso, así que aún no se puede crear su nota crédito. Cuando lo confirme, o lo resuelvas en la orden, vuelve a intentarlo.',
  },
  INVOICING_NOTE_LIMIT_001: {
    code: 'INVOICING_NOTE_LIMIT_001',
    httpStatus: 422,
    devMessage:
      'Credit note exceeds the remaining source-item or invoice credit limit',
  },
  /**
   * VENTA COBRADA SIN DOCUMENTO FISCAL — el dinero entró pero la venta no
   * quedó respaldada por ningún documento fiscal emitido.
   *
   * POR QUÉ EXISTE ESTE CÓDIGO. El carril de emisión abandonaba en silencio
   * cuando no había factura que emitir, de modo que una venta cobrada podía
   * quedarse sin respaldo sin que nada lo registrara. Un abandono silencioso
   * es indistinguible de un éxito: sin un código propio, la constancia de que
   * la venta quedó descubierta no existe en ninguna parte y nadie puede
   * reclamarla después.
   *
   * 409 y no 422: no es un cuerpo que se pueda corregir y reenviar, sino un
   * conflicto entre dos hechos ya ocurridos — el cobro existe, el documento
   * no. La acción correctiva es emitir el documento faltante, no reformular la
   * petición.
   */
  INVOICING_FISCAL_COVERAGE_001: {
    code: 'INVOICING_FISCAL_COVERAGE_001',
    httpStatus: 409,
    devMessage: 'Sale was charged without an issued fiscal document',
  },
  /**
   * QUI-684 — la OC no tiene todos los datos que exige el documento soporte.
   * El detalle viaja en `details.missing` (`{ code, field, label, target }[]`)
   * para que el modal liste exactamente qué falta. 422: el cuerpo es válido,
   * lo que falla es el estado de la compra/proveedor. No se crea nada.
   */
  INVOICING_SUPPORT_PO_001: {
    code: 'INVOICING_SUPPORT_PO_001',
    httpStatus: 422,
    devMessage:
      'La orden de compra no tiene todos los datos obligatorios para el documento soporte',
  },
  /**
   * QUI-684 — la OC ya tiene un documento soporte vigente (no anulado). Una OC
   * solo puede tener uno; el índice único parcial
   * `invoices_po_active_support_document_key` lo garantiza también ante dos
   * POST concurrentes. `details.active_document` = `{ id, invoice_number, status }`.
   */
  INVOICING_SUPPORT_PO_002: {
    code: 'INVOICING_SUPPORT_PO_002',
    httpStatus: 409,
    devMessage: 'La orden de compra ya tiene un documento soporte vigente',
  },
  /**
   * IDENTIDAD FISCAL DEL EMISOR INCOMPLETA — lo lanza el resolvedor estricto
   * (`resolveTenantFiscalIdentity`) cuando falta `legal_name`,
   * `municipality_code` o `department`.
   *
   * POR QUÉ UN SOLO CÓDIGO Y NO TRES. Los códigos se dividen por PANTALLA a la
   * que hay que ir, no por campo (mismo criterio que `INVOICING_PREVALIDATION_*`).
   * Los tres campos se llenan en el mismo sitio —la identidad fiscal del
   * tenant—, así que un solo código con `details.missing` nombrando TODOS los
   * huecos manda al operador una sola vez y con la lista completa, en vez de
   * hacerle descubrirlos de a uno por reintento.
   *
   * POR QUÉ 422 Y NO 500. El problema no es que Vendix se rompiera: es que el
   * tenant no ha declarado su municipio DIAN. El resolvedor ya lo diagnostica
   * con precisión —dice el NIT, el campo ausente y dónde llenarlo— y ese
   * diagnóstico se perdía entero al degradarse a `SYS_INTERNAL_001`, dejando al
   * operador con «Error interno del servidor» ante un PDF que nunca iba a salir.
   *
   * `details` lleva `nit`, `missing_field` (el que cortó) y `missing` (todos),
   * más el `cta` al wizard fiscal, igual que `FISCAL_VAT_NOT_RESPONSIBLE_001`.
   */
  FISCAL_IDENTITY_INCOMPLETE: {
    code: 'FISCAL_IDENTITY_INCOMPLETE',
    httpStatus: 422,
    devMessage:
      'Issuer fiscal identity is missing a field required to issue (legal_name, municipality_code or department)',
  },
  FISCAL_CONFIG_INCOMPLETE: {
    code: 'FISCAL_CONFIG_INCOMPLETE',
    httpStatus: 412,
    devMessage: 'Fiscal configuration is incomplete for this accounting entity',
  },
  /**
   * `ModuleFlowGuard` cerró la petición: el área fiscal que gobierna el módulo
   * (`invoicing`, `accounting`, `payroll`…) está inactiva para el tenant.
   *
   * Es la PRIMERA puerta que atraviesa cualquier llamada al módulo, y lanzaba
   * `ForbiddenException` con un texto en inglés dirigido al desarrollador. Sin
   * `error_code`, `parseApiError` caía en `DEFAULT_ERROR_MESSAGE` y el operador
   * leía «Ocurrió un error» ante una situación que tiene una corrección
   * concreta y de un solo clic: activar el área en el wizard fiscal.
   *
   * `details.area` viaja para que el frontend pueda enlazar la sección correcta.
   */
  FISCAL_AREA_INACTIVE: {
    code: 'FISCAL_AREA_INACTIVE',
    httpStatus: 403,
    devMessage: 'Fiscal area is inactive for this tenant',
  },
  /**
   * FQ4 (RQ4.1) — generar obligaciones con IVA a cargo sin periodicidad
   * declarada. Llega dentro del `PreflightResult` (no se crea nada) y como
   * error cuando el llamador no lee la prevalidación.
   */
  FISCAL_OBLIGATION_NO_PERIODICITY: {
    code: 'FISCAL_OBLIGATION_NO_PERIODICITY',
    httpStatus: 422,
    devMessage:
      'Configura la periodicidad del IVA (bimestral o cuatrimestral) para generar tus obligaciones.',
    suggested_action: {
      label: 'Configurar en Identidad fiscal',
      route: '/admin/fiscal/identity',
    },
    field: 'vat_periodicity',
  },
  /**
   * FQ4 (RQ4.2) — la organización declara por tienda (`fiscal_scope` STORE) y
   * la operación pide una sola entidad fiscal sin decir cuál tienda.
   */
  FISCAL_STORE_REQUIRED_001: {
    code: 'FISCAL_STORE_REQUIRED_001',
    httpStatus: 422,
    devMessage:
      'Elige una tienda: tu organización declara impuestos por tienda y esta operación se hace tienda por tienda.',
    field: 'store_id',
  },
  /** FQ4 (RQ4.5) — presentar/aceptar una declaración sin archivo ni radicado. */
  FISCAL_DECLARATION_EVIDENCE_REQUIRED: {
    code: 'FISCAL_DECLARATION_EVIDENCE_REQUIRED',
    httpStatus: 422,
    devMessage:
      'Adjunta el archivo de la declaración presentada o escribe el número de radicado para continuar.',
    field: 'external_reference',
  },
  FISCAL_SCOPE_INVALID: {
    code: 'FISCAL_SCOPE_INVALID',
    httpStatus: 400,
    devMessage: 'Invalid fiscal scope for this operation',
  },
  FISCAL_RESOLUTION_MISSING: {
    code: 'FISCAL_RESOLUTION_MISSING',
    httpStatus: 412,
    devMessage: 'No active fiscal resolution exists for this document type',
  },
  FISCAL_RESOLUTION_EXHAUSTED: {
    code: 'FISCAL_RESOLUTION_EXHAUSTED',
    httpStatus: 409,
    devMessage: 'Fiscal resolution range is exhausted',
  },
  FISCAL_NUMBERING_CONTENTION: {
    code: 'FISCAL_NUMBERING_CONTENTION',
    httpStatus: 409,
    devMessage:
      'The resolution cursor changed between read and write (compare-and-set failed); no number was assigned',
  },
  FISCAL_IDEMPOTENCY_CONFLICT: {
    code: 'FISCAL_IDEMPOTENCY_CONFLICT',
    httpStatus: 409,
    devMessage: 'Fiscal retry is not idempotent',
  },
  FISCAL_SEND_IN_PROGRESS: {
    code: 'FISCAL_SEND_IN_PROGRESS',
    httpStatus: 409,
    devMessage: 'Invoice is already being transmitted to DIAN',
  },
  FISCAL_ACCOUNTING_BLOCKED: {
    code: 'FISCAL_ACCOUNTING_BLOCKED',
    httpStatus: 412,
    devMessage: 'Fiscal accounting is blocked until DIAN acceptance exists',
  },
  FISCAL_PERIOD_CLOSED: {
    code: 'FISCAL_PERIOD_CLOSED',
    httpStatus: 409,
    devMessage:
      'Fiscal period covering entry_date is closed; auto-entry cannot be posted',
  },
  /** C1 (Parte C) — el mes no está abierto (ya cerrado o cerrado en paralelo). */
  FISCAL_PERIOD_NOT_OPEN: {
    code: 'FISCAL_PERIOD_NOT_OPEN',
    httpStatus: 409,
    devMessage: 'El mes contable no está abierto: ya está cerrado.',
  },
  /** C1 (Parte C) — solo el dueño o un administrador reabre un mes cerrado. */
  FISCAL_PERIOD_REOPEN_FORBIDDEN: {
    code: 'FISCAL_PERIOD_REOPEN_FORBIDDEN',
    httpStatus: 403,
    devMessage:
      'Solo el dueño o un administrador puede reabrir un mes cerrado.',
  },
  /** C1 (Parte C) — reabrir exige un motivo de al menos 20 caracteres. */
  FISCAL_PERIOD_REOPEN_REASON_REQUIRED: {
    code: 'FISCAL_PERIOD_REOPEN_REASON_REQUIRED',
    httpStatus: 400,
    devMessage:
      'Escribe el motivo de la reapertura (mínimo 20 caracteres). Queda en el historial.',
    field: 'reason',
  },
  /** C1 (Parte C) — un año cerrado es irreversible (C. Comercio art. 57). */
  FISCAL_PERIOD_YEAR_LOCKED: {
    code: 'FISCAL_PERIOD_YEAR_LOCKED',
    httpStatus: 409,
    devMessage:
      'El año está cerrado y no se puede reabrir (C. Comercio art. 57).',
  },
  /** C1 (Parte C, r1 H2) — el cierre anual exige los 12 meses creados y cerrados. */
  FISCAL_PERIOD_YEAR_MONTHS_OPEN: {
    code: 'FISCAL_PERIOD_YEAR_MONTHS_OPEN',
    httpStatus: 409,
    devMessage:
      'Para cerrar el año, los 12 meses deben existir y estar cerrados.',
  },
  /** C1 (Parte C, r1 H3) — un mes cerrado no se borra (borrarlo lo reabriría). */
  FISCAL_PERIOD_DELETE_NOT_OPEN: {
    code: 'FISCAL_PERIOD_DELETE_NOT_OPEN',
    httpStatus: 409,
    devMessage:
      'Un mes cerrado no se puede eliminar. Si hace falta, reábrelo primero con su motivo.',
  },
  /** C1 (Parte C, r1 H19) — el mes tiene borradores pendientes y no se cierra. */
  FISCAL_PERIOD_HAS_DRAFT_ENTRIES: {
    code: 'FISCAL_PERIOD_HAS_DRAFT_ENTRIES',
    httpStatus: 409,
    devMessage:
      'El mes tiene asientos en borrador. Publícalos o elimínalos antes de cerrarlo.',
  },
  /** C1 (Parte C, r1 H1) — la sesión de cierre no tiene un mes contable que la cubra. */
  FISCAL_CLOSE_PERIOD_UNRESOLVED: {
    code: 'FISCAL_CLOSE_PERIOD_UNRESOLVED',
    httpStatus: 409,
    devMessage:
      'No se encontró el mes contable de este cierre. Revisa los meses en Contabilidad.',
  },
  /** C1 (Parte C, r1 H19) — este control no admite aprobación manual. */
  FISCAL_CLOSE_CHECK_NOT_OVERRIDABLE: {
    code: 'FISCAL_CLOSE_CHECK_NOT_OVERRIDABLE',
    httpStatus: 409,
    devMessage: 'Este control no se puede aprobar a mano; hay que arreglarlo.',
  },
  /** C1/C5 (Parte C, r5 H2) — el cierre anual es irreversible: solo dueño o admin. */
  FISCAL_ANNUAL_CLOSE_FORBIDDEN: {
    code: 'FISCAL_ANNUAL_CLOSE_FORBIDDEN',
    httpStatus: 403,
    devMessage:
      'Solo el dueño o un administrador puede cerrar el año. El cierre anual es irreversible (C. Comercio art. 57): hazlo después de que la asamblea apruebe los estados financieros.',
  },
  /** P1-2 (release #1900) — el cierre anual es irreversible: solo un año ya terminado. */
  FISCAL_ANNUAL_CLOSE_YEAR_NOT_ENDED: {
    code: 'FISCAL_ANNUAL_CLOSE_YEAR_NOT_ENDED',
    httpStatus: 409,
    devMessage:
      'El año todavía no ha terminado. El cierre anual es irreversible y solo se puede hacer cuando el año termine (hora de Colombia).',
  },
  /** C1 (Parte C, r1 H17) — la sesión cambió de estado en paralelo. */
  FISCAL_CLOSE_SESSION_STATE_CHANGED: {
    code: 'FISCAL_CLOSE_SESSION_STATE_CHANGED',
    httpStatus: 409,
    devMessage:
      'El cierre cambió mientras trabajabas. Recarga la página e inténtalo de nuevo.',
  },
  /** C2 (Parte C, r1 H9) — una exógena anulada no se recalcula. */
  FISCAL_DECLARATION_EXOGENOUS_VOIDED: {
    code: 'FISCAL_DECLARATION_EXOGENOUS_VOIDED',
    httpStatus: 409,
    devMessage:
      'Esta exógena está anulada y no se recalcula. Prepárala en Contabilidad → Retenciones y declaraciones → Exógena.',
  },
  /**
   * C2 (Parte C) — la exógena se prepara solo en Contabilidad → Retenciones y
   * declaraciones → Exógena. El servicio sobrescribe `suggested_action.route`
   * con el año (`?year=`).
   */
  FISCAL_DECLARATION_EXOGENOUS_MOVED: {
    code: 'FISCAL_DECLARATION_EXOGENOUS_MOVED',
    httpStatus: 422,
    devMessage:
      'La exógena se prepara en Contabilidad → Retenciones y declaraciones → Exógena.',
    suggested_action: {
      label: 'Ir a Retenciones y declaraciones',
      route: '/admin/accounting/taxes/exogenous',
    },
  },
  /**
   * C7 (Parte C) — la configuración DIAN usa el NIT de la identidad fiscal; no
   * se guarda con un NIT distinto.
   */
  DIAN_CONFIG_NIT_MISMATCH_001: {
    code: 'DIAN_CONFIG_NIT_MISMATCH_001',
    httpStatus: 400,
    devMessage:
      'El NIT de la configuración DIAN debe ser el mismo de la identidad fiscal. Cámbialo en Identidad fiscal.',
    suggested_action: {
      label: 'Editar en Identidad fiscal',
      route: '/admin/fiscal/identity',
    },
    field: 'nit',
  },
  /**
   * C7 (Parte C, r4 H5) — una configuración DIAN habilitada en producción
   * conserva el NIT del certificado; no se reescribe con el NIT nuevo de la
   * identidad fiscal.
   */
  DIAN_CONFIG_NIT_REENABLE_001: {
    code: 'DIAN_CONFIG_NIT_REENABLE_001',
    httpStatus: 409,
    devMessage:
      'Esta configuración DIAN está habilitada en producción con el NIT anterior. Vuelve a habilitar la DIAN con el NIT nuevo.',
    field: 'nit',
  },
  FISCAL_DOCUMENT_UNSUPPORTED: {
    code: 'FISCAL_DOCUMENT_UNSUPPORTED',
    httpStatus: 501,
    devMessage:
      'This fiscal document type is not implemented for DIAN own software',
  },
  // F4 — Gate "no responsable de IVA". El comercio NO es responsable de IVA
  // ante la DIAN (fiscal_data: O-49 sin O-48, o régimen SIMPLIFICADO): no
  // puede asignar IVA a un producto ni cobrarlo en una venta. `details`
  // incluye `context: 'product' | 'sale'` y `cta: '/admin/fiscal/wizard'`.
  FISCAL_VAT_NOT_RESPONSIBLE_001: {
    code: 'FISCAL_VAT_NOT_RESPONSIBLE_001',
    httpStatus: 412,
    devMessage:
      'Commerce is not VAT responsible (DIAN): cannot assign or charge IVA',
  },
  // B4 — Gate "no responsable de INC". El comercio NO declara O-33 en su RUT
  // (casilla 53): no puede asignar INC a una tarifa de envío ni cobrarlo en
  // una venta. `details` incluye `context: 'shipping'`,
  // `cta: '/admin/fiscal/wizard'` y `reason`.
  FISCAL_INC_NOT_RESPONSIBLE_001: {
    code: 'FISCAL_INC_NOT_RESPONSIBLE_001',
    httpStatus: 412,
    devMessage:
      'Commerce is not INC responsible (DIAN): cannot assign or charge INC',
  },
  // B5 — Reparación de la copia del impuesto del envío bloqueada: la orden
  // está cancelada/devuelta, la copia no se puede completar desde su tarifa,
  // o `clear` choca con un asiento de venta ya contabilizado. `details`
  // lleva `order_id` y el motivo (`state`, `reason` o `entry_number`).
  ORD_SHIPPING_TAX_REPAIR_BLOCKED_001: {
    code: 'ORD_SHIPPING_TAX_REPAIR_BLOCKED_001',
    httpStatus: 409,
    devMessage:
      'Shipping tax copy cannot be repaired in this state (cancelled/refunded order, unresolvable rate, or posted sale entry)',
  },
  /**
   * Art. 616-1 ET / Res. 000165 de 2023: the POS electronic equivalent document
   * only supports sales up to 5 UVT. Above that the electronic sales invoice is
   * mandatory, which requires an identified buyer — so an anonymous sale over the
   * limit must be stopped BEFORE it commits, not corrected afterwards with a
   * credit note.
   *
   * `details` carries `uvt_value`, `limit_cop`, `total_amount` and `channel` so
   * the UI can tell the cashier exactly how far over the limit the sale is.
   */
  FISCAL_UVT_INVOICE_REQUIRED: {
    code: 'FISCAL_UVT_INVOICE_REQUIRED',
    httpStatus: 412,
    devMessage:
      'Anonymous sale exceeds the 5 UVT limit for a POS equivalent document; an identified buyer is required to issue the electronic invoice',
  },

  /**
   * Raised by `EncryptionService.encrypt()` when running with NODE_ENV=production
   * and no `DIAN_ENCRYPTION_KEY`. Without it the service would derive its key
   * from a source checked into the repository, so the DIAN Software-PIN and the
   * certificate password would be stored recoverable by anyone with the repo.
   *
   * Reads are deliberately NOT blocked: an environment that already ran without
   * the variable must keep opening its old ciphertext. Only NEW secrets are
   * refused, which is the narrowest control that still prevents the leak.
   */
  FISCAL_ENCRYPTION_KEY_MISSING: {
    code: 'FISCAL_ENCRYPTION_KEY_MISSING',
    httpStatus: 500,
    devMessage:
      'DIAN_ENCRYPTION_KEY is not set: refusing to encrypt a new secret with the repository-visible fallback key in production',
  },

  // Payroll
  PAYROLL_FIND_001: {
    code: 'PAYROLL_FIND_001',
    httpStatus: 404,
    devMessage:
      'No encontramos al empleado. Puede que se haya eliminado.',
  },
  PAYROLL_FIND_002: {
    code: 'PAYROLL_FIND_002',
    httpStatus: 404,
    devMessage:
      'No encontramos la nómina. Puede que se haya eliminado.',
  },
  PAYROLL_FIND_003: {
    code: 'PAYROLL_FIND_003',
    httpStatus: 404,
    devMessage:
      'No encontramos el detalle de ese empleado en la nómina.',
  },
  PAYROLL_CREATE_001: {
    code: 'PAYROLL_CREATE_001',
    httpStatus: 400,
    devMessage:
      'No pudimos crear el empleado. Revisa los datos e inténtalo de nuevo.',
  },
  PAYROLL_CREATE_002: {
    code: 'PAYROLL_CREATE_002',
    httpStatus: 400,
    devMessage:
      'No pudimos crear la nómina. Revisa los datos e inténtalo de nuevo.',
  },
  PAYROLL_DUP_001: {
    code: 'PAYROLL_DUP_001',
    httpStatus: 409,
    devMessage:
      'Ya existe un empleado con ese código. Usa otro código.',
  },
  PAYROLL_DUP_002: {
    code: 'PAYROLL_DUP_002',
    httpStatus: 409,
    devMessage:
      'Ya existe un empleado con ese documento.',
  },
  PAYROLL_DUP_003: {
    code: 'PAYROLL_DUP_003',
    httpStatus: 409,
    devMessage:
      'Ya existe una nómina con ese número. Inténtalo de nuevo.',
  },
  // FV6 fix1: centros de costo de la tienda.
  PAYROLL_COST_CENTER_FIND_001: {
    code: 'PAYROLL_COST_CENTER_FIND_001',
    httpStatus: 404,
    devMessage: 'No encontramos ese centro de costo en esta tienda.',
  },
  PAYROLL_COST_CENTER_DUP_001: {
    code: 'PAYROLL_COST_CENTER_DUP_001',
    httpStatus: 409,
    devMessage: 'Ya existe un centro de costo con ese código o ese nombre en esta tienda.',
  },
  PAYROLL_COST_CENTER_IN_USE_001: {
    code: 'PAYROLL_COST_CENTER_IN_USE_001',
    httpStatus: 409,
    devMessage:
      'Este centro de costo tiene empleados activos. Pásalos a otro centro de costo antes de desactivarlo.',
  },
  PAYROLL_COST_CENTER_INACTIVE_001: {
    code: 'PAYROLL_COST_CENTER_INACTIVE_001',
    httpStatus: 409,
    devMessage: 'Ese centro de costo está inactivo. Actívalo o elige otro.',
  },
  PAYROLL_CROSS_STORE_FISCAL_001: {
    code: 'PAYROLL_CROSS_STORE_FISCAL_001',
    httpStatus: 409,
    devMessage:
      'Este empleado pertenece a otra tienda con un NIT distinto, por eso no se puede asociar a esta tienda.',
  },
  PAYROLL_ASSOCIATE_CONFIRM_001: {
    code: 'PAYROLL_ASSOCIATE_CONFIRM_001',
    httpStatus: 409,
    devMessage:
      'Este empleado ya existe en tu organización. Confirma si quieres asociarlo a esta tienda.',
  },
  PAYROLL_VALIDATE_001: {
    code: 'PAYROLL_VALIDATE_001',
    httpStatus: 400,
    devMessage:
      'Revisa los datos de la nómina: hay información incompleta o inválida.',
  },
  PAYROLL_STATUS_001: {
    code: 'PAYROLL_STATUS_001',
    httpStatus: 409,
    devMessage:
      'Esta nómina no puede pasar a ese estado desde el estado en que está.',
  },
  PAYROLL_PERIOD_DUP_001: {
    code: 'PAYROLL_PERIOD_DUP_001',
    httpStatus: 409,
    devMessage:
      'Uno o más empleados de esta nómina ya están en otra nómina del mismo periodo (aprobada, enviada o pagada). Quítalos de esta nómina o revierte la aprobación de la otra.',
  },
  // F7b · T7.3 (F7-R12): una sola nómina de la organización por periodo.
  PAYROLL_ORG_PERIOD_DUP_001: {
    code: 'PAYROLL_ORG_PERIOD_DUP_001',
    httpStatus: 409,
    devMessage: 'Ya existe la nómina de ese periodo de la organización.',
  },
  PAYROLL_REVERT_001: {
    code: 'PAYROLL_REVERT_001',
    httpStatus: 409,
    devMessage:
      'Esta nómina ya no se puede revertir: solo se revierte una nómina aprobada que no se ha pagado ni transmitido a la DIAN.',
  },
  /** QUI-1125 · DT-88: run approved before withholding tracking, not regularized. */
  PAYROLL_WHT_REG_001: {
    code: 'PAYROLL_WHT_REG_001',
    httpStatus: 409,
    devMessage:
      'Esta nómina se aprobó antes de que Vendix registrara la retención en la fuente de la nómina. Antes de marcarla como pagada, tu contador debe usar «Regularizar retención»: en la tienda, desde el detalle de la nómina; en la organización, desde Nómina › Nóminas, en el aviso «Retención por regularizar».',
  },
  /** QUI-1125 · DT-88: regularization requested on a run that does not need it. */
  PAYROLL_WHT_REG_002: {
    code: 'PAYROLL_WHT_REG_002',
    httpStatus: 409,
    devMessage:
      'Esta nómina no necesita regularizar su retención: no tiene retención en la fuente pendiente de registrar (se aprobó después del cambio, la DIAN ya la aceptó, ya se regularizó o no tiene retención).',
  },
  /** QUI-1125 · DT-88: the withholding tracking cutoff cannot be read (fail closed). */
  PAYROLL_WHT_REG_003: {
    code: 'PAYROLL_WHT_REG_003',
    httpStatus: 409,
    devMessage:
      'No se puede verificar el corte de retención; contacta a soporte. Mientras tanto esta nómina no se puede marcar como pagada ni regularizar su retención.',
  },
  PAYROLL_CALC_001: {
    code: 'PAYROLL_CALC_001',
    httpStatus: 400,
    devMessage:
      'No hay empleados activos para calcular la nómina. Agrega al menos uno.',
  },
  PAYROLL_PROVIDER_001: {
    code: 'PAYROLL_PROVIDER_001',
    httpStatus: 502,
    devMessage:
      'El proveedor de nómina electrónica no respondió bien. Inténtalo de nuevo en unos minutos.',
  },
  PAYROLL_PROVIDER_002: {
    code: 'PAYROLL_PROVIDER_002',
    httpStatus: 412,
    devMessage:
      'Falta habilitar la nómina electrónica con la DIAN. Completa la configuración para poder enviarla.',
  },
  PAYROLL_PERM_001: {
    code: 'PAYROLL_PERM_001',
    httpStatus: 403,
    devMessage:
      'No tienes permiso para ver o cambiar esta información de nómina.',
  },
  PAYROLL_BULK_001: {
    code: 'PAYROLL_BULK_001',
    httpStatus: 400,
    devMessage:
      'La carga masiva supera el máximo de empleados por archivo. Divide el archivo e inténtalo de nuevo.',
  },
  PAYROLL_BULK_002: {
    code: 'PAYROLL_BULK_002',
    httpStatus: 400,
    devMessage:
      'Hay filas del archivo con datos inválidos. Corrígelas e inténtalo de nuevo.',
  },
  PAYROLL_BULK_003: {
    code: 'PAYROLL_BULK_003',
    httpStatus: 400,
    devMessage:
      'El archivo repite un mismo documento. Deja una sola fila por empleado.',
  },
  PAYROLL_BULK_004: {
    code: 'PAYROLL_BULK_004',
    httpStatus: 400,
    devMessage:
      'Falta el correo del empleado: es obligatorio cuando se le crea un usuario.',
  },
  PAYROLL_BULK_005: {
    code: 'PAYROLL_BULK_005',
    httpStatus: 409,
    devMessage:
      'Ese usuario ya está vinculado a otro empleado.',
  },
  PAYROLL_BULK_006: {
    code: 'PAYROLL_BULK_006',
    httpStatus: 409,
    devMessage:
      'Ese nombre de usuario ya existe en tu organización. Usa otro.',
  },
  PAYROLL_BULK_007: {
    code: 'PAYROLL_BULK_007',
    httpStatus: 409,
    devMessage:
      'Ese correo ya existe en tu organización. Usa otro.',
  },
  PAYROLL_BULK_008: {
    code: 'PAYROLL_BULK_008',
    httpStatus: 400,
    devMessage:
      'No pudimos procesar uno de los empleados del archivo. Inténtalo de nuevo.',
  },
  PAYROLL_VALIDATE_002: {
    code: 'PAYROLL_VALIDATE_002',
    httpStatus: 400,
    devMessage:
      'Un usuario con rol de cliente no puede vincularse como empleado.',
  },
  PAYROLL_FISCAL_PROFILE_001: {
    code: 'PAYROLL_FISCAL_PROFILE_001',
    httpStatus: 400,
    devMessage:
      'Indica la tasa fija de retención: es obligatoria cuando el procedimiento de retención es el 2.',
  },
  PAYROLL_FISCAL_PROFILE_002: {
    code: 'PAYROLL_FISCAL_PROFILE_002',
    httpStatus: 404,
    devMessage:
      'No encontramos el perfil fiscal del empleado.',
  },
  PAYROLL_FISCAL_PROFILE_003: {
    code: 'PAYROLL_FISCAL_PROFILE_003',
    httpStatus: 400,
    devMessage:
      'No hay historial de ingresos de nómina suficiente para calcular la tasa fija semestral (art. 386 ET).',
  },

  // Payroll novelties
  NOV_FIND_001: {
    code: 'NOV_FIND_001',
    httpStatus: 404,
    devMessage:
      'No encontramos la novedad de nómina. Puede que se haya eliminado.',
  },
  NOV_VALIDATE_001: {
    code: 'NOV_VALIDATE_001',
    httpStatus: 400,
    devMessage:
      'El empleado no existe o está inactivo, por eso no se le puede registrar la novedad.',
  },
  NOV_VALIDATE_002: {
    code: 'NOV_VALIDATE_002',
    httpStatus: 400,
    devMessage:
      'A la novedad le falta la cantidad (horas, días o valor) que exige su tipo.',
  },
  NOV_STATUS_001: {
    code: 'NOV_STATUS_001',
    httpStatus: 409,
    devMessage:
      'Solo se pueden modificar o eliminar las novedades que están pendientes.',
  },

  // Accounting
  ACC_FIND_001: {
    code: 'ACC_FIND_001',
    httpStatus: 404,
    devMessage: 'La cuenta no existe en el plan de cuentas.',
  },
  ACC_FIND_002: {
    code: 'ACC_FIND_002',
    httpStatus: 404,
    devMessage: 'No encontramos ese asiento contable.',
  },
  ACC_FIND_003: {
    code: 'ACC_FIND_003',
    httpStatus: 404,
    devMessage: 'No encontramos ese periodo fiscal.',
  },
  ACC_ENTRY_FAILURE_NOT_FOUND: {
    code: 'ACC_ENTRY_FAILURE_NOT_FOUND',
    httpStatus: 404,
    devMessage:
      'No encontramos ese asiento automático pendiente en esta tienda. Vuelve a la lista de asientos pendientes y elige uno de los que aparecen.',
  },
  ACC_VALIDATE_001: {
    code: 'ACC_VALIDATE_001',
    httpStatus: 400,
    devMessage: 'Los datos contables no son válidos. Revisa el formulario.',
  },
  ACC_SOURCE_DOC_001: {
    code: 'ACC_SOURCE_DOC_001',
    httpStatus: 400,
    devMessage:
      'El documento origen elegido no existe o no pertenece a esta tienda. Elige un documento de la lista.',
  },
  ACC_SOURCE_DOC_002: {
    code: 'ACC_SOURCE_DOC_002',
    httpStatus: 404,
    devMessage:
      'No encontramos ese documento en esta tienda. Vuelve a la lista y ábrelo de nuevo.',
  },
  // QUI-1112 (FQ7): mapeos, PUC y asientos manuales con mensajes claros.
  ACC_MAPPING_001: {
    code: 'ACC_MAPPING_001',
    httpStatus: 400,
    devMessage:
      'La cuenta elegida no se puede usar en un mapeo: elige una cuenta auxiliar activa (las cuentas de agrupación no reciben asientos).',
  },
  ACC_MAPPING_002: {
    code: 'ACC_MAPPING_002',
    httpStatus: 400,
    devMessage: 'El concepto del mapeo no existe en el catálogo.',
  },
  ACC_ENTITY_ACCOUNT_001: {
    code: 'ACC_ENTITY_ACCOUNT_001',
    httpStatus: 400,
    devMessage:
      'La cuenta contable personalizada no se puede usar: debe existir en el plan de cuentas, estar activa, ser una subcuenta auxiliar (las cuentas de agrupación no reciben asientos) y pertenecer a la clase que corresponde.',
    field: 'account_code',
  },
  ACC_ACCOUNT_CODE_LOCKED: {
    code: 'ACC_ACCOUNT_CODE_LOCKED',
    httpStatus: 409,
    devMessage:
      'No se puede cambiar el código de una cuenta que ya tiene movimientos contables. Puedes cambiar su nombre, o desactivarla y crear una cuenta nueva con el código que necesitas.',
  },
  ACC_NOTE_CONCEPT_REQUIRED: {
    code: 'ACC_NOTE_CONCEPT_REQUIRED',
    httpStatus: 400,
    devMessage:
      'Una nota de contabilidad (asiento sin documento origen) necesita un concepto que explique el ajuste.',
    field: 'description',
  },
  ACC_VALIDATE_002: {
    code: 'ACC_VALIDATE_002',
    httpStatus: 400,
    devMessage: 'El rango de fechas no es válido.',
  },
  ACC_CONFLICT_001: {
    code: 'ACC_CONFLICT_001',
    httpStatus: 409,
    devMessage: 'La operación contable choca con datos existentes.',
  },
  ACC_PERM_001: {
    code: 'ACC_PERM_001',
    httpStatus: 403,
    devMessage: 'No tienes permiso para este recurso contable.',
  },
  CHART_ALREADY_SEEDED: {
    code: 'CHART_ALREADY_SEEDED',
    httpStatus: 409,
    devMessage:
      'Chart of accounts already exists for this tenant. Use force=true to reseed.',
  },
  MISSING_ACCOUNTING_ENTITY: {
    code: 'MISSING_ACCOUNTING_ENTITY',
    httpStatus: 409,
    devMessage:
      'Crea primero las entidades fiscales por tienda antes de sembrar el plan de cuentas.',
  },
  TAXES_ALREADY_SEEDED: {
    code: 'TAXES_ALREADY_SEEDED',
    httpStatus: 409,
    devMessage:
      'Default taxes already exist for this tenant. Use force=true to reseed.',
  },
  // DIAN Electronic Invoicing
  DIAN_CONFIG_001: {
    code: 'DIAN_CONFIG_001',
    httpStatus: 404,
    devMessage: 'DIAN configuration not found for this store',
  },
  DIAN_CONFIG_002: {
    code: 'DIAN_CONFIG_002',
    httpStatus: 409,
    devMessage: 'DIAN configuration already exists for this store',
  },
  DIAN_CONFIG_003: {
    code: 'DIAN_CONFIG_003',
    httpStatus: 409,
    devMessage:
      'No inheritable DIAN enablement exists for this configuration, or its current state does not allow inheriting one',
  },
  DIAN_CONFIG_004: {
    code: 'DIAN_CONFIG_004',
    httpStatus: 422,
    devMessage:
      'The software PIN does not match the one of the existing DIAN enablement for this NIT and software',
  },
  DIAN_CONFIG_005: {
    code: 'DIAN_CONFIG_005',
    httpStatus: 400,
    devMessage:
      'A production DIAN configuration requires Software ID and TestSetId with the UUID shape issued by the DIAN portal',
  },
  /** Ni la tienda ni la habilitación de origen tienen TestSetId: sin él no se puede emitir. */
  DIAN_CONFIG_006: {
    code: 'DIAN_CONFIG_006',
    httpStatus: 422,
    devMessage:
      'The DIAN enablement cannot be inherited yet: this configuration has no TestSetId and production emission requires one',
  },
  DIAN_CERT_001: {
    code: 'DIAN_CERT_001',
    httpStatus: 400,
    devMessage: 'Invalid certificate file',
  },
  DIAN_CERT_002: {
    code: 'DIAN_CERT_002',
    httpStatus: 400,
    devMessage: 'Invalid certificate password',
  },
  DIAN_CERT_003: {
    code: 'DIAN_CERT_003',
    httpStatus: 400,
    devMessage: 'Certificate expired',
  },
  DIAN_CERT_004: {
    code: 'DIAN_CERT_004',
    httpStatus: 400,
    devMessage: 'Certificate tax identifier does not match the fiscal entity',
  },
  DIAN_TEST_SET_001: {
    code: 'DIAN_TEST_SET_001',
    httpStatus: 412,
    devMessage:
      'DIAN test set evidence is required before production enablement',
  },
  /**
   * A previously submitted test set is still awaiting DIAN's verdict. Re-sending
   * would burn a second block of resolution numbers and DIAN would reject the
   * batch as duplicated, so the caller must poll `:id/test-set-status` instead.
   */
  DIAN_TEST_SET_002: {
    code: 'DIAN_TEST_SET_002',
    httpStatus: 409,
    devMessage:
      'A DIAN test set is already in progress for this configuration; poll its status instead of re-sending',
  },
  /** The resolution range has fewer numbers left than the test set requires. */
  DIAN_TEST_SET_003: {
    code: 'DIAN_TEST_SET_003',
    httpStatus: 412,
    devMessage:
      'The numbering resolution does not have enough remaining numbers for the test set required by this operation mode',
  },
  /**
   * There is no submitted batch to act upon: no ZipKey was ever persisted for
   * this configuration, so there is nothing to re-poll, diagnose or abandon.
   */
  DIAN_TEST_SET_004: {
    code: 'DIAN_TEST_SET_004',
    httpStatus: 412,
    devMessage:
      'This configuration has no submitted DIAN test set to inspect or abandon',
  },
  /**
   * Per-document diagnosis needs the document keys persisted with the batch.
   * Batches submitted before `documents[]` existed cannot be interrogated by
   * CUFE because the emission timestamp they were derived from was discarded.
   */
  DIAN_TEST_SET_005: {
    code: 'DIAN_TEST_SET_005',
    httpStatus: 412,
    devMessage:
      'The stored test set predates per-document evidence; re-send it to obtain diagnosable document keys',
  },
  /**
   * The test set must be emitted against a HABILITACIÓN resolution. Running it
   * against a production resolution burns real fiscal consecutives that can never
   * be reused, and stamps `TipoAmbiente=2` documents onto production numbering.
   */
  DIAN_TEST_SET_006: {
    code: 'DIAN_TEST_SET_006',
    httpStatus: 409,
    devMessage:
      'The test set requires a habilitación numbering resolution; the one provided belongs to production',
  },
  /**
   * The polled test-set job does not exist, was evicted, or belongs to another
   * fiscal configuration.
   *
   * Deliberately ONE code for all three: BullMQ job ids are global sequential
   * integers on a queue shared by every tenant, so distinguishing "no existe" from
   * "no es tuyo" would let a caller enumerate ids and learn that another tenant is
   * running a habilitación batch.
   */
  DIAN_TEST_SET_007: {
    code: 'DIAN_TEST_SET_007',
    httpStatus: 404,
    devMessage: 'DIAN test set job not found',
  },
  /**
   * Two active resolutions declare the SAME number and range, so which one a
   * caller gets depends on row order rather than on configuration.
   *
   * Why this is fatal rather than a warning: a consecutive already delivered to
   * DIAN can never be reused — DIAN rejects duplicated numbering permanently. Two
   * active twins advance `current_number` independently, so the one left behind
   * will re-issue numbers the other already sent, and every document it emits
   * from then on is dead on arrival. Failing to emit costs a legible error;
   * emitting costs the remainder of the range.
   */
  DIAN_TEST_SET_008: {
    code: 'DIAN_TEST_SET_008',
    httpStatus: 409,
    devMessage:
      'More than one active numbering resolution declares the same number and range; deactivate the duplicate before emitting',
  },
  /**
   * El NIT con el que se armaría el XML del emisor (fiscal_data de la tienda u
   * organización, que gana sobre `dian_configurations.nit`) no coincide con el NIT
   * de la configuración DIAN. La DIAN registra el set de pruebas contra el NIT de
   * la habilitación, así que enviar con otro emisor gasta el envío y la numeración
   * en documentos que no puede aceptar. Se detecta antes de reservar consecutivos.
   */
  /**
   * F5-R7: the test set was requested without what the DIAN needs (certificate,
   * Software ID, PIN, TestSetId). Answered with `details.pending` and ZERO calls
   * to the DIAN, so no consecutive is reserved.
   */
  DIAN_TEST_SET_010: {
    code: 'DIAN_TEST_SET_010',
    httpStatus: 412,
    devMessage:
      'The DIAN test set cannot run yet: required enablement data is missing (see details.pending)',
    suggested_action: {
      label: 'Completar la activación',
      route: '/admin/invoicing/activation',
    },
  },
  /** Otra configuración con el mismo NIT, software y tipo ya lo aprobó: se hereda. */
  DIAN_TEST_SET_ALREADY_APPROVED: {
    code: 'DIAN_TEST_SET_ALREADY_APPROVED',
    httpStatus: 409,
    devMessage:
      'DIAN already approved this test set for the same NIT, software and document type; inherit the enablement instead of sending it',
  },
  /** The DIAN configuration type has no test set in Vendix yet (QUI-1426). */
  DIAN_TEST_SET_011: {
    code: 'DIAN_TEST_SET_011',
    httpStatus: 422,
    devMessage:
      'There is no test set for this DIAN configuration type; nothing was sent to DIAN',
  },
  /**
   * The numbering is not a TEST range of the document the set sends. Rejected
   * even when unused: a real consecutive spent on a test is not recoverable.
   */
  DIAN_TEST_SET_012: {
    code: 'DIAN_TEST_SET_012',
    httpStatus: 422,
    devMessage:
      'The numbering resolution is not a test range of the document type this test set sends',
  },
  /** Set de pruebas del documento soporte (QUI-1426). */
  DIAN_SUPPORT_SET_001: {
    code: 'DIAN_SUPPORT_SET_001',
    httpStatus: 400,
    devMessage:
      'Invalid support-document test set quantities',
  },
  DIAN_SUPPORT_SET_002: {
    code: 'DIAN_SUPPORT_SET_002',
    httpStatus: 422,
    devMessage:
      'The support-document test set has no single-document diagnostic lane',
  },
  DIAN_SUPPORT_SET_003: {
    code: 'DIAN_SUPPORT_SET_003',
    httpStatus: 409,
    devMessage:
      'Held adjustment notes cannot be sent until DIAN accepts their support documents',
  },
  DIAN_SUPPORT_SET_004: {
    code: 'DIAN_SUPPORT_SET_004',
    httpStatus: 400,
    devMessage:
      'Invalid support-document test numbering',
  },
  DIAN_SUPPORT_SET_005: {
    code: 'DIAN_SUPPORT_SET_005',
    httpStatus: 422,
    devMessage:
      'The test set id belongs to another electronic document of the company',
  },
  DIAN_SUPPORT_SET_006: {
    code: 'DIAN_SUPPORT_SET_006',
    httpStatus: 409,
    devMessage:
      'Test numbering can never be activated or used for real documents',
  },
  DIAN_TEST_SET_009: {
    code: 'DIAN_TEST_SET_009',
    httpStatus: 422,
    devMessage:
      'Issuer NIT resolved for the test set differs from the DIAN configuration NIT; aborted before reserving numbering or calling DIAN',
  },
  /**
   * A RADIAN event references a document that DIAN never accepted. Events attach
   * to an existing electronic document by CUFE, so registering one against a
   * draft, rejected or not-yet-transmitted invoice would reference a key that does
   * not exist in the DIAN catalogue.
   */
  DIAN_EVENT_001: {
    code: 'DIAN_EVENT_001',
    httpStatus: 409,
    devMessage:
      'The referenced document is not accepted by DIAN or has no CUFE; a RADIAN event cannot reference it',
  },
  /**
   * Only the 030–034 event family is implemented. The endorsement/factoring range
   * (035–051) lives in the external `Tablas Referenciadas.xlsx`, so accepting an
   * arbitrary code would transmit an invented value that RADIAN rejects.
   */
  DIAN_EVENT_002: {
    code: 'DIAN_EVENT_002',
    httpStatus: 400,
    devMessage:
      'Unsupported RADIAN event code; only the 030-034 family is implemented',
  },
  /**
   * The event was already accepted by RADIAN for this document and code. Sending
   * it twice is a duplicate registration, not an update.
   */
  DIAN_EVENT_003: {
    code: 'DIAN_EVENT_003',
    httpStatus: 409,
    devMessage:
      'This RADIAN event code was already accepted for the referenced document',
  },
  /**
   * Events are only transmissible through the direct DIAN integration (software
   * propio). A third-party or mock provider has no `SendEventUpdateStatus`.
   */
  DIAN_EVENT_004: {
    code: 'DIAN_EVENT_004',
    httpStatus: 412,
    devMessage:
      'RADIAN events require the direct DIAN provider (software propio) to be active for this store',
  },
  /**
   * The negotiable-instrument events (035–051) carry data the reception family
   * does not: the operation type of numeral 14.1.2, the endorsement's `@listID`,
   * and the amounts of `InformacionNegociacion`.
   *
   * Raised BEFORE transmitting, on purpose. An incomplete event is rejected by
   * RADIAN against a consecutive already spent, and the DIAN's message names an
   * XPath rather than the field a merchant can fill. Refusing here with the
   * missing field named is both cheaper and recoverable.
   */
  DIAN_EVENT_005: {
    code: 'DIAN_EVENT_005',
    httpStatus: 422,
    devMessage:
      'RADIAN event is missing data the annex requires for its code (operation type, endorsement listID or negotiation amounts)',
  },
  /**
   * QUI-1188 · platform rail: 034 (aceptación tácita) only after the buyer
   * registered 032 and 3 business days lapsed without 031/033, and only when
   * DIAN confirms that state at registration time.
   */
  DIAN_EVENT_006: {
    code: 'DIAN_EVENT_006',
    httpStatus: 409,
    devMessage:
      'Tacit acceptance (034) is not allowed yet for this platform invoice (missing 032, claim/express acceptance registered, term not lapsed or DIAN state unconfirmed)',
  },
  /**
   * QUI-1188 · platform rail: Vendix is the ISSUER of platform invoices, so the
   * buyer-side events (030-033) and the negotiable-instrument family are not
   * offered; only 034 can be registered.
   */
  DIAN_EVENT_007: {
    code: 'DIAN_EVENT_007',
    httpStatus: 422,
    devMessage:
      'Only the tacit acceptance (034) can be registered by Vendix on a platform invoice; 030-033 are registered by the buyer',
  },
  DIAN_ENABLEMENT_001: {
    code: 'DIAN_ENABLEMENT_001',
    httpStatus: 412,
    devMessage: 'DIAN production enablement prerequisites are incomplete',
  },
  DIAN_PROVIDER_OWN_SOFTWARE_REQUIRED: {
    code: 'DIAN_PROVIDER_OWN_SOFTWARE_REQUIRED',
    httpStatus: 412,
    devMessage: 'DIAN production requires own-software mode for this tenant',
  },
  DIAN_CONN_001: {
    code: 'DIAN_CONN_001',
    httpStatus: 502,
    devMessage: 'DIAN connection test failed',
  },
  /**
   * `GetNumberingRange` no contestó: caída de red, timeout, o SOAP Fault (por
   * ejemplo `InvalidSecurity` cuando el certificado no firma el sobre).
   *
   * 502 y no 422: la consulta es READ-ONLY —no emite documentos ni reserva
   * numeración—, así que un fallo aquí nunca es culpa del payload del tenant;
   * es el servicio de la DIAN el que no respondió. Distinguirlo importa porque
   * esta consulta es la fuente autoritativa de la ClTec ligada a cada
   * resolución, y confundir «la DIAN no contestó» con «la DIAN dice que no
   * tienes ese rango» llevaría a teclear la clave a mano otra vez — que es
   * exactamente el defecto que produce el rechazo FAD06.
   */
  DIAN_NUMBERING_RANGE_001: {
    code: 'DIAN_NUMBERING_RANGE_001',
    httpStatus: 502,
    devMessage:
      'No se pudo consultar los rangos de numeración ante la DIAN (GetNumberingRange)',
  },
  DIAN_SEND_001: {
    code: 'DIAN_SEND_001',
    httpStatus: 422,
    devMessage: 'DIAN rejected the document',
  },
  DIAN_SEND_002: {
    code: 'DIAN_SEND_002',
    httpStatus: 504,
    devMessage: 'DIAN request timed out',
  },
  /**
   * `cbc:InvoicedQuantity/@unitCode` — la unidad de medida de una línea no se
   * pudo resolver contra el catálogo, y NO se inventa.
   *
   * La DIAN valida `@unitCode` contra su lista de códigos UN/ECE y valida además
   * la coherencia entre la cantidad y su unidad. Rellenar con `'EA'` una línea
   * cuya unidad real es kilos o metros produce un documento que declara piezas
   * donde hubo kilos: aceptado por el validador, falso ante la DIAN, e
   * irreversible una vez emitido. Se rechaza ANTES de gastar el consecutivo.
   *
   * `'EA'` sigue siendo legítimo —y se sigue emitiendo sin error— en los dos
   * casos donde SIGNIFICA algo: la línea libre sin producto, y el producto sin
   * unidad de stock declarada (se cuenta por unidades). Este código sólo aparece
   * cuando la unidad EXISTE pero no se pudo traducir: producto ilegible desde el
   * documento, o unidad del catálogo sin equivalencia UN/ECE en
   * `uom-uncefact.util.ts`.
   */
  DIAN_UNIT_CODE_001: {
    code: 'DIAN_UNIT_CODE_001',
    httpStatus: 422,
    devMessage:
      'No se pudo resolver la unidad de medida (unitCode) de una o más líneas del documento',
  },
  /**
   * La lectura del catálogo de unidades falló (base de datos). Es infraestructura
   * transitoria, no un dato mal capturado: 503 para que el cliente reintente en
   * vez de mandar al comerciante a corregir algo que está bien.
   *
   * Antes esto era un `catch {}` MUDO que devolvía el mapa a medias y hacía que
   * toda la factura se emitiera con `'EA'`. Tragarse el error no sólo emitía un
   * documento falso: impedía siquiera diagnosticarlo.
   */
  DIAN_UNIT_CODE_002: {
    code: 'DIAN_UNIT_CODE_002',
    httpStatus: 503,
    devMessage:
      'Fallo al leer el catálogo de unidades de medida para resolver los unitCode del documento',
  },
  // Coupons
  CPN_FIND_001: {
    code: 'CPN_FIND_001',
    httpStatus: 404,
    devMessage: 'Coupon not found',
  },
  CPN_DUP_001: {
    code: 'CPN_DUP_001',
    httpStatus: 409,
    devMessage: 'Coupon code already exists',
  },
  CPN_EXPIRED_001: {
    code: 'CPN_EXPIRED_001',
    httpStatus: 400,
    devMessage: 'Coupon expired or not yet valid',
  },
  CPN_LIMIT_001: {
    code: 'CPN_LIMIT_001',
    httpStatus: 400,
    devMessage: 'Coupon usage limit reached',
  },
  CPN_LIMIT_002: {
    code: 'CPN_LIMIT_002',
    httpStatus: 400,
    devMessage: 'Customer already used this coupon',
  },
  CPN_MIN_001: {
    code: 'CPN_MIN_001',
    httpStatus: 400,
    devMessage: 'Minimum purchase amount not met',
  },
  CPN_APPLY_001: {
    code: 'CPN_APPLY_001',
    httpStatus: 400,
    devMessage: 'Coupon not applicable to cart products',
  },
  CPN_VALIDATE_001: {
    code: 'CPN_VALIDATE_001',
    httpStatus: 400,
    devMessage: 'Coupon validation failed',
  },

  // ===== LAYAWAY (Plan Separé) =====
  LAY_FIND_001: {
    code: 'LAY_FIND_001',
    httpStatus: 404,
    devMessage: 'Layaway plan not found',
  },
  LAY_STATE_001: {
    code: 'LAY_STATE_001',
    httpStatus: 409,
    devMessage: 'Invalid layaway plan state transition',
  },
  // QUI-893 B2 — cancelling with money to give back needs the refund method
  // (cash / bank_transfer / card / wallet) so the money leaves a real place.
  LAY_REFUND_METHOD_REQUIRED_001: {
    code: 'LAY_REFUND_METHOD_REQUIRED_001',
    httpStatus: 400,
    devMessage: 'Elige cómo se le devuelve el dinero al cliente.',
  },
  // QUI-1498 — la cuota inicial y cada abono dicen por dónde entró el dinero.
  LAY_PAYMENT_METHOD_REQUIRED_001: {
    code: 'LAY_PAYMENT_METHOD_REQUIRED_001',
    httpStatus: 400,
    devMessage: 'Falta el medio de pago: elige cómo entró el dinero.',
  },
  // Medio apagado, o que se confirma o descuenta en otro flujo (billetera, Wompi).
  LAY_PAYMENT_METHOD_NOT_ALLOWED_001: {
    code: 'LAY_PAYMENT_METHOD_NOT_ALLOWED_001',
    httpStatus: 400,
    devMessage:
      'Ese medio no sirve para recibir dinero de un separado: elige otro, como efectivo o transferencia.',
  },
  // Mismo Idempotency-Key con otro cuerpo: no se guarda ni se responde lo viejo.
  LAY_REQUEST_CHANGED_001: {
    code: 'LAY_REQUEST_CHANGED_001',
    httpStatus: 409,
    devMessage:
      'El intento anterior sí se guardó. Revisa el separado antes de guardar otra vez con datos distintos.',
  },
  LAY_PAYMENT_001: {
    code: 'LAY_PAYMENT_001',
    httpStatus: 400,
    devMessage: 'Payment amount exceeds remaining balance',
  },
  LAY_INSTALLMENT_001: {
    code: 'LAY_INSTALLMENT_001',
    httpStatus: 400,
    devMessage: 'Installment amounts do not match remaining balance',
  },
  LAY_INSTALLMENT_002: {
    code: 'LAY_INSTALLMENT_002',
    httpStatus: 409,
    devMessage: 'Installment already paid',
  },
  LAY_INSTALLMENT_003: {
    code: 'LAY_INSTALLMENT_003',
    httpStatus: 404,
    devMessage: 'Installment does not belong to this layaway plan',
  },

  // ===== EMPLOYEE ADVANCES =====
  ADV_FIND_001: {
    code: 'ADV_FIND_001',
    httpStatus: 404,
    devMessage: 'Advance not found',
  },
  ADV_STATUS_001: {
    code: 'ADV_STATUS_001',
    httpStatus: 400,
    devMessage: 'Invalid advance status transition',
  },
  ADV_CHANGED_001: {
    code: 'ADV_CHANGED_001',
    httpStatus: 409,
    devMessage:
      'El adelanto cambió mientras lo mirabas. Actualiza la lista e intenta de nuevo.',
  },
  ADV_CANCEL_OTHER_STORE_001: {
    code: 'ADV_CANCEL_OTHER_STORE_001',
    httpStatus: 409,
    devMessage:
      'El dinero de este adelanto salió de la caja de otra tienda. Cancélalo desde esa tienda para que vuelva a su caja.',
  },
  ADV_PAYMENT_OTHER_STORE_001: {
    code: 'ADV_PAYMENT_OTHER_STORE_001',
    httpStatus: 409,
    devMessage:
      'El adelanto se entregó en otra tienda con su propia contabilidad. Recibe este efectivo desde esa tienda para que entre a su caja.',
  },
  PAYROLL_ADVANCE_CHANGED_001: {
    code: 'PAYROLL_ADVANCE_CHANGED_001',
    httpStatus: 409,
    devMessage:
      'Un adelanto cambió mientras se calculaba la nómina. Vuelve a calcularla.',
  },
  ADV_ALREADY_CANCELLED_001: {
    code: 'ADV_ALREADY_CANCELLED_001',
    httpStatus: 409,
    devMessage:
      'Este adelanto ya se había cancelado. Si el empleado devuelve lo que quedó pendiente, regístralo como un pago.',
  },
  ADV_VALIDATE_001: {
    code: 'ADV_VALIDATE_001',
    httpStatus: 400,
    devMessage: 'Employee not found or not active',
  },
  ADV_PAYMENT_001: {
    code: 'ADV_PAYMENT_001',
    httpStatus: 400,
    devMessage: 'Payment amount exceeds pending balance',
  },
  ADV_INSTALLMENT_001: {
    code: 'ADV_INSTALLMENT_001',
    httpStatus: 404,
    devMessage: 'Installment not found',
  },
  ADV_INSTALLMENT_002: {
    code: 'ADV_INSTALLMENT_002',
    httpStatus: 400,
    devMessage: 'Installment already paid',
  },
  ADV_INSTALLMENT_003: {
    code: 'ADV_INSTALLMENT_003',
    httpStatus: 400,
    devMessage:
      'Esta cuota está cancelada. Registra el dinero como un pago del adelanto.',
  },

  // ===== BANK RECONCILIATION =====
  BANK_ACCOUNT_NOT_FOUND: {
    code: 'BANK_ACCOUNT_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Bank account not found',
  },
  BANK_ACCOUNT_DUPLICATE: {
    code: 'BANK_ACCOUNT_DUPLICATE',
    httpStatus: 409,
    devMessage: 'A bank account with this account number already exists',
  },
  // QUI-1061 — cuentas bancarias según el scope fiscal de la organización.
  BANK_ACCOUNT_ORG_MANAGED: {
    code: 'BANK_ACCOUNT_ORG_MANAGED',
    httpStatus: 403,
    devMessage:
      'En esta organización las cuentas bancarias las administra un usuario con permisos de organización.',
  },
  BANK_ACCOUNT_NOT_ASSIGNED_TO_STORE: {
    code: 'BANK_ACCOUNT_NOT_ASSIGNED_TO_STORE',
    httpStatus: 409,
    devMessage:
      'Ya existe una cuenta de la organización con ese número, pero no está asignada a esta tienda. Asígnala desde Contabilidad → Bancos.',
  },
  BANK_ACCOUNT_INVALID_ASSIGNMENT: {
    code: 'BANK_ACCOUNT_INVALID_ASSIGNMENT',
    httpStatus: 400,
    devMessage: 'La asignación de tiendas de la cuenta bancaria no es válida.',
  },
  BANK_RECONCILIATION_NOT_FOUND: {
    code: 'BANK_RECONCILIATION_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Bank reconciliation not found',
  },
  BANK_RECONCILIATION_ALREADY_COMPLETED: {
    code: 'BANK_RECONCILIATION_ALREADY_COMPLETED',
    httpStatus: 409,
    devMessage: 'This reconciliation has already been completed',
  },
  BANK_RECONCILIATION_DIFFERENCE_NOT_ZERO: {
    code: 'BANK_RECONCILIATION_DIFFERENCE_NOT_ZERO',
    httpStatus: 400,
    devMessage: 'Cannot complete reconciliation: difference is not zero',
  },
  // QUI-1330 — conciliación bancaria nueva (interruptor por tienda).
  BANK_RECONCILIATION_INVALID_PERIOD: {
    code: 'BANK_RECONCILIATION_INVALID_PERIOD',
    httpStatus: 400,
    devMessage: 'La fecha final debe ser igual o posterior a la inicial.',
  },
  BANK_RECONCILIATION_PERIOD_OPEN: {
    code: 'BANK_RECONCILIATION_PERIOD_OPEN',
    httpStatus: 409,
    devMessage:
      'Ya hay una conciliación abierta de esta cuenta en esas fechas. Continúa esa o elimínala.',
  },
  BANK_RECONCILIATION_PERIOD_CLOSED: {
    code: 'BANK_RECONCILIATION_PERIOD_CLOSED',
    httpStatus: 409,
    devMessage: 'Esas fechas ya están conciliadas en esta cuenta.',
  },
  // QUI-1438: sin saber si la tienda la apagó, no se elige un flujo.
  BANK_RECONCILIATION_SETTINGS_UNREADABLE: {
    code: 'BANK_RECONCILIATION_SETTINGS_UNREADABLE',
    httpStatus: 503,
    devMessage:
      'No pudimos leer la configuración de la conciliación bancaria. Intenta de nuevo.',
  },
  BANK_STATEMENT_PASSWORD_REQUIRED: {
    code: 'BANK_STATEMENT_PASSWORD_REQUIRED',
    httpStatus: 422,
    devMessage: 'El PDF tiene clave. Escríbela para leerlo; no la guardamos.',
  },
  BANK_STATEMENT_PASSWORD_INCORRECT: {
    code: 'BANK_STATEMENT_PASSWORD_INCORRECT',
    httpStatus: 422,
    devMessage: 'La clave no abre este PDF. Revísala e inténtalo otra vez.',
  },
  BANK_STATEMENT_NOT_RECOGNIZED: {
    code: 'BANK_STATEMENT_NOT_RECOGNIZED',
    httpStatus: 422,
    devMessage: 'No reconocimos los movimientos de este extracto.',
  },
  BANK_STATEMENT_NOT_CONFIRMED: {
    code: 'BANK_STATEMENT_NOT_CONFIRMED',
    httpStatus: 409,
    devMessage:
      'El extracto no se puede cargar todavía. Revisa la cuenta, las fechas y los saldos.',
  },
  BANK_STATEMENT_NOT_FOUND: {
    code: 'BANK_STATEMENT_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'No encontramos ese extracto.',
  },
  BANK_STATEMENT_AI_UNAVAILABLE: {
    code: 'BANK_STATEMENT_AI_UNAVAILABLE',
    httpStatus: 409,
    devMessage: 'La lectura con IA no está disponible para este archivo.',
  },
  BANK_RECONCILIATION_LEDGER_ACCOUNT_REQUIRED: {
    code: 'BANK_RECONCILIATION_LEDGER_ACCOUNT_REQUIRED',
    httpStatus: 409,
    devMessage:
      'Esta cuenta bancaria no tiene cuenta contable. Asígnala en Contabilidad → Bancos para poder conciliar.',
  },
  BANK_RECONCILIATION_LEDGER_ACCOUNT_SHARED: {
    code: 'BANK_RECONCILIATION_LEDGER_ACCOUNT_SHARED',
    httpStatus: 409,
    devMessage:
      'Otra cuenta bancaria usa la misma cuenta contable. Asigna una distinta a cada banco para poder comparar los saldos.',
  },
  BANK_RECONCILIATION_SUPPORT_REQUIRED: {
    code: 'BANK_RECONCILIATION_SUPPORT_REQUIRED',
    httpStatus: 400,
    devMessage: 'Elige con qué registro de Vendix se cruza este movimiento.',
  },
  BANK_RECONCILIATION_SUPPORT_NOT_AVAILABLE: {
    code: 'BANK_RECONCILIATION_SUPPORT_NOT_AVAILABLE',
    httpStatus: 409,
    devMessage:
      'Ese registro no se puede cruzar: ya se usó, se anuló o no es de esta cuenta y periodo.',
  },
  BANK_RECONCILIATION_AMOUNT_MISMATCH: {
    code: 'BANK_RECONCILIATION_AMOUNT_MISMATCH',
    httpStatus: 409,
    devMessage: 'El valor del banco y el de Vendix no coinciden.',
  },
  BANK_RECONCILIATION_GROUP_INVALID: {
    code: 'BANK_RECONCILIATION_GROUP_INVALID',
    httpStatus: 400,
    devMessage:
      'Cruza un movimiento con uno o varios registros, o varios movimientos con un solo registro.',
  },
  BANK_RECONCILIATION_BALANCE_MISMATCH: {
    code: 'BANK_RECONCILIATION_BALANCE_MISMATCH',
    httpStatus: 409,
    devMessage:
      'Todo está cruzado, pero los saldos no coinciden. Revisa los saldos del extracto.',
  },
  BANK_RECONCILIATION_PENDING_ITEMS: {
    code: 'BANK_RECONCILIATION_PENDING_ITEMS',
    httpStatus: 409,
    devMessage: 'Todavía hay movimientos sin cruzar.',
  },
  BANK_RECONCILIATION_INVALID_MATCHES: {
    code: 'BANK_RECONCILIATION_INVALID_MATCHES',
    httpStatus: 409,
    devMessage:
      'Hay cruces que ya no sirven porque el registro cambió. Deshazlos y vuelve a intentar.',
  },
  BANK_RECONCILIATION_REOPEN_NOT_ALLOWED: {
    code: 'BANK_RECONCILIATION_REOPEN_NOT_ALLOWED',
    httpStatus: 409,
    devMessage: 'Esta conciliación no se puede reabrir.',
  },
  BANK_RECONCILIATION_HAS_HISTORY: {
    code: 'BANK_RECONCILIATION_HAS_HISTORY',
    httpStatus: 409,
    devMessage:
      'No se puede eliminar: ya se cerró alguna vez o tiene un ajuste sin anular.',
  },
  BANK_RECONCILIATION_REPORT_NOT_FOUND: {
    code: 'BANK_RECONCILIATION_REPORT_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Esta conciliación no tiene informe de cierre.',
  },
  BANK_RECONCILIATION_ADJUSTMENT_CHANGED: {
    code: 'BANK_RECONCILIATION_ADJUSTMENT_CHANGED',
    httpStatus: 409,
    devMessage:
      'Este ajuste cambió o ya se aprobó. Revisa la lista antes de continuar.',
  },
  BANK_RECONCILIATION_ADJUSTMENT_ACCOUNT: {
    code: 'BANK_RECONCILIATION_ADJUSTMENT_ACCOUNT',
    httpStatus: 409,
    devMessage:
      'Elige una cuenta contable activa que acepte movimientos y que no sea la del banco.',
  },
  BANK_RECONCILIATION_ADJUSTMENT_PARTS: {
    code: 'BANK_RECONCILIATION_ADJUSTMENT_PARTS',
    httpStatus: 409,
    devMessage:
      'Reparte el descuento en comisión, IVA y retenciones según el soporte. La suma debe ser exacta.',
  },
  BANK_RECONCILIATION_ADJUSTMENT_POSTED: {
    code: 'BANK_RECONCILIATION_ADJUSTMENT_POSTED',
    httpStatus: 409,
    devMessage:
      'Este movimiento tiene un ajuste contabilizado. Anula primero el asiento en Contabilidad → Asientos.',
  },
  BANK_RECONCILIATION_ADJUSTMENT_NOT_ALLOWED: {
    code: 'BANK_RECONCILIATION_ADJUSTMENT_NOT_ALLOWED',
    httpStatus: 409,
    devMessage:
      'Los ajustes solo se registran en tiendas con contabilidad activa.',
  },
  BANK_RECONCILIATION_AI_UNAVAILABLE: {
    code: 'BANK_RECONCILIATION_AI_UNAVAILABLE',
    httpStatus: 409,
    devMessage: 'La ayuda con IA no está disponible.',
  },
  ACC_ENTRY_RECONCILED: {
    code: 'ACC_ENTRY_RECONCILED',
    httpStatus: 409,
    devMessage:
      'Este asiento hace parte de una conciliación bancaria completada y no se puede anular.',
  },
  BANK_TRANSACTION_NOT_FOUND: {
    code: 'BANK_TRANSACTION_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Bank transaction not found',
  },
  BANK_TRANSACTION_ALREADY_RECONCILED: {
    code: 'BANK_TRANSACTION_ALREADY_RECONCILED',
    httpStatus: 409,
    devMessage: 'This bank transaction is already reconciled',
  },
  /**
   * No se puede asignar una cuenta bancaria a un pago cuyo método NO liquida
   * por una cuenta propia (efectivo, contra entrega). El dinero nunca pasó
   * por una cuenta de la organización: la conciliación bancaria no aplica.
   * `unassigned-payments.service.ts:assignAccount` lo lanza tras leer el tipo
   * del método del pago y compararlo contra `METHODS_WITHOUT_BANK_ACCOUNT`.
   */
  BANK_RECONCILIATION_CASH_METHOD_REJECTED: {
    code: 'BANK_RECONCILIATION_CASH_METHOD_REJECTED',
    httpStatus: 422,
    devMessage:
      'A bank account cannot be assigned to a payment whose method does not settle through a bank account (cash, cash_on_delivery).',
  },
  STATEMENT_PARSE_ERROR: {
    code: 'STATEMENT_PARSE_ERROR',
    httpStatus: 400,
    devMessage: 'Error parsing bank statement file',
  },
  INVALID_COLUMN_MAPPING: {
    code: 'INVALID_COLUMN_MAPPING',
    httpStatus: 400,
    devMessage: 'Invalid column mapping configuration',
  },
  UNSUPPORTED_STATEMENT_FORMAT: {
    code: 'UNSUPPORTED_STATEMENT_FORMAT',
    httpStatus: 400,
    devMessage: 'Unsupported bank statement format',
  },

  // ===== FIXED ASSETS =====
  FIXED_ASSET_NOT_FOUND: {
    code: 'FIXED_ASSET_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Fixed asset not found',
  },
  FIXED_ASSET_CATEGORY_NOT_FOUND: {
    code: 'FIXED_ASSET_CATEGORY_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Fixed asset category not found',
  },
  FIXED_ASSET_ALREADY_DISPOSED: {
    code: 'FIXED_ASSET_ALREADY_DISPOSED',
    httpStatus: 409,
    devMessage: 'This asset has already been disposed',
  },
  FIXED_ASSET_FULLY_DEPRECIATED: {
    code: 'FIXED_ASSET_FULLY_DEPRECIATED',
    httpStatus: 409,
    devMessage: 'This asset is already fully depreciated',
  },
  DEPRECIATION_ALREADY_EXISTS: {
    code: 'DEPRECIATION_ALREADY_EXISTS',
    httpStatus: 409,
    devMessage: 'Depreciation entry already exists for this period',
  },
  DEPRECIATION_NO_OPEN_PERIOD: {
    code: 'DEPRECIATION_NO_OPEN_PERIOD',
    httpStatus: 400,
    devMessage: 'No open fiscal period found for depreciation date',
  },

  // ===== BUDGETS =====
  BUDGET_NOT_FOUND: {
    code: 'BUDGET_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Budget not found',
  },
  BUDGET_ALREADY_ACTIVE: {
    code: 'BUDGET_ALREADY_ACTIVE',
    httpStatus: 409,
    devMessage: 'An active budget already exists for this period and store',
  },
  BUDGET_NOT_DRAFT: {
    code: 'BUDGET_NOT_DRAFT',
    httpStatus: 400,
    devMessage: 'Only draft budgets can be modified',
  },
  BUDGET_CANNOT_APPROVE: {
    code: 'BUDGET_CANNOT_APPROVE',
    httpStatus: 400,
    devMessage: 'Only draft budgets can be approved',
  },
  BUDGET_CANNOT_ACTIVATE: {
    code: 'BUDGET_CANNOT_ACTIVATE',
    httpStatus: 400,
    devMessage: 'Only approved budgets can be activated',
  },
  BUDGET_CANNOT_CLOSE: {
    code: 'BUDGET_CANNOT_CLOSE',
    httpStatus: 400,
    devMessage: 'Only active budgets can be closed',
  },

  // ===== CONSOLIDATION =====
  CONSOLIDATION_SESSION_NOT_FOUND: {
    code: 'CONSOLIDATION_SESSION_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Consolidation session not found',
  },
  CONSOLIDATION_NOT_MULTI_STORE: {
    code: 'CONSOLIDATION_NOT_MULTI_STORE',
    httpStatus: 400,
    devMessage: 'Consolidation is only available for multi-store organizations',
  },
  CONSOLIDATION_ORG_ONLY: {
    code: 'CONSOLIDATION_ORG_ONLY',
    httpStatus: 403,
    devMessage: 'La consolidación se ve desde la organización.',
  },
  CONSOLIDATION_SESSION_NOT_DRAFT: {
    code: 'CONSOLIDATION_SESSION_NOT_DRAFT',
    httpStatus: 400,
    devMessage: 'Only draft sessions can be started',
  },
  CONSOLIDATION_SESSION_ALREADY_COMPLETED: {
    code: 'CONSOLIDATION_SESSION_ALREADY_COMPLETED',
    httpStatus: 409,
    devMessage: 'This consolidation session has already been completed',
  },
  INTERCOMPANY_TRANSACTION_NOT_FOUND: {
    code: 'INTERCOMPANY_TRANSACTION_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Intercompany transaction not found',
  },
  CONSOLIDATION_ADJUSTMENTS_NOT_BALANCED: {
    code: 'CONSOLIDATION_ADJUSTMENTS_NOT_BALANCED',
    httpStatus: 400,
    devMessage: 'Consolidation adjustments are not balanced (debit ≠ credit)',
  },

  // Payroll Settlements
  SETTLEMENT_FIND_001: {
    code: 'SETTLEMENT_FIND_001',
    httpStatus: 404,
    devMessage: 'Settlement not found',
  },
  SETTLEMENT_STATUS_001: {
    code: 'SETTLEMENT_STATUS_001',
    httpStatus: 400,
    devMessage: 'Invalid settlement status transition',
  },
  /** QUI-1126: calculated with a previous formula, amounts are not valid. */
  SETTLEMENT_STATUS_002: {
    code: 'SETTLEMENT_STATUS_002',
    httpStatus: 409,
    devMessage:
      'Esta liquidación se calculó con la fórmula anterior. Recalcúlala antes de aprobarla.',
  },
  SETTLEMENT_CALC_001: {
    code: 'SETTLEMENT_CALC_001',
    httpStatus: 400,
    devMessage: 'Cannot calculate settlement: employee not active',
  },
  SETTLEMENT_CALC_002: {
    code: 'SETTLEMENT_CALC_002',
    httpStatus: 409,
    devMessage: 'Active settlement already exists for this employee',
  },
  SETTLEMENT_VALIDATE_001: {
    code: 'SETTLEMENT_VALIDATE_001',
    httpStatus: 400,
    devMessage: 'Employee is already terminated',
  },
  SETTLEMENT_VALIDATE_002: {
    code: 'SETTLEMENT_VALIDATE_002',
    httpStatus: 400,
    devMessage:
      'La fecha de terminación no puede ser anterior a la fecha de ingreso del empleado.',
  },
  SETTLEMENT_VALIDATE_003: {
    code: 'SETTLEMENT_VALIDATE_003',
    httpStatus: 400,
    devMessage: 'Los días de salario pendiente no pueden ser negativos.',
  },
  /** QUI-1454: la fecha del gasto se elige entre el retiro y hoy. */
  SETTLEMENT_VALIDATE_004: {
    code: 'SETTLEMENT_VALIDATE_004',
    httpStatus: 400,
    devMessage:
      'La fecha del gasto debe estar entre el día del retiro y hoy. Elige otra fecha.',
  },
  SETTLEMENT_VALIDATE_005: {
    code: 'SETTLEMENT_VALIDATE_005',
    httpStatus: 409,
    devMessage:
      'La fecha del gasto cambió o no se eligió. Cierra esta ventana, ábrela de nuevo y revisa la fecha antes de aprobar.',
  },
  SETTLEMENT_VALIDATE_006: {
    code: 'SETTLEMENT_VALIDATE_006',
    httpStatus: 409,
    devMessage:
      'Ese mes está cerrado en Contabilidad. Elige otro mes para el gasto, o pide al dueño o a un administrador que lo reabra.',
  },
  // ICA Municipal Tax
  ICA_RATE_NOT_FOUND: {
    code: 'ICA_RATE_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'ICA rate not found for the specified municipality',
  },
  ICA_STORE_NO_ADDRESS: {
    code: 'ICA_STORE_NO_ADDRESS',
    httpStatus: 422,
    devMessage: 'Store has no primary address with municipality code',
  },
  ICA_INVALID_PERIOD: {
    code: 'ICA_INVALID_PERIOD',
    httpStatus: 422,
    devMessage:
      'El periodo del ICA debe ser bimestral (AAAA-B1 a AAAA-B6) o anual (AAAA).',
  },

  // Withholding Tax (Retención en la Fuente)
  WHT_CONCEPT_NOT_FOUND: {
    code: 'WHT_CONCEPT_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Withholding concept not found',
  },
  WHT_UVT_NOT_FOUND: {
    code: 'WHT_UVT_NOT_FOUND',
    httpStatus: 404,
    devMessage:
      'Aún no está disponible el valor de la UVT en Vendix. Tus retenciones de este periodo quedan pendientes y se calculan solas cuando se publique.',
  },
  // QUI-1207: UVT oficial por año (súper admin).
  OFFICIAL_UVT_EXISTS: {
    code: 'OFFICIAL_UVT_EXISTS',
    httpStatus: 409,
    devMessage: 'La UVT de ese año ya está registrada.',
  },
  OFFICIAL_UVT_NOT_FOUND: {
    code: 'OFFICIAL_UVT_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'La UVT de ese año no está registrada.',
  },
  OFFICIAL_UVT_YEAR_INVALID: {
    code: 'OFFICIAL_UVT_YEAR_INVALID',
    httpStatus: 422,
    devMessage: 'Solo se puede registrar la UVT hasta el año siguiente.',
  },
  // QUI-1208: tabla oficial fiscal (súper admin) y su uso en las tiendas.
  OFFICIAL_FISCAL_NOT_FOUND: {
    code: 'OFFICIAL_FISCAL_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Ese dato de la tabla oficial no existe o no está vigente.',
  },
  OFFICIAL_FISCAL_EXISTS: {
    code: 'OFFICIAL_FISCAL_EXISTS',
    httpStatus: 409,
    devMessage: 'Ya hay una versión de ese código con la misma fecha de inicio.',
  },
  OFFICIAL_FISCAL_INVALID: {
    code: 'OFFICIAL_FISCAL_INVALID',
    httpStatus: 422,
    devMessage: 'Revisa los datos de la tabla oficial.',
  },
  OFFICIAL_FISCAL_LOCKED: {
    code: 'OFFICIAL_FISCAL_LOCKED',
    httpStatus: 409,
    devMessage:
      'Esa versión ya está vigente: crea una versión nueva para cambiarla.',
  },
  PROD_IVA_EXCLUDED_001: {
    code: 'PROD_IVA_EXCLUDED_001',
    httpStatus: 400,
    devMessage:
      'Un producto excluido no lleva IVA. Quita el IVA o desmarca «Excluido de IVA».',
  },
  PROD_FISCAL_CATEGORY_001: {
    code: 'PROD_FISCAL_CATEGORY_001',
    httpStatus: 400,
    devMessage: 'Esa categoría fiscal no está vigente en la tabla oficial.',
  },
  OFFICIAL_DOCUMENT_NOT_FOUND: {
    code: 'OFFICIAL_DOCUMENT_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Ese documento no existe o ya no está publicado.',
  },
  OFFICIAL_DOCUMENT_FILE_INVALID: {
    code: 'OFFICIAL_DOCUMENT_FILE_INVALID',
    httpStatus: 422,
    devMessage: 'Sube un PDF, Excel (.xlsx o .xls) o CSV de máximo 20 MB.',
  },
  // FQ5 (RQ5.5, RQ5.6): exógena del generador actual.
  EXOGENOUS_FORMAT_UNAVAILABLE: {
    code: 'EXOGENOUS_FORMAT_UNAVAILABLE',
    httpStatus: 422,
    devMessage:
      'Este formato tiene errores conocidos; usa el auxiliar por tercero como soporte.',
  },
  // FF1 (RF2.1-RF2.3, RF4.1): configuración de formatos por año gravable.
  EXOGENOUS_TEMPLATE_NOT_FOUND: {
    code: 'EXOGENOUS_TEMPLATE_NOT_FOUND',
    httpStatus: 404,
    devMessage:
      'Vendix aún no publica la plantilla de este formato para ese año gravable.',
  },
  EXOGENOUS_CONFIG_EXISTS: {
    code: 'EXOGENOUS_CONFIG_EXISTS',
    httpStatus: 409,
    devMessage:
      'Ya existe la configuración de este formato para ese año gravable.',
  },
  EXOGENOUS_CONFIG_NOT_FOUND: {
    code: 'EXOGENOUS_CONFIG_NOT_FOUND',
    httpStatus: 404,
    devMessage:
      'No hay configuración de este formato para ese año gravable. Créala desde la plantilla de Vendix.',
  },
  EXOGENOUS_CONFIG_READ_ONLY: {
    code: 'EXOGENOUS_CONFIG_READ_ONLY',
    httpStatus: 403,
    devMessage:
      'La exógena la configura la organización; desde la tienda solo puedes consultarla.',
  },
  EXOGENOUS_CONCEPT_NOT_IN_TEMPLATE: {
    code: 'EXOGENOUS_CONCEPT_NOT_IN_TEMPLATE',
    httpStatus: 422,
    devMessage: 'Ese concepto no pertenece a la plantilla del formato.',
  },
  EXOGENOUS_RULE_INVALID: {
    code: 'EXOGENOUS_RULE_INVALID',
    httpStatus: 422,
    devMessage: 'Una de las reglas del concepto no es válida.',
  },
  // FF3 (QUI-1110): copiar la configuración de otro año.
  EXOGENOUS_COPY_SAME_YEAR: {
    code: 'EXOGENOUS_COPY_SAME_YEAR',
    httpStatus: 422,
    devMessage:
      'Elige un año de origen distinto al año que estás configurando.',
  },
  EXOGENOUS_COPY_SOURCE_EMPTY: {
    code: 'EXOGENOUS_COPY_SOURCE_EMPTY',
    httpStatus: 404,
    devMessage:
      'El año de origen no tiene formatos configurados para copiar.',
  },
  EXOGENOUS_FISCAL_ENTITY_MISSING: {
    code: 'EXOGENOUS_FISCAL_ENTITY_MISSING',
    httpStatus: 409,
    devMessage:
      'Tu empresa aún no tiene su entidad fiscal (NIT) configurada; configúrala antes de la exógena.',
  },
  // FF2 (RF3.1): detalle por celda de la vista previa.
  EXOGENOUS_PREVIEW_CELL_NOT_FOUND: {
    code: 'EXOGENOUS_PREVIEW_CELL_NOT_FOUND',
    httpStatus: 404,
    devMessage:
      'Esa celda no tiene valor en la vista previa; vuelve a cargarla para ver los datos actuales.',
  },
  EXOGENOUS_REPORT_EXISTS: {
    code: 'EXOGENOUS_REPORT_EXISTS',
    httpStatus: 409,
    devMessage:
      'Otra tienda de tu organización ya generó este formato para el mismo año. Revisa el reporte existente en esa tienda.',
  },
  WHT_CONCEPT_DUPLICATE: {
    code: 'WHT_CONCEPT_DUPLICATE',
    httpStatus: 409,
    devMessage: 'Withholding concept code already exists',
  },
  WHT_LATE_NOT_FOUND: {
    code: 'WHT_LATE_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'No encontramos esa retención pendiente.',
  },
  /** QUI-1142 — la retención tardía es de otra tienda de la organización. */
  WHT_LATE_OTHER_STORE: {
    code: 'WHT_LATE_OTHER_STORE',
    httpStatus: 403,
    devMessage:
      'Esta retención pendiente es de una compra de otra tienda: solo esa tienda puede resolverla.',
  },
  WHT_LATE_ALREADY_RESOLVED: {
    code: 'WHT_LATE_ALREADY_RESOLVED',
    httpStatus: 409,
    devMessage: 'Esta retención pendiente ya se resolvió.',
  },
  WHT_LATE_PURCHASE_HAS_BALANCE: {
    code: 'WHT_LATE_PURCHASE_HAS_BALANCE',
    httpStatus: 409,
    devMessage:
      'La compra todavía tiene saldo por pagar: la retención se descontará sola en el próximo pago.',
  },
  WHT_LATE_NOTE_REQUIRED: {
    code: 'WHT_LATE_NOTE_REQUIRED',
    httpStatus: 400,
    devMessage: 'Escribe por qué la retención no aplica.',
  },
  WHT_LATE_NOTHING_TO_WITHHOLD: {
    code: 'WHT_LATE_NOTHING_TO_WITHHOLD',
    httpStatus: 409,
    devMessage:
      'Con la UVT del año esta compra no genera retención. Márcala como «no aplica».',
  },
  WHT_CALCULATION_ERROR: {
    code: 'WHT_CALCULATION_ERROR',
    httpStatus: 422,
    devMessage: 'Error calculating withholding tax',
  },
  WHT_ORDER_WITHOUT_SUFFERED_WITHHOLDING: {
    code: 'WHT_ORDER_WITHOUT_SUFFERED_WITHHOLDING',
    httpStatus: 400,
    devMessage:
      'Esta venta no tiene retención del cliente; no requiere certificado de retención.',
  },

  // Exogenous Reports
  EXO_REPORT_NOT_FOUND: {
    code: 'EXO_REPORT_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Exogenous report not found',
  },
  EXO_INVALID_FORMAT: {
    code: 'EXO_INVALID_FORMAT',
    httpStatus: 422,
    devMessage: 'Invalid exogenous format code',
  },
  EXO_GENERATION_FAILED: {
    code: 'EXO_GENERATION_FAILED',
    httpStatus: 500,
    devMessage: 'Failed to generate exogenous report',
  },
  EXO_VALIDATION_ERRORS: {
    code: 'EXO_VALIDATION_ERRORS',
    httpStatus: 422,
    devMessage: 'Data completeness validation found errors',
  },
  EXO_DOWNLOAD_FAILED: {
    code: 'EXO_DOWNLOAD_FAILED',
    httpStatus: 500,
    devMessage: 'Failed to generate or download exogenous report file',
  },
  // Reviews
  REV_FIND_001: {
    code: 'REV_FIND_001',
    httpStatus: 404,
    devMessage: 'Reseña no encontrada',
  },
  REV_DUP_001: {
    code: 'REV_DUP_001',
    httpStatus: 409,
    devMessage: 'Ya existe una reseña para este producto',
  },
  REV_PURCHASE_001: {
    code: 'REV_PURCHASE_001',
    httpStatus: 403,
    devMessage: 'Debe tener una compra verificada para reseñar este producto',
  },
  REV_RATE_LIMIT_001: {
    code: 'REV_RATE_LIMIT_001',
    httpStatus: 429,
    devMessage: 'Límite de reseñas diarias alcanzado (máximo 3)',
  },
  REV_PERM_001: {
    code: 'REV_PERM_001',
    httpStatus: 403,
    devMessage: 'No tiene permiso para modificar esta reseña',
  },
  REV_STATE_001: {
    code: 'REV_STATE_001',
    httpStatus: 400,
    devMessage: 'Solo se pueden editar reseñas en estado pendiente',
  },
  REV_VOTE_DUP_001: {
    code: 'REV_VOTE_DUP_001',
    httpStatus: 409,
    devMessage: 'Ya votó esta reseña',
  },
  REV_REPORT_DUP_001: {
    code: 'REV_REPORT_DUP_001',
    httpStatus: 409,
    devMessage: 'Ya reportó esta reseña',
  },
  REV_DISABLED_001: {
    code: 'REV_DISABLED_001',
    httpStatus: 403,
    devMessage: 'Las reseñas están desactivadas para esta tienda',
  },

  // Reseñas de experiencia de compra (order_reviews)
  ORD_REVIEW_NOT_FOUND: {
    code: 'ORD_REVIEW_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Pedido no encontrado para reseñar',
  },
  ORD_REVIEW_ALREADY_EXISTS: {
    code: 'ORD_REVIEW_ALREADY_EXISTS',
    httpStatus: 409,
    devMessage: 'Este pedido ya tiene una reseña de experiencia',
  },
  ORD_REVIEW_ORDER_INVALID_STATE: {
    code: 'ORD_REVIEW_ORDER_INVALID_STATE',
    httpStatus: 400,
    devMessage: 'Un pedido cancelado o reembolsado no se puede reseñar',
  },
  ORD_REVIEW_PRODUCT_NOT_IN_ORDER: {
    code: 'ORD_REVIEW_PRODUCT_NOT_IN_ORDER',
    httpStatus: 400,
    devMessage: 'El producto no hace parte de este pedido',
  },
  ORD_REVIEW_PRODUCT_NOT_ALLOWED: {
    code: 'ORD_REVIEW_PRODUCT_NOT_ALLOWED',
    httpStatus: 400,
    devMessage: 'No se puede reseñar este producto en este momento',
  },

  // AI Agent
  AI_AGENT_001: {
    code: 'AI_AGENT_001',
    httpStatus: 500,
    devMessage: 'Agent loop exceeded maximum iterations',
  },
  AI_AGENT_002: {
    code: 'AI_AGENT_002',
    httpStatus: 408,
    devMessage: 'Agent loop timed out',
  },
  AI_AGENT_003: {
    code: 'AI_AGENT_003',
    httpStatus: 500,
    devMessage: 'Tool execution failed',
  },
  AI_AGENT_004: {
    code: 'AI_AGENT_004',
    httpStatus: 403,
    devMessage: 'Insufficient permissions for tool',
  },
  AI_AGENT_005: {
    code: 'AI_AGENT_005',
    httpStatus: 400,
    devMessage: 'Tool requires human confirmation',
  },
  /**
   * 409 and not 500: the turn expiring, the panel closing, or a `stream_id` that
   * belongs to somebody else are all conditions of the CALLER's state, not server
   * faults. Reported as 500 they would page whoever watches the error rate every time
   * a person closed the panel mid-turn.
   */
  AI_AGENT_006: {
    code: 'AI_AGENT_006',
    httpStatus: 409,
    devMessage: 'No agent turn is awaiting this UI result',
  },
  /**
   * 410: the staff (internal) Vexi assistant was retired. Vexi now only
   * serves customers in the public apps; staff work goes through Vex.
   */
  AI_AGENT_007: {
    code: 'AI_AGENT_007',
    httpStatus: 410,
    devMessage: 'The internal Vexi assistant is retired; use Vex',
  },

  // AI Embeddings
  AI_EMBED_001: {
    code: 'AI_EMBED_001',
    httpStatus: 500,
    devMessage: 'Failed to generate embedding',
  },
  AI_EMBED_002: {
    code: 'AI_EMBED_002',
    httpStatus: 500,
    devMessage: 'Failed to store embedding',
  },
  AI_EMBED_003: {
    code: 'AI_EMBED_003',
    httpStatus: 500,
    devMessage: 'Similarity search failed',
  },

  // Dispatch Notes (Remisiones)
  DSP_RECEIVE_IN_PROGRESS_001: {
    code: 'DSP_RECEIVE_IN_PROGRESS_001',
    httpStatus: 409,
    devMessage:
      'Esta remisión ya se está recibiendo. Espera unos segundos y actualiza la pantalla.',
  },
  DSP_FIND_001: {
    code: 'DSP_FIND_001',
    httpStatus: 404,
    devMessage: 'Dispatch note not found',
  },
  DSP_VALIDATE_001: {
    code: 'DSP_VALIDATE_001',
    httpStatus: 400,
    devMessage: 'Invalid dispatch note state transition',
  },
  DSP_VALIDATE_002: {
    code: 'DSP_VALIDATE_002',
    httpStatus: 400,
    devMessage: 'Insufficient stock for dispatch note confirmation',
  },
  DSP_VALIDATE_003: {
    code: 'DSP_VALIDATE_003',
    httpStatus: 400,
    devMessage: 'Customer is not active',
  },
  DSP_VALIDATE_004: {
    code: 'DSP_VALIDATE_004',
    httpStatus: 400,
    devMessage: 'Dispatch note can only be modified in draft state',
  },
  DSP_VALIDATE_005: {
    code: 'DSP_VALIDATE_005',
    httpStatus: 400,
    devMessage: 'Dispatched quantity exceeds remaining ordered quantity',
  },
  DSP_ORDER_FIND_001: {
    code: 'DSP_ORDER_FIND_001',
    httpStatus: 404,
    devMessage: 'Order not found for dispatch note creation',
  },
  DSP_ORDER_STATE_001: {
    code: 'DSP_ORDER_STATE_001',
    httpStatus: 400,
    devMessage:
      'Order is not in a state that allows generating a dispatch note',
  },
  DSP_ORDER_CONCURRENT_001: {
    code: 'DSP_ORDER_CONCURRENT_001',
    httpStatus: 409,
    devMessage:
      'Otra persona acaba de despachar esta orden. Revisa su remisión antes de volver a enviarla.',
  },
  DSP_COURIER_FIND_001: {
    code: 'DSP_COURIER_FIND_001',
    httpStatus: 404,
    devMessage: 'Ese nombre ya no está en la lista. Actualiza la pantalla.',
  },
  DSP_COURIER_DUP_001: {
    code: 'DSP_COURIER_DUP_001',
    httpStatus: 409,
    devMessage: 'Ese nombre ya está guardado.',
  },
  DSP_COURIER_NAME_001: {
    code: 'DSP_COURIER_NAME_001',
    httpStatus: 400,
    devMessage: 'Escribe un nombre con letras o números.',
  },
  DSP_COURIER_MERGE_001: {
    code: 'DSP_COURIER_MERGE_001',
    httpStatus: 400,
    devMessage: 'Elige otro nombre para unirlo.',
  },
  DSP_ORDER_DELIVERY_001: {
    code: 'DSP_ORDER_DELIVERY_001',
    httpStatus: 400,
    devMessage:
      'Direct-delivery orders do not require a dispatch note (remisión)',
  },
  DSP_ORDER_ITEM_001: {
    code: 'DSP_ORDER_ITEM_001',
    httpStatus: 400,
    devMessage: 'Order item not found for dispatch note creation',
  },
  DSP_ORDER_TARGET_STATUS_001: {
    code: 'DSP_ORDER_TARGET_STATUS_001',
    httpStatus: 400,
    devMessage: 'Invalid dispatch note target_status',
  },
  DSP_ROUTE_ASSIGN_001: {
    code: 'DSP_ROUTE_ASSIGN_001',
    httpStatus: 400,
    devMessage:
      'Inconsistent route assignment configuration (e.g. mode=existing without route_id)',
  },
  DSP_ROUTE_NOT_EDITABLE_001: {
    code: 'DSP_ROUTE_NOT_EDITABLE_001',
    httpStatus: 409,
    devMessage: 'Route does not allow adding stops in its current state',
  },
  DSP_ROUTE_STOP_CONFLICT_001: {
    code: 'DSP_ROUTE_STOP_CONFLICT_001',
    httpStatus: 409,
    devMessage: 'Dispatch note is already assigned to this route',
  },
  DSP_NOTE_NOT_ELIGIBLE_001: {
    code: 'DSP_NOTE_NOT_ELIGIBLE_001',
    httpStatus: 409,
    devMessage:
      'La remisión no puede asignarse a una ruta porque ya fue entregada, recibida, facturada o anulada.',
  },
  DISPATCH_NOTE_NO_SHIPPING_ADDRESS: {
    code: 'DISPATCH_NOTE_NO_SHIPPING_ADDRESS',
    httpStatus: 400,
    devMessage:
      'Esta orden se envía a una dirección, pero no tiene dirección de entrega registrada; por eso no se puede despachar ni generar su remisión. Agrega la dirección en el detalle de la orden («Agregar dirección de entrega») y vuelve a despachar.',
  },
  DISPATCH_NOTE_INSUFFICIENT_STOCK: {
    code: 'DISPATCH_NOTE_INSUFFICIENT_STOCK',
    httpStatus: 400,
    devMessage:
      'Insufficient stock at the resolved location for one or more dispatch note items',
  },
  DISPATCH_ROUTE_STOP_NO_ADDRESS: {
    code: 'DISPATCH_ROUTE_STOP_NO_ADDRESS',
    httpStatus: 400,
    devMessage:
      'One or more route stops have no delivery address; the route cannot be dispatched',
  },
  DISPATCH_ROUTE_PARTIAL_DISABLED: {
    code: 'DISPATCH_ROUTE_PARTIAL_DISABLED',
    httpStatus: 400,
    devMessage:
      'Partial deliveries are not enabled on dispatch routes; payment must be total (delivered) or the stop must be rejected/released',
  },
  DISPATCH_ROUTE_PARTIAL_INVALID: {
    code: 'DISPATCH_ROUTE_PARTIAL_INVALID',
    httpStatus: 400,
    devMessage:
      'Invalid partial delivery payload (items, quantities, disposition or collection mode)',
  },
  DISPATCH_ROUTE_STOP_ALREADY_PAID: {
    code: 'DISPATCH_ROUTE_STOP_ALREADY_PAID',
    httpStatus: 400,
    devMessage:
      'The stop order has no pending balance; it must be settled with collected 0',
  },
  DISPATCH_ROUTE_STOP_CARD_TERMINAL_DUE: {
    code: 'DISPATCH_ROUTE_STOP_CARD_TERMINAL_DUE',
    httpStatus: 400,
    devMessage:
      'The stop order has a pending card-terminal (voucher) payment; it is registered on the order, not collected on the route',
  },
  DISPATCH_ROUTE_STOP_ALREADY_SETTLED: {
    code: 'DISPATCH_ROUTE_STOP_ALREADY_SETTLED',
    httpStatus: 409,
    devMessage:
      'The stop is already settled (delivered/released) and cannot be settled again with a different result',
  },
  /**
   * Batch settle (AI route-sheet confirm): at least one stop failed the settle
   * validation, so NOTHING was written. `details.errors` lists each stop.
   */
  DISPATCH_ROUTE_BATCH_INVALID: {
    code: 'DISPATCH_ROUTE_BATCH_INVALID',
    httpStatus: 400,
    devMessage:
      'One or more stops failed validation; no stop of the batch was settled',
  },
  DISPATCH_ROUTE_COLLECTION_MISMATCH: {
    code: 'DISPATCH_ROUTE_COLLECTION_MISMATCH',
    httpStatus: 400,
    devMessage:
      'Collected + advance + withholding must equal the pending balance of the stop (COD / free credit), or not exceed it (installments credit)',
  },
  DISPATCH_ROUTE_NOT_RESPONSIBLE: {
    code: 'DISPATCH_ROUTE_NOT_RESPONSIBLE',
    httpStatus: 403,
    devMessage:
      'Only the route responsible user can dispatch this route',
  },
  DISPATCH_ROUTE_TRACKING_FORBIDDEN: {
    code: 'DISPATCH_ROUTE_TRACKING_FORBIDDEN',
    httpStatus: 403,
    devMessage:
      'Only the internal responsible user of an in-progress route can publish its position',
  },
  DISPATCH_ROUTE_TRACKING_NOT_ACTIVE: {
    code: 'DISPATCH_ROUTE_TRACKING_NOT_ACTIVE',
    httpStatus: 409,
    devMessage:
      'Route tracking is only available while the route is dispatched or in transit',
  },
  DISPATCH_ROUTE_CASH_SESSION_REQUIRED: {
    code: 'DISPATCH_ROUTE_CASH_SESSION_REQUIRED',
    httpStatus: 400,
    devMessage:
      'The store requires a cash register: choose an open cash session to settle the route collection',
  },
  DISPATCH_ROUTE_CASH_SESSION_INVALID: {
    code: 'DISPATCH_ROUTE_CASH_SESSION_INVALID',
    httpStatus: 409,
    devMessage:
      'The selected cash session is not open or does not belong to this store',
  },
  DISPATCH_ROUTE_ALREADY_CLOSED: {
    code: 'DISPATCH_ROUTE_ALREADY_CLOSED',
    httpStatus: 409,
    devMessage:
      'The route is already closed',
  },
  /** QUI-1376 — quick close of a route. */
  DISPATCH_ROUTE_QUICK_CLOSE_STALE: {
    code: 'DISPATCH_ROUTE_QUICK_CLOSE_STALE',
    httpStatus: 409,
    devMessage:
      'The route changed after the quick-close preview; nothing was written',
  },
  DISPATCH_ROUTE_QUICK_CLOSE_DIFFERENCE: {
    code: 'DISPATCH_ROUTE_QUICK_CLOSE_DIFFERENCE',
    httpStatus: 400,
    devMessage:
      'The received collection differs from the expected one without a reason, or the shortage exceeds the expected cash',
  },
  DISPATCH_ROUTE_QUICK_CLOSE_FAILED: {
    code: 'DISPATCH_ROUTE_QUICK_CLOSE_FAILED',
    httpStatus: 409,
    devMessage:
      'One stop could not be written; the whole quick close was rolled back',
  },
  DISPATCH_NOTE_INVALID_SUBTYPE_FOR_DIRECTION: {
    code: 'DISPATCH_NOTE_INVALID_SUBTYPE_FOR_DIRECTION',
    httpStatus: 400,
    devMessage:
      'The dispatch note subtype is not valid for the given direction (e.g. transfer_in requires inbound)',
  },
  DISPATCH_NOTE_CROSS_STORE_TRANSFER_BLOCKED: {
    code: 'DISPATCH_NOTE_CROSS_STORE_TRANSFER_BLOCKED',
    httpStatus: 403,
    devMessage:
      'Cross-store transfers are not allowed in STORE operating scope; switch to ORGANIZATION scope or use stock_transfers',
  },
  DISPATCH_NOTE_RETURN_REQUIRES_RELATED: {
    code: 'DISPATCH_NOTE_RETURN_REQUIRES_RELATED',
    httpStatus: 400,
    devMessage:
      'A customer return dispatch note requires related_dispatch_id pointing to the original outbound dispatch',
  },
  // QUI-1127 fase 2 — the return cannot be reused for a free replacement
  // (not from a partial stop, collected only the delivered part, voided, or
  // already replaced) or a replacement draft edit tried to charge money.
  DISPATCH_NOTE_REPLACEMENT_NOT_ALLOWED: {
    code: 'DISPATCH_NOTE_REPLACEMENT_NOT_ALLOWED',
    httpStatus: 400,
    devMessage:
      'The customer return cannot be reused for a no-charge replacement shipment',
  },
  DISPATCH_NOTE_RECEIPT_REQUIRES_SUPPLIER: {
    code: 'DISPATCH_NOTE_RECEIPT_REQUIRES_SUPPLIER',
    httpStatus: 400,
    devMessage:
      'A purchase receipt dispatch note requires supplier_id',
  },
  DISPATCH_NOTE_VOID_INVOICED_REQUIRES_CREDIT_NOTE: {
    code: 'DISPATCH_NOTE_VOID_INVOICED_REQUIRES_CREDIT_NOTE',
    httpStatus: 409,
    devMessage:
      'Cannot void an invoiced dispatch note directly; issue a credit note or refund it from the order detail instead',
  },
  DISPATCH_NOTE_VOID_RETURN_CREDITED: {
    code: 'DISPATCH_NOTE_VOID_RETURN_CREDITED',
    httpStatus: 409,
    devMessage:
      'Estos productos están en una nota crédito. Anula primero la nota para anular la devolución.',
  },
  DISPATCH_NOTE_PO_LINE_UNRESOLVED: {
    code: 'DISPATCH_NOTE_PO_LINE_UNRESOLVED',
    httpStatus: 400,
    devMessage:
      'A dispatch note item pins a purchase_order_item_id that does not belong to the linked purchase order; the receipt cannot be delegated without a valid line reference',
  },
  DISPATCH_NOTE_NOTHING_RECEIVABLE: {
    code: 'DISPATCH_NOTE_NOTHING_RECEIVABLE',
    httpStatus: 400,
    devMessage:
      'No purchase order line could be resolved for this purchase_receipt dispatch note, so there is nothing to receive against the purchase order',
  },

  // Carrier / Repartos (Fase B6) — namespace /store/carrier/*
  CARRIER_CLAIM_TAKEN: {
    code: 'CARRIER_CLAIM_TAKEN',
    httpStatus: 409,
    devMessage:
      'This order was already claimed by another carrier (first-wins claim lost the race)',
  },
  CARRIER_NO_ACTIVE_ROUTE: {
    code: 'CARRIER_NO_ACTIVE_ROUTE',
    httpStatus: 404,
    devMessage: 'The carrier has no active route (draft/dispatched/in_transit)',
  },

  // Dispatch Note Receipt Scanner (purchase-receipt OCR via AI — R4c)
  DISPATCH_RECEIPT_SCAN_NO_FILE: {
    code: 'DISPATCH_RECEIPT_SCAN_NO_FILE',
    httpStatus: 400,
    devMessage: 'No receipt file provided',
  },
  DISPATCH_RECEIPT_SCAN_INVALID_FILE: {
    code: 'DISPATCH_RECEIPT_SCAN_INVALID_FILE',
    httpStatus: 400,
    devMessage: 'Invalid file type — only images and PDFs are accepted',
  },
  DISPATCH_RECEIPT_SCAN_AI_FAIL: {
    code: 'DISPATCH_RECEIPT_SCAN_AI_FAIL',
    httpStatus: 502,
    devMessage: 'AI purchase-receipt OCR processing failed',
  },
  DISPATCH_RECEIPT_SCAN_PARSE_FAIL: {
    code: 'DISPATCH_RECEIPT_SCAN_PARSE_FAIL',
    httpStatus: 422,
    devMessage: 'Failed to parse AI purchase-receipt response as valid JSON',
  },
  DISPATCH_RECEIPT_SCAN_NO_ITEMS: {
    code: 'DISPATCH_RECEIPT_SCAN_NO_ITEMS',
    httpStatus: 400,
    devMessage: 'No line items detected in the receipt document',
  },

  // Tarjeta de fidelidad (QUI-1492)
  LOYALTY_NOT_AVAILABLE: {
    code: 'LOYALTY_NOT_AVAILABLE',
    httpStatus: 403,
    devMessage: 'La tarjeta de fidelidad no está disponible para esta tienda.',
  },
  LOYALTY_PROGRAM_NOT_FOUND: {
    code: 'LOYALTY_PROGRAM_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Esa tarjeta de fidelidad no existe en esta tienda.',
  },
  LOYALTY_PROGRAM_NOT_OWNER: {
    code: 'LOYALTY_PROGRAM_NOT_OWNER',
    httpStatus: 403,
    devMessage: 'Solo la tienda que creó la tarjeta puede cambiarla.',
  },
  LOYALTY_PROGRAM_STATE: {
    code: 'LOYALTY_PROGRAM_STATE',
    httpStatus: 409,
    devMessage: 'La tarjeta de fidelidad cambió de estado. Vuelve a abrir la pantalla.',
  },
  LOYALTY_STORE_HAS_PROGRAM: {
    code: 'LOYALTY_STORE_HAS_PROGRAM',
    httpStatus: 409,
    devMessage: 'Esa tienda ya tiene una tarjeta de fidelidad.',
  },
  LOYALTY_RULES_INVALID: {
    code: 'LOYALTY_RULES_INVALID',
    httpStatus: 400,
    devMessage: 'Revisa las reglas de la tarjeta de fidelidad.',
  },
  LOYALTY_STORE_ITEMS_MISSING: {
    code: 'LOYALTY_STORE_ITEMS_MISSING',
    httpStatus: 400,
    devMessage: 'Falta elegir los productos equivalentes de cada tienda.',
  },
  LOYALTY_SHARE_FORBIDDEN: {
    code: 'LOYALTY_SHARE_FORBIDDEN',
    httpStatus: 403,
    devMessage: 'Necesitas permiso para configurar la fidelidad en las dos tiendas.',
  },
  LOYALTY_REWARD_VARIANT_IN_USE: {
    code: 'LOYALTY_REWARD_VARIANT_IN_USE',
    httpStatus: 409,
    devMessage: 'Esa presentación es un premio de la tarjeta de fidelidad. Cambia el premio primero.',
  },
  LOYALTY_ADJUST_NOT_ALLOWED: {
    code: 'LOYALTY_ADJUST_NOT_ALLOWED',
    httpStatus: 409,
    devMessage: 'No se pudo corregir el avance de esta tarjeta.',
  },
  LOYALTY_CARD_NOT_FOUND: {
    code: 'LOYALTY_CARD_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'La tarjeta no existe, se dio de baja o es de otra tienda.',
  },
  LOYALTY_CARD_STORE_LEFT: {
    code: 'LOYALTY_CARD_STORE_LEFT',
    httpStatus: 404,
    devMessage: 'Esta tienda ya no tiene esa tarjeta: sus premios se reclaman en las demás sedes.',
  },
  LOYALTY_TERMS_CHANGED: {
    code: 'LOYALTY_TERMS_CHANGED',
    httpStatus: 409,
    devMessage: 'Las condiciones de la tarjeta cambiaron desde que se abrió la página.',
  },
  LOYALTY_ENROLL_BUSY: {
    code: 'LOYALTY_ENROLL_BUSY',
    httpStatus: 429,
    devMessage: 'Demasiadas activaciones seguidas o una en curso con el mismo celular.',
  },
  LOYALTY_CARD_CUSTOMER_REQUIRED: {
    code: 'LOYALTY_CARD_CUSTOMER_REQUIRED',
    httpStatus: 409,
    devMessage: 'Varios clientes de la tienda tienen ese celular: hay que elegir de quién es la tarjeta.',
  },
  LOYALTY_WALLET_NOT_AVAILABLE: {
    code: 'LOYALTY_WALLET_NOT_AVAILABLE',
    httpStatus: 403,
    devMessage: 'Esta tienda no tiene activa la billetera para guardar la tarjeta.',
  },
  LOYALTY_WALLET_FAILED: {
    code: 'LOYALTY_WALLET_FAILED',
    httpStatus: 503,
    devMessage: 'La billetera no respondió o no aceptó la tarjeta. El pase queda en la cola.',
  },
  LOYALTY_ENCRYPTION_KEY_MISSING: {
    code: 'LOYALTY_ENCRYPTION_KEY_MISSING',
    httpStatus: 500,
    devMessage:
      'LOYALTY_ENCRYPTION_KEY is not set (at least 32 characters): refusing to protect or read loyalty data',
  },
  LOYALTY_ISSUER_NOT_FOUND: {
    code: 'LOYALTY_ISSUER_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Ese emisor de billetera no existe.',
  },
  LOYALTY_ISSUER_KEY_INVALID: {
    code: 'LOYALTY_ISSUER_KEY_INVALID',
    httpStatus: 400,
    devMessage: 'Ese archivo no es una clave de cuenta de servicio de Google. Descárgalo de nuevo en formato JSON.',
  },
  LOYALTY_ISSUER_CHECK_FAILED: {
    code: 'LOYALTY_ISSUER_CHECK_FAILED',
    httpStatus: 422,
    devMessage: 'La prueba del emisor falló. Revisa el motivo e inténtalo otra vez.',
  },
  LOYALTY_ISSUER_REVOKED: {
    code: 'LOYALTY_ISSUER_REVOKED',
    httpStatus: 409,
    devMessage: 'Google rechazó la clave de este emisor. Sube una clave nueva.',
  },
  LOYALTY_ISSUER_ACTIVE_EXISTS: {
    code: 'LOYALTY_ISSUER_ACTIVE_EXISTS',
    httpStatus: 409,
    devMessage: 'Ya hay otro emisor activo para esa organización. Desactívalo primero.',
  },
  LOYALTY_ISSUER_HAS_PASSES: {
    code: 'LOYALTY_ISSUER_HAS_PASSES',
    httpStatus: 409,
    devMessage: 'Este emisor ya tiene tarjetas guardadas: su ID no se puede cambiar. Crea otro emisor.',
  },
  LOYALTY_ISSUER_CHANGED: {
    code: 'LOYALTY_ISSUER_CHANGED',
    httpStatus: 409,
    devMessage: 'Otra persona cambió este emisor. Vuelve a abrirlo e inténtalo otra vez.',
  },
  LOYALTY_REWARD_NOT_FOUND: {
    code: 'LOYALTY_REWARD_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'No se encontró ese premio.',
  },
  LOYALTY_REWARD_TAKEN: {
    code: 'LOYALTY_REWARD_TAKEN',
    httpStatus: 409,
    devMessage: 'Este premio ya se usó en otra venta.',
  },
  LOYALTY_REWARD_EXPIRED: {
    code: 'LOYALTY_REWARD_EXPIRED',
    httpStatus: 409,
    devMessage: 'Este premio venció. Quítalo de la venta para poder cobrarla.',
  },
  LOYALTY_REWARD_VOID: {
    code: 'LOYALTY_REWARD_VOID',
    httpStatus: 409,
    devMessage: 'Este premio ya no vale: se devolvió la compra con la que se ganó.',
  },
  LOYALTY_REWARD_OTHER_CUSTOMER: {
    code: 'LOYALTY_REWARD_OTHER_CUSTOMER',
    httpStatus: 422,
    devMessage: 'Este premio es de otro cliente. Elige en la venta al dueño de la tarjeta.',
  },
  LOYALTY_REWARD_NOT_YOURS: {
    code: 'LOYALTY_REWARD_NOT_YOURS',
    httpStatus: 422,
    devMessage: 'Este premio es de otra persona. Solo puede usarlo el dueño de la tarjeta.',
  },
  LOYALTY_REWARD_SIGN_IN: {
    code: 'LOYALTY_REWARD_SIGN_IN',
    httpStatus: 403,
    devMessage: 'Entra con tu cuenta, o muestra tu tarjeta una vez en la caja, para usar tus premios en línea.',
  },
  LOYALTY_REWARD_SAME_SALE: {
    code: 'LOYALTY_REWARD_SAME_SALE',
    httpStatus: 422,
    devMessage: 'Este premio se ganó con esta misma compra. Se puede usar en la próxima.',
  },
  LOYALTY_REWARD_STORE: {
    code: 'LOYALTY_REWARD_STORE',
    httpStatus: 422,
    devMessage: 'Este premio no se puede usar en esta sede.',
  },
  LOYALTY_REWARD_CARD_BLOCKED: {
    code: 'LOYALTY_REWARD_CARD_BLOCKED',
    httpStatus: 409,
    devMessage: 'La tarjeta de fidelidad de este cliente está bloqueada.',
  },
  LOYALTY_REWARD_CARD_REQUIRED: {
    code: 'LOYALTY_REWARD_CARD_REQUIRED',
    httpStatus: 422,
    devMessage: 'Esta tienda pide escanear la tarjeta del cliente para usar el premio.',
  },
  LOYALTY_REWARD_STORE_CREDIT: {
    code: 'LOYALTY_REWARD_STORE_CREDIT',
    httpStatus: 422,
    devMessage: 'Este premio es saldo a favor: se usa como medio de pago.',
  },
  LOYALTY_REWARD_PRODUCT_MISSING: {
    code: 'LOYALTY_REWARD_PRODUCT_MISSING',
    httpStatus: 422,
    devMessage: 'Agrega a la venta el producto del premio.',
  },
  LOYALTY_NOTICE_TEMPLATE_INVALID: {
    code: 'LOYALTY_NOTICE_TEMPLATE_INVALID',
    httpStatus: 422,
    devMessage: 'Esa plantilla de WhatsApp no sirve para los avisos de la tarjeta.',
  },

  // MCP (Model Context Protocol)
  // Conexión de una IA externa (QUI-1385)
  MCP_UNAUTHORIZED: {
    code: 'MCP_UNAUTHORIZED',
    httpStatus: 401,
    devMessage: 'La llave de la conexión no es válida.',
  },
  MCP_DISABLED: {
    code: 'MCP_DISABLED',
    httpStatus: 403,
    devMessage: 'La conexión con inteligencias artificiales está apagada en esta tienda.',
  },
  MCP_PLAN_INACTIVE: {
    code: 'MCP_PLAN_INACTIVE',
    httpStatus: 403,
    devMessage: 'El plan de la tienda no está activo. Al ponerse al día, la conexión vuelve sola.',
  },
  MCP_ORIGIN_NOT_ALLOWED: {
    code: 'MCP_ORIGIN_NOT_ALLOWED',
    httpStatus: 403,
    devMessage: 'Este sitio no puede usar la conexión.',
  },
  MCP_RATE_LIMITED: {
    code: 'MCP_RATE_LIMITED',
    httpStatus: 429,
    devMessage: 'Demasiadas consultas seguidas. Intenta de nuevo en un momento.',
  },
  MCP_UNAVAILABLE: {
    code: 'MCP_UNAVAILABLE',
    httpStatus: 503,
    devMessage: 'La conexión no está disponible en este momento. Intenta de nuevo.',
  },
  MCP_CONNECTION_NOT_FOUND: {
    code: 'MCP_CONNECTION_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'No se encontró la conexión.',
  },
  MCP_CHANGE_NOT_FOUND: {
    code: 'MCP_CHANGE_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'No se encontró ese cambio.',
  },
  MCP_CHANGE_OTHER_STORE: {
    code: 'MCP_CHANGE_OTHER_STORE',
    httpStatus: 409,
    devMessage: 'Ese cambio es de otra de tus tiendas. Entra a esa tienda para verlo.',
  },
  MCP_CHANGES_DISABLED: {
    code: 'MCP_CHANGES_DISABLED',
    httpStatus: 403,
    devMessage: 'Esta tienda no permite que una inteligencia artificial proponga cambios.',
  },
  MCP_CONNECTION_LIMIT_USER: {
    code: 'MCP_CONNECTION_LIMIT_USER',
    httpStatus: 409,
    devMessage: 'Ya tienes 5 conexiones activas en esta tienda. Desconecta una en Conectores › Inteligencia artificial (MCP) para crear otra.',
  },
  MCP_CONNECTION_LIMIT_STORE: {
    code: 'MCP_CONNECTION_LIMIT_STORE',
    httpStatus: 409,
    devMessage: 'Esta tienda llegó al máximo de 50 conexiones activas.',
  },
  MCP_PASSWORD_INVALID: {
    code: 'MCP_PASSWORD_INVALID',
    httpStatus: 400,
    devMessage: 'La contraseña no es correcta.',
  },
  MCP_TOO_MANY_ATTEMPTS: {
    code: 'MCP_TOO_MANY_ATTEMPTS',
    httpStatus: 429,
    devMessage: 'Demasiados intentos con la contraseña. Espera 15 minutos.',
  },
  MCP_AUTHORIZATION_EXPIRED: {
    code: 'MCP_AUTHORIZATION_EXPIRED',
    httpStatus: 410,
    devMessage: 'Esta solicitud venció o ya se respondió. Vuelve al programa e intenta conectar de nuevo.',
  },
  // Bulk Image Upload
  BULK_IMG_ZIP_CORRUPT: {
    code: 'BULK_IMG_ZIP_CORRUPT',
    httpStatus: 400,
    devMessage: 'ZIP file is corrupt or invalid',
  },
  BULK_IMG_NO_SKUS: {
    code: 'BULK_IMG_NO_SKUS',
    httpStatus: 400,
    devMessage: 'ZIP contains no valid SKU folders',
  },
  BULK_IMG_SESSION_EXPIRED: {
    code: 'BULK_IMG_SESSION_EXPIRED',
    httpStatus: 404,
    devMessage: 'Analysis session not found or expired',
  },
  BULK_IMG_IN_PROGRESS: {
    code: 'BULK_IMG_IN_PROGRESS',
    httpStatus: 409,
    devMessage: 'Another part of this image upload session is still running',
  },
  BULK_IMG_FORMAT_INVALID: {
    code: 'BULK_IMG_FORMAT_INVALID',
    httpStatus: 400,
    devMessage: 'Unsupported image format',
  },
  BULK_IMG_LIMIT_EXCEEDED: {
    code: 'BULK_IMG_LIMIT_EXCEEDED',
    httpStatus: 400,
    devMessage: 'Product has reached maximum image limit',
  },
  BULK_PROD_FILE_INVALID: {
    code: 'BULK_PROD_FILE_INVALID',
    httpStatus: 400,
    devMessage: 'Excel/CSV file is invalid or corrupt',
  },
  BULK_PROD_EMPTY_FILE: {
    code: 'BULK_PROD_EMPTY_FILE',
    httpStatus: 400,
    devMessage: 'File contains no data rows',
  },
  BULK_PROD_LIMIT_EXCEEDED: {
    code: 'BULK_PROD_LIMIT_EXCEEDED',
    httpStatus: 400,
    devMessage: 'File exceeds maximum product limit (10000)',
  },
  BULK_PROD_SESSION_EXPIRED: {
    code: 'BULK_PROD_SESSION_EXPIRED',
    httpStatus: 404,
    devMessage: 'Analysis session not found or expired',
  },
  BULK_PROD_VALIDATE_001: {
    code: 'BULK_PROD_VALIDATE_001',
    httpStatus: 422,
    devMessage: 'Invalid field type in bulk product data',
  },
  BULK_LOG_NOT_FOUND: {
    code: 'BULK_LOG_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'No se encontró la carga masiva en esta tienda.',
  },
  BULK_JOB_ALREADY_ACTIVE: {
    code: 'BULK_JOB_ALREADY_ACTIVE',
    httpStatus: 409,
    devMessage:
      'Ya hay una carga de este tipo en curso en la tienda. Espera a que termine.',
  },
  BULK_JOB_NOT_FOUND: {
    code: 'BULK_JOB_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'No encontramos esa carga.',
  },
  BULK_JOB_NOT_RETRYABLE: {
    code: 'BULK_JOB_NOT_RETRYABLE',
    httpStatus: 409,
    devMessage: 'Esta carga ya no se puede reanudar. Sube el archivo de nuevo.',
  },
  BULK_JOB_ENQUEUE_FAILED: {
    code: 'BULK_JOB_ENQUEUE_FAILED',
    httpStatus: 503,
    devMessage:
      'No pudimos iniciar la carga por un problema técnico. Intenta de nuevo en unos minutos.',
  },
  BULK_JOB_TIMEOUT: {
    code: 'BULK_JOB_TIMEOUT',
    httpStatus: 504,
    devMessage: 'La carga superó el tiempo máximo de procesamiento.',
  },
  BULK_JOB_INTERRUPTED: {
    code: 'BULK_JOB_INTERRUPTED',
    httpStatus: 500,
    devMessage: 'La carga se interrumpió mientras se procesaba un lote.',
  },
  BULK_JOB_NO_HANDLER: {
    code: 'BULK_JOB_NO_HANDLER',
    httpStatus: 500,
    devMessage: 'No hay procesador registrado para este tipo de carga.',
  },
  // Papelera de reciclaje (QUI-1530).
  TRASH_ITEM_NOT_FOUND: {
    code: 'TRASH_ITEM_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Ese elemento ya no está en la papelera.',
  },
  TRASH_ITEM_IN_USE: {
    code: 'TRASH_ITEM_IN_USE',
    httpStatus: 409,
    devMessage: 'No se puede eliminar porque otros registros lo están usando.',
  },
  // Importador universal: run, análisis y cancelación (odd/tasks/importador-universal.md T0.5).
  IMPORT_RUN_NOT_FOUND: {
    code: 'IMPORT_RUN_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'No encontramos esa importación.',
  },
  IMPORT_RUN_NOT_CANCELLABLE: {
    code: 'IMPORT_RUN_NOT_CANCELLABLE',
    httpStatus: 409,
    devMessage:
      'Esta importación ya no se puede cancelar desde aquí: ya terminó o está cargando datos.',
  },
  IMPORT_RUN_RATE_LIMITED: {
    code: 'IMPORT_RUN_RATE_LIMITED',
    httpStatus: 429,
    devMessage:
      'Alcanzaste el límite de importaciones nuevas por hora en esta tienda. Inténtalo más tarde.',
  },
  IMPORT_RUN_ENQUEUE_FAILED: {
    code: 'IMPORT_RUN_ENQUEUE_FAILED',
    httpStatus: 503,
    devMessage:
      'No pudimos iniciar el análisis por un problema técnico. Intenta de nuevo en unos minutos.',
  },
  IMPORT_RUN_AUTHOR_ONLY: {
    code: 'IMPORT_RUN_AUTHOR_ONLY',
    httpStatus: 403,
    devMessage: 'Solo quien inició la importación puede hacer esta acción.',
  },
  IMPORT_RUN_STATE_CONFLICT: {
    code: 'IMPORT_RUN_STATE_CONFLICT',
    httpStatus: 409,
    devMessage: 'La importación cambió de estado mientras hacías esta acción. Recarga para ver su estado actual.',
  },
  IMPORT_RUN_REVISION_CONFLICT: {
    code: 'IMPORT_RUN_REVISION_CONFLICT',
    httpStatus: 409,
    devMessage: 'La vista previa cambió mientras la revisabas. Recarga para ver la versión actual.',
  },
  IMPORT_RUN_ROW_LIMIT: {
    code: 'IMPORT_RUN_ROW_LIMIT',
    httpStatus: 409,
    devMessage: 'La importación supera el límite de filas. Divídela o quita archivos.',
  },
  IMPORT_RUN_AI_REVIEW_REQUIRED: {
    code: 'IMPORT_RUN_AI_REVIEW_REQUIRED',
    httpStatus: 422,
    devMessage: 'Confirma que revisaste los datos leídos con IA antes de cargar.',
  },
  IMPORT_SPLIT_ORDER: {
    code: 'IMPORT_SPLIT_ORDER',
    httpStatus: 409,
    devMessage: 'Carga primero la parte 1 de esta importación.',
  },
  IMPORT_UNDO_WINDOW_CLOSED: {
    code: 'IMPORT_UNDO_WINDOW_CLOSED',
    httpStatus: 409,
    devMessage: 'El plazo para deshacer esta importación ya terminó.',
  },
  IMPORT_SOURCE_NOT_FOUND: {
    code: 'IMPORT_SOURCE_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'No encontramos ese archivo.',
  },
  IMPORT_SOURCE_HASH_INVALID: {
    code: 'IMPORT_SOURCE_HASH_INVALID',
    httpStatus: 422,
    devMessage: 'El archivo subido no coincide con el anunciado. Súbelo de nuevo.',
  },
  IMPORT_ATTACHMENT_NOT_FOUND: {
    code: 'IMPORT_ATTACHMENT_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'No encontramos ese archivo.',
  },
  IMPORT_AI_CONSENT_REQUIRED: {
    code: 'IMPORT_AI_CONSENT_REQUIRED',
    httpStatus: 409,
    devMessage: 'Esta importación necesita tu permiso para leer con IA.',
  },
  IMPORT_AI_RANGE_INVALID: {
    code: 'IMPORT_AI_RANGE_INVALID',
    httpStatus: 422,
    devMessage: 'Las páginas elegidas para leer con IA no son válidas.',
  },
  IMPORT_AI_QUOTA_STILL_PAUSED: {
    code: 'IMPORT_AI_QUOTA_STILL_PAUSED',
    httpStatus: 409,
    devMessage: 'Todavía no hay saldo de IA para continuar la lectura.',
  },
  IMPORT_VEX_HANDOFF_REQUIRED: {
    code: 'IMPORT_VEX_HANDOFF_REQUIRED',
    httpStatus: 409,
    devMessage: 'Esta carga se confirma en el Importador. Abre el enlace para revisarla.',
  },
  IMPORT_TABLE_LAYOUT_INVALID: {
    code: 'IMPORT_TABLE_LAYOUT_INVALID',
    httpStatus: 422,
    devMessage: 'El ajuste de columnas de esta tabla no es válido.',
  },
  IMPORT_TABLE_OPENING_EXISTS: {
    code: 'IMPORT_TABLE_OPENING_EXISTS',
    httpStatus: 409,
    devMessage: 'Ya existen saldos de apertura cargados para este periodo.',
  },
  IMPORT_TABLE_SOURCE_ID_RANGE: {
    code: 'IMPORT_TABLE_SOURCE_ID_RANGE',
    httpStatus: 422,
    devMessage: 'Los identificadores de origen de esta tabla están fuera del rango permitido.',
  },
  IMPORT_TABLE_CODE_CONFLICT: {
    code: 'IMPORT_TABLE_CODE_CONFLICT',
    httpStatus: 409,
    devMessage: 'Otro proceso usó el mismo código mientras se cargaba esta tabla.',
  },
  IMPORT_ROW_RELATION_MISSING: {
    code: 'IMPORT_ROW_RELATION_MISSING',
    httpStatus: 422,
    devMessage: 'La fila apunta a un registro que no existe.',
  },
  IMPORT_ROW_INVALID: {
    code: 'IMPORT_ROW_INVALID',
    httpStatus: 422,
    devMessage: 'La fila tiene datos que no son válidos.',
  },
  IMPORT_INFRA_UNAVAILABLE: {
    code: 'IMPORT_INFRA_UNAVAILABLE',
    httpStatus: 503,
    devMessage: 'Algo falló de nuestro lado; tu importación quedó guardada y puedes continuar.',
  },
  BULK_PROD_UPLOAD_FAILED: {
    code: 'BULK_PROD_UPLOAD_FAILED',
    httpStatus: 500,
    devMessage: 'Bulk product upload failed unexpectedly',
  },
  BULK_PROD_REF_001: {
    code: 'BULK_PROD_REF_001',
    httpStatus: 404,
    devMessage: 'Referenced record not found during bulk product operation',
  },
  // Invoice Scanner
  INV_SCAN_AI_FAIL: {
    code: 'INV_SCAN_AI_FAIL',
    httpStatus: 502,
    devMessage: 'AI invoice OCR processing failed',
  },
  INV_SCAN_PARSE_FAIL: {
    code: 'INV_SCAN_PARSE_FAIL',
    httpStatus: 422,
    devMessage: 'Failed to parse AI OCR response as valid JSON',
  },
  /**
   * The model returned syntactically valid JSON but omitted a field the
   * scanner requires (supplier or a non-empty line_items). Kept distinct from
   * INV_SCAN_PARSE_FAIL: both used to surface as "no se pudo parsear el
   * JSON", which sent debugging down the wrong path — a POS receipt with no
   * printed invoice number or subtotal is an EXTRACTION gap, not a parser bug.
   *
   * `total` NO entra en esta lista: una factura multipágina devuelve todas sus
   * líneas con `total: null` porque el pie quedó fuera de la vista del modelo,
   * y exigirlo tiraba un escaneo íntegro. Se deriva sumando las líneas y se
   * avisa en `scan_warnings` (ver normalizeOcrResponse).
   */
  INV_SCAN_INCOMPLETE: {
    code: 'INV_SCAN_INCOMPLETE',
    httpStatus: 422,
    devMessage: 'AI OCR response parsed but is missing required fields',
  },
  INV_SCAN_NO_FILE: {
    code: 'INV_SCAN_NO_FILE',
    httpStatus: 400,
    devMessage: 'No invoice file provided',
  },
  INV_SCAN_INVALID_FILE: {
    code: 'INV_SCAN_INVALID_FILE',
    httpStatus: 400,
    devMessage: 'Invalid file type — only images and PDFs are accepted',
  },

  // Member Roster Scanner (bulk member import via AI)
  MEMBER_SCAN_NO_FILE: {
    code: 'MEMBER_SCAN_NO_FILE',
    httpStatus: 400,
    devMessage: 'No roster file provided',
  },
  MEMBER_SCAN_INVALID_FILE: {
    code: 'MEMBER_SCAN_INVALID_FILE',
    httpStatus: 400,
    devMessage: 'Invalid file type — only images and PDFs are accepted',
  },
  MEMBER_SCAN_AI_FAIL: {
    code: 'MEMBER_SCAN_AI_FAIL',
    httpStatus: 502,
    devMessage: 'AI member roster processing failed',
  },
  MEMBER_SCAN_PARSE_FAIL: {
    code: 'MEMBER_SCAN_PARSE_FAIL',
    httpStatus: 422,
    devMessage: 'Failed to parse AI member roster response as valid JSON',
  },
  MEMBER_BULK_EMPTY: {
    code: 'MEMBER_BULK_EMPTY',
    httpStatus: 400,
    devMessage: 'No members detected in the roster document',
  },
  MEMBER_BULK_TOO_MANY: {
    code: 'MEMBER_BULK_TOO_MANY',
    httpStatus: 400,
    devMessage: 'Too many members; maximum 200 per upload',
  },

  // Route Sheet Scanner (planilla de ruta extraction)
  RTSCAN_AI_FAIL: {
    code: 'RTSCAN_AI_FAIL',
    httpStatus: 502,
    devMessage: 'AI route sheet processing failed',
  },
  RTSCAN_PARSE_FAIL: {
    code: 'RTSCAN_PARSE_FAIL',
    httpStatus: 422,
    devMessage: 'Failed to parse AI route sheet response',
  },
  RTSCAN_NO_FILE: {
    code: 'RTSCAN_NO_FILE',
    httpStatus: 400,
    devMessage: 'No route sheet file provided',
  },
  RTSCAN_INVALID_FILE: {
    code: 'RTSCAN_INVALID_FILE',
    httpStatus: 400,
    devMessage: 'Invalid file type — only PDFs and images are accepted',
  },
  RTSCAN_MATCH_001: {
    code: 'RTSCAN_MATCH_001',
    httpStatus: 400,
    devMessage: 'Could not match a scanned row to a route stop',
  },
  /**
   * Route-sheet confirm payload rejected BEFORE writing anything: a value out
   * of range (amount, confidence, id), a missing reason for a rejected/released
   * stop, or a collection on a prepaid / not-delivered stop.
   */
  RTSCAN_CONFIRM_INVALID: {
    code: 'RTSCAN_CONFIRM_INVALID',
    httpStatus: 400,
    devMessage: 'Invalid route sheet confirmation; nothing was applied',
  },

  // RUT Scanner (fiscal identity extraction)
  RUT_SCAN_AI_FAIL: {
    code: 'RUT_SCAN_AI_FAIL',
    httpStatus: 502,
    devMessage: 'AI RUT document extraction failed',
  },
  RUT_SCAN_PARSE_FAIL: {
    code: 'RUT_SCAN_PARSE_FAIL',
    httpStatus: 422,
    devMessage: 'Failed to parse AI RUT response as valid JSON',
  },
  RUT_SCAN_NO_FILE: {
    code: 'RUT_SCAN_NO_FILE',
    httpStatus: 400,
    devMessage: 'No RUT file provided',
  },
  RUT_SCAN_INVALID_FILE: {
    code: 'RUT_SCAN_INVALID_FILE',
    httpStatus: 400,
    devMessage: 'Invalid file type — only images and PDFs are accepted',
  },

  // DIAN Resolution Scanner (numbering resolution extraction)
  RESOLUTION_SCAN_AI_FAIL: {
    code: 'RESOLUTION_SCAN_AI_FAIL',
    httpStatus: 502,
    devMessage: 'AI DIAN resolution extraction failed',
  },
  RESOLUTION_SCAN_PARSE_FAIL: {
    code: 'RESOLUTION_SCAN_PARSE_FAIL',
    httpStatus: 422,
    devMessage: 'Failed to parse AI DIAN resolution response as valid JSON',
  },
  RESOLUTION_SCAN_NO_FILE: {
    code: 'RESOLUTION_SCAN_NO_FILE',
    httpStatus: 400,
    devMessage: 'No DIAN resolution file provided',
  },
  RESOLUTION_SCAN_INVALID_FILE: {
    code: 'RESOLUTION_SCAN_INVALID_FILE',
    httpStatus: 400,
    devMessage: 'Invalid file type — only images and PDFs are accepted',
  },

  // DIAN Habilitación Scanner (software + test set + test resolution)
  HABILITATION_SCAN_AI_FAIL: {
    code: 'HABILITATION_SCAN_AI_FAIL',
    httpStatus: 502,
    devMessage: 'AI DIAN habilitation extraction failed',
  },
  HABILITATION_SCAN_PARSE_FAIL: {
    code: 'HABILITATION_SCAN_PARSE_FAIL',
    httpStatus: 422,
    devMessage: 'Failed to parse AI DIAN habilitation response as valid JSON',
  },
  HABILITATION_SCAN_NO_FILE: {
    code: 'HABILITATION_SCAN_NO_FILE',
    httpStatus: 400,
    devMessage: 'No DIAN habilitation file provided',
  },
  HABILITATION_SCAN_INVALID_FILE: {
    code: 'HABILITATION_SCAN_INVALID_FILE',
    httpStatus: 400,
    devMessage: 'Invalid file type — only images and PDFs are accepted',
  },
  HABILITATION_SCAN_TOO_MANY_FILES: {
    code: 'HABILITATION_SCAN_TOO_MANY_FILES',
    httpStatus: 400,
    devMessage: 'Too many files — the habilitation scanner accepts up to 3',
  },

  // Escáner IA de borrador de factura de venta («Nueva factura» → leer con IA).
  // Nada se crea ni se emite: el resultado es un borrador para revisar.
  INVOICE_DRAFT_SCAN_NO_FILES: {
    code: 'INVOICE_DRAFT_SCAN_NO_FILES',
    httpStatus: 400,
    devMessage: 'No file provided for the invoice draft scan',
  },
  INVOICE_DRAFT_SCAN_TOO_MANY_FILES: {
    code: 'INVOICE_DRAFT_SCAN_TOO_MANY_FILES',
    httpStatus: 400,
    devMessage: 'Too many files — the invoice draft scanner accepts up to 6',
  },
  INVOICE_DRAFT_SCAN_UNSUPPORTED_TYPE: {
    code: 'INVOICE_DRAFT_SCAN_UNSUPPORTED_TYPE',
    httpStatus: 400,
    devMessage:
      'Unsupported file type — only JPEG, PNG, WebP and PDF are accepted (Word/Excel are not)',
  },
  INVOICE_DRAFT_SCAN_PARSE_FAIL: {
    code: 'INVOICE_DRAFT_SCAN_PARSE_FAIL',
    httpStatus: 422,
    devMessage: 'Failed to parse the AI invoice draft response as valid JSON',
  },
  INVOICE_DRAFT_SCAN_AI_FAILED: {
    code: 'INVOICE_DRAFT_SCAN_AI_FAILED',
    httpStatus: 502,
    devMessage: 'AI invoice draft extraction failed',
  },
  INVOICE_DRAFT_SCAN_NOT_READY: {
    code: 'INVOICE_DRAFT_SCAN_NOT_READY',
    httpStatus: 409,
    devMessage:
      'The invoice draft scanner AI application is missing, inactive or has no vision model linked',
  },
  INVOICE_DRAFT_SCAN_PLATFORM_FORBIDDEN: {
    code: 'INVOICE_DRAFT_SCAN_PLATFORM_FORBIDDEN',
    httpStatus: 403,
    devMessage:
      'The platform invoice draft scan requires a super-admin context without store',
  },

  // QUI-1548 — lectura con IA del soporte de una compra (documento soporte).
  SUPPORT_DOCUMENT_SCAN_NO_INPUT: {
    code: 'SUPPORT_DOCUMENT_SCAN_NO_INPUT',
    httpStatus: 400,
    devMessage: 'No file or text provided for the support document scan',
  },
  SUPPORT_DOCUMENT_SCAN_TOO_MANY_FILES: {
    code: 'SUPPORT_DOCUMENT_SCAN_TOO_MANY_FILES',
    httpStatus: 400,
    devMessage: 'Too many files — the support document scanner accepts up to 3',
  },
  SUPPORT_DOCUMENT_SCAN_UNSUPPORTED_TYPE: {
    code: 'SUPPORT_DOCUMENT_SCAN_UNSUPPORTED_TYPE',
    httpStatus: 400,
    devMessage: 'Unsupported file type — only JPEG, PNG, WebP and PDF are accepted',
  },
  SUPPORT_DOCUMENT_SCAN_AI_FAILED: {
    code: 'SUPPORT_DOCUMENT_SCAN_AI_FAILED',
    httpStatus: 502,
    devMessage: 'AI support document extraction failed',
  },
  SUPPORT_DOCUMENT_SCAN_NOT_READY: {
    code: 'SUPPORT_DOCUMENT_SCAN_NOT_READY',
    httpStatus: 409,
    devMessage:
      'The support document AI application is missing, inactive or has no vision model linked',
  },
  SUPPORT_DOCUMENT_SCAN_PLATFORM_FORBIDDEN: {
    code: 'SUPPORT_DOCUMENT_SCAN_PLATFORM_FORBIDDEN',
    httpStatus: 403,
    devMessage:
      'The platform support document scan requires a super-admin context without store',
  },

  // Monitoring
  MON_CW_001: {
    code: 'MON_CW_001',
    httpStatus: 502,
    devMessage: 'CloudWatch API request failed',
  },
  MON_METRICS_001: {
    code: 'MON_METRICS_001',
    httpStatus: 500,
    devMessage: 'Failed to collect server metrics',
  },

  // Metadata Fields
  META_FIND_001: {
    code: 'META_FIND_001',
    httpStatus: 404,
    devMessage: 'Metadata field not found',
  },
  META_CREATE_001: {
    code: 'META_CREATE_001',
    httpStatus: 400,
    devMessage: 'Error creating metadata field',
  },
  META_DUP_001: {
    code: 'META_DUP_001',
    httpStatus: 409,
    devMessage: 'Duplicate metadata field key',
  },
  META_VALIDATE_001: {
    code: 'META_VALIDATE_001',
    httpStatus: 400,
    devMessage: 'Invalid metadata value',
  },
  META_DEL_001: {
    code: 'META_DEL_001',
    httpStatus: 409,
    devMessage: 'Metadata field is used in a template',
  },

  // Data Collection
  DCOL_FIND_001: {
    code: 'DCOL_FIND_001',
    httpStatus: 404,
    devMessage: 'Data collection template not found',
  },
  DCOL_FIND_002: {
    code: 'DCOL_FIND_002',
    httpStatus: 404,
    devMessage: 'Submission not found',
  },
  DCOL_TOKEN_001: {
    code: 'DCOL_TOKEN_001',
    httpStatus: 404,
    devMessage: 'Invalid or expired token',
  },
  DCOL_TOKEN_002: {
    code: 'DCOL_TOKEN_002',
    httpStatus: 400,
    devMessage: 'Submission already completed',
  },
  DCOL_CREATE_001: {
    code: 'DCOL_CREATE_001',
    httpStatus: 400,
    devMessage: 'Error creating submission',
  },
  DCOL_DELETE_001: {
    code: 'DCOL_DELETE_001',
    httpStatus: 400,
    devMessage: 'Cannot delete template with existing submissions',
  },
  DCOL_PRODUCT_001: {
    code: 'DCOL_PRODUCT_001',
    httpStatus: 400,
    devMessage: 'Product not found in this store or is not a service',
  },
  // La planilla del CRM (pipeline y ficha del cliente) solo usa plantillas
  // activas de tipo Cliente (QUI-1043).
  DCOL_CRM_001: {
    code: 'DCOL_CRM_001',
    httpStatus: 422,
    devMessage: 'Solo una plantilla activa de tipo Cliente puede usarse en el CRM.',
  },
  // «Crear plantilla con IA (PDF/foto)»: borrador generado desde un formulario.
  DCOL_AI_001: {
    code: 'DCOL_AI_001',
    httpStatus: 400,
    devMessage: 'Invalid file for the AI template draft (type, size or content)',
  },
  DCOL_AI_002: {
    code: 'DCOL_AI_002',
    httpStatus: 422,
    devMessage: 'The AI did not return a readable template JSON',
  },
  DCOL_AI_003: {
    code: 'DCOL_AI_003',
    httpStatus: 422,
    devMessage: 'The AI template draft was cut by the output length limit',
  },
  DCOL_AI_004: {
    code: 'DCOL_AI_004',
    httpStatus: 422,
    devMessage: 'The document pages could not be prepared for the AI',
  },
  DCOL_AI_005: {
    code: 'DCOL_AI_005',
    httpStatus: 502,
    devMessage: 'The AI provider did not answer the template draft request',
  },
  DCOL_CRM_002: {
    code: 'DCOL_CRM_002',
    httpStatus: 409,
    devMessage: 'Another template was marked as the CRM default at the same time.',
  },
  // Importación de plantillas desde JSON (contrato vendix.data-collection-template/v1).
  DCOL_IMPORT_001: {
    code: 'DCOL_IMPORT_001',
    httpStatus: 422,
    devMessage: 'The template JSON has errors (see details.errors).',
  },
  // Adjuntos del formulario público de recolección de datos.
  DCOL_UPLOAD_001: {
    code: 'DCOL_UPLOAD_001',
    httpStatus: 400,
    devMessage: 'File type or content not allowed for this field.',
  },
  DCOL_UPLOAD_002: {
    code: 'DCOL_UPLOAD_002',
    httpStatus: 400,
    devMessage: 'File exceeds the maximum size for this field.',
  },
  DCOL_UPLOAD_003: {
    code: 'DCOL_UPLOAD_003',
    httpStatus: 400,
    devMessage: 'The field is not a documents field of this form.',
  },
  DCOL_UPLOAD_004: {
    code: 'DCOL_UPLOAD_004',
    httpStatus: 400,
    devMessage: 'Attachment does not belong to this store or too many files.',
  },

  // Customer History
  CUST_HISTORY_001: {
    code: 'CUST_HISTORY_001',
    httpStatus: 404,
    devMessage: 'Customer history not found',
  },
  CUST_HISTORY_002: {
    code: 'CUST_HISTORY_002',
    httpStatus: 404,
    devMessage: 'Booking not found in history',
  },
  CUST_HISTORY_003: {
    code: 'CUST_HISTORY_003',
    httpStatus: 404,
    devMessage: 'Note not found',
  },

  // Service station reservation allocation (CP estaciones / B.2)
  STATION_001: {
    code: 'STATION_001',
    httpStatus: 400,
    devMessage: 'Service, provider, and station are not compatible',
  },
  STATION_002: {
    code: 'STATION_002',
    httpStatus: 409,
    devMessage: 'The station interval is already allocated',
  },
  STATION_003: {
    code: 'STATION_003',
    httpStatus: 409,
    devMessage: 'The provider interval is already allocated',
  },
  STATION_005: {
    code: 'STATION_005',
    httpStatus: 409,
    devMessage: 'An active service session already exists for this station',
  },
  STATION_006: {
    code: 'STATION_006',
    httpStatus: 409,
    devMessage: 'The service session lifecycle transition is invalid or stale',
  },
  STATION_007: {
    code: 'STATION_007',
    httpStatus: 422,
    devMessage: 'Required customer or service subject information is missing',
  },
  // Hotfix 6-dic — an inactive provider cannot be assigned to a service.
  PROVIDER_INACTIVE_001: {
    code: 'PROVIDER_INACTIVE_001',
    httpStatus: 409,
    devMessage: 'The service provider is inactive and cannot be assigned to a service',
  },
  STATION_004: {
    code: 'STATION_004',
    httpStatus: 404,
    devMessage: 'Service station not found in this store',
  },
  STATION_008: {
    code: 'STATION_008',
    httpStatus: 409,
    devMessage: 'A PostgreSQL allocation exclusion constraint was violated',
  },
  STATION_009: {
    code: 'STATION_009',
    httpStatus: 400,
    devMessage: 'The service allocation interval is invalid or in the past',
  },
  STATION_011: {
    code: 'STATION_011',
    httpStatus: 409,
    devMessage: 'The service booking hold has expired',
  },
  STATION_012: {
    code: 'STATION_012',
    httpStatus: 400,
    devMessage: 'A station is required for this service',
  },
  STATION_INDUSTRY_001: {
    code: 'STATION_INDUSTRY_001',
    httpStatus: 403,
    devMessage: 'Store industry does not support service stations (service required)',
  },
  STATION_013: {
    code: 'STATION_013',
    httpStatus: 400,
    devMessage: 'Service session intake values include fields outside the linked data collection template',
  },
  STATION_014: {
    code: 'STATION_014',
    httpStatus: 404,
    devMessage: 'No active store domain to build the station public URL',
  },
  STATION_015: {
    code: 'STATION_015',
    httpStatus: 409,
    devMessage: 'Closing a station session with a pending balance requires an identified customer on the order',
  },
  STATION_016: {
    code: 'STATION_016',
    httpStatus: 409,
    devMessage: 'The requested interval is outside the station or store opening hours',
  },
  STATION_017: {
    code: 'STATION_017',
    httpStatus: 400,
    devMessage: 'The service duration must be a multiple of the station booking block',
  },
  // QUI-1413 — the service a station keeps for its bookings is edited only from the station.
  STATION_PRODUCT_LOCKED_001: {
    code: 'STATION_PRODUCT_LOCKED_001',
    httpStatus: 409,
    devMessage: 'The service belongs to a station and is managed from it',
  },
  STATION_018: {
    code: 'STATION_018',
    httpStatus: 409,
    devMessage: 'The station assigned to the provider cannot serve this booking',
  },
  SERVICE_BOOKING_001: {
    code: 'SERVICE_BOOKING_001',
    httpStatus: 409,
    devMessage: 'A required service booking could not be allocated during checkout',
  },
  // QUI-1063 — "Agregar cargo" of a service booking onto its order.
  BOOKING_CHARGE_001: {
    code: 'BOOKING_CHARGE_001',
    httpStatus: 400,
    devMessage: 'The charge cannot be added to the booking order',
  },
  SERVICE_BUDGET_001: {
    code: 'SERVICE_BUDGET_001',
    httpStatus: 409,
    devMessage: 'The service order total exceeds its current approved customer budget',
  },
  SERVICE_BUDGET_002: {
    code: 'SERVICE_BUDGET_002',
    httpStatus: 409,
    devMessage: 'The service proposal or its order/budget snapshot is stale',
  },
  SERVICE_BUDGET_003: {
    code: 'SERVICE_BUDGET_003',
    httpStatus: 410,
    devMessage: 'The service proposal approval link is expired or revoked',
  },
  SERVICE_BUDGET_004: {
    code: 'SERVICE_BUDGET_004',
    httpStatus: 403,
    devMessage: 'The service proposal approval proof is invalid',
  },
  STATION_010: {
    code: 'STATION_010',
    httpStatus: 403,
    devMessage: 'Missing staff permission for service station action',
  },
  SERVICE_QR_001: {
    code: 'SERVICE_QR_001',
    httpStatus: 410,
    devMessage: 'The service session access link is invalid or expired',
  },
  SERVICE_CONTACT_001: {
    code: 'SERVICE_CONTACT_001',
    httpStatus: 422,
    devMessage: 'No usable contact channel available for the service customer',
  },
  SERVICE_CONTACT_002: {
    code: 'SERVICE_CONTACT_002',
    httpStatus: 503,
    devMessage: 'Service session notification delivery failed',
  },
  SERVICE_QR_002: {
    code: 'SERVICE_QR_002',
    httpStatus: 429,
    devMessage: 'Too many concurrent progress connections on service session',
  },

  // Booking Confirmation
  BOOK_CONFIRM_001: {
    code: 'BOOK_CONFIRM_001',
    httpStatus: 404,
    devMessage: 'Invalid or expired confirmation token',
  },
  BOOK_CONFIRM_002: {
    code: 'BOOK_CONFIRM_002',
    httpStatus: 400,
    devMessage: 'Token already used',
  },
  BOOK_CONFIRM_003: {
    code: 'BOOK_CONFIRM_003',
    httpStatus: 409,
    devMessage: 'La reserva ya no admite este cambio: fue cancelada o ya avanzó de estado.',
  },
  BOOK_CHECKIN_001: {
    code: 'BOOK_CHECKIN_001',
    httpStatus: 400,
    devMessage: 'Booking not in confirmed state',
  },
  BOOK_CHECKIN_002: {
    code: 'BOOK_CHECKIN_002',
    httpStatus: 400,
    devMessage: 'Already checked in',
  },

  // Email Templates
  EMAIL_TPL_001: {
    code: 'EMAIL_TPL_001',
    httpStatus: 404,
    devMessage: 'Email template not found',
  },

  // Shipping Assignment
  ORD_SHIP_LOCKED_001: {
    code: 'ORD_SHIP_LOCKED_001',
    httpStatus: 409,
    devMessage: 'Cannot change shipping method after order has been shipped',
  },

  // Order Fast-Track & Shipping Flow
  ORD_SHIP_REQUIRED_FOR_FLOW_001: {
    code: 'ORD_SHIP_REQUIRED_FOR_FLOW_001',
    httpStatus: 400,
    devMessage: 'Esta orden requiere un metodo de envio antes de continuar.',
  },
  ORD_SHIP_NO_RATE_FOR_ADDRESS_001: {
    code: 'ORD_SHIP_NO_RATE_FOR_ADDRESS_001',
    httpStatus: 422,
    devMessage:
      'No hay tarifas configuradas para la direccion del cliente en este metodo.',
  },
  ORD_FAST_TRACK_INVALID_STATE_001: {
    code: 'ORD_FAST_TRACK_INVALID_STATE_001',
    httpStatus: 400,
    devMessage: 'La orden ya esta finalizada, cancelada o reembolsada.',
  },
  ORD_FAST_TRACK_PAYMENT_REQUIRED_001: {
    code: 'ORD_FAST_TRACK_PAYMENT_REQUIRED_001',
    httpStatus: 400,
    devMessage:
      'Se requiere informacion de pago para procesar la orden completa.',
  },
  ORD_CASH_SESSION_ORDER_STALE_001: {
    code: 'ORD_CASH_SESSION_ORDER_STALE_001',
    httpStatus: 409,
    devMessage: 'La orden cambió mientras se procesaba desde el cierre de caja.',
  },

  // ===== SaaS Subscriptions =====
  SUBSCRIPTION_001: {
    code: 'SUBSCRIPTION_001',
    httpStatus: 404,
    devMessage: 'No subscription found for this store',
  },
  SUBSCRIPTION_002: {
    code: 'SUBSCRIPTION_002',
    httpStatus: 402,
    devMessage: 'Subscription is in draft state; activation required',
  },
  SUBSCRIPTION_003: {
    code: 'SUBSCRIPTION_003',
    httpStatus: 403,
    devMessage: 'Subscription is cancelled/expired',
  },
  SUBSCRIPTION_004: {
    code: 'SUBSCRIPTION_004',
    httpStatus: 403,
    devMessage: 'Store has no active subscription for AI features',
  },
  SUBSCRIPTION_005: {
    code: 'SUBSCRIPTION_005',
    httpStatus: 403,
    devMessage: 'Feature not included in your current plan',
  },
  SUBSCRIPTION_006: {
    code: 'SUBSCRIPTION_006',
    httpStatus: 429,
    devMessage: 'AI quota exceeded for this billing period',
  },
  /**
   * cuotas-ia-planes: the store reached 100 % of a window of its AI token
   * pool (5 h, week or month). The message says which one and when it is
   * back; `details.resets_at` carries the time.
   */
  AI_POOL_001: {
    code: 'AI_POOL_001',
    httpStatus: 429,
    devMessage: 'AI token pool window exhausted for this store',
  },
  SUBSCRIPTION_007: {
    code: 'SUBSCRIPTION_007',
    httpStatus: 200,
    devMessage: 'Subscription past due — degraded mode',
  },
  SUBSCRIPTION_008: {
    code: 'SUBSCRIPTION_008',
    httpStatus: 402,
    devMessage: 'Subscription suspended due to unpaid balance',
  },
  SUBSCRIPTION_009: {
    code: 'SUBSCRIPTION_009',
    httpStatus: 402,
    devMessage: 'Subscription blocked — resolve billing to continue',
  },
  SUBSCRIPTION_010: {
    code: 'SUBSCRIPTION_010',
    httpStatus: 409,
    devMessage: 'Invalid subscription state transition',
  },
  SUBSCRIPTION_011: {
    code: 'SUBSCRIPTION_011',
    httpStatus: 402,
    devMessage: 'Plan retired — choose an active plan to continue',
  },
  /**
   * The client organization lacks the fiscal identity DIAN requires from the
   * adquiriente (NIT, DV, document type, legal name, or billing address).
   *
   * This is checked BEFORE the fiscal consecutive is allocated: a rejected
   * document still burns its number, and a numbering resolution has a finite
   * range, so emitting a knowingly-incomplete document trades a permanent hole
   * in the sequence for a rejection that was predictable.
   */
  SUBSCRIPTION_FISCAL_001: {
    code: 'SUBSCRIPTION_FISCAL_001',
    httpStatus: 412,
    devMessage:
      'The organization is missing fiscal data required by DIAN for the acquirer party',
  },
  /**
   * La identidad fiscal del adquiriente ESTÁ completa —todos los campos
   * presentes— pero no es emitible: el DV no corresponde al NIT, el municipio
   * no pertenece al departamento, el correo no tiene forma de correo, o el tipo
   * de documento contradice al tipo de persona.
   *
   * Es un código distinto de `SUBSCRIPTION_FISCAL_001` a propósito. «Falta un
   * dato» y «el dato que diste no cuadra» se arreglan en pantallas distintas y
   * con instrucciones distintas, y colapsarlos en un 412 obligaba a la UI a
   * adivinar cuál de los dos estaba viendo.
   *
   * 422, no 412: la petición llegó bien formada y con todo lo exigido; lo que
   * no se puede procesar es su CONTENIDO. `details.blockers[]` trae un
   * `{ code, field, problem, fix }` por defecto, tal como lo devuelve
   * `CustomerFiscalIdentityValidator`, para que la pantalla nombre el clic
   * exacto en vez de decir «datos inválidos».
   *
   * Se emite ANTES de crear la factura y de abrir el widget de pago. Ese orden
   * es el punto entero: cobrarle a un cliente y descubrir después que su
   * documento no emite deja el dinero adentro y la factura afuera, que fue
   * exactamente lo que pasó el 17/08/2026.
   */
  SUBSCRIPTION_FISCAL_002: {
    code: 'SUBSCRIPTION_FISCAL_002',
    httpStatus: 422,
    devMessage:
      'The acquirer fiscal identity is complete but not emittable — see details.blockers',
  },
  SUBSCRIPTION_INTERNAL_ERROR: {
    code: 'SUBSCRIPTION_INTERNAL_ERROR',
    httpStatus: 500,
    devMessage: 'Internal error while resolving subscription access',
  },
  SUBSCRIPTION_VALIDATION: {
    code: 'SUBSCRIPTION_VALIDATION',
    httpStatus: 400,
    devMessage: 'Subscription checkout validation failed',
  },
  SUBSCRIPTION_ACTIVATION_START_RANGE: {
    code: 'SUBSCRIPTION_ACTIVATION_START_RANGE',
    httpStatus: 400,
    devMessage:
      'La fecha de inicio del período debe estar entre hoy menos 31 días y hoy',
  },
  SUBSCRIPTION_ACTIVATION_UNDERPAYMENT: {
    code: 'SUBSCRIPTION_ACTIVATION_UNDERPAYMENT',
    httpStatus: 400,
    devMessage:
      'El monto recibido es menor que el total a cobrar; marca "Aceptar pago parcial" e indica una nota',
  },
  SUBSCRIPTION_PAY_001: {
    code: 'SUBSCRIPTION_PAY_001',
    httpStatus: 400,
    devMessage: 'Subscription payment method missing or disabled',
  },
  SUBSCRIPTION_PRORATION_001: {
    code: 'SUBSCRIPTION_PRORATION_001',
    httpStatus: 400,
    devMessage: 'Invalid proration parameters',
  },
  SUBSCRIPTION_PROMO_002: {
    code: 'SUBSCRIPTION_PROMO_002',
    httpStatus: 409,
    devMessage: 'Store does not meet promotional plan eligibility rules',
  },

  SUBSCRIPTION_TOKEN_INVALID: {
    code: 'SUBSCRIPTION_TOKEN_INVALID',
    httpStatus: 400,
    devMessage: 'Wompi provider token is invalid or expired',
  },
  SUBSCRIPTION_CARD_DECLINED: {
    code: 'SUBSCRIPTION_CARD_DECLINED',
    httpStatus: 402,
    devMessage: 'Card was declined or blocked by the payment provider',
  },
  SUBSCRIPTION_PROVIDER_UNAVAILABLE: {
    code: 'SUBSCRIPTION_PROVIDER_UNAVAILABLE',
    httpStatus: 503,
    devMessage: 'Payment provider is unavailable or timed out',
  },

  // Platform-level payment gateway (superadmin/subscriptions/gateway)
  SUBSCRIPTION_GATEWAY_001: {
    code: 'SUBSCRIPTION_GATEWAY_001',
    httpStatus: 400,
    devMessage: 'Credenciales inválidas para entorno de producción',
  },
  SUBSCRIPTION_GATEWAY_002: {
    code: 'SUBSCRIPTION_GATEWAY_002',
    httpStatus: 400,
    devMessage: 'Test de conexión requerido antes de activar producción',
  },
  SUBSCRIPTION_GATEWAY_003: {
    code: 'SUBSCRIPTION_GATEWAY_003',
    httpStatus: 404,
    devMessage: 'Credenciales no configuradas',
  },

  // Cuotas de IA T7 — recarga paga de tokens
  AI_TOPUP_001: {
    code: 'AI_TOPUP_001',
    httpStatus: 409,
    devMessage:
      'No saved card on the subscription can be charged for an AI top-up',
  },
  AI_TOPUP_002: {
    code: 'AI_TOPUP_002',
    httpStatus: 404,
    devMessage: 'AI top-up not found for this store',
  },
  AI_TOPUP_003: {
    code: 'AI_TOPUP_003',
    httpStatus: 409,
    devMessage:
      'The subscription state does not allow AI, so a top-up cannot be bought',
  },
  AI_TOPUP_004: {
    code: 'AI_TOPUP_004',
    httpStatus: 409,
    devMessage: 'Only a paid AI top-up can be reversed',
  },
  AI_TOPUP_005: {
    code: 'AI_TOPUP_005',
    httpStatus: 409,
    devMessage: 'The chosen AI top-up size is not on sale',
  },
  AI_TOPUP_006: {
    code: 'AI_TOPUP_006',
    httpStatus: 409,
    devMessage: 'The AI top-up size changed after the client loaded it',
  },
  AI_TOPUP_007: {
    code: 'AI_TOPUP_007',
    httpStatus: 409,
    devMessage: 'The idempotency key belongs to a different AI top-up purchase',
  },
  AI_TOPUP_008: {
    code: 'AI_TOPUP_008',
    httpStatus: 503,
    devMessage: 'The gateway could not be asked about the AI top-up payment',
  },
  AI_TOPUP_009: {
    code: 'AI_TOPUP_009',
    httpStatus: 404,
    devMessage: 'AI top-up size not found',
  },
  AI_TOPUP_010: {
    code: 'AI_TOPUP_010',
    httpStatus: 409,
    devMessage: 'The AI top-up size was changed by someone else',
  },
  AI_TOPUP_011: {
    code: 'AI_TOPUP_011',
    httpStatus: 409,
    devMessage: 'AI top-up invoicing is off or cannot be turned on as asked',
  },
  AI_TOPUP_012: {
    code: 'AI_TOPUP_012',
    httpStatus: 409,
    devMessage: 'The invoice of the AI top-up is no longer waiting for that decision',
  },

  // Rewards given by Vendix (QUI-1531)
  REWARD_001: {
    code: 'REWARD_001',
    httpStatus: 409,
    devMessage: 'La tienda no tiene una suscripción activa',
  },
  REWARD_002: {
    code: 'REWARD_002',
    httpStatus: 409,
    devMessage: 'No se puede dar esa recompensa a esta tienda',
  },

  // Partner / reseller
  PARTNER_001: {
    code: 'PARTNER_001',
    httpStatus: 403,
    devMessage: 'Organization is not a partner reseller',
  },
  PARTNER_002: {
    code: 'PARTNER_002',
    httpStatus: 422,
    devMessage: 'Margin exceeds base plan maximum',
  },
  PARTNER_003: {
    code: 'PARTNER_003',
    httpStatus: 422,
    devMessage: 'Partner cannot enable features beyond base plan',
  },
  PARTNER_004: {
    code: 'PARTNER_004',
    httpStatus: 409,
    devMessage: 'Commission payout already processed',
  },

  // Promociones de la tienda (descuentos de carrito / POS / ecommerce).
  // 422 cuando la petición es válida pero la promoción no aplica; 409 cuando
  // el cupo de usos ya se consumió.
  PROMOTION_INVALID_001: {
    code: 'PROMOTION_INVALID_001',
    httpStatus: 422,
    devMessage: 'Promotion not found, inactive or outside its date range',
  },
  PROMOTION_NOT_TODAY_001: {
    code: 'PROMOTION_NOT_TODAY_001',
    httpStatus: 422,
    devMessage: 'Promotion does not apply on the current weekday (store timezone)',
  },
  PROMOTION_USAGE_LIMIT_001: {
    code: 'PROMOTION_USAGE_LIMIT_001',
    httpStatus: 409,
    devMessage: 'Promotion reached its usage limit',
  },
  PROMOTION_CUSTOMER_LIMIT_001: {
    code: 'PROMOTION_CUSTOMER_LIMIT_001',
    httpStatus: 409,
    devMessage: 'Customer reached the per-customer limit for this promotion',
  },
  PROMOTION_MIN_PURCHASE_001: {
    code: 'PROMOTION_MIN_PURCHASE_001',
    httpStatus: 422,
    devMessage: 'Cart subtotal is below the promotion minimum purchase',
  },
  PROMOTION_NOT_APPLICABLE_001: {
    code: 'PROMOTION_NOT_APPLICABLE_001',
    httpStatus: 422,
    devMessage: 'Promotion does not apply to any cart item',
  },
  PROMOTION_CODE_DUP_001: {
    code: 'PROMOTION_CODE_DUP_001',
    httpStatus: 409,
    devMessage: 'Code already used by another promotion or coupon of the store',
  },
  PROMOTION_STATE_001: {
    code: 'PROMOTION_STATE_001',
    httpStatus: 409,
    devMessage: 'Promotion state does not allow this transition',
  },

  // Promotional plans
  PROMO_001: {
    code: 'PROMO_001',
    httpStatus: 409,
    devMessage: 'Promotional plan no longer eligible',
  },
  PROMO_NOT_ELIGIBLE: {
    code: 'PROMO_NOT_ELIGIBLE',
    httpStatus: 400,
    devMessage: 'Store does not meet promotional plan eligibility rules',
  },

  // Plans
  PLAN_001: {
    code: 'PLAN_001',
    httpStatus: 409,
    devMessage: 'Plan is archived and cannot be subscribed to',
  },
  PLAN_002: {
    code: 'PLAN_002',
    httpStatus: 403,
    devMessage: 'Plan is not marked resellable',
  },

  // Trial
  TRIAL_001: {
    code: 'TRIAL_001',
    httpStatus: 402,
    devMessage: 'Trial ended; choose a plan to continue',
  },
  SUBSCRIPTION_TRIAL_001: {
    code: 'SUBSCRIPTION_TRIAL_001',
    httpStatus: 409,
    devMessage: 'Trial ya consumido',
  },

  // Dunning
  DUNNING_001: {
    code: 'DUNNING_001',
    httpStatus: 400,
    devMessage: 'No payable invoice available for retry',
  },

  // Fiscal scope
  FISCAL_SCOPE_INVALID_VALUE: {
    code: 'FISCAL_SCOPE_INVALID_VALUE',
    httpStatus: 400,
    devMessage: 'Invalid fiscal scope value',
  },
  FISCAL_SCOPE_INVALID_COMBINATION: {
    code: 'FISCAL_SCOPE_INVALID_COMBINATION',
    httpStatus: 409,
    devMessage: 'Invalid operating/fiscal scope combination',
  },
  FISCAL_SCOPE_CHANGE_BLOCKED: {
    code: 'FISCAL_SCOPE_CHANGE_BLOCKED',
    httpStatus: 409,
    devMessage: 'Fiscal scope change blocked by pre-conditions',
  },
  FISCAL_SCOPE_SCHEDULE_UNAVAILABLE: {
    code: 'FISCAL_SCOPE_SCHEDULE_UNAVAILABLE',
    httpStatus: 409,
    devMessage: 'The fiscal scope change cannot be scheduled',
  },
  FISCAL_SCOPE_SCHEDULE_NOT_FOUND: {
    code: 'FISCAL_SCOPE_SCHEDULE_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'There is no pending scheduled fiscal scope change',
  },
  FISCAL_SCOPE_FORCE_REASON_REQUIRED: {
    code: 'FISCAL_SCOPE_FORCE_REASON_REQUIRED',
    httpStatus: 400,
    devMessage: 'Force fiscal scope change requires a reason',
  },
  FISCAL_SCOPE_ACCOUNTING_ENTITY_NOT_FOUND: {
    code: 'FISCAL_SCOPE_ACCOUNTING_ENTITY_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Accounting entity does not belong to this organization',
  },

  // Fiscal status
  FISCAL_STATUS_LOCKED: {
    code: 'FISCAL_STATUS_LOCKED',
    httpStatus: 409,
    devMessage: 'Fiscal status is locked by existing fiscal records',
  },
  FISCAL_STATUS_INVALID_TRANSITION: {
    code: 'FISCAL_STATUS_INVALID_TRANSITION',
    httpStatus: 409,
    devMessage: 'Invalid fiscal status transition',
  },
  FISCAL_STATUS_WIZARD_STEP_INVALID: {
    code: 'FISCAL_STATUS_WIZARD_STEP_INVALID',
    httpStatus: 400,
    devMessage: 'Invalid fiscal status wizard step',
  },
  FISCAL_STATUS_DEACTIVATION_BLOCKED: {
    code: 'FISCAL_STATUS_DEACTIVATION_BLOCKED',
    httpStatus: 409,
    devMessage: 'Fiscal status deactivation is blocked',
  },
  FISCAL_STATUS_CONCURRENT_UPDATE: {
    code: 'FISCAL_STATUS_CONCURRENT_UPDATE',
    httpStatus: 409,
    devMessage: 'Fiscal status was updated concurrently',
  },
  FISCAL_STATUS_PERMISSION_DENIED: {
    code: 'FISCAL_STATUS_PERMISSION_DENIED',
    httpStatus: 403,
    devMessage: 'Fiscal status permission denied',
  },
  FISCAL_STATUS_INCOMPLETE: {
    code: 'FISCAL_STATUS_INCOMPLETE',
    httpStatus: 409,
    devMessage: 'Fiscal area cannot be activated with incomplete required steps',
  },
  /**
   * F5-R4 (A1 · DT-83): the same NIT is being configured for a second store of
   * the organization in per-store fiscal mode. Applies only when a NIT is
   * configured or changed (P-F5.1 = A); stores that already share it keep
   * working.
   */
  FISCAL_NIT_DUPLICATE: {
    code: 'FISCAL_NIT_DUPLICATE',
    httpStatus: 409,
    devMessage: 'This NIT is already configured for another store of the organization',
    suggested_action: {
      label: 'Mis tiendas usan el mismo NIT',
      // En la tienda, `/admin/fiscal/wizard` es el asistente que acaba de fallar.
      route: '/admin/settings/fiscal-scope',
      environment: 'ORG_ADMIN',
    },
  },

  // Multi-tarifa (Price Tiers)
  PRICE_TIER_FIND_001: {
    code: 'PRICE_TIER_FIND_001',
    httpStatus: 404,
    devMessage: 'Tarifa de precios no encontrada',
  },
  // Hospitality Suite (H0.2) — room types
  LODGING_UNIT_TYPE_FIND_001: {
    code: 'LODGING_UNIT_TYPE_FIND_001',
    httpStatus: 404,
    devMessage: 'Tipo de habitación no encontrado',
  },
  LODGING_UNIT_TYPE_DUP_001: {
    code: 'LODGING_UNIT_TYPE_DUP_001',
    httpStatus: 409,
    devMessage: 'Ya existe un tipo de habitación con ese nombre',
  },
  LODGING_UNIT_TYPE_PRODUCT_001: {
    code: 'LODGING_UNIT_TYPE_PRODUCT_001',
    httpStatus: 409,
    devMessage:
      'Este servicio pertenece a un tipo de habitación; edítalo desde Hotelería',
  },
  // apps-f4: IndustryModuleGuard. Only thrown in `enforce` mode (Redis flag
  // `access_gate:enforce:*`); in `audit` mode the request passes and is logged.
  MODULE_INDUSTRY_001: {
    code: 'MODULE_INDUSTRY_001',
    httpStatus: 403,
    devMessage: 'Este módulo no está disponible para la industria de tu tienda.',
  },
  // The plan in force has a switch off: emission (QUI-680b, reason
  // 'emission') or a QUI-1092 feature (reason 'ai_workflow_nodes' |
  // 'vex_editor' | 'auto_accounting'). No plan blocks a module any more. `details` = { module,
  // current_plan, required_plans, upgrade_url, reason }; the panel paints the
  // upgrade paywall from it.
  PLAN_MODULE_NOT_INCLUDED: {
    code: 'PLAN_MODULE_NOT_INCLUDED',
    httpStatus: 403,
    devMessage: 'Tu plan actual no incluye este módulo.',
  },
  // S16 (Vendix Factura API): una tienda de una organización API_PARTNER emite
  // solo con su suscripción al plan de API `active` y vigente. Sin gracia.
  API_PLAN_SUBSCRIPTION_REQUIRED: {
    code: 'API_PLAN_SUBSCRIPTION_REQUIRED',
    httpStatus: 403,
    devMessage:
      'La emisión de este comercio requiere su suscripción al plan Vendix Factura API pagada',
  },
  API_PLAN_SUBSCRIPTION_EXPIRED: {
    code: 'API_PLAN_SUBSCRIPTION_EXPIRED',
    httpStatus: 403,
    devMessage:
      'La suscripción de este comercio al plan Vendix Factura API venció. Renuévala para seguir emitiendo.',
  },
  // Staff arrival of a booking (check-in / mark-arriving) needs the `service`
  // or `hospitality` industry; enforced in ReservationsService.
  BOOKING_ARRIVAL_INDUSTRY_001: {
    code: 'BOOKING_ARRIVAL_INDUSTRY_001',
    httpStatus: 403,
    devMessage:
      'La industria de la tienda no permite registrar la llegada de una reserva (requiere Servicios u Hotelería)',
  },
  // A store without the `hospitality` industry gets 403 even through curl:
  // the menu is UX only, LodgingIndustryGuard is the real boundary.
  LODGING_INDUSTRY_001: {
    code: 'LODGING_INDUSTRY_001',
    httpStatus: 403,
    devMessage: 'La industria de la tienda no incluye Hotelería',
  },
  LODGING_UNIT_TYPE_CAPACITY_001: {
    code: 'LODGING_UNIT_TYPE_CAPACITY_001',
    httpStatus: 400,
    devMessage: 'La capacidad máxima debe ser mayor que cero',
  },
  LODGING_UNIT_TYPE_CAPACITY_002: {
    code: 'LODGING_UNIT_TYPE_CAPACITY_002',
    httpStatus: 400,
    devMessage: 'La ocupación base no puede superar la ocupación máxima',
  },
  // Hospitality Suite (H1.6) — controlled overbooking
  LODGING_UNIT_TYPE_OVERBOOKING_001: {
    code: 'LODGING_UNIT_TYPE_OVERBOOKING_001',
    httpStatus: 403,
    devMessage: 'Solo un usuario con permiso de tarifas puede cambiar la sobreventa',
  },
  // Hospitality Suite (H0.4) — room type photos
  LODGING_UNIT_TYPE_IMAGE_001: {
    code: 'LODGING_UNIT_TYPE_IMAGE_001',
    httpStatus: 400,
    devMessage: 'Una de las fotos no es válida para esta tienda',
  },
  // Hospitality Suite (H0.3) — rooms
  LODGING_UNIT_FIND_001: {
    code: 'LODGING_UNIT_FIND_001',
    httpStatus: 404,
    devMessage: 'Habitación no encontrada',
  },
  LODGING_UNIT_DUP_001: {
    code: 'LODGING_UNIT_DUP_001',
    httpStatus: 409,
    devMessage: 'Ya existe una habitación con ese número',
  },
  LODGING_UNIT_RANGE_001: {
    code: 'LODGING_UNIT_RANGE_001',
    httpStatus: 400,
    devMessage: 'El rango de habitaciones no es válido (máximo 100)',
  },
  LODGING_UNIT_IN_USE_001: {
    code: 'LODGING_UNIT_IN_USE_001',
    httpStatus: 409,
    devMessage: 'La habitación tiene reservas asignadas; muévelas antes',
  },
  // Hospitality Suite (H5.1) — housekeeping status
  LODGING_HOUSEKEEPING_TRANSITION_001: {
    code: 'LODGING_HOUSEKEEPING_TRANSITION_001',
    httpStatus: 409,
    devMessage: 'La habitación no puede pasar a ese estado de limpieza',
  },
  LODGING_HOUSEKEEPING_STALE_001: {
    code: 'LODGING_HOUSEKEEPING_STALE_001',
    httpStatus: 409,
    devMessage: 'El estado de la habitación cambió. Actualiza el tablero.',
  },
  // Hospitality Suite (H5.2) — housekeeping tasks
  LODGING_HOUSEKEEPING_TASK_FIND_001: {
    code: 'LODGING_HOUSEKEEPING_TASK_FIND_001',
    httpStatus: 404,
    devMessage: 'Tarea de limpieza no encontrada',
  },
  LODGING_HOUSEKEEPING_TASK_ASSIGNEE_001: {
    code: 'LODGING_HOUSEKEEPING_TASK_ASSIGNEE_001',
    httpStatus: 400,
    devMessage: 'La persona no es camarera de esta tienda',
  },
  LODGING_HOUSEKEEPING_TASK_STATE_001: {
    code: 'LODGING_HOUSEKEEPING_TASK_STATE_001',
    httpStatus: 409,
    devMessage: 'La tarea ya no está pendiente o no está asignada a ti',
  },
  LODGING_HOUSEKEEPING_TASK_DUP_001: {
    code: 'LODGING_HOUSEKEEPING_TASK_DUP_001',
    httpStatus: 409,
    devMessage: 'Ya existe una tarea de ese tipo para la habitación en esa fecha',
  },
  LODGING_HOUSEKEEPING_TASK_DATE_001: {
    code: 'LODGING_HOUSEKEEPING_TASK_DATE_001',
    httpStatus: 400,
    devMessage: 'La fecha de la tarea no puede ser anterior a hoy',
  },
  // Hospitality Suite (H5.3) — inventory blocks (maintenance, owner use)
  LODGING_BLOCK_FIND_001: {
    code: 'LODGING_BLOCK_FIND_001',
    httpStatus: 404,
    devMessage: 'Bloqueo no encontrado',
  },
  LODGING_BLOCK_RESERVED_001: {
    code: 'LODGING_BLOCK_RESERVED_001',
    httpStatus: 409,
    devMessage: 'La habitación tiene una reserva asignada en esas fechas. Muévela antes de bloquearla.',
  },
  LODGING_BLOCK_OVERLAP_001: {
    code: 'LODGING_BLOCK_OVERLAP_001',
    httpStatus: 409,
    devMessage: 'La habitación ya está bloqueada en esas fechas',
  },
  LODGING_BLOCK_OVERSOLD_001: {
    code: 'LODGING_BLOCK_OVERSOLD_001',
    httpStatus: 409,
    devMessage: 'Bloquearla deja sin habitación a reservas sin asignar de ese tipo',
  },
  LODGING_BLOCK_RELEASED_001: {
    code: 'LODGING_BLOCK_RELEASED_001',
    httpStatus: 409,
    devMessage: 'El bloqueo ya fue liberado',
  },
  LODGING_BLOCK_ICAL_001: {
    code: 'LODGING_BLOCK_ICAL_001',
    httpStatus: 409,
    devMessage: 'Los bloqueos del calendario externo se liberan desde su canal',
  },
  LODGING_BLOCK_DATES_001: {
    code: 'LODGING_BLOCK_DATES_001',
    httpStatus: 400,
    devMessage: 'La fecha de regreso a la venta debe ser posterior al inicio',
  },
  LODGING_BLOCK_DATES_002: {
    code: 'LODGING_BLOCK_DATES_002',
    httpStatus: 400,
    devMessage: 'El bloqueo no puede empezar antes de hoy',
  },
  // Hospitality Suite (H6.1) — iCal export
  LODGING_ICAL_FEED_001: {
    code: 'LODGING_ICAL_FEED_001',
    httpStatus: 404,
    devMessage: 'Calendario no encontrado o revocado',
  },
  // Hospitality Suite (H6.2) — iCal import
  LODGING_ICAL_IMPORT_FIND_001: {
    code: 'LODGING_ICAL_IMPORT_FIND_001',
    httpStatus: 404,
    devMessage: 'Calendario importado no encontrado',
  },
  LODGING_BOOKING_001: {
    code: 'LODGING_BOOKING_001',
    httpStatus: 400,
    devMessage: 'No se pudo crear la reserva web',
  },
  // Payment requests (payment page + transfer confirmation)
  PAYMENT_REQUEST_NOT_FOUND: { code: 'PAYMENT_REQUEST_NOT_FOUND', httpStatus: 404, devMessage: 'No encontramos este enlace de pago.' },
  PAYMENT_REQUEST_EXPIRED: { code: 'PAYMENT_REQUEST_EXPIRED', httpStatus: 410, devMessage: 'Este enlace de pago venció.' },
  PAYMENT_REQUEST_CANCELLED: { code: 'PAYMENT_REQUEST_CANCELLED', httpStatus: 409, devMessage: 'Este enlace de pago fue cancelado.' },
  PAYMENT_REQUEST_ALREADY_PAID: { code: 'PAYMENT_REQUEST_ALREADY_PAID', httpStatus: 409, devMessage: 'Este enlace de pago ya fue pagado.' },
  PAYMENT_REQUEST_INVALID_STATE: { code: 'PAYMENT_REQUEST_INVALID_STATE', httpStatus: 409, devMessage: 'La solicitud de pago no admite esta acción en su estado actual.' },
  PAYMENT_REQUEST_AWAITING_CONFIRMATION: { code: 'PAYMENT_REQUEST_AWAITING_CONFIRMATION', httpStatus: 409, devMessage: 'Ya enviaste un comprobante; la tienda lo está revisando.' },
  PAYMENT_REQUEST_RECEIPT_REQUIRED: { code: 'PAYMENT_REQUEST_RECEIPT_REQUIRED', httpStatus: 400, devMessage: 'Adjunta el comprobante de la transferencia.' },
  PAYMENT_REQUEST_RECEIPT_TYPE: { code: 'PAYMENT_REQUEST_RECEIPT_TYPE', httpStatus: 400, devMessage: 'El comprobante debe ser una imagen (JPG, PNG, WebP) o un PDF.' },
  PAYMENT_REQUEST_RECEIPT_SIZE: { code: 'PAYMENT_REQUEST_RECEIPT_SIZE', httpStatus: 400, devMessage: 'El comprobante supera los 5 MB.' },
  PAYMENT_REQUEST_METHOD_INVALID: { code: 'PAYMENT_REQUEST_METHOD_INVALID', httpStatus: 400, devMessage: 'Elige un medio de transferencia disponible de la tienda.' },
  PAYMENT_REQUEST_WOMPI_UNAVAILABLE: { code: 'PAYMENT_REQUEST_WOMPI_UNAVAILABLE', httpStatus: 400, devMessage: 'No pudimos iniciar el pago con Wompi. Intenta con otro medio.' },
  PAYMENT_REQUEST_REJECT_REASON: { code: 'PAYMENT_REQUEST_REJECT_REASON', httpStatus: 400, devMessage: 'Indica el motivo del rechazo.' },
  // QUI-1197 — módulo Pagos y asistente de validación de pagos.
  PAYVAL_INVALID_REF: { code: 'PAYVAL_INVALID_REF', httpStatus: 400, devMessage: 'Referencia de pago inválida. Usa order_payment:<id> o payment_request:<id>.' },
  PAYVAL_PAYMENT_NOT_FOUND: { code: 'PAYVAL_PAYMENT_NOT_FOUND', httpStatus: 404, devMessage: 'No encontramos este pago en la tienda.' },
  // QUI-1197 — comprobante que sube la tienda (detalle de la orden y Pagos).
  PAYVAL_RECEIPT_FILE_REQUIRED: { code: 'PAYVAL_RECEIPT_FILE_REQUIRED', httpStatus: 400, devMessage: 'Adjunta el comprobante: una imagen (JPG, PNG, WEBP, HEIC) o un PDF de hasta 10 MB.' },
  PAYVAL_RECEIPT_FILE_TYPE: { code: 'PAYVAL_RECEIPT_FILE_TYPE', httpStatus: 400, devMessage: 'El archivo no es una imagen (JPG, PNG, WEBP, HEIC) ni un PDF.' },
  PAYVAL_RECEIPT_TOO_LARGE: { code: 'PAYVAL_RECEIPT_TOO_LARGE', httpStatus: 400, devMessage: 'El comprobante supera los 10 MB. Comprime la imagen o el PDF e inténtalo de nuevo.' },
  PAYVAL_RECEIPT_PAYMENT_VOID: { code: 'PAYVAL_RECEIPT_PAYMENT_VOID', httpStatus: 409, devMessage: 'Este pago está anulado y no recibe comprobante.' },
  PAYVAL_RECEIPT_CONFLICT: { code: 'PAYVAL_RECEIPT_CONFLICT', httpStatus: 409, devMessage: 'El comprobante cambió mientras subías el tuyo. Recarga e inténtalo de nuevo.' },
  // QUI-1519 — avisos de pago del mesero o del comensal.
  REPORTED_PAYMENT_FORBIDDEN_001: { code: 'REPORTED_PAYMENT_FORBIDDEN_001', httpStatus: 403, devMessage: 'Tu rol no puede avisar pagos en esta tienda. Pídele a caja que lo registre.' },
  REPORTED_PAYMENT_NOT_ALLOWED_001: { code: 'REPORTED_PAYMENT_NOT_ALLOWED_001', httpStatus: 409, devMessage: 'Esta cuenta no recibe avisos de pago.' },
  REPORTED_PAYMENT_CLOSED_001: { code: 'REPORTED_PAYMENT_CLOSED_001', httpStatus: 409, devMessage: 'Caja ya registró o retiró este aviso. Actualiza la cuenta.' },
  REPORTED_PAYMENT_LIMIT_001: { code: 'REPORTED_PAYMENT_LIMIT_001', httpStatus: 409, devMessage: 'Esta cuenta ya tiene 5 avisos de pago por registrar. Espera a que caja registre uno.' },
  REPORTED_PAYMENT_RECEIPT_REQUIRED_001: { code: 'REPORTED_PAYMENT_RECEIPT_REQUIRED_001', httpStatus: 400, devMessage: 'Sube el comprobante para avisar el pago.' },
  // QUI-1351 — comprobante que sube el comensal desde su mesa.
  PAYVAL_RECEIPT_DINER_TOO_LARGE: { code: 'PAYVAL_RECEIPT_DINER_TOO_LARGE', httpStatus: 400, devMessage: 'El comprobante supera los 5 MB. Toma otra foto o elige un archivo más liviano.' },
  PAYVAL_RECEIPT_DINER_NOT_PENDING: { code: 'PAYVAL_RECEIPT_DINER_NOT_PENDING', httpStatus: 409, devMessage: 'Este pago ya no está pendiente: no necesitas subir el comprobante.' },
  PAYVAL_RECEIPT_DINER_LIMIT: { code: 'PAYVAL_RECEIPT_DINER_LIMIT', httpStatus: 429, devMessage: 'Llegaste al máximo de intentos para subir el comprobante. Muéstraselo al personal o intenta más tarde.' },
  PAYVAL_RECEIPT_REQUEST_SOURCE: { code: 'PAYVAL_RECEIPT_REQUEST_SOURCE', httpStatus: 400, devMessage: 'Este cobro recibe el comprobante desde su enlace de pago.' },
  PAYVAL_PAYMENT_NOT_PENDING: { code: 'PAYVAL_PAYMENT_NOT_PENDING', httpStatus: 409, devMessage: 'Este pago ya no está pendiente de validación.' },
  PAYVAL_ORDER_NOT_PENDING_PAYMENT: { code: 'PAYVAL_ORDER_NOT_PENDING_PAYMENT', httpStatus: 409, devMessage: 'La orden de este pago no está pendiente de pago.' },
  PAYVAL_REJECT_REASON_REQUIRED: { code: 'PAYVAL_REJECT_REASON_REQUIRED', httpStatus: 400, devMessage: 'Indica el motivo del rechazo.' },
  PAYVAL_NOTICE_NOT_FOUND: { code: 'PAYVAL_NOTICE_NOT_FOUND', httpStatus: 404, devMessage: 'No encontramos este aviso del banco.' },
  PAYVAL_NOTICE_ALREADY_USED: { code: 'PAYVAL_NOTICE_ALREADY_USED', httpStatus: 409, devMessage: 'Este aviso del banco ya se usó para validar otro pago.' },
  PAYVAL_PAYMENT_ALREADY_HAS_NOTICE: { code: 'PAYVAL_PAYMENT_ALREADY_HAS_NOTICE', httpStatus: 409, devMessage: 'Este pago ya tiene un aviso del banco asignado.' },
  PAYVAL_NOTICE_NOT_USABLE: { code: 'PAYVAL_NOTICE_NOT_USABLE', httpStatus: 409, devMessage: 'Este aviso no se puede usar para validar (descartado o sin datos).' },
  PAYVAL_NOTICE_UNTRUSTED_ACK_REQUIRED: { code: 'PAYVAL_NOTICE_UNTRUSTED_ACK_REQUIRED', httpStatus: 409, devMessage: 'El aviso no es confiable o no se pudo leer con seguridad: confirma que verificaste el pago en tu banco para usarlo.' },
  // QUI-1449 — validación automática (en pruebas).
  PAYVAL_AUTO_ACK_REQUIRED: { code: 'PAYVAL_AUTO_ACK_REQUIRED', httpStatus: 409, devMessage: 'Confirma que aceptas el riesgo de la validación automática. Si no ves la pregunta, recarga la página.' },
  PAYVAL_AUTO_REQUIRES_ASSISTANT: { code: 'PAYVAL_AUTO_REQUIRES_ASSISTANT', httpStatus: 409, devMessage: 'Activa el asistente de validación antes de elegir la validación automática.' },
  // QUI-1522 — la automática valida con la comparación de datos y la IA juntas.
  PAYVAL_AUTO_REQUIRES_AI: { code: 'PAYVAL_AUTO_REQUIRES_AI', httpStatus: 409, devMessage: 'La validación automática requiere IA. Para apagar la IA, vuelve primero a «Solo indicador».' },
  // QUI-1464 — aviso de responsabilidad del asistente.
  PAYVAL_DISCLAIMER_REQUIRED: { code: 'PAYVAL_DISCLAIMER_REQUIRED', httpStatus: 409, devMessage: 'Lee y acepta el aviso de responsabilidad para usar la validación automática. Si no lo ves, recarga la página.' },
  PAYVAL_AI_UNAVAILABLE: { code: 'PAYVAL_AI_UNAVAILABLE', httpStatus: 409, devMessage: 'Mejorar precisión con IA estará disponible en una próxima versión.' },
  PAYVAL_SETTINGS_INVALID: { code: 'PAYVAL_SETTINGS_INVALID', httpStatus: 400, devMessage: 'La configuración del asistente tiene un valor fuera de rango.' },
  PAYVAL_BANK_ACCOUNT_INVALID: { code: 'PAYVAL_BANK_ACCOUNT_INVALID', httpStatus: 400, devMessage: 'Elige cuentas bancarias activas de la tienda.' },
  PAYVAL_PARTIAL_PAYMENT: { code: 'PAYVAL_PARTIAL_PAYMENT', httpStatus: 409, devMessage: 'Esta transferencia no cubre el saldo de la orden o la orden tiene otro pago por confirmar. Usa «Registrar pago» en la orden.' },
  PAYVAL_EXCEEDS_CREDIT_BALANCE: { code: 'PAYVAL_EXCEEDS_CREDIT_BALANCE', httpStatus: 409, devMessage: 'Este pago supera el saldo de la venta a crédito. Registra el saldo en Cuentas por cobrar.' },
  PAYVAL_NOTICE_MISMATCH: { code: 'PAYVAL_NOTICE_MISMATCH', httpStatus: 409, devMessage: 'El aviso no corresponde a este pago: el valor o la cuenta de destino no coinciden.' },
  PAYVAL_MAILBOX_UNAVAILABLE: { code: 'PAYVAL_MAILBOX_UNAVAILABLE', httpStatus: 409, devMessage: 'La recepción de correos no está habilitada en este entorno.' },
  PAYVAL_NOTICE_OUT_OF_WINDOW_ACK_REQUIRED: { code: 'PAYVAL_NOTICE_OUT_OF_WINDOW_ACK_REQUIRED', httpStatus: 409, devMessage: 'El aviso está fuera de la ventana del pago o llegó a una cuenta no configurada: confirma que verificaste el pago en tu banco para usarlo.' },
  PAYVAL_NOTICE_RAW_UNAVAILABLE: { code: 'PAYVAL_NOTICE_RAW_UNAVAILABLE', httpStatus: 410, devMessage: 'El correo original de este aviso ya no está disponible (venció o el aviso fue descartado).' },
  PAYVAL_NOTICE_RAW_STORAGE_ERROR: { code: 'PAYVAL_NOTICE_RAW_STORAGE_ERROR', httpStatus: 503, devMessage: 'No pudimos leer el correo original en este momento. Intenta de nuevo.' },
  PAYVAL_REVERT_UNSUPPORTED: { code: 'PAYVAL_REVERT_UNSUPPORTED', httpStatus: 409, devMessage: 'Los anticipos no se pueden revertir desde Pagos. Usa Solicitudes de pago.' },
  PAYVAL_REVERT_NOT_VALIDATED: { code: 'PAYVAL_REVERT_NOT_VALIDATED', httpStatus: 409, devMessage: 'Este pago no está validado desde Pagos, no hay validación que revertir.' },
  PAYVAL_REVERT_MULTI_LEG: { code: 'PAYVAL_REVERT_MULTI_LEG', httpStatus: 409, devMessage: 'La orden tiene otros pagos. Anula este pago desde la orden.' },
  // QUI-1197 F4 — IA opcional (odd/tasks/qui-1197-pagos-ia.md).
  PAYVAL_AI_DISABLED: { code: 'PAYVAL_AI_DISABLED', httpStatus: 409, devMessage: 'Mejorar precisión con IA está apagado en el asistente de validación.' },
  PAYVAL_AI_NO_RECEIPT: { code: 'PAYVAL_AI_NO_RECEIPT', httpStatus: 409, devMessage: 'Este pago no tiene comprobante para analizar.' },
  PAYVAL_AI_CONFIRM_REQUIRED: { code: 'PAYVAL_AI_CONFIRM_REQUIRED', httpStatus: 400, devMessage: 'Confirma que quieres volver a analizar: se descontará otra vez de tu saldo de IA.' },
  // QUI-1467 — correos que avisan.
  PAYVAL_SOURCE_NOT_FOUND: { code: 'PAYVAL_SOURCE_NOT_FOUND', httpStatus: 404, devMessage: 'Ese correo ya no está en tu lista.' },
  PAYVAL_SOURCE_EMAIL_TAKEN: { code: 'PAYVAL_SOURCE_EMAIL_TAKEN', httpStatus: 409, devMessage: 'Ese correo ya está en tu lista. Agrega sus cuentas ahí.' },
  PAYVAL_SOURCE_STORES_FORBIDDEN: { code: 'PAYVAL_SOURCE_STORES_FORBIDDEN', httpStatus: 403, devMessage: 'Solo el dueño o un administrador de esas tiendas puede cambiar un correo que sirve a varias.' },
  PAYVAL_SOURCE_STORES_INVALID: { code: 'PAYVAL_SOURCE_STORES_INVALID', httpStatus: 400, devMessage: 'Elige al menos una tienda activa de tu organización.' },
  PAYVAL_SOURCE_STORE_CURRENT: { code: 'PAYVAL_SOURCE_STORE_CURRENT', httpStatus: 400, devMessage: 'Para que este correo deje de atender la tienda en la que estás, cámbialo desde otra de sus tiendas.' },
  PAYVAL_SOURCE_NAME_REQUIRED: { code: 'PAYVAL_SOURCE_NAME_REQUIRED', httpStatus: 400, devMessage: 'Escribe un nombre fácil para el correo.' },
  PAYVAL_HOLD_NOT_FOUND: { code: 'PAYVAL_HOLD_NOT_FOUND', httpStatus: 404, devMessage: 'Ese aviso ya no está pendiente de ubicar.' },
  PAYVAL_HOLD_ASSISTANT_OFF: { code: 'PAYVAL_HOLD_ASSISTANT_OFF', httpStatus: 409, devMessage: 'Enciende el asistente y el correo de avisos en esa tienda antes de enviarle el aviso.' },
  // QUI-1462 — «¿entró este pago?» desde Vex y WhatsApp.
  PAYVAL_CHECK_NOT_FOUND: { code: 'PAYVAL_CHECK_NOT_FOUND', httpStatus: 404, devMessage: 'No encontramos esta consulta de pago.' },
  PAYVAL_CHECK_FORBIDDEN: { code: 'PAYVAL_CHECK_FORBIDDEN', httpStatus: 403, devMessage: 'Tu rol no permite consultar si un pago entró. Pídeselo al dueño.' },
  PAYVAL_CHECK_APPLY_FORBIDDEN: { code: 'PAYVAL_CHECK_APPLY_FORBIDDEN', httpStatus: 403, devMessage: 'Tu rol no permite validar pagos. Pídeselo al dueño.' },
  PAYVAL_CHECK_INPUT: { code: 'PAYVAL_CHECK_INPUT', httpStatus: 400, devMessage: 'Envía la foto del comprobante o el valor del pago, no ambos.' },
  PAYVAL_CHECK_NOT_CONFIRMED: { code: 'PAYVAL_CHECK_NOT_CONFIRMED', httpStatus: 409, devMessage: 'Este pago ya no está confirmado. Vuelve a consultarlo antes de aplicarlo.' },
  PAYVAL_CHECK_SALE_MISMATCH: { code: 'PAYVAL_CHECK_SALE_MISMATCH', httpStatus: 409, devMessage: 'El valor de esta venta no es igual al que llegó al banco.' },
  PAYVAL_CHECK_IN_PROGRESS: { code: 'PAYVAL_CHECK_IN_PROGRESS', httpStatus: 409, devMessage: 'Este pago se está aplicando a esa venta. Intenta de nuevo en un momento.' },
  PAYVAL_CHECK_RECEIPT_USED: { code: 'PAYVAL_CHECK_RECEIPT_USED', httpStatus: 409, devMessage: 'Este comprobante ya se usó en otra venta. No lo uses para esta.' },
  PAYVAL_CHECK_NEEDS_REVIEW: { code: 'PAYVAL_CHECK_NEEDS_REVIEW', httpStatus: 409, devMessage: 'Este pago necesita revisión. Ábrelo en Pagos para validarlo.' },
  // QUI-1465: anuncio de pagos en voz alta.
  PAYVOICE_EVENT_NOT_FOUND: { code: 'PAYVOICE_EVENT_NOT_FOUND', httpStatus: 404, devMessage: 'Ese anuncio de pago no existe o ya venció.' },
  // QUI-1463 — panel «Plata protegida».
  PAYVAL_INSIGHTS_STORE_DENIED: { code: 'PAYVAL_INSIGHTS_STORE_DENIED', httpStatus: 403, devMessage: 'No tienes permiso para ver los pagos de esa sede.' },
  // Station bookings with a deposit (S3 / S15 / S17)
  STATION_BOOKING_001: { code: 'STATION_BOOKING_001', httpStatus: 400, devMessage: 'Esta estación exige un anticipo para reservar.' },
  STATION_BOOKING_002: { code: 'STATION_BOOKING_002', httpStatus: 400, devMessage: 'Esta estación no recibe anticipo.' },
  STATION_BOOKING_003: { code: 'STATION_BOOKING_003', httpStatus: 400, devMessage: 'El anticipo es menor al mínimo de la estación.' },
  STATION_BOOKING_004: { code: 'STATION_BOOKING_004', httpStatus: 409, devMessage: 'La cancelación está fuera del plazo de devolución: decide qué hacer con el anticipo.' },
  STATION_BOOKING_005: { code: 'STATION_BOOKING_005', httpStatus: 409, devMessage: 'La reserva no tiene un anticipo por decidir.' },
  STATION_BOOKING_006: { code: 'STATION_BOOKING_006', httpStatus: 409, devMessage: 'La reserva no admite esa decisión en su estado actual.' },
  STATION_BOOKING_007: { code: 'STATION_BOOKING_007', httpStatus: 409, devMessage: 'La reserva no tiene un enlace de pago pendiente.' },
  STATION_BOOKING_008: { code: 'STATION_BOOKING_008', httpStatus: 400, devMessage: 'Para reservar con anticipo identifica al cliente.' },
  STATION_BOOKING_009: { code: 'STATION_BOOKING_009', httpStatus: 400, devMessage: 'Faltan datos para la decisión del anticipo.' },
  // QUI-1060 modo Plan: eventos, cupos y precio por tamaño de grupo
  SERVICE_PLAN_001: { code: 'SERVICE_PLAN_001', httpStatus: 400, devMessage: 'Este servicio no es un plan por paquete: activa el precio tipo paquete para cargar tramos y eventos.' },
  SERVICE_PLAN_002: { code: 'SERVICE_PLAN_002', httpStatus: 400, devMessage: 'Los tramos de precio del plan se solapan.' },
  SERVICE_PLAN_003: { code: 'SERVICE_PLAN_003', httpStatus: 400, devMessage: 'El mínimo de personas no puede ser mayor que el máximo.' },
  SERVICE_PLAN_004: { code: 'SERVICE_PLAN_004', httpStatus: 400, devMessage: 'La fecha del evento no puede estar en el pasado.' },
  SERVICE_PLAN_005: { code: 'SERVICE_PLAN_005', httpStatus: 400, devMessage: 'El cupo no puede ser menor que los cupos ya vendidos.' },
  SERVICE_PLAN_006: { code: 'SERVICE_PLAN_006', httpStatus: 404, devMessage: 'El evento no existe para este plan.' },
  SERVICE_PLAN_007: { code: 'SERVICE_PLAN_007', httpStatus: 409, devMessage: 'El evento no está abierto para reservas.' },
  SERVICE_PLAN_008: { code: 'SERVICE_PLAN_008', httpStatus: 409, devMessage: 'No quedan cupos suficientes en este evento.' },
  SERVICE_PLAN_009: { code: 'SERVICE_PLAN_009', httpStatus: 400, devMessage: 'No hay una tarifa del plan para ese número de personas.' },
  SERVICE_PLAN_010: { code: 'SERVICE_PLAN_010', httpStatus: 400, devMessage: 'El número de personas está fuera del rango que admite el plan.' },
  SERVICE_PLAN_011: { code: 'SERVICE_PLAN_011', httpStatus: 400, devMessage: 'Este plan se vende solo en eventos programados: elige un evento.' },
  SERVICE_PLAN_012: { code: 'SERVICE_PLAN_012', httpStatus: 400, devMessage: 'Este plan se vende solo a fecha libre: no admite eventos programados.' },
  SERVICE_PLAN_013: { code: 'SERVICE_PLAN_013', httpStatus: 409, devMessage: 'El evento tiene cupos vendidos: cancela o mueve esas reservas antes de cambiarlo.' },
  SERVICE_PLAN_014: { code: 'SERVICE_PLAN_014', httpStatus: 400, devMessage: 'La fecha de la reserva no coincide con la fecha del evento elegido.' },
  SERVICE_PLAN_015: { code: 'SERVICE_PLAN_015', httpStatus: 400, devMessage: 'La fecha de regreso del plan se calcula con su duración y no coincide con la enviada.' },
  SERVICE_PLAN_016: { code: 'SERVICE_PLAN_016', httpStatus: 400, devMessage: 'Las reservas de un plan no se reagendan: cancélala y reserva otro evento o fecha.' },
  SERVICE_PLAN_017: { code: 'SERVICE_PLAN_017', httpStatus: 400, devMessage: 'Las noches del plan no pueden superar sus días.' },
  SERVICE_PLAN_018: { code: 'SERVICE_PLAN_018', httpStatus: 400, devMessage: 'Este plan se reserva desde el panel de reservas.' },
  SERVICE_PLAN_019: { code: 'SERVICE_PLAN_019', httpStatus: 400, devMessage: 'El día de la actividad está fuera de la duración del plan.' },
  SERVICE_PLAN_020: { code: 'SERVICE_PLAN_020', httpStatus: 400, devMessage: 'La actividad tiene un responsable interno o un tercero, no los dos.' },
  SERVICE_PLAN_021: { code: 'SERVICE_PLAN_021', httpStatus: 400, devMessage: 'El responsable elegido no pertenece a esta tienda.' },
  SERVICE_PLAN_022: { code: 'SERVICE_PLAN_022', httpStatus: 404, devMessage: 'La actividad no existe en este plan.' },
  SERVICE_PLAN_023: { code: 'SERVICE_PLAN_023', httpStatus: 409, devMessage: 'Hay actividades del itinerario en días que quedarían fuera de la nueva duración: muévelas o elimínalas antes de acortar el plan.' },
  SERVICE_PLAN_024: { code: 'SERVICE_PLAN_024', httpStatus: 400, devMessage: 'El nuevo orden no coincide con las actividades de ese día.' },
  SERVICE_PLAN_025: { code: 'SERVICE_PLAN_025', httpStatus: 400, devMessage: 'El título de la actividad es obligatorio.' },
  SERVICE_PLAN_026: { code: 'SERVICE_PLAN_026', httpStatus: 404, devMessage: 'La reserva no existe.' },
  SERVICE_PLAN_027: { code: 'SERVICE_PLAN_027', httpStatus: 400, devMessage: 'El proveedor elegido no está activo o no pertenece a esta tienda.' },
  // QUI-1060 — "Fecha libre" aceptaba cualquier día, también los que la tienda
  // tiene cerrados (sin horario configurado para ese día de la semana).
  SERVICE_PLAN_028: { code: 'SERVICE_PLAN_028', httpStatus: 400, devMessage: 'La tienda no atiende ese día: elige una fecha de salida en un día laborable.' },
  // A public hold of a plan has no payment step (no station prepay or deposit) and nothing expires it:
  // it would keep seats forever. The plan is booked from the store cart instead.
  SERVICE_PLAN_029: { code: 'SERVICE_PLAN_029', httpStatus: 400, devMessage: 'Este plan se reserva desde el carrito de la tienda.' },
  // r2 P2-3 / P3-2: a plan booking always comes with its own server-priced order line (POS sale,
  // store cart or reservations panel). Paths that would book it without that line are rejected.
  SERVICE_PLAN_030: { code: 'SERVICE_PLAN_030', httpStatus: 400, devMessage: 'Este plan se agenda con su propia línea cobrada: véndelo desde el POS, el carrito de la tienda o el panel de reservas.' },
  SERVICE_PLAN_031: { code: 'SERVICE_PLAN_031', httpStatus: 400, devMessage: 'Los tramos de precio por tamaño de grupo se retiraron: el precio del plan es el del servicio, por persona o por paquete completo. Solo se puede enviar una lista vacía para borrar tramos viejos.' },
  SERVICE_PLAN_032: { code: 'SERVICE_PLAN_032', httpStatus: 400, devMessage: 'Este plan se paga en el checkout de la tienda con sus personas y fecha, no por el pedido de WhatsApp.' },
  SERVICE_BOOKING_END_DATE_001: { code: 'SERVICE_BOOKING_END_DATE_001', httpStatus: 400, devMessage: 'La fecha de fin no puede ser anterior a la fecha de inicio.' },
  SERVICE_BOOKING_PAST_DATE_001: { code: 'SERVICE_BOOKING_PAST_DATE_001', httpStatus: 400, devMessage: 'La fecha de la reserva no puede ser anterior a hoy.' },
  // QUI-966: still racing after the write retries — a coded 409 the frontend can tell apart.
  SERVICE_BOOKING_CONCURRENCY_001: { code: 'SERVICE_BOOKING_CONCURRENCY_001', httpStatus: 409, devMessage: 'Muchas reservas se están creando al mismo tiempo para este horario: vuelve a intentar.' },
  // QUI-1090 (P2-6): un servicio que no se reserva por fecha necesita la hora de inicio.
  SERVICE_BOOKING_START_TIME_001: { code: 'SERVICE_BOOKING_START_TIME_001', httpStatus: 400, devMessage: 'Elige la hora de inicio.' },
  STATION_BOOKING_010: { code: 'STATION_BOOKING_010', httpStatus: 409, devMessage: 'Esta estación cobra anticipo: reserva desde el flujo de reservas, no desde el carrito.' },
  STATION_BOOKING_011: { code: 'STATION_BOOKING_011', httpStatus: 400, devMessage: 'Una serie recurrente no se permite en estaciones con cobro para reservar o anticipo obligatorio.' },
  STATION_BOOKING_012: { code: 'STATION_BOOKING_012', httpStatus: 409, devMessage: 'La reserva tiene un cobro recibido: elige si devolverlo, dejarlo como saldo a favor o retenerlo.' },
  STATION_BOOKING_013: { code: 'STATION_BOOKING_013', httpStatus: 403, devMessage: 'Esta tienda no permite reservar sin iniciar sesión.' },
  STATION_BOOKING_014: { code: 'STATION_BOOKING_014', httpStatus: 400, devMessage: 'Para reservar sin cuenta indica tu nombre, correo y teléfono.' },
  STATION_BOOKING_015: { code: 'STATION_BOOKING_015', httpStatus: 409, devMessage: 'La reserva no tiene un cobro pendiente por registrar.' },
  STATION_BOOKING_016: { code: 'STATION_BOOKING_016', httpStatus: 400, devMessage: 'El método de pago o la cuenta no son válidos para este cobro.' },
  STATION_BOOKING_017: { code: 'STATION_BOOKING_017', httpStatus: 409, devMessage: 'Esa opción no está permitida para cancelar esta reserva.' },
  STATION_BOOKING_018: { code: 'STATION_BOOKING_018', httpStatus: 400, devMessage: 'Lo pagado se devuelve por el mismo medio con que pagó el cliente: no elijas un medio de devolución.' },
  STATION_BOOKING_019: { code: 'STATION_BOOKING_019', httpStatus: 409, devMessage: 'La cancelación de esta reserva ya empezó con otra opción: repítela con la misma opción.' },
  STATION_BOOKING_020: { code: 'STATION_BOOKING_020', httpStatus: 409, devMessage: 'Esta reserva ya está pagada: para cancelarla, comunícate con la tienda.' },
  // QUI-1166: the station's charge to reserve applies the same in every channel.
  STATION_BOOKING_021: { code: 'STATION_BOOKING_021', httpStatus: 409, devMessage: 'La reserva aún no tiene el anticipo que exige la estación: regístralo antes de confirmarla o iniciarla.' },
  STATION_BOOKING_022: { code: 'STATION_BOOKING_022', httpStatus: 400, devMessage: 'El pago debe estar entre el anticipo mínimo y el valor del alquiler.' },
  STATION_BOOKING_023: { code: 'STATION_BOOKING_023', httpStatus: 409, devMessage: 'Esta estación exige un anticipo para agendarla: agéndala desde Reservas o ábrela desde Estaciones.' },
  // Station rental "cobro para reservar" (T15, S1)
  RENTAL_PREPAY_001: { code: 'RENTAL_PREPAY_001', httpStatus: 400, devMessage: 'Esta estación no cobra para reservar.' },
  RENTAL_PREPAY_002: { code: 'RENTAL_PREPAY_002', httpStatus: 400, devMessage: 'La reserva no tiene un valor cotizado para calcular el cobro.' },
  RENTAL_PREPAY_003: { code: 'RENTAL_PREPAY_003', httpStatus: 409, devMessage: 'El cobro para reservar de esta reserva ya está pagado.' },
  RENTAL_PREPAY_004: { code: 'RENTAL_PREPAY_004', httpStatus: 409, devMessage: 'La reserva no admite un cobro en su estado actual.' },
  RENTAL_PREPAY_005: { code: 'RENTAL_PREPAY_005', httpStatus: 404, devMessage: 'Reserva no encontrada.' },
  LODGING_BOOKING_FIND_001: {
    code: 'LODGING_BOOKING_FIND_001',
    httpStatus: 404,
    devMessage: 'Reserva no encontrada',
  },
  LODGING_ICAL_IMPORT_URL_001: {
    code: 'LODGING_ICAL_IMPORT_URL_001',
    httpStatus: 400,
    devMessage: 'La URL del calendario no es válida',
  },
  // Hospitality Suite (H1.3) — occupancy rack
  LODGING_RACK_RANGE_001: {
    code: 'LODGING_RACK_RANGE_001',
    httpStatus: 400,
    devMessage: 'El rango del rack debe ser de 1 a 62 noches',
  },
  // Hospitality Suite (H1.1) — reservations
  LODGING_RESERVATION_FIND_001: {
    code: 'LODGING_RESERVATION_FIND_001',
    httpStatus: 404,
    devMessage: 'Reserva no encontrada',
  },
  LODGING_RESERVATION_DATES_001: {
    code: 'LODGING_RESERVATION_DATES_001',
    httpStatus: 400,
    devMessage: 'La salida debe ser posterior a la llegada',
  },
  LODGING_RESERVATION_DATES_002: {
    code: 'LODGING_RESERVATION_DATES_002',
    httpStatus: 400,
    devMessage: 'La estadía no puede superar las 365 noches',
  },
  LODGING_RESERVATION_DATES_003: {
    code: 'LODGING_RESERVATION_DATES_003',
    httpStatus: 400,
    devMessage: 'La llegada no puede ser anterior a hoy',
  },
  LODGING_RESERVATION_CAPACITY_001: {
    code: 'LODGING_RESERVATION_CAPACITY_001',
    httpStatus: 400,
    devMessage: 'Excede la capacidad del tipo',
  },
  LODGING_RESERVATION_AVAILABILITY_001: {
    code: 'LODGING_RESERVATION_AVAILABILITY_001',
    httpStatus: 409,
    devMessage: 'Sin disponibilidad para esas fechas',
  },
  LODGING_RESERVATION_TYPE_001: {
    code: 'LODGING_RESERVATION_TYPE_001',
    httpStatus: 400,
    devMessage: 'El tipo de habitación no está activo',
  },
  LODGING_RESERVATION_CUSTOMER_001: {
    code: 'LODGING_RESERVATION_CUSTOMER_001',
    httpStatus: 404,
    devMessage: 'Cliente no encontrado en esta tienda',
  },
  LODGING_RESERVATION_TRANSITION_001: {
    code: 'LODGING_RESERVATION_TRANSITION_001',
    httpStatus: 409,
    devMessage: 'Cambio de estado de reserva no permitido',
  },
  LODGING_RESERVATION_NO_SHOW_001: {
    code: 'LODGING_RESERVATION_NO_SHOW_001',
    httpStatus: 400,
    devMessage: 'Solo se puede marcar no-show desde el día de llegada',
  },
  // Hospitality Suite (H1.4) — assign, move and resize a reservation room
  LODGING_RESERVATION_ROOM_FIND_001: {
    code: 'LODGING_RESERVATION_ROOM_FIND_001',
    httpStatus: 404,
    devMessage: 'Habitación de la reserva no encontrada',
  },
  LODGING_RESERVATION_ROOM_STATUS_001: {
    code: 'LODGING_RESERVATION_ROOM_STATUS_001',
    httpStatus: 409,
    devMessage: 'Solo se pueden modificar reservas activas',
  },
  LODGING_RESERVATION_ROOM_ARRIVAL_001: {
    code: 'LODGING_RESERVATION_ROOM_ARRIVAL_001',
    httpStatus: 400,
    devMessage: 'La llegada de un huésped en casa no se puede cambiar',
  },
  LODGING_RESERVATION_ROOM_NOCHANGE_001: {
    code: 'LODGING_RESERVATION_ROOM_NOCHANGE_001',
    httpStatus: 400,
    devMessage: 'No hay cambios en la habitación ni en las fechas',
  },
  LODGING_RESERVATION_ROOM_UNIT_001: {
    code: 'LODGING_RESERVATION_ROOM_UNIT_001',
    httpStatus: 409,
    devMessage: 'La habitación no está disponible para asignar',
  },
  LODGING_RESERVATION_ROOM_CONFLICT_001: {
    code: 'LODGING_RESERVATION_ROOM_CONFLICT_001',
    httpStatus: 409,
    devMessage: 'La habitación está ocupada en esas fechas',
  },
  LODGING_RESERVATION_ROOM_CANCELLED_001: {
    code: 'LODGING_RESERVATION_ROOM_CANCELLED_001',
    httpStatus: 409,
    devMessage: 'La habitación de la reserva ya está cancelada',
  },
  LODGING_RESERVATION_ROOM_LAST_001: {
    code: 'LODGING_RESERVATION_ROOM_LAST_001',
    httpStatus: 409,
    devMessage: 'Es la única habitación activa de la reserva: cancela la reserva completa',
  },
  LODGING_RATE_PLAN_FIND_001: {
    code: 'LODGING_RATE_PLAN_FIND_001',
    httpStatus: 404,
    devMessage: 'Plan tarifario no encontrado',
  },
  LODGING_RATE_PLAN_DUP_001: {
    code: 'LODGING_RATE_PLAN_DUP_001',
    httpStatus: 409,
    devMessage: 'Ya existe un plan tarifario con ese nombre',
  },
  LODGING_RATE_PLAN_PRICES_001: {
    code: 'LODGING_RATE_PLAN_PRICES_001',
    httpStatus: 400,
    devMessage: 'Cada tipo de habitación del plan necesita un precio base y un solo precio por día',
  },
  LODGING_RATE_PLAN_INACTIVE_001: {
    code: 'LODGING_RATE_PLAN_INACTIVE_001',
    httpStatus: 409,
    devMessage: 'El plan tarifario está inactivo',
  },
  LODGING_RATE_PLAN_UNPRICED_001: {
    code: 'LODGING_RATE_PLAN_UNPRICED_001',
    httpStatus: 409,
    devMessage: 'El plan tarifario no tiene precio para ese tipo de habitación',
  },
  LODGING_SEASON_FIND_001: {
    code: 'LODGING_SEASON_FIND_001',
    httpStatus: 404,
    devMessage: 'Temporada no encontrada',
  },
  LODGING_SEASON_DUP_001: {
    code: 'LODGING_SEASON_DUP_001',
    httpStatus: 409,
    devMessage: 'Ya existe una temporada con ese nombre',
  },
  LODGING_SEASON_DATES_001: {
    code: 'LODGING_SEASON_DATES_001',
    httpStatus: 400,
    devMessage: 'La última noche de la temporada no puede ser anterior a la primera',
  },
  LODGING_SEASON_OVERLAP_001: {
    code: 'LODGING_SEASON_OVERLAP_001',
    httpStatus: 409,
    devMessage: 'La temporada se solapa con otra de la misma prioridad',
  },
  LODGING_ALLOTMENT_FIND_001: {
    code: 'LODGING_ALLOTMENT_FIND_001',
    httpStatus: 404,
    devMessage: 'Cupo no encontrado',
  },
  LODGING_ALLOTMENT_DATES_001: {
    code: 'LODGING_ALLOTMENT_DATES_001',
    httpStatus: 400,
    devMessage: 'La última noche del cupo no puede ser anterior a la primera',
  },
  LODGING_ALLOTMENT_OVERLAP_001: {
    code: 'LODGING_ALLOTMENT_OVERLAP_001',
    httpStatus: 409,
    devMessage: 'El cliente ya tiene un cupo activo de ese tipo de habitación en esas fechas',
  },
  LODGING_ALLOTMENT_AVAILABILITY_001: {
    code: 'LODGING_ALLOTMENT_AVAILABILITY_001',
    httpStatus: 409,
    devMessage: 'No hay habitaciones libres suficientes para reservar ese cupo',
  },
  // Hospitality Suite (H3.1) — guest register
  LODGING_GUEST_FIND_001: {
    code: 'LODGING_GUEST_FIND_001',
    httpStatus: 404,
    devMessage: 'Huésped no encontrado',
  },
  LODGING_GUEST_FIELDS_001: {
    code: 'LODGING_GUEST_FIELDS_001',
    httpStatus: 400,
    devMessage: 'Faltan datos obligatorios del huésped',
  },
  LODGING_GUEST_ROOM_001: {
    code: 'LODGING_GUEST_ROOM_001',
    httpStatus: 400,
    devMessage: 'Elige una habitación activa de la reserva',
  },
  LODGING_GUEST_STATUS_001: {
    code: 'LODGING_GUEST_STATUS_001',
    httpStatus: 409,
    devMessage: 'Los huéspedes solo se registran en reservas activas o en casa',
  },
  LODGING_GUEST_DUP_001: {
    code: 'LODGING_GUEST_DUP_001',
    httpStatus: 409,
    devMessage: 'Ese documento ya está registrado en la reserva',
  },
  LODGING_GUEST_CUSTOMER_001: {
    code: 'LODGING_GUEST_CUSTOMER_001',
    httpStatus: 404,
    devMessage: 'Cliente no encontrado en la tienda',
  },
  // Hospitality Suite (H4.1) — TRA token (only the "Probar conexión" button)
  LODGING_TRA_TOKEN_001: {
    code: 'LODGING_TRA_TOKEN_001',
    httpStatus: 400,
    devMessage: 'Pega primero el token TRA que el MinCIT envió al correo del RNT',
  },
  // Hospitality Suite (H4.2) — SIRE sheet of a movement that is not in the store
  LODGING_SIRE_NOT_FOUND_001: {
    code: 'LODGING_SIRE_NOT_FOUND_001',
    httpStatus: 404,
    devMessage: 'El registro SIRE no existe en esta tienda',
  },
  // Hospitality Suite (H8.4, D12) — key / access card handover log
  LODGING_KEY_STATUS_001: {
    code: 'LODGING_KEY_STATUS_001',
    httpStatus: 409,
    devMessage: 'Las llaves se entregan a huéspedes en casa: haz el check-in primero',
  },
  LODGING_KEY_DUP_001: {
    code: 'LODGING_KEY_DUP_001',
    httpStatus: 409,
    devMessage: 'Esa llave ya está entregada: registra su devolución antes de entregarla de nuevo',
  },
  LODGING_KEY_FIND_001: {
    code: 'LODGING_KEY_FIND_001',
    httpStatus: 404,
    devMessage: 'Entrega de llave no encontrada en la reserva',
  },
  LODGING_KEY_RETURNED_001: {
    code: 'LODGING_KEY_RETURNED_001',
    httpStatus: 409,
    devMessage: 'Esa llave ya fue devuelta',
  },
  LODGING_KEY_ROOM_001: {
    code: 'LODGING_KEY_ROOM_001',
    httpStatus: 400,
    devMessage: 'Elige una habitación activa de la reserva',
  },
  // Hospitality Suite (H8.1) — online check-in link
  LODGING_PRECHECKIN_FIND_001: {
    code: 'LODGING_PRECHECKIN_FIND_001',
    httpStatus: 404,
    devMessage: 'Este enlace de pre-registro no existe. Pide uno nuevo al hotel',
  },
  LODGING_PRECHECKIN_EXPIRED_001: {
    code: 'LODGING_PRECHECKIN_EXPIRED_001',
    httpStatus: 410,
    devMessage: 'El enlace de pre-registro venció: la estadía ya terminó o fue cancelada',
  },
  LODGING_PRECHECKIN_DOMAIN_001: {
    code: 'LODGING_PRECHECKIN_DOMAIN_001',
    httpStatus: 409,
    devMessage: 'Activa la tienda en línea para compartir el enlace de pre-registro',
  },
  // Hospitality Suite (H8.5) — private stay rating the guest gives after check-out.
  LODGING_STAY_REVIEW_FIND_001: {
    code: 'LODGING_STAY_REVIEW_FIND_001',
    httpStatus: 404,
    devMessage: 'Este enlace para calificar tu estadía no existe',
  },
  LODGING_STAY_REVIEW_CLOSED_001: {
    code: 'LODGING_STAY_REVIEW_CLOSED_001',
    httpStatus: 410,
    devMessage: 'Este enlace para calificar ya no está disponible: se abre al salir del hotel y vence a los 30 días',
  },
  LODGING_STAY_REVIEW_DUP_001: {
    code: 'LODGING_STAY_REVIEW_DUP_001',
    httpStatus: 409,
    devMessage: 'Ya recibimos tu calificación de esta estadía. ¡Gracias!',
  },
  // Hospitality Suite (H3.2) — check-in that opens the folio.
  LODGING_CHECKIN_EARLY_001: {
    code: 'LODGING_CHECKIN_EARLY_001',
    httpStatus: 409,
    devMessage: 'No se puede hacer check-in antes de la fecha de llegada',
  },
  LODGING_CHECKIN_GUESTS_001: {
    code: 'LODGING_CHECKIN_GUESTS_001',
    httpStatus: 409,
    devMessage: 'Registra al menos al titular',
  },
  LODGING_CHECKIN_UNIT_001: {
    code: 'LODGING_CHECKIN_UNIT_001',
    httpStatus: 409,
    devMessage: 'Asigna una habitación antes del check-in',
  },
  LODGING_CHECKIN_DIRTY_001: {
    code: 'LODGING_CHECKIN_DIRTY_001',
    httpStatus: 409,
    devMessage: 'La habitación está sucia: confirma el check-in',
  },
  LODGING_FOLIO_FIND_001: {
    code: 'LODGING_FOLIO_FIND_001',
    httpStatus: 404,
    devMessage: 'La reserva no tiene folio: haz el check-in primero',
  },
  LODGING_FOLIO_CLOSED_001: {
    code: 'LODGING_FOLIO_CLOSED_001',
    httpStatus: 409,
    devMessage: 'El folio está cerrado',
  },
  LODGING_FOLIO_CHARGE_001: {
    code: 'LODGING_FOLIO_CHARGE_001',
    httpStatus: 400,
    devMessage: 'El cargo no es válido para el folio',
  },
  LODGING_FOLIO_VOID_001: {
    code: 'LODGING_FOLIO_VOID_001',
    httpStatus: 409,
    devMessage: 'No se puede anular este cargo del folio',
  },
  LODGING_FOLIO_PAYMENT_001: {
    code: 'LODGING_FOLIO_PAYMENT_001',
    httpStatus: 400,
    devMessage: 'El pago no es válido para el folio',
  },
  // H7.1 — night audit (business day close and reopen).
  LODGING_NIGHT_AUDIT_CLOSED_001: {
    code: 'LODGING_NIGHT_AUDIT_CLOSED_001',
    httpStatus: 409,
    devMessage: 'El día de negocio está cerrado',
  },
  LODGING_NIGHT_AUDIT_DATE_001: {
    code: 'LODGING_NIGHT_AUDIT_DATE_001',
    httpStatus: 400,
    devMessage: 'No se puede cerrar un día que aún no llega',
  },
  LODGING_NIGHT_AUDIT_REOPEN_001: {
    code: 'LODGING_NIGHT_AUDIT_REOPEN_001',
    httpStatus: 409,
    devMessage: 'Solo se reabre un día cerrado',
  },
  // H7.2 — occupancy, ADR and RevPAR report.
  LODGING_PERFORMANCE_RANGE_001: {
    code: 'LODGING_PERFORMANCE_RANGE_001',
    httpStatus: 400,
    devMessage: 'El rango debe ir de la fecha inicial a la final y cubrir como máximo 366 días',
  },
  // H7.4 — no-shows and cancellations report.
  LODGING_LOSSES_RANGE_001: {
    code: 'LODGING_LOSSES_RANGE_001',
    httpStatus: 400,
    devMessage: 'El rango debe ir de la fecha inicial a la final y cubrir como máximo 366 días',
  },
  // H7.3 — pickup and forecast report.
  LODGING_PICKUP_RANGE_001: {
    code: 'LODGING_PICKUP_RANGE_001',
    httpStatus: 400,
    devMessage: 'El horizonte del pronóstico debe ir de 1 a 365 días',
  },
  // H3.7 — check-out with payment and electronic invoice.
  LODGING_CHECKOUT_001: {
    code: 'LODGING_CHECKOUT_001',
    httpStatus: 409,
    devMessage: 'Solo se hace check-out de una reserva en casa',
  },
  LODGING_CHECKOUT_BALANCE_001: {
    code: 'LODGING_CHECKOUT_BALANCE_001',
    httpStatus: 400,
    devMessage: 'El folio tiene saldo pendiente',
  },
  LODGING_CHECKOUT_VERIFY_001: {
    code: 'LODGING_CHECKOUT_VERIFY_001',
    httpStatus: 403,
    devMessage: 'El folio debe verificarse antes de facturar',
  },
  LODGING_CHECKOUT_BILL_TO_001: {
    code: 'LODGING_CHECKOUT_BILL_TO_001',
    httpStatus: 400,
    devMessage: 'El cliente a facturar no es válido',
  },
  LODGING_CHECKOUT_FROZEN_NIGHTS_001: {
    code: 'LODGING_CHECKOUT_FROZEN_NIGHTS_001',
    httpStatus: 409,
    devMessage: 'Hay noches sin cobrar en días cerrados: reabre el día',
  },
  // H3.8 — split folio.
  LODGING_FOLIO_SPLIT_001: {
    code: 'LODGING_FOLIO_SPLIT_001',
    httpStatus: 409,
    devMessage: 'No se puede dividir el folio',
  },
  LODGING_VAT_EXEMPT_001: {
    code: 'LODGING_VAT_EXEMPT_001',
    httpStatus: 409,
    devMessage: 'No se puede aplicar la exención de IVA al titular',
  },
  LODGING_ROOM_CHARGE_001: {
    code: 'LODGING_ROOM_CHARGE_001',
    httpStatus: 409,
    devMessage: 'No se puede cargar esta cuenta a la habitación',
  },
  LODGING_ROOM_CHARGE_BLOCKED_001: {
    code: 'LODGING_ROOM_CHARGE_BLOCKED_001',
    httpStatus: 409,
    devMessage: 'La habitación tiene los cargos bloqueados',
  },
  LODGING_DEPOSIT_001: {
    code: 'LODGING_DEPOSIT_001',
    httpStatus: 400,
    devMessage: 'El depósito no es válido para la reserva',
  },
  SERVICE_DEPOSIT_001: {
    code: 'SERVICE_DEPOSIT_001',
    httpStatus: 400,
    devMessage: 'El anticipo debe ser mayor a cero',
  },
  SERVICE_DEPOSIT_002: {
    code: 'SERVICE_DEPOSIT_002',
    httpStatus: 400,
    devMessage: 'Identifica al cliente para recibir el anticipo',
  },
  SERVICE_DEPOSIT_003: {
    code: 'SERVICE_DEPOSIT_003',
    httpStatus: 404,
    devMessage: 'No se encontró el anticipo',
  },
  SERVICE_DEPOSIT_004: {
    code: 'SERVICE_DEPOSIT_004',
    httpStatus: 409,
    devMessage: 'El saldo del anticipo no alcanza',
  },
  SERVICE_DEPOSIT_005: {
    code: 'SERVICE_DEPOSIT_005',
    httpStatus: 409,
    devMessage: 'La cuenta no tiene saldo por cubrir con el anticipo',
  },
  SERVICE_DEPOSIT_006: {
    code: 'SERVICE_DEPOSIT_006',
    httpStatus: 409,
    devMessage: 'La billetera del cliente no tiene saldo para el anticipo',
  },
  SERVICE_DEPOSIT_007: {
    code: 'SERVICE_DEPOSIT_007',
    httpStatus: 409,
    devMessage: 'El consumo supera el anticipo: recarga el anticipo para continuar',
  },
  SERVICE_DEPOSIT_008: {
    code: 'SERVICE_DEPOSIT_008',
    httpStatus: 409,
    devMessage: 'La estación exige un anticipo para iniciar la atención',
  },
  SERVICE_DEPOSIT_009: {
    code: 'SERVICE_DEPOSIT_009',
    httpStatus: 409,
    devMessage: 'El anticipo ya fue liquidado: la cuenta no admite más cambios',
  },
  SERVICE_DEPOSIT_010: {
    code: 'SERVICE_DEPOSIT_010',
    httpStatus: 409,
    devMessage: 'Liquida el anticipo antes de cerrar la atención',
  },
  SERVICE_DEPOSIT_011: {
    code: 'SERVICE_DEPOSIT_011',
    httpStatus: 409,
    devMessage: 'La atención no maneja anticipo',
  },
  SERVICE_DEPOSIT_012: {
    code: 'SERVICE_DEPOSIT_012',
    httpStatus: 400,
    devMessage: 'Elige la cuenta bancaria que recibe la transferencia del anticipo',
  },
  SERVICE_DEPOSIT_013: {
    code: 'SERVICE_DEPOSIT_013',
    httpStatus: 400,
    devMessage: 'La cuenta bancaria elegida no está disponible para esta tienda',
  },
  SERVICE_DEPOSIT_014: {
    code: 'SERVICE_DEPOSIT_014',
    httpStatus: 400,
    devMessage: 'El método de pago elegido no es válido para esta tienda o no corresponde al medio del anticipo',
  },
  LODGING_RESTRICTION_STAY_001: {
    code: 'LODGING_RESTRICTION_STAY_001',
    httpStatus: 409,
    devMessage: 'La estadía no cumple las restricciones de venta de esas fechas',
  },
  LODGING_RESTRICTION_OVERRIDE_001: {
    code: 'LODGING_RESTRICTION_OVERRIDE_001',
    httpStatus: 403,
    devMessage: 'Solo un usuario con permiso para editar tarifas puede forzar las restricciones',
  },
  LODGING_RESTRICTION_RANGE_001: {
    code: 'LODGING_RESTRICTION_RANGE_001',
    httpStatus: 400,
    devMessage: 'La estancia máxima no puede ser menor que la mínima',
  },
  LODGING_RESTRICTION_DATES_001: {
    code: 'LODGING_RESTRICTION_DATES_001',
    httpStatus: 400,
    devMessage: 'La última fecha debe ser igual o posterior a la primera, en un rango de hasta 366 días',
  },
  LODGING_CANCEL_POLICY_FIND_001: {
    code: 'LODGING_CANCEL_POLICY_FIND_001',
    httpStatus: 404,
    devMessage: 'Política de cancelación no encontrada',
  },
  LODGING_CANCEL_POLICY_DUP_001: {
    code: 'LODGING_CANCEL_POLICY_DUP_001',
    httpStatus: 409,
    devMessage: 'Ya existe una política de cancelación con ese nombre',
  },
  LODGING_CANCEL_POLICY_RULES_001: {
    code: 'LODGING_CANCEL_POLICY_RULES_001',
    httpStatus: 400,
    devMessage:
      'Revisa las penalidades: una por ventana de horas, hasta 30 noches o hasta 100 %',
  },
  PRICE_TIER_DUP_001: {
    code: 'PRICE_TIER_DUP_001',
    httpStatus: 409,
    devMessage: 'Ya existe una tarifa con ese nombre en la tienda',
  },
  PRICE_TIER_VALIDATE_001: {
    code: 'PRICE_TIER_VALIDATE_001',
    httpStatus: 400,
    devMessage: 'Datos inválidos para la tarifa de precios',
  },
  PRICE_TIER_ADJUSTMENT_001: {
    code: 'PRICE_TIER_ADJUSTMENT_001',
    httpStatus: 400,
    devMessage:
      'La regla de la tarifa necesita un valor mayor que 0 (y un recargo porcentual de máximo 1000 %)',
  },
  PRICE_TIER_NOT_ALLOWED: {
    code: 'PRICE_TIER_NOT_ALLOWED',
    httpStatus: 422,
    devMessage: 'La tarifa seleccionada no está habilitada para este producto',
  },
  PRICING_TIER_PERMISSION_DENIED: {
    code: 'PRICING_TIER_PERMISSION_DENIED',
    httpStatus: 403,
    devMessage:
      'No tiene permiso para aplicar tarifas de precios (multi-tarifa)',
  },
  PRICE_TIER_OVERRIDE_PRODUCT_001: {
    code: 'PRICE_TIER_OVERRIDE_PRODUCT_001',
    httpStatus: 404,
    devMessage: 'Producto no encontrado para asignar override de tarifa',
  },
  PRICE_TIER_OVERRIDE_VARIANT_001: {
    code: 'PRICE_TIER_OVERRIDE_VARIANT_001',
    httpStatus: 404,
    devMessage: 'La variante no pertenece a este producto',
  },
  PROD_UOM_NOT_STOCK_ELIGIBLE: {
    code: 'PROD_UOM_NOT_STOCK_ELIGIBLE',
    httpStatus: 400,
    devMessage:
      'Esta unidad no puede ser la unidad de stock: su factor de conversión no es entero y el inventario se lleva en enteros de la unidad base. Úsala como unidad de compra o de presentación.',
  },
  PROD_UOM_CONVERSION_REQUIRED: {
    code: 'PROD_UOM_CONVERSION_REQUIRED',
    httpStatus: 400,
    devMessage:
      'El producto tiene existencias, capas de costo, lotes o recetas expresados en su unidad de stock actual. Cambiar la unidad exige el flag explícito `stock_uom_conversion: "convert"`, que convierte todo en la misma transacción.',
  },
  PRODUCT_TIERS_VARIANTS_EXCLUSIVE: {
    code: 'PRODUCT_TIERS_VARIANTS_EXCLUSIVE',
    httpStatus: 409,
    devMessage:
      'Multi-tarifa y variantes son excluyentes: un producto que se vende en varias presentaciones no puede tener variantes. Elimina las variantes o desactiva multi-tarifa.',
  },
  PRICE_TIER_KIND_LOCKED: {
    code: 'PRICE_TIER_KIND_LOCKED',
    httpStatus: 409,
    devMessage:
      'La presentación ya tiene ventas con descuento de stock por empaque: no puede convertirse en tarifa de cliente',
  },
  PRICE_TIER_DEFAULT_NOT_SALE_UNIT: {
    code: 'PRICE_TIER_DEFAULT_NOT_SALE_UNIT',
    httpStatus: 422,
    devMessage:
      'Solo una unidad de venta puede marcarse como presentación por defecto del producto',
  },

  // notification sounds
  NOTIFICATION_SOUND_INVALID: {
    code: 'NOTIFICATION_SOUND_INVALID',
    httpStatus: 400,
    devMessage:
      'Archivo de sonido inválido (debe ser audio/mpeg y pesar como máximo 300 KB).',
  },
  NOTIFICATION_SOUND_IN_USE: {
    code: 'NOTIFICATION_SOUND_IN_USE',
    httpStatus: 409,
    devMessage:
      'El sonido está siendo usado por una o más tiendas y no puede eliminarse.',
  },
  NOTIFICATION_TEST_RATE_LIMITED: {
    code: 'NOTIFICATION_TEST_RATE_LIMITED',
    httpStatus: 429,
    devMessage: 'Espera unos segundos antes de enviarte otra prueba.',
  },
  NOTIFICATION_TEST_DAILY_LIMIT: {
    code: 'NOTIFICATION_TEST_DAILY_LIMIT',
    httpStatus: 429,
    devMessage: 'La tienda ya envió hoy todas las pruebas de WhatsApp permitidas. Vuelve a intentarlo mañana.',
  },
  NOTIFICATION_TEST_EMAIL_DAILY_LIMIT: {
    code: 'NOTIFICATION_TEST_EMAIL_DAILY_LIMIT',
    httpStatus: 429,
    devMessage: 'La tienda ya envió hoy todas las pruebas de correo permitidas. Vuelve a intentarlo mañana.',
  },

  // QUI-1196 · notification flows per store
  NOTIFICATION_FLOW_NOT_FOUND: {
    code: 'NOTIFICATION_FLOW_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'El aviso que intentas configurar no existe.',
  },
  NOTIFICATION_FLOW_LOCKED: {
    code: 'NOTIFICATION_FLOW_LOCKED',
    httpStatus: 422,
    devMessage: 'Este aviso es obligatorio: no se puede apagar.',
  },
  NOTIFICATION_FLOW_CHANNEL_UNAVAILABLE: {
    code: 'NOTIFICATION_FLOW_CHANNEL_UNAVAILABLE',
    httpStatus: 422,
    devMessage: 'Este aviso no admite ese canal o ajuste.',
  },
  NOTIFICATION_FLOW_SOUND_INVALID: {
    code: 'NOTIFICATION_FLOW_SOUND_INVALID',
    httpStatus: 422,
    devMessage: 'El sonido elegido no existe o ya no está disponible.',
    field: 'sound',
  },
  NOTIFICATION_FLOW_RECIPIENTS_INVALID: {
    code: 'NOTIFICATION_FLOW_RECIPIENTS_INVALID',
    httpStatus: 422,
    devMessage: 'Algún rol o persona elegida no pertenece al personal activo de la tienda.',
    field: 'recipients',
  },
  NOTIFICATION_FLOW_PARAM_INVALID: {
    code: 'NOTIFICATION_FLOW_PARAM_INVALID',
    httpStatus: 422,
    devMessage: 'Un valor del aviso no existe o está fuera del rango permitido.',
    field: 'params',
  },
  NOTIFICATION_FLOW_TEMPLATE_MISSING_VARIABLES: {
    code: 'NOTIFICATION_FLOW_TEMPLATE_MISSING_VARIABLES',
    httpStatus: 422,
    devMessage: 'La plantilla no usa las variables obligatorias de este aviso.',
    field: 'email_template_id',
  },
  NOTIFICATION_FLOW_WHATSAPP_NOT_CONNECTED: {
    code: 'NOTIFICATION_FLOW_WHATSAPP_NOT_CONNECTED',
    httpStatus: 422,
    devMessage: 'Conecta WhatsApp para usar este canal.',
    suggested_action: { label: 'Conectar WhatsApp', route: '/admin/integrations/channels' },
  },
  NOTIFICATION_FLOW_WHATSAPP_TEMPLATE_REQUIRED: {
    code: 'NOTIFICATION_FLOW_WHATSAPP_TEMPLATE_REQUIRED',
    httpStatus: 422,
    devMessage: 'Elige una plantilla de WhatsApp aprobada para activar este canal.',
    field: 'whatsapp_template_id',
  },
  NOTIFICATION_FLOW_WHATSAPP_TEMPLATE_NOT_APPROVED: {
    code: 'NOTIFICATION_FLOW_WHATSAPP_TEMPLATE_NOT_APPROVED',
    httpStatus: 422,
    devMessage: 'La plantilla de WhatsApp no está aprobada o Vendix no puede enviarla.',
    field: 'whatsapp_template_id',
  },
  NOTIFICATION_FLOW_WHATSAPP_VARIABLES_UNASSIGNED: {
    code: 'NOTIFICATION_FLOW_WHATSAPP_VARIABLES_UNASSIGNED',
    httpStatus: 422,
    devMessage: 'Asigna un dato de este aviso a cada variable de la plantilla de WhatsApp.',
    field: 'whatsapp_template_id',
  },
  NOTIFICATION_FLOW_WHATSAPP_VARIABLES_INVALID: {
    code: 'NOTIFICATION_FLOW_WHATSAPP_VARIABLES_INVALID',
    httpStatus: 422,
    devMessage: 'Cada variable de la plantilla solo puede llevar un dato de este aviso o el texto de ejemplo.',
    field: 'variables',
  },
  NOTIFICATION_FLOW_WHATSAPP_VARIABLES_SHARED: {
    code: 'NOTIFICATION_FLOW_WHATSAPP_VARIABLES_SHARED',
    httpStatus: 409,
    devMessage:
      'Otro aviso con WhatsApp activo usa esta plantilla y se quedaría sin datos en sus variables. Asígnale otra plantilla o apaga su WhatsApp antes de cambiarlas.',
    field: 'variables',
  },
  NOTIFICATION_FLOW_WHATSAPP_TEMPLATE_SHARED: {
    code: 'NOTIFICATION_FLOW_WHATSAPP_TEMPLATE_SHARED',
    httpStatus: 409,
    devMessage:
      'Esta plantilla también la usan campañas, productos o automatizaciones. Cambiar sus variables desde aquí cambiaría también esos mensajes: elige otra plantilla para este aviso.',
    field: 'variables',
  },
  NOTIFICATION_FLOW_WHATSAPP_VARIABLES_CHANGED: {
    code: 'NOTIFICATION_FLOW_WHATSAPP_VARIABLES_CHANGED',
    httpStatus: 409,
    devMessage: 'Alguien cambió las variables de esta plantilla mientras guardabas. Revisa cómo quedaron y vuelve a guardar.',
    field: 'variables',
  },
  NOTIFICATION_FLOW_BULK_EMPTY: {
    code: 'NOTIFICATION_FLOW_BULK_EMPTY',
    httpStatus: 400,
    devMessage: 'Indica qué quieres cambiar en el grupo.',
  },

  // QUI-1379 · destinatarios elegidos por la tienda para un aviso
  NOTICE_RECIPIENT_NOT_FOUND: {
    code: 'NOTICE_RECIPIENT_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Ese destinatario ya no está en la lista.',
  },
  NOTICE_RECIPIENT_FLOW_INVALID: {
    code: 'NOTICE_RECIPIENT_FLOW_INVALID',
    httpStatus: 422,
    devMessage: 'Este aviso no se puede enviar a destinatarios elegidos.',
  },
  NOTICE_RECIPIENT_ADDRESS_INVALID: {
    code: 'NOTICE_RECIPIENT_ADDRESS_INVALID',
    httpStatus: 422,
    devMessage: 'Escribe un correo o un número de WhatsApp válido.',
    field: 'address',
  },
  NOTICE_RECIPIENT_USER_INVALID: {
    code: 'NOTICE_RECIPIENT_USER_INVALID',
    httpStatus: 422,
    devMessage: 'Esa persona no pertenece al personal activo de la tienda o no tiene correo.',
    field: 'user_id',
  },
  NOTICE_RECIPIENT_EXISTS: {
    code: 'NOTICE_RECIPIENT_EXISTS',
    httpStatus: 409,
    devMessage: 'Ese destinatario ya está en la lista.',
  },
  NOTICE_RECIPIENT_LIMIT: {
    code: 'NOTICE_RECIPIENT_LIMIT',
    httpStatus: 422,
    devMessage: 'Este aviso ya tiene el máximo de destinatarios.',
  },
  NOTICE_RECIPIENT_FILTERS_INVALID: {
    code: 'NOTICE_RECIPIENT_FILTERS_INVALID',
    httpStatus: 422,
    devMessage: 'Elige cajas de esta tienda.',
    field: 'filters',
  },
  NOTICE_RECIPIENT_NOT_CONFIRMED: {
    code: 'NOTICE_RECIPIENT_NOT_CONFIRMED',
    httpStatus: 409,
    devMessage: 'Ese destinatario todavía no ha confirmado.',
  },
  NOTICE_RECIPIENT_CONFIRMATION_WAIT: {
    code: 'NOTICE_RECIPIENT_CONFIRMATION_WAIT',
    httpStatus: 429,
    devMessage: 'Ya le enviamos la confirmación. Espera unos minutos antes de repetirla.',
  },
  NOTICE_RECIPIENT_CONFIRMATION_LIMIT: {
    code: 'NOTICE_RECIPIENT_CONFIRMATION_LIMIT',
    httpStatus: 429,
    devMessage: 'Ya se enviaron todas las confirmaciones permitidas a destinatarios nuevos.',
  },
  NOTICE_RECIPIENT_WHATSAPP_NOT_READY: {
    code: 'NOTICE_RECIPIENT_WHATSAPP_NOT_READY',
    httpStatus: 422,
    devMessage: 'WhatsApp todavía no está listo para enviar este aviso. Puedes usar el correo.',
  },
  NOTICE_DELIVERY_SOURCE_INVALID: {
    code: 'NOTICE_DELIVERY_SOURCE_INVALID',
    httpStatus: 422,
    devMessage: 'Solo se puede enviar un cierre de una caja ya cerrada.',
  },
  NOTICE_DELIVERY_FLOW_OFF: {
    code: 'NOTICE_DELIVERY_FLOW_OFF',
    httpStatus: 409,
    devMessage: 'Activa «Enviar cada cierre» para poder reenviarlo.',
  },
  NOTICE_DELIVERY_NO_RECIPIENTS: {
    code: 'NOTICE_DELIVERY_NO_RECIPIENTS',
    httpStatus: 422,
    devMessage: 'Ningún destinatario confirmado puede recibir este cierre.',
  },
  NOTICE_DELIVERY_IN_PROGRESS: {
    code: 'NOTICE_DELIVERY_IN_PROGRESS',
    httpStatus: 409,
    devMessage: 'Este cierre ya se está enviando.',
  },
  NOTICE_DELIVERY_WAIT: {
    code: 'NOTICE_DELIVERY_WAIT',
    httpStatus: 429,
    devMessage: 'Este cierre se acaba de enviar. Espera 5 minutos para reenviarlo.',
  },

  // Help Center
  HELP_ARTICLE_NOT_FOUND: {
    code: 'HELP_ARTICLE_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Help article not found',
  },
  HELP_CATEGORY_NOT_FOUND: {
    code: 'HELP_CATEGORY_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Help category not found',
  },
  HELP_CATEGORY_HAS_ARTICLES: {
    code: 'HELP_CATEGORY_HAS_ARTICLES',
    httpStatus: 409,
    devMessage: 'Cannot delete category with associated articles',
  },
  // Video Library
  VIDEO_NOT_FOUND: {
    code: 'VIDEO_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Video not found',
  },
  VIDEO_CATEGORY_NOT_FOUND: {
    code: 'VIDEO_CATEGORY_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Video category not found',
  },
  VIDEO_CATEGORY_HAS_VIDEOS: {
    code: 'VIDEO_CATEGORY_HAS_VIDEOS',
    httpStatus: 409,
    devMessage: 'Cannot delete category with associated videos',
  },
  VIDEO_FILE_REQUIRED: {
    code: 'VIDEO_FILE_REQUIRED',
    httpStatus: 400,
    devMessage: 'Video file is required',
  },
  VIDEO_FILE_TYPE_INVALID: {
    code: 'VIDEO_FILE_TYPE_INVALID',
    httpStatus: 400,
    devMessage: 'Only MP4, WebM, MOV and MKV videos are allowed',
  },
  VIDEO_FILE_TOO_LARGE: {
    code: 'VIDEO_FILE_TOO_LARGE',
    httpStatus: 400,
    devMessage: 'Video file exceeds maximum allowed size of 200MB',
  },
  HELP_IMAGE_REQUIRED: {
    code: 'HELP_IMAGE_REQUIRED',
    httpStatus: 400,
    devMessage: 'Image file is required',
  },
  HELP_IMAGE_TYPE_INVALID: {
    code: 'HELP_IMAGE_TYPE_INVALID',
    httpStatus: 400,
    devMessage:
      'Only image files are allowed (JPEG, PNG, WebP, GIF, BMP, TIFF, SVG, HEIC, AVIF)',
  },
  HELP_IMAGE_TOO_LARGE: {
    code: 'HELP_IMAGE_TOO_LARGE',
    httpStatus: 400,
    devMessage: 'Image file must be smaller than 10MB',
  },

  // Legal (public)
  LEGAL_DOCUMENT_TYPE_INVALID: {
    code: 'LEGAL_DOCUMENT_TYPE_INVALID',
    httpStatus: 400,
    devMessage: 'Unsupported legal document type',
  },

  // Recipes (BOM) — Restaurant Suite Fase B
  RECIPE_NOT_FOUND: {
    code: 'RECIPE_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Receta no encontrada',
  },
  RECIPE_DUP_PRODUCT: {
    code: 'RECIPE_DUP_PRODUCT',
    httpStatus: 409,
    devMessage: 'Ya existe una receta para este producto en la tienda',
  },
  RECIPE_YIELD_PRODUCT_NOT_FOUND: {
    code: 'RECIPE_YIELD_PRODUCT_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'El producto de rendimiento no existe o no pertenece a la tienda',
  },
  RECIPE_COMPONENT_NOT_FOUND: {
    code: 'RECIPE_COMPONENT_NOT_FOUND',
    httpStatus: 404,
    devMessage:
      'El producto componente no existe o no pertenece a la tienda',
  },
  RECIPE_SELF_REFERENCE: {
    code: 'RECIPE_SELF_REFERENCE',
    httpStatus: 422,
    devMessage: 'Una receta no puede ser su propio componente',
  },
  RECIPE_CYCLE_DETECTED: {
    code: 'RECIPE_CYCLE_DETECTED',
    httpStatus: 422,
    devMessage:
      'La asignación generaría un ciclo en la jerarquía de sub-recetas',
  },
  RECIPE_ITEM_DUP: {
    code: 'RECIPE_ITEM_DUP',
    httpStatus: 409,
    devMessage:
      'Ya existe un componente con este producto en la receta',
  },
  RECIPE_ITEM_NOT_FOUND: {
    code: 'RECIPE_ITEM_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Componente de receta no encontrado',
  },
  RECIPE_ITEM_INVALID_QUANTITY: {
    code: 'RECIPE_ITEM_INVALID_QUANTITY',
    httpStatus: 422,
    devMessage:
      'La cantidad del sub-componente debe ser mayor a 0 (no se permite 0 ni nula)',
  },
  RECIPE_ACTIVATION_BLOCKED_INVALID_ITEMS: {
    code: 'RECIPE_ACTIVATION_BLOCKED_INVALID_ITEMS',
    httpStatus: 409,
    devMessage:
      'La receta no puede activarse porque tiene sub-componentes con cantidad invalida (0 o nula). Corregir antes de activar.',
  },
  /**
   * QUI-1054 — receta ACTIVA con 0 insumos. `PUT /:id/items` con `items: []`
   * (o borrar el último insumo) respondia 200 y dejaba la receta activa y
   * vacia: la resolucion por variante encuentra esa receta exacta, no cae a la
   * base, y el BOM vacio no descuenta inventario ni costo (venta silenciosa
   * sin consumo). Se rechaza el estado en vez de desactivar la receta en
   * silencio, para que el cliente decida.
   */
  RECIPE_ITEMS_REQUIRED: {
    code: 'RECIPE_ITEMS_REQUIRED',
    httpStatus: 422,
    devMessage:
      'Una receta activa no puede quedarse sin insumos: la venta dejaria de descontar inventario y costo. Agregar al menos un insumo o desactivar la receta.',
  },
  /**
   * `recipe_items` sólo tiene `component_product_id`: no hay columna de
   * variante. Un insumo con variantes hace que el consumo vaya a la fila BASE
   * del stock —la que en un producto con variantes está vacía—, así que la
   * producción descontaría de un saldo que no existe y el inventario real
   * quedaría intacto. En vez de agregar la columna (funcionalidad nueva), la
   * decisión de producto es que un insumo NO tiene variantes.
   */
  RECIPE_COMPONENT_HAS_VARIANTS: {
    code: 'RECIPE_COMPONENT_HAS_VARIANTS',
    httpStatus: 422,
    devMessage:
      'Un producto con variantes no puede usarse como insumo de una receta. Crea un producto simple por cada presentación que la receta consuma.',
  },
  /**
   * Cara opuesta del mismo invariante: bloquear sólo al agregar el insumo
   * dejaría abierta la puerta de crear la variante DESPUÉS, y el resultado
   * sería idéntico (consumo contra la fila base vacía) pero sin error visible.
   */
  PRODUCT_VARIANT_BLOCKED_IS_RECIPE_COMPONENT: {
    code: 'PRODUCT_VARIANT_BLOCKED_IS_RECIPE_COMPONENT',
    httpStatus: 422,
    devMessage:
      'Este producto se usa como insumo en una receta, así que no admite variantes. Quítalo de las recetas que lo consumen antes de variantizarlo.',
  },
  /**
   * QUI-432: in restaurants a combo's components are its kitchen recipe and
   * are edited only from Recetas (recipes permissions + restaurant gate), never
   * through `combo_items` on the product endpoints.
   */
  COMBO_ITEMS_MANAGED_BY_RECIPES: {
    code: 'COMBO_ITEMS_MANAGED_BY_RECIPES',
    httpStatus: 422,
    devMessage:
      'En restaurante los productos de un combo se arman desde Recetas: combo_items no se acepta en el producto.',
  },
  /** QUI-432: a combo can only include active products. */
  COMBO_COMPONENT_INACTIVE: {
    code: 'COMBO_COMPONENT_INACTIVE',
    httpStatus: 422,
    devMessage: 'Un producto incluido en el combo no está activo.',
  },
  /**
   * QUI-432: a component that requires serial numbers would be consumed by
   * automatic FIFO when the combo is sold, so it cannot be part of a combo.
   */
  COMBO_COMPONENT_REQUIRES_SERIAL: {
    code: 'COMBO_COMPONENT_REQUIRES_SERIAL',
    httpStatus: 422,
    devMessage:
      'Un producto que exige número de serie no puede incluirse en un combo.',
  },
  /**
   * Recetas por variante (yield variantizado): si el producto tiene variantes,
   * la receta EXIGE variante — nunca se crea sobre la base. Molde:
   * `RECIPE_COMPONENT_HAS_VARIANTS` (misma mitad del invariante, lado yield).
   */
  RECIPE_VARIANT_REQUIRED: {
    code: 'RECIPE_VARIANT_REQUIRED',
    httpStatus: 422,
    devMessage:
      'El producto tiene variantes: la receta debe indicar product_variant_id (nunca se crea sobre el producto base).',
  },
  /**
   * Variante ajena al producto: cubre los dos casos — producto SIN variantes
   * con `product_variant_id` informado, y variante que pertenece a OTRO
   * producto. En ambos, la variante no puede ser el yield de esta receta.
   */
  RECIPE_VARIANT_MISMATCH: {
    code: 'RECIPE_VARIANT_MISMATCH',
    httpStatus: 422,
    devMessage:
      'La variante no pertenece al producto de la receta (o el producto no tiene variantes).',
  },
  /**
   * Borrado DURO de receta bloqueado: hay tickets de cocina abiertos
   * (`pending` / `in_preparation` / `ready`) que referencian el par
   * (producto, variante) u órdenes de producción abiertas (`draft` /
   * `in_progress`) sobre esta receta. El borrado físico rompería el
   * historial de COGS/producción y dejaría tickets huérfanos: primero se
   * resuelven los tickets/órdenes y después se elimina. La vía normal
   * sigue siendo el soft-delete (`DELETE /:id` → `is_active=false`).
   */
  RECIPE_HAS_OPEN_TICKETS: {
    code: 'RECIPE_HAS_OPEN_TICKETS',
    httpStatus: 409,
    devMessage:
      'La receta no puede eliminarse definitivamente: tiene tickets de cocina u órdenes de producción abiertas',
  },

  // Production Orders (sub-recipe batch stock) — Restaurant Suite Fase C
  PRODUCTION_ORDER_NOT_FOUND: {
    code: 'PRODUCTION_ORDER_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Orden de producción no encontrada',
  },
  PRODUCTION_ORDER_INVALID_STATE: {
    code: 'PRODUCTION_ORDER_INVALID_STATE',
    httpStatus: 409,
    devMessage: 'Transición de estado inválida para la orden de producción',
  },
  // S19: "Iniciar"/"Finalizar" la tarjeta de una venta con todas sus órdenes
  // fallidas. `details.failed` trae el motivo de cada orden.
  PRODUCTION_SALE_MOVE_FAILED: {
    code: 'PRODUCTION_SALE_MOVE_FAILED',
    httpStatus: 409,
    devMessage: 'Ninguna orden de producción de la venta pudo avanzar',
  },
  PRODUCTION_ORDER_CONCURRENT_UPDATE: {
    code: 'PRODUCTION_ORDER_CONCURRENT_UPDATE',
    httpStatus: 409,
    devMessage:
      'La orden de producción cambió en otra operación; recarga e intenta de nuevo',
  },
  PRODUCTION_ORDER_PLANT_START_001: {
    code: 'PRODUCTION_ORDER_PLANT_START_001',
    httpStatus: 409,
    devMessage:
      'Esta orden es de Planta: libérala desde su detalle de Planta.',
  },
  // Sesión de producción del día (production_sessions).
  PRODUCTION_SESSION_NOT_FOUND: {
    code: 'PRODUCTION_SESSION_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Sesión de producción no encontrada',
  },
  PRODUCTION_SESSION_ALREADY_CLOSED: {
    code: 'PRODUCTION_SESSION_ALREADY_CLOSED',
    httpStatus: 409,
    devMessage: 'La sesión de producción ya está cerrada',
  },
  // Solo quien abrió la sesión (u owner/admin) puede cerrarla.
  PRODUCTION_SESSION_NOT_OWNER: {
    code: 'PRODUCTION_SESSION_NOT_OWNER',
    httpStatus: 403,
    devMessage: 'Solo quien abrió la sesión de producción (o un administrador) puede cerrarla',
  },
  // Sesión de producción del día (production_sessions). Sin sesión activa de
  // hoy no se inicia ni se produce una orden: es la regla, sin flag.
  PRODUCTION_SESSION_REQUIRED: {
    code: 'PRODUCTION_SESSION_REQUIRED',
    httpStatus: 409,
    devMessage:
      'No tienes una sesión de producción activa. Inicia tu sesión de producción del día para producir.',
  },
  // La sesión abierta es de un día de negocio anterior (quedó sin cerrar).
  PRODUCTION_SESSION_EXPIRED: {
    code: 'PRODUCTION_SESSION_EXPIRED',
    httpStatus: 409,
    devMessage:
      'Tu sesión de producción de un día anterior sigue abierta. Ciérrala e inicia la de hoy para producir.',
  },
  PRODUCTION_ORDER_RESTART_NOT_LINKED: {
    code: 'PRODUCTION_ORDER_RESTART_NOT_LINKED',
    httpStatus: 409,
    devMessage:
      'Solo se puede volver a iniciar una orden de producción cancelada que esté ligada a una venta',
  },
  PRODUCTION_ORDER_RESTART_SALE_CLOSED: {
    code: 'PRODUCTION_ORDER_RESTART_SALE_CLOSED',
    httpStatus: 409,
    devMessage:
      'La venta de esta orden de producción está cancelada, reembolsada o finalizada; no se puede volver a iniciar',
  },
  PRODUCTION_ORDER_RESTART_NO_LIVE_LINE: {
    code: 'PRODUCTION_ORDER_RESTART_NO_LIVE_LINE',
    httpStatus: 409,
    devMessage:
      'La venta ya no tiene una línea a producción vigente para esta orden; no se puede volver a iniciar',
  },
  MFG_ORDER_CONCURRENT_UPDATE: {
    code: 'MFG_ORDER_CONCURRENT_UPDATE',
    httpStatus: 409,
    devMessage:
      'La orden de producción cambió en otra operación; recarga e intenta de nuevo',
  },
  PRODUCTION_SITE_REQUIRED: {
    code: 'PRODUCTION_SITE_REQUIRED',
    httpStatus: 422,
    devMessage:
      'Elige dónde se produce: la tienda es restaurante y manufactura, y un producto producido por lote debe decir si va a Cocina o a Planta.',
  },
  PRODUCTION_SITE_PLANT_INVALID: {
    code: 'PRODUCTION_SITE_PLANT_INVALID',
    httpStatus: 422,
    devMessage: 'La planta elegida no existe en esta tienda.',
  },
  PRODUCTION_ORDER_NOT_BATCH: {
    code: 'PRODUCTION_ORDER_NOT_BATCH',
    httpStatus: 422,
    devMessage:
      'El producto no admite producción en lote (no es `prepared` o no tiene `is_batch_produced=true`)',
  },
  PRODUCTION_RECIPE_MISMATCH: {
    code: 'PRODUCTION_RECIPE_MISMATCH',
    httpStatus: 422,
    devMessage: 'La receta no pertenece al producto seleccionado',
  },
  PRODUCTION_RECIPE_INACTIVE: {
    code: 'PRODUCTION_RECIPE_INACTIVE',
    httpStatus: 422,
    devMessage: 'La receta está inactiva',
  },
  PRODUCTION_RECIPE_EMPTY: {
    code: 'PRODUCTION_RECIPE_EMPTY',
    httpStatus: 422,
    devMessage: 'La receta no tiene componentes para consumir',
  },
  PRODUCTION_INVALID_QTY: {
    code: 'PRODUCTION_INVALID_QTY',
    httpStatus: 422,
    devMessage: 'La cantidad producida debe ser mayor a 0',
  },
  PRODUCTION_QTY_NOT_YIELD_MULTIPLE: {
    code: 'PRODUCTION_QTY_NOT_YIELD_MULTIPLE',
    httpStatus: 422,
    devMessage:
      'La cantidad debe ser un múltiplo exacto de lo que rinde la receta (tandas completas)',
  },
  // ── Manufacturing (MVP) ────────────────────────────────────────────
  MFG_ORDER_NOT_FOUND: {
    code: 'MFG_ORDER_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Orden de producción de manufactura no encontrada',
  },
  MFG_ORDER_INVALID_STATE: {
    code: 'MFG_ORDER_INVALID_STATE',
    httpStatus: 409,
    devMessage: 'Transición de estado inválida para la orden de producción',
  },
  MFG_ORDER_NOT_EDITABLE: {
    code: 'MFG_ORDER_NOT_EDITABLE',
    httpStatus: 409,
    devMessage: 'Solo se puede editar una orden en borrador o liberada',
  },
  MFG_CANCEL_AFTER_PARTIAL: {
    code: 'MFG_CANCEL_AFTER_PARTIAL',
    httpStatus: 409,
    devMessage:
      'Una orden con producción parcial ya movió inventario y no puede cancelarse',
  },
  MFG_FORMULA_NOT_ACTIVE: {
    code: 'MFG_FORMULA_NOT_ACTIVE',
    httpStatus: 422,
    devMessage: 'La fórmula debe estar activa para crear una orden de producción',
  },
  MFG_QTY_EXCEEDS_REMAINING: {
    code: 'MFG_QTY_EXCEEDS_REMAINING',
    httpStatus: 422,
    devMessage: 'La cantidad producida excede lo pendiente de la orden',
  },
  MFG_INVALID_LOCATION: {
    code: 'MFG_INVALID_LOCATION',
    httpStatus: 422,
    devMessage: 'La bodega indicada no existe en la tienda',
  },
  MFG_BATCH_NUMBER_DUPLICATE: {
    code: 'MFG_BATCH_NUMBER_DUPLICATE',
    httpStatus: 409,
    devMessage: 'Ya existe un lote con ese número para el producto',
  },
  MFG_SEQUENCE_FAILED: {
    code: 'MFG_SEQUENCE_FAILED',
    httpStatus: 500,
    devMessage: 'No se pudo generar el consecutivo de la orden de producción',
  },
  // QUI-1013 — varias plantas de producción.
  MFG_PLANT_NOT_FOUND: {
    code: 'MFG_PLANT_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'La planta no existe en la tienda',
  },
  MFG_PLANT_INACTIVE: {
    code: 'MFG_PLANT_INACTIVE',
    httpStatus: 422,
    devMessage: 'La planta está desactivada: elige una planta activa',
  },
  MFG_PLANT_REQUIRED: {
    code: 'MFG_PLANT_REQUIRED',
    httpStatus: 422,
    devMessage: 'La tienda tiene varias plantas: elige en cuál se hace la orden',
  },
  MFG_PLANT_NAME_DUPLICATE: {
    code: 'MFG_PLANT_NAME_DUPLICATE',
    httpStatus: 409,
    devMessage: 'Ya existe una planta con ese nombre',
  },
  MFG_PLANT_CODE_DUPLICATE: {
    code: 'MFG_PLANT_CODE_DUPLICATE',
    httpStatus: 409,
    devMessage: 'Ya existe una planta con ese código',
  },
  MFG_PLANT_INVALID_PRODUCT: {
    code: 'MFG_PLANT_INVALID_PRODUCT',
    httpStatus: 422,
    devMessage: 'Uno de los productos elegidos no se produce en esta tienda',
  },
  MFG_PLANT_INVALID_MANAGER: {
    code: 'MFG_PLANT_INVALID_MANAGER',
    httpStatus: 422,
    devMessage: 'El responsable debe ser un usuario activo del equipo de la tienda',
  },
  MFG_PLANT_HAS_OPEN_ORDERS: {
    code: 'MFG_PLANT_HAS_OPEN_ORDERS',
    httpStatus: 409,
    devMessage:
      'La planta tiene órdenes de producción abiertas: termínalas, cancélalas o muévelas a otra planta antes de desactivarla',
  },
  MFG_PLANT_DEFAULT_LOCKED: {
    code: 'MFG_PLANT_DEFAULT_LOCKED',
    httpStatus: 409,
    devMessage:
      'Es la planta por defecto: marca otra planta como «Planta por defecto» antes de desactivarla',
  },
  // QUI-1013 fase 2 — personas con acceso a una planta.
  MFG_PLANT_ACCESS_DENIED: {
    code: 'MFG_PLANT_ACCESS_DENIED',
    httpStatus: 403,
    devMessage: 'No tienes acceso a esta planta: pide que te asignen a ella',
  },
  // QUI-1013 r1 — solo dueño/administrador asignan personas a una planta.
  MFG_PLANT_USERS_FORBIDDEN: {
    code: 'MFG_PLANT_USERS_FORBIDDEN',
    httpStatus: 403,
    devMessage: 'Solo el dueño o un administrador pueden asignar personas a una planta',
  },
  MFG_PLANT_INVALID_USER: {
    code: 'MFG_PLANT_INVALID_USER',
    httpStatus: 422,
    devMessage: 'Solo puedes dar acceso a la planta a usuarios activos del equipo de la tienda',
  },

  // ── Kitchen Fire (Restaurant Suite Fase D) ─────────────────────────
  KITCHEN_FIRE_ORDER_NOT_FOUND: {
    code: 'KITCHEN_FIRE_ORDER_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Orden no encontrada para enviar a cocina',
  },
  KITCHEN_FIRE_ITEM_NOT_FOUND: {
    code: 'KITCHEN_FIRE_ITEM_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Item de orden no encontrado o no pertenece a la orden',
  },
  KITCHEN_FIRE_NO_ITEMS: {
    code: 'KITCHEN_FIRE_NO_ITEMS',
    httpStatus: 422,
    devMessage: 'Debe proporcionar al menos un order_item_id para enviar a cocina',
  },
  KITCHEN_FIRE_ALL_ALREADY_CONSUMED: {
    code: 'KITCHEN_FIRE_ALL_ALREADY_CONSUMED',
    httpStatus: 409,
    devMessage: 'Este plato ya se envió a cocina',
  },
  KITCHEN_FIRE_NOT_ELIGIBLE_001: {
    code: 'KITCHEN_FIRE_NOT_ELIGIBLE_001',
    httpStatus: 409,
    devMessage: 'La orden o uno de sus items no es elegible para enviar a cocina',
  },
  // QUI-651 — el fire rutea cada item a su estacion y cae en el KDS por defecto
  // cuando el plato no declara uno. Sin KDS por defecto no hay a donde rutear:
  // se falla fuerte en vez de mandar el ticket a un tablero que nadie mira.
  KITCHEN_FIRE_NO_DEFAULT_KDS: {
    code: 'KITCHEN_FIRE_NO_DEFAULT_KDS',
    httpStatus: 422,
    devMessage:
      'La tienda no tiene un KDS por defecto activo al cual rutear el ticket',
  },
  // QUI-762 — el reenvio de un plato a cocina solo aplica a items que ya
  // fueron consumidos (inventory_consumed_at_fire=true). Si el item no
  // tiene la bandera, el camino correcto es el fire normal (no el
  // resend), porque disparar resend sobre un item sin consumir lo
  // crearia con cero consumo y dejaria el flag apagado, rompiendo la
  // invariante anti-doble-descuento del pago. Ademas, no se reenvian
  // items ya entregados (kitchen_ticket_item.status='delivered').
  KITCHEN_FIRE_NOT_RESENDABLE: {
    code: 'KITCHEN_FIRE_NOT_RESENDABLE',
    httpStatus: 422,
    devMessage:
      'El item no es elegible para reenvio: o no fue consumido al disparar, ' +
      'o la orden esta cancelada o devuelta, o el item ya fue entregado. ' +
      'Si nunca se disparo a cocina, use el fire normal en lugar de reenviar.',
  },
  // QUI-655 — el cliente no puede excluir un producto arbitrario del consumo:
  // el componente tiene que pertenecer al BOM explotado de ESE plato, o el
  // consumo dejaría de reflejar la receta y el costeo se volvería inauditable.
  KITCHEN_FIRE_EXCLUSION_NOT_IN_BOM: {
    code: 'KITCHEN_FIRE_EXCLUSION_NOT_IN_BOM',
    httpStatus: 422,
    devMessage:
      'El componente excluido no pertenece a la receta explotada de ese plato',
  },
  // CP-POLLO-ARABE-727 A.6 (ERR-15) — la variante vendida se estampa en
  // `kitchen_ticket_items`, así que el fire no puede aceptar una variante que no
  // pertenezca al producto de la línea. Estampar una variante ajena dejaría el
  // inventario descuadrado y el ticket mostraría lo que no se vendió.
  PRODUCT_VARIANT_MISMATCH: {
    code: 'PRODUCT_VARIANT_MISMATCH',
    httpStatus: 422,
    devMessage:
      'La variante declarada no pertenece al producto de la línea de orden',
  },
  // CP-POLLO-ARABE-727 (ERR-07) — hermano de ERR-15 y complemento suyo:
  // `PRODUCT_VARIANT_MISMATCH` cubre "variante ajena", nunca "falta variante".
  // Un `prepared` con variantes vendido SIN variante entra al ticket de cocina
  // como el producto base ("Pollo" cuando el cliente pidió "Pollo Picante") y
  // descuenta inventario contra la fila base. Es el invariante que DB-14
  // verifica en base de datos; esta es su defensa de escritura.
  PRODUCT_VARIANT_REQUIRED: {
    code: 'PRODUCT_VARIANT_REQUIRED',
    httpStatus: 422,
    devMessage:
      'El producto preparado tiene variantes y la línea no declara ninguna',
  },
  // ── KDS: estaciones de preparación (QUI-651) ────────────────────────
  KDS_NOT_FOUND: {
    code: 'KDS_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Estación de cocina no encontrada',
  },
  KDS_DUP_CODE: {
    code: 'KDS_DUP_CODE',
    httpStatus: 409,
    devMessage: 'Ya existe una estación de cocina con ese código',
  },
  // El fire rutea con `products.kds_id ?? <default>`, así que degradar o
  // desactivar el default dejaría a la tienda sin destino para sus tickets.
  KDS_DEFAULT_PROTECTED: {
    code: 'KDS_DEFAULT_PROTECTED',
    httpStatus: 409,
    devMessage:
      'No se puede desactivar ni degradar la estación por defecto sin promover otra antes',
  },
  KDS_DEFAULT_MUST_BE_ACTIVE: {
    code: 'KDS_DEFAULT_MUST_BE_ACTIVE',
    httpStatus: 422,
    devMessage:
      'La estación por defecto debe estar activa: el fire filtra por is_active',
  },
  KDS_HAS_OPEN_SESSION: {
    code: 'KDS_HAS_OPEN_SESSION',
    httpStatus: 409,
    devMessage:
      'La estación tiene una sesión abierta: ciérrala antes de desactivarla',
  },
  // El borrado FÍSICO (`DELETE /store/kds/:id?hard=true`) no arrastra
  // historial: `kitchen_tickets.kds_id` es NOT NULL con FK RESTRICT y las
  // sesiones son auditoría de turnos. Con sesiones o tickets, 409 y vía
  // normal (baja lógica). Sin historial sí se puede borrar la fila.
  KDS_HAS_HISTORY: {
    code: 'KDS_HAS_HISTORY',
    httpStatus: 409,
    devMessage:
      'La estación tiene historial (sesiones o tickets de cocina): desactívala en lugar de eliminarla',
  },
  // `products.kds_id` es SET NULL, así que la DB dejaría borrar — pero
  // dejaría platos huérfanos de tablero que caerían al default en el fire.
  // 409 con conteo para que el operador reasigne antes de reintentar.
  KDS_HAS_PRODUCTS: {
    code: 'KDS_HAS_PRODUCTS',
    httpStatus: 409,
    devMessage:
      'La estación tiene productos asignados: reasígnalos a otra estación antes de eliminarla',
  },
  // QUI-1272 — voz del KDS. Códigos propios y no `SUBSCRIPTION_005/006`: esos
  // abren el modal de planes del panel, y un aviso automático nunca debe tapar
  // el tablero de cocina.
  KDS_VOICE_DISABLED: {
    code: 'KDS_VOICE_DISABLED',
    httpStatus: 409,
    devMessage: 'La voz del KDS está apagada en la configuración de la tienda',
  },
  KDS_VOICE_NOT_IN_PLAN: {
    code: 'KDS_VOICE_NOT_IN_PLAN',
    httpStatus: 403,
    devMessage: 'El plan de la tienda no incluye voz con IA',
  },
  KDS_VOICE_QUOTA_EXHAUSTED: {
    code: 'KDS_VOICE_QUOTA_EXHAUSTED',
    httpStatus: 429,
    devMessage: 'La tienda se quedó sin saldo de IA para la voz',
  },
  KDS_VOICE_UNAVAILABLE: {
    code: 'KDS_VOICE_UNAVAILABLE',
    httpStatus: 503,
    devMessage: 'No se pudo generar la voz en este momento',
  },
  KDS_SESSION_NOT_FOUND: {
    code: 'KDS_SESSION_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Sesión de estación no encontrada',
  },
  // La sesión RECLAMA la estación. El índice único parcial
  // `kds_sessions_one_open_per_kds` es la garantía real; este código traduce su
  // P2002 para que dos operadores concurrentes reciban un mensaje legible.
  KDS_SESSION_ALREADY_OPEN: {
    code: 'KDS_SESSION_ALREADY_OPEN',
    httpStatus: 409,
    devMessage: 'La estación ya tiene una sesión abierta',
  },
  KDS_SESSION_ALREADY_CLOSED: {
    code: 'KDS_SESSION_ALREADY_CLOSED',
    httpStatus: 409,
    devMessage: 'La sesión de estación ya está cerrada',
  },
  // QUI-XXX — turno abierto por otro operador y todavía "fresco" (<5min desde
  // `last_seen_at`). El caller no es el dueño ni tiene rol privilegiado
  // (owner/admin/super_admin). La acción que disparó el chequeo es de
  // SOLO LECTURA para ese caller hasta que el dueño libere el turno,
  // expire por inactividad, o un admin tome el control.
  KDS_STATION_LOCKED: {
    code: 'KDS_STATION_LOCKED',
    httpStatus: 403,
    devMessage:
      'Otro operador tiene esta estación. Pídele que cierre su turno o solicita a un administrador que tome la estación.',
  },
  /** @deprecated Sin lanzadores; usar ORDER_ITEM_NOT_DELIVERABLE para la entrega por ítem. */
  TABLE_SESSION_ITEM_NOT_DELIVERABLE: {
    code: 'TABLE_SESSION_ITEM_NOT_DELIVERABLE',
    httpStatus: 409,
    devMessage:
      'El plato preparado debe estar listo en cocina antes de marcarse entregado',
  },
  // T9 / QUI-652 — variante de la regla para orden-scope (POS, take-away,
  // domicilio). Misma semantica: `item_type='prepared'` exige cocina en
  // 'ready'; cualquier otro tipo se entrega directo. La forma del codigo
  // cambia porque ya no estamos en una sesion de mesa; el mensaje al
  // cliente sigue diciendo QUE plato y en QUE estado de cocina esta.
  ORDER_ITEM_NOT_DELIVERABLE: {
    code: 'ORDER_ITEM_NOT_DELIVERABLE',
    httpStatus: 409,
    devMessage:
      'El plato preparado debe estar listo en cocina antes de marcarse entregado',
  },
  // QUI-1458 — «Deshacer» al agregar, con «Entregas automáticas».
  ORDER_ITEM_UNDO_UNAVAILABLE: {
    code: 'ORDER_ITEM_UNDO_UNAVAILABLE',
    httpStatus: 409,
    devMessage:
      'Ya no se puede deshacer. Si fue un error, cancela el producto desde la cuenta.',
  },
  // 1060 paso 1 — un ítem con `delivered_at` es un hecho de servicio
  // consumado: la cancelación normal lo rechaza (409, sin mutar nada) y
  // solo la reversa explícita (`cancel-delivered`, con motivo + destino)
  // puede tocarlo.
  ITEM_ALREADY_DELIVERED: {
    code: 'ITEM_ALREADY_DELIVERED',
    httpStatus: 409,
    devMessage:
      'El ítem ya fue entregado; no se puede cancelar por esta vía (usar la reversa de entrega)',
  },
  KITCHEN_FIRE_NO_RECIPE: {
    code: 'KITCHEN_FIRE_NO_RECIPE',
    httpStatus: 422,
    devMessage: 'El producto preparado no tiene una receta activa asociada',
  },
  KITCHEN_FIRE_RECIPE_INACTIVE: {
    code: 'KITCHEN_FIRE_RECIPE_INACTIVE',
    httpStatus: 422,
    devMessage: 'La receta asociada al producto está inactiva',
  },
  // Plan KDS fire-flows: el endpoint de fire selectivo (POST /store/kitchen-fire)
  // se gatea a tiendas con industria 'restaurant'. Esta tienda no la tiene.
  RESTAURANT_NOT_ENABLED: {
    code: 'RESTAURANT_NOT_ENABLED',
    httpStatus: 422,
    devMessage:
      'Esta tienda no tiene habilitada la industria restaurant; el envio a cocina (KDS) no esta disponible',
  },
  // ── Tables & Table Sessions (Restaurant Suite Fase E) ─────────
  TABLE_NOT_FOUND: {
    code: 'TABLE_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Mesa no encontrada',
  },
  TABLE_DUP_NAME: {
    code: 'TABLE_DUP_NAME',
    httpStatus: 409,
    devMessage: 'Ya existe una mesa con ese nombre en la tienda',
  },
  TABLES_CHANGED_001: {
    code: 'TABLES_CHANGED_001',
    httpStatus: 409,
    devMessage:
      'Las mesas de la tienda acaban de cambiar. Revisa y vuelve a intentarlo.',
  },
  TABLE_INVALID_STATUS: {
    code: 'TABLE_INVALID_STATUS',
    httpStatus: 409,
    devMessage:
      'Estado de mesa no válido para la operación solicitada',
  },
  TABLE_SESSION_NOT_FOUND: {
    code: 'TABLE_SESSION_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Sesión de mesa no encontrada',
  },
  TABLE_SESSION_ALREADY_OPEN: {
    code: 'TABLE_SESSION_ALREADY_OPEN',
    httpStatus: 409,
    devMessage: 'La mesa ya tiene una sesión abierta',
  },
  // B.5 / ERR-39 — aviso de una apertura exitosa, nunca se lanza como excepción.
  TABLE_REOPENED_FROM_CLEANING_001: {
    code: 'TABLE_REOPENED_FROM_CLEANING_001',
    httpStatus: 200,
    devMessage: 'La mesa estaba en limpieza antes de abrir la cuenta',
  },
  TABLE_SESSION_CLOSED: {
    code: 'TABLE_SESSION_CLOSED',
    httpStatus: 409,
    devMessage:
      'La sesión de mesa está cerrada; no se pueden agregar más items',
  },
  // QUI-1313 — la tienda no permite cerrar ni liberar una mesa con saldo por
  // cobrar (`restaurant.block_close_without_payment`). El mensaje lleva cuánto falta.
  TABLE_SESSION_UNPAID_BALANCE: {
    code: 'TABLE_SESSION_UNPAID_BALANCE',
    httpStatus: 409,
    devMessage: 'La cuenta de la mesa tiene saldo por cobrar',
  },
  // QUI-1032 — dos meseros guardando la misma nota: la segunda escritura
  // choca contra la versión que leyó y se rechaza en vez de pisar en silencio.
  TABLE_SESSION_NOTES_CONFLICT: {
    code: 'TABLE_SESSION_NOTES_CONFLICT',
    httpStatus: 409,
    devMessage:
      'Otro usuario guardó las notas de esta mesa; recarga antes de volver a guardar',
  },
  TABLE_SESSION_ORDER_NOT_DRAFT: {
    code: 'TABLE_SESSION_ORDER_NOT_DRAFT',
    httpStatus: 409,
    devMessage:
      'La orden asociada a la sesión no está en estado draft',
  },
  TABLE_SESSION_ADD_ITEMS_INVALID: {
    code: 'TABLE_SESSION_ADD_ITEMS_INVALID',
    httpStatus: 422,
    devMessage:
      'Items inválidos para agregar a la sesión de mesa',
  },
  TABLE_SESSION_CUSTOMER_REQUIRED: {
    code: 'TABLE_SESSION_CUSTOMER_REQUIRED',
    httpStatus: 409,
    devMessage:
      'Customer is required to open a table when anonymous sales are disabled',
  },
  TABLE_SESSION_ITEM_NOT_REMOVABLE: {
    code: 'TABLE_SESSION_ITEM_NOT_REMOVABLE',
    httpStatus: 409,
    devMessage:
      'Cannot remove an item already being prepared in the kitchen',
  },
  ORD_ITEM_CANCEL_PAID_001: {
    code: 'ORD_ITEM_CANCEL_PAID_001',
    httpStatus: 409,
    devMessage: 'Esta orden ya fue cobrada. Usa Reembolso para devolver un plato.',
  },
  // QUI-1440 — lo pagado supera el total que quedaría: la persona elige qué
  // pasa con el sobrante (`details.surplus`) y vuelve a confirmar.
  ORD_ITEM_CANCEL_SURPLUS_001: {
    code: 'ORD_ITEM_CANCEL_SURPLUS_001',
    httpStatus: 409,
    devMessage:
      'Al cancelar queda un sobrante: elige si se devuelve o queda a favor del cliente.',
  },
  // QUI-1440 — el cupón de la mesa ya no cumple sus condiciones sin ese producto:
  // no se quita sin que la persona lo acepte (`accept_coupon_loss`).
  ORD_ITEM_CANCEL_COUPON_001: {
    code: 'ORD_ITEM_CANCEL_COUPON_001',
    httpStatus: 409,
    devMessage:
      'Sin este producto el cupón de la cuenta deja de aplicar: los demás productos pierden ese descuento. Confirma para cancelar de todas formas.',
  },
  // QUI-1440 — un producto que ya se entregó lo cancela quien tiene el permiso,
  // aunque su entrega se haya deshecho en cocina.
  ORD_ITEM_CANCEL_DELIVERED_PERM_001: {
    code: 'ORD_ITEM_CANCEL_DELIVERED_PERM_001',
    httpStatus: 403,
    devMessage: 'Este producto ya se había entregado: lo cancela un encargado.',
  },
  // QUI-1210 — el saldo, las cuotas y la CxC de un crédito no siguen al total
  // recalculado: con un abono, el ítem no se cancela.
  ORD_ITEM_CANCEL_CREDIT_PAID_001: {
    code: 'ORD_ITEM_CANCEL_CREDIT_PAID_001',
    httpStatus: 409,
    devMessage:
      'No se puede cancelar un ítem de una venta a crédito que ya tiene abonos: el saldo y las cuotas no se ajustarían. Si el ítem ya se entregó, termina la entrega de la orden y usa Reembolso. Si no, y algún abono se recibió en Cuentas por Cobrar, cancela la orden; si todos se cobraron en la orden, cobra el saldo y reembolsa el ítem.',
  },
  // QUI-1333 — cancelación parcial (N de Q unidades) que la línea no admite.
  ORD_ITEM_PARTIAL_CANCEL_001: {
    code: 'ORD_ITEM_PARTIAL_CANCEL_001',
    httpStatus: 409,
    devMessage:
      'Este ítem no admite cancelar solo una parte de sus unidades: cancélalo completo y vuelve a agregar las que sí van.',
  },
  // QUI-1333 — la cantidad a cancelar de una parcial no es válida para la línea.
  ORD_ITEM_PARTIAL_CANCEL_QTY_001: {
    code: 'ORD_ITEM_PARTIAL_CANCEL_QTY_001',
    httpStatus: 400,
    devMessage:
      'La cantidad a cancelar no es válida para este ítem. Actualiza la orden y vuelve a elegir cuántas unidades cancelar.',
  },
  // QUI-1259 — misma regla al editar los productos de una orden creada o en borrador.
  ORD_EDIT_CREDIT_PAID_001: {
    code: 'ORD_EDIT_CREDIT_PAID_001',
    httpStatus: 409,
    devMessage:
      'No se pueden editar los productos de una venta a crédito que ya tiene abonos: el saldo y las cuotas no se ajustarían. Si el cliente lleva algo más, regístralo en una venta nueva.',
  },
  // QUI-1210 — reembolso de una orden todavía no entregada.
  REFUND_PRE_DELIVERY_NOT_FULLY_PAID_001: {
    code: 'REFUND_PRE_DELIVERY_NOT_FULLY_PAID_001',
    httpStatus: 409,
    devMessage:
      'La orden todavía no está pagada por completo: cobra el saldo pendiente y luego reembolsa el ítem (si no es una venta a crédito y lo abonado cabe en lo que queda, también puedes cancelarlo).',
  },
  REFUND_PRE_DELIVERY_GATEWAY_001: {
    code: 'REFUND_PRE_DELIVERY_GATEWAY_001',
    httpStatus: 409,
    devMessage:
      'Un ítem que todavía no se ha entregado se reembolsa por un método directo (efectivo, transferencia o saldo a favor): la reversa por la pasarela puede fallar y el ítem quedaría cancelado sin devolver el dinero.',
  },
  // QUI-1210 — la baja de un ítem sin entregar nunca se recorta a 0.
  REFUND_WRITE_OFF_STOCK_001: {
    code: 'REFUND_WRITE_OFF_STOCK_001',
    httpStatus: 409,
    devMessage:
      'No hay existencias suficientes para dar de baja este ítem en la bodega donde está apartado. Revisa el inventario de esa bodega o reembólsalo con «Reabastecer».',
  },
  REFUND_PRE_DELIVERY_PARTIAL_LINE_001: {
    code: 'REFUND_PRE_DELIVERY_PARTIAL_LINE_001',
    httpStatus: 400,
    devMessage:
      'Un ítem que todavía no se ha entregado se reembolsa completo: reembolsa todas sus unidades.',
  },
  ORD_ITEM_NOTES_NOT_FOUND_001: {
    code: 'ORD_ITEM_NOTES_NOT_FOUND_001',
    httpStatus: 404,
    devMessage: 'Order item not found on this order',
  },
  ORD_ITEM_NOTES_CANCELLED_001: {
    code: 'ORD_ITEM_NOTES_CANCELLED_001',
    httpStatus: 409,
    devMessage: 'Cannot edit the notes of a cancelled order item',
  },
  ORD_ITEM_CANCEL_STATE_001: {
    code: 'ORD_ITEM_CANCEL_STATE_001',
    httpStatus: 409,
    devMessage: 'No se puede cancelar un plato de una orden en estado terminal.',
  },
  TABLE_GUEST_COUNT_EXCEEDS_CAPACITY: {
    code: 'TABLE_GUEST_COUNT_EXCEEDS_CAPACITY',
    httpStatus: 422,
    devMessage:
      'El número de comensales excede la capacidad de la mesa',
  },
  // QUI-704 — second charge attempt on the same table session recalculates
  // the order total (including already-paid items) when applyPosPaymentToTableSession
  // is called twice because the session is no longer auto-closed on payment.
  // Block the second attempt with 409 so the operator can't accidentally
  // double-bill the customer.
  POS_TABLE_SESSION_ALREADY_CHARGED: {
    code: 'POS_TABLE_SESSION_ALREADY_CHARGED',
    httpStatus: 409,
    devMessage:
      'La sesión de mesa ya fue cobrada; no se puede cobrar dos veces',
  },
  // QUI-1343 — what the staff saw is no longer what the check owes.
  POS_TABLE_BALANCE_CHANGED_001: {
    code: 'POS_TABLE_BALANCE_CHANGED_001',
    httpStatus: 409,
    devMessage: 'El saldo de la cuenta cambió. Revisa cuánto falta por cobrar',
  },
  // QUI-1435 — lo que mostraba la caja no es lo que vale la venta nueva.
  POS_SALE_TOTAL_CHANGED_001: {
    code: 'POS_SALE_TOTAL_CHANGED_001',
    httpStatus: 409,
    devMessage: 'El total de la venta cambió. Revísalo y vuelve a cobrar',
  },
  POS_TABLE_CHARGE_IN_PROGRESS_001: {
    code: 'POS_TABLE_CHARGE_IN_PROGRESS_001',
    httpStatus: 409,
    devMessage:
      'Esta cuenta se está cobrando en otro equipo. Espera un momento y vuelve a intentar',
  },
  // QUI-1351 — confirmar un pago pendiente de mesa es de quien maneja caja.
  POS_TABLE_PAYMENT_CONFIRM_FORBIDDEN_001: {
    code: 'POS_TABLE_PAYMENT_CONFIRM_FORBIDDEN_001',
    httpStatus: 403,
    devMessage:
      'Solo quien maneja la caja puede confirmar este pago. Pídele a caja que lo confirme.',
  },
  POS_TABLE_SESSION_PROJECTION_FAILED_001: {
    code: 'POS_TABLE_SESSION_PROJECTION_FAILED_001',
    httpStatus: 409,
    devMessage:
      'La orden tiene sesiones de mesa, pero ninguna permanece abierta para proyectar el cobro',
  },
  // ── Split Order (Restaurant Suite Fase E) ────────────────────
  SPLIT_ORDER_NOT_FOUND: {
    code: 'SPLIT_ORDER_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Orden a dividir no encontrada',
  },
  SPLIT_ORDER_NOT_DRAFT: {
    code: 'SPLIT_ORDER_NOT_DRAFT',
    httpStatus: 409,
    devMessage:
      'Solo se pueden dividir órdenes en estado draft (cuenta abierta)',
  },
  SPLIT_ORDER_EMPTY: {
    code: 'SPLIT_ORDER_EMPTY',
    httpStatus: 422,
    devMessage: 'La orden no tiene items para dividir',
  },
  SPLIT_ORDER_ITEMS_MISSING: {
    code: 'SPLIT_ORDER_ITEMS_MISSING',
    httpStatus: 422,
    devMessage:
      'Los grupos de items para dividir deben cubrir todos los items de la orden (sin solapamientos)',
  },
  SPLIT_ORDER_INVALID_NSPLITS: {
    code: 'SPLIT_ORDER_INVALID_NSPLITS',
    httpStatus: 422,
    devMessage: 'El número de partes para dividir debe ser >= 2',
  },
  // ── KDS (Restaurant Suite Fase F) ──────────────────────────────
  KITCHEN_TICKET_NOT_FOUND: {
    code: 'KITCHEN_TICKET_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Ticket de cocina no encontrado',
  },
  KITCHEN_TICKET_INVALID_STATE: {
    code: 'KITCHEN_TICKET_INVALID_STATE',
    httpStatus: 409,
    devMessage: 'Transición de estado del ticket no permitida',
  },
  // QUI-1327 — otra pantalla canceló o entregó el plato mientras cocina lo tocaba.
  KITCHEN_TICKET_ITEM_CHANGED: {
    code: 'KITCHEN_TICKET_ITEM_CHANGED',
    httpStatus: 409,
    devMessage: 'El plato cambió de estado. Actualiza cocina',
  },
  // Ya no se lanza (QUI-1505): qué entrega la cocina lo decide su pantalla. Se
  // conserva para las pantallas abiertas con una versión anterior.
  KITCHEN_TICKET_NOT_TAKEAWAY: {
    code: 'KITCHEN_TICKET_NOT_TAKEAWAY',
    httpStatus: 422,
    devMessage:
      'Este ticket incluye platos de mesa. Entrégalos desde la mesa, no desde cocina.',
  },
  // Restaurant Suite — Fase K audit jun-2026: explicit operator-friendly
  // codes for the common invalid transitions surfaced by the table-session
  // panel ("Marcar entregado" cuando el plato aún está pendiente) and the
  // KDS board (cualquier click sobre un ticket terminal). Each carries the
  // current state in `details.from` and the attempted transition in
  // `details.to`, plus a Spanish `hint` for UX. Frontend maps the codes to
  // specific toasts via error-messages.ts.
  KITCHEN_TICKET_NOT_READY: {
    code: 'KITCHEN_TICKET_NOT_READY',
    httpStatus: 409,
    devMessage:
      'No se puede marcar como entregado: el plato aún está pendiente o en preparación en cocina',
  },
  KITCHEN_TICKET_ALREADY_DELIVERED: {
    code: 'KITCHEN_TICKET_ALREADY_DELIVERED',
    httpStatus: 409,
    devMessage: 'Este plato ya fue marcado como entregado',
  },
  KITCHEN_TICKET_ALREADY_CANCELLED: {
    code: 'KITCHEN_TICKET_ALREADY_CANCELLED',
    httpStatus: 409,
    devMessage: 'Este plato ya fue cancelado en cocina',
  },
  // QUI-761 — el ticket venció al cerrar el día de negocio sin entregarse
  // (estado terminal `expired`); ninguna transición de cocina lo reabre.
  KITCHEN_TICKET_EXPIRED: {
    code: 'KITCHEN_TICKET_EXPIRED',
    httpStatus: 409,
    devMessage: 'Este plato venció al cerrar el día de negocio y ya no admite cambios en cocina',
  },
  KITCHEN_TICKET_ALREADY_IN_PREPARATION: {
    code: 'KITCHEN_TICKET_ALREADY_IN_PREPARATION',
    httpStatus: 409,
    devMessage: 'El ticket ya está en preparación',
  },
  KITCHEN_TICKET_ALREADY_READY: {
    code: 'KITCHEN_TICKET_ALREADY_READY',
    httpStatus: 409,
    devMessage: 'El ticket ya está listo para entregar',
  },
  // Restaurant Suite — reversa de estado del ticket (KDS "un paso atrás"):
  // el ticket ya está en su estado inicial (`pending`) y no existe un
  // estado previo al que retroceder.
  KITCHEN_TICKET_CANNOT_REVERT: {
    code: 'KITCHEN_TICKET_CANNOT_REVERT',
    httpStatus: 409,
    devMessage: 'El ticket está en su estado inicial y no se puede revertir.',
  },
  // Restaurant Suite — reversa de estado del ticket: revertir un ticket
  // terminal (delivered/cancelled) implicaría revertir la entrega de la
  // orden asociada, pero la orden ya está finalizada/reembolsada y no
  // admite esa reversa.
  KITCHEN_TICKET_REVERT_ORDER_FINISHED: {
    code: 'KITCHEN_TICKET_REVERT_ORDER_FINISHED',
    httpStatus: 409,
    devMessage: 'La orden ya está finalizada; no se puede revertir la entrega del ticket.',
  },
  KITCHEN_TICKET_STREAM_NO_CONTEXT: {
    code: 'KITCHEN_TICKET_STREAM_NO_CONTEXT',
    httpStatus: 400,
    devMessage: 'No hay contexto de tienda para abrir el stream KDS',
  },
  // Restaurant Suite — F2-guard: una orden NUNCA puede pasar a `finished`
  // si tiene `kitchen_ticket_items` sin entregar (status NOT IN
  // ('delivered','cancelled')). Se lanza solo en el cierre MANUAL
  // (`confirmDelivery`); los flujos automáticos (pago a crédito, perdón de
  // cuota, pago POS, job de auto-finish) NO lanzan: simplemente no
  // finalizan la orden y la dejan para cuando la cocina entregue.
  ORDER_HAS_PENDING_KITCHEN_ITEMS: {
    code: 'ORDER_HAS_PENDING_KITCHEN_ITEMS',
    httpStatus: 422,
    devMessage:
      'No se puede finalizar la orden: tiene platos en cocina sin entregar.',
  },
  // ── Menus / Carta (Restaurant Suite Fase G) ────────────────────────────
  MENU_NOT_FOUND: {
    code: 'MENU_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Menú no encontrado en la tienda',
  },
  MENU_DUP_NAME: {
    code: 'MENU_DUP_NAME',
    httpStatus: 409,
    devMessage: 'Ya existe un menú con ese nombre en la tienda',
  },
  MENU_SECTION_NOT_FOUND: {
    code: 'MENU_SECTION_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Sección de menú no encontrada',
  },
  MENU_SECTION_DUP_NAME: {
    code: 'MENU_SECTION_DUP_NAME',
    httpStatus: 409,
    devMessage: 'Ya existe una sección con ese nombre en el menú',
  },
  MENU_SECTION_ITEM_NOT_FOUND: {
    code: 'MENU_SECTION_ITEM_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Producto de la sección de menú no encontrado',
  },
  MENU_SECTION_ITEM_DUP: {
    code: 'MENU_SECTION_ITEM_DUP',
    httpStatus: 409,
    devMessage: 'El producto ya está agregado a la sección',
  },
  MENU_AVAILABILITY_NOT_FOUND: {
    code: 'MENU_AVAILABILITY_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'Ventana de disponibilidad no encontrada',
  },
  MENU_AVAILABILITY_INVALID_TIME: {
    code: 'MENU_AVAILABILITY_INVALID_TIME',
    httpStatus: 422,
    devMessage:
      'Ventana de disponibilidad con horas inválidas (formato HH:mm, fin > inicio)',
  },
  MENU_AVAILABILITY_INVALID_TARGET: {
    code: 'MENU_AVAILABILITY_INVALID_TARGET',
    httpStatus: 422,
    devMessage:
      'La ventana de disponibilidad debe estar asociada a un menú o a una sección, pero no a ambos ni a ninguno',
  },
  MENU_PRODUCT_NOT_SELLABLE: {
    code: 'MENU_PRODUCT_NOT_SELLABLE',
    httpStatus: 422,
    devMessage:
      'El producto no es vendible (is_sellable=false) y no puede agregarse a la carta',
  },
  MENU_ITEM_NOT_AVAILABLE_NOW: {
    code: 'MENU_ITEM_NOT_AVAILABLE_NOW',
    httpStatus: 422,
    devMessage:
      'El producto pertenece a una carta con horario y no está disponible en este momento',
  },

  // Caja registradora — transiciones de configuración (QUI-560).
  // 409 y no 403: el usuario SÍ tiene permiso para configurar su tienda; lo que
  // falta es que el sistema esté en un estado que admita la acción. No es "no
  // puedes", es "no ahora".
  CASH_REGISTER_DISABLE_001: {
    code: 'CASH_REGISTER_DISABLE_001',
    httpStatus: 409,
    devMessage:
      'Cannot disable the cash register module while the store has open cash register sessions',
  },

  // Caja registradora — desactivar y volver a activar una caja (QUI-1509).
  CASH_REGISTER_OPEN_SESSION_001: {
    code: 'CASH_REGISTER_OPEN_SESSION_001',
    httpStatus: 409,
    devMessage: 'Cannot deactivate a cash register with an open session',
  },
  CASH_REGISTER_CODE_INACTIVE_001: {
    code: 'CASH_REGISTER_CODE_INACTIVE_001',
    httpStatus: 409,
    devMessage: 'The code belongs to a deactivated cash register of the store',
  },

  // Caja registradora — cierre contra un esperado rancio (QUI-572).
  // 409 y no 422: el payload es válido; lo que cambió es el estado del
  // servidor entre que el operario leyó la cifra y pulsó cerrar.
  CASH_SESSION_EXPECTED_STALE_001: {
    code: 'CASH_SESSION_EXPECTED_STALE_001',
    httpStatus: 409,
    devMessage:
      'The expected cash amount changed after the client read it; refresh the summary before closing',
  },

  // QUI-1171 — «Cierre de caja ciego»: con el ajuste activo el servidor no
  // entrega el resumen ni el esperado de una sesión abierta al navegador.
  CASH_SESSION_BLIND_CLOSE_001: {
    code: 'CASH_SESSION_BLIND_CLOSE_001',
    httpStatus: 403,
    devMessage:
      'Blind cash close is enabled: the cash summary of an open session is not available',
  },

  // QUI-920 — guardia transaccional al cerrar caja con órdenes pendientes.
  CASH_SESSION_PENDING_001: {
    code: 'CASH_SESSION_PENDING_001',
    httpStatus: 409,
    devMessage: 'An explicit decision is required while pending orders remain',
  },
  CASH_SESSION_PENDING_002: {
    code: 'CASH_SESSION_PENDING_002',
    httpStatus: 409,
    devMessage: 'Pending orders changed or remain after the resolved decision',
  },
  CASH_SESSION_PENDING_003: {
    code: 'CASH_SESSION_PENDING_003',
    httpStatus: 400,
    devMessage: 'A non-empty reason is required to override pending orders',
  },
  CASH_SESSION_PENDING_004: {
    code: 'CASH_SESSION_PENDING_004',
    httpStatus: 409,
    devMessage: 'Legacy session tracking is unavailable; an audited override is required',
  },
  CASH_SESSION_PENDING_005: {
    code: 'CASH_SESSION_PENDING_005',
    httpStatus: 409,
    devMessage: 'Unresolved sale or refund cash movements remain for this session',
  },
  CASH_SESSION_PENDING_006: {
    code: 'CASH_SESSION_PENDING_006',
    httpStatus: 409,
    devMessage: 'The cash session is already closed',
  },
  CASH_SESSION_REVERSAL_EXPLAINED_001: {
    code: 'CASH_SESSION_REVERSAL_EXPLAINED_001',
    httpStatus: 409,
    devMessage: 'Ya se aclaró qué se hizo con este producto.',
  },

  // Caja registradora — movimientos manuales (B13).
  CASH_MOVEMENT_FOREIGN_SESSION_001: {
    code: 'CASH_MOVEMENT_FOREIGN_SESSION_001',
    httpStatus: 403,
    devMessage:
      'Manual cash movements can only be recorded on your own cash session',
  },
  CASH_MOVEMENT_NOTES_REQUIRED_001: {
    code: 'CASH_MOVEMENT_NOTES_REQUIRED_001',
    httpStatus: 400,
    devMessage: 'A cash_out movement requires notes explaining the withdrawal',
  },
  CASH_MOVEMENT_AMOUNT_INVALID_001: {
    code: 'CASH_MOVEMENT_AMOUNT_INVALID_001',
    httpStatus: 400,
    devMessage:
      'Manual cash movement amount must be positive, up to 2 decimals and within the allowed maximum',
  },

  // Caja registradora — cobro sin sesión del operador
  // (`assertSessionForSales`). 409 y no 403: el usuario SÍ tiene permiso para
  // cobrar; lo que falta es que tenga su caja abierta. No es "no puedes", es
  // "abre tu caja primero". Guardar un borrador POS no pasa por este gate
  // (guardar ≠ cobrar).
  CASH_SESSION_REQUIRED_001: {
    code: 'CASH_SESSION_REQUIRED_001',
    httpStatus: 409,
    devMessage: 'Abre tu caja para registrar pagos.',
  },
  // Importador (u5-41): el gasto importado podría contar dos veces.
  EXPENSE_BEFORE_OPENING_BALANCE: {
    code: 'EXPENSE_BEFORE_OPENING_BALANCE',
    httpStatus: 409,
    devMessage:
      'Este gasto es anterior a tus saldos iniciales. Si ya está incluido, anúlalo. Si no, continúa.',
  },
  // QUI-1423: de dónde salió el dinero de un gasto.
  EXPENSE_CASH_SESSION_REQUIRED: {
    code: 'EXPENSE_CASH_SESSION_REQUIRED',
    httpStatus: 409,
    devMessage:
      'No tienes una caja abierta para mover este dinero. Abre una caja e intenta de nuevo.',
  },
  EXPENSE_CASH_SESSION_CHOICE_REQUIRED: {
    code: 'EXPENSE_CASH_SESSION_CHOICE_REQUIRED',
    httpStatus: 409,
    devMessage:
      'Hay varias cajas abiertas y ninguna es tuya. Elige la caja o abre la tuya e intenta de nuevo.',
  },
  EXPENSE_PAY_BANK_ACCOUNT_REQUIRED: {
    code: 'EXPENSE_PAY_BANK_ACCOUNT_REQUIRED',
    httpStatus: 400,
    devMessage: 'Elige la cuenta bancaria del pago.',
  },
  EXPENSE_PAY_BANK_ACCOUNT_INVALID: {
    code: 'EXPENSE_PAY_BANK_ACCOUNT_INVALID',
    httpStatus: 400,
    devMessage:
      'La cuenta bancaria elegida no está disponible para esta tienda.',
  },
  CASH_REGISTER_LOCATION_REQUIRED_001: {
    code: 'CASH_REGISTER_LOCATION_REQUIRED_001',
    httpStatus: 409,
    devMessage:
      'Esta caja no tiene bodega asignada. Asígnale una bodega en Cajas para poder abrirla.',
  },
  POS_REGISTER_SCOPE_REQUIRES_CASH_001: {
    code: 'POS_REGISTER_SCOPE_REQUIRES_CASH_001',
    httpStatus: 400,
    devMessage:
      'Para usar "Bodega de la caja" activa primero el módulo de caja en los ajustes del POS.',
  },

  // Reporte "Stock Bajo por Proveedor" (CP-low-stock-by-supplier).
  // 400 y no 404: el proveedor no existe o pertenece a otra tienda; la
  // petición nunca llegó a ser una búsqueda real contra el row del
  // proveedor, así que devolver 404 afirmaría que se buscó y no se
  // encontró cuando lo cierto es que el identificador no es legal para
  // el contexto del usuario. ERR-01 en el plan.
  LOW_STOCK_BY_SUPPLIER_001: {
    code: 'LOW_STOCK_BY_SUPPLIER_001',
    httpStatus: 400,
    devMessage:
      'The supplier_id filter does not match any active supplier of the current store',
  },

  // Reporte "Stock Bajo por Proveedor" — estado inválido.
  // 400: el DTO acepta `low_stock | out_of_stock | all`; cualquier otro
  // valor cae al class-validator genérico (SYS_VALIDATION_001) si el
  // cliente lo manda por query. Este código se emite cuando el servicio
  // lo construye internamente y se topa con un valor que no debería
  // existir. ERR-02 en el plan.
  LOW_STOCK_BY_SUPPLIER_002: {
    code: 'LOW_STOCK_BY_SUPPLIER_002',
    httpStatus: 400,
    devMessage:
      'The status filter must be one of: low_stock, out_of_stock, all',
  },

  // Genérico para endpoints de analytics: rango de fechas con `from > to`.
  // 400: el DTO acepta strings ISO; la invariante de orden es responsabilidad
  // del servicio. ERR-05 en el plan (low-stock-by-supplier analytics).
  ANALYTICS_DATE_RANGE_001: {
    code: 'ANALYTICS_DATE_RANGE_001',
    httpStatus: 400,
    devMessage:
      'Invalid date range: history_from must be less than or equal to history_to',
  },

  /**
   * `platform_settings.platform_organization_id` ausente al operar perfiles
   * (u otra operación fiscal del riel plataforma).
   *
   * ## Por qué 500 con código y no fallback silencioso
   *
   * El resto del módulo superadmin cae a `PLATFORM_ORGANIZATION_ID_FALLBACK = 1`
   * cuando el setting falta, para no romper pantallas de UI no-fiscales
   * (chart-of-accounts, journal-entries). Eso es razonable para esas
   * superficies: leer o listar sin settings no corrompe estado fiscal.
   *
   * Acá NO: emitir un perfil contra una organización equivocada es el modo
   * silencioso de firmar documentos bajo el NIT equivocado. La ausencia del
   * setting debe gritar con código para que un operador lo arregle antes de
   * continuar. 500 con `code` es lo correcto: el filtro global degrada
   * `Error` pelado a 500 sin código, pero un `VendixHttpException` con
   * `httpStatus: 500` viaja tal cual.
   */
  PLATFORM_FISCAL_SCOPE_MISSING: {
    code: 'PLATFORM_FISCAL_SCOPE_MISSING',
    httpStatus: 500,
    devMessage:
      'platform_settings.platform_organization_id is missing: refusing to operate billing profiles against an implicit organization, since emission with the wrong NIT is unrecoverable',
  },

  /**
   * `operation_type` del documento y del perfil plataforma no coinciden.
   *
   * Mismo invariante que `INVOICING_PROFILE_008` (riel tienda), expuesto con
   * prefijo PLATFORM para que el frontend pueda distinguir el origen del
   * rechazo y enrutar el mensaje al banner de la tarjeta de perfil del
   * wizard plataforma sin tener que mapear códigos.
   */
  PLATFORM_PROFILE_008: {
    code: 'PLATFORM_PROFILE_008',
    httpStatus: 409,
    devMessage:
      "Platform invoice operation_type does not match the profile's: freezing (profile_id, profile_version) from a profile of another type would make the stamped provenance false, and the aiu_* columns would stay NULL with no error",
  },

  /**
   * Generación de PDF plataforma no configurada. Stub honesto para C.5.5 del
   * CP-platform-invoicing-parity: el pipeline PDF del riel tienda tiene tres
   * acoplamientos al store (llave S3 `stores/${store_id}`, formato desde
   * `store_settings.receipts`, emisor desde `invoice.store`) que requieren
   * wrapper org-scoped. Hasta que C.5.5 exista, el endpoint responde 503 con
   * este código — el mismo patrón de honestidad que `PLATFORM_PROFILE_PREVIEW_PENDING`.
   */
  PLATFORM_PDF_NOT_CONFIGURED: {
    code: 'PLATFORM_PDF_NOT_CONFIGURED',
    httpStatus: 503,
    devMessage:
      'Platform PDF pipeline not yet configured: the store PDF service is store-scoped (S3 key prefix, format from store_settings, issuer from invoice.store). The C.5.5 wrapper must run those three steps org-scoped.',
  },

  /**
   * `POST /profiles/:id/preview` (B.4 del CP-platform-invoicing-parity) stub
   * honesto: devuelve 501 hasta que `PlatformProfilePreviewService` exista.
   * 501 Not Implemented — el método existe y la ruta está cableada, sólo
   * falta el motor de cálculo paralelo a `ProfilePreviewService` del riel
   * tienda (1.850 líneas probadas que se reutilizan vía fachada, no se
   * copian).
   */
  PLATFORM_PROFILE_PREVIEW_PENDING: {
    code: 'PLATFORM_PROFILE_PREVIEW_PENDING',
    httpStatus: 501,
    devMessage:
      'Platform profile preview pending (B.4): the calculator + UBL preview path must be wrapped org-scoped, reusing ProfilePreviewService from the store rail rather than copying it.',
  },

  // CRM Landing (QUI-719): la tienda aún no tiene fila de landing.
  // 404: GET/PUT antes de activar el módulo, o store_id sin landing creada.
  CRM_LANDING_001: {
    code: 'CRM_LANDING_001',
    httpStatus: 404,
    devMessage:
      'Aún no existe una landing para esta tienda. Activa el módulo CRM primero.',
  },

  // CRM Landing (QUI-719): operación que requiere el módulo activado.
  // 409: editar/guardar draft con enabled=false. El estado inerte es
  // explícito en el producto: sin activación no hay edición.
  CRM_LANDING_002: {
    code: 'CRM_LANDING_002',
    httpStatus: 409,
    devMessage:
      'El módulo CRM está desactivado. Actívalo para editar tu landing.',
  },

  // CRM Landing (QUI-719): el JSON de bloques no cumple el contrato v1.
  // 422: el validador del schema rechazó content_json (versión desconocida,
  // bloque con tipo fuera del catálogo o props faltantes).
  CRM_LANDING_003: {
    code: 'CRM_LANDING_003',
    httpStatus: 422,
    devMessage:
      'El contenido de la landing no cumple la estructura esperada. Revisa las secciones e intenta de nuevo.',
  },

  // Apps (odd/tasks/apps-module.md): el tipo de app no está en el catálogo.
  // 404: el path param ya se valida en el DTO; esto cubre llamadas internas.
  STORE_APPS_001: {
    code: 'STORE_APPS_001',
    httpStatus: 404,
    devMessage: 'La app solicitada no existe en el catálogo de Apps.',
  },

  // Apps · product page: the featured product or a complement is not one of
  // this store's products sold online (active, available for ecommerce, for
  // sale). Same rule the public page and its sitemap apply.
  STORE_APPS_002: {
    code: 'STORE_APPS_002',
    httpStatus: 400,
    devMessage:
      'El producto elegido no está a la venta en línea en esta tienda.',
  },

  // Apps · product page: publishing needs a featured product first.
  STORE_APPS_003: {
    code: 'STORE_APPS_003',
    httpStatus: 409,
    devMessage: 'Elige el producto destacado antes de publicar la página.',
  },

  // Apps · product page: the hostname is built from the featured product, so
  // the product cannot change while the page is published on that hostname.
  STORE_APPS_004: {
    code: 'STORE_APPS_004',
    httpStatus: 409,
    devMessage:
      'Despublica la página para cambiar el producto destacado.',
  },

  // Apps · product page: the custom domain is not this store's, is not a
  // custom domain, or already serves the online store or the admin panel.
  STORE_APPS_005: {
    code: 'STORE_APPS_005',
    httpStatus: 400,
    devMessage:
      'Ese dominio no se puede usar para la página de producto.',
  },

  // Apps · service page: a featured service is not one of this store's
  // services sold online (active, available for ecommerce, for sale).
  STORE_APPS_006: {
    code: 'STORE_APPS_006',
    httpStatus: 400,
    devMessage: 'El servicio elegido no se ofrece en línea en esta tienda.',
  },

  // Apps · service page: publishing needs at least one service sold online.
  STORE_APPS_007: {
    code: 'STORE_APPS_007',
    httpStatus: 409,
    devMessage:
      'La tienda no tiene servicios disponibles en línea para publicar la página.',
  },

  // Apps · booking: the hotel booking page applies only to stores whose
  // industries include `hospitality` (catalog entry `booking`).
  STORE_APPS_008: {
    code: 'STORE_APPS_008',
    httpStatus: 403,
    devMessage: 'La página de reservas solo está disponible para tiendas de hotelería.',
  },

  // Apps · booking: publishing needs at least one active room type in the PMS.
  STORE_APPS_009: {
    code: 'STORE_APPS_009',
    httpStatus: 409,
    devMessage:
      'Crea al menos un tipo de habitación activo antes de publicar la página de reservas.',
  },

  // Apps · store home: the store has no active primary `{tienda}-store`
  // domain (Vendix subdomain serving the store landing or the store home).
  STORE_APPS_010: {
    code: 'STORE_APPS_010',
    httpStatus: 409,
    devMessage:
      'La tienda no tiene activo su dominio principal ({tienda}-store) para publicar el inicio de tienda.',
  },

  // Apps · landing page (Fase 6): the landing app publishes the content made
  // in "Landing de captación"; with nothing published there, there is nothing
  // to put on its own domain.
  STORE_APPS_011: {
    code: 'STORE_APPS_011',
    httpStatus: 409,
    devMessage:
      'Publica primero la landing en Landing de captación para ponerla en su propio dominio.',
  },

  // Apps · landing page: a product offer needs its product.
  STORE_APPS_012: {
    code: 'STORE_APPS_012',
    httpStatus: 400,
    devMessage: 'Elige el producto de la oferta.',
  },

  // Apps F1 (apps-vistas-f1): encender y apagar desde el catálogo.
  STORE_APPS_013: {
    code: 'STORE_APPS_013',
    httpStatus: 400,
    devMessage:
      'La tienda en línea se enciende y se apaga en su propia vista, Tienda en línea.',
  },
  STORE_APPS_014: {
    code: 'STORE_APPS_014',
    httpStatus: 409,
    devMessage: 'Despublica la app antes de apagarla.',
  },
  STORE_APPS_015: {
    code: 'STORE_APPS_015',
    httpStatus: 400,
    devMessage: 'Esta app no aplica a la industria de tu tienda.',
  },

  // Apps F5: a domain modal points a domain to an app the store has not
  // published (STORE_HOME, STORE_PRODUCT_PAGE, STORE_SERVICE_PAGE,
  // STORE_BOOKING).
  STORE_APPS_016: {
    code: 'STORE_APPS_016',
    httpStatus: 409,
    devMessage: 'Publica primero esa app para usar este dominio con ella.',
  },
  // Apps F5: the domain serves the online store or the admin panel, which
  // never move to an app.
  STORE_APPS_017: {
    code: 'STORE_APPS_017',
    httpStatus: 400,
    devMessage:
      'Este dominio sirve la tienda en línea o el panel de administración; no se puede asignar a una app.',
  },

  // Apps F5: no free Vendix subdomain for the app (every numeric and random
  // candidate was taken by another store). Not a custom-domain problem, which
  // is STORE_APPS_005.
  STORE_APPS_018: {
    code: 'STORE_APPS_018',
    httpStatus: 409,
    devMessage:
      'No se pudo generar un subdominio libre para esta app; intenta publicarla de nuevo.',
  },

  // Bandeja CRM (PLAN-CRM §4.3). 404 tanto si la conversación es de otra
  // tienda como si no está asignada a quien no puede ver todas: no se revela
  // que existe.
  CRM_INBOX_001: {
    code: 'CRM_INBOX_001',
    httpStatus: 404,
    devMessage: 'La conversación no existe o no tienes acceso a ella.',
  },
  // Solo se asigna a personal activo de la tienda, nunca a un cliente.
  CRM_INBOX_002: {
    code: 'CRM_INBOX_002',
    httpStatus: 422,
    devMessage: 'El usuario no pertenece al personal activo de esta tienda.',
  },
  // Mismo `client_request_id` mientras el primer envío aún se registra.
  CRM_INBOX_003: {
    code: 'CRM_INBOX_003',
    httpStatus: 409,
    devMessage: 'Este mensaje ya se está enviando. Espera un momento.',
  },
  // El mensaje quedó registrado como fallido: la cola no lo aceptó.
  CRM_INBOX_004: {
    code: 'CRM_INBOX_004',
    httpStatus: 503,
    devMessage: 'No pudimos poner el mensaje en cola. Intenta de nuevo.',
  },
  // Cuerpo vacío sin plantilla, o canal sin envío (p. ej. nota interna).
  CRM_INBOX_005: {
    code: 'CRM_INBOX_005',
    httpStatus: 400,
    devMessage: 'Escribe un mensaje o elige una plantilla.',
  },
  // QUI-1256: lo automático nunca cambia el cliente de una conversación y lo
  // manual tampoco lo reemplaza: primero hay que saber de quién es.
  CRM_INBOX_006: {
    code: 'CRM_INBOX_006',
    httpStatus: 409,
    devMessage: 'Esta conversación ya está vinculada a otro cliente.',
  },
  // `details.matches`: clientes de ESTA tienda con ese número, correo o
  // documento, para ofrecer vincular en lugar de duplicar.
  CRM_INBOX_007: {
    code: 'CRM_INBOX_007',
    httpStatus: 409,
    devMessage: 'Ya existe un cliente con estos datos en tu tienda.',
  },
  // El correo o el documento son de un cliente de OTRA tienda de la
  // organización: se avisa sin decir de quién es ni ofrecer vincularlo.
  CRM_INBOX_008: {
    code: 'CRM_INBOX_008',
    httpStatus: 409,
    devMessage:
      'El correo o el documento ya está registrado en otra tienda de tu organización. Crea el cliente sin ese dato o agrégalo desde Clientes.',
  },
  // Doble clic en «Crear cliente» de la misma conversación.
  CRM_INBOX_009: {
    code: 'CRM_INBOX_009',
    httpStatus: 409,
    devMessage: 'El cliente de esta conversación ya se está creando. Espera un momento.',
  },
  // QUI-1337: se valida antes de llamar a WhatsApp.
  CRM_INBOX_010: {
    code: 'CRM_INBOX_010',
    httpStatus: 422,
    devMessage:
      'Esa plantilla no está aprobada y activa. Elige otra de la lista o revisa su estado en Plantillas.',
  },
  CRM_INBOX_011: {
    code: 'CRM_INBOX_011',
    httpStatus: 422,
    devMessage: 'Completa todos los datos de la plantilla antes de enviarla.',
  },
  // QUI-1524: fotos, videos y documentos desde la Bandeja.
  CRM_INBOX_012: {
    code: 'CRM_INBOX_012',
    httpStatus: 422,
    devMessage:
      'WhatsApp no admite ese archivo. Envía una foto JPG, PNG o WebP, un video MP4, un audio, un sticker WebP o un documento PDF, Word, Excel, PowerPoint o TXT.',
  },
  CRM_INBOX_013: {
    code: 'CRM_INBOX_013',
    httpStatus: 413,
    devMessage:
      'El archivo es muy pesado. Las fotos van hasta 5 MB, los videos y audios hasta 16 MB, los documentos hasta 100 MB y los stickers hasta 500 KB.',
  },
  // La key no existe o no se subió para esta conversación.
  CRM_INBOX_014: {
    code: 'CRM_INBOX_014',
    httpStatus: 422,
    devMessage: 'No encontramos el archivo adjunto. Vuelve a elegirlo y envíalo de nuevo.',
  },
  CRM_INBOX_015: {
    code: 'CRM_INBOX_015',
    httpStatus: 422,
    devMessage: 'El texto que acompaña un archivo admite hasta 1.024 caracteres. Acórtalo.',
  },
  // QUI-1215: el estado de la IA de los flujos no está conectado en este proceso.
  CRM_AGENT_UNAVAILABLE: {
    code: 'CRM_AGENT_UNAVAILABLE',
    httpStatus: 503,
    devMessage: 'La IA de los flujos no está disponible en este momento. Intenta de nuevo.',
  },
  // QUI-1215: pausar o retomar la IA solo aplica a chats de WhatsApp.
  CRM_AGENT_WHATSAPP_ONLY: {
    code: 'CRM_AGENT_WHATSAPP_ONLY',
    httpStatus: 422,
    devMessage: 'La IA de los flujos solo atiende chats de WhatsApp.',
  },
  // WhatsApp solo admite texto libre dentro de las 24 h desde el último
  // mensaje del cliente; fuera de ella solo plantillas aprobadas.
  CRM_WINDOW_CLOSED: {
    code: 'CRM_WINDOW_CLOSED',
    httpStatus: 409,
    devMessage:
      'Pasaron más de 24 horas desde el último mensaje del cliente. Solo puedes enviarle una plantilla aprobada.',
  },
  // SMS: la tienda agotó su tope mensual de gasto (o no tiene tope definido).
  CRM_SMS_SPEND_LIMIT: {
    code: 'CRM_SMS_SPEND_LIMIT',
    httpStatus: 409,
    devMessage:
      'La tienda alcanzó su tope mensual de SMS. Sube el tope en Configuración → Conectores → Mensajes (SMS) o espera al próximo mes.',
  },

  // Correos enviados a clientes (QUI-1198). 404 tanto si el correo o el
  // adjunto es de otra tienda como si su conversación no es visible.
  CRM_EMAIL_NOT_FOUND: {
    code: 'CRM_EMAIL_NOT_FOUND',
    httpStatus: 404,
    devMessage: 'El correo no existe o no tienes acceso a él.',
  },
  // Correo con código, PIN o enlace de acceso: se registra el envío, no el contenido.
  CRM_EMAIL_CONTENT_PROTECTED: {
    code: 'CRM_EMAIL_CONTENT_PROTECTED',
    httpStatus: 409,
    devMessage:
      'Contenido protegido: este correo contiene un código o enlace de acceso y no se guarda ni se reenvía.',
  },
  // El contenido no se pudo guardar al enviarlo (o el archivo ya no está).
  CRM_EMAIL_CONTENT_UNAVAILABLE: {
    code: 'CRM_EMAIL_CONTENT_UNAVAILABLE',
    httpStatus: 409,
    devMessage: 'El contenido de este correo no está disponible.',
  },
  CRM_EMAIL_ATTACHMENT_UNAVAILABLE: {
    code: 'CRM_EMAIL_ATTACHMENT_UNAVAILABLE',
    httpStatus: 409,
    devMessage:
      'Este adjunto no se guardó (era muy pesado o falló al guardarse) y no se puede descargar.',
  },
  CRM_EMAIL_RESEND_UNAVAILABLE: {
    code: 'CRM_EMAIL_RESEND_UNAVAILABLE',
    httpStatus: 409,
    devMessage:
      'Este correo no se puede reenviar: su contenido o alguno de sus adjuntos no se guardó.',
  },
  // Solo campañas (marketing): los correos transaccionales se reenvían igual.
  CRM_EMAIL_RESEND_OPTED_OUT: {
    code: 'CRM_EMAIL_RESEND_OPTED_OUT',
    httpStatus: 409,
    devMessage:
      'El cliente pidió no recibir correos de marketing de esta tienda. No se puede reenviar esta campaña.',
  },
  // La dirección rebotó en firme (no existe o SES la bloquea): reenviar daña la
  // reputación de la cuenta de envío que comparten todas las tiendas.
  CRM_EMAIL_RESEND_BOUNCED: {
    code: 'CRM_EMAIL_RESEND_BOUNCED',
    httpStatus: 409,
    devMessage:
      'Esta dirección de correo no existe o rechaza los mensajes. Pide al cliente otra dirección antes de reenviar.',
  },
  // El cliente marcó un correo de esta conversación como no deseado.
  CRM_EMAIL_RESEND_COMPLAINED: {
    code: 'CRM_EMAIL_RESEND_COMPLAINED',
    httpStatus: 409,
    devMessage:
      'El cliente marcó un correo de esta tienda como correo no deseado. No se le puede reenviar.',
  },
  CRM_EMAIL_RESEND_IN_PROGRESS: {
    code: 'CRM_EMAIL_RESEND_IN_PROGRESS',
    httpStatus: 409,
    devMessage:
      'Este correo todavía se está enviando. Podrás reenviarlo cuando termine.',
  },
  CRM_EMAIL_RESEND_RATE_LIMITED: {
    code: 'CRM_EMAIL_RESEND_RATE_LIMITED',
    httpStatus: 429,
    devMessage:
      'Ya reenviaste este correo hace poco o alcanzaste el límite de reenvíos. Intenta más tarde.',
  },
  // El proveedor no aceptó el reenvío; queda registrado como fallido.
  CRM_EMAIL_RESEND_FAILED: {
    code: 'CRM_EMAIL_RESEND_FAILED',
    httpStatus: 502,
    devMessage:
      'No pudimos reenviar el correo. Quedó registrado como fallido; intenta de nuevo en unos minutos.',
  },
  CRM_EMAIL_INVALID_DATE_RANGE: {
    code: 'CRM_EMAIL_INVALID_DATE_RANGE',
    httpStatus: 400,
    devMessage:
      'Las fechas del filtro no son válidas: usa días reales y una fecha inicial que no sea posterior a la final.',
  },
  // La exportación a Excel tiene tope de filas (plan S10).
  CRM_EMAIL_EXPORT_TOO_LARGE: {
    code: 'CRM_EMAIL_EXPORT_TOO_LARGE',
    httpStatus: 422,
    devMessage:
      'Hay demasiados correos para exportar de una vez (máximo 10.000). Acota las fechas o los filtros.',
  },

  // CRM 360, tareas y pipeline (PLAN-CRM §4.4-§4.6). Igual que la bandeja,
  // lo que es de otra tienda o no es visible para quien pregunta responde 404.
  CRM_CUSTOMER_001: {
    code: 'CRM_CUSTOMER_001',
    httpStatus: 404,
    devMessage: 'El cliente no existe en esta tienda.',
  },
  // Responsable de cliente, tarea u oportunidad: personal activo de la tienda.
  CRM_STAFF_001: {
    code: 'CRM_STAFF_001',
    httpStatus: 422,
    devMessage: 'El usuario no pertenece al personal activo de esta tienda.',
  },
  // Cambiar el responsable de un cliente exige `store:crm_inbox:assign`.
  CRM_PROFILE_001: {
    code: 'CRM_PROFILE_001',
    httpStatus: 403,
    devMessage: 'No tienes permiso para cambiar el responsable del cliente.',
  },
  // QUI-1219 · acciones rápidas del perfil del cliente.
  CRM_PROFILE_002: {
    code: 'CRM_PROFILE_002',
    httpStatus: 422,
    devMessage: 'El cliente no tiene un teléfono válido para escribirle por WhatsApp.',
  },
  CRM_PROFILE_003: {
    code: 'CRM_PROFILE_003',
    httpStatus: 422,
    devMessage: 'El cliente no tiene un correo válido.',
  },
  CRM_PROFILE_004: {
    code: 'CRM_PROFILE_004',
    httpStatus: 403,
    devMessage: 'La conversación de WhatsApp de este cliente no está asignada a ti. Pide en la Bandeja que te la asignen.',
  },
  CRM_PROFILE_005: {
    code: 'CRM_PROFILE_005',
    httpStatus: 422,
    devMessage: 'No se pudo enviar el correo: la plantilla no existe, está inactiva o el proveedor lo rechazó.',
  },
  // r2 H6: dos clientes con el mismo teléfono; el chat ya es del otro.
  CRM_PROFILE_006: {
    code: 'CRM_PROFILE_006',
    httpStatus: 409,
    devMessage: 'Este teléfono ya tiene una conversación de WhatsApp ligada a otro cliente. Ábrela desde la Bandeja o corrige el teléfono.',
  },
  // QUI-1257: Meta solo entrega a quien escribir (BSUID) cuando la persona escribe
  // primero; el usuario («@») no sirve como destinatario.
  CRM_PROFILE_007: {
    code: 'CRM_PROFILE_007',
    httpStatus: 422,
    devMessage:
      'WhatsApp aún no permite iniciar una conversación solo con el usuario. Podrás escribirle cuando te escriba primero o si agregas su teléfono.',
  },
  CRM_TAG_001: {
    code: 'CRM_TAG_001',
    httpStatus: 404,
    devMessage: 'La etiqueta no existe.',
  },
  CRM_TAG_002: {
    code: 'CRM_TAG_002',
    httpStatus: 409,
    devMessage: 'Ya existe una etiqueta con ese nombre.',
  },
  // QUI-1218 · Respuestas rápidas del buzón.
  CRM_QUICK_REPLY_001: {
    code: 'CRM_QUICK_REPLY_001',
    httpStatus: 404,
    devMessage: 'La respuesta rápida no existe.',
  },
  CRM_QUICK_REPLY_002: {
    code: 'CRM_QUICK_REPLY_002',
    httpStatus: 409,
    devMessage: 'Ya existe una respuesta rápida con ese atajo.',
  },
  // QUI-1216 · Anuncios de Meta del CRM.
  CRM_AD_001: {
    code: 'CRM_AD_001',
    httpStatus: 404,
    devMessage: 'El anuncio no existe.',
  },
  CRM_AD_002: {
    code: 'CRM_AD_002',
    httpStatus: 404,
    devMessage: 'La campaña no existe.',
  },
  CRM_AD_003: {
    code: 'CRM_AD_003',
    httpStatus: 409,
    devMessage: 'Ya existe una campaña con ese nombre.',
  },
  CRM_AD_004: {
    code: 'CRM_AD_004',
    httpStatus: 400,
    devMessage: 'La fecha «Desde» no puede ser posterior a «Hasta».',
  },
  // QUI-1218 · Link de pago y cotización desde el chat.
  CRM_CHAT_PAYMENT_001: {
    code: 'CRM_CHAT_PAYMENT_001',
    httpStatus: 422,
    devMessage:
      'La tienda no tiene un dominio público activo para la página de pago. Configura un dominio de la tienda.',
  },
  CRM_CHAT_PAYMENT_002: {
    code: 'CRM_CHAT_PAYMENT_002',
    httpStatus: 422,
    devMessage: 'El pedido no es de este cliente o no tiene saldo pendiente.',
  },
  CRM_CHAT_PAYMENT_003: {
    code: 'CRM_CHAT_PAYMENT_003',
    httpStatus: 400,
    devMessage: 'Indica un monto mayor a cero o elige un pedido del cliente.',
  },
  // QUI-1312: orden desde los mensajes seleccionados.
  CRM_CHAT_ORDER_001: {
    code: 'CRM_CHAT_ORDER_001',
    httpStatus: 422,
    devMessage:
      'Selecciona mensajes escritos por el cliente en esta conversación de WhatsApp.',
  },
  // `details.orders`: las que ya salieron de esos mensajes.
  CRM_CHAT_ORDER_002: {
    code: 'CRM_CHAT_ORDER_002',
    httpStatus: 409,
    devMessage: 'Estos mensajes ya generaron una orden.',
  },
  CRM_CHAT_ORDER_003: {
    code: 'CRM_CHAT_ORDER_003',
    httpStatus: 422,
    devMessage: 'La forma de pago elegida ya no está disponible en la tienda.',
  },
  CRM_CHAT_ORDER_004: {
    code: 'CRM_CHAT_ORDER_004',
    httpStatus: 503,
    devMessage: 'No se pudo crear la orden. Intenta de nuevo.',
  },
  CRM_CHAT_ORDER_005: {
    code: 'CRM_CHAT_ORDER_005',
    httpStatus: 422,
    devMessage: 'El punto de venta está fuera del horario de atención.',
  },
  // QUI-1516: reserva desde los mensajes seleccionados.
  CRM_CHAT_BOOKING_001: {
    code: 'CRM_CHAT_BOOKING_001',
    httpStatus: 422,
    devMessage: 'El servicio elegido ya no se puede reservar en la tienda.',
  },
  // `details.bookings`: las que se parecen a la que se quiere crear.
  CRM_CHAT_BOOKING_002: {
    code: 'CRM_CHAT_BOOKING_002',
    httpStatus: 409,
    devMessage: 'Ya hay una reserva parecida. Confirma si quieres crear otra.',
  },
  CRM_CHAT_QUOTE_001: {
    code: 'CRM_CHAT_QUOTE_001',
    httpStatus: 422,
    devMessage: 'La cotización no es de este cliente o ya no se puede enviar.',
  },
  CRM_CHAT_QUOTE_002: {
    code: 'CRM_CHAT_QUOTE_002',
    httpStatus: 422,
    devMessage:
      'La conversación no tiene un cliente vinculado. Vincula el cliente antes de enviar una cotización.',
  },
  CRM_NOTE_001: {
    code: 'CRM_NOTE_001',
    httpStatus: 404,
    devMessage: 'La nota no existe.',
  },
  CRM_NOTE_002: {
    code: 'CRM_NOTE_002',
    httpStatus: 409,
    devMessage:
      'Esta nota se escribió en la Bandeja y su texto no se edita desde el perfil. Puedes fijarla o desfijarla.',
  },
  REMINDER_001: {
    code: 'REMINDER_001',
    httpStatus: 404,
    devMessage: 'El recordatorio no existe o no tienes acceso a él.',
  },
  REMINDER_LINK_001: {
    code: 'REMINDER_LINK_001',
    httpStatus: 400,
    devMessage:
      'El dato vinculado no existe en esta tienda, no tienes permiso para verlo o el vínculo está incompleto.',
  },
  REMINDER_DATE_001: {
    code: 'REMINDER_DATE_001',
    httpStatus: 400,
    devMessage:
      'La fecha del recordatorio no es válida. Usa YYYY-MM-DDTHH:mm (hora de la tienda) o ISO 8601.',
  },
  CRM_TASK_001: {
    code: 'CRM_TASK_001',
    httpStatus: 404,
    devMessage: 'La tarea no existe o no tienes acceso a ella.',
  },
  // "Esta tarea mueve la oportunidad": exige oportunidad ligada y una etapa
  // activa de su tablero que no sea de tipo perdida.
  CRM_TASK_002: {
    code: 'CRM_TASK_002',
    httpStatus: 422,
    devMessage:
      'La etapa destino debe ser una etapa activa (no perdida) del tablero de la oportunidad ligada a la tarea.',
  },
  // Quien solo es apoyo de una tarea (no responsable, no creador, sin
  // ver-todo) puede marcarla hecha o reabrirla, nada más.
  CRM_TASK_003: {
    code: 'CRM_TASK_003',
    httpStatus: 403,
    devMessage:
      'Como apoyo de esta tarea solo puedes cambiar su estado; el resto lo edita el responsable o quien la creó.',
  },
  // Al completar se puede elegir qué oportunidad mover solo si la tarea no
  // tiene ya una etapa destino configurada.
  CRM_TASK_004: {
    code: 'CRM_TASK_004',
    httpStatus: 422,
    devMessage:
      'Esta tarea ya mueve su oportunidad al completarse; no se puede elegir otra al cerrarla.',
  },
  // QUI-1221: la nota de resultado y la siguiente tarea solo se guardan en el
  // paso que completa la tarea; si ya estaba completada no se duplica nada.
  CRM_TASK_005: {
    code: 'CRM_TASK_005',
    httpStatus: 409,
    devMessage:
      'La tarea ya estaba completada; no se guardó la nota ni se creó la siguiente tarea.',
  },
  CRM_PIPELINE_001: {
    code: 'CRM_PIPELINE_001',
    httpStatus: 404,
    devMessage: 'El pipeline o la etapa no existe.',
  },
  // Etapa de otro pipeline, o etapa desactivada.
  CRM_PIPELINE_002: {
    code: 'CRM_PIPELINE_002',
    httpStatus: 422,
    devMessage: 'La etapa no pertenece al pipeline de la oportunidad o está desactivada.',
  },
  CRM_PIPELINE_003: {
    code: 'CRM_PIPELINE_003',
    httpStatus: 400,
    devMessage: 'Indica el motivo por el que se perdió la oportunidad.',
  },
  // Ganar/perder necesita una etapa activa de tipo won/lost en el pipeline.
  CRM_PIPELINE_004: {
    code: 'CRM_PIPELINE_004',
    httpStatus: 409,
    devMessage: 'El pipeline no tiene una etapa activa de ganado o perdido.',
  },
  CRM_PIPELINE_005: {
    code: 'CRM_PIPELINE_005',
    httpStatus: 409,
    devMessage: 'Ya existe una etapa con ese nombre en el pipeline.',
  },
  CRM_PIPELINE_006: {
    code: 'CRM_PIPELINE_006',
    httpStatus: 409,
    devMessage: 'La etapa tiene oportunidades abiertas. Muévelas antes de desactivarla.',
  },
  // Editar etapas es configuración de la tienda: dueño o administrador.
  CRM_PIPELINE_007: {
    code: 'CRM_PIPELINE_007',
    httpStatus: 403,
    devMessage: 'Solo el dueño o un administrador puede editar las etapas.',
  },
  // Aplicar una plantilla no cambia el tipo de una etapa que ya tiene
  // oportunidades: su estado (abierta/ganada/perdida) dejaría de cuadrar.
  CRM_PIPELINE_008: {
    code: 'CRM_PIPELINE_008',
    httpStatus: 409,
    devMessage: 'Una etapa con oportunidades no puede cambiar de tipo. Muévelas antes de aplicar la plantilla.',
  },
  CRM_PIPELINE_009: {
    code: 'CRM_PIPELINE_009',
    httpStatus: 409,
    devMessage: 'Ya existe un pipeline con ese nombre.',
  },
  // QUI-1220: el pipeline predeterminado no se archiva; se elige otro antes.
  CRM_PIPELINE_010: {
    code: 'CRM_PIPELINE_010',
    httpStatus: 409,
    devMessage: 'El pipeline predeterminado no se puede archivar. Marca otro como predeterminado primero.',
  },
  // QUI-1220: archivar no esconde negocios en curso.
  CRM_PIPELINE_011: {
    code: 'CRM_PIPELINE_011',
    httpStatus: 409,
    devMessage: 'El pipeline tiene oportunidades abiertas. Ciérralas o muévelas antes de archivarlo.',
  },
  // QUI-1220: un pipeline archivado no puede ser el predeterminado.
  CRM_PIPELINE_012: {
    code: 'CRM_PIPELINE_012',
    httpStatus: 409,
    devMessage: 'Un pipeline archivado no puede ser el predeterminado. Desarchívalo primero.',
  },
  // QUI-1220: el nuevo orden debe nombrar exactamente los elementos actuales.
  CRM_PIPELINE_013: {
    code: 'CRM_PIPELINE_013',
    httpStatus: 422,
    devMessage: 'El orden enviado no coincide con los pipelines o etapas actuales.',
  },
  // Plantillas de etapas (QUI-1043).
  CRM_STAGE_TEMPLATE_001: {
    code: 'CRM_STAGE_TEMPLATE_001',
    httpStatus: 404,
    devMessage: 'La plantilla de etapas no existe.',
  },
  CRM_STAGE_TEMPLATE_002: {
    code: 'CRM_STAGE_TEMPLATE_002',
    httpStatus: 409,
    devMessage: 'Ya existe una plantilla de etapas con ese nombre.',
  },
  // Nombres de etapa repetidos (sin importar mayúsculas) o ninguna abierta.
  CRM_STAGE_TEMPLATE_003: {
    code: 'CRM_STAGE_TEMPLATE_003',
    httpStatus: 422,
    devMessage: 'La plantilla necesita al menos una etapa abierta, una ganada y una perdida, con nombres de etapa sin repetir.',
  },
  // Planilla de datos del cliente (QUI-1043).
  CRM_DATA_SHEET_001: {
    code: 'CRM_DATA_SHEET_001',
    httpStatus: 422,
    devMessage: 'El campo no pertenece a la plantilla de datos del cliente.',
  },
  // El adjunto debe ser uno subido a la ficha de este cliente.
  CRM_DATA_SHEET_002: {
    code: 'CRM_DATA_SHEET_002',
    httpStatus: 422,
    devMessage: 'El archivo no pertenece a la ficha de este cliente.',
  },
  CRM_DATA_SHEET_003: {
    code: 'CRM_DATA_SHEET_003',
    httpStatus: 422,
    devMessage: 'File type not allowed in the customer data sheet.',
  },
  // Sin `store:crm_inbox:assign` solo te asignas tareas u oportunidades a ti.
  CRM_ASSIGN_001: {
    code: 'CRM_ASSIGN_001',
    httpStatus: 403,
    devMessage: 'Solo puedes asignarte tareas u oportunidades a ti mismo.',
  },
  CRM_OPPORTUNITY_001: {
    code: 'CRM_OPPORTUNITY_001',
    httpStatus: 404,
    devMessage: 'La oportunidad no existe o no tienes acceso a ella.',
  },
  // Cotización de otra tienda o de otro cliente.
  CRM_OPPORTUNITY_002: {
    code: 'CRM_OPPORTUNITY_002',
    httpStatus: 422,
    devMessage: 'La cotización no existe o es de otro cliente.',
  },
  // QUI-1220: productos de interés de otra tienda o inexistentes.
  CRM_OPPORTUNITY_003: {
    code: 'CRM_OPPORTUNITY_003',
    httpStatus: 422,
    devMessage: 'Uno de los productos de interés no existe en la tienda.',
  },
  // QUI-1220: tipo de archivo no permitido en los adjuntos de la oportunidad.
  CRM_OPPORTUNITY_004: {
    code: 'CRM_OPPORTUNITY_004',
    httpStatus: 422,
    devMessage: 'Tipo de archivo no permitido. Sube imágenes, PDF, Word, Excel, PowerPoint o texto.',
  },
  CRM_OPPORTUNITY_005: {
    code: 'CRM_OPPORTUNITY_005',
    httpStatus: 404,
    devMessage: 'El adjunto no existe.',
  },

  // Segmentos y campañas (PLAN-CRM §4.5, §4.7). El filtro es un catálogo
  // cerrado: un campo, operador o valor fuera de él es 400, nunca se ignora.
  CRM_SEGMENT_001: {
    code: 'CRM_SEGMENT_001',
    httpStatus: 400,
    devMessage: 'El filtro del segmento no es válido.',
  },
  CRM_SEGMENT_002: {
    code: 'CRM_SEGMENT_002',
    httpStatus: 404,
    devMessage: 'El segmento no existe.',
  },
  CRM_SEGMENT_003: {
    code: 'CRM_SEGMENT_003',
    httpStatus: 409,
    devMessage: 'Ya existe un segmento con ese nombre.',
  },
  CRM_CAMPAIGN_001: {
    code: 'CRM_CAMPAIGN_001',
    httpStatus: 404,
    devMessage: 'La campaña no existe.',
  },
  // Editar o enviar solo en borrador; cancelar solo programada o en envío.
  CRM_CAMPAIGN_002: {
    code: 'CRM_CAMPAIGN_002',
    httpStatus: 409,
    devMessage: 'La campaña no está en un estado que permita esta acción.',
  },
  // `confirm_estimated_cost` no coincide con la estimación vigente.
  CRM_CAMPAIGN_003: {
    code: 'CRM_CAMPAIGN_003',
    httpStatus: 409,
    devMessage: 'El costo estimado cambió. Revisa la nueva estimación y confírmala.',
  },
  CRM_CAMPAIGN_004: {
    code: 'CRM_CAMPAIGN_004',
    httpStatus: 422,
    devMessage: 'El contenido de la campaña no es válido para el canal elegido.',
  },
  CRM_CAMPAIGN_005: {
    code: 'CRM_CAMPAIGN_005',
    httpStatus: 422,
    devMessage: 'La campaña no tiene destinatarios válidos o supera el máximo permitido.',
  },
  CRM_CAMPAIGN_006: {
    code: 'CRM_CAMPAIGN_006',
    httpStatus: 422,
    devMessage: 'La tienda no tiene conectado el canal de la campaña.',
  },
  CRM_CAMPAIGN_007: {
    code: 'CRM_CAMPAIGN_007',
    httpStatus: 400,
    devMessage: 'La fecha de programación debe ser futura.',
  },
  // QUI-1133: una campaña prediseñada no se envía ella misma; se lanza.
  CRM_CAMPAIGN_008: {
    code: 'CRM_CAMPAIGN_008',
    httpStatus: 409,
    devMessage:
      'Esta campaña está prediseñada: elige los segmentos y lánzala desde «Lanzar campaña».',
  },
  // QUI-1133: un envío necesita al menos un segmento.
  CRM_CAMPAIGN_009: {
    code: 'CRM_CAMPAIGN_009',
    httpStatus: 422,
    devMessage: 'Elige al menos un segmento para la campaña.',
  },
  // QUI-1482: doble toque o reintento del mismo envío.
  CRM_CAMPAIGN_010: {
    code: 'CRM_CAMPAIGN_010',
    httpStatus: 409,
    devMessage:
      'Este mismo envío ya se confirmó hace un momento. Míralo en el historial de la campaña antes de repetirlo.',
  },
  // QUI-1482: otra persona la cambió, o un envío programado ya empezó.
  CRM_CAMPAIGN_011: {
    code: 'CRM_CAMPAIGN_011',
    httpStatus: 409,
    devMessage:
      'La campaña cambió o uno de sus envíos ya empezó. Vuelve a abrirla, revísala e inténtalo de nuevo.',
  },
  // QUI-1482: seguimiento de un envío; siguen llegando respuestas mientras se decide.
  CRM_CAMPAIGN_012: {
    code: 'CRM_CAMPAIGN_012',
    httpStatus: 409,
    devMessage:
      'La cantidad de clientes de este grupo cambió mientras decidías. Revisa la cifra nueva y confirma otra vez.',
  },
  // QUI-1482: doble toque en el seguimiento.
  CRM_CAMPAIGN_014: {
    code: 'CRM_CAMPAIGN_014',
    httpStatus: 409,
    devMessage: 'Este seguimiento ya se creó hace un momento. Revísalo antes de repetirlo.',
  },
  // QUI-1482: una tarea u oportunidad por cliente, hasta el tope por vez.
  CRM_CAMPAIGN_013: {
    code: 'CRM_CAMPAIGN_013',
    httpStatus: 422,
    devMessage:
      'Son demasiados clientes para crear uno por uno: el máximo es 100. Crea un segmento con ellos.',
  },

  // WhatsApp propio de Vendix (QUI-1380).
  VENDIX_WHATSAPP_NOT_CONFIGURED: {
    code: 'VENDIX_WHATSAPP_NOT_CONFIGURED',
    httpStatus: 422,
    devMessage: 'Faltan datos de Meta para encender el WhatsApp de Vendix.',
  },
  VENDIX_WHATSAPP_ENCRYPTION_REQUIRED: {
    code: 'VENDIX_WHATSAPP_ENCRYPTION_REQUIRED',
    httpStatus: 422,
    devMessage: 'Falta SOCIAL_CHANNEL_ENCRYPTION_KEY para guardar las llaves de Meta.',
  },
  VENDIX_WHATSAPP_NUMBER_IN_USE: {
    code: 'VENDIX_WHATSAPP_NUMBER_IN_USE',
    httpStatus: 409,
    devMessage: 'Ese número ya es el WhatsApp de una tienda. El canal de Vendix usa uno propio.',
  },
  VENDIX_WHATSAPP_NUMBER_RESERVED: {
    code: 'VENDIX_WHATSAPP_NUMBER_RESERVED',
    httpStatus: 409,
    devMessage: 'Ese número es de Vendix y no se puede conectar a una tienda.',
  },
  VENDIX_WHATSAPP_META_ERROR: {
    code: 'VENDIX_WHATSAPP_META_ERROR',
    httpStatus: 502,
    devMessage: 'Meta rechazó la solicitud.',
  },
  VENDIX_WHATSAPP_UNAVAILABLE: {
    code: 'VENDIX_WHATSAPP_UNAVAILABLE',
    httpStatus: 409,
    devMessage: 'El WhatsApp de Vendix no está disponible en esta tienda.',
  },
  VENDIX_WHATSAPP_NOT_STAFF: {
    code: 'VENDIX_WHATSAPP_NOT_STAFF',
    httpStatus: 403,
    devMessage: 'Solo el personal activo de la tienda puede conectar su WhatsApp.',
  },
  VENDIX_WHATSAPP_CONSENT_REQUIRED: {
    code: 'VENDIX_WHATSAPP_CONSENT_REQUIRED',
    httpStatus: 422,
    devMessage: 'Lee y acepta el permiso para recibir avisos por WhatsApp.',
  },
  VENDIX_WHATSAPP_PASSWORD_INVALID: {
    code: 'VENDIX_WHATSAPP_PASSWORD_INVALID',
    httpStatus: 422,
    devMessage: 'La contraseña no es correcta.',
  },
  VENDIX_WHATSAPP_TOO_MANY_ATTEMPTS: {
    code: 'VENDIX_WHATSAPP_TOO_MANY_ATTEMPTS',
    httpStatus: 429,
    devMessage: 'Demasiados intentos. Espera un rato y vuelve a intentarlo.',
  },
  VENDIX_WHATSAPP_CODE_INVALID: {
    code: 'VENDIX_WHATSAPP_CODE_INVALID',
    httpStatus: 409,
    devMessage: 'El código venció o ya se usó. Genera uno nuevo.',
  },
  VENDIX_WHATSAPP_NOT_LINKED: {
    code: 'VENDIX_WHATSAPP_NOT_LINKED',
    httpStatus: 409,
    devMessage: 'No hay un celular conectado.',
  },
  VENDIX_WHATSAPP_QUIET_INVALID: {
    code: 'VENDIX_WHATSAPP_QUIET_INVALID',
    httpStatus: 422,
    devMessage: 'El horario sin mensajes debe empezar y terminar a horas distintas.',
  },
  VENDIX_WHATSAPP_NOTICE_INVALID: {
    code: 'VENDIX_WHATSAPP_NOTICE_INVALID',
    httpStatus: 422,
    devMessage: 'Ese aviso no se puede recibir por WhatsApp en esta tienda.',
  },

  // Plantillas de WhatsApp (QUI-1132).
  CRM_WA_TEMPLATE_001: {
    code: 'CRM_WA_TEMPLATE_001',
    httpStatus: 404,
    devMessage: 'La plantilla no existe.',
  },
  CRM_WA_TEMPLATE_002: {
    code: 'CRM_WA_TEMPLATE_002',
    httpStatus: 422,
    devMessage: 'Conecta el canal de WhatsApp de la tienda para crear plantillas.',
  },
  CRM_WA_TEMPLATE_003: {
    code: 'CRM_WA_TEMPLATE_003',
    httpStatus: 409,
    devMessage: 'Ya existe una plantilla con ese nombre e idioma.',
  },
  CRM_WA_TEMPLATE_004: {
    code: 'CRM_WA_TEMPLATE_004',
    httpStatus: 409,
    devMessage: 'La plantilla no está en un estado que permita esta acción.',
  },
  // `details.issues` lleva la lista de `WaTemplateIssue`.
  CRM_WA_TEMPLATE_005: {
    code: 'CRM_WA_TEMPLATE_005',
    httpStatus: 400,
    devMessage: 'La plantilla no cumple los límites de Meta.',
  },
  CRM_WA_TEMPLATE_006: {
    code: 'CRM_WA_TEMPLATE_006',
    httpStatus: 400,
    devMessage: 'Meta rechazó la plantilla.',
  },
  CRM_WA_TEMPLATE_007: {
    code: 'CRM_WA_TEMPLATE_007',
    httpStatus: 400,
    devMessage: 'Los datos de la plantilla no son válidos.',
  },
  CRM_WA_TEMPLATE_008: {
    code: 'CRM_WA_TEMPLATE_008',
    httpStatus: 502,
    devMessage: 'No se pudo comunicar con Meta. Intenta de nuevo.',
  },

  // CRM Landing (QUI-719): fallo al encolar el job en BullMQ.
  // 500: Redis/caída del queue — la fila queda `failed` con mensaje y el
  // usuario puede reintentar desde el panel.
  CRM_LANDING_004: {
    code: 'CRM_LANDING_004',
    httpStatus: 500,
    devMessage:
      'No pudimos iniciar la generación de tu landing. Intenta de nuevo en unos segundos.',
  },

  // CRM Landing (QUI-719): publicar sin draft.
  // 400: la fila existe pero content_json es null (nunca se generó/editó).
  CRM_LANDING_005: {
    code: 'CRM_LANDING_005',
    httpStatus: 400,
    devMessage:
      'Aún no hay contenido en el borrador. Genera o edita tu landing antes de publicar.',
  },

  // CRM Landing (QUI-719): contacto público sin medio de respuesta.
  // 422: el formulario exige nombre + mensaje y al menos un canal
  // (correo o teléfono) para que la tienda pueda responder.
  CRM_LANDING_006: {
    code: 'CRM_LANDING_006',
    httpStatus: 422,
    devMessage:
      'Déjanos tu correo o tu teléfono para poder responderte.',
  },

  // CRM Landing (QUI-719): intento de contacto sobre landing no publicada o desactivada.
  CRM_LANDING_007: {
    code: 'CRM_LANDING_007',
    httpStatus: 404,
    devMessage:
      'La landing de esta tienda no está disponible para recibir mensajes de contacto.',
  },

  // D.13 (plan CP-pos-exclusive-tax-double-charge, QUI-832) — compuerta G3,
  // `order-arithmetic.guard.ts`. Registrado y NO cableado a ningún escritor
  // todavía: la bandera `ORDER_ARITHMETIC_GUARD_ENABLED` nace en `false` (ver
  // registry/err.md ERR-24 del bundle del plan). Sólo puede lanzarse si
  // alguien enciende la bandera Y llama a `assertOrderLineTotalInvariant`
  // explícitamente.
  ORD_LINE_TOTAL_MISMATCH_001: {
    code: 'ORD_LINE_TOTAL_MISMATCH_001',
    httpStatus: 422,
    devMessage:
      'total_price de la línea no cuadra con unit_price × line_units fuera de tolerancia (I-1).',
  },

  // ADR-10: código legado reservado, sin lanzador. La falta de una asignación
  // fiscal ACTUAL no demuestra que una línea nueva perdió un impuesto.
  POS_TABLE_LINE_TAX_UNRESOLVABLE_001: {
    code: 'POS_TABLE_LINE_TAX_UNRESOLVABLE_001',
    httpStatus: 422,
    devMessage:
      'El producto de esta línea perdió su asignación fiscal y el impuesto no se puede resolver; no se puede normalizar a IVA cero en silencio.',
  },

  // F-051 (CP-pos-exclusive-tax-double-charge) — `invertDeclaredGross` invierte
  // un bruto DECLARADO tratando TODAS las tasas como inclusivas (ADR-01: el
  // flag describe el INPUT, no el catálogo). Ese despeje NO sabe repartir una
  // tasa con base propia (`fixed_base`, el carve-out de AIU): el kernel fuerza
  // `fixed_base: undefined` en esta ruta (F-021, `tax-inclusive-math.ts:133`),
  // así que una tasa AIU que llegara acá perdería su carve-out EN SILENCIO y
  // la base declarada a la DIAN saldría mal, sin compuerta que lo note. Se
  // rechaza en vez de resolver mal. La antigua `tax_line_gate` fue retirada
  // por ADR-10; esta compuerta de aritmética fiscal permanece activa.
  POS_DECLARED_GROSS_FIXED_BASE_001: {
    code: 'POS_DECLARED_GROSS_FIXED_BASE_001',
    httpStatus: 422,
    devMessage:
      'Esta línea declara un precio bruto y su impuesto tiene base propia (fixed_base): el despeje de bruto declarado no puede repartirla y la base resultante sería incorrecta.',
  },

  // QUI-INC — la línea AD-HOC del POS (`item_type='custom'`, sin
  // `product_id`) no tiene `product_tax_assignments`: su ÚNICA fuente de
  // verdad fiscal es la `tax_categories` que el cajero seleccionó. Si esa
  // categoría no se puede leer en el alcance de la tienda/organización, el
  // snapshot `order_item_taxes` no tiene de dónde sacar `tax_type` /
  // `is_inclusive` / `tax_name` / `tax_rate` — y fabricarlos es lo que
  // produjo una factura electrónica ACEPTADA por la DIAN declarando un "IVA
  // del 8 %" en un restaurante que sólo recauda INC. Se rechaza el cobro:
  // un documento fiscal con el tributo equivocado es peor que una venta
  // bloqueada. Reemplaza un `BadRequestException` crudo (400 sin código).
  POS_CUSTOM_ITEM_TAX_CATEGORY_UNRESOLVABLE_001: {
    code: 'POS_CUSTOM_ITEM_TAX_CATEGORY_UNRESOLVABLE_001',
    httpStatus: 422,
    devMessage:
      'La categoría de impuesto de la línea personalizada no existe en esta tienda; sin ella el tipo fiscal (IVA/INC/ICA) del snapshot sería inventado.',
  },

  // QUI-INC — gemelo del anterior en el carril de ÓRDENES
  // (`POST /store/orders`, `OrdersService.create`). La línea puede declarar
  // `tax_category_id` cuando su producto no trae `product_tax_assignments`
  // (o cuando no hay producto): esa categoría es entonces la ÚNICA fila
  // fuente de la que salen `tax_type` / `tax_name` / `tax_rate` /
  // `is_inclusive` para `order_item_taxes`. Si el id declarado no existe en
  // el alcance de la tienda ni de su organización, no hay nada que leer y
  // cualquier valor que se persista está inventado — y esa fila viaja
  // literal a `invoice_taxes` (`invoicing.service.ts:createFromOrder`) y de
  // ahí al XML firmado. Evidencia de producción de lo que cuesta inventarlo:
  // `order_item_taxes.id=130` (tienda 105, Pollo Árabe) persistió
  // `tax_rate_id=68` / `tax_name='INC'` / `tax_rate=0.08` junto a un
  // `tax_type='iva'` fabricado, y la DIAN aceptó un «IVA del 8 %» que no
  // existe en Colombia. Se rechaza la creación: una orden bloqueada se
  // reintenta; un documento fiscal con el tributo equivocado, no.
  ORD_ITEM_TAX_CATEGORY_UNRESOLVABLE_001: {
    code: 'ORD_ITEM_TAX_CATEGORY_UNRESOLVABLE_001',
    httpStatus: 422,
    devMessage:
      'La categoría de impuesto declarada por una línea de la orden no existe en esta tienda ni en su organización; sin ella el tipo fiscal (IVA/INC/ICA) del desglose sería inventado.',
  },

  // QUI-INC — el DOCUMENTO SOPORTE de la plataforma
  // (`vendor_support_documents`) no persiste desglose de tributos: sus únicas
  // columnas fiscales son los tres escalares de cabecera (`subtotal`,
  // `tax_amount`, `total`). Cuando la cuota capturada no la reproduce ninguna
  // tarifa legal de IVA (19 % o 5 %) no hay forma de discriminarla como exige
  // el art. 4 num. 10 de la Res. DIAN 000167/2021, y el documento va FIRMADO:
  // antes se escribía `IVA 19,00 %` hardcodeado, así que una compra al 5 %
  // —o una cuenta con INC, o un par capturado mal— salía declarando una
  // tarifa que nadie decidió. Se rechaza la transmisión: el consecutivo se
  // devuelve por rollback (se asigna dentro de la misma transacción) y el
  // operador corrige el documento origen y reintenta.
  VENDOR_SUPPORT_DOCUMENT_TAX_UNCLASSIFIABLE_001: {
    code: 'VENDOR_SUPPORT_DOCUMENT_TAX_UNCLASSIFIABLE_001',
    httpStatus: 422,
    devMessage:
      'El impuesto del documento soporte no corresponde a ninguna tarifa legal de IVA sobre la base capturada; sin tarifa verificable la discriminación exigida por la DIAN sería inventada.',
  },

  // QUI-INC — una NOTA CRÉDITO/DÉBITO cuyo tributo no se puede clasificar. Es
  // un documento electrónico que va FIRMADO a la DIAN: si se acredita con IVA
  // lo que se facturó como INC, la declaración del periodo queda descuadrada y
  // el error sobrevive al documento. Antes se rellenaba con `?? 'iva'` en el
  // punto de escritura, que no puede distinguir «tributo genuinamente sin
  // clasificar» de «tributo INC cuyo tipo nadie propagó». Se agota primero la
  // cascada de resolución (tipo propio → `tax_rate_id` → `tax_categories`) y
  // sólo cuando NO hay fila fuente de la cual deducirlo se rechaza la nota.
  NOTE_TAX_TYPE_UNRESOLVABLE_001: {
    code: 'NOTE_TAX_TYPE_UNRESOLVABLE_001',
    httpStatus: 422,
    devMessage:
      'El tributo de la nota no declara tax_type y no hay fila de catálogo de la cual resolverlo; inventarlo haría que la nota acredite un tributo distinto al facturado.',
  },

  // B4 (release-855) — cancelPayment() en una orden `delivered`/`finished`
  // repagable: se bloquea cuando existe una factura de venta vigente que ya
  // salió hacia la DIAN (validated/sent/accepted). Anular el pago detrás de
  // una factura emitida descuadraría lo declarado; la vía correcta es una
  // nota crédito, no una anulación local del pago.
  ORD_PAYMENT_CANCEL_INVOICED_001: {
    code: 'ORD_PAYMENT_CANCEL_INVOICED_001',
    httpStatus: 409,
    devMessage:
      'Order has a sales invoice already issued to DIAN (validated/sent/accepted); cancelling the payment locally would desync the declared invoice. Issue a credit note instead.',
  },

  // B1b (order-truth-and-invoice-tz plan) — `finished` is a hard boundary for
  // `cancelPayment`. Once an order is finalized (stock committed, invoice
  // cycle closed) a local payment void is no longer the right instrument —
  // money must flow back through a refund, which is fiscally aware and
  // leaves an auditable trail. `delivered`/`shipped` still allow the local
  // void (see `FULFILLED_PAYMENT_CANCELABLE_STATES` in
  // `order-cancellation-policy.util.ts`); only `finished` rejects.
  ORD_PAYMENT_CANCEL_FINISHED_001: {
    code: 'ORD_PAYMENT_CANCEL_FINISHED_001',
    httpStatus: 409,
    devMessage: 'La orden ya está finalizada; usa un reembolso.',
  },

  // Propina gobernada por configuración de la tienda (pos.tips). Con ambos
  // flags apagados (registrar propinas y propina sugerida) no se acepta
  // propina > 0; con sólo la sugerida activa, el monto debe ser el sugerido.
  TIP_NOT_ENABLED_001: {
    code: 'TIP_NOT_ENABLED_001',
    httpStatus: 422,
    devMessage: 'La propina no está habilitada en esta tienda.',
  },
  TIP_NOT_SUGGESTED_001: {
    code: 'TIP_NOT_SUGGESTED_001',
    httpStatus: 422,
    devMessage: 'La propina debe ser la sugerida por la tienda.',
  },

  // ===== VENDIX PLATFORM · enlace CRM ↔ organización cliente =====
  // (odd/tasks/vendix-platform-crm-enlace.md). Solo los ve la tienda de la
  // org plataforma: cualquier otra tienda recibe un 404 genérico del guard.
  PLATFORM_CRM_001: {
    code: 'PLATFORM_CRM_001',
    httpStatus: 404,
    devMessage: 'El cliente no existe en el CRM de Vendix Platform.',
  },
  PLATFORM_CRM_002: {
    code: 'PLATFORM_CRM_002',
    httpStatus: 404,
    devMessage: 'La organización no existe o no se puede enlazar.',
  },
  PLATFORM_CRM_003: {
    code: 'PLATFORM_CRM_003',
    httpStatus: 409,
    devMessage: 'Este cliente ya tiene una cuenta Vendix enlazada.',
  },
  PLATFORM_CRM_004: {
    code: 'PLATFORM_CRM_004',
    httpStatus: 409,
    devMessage: 'Esta organización ya está enlazada a otro cliente del CRM.',
  },
  PLATFORM_CRM_005: {
    code: 'PLATFORM_CRM_005',
    httpStatus: 404,
    devMessage: 'Este cliente no tiene una cuenta Vendix enlazada.',
  },
  PLATFORM_CRM_006: {
    code: 'PLATFORM_CRM_006',
    httpStatus: 404,
    devMessage: 'La tienda no existe o no se puede enlazar.',
  },
  PLATFORM_CRM_007: {
    code: 'PLATFORM_CRM_007',
    httpStatus: 409,
    devMessage: 'Esta tienda ya está enlazada a otro cliente del CRM.',
  },
  PLATFORM_CRM_008: {
    code: 'PLATFORM_CRM_008',
    httpStatus: 409,
    devMessage:
      'Una tienda de esta organización ya está enlazada a otro cliente del CRM.',
  },
  // Varias cuentas por cliente (odd/tasks/cuenta-vendix-multi-movimientos.md, D2).
  PLATFORM_CRM_009: {
    code: 'PLATFORM_CRM_009',
    httpStatus: 409,
    devMessage: 'Esta cuenta ya está enlazada a este cliente.',
  },
  PLATFORM_CRM_010: {
    code: 'PLATFORM_CRM_010',
    httpStatus: 409,
    devMessage: 'Este cliente ya llegó al máximo de 25 cuentas Vendix enlazadas.',
  },
  PLATFORM_CRM_011: {
    code: 'PLATFORM_CRM_011',
    httpStatus: 409,
    devMessage:
      'Este cliente tiene varias cuentas Vendix enlazadas: indica cuál desenlazar.',
  },
  PLATFORM_CRM_012: {
    code: 'PLATFORM_CRM_012',
    httpStatus: 404,
    devMessage: 'El enlace no existe o no es de este cliente.',
  },
  PLATFORM_CRM_013: {
    code: 'PLATFORM_CRM_013',
    httpStatus: 409,
    devMessage:
      'Este cliente ya tiene enlazada una tienda de esta organización: desenlázala antes de enlazar la organización completa.',
  },
  // Movimientos de suscripción y actividad por comercio (D1, D4).
  PLATFORM_CRM_014: {
    code: 'PLATFORM_CRM_014',
    httpStatus: 400,
    devMessage: 'El rango de fechas no es válido.',
  },
  PLATFORM_CRM_015: {
    code: 'PLATFORM_CRM_015',
    httpStatus: 404,
    devMessage: 'El comercio no está enlazado a este cliente.',
  },
} as const satisfies Record<string, ErrorCodeEntry>;

export const FiscalScopeBlockerCodes = {
  INVALID_COMBINATION: 'FISCAL_SCOPE_INVALID_COMBINATION',
  PENDING_INVOICES: 'FISCAL_SCOPE_PENDING_INVOICES',
  PENDING_DIAN_RESPONSE: 'FISCAL_SCOPE_PENDING_DIAN_RESPONSE',
  OPEN_PERIODS: 'FISCAL_SCOPE_OPEN_PERIODS',
  NO_ACTIVE_STORES: 'FISCAL_SCOPE_NO_ACTIVE_STORES',
  MISSING_DIAN_CONFIG: 'FISCAL_SCOPE_MISSING_DIAN_CONFIG',
  MISSING_TAX_ID: 'FISCAL_SCOPE_MISSING_TAX_ID',
  OPEN_INTERCOMPANY: 'FISCAL_SCOPE_OPEN_INTERCOMPANY',
  PENDING_PAYROLL_RUNS: 'FISCAL_SCOPE_PENDING_PAYROLL_RUNS',
  PENDING_PAYROLL_SETTLEMENTS: 'FISCAL_SCOPE_PENDING_PAYROLL_SETTLEMENTS',
  PENDING_WITHHOLDINGS: 'FISCAL_SCOPE_PENDING_WITHHOLDINGS',
  // F8 · DT-79 (Q42): el modo solo cambia al inicio de un periodo.
  NOT_PERIOD_START: 'FISCAL_SCOPE_NOT_PERIOD_START',
  PREVIOUS_PERIODS_OPEN: 'FISCAL_SCOPE_PREVIOUS_PERIODS_OPEN',
  PENDING_ACCOUNTING_ENTRIES: 'FISCAL_SCOPE_PENDING_ACCOUNTING_ENTRIES',
  ASSIGNED_RESOLUTIONS_IN_USE: 'FISCAL_SCOPE_ASSIGNED_RESOLUTIONS_IN_USE',
  // QUI-1451: traslado de lo ya habilitado al modo de la organización.
  NIT_CONFIRMATION_REQUIRED: 'FISCAL_SCOPE_NIT_CONFIRMATION_REQUIRED',
  PRINCIPAL_STORE_REQUIRED: 'FISCAL_SCOPE_PRINCIPAL_STORE_REQUIRED',
  DIFFERENT_NIT_STORES: 'FISCAL_SCOPE_DIFFERENT_NIT_STORES',
  NUMBERING_COLLISION: 'FISCAL_SCOPE_NUMBERING_COLLISION',
  ORGANIZATION_IDENTITY_INCOMPLETE:
    'FISCAL_SCOPE_ORGANIZATION_IDENTITY_INCOMPLETE',
  REQUESTER_WITHOUT_PERMISSION: 'FISCAL_SCOPE_REQUESTER_WITHOUT_PERMISSION',
} as const;

export type FiscalScopeBlockerCode =
  (typeof FiscalScopeBlockerCodes)[keyof typeof FiscalScopeBlockerCodes];

/**
 * F8 · DT-79: bloqueos que `force` nunca salta. Cambiar de modo a mitad de
 * periodo o con resoluciones asignadas con numeración usada deja la numeración
 * DIAN partida entre dos emisores; ni el dueño puede forzarlo.
 */
export const NON_FORCEABLE_FISCAL_SCOPE_BLOCKERS: readonly FiscalScopeBlockerCode[] = [
  FiscalScopeBlockerCodes.INVALID_COMBINATION,
  FiscalScopeBlockerCodes.NOT_PERIOD_START,
  FiscalScopeBlockerCodes.ASSIGNED_RESOLUTIONS_IN_USE,
];

export type ErrorCodeKey = keyof typeof ErrorCodes;

/**
 * Every entry of {@link ErrorCodes} as a flat list. Use this (or
 * {@link findErrorCodeEntry}) instead of `Object.values(ErrorCodes)`: the
 * literal union of thousands of entries makes `tsc` fail with TS2590
 * ("Expression produces a union type that is too complex to represent").
 */
export const ERROR_CODE_ENTRIES: readonly ErrorCodeEntry[] = Object.values(
  ErrorCodes as Record<string, ErrorCodeEntry>,
);

/** Entry whose `code` matches, or `undefined`. */
export function findErrorCodeEntry(
  code: string | null | undefined,
): ErrorCodeEntry | undefined {
  if (!code) return undefined;
  return ERROR_CODE_ENTRIES.find((entry) => entry.code === code);
}
