# Tarjeta de fidelidad (QUI-1492)

**Historia.** Como dueño de una tienda en Vendix, quiero darle a mis clientes una tarjeta que se llena de sellos cuando compran y les entrega un premio, para que vuelvan, sin papel y sin que nadie pueda regalar sellos a escondidas.

**Criterios de aceptación**
- El dueño arma su programa (qué da sellos, cuántos, qué premio) y lo prende en su tienda.
- El cliente ve su tarjeta en el teléfono y el cajero la reconoce al escanearla o por el celular.
- Un sello nace solo de una compra pagada; si la venta se anula o se devuelve, el sello se quita.
- El premio se usa una sola vez y se descuenta en la caja como un cupón.
- Mientras Vendix no la prenda, nadie ve nada nuevo.

## Specs

**Decisión de negocio**
- Tres interruptores: Vendix (apagado de fábrica), la tienda permitida y el del dueño. Si uno está apagado, no existe para esa tienda.
- Primero solo tiendas piloto. La lista vacía no abre a todas: para eso hay un interruptor aparte.
- Apple Wallet queda para después; Google Wallet sigue en el plan.
- El premio lleva el mismo IVA que promociones y cupones.

**Datos** (solo aditivo, ninguna fila existente cambia)
- 17 tablas nuevas. `loyalty_ledger` es un libro: la base rechaza cambiar o borrar un movimiento; se corrige con otro.
- Ninguna llave borra en cascada. Un premio por ciclo, un movimiento por venta y un cupón por premio y sede los asegura la base.
- Cada tienda solo lee lo suyo; un programa compartido lo leen las sedes activas en él.
- Los enlaces y teléfonos se guardan cifrados con `LOYALTY_ENCRYPTION_KEY`, una clave propia.

**Emisores y pases** (`loyalty/passes/`)
- Un emisor es la cuenta de Google con que se guardan las tarjetas: uno de Vendix y, si una organización tiene la suya, manda la de ella (`IssuerResolver`). Sin emisor activo no hay botón y la tarjeta se abre por enlace.
- La clave entra una vez y se guarda cifrada. No vuelve en respuestas, auditoría, registros ni avisos; de un error desconocido solo se guarda su tipo (`safeReason`).
- `loyalty-pass-sync` es una cola en la base, no en Redis: toma pases con `synced_version < content_version` cada minuto, solo de emisores activos. Una falla espera 1, 5, 30, 120 y 360 minutos y nunca se abandona.
- Si Google rechaza la clave, el emisor queda `revoked` y sus pases esperan. Las ventas, los sellos y la tarjeta por enlace no pasan por ahí. Con clave nueva y activándolo, se pone al día.
- Cada mañana se prueba la clave y se avisa a 60, 30, 15, 7 y 1 días, y al vencer.
- Un aviso sale una sola vez por ticket, correo y Telegram, aunque la revisión sea diaria. Si el problema dura más de 90 días, se repite. En el bot sigue abierto hasta que alguien lo cierre o cierre su ticket: no se da por resuelto por silencio (`ONCE_INCIDENT_SOURCES`). Los de la prueba diaria y los de tarjetas atascadas también se cierran cuando la revisión de la mañana ve que ya pasaron; si vuelven, salen ticket, correo y Telegram nuevos.
- El ID del emisor se puede corregir mientras no tenga tarjetas guardadas. Uno activo no acepta una fecha ya vencida.
- Una billetera se conecta implementando `PassPlatform` y agregándola a `PASS_PLATFORMS`. Hoy está Google; sin emisor activo no se llama a nadie.
- Para agregar Apple después: el emisor de Vendix no firma para tiendas sin `multi_brand_approved`, y marcarlo pide nota y deja auditoría; el de una organización pide marcar que hay contrato de proveedor firmado (falta esa columna). Hoy no se puede crear, activar ni usar uno de Apple.

**Sellos** (`loyalty/rules/`, sin base de datos; `LoyaltyLedgerService`, único que escribe en el libro)
- No se suma «por evento»: se mira la venta, se calcula cuántos sellos le corresponden hoy y se escribe la diferencia. Repetirlo o cambiar el orden da lo mismo.
- La venta se lee con la tarjeta ya bloqueada. Orden de los bloqueos: orden → tarjeta → premio → saldo.
- La espera solo mira ventas anteriores; si una cambia, las siguientes se vuelven a medir en orden.
- Una venta conserva las reglas con que se midió (`loyalty_evaluations.version`; 0 = sin medir). La tarjeta empezada conserva las suyas hasta completarla.
- El cliente es el que estaba al pagar, según el historial de la orden.
- La venta se queda en su tarjeta mientras siga vigente el pago con que se midió. Si ese pago se anuló y se cobró de nuevo con otro cliente, el sello pasa al del cobro nuevo. Las dos tarjetas se bloquean juntas, de menor a mayor.
- Un premio se anula solo si faltan sellos y nadie lo ha usado ni apartado. Si no, la tarjeta queda en negativo.
- Devolver una compra cuyos sellos ya vencieron no deja debiendo esos sellos. Vencen los más nuevos; los que ya gastó un premio sí se deben.
- A crédito, la base es lo que se pagó: ni la nota de lo no entregado, ni una cuota condonada, ni los intereses dan sellos.
- Con todas las sedes del programa apagadas, sellos y premios quedan guardados y no vencen.

**Configurar** (Marketing › Fidelidad, `loyalty/programs/`, `loyalty/cards/loyalty-customers.service.ts`)
- El menú, el enlace directo, el editor de módulos, los permisos y Vex la nombran solo si Vendix la ofrece a la tienda. No se anuncia como módulo nuevo ni pone nada en el panel principal.
- El programa es de la tienda que lo creó; las demás lo comparten y no lo cambian. Una tienda tiene uno a la vez.
- Las reglas de un programa activo no se editan: nace una versión y la tarjeta empezada termina con la suya. El diseño sí cambia para todas.
- Compartir pide `store:loyalty:manage` en las dos tiendas y el producto equivalente de cada una. Si cambia el premio, cada tienda vuelve a escoger el suyo.
- El costo se calcula con las ventas de 90 días y se ve antes de activar. Sin costo registrado usa el precio, y lo dice.
- Terminar pide el último día y muestra las tarjetas a medias. La fecha queda en las condiciones y marca los pases para volverse a pintar. Pausar y reanudar la conservan; se quita con `DELETE programs/:id/end`.
- La hora de la pausa se guarda: lo pagado antes conserva su sello aunque se mida después.
- Corregir sellos: de 1 a 3, motivo de 10 letras, y nunca deja la tarjeta debiendo.
- Cambiar los productos de una tienda que la comparte sí vale para las tarjetas empezadas; la pantalla lo avisa antes.
- Al activar otra tarjeta, las de la anterior se buscan en Clientes › Tarjeta anterior. Una tienda que se retiró antes del final no las ve.
- El QR propio guarda la dirección impresa; si el dominio cambia, avisa. Sin dominio principal usa el activo de la tienda en línea.

**Google Wallet** (`loyalty/passes/google/`)
- Una clase por programa y un objeto por enlace; el identificador lleva el ambiente (`NODE_ENV`). Si Google rechaza una clase, falla solo ese comercio.
- El pase sale de `LoyaltyCardsService.progress`, la misma vista del enlace: sin confirmar, ni el nombre guardado ni el avance completo. El enlace secreto no se manda a Google; el pase lleva al inicio de la tienda.
- Lleva el producto de la sede donde se activó y, si hay fecha de fin, «Último día para sumar sellos». Al cambiar cualquiera de los dos, los pases se vuelven a pintar.
- Una petición cada 110 ms entre todos los servidores (`GoogleWalletLimiter`). Sin Redis no se llama a Google. 429 y 5xx se intentan 3 veces y luego sigue la cola.
- Tocar el botón no gasta intentos de la cola, y cada tarjeta envía como mucho una vez cada 20 segundos.
- Una tarjeta eliminada con su emisor detenido conserva el nombre en Google hasta que el emisor vuelva: Vendix recibe un aviso cada mañana mientras no esté abierto ya.
- El botón lleva un JWT solo con identificadores, de menos de 1.800 caracteres. No sale en iPhone.
- Google pide una imagen pública: `GET /api/public/loyalty/logos/:program/:file` entrega solo el logo del pase.
- Los términos nombran a Google solo donde está encendido (`termsVersion`: `1.X` o `1g.X`).
- Que la persona guardó o quitó la tarjeta se sabe por `hasUsers`, al minuto de abrir el botón y en cada actualización.

**El enlace de la tarjeta** (`loyalty/cards/`, `ecommerce/loyalty/`, páginas `/fidelidad` y `/fidelidad/:token`)
Nadie comprueba el celular al activar, así que cada enlace dice cuánto se sabe de quien lo tiene:
| Enlace | Cuándo | Avance | Premios | Compras | Premio en línea |
|---|---|---|---|---|---|
| `new` | El celular no era de ningún cliente | ✓ | ✓ | | |
| `unconfirmed` | Ya era de un cliente, sin sesión | Solo lo de ese teléfono | | | |
| `confirmed` | La caja lo confirmó o entró con su cuenta | ✓ | ✓ | ✓ | ✓ |
- La respuesta es igual exista o no el cliente, y nunca trae el nombre guardado: se muestra el que la persona escribió.
- Lo que responde un enlace sin confirmar espera en el enlace; pasa a la tarjeta cuando la caja lo confirma. Al confirmar uno se anulan los demás sin confirmar.
- Abrirlo con la sesión del dueño no confirma ese enlace, que pudo crear otra persona: le da uno propio, anula el que abrió y no aplica nada de lo que se respondió en él.
- La compra desde la que se activa sin confirmar da sello por el enlace (`loyalty_card_orders`), pero la orden sigue sin cliente: la factura y las reseñas saldrían a nombre del dueño del celular. Pasa a su nombre cuando la caja confirma, si no tiene factura ni cartera. Un cliente identificado que ponga la caja antes de cobrar manda sobre el enlace.
- En la mesa, quien ya se identificó sin celular en esa visita y activa con el mismo nombre completa esa ficha. Si solo dio el correo, o el celular ya era de un cliente, suma sin mezclar fichas. Con otro nombre es otra persona: no suma, y la página lo avisa a todos los de la mesa.
- El permiso de promociones es de la sede donde se activó, y la tarjeta la nombra aunque se abra en otra.
- Casilla de promociones sin marcar: queda de baja quien nunca había respondido; un permiso ya aceptado no cambia. Al confirmar en caja, un «sí» solo se aplica si es la última respuesta (`marketing_answered_at`); un «no» siempre se aplica.
- Una venta ya pagada solo pasa a nombre de quien activa si su tarjeta nace en esa activación. Con una de antes (también eliminada y vuelta a activar) la venta no cambia ni da sello: el tiquete trae ese enlace impreso. La mesa sin pagar sí.
- La tienda sale del dominio; si `x-store-id` no coincide, el enlace no abre.
- Eliminar la tarjeta quita nombre, celular y enlaces; ventas y libro quedan.

**Cuándo se mide una venta** (`loyalty/evaluator/`)
- El cobro solo deja un aviso en la cola `loyalty-evaluate`; no espera ni falla por esto. La venta se mide aparte.
- Si el aviso se pierde, lo recoge un barrido cada 5 minutos (72 horas) y otro cada noche (90 días).
- De noche vencen los premios sin reclamar y las tarjetas sin uso. Un premio apartado no vence.
- Si el avance de una tarjeta no es la suma de su libro, Vendix recibe un aviso por negocio.
- `GET store/loyalty/orders/:id` y `POST store/loyalty/preview` solo leen. La primera responde `pending` si la última medición no vio el pago o el estado actual de la venta.

**Usar el premio** (`loyalty/rewards/`)
- Manda la fila de `loyalty_rewards`; el cupón personal (`loyalty_reward_id`) es solo la forma de descontarlo. Vigencia, cupo y dueño salen del premio, no del cupón.
- Mientras una orden tenga el cupón de un premio, el premio está apartado o usado para ella. Se aparta antes de guardar el pago o llamar a la pasarela y queda usado cuando entra el dinero, la venta queda en $0 o se confirma a crédito. Contra entrega o pago por confirmar: apartado.
- `claimLoyaltyRewardInTx` y `releaseLoyaltyRewardInTx` son las únicas que lo cambian. Repetirlas no cambia nada y nunca pasan de usado a apartado.
- Descuenta una unidad de una sola línea, hasta su precio de catálogo y después de la promoción. Los adicionales se pagan. Sin su producto en esa sede, descuenta lo que valía al ganarlo.
- Vuelve a la tarjeta cuando se cancela la orden o se devuelve completa la línea que entregó, no porque la orden diga `refunded`. Le queda su vencimiento o una semana, lo que sea más tarde.
- Si el producto del premio ya volvió, cobrar otra vez esa orden no lo vuelve a tomar; el cupón queda en la orden como historia.
- Un premio que ya es de una orden abierta se cobra aunque venza o se apague la función.
- `validate` solo acepta un premio de quien también lo aparta (`opts.loyalty`); para los demás el código no existe.
- `loyalty-reward-sweep`, cada 5 minutos, pone cada premio como dice su orden.
- En línea (`checkout.service.ts`, pedido web y por WhatsApp) se aparta en la misma transacción que crea el pedido (`takeRewardInTx`), y en $0 queda usado. Solo con un premio el pedido guarda `coupon_id`: así cancelar, reactivar, cobrar y el barrido lo mueven igual que en la caja. Un cupón normal sigue sin guardarse ahí.
- En línea se cotiza con el total CON impuesto de cada línea, para que descuente lo mismo que la caja.
- En línea lo usa quien entró con la cuenta del dueño, o un invitado con el enlace confirmado (`x-loyalty-card`) cuyo pedido queda a nombre del dueño. Escribir su celular no basta: `LOYALTY_REWARD_SIGN_IN`.
- A las 2 horas sin pago el pedido se cancela y el premio vuelve. Uno de $0 con premio no se cancela solo; con cualquier otro cupón, sí.
- IVA e INC: la misma regla de los cupones (`coupon-line-discount.util`, `order-discount-tax.util`); se cambia ahí.

**En la tienda en línea** (`public/ecommerce/pages/loyalty/`, `ecommerce/loyalty/`)
- La franja va en el flujo de la página, entre el encabezado y el contenido: solo en la portada, `/cartas` y el catálogo (`/catalog`, `/products`, `/productos`), y solo si se abrió por el QR de una mesa o directo a la portada. Cerrarla la quita 30 días en ese teléfono.
- El QR de la tienda no lleva marca y ya está impreso: «directo a la portada» (sin página de origen) es la señal. Quien escribe la dirección también la ve.
- `GET order-offer` decide si una compra en línea se puede juntar: sigue en pie, es de quien la pide y cumple para dar sello. Al invitado nunca se le dice si su celular ya tenía tarjeta.
- `GET rewards` da los premios al pagar: con sesión, los de la cuenta; sin ella, los del enlace que recuerda el teléfono, si está confirmado.
- El premio ocupa el lugar del cupón (`coupon_code`): no se juntan. Si falta su producto se avisa, no se agrega solo.
- El teléfono recuerda el enlace solo sin sesión, y lo olvida al eliminar la tarjeta o si deja de abrir.
- Si el teléfono ya guarda una tarjeta de esa promoción, el pedido se junta a esa (`POST card/order`, `has_card` en la oferta) y no se activa otra: la nueva nace sin confirmar y muestra menos sellos. Una compra ya pagada sin los datos de su dueño no suma, igual que al activar.
- Activar otra vez en ese teléfono no cambia el enlace recordado mientras abra y la promoción siga (o le quede un premio): `worthKeeping`. Al abrir otra tarjeta, la recordada se cambia solo si ya no abre.

**Avisos** (`loyalty/notices/`)
| Aviso | Cuándo | Clase | Google | iPhone (cuando exista) | WhatsApp o correo |
|---|---|---|---|---|---|
| Premio listo | Al ganarlo | Servicio | suena | suena | no |
| Premio por vencer | 3 días antes | Comercial | suena | suena | si aceptó |
| Te falta 1 sello | Tras la compra que lo deja a uno | Comercial | suena | no | si aceptó |
| Beneficio de campaña | Cuando lo anuncia `LoyaltyNoticePlanner.announceBenefit` | Comercial | suena | no | si aceptó |
| Tiempo sin volver | A los 30 días de la última compra pagada, haya dado sello o no (la tienda lo cambia) | Comercial | suena | no | si aceptó |
- Es el orden si chocan. Servicio sale al momento; si se atrasa más de 2 horas, espera el horario.
- Comercial: `ley-2300-contact-policy.util`, la misma regla de la cobranza, en la hora de la sede. 1 al día y 2 por semana por cliente entre todas las sedes, por un solo canal en la semana. La tienda puede bajar el tope, no subirlo.
- Un aviso suena por un solo medio: Google si guardó la tarjeta; si no, el que eligió la tienda, solo con `opted_in` en esa tienda.
- Google: 2 en 24 horas y un tercero solo para «Premio listo».
- La cola atiende primero los «Premio listo» de todas las tiendas y reparte el resto por turnos entre tiendas: una campaña grande no frena a las demás.
- Quien tocó «Guardar en Google» y no terminó sigue esa semana por el medio con que ya se le escribió.
- La plantilla de WhatsApp debe decir cómo dejar de recibir los avisos («Responde BAJA…»).
- `loyalty-notices` anota mirando el estado de la tarjeta (`dedupe_key`) y envía cada minuto con el turno de la persona (`pg_advisory_xact_lock`), leyendo todo otra vez. Lo que ya no es cierto queda `skipped` con su motivo.
- Tres intentos. Antes de repetir en Google se mira si el mensaje ya está; por WhatsApp o correo, si pudo haber llegado no se repite (en correo, solo se reintenta el límite del proveedor). Lo que Google rechazó o nunca recibió no gasta el cupo de la persona: `PassPlatform.notify` lanza `PassNoticeUnknownError` solo si no se supo.
- Apagar los avisos en la tarjeta los calla todos, también «Premio listo». Un enlace sin confirmar no recibe ninguno.
- Vendix silencia «Premio listo» o «Premio por vencer» en Sistema › Tarjeta de fidelidad.
- La tienda elige medio, plantilla, tope y días en `GET/PATCH store/loyalty/notice-settings`.

**Campañas** (T6d)
- «Tarjeta de fidelidad» es un canal más de Clientes › Campañas: solo aparece con la función encendida. Entrega doble sello, premio adelantado o un cupón existente, con un mensaje de hasta 160 caracteres sin enlaces.
- El beneficio queda en la tarjeta a la hora programada; solo su aviso espera el horario de la sede. En iPhone no suena.
- Doble sello: ×2 solo para los destinatarios, en la tienda de la campaña y por la hora del pago; hasta 7 días. Premio adelantado: la tarjeta vuelve a 0 y se dice antes de confirmar.
- El envío cuesta $0; aparte se muestra el costo estimado de los premios. «Volvió» es comprar con la tarjeta hasta 7 días después.
- Segmentos `loyalty.has_card`, `loyalty.missing`, `loyalty.reward` y `loyalty.last_visit_days`; sirven también para WhatsApp, SMS y correo, que ahí respetan la baja y el tope semanal.
- Cancelar detiene lo que falta y no quita lo entregado. Los mensajes `loyalty:{cuenta}` no están en la Bandeja.
- Cada canal se describe en `Record` completos: uno nuevo no compila hasta escribirlo todo. `messaging` no depende de `loyalty`: lo une `LoyaltyCardChannelRegistry`.

**Resultados** (T6e, `loyalty/results/`)
- Marketing › Fidelidad › Resultados, con descarga en Excel. Todo es de la tienda en la que se está y por el día de su zona horaria. Pantalla y archivo salen de `LoyaltyResultsService.read`.
- Pide `store:loyalty:adjust` (dueño, administrador, gerente y supervisor): el de leer lo tiene cada cajero, y aquí están los costos y lo que hizo cada uno.
- Vendido a clientes con tarjeta: órdenes pagadas y entregadas, sin impuesto y sin lo devuelto; cuenta en el día de la orden, como el resumen de Ventas. Nunca se dice que la tarjeta las causó.
- Costo del premio: el producto, su costo real; el saldo, su valor; un descuento, lo descontado. Lo descontado va aparte y no se suma. Sin costo registrado se avisa; si no se sabe ninguno, «Sin datos».
- Volvió en 30 días: de quienes compraron hace 60 a 30 días, cuántos compraron otro día en los 30 siguientes. Así todos tuvieron su plazo.
- Tarjetas activas: con compra, premio o inscripción aquí en 90 días.
- El cambio frente al periodo anterior solo sale si la tarjeta ya existía todo ese periodo.
- Por cajero: la venta es de quien recibió el último pago; el premio, de quien lo entregó.
- Actividad inusual: 3 compras o más con la misma tarjeta en un día. La pantalla muestra 20; el archivo, todas.

**Se reutiliza**: `platform_settings`, cupones, campañas, avisos y el patrón de `mcp/settings`.

**Permisos**
| | Ver | Entregar | Usar premio | Corregir sellos | Configurar |
|---|---|---|---|---|---|
| Dueño, administrador, gerente | ✓ | ✓ | ✓ | ✓ | ✓ |
| Supervisor | ✓ | ✓ | ✓ | ✓ | |
| Cajero, mesero | ✓ | ✓ | ✓ | | |
| Los demás | | | | | |

**Vex** (`ai-engine/tools/domains/loyalty*.ts`)
- Consulta: cómo está la tarjeta, resultados, la tarjeta de un cliente, por qué una venta no dio sello y los premios por vencer. Propone: crear o cambiar la tarjeta, activarla, pausarla, ajustar sellos y preparar una campaña.
- Cada propuesta muestra qué cambia y el costo. Al aprobar se vuelve a mirar: si la tarjeta cambió, no se aplica nada. El ajuste lleva una llave que nace con la vista previa, así no se anota dos veces.
- Pide los mismos permisos que la pantalla. Los resultados piden `store:loyalty:adjust`.
- No ve emisores ni enlaces y no usa un premio en una venta. El puente genérico (`NOT_FOR_AGENTS`) tampoco llega a las rutas de fidelidad. `conceal` tapa enlaces y celulares de los textos libres.
- Las herramientas solo aparecen en las tiendas donde Vendix ofrece la función (`registerAvailability`). Si no se puede saber, no aparecen.
- La campaña queda en borrador: la persona la envía en Clientes › Campañas.
- Se hace en pantalla: terminar la tarjeta en una fecha y, con varias sedes, cambiar el premio o los productos.
- Para una IA externa solo hay consultas.

## Tasks
- [x] T1 Tablas, interruptores y permisos (`fidelidad-base`)
- [x] T2 Configurar el programa (`fidelidad-config`)
- [x] T3a Cálculo de sellos y libro de movimientos (`fidelidad-reglas`)
- [x] T3b Avisos de venta, barrido y vencimientos que despiertan el cálculo (`fidelidad-sellos`)
- [x] T4a Activar y ver la tarjeta por enlace (`fidelidad-activar`)
- [x] T4b La tarjeta en la caja y el escaneo (`fidelidad-caja`)
- [x] T4c La oferta en la tienda en línea, la mesa y el pedido (`fidelidad-tienda`)
- [x] T5a Usar el premio en caja, mesa y órdenes (`fidelidad-premio`)
- [x] T5b Saldo a favor con su asiento (`fidelidad-saldo`)
- [x] T5b-1 Botón «Usar premio» en la caja y la mesa (`fidelidad-caja`)
- [x] T5c Pedidos en línea y por WhatsApp (`fidelidad-premio-linea`) y botón «Usar premio» (`fidelidad-caja`)
- [x] T6a Emisores, cola de pases y vigilancia de vencimiento (`fidelidad-emisores`)
- [x] T6b Google Wallet (`fidelidad-google`)
- [x] T6c Avisos (`fidelidad-avisos`)
- [x] T6d Campañas (`fidelidad-campanas`)
- [x] T6e Resultados (`fidelidad-resultados`)
- [x] T7 Vex consulta y propone (`fidelidad-vex`)
- [ ] T8 Prueba completa y lista para encender (`fidelidad-cierre`). Queda abierta hasta cumplir las condiciones de abajo.

## Para encender

Publicada, sigue apagada. Orden: tienda de prueba de Vendix → una tienda voluntaria una semana, con revisión diaria → Google → todas. Cómo encender, revisar, apagar y manejar emisores: `skills/vendix-loyalty/references/encendido.md`.

| Condición | Quién confirma | Para |
|---|---|---|
| QUI-1488 en producción | Vendix | Primera tienda real |
| IVA e INC del premio, en producto gratis y en descuento | Contador | Primera tienda real |
| Cuenta 523560 para el saldo a favor | Contador | Primera tienda real |
| Texto de datos, y que diga que la tarjeta envía avisos | Abogado | Primera tienda real |
| `LOYALTY_ENCRYPTION_KEY` igual en la API y el worker | Vendix | Tienda de prueba |
| Recorrido en la tienda de prueba, con un iPhone y un Android | Vendix | Primera tienda real |
| Semana voluntaria sin diferencias entre ventas y sellos, ni entre premios, inventario y contabilidad | Vendix y el comercio | Abrir a más tiendas |
| Google aprueba la publicación; prueba con cuenta y Android reales; releer su documentación | Vendix | Google Wallet |
| Publicar la ayuda, que está en borrador | Vendix | Todas |
| Sí a cada paso | Rafael | Todos |

**Casos límite del plan (§14).** Tienen prueba automática todos, menos:
- Producto que es paquete o caja como premio, y sedes con NIT distinto: siguen la regla general, sin prueba propia.
- Entrega parcial en ruta: probada la regla, no la ruta completa.
- Teléfono sin datos, quitar el pase y falla de Google con cuenta real: se prueban con equipo real.

**Pendientes conocidos**
- Dos editores de módulos no muestran Fidelidad: usuarios de la organización (`user-config-modal.component.ts`) y tiendas en superadmin (`tenant-modules.component.ts`). El de la tienda ya la muestra.
- Si una tienda cambia de emisor, la copia guardada en Google con el anterior deja de actualizarse.

## Log
- 2026-12-29 · T1. Módulo `store/loyalty`, pantalla de superadministrador en Sistema › Tarjeta de fidelidad y 12 migraciones. Las columnas nuevas de cupones y campañas no salen en las respuestas de hoy: quien las necesite debe pedirlas.
- 2026-12-29 · Sin Apple Wallet no se crean las tablas de sus dispositivos; los datos del emisor quedan listos para agregarlo.
- 2026-12-29 · T6a. Sin migraciones. Las claves de Google no traen fecha en el archivo: si se les puso una, se escribe en la pantalla. `fidelidad-google` debe implementar `PassPlatform` (respetando `signal`) y lanzar `PassIssuerRevokedError` cuando Google rechace la clave.
- 2026-12-29 · T6a, corrección 1. Telegram repetía el aviso cada día y daba por resuelto lo que seguía mal; además tapaba la fecha. Probado con el bot real durante 75 días simulados.
- 2026-12-29 · T6a, corrección 2. Una falla larga abría ticket y correo cada 7 días, y una que volvía no avisaba por Telegram (`PlatformIncidentService.recover`). Un emisor «Probado» que falla vuelve a «Sin probar», y corregir el ID de uno activo borra el error anterior.

- 2026-12-29 · T3a. Nada llama todavía a `LoyaltyLedgerService`: `fidelidad-sellos` lo conecta. Métodos: `evaluate(venta)`, `welcome(tarjeta)` y `expire(tarjeta)`.
- 2026-12-29 · `payments.customer_id` casi nunca se guarda: quién estaba al pagar sale de `order_events` (`customer_changed`).
- 2026-12-29 · El premio en saldo a favor nace `available`; `fidelidad-saldo` lo acredita y lo pasa a `credited`.
- 2026-12-29 · Al soltar un premio (`fidelidad-premio`), volver a evaluar la compra que lo ganó.
- 2026-12-29 · T3a, corrección 1. El sello de regalo puede completar la tarjeta: el premio queda a nombre de la última compra que dio sello.
- 2026-12-29 · Pendiente en `fidelidad-sellos`: si el avance guardado no es la suma del libro, abrir un incidente; hoy solo queda en el registro del servidor.
- 2026-12-29 · T2. Pantalla con Configurar y Clientes; Resultados llega con `fidelidad-resultados`. Migración `loyalty_paused_at`: dos columnas vacías.
- 2026-12-29 · T2. Pasar de «Termina» a «Empieza otra» no reabre las tarjetas completas; la pantalla lo avisa al guardar.
- 2026-12-29 · T2. Se guarda solo la última pausa: con dos seguidas, una compra de la primera medida después de la segunda recibe su sello.
- 2026-12-30 · T2, corrección 7. El enlace y `/fidelidad` ya dicen la fecha de inicio y de fin, y el producto de premio de cada sede (`programView`). En la billetera, desde la corrección 8. El QR impreso apunta a `/fidelidad`.
- 2026-12-29 · Pendiente en `fidelidad-caja`: bloquear una tarjeta y anular su enlace, y guardar la hora del bloqueo.
- 2026-12-30 · T2, corrección 1. Reanudar borraba la fecha de fin; clientes y premios de la tarjeta anterior dejaban de verse al activar otra; el QR exigía dominio principal. No encender en ninguna tienda antes de publicar `/fidelidad`.
- 2026-12-30 · Volver a agregar una tienda reinicia su fecha de ingreso, a propósito: conservarla daría sellos a compras hechas mientras no estaba.
- 2026-12-29 · Pendiente en `fidelidad-config`: guardar la hora de la pausa (y del bloqueo de una tarjeta). Hoy una compra pagada antes de la pausa y evaluada después se queda sin sello, porque nadie sabe cuándo se pausó.
- 2026-12-29 · Por confirmar en `fidelidad-config`: pasar de «Termina» a «Empieza otra» no reabre las tarjetas ya completas. Si se deja así, la pantalla debe avisarlo.
- 2026-12-29 · T4a. Migración `20270701090000_loyalty_card_link_answers`: seis columnas opcionales en `loyalty_cards`. Para la caja queda `POST store/loyalty/cards/:id/confirm`; si varios clientes tienen ese celular, responde `LOYALTY_CARD_CUSTOMER_REQUIRED` con la lista.
- 2026-12-29 · `/fidelidad` recibe el pedido en `?pedido=<enlace del pedido>` y la mesa por el QR ya abierto: `fidelidad-tienda` solo tiene que enlazar.
- 2026-12-29 · Pendiente en `fidelidad-premio-linea`: `POST card/reward/:id/prepare`. Debe exigir `canRedeemOnline`.
- 2026-12-30 · T6b. Sin migraciones. Documentación de Google releída hoy: ya no publica el tope de 20 peticiones por segundo ni el de 1.800 caracteres, ni describe el JWT solo con identificadores; se conservan los del plan. Volver a leerla antes de encender.
- 2026-12-30 · Pendiente en `fidelidad-premio`: subir `content_version` del pase cuando un premio cambie de estado.
- 2026-12-30 · Pendiente en `fidelidad-avisos`: es quien usa `notifyPreference` y `addMessage` (3 avisos por día), siempre por `GoogleWalletClient`. Actualizar el avance no suena.
- 2026-12-30 · Sin probar contra Google ni en un Android real: hace falta la cuenta de emisor con permiso de publicación.
- 2026-12-30 · T4a, corrección 1. Una venta sin cliente con factura viva (también en borrador) o cartera abierta no pasa a nombre de quien activa la tarjeta: no se enlaza y no da sello. Por confirmar con Rafael si debe sumar igual.
- 2026-12-30 · Pendiente en `fidelidad-tienda`: el QR propio abre `/fidelidad` a secas, igual que un enlace de la tienda, así que hoy se registra como `store_qr`. La franja debe marcar su origen para distinguirlos.
- 2026-12-29 · T3b. Se conecta el cálculo a las ventas. Marcar «No llegó» o deshacerlo emite `payment_validation.collected_changed`; el dinero no se mueve.
- 2026-12-29 · T3b. El barrido mira también abonos de Cartera, separados y verificaciones, no solo pagos y devoluciones. No mira lo anterior a la entrada de la sede al programa.
- 2026-12-29 · T3b. El descuadre entre avance y libro ya abre un incidente (`loyalty_ledger`).
- 2026-12-30 · T3b, corrección 1. Anular el pago, corregir el cliente y cobrar de nuevo dejaba el sello en la tarjeta del primero, y `preview` mostraba sus premios al segundo. La salida del hotel anota `customer_changed` al facturar a una empresa: el sello es del huésped que pagó.
- 2026-12-30 · T2, corrección 5. Borrar una presentación que fue premio de una versión vieja chocaba con la base y el producto no se guardaba. Ahora se suelta sola si nadie la necesita; si es el premio de hoy o la gana una tarjeta en curso, dice dónde cambiarla. Una sede desactivada ya no impide cambiar el premio y se puede quitar. `loyalty_paused_at` pasa a `20270703090000`.
- 2026-12-30 · T4a, corrección 2. Con tiquetes ajenos se podía llenar una tarjeta que ya existía. Al unir `fidelidad-sellos`, si medir la compra falla al activar, se pide otra vez con `LoyaltyEvaluatorService.wake`.
- 2026-12-30 · Por confirmar con Rafael: quien ya tiene tarjeta y compra en línea sin entrar a su cuenta no suma después con el enlace del pedido, si la compra ya estaba pagada y sin cliente.
- 2026-12-30 · T6b, corrección 2. Se une la corrección 2 de `fidelidad-activar` (incluye su prueba de cocina, que tenía «Frontend» en rojo).
- 2026-12-30 · Pendiente antes de encender: si la clave de un emisor se detiene y la tarjeta pasa a otro, la copia del emisor anterior queda en Google con nombre y sellos viejos. Vencerla exige guardar esa referencia (columna nueva).
- 2026-12-30 · Por confirmar con Rafael: quien activó antes de encender Google ve el aviso de datos junto al botón, pero no queda registro de que lo aceptó.
- 2026-12-30 · T4a, corrección 3. `GET ecommerce/loyalty/card` puede traer `card_token`: el enlace propio que reemplaza al que se abrió. `fidelidad-google` debe crear el pase con ese enlace, porque los del anterior quedan anulados.
- 2026-12-30 · T4a, corrección 4. Activar con el celular de otro cliente ya no pone ese cliente en la orden: el sello va por el enlace y la factura sale como antes. En la mesa, quien solo dio su nombre o su correo también suma. `fidelidad-tienda` y `fidelidad-caja` no deben leer `orders.customer_id` para saber si una compra tiene tarjeta: usar `GET store/loyalty/orders/:id`.
- 2026-12-30 · T5a. Sin migraciones. La pantalla de caja pide el código con `POST store/loyalty/rewards/:id/prepare` y lo manda como cualquier cupón.
- 2026-12-30 · T5a, corrección 1. Una orden entregada, con el premio devuelto y un pago anulado, lo volvía a gastar al cobrarse. La mesa avisa también si pierde el premio al agregar productos. Un borrador abandonado sigue reteniendo el premio hasta que se cancele.
- 2026-12-30 · T5a, corrección 2. Modificar en la caja una orden creada no dejaba quitar ni cambiar el premio: soltarlo ya ponía en 0 el contador y el editor quería restarlo otra vez. En la mesa, cambiar o quitar el cliente devuelve el premio a su dueño y lo avisa; una cuenta dividida no se toca.
- 2026-12-30 · T5a, corrección 3. Cancelar el producto del premio desde el detalle o cocina devolvía el premio y dejaba su descuento. Ahora los totales se corrigen en la misma transacción (`recalcOrderTotalsAfterItemCancelInTx`): fuera de una mesa quedan solo los descuentos de los demás productos; en una mesa abierta se recotiza. El código en minúsculas sirve al modificar y al cobrar, y el barrido vuelve a mirar la orden con ella bloqueada.
- 2026-12-30 · T5a, corrección 5. Cancelar el producto del premio y volver a agregarlo con «Modificar Orden» lo descontaba sin gastarlo: quedaba su fila en `coupon_uses`. Ahora se borra al quitar el cupón de la orden, y «Modificar» aparta el premio antes de descontarlo.
- 2026-12-30 · Por decidir: fuera de una mesa, un premio de porcentaje o de valor conserva su descuento completo al cancelar un producto, igual que un cupón de hoy.
- 2026-12-30 · Límites conocidos: devolver solo algunas unidades de la línea del premio no lo devuelve; una línea con descuento no deja cancelar solo unas unidades sin entregar; con lista de precios menor al catálogo, un adicional puede quedar cubierto hasta el precio de catálogo.
- 2026-12-30 · Encontrado, sin tocar: 20 cobros a la vez en un mismo proceso agotan las 20 conexiones a la base (`DATABASE_POOL_MAX`) y todos fallan a los 20 segundos, con premio o sin él.
- 2026-12-30 · T6b, corrección 4. Se une `fidelidad-activar` hasta su corrección 4. El pase va atado al enlace: cuando el dueño recibe uno propio, el pase del anterior se vence y el botón guarda el nuevo.
- 2026-12-30 · T2, corrección 8. Quitar una presentación avisa cuántos premios ganados quedan sin reclamar, y el premio guarda su nombre completo («Café · Grande»). Donde Vendix no ofrece la función se quita sin preguntar: si después se vuelve a encender, el premio de ese programa queda como «cualquier presentación» y hay que revisarlo antes. Los valores salen en la moneda de cada tienda.
- 2026-12-30 · Antes de encender: revisión en pantalla de Marketing › Fidelidad a 360 px, en oscuro, con teclado y con el cartel impreso.
- 2026-12-30 · T5a, corrección 6. La caja no reconocía los rechazos `LOYALTY_*`: decía «el sistema no pudo» y frenaba el cobro. Ahora muestra el motivo y quita el código, igual que con un cupón. Una venta ya confirmada (contra entrega, por cobrar o enviada) se cobra aunque cambie el cliente de la orden; una sin confirmar (`draft`, `created`) sigue exigiendo al dueño o quitar el código. En la mesa, quitar un producto que no pasa por cocina también avisa que el premio volvió.
- 2026-12-30 · Preguntas abiertas antes de encender, sin tocar: (1) premio de porcentaje o de valor fuera de una mesa: al cancelar un producto conserva su descuento completo (50 % sobre $30.000 y se cancela la hamburguesa de $22.000: la limonada queda en $0). Lo decide Rafael. (2) IVA del premio: hoy va igual que promociones y cupones (T268); falta que lo confirme el contador.
- 2026-12-30 · T6c. Migración `20270705090000_loyalty_notice_delivery`: columnas en `loyalty_notices` y `store_loyalty_settings`. `PassPlatform` gana `notify`; quien agregue otra billetera debe implementarlo sin repetir un `id`.
- 2026-12-30 · Pendiente en `fidelidad-config`: poner los avisos en la pantalla de la tienda (la API ya existe). En `fidelidad-campanas`: crear el beneficio, llamar a `announceBenefit` y decir en pantalla cuándo saldrá.
- 2026-12-30 · Las campañas de publicidad miden el horario en hora de Colombia; los avisos, en la de la sede, como pide el ticket. Los topes cuentan solo avisos de la tarjeta, no campañas ni cobranza.
- 2026-12-30 · Eliminar la tarjeta borra también su historial de avisos: si la persona la activa otra vez esa semana, los topes empiezan de cero.
- 2026-12-30 · Pendiente antes de encender: el texto de activación aún no dice que la tarjeta avisa de sellos, premios y beneficios. Lo revisa el abogado.
- 2026-12-30 · `fidelidad-caja` · La caja y la mesa muestran sellos, premio y motivo con el mismo bloque; escanear elige al cliente; alta y confirmación en el mostrador; una línea en el tiquete. Decisiones:
  - La entrada para escanear con cámara o dar la tarjeta está en la ventana de elegir cliente. Sin cliente o sin tarjeta el carrito queda idéntico.
  - Un celular nuevo dado en el mostrador nace confirmado; uno que ya era de un cliente se confirma con la persona presente.
  - El premio pone su producto por el mismo camino que cualquier otro. Si pide opciones, el código entra cuando el producto esté en la venta.
  - En la mesa poner o quitar el premio pide `store:orders:update`, el permiso que ya tenía cambiar el código de una orden. El cajero base no lo tiene.
  - En el cobro de una orden guardada solo se informa: el premio se pone al editarla.
  - Cuando el producto del premio está en la venta, esa unidad no cuenta como compra en la vista previa.
- 2026-12-30 · `fidelidad-caja`, corrección 2. El panel de la caja y la mesa solo se pintaba con tarjeta de hoy: el premio de una tarjeta que ya terminó llegaba del servidor y no se veía. Ahora basta con un premio para usar o ya puesto. «Pedir la tarjeta para entregar el premio» no frena los pedidos en línea: el enlace confirmado o la cuenta del dueño ya la muestran (`prepare(..., true)`). La vista previa elige la unidad gratis con `rewardDiscountByLine`, que mira la presentación.
- 2026-12-30 · T2, corrección 9. Al borrar una presentación ya ganada, el premio valía por cualquier otra del producto. Ahora descuenta `fallback_value` (el premio se queda sin `product_id`) y la sede pierde ese equivalente; la venta donde se usó lo reconoce por su cupón. Una sede que tuvo la tarjeta hasta el último día entrega sus premios aunque la dueña no haya abierto otra; una que se retiró antes, no, tampoco cuando el programa queda `ended`.
- 2026-12-30 · Condición para encender: «QR de la tienda y de las mesas» y «Al terminar una compra en línea» (`fidelidad-tienda`) y «Pedir la tarjeta para entregar el premio» (`fidelidad-caja`) se guardan, pero todavía nadie los lee. No encender la función en ninguna tienda antes de esas dos partes.
- 2026-12-30 · T5c. Sin migraciones. Para `fidelidad-tienda`: `POST ecommerce/loyalty/card/reward/:id/prepare` (el `id` es el del premio en la tarjeta) da el código, y se manda como `coupon_code` con el encabezado `x-loyalty-card` en `coupon-preview`, `checkout` y `checkout/whatsapp`. El texto de `LOYALTY_REWARD_OTHER_CUSTOMER` está escrito para el cajero: ahí hay que cambiarlo.
- 2026-12-30 · El plan suponía que cancelar y reactivar ya servían en línea. No: dependen de `orders.coupon_id`, que el checkout no guardaba.
- 2026-12-30 · Límites conocidos: un pedido directo por WhatsApp queda en `created` y nadie lo cancela solo, así que el premio sigue apartado hasta que la tienda lo cancele; pagado en línea, pasa de apartado a usado con el barrido de 5 minutos si ningún cobro lo hizo antes.
- 2026-12-30 · T5b. El premio en saldo a favor entra solo al completar la tarjeta, en la billetera de la sede donde se ganó. Migración `20270704090000_seed_puc_523560_propaganda_y_publicidad` (solo inserta). Para `campanas`: acreditar con `LoyaltyCreditService.grantInTx` y avisar con `announce` después de guardar.
- 2026-12-30 · T5b. Los asientos `loyalty.credit_granted` y `loyalty.credit_reverted` usan el número del premio. El retiro espera al del premio si sigue pendiente, y va al mismo libro con las mismas cuentas. Siguen el interruptor contable «billetera».
- 2026-12-30 · T5b. Si el cliente ya gastó el saldo, el premio pasa a `used` y queda un sello en contra: una recarga posterior no se le descuenta.
- 2026-12-30 · Por confirmar con el contador antes de encender: 523560 «Propaganda y Publicidad» como cuenta del premio. Es la de fábrica y se cambia en Mapeos; el catálogo ya tenía 529515 «Publicidad y Propaganda».
- 2026-12-30 · T6c, corrección 1. La cola iba en orden de organización: una campaña de 5.000 demoraba el «Premio listo» de otra tienda unos 18 minutos. También: «Te esperamos» a quien compró sin ganar sello, premio por vencer perdido por un pase sin terminar, cupo gastado por avisos que Google no recibió, correos repetidos tras un corte y plantilla borrada al cambiar de medio. Sin migraciones.
- 2026-12-30 · T2, corrección 10. Al activar otra tarjeta, el enlace de la anterior dejaba de abrir, la caja no listaba sus premios y el barrido nocturno ya no los vencía: cuatro sitios miraban solo `active`. La regla «sede que cuenta para ver y entregar» vive ahora en `programs/program-stores.ts` (`keepsRewards`, `rewardStores`); sumar sellos, activar, compartir y unir siguen exigiendo `active`. Una sede que se retiró antes del final responde `LOYALTY_CARD_STORE_LEFT` con las tiendas donde se reclaman los premios. En pausa, el enlace y el pase dicen «Tu tarjeta está en pausa». Al quitar la presentación equivalente de una sede también se cuentan los premios ganados en otra. `loyalty_paused_at` pasa a `20270704100000`.
- 2026-12-30 · Condición para encender: el interruptor «Fidelidad» no aparece en tres editores de módulos, que no pasan `loyaltyAvailable`: usuarios de la organización (`user-config-modal.component.ts`), superadmin (`tenant-modules.component.ts`) y configuración general (`general-settings-form.component.html`). Va en otro PR. Sigue vigente la de los tres interruptores de «Dónde se ofrece» que se guardan y no hacen nada.
- 2026-12-30 · T4c. Sin migraciones. «QR de la tienda y de las mesas» y «Al terminar una compra en línea» ya se leen. El QR propio se registra como `own_qr` y la franja como `store_qr`.
- 2026-12-30 · En la mesa no hay pago en línea del pedido, así que el premio se usa ahí con el mesero o en la caja.
- 2026-12-30 · T4c, corrección 1. Juntar un pedido guardaba el enlace nuevo encima del confirmado y el invitado perdía sus premios en línea. «Quitar premio» sale siempre que haya uno puesto, y la vista previa del descuento se cancela al cambiar el código o el carrito.
- 2026-12-30 · T4c, corrección 2. A quien ya tenía la tarjeta en el teléfono se le ofrecía activar otra, y la nueva mostraba menos sellos. Ahora el pedido se junta a la que ya tiene. No se invita con una compra que no da sello, y un premio apartado dice cuándo se libera. Con «Pedir la tarjeta» encendido, la cuenta del cliente vale por la tarjeta al usar el premio en línea.
- 2026-12-30 · T6c, corrección 2. El aviso de un premio nombraba la sede donde se ganó aunque ya no lo entregara. Ahora `rewardStore` (`notices/loyalty-notice-planner.service.ts`) elige la que lo dio o, si ya no puede, otra que sí, y se vuelve a mirar al enviar; el saldo a favor sigue en su sede. La clave de «Premio por vencer» usa la fecha en UTC, para que no cambie con la sede. También: bajar el límite con la plantilla suspendida y el historial del correo que salió sin poder guardar sus datos. Sin migraciones.
- 2026-12-30 · Condición para encender: ninguna parte tiene asignada la pantalla de los avisos de la tienda (medio, plantilla, límite y días). La de #2430 salió sin ella; hasta entonces solo salen por Google.
- 2026-12-30 · T6c, corrección 3. Con varias sedes, el aviso prometía el producto de la tienda dueña aunque la sede nombrada diera otro. Lo que falta por ganar sale de `storeReward`; un premio ganado, de `rewardInStore` (`rewards/loyalty-reward-claim.util.ts`), que dice lo mismo que entrega la caja: el producto de esa sede o, si no lo tiene, el descuento de lo que valía. «Te falta 1 sello», «Te esperamos» y los beneficios exigen sede abierta y dentro de la tarjeta, al anotar y al enviar (`store_left`). El plazo de un beneficio anunciado a futuro corre desde esa fecha: su `created_at` es ese día.
- 2026-12-30 · T6d. Migración `20270706100000_crm_channel_loyalty_card`: solo agrega el valor `loyalty_card` al canal. El beneficio vive en `loyalty_benefits.campaign_id`; `crm_campaigns` no cambia.
- 2026-12-30 · T6d. El plan decía que las campañas no tenían horario legal; ya lo tienen (QUI-1495). La tarjeta no lo usa para entregar: el beneficio no interrumpe a nadie y el aviso tiene el suyo. La dirección lleva el número de la cuenta, no el de la tarjeta impresa, para que cambiar de enlace no parta el historial.
- 2026-12-30 · T6d. Una campaña guardada que se envía otro día corre su doble sello a la misma hora de ese día, y la pantalla muestra hasta cuándo dura.
- 2026-12-30 · T6d, corrección 1. Al adelantar una campaña, el doble sello seguía empezando en la fecha vieja. Ahora `movedTo` lo empieza siempre con el envío y conserva el fin escogido, que es el que dice el mensaje; si ya pasó, corre a la misma hora de otro día, y si quedara de más de 7 días no se acepta. La fecha y el beneficio se guardan juntos. El costo de los premios usa la versión prometida a cada tarjeta, no pasa de los usos que le quedan al cupón y también sale en los resultados y en el Excel. Con 0 avisos por semana, el resumen dice que están apagados.
- 2026-12-30 · T6d, corrección 2. Nada controlaba lo que se confirmaba: el envío cuesta $0 y solo se comparaba eso. Ahora `crm_campaigns` guarda las personas y el costo de los premios confirmados (migración `20270706120000_crm_campaign_confirmed_prizes`) y se comparan al enviar, lanzar, cambiar la fecha, actualizar lo programado y salir, con el 10 % de los otros canales. Vex no envía campañas de la tarjeta: manda a la pantalla mientras llega su parte (`fidelidad-vex`). En un programa que «Termina», el premio adelantado cuenta como el único (`FINISHED_CARD_REWARD`). Un borrador empieza su doble sello al salir, no cuando se guardó, y el resumen se calcula para la fecha escogida.
- 2026-12-30 · T6e. Sin migraciones ni permisos nuevos. El plan pedía `store:loyalty:read` para esta pestaña; se usa `store:loyalty:adjust` porque el cajero también tiene el de leer. `summary` y `series` van en una sola respuesta para que no se contradigan.
- 2026-12-30 · T6e. El costo de un premio que era un paquete se guardaba como el de una sola unidad (`rewardCost`). Ahora es el del paquete entero.
- 2026-12-30 · Límite conocido: las compras por separado (plan separe) dan sello, pero no suman en lo vendido porque no son una orden.
- 2026-12-30 · T6e, corrección 1. El premio cobrado en una mesa, o agregado a una orden, quedaba «sin costo registrado» aunque su producto lo tuviera: esas líneas nacen con `cost_price` vacío. `rewardCost` toma entonces el de la variante o el producto al entregarlo (`resolveCostPrice`). Los ya entregados no se recalculan. Un premio en línea sin `used_by` sale «En línea» por el canal de la orden, y una venta a crédito cuenta para quien recibió el último abono en Cartera.
- 2026-12-30 · T7. Sin migraciones ni permisos nuevos. Vex no terminaba de quedar oculto con el interruptor apagado: el puente genérico alcanzaba las rutas de fidelidad, incluidos los emisores. Ahora no las lista. El plan no decía cómo ocultar herramientas por tienda: se agregó `registerAvailability` al registro, que sirve para cualquier área.
- 2026-12-31 · T8. Migración `20270706150000_help_article_loyalty_card` (solo inserta): la ayuda nace en borrador, porque el centro de ayuda y Vexi leen todo lo publicado aunque la función esté apagada.
- 2026-12-31 · T8. Corregido: Vex nombraba herramientas ocultas y podía aplicar un ajuste sobre una tarjeta que ya había cambiado; el editor de módulos de la tienda no mostraba Fidelidad. Súper administrador muestra el estado de la función y avisa si las ventas llevan dos vueltas del barrido sin sellos.
- 2026-12-31 · T8. El recorrido en pantalla corre en GitHub («Fidelidad en pantalla») con datos inventados y una base que se borra al terminar.
- 2026-12-31 · T8, corrección 1. La tienda ya escoge en Configurar el medio, la plantilla, el máximo por semana y los días sin volver. La ayuda en borrador no se puede leer desde la API del centro de ayuda. El recorrido confirma «Encender», pasa la bienvenida de la mesa y prueba también que sí llega publicidad a quien la aceptó; corre cuando cambia cualquier parte de la tarjeta.
