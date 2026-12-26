# Documento soporte completo en las tiendas (QUI-1382)

## Historia de usuario

Como dueño o administrador de una tienda, quiero configurar, crear, enviar, corregir, ajustar y descargar
documentos soporte con lo mismo que ya tiene Super Admin, para soportar mis compras a quienes no facturan
sin salir de Vendix ni rehacer cuentas a mano.

## Comparación Super Admin / tienda (leída en el código)

| Función | Super Admin | Tienda antes | Resultado |
| --- | --- | --- | --- |
| Datos completos del proveedor | Se escriben en el documento y se valida qué falta | Viven en la ficha; el alta manual solo pedía el documento | **Se agrega**: lista de lo que falta y botón para completar la ficha |
| Retenciones con concepto y tarifa | Conceptos, con base y tarifa guardadas | Un monto libre que solo tocaba la cuenta por pagar | **Se agrega**: conceptos de la tienda; el mismo valor va a cuenta por pagar, asiento y declaración |
| Cuenta contable del gasto | Obligatoria, validada contra el plan de cuentas | La línea la guarda, pero no se pedía ni se usaba en el asiento | **Se agrega**: opcional; vacía usa la cuenta de siempre |
| Adjuntar el soporte del proveedor | PDF en almacenamiento privado, enlace temporal | No existía | **Se agrega** |
| Forma y medio de pago | Ambos | Forma solo desde orden de compra; medio en ninguna pantalla | **Se agrega** al alta manual |
| Transmisión automática o manual | Configurable | Manual desde el alta; inmediata desde orden de compra | **Se agrega** el ajuste, apagado; la orden de compra no cambia |
| Motivo del rechazo | Sí | Sí | **Ya estaba** |
| Corregir y reenviar con el mismo número | Sí | El servidor lo permitía; la pantalla no | **Se agrega** |
| PDF del documento | Sí | Sí | **Ya estaba** |
| PDF de la nota de ajuste | No aplica (QUI-1381) | No | **Se agrega** |
| Estado «en proceso» | «Por confirmar» | Quedaba como rechazado | **Se agrega**, con consulta antes de reenviar |
| Aviso de declaración cerrada | Sí | No | **Se agrega** al crear la nota de ajuste |
| Nota de ajuste | En QUI-1381 | Existía, pero sumaba gasto y deuda en vez de restar | **Se corrige** para las nuevas |
| Evitar doble envío | Sí | Sí, reserva única de la transmisión | **Ya estaba** |
| Crear desde orden de compra | No aplica | Sí, con un monto retenido escrito a mano | **Ya estaba**; la retención ahora se elige por concepto, como en el alta manual |
| Permisos y separación entre tiendas | Solo plataforma | `invoicing:*` y consultas por tienda | **Ya estaba**; lo nuevo usa lo mismo |
| Proveedor del exterior y otras monedas | Tiene campos de moneda | No | **No aplica**: solo pesos colombianos (T53) |
| Aprobación y pago del gasto | Flujo propio de plataforma | Cuentas por pagar | **No aplica**: la tienda ya paga desde cuentas por pagar |

## Tasks

- [x] T1 Servidor: retenciones declaradas, cuenta del gasto, adjunto, faltantes del proveedor
- [x] T2 Servidor: «en proceso», corregir, nota de ajuste que resta, PDF de la nota, aviso de declaración
- [x] T3 Pantallas: alta, detalle, corrección, ajuste
- [x] T4 Specs, PR y reporte

## Log

- 2026-12-24: servidor, pantallas y specs terminados. develop unido sin conflictos (#2152, QUI-1377).
- La primera pasada de specs encontró que el reenvío guardaba los datos del proveedor antes de comprobar el plazo de 48 h. Ahora solo los guarda si el reenvío sigue.
- Specs del servidor del cambio: 23 archivos, 535 pruebas en verde. Tipos del módulo de facturación en verde. Las pruebas y la compilación de pantalla las corre GitHub.
- Revisión r1 (corrección 1): la nota baja la cuenta por pagar según cómo nació; la orden de compra usa conceptos de retención; «Corregir» conserva todos los impuestos de cada línea y permite quitar el IVA; un reenvío sin respuesta se consulta a la DIAN antes de corregir; el tope entre notas se repite al enviar; corregir y reenviar a la vez no se cruzan.
- Revisión r2 (corrección 2): «Corregir» respeta el precio con impuesto incluido y el precio por varias unidades; un pago relee el saldo con la cuenta bloqueada y no pierde una nota simultánea; la orden de compra avisa de cédula y PPT; de contado, la fecha de pago acompaña a la de emisión; un rechazo que llega al consultar también avisa; el tope entre notas dice cuál está pendiente. La retención no viaja a la DIAN: se corrigen los textos.
- Revisión r3 (corrección 3): el tope entre notas también mira el IVA y el valor antes de impuestos; la nota baja la cuenta por pagar con la fila bloqueada, sin reintentos que se agoten; la pantalla dice que el saldo a favor se cobra o cruza a mano; un rechazado de un mes cerrado se corrige con la fecha nueva; el que nació de una orden no cambia de proveedor; la nota que completa la compra devuelve los centavos de retención que falten.
- Revisión r4 (corrección final): la nota ofrece los impuestos de la compra (INC 8 %), también con el original escrito a mano; corregir conserva la unidad y la tarifa 0 %; un reintento sobre un «En proceso» solo consulta a la DIAN, nunca reenvía, y se cierra con la respuesta.
- Abierto: un «En proceso» que nunca entró a la cola de reintentos, o que agotó sus consultas, espera a que alguien pulse «Consultar estado»; las cuotas programadas no bajan con la nota; una nota no puede repartir una línea con dos impuestos a la vez.
- Abierto: un reenvío cortado a la mitad puede bloquear «Corregir» (r2 m6). Dejar corregir sin saber si la DIAN recibió ese envío podría aceptar dos versiones con el mismo número; hace falta guardar la llave antes de transmitir.
- Revisión r5 (corrección 5): solo el IVA va a descontable y el INC suma al gasto; una nota sobre una deuda castigada revierte el ingreso del castigo y la cuenta sigue castigada; el reintento automático de un rechazado solo pregunta, con tope; «Crear» espera a saber si el documento se envía; «No recibido» sale en amarillo en la lista.
