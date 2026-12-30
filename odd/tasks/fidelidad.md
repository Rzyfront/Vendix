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

**Sellos** (`loyalty/rules/`, sin base de datos; `LoyaltyLedgerService`, único que escribe en el libro)
- No se suma «por evento»: se mira la venta, se calcula cuántos sellos le corresponden hoy y se escribe la diferencia. Repetirlo o cambiar el orden da lo mismo.
- La venta se lee con la tarjeta ya bloqueada. Orden de los bloqueos: orden → tarjeta → premio → saldo.
- La espera solo mira ventas anteriores; si una cambia, las siguientes se vuelven a medir en orden.
- Una venta conserva las reglas con que se midió (`loyalty_evaluations.version`; 0 = sin medir). La tarjeta empezada conserva las suyas hasta completarla.
- El cliente es el que estaba al pagar, según el historial de la orden.
- Un premio se anula solo si faltan sellos y nadie lo ha usado ni apartado. Si no, la tarjeta queda en negativo.
- Devolver una compra cuyos sellos ya vencieron no deja debiendo esos sellos. Vencen los más nuevos; los que ya gastó un premio sí se deben.
- A crédito, la base es lo que se pagó: ni la nota de lo no entregado, ni una cuota condonada, ni los intereses dan sellos.
- Con todas las sedes del programa apagadas, sellos y premios quedan guardados y no vencen.

**Cuándo se mide una venta** (`loyalty/evaluator/`)
- El cobro solo deja un aviso en la cola `loyalty-evaluate`; no espera ni falla por esto. La venta se mide aparte.
- Si el aviso se pierde, lo recoge un barrido cada 5 minutos (72 horas) y otro cada noche (90 días).
- De noche vencen los premios sin reclamar y las tarjetas sin uso. Un premio apartado no vence.
- Si el avance de una tarjeta no es la suma de su libro, Vendix recibe un aviso por negocio.
- `GET store/loyalty/orders/:id` y `POST store/loyalty/preview` solo leen.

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
- [ ] T5 Premios
- [ ] T6 Google Wallet, avisos y campañas

## Log
- 2026-12-29 · T1. Módulo `store/loyalty`, pantalla de superadministrador en Sistema › Tarjeta de fidelidad y 12 migraciones. Las columnas nuevas de cupones y campañas no salen en las respuestas de hoy: quien las necesite debe pedirlas.
- 2026-12-29 · Sin Apple Wallet no se crean las tablas de sus dispositivos; los datos del emisor quedan listos para agregarlo.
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
- 2026-12-29 · Pendiente en `fidelidad-premio`: marcar usado el premio al pagar y soltarlo al cancelar la orden. `preview` lista los premios disponibles sin mirar si aplican a esa venta.
- 2026-12-29 · Pendiente en `fidelidad-activar`: al inscribirse desde el enlace de una compra ya pagada, llamar a `LoyaltyEvaluatorService.wake` con esa compra. Ni los avisos de venta ni el barrido ven una inscripción.
