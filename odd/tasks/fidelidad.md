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
- Una billetera se conecta implementando `PassPlatform` y agregándola a `PASS_PLATFORMS`. Hoy la lista está vacía y la cola no consulta la base.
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
- IVA e INC: la misma regla de los cupones (`coupon-line-discount.util`, `order-discount-tax.util`); se cambia ahí.

**Se reutiliza**: `platform_settings`, cupones, campañas, avisos y el patrón de `mcp/settings`.

**Permisos**
| | Ver | Entregar | Usar premio | Corregir sellos | Configurar |
|---|---|---|---|---|---|
| Dueño, administrador, gerente | ✓ | ✓ | ✓ | ✓ | ✓ |
| Supervisor | ✓ | ✓ | ✓ | ✓ | |
| Cajero, mesero | ✓ | ✓ | ✓ | | |
| Los demás | | | | | |

## Tasks
- [x] T1 Tablas, interruptores y permisos (`fidelidad-base`)
- [ ] T2 Configurar el programa (`fidelidad-config`)
- [x] T3a Cálculo de sellos y libro de movimientos (`fidelidad-reglas`)
- [x] T3b Avisos de venta, barrido y vencimientos que despiertan el cálculo (`fidelidad-sellos`)
- [ ] T4 Tarjeta del cliente y caja
- [x] T5a Usar el premio en caja, mesa y órdenes (`fidelidad-premio`)
- [ ] T5b Saldo a favor (`fidelidad-saldo`), pedidos en línea (`premio-linea`) y botón «Usar premio» (`fidelidad-caja`)
- [x] T6a Emisores, cola de pases y vigilancia de vencimiento (`fidelidad-emisores`)
- [ ] T6b Google Wallet, avisos y campañas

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
- 2026-12-29 · Pendiente en `fidelidad-config`: guardar la hora de la pausa (y del bloqueo de una tarjeta). Hoy una compra pagada antes de la pausa y evaluada después se queda sin sello, porque nadie sabe cuándo se pausó.
- 2026-12-29 · Por confirmar en `fidelidad-config`: pasar de «Termina» a «Empieza otra» no reabre las tarjetas ya completas. Si se deja así, la pantalla debe avisarlo.
- 2026-12-29 · T3b. Se conecta el cálculo a las ventas. Marcar «No llegó» o deshacerlo emite `payment_validation.collected_changed`; el dinero no se mueve.
- 2026-12-29 · T3b. El barrido mira también abonos de Cartera, separados y verificaciones, no solo pagos y devoluciones. No mira lo anterior a la entrada de la sede al programa.
- 2026-12-29 · T3b. El descuadre entre avance y libro ya abre un incidente (`loyalty_ledger`).
- 2026-12-29 · Pendiente en `fidelidad-activar`: al inscribirse desde el enlace de una compra ya pagada, llamar a `LoyaltyEvaluatorService.wake` con esa compra. Ni los avisos de venta ni el barrido ven una inscripción.
- 2026-12-30 · T3b, corrección 1. Anular el pago, corregir el cliente y cobrar de nuevo dejaba el sello en la tarjeta del primero, y `preview` mostraba sus premios al segundo. La salida del hotel anota `customer_changed` al facturar a una empresa: el sello es del huésped que pagó.
- 2026-12-30 · T5a. Sin migraciones. La pantalla de caja pide el código con `POST store/loyalty/rewards/:id/prepare` y lo manda como cualquier cupón.
- 2026-12-30 · T5a, corrección 1. Una orden entregada, con el premio devuelto y un pago anulado, lo volvía a gastar al cobrarse. La mesa avisa también si pierde el premio al agregar productos. Un borrador abandonado sigue reteniendo el premio hasta que se cancele.
- 2026-12-30 · T5a, corrección 2. Modificar en la caja una orden creada no dejaba quitar ni cambiar el premio: soltarlo ya ponía en 0 el contador y el editor quería restarlo otra vez. En la mesa, cambiar o quitar el cliente devuelve el premio a su dueño y lo avisa; una cuenta dividida no se toca.
- 2026-12-30 · T5a, corrección 3. Cancelar el producto del premio desde el detalle o cocina devolvía el premio y dejaba su descuento. Ahora los totales se corrigen en la misma transacción (`recalcOrderTotalsAfterItemCancelInTx`): fuera de una mesa quedan solo los descuentos de los demás productos; en una mesa abierta se recotiza. El código en minúsculas sirve al modificar y al cobrar, y el barrido vuelve a mirar la orden con ella bloqueada.
- 2026-12-30 · Por decidir: fuera de una mesa, un premio de porcentaje o de valor conserva su descuento completo al cancelar un producto, igual que un cupón de hoy.
- 2026-12-30 · Límites conocidos: devolver solo algunas unidades de la línea del premio no lo devuelve; una línea con descuento no deja cancelar solo unas unidades sin entregar; con lista de precios menor al catálogo, un adicional puede quedar cubierto hasta el precio de catálogo.
- 2026-12-30 · Encontrado, sin tocar: 20 cobros a la vez en un mismo proceso agotan las 20 conexiones a la base (`DATABASE_POOL_MAX`) y todos fallan a los 20 segundos, con premio o sin él.
