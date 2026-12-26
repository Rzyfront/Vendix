# Devolver dinero sin producto: deuda o descuento (QUI-1397)

## Specs

**Historia.** Como dueño o cajero, quiero elegir qué pasa con el pedido cuando devuelvo dinero
sin que el cliente devuelva el producto, para que no quede debiendo una plata que le perdoné.

**Pasos.** Orden pagada de $100.000 → «Devolver solo dinero» → $20.000 → medio y motivo → elegir → confirmar.

**Criterios.**
- «El cliente lo sigue debiendo»: total $100.000, pagado $80.000, saldo $20.000.
- «Dejarlo como descuento»: total $80.000, pagado $80.000, saldo $0.
- No se confirma sin elegir. Antes de confirmar se ven total, pagado y saldo.
- Una devolución que dejó deuda se puede marcar después como descuento: motivo, quién y cuándo.
- Quien llame sin elegir conserva lo de hoy.

**Notas técnicas.**
- Una sola regla en el servidor: `orders/shared/returned-money.util.ts`. Toda devolución sin
  productos se completa igual que hoy (queda debiendo, regla de saldo de #2161) y, si es
  descuento, en la misma transacción baja el total. Marcar después usa el mismo paso.
- El descuento sigue el contrato de descuentos vigente (base por línea e impuesto recalculado).
- `refundedOnCancelledLines` («lo que ya salió del total») incluye esos descuentos: así ningún
  lector resta la misma plata dos veces.
- Sin opción guardada (`order_effect` en NULL) nada cambia.

## Tasks

- [x] Migración aditiva y regla compartida
- [x] Pasarela, cierre manual y devolución de solo dinero desde la orden
- [x] Marcar después como descuento
- [x] Contabilidad, reportes, nota crédito
- [x] Vex
- [x] Pantalla y capturas

## Log

- 2026-12-25: regla compartida, endpoints `refund/money` y `refunds/:id/discount`, contabilidad,
  reportes, caja, nota crédito, Vex y pantalla. Migraciones `20270605120000` y `20270605120100`.
- Un cobro parcial que no guardó su porción de venta puede dejar unos centavos (hasta 5) de
  redondeo entre cuentas; el dinero y el total cuadran exactos.
- 2026-12-25: «Ganancias» reconoce costo e IVA por avance acumulado de lo pagado, así los días no
  suman más del 100 %. Cancelar un producto se lleva su parte del descuento por devolución.
- 2026-12-25: un pago después de un descuento, con propina o envío, asienta lo que de verdad falta: se
  reproduce lo que asentó cada cobro sobre el pedido antes de rebajarlo (`saleAfterDiscounts`).
  Cartera respeta el acuerdo de pago y no da por vencido lo que vence hoy.
- 2026-12-25: si se pierde la respuesta y lo pagado cambió, la ventana avisa y pide elegir otra vez. Un
  pago devuelto entero no impide devolver los demás. Cartera y Vex muestran lo devuelto de cada abono.
- 2026-12-25: a crédito, devolver parte de la cuota inicial suma lo que se vuelve a deber a la primera
  cuota sin pagar; antes las cuotas pedían menos que Cartera. Lo mismo con un pago anterior a la cuenta
  por cobrar (hotel con el saldo a crédito): ahora la cuenta sube igual que el pedido.
- 2026-12-25: después de un descuento, lo que falta por devolver de un producto se reparte entre las
  unidades que quedan, con impuesto o sin él; antes, sin impuesto se rechazaba la devolución. La ventana
  avisa si el saldo no entró a la billetera, si la salida no está en la caja, o si el descuento ya no cabía.
- 2026-12-26: a crédito, devolver una parte de un pago en línea que entró con sobrante ya no arrastra ese
  sobrante. Antes contabilidad no volvía a subir la cartera y el descuento no bajaba el total, también
  al devolver en efectivo o por transferencia. El sobrante sigue aparte, a favor del cliente.
