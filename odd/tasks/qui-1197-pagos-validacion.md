# QUI-1197 · Módulo Pagos + Asistente de validación — PR1 (base de datos, bandeja de avisos y conciliación única)

Objetivo: backend + migración + plan del módulo Pagos y del asistente de validación (PR1 de varios). Rama `feat/qui-1197-pagos-base` desde `origin/develop`. Entrega `single-pr` (lo pide el brief: un PR a develop sin merge). Runner: Jest de `apps/backend` con `jest.isolated.config.js`, una ruta por invocación vía `heavy-lock.sh`.

## Historia de usuario

Como dueño o administrador de una tienda en el admin de Vendix (`https://<tienda>.vendix.com/admin`), quiero ver todos los pagos que me hacen mis clientes en un solo lugar, validar o rechazar las transferencias pendientes con los mismos efectos que hoy tiene confirmar desde la orden, y que los avisos de mi banco que reenvío a un correo de Vendix se lean y se crucen con el pago correcto una sola vez, para confirmar transferencias rápido y sin caer en comprobantes falsos ni usar dos veces el mismo pago.

Pasos de una persona (cuando llegue la UI del PR2; en este PR se prueban por API):
1. Entra a Pagos y ve el listado unificado (órdenes, anticipos, separe, reservas) con filtros y tarjetas de resumen.
2. Abre «Por validar»: ve primero las transferencias más antiguas pendientes.
3. Abre un pago: ve sus datos, el origen enlazado, su historial y los avisos del banco candidatos con puntaje y explicación.
4. Pulsa Validar (con o sin aviso): la orden avanza como si la hubiera confirmado desde la orden.
5. Pulsa Rechazar con un motivo: la orden sigue «pendiente de pago», el cliente recibe el aviso y el historial muestra el motivo.
6. En la bandeja de avisos ve cada aviso con su estado; enlaza a mano uno sin asignar. Si intenta usar un aviso ya usado, ve con qué pago se usó.
7. En la configuración del asistente (todo apagado por defecto) activa el correo, copia su dirección única, ve el código de confirmación de Gmail y el estado de la conexión.

Criterios observables de este PR (por API): ver S1-S12.

## Specs

Citas literales del brief del PR (`BRIEF-PR1.md`) y del ticket (`ticket-pagos.md`), sin reescribir.

- **S1 · Modelos y migración aditiva.** «avisos bancarios (banco, valor, fecha/hora, cuenta destino, pagador, referencia, estado: asignado/sin asignar/no confiable/descartado, hash del correo, firma verificada), config del asistente por tienda (interruptores apagados por defecto, ventana, tolerancia, modo, umbral, tope, correo opaco, remitente autorizado, cuentas de destino), consumo de IA del asistente, y tabla de usos de aviso (un aviso concilia **una sola vez**, con restricción única en base).» Migración aditiva e idempotente (skill `vendix-prisma-migrations`), sin mutar filas existentes salvo `INSERT ... ON CONFLICT DO NOTHING` de permisos.
- **S2 · Recepción de avisos.** «por el buzón de correo por tienda ya existente: detectar remitente autorizado, verificar DKIM/ARC cuando exista, descartar lo que no sea aviso bancario, guardar el original (máx. 90 días) y clasificar no confiable cuando no venga firmado. Reusa el patrón existente; no dupliques el buzón.» Ticket 17: «Para Gmail, Vendix **detecta el correo de confirmación de reenvío y muestra el código** en pantalla.» Ticket 21: «Avisos que no lleguen desde ahí, o que no vengan firmados por el banco, se muestran como **no confiables** y nunca validan solos.» Ticket 30: «Los correos que no sean avisos bancarios se descartan sin procesarse. El correo original se guarda máximo 90 días.»
- **S3 · Parser Bancolombia.** «con tests de formatos reales y de formato desconocido (queda para IA después, marcado como sugerencia).»
- **S4 · Conciliación.** «candidato único por valor/ventana/cuenta; al validar, usa el confirmador existente; un aviso no puede usarse dos veces (409 con el pago donde se usó).» Ticket 14: «Si se intenta usar de nuevo, se bloquea y se muestra con qué pago se usó.» Ticket 22 (defaults): «de 10 minutos antes a 72 horas después de registrado el pago; para POS, ±15 minutos» y «tolerancia de valor (por defecto 0; máximo configurable ±$100 o 0,5 %)». Ticket 31-33: pesos y bandas del puntaje con explicación en una línea; «Un pago puede tener varios candidatos; se muestran todos ordenados.»
- **S5 · API.** «listado unificado de pagos (filtros del ticket), detalle con historial, cola «Por validar», bandeja de avisos con enlace manual, y endpoints de configuración del asistente (aunque la UI venga en otro PR).» Filtros del ticket 6: «rango de fechas, estado, estado de validación, método, cuenta de destino, origen, canal (POS, tienda en línea…), con/sin comprobante, rango de valor. Búsqueda por cliente, número de orden, referencia o valor. Orden por fecha o valor. Paginación.» Ticket 5: «total recibido en el periodo, pendientes por validar (cantidad y valor), validados hoy, rechazados.» Ticket 10: «primero los más antiguos».
- **S6 · Permisos nuevos.** «ver pagos y validar pagos; migración/seed si aplica.» Ticket 1: «no depende del permiso de configuración».
- **S7 · Rechazo de pagos de órdenes.** «(hoy no existe): la orden vuelve a pendiente de pago, aviso según notificaciones y stock según la regla actual.» Ticket 8: «Rechazar (con motivo obligatorio)».
- **S8 · Validar = mismos efectos.** Brief: «No reimplementes efectos de pago: reutiliza el confirmador existente (`confirmPayment` y sus servicios).» Ticket 8: «Validar produce exactamente los mismos efectos que hoy confirmar el pago desde la orden».
- **S9 · IA apagada.** «Todo uso de IA descuenta del saldo del plan (ai-pool); sin saldo, sin IA y avisa. En este PR la IA va **apagada** (solo el hueco y el contrato).»
- **S10 · Asistente apagado por defecto.** Ticket 15: «Apagado: el módulo Pagos funciona igual, con validación manual.» Criterio: «Con el asistente apagado (por defecto) no cambia nada para las tiendas actuales.»
- **S11 · Auditoría.** Criterio: «Toda validación, rechazo, reversión y cambio de configuración queda en la auditoría.»
- **S12 · Tests.** «Tests de lo anterior, uno a la vez.»

### Fuera de este PR (siguientes PR)
UI completa (menú, pestañas, guía Gmail/Outlook, tarjetas, export a Excel), clave de panel UI `payments` (exige copia byte a byte en el frontend), modo automático y «Revertir validación», IA (lectura de comprobante, avisos desconocidos, explicación), comprobantes reutilizados (hash/pHash), «Esperando banco» con vencimiento, notificaciones del asistente (QUI-1196), asignación de un aviso a un grupo de pagos o a cartera, BBVA/Davivienda.

## Decisiones tomadas (con su porqué)

- **D1 · Validar reutiliza `OrderFlowService.confirmPayment`.** Hoy rechaza pagos manuales pendientes salvo `source: 'webhook'` y confirma «el primer pendiente». Se le agregan dos opciones opcionales: `paymentId` (confirma ese pago exacto) y `manualValidation: true` (salta solo el guard `ORD_MANUAL_PAYMENT_REQUIRES_REGISTER_001`). El resto del flujo (transacción, historial, cupón, saldo, `payment.received` → contabilidad/cartera/notificación, venta POS, `order.status_changed`) es el mismo código. Sin las opciones, el comportamiento actual no cambia. Se descartó `flow/pay` porque exige caja abierta y crea el cobro del cajero, no confirma una transferencia ya hecha. Se descartó `source: 'webhook'` porque falsea la trazabilidad.
- **D2 · Anticipos (`payment_requests`) validan/rechazan con su servicio existente** (`PaymentRequestsService.confirm/reject`). Separe y reservas hoteleras salen en el listado, pero no entran a «Por validar»: no tienen confirmación manual pendiente.
- **D3 · Rechazo de pago de orden.** Solo sobre un pago manual pendiente de una orden en `pending_payment`. El pago sigue `pending` (como el reject de anticipos, que vuelve a `pending`), así el cliente puede subir otro comprobante; la orden queda en «pendiente de pago»; se registra `payment_rejected` en el historial de la orden con el motivo; se emite `payment.rejected` y el listener notifica al cliente por el canal de notificaciones de orden existente; el stock no se toca (regla actual: reservado hasta que el job de órdenes vencidas lo libere). El estado «rechazado» vive en el registro de validación; si el cliente sube un comprobante nuevo después del rechazo, el pago vuelve a «por validar» (se deriva de `receipt_uploaded_at > rejected_at`, sin tocar el flujo del cliente).
- **D4 · Estado de validación en tabla propia** (`payment_validation_records`, una fila por pago y origen, más `payment_validation_events` como historial). No se tocan las columnas de `payments` (tabla grande y compartida) ni sus enums.
- **D5 · Un aviso, un uso.** `bank_payment_notice_uses.notice_id` es UNIQUE y además `(store_id, source_type, source_id)` es UNIQUE: ni un aviso valida dos pagos ni un pago consume dos avisos. Al validar con aviso se reserva el uso primero (transacción con bloqueo de la fila del aviso); si la confirmación falla, se deshace la reserva. Un segundo intento responde 409 `PAYVAL_NOTICE_ALREADY_USED` con la referencia del pago donde se usó. La asignación a un grupo de pagos queda para otro PR.
- **D6 · Buzón: se reutiliza el consumidor SES/SQS existente** con el mismo patrón de prefijo que Flujos: direcciones `pagos-<hex32>@<dominio de recepción>`, receptor inyectado por token. No hay tabla de buzón nueva: la dirección opaca vive en la configuración del asistente (`local_part` único, rotable).
- **D7 · Firma.** No hay librería DKIM/ARC en el repo y no se agregan dependencias: se verifica DKIM (rsa-sha256, canonización simple/relaxed, clave por DNS) y ARC (sello del reenviador de confianza: Google/Microsoft, cadena `cv=pass` del último set y `ARC-Authentication-Results` con `dkim=pass` del dominio del banco) con `node:crypto`. Firmado y alineado con el dominio del banco + remitente autorizado → confiable; cualquier otra cosa → `untrusted` (se ve, nunca valida solo).
- **D8 · Descartar sin procesar.** Si el remitente (`From`) no es un dominio de banco admitido ni el correo de confirmación de Google, el aviso se guarda solo como `discarded` con el motivo y la fecha, sin remitente, asunto ni cuerpo.
- **D9 · Retención del original.** El MIME crudo queda en el bucket de recepción existente, que ya expira a los 30 días por ciclo de vida de S3 (≤ 90 días). El aviso guarda la llave y `raw_expires_at`; no se copia el correo a otro lugar.
- **D10 · Bancolombia sin muestras reales.** No hay plantillas públicas. El parser reconoce las variantes textuales conocidas (alerta «Transferencia recibida» / «Recibiste una transferencia», con valor, pagador, cuenta enmascarada, fecha y hora); los fixtures son reconstrucciones y quedan marcados como tales. Un formato no reconocido se guarda como `unrecognized` («sugerencia», sin valor) para la IA del siguiente PR. Pendiente: conseguir 5-10 correos reales antes de activar en producción.
- **D11 · Candidatos y puntaje.** Filtro duro: cuenta destino configurada (últimos 4 dígitos), ventana (por defecto 10 min antes y 72 h después del registro; POS ±15 min) y valor con tolerancia (por defecto 0; máx. $100 o 0,5 %). Pesos del ticket 31 y bandas del ticket 32; la explicación sale en una línea. Sin cuentas de destino configuradas no hay cruce (ticket 20).
- **D12 · Modo automático y IA rechazados en este PR.** La configuración solo acepta modo «Solo indicador» e IA apagada; pedir modo automático o IA responde 409 con un código explícito («disponible en una próxima versión»), en vez de guardar una opción que no hace nada. El contrato de IA (puerto + tabla de consumo + chequeo de `ai-pool`) queda definido sin implementación.
- **D13 · Permisos.** `store:payments:view` y `store:payments:validate` (nombres que no chocan con los filtros `includes('store:payments:read'|'store:payments:process')` del seed). Se otorgan por migración a los roles de sistema owner, admin y manager (los mismos que los reciben en el seed); supervisor y cajero no los reciben por defecto.
- **D14 · Panel UI `payments` en el PR de UI**, porque `module-industries.ts` debe copiarse byte a byte al frontend (spec de paridad).

## Tasks

| ID | S# | Ruta | Estado | Commit / evidencia |
|---|---|---|---|---|
| T1 | S1, S6, S10, S11 | inline (orquestador): schema + migración + scoping + permisos (migración y seed) + códigos de error + opciones de `confirmPayment` + esqueleto del módulo | pendiente | |
| T2 | S2, S3 | delegado (escritor A, paralelo): DKIM/ARC, parser Bancolombia, código Gmail, receptor `pagos-` y ruteo en el consumidor | pendiente | |
| T3 | S4, S7, S8, S11 | delegado (escritor B, paralelo): motor de candidatos y puntaje, validar/rechazar/enlazar/descartar, rechazo de orden y notificación | pendiente | |
| T4 | S5, S9, S10, S11 | delegado (escritor C, paralelo): listado unificado, detalle, cola, bandeja, configuración del asistente, contrato IA | pendiente | |
| T5 | todos | verificador independiente (alto riesgo: dinero, permisos, migración) + revisión ciega ≥95 | pendiente | |

Ruta: T2-T4 son tres unidades independientes con superficies disjuntas, cada una de varios archivos y más de 100 líneas (Writer trigger a, paralelo). T1 inline porque los tres dependen de él.

## Log

- L1 (2026-12-08, pedido original): ver el brief `QUI-1197 · PR1 — Base de datos, bandeja de avisos del banco y conciliación única` (alcance 1-8, reglas y entrega) citado en las Specs.
- L2 (2026-12-08): exploración. `confirmPayment` (order-flow.service.ts:4022) bloquea pagos manuales salvo webhook y no recibe `paymentId`; `flow/pay` confirma en sitio pero exige caja abierta. No existe rechazo de pago de orden. El consumidor SES (`document-email-sqs-consumer.service.ts:125-146`) ya rutea `flujos-` por token: punto de extensión. No hay librería DKIM. El job `payment-timeout-cleanup.job.ts` cancela órdenes online en `pending_payment` a las 2 h (regla actual de stock).
