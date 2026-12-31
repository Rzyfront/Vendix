# Despacho rápido: platos, tiquete y domiciliarios

Estado: aprobado por Rafael el 30-dic-2026 (15:30). En desarrollo.
Base revisada: origin/main f324582775 y origin/develop (30-dic-2026), por lectura de código.

## Lo que pidió Rafael (30-dic-2026, textual)

1. «que se pudiera cambiar […] que los tickets de despacho salgan no juntos pero si automáticamente después del ticket de la factura POS o factura electrónica cuando la orden tiene envíos configurados»
2. «tener una configuración para que la aplicación autoimprima el despacho»; «solo para las órdenes que tienen envíos»
3. «hacer el flujo de despachos para que los despachos rápidos como en restaurantes no sean tan tediosos de estar [dando] tantos clics»
4. «con ese tema del despacho directo, cuando la persona mete el nombre, poder guardar esos nombres como aliases»; «se verían como entradas rápidas encima del input»
5. «poder gestionar esos domiciliarios externos, por si acaso yo guardo tres [Juanes], poder borrar dos»
6. «que sea óptimo y no sea tan fastidioso y sea obviamente configurable para todos»
7. Aprobado: al despachar se marcan como entregados los platos listos, opcional por tienda.
8. «permitir que en este caso el botón de despacho está habilitado para el KDS físico y que, al despachar, ya se entregue todo, y se imprima el despacho»
9. «Primero darle clic al nombre y luego en despachar. El clic en nombre lo que hace es llenar el input automáticamente.»
10. «En lo de cocina física, sí, está bien. Activemos lo de entrada para todos los que usen cocina física.»
11. «todo lo que me dijiste ahorita de dónde gestionar, sí, inclúyelo. Y dale, empecemos el desarrollo y lo unimos a develop en cuanto esté»

## Cómo está hoy

- El tiquete ya se imprime solo al vender con envío: `paper.auto_print` ausente cuenta como encendido para `dispatch_ticket` (`pos-auto-print-policy.ts`).
- En el POS lo disparan dos cadenas (`pos.component` con origen `sale_completed` y `pos-order-confirmation` con `confirmation`). La primera no espera a la factura electrónica, así que el tiquete puede salir antes. La deduplicación de 30 s descarta la segunda.
- `deliverWholeOrder` («Entrega completa») y la remisión del asistente no imprimen el tiquete.
- `kitchenHandoffBlocker` solo deja pasar platos `delivered` o `expired`. Un plato `ready` bloquea.
- En cocina física el plato nace `in_preparation` y nadie lo mueve hasta entregarlo a mano.
- `dispatch_notes.courier_name` es texto libre. No hay lista de nombres.

## Specs

- **S1 · Cuándo se imprime (1, 2, 6).** Ajuste por tienda: nunca, al vender, al despachar, ambos. Solo órdenes con envío. Al vender sale después del ticket o de la factura electrónica, también si la DIAN tarda, falla o queda en contingencia. Si el ticket de venta no se imprime solo, el tiquete sale igual.
- **S2 · Tiquete al despachar (3, 8).** «Entrega completa» y remisión lo imprimen con el nombre del domiciliario, desde el POS, el listado y el detalle. Una vez por despacho. Si la impresora falla, el despacho queda hecho y se ofrece reimprimir.
- **S3 · Entregar al despachar (3, 7).** Ajuste por tienda. Con pantalla o híbrida: los platos `ready` se entregan; si alguno está pendiente o en preparación, no se despacha y se dice cuál.
- **S4 · Cocina física (8, 10).** «Despachar» habilitado con platos sin entregar. Al confirmar se entregan todos. Encendido de entrada en todas las tiendas con cocina física, actuales y nuevas. Un plato con la comanda cancelada sigue bloqueando con su mensaje.
- **S5 · Todo o nada (7, 8).** Entregar platos, crear la remisión y marcarla entregada es una sola operación del servidor, con reintento seguro. Si algo falla (stock, dirección), no queda nada a medias. Inventario y recetas se descuentan una sola vez.
- **S6 · Método predeterminado (3, 6).** Preguntar siempre, Entrega completa, Remisión con ruta o Enviar a despacho. Solo se elige entre los métodos activos. De entrada: Preguntar siempre, igual que hoy.
- **S7 · Domiciliarios rápidos (4, 9).** Al despachar, un nombre nuevo se guarda solo en la tienda. En «¿Quién lleva el despacho?» salen como botones encima del campo, los más usados primero. Tocar uno llena el campo; «Despachar» confirma. Mayúsculas, tildes y espacios de más no crean otro nombre.
- **S8 · Gestión (5).** Configuración → Industria → Despachos → Domiciliarios rápidos → Gestionar: agregar, editar, unir y borrar. Los despachos anteriores conservan el nombre que tenían.

## Tareas

- **T1 (S7, S8):** tabla de nombres por tienda con nombre normalizado único, usos y último uso; endpoints con permiso y aislamiento por tienda; migración aditiva.
- **T2 (S3, S4, S5):** operación única de despacho en el servidor; las reglas de `canDispatchOrder` y `canSendFromList` reciben el modo de cocina y el ajuste. Quien no lo use conserva el bloqueo actual.
- **T3 (S1, S3, S4, S6):** ajustes nuevos con sus valores de entrada; las tiendas actuales conservan lo que tienen, salvo S4.
- **T4 (S1, S2):** un solo camino de impresión del tiquete en el POS, después de la factura; impresión al despachar en las tres pantallas.
- **T5 (S6, S7):** ventana de domiciliario con nombres rápidos y aviso de platos.
- **T6 (S8):** pantalla de configuración y gestión.

Web responsive, sin tocar `apps/mobile`. Mockups: aprobación junto con este plan.

## Pruebas que debe traer

- Física: despacha con platos en preparación, entrega todos, inventario una vez, imprime una vez.
- Pantalla e híbrida: todo listo despacha; uno pendiente bloquea y lo nombra; ajuste apagado se comporta como hoy.
- Fallo de stock a mitad: ningún plato, remisión ni orden cambia.
- Doble clic o reintento: una sola remisión.
- Impresión: las cuatro opciones con ticket POS y con factura electrónica aceptada, en contingencia, fallida y demorada.
- Nombres: «juan», «Juan » y «JUAN» son uno; otra tienda no los ve; unir y borrar no cambian remisiones viejas.

Gate: toca inventario y cobro, así que la revisión debe dar ≥90 sin BLOCKER ni MAJOR, con CI verde.

## Decisiones

- **D1 (9):** el nombre rápido solo llena el campo; se confirma con «Despachar».
- **D2 (11):** enlace «Gestionar» junto a los nombres en la ventana de despacho, visible solo con permiso de ajustes. Abre la misma lista de S8.
- **D3 (11):** PR a develop y unión con revisión ≥90 sin BLOCKER ni MAJOR y CI verde. Nada a main.
- **D4 (supuesto, avisado a Rafael):** en cocina física el tiquete al despachar queda encendido de entrada. El de la venta se conserva solo donde hoy está encendido, para no quitarle nada a nadie. Las demás tiendas conservan lo que tienen.
- **D5 · Remisión en borrador (Rafael, 30-dic, 23:17, textual).** Los platos se entregan y el tiquete sale al CONFIRMAR la remisión, nunca al guardarla en borrador.
  - Crear o guardar un borrador no entrega platos, no imprime y no cambia cocina. Anularlo no deja nada que devolver.
  - Confirmar entrega los platos según el ajuste y el modo de cocina, con las mismas reglas (pantalla: solo listos, y si falta uno, bloquea y lo nombra; física: todos; ajuste apagado: como hoy), todo o nada. Cubre todas las formas de confirmar: el detalle de la remisión, el listado, en lote y la creación ya confirmada.
  - El tiquete sale una vez, con el domiciliario o conductor y las cantidades de ESA remisión. Revisa que la orden no quede en un estado que diga enviada con platos aún en cocina; si el flujo actual marca la orden enviada al crear el borrador, traza la consecuencia y resuélvela de la forma menos invasiva, explicándola en el reporte.
- **D6 · Unir domiciliarios (Rafael, 30-dic, 23:17, textual).** «Unir» pide confirmación antes de actuar, con el diálogo de confirmación que ya usa el repo y un texto corto que diga cuál nombre queda.

## Registro

- **Backend (T1, T2, servidor de T3):** `bd7cc059ee`, `5994a02f78`, `f288b2e263`, `83dd051274`.
- **T4, tiquete:** `0f7abfc880` (servicio), `c1fe00feff` (POS), `318f3f3148` (detalle de la orden).
- **T5, ventana y entrega única:** `0b33d28686`, `8be20ef18e`.
- **T3 y T6, ajustes y gestión:** `a1d95dafa5`.
- **Decisión de implementación:** en envíos manda `dispatch.ticket_print`. Formatos de impresión muestra lo que rige y enlaza al ajuste. Sin elección, la venta sigue como estaba.
- **Decisión de implementación:** el POS reserva el tiquete y la confirmación lo libera al terminar el ticket o la factura. Si nadie lo libera, sale solo a los 60 s.
- **Revisión 1, tiquete al despachar:** pide el documento `<orden>:note:<remisión>`, así dice el domiciliario y las cantidades de esa remisión. Con la orden sola sigue saliendo el último despacho confirmado.
- **Revisión 1, finalizar:** omite el tiquete solo si el de ese despacho ya salió en el equipo. «Enviar a despacho» no imprime, así que ahí sale al finalizar, como antes.
- **D5, borrador:** guardar en borrador solo guarda. Al confirmar (detalle, listado, lote, planilla o creación ya confirmada) se entregan los platos y se confirma la remisión en una sola transacción; después sale el tiquete.
- **D5, estado de la orden:** antes la pantalla marcaba la orden enviada aunque la remisión quedara en borrador. Ahora sigue como estaba y pasa a enviada al confirmar, si ya no queda nada por despachar.
- **D6, unir:** pide confirmación: «Juan P» se une a «Juan». Queda «Juan».
- **Verificación de D5:** un revisor independiente encontró que la vista previa de «Asignar a ruta» en lote rechazaba platos que la remisión sí entrega. Corregido: ambas usan la misma regla. También se recalcula lo despachado antes de marcar la orden enviada, y la reposición anexa no imprime tiquete.
- **Revisión 2, despacho parcial:** mientras queden unidades por remitir, la orden sigue en preparación y admite otra remisión. Un borrador no cuenta como salida. Si lo que faltaba se cancela, se reembolsa o se entrega a mano, la orden se pone al día. La que ya estaba enviada sigue su curso.
- **Revisión 2, tiquete:** «Enviar a despacho» y «Enviar» sin remisión imprimen con «Al despachar» y «Ambos». Salir de la pantalla no corta la impresión. Una remisión no usa el respaldo local, porque diría las cantidades de toda la orden: si falla, se ofrece «Reimprimir».
- **Revisión 2, permisos:** el detalle y el POS solo ofrecen los métodos que la persona puede usar, también el predeterminado.
- **Revisión 2, lote de mensajero:** una orden frenada por la cocina se aparta con su motivo y las demás salen en la ruta.
- **Revisión 2, consultas:** poner la orden al día no añade consultas al cancelar o entregar un producto: las remisiones se cuentan en la lectura de la orden que ya se hacía. El tope de QUI-1396 no cambia.
- **Revisión 3, inventario:** una línea repartida en varias remisiones descuenta en cada una solo lo suyo, y el apartado de lo que no salió sigue vivo. Si el resto se entrega al cerrar la orden, el cierre descuenta lo que falta. Repetir una entrega no resta dos veces. Si otra remisión ya entregada lleva lo que falta, el cierre se lo deja a ella. Anular una remisión libera su línea para volver a enviarla.
- **Revisión 3, estado:** una remisión creada ya confirmada pone la orden al día en el servidor, con la misma regla del borrador. La pantalla ya no la marca enviada: la relee y dice cómo quedó. También aplica al lote.
- **Revisión 3, «Enviar a despacho»:** confirma los borradores, remite lo que falta e imprime un tiquete por cada remisión. El repartidor toma todas las que siguen en la tienda. Mientras espera repartidor, o en una planilla sin despachar, cancelar un producto no marca la orden enviada.
- **Revisión 3, ajustes:** una tienda solo restaurante abre Despachos y los platos, sin el resto del módulo. Apagar y encender «Entregar los platos» no deja una elección.
- **Revisión 3, tiquete:** si no sale, siempre se ofrece «Reimprimir», salvo con el formato apagado. Lo ya impreso se recuerda por remisión.
- **Revisión 3, unir:** renombrar un domiciliario al nombre de otro ofrece unirlos.
- **Revisión 4, inventario:** lo que ya salió por el cierre de la orden cuenta como salido. Anular una remisión, después de cerrar, solo libera lo que ella llevaba, y volver a remitir no descuenta dos veces. Lo reembolsado después del cierre ya no cuenta como salido.
- **Revisión 4, «Enviar a despacho»:** es todo o nada. Publicar, confirmar los borradores y remitir lo que falta van en una sola transacción: si algo falla, no queda nada guardado y se puede reintentar. Un borrador al que le faltan seriales sigue en borrador.
- **Revisión 4, planilla en ruta:** agregar una parada a una planilla ya despachada pone la orden al día y avisa, igual que al despacharla. También cuando el repartidor toma el pedido.
- **Revisión 4, lote:** publicar o asignar en lote no marca enviada una orden que todavía espera repartidor.
- **Revisión 4, tiquete:** si la venta espera su factura, el tiquete sale después de ella, con el mismo tope de 60 s.
- **Revisión 4, planillas:** salir de la pantalla ya no corta la impresión al crear, agregar paradas o despachar.
- **Revisión 4, preguntar siempre:** tener permiso para un solo método no salta la pregunta.
- **Revisión 4, unir:** solo sugiere unir hacia el domiciliario con igual o más usos.
- **Revisión 5, entrega completa:** solo dice que la orden ya se entregó si todas sus remisiones salieron. Con una en borrador o confirmada, la nombra y no repite el aviso de entrega.
- **Revisión 5, reembolsos:** lo reembolsado ya no se remite, ni en «Entrega completa», ni en los asistentes, ni en lote. Un plato con unidades reembolsadas sale con las que quedan.
- **Revisión 5, inventario:** cerrar, anular, reembolsar y volver a remitir sí descuenta. Anular una remisión que no movió nada conserva la marca de lo que ya se había descontado por otro camino.
- **Revisión 5, estado:** un ítem libre no frena la orden. Una remisión confirmada en una planilla sin despachar no la marca enviada: lo hace la salida de la ruta.
- **Revisión 5, tiquete:** espera la factura que el cajero ya pidió. Finalizar no lo repite si la remisión salió desde otro equipo. La ventana no lo promete con el formato apagado.
- **Revisión 5, ajustes:** guardar General no pisa lo elegido en Industria. Apagar ahí el método predeterminado lo olvida.
- **Revisión 6, estado:** con otra remisión todavía en la tienda (borrador, planilla sin despachar o esperando repartidor), la orden sigue en preparación por cualquier camino: salida de la ruta, entrega, anulación o cancelación. Si esa remisión se anula, lo suyo se puede volver a remitir.
- **Revisión 6, Repartos:** al iniciar el recorrido, o al tomar un pedido, el servidor manda a la impresora de la tienda el tiquete de cada remisión que se confirma. La app de Repartos no puede leer órdenes ni imprimir. Si el tiquete no sale (tienda sin Vendix Print o falla), dice de qué orden falta y se imprime en la tienda.
- **Revisión 6, textos y avisos:** con todo remitido y la ruta sin salir, dice «La orden queda enviada cuando salga la ruta». El aviso de platos no cuenta lo reembolsado. Un nombre corto que casi no se usa sugiere unirse al largo, si es el único que empieza así.
- **Revisión 7, inventario:** reembolsar o cancelar unidades que nunca salieron solo suelta su apartado; dañadas en un reembolso, se dan de baja. Entre lo que salió con la remisión y lo que sigue en la tienda, primero cuenta lo que sigue en la tienda.
- **Revisión 7, estado:** si se anula una de varias remisiones y queda algo por remitir, la orden enviada vuelve a preparación. Con unidades en la tienda no se cierra sola. Esto cambia lo dicho en la revisión 2 sobre la que ya estaba enviada. Eliminar un borrador también la pone al día.
- **Revisión 7, ítem libre:** no va en la remisión ni frena el despacho.
- **Revisión 7, tiquete:** «Ver detalle» en el POS imprime primero el ticket. Un pedido web cobrado desde el detalle saca el tiquete con «Al vender».
- **Revisión 8, inventario:** con una remisión anulada, el cierre descuenta solo lo que conserva el cliente. Lo reembolsado que nunca salió no se descuenta; lo que volvió dos veces (por el reembolso y por la anulación), sí. Cancelar unidades después del cierre también resta de lo que sigue afuera.
- **Revisión 8, asistente de IA:** crear una remisión confirmada sigue la misma regla de platos que «Despachar» y el lote. Eliminar un borrador desde ahí también pone la orden al día.
- **Revisión 8, tiquete:** el automático de una remisión entra una sola vez en la cola, aunque lo pidan dos equipos. Si en Repartos falla antes de la cola, se avisa.
- **Revisión 8, ajustes:** Industria guarda de Despachos solo lo que cambió.
- **Revisión 9, inventario:** lo que lleva otra remisión pendiente no cuenta como «nunca salió»: devolver algo ya entregado lo reingresa. Lo que volvió se resta de lo que sigue afuera, así que anular después la remisión pendiente no reingresa de más y el cierre descuenta lo que falta.
- **Revisión 9, tiquete:** con «Al vender», un envío guardado en el POS saca su tiquete al cobrarlo desde el detalle. El de cada venta sale una vez, también si se reimprimió tras un fallo. Sin Vendix Print, otro equipo no puede saber si ya salió.
- **Revisión 9, asistente de IA:** al confirmar remisiones manda el tiquete a la impresora de la tienda. Si no puede, dice de qué órdenes falta.
- **Revisión 9, ajustes y avisos:** volver a la opción inicial del tiquete quita la elección. El bloqueo por cocina nombra el plato. Una planilla no confirma las paradas liberadas.
- **Revisión 10, inventario:** lo entregado que el cliente devolvió ya no cuenta como remitido. Si se anula la otra remisión, lo suyo se puede volver a remitir completo y la orden no se cierra antes. Aplica a pendientes, validación, estado, lotes y asistentes.
- **Revisión 10, combos:** al reembolsar completa una orden con combos y sin remisiones por entregar, se suelta lo apartado de lo que nunca salió.
- **Revisión 10, tiquete:** «Procesar orden completa» imprime según el ajuste. Con «Al vender», confirmar contra entrega un envío guardado saca su tiquete; una transferencia por verificar, no. La propina no genera un segundo tiquete.
- **Revisión 10, Repartos y asistente de IA:** «Enviar orden» desde la IA manda el tiquete a la impresora de la tienda o dice que falta. Un borrador que no se pudo confirmar al tomarlo en ruta también se avisa. Tomar un pedido con la remisión anulada entrega los platos según el ajuste.
- **Revisión 10, unir:** si el domiciliario escrito se renombra o se une desde «Gestionar», el campo se actualiza o se vacía.
