# QUI-1197 · Subir el comprobante de un pago desde la orden y desde Pagos

Objetivo: la tienda sube, ve, descarga y reemplaza el comprobante de un pago registrado, desde el detalle de la orden y desde el detalle del pago en Pagos.
Rama: `feat/qui-1197-comprobante-pago` (desde `origin/develop`, PR a `develop`). Entrega: `single-pr`. Runner: Jest backend (`test:path`), Karma frontend (`ng test --include`), siempre bajo `heavy-lock.sh`.

## Historia de usuario

Como **cajero, administrador o dueño de una tienda en Vendix (panel, escritorio o celular/PWA)**, quiero **adjuntar el comprobante de un pago (archivo o foto con la cámara) desde el detalle de la orden y desde el detalle del pago en Pagos** para **tener la evidencia del pago guardada, poder verla, descargarla o cambiarla después sin perder el rastro de quién la subió y cuándo**.

Pasos en pantalla:
1. Panel → Órdenes → abrir una orden con pagos → sección Pagos → en un pago: «Subir comprobante» (archivo) o «Tomar foto» (cámara del celular).
2. Elegir una imagen (jpg, png, webp, heic) o PDF de hasta 10 MB → aparece «Comprobante guardado» y el botón «Ver comprobante».
3. «Ver comprobante» abre el visor con «Descargar»; «Reemplazar» permite subir otro.
4. Panel → Pagos → abrir un pago de una orden → sección Comprobante → mismas acciones.
5. Con el asistente de validación activo, si el archivo ya se usó en otro pago de la tienda, se ve el aviso «Este comprobante ya se usó en otro pago».

Criterios de aceptación (lo que se ve):
- Archivo de otro tipo (p. ej. `.exe` renombrado a `.jpg`) → «El archivo no es una imagen (JPG, PNG, WEBP, HEIC) ni un PDF.» y no se guarda nada.
- Archivo de más de 10 MB → «El comprobante supera los 10 MB…» y no se guarda nada.
- Tras reemplazar, el historial de la orden y el del pago en Pagos muestran «Comprobante reemplazado» con quién y cuándo; el anterior queda guardado.
- Un usuario de otra tienda recibe «No encontramos este pago» al intentar subir/ver.

## Specs

- **S1** Subir comprobante desde el detalle de la orden, «en cada pago registrado». Endpoint `POST /store/orders/:orderId/payments/:paymentId/receipt` (multipart `file`), permiso `store:orders:update`.
- **S2** Subir comprobante desde «el detalle del pago, dentro del módulo/sesión de Pagos». Endpoint `POST /store/payment-center/payments/:ref/receipt`, permiso `store:payments:validate`. Solo `order_payment:<id>`.
- **S3** «Dos opciones: subir un archivo (captura o PDF) o tomar una foto con la cámara (móvil web y la app/PWA: input con `capture`, sin tocar `apps/mobile`)».
- **S4** «Formatos: imagen (jpg, png, webp, heic) o PDF. Límite de tamaño razonable y validación en front y back (tipo real del archivo, no solo la extensión)». Límite 10 MB. Back: firma de bytes (`sniffBinaryMime` + HEIF nuevo). Front: misma firma leyendo los primeros bytes.
- **S5** «Debe poder verse, descargarse y reemplazarse después (reemplazar conserva rastro: quién, cuándo; el anterior no se borra a ciegas, decide y documenta)».
- **S6** «Este flujo usa el mismo almacenamiento (S3/servicio de archivos del repo), las mismas URLs firmadas y el mismo visor». Reutiliza `payments.receipt_s3_key`/`receipt_uploaded_at`, `S3PathHelper.buildReceiptPath`, `GET …/receipt-url`, `app-receipt-viewer` y el modal de la orden.
- **S7** «El comprobante que suba la tienda pasa por la misma validación/huella anti-duplicado (y la lectura con IA) cuando el asistente de validación esté activo en la tienda; si está apagado, solo se guarda».
- **S8** «Multi-tenant estricto: todo por `store_id`; un usuario solo ve/sube comprobantes de pagos de su tienda; permisos coherentes con los de pagos/órdenes».
- **S9** «Sin migraciones salvo imprescindible». No hay migración.

## Decisiones (conservadoras, sin preguntar)

- **D1 Sin migración.** `payments` ya tiene `receipt_s3_key`/`receipt_uploaded_at` (migración `20260524032646_payments_add_receipt`). El rastro va a `order_events` (append-only, `event_type` texto): `payment_receipt_uploaded` / `payment_receipt_replaced`, con actor (quién), `created_at` (cuándo) y payload `{content_type, size_bytes, sha256, file_name, previous_receipt_key, previous_uploaded_at}`. Lo leen la línea de tiempo de la orden y el historial del pago en Pagos.
- **D2 El anterior no se borra.** Al reemplazar, el objeto S3 anterior se conserva y su llave queda en el evento (`previous_receipt_key`) para recuperarlo. Solo se borra el objeto NUEVO si la escritura en BD falla con certeza (mismo patrón que `AccountService.uploadPaymentReceipt`).
- **D3 Concurrencia.** CAS sobre `receipt_s3_key` anterior; si otro usuario reemplazó entre tanto → 409 «El comprobante cambió mientras subías el tuyo. Recarga e inténtalo de nuevo.» y se borra el objeto recién subido.
- **D4 Estados.** Se permite en cualquier estado del pago salvo `cancelled` y `failed` (pago anulado). La tienda puede adjuntar evidencia también a pagos ya confirmados; queda auditado.
- **D5 Medio de pago.** La tienda puede adjuntar en cualquier medio (el pedido dice «en cada pago registrado"), a diferencia del cliente (solo transferencia/datáfono).
- **D6 Pagos por enlace (`payment_request`).** No se suben desde la tienda: su comprobante lo sube el cliente en el enlace. El endpoint de Pagos responde 400 claro y la UI no muestra el botón.
- **D7 Asistente.** Si `enabled`: huella del archivo (`PaymentReceiptReuseService.recordImage`) y chequeo inmediato de reutilización (`find`, sin IA ni costo); la respuesta trae el aviso. Si además `ai_enabled` y el pago está por validar: la lectura la hace el barrido existente (cada 2 min, misma ruta que el comprobante del cliente); no se encola aparte para no leer dos veces con llaves distintas (hallazgo ronda 1). Si el asistente está apagado: solo se guarda. Un fallo del asistente no deshace la subida (se registra en log).
- **D8 Tipo guardado.** El `Content-Type` y la extensión de la llave salen de la firma de bytes, no del nombre del cliente (la IA deduce el tipo por la extensión de la llave).
- **D9 HEIC.** Se acepta; los navegadores que no lo pintan muestran «Descargar» en el visor.
- **D10 Límite 10 MB.** Una foto de celular suele pesar 3-8 MB; 5 MB (límite del cliente) rechazaría fotos normales.
- **D11 Descarga.** `GET …/receipt-url` y el detalle de Pagos devuelven además `download_url`, firmada con `Content-Disposition: attachment` (opción ya existente `downloadName`).

## Tasks

| ID | Specs | Ruta | Estado | Commit |
|----|-------|------|--------|--------|
| T1 | S1 S2 S4 S5 S7 S8 S9 | inline | hecho (jest 26+4+4+19) | 005c9ad364, 59c326756e |
| T2 | S1 S3 S4 S5 S6 | inline | hecho (Karma 41/41 junto con T3) | 005c9ad364, 59c326756e |
| T3 | S2 S3 S4 S5 S6 | inline | hecho | 005c9ad364, 59c326756e |
| T4 | gate revisión ciega + PR | inline | ronda 1: 91, ronda 2: 91 (aprueba) | |

- T1 Backend: firma HEIF, `PaymentReceiptUploadService` + controlador, eventos de historial, descarga, specs.
- T2 Frontend orden: componente `app-payment-receipt-upload` (archivo + cámara), servicio, integración en detalle de orden, visor con Descargar, specs.
- T3 Frontend Pagos: integración en detalle del pago, descarga en `app-receipt-viewer`, etiquetas de historial, specs.

## Log

- **L1 (2026-12-09 02:41, Rafael):** Subir el comprobante de un pago desde: 1. el detalle de la orden, en cada pago registrado; 2. el detalle del pago, dentro del módulo/sesión de Pagos (QUI-1197). Dos opciones: subir un archivo (captura o PDF) o tomar una foto con la cámara (móvil web y la app/PWA: input con `capture`, sin tocar `apps/mobile`). Formatos: imagen (jpg, png, webp, heic) o PDF. Límite de tamaño razonable y validación en front y back (tipo real del archivo, no solo la extensión). Debe poder verse, descargarse y reemplazarse después (reemplazar conserva rastro: quién, cuándo; el anterior no se borra a ciegas, decide y documenta).
- **L2:** Exploración: `payments.receipt_s3_key` ya existe y lo usan cliente (cuenta/invitado), IA (F4) y huella (H9); el barrido de IA toma pagos pendientes con comprobante. `order_events` + `OrderHistoryService.record` dan el rastro sin migración. Visor `app-receipt-viewer` en Pagos y modal inline en la orden.
- **L3:** Ruta: todo inline (sin disparador de escritor; un explorador de solo lectura mapeó el frontend). Backend: `PaymentReceiptUploadService` + `PaymentReceiptUploadController` en `payment-validation` (reutiliza `PaymentMatchingService.getSettings/isPendingValidation`, `PaymentReceiptReuseService.recordImage/find`, `PaymentAiQueueService` + `jobIdFor`, `OrderHistoryService.record`, `S3PathHelper.buildReceiptPath`, `sniffBinaryMime`). Nuevo `sniffHeicMime` aditivo (no cambia `sniffBinaryMime`). `download_url` en `GET …/receipt-url` y en el detalle de Pagos.
- **L4:** Specs backend (ts-jest `isolatedModules`, la config por defecto se queda sin memoria tipando Prisma): upload.service 26/26, controller 4/4, file-signature 4/4, payment-center-query 19/19 (se actualizó la expectativa de `receipt` por el nuevo `download_url`).
- **L5:** Frontend: `app-payment-receipt-upload` (archivo + cámara `capture="environment"` en pantallas táctiles), `PaymentReceiptService`, `receipt-file.util` (firma de bytes), `app-receipt-viewer` con «Descargar», `contentType` y aviso HEIC; el modal de la orden ahora usa el mismo visor. Etiquetas de historial en orden y Pagos.
- **L6:** Karma (stub temporal de `grapesjs` para sass fuera del repo; `angular.json` restaurado): 41/41. Commit `005c9ad364`.
- **L7:** Revisión ciega ronda 1 (Opus): 91/100, sin BLOCKER/MAJOR. Se corrigen MINOR 1 (no encolar IA con llave distinta al barrido), MINOR 2 (admin sin permiso no ve el botón), NIT 5 (cargando en «Tomar foto») y NIT 7 (`download`). Quedan como mejora: ver archivos anteriores desde la pantalla (D2) y conservar el aviso de duplicado tras recargar (hay toast de 8 s).
- **L8:** Revisión ciega ronda 2 (Opus, proceso nuevo): 91/100, sin BLOCKER/MAJOR, APRUEBA. Mejoras registradas para después (no bloquean): confirmar al reemplazar en un pago ya validado; avisar «volvió a por validar» cuando un pago rechazado recibe comprobante; limpiar la huella del archivo reemplazado; texto explicativo en separe/reservas; «ver anterior» desde el historial; helper común para el nombre de descarga.
