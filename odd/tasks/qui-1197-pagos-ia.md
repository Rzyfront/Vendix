# QUI-1197 · Fase 4 — IA opcional en la validación de pagos (visión del comprobante + modelo de decisión, con respaldos)

Objetivo: volver real el interruptor «Mejorar precisión con IA» del asistente de validación (hoy deshabilitado con «próximamente»). Rama `feat/qui-1197-pagos-ia` desde `origin/develop` (F1-F3 ya mergeadas: #1788, #1789, #1790). Entrega `single-pr` (la orquestadora abre el PR tras el gate). Runners: jest aislado del backend (`npx jest -c jest.isolated.config.js --runInBand <ruta>`, desde `apps/backend`) y karma de un spec en el frontend, siempre con `~/.openclaw/workspace/scripts/heavy-lock.sh run --`.

## Historia de usuario

Como dueño o administrador de una tienda en el admin de Vendix (`https://<tienda>.vendix.com/admin`, Pagos), quiero encender «Mejorar precisión con IA» para que Vendix lea el comprobante que subió el cliente, lo compare con el pago registrado y con el aviso de mi banco, y me diga en lenguaje simple si todo cuadra o si el comprobante parece falso o reutilizado, para validar transferencias con más confianza sin que la IA valide nada por su cuenta ni gaste mi saldo de IA dos veces.

Pasos en pantalla:
1. Pagos → **Asistente de validación**. Con el asistente encendido, el interruptor **Mejorar precisión con IA** ya no dice «próximamente». Está apagado. Debajo se ven el **saldo de IA** del plan y el **consumo del mes** del asistente, y el texto de privacidad dice qué lee la IA.
2. Lo enciende. Si el plan no tiene saldo, ve un aviso «Sin saldo de IA: el asistente sigue solo con reglas» y el botón **Mejorar plan**.
3. Un cliente paga por transferencia y sube su comprobante. A los pocos minutos, en Pagos → detalle del pago, la sección **Lectura del comprobante** muestra el estado (Pendiente, Leído, No leído o Sin saldo). Debajo hay una tabla de tres columnas, **Comprobante**, **Pago registrado** y **Aviso del banco**, para valor, fecha y hora, banco, pagador, referencia y cuenta destino. Cada fila se marca como coincide o difiere.
4. Ve el **veredicto**: Consistente, Inconsistente, Sospecha de fraude o Datos insuficientes. Lo acompañan la confianza (%) y un motivo corto. Si el comprobante ya se usó en otro pago, aparece una alerta roja con enlace a ese pago. Si es una transferencia programada o el modelo vio señales de edición, también aparece.
5. En los candidatos del banco, el puntaje suma o resta por la IA, cada señal con su explicación: «comprobante coherente» +10, «referencia del comprobante coincide» +20, «señales de fraude» −30. Un comprobante reutilizado o programado pone la banda **Alerta**.
6. Pulsa **Volver a analizar**, lee «Se descontará otra vez de tu saldo de IA» y confirma. La sección vuelve a «Pendiente» y luego muestra el nuevo resultado.
7. Si un comprobante parece falso o está reutilizado, llega la notificación «Un comprobante parece falso» a la campana.
8. Con el interruptor apagado, nada de lo anterior aparece ni se cobra, y Pagos funciona exactamente igual que antes.

Criterios observables (verificación final, uno por uno):
- Con el interruptor apagado, el comportamiento no cambia: no hay jobs, no hay cobro, no hay sección de IA con datos y el puntaje es el mismo.
- La lectura va del modelo primario al de respaldo y, si los dos fallan, a solo reglas. Queda registrado qué camino se usó.
- El comprobante nunca valida solo: ni la IA ni el veredicto validan un pago, y la banda «Verificado» sigue exigiendo un aviso del banco confiable.
- Cada lectura y cada análisis descuentan **una vez** del saldo de IA. Los reintentos del job no cobran dos veces. «Volver a analizar» sí cobra de nuevo y pide confirmación.
- Un comprobante reutilizado sale en rojo.
- La UI del detalle y la de configuración funcionan en celular, con iconos del sistema, sin emojis y con estados de carga, vacío y error.

## Specs

Citas literales de `TICKET.md` (encargo pagos-ia, Rafael 8-dic 15:22) y de `TICKET-BASE.md`.

- **S1 · Pedido.** «Que los análisis de pagos se hagan con modelo de decisión y modelo de visión de respaldo. […] hay que usar modelo de visión para el comprobante y modelo de clasificación para validar que los datos sean verídicos del pago de la orden que se está evaluando.»
- **S2 · Visión.** «lee la imagen/PDF del comprobante que subió el cliente → valor, fecha y hora, banco, pagador, referencia/número de aprobación, cuenta destino, si es transferencia programada, y señales visuales de edición si el modelo las reporta. Reutilizar el lector de comprobantes con IA que ya existe (hoy en compras) y el motor de IA de Vendix (`ai_engine_applications` / `ai_engine_configs` […]). Crear las apps nuevas necesarias (p. ej. `payment_receipt_vision`, `payment_validation_classifier`, `payment_notice_extractor`) con su config por defecto y migración/seed idempotente.»
- **S3 · Decisión.** «recibe datos estructurados (pago registrado de la orden, datos del comprobante, aviso del banco candidato, historial de reutilización) y responde una clasificación cerrada con confianza, p. ej. CONSISTENTE / INCONSISTENTE / SOSPECHA_FRAUDE / DATOS_INSUFICIENTES, más motivo corto en lenguaje simple. Usar el camino «decisions» […] y como **respaldo** un LLM de chat con salida JSON validada. Si el modelo primario falla o no responde a tiempo → respaldo; si ambos fallan → el asistente sigue solo con reglas y lo registra.»
- **S4 · Respaldo de visión.** «si el modelo de visión primario falla, un segundo config de visión (respaldo) asignable; si ambos fallan, el comprobante queda «no leído» y nada se bloquea.»
- **S5 · Regla de oro.** «la IA solo aporta señales al puntaje explicable (punto 31: comprobante coherente +10, referencia igual +20, señales de fraude −30/alerta) y una explicación. **El comprobante por sí solo nunca valida un pago.** La IA nunca autovalida sin aviso del banco auténtico. Un aviso leído por IA (formato desconocido, punto 26) solo sugiere, nunca autovalida.»
- **S6 · Reutilizado (27).** «huella de la imagen (hash) + número/valor extraídos → alerta roja si ya se usó en otro pago.»
- **S7 · Saldo (28).** «cada lectura y cada análisis descuenta del saldo de IA de la tienda (ai-pool existente). Sin saldo → solo reglas, aviso en pantalla con opción de mejorar plan. La pantalla del asistente muestra saldo y consumo del mes del asistente.»
- **S8 · Interruptor.** «**Interruptor «Mejorar precisión con IA»** apagado por defecto; con él apagado no cambia NADA para nadie. Asíncrono (cola existente), nunca frena registrar ni validar un pago; reintentos acotados; idempotente (no cobrar dos veces el mismo análisis).»
- **S9 · UI.** «en el detalle del pago, sección «Lectura del comprobante» (datos extraídos vs. pago registrado vs. aviso del banco, con coincidencias/diferencias marcadas), veredicto del clasificador con confianza y explicación, estado (pendiente, leído, no leído, sin saldo), botón «Volver a analizar» (cobra de nuevo, con confirmación). En configuración: interruptor real, saldo/consumo, texto de privacidad actualizado. Notificación «comprobante parece falso» integrada al sistema de notificaciones existente (si el módulo de flujos QUI-1196 aún no está en develop, usar el mecanismo de notificaciones actual y dejar el enganche anotado).»
- **S10 · Auditoría.** «cada análisis (modelo/config usado, primario o respaldo, resultado, costo) queda trazado.»
- **S11 · Pruebas.** «unitarias del orquestador (primario/respaldo/ambos fallan/sin saldo/idempotencia), del cálculo de señales, del reutilizado, permisos y multi-tenant; specs de UI.»
- **S12 · Aviso desconocido (TICKET-BASE 26).** «si llega un aviso de un banco con un formato que Vendix no reconoce, la IA extrae los datos; esos avisos sirven para sugerir, nunca para autovalidar.»
- **S13 · Reglas del encargo.** «Alto riesgo (dinero): migraciones aditivas e idempotentes; con el interruptor apagado, cero cambios de comportamiento. Todo uso de IA descuenta del ai-pool de la tienda. Nunca loguear contenido sensible del comprobante completo.» «Iconos del sistema de iconos de Vendix, CERO emojis en la UI. Estados vacío, carga, error y vista en celular cuidados.»

## Inventario (lo que se reutiliza)

- **Motor de IA.** `AIEngineService.run(appKey, vars, messages, options)` (`ai-engine.service.ts:769`) ya resuelve la config primaria y su **respaldo** `ai_engine_applications.fallback_config_id` (`resolveFallbackTarget` :301, un intento de respaldo :841-860, el primario fallido queda en `ai_engine_logs`), aplica el gate del plan y del ai-pool (`runAiPoolGate` :3024) y cobra los tokens reales (`consumeAiPool` :3200). Ambas configs se asignan desde el panel de súper admin.
- **Visión.** El lector de compras `InvoiceScannerService.scanPaymentFromImage` (`purchase-orders/invoice-scanner.service.ts:1218`) se apoya en `AiExtractionService.extract` (`common/ai-ingest/extraction/ai-extraction.service.ts:210`, esquema estricto + ajv + 1 reparación) y en `DocumentPagesService.prepareForAi` (`common/ai-ingest/documents/document-pages.service.ts:218`, imagen o PDF → páginas). Se reutilizan esas dos piezas comunes con un esquema ampliado. No se inyecta el servicio de compras: no está exportado y su módulo arrastraría un ciclo.
- **Decisions.** Lo usan el clasificador de Vex (`vex-classifier.service.ts`: `DECISIONS_PATH`, `supportsDecisions`, `VEX_CLASSIFIER_ALLOWED_HOSTS`, `OPENROUTER_ORIGIN`) y el guardrail (`guardrail/agent-guardrail.service.ts:769` `callDecisions`, :745 `chargeDecisionsToPool`), con `resolveConfigApiKey` y `checkAiBaseUrl` (`ai-config-security.ts`).
- **ai-pool.** `AiPoolService.check/assertAvailable/consume(storeId, tokens, dedupId)/getStatus` (`subscriptions/services/ai-pool.service.ts:151-236`). `consume` deduplica por `dedupId`.
- **Colas.** BullMQ `registerQueue` y `WorkerHost` (patrón de `expenses/expense-scan.processor.ts`). Los procesos se reparten según `VENDIX_PROCESS_ROLE`.
- **Notificaciones.** `NotificationsService.createAndBroadcast(store_id, type, title, body, data)`, el enum `notification_type_enum` y `notification-catalog.ts`. QUI-1196 (flujos) **no** está en develop.
- **Pagos F1-F3.** `payment-validation/`: el puntaje puro `payment-scoring.ts` (el hueco «comprobante coherente» y «fraude» ya está anotado), el cruce `payment-matching.service.ts`, la configuración `payment-assistant-settings.service.ts` (hoy rechaza `ai_enabled=true` con `PAYVAL_AI_UNAVAILABLE`, D12), el contrato `PaymentAssistantAiPort` + `payment_assistant_ai_usage` (ledger de consumo con `dedup_id` único, D12) y el detalle `payment-center-query.service.ts`. Las decisiones vigentes son D1-D18, E1-E14 y G1-G5. En particular, el modo automático sigue deshabilitado (G1): no existe autovalidación.

## Decisiones tomadas

- **H1 · Visión = app `payment_receipt_vision` con primario y respaldo del motor.** Lee con `AiExtractionService.extract` (esquema `PAYMENT_RECEIPT_VISION_SCHEMA`: valor, moneda, fecha y hora, banco, pagador, referencia o aprobación, cuenta destino (últimos dígitos), `scheduled`, `edit_signals[]`, confianza) sobre las páginas de `prepareForAi` (imagen o PDF, máximo 2 páginas). Primario → respaldo lo hace `run()` con `config_id` → `fallback_config_id`, los dos asignables desde súper admin. El camino usado sale de `ai_engine_logs`: la fila del primario fallido queda con error y la respuesta trae el modelo que sirvió, que se guarda como `engine_path` (`primary` si el modelo es el de la config primaria, `fallback` si no). Si los dos fallan, la lectura queda `unread` y nada se bloquea.
- **H2 · Decisión = app `payment_validation_classifier` (decisions) con respaldo `payment_validation_classifier_chat` (LLM con JSON validado).** Primario: `POST {origin}/api/alpha/decisions` con `questions.q1 = { type: 'choice', instructions, criteria: { CONSISTENT, INCONSISTENT, FRAUD_SUSPECTED, INSUFFICIENT_DATA } }`, con timeout (`retry_config.timeout_ms`, por defecto 4 s, máximo 10 s). Respaldo: `run('payment_validation_classifier_chat')` con `responseSchema` estricto `{ verdict, confidence, reason }` y validación ajv. Si los dos fallan, el camino es `rules_only` y queda registrado. Son dos apps porque `run()` siempre empieza por la config primaria de la app. Con una sola app, el respaldo de chat repetiría la llamada al modelo de decisions. Así ambas configs siguen asignables desde el panel. El cliente de decisions queda como helper genérico en `ai-engine/decisions/decisions-choice.client.ts`. No se refactoriza Vex ni el guardrail: queda como seguimiento.
- **H3 · El motivo es explicable y no depende del modelo.** La comparación campo a campo (valor, fecha, referencia, cuenta y pagador contra el pago y contra el aviso) la hacen reglas puras. De ahí salen el «motivo corto» del veredicto de decisions, que solo devuelve opción y confianza, y la tabla de la UI. Con el respaldo de chat se usa su `reason` (máximo 200 caracteres) y, si falta, el de reglas.
- **H4 · Señales al puntaje (S5).** `scoreCandidate` recibe `ai?: { receipt_coherent, receipt_reference, fraud, reused, scheduled }` solo cuando el interruptor está encendido y hay una lectura `done`.
  - `receipt_coherent` (+10): el comprobante coincide con el aviso en valor exacto, en fecha (±1 día) y en cuenta si ambos la traen.
  - Referencia (+20): la referencia leída se usa como `receipt_reference` si el pago no tiene una escrita por el cliente, con la misma regla existente.
  - `fraud` (−30): veredicto `FRAUD_SUSPECTED`, o `edit_signals` no vacío con `INCONSISTENT`.
  - `reused` o `scheduled` → banda `alert`.
  - `bandFor` sigue exigiendo un aviso confiable y sin ambigüedad para `verified`. La IA nunca convierte un candidato en verificado sin aviso auténtico.
  - Cada señal aparece en la explicación de una línea.
  - Con el interruptor apagado, el cálculo es el mismo de hoy byte a byte (test de no regresión).
- **H5 · Cobro único (S7, S8).** El ledger `payment_assistant_ai_usage` (`dedup_id` único por tienda) y la tabla nueva de análisis (`dedup_key` única por tienda) se reclaman **antes** de llamar a la IA. Si un reintento encuentra la fila `done`, no llama. Al ai-pool se cobra con una llave estable: `run()` acepta la opción nueva `poolDedupId`, aditiva y solo del servidor, que reemplaza el id por llamada del cobro. Así el job reintentado y la llamada de reparación de ai-ingest cobran una vez por lectura. Decisions no pasa por `run()` y se cobra a mano con `consume(storeId, tokens, 'payval:<store>:<dedup>:decisions')`, igual que el guardrail. Sin la opción nueva, el motor cobra como hoy.
- **H6 · Sin saldo.** Antes de cada lectura o análisis, `aiPool.check(storeId)`. Si no está permitido, el análisis queda `no_balance` sin llamar a la IA ni cobrar: el asistente sigue solo con reglas. La UI muestra el aviso con «Mejorar plan». Si `run()` responde `AI_POOL_001` en carrera, el resultado es el mismo.
- **H7 · Asíncrono e idempotente (S8).**
  - Cola `payment-ai-analysis`: `jobId` = llave de deduplicación, 3 intentos, backoff exponencial y `removeOnComplete`/`removeOnFail` acotados.
  - Disparadores, todos con `enabled && ai_enabled`:
    1. Un barrido `@Cron` cada 2 minutos, en el rol worker. Toma las tiendas con IA encendida y encola, por tienda y como máximo 20 por pasada: (a) cada pago por validar con comprobante sin lectura para ese comprobante; (b) un análisis nuevo cuando aparece un aviso candidato distinto al último analizado, con un tope de 3 análisis automáticos por comprobante; (c) avisos `unrecognized` sin extracción mientras exista el original.
    2. «Volver a analizar» (manual, con confirmación).
  - Registrar, validar y rechazar no esperan nada de esto ni cambian de código.
- **H8 · Llaves de deduplicación.**
  - Lectura: `read:<source>:<id>:<sha256 del comprobante>`. Cambiar el archivo es una lectura nueva.
  - Análisis: `cls:<source>:<id>:<sha256>:<notice_id|none>`.
  - Aviso: `notice:<id>`.
  - Manual: `<llave>:manual:<nonce>`, que cobra de nuevo a propósito.
  - El hash se calcula con `S3Service.hashObject` (en streaming, sin IA ni costo).
- **H9 · Reutilizado (S6).** La tabla `payment_receipt_fingerprints` guarda tienda, origen, sha256, referencia normalizada y valor. Se escribe en cada lectura. Alerta roja si otro pago de la **misma tienda** tiene el mismo sha256 (`same_image`) o la misma referencia normalizada y el mismo valor (`same_reference_amount`, referencia de al menos 4 caracteres). Es una regla, no IA. Solo corre con el interruptor encendido. La alerta enlaza el otro pago.
- **H10 · Aviso desconocido (S12).** App de texto `payment_notice_extractor`. Para un aviso `unrecognized` cuyo original sigue en el bucket, se lee el texto del correo (sin adjuntos ni HTML crudo) y se extraen valor, fecha y hora, pagador, referencia y cuenta. Se guardan en el aviso con `parse_status = 'ai'`. El aviso conserva su estado de confianza. Con el interruptor encendido entra como candidato con la etiqueta «Leído con IA: solo sugerencia» y la banda tope `review` (nunca `verified`). Enlazarlo exige la misma confirmación que un aviso `partial`.
- **H11 · Notificación (S9).** Tipo nuevo `payment_receipt_suspicious` («Un comprobante parece falso»), grupo `payments`, por `createAndBroadcast`. Se envía una sola vez por análisis cuando el veredicto es `FRAUD_SUSPECTED`, hay reutilización o el comprobante es programado. QUI-1196 no está en develop: el enganche queda anotado en el listener para migrar a flujos.
- **H12 · Auditoría (S10).** La tabla `payment_ai_analyses` es el rastro: tipo, llave, estado, camino (`primary`, `fallback` o `rules_only`), app, modelo, tokens, costo USD, intentos, código de error y quién lo pidió (manual). Además, `AuditService.log('payment_assistant.ai_analysis_completed')` registra metadatos sin contenido del comprobante. Los logs nunca imprimen el texto ni la imagen del comprobante, solo ids y llaves.
- **H13 · Configuración.**
  - `ai_enabled=true` se acepta. Deja de existir `PAYVAL_AI_UNAVAILABLE` en el PATCH, pero el código de error se conserva. Si el asistente está apagado, la IA no hace nada.
  - `GET assistant/settings` devuelve `ai: { available: true, enabled }`.
  - Endpoint nuevo `GET assistant/ai-usage` (`store:payments:view`): saldo del pool (`getStatus` + `check`, sin tokens crudos de otras tiendas) y consumo del mes del asistente desde el ledger (lecturas, análisis, avisos, tokens).
  - Cambiar el interruptor queda en la auditoría existente (`settings_updated`).
- **H14 · Permisos y tenant.** Ver la lectura exige `store:payments:view`; «Volver a analizar» exige `store:payments:validate`. Todas las consultas van con `StorePrismaService`, que aplica el scope por tienda. El job restaura el contexto de la tienda del pago y nunca cruza tiendas: la huella se busca solo en la misma tienda.
- **H15 · Apps sembradas por migración.** La migración inserta las 4 apps con `ON CONFLICT (key) DO NOTHING` y copia las configs de apps existentes:
  - visión: desde `payment_receipt_ocr` (`config_id` + `fallback_config_id`);
  - decisions: desde `vex_classifier`;
  - chat y extractor: desde `customer_history_summary` (texto).
  - Si no existen, quedan en NULL y se asignan desde el panel.
  - El seed se actualiza igual (listas de visión) y `system-app-keys.ts` incluye las 4 llaves.

## API (contrato para la UI)

- `GET store/payment-center/payments/:ref/ai` (`store:payments:view`) → `{ enabled, status: 'disabled'|'pending'|'read'|'unread'|'no_balance'|'no_receipt', analyzed_at, engine: { vision: 'primary'|'fallback'|null, classifier: 'primary'|'fallback'|'rules_only'|null }, receipt: { amount, currency, occurred_at, bank, payer_name, reference, destination_account_last4, scheduled, edit_signals[], confidence } | null, comparison: [{ field, label, receipt, payment, notice, match: 'match'|'diff'|'unknown' }], verdict: { value: 'CONSISTENT'|'INCONSISTENT'|'FRAUD_SUSPECTED'|'INSUFFICIENT_DATA', label, confidence, explanation } | null, reuse: { reused, matches: [{ ref, reason: 'same_image'|'same_reference_amount' }] }, can_reanalyze }`.
- `POST store/payment-center/payments/:ref/ai/reanalyze` (`store:payments:validate`), cuerpo `{ confirm: true }` → `{ status: 'pending' | 'no_balance' }`. Responde 409 `PAYVAL_AI_DISABLED` con la IA apagada, 400 sin `confirm` y 409 `PAYVAL_AI_NO_RECEIPT` sin comprobante.
- `GET store/payment-center/assistant/ai-usage` (`store:payments:view`) → `{ enabled, balance: { allowed, level, paused_until, message, tier_label, windows }, month: { from, receipt_reads, analyses, notice_parses, tokens } }`.
- El detalle y los candidatos no cambian de forma. `NoticeCandidate` suma campos opcionales `ai_signals?: string[]` y `ai_read_notice?: boolean`.

## Tasks

| ID | S# | Ruta | Estado | Commit / evidencia |
|---|---|---|---|---|
| P0 | todos | inline: plan | hecho | 4009d74ef |
| P1 | S2, S3, S7, S8, S10, S12, S13 | inline (orquestador): schema y migración (tablas `payment_ai_analyses` y `payment_receipt_fingerprints`, `parse_status 'ai'`, enum de notificación, 4 apps), seed, `system-app-keys`, opción `poolDedupId` del motor + `ExtractOptions`, contratos en `payment-validation.types.ts`, códigos de error | hecho | b6bd4b96b, 9644e0387; pool-dedup 3/3, extraction pool-dedup 3/3, system-app-keys 3/3, fallback 7/7, extraction 10/10, log-context 6/6 |
| P2 | S2, S3, S4, S7, S12 | delegado (escritor A, paralelo): lector de visión, cliente decisions + respaldo chat, extractor de avisos (adaptadores con primario/respaldo y cobro con llave estable) + specs | hecho | 31f6c446d; decisions 8/8, schemas 5/5, visión 8/8, clasificador 7/7, avisos 4/4 |
| P3 | S5, S6, S7, S8, S9, S10, S11, S12 | delegado (escritor B, paralelo): orquestador, cola, procesador, barrido, idempotencia, ai-pool, huellas y reutilizado, señales al puntaje, avisos IA en el cruce, notificación, endpoints, configuración + specs | hecho | 485952529; scoring 53, matching 50, settings 27, actions 52, catálogo 15, señales 17, reutilizado 6, orquestador 32, consulta 21, processor 4, barrido 11, controlador 5 |
| P4 | S7, S9, S13 | delegado (escritor C, paralelo): UI del detalle «Lectura del comprobante», configuración (interruptor real, saldo y consumo, privacidad) + specs | hecho | 96f4eb442; karma lectura 19/19, detalle 13/13, asistente 27/27, servicio 3/3 |
| P5 | todos | orquestador: integración, specs del cambio de a uno, compilación acotada del frontend, verificación de cada criterio | hecho | 9644e0387 (índices), tsc acotado 0 propios, ngc AOT 0 errores |
| P6 | todos | verificador independiente (alto riesgo: dinero, migración, IA) | hecho | b1927265e (B1, B2, A2); matching 53/53, barrido 14/14, orquestador 32/32 |

Ruta: P2, P3 y P4 son unidades independientes con superficies disjuntas (P2: `payment-validation/ai/adapters` + `ai-engine/decisions`; P3: `payment-validation/ai/` orquestación + servicios existentes del módulo; P4: `apps/frontend/.../payment-center`). Cada una suma varios archivos y más de 100 líneas, se lanzan juntas (Writer trigger a) contra los contratos que deja P1. Modelo de los escritores: `sonnet` (skill `sopus`). El verificador hereda el modelo grande.

## Log

- L1 (2026-12-08 15:22, pedido original de Rafael, por voz): «Manda de una vez un agente que desarrolle la parte de inteligencia artificial opcional para la validación de pagos. Que los análisis de pagos se hagan con modelo de decisión y modelo de visión de respaldo. No sé cuál es la estrategia más viable, pero hay que usar modelo de visión para el comprobante y modelo de clasificación para validar que los datos sean verídicos del pago de la orden que se está evaluando.»
- L2 (2026-12-08): inventario hecho (ver «Inventario»). Hallazgos clave:
  - el motor ya tiene config de respaldo por app;
  - `run()` cobra al pool por llamada con un id que cambia en cada intento, de ahí H5;
  - decisions no tiene cliente genérico, de ahí H2;
  - el lector de compras no se exporta, de ahí H1;
  - QUI-1196 no está en develop, de ahí H11.
- L3 (2026-12-08): P1 inline. La migración se contrastó con `prisma migrate diff` (schema de develop → schema nuevo): dos nombres de índice no coincidían y se corrigieron (9644e0387). `migration-lock-audit` OK. No hay Postgres ni Docker activo en la máquina, así que no se hizo el dry-run sobre una base real.
- L4 (2026-12-08): P2, P3 y P4 los hicieron tres escritores en paralelo (sonnet, skill `sopus`). El orquestador los auditó: superficies disjuntas, candado de idempotencia, barrido y regla de oro del puntaje. Decisiones de implementación:
  - El `jobId` de BullMQ no admite `:`, así que usa `|`.
  - El barrido encola por `receipt_uploaded_at` y el job calcula el sha256, así no se descarga cada archivo en cada pasada.
  - Una lectura `no_balance` no se reintenta sola; se puede «Volver a analizar».
  - El cobro de decisions se hace aunque la respuesta no sirva, si el proveedor devolvió tokens. Sigue siendo una sola vez por llave.
  - Fraude también topa en `review`.
- L5 (2026-12-08): verificación de P5.
  - Typecheck acotado del backend (29 archivos, cliente Prisma regenerado en /tmp): 0 errores propios y 6 de entorno (mailparser, @aws-sdk/client-sqs/sns y nodemailer no están en el node_modules compartido).
  - Frontend con `ngc -p tsconfig.buildcheck.json` (AOT + strictTemplates): 0 errores.
  - Karma no compilaba porque `grapesjs` falta en el node_modules compartido. Se instaló en /tmp y se enlazó temporalmente, y se quita al cerrar.
  - `ng test --aot` con varias specs cae en una aserción interna del plugin de esbuild. Se usó `ngc` como compilación AOT.
- L6 (2026-12-08): verificador independiente (Opus, P6). PASS en S1-S3, S6, S7, S9-S13. Dos bloqueadores, corregidos en b1927265e con pruebas de regresión:
  - B1: con la IA apagada, un aviso leído por IA todavía mostraba candidatos desde la pantalla del aviso. Ahora `candidatesForNotice` lo descarta si la IA está apagada (el interruptor apagado vuelve a ser cero cambios).
  - B2: una lectura cortada (pending/running sin terminar) bloqueaba el pago para siempre. El barrido la vuelve a encolar pasados `PAYMENT_AI_LIMITS.stale_claim_ms` (10 min, el mismo umbral del orquestador), con una clave nueva `:stale:<ts>`. Las manuales no se reencolan.
  - A2 (advertencia tomada): si el cliente vuelve a subir el comprobante, las señales de la lectura anterior ya no cuentan para el puntaje.
  - Seguimientos no bloqueantes (no se tocan en esta fase): A1 una lectura `no_balance` solo se repite con «Volver a analizar»; A3 si primario y respaldo tienen el mismo model_id se registra como primario; A4 el tope de 3 lecturas automáticas puede pasarse en 1 con concurrencia; A5 el dedup del ai-pool es mensual; A6 posible subcobro si el proveedor no reporta tokens; A7 el adaptador de visión exige config primaria.
  - Sin dry-run de la migración sobre Postgres real (no hay base en la máquina); queda para el entorno de la orquestadora.
- L7 (2026-12-08): revisión ciega r1 (82/100, REQUEST CHANGES; 1 MAJOR, 8 MINOR, 4 NIT). Todo corregido inline con pruebas, en commits f9c15b775..ad4989099. Decisiones:
  - H1 (MAJOR): «comprobante coherente» (+10) exige valor y fecha, ningún dato comparable en contra (cuenta, referencia, pagador, hora ±15 min) y al menos uno que identifique la transferencia (referencia, pagador u hora). Un veredicto INCONSISTENT o FRAUD_SUSPECTED nunca suma coherencia; por eso fraude ahora da 90 − 30 = 60.
  - H3: el blindaje anti-inyección va en el mensaje de cada llamada (adaptadores), no en la migración. Editar `migration.sql` ya creado rompe el checksum si se aplicó en algún entorno (skill de migraciones, regla 6), y así aplica aunque el súper admin cambie el prompt. La explicación visible sale siempre de las reglas; el motivo del modelo queda en `result.model_reason` solo para auditoría.
  - H9: zona de la tienda con `resolveStoreTimezone` (Bogotá si falla) en comparación, avisos leídos por IA y mes de consumo.
  - H11: el texto no afirma «no se usa para entrenar» porque no hay contrato verificado con el proveedor; queda para legal.
  - Verificación: jest de `ai/` 143/143 y `services/` 258/258. Karma no compila por el CSS de `grapesjs` ausente en el node_modules compartido; se hizo typecheck acotado de los archivos del frontend (0 errores propios).
- L8 (2026-12-08): revisión ciega r2 (87/100, REQUEST CHANGES; 1 MAJOR, 5 MINOR, 5 NIT). Corregido inline con pruebas en commits cd9adb590..07fcdc52f. Decisiones:
  - H1 (MAJOR): «Volver a analizar» escribe la lectura manual (`pending`, 0 intentos) antes de encolar; su llave ya no lleva el sha (`read:<tipo>:<id>:manual:<nonce>`) y el trabajo la toma con `claim`. La vista expone `analysis_status`; el veredicto solo sale de un análisis de la lectura mostrada. La UI sondea mientras la lectura o el análisis estén en curso y oculta el veredicto anterior.
  - H2: `boundVerdict` acota el veredicto del modelo: reutilizado → sospecha de fraude; valor distinto o programada → inconsistente; señales de edición → datos insuficientes (no inconsistente: junto con las señales sería fraude −30 sin que el modelo lo confirme, contra el diseño de H4). El crudo queda en `result.model_verdict`. Consecuencia: un pago reutilizado suma −30 por fraude además de la banda `alert` que ya tenía.
  - H3: la reutilización se propaga a la última lectura terminada del pago anterior; sin notificación nueva.
  - H5: el respaldo por decisions sin config queda en `error_code` (`decisions_not_configured`) y en la auditoría. Paso de despliegue: asignar una config de decisions a `payment_validation_classifier` desde súper admin.
  - H7 (NIT) no se cambia: el hash en streaming permite no descargar en los trabajos ya leídos (la mayoría); guardar el buffer retendría hasta 10 MB por trabajo. La doble descarga ocurre una sola vez por lectura real.
  - H10 (NIT) se acepta: el detalle no carga los ajustes del asistente para pagos ya resueltos, y la lectura con IA también sirve ahí. La consulta con la IA apagada solo lee ajustes y responde `disabled`.
  - Verificación: jest de `ai/` 168/168 (config aislada); karma de `receipt-ai-reading` 24/24 con stubs temporales de grapesjs. Typecheck acotado: solo errores del entorno (cliente Prisma compartido desactualizado, `mailparser` ausente).
- L9 (2026-12-08): revisión ciega r3 (90/100, REQUEST CHANGES; 1 MAJOR, 6 MINOR, 4 NIT). Rama rebasada sobre `origin/develop` y corregido inline con pruebas en commits c674e495b..9fc5f1a3c. Decisiones:
  - H1 (MAJOR): `no_balance` deja de ser terminal. `claim` la retoma con la misma llave (CAS, sin sumar intento). El barrido re-encola lecturas, análisis y extracciones sin saldo solo si `pool.check` permite (una consulta por tienda y barrido), con un `jobId` que lleva la marca `nb` del intento. Solo filas automáticas: «Volver a analizar» ya rechaza sin saldo antes de escribir.
  - H2: migración renombrada a `20270304090700_payment_validation_ai` (posterior a la última de develop, `20270304090600`). `prisma validate` y `migration-lock-audit` OK. Sigue sin dry-run sobre Postgres real (no hay base en la máquina).
  - H3: si las reglas cambian el veredicto del modelo, `confidence` queda null y la UI oculta el porcentaje; el crudo va a `result.model_confidence` con `bounded_by_rules`.
  - H4/H5 (motor de IA, código compartido): `run()` devuelve `engine_path` y `primary_error_code`; un primario enlazado que no cargó deja servir al respaldo cargado (antes `AI_CONFIG_001`). `assertVisionModelLinked` acepta `{ allowFallback }`. Sin primario enlazado (`config_id` null) la visión sigue «no configurada»: el motor usaría el modelo por defecto de texto, que no lee imágenes.
  - H6: el barrido automático solo lee comprobantes de los últimos 7 días (`auto_receipt_max_age_days`; sin fecha de subida, la de registro del pago). Los viejos se analizan con «Volver a analizar». El texto del interruptor lo dice.
  - H7: el barrido de avisos solo toma `unassigned`/`untrusted`; un trabajo automático de un pago que ya no está por validar sale `skipped` sin leer ni cobrar.
  - H8: un paso que la IA respondió deja fila de consumo aunque no reporte tokens (0).
  - H9: «Posibles señales de edición» muestra el conteo, no el texto del modelo (queda en la lectura guardada).
  - H10: el candidato con aviso leído con IA sale `trusted: false`.
  - H11: destruir el componente cancela también la primera carga.
  - Verificación (heavy-lock, de a uno, jest aislado): orquestador 49, barrido 23, query 38, puntaje 53, cruce 56, adaptador de visión 10, esquemas 5, clasificador 7, extractor 5, motor: fallback 13, service 77, pool-dedup 3, run-log 5. Karma `receipt-ai-reading` 27/27 con stubs temporales de grapesjs (borrados).
- L10 (2026-12-08): revisión ciega r4 (80/100, REQUEST CHANGES; 1 BLOCKER, 3 MINOR, 2 NIT). Rama rebasada sobre `origin/develop` (QUI-1095, sin solapamiento) y corregido inline con pruebas. Decisiones:
  - H1 (BLOCKER): `'skipped'` entra en `AnalyzeResult['status']`. El typecheck real (tsc con el cliente Prisma de esta rama generado en un temporal, sin `--noResolve`) de los 32 `.ts` y los 21 specs del diff encontró además 3 specs que el «Typecheck de specs» de CI rechazaba (orquestador, señales, ajustes): corregidos. Queda en 0 errores de tipo; solo TS2307 de paquetes que faltan en el `node_modules` compartido (`mailparser`, `@aws-sdk/*`, `nodemailer`).
  - H2: la vista devuelve `rules_explanation` cuando el análisis quedó solo con reglas (`failed`, intentos agotados). El detalle muestra «Análisis solo con reglas» con esa explicación y la nota del motor, y para el análisis `no_balance` el aviso «Sin saldo de IA para comparar el comprobante…» con «Mejorar plan».
  - H3 (motor de IA, código compartido): el respaldo sin primario cargado pasa a ser opt-in con `AIRequestOptions.allowMissingPrimary` (no viaja al proveedor). Solo lo pide el lector de comprobantes de Pagos, vía `AiExtractionService.extract({ allowMissingPrimary })`. Las demás apps fallan con `AI_CONFIG_001` igual que en develop. `engine_path`/`primary_error_code` siguen siendo campos opcionales nuevos de la respuesta (aditivos).
  - H4: decisions con respuesta `ok` y sin `usage` cobra al pool un mínimo estimado (`estimateDecisionsTokens`: ~4 caracteres por token de estado, instrucciones y criterios, más 16 de respuesta) con la misma llave `<dedup>:decisions`. La traza lleva esa cifra, así el consumo del asistente y el pool coinciden. Una llamada fallida sin `usage` sigue sin cobrar.
  - H5: «Volver a analizar» con una lectura manual `pending`/`running` reciente responde `pending` sin crear, encolar ni consultar saldo. El nonce sale del id de la última lectura manual (`m<id>`): dos pedidos simultáneos chocan en la llave única y el segundo responde `pending` sin encolar ni cobrar.
  - H6: rebase sobre `origin/develop`.
