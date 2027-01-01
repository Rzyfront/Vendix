/**
 * What the person reads when a Vendix error whose `devMessage` is in English
 * reaches Vex. Same wording the web app shows for the code
 * (`apps/frontend/src/app/core/utils/error-messages.ts`), plus the codes the
 * web app does not map. A code already written in Spanish is not repeated here.
 */
export const TOOL_ERROR_MESSAGES_ES: Readonly<Record<string, string>> = {
  SYS_INTERNAL_001: 'Ocurrió un error inesperado. Intente de nuevo.',
  SYS_VALIDATION_001: 'Los datos ingresados no son válidos.',
  SYS_NOT_FOUND_001: 'El recurso solicitado no fue encontrado.',
  SYS_FORBIDDEN_001: 'No tiene permisos para realizar esta acción.',
  SYS_UNAUTHORIZED_001: 'Debe iniciar sesión para continuar.',
  SYS_CONFLICT_001: 'El recurso ya existe o está en conflicto.',
  SYS_VALUE_OUT_OF_RANGE_001:
    'El identificador solicitado no es válido. Vuelve a la lista y abre el registro desde ahí.',
  SYS_INVALID_FIELD_VALUE_001:
    'Uno de los datos enviados no tiene el formato esperado. Revisa los campos numéricos y vuelve a intentarlo.',
  ROLE_SCOPE_001:
    'Este rol es de solo lectura en este nivel. Se administra desde el nivel al que pertenece.',
  ROLE_SCOPE_002:
    'No hay una organización en contexto para resolver el alcance del rol.',
  ROLE_SCOPE_003: 'Selecciona una tienda para administrar roles de tienda.',
  ROLE_SCOPE_004: 'El rol no existe o no es visible en este nivel.',
  ROLE_ASSIGN_001:
    'Este rol no se puede asignar a ese usuario: pertenecen a alcances distintos.',
  ROLE_ASSIGN_002:
    'Este rol no se puede asignar ni quitar desde esta pantalla.',
  ROLE_ASSIGN_003:
    'Solo el administrador de la plataforma puede asignar roles de sistema.',
  ROLE_ASSIGN_004: 'Esa asignación de rol ya no existe.',
  ROLE_ASSIGN_005: 'El usuario ya tiene este rol en este alcance.',
  ROLE_ASSIGN_006: 'El usuario no existe o no pertenece a este alcance.',
  ROLE_ASSIGN_007:
    'La tienda indicada no corresponde a la organización del rol.',
  UPLOAD_FILE_001: 'Seleccione un archivo para subir.',
  UPLOAD_CONTEXT_001: 'Debe seleccionar una organización para subir archivos.',
  UPLOAD_STORE_CONTEXT_001:
    'Debe seleccionar una tienda para subir este archivo.',
  UPLOAD_ORG_001: 'No se encontró la organización para subir el archivo.',
  UPLOAD_STORE_001: 'No se encontró la tienda para subir el archivo.',
  UPLOAD_TYPE_001: 'El tipo de archivo no está soportado en esta sección.',
  UPLOAD_FORBIDDEN_001: 'No tiene permisos para acceder a este archivo.',
  UPLOAD_FAILED_001: 'No se pudo subir el archivo. Intente de nuevo.',
  UPLOAD_REMOTE_URL_001: 'La URL de la imagen no es valida.',
  UPLOAD_REMOTE_FORBIDDEN_001:
    'No se puede usar esa imagen remota por seguridad.',
  UPLOAD_REMOTE_TYPE_001: 'La URL no devolvio una imagen compatible.',
  UPLOAD_REMOTE_SIZE_001: 'La imagen remota supera el tamaño permitido.',
  UPLOAD_REMOTE_FETCH_001:
    'No pudimos descargar la imagen remota. Intenta de nuevo.',
  PRINT_TOKEN_SYNTAX_001:
    'La venta quedó registrada, pero el formato de impresión tiene un error en su plantilla y el documento no se puede generar. Reintentar no lo resuelve: avisa al administrador para que corrija la plantilla.',
  PRINT_FISCAL_STRUCTURE_VIOLATION_001:
    'La plantilla de factura electrónica no cumple la representación gráfica que exige la DIAN. Restaura la plantilla predeterminada o corrige los campos obligatorios.',
  PAY_INVALID_ORDER_001: 'La orden no es valida o no existe.',
  PAY_INVALID_AMOUNT_001: 'El monto del pago no es válido.',
  PAY_METHOD_DISABLED_001: 'El método de pago está deshabilitado.',
  PAY_PROCESSOR_001: 'Error en el procesador de pago. Intente más tarde.',
  PAY_DUPLICATE_001: 'Ya se registro un pago para esta orden.',
  PAY_FIND_001: 'Pago no encontrado.',
  PAY_VALIDATE_001: 'La validación de los datos de pago falló.',
  PAY_PERM_001: 'No tiene permisos para acceder a este recurso de pago.',
  EXP_FIND_001: 'El gasto ya no existe.',
  EXP_RECEIPT_NOT_FOUND_001:
    'El archivo del comprobante ya no está disponible.',
  EXP_RECEIPT_UNAVAILABLE_001:
    'No pudimos cargar el comprobante. Intenta de nuevo en un momento.',
  EXP_RECEIPT_PREVIEW_001:
    'Este PDF no se puede previsualizar aquí. Descárgalo para verlo.',
  PAYMENT_NOT_OWNED: 'No puedes operar este pago: pertenece a otra persona.',
  PAY_MULTI_TENDER_WALLET_INSUFFICIENT:
    'El saldo Wallet no cubre los tramos asignados. No se cobró ningún método.',
  AUTH_FIND_001: 'Usuario no encontrado.',
  AUTH_CREATE_001: 'Error al crear el usuario.',
  AUTH_VALIDATE_001: 'La validación de autenticación falló.',
  AUTH_ACCOUNT_LOCKED_001:
    'Ingreso bloqueado por exceso de intentos fallidos. Si existe una cuenta con estos datos, enviamos un correo con los pasos para desbloquearla. Revisa también tu carpeta de spam.',
  AUTH_DUP_001: 'Ya existe un usuario con este email.',
  AUTH_PERM_001: 'No tiene permisos para realizar esta acción.',
  AUTH_PERM_ADJUSTMENTS_001:
    'Solo el dueño o el contador pueden aprobar ajustes.',
  AUTH_PERM_PAYMENT_METHODS_001:
    'No tienes permiso para configurar Métodos de pago. Pídeselo al dueño de la tienda.',
  AUTH_STORE_INACTIVE_001:
    'La tienda esta inactiva. Elige otra tienda o pide que la reactiven.',
  AUTH_SESSION_LIMIT_001:
    'La tienda alcanzó el límite de usuarios conectados a la vez de su plan. Pide al dueño de la tienda que cierre una sesión o intenta más tarde.',
  AUTH_SESSION_LIMIT_OWNER_001:
    'Ya hay una sesión activa y alcanzaste el límite de tu plan. Cierra una sesión para entrar.',
  AUTH_SESSION_CLOSED_001:
    'El dueño de la tienda cerró tu sesión para entrar. Inicia sesión de nuevo cuando haya un cupo libre.',
  AUTH_SESSION_CLOSED_002:
    'Tu sesión se cerró desde Seguridad. Inicia sesión de nuevo.',
  STORE_SECURITY_SESSION_NOT_FOUND_001: 'Esta sesión ya no está abierta.',
  STORE_SECURITY_CURRENT_SESSION_001:
    'Esta es tu sesión actual. Para salir usa «Cerrar sesión».',
  STORE_SECURITY_RANK_001:
    'No puedes cerrar la sesión de alguien con un rol superior al tuyo.',
  AUTH_TOKEN_001: 'Token inválido o expirado.',
  AUTH_STREAM_TICKET_UNAVAILABLE:
    'El servicio de actualizaciones en tiempo real no está disponible temporalmente. Intenta de nuevo en unos segundos.',
  AUTH_CREDENTIALS_001: 'Email o contraseña incorrectos.',
  AUTH_PASSWORD_001: 'La contraseña es incorrecta.',
  AUTH_ROLE_001: 'Rol no encontrado.',
  AUTH_STORE_001: 'Tienda no encontrada.',
  AUTH_VERIFY_001: 'Error al verificar el email.',
  AUTH_CONTEXT_001: 'Contexto requerido para esta operación.',
  ECOM_CART_001: 'El carrito está vacío.',
  ECOM_CART_002: 'Item del carrito inválido.',
  ECOM_CART_003: 'Stock insuficiente disponible.',
  ECOM_CART_004: 'Carrito no encontrado.',
  ECOM_PRODUCT_001: 'Producto no encontrado.',
  ECOM_PRODUCT_002: 'Producto no disponible.',
  ECOM_CHECKOUT_001: 'Error en el proceso de compra.',
  ECOM_CHECKOUT_002: 'Método de pago inválido.',
  ECOM_CHECKOUT_003: 'Método de envío inválido.',
  ECOM_CHECKOUT_PENDING_SHIPPING_001:
    'Esta tienda no recibe pedidos por WhatsApp. Marca tu ubicación en el mapa para calcular el envío.',
  ECOM_ACCOUNT_001: 'Cuenta no encontrada.',
  ECOM_ACCOUNT_002: 'Contraseña actual incorrecta.',
  ECOM_WISHLIST_001: 'Lista de deseos no encontrada.',
  ECOM_WISHLIST_002: 'El producto no está en la lista de deseos.',
  SUP_ORG_001: 'Organización no encontrada.',
  SUP_USER_001: 'Usuario no encontrado.',
  ORG_FIND_001: 'Organización no encontrada.',
  ORG_CREATE_001: 'Error al crear la organización.',
  ORG_VALIDATE_001: 'La validación de la organización falló.',
  ORG_PERM_001: 'No tiene permisos para acceder a esta organización.',
  ORG_CONTEXT_001: 'Debe seleccionar una organización.',
  ORG_USER_001: 'Usuario de la organización no encontrado.',
  ORG_USER_002: 'Ya existe un usuario con este email en la organización.',
  ORG_USER_003: 'Estado de usuario no válido para esta operación.',
  ORG_STORE_001: 'Tienda no encontrada.',
  ORG_ROLE_001: 'Rol no encontrado.',
  ORG_DOMAIN_001: 'Dominio no encontrado.',
  ORG_DOMAIN_002: 'Dominio inválido.',
  ORG_TAX_ID_CONFLICT_001:
    'Otra organización ya está registrada con este NIT. Revisa el número o contacta a soporte.',
  STORE_FIND_001: 'Tienda no encontrada.',
  STORE_CREATE_001: 'Error al crear la tienda.',
  STORE_VALIDATE_001: 'La validación de la tienda falló.',
  STORE_PERM_001: 'No tiene permisos para acceder a esta tienda.',
  STORE_CONTEXT_001: 'Debe seleccionar una tienda.',
  ADDR_PRIMARY_REQUIRES_CUSTOMER_001:
    'Selecciona un cliente antes de marcar su dirección como predeterminada.',
  ADDR_CUSTOMER_NOT_IN_STORE_001:
    'Este cliente no pertenece a la tienda. Verifica su ficha en Clientes o créala primero aquí.',
  ADDR_STORE_MANAGED_001:
    'Solo el dueño, un administrador o un gerente pueden cambiar las direcciones de la tienda.',
  MKT_AD_STORAGE_001:
    'El módulo de Anuncios se está preparando. Intenta de nuevo en unos minutos.',
  MKT_AD_RATE_LIMIT_001:
    'Alcanzaste el límite diario de 3 anuncios generados para esta tienda. Intenta de nuevo mañana.',
  MKT_AD_RATE_LIMIT_002:
    'No pudimos verificar el límite diario de generación. Intenta de nuevo en unos minutos.',
  PROD_FIND_001: 'Producto no encontrado.',
  PROD_IMAGE_001: 'Imagen no encontrada.',
  QUOTE_CONVERT_STATUS_001:
    'Para convertir esta cotización en orden, primero debes marcarla como aceptada.',
  QUOTE_CONVERT_CUSTOMER_001:
    'Asigna un cliente a esta cotización antes de convertirla en orden.',
  CONTRACT_INDUSTRY_001:
    'No disponible en tu industria. Este módulo aplica solo a tiendas de construcción.',
  CONTRACT_STATUS_001:
    'Transición no permitida para el estado actual del contrato. Revisa las acciones disponibles.',
  CONTRACT_INVOICE_001:
    'Este contrato ya tiene factura AIU generada. Ábrela desde el enlace en vez de crear otra.',
  ORD_FIND_001: 'Orden no encontrada.',
  ORD_CREATE_001: 'Error al crear la orden.',
  ORD_VALIDATE_001: 'La validación de la orden falló.',
  ORD_PERM_001: 'No tiene permisos para acceder a esta orden.',
  ORD_STATUS_001: 'Estado de orden inválido.',
  ORD_CANCEL_STOCK_COMMITTED_001:
    'Esta orden tiene inventario consumido o evidencia de entrega. No se puede anular: revisa la entrega y tramita una devolución real; si es un caso anterior sin entrega, requiere conciliación de inventario.',
  ORD_CANCEL_PAYMENT_REVERSAL_REQUIRED_001:
    'Esta orden tiene un pago confirmado que requiere reversión o conciliación. Usa el flujo de reembolso cuando corresponda. Si es una venta a crédito ya devuelta en la que conservaste intereses, ese dinero es el que impide cancelarla: puede quedar así, con los productos devueltos y los intereses cobrados.',
  ORD_CANCEL_CREDIT_NOTE_REQUIRED_001:
    'Esta orden tiene una factura electrónica aceptada por la DIAN. Emite primero la nota crédito correspondiente y luego cancela la orden.',
  ORD_FISCAL_NOTE_IN_PROGRESS_001:
    'Ya se está emitiendo una nota ante la DIAN para esta orden. Espera unos segundos y vuelve a intentarlo.',
  ORD_SHIP_001: 'Método de envío no encontrado.',
  ORD_SHIP_REQUIRED_001: 'Debes asignar un método de envío antes de continuar.',
  ORD_SHIP_INVALID_METHOD_001: 'El método de envío no pertenece a esta tienda.',
  ORD_SHIP_RATE_MISMATCH_001:
    'La tarifa seleccionada no corresponde al método de envío.',
  ORD_SHIP_CHARGED_COST_CHANGE_001:
    'La orden ya tiene pagos aplicados: no se puede cambiar el costo de envío. Elige una tarifa con el mismo costo o revierte el pago primero.',
  ORD_BULK_PRINT_001:
    'Ninguna de las órdenes seleccionadas se puede imprimir: están canceladas, reembolsadas o no están disponibles.',
  INV_FIND_001: 'Inventario no encontrado.',
  INV_CREATE_001: 'Error al crear el registro de inventario.',
  INV_VALIDATE_001: 'La validación del inventario falló.',
  INV_PERM_001: 'No tiene permisos para acceder al inventario.',
  INV_CONTEXT_001: 'Debe seleccionar una organización.',
  INV_RESERVATION_FIND_001:
    'La reserva ya no está activa o no pertenece a esta tienda.',
  INV_RESERVATION_RELEASE_001:
    'Solo las reservas de órdenes se liberan una por una. Las demás se gestionan desde su documento.',
  INV_STOCK_001: 'Stock insuficiente.',
  INV_STOCK_002:
    'No se puede entregar: no hay stock suficiente. Quita el producto de la orden o desactiva «Maneja inventario» en su ficha.',
  POS_CUSTOMER_REQUIRED_001:
    'Selecciona o crea un cliente antes de guardar la orden.',
  POS_DRAFT_REQUIRES_PAYMENT_001:
    'No puedes cobrar y guardar borrador al mismo tiempo. Guarda la orden primero y luego cobra.',
  POS_DRAFT_DUPLICATE_ORDER_001:
    'Esta orden ya tiene un cobro o no se puede volver a cobrar. Revisa su detalle antes de intentar otra venta.',
  POS_BOOKING_REQUIRES_CUSTOMER:
    'Para agendar un servicio la orden requiere un cliente asignado.',
  POS_BOOKING_INVALID:
    'No se pudo agendar el servicio: revisa el servicio, la fecha y el horario (una unidad por cita).',
  POS_BOOKING_SLOT_TAKEN:
    'El profesional ya tiene una cita en ese horario. Reagenda el servicio en el carrito y vuelve a cobrar.',
  BOOKING_ORDER_STORE_001: 'La orden indicada no pertenece a esta tienda.',
  ORDER_BOOKING_HAS_DEPOSIT:
    'Esta reserva tiene anticipo; cancélala desde Reservas antes de quitar el servicio de la orden.',
  POS_BOOKING_ADOPTED_ORDER:
    'Esta orden ya existe: agrega el servicio a la orden antes de cobrarla.',
  POS_BOOKING_UNAVAILABLE:
    'No se pudo agendar el servicio con la orden en este momento. Intenta de nuevo o agenda desde Reservas.',
  ORD_EDIT_STATE_CHANGED_001:
    'La orden cambió mientras se editaba. Actualiza la pantalla.',
  ORD_EDIT_NOT_ALLOWED_001: 'Esta orden ya no se puede editar.',
  ORD_TABLE_REASSIGN_ORDER_STATE_001:
    'Esta orden está cancelada o reembolsada. No se puede devolver a una mesa.',
  ORD_TABLE_REASSIGN_NOT_ELIGIBLE_001:
    'Esta orden ya fue cobrada, dividida o facturada. Revisa su historial antes de reasignarla.',
  ORD_EDIT_CUSTOMER_STORE_MISMATCH_001:
    'El cliente no pertenece a esta tienda.',
  ORD_TITULAR_INVOICED_001:
    'La orden ya tiene una factura emitida; anúlala o emite una nota crédito para cambiar el titular.',
  ORD_EDIT_INVALID_SHIPPING_001:
    'Revisa la dirección, el método y el costo de envío.',
  ORD_EDIT_INVALID_STATE_001: 'No se pudo guardar la orden. Vuelve a cargarla.',
  ORD_ITEM_CHANGES_INVALID_001:
    'Los cambios no son válidos. Revisa los productos e intenta de nuevo.',
  ORD_EDIT_PROMOTION_INVALID_001: 'La promoción o cupón ya no está disponible.',
  ORD_EDIT_COUPON_COMMIT_001:
    'No fue posible registrar el cupón. Revisa la orden.',
  ORD_EDIT_RESPONSE_MISMATCH_001:
    'La orden se guardó pero no se pudo recargar. Actualiza el detalle.',
  ORD_FLOW_PAYMENT_FAILED_001:
    'No se pudo registrar el cobro. La orden sigue pendiente.',
  ORD_PAY_ALREADY_PAID_001:
    'Esta orden ya está pagada por completo. Actualiza el detalle antes de intentar otro cobro.',
  ORD_EDIT_TAX_BREAKDOWN_LOCKED_001:
    'Esta orden ya tiene sus impuestos calculados y no se pueden reemplazar sus productos. Cancela la orden y créala de nuevo si necesitas cambiarlos.',
  INV_LOC_001: 'Ubicación no encontrada.',
  INV_ADJ_001: 'Ajuste no encontrado.',
  INV_BULK_001: 'El archivo está vacío o no contiene datos válidos.',
  INV_BULK_002: 'Se excedió el límite máximo de 10.000 items por carga.',
  CUST_FIND_001: 'Cliente no encontrado.',
  CUST_PRICE_TIER_001:
    'La tarifa elegida no existe en esta tienda o no es una tarifa de cliente.',
  CUST_CREATE_001: 'Error al crear el cliente.',
  CUST_VALIDATE_001: 'La validación del cliente falló.',
  CUST_PERM_001: 'No tiene permisos para acceder a este cliente.',
  CUST_GENERIC_READONLY_001:
    'El cliente «Consumidor final» es compartido por todas las ventas y no se edita desde el POS. Usa «Cambiar» para elegir o crear el cliente real.',
  CUST_GENERIC_DOCUMENT_001:
    'Ese número es el del «Consumidor final» compartido; usa el documento real del cliente.',
  CUST_BULK_001: 'El archivo excede el límite de 10.000 clientes.',
  CUST_BULK_002: 'Error de validación en los datos del cliente.',
  CUST_BULK_003: 'Email duplicado en el archivo.',
  CUST_BULK_004: 'No se pudo determinar la tienda actual.',
  SHIP_FIND_001: 'Método de envío no encontrado.',
  SHIP_CREATE_001: 'Error al crear el método de envío.',
  SHIP_VALIDATE_001: 'La validación del envío falló.',
  SHIP_PERM_001: 'No tiene permisos para acceder a este envío.',
  CAT_FIND_001: 'Categoría no encontrada.',
  CAT_DELETE_HAS_PRODUCTS:
    'Esta categoría tiene productos asignados. Elimínala con la opción de desligar para conservar los productos sin esta categoría.',
  BRAND_FIND_001: 'Marca no encontrada.',
  BRAND_DELETE_HAS_PRODUCTS:
    'Esta marca tiene productos asignados. Elimínala con la opción de desligar para conservar los productos sin esta marca.',
  SUPPLIER_FIND_001: 'El proveedor no existe.',
  SUPPLIER_ARCHIVE_HAS_OPEN_DOCUMENTS:
    'Este proveedor tiene documentos abiertos (órdenes de compra sin recibir, cuentas por pagar con saldo o remisiones en curso). Inactívalo en su lugar: seguirá visible pero nadie podrá seleccionarlo en documentos nuevos.',
  SUPPLIER_STATE_INVALID_TRANSITION:
    'Para archivar un proveedor usa la opción Eliminar, que valida sus documentos abiertos.',
  CAT_NAME_EXISTS_001: 'Ya existe una categoría con ese nombre.',
  BRAND_NAME_EXISTS_001: 'Ya existe una marca con ese nombre.',
  MEDIA_FILE_REQUIRED_001: 'Debes seleccionar un archivo.',
  MEDIA_FILE_TYPE_001:
    'Tipo de archivo no permitido. Usa una imagen válida (JPEG, PNG o WebP).',
  MEDIA_UPLOAD_FAILED_001: 'No pudimos subir el archivo. Intenta de nuevo.',
  REF_FIND_001: 'Reembolso no encontrado.',
  REF_CREATE_001: 'Error al crear el reembolso.',
  REF_VALIDATE_001: 'La validación del reembolso falló.',
  REF_ORDER_EFFECT_SPLIT_001:
    'La cuenta está dividida. Devuelve los productos en vez de solo dinero.',
  REF_ORDER_EFFECT_DISCOUNT_001:
    'El descuento no puede pasar del valor de los productos. Baja el valor o deja que el cliente lo siga debiendo.',
  REF_ORDER_EFFECT_PRODUCTS_001:
    'Lo devuelto pasa del valor de los productos, y el descuento no cubre el envío ni la propina. El cliente lo sigue debiendo.',
  REF_ORDER_EFFECT_NO_DEBT_001:
    'Esta devolución no dejó nada por cobrar.',
  REF_ORDER_EFFECT_PAID_001:
    'Después de esta devolución entró otro pago, y ese pago cubre primero lo devuelto. Ya no se puede dejar como descuento.',
  REF_ORDER_EFFECT_CHARGING_001:
    'Hay un pago en curso por este valor. Espera a que termine o anúlalo.',
  REF_ORDER_EFFECT_TABLE_001:
    'La mesa sigue abierta y al cobrarla se perdería el descuento. Ciérrala primero o deja que el cliente lo siga debiendo.',
  REF_ORDER_EFFECT_CHANGED_001:
    'El pedido cambió mientras lo revisabas. Mira cómo queda e intenta otra vez.',
  RET_DECISION_STOCK_001:
    'No hay existencias para reponer. Elige otra opción o repónlo cuando llegue.',
  RET_DECISION_CHANGED_001:
    'El pedido cambió mientras lo revisabas. Mira cómo quedó e intenta otra vez.',
  RET_DECISION_QUANTITY_001:
    'No quedan tantas unidades por decidir de este producto.',
  RET_DECISION_ALREADY_BACK_001:
    'Algunas o todas estas unidades ya volvieron a la tienda. Si otras faltan por volver, haz dos devoluciones: primero solo las que faltan y después las que ya están, con «No volvió». Si ya volvieron todas, elige «No volvió».',
  RET_DECISION_NOT_DELIVERED_001:
    'Este producto todavía no se ha entregado: solo se puede devolver su dinero.',
  RET_DECISION_PENDING_001:
    'Esta reposición ya no está pendiente.',
  RET_DECISION_SERIAL_001:
    'Elige los seriales.',
  REF_PAYOUT_REQUIRED_001:
    'Para completar se exigen referencia y canal del desembolso.',
  REF_RESOLUTION_CONFLICT_001:
    'El reembolso cambió de estado; recarga e inténtalo de nuevo.',
  REF_TAX_BREAKDOWN_MISSING_001:
    'No se pueden reconstruir con seguridad los impuestos de esta devolución. Revisa la factura original antes de continuar.',
  SUP_ADMIN_USER_001: 'Usuario de superadministrador no encontrado.',
  SUP_ADMIN_ORG_001: 'Organización no encontrada.',
  SUP_ADMIN_ROLE_001: 'Rol de superadministrador no encontrado.',
  SUP_ADMIN_ROLE_002:
    'El rol cliente no se asigna desde el Super Admin: identifica a los clientes finales de las tiendas.',
  SUP_ADMIN_PERM_001: 'Permiso de superadministrador denegado.',
  AI_CONFIG_001: 'Configuración de IA no encontrada.',
  AI_PROVIDER_001: 'No se pudo conectar con el proveedor de IA.',
  AI_PROVIDER_002: 'No hay un proveedor de IA configurado por defecto.',
  AI_PROVIDER_003:
    'El servicio de IA no está disponible en este momento (sin créditos). Ya avisamos al equipo de Vendix; intenta más tarde.',
  AI_PROVIDER_004:
    'El servicio de IA está saturado en este momento. Ya avisamos al equipo de Vendix; intenta de nuevo en unos minutos.',
  AI_REQUEST_001: 'La solicitud al proveedor de IA falló.',
  AI_INGEST_PARSE_FAIL:
    'La IA no pudo interpretar el documento. Intenta con un archivo más nítido o con menos datos.',
  AI_INGEST_INCOMPLETE:
    'El documento tiene demasiados datos para leerlo de una vez. Divídelo en partes más pequeñas o usa una hoja de cálculo.',
  AI_INGEST_INVALID_FILE:
    'No pudimos leer el archivo. Verifica que no esté dañado, protegido con contraseña o vacío.',
  AI_INGEST_TOO_MANY_PAGES:
    'El PDF tiene más páginas de las que se pueden leer en una sola carga. Divídelo en partes o usa una hoja de cálculo.',
  AI_INGEST_UNSUPPORTED_TYPE:
    'Las fotos HEIC (iPhone) aún no se pueden leer. Expórtala como JPG o PNG, o cambia la cámara a "Más compatible", e intenta de nuevo.',
  AI_INGEST_NO_PAGES:
    'El PDF no tiene texto ni páginas que se puedan leer. Si es un escaneo, vuelve a escanearlo o sube fotos de las páginas.',
  AI_CONFIG_002: 'Ya existe una configuración con ese proveedor y modelo.',
  AI_APP_001: 'Aplicación de IA no encontrada.',
  AI_APP_002: 'Ya existe una aplicación con esa clave.',
  AI_APP_003: 'La aplicación de IA está deshabilitada.',
  AI_VISION_001:
    'Este escáner no tiene un modelo de visión enlazado. Regístralo en super-admin → IA → Configuraciones; mientras tanto, escribe los datos a mano.',
  AI_APP_004: 'Se excedió el límite de solicitudes de esta aplicación.',
  AI_LOG_001: 'No se pudo registrar el uso de la inteligencia artificial.',
  AI_CHAT_008:
    'Vex todavía está trabajando en esta conversación. Espera a que termine o toca «Detener».',
  AI_CHAT_009:
    'Vex se interrumpió antes de terminar. No se aplicó ningún cambio sin tu aprobación.',
  INVOICING_FIND_001: 'No se encontró la factura.',
  INVOICING_FIND_002: 'No se encontró la resolución de facturación.',
  INVOICING_FIND_003: 'No se encontró la orden asociada.',
  INVOICING_FIND_004: 'No se encontró la orden de venta asociada.',
  INVOICING_CREATE_001:
    'No se pudo crear la factura. Revisa los datos e intenta de nuevo.',
  INVOICING_CREATE_002:
    'Este documento ya tiene una factura emitida. Anulala antes de emitir otra.',
  INVOICING_CREATE_003:
    'Los pedidos de venta no registran impuestos, así que no se pueden facturar. Emite la factura desde la orden.',
  INVOICING_CREATE_004:
    'Esta orden no tiene valor a facturar: todas sus líneas están en $0. No se emitió factura electrónica ni se usó ningún número.',
  INVOICING_AREA_001:
    'La facturación electrónica no está activa para esta tienda. Actívala en Configuración fiscal.',
  INVOICING_ENABLEMENT_001:
    'Tu habilitación ante la DIAN aún no está viva. Completa el set de pruebas y activa producción antes de emitir.',
  INVOICING_DOCUMENT_TYPE_UNSUPPORTED_V1:
    'Este tipo de documento todavía no está disponible en la facturación de la plataforma.',
  INVOICING_TRANSITION_001:
    'La transmisión no se puede cancelar en el estado en que está.',
  INVOICING_PLATFORM_READINESS_001:
    'La factura de la plataforma todavía no tiene número fiscal asignado, por eso no se puede transmitir.',
  INVOICING_PLATFORM_READINESS_002:
    'La factura de la plataforma aún no se ha emitido a la DIAN, por eso no tiene CUFE.',
  INVOICING_VALIDATE_001:
    'La factura no cumple las validaciones. Revisa los datos.',
  INVOICING_ACQUIRER_DOCUMENT_TYPE_REQUIRED:
    'El cliente tiene número de documento y nombre, pero falta el tipo de documento. Indícalo para emitir la factura.',
  INVOICING_STATUS_001:
    'No puedes pasar la factura a ese estado desde el actual.',
  INVOICING_STATUS_002: 'No puedes modificar la factura en su estado actual.',
  INVOICING_REJECTED_CORRECTION_001:
    'La DIAN rechazó esta factura: antes de reenviarla con el mismo número solo puedes corregir el cliente, los códigos y las descripciones. Si necesitas cambiar cantidades, precios, descuentos o impuestos, anula la factura y vuelve a facturar.',
  INVOICING_RESOLUTION_001:
    'No hay una resolución activa para numerar facturas. Configura una en Facturación → Impuestos y numeración (en la organización, Resoluciones).',
  INVOICING_RESOLUTION_002:
    'La resolución se agotó. Crea una nueva resolución para seguir facturando.',
  INVOICING_RESOLUTION_003:
    'La resolución ya emitió documentos o consumió numeración ante la DIAN. Desactívala en vez de borrarla.',
  INVOICING_RESOLUTION_004:
    'La configuración fiscal activa apunta a esta resolución. Reasígnala antes de borrarla o desactivarla.',
  INVOICING_RESOLUTION_005:
    'El prefijo, el tipo de documento y el rango inicial quedan fijos una vez la resolución consumió numeración. Crea una resolución nueva.',
  INVOICING_RESOLUTION_006:
    'La identidad fiscal no tiene una entidad contable activa, y una resolución tiene que colgar de una. Actívala antes de crear la resolución.',
  INVOICING_RESOLUTION_007:
    'Ya existe una resolución activa con ese prefijo para ese tipo de documento. Usa otro prefijo o desactiva la anterior.',
  INVOICING_RESOLUTION_008:
    'La resolución no cumple lo que la DIAN exige para ese tipo de documento. Revisa los campos señalados.',
  INVOICING_RESOLUTION_009:
    'El rango autorizado no es válido: deben ser dos números enteros positivos y el final mayor que el inicial. Cópialos de la autorización de numeración.',
  INVOICING_RESOLUTION_010:
    'La vigencia no es válida: la fecha final debe ser posterior a la inicial. Cópialas de la autorización de numeración.',
  INVOICING_RESOLUTION_011:
    'La clave técnica (ClTec) debe tener 40 o 64 caracteres hexadecimales, según la emita la DIAN. Cópiala completa del PDF de la autorización de numeración: si está incompleta, la DIAN rechaza cada factura por CUFE mal calculado y el consecutivo que gasta no se recupera.',
  INVOICING_RESOLUTION_012:
    'No se puede archivar: la resolución tiene documentos en vuelo (transmisión pendiente o en reintento). Espera a que terminen.',
  INVOICING_RESOLUTION_013:
    'No se puede archivar: es la resolución configurada de la plataforma.',
  INVOICING_RESOLUTION_014:
    'No se puede archivar: hay un set de pruebas de la DIAN en curso con esta resolución.',
  INVOICING_RESOLUTION_015:
    'Es la serie de notas en uso: indica el prefijo de la serie nueva que la reemplazará (mayúsculas y números, máximo 10; no puede estar ya usado).',
  INVOICING_RESOLUTION_016:
    'La resolución está archivada: es de solo lectura y no admite cambios.',
  INVOICING_RESOLUTION_017:
    'El rango de numeración se cruza con otra resolución del mismo emisor, prefijo y tipo de documento. Ajusta el rango.',
  INVOICING_RESOLUTION_018:
    'El rango de este prefijo se cruza con el de otra tienda que factura con el mismo NIT; ajusta el rango o el prefijo.',
  INVOICING_DUP_001: 'Ya existe una factura con ese número.',
  INVOICING_TENANT_NOT_FOUND:
    'La tienda u organización de la factura no existe o no pertenece a la plataforma.',
  INVOICING_TENANT_FISCAL_DATA_INCOMPLETE:
    'Faltan datos fiscales del emisor: razón social, NIT, dígito de verificación, dirección, régimen o responsabilidades. Complétalos en la configuración fiscal.',
  INVOICING_PROVIDER_001:
    'Falló la comunicación con el proveedor de facturación electrónica.',
  INVOICING_PROVIDER_002:
    'El proveedor de facturación electrónica no está configurado para esta tienda. Complétalo en Facturación → Configuración DIAN.',
  INVOICING_PROVIDER_003:
    'Faltan datos obligatorios para transmitir a la DIAN. Revisa la configuración DIAN y la resolución de numeración.',
  INVOICING_PROVIDER_004:
    'La DIAN rechazó el documento. Revisa los motivos que reporta y corrígelos antes de reintentar.',
  INVOICING_CUFE_001:
    'Los valores con los que se calculó la clave del documento no coinciden con los del XML. No se transmitió nada y no se gastó numeración. Reporta este caso: es un fallo interno, no un dato tuyo.',
  INVOICING_XSD_001:
    'El XML generado no cumple la estructura que exige la DIAN, así que no se firmó ni se transmitió nada: el borrador conserva su número y no se gastó numeración. Es un fallo interno del generador, no un dato tuyo — reporta este caso a soporte.',
  INVOICING_XSD_002:
    'Los totales del documento no cuadran con lo que declaran sus líneas, así que no se firmó ni se transmitió nada y el borrador conserva su número: no se gastó numeración. Ocurre cuando la base gravable de la cabecera no coincide con la suma de las bases de las líneas. Previsualiza el perfil para ver qué línea no está aportando su base.',
  INVOICING_CALC_001:
    'Una línea declara un impuesto pero no indica su tarifa. Agrega el impuesto con su tarifa (por ejemplo IVA 19%) o deja el importe en cero.',
  INVOICING_CALC_002:
    'Uno de los impuestos del documento ya no está en el catálogo de la tienda. Vuelve a elegirlo en la línea y guarda de nuevo.',
  INVOICING_CALC_003:
    'Una de las líneas apunta a un artículo que no está en el catálogo de esta tienda. Vuelve a elegirlo desde el buscador de productos.',
  INVOICING_CALC_004:
    'El cliente del documento no está en esta organización. Vuelve a elegirlo desde el buscador de clientes.',
  INVOICING_CALC_005:
    'Los impuestos de una línea no se pueden repartir dentro de su valor. El documento se detuvo antes de tomar consecutivo y no se gastó numeración. Abre la línea señalada, revisa la tarifa de cada impuesto y vuelve a guardar: no hace falta cambiar el precio.',
  INVOICING_CALC_006:
    'Una línea trae un dato que no se puede facturar (un número inválido, un descuento mayor que el precio o una escala de precio desconocida) y el documento se detuvo antes de tomar consecutivo: no se gastó numeración. Corrige la línea señalada en el detalle en vez de emitirla en cero.',
  INVOICING_PREVALIDATION_001:
    'Las cuentas del documento no cuadran y la DIAN lo rechazaría. Revisa los descuadres señalados: normalmente basta con volver a guardar el documento para que se recalculen los totales.',
  INVOICING_PREVALIDATION_002:
    'La resolución de numeración no respalda este documento: revisa su vigencia, su rango y que el prefijo coincida con el número emitido. Se corrige en Facturación → Impuestos y numeración (en la organización, Resoluciones).',
  INVOICING_PREVALIDATION_003:
    'La clave técnica (ClTec) de la resolución falta o está incompleta. Cópiala completa del PDF de la autorización de numeración de la DIAN: son 40 o 64 caracteres, y si falta uno solo la DIAN rechaza cada factura y el consecutivo que gasta no se recupera.',
  INVOICING_PREVALIDATION_004:
    'El contenido del documento no se puede emitir tal como está: revisa la moneda, las unidades de medida de las líneas y el tipo de operación. El detalle señala cada línea y qué corregir.',
  INVOICING_WITHHOLDING_002:
    'Alguna retención declarada referencia conceptos que no existen, están inactivos o pertenecen a otra tienda. Revisa la lista de conceptos en Contabilidad → Retenciones y reemplaza los que falten o no apliquen.',
  INVOICING_WITHHOLDING_003:
    'La retención declarada no cuadra con la base y la tarifa: la diferencia entre el importe y `base × rate` supera 1 centavo. Una diferencia mayor ya no es truncado, es un dato mal capturado. Revisa la base, la tarifa o el importe y vuelve a enviar.',
  INVOICING_AIU_001:
    'La base gravable del AIU es menor al 10% del valor del contrato, que es el mínimo legal para los servicios del artículo 462-1 (aseo y cafetería, vigilancia y servicios temporales de empleo). Sube el AIU o, si tu contrato es de construcción de bien inmueble, cambia el régimen en Configuración → Facturación → AIU.',
  INVOICING_AIU_002:
    'Falta el objeto del contrato AIU, o no tiene la longitud que exige la DIAN (entre 20 y 5.000 caracteres). Descríbelo en Configuración → Facturación → AIU: viaja en la línea de Administración y sin él la DIAN rechaza el documento.',
  INVOICING_AIU_003:
    'Una línea está marcada como componente AIU (Administración, Imprevistos o Utilidad) pero el documento no es un contrato AIU. Cambia el tipo de operación a AIU o quita la marca de la línea: como está, el componente se ignora y la línea se factura como una venta normal.',
  INVOICING_AIU_004:
    'Una línea del AIU entra a la base gravable y no declara impuesto, y no hay perfil de facturación que aporte la tarifa de ese componente. Declara el impuesto en la línea o elige un perfil que defina la tarifa: si se emitiera así, el IVA quedaría por debajo del que corresponde y eso sólo se corrige después con nota crédito.',
  INVOICING_AIU_005:
    'El impuesto de una línea contradice el régimen AIU del documento. La base gravable la determina el régimen —artículo 462-1 grava Administración, Imprevistos y Utilidad; Decreto 1372/1992 grava sólo la Utilidad—, no lo que la línea declare. Revisa el impuesto de la línea o el régimen del perfil: como está, el documento declararía un IVA que sus líneas no respaldan.',
  INVOICING_AIU_007:
    'El documento mezcla dos formas de declarar el AIU: una línea de contrato completa y líneas de administración, imprevistos y utilidad. Usa solo una de las dos.',
  INVOICING_PROFILE_005:
    'La configuración del perfil no es válida fiscalmente. Los porcentajes de Administración, Imprevistos y Utilidad deben sumar exactamente 100, la base gravable no puede quedar por debajo del 10% mínimo del artículo 462-1, y la matriz de impuestos tiene que estar de acuerdo con el régimen elegido. Los campos con problema quedan marcados en el formulario.',
  INVOICING_PROFILE_001:
    'El perfil de facturación no existe o no pertenece a esta tienda.',
  INVOICING_PROFILE_002:
    'Otro perfil del mismo tipo de operación quedó como predeterminado al mismo tiempo. Vuelve a intentarlo: sólo puede haber un predeterminado por tipo, y la base lo garantiza.',
  INVOICING_PROFILE_007:
    'Un perfil inactivo no puede ser el predeterminado. Actívalo primero: el predeterminado es el que se usa al facturar sin elegir perfil, así que tiene que estar disponible.',
  INVOICING_PROFILE_006:
    'El perfil de facturación está inactivo y no se puede usar para emitir una factura nueva. Actívalo o elige otro perfil.',
  INVOICING_PROFILE_008:
    'El tipo de operación de la factura no coincide con el del perfil de facturación elegido. Elige un perfil del mismo tipo.',
  INVOICING_PROFILE_009:
    'El perfil de facturación aún no tiene una versión guardada, por eso no se puede emitir con él. Guárdalo e inténtalo de nuevo.',
  INVOICING_PROFILE_010:
    'Una cuenta del perfil de facturación no existe en el plan de cuentas vigente o es una cuenta de agrupación que no recibe movimientos. Corrige la cuenta en el perfil.',
  INVOICING_PROFILE_004:
    'Ya existe un perfil con ese nombre en esta tienda. Elige otro nombre.',
  INVOICING_PROFILE_003:
    'Este perfil no se puede eliminar porque hay facturas timbradas que lo referencian: su configuración es la que reproduce esas facturas y borrarla las dejaría sin respaldo. Desactívalo en su lugar — deja de ofrecerse al facturar y las facturas existentes siguen intactas.',
  INVOICING_PROFILE_VERSION_001:
    'Esa versión del perfil no existe. El historial puede haberse actualizado mientras la mirabas: vuelve a abrirlo para ver las versiones disponibles.',
  INVOICING_PREVIEW_001:
    'La previsualización no se generó porque intentó consumir numeración autorizada, y eso está prohibido: no se reservó ningún número. Es un fallo interno, no un dato tuyo — reporta este caso a soporte.',
  INVOICING_PREVIEW_002:
    'Los datos de la muestra no permiten calcular la previsualización. Indica el valor del contrato o las líneas de ejemplo —uno de los dos, no ambos— y comprueba que el AIU no supere el valor del contrato.',
  INVOICING_AIU_006:
    'El documento declara una base gravable de AIU que no existe. Las tres válidas son el artículo 462-1 del Estatuto Tributario (grava Administración, Imprevistos y Utilidad, con piso legal del 10 %), el Decreto 1372/1992 (grava sólo la Utilidad, sin piso) y subtotal (renuncia al tratamiento AIU y grava el contrato completo, incluido el costo reembolsable). No son intercambiables: gravan bases distintas. Elige una en el perfil de facturación.',
  INVOICING_TRM_001:
    'No se pudo obtener la TRM oficial para la fecha de la operación y no se indicó una tasa manual. Escribe la tasa de cambio en el documento: no se inventa ninguna, porque una tasa equivocada cambia el valor en pesos de la factura.',
  INVOICING_CURRENCY_001:
    'Para una divisa distinta del dólar hay que indicar la tasa de cambio a mano. La TRM oficial sólo cotiza dólar-peso, así que Vendix no puede derivar la equivalencia de otra moneda por su cuenta.',
  INVOICING_DATA_REQUEST_001:
    'La solicitud ya no está pendiente de procesar: puede que el proceso automático la haya tomado primero. Actualiza la lista para ver en qué estado quedó.',
  INVOICING_DATA_REQUEST_002:
    'El enlace para solicitar tu factura no es válido. Pídele a la tienda uno nuevo.',
  INVOICING_DATA_REQUEST_003:
    'El enlace para solicitar tu factura venció. Pídele a la tienda uno nuevo.',
  INVOICING_DATA_REQUEST_004:
    'Este enlace ya recibió tus datos y sólo se puede usar una vez. La tienda está emitiendo tu factura.',
  INVOICING_DATA_REQUEST_005:
    'Este cliente ya tiene registrado un tipo de documento distinto al que enviaste en el formulario. Corrígelo o actualiza el cliente.',
  INVOICING_DELIVERY_001:
    'Falta el correo de destino o no tiene un formato válido. Corrígelo e inténtalo de nuevo.',
  INVOICING_DELIVERY_002:
    'No se puede enviar una factura en borrador; primero debe emitirse.',
  INVOICING_DELIVERY_003:
    'El proveedor de correo no pudo enviar la factura. Inténtalo de nuevo en unos minutos.',
  INVOICING_CREDIT_NOTE_001:
    'La nota crédito supera el saldo que aún se puede acreditar de la factura original.',
  INVOICING_NOTE_SOURCE_001:
    'No se encontró, o es ambigua, la línea de la factura que corrige esta nota. Elige la línea correcta de la factura original.',
  INVOICING_NOTE_LIMIT_001:
    'La nota crédito supera lo que aún se puede acreditar de la línea o de la factura original.',
  INVOICING_FISCAL_COVERAGE_001:
    'Esta venta se cobró sin un documento fiscal emitido. Emite la factura o el documento equivalente.',
  FISCAL_IDENTITY_INCOMPLETE:
    'Falta completar la identidad fiscal de tu empresa antes de emitir. Ve al manejo fiscal y llena los datos que aparecen pendientes.',
  FISCAL_CONFIG_INCOMPLETE:
    'La configuración fiscal de esta entidad está incompleta.',
  FISCAL_AREA_INACTIVE:
    'Este módulo fiscal no está activo para tu tienda. Actívalo en el asistente fiscal antes de usarlo.',
  FISCAL_SCOPE_INVALID:
    'La operación no corresponde a la entidad fiscal actual.',
  FISCAL_RESOLUTION_MISSING:
    'Este documento se numera contra una Autorización de Numeración de la DIAN y no hay ninguna vigente. Regístrala en Facturación → Impuestos y numeración (en la organización, Resoluciones).',
  FISCAL_RESOLUTION_EXHAUSTED:
    'Se acabaron los consecutivos del rango que autorizó la DIAN. Registra un rango nuevo en Facturación → Impuestos y numeración (en la organización, Resoluciones).',
  FISCAL_NUMBERING_CONTENTION:
    'Otra operación cambió la numeración mientras se asignaba el consecutivo. No se asignó numeración; vuelve a intentarlo.',
  FISCAL_IDEMPOTENCY_CONFLICT:
    'El reintento fiscal no coincide con el envío original.',
  FISCAL_SEND_IN_PROGRESS:
    'Esta factura ya se está enviando a la DIAN. Espera unos segundos y revisa su estado antes de reintentar.',
  FISCAL_ACCOUNTING_BLOCKED:
    'La contabilidad fiscal está bloqueada hasta que exista aceptación DIAN.',
  FISCAL_PERIOD_CLOSED:
    'El periodo fiscal de esa fecha está cerrado y no admite movimientos. Reabre el periodo o usa una fecha dentro de un periodo abierto.',
  FISCAL_DOCUMENT_UNSUPPORTED:
    'Este tipo de documento fiscal aún no está implementado para DIAN propio.',
  FISCAL_VAT_NOT_RESPONSIBLE_001:
    'Esta tienda está registrada ante la DIAN como NO responsable de IVA, así que no puede asignar ni cobrar IVA. Si tu condición cambió, actualiza la responsabilidad fiscal (RUT) en el manejo fiscal antes de facturar con impuesto.',
  FISCAL_INC_NOT_RESPONSIBLE_001:
    'Tu negocio no es responsable del impuesto al consumo (INC), por eso no se puede asignar ni cobrar. Revisa las responsabilidades fiscales en la configuración fiscal.',
  ORD_SHIPPING_TAX_REPAIR_BLOCKED_001:
    'El impuesto del envío no se puede corregir en el estado actual de la orden.',
  FISCAL_UVT_INVOICE_REQUIRED:
    'Esta venta supera 5 UVT y requiere factura electrónica: identifica al comprador (documento y nombre) antes de cerrarla. El tiquete POS solo cubre ventas por debajo del tope.',
  FISCAL_ENCRYPTION_KEY_MISSING:
    'No se pudo guardar el dato protegido: falta la clave de cifrado fiscal del servidor. No se guardó nada a medias. Es una configuración del servidor, no un dato tuyo — reporta este caso a soporte.',
  ACC_FIND_002:
    'No encontramos el asiento contable. Puede que se haya eliminado.',
  ACC_FIND_003:
    'No encontramos el periodo fiscal. Puede que se haya eliminado.',
  CHART_ALREADY_SEEDED:
    'El plan de cuentas (PUC) ya fue creado para esta entidad fiscal. No lo vuelvas a sembrar; edita las cuentas existentes en el paso de PUC.',
  TAXES_ALREADY_SEEDED:
    'Los impuestos por defecto ya fueron creados para esta entidad fiscal. No los vuelvas a sembrar; edita los existentes en el paso de Impuestos de venta.',
  DIAN_CONFIG_001: 'No se encontró la configuración DIAN para esta tienda.',
  DIAN_CONFIG_002:
    'Ya existe una configuración DIAN con ese NIT y tipo de documento en este alcance. Edita la existente en lugar de crear otra.',
  DIAN_CONFIG_003:
    'Esta configuración no puede heredar la habilitación del software.',
  DIAN_CONFIG_004:
    'El PIN guardado no coincide con el del software ya habilitado. Corrígelo en Configuración DIAN › «Ajustar» › «Credenciales», guarda e inténtalo de nuevo.',
  DIAN_CONFIG_005:
    'En producción el Software ID y el Test Set ID deben tener el formato que entrega la DIAN. Cópialos de nuevo desde el portal de habilitación.',
  DIAN_CONFIG_006:
    'Falta el Test Set ID del software. Cópialo del portal de la DIAN en Configuración DIAN › «Ajustar» › «Credenciales», guarda y vuelve a heredar.',
  DIAN_CERT_001: 'El archivo de certificado es inválido.',
  DIAN_CERT_002: 'La contraseña del certificado es incorrecta.',
  DIAN_CERT_003: 'El certificado digital está vencido. Debes renovarlo.',
  DIAN_CERT_004: 'El certificado no coincide con el NIT de la entidad fiscal.',
  DIAN_TEST_SET_001:
    'Necesitas la evidencia del set de pruebas aprobado antes de pasar a producción.',
  DIAN_TEST_SET_002:
    'Ya hay un set de pruebas en curso ante la DIAN. Consulta su estado en lugar de reenviarlo: un reenvío consume otro bloque de números.',
  DIAN_TEST_SET_003:
    'A la resolución de numeración no le quedan suficientes números para el set de pruebas de tu modo de operación.',
  DIAN_TEST_SET_004:
    'Esta configuración no tiene ningún set de pruebas enviado que se pueda revisar o descartar.',
  DIAN_TEST_SET_005:
    'El set guardado es anterior al registro de claves por documento. Reenvíalo para poder diagnosticarlo factura por factura.',
  DIAN_TEST_SET_007:
    'Ese envío del set de pruebas ya no está disponible: pudo expirar o pertenecer a otra configuración fiscal. Vuelve a consultar el estado desde Facturación → Configuración DIAN.',
  DIAN_TEST_SET_008:
    'Hay dos resoluciones activas con el mismo número y rango, y no se puede saber cuál numera. Desactiva la duplicada en Facturación → Impuestos y numeración (en la organización, Resoluciones) antes de emitir: si ambas siguen activas, la que quede atrás repetirá consecutivos ya enviados y la DIAN rechazará todo lo que emita con ellos.',
  DIAN_TEST_SET_ALREADY_APPROVED:
    'La DIAN ya aprobó este set de pruebas para tu NIT y software, así que no se envió nada. Usa «Heredar habilitación» en la configuración DIAN de la tienda en lugar de repetirlo.',
  DIAN_TEST_SET_011:
    'Vendix todavía no puede enviar el set de pruebas de este tipo de documento. No se envió nada a la DIAN ni se gastó numeración.',
  DIAN_TEST_SET_012:
    'El set de pruebas solo usa numeración de pruebas del mismo tipo de documento. No se envió nada a la DIAN ni se gastó numeración; elige la numeración de pruebas que muestra el portal de la DIAN.',
  DIAN_SUPPORT_SET_001:
    'El set de documento soporte necesita al menos un documento, y no puede exigir más aceptados que enviados. Escribe las cantidades que muestra el portal de la DIAN.',
  DIAN_SUPPORT_SET_002:
    'El set de documento soporte se envía completo; la prueba de un solo documento es solo para facturas.',
  DIAN_SUPPORT_SET_003:
    'Las notas de ajuste esperan a que la DIAN acepte sus documentos soporte. Consulta el resultado e inténtalo de nuevo.',
  DIAN_SUPPORT_SET_004:
    'Revisa la numeración de pruebas: copia la resolución, el prefijo, el rango y las fechas que muestra el portal de la DIAN.',
  DIAN_SUPPORT_SET_005:
    'Este identificador del set de pruebas también está en otro documento electrónico de la empresa. Compáralos con el portal de la DIAN y corrige el equivocado.',
  DIAN_SUPPORT_SET_006:
    'Esta numeración es solo de pruebas y no sirve para documentos reales. Registra la numeración real que autorizó la DIAN.',
  DIAN_TEST_SET_009:
    'El NIT del emisor para el set de pruebas es distinto al NIT de la configuración DIAN. No se reservó numeración ni se llamó a la DIAN; corrige el NIT e inténtalo de nuevo.',
  DIAN_EVENT_001:
    'La factura no está aceptada por la DIAN o no tiene CUFE: no se puede registrar un evento RADIAN sobre ella.',
  DIAN_EVENT_002:
    'Ese código de evento RADIAN no está soportado. Solo están disponibles los eventos 030 a 034.',
  DIAN_EVENT_003:
    'Ese evento ya fue aceptado por la DIAN para esta factura. Registrarlo otra vez sería un duplicado.',
  DIAN_EVENT_004:
    'Los eventos RADIAN requieren la integración directa con la DIAN (software propio) activa en esta tienda.',
  DIAN_EVENT_005:
    'Al evento RADIAN le faltan datos que el anexo exige para su código: el tipo de operación, si el endoso es completo o en blanco, o los montos de la negociación. Complétalos antes de registrarlo: enviarlo incompleto gasta el consecutivo del evento y RADIAN lo rechaza igual.',
  DIAN_EVENT_006:
    'La aceptación tácita todavía no procede: el comercio debe haber registrado el recibo del bien o servicio y deben haber pasado 3 días hábiles sin reclamo ni aceptación expresa. Actualice desde la DIAN y vuelva a intentarlo.',
  DIAN_EVENT_007:
    'En las facturas de plataforma Vendix es el emisor: el acuse, el reclamo, el recibo y la aceptación expresa los registra el comercio. Vendix solo puede registrar la aceptación tácita.',
  DIAN_ENABLEMENT_001: 'Faltan requisitos para habilitar DIAN en producción.',
  DIAN_PROVIDER_OWN_SOFTWARE_REQUIRED:
    'Para emitir en producción, la configuración DIAN de esta tienda debe estar en modo "software propio". Cámbialo en Facturación → Configuración DIAN antes de pasar a producción.',
  DIAN_CONN_001: 'No se pudo conectar con la DIAN. Intenta de nuevo.',
  DIAN_SEND_001: 'La DIAN rechazo el documento.',
  DIAN_SEND_002: 'La solicitud a la DIAN agotó el tiempo de espera.',
  CPN_FIND_001:
    'Ese cupón no existe o ya no está activo. Verifica el código o elimina el cupón para continuar.',
  CPN_EXPIRED_001:
    'Este cupón ya no está vigente. Verifica las fechas o usa otro cupón.',
  CPN_LIMIT_001: 'Este cupón ya alcanzó el número máximo de usos permitidos.',
  CPN_LIMIT_002:
    'Este cliente ya usó este cupón. No se puede volver a aplicar.',
  CPN_MIN_001:
    'El subtotal de la venta no alcanza el mínimo que exige este cupón. Agrega más productos o usa otro cupón.',
  CPN_APPLY_001:
    'Este cupón no aplica a los productos del carrito. Revisa las condiciones del cupón o quítalo.',
  CPN_VALIDATE_001:
    'No se pudo validar el cupón. Revisa los datos e inténtalo de nuevo.',
  LAY_FIND_001: 'El plan separe no fue encontrado.',
  LAY_STATE_001:
    'No se puede realizar esta acción en el estado actual del plan.',
  LAY_PAYMENT_METHOD_REQUIRED_001:
    'Falta el medio de pago: elige cómo entró el dinero.',
  LAY_PAYMENT_METHOD_NOT_ALLOWED_001:
    'Ese medio no sirve para recibir dinero de un separado: elige otro, como efectivo o transferencia.',
  LAY_REQUEST_CHANGED_001:
    'El intento anterior sí se guardó. Revisa el separado antes de guardar otra vez con datos distintos.',
  LAY_PAYMENT_001: 'El monto del pago excede el saldo pendiente.',
  LAY_INSTALLMENT_001:
    'La suma de las cuotas no coincide con el saldo pendiente.',
  LAY_INSTALLMENT_002: 'La cuota seleccionada ya fue pagada.',
  LAY_INSTALLMENT_003: 'La cuota indicada no pertenece a este plan separe.',
  ADV_INSTALLMENT_001: 'Cuota no encontrada',
  ADV_INSTALLMENT_002: 'Esta cuota ya fue pagada',
  BANK_ACCOUNT_NOT_FOUND: 'No se encontró la cuenta bancaria.',
  BANK_ACCOUNT_DUPLICATE: 'Ya existe una cuenta bancaria con ese número.',
  BANK_RECONCILIATION_NOT_FOUND:
    'No encontramos la conciliación bancaria. Puede que se haya eliminado.',
  BANK_RECONCILIATION_ALREADY_COMPLETED:
    'Esta conciliación bancaria ya se completó y no se puede modificar.',
  BANK_RECONCILIATION_DIFFERENCE_NOT_ZERO:
    'No se puede completar la conciliación: todavía hay una diferencia. Concilia los movimientos pendientes hasta que la diferencia sea cero.',
  BANK_TRANSACTION_NOT_FOUND:
    'No encontramos el movimiento bancario. Puede que se haya eliminado.',
  BANK_TRANSACTION_ALREADY_RECONCILED:
    'Este movimiento bancario ya está conciliado.',
  BANK_RECONCILIATION_CASH_METHOD_REJECTED:
    'Este medio de pago no se liquida por una cuenta bancaria (por ejemplo, efectivo), por eso no se le puede asignar una.',
  UNSUPPORTED_STATEMENT_FORMAT:
    'El formato del extracto bancario no es compatible. Sube un archivo en un formato admitido.',
  FIXED_ASSET_NOT_FOUND:
    'No encontramos el activo fijo. Puede que se haya eliminado.',
  FIXED_ASSET_CATEGORY_NOT_FOUND:
    'No encontramos la categoría del activo fijo. Elige otra.',
  FIXED_ASSET_ALREADY_DISPOSED: 'Este activo ya fue dado de baja.',
  FIXED_ASSET_FULLY_DEPRECIATED: 'Este activo ya está depreciado por completo.',
  DEPRECIATION_ALREADY_EXISTS:
    'Ya existe el asiento de depreciación de este periodo.',
  DEPRECIATION_NO_OPEN_PERIOD:
    'No hay un periodo fiscal abierto para la fecha de la depreciación. Abre el periodo e inténtalo de nuevo.',
  BUDGET_NOT_FOUND:
    'No encontramos el presupuesto. Puede que se haya eliminado.',
  BUDGET_ALREADY_ACTIVE:
    'Ya hay un presupuesto activo para este periodo y esta tienda. Ciérralo antes de activar otro.',
  BUDGET_NOT_DRAFT: 'Solo se pueden modificar presupuestos en borrador.',
  BUDGET_CANNOT_APPROVE: 'Solo se pueden aprobar presupuestos en borrador.',
  BUDGET_CANNOT_ACTIVATE: 'Solo se pueden activar presupuestos aprobados.',
  BUDGET_CANNOT_CLOSE: 'Solo se pueden cerrar presupuestos activos.',
  CONSOLIDATION_SESSION_NOT_FOUND:
    'No encontramos la consolidación. Puede que se haya eliminado.',
  CONSOLIDATION_NOT_MULTI_STORE:
    'La consolidación solo está disponible para organizaciones con más de una tienda.',
  CONSOLIDATION_SESSION_NOT_DRAFT:
    'Solo se puede iniciar una consolidación que esté en borrador.',
  CONSOLIDATION_SESSION_ALREADY_COMPLETED:
    'Esta consolidación ya se completó y no se puede modificar.',
  INTERCOMPANY_TRANSACTION_NOT_FOUND:
    'No encontramos la transacción entre empresas. Puede que se haya eliminado.',
  CONSOLIDATION_ADJUSTMENTS_NOT_BALANCED:
    'Los ajustes de consolidación no cuadran: el débito debe ser igual al crédito.',
  ICA_RATE_NOT_FOUND: 'No se encontró tarifa ICA para el municipio.',
  ICA_STORE_NO_ADDRESS: 'La tienda no tiene dirección con código de municipio.',
  WHT_CONCEPT_NOT_FOUND: 'No se encontró el concepto de retención.',
  WHT_CONCEPT_DUPLICATE: 'Ya existe un concepto con ese código.',
  WHT_CALCULATION_ERROR: 'Error al calcular la retención.',
  EXO_REPORT_NOT_FOUND: 'No se encontró el reporte exógeno.',
  EXO_INVALID_FORMAT: 'Código de formato exógeno inválido.',
  EXO_GENERATION_FAILED: 'Error al generar el reporte exógeno.',
  EXO_VALIDATION_ERRORS: 'Se encontraron errores de completitud en los datos.',
  AI_AGENT_001: 'El asistente llegó a su límite de pasos para esta petición.',
  AI_AGENT_002: 'El asistente tardó demasiado en responder.',
  AI_AGENT_003: 'No se pudo completar la consulta.',
  AI_AGENT_004: 'Tu usuario no tiene permiso para esta acción.',
  AI_AGENT_005: 'Este cambio necesita tu aprobación.',
  AI_EMBED_002: 'No se encontró información relacionada.',
  DSP_FIND_001: 'Remisión no encontrada',
  DSP_VALIDATE_001: 'Transición de estado no válida para esta remisión',
  DSP_VALIDATE_002: 'Stock insuficiente para confirmar la remisión',
  DSP_VALIDATE_003: 'El cliente no está activo',
  DSP_VALIDATE_004: 'La remisión solo puede modificarse en estado borrador',
  DSP_VALIDATE_005:
    'La cantidad a despachar excede la cantidad pendiente del pedido',
  DSP_ORDER_STATE_001:
    'Esta orden no admite remisión en su estado actual. Revísala antes de despacharla.',
  DISPATCH_ROUTE_STOP_ALREADY_PAID:
    'Esta orden ya está pagada: no hay nada que recaudar. Entrégala con recaudo 0.',
  DISPATCH_ROUTE_STOP_CARD_TERMINAL_DUE:
    'Esta orden se cobra con datáfono: registra el cobro con «Registrar pago» en la orden y deja el recaudo de la ruta en 0.',
  DISPATCH_ROUTE_STOP_ALREADY_SETTLED:
    'Esta parada ya fue liquidada con otro resultado.',
  DISPATCH_ROUTE_BATCH_INVALID:
    'No se liquidó ninguna parada: una o más no pasaron la validación. Revisa el detalle y vuelve a confirmar.',
  DISPATCH_ROUTE_COLLECTION_MISMATCH:
    'El recaudo no cuadra con el saldo pendiente de la orden.',
  DISPATCH_NOTE_VOID_INVOICED_REQUIRES_CREDIT_NOTE:
    'La remisión ya está facturada y no se puede anular directamente. Emite una nota crédito o haz la devolución desde el detalle de la orden.',
  LOYALTY_NOT_AVAILABLE:
    'La tarjeta de fidelidad no está disponible para esta tienda.',
  LOYALTY_PROGRAM_NOT_FOUND: 'Esa tarjeta de fidelidad no existe en esta tienda.',
  LOYALTY_PROGRAM_NOT_OWNER: 'Solo la tienda que creó la tarjeta puede cambiarla.',
  LOYALTY_PROGRAM_STATE:
    'La tarjeta de fidelidad cambió de estado. Vuelve a abrir la pantalla.',
  LOYALTY_STORE_HAS_PROGRAM: 'Esa tienda ya tiene una tarjeta de fidelidad.',
  LOYALTY_RULES_INVALID: 'Revisa las reglas de la tarjeta de fidelidad.',
  LOYALTY_STORE_ITEMS_MISSING:
    'Falta elegir los productos equivalentes de cada tienda.',
  LOYALTY_SHARE_FORBIDDEN:
    'Necesitas permiso para configurar la fidelidad en las dos tiendas.',
  LOYALTY_REWARD_VARIANT_IN_USE:
    'Esa presentación es un premio de la tarjeta de fidelidad. Cambia el premio primero.',
  LOYALTY_ADJUST_NOT_ALLOWED: 'No se pudo corregir el avance de esta tarjeta.',
  LOYALTY_CARD_NOT_FOUND:
    'Esta tarjeta no está disponible. Actívala de nuevo en la tienda.',
  LOYALTY_CARD_STORE_LEFT:
    'Esta tienda ya no tiene esta tarjeta. Los premios ganados se reclaman en las otras sedes de la promoción.',
  LOYALTY_TERMS_CHANGED:
    'Las condiciones de la tarjeta cambiaron. Léelas de nuevo y vuelve a activarla.',
  LOYALTY_ENROLL_BUSY:
    'Hay muchas activaciones en este momento. Espera un minuto e intenta de nuevo.',
  LOYALTY_CARD_CUSTOMER_REQUIRED:
    'Varios clientes tienen ese celular. Elige de quién es la tarjeta.',
  LOYALTY_WALLET_NOT_AVAILABLE:
    'Por ahora no se puede guardar en la billetera. Tu tarjeta sigue en este enlace.',
  LOYALTY_WALLET_FAILED:
    'No pudimos conectar con la billetera. Tu tarjeta sigue en este enlace; intenta de nuevo en unos minutos.',
  LOYALTY_ENCRYPTION_KEY_MISSING:
    'No se pudo proteger el dato de la tarjeta de fidelidad: falta una clave del servidor. Reporta este caso a soporte.',
  LOYALTY_ISSUER_NOT_FOUND:
    'Ese emisor de billetera no existe.',
  LOYALTY_ISSUER_KEY_INVALID:
    'Ese archivo no es una clave de cuenta de servicio de Google. Descárgalo de nuevo en formato JSON.',
  LOYALTY_ISSUER_CHECK_FAILED:
    'La prueba del emisor falló. Revisa el motivo e inténtalo otra vez.',
  LOYALTY_ISSUER_REVOKED:
    'Google rechazó la clave de este emisor. Sube una clave nueva.',
  LOYALTY_ISSUER_ACTIVE_EXISTS:
    'Ya hay otro emisor activo para esa organización. Desactívalo primero.',
  LOYALTY_ISSUER_HAS_PASSES:
    'Este emisor ya tiene tarjetas guardadas: su ID no se puede cambiar. Crea otro emisor.',
  LOYALTY_ISSUER_CHANGED:
    'Otra persona cambió este emisor. Vuelve a abrirlo e inténtalo otra vez.',
  LOYALTY_REWARD_NOT_FOUND:
    'No se encontró ese premio.',
  LOYALTY_REWARD_TAKEN:
    'Este premio ya se usó en otra venta.',
  LOYALTY_REWARD_EXPIRED:
    'Este premio venció. Quítalo de la venta para poder cobrarla.',
  LOYALTY_REWARD_VOID:
    'Este premio ya no vale: se devolvió la compra con la que se ganó.',
  LOYALTY_REWARD_OTHER_CUSTOMER:
    'Este premio es de otro cliente. Elige en la venta al dueño de la tarjeta.',
  LOYALTY_REWARD_NOT_YOURS:
    'Este premio es de otra persona. Solo puede usarlo el dueño de la tarjeta.',
  LOYALTY_REWARD_SIGN_IN:
    'Entra con tu cuenta, o muestra tu tarjeta una vez en la caja, para usar tus premios en línea.',
  LOYALTY_REWARD_SAME_SALE:
    'Este premio se ganó con esta misma compra. Se puede usar en la próxima.',
  LOYALTY_REWARD_STORE:
    'Este premio no se puede usar en esta sede.',
  LOYALTY_REWARD_CARD_BLOCKED:
    'La tarjeta de fidelidad de este cliente está bloqueada.',
  LOYALTY_REWARD_CARD_REQUIRED:
    'Escanea la tarjeta del cliente para usar el premio.',
  LOYALTY_REWARD_STORE_CREDIT:
    'Este premio es saldo a favor: se usa como medio de pago.',
  LOYALTY_REWARD_PRODUCT_MISSING:
    'Agrega a la venta el producto del premio.',
  MCP_UNAUTHORIZED: 'La llave de la conexión no es válida.',
  MCP_DISABLED:
    'La conexión con inteligencias artificiales está apagada en esta tienda.',
  MCP_PLAN_INACTIVE:
    'El plan de la tienda no está activo. Al ponerse al día, la conexión vuelve sola.',
  MCP_ORIGIN_NOT_ALLOWED: 'Este sitio no puede usar la conexión.',
  MCP_RATE_LIMITED:
    'Demasiadas consultas seguidas. Intenta de nuevo en un momento.',
  MCP_UNAVAILABLE:
    'La conexión no está disponible en este momento. Intenta de nuevo.',
  MCP_CONNECTION_NOT_FOUND: 'No se encontró la conexión.',
  MCP_CONNECTION_LIMIT_USER:
    'Ya tienes 5 conexiones activas en esta tienda. Desconecta una en Conectores › Inteligencia artificial (MCP) para crear otra.',
  MCP_CONNECTION_LIMIT_STORE:
    'Esta tienda llegó al máximo de 50 conexiones activas.',
  MCP_PASSWORD_INVALID: 'La contraseña no es correcta.',
  MCP_TOO_MANY_ATTEMPTS:
    'Demasiados intentos con la contraseña. Espera 15 minutos.',
  BULK_PROD_FILE_INVALID: 'El archivo subido no es válido o está corrupto.',
  BULK_PROD_EMPTY_FILE: 'El archivo no contiene filas de datos.',
  BULK_PROD_LIMIT_EXCEEDED:
    'Se excedió el límite máximo de 10.000 productos por carga.',
  BULK_PROD_SESSION_EXPIRED:
    'La sesión de análisis expiró. Suba el archivo nuevamente.',
  BULK_PROD_VALIDATE_001:
    'Uno de los valores tiene un formato inválido. Verifique campos como marca o categoría.',
  BULK_JOB_NOT_FOUND: 'No encontramos esa carga.',
  INV_SCAN_AI_FAIL:
    'No pudimos leer la factura. Vuelve a intentarlo; si persiste, sube una foto más nítida o carga los productos manualmente.',
  INV_SCAN_PARSE_FAIL:
    'La lectura de la factura llegó dañada. Vuelve a intentarlo con una imagen más nítida.',
  INV_SCAN_INCOMPLETE:
    'No se pudieron leer los datos mínimos de la factura (proveedor y productos). Sube una imagen más nítida o la página donde aparece el detalle de los productos.',
  INV_SCAN_NO_FILE: 'Selecciona la factura que quieres escanear.',
  INV_SCAN_INVALID_FILE:
    'Formato no soportado. Sube la factura como JPG, PNG, WebP o PDF.',
  MEMBER_SCAN_NO_FILE: 'Sube una foto o un PDF con la lista de socios.',
  MEMBER_SCAN_INVALID_FILE:
    'Formato no soportado. Usa una imagen (JPG, PNG, WebP), un PDF, Excel (xlsx, xls) o CSV.',
  MEMBER_SCAN_AI_FAIL:
    'No se pudo analizar la lista por un problema del servicio. Intenta de nuevo.',
  MEMBER_SCAN_PARSE_FAIL:
    'No pudimos leer la lista de socios. Intenta con un archivo más nítido.',
  RTSCAN_AI_FAIL:
    'No se pudo analizar la planilla por un problema del servicio. Intenta de nuevo.',
  RTSCAN_PARSE_FAIL:
    'No pudimos leer la planilla. Intenta con una foto más nítida y completa.',
  RTSCAN_NO_FILE: 'Sube una foto o un PDF de la planilla.',
  RTSCAN_INVALID_FILE: 'Formato no soportado. Usa JPG, PNG, WebP o PDF.',
  RTSCAN_MATCH_001:
    'Una fila de la planilla no coincide con ninguna parada de la ruta. Revisa que sea la planilla correcta.',
  RTSCAN_CONFIRM_INVALID:
    'No se aplicó ningún cambio: hay datos de la planilla fuera de rango o incompletos (monto, confianza o motivo). Corrígelos y vuelve a confirmar.',
  RUT_SCAN_AI_FAIL:
    'La IA no pudo leer el RUT. Intenta con una foto más nítida o escribe los datos a mano.',
  RUT_SCAN_PARSE_FAIL:
    'La IA respondió algo que no se pudo interpretar. Intenta de nuevo o escribe los datos a mano.',
  RUT_SCAN_NO_FILE: 'Sube una foto o un PDF del RUT.',
  RUT_SCAN_INVALID_FILE: 'Formato no soportado. Usa JPG, PNG, WebP o PDF.',
  RESOLUTION_SCAN_AI_FAIL:
    'La IA no pudo leer la resolución. Intenta con una foto más nítida o escribe los datos a mano.',
  RESOLUTION_SCAN_PARSE_FAIL:
    'La IA respondió algo que no se pudo interpretar. Intenta de nuevo o escribe los datos a mano.',
  RESOLUTION_SCAN_NO_FILE: 'Sube una foto o un PDF de la resolución DIAN.',
  RESOLUTION_SCAN_INVALID_FILE:
    'Formato no soportado. Usa JPG, PNG, WebP o PDF.',
  HABILITATION_SCAN_AI_FAIL:
    'La IA no pudo leer los documentos de habilitación. Intenta con fotos más nítidas o escribe los datos a mano.',
  HABILITATION_SCAN_PARSE_FAIL:
    'La IA respondió algo que no se pudo interpretar. Intenta de nuevo o escribe los datos a mano.',
  HABILITATION_SCAN_NO_FILE:
    'Sube al menos una foto o PDF de la habilitación DIAN.',
  HABILITATION_SCAN_INVALID_FILE:
    'Formato no soportado. Usa JPG, PNG, WebP o PDF.',
  HABILITATION_SCAN_TOO_MANY_FILES:
    'Máximo 3 documentos por escaneo. Quita alguno e inténtalo de nuevo.',
  INVOICE_DRAFT_SCAN_NO_FILES:
    'Sube al menos un documento (PDF o imagen) para que FacturIA complete la factura.',
  INVOICE_DRAFT_SCAN_TOO_MANY_FILES:
    'Máximo 6 documentos por escaneo. Quita alguno e inténtalo de nuevo.',
  INVOICE_DRAFT_SCAN_UNSUPPORTED_TYPE:
    'Formato no soportado. Usa PDF, JPG, PNG o WebP (Word y Excel no se aceptan).',
  INVOICE_DRAFT_SCAN_PARSE_FAIL:
    'La IA respondió algo que no se pudo interpretar. Intenta de nuevo o captura la factura a mano.',
  INVOICE_DRAFT_SCAN_AI_FAILED:
    'La IA no pudo leer los documentos. Intenta con archivos más nítidos o captura la factura a mano.',
  INVOICE_DRAFT_SCAN_NOT_READY:
    'El escáner de facturas no está disponible en este momento. Captura la factura a mano o inténtalo más tarde.',
  INVOICE_DRAFT_SCAN_PLATFORM_FORBIDDEN:
    'El escáner de facturas de la plataforma sólo está disponible para el superadministrador de la plataforma (sin tienda seleccionada).',
  META_FIND_001: 'Campo de metadata no encontrado.',
  META_CREATE_001: 'Error al crear el campo de metadata.',
  META_DUP_001: 'Ya existe un campo con esa clave para este tipo de entidad.',
  META_VALIDATE_001: 'El valor de metadata no es válido.',
  META_DEL_001:
    'Este campo está siendo usado en una plantilla. Elimínalo de la plantilla primero.',
  DCOL_FIND_001: 'Plantilla de recolección no encontrada.',
  DCOL_FIND_002: 'Formulario no encontrado.',
  DCOL_TOKEN_001: 'El enlace del formulario es inválido o ha expirado.',
  DCOL_TOKEN_002: 'Este formulario ya fue completado.',
  DCOL_CREATE_001: 'Error al crear el formulario.',
  DCOL_DELETE_001:
    'No se puede eliminar una plantilla que tiene formularios enviados.',
  DCOL_PRODUCT_001:
    'El formulario de recepción solo se puede vincular a servicios de esta tienda.',
  DCOL_CRM_002:
    'Otra plantilla se marcó como predeterminada del CRM al mismo tiempo. Intenta de nuevo.',
  CUST_HISTORY_001: 'Historial del cliente no encontrado.',
  CUST_HISTORY_002: 'Reserva no encontrada en el historial.',
  CUST_HISTORY_003: 'Nota no encontrada.',
  STATION_001:
    'El servicio, el profesional y la estación elegidos no son compatibles.',
  STATION_002: 'Ese horario de la estación ya fue tomado. Elige otro horario.',
  STATION_003:
    'El profesional ya tiene ocupado ese horario. Elige otro horario.',
  STATION_005: 'La estación ya tiene una atención abierta.',
  STATION_006:
    'La atención cambió mientras la editabas o no admite esa acción. Recarga e intenta de nuevo.',
  STATION_007:
    'Faltan datos obligatorios del cliente o de la ficha del servicio.',
  STATION_004: 'La estación no existe en esta tienda.',
  STATION_008: 'Ese horario se cruza con otra asignación. Elige otro horario.',
  STATION_009:
    'La duración o el horario elegido no es válido para esta estación (o ya pasó). Revisa la hora de inicio y de fin.',
  STATION_011: 'El apartado de tu reserva venció. Vuelve a elegir el horario.',
  STATION_012:
    'Este servicio se reserva con una estación: elige un horario con estación disponible.',
  STATION_INDUSTRY_001:
    'No disponible en tu industria. Estaciones de servicio aplica solo a tiendas de servicios.',
  STATION_013:
    'La atención incluye campos que no pertenecen al formulario de recepción del servicio.',
  STATION_014:
    'Para usar el QR público, configura y activa un dominio en Configuración > Dominios.',
  STATION_016:
    'Ese horario está fuera del horario de atención. Elige un horario dentro de la jornada de la estación.',
  STATION_017:
    'La duración del servicio debe ser múltiplo del bloque de reserva de la estación.',
  STATION_018:
    'La estación asignada a este profesional no puede atender esta reserva. Elige otra estación.',
  BOOK_CONFIRM_001: 'El enlace de confirmación es inválido o ha expirado.',
  BOOK_CONFIRM_002: 'Este enlace ya fue utilizado.',
  BOOK_CHECKIN_001: 'La reserva debe estar confirmada para hacer check-in.',
  BOOK_CHECKIN_002: 'Ya se realizo el check-in para esta reserva.',
  EMAIL_TPL_001: 'Plantilla de email no encontrada.',
  ORD_SHIP_LOCKED_001:
    'No es posible cambiar el método: la orden ya fue enviada.',
  SUBSCRIPTION_001: 'Esta tienda no tiene una suscripción activa.',
  SUBSCRIPTION_002: 'La suscripción está en borrador; debe activarse.',
  SUBSCRIPTION_003: 'La suscripción fue cancelada o expiró.',
  SUBSCRIPTION_004:
    'La tienda no tiene una suscripción activa para funciones de IA.',
  SUBSCRIPTION_005: 'Esta función no está incluida en tu plan actual.',
  SUBSCRIPTION_006: 'Se agotó la cuota de IA para este periodo de facturación.',
  AI_POOL_001:
    'Tu tienda alcanzó el tope de IA de su plan. La IA se reactiva cuando se renueve esa ventana, o compra una recarga en Suscripción.',
  SUBSCRIPTION_007:
    'Tu suscripción está vencida; algunas funciones de IA están limitadas.',
  SUBSCRIPTION_008: 'Suscripción suspendida por falta de pago.',
  SUBSCRIPTION_009: 'Suscripción bloqueada. Regulariza tu pago para continuar.',
  SUBSCRIPTION_010: 'El plan seleccionado no es válido.',
  SUBSCRIPTION_011:
    'El plan de tu tienda fue retirado del catálogo. Elige un plan vigente para continuar operando.',
  SUBSCRIPTION_FISCAL_001:
    'Por favor ingresa los datos de facturación de tu empresa para continuar con la suscripción.',
  SUBSCRIPTION_FISCAL_002:
    'Los datos de facturación ingresados presentan inconsistencias. Por favor revísalos antes de continuar con el pago.',
  SUBSCRIPTION_INTERNAL_ERROR:
    'Ocurrió un error al procesar tu suscripción. Intenta de nuevo.',
  SUBSCRIPTION_VALIDATION:
    'Hay datos faltantes o inválidos. Revisa los campos del formulario.',
  SUBSCRIPTION_PAY_001:
    'No se pudo procesar el pago de la suscripción. Verifica tu método de pago.',
  SUBSCRIPTION_PRORATION_001:
    'No se pudo calcular el ajuste prorrateado del cambio de plan.',
  SUBSCRIPTION_PROMO_002:
    'Este plan promocional ya no es elegible para tu tienda.',
  SUBSCRIPTION_TOKEN_INVALID:
    'El método de pago caducó o no es válido. Reemplaza la tarjeta para continuar.',
  SUBSCRIPTION_CARD_DECLINED:
    'Tu tarjeta fue rechazada. Verifica los datos o usa otro medio de pago.',
  SUBSCRIPTION_PROVIDER_UNAVAILABLE:
    'La pasarela de pago no responde. Inténtalo nuevamente en unos minutos.',
  SUBSCRIPTION_GATEWAY_003:
    'Pagos no disponibles temporalmente. La pasarela de Vendix no está activa; contacta al soporte.',
  PARTNER_001: 'Esta organización no es un partner revendedor.',
  PARTNER_002: 'El margen supera el máximo permitido por el plan base.',
  PARTNER_003:
    'No puedes habilitar funciones que no están incluidas en el plan base.',
  PARTNER_004: 'Este pago de comisiones ya fue procesado.',
  PROMOTION_INVALID_001:
    'La promoción no es válida, no está activa o está fuera de sus fechas.',
  PROMOTION_NOT_TODAY_001:
    'Esta promoción no aplica hoy. Revisa los días en que está disponible.',
  PROMOTION_USAGE_LIMIT_001: 'La promoción ya alcanzó su límite de usos.',
  PROMOTION_CUSTOMER_LIMIT_001:
    'El cliente ya alcanzó el límite de usos de esta promoción.',
  PROMOTION_MIN_PURCHASE_001:
    'El carrito no alcanza la compra mínima de la promoción.',
  PROMOTION_NOT_APPLICABLE_001:
    'La promoción no aplica a los productos del carrito.',
  PROMOTION_CODE_DUP_001:
    'Ese código ya lo usa un cupón u otra promoción de la tienda.',
  PROMOTION_STATE_001:
    'Una promoción cancelada no se puede reactivar. Crea una nueva.',
  PROMO_001: 'El plan promocional ya no es elegible.',
  PROMO_NOT_ELIGIBLE:
    'El cupón no aplica para esta tienda. Verifica el código o las condiciones del cupón.',
  PLAN_001: 'Este plan está archivado y no acepta nuevas suscripciones.',
  PLAN_002: 'Este plan no está disponible para reventa.',
  TRIAL_001: 'Tu periodo de prueba termino. Elige un plan para continuar.',
  FISCAL_SCOPE_INVALID_VALUE:
    'El alcance fiscal indicado no es válido. Elige si la fiscalidad se maneja por tienda o por organización.',
  FISCAL_SCOPE_INVALID_COMBINATION:
    'Esa combinación de alcance operativo y alcance fiscal no es válida. Revisa cómo opera la organización antes de cambiar el manejo fiscal.',
  FISCAL_SCOPE_CHANGE_BLOCKED:
    'No se puede cambiar el alcance fiscal todavía: hay condiciones previas sin resolver. Revisa los motivos señalados y corrígelos antes de reintentar.',
  FISCAL_SCOPE_SCHEDULE_UNAVAILABLE:
    'El cambio no se puede programar todavía. Revisa lo que falta e inténtalo de nuevo.',
  FISCAL_SCOPE_SCHEDULE_NOT_FOUND:
    'No hay ningún cambio programado. Actualiza la página para ver el estado actual.',
  FISCAL_SCOPE_FORCE_REASON_REQUIRED:
    'Forzar el cambio de alcance fiscal exige escribir el motivo. Explícalo antes de continuar: queda registrado en la auditoría fiscal.',
  FISCAL_SCOPE_ACCOUNTING_ENTITY_NOT_FOUND:
    'Esa entidad contable no existe o no pertenece a esta organización. Elige una de las entidades fiscales de la organización.',
  FISCAL_STATUS_LOCKED:
    'El manejo fiscal está bloqueado porque ya existen documentos fiscales emitidos. Esta configuración ya no se puede modificar.',
  FISCAL_STATUS_INVALID_TRANSITION:
    'No se puede cambiar el estado fiscal desde el estado actual. Refresca la página y vuelve a intentarlo.',
  FISCAL_STATUS_WIZARD_STEP_INVALID:
    'Ese paso del asistente fiscal no existe. Recarga la página y retoma el asistente desde donde quedó.',
  FISCAL_STATUS_DEACTIVATION_BLOCKED:
    'No se puede desactivar el manejo fiscal: hay operaciones que dependen de él. Revisa los motivos señalados antes de reintentar.',
  FISCAL_STATUS_CONCURRENT_UPDATE:
    'Otra persona cambió el estado fiscal mientras editabas. Recarga la página para ver el estado actual y vuelve a aplicar tu cambio.',
  FISCAL_STATUS_PERMISSION_DENIED:
    'No tienes permiso para cambiar el estado fiscal de esta entidad. Solicítalo a un administrador de la organización.',
  FISCAL_STATUS_INCOMPLETE:
    'No se puede activar: faltan pasos por completar. Revisa los datos marcados como pendientes.',
  HELP_ARTICLE_NOT_FOUND: 'El artículo no fue encontrado.',
  HELP_CATEGORY_NOT_FOUND: 'La categoría no fue encontrada.',
  HELP_CATEGORY_HAS_ARTICLES:
    'No se puede eliminar la categoría porque tiene artículos asociados. Reasigna o elimina los artículos primero.',
  HELP_IMAGE_REQUIRED: 'Debes seleccionar una imagen.',
  HELP_IMAGE_TYPE_INVALID:
    'Tipo de imagen no soportado. Usa JPEG, PNG, WebP, GIF, BMP, TIFF, SVG, HEIC o AVIF.',
  HELP_IMAGE_TOO_LARGE: 'La imagen supera el tamaño máximo permitido (10 MB).',
  RECIPE_NOT_FOUND: 'Receta no encontrada.',
  TABLE_NOT_FOUND: 'No se encontró esa mesa.',
  TABLE_SESSION_CUSTOMER_REQUIRED:
    'Faltan los datos del cliente para abrir la cuenta de la mesa.',
  TABLE_SESSION_ITEM_NOT_REMOVABLE:
    'La orden ya fue cobrada. Usa Reembolso para devolver el plato; la cancelación no devuelve el dinero.',
  KITCHEN_TICKET_NOT_FOUND: 'Ticket de cocina no encontrado.',
  CASH_REGISTER_DISABLE_001:
    'No se puede deshabilitar la caja registradora: hay sesiones de caja abiertas. Ciérralas en Finanzas › Cajas antes de continuar.',
  CASH_REGISTER_OPEN_SESSION_001:
    'La caja tiene un turno abierto. Ciérralo antes de desactivarla.',
  CASH_REGISTER_CODE_INACTIVE_001:
    'Ese código es de una caja desactivada. Actívala de nuevo o usa otro código.',
  CASH_SESSION_EXPECTED_STALE_001:
    'El efectivo esperado cambió mientras contabas el arqueo. Revisa el resumen actualizado antes de cerrar la caja.',
  PLATFORM_FISCAL_SCOPE_MISSING:
    'Falta definir la organización de la plataforma para facturar. Avisa al administrador de la plataforma.',
  CRM_DATA_SHEET_003:
    'Ese tipo de archivo no se permite. Sube una imagen, un PDF o un documento de Office, texto o CSV.',
  RATE_LIMIT_001:
    'Se hicieron demasiadas consultas seguidas. Espera unos segundos.',
  VALIDATION_FILE_TYPE:
    'Ese tipo de archivo no se admite. Usa JPG, PNG, WebP o PDF.',
  PRINT_FORMAT_NOT_FOUND_001: 'Ese formato de impresión no existe.',
  PRINT_TEMPLATE_NOT_FOUND_001: 'No se encontró esa plantilla de impresión.',
  PRINT_TEMPLATE_SYSTEM_PROTECTED_001:
    'Las plantillas del sistema no se pueden cambiar ni borrar. Duplica una para editarla.',
  PRINT_TEMPLATE_ACCESS_DENIED_001:
    'No tienes acceso a esa plantilla de la organización.',
  PRINT_CONFIG_VALIDATION_001:
    'La plantilla de impresión tiene datos que no son válidos.',
  PRINT_DOCUMENT_NOT_FOUND_001:
    'No se encontró el documento que se quiere imprimir.',
  PAY_RECEIPT_NOT_FOUND_001: 'Ese pago no tiene comprobante cargado.',
  PAY_METHOD_MISCONFIGURED:
    'El método de pago está mal configurado. Revísalo en Configuración › Métodos de pago.',
  PAY_REFUND_USE_ORDER_FLOW:
    'Los pagos de mostrador (efectivo, transferencia, datáfono) y con billetera se devuelven desde la orden, no desde el pago.',
  PAY_MULTI_TENDER_SUM_MISMATCH:
    'La suma de los medios de pago no coincide con el total por cobrar.',
  PAY_MULTI_TENDER_METHOD_NOT_ALLOWED:
    'Ese medio no se puede combinar en un pago dividido: solo se admiten medios directos.',
  PAY_MULTI_TENDER_MULTIPLE_CASH:
    'Un pago dividido admite una sola parte en efectivo.',
  PAY_MULTI_TENDER_CASH_INSUFFICIENT:
    'El efectivo recibido es menor que la parte que se paga en efectivo.',
  PAY_CREDIT_EXCEEDS_BALANCE:
    'El abono supera el saldo pendiente, contando los pagos en línea por confirmar.',
  PAY_CREDIT_IDEMPOTENCY_CONFLICT: 'Ese abono ya se registró con otros datos.',
  PAY_CREDIT_DISCARD_UNVERIFIED:
    'No se pudo consultar ese pago en línea, así que no se descartó.',
  PAY_PARTIAL_NOT_ALLOWED_001:
    'Solo se puede abonar a una orden que está pendiente de pago. Cobra el saldo completo.',
  PAYMENT_SOURCE_NOT_FOUND: 'No se encontró esa tarjeta guardada.',
  PAYMENT_SOURCE_REVOKED: 'El banco revocó esa tarjeta. Registra otra.',
  PAYMENT_SOURCE_NOT_AVAILABLE:
    'Esa tarjeta no está disponible para cobros. Registra otra.',
  PAYMENT_METHOD_NOT_MIGRATED:
    'Hay que volver a registrar esa tarjeta antes de usarla.',
  QUOTE_DESTINATION_001:
    'El destino de una cotización no se puede cambiar después de crearla.',
  QUOTE_CONTRACT_001: 'Esa cotización ya tiene un contrato.',
  ORD_DELIVERED_REVERSAL_REASON_REQUIRED_001:
    'Falta el motivo para devolver a preparación una orden entregada.',
  ORD_DELIVERED_REVERSAL_OWNER_001:
    'Una orden entregada solo vuelve a preparación desde la cocina.',
  POS_PARTIAL_NOT_ALLOWED_001:
    'El pago parcial solo se admite en una venta de contado que se cobra ahora.',
  POS_PARTIAL_AMOUNT_001: 'El pago parcial necesita un valor mayor que 0.',
  POS_BOOKING_NOT_FOUND: 'Esa reserva no pertenece a esta orden.',
  ORD_TITULAR_OPEN_RECEIVABLE_001:
    'No se puede cambiar el cliente: la orden tiene saldo por cobrar.',
  ORD_EDIT_PAY_NOT_ALLOWED_001:
    'Para cobrar esta orden hace falta un cliente: la tienda no permite ventas anónimas.',
  ORD_EDIT_TOTALS_ROLLBACK_001:
    'No se guardó el cambio: los totales de la orden no cuadraron.',
  ORD_ITEM_NOTES_NOT_FOUND_001: 'Ese producto no está en la orden.',
  ORD_ITEM_NOTES_CANCELLED_001:
    'No se pueden cambiar las notas de un producto cancelado.',
  ORD_PAYMENT_CANCEL_INVOICED_001:
    'La orden ya tiene factura ante la DIAN: el pago no se anula, se hace una devolución con nota crédito.',
  INV_MOVEMENT_LOCATION_001:
    'Falta la bodega de origen o de destino que pide ese movimiento.',
  INV_LOCATION_NOT_IN_STORE: 'Esa bodega no es de esta tienda.',
  INV_LOCATION_NOT_IN_ORG: 'Esa bodega no es de esta organización.',
  INV_DEFAULT_LOCATION_DELETE_BLOCKED:
    'No se puede eliminar la bodega principal de la tienda. Marca otra como principal primero.',
  INV_NO_DEFAULT_LOCATION:
    'La tienda no tiene bodega principal, así que hay que decir en cuál bodega.',
  INV_SESSION_CLOSED:
    'La caja no está abierta, y de ella sale la bodega de la venta.',
  INV_SESSION_STORE_MISMATCH: 'Esa caja no es de esta tienda.',
  INV_CROSS_STORE_TRANSFER_FORBIDDEN:
    'Esta tienda lleva inventario independiente: no se puede trasladar a otra tienda.',
  INV_CROSS_STORE_TRANSFER_PERMISSION:
    'Tu usuario no tiene permiso para traslados entre tiendas.',
  INV_TRANSFER_VALIDATE_001:
    'La bodega de origen y la de destino deben ser distintas.',
  INV_TRANSFER_STOCK_001:
    'En la bodega de origen no alcanzan las existencias de uno o más productos.',
  INV_TRANSFER_STATUS_001:
    'La transferencia no admite ese paso en su estado actual.',
  INV_TRANSFER_FIND_001: 'No se encontró esa transferencia.',
  INV_TRANSFER_EXTERNAL_REQUIRES_DISPATCH_NOTE:
    'Un traslado a un destino externo necesita remisión.',
  INV_TRANSFER_QUICK_EXTERNAL_FORBIDDEN:
    'El traslado inmediato solo sirve entre bodegas propias.',
  INV_TRANSFER_NOT_DISPATCHED: 'La transferencia todavía no se ha despachado.',
  INV_TRANSFER_LOSS_NOT_DUE:
    'La pérdida solo se puede cerrar después de la fecha esperada de entrega.',
  INV_TRANSFER_LOSS_REASON_REQUIRED:
    'Falta el motivo para cerrar lo pendiente como pérdida.',
  SERIAL_REQUIRED_001:
    'Este producto lleva seriales y los indicados no coinciden con la cantidad.',
  SERIAL_PARITY_001:
    'Los seriales disponibles no coinciden con las existencias de este producto en esa bodega.',
  SERIAL_DUP_001: 'Ese serial ya está usado en otro documento.',
  SERIAL_DELETE_BLOCKED_409:
    'No se puede borrar ese serial: ya está vendido o ligado a un documento.',
  CR_FIND_001: 'No se encontró esa caja.',
  CR_DUP_001: 'Ya existe una caja con ese código.',
  REFUND_ALLOCATION_MISMATCH:
    'El valor a devolver supera lo que queda disponible en los pagos de la orden.',
  INVOICING_PENDING_001:
    'La emisión electrónica está en espera hasta completar los datos fiscales pendientes.',
  PDF_NOT_READY: 'El PDF todavía no está disponible.',
  INVOICING_RESOLUTION_ESTABLISHMENT_001:
    'Con la facturación por tienda, la numeración solo se asigna a su propia tienda.',
  INVOICING_RESOLUTION_ESTABLISHMENT_002:
    'Esta tienda no tiene numeración asignada para ese tipo de documento.',
  INVOICING_RESOLUTION_ESTABLISHMENT_003:
    'Esa asignación de numeración no es válida para la tienda o el tipo de documento.',
  STORE_HAS_ASSIGNED_RESOLUTION:
    'La tienda tiene una numeración asignada. Quítala primero.',
  DIAN_TEST_SET_010: 'Faltan datos para correr el set de pruebas de la DIAN.',
  CPN_DUP_001: 'Ya existe un cupón con ese código.',
  ADV_FIND_001: 'No se encontró ese anticipo.',
  ADV_STATUS_001: 'El anticipo no admite ese paso en su estado actual.',
  ADV_VALIDATE_001: 'El empleado no existe o no está activo.',
  ADV_PAYMENT_001: 'El pago supera el saldo del anticipo.',
  STATEMENT_PARSE_ERROR: 'No se pudo leer el extracto bancario.',
  INVALID_COLUMN_MAPPING: 'Las columnas del extracto no están bien asignadas.',
  SETTLEMENT_FIND_001: 'No se encontró esa liquidación.',
  SETTLEMENT_STATUS_001:
    'La liquidación no admite ese paso en su estado actual.',
  SETTLEMENT_CALC_001: 'No se puede liquidar: el empleado no está activo.',
  SETTLEMENT_CALC_002: 'Ese empleado ya tiene una liquidación en curso.',
  SETTLEMENT_VALIDATE_001: 'Ese empleado ya está retirado.',
  EXO_DOWNLOAD_FAILED: 'No se pudo generar el archivo de información exógena.',
  DSP_ORDER_FIND_001: 'No se encontró la orden para hacer la remisión.',
  DSP_ORDER_ITEM_001:
    'Ese producto no está en la orden que se quiere despachar.',
  DSP_ORDER_TARGET_STATUS_001: 'Ese estado no es válido para la remisión.',
  DSP_ROUTE_ASSIGN_001: 'Falta decir a cuál ruta se asigna la remisión.',
  DSP_ROUTE_NOT_EDITABLE_001:
    'La ruta ya no admite más paradas en su estado actual.',
  DSP_ROUTE_STOP_CONFLICT_001: 'Esa remisión ya está en esta ruta.',
  DISPATCH_NOTE_INSUFFICIENT_STOCK:
    'No alcanzan las existencias en la bodega para uno o más productos de la remisión.',
  DISPATCH_ROUTE_STOP_NO_ADDRESS:
    'Hay paradas sin dirección de entrega; la ruta no puede salir.',
  DISPATCH_ROUTE_PARTIAL_DISABLED:
    'Las entregas parciales están apagadas: la parada se entrega completa.',
  DISPATCH_ROUTE_PARTIAL_INVALID:
    'Los datos de la entrega parcial no son válidos.',
  DISPATCH_ROUTE_NOT_RESPONSIBLE:
    'Solo el responsable de la ruta puede despacharla.',
  DISPATCH_ROUTE_CASH_SESSION_REQUIRED:
    'Para liquidar el recaudo de la ruta hace falta una caja abierta.',
  DISPATCH_ROUTE_CASH_SESSION_INVALID:
    'La caja elegida no está abierta o no es de esta tienda.',
  DISPATCH_ROUTE_ALREADY_CLOSED: 'La ruta ya está cerrada.',
  DISPATCH_ROUTE_QUICK_CLOSE_STALE:
    'La ruta cambió mientras se revisaba; no se guardó nada. Revísala de nuevo.',
  DISPATCH_ROUTE_QUICK_CLOSE_DIFFERENCE:
    'El recaudo recibido no coincide con el esperado: falta el motivo o el faltante supera el efectivo.',
  DISPATCH_ROUTE_QUICK_CLOSE_FAILED:
    'Una remisión no se pudo guardar, así que la ruta no se cerró ni quedó a medias.',
  DISPATCH_NOTE_INVALID_SUBTYPE_FOR_DIRECTION:
    'Ese tipo de remisión no corresponde a una entrada o salida como la pedida.',
  DISPATCH_NOTE_CROSS_STORE_TRANSFER_BLOCKED:
    'Con operación por tienda no se puede remitir a otra tienda.',
  DISPATCH_NOTE_RETURN_REQUIRES_RELATED:
    'La devolución necesita la remisión original.',
  DISPATCH_NOTE_REPLACEMENT_NOT_ALLOWED:
    'Esa devolución no se puede usar para un envío de reposición.',
  DISPATCH_NOTE_RECEIPT_REQUIRES_SUPPLIER:
    'La remisión de compra necesita el proveedor.',
  DISPATCH_NOTE_PO_LINE_UNRESOLVED:
    'Un producto de la remisión no pertenece a la orden de compra.',
  DISPATCH_NOTE_NOTHING_RECEIVABLE:
    'Ningún producto de la remisión coincide con lo pendiente de la orden de compra.',
  BULK_IMG_ZIP_CORRUPT: 'El archivo ZIP está dañado.',
  BULK_IMG_NO_SKUS: 'El ZIP no trae carpetas con SKU válidos.',
  BULK_IMG_FORMAT_INVALID: 'Ese formato de imagen no se admite.',
  BULK_IMG_LIMIT_EXCEEDED: 'El producto ya tiene el máximo de imágenes.',
  BULK_PROD_UPLOAD_FAILED: 'La carga de productos falló.',
  BULK_PROD_REF_001:
    'La carga menciona una marca, categoría o impuesto que no existe.',
  MEMBER_BULK_EMPTY: 'El documento no trae socios.',
  MEMBER_BULK_TOO_MANY: 'Son demasiados socios: el máximo es 200 por carga.',
  PROVIDER_INACTIVE_001:
    'Ese prestador está inactivo y no se puede asignar al servicio.',
  SERVICE_BOOKING_001: 'No se pudo separar el cupo del servicio.',
  BOOKING_CHARGE_001: 'El cargo no se pudo agregar a la orden de la reserva.',
  AI_TOPUP_001: 'No hay una tarjeta guardada para comprar la recarga de IA.',
  AI_TOPUP_003:
    'El estado del plan no permite usar IA, así que no se puede comprar la recarga.',
  AI_TOPUP_005: 'Esa recarga de IA ya no está disponible.',
  AI_TOPUP_006: 'La recarga de IA cambió de valor; hay que revisarla y confirmar de nuevo.',
  AI_TOPUP_007: 'Ese pago ya se había iniciado con otra recarga de IA.',
  AI_TOPUP_008: 'No se pudo confirmar el pago de la recarga con el banco.',
  AI_TOPUP_009: 'No se encontró esa recarga de IA.',
  AI_TOPUP_010: 'Otra persona cambió esa recarga de IA al mismo tiempo.',
  AI_TOPUP_011: 'La facturación de las recargas de IA está apagada.',
  AI_TOPUP_012: 'La factura de esa recarga de IA ya no espera esa decisión.',
  DUNNING_001: 'No hay una factura pendiente para reintentar el cobro.',
  FISCAL_NIT_DUPLICATE:
    'Ese NIT ya lo usa otra tienda de la organización. Ante la DIAN un NIT es una sola empresa y las tiendas son sus establecimientos: se configura una sola vez, en la organización.',
  CASH_SESSION_BLIND_CLOSE_001:
    'La tienda usa cierre a ciegas: el resumen se ve después de contar y cerrar.',
  CASH_SESSION_PENDING_001:
    'Hay órdenes pendientes y falta decidir qué hacer con ellas antes de cerrar la caja.',
  CASH_SESSION_PENDING_002:
    'Las órdenes pendientes cambiaron. Revísalas otra vez antes de cerrar la caja.',
  CASH_SESSION_PENDING_003:
    'Falta el motivo para cerrar la caja con órdenes pendientes.',
  CASH_SESSION_PENDING_004:
    'Esta caja es anterior al control de pendientes: se cierra con autorización y motivo.',
  CASH_SESSION_PENDING_005:
    'Hay ventas o devoluciones de esta caja sin terminar de registrar.',
  CASH_SESSION_PENDING_006: 'Esa caja ya está cerrada.',
  CASH_SESSION_REVERSAL_EXPLAINED_001:
    'Ya se aclaró qué se hizo con este producto.',
  CASH_MOVEMENT_FOREIGN_SESSION_001:
    'Esa caja la abrió otra persona: solo puedes registrar movimientos en tu propia caja.',
  CASH_MOVEMENT_NOTES_REQUIRED_001: 'Un egreso de caja necesita el motivo.',
  CASH_MOVEMENT_AMOUNT_INVALID_001:
    'El monto debe ser mayor que cero, con máximo 2 decimales y dentro del tope permitido.',
  LOW_STOCK_BY_SUPPLIER_001: 'Ese proveedor no está activo en esta tienda.',
  ANALYTICS_DATE_RANGE_001:
    'La fecha inicial debe ser anterior o igual a la final.',
};
