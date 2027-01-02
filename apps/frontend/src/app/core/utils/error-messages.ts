/**
 * Mapa de mensajes UX por error_code.
 * Estos mensajes son seguros para mostrar al usuario final (en espanol).
 * El devMessage del backend NUNCA se muestra al usuario.
 */
export const ERROR_MESSAGES: Record<string, string> = {
  // Dispatch (remisión / entrega directa)
  DISPATCH_NOTE_NO_SHIPPING_ADDRESS:
    'Esta orden se envía a una dirección, pero no tiene dirección de entrega registrada; por eso no se puede despachar ni generar su remisión. Agrega la dirección en el detalle de la orden («Agregar dirección de entrega») y vuelve a despachar.',

  // Gastos importados y saldos iniciales
  EXPENSE_BEFORE_OPENING_BALANCE:
    'Este gasto es anterior a tus saldos iniciales. Si ya está incluido, anúlalo. Si no, apruébalo desde Gastos.',

  // Approval gate (flujos P1.3)
  WORKFLOW_APPROVAL_PENDING: 'Pendiente de aprobación: esta operación espera la decisión de su solicitud.',
  WORKFLOW_APPROVAL_USED: 'Esta aprobación ya se usó. Vuelve a intentar la operación para pedir otra.',
  WORKFLOW_APPROVAL_REJECTED: 'La solicitud de aprobación de esta operación fue rechazada.',
  WORKFLOW_APPROVAL_REQUIRED: 'Esta operación necesita aprobación y no puede hacerse por esta ruta.',

  // System
  SYS_INTERNAL_001: 'Ocurrió un error inesperado. Intente de nuevo.',
  SYS_VALIDATION_001: 'Los datos ingresados no son válidos.',
  SYS_NOT_FOUND_001: 'El recurso solicitado no fue encontrado.',
  SYS_FORBIDDEN_001: 'No tiene permisos para realizar esta acción.',
  SYS_UNAUTHORIZED_001: 'Debe iniciar sesión para continuar.',
  SYS_CONFLICT_001: 'El recurso ya existe o está en conflicto.',
  // 503: transacción vencida (P2028) o pool agotado (P2024). Reintentable.
  SYS_BUSY_001: 'El sistema está ocupado, intenta de nuevo en unos segundos',
  AUTH_STREAM_TICKET_UNAVAILABLE:
    'El servicio de actualizaciones en tiempo real no está disponible temporalmente. Intenta de nuevo en unos segundos.',

  // Tarifas: la regla de ajuste (precio fijo, monto o porcentaje) sin valor.
  PRICE_TIER_ADJUSTMENT_001:
    'Indica el valor de la regla de la tarifa: un monto o porcentaje mayor que 0 (el recargo porcentual llega hasta 1000 %).',
  // Red de seguridad del filtro global: la peticion llego mal formada y el
  // backend lo detecto en la capa de datos. Antes salian como 500, asi que el
  // usuario leia «error inesperado» ante algo que si puede corregir.
  SYS_VALUE_OUT_OF_RANGE_001:
    'El identificador solicitado no es válido. Vuelve a la lista y abre el registro desde ahí.',
  SYS_INVALID_FIELD_VALUE_001:
    'Uno de los datos enviados no tiene el formato esperado. Revisa los campos numéricos y vuelve a intentarlo.',

  // Alcance y asignación de roles (QUI-72). Compartidos por los tres niveles
  // (super-admin, organización y tienda): el mismo código debe leerse igual en
  // las tres pantallas, por eso viven en el catálogo global y no en un mapa
  // local de cada módulo.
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
  ROLE_ASSIGN_007: 'La tienda indicada no corresponde a la organización del rol.',

  // Categories & Brands extra codes
  CAT_DELETE_HAS_PRODUCTS:
    'Esta categoría tiene productos asignados. Elimínala con la opción de desligar para conservar los productos sin esta categoría.',
  BRAND_DELETE_HAS_PRODUCTS:
    'Esta marca tiene productos asignados. Elimínala con la opción de desligar para conservar los productos sin esta marca.',
  CAT_NAME_EXISTS_001: 'Ya existe una categoría con ese nombre.',
  BRAND_NAME_EXISTS_001: 'Ya existe una marca con ese nombre.',

  // Suppliers lifecycle
  SUPPLIER_FIND_001: 'El proveedor no existe.',
  SUPPLIER_ARCHIVE_HAS_OPEN_DOCUMENTS:
    'Este proveedor tiene documentos abiertos (órdenes de compra sin recibir, cuentas por pagar con saldo o remisiones en curso). Inactívalo en su lugar: seguirá visible pero nadie podrá seleccionarlo en documentos nuevos.',
  SUPPLIER_STATE_INVALID_TRANSITION:
    'Para archivar un proveedor usa la opción Eliminar, que valida sus documentos abiertos.',

  // Media uploads (shared)
  MEDIA_FILE_REQUIRED_001: 'Debes seleccionar un archivo.',
  MEDIA_FILE_TYPE_001:
    'Tipo de archivo no permitido. Usa una imagen válida (JPEG, PNG o WebP).',
  MEDIA_UPLOAD_FAILED_001: 'No pudimos subir el archivo. Intenta de nuevo.',

  // Help Center
  HELP_ARTICLE_NOT_FOUND: 'El artículo no fue encontrado.',
  HELP_CATEGORY_NOT_FOUND: 'La categoría no fue encontrada.',
  HELP_CATEGORY_HAS_ARTICLES:
    'No se puede eliminar la categoría porque tiene artículos asociados. Reasigna o elimina los artículos primero.',
  HELP_IMAGE_REQUIRED: 'Debes seleccionar una imagen.',
  HELP_IMAGE_TYPE_INVALID:
    'Tipo de imagen no soportado. Usa JPEG, PNG, WebP, GIF, BMP, TIFF, SVG, HEIC o AVIF.',
  HELP_IMAGE_TOO_LARGE: 'La imagen supera el tamaño máximo permitido (10 MB).',

  // Uploads
  UPLOAD_FILE_001: 'Seleccione un archivo para subir.',
  UPLOAD_CONTEXT_001: 'Debe seleccionar una organización para subir archivos.',
  UPLOAD_STORE_CONTEXT_001:
    'Debe seleccionar una tienda para subir este archivo.',
  UPLOAD_ORG_001: 'No se encontró la organización para subir el archivo.',
  UPLOAD_STORE_001: 'No se encontró la tienda para subir el archivo.',
  UPLOAD_TYPE_001: 'El tipo de archivo no está soportado en esta sección.',
  UPLOAD_FORBIDDEN_001: 'No tiene permisos para acceder a este archivo.',
  UPLOAD_FAILED_001: 'No se pudo subir el archivo. Intente de nuevo.',
  UPLOAD_IMAGE_UNREADABLE_001:
    'No pudimos leer esta foto. Guárdala como JPG o PNG y vuelve a intentarlo.',
  BULK_IMG_IN_PROGRESS:
    'Esta parte todavía se está cargando. Espera un momento y continúa.',
  UPLOAD_REMOTE_URL_001: 'La URL de la imagen no es valida.',
  UPLOAD_REMOTE_FORBIDDEN_001:
    'No se puede usar esa imagen remota por seguridad.',
  UPLOAD_REMOTE_TYPE_001: 'La URL no devolvio una imagen compatible.',
  UPLOAD_REMOTE_SIZE_001: 'La imagen remota supera el tamaño permitido.',
  UPLOAD_REMOTE_FETCH_001:
    'No pudimos descargar la imagen remota. Intenta de nuevo.',

  // Payments
  PAY_INVALID_ORDER_001: 'La orden no es valida o no existe.',
  PAY_INVALID_AMOUNT_001: 'El monto del pago no es válido.',
  PAY_METHOD_DISABLED_001: 'El método de pago está deshabilitado.',
  PAY_GATEWAY_NOT_FOUND_001: 'Esta pasarela de pago no está disponible.',
  PAY_GATEWAY_NOT_CONNECTED_001: 'Conecta la pasarela en Conectores antes de activarla.',
  PAY_GATEWAY_KEYS_001: 'Revisa las llaves de la pasarela.',
  PAY_GATEWAY_CHARGE_IN_PROGRESS_001:
    'Ya hay un pago en línea en proceso. Espera a que se confirme antes de volver a pagar.',
  PAY_ADDI_UNAVAILABLE_001: 'Addi no está disponible en esta tienda. Elige otro medio de pago.',
  PAY_ADDI_REFUSED_001: 'Addi no pudo recibir la solicitud. Elige otro medio de pago.',
  PAY_ADDI_UNREACHABLE_001:
    'No pudimos comunicarnos con Addi. Intenta de nuevo en un momento: no se hará un segundo cobro.',
  PAY_ADDI_STARTING_001: 'Ya estamos abriendo tu solicitud en Addi. Espera un momento.',
  PAY_ADDI_EXPIRED_001: 'Esta solicitud de Addi venció. Vuelve al carrito para pagar de nuevo.',
  PAY_ADDI_CLOSED_001: 'Este pago con Addi ya se cerró. Actualiza la página para ver cómo quedó.',
  PAY_ADDI_ONLINE_ONLY_001:
    'Addi solo recibe pagos en la tienda en línea y en los enlaces de pago. Elige otro medio.',
  PAY_ADDI_APPROVED_001:
    'Addi acaba de aprobar tu compra anterior. Revisa tus pedidos antes de comprar de nuevo.',
  PAY_ADDI_REVIEW_001:
    'Addi aprobó un valor distinto al de la compra y la tienda lo está revisando. No pagues de nuevo.',
  PAY_ADDI_RETURNING_001:
    'Se le está pidiendo a Addi que cancele la compra de este pedido. Espera su respuesta e intenta de nuevo en unos minutos.',
  PAY_ADDI_LATE_RESOLVED_001:
    'Esta compra de Addi ya se resolvió. Actualiza la página para ver cómo quedó.',
  PAY_ADDI_LATE_CHARGE_001:
    'Este pedido tiene otro cobro en curso. Confírmalo o anúlalo antes de registrar el pago de Addi.',
  PAY_ADDI_WAITING_001:
    'Hay una solicitud con Addi en curso. Termínala o elige «Pagar de otra forma».',
  PAY_GATEWAY_UNREACHABLE_001:
    'No pudimos comunicarnos con la pasarela. Intenta de nuevo en unos minutos.',
  PAY_PROCESSOR_001: 'Error en el procesador de pago. Intente más tarde.',
  PAY_DUPLICATE_001: 'Ya se registro un pago para esta orden.',
  PAY_FIND_001: 'Pago no encontrado.',
  PAY_VALIDATE_001: 'La validación de los datos de pago falló.',
  // QUI-1159 — abono inicial de la venta a crédito.
  PAY_CREDIT_INITIAL_METHOD_REQUIRED_001:
    'Elige un medio de pago válido para el abono inicial.',
  PAY_CREDIT_INITIAL_BANK_ACCOUNT_REQUIRED_001:
    'Elige la cuenta bancaria a la que el cliente transfirió el abono.',
  PAY_CREDIT_INITIAL_EXCEEDS_TOTAL_001:
    'El abono inicial debe ser menor que el total de la venta a crédito.',
  // QUI-1488 — «Esperar la confirmación» admite una transferencia por venta.
  POS_TABLE_AWAITING_TRANSFER_001:
    'Esta cuenta ya espera una transferencia por verificar. Verifícala o recházala en Pagos antes de cobrarla otra vez.',
  PAY_AWAIT_ONE_TRANSFER_001:
    'La venta ya espera una transferencia. Verifícala en Pagos, o cobra el resto con otro medio.',
  PAY_MULTI_TENDER_WALLET_INSUFFICIENT:
    'El saldo Wallet no cubre los tramos asignados. No se cobró ningún método.',
  // QUI-1360 — sobrante «Por conciliar» de un pago en línea a crédito.
  PAY_SURPLUS_NOT_FOUND_001: 'Este pago ya no tiene dinero por conciliar.',
  PAY_SURPLUS_CHANGED_001:
    'El dinero por conciliar o la deuda cambiaron. Revisa los valores e inténtalo de nuevo.',
  PAY_SURPLUS_RESOLVED_001:
    'El dinero de más de este pago ya se devolvió o se abonó a una venta: Wompi no puede devolver el pago completo.',
  PAY_SURPLUS_BLOCKED_001:
    'Este pago tiene una devolución en curso o Wompi ya lo devolvió. Revísalo antes de usar este dinero.',
  PAY_SURPLUS_TARGET_001:
    'Este dinero solo se puede abonar a una venta a crédito del mismo cliente que todavía deba.',
  PAY_PERM_001: 'No tiene permisos para acceder a este recurso de pago.',

  // Authentication
  AUTH_FIND_001: 'Usuario no encontrado.',
  AUTH_CREATE_001: 'Error al crear el usuario.',
  AUTH_VALIDATE_001: 'La validación de autenticación falló.',
  AUTH_DUP_001: 'Ya existe un usuario con este email.',
  USER_USERNAME_TAKEN: 'Ese nombre de usuario ya está en uso.',
  // Código de vendedor (QUI-1284). TAKEN: el servidor manda el nombre del dueño
  // («Ese código de vendedor ya pertenece a <nombre>») y gana a este texto.
  SELLER_CODE_REQUIRED_001: 'Escribe el código del vendedor para registrar la venta.',
  SELLER_CODE_NOT_FOUND_001: 'No encontramos a nadie con ese código de vendedor. Revisa el código.',
  SELLER_CODE_INACTIVE_001: 'La persona con ese código de vendedor está inactiva y no puede registrar ventas.',
  SELLER_CODE_TAKEN_001: 'Ese código de vendedor ya pertenece a otra persona. Elige otro.',
  SELLER_FEATURE_OFF_001: 'El código de vendedor está apagado en los ajustes del POS.',
  SELLER_INVALID_001: 'Esa persona no puede ser vendedor de esta tienda. Elige a otra.',
  STORE_SLUG_TAKEN:
    'Ese slug ya está en uso en otra tienda de la organización. Elige otro.',
  STORE_SLUG_INVALID:
    'El slug solo admite minúsculas, números y guiones, sin guion al inicio ni al final (ej. tienda-central).',
  AUTH_PANEL_HIDDEN_001: 'Deja al menos un módulo visible en tu panel.',
  AUTH_PERM_001: 'No tiene permisos para realizar esta acción.',
  AUTH_PERM_ADJUSTMENTS_001:
    'Solo el dueño o el contador pueden aprobar ajustes.',
  AUTH_PERM_PAYMENT_METHODS_001:
    'No tienes permiso para configurar Métodos de pago. Pídeselo al dueño de la tienda.',
  PROD_TAX_APPROVE_001:
    'Solo el dueño o el contador pueden aprobar cambios de impuestos de varios productos.',
  BANK_ACCOUNT_NOT_FOUND: 'No se encontró la cuenta bancaria.',
  BANK_ACCOUNT_DUPLICATE: 'Ya existe una cuenta bancaria con ese número.',
  BANK_ACCOUNT_ORG_MANAGED:
    'En esta organización las cuentas bancarias las administra un usuario con permisos de organización.',
  BANK_ACCOUNT_NOT_ASSIGNED_TO_STORE:
    'Ya existe una cuenta de la organización con ese número, pero no está asignada a esta tienda. Asígnala desde Contabilidad → Bancos.',
  BANK_ACCOUNT_INVALID_ASSIGNMENT:
    'Selecciona al menos una tienda valida para asignar esta cuenta bancaria.',
  EXP_FIND_001: 'El gasto ya no existe.',
  EXP_RECEIPT_NOT_FOUND_001: 'El archivo del comprobante ya no está disponible.',
  EXP_RECEIPT_UNAVAILABLE_001:
    'No pudimos cargar el comprobante. Intenta de nuevo en un momento.',
  EXP_RECEIPT_PREVIEW_001:
    'Este PDF no se puede previsualizar aquí. Descárgalo para verlo.',
  PAYMENT_NOT_OWNED: 'No puedes operar este pago: pertenece a otra persona.',
  PRODUCT_VARIANT_MISMATCH: 'La variante seleccionada no corresponde al producto.',
  AUTH_TOKEN_001: 'Token inválido o expirado.',
  AUTH_ACCOUNT_LOCKED_001:
    'Ingreso bloqueado por exceso de intentos fallidos. Si existe una cuenta con estos datos, enviamos un correo con los pasos para desbloquearla. Revisa también tu carpeta de spam.',
  AUTH_RESET_TOKEN_001: 'El enlace no es válido o caducó. Pide uno nuevo.',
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
  AUTH_CREDENTIALS_001: 'Email o contraseña incorrectos.',
  AUTH_PASSWORD_001: 'La contraseña es incorrecta.',
  AUTH_ROLE_001: 'Rol no encontrado.',
  AUTH_STORE_001: 'Tienda no encontrada.',
  AUTH_VERIFY_001: 'Error al verificar el email.',
  AUTH_CONTEXT_001: 'Contexto requerido para esta operación.',

  // Ecommerce
  ECOM_CART_001: 'El carrito está vacío.',
  ECOM_CART_002: 'Item del carrito inválido.',
  ECOM_CART_003: 'Stock insuficiente disponible.',
  ECOM_CART_004: 'Carrito no encontrado.',
  ECOM_PRODUCT_001: 'Producto no encontrado.',
  ECOM_PRODUCT_002: 'Producto no disponible.',
  ECOM_CHECKOUT_001: 'Error en el proceso de compra.',
  ECOM_CHECKOUT_002: 'Método de pago inválido.',
  ECOM_CHECKOUT_003: 'Método de envío inválido.',
  ECOM_CHECKOUT_006:
    'Tu pedido se está procesando. Espera unos segundos y vuelve a intentar.',
  ECOM_CHECKOUT_PENDING_SHIPPING_001:
    'Esta tienda no recibe pedidos por WhatsApp. Marca tu ubicación en el mapa para calcular el envío.',
  // Ecommerce checkout — validación cliente de dirección de envío
  ECOM_CHECKOUT_ADDR_REQUIRED_001:
    'Completa la dirección de envío para continuar.',
  ECOM_CHECKOUT_ADDR_LINE1_001:
    'Ingresa una dirección válida (entre 5 y 150 caracteres).',
  ECOM_CHECKOUT_ADDR_LINE2_001:
    'El complemento de la dirección no puede superar 100 caracteres.',
  ECOM_CHECKOUT_ADDR_STATE_001: 'Selecciona o ingresa el departamento/estado.',
  ECOM_CHECKOUT_ADDR_CITY_001: 'Selecciona o ingresa la ciudad de envío.',
  ECOM_CHECKOUT_ADDR_COUNTRY_001: 'Selecciona el país de envío.',
  ECOM_CHECKOUT_ADDR_POSTAL_001: 'El código postal no es válido.',
  ECOM_CHECKOUT_ADDR_PHONE_001:
    'Ingresa un teléfono de contacto válido (7 a 15 dígitos).',
  ECOM_CHECKOUT_ADDR_SAVED_001:
    'Selecciona una dirección guardada para continuar.',
  ECOM_ACCOUNT_001: 'Cuenta no encontrada.',
  ECOM_ACCOUNT_002: 'Contraseña actual incorrecta.',
  ECOM_WISHLIST_001: 'Lista de deseos no encontrada.',
  ECOM_WISHLIST_002: 'El producto no está en la lista de deseos.',

  // Support
  SUP_TICKET_001: 'Ticket de soporte no encontrado.',
  SUP_COMMENT_001: 'Comentario no encontrado.',
  SUP_ORG_001: 'Organización no encontrada.',
  SUP_USER_001: 'Usuario no encontrado.',

  // Organization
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

  // Store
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

  // Marketing
  MKT_AD_STORAGE_001:
    'El módulo de Anuncios se está preparando. Intenta de nuevo en unos minutos.',
  MKT_AD_RATE_LIMIT_001:
    'Alcanzaste el límite diario de 3 anuncios generados para esta tienda. Intenta de nuevo mañana.',
  MKT_AD_RATE_LIMIT_002:
    'No pudimos verificar el límite diario de generación. Intenta de nuevo en unos minutos.',

  // Reviews
  REV_FIND_001: 'Reseña no encontrada.',
  REV_DUP_001: 'Ya dejaste una reseña para este producto.',
  REV_PURCHASE_001: 'Compra este producto para poder dejar una reseña.',
  REV_RATE_LIMIT_001: 'Alcanzaste el límite diario de reseñas.',
  REV_PERM_001: 'No tienes permiso para modificar esta reseña.',
  REV_STATE_001: 'Esta reseña ya no se puede editar.',
  REV_VOTE_DUP_001: 'Ya votaste esta reseña.',
  REV_REPORT_DUP_001: 'Ya reportaste esta reseña.',
  REV_DISABLED_001: 'Las reseñas están desactivadas en esta tienda.',

  // Products
  PROD_FIND_001: 'Producto no encontrado.',
  PROD_ARCHIVED_001: 'Este producto fue eliminado.',
  PROD_ARCHIVE_VIA_DELETE_001:
    'Un producto solo se elimina con la opción Eliminar: así se da de baja su inventario y queda registrado.',
  PROD_CREATE_001: 'Error al crear el producto.',
  PROD_VALIDATE_001: 'La validación del producto falló.',
  PROD_PERM_001: 'No tiene permisos para acceder a este producto.',
  PROD_DUP_001: 'Ya existe un producto con estas caracteristicas.',
  // Fallback generico. El backend redacta un mensaje mas preciso (distingue si
  // el choque fue con un producto, una variante o una presentacion de venta),
  // asi que las superficies que puedan anclarlo a un campo deben mostrar
  // `message` tal cual en vez de este texto.
  PROD_BARCODE_DUP_001: 'El código de barras ya está en uso en esta tienda.',
  PROD_IMAGE_001: 'Imagen no encontrada.',
  PROD_CAT_001: 'Categoría o marca inválida.',
  PROD_SVC_001:
    'Los servicios no pueden tener peso, dimensiones ni inventario fisico.',
  PROD_SVC_002: 'No se puede cambiar el tipo de un producto existente.',
  // QUI-1090: tiers, events or itinerary on a service not saved as a package yet.
  SERVICE_PLAN_001:
    'Guarda el servicio con tipo de cobro «Paquete» antes de cargar eventos o tramos.',
  PROD_VALIDATE_002:
    'Debes configurar un SKU para el producto antes de activar las variantes.',
  PROD_VALIDATE_003: 'El SKU de la variante no puede estar vacío.',
  // Cuenta contable propia del producto (override del PUC). Los tres mensajes
  // del backend nombran la cuenta concreta y la pantalla donde se corrige, así
  // que las superficies que puedan anclarlo al campo deben mostrar `message`
  // tal cual; estos textos son el respaldo genérico.
  PROD_ACCOUNT_CODE_NOT_FOUND_001:
    'La cuenta contable indicada no existe en el plan de cuentas (PUC) de esta organización. Créala en Contabilidad → Plan de Cuentas, elige una existente, o deja el campo vacío para usar la cuenta de ingreso por defecto.',
  PROD_ACCOUNT_CODE_INACTIVE_001:
    'La cuenta contable indicada está inactiva y no admite movimientos nuevos. Actívala en Contabilidad → Plan de Cuentas o elige otra.',
  // Distinguir "no existe" de "es de agrupación" importa: la segunda SÍ aparece
  // en el plan de cuentas, así que sin este matiz el usuario la vuelve a elegir.
  PROD_ACCOUNT_CODE_NOT_POSTABLE_001:
    'La cuenta contable indicada es de agrupación y no admite movimientos: un asiento no se puede registrar sobre ella. Elige una de sus subcuentas en Contabilidad → Plan de Cuentas.',

  // Product/Service & Variants Validation
  PROD_SVC_VARIANTS_001:
    'Los productos tipo SERVICIO no pueden tener variantes.',
  PROD_SVC_HAS_VARIANTS_001:
    'No se puede cambiar a SERVICE un producto con variantes existentes.',
  PROD_TRACKING_CHANGE_001:
    'Para cambiar el seguimiento de inventario con variantes activas, selecciona un modo de transferencia de stock.',
  PROD_SALE_PRICE_001:
    'El precio de oferta debe ser mayor que 0 y menor que el precio base.',
  PROD_VAR_SALE_PRICE_001:
    'El precio de oferta de la variante debe ser mayor que 0 y menor que su precio de referencia.',
  PROD_VAR_PRICE_001:
    'El precio personalizado de la variante debe ser nulo o mayor que 0.',
  PROD_VAR_REMOVE_001:
    'Para eliminar variantes con stock, selecciona un modo de eliminación de stock.',
  PROD_HAS_RESERVATIONS_001:
    'Esta operación está bloqueada porque existen reservas de stock activas.',
  PRICE_TIER_OVERRIDE_VARIANT_001:
    'La variante no pertenece a este producto. Recarga la página e inténtalo de nuevo.',
  PROD_VARIANT_HAS_STOCK_001:
    'La variante tiene existencias. Ajusta su stock a 0 desde Inventario antes de quitarla.',
  PROD_SKU_COLLISION_001:
    'El SKU ya lo usa otro producto activo o inactivo de esta tienda.',
  INV_VARIANT_TRACKING_001:
    'El valor de override de seguimiento de inventario no es válido.',

  // Bulk Products
  BULK_PROD_FILE_INVALID: 'El archivo subido no es válido o está corrupto.',
  BULK_PROD_EMPTY_FILE: 'El archivo no contiene filas de datos.',
  BULK_PROD_LIMIT_EXCEEDED:
    'Se excedió el límite máximo de 10.000 productos por carga.',
  BULK_PROD_SESSION_EXPIRED:
    'La sesión de análisis expiró. Suba el archivo nuevamente.',
  BULK_PROD_VALIDATE_001:
    'Uno de los valores tiene un formato inválido. Verifique campos como marca o categoría.',

  // Bulk upload jobs (QUI-1009)
  BULK_JOB_ALREADY_ACTIVE:
    'Ya hay una carga de este tipo en curso en la tienda. Espera a que termine.',
  BULK_JOB_NOT_FOUND: 'No encontramos esa carga.',
  BULK_JOB_NOT_RETRYABLE:
    'Esta carga ya no se puede reanudar. Sube el archivo de nuevo.',
  BULK_JOB_ENQUEUE_FAILED:
    'No pudimos iniciar la carga por un problema técnico. Intenta de nuevo en unos minutos.',
  BULK_JOB_TIMEOUT:
    'La carga superó el tiempo máximo. Estamos revisando el problema técnico.',
  BULK_JOB_INTERRUPTED:
    'La carga se interrumpió en el servidor. Estamos revisando el problema técnico.',

  // Orders
  ORD_FIND_001: 'Orden no encontrada.',
  ORD_EXPORT_TOO_LARGE:
    'Hay demasiadas órdenes para exportar de una vez (máximo 10.000). Acota las fechas o los filtros.',
  ORD_CREATE_001: 'Error al crear la orden.',
  ORD_VALIDATE_001: 'La validación de la orden falló.',
  ORD_PERM_001: 'No tiene permisos para acceder a esta orden.',
  ORD_STATUS_001: 'Estado de orden inválido.',
  // QUI-1063 — la orden nace de una reserva de hotel: su ciclo lo manda la reserva.
  ORD_RESERVATION_LOCKED_001:
    'Esta orden pertenece a una reserva de hotel. Gestiónala desde la reserva en Hotelería; no se reactiva desde Órdenes.',
  // QUI-1361 — solo «Reactivar» devuelve la deuda a Cartera, cuotas y libros.
  ORD_CREDIT_REACTIVATE_REQUIRED_001:
    'Esta venta a crédito está cancelada. Para volver a usarla, abre la orden y elige «Reactivar»: así su deuda vuelve también a Cartera y a la contabilidad.',
  ORD_CREDIT_CLOSED_001:
    'Esta venta a crédito está cancelada o reembolsada: no se le pueden registrar abonos.',
  ORD_CANCEL_STOCK_COMMITTED_001:
    'Esta orden tiene inventario consumido o evidencia de entrega. No se puede anular: revisa la entrega y tramita una devolución real; si es un caso anterior sin entrega, requiere conciliación de inventario.',
  ORD_CANCEL_PAYMENT_REVERSAL_REQUIRED_001:
    'Esta orden tiene un pago confirmado que requiere reversión o conciliación. Usa el flujo de reembolso cuando corresponda. Si es una venta a crédito ya devuelta en la que conservaste intereses, ese dinero es el que impide cancelarla: puede quedar así, con los productos devueltos y los intereses cobrados.',
  ORD_CANCEL_OPEN_TABLE_001:
    'Esta cuenta pertenece a una mesa abierta. Cierra o cobra la cuenta desde Mesas antes de cancelar la orden.',
  ORD_EMPTIED_REFUND_PENDING_001:
    'Esta orden tiene una devolución en curso. Termínala antes de cancelar o modificar la orden.',
  ORD_EMPTIED_MONEY_RETAINED_001:
    'Queda dinero cobrado sin devolver en esta orden. Devuélvelo antes de agregarle productos, o cancela la orden para devolverlo.',
  ORD_EMPTIED_DRAFT_INVOICE_001:
    'Esta orden tiene una factura en borrador con los productos anteriores. Elimina el borrador en Facturación antes de modificar la orden.',
  ORD_EMPTIED_DISPATCH_PENDING_001:
    'Esta orden tiene una remisión sin entregar. Anúlala antes de cancelar o modificar la orden; si está en una planilla de despacho, también sale de ella.',
  ORD_EMPTIED_NO_ITEMS_001:
    'Esta orden ya no tiene productos activos, así que no recibe abonos ni condonaciones, ni se puede finalizar. Cancélala para anular la deuda o devolver el dinero.',
  ORD_EMPTIED_CONTINUED_001:
    'Esta orden ya continúa en otra orden. Abre el enlace del detalle y agrega los productos allí. Si esa orden está cancelada, reactívala primero.',
  ORD_EMPTIED_NEW_ORDER_001:
    'Esta orden ya no tiene productos activos y ya tuvo un cobro, así que lo nuevo va en otra orden. Abre el detalle de la orden y usa Modificar.',
  TABLE_SESSION_MONEY_RETAINED_001:
    'Esta cuenta se quedó sin productos y conserva un pago sin devolver, así que no recibe productos nuevos. El personal debe cerrar la mesa y abrir una cuenta nueva; el pago se devuelve cancelando la orden anterior.',
  ORD_EMPTIED_SERVICE_SESSION_001:
    'Esta orden tiene una atención de estación abierta. Ciérrala en Estaciones de Servicio antes de agregarle productos, o cancela la orden.',
  ORD_EMPTIED_CREDIT_001:
    'Esta venta es a crédito: la deuda y las cuotas no se ajustarían a los productos nuevos. Usa «Hacer venta nueva para este cliente» en el detalle de la orden.',
  ORD_REPLACE_NOT_AVAILABLE_001:
    'La venta a crédito anterior cambió y ya no se puede reemplazar. Ábrela para revisarla.',
  ORD_REPLACE_INVOICE_001:
    'Esta orden tiene un documento POS o una factura rechazada por la DIAN, que no se corrigen con nota crédito. Usa «Cancelar Orden» para anular la deuda y registra la venta nueva aparte.',
  ORD_REACTIVATE_REPLACED_001:
    'Otra venta reemplazó esta orden y su deuda quedó anulada, así que no se puede reactivar. Abre el enlace del detalle para ver la orden nueva.',
  ORD_REPLACE_CUSTOMER_001:
    'La venta nueva debe ser para el mismo cliente de la venta a crédito que reemplaza.',
  ORD_REPLACE_SALE_001:
    'Esta venta reemplaza una venta a crédito y debe quedar confirmada en el momento: regístrala a crédito o cóbrala con un medio que no sea en línea ni saldo a favor. No se puede guardar como borrador.',
  ORD_CANCEL_CREDIT_NOTE_REQUIRED_001:
    'Esta orden tiene una factura electrónica aceptada por la DIAN. Emite primero la nota crédito correspondiente y luego cancela la orden.',
  ORD_FISCAL_NOTE_IN_PROGRESS_001:
    'Ya se está emitiendo una nota ante la DIAN para esta orden. Espera unos segundos y vuelve a intentarlo.',
  ORD_CONFIRM_PAYMENT_NO_PAYMENT_001:
    'Esta orden no tiene un pago registrado. Usa Registrar pago con el monto y método recibidos.',
  ORD_INVOICED_LOCKED_001:
    'Esta orden ya tiene factura electrónica. Para corregirla emite una nota crédito.',
  INVOICING_BULK_HOLDER_CHANGED_001:
    'El titular cambió desde la vista previa; vuelve a revisar.',
  INVOICING_HOLDER_INCOMPLETE_001:
    'Al cliente le faltan datos para una factura electrónica nominativa. Complétalos o emite como Consumidor final.',
  DISPATCH_ROUTE_STOP_ALREADY_PAID:
    'Esta orden ya está pagada: no hay nada que recaudar. Entrégala con recaudo 0.',
  DISPATCH_ROUTE_STOP_CARD_TERMINAL_DUE:
    'Esta orden se cobra con datáfono: registra el cobro con «Registrar pago» en la orden y deja el recaudo de la ruta en 0.',
  DISPATCH_ROUTE_STOP_ALREADY_SETTLED:
    'Esta parada ya fue liquidada con otro resultado.',
  DISPATCH_ROUTE_COLLECTION_MISMATCH:
    'El recaudo no cuadra con el saldo pendiente de la orden.',
  DISPATCH_ROUTE_CASH_SESSION_REQUIRED:
    'Elige una caja abierta para registrar el recaudo de la ruta.',
  DISPATCH_ROUTE_CASH_SESSION_INVALID:
    'La caja elegida ya no está abierta. Elige otra caja abierta y vuelve a cerrar.',
  DISPATCH_ROUTE_QUICK_CLOSE_STALE:
    'La ruta cambió mientras la revisabas. No se guardó nada: revisa la tabla y vuelve a cerrar.',
  DISPATCH_ROUTE_QUICK_CLOSE_DIFFERENCE:
    'El recaudo recibido no coincide con el esperado. Escribe el motivo de la diferencia.',
  DISPATCH_ROUTE_QUICK_CLOSE_FAILED:
    'Una remisión no se pudo guardar. La ruta no se cerró y no quedó nada a medias.',
  DISPATCH_ROUTE_BATCH_INVALID:
    'No se liquidó ninguna parada: una o más no pasaron la validación. Revisa el detalle y vuelve a confirmar.',
  ORDERS_BULK_LOCKED_001:
    'Esta orden se está procesando en otra operación; inténtalo cuando termine.',
  INVOICING_ORDER_UNPAID_001:
    'La orden tiene saldo pendiente; registra el pago antes de emitir la factura, o márcala como venta a crédito.',
  INVOICING_ORDER_REFUNDED_LINES_001:
    'La factura en borrador todavía incluye productos que ya se reembolsaron o cancelaron. Abre la factura, pulsa «Cancelar» y vuelve a facturar desde la orden: saldrá solo con lo que el cliente conserva. No se usó ningún número nuevo.',
  ORD_ITEM_CANCEL_PAID_001:
    'Esta orden ya fue cobrada. Usa Reembolso para devolver un plato.',
  ORD_ITEM_CANCEL_SURPLUS_001:
    'Al cancelar queda un sobrante: elige si se devuelve o queda a favor del cliente.',
  ORD_ITEM_CANCEL_COUPON_001:
    'Sin este producto el cupón de la cuenta deja de aplicar: los demás productos pierden ese descuento. Confirma para cancelar de todas formas.',
  ORD_ITEM_CANCEL_DELIVERED_PERM_001:
    'Este producto ya se había entregado: lo cancela un encargado.',
  ORD_ITEM_CANCEL_CREDIT_PAID_001:
    'No se puede cancelar un ítem de una venta a crédito que ya tiene abonos: el saldo y las cuotas no se ajustarían. Si el ítem ya se entregó, termina la entrega de la orden y usa Reembolso. Si no, y algún abono se recibió en Cuentas por Cobrar, cancela la orden; si todos se cobraron en la orden, cobra el saldo y reembolsa el ítem.',
  ORD_ITEM_PARTIAL_CANCEL_001:
    'Este ítem no admite cancelar solo una parte de sus unidades: cancélalo completo y vuelve a agregar las que sí van.',
  ORD_ITEM_PARTIAL_CANCEL_QTY_001:
    'La cantidad a cancelar no es válida para este ítem. Actualiza la orden y vuelve a elegir cuántas unidades cancelar.',
  ORD_EDIT_CREDIT_PAID_001:
    'No se pueden editar los productos de una venta a crédito que ya tiene abonos: el saldo y las cuotas no se ajustarían. Si el cliente lleva algo más, regístralo en una venta nueva.',
  REFUND_PRE_DELIVERY_NOT_FULLY_PAID_001:
    'La orden todavía no está pagada por completo: cobra el saldo pendiente y luego reembolsa el ítem (si no es una venta a crédito y lo abonado cabe en lo que queda, también puedes cancelarlo).',
  REFUND_PRE_DELIVERY_GATEWAY_001:
    'Un ítem que todavía no se ha entregado se reembolsa por un método directo (efectivo, transferencia o saldo a favor): la reversa por la pasarela puede fallar y el ítem quedaría cancelado sin devolver el dinero.',
  REFUND_ORIGINAL_MIXED_ONLINE_001:
    'Esta venta tiene un pago en línea que «Pago original» no puede devolver. Elige efectivo, transferencia o billetera del cliente.',
  REFUND_GATEWAY_FULL_ONLY_001:
    'Wompi solo devuelve el pago completo. Para devolver una parte, elige efectivo, transferencia o billetera del cliente.',
  REFUND_ADDI_ONCE_001:
    'Este pago ya tuvo una devolución y Addi solo recibe una por compra. La siguiente se gestiona directamente con Addi (soporte_aliados@addi.com), o elige efectivo, transferencia o billetera del cliente.',
  REFUND_GATEWAY_CARD_ONLY_001:
    'Wompi solo devuelve pagos hechos con tarjeta. Elige efectivo, transferencia o billetera del cliente.',
  REFUND_GATEWAY_NOT_FOUND_001:
    'No encontramos este pago en la pasarela, así que no se le puede pedir la devolución. Elige efectivo, transferencia o billetera del cliente.',
  REFUND_GATEWAY_REJECTED_001:
    'La pasarela no aceptó la devolución. El pago sigue vigente: puedes reintentar o elegir efectivo, transferencia o billetera del cliente.',
  REFUND_CANCELLED_REJECTED_001:
    'La pasarela no devolvió el dinero de esta venta cancelada. Puedes pedírselo otra vez, o devolvérselo al cliente por otro medio y usar «Resolver manualmente».',
  REFUND_CANCELLED_UNRETURNED_001:
    'Esta venta está cancelada y su dinero sigue sin devolverse, así que no se puede marcar como «Fallido». Devuélveselo al cliente y márcalo como «Completado».',
  REFUND_GATEWAY_IN_PROGRESS_001:
    'Ya hay una devolución en proceso para esta venta. Actualiza la orden y revísala en el historial de reembolsos.',
  ORD_CANCEL_GATEWAY_REFUND_001:
    'Esta orden tiene una devolución por la pasarela «En proceso» y no se puede cancelar todavía. Revísala en el historial de reembolsos de la orden: cuando quede «Completado» o «Fallido», podrás continuar.',
  REFUND_GATEWAY_ANSWERING_001:
    'La pasarela todavía está respondiendo esta devolución. Espera unos minutos, actualiza la orden y revisa cómo quedó.',
  REFUND_GATEWAY_NOT_CLOSED_001:
    'La devolución ya se pidió a la pasarela, pero no se pudo terminar de registrar en Vendix. No la pidas otra vez: revísala en el historial de reembolsos de la orden y usa «Resolver manualmente».',
  REFUND_GATEWAY_PAYMENT_STATE_001:
    '«Pago original» no puede devolver este pago: ya tuvo una devolución o no está confirmado. Elige efectivo, transferencia o billetera del cliente.',
  REFUND_GATEWAY_SERIAL_001:
    'Todavía no se devolvió dinero: un serial de esta venta ya no figura como vendido y no puede volver al inventario. Elige «No devolver» en ese producto o corrige el estado del serial.',
  REFUND_GATEWAY_REVERSED_001:
    'La pasarela ya devolvió este dinero: no se puede marcar como «Fallido». Márcalo como «Completado».',
  REFUND_GATEWAY_UNCHECKED_001:
    'No pudimos consultar en la pasarela si este dinero ya salió, así que todavía no se puede marcar como «Fallido». Inténtalo de nuevo en unos minutos. Si ya lo devolviste por otro medio, márcalo como «Completado» con ese canal.',
  REFUND_GATEWAY_STILL_APPROVED_001:
    'Wompi responde que este pago sigue aprobado: todavía no ha devuelto el dinero, así que no se puede completar por «Pasarela de pago». Si ya lo devolviste por otro medio, elige ese canal. Si no, márcalo como «Fallido» y vuelve a intentarlo.',
  REFUND_GATEWAY_STILL_APPROVED_002:
    'Wompi responde que este pago sigue aprobado: no ha devuelto el dinero, así que no se puede completar por «Pasarela de pago». Devuélveselo al cliente por otro medio y elige ese canal, o anúlalo en Wompi y vuelve a completarlo.',
  REFUND_GATEWAY_WAIT_001:
    'Wompi todavía puede confirmar esta devolución. Espera antes de marcarla como «Fallido» o de completarla por otro medio: si Wompi la confirma después, el cliente recibiría el dinero dos veces.',
  REFUND_PAYMENT_VOIDED_001:
    'Wompi avisó que ya le devolvió al cliente un pago de esta venta. Si lo reembolsas por otro medio, puede recibir el dinero dos veces. Revísalo en Wompi y confirma en el resumen del reembolso que quieres continuar.',
  REFUND_GATEWAY_CHANNEL_001:
    'La pasarela ya devolvió este dinero: complétalo con el canal «Pasarela de pago».',
  REFUND_WRITE_OFF_STOCK_001:
    'No hay existencias suficientes para dar de baja este ítem en la bodega donde está apartado. Revisa el inventario de esa bodega o reembólsalo con «Reabastecer».',
  REFUND_PRE_DELIVERY_PARTIAL_LINE_001:
    'Un ítem que todavía no se ha entregado se reembolsa completo: reembolsa todas sus unidades.',
  ORD_ITEM_CANCEL_STATE_001:
    'Esta orden está cerrada y no admite cancelar platos. Revisa su estado antes de continuar.',
  ORD_STOCK_COMMIT_STATE_001:
    'No se puede entregar inventario de una orden cancelada o reembolsada.',
  ORD_SHIP_001: 'Método de envío no encontrado.',
  ORD_SHIP_REQUIRED_001: 'Debes asignar un método de envío antes de continuar.',
  ORD_SHIP_CHARGE_001: 'Elige el método de envío antes de cobrar.',
  ORD_SHIP_INVALID_METHOD_001: 'El método de envío no pertenece a esta tienda.',
  ORD_SHIP_RATE_MISMATCH_001:
    'La tarifa seleccionada no corresponde al método de envío.',
  ORD_SHIP_CHARGED_COST_CHANGE_001:
    'La orden ya tiene pagos aplicados: no se puede cambiar el costo de envío. Elige una tarifa con el mismo costo o revierte el pago primero.',
  // Respaldo estático: la impresión masiva ya muestra el mensaje dinámico del
  // backend ("Ninguna de las 20 órdenes … 12 canceladas, 8 no encontradas"),
  // que es más útil. Este texto solo aparece si ese detalle no llega.
  ORD_BULK_PRINT_001:
    'Ninguna de las órdenes seleccionadas se puede imprimir: están canceladas, reembolsadas o no están disponibles.',
  ORD_SHIP_LOCKED_001:
    'No es posible cambiar el método: la orden ya fue enviada.',
  ORD_SHIP_NO_ZONE_001:
    'La tienda todavía no tiene cobertura de envío para esta dirección. Cambia la dirección o comunícate con la tienda.',
  ORD_SHIP_PICKUP_ONLY_001:
    'No hay despacho a esta dirección, pero puedes retirar tu pedido en la tienda.',
  ORD_SHIP_CITY_UNRESOLVED_001:
    'No pudimos identificar tu ciudad. Vuelve a seleccionar departamento y ciudad e intenta de nuevo.',
  // E.5 — el backend redacta el detalle con la orden; este texto es el respaldo corto.
  ORD_SHIP_REQUIRED_FOR_FLOW_001:
    'Selecciona un método de envío antes de guardar o cobrar esta venta.',

  // Quotations
  QUOTE_CONVERT_STATUS_001:
    'Para convertir esta cotización en orden, primero debes marcarla como aceptada.',
  QUOTE_CONVERT_CUSTOMER_001:
    'Asigna un cliente a esta cotización antes de convertirla en orden.',

  // Llegada de una reserva (check-in / registrar llegada): el backend responde
  // 403 cuando la tienda no tiene `service` ni `hospitality`.
  BOOKING_ARRIVAL_INDUSTRY_001:
    'No disponible en tu industria. Registrar la llegada aplica solo a tiendas de servicios u hotelería.',

  // Estaciones de servicio: el backend responde 403 cuando la tienda no tiene
  // la industria `service` (el menú ya lo oculta; esto cubre llamadas directas).
  STATION_INDUSTRY_001:
    'No disponible en tu industria. Estaciones de servicio aplica solo a tiendas de servicios.',

  // Contratos de obra (A.2, ADR-02, ERR-03): el backend responde 403 cuando
  // la tienda no tiene la industria `construction`. Mensaje estructural, no
  // accionable por el usuario (no es un permiso pedible al admin).
  CONTRACT_INDUSTRY_001:
    'No disponible en tu industria. Este módulo aplica solo a tiendas de construcción.',

  // C.2 (ERR-06): el backend responde 422 ante una transicion invalida.
  // Mensaje accionable: el operador ve que estados si admite el contrato.
  CONTRACT_STATUS_001:
    'Transición no permitida para el estado actual del contrato. Revisa las acciones disponibles.',

  // D.2 (FB-08): el backend responde 409 cuando el contrato ya tiene factura
  // AIU. Mensaje accionable: el operador ve el enlace en vez del boton.
  CONTRACT_INVOICE_001:
    'Este contrato ya tiene factura AIU generada. Ábrela desde el enlace en vez de crear otra.',

  // Inventory
  INV_FIND_001: 'Inventario no encontrado.',
  INV_RESERVATION_FIND_001: 'La reserva ya no está activa o no pertenece a esta tienda.',
  INV_RESERVATION_RELEASE_001: 'Solo las reservas de órdenes se liberan una por una. Las demás se gestionan desde su documento.',
  INV_CREATE_001: 'Error al crear el registro de inventario.',
  INV_VALIDATE_001: 'La validación del inventario falló.',
  INV_PERM_001: 'No tiene permisos para acceder al inventario.',
  INV_CONTEXT_001: 'Debe seleccionar una organización.',
  INV_STOCK_001: 'Stock insuficiente.',
  // No overselling — guardia de reserva/entrega (order-stock-commit.service.ts).
  // Este canned copy es sólo el respaldo: el backend ya manda el mensaje
  // humano en español con el producto y las cantidades (ver
  // isPresentableApiMessage en parse-api-error.ts), así que normalmente lo que
  // ve el operador es ESE texto, no éste.
  INV_STOCK_002:
    'No se puede entregar: no hay stock suficiente. Quita el producto de la orden o desactiva «Maneja inventario» en su ficha.',
  INV_STOCK_INSUFFICIENT_LINES:
    'No hay stock suficiente para uno o más productos o insumos. Quítalos de la orden o desactiva «Maneja inventario» en el producto.',
  INV_LOC_001: 'Ubicación no encontrada.',
  INV_ADJ_001: 'Ajuste no encontrado.',
  INV_ADJ_CONTROL_OFF_001:
    'Este producto no maneja inventario. Enciende el control de inventario para ajustar sus existencias.',
  INV_ADJ_STOCK_CHANGED_001:
    'Las existencias cambiaron después de aprobar. Confirma la cantidad antes de ajustar.',
  INV_ADJ_CONTROL_NOT_ALLOWED_001:
    'Este producto no puede manejar existencias propias.',
  INV_BULK_001: 'El archivo está vacío o no contiene datos válidos.',
  INV_BULK_002: 'Se excedió el límite máximo de 10.000 items por carga.',

  // Customers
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
  CUST_WHATSAPP_USER_001: 'Ese usuario de WhatsApp ya lo tiene otro cliente o usuario de esta tienda.',
  CUST_BULK_001: 'El archivo excede el límite de 10.000 clientes.',
  CUST_BULK_002: 'Error de validación en los datos del cliente.',
  CUST_BULK_003: 'Email duplicado en el archivo.',
  CUST_BULK_004: 'No se pudo determinar la tienda actual.',

  // Shipping
  SHIP_FIND_001: 'Método de envío no encontrado.',
  SHIP_CREATE_001: 'Error al crear el método de envío.',
  SHIP_VALIDATE_001: 'La validación del envío falló.',
  SHIP_PERM_001: 'No tiene permisos para acceder a este envío.',

  // Categories & Brands
  CAT_FIND_001: 'Categoría no encontrada.',
  BRAND_FIND_001: 'Marca no encontrada.',

  // Refunds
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
  RET_DECISION_QUANTITY_001: 'No quedan tantas unidades por decidir de este producto.',
  RET_DECISION_ALREADY_BACK_001:
    'Algunas o todas estas unidades ya volvieron a la tienda. Si otras faltan por volver, sepáralas en otra devolución. Si ya volvieron todas, elige «Ya está en la tienda».',
  RET_DECISION_NOT_DELIVERED_001:
    'Este producto todavía no se ha entregado: solo se puede devolver su dinero.',
  RET_DECISION_PENDING_001: 'Esta reposición ya no está pendiente.',
  RET_DECISION_SERIAL_001: 'Elige los seriales.',
  REF_PAYOUT_REQUIRED_001: 'Para completar se exigen referencia y canal del desembolso.',
  REF_RESOLUTION_CONFLICT_001: 'El reembolso cambió de estado; recarga e inténtalo de nuevo.',

  // Superadmin
  SUP_ADMIN_USER_001: 'Usuario de superadministrador no encontrado.',
  SUP_ADMIN_ORG_001: 'Organización no encontrada.',
  SUP_ADMIN_ROLE_001: 'Rol de superadministrador no encontrado.',
  SUP_ADMIN_ROLE_002:
    'El rol cliente no se asigna desde el Super Admin: identifica a los clientes finales de las tiendas.',
  SUP_ADMIN_PERM_001: 'Permiso de superadministrador denegado.',

  // Payroll
  PAYROLL_FIND_001: 'Empleado no encontrado.',
  PAYROLL_FIND_002: 'Liquidación de nómina no encontrada.',
  PAYROLL_FIND_003: 'Item de nómina no encontrado.',
  PAYROLL_CREATE_001: 'Error al crear el empleado.',
  PAYROLL_CREATE_002: 'Error al crear la liquidación de nómina.',
  PAYROLL_DUP_001: 'Ya existe un empleado con ese código.',
  PAYROLL_DUP_002: 'Ya existe un empleado con ese documento.',
  PAYROLL_DUP_003: 'Ya existe una liquidación con ese número.',
  PAYROLL_CROSS_STORE_FISCAL_001:
    'El empleado ya pertenece a otra tienda con NIT distinto. No se puede asociar a esta tienda.',
  PAYROLL_ASSOCIATE_CONFIRM_001:
    'El empleado ya existe en la organización. Confirma la asociación a esta tienda.',
  PAYROLL_VALIDATE_001: 'La validación de nómina falló.',
  PAYROLL_STATUS_001: 'No se puede cambiar el estado de la liquidación.',
  PAYROLL_CALC_001: 'No se encontraron empleados activos para calcular.',
  PAYROLL_PROVIDER_001: 'Error en el proveedor de nómina.',
  PAYROLL_PERM_001: 'No tiene permisos para acceder a nómina.',
  PAYROLL_BULK_001: 'El archivo excede el límite de 10.000 empleados.',
  PAYROLL_BULK_002: 'Error de validación en los datos del empleado.',
  PAYROLL_BULK_003: 'Documento duplicado en el archivo.',
  PAYROLL_BULK_004: 'El email es obligatorio cuando se marca como usuario.',
  PAYROLL_BULK_005: 'El usuario ya está vinculado a otro empleado.',
  PAYROLL_BULK_006:
    'Ya existe un usuario con ese nombre de usuario en la organización.',
  PAYROLL_BULK_007:
    'Ya existe un usuario con ese correo electrónico en la organización.',
  PAYROLL_BULK_008:
    'Error inesperado al procesar el empleado. Verifique los datos e intente de nuevo.',
  PAYROLL_VALIDATE_002:
    'Los usuarios con rol Cliente no pueden ser vinculados como empleados.',

  // Employee Advances - Installments
  ADV_CHANGED_001:
    'El adelanto cambió mientras lo mirabas. Actualiza la lista e intenta de nuevo.',
  ADV_CANCEL_OTHER_STORE_001:
    'El dinero de este adelanto salió de la caja de otra tienda. Cancélalo desde esa tienda para que vuelva a su caja.',
  ADV_PAYMENT_OTHER_STORE_001:
    'El adelanto se entregó en otra tienda con su propia contabilidad. Recibe este efectivo desde esa tienda para que entre a su caja.',
  PAYROLL_ADVANCE_CHANGED_001:
    'Un adelanto cambió mientras se calculaba la nómina. Vuelve a calcularla.',
  ADV_ALREADY_CANCELLED_001:
    'Este adelanto ya se había cancelado. Si el empleado devuelve lo que quedó pendiente, regístralo como un pago.',
  ADV_INSTALLMENT_001: 'Cuota no encontrada',
  ADV_INSTALLMENT_002: 'Esta cuota ya fue pagada',
  ADV_INSTALLMENT_003:
    'Esta cuota está cancelada. Registra el dinero como un pago del adelanto.',

  // AI Engine
  AI_CONFIG_001: 'Configuración de IA no encontrada.',
  AI_PROVIDER_001: 'No se pudo conectar con el proveedor de IA.',
  AI_PROVIDER_002: 'No hay un proveedor de IA configurado por defecto.',
  // QUI-1020: el proveedor rechazó por saldo/cuota o siguió limitando tras
  // los reintentos. No es culpa del documento y Vendix ya fue avisado.
  AI_PROVIDER_003:
    'El servicio de IA no está disponible en este momento (sin créditos). Ya avisamos al equipo de Vendix; intenta más tarde.',
  AI_PROVIDER_004:
    'El servicio de IA está saturado en este momento. Ya avisamos al equipo de Vendix; intenta de nuevo en unos minutos.',
  AI_REQUEST_001: 'La solicitud al proveedor de IA falló.',
  AI_CONFIG_002: 'Ya existe una configuración con ese proveedor y modelo.',
  AI_KEY_001: 'Esa clave guardada ya no existe.',
  AI_KEY_002:
    'La clave no se guardó: a este servidor le falta la llave con la que se protegen las claves.',
  AI_KEY_003: 'La clave guardada y el modelo son de proveedores distintos.',
  AI_KEY_004: 'La clave está en uso. Cámbiala en sus modelos antes de eliminarla.',
  AI_KEY_005: 'El proveedor rechazó la clave. No se guardó.',
  AI_APP_001: 'Aplicación de IA no encontrada.',
  AI_APP_002: 'Ya existe una aplicación con esa clave.',
  AI_APP_003: 'La aplicación de IA está deshabilitada.',
  AI_APP_004: 'Se excedió el límite de solicitudes de esta aplicación.',
  AI_QUEUE_001: 'Error processing AI request. Please try again.',
  AI_QUEUE_002: 'AI task not found.',
  AI_CACHE_001: 'Temporary error. Please try again.',
  AI_LOG_001: 'Error logging AI operation.',
  AI_STREAM_001: 'This AI provider does not support streaming.',
  AI_STREAM_002: 'AI streaming failed. Please try again.',
  AI_CHAT_001: 'Conversation not found.',
  AI_CHAT_002: 'This conversation has been archived.',
  AI_CHAT_003: 'You do not have access to this conversation.',
  AI_CHAT_004: 'Please enter a message.',
  AI_CHAT_008:
    'Vex todavía está trabajando en esta conversación. Espera a que termine o toca «Detener».',
  AI_CHAT_009:
    'Vex se interrumpió antes de terminar. No se aplicó ningún cambio sin tu aprobación.',

  // AI Agent
  AI_AGENT_001:
    'The AI assistant reached its processing limit. Please try a simpler request.',
  AI_AGENT_002: 'The AI assistant took too long to respond. Please try again.',
  AI_AGENT_003: 'An error occurred while processing your request.',
  AI_AGENT_004: 'You do not have permission to perform this action.',
  AI_AGENT_005: 'This action requires your confirmation before proceeding.',

  // AI Embeddings
  AI_EMBED_001: 'Error generating content analysis. Please try again.',
  AI_EMBED_002: 'No relevant information found.',
  AI_EMBED_003: 'Search failed. Please try again.',

  // Layaway (Plan Separe)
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
  LAY_REFUND_METHOD_REQUIRED_001: 'Elige cómo se le devuelve el dinero al cliente.',
  RETURN_ORDER_SALES_USE_REFUND_001:
    'Las devoluciones de clientes se hacen con Reembolsar desde el detalle de la orden.',
  LAY_INSTALLMENT_001:
    'La suma de las cuotas no coincide con el saldo pendiente.',
  LAY_INSTALLMENT_002: 'La cuota seleccionada ya fue pagada.',
  LAY_INSTALLMENT_003: 'La cuota indicada no pertenece a este plan separe.',

  // Withholding Tax (Retención en la Fuente)
  WHT_CONCEPT_NOT_FOUND: 'No se encontró el concepto de retención.',
  WHT_UVT_NOT_FOUND: 'No se encontró el valor UVT para el año especificado.',
  OFFICIAL_UVT_EXISTS:
    'La UVT de ese año ya está registrada. Edítala para cambiar su valor.',
  OFFICIAL_UVT_NOT_FOUND: 'La UVT de ese año no está registrada.',
  OFFICIAL_UVT_YEAR_INVALID:
    'Solo se puede registrar la UVT hasta el año siguiente.',
  OFFICIAL_FISCAL_NOT_FOUND:
    'Ese dato de la tabla oficial no existe o no está vigente.',
  OFFICIAL_FISCAL_EXISTS:
    'Ya hay una versión de ese código con la misma fecha de inicio.',
  OFFICIAL_FISCAL_LOCKED:
    'Esa versión ya está vigente: crea una versión nueva para cambiarla.',
  OFFICIAL_DOCUMENT_NOT_FOUND:
    'Ese documento no existe o ya no está publicado.',
  OFFICIAL_DOCUMENT_FILE_INVALID:
    'Sube un PDF, Excel (.xlsx o .xls) o CSV de máximo 20 MB.',
  PROD_IVA_EXCLUDED_001:
    'Un producto excluido no lleva IVA. Quita el IVA o desmarca «Excluido de IVA».',
  PROD_FISCAL_CATEGORY_001:
    'Esa categoría fiscal no está vigente en la tabla oficial.',
  WHT_CONCEPT_DUPLICATE: 'Ya existe un concepto con ese código.',
  WHT_CALCULATION_ERROR: 'Error al calcular la retención.',
  WHT_ORDER_WITHOUT_SUFFERED_WITHHOLDING:
    'Esta venta no tiene retención del cliente; no requiere certificado de retención.',

  // Exogenous Reports (Informacion Exogena)
  EXO_REPORT_NOT_FOUND: 'No se encontró el reporte exógeno.',
  EXO_INVALID_FORMAT: 'Código de formato exógeno inválido.',
  EXO_GENERATION_FAILED: 'Error al generar el reporte exógeno.',
  EXO_VALIDATION_ERRORS: 'Se encontraron errores de completitud en los datos.',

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
  LOYALTY_NOTICE_TEMPLATE_INVALID:
    'Esa plantilla de WhatsApp no sirve para los avisos de la tarjeta.',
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
  MCP_CHANGE_NOT_FOUND: 'No se encontró ese cambio.',
  MCP_CHANGE_OTHER_STORE:
    'Ese cambio es de otra de tus tiendas. Entra a esa tienda para verlo.',
  MCP_CHANGES_DISABLED:
    'Esta tienda no permite que una inteligencia artificial proponga cambios.',
  MCP_CONNECTION_LIMIT_USER:
    'Ya tienes 5 conexiones activas en esta tienda. Desconecta una en Conectores › Inteligencia artificial (MCP) para crear otra.',
  MCP_CONNECTION_LIMIT_STORE:
    'Esta tienda llegó al máximo de 50 conexiones activas.',
  MCP_PASSWORD_INVALID: 'La contraseña no es correcta.',
  MCP_AUTHORIZATION_EXPIRED:
    'Esta solicitud venció o ya se respondió. Vuelve al programa e intenta conectar de nuevo.',
  MCP_TOO_MANY_ATTEMPTS:
    'Demasiados intentos con la contraseña. Espera 15 minutos.',

  // Dispatch Notes (Remisiones)
  DSP_FIND_001: 'Remisión no encontrada',
  DSP_RECEIVE_IN_PROGRESS_001:
    'Esta remisión ya se está recibiendo. Espera unos segundos y actualiza la pantalla.',
  DSP_VALIDATE_001: 'Transición de estado no válida para esta remisión',
  DSP_VALIDATE_002: 'Stock insuficiente para confirmar la remisión',
  DSP_VALIDATE_003: 'El cliente no está activo',
  DSP_VALIDATE_004: 'La remisión solo puede modificarse en estado borrador',
  DSP_VALIDATE_005:
    'La cantidad a despachar excede la cantidad pendiente del pedido',
  // E.5 — el backend nombra #orden/estado en el detalle; estos textos son respaldos cortos.
  DSP_ORDER_DELIVERY_001: 'Las entregas en el acto no generan remisión.',
  DSP_ORDER_STATE_001:
    'Esta orden no admite remisión en su estado actual. Revísala antes de despacharla.',
  DSP_ORDER_CONCURRENT_001:
    'Otra persona acaba de despachar esta orden. Revisa su remisión antes de volver a enviarla.',
  DSP_COURIER_FIND_001: 'Ese nombre ya no está en la lista. Actualiza la pantalla.',
  DSP_COURIER_DUP_001: 'Ese nombre ya está guardado.',
  DSP_COURIER_NAME_001: 'Escribe un nombre con letras o números.',
  DSP_COURIER_MERGE_001: 'Elige otro nombre para unirlo.',

  // ICA Municipal Tax
  ICA_RATE_NOT_FOUND: 'No se encontró tarifa ICA para el municipio.',
  ICA_STORE_NO_ADDRESS: 'La tienda no tiene dirección con código de municipio.',
  ICA_INVALID_PERIOD: 'Formato de periodo inválido. Use AAAA-TN o AAAA-MM.',

  // Metadata Fields
  META_FIND_001: 'Campo de metadata no encontrado.',
  META_CREATE_001: 'Error al crear el campo de metadata.',
  META_DUP_001: 'Ya existe un campo con esa clave para este tipo de entidad.',
  META_VALIDATE_001: 'El valor de metadata no es válido.',
  META_DEL_001:
    'Este campo está siendo usado en una plantilla. Elimínalo de la plantilla primero.',

  // Data Collection
  DCOL_FIND_001: 'Plantilla de recolección no encontrada.',
  DCOL_FIND_002: 'Formulario no encontrado.',
  DCOL_TOKEN_001: 'El enlace del formulario es inválido o ha expirado.',
  DCOL_TOKEN_002: 'Este formulario ya fue completado.',
  DCOL_CREATE_001: 'Error al crear el formulario.',
  DCOL_DELETE_001:
    'No se puede eliminar una plantilla que tiene formularios enviados.',
  DCOL_PRODUCT_001: 'El formulario de recepción solo se puede vincular a servicios de esta tienda.',
  DCOL_CRM_001: 'Solo una plantilla activa de tipo Cliente puede usarse en el CRM.',
  DCOL_CRM_002: 'Otra plantilla se marcó como predeterminada del CRM al mismo tiempo. Intenta de nuevo.',
  // CRM pipeline: stage templates and customer data sheet (QUI-1043).
  CRM_PIPELINE_006: 'Una etapa que sobra tiene oportunidades abiertas. Muévelas antes de desactivarla o de aplicar la plantilla.',
  CRM_PIPELINE_007: 'Solo el dueño o un administrador puede configurar pipelines y etapas.',
  CRM_PIPELINE_008: 'Una etapa con oportunidades no puede cambiar de tipo. Muévelas antes de aplicar la plantilla.',
  CRM_PIPELINE_009: 'Ya existe un pipeline con ese nombre.',
  CRM_STAGE_TEMPLATE_001: 'La plantilla de etapas no existe.',
  CRM_STAGE_TEMPLATE_002: 'Ya existe una plantilla de etapas con ese nombre.',
  CRM_STAGE_TEMPLATE_003: 'La plantilla necesita al menos una etapa abierta, una ganada y una perdida, con nombres de etapa sin repetir.',
  CRM_OPPORTUNITY_001: 'La oportunidad no existe o no tienes acceso a ella.',
  CRM_DATA_SHEET_001: 'Ese campo no pertenece a la plantilla de datos del cliente.',
  CRM_DATA_SHEET_002: 'El archivo no pertenece a la ficha de este cliente. Súbelo de nuevo.',
  CRM_DATA_SHEET_003: 'Ese tipo de archivo no se permite. Sube una imagen, un PDF o un documento de Office, texto o CSV.',
  // QUI-1256: cliente de una conversación de la Bandeja.
  CRM_INBOX_006: 'Esta conversación ya está vinculada a otro cliente.',
  CRM_INBOX_007: 'Ya existe un cliente con estos datos en tu tienda.',
  CRM_INBOX_008: 'El correo o el documento ya está registrado en otra tienda de tu organización. Crea el cliente sin ese dato o agrégalo desde Clientes.',
  CRM_INBOX_009: 'El cliente de esta conversación ya se está creando. Espera un momento.',
  CRM_INBOX_010: 'Esa plantilla no está aprobada y activa. Elige otra de la lista o revisa su estado en Plantillas.',
  CRM_INBOX_011: 'Completa todos los datos de la plantilla antes de enviarla.',
  // QUI-1524: fotos y documentos desde la Bandeja.
  CRM_INBOX_012: 'WhatsApp no admite ese archivo. Envía una foto JPG, PNG o WebP, un video MP4, un audio, un sticker WebP o un documento PDF, Word, Excel, PowerPoint o TXT.',
  CRM_INBOX_013: 'El archivo es muy pesado. Las fotos van hasta 5 MB, los videos y audios hasta 16 MB, los documentos hasta 100 MB y los stickers hasta 500 KB.',
  CRM_INBOX_014: 'No encontramos el archivo adjunto. Vuelve a elegirlo y envíalo de nuevo.',
  CRM_INBOX_015: 'El texto que acompaña un archivo admite hasta 1.024 caracteres. Acórtalo.',
  CRM_CHAT_ORDER_001: 'Selecciona mensajes escritos por el cliente en esta conversación de WhatsApp.',
  CRM_CHAT_ORDER_002: 'Estos mensajes ya generaron una orden.',
  CRM_CHAT_ORDER_003: 'La forma de pago elegida ya no está disponible en la tienda. Elige otra.',
  CRM_CHAT_ORDER_004: 'No se pudo crear la orden. Intenta de nuevo.',
  CRM_CHAT_ORDER_005: 'El punto de venta está fuera del horario de atención.',
  CRM_CHAT_BOOKING_001: 'El servicio elegido ya no se puede reservar en la tienda.',
  CRM_CHAT_BOOKING_002: 'Ya hay una reserva parecida. Confirma si quieres crear otra.',
  CRM_PROFILE_007:
    'WhatsApp aún no permite escribir por usuario. Podrás escribirle cuando te escriba primero o si agregas su teléfono.',
  // Rejections a customer meets when booking a station online.
  STATION_001: 'El servicio, el profesional y la estación elegidos no son compatibles.',
  STATION_002: 'Ese horario de la estación ya fue tomado. Elige otro horario.',
  STATION_004: 'La estación no existe en esta tienda.',
  STATION_005: 'La estación ya tiene una atención abierta.',
  STATION_006: 'La atención cambió mientras la editabas o no admite esa acción. Recarga e intenta de nuevo.',
  STATION_007: 'Faltan datos obligatorios del cliente o de la ficha del servicio.',
  STATION_008: 'Ese horario se cruza con otra asignación. Elige otro horario.',
  // QUI-1089 — reservas que viajan con la orden del POS.
  POS_BOOKING_SLOT_TAKEN:
    'El profesional ya tiene una cita en ese horario. Reagenda el servicio en el carrito y vuelve a cobrar.',
  POS_BOOKING_REQUIRES_CUSTOMER: 'Para agendar un servicio la orden requiere un cliente asignado.',
  POS_BOOKING_INVALID:
    'No se pudo agendar el servicio: revisa el servicio, la fecha y el horario (una unidad por cita).',
  POS_BOOKING_UNAVAILABLE:
    'No se pudo agendar el servicio con la orden en este momento. Intenta de nuevo o agenda desde Reservas.',
  POS_BOOKING_ADOPTED_ORDER:
    'Esta orden ya existe: agrega el servicio a la orden antes de cobrarla.',
  ORDER_BOOKING_HAS_DEPOSIT:
    'Esta reserva tiene anticipo; cancélala desde Reservas antes de quitar el servicio de la orden.',
  BOOKING_ORDER_STORE_001: 'La orden indicada no pertenece a esta tienda.',
  STATION_003: 'El profesional ya tiene ocupado ese horario. Elige otro horario.',
  STATION_011: 'El apartado de tu reserva venció. Vuelve a elegir el horario.',
  STATION_012: 'Este servicio se reserva con una estación: elige un horario con estación disponible.',
  STATION_013: 'La atención incluye campos que no pertenecen al formulario de recepción del servicio.',
  STATION_009: 'La duración o el horario elegido no es válido para esta estación (o ya pasó). Revisa la hora de inicio y de fin.',
  STATION_014: 'Para usar el QR público, configura y activa un dominio en Configuración → Legal y dominios.',
  STATION_016: 'Ese horario está fuera del horario de atención. Elige un horario dentro de la jornada de la estación.',
  STATION_017: 'La duración del servicio debe ser múltiplo del bloque de reserva de la estación.',
  STATION_018: 'La estación asignada a este profesional no puede atender esta reserva. Elige otra estación.',

  // Customer History
  CUST_HISTORY_001: 'Historial del cliente no encontrado.',
  CUST_HISTORY_002: 'Reserva no encontrada en el historial.',
  CUST_HISTORY_003: 'Nota no encontrada.',

  // Booking Confirmation
  BOOK_CONFIRM_001: 'El enlace de confirmación es inválido o ha expirado.',
  BOOK_CONFIRM_002: 'Este enlace ya fue utilizado.',
  BOOK_CHECKIN_001: 'La reserva debe estar confirmada para hacer check-in.',
  BOOK_CHECKIN_002: 'Ya se realizo el check-in para esta reserva.',

  // Email Templates
  EMAIL_TPL_001: 'Plantilla de email no encontrada.',

  // SaaS Subscriptions
  SUBSCRIPTION_001: 'Esta tienda no tiene una suscripción activa.',
  SUBSCRIPTION_002: 'La suscripción está en borrador; debe activarse.',
  SUBSCRIPTION_003: 'La suscripción fue cancelada o expiró.',
  SUBSCRIPTION_004:
    'La tienda no tiene una suscripción activa para funciones de IA.',
  SUBSCRIPTION_005: 'Esta función no está incluida en tu plan actual.',
  SUBSCRIPTION_006: 'Se agotó la cuota de IA para este periodo de facturación.',
  // cuotas-ia-planes: the backend message names the window and when it is back.
  AI_POOL_001:
    'Tu tienda alcanzó el tope de IA de su plan. La IA se reactiva cuando se renueve esa ventana, o compra una recarga en Suscripción.',
  AI_TOPUP_001:
    'No tienes una tarjeta guardada. Agrega una o paga con PSE o Nequi.',
  AI_TOPUP_002: 'No encontramos esa recarga de IA.',
  AI_TOPUP_003:
    'Tu suscripción no está activa. Reactívala para poder recargar IA.',
  AI_TOPUP_004: 'Solo se puede devolver una recarga ya pagada.',
  AI_TOPUP_005: 'Esa recarga ya no está disponible. Escoge otra.',
  AI_TOPUP_006:
    'Esta recarga cambió mientras la mirabas. No se cobró nada: revisa el nuevo valor y vuelve a confirmar.',
  AI_TOPUP_007:
    'Ese pago ya se había iniciado con otra recarga. No se cobró nada nuevo: cierra la ventana y vuelve a intentarlo.',
  AI_TOPUP_008:
    'No pudimos confirmar ese pago con el banco. Intenta de nuevo en un momento.',
  AI_TOPUP_009: 'No encontramos esa recarga.',
  AI_TOPUP_010:
    'Otra persona cambió esta recarga. Revisa los valores actuales y vuelve a guardar.',
  AI_TOPUP_011: 'La facturación de las recargas de IA está apagada.',
  AI_TOPUP_012: 'La factura de esa recarga ya no espera esa decisión.',
  REWARD_001: 'La tienda no tiene una suscripción activa.',
  REWARD_002: 'No se puede dar esa recompensa a esta tienda.',
  SUBSCRIPTION_007:
    'Tu suscripción está vencida; algunas funciones de IA están limitadas.',
  SUBSCRIPTION_008: 'Suscripción suspendida por falta de pago.',
  SUBSCRIPTION_009: 'Suscripción bloqueada. Regulariza tu pago para continuar.',
  SUBSCRIPTION_010: 'El plan seleccionado no es válido.',
  // REGLA DE NEGOCIO (no reescribir con lenguaje de cobranza): esta tienda NO
  // debe dinero. Su plan salio del catalogo y por eso la renovacion no pudo
  // ejecutarse. Decirle "falta de pago" a quien no debe nada genera tickets de
  // soporte y destruye la confianza; el codigo veraz manda. El copy de este
  // codigo jamas debe mencionar deuda, mora, cobro fallido ni saldo por pagar.
  SUBSCRIPTION_011:
    'El plan de tu tienda fue retirado del catálogo. Elige un plan vigente para continuar operando.',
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
  SUBSCRIPTION_GATEWAY_001:
    'Las credenciales de la pasarela no son válidas. Contacta al administrador.',
  SUBSCRIPTION_GATEWAY_002:
    'La pasarela aún no fue probada. Pídele al administrador que ejecute una prueba de conexión.',
  SUBSCRIPTION_GATEWAY_003:
    'Pagos no disponibles temporalmente. La pasarela de Vendix no está activa; contacta al soporte.',
  SUBSCRIPTION_FISCAL_001:
    'Por favor ingresa los datos de facturación de tu empresa para continuar con la suscripción.',
  SUBSCRIPTION_FISCAL_002:
    'Los datos de facturación ingresados presentan inconsistencias. Por favor revísalos antes de continuar con el pago.',
  VERIFICATION_DIGIT_NOT_APPLICABLE:
    'El tipo de documento seleccionado no requiere dígito de verificación.',
  VERIFICATION_DIGIT_MISMATCH:
    'El dígito de verificación no coincide con el número de NIT ingresado.',
  PROMO_NOT_ELIGIBLE:
    'El cupón no aplica para esta tienda. Verifica el código o las condiciones del cupón.',

  // Partner / Reseller
  PARTNER_001: 'Esta organización no es un partner revendedor.',
  PARTNER_002: 'El margen supera el máximo permitido por el plan base.',
  PARTNER_003:
    'No puedes habilitar funciones que no están incluidas en el plan base.',
  PARTNER_004: 'Este pago de comisiones ya fue procesado.',

  // Promotional plans
  PROMO_001: 'El plan promocional ya no es elegible.',

  // Plans (catalog)
  PLAN_001: 'Este plan esta archivado y no acepta nuevas suscripciones.',
  PLAN_002: 'Este plan no está disponible para reventa.',

  // Trial
  TRIAL_001: 'Tu periodo de prueba termino. Elige un plan para continuar.',

  // DIAN Electronic Invoicing
  FISCAL_NUMBERING_CONTENTION:
    'Otra operación cambió la numeración mientras se asignaba el consecutivo. No se asignó numeración; vuelve a intentarlo.',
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
  DIAN_CONN_001: 'No se pudo conectar con la DIAN. Intenta de nuevo.',
  // Consulta de rangos de numeración (GetNumberingRange). Es una LECTURA: no
  // gasta consecutivos, así que reintentar es gratis y el mensaje lo dice —
  // sin eso el comerciante teme repetirla y vuelve a teclear la clave a mano,
  // que es justo el camino que produjo el rechazo por CUFE del 14/08/2026.
  DIAN_NUMBERING_RANGE_001:
    'No se pudo consultar los rangos de numeración ante la DIAN. La consulta no gasta numeración, puedes reintentarla.',
  DIAN_SEND_001: 'La DIAN rechazo el documento.',
  DIAN_SEND_002: 'La solicitud a la DIAN agotó el tiempo de espera.',
  DIAN_CERT_004: 'El certificado no coincide con el NIT de la entidad fiscal.',
  DIAN_ENABLEMENT_001: 'Faltan requisitos para habilitar DIAN en producción.',
  // En modo proveedor tecnológico la transmisión no la firma Vendix, así que no
  // hay nada que habilitar: el mensaje nombra el modo y dónde se cambia.
  DIAN_PROVIDER_OWN_SOFTWARE_REQUIRED:
    'Para emitir en producción, la configuración DIAN de esta tienda debe estar en modo "software propio". Cámbialo en Facturación → Configuración DIAN antes de pasar a producción.',

  // Set de pruebas de habilitación. Los mensajes distinguen "espera" de "error":
  // reenviar un lote que la DIAN aún está validando quema un segundo bloque de
  // consecutivos que nunca se recupera.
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
  DIAN_TEST_SET_006:
    'El set de pruebas debe emitirse contra una resolución de habilitación. La resolución seleccionada es de producción y sus consecutivos son reales.',
  DIAN_TEST_SET_ALREADY_APPROVED:
    'La DIAN ya aprobó este set de pruebas para tu NIT y software, así que no se envió nada. Usa «Heredar habilitación» en la configuración DIAN de la tienda en lugar de repetirlo.',
  // 404 deliberadamente ambiguo en el backend (no existe / expiró / es de otra
  // config): distinguirlos permitiría enumerar los lotes de otros tenants. El
  // copy no promete cuál de los tres es, solo qué hacer.
  DIAN_TEST_SET_007:
    'Ese envío del set de pruebas ya no está disponible: pudo expirar o pertenecer a otra configuración fiscal. Vuelve a consultar el estado desde Facturación → Configuración DIAN.',
  // Dos resoluciones gemelas activas avanzan su consecutivo por separado, así que
  // la que quede atrás repetirá números ya entregados a la DIAN — y un
  // consecutivo duplicado se rechaza para siempre. Por eso el texto dice qué
  // cuesta ignorarlo, no solo que hay un duplicado.
  DIAN_TEST_SET_008:
    'Hay dos resoluciones activas con el mismo número y rango, y no se puede saber cuál numera. Desactiva la duplicada en Facturación → Impuestos y numeración (en la organización, Resoluciones) antes de emitir: si ambas siguen activas, la que quede atrás repetirá consecutivos ya enviados y la DIAN rechazará todo lo que emita con ellos.',

  // Eventos RADIAN (Res. 000085/2022)
  DIAN_EVENT_001:
    'La factura no está aceptada por la DIAN o no tiene CUFE: no se puede registrar un evento RADIAN sobre ella.',
  DIAN_EVENT_002:
    'Ese código de evento RADIAN no está soportado. Solo están disponibles los eventos 030 a 034.',
  DIAN_EVENT_003:
    'Ese evento ya fue aceptado por la DIAN para esta factura. Registrarlo otra vez sería un duplicado.',
  DIAN_EVENT_004:
    'Los eventos RADIAN requieren la integración directa con la DIAN (software propio) activa en esta tienda.',
  // El backend NOMBRA el campo que falta en `details` (missing / allowed) porque
  // varía por código de evento; este texto es el encabezado de esa familia. Se
  // corta antes de transmitir: registrar el evento incompleto gastaría el
  // consecutivo del evento y RADIAN lo rechazaría igual.
  DIAN_EVENT_005:
    'Al evento RADIAN le faltan datos que el anexo exige para su código: el tipo de operación, si el endoso es completo o en blanco, o los montos de la negociación. Complétalos antes de registrarlo: enviarlo incompleto gasta el consecutivo del evento y RADIAN lo rechaza igual.',
  // QUI-1188 · facturas de plataforma (Vendix es el emisor).
  DIAN_EVENT_006:
    'La aceptación tácita todavía no procede: el comercio debe haber registrado el recibo del bien o servicio y deben haber pasado 3 días hábiles sin reclamo ni aceptación expresa. Actualice desde la DIAN y vuelva a intentarlo.',
  DIAN_EVENT_007:
    'En las facturas de plataforma Vendix es el emisor: el acuse, el reclamo, el recibo y la aceptación expresa los registra el comercio. Vendix solo puede registrar la aceptación tácita.',

  // Umbral 5 UVT (Art. 616-1 ET / Res. 000165 de 2023)
  FISCAL_UVT_INVOICE_REQUIRED:
    'Esta venta supera 5 UVT y requiere factura electrónica: identifica al comprador (documento y nombre) antes de cerrarla. El tiquete POS solo cubre ventas por debajo del tope.',
  FISCAL_CONFIG_INCOMPLETE:
    'La configuración fiscal de esta entidad está incompleta.',
  // Sin nombrar el area: `parseApiError` mapea por codigo y no lee el `message`
  // del backend, que si la nombra. Quien quiera decir cual —y enlazar la
  // seccion del asistente— la toma de `details.area`.
  FISCAL_AREA_INACTIVE:
    'Este módulo fiscal no está activo para tu tienda. Actívalo en el asistente fiscal antes de usarlo.',
  // Identidad fiscal del EMISOR: razon social, municipio DIAN o departamento.
  // El backend manda en `details.missing` la lista completa de huecos y el
  // `cta` al wizard, asi que este texto no enumera campos — la superficie que
  // lo muestre debe leer `details` y pedirlos todos de una vez, en vez de
  // hacer que el operador los descubra de a uno por reintento.
  FISCAL_IDENTITY_INCOMPLETE:
    'Falta completar la identidad fiscal de tu empresa antes de emitir. Ve al manejo fiscal y llena los datos que aparecen pendientes.',
  FISCAL_STATUS_INCOMPLETE:
    'No se puede activar: faltan pasos por completar. Revisa los datos marcados como pendientes.',
  FISCAL_SCOPE_INVALID:
    'La operación no corresponde a la entidad fiscal actual.',
  FISCAL_OBLIGATION_NO_PERIODICITY:
    'Configura la periodicidad del IVA (bimestral o cuatrimestral) para generar tus obligaciones.',
  FISCAL_STORE_REQUIRED_001:
    'Elige una tienda: tu organización declara impuestos por tienda y esta operación se hace tienda por tienda.',
  FISCAL_DECLARATION_EVIDENCE_REQUIRED:
    'Adjunta el archivo de la declaración presentada o escribe el número de radicado para continuar.',
  FISCAL_IDEMPOTENCY_CONFLICT:
    'El reintento fiscal no coincide con el envío original.',
  FISCAL_ACCOUNTING_BLOCKED:
    'La contabilidad fiscal está bloqueada hasta que exista aceptación DIAN.',
  FISCAL_RESOLUTION_MISSING:
    'Este documento se numera contra una Autorización de Numeración de la DIAN y no hay ninguna vigente. Regístrala en Facturación → Impuestos y numeración (en la organización, Resoluciones).',
  FISCAL_RESOLUTION_EXHAUSTED:
    'Se acabaron los consecutivos del rango que autorizó la DIAN. Registra un rango nuevo en Facturación → Impuestos y numeración (en la organización, Resoluciones).',
  FISCAL_DOCUMENT_UNSUPPORTED:
    'Este tipo de documento fiscal aún no está implementado para DIAN propio.',
  FISCAL_PERIOD_CLOSED:
    'El periodo fiscal de esa fecha está cerrado y no admite movimientos. Reabre el periodo o usa una fecha dentro de un periodo abierto.',
  FISCAL_STATUS_LOCKED:
    'El manejo fiscal está bloqueado porque ya existen documentos fiscales emitidos. Esta configuración ya no se puede modificar.',
  FISCAL_STATUS_INVALID_TRANSITION:
    'No se puede cambiar el estado fiscal desde el estado actual. Refresca la página y vuelve a intentarlo.',
  FISCAL_SCOPE_MISSING_TAX_ID:
    'Falta el NIT de la entidad fiscal. Registralo en los datos legales antes de continuar.',
  // Responsabilidad de IVA (RUT). Cobrar IVA sin ser responsable produce una
  // factura que la DIAN acepta y que despues hay que corregir con nota credito,
  // asi que el corte es previo y el texto nombra donde se declara la condicion.
  FISCAL_VAT_NOT_RESPONSIBLE_001:
    'Esta tienda está registrada ante la DIAN como NO responsable de IVA, así que no puede asignar ni cobrar IVA. Si tu condición cambió, actualiza la responsabilidad fiscal (RUT) en el manejo fiscal antes de facturar con impuesto.',
  // 500 de configuracion del servidor, no del comerciante: sin la clave de
  // cifrado, guardar el secreto lo dejaria protegido con una clave visible en el
  // repositorio. Se corta antes de escribir, y el copy lo dice para que nadie
  // reintente creyendo que es un dato suyo.
  FISCAL_ENCRYPTION_KEY_MISSING:
    'No se pudo guardar el dato protegido: falta la clave de cifrado fiscal del servidor. No se guardó nada a medias. Es una configuración del servidor, no un dato tuyo — reporta este caso a soporte.',

  // Alcance fiscal (por tienda vs por organización)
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

  // Estado fiscal (asistente de activación)
  FISCAL_STATUS_WIZARD_STEP_INVALID:
    'Ese paso del asistente fiscal no existe. Recarga la página y retoma el asistente desde donde quedó.',
  FISCAL_STATUS_DEACTIVATION_BLOCKED:
    'No se puede desactivar el manejo fiscal: hay operaciones que dependen de él. Revisa los motivos señalados antes de reintentar.',
  FISCAL_STATUS_CONCURRENT_UPDATE:
    'Otra persona cambió el estado fiscal mientras editabas. Recarga la página para ver el estado actual y vuelve a aplicar tu cambio.',
  FISCAL_STATUS_PERMISSION_DENIED:
    'No tienes permiso para cambiar el estado fiscal de esta entidad. Solicítalo a un administrador de la organización.',

  // Fiscal seeding (plan de cuentas / impuestos / entidad contable)
  TAXES_ALREADY_SEEDED:
    'Los impuestos por defecto ya fueron creados para esta entidad fiscal. No los vuelvas a sembrar; edita los existentes en el paso de Impuestos de venta.',
  CHART_ALREADY_SEEDED:
    'El plan de cuentas (PUC) ya fue creado para esta entidad fiscal. No lo vuelvas a sembrar; edita las cuentas existentes en el paso de PUC.',
  CHART_NOT_SEEDED:
    'Aún no existe un plan de cuentas (PUC). Crealo en el paso de PUC antes de continuar.',
  MISSING_ACCOUNTING_ENTITY:
    'Falta la entidad fiscal de la tienda. Completa los datos legales (NIT y razón social) antes de crear el plan de cuentas.',

  // Invoicing
  INVOICING_ACQUIRER_EMAIL_REQUIRED:
    'El correo del cliente es obligatorio para crear la factura electrónica.',
  INVOICING_ACQUIRER_EMAIL_INVALID:
    'El correo del cliente no es válido (ej. cliente@dominio.com).',
  INVOICING_FIND_001: 'No se encontró la factura.',
  INVOICING_PDF_001: 'Esta factura todavía no tiene PDF. Genéralo desde la tienda que la emitió.',
  INVOICING_FIND_002: 'No se encontró la resolución de facturación.',
  INVOICING_FIND_003: 'No se encontró la orden asociada.',
  INVOICING_FIND_004: 'No se encontró la orden de venta asociada.',
  INVOICING_CREATE_001:
    'No se pudo crear la factura. Revisa los datos e intenta de nuevo.',
  // Sin el numero de la factura existente: `parseApiError` mapea por codigo y
  // nunca usa el `message` del backend. Quien quiera nombrarla —el detalle de
  // la orden lo hace— lo toma de `details.invoice_number`.
  INVOICING_CREATE_002:
    'Este documento ya tiene una factura emitida. Anulala antes de emitir otra.',
  INVOICING_CREATE_003:
    'Los pedidos de venta no registran impuestos, así que no se pueden facturar. Emite la factura desde la orden.',
  // QUI-1161: todas las líneas en $0 sin impuesto. No es un error de la venta.
  INVOICING_CREATE_004:
    'Esta orden no tiene valor a facturar: todas sus líneas están en $0. No se emitió factura electrónica ni se usó ningún número.',
  // F2-R15: respaldo. `parseApiError` muestra primero el mensaje del backend,
  // que nombra el documento y los planes que lo incluyen.
  PLAN_MODULE_NOT_INCLUDED:
    'Tu plan no incluye esta funcionalidad. Revisa los planes que la incluyen para mejorarlo.',
  INVOICING_AREA_001:
    'La facturación electrónica no está activa para esta tienda. Actívala en Configuración fiscal.',
  INVOICING_ENABLEMENT_001:
    'Tu habilitación ante la DIAN aún no está viva. Completa el set de pruebas y activa producción antes de emitir.',
  INVOICING_VALIDATE_001:
    'La factura no cumple las validaciones. Revisa los datos.',
  INVOICING_STATUS_001:
    'No puedes pasar la factura a ese estado desde el actual.',
  INVOICING_STATUS_002: 'No puedes modificar la factura en su estado actual.',
  INVOICING_REJECTED_CORRECTION_001:
    'La DIAN rechazó esta factura: antes de reenviarla con el mismo número solo puedes corregir el cliente, los códigos y las descripciones. Si necesitas cambiar cantidades, precios, descuentos o impuestos, anula la factura y vuelve a facturar.',
  INVOICING_RESOLUTION_001:
    'No hay una resolución activa para numerar facturas. Configura una en Facturación → Impuestos y numeración (en la organización, Resoluciones).',
  INVOICING_RESOLUTION_002:
    'La resolución se agotó. Crea una nueva resolución para seguir facturando.',
  // Una resolución que ya numeró documentos es evidencia fiscal: se desactiva,
  // no se borra. El backend manda el detalle (cuántos documentos, en qué número
  // va), así que estos textos son el respaldo cuando ese detalle no llega.
  INVOICING_RESOLUTION_003:
    'La resolución ya emitió documentos o consumió numeración ante la DIAN. Desactívala en vez de borrarla.',
  INVOICING_RESOLUTION_004:
    'La configuración fiscal activa apunta a esta resolución. Reasígnala antes de borrarla o desactivarla.',
  INVOICING_RESOLUTION_005:
    'El prefijo, el tipo de documento y el rango inicial quedan fijos una vez la resolución consumió numeración. Crea una resolución nueva.',
  // Escáner IA de resoluciones DIAN. Nada se guarda al escanear, así que estos
  // errores solo significan "no pude leerla": el usuario siempre puede seguir
  // escribiendo la resolución a mano.
  RESOLUTION_SCAN_NO_FILE: 'Sube una foto o un PDF de la resolución DIAN.',
  RESOLUTION_SCAN_INVALID_FILE:
    'Formato no soportado. Usa JPG, PNG, WebP o PDF.',
  // El backend manda el nombre de la app en el detalle; este texto es el
  // respaldo cuando ese detalle no llega.
  AI_VISION_001:
    'Este escáner no tiene un modelo de visión enlazado. Regístralo en super-admin → IA → Configuraciones; mientras tanto, escribe los datos a mano.',
  RESOLUTION_SCAN_AI_FAIL:
    'La IA no pudo leer la resolución. Intenta con una foto más nítida o escribe los datos a mano.',
  RESOLUTION_SCAN_PARSE_FAIL:
    'La IA respondió algo que no se pudo interpretar. Intenta de nuevo o escribe los datos a mano.',
  // Escáner IA de planillas de ruta y de socios (QUI-1020: no tenían texto).
  RTSCAN_NO_FILE: 'Sube una foto o un PDF de la planilla.',
  RTSCAN_INVALID_FILE: 'Formato no soportado. Usa JPG, PNG, WebP o PDF.',
  RTSCAN_AI_FAIL:
    'No se pudo analizar la planilla por un problema del servicio. Intenta de nuevo.',
  RTSCAN_PARSE_FAIL:
    'No pudimos leer la planilla. Intenta con una foto más nítida y completa.',
  RTSCAN_MATCH_001:
    'Una fila de la planilla no coincide con ninguna parada de la ruta. Revisa que sea la planilla correcta.',
  RTSCAN_CONFIRM_INVALID:
    'No se aplicó ningún cambio: hay datos de la planilla fuera de rango o incompletos (monto, confianza o motivo). Corrígelos y vuelve a confirmar.',
  MEMBER_SCAN_NO_FILE: 'Sube una foto o un PDF con la lista de socios.',
  MEMBER_SCAN_INVALID_FILE:
    'Formato no soportado. Usa una imagen (JPG, PNG, WebP), un PDF, Excel (xlsx, xls) o CSV.',
  MEMBER_SCAN_AI_FAIL:
    'No se pudo analizar la lista por un problema del servicio. Intenta de nuevo.',
  MEMBER_SCAN_PARSE_FAIL:
    'No pudimos leer la lista de socios. Intenta con un archivo más nítido.',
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
  RUT_SCAN_NO_FILE: 'Sube una foto o un PDF del RUT.',
  RUT_SCAN_INVALID_FILE: 'Formato no soportado. Usa JPG, PNG, WebP o PDF.',
  RUT_SCAN_AI_FAIL:
    'La IA no pudo leer el RUT. Intenta con una foto más nítida o escribe los datos a mano.',
  RUT_SCAN_PARSE_FAIL:
    'La IA respondió algo que no se pudo interpretar. Intenta de nuevo o escribe los datos a mano.',
  // Escáner IA de la habilitación DIAN (software + set de pruebas + resolución
  // de pruebas). Mismo contrato: no persiste nada, así que un fallo solo
  // significa "no pude leerlo".
  HABILITATION_SCAN_NO_FILE:
    'Sube al menos una foto o PDF de la habilitación DIAN.',
  HABILITATION_SCAN_INVALID_FILE:
    'Formato no soportado. Usa JPG, PNG, WebP o PDF.',
  HABILITATION_SCAN_TOO_MANY_FILES:
    'Máximo 3 documentos por escaneo. Quita alguno e inténtalo de nuevo.',
  HABILITATION_SCAN_AI_FAIL:
    'La IA no pudo leer los documentos de habilitación. Intenta con fotos más nítidas o escribe los datos a mano.',
  HABILITATION_SCAN_PARSE_FAIL:
    'La IA respondió algo que no se pudo interpretar. Intenta de nuevo o escribe los datos a mano.',
  // Escáner IA de «Nueva factura» (cotizaciones, órdenes de compra, RUT del
  // cliente…). FacturIA sólo completa el formulario: un fallo significa «no
  // pude leerlo», el formulario sigue disponible para capturarlo a mano.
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
  SUPPORT_DOCUMENT_SCAN_NO_INPUT:
    'Sube un PDF o una foto, o pega el texto de la compra.',
  SUPPORT_DOCUMENT_SCAN_TOO_MANY_FILES:
    'Máximo 3 archivos por lectura. Quita alguno e inténtalo de nuevo.',
  SUPPORT_DOCUMENT_SCAN_UNSUPPORTED_TYPE:
    'Formato no soportado. Usa PDF, JPG, PNG o WebP.',
  SUPPORT_DOCUMENT_SCAN_AI_FAILED:
    'La IA no pudo leer el documento. Prueba con una foto más nítida, pega el texto o llena los datos a mano.',
  SUPPORT_DOCUMENT_SCAN_NOT_READY:
    'La lectura con IA no está disponible en este momento. Llena los datos a mano o inténtalo más tarde.',
  SUPPORT_DOCUMENT_SCAN_PLATFORM_FORBIDDEN:
    'Esta lectura solo está disponible para el equipo de Vendix, sin tienda seleccionada.',
  INVOICING_RESOLUTION_006:
    'La identidad fiscal no tiene una entidad contable activa, y una resolución tiene que colgar de una. Actívala antes de crear la resolución.',
  INVOICING_RESOLUTION_007:
    'Ya existe una resolución activa con ese prefijo para ese tipo de documento. Usa otro prefijo o desactiva la anterior.',
  // 008 es la puerta del contrato fiscal por tipo de documento: qué campos exige
  // la DIAN a una factura de venta, a una nota, a un documento soporte. La
  // corrección es distinta según el campo, así que el backend manda el detalle.
  INVOICING_RESOLUTION_008:
    'La resolución no cumple lo que la DIAN exige para ese tipo de documento. Revisa los campos señalados.',
  // El rango y la vigencia los fija la DIAN en la autorización de numeración:
  // aquí no se corrige un criterio propio, se transcribe bien el documento.
  INVOICING_RESOLUTION_009:
    'El rango autorizado no es válido: deben ser dos números enteros positivos y el final mayor que el inicial. Cópialos de la autorización de numeración.',
  INVOICING_RESOLUTION_010:
    'La vigencia no es válida: la fecha final debe ser posterior a la inicial. Cópialas de la autorización de numeración.',
  /**
   * ESTE MENSAJE EXISTE POR UN RECHAZO REAL DE LA DIAN.
   *
   * Se guardó una clave técnica de 38 caracteres —dos perdidos al copiarla, todos
   * hexadecimales, nada a la vista que delatara el error—. La ClTec es el único
   * dato del CUFE que NO viaja en el XML, así que la DIAN fue el primer sistema
   * capaz de notarlo: recomputó el hash con la clave verdadera, no coincidió y
   * rechazó la factura. El consecutivo autorizado ya estaba gastado, y eso no se
   * recupera.
   *
   * Por eso el texto dice DÓNDE conseguirla y no solo qué está mal: quien captura
   * una resolución no tiene por qué saber que son 40 o 64 caracteres.
   */
  INVOICING_RESOLUTION_011:
    'La clave técnica (ClTec) debe tener 40 o 64 caracteres hexadecimales, según la emita la DIAN. Cópiala completa del PDF de la autorización de numeración: si está incompleta, la DIAN rechaza cada factura por CUFE mal calculado y el consecutivo que gasta no se recupera.',
  // Archivado de resoluciones (las resoluciones DIAN nunca se borran).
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
  INVOICING_DUP_001: 'Ya existe una factura con ese número.',
  INVOICING_PROVIDER_001:
    'Falló la comunicación con el proveedor de facturación electrónica.',
  INVOICING_PROVIDER_002:
    'El proveedor de facturación electrónica no está configurado para esta tienda. Complétalo en Facturación → Configuración DIAN.',
  INVOICING_PROVIDER_003:
    'Faltan datos obligatorios para transmitir a la DIAN. Revisa la configuración DIAN y la resolución de numeración.',
  // Este NO es un fallo de Vendix: la DIAN juzgó el documento y lo rechazó
  // nombrando la regla que se violó. Ese detalle viaja en `details.dian_errors`,
  // así que la UI debe enumerarlo — este texto es solo el encabezado.
  INVOICING_PROVIDER_004:
    'La DIAN rechazó el documento. Revisa los motivos que reporta y corrígelos antes de reintentar.',
  INVOICING_CUFE_001:
    'Los valores con los que se calculó la clave del documento no coinciden con los del XML. No se transmitió nada y no se gastó numeración. Reporta este caso: es un fallo interno, no un dato tuyo.',
  // La DIAN valida la coherencia entre cantidad y unidad: 3 metros declarados
  // como `EA` afirman "3 unidades". Antes se emitía `EA` de relleno ante
  // cualquier fallo de resolución, así que el documento salía aceptado y falso.
  // El backend nombra las líneas y los productos en `details`.
  DIAN_UNIT_CODE_001:
    'No se puede determinar la unidad de medida de una o más líneas del documento, y no se emite con una unidad de relleno. Revisa en Productos que esos artículos existan en esta tienda y tengan una unidad de stock válida.',
  DIAN_UNIT_CODE_002:
    'No se pudo leer el catálogo de unidades de medida para armar el documento. Es un fallo temporal: vuelve a intentar en unos segundos. No se gastó numeración.',
  // Gemelo de CUFE_001: estructura, no contenido. Un elemento fuera del orden
  // que fija el `xsd:sequence` de UBL produce un documento con TODOS los datos
  // correctos que la DIAN rechaza igual. Se corta antes de firmar, así que lo
  // primero que hay que decir es que no se perdió el consecutivo — ese es el
  // miedo real de quien ve fallar una emisión.
  INVOICING_XSD_001:
    'El XML generado no cumple la estructura que exige la DIAN, así que no se firmó ni se transmitió nada: el borrador conserva su número y no se gastó numeración. Es un fallo interno del generador, no un dato tuyo — reporta este caso a soporte.',
  // El backend recalcula toda la aritmética del documento, así que un importe
  // de impuesto que no cuadre se corrige solo. Este código es el único caso que
  // no se puede recalcular: importe sin tarifa. El mensaje del backend nombra la
  // línea concreta, así que la UI debe preferirlo sobre este texto genérico.
  INVOICING_CALC_001:
    'Una línea declara un impuesto pero no indica su tarifa. Agrega el impuesto con su tarifa (por ejemplo IVA 19%) o deja el importe en cero.',
  /**
   * Genérico a propósito: el backend manda en `message` la lista de
   * identificadores rechazados y si el problema es que no existen o que son de
   * otra organización, y `parseApiError` prefiere ese texto. Este es el respaldo
   * para cuando la respuesta llega sin cuerpo.
   */
  INVOICING_CALC_002:
    'Uno de los impuestos del documento ya no está en el catálogo de la tienda. Vuelve a elegirlo en la línea y guarda de nuevo.',
  /** Mismo respaldo genérico que el anterior, sobre producto y variante. */
  INVOICING_CALC_003:
    'Una de las líneas apunta a un artículo que no está en el catálogo de esta tienda. Vuelve a elegirlo desde el buscador de productos.',
  /** Mismo respaldo genérico que el anterior, sobre el adquiriente. */
  INVOICING_CALC_004:
    'El cliente del documento no está en esta organización. Vuelve a elegirlo desde el buscador de clientes.',
  /**
   * Residuo no absorbible (A.3, F-055). La combinación precio × cantidad −
   * descuento con esas tarifas no cierra al centavo ni moviendo la base de a
   * 1¢: el servidor la detuvo ANTES de numerar, así que no se gastó
   * consecutivo. Re-guardar no la arregla (el cálculo es determinista):
   * hay que mover el importe.
   *
   * Encabezado: el `details.blockers[]` trae el hallazgo por línea con su
   * `problem` y su `fix` redactados — la UI DEBE enumerarlos
   * (`extractArithmeticBlockers`), igual que con la familia PREVALIDATION.
   *
   * Nombre pactado con A.2 (`INVOICING_CALC_00X` en F-060): si el motor numera
   * distinto, renombrar acá, en `submitErrorHeading` y en el mapa de
   * requisitos, nunca solo en un sitio.
   */
  INVOICING_CALC_005:
    'Los impuestos de una línea no se pueden repartir dentro de su valor. El documento se detuvo antes de tomar consecutivo y no se gastó numeración. Abre la línea señalada, revisa la tarifa de cada impuesto y vuelve a guardar: no hace falta cambiar el precio.',
  /**
   * Entrada inválida en la línea (A.3, hermano de `CALC_005`). El servidor
   * detuvo el documento ANTES de numerar porque un número no es utilizable
   * (no finito, sobre-descuento, escala o tarifa inválida) y facturarlo en
   * cero silencioso sería peor. El detalle nombra la línea y el motivo.
   */
  INVOICING_CALC_006:
    'Una línea trae un dato que no se puede facturar (un número inválido, un descuento mayor que el precio o una escala de precio desconocida) y el documento se detuvo antes de tomar consecutivo: no se gastó numeración. Corrige la línea señalada en el detalle en vez de emitirla en cero.',
  /**
   * PREVALIDACIÓN FISCAL — los cuatro mensajes siguientes son ENCABEZADOS.
   *
   * El backend rechaza el documento ANTES de firmarlo y transmitirlo, y manda en
   * `details.blockers[]` un hallazgo por regla incumplida, cada uno con su
   * `problem` (qué está mal y por qué la DIAN lo rechaza) y su `fix` (qué tocar y
   * en qué pantalla). La UI DEBE enumerar esa lista: estos textos solo dicen de
   * qué familia es el problema, porque un documento puede incumplir varias reglas
   * a la vez y ninguna frase única las describe.
   *
   * OJO CON LA NUMERACIÓN (B.1, F-027): este bloqueo es previo a la FIRMA,
   * no al número. `invoice-flow.validate()` toma el consecutivo ANTES de
   * prevalidar (la resolución se mide contra el número), así que un bloqueo
   * saliendo de «Validar» ya gastó el número: queda como hueco. Lo que salva
   * numeración es corregir en la puerta de requisitos (emit-readiness) ANTES
   * de validar, no después del rechazo. Un rechazo de la DIAN gasta otro
   * consecutivo que tampoco se recupera.
   */
  INVOICING_PREVALIDATION_001:
    'Las cuentas del documento no cuadran y la DIAN lo rechazaría. Revisa los descuadres señalados: normalmente basta con volver a guardar el documento para que se recalculen los totales.',
  INVOICING_PREVALIDATION_002:
    'La resolución de numeración no respalda este documento: revisa su vigencia, su rango y que el prefijo coincida con el número emitido. Se corrige en Facturación → Impuestos y numeración (en la organización, Resoluciones).',
  // El caso real: una clave técnica de 38 caracteres hizo rechazar una factura y
  // quemó el consecutivo. El texto dice DÓNDE conseguirla porque quien captura
  // una resolución no tiene por qué saber que son 40 o 64 caracteres.
  INVOICING_PREVALIDATION_003:
    'La clave técnica (ClTec) de la resolución falta o está incompleta. Cópiala completa del PDF de la autorización de numeración de la DIAN: son 40 o 64 caracteres, y si falta uno solo la DIAN rechaza cada factura y el consecutivo que gasta no se recupera.',
  INVOICING_PREVALIDATION_004:
    'El contenido del documento no se puede emitir tal como está: revisa la moneda, las unidades de medida de las líneas y el tipo de operación. El detalle señala cada línea y qué corregir.',

  /**
   * Retenciones DECLARADAS POR EL CLIENTE al crear la factura.
   *
   * El backend separa el "concepto que no es tuyo" del "concepto borrado /
   * inactivo" para que el mensaje ayude al depurador a saber qué pasó, no para
   * que parezca que se trata del mismo problema. El del backend ya nombra
   * ambos y los detalles llevan la lista de `concept_id`s malos.
   */
  INVOICING_WITHHOLDING_002:
    'Alguna retención declarada referencia conceptos que no existen, están inactivos o pertenecen a otra tienda. Revisa la lista de conceptos en Contabilidad → Retenciones y reemplaza los que falten o no apliquen.',
  INVOICING_WITHHOLDING_003:
    'La retención declarada no cuadra con la base y la tarifa: la diferencia entre el importe y `base × rate` supera 1 centavo. Una diferencia mayor ya no es truncado, es un dato mal capturado. Revisa la base, la tarifa o el importe y vuelve a enviar.',

  /**
   * AIU — el error que estos tres mensajes evitan NO se ve.
   *
   * Un contrato AIU mal clasificado produce una factura que la DIAN ACEPTA
   * declarando menos IVA del que se debe; el faltante aparece meses después, ya
   * con sanción e intereses, y sólo se corrige con nota crédito. Por eso los
   * textos nombran la pantalla de configuración: quien factura no tiene por qué
   * saber que existen dos regímenes de base gravable, pero sí tiene que poder
   * llegar a donde se elige el suyo.
   */
  INVOICING_AIU_001:
    'La base gravable del AIU es menor al 10% del valor del contrato, que es el mínimo legal para los servicios del artículo 462-1 (aseo y cafetería, vigilancia y servicios temporales de empleo). Sube el AIU o, si tu contrato es de construcción de bien inmueble, cambia el régimen en Configuración → Facturación e impuestos → Perfiles de factura.',
  INVOICING_AIU_002:
    'Falta el objeto del contrato AIU, o no tiene la longitud que exige la DIAN (entre 20 y 5.000 caracteres). Descríbelo en Configuración → Facturación e impuestos → Perfiles de factura: viaja en la línea de Administración y sin él la DIAN rechaza el documento.',
  INVOICING_AIU_003:
    'Una línea está marcada como componente AIU (Administración, Imprevistos o Utilidad) pero el documento no es un contrato AIU. Cambia el tipo de operación a AIU o quita la marca de la línea: como está, el componente se ignora y la línea se factura como una venta normal.',

  /**
   * AIU 004-006 — los tres nacen de la misma decisión: **la base gravable la
   * fija el régimen, nunca lo que la línea declare.** El servidor se niega a
   * inventar la tarifa ausente porque una factura sub-declarada la DIAN la
   * ACEPTA, y el faltante sólo se corrige con nota crédito y la sanción ya
   * corriendo. Es preferible no emitir.
   */
  INVOICING_AIU_004:
    'Una línea del AIU entra a la base gravable y no declara impuesto, y no hay perfil de facturación que aporte la tarifa de ese componente. Declara el impuesto en la línea o elige un perfil que defina la tarifa: si se emitiera así, el IVA quedaría por debajo del que corresponde y eso sólo se corrige después con nota crédito.',
  INVOICING_AIU_005:
    'El impuesto de una línea contradice el régimen AIU del documento. La base gravable la determina el régimen —artículo 462-1 grava Administración, Imprevistos y Utilidad; Decreto 1372/1992 grava sólo la Utilidad—, no lo que la línea declare. Revisa el impuesto de la línea o el régimen del perfil: como está, el documento declararía un IVA que sus líneas no respaldan.',
  // Las bases son TRES, no dos. El texto anterior nombraba sólo las dos
  // primeras, y ese olvido no era cosmético: este mensaje se muestra justo
  // cuando el comerciante tiene que elegir una base, así que esconderle
  // `subtotal` lo empuja a marcar 462-1 o Decreto 1372/1992 para un contrato
  // que correspondía a subtotal — o sea a declarar el IVA mal, que es
  // exactamente el daño que este código existe para evitar. El backend ya
  // nombra las tres (`error-codes.ts`, INVOICING_AIU_006: «none of the THREE
  // known taxable bases») y el formulario ya ofrece `subtotal`
  // (`invoice-section-aiu.component.ts`), así que el copy era el único sitio
  // que seguía contando dos.
  INVOICING_AIU_006:
    'El documento declara una base gravable de AIU que no existe. Las tres válidas son el artículo 462-1 del Estatuto Tributario (grava Administración, Imprevistos y Utilidad, con piso legal del 10 %), el Decreto 1372/1992 (grava sólo la Utilidad, sin piso) y subtotal (renuncia al tratamiento AIU y grava el contrato completo, incluido el costo reembolsable). No son intercambiables: gravan bases distintas. Elige una en el perfil de facturación.',

  /**
   * XSD_002 — el descuadre de totales. Lo PRIMERO que hay que decir es lo mismo
   * que en `XSD_001`: no se gastó numeración. Quien ve fallar una emisión teme
   * haber quemado un consecutivo autorizado, y aquí la comprobación corre
   * ANTES de firmar.
   */
  INVOICING_XSD_002:
    'Los totales del documento no cuadran con lo que declaran sus líneas, así que no se firmó ni se transmitió nada y el borrador conserva su número: no se gastó numeración. Ocurre cuando la base gravable de la cabecera no coincide con la suma de las bases de las líneas. Previsualiza el perfil para ver qué línea no está aportando su base.',

  // ── Perfiles de facturación ───────────────────────────────────────────────
  INVOICING_PROFILE_001:
    'El perfil de facturación no existe o no pertenece a esta tienda.',
  INVOICING_PROFILE_002:
    'Otro perfil del mismo tipo de operación quedó como predeterminado al mismo tiempo. Vuelve a intentarlo: sólo puede haber un predeterminado por tipo, y la base lo garantiza.',
  INVOICING_PROFILE_003:
    'Este perfil no se puede eliminar porque hay facturas timbradas que lo referencian: su configuración es la que reproduce esas facturas y borrarla las dejaría sin respaldo. Desactívalo en su lugar — deja de ofrecerse al facturar y las facturas existentes siguen intactas.',
  INVOICING_PROFILE_004:
    'Ya existe un perfil con ese nombre en esta tienda. Elige otro nombre.',
  INVOICING_PROFILE_005:
    'La configuración del perfil no es válida fiscalmente. Los porcentajes de Administración, Imprevistos y Utilidad deben sumar exactamente 100, la base gravable no puede quedar por debajo del 10% mínimo del artículo 462-1, y la matriz de impuestos tiene que estar de acuerdo con el régimen elegido. Los campos con problema quedan marcados en el formulario.',
  INVOICING_PROFILE_007:
    'Un perfil inactivo no puede ser el predeterminado. Actívalo primero: el predeterminado es el que se usa al facturar sin elegir perfil, así que tiene que estar disponible.',
  INVOICING_PROFILE_VERSION_001:
    'Esa versión del perfil no existe. El historial puede haberse actualizado mientras la mirabas: vuelve a abrirlo para ver las versiones disponibles.',

  /**
   * PREVIEW_001 — no es un error del usuario, es un cinturón de seguridad que
   * salta. La previsualización tiene prohibido tocar la numeración autorizada:
   * un consecutivo tomado y no usado es irrecuperable. Si este código aparece,
   * el cinturón funcionó — pero hay un defecto que reportar.
   */
  INVOICING_PREVIEW_001:
    'La previsualización no se generó porque intentó consumir numeración autorizada, y eso está prohibido: no se reservó ningún número. Es un fallo interno, no un dato tuyo — reporta este caso a soporte.',
  INVOICING_PREVIEW_002:
    'Los datos de la muestra no permiten calcular la previsualización. Indica el valor del contrato o las líneas de ejemplo —uno de los dos, no ambos— y comprueba que el AIU no supere el valor del contrato.',

  /**
   * DIVISA — la factura siempre se emite en pesos; la divisa sólo se DECLARA.
   * Ninguno de los dos casos se puede resolver adivinando una tasa, así que los
   * mensajes piden el dato en vez de prometer un reintento.
   */
  INVOICING_TRM_001:
    'No se pudo obtener la TRM oficial para la fecha de la operación y no se indicó una tasa manual. Escribe la tasa de cambio en el documento: no se inventa ninguna, porque una tasa equivocada cambia el valor en pesos de la factura.',
  INVOICING_CURRENCY_001:
    'Para una divisa distinta del dólar hay que indicar la tasa de cambio a mano. La TRM oficial sólo cotiza dólar-peso, así que Vendix no puede derivar la equivalencia de otra moneda por su cuenta.',

  // Solicitudes de factura a nombre del cliente. El 001 lo ve el comerciante en
  // el panel; el 002/003/004 los ve el CLIENTE FINAL en el formulario público
  // post-venta, y por eso su copy habla de «la tienda» y no de «el cliente».
  INVOICING_DATA_REQUEST_001:
    'La solicitud ya no está pendiente de procesar: puede que el proceso automático la haya tomado primero. Actualiza la lista para ver en qué estado quedó.',
  INVOICING_DATA_REQUEST_002:
    'El enlace para solicitar tu factura no es válido. Pídele a la tienda uno nuevo.',
  INVOICING_DATA_REQUEST_003:
    'El enlace para solicitar tu factura venció. Pídele a la tienda uno nuevo.',
  INVOICING_DATA_REQUEST_004:
    'Este enlace ya recibió tus datos y sólo se puede usar una vez. La tienda está emitiendo tu factura.',

  // Sesión de producción del día (Producción y Planta)
  PRODUCTION_SESSION_NOT_FOUND:
    'No encontramos esa sesión de producción. Recarga la página para ver tu sesión actual.',
  PRODUCTION_SESSION_ALREADY_CLOSED:
    'Esta sesión de producción ya estaba cerrada. Recarga la página para ver tu sesión actual.',
  PRODUCTION_SESSION_NOT_OWNER:
    'Solo quien abrió la sesión de producción (o un administrador) puede cerrarla.',
  PRODUCTION_SESSION_REQUIRED:
    'No tienes una sesión de producción activa. Inicia tu sesión de producción del día para producir.',
  PRODUCTION_SESSION_EXPIRED:
    'Tu sesión de producción de un día anterior sigue abierta. Ciérrala e inicia la de hoy para producir.',
  MFG_PLANT_DEFAULT_LOCKED:
    'Esta es la planta por defecto. Marca otra planta como «Planta por defecto» antes de desactivarla.',
  MFG_PLANT_INACTIVE: 'La planta está desactivada. Elige una planta activa.',
  MFG_PLANT_REQUIRED: 'Hay varias plantas activas. Elige la planta.',
  MFG_PLANT_ACCESS_DENIED: 'No tienes acceso a esta planta. Pide que te asignen a ella.',
  MFG_PLANT_USERS_FORBIDDEN:
    'Solo el dueño o un administrador pueden asignar personas a una planta.',
  MFG_PLANT_CODE_DUPLICATE: 'Ya hay una planta con ese código. Escribe otro.',
  MFG_PLANT_INVALID_PRODUCT:
    'Una planta solo puede producir productos por lote o con fórmula activa. Revisa la lista de «Qué produce».',
  MFG_PLANT_INVALID_USER:
    'Solo puedes dar acceso a la planta a personas activas del equipo de la tienda.',

  // Kitchen tickets (Restaurant Suite Fase K audit jun-2026)
  KDS_STATION_LOCKED:
    'Otro operador tiene esta estación. Pídele que cierre su turno o solicita a un administrador que tome la estación.',
  KDS_VOICE_DISABLED:
    'La voz está apagada en la configuración del KDS. El tablero sigue funcionando.',
  KDS_VOICE_NOT_IN_PLAN:
    'Tu plan no incluye voz con IA. El tablero sigue funcionando sin voz.',
  KDS_VOICE_QUOTA_EXHAUSTED:
    'Tu tienda se quedó sin saldo de IA. El tablero sigue funcionando sin voz.',
  KDS_VOICE_UNAVAILABLE:
    'No se pudo generar la voz en este momento. El tablero sigue funcionando.',
  KITCHEN_FIRE_ALL_ALREADY_CONSUMED: 'Este plato ya se envió a cocina.',
  KITCHEN_TICKET_NOT_TAKEAWAY:
    'Este ticket incluye platos de mesa. Entrégalos desde la mesa, no desde cocina.',
  ORDER_ITEM_UNDO_UNAVAILABLE:
    'Ya no se puede deshacer. Si fue un error, cancela el producto desde la cuenta.',
  ORDER_ITEM_NOT_DELIVERABLE:
    'Aún no está listo. Podrás entregarlo cuando cocina o la barra lo marque «Listo» en el KDS.',
  KITCHEN_TICKET_NOT_READY:
    'Este plato aún no está listo. Espera a que cocina lo marque como listo en el KDS antes de entregarlo.',
  KITCHEN_TICKET_ALREADY_DELIVERED:
    'Este plato ya estaba entregado. Actualiza el tablero para ver su estado actual.',
  KITCHEN_TICKET_ALREADY_CANCELLED:
    'Este plato fue cancelado en cocina. Revisa el ticket antes de intentar entregarlo.',
  KITCHEN_TICKET_ALREADY_IN_PREPARATION:
    'El ticket ya está en preparación.',
  KITCHEN_TICKET_ALREADY_READY:
    'El ticket ya está listo para entregar.',
  KITCHEN_TICKET_ITEM_CHANGED:
    'El plato cambió de estado. Actualiza cocina.',
  KITCHEN_TICKET_INVALID_STATE:
    'No se puede realizar esta transición en el estado actual del ticket de cocina.',
  KITCHEN_TICKET_CANNOT_REVERT:
    'El ticket está en su estado inicial y no se puede revertir.',
  KITCHEN_TICKET_REVERT_ORDER_FINISHED:
    'La orden ya esta finalizada; no se puede revertir la entrega del ticket.',
  KITCHEN_TICKET_NOT_FOUND: 'Ticket de cocina no encontrado.',
  KITCHEN_TICKET_EXPIRED:
    'Este plato venció al cerrar el día de negocio y ya no admite cambios en cocina.',

  // Recetas por variante (`RecipesService.create`). El rendimiento de una
  // receta es el par (plato, variante): un plato CON variantes exige indicar
  // la variante y nunca admite la receta base; un plato SIN variantes prohíbe
  // la variante, igual que si la variante pertenece a otro plato.
  RECIPE_VARIANT_REQUIRED:
    'Este plato tiene variantes, así que la receta se crea sobre una variante concreta y no sobre el plato base. Elige en el campo de rendimiento la variante que produce esta receta.',
  RECIPE_VARIANT_MISMATCH:
    'La variante elegida no pertenece a este plato, o el plato no tiene variantes y por eso no admite ninguna. Vuelve a elegir el rendimiento de la receta.',

  // Ciclo de vida de recetas (desactivar/reactivar/eliminar). Red de
  // seguridad: el backend redacta el detalle accionable (receta existente,
  // ticket abierto, componente inválido) y `parseApiError` lo prefiere cuando
  // es presentable; estos textos solo aparecen si ese detalle no llega.
  RECIPE_NOT_FOUND: 'Receta no encontrada.',
  RECIPE_DUP_PRODUCT:
    'Ya existe una receta para este plato. Si está inactiva, reactívala desde la lista en vez de crear otra.',
  RECIPE_ACTIVATION_BLOCKED_INVALID_ITEMS:
    'La receta no se puede activar porque tiene componentes con cantidad inválida. Corrige las cantidades antes de activarla.',
  RECIPE_HAS_OPEN_TICKETS:
    'La receta no se puede eliminar definitivamente porque tiene tickets de cocina u órdenes de producción abiertas. Resuélvelos primero.',

  // QR Table dine-in (comensal — cuenta de mesa)
  TABLE_NOT_FOUND:
    'No encontramos esta mesa. Vuelve a escanear el código QR.',
  TABLES_CHANGED_001:
    'Las mesas de la tienda acaban de cambiar. Revisa y vuelve a intentarlo.',
  TABLE_SESSION_NOT_FOUND:
    'Aún no hay una cuenta abierta para esta mesa. Llama al mesero para que la abra.',
  TABLE_SESSION_ALREADY_OPEN:
    'Esta mesa ya tiene una cuenta abierta.',
  ORD_TABLE_REASSIGN_ORDER_STATE_001:
    'Esta orden está cancelada o reembolsada. No se puede devolver a una mesa.',
  ORD_TABLE_REASSIGN_NOT_ELIGIBLE_001:
    'Esta orden ya fue cobrada, dividida o facturada. Revisa su historial antes de reasignarla.',
  // B.5 / ERR-39 — aviso de apertura exitosa, no error ni confirmación.
  TABLE_REOPENED_FROM_CLEANING_001:
    'Esta mesa estaba en limpieza. Verifica que esté lista para atender.',
  TABLE_SESSION_CLOSED:
    'La cuenta de esta mesa ya fue cerrada.',
  // QUI-1313 — el backend manda el texto con el monto; este es el respaldo.
  TABLE_SESSION_UNPAID_BALANCE:
    'La cuenta de esta mesa tiene saldo por cobrar. Cóbrala antes de cerrar o liberar la mesa.',
  POS_TABLE_SESSION_ALREADY_CHARGED:
    'La cuenta ya está pagada: no queda saldo por cobrar.',
  // El backend manda el texto con el monto que falta; este es el respaldo.
  POS_TABLE_BALANCE_CHANGED_001:
    'El saldo de la cuenta cambió. Revisa cuánto falta por cobrar.',
  // El backend manda el texto con los montos; este es el respaldo.
  POS_SALE_TOTAL_CHANGED_001:
    'No se cobró: el total de la venta cambió. Revísalo con el cliente y vuelve a cobrar.',
  POS_TABLE_CHARGE_IN_PROGRESS_001:
    'Esta cuenta se está cobrando en otro equipo. Espera un momento y vuelve a intentar.',
  // QUI-1351 — pagos de mesa: confirma quien maneja caja; comprobante del comensal.
  POS_TABLE_PAYMENT_CONFIRM_FORBIDDEN_001:
    'Solo quien maneja la caja puede confirmar este pago. Pídele a caja que lo confirme.',
  // El backend manda el texto con el monto que falta; este es el respaldo.
  PAYVAL_EXCEEDS_CREDIT_BALANCE:
    'Este pago supera el saldo de la venta a crédito. Registra el saldo en Cuentas por cobrar.',
  // QUI-1462 — «¿entró este pago?»
  PAYVAL_CHECK_NOT_FOUND: 'No encontramos esta consulta de pago.',
  PAYVAL_CHECK_FORBIDDEN: 'Tu rol no permite consultar si un pago entró. Pídeselo al dueño.',
  PAYVAL_CHECK_APPLY_FORBIDDEN: 'Tu rol no permite validar pagos. Pídeselo al dueño.',
  PAYVAL_CHECK_INPUT: 'Envía la foto del comprobante o el valor del pago, no ambos.',
  PAYVAL_CHECK_NOT_CONFIRMED: 'Este pago ya no está confirmado. Vuelve a consultarlo antes de aplicarlo.',
  PAYVAL_CHECK_SALE_MISMATCH: 'El valor de esta venta no es igual al que llegó al banco.',
  PAYVAL_CHECK_IN_PROGRESS: 'Este pago se está aplicando a esa venta. Intenta de nuevo en un momento.',
  PAYVAL_CHECK_RECEIPT_USED: 'Este comprobante ya se usó en otra venta. No lo uses para esta.',
  PAYVAL_CHECK_NEEDS_REVIEW: 'Este pago necesita revisión. Ábrelo en Pagos para validarlo.',
  PAYVAL_AUTO_ACK_REQUIRED:
    'Confirma que aceptas el riesgo de la validación automática. Si no ves la pregunta, recarga la página.',
  PAYVAL_AUTO_REQUIRES_ASSISTANT:
    'Activa el asistente de validación antes de elegir la validación automática.',
  PAYVAL_AUTO_REQUIRES_AI:
    'La validación automática requiere IA. Para apagar la IA, vuelve primero a «Solo indicador».',
  PAYVAL_DISCLAIMER_REQUIRED:
    'Lee y acepta el aviso de responsabilidad para usar la validación automática. Si no lo ves, recarga la página.',
  PAYVAL_SOURCE_NOT_FOUND:
    'Ese correo ya no está en tu lista.',
  PAYVAL_SOURCE_EMAIL_TAKEN:
    'Ese correo ya está en tu lista. Agrega sus cuentas ahí.',
  PAYVAL_SOURCE_STORES_FORBIDDEN:
    'Solo el dueño o un administrador de esas tiendas puede cambiar un correo que sirve a varias.',
  PAYVAL_SOURCE_STORES_INVALID:
    'Elige al menos una tienda activa de tu organización.',
  PAYVAL_SOURCE_STORE_CURRENT:
    'Para que este correo deje de atender la tienda en la que estás, cámbialo desde otra de sus tiendas.',
  PAYVAL_SOURCE_NAME_REQUIRED:
    'Escribe un nombre fácil para el correo.',
  PAYVAL_HOLD_NOT_FOUND:
    'Ese aviso ya no está pendiente de ubicar.',
  PAYVAL_HOLD_ASSISTANT_OFF:
    'Enciende el asistente y el correo de avisos en esa tienda antes de enviarle el aviso.',
  PAYVAL_INSIGHTS_STORE_DENIED: 'No tienes permiso para ver los pagos de esa sede.',
  REPORTED_PAYMENT_FORBIDDEN_001:
    'Tu rol no puede avisar pagos en esta tienda. Pídele a caja que lo registre.',
  REPORTED_PAYMENT_NOT_ALLOWED_001:
    'Esta cuenta no recibe avisos de pago.',
  REPORTED_PAYMENT_CLOSED_001:
    'Caja ya registró o retiró este aviso. Actualiza la cuenta.',
  REPORTED_PAYMENT_LIMIT_001:
    'Esta cuenta ya tiene 5 avisos de pago por registrar. Espera a que caja registre uno.',
  REPORTED_PAYMENT_RECEIPT_REQUIRED_001:
    'Sube el comprobante para avisar el pago.',
  PAYVAL_RECEIPT_DINER_TOO_LARGE:
    'El comprobante supera los 5 MB. Toma otra foto o elige un archivo más liviano.',
  PAYVAL_RECEIPT_DINER_NOT_PENDING:
    'Este pago ya no está pendiente: no necesitas subir el comprobante.',
  PAYVAL_RECEIPT_DINER_LIMIT:
    'Llegaste al máximo de intentos para subir el comprobante. Muéstraselo al personal o intenta más tarde.',
  PAYVOICE_EVENT_NOT_FOUND: 'Ese anuncio de pago ya no está disponible.',
  POS_TABLE_SESSION_PROJECTION_FAILED_001:
    'El cobro quedó registrado; refresca la mesa.',
  TABLE_SESSION_CUSTOMER_REQUIRED:
    'Necesitamos tus datos para abrir la cuenta de la mesa.',
  TABLE_INVALID_STATUS:
    'La mesa no está en un estado válido para esta acción.',
  TABLE_SESSION_ADD_ITEMS_INVALID:
    'No se pudieron agregar los productos a la cuenta de la mesa. Verifica que estén disponibles e intenta de nuevo.',
  // D.4 / ERR-15 — post-cobro: el plato ya pagado no se cancela, se reembolsa.
  TABLE_SESSION_ITEM_NOT_REMOVABLE:
    'La orden ya fue cobrada. Usa Reembolso para devolver el plato; la cancelación no devuelve el dinero.',
  MENU_ITEM_NOT_AVAILABLE_NOW:
    'Este producto no está disponible en este momento (fuera del horario del menú).',
  TABLE_GUEST_COUNT_EXCEEDS_CAPACITY:
    'El número de comensales supera la capacidad de la mesa.',

  // Caja registradora — transiciones de configuración (QUI-560)
  CASH_REGISTER_DISABLE_001:
    'No se puede deshabilitar la caja registradora: hay sesiones de caja abiertas. Ciérralas en Finanzas › Cajas antes de continuar.',

  // Caja registradora — desactivar y volver a activar (QUI-1509)
  CASH_REGISTER_OPEN_SESSION_001:
    'La caja tiene un turno abierto. Ciérralo antes de desactivarla.',
  CASH_REGISTER_CODE_INACTIVE_001:
    'Ese código es de una caja desactivada. Actívala de nuevo o usa otro código.',

  // Caja registradora — cierre contra un esperado rancio (QUI-572)
  CASH_SESSION_EXPECTED_STALE_001:
    'El efectivo esperado cambió mientras contabas el arqueo. Revisa el resumen actualizado antes de cerrar la caja.',
  ORD_CASH_SESSION_ORDER_STALE_001:
    'La orden cambió mientras estaba abierta. Actualizamos sus datos; revísalos e inténtalo de nuevo.',

  // Escáner de facturas de compra (POP). Ninguno estaba mapeado: el modal
  // mostraba el devMessage crudo en inglés («AI OCR response parsed but is
  // missing required fields»), que no le dice al usuario qué hacer.
  INV_SCAN_NO_FILE: 'Selecciona la factura que quieres escanear.',
  INV_SCAN_INVALID_FILE:
    'Formato no soportado. Sube la factura como JPG, PNG, WebP o PDF.',
  INV_SCAN_AI_FAIL:
    'No pudimos leer la factura. Vuelve a intentarlo; si persiste, sube una foto más nítida o carga los productos manualmente.',
  INV_SCAN_PARSE_FAIL:
    'La lectura de la factura llegó dañada. Vuelve a intentarlo con una imagen más nítida.',
  INV_SCAN_INCOMPLETE:
    'No se pudieron leer los datos mínimos de la factura (proveedor y productos). Sube una imagen más nítida o la página donde aparece el detalle de los productos.',

  // POS — flujo de venta y edición de orden (QUI-audit-round-1)
  // El cajero o el sistema corrigen estos códigos sin reiniciar la pantalla.
  POS_CUSTOMER_REQUIRED_001:
    'Selecciona o crea un cliente antes de guardar la orden.',
  POS_DRAFT_REQUIRES_PAYMENT_001:
    'No puedes cobrar y guardar borrador al mismo tiempo. Guarda la orden primero y luego cobra.',
  POS_DRAFT_DUPLICATE_ORDER_001:
    'Esta orden ya tiene un cobro o no se puede volver a cobrar. Revisa su detalle antes de intentar otra venta.',
  POS_STOCK_INSUFFICIENT_001:
    'No hay stock suficiente para uno o más productos.',
  // Round 3 MAJOR #5 — added to keep the mobile POS payment modal and the
  // web fallback copy aligned with the backend codes the cashier is told
  // to expect (`POS_DIRECT_METHOD_MISSING_001`, `POS_CREDIT_METHOD_MISSING_001`).
  POS_DIRECT_METHOD_MISSING_001:
    'No hay métodos de pago configurados para cobro directo.',
  POS_CREDIT_METHOD_MISSING_001:
    'No hay métodos de pago configurados para venta a crédito.',
  // F-070 — el backend rechaza el cobro (`payments.service.ts`) cuando el
  // precio enviado difiere del catálogo y el producto tiene
  // `allow_pos_price_override = false`. Sin este copy el cajero veía el
  // mensaje genérico de SYS_VALIDATION_001, que no explica qué corregir.
  POS_PRICE_OVERRIDE_NOT_ALLOWED_001:
    'Este producto no permite editar su precio en el POS. Cóbralo al precio de catálogo o habilita el override de precio para este producto.',
  ORD_EDIT_STATE_CHANGED_001:
    'La orden cambió mientras se editaba. Actualiza la pantalla.',
  ORD_EDIT_NOT_ALLOWED_001: 'Esta orden ya no se puede editar.',
  ORD_EDIT_CUSTOMER_STORE_MISMATCH_001:
    'El cliente no pertenece a esta tienda.',
  // Release-853 regresión (paso 10 del plan de titular): la orden ya tiene
  // `sales_invoice` vigente y el titular es inmutable por trazabilidad
  // fiscal; la vía de corrección es anular o emitir nota crédito.
  ORD_TITULAR_INVOICED_001:
    'La orden ya tiene una factura emitida; anúlala o emite una nota crédito para cambiar el titular.',
  ORD_EDIT_INVALID_SHIPPING_001:
    'Revisa la dirección, el método y el costo de envío.',
  ORD_EDIT_INVALID_STATE_001:
    'No se pudo guardar la orden. Vuelve a cargarla.',
  ORD_EDIT_LINES_LOCKED_001:
    'Esta orden tiene productos ya enviados a cocina o con movimientos de inventario. Modifícalos desde el detalle de la orden (Modificar productos).',
  ORD_ITEM_CHANGES_INVALID_001:
    'Los cambios no son válidos. Revisa los productos e intenta de nuevo.',
  ORD_EDIT_PROMOTION_INVALID_001:
    'La promoción o cupón ya no está disponible.',
  // Promociones de la tienda. El backend suele enviar un mensaje más
  // específico (p. ej. los días en que aplica); estos son el respaldo.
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
  ORD_EDIT_COUPON_COMMIT_001:
    'No fue posible registrar el cupón. Revisa la orden.',
  ORD_ZERO_TOTAL_COUPON_EXHAUSTED_001:
    'El cupón de esta orden ya no tiene usos disponibles. Quítalo de la orden para poder finalizarla.',
  ORD_EDIT_RESPONSE_MISMATCH_001:
    'La orden se guardó pero no se pudo recargar. Actualiza el detalle.',
  ORD_FLOW_PAYMENT_FAILED_001:
    'No se pudo registrar el cobro. La orden sigue pendiente.',
  ORD_PAY_ALREADY_PAID_001:
    'Esta orden ya está pagada por completo. Actualiza el detalle antes de intentar otro cobro.',
  ORD_REVIEW_NOT_FOUND: 'No encontramos este pedido.',
  ORD_REVIEW_ALREADY_EXISTS: 'Ya calificaste esta compra. ¡Gracias!',
  ORD_REVIEW_ORDER_INVALID_STATE: 'Este pedido no se puede calificar.',
  ORD_REVIEW_PRODUCT_NOT_IN_ORDER: 'Este producto no hace parte del pedido.',
  ORD_REVIEW_PRODUCT_NOT_ALLOWED: 'Aún no puedes reseñar este producto.',

  // Coupons (QUI-783). El backend rechaza el cupón con estos códigos cuando
  // un cupón aplicado a una venta no puede ser validado server-side (antes
  // el catch silencioso descartaba el descuento y el cajero sólo veía
  // "monto recibido no puede ser menor al total de la orden"). El copy está
  // pensado para un cajero: dice qué pasó y qué hacer, sin jerga técnica.
  CPN_FIND_001:
    'Ese cupón no existe o ya no está activo. Verifica el código o elimina el cupón para continuar.',
  CPN_EXPIRED_001:
    'Este cupón ya no está vigente. Verifica las fechas o usa otro cupón.',
  CPN_LIMIT_001:
    'Este cupón ya alcanzó el número máximo de usos permitidos.',
  CPN_LIMIT_002:
    'Este cliente ya usó este cupón. No se puede volver a aplicar.',
  CPN_MIN_001:
    'El subtotal de la venta no alcanza el mínimo que exige este cupón. Agrega más productos o usa otro cupón.',
  CPN_APPLY_001:
    'Este cupón no aplica a los productos del carrito. Revisa las condiciones del cupón o quítalo.',
  CPN_VALIDATE_001:
    'No se pudo validar el cupón. Revisa los datos e inténtalo de nuevo.',

  // Impresión de formatos (F-154, plan CP-pos-exclusive-tax-double-charge,
  // QUI-832). `PRINT_TOKEN_SYNTAX_001` lo lanza
  // `print-template-compiler.service.ts:93-98` cuando una plantilla
  // personalizada tiene un token mal cerrado; el commit de formatos lo
  // asciende a primera pared del mostrador. Sin esta entrada el cajero veía
  // 'Ocurrio un error. Intente de nuevo.' y reintentaba indefinidamente
  // sobre un fallo 100 % determinista. El copy dice las tres cosas que él
  // necesita: la venta YA quedó cobrada, el papel no va a salir por más que
  // reintente, y a quién avisar.
  PRINT_TOKEN_SYNTAX_001:
    'La venta quedó registrada, pero el formato de impresión tiene un error en su plantilla y el documento no se puede generar. Reintentar no lo resuelve: avisa al administrador para que corrija la plantilla.',

  // QUI-1199 · Catálogo único de variables: el backend devuelve la lista
  // exacta en `details.issues` y el editor la marca en el texto.
  TEMPLATE_VARIABLE_INVALID_001:
    'La plantilla usa variables que no existen. Corrige las variables marcadas y vuelve a guardar.',
  // QUI-1199 (D48) · Configuración → Plantillas.
  TEMPLATE_NOT_FOUND_001: 'No encontramos esa plantilla. Puede que se haya eliminado.',
  TEMPLATE_IN_USE_001:
    'La plantilla está en uso y no se puede eliminar. Cambia o apaga sus usos, o desactívala.',
  TEMPLATE_VERSION_NOT_FOUND_001: 'No encontramos esa versión de la plantilla.',
  TEMPLATE_FACTORY_UNAVAILABLE_001:
    'Esta plantilla todavía no se ha editado: lo que ves ya es su versión original.',
  TEMPLATE_VERSION_CAPTURE_001:
    'No pudimos guardar el historial, así que no se aplicó el cambio. Intenta de nuevo.',
  TEMPLATE_ACTION_UNSUPPORTED_001: 'Esta acción no aplica a este tipo de plantilla.',
  TEMPLATE_DESIGN_INVALID_001: 'No se pudo abrir «Diseñar con Vex» para esta plantilla.',
  PRINT_TEMPLATE_NOT_EDITABLE_001:
    'Esta plantilla es de la organización. Duplícala para editarla en tu tienda.',
  // QUI-1200 (S4) · Galería de imágenes de impresión.
  PRINT_IMAGE_NOT_FOUND_001: 'No encontramos esa imagen en la galería de la tienda.',
  PRINT_IMAGE_INVALID_001: 'Solo PNG, JPG o WebP de hasta 5 MB.',
  PRINT_IMAGE_TOO_LARGE_001: 'La imagen supera los 5 MB. Solo PNG, JPG o WebP de hasta 5 MB.',
  PRINT_IMAGE_IN_USE_001:
    'La imagen está en uso en tus formatos de impresión. Quítala de ellos antes de eliminarla.',

  // Vendix Platform · enlace CRM ↔ organización cliente (solo tienda plataforma).
  PLATFORM_CRM_001: 'Este cliente ya no está en el CRM de Vendix Platform.',
  PLATFORM_CRM_002: 'La organización no existe o no se puede enlazar.',
  PLATFORM_CRM_003: 'Este cliente ya tiene una cuenta Vendix enlazada. Recarga la ficha.',
  PLATFORM_CRM_004: 'Esa organización ya está enlazada a otro cliente del CRM.',
  PLATFORM_CRM_005: 'Este cliente ya no tiene una cuenta Vendix enlazada. Recarga la ficha.',
  PLATFORM_CRM_006: 'La tienda no existe o no se puede enlazar.',
  PLATFORM_CRM_007: 'Esa tienda ya está enlazada a otro cliente del CRM.',
  PLATFORM_CRM_008: 'Una tienda de esa organización ya está enlazada a otro cliente del CRM.',

  // QUI-1254 · Nota del perfil escrita en la Bandeja: el chat es su registro.
  CRM_NOTE_002:
    'Esta nota se escribió en la Bandeja y su texto no se edita desde el perfil. Puedes fijarla o desfijarla.',

  // FQ2 (RQ2.4) · Códigos financieros (facturación, DIAN, impuestos,
  // contabilidad, documento soporte, asistente fiscal). Cada texto dice qué
  // pasó y qué hacer, sin identificadores internos (R4).
  SYS_DUPLICATE_001:
    'Ya existe un registro con ese valor. Cambia el dato repetido e inténtalo de nuevo.',
  SYS_RECORD_MISSING_001:
    'No encontramos el registro que buscas. Puede que se haya eliminado. Recarga la pantalla.',
  SYS_IN_USE_001:
    'No se puede completar porque otro registro lo está usando. Quita ese uso e inténtalo de nuevo.',
  FISCAL_PROCESS_NOT_READY:
    'Falta completar la configuración fiscal para continuar. Revisa la lista de pendientes y complétalos.',
  FISCAL_SEND_IN_PROGRESS:
    'Esta factura ya se está enviando a la DIAN. Espera unos segundos y revisa su estado antes de reintentar.',
  FISCAL_INC_NOT_RESPONSIBLE_001:
    'Tu negocio no es responsable del impuesto al consumo (INC), por eso no se puede asignar ni cobrar. Revisa las responsabilidades fiscales en la configuración fiscal.',
  EMAIL_RECEPTION_FISCAL_GATE:
    'Completa la configuración fiscal de tu negocio para recibir facturas.',
  PLATFORM_FISCAL_SCOPE_MISSING:
    'Falta definir la organización de la plataforma para facturar. Avisa al administrador de la plataforma.',
  PRINT_FISCAL_STRUCTURE_VIOLATION_001:
    'La plantilla de factura electrónica no cumple la representación gráfica que exige la DIAN. Restaura la plantilla predeterminada o corrige los campos obligatorios.',

  // Impuestos
  TAX_CATEGORY_IN_USE_001:
    'Este impuesto está en uso por productos. Quítalo de esos productos o desactívalo en lugar de eliminarlo.',
  TAX_MANAGED_BY_ORGANIZATION_001:
    'Los impuestos de esta organización se administran a nivel de la organización. Haz el cambio desde el panel de la organización.',
  TAX_STORE_NOT_IN_ORGANIZATION_001:
    'La tienda elegida no pertenece a esta organización. Elige una de tus tiendas.',
  TAX_STORE_REQUIRED_001:
    'Elige la tienda a la que pertenece el impuesto e inténtalo de nuevo.',
  ORD_EDIT_TAX_BREAKDOWN_LOCKED_001:
    'Esta orden ya tiene sus impuestos calculados y no se pueden reemplazar sus productos. Cancela la orden y créala de nuevo si necesitas cambiarlos.',
  ORD_ITEM_TAX_CATEGORY_UNRESOLVABLE_001:
    'Un producto de la orden tiene una categoría de impuesto que ya no existe. Asígnale un impuesto vigente al producto e inténtalo de nuevo.',
  ORD_SHIPPING_TAX_REPAIR_BLOCKED_001:
    'El impuesto del envío no se puede corregir en el estado actual de la orden.',
  POS_CUSTOM_ITEM_TAX_CATEGORY_UNRESOLVABLE_001:
    'El producto personalizado tiene una categoría de impuesto que no existe en esta tienda. Elige un impuesto vigente.',
  POS_TABLE_LINE_TAX_UNRESOLVABLE_001:
    'Un producto de la cuenta perdió su impuesto asignado. Vuelve a asignarle un impuesto en el catálogo antes de continuar.',
  NOTE_TAX_TYPE_UNRESOLVABLE_001:
    'No se pudo determinar de qué tipo es uno de los impuestos de la nota. Revisa los impuestos de la factura original.',
  REF_TAX_BREAKDOWN_MISSING_001:
    'No se pueden reconstruir con seguridad los impuestos de esta devolución. Revisa la factura original antes de continuar.',
  VENDOR_SUPPORT_DOCUMENT_TAX_UNCLASSIFIABLE_001:
    'El impuesto del documento soporte no coincide con ninguna tarifa de IVA vigente para el valor capturado. Revisa el impuesto de cada línea.',
  CUSTOMER_INVALID_FISCAL_RESPONSIBILITY:
    'Las responsabilidades fiscales del cliente incluyen códigos que no existen en el RUT. Elígelas de la lista.',
  CUSTOMER_NIT_DV_MISMATCH:
    'El dígito de verificación no corresponde al NIT digitado. Revísalo e inténtalo de nuevo.',
  ORG_TAX_ID_CONFLICT_001:
    'Otra organización ya está registrada con este NIT. Revisa el número o contacta a soporte.',
  API_PARTNER_FISCAL_SCOPE_STORE_REQUIRED:
    'Tu organización factura con un NIT único: la configuración DIAN por comercio solo aplica a la operación fiscal por tienda.',
  API_PARTNER_ONBOARDING_INVALID_TAX_ID:
    'El NIT no es válido. Escríbelo solo con números (por ejemplo 900123456 o 900123456-8).',

  // Facturación electrónica
  INVOICING_ACQUIRER_DOCUMENT_TYPE_REQUIRED:
    'El cliente tiene número de documento y nombre, pero falta el tipo de documento. Indícalo para emitir la factura.',
  INVOICING_AIU_007:
    'El documento mezcla dos formas de declarar el AIU: una línea de contrato completa y líneas de administración, imprevistos y utilidad. Usa solo una de las dos.',
  INVOICING_BULK_EMISSION_FAILED_001:
    'La emisión de la factura no se completó. Revisa el detalle de la orden e inténtalo de nuevo.',
  INVOICING_BULK_HOLDER_INCOMPLETE_001:
    'El cliente de la orden no tiene datos suficientes para una factura a su nombre. Completa sus datos e inténtalo de nuevo.',
  INVOICING_CREDIT_CUSTOMER_REQUIRED_001:
    'Asigna un cliente identificado para facturar a crédito.',
  INVOICING_CREDIT_DUE_DATE_001:
    'La fecha de vencimiento no puede ser anterior a hoy.',
  INVOICING_CREDIT_NOTE_001:
    'La nota crédito supera el saldo que aún se puede acreditar de la factura original.',
  INVOICING_CREDIT_ORDER_STATE_001:
    'La orden está cancelada o reembolsada y no se puede facturar a crédito.',
  INVOICING_CREDIT_PARTIAL_PAYMENT_001:
    'La orden tiene abonos; registra el saldo o anula los abonos para facturar a crédito.',
  INVOICING_DATA_REQUEST_005:
    'Este cliente ya tiene registrado un tipo de documento distinto al que enviaste en el formulario. Corrígelo o actualiza el cliente.',
  INVOICING_DELIVERY_001:
    'Falta el correo de destino o no tiene un formato válido. Corrígelo e inténtalo de nuevo.',
  INVOICING_DELIVERY_002:
    'No se puede enviar una factura en borrador; primero debe emitirse.',
  INVOICING_DELIVERY_003:
    'El proveedor de correo no pudo enviar la factura. Inténtalo de nuevo en unos minutos.',
  INVOICING_DOCUMENT_TYPE_UNSUPPORTED_V1:
    'Este tipo de documento todavía no está disponible en la facturación de la plataforma.',
  INVOICING_FISCAL_COVERAGE_001:
    'Esta venta se cobró sin un documento fiscal emitido. Emite la factura o el documento equivalente.',
  INVOICING_NOTE_REFUND_001:
    'Los reembolsos de esta venta cambiaron. Vuelve a elegir cuáles incluye la nota.',
  INVOICING_NOTE_REFUND_002:
    'Esas unidades ya se devolvieron en un reembolso. Marca que la nota lo incluye o corrige las cantidades.',
  INVOICING_NOTE_REFUND_003:
    'Otra nota crédito ya incluye este reembolso. Si falta una parte, crea la nota desde la factura.',
  INVOICING_NOTE_REFUND_004:
    'La nota no tiene ningún producto de ese reembolso. Desmárcalo o agrega esos productos a la nota.',
  INVOICING_RETURN_NOTE_001:
    'Esta devolución ya se resolvió. Actualiza la pantalla para ver cómo quedó.',
  INVOICING_RETURN_NOTE_002:
    'Estos productos ya se están reponiendo al cliente. Anula primero la reposición para hacer la nota crédito.',
  INVOICING_RETURN_NOTE_003:
    'La nota crédito de la entrega parcial ya incluye productos de este reembolso. No necesita otra nota.',
  INVOICING_RETURN_NOTE_004:
    'La nota crédito de la entrega parcial ya incluye una parte de este reembolso. Para lo que falta, crea la nota desde la factura con esas unidades.',
  INVOICING_RETURN_NOTE_005:
    'Ya hay una nota crédito sin aceptar por estas unidades de una entrega parcial.',
  INVOICING_REFUND_UNCONFIRMED_001:
    'La pasarela todavía no confirma este reembolso, así que aún no se puede crear su nota crédito. Cuando lo confirme, o lo resuelvas en la orden, vuelve a intentarlo.',
  INVOICING_NOTE_LIMIT_001:
    'La nota crédito supera lo que aún se puede acreditar de la línea o de la factura original.',
  INVOICING_NOTE_SOURCE_001:
    'No se encontró, o es ambigua, la línea de la factura que corrige esta nota. Elige la línea correcta de la factura original.',
  INVOICING_PLATFORM_READINESS_001:
    'La factura de la plataforma todavía no tiene número fiscal asignado, por eso no se puede transmitir.',
  INVOICING_PLATFORM_READINESS_002:
    'La factura de la plataforma aún no se ha emitido a la DIAN, por eso no tiene CUFE.',
  INVOICING_PROFILE_006:
    'El perfil de facturación está inactivo y no se puede usar para emitir una factura nueva. Actívalo o elige otro perfil.',
  INVOICING_PROFILE_008:
    'El tipo de operación de la factura no coincide con el del perfil de facturación elegido. Elige un perfil del mismo tipo.',
  INVOICING_PROFILE_009:
    'El perfil de facturación aún no tiene una versión guardada, por eso no se puede emitir con él. Guárdalo e inténtalo de nuevo.',
  INVOICING_PROFILE_010:
    'Una cuenta del perfil de facturación no existe en el plan de cuentas vigente o es una cuenta de agrupación que no recibe movimientos. Corrige la cuenta en el perfil.',
  INVOICING_RESOLUTION_017:
    'El rango de numeración se cruza con otra resolución del mismo emisor, prefijo y tipo de documento. Ajusta el rango.',
  INVOICING_RESOLUTION_018:
    'El rango de este prefijo se cruza con el de otra tienda que factura con el mismo NIT; ajusta el rango o el prefijo.',
  INVOICING_SUPPORT_PO_001:
    'La orden de compra no tiene todos los datos obligatorios para el documento soporte. Completa los datos del proveedor y de las líneas.',
  INVOICING_SUPPORT_PO_002:
    'La orden de compra ya tiene un documento soporte vigente.',
  INVOICING_TENANT_FISCAL_DATA_INCOMPLETE:
    'Faltan datos fiscales del emisor: razón social, NIT, dígito de verificación, dirección, régimen o responsabilidades. Complétalos en la configuración fiscal.',
  INVOICING_TENANT_NOT_FOUND:
    'La tienda u organización de la factura no existe o no pertenece a la plataforma.',
  INVOICING_TRANSITION_001:
    'La transmisión no se puede cancelar en el estado en que está.',
  PO_TAX_UNCONFIRMED_001:
    'Falta decir si esta compra lleva IVA. Confírmalo en Compras para aprobarla.',
  PO_DELETE_SUPPORT_DOCUMENT_001:
    'La orden de compra tiene un documento soporte asociado y no se puede eliminar; cancélala si ya no la necesitas.',
  API_V1_XML_NOT_AVAILABLE:
    'Este documento todavía no tiene XML: aún no se ha enviado a la DIAN.',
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
  DISPATCH_NOTE_VOID_RETURN_CREDITED:
    'Estos productos están en una nota crédito. Anula primero la nota para anular la devolución.',
  DISPATCH_NOTE_VOID_INVOICED_REQUIRES_CREDIT_NOTE:
    'La remisión ya está facturada y no se puede anular directamente. Emite una nota crédito o haz la devolución desde el detalle de la orden.',

  // Contabilidad
  ACC_CONFLICT_001:
    'Esta operación contable entra en conflicto con el estado actual de los datos. Recarga la pantalla e inténtalo de nuevo.',
  ACC_FIND_001: 'No encontramos la cuenta contable. Puede que se haya eliminado.',
  ACC_FIND_002: 'No encontramos el asiento contable. Puede que se haya eliminado.',
  ACC_FIND_003: 'No encontramos el periodo fiscal. Puede que se haya eliminado.',
  ACC_PERM_001: 'No tienes permiso para ver o modificar este dato contable.',
  ACC_VALIDATE_001:
    'Los datos contables no son válidos. Revisa los campos marcados e inténtalo de nuevo.',
  ACC_VALIDATE_002:
    'El rango de fechas no es válido. La fecha inicial debe ser anterior a la final.',
  CONSOLIDATION_ADJUSTMENTS_NOT_BALANCED:
    'Los ajustes de consolidación no cuadran: el débito debe ser igual al crédito.',
  CONSOLIDATION_NOT_MULTI_STORE:
    'La consolidación solo está disponible para organizaciones con más de una tienda.',
  CONSOLIDATION_ORG_ONLY:
    'La consolidación se ve desde el panel de la organización.',
  CONSOLIDATION_SESSION_ALREADY_COMPLETED:
    'Esta consolidación ya se completó y no se puede modificar.',
  CONSOLIDATION_SESSION_NOT_DRAFT:
    'Solo se puede iniciar una consolidación que esté en borrador.',
  CONSOLIDATION_SESSION_NOT_FOUND:
    'No encontramos la consolidación. Puede que se haya eliminado.',
  BANK_RECONCILIATION_NOT_FOUND:
    'No encontramos la conciliación bancaria. Puede que se haya eliminado.',
  BANK_RECONCILIATION_ALREADY_COMPLETED:
    'Esta conciliación bancaria ya se completó y no se puede modificar.',
  BANK_RECONCILIATION_DIFFERENCE_NOT_ZERO:
    'No se puede completar la conciliación: todavía hay una diferencia. Concilia los movimientos pendientes hasta que la diferencia sea cero.',
  BANK_RECONCILIATION_CASH_METHOD_REJECTED:
    'Este medio de pago no se liquida por una cuenta bancaria (por ejemplo, efectivo), por eso no se le puede asignar una.',
  BANK_RECONCILIATION_INVALID_PERIOD:
    'La fecha final debe ser igual o posterior a la inicial.',
  BANK_RECONCILIATION_PERIOD_OPEN:
    'Ya hay una conciliación abierta de esta cuenta en esas fechas. Continúa esa o elimínala.',
  BANK_RECONCILIATION_PERIOD_CLOSED:
    'Esas fechas ya están conciliadas en esta cuenta. Elige otras.',
  BANK_RECONCILIATION_SETTINGS_UNREADABLE:
    'No pudimos leer la configuración de la conciliación bancaria. Intenta de nuevo en un momento.',
  BANK_STATEMENT_PASSWORD_REQUIRED:
    'El PDF tiene clave. Escríbela para leerlo; no la guardamos.',
  BANK_STATEMENT_PASSWORD_INCORRECT:
    'La clave no abre este PDF. Revísala e inténtalo otra vez.',
  BANK_STATEMENT_NOT_RECOGNIZED:
    'No reconocimos los movimientos de este extracto.',
  BANK_STATEMENT_NOT_CONFIRMED:
    'El extracto no se puede cargar todavía. Revisa la cuenta, las fechas y los saldos.',
  BANK_STATEMENT_NOT_FOUND: 'No encontramos ese extracto.',
  BANK_STATEMENT_AI_UNAVAILABLE:
    'La lectura con IA no está disponible para este archivo.',
  BANK_RECONCILIATION_LEDGER_ACCOUNT_REQUIRED:
    'Esta cuenta bancaria no tiene cuenta contable. Asígnala en Contabilidad → Bancos para poder conciliar.',
  BANK_RECONCILIATION_LEDGER_ACCOUNT_SHARED:
    'Otra cuenta bancaria usa la misma cuenta contable. Asigna una distinta a cada banco para poder comparar los saldos.',
  BANK_RECONCILIATION_SUPPORT_REQUIRED:
    'Elige con qué registro de Vendix se cruza este movimiento.',
  BANK_RECONCILIATION_SUPPORT_NOT_AVAILABLE:
    'Ese registro no se puede cruzar: ya se usó, se anuló o no es de esta cuenta y periodo.',
  BANK_RECONCILIATION_AMOUNT_MISMATCH:
    'El valor del banco y el de Vendix no coinciden.',
  BANK_RECONCILIATION_GROUP_INVALID:
    'Cruza un movimiento con uno o varios registros, o varios movimientos con un solo registro.',
  BANK_RECONCILIATION_BALANCE_MISMATCH:
    'Todo está cruzado, pero los saldos no coinciden. Revisa los saldos del extracto.',
  BANK_RECONCILIATION_PENDING_ITEMS: 'Todavía hay movimientos sin cruzar.',
  BANK_RECONCILIATION_INVALID_MATCHES:
    'Hay cruces que ya no sirven porque el registro cambió. Deshazlos y vuelve a intentar.',
  BANK_RECONCILIATION_REOPEN_NOT_ALLOWED:
    'Esta conciliación no se puede reabrir: hay un periodo posterior cerrado o la tienda no lo permite.',
  BANK_RECONCILIATION_HAS_HISTORY:
    'No se puede eliminar: ya se cerró alguna vez o tiene un ajuste sin anular.',
  BANK_RECONCILIATION_REPORT_NOT_FOUND:
    'Esta conciliación no tiene informe de cierre.',
  BANK_RECONCILIATION_ADJUSTMENT_CHANGED:
    'Este ajuste cambió o ya se aprobó. Revisa la lista antes de continuar.',
  BANK_RECONCILIATION_ADJUSTMENT_ACCOUNT:
    'Elige una cuenta contable activa que acepte movimientos y que no sea la del banco.',
  BANK_RECONCILIATION_ADJUSTMENT_PARTS:
    'Reparte el descuento en comisión, IVA y retenciones según el soporte. La suma debe ser exacta.',
  BANK_RECONCILIATION_ADJUSTMENT_POSTED:
    'Este movimiento tiene un ajuste contabilizado. Anula primero el asiento en Contabilidad → Asientos.',
  BANK_RECONCILIATION_ADJUSTMENT_NOT_ALLOWED:
    'Los ajustes solo se registran en tiendas con contabilidad activa.',
  BANK_RECONCILIATION_AI_UNAVAILABLE: 'La ayuda con IA no está disponible.',
  ACC_ENTRY_RECONCILED:
    'Este asiento hace parte de una conciliación bancaria completada y no se puede anular.',
  BANK_TRANSACTION_NOT_FOUND:
    'No encontramos el movimiento bancario. Puede que se haya eliminado.',
  BANK_TRANSACTION_ALREADY_RECONCILED:
    'Este movimiento bancario ya está conciliado.',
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
  BUDGET_NOT_FOUND: 'No encontramos el presupuesto. Puede que se haya eliminado.',
  BUDGET_ALREADY_ACTIVE:
    'Ya hay un presupuesto activo para este periodo y esta tienda. Ciérralo antes de activar otro.',
  BUDGET_NOT_DRAFT: 'Solo se pueden modificar presupuestos en borrador.',
  BUDGET_CANNOT_APPROVE: 'Solo se pueden aprobar presupuestos en borrador.',
  BUDGET_CANNOT_ACTIVATE: 'Solo se pueden activar presupuestos aprobados.',
  BUDGET_CANNOT_CLOSE: 'Solo se pueden cerrar presupuestos activos.',
  INTERCOMPANY_TRANSACTION_NOT_FOUND:
    'No encontramos la transacción entre empresas. Puede que se haya eliminado.',

  // Papelera de reciclaje (QUI-1530)
  TRASH_ITEM_NOT_FOUND: 'Ese elemento ya no está en la papelera.',
  TRASH_ITEM_IN_USE:
    'No se puede eliminar porque otros registros lo están usando.',
};

export const EMPTY_CART_MESSAGE = 'El carrito está vacío.';
export const EMPTY_CART_INLINE_TITLE = 'Tu carrito está vacío';
export const EMPTY_CART_INLINE_HINT =
  'Selecciona productos en el panel izquierdo';

export const DEFAULT_ERROR_MESSAGE = 'Ocurrió un error. Intente de nuevo.';
