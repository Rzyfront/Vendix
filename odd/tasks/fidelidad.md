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
- [ ] T3 Sellos por compra, anulaciones y devoluciones
- [ ] T4 Tarjeta del cliente y caja
- [ ] T5 Premios
- [ ] T6 Google Wallet, avisos y campañas

## Log
- 2026-12-29 · T1. Módulo `store/loyalty`, pantalla de superadministrador en Sistema › Tarjeta de fidelidad y 12 migraciones. Las columnas nuevas de cupones y campañas no salen en las respuestas de hoy: quien las necesite debe pedirlas.
- 2026-12-29 · Sin Apple Wallet no se crean las tablas de sus dispositivos; los datos del emisor quedan listos para agregarlo.
