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
- [x] T6a Emisores, cola de pases y vigilancia de vencimiento (`fidelidad-emisores`)
- [ ] T6b Google Wallet, avisos y campañas

## Log
- 2026-12-29 · T1. Módulo `store/loyalty`, pantalla de superadministrador en Sistema › Tarjeta de fidelidad y 12 migraciones. Las columnas nuevas de cupones y campañas no salen en las respuestas de hoy: quien las necesite debe pedirlas.
- 2026-12-29 · Sin Apple Wallet no se crean las tablas de sus dispositivos; los datos del emisor quedan listos para agregarlo.
- 2026-12-29 · T6a. Sin migraciones. Las claves de Google no traen fecha en el archivo: si se les puso una, se escribe en la pantalla. `fidelidad-google` debe implementar `PassPlatform` (respetando `signal`) y lanzar `PassIssuerRevokedError` cuando Google rechace la clave.
- 2026-12-29 · T6a, corrección 1. Telegram repetía el aviso cada día y daba por resuelto lo que seguía mal; además tapaba la fecha. Probado con el bot real durante 75 días simulados.
- 2026-12-29 · T6a, corrección 2. Una falla larga abría ticket y correo cada 7 días, y una que volvía no avisaba por Telegram (`PlatformIncidentService.recover`). Un emisor «Probado» que falla vuelve a «Sin probar», y corregir el ID de uno activo borra el error anterior.
