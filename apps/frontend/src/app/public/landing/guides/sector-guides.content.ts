export interface SectorGuide {
  readonly title: string;
  readonly description: string;
  readonly category: string;
  readonly intro: string;
  readonly sections: ReadonlyArray<{
    heading: string;
    paragraphs: readonly string[];
  }>;
  readonly checklist: readonly string[];
  /** Video corto del canal de Vendix que muestra el flujo (id de YouTube). */
  readonly video?: {
    readonly youtubeId: string;
    readonly title: string;
    readonly caption: string;
    /** Fecha de publicación en YouTube (ISO 8601). La pide el VideoObject del JSON-LD. */
    readonly uploadDate: string;
    /** Duración en segundos, tal como la reporta YouTube. */
    readonly durationSeconds: number;
  };
}

export const SECTOR_GUIDES: Readonly<Record<string, SectorGuide>> = {
  'comandas-restaurantes': {
    title: 'Cómo organizar las comandas entre mesa, cocina y caja',
    description:
      'Coordina mesa, pedido, cocina y caja: define cómo comunicar cambios y prepara una demostración con el flujo de tu restaurante.',
    category: 'Restaurantes y sushi',
    intro:
      'Un pedido pasa por varias manos: quien atiende la mesa, quien prepara y quien cobra. Define qué información necesita cada equipo y cómo se comunican los cambios antes de configurar una herramienta.',
    sections: [
      {
        heading: 'Empieza por la mesa y el pedido',
        paragraphs: [
          'Identifica la mesa o modalidad de atención. Registra productos, cantidades y observaciones. Si alguien agrega otro plato, deja claro a qué pedido pertenece. Para una carta de sushi, utiliza tus platos y opciones reales en la demostración.',
        ],
      },
      {
        heading: 'Separa tomar el pedido de enviarlo a cocina',
        paragraphs: [
          'Define quién revisa y confirma la comanda. Las observaciones deben llegar a quien prepara, y los cambios posteriores necesitan un procedimiento acordado.',
          'Un campo de notas no reemplaza el protocolo del restaurante para alergias o restricciones alimentarias.',
        ],
      },
      {
        heading: 'Acuerda cómo consultar el avance',
        paragraphs: [
          'Salón y cocina deben reconocer qué está pendiente, qué se prepara y qué puede entregarse. Revisa los nombres de los estados y quién puede cambiarlos. Pide comprobar ese recorrido, no solo ver una lista de funciones.',
        ],
      },
      {
        heading: 'Define cómo corregir o cancelar',
        paragraphs: [
          'Identifica el producto y comprueba si comenzó su preparación. Registra el motivo cuando el sistema lo solicita y comunica el cambio a cocina. Revisa cómo queda la cuenta y qué ocurre con los insumos.',
        ],
      },
      {
        heading: 'Revisa la cuenta antes de cobrar',
        paragraphs: [
          'Contrasta cantidades, productos cancelados y total. Si necesitas dividir cuentas o aceptar varios pagos, incluye esos casos en la demostración. Comprueba también quién confirma que la mesa puede recibir nuevos clientes.',
        ],
      },
      {
        heading: 'Así lo probamos en Vendix',
        paragraphs: [
          'El 18 de noviembre de 2026, en la tienda de demostración de Vendix y con datos de prueba, cada rol entró con su propio usuario. El mesero abrió una mesa para dos personas, pidió un plato y una bebida, envió solo el plato a cocina y marcó la bebida como entregada.',
          'En la pantalla de cocina, en la estación de parrilla, el cocinero inició el ticket, revisó los ingredientes y lo marcó listo. El mesero entregó el plato y cerró la mesa con la cuenta pendiente de pago. Al enviar el plato a cocina se descontaron los insumos de su receta.',
          'En esa prueba la cuenta de la mesa la cobró el administrador. En tu demostración, define y comprueba qué rol cobrará las mesas.',
        ],
      },
      {
        heading: 'Prepara una demostración de tu operación',
        paragraphs: [
          'Elige una mesa de prueba, dos productos y una observación. Define los roles de salón, cocina y caja e incluye un cambio o cancelación. Para preparación, inventario y pago, utiliza un entorno de prueba acordado; no ensayes con cuentas de clientes.',
        ],
      },
    ],
    checklist: [
      'Mesa y modalidad de atención de prueba.',
      'Dos productos, cantidades y precios esperados.',
      'Una observación ficticia de preparación.',
      'Roles de salón, cocina y caja con permisos confirmados.',
      'Cambio o cancelación con su motivo y resultado esperado.',
      'Entorno autorizado y procedimiento de limpieza.',
    ],
    video: {
      youtubeId: 'Lf6BYGBBdEY',
      title: 'Sistema POS para restaurante: mesa, cocina y cierre en 1 minuto',
      caption:
        'Grabado en la tienda de demostración de Vendix con datos de prueba: abrir la mesa, enviar el pedido a cocina, marcarlo listo y cerrar la mesa.',
      uploadDate: '2026-12-11T08:05:42-08:00',
      durationSeconds: 47,
    },
  },
  'ventas-mayoristas-al-detal': {
    title:
      'Cómo organizar las ventas al por mayor y al detal en una misma bodega',
    description:
      'Organiza precios mayoristas y al detal, distingue tarifas y promociones y prepara una demostración con tus productos y condiciones.',
    category: 'Mayoristas y comercio',
    intro:
      'Una bodega puede vender una unidad a un comprador y varias referencias a quien surte su negocio. Define qué precio corresponde, quién puede aplicarlo y cómo se revisa el total.',
    sections: [
      {
        heading: 'Define cuándo aplica cada precio',
        paragraphs: [
          'Escribe las condiciones del precio habitual y del acuerdo mayorista: productos, presentaciones, comprador o cantidad. Son reglas de tu negocio; no implican que una herramienta las aplique automáticamente. Comprueba cómo se configura y selecciona el mecanismo que necesitas.',
        ],
      },
      {
        heading: 'Distingue tarifa, cupón y promoción',
        paragraphs: [
          'Una tarifa organiza un precio comercial distinto. Un cupón aplica un beneficio mediante un código. Una promoción puede limitarse a ciertos productos y condiciones. Acuerda qué debe ocurrir cuando coinciden.',
          'En pruebas en la tienda de demostración de Vendix, el 13 y el 14 de octubre de 2026 y con datos de prueba, se seleccionó manualmente una tarifa (de $10.000 a $9.000 COP), se aplicó y retiró un cupón válido y se comprobó una promoción limitada a un producto ($17.500 COP menos $1.000 COP). Un cupón vencido y uno inexistente fueron rechazados sin cambiar el total; el rechazo del cupón vencido se volvió a comprobar el 18 de noviembre de 2026. No se verificó acumulación ni selección automática por comprador o cantidad.',
        ],
      },
      {
        heading: 'Calcula el resultado antes de demostrarlo',
        paragraphs: [
          'Ejemplo ilustrativo: precio habitual de $10.000 COP y precio comercial acordado de $9.000 COP. Cinco unidades bajo ese acuerdo suman $45.000 COP antes de otros conceptos que correspondan. No establece impuestos, transporte ni precios de suscripción.',
          'Comprueba cantidad, precio y descuento. Si retiras un beneficio, revisa el nuevo total. Un código rechazado no debe producir descuentos ni cambiar el valor de la compra.',
        ],
      },
      {
        heading: 'Mantén claras las presentaciones',
        paragraphs: [
          'Si compras por cajas y vendes por unidades, documenta cuántas unidades contiene cada presentación. Pide una prueba específica de esa conversión antes de depender de ella. Un precio mayorista no demuestra por sí solo manejo de empaques o inventario.',
        ],
      },
      {
        heading: 'Comprueba la operación completa',
        paragraphs: [
          'Prepara una existencia inicial conocida, una cantidad de venta y el resultado esperado. Revisa precios, cobro, movimiento y reversión en un entorno de prueba acordado. Las pruebas de descuentos en carrito no sustituyen ese recorrido.',
        ],
      },
    ],
    checklist: [
      'Producto, SKU, presentación y precio habitual.',
      'Condición que diferencia mayorista y al detal.',
      'Tarifa o beneficio temporal y sus restricciones.',
      'Política esperada cuando coinciden descuentos.',
      'Total y movimiento de inventario esperados.',
      'Plan, permisos, entorno autorizado y reversión.',
    ],
  },
  'preparar-demostracion': {
    title: 'Prepara una demostración con un caso de tu negocio',
    description:
      'Define productos, roles y resultados esperados para evaluar el flujo de tu operación con el equipo.',
    category: 'Preparación',
    intro:
      'Una demostración resulta más útil cuando tiene datos y expectativas claras. Esta lista te ayuda a prepararlos; no envía una solicitud ni crea una cuenta.',
    sections: [
      {
        heading: 'Elige una operación concreta',
        paragraphs: [
          'Para un restaurante, recorre una mesa y sus pedidos. Para una bodega, compara una venta habitual y una condición mayorista. Empieza por un caso que tu equipo use realmente.',
        ],
      },
      {
        heading: 'Define qué debe ocurrir',
        paragraphs: [
          'Anota los productos, cantidades, precios y observaciones. Calcula el resultado esperado y acuerda quién hace cada paso. Confirma las funciones disponibles, el plan y la configuración aplicables.',
        ],
      },
      {
        heading: 'Prueba sin afectar clientes',
        paragraphs: [
          'Usa datos ficticios y un entorno autorizado. Antes de preparar, descontar inventario o simular un pago, acuerda los efectos y la reversión. No uses pedidos de clientes ni cobros reales para ensayar.',
        ],
      },
      {
        heading: 'Revisa resultados y pendientes',
        paragraphs: [
          'Distingue lo demostrado de lo que falta. Que un descuento aparezca en el carrito no prueba un cobro final; que una comanda llegue a cocina no prueba preparación, entrega y cierre completos. Conserva evidencia sin datos personales.',
        ],
      },
      {
        heading: 'Así preparamos una demostración en Vendix',
        paragraphs: [
          'El 18 de noviembre de 2026 recorrimos un turno completo en la tienda de demostración de Vendix con datos ficticios y un usuario por rol: cajero, mesero y cocina. Antes de empezar anotamos el resultado esperado: con $200.000 de base, $34.000 en ventas en efectivo y un retiro de $15.000, la caja debía cerrar con $219.000. Cerró con $219.000 y sin diferencia.',
          'Probar con cada rol mostró algo que una demostración con el usuario administrador no habría mostrado: en esa configuración, el cajero no podía cobrar las cuentas de mesa y el cobro lo hizo el administrador. Por eso conviene que cada persona de tu equipo pruebe con su propio rol.',
        ],
      },
    ],
    checklist: [
      'Sector y operación que quieres evaluar.',
      'Productos ficticios con cantidades y precios.',
      'Roles del equipo y permisos necesarios.',
      'Resultado esperado para cada paso.',
      'Plan y configuración por confirmar.',
      'Entorno de prueba y limpieza al finalizar.',
    ],
  },
  // SEO-OPS-23 (2026-10-29): borradores de caja e inventario. Publicación desactivada con el
  // mismo gate (sectorGuidesEnabled=false en producción). Fuentes de código y revisiones
  // pendientes (QA en cuenta demo, contador) en docs/seo/seguimiento/entregas.
  'cierre-de-caja': {
    title: 'Cómo hacer el cierre de caja diario, paso a paso',
    description:
      'Cuadra la caja al final del turno: qué contar, cómo calcular el efectivo esperado, errores frecuentes y cómo se hace el cierre en Vendix.',
    category: 'Caja y punto de venta',
    intro:
      'El cierre de caja responde una pregunta sencilla: ¿el dinero que hay en la caja es el que debería haber? Hacerlo al final de cada turno te permite encontrar errores cuando todavía recuerdas qué pasó.',
    sections: [
      {
        heading: 'Qué necesitas antes de empezar',
        paragraphs: [
          'El efectivo con el que abriste el turno (la base), las ventas del turno separadas por medio de pago, las entradas y salidas de efectivo que no son ventas, las devoluciones pagadas en efectivo y el cierre del datáfono.',
        ],
      },
      {
        heading: 'El cuadre de efectivo, en una fórmula',
        paragraphs: [
          'Efectivo esperado = base + ventas en efectivo + entradas − salidas − devoluciones en efectivo. Por ejemplo (cifras ilustrativas): con $100.000 de base, $450.000 en ventas en efectivo, $20.000 de entrada, $60.000 de salida y $15.000 de devolución, el esperado es $495.000. Si contaste $490.000, hay un faltante de $5.000.',
          'Las ventas con tarjeta o transferencia no van en esta cuenta porque no entran al cajón: se revisan aparte contra el datáfono y el banco.',
        ],
      },
      {
        heading: 'Paso a paso',
        paragraphs: [
          'Deja de vender en esa caja y cierra las ventas pendientes. Cuenta el efectivo por denominación, calcula el esperado y compara. Revisa tarjeta y transferencias por fuera, explica por escrito cualquier diferencia, separa la base del siguiente turno y guarda el informe.',
        ],
      },
      {
        heading: 'Errores frecuentes',
        paragraphs: [
          'Sacar dinero del cajón sin registrarlo, registrar como efectivo una venta con tarjeta, mezclar la base con las ventas, que dos personas cobren en el mismo cajón y cerrar sin anotar la diferencia. Las diferencias pequeñas y repetidas son una señal.',
        ],
      },
      {
        heading: 'Cómo se hace en Vendix',
        paragraphs: [
          'Activa el control de caja en la configuración del POS. Al iniciar el turno eliges Abrir Caja y escribes el Monto de Apertura; una caja no puede tener dos turnos abiertos y cada usuario trabaja con una caja a la vez. Las entradas y salidas que no son ventas se registran como Movimiento de Efectivo, con monto y referencia; en una salida también debes escribir el motivo.',
          'Al cerrar, Vendix muestra las ventas por medio de pago y el Efectivo Esperado en Caja, calculado con la misma fórmula. Escribes el Conteo Real de Efectivo y Vendix indica si hay sobrante o faltante; puedes dejar notas de cierre e imprimir el informe. Si quedan órdenes pendientes, te avisa y pide un motivo para cerrar de todas formas. Ese aviso también cuenta ventas que ya cobraste pero no marcaste como entregadas, como un pedido para llevar: ese dinero ya está en el efectivo esperado.',
          'Vendix muestra el efectivo esperado antes de que escribas tu conteo. Si quieres contar a ciegas, cuenta primero y anota tu cifra antes de abrir el cierre. Abrir, cerrar y registrar movimientos son permisos distintos.',
        ],
      },
      {
        heading: 'Así lo probamos en Vendix',
        paragraphs: [
          'El 18 de noviembre de 2026, en la tienda de demostración de Vendix y con datos de prueba, un usuario con rol de cajero abrió la caja con $200.000, cobró dos ventas en efectivo por $34.000 entregando el cambio y registró una salida de $15.000 con su motivo. El efectivo esperado fue $200.000 + $34.000 − $15.000 = $219.000; contó $219.000 y la caja cerró sin diferencia.',
          'En una prueba anterior, el 11 de noviembre, el conteo quedó $1.000 por debajo del esperado y Vendix cerró la caja indicando el faltante.',
        ],
      },
    ],
    checklist: [
      'Base de apertura registrada al iniciar el turno.',
      'Entradas y salidas de efectivo con referencia.',
      'Ventas pendientes cerradas antes de contar.',
      'Efectivo contado por denominación.',
      'Diferencia anotada y explicada por escrito.',
      'Tarjeta y transferencias revisadas contra datáfono y banco.',
      'Informe de cierre impreso o archivado.',
    ],
    video: {
      youtubeId: 'B-XvE96AnVs',
      title: 'Cómo cobrar en el POS con propina y pago mixto (efectivo + datáfono)',
      caption:
        'Grabado en la tienda de demostración de Vendix con datos de prueba: cobrar con varios medios de pago y revisar el resumen de la caja antes de cerrarla.',
      uploadDate: '2026-12-11T08:06:53-08:00',
      durationSeconds: 45,
    },
  },
  'control-de-inventario': {
    title: 'Control de inventario: cómo llevarlo en tu negocio',
    description:
      'Cuenta, ajusta con motivo, define un stock mínimo y traslada mercancía con registro. Incluye cómo se hace en Vendix y un checklist semanal.',
    category: 'Inventario',
    intro:
      'Controlar el inventario es lograr que el número del sistema sea el que hay en la estantería. El método tiene cuatro piezas: contar, ajustar con motivo, avisar a tiempo con un stock mínimo y mover mercancía con registro.',
    sections: [
      {
        heading: 'Cuenta lo que tienes',
        paragraphs: [
          'Combina un conteo completo una o dos veces al año con conteos por partes cada semana: los productos que más vendes, los más caros o los que más se pierden. Congela la zona mientras cuentas, cuenta en la unidad en que vendes, anota por ubicación y compara contra el sistema solo al final.',
        ],
      },
      {
        heading: 'Ajusta las diferencias, siempre con motivo',
        paragraphs: [
          'No es lo mismo una diferencia de conteo que un daño, un vencimiento, una pérdida o una corrección de digitación. Separar los motivos muestra dónde se va el dinero: si casi todo es vencido, el problema está en las compras.',
        ],
      },
      {
        heading: 'Define un stock mínimo para cada producto',
        paragraphs: [
          'Stock mínimo = ventas diarias promedio × (días de entrega del proveedor + días de margen). Por ejemplo (cifras ilustrativas): 4 unidades al día × (5 + 2) días = 28 unidades. Revísalo cuando cambie la temporada o el proveedor.',
        ],
      },
      {
        heading: 'Mueve la mercancía con registro',
        paragraphs: [
          'Cada traslado entre bodega y local, o entre sedes, debe decir qué sale, de dónde, a dónde y cuánto llegó. Quien recibe cuenta lo que llegó y lo confirma en ese momento.',
        ],
      },
      {
        heading: 'Cómo se hace en Vendix',
        paragraphs: [
          'En Inventario › Ubicaciones creas cada bodega o local y marcas la bodega principal; con la configuración por defecto, el punto de venta descuenta de ella. En Ajustes de Stock registras la cantidad contada con su tipo (Daño, Pérdida, Robo, Vencido, Conteo o Corrección) y Vendix calcula la diferencia; para un conteo completo puedes usar la carga masiva con la plantilla de productos existentes.',
          'El umbral de stock bajo se define para toda la tienda (10 unidades por defecto) o por producto, y Vendix crea una notificación de stock bajo cuando se alcanza. En Transferencias registras origen, destino y productos; al aprobar se apartan las unidades y al recibir se suman al destino. En Movimientos ves el historial de ventas, compras, ajustes y transferencias.',
        ],
      },
      {
        heading: 'Así lo probamos en Vendix',
        paragraphs: [
          'El 13 de noviembre de 2026, en la tienda de demostración de Vendix y con un archivo de muestra ficticio, cargamos el catálogo con la plantilla: 125 unidades quedaron registradas como carga inicial en la ubicación principal, y al subir el mismo archivo otra vez no se duplicaron las existencias.',
          'El 18 de noviembre de 2026, al enviar un plato a cocina, el historial de Movimientos registró el consumo de los insumos de su receta con la referencia de la orden. En esas pruebas no se hizo una transferencia entre ubicaciones.',
        ],
      },
    ],
    checklist: [
      'Contar cada semana un grupo de productos.',
      'Registrar cada diferencia como ajuste con su tipo.',
      'Revisar los avisos de stock bajo y hacer los pedidos.',
      'Recibir las transferencias contando lo que llegó.',
      'Sumar cada mes los ajustes por tipo.',
      'Revisar los mínimos de lo que se agotó o sobró.',
      'Conteo completo una o dos veces al año.',
    ],
    video: {
      youtubeId: '3jzDGTkG-94',
      title: 'Cómo llevar el inventario de tu tienda (y cuándo dejar el Excel)',
      caption:
        'Grabado en la tienda de demostración de Vendix con datos de prueba: carga masiva, ventas y compras, movimientos, conteos y alertas de stock bajo.',
      uploadDate: '2026-12-22T05:24:24-08:00',
      durationSeconds: 61,
    },
  },
  'elegir-software-pos': {
    title: 'Cómo elegir un software POS para tu negocio en Colombia',
    description:
      'Nueve criterios para comparar un POS: facturación electrónica DIAN, inventario, sedes, lector, impresora, internet, soporte, migración y precio total.',
    category: 'Punto de venta',
    intro:
      'Elegir un POS es decidir cómo vas a vender, cobrar y facturar durante años. Esta guía te da nueve criterios para comparar a cualquier proveedor, una prueba que puedes hacer en la demostración y una lista para puntuar. Al final explicamos cómo cumple Vendix cada criterio, con sus límites.',
    sections: [
      {
        heading: 'Antes de comparar, escribe cómo vendes',
        paragraphs: [
          'Anota en media página cuántas cajas y cajeros tienes, si vendes por código de barras, por peso o con tallas y colores, cuántos locales o bodegas manejas, cómo te pagan (efectivo, tarjeta, transferencia) y quién te hace la factura hoy. Con eso evalúas lo que necesitas, no lo que el vendedor quiere mostrar.',
        ],
      },
      {
        heading: 'Criterios 1 a 3: facturación electrónica, inventario y sedes',
        paragraphs: [
          '1. Facturación electrónica DIAN y su plan. Pregunta qué documentos emite (factura electrónica de venta, notas crédito y, si tu actividad lo requiere, el documento equivalente del POS; confirma con tu contador cuál te corresponde), en qué plan viene, quién tramita el certificado digital y la habilitación ante la DIAN, y si cobran por folio. Desconfía de quien te promete una fecha de habilitación: el tiempo depende de la DIAN y de tu comercio.',
          '2. Inventario. El stock debe bajar solo al vender, avisarte antes de agotarse y dejarte corregir diferencias con un motivo. Pregunta si permite vender sin existencias, si hay conteos y ajustes con historial y si maneja variantes como talla y color. Desconfía de un inventario que solo se actualiza al cierre del día.',
          '3. Varias sedes. Pregunta si puedes tener bodega y local, o dos sedes, con traslados registrados, y si cada punto de venta descuenta de la ubicación correcta. Desconfía de quien cobra aparte por cada sede sin decírtelo desde el inicio.',
        ],
      },
      {
        heading: 'Criterios 4 a 6: lector, impresora e internet',
        paragraphs: [
          '4. Lector de códigos. Lo habitual es un lector USB o Bluetooth que escribe el código como si fuera un teclado. Pregunta si lo soporta, si hay que activarlo y si también lee con la cámara del celular. Desconfía de un «compatible con todo» sin demostración con tu lector.',
          '5. Impresora. Hay dos caminos: imprimir desde el navegador, con la impresora instalada en tu equipo, o enviar comandos directos a una impresora térmica. Pregunta cuál usa y prueba tu modelo, en papel de rollo si es el que usas. Desconfía de un «100 % compatible» sin lista de modelos probados.',
          '6. Internet requerido. Pregunta qué pasa cuando se cae la conexión y desconecta el wifi durante la demostración para verlo. Muchos POS en la nube necesitan conexión para vender; si te prometen otra cosa, pide verla funcionar. Ten siempre un plan B, como los datos del celular.',
        ],
      },
      {
        heading: 'Criterios 7 a 9: soporte, migración y precio total',
        paragraphs: [
          '7. Soporte. Pregunta por qué canales atienden, en qué horarios y qué tiempo de respuesta se comprometen por escrito. Desconfía de un «soporte garantizado» sin condiciones.',
          '8. Migración. Pregunta qué datos entran (productos, clientes, existencias), en qué formato y quién los carga. Pregunta también qué no entra: casi nunca se trasladan el historial de ventas, las facturas ni la contabilidad, así que conserva tu sistema anterior para consulta. Revisa la guía para pasar tus productos de Excel a un POS (/guias/pasar-productos-excel-a-pos).',
          '9. Precio total. Suma durante un año la suscripción, los usuarios o sedes adicionales, los folios de facturación, las comisiones por venta, los equipos (lector, impresora, tablet), la implementación o capacitación y el costo de salir (permanencia, exportación de tus datos). Compara ese total, no el precio de portada.',
        ],
      },
      {
        heading: 'Haz esta prueba en la demostración',
        paragraphs: [
          'Lleva 10 de tus productos: uno que se venda por peso, uno con variantes y uno con código de barras. Vende dos productos en efectivo y uno con tarjeta. Haz una devolución y revisa que el stock vuelva. Cierra la caja y mira si el efectivo esperado coincide con tu cuenta (guía de cierre de caja: /guias/cierre-de-caja). Imprime el comprobante en tu impresora y pide ver el flujo de facturación electrónica de principio a fin, con lo que falta para habilitarlo.',
          'Después puntúa cada criterio de 1 a 5 y multiplícalo por el peso que le das según tu negocio. Compara hasta tres proveedores con la misma lista.',
        ],
      },
      {
        heading: 'Así hicimos esta prueba en Vendix',
        paragraphs: [
          'El 18 de noviembre de 2026, en la tienda de demostración de Vendix y con datos de prueba, un usuario con rol de cajero vendió un producto con variante y otro sin variante en efectivo, con cambio, registró una salida de efectivo y cerró la caja: el efectivo esperado y el contado coincidieron en $219.000. En esa prueba no usamos lector de códigos ni impresora térmica, y no emitimos facturas electrónicas: la tienda de demostración no tiene la facturación electrónica activa.',
        ],
      },
      {
        heading: 'Cómo cumple Vendix cada criterio',
        paragraphs: [
          'Facturación electrónica DIAN: está en los planes Empresarial Pro e IA Business; los planes Impulsa y Emprendedor no facturan electrónicamente. Requiere que tu comercio complete la habilitación: si ya configuraste la facturación electrónica, Vendix no deja emitir documentos que gasten numeración hasta que la habilitación esté en producción. No prometemos plazos de habilitación.',
          'Inventario: el stock baja al cobrar y, por defecto, no deja vender más de lo que hay. Avisa con una notificación de stock bajo (umbral de 10 unidades, ajustable) y permite conteos, ajustes con motivo y traslados. Mira la guía de control de inventario (/guias/control-de-inventario). Varias sedes: maneja varias ubicaciones, como bodega y local, con traslados que se aprueban y se reciben; por defecto el POS descuenta de la bodega principal.',
          'Lector e impresora: sirve un lector USB o Bluetooth que escriba como teclado y se activa en la configuración del POS, donde viene apagado; no lee con la cámara. Imprime con el diálogo de impresión del navegador, en papel de rollo u hoja, y no envía comandos directos a la impresora.',
          'Internet: Vendix requiere conexión a internet para vender. Migración: importas productos y clientes desde Excel o CSV con plantillas; no se traen ventas, facturas ni contabilidad, y la carga la haces tú. Si prefieres que el equipo cargue muchos productos, se cotiza como implementación avanzada. Precio: consulta los planes y las condiciones de la prueba en /pricing.',
        ],
      },
      {
        heading: 'Preguntas frecuentes',
        paragraphs: [
          '¿Necesito un POS con facturación electrónica? Depende de si tu actividad está obligada a facturar electrónicamente. Confirma con tu contador antes de elegir; si lo estás, haz del criterio 1 el de mayor peso.',
          '¿Un POS funciona sin internet? Depende del proveedor: pregúntalo y compruébalo desconectando el wifi en la demostración. En Vendix se necesita conexión para vender.',
          '¿Cuánto cuesta un software POS? No hay un precio único. Calcula el costo total a un año con la lista del criterio 9 y compáralo entre proveedores.',
          '¿Cuánto tarda cambiar de sistema? Depende de cuántos productos tengas y de qué tan limpia esté tu lista. Desconfía de plazos fijos prometidos sin ver tus datos; la habilitación ante la DIAN tampoco depende del proveedor.',
        ],
      },
    ],
    checklist: [
      'Media página con cómo vendes: cajas, cajeros, sedes y medios de pago.',
      'Los tres proveedores que vas a comparar y el peso de cada criterio.',
      'Confirmación de tu contador sobre si debes facturar electrónicamente.',
      'Diez productos de prueba: uno por peso, uno con variantes y uno con código de barras.',
      'Tu lector de códigos y tu impresora para probarlos en la demostración.',
      'Una prueba de cinco ventas: efectivo, tarjeta, devolución, cierre de caja e impresión.',
      'El costo total a un año de cada proveedor, con equipos y salida incluidos.',
    ],
    video: {
      youtubeId: 'F_RbnWrDME8',
      title: '¿Qué es un sistema POS y cómo funciona? (explicado fácil)',
      caption:
        'Grabado en la tienda de demostración de Vendix con datos de prueba: una venta real, cómo baja el inventario, el cierre de caja y tres cosas para revisar antes de elegir un POS.',
      uploadDate: '2026-12-16T13:00:08-08:00',
      durationSeconds: 72,
    },
  },
  'evitar-robos-en-tu-negocio': {
    title: 'Cómo evitar robos en tu negocio: inventario y caja',
    description:
      'Cómo notar a tiempo faltantes de mercancía y descuadres de caja: conteos, ajustes con motivo, turnos por cajero y alertas de stock.',
    category: 'Comercios y tiendas',
    intro:
      'Casi ningún negocio descubre un robo el día que pasa. Lo nota semanas después, cuando el conteo no cuadra o la plata del día no alcanza, y mientras más tarde se nota, más difícil es saber qué pasó. Esta guía te ayuda a notarlo antes: saber qué tienes, quién vendió qué y dónde aparece la diferencia.',
    sections: [
      {
        heading: 'Primero, sabe qué tienes',
        paragraphs: [
          'Sin un inventario confiable no hay forma de saber si algo falta. Registra cada producto con su existencia real y cuenta primero lo que más se pierde: lo pequeño, lo caro y lo que se vende rápido. Haz conteos cortos y frecuentes de esos productos, en lugar de un conteo enorme una vez al año.',
          'Si hoy llevas el inventario en un cuaderno o en Excel, el primer paso es pasarlo a un sistema donde cada venta descuente sola, para que la existencia que ves sea la que debería haber en el estante. Mira la guía de control de inventario (/guias/control-de-inventario).',
        ],
      },
      {
        heading: 'Cuando algo no cuadra, regístralo con su motivo',
        paragraphs: [
          'Una diferencia de inventario no siempre es robo: también hay daños, productos vencidos y errores de conteo. Lo importante es no corregir el número a mano sin dejar rastro. Cada ajuste debe decir cuánto había, cuánto quedó, el motivo y quién lo hizo.',
          'Con el tiempo, esos motivos muestran un patrón: si los faltantes se repiten en los mismos productos, en el mismo lugar o en los mismos días, ya sabes dónde mirar.',
        ],
      },
      {
        heading: 'Que cada persona venda con su propio usuario',
        paragraphs: [
          'Si todos venden con la misma clave, nadie responde por nada. Dale a cada cajero o vendedor su usuario y que abra su propio turno. Así cada venta, cada descuento y cada salida de dinero queda a nombre de quien la hizo.',
        ],
      },
      {
        heading: 'Abre y cierra caja contando la plata',
        paragraphs: [
          'Abre el turno con una base conocida. Registra cada salida de efectivo, como una compra de hielo o un pago a un proveedor, con su motivo y en el momento. Al cerrar, cuenta el efectivo y compáralo con lo que el sistema dice que debería haber. Una diferencia pequeña y repetida en el mismo turno es una señal que vale la pena revisar con calma. La guía de cierre de caja (/guias/cierre-de-caja) explica el paso a paso.',
        ],
      },
      {
        heading: 'Revisa los reportes, no solo el total del día',
        paragraphs: [
          'Mira el reporte de cada turno: qué vendió cada cajero, en qué medios de pago y con qué diferencia cerró. Revisa también los movimientos de inventario de los productos que más se pierden. Diez minutos a la semana con esos reportes dicen más que cualquier sospecha.',
        ],
      },
      {
        heading: 'Alertas para no quedarte sin lo que más vendes',
        paragraphs: [
          'Define una existencia mínima para tus productos clave y recibe una alerta cuando bajen de ese nivel. Además de servir para comprar a tiempo, una caída rara de existencias en un producto que no se ha vendido tanto es otra señal temprana.',
        ],
      },
      {
        heading: 'Así lo comprobamos en Vendix',
        paragraphs: [
          'El 18 de noviembre de 2026, en la tienda de demostración de Vendix y con datos de prueba, un usuario con rol de cajero abrió su turno con una base de $200.000, hizo dos ventas en efectivo, registró una salida de $15.000 con su motivo (compra de hielo) y al cerrar contó $219.000. El sistema calculó lo mismo (base, más ventas, menos salidas) y el turno cerró con diferencia de $0. El detalle del turno muestra cada salida con el usuario y el motivo.',
          'El 9 de diciembre de 2026, en la misma tienda de demostración, registramos sobre un producto de muestra un ajuste de inventario con el tipo robo. El detalle del ajuste guarda la cantidad anterior y la nueva, el motivo con su nota y quién lo creó y lo aprobó, con fecha y hora.',
        ],
      },
      {
        heading: 'Antes de elegir un sistema, pide que te muestren',
        paragraphs: [
          'Un turno de caja de un cajero, de la apertura al cierre con conteo. Una salida de efectivo con su motivo. Un ajuste de inventario con su motivo y quién lo hizo. El reporte de un turno y los movimientos de un producto. Una alerta de existencia mínima.',
        ],
      },
    ],
    checklist: [
      'Productos que más se pierden, identificados.',
      'Inventario inicial contado y registrado.',
      'Un usuario por persona, sin claves compartidas.',
      'Base de caja definida para abrir el turno.',
      'Salidas de efectivo registradas con motivo.',
      'Conteo de efectivo al cerrar cada turno.',
      'Ajustes de inventario siempre con motivo.',
      'Revisión semanal de turnos y movimientos.',
      'Existencias mínimas definidas para los productos clave.',
    ],
    video: {
      youtubeId: 'Q4kgSLkL-9o',
      title: 'Cómo evitar robos en tu negocio: 5 controles que sí funcionan',
      caption:
        'Grabado en la tienda de demostración de Vendix con datos de prueba: usuario propio, caja por turno, conteos, ajustes con motivo y reportes.',
      uploadDate: '2026-12-18T12:51:16-08:00',
      durationSeconds: 61,
    },
  },
  'del-cuaderno-al-sistema': {
    title: 'Del cuaderno al sistema: cómo empezar sin enredarte',
    description:
      'Pasa las ventas y el inventario de tu cuaderno a un sistema por partes: qué cargar primero, cómo vender el primer día y cómo cerrar la caja.',
    category: 'Comercios y tiendas',
    intro:
      'El cuaderno funciona mientras el negocio es pequeño y tú estás siempre ahí. El problema aparece cuando quieres saber cuánto vendiste en el mes, qué producto se acaba o por qué la plata no cuadra: hay que sumar a mano y confiar en la letra de otros. Pasar a un sistema no es cambiar todo de un día para otro. Se hace por partes, y el cuaderno puede seguir a tu lado mientras te acostumbras.',
    sections: [
      {
        heading: 'Empieza solo con lo que más vendes',
        paragraphs: [
          'No tienes que cargar todo el negocio el primer día. Escoge los 20 o 30 productos que más vendes y regístralos con su nombre y su precio. El resto lo agregas a medida que se venda.',
          'Si ya tienes una lista en Excel, la puedes subir de una vez. Mira la guía para pasar tus productos de Excel a un POS (/guias/pasar-productos-excel-a-pos).',
        ],
      },
      {
        heading: 'Haz tus primeras ventas en el sistema, con el cuaderno al lado',
        paragraphs: [
          'Durante una semana, registra las ventas en el sistema y sigue anotando en el cuaderno si eso te da tranquilidad. Al final de cada día compara los dos. Cuando veas que cuadran, el cuaderno deja de ser necesario.',
        ],
      },
      {
        heading: 'Cada persona con su usuario',
        paragraphs: [
          'Si alguien más atiende la caja, dale su propio usuario en vez de compartir el tuyo. Así sabes quién vendió qué, y cada uno solo ve lo que necesita para su trabajo.',
        ],
      },
      {
        heading: 'Cierra la caja todos los días',
        paragraphs: [
          'Al final del turno, el cierre de caja te muestra cuánto se vendió en efectivo y por otros medios, y cuánto efectivo debería haber. Cuentas la plata, la escribes y el sistema te dice si cuadra: ya no tienes que sumar el cuaderno. La guía de cierre de caja (/guias/cierre-de-caja) explica el paso a paso.',
        ],
      },
      {
        heading: 'Cuando ya vendas tranquilo, ordena el inventario',
        paragraphs: [
          'Con las ventas al día, el siguiente paso es contar las existencias de tus productos principales y registrarlas. Desde ahí, cada venta descuenta sola y puedes ver qué se está acabando antes de que se termine. Mira la guía de control de inventario (/guias/control-de-inventario).',
        ],
      },
      {
        heading: 'Así lo comprobamos en Vendix',
        paragraphs: [
          'El 11 de diciembre de 2026, en la tienda de demostración de Vendix y con datos de prueba, buscamos productos por nombre en el punto de venta, hicimos una venta para llevar y la cobramos con dos medios de pago, efectivo y datáfono. La venta quedó registrada con su recibo. En el cierre de caja, el resumen del turno mostró las ventas por cada medio de pago y el efectivo que debería haber antes de contarlo.',
          'El 18 de noviembre de 2026, en la misma tienda de demostración, cada persona entró con su propio usuario y su rol, y un cajero abrió y cerró su turno contando el efectivo.',
        ],
      },
    ],
    checklist: [
      'Los 20 o 30 productos que más vendes, con nombre y precio.',
      'Quién va a cobrar y con qué usuario.',
      'Qué medios de pago recibes: efectivo, datáfono o transferencia.',
      'El efectivo con el que abres la caja.',
      'Una hora fija para el cierre de caja.',
      'El cuaderno a la mano durante la primera semana, para comparar.',
    ],
  },
  'pasar-productos-excel-a-pos': {
    title: 'Cómo pasar tus productos de Excel a un POS paso a paso',
    description:
      'Cómo preparar tu archivo, manejar variantes, cargar existencias por ubicación, evitar duplicados y validar con una muestra antes de migrar a un POS.',
    category: 'Migración',
    intro:
      'Pasar tu catálogo a un sistema nuevo no es copiar y pegar: es limpiar, ordenar, probar y comparar. Si lo haces en ese orden, el día que empieces a vender los números coinciden. Esta guía sirve para cualquier POS y al final muestra cómo se hace en Vendix.',
    sections: [
      {
        heading: 'Define qué pasas y qué no',
        paragraphs: [
          'Casi siempre se pueden pasar productos, variantes, precios, existencias y clientes. Casi nunca se pasan el historial de ventas, las facturas electrónicas emitidas, la contabilidad ni la cartera: esos datos los conservas en tu sistema anterior, o en archivos, para consultarlos. Haz un respaldo del archivo original y no lo modifiques: es tu punto de comparación.',
        ],
      },
      {
        heading: 'Prepara el archivo',
        paragraphs: [
          'Trabaja en una copia, con una fila por producto. Las columnas mínimas son: nombre claro; SKU único (si no tienes, invéntalo con un patrón como CAM-NEG-M); código de barras en formato texto, para no perder ceros iniciales ni terminar en notación científica; precio de venta solo con números (8500 u 8.500, sin signo de pesos); costo de compra, necesario para valorar el inventario; categoría y marca escritas siempre igual; unidad de venta; y la existencia contada, no un cálculo.',
          'Borra las filas vacías, quita los productos que ya no vendes y corrige el mismo producto escrito de dos maneras antes de subir. «Papelería» y «Papeleria» serían dos categorías distintas.',
        ],
      },
      {
        heading: 'Variantes: un padre y varias hijas',
        paragraphs: [
          'Para tallas, colores o sabores, crea una fila padre (la camiseta) y una fila por variante (negro M, blanco M), cada una con su propio SKU y sus atributos (Color, Talla). Las variantes de un mismo padre deben usar los mismos nombres de atributo, escritos igual.',
        ],
      },
      {
        heading: 'Existencias iniciales por ubicación',
        paragraphs: [
          'Las existencias dependen de dónde están: no es lo mismo la bodega que el local. Cuenta el día del corte, ubicación por ubicación, y carga esa cifra como saldo, no como suma sobre lo anterior. Si sigues vendiendo en el sistema viejo mientras cargas, tus números nacen desactualizados: define un día y una hora de corte.',
        ],
      },
      {
        heading: 'Revisa duplicados y prueba con una muestra',
        paragraphs: [
          'Antes de subir, busca en tu hoja SKU repetidos, códigos de barras repetidos y nombres casi iguales, y decide cuál fila queda. Un duplicado que entra al sistema cuesta más corregirlo que prevenirlo.',
          'Sube primero 10 filas que incluyan un producto simple, uno por peso, uno con variantes y uno sin inventario. Revisa cómo quedaron, haz una venta de prueba y solo entonces sube el archivo completo.',
        ],
      },
      {
        heading: 'Valida con tu lista de control',
        paragraphs: [
          'Productos: cuenta las filas del archivo y los productos en el sistema; deben ser iguales. Variantes: las filas hijas deben coincidir con las variantes creadas. Existencias: suma las unidades por ubicación y revisa 10 productos al azar contra tu conteo. Precios: revisa 10 productos al azar contra el archivo. Duplicados: sube el mismo archivo otra vez y comprueba que no se creen repetidos. Venta de prueba: vende un producto y verifica que su stock baje en 1.',
        ],
      },
      {
        heading: 'Cómo se hace en Vendix',
        paragraphs: [
          'Dónde y con qué archivo. En Productos, el menú tiene Carga Masiva y Descargar Plantilla con Productos Actuales. La carga acepta archivos .xlsx, .xls o .csv, lee la primera hoja y admite hasta 10.000 filas y 20 MB por archivo. Descarga la plantilla de Productos (la de Servicios es otra). Los encabezados se reconocen sin importar mayúsculas ni tildes, pero una columna con un nombre que Vendix no conoce se ignora en silencio: no cambies los nombres. Son obligatorios Nombre, SKU y Precio Venta.',
          'Revisión antes de guardar. Pulsa Analizar Archivo: Vendix muestra cuántas filas están listas, con advertencias o con errores, y el análisis no guarda nada. Los errores más comunes son un precio que no es un número, un código de barras en notación científica o de más de 64 caracteres, y un código de barras ya usado por otro producto. Las categorías y marcas nuevas se crean solas, con aviso.',
          'Variantes. En la fila de la variante escribe el SKU Padre (el SKU de la fila padre, que debe estar en el mismo archivo) y hasta tres pares Atributo y Valor. Sin padre en el archivo, la fila se rechaza; sin atributos o con SKU repetido, es un error.',
          'Existencias de un producto simple. Con Cantidad Inicial y Precio Compra en la plantilla, Vendix carga el saldo en la ubicación principal (la bodega marcada como principal) como Carga inicial, y te pide marcar una confirmación porque cambia stock y costo. Si el saldo ya coincide, no hace nada.',
          'Existencias por ubicación y por variante. La Cantidad Inicial no aplica a productos con variantes. Para eso, y para cargar una bodega distinta, usa Inventario, Ajustes de Stock, Carga Masiva: eliges la ubicación y el tipo de ajuste, descargas la plantilla de productos existentes (trae una fila por variante, con el SKU de la variante), llenas Cantidad Nueva y subes. Las entradas sin stock en esa bodega se registran como Carga inicial.',
          'Duplicados. Un SKU que ya existe en tu tienda actualiza ese producto en vez de crear otro; si estaba archivado, lo reactiva con aviso. Un SKU repetido dentro del archivo genera una advertencia: corrígelo antes de guardar. Un código de barras repetido, en el archivo o ya en uso, es un error. En clientes, si el correo o el documento ya existe, la fila se rechaza: esta carga no actualiza clientes.',
          'Al reimportar. Si subes el mismo archivo, los productos con el mismo SKU se actualizan. Ten cuidado con la Cantidad Inicial: si el saldo del archivo es distinto al actual, Vendix lo ajusta a la cantidad del archivo. La descarga con productos actuales trae la existencia en otra columna y deja vacía la Cantidad Inicial para no recargar. Las fotos se cargan aparte, con un ZIP asociado por SKU.',
          'Así lo probamos. El 13 de noviembre de 2026, en la tienda de demostración de Vendix y con un archivo de muestra ficticio, el catálogo pasó de 72 a 80 productos, con variantes incluidas, y 125 unidades quedaron como carga inicial en la ubicación principal. Al subir el mismo archivo otra vez, los productos se actualizaron por SKU sin duplicarse ni sumar existencias.',
          'Lo que no se trae. No existe importador de historial de ventas, facturas, contabilidad, cartera ni proveedores, y Vendix no se conecta con tu programa anterior: exportas tus datos a Excel o CSV y los pasas a la plantilla. La carga la haces tú; si prefieres que el equipo cargue muchos productos, se cotiza como implementación avanzada. No compartas tu base completa por canales informales: para consultar un caso bastan pocas filas.',
        ],
      },
      {
        heading: 'Preguntas frecuentes',
        paragraphs: [
          '¿Puedo importar desde otro programa? Exporta tus datos a Excel o CSV y pásalos a la plantilla. No hay conexión directa entre programas.',
          '¿Qué pasa si subo el mismo archivo dos veces? Los productos con el mismo SKU se actualizan, no se duplican. Los clientes repetidos se rechazan.',
          '¿Cómo cargo existencias de varias bodegas o de productos con variantes? Con Ajustes de Stock, Carga Masiva, eligiendo la ubicación y usando el SKU de cada variante.',
          '¿Se pasan mis facturas y mi contabilidad? No. Solo catálogo, clientes, existencias y fotos. Para saber cómo queda el inventario después, mira la guía de control de inventario (/guias/control-de-inventario).',
        ],
      },
    ],
    checklist: [
      'Respaldo del archivo original, sin modificarlo.',
      'Copia de trabajo con una fila por producto y SKU únicos.',
      'Códigos de barras en formato texto y precios solo con números.',
      'Filas padre y filas hijas para productos con variantes.',
      'Día y hora de corte, con el conteo por ubicación.',
      'Muestra de 10 filas subida y revisada antes del archivo completo.',
      'Lista de control: productos, variantes, existencias, precios y venta de prueba.',
    ],
  },
};
