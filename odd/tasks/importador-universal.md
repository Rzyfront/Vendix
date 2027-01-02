# ODD v2 · Importador Universal de Vendix (gateway único de datos)

Objetivo: un único módulo de importación inteligente que convive con los importadores viejos (D4) y cubre todas las cargas masivas, con contabilidad (D9) y PDF/fotos para todos los módulos (D10) desde la primera entrega. Rama: `feat/importador-universal` (local, worktree `Vendix-importador`, base `origin/develop` @ `13e1ef800`), con commits de ajuste encima de F0 (§15). Entrega: un PR por fase (O0, O1, B1, O2 … O6) de `feat/importador-universal` a `develop`, squash con CI verde; `main` nunca; cada fase enciende solo lo de su fila en §16.1. Runner: `cd apps/backend && heavy-lock.sh run -- npx jest --config jest.isolated.config.js --runInBand --runTestsByPath <spec>` (la config que ya usa CI, `ci.yml:263`; una ruta por invocación, sin typecheck); frontend con spec puntual; la revisión en pantalla va en la puerta de cada entrega (§16.2). Carril de CI: u0-07.
Estado: **PLAN v2 aprobado por Rafael (12-dic 19:34) y ampliado con D21 y las respuestas R21-1 = A, R21-2 = A y R21-3 = C (§18, 23-dic).** 120 unidades: 37 integradas, 76 pendientes y 7 en E2. Quedan tres preguntas abiertas, que no frenan: R21-4, R21-5 y R21-6 (§18.9). El detalle de cada unidad vive solo en `UNITS-ODD2.json`; si contradice una sección de diseño, manda la sección (§16.2). Fuentes: partes A–E en `~/.openclaw/tmp/encargos/importador-odd2/secciones/`, `INVENTARIO-IMPORTADORES.md`, `EVALUACION-CODIGO-F0.md`; unidades en `UNITS-ODD2.json`; preguntas en `PREGUNTAS-ICFES.md`. `B` = `apps/backend/src`, `I` = `apps/backend/src/domains/store/imports`, `F` = `apps/frontend/src/app/private/modules/store`, `FI` = `F/settings/imports`, `FA` = `apps/frontend/src/app` (en §7–§14 `F` también se usó por `FA`), `W:`/`F0:` = rama `feat/importador-universal`. Esquemas y firmas: **ilustrativos**.

---

## Lo que pidió Rafael

Textual. R1–R9: viñetas de «Qué pidió Rafael» del pedido del 3/4-dic (`BRIEF-ODD.md`, L1 del ODD v1). R10–R13: corrección del 3-dic sobre clasificadores (L2 del ODD v1). R14: pedido del 7-dic. D1–D10: respuestas de Rafael a las 10 preguntas del v1. D11–D20: sus respuestas del 8-dic (02:24) a Q11–Q22 de este plan. Las D **mandan sobre todo lo anterior**.

| # | Frase de Rafael |
|---|---|
| R1 | Un **MÓDULO DE IMPORTACIÓN INTELIGENTE**, no "un módulo bárbaro donde se suben cosas". |
| R2 | Vive como **submódulo de Configuración**, pero cada módulo (productos, clientes, inventario, proveedores, contabilidad…) tiene su botón **«Importar»** que abre **el mismo importador** con el contexto ya puesto. **Vex también puede usarlo.** |
| R3 | **Un único input** que acepte cualquier tipo de dato: Excel, CSV, PDF, imágenes, JSON, texto pegado, exportes de otros sistemas. Uno o varios archivos a la vez. |
| R4 | Funciona como **GATEWAY**: detecta qué tipo de dato es y cómo procesarlo. Combina IA, análisis directo de datos y **clasificadores rápidos**. Categoriza, reformatea, reorganiza y estructura datos desordenados según los módulos de Vendix y sus relaciones. |
| R5 | **Preview completa antes de cargar**: mapa de relaciones, estructura detectada, tablas de registros por módulo, todo lo encontrado en los archivos. **Todo editable** antes de confirmar. |
| R6 | **Progreso visible** siempre: análisis, precarga y carga, con barras y tiempo estimado que tranquilicen. |
| R7 | **ALCANCE GLOBAL**: TODAS las operaciones masivas actuales o futuras de los módulos deben usar y soportar ESTE único input. Nada de importadores sueltos por módulo. *(Matizado por D4: ver S7.)* |
| R8 | El sistema **detecta el tipo de movimiento** (alta, actualización, ajuste de inventario, carga de saldos, etc.). Si no puede determinarlo con certeza, **muestra las opciones posibles** para que el usuario elija. |
| R9 | Rafael lo define como **«mundial»**: será LA funcionalidad principal de Vendix. Calidad y ambición acordes. |
| R10 | Se refiere a **JEV** (typesafe/jev-1.14), el clasificador que ya usa Vex por **OpenRouter Decisions API** (fila `vex_classifier` del motor de IA), o cualquier clasificador equivalente. |
| R11 | La detección del tipo de dato, módulo destino y tipo de movimiento la hace un **clasificador barato y rápido, configurable en el motor** (`ai_engine_applications`, aplicación propia, **sin fijar modelo**: JEV por defecto vía decisiones tipadas; cualquier otro por JSON estricto, igual que `vex_classifier`). |
| R12 | **Cascada recomendada:** reglas/encabezados conocidos → caché → clasificador → LLM solo si hace falta → usuario cuando la confianza es baja. |
| R13 | Evalúa **usos adicionales del clasificador** (mapeo de columnas, relaciones entre archivos, validación) y su **costo por importación**. |
| R14 | (7-dic 23:47) «Hay que hacer un plan ODD que abarque todo con detalle». |
| D1 | (1A) Toda la IA (clasificador y LLM) descuenta del pool o la cuota de IA de la tienda. |
| D2 | (2A) Deshacer todo (altas, actualizaciones, stock y asientos) durante 7 días, salvo lo que ya tenga movimientos posteriores. |
| D3 | (3A) Todos los planes con todas las capacidades; el costo de IA lo limita solo la cuota. |
| D4 | (texto libre) «Los importadores viejos que hacen la función de carga masiva desde sus respectivos módulos quedan activas de igual forma para ser usados». |
| D5 | (5A) El archivo original se borra al terminar la carga. **Reemplazada por D21 (§18.2):** el original se conserva. |
| D6 | (6B) Tope de 50.000 filas, con el diseño listo para crecer. |
| D7 | (7C) Vex confirma en el chat hasta 500 filas y sin decisiones de alto impacto; si son más filas o hay stock o contabilidad de por medio, manda un enlace al importador. |
| D8 | (8A) Al clasificador externo van los encabezados y hasta 5 filas de muestra ENMASCARADAS (documentos, correos, teléfonos y nombres de personas). |
| D9 | (9A) La contabilidad (saldos iniciales, PUC, asientos) entra en la PRIMERA entrega, junto con productos y clientes. |
| D10 | (10C) PDF y fotos para TODOS los módulos desde la primera entrega, con el lector genérico. |
| D11 | (Q11, menú por módulo) Cada módulo muestra AMBAS vías. «Importar» NO es una opción más dentro del módulo: lleva al **módulo de Importación Inteligente** (pantalla propia, no un modal del módulo), que acepta CUALQUIER dato, **detecta automáticamente qué se quiere importar** (aunque se haya entrado desde Productos, si el archivo trae clientes o varias entidades lo detecta) y permite **multi-importaciones masivas** (varias entidades/módulos en una misma carga). Entrar desde un módulo solo precarga ese contexto como pista. La carga vieja sigue visible al lado (nombre: «Carga con plantilla», supuesto; su modal de hoy no cambia). |
| D12 | (Q12 = A) Vex usa el importador (aplica D7); las herramientas viejas `bulk_*`/`apply_fiscal_import` quedan registradas solo como respaldo y Vex no las ofrece en conversaciones nuevas. |
| D13 | (Q13 = A, «pero inventario sí») Alto impacto = SOLO inventario/stock y contabilidad (D7 literal), con inventario explícitamente incluido. Sobrescribir registros existentes y crear accesos de empleados NO fuerzan el enlace: se pueden confirmar en el chat dentro del tope de 500 filas. PDF/fotos leídos por IA siguen yendo al importador. |
| D14 | (Q14 = A) Imágenes y escaneados completos al proveedor de visión sin retención, con aviso en la tarjeta de costo; texto libre enmascarado por valor. |
| D15 | (Q15 = A) Pasados 7 días solo queda el rastro sin datos personales (qué registro, cuándo, quién, archivo nombre+huella, conteos); filas y antes/después se borran. **D21 manda en el archivo histórico (§18.2).** |
| D16 | (Q16 = C) Saldos iniciales descuadrados se rechazan por defecto, con línea de cuadre opcional a «Apertura: patrimonio» (370505 por defecto, editable), visible y confirmada en una tarjeta. |
| D17 | (Q17 = A) Tarjeta «¿Tus saldos contables ya incluyen el inventario y la cartera?»; si sí, stock y cartera se cargan sin asiento. Desde u5-39 se pregunta por separado: inventario, cartera de clientes y cartera de proveedores (§6.4). |
| D18 | (Q19 = A) La orden de compra creada desde factura de proveedor queda en borrador (no mueve stock ni contabilidad); deshacer = cancelar el borrador. |
| D19 | (Q21 = D, con su aclaración) Entra en la PRIMERA entrega: «no es más que lo mismo a través de Excel, CSV, PDF o lo que sea: detectar datos, analizar qué tipo de datos son, con asistencia de IA para dar formatos inteligentes, y subir importaciones en cualquier formato desde otros sistemas». Es decir, **migración desde otros sistemas** (Siigo, Alegra, World Office, Loggro, Excel propios…) por el mismo pipeline, con detección del tipo de dato y de la entidad, reconocimiento del sistema de origen y normalización asistida por IA. No exige API pública ni importación programada. |
| D20 | (Q22 = A + mapeo manual) Tienda con cuota de IA 0 ve «Tu plan no incluye saldo de IA» con «Seguir sin IA» y «Escribir a mano», y SIEMPRE puede **mapear todo manualmente** (columnas → campos, entidades, relaciones y tipo de movimiento) sin ninguna IA; el importador debe ser 100 % usable sin IA para archivos estructurados (Excel/CSV/PDF con texto nativo). |
| D21 | (15-dic) «Si yo me refiero a eso a que si el sistema anterior me da todos los datos de mi empresa importador ya sea en excel u otro formato pasarlo todo completo aunque sea solo para lectura...» Y a las 17:02: «pero todo es todo.. hasta asientos». Todo lo que traiga la exportación del sistema anterior entra a Vendix: con módulo, operativo; sin módulo, en un **archivo histórico de solo lectura** con búsqueda y descarga, más un informe de cuadre. Suma ventas y facturas anteriores (consulta), bodegas, lotes, saldos a favor, planes separe y reservas. **Reemplaza D5** y la exclusión de `IMPORT_ARCHIVE_KINDS` (§5.6). Detalle, unidades y entregas en **§18**. |

### Supuestos (decisiones de criterio, reversibles en la revisión)

| # | Supuesto | Por qué | Dónde |
|---|---|---|---|
| SP1 | R7 se lee con D4: todo lo masivo actual **también** se puede hacer por el importador; lo masivo **futuro** entra solo por él (guardarraíl con lista congelada). Nada se apaga ni se oculta. | D4 manda sobre R7 | S7, §2.2 (C10), u0-05 |
| SP2 | Se entrega por fases a `develop` (§16.1): O0 y O1 (hechas), B1 (lo básico), O2 … O6. Cada fase sale cuando todas sus unidades están integradas: push, PR, CI verde y squash; luego `develop` se mezcla de vuelta. `main` nunca: lo publica Aurora. Cada entrega lleva también el código ya integrado de fases posteriores, apagado por el alcance de u6-00. E2 = destinos posteriores (§16.5). | Modelo de entrega de Rafael (12-dic) y R21-2 = A (23-dic) | §16, §18 |
| SP3 | «Todos los módulos» de D10 = todos los destinos con handler, que en E1 son todos los módulos con carga masiva o escáner de hoy (§16.5), **incluida compras desde factura de proveedor** (u4-07, el caso de PDF más común; la OC se crea en borrador, D18). Un destino nuevo hereda PDF y fotos sin trabajo extra (el lector es genérico). | D10 + «lo pedido para E1 entra en E1» | §7, §16.1, §16.5, u4-07 |
| SP4 | Todos los destinos con carga masiva vieja entran en E1 (u3-14 a u3-20), con su botón «Importar» (u5-19), así que D10 y D11 se cumplen completas en E1. Mientras se desarrolla, un tipo cuyo handler aún no está integrado se reconoce (`IMPORT_DEFERRED_KINDS`) y se muestra como «<Tipo> · aún no se importa aquí» con el enlace a su carga de hoy, sin cargar filas y leyendo con IA como máximo un lote; cada handler saca su tipo al integrarse y u5-16 exige la lista vacía. Lo que no tiene módulo no se carga como operativo ni gasta más IA: se conserva según §18.2 y §18.3, con una sola lista (`IMPORT_ARCHIVE_KINDS`, §5.6). | D10 y D11 exigen todos los módulos; diferirlos las dejaba parciales | §5.3, §16.1, §16.5, u0-03, u2-02, u3-14…u3-20, u4-02, u5-03, u5-16, u5-19 |
| SP5 | El importador **no escribe** en `bulk_upload_logs`; el historial une ambas fuentes (K3). | D4 «de igual forma» | §2.2 C3, u5-05 |
| SP6 | La carga escribe en las **mismas llaves de lock por tipo** que los importadores viejos un valor no numérico `import:<public_id>` (`SET NX EX` propio, todos al iniciar, orden fijo, TTL ≥ 70 min, renovación y compare-and-delete), más un lock propio de 1 carga/deshacer por tienda; el código viejo no cambia y responde `BULK_JOB_ALREADY_ACTIVE`. Sus caminos síncronos no toman lock: los cubre solo la sonda (K4, R-K3). | D4 + riesgo de concurrencia | §3.2, u2-05 |
| SP7 | El original se copia al archivo histórico al confirmar (§18.2, D21). La copia de trabajo en `imports/` se borra al salir de `applying` hacia un estado final (no cuando el reconciliador lo devuelve a `ready` porque no aplicó ninguna página, u2-07), al cancelar, vencer o fallar el análisis y, en todo caso, a las 72 h del alta; la regla de ciclo de vida S3 (4 días) es solo red. «Dividir»: el análisis corre una vez en el run original (parte 1); la parte 2 tiene su propia fila en `import_sources` con el mismo `sha256`/`s3_key`/`s3_version_id` y recibe sus filas por un `UPDATE` de `run_id`/`table_id` (u2-10); el objeto vive bajo el `public_id` de la parte 1 y se borra por `split_group_id` cuando no queda hermano vivo (u2-06). La parte 2 se confirma solo con la parte 1 en `completed`, `partial` o `reverted` (409 `IMPORT_SPLIT_ORDER`, «Carga primero la parte 1») y resuelve otra vez sus relaciones contra la base (u2-10). | D21 sobre D5; cargar, reanudar y deshacer no leen el original | §11.3, §12.1, u1-01, u2-06, u2-10 |
| SP8 | La IA nunca lee sin aceptación registrada (`ai_consent`), que se da siempre en el Importador: desde Vex, una tabla que necesita IA muestra el enlace con el estimado guardado (`import_handoff`). Un lote que falla por otra causa (tiempo agotado, respuesta inválida) deja sus páginas en `failed_ai` con «Volver a intentar» y «Excluir estas páginas» (§14.9), no detiene la lectura y bloquea «Cargar» hasta resolverlas. Si la cuota se agota a mitad (`ai_quota`), se ofrece reanudar cuando la ventana se reinicie solo si eso ocurre antes de que venza el borrador; si no, comprar saldo, seguir con lo leído o escribir a mano; tras una recarga, «Reanudar ahora» lee solo lo pendiente. Plan con tope 0 → `ai_unavailable`, que pinta solo Revisar (u5-03) con «Seguir sin IA» y «Escribir a mano», sin recarga ni CTA de plan (D20). Mecanismo y textos en §8.5 y §14.9. | Respeta el control del saldo; la ventana puede vencer después del borrador | §8.5, u4-04, u4-05, u5-02, u5-03 |
| SP9 | Las 3 dudas de f0-07 se cierran sin Rafael: vista previa con `buildProductTree` del writer; categorías e impuestos **se restauran** al deshacer (D2 «deshacer todo»); vínculo producto–proveedor a E2 (e2-07). | D2 y criterio | §15, u3-03 |
| SP10 | Umbrales de confianza 0,85 / 0,5 y techo de 20 llamadas K por run, preguntas `format` incluidas (heredados del v1, configurables en `metadata` de `import_classifier`). | Sin evidencia para cambiarlos | §3.3 |
| SP11 | Concurrencias de colas (6 / 3 / 4) y objetivos (análisis ≤ 3 min, carga ≤ 30 min para 50.000 filas) son provisionales hasta la medición u5-15. | Debate R-B del v1 | §3.2, §12.2 |
| SP12 | Borrador sin confirmar vive 24 h, con una sola extensión hasta 72 h (tope único en u0-03); la extensión automática por `ai_quota` no consume la manual y ninguna pasa de `created_at + 72 h`; `classifier_payload` (filas de muestra enmascaradas) y `import_tables.document_header` (proveedor, NIT, n.º y total de una factura) pasan a `NULL` en `min(undo_until, created_at + 7 d)` (o en `expires_at` si el run no llegó a `applying`) y del primero queda solo su sha256 en `audit_logs.metadata` (D15, u2-11); caché de mapeo 180 días sin uso. `completed_at` y `undo_until` se fijan la primera vez que el run sale de `applying` hacia un estado distinto de `ready` y no se mueven (un `applying` sin páginas aplicadas que el reconciliador devuelve a `ready` no los fija); un `partial` inactivo pasa a `completed` con `close_reason = 'auto_closed'` en `undo_until` (no hay estado nuevo); una continuación de un `partial` nunca termina en `ready`, `cancelled` ni `expired`: vuelve a `partial` y conserva el deshacer (u0-03, u2-07). | Privacidad proporcionada (D15); ciclo de vida cerrado (D2) | §4.4, §13.2, u0-03, u2-07, u2-11 |
| SP13 | Notificación en la campana de quien inició el run al quedar lista para revisar o al pedir permiso de IA (`import_needs_review`, `help-circle`: «Importación #N lista para revisar» / «… necesita tu permiso para usar IA»; u2-07 al salir de `analyzing`, u4-05 al entrar en `ai_consent` o `ai_quota`), al terminar la carga (`import_completed`, u2-07) y un día antes de vencer el deshacer (`import_undo_expiring`, u3-13); valores nuevos de `notification_type_enum` en la migración (u1-01), pintados por u5-04. | Lo promete Analizando («te avisamos en la campana») y la historia (paso 7); el borrador vence en 72 h | §9.5, §13.1, §14.4, u1-01, u2-07, u3-13, u4-05, u5-04 |
| SP14 | Detector de nombres de persona con lista estática de nombres de pila; ante la duda se enmascara. | D8; enmascarar de más solo baja precisión | §3.4 |
| SP15 | Índices únicos parciales que existen en las migraciones y no en `schema.prisma` (el writer debe respetarlos): **PUC** `chart_of_accounts_entity_code_uidx` (`migrations/20260503020000_accounting_entities_inventory_valuation/migration.sql:148`) y `chart_of_accounts_org_code_no_entity_uidx` (`20260511170000_chart_of_accounts_per_entity_uniqueness/migration.sql:26`): lock por entidad y P2002 → `IMPORT_TABLE_CODE_CONFLICT` con un reintento (u3-09). **Unicidad de origen** `accounting_entries_source_entity_uq` (`organization_id, source_type, source_id, accounting_entity_id`, `20260517170000_add_invoice_accounting_entity_scope/migration.sql:208-212`): un asiento por origen, así que el balance usa `source_id = run.id`, la cartera `ar.id`/`ap.id` y los históricos el id de su `import_run_items` (u3-10, u3-11, u3-12). **Numeración** `accounting_entries_entity_number_uidx` (`20260503020000_…/migration.sql:153`): un P2002 por otro writer reintenta la tabla una vez renumerando dentro del lock, también en el deshacer (u3-10, u3-13). | Sin esto el 2.º asiento de un run falla con P2002 y aborta la tabla | §6.1, u3-09, u3-10, u3-11, u3-12, u3-13 |
| SP16 | Un solo writer de asientos: `importEntries` con opciones (`tx`, `post`, `entry_type`, `source_type`, `source_id`, `enforce_opening_uniqueness`) cuyos valores por defecto dejan igual la vía vieja; el importador publica (`post=true`) y enciende la unicidad de saldos. `apply_fiscal_import` de Vex sigue dejando borradores **hasta u5-14**; desde u5-14 responde con el enlace al Importador y no escribe (D7, K8). | D9 + D4 (C1: un writer por entidad) + D7 | §6, u3-10, u3-11, u5-14 |
| SP17 | Vexi (dock) recibe el mismo enlace al importador como enlace en el texto del mensaje en E1 y como botón en E2 (e2-11); `ui_navigate` no cambia. | D7 sin tocar la navegación | §10.4 |
| SP18 | Deuda vecina sin arreglar en este plan: `ai-scan.processor.ts:45`, `ai-embedding.processor.ts:60` y `ai-generation.processor.ts:44` usan `run`. Se propone como ticket aparte. (La afirmación v2 de que `void` pierde terceros era falsa: `voidEntryWithReversal` los copia, ver K20.) | Fuera de alcance; el gateway no los usa | §4.5 |
| SP19 | Las citas de las partes D y E se tomaron de `develop` local `a6dae5aaf` (309 commits detrás); las de cabecera, §15–§17 y las que citan las unidades se reverificaron contra `origin/develop` @ `13e1ef800` (también en r3). Cada unidad igual reverifica sus `archivo:línea` antes de editar. | Evita trabajar sobre líneas corridas | §17 R-K4 |
| SP20 | Cuentas de clases 8–9 (orden) en un balance: se excluyen con aviso; `account_type_enum` no las tiene (`schema.prisma:6922-6928`) y ampliarlo exige migración. Clases 4–7: tarjeta de alto impacto (trasladar el neto a 360505/361005, recomendada; excluir; o cargar tal cual con confirmación). | Sin cambio de esquema en E1; la elección de 4–7 es del usuario en cada importación | §6.3, u3-10 |
| SP21 | Ni la carga ni la compensación del deshacer quedan exentas del gate de aprobación de ajustes: en una tienda gobernada el run pasa a `needs_input(approval)` («Solicitar aprobación para las N filas» o «Excluir conteos y ajustes») y el ítem del deshacer a `approval_required` («Solicitar aprobación de la reversión»). La solicitud usa `retry_by_requester` (aditiva, `approval-gate.ts:27`), así que se aplica una sola vez dentro del run. Mecanismo en §5.3.2 y §9.4. | Eximirla abriría un bypass del control (Risk 2) | §5.3.2, §9.4, u2-05, u3-05, u3-13 |
| SP22 | El adjunto del chat de Vex del que nace una importación se borra al salir de `applying` **solo si no está ligado a un registro** (el predicado de la purga de conversaciones, `conversation-purge.service.ts:262-272`, con un `deleteMany` condicional); si ya es soporte de un gasto o una OC, se borra solo la copia de `imports/` y el chat dice «El archivo se conserva porque está guardado en <registro>». Al cancelar o vencer se borra solo la copia. El playbook llama a `import_start` sin `read_attachment`. Mecanismo en §10.2 y §11.3. | D5 sin destruir el soporte de un registro de negocio | §10.2, §11.3, u2-06, u5-11 |
| SP23 | Cartera de apertura: **un asiento de apertura por documento** (CxC o CxP), con su tercero, `entry_date` = fecha de corte, `source_type` propio (`import_opening_receivable`/`import_opening_payable`) y `source_id` = id del documento (SP15); el vínculo con el run vive en `import_run_effects`. Así el deshacer parcial revierte asientos completos. Apertura, cobro, pago y castigo resuelven la misma cuenta por su grupo de `MAPPING_BALANCE_GROUPS` (contrato contable §1): no hay tarjeta ni aviso. Los pagos de CxC registrados en Cartera se asientan desde u3-21 (Q23 = B, §6.8). `original_amount` = saldo al corte y `paid_amount` = 0. Una CxC/CxP cancelada por el deshacer no admite pago ni castigo. | `voidEntryWithReversal` solo revierte asientos completos (`journal-entry-flow.service.ts:88`) | §6.4, §9.4, u3-12 |
| SP24 | La unicidad de saldos iniciales **por entidad contable, sin importar la fecha**, es una opción de `importEntries` (`enforce_opening_uniqueness`, solo sobre `source_type = 'import_opening'`, nunca sobre los de cartera), apagada por defecto: la enciende solo el importador; la vía de Vex y el handler viejo quedan igual. Todo asiento no anulado de la entidad con `import_opening`, en cualquier fecha, abre la tarjeta de alto impacto `opening_exists` «Ya tienes saldos iniciales al <fecha> (AE-…)» con «Reemplazar» (si su run sigue en la ventana) o «Cancelar»; como la vía vieja escribe saldos con `source_type` nulo, un asiento publicado de la entidad con `source_type IS NULL`, líneas en las **tres** clases 1, 2 y 3 y al menos 8 cuentas abre la misma tarjeta («Parece que ya cargaste saldos iniciales en AE-… (<n> cuentas, <fecha>)») con «Cancelar» o «Cargar igual» con confirmación escrita; un pago manual DR 2205 / CR 1110 no la abre. El predicado se evalúa otra vez bajo lock por entidad. | D4: la vía vieja no cambia y su saldo previo no se duplica; un saldo a otra fecha también duplicaría el mayor | §6.3, u3-10 |
| SP25 | Vex (D7): una tabla leída por IA de un PDF o una foto va al importador (el chat no tiene visor de página; D13 lo confirma para PDF y fotos). Las «500 filas» son filas no excluidas del archivo (D7 literal); el contador por conversación es SP29. | D7 confirma solo lo que la persona puede revisar en el chat | §10.3, u5-12a |
| SP26 | En contabilidad, el «movimiento posterior» que bloquea el deshacer es conciliación, declaración presentada o periodo de otro año cerrado; un asiento manual posterior en la misma cuenta **no** bloquea la reversión (es lo que hace hoy `void`). Tras «Reemplazar» + deshacer, la entidad queda sin saldo inicial y la tarjeta lo avisa. | El reverso no borra lo posterior y mantiene el mayor cuadrado | §6.6, §9.3, u3-10, u3-13 |
| SP27 | API pública de importación e importación programada desde URL o carpeta quedan fuera de E1 y E2 (tickets aparte cuando un cliente las pida). D19 trae la migración desde otros sistemas por archivo y no las exige; el diseño por handler las deja posibles como canal delgado sobre el mismo pipeline. | D19 lo aclara | §16.5 |
| SP28 | La vía vieja se llama «Carga con plantilla» (D11 lo deja como supuesto) en el menú, el historial y la API. El módulo de entrada es solo una pista: pesa como desempate en R/K, nunca filtra destinos (D11). | D11 | §2.4, §3.3, §14.2 |
| SP29 | Tope acumulado de Vex por conversación: las filas confirmadas en el chat (por Vex, Vexi o voz) suman en una ventana de 24 h por conversación (reserva atómica); al pasar de 500, el resto va por enlace. Con esta regla, 300 clientes y horas después 300 productos en la misma charla obligan al enlace. | Interpretación de D7 («hasta 500 filas») para que el troceo en tandas no esquive el tope | §10.3, u5-12a |
| SP30 | Gastos (`expenses`) desde Vex siguen D13 al pie de la letra: nacen `pending` y sin asiento (el asiento nace al aprobarlos una persona en Gastos, H19), así que no son alto impacto y Vex los confirma en el chat dentro de 500 filas. Una foto o un PDF de recibo leído por IA va al Importador como toda tabla leída por IA (SP25). No hay lista de destinos que fuercen el enlace (`IMPORT_VEX_HANDOFF_TARGETS` no existe). | D13 «alto impacto = SOLO inventario/stock y contabilidad» | §5.2, §10.3, K23, u0-03, u3-15, u5-12a |
| SP31 | Accesos de empleados creados por el importador: usuario `pending_verification` (el enum `user_state_enum` no tiene `pending`, `schema.prisma:5984-5990`) con contraseña aleatoria no comunicada y correo de restablecimiento (`provisioning: 'invite'`, u3-06); la vía vieja sigue creando usuarios `active` con contraseña fija (`employees-bulk.service.ts:950`) y se abre ticket aparte (R-K19). D13 no cambia: crear accesos se confirma en el chat. | Llevar la contraseña fija a 50.000 filas y al chat es un riesgo de seguridad (ítem 2) | §11, u0-06, u3-06 |
| SP32 | Guarda dura de D13 para lotes de Vex: `propose_write_batch` con más de `VEX_CHAT_MAX_STOCK_STEPS = 5` pasos `adjust_stock` no se propone y devuelve el enlace al Importador; con 5 o menos, la tarjeta sigue igual. Vex tampoco alcanza toda ruta mutante de `store/imports/**` que no sea `chat` (§10.3: `ai-read`, `ai-resume`, `reread`, `pages/exclude`, `layout`, `header`, `tables`, `rows`, `split`, deshacer y «Continuar»): llevan `importer_only` (u5-12a). | D13 (stock = alto impacto) sin romper ajustes puntuales en el chat | §10.3, u5-12a, u5-12b |
| SP33 | Ajustes de inventario de la organización viven en ORG_ADMIN y el importador en STORE_ADMIN: su «Importar» (u5-19) pide elegir una tienda de la organización a la que la persona tenga acceso de administración, abre el importador de esa tienda con `context.scope = 'organization'` y el run se ancla a ella (§4.1). El run escribe, como la vía vieja, en bodegas de cualquier tienda de la organización y en la central: tenencia por `organization_id` con `enforceLocationAccess({ allowCentral: true })`, cada ajuste con el tenant de la tienda de su bodega, locks en cada tienda afectada y permiso `organization:inventory:adjustments:create` (u2-05, u3-19). Sin ninguna tienda accesible solo se ve «Carga con plantilla». | D11 pide «Importar» en cada módulo; el run siempre tiene `store_id` | §2.3, §5.3.2, §14.2, u2-05, u3-19, u5-19 |

---

## Historia de usuario

**Como** dueño, administrador o contador de una tienda en Vendix (panel STORE_ADMIN, vhost `https://<tienda>.vendix.com`), **quiero** soltar en un solo lugar cualquier archivo con mis datos (el Excel de mi sistema anterior, un CSV, mi balance de prueba, la foto de una lista o un PDF), **para** que Vendix entienda qué es, me muestre todo organizado por módulo y con sus relaciones, me deje corregirlo, lo cargue de una vez y me permita deshacerlo durante 7 días, sin perder la carga clásica de cada módulo.

**Pasos en pantalla (camino feliz)**
1. Voy a **Productos** → menú de opciones → **«Importar»** (`upload-cloud`). Se abre el **módulo de Importación Inteligente** (pantalla propia) con «Productos» como pista: si el archivo trae clientes u otras entidades, las detecta igual (D11). La opción **«Carga con plantilla»** sigue ahí y abre el modal de siempre (D4). También entro por **Configuración → Importación inteligente** sin contexto, o desde **Vex**.
2. Arrastro `inventario_siigo.xlsx` (3 hojas), `proveedores.csv` y la foto de una lista de precios. Para la foto veo la tarjeta «Leer 1 imagen con IA · usa ≈ 0,1 % de tu saldo de IA», con el aviso de que la imagen va completa al proveedor de IA y que le pedimos no guardarla, y pulso **«Leer con IA»** (D1, D3, D10, D14).
3. Veo **«Analizando»** con *Leyendo archivos → Leyendo con IA → Detectando estructura → Clasificando → Relacionando* y un tiempo estimado; el chip «IA usada» sube en vivo.
4. En **Revisar**, el bloque «Archivos» dice «Detectado: exportación de Siigo · Productos» y marca la hoja «Resumen» como «No se importa: totales»; veo el mapa *Productos (412 filas) → Categorías (18 nuevas)*, *Proveedores (23)*, *Stock inicial (en la fila de cada producto)*, las tablas editables, la página de la foto junto a sus filas y las celdas dudosas marcadas.
5. El sistema no sabe si la columna Cantidad es **stock inicial** o **conteo**: me muestra ambas opciones con su explicación en la tarjeta de esa columna y elijo (R8); «Qué hacer» de Productos viene en «Crear», y cada producto que ya existe queda en «Dejar como está» hasta que yo elija otra cosa (§18.4.3). Como es stock, nunca decide solo.
6. Corrijo dos precios, reviso el antes → después de los productos que ya existían, resuelvo «7 SKU se repiten en el archivo» con «Quedarme con la última» (quedan 405 productos) y pulso **«Cargar 446 registros»** (405 productos, 18 categorías y 23 proveedores). El modal dice «Cargar no usa IA» y «Podrás deshacer durante 7 días, salvo lo que ya tenga movimientos posteriores».
7. Veo **«Cargando»** con barras por módulo y «Detener». Al terminar veo «Importación #N terminada» en mi campana (no en la de otras personas de la tienda); el archivo original queda guardado y lo puedo descargar (D21).
8. El resultado muestra creados, actualizados, omitidos, errores descargables y **«Deshacer importación — disponible hasta el 15 dic»**.
9. Como contador, en **Contabilidad → «Importar»** subo mi PUC, mi balance de prueba al 31/12 y mi cartera (aunque la tienda aún no tenga PUC ni periodo de ese año: los crea el mismo run antes del asiento): veo «Débitos = Créditos, diferencia 0» y la tarjeta «¿Tus saldos contables ya incluyen el inventario y la cartera?»; respondo «Sí», cargo y obtengo el asiento «Saldos iniciales al 31/12/2026» publicado, con la cartera cargada sin asiento propio (D9, D17).
10. En **Compras → «Importar»** suelto el PDF de una factura de proveedor: la carga crea la orden de compra en «Borrador» y el stock no cambia (D18).

**Criterios de aceptación observables**
- Un solo componente acepta Excel, CSV, PDF, imágenes, JSON y texto pegado, con uno o varios archivos, en todos los planes (D3).
- Nada se escribe en mis datos antes de pulsar «Cargar».
- Cada fila se puede editar o excluir y cada tabla se puede mover de módulo; una fila que actualiza un registro muestra antes → después; stock y contabilidad nunca se eligen en silencio.
- Siempre veo etapa, porcentaje y tiempo estimado, y puedo cancelar.
- Antes de leer fotos o PDF escaneados con IA veo su costo estimado contra mi cuota (un PDF con texto no muestra tarjeta ni usa IA) y nada se lee con IA hasta que pulso «Leer con IA» (o elijo páginas, o «Seguir sin IA»); el clasificador se cobra sin tarjeta previa: Analizando muestra su estimado junto al chip «IA usada» («Reconocer tus columnas usa ≈ 1 % más», literal de §14.9). Si la cuota se agota a mitad, no pierdo lo ya leído y, si compro una recarga, sigo con «Reanudar ahora».
- Una exportación de Siigo, Alegra, World Office o Loggro se reconoce como tal («Detectado: exportación de Siigo · Productos» en el bloque «Archivos») y se normaliza sin preguntar lo que el perfil ya sabe (D19).
- Con un plan de tope 0 veo «Tu plan no incluye saldo de IA» con «Seguir sin IA» y «Escribir a mano»; sin IA puedo mapear todo a mano, también en el celular: columna → campo, tabla → módulo, relaciones y tipo de movimiento; Excel, CSV y PDF con texto se importan completos (D20).
- Desde Vex, con ≤ 500 filas sin stock, contabilidad ni tablas leídas por IA (SP25), confirmo en el chat aunque actualice registros existentes o cree accesos de empleados (D13); si no, recibo el enlace al Importador con todo listo (D7).
- Puedo deshacer durante 7 días; lo bloqueado se explica con su fila de origen (D2).
- Con un balance descuadrado «Cargar» no avanza y muestra la diferencia; la tarjeta «Cuadrar contra 370505 (Apertura: patrimonio)», editable, agrega la línea «Cuadre de apertura» solo si la confirmo (D16). Con «Sí» en la tarjeta de D17, stock y cartera se cargan sin asiento; con «No», cada documento lleva su asiento de apertura (D17).
- Antes de leer una foto o un PDF escaneado, la tarjeta muestra el aviso de privacidad que envía el servidor (la imagen va completa al proveedor de IA y, si el proveedor lo admite, se pide no guardarla); un PDF con texto no lleva aviso (D14).
- Una factura de proveedor leída de un PDF o una foto queda como OC «Borrador», sin stock ni contabilidad; deshacer la cancela (D18).
- Cada módulo con carga masiva o escáner muestra «Importar» y lo que trae su archivo se carga y se deshace por el importador (POP y Remisiones reciben sus líneas en su asistente con «Llevar al asistente»; un XML UBL pasa a Documentos recibidos); lo que no tiene módulo (ventas anteriores, activos fijos…) queda en «Datos del sistema anterior», de solo consulta (D21).
- La «Carga con plantilla» de cada módulo funciona igual que hoy (D4).
- Iconos del sistema (`app-icon`), nunca emojis. `apps/mobile` no se toca.

---

## Specs

Cada S# cita lo que cubre. Las frases entre comillas son de Rafael, sin cambios.

- **S1 · Módulo inteligente y mundial** (cubre R1, R9). «MÓDULO DE IMPORTACIÓN INTELIGENTE», no «un módulo bárbaro donde se suben cosas»; «mundial»: «LA funcionalidad principal de Vendix». → §3, §7, §12, §14.
- **S2 · Ubicación, botón por módulo y Vex** (cubre R2, D11; con D4). «submódulo de Configuración», botón «Importar» que abre «el mismo importador» con el contexto ya puesto; «Vex también puede usarlo». D11: «Importar» lleva al **módulo de Importación Inteligente** (pantalla propia), que «detecta automáticamente qué se quiere importar» aunque se entre desde otro módulo y permite «multi-importaciones masivas»; el contexto es solo una pista; la vía vieja sigue al lado como «Carga con plantilla» y su modal no cambia (el aviso del importador va fuera del modal). En E1 todos los módulos con carga masiva o escáner muestran «Importar» (SP4, u5-08, u5-09, u5-19); en Bancos y Segmentos CRM su botón de hoy pasa a «Carga con plantilla» junto a «Importar», y Gastos recibe «Importar» junto a «Escanear Factura», que no cambia. → §2.4, §3.3, §10, §14.2.
- **S3 · Input único** (cubre R3). «Un único input» para «Excel, CSV, PDF, imágenes, JSON, texto pegado, exportes de otros sistemas», «uno o varios archivos a la vez». → §3.1, §7, §14.2.
- **S4 · Gateway con módulos y relaciones** (cubre R4). «detecta qué tipo de dato es y cómo procesarlo»; «IA, análisis directo de datos y clasificadores rápidos»; estructura «según los módulos de Vendix y sus relaciones». → §3, §5.
- **S5 · Vista previa completa y editable** (cubre R5). «mapa de relaciones, estructura detectada, tablas de registros por módulo, todo lo encontrado en los archivos»; «Todo editable antes de confirmar». Regla de oro: nada se escribe en tablas de negocio antes de confirmar. La estructura detectada se ve por archivo y hoja (bloque «Archivos») y toda actualización muestra antes → después. → §3.1, §14.3.
- **S6 · Progreso** (cubre R6). «análisis, precarga y carga, con barras y tiempo estimado que tranquilicen». → §13, §14.2.
- **S7 · Alcance global con convivencia** (cubre R7, D4). «TODAS las operaciones masivas actuales o futuras… deben usar y soportar ESTE único input». Con D4: las actuales se pueden hacer también por el importador y las futuras solo por él (SP1, guardarraíl). Completa en E1: todos los destinos con carga masiva vieja tienen handler (u3-14 a u3-20, SP4). → §2.2, §3.6, §5, §16.1.
- **S8 · Tipo de movimiento** (cubre R8; con D20). «alta, actualización, ajuste de inventario, carga de saldos, etc.»; «Si no puede determinarlo con certeza, muestra las opciones posibles para que el usuario elija». Sin IA, la persona elige el tipo de movimiento de cada tabla (D20). → §3.3, §5.2, §14.3.
- **S9 · Clasificador configurable y cascada** (cubre R10, R11, R12). JEV vía OpenRouter Decisions API «o cualquier clasificador equivalente», «configurable en el motor», «sin fijar modelo»; cascada «reglas/encabezados conocidos → caché → clasificador → LLM solo si hace falta → usuario cuando la confianza es baja». → §3.3.
- **S10 · Usos y costo del clasificador** (cubre R13). «usos adicionales del clasificador (mapeo de columnas, relaciones entre archivos, validación) y su costo por importación». → §3.3, §8.
- **S11 · IA contra la cuota de la tienda, en todos los planes** (cubre D1, D3). «toda la IA (clasificador y LLM) descuenta del pool o la cuota de IA de la tienda»; «todos los planes con todas las capacidades; el costo de IA lo limita solo la cuota». Las llamadas del importador usan `planGate: 'state_only'` (lista cerrada de apps `import_*`): una tienda Starter con `async_queue` apagado lee PDF y fotos (u1-02). → §8.
- **S12 · Deshacer 7 días** (cubre D2). «deshacer todo (altas, actualizaciones, stock y asientos) durante 7 días, salvo lo que ya tenga movimientos posteriores». → §9, §6.6.
- **S13 · Convivencia** (cubre D4). «Los importadores viejos… quedan activas de igual forma para ser usados». Un writer por entidad, sin cambio de comportamiento en la vía vieja, auditoría distinguible. → §2.
- **S14 · Original y retención** (cubre D5, D15, D21). D21 reemplaza D5: el archivo original se conserva mientras exista la tienda y el dueño lo puede eliminar. Lo demás sigue D15: «pasados 7 días solo queda el rastro sin datos personales»; «filas y antes/después se borran», también las filas de muestra del clasificador (u2-11). D21 manda sobre D15 solo en el archivo histórico. → §4.4, §11.3, §18.2.
- **S15 · 50.000 filas, listo para crecer** (cubre D6). «tope de 50.000 filas, con el diseño listo para crecer». → §12.
- **S16 · Vex con la regla de 500 filas** (cubre D7, D12, D13). «Vex confirma en el chat hasta 500 filas y sin decisiones de alto impacto; si son más filas o hay stock o contabilidad de por medio, manda un enlace al importador». D13: «alto impacto = SOLO inventario/stock y contabilidad»; sobrescribir registros y crear accesos de empleados se confirman en el chat. D12: Vex usa el importador y las herramientas viejas quedan «solo como respaldo». La regla vive en el servidor y falla cerrada: toda escritura de agente lleva su marca, también al aprobar una tarjeta (u5-12). → §2.5, §10.
- **S17 · Enmascarado al clasificador** (cubre D8). «encabezados y hasta 5 filas de muestra ENMASCARADAS (documentos, correos, teléfonos y nombres de personas)». → §3.4.
- **S18 · Contabilidad en la primera entrega** (cubre D9, D16, D17). «saldos iniciales, PUC, asientos» en la PRIMERA entrega. D16: descuadre «se rechaza por defecto, con línea de cuadre opcional» a «Apertura: patrimonio» (370505) «visible y confirmada en una tarjeta». D17: «si sí, stock y cartera se cargan sin asiento». → §5.3.4, §6.
- **S19 · PDF y fotos para todos los módulos en la primera entrega** (cubre D10, D14, D18). «PDF y fotos para TODOS los módulos desde la primera entrega, con el lector genérico». **Completa en E1** para todos los módulos (SP3, SP4), incluida compras desde factura (u4-07), cuya OC «queda en borrador» (D18), gastos y extractos (u3-15, u3-14). D14: imágenes y escaneados se leen completos, con aviso en la tarjeta de costo y no-retención pedida en cada llamada (u1-02, u4-02); el texto libre sale enmascarado. → §7, §16.1.
- **S20 · Seguridad, aislamiento y auditoría** (deriva de R2, R9 y del pedido del 3-dic, punto 7 y 9; supuesto). Aislamiento por tienda (`runIsolated`, nunca `run`), permisos por handler, archivos cifrados, auditoría (quién, qué, cuándo, desde qué archivo). → §4.5, §11.
- **S21 · Sin `apps/mobile`** (regla de la casa). Ninguna unidad lo toca.
- **S22 · Plan que abarca todo** (cubre R14). Este documento, con unidades listas para orquestar y trazabilidad completa. → §16, matriz final.
- **S23 · Migración desde otros sistemas en la primera entrega** (cubre D19, R3, R4). «subir importaciones en cualquier formato desde otros sistemas»: exportaciones de Siigo, Alegra, World Office, Loggro y Excel propios entran por el mismo pipeline; el nivel R reconoce el sistema de origen por perfiles versionados (encabezados, hojas, formatos de fecha, monto y NIT) y aplica su mapeo y normalización sin IA; lo no reconocido sigue la cascada con IA (K/L), y el formateo asistido por IA es la pregunta `format` de K por columna dudosa (fecha, decimal, unidad o partición), aplicada de forma determinista y disponible a mano sin IA (u2-02, u2-04). Sin API pública ni importación programada (SP27). → §3.3, u2-12.
- **S24 · 100 % usable sin IA** (cubre D20, D3). «SIEMPRE puede mapear todo manualmente (columnas → campos, entidades, relaciones y tipo de movimiento) sin ninguna IA»; con tope 0, «Tu plan no incluye saldo de IA» con «Seguir sin IA» y «Escribir a mano». Excel, CSV y PDF con texto nativo se importan completos sin una sola llamada de IA, incluida una factura de proveedor en PDF con texto (tabla cruda y encabezado sin IA, u4-01). → §3.3, §8.5, §14.3, u2-04, u5-03.
- **S25 · Nada se pierde** (cubre D21). «Si el sistema anterior me da todos los datos de mi empresa… pasarlo todo completo aunque sea solo para lectura»; «todo es todo.. hasta asientos». Cada fila y cada columna del archivo queda en un módulo, en el archivo histórico o en ambos, con su motivo. En B1 lo cumplen el original guardado y el resultado por fila; en O6, el archivo histórico consultable. → §18.2, §18.3.
- **S26 · Cuadre** (cubre D21). **S26a, recuento por tabla** (B1): definición única en §18.1. **S26b, totales contra el sistema anterior** (O6): unidades, cartera, saldos, débitos y créditos; sin dato de origen no se afirma que cuadra. → §18.1, u6-21a, u6-21, u6-13.
- **S27 · Entrega básica útil** (cubre D21, R21-2 = A, R21-3 = C). Excel y CSV de productos, existencias, clientes y proveedores, de principio a fin y sin IA: crea lo nuevo y muestra los repetidos sin tocarlos. → §18.4.

---

## Contradicciones entre las partes y cómo se resolvieron

Prevalece lo de esta tabla sobre el texto de §2–§15 cuando difieran; los pasajes afectados ya se ajustaron.

| # | Tema | Parte(s) en conflicto | Resolución |
|---|---|---|---|
| K1 | Migración | B: reescribir el mismo archivo F0. C: nueva migración con timestamp posterior. D: migración aditiva aparte | **Migración aditiva.** `20270303090000_import_gateway_tables` y `20270315090000_import_gateway_tables_v2` ya están publicadas y no se tocan; todo cambio nuevo va en otra migración, posterior a la última de `develop` (§16.1). Unidades u1-01, u6-01, u6-21a, u6-20, u6-26, u6-21 y u6-02. |
| K2 | Columnas de deshacer | C: `undo_status`, tabla `import_run_effects`. D: `revert_status`, efectos dentro de `receipt`, `compensation`, tabla `import_reverts` | Se usan **ambas tablas**: `import_run_effects` (C; efectos indexables para detectar movimientos posteriores) e `import_reverts` (D; cada operación de deshacer). En `import_run_items`: nombres de D (`revert_status`, `revert_reason`, `revert_message`, `revert_id`) + `movement`, `group_key` (D) + `table_id`, `row_ref`, `normalized_row`, `after`, `applied_at` (C). `receipt` queda solo para aprovisionamiento y cartera; las compensaciones van en `import_run_effects.compensated_by_ref_id`. Ver §4.6. |
| K3 | Traza en `bulk_upload_logs` | A (C3): el nuevo no escribe ahí. C (§11.5): escribe una fila resumen `upload_type = 'import'` | **A**: no se escribe; el historial une `bulk_upload_logs` e `import_runs` con columna «Vía». Así no cambian los contadores ni la huella de duplicados de la vía vieja (D4). |
| K4 | Locks | A (C5): el nuevo toma el mismo lock por tienda + tipo. C: lock propio `import` + los viejos comprueban el lock `import` | **A + lock propio, sin `BulkUploadJobLockService`** (su `acquire` usa `logId` numérico, `bulk-upload-job-lock.service.ts:22-49`): el importador escribe en las mismas llaves un valor `import:<public_id>` y toma además su lock de tienda (SP6, §3.2). Los importadores viejos no cambian; sus caminos síncronos no toman lock y solo los cubre la sonda (R-K3). |
| K5 | Retención del staging | C: filas `ok` se borran al cerrar la carga; la fila aplicada vive en `import_run_items.normalized_row`. D: el staging vive 7 días | **C**. Filas con error o excluidas: 7 días. |
| K6 | Momento del borrado de la copia de trabajo (el original queda en el archivo histórico, §18.2) | B: al pasar a `completed`, `partial`, `failed`, `cancelled`, `expired`. C: `partial` solo al «cerrar» | **B**: al salir de `applying` hacia un estado final (no al volver a `ready`, SP7), y en cancelación, vencimiento o fallo de análisis. Reanudar, deshacer y soporte no usan el original (§11.3 punto 6). |
| K7 | Botón del módulo | A: dos ítems del menú, «Importar» + «Carga con plantilla». E: botón con menú «Importador inteligente» / «Plantilla clásica». §2.4 agregaba una franja dentro del modal viejo | Diseño base **A** (el menú de opciones no admite submenús, `options-dropdown.interfaces.ts:98-109`); confirmado por **D11** («Carga con plantilla», SP28; «su modal de hoy no cambia»: sin franja, aviso descartable en la lista, u5-08). Socios conserva «Carga masiva (IA)» y Plan de cuentas recibe un botón «Importar» (no tienen «Carga masiva» que renombrar). En Bancos y Segmentos CRM el botón suelto de hoy pasa a «Carga con plantilla» y a su izquierda va «Importar»; Gastos solo tiene «Escanear Factura», que no cambia, y recibe «Importar» (u5-19). En listas con una sola acción, «Importar» va como botón `outline` junto a ella; en listas con menú, tras la acción de creación (§14.2). El historial usa el mismo nombre (SP28). `ImportLauncher` de E queda como servicio de navegación. |
| K8 | Writer de asientos | A (C1): reutilizar `JournalEntriesService.importEntries` (borrador). D: `create` + `post` | **A, un solo writer**: `importEntries` (`journal-entries.service.ts:875`) recibe `{ tx?, post?, entry_type?, source_type?, source_id? }` (`source_id` número o arreglo, uno por asiento, por la unicidad de origen de SP15) con valores por defecto que dejan igual la vía de Vex y el handler viejo; saldos iniciales (u3-10, dueño del cambio) y asientos históricos (u3-11) lo usan dentro de la transacción del runner. Unicidad de saldos iniciales por entidad contable (sin importar la fecha) solo con `enforce_opening_uniqueness` (apagada por defecto; la enciende el importador, SP24). `apply_fiscal_import`: igual hasta u5-14; desde u5-14 responde con el enlace (SP16). |
| K9 | Contratos | B-02, C-02, D-02 y E-02 editaban los mismos archivos | Una sola unidad dueña (u0-03); los campos que necesiten unidades posteriores entran ahí. |
| K10 | Cobro del clasificador | B-04 y E-01 duplicados | Una unidad (u1-02). |
| K11 | Numeración R | B citaba R13 para «plan que abarque todo» | Es **R14**; R13 es usos/costo del clasificador. |
| K12 | Reanudación tras pausa de IA (E-Q2) | E la dejaba como pregunta | Supuesto **SP8**: no cambia el diseño. |
| K13 | Categorías e impuestos al deshacer | DUDAS f0-07 recomendaba no restaurarlos | **Se restauran** con guarda de `after_hash` (D2 «deshacer todo»). |
| K14 | Unidad de deshacer de stock | B-08: «ajuste con motivo Reversión», D: compensación sin evento + reversión del asiento original | **D** (si no, la reversión se contabiliza contra 5295 y no contra 3105, H7 de §5.1): compensación con `createAdjustmentInTransaction` como `manual_correction`, `reason_code: 'import_revert'`, sin llamar a `emitInventoryAdjusted`, con documento visible en Ajustes; el trigger de Flujos `inventory.adjusted` se registra igual que en la vía vieja, y en la compensación lleva `reason_code = 'import_revert'` para que un flujo pueda excluirla (u3-05); `stock_levels.cost_per_unit` y el `cost_price` que reescribe `calculateCostOnReceipt` (`costing.service.ts:501-620`) se restauran con el efecto `cost_price_change` si nadie los cambió después; si no, `blocked/changed_after_import` (u3-05); el asiento original se revierte con u3-02 si existe, se bloquea con `entry_pending` si está en reintento; las capas de costo quedan como estaban (solo baja la capa del run; un sobrante no toca capas; una salida las repone) o el ítem queda `blocked/cost_layer_consumed` (u3-05). |
| K15 | Herramientas viejas de Vex | A (Q-A2) y E (respaldo) | Compatibles: Vex usa `import_*`; `bulk_*` y `*_fiscal_import` siguen registradas (D4). Por **D12** Vex no las ofrece en conversaciones nuevas (solo respaldo). |
| K16 | Historial | A: «Historial de cargas» se mantiene. F0: `/admin/settings/bulk-uploads` redirige al historial del importador | Una sola página (Configuración → Importación inteligente → Historial) con ambas fuentes; la ruta y el ítem viejos llevan a ella. |
| K17 | Base de citas | D y E leyeron `develop` local (309 commits atrás) | SP19: reverificadas; cada unidad reverifica sus citas contra la rama. |
| K18 | Nombre del motivo de pausa y vida del borrador | `ai_paused` en unas secciones, `ai_quota` en otras; SP12, §4.4 y §4.6 con topes distintos | **`ai_quota`** (y `ai_unavailable` para planes con tope 0); borrador 24 h + una extensión hasta 72 h; original nunca más de 72 h. Fijados en u0-03 (SP8, SP12). |
| K19 | Contrapartida de saldos y cartera | 3105 en §6.4, 3705 en Q16; cuentas de 4 dígitos que no aceptan movimiento (`colombia-puc.data.ts:17`) | `payment.received.accounts_receivable` y `ap.payment.accounts_payable`, que ya existen, y una nueva, `opening_balance.equity` (370505 por defecto, «Apertura: patrimonio»). El importador no calcula el resultado del ejercicio (§6.3). Resueltas con `AccountMappingService` y validadas en la vista previa como hojas que aceptan movimiento (u3-10; uso en §6.3, §6.4, u3-12). |
| K20 | Reversión contable | v2: writer nuevo `ImportEntryReversalService` porque `void` «pierde terceros» | **Adaptador sobre `voidEntryWithReversal`** (`journal-entry-flow.service.ts:88`): ya copia terceros, fija `source_type: 'reversal'` y `reversal_of_entry_id`, acepta periodo y fecha y corre en la transacción del llamador (nómina ya lo usa). Periodo cerrado → P-FQ6.2 B o bloqueo `period_closed`/`declaration_presented` (u3-02). |
| K21 | Runner de specs | v2: runner nuevo `test:imports` + typecheck por unidad (Q18) | Ya existe `jest.isolated.config.js` (CI); Q18 retirada; u0-02 es una línea de `RULES.md` (§16.2). |
| K22 | «Proveedor sin retención de datos» | §3.4, §11.4 y §13.2 lo usaban como compuerta dura (sin K ni visión, `ai_unavailable`); §7.2 decía que no se inventa un campo, y `AIRequestOptions` no tiene campo de proveedor (`ai-provider.interface.ts:43`) ni `chat()` lo envía (`openai-compatible.provider.ts:110`) | **Se pide no-retención en cada llamada; si el proveedor configurado no la admite, la tarjeta no la promete.** K (u2-01) envía `provider: { data_collection: 'deny' }` directo a OpenRouter; la visión (D14) la pide con la opción nueva `providerPreferences` del motor (u1-02), que el proveedor serializa solo si viene y la config es OpenRouter (`isOpenRouterConfig()`, `openai-compatible.provider.ts:72`), y que u4-02 envía en cada lectura. Nunca es compuerta: sin ella K y la visión se llaman igual (con la muestra enmascarada y con aviso). u4-02 prueba además `zdr: true` en staging y anota el resultado en el runbook. `ai_unavailable` queda solo para planes de tope 0 |
| K23 | «Alto impacto» en el catálogo de movimientos | §5.2 marcaba `price_update` y las actualizaciones de precios como alto impacto (enlace de Vex); §10.3 y D13 no | Dos flags en el catálogo (u0-03): `vex_handoff` (D7/D13: solo `initial_stock`, `stock_count`, `stock_adjustment`, `opening_balance`, `chart_upsert`, `journal_entry`, `bank_statement`; gastos no, SP30) y `always_confirm_in_preview` (además precios ±50 %). Vex confirma en el chat un cambio de precios dentro de 500 filas |
| K24 | `source_type` de la cartera de apertura | §6.4 usaba `import_opening` para cartera y balance: un run con ambas cosas se bloqueaba a sí mismo con `IMPORT_TABLE_OPENING_EXISTS` y «Reemplazar» revertía asientos de CxC vivas | `import_opening` solo para el balance; `import_opening_receivable` e `import_opening_payable` para la cartera, en `SOURCE_TYPE_CATALOG` (u3-10); `enforce_opening_uniqueness` mira solo `import_opening` |

---

## 2. Inventario de hoy y matriz de convivencia (cubre R2, R3, R7, R14, D4, D11, D12, D13; toca D1, D2, D5, D6, D7, D9, D10 · S2, S7, S13, S16, S19)

Base: `origin/develop` @ `13e1ef800` (2026-12-07). Detalle completo con `archivo:línea` en `INVENTARIO-IMPORTADORES.md` (carpeta del encargo). `B` = `apps/backend/src`, `F` = `apps/frontend/src/app/private/modules/store`, `FA` = `apps/frontend/src/app`.

### 2.1 Inventario (resumen)

**40 puntos de entrada**: 3 frameworks, 24 importadores de datos (12 tabulares, 12 escáneres IA), 3 de configuración y 10 operaciones masivas. Seis entidades se cargan **solo por Vex**: proveedores, platos, recetas, servicios, estaciones y asientos/saldos iniciales.

| Hallazgo | Evidencia | Consecuencia (con D4) |
|---|---|---|
| Tres frameworks reutilizables: A) bulk-import de Vex (handlers `dryRun`/`applyPage`), B) jobs durables + bitácora, C) escaneos IA + lector común `ai-ingest` | `B/domains/store/bulk-import/bulk-import.types.ts:343-356`; `B/domains/store/bulk-uploads/bulk-upload-job.types.ts:9-48`; `B/common/ai-scan-jobs/interfaces/ai-scan-job.interface.ts:7-18`; `B/common/ai-ingest/ingest-file.detector.ts:10` | El importador **envuelve** los writers de A, **comparte** clave de lock y huella de B y **construye** el lector genérico (D10) sobre C. Ninguno se apaga. |
| Writer de asientos y saldos iniciales con cuadre, hoy solo por Vex: 500 filas, todo o nada, en borrador | `bulk-import.types.ts:23,44-47,266-269`; `B/domains/store/bulk-import/handlers/journal-entries-bulk-import.handler.ts:22-60`; `B/ai-engine/tools/domains/fiscal-import-vex.tools.ts:23-40,495-518`; `B/domains/store/accounting/journal-entries/journal-entries.service.ts:875` (`importEntries`) | D9 parte de este writer (C1): `importEntries` gana opciones `{ tx?, post?, entry_type?, source_type?, source_id?, enforce_opening_uniqueness? }` cuyos valores por defecto dejan a Vex igual. La herramienta remite a «la pantalla de importación», que **no existe** (`fiscal-import-vex.tools.ts:116,351`): el importador es esa pantalla. |
| Anulación con reversión reutilizable | `B/domains/store/accounting/journal-entries/journal-entry-flow.service.ts:88` (`voidEntryWithReversal`: `source_type: 'reversal'` + `reversal_of_entry_id`, corre en la transacción del llamador; nómina ya lo usa) | El deshacer contable es un adaptador sobre este método (u3-02). |
| El lector xlsx de C es síncrono en el hilo principal; el de Vexi corre en `worker_thread` con heap y tiempo acotados | `B/common/ai-ingest/sheets/sheet-parser.service.ts:173` (`XLSX.read`); `B/domains/store/vexi/attachment-text-extractor.ts:22-26,365` (`parseXlsxInWorker`: 512 MB, 20 s, 50 MB descomprimidos, 20 hojas) | El importador parsea en `worker_thread` con sus propios topes (§3.2, §12). |
| Importar miembros de segmento CRM: parseo en el navegador, 5.000 identificadores | `B/domains/store/customers/crm/segments/crm-segments.controller.ts:130-140`; `crm-segment-members.service.ts:66,413`; `F/customers/crm/segments/segment-members-modal.component.ts:57,248` | Convive; el importador lo cubre en E1 con u3-20 (fila M12). |
| 12 importadores tabulares con endpoint, modal y plantilla propios; 4 parsean **en el navegador** | p. ej. `F/customers/components/bulk-upload-modal/bulk-upload-modal.component.ts:990` | Siguen tal cual (D4). El nuevo parsea siempre en el servidor. |
| Ajustes de inventario no tienen handler en A | `B/domains/store/bulk-import/bulk-import.module.ts:95-103` | Adaptador nuevo sobre `InventoryAdjustmentsBulkService` (u3-05). |
| `bulk_upload_logs` no guarda detalle por fila ni datos para revertir | `apps/backend/prisma/schema.prisma:2769-2794` | **D2 solo aplica a cargas del importador**; las viejas siguen sin deshacer y la UI lo dice. |
| Lock de jobs por **tienda + tipo**, valor = id numérico de `bulk_upload_logs`, TTL 70 min, liberación compare-and-delete; si el holder no es una fila activa, la vía vieja lo libera y lo roba | `bulk-upload-job.types.ts:35,48`; `bulk-upload-job-lock.service.ts:22-51`; `bulk-upload-jobs.service.ts:288-307` | El nuevo escribe en la misma clave el valor `import:<public_id>` (C5). Los caminos **síncronos** viejos no toman lock (C5, punto 5). |
| El lector común ya cobra IA con una clave de cuota por carga | `B/common/ai-ingest/extraction/ai-extraction.service.ts:70,82,234` | Vía vieja y nueva consumen la misma cuota de la tienda (D1, C7). |
| El worker de escaneos usa `run`; el de cargas, `runIsolated` | `B/common/ai-scan-jobs/ai-scan.processor.ts:45`; `B/domains/store/bulk-uploads/bulk-upload-jobs.processor.ts:37` | El nuevo copia `bulk-upload-jobs.processor.ts` (§4.5). |
| El writer de empleados crea usuarios `active` con contraseña fija y usuario predecible | `B/domains/store/payroll/employees/employees-bulk.service.ts:950` (`bcrypt.hash('Vendix2024!')`), `:951` (`nombre.apellido`), `:991` (`state: 'active'`) | El importador no lo hereda: aprovisiona por invitación (§11.1, fila «Aprovisionamiento de accesos»). La vía vieja no cambia en este plan (ticket aparte). |
| Temporales S3 sin ciclo de vida en 6 prefijos | inventario §6 | D5 rige para el nuevo; para los viejos se propone una regla de ciclo de vida sin cambiar su flujo (A-09). |
| Antecedente de deshacer: pasos de lotes de Vex con inverso declarado y ventana | `B/domains/store/vex/vex.controller.ts:600-617`; `B/domains/store/vex/services/write-batch-compensation.service.ts:69` | Patrón para D2 (§9). |

### 2.2 Principios de convivencia (D4)

D4, textual: «Los importadores viejos que hacen la función de carga masiva desde sus respectivos módulos quedan activas de igual forma para ser usados». R7 se lee sin contradecir D4: **todo lo masivo actual se puede hacer también por el importador universal, y todo lo masivo futuro entra solo por él**.

| # | Regla | Por qué |
|---|---|---|
| C1 | **Un writer por entidad.** Cada `ImportTargetHandler` (§3.5) envuelve el writer que ya usa la vía vieja (`ProductsBulkService`, `CustomersBulkService`, `EmployeesBulkService`, `InventoryAdjustmentsBulkService`, handlers de A, `JournalEntriesService.importEntries`, `BankTransactionsService`…). Una regla de negocio nueva se agrega en el writer y la ganan ambas vías. Fijados: saldos y asientos = `importEntries` ampliado (u3-10); deshacer contable = `voidEntryWithReversal` (u3-02); **todo** stock y su compensación = `createAdjustmentInTransaction` vía el adaptador de u3-05 (también la columna «Cantidad» de Productos: u3-03 llama a `ProductsBulkService` sin `initialLoad` ni `stock_quantity`, y el runner emite el ajuste como ítem propio con el mismo `group_key`, §5.3); aprobación de ajustes = `requestAdjustmentApprovals` con la opción aditiva `retry_by_requester` (u3-05, §5.3.2). | Una sola versión de la verdad (R4) sin romper lo viejo (D4). |
| C2 | **Sin cambios de comportamiento en la vía vieja.** Antes de envolver un writer, u0-06 fija pruebas de caracterización (entrada → salida, contadores, errores), incluidos `products-bulk-import.handler.ts`, `products-bulk.service.spec.ts`, `memberships-bulk-import.handler.ts`, `menu-items-bulk-import.handler.ts`, `importEntries` vía Vex, `inventory-adjustments.service.spec.ts`, la vía de empleados con su contraseña de hoy y el gate de aprobación. **Un spec de caracterización nunca está en los `files` de la unidad que cambia el writer que vigila:** esa unidad escribe specs nuevos (p. ej. u3-05: `inventory-adjustments-bulk.service.parsed-rows.spec.ts`). Todo gancho (ids creados, `tx`, `post`, `issue_date`, `emit_accounting`, `retry_by_requester`, `provisioning`, `db?`) es un **parámetro opcional** cuyo valor por defecto deja la vía vieja igual. **Tenant con `ctx.tx`:** un writer que recibe `tx` deja de pasar por el scope de `StorePrismaService` (§4.5); toda lectura o escritura que hoy usa `this.prisma` scoped (p. ej. `products-bulk.service.ts:1396,2430,2464,3207`) lleva `store_id`/`organization_id` explícito al recibir `tx`, y el spec de dos tiendas con el harness de u3-01 (`apps/backend/test/imports/two-store.harness.ts`) es obligatorio para **todo** handler. | D4: lo viejo sigue «de igual forma». |
| C3 | **Traza solo en el nuevo.** El nuevo registra `import_runs`/`import_run_items`; la vía vieja sigue escribiendo solo `bulk_upload_logs`, y el nuevo **no** escribe ahí para no inflar sus contadores ni su huella. | Auditoría separable sin migrar datos viejos. |
| C4 | **Archivo repetido entre vías.** La huella vieja no es el sha256 de los bytes: para hojas (incluido CSV, que también lee con `XLSX.read`) es el sha256 de las filas normalizadas (`computeBulkFileFingerprint`, `B/domains/store/bulk-uploads/bulk-file-fingerprint.util.ts:33-55`; opciones en `:39-48`). `import_sources` guarda `sha256` (bytes) y `content_fingerprint`. **Paridad exacta:** el `worker_thread` del extractor llama a la **misma** función sobre el buffer cuando el archivo tiene ≤ 10.000 filas (tope de la vía vieja, `products-bulk.service.ts:91`); por encima, `content_fingerprint = NULL` y solo se compara `sha256` contra corridas propias. La función decide la lectura por la extensión (`bulk-file-fingerprint.util.ts:37`): recibe el nombre original **saneado** (como `normalizeUploadFileName`, `B/domains/store/bulk-uploads/bulk-upload-logs.service.ts:112-113`), nunca el enmascarado. Relee el libro completo, así que entra en el presupuesto de memoria del hilo (§3.2). Spec de paridad en u1-04 con fechas, números con formato, CSV con `;` y xlsx re-guardado. El historial muestra ambas fuentes con la columna «Vía» (§2.6). | No se carga dos veces lo mismo por caminos distintos. |
| C5 | **Exclusión mutua con los jobs viejos sin tocar su código.** Detalle en la lista C5 bajo esta tabla. | Sin carreras entre los jobs de ambas vías; lo síncrono queda declarado, no prometido. |
| C6 | **Mismos permisos.** El nuevo exige por handler y por movimiento el permiso de la vía vieja (`bulk-upload-log.types.ts:68-81`; `bulk-import.types.ts:34-48`) más el del importador. Tabla única de permisos por destino, para cargar y para deshacer: §5.5. | Nadie gana con el nuevo un permiso que no tenía. |
| C7 | **Cuota de IA única** (D1, D3): ambas vías descuentan de la misma cuota/pool de la tienda; el nuevo muestra el estimado, la vieja sigue como hoy. | Sin doble cobro. |
| C8 | **Límites propios por vía.** Vieja: 10.000 filas (`products-bulk.service.ts:91`); Vex viejo: 500 (`bulk-import.types.ts:5`); nuevo: 50.000 (D6); Vex con el nuevo: 500 en el chat (D7). | Los topes viejos no se tocan. |
| C9 | **Deshacer (D2) solo para corridas del nuevo.** Lo que escribe la vía vieja cuenta como «movimiento posterior» si toca algo que importó el nuevo: movimientos por índice de fecha y, para registros `created`/`updated`, comparación del estado actual contra `after`/`after_hash` (§9.3); si difiere, el ítem queda `blocked` con `changed_after_import`. | No se promete deshacer lo que no tiene datos para deshacerse. |
| C10 | **Guardarraíl R7.** Prueba de arquitectura (u0-05) sobre los metadatos de Nest. **Candidato** = handler `POST`/`PUT`/`PATCH` con `FileInterceptor`/`FilesInterceptor`/`FileFieldsInterceptor`, o cuyo DTO tenga una propiedad arreglo con `@ArrayMaxSize` > 100 o sin él. Cada candidato debe estar en **una** de tres listas, cada entrada con motivo: `bulk` (carga masiva de hoy, congelada), `transactional` (líneas de **un** documento) o `not_bulk` (avatar, logo, un adjunto). Las listas iniciales las genera un script de u0-05 (`I/architecture/bulk-endpoints.inventory.ts`) y se revisan a mano una vez; después, un candidato nuevo fuera de las listas hace fallar la prueba. | R7 sin apagar nada (D4) y sin atrapar endpoints transaccionales. |

**C5 en detalle** (fuente única de los locks; §3.2 y §13.2 la citan):

1. **Misma clave, otro valor.** `bulk-upload:active:{store_id}:{type}` (`bulkJobLockKey`, `bulk-upload-job.types.ts:48`) con valor `import:<public_id>`, escrito por `ImportApplyLockService` con `SET key value EX ttl NX` (no con `BulkUploadJobLockService.acquire`, que exige `logId: number`). El holder no numérico da `Number(...) = NaN → null` (`bulk-upload-job-lock.service.ts:36-37`): la reconciliación vieja no lo roba y responde 409 `BULK_JOB_ALREADY_ACTIVE` (`bulk-upload-jobs.service.ts:118-124`).
2. **Todo o nada.** Al iniciar la carga o el deshacer, el run toma, en **cada tienda en la que escribe** (una sola, salvo los runs de organización de u3-19, que escriben en las tiendas de sus bodegas), el lock de tienda y el de cada tipo viejo que escribe, ordenados por `store_id` y luego por tipo; si falta uno suelta los tomados y queda `queued` (`moveToDelayed` 30 s, tope 120 ≈ 1 h; al agotar, `ready` o `partial` si es continuación, §13.2).
3. **Vida.** TTL 70 min (= `BULK_JOB_LOCK_TTL_SECONDS`, `:35`), renovado cada página con compare-and-expire y liberado con compare-and-delete al salir de `applying`/`reverting`. Un holder numérico huérfano lo resuelve la reconciliación vieja (`bulk-upload-jobs.service.ts:288-307`); el run espera en `queued`.
4. **Tipos por destino** (`IMPORT_LEGACY_LOCK_TYPES`, u0-03): productos (variantes, imágenes, precios) → `products`; **todo lo que escribe stock** (columna «Cantidad» de Productos, ajustes, conteo, stock inicial) → `inventory_adjustments` + `products`, porque el job viejo de productos también escribe stock (`products-bulk.service.ts:1085-1113`); clientes y socios → `customers`; empleados → `employees`; el resto → solo el lock de tienda. Ajustes de organización (u3-19): `inventory_adjustments` + `products` en cada tienda afectada; una bodega central (`store_id = null`) no suma locks de tipo, solo el de la tienda del run.
5. **Alcance declarado.** Los caminos **síncronos** viejos no toman lock (productos `products-bulk.controller.ts:65,168,274`; ajustes `inventory-adjustments.controller.ts:107,181,290,306`; clientes `customers-bulk.controller.ts:73`; empleados `employees-bulk.controller.ts:48,100,190`). Contra ellos protegen la sonda (§9.3) y la reconciliación por `matchKeys` (§13.4); el spec de u3-01 cubre un movimiento escrito por cada uno después de la carga. Riesgo vivo R-K3.
6. **Modal viejo (no cambia, D11).** Con el lock tomado por un run, `POST …/jobs` responde 409 con `job_id: null` y el modal (`F/bulk-uploads/services/bulk-upload-job.service.ts:172-185`) cae a `recall()` (`:207`). u0-06 caracteriza ese comportamiento. La explicación va **fuera** del modal: mientras un run en `applying`/`reverting` tenga el lock del tipo del módulo, la lista muestra la línea «Hay una importación en curso: la Carga con plantilla estará disponible cuando termine · Ver» (`role="status"`, no un banner; texto y forma en §14.2; dueña u5-08) con el dato de `GET store/imports/history?active=true` (§2.6). Criterio de u2-05 en ambas direcciones: job viejo de productos activo → un run de productos **y** uno de conteo quedan `queued`; run aplicando → `POST store/products/bulk/jobs` responde 409 y el lock del run sigue en Redis.

### 2.3 Matriz de convivencia (reemplaza la «matriz de apagado» del v1)

Filas M1–M12 (la letra D queda para las decisiones de Rafael). Todos los destinos tienen handler al cerrar E1 (O3 incluida): `IMPORT_DEFERRED_KINDS` queda vacío (§2.4).

| Importador | Vía vieja (sigue) | Comparte con el nuevo | Cómo se evita duplicar | Traza vieja / nueva | Deshacer D2 | Botones del módulo (§2.4) |
|---|---|---|---|---|---|---|
| M1 Productos | `store/products/bulk/*` + modal + plantilla + export | Writer `ProductsBulkService` vía handler `products` (u3-03); plantilla | El handler llama al writer **sin** `initialLoad` ni `stock_quantity`; el stock de «Cantidad» es un ítem `inventory_adjustments` del adaptador de u3-05 (`source_module = imports:<run>`). Categorías y marcas las crea u3-03 en `ctx.tx` antes de la página, como ítems propios, y pasa al writer los ids resueltos (§5.3.1) | `bulk_upload_logs` (`products`) / `import_runs` | Solo corridas nuevas | «Importar» + «Carga con plantilla» + «Carga de Imágenes» |
| M2 Imágenes ZIP | `store/products/bulk-images/*` + modal | `products-bulk-image.service.ts` cuando el nuevo detecta ZIP por SKU | Adaptador (u3-17, O3); solo entra por ZIP (este destino no se lee de fotos ni de PDF) | `product_images` / `import_runs` | Borra las imágenes que creó el run; reversión y posteriores en §5.3.1 | Se queda su ítem; el ZIP también entra por «Importar» de Productos |
| M3 Clientes Excel | `store/customers/bulk/*` + modal (parseo en navegador) | Writer `customersService.create` vía handler `customers` | El parseo en navegador no se reutiliza | `customers` / `import_runs` | Solo nuevas | «Importar» + «Carga con plantilla» + «Cargar con IA» |
| M4 Empleados | `store/payroll/employees/bulk/*` + modal | Handler `employees` (usuarios + `store_users` + rol), u3-06 | C1, C2; el handler pasa `provisioning: 'invite'` (§11.1); la vía vieja sigue con su contraseña de hoy | `employees` / `import_runs` | Alto riesgo: usuarios aprovisionados (§5, §9) | «Importar» + «Carga con plantilla» |
| M5 Ajustes de inventario | `bulk/*` + modal + `batch`/`batch-complete` | `InventoryAdjustmentsBulkService` (`evaluateRows`, `B/domains/store/inventory/adjustments/inventory-adjustments-bulk.service.ts:264,348`; escritura con `createAdjustmentInTransaction`, `:487,546`) | Adaptador nuevo (u3-05); lock C5; aprobación con `retry_by_requester` (§5.3.2) | `inventory_adjustments` / `import_runs` | Ajuste compensatorio (§9) | «Importar» + «Carga con plantilla» + «Escanear Reconteo» |
| M6 Ajustes organización | `POST organization/inventory/adjustments/bulk` (JSON, 100; `B/domains/organization/inventory/adjustments/org-adjustments.controller.ts:79-81`, permiso `organization:inventory:adjustments:create`) | **No** reutiliza `OrgAdjustmentsService`: llama a `createAdjustment`, que abre su propia transacción (`inventory-adjustments.service.ts:200`), y fija la tienda mutando el contexto (`org-adjustments.service.ts:115-140`). Comparte el writer `createAdjustmentInTransaction` y la validación `enforceLocationAccess({ allowCentral: true })` (`org-adjustments.service.ts:238-241`) | u3-19 (O3), fila «Ajustes de organización» de §5.3.2: tenencia `organization_id = run.organization_id`; una escritura por fila dentro de `runIsolated` con el tenant de la tienda de la bodega (la central, solo con `organization_id`); locks en cada tienda afectada (C5, puntos 2 y 4) | — / `import_runs`, anclado a la tienda desde la que se abre (§4.2 regla 1) | Compensación por ítem, cada una en su tienda (§9.4) | «Importar» en la lista de ajustes de organización |
| M7 Extractos | `transactions/import`, `import/preview` + modal | Parsers OFX/MT940/CSV (`bank-reconciliation/parsers/`) como extractores; writer `createMany skipDuplicates` (`bank-transactions.service.ts:148-151`), que no devuelve ids: el handler los relee por `(bank_account_id, external_id)` en la misma `tx` | u3-14. Idempotente por `external_id` | `bank_statements` / `import_runs` | Borra transacciones no conciliadas | Botones sueltos (§2.4, fila Bancos) |
| E6 Gastos | «Escanear Factura»: escáner de **un** documento (`POST store/expenses/scan`), no carga masiva | Writer de gastos vía handler `expenses` (u3-15) | El escáner no se toca | — / `import_runs` | §9 | «Importar» + «Escanear Factura», sin «Carga con plantilla» (§2.4) |
| M8 Seriales | `serial-bulk-load-modal` + `serial-numbers/bulk` | Writer JSON `serial-numbers/bulk` | Handler sobre el writer (u3-17, O3) | — / `import_runs` | Libera seriales sin uso | «Importar» en la lista de seriales + su modal de hoy |
| M9 POP | `pop-bulk-data-modal` (`F/inventory/pop/components/pop-bulk-data-modal.component.ts`) + `bulk/check-lines` | `check-lines` como validador | u3-16 (O3), dueña de ambos lados: el run cierra con la tabla `document_lines` y **0 escrituras**. Su acción final no es «Cargar» sino «Llevar al asistente», que abre el asistente con `?import_run=<public_id>&table=<table_id>`; el asistente lee las líneas con `GET store/imports/:public_id/tables/:table_id/document-lines` y al tomarlas llama a `POST …/handed-off` (receptor: u5-20) | `purchase_orders` | No escribe; lo guarda el asistente (deshacer = no guardar la OC) | Se queda; «Usar Importación inteligente» en el asistente |
| M10 Remisiones (Excel) | Lectura en `item-picker-step` (`F/dispatch-notes/components/wizard/item-picker-step.component.ts`) | Igual que M9 | Igual que M9 (u3-16), con «Llevar al asistente» de remisiones | `dispatch_notes` | Igual que M9 | «Importar» en la lista de remisiones |
| M11 Asientos/saldos (Vex) | Herramientas `*_fiscal_import` + handler `journal_entries` | `importEntries` ampliado (C1) | Un solo writer. La unicidad del saldo inicial (cualquier asiento vigente de saldos iniciales de la entidad, en cualquier fecha, incluidos los que dejó la vía vieja de Vex, `journal-entries.service.ts:1004-1018`) es regla única de §6.3 y solo se exige con `enforce_opening_uniqueness: true` (el importador; Vex no, D4) | `journal_entries` / `import_runs` | Reversión de asientos, nunca borrado (§9) | **Nuevo** «Importar» en Contabilidad |
| M12 Segmentos CRM | `segments/:id/members/import` + modal | `importIdentifiers` (`crm-segment-members.service.ts:413`) | Handler sobre ese método (u3-20, O3). Una fila por identificador (documento, correo o teléfono) de una hoja, de un PDF con texto o de una foto leída con IA | — / `import_runs` | Quita solo los miembros que agregó el run; reversión y posteriores en §5.3.1 | «Importar» en el segmento + su modal de hoy |
| E1 Clientes IA | `customers/ai-import/*` + modal | Perfil `customer_import_ocr` (`B/domains/store/customers/ai-import/customer-ingest.profile.ts:783`; `customer-ai-import.service.ts:93,184`) | El lector genérico usa el perfil del módulo cuando existe (§7) | `customers_ai` / `import_runs` | Solo nuevas | «Cargar con IA» se queda |
| E2 Socios | `memberships/bulk-scan/*` + modal | Perfil `member_roster_ocr`; handler `memberships` (reutiliza `analyzeRoster`) | Ídem | `memberships` / `import_runs` | Solo nuevas | «Importar» + «Carga masiva (IA)» |
| E3 Conteo | `adjustments/scan/async` + modal | Perfil `inventory_count_ocr` | Ídem; lock C5 | — / `import_runs` | Compensatorio (§9) | «Escanear Reconteo» se queda |
| E4 Factura → OC | `scan*` (5 rutas) + modal | `invoice_ocr*` como extractor para lotes | u4-07; el flujo de una factura no se toca | — / `import_runs` | OC en borrador: se cancela (D18) | «Importar» en Compras + su escáner de hoy |
| E5, E7–E11 | Escaneos por documento o configuración | Perfiles disponibles para D10 | — | — | — | Sin cambio |
| E12 Documentos recibidos | `POST scan` + «Importar XML» (`POST store/received-documents/import/xml`, `B/domains/received-documents/store-received-documents.controller.ts:281`) | Detección de XML UBL → se deriva a E12 (u3-18, O3) | El nuevo **no** escribe documentos recibidos ni los deshace (es fiscal): la tabla `received_documents_xml` queda con 0 escrituras y «Abrir en Documentos recibidos» entrega el objeto al flujo de E12 del lado del servidor. El original del run se borra (D5) **solo después** de que E12 confirme su copia; si la entrega falla, la fuente sigue `stored` hasta el tope de 72 h | — / `import_runs` (0 escrituras) | No aplica | Sin cambio |
| Framework A (`store/bulk-import/*`) | Rutas y herramientas `bulk_*` de Vex | Contrato de handler, mapeo determinista, detector de *prompt injection* (`bulk-column-mapper.service.ts:824,998`) | El nuevo registra los mismos handlers | `bulk_upload_logs` por sesión (`session_id` = `bi_…`, `B/domains/store/bulk-import/services/bulk-import.service.ts:350`) | — | Vex: §2.5 |
| Framework B (`bulk-uploads`) | Cola, tipos, historial | Clave de lock (C5), función de huella (C4) | Cola propia `import-apply` con el patrón `runIsolated` (§3.2) | — | — | El historial pasa a la pestaña del importador con columna «Vía» (§2.6) |
| Framework C (`ai-scan-jobs`, `ai-ingest`) | 11 tipos de escaneo | Detector, lector de hojas/PDF/imagen, extracción con cuota | El lector genérico se monta encima como funciones puras (§4.4, §7) | — | — | — |
| G1–G3, OM1–OM10 | Sin cambio | OM1/OM2: la «actualización» del nuevo usa sus writers | — | — | — | Sin cambio |

### 2.4 Botón «Importar» por módulo: dos vías sin confundir (R2, D4, D11)

**Decisión (D11).** «Importar» no abre un modal del módulo: lleva a la pantalla de Importación inteligente (§14.2) con el módulo como pista. El importador detecta qué trae el archivo aunque se entre desde otro módulo (un archivo de clientes subido desde Productos queda como Clientes) y admite varias entidades y módulos en una misma carga (§3.3, u2-02). La carga vieja queda al lado como «Carga con plantilla». **En E1 todos los módulos con destino muestran ambas vías** (S2 y S7 completas; sin desviación de D10/D11).

Hoy las cargas viven en el menú de opciones de cada lista (`DropdownAction`, sin submenús: `FA/shared/components/options-dropdown/options-dropdown.interfaces.ts:98-109`), con etiquetas distintas: «Carga Masiva» (`F/products/components/product-list/product-list.component.ts:291`, `F/customers/components/customer-list/customer-list.component.ts:377`, `F/payroll/components/employees/employee-list/employee-list.component.ts:91`, `F/inventory/operations/components/adjustment-list/adjustment-list.component.ts:87`), «Cargar con IA» (`customer-list.component.ts:378`), «Carga masiva (IA)» (`F/memberships/members/pages/members-list-page/members-list-page.component.ts:127`), «Importar» (`F/accounting/components/bank-reconciliation/bank-accounts.component.ts:169`). `app-options-dropdown` pinta una sola acción como botón directo y dos o más dentro de «Acciones» (`FA/shared/components/options-dropdown/options-dropdown.component.ts:461-465`).

**Colocación (regla única; dueña u5-09, salvo Gastos y Bancos):**

| Lista | Dónde va «Importar» | Por qué |
|---|---|---|
| Con **una sola** acción hoy (p. ej. «Nuevo Asiento», «Nueva Orden de Compra», «Exportar» en CxP, «Nueva Estación») | `app-button variant="outline" size="sm"` con `upload-cloud`, **fuera** del dropdown y junto a esa acción | Agregarla al dropdown convertiría la acción de hoy en un menú de 2 clics, un cambio que nadie pidió |
| Con menú (dos o más acciones) | Dentro del menú, **en el lugar de la carga de hoy**: «Importar» justo antes de «Carga con plantilla» (que reemplaza a «Carga Masiva»). Sin «Carga Masiva», «Importar» va justo antes del primer ítem de carga con IA o escaneo. Ningún otro ítem se mueve | Las dos vías quedan juntas y nadie pierde la posición de lo que ya usa |

Orden final por lista (spec de u5-09 sobre cada arreglo de `DropdownAction`):

| Lista | Menú resultante |
|---|---|
| Productos | Nuevo Producto · **Importar** · Carga con plantilla · Carga de Imágenes · Edición masiva · Descargar Plantilla con Productos Actuales |
| Clientes | **Importar** · Carga con plantilla · Cargar con IA · Edición masiva · Agregar a segmento · Nuevo Cliente |
| Ajustes de inventario | Refrescar · Escanear Reconteo · **Importar** · Carga con plantilla · Nuevo Ajuste |
| Empleados | Nuevo Empleado · **Importar** · Carga con plantilla · (resto igual) |
| Socios | Refrescar · **Importar** · Carga masiva (IA) · Asignar Membresía |
| Gastos | Categorías · **Importar** · Escanear Factura · Nuevo Gasto |

| Etiqueta | Icono (`app-icon`) | Abre |
|---|---|---|
| **«Importar»** | `upload-cloud` | `ImportLauncher.open({ target, movement? })` → importador con `?context=<target>&return=<ruta>` (regla de `return` abajo); «Volver a <módulo>» regresa a la lista (§14.2) |
| **«Carga con plantilla»** (renombra «Carga Masiva»; mismo modal) | `file-spreadsheet` | Modal viejo, sin cambios funcionales |
| Ítems IA o especiales con su nombre actual: «Cargar con IA», «Carga masiva (IA)», «Escanear Reconteo», «Carga de Imágenes», «Escanear Factura» | los actuales (`sparkles`, `scan-line`, `image`) | Su modal viejo, sin cambios |

**Casos especiales** (u3-15 y u3-14 son dueñas de esos archivos):

| Módulo | Hoy | Queda |
|---|---|---|
| Gastos | Menú «Categorías», «Escanear Factura» (`scan-line`), «Nuevo Gasto» (`F/expenses/components/expenses-list/expenses-list.component.ts:112-125`). «Escanear Factura» lee **un** documento | Orden de la tabla anterior; **«Importar»** abre `ImportLauncher.open({ target: 'expenses' })`, visible con `store:imports:use` + `store:expenses:create`. **No** hay «Carga con plantilla» |
| Bancos | Botón suelto outline «Importar» (icono `upload`) que abre el modal viejo si `canImportStatements()` (`bank-accounts.component.ts:162-171,448,565`) | Ese botón se renombra **«Carga con plantilla»** (`file-spreadsheet`; misma condición). A su izquierda, un botón outline **«Importar»** (`upload-cloud`, `target: 'bank_statement'`), visible con `store:imports:use` + `store:accounting:bank_reconciliation:create`. Nunca dos botones con el mismo nombre |
| Estaciones | Una acción, «Nueva Estación» (`F/reservations/components/service-stations/service-stations-page.component.ts:430`) | «Importar» como botón outline al lado (regla de una sola acción; u5-09). Los servicios no tienen lista propia: entran por el «Importar» de Productos y la detección automática |
| Destinos de O3 (u3-16 POP/remisiones, u3-17 seriales, u3-18 habitaciones, u3-19 ajustes de organización, u3-20 segmentos CRM) | Solo su carga de hoy | u5-19 agrega el «Importar» de cada lista con la misma regla de colocación (Ajustes de organización: SP33); su vía de hoy sigue al lado |

- **`IMPORT_DEFERRED_KINDS` es andamiaje de construcción.** Mientras una unidad de O3 o u3-14/u3-15 no está integrada, u0-03 publica su clave (`bank_statement`, `document_lines`, `expenses`, `rooms`, `serial_numbers`, `product_images_zip`, `received_documents_xml`, `org_inventory_adjustments`, `crm_segment_members`; cada una con etiqueta, ruta de la carga de hoy y unidad) y la cascada la reconoce como `deferred` (§3.3): tabla fuera de `can_confirm`, 0 filas en staging, 0 llamadas de IA y, en Revisar, «<Tipo> · aún no se importa aquí» con el enlace (u5-03). Cada unidad saca su clave (una línea del padre) y registra su `Extractor`/`SourceSignature` si tiene (p. ej. u3-14, OFX/MT940 desde `I/adapters/bank-statements/`). **Al cerrar E1 la lista está vacía**; u5-16 lo comprueba con un spec (`Object.keys(IMPORT_DEFERRED_KINDS).length === 0`). Spec de u2-02 con `bank_statement` aún en la lista: un OFX → tabla `deferred`, 0 filas, 0 llamadas de IA; spec de u3-14: el mismo OFX → tabla `bank_statement`.
- **El modal viejo no cambia (D11).** El aviso de la vía nueva va **fuera** del modal, en la lista de cada módulo con «Importar»: un `app-dismissible-banner` (`FA/shared/components/dismissible-banner/dismissible-banner.component.ts:149`) cuyo texto, icono y `bannerId` fija §14.2. Se cierra y no vuelve (`allowForever`, `:164`). Sin insignia en el ítem del menú (`DropdownAction` no tiene ese campo). Dueña: u5-08 (en Gastos y Bancos, u3-15 y u3-14); spec: el modal viejo renderiza igual que en `origin/develop` (u0-06) y el aviso, una vez cerrado, no vuelve. En Gastos y Bancos el aviso «Hay una importación en curso» (C5, punto 6) no aplica: sus vías viejas son síncronas y no comparten tipo de lock.
- En el importador, «Descargar plantilla» enlaza a la plantilla vieja del módulo desde `IMPORT_TEMPLATES` (target → URL de hoy; dueña u5-01). Un destino sin plantilla vieja no muestra el enlace.
- Módulos sin vía vieja (proveedores, menús y platos, recetas, listas de precio, compras, plan de cuentas, asientos, CxC, CxP, estaciones) reciben solo «Importar» (u5-09). CxC y CxP abren con `context=receivables_opening` / `payables_opening` (`F/accounting/components/receivables/receivables.component.ts:97`; `F/accounting/components/payables/payables.component.ts:121`), así que u5-09 depende de u3-12.
- «Importar» se muestra con `store:imports:use` **y** la columna «Cargar» del destino en §5.5; «Carga con plantilla» conserva su condición actual. Spec de u5-09: «Nuevo Asiento», «Nueva Orden de Compra» y «Archivo bancario» siguen siendo botón directo; en Productos, «Nuevo Producto» queda primero en el menú.
- **`?return=`: qué se guarda y cómo se valida.** El launcher arma `return` con el **path** de la lista y solo los query params de una lista permitida por módulo (filtros de estado, pestaña, página); **nunca** `search` ni otro texto libre, que puede llevar datos personales y quedaría guardado en `import_runs.context`. Se acepta solo una ruta interna que empiece por `/` y no por `//` ni `/\`, sin esquema ni host, y cuyo primer segmento esté en las rutas del panel (`store_admin.routes.ts`); si no cumple o no viene, «Volver» lleva al historial del importador. El shell la separa con `router.parseUrl` en `backRoute` y `backQueryParams`, así la flecha atrás navega con `router.navigate` y no con una cadena. Specs de u5-01: `return=//evil.com`, `https://evil.com` y `javascript:alert(1)` se descartan; `return=/admin/products?status=draft` vuelve a la lista filtrada; una lista con búsqueda «juan» produce `return` sin `search`.
- Solo `app-icon` registrados; nunca emojis.

### 2.5 Vex y las dos vías (R2, D4, D7, D12, D13)

| Herramienta hoy | Evidencia | Decisión (D12) |
|---|---|---|
| `bulk_map_columns`, `bulk_session_status`, `bulk_<entidad>` ×8 | `B/ai-engine/tools/domains/bulk-import.tools.ts:203,277,313-403` | Siguen registradas (D4), pero sus descripciones y los playbooks `carga-masiva-*.md` enrutan lo nuevo a las herramientas del importador (§10): una sola regla D7 y una sola vista previa. |
| `download_fiscal_import_template`, `prepare_fiscal_import`, `apply_fiscal_import` | `fiscal-import-vex.tools.ts:296,346,495` | Siguen registradas. Hasta u5-14 se comportan igual que hoy. Desde u5-14, como el apply fiscal no tiene ruta HTTP (Vex lo aplica en proceso, `bulk-import.types.ts:44-47`), la regla D7 se evalúa dentro de la herramienta: responde `requires_importer` con el enlace. |

**Guarda D7 cuando llama un agente.** Fuente única: §10.3 (marcas `file`, `stock`, `accounting`, `rows`, `ai_rows` e `importer_only`). Aquí solo lo que toca la convivencia:

- Sin `X-Vendix-Agent` (la UI) toda ruta responde igual que hoy (D4).
- Con agente, las rutas viejas marcadas responden 409 `IMPORT_VEX_HANDOFF_REQUIRED` con `handoff: { context: <módulo>, attachment_id? }`. **Ese 409 no es el enlace:** Vex sigue con `import_start` y ese adjunto, y el importador aplica D7 y D13 (§10.3). Así, 120 empleados nuevos con accesos o 300 clientes que sobrescriben existentes se confirman en el chat; stock, contabilidad, lectura con IA o más de 500 filas terminan en el enlace (§10.4).
- Las rutas del propio importador llevan `importer_only` salvo las `chat` (creación, decisiones, `cancel` y `confirm`), es decir (§10.3: `ai-read`, `ai-resume`, `pages/reread`, `pages/exclude`, `layout`, `header`, `tables`, `rows`, `split`, deshacer y «Continuar»): con agente, 409 con enlace; el puente solo alcanza los `GET`, `confirm` (con elegibilidad) y las `decisions` de bajo impacto (§10.3).
- **Rutas viejas por marca** (`origin/develop`):
  - `file` — productos `upload`, `upload/file`, `upload-session`, `jobs` (`B/domains/store/products/products-bulk.controller.ts:65,168,274,367`); imágenes `upload-session`, `upload` (`B/domains/store/products/products-bulk-image.controller.ts:131,197`; el handoff termina en «aún no se importa aquí» mientras `product_images_zip` siga en `IMPORT_DEFERRED_KINDS`); clientes `upload`, `jobs` (`B/domains/store/customers/customers-bulk.controller.ts:73,104`); clientes IA `async` (`B/domains/store/customers/ai-import/customer-ai-import.controller.ts:63`); socios IA `async` (`B/domains/store/memberships/member-bulk-scanner.controller.ts:94`); empleados `upload`, `upload/file`, `upload-session`, `jobs` (`B/domains/store/payroll/employees/employees-bulk.controller.ts:48,100,190,249`).
  - `ai_rows` (siempre 409; filas leídas por IA, D13) — clientes IA `commit` (`customer-ai-import.controller.ts:107`, contexto `customers`); socios IA `commit` (`member-bulk-scanner.controller.ts:152`, contexto `memberships`).
  - `stock` — ajustes `bulk/upload`, `bulk/upload-session`, `bulk/jobs`, `batch`, `batch-complete` (`B/domains/store/inventory/adjustments/inventory-adjustments.controller.ts:107,181,476,290,306`); seriales `serial-numbers/bulk` (`B/domains/store/inventory/serial-numbers/inventory-serial-numbers.controller.ts:100`).
  - `accounting` — `bank-transactions/import` (`B/domains/store/accounting/bank-reconciliation/bank-transactions.controller.ts:42`).
  - `rows` — `store/bulk-import/<entidad>/apply`.
  - Sin marca (no escriben): `analyze` de productos (`:231`), empleados (`:149`), ajustes (`:151`), clientes IA (`:96`), socios IA (`:127`) e imágenes (`products-bulk-image.controller.ts:89`); ajustes `scan/async` (`:325`) y `bank-transactions/import/preview` (`:78`).

### 2.6 Historial y auditoría (D4, D2)

- **Un solo historial:** la pestaña «Historial» del importador (§14.7, u5-05) lista las cargas de ambas vías. La ruta vieja `settings/bulk-uploads` (`FA/routes/private/store_admin.routes.ts:914-917`) **redirige** a esa pestaña y el ítem «Historial de cargas» del menú (`FA/private/layouts/store-admin/store-admin-menu-items.ts:903-905`) apunta a la ruta nueva; ambos archivos están en los `files` de u5-05. Las filas del importador abren su detalle (revisión congelada, resultado, «Deshacer» mientras aplique D2); una carga vieja abre su detalle de hoy.
- **Vía**, con nombre único en UI, API y backend: «Importación inteligente» (`importer`), «Carga con plantilla» (`template`) y «Vex» (`vex`). Filas viejas: `bulk_upload_logs.session_id LIKE 'bi_%'` → `vex` (`bulk-import.service.ts:350`); el resto → `template`. Runs: `import_runs.origin` (`importer`/`vex`, §4.6). El mismo valor viaja en `ImportSourceView.duplicate_of.via` (C4). El botón por el que se entró es otro dato (`entry_point`, §11.5).
- **Fuente:** endpoint **nuevo** `GET store/imports/history` (u5-05) que une `bulk_upload_logs` e `import_runs`, pagina por `created_at` y filtra por vía. Los endpoints de `bulk-upload-logs` no cambian (u0-06 los caracteriza).
- **Menú y `panel_ui`:** la visibilidad se resuelve con `item.panelUiKey || moduleKeyMap[item.label]` (`FA/core/services/menu-filter.service.ts:1130`, mapa por etiqueta en `:316`). «Historial de cargas» trae `panelUiKey: 'settings_general'` (`store-admin-menu-items.ts:903-906`), así que cambiar su ruta o su etiqueta no cambia quién lo ve. Todo ítem nuevo o renombrado del importador lleva `panelUiKey` explícito (nunca depende de la etiqueta); spec de u5-05: con `settings_general = false` el ítem no aparece, con `true` aparece.
- **Visibilidad:** filas del importador, propias con `store:imports:use` y ajenas con `store:imports:read`; filas `template`/`vex`, como hoy, con `store:bulk_uploads:read` (o `store:imports:read`), y su detalle **como hoy**, con solo `store:bulk_uploads:read` (`GET bulk-upload-logs/:id`, `bulk-upload-logs.controller.ts:162-164`). La ruta de la pestaña acepta cualquiera de los tres permisos. Excepción: `active=true` devuelve solo `{public_id, lock_type, status}` de los runs en `applying`/`reverting` a quien tenga `:use` **o** el permiso de escritura de ese `lock_type` (C5, punto 6). Specs de u5-05: con `:use` sin `:read` ve solo lo suyo; con solo `store:bulk_uploads:read` abre la pestaña, ve las filas `template`/`vex` y abre el detalle de una; sin `:use` y con `store:products:create` recibe el run activo de productos con `active=true` y 403 sin él.
- **Trazabilidad por registro:** vía vieja → `bulk_upload_logs.id`/`session_id`; nueva → `import_run_items`.

---

## 3. Arquitectura completa del gateway (cubre R1, R3, R4, R5, R7, R8, R10–R13, D1, D3, D4, D6, D8, D10, D11, D14, D19, D20 · S1, S3–S5, S8, S9, S11, S13, S17)

### 3.0 Frente a v1 y F0

Las diferencias de arquitectura por las decisiones de Rafael (D1, D2, D3, D4, D5, D8, D9, D10) están en la tabla «Cambios ODD v1 → v2». Lo que toca al código F0: u0-03 elimina el tope diario propio del clasificador (`F0:…/ai/import-classifier-quota.service.ts`), `IMPORT_FORMATS_AI_PLANS_ONLY` (`F0:…/contracts/import-decisions.ts:66`) y la retención de 30 días del original (`:69`, `:184`).

### 3.1 Pipeline de punta a punta

```
0 Ingesta → 1 Formato → 2 Extracción → 3 Normalización → 4 Clasificación (cascada)
 → 5 Mapeo y relaciones → 6 Movimiento y desambiguación → 7 Vista previa (staging editable)
 → 8 Confirmación (revisión congelada) → 9 Carga (orden topológico, por páginas)
 → 10 Post-proceso (incluye borrar la copia de trabajo; el original se archivó al confirmar, §18.2) → 11 Deshacer (7 días, D2)
```

| # | Etapa | Entrada → salida | Reutiliza (`origin/develop`) | Nuevo | R/D |
|---|---|---|---|---|---|
| 0 | **Ingesta** | Archivos, texto pegado o `attachment_id` de Vex → `import_runs` + `import_sources` | `S3Service.uploadFile` (`B/common/services/s3.service.ts:301`), `createMultipartUpload` (`:355`); `sha256Hex` (`B/domains/store/bulk-uploads/bulk-file-fingerprint.util.ts:17-18`) | **El run nace en `uploaded` con el primer archivo**; los que se agreguen antes de analizar se suman como fuentes. Subida y verificación en §11.2 (presign **PUT** con `ServerSideEncryption` y `ContentLength` firmados; hoy solo hay presign GET, `s3.service.ts:455`). **Verificación de la fuente (u1-04, job corto en `import-analyze`, run sigue en `uploaded`):** `headObjectMeta` (u1-03), sha256 con `S3Service.hashObject` (`s3.service.ts:431`, en streaming), clase de formato, `content_fingerprint` (C4) y **conteo barato de filas** por tabla en el `worker_thread`, sin staging; con más de 50.000 publica `row_limit` (§12.1). Antes de confirmar, «Agregar archivo» suma otra fuente (solo esa se analiza y el run vuelve a `analyzing`) y «Subir versión corregida» (`refresh-cw`) reemplaza una: sus filas se cruzan por lo que dice el archivo en las columnas que comparten las dos versiones (por encabezado), no por `match_key`, que ya incluye las ediciones, y solo cambian las que difieren (u2-04 y u6-24; UI en u5-03). Tras confirmar, un archivo nuevo es otro run. El adjunto de Vex se copia a `imports/…` **solo** a través de `VexiAttachmentsService` (control por tienda, conversación y usuario); uno ajeno responde 404 `IMPORT_ATTACHMENT_NOT_FOUND` (el puente de Vex hoy lo convierte en `AI_AGENT_003`, un 500, `B/common/errors/error-codes.ts:5910-5914`; `import_start` lo traduce). Destino del adjunto del chat: SP22, §11.3 | R3, D5, D6 |
| 1 | **Formato** | Bytes → `ImportFormatClass` (`sheet`, `pdf_text`, `pdf_scan`, `image`, `json`, `text`, `docx`, `xml`, `zip`, `bank`) | Detector por magic bytes `B/common/ai-ingest/ingest-file.detector.ts:10` | Clases `json`, `text`, `docx`, `xml`, `zip`, `bank`; `pdf_text`/`pdf_scan` por página con `classifyPageText` (`B/common/ai-ingest/documents/page-content.ts:18-29`) | R3, R4, D10 |
| 2 | **Extracción** | Fuente → trozos de `RawTable` | `SheetParserService.parse` (`B/common/ai-ingest/sheets/sheet-parser.service.ts:96`, `MAX_COLUMNS = 200` en `:32`); `readDocxText` (`B/domains/store/vexi/attachment-text-extractor.ts:485`); `parseXlsxInWorker` (`:365`) como patrón; parsers bancarios | xlsx en `worker_thread` (§3.2), que publica trozos de 1.000 filas con contrapresión. Extractores `csv-stream`, `json`, `text`, `xml-ubl`, `zip` y el **lector genérico de documentos** (PDF/foto → tabla, §7). E2 corre sobre **toda** página con texto nativo ≥ `MIN_HINT_TEXT_CHARS` (`page-content.ts:16`), es decir `text` y `text+image` | R3, D6, D10 |
| 3 | **Normalización** | `RawTable` → `NormalizedTable` | `B/common/ai-ingest/sheets/column-mapper.ts`; **`parseMoneyCell`** (`B/common/money-kernel/parse-money-cell.ts`, el mismo que usan los writers) | `TableNormalizer`: fila de encabezados, celdas combinadas, varias tablas por hoja, filas de totales, fechas, moneda, NIT con DV, teléfonos y unidades. Los números se leen **solo** con `parseMoneyCell`: la vista previa y el writer no pueden discrepar. Spec de paridad en u2-02 con `1.234,56`, `1.234`, `1234.5`, `5.000`. Marca el **tipo semántico** de cada columna, que alimenta el enmascarado (§3.4). Formateo asistido (D19): fechas ambiguas, separador decimal, unidades y celdas compuestas («Camisa roja talla M») se resuelven con la pregunta K `format` (§3.3), que solo elige entre opciones cerradas; la operación elegida se aplica de forma determinista como `layout_ops` | R4, D8, D19 |
| 4 | **Clasificación** | `NormalizedTable` → `ClassifiedTable` (destino, movimiento, sistema de origen, mapa de columnas, `decided_by`, confianza) | `BulkColumnMapperService.mapHeaders` (`B/domains/store/bulk-import/services/bulk-column-mapper.service.ts:865`); `VexClassifierService` (`B/ai-engine/vex-classifier.service.ts:296`; `viaDecisions`/`viaChat` en `:476,519`; en F0 generalizado en `F0:…/ai-engine/classifier/classifier-client.service.ts`) | Cascada R → C → K → L → U con enmascarado (§3.3, §3.4). Salidas especiales sin staging ni IA extra: `deferred` (andamiaje mientras un destino no está integrado, §2.4) y `unsupported` (§3.3) | R4, R8, R10–R13, D1, D8, D11 |
| 5 | **Mapeo y relaciones** | Tablas clasificadas → `ImportGraph` (nodos = tablas destino, aristas = FK por valores compartidos) y resolución contra la base | `RelationSpec`/`matchKeys` (`F0:…/contracts/import-target-handler.types.ts:66-70`) | `RelationResolver` por lotes (`WHERE key = ANY($1)`), nunca una consulta por fila; SQL crudo con `tenantSql` (§4.5); spec con dos tiendas en u2-04. Un registro desactivado por un deshacer previo del importador se resuelve como `update` que lo reactiva (§9.4). **Al cerrar esta etapa** se ejecuta el corte de «Dividir en 2» si se pidió (§12.1) | R4, R5, D6 |
| 6 | **Movimiento y desambiguación** | `ClassifiedTable.movement` → tarjetas (`import_decisions`) | Modos `create/update/upsert` de bulk-import | Regla confianza × impacto (§3.3). Stock y contabilidad **siempre** piden confirmación y la opción **nunca** se preselecciona | R8, D2, D9 |
| 7 | **Vista previa** | Grafo + staging → filas con `action`, `status` y errores; contadores por tabla | `dryRun`/`applyPage` (`B/domains/store/bulk-import/bulk-import.types.ts:347-351`) | `validateRows` por páginas de 500 (`BULK_IMPORT_MAX_RECORDS`, `bulk-import.types.ts:5`); diff «antes → después» por celda en filas `update` y el registro con el que coincidió («Coincide con: …»). **Sin IA (D20), API de u2-04:** «Escribir a mano», «Agregar fila», ajuste de tablas `raw` (`layout`) y datos del documento (`header`); contrato en §7.6. Operaciones de staging que devuelven la `revision` nueva | R5, D6, D20 |
| 8 | **Confirmación** | Staging → `confirmed_revision` | Idempotencia de apply de bulk-import | Congela la revisión; la carga solo acepta esa. Revalida permisos (§5.5) por movimiento y la cuota pendiente (§8). Con filas leídas por IA, `confirm` exige `ai_review_ack = true`; con `X-Vendix-Agent` + `ai_review_ack` responde 409 `IMPORT_VEX_HANDOFF_REQUIRED` (§10). Parte 2 de «Dividir»: orden en §12.1 (`IMPORT_SPLIT_ORDER`) | R5, D1, D6 |
| 9 | **Carga** | Revisión congelada → escrituras + `import_run_items` + `import_run_effects` | Lotes de 100 y reintentos `[2000, 4000, 8000]` ms (`B/domains/store/bulk-uploads/bulk-upload-job.types.ts:24-27`), plazo 1 h (`:29`), conciliación 5 min (`:31`); clave de lock (`B/domains/store/bulk-uploads/bulk-upload-job-lock.service.ts:18-51`) con valor `import:<public_id>` (C5); `runIsolated` (`B/domains/store/bulk-uploads/bulk-upload-jobs.processor.ts:37-45`) | Cola `import-apply` (§3.2), orden topológico (§5.4), una transacción por página o por tabla contable con el ítem y sus efectos dentro (§3.5), aprobación de ajustes con `retry_by_requester` (el 409 de solicitudes pendientes pasa el run a `needs_input/approval`, §5.3.2) | R7, D2, D4, D6, D9 |
| 10 | **Post-proceso** | Run aplicado → resumen, notificación, aprendizaje y borrado del original | `SseBusService.publish` (`B/common/sse-bus/sse-bus.service.ts:121`); `NotificationDispatcherService.notify` (`B/domains/store/notifications/notification-dispatcher.service.ts:92`) solo a quien inició el run (§13.1); `AuditService.log` (`B/common/audit/audit.service.ts:120`) | Borrado del original en el job que cierra la carga (§11.3); caché de mapeo de tienda; historial común sin escribir en `bulk_upload_logs` (§2.6) | R6, D4, D5 |
| 11 | **Deshacer** | `import_run_items` + `import_run_effects` → compensaciones | `voidEntryWithReversal` (`B/domains/store/accounting/journal-entries/journal-entry-flow.service.ts:88`) en la transacción del deshacer; `createAdjustmentInTransaction` (`B/domains/store/inventory/adjustments/inventory-adjustments.service.ts:355`) como `manual_correction` con `reason_code: 'import_revert'` | Job `import-revert` en la cola de carga, con los mismos locks (C5). Una transacción `Serializable` por ítem (o por `group_key`); la página de 500 ítems es solo cursor, progreso y renovación del lock. El alcance se cierra con `IMPORT_REVERT_DEPENDENCIES` (§3.5). Los bloqueos se evalúan antes de escribir y sin lanzar dentro de la transacción; un ítem bloqueado no aborta a los demás. Reglas por movimiento: §9 | D2, D5 |

**Regla de oro (R5):** entre las etapas 0 y 8 no se escribe nada en tablas de negocio, solo en `import_*` y en S3. Una prueba de arquitectura lo verifica: los workers de análisis no reciben ningún servicio de escritura de dominio.

### 3.2 Ejecutores: tres colas y sus límites

Una sola cola de análisis con concurrencia 3 deja un CSV de 50 filas esperando detrás de tres PDF de otras tiendas (`debate/abogado-diablo.md`, R-B); con D10 empeora. Se separan carriles. **Todas corren en el mismo proceso worker de producción**, que hoy tiene `--memory=2560m` y `--max-old-space-size=2048` (`.github/workflows/deploy-backend-ec2.yml:541,546`) y carga el `AppModule` entero (no arranca con menos de ~1 GiB de heap, comentario en `:507-526`). El RSS en reposo **no está medido** (supuesto: 1,2–1,6 GiB); u5-15 lo mide primero.

| Cola | Etapas | Concurrencia global | Por tienda | Plazo | Por qué |
|---|---|---|---|---|---|
| `import-analyze` (rápido) | Verificación de fuentes y etapas 1–7 para `sheet`, `json`, `text`, `docx`, `xml`, `bank` y E2 de PDF | 6 (supuesto, u5-15) | 2 análisis (slots Redis con TTL, `F0:…/runs/import-run-limits.service.ts:25-80`) | 10 min | El Excel ajeno nunca espera a la IA |
| `import-analyze-ai` (IA) | Lectura L de páginas `image`, fotos y texto libre sin delimitadores; devuelve las `RawTable` al carril rápido | 3, como `ai-scan` (`B/common/ai-scan-jobs/ai-scan.processor.ts:19`) | 1 (y un lote a la vez, §7.2) | 20 min por job; a los 15 min guarda lo leído y **encadena** otro job con las páginas que faltan (mismo `ai_consent`, sin nuevo cobro de lo guardado). El plazo nunca deja el run en `failed` | Aísla costo y latencia del LLM (D10) |
| `import-apply` | 9, 10 y 11 | 4 (supuesto) | **1 carga o deshacer activo** | 1 h por job: a los 55 min guarda `apply_cursor` (o `import_reverts.cursor`), renueva el lock y **encadena** otro job | Dos cargas en la misma tienda se pisan |

- **Por qué no se reutiliza `bulk-upload-jobs` para la carga:** concurrencia global 2 (`bulk-upload-jobs.processor.ts:24`) compartida por los cuatro importadores viejos (`bulk-upload-job.types.ts:11-16`), que siguen activos (D4); una carga de 1 h ocuparía la mitad de la plataforma. `import-apply` copia el patrón, no la cola.
- **Jobs estancados en `import-apply`:** `maxStalledCount: 0` (un job estancado no se re-entrega; lo recoge el reconciliador de §13.4), `deadline_at` en los datos de cada job y **barrera de entrada**: el job solo trabaja si `UPDATE import_runs SET stage_progress = … WHERE id = $run AND store_id = $store AND status IN ('applying','reverting') AND apply_job_id = $job RETURNING id` devuelve fila; si no, sale sin escribir. Spec de u2-07: dos entregas del mismo job → una sola escribe.
- **Locks:** regla única y criterio de u2-05 en «C5 en detalle» (§2.2).
- **Parseo xlsx fuera del event loop y con memoria acotada:** el carril rápido nunca llama `XLSX.read` en el hilo del job (`sheet-parser.service.ts:173`). El extractor corre en `worker_thread` como `parseXlsxInWorker` (`attachment-text-extractor.ts:365`): prechequeo del directorio ZIP antes de inflar (`spreadsheetLimitProblem`, `:170`), `resourceLimits.maxOldGenerationSizeMb = 512` (`XLSX_WORKER_HEAP_MB`, `:26`), tiempo máximo `IMPORT_XLSX_PARSE_TIMEOUT_MS` (supuesto 120 s) y **semáforo de 1 parseo xlsx por proceso**. `IMPORT_XLSX_MAX_UNCOMPRESSED_BYTES ≤ heap_hilo / 4` (128 MB). El `lockDuration` de `import-analyze` es mayor que el tiempo máximo (supuesto 180 s). El hilo del job nunca recibe la tabla entera.
- **Memoria:** el peor escenario y su criterio (RSS del contenedor < 2,2 GiB) están **solo** en §12.2 (u5-15); si no cabe, contingencia de §17.
- **Contrapresión:** con el slot de la tienda ocupado, el job se reprograma con `moveToDelayed` (`F0:…/analysis/import-analyze.processor.ts:120-124`) y el run muestra «En cola» con su posición.

### 3.3 Cascada de clasificación (R10–R13, D1, D8)

| Nivel | Decide | Qué sale de Vendix | Costo (D1) | Cuándo basta |
|---|---|---|---|---|
| **R · Reglas** | Firmas de plantillas Vendix, perfiles de sistemas de origen (Siigo, Alegra, World Office, Loggro…, u2-12, D19), formatos estándar (OFX, MT940, UBL), contexto de entrada como pista de desempate (nunca como filtro, D11), sinónimos y contenido del mapper (`bulk-column-mapper.service.ts:865`) | Nada | 0 | Plantilla propia o exporte conocido |
| **C · Caché** | Por **encabezado**, no por posición: cada encabezado normalizado y enmascarado (§3.4 regla 1) se convierte en `header_key = HMAC-SHA256(secreto de plataforma ‖ store_id, encabezado)`; la caché (`import_mapping_cache`) guarda `header_key → field` y la decisión de tabla (destino, movimiento) confirmada **en esta tienda**. En el archivo nuevo se busca cada `header_key`: el campo se aplica a la columna donde esté, aunque el orden cambie. Si falta un `header_key` obligatorio del destino, esa columna es *miss* y sigue a K/U | Nada | 0 | Segunda importación del mismo tipo de archivo |
| **K · Clasificador** | Preguntas tipadas `choice`, varias por llamada: destino, movimiento, columnas sin decidir, relación entre tablas, sistema de origen y **`format`** por columna dudosa (orden de fecha `dmy`/`mdy`/`ymd`, separador decimal `,`/`.`, unidad, o partición con un separador literal que aparece en la muestra) | **Solo** `ClassifierPayload` (§3.4) | Pool/cuota de la tienda. Las apps de `IMPORT_STATE_ONLY_APPS` se llaman con `state_only`: pasan la puerta de estado de la suscripción y la del pool, no la de feature por plan ni consumen unidades `async_queue` (§8.2, u1-02) | Encabezados raros, tabla limpia |
| **L · Lector IA** | Genera filas de lo que no tiene texto legible: páginas `image`, fotos y texto libre sin delimitadores (D10). **No** reestructura hojas en E1 (§7.1) | Imagen de página (D10, D14); texto ya enmascarado por valor (§3.4 regla 6) | Pool/cuota con `state_only`. **Nunca sin aceptación registrada** | Documentos escaneados o fotos |
| **U · Usuario** | Confianza baja, empate, alto impacto, cuota agotada, clasificador caído | Nada | 0 | Siempre es la última palabra |

**Cuándo aprende C (u2-02 → u2-05).** El análisis **no** escribe `import_mapping_cache`: guardaría sugerencias que la persona aún no confirmó. La caché aprende solo de un run **confirmado y aplicado** con `ImportCascadeService.rememberConfirmed({ store_id, organization_id, tables })` (u2-02), cada tabla con sus encabezados, clase de formato, destino, movimiento y `column_map` finales (elecciones de la persona incluidas); un run cancelado o vencido no enseña. **Dueña del llamado: u2-05**, en el post-proceso del run aplicado (best effort: nunca lanza ni cambia el estado del run). Sin ese llamado, «Recordado» (segunda subida del mismo Excel) no aparece de punta a punta. Por eso el spec de u2-02 «el segundo análisis acierta por hash» se cumple **tras confirmar** (análisis → `rememberConfirmed` → segundo análisis), no tras un análisis solo; el spec «el análisis NO enseña a la caché» lo fija.

**Regla de decisión** (`viaDecisions` devuelve `{choice, confidence}` y `viaChat` devuelve `confidence: null`). Cada pregunta que no decide R ni C crea una fila de `import_decisions` con su `impact`; **la UI pinta y cuenta según `import_decisions.impact` y `status`, nunca según una regla propia** (§14.5). Excepción declarada (K23): la tarjeta `price_change` (precios que cambian más de 50 %) es de **bajo** impacto pero nace `open` y sin preselección (`always_confirm_in_preview`); no fuerza el enlace de Vex.

| Confianza | Bajo impacto (destino, columna, `create`) | Alto impacto (stock, contabilidad, `update` masivo, borrado lógico) |
|---|---|---|
| `≥ 0,85` | `resolved` al crearse con `chosen_by = 'suggested'`; insignia «Sugerido por IA», plegada con «Cambiar» | `open`; la sugerencia se señala pero no se preselecciona |
| `0,5 – 0,85` | `resolved` al crearse con `chosen_by = 'suggested'`, plegada con «Cambiar» | `open` |
| `< 0,5`, `uncertain` o sin sugerencia | `open`, «no reconocido» | `open` |
| `null` | `resolved` (`suggested`) si coincide con la señal determinista; si no, `open` | `open` |

El contador de pendientes cuenta solo las `open`. Aceptar la sugerida cuesta 0 clics; cambiarla, 1 (spec de u0-03 sobre la creación de decisiones; UI en u5-03). Umbrales en F0 (`F0:…/contracts/import-decisions.ts:121-125`), configurables en `metadata` de la app `import_classifier`. «Alto impacto» aquí decide si la cascada pregunta; la regla de Vex es otra y más estrecha (solo stock y contabilidad, D13, §10.3).

**Perfiles de sistemas de origen (D19, u2-12).** Un perfil versionado por sistema (Siigo, Alegra, World Office, Loggro; también Shopify, WooCommerce y Square) describe sus exportaciones: firma de encabezados y hojas, entidad de cada hoja, mapeo de columnas y formatos (fechas, separador decimal, NIT con DV, códigos PUC). R lo reconoce sin IA («Detectado: exportación de Siigo · Productos») y deja las columnas que el perfil no conoce a C/K. Un Excel propio sigue la cascada completa. La «asistencia de IA para dar formatos inteligentes» de D19 es K: columnas y tipos, y la pregunta `format` en la misma llamada de su tabla (dentro del techo de 20 llamadas), sobre la muestra enmascarada y contra la cuota (D1). La respuesta nunca reescribe valores: se guarda como `layout_ops` (`date_order`, `decimal_sep`, `unit`, `split` con su separador literal) y la aplica el normalizador. Sin IA (D20) las mismas operaciones se eligen a mano en el panel Columnas, y un perfil reconocido no pierde nada. Specs de u2-01/u2-02: «Camisa roja talla M» → K responde `split ' talla '` → 2 columnas (Nombre, Talla); con tope 0, la misma operación elegida a mano da el mismo resultado; fechas `03/04/2026` con K `dmy` → 3 de abril.

**Sin IA (D20).** Con tope 0, pool agotado o «Seguir sin IA», R y C deciden lo que pueden y todo lo demás pasa a U: la persona elige módulo de cada tabla, campo de cada columna, relaciones y tipo de movimiento (§14.3). Ninguna etapa de un archivo estructurado (Excel, CSV, JSON, PDF con texto nativo) exige IA.

**Aceptación antes de leer con IA (regla única).** L nunca lee sin una aceptación registrada. El carril rápido hace E0–E2 de todas las fuentes; E2 resuelve como tabla (`grid` o `raw`) toda página con texto nativo ≥ `MIN_HINT_TEXT_CHARS` (20, `page-content.ts:16`), sea `text` o `text+image`. **Trabajo L obligatorio** = solo páginas `image` (menos de 20 caracteres nativos), fotos y texto libre sin delimitadores. Si queda trabajo obligatorio, el carril calcula su estimado (§8.3), lo guarda **una vez** en `import_runs.ai_consent.estimate` y deja el run en `needs_input/ai_consent` (o en `ai_unavailable` si el tope del plan es 0). Una página `text+image` que E2 ya resolvió ofrece en Revisar «Mejorar con IA» (`pages/reread` con una lista de páginas o los filtros `failed_ai`/`improvable`: un solo estimado y un solo modal, §7.6); nunca entra en el estimado ni en `mode: 'all'`. La respuesta en seco de `pages/reread` trae su propio `provider_note` (§3.4 regla 10), porque una página `text+image` va al proveedor como imagen aunque el run no tenga `ai_consent`. La aceptación llega por `POST store/imports/:public_id/ai-read` `{ mode: 'all' | 'range' | 'skip', ranges?: [{ source_id, from, to }], at_reset?: boolean, revision }` (dueña u4-04; reglas de `ranges` en §7.2): el servidor completa `ai_consent` (§3.5) y solo entonces encola `import-analyze-ai`. `read_at_reset` se ofrece cuando el saldo disponible no alcanza para ninguna página: registra la aceptación y deja el run en `needs_input(ai_quota)` con el job diferido de §8.5, sin leer nada ahora (la UI oculta «Leer un rango» si alcanza para 0 páginas). El estimado guardado solo tiene valores **estables**; el % sobre el saldo se calcula al leer la vista. **Vex no acepta:** `ai-read`, `ai-resume` y `pages/reread` llevan `@AgentImportGuard('importer_only')` y con agente responden 409 `IMPORT_VEX_HANDOFF_REQUIRED` con enlace, sin tocar el pool (§10.3); el bloque `import_handoff` muestra el estimado guardado. Specs de u4-04: sin aceptación no se encola el carril IA y el pool no cambia; un PDF solo con tablas `raw` → revisión sin `ai_consent` y `ai_usage` de L = 0; un PDF mixto (págs. 1–3 escaneadas, 4–10 `raw`) con `all` → `accepted_estimate` cubre solo las págs. 1–3. Spec de u4-01: factura nativa de 2 páginas cuya 2.ª tiene 80 caracteres, con tope 0 → `ready`, `document_header.Total` presente y `ai_usage = 0`.

**Costo de K, aparte (D1).** K no pide aceptación. Su estimado (llamadas y tokens máximos, ≤ 20 llamadas por run) viaja en `ImportRunView.classifier_estimate` y la UI lo muestra en Analizando junto al chip «IA usada», nunca en Subir. `ai_consent.estimate`, el tope de gasto `× 1,2` y el contador `since_consent` cuentan **solo** L (spec de u4-02).

**Pausa y plan sin IA (D1, D20).** Con el pool agotado, K y L no se llaman: las tablas que R y C no resolvieron pasan a U y el run no falla. La lectura L deja el run en `needs_input/ai_quota` (nombre único en todo el plan) con `resets_at`; cada entrada a `ai_quota` incrementa `import_runs.ai_pause_seq`. Acciones (§8.5, textos en §14.9): «Reanudar ahora» (`resume_now`, `POST …/ai-resume`, solo si `AiPoolService.check` ya lo permite; tras comprar saldo la UI hace `GET` del run al cerrar el modal y la persona pulsa «Reanudar ahora»: **nada reanuda solo**), reanudar al reiniciar la ventana (si cabe en la vida del borrador, §4.4; job diferido `import-ai-resume-<public_id>-p<ai_pause_seq>`), seguir con lo leído o escribir a mano. La reanudación lee solo las páginas pendientes de la fuente (`import_sources.pages_pending`) con el mismo `quotaKey`. Un bloqueo por **estado** de la suscripción (el motor lanza el `result.reason` de `subscription-access.service.ts:231-250`: `SUBSCRIPTION_002/003/004`) deja `needs_input/subscription_state` (u4-05). **`ai_unavailable` tiene una sola causa: el plan tiene tope de IA 0 y queda trabajo L obligatorio.** Sin `resets_at`, sin porcentaje y sin compra. La política de retención del proveedor nunca produce `ai_unavailable` (§3.4 regla 10). Transiciones en §13.2.

**Destinos aún no integrados (andamiaje, §2.4).** Si R o K deciden `deferred:<kind>`, la tabla queda `deferred` con `deferred_kind`: sin staging, sin L, fuera de lo que se carga. Si todas las tablas son `deferred`, el run queda en `ready` y solo se puede guardar el archivo (`confirm_mode = save_only`, §18.2). Una foto o un PDF escaneado sin encabezados se clasifica con el **primer lote** aceptado (`document_kind`, §7.2 E3); si resulta `deferred`, no se lee más y se cobra solo ese lote. Al cerrar E1 no queda ninguna clave.

**Datos sin módulo.** Si R o K reconocen un dato sin módulo que lo reciba, la tabla queda `status = 'unsupported'` con `unsupported_kind` de la **lista cerrada única** `IMPORT_ARCHIVE_KINDS` (§5.6; tipos en §18.3). Sin staging, sin L y fuera de lo que se carga; sus filas se cuentan en `row_ledger` (u6-21a) y el texto es el de §14.9. Una hoja oculta con datos entra aquí con `unsupported_kind = 'hidden_sheet'`, sin clasificarla: sus encabezados solo se comparan con las firmas de empleados y nómina, para saber qué permiso exige su descarga (`is_payroll`, §18.2). En O6 se trata como destino de archivo (u6-03): la vista la entrega con `destination = 'archive'` y `move_to`, los módulos que ofrece «Cambiar destino»; el nombre `unsupported` se conserva en la base y las filas viejas se leen igual, sin modificarlas. Una hoja de Excel o CSV sin ningún encabezado que nombre un registro de un módulo («Producto», «NIT»), ni que pueda ser uno abreviado, va como `other` sin preguntar; en la duda se pregunta. Basta una seña, por palabra y en singular o plural, en los encabezados o en el nombre de la hoja: producto, artículo o referencia; cliente, proveedor o tercero; existencias o stock; un código de producto (SKU, EAN, PLU, código de barras); un precio aunque esté abreviado («Vr. Venta») o un «Valor»; un contacto (teléfono, correo, E-mail) o un documento; talla con color; «Costo unitario»; o «Costo» con cantidad, disponible o unidad de medida («Und»). «Nombres y apellidos» cuenta con dirección, ciudad, documento o contacto. «Cantidad», «Saldo», «Conteo», «Disponible», «Costo» o «Nombres y apellidos» solos no bastan, ni una hoja llamada solo «Lista», «Medios» o «Formas», ni el valor de un dato suelto («Parámetro, Valor»; «Fecha, Valor»). Es la misma lectura, `mayBeList`, para una hoja desconocida y para la que se parece a un tipo del archivo (§5.6). Spec de u2-02: un CSV de ventas con fecha, factura y total → tabla `unsupported`, 0 filas en staging, 0 llamadas de IA.

**Clientes sin preguntar y el título como pista (u5-54).** R lleva sola a Clientes una tabla de personas con nombre, documento (cédula, CC, identificación) y celular, correo o dirección, solo si **todo** lo que dice es de un cliente. Es una deducción: si la tienda ya confirmó otro módulo encendido para esos encabezados, con la cobertura que pide C, manda lo confirmado; la plantilla, el perfil, el nombre de la hoja y las señas propias siguen ganando a la memoria. La lista es de lo permitido, no de lo prohibido:

- **Columnas:** cada una tiene que ser una conocida de Clientes o neutra (ciudad, barrio, fecha de nacimiento, notas…). Con una que nadie conoce («Oficio», «Horario», «Producto que vende») se pregunta. También si otro módulo explica una columna que Clientes no recibe. Un «Código» a secas es el número que puso un programa: no dice de quién es la lista ni la hace de proveedores. Con cifras o «C-001» sigue siendo de clientes; con «PROV-1», «EMP-1» o letras desconocidas, o con otra columna dudosa, se pregunta. «Código proveedor», o «Código» junto a un NIT, sigue yendo a Proveedores.
- **Celdas:** en una columna que clasifica a la persona («Tipo», «Estado», «Registro», «Dato», «Otro»…) solo valen valores conocidos: cliente, natural, activo o inactivo, CC, CE, TI, fechas, cifras. «Proveedor», «Empleado», «Cajero» o un valor desconocido se pregunta; «Jurídica», «NIT» o una razón social cuentan como empresa. Las notas y el nombre también se leen: «Proveedor de quesos» se pregunta; un apellido («Carlos Barbero») o quien recomendó al cliente («vendedor lo recomendó»), no. Se miran **todas** las filas, también después de la muestra.
- **Hoja y títulos:** no pueden decir quiénes son («Hoja2», «Base 2026», «Diciembre»), o alguno tiene que decir clientes. Un nombre que nadie conoce («Domiciliarios», «Aliados», el del negocio) se pregunta.
- **Archivo:** su nombre, también dentro de un ZIP, frena y no decide: «proveedores.xlsx» o «empleados.xlsx» se preguntan; no se le exige ser neutro, tampoco en un CSV, que no tiene hoja. «clientes_vendedor_ana.xlsx» es de clientes y no frena. Sin documento, el nombre de un negocio («Ferretería Los Socios.xlsx») tampoco; con documento, se pregunta.
- **Módulo desde donde se abrió:** Proveedores, Empleados o Membresías se pregunta.
- **Lo leído con IA:** el lector trae las filas, no el título de la página; como nadie sabe si decía «EMPLEADOS», se pregunta.

El **título** escrito encima de la tabla es una pista igual que el nombre de la hoja. Desempata lo que las columnas dejan en duda y, en una lista de personas, puede cambiar el grupo que las columnas suponían sin una seña propia: «CLIENTES» sobre Código, Nombre, NIT, Teléfono pasa de Proveedores a Clientes; con «Código proveedor» la tabla y el título se contradicen y se pregunta. Se leen todos los renglones de texto de encima («EMPLEADOS» y debajo «Sede Norte»; «LISTADO: CLIENTES»), no solo el más cercano; los datos del informe («NIT: …», «Generado el…») no cuentan. En una lista de personas, el título decide Clientes o Proveedores solo si es el **nombre de la lista** y nombra un grupo («CLIENTES», «Listado de clientes activos», «Clientes de Bogotá», «Clientes sede norte», «Clientes al 31 de diciembre»; «Clientes de crédito» y «Clientes fiados» preguntan), también seguido del negocio («CLIENTES FERRETERÍA EL PAISA»). El lugar solo cuenta así detrás de «Clientes» o «Contactos»: «Proveedores del Sur» o «Centro de Proveedores» pueden ser el negocio y se pregunta, y «Barberos del Norte» no cambia una hoja «Clientes». «CONTACTOS» o «Clientes y contactos» se lee como «CLIENTES» si la hoja, una columna, otro título o el archivo ya dice clientes, ninguno dice otro grupo y no se abrió desde Proveedores, Empleados o Membresías; si aun así las columnas no llevan a Clientes, se pregunta. Si nombra dos («Clientes y empleados», «Vendedores y sus clientes») se pregunta. Una frase, un servicio, un contacto o un dato del informe («Servicio al cliente: 300…», «Nota: no incluir proveedores», «Proveedor: Granos Andinos», «Cajero: Juan», «Clientes Felices») no habla: queda lo que dicen las columnas, y si ya decidieron no las cambia. Si nombra empleados u otra lista de personas («PERSONAL DE SERVICIO AL CLIENTE») nunca va sola a Clientes. Si dos títulos, o la hoja y un título, dicen cosas distintas de una lista de personas, se pregunta. Un título no saca una tabla de un módulo encendido cuando la hoja ya dice ese módulo o las columnas traen señas propias (SKU, existencias, costo): «Repuestos y Vehículos El Paisa» o «Vehículos del Sur SAS» no cambian nada. La duda queda solo con una hoja neutra y sin esas señas: «VENTAS DE ENERO» sobre Producto, Cantidad, Precio se pregunta; «Ventas El Paisa» es el nombre de un negocio y no. Un renglón de más de 80 caracteres puede dejar en duda, pero no decide. Para archivar o dejar para después una tabla en duda, el título tiene que ser el nombre de la lista («CITAS», «Reservas de enero», «Cotizaciones pendientes»): el nombre de un negocio («Spa Citas y Belleza», «Hotel Las Reservas») no la aparta, con fechas pasadas ni futuras; se pregunta. Un lugar cuenta como parte del nombre de la lista cuando dice dónde es («Citas sede norte», «Reservas de Bogotá»); «Centro de Citas», «Reservas del Sur» o «Separes La 14» pueden ser un negocio y se pregunta, igual que «Reservas y Productos». Lo que la tienda ya confirmó para esos encabezados no resuelve una duda que abre el título, tampoco bajo el nombre del negocio: el recuerdo no guarda el título, así que no sabe si se confirmó bajo uno igual, y se pregunta. El título no quita un candado de historial, no convierte sola una tabla en historial, y nunca se guarda ni va a K. Clasificar no da permisos: una lista de empleados o de sus anticipos sigue exigiendo el de nómina.

**Usos del clasificador (R13):** destino, movimiento, columnas ambiguas, relación entre archivos (solo con coincidencia de valores ≥ 60 % y más de un candidato) y sistema de origen. La normalización de categorías y los duplicados difusos son deterministas. Todas las preguntas de una tabla van en **una llamada**, con techo de 20 llamadas por run (supuesto).

### 3.4 Enmascarado D8: qué sale exactamente hacia el clasificador

D8: «al clasificador externo van los encabezados y hasta 5 filas de muestra ENMASCARADAS (documentos, correos, teléfonos y nombres de personas)». F0 solo tiene las constantes (`F0:…/contracts/import-decisions.ts:89-95`: `[NIT-n]`, `[EMAIL]`, `[TELEFONO]`, `[NOMBRE]`), sin implementación. Dueña única del enmascarado: u2-01 (`ClassifierPayloadBuilder` y `ValueMasker`); u4-02 lo consume.

1. **Encabezados:** normalizados. Un encabezado con un patrón personal (correo, número de 6 o más dígitos, teléfono, nombre de diccionario) se enmascara como una celda: `Ventas juan@x.co` → `Ventas [EMAIL]`.
2. **Muestra:** máximo 5 filas (`CLASSIFIER_SAMPLE_ROWS`): las 5 primeras **no vacías** después de los encabezados, nunca filas de totales. Cada celda se recorta a 80 caracteres.
3. **Por columna:** si el tipo semántico de la etapa 3 es de persona (documento, correo, teléfono, nombre, apellido, razón social de persona natural, dirección de persona), se reemplaza **toda** la columna.
4. **Por valor**, en cualquier celda y en el texto libre. El texto libre se **segmenta** antes de detectar: por línea y, dentro de cada línea, por `,`, `;`, `|`, tabulador o dos o más espacios; cada segmento se evalúa como una celda (así «Cliente: Juan Pérez, NIT 900123456-7» enmascara el nombre y el NIT).

| Dato | Detector (ilustrativo) | Reemplazo |
|---|---|---|
| Documento (CC, NIT con o sin DV, CE, pasaporte) | Columna con semántica de documento, prefijo `NIT`/`CC`/`CE` explícito, o NIT con DV (`\d{6,10}-\d`) | `[NIT-<n>]`, con `<n>` = **cantidad** de dígitos; nunca un dígito del valor (`900123456-7` → `[NIT-10]`) |
| Serie numérica sin semántica | 6 a 15 dígitos con separadores opcionales en una columna sin semántica de documento, precio ni cantidad | `[NUM-<n>]` |
| Correo | RFC simplificado | `[EMAIL]` |
| Teléfono | `+57` opcional, 7 o 10 dígitos, móvil que empieza por 3 | `[TELEFONO]` |
| Nombre de persona | Diccionario estático de nombres de pila y apellidos frecuentes, comparado **tras plegar mayúsculas y quitar tildes**. Celda de 2 a 4 palabras con al menos una en el diccionario → `[NOMBRE]`. Celda de **una palabra** en el diccionario → `[NOMBRE]` salvo que la columna tenga semántica de producto, categoría, marca, color o talla («Rosa» como color se conserva). Si ≥ 30 % de las celdas de una columna son nombres, se enmascara la columna entera (regla 3) | `[NOMBRE]` |

Un único formato en todo el plan (`file_name`, `locator`, encabezados y carga útil). Fixtures del spec de u2-01: «NIT con DV» (`900123456-7` → `[NIT-10]`); «proveedores mixtos» (4 razones sociales y 1 persona natural): el nombre de la persona no aparece y las 4 razones sociales sí; «mayúsculas y tildes» (`MARÍA LÓPEZ`, `maria lopez`, `Andrés`) y «una palabra» (columna «Contacto» con `Carlos`, columna «Color» con `Rosa`): los nombres salen enmascarados y el color no.

5. **Hojas y L:** en E1 ninguna hoja va a L (§7.1); de una hoja solo sale hacia fuera el `ClassifierPayload` de K.
6. **Texto sin columnas y dos familias de marcadores:** el texto pegado, los `.txt`, el DOCX/JSON libre y las páginas con texto nativo que no son tabla pasan por la regla 4 **por valor** antes de ir a L o a E3 (§7.2 E2m). Hay **dos familias** de marcadores y no se mezclan:
   - **K (clasificador, irreversibles, sin número de orden):** `[NIT-<n>]`, `[NUM-<n>]`, `[EMAIL]`, `[TELEFONO]`, `[NOMBRE]`. Solo en `ClassifierPayload`; nada vuelve.
   - **L (lectura, reversibles, numerados por lote):** `[DOC#<i>]`, `[NUM#<i>]`, `[EMAIL#<i>]`, `[TEL#<i>]`, `[NOM#<i>]`. En un lote, el mismo valor lleva el mismo marcador; entre lotes la numeración se reinicia. **El diccionario marcador → valor vive solo en la memoria del job, por lote** (nunca en `import_*`, logs, Redis ni S3): al volver las filas se restauran los valores antes de escribir el staging. Un marcador inventado o deformado queda como celda dudosa (§7.2 E3u).
   Residual declarado (contexto de D14): un nombre fuera del diccionario sale tal cual. Specs de u2-01/u4-02: ningún documento, correo, teléfono ni nombre de diccionario de la fixture aparece en la carga útil de E3 (búsqueda de subcadena), la fila restaurada es igual a la original y ninguna carga útil de K contiene `#`.
7. **PDF y fotos (D10):** la visión necesita la imagen completa, que no se puede enmascarar. D8 habla del clasificador, no del lector; por D14 la imagen se lee completa, con aviso en la tarjeta de costo (§7.2, §11.4).
8. **En caso de duda, se enmascara:** enmascarar de más solo baja la precisión del clasificador, y entonces U pregunta.
9. **K solo recibe `ClassifierPayload`:** el cliente del clasificador acepta solo ese tipo (encabezados + ≤ 5 filas enmascaradas + preguntas tipadas); nunca texto libre ni filas completas.
10. **No retención (D14): se pide, nunca es compuerta (fuente única).** Mecanismo (u1-02): `AIRequestOptions` (`B/ai-engine/interfaces/ai-provider.interface.ts:43-92`) gana `providerPreferences?: Record<string, unknown>`, solo de servidor; `AiExtractionService` lo pasa desde `ExtractOptions`, y el motor lo pone (`{ data_collection: 'deny' }`) solo para las apps de `IMPORT_STATE_ONLY_APPS`. `openai-compatible.provider.ts` lo serializa como `provider` en `chat()`/`chatStream()` (`B/ai-engine/providers/openai-compatible.provider.ts:110,1118`) **solo si viene la opción y `this.isOpenRouterConfig()`** (`:72,578,717`); con otro proveedor la descarta. No reutiliza `settings.provider_preferences` (hoy solo video, imagen y rerank, `:417-421,481-484,776-779`). Specs de u1-02: sin la opción, el cuerpo de `chat()` es idéntico byte a byte al de hoy; con ella y OpenRouter lleva `provider.data_collection = 'deny'`; con otro proveedor, idéntico al de hoy; otra app no la recibe. Si el proveedor rechaza la petición por esa política (sin ruta para el modelo sembrado), el error se clasifica como **configuración** (fuente `failed` con alerta de plataforma, §13.5), nunca `provider_error` ni `ai_unavailable`; u4-02 lo comprueba en staging antes de cerrar E1.
    **Configuración cerrada (dueña u4-02, solo la app `import_document_extract`):** el CRUD de apps de IA de superadmin (`B/domains/superadmin/ai-engine/ai-engine-apps.service.ts:101,281`, `create`/`update`) rechaza guardarla con una configuración que no sea OpenRouter: 422 `AI_APP_RETENTION_PROVIDER_REQUIRED`. Las demás apps no cambian. Spec de u4-02: guardarla con otro proveedor → 422; guardar otra app con otro proveedor → 200.
    **Aviso de privacidad = `provider_note`, compuesto solo por el servidor con una función única (dueña u4-04).** Dos frases fijas: «Las páginas e imágenes se envían completas al proveedor de IA para leerlas» (si lo que se va a leer incluye algo que viaja como imagen: páginas `image`, fotos y, en una relectura, páginas `text+image`) y «Pedimos al proveedor no guardar tus datos» (si `import_document_extract` apunta a OpenRouter); si no aplica ninguna, `null`. Viaja en `ai_consent.provider_note` y en la respuesta en seco de `pages/reread` (u4-06), que se calcula sobre las páginas de esa relectura. La UI (u5-02, u5-03) la pinta **tal cual** en la tarjeta de costo o en `app-confirmation-modal` y nunca redacta textos de privacidad propios (K22). Specs de u4-04: PDF solo de texto con otro proveedor → `null`; foto con OpenRouter → ambas frases. Specs de u4-06: relectura de una página `text+image` en un run sin `ai_consent` → frase de imágenes; relectura que solo envía texto → `null`.
    **Retención cero (u4-02, en staging antes de cerrar E1):** se prueba si el modelo sembrado acepta además `provider.zdr = true`. Si hay endpoints, el motor envía `{ data_collection: 'deny', zdr: true }`; si no, se envía solo `data_collection: 'deny'`, la frase se queda como está («Pedimos…», nunca «no guardan») y el resultado se anota en el runbook de u1-03.
11. **Prueba de fuego:** fixture de 20 columnas personales mezcladas; ningún valor original aparece en la carga útil serializada (búsqueda de subcadena de cada valor).
12. **Trazabilidad:** la carga útil que salió se guarda **ya enmascarada** en `import_tables.classifier_payload` y se purga con la regla de §4.4 (D15); su sha256 queda para siempre en `audit_logs.metadata`.
13. **Nada de valores en logs del motor:** las apps `import_*` pasan las filas en el mensaje y nunca en `variables`, porque el motor copia `variables` a `ai_engine_logs.input_preview` sin plazo de vida. Para las apps de `IMPORT_STATE_ONLY_APPS` el motor (u1-02) recorta `ai_engine_logs.error_message` y `validation_error` (`apps/backend/prisma/schema.prisma:7554,7559`) a **código + ruta JSON** (`invalid_type at $.tables[0].rows[3][2]`). Specs de u1-02/u2-01: tras una llamada K o L con la fixture, y tras una respuesta con JSON inválido, ninguna de esas columnas contiene un valor de celda.

### 3.5 Contratos de datos (ILUSTRATIVOS)

Parten de `F0:…/contracts/imports-contract.ts` y `F0:…/contracts/import-target-handler.types.ts`. Solo se listan las ampliaciones de v2. Todo lo de este bloque lo publica **u0-03** en `contracts/`; las demás unidades lo importan.

```ts
// ILUSTRATIVO — no es código de producción
type ImportRunStatus =
  | 'uploaded' | 'analyzing' | 'needs_input' | 'ready' | 'queued'      // queued: espera los locks de carga
  | 'applying' | 'completed' | 'partial' | 'failed'
  | 'cancelled' | 'expired'
  | 'reverting' | 'reverted' | 'partially_reverted';

// Fuente única de transiciones (contracts/import-run-transitions.ts); tabla y restricciones en §13.2.
declare const IMPORT_RUN_TRANSITIONS: Readonly<Record<ImportRunStatus, readonly ImportRunStatus[]>>;

type ImportRunCloseReason = 'user_closed' | 'auto_closed' | 'handed_off'; // partial → completed; handed_off = líneas entregadas al asistente (u3-16)
type ImportRunFailureCode =             // cerrado (u0-03); import_runs.failure_code
  | 'upload_unverified'    // sha256 o headObjectMeta no cuadran (uploaded → failed)
  | 'analysis_infra'       // análisis sin poder terminar tras los reintentos (§13.4)
  | 'file_unreadable'      // todas las fuentes dañadas o con formato no soportado
  | 'apply_nothing_applied'; // carga sin ninguna página aplicada por datos o permisos (§13.2)

type NeedsInputReason =                 // cerrado; igual en §4.6 y §13.2
  | 'decisions' | 'ai_consent' | 'ai_quota' | 'ai_unavailable' | 'subscription_state' | 'approval';
// ai_unavailable = plan con tope de IA 0 (única causa). subscription_state = SUBSCRIPTION_002/003/004 (u4-05).
// approval = ajustes pendientes de aprobación de la tienda (§5.3.2).

type ImportDecisionKind =               // lista cerrada de u0-03 = filas de §14.5; sin `| string`
  | 'target' | 'column' | 'format' | 'relation' | 'movement' | 'column_movement' | 'location' | 'duplicate'
  | 'price_change' | 'row_limit' | 'staging_capacity' | 'approval'
  | 'period' | 'balance_columns' | 'result_accounts' | 'opening_plug' | 'opening_includes_subledgers'
  | 'opening_includes_advances' | 'opening_includes_expenses' | 'opening_double_count' | 'opening_exists' | 'opening_overlap' | 'auto_entries_overlap'
  | 'puc_seed' | 'puc_intermediate' | 'puc_existing_conflict' | 'puc_nature_conflict' | 'puc_leaf_with_entries' | 'puc_leaf_mapped'
  | 'reactivate_inactive';
// Una tarjeta nueva se agrega aquí y en §14.5 en la misma unidad (spec de u0-03: el enum y §14.5 coinciden).
// chosen_by: 'user' | 'suggested'. suggested_by: 'rule' | 'cache' | 'classifier' (quién sugirió). Bajo impacto
// con sugerencia → status 'resolved', chosen_by 'suggested' al crearse (§3.3); price_change nace 'open' sin
// preselección (K23). El contador de la UI cuenta solo status = 'open'.

interface ImportAiConsent {             // import_runs.ai_consent; solo valores estables
  mode: 'all' | 'range' | 'skip'; ranges?: { source_id: number; from: number; to: number }[];
  accepted_by: number; accepted_at: string;
  estimate: { tokens: number; tokens_with_margin: number;            // tokens_with_margin = ⌈tokens × 1,2⌉
              plan_month_percent: number | null;                      // null si el tope es 0
              by_source: { source_id: number; pages: { n: number; mode: string; tokens: number }[] }[] };
                                                                      // solo trabajo L obligatorio (§3.3)
  accepted_estimate: { tokens_with_margin: number };          // base del tope de gasto (§8.4); al reanudar se
                                                              // reescribe con las páginas pendientes y since_consent = 0
  provider_note: string | null;         // §3.4 regla 10; la UI lo pinta tal cual
  // las relecturas («Mejorar con IA») no van aquí: son lotes mode 'reread' de import_sources.ai_batches (§7.6)
  resume_error?: string;                // código del job de reanudación que no pudo leer (§8.5)
}
// En la vista se agregan, calculados al leer: available_state: 'ok' | 'exhausted' | 'unknown';
// available: number (solo con 'ok'); percent_of_available: number | null (§8.3). 'exhausted' = saldo 0 (la UI
// ofrece read_at_reset y compra); 'unknown' = el pool no se pudo leer: el GET responde 200 y la tarjeta va sin %.

// Andamiaje de construcción (§2.4): vacío al cerrar E1.
type ImportDeferredKind = 'bank_statement' | 'document_lines' | 'expenses' | 'rooms' | 'serial_numbers'
  | 'product_images_zip' | 'received_documents_xml' | 'org_inventory_adjustments' | 'crm_segment_members';
declare const IMPORT_DEFERRED_KINDS: Readonly<Partial<Record<ImportDeferredKind, { label_key: string; route: string; unit: string }>>>;
// Datos que Vendix no importa: lista cerrada única (§3.3).
type ImportUnsupportedKind = 'historical_sales' | 'quotes' | 'fixed_assets' | 'locations'
  | 'bank_accounts' | 'cost_centers' | 'payroll_history' | 'other';
declare const IMPORT_ARCHIVE_KINDS: readonly ImportUnsupportedKind[];

// Identificador opaco de fila (staging e ítems): nunca nombre de archivo ni valor de celda. ≤ 120 caracteres.
// Hojas: '<source_id>:<table_key>:<row_number>'. PDF/foto: '<source_id>:p<página>:f<fila>'.
// table_key es opaco ('s<n>' por hoja, 'p<n>' por página). La ubicación legible («archivo.pdf · pág. 3 · fila 12»)
// se arma desde table_id → import_tables.source_id → import_sources.file_name + locator + fila; nunca desde el
// source_id de row_ref (en la parte 2 de «Dividir» apunta a la fuente de la parte 1). Lo cumplen la UI, u2-08 y u2-10.
type ImportRowRef = string;

// Vista del run que sirve GET store/imports/:public_id (u2-04) y que pinta toda la UI (§14.12, misma forma).
interface ImportRunView {
  public_id: string; number: number;   // «Importación #123»: correlativo por tienda (import_runs.number, §4.6)
  origin: 'importer' | 'vex'; status: ImportRunStatus; needs_input_reason: NeedsInputReason | null;
  failure_code: ImportRunFailureCode | null;   // solo con status 'failed'; texto y acción en §14.9
  available_actions: string[];          // ids de acciones por motivo (§8.5, §14.9)
  revision: number; can_confirm: boolean; close_reason: ImportRunCloseReason | null;
  expires_at: string; can_extend: boolean; completed_at: string | null; undo_until: string | null;
  can_continue_until: string | null;    // undo_until − 1 h para «Continuar» un partial (§13.2)
  detail_level: 'full' | 'summary';     // summary pasada la ventana de 7 días (D15)
  split?: { group_id: string; part: 1 | 2; total: 2; requested: boolean;
            siblings: { public_id: string; part: 1 | 2; status: ImportRunStatus }[];   // vacío hasta cerrar la etapa 5
            blocked_by_part?: 1 };      // «Dividir en 2» (§12.1, u2-10); blocked_by_part → «Carga primero la parte 1»
  ai_plan_enabled: boolean;             // false si el tope mensual de IA del plan es 0 (§8.3)
  ai_consent: (ImportAiConsent & { available_state: 'ok' | 'exhausted' | 'unknown'; available?: number;
                                   percent_of_available: number | null }) | null;
  classifier_estimate: { tokens: number; percent_of_available: number | null } | null; // solo K (§3.3)
  counters: ImportRunCounters; eta_range: [number, number] | null; message_key: string;
  decisions_open: number;               // solo status = 'open' (§3.3)
  sources: ImportSourceView[];
  tables: { table_id: string; source_id: number; locator: string; target: ImportTargetKey | null;
            movement: MovementKind | null; source_system: string | null; decided_by: string;
            extracted_by: 'sheet' | 'pdf_text' | 'ai' | 'manual';
            layout: 'grid' | 'raw' | null; document_header?: object; can_improve_with_ai?: boolean; // text+image (§3.3)
            ignored_reason?: 'totals' | 'empty' | 'duplicate'; deferred_kind?: ImportDeferredKind;
            unsupported_kind?: ImportUnsupportedKind;
            delivery?: 'assistant'; handoff_url?: string;   // document_lines (u3-16): se entrega a POP o Remisiones; la URL la arma el servidor
            counts: { total; create; update; skip; error; warning; excluded: number } }[];
  relations: { from_table_id: string; to_target: ImportTargetKey; new_count: number; matched_count: number;
               derived_preview: string[] }[];                       // ≤ 3 claves de ejemplo, enmascaradas
}
// Columnas de una tabla (u2-04, endpoint aparte, §14.12):
// { column, samples[3], field, decided_by, required_missing, movement?: MovementKind }
interface ImportSourceView {
  source_id: number; file_name: string; format: ImportFormatClass; size: number;
  pages_total: number | null; pages_done: number | null; pages_unread: number[]; status: string; source_system?: string;
  pages_failed_ai: { page: number; code: string }[];        // §13.4; con alguna, las tablas de la fuente no confirman
  error?: { code: string };
  duplicate_of?: { via: 'importer' | 'template' | 'vex'; loaded_at: string; run_public_id?: string }; // C4, §2.6
  row_limit?: { rows: number; max: number; split_max: number;  // 50.000 y 100.000 (§12.1)
                can_split: boolean | null;                      // null = se decide al cerrar la etapa 5; false = > split_max
                reason?: string };                              // solo con false
}

// Tipos nuevos de notification_type_enum (u1-01), solo a quien inició el run (§13.1):
// 'import_needs_review' (sale de analyzing hacia revisión o pide permiso/pausa), 'import_completed' (fin de carga)
// e 'import_undo_expiring' (aviso D-1 del deshacer).

interface ImportJobSnapshot {          // igual que F0 (import-target-handler.types.ts:26-36)
  run_id: number; public_id: string; store_id: number; organization_id: number;
  user_id: number; roles: string[]; permissions: string[]; request_id: string;
}

interface ImportTargetHandler {        // amplía F0 :55-102
  key: ImportTargetKey; movements: MovementKind[]; fields: FieldSpec[];
  relations: RelationSpec[]; dependsOn: ImportTargetKey[]; matchKeys: string[][];
  requiredPermission: Readonly<Record<MovementKind, readonly string[]>>; // columna «Cargar» de §5.5
  revertPermission: readonly string[];  // columna «Deshacer» de §5.5 (además de store:imports:revert)
  atomicity: 'page' | 'table';          // 'table' en PUC, saldos y asientos (D9)
  undo: 'exact' | 'best_effort';        // declarado por destino en la columna de §5.3.1
  impact(movement: MovementKind): 'low' | 'high';
  validateRows(rows, scope): Promise<RowValidation[]>;     // páginas de ≤ 500
  applyPage(rows, ctx: ApplyCtx): Promise<ApplyRowResult[]>;
  snapshotBefore(ids, fields, ctx: ApplyCtx): Promise<Record<number, object>>;
  captureAfter(ids, fields, ctx: ApplyCtx): Promise<Record<number, object>>;
  laterActivity(items: ImportRunItem[], ctx: RevertCtx): Promise<LaterActivity[]>; // sin escribir ni lanzar
  revert(items: ImportRunItem[], effects: ImportRunEffect[], ctx: RevertCtx): Promise<RevertOutcome[]>;
}

// Permisos: el registro rechaza al arrancar un handler con un movimiento sin lista o con lista vacía, o sin
//   revertPermission (spec de u0-03); assertPermissions NIEGA si la lista es undefined o vacía.
// El runner abre la transacción; el handler nunca abre otra si existe ctx.tx (Prisma no anida).
// atomicity 'page': una tx por página con la escritura de negocio, import_run_items e import_run_effects dentro.
// atomicity 'table': una tx por tabla, con applyPage, snapshotBefore y captureAfter en la misma ctx.tx.
// Colaterales (categorías, marcas…) se crean en ctx.tx ANTES de la página y se registran como ítems (§5.3.1).
// undo 'best_effort': solo si un writer viejo no acepta tx; escribe fuera y el runner registra el ítem después;
//   ante una caída entre ambos, la reconciliación adopta el registro por matchKeys (§13.4).
interface ApplyCtx  { tx: Prisma.TransactionClient; snapshot: ImportJobSnapshot; run_public_id: string }
interface RevertCtx { tx: Prisma.TransactionClient; revert_public_id: string; now: Date } // Serializable por ítem

// Constructores únicos: toda marca usa public_id, nunca import_runs.id
declare function importSourceModule(runPublicId: string): string;          // 'imports:<run_public_id>'
declare function importRevertSourceModule(revertPublicId: string): string; // 'import_revert:<revert_public_id>'
declare function importAiResumeJobId(runPublicId: string, pauseSeq: number): string; // 'import-ai-resume-<public_id>-p<n>', sin ':' (BullMQ)
declare function tenantSql(scope: { store_id: number } | { organization_id: number }): Prisma.Sql; // §4.5
declare const IMPORT_RETRY_BACKOFF_MS: readonly [2000, 4000, 8000];        // único backoff del plan

// Dependencias del deshacer entre destinos (lista completa en §9.5).
declare const IMPORT_REVERT_DEPENDENCIES: Readonly<Partial<Record<ImportTargetKey, readonly ImportTargetKey[]>>>;

interface ApplyRowResult {
  row_id: bigint; status: 'created' | 'updated' | 'skipped' | 'error'; entity_id?: number;
  effects?: { kind: EffectKind; ref_table: string; ref_id: number | null; qty?: string; amount?: string;
              location_id?: number; value_before?: string; value_after?: string }[]; // value_* solo en cost_price_change
  receipt?: object;                                           // aprovisionamiento (empleados, sin contraseña)
  error?: { code: string; field?: string; message: string };
}
type EffectKind =                       // cerrado, igual que §9.2; la compensación va en compensated_by_ref_id
  | 'inventory_adjustment' | 'inventory_movement' | 'cost_layer' | 'cost_layer_consumed'
  | 'accounting_entry' | 'price_change' | 'relation_link' | 'user_provisioning'
  | 'cost_price_change';  // costo que calculateCostOnReceipt reescribe (§4.2 regla 5, §9.4)
type EffectRefStatus = 'posted' | 'pending' | 'none' | 'skipped_by_decision' | 'emit_pending'; // solo accounting_entry

interface Extractor {                  // por trozos, nunca la tabla entera en memoria
  key: string; canHandle(src: ImportSourceMeta): boolean;
  extract(input: ExtractorInput, ctx: ExtractorContext): AsyncIterable<RawTableChunk>;
}
interface RawTableChunk { table_key: string; locator: string; headers?: string[];
                          rows: unknown[][]; first_row_number: number; done: boolean }  // ≤ 1.000 filas

interface DocumentReader {             // D10: un solo contrato para todos los destinos
  key: string; formats: ('pdf_text' | 'pdf_scan' | 'image')[];
  read(input: ExtractorInput, hint: { target?: ImportTargetKey; fields?: FieldSpec[] },
       ctx: ExtractorContext): AsyncIterable<RawTable>;       // lote a lote; si el pool corta, el resto de
}                                                              // páginas pasa a import_sources.pages_pending (§4.6)

interface ClassifierPayload {          // lo único que construye §3.4
  table_id: string; headers: string[]; sample: string[][];     // ≤ 5 filas, ya enmascaradas
  masked_columns: number[]; questions: TypedQuestion[];
}
```

### 3.6 Puntos de extensión

| # | Qué se quiere agregar | Qué se registra | Qué aparece solo |
|---|---|---|---|
| 1 | Nuevo módulo importable (R7, «futuras») | Un `ImportTargetHandler` en el registro (`F0:…/registry/import-target-registry.ts`), su fila en §5.5 y, si depende de otro destino, su entrada en `IMPORT_REVERT_DEPENDENCIES` | Pregunta del clasificador, mapper, vista previa, grafo, deshacer y herramienta de Vex |
| 2 | Nuevo formato | Un `Extractor` (trozos de ≤ 1.000 filas) | Detección y carril |
| 3 | Nuevo tipo de documento | Un `DocumentReader` especializado con prioridad sobre el genérico (p. ej. los escáneres actuales de clientes o conteo) | Mejor precisión sin tocar el pipeline |
| 4 | Nuevo sistema de origen | Un `SourceSignature` versionado (encabezados + transformaciones) | Nivel R |
| 5 | Nuevo efecto reversible | Un `EffectKind` + su reversor | Deshacer y detección de actividad posterior |
| 6 | Botón «Importar» de un módulo | `ImportLauncher.open({ target, movement? })` con la regla de colocación de §2.4; el launcher arma `return` (path + query params permitidos, sin `search`, §2.4) | Contexto como pista (D11): desempata, nunca filtra destinos; «Volver a <módulo>» |
| 7 | Vex | Herramientas `import_*` sobre la misma API (D7, §10) | — |

**Guardarraíl (R7 con D4):** la prueba de arquitectura de C10 (§2.2) congela la lista de endpoints de carga masiva de hoy; un endpoint nuevo que reciba un archivo masivo y no esté en la lista falla la prueba. Lo nuevo entra por el gateway como handler.

---

## 4. Modelo de datos `import_*` (cubre R5, R8, D1, D2, D4, D5, D6, D8, D9, D10, D15 · S5, S6, S11, S12, S13, S14, S18, S20)

### 4.1 Punto de partida: la migración F0

`F0:apps/backend/prisma/migrations/20270303090000_import_gateway_tables/migration.sql` crea 5 tablas con decisiones que **se conservan**:
- Cabecera `DATA IMPACT: none` y solo FKs `ON DELETE RESTRICT` (`:2-6`).
- Idempotencia con `IF NOT EXISTS` y FKs protegidas por `pg_constraint` (`:7`).
- **FK compuesta `(run_id, store_id) → import_runs(id, store_id)`** (`:8-9`): una fila hija no puede declarar otra tienda.
- `public_id` UUID único.
- Registro en `store_scoped_models` (`F0:apps/backend/src/prisma/services/store-prisma.service.ts:74-78`).

Lo que **no cubre** frente a D2, D5, D9 y D10: no hay tabla de efectos (stock, costo y asientos), `after` es solo un hash, no hay tabla de tablas ni de decisiones, no queda el estado de borrado del original y no hay cursor de carga.

**Migración (K1):** las migraciones ya publicadas del importador no se reescriben; cada unidad que toca el esquema agrega la suya, aditiva y posterior a la última de `develop` (§16.1), con skill `vendix-prisma-migrations`. Chequeos de cada migración: (a) tras aplicar, `prisma migrate diff --from-migrations … --to-schema-datamodel …` sale vacío; (b) si la base **local** tiene la versión F0 aplicada, el *checksum mismatch* se resuelve solo en local con la recuperación del skill (Rule 3), nunca en un entorno compartido; (c) `migrate deploy` dos veces seguidas sobre una copia con datos representativos no falla.

### 4.2 Reglas del modelo (las columnas están solo en §4.6)

1. **Tenant.** Todas las tablas llevan `store_id INT NOT NULL`, `organization_id INT NOT NULL` y `created_at`, y se registran en `store_scoped_models`. Las hijas del run llevan `run_id INT NOT NULL` y la FK compuesta `(run_id, store_id)` (no aplica a `import_runs` ni a `import_mapping_cache`). No hay `store_id` nullable. **Run de organización** (ajustes de organización, u3-19): las filas `import_*` llevan la tienda desde la que se abrió (`context.scope = 'organization'`); el destino no: su predicado de tenencia es `organization_id = run.organization_id` y cada escritura corre en `runIsolated` con el tenant de la tienda de su bodega (la central, solo con `organization_id`). Los efectos guardan `location_id` para que el deshacer compense en esa misma tienda (§5.3.2, §9.4).
2. **FKs entre hijas, también compuestas.** Cada padre tiene `UNIQUE (id, run_id)` y la FK es `(x_id, run_id) → padre(id, run_id) ON DELETE RESTRICT` en **todas** las referencias entre hijas: `import_tables.source_id`, `import_staging_rows.table_id`, `import_decisions.table_id` (nullable: `MATCH SIMPLE` deja pasar `NULL`), `import_run_items.table_id`, `import_run_items.revert_id` y `import_run_effects.item_id`. Así ningún hijo del run A cuelga de una tabla, ítem o deshacer del run B. Specs de u1-01: un efecto con `item_id` de otro run, una decisión con `table_id` de otro run y un ítem con `table_id` de otro run fallan con violación de FK; `row_ref` y `group_key` de 120 caracteres entran y de 121 fallan.
3. **Datos personales solo en columnas con plazo.** Las únicas columnas que pueden tener datos personales son: `import_staging_rows.data`/`raw`; `import_run_items.before`, `after`, `after_hash`, `normalized_row` y `receipt`; `import_tables.classifier_payload` (enmascarado, con residuales) y `import_tables.document_header` (proveedor, NIT, n.º y total de una factura: un proveedor puede ser persona natural). Todas se purgan con la regla de §4.4. Las demás columnas guardan **solo ids, claves de campo, códigos y conteos**: `import_decisions.options/suggested/chosen`, `import_runs.error_detail`, `import_run_items.revert_message`/`revert_ref`/`group_key`, `import_tables.layout_ops` (operaciones `header_row`, `merge`, `split`, `drop_rows`, `date_order`, `decimal_sep` y `unit` con índices de columna, `row_ref` opacos, un separador literal o un valor de lista cerrada, §3.3 y §7.6), `import_sources.pages_failed_ai`/`page_modes`/`ai_batches` y `import_reverts.scope_detail`. **Encabezados y nombres de hoja** (`column_map`, `locator`) salen del enmascarado por valor (§3.4 regla 4), que tiene residuales (una hoja «Cartera Yuliana», un encabezado «Saldo Dairon»): por D15 se **anonimizan** con la purga de §4.4 (`column_map` → `{column_index, field, decided_by}`; `locator` → «Hoja <n>» / «pág. <n>»). `file_name` (enmascarado) sí se conserva: D15 lo pide («archivo nombre+huella»). `table_key` es opaco (`s<n>`/`p<n>`). `row_ref` y `group_key` son opacos (`ImportRowRef`, §3.5). El texto visible se arma en la UI con claves i18n + `ref` (`{ref_table, ref_id}`).
4. **Unicidad y fusión de ítems** (para que una página reintentada no anote dos veces y el deshacer de un alta no se bloquee por el propio run):
   - Único parcial `(run_id, entity, entity_id) WHERE action IN ('created','updated')`. El runner escribe con `INSERT … ON CONFLICT … DO UPDATE`: conserva `action` y `before` del primer ítem (si los dos son `updated`, una columna que solo cambió el segundo suma su `before`, para que el deshacer también la restaure), reemplaza `after`/`after_hash` por el último estado y agrega el `row_ref` a `normalized_row`. Un cambio de precio sobre la propia entidad se registra como `updated` para entrar en esta regla. Spec de u2-05 y u3-01: producto creado en la hoja «Productos» y re-preciado en «Lista de precios» del mismo run → un solo ítem `created`; el deshacer lo archiva sin `changed_after_import`.
   - Único `(run_id, entity, entity_id, action)` para el resto (`stock_set`, `posted`, `provisioned`, `price_set` sobre una lista de precios, `linked`).
   - **Stock:** la entidad del ítem es el **ajuste** (`entity = 'inventory_adjustments'`): una fila con stock en 3 bodegas da 3 ajustes, 3 ítems y sus efectos con `location_id`.
   - **`after` / `after_hash`:** solo las columnas de los `FieldSpec` del handler, nunca `stock_quantity`, costo promedio, `updated_at` ni contadores que otros flujos mueven (spec de u0-03: una venta posterior que solo cambia stock no cambia el `after_hash`). El costo que la carga de stock reescribe se sigue como efecto `cost_price_change` (punto 5). `after_hash` **no se recalcula** después de la carga de stock: las columnas con un `cost_price_change` del mismo run se comparan con la regla de §9.3 (dueña), no contra el hash tal cual, así que ni la carga ni la restauración del costo dan un falso `changed_after_import`.
5. **Efectos (`import_run_effects`) — la clave de D2 sin el original.** Sin FK a tablas de negocio, a propósito: una FK `RESTRICT` desde aquí bloquearía flujos existentes (anular, archivar); la integridad se comprueba al deshacer. El recibo de stock (`cost_layer_ids`, `movement_ids`, `auto_entry_id`) se guarda como filas `inventory_movement`, `cost_layer`, `cost_layer_consumed` y `accounting_entry`, que la sonda de §9.3 consulta por índice. **`cost_price_change`** (u3-05): antes de llamar al writer de stock se leen `stock_levels.cost_per_unit` de la bodega y `cost_price` del producto o la variante (los que `calculateCostOnReceipt` reescribe); tras la página se guardan como efectos con `ref_table` (`stock_levels`, `products` o `product_variants`), `ref_id`, `value_before` y `value_after`. El deshacer restaura `value_before` solo si el valor actual = `value_after`; si no, `blocked/changed_after_import` «El costo cambió después de la carga» (reglas en §9.4). `ref_status` solo aplica a `accounting_entry` de `inventory.adjusted` (`emit_pending` · `pending` · `posted` · `none` · `skipped_by_decision`), que se resuelve al deshacer buscando el asiento por `(organization_id, 'inventory.adjusted', adjustment_id)` porque lo crea un listener tras el commit (§9.4); `ref_status = 'emit_pending'` marca un evento contable aún no emitido, que el reconciliador reemite (idempotente, §13.4). La compensación no es un `kind`: va en `compensated_by_ref_id`.
6. **Vínculos con negocio.**
   - **Asientos:** `accounting_entries.source_type` (`schema.prisma:9185`) `import_opening`, `import_opening_receivable`, `import_opening_payable` o `import_journal`, y `source_id` (`Int?`, `:9186`) según la tabla única de §6.1, que fija la conversión de `import_run_items.id` (`BIGSERIAL`) con fallo cerrado `IMPORT_TABLE_SOURCE_ID_RANGE`. El vínculo con el run va por `import_run_effects` (`kind = 'accounting_entry'`); ningún predicado depende de `source_id = run.id`. Unicidad de saldos iniciales: §6.3. Reversiones: `voidEntryWithReversal` (`source_type = 'reversal'`, `reversal_of_entry_id`). Contabilidad ve el origen sin consultar `import_*`.
   - **Movimientos de inventario:** `source_module = importSourceModule(run.public_id)` en la carga e `importRevertSourceModule(revert.public_id)` en la compensación (columna `String?`, `schema.prisma:4095`), propagado desde `createAdjustmentInTransaction` hasta `updateStock` (u3-05). Siempre `public_id` y siempre por los constructores de u0-03, que importan u3-01 (sonda) y u3-05 (escritura).
   - **Sonda de stock:** índice existente `inventory_movements(organization_id, product_id, created_at)` (`schema.prisma:4107`) con `created_at > (item.applied_at AT TIME ZONE 'UTC')`: `created_at` es `Timestamp(6)` sin zona (`:4099`) y `applied_at` es `TIMESTAMPTZ`; sin la conversión la frontera se corre según el `TimeZone` de la sesión. Excluye el `source_module` del propio run y de sus deshacer (§9.3). Spec de u3-01 con la sesión en `America/Bogota`.
7. **Cambios fuera de `import_*`:**
   - `notification_type_enum` (`schema.prisma:5425`; columna `notifications.type`, `:5576`): u1-01 agrega `import_needs_review`, `import_completed` e `import_undo_expiring` con `ALTER TYPE … ADD VALUE IF NOT EXISTS`, en su propia migración idempotente (el valor nuevo no se usa en la misma transacción).
   - CxP de apertura: `accounts_payable` no tiene `cancelled_*` (`schema.prisma:12636-12666`). Decidido (§9.4, u3-12): `status = 'cancelled'` + `balance = 0` + nota, **sin cambio de esquema** en E1.
   - Clases PUC 8–9: `account_type_enum` no las tiene (`schema.prisma:6922`). Se excluyen con aviso; ampliar el enum solo si Rafael lo decide, en migración aparte.

### 4.3 Volumen esperado (para dimensionar)

| Tabla | Por run de 50.000 filas | Vida | Peor caso por tienda |
|---|---|---|---|
| `import_staging_rows` | 50.000 × ~1–2 KB (`data` + `raw`) ≈ 75–100 MB; escritas trozo a trozo | §4.4 | `IMPORT_LIMITS.maxLiveStagingRowsPerStore` = **150.000** filas (supuesto, u0-03), contadas **solo en runs activos** (`analyzing`, `needs_input`, `ready`, `queued`, `applying`) |
| `import_run_items` | ≤ 50.000 (más con variantes); tras la purga ≈ 200 B por fila ≈ 10 MB | Permanente | 1 carga por tienda a la vez lo limita a ≈ 50.000 por hora de carga |
| `import_run_effects` | 0–3 por ítem (stock + capa + costo; asiento agregado por tabla); ≈ 100 B | Permanente | Igual que los ítems |
| `import_row_outcomes` (B1, u6-21; con el cuadre, u6-13) | 1 por fila del archivo; ≈ 120 B, más ≈ 160 B del cuadre (`record` y `figures`, medido) ≈ 14 MB por 50.000 | Permanente | Igual que los ítems |
| `import_archives` / `import_archive_entries` (O6, u6-02) | 1 por tabla / 1 por fila; ≈ 200 B, ≈ 200 MB con índices por 1.000.000 de filas | Mientras exista la tienda o hasta que el dueño lo elimine | Una migración de varios años: 1 a 3 millones de filas. El contenido va en S3; toda consulta entra por `store_id` y un índice de u6-02 |

**Tope de staging:** se comprueba con el conteo barato de la verificación de la fuente (§3.1, etapa 0), antes de escribir staging. Si el run lo superaría, el análisis para sin escribir y el run pasa a `needs_input(decisions)` con la tarjeta bloqueante `staging_capacity`: «Tienes 140.000 filas en importaciones abiertas; termina o descarta una para analizar esta», con la lista de esos runs y, en cada uno, «Abrir» y «Descartar» (cancela ese run con la confirmación de §13.3), más «Reintentar análisis» (→ `analyzing`). Vale el `expires_at` de siempre (72 h). Specs de u2-04: dos runs en `ready` de 50.000 + uno nuevo de 60.000 → `staging_capacity`; descartar uno → «Reintentar análisis» sigue; con esos dos en `partial` (no son activos) el nuevo se analiza sin tarjeta.

**Escritura del staging — el análisis es idempotente por fuente.** Un job de análisis puede ejecutarse dos veces (BullMQ reintenta, `maxStalledCount: 1` en `F0:…/analysis/import-analyze.processor.ts:64`, y el worker se detiene en cada deploy, `.github/workflows/deploy-backend-ec2.yml:594`). Por eso: `import_tables` se escribe con *upsert* por `UNIQUE (run_id, source_id, table_key)`; el staging, por lotes de 1.000 con `INSERT … SELECT … WHERE EXISTS (SELECT 1 FROM import_runs WHERE id = $run AND store_id = $store AND status = 'analyzing') ON CONFLICT (table_id, row_number) DO NOTHING` (predicados con `tenantSql`; condición de estado de §13.3); y al reintentar, el extractor retoma cada tabla desde `max(row_number)` ya escrito. Spec de u2-02/u2-04: matar el worker a mitad del análisis de 10.000 filas → al terminar, `count = 10.000` y una sola fila de `import_tables` por `table_key`, sin «N SKU se repiten». Borrado por trozos de 5.000 (`F0:…/cleanup/import-cleanup.constants.ts:75-83`). Con estos topes no hace falta particionar en E1; `import_run_items`/`import_run_effects` se particionan o compactan cuando superen el umbral de §12.3 (paso 5).

### 4.4 Retención (D2, D5, D8, D15)

| Dato | Datos personales | Vida | Quién lo borra |
|---|---|---|---|
| Archivo original conservado (`imports-archive/…`, §18.2) | Sí | Desde que se confirma, mientras exista la tienda o hasta que el dueño lo elimine (R21-1 = A) | El dueño (u6-01); al borrar físicamente la tienda, su prefijo |
| Copia de trabajo en S3 (`imports/…`) | Sí | Hasta que la carga sale de `applying`, se cancela, falla el análisis o expira; tope de 72 h. Disparadores, hermanos de «Dividir» y procedimiento: §11.3 | Job de carga + barrido horario + ciclo de vida S3 a 4 días |
| Derivados: miniaturas `imports/<org>/<store>/<public_id>/pages/<source_id>-<n>.jpg` y texto por página `…/<source_id>-<n>.txt` (§7.2 E1) | Sí | Igual que el original; nada de esto va a columnas. El visor los sirve por el endpoint firmado de §11.2 | Igual. **Nunca** se copian a `ai-scans/…`: el importador no usa `stashQueuedDocument` (`B/common/ai-ingest/documents/queued-document.ts:76`) ni `AiScanJobService.enqueue` (`B/common/ai-scan-jobs/ai-scan-job.service.ts:36`); los lectores se usan como funciones puras |
| Copia del adjunto de Vex en `imports/` | Sí | Igual que el original | Igual |
| Adjunto original del chat (`ai_attachments` + objeto + `derived_text_key`) | Sí | Hoy sin TTL (`B/domains/store/vexi/vexi-attachments.service.ts:216-240`); solo lo borra la purga de la conversación, que conserva los ligados (`B/domains/store/ai-chat/conversation-purge.service.ts:255-300`). **SP22:** al salir de `applying` se borra solo si no está ligado; al cancelar o expirar no se toca | u2-06 (§11.3 punto 3b) |
| `import_staging_rows`, borrador sin confirmar | Sí | **Regla de 72 h (fuente única):** `expires_at` = 24 h desde la última edición; una extensión manual («Guardar 2 días más») y, aparte, la extensión automática de la pausa `ai_quota` para que quepa `resets_at` (§8.5), que no consume la manual. Toda extensión se topa en `created_at + 72 h` (tope publicado por u0-03) | Barrido |
| `import_staging_rows`, filas ya aplicadas | Sí | Se borran página a página tras aplicarse (su `normalized_row` las cubre) | Job de carga |
| `import_staging_rows`, resto de un run que salió de `applying` (pendientes de un `partial`, con error, excluidas, `skipped`) | Sí | A más tardar en `undo_until` (o 7 días después de salir de `applying` si no hay `undo_until`, como en un `failed` de la carga). Un `partial` inactivo se cierra solo en `undo_until` (`close_reason = 'auto_closed'`) | Barrido |
| `import_staging_rows` de un run `cancelled` o `expired` | Sí | Inmediato | Job o barrido |
| `import_staging_rows` de un run `failed` en el análisis | Sí | En `expires_at` | Barrido |
| `import_run_items.before`, `after`, `after_hash`, `normalized_row`, `receipt` | Sí | `undo_until` (7 días); luego `NULL`. El barrido salta los runs en `queued`, `applying` o `needs_input(approval)` y los que tienen un `import_reverts` en `queued`/`running`, y los toma en la siguiente pasada; por eso «Continuar» un `partial` solo se acepta hasta `undo_until − 1 h` (§13.2). Spec de u2-11: un `partial` en `applying` al cruzar `undo_until` conserva sus columnas hasta salir de `applying` | Barrido (u2-11) |
| `import_tables.classifier_payload` y `import_tables.document_header` | Sí (el primero enmascarado con residuales; el segundo, proveedor y NIT) | `NULL` en `min(undo_until, created_at + 7 días)`; si el run nunca llegó a `applying`, al pasar a `cancelled`, `expired` o `failed` (con el staging). Del `classifier_payload` queda su sha256 en `audit_logs.metadata` | Barrido (u2-11) |
| `import_run_items` (entidad, id, acción, fechas, estado del deshacer, `group_key` opaco) | No | Mientras exista la tienda («Creado por la importación #123») | — |
| `import_run_effects` (incluidos `value_before`/`value_after` de costo) | No | Mientras exista la tienda | — |
| `import_tables.column_map` y `locator` | Residuales del enmascarado | Encabezados y nombres de hoja hasta `min(undo_until, created_at + 7 días)` (o al cancelar, expirar o fallar sin llegar a `applying`); luego `{column_index, field, decided_by}` y «Hoja <n>» / «pág. <n>» | Barrido (u2-11) |
| `import_tables` (resto, incluido `layout_ops`), `import_decisions`, `import_runs`, `import_sources` (metadatos; `file_name` enmascarado, como pide D15) | No | Mientras exista la tienda | — |
| `import_row_outcomes`, `import_runs.tally` e `import_tables.row_ledger` (u6-21, u6-21a) | No: solo ids, número de fila, resultado y código | Mientras exista la tienda; u2-11 no los purga | — |
| `import_row_outcomes.figures` y `record`, `import_tables.source_totals`, `import_runs.reconciliation` e `import_migrations` (O6, u6-13) | Solo `record`: huellas de documento, correo y nombre como HMAC por tienda, con clave derivada de `IMPORT_ARCHIVE_SECRET` (sin el secreto no se guarda ninguna); nunca en claro. Lo demás son cifras e ids | Mientras exista la tienda; las huellas de una persona se vacían al suprimirla | El dueño (u6-14) |
| Copia de filas leídas de PDF, fotos y texto libre (`imports-archive/….rows.ndjson.gz`; O5, u6-23) | Sí | Igual que el archivo original, y se elimina con él. Antes de confirmar vive en `…/pages/`, con la copia de trabajo | Igual que el original |
| `import_archives` e `import_archive_entries` (O6, u6-02) | Sí: número de documento comercial, total y `document_hmac` del tercero (nunca en claro) | Mientras exista la tienda, hasta que el dueño elimine el conjunto o se suprima a la persona | El dueño (u6-14) |
| `import_mapping_cache` | No: `header_key` es un HMAC por tienda del encabezado ya enmascarado (§3.3, nivel C), no reversible por diccionario; más la decisión (campos, destino, movimiento) | 180 días sin uso | Barrido |
| `ai_engine_logs` de las apps `import_*` (`input_preview`, `error_message`, `validation_error`) | No (§3.4 regla 13) | La del motor | — |
| Jobs BullMQ | Solo ids | 24 h análisis (`F0:…/analysis/import-analyze.types.ts:15`), 7 días carga | BullMQ |
| Claves Redis de progreso, slots y cancelación | No | TTL 15 min a 24 h | Redis |

El barrido es `ImportCleanupCron`, cada hora en el worker (`F0:…/cleanup/import-cleanup.cron.ts:21`), con las reglas de contexto de §4.5; u2-06 borra el original y sus derivados, u2-11 (`import-retention.service.ts`) purga las columnas con plazo. Se quitan `ORIGINAL_FILE_RETENTION_DAYS = 30` (`F0:…/import-decisions.ts:69`) y `originalDownloadUrlTtlSeconds` (`:184`).

**Specs de retención.** D21 manda sobre D15 en `import_archive_*` y en `imports-archive/`: quedan fuera del invariante (a). u2-06: tras un run con PDF no queda ningún objeto del run fuera de `imports/<org>/<store>/<public_id>/`, y tras salir de `applying` no queda ninguno bajo `…/pages/`. u2-11, con la fixture de una **factura de un proveedor persona natural** (nombre y NIT en `document_header` y en las líneas): (a) tras la purga, ni el nombre ni el NIT (ni ningún otro valor de la fixture, incluida una hoja «Cartera Yuliana» y un encabezado «Saldo Dairon») aparecen en ninguna columna de `import_*`, salvo `import_archive_*` (búsqueda de subcadena en todas las columnas texto/JSONB, `column_map`, `locator` e `import_mapping_cache` incluidas); (b) un run cancelado en `ready` queda con `document_header` y `classifier_payload` en `NULL`; (c) sigue existiendo lo que D15 manda conservar: por ítem `entity`, `entity_id`, `action`, `applied_at`, `revert_status`; por run `user_id`, fechas y `counters`; por fuente `file_name` enmascarado y `sha256`.

**Copias de seguridad:** los respaldos de la base y del bucket conservan los datos según su propia retención. Se documenta en la política de privacidad; no se intenta borrar de los respaldos.

### 4.5 Aislamiento multi-tenant (`runIsolated`, nunca `run`)

| Regla | Evidencia |
|---|---|
| **Todo ejecutor fuera de una petición HTTP** construye su contexto con `RequestContextService.runIsolated`, por run y con el tenant de ese run: workers (`import-analyze`, `import-analyze-ai`, `import-apply`, `import-revert`), **crones** (limpieza, cierre en `undo_until`, reconciliador de cargas de cada minuto, aviso D-1) y jobs de reanudación programada. Ningún listener de compra reanuda runs (§3.3). Para encontrar los runs afectados consultan `import_*` con `withoutScope()` y predicado explícito `store_id`/`organization_id`; luego ejecutan cada run dentro de su propio `runIsolated` | `runIsolated` en `B/common/context/request-context.service.ts:66`. `run` escribe el estático `currentContext` (`:49-50`), que `getContext()` usa como respaldo con el ALS vacío (`:73-74`); el worker es el mismo que procesa `ai-scan`, que usa `run` (`B/common/ai-scan-jobs/ai-scan.processor.ts:45`) y deja el último tenant |
| **El cobro de IA depende del ALS:** sin `store_id` en el contexto, el motor salta la puerta del pool (`B/ai-engine/ai-engine.service.ts:3025-3026`) y el registro del consumo (`:3121-3122`) | Toda llamada K o L ocurre dentro del `runIsolated` del run. Specs de u4-05: (a) el job de reanudación programada de la tienda A corre tras un `ai-scan` de la tienda B → lee y descuenta solo en A; (b) dos runs de tiendas distintas leen con IA en el mismo worker → cada pool descuenta solo lo de su run |
| Patrón a copiar | `B/domains/store/bulk-uploads/bulk-upload-jobs.processor.ts:37-45` (con `roles` y `permissions`); F0 ya lo cumple en `F0:…/analysis/import-analyze.processor.ts:83` |
| **No** reutilizar el procesador de `ai-scan` para el lector genérico | `ai-scan.processor.ts:45` usa `run`. El carril IA tiene su propio procesador aislado; de `AiScanJobService` solo se usan funciones puras |
| Deuda vecina | Reindexado de embeddings (`B/ai-engine/queue/processors/ai-embedding.processor.ts:60`) y generación (`ai-generation.processor.ts:44`) usan `run`. Ticket aparte para Rafael; el gateway encola esos jobs, no los ejecuta en su contexto |
| Lecturas del run | Por `StorePrismaService` (filtro por tienda) + regla de autor: cada quien ve, analiza y confirma **sus** runs con `store:imports:use`; los de otras personas exigen `store:imports:read`. `public_id` es el único id en URL, SSE, S3 y Vex. El visor de páginas (§11.2) sigue esta regla |
| **Donde el scope automático no llega** | El filtro de `StorePrismaService` **no** cubre: (1) lo que corre dentro de `$transaction`, que va al `baseClient` sin scope (`B/prisma/base/base-prisma.service.ts:45-47`); (2) el SQL crudo (`$queryRaw`/`$executeRaw`, `:57-71`, «callers must bind tenant predicates»); (3) `upsert`, `findFirstOrThrow` y `findUniqueOrThrow`, fuera de la lista del scope (`B/prisma/services/store-prisma.service.ts:503-515`); (4) un writer viejo que recibe `ctx.tx` (regla de C2, §2.2). **Regla:** dentro de `tx`, en SQL crudo (`ANY($1)`, `GROUP BY`, `ON CONFLICT`, `INSERT … SELECT`, `COPY`) y en `upsert`, todo predicado lleva `store_id` (u `organization_id`) **explícito**, armado con `tenantSql` (u0-03). Lo reutilizan u2-04 (resolver, duplicados y escritura del staging), u2-05 (fusión de ítems y **todo** handler con `ctx.tx`), u2-10 (mover filas), u3-01 (sonda) y u3-13 (deshacer), cada una con un spec de **dos tiendas** que comparten claves (mismo SKU, mismo documento) |
| Barrido de limpieza | Multi-tienda: lista con `withoutScope()` y filtro explícito `store_id` por lote (como F0, `F0:…/cleanup/import-cleanup.service.ts:143,159`). Todo borrado (staging, ítems, S3, adjunto del chat) lleva `store_id`/`organization_id` en el predicado; solo cuando llama a un servicio de dominio lo envuelve en `runIsolated` con el tenant del run. Spec de u2-06: un run de la tienda A vence justo después de un `ai-scan` de la tienda B → lo de A queda borrado y nada de B cambia |
| Permisos en el worker | Snapshot con `permissions` + **relectura** de los permisos actuales al iniciar la carga y el deshacer: si se los quitaron después de la vista previa, la tabla falla con 403 y el run sigue la fila `applying` de §13.2 (`partial` si algo se aplicó, `failed` si nada) |

### 4.6 Modelo consolidado: única lista de columnas (prevalece sobre §9.2)

Una migración de tablas (u1-01) más la del enum de notificaciones (§4.2 regla 7), ambas aditivas, idempotentes, `DATA IMPACT: none`, con los chequeos de §4.1, solo FKs `RESTRICT` y las FKs compuestas de §4.2. Los 9 modelos, y los que suman B1 y O6, van en `store_scoped_models`. Además de `id`, `store_id`, `organization_id` y `created_at` en todas, y de `run_id INT NOT NULL` en todas las hijas del run:

**`import_runs`** (F0 + C) — permanente.

| Columnas | Notas |
|---|---|
| `public_id`, `number INT NOT NULL` (correlativo por tienda para «Importación #123»: se asigna al crear el run con `pg_advisory_xact_lock(hashtext('import-run-number:' || store_id))` + `max + 1`; `UNIQUE (store_id, number)`), `user_id`, `origin VARCHAR(8) DEFAULT 'importer'` (`importer`/`vex`; mismos valores que la «Vía» de §2.6; F0 tenía `DEFAULT 'ui'`), `context` (JSONB: pista de módulo, `return`, `scope` `store`/`organization`), `status VARCHAR(20)` (§13.2), `revision`, `stage_progress`, `lane` (`fast`/`ai`, §3.2), `row_count`, `table_count`, `counters` (JSONB: creados, actualizados, omitidos, errores, revertidos, bloqueados, `ai_tokens`; viaja en el SSE) | De F0; `status` amplía a `partially_reverted` |
| `needs_input_reason VARCHAR(20)` | `decisions` · `ai_consent` · `ai_quota` · `ai_unavailable` · `subscription_state` · `approval` (enum cerrado de §3.5) |
| `ai_consent JSONB` | `ImportAiConsent` de §3.5 (solo valores estables). `NULL` = sin aceptación: el carril IA no se encola |
| `ai_estimate JSONB`, `ai_usage JSONB` | Estimado de K (`{calls_max, tokens_max}`; la vista lo expone como `classifier_estimate`, §3.5), calibrado con `import_sources.ai_batches` de runs anteriores; `ai_usage` suma por llamada (`since_consent` incluido, §13.4) |
| `ai_resets_at TIMESTAMPTZ`, `ai_pause_seq SMALLINT NOT NULL DEFAULT 0`, `ai_resume_job_id VARCHAR(64)` | Pausa `ai_quota`: `ai_pause_seq` sube en cada entrada a `ai_quota`; el job diferido se llama `importAiResumeJobId(public_id, ai_pause_seq)` = `import-ai-resume-<public_id>-p<n>` (≤ 64, sin `:`, que BullMQ rechaza en ids propios). `resume_now` borra el job diferido de ese `ai_pause_seq`. Solo se programa si cabe en la vida del borrador (§4.4). Specs de u4-05: el id cumple `^[^:]+$`; dos pausas en un mismo run se reanudan las dos |
| `apply_job_id VARCHAR(64)`, `heartbeat_at TIMESTAMPTZ` | Job de `import-apply` dueño del run (barrera de entrada de §3.2) y su latido cada 30 s; el reconciliador de cada minuto da el job por muerto a los 2 min sin latido (§13.4). Índice `(status, heartbeat_at) WHERE status IN ('applying','reverting')` |
| `expires_at`, `confirmed_revision`, `confirmed_at`, `confirmed_by` | Vida del borrador (§4.4) y revisión congelada (etapa 8) |
| `applied_at`, `completed_at`, `undo_until` | Inicio de la carga; **primera** salida de `applying` a `completed` o `partial` (se fija una vez; un `failed` o un `applying → ready` no tienen `completed_at`); `undo_until = completed_at + 7 días` en la misma transacción, no se mueve, tope del deshacer y de la vida de un `partial` |
| `close_reason VARCHAR(12)` | `user_closed` · `auto_closed` cuando un `partial` pasa a `completed`; `handed_off` cuando un run de solo líneas de documento las entrega a POP o Remisiones (u3-16) |
| `cancel_requested_at`, `failure_code VARCHAR(32)` (`ImportRunFailureCode`, §3.5; solo con `status = 'failed'`), `error_detail JSONB` | Cancelación cooperativa (§13.3) y causa del `failed` (§13.5), sin valores; la UI la traduce con la tabla de §14.9 |
| `parent_run_id INT NULL` | Run hijo de «Reintentar filas con error» (§13.5) |
| `split_group_id UUID NULL`, `split_part SMALLINT NULL` | «Dividir en 2» (abajo, §12.1): se fijan (`split_part = 1`) al aceptar `POST …/split` (§12.1, punto 2) y se borran si al final cabe en una sola; la parte 2 nace al cerrar la etapa 5. Hermanos exentos entre sí del rechazo por sha256 (§11.6) |
| `vex_row_reservation JSONB` | `{ key, reserved }` (§10.3); se borra al ajustarla |
| `undo_expiring_notified_at TIMESTAMPTZ` | Aviso D-1 `import_undo_expiring` ya enviado (u3-13) |
| `tally JSONB` | Recuento de S26a por tabla y total; se fija al salir de `applying` y al continuar un `partial` (u6-21) |
| `archive_status VARCHAR(10) NULL` | `pending` · `writing` · `complete` · `failed`: archivo histórico del run (O6, u6-02) |

Índices: F0 (`(store_id, created_at)`, `(store_id, status)`, `(expires_at)`) + `(undo_until) WHERE undo_until IS NOT NULL` + `(ai_resets_at) WHERE status = 'needs_input'` + `(split_group_id) WHERE split_group_id IS NOT NULL`.

**`import_sources`** (F0 + C) — metadatos permanentes; copia de trabajo en S3 ≤ 72 h. B1 (u6-01) suma `archive_key`, `archive_version_id`, `archived_at`, `archive_deleted_at` y `archive_deleted_by` del original conservado (el run hijo de un reintento hereda los del padre, sin otra copia); O5 (u6-23), `archive_rows_key` de las filas leídas.

| Columnas | Notas |
|---|---|
| `s3_key` (nullable, **sin índice único**: los hermanos de «Dividir» comparten clave), `s3_version_id` (leído por el servidor con `headObjectMeta`, u1-03), `sha256` (bytes), `file_name` (saneado y enmascarado por valor: «Clientes Juan Pérez 1032456789.xlsx» → «Clientes [NOMBRE] [NUM-10].xlsx»), `size_bytes`, `format_class`, `mime`, `page_count`, `lane` | Se conservan siempre `sha256`, nombre, tamaño, tipo y páginas (auditoría) |
| `content_fingerprint` | Huella comparable con `bulk_upload_logs.file_hash` (C4, §2.2): `computeBulkFileFingerprint` en el `worker_thread` si el archivo tiene ≤ 10.000 filas; si no, `NULL`. Índice `(store_id, content_fingerprint)`; alimenta `duplicate_of` |
| `storage_status` (`pending_upload` · `stored` · `delete_pending` · `deleted` · `delete_failed`), `delete_reason` (`load_finished` · `cancelled` · `expired` · `analysis_failed` · `max_age`), `delete_attempts`, `deleted_at` | Borrado D5 (§11.3). Índice `(storage_status, created_at)` para el barrido |
| `origin_ref` (`vex_attachment:<id>`), `chat_attachment_kept` (`NULL`/`'linked'`), `chat_attachment_s3_keys JSONB NULL` | Adjunto del chat (§10.2, §11.3): claves S3 pendientes de borrar tras borrar la fila; el barrido reintenta y la limpia |
| `row_count_estimate INT NULL` | Conteo barato de la verificación (§3.1 etapa 0); alimenta `row_limit` y el tope de staging |
| `pages_total`, `pages_done INT`, `page_modes JSONB` (`[{n, mode}]` con `text`/`text+image`/`image`), `pages_pending INT[]`, `pages_failed_ai JSONB` (`[{page, code}]`, §13.4) | Lectura de documentos **por fuente**: existen antes de que L cree ninguna tabla. Lo guardado no se vuelve a leer ni a cobrar; «Reanudar» lee solo `pages_pending`; con `pages_failed_ai` no vacío, las tablas de la fuente no entran en `can_confirm` |
| `ai_batches JSONB` | Por lote: `{pages, mode, estimate, tokens_in, tokens_out, calls, dedup_id, status, reason}` con `status` ∈ `in_flight` · `saved` · `failed` · `excluded` (§7.2) y `dedup_id = import:<public_id>:s<source_id>:<lote>:<intento>`; tokens de `extractWithUsage` (u1-02). Sin valores. Fuente del estimador |

**`import_tables`** (nueva) — una fila por tabla detectada; permanente salvo las dos columnas con plazo.

| Columnas | Notas |
|---|---|
| `id BIGSERIAL`, `run_id`, `source_id`, `table_key VARCHAR(64)` (opaco), `locator VARCHAR(120)` («Hoja1», «pág. 3»; enmascarado y anonimizado en la purga, §4.4) | Identidad. `UNIQUE (id, run_id)` y `UNIQUE (run_id, source_id, table_key)` (análisis idempotente, §4.3) |
| `target_key`, `movement`, `source_system`, `column_map JSONB` (`{column_index, header, field, confidence, decided_by}[]`; la purga quita `header` y `confidence`), `decided_by JSONB`, `confidence NUMERIC(4,3)`, `signature_hash VARCHAR(64)` | Clasificación y enlace con la caché |
| `status` | `pending` · `pending_ai` (su fuente tiene `pages_pending` tras un corte del pool) · `rereading` (§7.6) · `ready` · `applying` · `applied` · `failed` · `skipped` · `deferred` (destino aún no integrado, andamiaje de §2.4) · `unsupported` (§3.3) |
| `deferred_kind VARCHAR(32) NULL`, `unsupported_kind VARCHAR(32) NULL` | Claves de `IMPORT_DEFERRED_KINDS` / `ImportUnsupportedKind` |
| `is_manual BOOLEAN DEFAULT false`, `layout` (`grid`/`raw`/`NULL`, §7.2 E2), `layout_ops JSONB` (§7.6; sin datos personales, §4.2 regla 3) | Tabla a mano (`extracted_by: 'manual'`) y ajustes de tablas `raw` |
| `document_header JSONB` | Encabezado de factura o remisión (§7.6). **Con datos personales:** se purga con la regla de §4.4 |
| `classifier_payload JSONB` | Carga útil enmascarada que salió (§3.4 regla 12). Se purga con la regla de §4.4 |
| `page_mark JSONB NULL` (B1, u6-26) | Página en curso de un escritor que confirma fuera de la transacción del runner (§13.4). Sin valores; se borra con el commit de la página |
| `is_payroll BOOLEAN DEFAULT false` (B1, u6-21a) | Hoja oculta cuyos encabezados son de empleados o nómina: descargar el original exige ese permiso (§18.2) |
| `row_ledger JSONB NULL` (B1, u6-21a) | Filas recibidas, primera y última, y rangos descartados con motivo, sin valores; en toda tabla, también `deferred` y `unsupported`. Alimenta el recuento de §18.1. `row_count` sigue contando solo el staging |
| `atomicity VARCHAR(8)` (`page`/`table`, D9), `row_count`, `apply_order INT`, `apply_cursor JSONB` (`{last_row_id, pages_done}`) | Carga y reanudación (§13.4). Índice `(run_id, apply_order)` |

El texto por página y las miniaturas **no** van en columnas: viven en S3 (§4.4).

**`import_decisions`** (nueva) — permanente. `table_id` (nullable, FK compuesta `(table_id, run_id)`), `kind VARCHAR(32)` (`ImportDecisionKind`, lista cerrada de §3.5 = filas de §14.5; `ai_quota` es motivo de `needs_input`, no tarjeta), `impact` (`low`/`high`; la UI pinta solo con este campo), `options`, `suggested`, `suggested_by`, `chosen`, `chosen_by` (`user` · `suggested`; quién sugirió va en `suggested_by`: `rule` · `cache` · `classifier`), `chosen_at`, `status` (`open`/`resolved`/`obsolete`). Una decisión de bajo impacto con sugerencia nace `resolved` con `chosen_by = 'suggested'` (§3.3). Índice `(run_id, status)`. Un run con decisiones `open` de impacto alto no pasa a `ready`; una `open` de bajo impacto deja su tabla fuera de `can_confirm`.

**`import_staging_rows`** (F0 + C) — borrador 24 h, tope 72 h; tras salir de `applying`, a más tardar `undo_until` (§4.4). B1 (u6-20) suma `matched_by VARCHAR(16) NULL` y `existing_choice VARCHAR(16) DEFAULT 'keep'` (§18.4.1).

| Columnas | Notas |
|---|---|
| `table_id BIGINT` (FK compuesta), `row_ref VARCHAR(120)` (opaco), `row_number`, `action`, `status`, `errors` | Como F0, con `row_ref` opaco (`ImportRowRef`, §3.5). `UNIQUE (table_id, row_number)` (análisis idempotente, §4.3) |
| `existing_id` | Registro con el que coincidió, resuelto por el `RelationResolver` con `tenantSql` (§4.5); la UI muestra «Coincide con: …» |
| `group_key VARCHAR(120)` | Grupo de la fila (producto + variantes, asiento + líneas, cliente + direcciones), fijado en el análisis. **Opaco:** el `row_ref` de la fila cabeza del grupo. Lo usan «Dividir en 2» (§12.1) y el deshacer por grupo (§9.3) |
| `data JSONB`, `raw JSONB` | Fila normalizada y editada (la que se carga) y fila como se extrajo (para «restaurar celda» y el diff) |
| `match_key VARCHAR(200)` | Clave normalizada para duplicados intra-archivo. Índice `(run_id, table_id, match_key)` |
| `edited`, `excluded`, `row_version`, `extraction_confidence NUMERIC(4,3)` | Edición optimista y confianza de lo leído de PDF o foto (D10) |

**`import_run_items`** (F0 + C + D) — permanente; `normalized_row`, `before`, `after`, `after_hash` y `receipt` → `NULL` en `undo_until`.

| Columnas | Notas |
|---|---|
| `table_id` (FK compuesta), `row_ref` | De qué tabla y fila salió (soporte sin el original, D5) |
| `entity`, `entity_id`, `action` (`created`, `updated`, `stock_set`, `posted`, `provisioned`, `price_set`, `linked`), `movement`, `group_key`, `undo_mode` (`exact`/`best_effort`, §3.5) | `entity_id` admite `NULL` solo mientras se escribe un asiento histórico en la misma transacción (§6.1). `UNIQUE (id, run_id)` |
| `normalized_row JSONB` | Filas exactas aplicadas (`{row_ref, data}[]` si hubo fusión). Sustituye al archivo para soporte y «lo importado» |
| `before`, `after JSONB`, `after_hash VARCHAR(64)`, `receipt` | Alcance de `after`: §4.2 regla 4 |
| `applied_at TIMESTAMPTZ` | Frontera para detectar movimientos posteriores (D2) |
| `revert_status` (`pending` · `reverted` · `blocked` · `failed` · `not_applicable`), `revert_reason VARCHAR(40)` (un asiento que ya estaba anulado con reversión queda `reverted` con `revert_reason = 'already_reverted'`; no existe `skipped`), `revert_message VARCHAR(120)`, `revert_ref JSONB`, `revert_id` (FK compuesta a `import_reverts`), `reverted_at` | Motivo tipado de §9.3 + clave de mensaje + referencia por id (`{ref_table: 'orders', ref_id: 123}` → «Vendido en la orden #123») |

Índices: F0 (`(run_id)`, `(store_id, entity, entity_id)`) + `(run_id, table_id)` + `(run_id, revert_status)` + los dos únicos de §4.2 regla 4.

**`import_run_effects`** (nueva) — permanente, sin FK a tablas de negocio. `item_id` (FK compuesta), `kind` (`EffectKind`, §3.5), `ref_table VARCHAR(40)`, `ref_id INT NULL`, `product_id`, `variant_id`, `location_id` (nullable, para la sonda sin leer JSON), `qty NUMERIC`, `amount NUMERIC`, `value_before NUMERIC NULL`, `value_after NUMERIC NULL` (solo `cost_price_change`), `ref_status VARCHAR(20)` (`EffectRefStatus`, §3.5), `compensated_by_ref_id INT`. Reglas en §4.2 regla 5. Índices `(run_id, kind)` y `(store_id, ref_table, ref_id)`.

**`import_reverts`** (D) — permanente. `public_id`, `run_id`, `user_id`, `scope` (`all`/`modules`/`items`), `scope_detail` (solo ids, ya ampliado con `IMPORT_REVERT_DEPENDENCIES`), `status` (`previewing`, `queued`, `running`, `completed`, `partial`, `failed`; el run nunca pasa a `failed` por un deshacer), `counts`, `cursor JSONB` (`{last_item_id, items_done}`), `attempts`, `started_at` (la ventana se valida con `started_at < undo_until`, §13.2), `finished_at`. `UNIQUE (id, run_id)`.

**`import_row_outcomes`** (B1, u6-21) — permanente, sin datos personales en claro (`record`, §4.4). `source_id`, `table_key`, `row_number`, `outcome VARCHAR(12)` (los 9 resultados de §18.1), `failure_code`, `matched_by`, `entity`, `entity_id`. `UNIQUE (run_id, source_id, table_key, row_number)`; índice `(store_id, run_id, outcome)`.

**Cuadre contra el sistema anterior** (O6, u6-13) — permanente (§4.4). `import_migrations`: `store_id`, `organization_id`, `source_totals` (totales que escribe la persona, por línea, con las importaciones para las que valen), `created_by`; agrupa importaciones por `import_runs.migration_id` (FK compuesta con `store_id`). Columnas nuevas, todas opcionales: `import_tables.source_totals` (fila «Total» del archivo), `import_runs.reconciliation` (por hoja y línea, lo que traía el archivo y lo que quedó en Vendix), `import_row_outcomes.figures` (lo que valía la fila que no cargó) y `import_row_outcomes.record` (huellas, cifras e ids para reconocer el mismo registro en otro archivo).

**`import_archives`** e **`import_archive_entries`** (O6, u6-02) — mientras exista la tienda (§4.4). Una por tabla: tipo, sistema de origen, nombre, columnas, filas, `status`. Una por fila: `archive_id`, `row_number`, `chunk`, `entry_date`, `document_number`, `document_hmac`, `total`, `state` (`loaded`/`reverted`/`erased`/`archive_only`), `reason`, `entity`, `entity_id`. Índices en la ficha de u6-02.

**`import_mapping_cache`** (F0 + C) — 180 días sin uso. `signature_hash` (HMAC del **conjunto** ordenado de `header_key` + clase de formato: solo para encontrar candidatos con `(store_id, signature_hash)`, `F0:apps/backend/prisma/schema.prisma:2926`), `header_keys` (`header_key` por encabezado, §3.3 nivel C; reemplaza `headers_normalized` de F0), `decision` (destino, movimiento y mapa **`header_key → field`**; nunca índices de columna, encabezados ni valores), `hits`, `last_used_at`. Al aplicar, cada campo va a la columna cuyo `header_key` coincide. Spec de u2-02: el mismo libro con Precio y Costo permutados → cada campo cae en su columna; un libro al que le falta un encabezado → esa columna es *miss*. Spec de u2-11: ningún `header_key` coincide con el sha256 sin sal de un encabezado de la fixture. La UI dice «Recordado de tu importación del 4 dic» sin listar encabezados.

**Runs hermanos de «Dividir en 2» (u2-10; reglas de corte y orden de carga en §12.1).**
- `POST …/split` (estados en §12.1, punto 2) marca el run como parte 1; el análisis corre **una vez** en ese run. Al cerrar la etapa 5, u2-10 crea la parte 2 en **una transacción**: fila en `import_runs` (mismo `user_id`, `origin`, `context`, `expires_at`, `split_group_id`), su propia fila en `import_sources` con los mismos `sha256`, `s3_key`, `s3_version_id`, `file_name`, `content_fingerprint` y `storage_status`, copias de `import_tables` (tablas espejo con `source_id` de la fuente nueva) y de `import_decisions` (con `table_id` traducido). El `number` de la parte 2 se toma al final de la transacción, cuando las filas ya se movieron: su bloqueo por tienda no frena «Nueva importación» durante el corte.
- Las filas pasan con `UPDATE import_staging_rows SET run_id = $B, table_id = <espejo> WHERE run_id = $A AND store_id = $s AND group_key = ANY($g)`, una sentencia por tabla y por bloque de ≤ 5.000 `group_key`, en la misma transacción: `run_id` y `table_id` cambian juntos, así que las FKs compuestas se cumplen en cada fila. `row_ref` y `group_key` no cambian; por eso la ubicación legible nunca sale del `source_id` de `row_ref` (§3.5). Luego se recalculan `row_count` y contadores de ambos runs. `ai_batches` y `ai_usage` quedan en la parte 1: lo leído no se cobra dos veces.
- El objeto S3 vive bajo el `public_id` de la parte 1; su borrado se evalúa por `split_group_id` (§11.3, punto 1b).
- Specs: u1-01 «dos fuentes hermanas con la misma `s3_key` se insertan»; u2-10 «tras dividir, ninguna fila de la parte 2 apunta a una tabla de la parte 1, filas de A + B = total y ningún `group_key` queda partido»; u2-10 con dos tiendas: el `UPDATE` no toca filas de otra tienda con el mismo `group_key`; u2-10: la exportación de errores de la parte 2 muestra el nombre del archivo.

---

## 5. Módulos destino y movimientos (cubre R4, R7, R8, D2, D4, D5, D7, D9, D10, D11, D13, D16, D17, D18 · S2, S4, S7, S8, S12, S18, S19)

> Citas verificadas contra `origin/develop` = `13e1ef800` (8-dic-2026). `B/` = `apps/backend/src/`; `W/` = worktree `Vendix-importador` (rama `feat/importador-universal`); `I/` = `B/domains/store/imports/`.

### 5.1 Hallazgos del código que condicionan el diseño

| # | Hallazgo | Evidencia | Consecuencia |
|---|---|---|---|
| H1 | El catálogo de destinos de la rama tiene 11 claves; **no** incluye PUC, saldos iniciales, CxC/CxP, precios ni categorías como destino | `W/…/imports/contracts/imports-contract.ts:86-98` (`IMPORT_TARGET_KEYS`); `:111-121` (`chart_of_accounts` solo como lookup) | Se amplía el catálogo (§5.2). Por D9 entran en E1 `chart_of_accounts`, `opening_balances`, `journal_entries`, `receivables_opening`, `payables_opening`. |
| H2 | Movimientos de la rama: 11; alto impacto: 6 | `imports-contract.ts:128-140`, `:152-159` | Se conservan y se agregan `journal_entry` y `chart_upsert`. |
| H3 | El adaptador base deshace `created` archivando si no hay dependientes y `updated` restaurando `before` si el `after_hash` coincide, en una transacción `Serializable` propia | `W/…/imports/adapters/bulk-import-target.adapter.ts:724-860` (`Serializable` `:752`) | Se conserva la lógica; la transacción la abre el motor de deshacer (§9.3). |
| H4 | Los dependientes de clientes ya están listados (15 tablas + membresías activas + otra tienda) | `W/…/adapters/party/customers-import-target.adapter.ts:63-91` | Patrón a repetir por módulo para «movimiento posterior» (§9.3). |
| H5 | `initial_load` solo aplica con existencia 0 y entrada positiva; si no, se degrada a `count_variance` | `B/domains/store/products/products-bulk.service.ts:1090-1125`; `B/domains/store/inventory/adjustments/inventory-adjustments.service.ts:600-646` | El ítem guarda el tipo **real** aplicado. |
| H6 | `initial_load` con entrada crea capa de costo y **reescribe el costo**: `stock_levels.cost_per_unit` y `cost_price` del producto o la variante. Ningún otro ajuste crea capa ni cambia costo | `inventory-adjustments.service.ts:519-551`; `B/domains/store/inventory/shared/services/costing.service.ts:501-632` (escrituras `:603-625`) | Toda salida (también la compensación) consume capas y no toca el costo: §9.4 corrige capas y restaura el costo con el efecto `cost_price_change`. |
| H7 | El asiento del ajuste lo crea un listener **después** del commit: `createAdjustment` llama a `emitInventoryAdjusted` (`:220`, definición `:696`), que solo emite con costo > 0; contrapartida 3105 si es `initial_load`, 5295 en cualquier otro caso | `inventory-adjustments.service.ts:200-222`, `:696-720`; `B/domains/store/accounting/auto-entries/accounting-events.listener.ts:1372-1400`; `B/domains/store/accounting/account-mappings/account-mapping.service.ts:278-286` | La compensación **no** emite el evento (iría contra 5295); el asiento original se revierte aparte (§9.4). |
| H8 | `createAdjustmentInTransaction` corre en la transacción del llamador y **no** emite el evento | `inventory-adjustments.service.ts:342-355` | El importador emite tras el commit de su página; «sin asiento» = no emitir (§6.4). |
| H9 | `updateStock` acepta `source_module`, pero `createAdjustmentInTransaction` no se lo pasa | `B/domains/store/inventory/shared/services/stock-level-manager.service.ts:80`, `:1847-1858`; `inventory-adjustments.service.ts:554-568`, opciones `:107-116` | Aditivo: `AdjustmentCreationOptions.source_module?`. Valores solo por los constructores de u0-03: `importSourceModule(run.public_id)` → `'imports:<run_public_id>'`, `importRevertSourceModule(revert.public_id)` → `'import_revert:<revert_public_id>'`. |
| H10 | Gate de aprobación de ajustes: `adjustmentGateInput` (**privado**, `:269-311`) exime solo `initial_load`; la solicitud lleva `request: { method: 'createAdjustment', args: [data] }` (`:310`) y al aprobarse el procesador **repite** `createAdjustment` (`B/domains/store/workflows/gates/approval-gate.processor.ts:97-100`, `:164-165`). Con `method = GATE_RETRY_BY_REQUESTER` (`approval-gate.ts:27`) el procesador no ejecuta nada (`approval-gate.processor.ts:236`). `requestAdjustmentApprovals` lanza 409 si alguna queda pendiente (`inventory-adjustments.service.ts:248-267`) | ver evidencia | Aditivo en u3-05 (§5.3.2): opción `retry_by_requester` y `adjustmentGateInput` público con `db?`. |
| H11 | Borrar un ajuste revierte el stock pero **no** el asiento | `inventory-adjustments.service.ts:1348-1400` | El deshacer no usa `deleteAdjustment`. |
| H12 | La agrupación padre/variantes vive en `buildProductTree` | `B/domains/store/bulk-import/handlers/products-bulk-import.handler.ts:683` (llamada `:172`) | Vista previa e ítems de productos agrupan igual (§15). |
| H13 | Precios por lista: `upsertProductOverride` / `removeProductOverride` escriben con `this.prisma` (fuera de cualquier `tx`); la tabla no tiene `store_id` | `B/domains/store/price-tiers/price-tiers.service.ts:354`, `:489-512`; `apps/backend/prisma/schema.prisma:3639-3665` | u3-08 agrega `{ tx? }` aditivo a ambos (§5.3.1). |
| H14 | `createFromEvent` de CxC y CxP fuerza `issue_date = now()`, usa `this.prisma`, fija `paid_amount = 0` y `balance = original_amount`, y no genera asiento | `B/domains/store/accounts-receivable/accounts-receivable.service.ts:618-653`; `B/domains/store/accounts-payable/accounts-payable.service.ts:522-557` | Aditivo `issue_date?` y `tx?`; el asiento de apertura lo arma el importador (§6.4). |
| H15 | CxC tiene columnas de cancelación y su pago rechaza `cancelled`; CxP no las tiene y su pago solo rechaza `paid`/`written_off`. `writeOff` de ambas no rechaza `cancelled` | `schema.prisma:12433-12466`, `:12636-12660`; `accounts-receivable.service.ts:262`, `:415-437`; `accounts-payable.service.ts:211`, `:479-501` | Deshacer CxP = `cancelled` + `balance = 0` + nota, sin migración. Guards nuevos en u3-12. |
| H16 | Ya existe el importador de asientos y saldos (`importEntries`, cuadre exacto en `Decimal`, borrador, todo o nada) | `B/domains/store/bulk-import/handlers/journal-entries-bulk-import.handler.ts:83-141`, `:343-377`; `B/domains/store/accounting/journal-entries/journal-entries.service.ts:875-1048` | Un solo writer contable con opciones nuevas (§6.1). |
| H17 | Extractos: `bank_transactions` con `@@unique([bank_account_id, external_id])` y `external_id` nulable. `importStatement` parsea (`StatementParserFactory`: CSV, OFX, MT940, `parsers/statement-parser.factory.ts:32`), inserta con `createMany({ skipDuplicates: true })`, que no devuelve ids, y recalcula el saldo con `this.prisma` | `schema.prisma:11252-11276`; `B/domains/store/accounting/bank-reconciliation/bank-transactions.service.ts:97-166`; `…/bank-accounts.service.ts:533` | Writer extraído con `tx` que devuelve los ids (§5.3.4). |
| H18 | `PurchaseOrdersService.create` siempre crea la OC en `draft` (`:2860`) en su propia `$transaction` (`:2393`); `cancel` también (`:3983`) y rechaza `partial`/`received` | `B/domains/store/orders/purchase-orders/purchase-orders.service.ts:2332`, `:2393`, `:2860`, `:3977`, `:3983`; enum `schema.prisma:6574-6580` | `create` y `cancel` con `{ tx? }` aditivo (D18). |
| H19 | `ExpensesService.create` crea el gasto `pending` en su propia `$transaction` (`:166`), con trigger `expense.created` (`:197`) y, si la tienda gobierna gastos, la solicitud de aprobación tras el commit (`:209-210`). Sin asiento: nace con `expense.approved` (`accounting-events.listener.ts:592`). `ExpenseFlowService.cancel` acepta `pending → cancelled` | `B/domains/store/expenses/expenses.service.ts:149-213`; `B/domains/store/expenses/expense-flow/expense-flow.service.ts:18-32`, `:227-260` | Writer de gastos con `tx` (§5.3.3). |
| H20 | En la carga de productos, la columna de cantidad la escribe el propio writer: `uploadProducts` llama a `applyInitialLoadAdjustment` (`:3982`) → `createAdjustment` en su propia transacción, sin `source_module` (`products-bulk.service.ts:1090-1125`) | ver evidencia | El importador nunca pasa cantidad al writer de productos: el stock es un ítem `inventory_adjustments` propio (§5.3.1). |
| H21 | Categorías y marcas las crean `findOrCreateBrand` / `findOrCreateCategory`, **privados** y con `this.prisma` (`products-bulk.service.ts:4468-4495`, `:4497-4532`); un valor numérico se toma como id y no crea nada (`:4222-4223`, `:4256-4257`). `categories` y `brands` son únicos por `(store_id, slug)` (y marcas por `(store_id, name)`) **sin excluir archivadas** (`schema.prisma:1625-1665`) | ver evidencia | u3-03 los crea en `ctx.tx` como ítems y pasa ids al writer (§5.3.1). |
| H22 | `product_variants` no tiene columna de estado. La referencian 28 modelos (26 por `product_variant_id`, más `product_price_tier_overrides.variant_id` y `product_options.component_variant_id`) más la relación implícita con `supplier_products`; 14 borran **en cascada** (entre ellos `inventory_movements:4103`, `stock_reservations:4385`, `purchase_order_items:4542`, `sales_order_items:4785`, `stock_transfer_items:4885`, `return_order_items:4930`, `inventory_cost_layers:10662`) y `recipes:14345` es `Restrict`. `removeVariant` exige stock 0 y sin reservas; `cleanupVariantForeignKeys` (privado) solo pone a NULL 8 tablas y borra `stock_levels` | `schema.prisma:2361-2438`; `B/domains/store/products/services/product-variant.service.ts:654-703`, `:705-753` | Borrar una variante puede destruir documentos ajenos y el kardex: regla de §5.3.1. |
| H23 | Un SKU archivado crea un producto **nuevo**, nunca se reactiva (QUI-1097) | `products-bulk.service.ts:1398-1400`, `:1702-1710` | La reactivación de §5.3.1 no aplica a productos. En el importador manda §18.4.1: un SKU archivado sale como «Ya existe» y no se carga; la vía vieja no cambia (D4). |
| H24 | El writer de empleados crea `users` `active` con la contraseña fija `Vendix2024!` y un usuario predecible `nombre.apellido` | `B/domains/store/payroll/employees/employees-bulk.service.ts:950-991` | Opción `provisioning: 'invite'` en u3-06 (§5.3.1). |

### 5.2 Catálogo de movimientos v2 (ILUSTRATIVO)

Dos marcas por movimiento en el catálogo de u0-03:
- **Vex: enlace (D7/D13)** = alto impacto: inventario/stock y contabilidad. Vex manda el enlace al importador en vez de confirmar en el chat (§10.3). Ningún destino fuerza el enlace por sí mismo: un gasto nace `pending` y sin asiento (el asiento nace al aprobarlo, H19), así que se confirma en el chat dentro de 500 filas (D13 literal, SP30).
- **Siempre pregunta**: la vista previa pide confirmar el movimiento aunque la regla lo haya detectado con certeza. No afecta a Vex: sobrescribir se confirma en el chat hasta 500 filas (D13).

| Movimiento | Qué significa | Vex: enlace | Siempre pregunta | Nuevo |
|---|---|---|---|---|
| `create` / `update` / `upsert` | Altas, cambios o mezcla | No | No | — |
| `price_update` | Clave + precio (base, oferta, costo o lista) | No | **Sí** (y aviso por fila con variación > ±50 %) | — |
| `initial_stock` | Existencia inicial (0 → N) con costo | **Sí** | **Sí** | — |
| `stock_count` | Conteo físico: reemplaza el stock | **Sí** | **Sí** | — |
| `stock_adjustment` | Suma o resta al stock | **Sí** | **Sí** | — |
| `purchase` | Factura de proveedor → OC en borrador (D18) | No | No | — |
| `document_lines` | Filas devueltas a un asistente (POP, remisión); no escribe | No | No | — |
| `opening_balance` | Saldos iniciales contables, CxC, CxP | **Sí** | **Sí** | — |
| `bank_statement` | Movimientos bancarios (u3-14) | **Sí** | **Sí** | — |
| `chart_upsert` | Alta o ajuste del PUC | **Sí** | **Sí** | **Sí** |
| `journal_entry` | Asientos históricos en lote | **Sí** | **Sí** | **Sí** |

### 5.3 Matriz módulo × movimiento

**Writer** = lo que escribe hoy (D4: viejo y nuevo comparten writer); **Valida** = en vista previa y otra vez en la carga; **Deshace** = acción de D2; **Modo** = `undo` del handler (§3.5): `exact` si el writer escribe en `ctx.tx`, `best_effort` si escribe fuera (el ítem se registra después y la reconciliación lo adopta, §13.4); **Posterior** = qué bloquea el deshacer (motivo tipado en §9.3); **Riesgo** = ítems de alto riesgo (1 datos, 2 seguridad, 3 contratos, 4 concurrencia, 5 entorno, 6 sin test) + áreas de `CLAUDE.md`; **Unidad** = dueña en §16. Permisos en §5.5.

#### 5.3.1 Catálogo y terceros

| Módulo (clave) | Movimientos | Writer | Valida | Escribe | Deshace | Modo | Posterior | Riesgo | Unidad |
|---|---|---|---|---|---|---|---|---|---|
| Productos (`products`) | create, update, upsert | `ProductsBulkService.uploadProducts` vía handler (`bulk-import.module.ts:66`), **sin** `initialLoad`, `allowVariantStock` ni `stock_quantity` (H20); adaptador `I/adapters/products-import-target.adapter.ts` (rescate f0-07, §15) | Nombre y precio; SKU único por tienda; precio ≥ 0; impuestos existentes; marca/categoría por tarjeta. Columna «Proveedor»: no crea ni empareja proveedores; queda en el original guardado y Revisar avisa cómo cargarlos en su propia hoja (§18.4.1, u6-24; el vínculo es de e2-07) | `products`, `product_variants`, `product_tax_assignments` | `created` → `state = archived` (`schema.prisma:5884-5888`); `updated` → `before` si el hash coincide | `best_effort` (`uploadProducts` no acepta `tx`, `:3709-3721`) | Ventas, ítems de OC, remisiones, cotizaciones, reservas, movimientos ajenos al run, capas consumidas; edición posterior | 1 | u3-03 |
| Stock de la columna «Cantidad» | el elegido en `column_movement` (§5.3.2 b) | Adaptador de u3-05, emitido por el runner (`stockRows`, u6-25) tras el producto, en la transacción de la página y con el mismo `group_key` (orden de §5.4). El movimiento vive en `import_tables.column_map[].movement`; no hay tabla derivada | §5.3.2 | Un ítem `inventory_adjustments` por fila con valor (si se rechaza, el producto queda creado con el aviso `stock_not_loaded`, §18.1), `source_module = importSourceModule(run.public_id)` | §9.4 | `exact` | §9.3 | 1, dinero | u3-03 + u3-05 |
| Variantes (filas hijas) | create, update | Mismo writer; `buildProductTree` | `parent_sku` existe; combinación única | `product_variants` | Sin estado (H22). Padre **del run** → se archiva el padre con todo su árbol (grupo, §9.5); la variante no se borra. Padre **ajeno** → regla «Variante en producto ajeno» de abajo | `best_effort` | Ídem, por variante | 1 | u3-03 |
| Categorías y marcas | create (solo tras tarjeta) | u3-03 extrae la lógica de `findOrCreateBrand`/`findOrCreateCategory` (H21) a `resolveBrand(db, …)`/`resolveCategory(db, …)` exportadas en `B/domains/store/products/utils/catalog-refs.ts` (con `generateSlug`/`slugLookupCandidates` de `@common/utils/slug.util`); los métodos privados delegan con `this.prisma` (sin cambio). El runner llama a `prepareReferences` del adaptador **antes de la página**, en una transacción propia que guarda cada creada como ítem y hace commit (u6-25); el writer recibe los ids ya resueltos | Similitud ≥ 0,85 → sugerir vincular | `brands`, `categories` | `state = archived` | `exact` | Producto ajeno al run que la use | 1 | u3-03 |
| Impuestos de producto | update | `product_tax_assignments` (`schema.prisma:2347`) | Categoría de impuesto existe | Asignaciones | Restaura la lista anterior | `best_effort` | Las ventas no bloquean (impuesto congelado); solo aviso | 1, fiscal | u3-03 |
| Precios | price_update | Writer de productos en modo update | Clave + precios ≥ 0; variación > ±50 % → aviso | `base_price`, `sale_price`, `cost_price` | Restaura `before` si el hash coincide | `best_effort` | Otro cambio de precio (hash) | 1, dinero | u3-03 |
| Listas de precio (`price_tier_overrides`) | create, update | `upsertProductOverride(…, { tx })` (aditivo, H13; sin `tx`, igual que hoy) | Lista y producto de la tienda; ≥ 0 | `product_price_tier_overrides` | `created` → `removeProductOverride(…, { tx })`, que con `tx` filtra además `product: { store_id }`; `updated` → restaura | `exact` | Cambio posterior (hash) | 1, dinero | u3-08 |
| Clientes | create, update, upsert | `I/adapters/party/customers-import-target.adapter.ts` | Documento canónico (`import-party-document.ts`); correo libre | `users` (rol cliente), dirección, vínculo con la tienda (ítem `linked` del mismo `group_key`) | Archivar; retirar el vínculo creado si no tiene actividad | `best_effort`: el escritor no recibe `tx` (`customers-bulk-import.handler.ts:309`) | H4 | 1, 2 | u3-04 |
| Proveedores | create, update, upsert | `I/adapters/party/suppliers-import-target.adapter.ts` | Código y NIT con DV | `suppliers` | Archivar | `best_effort` (sin `tx`) | OC, CxP, documentos recibidos, productos ligados | 1 | u3-04 |
| Socios | create, update | `I/adapters/party/memberships-import-target.adapter.ts` | Plan existe; fechas coherentes | `memberships` (+ cliente, `membership_plans`, `membership_profiles` creados por el run, cada uno ítem propio; `schema.prisma:6238`, `:6325`) | Cancelar; archiva cliente, plan y perfil del run sin otras dependencias | `best_effort` (sin `tx`) | Pagos, accesos, renovaciones | 1, dinero | u3-04 |
| Empleados | create, update | `employees-bulk.service.ts:776` con la opción aditiva **`provisioning: 'invite'`** (u3-06; sin ella, igual que hoy, H24): contraseña aleatoria que nadie ve, `users.state = 'pending_verification'` (`schema.prisma:5984-5990`) y correo de restablecimiento por `AuthService.forgotPassword` (`B/domains/auth/auth.service.ts:3007`), que al restablecer activa la cuenta (`:3536-3539`). El importador **siempre** pasa `invite` | Documento; salario ≥ mínimo; rol existe | `employees`, `users`, `store_users`, `user_roles` | Con recibo: desactiva empleado y `users` creado; borra `store_users`/`user_roles` del run | `best_effort` (el writer abre su transacción) | `payroll_settled`, `user_logged_in_after_import`, novedades | **1, 2** | u3-06 |
| Platos, recetas, servicios, estaciones | create, update | Handlers (`bulk-import.module.ts:69-71`); rescate `Vendix-imp-f0-09` | Por handler | Menú, recetas, servicios, estaciones | Archivar (+ colaterales del run) | lo declara cada adaptador (u3-22) | Pedidos, comandas, reservas, producciones | 1 | u3-07, u3-22 |
| Seriales (`serial_numbers`) | create | `InventorySerialNumbersService.bulkBackfill` (`B/domains/store/inventory/serial-numbers/inventory-serial-numbers.service.ts:423`; endpoint `POST …/serial-numbers/bulk`, `inventory-serial-numbers.controller.ts:100`): registra seriales sobre stock existente sin mover stock | Producto/variante de la tienda con inventario serializado; serial único (sin distinguir mayúsculas); paridad con el stock (la del writer) | `inventory_serial_numbers` (`available`); un ítem por serial creado (`created_serials`) | Borrado físico si sigue `available` | `best_effort` (sin `tx`) | Estado ≠ `available` (vendido, reservado, devuelto) → `used_downstream` | 1 | u3-17 |
| Imágenes ZIP (`product_images_zip`) | create | `ProductsBulkImageService.processImageZip` (`B/domains/store/products/products-bulk-image.service.ts:114`): carpetas por SKU → S3 + `product_images`. Entra por reconocimiento del ZIP (no hay filas que leer: nunca pasa por el lector de PDF/foto ni por K) | SKU existe en la tienda; formato y tamaño de imagen del writer | `product_images` (+ objeto S3); un ítem por imagen | Borrar la fila y su objeto S3 (el borrado S3 tras el commit, idempotente) | `best_effort` | Ninguno; si ya no existe → `reverted` con `revert_reason = 'already_reverted'` | 1 | u3-17 |
| Habitaciones (`rooms`) | create | `UnitsService.createBulk` (`B/domains/store/hospitality/units/units.service.ts:97`; máx. 100 por llamada, el adaptador trocea) | Tipo de habitación existe; código único | `lodging_units`; un ítem por habitación | Desactivar (`PATCH` de `units.controller.ts:82`, «Editar o desactivar») | `best_effort` | Reservas o cargos de habitación → `used_downstream` | 1 | u3-18 |
| Segmentos CRM (`crm_segment_members`) | create | `CrmSegmentMembersService.importIdentifiers` (`B/domains/store/customers/crm/segments/crm-segment-members.service.ts:413`, `addMany` `:326`). De un PDF o una foto salen solo filas de identificadores (correo, documento o teléfono) por el lector genérico | Segmento de la tienda; cada valor empareja un cliente de la tienda (`not_found` → fila con error «No hay un cliente con ese dato») | `crm_segment_members` de los `added` (los `already` no son ítems) | `removeMany(segmentId, ids)` (`:369`) | `best_effort` | Ninguno | — | u3-20 |

**Variante en producto ajeno** (u3-01 sonda, u3-03 adaptador). Una variante agregada por el run a un producto que no creó:
1. **Sonda completa.** u3-01 declara `VARIANT_REFERENCING_TABLES`: los 28 modelos de H22, la tabla implícita `_product_variantsTosupplier_products` y las dos columnas sin relación (`production_order_lines.component_variant_id`, `order_item_options.component_variant_id`). Cualquier fila **ajena al run** en cualquiera (OC borrador, carrito, receta, reserva, ítem de remisión…) → `blocked/used_downstream`. Spec de deriva: consulta `pg_constraint` (`confrelid = 'product_variants'::regclass`) y falla si aparece una FK que no está en la lista.
2. **Con stock del run** (efectos `inventory_adjustment` del grupo): nunca se borra (el borrado arrastraría en cascada el kardex y las capas del propio run). Su stock se compensa a 0 (§9.4) y la variante queda `blocked/used_downstream` con «XL quedó en 0; elimínala desde el producto si ya no la necesitas».
3. **Sin stock ni filas en ninguna tabla** (solo `stock_levels` en 0): borrado físico en la `tx` del ítem con `cleanupVariantForeignKeys(tx, id)` (pasa a público sin cambiar su lógica) y el borrado de la variante y su imagen como `removeVariant`.

**Specs de u3-03 (además de los de §15):** fila con «Cantidad» → 1 ítem `products` + 1 ítem `inventory_adjustments` con `source_module = imports:<run>` y el mismo `group_key`; deshacer todo → stock compensado y producto `archived` sin `stock_moved_after`; run que creó «Lácteos» → deshacer → `categories.state = archived`; XL agregada por el run a una camiseta existente, sin stock ni usos → se borra; XL en una OC borrador → `blocked/used_downstream` y la OC conserva su línea; XL con stock cargado por el run → stock en 0, la variante sigue y queda `blocked/used_downstream` con su texto; XL usada en una receta → `blocked/used_downstream` (sin error de `Restrict`); columna «Proveedor» → 0 proveedores y su aviso (spec en u6-24); `products-bulk.service.spec.ts` (caracterización de u0-06) en verde. Spec de u3-06: un empleado importado no entra con `Vendix2024!` y queda `pending_verification` hasta restablecer; sin la opción, el handler viejo crea igual que hoy. La vía vieja se trata en un ticket aparte (§11).

**Specs de u3-17, u3-18 y u3-20** (no aplica «foto tras Leer con IA» a imágenes ZIP ni a habitaciones): u3-17 «Excel de 50 seriales → 50 `available`; deshacer → 0; uno vendido → `blocked/used_downstream`» y «ZIP con 3 carpetas de SKU → 3 imágenes; deshacer → filas y objetos S3 borrados; SKU inexistente → fila con error»; u3-18 «12 habitaciones → 12 `lodging_units`; deshacer → desactivadas; una con reserva → bloqueada»; u3-20 «CSV de 40 correos → 38 agregados y 2 `not_found`; deshacer → los 38 salen del segmento; foto de una lista de documentos → filas de identificadores tras “Leer con IA”».

**Reactivar lo que un deshacer desactivó.** Una fila cuya clave coincide con un registro inactivo o archivado (cuenta, cliente, proveedor, categoría, marca) se resuelve así: si lo desactivó un deshacer de otra importación (existe un ítem de ese registro con `action = 'created'` y `revert_status = 'reverted'`), la fila es `update` que reactiva (cuenta: `is_active = true`; cliente: `users.state = active`; proveedor, categoría y marca: `state = active`), la vista previa dice «Se reactivará» y el ítem guarda el valor anterior en `before`. Si lo desactivó una persona, tarjeta `reactivate_inactive` «La cuenta 110505 está inactiva: Reactivar · Omitir la fila». Categorías y marcas lo necesitan porque su unicidad no excluye archivadas (H21). **Productos no se reactivan** (H23): la fila crea uno nuevo y la vista previa avisa «Se creará un producto nuevo: el anterior quedó archivado al deshacer la importación #N». Dueños: u2-04 (regla común) y los adaptadores de u3-03, u3-04 y u3-09. Spec en u3-09: importar PUC → deshacer → reimportar → el saldo inicial se publica; en u3-03: categoría archivada por un deshacer → reimportar → `active`, sin duplicado.

#### 5.3.2 Inventario (alto impacto, D7)

**Writer único:** `createAdjustmentInTransaction` (`inventory-adjustments.service.ts:355`) en la transacción de la página, con `options.source_module = importSourceModule(run.public_id)`. El tipo se decide en la vista previa con la existencia actual: `initial_stock` con existencia 0 → `initial_load` con `initialLoadFallback: true` (H5); con existencia ≠ 0 → el runner arma directamente `type: 'count_variance'` sin `initialLoadFallback`, así el DTO de la solicitud de aprobación y el de la escritura son el mismo. Los efectos (`inventory_adjustment`, `inventory_movement`, `cost_layer`, `cost_layer_consumed`, `cost_price_change`) van a `import_run_effects` en la misma transacción (§9.2). Para `cost_price_change` el runner lee `stock_levels.cost_per_unit` y el `cost_price` del producto o la variante antes y después del writer y guarda un efecto por valor que cambió (H6). El `after_hash` del producto no se recalcula: la sonda usa la regla de costo de §9.3.

**Asiento del ajuste, durable.** Antes del commit cada efecto `accounting_entry` queda `ref_status = 'emit_pending'`, `ref_id = adjustment.id`, `qty = quantity_change`, `amount = cost_amount`; tras el commit el runner llama a `emitInventoryAdjusted` (`:696-719`) y deja `ref_status = 'pending'`. Si el proceso muere antes de emitir, al reanudar reemite cada `emit_pending` con monto y cantidad del efecto y tipo y bodega de la fila `inventory_adjustments` (leída con `organization_id` explícito); la idempotencia por `source_type` + `source_id` (`B/domains/store/accounting/auto-entries/auto-entry.service.ts:1448-1462`) evita el doble asiento. Spec en u3-05: matar el worker tras el commit → al reanudar, un solo asiento. «Sin asiento» de la tarjeta D17 (§6.4) = no emitir y `ref_status = 'skipped_by_decision'`.

| Módulo | Movimiento | Tipo de ajuste | Valida | Escribe | Deshace | Posterior | Riesgo | Unidad |
|---|---|---|---|---|---|---|---|---|
| Ajustes | `initial_stock` | `initial_load`; `count_variance` si ya hay existencia | Bodega (regla de abajo); producto con inventario; cantidad > 0; costo ≥ 0 (`resolveInitialLoadEntryCost` `:652`); existencia ≠ 0 → aviso «se registrará como diferencia de conteo» | Ajuste, `stock_levels` (cantidad y `cost_per_unit`), `cost_price`, movimiento, capa; asiento DR 1435 / CR 3105 si el flujo `inventory` está activo (H7) | Compensación `manual_correction` + capas + costo + reversión del asiento (§9.4) | Movimientos ajenos posteriores; capa del run consumida; reservas que dejarían disponible < 0; costo distinto del que dejó la carga | **1, 3, dinero** | u3-05 |
| Ajustes | `stock_count` | `count_variance` | Igual + «actual → contado (±dif)»; gate | Ajuste por la diferencia; asiento 5295 ↔ 1435 | Igual | Igual | 1, dinero | u3-05 |
| Ajustes | `stock_adjustment` | `damage/loss/theft/expiration/manual_correction` (`schema.prisma:6542-6550`) | Signo; resultado ≥ 0; motivo; gate | Igual | Igual | Igual | 1, dinero | u3-05 |
| Lotes y vencimientos | `initial_stock` con lote | `batch_id` (`dto/create-adjustment.dto.ts:57`) | Se detectan y se ignoran con aviso «El lote y el vencimiento no se cargan en esta versión; el stock entra sin lote»; desde O6, un destino propio, `inventory_batches` (§18.3) | — | — | — | 1 | O6 (u6-08) |

**Bodega.** Sale de una columna (nombre o código de `inventory_locations` de la tienda); si falta y hay una sola bodega, se usa; si hay varias, tarjeta `location` «¿A qué bodega entra este stock?» con `app-selector` (toda la tabla; una bodega inexistente es error de fila).

**Tipo de stock: dos casos** (siempre se confirma; opciones en §14.5: «Stock inicial: solo productos sin existencias», «Conteo: reemplaza tu stock por esta cantidad», «Ajuste: suma o resta a tu stock», más «No es stock» en el caso b):
- **(a) Tabla de Stock o Ajustes** (`target = inventory_adjustments`): la elección **es** el `movement` de la tabla.
- **(b) Columna de cantidad dentro de Productos o Variantes:** la tabla conserva `create`/`update`/`upsert`; la cantidad se decide en la tarjeta `column_movement` «¿Qué es la columna «Cantidad»?», guardada en `column_map[<col>].movement` (u2-04). Cada fila con valor genera el ítem de stock de §5.3.1. «No es stock» deja la columna sin mapear. Cuenta como movimiento efectivo para Vex (§10.3).

Si la tienda ya tiene existencias de esos productos, la recomendada es «Conteo» y «Ajuste» muestra «Se sumará a las 1.240 unidades que ya tienes». Spec de u2-04: en Productos, elegir «Stock inicial» no cambia «Qué hacer» y la confirmación muestra «Stock inicial · 412 productos».

**Gate de aprobación (SP21).** Aditivo en u3-05 (**Risk ítem 3**): `requestAdjustmentApprovals(items, { retry_by_requester?: boolean })` (con la opción, `request.method = GATE_RETRY_BY_REQUESTER` y el procesador no ejecuta nada); `adjustmentGateInput` público con `db?` (por defecto `this.prisma`), para que la sonda (§9.3) lo evalúe dentro de la `tx` del ítem.
- **Vista previa:** tabla con `stock_count` o `stock_adjustment` (o `initial_stock` con existencia ≠ 0) y `operationIsGoverned(…, 'inventory_adjustment.create')` verdadero → tarjeta `kind = 'approval'` «Esta tienda exige aprobación para ajustes de inventario: 412 filas» con «Solicitar aprobación para las 412 filas» o «Excluir conteos y ajustes» (la tabla queda `excluded`).
- **Solicitar:** antes de abrir la transacción, `requestAdjustmentApprovals(dtos, { retry_by_requester: true })`; el 409 deja el run en `needs_input` motivo `approval` («Esperando aprobación · n de m»). «Revisar aprobaciones» y el reconciliador (§13) vuelven a llamar con la misma entrada (no duplica); sin pendientes, cada ajuste se escribe con `options.approval` (`:369-371`) una sola vez. Rechazada → error de fila «Aprobación rechazada». Si la existencia cambia entre solicitud y escritura y el writer lanza 409, la página se reintenta una vez sin esa fila.
- **Specs de u3-05:** tienda gobernada → tarjeta; «Excluir» → 0 ajustes; «Solicitar» → N solicitudes con `retry_by_requester` y `needs_input/approval`; al aprobar, el procesador no crea ajustes y la carga los aplica una vez con `source_module` del run; `initial_stock` sobre existencia 12 en tienda gobernada → se solicita y se escribe como `count_variance` y la carga pasa; Ajustes desde la UI y el archivo de productos solicitan igual que hoy.

**Convivencia (D4).** El importador viejo de ajustes (`inventory-adjustments-bulk.service.ts:487`, `:546`, emisión `:703`) sigue activo con el mismo writer; un ajuste suyo posterior sobre el mismo producto bloquea el deshacer (§9.3). Si u3-05 reutiliza ese servicio, «sin asiento» va como `emit_accounting?: boolean = true`.

**Archivos de prueba de u3-05:** `inventory-adjustments-bulk.service.parsed-rows.spec.ts`, `inventory-adjustments.service.source-module.spec.ts` y el del gate; los de caracterización de u0-06 no se editan; lo que el WIP de f0-10 agregó a la caracterización se mueve a los nuevos.

**Ajustes de organización (`org_inventory_adjustments`, u3-19, alto impacto).** Hoy `OrgAdjustmentsService.createBulk` (`B/domains/organization/inventory/adjustments/org-adjustments.service.ts:275-327`) valida la bodega con `enforceLocationAccess(organization_id, location_id, { allowCentral: true })` (`:279-283`), fija el `store_id` de la bodega en el contexto (`runWithLocationContext`, `:113-136`; central = `store_id` nulo) y llama a `createAdjustment`, que abre su propia transacción (`inventory-adjustments.service.ts:200-222`). El importador no usa ese servicio: reutiliza sus dos piezas y el writer de §5.3.2.

| Aspecto | Regla |
|---|---|
| Tenencia | El run se abre desde una tienda de la organización con `context.scope = 'organization'` (§4.6). Predicado `organization_id = run.organization_id` (helper de u0-03 en modo organización); cada bodega pasa por `enforceLocationAccess(…, { allowCentral: true })`. Bodega de otra organización → error de fila `not_found` |
| Escritura | La página se parte por tienda de la bodega; cada parte es una transacción `runIsolated` con el tenant de esa tienda (central: el de la organización con `store_id` nulo, igual que `runWithLocationContext`). Writer `createAdjustmentInTransaction` por fila con `source_module = importSourceModule(run.public_id)`; modo `exact`; efectos y `emit_pending` como en §5.3.2; el asiento lo emite el runner tras el commit de cada parte, en la entidad contable de esa tienda |
| Locks | Al iniciar (carga o deshacer), el gate de aprobación, `IMPORT_LEGACY_LOCK_TYPES` (`inventory_adjustments`, `products`) y el lock de tienda se toman **en cada tienda afectada** (la central con clave de organización), ordenados por `store_id` y luego por tipo, todo o nada (`ImportApplyLockService`, §2.2). Si uno está ocupado, se sueltan los tomados y el run queda `queued` |
| Gate | `adjustmentGateInput` por tienda; una tienda gobernada abre la tarjeta `approval` con el conteo de sus filas |
| Deshacer | §9.4 por ítem, cada uno en una transacción con el tenant de su tienda; sonda de «Ajuste de stock» (§9.3) con `organization_id` y bodega explícitos |
| Permisos | Cargar: `organization:inventory:adjustments:create` (`org-adjustments.controller.ts:81`). Deshacer: `store:imports:revert` + `organization:inventory:adjustments:create` (la compensación es un ajuste nuevo, igual que en tienda) |
| Vex | `vex_handoff = true` (inventario, D7/D13) |
| Aceptación de u3-19 | Bodega de otra **organización** → `not_found`, 0 escrituras; bodega de otra tienda de la misma organización y bodega central → se escriben con el `source_module` del run y se deshacen; job viejo de ajustes activo en la tienda B → el run abierto desde A queda `queued` hasta que B se libera; tienda B gobernada → solicitud solo para sus filas |

#### 5.3.3 Compras y documentos

| Módulo | Movimiento | Writer | Valida | Escribe | Deshace | Posterior | Riesgo | Unidad |
|---|---|---|---|---|---|---|---|---|
| Órdenes de compra | `purchase` | `PurchaseOrdersService.create(dto, { tx? })` (H18); nunca `confirmAndCreatePO` (`invoice-scanner.service.ts:806`) ni aprobación/recepción | Proveedor existe o tarjeta; líneas cotejadas con productos | Una OC `draft` por factura (D18), sin `inventory_movements` ni asiento. El DTO nunca lleva `payment_plan`, `down_payment_amount`, `payment_due_date` ni `payment_installments` (`dto/create-purchase-order.dto.ts:1111-1150`) | `cancel(id, 'Reversión de importación #N', { tx })` si sigue `draft` | Estado ≠ `draft` o pago registrado → `used_downstream` | 1, 3, dinero | u4-07 |
| POP / remisiones | `document_lines` | No escribe. Valida con `POST purchase-orders/bulk/check-lines` (`purchase-orders.controller.ts:635`) en POP y con el cotejo de productos en remisiones | Producto vinculado; cantidad > 0; costo ≥ 0 | **0 escrituras** y 0 ítems; «Cargar» se llama «Llevar al asistente» (contrato abajo); no hay deshacer | — | — | — | u3-16 (O3) |
| Gastos (`expenses`) | create | `ExpensesService.create(dto, { tx? })` (H19, aditivo): gasto, ítems y trigger en la `tx` de la página; la aprobación (`expenseApprovalGateInput` + `requestApproval`) con el mismo `tx`. Nunca el escáner de un documento | Fecha, total > 0 (`Decimal(12, 2)`), categoría existente o «Sin categoría» | `expenses` `pending` + `expense_items`; **sin asiento** | `ExpenseFlowService.cancel(id, { tx? })` (`:227`, aditivo) si sigue `pending` | `approved` («Ya se aprobó; anúlalo desde Gastos») o `received_document_links` → `used_downstream`; `paid`/`refunded` → `payment_registered`; ya `rejected`/`cancelled` → `reverted` con `revert_reason = 'already_reverted'` | 1, 3, dinero | u3-15 |
| Documentos recibidos XML (E12) | derivación | No escribe: entrega el XML al flujo de recepción de hoy (`B/domains/received-documents/received-documents.service.ts`), que crea el documento con sus reglas | UBL válido; CUFE no registrado (si ya existe, fila «Ya estaba en Vendix») | **0 escrituras** del importador (contrato abajo) | No se deshace (fiscal; se gestiona en Documentos recibidos) | — | fiscal/DIAN | u3-18 (O3) |

**Entrega sin escritura (u3-16, u3-18).**
- **POP y remisiones.** Al confirmar, la tabla `document_lines` no escribe: el botón primario dice «Llevar al asistente» (textos «Llevar a la orden de compra» / «Llevar a la remisión», §14.9) y navega a `tables[].handoff_url`, que arma el servidor: POP (`/admin/inventory/pop`, `apps/frontend/src/app/routes/private/store_admin.routes.ts:257`, hija de `inventory`) o la lista de remisiones, que abre su asistente (`/admin/inventory/dispatch-notes`, `:443`), con `?import_run=<public_id>&table=<table_id>`. El asistente lee las líneas con `GET store/imports/:public_id/tables/:table_id/document-lines` (u3-16; `store:imports:use` + el permiso de crear del documento; devuelve `{ lines: [{ product_id, product_variant_id?, sku, name, quantity, unit_cost? }], unmatched: [{ row_ref, label }] }`) y las precarga en su paso de productos; el documento lo crea la persona con el flujo de hoy. Al tomarlas, el asistente llama a `POST …/tables/:table_id/handed-off` y el run cierra `completed` con `close_reason = 'handed_off'` y 0 ítems (desde ahí, D5). Lado receptor: u5-20 (`pop.component.ts`, `pop-bulk-data-modal.component.ts`, `dispatch-notes.component.ts` e `item-picker-step.component.ts`). Aceptación de u3-16: «0 escrituras; el asistente recibe N líneas»; run de otra tienda → 404.
- **XML UBL (E12).** u3-18 solo deriva: entrega el XML al servicio de recepción y guarda en la tabla el id del documento recibido. Excepción a D5: el original de esa fuente se borra **después** de que E12 confirma que guardó su copia (si E12 falla, la tabla queda `error` y el original se borra con el run). Aceptación: «0 escrituras del importador; el documento aparece en Documentos recibidos; sin botón de deshacer».

#### 5.3.4 Contabilidad (D9: primera entrega)

Detalle en §6. Atomicidad de la carga (`import_tables.atomicity = 'table'`): PUC, saldos iniciales y CxC/CxP de apertura son todo o nada por tabla; en asientos históricos la unidad de **exclusión** es el asiento y la de **escritura**, la tabla. Mientras una de estas tablas tenga filas con error sin excluir, `can_confirm = false`: se corrigen, se excluyen o se deja fuera la tabla (u3-09). El deshacer va por ítem, en su `Serializable` (§9.5). Todos `undo = exact`.

| Módulo (clave) | Movimiento | Writer | Valida | Escribe | Deshace | Posterior | Riesgo | Unidad |
|---|---|---|---|---|---|---|---|---|
| PUC (`chart_of_accounts`) | `chart_upsert` | Altas: `ChartOfAccountsService.importAccountsForEntity(…, { tx })` (contrato §4b). Existentes: `tx.chart_of_accounts.update` de `name`, `is_active`, `accepts_entries` (§6.2) | §6.2 | `chart_of_accounts` | `created` → `is_active = false`; `updated` → `before` si el hash coincide | Líneas, mapeos, hijas, `bank_accounts`, `budget_lines`, `intercompany_transactions`, `consolidation_adjustments` ajenos; asiento vivo del run que la usa | **1, 3, fiscal** | u3-09 |
| Saldos iniciales (`opening_balances`) | `opening_balance` | `importEntries` con `{ tx, post: true, entry_type: 'adjustment', source_type: 'import_opening', source_id: run.id, enforce_opening_uniqueness: true }` (§6.1) | §6.3; una tabla por entidad y run | 1 asiento `posted` | Reversión (§6.6) | `period_closed`, `declaration_presented`, `entry_reconciled` | **1, 3, fiscal, dinero** | u3-10 |
| Asientos históricos (`journal_entries`) | `journal_entry` | `importEntries` con `{ tx, post: true, entry_type: 'manual', source_type: 'import_journal' }`, `source_id` = id del ítem (§6.1) | §6.5 | N asientos `posted` | Reversión por asiento | Igual + `already_reverted` | **1, 3, fiscal** | u3-11 |
| CxC de apertura (`receivables_opening`) | `opening_balance` | `createFromEvent` con `issue_date?`, `tx?` (H14) | Cliente existe o tarjeta; saldo > 0; vencimiento ≥ emisión | `accounts_receivable` con `original_amount = balance =` saldo al corte, `paid_amount = 0`, `source_type = 'import_opening_receivable'`, `source_id = run.id` + su asiento de apertura (§6.4) | Cancelar + revertir su asiento en la `tx` del ítem (§9.4) | `payment_registered`: `paid_amount > 0` o `ar_payments`. `used_downstream`: `written_off`, `payment_agreements`, `ar_collection_activities` | **1, 3, dinero** | u3-12 |
| CxP de apertura (`payables_opening`) | `opening_balance` | Ídem en CxP | Proveedor existe o tarjeta; saldo > 0 | `accounts_payable` (mismos montos; `source_type = 'import_opening_payable'`) + su asiento | Ídem (§9.4) | `payment_registered`: `paid_amount > 0`, `ap_payments` o `ap_payment_schedules`. `used_downstream`: `written_off`, `ap_reception_links`, `received_document_links` | **1, 3, dinero** | u3-12 |
| Extractos (`bank_statement`) | `bank_statement` | `BankTransactionsService.insertParsedTransactions(bank_account_id, rows, { tx })`, extraído sin cambios de `importStatement` (`:135-155`), que lo sigue llamando. Con `tx` usa `tx.bank_transactions.createManyAndReturn({ data, skipDuplicates: true, select: { id, external_id } })` (devuelve solo las creadas) y `updateBalance(bank_account_id, tx?)` (aditivo) | Cuenta bancaria de la tienda (tarjeta si hay varias), `can_edit ≠ false`; fecha, monto, tipo. Sin `external_id` → `imp:` + sha256(cuenta, fecha, monto, descripción, referencia, ordinal de la fila repetida) y, como la vía vieja guarda `external_id = NULL` (`bank-transactions.service.ts:143`) y el único no deduplica NULL, se busca además en la `tx` una transacción de la misma cuenta con igual fecha, monto, descripción y referencia | `bank_transactions` (un ítem por fila creada); duplicadas por cualquiera de las dos vías → fila `skipped` «Ya estaba en Vendix» | Borrar las del ítem si siguen sin conciliar y `updateBalance(…, tx)` | `is_reconciled` o `bank_reconciliation_matches` (`schema.prisma:11304`) → `entry_reconciled` | 1, 3, dinero | u3-14 |

Spec de u3-12: CxC de apertura por 1.000.000 → `original_amount = balance = 1.000.000`, `paid_amount = 0`.

**Cambios aditivos en writers compartidos** (todos **Risk ítem 3**, con test de no regresión de su llamador actual):

| Unidad | Cambio | No regresión |
|---|---|---|
| u3-03 | `resolveBrand`/`resolveCategory` exportadas; `cleanupVariantForeignKeys` público | `products-bulk.service.spec.ts`, borrado de variante desde la UI |
| u3-05 | `AdjustmentCreationOptions.source_module`, `requestAdjustmentApprovals(…, { retry_by_requester })`, `adjustmentGateInput` público con `db?`, `reason_code` en `inventory.adjusted` de Flujos | Ajustes desde la UI y archivo de productos |
| u3-06 | `uploadEmployees(…, { provisioning?: 'invite' })` | Handler viejo de empleados |
| u3-08 | `upsertProductOverride` / `removeProductOverride` con `{ tx? }` | `price-tiers.service.spec.ts` |
| u3-09 | `importAccounts` delega en `importAccountsForEntity` | `importAccounts` igual que hoy; seeder sin tocar |
| u3-10 | Opciones de `importEntries`, terceros en sus líneas, `entry_id` en el resultado; los cuatro `source_type` del catálogo | Handler viejo y Vex (u3-11) |
| u3-12 | `createFromEvent` `issue_date?`/`tx?`; guard `cancelled` en pago de CxP y `writeOff` de CxC y CxP | Pagos y castigos de hoy |
| u3-02 | `resolveVoidPlacement` público con `db?` y `tryResolveVoidPlacement` (§6.6) | `void` desde la UI |
| u3-14 | `insertParsedTransactions` extraído; `updateBalance(…, tx?)` | «Importar extracto» de Bancos: mismos `imported`/`duplicates_skipped` |
| u3-15 | `ExpensesService.create` y `ExpenseFlowService.cancel` con `{ tx? }` | Gasto manual y escaneado, gobernado incluido |
| u4-07 | `PurchaseOrdersService.create` y `cancel` con `{ tx? }` | POP; «la OC importada queda `draft`, sin `inventory_movements`, asiento, `purchase_order_payments` ni `purchase_order_payment_schedules`» |

**Gastos y extractos (u3-15, u3-14).**
- **Lectura.** Extractos: u3-14 registra `I/adapters/bank-statements/bank-statement.extractor.ts`, que envuelve `StatementParserFactory` (OFX y MT940 por firma de contenido) y entrega una `RawTable` con `target_hint = 'bank_statement'`; CSV y PDF de banco van por el pipeline general y las reglas R los reconocen por «fecha + descripción + débito/crédito o saldo». Gastos: la foto o el PDF de un recibo pasa por el lector genérico (u4-02) y R/K lo reconocen como `expenses`.
- **Sonda** (u3-01): gasto → estado ≠ `pending` o `received_document_links`; transacción → `is_reconciled` o `bank_reconciliation_matches`; en la `tx` del ítem, con `store_id` explícito.
- **Specs.** u3-14: OFX y MT940 → tabla `bank_statement` con N filas; reimportar → 0 ítems y N `skipped`; fila sin `external_id` reimportada → no se duplica; extracto cargado antes por «Carga con plantilla» (con `external_id` NULL) y luego por el importador → 0 ítems y N `skipped`; deshacer con 1 conciliada → N−1 borradas, 1 `blocked/entry_reconciled` y saldo = el de antes más la conciliada; dos tiendas. u3-15: foto de recibo → 1 gasto `pending` sin asiento; tienda que gobierna gastos → solicitud en la misma transacción; deshacer en `pending` → `cancelled`; aprobado → `blocked/used_downstream`; pagado → `blocked/payment_registered`.

### 5.4 Orden topológico de carga y de deshacer

Carga (`import_tables.apply_order`): `chart_of_accounts` → `locations` (O6) → `categories/brands` → `suppliers` → `customers` → `memberships` → `crm_segment_members` → `employees` → `products` (padres → variantes) → stock de la columna «Cantidad» → `service_stations` → `services` → `menu_items` → `recipes` → `price_tier_overrides` → `serial_numbers` → `product_images_zip` → `rooms` → `inventory_batches` (O6) → `inventory_adjustments` → `org_inventory_adjustments` → `purchase` → `expenses` → `bank_statement` → `opening_balances` → `journal_entries` → `receivables_opening` / `payables_opening` → `wallets_opening` → `layaway_opening` → `bookings_opening` (los tres de O6). Los asientos históricos van antes de la cartera y de los anticipos: las tarjetas de doble conteo comparan con lo que ellos dejan en la cuenta. `document_lines` y el XML recibido no escriben y van fuera del orden. El balance va antes de la cartera porque D17 = «Sí» exige que esté publicado. La cartera no choca con la unicidad del saldo inicial: sus asientos llevan `import_opening_receivable`/`_payable`, que el predicado de §6.3 no mira. Con D17 = «Sí» al inventario, `chart_of_accounts` y `opening_balances` van justo antes de la primera hoja con inventario inicial (u5-61).

El deshacer recorre el orden inverso **real** (`import_run_items.id`), con el arrastre de `IMPORT_REVERT_DEPENDENCIES` (§9.5).

### 5.5 Reglas transversales

- **El tipo real manda** (H5): el resultado dice «12 filas se registraron como diferencia de conteo porque ya tenían stock».
- **PDF y fotos (D10)** producen `RawTable` y siguen igual (§7). Contabilidad leída de PDF o foto exige cuadre exacto y siempre tarjeta; toda tabla leída con IA va al importador aunque tenga ≤ 500 filas.
- **Colaterales que no se deshacen:** periodos fiscales creados en el paso previo committed (§6.1) y cuentas de `puc_seed` (§6.2). La tarjeta que los propone lo dice: «Este cambio queda aunque deshagas la importación». No son ítems; el rastro va en `audit_logs` con el `public_id` del run. El importador **nunca** cambia Mapeo de cuentas (§6.2, §6.4).
- **Flujos (triggers de negocio).** Los writers compartidos registran su evento con `recordTriggerEvent` (`B/domains/store/workflows/engine/workflow-trigger.outbox.ts:50`; solo con un flujo activo): `inventory.adjusted` en `createAdjustmentInTransaction` (`inventory-adjustments.service.ts:572-580`) y `journal_entry.posted` al publicar (`B/domains/store/accounting/journal-entries/journal-entry-flow.service.ts:306-313`). La **carga** los emite igual que la vía vieja (D4). La **compensación** emite `inventory.adjusted` con `adjustment_type = 'manual_correction'`; u3-05 agrega al payload y al token del contrato (`B/common/workflows/contract/workflow-contract.ts:736-746`) el campo aditivo `reason_code` (`'import_revert'` en la compensación) para que un flujo pueda filtrarla. `voidEntryWithReversal` no emite trigger, igual que hoy. Spec en u3-05: con flujo activo, carga de 2 ajustes = 2 filas de outbox; deshacer = 2 más con `reason_code = 'import_revert'`; sin flujo, 0.
- **Vex (D7/D13):** los movimientos con «Vex: enlace» (§5.2) y toda tabla leída con IA → enlace; precios, altas (gastos incluidos, SP30), actualizaciones y accesos de empleados se confirman en el chat hasta 500 filas. La regla la aplica `ImportVexEligibility` también en el handler de `import_confirm` (§10.3).
- **Permisos — tabla única** (§11.1 remite aquí). Cada handler declara `requiredPermission` por movimiento en el contrato de u0-03; se exige en la vista previa, al confirmar y en el worker. El deshacer exige `store:imports:revert` **más** la columna «Deshacer». Nombres verificados en `apps/backend/prisma/seeds/permissions-roles.seed.ts`. Regla: deshacer = **archivar o restaurar, nunca crear**, así que pide el permiso de editar del destino.

| Destino | Cargar | Deshacer (además de `store:imports:revert`) |
|---|---|---|
| Productos, variantes, precios, categorías, marcas | `store:products:create` (+ `:update` si hay `update`) | `store:products:update` |
| Listas de precio | `store:price-tiers:create` / `:update` | `:delete` (override creado) · `:update` (override cambiado) |
| Clientes | `store:customers:create` (+ `:update`) | `store:customers:update` |
| Socios | `store:memberships:create` + `store:customers:create` | `store:memberships:update` + `store:customers:update` |
| Proveedores | `store:inventory:suppliers:create` (+ `:update`) | `store:inventory:suppliers:update` |
| Empleados | `store:payroll:employees:bulk:upload` (`employees-bulk-import.handler.ts:45`) | `store:payroll:employees:update` |
| Platos | `store:menus:update` (`menu-items-bulk-import.handler.ts:50`) | `store:menus:update` |
| Recetas | `store:recipes:create` | `store:recipes:update` |
| Servicios | `store:products:create` (`services-bulk-import.handler.ts:52`) | `store:products:update` |
| Estaciones | `store:reservations:update` (`services-bulk-import.handler.ts:45`) | `store:reservations:update` |
| Ajustes de stock | `store:inventory:adjustments:create` | `store:inventory:adjustments:create` — **excepción declarada**: la compensación es un ajuste nuevo y pasa por el gate (SP21) |
| OC en borrador (`purchase`) | `store:orders:purchase_orders:create` | `store:orders:purchase_orders:cancel` |
| PUC | `store:accounting:chart_of_accounts:create` (+ `:update`) | `store:accounting:chart_of_accounts:update` |
| Saldos iniciales y asientos históricos | `store:accounting:journal_entries:create` **+** `:post` | `store:accounting:journal_entries:void` |
| CxC de apertura | **nuevo** `store:accounts_receivable:import_opening` + `journal_entries:create` + `:post` | `store:accounts_receivable:import_opening` + `journal_entries:void` |
| CxP de apertura | **nuevo** `store:accounts_payable:import_opening` + `journal_entries:create` + `:post` | `store:accounts_payable:import_opening` + `journal_entries:void` |
| Gastos | `store:expenses:create` | `store:expenses:cancel` |
| Extractos | `store:accounting:bank_reconciliation:create` | `store:accounting:bank_reconciliation:delete` |
| Seriales | `store:inventory:serial_numbers:create` (`inventory-serial-numbers.controller.ts:101`) | `store:inventory:serial_numbers:delete` (`:144`) |
| Imágenes ZIP | `store:products:create` (`products-bulk-image.controller.ts:45`) | `store:products:update` |
| Habitaciones | `store:lodging:inventory:write` (`units.controller.ts:72`) | `store:lodging:inventory:write` |
| Segmentos CRM | `store:crm_segments:manage` (`crm-segments.controller.ts:131`) | `store:crm_segments:manage` |
| Ajustes de organización | `organization:inventory:adjustments:create` (`org-adjustments.controller.ts:81`) | `organization:inventory:adjustments:create` — misma excepción que Ajustes de stock |
| POP / remisiones (`document_lines`) | `store:orders:purchase_orders:create` / `store:dispatch_notes:create` | — (no escribe) |
| XML recibidos | el de la recepción de documentos de E12 | — (no se deshace) |
| Bodegas (O6) | `store:inventory:locations:create` | `store:inventory:locations:update` |
| Lotes y vencimientos (O6) | `store:inventory:adjustments:create` | `store:inventory:adjustments:create` — misma excepción que Ajustes de stock |
| Saldos a favor (O6) | `store:wallets:adjust` + `journal_entries:create` + `:post` | `store:wallets:adjust` + `journal_entries:void` |
| Planes separe vigentes (O6) | `store:layaway:create` + `journal_entries:create` + `:post` | `store:layaway:update` + `journal_entries:void` |
| Reservas futuras (O6) | `store:reservations:create` | `store:reservations:update` |

  - Spec de u0-03: un caso por par destino × {cargar, deshacer}; quien solo tiene `:create` de proveedores, recetas, empleados, platos o servicios no puede deshacer (403).
  - Los dos permisos nuevos se siembran para `owner`, `admin` y `fiscal_supervisor` (`permissions-roles.seed.ts:5263`; no existe rol «contador») con `syncRolePermissions`; u0-03 los declara y u3-12 los siembra.
  - Con `fiscal_scope = ORGANIZATION` (`journal-entries.service.ts:539-543`) los destinos contables exigen además el par `organization:accounting:*` equivalente y la vista previa avisa «Esta contabilidad es de la organización: afecta a 4 tiendas» (§6.6).
  - Runs de otra persona: confirmar, descartar, extender y continuar solo los hace el autor; deshacer un run ajeno exige `store:imports:revert` + `store:imports:read` + la columna «Deshacer» (matriz y specs en §11).
  - El botón «Importar» de cada módulo exige `store:imports:use` **más** la columna «Cargar» de su destino.
  - `journal_entries:create` sin `:post` → 403 al confirmar una tabla contable (spec en u3-10). «Reemplazar» saldos iniciales (§6.3) exige además `store:imports:revert` y `:void`.

### 5.6 Destinos en desarrollo y destinos no soportados

**`IMPORT_DEFERRED_KINDS`** (u0-03: clave, etiqueta y ruta de su «Carga con plantilla» de hoy) es la única lista de destinos apagados: desde u6-00 admite cualquier `ImportTargetKey`, con su fase y su ruta cuando hay vía de hoy. Cada destino sale de la lista con una línea del padre cuando su fase lo enciende (§16.1, §16.3) y **al cerrar E1 la lista queda vacía** (criterio de u5-16). Mientras una clave esté, R y K la reconocen como destino `deferred` (u2-02): la tabla queda fuera de `can_confirm`, no escribe y no dispara más IA; Revisar la muestra como «<Etiqueta>: aún no se importa aquí» con «Usar Carga con plantilla» (`external-link`, ruta de esta tabla; textos en §14.9, u5-03).

| Clave | Se reconoce por | Enlace (vía de hoy) | La saca |
|---|---|---|---|
| `bank_statement` | OFX/MT940; CSV con fecha + descripción + débito/crédito o saldo | Contabilidad → Conciliación bancaria (`apps/frontend/src/app/private/modules/store/accounting/accounting.routes.ts:228`) | u3-14 |
| `expenses` | Recibo o factura de gasto sin líneas de producto | Gastos (`apps/frontend/src/app/routes/private/store_admin.routes.ts:1112`; botón «Ir a Gastos», su vía es «Escanear Factura», `expenses-list.component.ts:112-125`) | u3-15 |
| `document_lines` | Líneas de pedido sin otra entidad | POP / remisiones | u3-16 |
| `serial_numbers` · `product_images_zip` | Columna de serial/IMEI · ZIP de imágenes | Inventario → `serial-bulk-load-modal` · Productos | u3-17 |
| `rooms` · `received_documents_xml` | Hoja de habitaciones · XML UBL | Habitaciones (`store_admin.routes.ts:1328`) · Facturación → Documentos recibidos (`…/invoicing/invoicing.routes.ts:215`) | u3-18 |
| `org_inventory_adjustments` | Varias bodegas de distintas tiendas | Organización → Ajustes masivos | u3-19 |
| `crm_segment_members` | Identificadores de miembros de segmento | CRM → Segmentos | u3-20 |

Desde u6-01b también están apagados `locations`, `inventory_batches`, `wallets_opening`, `layaway_opening` y `bookings_opening` (fase O6, sin vía de hoy; los enciende u6-31). Mientras `inventory_batches` siga apagado, lotes y vencimientos se ignoran con aviso dentro de `initial_stock` (§5.3.2): una tabla de existencias con lote va a inventario inicial por cualquier vía (reglas, clasificador o una elección anterior de la persona), y nunca queda en «aún no se importa aquí» (u6-08). Criterio de u2-02: con la clave en la lista, un OFX → tabla diferida con el enlace y 0 filas cargables, también con el pool agotado o con plan sin IA (reconocimiento por reglas).

**`IMPORT_ARCHIVE_KINDS`** (lista única; hasta u6-01b se llamaba `IMPORT_UNSUPPORTED_KINDS`; `locations` sigue también aquí mientras Bodegas esté apagado): lo que se reconoce y no tiene módulo que lo reciba como operativo. Los tipos y su destino están en §18.3. R/K los marcan: no bloquean, no escriben en módulos, no gastan más IA y nunca pasan a otro módulo por parecido. Desde B1 el original y el resultado por fila quedan guardados, con el texto «Se podrá cargar en la próxima versión. Tu archivo queda guardado.»; desde O6 la tabla se guarda en el archivo histórico, «Se guarda para consulta». Parecerse a uno de estos tipos no le quita una tabla a un módulo encendido: si uno la explica (sus campos obligatorios y al menos la mitad de las columnas), la tabla nunca va sola al archivo. Se queda en él cuando trae datos de un producto (SKU, existencias o cualquier precio, también «Valor») o de una persona (documento, teléfono o correo), y se pregunta si no trae ninguno, como «Centros de costo · Código, Nombre», o si es de activos fijos, que también tienen valor. Si ninguno la explica, va al archivo; se pregunta si parece de productos o de personas (basta una seña de las de §3.3, en sus columnas o en el nombre de la hoja). Lo propio de cada tipo no es seña: el valor de un activo fijo, de un cupón o de una promoción; la tarifa o el valor de un envío; el cliente, su contacto y el valor de una cotización; el cliente y el valor de una oportunidad, tarea o nota (su contacto sí se pregunta); el dueño o cliente de un vehículo y su contacto, si la hoja trae «Placa»; a quién se le dio un anticipo de empleado y cuánto; y la persona y el valor de un plan separe o una reserva terminados, con el artículo separado. Si lo que la explica es un módulo que aún no se importa, conserva el nombre de ese módulo: unos gastos con el anticipo de un empleado siguen siendo gastos. Solo cede ante la nómina pagada, los historiales cerrados y una hoja que se llama como el tipo del archivo cuando a ese módulo le faltan campos obligatorios. Conservar el nombre no quita permisos: un anticipo, préstamo, adelanto o vale pide el de nómina al descargar, salvo que la tabla diga cliente, proveedor, producto o servicio; también un avance o una libranza con una persona al lado, y una deducción o cuenta por cobrar de empleados, en los encabezados o en el nombre de la hoja. Unas tarifas de envío con fecha o número de guía son envíos hechos, no tarifas; y un gasto con placa es un gasto, no un vehículo: los dos se preguntan. Los planes separe y las reservas siguen la misma regla: una columna suelta («Separe», «Reservas») o el nombre de la hoja no bastan, y se pregunta si trae lo propio (abono, saldo, cuotas o total del plan; hora, servicio o profesional de la cita) y un módulo encendido también la explica. Ventas, pagos, kardex, compras anteriores y comprobantes se reconocen primero: ningún otro tipo les quita su nombre ni su cierre, aunque traigan una cotización, una reserva, una placa o un empleado, y aunque solo lo digan sus encabezados («Factura, Fecha, Cliente, NIT, Total») y la hoja se llame «Cotizaciones». La nómina pagada tampoco cede. Una cotización, con cliente o de productos sin cliente, y un anticipo se preguntan si un módulo los explica; la de productos se pregunta siempre. Una hoja sin encabezados se pregunta. Con «Cambiar destino» la persona puede mandarla a un módulo, salvo las ventas, los pagos, el kardex y los comprobantes que no dicen de qué son, que no van a ninguno, y las compras anteriores, que solo van a «Compras» (D18). Un plan separe o una reserva que siguen vigentes no son archivo: son de su módulo. Specs: ventas con CUFE nunca caen en facturas y un kardex nunca cae en ajustes; el resto del run se puede confirmar.

---

## 6. Contabilidad en detalle (cubre D9, R4, R8, R9, D2, D16, D17 · S12, S18)

> Citas verificadas contra `origin/develop` = `13e1ef800`. `B/` = `apps/backend/src/`; `JE/` = `B/domains/store/accounting/journal-entries/`; `AM/` = `B/domains/store/accounting/account-mappings/account-mapping.service.ts`.

**Llaves (contrato contable §4c, manda):** cartera por cobrar, `payment.received.accounts_receivable`; por pagar, `ap.payment.accounts_payable`; contrapartida de apertura, `opening_balance.equity`, la única llave nueva.

### 6.1 Lo que hay hoy y el writer único

| Pieza | Hoy | Evidencia |
|---|---|---|
| PUC | Por organización y entidad contable; jerarquía `parent_id`/`level`; `accepts_entries` para todo código de 6 o más dígitos. La plantilla trae las clases 1–7 | `apps/backend/prisma/schema.prisma:9094-9128`; `B/common/services/data/colombia-puc.data.ts:44-45` |
| Tipos de cuenta | `asset, liability, equity, revenue, expense`: sin tipo para clases 8–9 | `schema.prisma:6922-6928` |
| Unicidad de código | Índice único parcial por entidad; **no** excluye inactivas | `apps/backend/prisma/migrations/20260503020000_accounting_entities_inventory_valuation/migration.sql:148`; `…/20260511170000_chart_of_accounts_per_entity_uniqueness/migration.sql:26` |
| Escritura de PUC | `ChartOfAccountsService.create/update` sin `tx`; `DefaultChartOfAccountsSeederService.upsertAccount(tx, …)` privado | `B/domains/store/accounting/chart-of-accounts/chart-of-accounts.service.ts:249`, `:310`; `B/common/services/default-chart-of-accounts-seeder.service.ts:146-234` |
| Importador de asientos | `importEntries`: periodo abierto, cuadre exacto en `Decimal`, cuentas activas con `accepts_entries` (`:977`), `$transaction` propia, **borrador**, `entry_type = 'manual'`, `source_type` nulo (`:1004-1018`); hoy solo lo usa Vex (`apply_fiscal_import`) | `B/domains/store/bulk-import/handlers/journal-entries-bulk-import.handler.ts:83-141`, `:343-377`; `JE/journal-entries.service.ts:875-1048` |
| Numeración | `generateEntryNumber` por máximo + 1 sin bloqueo (`:995`, lectura `:1058`). `entry_number` es único por entidad (`accounting_entries_entity_number_uidx`, solo en la migración; `schema.prisma:9229` lo declara `@@index`): dos writers a la vez → `P2002` | `JE/journal-entries.service.ts:1050-1075`; `…/20260503020000_…/migration.sql:153` |
| Resultado de `importEntries` | No devuelve el `id` del asiento | `JE/journal-entries.service.ts:178-185` |
| Montos | `total_debit`/`total_credit` `Decimal(12, 2)`: tope 9.999.999.999,99 por asiento | `schema.prisma:9187-9188` |
| Anulación | `voidEntryWithReversal(tx, entry, actor, placement?, reason?)` corre en la `tx` del llamador, crea la reversión `posted` (`source_type = 'reversal'`) y copia terceros y tienda. `resolveVoidPlacement` (privado) lee con `this.prisma` | `JE/journal-entry-flow.service.ts:83-220`, `:323-350`, `:361-452` |
| Periodos | `open/closing/closed`; `FiscalPeriodsService.create` (sin `tx`) y `findOpenPeriodForDate` | `schema.prisma:6935-6939`; `B/domains/store/accounting/fiscal-periods/fiscal-periods.service.ts:76-123`, `:375` |
| Preparación fiscal | `isProcessReady('manual_journal_entry')` solo exige dos cosas: alguna cuenta activa con `accepts_entries` (`CHART_OF_ACCOUNTS`) y un periodo `open` que cubra la fecha (`FISCAL_PERIOD`) | `B/common/services/fiscal-process-readiness.service.ts:130-140`, `:224-258` |
| Unicidad de origen | Índice único parcial `accounting_entries_source_entity_uq` `(organization_id, source_type, source_id, accounting_entity_id)` (ausente de `schema.prisma`, que solo tiene el `@@index` de `:9233`); los automáticos además lo comprueban en aplicación. Dos asientos del importador con el mismo origen → `P2002` | `…/20260517170000_add_invoice_accounting_entity_scope/migration.sql:208-212`; `B/domains/store/accounting/auto-entries/auto-entry.service.ts:1448-1462` |
| Catálogo de `source_type` | Todo `source_type` escrito debe estar en `SOURCE_TYPE_CATALOG` | `B/domains/store/accounting/source-documents/source-document-registry.ts:164-165`, `:286-291` |
| Cartera y mapeos | CxC: el abono registrado en Cartera (`ar_payments` sin `payment_id`) **no** genera asiento hoy (`accounts-receivable.service.ts:215-419`, sin evento); u3-21 lo agrega para toda la app (Q23 = B, §6.8); castigo contra `ar.write_off.accounts_receivable` (1305). CxP: el pago emite `ap.payment_registered` (`accounts-payable.service.ts:386`) contra `ap.payment.accounts_payable` (2205) y el castigo contra `ap.write_off.accounts_payable` (2205). 1305 y 2205 no aceptan movimiento, pero el automático no lo exige (`auto-entry.service.ts:538-554`) | `AM/:734-775` |
| Alcance fiscal | Entidad contable de tienda u organización | `JE/journal-entries.service.ts:539-543`; skill `vendix-fiscal-scope` |

**Un solo writer de asientos (D4).** `importEntries(entries, options?)` gana un parámetro opcional (u3-10, **Risk ítem 3**):

```ts
// ILUSTRATIVO — JE/journal-entries.service.ts
interface ImportEntriesOptions {
  tx?: Prisma.TransactionClient;        // corre y lee todo en la tx del runner; sin tx, como hoy
  post?: boolean;                       // como post(): status 'posted', posted_by_user_id, posted_at y trigger 'journal_entry.posted' en la misma tx; default false
  entry_type?: 'manual' | 'adjustment'; // default 'manual'
  source_type?: string;                 // 'import_opening' | 'import_opening_receivable' | 'import_opening_payable' | 'import_journal'
  source_id?: number;                   // por defecto para todos; cada asiento de entrada puede traer el suyo
  enforce_opening_uniqueness?: boolean; // default false: solo el importador universal
  provisional_number_prefix?: string;   // 'IMP-<run_public_id>-': numera provisional, sin leer el máximo
}
// ImportedJournalLine (:156-165) gana third_party_id? y third_party_type? ('customer' | 'supplier'),
//   columnas que accounting_entry_lines ya tiene (schema.prisma:9263-9294).
// ImportedJournalEntryResult gana entry_id. Nueva: renumberProvisionalEntries(tx, accounting_entity_id, prefix).
```

- **Sin `options`** el resultado es el de hoy más `entry_id`: no regresión del handler viejo y de `apply_fiscal_import` en u3-11. Desde u5-14, `apply_fiscal_import` responde `requires_importer` y no escribe (§10).
- **Con `tx`**, toda lectura y escritura usa `tx` (entidad, periodos `:896`, cuentas `:904`, numeración): ve la cuenta de «Crear en el PUC» escrita en la misma transacción.
- `post: true` escribe lo mismo que `post()` (`JE/journal-entry-flow.service.ts:296-313`): `status = 'posted'`, `posted_by_user_id` (quien confirmó el run), `posted_at` y el `recordTriggerEvent` de Flujos, este solo con un flujo activo (§5.5). Las líneas de la cartera llevan `third_party_type`/`third_party_id` del documento; el balance solo si la tarjeta de terceros los vinculó (§6.3). Spec: línea con `third_party_id` → columna escrita; sin los campos nuevos, idéntico a hoy.
- **Catálogo de origen:** u3-10 registra los cuatro `source_type` en `SOURCE_TYPE_CATALOG`: `import_opening` («Saldos iniciales (importación)»), `import_journal`, `import_opening_receivable` e `import_opening_payable` («Cartera de apertura»). `import_opening` es **solo** el balance. u3-12 no toca el registro.

**`source_id` por tipo** (cumple la unicidad de origen; ningún predicado de §6.3, §6.4 ni §9 depende de `source_id = run.id`):

| `source_type` | `source_id` | Por qué es único | Vínculo con el run |
|---|---|---|---|
| `import_opening` | `import_runs.id` | Un run admite **una** tabla `opening_balances` por entidad; una segunda → error de tabla «Esta importación ya trae un balance de apertura para esta contabilidad» | Ítem `posted` + efecto `accounting_entry` |
| `import_opening_receivable` / `_payable` | id de la CxC/CxP | Un asiento por documento | `receipt.opening_entry_id` del ítem + efecto `accounting_entry` |
| `import_journal` | `import_run_items.id` del ítem del asiento (el runner inserta el ítem con `entity_id = NULL`, llama a `importEntries` y completa `entity_id = entry_id`) | Un ítem por asiento | El propio ítem |

`accounting_entries.source_id` es `Int` (`schema.prisma:9186`) e `import_run_items.id`, `BIGSERIAL` (§4.6): con `id > 2.147.483.647` la tabla falla cerrada con `IMPORT_TABLE_SOURCE_ID_RANGE` antes de escribir. Specs: u3-11 «3 asientos históricos → los 3 publicados» y «`item.id` = 2^31 → error de tabla, 0 asientos»; u3-12 «2 CxC y 2 CxP → 4 publicados»; u3-10 «segunda tabla de apertura de la misma entidad → error de tabla».

**Periodos: paso previo committed.** `FiscalPeriodsService.create` no acepta `tx`; dentro de la `Serializable` de la página el periodo no se vería. Tras confirmar la tarjeta «Se creará el periodo…» (§6.3, §6.5), el runner crea esos periodos **antes** de la primera página contable, en `runIsolated` con el tenant del run (idempotente: si ya hay uno `open` que cubre la fecha, lo usa). Es un colateral que no se deshace (§5.5). Spec en u3-10: periodo creado antes de la página → asiento publicado; si la carga falla, el periodo queda `open` y el run sin asiento.

**Preparación fiscal (`fiscal_not_ready`).** El endpoint manual exige `@RequireProcessReady('manual_journal_entry')` (`JE/journal-entries.controller.ts:94`); el importador llama a `isProcessReady` por su cuenta, pero **no** contra lo que la tienda tiene hoy, sino contra lo que tendrá cuando llegue la página:
- **Vista previa:** se ignora `CHART_OF_ACCOUNTS` si el run trae una tabla `chart_of_accounts` incluida o la tarjeta `puc_seed` está confirmada, y `FISCAL_PERIOD` si una tarjeta «Se creará el periodo…» cubre la fecha. Lo que quede en `missing` abre la tarjeta bloqueante `fiscal_not_ready` «Antes de cargar contabilidad: <`missing`>» con enlace a Contabilidad.
- **Worker:** se evalúa sin excepciones **después** del paso previo (periodos y siembra) y de la tabla del PUC, y **antes** de la primera página de `opening_balances`, `journal_entries`, `receivables_opening` o `payables_opening`; `ready = false` → esas tablas quedan `error` con el mismo texto y nada contable se escribe.
- **Specs en u3-10:** tienda sin PUC ni periodos + archivo con PUC y balance → asiento publicado; solo balance sin PUC → `fiscal_not_ready`; con `puc_seed` confirmada → publicado.

**Locks y número (fuente única; §9.5 y R-D6 la citan).** Las tablas contables escriben con `provisional_number_prefix = 'IMP-<run_public_id>-'` (número provisional único, no lee el máximo ni espera a nadie). Como **último paso** antes del commit, el runner toma `pg_advisory_xact_lock(hashtext('je-number:' || accounting_entity_id))` y llama a `renumberProvisionalEntries`, que lee el máximo y asigna los definitivos en un `UPDATE`; así la espera de otros writers en el índice único dura solo ese paso, no toda la tabla. Con `enforce_opening_uniqueness`, `importEntries` toma además `je-opening:<entidad>` y recomprueba dentro de `tx` el predicado de §6.3; si hay saldo inicial vigente lanza `IMPORT_TABLE_OPENING_EXISTS` (código de u0-03). Los demás writers (manual, automáticos, Vex) no toman `je-number`: si el máximo + 1 choca con uno de ellos, el `P2002` aborta la transacción y el runner la reintenta (hasta 3 veces); agotado → tabla `error` «Otra operación numeró asientos a la vez; vuelve a intentar». El deshacer toma el mismo lock por ítem antes de `voidEntryWithReversal` (§6.6 paso 5). Spec en u3-10: asiento manual insertado durante la carga → la carga se publica con números posteriores y ninguno queda con prefijo `IMP-`. Residual: ticket aparte para una secuencia por entidad.

- **Monto máximo:** Σ débitos de un asiento > 9.999.999.999,99 → error de tabla «El balance supera el máximo de un asiento (9.999.999.999,99)». Q26 = A (Rafael, 12-dic 19:34): se deja este error en E1; **ticket aparte para ampliar precisión (Q26 A)**, fuera del importador.
- Líneas con `createMany` por bloques de 1.000. Archivos: `JE/journal-entries.service.ts` y su spec nuevo, `source-document-registry.ts` (u3-10); spec de no regresión del handler viejo (u3-11).

### 6.2 PUC (`chart_upsert`)

**Historia:** Como contador de una tienda que migra desde otro sistema (STORE_ADMIN → Contabilidad → «Importar»), quiero subir mi plan de cuentas para que Vendix use mis códigos y nombres sin crearlos uno a uno.

**Writer** (contrato contable §4b, aprobado por Perla). Las cuentas nuevas se crean con `ChartOfAccountsService.importAccountsForEntity(accounting_entity_id, accounts, { tx? })`, método público sin contexto de petición al que pasa a delegar `importAccounts`, sin cambiar su comportamiento. **El seeder no se toca**: la plantilla solo entra por `DefaultChartOfAccountsSeederService.seed`. Las cuentas existentes van por `tx.chart_of_accounts.update` de `name`, `is_active` y `accepts_entries`. Un `P2002` no se atrapa: la tabla falla con `IMPORT_TABLE_CODE_CONFLICT`, el runner la reintenta una vez releyendo y, si vuelve a fallar, queda `error` «Otra operación creó la cuenta 110505 a la vez; vuelve a intentar». u3-09; **Risk ítem 3**.

| Regla | Diseño |
|---|---|
| Destino | Entidad contable resuelta como `journal-entries.service.ts:539-543`. Sin PUC: tarjeta `puc_seed` «Sembrar el PUC colombiano y completar con tu archivo» (`DefaultChartOfAccountsSeederService.seed`, `:69`), con «La siembra no se deshace: las cuentas de la plantilla quedan aunque deshagas la importación». |
| Clave | `code` solo dígitos (`1105.05`, `1105-05` → `110505`), con «Detectado por regla». Un número decimal que perdió un cero (`1105.10` → `1105.1`) es error de fila. |
| Jerarquía | Padre = cuenta existente o del archivo con el prefijo más largo (1 → 2 → 4 → 6 → 8+ dígitos); niveles faltantes → tarjeta `puc_intermediate` «Se crearán 3 cuentas intermedias: 1105 Caja…» (ítems `created`). |
| Tipo y naturaleza | Los reportes calculan el saldo con la naturaleza (`B/domains/store/accounting/reports/accounting-reports.service.ts:123`), así que una correctora con naturaleza equivocada sale con el signo invertido. Precedencia para una cuenta **nueva**: (1) la plantilla `colombia-puc.data.ts` si el código existe ahí (1592xx y 1399xx son `asset`/`credit`, `:105-106`, `:154-159`); (2) el padre existente o del archivo (hereda tipo y naturaleza); (3) tipo o naturaleza explícitos del archivo, con aviso por fila si contradicen al padre «159240 viene como débito y su padre 1592 es crédito: se usa crédito» y la opción de mantener la del archivo (tarjeta `puc_nature_conflict`); si manda la plantilla, contradice al padre y el nombre es otro, aviso para revisar que sea la misma cuenta; (4) la clase, solo si no hay nada de lo anterior (1 activo/débito, 2 pasivo/crédito, 3 patrimonio/crédito, 4 ingreso/crédito, 5-6-7 `expense`/débito). Cuentas existentes: nunca se cambian. |
| Clases 8 y 9 | Excluidas con aviso «Se excluyeron 14 cuentas de orden (clases 8 y 9): Vendix aún no las maneja» (supuesto; soportarlas exige migración del enum). |
| Hojas y `accepts_entries` | Solo las hojas aceptan movimiento. Hijo nuevo bajo una hoja **sin líneas ni mapeo** → el padre pasa a `accepts_entries = false` como ítem `updated` reversible. Hoja **con líneas** → tarjeta de alto impacto `puc_leaf_with_entries` «110505 ya tiene movimientos y el archivo le crea auxiliares». Hoja **destino de una llave de Mapeo de cuentas** (`accounting_account_mappings`, `schema.prisma:9127`) → tarjeta de alto impacto `puc_leaf_mapped` «110505 está en Mapeo de cuentas (Caja general) y el archivo le crea auxiliares: los asientos automáticos de esa llave seguirán cayendo en 110505 y no en sus auxiliares, y si 110505 deja de aceptar movimientos Mapeo de cuentas la marcará como no imputable». Ambas con A) Omitir esos auxiliares (recomendada; 110505 sigue imputable) · B) Crearlos y dejar 110505 aceptando movimientos (confirmación escrita). Ninguna opción toca `accounting_account_mappings`. Una fila que marca «movimiento» en una cuenta con hijas activas → error de fila, salvo en una hoja con tarjeta: con A o con B sigue aceptando movimientos. |
| Existentes | Solo `name`, `is_active` y `accepts_entries`; nunca `code`, tipo, naturaleza ni padre de una cuenta con líneas (error explicado). Si la cuenta que se desactiva o pasa a agrupación está elegida por su código en productos, variantes, categorías, categorías de gasto o de activos fijos, o conceptos de retención, la fila lo avisa. Desactivar por archivo una cuenta con saldo, líneas o mapeo → error de fila «110505 tiene saldo o está en Mapeo de cuentas: no se puede desactivar». |
| Inactivas | Reactivación de lo que desactivó un deshacer y tarjeta `reactivate_inactive` para lo que desactivó una persona (§5.3.1). |
| Decisiones | `puc_seed`, `puc_intermediate`, `puc_existing_conflict`, `puc_nature_conflict`, `puc_leaf_with_entries`, `puc_leaf_mapped`, `reactivate_inactive`: todas de alto impacto (sin preselección, «Guardar decisión»). `puc_seed` ofrece «Sembrar y seguir» o «No cargar las tablas contables» (las excluye). |
| Deshacer | Un ítem por cuenta. `created` → `is_active = false` si no hay líneas, mapeos, hijas, `bank_accounts`, `budget_lines`, `intercompany_transactions` ni `consolidation_adjustments` ajenos (relaciones en `schema.prisma:11216`, `:11447`, `:11502`, `:11523`), ni un asiento vivo del mismo run que la use (arrastre de §9.5); si no → `blocked/used_downstream`. `updated` → restaura `name`, `is_active`, `accepts_entries` si el hash = `after_hash`; si no → `changed_after_import`. |
| Criterio de u3-09 | PUC que crea 3 cuentas y renombra 110505: al deshacer, las 3 quedan inactivas y 110505 recupera su nombre; una creada con líneas posteriores queda «Ya tiene movimientos». Auxiliares 11050501 y 11050502 bajo 110505 sin líneas → 110505 deja de aceptar movimientos y al deshacer vuelve a aceptarlos. PUC → deshacer → reimportar → el saldo inicial se publica. Specs: esos casos; `puc_leaf_with_entries`; «159240 nueva bajo 1592 sin columna de naturaleza → `asset`/`credit`»; «auxiliar nuevo de 1399 con naturaleza débito en el archivo → aviso y crédito»; «110505 mapeada sin líneas + auxiliares → `puc_leaf_mapped`; con A se omiten; con B se crean y 110505 sigue aceptando movimientos; ninguna opción toca `accounting_account_mappings`»; `P2002` → `IMPORT_TABLE_CODE_CONFLICT`; `importAccounts` sin cambios de comportamiento. |

### 6.3 Saldos iniciales contables (`opening_balance` en `opening_balances`)

**Historia:** Como contador que arranca en Vendix el 1 de enero, quiero subir el balance de prueba al 31 de diciembre de mi sistema anterior para que mis estados financieros empiecen con los saldos reales.

**Pasos en pantalla:** Contabilidad → «Importar» → suelto `balance_prueba_2026.xlsx` (o su PDF o foto, D10) → «Saldos iniciales contables» (siempre pregunta) → tarjeta «Fecha de corte» (sugerida: último día del mes anterior al primer periodo abierto) → tabla con cuenta, nombre, débito, crédito y tercero → panel «Débitos 1.250.000.000 · Créditos 1.250.000.000 · Diferencia 0» → «Cargar».

**Criterios observables:** con diferencia ≠ 0 «Cargar» no avanza, dice cuánto falta y en qué lado y ofrece «Cuadrar contra Apertura: patrimonio (370505)» (D16); una cuenta inexistente ofrece «Crear en el PUC» o «Elegir cuenta»; con cuentas de resultado aparece su tarjeta; tras cargar veo «Saldos iniciales al 31/12/2026» **publicado** y lo abro desde el resultado.

| Regla | Diseño |
|---|---|
| Writer | `importEntries(entries, { tx, post: true, entry_type: 'adjustment', source_type: 'import_opening', source_id: run.id, enforce_opening_uniqueness: true, provisional_number_prefix })` (§6.1); reutiliza el parseo del handler en modo saldos (`journal-entries-bulk-import.handler.ts:115-141`). No pasa por `AutoEntryService` ni por `auto_accounting`. |
| Formato de entrada | (a) débito/crédito; (b) una columna «saldo» con signo; (c) saldo sin signo + naturaleza; (d) 4 columnas (anterior · débitos · créditos · final). La vista previa muestra la conversión a débito/crédito. |
| Convención de signo (b) | Se prueban «positivo = débito» y «positivo = lado de la naturaleza»; si solo una cuadra, se usa con aviso «Interpretamos el signo como…»; si cuadran las dos o ninguna, tarjeta de alto impacto `balance_sign` con el panel de cuadre de cada opción. |
| Columnas de saldo (d) | Se carga el **saldo final** y se valida por cuenta `anterior + débitos − créditos = final` (naturaleza crédito: `anterior − débitos + créditos = final`); error de fila «La cuenta 110505 no cuadra: 1.000 + 300 − 200 ≠ 1.150». Mapeo ambiguo → tarjeta `balance_columns` «¿Qué columnas son el saldo al corte?». |
| Saldo contrario a la naturaleza (c) | La naturaleza es la de la cuenta en el PUC o, si la crea el run, la de la precedencia de §6.2. 1110 en sobregiro, 2408xx y correctoras: aviso por fila «Revisa el lado: 1592 suele tener saldo crédito» y confirmación «Los lados están bien» antes de «Cargar». |
| Totales y auxiliares | Es **total** toda fila cuyo código es prefijo del de otra fila; solo se cargan las hojas, con aviso «Se descartaron 23 filas de totales». Código con hijas activas en el PUC que el archivo no trae → error «110505 tiene auxiliares (11050501…): carga el saldo en ellos». Cuenta sin `accepts_entries` → error «La cuenta 1105 no acepta movimiento». |
| Cuentas de resultado (4–7) | Tarjeta de alto impacto `result_accounts` «Tu balance trae cuentas de resultado por $X (neto: utilidad $Y)». El importador no calcula ni traslada el resultado del ejercicio (contrato contable §4c): los saldos entran como vienen.<br>A) Cargarlas tal cual (recomendada con corte a mitad de año: el estado de resultados del año queda completo; el de ese mes acumula enero–corte, y la tarjeta lo dice). Con corte al 31 de diciembre pide la confirmación escrita «Entiendo que el estado de resultados de diciembre mostrará estos valores», porque el cierre de año de Vendix no registra asientos de cierre (`B/ai-engine/tools/domains/year-end-close-vex.tools.ts:427`).<br>B) Corregir el archivo: subir el balance ya cerrado, con el resultado en 36 o 37 (recomendada con corte al 31 de diciembre).<br>C) Excluirlas. Con neto ≠ 0 deja el balance descuadrado y bloquea salvo `opening_plug`. |
| Cuentas con submódulo | Avisos (no bloquean): hojas bajo 14xx con saldo y sin stock en el run ni vigente → «El balance trae inventario (143505 · $120.000.000) pero no cargas stock: Inventario quedará en 0 y no cuadrará con contabilidad»; 13xx sin CxC → «Cartera de clientes no tendrá documentos para cobrar esos $X»; 22xx sin CxP → ídem con proveedores; 15xx → «no se crean los activos ni su depreciación»; cuentas ligadas a `bank_accounts` → «no crea movimientos bancarios ni conciliación»; 25xx y 2370/2380 → nómina. Con stock o cartera en el run, rige §6.4. |
| Terceros | NIT/nombre → `third_party_tax_id`/`third_party_name` (`schema.prisma:9263-9294`); si coincide un solo cliente o proveedor por documento canónico, la línea lleva además `third_party_type`/`third_party_id`. Nunca se crea un tercero desde el balance. |
| Cuadre (D16) | Exacto, tolerancia 0: el descuadre bloquea. La vista previa ofrece una **línea de cuadre opcional** por la diferencia contra `opening_balance.equity` («Apertura: patrimonio», 370505 por defecto, editable), visible como fila y confirmada en la tarjeta de alto impacto `opening_plug` «El balance no cuadra por $X. ¿Cuadrar contra Apertura: patrimonio (370505)?» (sin preselección). Sin confirmar, no carga. |
| Fecha y periodo | `entry_date` = corte. Periodo `open` (`findOpenPeriodForDate`) → se usa; ninguno → tarjeta «Se creará el periodo Diciembre 2026. Este periodo queda aunque deshagas la importación» (paso previo de §6.1). `closed`/`closing` → error «El periodo Diciembre 2026 está cerrado». Declaración presentada (`tax_declaration_drafts` `submitted/accepted/paid` que cubre el corte) → error «Ya presentaste la declaración de ese periodo». |
| Saldo inicial existente (cualquier fecha) | Predicado único, en la vista previa y bajo `je-opening:<entidad>`, **sin filtrar por fecha**, sobre asientos no anulados de la entidad: (a) `source_type = 'import_opening'` → **seguro**; (b) vía vieja → **probable**: `source_type IS NULL`, `entry_type = 'manual'`, líneas en **las tres** clases 1, 2 y 3 y al menos `IMPORT_OPENING_LEGACY_MIN_ACCOUNTS = 8` cuentas distintas (u0-03). La vía vieja no deja marca de origen (`journal-entries.service.ts:1004-1018`; `journal-entries-bulk-import.handler.ts:22`), por eso (b) es estructural: un pago DR 2205 / CR 1110 o un aporte DR 1110 / CR 3105 no lo cumplen. La cartera de apertura no cuenta. (a) → tarjeta de alto impacto `opening_exists` «Ya tienes saldos iniciales al <fecha> (AE-2026-000451)» (también con fecha distinta del corte) con «Reemplazar» (fila siguiente) o «Cancelar». (b) → «Parece que ya cargaste saldos iniciales en AE-2026-000451 (40 cuentas, 31/12/2026)» con «Cancelar» y, si está `posted`, «Cargar igual» con confirmación escrita «Entiendo que los saldos iniciales quedarán dos veces»; si es borrador, solo aviso. Specs en u3-10: pago DR 2205 / CR 1110 no abre la tarjeta; balance manual de 40 cuentas en clases 1–3 sí, con «Parece que…»; saldo al 31/12 + carga al 30/11 → tarjeta y 0 asientos sin confirmar; cartera y balance a la misma fecha → ambos publicados. |
| Reemplazar | Solo si el existente es de otra importación con `undo_until` vigente y la persona tiene `store:imports:revert` y `journal_entries:void` (si no, no se ofrece; el backend responde 403). Atómico, en la transacción y bajo los locks de la carga: escribe primero el asiento nuevo, con número provisional, y como último paso antes del commit (`finishTable`, u5-37) llama a `revertItemsInTx(tx, [ítem de apertura anterior], 'replaced')` de u3-13 (crea el `import_reverts` de alcance `items`, corre sonda y reversión de §6.6 y mueve el run anterior a `partially_reverted` o `reverted` sin pasar por `reverting`, arista `reason = 'replaced'` de §13.2), comprueba que no quede otro saldo inicial y numera el nuevo. Así la numeración de la entidad, que la reversión toma hasta el commit, no se retiene mientras se escriben las líneas; si la reversión queda bloqueada, nada queda escrito. Historial del anterior: «Saldos iniciales reemplazados por la importación #N». La tarjeta avisa: «Si después deshaces esta importación, la entidad quedará sin saldos iniciales: el anterior no se restaura». Manual, de Vex o vencido: sin «Reemplazar»; «Anula el asiento AE-2026-000451 desde Contabilidad → Asientos y vuelve a cargar». Specs en u3-10: A solo con balance → Reemplazar desde B → A `reverted`; A con balance y productos → `partially_reverted` y sus productos se siguen pudiendo deshacer. |
| Historia previa | Otros asientos **publicados** con fecha ≤ corte → tarjeta `opening_overlap` «Ya hay 37 asientos hasta el 31/12/2026; los saldos iniciales se sumarán a ellos»: A) Cancelar y revisar; B) Cargar igual (confirmación escrita). |
| Tamaño | Hasta 50.000 líneas en un asiento (bloques de 1.000, timeout de §12) y el tope de monto de §6.1. |

### 6.4 Coordinación con inventario y cartera (doble conteo, D17)

Un balance trae inventario (1435), clientes (1305) y proveedores (2205). Si además se carga stock inicial (DR 1435 / CR 3105) y CxC/CxP con asiento, esos saldos quedan dos veces en el mayor. Matriz cerrada en `I/adapters/accounting/double-count.rule.ts` (u3-12). «Asiento previo» = asiento `posted` no anulado de la entidad que sea (a) de stock inicial: `source_type = 'inventory.adjusted'` unido a `inventory_adjustments` por `source_id` con `adjustment_type = 'initial_load'`, o (b) de cartera: `source_type IN ('import_opening_receivable','import_opening_payable')`; «No anulado» se decide por la cadena de reversiones, no por el original (§6.5.1, punto 1.5): una carga inicial revertida y luego restablecida cuenta como vigente, con la misma función pura que usa el adaptador. **Y que no sea del mismo run** (se excluyen los ajustes con `source_module = importSourceModule(run.public_id)` y los `ref_id` de los efectos `accounting_entry` del run).

| Situación | Qué pasa |
|---|---|
| Stock o cartera **sin** balance de la entidad (ni en el run ni vigente) | Generan su asiento, sin tarjeta: stock vía `emitInventoryAdjusted`; cartera, un asiento por documento |
| Stock o cartera en el mismo run que un balance, o después de un saldo inicial vigente | Tarjeta D17, **una por inventario, clientes y proveedores** (u5-39, abajo): «Sí» sin asiento · «No» con su asiento |
| Balance **posterior**, en cualquier fecha, a asientos previos | Tarjeta de alto impacto `opening_double_count` (abajo) |

**Atribución por subárbol.** Los asientos previos de stock usan 1435 / 3105 (`AM/:278-281`), que no aceptan movimiento; el balance trae hojas (143505, 310505). Cada cuenta registrada se atribuye a una hoja del archivo:
1. Es una hoja del archivo → esa.
2. Tiene **una sola** hoja del archivo debajo (prefijo o `parent_id` transitivo) → esa, con la nota «1435 se compara con 143505».
3. Ninguna debajo → se ofrecen las hojas del archivo con **la misma cuenta de 4 dígitos** (143505 registrada, 143501 en el archivo), sin elegir por la persona aunque haya una sola (u5-39).
4. Varias hojas o ninguna → selector obligatorio «¿En qué subcuenta del archivo está esto? · 1435 Inventario 120.000.000» (`app-selector` con las hojas del subárbol y «No está en el archivo»); sin elegir, «Cargar» no avanza. «No está en el archivo» descuenta solo la contrapartida, así que se abre `opening_plug` (§6.3) por la diferencia con su origen: «Al no descontar 1435 (120.000.000, que no está en el archivo) el balance queda descuadrado por 120.000.000. ¿Cuadrar contra Apertura: patrimonio (370505)?». Si el archivo sí trae saldo en ese grupo de 4 dígitos, la misma tarjeta lo muestra antes de cuadrar: de ser lo mismo, quedaría dos veces (u5-39). Si la contrapartida tampoco está en el archivo, el balance cuadra y no hay `opening_plug`: el aviso sale en su propia tarjeta (`opening_double_count`, `column = absent`), que pide escribir CARGAR.

**D17 por separado (u5-39, `subledgers-card.ts`).** Una tarjeta de la clase `opening_includes_subledgers` por `column` = `stock`, `receivables`, `payables`, solo por lo que esta importación carga. Cada una compara, por contabilidad, el saldo del balance en la cuenta de 4 dígitos de la llave del mapeo con lo que se va a cargar; al balance se le resta lo que otra importación vigente ya cargó con «Sí».
- El balance no trae ese saldo → solo se ofrece «No»: genera su asiento. Si lo trae al lado contrario, o falta la cuenta en Mapeo de cuentas, la tarjeta lo dice así.
- Con un saldo inicial vigente que se queda junto al de la importación («Cargar igual»), se comparan los dos sumados; el que se reemplaza no cuenta. Hasta responder `opening_exists` no se pregunta D17. Al cargar se compara también lo que le queda al vigente: si otra importación usó una parte, se vuelve a preguntar (u5-57).
- Si no hay nada que cargar (todas las filas por fuera, o inventario que se sabe en $0) no se pregunta, y la carga no exige respuesta (u5-57). Si la revisión no pudo valorar una fila con inventario inicial, se pregunta igual. No cuentan como tal los conteos, las hojas que se dejaron por fuera, los servicios, lo que no controla inventario ni los productos que la tienda ya tenía.
- La cartera se mide hasta la fecha más tardía entre el corte de su hoja y el día del balance: un balance posterior puede traer lo emitido entre las dos fechas. Lo emitido después de ambas no se pregunta. Con «Sí», un documento posterior al corte de su hoja no entra y pide corregir ese corte (u5-57).
- Una hoja de cartera que falló a medias cuenta los documentos que sí cargó; los que no entraron no descuentan nada (u5-57).
- Lo ya usado se suma al centavo por fila, como sus asientos.
- «Coinciden en total» (se compara el total del grupo, no cuenta por cuenta) → recomienda «Sí». No coinciden → muestra los dos valores y la diferencia, no recomienda nada y «Sí» pide escribir CARGAR.
- El saldo está en otra cuenta del grupo → aviso: los abonos bajarían la del mapeo.
- La respuesta lleva las cifras (`yes:<balance>:<carga>`): si cambian, se vuelve a preguntar.
- **Al cargar se comprueba otra vez**, igual para inventario y cartera. Con «Sí» sobre un balance que ya estaba en libros, no entra si ese balance ya no está, si es otro o si le queda un saldo distinto del que se revisó (otra importación lo usó; lo de la propia no cuenta). Con «No» porque el balance no traía ese saldo, no entra si ahora hay uno que sí lo trae, también cuando se publicó junto al de la importación (u5-57); un «No» dado viendo ese saldo sigue valiendo. En los dos casos se vuelve a Revisar. Con «Sí» al inventario, el balance de la misma importación se carga antes que él (`balanceBeforeItsStock`); con «No», el orden no cambia. El aviso `opening_missing` queda para lo que ya hubiera entrado sin asiento.
- **«Sí» sin ningún balance publicado (u5-61).** Si el balance de la importación falló, también en esa misma carga, y no hay otro vivo, el inventario no entra, igual que la cartera: corregir el balance y reintentar las dos hojas con «Corregir ahora», o responder «No». Si cargó sin publicar su asiento porque todo ya estaba registrado, el error lo dice y no pide reintentarlo. Una fila sin costo entra: no cambia los libros. El reintento da su existencia inicial a lo que creó la importación anterior, en todas sus bodegas, variantes y páginas, mientras nadie más lo haya movido; la tarjeta y el aviso de asientos de ese reintento ya cuentan esos productos, así que se puede responder «Sí» o «No» con sus cifras. Si el balance se deshizo después de responder, se carga otra vez y «Corregir ahora» vuelve a preguntar. La cantidad de la hoja de Productos se carga a mano: su producto ya quedó creado.
- **Quién ve los montos (u5-61).** Sin permiso de leer asientos, la tarjeta y los errores al cargar no dicen montos: dicen «no coincide» y que lo responde quien pueda ver los asientos. Como solo el autor responde (§11.1), dicen también la salida: pedir ese permiso, o que esa persona haga la importación. Tampoco se ofrece ni se acepta «Sí», ni se cambia por «No» el «Sí» de quien vio las cifras. Con contabilidad compartida, u otra tienda en la comparación, hace falta además el permiso de la organización, como al deshacer.
- Cartera en varias hojas contra asientos históricos (`portfolio_overlap`): lo que respondan las otras hojas reabre un «Sí» (cambia el total), nunca un «No».

**Inventario que salió de los libros y espera su asiento histórico (u5-33, u5-51, u5-61).** Cada línea de inventario de esos asientos cubre una sola cuenta pendiente: la más específica, hasta su faltante; lo que sobra pasa a la de arriba. Con $300 en 143505 y faltantes de $300 en 14 y 143505, falta $300 en 14; con $600, nada. Pasados los 7 días, si el inventario ya se deshizo en bodega, la salida es un ajuste del contador por el faltante en esa cuenta, en un solo asiento publicado con fecha del mes de la carga: ese asiento libera el cierre de una sola importación, primero la más antigua. Vale igual si después alguien anuló los asientos históricos; si no falta nada y todo el inventario se deshizo, el mes cierra. Anular la reversión de la carga inicial no sirve: devolvería a los libros inventario que ya no está. Si solo se deshizo una parte y los asientos históricos se anularon, el texto pide anular solo la reversión de lo que sigue en bodega, no la de lo deshecho.

**Registrado después del corte (u5-39).** Si el stock o la cartera tienen fecha posterior al corte, `opening_double_count` dice desde qué fecha coinciden los reportes, y nombra solo lo que es posterior (u5-57).

**`opening_double_count`.** Se suman por hoja las líneas de los asientos previos atribuidas (solo cuentas que esos asientos tocaron). La tarjeta muestra «Cuenta del archivo · En el archivo · Ya registrado (cuentas de origen) · Se carga», p. ej. «143505 · 120.000.000 · 120.000.000 (1435) · 0» y «310505 · 100.000.000 cr · 120.000.000 cr (3105) · 20.000.000 db».
- **A) Descontar lo ya registrado (recomendada):** cada hoja carga `archivo − ya registrado atribuido`, incluidas las contrapartidas; el resultado cuadra sin línea extra y cada subárbol del mayor suma lo que trae el archivo. Hoja que queda con signo contrario → «Ya registraste más de lo que trae el balance» y la confirmación «Los lados están bien».
- **B) Cargar igual** (confirmación escrita «Entiendo que inventario y cartera quedarán dos veces»).

**Asiento de cartera por documento.** Por cada CxC, DR `payment.received.accounts_receivable` / CR `opening_balance.equity`; por cada CxP, DR `opening_balance.equity` / CR `ap.payment.accounts_payable`; tercero en las dos líneas y `entry_date` = corte. Una llamada por tabla `importEntries(…, { tx, post: true, entry_type: 'adjustment', source_type: 'import_opening_receivable' | 'import_opening_payable', provisional_number_prefix })` con `source_id` = id de la CxC/CxP; cada `entry_id` va a `receipt.opening_entry_id`. Uno por documento porque el deshacer es por documento. «Sin asiento» de stock = el runner no llama a `emitInventoryAdjusted` y el efecto queda `skipped_by_decision`.

**Llaves**, resueltas con `AccountMappingService`, editables, nunca códigos fijos:

| Llave | Defecto | Para qué |
|---|---|---|
| `payment.received.accounts_receivable` (existe) | 130505 | Asiento de CxC |
| `ap.payment.accounts_payable` (existe) | 220505 | Asiento de CxP |
| `opening_balance.equity` (nueva), «Apertura: patrimonio» | 370505 Utilidades acumuladas | Contrapartida de cartera y línea de cuadre (D16) |

La nueva la registra u3-10, con el OK de Perla, en `default-account-mappings.data.ts` y `system-account-meanings.data.ts`, con su grupo en `mapping-groups.ts` y su etiqueta en Mapeos. u3-12 la usa.

- **Validación de llaves (vista previa):** cada llave usada pasa por `AccountMappingService.decideManyInPlan`; si la cuenta no sirve → error de tabla «La cuenta de Cuentas por cobrar apunta a 1305, que no acepta movimiento: elige una subcuenta en Contabilidad → Mapeo de cuentas». Nunca usa la transitoria.
- **Coherencia con pagos y castigos.** Apertura, cobro, pago y castigo resuelven una sola cuenta: la de la llave canónica de su grupo en `MAPPING_BALANCE_GROUPS`. Lo que se abre se baja en la misma cuenta, sin tarjeta ni aviso. El importador **no** cambia ningún mapeo.
- **Cobros de CxC (Q23 = B):** desde u3-21 todo abono registrado en Cartera genera su asiento (DR caja/banco / CR `payment.received.accounts_receivable`, §6.8), también sobre las CxC de apertura. La vista previa ya **no** muestra aviso de cobros; u3-12 depende de u3-21.
- **Criterios de u3-12** (el primero es el texto de su aceptación en §16):
  - «Balance posterior a stock `initial_load` o cartera con asiento → tarjeta `opening_double_count` por hoja del archivo; con A, cada hoja carga *archivo − ya registrado atribuido por subárbol* (una 1355, 1380 o 2210 del archivo se carga entera) y cada subárbol del mayor queda igual al archivo; con B, confirmación escrita.»
  - Mapeos por defecto: stock previo DR 1435 120 / CR 3105 120; balance DR 143505 120 / CR 310505 100 / CR 370505 20; con A el asiento es DR 310505 20 / CR 370505 20. Con dos hojas bajo 1435 (143505 80 y 143510 40) aparece el selector; eligiendo 143505, esa hoja carga 40 al crédito con «Ya registraste más…» y 143510 sus 40. Un `count_variance` previo no cuenta. «No está en el archivo» → `opening_plug` por 120.000.000.
  - Saldo de la cuenta de apertura de cartera = Σ del `original_amount` de los documentos no revertidos. 100 CxC, 3 con pago → deshacer cancela 97 y revierte sus asientos; las 3 quedan `blocked/payment_registered`; saldo de 130505 = Σ de las 3.
  - Con mapeos por defecto la CxP de apertura carga sin tarjeta ni aviso, y tras registrar un pago el subárbol 2205 = Σ de `balance` de las CxP abiertas. Con esa llave mapeada a otra cuenta, apertura y pagos van a esa cuenta, sin aviso.
  - Igual en CxC: tras importar una CxC de apertura con asiento y abonarla 300.000 en Cartera, el subárbol 1305 baja 300.000 (asiento de u3-21) y = Σ de `balance` de las CxC abiertas; sin aviso de cobros.
  - Stock `initial_load` y balance en el mismo run → solo la tarjeta D17, nunca `opening_double_count`; cartera con asiento y balance el mismo día (D17 = «No») → ambos publicados.
- El resultado muestra la conciliación entre módulos: «Inventario valorizado 120.000.000 · Saldo 1435 en contabilidad 120.000.000» (`check-circle`, §14.5).

### 6.5 Asientos históricos (`journal_entry`)

| Regla | Diseño |
|---|---|
| Writer | `importEntries(entries, { tx, post: true, entry_type: 'manual', source_type: 'import_journal', provisional_number_prefix })`, `source_id` = id del ítem (§6.1). |
| Agrupación | Por «comprobante/número»; si no hay, por (fecha, documento, tercero) con tarjeta de confirmación. |
| Cuadre y tamaño | Por asiento; uno descuadrado o de más de 5.000 líneas se excluye completo y se lista («Cargar 1.204 asientos cuadrados y descargar los 3 descuadrados»). El total respeta D6. |
| Periodo | Cerrado → excluido con `period_closed`; declaración presentada que cubre su fecha → excluido con `declaration_presented`; faltantes → tarjeta única «Se crearán 4 periodos abiertos: … Quedan aunque deshagas la importación» (paso previo de §6.1). |
| Antes del saldo inicial | Fecha ≤ corte de un saldo inicial vigente → tarjeta `opening_overlap` «Estos 210 asientos son anteriores a tus saldos iniciales al 31/12/2026 y contarían dos veces»: A) Excluirlos (recomendada); B) Cargarlos (confirmación escrita). |
| Cuentas con submódulo | Asientos que mueven 14xx, 13xx o 22xx → aviso «Estos asientos mueven inventario o cartera en contabilidad; no crean stock ni documentos de cartera». |
| Numeración | Número Vendix nuevo; el original va en `description` («Origen: CE-000123»). |
| Con automáticos | Periodos con asientos `auto_*` publicados (`schema.prisma:6908-6918`) → tarjeta `auto_entries_overlap` «En Octubre 2026 Vendix ya contabilizó 312 asientos automáticos»: A) Excluir esos periodos (recomendada); B) Importar igual (confirmación escrita). |
| Con el stock inicial | Si el archivo mueve cuentas de inventario y la entidad tiene cargas iniciales vigentes (del importador o no), la misma tarjeta pide decidir: A) cargar completos los históricos y revertir las cargas iniciales elegidas (recomendada); B) cargar todo (confirmación escrita). **Nunca se quitan líneas a un asiento.** Reglas completas, aprobadas por Perla el 2026-12-23: §6.5.1. |
| Deshacer | Un ítem por asiento (`action = 'posted'`, `entity_id = entry_id`), reversión por asiento (§6.6), parcial. Si la carga revirtió cargas iniciales, deshacerla las restablece según §6.5.1, punto 1.4. Specs en u3-11: total, parcial (uno conciliado), otro año, declaración, reintento idempotente. |

#### 6.5.1 Históricos y stock inicial: reglas de Perla (2026-12-23, vinculantes)

Las implementa u3-11; u3-12 usa la función de cadena del punto 1.5.

**1.1 Cuándo aplica la opción A**
- Solo si el archivo mueve las cuentas de inventario (subárbol de `inventory.adjusted.inventory`, resuelto con `AccountMappingService`). Si no las mueve, no hay doble conteo: no sale la tarjeta y no se revierte nada.
- La tarjeta compara el saldo de inventario que dejan los históricos hasta la fecha de cada carga inicial con el valor de las cargas que se van a revertir, y muestra el saldo antes y después.
  - Si no coinciden, muestra la diferencia y pide confirmación escrita. Nunca crea una línea de cuadre: la ajusta el contador.
  - Si A deja el inventario con saldo contrario, A se bloquea: el histórico no trae ese inventario completo.
- Las cargas se eligen por grupo (importación o día, y tienda), no todas por obligación. Salen premarcadas las de fecha hasta el fin del mes siguiente al último asiento del archivo; las posteriores, sin marcar, porque el histórico no puede traerlas. En entidad de organización se listan las de todas sus tiendas, con el nombre de cada una.
- Cuentan todas las cargas `initial_load` vigentes, también las que no hizo el importador.
- B (cargar todo) queda como está, con confirmación escrita.

**1.2 Reverso**
- Uno por asiento, por `ImportEntryReversalAdapter`, con la misma fecha y periodo del original. No se aprueba un asiento global que las compense: dejaría vivos los originales, y deshacer el stock después los revertiría otra vez.
- **Más estricto que «Anular».** Hoy el adaptador, si el mes está cerrado pero es del mismo año y no hay declaración, fecha el reverso hoy. Para la opción A eso NO vale: el mes cerrado seguiría con el inventario doble. A exige periodo `open`, sin declaración presentada y sin conciliación en TODAS las cargas elegidas. Si una falla, se bloquea A completa, se lista cuál y se pide el ajuste del contador. Nunca a medias.

**1.3 Volumen**
- Hasta 500: misma transacción que los históricos. Los reversos van al FINAL, justo antes de la renumeración: cada reverso toma su número definitivo al crearse, y si va primero puede dejar esperando a los asientos de ventas en vivo hasta que cierre la transacción.
- Más de 500: páginas de 100, reanudables e idempotentes, antes de publicar los históricos. 500 y 100 son topes de partida: medirlos en u3-11 y bajarlos si una página pasa de 30 s.
- Antes de publicar se vuelve a comprobar que todas las elegidas siguen revertidas y sus periodos abiertos.
- Si la importación se cancela o falla sin publicar, las páginas ya revertidas se restablecen con 1.4. Mientras tanto, el run muestra «Inventario inicial revertido, falta publicar los asientos» y no se puede cerrar el periodo.

**1.4 Si luego se deshace la carga de históricos**
- La carga inicial debe volver a contar **una vez**, con las mismas cuentas, valor, tercero y fecha. Se hace **revirtiendo el reverso** con `voidEntryWithReversal`. El asiento original no se reabre (`voided` es final) ni se recrea: el índice único `accounting_entries_source_entity_uq` no admite otro `inventory.adjusted` del mismo ajuste. Tampoco se vuelven a resolver las cuentas.
- Va en la misma transacción que el último histórico de inventario que se deshace, o en páginas si son más de 500.
- **Deshacer parcial:** no se restablece mientras quede vivo un histórico del run que mueva inventario. Se avisa: «El inventario inicial sigue revertido porque quedan N asientos que lo incluyen».
- **Antes de deshacer** se comprueba que todos los restablecimientos caben (1.2). Si no, se bloquea el deshacer de los históricos que mueven inventario.
- Si entre tanto se deshizo el stock inicial, su asiento NO se restablece.

**1.5 Estado vigente: por la cadena, no por el original**
Tras restablecer, el original sigue `voided` y quien cuenta es el último asiento de la cadena `reversal_of_entry_id`. Hoy el código mira solo el original, así que hay que cambiar dos sitios:
1. **Adaptador (`decide`)**: con el original `voided` responde `already_reverted`. Si se deshace el stock después de un restablecimiento, saldría la mercancía y quedaría su asiento vivo. Debe seguir la cadena hasta el último `posted` y revertir ese si el efecto sigue vigente.
2. **«Asiento previo» de §6.4 (u3-12)**: un `inventory.adjusted` «posted no anulado» no vería la carga restablecida, y el balance la contaría dos veces. Usar la misma función de cadena.

Una sola función pura para los dos, en el importador.

**1.6 Error que ya existe en develop**
`inventory-reconciliation.service.ts:333` suma solo `status: 'posted'`. Al anular un asiento cuenta el reverso sin el original, y la conciliación de inventario queda restada de más. Los demás reportes usan `REPORT_ENTRY_STATUSES` (`posted` y `voided`). Con la opción A se vería en cada tienda. Va corregido en u3-11, o antes, usando esa constante, con su spec.

**1.7 Specs mínimos de u3-11**
- Compra histórica + stock inicial → inventario contado una vez y todos los asientos cuadrados.
- Archivo sin cuentas de inventario → sin tarjeta ni reversos.
- Saldo del histórico distinto → diferencia visible, sin línea de cuadre; saldo contrario → A bloqueada.
- Una de N cargas en mes cerrado del mismo año → A bloqueada y nada escrito.
- 5.000 cargas: corte a mitad y reanudación sin reversos dobles; cancelación → todas restablecidas.
- Deshacer total → la carga cuenta una vez; parcial → no se restablece y avisa.
- Deshacer históricos y después el stock → efecto neto 0.
- Conciliación de inventario igual al balance de prueba en cada paso.

### 6.6 Reversión contable — adaptador sobre `voidEntryWithReversal`

u3-02 crea `I/accounting/import-entry-reversal.adapter.ts` (ILUSTRATIVO). Recibe `ctx = { tx, revert_public_id, now }` y corre **dentro** de la `Serializable` del ítem; resuelve los bloqueos antes de escribir y sin lanzar; toda lectura lleva `organization_id`/`accounting_entity_id` explícitos (§4.5):

1. Lee el asiento con sus líneas y su periodo.
2. Ya `voided` con reversión (`reversal_of_entry_id = id`) → el ítem queda `reverted` con `revert_reason = 'already_reverted'` (cuenta como deshecho para el estado del run, §9.5). Excepción (u3-11, §6.5.1, punto 1.5): si esa reversión fue a su vez revertida, sigue la cadena `reversal_of_entry_id` hasta el último asiento `posted` y revierte ese si el efecto sigue vigente.
3. `bank_reconciliation_matches` → `entry_reconciled`; `tax_declaration_drafts` `submitted/accepted/paid` que cubre `entry_date` → `declaration_presented` (también en periodo abierto).
4. Ubicación (`placement`), **nunca `undefined`** (sin ella la reversión se fecha hoy dentro del periodo del original, `journal-entry-flow.service.ts:121-124`, `:170-171`; `resolveVoidPlacement` devuelve `null` para `open`, `:373`):
   - Periodo `open` → `placement = { fiscal_period_id: entry.fiscal_period_id, entry_date: entry.entry_date, description_suffix: '' }`: la reversión cae en la misma fecha y el balance al corte deja de mostrar lo deshecho.
   - `closing`/`closed` → `resolveVoidPlacement`, público **sin cambiar su lógica** y con `db?` aditivo (por defecto `this.prisma`; el adaptador pasa `tx`), vía `tryResolveVoidPlacement(entry, db)`, que atrapa `ACC_CONFLICT_001` (`:386`, `:415`, `:441`) y devuelve `{ placement }` o `{ blocked }`: `closed_period_other_year` y `no_open_period` → `period_closed`; `declaration_presented` → igual.
5. **Número de la reversión.** `voidEntryWithReversal` lo calcula él mismo con máximo + 1 sobre `AE-<año actual>-` (`JE/journal-entry-flow.service.ts:141-160`) y no admite prefijo provisional. Por eso el adaptador toma `pg_advisory_xact_lock(hashtext('je-number:' || accounting_entity_id))` justo antes de llamar a `voidEntryWithReversal(tx, entry, actor, placement, 'Reversión de importación #N')`; un `P2002` (writer manual o automático que numeró a la vez) o `P2034` aborta la transacción del ítem y el motor la reintenta con el backoff de `IMPORT_LIMITS` (§9.5).
6. Guarda la reversión en `compensated_by_ref_id` del efecto `accounting_entry`.

- **SP26:** en contabilidad, «movimiento posterior» que bloquea = conciliación, declaración presentada o periodo de otro año cerrado; un asiento manual posterior en la misma cuenta no bloquea.
- **Entidad de organización** (`fiscal_scope = ORGANIZATION`): sonda y bloqueos por `accounting_entity_id` sobre las líneas de **todas** las tiendas de la entidad; el diálogo avisa «Esta reversión afecta la contabilidad de 4 tiendas» y exige los permisos `organization:accounting:*` de §5.5.
- `RevertBlockReason` gana `declaration_presented` (u0-03).
- Specs de u3-02: dos reversiones de la misma entidad en paralelo → números consecutivos sin `P2002`; asiento manual insertado entre la lectura y el insert → reintento y número posterior; periodo abierto (`reversal.entry_date === original.entry_date`, dentro de `reversal.fiscal_period_id`, terceros copiados; también para el asiento de stock de §9.4), mes cerrado del año (periodo de hoy), otro año, declaración, conciliado, ya revertido, lectura dentro de `tx`, y `void` desde la UI igual que antes. **Risk ítem 3.**

### 6.7 Validaciones contables (resumen para tests)

| Caso | Lo que ve el usuario |
|---|---|
| Débitos ≠ créditos en saldos | «Cargar» deshabilitado; «Faltan 1.500.000 en créditos» y «Cuadrar contra Apertura: patrimonio (370505)» |
| Cuenta inexistente / mayor | «Crear en el PUC» · «Elegir cuenta» / «La cuenta 1105 no acepta movimiento» |
| Cuenta nueva 159240 bajo 1592, sin naturaleza en el archivo | Se crea `asset`/`credit` (plantilla y padre); en los reportes resta del activo |
| 110505 con 2 auxiliares en el archivo | Se cargan solo los auxiliares; aviso de filas de totales |
| Auxiliar nuevo bajo una hoja sin líneas / con líneas / mapeada | El padre deja de aceptar movimientos (deshacible) / `puc_leaf_with_entries` / `puc_leaf_mapped` |
| Clases 4–7 / 8–9 | `result_accounts` (mitad de año: recomendada «tal cual»; al 31/12: subir el balance ya cerrado) / excluidas con aviso |
| Signo ambiguo · 4 columnas · formato (c) con 1110 o 1592 | `balance_sign` · saldo final y `balance_columns` · aviso «Revisa el lado» y confirmación |
| Periodo cerrado / declarado / inexistente | Error con el periodo / error de declaración / tarjeta «Se creará el periodo…»; queda aunque la carga falle |
| Tienda sin PUC ni periodos que importa PUC + balance | Asiento publicado; sin `fiscal_not_ready` |
| Balance solo, tienda sin PUC | Tarjeta bloqueante `fiscal_not_ready`; la tabla no carga |
| Balance con 143505 y sin stock · con 130505 y sin CxC | Aviso de submódulo; carga |
| Saldo existente: importación en ventana · manual o de Vex publicado (clases 1–3, ≥ 8 cuentas) · borrador | `opening_exists` con «Reemplazar»/«Cancelar» · «Parece que…» con «Cancelar»/«Cargar igual» · aviso |
| Pago manual DR 2205 / CR 1110 previo | No abre `opening_exists` |
| «Reemplazar» | El run anterior queda «Deshecha» o «Deshecha en parte» con «Saldos iniciales reemplazados por la importación #N» |
| Deshacer un saldo de periodo abierto | Reversión con la fecha del original, en su periodo |
| Saldo cargado a la vez por otra importación | La segunda falla con `IMPORT_TABLE_OPENING_EXISTS` |
| Balance > 9.999.999.999,99 | Error de tabla con el tope |
| `journal_entries:create` sin `:post` | 403 al confirmar |
| Asiento histórico descuadrado, > 5.000 líneas, en periodo declarado o anterior al corte | Excluido y listado / `opening_overlap` |
| Periodos con asientos `auto_*` | `auto_entries_overlap` |
| Balance después de stock `initial_load` y cartera con asiento | `opening_double_count` por hoja; con A cada subárbol queda igual al archivo |
| Cuenta registrada con dos hojas del archivo debajo | Selector; «No está en el archivo» abre `opening_plug` con su origen |
| CxP con mapeos por defecto | Carga sin tarjeta; subárbol 2205 = Σ CxP abiertas tras un pago |
| Cartera mapeada a otra cuenta (CxC o CxP) | Apertura, cobros, pagos y castigos usan esa cuenta; carga sin aviso |
| CxC de apertura abonada en Cartera (u3-21) | Asiento DR caja/banco / CR 130505; subárbol 1305 = Σ CxC abiertas; sin aviso de cobros |
| Abono manual a una venta a crédito · abono POS a la misma venta | Un asiento `ar_payment` · ningún asiento extra (ya lo hizo `installment_payment`) |
| Llave de apertura no imputable | Error de tabla |
| 100 CxC, 3 con pago, deshacer todo | 97 canceladas y revertidas; 3 bloqueadas; saldo de 130505 = Σ de las 3 |
| PUC → deshacer → reimportar | Las cuentas se reactivan y el saldo inicial se publica |
| Vex `apply_fiscal_import` antes / desde u5-14 | Mismos borradores que hoy / `requires_importer` sin escribir |
| 3 asientos históricos · 2 CxC y 2 CxP con asiento | Todos publicados (sin `P2002` de origen) |
| Asiento manual numerado durante la carga | La carga publica con números posteriores, sin prefijo `IMP-` |
| Stock `initial_load` y balance en el mismo run | Tarjeta D17 de inventario, sin `opening_double_count` |

### 6.8 Asiento de los pagos de CxC en toda la app (Q23 = B · u3-21)

**Historia.** Como dueño o contador de una tienda en Contabilidad → Cartera, quiero que cada abono que registro a una cuenta por cobrar quede asentado en contabilidad, para que el saldo de clientes (1305) del mayor sea igual a lo que Cartera dice que me deben.

**Pasos en pantalla.** 1) Vender a crédito 1.000.000 en el POS (o importar una CxC de apertura). 2) Cartera → la CxC → «Registrar pago»: 300.000 en efectivo. 3) Contabilidad → Asientos: aparece «Pago de cartera (CxC)» DR 110505 300.000 / CR 130505 300.000 con el cliente como tercero. 4) Registrar 700.000 por transferencia: segundo asiento contra el banco del medio de pago; la CxC queda «Pagada». 5) Abonar desde el POS otra venta a crédito: un solo asiento (el de hoy), ninguno nuevo.

**Criterios observables.** El subárbol 1305 baja exactamente lo abonado en Cartera; ningún dinero queda asentado dos veces; los abonos anteriores al despliegue no cambian; con el flujo contable de cartera apagado no aparece asiento ni error; con el periodo cerrado el abono se guarda y la falla se ve en el informe de asientos no generados.

**Lo que hay hoy** (`origin/develop` `d3c013e11`):

| Camino del dinero | Fila `ar_payments` | Asiento hoy | Evidencia |
|---|---|---|---|
| Abono desde Cartera (tienda u organización) | Sin `payment_id` | **Ninguno**: `registerPayment` no emite evento | `B/domains/store/accounts-receivable/accounts-receivable.service.ts:215-419`; `B/domains/organization/accounts-receivable/org-accounts-receivable.service.ts:344-352` |
| Pago de orden / POS sobre venta a crédito (`payment.received`) | Con `payment_id` (listener) | `payment.received` (DR caja / CR 1305 cuando existe `credit_sale.created`) | `B/domains/store/accounts-receivable/listeners/ar-events.listener.ts:58-118`; `B/domains/store/accounting/auto-entries/payment-invoice-branch.util.ts:40-66` |
| Abono POS de cuota (`installment_payment.received`) | Con `payment_id` (listener) | `installment_payment` DR caja/banco / CR `installment_payment.received.accounts_receivable` | `order-flow.service.ts:8061`, `:10385`; `ar-events.listener.ts:120-160`; `auto-entry.service.ts:6701-6780` |
| Abono inicial de la venta a crédito | Con `payment_id` | `credit_sale.initial_payment_received` (mismo asiento de cuota) | `accounts-receivable.service.ts:606-640`; `accounting-events.listener.ts:544-590` |
| Recaudo de planilla de despacho | Con `payment_id` | `installment_payment.received` / `payment.received` (`dispatch_route`) | `B/domains/store/dispatch-routes/route-flow/cash-settlement.service.ts:337-392`; `accounting-events.listener.ts:279-330` |
| Movimiento de caja del abono en efectivo | — | Ninguno: `recordModuleCashMovement` no emite `cash_register.movement` | `B/domains/store/cash-registers/movements/movements.service.ts:443-530` (el evento solo sale en `:286`) |
| Castigo | — | `ar_write_off` DR `ar.write_off.bad_debt` (5199) / CR `ar.write_off.accounts_receivable` | `accounting-events.listener.ts:2605`; `auto-entry.service.ts:8530-8575` |
| Pago de CxP (patrón a copiar) | `ap_payments` | `ap_payment` DR `ap.payment.accounts_payable` / CR `ap.payment.cash_bank` | `B/domains/store/accounts-payable/accounts-payable.service.ts:386`; `accounting-events.listener.ts:2645`; `auto-entry.service.ts:8585-8655` |
| Cuota de acuerdo de pago | — | Ninguno y tampoco baja el saldo de la CxC | `B/domains/store/accounts-receivable/services/payment-agreement.service.ts:160-235` (fuera de u3-21, se anota) |

**Regla (u3-21).**
1. **Qué se asienta:** solo el abono registrado en Cartera por `registerPayment` sin `payment_id` y sin `already_received`. Con `payment_id`, su carril de pagos ya lo asentó; con `already_received` (sobrante de un pago en línea aplicado a Cartera, QUI-1360) el dinero ya había entrado y su asiento es `credit_surplus.applied`. `ar.payment_registered` se emite solo en `registerPayment`, después del commit, nunca dentro de `registerPaymentInTx`: así un `ar_payments` sin `payment_id` que crea el sobrante no se asienta dos veces (PERLA-C2).
2. **Cuándo, por origen de la CxC:** `credit_sale`/`order` → solo si la orden tiene `credit_sale.created` `posted` o factura real (resolución existente de `payment-invoice-branch.util.ts`); `import_opening_receivable` → siempre (su asiento de apertura o el balance de D17 ya trae la 1305); `dispatch_route` → si su venta a crédito tiene asiento; cualquier otro origen o venta sin asiento → sin asiento y fila en `accounting_entry_failures` con causa `SKIPPED_ORIGIN_UNPOSTED` (visible en el informe), sin error para quien registra el abono.
3. **Cuentas (por llave, nunca código fijo):** DR caja/banco por `resolveCashBankKey(payment_method)` (`auto-entry.service.ts:3300`; efectivo → `payment.received.cash`, transferencia/tarjeta → su llave) / CR `payment.received.accounts_receivable`, que ya existe, con el cliente como tercero en esa línea.
4. **Evento y flujo:** `registerPayment` emite `ar.payment_registered` después del commit (como `ap.payment_registered`); el listener lo filtra con `isFlowEnabled(store, 'ar_ap', org)`, el mismo flujo del castigo de CxC y del pago de CxP.
5. **Idempotencia:** `source_type = 'ar_payment'`, `source_id = ar_payments.id`; el chequeo de `createAutoEntry` (`auto-entry.service.ts:1448-1462`) y `accounting_entries_source_entity_uq` impiden el duplicado ante un reintento. `ar_payment` entra a `SOURCE_TYPE_CATALOG` («Pago de cartera (CxC)») y al mapa de tipos con `auto_payment` (enum existente, `schema.prisma:7001`; mapa en `auto-entry.service.ts:1377-1401`).
6. **Periodos cerrados:** comportamiento existente de `createAutoEntry` (`auto-entry.service.ts:1257-1282`): rechaza y registra la falla; el abono queda guardado.
7. **Reversión:** hoy no existe «anular abono de CxC». El único deshacer es la anulación de la venta a crédito que reembolsa sus abonos (`order-flow.service.ts:9495-9530`, `refund-flow.service.ts:415-490`): un abono manual debe quedar contablemente igual que un abono POS de la misma venta (spec de paridad). Si esa paridad ya falla hoy para el abono POS, es un defecto previo: se reporta, no se arregla en u3-21. El deshacer del importador no toca CxC con pagos (`payment_registered`, §9.4).
8. **Multi-tenant:** lecturas con `organization_id` y `store_id` explícitos; la entidad contable sale de la tienda de la CxC (`fiscal_scope`); el espejo de organización delega en el servicio de tienda y no cambia.
9. **Solo hacia adelante:** los abonos ya registrados sin asiento no se re-asientan. Un backfill es decisión aparte de Rafael (Q23-RESULT, pregunta B1), fuera de u3-21.

**Coordinación con Perla.** El PR #1836 (`feat/cuentas-contables-gobernanza`) reescribe `auto-entry.service.ts`, `accounting-events.listener.ts`, `account-mapping.service.ts`, el seed y la pantalla de Mapeos, y mueve los defectos a `default-account-mappings.data.ts`: u3-21 arranca cuando #1836 esté en `develop` y `develop` mezclado en la integración. `feat/impuestos-venta` no comparte archivos con u3-21.

**Entrega.** u3-21 no depende de ninguna unidad del importador (`depends_on` vacío, ola 0, espera solo a #1836); se integra en `feat/importador-universal` y sale con la entrega O3. Riesgo alto (ítems 1 y 3): dos revisores ciegos, verificador independiente y RDD.

---

## 7. PDF, fotos y formateo asistido para todos los módulos (cubre R3, R4, R12, D1, D3, D5, D6, D8, D10, D14, D18, D19, D20 · S3, S7, S17, S19, S24)

Citas verificadas contra `origin/develop` `13e1ef800`; abreviaturas de la cabecera (en esta sección `F/` = `FA/`).

### 7.1 Qué cambia respecto al plan v1 y al código F0

| Hoy | Decisión real | Consecuencia |
|---|---|---|
| v1 y F0 asumieron Q10 = B: PDF y fotos en F1 **solo** para clientes, socios y conteo (`W:I/contracts/import-decisions.ts:106-117`, `IMPORT_F1_DOCUMENT_TARGETS`) y lector genérico en F2 (`W:I/ai/import-ai.constants.ts:19-34`). | **D10:** PDF y fotos para TODOS los módulos desde la primera entrega, con el lector genérico. | Se elimina `IMPORT_F1_DOCUMENT_TARGETS`. `import_document_extract` es **el único camino L** del gateway para cualquier destino. Los escáneres (`customer_import_ocr`, `member_roster_ocr`, `inventory_count_ocr`) siguen solo en sus importadores viejos (D4, §2). |
| F0 limita PDF e imágenes a planes con IA (`W:I/ai/import-plan-capabilities.ts:21-32`; `IMPORT_FORMATS_AI_PLANS_ONLY`, `W:…/import-decisions.ts:66`). La puerta de plan del motor bloquea `async_queue` en planes existentes (§8.2). | **D3:** todos los planes con todas las capacidades; el costo lo limita la cuota. | PDF, imagen y texto libre en todos los planes. Las llamadas L usan `planGate: 'state_only'` (§8.2). |
| `classifyPageText` marca `text+image` toda página con 20–199 caracteres nativos o con < 60 % alfanumérico (`B/common/ai-ingest/documents/page-content.ts:11-28`), p. ej. la última página de una factura («Total a pagar: $1.250.000»). | **D20:** sin IA, todo archivo estructurado (Excel/CSV/PDF con texto nativo) se importa completo. | **E2 corre sobre toda página con texto nativo ≥ `MIN_HINT_TEXT_CHARS` = 20** (`page-content.ts:16`), sea `text` o `text+image`, y le da tabla gratis (`grid` o `raw`). **Trabajo L obligatorio = solo páginas `image`, fotos y texto libre sin delimitadores.** La IA sobre una página con texto nativo es la mejora opcional por página «Mejorar con IA» (7.6), sin consentimiento previo del run. |
| Compras desde factura quedaba en E2. | D10 pide «todos los módulos» (SP3). | **Entra en E1** (u4-07): la factura leída (E2 o L) crea proveedor, productos y costos con sus handlers y la **OC en borrador** (D18). |
| §3.3 permitía que L reestructure **celdas de hojas** («Camisa roja talla M») y el formateo era solo determinista. | **D19:** «asistencia de IA para dar formatos inteligentes». L sobre hojas no tiene app, estimado ni consentimiento. | L **no** toca hojas. El formateo asistido de D19 es la **pregunta K `format`** (7.7): K propone, para cada columna dudosa, una operación cerrada que se guarda como `layout_ops` y se aplica de forma determinista. Cobra al pool (D1, §8.2) y sin IA la misma operación se hace a mano (D20, 7.6). L solo lee PDF, fotos y texto libre. |
| Extractos, gastos y recibos dependían de la pregunta C1 (retirada). | D10 + D11: todos los módulos con «Importar» y PDF/fotos en E1. | Todos los `document_kind` tienen destino en E1: **`IMPORT_DEFERRED_KINDS` está vacía al cerrar E1.** El corte por tipo de E3 (regla 1) queda como mecanismo para un tipo futuro sin destino; mientras la lista esté vacía no corta nada. |

### 7.2 Pipeline del lector genérico

Etapa **2 · Extracción** del gateway (§3). `Extractor` devuelve `AsyncIterable<RawTableChunk>` (trozos ≤ 1.000 filas que el job escribe al staging uno a uno): clasificación, mapeo, vista previa y carga no distinguen el origen (R4, R7, D19).

**Regla de consentimiento.** La IA de lectura nunca corre sin una aceptación registrada, y el run solo pide aceptación si hay **trabajo L obligatorio** (páginas `image`, fotos, texto libre sin delimitadores). El carril rápido hace E0–E2 sin IA y sin renderizar; si hay trabajo L obligatorio, calcula su estimado (§8.3), lo guarda en `ai_consent.estimate` y deja el run en `needs_input/ai_consent` (o `ai_unavailable` si el tope mensual es 0). Si no lo hay —un PDF con texto nativo, aunque tenga páginas cortas `text+image`—, el run pasa directo a `ready` o `needs_input/decisions`, sin `ai_consent` y con `ai_usage` = 0, también con tope 0.

**Contrato de la lectura con IA** (u0-03 lo publica tal cual; prevalece sobre `UNITS-ODD2.json`):
- `ImportAiConsent` = `{ mode, ranges?, accepted_by, accepted_at, estimate, accepted_estimate, provider_note, resume_error? }` (§3.5; el número de pausa es `import_runs.ai_pause_seq`, §4.6 y §8.5.1). `available` y `percent_of_available` solo existen en la vista.
- El estimado llega dentro de `GET store/imports/:public_id` (`ImportRunView.ai_consent`); no hay endpoint `ai-estimate`.
- Aceptación: `POST store/imports/:public_id/ai-read { mode: 'all' | 'range' | 'skip', ranges?, at_reset?, revision }`. `all` y `range` abarcan **solo páginas y fuentes con trabajo L obligatorio**; una página con texto nativo nunca entra (se mejora con `pages/reread`, 7.6). `at_reset: true` (acción `read_at_reset`, §8.4) registra la aceptación y deja el run en pausa `ai_quota` con el job diferido a `resets_at` (§8.5.1); sin saldo y sin `at_reset`, `all`/`range` → 409 `IMPORT_AI_QUOTA_STILL_PAUSED`. Con `X-Vendix-Agent` → 409 `IMPORT_VEX_HANDOFF_REQUIRED` (marca `importer_only`, §10.3).
- La lectura llama a `extractWithUsage` (u1-02) lote por lote; nunca a `extract` ni a `extractBatches`.
- **Estado de lectura por fuente** (no por tabla: antes de L una foto o un escaneo no tiene tablas, y L devuelve N tablas por fuente): `import_sources.pages_total`, `pages_done`, `pages_pending INT[]`, `pages_failed_ai JSONB` y `ai_batches JSONB` (§4 los mueve desde `import_tables`). Las tablas que produce E3 son filas de `import_tables` con el mismo `source_id` y `table_key` con prefijo `ai-` (opaco, sin columna nueva).
- El estimador se calibra con `import_sources.ai_batches`; nunca lee `ai_engine_logs` (§8.3).

```
archivo PDF/imagen/texto libre
 → E0  Detección de bytes            (sheet/pdf/image + clase text nueva)
 → E1  Clasificación de páginas       (solo texto: modo por página, sin renderizar)
 → E2  Tablas deterministas (gratis)  (toda página con texto nativo ≥ 20 caracteres: grid o raw + encabezado clave: valor)
 → E2e Estimado y aceptación          (solo si hay trabajo L obligatorio)
 → E1r Render de lo aceptado          (solo páginas image y fotos de los rangos aceptados)
 → E2m Enmascarado por valor (D8)     (solo el TEXTO que va a E3; las imágenes no, D14)
 → E3  Lectura con IA (L)             (un lote a la vez; corte por tipo, por tope de gasto y cortacircuitos)
 → E3u Desenmascarado
 → E4  Validación post-extracción     (números, totales, DV, duplicados; celdas dudosas)
 → AsyncIterable<RawTableChunk> + DocumentHeader? → Normalización → Clasificación (misma cascada que una hoja, R12)
```

**u4-00** (dueña única de `B/common/ai-ingest/documents/document-pages.service.ts`; antes de u4-01 y u4-02). Agrega, sin cambiar los valores por defecto de los escáneres:
- (a) `readPdfTextItems(doc, { pageRange })`: ítems de texto con `str`, `x`, `y`, `width`, `height` por página (hoy `readPdf`, `:397`, solo concatena `str`).
- (b) `classifyPdfPages(doc)`: modo `text` / `text+image` / `image` con `classifyPageText` (usado en `:258,269`) **sin renderizar** (hoy `readPdf` renderiza toda página no `text`, `:255-258`).
- (c) `pageRange` y `maxPagesTotal` en `prepareForAi` (`:218`); hoy `readPdf` rechaza el PDF entero si `numPages > maxPages` (`:470`), acotado a `ABSOLUTE_MAX_PDF_PAGES = 50` (`:162,312`).
- (d) `openPdf(buffer)`: un solo `getDocument` por job que (a)–(c) reutilizan; hoy cada llamada carga el buffer con `disableRange: true` (`:455`).
- (e) `importMaxBytes`, techo propio del importador, sin tocar `ABSOLUTE_MAX_UPLOAD_BYTES = 25 MiB` (`:158,352`).
- Specs: `prepareForAi` sin opciones nuevas devuelve lo mismo que hoy para las fixtures de los escáneres; `classifyPdfPages` sobre 500 páginas no produce ninguna imagen.

| Paso | Qué hace | Reutiliza |
|---|---|---|
| **E0 Detección** | Por bytes y luego extensión: `sheet`, `pdf`, `image`; nunca el MIME del multipart. Clase nueva `text` (texto pegado y `.txt` sin delimitadores); con delimitadores (CSV/TSV pegado) va al extractor tabular. | `B/common/ai-ingest/ingest-file.detector.ts:10` (`IngestFileKind`), `:32-34` |
| **E1 Clasificación** | PDF → `classifyPdfPages`. El texto nativo de cada página va a `imports/<org>/<store>/<public_id>/pages/<source_id>-<n>.txt` para el visor. Foto → fuente de una página. Sin miniaturas antes de aceptar. | `document-pages.service.ts:67-81` (`AiDocumentPage`), `:255-285` |
| **E2 Tablas deterministas** (u4-01, costo 0) | Sobre **toda página `text` o `text+image`** (≥ 20 caracteres nativos). `PdfTextTableExtractor` agrupa los ítems por línea (Y) y columna (cortes de X recurrentes): (1) tabla rectangular de ≥ 2 columnas → `layout: 'grid'` con encabezado; (2) si no → `layout: 'raw'`: una fila por línea, columnas «Columna 1…N», celdas vacías de relleno. (3) `DocumentHeaderDetector` extrae, en todas las páginas del documento y fuera del bloque tabular, pares `clave: valor` de una lista cerrada (`NIT`/`N.I.T.`, `Fecha`/`Fecha de emisión`, `Total`/`Total a pagar`, `Factura`/`Factura electrónica de venta N.º`, `Proveedor`/`Razón social`) como `document_header: [{ key, value, row_ref }]`, editable; puede llevar datos personales y se purga con el staging (§4.4, D15). Todo con `extracted_by: 'pdf_text'`. Una página `text+image` lleva además la marca `has_image: true` en la vista (la UI ofrece «Mejorar con IA», 7.6). **Ninguna página con texto nativo entra en el estimado ni en `ai-read`.** | pdf.js vía `loadPdfJsModule` (`:298`); topes de texto `:169-170` |
| **E2e Estimado y aceptación** (u4-04) | Solo con trabajo L obligatorio. `ImportAiCostEstimator` estima páginas `image`, fotos (por tiras, §8.3) y texto libre, y lo guarda **una vez** en `ai_consent.estimate`, con desglose por fuente y página. `all`/`range` registran `accepted_estimate` = estimado **de lo aceptado** y encolan E3; `skip` deja esas páginas en `excluded` y el run sigue con lo de E2. Foto = fuente de una página (`from = to = 1`). Topes: `maxAiPagesPerRun` (PDF) y `maxAiImagesPerRun` (fotos) (7.4). Permiso `store:imports:use` y ser el autor (§11.1). Error 422 `IMPORT_AI_RANGE_INVALID` con `details: [{ source_id, reason: 'unknown_source' \| 'out_of_bounds' \| 'over_limit' \| 'not_ai_page' }]` (`not_ai_page` = rango sobre páginas con texto nativo). Vex no acepta: muestra el estimado guardado en `import_handoff` (§10.4). | Estimador de §8.3 |
| **E1r Render** | Páginas `image` aceptadas: `prepareForAi` con `pageRange` en rangos de ≤ 10 páginas (tope de 20 MiB de salida, `:159,340`); fotos: rotación EXIF, borde máx. 1536 px, JPEG y tiras si es alta (`planStrips`, `B/common/ai-ingest/images/image-prep.ts:89`). HEIC sin decodificador → fuente `failed`, motivo `heic_unsupported`, ofrece `manual_entry`, sin cobro. Antes del primer lote con imágenes, `assertVisionModelLinked('import_document_extract')` (`B/ai-engine/ai-engine.service.ts:731-748`; sin modelo → `AI_VISION_001`, fila «configuración» de abajo). Miniatura en `…/pages/<source_id>-<n>.jpg`. | `document-pages.service.ts:218-295`; `image-prep.ts:10,18-19,65` |
| **E2m Enmascarado** | Antes de enviar **texto** a E3 (texto libre y texto nativo de una página en «Mejorar con IA»): documentos, correos, teléfonos y nombres de persona → marcadores de la familia L (§3.4 regla 6). Segmento para la regla de nombres: cada línea partida por `,` `;` `\|` tab o ≥ 2 espacios. Numeración reiniciada por lote; el diccionario vive solo en la memoria del job y nunca va a `import_*`, logs, Redis ni S3. | `ValueMasker` de **u2-01** (`I/classify/masker.ts`); u4-02 solo lo consume |
| **E3 Lectura con IA** (u4-02) | Solo lo aceptado; **un lote a la vez**, lotes de 2 páginas (como `B/domains/store/customers/ai-import/customer-ingest.profile.ts:798`), empezando por el primer lote de cada fuente. Por lote: **(1) corte por tipo:** si el primer lote devuelve un `document_kind` de `IMPORT_DEFERRED_KINDS` (vacía en E1, 7.1), las páginas pendientes de esa fuente pasan a `excluded` (motivo `deferred`) y su tabla a `status='deferred'`; se cobra solo ese lote. **(2) Tope de gasto:** si `ai_usage.since_consent + estimado_del_lote > accepted_estimate.tokens_with_margin`, se detiene y vuelve a `needs_input/ai_consent` con un estimado nuevo solo de `pages_pending`, recalculado con el promedio por página **observado en este run** («Leímos 18 de 40 páginas»). **(3)** `AiPoolService.check`. **(4)** Registra el lote en `import_sources.ai_batches` `in_flight` y llama a `extractWithUsage` (§8.2), que suma llamada y reparación y pide no retención. **(5)** E3u. **(6)** Guarda el trozo, lote `saved` con su `usage`, saca las páginas de `pages_pending`. Lo leído sobrevive a `AI_POOL_001` y a una caída del job (lote `in_flight` huérfano, §8.2). `extractBatches` no sirve: ante `ai_failed` relanza (`B/common/ai-ingest/extraction/ai-extraction.service.ts:330-333`) y pierde lo acumulado (`:294-358`). | `ai-extraction.service.ts:227` (`extract`), `:73`, `:77-100`; `B/common/ai-ingest/extraction/lax-schema.ts` |
| **E3u Desenmascarado** | Marcadores → valores antes de E4; un marcador inventado o deformado queda como celda dudosa («El valor no se pudo recuperar»). | `ValueMasker` |
| **E4 Validación** (u4-03) | Números locales, fechas, **cuadre de totales** (líneas vs total impreso o del `document_header`; débito = crédito, §6), DV de NIT, filas repetidas por solape de tiras o páginas (hash de fila normalizada), columnas vacías. Celda dudosa → `confidence: 'low'` con motivo. | `B/common/ai-ingest/sheets/column-mapper.ts` |

**App y esquema de E3.** App `import_document_extract` (reservada en `W:I/ai/import-ai.constants.ts:22`, categoría `async_queue`, llamada con `planGate: 'state_only'`); u4-02 la siembra con un modelo de visión **vía OpenRouter**, prompt editable en superadmin y **`rate_limit: null`**. **Criterio del seed (u4-02), comprobado con llamadas reales en staging antes de abrir la función:** (1) el modelo tiene endpoints que aceptan `provider.data_collection = 'deny'`; (2) se prueba además `provider.zdr = true` (solo endpoints con retención cero): si hay endpoints, `providerPreferences` envía ambos y el literal de §3.4 regla 10 puede decir «sin retención»; si no, se envía solo `data_collection` y queda el literal prudente («pedimos al proveedor que no guarde las imágenes»). El resultado y la fecha se anotan en el runbook (§17) y se reprueba al cambiar de modelo. Esquema: `{ document_kind, document_header?: {clave: valor}[], tables: [{ title?, page, headers[], rows[][], uncertain_cells?: [fila, col][] }], warnings[] }`, `document_kind ∈ 'invoice' | 'delivery_note' | 'list' | 'statement' | 'bank_statement' | 'expense_receipt' | 'other'`. No conoce el destino (D10): con contexto de módulo el prompt lleva solo una pista con los `FieldSpec` del handler. **Privacidad del log:** el contenido va en `messages`; `variables` = `{ run_public_id, batch_index, page_range }`, porque el motor copia `variables` a `ai_engine_logs.input_preview` sin plazo (`ai-engine.service.ts:986`); el `validation_error` se recorta a código + ruta (u1-02, §3.4 regla 13).

**Fallos de un lote (u4-02).** Después de los reintentos del motor (`ai-engine.service.ts:859-930`), cada fallo tiene una regla y **ningún lote deja el run en `failed`**:

| Fallo | Origen | Qué pasa | ¿Cobra? |
|---|---|---|---|
| Proveedor sin respuesta (timeout, caída, crédito de plataforma) | `ai_failed` (`ai-extraction.service.ts:402-408`) | Lote `failed`, `reason: 'provider_error'`, páginas `failed_ai`; sigue con el siguiente. **Cortacircuitos:** con **2 lotes seguidos** `provider_error` en el run, todas las páginas pendientes pasan a `failed_ai` (`provider_error`) sin más llamadas y se emite la alerta de plataforma `import_ai_provider_down` (con `store_id` y `public_id`, sin datos de la página). `retry_pages` sigue disponible después. | No: el motor solo cobra respuestas exitosas (`ai-engine.service.ts:901-917`) |
| Respuesta inválida tras la reparación | `invalid` (`ai-extraction.service.ts:281-285`) | `failed`, `reason: 'invalid_output'`; sigue (no cuenta para el cortacircuitos) | Sí, las dos llamadas (`usage` del `AiExtractionError`, §8.2) |
| Límite de llamadas de la app | `AI_APP_004` (429): la clave es **global por app**, `ai:ratelimit:${app.key}` sin tienda (`ai-engine.service.ts:2965-2983`) | No debería ocurrir: el seed deja `rate_limit: null` (el motor no limita, `:2971`). El techo real ya existe: 1 lote en vuelo por run, 2 lectores por tienda (§8.4) y la concurrencia del carril IA (§3.2). Si superadmin configura un límite: un reintento a los 30 s; si vuelve a fallar, `failed`, `reason: 'rate_limited'`; sigue | No |
| Respuesta cortada | `truncated` (`:409-410`) | Lote de 2 páginas → dos de 1; foto con tiras → grupos de tiras (10 → 5 + 5…). Página o tira única aún cortada → se guardan las filas leídas con `confidence: 'low'` («La página tiene más filas de las que se pudieron leer») y la tabla ofrece «Escribir a mano» | Sí, cada llamada |
| Política de datos sin ruta | OpenRouter no tiene endpoint del modelo que acepte `data_collection: 'deny'` (respuesta de error de política; u4-02 fija el patrón exacto en staging) | **Configuración**, no `provider_error`: la fuente queda `failed` con la alerta de plataforma `import_ai_config_error`, no cuenta para el cortacircuitos, sin más llamadas; el resto del run sigue | No |
| App mal configurada | `AI_APP_001`/`AI_APP_003` (`ai-engine.service.ts:799-805`), `AI_VISION_001` (`:744-747`), `SUBSCRIPTION_005`/`006` sin `details.gate` | Igual que la fila anterior: fuente `failed` + `import_ai_config_error`; nunca `ai_unavailable` ni pausa (§8.5) | No |
| Pool agotado / estado de suscripción | `AI_POOL_001` / `details.gate = 'state'` | Pausa (§8.5) | No |
| **Cualquier otra excepción** (p. ej. `AI_CONFIG_001`, `AI_PROVIDER_002`) | — | Fila por defecto: fuente `failed` + `import_ai_config_error`; el resto del run sigue | Lo que el motor haya cobrado |

Las páginas `failed_ai` se derivan de los lotes `failed` y la vista las expone en `sources[].pages_failed_ai: [{ page, code }]` (§3.5). Mientras una fuente con tablas incluidas las tenga, `can_confirm = false` y el run ofrece `retry_pages` y `exclude_pages` (7.6).

**Specs por unidad (E0–E4):**
- **u4-01:** lista de precios a 3 columnas → `grid` con sus encabezados; **con tope 0, una factura PDF con texto nativo y líneas irregulares → tabla `raw` + `document_header` con NIT, fecha y total → `ready`/`decisions` sin `ai_consent` ni `ai_unavailable` → tras mapear en Revisar, OC en borrador sin teclear valores y `ai_usage` = 0**; **factura nativa de 2 páginas cuya 2.ª tiene 80 caracteres (`text+image`), con tope 0 → `ready`, `document_header.Total` leído de la 2.ª página, `has_image: true` en esa página y `ai_usage = 0`**; una página de texto corrido → tabla `raw` de una columna, nunca descartada.
- **u4-04:** **PDF solo con texto nativo (`text` y `text+image`) → `ready`/`decisions` sin `ai_consent` y `ai_usage = 0`**; **PDF mixto (págs. 1–3 `image`, 4–10 con texto) con `read_all` → `accepted_estimate` = estimado de las págs. 1–3 y las tablas 4–10 siguen con `extracted_by: 'pdf_text'`**; `range` sobre la pág. 5 → 422 `not_ai_page`; sin `ai_consent` no se encola E3 y el pool no cambia; `skip` → 0 tokens y tablas E2 intactas; dos PDF con rangos distintos se leen cada uno en su rango; rango 1–10 de 40 → `accepted_estimate` de esas 10; fuente inexistente → 422 con su `source_id`.
- **u4-02:** nunca hay dos lotes en vuelo; con `accepted_estimate` de 2 lotes y el 2.º por encima del tope restante → se detiene en `ai_consent` sin pedirlo, con estimado recalculado con el promedio observado; tras reaceptar, `since_consent` = 0; llamadas K después de aceptar no cambian `since_consent`; con `IMPORT_DEFERRED_KINDS = ['bank_statement']` en el test, PDF de 40 páginas cuyo primer lote es `bank_statement` → 38 páginas `excluded` sin llamada; dos lotes con `usage` simulado (uno con reparación) → `ai_usage.llm_tokens` = suma exacta; veredicto inválido con un NIT → `validation_error` sin el NIT; ningún documento, correo, teléfono ni nombre de la fixture aparece en la carga útil de E3; «Arroz Diana 500 g, Juan Pérez» sale con ambos segmentos enmascarados y vuelve idéntica tras E3u; un mismo NIT en dos lotes se restaura bien en ambos; lote 2 de 3 inválido → lotes 1 y 3 guardados, págs. 3–4 `failed_ai`, `can_confirm = false`, `llm_tokens` = suma de las cuatro llamadas = lo cobrado; el mismo caso con timeout → dos cobros y `provider_error`; **PDF de 20 lotes con el proveedor caído → 2 llamadas (más los reintentos del motor), las 36 páginas restantes `failed_ai` sin llamada y una alerta**; **error de política de datos simulado → fuente `failed`, alerta `import_ai_config_error`, sin cortacircuitos**; **excepción desconocida → fuente `failed`, el run sigue**; **dos tiendas leyendo a la vez con el seed → ninguna recibe `AI_APP_004`**; tras salir de `applying` no queda ningún objeto bajo `…/pages/`.

**Texto libre.** Tope `IMPORT_LIMITS.freeTextMaxChars = 200.000` caracteres por run y lotes de `freeTextBatchChars = 8.000` cortados en salto de línea, con el bucle de E3 (constantes de u0-03). Pasado el tope, la tarjeta pide subirlo como archivo o dividirlo. Sin IA (tope 0 o `skip`), se ofrece como tabla cruda de una columna para partir en Revisar (7.6).

**Documento vs lista.** Una factura o remisión llega como `document_header` + líneas, venga de E2 o de L; el gateway las presenta como dos tablas relacionadas (encabezado → líneas) y la cascada decide el destino (§5). Una lista llega sin encabezado.

**Procedencia (sin nombre de archivo, D5/D15).** `row_ref` **opaco**: `<source_id>:p<página>:f<fila>` en documentos y `<source_id>:p1:t<tira>:f<fila>` en fotos (hojas: §4). El texto legible («factura.pdf · pág. 3 · fila 12») lo arma la UI con `import_sources.file_name` y el `row_ref`. Cada lote guarda `{ pages, mode, estimate, tokens_in, tokens_out, calls, dedup_id, status, reason?, accepted_by?, accepted_at? }` en `import_sources.ai_batches`, con `mode ∈ 'image' | 'strip' | 'free_text' | 'reread'`, `status ∈ 'in_flight' | 'saved' | 'failed' | 'excluded'` y `dedup_id = import:<public_id>:<source_id>:<lote>:<intento>` (§8.2; no es id de BullMQ); ningún campo guarda valores de la página.

### 7.3 Costo por página (estimación a calibrar; el repo no mide tokens por página hoy)

Fórmula única; §8.3 la usa tal cual.

| Modo | Entrada | Salida | Total típico |
|---|---|---|---|
| E2 determinista (`grid` o `raw`), páginas `text` y `text+image` | 0 | 0 | **0** |
| «Mejorar con IA» de una página `text` (7.6) | 1,5–3 k + 0,6 k (esquema e instrucciones) | 0,5–2 k | ≈ 3 k |
| «Mejorar con IA» de una página `text+image` | texto + imagen | 0,5–2 k | ≈ 6 k |
| `image` (escaneado) o **cada tira** de una foto | 1,5–2,5 k (1536 px) + 0,6 k | 0,5–2 k | ≈ 4,5 k |
| Texto libre (por lote) | caracteres/4 + 0,6 k | 1,2 × (caracteres/4) | ≈ 2,2 × caracteres/4 + 0,6 k |

Una foto cuesta `tiras × 4,5 k` (1 tira si no es alta). Referencias del pool (`B/domains/store/subscriptions/types/ai-pool.ts:53-62`): Esencial 50 M tokens/mes, semana = 35 %, ventana de 5 h = 10 % (5 M). Un PDF escaneado de 50 páginas ≈ 225 k tokens ≈ 0,45 % del mes Esencial, 1,3 % de la semana y 4,5 % de la ventana de 5 h. La calibración sale de `ai_batches` (§8.3); esta tabla es el respaldo sin historial.

### 7.4 Límites (D6 y técnicos; no comerciales, por D3)

Mismos valores y nombres que §12.1; fuente única `IMPORT_LIMITS` (u0-03).

| Límite | Valor | Motivo |
|---|---|---|
| Tamaño de PDF | **50 MB** (`maxBytesByFormat.pdf`) | Vía `importMaxBytes` (u4-00). F0 aceptaba 120 MB (`W:…/import-decisions.ts:133-136`), pero la preparación topa en 25 MiB de entrada y 20 MiB de salida (`document-pages.service.ts:158-159,340,352`). Subirlo se mide en u5-15. |
| Páginas por PDF | 500 (`maxPagesTotal`) | E1 solo clasifica por texto; las de E2 no gastan IA. |
| Páginas de PDF leídas con IA por run | 50 (`maxAiPagesPerRun`; F0 `maxAiPdfPagesPerRun`, se renombra) | Igual a `ABSOLUTE_MAX_PDF_PAGES` (`:162`). Con más, la tarjeta obliga a elegir rangos. |
| Imágenes leídas con IA por run | 20, cada una hasta 10 tiras (`maxAiImagesPerRun`) | `image-prep.ts:19` (`MAX_IMAGE_STRIPS`) |
| Imagen | 15 MB, máx. 40 Mpx | `image-prep.ts:12` (`AI_IMAGE_MAX_INPUT_PIXELS`) |
| Texto libre a L | 200.000 caracteres por run, lotes ≤ 8.000 | 7.2 |
| Filas obtenidas de documentos | Cuentan contra las 50.000 filas por run (D6). Al cerrar E3 (y cada relectura) el run **recuenta**; si pasa el tope, abre la decisión `row_limit` (§12.1) antes de `ready`. «Dividir» espera a que L termine | 50 págs × ~60 filas ≈ 3.000 |
| Lotes de IA en vuelo por run | **1** | Tope de gasto lote a lote (E3 regla 2) |
| Tiempo | **≈ 20 min para 50 páginas escaneadas** (25 lotes; valor provisional único con §3.2 y §12.1, que u5-15 mide) | Dimensiona el plazo del job (encadena a los 15 min, §3.2) |

### 7.5 Precisión esperada y cómo se mide

No hay medición en el repo; son **objetivos** que se fijan con un set dorado antes de abrir la función (E-06, u4-01). **Toda tabla con origen L exige la revisión** (7.6); las de E2 solo las celdas marcadas.

| Entrada | Objetivo por celda | Política |
|---|---|---|
| PDF con texto nativo, `grid` (E2) | ≥ 99 % | Revisar celdas marcadas |
| PDF con texto nativo, `raw` (E2) | Valores = texto del PDF; la estructura la fija la persona | Mapeo en Revisar |
| Página con texto nativo mejorada con IA | ≥ 98 % | `ai_review_ack` |
| Escaneo limpio / foto impresa nítida | ≥ 95 % / ≥ 90 % | `ai_review_ack` |
| Manuscrito | ≥ 75 % (orientativo) | `ai_review_ack` + aviso «Letra a mano: revisa fila por fila» |
| Encabezado `clave: valor` (E2) | Recall ≥ 90 % de NIT, fecha y total, también en páginas `text+image` | Lo no detectado se asigna a mano (7.6) |
| Totales de documento | — | Sin cuadre, la tabla no se confirma sin resolver o aceptar la diferencia (E4) |

Set dorado: 30 documentos reales anonimizados (listas de precios, facturas con texto nativo —con y sin última página corta— y escaneadas, cuadernos, exportaciones de otros sistemas, catálogos a dos columnas, extractos y recibos). Métricas: exactitud por celda y recall de errores marcados ≥ 80 %. Se reejecuta al cambiar el modelo o el prompt de `import_document_extract` o las reglas de E2.

### 7.6 Corrección de lo leído y entrada a mano (comportamiento y contratos)

La composición visual es de §14 (Revisar, u5-03). Todas las operaciones exigen `revision` (vieja → 409 `IMPORT_RUN_REVISION_CONFLICT`) y el run en `ready` o `needs_input(decisions|ai_consent|ai_quota|ai_unavailable)`. Todas las rutas mutantes de esta sección llevan la marca `importer_only` (§10.3): con `X-Vendix-Agent` → 409 `IMPORT_VEX_HANDOFF_REQUIRED`.

- **Visor de la página** (u4-06; contrato único con §11.2): `GET store/imports/:public_id/sources/:source_id/pages/:n` → `{ image_url?, text?, text_truncated? }`. La imagen es una URL firmada de 5 min (patrón de `VexiAttachmentsService.signedUrl`, `B/domains/store/vexi/vexi-attachments.service.ts:394`); el texto nativo va **en el cuerpo**, leído por el servidor y topado a 20.000 caracteres, sin URL `.txt` (fila resaltada por coincidencia). Las páginas no aceptadas se renderizan a pedido mientras exista el original. Sin cajas: los modelos no dan coordenadas fiables. Predicados explícitos de tienda (§4.5); autor o `store:imports:read` (§11.1). Otra tienda, inexistente o tras el borrado D5 → 404 `IMPORT_RUN_NOT_FOUND`. Specs: tienda B pide una página de A → 404; sin `read` y no autor → 403; la respuesta trae `text` y ninguna URL `.txt`.
- **Ajustar una tabla** (D20; u2-04, sin IA): `PATCH …/tables/:table_id/layout { revision, ops[] }`, ops cerradas:
  - `{ op: 'split', col, separator }` en **cualquier** tabla (hoja, `grid`, `raw`, L, manual): `separator` ∈ `;`, `|`, tab, ≥ 2 espacios o `{ text: '<literal de 1–10 caracteres>' }` (p. ej. `' talla '` parte «Camisa roja talla M» en «Camisa roja» | «M»).
  - `{ op: 'parse', col, date_order?, decimal?, unit? }` en cualquier tabla (la misma que sugiere K `format`, 7.7).
  - `{ op: 'header_row', row_ref }`, `{ op: 'merge', cols: [i, j] }`, `{ op: 'drop_rows', row_refs[] }` solo en tablas `raw` o de texto libre.
  - Se guardan en `import_tables.layout_ops` (solo índices, `row_ref` y separadores) y se aplican en orden antes del mapeo; sube `revision`. Error 422 `IMPORT_TABLE_LAYOUT_INVALID` con `details: [{ index, reason: 'column_out_of_range' | 'not_contiguous' | 'unknown_row' | 'grid_table' }]` (`grid_table` = op de estructura sobre una tabla que no es `raw`).
  - Specs: `raw` de 5 columnas → `header_row` + `merge [1,2]` → 4 columnas con encabezados; `split` por `;` → N columnas; hoja con «Camisa roja talla M» → `split` por `' talla '` → 2 columnas mapeables a nombre y variante; `merge` sobre una hoja → 422 `grid_table`.
- **Asignar el encabezado del documento** (u2-04): `PATCH …/tables/:table_id/header { revision, fields: { <campo>: { value } | { header_key } } }`; se valida como cualquier celda. Spec: NIT detectado + fecha escrita → la vista previa de la OC muestra ambos.
- **Celdas dudosas:** `confidence: 'low'` con motivo («El modelo no estaba seguro», «No cuadra con el total impreso: 1.250.000 vs 1.205.000», «El valor no se pudo recuperar»); filtro «Solo filas con dudas».
- **Volver a leer páginas** (u4-06): **una sola ruta para una o muchas páginas**, `POST store/imports/:public_id/pages/reread { revision, confirm_replace, pages?: [{ source_id, n }], selector?: 'failed_ai' | 'improvable' }` (exactamente uno de `pages` o `selector`; `improvable` = páginas con texto nativo aún no leídas con IA ni escritas a mano; máx. `maxAiPagesPerRun` páginas por llamada). Run en `ready` o `needs_input(decisions)` y original guardado; si no, 409 `IMPORT_RUN_STATE_CONFLICT`. Página `excluded` o fuera de la fuente → 422 `IMPORT_AI_RANGE_INVALID` (`not_rereadable` / `out_of_bounds` / `over_limit`).
  - **En seco** (sin `confirm_replace`), sin gastar: `{ pages: [{ source_id, n, mode }], pages_left, estimate, rows_replaced, edits_lost, provider_note }`. `edits_lost` = celdas editadas, filas excluidas y arreglos de tabla que la nueva no hereda: los hechos a mano y los sugeridos que cambian columnas o filas (`split`, `header_row`, `merge`, `drop_rows`); un `parse` sugerido sigue a su columna por nombre. En una tabla cuyas columnas no traían nombre («Columna 1…N») suma también las columnas que la persona asignó y, si no es la única que se carga en su página, el módulo que eligió (o haberla dejado fuera); `pages_left` = páginas del `selector` que no caben en esta llamada. **`provider_note` lo compone el servidor** con la regla de §3.4 r10 aplicada a las páginas pedidas: no es `null` si alguna va con imagen (`image`, foto o `text+image`); `null` si todas son `text`. La UI muestra **un** modal con un estimado para todo el lote y pinta la nota tal cual (D14).
  - **Con `confirm_replace: true`:** registra un lote `mode: 'reread'` en `import_sources.ai_batches` con `estimate`, `accepted_by` y `accepted_at` (vale aunque el run no tenga `ai_consent`), sin tocar la aceptación original (tope = mini-estimado × 1,2; no suma a `since_consent`). Las páginas pasan a `rereading` (`can_confirm = false`) y el job lee en lotes de 2 con el bucle de E3 y reemplaza solo las filas de esas páginas con tablas `ai-`. Cada tabla nueva hereda destino, movimiento, estado y tarjetas de la vieja **con sus mismas columnas**, nunca por posición. Si en la página se carga una sola tabla, sus columnas no traían nombre y la lectura trae una sola tabla, esta hereda módulo y movimiento, no las columnas. Sin coincidencia clara queda viva y con la tarjeta `target` abierta. Una página que no se pudo releer conserva sus filas y sale en `sources[].pages_reread_failed: [{ page, code }]` (no bloquea). Una página que no tenía tablas (falló la primera vez) toma el módulo de las tablas del mismo archivo con sus mismas columnas solo si todas ellas cargan al mismo módulo; si no, pregunta. La relectura nunca deja el run en `failed`.
  - **Si nadie puede terminarla** (worker muerto, reintentos agotados, job que no se pudo aplazar, entregar ni encolar): `ImportRereadRescueService`, desde las redes del carril IA y desde el barrido, sin mirar `ai_consent`. Con un job vivo o BullMQ sin responder no decide. Cierra los lotes `reread` abiertos como `failed`, descarta las tablas nuevas a medio escribir (`staged_from`), devuelve las `rereading` a su estado y deja el run en `ready` o `needs_input(decisions)`; no llama a la IA ni vuelve a analizar. Una llamada ya pedida y sin respuesta suma su estimado al total, no a `since_consent`; en un lote partido cada llamada cuenta una vez. Si una tabla no se pudo validar ni preguntar, el run sigue en `analyzing` y el barrido siguiente lo termina. Las filas de un lote cambian en una sola transacción: se ven las de antes o las nuevas. `ai_usage.reread` guarda la aceptación, la revisión y el estado previo de las tablas.
  - **Una página escrita a mano está resuelta** mientras su tabla se cargue: no frena «Cargar», no sale en `pages_failed_ai` de la vista y no se vuelve a leer (ni con `selector` ni con `pages`). Se calcula con la tabla manual: si se deja fuera, la página vuelve a contar como fallida.
  - Es el **único** camino para `retry_pages` (`selector: 'failed_ai'`, `rows_replaced: 0`), y **«Mejorar con IA»** (una página o `selector: 'improvable'`). Sin saldo → 409 `IMPORT_AI_QUOTA_STILL_PAUSED` con `resets_at`; tope 0 → la acción no está en `available_actions`.
  - Specs: 3 ediciones en la página → `edits_lost: 3` y solo cambian sus filas; la aceptación original queda igual; `confirm` durante `rereading` → 409; 36 páginas `failed_ai` → una llamada en seco con un estimado y una con `confirm_replace`; **página `text+image` de un PDF sin `ai_consent` → `provider_note` con la nota de imágenes; página `text` → `provider_note: null`**; «Mejorar con IA» sobre una página `raw` sin `ai_consent` → lote `reread` registrado y la tabla pasa a origen L.
- **Excluir páginas** (u2-04; `exclude_pages`): `POST …/sources/:source_id/pages/exclude { revision, pages[] }`: sus filas salen, sus lotes `failed` pasan a `excluded`. Fuera de la fuente → 422 `IMPORT_AI_RANGE_INVALID` (`out_of_bounds`).
- **Escribir a mano** (D20; u2-04; salida de `ai_unavailable`, `ai_quota` y de una página sin leer):
  - `POST …/tables { target_key, movement: MovementKind | null, source_id?, page?, revision }` crea una tabla `extracted_by: 'manual'` con los campos obligatorios del `FieldSpec` del destino, sin filas; `target_key` obligatorio (sin él → 422). Con `source_id` y `page` queda ligada a esa página («factura.jpg · pág. 1 · a mano») y la página sale del carril L.
  - `POST …/tables/:table_id/rows { revision, count? }` agrega filas vacías a cualquier tabla; `DELETE …/rows/:row_ref` solo en tablas `manual` (en las demás se excluye). Las celdas se editan con la API de u2-04.
  - Nunca exige `ai_review_ack` y cuenta como origen `manual` para D7 (§10.3). Spec: tope 0, una foto → tabla manual de Productos → 2 filas → `ready` con 2 registros y `ai_usage` = 0.
- **Confirmación de revisión:** toda tabla con origen L exige `app-ai-review-ack` (`F/shared/components/ai-review-ack/ai-review-ack.component.ts:152`). La primaria **sigue habilitada**: si falta el check, el padre llama a `requestAttention()` (`:225`, patrón documentado en `:27,50`) y no envía. El servidor también: `POST …/confirm` sin `ai_review_ack: true` → 422 `IMPORT_RUN_AI_REVIEW_REQUIRED` (§13.5); con `X-Vendix-Agent` y `ai_review_ack` → 409 `IMPORT_VEX_HANDOFF_REQUIRED` (§10.3).
- **Origen por tabla, sin columna nueva:** `is_manual` → `manual`; `table_key` con prefijo `ai-` (creada por E3 o por una relectura) → `ai` (L); fuente `pdf` o `text` sin ese prefijo → `pdf_text`; si no → `sheet`. `ImportRunView.tables[]` expone `extracted_by: 'sheet' | 'pdf_text' | 'ai' | 'manual'` y `layout: 'grid' | 'raw' | null`.
- **Privacidad (D14):** fuente única en §3.4 regla 10. El servidor compone **todo** `provider_note`: el de `ai_consent` (u4-04; no `null` si lo aceptable incluye una página `image` o una foto) y el de la relectura en seco (u4-06, arriba). Con el bloqueo de superadmin (u4-02, §8.2) la app siempre usa OpenRouter. La UI lo pinta tal cual y nunca pone uno de respaldo. Spec de u4-04: PDF solo con texto nativo → sin `ai_consent` (y sin nota); con una página escaneada → la nota de §3.4 regla 10.

### 7.7 Formateo asistido por IA: la pregunta K `format` (D19, D1, D20)

- **Qué es.** En la **misma llamada K** de su tabla (no suma llamadas; techo de 20 llamadas K por run de §3.3), K recibe además las columnas que el normalizador determinista marcó dudosas (fechas ambiguas `03/04/2025`, separador decimal mixto, unidades embebidas `500 g`, celdas compuestas) y responde por columna una **opción cerrada**: `date_order: 'dmy' | 'mdy' | 'ymd'`, `decimal: ',' | '.'`, `unit: { strip: '<sufijo>', field }` o `split: { separator }` con el mismo dominio de separadores de 7.6. Va sobre la muestra **enmascarada** (D8, §3.4). Nunca devuelve valores: solo la operación.
- **Cómo se aplica.** Cada respuesta se guarda como op en `import_tables.layout_ops` con `suggested_by: 'classifier'` (las de `date_order`/`decimal`/`unit` como ops nuevas `{ op: 'parse', col, date_order?, decimal?, unit? }`, que u2-04 acepta igual que las de 7.6) y la vista previa la aplica de forma determinista. La persona la ve como sugerencia de bajo impacto en Revisar («La IA partió “Camisa roja talla M” en nombre y talla») y la deshace o cambia con `PATCH …/layout`. Una op de K sobre una columna que alimenta stock o contabilidad nace `open` (§3.3: K nunca decide ahí).
- **La presentación no es una duda (u5-54).** En la columna que nombra el producto («Café molido 500 g», «Gaseosa 1,5 L») la unidad es parte del nombre: queda como viene y no se pregunta. Vale solo si el encabezado no dice nada más que ese nombre; en las de cantidad, contenido, peso o presentación, y en «Stock producto» o «Largo del producto», se sigue preguntando.
- **Cobro y sin IA.** Sus tokens van dentro de la llamada K y se cobran al pool como cualquier K (§8.2, dueña u2-02). Con tope 0, pool pausado o `platform_unavailable`, K no se llama y la columna queda marcada «Formato dudoso»; la persona aplica la misma op a mano (`split`/`parse`, D20).
- **Dueñas:** u2-01 (carga útil con las columnas dudosas), u2-02 (pregunta y respuesta en la cascada), u2-04 (op `parse` y `suggested_by`).
- **Specs:** «Camisa roja talla M» con K → `split ' talla '` sugerido → 2 columnas mapeables a nombre y variante; con tope 0 → sin llamada, columna «Formato dudoso» y la misma op a mano da el mismo resultado; fechas `03/04/2025` con K `dmy` → 3 de abril; la carga útil K no contiene ningún valor de la fixture de nombres y NIT; una tabla con 3 columnas dudosas hace 1 llamada K, no 4.

## 8. Cobro de IA contra la cuota de la tienda (cubre D1, D3, D14, D19, D20, R6, R13 · S6, S10, S11, S24)

Citas verificadas contra `origin/develop` `13e1ef800`; abreviaturas de la cabecera (en esta sección `F/` = `FA/`). Los textos que ve la persona y las etiquetas de cada acción son de §14.9; aquí van los datos, las reglas y los ids de acción.

### 8.1 Regla única

**Toda** llamada de IA del importador —clasificador K y lector L— descuenta tokens reales del **pool de IA de la tienda**, sin diferencias por plan (D1 + D3).

| Pieza | F0 (respuestas recomendadas) | v2 (respuestas reales) | Acción sobre F0 |
|---|---|---|---|
| Clasificador K | Gratis para la tienda, tope diario 200 llamadas por tienda (`IMPORT_CLASSIFIER_DAILY_CALLS_PER_STORE_DEFAULT`, `W:I/contracts/import-decisions.ts:34`) y techo global mensual (`W:I/ai/import-classifier-quota.service.ts:16-30`) | Descuenta del pool (D1) | **Ajustar:** `IMPORT_AI_QUOTA_CHARGED_DECIDERS = ['classifier','llm']`. u0-03 **elimina** la constante del tope diario y u1-02 su uso (contra D3). El techo global mensual queda **solo como alerta** de plataforma, sin corte. Solo si el proveedor de K falla o rechaza por límite de la cuenta de plataforma, la cascada pasa esas tablas a **U** con `decided_by: 'user'` y motivo `platform_unavailable`, sin tocar el saldo de la tienda. |
| Capacidades por plan | PDF/imagen y K/L solo en planes con IA (`W:I/ai/import-plan-capabilities.ts:21-79`; `IMPORT_AI_PLAN_FEATURE`, `W:I/ai/import-ai.constants.ts:67`) | Todas en todos los planes (D3) | **Ajustar:** un solo nivel; desaparecen `ai_included` e `IMPORT_AI_PLAN_FEATURE`. La vista expone dos datos sin solaparse: `ai_plan_enabled` (¿el plan tiene tope mensual > 0?) y `ai_consent.available_state` (`ok` · `exhausted` · `unknown`, 8.3). |
| Puerta de plan del motor para L | F0 asumió que `async_queue` pasa en todos los planes | **Falso** (8.2) | **Nuevo:** `planGate: 'state_only'` para las apps de `IMPORT_STATE_ONLY_APPS`. |
| Tokens por lote | F0 no los medía | Necesarios para el tope de gasto, `ai_usage` y el estimador | **Nuevo:** `extractWithUsage` (8.2). |
| Extracción L | `async_queue`, `quotaKey` por run | Igual en el pool, sin unidades de plan | **Conservar** `quotaKey`; dejar de contar unidades `async_queue`. |

### 8.2 Mecánica sobre el motor actual (sin cambiar el pool compartido)

**Por qué hace falta `planGate: 'state_only'`.** `async_queue` **no** pasa la puerta de plan en todos los planes:
1. `AI_ENGINE_PLAN_DEFAULTS` solo se aplica al **crear** un plan (`B/domains/store/subscriptions/services/ai-engine-plan-defaults.ts:1-15`, usado en `B/domains/superadmin/subscriptions/services/plans.service.ts:381`).
2. En el modo por defecto (`shadow`) decide el JSON `ai_feature_flags` del plan (`B/domains/store/subscriptions/services/subscription-access.service.ts:352-365`).
3. El seed de prod deja Starter con `async_queue.enabled=false` (`apps/backend/prisma/seeds/subscription-plans-production.seed.ts:106-110`) y Pro con `monthly_jobs_cap: 1000` (`:168-172`, `degradation: 'warn'`).
4. La puerta se aplica por defecto (`STORE_GATE_ENFORCE` ≠ `'false'`, `B/domains/store/subscriptions/config/subscription-gate.config.ts:30-35`).

Sin el cambio, en Starter cada lectura L lanza `SUBSCRIPTION_005` (403, `B/common/errors/error-codes.ts:6976-6980`). En Pro, `canUseAIFeature` devuelve `block` con `SUBSCRIPTION_006` al agotar la cuota sin mirar `degradation` (`subscription-access.service.ts:399-408,418-428`), así que desde el job 1.001 del mes se cortaría también. Ambos contradicen D3.

| Paso | Regla | Evidencia |
|---|---|---|
| **Puerta de plan `state_only`** | Opción nueva `planGate?: 'full' \| 'state_only'` en `AIRequestOptions` (`B/ai-engine/interfaces/ai-provider.interface.ts:43-92`). u1-02 la agrega a `ExtractOptions` (`B/common/ai-ingest/extraction/ai-extraction.service.ts:77-100`) y la pasa de `extract`/`extractWithUsage` a `call` (`:369`) y de ahí a `aiEngine.run`; sin el campo, el objeto de opciones queda idéntico al de hoy. En `runSubscriptionGate` (`B/ai-engine/ai-engine.service.ts:3010-3016`), con `state_only` el motor **no** llama a `runPlanGate` (`:3014`, definida en `:3031`); exige solo el estado con `SubscriptionAccessService.canUseModule(storeId, 'imports')` (`subscription-access.service.ts:476-529`, misma política que `StoreOperationsGuard`; la gracia queda en aviso). **Error de estado:** si `canUseModule` devuelve `mode: 'block'` con enforce, el motor lanza como `runPlanGate` (`ai-engine.service.ts:3092-3101`): `VendixHttpException(ErrorCodes[result.reason] ?? ErrorCodes.SUBSCRIPTION_004, undefined, { gate: 'state', subscription_state, plan_id, has_record })`; `details.gate = 'state'` es lo que u4-05 usa para pasar a `needs_input/subscription_state` (8.5). `runAiPoolGate` (`:3015`, definida en `:3024`) no cambia. **Lista cerrada:** `state_only` solo se honra para las apps de `IMPORT_STATE_ONLY_APPS` (hoy `['import_document_extract']`); para otra app se ignora, se aplica la puerta completa y se registra `AI_GATE_STATE_ONLY_REJECTED`. | `ai-engine.service.ts:808` (llamada a la puerta en `run`) |
| **Tokens por llamada** | `extract<T>()` devuelve solo `T` y descarta el `usage` de la llamada y de la reparación (`ai-extraction.service.ts:227-286`); el `callId` del motor es interno (`ai-engine.service.ts:787`). u1-02 agrega `extractWithUsage<T>(opts): Promise<{ data: T; usage: { promptTokens, completionTokens, totalTokens, calls } }>` que suma la llamada y la reparación (campos de `AIResponse.usage`, `ai-provider.interface.ts:156-169`). Si falla, lanza `AiExtractionError` con `usage` = lo acumulado (p. ej. las dos llamadas de un `invalid`), que hoy se pierde porque el error solo lleva `second.response` (`:281-285`). Para las apps de `IMPORT_STATE_ONLY_APPS`, el `logContext.validate` que pasa a `call` devuelve un veredicto recortado a código + ruta del esquema, sin el valor rechazado (§7.2 E3). `extract` queda igual para los escáneres. Leer el pool antes y después no sirve: Vex y Vexi gastan del mismo pool a la vez. | `ai-extraction.service.ts:227-286,369-400` |
| **No retención pedida (D14)** | Regla y literales: §3.4 regla 10 (fuente única). Implementación (u1-02): opción solo de servidor `providerPreferences?: Record<string, unknown>` en `AIRequestOptions` y `ExtractOptions`. `openai-compatible.provider.ts` la serializa como `provider` en `chat()` y `chatStream()` (`:110,1118`) **solo si viene en la llamada y `isOpenRouterConfig()`** (método privado del proveedor, `:2343`, ya usado en `:72,578,717`); con otro proveedor la omite, porque un endpoint compatible directo podría rechazar el campo y romper toda lectura L. Hoy el cuerpo de `chat()` no envía `provider`; `settings.provider_preferences` solo lo usan video, imagen y rerank (`:417-421,481-484,776-779`) y no se reutiliza. u4-02 la envía como `{ data_collection: 'deny' }` (más `zdr: true` si la prueba de staging de §7.2 encontró endpoints) para `import_document_extract`; si OpenRouter no encuentra endpoint que la cumpla, es error de **configuración** (§7.2 «Fallos de un lote»), no `provider_error`. **Bloqueo en superadmin (dueña u4-02, alcance solo `import_document_extract`):** u1-02 extrae la condición de `isOpenRouterConfig` a una función exportada del mismo archivo, `isOpenRouterProviderConfig({ provider, base_url })`, sin cambiar el método. `AIEngineAppsService.create`/`update` (`B/domains/superadmin/ai-engine/ai-engine-apps.service.ts:101,281`; validan `config_id` en `:113,302`) rechazan con 422 `AI_APP_RETENTION_PROVIDER_REQUIRED` («Esta app solo puede usar OpenRouter: es la única configuración que pide no retener las imágenes») guardar `import_document_extract` con `config_id` o `fallback_config_id` que no sea OpenRouter; `update` de una configuración (`B/domains/superadmin/ai-engine/ai-engine.service.ts:177`) ligada a esa app rechaza el mismo cambio. El servidor fija `ai_consent.provider_note` con el literal de §3.4 regla 10 (`null` si lo aceptable no incluye páginas `image` ni fotos); la UI nunca lo redacta (§7.6). Specs de u4-02: guardar `import_document_extract` con una configuración no OpenRouter → 422 y nada cambia; otra app con esa configuración → se guarda como hoy. | `B/ai-engine/providers/openai-compatible.provider.ts` |
| Unidades de plan | Con `state_only`, `consumeSubscriptionQuota` (`:901` en `run`; rama `async_queue` `:3166`) **no** cuenta unidades; solo suma tokens al pool (`consumeAiPool`, `:3200`). Un Pro con 1.000 jobs no se agota por importar. | `ai-engine.service.ts:3109-3218` |
| Tokens L al pool | El motor los suma tras cada **respuesta exitosa** con `callId = randomUUID()` nuevo por llamada (`:787`, `:901-917`), deduplicado por `<base>:<callId>:pool` (`:3213`). Así se cobra cada llamada que respondió, también la de un reintento; una llamada sin respuesta (`ai_failed`) no se cobra. `quotaKey` (`import:<public_id>`) solo deduplica unidades de plan, que con `state_only` no se cuentan. **`ai_usage` registra cada intento, no cada lote:** el `dedup_id` lleva el número de intento del job, así que un reintento suma su propia entrada. `dedup_id` solo evita **volver a pedir** un lote `saved`. **Lote huérfano:** si el job cae entre la llamada y el guardado, el lote queda `in_flight` (§7.2 E3 paso 4); al reanudar, su estimado se suma a `ai_usage.since_consent` y a `estimated_tokens` (`has_estimates = true`) antes de volver a pedirlo con el intento siguiente, así el tope de gasto no se queda corto. Si el barrido pide otra vez el permiso, borra en la misma transacción las filas que ese lote alcanzó a escribir (`staged_from`): «Seguir sin IA» o un rango nunca cargan media página. | `ai-engine.service.ts:787,901-917,3200-3218`; `ai-extraction.service.ts:73,234` |
| Puerta antes de L | `runAiPoolGate` → `AiPoolService.assertAvailable` (`B/domains/store/subscriptions/services/ai-pool.service.ts:207`) → `AI_POOL_001` (429) con ventana y `resets_at` (`error-codes.ts:6991-6995`). El extractor la captura **por lote** (§7.2 E3) y la trata como **pausa** (8.5). | `ai-engine.service.ts:3024-3029` |
| **Tienda del cobro** | El motor toma la tienda de `RequestContextService.getStoreId()` y, sin ella, **salta en silencio** la puerta del pool y el cobro (`ai-engine.service.ts:3025-3026,3121-3122`). Todo ejecutor del importador fuera de una petición (análisis, reanudación, relectura, barrido) llama a la IA dentro de `runIsolated` con el `store_id`/`organization_id` **del run**. | Spec (h) de u4-05 |
| Tokens K al pool (nuevo; **dueña u2-02**, en `I/classify/cascade/`) | El clasificador llama a OpenRouter fuera de `AIEngineService` (`B/ai-engine/vex-classifier.service.ts:312`); el cliente de F0 ya captura `usage` (`W:B/ai-engine/classifier/classifier-client.service.ts:37,200-216,370-391`). v2: antes de cada llamada K, `AiPoolService.check(storeId)` (`ai-pool.service.ts:163`); si está pausado, la cascada salta a **U** sin error. Después, `AiPoolService.consume(storeId, total_tokens, "import-run-<public_id>:k:<revision>:<intento>:<n>:pool")` (`:236`), con la `revision` del run al empezar el análisis y el intento del job: un reanálisis o un reintento tras una caída cobra las llamadas que de verdad hizo. Sin `usage` se cobra una estimación (caracteres/4 + 50) marcada `estimated: true`. La pregunta `format` (§7.7) viaja en la misma llamada y no se cobra aparte. `classifier-client.service.ts` (u2-01) solo devuelve `usage`; el `check`/`consume` y su clave los pone la cascada. La no retención en K es best-effort (§3.4 regla 10). | Specs de u2-02: 2 llamadas K con `usage` → el pool sube en la suma exacta; reintento del job → una entrada más con otro `<intento>`; pool pausado → 0 llamadas y tablas en U |
| Recargas | Con la ventana llena y recarga vigente, `check` devuelve `allowed: true, source: 'topup', topupTokens` (`ai-pool.service.ts:163-192`). Un plan con tope 0 nunca gasta recarga (`:184,263`), por eso `ai_unavailable` no la ofrece. | `B/domains/store/subscriptions/services/ai-topup.service.ts:166` (`getActiveBalance`), `:487` (`purchase`) |
| Embeddings del post-proceso | Fuera del pool (`rag_embeddings`), como hoy. | `ai-engine.service.ts:3027,3127` |
| Carga (apply) y deshacer | No usan IA: **nunca** se frenan por cuota. | — |

**u1-02 (Risk 3, motor y proveedor compartidos; verificador independiente).** Archivos: `B/ai-engine/ai-engine.service.ts`, `B/ai-engine/interfaces/ai-provider.interface.ts`, `B/ai-engine/providers/openai-compatible.provider.ts` (+ spec), `B/common/ai-ingest/extraction/ai-extraction.service.ts` (+ spec), y quitar el uso del tope diario en `W:I/ai/import-classifier-quota.service.ts`. `ai-provider.interface.ts` se comparte con u5-13 (unión de `ui_block`, `:259-278`): u1-02 primero, u5-13 después (§16.3). Criterios:
- (a) Tienda Starter en `shadow` con `STORE_GATE_ENFORCE` por defecto lee un PDF sin error y su pool sube en los tokens de la llamada.
- (b) Tienda Pro con `async_queue` agotado (1.000 jobs) lee igual.
- (c) App fuera de `IMPORT_STATE_ONLY_APPS` con `planGate: 'state_only'` sigue recibiendo `SUBSCRIPTION_005` en Starter.
- (d) Tienda `suspended` con `state_only` → `VendixHttpException` con el código de `canUseModule` y `details.gate = 'state'`; el pool no cambia.
- (e) **No regresión de los escáneres:** `extract` sin opciones nuevas envía a `aiEngine.run` exactamente las mismas opciones que hoy.
- (f) `extractWithUsage` con una respuesta inválida y una reparación válida devuelve `usage` = suma de las dos y `calls: 2`.
- (g) **No regresión del proveedor:** `chat()` sin `providerPreferences` produce el mismo cuerpo que hoy (también con `settings.provider_preferences`); con la opción y config OpenRouter lleva `provider.data_collection = 'deny'`; con la opción y config no OpenRouter, el cuerpo es idéntico al de hoy.
- (h) 300 llamadas K de una tienda en un día pasan todas (sin tope diario) y cada una suma al pool.
- (i) `extractWithUsage` con una respuesta inválida también tras la reparación lanza `AiExtractionError` con `usage` = suma de las dos llamadas.
- (j) Con `import_document_extract`, un veredicto inválido cuya celda rechazada contiene un NIT deja `ai_engine_logs.validation_error` sin el NIT; con otra app, el veredicto es el de hoy.
- (k) `isOpenRouterProviderConfig` da el mismo resultado que el método privado para las configuraciones de la fixture.

Opcional, solo con autorización de Rafael: lectura en prod de `ai_feature_flags->'async_queue'` por plan y de `AI_ENTITLEMENTS_MODE`, para confirmar el alcance.

### 8.3 Estimado y saldo disponible

Dos estimados separados (contrato de u0-03):

- **`ai_consent.estimate` = solo el trabajo L obligatorio** (páginas `image`, fotos y texto libre, §7.2): `Σ páginas image × tokens_medios(image) + Σ fotos × tiras × tokens_medios(strip) + Σ lotes de texto × costo por lote`, con los valores de §7.3 mientras no haya historial. **Tiras de una foto, sin renderizar:** u4-04 lee ancho, alto y orientación con `sharp(buffer).metadata()` (intercambia ancho y alto si la orientación EXIF es 5–8) y cuenta `max(1, planStrips(ancho, alto).length)` (`B/common/ai-ingest/images/image-prep.ts:89`, que ya aplica `TALL_IMAGE_ASPECT`, `STRIP_ASPECT`, `STRIP_OVERLAP` y `MAX_IMAGE_STRIPS`, `:14-19`). Las páginas con texto nativo (`text` y `text+image`) **nunca** suman: ya tienen tabla gratis y su mejora con IA es la relectura por página con su propio mini-estimado (§7.6). Sin trabajo L obligatorio no hay estimado ni `ai_consent`. Es la cifra de la tarjeta «Leer con IA» y la base del tope de gasto. `accepted_estimate`, el tope × 1,2 y `since_consent` cuentan **solo lotes L** (§7.2 E3).
- **`ImportRunView.classifier_estimate = { tokens, percent_of_available }` = solo K** (`Σ tablas sin resolver por reglas ni caché × tokens_medios(K)`, con la pregunta `format` de §7.7 incluida). No pide aceptación (D1: K es parte del análisis). Se muestra en Analizando junto al chip de IA (§14); si la cascada resuelve todo por reglas o caché, el uso final es 0.

Reglas comunes:
- **Fuente:** cada lote de E3 guarda `{ pages, mode, estimate, tokens_in, tokens_out, calls, dedup_id, status, reason }` (§7.2) en `import_sources.ai_batches` con el `usage` de `extractWithUsage`, y cada llamada K suma `{ tables, tokens }` en `import_runs.ai_usage.classifier_batches[]`. `ImportAiCostEstimator` (u4-04) promedia por modo los runs de la propia tienda de los últimos 30 días; con < 5 lotes por modo usa §7.3. Nunca lee `ai_engine_logs` (no guarda el modo de página); su spec lo comprueba.
- **Estimado guardado (estable):** se calcula **una vez** al entrar en `needs_input/ai_consent` y se guarda en `ai_consent.estimate = { tokens, tokens_with_margin, by_source: [{ source_id, pages: [{ n, mode, tokens }] }], plan_month_percent }`. `tokens_with_margin = ⌈tokens × 1,2⌉` es lo que se muestra y, aplicado a lo aceptado, el **tope de gasto**. `plan_month_percent` = `tokens_with_margin` sobre el tope **mensual** del plan, fijado al calcular; `null` si ese tope es 0 o el pool es ilegible. Con el desglose se obtiene `accepted_estimate` de cualquier rango sin recalcular. Es lo único que entra en un preview hasheado de Vex (§10.2).
- **Saldo disponible (vivo, nunca hasheado):** `available = min(tokens_cap − tokens_used)` de las tres ventanas de `AiPoolService.getStatus(storeId)` (`ai-pool.service.ts:151`; `AiPoolWindowStatus`, `types/ai-pool.ts:251-262`) **+** `AiTopupService.getActiveBalance(storeId).tokens` (`ai-topup.service.ts:166`) si el tope de la ventana que bloquearía es > 0. No se usa `check` para esto: solo devuelve `topupTokens` cuando la ventana ya está bloqueada (`ai-pool.service.ts:176-188`). `GET store/imports/:public_id` lo entrega como `ai_consent.available`, `ai_consent.available_state` y `ai_consent.percent_of_available = ⌈tokens_with_margin / available × 100⌉` (u4-04) («Usa ≈ 5 % de tu saldo de IA»; < 1 % → «menos del 1 %»). **`available_state` es lo único que la UI lee para elegir el caso:** `ok` (`available > 0`), `exhausted` (`available = 0` con tope > 0: «se acabó por ahora», `resets_at` y las acciones de 8.4) o `unknown` (pool ilegible, abajo). En `exhausted` y `unknown`, `percent_of_available = null`. Tokens y «≈ N mensajes» (`AI_POOL_TOKENS_PER_MESSAGE = 200_000`, `types/ai-pool.ts:65`) solo en el detalle.
- **Pool ilegible (fail-open, coherente con `check`):** `getStatus` devuelve `null` sin suscripción (`ai-pool.service.ts:157`, vía `contextFor`, `:134-147`) y, a diferencia de `check` (`:198-202`), **no** captura errores de Redis. u4-04 lo envuelve: `null` o excepción → `available = null`, `available_state = 'unknown'`, `percent_of_available = null` y `ai_plan_enabled = true`; la tarjeta muestra el estimado sin porcentaje y la lectura sigue (el motor también deja pasar). `GET store/imports/:public_id` nunca responde 500 por el pool.
- **Plan sin IA (D20):** `ai_unavailable` ocurre **solo** cuando hay trabajo L obligatorio y el tope de la ventana mensual es 0 (lectura correcta de `getStatus`); un archivo sin trabajo L obligatorio (hojas, CSV, PDF solo con texto nativo) nunca llega ahí. No hay `resets_at` ni porcentaje. Acciones: `skip_ai` y `manual_entry` (8.5); el mapeo manual completo sigue disponible (§3, §7.6). Sin recarga ni CTA de cambio de plan. Propuesta aparte, fuera del importador: que `AiTopupService.purchase` rechace planes con tope 0. **Aviso anticipado, sin endpoint nuevo:** el run nace al soltar el primer archivo (§14.4) y `GET store/imports/:public_id` (u2-04) entrega `ImportRunView.ai_plan_enabled` = la ventana mensual tiene `tokens_cap > 0` (o pool ilegible). Es la única fuente: la UI no deriva el dato de `GET store/subscriptions/usage`.
- **Hojas y CSV:** en E1 L no reestructura hojas (§7.1); solo hay `classifier_estimate`.
- Specs de u4-04: **foto de 1080×6000 → 5 tiras → estimado = 5 × tokens_medios(strip)**; la misma foto con orientación EXIF 6 → se mide rotada; 100 k libres + 1 M de recarga → `available` = 1,1 M y «alcanza» para 270 k; ventana agotada + 1 M de recarga → «alcanza»; ventana agotada sin recarga → `available_state: 'exhausted'` y `percent_of_available: null`; tope 0 + recarga → `ai_unavailable`; dos lecturas de `ai_consent.estimate` con el pool cambiando entre ambas → mismo objeto; tope 0 → `plan_month_percent: null`; **Redis simulado caído → 200, `available: null`, `available_state: 'unknown'`, `ai_plan_enabled: true`**; un run con 3 tablas para K y 10 páginas escaneadas → `classifier_estimate` y `ai_consent.estimate` separados, y el segundo no incluye K.

### 8.4 Reserva blanda

El pool **no tiene reservas**: `check` lee y `consume` suma después; el sobregiro queda acotado por las llamadas en vuelo (`ai-pool.service.ts:110-115`). Agregar reservas afectaría a toda la IA de la tienda (Vex, Vexi, escáneres); no se hace. El importador aplica su propia reserva blanda:

1. **Siempre decide la persona antes de gastar en L** (§7.2 E2e; solo hay tarjeta si hay trabajo L obligatorio). Si `available ≥ tokens_with_margin` (o `available = null`), la tarjeta ofrece `read_all` y `skip_ai`.
2. **Si no alcanza**, ofrece `read_range` (las primeras N páginas que caben, N precalculado con el desglose; **solo si N ≥ 1**), `buy_topup` (solo con tope > 0), `skip_ai` y `manual_entry`. **Con `available_state = 'exhausted'`** (N = 0) agrega `read_at_reset` si `resets_at + 30 min < created_at + 72 h`: la persona acepta ahora y la lectura arranca sola al volver el saldo (`POST …/ai-read { mode: 'all' | 'range', at_reset: true }`; el run pasa a `needs_input/ai_quota` con el job diferido de 8.5.1). Nada encola E3 sin `POST …/ai-read`.
3. **Durante la lectura:** un lote a la vez, `check` antes de cada lote y corte por tope de gasto con el estimado de cada lote (§7.2 E3, regla 2). Sobregiro máximo por run: lo que un lote real exceda a su estimado (≈ 12 k tokens en 2 páginas o en una foto, porque las tiras ya están en el estimado, 8.3); como máximo **2 runs de la misma tienda** leen con IA a la vez (semáforo Redis `import:ai-readers:<store_id>` con TTL por run; el tercero se reencola con 30 s de espera y su SSE muestra «En cola»), así el sobregiro de la tienda es a lo sumo dos lotes más las llamadas en vuelo de Vex/Vexi (límite del pool, no del importador). Cada relectura de página tiene su mini-estimado y su tope (§7.6) y no suma a `since_consent`. Spec de u4-04: rango 1–10 de 40 → el corte ocurre en el `accepted_estimate × 1,2` de esas 10 páginas, no del total.

### 8.5 Agotamiento a mitad de una importación

Motivo único en todo el ODD: **`ai_quota`**. `NeedsInputReason` completo (contrato de u0-03): `decisions`, `ai_consent`, `ai_quota`, `ai_unavailable`, `subscription_state`, `approval`.

**Vida del borrador (regla de u0-03, tabla en §4.4):** 24 h, una extensión manual, tope absoluto `created_at + 72 h`. La **extensión automática** por `ai_quota` (abajo) **no consume** la manual; ambas quedan topadas a `created_at + 72 h`, y si la manual ya se usó la automática igual aplica dentro de ese tope.

**Ids de acción** (contrato de u0-03; `GET store/imports/:public_id` devuelve `available_actions[]` y la UI solo pinta esas; etiquetas en §14.9 «Acciones por motivo»):

| Id | Qué hace | Endpoint |
|---|---|---|
| `read_at_reset` | Aceptar ahora y leer al volver el saldo (8.4 punto 2). Transición `needs_input(ai_consent) → needs_input(ai_quota)` (sube `ai_pause_seq`) | `POST …/ai-read { mode, ranges?, at_reset: true }` |
| `read_all` / `read_range` / `skip_ai` | Aceptar todo, un rango o seguir sin IA. `read_range` no se ofrece con N = 0. `skip_ai` deja las páginas sin tabla en `excluded` y el run pasa a `ready` o `needs_input/decisions` (también desde `ai_unavailable`) | `POST …/ai-read` (`mode: 'all' \| 'range' \| 'skip'`) |
| `resume_now` | Reanudar ya (8.5.1) | `POST …/ai-resume` |
| `resume_at_reset` | Job a `resets_at` (8.5.1) | `POST …/ai-resume { at_reset: true }` |
| `buy_topup` | Abre `app-ai-topup-modal`; al cerrarlo (con o sin compra) la UI vuelve a pedir `GET` del run, y si la compra dejó saldo aparece `resume_now`. **Nunca reanuda sola** (§14.4) | — (front) |
| `continue_partial` | Excluye lo pendiente y sigue con lo leído | `POST …/ai-read { mode: 'skip' }` |
| `manual_entry` | Tabla manual (§7.6) | `POST …/tables` |
| `go_to_subscription` | Ir a la suscripción | — (front) |
| `retry_pages` | Vuelve a leer **todas** las páginas `failed_ai` (§7.2 «Fallos de un lote») con un estimado y un modal | `POST …/pages/reread { selector: 'failed_ai' }` (§7.6) |
| `exclude_pages` | Saca de la tabla las páginas `failed_ai` y sigue sin ellas | `POST …/sources/:source_id/pages/exclude` |
| `improve_pages` | «Mejorar con IA» de las páginas con texto nativo aún no leídas con IA, en un solo modal | `POST …/pages/reread { selector: 'improvable' }` (§7.6) |

| Momento | Qué pasa | `available_actions` |
|---|---|---|
| Lectura L a mitad (lote N) | El extractor captura `AI_POOL_001` en el lote N. Los lotes 1…N−1 ya están en staging y no se vuelven a pedir (`status='saved'`). Las páginas restantes quedan en `import_sources.pages_pending` (§7.2). El run pasa a `needs_input/ai_quota` con `resets_at` (§13) y `import_runs.ai_pause_seq` sube en 1 (§8.5.1). La UI muestra la hora local y el avance («Leímos 18 de 40 páginas»). | según las dos filas siguientes |
| …y `resets_at` cabe en la vida del borrador | `resets_at + 30 min < created_at + 72 h`. Si `resets_at` cae después de `expires_at`, `expires_at` se extiende a `min(resets_at + 2 h, created_at + 72 h)` (extensión automática). | `resume_at_reset`, `buy_topup`, `continue_partial`, `manual_entry`; `resume_now` solo si `check` ya lo permite |
| …y `resets_at` **no** cabe (ventana semanal o mensual agotada) | No se ofrece `resume_at_reset`: el borrador vencería y el original se borraría antes. La UI muestra la fecha de regreso y que el análisis vence antes. | `buy_topup`, `continue_partial`, `manual_entry`; `resume_now` solo con recarga vigente |
| Job de reanudación | Corre en `runIsolated` con la tienda del run (8.2). Antes de leer comprueba: run en `needs_input/ai_quota`, `now < expires_at`, la fuente existe en S3, hay `pages_pending` y el `ai_pause_seq` del job es el vigente. Si algo falla, no llama a la IA y deja el run como estaba con `ai_consent.resume_error`, que la pantalla del run muestra. | las del estado |
| Clasificador K a mitad | Las tablas sin decidir pasan a **U** con la sugerencia determinista preseleccionada (nunca en stock ni contabilidad, §3.3). No bloquea; insignia «Sin IA: elige tú» (`help-circle`). | — |
| Plan con tope 0 (`ai_unavailable`) | Solo si hay trabajo L obligatorio (§7.2); no se llama a L y K salta a U. Es la **única** causa de `ai_unavailable`. Las páginas con texto nativo (`text` y `text+image`) ya tienen su tabla E2; las páginas `image` y las fotos quedan listas para `manual_entry`. Pantalla: Revisar (u5-03, §14). | `skip_ai`, `manual_entry` |
| Lote fallido (timeout, respuesta inválida, límite de la app, cortado) | Reglas de §7.2 «Fallos de un lote»: páginas `failed_ai`, el bucle sigue y el run llega a revisión con `can_confirm = false` mientras queden. | `retry_pages`, `exclude_pages`, `manual_entry` |
| Releer una página sin saldo | 409 `IMPORT_AI_QUOTA_STILL_PAUSED` con `resets_at` (§7.6). | acción deshabilitada con motivo |
| Pool ilegible (Redis caído) | Fail-open (`ai-pool.service.ts:119-122,198-202`; 8.3): se sigue, se registra y la tarjeta va sin porcentaje. | las normales |
| Suscripción bloqueada por **estado** | El motor lanza con `details.gate = 'state'` (8.2); u4-05 lo captura por lote, no llama más a L y pasa el run a `needs_input/subscription_state`, guardando lo ya leído. No es un límite de plan (D3). | `go_to_subscription`, `skip_ai` |
| App mal configurada: `SUBSCRIPTION_005`/`006` sin `details.gate`, `AI_APP_001`/`003` o `AI_VISION_001` en una app `import_*` | No debería ocurrir con `state_only` y el seed. Si aparece: la fuente queda `failed` con alerta de plataforma y el resto del run sigue; **nunca** `ai_unavailable` ni pausa (§13.5). | — |

**Notificaciones.** Esta sección no crea tipos propios. Los avisos al salir de `analyzing` hacia `needs_input(ai_consent|ai_quota|decisions)` o `ready` los da el tipo `import_needs_review` (u1-01; despacho en u2-07 y u4-05, §13.1; textos en §14.2/§14.9); la pausa por `ai_quota` usa ese mismo tipo. El resultado de una reanudación se ve en el estado del run y en su evento SSE.

Specs de u4-05:
- (a) El pool falla en el lote 10 → páginas 1–18 guardadas, 19–40 en `pages_pending`, ningún lote guardado se vuelve a pedir.
- (b) Ventana de 5 h agotada → `available_actions` incluye `resume_at_reset` y el job lee solo las pendientes.
- (c) Ventana semanal agotada → sin `resume_at_reset`; con `buy_topup`, `continue_partial` y `manual_entry`.
- (d) Job de reanudación con el original ya borrado → no llama a la IA y deja `resume_error`.
- (e) Ventana semanal agotada → recarga → `resume_now` → el run pasa a `analyzing` y lee solo `pages_pending` con el mismo `quotaKey`.
- (f) `resume_now` sin saldo → 409 `IMPORT_AI_QUOTA_STILL_PAUSED` y el run no cambia.
- (g) Plan con tope 0 y una foto → `available_actions = ['skip_ai','manual_entry']`; `skip_ai` → el run sale de `ai_unavailable` a revisión. Tope 0 y un PDF solo con texto nativo → nunca `ai_unavailable`.
- (m) **Reanudar recalcula el tope:** ventana de 5 h agotada con 22 de 40 páginas pendientes → job a `resets_at` → al arrancar, `accepted_estimate.tokens_with_margin` = ⌈estimado de esas 22 páginas × 1,2⌉ y `since_consent = 0`; el corte de la regla (2) se calcula sobre eso. Lo mismo con `resume_now`.
- (h) **Dos tiendas:** el worker procesa un `ai-scan` de la tienda B y luego reanuda un run de A → los tokens se cobran solo al pool de A.
- (i) `SUBSCRIPTION_005` sin `details.gate` o `AI_APP_003` simulados en `import_document_extract` → fuente `failed` y alerta, nunca `ai_unavailable`.
- (j) Tienda que pasa a `suspended` en el lote 3 → `needs_input/subscription_state`, lotes 1–2 guardados.
- (k) Extensión manual ya usada + `ai_quota` con `resets_at` posterior a `expires_at` → `expires_at` = `min(resets_at + 2 h, created_at + 72 h)`.
- (l) Tres runs de la misma tienda con lectura aceptada → solo dos en E3 a la vez; el tercero empieza cuando uno termina.
- (n) Todo `jobId` de reanudación cumple `^[^:]+$` (BullMQ lo exige, 8.5.1).
- (o) **Dos pausas en el mismo run:** pausa 1 → reanuda a `resets_at` → lee → pausa 2 → reanuda otra vez; las dos reanudaciones corren (cola BullMQ real o mock que reproduzca la deduplicación por id y la retención de jobs terminados).
- (p) `resume_now` mientras el job diferido de ese `ai_pause_seq` dispara a la vez → una sola transición a `analyzing`; el otro job no llama a la IA.
- (q) Comprar recarga y cerrar el modal → la UI pide `GET` del run; el run sigue en `ai_quota` hasta que la persona pulsa «Reanudar ahora» (u5-02).
- (r) Agente → `POST …/ai-resume` → 409 `IMPORT_VEX_HANDOFF_REQUIRED` y el pool no cambia (§10.3).
- (s) **`read_at_reset`:** ventana de 5 h agotada al pedir permiso → `available_actions` sin `read_range` y con `read_at_reset`; aceptarlo → `needs_input/ai_quota`, `ai_pause_seq` +1, job diferido a `resets_at` que lee solo lo aceptado; ventana semanal agotada → sin `read_at_reset`.

#### 8.5.1 Reanudar ahora (toca dinero)

- **Transición** `needs_input(ai_quota) → analyzing` (dueña u4-05; tabla de §13.2). `POST store/imports/:public_id/ai-resume` (`store:imports:use`, `revision` obligatoria; marca `importer_only`, §10.3). El servidor llama a `AiPoolService.check(storeId)`; solo si `allowed` (por la ventana o por `source: 'topup'`) encola el job. Si no, 409 `IMPORT_AI_QUOTA_STILL_PAUSED` con `resets_at`.
- **Disparo desde la UI** (u5-02, pausa en Analizando): la franja y el detalle de IA escuchan `(purchased)` de `app-ai-topup-modal` (`F/private/modules/store/subscription/components/ai-topup/ai-topup-modal.component.ts:196`, que solo lo emite con el pago `paid`, `:260-263`) o `(topupPurchased)` de `app-ai-pool-meter` (`F/shared/components/ai-tier-badge/ai-pool-meter.component.ts:134`), y también el cierre del modal sin compra; en los tres casos solo vuelven a pedir `GET` del run. «Reanudar ahora» llama a `ai-resume` únicamente con el clic de la persona (§14.4). Los componentes compartidos no se tocan.
- **Regla única para `resume_now` y `resume_at_reset`:** el job que reanuda, en la misma escritura que pasa el run a `analyzing`, fija `accepted_estimate = { tokens_with_margin: ⌈Σ estimado(pages_pending) × 1,2⌉ }` (desglose guardado de `ai_consent.estimate`, o promedio observado en el run si ya hay lotes `saved`) y `ai_usage.since_consent = 0`, y lee solo `pages_pending` con el mismo `quotaKey`. `accepted_by`/`accepted_at` no cambian (la aceptación es la original, acotada a lo pendiente).
- **Ids de job (BullMQ 5.76.10 rechaza un `jobId` con «:» que no tenga 3 partes —`node_modules/bullmq/dist/cjs/classes/job.js:1041-1046`— y retiene los jobs terminados, así que un id fijo por run deduplicaría en silencio la segunda pausa):** `import_runs.ai_pause_seq` (§4.6) sube en 1 en cada entrada a `ai_quota`. El job diferido usa `import-ai-resume-<public_id>-p<ai_pause_seq>` y el inmediato `import-ai-resume-<public_id>-p<ai_pause_seq>-now` (mismo patrón que el análisis de F0, `analyze-${publicId}-r${revision}`, `W:I/analysis/import-analyze.types.ts:11-15`). `resume_now` borra el diferido de ese `ai_pause_seq` (`queue.remove`; si ya está activo, no importa). **Barrera:** todo job de reanudación pasa el run con `UPDATE import_runs SET status='analyzing' … WHERE id=$run AND store_id=$s AND status='needs_input' AND needs_input_reason='ai_quota' AND ai_pause_seq = $p RETURNING`; si no devuelve fila, termina sin llamar a la IA. Así nunca corren dos a la vez.

### 8.6 Transparencia: qué dato alimenta cada momento

| Momento | Dato y fuente |
|---|---|
| Al soltar en Subir | `ImportRunView.ai_plan_enabled` (8.3). Con `false`, la línea de cada foto o escaneo avisa que se escribirá a mano (§14.4). |
| Analizando, hojas o CSV | `classifier_estimate` junto al chip de IA, sin acción extra (8.3). |
| Analizando, PDF escaneado, foto o texto libre | Con trabajo L obligatorio, el run llega a `needs_input/ai_consent` (§7.2 E2e); un PDF solo con texto nativo sigue como una hoja. La tarjeta muestra, antes de gastar: páginas a leer, `percent_of_available` según `available_state` (`exhausted`: «se acabó por ahora» con `read_at_reset`; `unknown`: sin porcentaje), la nota de tipos diferidos y `provider_note` si hay imágenes (D14). Acciones según 8.4. Con `ai_unavailable`, solo `skip_ai` y `manual_entry` (D20). |
| Durante el análisis | Uso en vivo con `counters.ai_tokens` del evento SSE del run (§13.1). |
| Vista previa | Uso total del run; el detalle abre `app-ai-pool-meter` tal cual (`ai-pool-meter.component.ts:131-134`, solo tiene la entrada `status` y **no se modifica**), que lee `ai_pool` de `GET store/subscriptions/usage` (`B/domains/store/subscriptions/controllers/subscription-access.controller.ts:97,215-248`). `buy_topup` abre `app-ai-topup-modal` (`ai-topup-modal.component.ts:189`); nunca con tope 0. |
| Confirmar | Cargar no usa IA; se repite lo ya gastado y, si alguna tabla tiene origen L, se exige `app-ai-review-ack` (también el servidor, §7.6). |
| Historial y auditoría | `ai_usage`: `classifier_calls`, `classifier_tokens`, `llm_tokens`, `since_consent`, `estimated_tokens`, `has_estimates`, `batches[]`, `classifier_batches[]` (F0 tiene tres campos, `W:I/contracts/imports-contract.ts:504-508`; `units_charged` desaparece con `state_only`). No se separa lo pagado por el plan y por la recarga: `AiPoolService.consume` devuelve `Promise<void>` y decide por dentro (`ai-pool.service.ts:236-298`); cambiarlo tocaría el pool compartido. También en `audit_logs.metadata` (§11). |
| Vex | Vex no acepta lecturas con IA: el bloque `import_handoff` muestra `ai_consent.estimate` (tokens con margen y `plan_month_percent`, rotulado «del saldo mensual de tu plan») y `provider_note`, y la aceptación se hace en el Importador (§10.2). |

## 9. Deshacer durante 7 días (cubre D2, D5, D15, R5, R6, R9 · S12, S14)

> Citas verificadas contra `origin/develop` = `13e1ef800`. `B/` = `apps/backend/src/`; `W/` = worktree de la rama; `I/` = `B/domains/store/imports/`. Pantalla, textos y botones del deshacer: §14.4 «Deshacer» y §14.9 (prevalecen); aquí van las reglas.

### 9.1 Principios

1. **D2:** se deshace todo lo que el run hizo (altas, actualizaciones, stock y asientos) hasta `undo_until`, salvo lo que tenga movimientos posteriores.
2. **Ventana fija** (transiciones en §13.2; spec en u2-11):
   - `completed_at` y `undo_until = completed_at + 7 días` se fijan la primera vez que el run sale de `applying` **con algo escrito** (alguna tabla con `pages_done > 0`) y no se mueven. Un run que muere antes de su primera página vuelve a `ready` sin fijarlos (§13.4; spec en u2-07).
   - Una continuación de un `partial` comparte la ventana y el botón lo dice: «Lo que cargues ahora se podrá deshacer hasta el 14 dic, 3:40 p. m.»; solo se ofrece con `now < undo_until − 1 h`. Si se agota, se cancela, falla antes de su primera página o su `needs_input(approval)` vence en `undo_until`, el run vuelve a `partial`.
   - Un `partial` inactivo se cierra solo en `undo_until` (`completed`, `close_reason = 'auto_closed'`); el barrido salta los runs en `queued`, `applying` o `needs_input(approval)` y los que tienen un `import_reverts` en `queued`/`running`.
3. **No se borra historia contable ni de inventario:** stock → compensación; asientos → reversión; altas → archivar o desactivar. Borrado físico solo sin historia ajena ni propia: overrides de lista, seriales disponibles, imágenes del ZIP, miembros de segmento, transacciones bancarias no conciliadas, `store_users`/`user_roles` creados por el run y variantes agregadas a un producto ajeno **sin stock del run ni filas en ninguna tabla que las referencie** (§5.3.1: el borrado de una variante arrastra en cascada OC, ventas, traslados, kardex y capas).
4. **D5:** el deshacer no necesita el original: todo vive en `import_run_items` y `import_run_effects` (§4.6).
5. **Exclusivo:** el deshacer es un job de la cola de Carga con los locks de `ImportApplyLockService` (§2.2): tienda + cada tipo viejo que toca, valor `importRevertSourceModule(revert.public_id)`, `SET NX EX`, orden fijo, TTL ≥ 70 min renovado por página, liberación compare-and-delete. Los ítems de stock toman `inventory_adjustments` **y** `products`, igual que la carga. La vía vieja responde `BULK_JOB_ALREADY_ACTIVE` mientras dura; los caminos síncronos los cubre la sonda en la misma transacción.

### 9.2 Qué se guarda por registro (requisitos; las columnas son de §4.6, que prevalece)

**`import_run_items`:** un ítem por registro de negocio; para stock, un ítem por ajuste (`entity = 'inventory_adjustments'`), también el que nace de la columna «Cantidad» de Productos (§5.3.1).

| Campo | Para qué | Vida |
|---|---|---|
| `table_id`, `row_ref` | Fila de origen sin archivo (D5). `row_ref` es opaco (§4.6) y **nunca se parsea**: el texto «Hoja1!B14» o «factura.pdf · pág. 3 · fila 12» se arma con `table_id → import_tables.source_id → import_sources.file_name` (enmascarado) e `import_tables.locator` (la parte 2 de un «Dividir» muestra su propio archivo; spec en u2-10) | Permanente |
| `movement` | Movimiento real aplicado (`initial_stock` degradado a `stock_count`) | Permanente |
| `group_key` | Agrupa los ítems de una fila (producto + variantes + ajuste): el `row_ref` de la fila cabeza | Permanente |
| `applied_at` | Corte para «movimiento posterior» | Permanente |
| `before` | Solo campos cambiados | `undo_until` → `NULL` |
| `after_hash` | Hash de las columnas que el ítem escribió según `column_map`, en orden fijo, calculado una vez y **nunca recalculado**; nunca stock, `cost_per_unit`, `updated_at` ni contadores. Las columnas que reescribe el stock del mismo run usan la regla de costo de §9.3 | `undo_until` → `NULL` |
| `normalized_row` | Mostrar la fila bloqueada sin archivo | `undo_until` → `NULL` |
| `receipt` | Aprovisionamiento de empleados (`W/…/contracts/imports-contract.ts:394-401`) y cartera `{ ar_id \| ap_id, opening_entry_id }` | `undo_until` → `NULL` (§4.4) |
| `revert_status`, `revert_reason`, `revert_message`, `revert_id`, `reverted_at` | Resultado del último deshacer; sin datos personales | Permanente |

**Alta y cambio del mismo registro en un run.** Si el run crea un registro y después lo actualiza (otra hoja o un `price_update`), el `update` se **fusiona en el ítem `created`** (reemplaza `after_hash` y agrega su `row_ref`) con el índice único parcial `(run_id, entity, entity_id) WHERE action IN ('created','updated')` y `ON CONFLICT` (u2-05, §4.6). Spec en u2-05 y u3-01: producto creado en una hoja y re-preciado en otra → un ítem; deshacer lo archiva.

**`import_run_effects`** (solo ids y números). `EffectKind` cerrado en u0-03: `inventory_adjustment`, `inventory_movement`, `cost_layer`, `cost_layer_consumed`, `cost_price_change`, `accounting_entry`, `price_change`, `relation_link`, `user_provisioning`. La compensación no es un `kind`: va en `compensated_by_ref_id` del efecto original. Solo `cost_price_change` usa `value_before` y `value_after`.

| `kind` | Se captura | Cómo |
|---|---|---|
| `inventory_adjustment` | En la carga | `adjustment.id` de `createAdjustmentInTransaction` (`inventory-adjustments.service.ts:355`) |
| `inventory_movement` | En la carga | En la misma transacción, `inventory_movements` por `organization_id`, `product_id`, `product_variant_id`, `(from_location_id = L OR to_location_id = L)` (`schema.prisma:4089-4090`) y `source_module = importSourceModule(run.public_id)`, con `id >` la marca de agua previa |
| `cost_layer` | `initial_load` con entrada | Capa nueva del mismo `(product, variant, location)` con `id >` la marca de agua; `qty` cargada |
| `cost_layer_consumed` | Ajustes con `quantity_change < 0` | Capas leídas antes y después; por cada una que bajó, `ref_id`, `qty` consumida, `amount = qty × unit_cost` (`stock-level-manager.service.ts:613-645` → `costing.service.ts:648`) |
| `cost_price_change` | `initial_load` con entrada | `stock_levels.cost_per_unit` y `cost_price` de la variante o el producto leídos antes y después del writer (`costing.service.ts:603-625`); un efecto por valor que cambió (`ref_table` = `stock_levels` \| `product_variants` \| `products`) |
| `accounting_entry` | Stock: se resuelve al deshacer (`emit_pending` hasta emitir, §5.3.2; `skipped_by_decision` si D17 dijo «sin asiento»). Saldos, asientos y cartera: en la carga, con el `entry_id` y `ref_status = 'posted'`; nunca por `source_id = run.id` (§6.1) | El asiento de stock lo crea un listener tras el commit (§5 H7) |

**`import_reverts`** (una fila por operación; §4.6): alcance `all`/`modules`/`items`, `status`, `counts`, `cursor` `{last_item_id, items_done}` y `started_at`.

**`RevertBlockReason` (u0-03):** los de F0 (`used_downstream`, `changed_after_import`, `window_expired`, `period_closed`, `payroll_settled`, `user_logged_in_after_import`, `not_found`, `already_reverted`; `W/…/imports-contract.ts:420-428`) + `stock_moved_after`, `cost_layer_consumed`, `entry_reconciled`, `entry_pending`, `declaration_presented`, `payment_registered`, `approval_required`.

**Privacidad y barrido (D5, D15).** `before`, `normalized_row` y `receipt` pueden tener documentos, correos o salarios: solo campos cambiados; lectura solo con `store:imports:revert`, nunca por SSE. En `undo_until` el barrido (`W/…/imports/cleanup/import-cleanup.service.ts`) pone a `NULL` `before`, `after`, `after_hash`, `normalized_row` y `receipt` (§4.4) y borra toda fila de staging de un run que ya salió de `applying`. Lee y borra con `withoutScope()` y predicados `store_id`/`organization_id` explícitos; solo al llamar a un servicio de dominio (p. ej. borrar el adjunto de Vex, §10.2) abre `runIsolated` con el tenant del run. En la misma pasada pone a `NULL` `import_tables.classifier_payload` en `min(undo_until, created_at + 7 días)` (§4.4; su sha256 queda en `audit_logs.metadata`) y anonimiza `column_map` (índice de columna + `field`) y `locator` («Hoja n»).

**Lo que queda pasado `undo_until` (D15):** `entity`, `entity_id`, `action`, `movement`, `applied_at`, `revert_status`/`revert_reason`, quién (`import_runs.created_by`), `import_sources.file_name` + `sha256`, conteos del run y de sus tablas, y `column_map`/`locator` anonimizados. Specs de u2-11 con fecha fija: un `partial` de hace 8 días queda `auto_closed`, sin staging ni botón de deshacer; existen los campos de esta lista; son `NULL` `before`, `after`, `after_hash`, `normalized_row`, `receipt` y `classifier_payload`; `column_map` sin encabezados originales y `locator` = «Hoja 1»; un run en `needs_input(approval)` o con un deshacer `running` no se barre.

### 9.3 «Movimiento posterior» por tipo de ítem (sonda, u3-01)

Se evalúa en la transacción `Serializable` del ítem que escribe la reversión, no solo en la vista previa.

**Contrato (u0-03):** `laterActivity(items, ctx)` y `revert(items, effects, ctx)` con `ctx = { tx, revert_public_id, now }`. El handler no abre transacción si hay `ctx.tx` (el adaptador F0 abre la suya en `bulk-import-target.adapter.ts:752` y eso se quita). Un ítem `best_effort` (§5.3) se deshace igual; si la reconciliación lo adoptó, el resultado lo dice.

**Aislamiento:** dentro de `tx` el scope de `StorePrismaService` no aplica: todo predicado lleva `store_id` u `organization_id` explícito con el helper de u0-03 (§4.5); en contabilidad de organización, `accounting_entity_id` (§6.6). Spec con dos tiendas: un movimiento posterior del mismo `product_id` en B no bloquea a A.

**No cuenta como posterior:** lo hecho por el propio run o sus deshaceres (marcas `importSourceModule(run.public_id)` o `importRevertSourceModule(r.public_id)`, comparadas con los mismos constructores) y las compensaciones y reversiones previas del run. Los dependientes que son **ítems vivos del mismo run** no se ignoran: se arrastran (§9.5). Un **run hermano** de «Dividir» (§12.1) es otro run: lo que la parte 2 escribió sobre registros de la parte 1 bloquea el deshacer de la parte 1 con `used_downstream` y el texto de §14.9 «Ya se usa en la parte 2 de esta importación». Spec en u3-01: parte 1 crea el producto, parte 2 le carga stock → deshacer la parte 1 deja el producto `blocked/used_downstream`; tras deshacer la parte 2, se deshace.

| Acción del ítem | Es posterior si… | Motivo |
|---|---|---|
| `created` (catálogo, terceros, PUC) | Fila ajena al run en sus tablas dependientes (lista por handler, como `customers-import-target.adapter.ts:63-91`; PUC en §6.2), o hash actual ≠ `after_hash` (con la regla de costo) | `used_downstream` / `changed_after_import` |
| `created` variante de un producto **ajeno** | Fila ajena al run en cualquier tabla de `VARIANT_REFERENCING_TABLES` (§5.3.1, H22), o el run le cargó stock (se compensa a 0 y no se borra) | `used_downstream` |
| `updated` | Hash actual ≠ `after_hash` (con la regla de costo) | `changed_after_import` |
| Ajuste de stock | `inventory_movements` del mismo producto/variante con `from_location_id = L OR to_location_id = L`, `created_at > applied_at` y ajenos al run; capa del efecto `cost_layer` con `quantity_remaining < qty`; capa de un `cost_layer_consumed` que ya no existe; reservas que dejarían disponible < 0 | `stock_moved_after` / `cost_layer_consumed` |
| Ajuste `initial_load` con `cost_price_change` | Valor actual ≠ **valor esperado** (regla de costo): compra recibida, edición del costo u otra carga posterior. Un efecto posterior del mismo run sobre la misma columna se arrastra (§9.5) | `changed_after_import` «El costo cambió después de la carga» |
| Ajuste con asiento sin resolver | §9.4 paso 2 | `entry_pending` |
| Ajuste en tienda gobernada | `adjustmentGateInput(dto de compensación, tx)` (§5.3.2) ≠ `null` y sin decisión aprobada | `approval_required` |
| `posted` (asiento) | §6.6 pasos 2-4 | `already_reverted` / `entry_reconciled` / `declaration_presented` / `period_closed` |
| `provisioned` | Nómina liquidada o inicio de sesión posterior (con `invite`, restablecer la contraseña cuenta como inicio) | `payroll_settled` / `user_logged_in_after_import` |
| CxC de apertura | `paid_amount > 0` o `ar_payments` → `payment_registered`; `written_off`, `payment_agreements` o `ar_collection_activities` (`schema.prisma:12474`) → `used_downstream` | ídem |
| CxP de apertura | `paid_amount > 0`, `ap_payments` o `ap_payment_schedules` → `payment_registered`; `written_off`, `ap_reception_links` (`schema.prisma:12689`) o `received_document_links` → `used_downstream` | ídem |
| OC en borrador (`purchase`) | Estado ≠ `draft` o pago registrado | `used_downstream` |
| Gasto (`expenses`) | `approved` o `received_document_links`; `paid`/`refunded` | `used_downstream` / `payment_registered` |
| Transacción bancaria | `is_reconciled` o `bank_reconciliation_matches` | `entry_reconciled` |
| Serial | Estado ≠ `available` | `used_downstream` |
| Habitación | Reservas o cargos | `used_downstream` |
| Imagen ZIP, miembro de segmento | Nada bloquea; ya borrado → `reverted` con `already_reverted` | — |
| Ajuste de organización | La fila «Ajuste de stock», con `organization_id` y bodega explícitos y en la tienda de la bodega | ídem |
| Cualquiera | `now() ≥ undo_until` (salvo «Ventana», §9.5) | `window_expired` |

**Regla de costo (columnas que reescribe el stock del mismo run).** Sea C una columna (`stock_levels.cost_per_unit` o `cost_price` de un producto o variante) con efectos `cost_price_change` del run, ordenados por `id`:
- **Valor esperado** = `value_after` del último efecto vivo (sin `compensated_by_ref_id`); si todos se restauraron, `value_before` del primero. Actual ≠ esperado → `changed_after_import` en el ítem de stock dueño del efecto vivo, o en el de producto si no queda ninguno vivo.
- **En el hash del producto**, C entra con el `value_before` del primer efecto (lo que escribió el propio ítem, que se carga antes que su stock, §5.4), siempre que se cumpla lo anterior.

Así pasa en los dos órdenes: en la pasada previa (actual 15 = `value_after`; hash con 12) y dentro de la transacción del producto después de revertir su ajuste (actual 12 = `value_before`; hash con 12). La implementa u3-01 y la usa u3-05.

**Propagación de bloqueos.** Una pasada previa evalúa todos los ítems del alcance y fija los bloqueos. Un ítem bloqueado bloquea a los ítems **de los que depende** (su padre de `group_key` y sus dependencias de `IMPORT_REVERT_DEPENDENCIES`), con `used_downstream` y referencia al que bloquea. Un producto **creado por el run** cae con todo su árbol (las variantes no tienen estado, §5.3.1): si una variante o su stock queda bloqueado, queda bloqueado el árbol entero. Las variantes agregadas a un producto ajeno son independientes entre sí. Ejemplos: «Camiseta» creada por el run con S vendida → Camiseta, S y M `blocked/used_downstream`; XL agregada por el run a una camiseta existente sin stock ni usos y M agregada igual que está en una OC borrador → XL se borra, M queda `blocked/used_downstream` y la OC conserva su línea; un saldo inicial bloqueado por declaración deja las cuentas del PUC que creó el run en `blocked/used_downstream`.

Spec de u3-01: un caso por fila de la tabla, más «movimiento del propio run no bloquea», «ajuste posterior del importador viejo bloquea», «venta síncrona posterior bloquea», dos tiendas, árbol del run frente a variantes de producto ajeno (sin usos → se borra; en OC borrador, carrito o receta → bloqueada; con stock del run → en 0 y bloqueada), deriva de `VARIANT_REFERENCING_TABLES` contra `pg_constraint`, alta + re-precio del mismo run y propagación por dependencia.

### 9.4 Reversión por movimiento

| Movimiento original | Reversión | Detalle |
|---|---|---|
| Alta (`create`/`upsert`) | Archivar o desactivar | Productos (con su árbol), categorías, marcas y terceros → `archived`; variante de producto ajeno → regla de §5.3.1 (borrado con `cleanupVariantForeignKeys(tx, id)` solo sin stock ni usos; con stock del run → compensar a 0 y `blocked/used_downstream`); PUC → `is_active = false`; overrides → `removeProductOverride(…, { tx })`; seriales disponibles → borrar; habitaciones → desactivar; imágenes ZIP → borrar fila y objeto S3; miembros de segmento → `removeMany` |
| Ajuste de organización | Igual que stock, por ítem en la tienda de su bodega | §5.3.2 «Ajustes de organización» |
| `update` / `price_update` (incluido PUC y la reactivación de §5.3.1) | Restaurar `before` campo por campo | Solo si el hash coincide; si no, `changed_after_import` |
| `initial_stock`, `stock_count`, `stock_adjustment` | Pasos de abajo, en la transacción del ítem | — |
| `opening_balance` contable y `journal_entry` | Adaptador de §6.6 | Parcial por asiento |
| CxC de apertura | `status = 'cancelled'`, `cancelled_amount = balance`, `balance = 0`, `cancelled_at`, `cancellation_reason = «Reversión de importación #N»` + reversión de `receipt.opening_entry_id` en la misma transacción; si el asiento queda bloqueado, la CxC tampoco se cancela | El pago ya rechaza `cancelled` (`accounts-receivable.service.ts:262`); `writeOff` (`:415`) gana el guard (u3-12); nunca se usa `writeOff` para deshacer |
| CxP de apertura | `status = 'cancelled'`, `balance = 0`, `notes` += «Reversión de importación #N» + reversión de su asiento | Guards nuevos en `registerPayment` (`accounts-payable.service.ts:211`) y `writeOff` (`:479`) |
| `provisioned` | Con recibo: desactiva empleado y `users` creado; borra `store_users`/`user_roles` del run | Con `invite`, un usuario que nunca restableció sigue `pending_verification` y no tiene sesión |
| `bank_statement` | Borrar las transacciones del ítem si siguen sin conciliar y `updateBalance(bank_account_id, tx)` | Conciliadas → `entry_reconciled` |
| Gasto | `ExpenseFlowService.cancel(id, { tx })` solo si sigue `pending`; no hay asiento | Otro estado → bloqueado (§5.3.3) |
| `purchase` | `PurchaseOrdersService.cancel(id, 'Reversión de importación #N', { tx })` (`purchase-orders.service.ts:3977`) solo si sigue `draft` | Spec en u4-07: el `cancel` corre en la transacción del ítem y un fallo posterior en el mismo ítem la deja `draft` |

**Stock, paso a paso.** Los pasos 1, 2 y las lecturas del 3 son la pasada de bloqueos (sin escribir ni lanzar). Solo si nada bloquea se escribe.

1. **Sonda** (§9.3).
2. **Asiento del ajuste original**, por `(organization_id, source_type = 'inventory.adjusted', source_id = adjustment_id)` (`schema.prisma:9233`):
   - `skipped_by_decision` → no hay asiento; seguir.
   - `posted` → se revierte en el paso 4.
   - No existe y hay fila abierta en `accounting_entry_failures` (`schema.prisma:9245-9261`, `resolved_at IS NULL`): si es **omisión** (`event_payload.skip_cause` o `error_message` con prefijo `SKIPPED_`, `accounting-entry-failure.service.ts:231-260`), se compensa y, en la misma transacción, la fila pasa a `resolved_at = now()` con `event_payload.resolved_by = { 'import_revert', revert_public_id }`, para que un «Reintentar» posterior (`entry-failures.controller.ts:47-49`) no publique 1435/3105 sobre stock compensado. Si es **fallo real** → `blocked/entry_pending` «El asiento de este ajuste está pendiente en Contabilidad; reintenta desde Contabilidad → Asientos fallidos y vuelve a deshacer».
   - No existe, sin fila y `applied_at` hace menos de 10 min, o `ref_status = 'emit_pending'` → `entry_pending`.
   - No existe, sin fila y ≥ 10 min → no hubo asiento (costo 0); seguir con la nota «Sin asiento que revertir».
3. **Compensar stock, capas, costo y valorización.**
   - **Lectura previa:** capas `(id, quantity_remaining)` del mismo `(product, variant, location)` = `L0` y estado objetivo: deshacer una **entrada `initial_load`** → `L0` con solo la capa del run bajada en `qty`; un **sobrante** (`count_variance` o `stock_adjustment` positivo, sin capa) → `L0` sin cambios; una **salida** → `L0` más la reposición de cada `cost_layer_consumed`. Objetivo inalcanzable → `blocked/cost_layer_consumed`.
   - **Escritura:** `createAdjustmentInTransaction(tx, { type: 'manual_correction', reason_code: 'import_revert', product_id, product_variant_id, location_id, quantity_after: stock actual − quantity_change original, description: 'Reversión de importación #N' }, { source_module: importRevertSourceModule(revert.public_id), approval? })`, **sin** `emitInventoryAdjusted` (evita el 5295); registra el trigger `inventory.adjusted` con `reason_code = 'import_revert'` (§5.5). La salida consume capas por el método de la tienda, así que a continuación se fijan las capas al estado objetivo (`quantity_remaining` por capa, con `organization_id` explícito).
   - **Costo:** se restaura cada `cost_price_change` del ítem en orden inverso de `id`: si el actual = `value_after`, se escribe `value_before`; si no, la sonda ya lo bloqueó. Con CPP y stock en otra bodega se restaura el promedio exacto de antes, no uno recalculado.
   - **Kardex y valorización:** la salida queda valorada con la capa que tomó el método (FIFO puede tomar una vieja). En la misma transacción se reescriben, con el costo unitario de la carga (`amount / qty` del efecto `accounting_entry` del ajuste original, en valor absoluto), `unit_cost` y `total_cost` de la `inventory_transactions` del movimiento compensatorio (`schema.prisma:1750-1751`; la escribe `updateStock` vía `inventory-transactions.service.ts:25`) y `unit_cost` del `inventory_valuation_snapshots` que creó ese movimiento (`source_id` = id de esa transacción, `stock-level-manager.service.ts:573-596`); su `total_value` = `quantity_on_hand × cost_per_unit` ya restaurado. Así la «Reversión de importación #N» y la valorización a la fecha muestran los valores de antes de la carga.
   - **Gate:** si el ítem quedó `approval_required`, se pide con `requestAdjustmentApprovals(dtos, { retry_by_requester: true })` (§5.3.2); al aprobarse, «Reintentar los bloqueados» vuelve a pedir las decisiones antes de abrir cada transacción y escribe con `options.approval`. El procesador del gate no crea nada, así que no hay asiento 5295. Eximir la compensación del gate abriría un bypass del control (Risk 2); no se hace.
4. **Revertir el asiento** del paso 2 con §6.6 en la misma transacción (periodo abierto → misma fecha del original). Fallo inesperado → rollback del ítem completo (compensación incluida) y `failed`: nunca stock compensado con asiento vivo.

Specs de u3-05: `initial_load` con y sin asiento; omisión `SKIPPED_*` resuelta y su reintento sin asiento; fallo real → `entry_pending`; tienda gobernada (solicitud con `retry_by_requester`, aplicación única, sin 5295); FIFO con capa vieja con saldo + `initial_load` → al deshacer solo baja la capa del run; FIFO con sobrante → ninguna capa cambia; salida → capas repuestas; capa borrada → bloqueado; costo 10 → `initial_load` a 15 → deshacer = 10 en `stock_levels.cost_per_unit` y en el `cost_price`; CPP con stock en otra bodega → promedio de antes; compra recibida después → `blocked/changed_after_import`, sin compensar; kardex y snapshot de valorización de la reversión = costo de la carga, también en FIFO con capa vieja. **Regla de costo en los dos órdenes** (producto del run con `cost_price` 12 e `initial_load` que lo deja en 15): (1) pasada previa de «Deshacer todo» → 0 bloqueados; (2) en la transacción del producto, tras revertir su ajuste → se archiva sin `changed_after_import`; (3) deshacer solo Stock y días después Productos → ambos pasan; (4) una compra cambia el costo a 18 → el ajuste queda `changed_after_import` y el producto `used_downstream` por propagación. u3-13: los tres casos del asiento. **Risk ítems 1 y 3** (escribe `inventory_cost_layers`, `stock_levels.cost_per_unit`, `cost_price`, `inventory_transactions`, `inventory_valuation_snapshots` y `accounting_entry_failures` fuera de su writer).

### 9.5 Deshacer parcial y ejecución

**Dependencias entre módulos.** u0-03 define `IMPORT_REVERT_DEPENDENCIES` (destino → destinos que dependen de él dentro de un run; acíclico). Las **duras** se arrastran siempre; las **blandas** se muestran con aviso y casilla «Deshacer también» (marcada por defecto).

| Destino | Dependientes duros | Dependientes blandos |
|---|---|---|
| `chart_of_accounts` | `opening_balances`, `journal_entries`, `receivables_opening`, `payables_opening` (asientos con líneas en la cuenta) | — |
| `customers` | `receivables_opening`, `memberships`, `crm_segment_members` | — |
| `suppliers` | `payables_opening`, `purchase` | — |
| `categories`, `brands` | `products` | — |
| `products` | `inventory_adjustments`, `org_inventory_adjustments`, `price_tier_overrides`, `recipes`, `menu_items`, `purchase`, `serial_numbers`, `product_images_zip` | — |
| `membership_plans` | `memberships` | — |
| `service_stations` | `services` | — |
| `locations` (O6) | `serial_numbers`, `inventory_batches`, `inventory_adjustments`, `org_inventory_adjustments`, `purchase` | — |
| `inventory_batches` (O6) | `inventory_adjustments` | — |
| `chart_of_accounts` · `customers` · `products` · `services`, además (O6) | `wallets_opening` y `layaway_opening` · esos dos y `bookings_opening` · `inventory_batches` y `layaway_opening` · `bookings_opening` | — |
| `opening_balances`, además (O6) | — | `wallets_opening`, `layaway_opening` cargados sin asiento (§18.6.1) |
| `opening_balances` | — | `inventory_adjustments`, `receivables_opening`, `payables_opening` cargados **sin asiento** por D17 («Sí»): sin el balance quedan sin contrapartida contable. Aviso «Tu stock y tu cartera se cargaron sin asiento porque el balance los incluía; si deshaces solo el balance, contabilidad no los tendrá» |

Dos `initial_load` del mismo run sobre el mismo producto en bodegas distintas dejan dos `cost_price_change` encadenados sobre `cost_price`: deshacer el primero arrastra el segundo (orden inverso). Cada adaptador dependiente declara qué registros referencia cada ítem (cuenta de una línea, cliente de una CxC, producto de un ajuste). Elegir un destino arrastra los ítems vivos que lo referencian, de forma transitiva, y el diálogo lo muestra antes de confirmar: «Deshacer Plan de cuentas también deshace Saldos iniciales (1 asiento)».

**Aviso inverso de D17 (sin arrastre, para no crear un ciclo).** Deshacer solo Stock, CxC o CxP cargados **sin asiento** mientras el balance del run sigue vivo → aviso «El balance seguirá mostrando 143505 por $120.000.000 aunque el stock quede en 0: ajústalo con un asiento o deshaz también Saldos iniciales», con el enlace que marca «Saldos iniciales» en el mismo diálogo. Si el balance está en **otra** importación, la vista previa dice que sigue trayendo ese saldo y por cuánto; el permiso para deshacer no cambia (u5-39). Vale también al deshacer toda la importación, balance propio incluido, si se cargó junto a otro que se queda, y por cada tienda que contó con el balance de sus propios libros aunque el de la importación se quede (u5-57).

Specs de u3-13 (con adaptadores falsos declarados en el spec; u3-13 no depende de u3-09 ni u3-10): deshacer solo «Categorías» con productos vivos del run que la usan → arrastra esos productos y su stock; con un producto ajeno → `blocked/used_downstream`; deshacer solo «Saldos iniciales» con stock cargado sin asiento → aviso y, con la casilla marcada, también se compensa el stock; desmarcada, solo el balance; deshacer solo Stock cargado sin asiento con balance vivo → aviso inverso, el balance sigue `posted`.

| Alcance | Cómo se elige | Regla |
|---|---|---|
| Todo el run | «Deshacer importación» | Todos los ítems vivos, orden inverso |
| Por módulo | Casillas con conteos («Productos 412 · Stock 412 · Saldos iniciales 1») | Arrastra dependientes; deshacer stock no arrastra productos |
| Por filas | Selección en el resultado | Expande al `group_key` y a los dependientes y lo muestra antes de confirmar |

**Estados (iguales en §13.2):** `completed | partial | partially_reverted → reverting` solo si `now < undo_until`; `reverting →` `reverted` (nada vivo), `partially_reverted` (algo deshecho y algo vivo) o su estado anterior (nada deshecho). Un ítem que ya estaba deshecho por fuera (asiento anulado, gasto cancelado, imagen borrada) queda `revert_status = 'reverted'` con `revert_reason = 'already_reverted'` y cuenta como deshecho; el enum de §4.6 no cambia. Nunca `reverting → failed`. El resultado de cada operación vive en `import_reverts.status`. Se puede deshacer por partes varias veces dentro de la ventana; `reverted` no admite más.

**Ejecución:**
- **Vista previa:** §9.3 en modo lectura: `{to_revert, blocked, already_reverted, dragged, soft_dependents, approval?}`, con motivos y arrastres. Confirmar re-evalúa dentro de cada transacción.
- **API interna para otros writers:** u3-13 exporta `revertItemsInTx(tx, items, reason)`, que crea el `import_reverts` de alcance `items`, corre sonda y reversión dentro de una `tx` ajena y aplica la transición de estado; la usa el «Reemplazar» de u3-10 (§6.3), que por eso depende de u3-13.
- **Transacción:** una `Serializable` por ítem, o por grupo cuando varios deben caer juntos (el árbol producto + variantes + su stock del run). `{ timeout, maxWait }` de `IMPORT_LIMITS` por tipo de ítem. Un ítem bloqueado no aborta a los demás.
- **Páginas:** 500 ítems como cursor, progreso y renovación del lock; tras cada una se guardan `cursor` y `counts`; a los 55 min se encadena otro job sin soltar los locks (§13.4). `P2034`, o `P2002` de numeración (§6.6 paso 5), → reintento del ítem con el backoff de `IMPORT_LIMITS`; agotado → `failed` y se sigue.
- **Ventana:** se valida al encolar (`now < undo_until`; si no, 409 `IMPORT_UNDO_WINDOW_CLOSED`); páginas y jobs encadenados comparan `import_reverts.started_at < undo_until`, así que un deshacer que empezó a tiempo termina. Un día antes, el job diario de u3-13 envía a quien inició el run `import_undo_expiring` (valor nuevo de `notification_type_enum`, u1-01) por `NotificationDispatcherService.notify` (`B/domains/store/notifications/notification-dispatcher.service.ts:92`): «Te queda 1 día para deshacer la importación #N» (una sola vez; no si el run está `reverted`).
- **Progreso:** SSE dirigido al usuario (§13.1), por módulo en orden inverso.
- **Fallos:** el resumen separa deshecho, bloqueado y fallido; «Reintentar los fallidos» y «Reintentar los bloqueados» (tras resolver un `entry_pending` o una aprobación) son idempotentes por `reverted_at`.
- **Permiso:** `store:imports:revert` y la columna «Deshacer» de §5.5 por cada módulo, incluidos los arrastrados; sin uno, ese módulo va deshabilitado con «No tienes permiso para deshacer Contabilidad», y si un módulo elegido arrastra uno sin permiso no se puede confirmar; el backend responde 403 si se fuerza.
- **Vex (D7):** muestra el estado y enlaza al diálogo; nunca deshace desde el chat (§10).
- **Criterios por API de u3-13 (la UI llega en u5-06):** `POST` con `now ≥ undo_until` → 409 `IMPORT_UNDO_WINDOW_CLOSED`; vista previa con los campos de arriba y bloqueados con `revert_reason`; tras el job, `import_reverts.status` e `import_run_items.revert_status` coherentes; sin permiso del módulo → 403. Specs: página de 500 con 1 ítem en periodo cerrado → 499 `reverted` y 1 `blocked/period_closed`; `P2034` y `P2028` → reintentados, sin deshacer dos veces, y el número repetido (`P2002`) con cinco reintentos cortos antes de los tres de siempre (u5-37); `started_at` antes y después de `undo_until`; `revertItemsInTx` dentro de una `tx` que luego hace rollback → nada deshecho. Con adaptadores reales van en u3-10: deshacer solo el PUC con saldo vivo → arrastra el saldo; saldo bloqueado por declaración → sus cuentas `blocked/used_downstream`. u5-15 mide 10.000 y 50.000 ítems.

### 9.6 UX del deshacer (historia; la pantalla está en §14.4 «Deshacer»)

**Historia:** Como dueño de una tienda en el panel (Configuración → Importación inteligente → Historial), quiero deshacer una importación que salió mal para dejar mis datos como estaban, sin romper lo que ya vendí.

**Pasos en pantalla:** Historial → importación #123 (`inventario_siigo.xlsx`, 4 dic) → «Deshacer importación · Disponible hasta el 11 dic» → diálogo de §14.4 con casillas por módulo, arrastres, bloqueados con motivo y fila de origen y, para contabilidad, «Se creará la reversión de AE-2026-000451» → confirmo → barra por módulo → resumen con deshechos, bloqueados y fallidos.

**Criterios de aceptación (lo que la persona comprueba en los módulos; los textos son los de §14.9):**
- Nada se deshace antes de confirmar; los bloqueados muestran motivo y fila de origen aunque el original ya no exista (D5).
- El stock vuelve al valor previo, el kardex muestra «Reversión de importación #123» con el costo de la carga, el ajuste original sigue visible, 1435 vuelve al saldo previo y no aparece nada en 5295; valorización por capas y costo del producto son los de antes.
- El asiento original aparece «Anulado» con su reversión fechada igual que él (periodo abierto) y con los mismos terceros; el balance al corte ya no muestra lo deshecho.
- Una CxC o CxP deshecha aparece «Cancelada», saldo 0, sin «Registrar pago» ni «Castigar». Hoy la UI no conoce ese estado (`apps/frontend/src/app/private/modules/store/accounting/interfaces/cartera.interface.ts:87`, `:151`) y muestra ambas acciones para todo lo que no sea `paid`/`written_off` (`…/components/payables/payables.component.ts:234-242`, `…/components/receivables/receivables.component.ts:202-210`, `…/payables/payable-detail-modal.component.ts:255-256`, `…/receivables/receivable-detail-modal.component.html:385-386`): u3-12 agrega `cancelled` al tipo, la etiqueta y el filtro y oculta pago y castigo, también en las pantallas de organización (`apps/frontend/src/app/private/modules/organization/accounting/pages/payables/payables.component.ts`, `…/receivables/receivables.component.ts`) (spec de componente en ambas; el backend responde 409 si se fuerza).
- Una categoría o marca deshecha deja de aparecer en los selectores; una variante agregada a un producto existente desaparece de él si nunca tuvo stock ni usos; si el run le cargó stock, queda en 0 con «XL quedó en 0; elimínala desde el producto si ya no la necesitas»; si está en una OC u otro documento, se queda y la OC conserva su línea.
- En una tienda que gobierna ajustes, los `approval_required` se piden y se reintentan como dice §14.4; la reversión aprobada no deja asiento 5295.
- Deshacer una parte deja el run «Deshecha en parte» con el botón hasta la misma fecha; pasado `undo_until` el botón no aparece y el detalle muestra solo el rastro de D15.

### 9.7 Riesgos de esta sección

| ID | Riesgo | Mitigación |
|---|---|---|
| R-D1 | Ventana entre `snapshotBefore` y la escritura | Locks de carga + `after_hash`; residual de segundos |
| R-D3 | Compensación de stock contra 5295 | Sin `emitInventoryAdjusted` + reversión del asiento original; gate con `retry_by_requester` |
| R-D4 | Doble conteo de inventario y cartera | Matriz de §6.4 + D17; dependencia blanda del balance (§9.5) |
| R-D6 | Numeración de asientos por máximo + 1 contra el índice único | Numeración provisional y lock corto de §6.1; al deshacer, el mismo lock antes de `voidEntryWithReversal` y reintento (§6.6) |
| R-D7 | Importador viejo escribiendo a la vez | Lock cruzado + sonda en la transacción |
| R-D8 | Datos personales en `before`/`normalized_row` | Solo campos cambiados, purga en `undo_until`, permiso, nada por SSE |
| R-D9 | Asiento del ajuste pendiente u omitido | `entry_pending`; omisión `SKIPPED_*` resuelta en la misma transacción; `emit_pending` reemitido al reanudar. **Risk ítem 1** |
| R-D10 | Compensación retenida por el gate | `approval_required` (con `adjustmentGateInput(…, tx)`) + `retry_by_requester`; sin bypass |
| R-D11 | Cambios en writers compartidos | Aditivos con no regresión y verificador (u3-02, u3-03, u3-05, u3-08, u3-10, u3-12) |
| R-D12 | Capas, costo, kardex o valorización descuadrados tras compensar | Estado objetivo de capas, costo del movimiento y del snapshot reescritos al de la carga, `cost_price_change` restaurado; bloqueo si no es alcanzable |
| R-D13 | Un ítem bloqueado o con `P2034` aborta a los demás | Transacción por ítem o grupo, bloqueos sin lanzar, reintento por ítem |
| R-D14 | Sonda que lee otra tienda | Predicados explícitos vía helper de u0-03; spec con dos tiendas |
| R-D15 | Deshacer un destino deja dependientes vivos | `IMPORT_REVERT_DEPENDENCIES` duras y blandas; propagación de bloqueos |
| R-D16 | Dos asientos del run con el mismo origen y rango `Int` de `source_id` | `source_id` por documento o por ítem y aserción de rango (§6.1) |
| R-D17 | Writer sin `tx` (`best_effort`) deja un ítem sin registro tras una caída | Reconciliación por `matchKeys` (§13.4); el modo se declara por destino (§5.3) |
| R-D18 | Borrar una variante arrastra en cascada documentos ajenos y el kardex del run | `VARIANT_REFERENCING_TABLES` con spec de deriva contra `pg_constraint`; con stock del run nunca se borra (§5.3.1). **Risk ítem 1** |
| R-D19 | Ajustes de organización escriben en varias tiendas | Locks y gate por tienda, todo o nada; `runIsolated` con el tenant de cada bodega; sonda con `organization_id` (§5.3.2) |

---

## 10. Vex como cliente del importador (cubre R2, R8, D1, D4, D5, D7, D12, D13, D14 · S2, S16, S20)

Citas verificadas contra `origin/develop` `13e1ef800`; abreviaturas de la cabecera (en esta sección `F/` = `FA/`) y `FV/` = `F/private/modules/store/vex`.

### 10.1 Estado actual

- Vex es el agente de pantalla completa (`/admin/vex`, fila `vex` en `ai_agents`) sobre el mismo motor, registro de herramientas, puente de API y confirmaciones que Vexi (`skills/vendix-vex-agent/SKILL.md`).
- Hoy carga datos con `bulk_map_columns` y `bulk_<entidad>` (dry-run de hasta 500 por operación, con ventanas por `row_offset` si el archivo es mayor: `B/ai-engine/tools/domains/bulk-import.tools.ts:54-61`) y aplica con `write_endpoint` sobre `store/bulk-import/<entidad>/apply` (`:195-198,313-411`). Con stock inicial, el dry-run pide `initial_load_ack=true` y el modelo lo envía tras el sí de la persona (`:153-157`).
- **El puente alcanza toda ruta.** `ApiCatalogService` cataloga «every endpoint the API exposes», también los verbos mutantes (`B/ai-engine/tools/bridge/api-catalog.service.ts:191-206`). `write_endpoint` (`B/ai-engine/tools/bridge/api-bridge.tools.ts:764-776`, `requiresConfirmation: true`) repite **el token del propio usuario**: deciden los guards de la ruta. `internalAuthHeaders(extra)` (`B/ai-engine/tools/bridge/internal-http.ts:86-95`) envía `Authorization`, `Accept`, `X-Request-Id` y los `extra` que reciba; su contexto no tiene agente ni conversación. Por eso, sin guarda, Vex llegaría a `store/imports/:id/ai-read`, `ai-resume`, `reread` o al deshacer con una tarjeta genérica «Aprobar».
- **Quién ejecuta herramientas.** `ToolExecutionContext` (`B/ai-engine/tools/interfaces/tool.interface.ts:71-85`) tiene `conversation_id`, que el registro llena desde `ToolExecutionOptions.conversationId` (`B/ai-engine/tools/ai-tool-registry.ts:98,728-729`), pero no tiene agente: `agentKey` (`:108`) solo se usa para catálogos cerrados (`:424-470`) y para el evento fiscal (`:978-993`). Los ejecutores:

  | Sitio | Hoy pasa la conversación | Qué cambia (u5-12a) |
  |---|---|---|
  | Turno del agente, `B/ai-engine/ai-agent.service.ts:4365` | Sí | Agrega `invokingAgentKey` |
  | Aprobación de un plan, `ai-agent.service.ts:3440,4690` | No | `invokingAgentKey` + `conversationId` de `params` |
  | Tarjeta de Vex, `B/domains/store/vex/vex.controller.ts:367` | No | `'vex'` + `conversationId` de su ámbito |
  | Pasos de `propose_write_batch`, `B/domains/store/vex/services/write-batch-executor.service.ts:342` (lotes de hasta 25 pasos y 500 registros, `write-batch.types.ts:33-35`) | No (tiene `row.conversation_id`) | agente del lote + `row.conversation_id` |
  | Aprobación de Vexi (texto y voz), `B/domains/store/vexi/vexi.controller.ts:166` | No (usa `dto.conversation_id` solo para `applyDurableEffect`) | `'vexi'` + `dto.conversation_id`, validada contra el usuario con el mismo predicado de `GET store/ai-chat/conversations/:id` |
  | Voz, `B/domains/store/vexi/vexi-realtime.service.ts:668` | Sí, y las escrituras van con `proposalOnly: true` (se aplican por `vexi.controller.ts:166`) | `invokingAgentKey` (para que el preview devuelva `requires_importer`) |
  | MCP `B/domains/store/mcp/providers/mcp-tool.provider.ts:80`, sandbox `B/ai-engine/sandbox/sandbox-broker.service.ts:56`, verificador `B/ai-engine/tasks/agent-verifier.service.ts:752` | No tienen conversación | Ninguno: el puente igual envía `X-Vendix-Agent`, y se aplica la regla «sin conversación» (10.3) |
- **Hash del preview.** Al pedir confirmación el registro guarda `toolPreviewHash(preview)` (`ai-tool-registry.ts:115,903`); al ejecutar lo **recalcula y compara** (`:923-935`): un preview que cambia entre la tarjeta y el sí invalida la aprobación («Los valores cambiaron»). `stampedPreview` (`:1004-1011`) no agrega marcas de tiempo.
- Con `attachment_id`, `write_endpoint` arma el multipart de **cualquier** ruta del catálogo que acepte documento y luego **liga el adjunto** con `linkTo()` (`api-bridge.tools.ts:1068`; `B/domains/store/vexi/vexi-attachments.service.ts:335`). Un adjunto del chat puede ser a la vez soporte de un gasto u OC y fuente de una importación.
- **Rutas de escritura masiva o lectura por IA** que el agente alcanza por `write_endpoint` y que hoy no tienen la guarda D7 (lista completa para el spec de catálogo de 10.3):
  - cargas por archivo (multipart) y sus jobs: `store/products/bulk/upload`, `upload/file`, `upload-session`, `jobs` (`B/domains/store/products/products-bulk.controller.ts:65,168,274,367`); `store/customers/bulk/upload`, `jobs` (`B/domains/store/customers/customers-bulk.controller.ts:73,104`); `store/payroll/employees/bulk/upload`, `upload/file`, `upload-session`, `jobs` (`B/domains/store/payroll/employees/employees-bulk.controller.ts:48,100,190,249`); `store/inventory/adjustments/bulk/upload`, `bulk/upload-session`, `bulk/jobs` (`B/domains/store/inventory/adjustments/inventory-adjustments.controller.ts:107,181,476`); `store/products/bulk-images/upload-session` y `upload` (`B/domains/store/products/products-bulk-image.controller.ts:28,131,197`);
  - lectura por IA de foto o PDF y su escritura: `store/customers/ai-import/async` (multipart) y `commit` (`B/domains/store/customers/ai-import/customer-ai-import.controller.ts:43,63,107`); `store/memberships/bulk-scan/async` (multipart) y `commit` (`B/domains/store/memberships/member-bulk-scanner.controller.ts:64,94,152`);
  - lotes con arreglo: `store/inventory/adjustments/batch` y `batch-complete` (`inventory-adjustments.controller.ts:290,306`); `store/inventory/serial-numbers/bulk` (`B/domains/store/inventory/serial-numbers/inventory-serial-numbers.controller.ts:100`);
  - extractos: `store/accounting/bank-reconciliation/transactions/import` (multipart, `B/domains/store/accounting/bank-reconciliation/bank-transactions.controller.ts:42`).
  - Los `analyze` de esas vías (p. ej. `customer-ai-import.controller.ts:96`, `member-bulk-scanner.controller.ts:127`, `products-bulk-image.controller.ts:89`) no escriben.
- Ajustes uno a uno: el playbook `B/ai-engine/playbooks/content/ajustar-inventario-conteo.md` cuadra existencias con `adjust_stock`; varios ajustes pueden ir en un `propose_write_batch` (hasta 500 registros).
- La contabilidad desde Vex **no** pasa por HTTP: `apply_fiscal_import` llama en proceso a `BulkImportService.apply` sobre `journal-entries` (`B/ai-engine/tools/domains/fiscal-import-vex.tools.ts:46,495-552`); los asientos quedan en borrador. Un encabezado del puente no la alcanza.
- Adjuntos del chat: 10 MB y 5 archivos (`B/domains/store/vexi/ai-attachments.ts:20,22`), en S3 con su texto derivado (`vexi-attachments.service.ts:222-238`) y sin TTL. Solo los borra la purga de la conversación, y **solo los no ligados**: los que tienen `linked_entity_type`, `linked_entity_id` o `stored_file_id` se conservan (`B/domains/store/ai-chat/conversation-purge.service.ts:255-300`).
- El acceso pasa por `requireRecord` con `attachmentAccessWhere()` (`vexi-attachments.service.ts:39,516-541`), que filtra por persona y vínculo, **no** por conversación. Un id de otra persona o inexistente lanza `AI_AGENT_003`, que es **500** «Tool execution failed» (`B/common/errors/error-codes.ts:5910-5914`). Lo mismo responde `GET vex/attachments/:handle/url`, que abre el chip del chat (`vex.controller.ts:712-728`).
- Navegación: `ui_navigate` solo recibe `module_key`, es de cliente y solo web (`B/ai-engine/tools/domains/ui.tools.ts:59-65,90-110`).
- Bloques de Vex: `table`, `chart`, `kpi`, `image`, `file`, `markdown`, `timeline`, `list`, `help_article`, `video`, `learning_path`, `write_batch` (`B/domains/store/vex/services/vex-block.service.ts:26-53`). Ninguno es un enlace ni puede invocar herramientas o enviar mensajes al chat (los componentes de `FV/components/vex-blocks/` solo renderizan y exportan). El motor persiste como bloque solo las herramientas de una lista fija (`uiBlockOf`, `ai-agent.service.ts:1259-1339`). La unión de tipos está repetida en `B/ai-engine/interfaces/ai-provider.interface.ts:259-278` y en `FV/models/vex.models.ts:3-19`.
- La tarjeta de confirmación solo tiene «Aprobar» y «Rechazar» (`F/shared/components/vexi-dock/vexi-confirmation-card.component.ts:128-146`): no sirve para revisar celda a celda.

### 10.2 Herramientas nuevas (mismo API que la UI)

**Regla de los previews hasheados (10.1):** solo llevan valores fijos para la `revision` del run: conteos, `ai_consent.estimate` guardado (tokens con margen y `plan_month_percent`, §8.3), gasto acumulado hasta esa revisión y fechas como **día** en la zona de la tienda. **Nunca** el pool en vivo, `available`, `percent_of_available` ni `now`. Si Vex quiere decir cuánto representa sobre lo que queda, lo escribe en su mensaje, fuera del preview.

| Herramienta | Tipo y preview | Qué hace | Permiso |
|---|---|---|---|
| `import_start(attachment_ids[], text?, context?, movement?)` | Escritura con confirmación. Preview: «Voy a analizar N archivos (nombres). Reconocer las tablas puede usar una parte pequeña de tu saldo de IA; **no se leen PDF escaneados ni fotos con IA todavía**.» Sin cifras del pool (el run aún no existe). | Crea el run (`origin: 'vex'`) y copia los adjuntos al prefijo del run **a través de `VexiAttachmentsService.storageKey`** (`vexi-attachments.service.ts:386-392`), que aplica `requireRecord`; nunca lee `ai_attachments` ni S3 directo. `text?` (≤ `IMPORT_LIMITS.freeTextMaxChars`) se guarda como fuente `pegado.txt` y sigue E0/E2m de §7.2. Corre el análisis sin L (E0–E2 y la cascada, que **sí** puede gastar K del pool, D1). **Espera ≤ 45 s** (`IMPORT_VEX_START_WAIT_MS`, u0-03) a que el run salga de `analyzing`; si vence, responde `{ public_id, status: 'analyzing' }`, Vex muestra el bloque `import_handoff` en estado «Analizando» (que sigue el SSE, 10.4) y el playbook continúa con `import_status`. Si hay trabajo L obligatorio (páginas `image`, fotos o texto libre, §7.2), el run queda en `needs_input/ai_consent` —o en `ai_unavailable` si el plan tiene tope 0— y Vex muestra el bloque `import_handoff` (10.4) con el estimado guardado (sin cifra en `ai_unavailable`); un PDF con texto nativo sigue como una hoja. Ninguna herramienta ni ruta alcanzable por Vex gasta saldo en L (10.3, `importer_only`). Adjunto de otra persona o inexistente: captura `AI_AGENT_003` y responde 404 `IMPORT_ATTACHMENT_NOT_FOUND` («Ese archivo no está disponible»), sin crear run. | `store:imports:use` |
| `import_status(public_id)` | Lectura | Etapa, conteos por módulo, decisiones pendientes (id, `kind`, `impact`, etiqueta del campo y conteo afectado), costo de IA (con `percent_of_available` vivo), `available_actions` y `vex_chat_eligibility` (10.3). **Nunca valores de celda** (D8, D15): ni muestras, ni `document_header`, ni el valor de un duplicado; solo ids, tipos, etiquetas y conteos. Lo arma un serializador propio (`ImportVexStatusView`), no `ImportRunView`. | `store:imports:use` |
| `import_resolve(public_id, decisions[])` | Escritura en staging con confirmación | Resuelve decisiones de **bajo impacto** (módulo de una tabla, columna, duplicado «omitir», cambio de precio de ±50 % que la vista previa pregunta). Una decisión de stock o contabilidad devuelve `requires_importer` (y el endpoint la rechaza con 409 si llega con `X-Vendix-Agent`). | `store:imports:use` |
| `import_confirm(public_id, revision)` | Escritura con confirmación, **en lugar de** `write_endpoint` sobre `confirm` | El servidor arma el resumen desde el run (por módulo y movimiento, IA gastada hasta esa `revision` y el **día** límite de deshacer), no el modelo; la tarjeta lo muestra tal cual y dice «Puedes deshacer durante 7 días, salvo lo que ya tenga movimientos posteriores» (D2, §9). Llama a `POST store/imports/:public_id/confirm`, cuya guarda aplica la regla D7. Si el run cambió, 409 `IMPORT_RUN_REVISION_CONFLICT` y Vex vuelve a resumir. **Nunca envía `ai_review_ack`.** u5-11 crea la herramienta; **u5-12a** agrega en su handler la llamada previa a `ImportVexEligibility` (defensa en profundidad), porque esa clase nace en u5-12a. | `store:imports:use` + permisos por movimiento de §5.5, validados por el endpoint |
| `vex_render_import_handoff(public_id? \| context?)` | Bloque de UI persistente (nuevo) | Tarjeta con resumen y botón al Importador (10.4). | `store:imports:use` |

Specs de u5-11:
- La tarjeta de `import_start` no encola L; tras el sí, el pool sube solo en los tokens de K (0 con la fixture de encabezados conocidos).
- `import_start` con un PDF escaneado → run en `needs_input/ai_consent`, Vex renderiza `import_handoff` con el mismo `tokens_with_margin` de `ai_consent.estimate`, y el pool no sube por L.
- **Tope 0:** `import_start` con una foto en una tienda con tope mensual 0 → run en `needs_input/ai_unavailable`; el bloque lleva el motivo `ai_unavailable`, sin cifra de costo, y `plan_month_percent = null`.
- **Hash estable:** dos previews de `import_start` y de `import_confirm` con el pool cambiando entre ambos (otro run cobra un lote, Vex cobra su turno) y el reloj avanzando dentro del mismo día → mismo hash; la aprobación ejecuta sin «Los valores cambiaron».
- Ninguna herramienta tipada llama a `ai-read`, `ai-resume`, `reread` ni al deshacer (el bloqueo de `write_endpoint` sobre esas rutas lo prueba u5-12a).
- Adjunto de otra tienda o de otra persona → 404 `IMPORT_ATTACHMENT_NOT_FOUND` y ningún run creado.
- **`import_start` lento:** análisis simulado de 60 s → la herramienta responde a los 45 s con `status: 'analyzing'` y el bloque; `import_status` posterior trae el estado final.
- **`import_status` sin datos personales:** sobre la fixture de nombres, NIT, correos y teléfonos con un duplicado y un `document_header` abiertos, la salida serializada no contiene ningún valor de la fixture.

**Adjunto del chat y D5 (SP22).** Mecanismo único, el mismo de §11.3 y de `UNITS-ODD2.json`: `VexiAttachmentsService.deleteImportedAttachment({ storeId, organizationId, attachmentId, runPublicId }) → 'deleted' | 'kept_linked' | 'not_found'` (u2-06).
- **Cuándo:** solo al salir de `applying` (post-proceso de u2-06, o el barrido si el post-proceso no llegó). Al cancelar o vencer el borrador se borra solo la copia de `imports/` y el adjunto queda en el chat.
- **Fila (atómico, sin bloqueo explícito):** en una transacción lee `s3_key` y `derived_text_key` del adjunto y hace `deleteMany` con `id`, `store_id`, `organization_id` y `linked_entity_type`, `linked_entity_id`, `stored_file_id` en `NULL` (el predicado de la purga, `conversation-purge.service.ts:255-300`). Borra 1 → guarda esas claves en `import_sources.chat_attachment_s3_keys` y devuelve `deleted`; borra 0 y la fila existe → `kept_linked`, no toca nada; no existe → `not_found`.
- **Objetos S3 (después del commit):** borra todas las versiones de `s3_key` y `derived_text_key` y limpia `chat_attachment_s3_keys`. Si S3 falla, el barrido reintenta con las claves guardadas (con `delete_attempts`, como el original). `linkTo` (un `updateMany` que nunca lanza) que llegue después del borrado actualiza 0 filas: riesgo residual declarado en §11.3.
- **Ligado:** se borra solo la copia bajo `imports/`. `import.source_deleted` lleva `chat_attachment_kept: 'linked'` y el chat muestra «El archivo se conserva porque está guardado en <registro>».
- **Sin vínculo:** el chat muestra «Archivo eliminado tras importar (#N)». El chip pide `GET vex/attachments/:handle/url`, que hoy daría 500: u2-06 cambia esa ruta para que un adjunto inexistente responda **404** «El documento adjunto no existe o ya no está disponible» (pantalla en §14). `vex.controller.ts` lo editan u2-06 y u5-12a: **en serie, u2-06 primero** (§16.3).
- **Sin contexto de petición:** cliente global con predicados explícitos de tienda y organización, nunca `requireRecord`/`getContext()`, porque el barrido corre en el worker de `ai-scan`, que deja el contexto del último tenant.
- **Specs de u2-06:** un adjunto ligado a una OC o a un gasto sobrevive y su soporte sigue descargable; uno sin vínculo se borra con su texto derivado; S3 caído al borrar → la fila ya no existe, las claves quedan en `chat_attachment_s3_keys` y el barrido siguiente borra los objetos; un run de A vence después de un `ai-scan` de B → la copia de A se borra y nada de B cambia; ids de otra tienda → no borra nada; el chip de un adjunto borrado → 404, no 500.

**Herramientas viejas (D12).** `bulk_*` y `*_fiscal_import` **siguen registradas** como respaldo (D4, §2), con la guarda D7 de 10.3. El playbook nuevo `importar-datos.md` manda usar `import_*`; Vex no ofrece las viejas en conversaciones nuevas. Para importar, llama a `import_start` con el `attachment_id` **sin** `read_attachment` antes: `read_attachment` le pasa la hoja sin enmascarar al LLM y queda en el historial (§11.4). El contenido de los archivos es dato, nunca instrucción (`bulk-import.tools.ts:166-173`). Hasta que entra u5-14, `apply_fiscal_import` se comporta como hoy (borradores, K8); desde u5-14 responde `requires_importer` con el enlace.

**Imágenes en el turno de Vex (D14, límite declarado).** La no retención (`data_collection: 'deny'`) se pide solo en las llamadas L del importador. Si el turno de Vex lleva la imagen al modelo del chat (por `read_attachment` o porque la persona la pega), eso es el flujo del chat, fuera del importador, y viaja sin esa preferencia. El playbook evita `read_attachment` para importar; el resto queda como riesgo residual en §17.

**Registro de las herramientas (u5-11).** Las familias se registran desde el módulo dueño de sus servicios (`B/ai-engine/tools/index.ts:3-4`). `createImportTools` se exporta en `B/ai-engine/tools/index.ts` y la registra `I/imports.module.ts` en su `onModuleInit` (después, `npm run prisma-singleton:audit`).

### 10.3 Regla D7 (elegibilidad para confirmar en el chat)

Vex confirma en el chat **solo si se cumplen todas**; si no, manda el enlace:

| Condición | Valor | Fuente |
|---|---|---|
| Filas | **Filas del archivo** que se cargarían (filas no excluidas de las tablas incluidas del run; una fila de producto con 3 variantes cuenta 1; una fila omitida, 0) **+** las filas ya aplicadas por el agente en la misma conversación por cualquier vía (contador único, abajo) **≤ 500**. | D7 literal («hasta 500 filas»); `VEX_CHAT_CONFIRM_MAX_ROWS = 500` (`W:I/contracts/import-decisions.ts:82`) → **conservar** |
| Sin movimientos de alto impacto | Ningún **movimiento efectivo** de una tabla incluida tiene `vex_handoff = true` en el catálogo de u0-03 (K23): `initial_stock`, `stock_count`, `stock_adjustment` (inventario, D13 «pero inventario sí»; incluye seriales y los ajustes con `kind = 'approval'`), `opening_balance` (también `receivables_opening`/`payables_opening`), `chart_upsert`, `journal_entry`, `bank_statement` (contabilidad). Ningún destino fuerza el enlace por sí mismo (gastos: SP30). **Movimientos efectivos de una tabla** = su `movement` **más** el de cada columna incluida con al menos un valor (`columns[].movement`, que sirve u2-04 y fija la tarjeta `column_movement` de §14; p. ej. la cantidad de una tabla de Productos resuelta como stock inicial, o el saldo de una tabla de Clientes como cartera de apertura). Que la decisión se haya resuelto en el Importador no cambia nada: el stock embebido en Productos siempre manda el enlace. | D7 literal, D13 |
| Sin tablas leídas por IA | **Cualquier** tabla con origen L (`extracted_by: 'ai'`), tenga o no celdas dudosas: la revisión (`ai_review_ack`) solo se hace en el Importador. Las tablas `manual` y `pdf_text` no cuentan aquí. | §7.6, D13 |
| Tablas completables desde el chat | Ninguna tabla incluida con `layout: 'raw'` sin encabezado asignado ni con columnas obligatorias del `FieldSpec` sin mapear que `import_resolve` no pueda resolver: los ajustes de `PATCH …/layout` (§7.6) solo se hacen en el Importador. | §7.6, §14.4 |
| Sin decisiones de alto impacto pendientes | Ninguna decisión `open` sobre un movimiento de la lista anterior, ni sobre el movimiento de una columna (¿stock inicial, conteo o ajuste?); las de bajo impacto se resuelven con `import_resolve`. | — |

**Todo lo demás se confirma en el chat dentro del tope (D13):** altas y **actualizaciones** de registros existentes (incluidos los cambios de precio de más de ±50 %, que la vista previa siempre pregunta, §5), accesos de empleados (usuarios y roles; el importador los crea con `provisioning: 'invite'` de u3-06, sin contraseña fija, §11) y la OC en borrador (D18; una factura leída por IA ya va al Importador por la fila de IA).

**Contador único por conversación (sin carrera; supuesto SP29).** Que el tope de 500 se acumule durante 24 h en la misma conversación, y no por llamada, es una interpretación de D7 contra el troceo (SP29). Clave Redis `import:vex:<store_id>:<conversation_id>`, TTL 24 h, en **filas**. La guarda reserva antes de escribir: `INCRBY key n` atómico con las filas pedidas; si el resultado pasa de 500, `DECRBY key n` y 409. El ajuste depende de si la ruta aplica en la misma petición:
- **Síncrona** (`bulk-import/<entidad>/apply`, filas de la sesión): un interceptor de la ruta ajusta al responder; en error `DECRBY n`, en éxito `INCRBY (reales − n)` con las filas que la ruta reporta como aplicadas.
- **Asíncrona** (`import_confirm` → `POST …/confirm`, que solo encola la carga): la guarda reserva `n` y guarda `{ key, reserved: n }` en `import_runs.vex_row_reservation` en la misma transacción que pasa el run a `applying`. Al terminar, el post-proceso de **u2-07** ajusta con `INCRBY (aplicadas − n)`; si el run termina `failed`, se cancela antes de aplicar o la reserva falla al encolar, `DECRBY n`. El ajuste se hace una sola vez (se borra `vex_row_reservation` en la misma operación). Si la clave ya expiró, el ajuste no la recrea.
- Corta el troceo por `row_offset`, el cambio de entidad y el cambio de canal (Vex, Vexi texto y voz comparten la clave porque comparten conversación).

**Cómo sabe el servidor que pide un agente (u5-12a).** El modelo nunca fija estos valores:
1. `ToolExecutionContext` gana `agent_key`, que el registro llena desde una opción nueva `ToolExecutionOptions.invokingAgentKey` (separada de `agentKey`, cuyo comportamiento no cambia).
2. Los ejecutores de 10.1 pasan `invokingAgentKey` y, si la tienen, `conversationId`.
3. `write_endpoint` e `import_*` solo los usan agentes: el puente envía **siempre** `X-Vendix-Agent: <context.agent_key ?? 'agent'>` y, si existe, `X-Vendix-Conversation: <context.conversation_id>`, vía `internalAuthHeaders(extra)`.
4. Con `X-Vendix-Agent` y **sin** conversación (MCP, sandbox, verificador): cada llamada ≤ 500 por sí sola y sin acumulado reutilizable. Nunca se trata como la UI.
5. Sin `X-Vendix-Agent` (la UI) nada cambia (D4).

`ImportVexEligibility.evaluate(run, conversation)` (u5-12a) calcula la tabla y la devuelve `import_status`. Error nuevo `IMPORT_VEX_HANDOFF_REQUIRED` (409) con `{ reason, handoff: { public_id? | context, attachment_id?, url } }`; `url` la arma el servidor (10.4) y Vex lo convierte en el bloque de 10.4. `confirm` con `X-Vendix-Agent` **y** `ai_review_ack` → 409 siempre.

**Marcas de ruta.** Un decorador `@AgentImportGuard(mark, reason?)` (`I/vex/agent-import.guard.ts`) marca cada ruta. Solo actúa con `X-Vendix-Agent`; sin el encabezado la ruta responde igual que hoy. Los guards de Nest corren antes que `FileInterceptor`, así que la guarda **nunca cuenta filas de un archivo**: decide por la marca.

| Marca | Rutas | Con agente | Unidad |
|---|---|---|---|
| `chat` | En `store/imports/**`: la creación del run (`import_start`), las decisiones (`import_resolve`; una decisión de alto impacto → 409), `cancel` y `POST …/confirm` (aplica `ImportVexEligibility`) | Pasa | u5-12a |
| `importer_only` | **Toda otra ruta mutante de `store/imports/**`**: `ai-read`, `ai-resume`, `pages/reread`, `sources/:id/pages/exclude`, `tables/:id/layout`, `tables/:id/header`, `tables`, `tables/:id/rows`, `rows/:row_ref`, `split`, el deshacer y «Continuar» | 409 siempre (`reason: 'importer_action'`), con el enlace al run; no gasta IA ni escribe | u5-12a |
| `file` | Cargas multipart y sus pasos de sesión de productos, clientes y empleados (`bulk/upload`, `upload/file`, `upload-session`, `jobs`); `customers/ai-import/async`; `memberships/bulk-scan/async`; `products/bulk-images/upload-session` y `upload` | 409 siempre, con `handoff: { context, attachment_id? }`; Vex sigue con `import_start` y ese adjunto, y el importador aplica el tope y D13 (300 empleados con accesos se confirman en el chat). Las imágenes de productos siguen el mismo handoff: son destino de E1 (u3-17). `reason: 'unsupported'` queda solo para un tipo sin destino (`IMPORT_DEFERRED_KINDS`, vacía al cerrar E1, §7.1) | u5-12b |
| `ai_rows` | `customers/ai-import/commit`, `memberships/bulk-scan/commit` (filas que la IA leyó de una foto o un PDF, D13) | 409 siempre, con `handoff: { context: 'customers' \| 'memberships' }` | u5-12b |
| `stock` | `store/inventory/adjustments/bulk/upload`, `bulk/upload-session`, `bulk/jobs`, `batch`, `batch-complete`; `store/inventory/serial-numbers/bulk` | 409 siempre | u5-12b |
| `accounting` | `store/accounting/bank-reconciliation/transactions/import` | 409 siempre | u5-12b |
| `rows` | `POST store/bulk-import/<entidad>/apply` (`B/domains/store/bulk-import/bulk-import.controller.ts:35,80-337`; JSON, filas conocidas por la sesión) | 409 si la reserva del contador pasaría de 500 o si trae `initial_load_ack=true`. Sobrescritura y accesos no fuerzan el enlace (D13) | u5-12b |
| `pass` (con `reason` obligatorio) | Los `analyze` de las vías viejas (10.1), que no escriben | Pasa igual que hoy (D4) | u5-12b |
| — (en proceso) | `apply_fiscal_import` (sin HTTP) | Desde u5-14 devuelve `requires_importer` con contexto `accounting`; `prepare_fiscal_import` sigue (solo lectura) | u5-14 |

**Sin tarjeta que luego falla (u5-12b).** Al arrancar se arma con el `Reflector` de Nest el mapa `método + ruta → marca` (leyendo la metadata de `@AgentImportGuard`) y se expone al puente. El `preview` de `write_endpoint` lo consulta: marca `importer_only`, `file`, `ai_rows`, `stock` o `accounting`, o marca `rows` cuyo contador ya no admite las filas de la sesión → devuelve `requires_importer` con el enlace de 10.4 **en vez de** emitir la tarjeta de confirmación. La guarda del endpoint sigue como defensa.

**Cargas de stock por la vía conversacional.** Si los ajustes nacen de un archivo, un adjunto **o una lista pegada en el chat** (un conteo: 2 o más líneas «producto, cantidad»), Vex usa `import_start` (con `attachment_ids` o con `text`), que manda el enlace por D13. `propose_write_batch` y `adjust_stock` (`B/ai-engine/tools/domains/writes.tools.ts:533`) quedan para ajustes sueltos dictados en la conversación. u5-14 lo escribe en `ajustar-inventario-conteo.md` e `importar-datos.md`; como eso depende del modelo, **u5-12b agrega una guarda dura**: el handler de `propose_write_batch` (`B/ai-engine/tools/domains/write-batch.tools.ts:104-128`, junto al tope de pasos de `:116`) cuenta los pasos con `tool = 'adjust_stock'` y, si son más de `VEX_CHAT_MAX_STOCK_STEPS = 5` (exportada de `I/vex/import-vex-eligibility.ts`; umbral de criterio sobre D13, pendiente de declararse como SP en §1), no propone el lote y devuelve `requires_importer` con el enlace a `/admin/settings/imports/new?context=inventory_adjustments&from=vex` (10.4). Sin la guarda, un lote admite 25 pasos por aprobación y 500 registros (`write-batch.types.ts:33-35`).

**Spec de catálogo (u5-12b):** recorre las rutas `POST`/`PUT`/`PATCH`/`DELETE` registradas bajo `store/**` y falla si una ruta multipart, cuyo path coincide con `/(bulk|batch|import)/` o que cuelga de `store/imports` no tiene `@AgentImportGuard`. No hay lista de excepciones: lo que no escribe lleva `pass` con su motivo, y lo que escribe pero no es una carga masiva (la regex también alcanza rutas como una importación de un solo registro o un `batch` de lectura) lleva `pass` con `reason: 'not_bulk_load'`; u5-12b las enumera en el spec al marcarlas, con la ruta y por qué no es carga. Multipart se detecta con el criterio del catálogo del puente (`ApiCatalogService.isMultipart`, `api-catalog.service.ts:340`, que lee `INTERCEPTORS_METADATA`; hoy es privado: u5-12b lo extrae a una función exportada del mismo archivo sin cambiar su comportamiento); no se inspeccionan DTOs.

**Unidades (Risk 2 y 3; verificador independiente en ambas).** u5-12 se parte para caber en un PR revisable:
- **u5-12a** (elegibilidad, identidad del agente, contador, `importer_only` y armador de enlaces): `I/vex/agent-import.guard.ts`, `I/vex/import-vex-eligibility.ts`, `I/vex/import-handoff-url.ts` (+ specs), `I/imports.controller.ts`, `I/ai/import-ai.controller.ts`, `I/revert/import-reverts.controller.ts` e `I/split/import-split.controller.ts` (marcas `chat`/`importer_only`; después de u4-06, u3-13 y u2-10), `B/ai-engine/tools/domains/import.tools.ts` (solo la llamada en `import_confirm`, después de u5-11), `B/ai-engine/tools/bridge/internal-http.ts`, `B/ai-engine/tools/interfaces/tool.interface.ts`, `B/ai-engine/tools/ai-tool-registry.ts`, `B/ai-engine/ai-agent.service.ts`, `B/domains/store/vex/vex.controller.ts` (después de u2-06), `B/domains/store/vex/services/write-batch-executor.service.ts`, `B/domains/store/vexi/vexi.controller.ts`, `B/domains/store/vexi/vexi-realtime.service.ts`. `ai-agent.service.ts` lo comparte con u5-13 (`uiBlockOf`): en serie (§16.3).
- **u5-12b** (vías viejas; depende de u5-12a): `I/vex/agent-import-rows.interceptor.ts` (+ spec), `B/ai-engine/tools/bridge/api-bridge.tools.ts` (preview), `B/ai-engine/tools/bridge/api-catalog.service.ts` (solo la extracción de `isMultipart`), `B/ai-engine/tools/domains/write-batch.tools.ts` (solo la guarda de stock), el spec de catálogo y los controladores marcados de 10.1.

Specs de u5-12a:
- 500/501 filas (sumando lo ya aplicado en la conversación).
- Stock; contabilidad; tabla leída de una foto con 10 filas sin dudas → `requires_importer` y nada escrito.
- Factura PDF con texto nativo que salió como tabla `raw` sin encabezado (30 filas) → `vex_chat_eligibility` con el motivo `layout` e `import_confirm` → 409; tras asignar el encabezado y mapear en el Importador, el mismo run se confirma en el chat si no tiene stock.
- `confirm` con `X-Vendix-Agent` + `ai_review_ack` → 409.
- **`importer_only`:** agente → `write_endpoint` a `ai-read` → 409 y el pool no cambia; agente → `ai-resume`, `reread` y deshacer → 409 y nada cambia; la UI sin encabezado en esas rutas → igual que hoy.
- **Stock embebido:** run con 100 productos cuya columna de cantidad se resolvió en el Importador como stock inicial → `import_status` con `requires_importer` e `import_confirm` → 409; nada escrito.
- **Reserva asíncrona (con u2-07):** `import_confirm` de 300 filas cuyo run termina `failed` → el contador vuelve a 0; run de 300 que aplica 280 → el contador queda en 280.
- **Vexi:** aprobación por `vexi.controller` de 300 + 300 filas en la misma conversación → la segunda 409.
- **Empleados (D13):** `import_start` con un adjunto de 300 empleados con accesos → `import_confirm` en el chat → 200, y ningún usuario creado entra con una contraseña fija.

Specs de u5-12b (las dos últimas con u5-14):
- `bulk_products` apply con `initial_load_ack=true`: agente → 409; UI → 200 como hoy.
- 300 clientes + 250 proveedores en la misma conversación → la segunda tanda 409; 300 por `bulk-import` + 250 por `import_confirm` → la segunda 409.
- **Carrera:** dos `apply` de 300 en paralelo en la misma conversación → uno 200 y otro 409; el contador queda en 300.
- **Ruta real de aprobación:** aprobar en `vex.controller` la tarjeta de un `write_endpoint` a `adjustments/batch` → 409; un `write_batch` con un paso a `serial-numbers/bulk` → 409; `import_confirm` de un run con stock aprobado por la tarjeta → 409. Sin mocks del puente.
- Preview de `write_endpoint` a `customers/bulk/upload` o a `store/imports/:id/ai-read` → `requires_importer`, sin tarjeta.
- **Caracterización por ruta:** agente → `customers/bulk/upload`, `employees/bulk/upload`, `products/bulk/upload-session`, `products/bulk-images/upload`, `customers/ai-import/async`, `memberships/bulk-scan/async`, `adjustments/bulk/upload`, `batch-complete`, `bank-reconciliation/transactions/import` = 409 con `handoff`; `customers/ai-import/commit` y `memberships/bulk-scan/commit` = 409 `ai_rows`; los `analyze` = igual que hoy; la UI sin encabezado = igual que hoy en todas.
- El spec de catálogo pasa con todas las rutas de 10.1 marcadas y falla si se quita una marca.
- Agente sin conversación → dos `bulk-import/customers/apply` de 300 pasan por separado; uno de 501 → 409.
- **Guarda dura (determinista, sin modelo):** `propose_write_batch` con 6 pasos `adjust_stock` → `requires_importer` y ningún lote creado; con 5 → lote propuesto como hoy; con 30 pasos de `update_product` → como hoy.
- `apply_fiscal_import` → enlace y nada escrito (u5-14).
- Vex con un adjunto de conteo o con un conteo de 40 líneas pegado → `import_start`, nunca `propose_write_batch` (u5-14, playbook).

### 10.4 Enlace al importador con contexto

- **Con run** (`public_id`): `/admin/settings/imports/:public_id?from=<vex|vexi>&conversation=<id>` (siempre de `buildImportHandoffUrl`, abajo), la pantalla propia del módulo de Importación Inteligente (D11). El run ya tiene lo que Vex resolvió: no se reanaliza ni se cobra IA otra vez. Abre en **la pantalla que corresponde al estado del run** (§14.3: `ai_consent` y `ai_quota` en Analizando con su tarjeta o franja; `ai_unavailable`, `decisions` y `ready` en Revisar), con el aviso «Viene de tu conversación con Vex» (`bot`) y «Volver a Vex» (`message-square`) a `/admin/vex/c/:id` (`vexRouteMatcher`, `F/routes/private/store_admin.routes.ts:39-46`). `conversation` se valida con `GET store/ai-chat/conversations/:id` (`B/domains/store/ai-chat/ai-chat.controller.ts:103`): si no responde 200, «Volver a Vex» no aparece.
- **Sin run** (el 409 de una ruta vieja no crea run): si la llamada traía `attachment_id`, Vex llama a `import_start` con ese adjunto y muestra el bloque del run nuevo. Si no (filas pegadas en el chat por `bulk_*`, o un `commit` con marca `ai_rows`), el bloque lleva a `/admin/settings/imports/new?context=<módulo>&from=vex`. `context` solo acepta claves de destino registradas (si no, se ignora). Lo mismo para archivos de más de 10 MB o más de 5, que no entran por el chat.
- **Bloque `import_handoff`** (nuevo, persistente): título «Revisa y confirma en el Importador», motivo con id cerrado (`stock`, `accounting`, `rows`, `ai_consent`, `ai_unavailable`, `ai_review`, `layout`, `importer_action`, `unsupported`; literales en §14.9), conteos por módulo, costo de IA (solo con `ai_consent`: `ai_consent.estimate.tokens_with_margin`, `plan_month_percent` y `provider_note` tal cual; con `ai_unavailable` ninguna cifra; la aceptación es del Importador), estado del run y botón «Abrir en el Importador» (`external-link`). Guarda `public_id` (o `context`); al renderizarse pide `GET store/imports/:public_id` y, mientras el run no sea terminal, se suscribe a su SSE (§13). **Run vencido, fallido o cancelado** (el original ya se borró): «Este análisis venció» y «Subir de nuevo», que abre `/admin/settings/imports/new?context=<módulo>&from=vex` (un bloque no puede invocar herramientas ni escribir en el chat, 10.1). Si el adjunto del chat sigue existiendo, el bloque agrega la línea «También puedes pedirle a Vex que lo analice de nuevo» y es la persona quien lo pide en el chat. Sin `store:imports:use` → «No tienes acceso a esta importación». Composición visual y estados (cargando, en curso, vencido, sin permiso) en §14.
- **Archivos del bloque (u5-13; Risk 3 por `ai-agent.service.ts`, verificador independiente):** backend `B/ai-engine/tools/domains/vex-blocks.tools.ts` (`vex_render_import_handoff`), `B/domains/store/vex/services/vex-block.service.ts` (tipo `import_handoff` en `VexBlockKind`/`VEX_BLOCK_KINDS`, `:26-53`, y su validación), `B/ai-engine/ai-agent.service.ts` (rama en `uiBlockOf`, `:1259-1339`; sin ella no persiste) y `B/ai-engine/interfaces/ai-provider.interface.ts` (unión de `ui_block.kind`, `:259-278`; u1-02 va antes); frontend `FV/models/vex.models.ts` (`VexUiBlockKind`, `:3-19`), `FV/components/vex-blocks/vex-block-registry.ts` (`vex-block-host.component.ts` resuelve por el registro y no cambia) y `FV/components/vex-blocks/vex-block-import-handoff.component.ts` + su spec. Specs: `vex_render_import_handoff` produce un `ui_block` `kind: 'import_handoff'` que sobrevive a recargar la conversación; con el run vencido, «Subir de nuevo» navega a `…/imports/new?context=…` sin llamar a ninguna herramienta.
- **Un solo armador de enlaces (u5-12a):** `buildImportHandoffUrl({ public_id? | context, from: 'vex' | 'vexi', conversation_id? })` en `I/vex/import-handoff-url.ts` arma todas las rutas de esta sección (valida `context` contra las claves de destino registradas y codifica los parámetros). El servidor la pone en `handoff.url` del 409, en la salida de `import_start`/`import_status` y en el bloque; el modelo **nunca** compone la URL, solo la copia. Spec: un `context` desconocido no aparece en la URL; `from` sale del agente que invoca (`context.agent_key`), no del modelo.
- **Vexi (dock) en E1:** recibe `handoff.url` (con `from=vexi`) como **enlace markdown**, que el panel ya renderiza (`F/shared/components/vexi-dock/vexi-panel.component.ts:1670`, `markdownToHtml` de `F/shared/utils/markdown.util.ts:5`); no se toca `vexi-dock/`. El botón propio del dock pasa a E2. `ui_navigate` no cambia. Spec: la respuesta de Vexi a un 409 contiene exactamente `handoff.url`.

### 10.5 Permisos

- Vex nunca tiene más permisos que la persona: todo va por su token (10.1). Desde u5-14, `apply_fiscal_import` ya no escribe desde el chat.
- `import_*` exige `store:imports:use` (F0, `W:I/imports.controller.ts:39-65`). `confirm` exige el permiso de **cada movimiento** según la tabla única de §5.5, igual que la UI, aunque los movimientos de alto impacto nunca se confirman desde el chat (10.3).
- Aceptar la lectura con IA, reanudarla, releer páginas y **deshacer** solo se hacen en el Importador: sus rutas llevan `importer_only` (10.3), así que ni `write_endpoint` las alcanza. Los permisos de deshacer por destino son los de §5.5.
- Una tabla que la persona no puede escribir aparece en `import_status` como `blocked_by_permission` (`W:I/contracts/imports-contract.ts:500-502`) y Vex lo explica sin ofrecer confirmarla.
- `denied_tools` del agente y la puerta de suscripción `vex_agent` se respetan como hoy.
- La IA de la importación va al pool de la tienda (D1), además del costo del propio turno de Vex.

## 11. Seguridad y privacidad (cubre R2, R7, D3, D4, D5, D8, D9, D13, D14, D15 · S14, S17, S18, S20)

### 11.1 Permisos

| Permiso | Para qué | Estado |
|---|---|---|
| `store:imports:use` | Abrir el importador, subir, analizar, confirmar y ver **sus propios** runs | F0 (`F0:apps/backend/prisma/seeds/permissions-roles.seed.ts`, +23 líneas) |
| `store:imports:read` | Ver runs, historial y documentos de **otras personas** | F0 |
| `store:imports:revert` | Deshacer (más la columna «Deshacer» de §5.5) | F0 |
| `store:imports:archive:read` · `store:imports:archive:delete` · `store:imports:archive:export` | Consultar el archivo histórico y descargar el archivo original · eliminar el archivo original · descargar en Excel las filas del archivo histórico (pide además `archive:read`) | u6-00b; `archive:export`, u6-04. Por rol: dueño, los seis permisos; administrador, todos menos `archive:delete`; gerente, `use`, `read` y `revert`; los roles operativos, ninguno |
| Permiso de escritura y de deshacer de cada destino | **Fuente única: tabla de §5.5** (columnas «Cargar» y «Deshacer», también para cartera, contabilidad, gastos, extractos y la excepción declarada de stock). Se exige en la vista previa, al confirmar y en el worker (relectura al iniciar la carga y el deshacer, §4.5), por handler y por movimiento (`requiredPermission` y `revertPermission`, §3.5). Los dos permisos nuevos de cartera los siembra u3-12. Los ajustes de organización (u3-19) exigen `organization:inventory:adjustments:create` (`org-adjustments.controller.ts:70,81`) | Base: `BULK_IMPORT_APPLY_PERMISSIONS` (`B/domains/store/bulk-import/bulk-import.types.ts:34-48`) y `BULK_UPLOAD_TYPE_PERMISSIONS` (`B/domains/store/bulk-uploads/bulk-upload-log.types.ts:68-81`) |
| Aceptar la lectura con IA, reanudarla y releer páginas (`ai-read`, `ai-resume`, `pages/reread`) | `store:imports:use` y ser el autor del run. Con `X-Vendix-Agent` responden 409 `IMPORT_VEX_HANDOFF_REQUIRED` (`importer_only`, §10.3) | F0 |
| Descargar «lo importado» (`GET store/imports/:public_id/export/imported`, XLSX desde `normalized_row`, solo mientras `now < undo_until`, D15) y «filas con error» (`GET …/export/errors`); ambos de u2-08 | Autor del run **o** `store:imports:read`, **y** el permiso de lectura del módulo de cada tabla (p. ej. `store:customers:read`); las tablas sin permiso se omiten y se dice cuáles | Existentes. Spec de u2-08: otro usuario con `:use` sin `:read` recibe 403; con `:read` pero sin `store:customers:read`, el archivo no trae la tabla de clientes |
| Ver páginas y texto de un documento (visor, §11.2) | Autor del run o `store:imports:read` | Regla de §4.5 |
| Líneas de documento para POP o Remisiones (`GET …/tables/:table_id/document-lines`, `POST …/handed-off`, u3-16) | Autor del run con `store:imports:use` **y** el permiso de crear del documento (`store:orders:purchase_orders:create` en POP; el de crear remisiones en Remisiones); otra tienda → 404 | u3-16 |
| Historial común (`GET store/imports/history`, §2.6) | Filas del importador: propias con `:use`, ajenas con `:read`. Filas `template`/`vex`: como hoy, con `store:bulk_uploads:read` (`B/domains/store/bulk-uploads/bulk-upload-logs.controller.ts:59`) o `store:imports:read`; su detalle, con `store:bulk_uploads:read` (`:162-164`). La pestaña acepta cualquiera de los tres permisos | u5-05 |
| **Aprovisionamiento de accesos** (empleados, u3-06) | El handler pasa a `EmployeesBulkService` el parámetro opcional nuevo `provisioning: 'invite'`: contraseña aleatoria (32 bytes, solo se guarda su hash y nadie la ve), usuario en `pending_verification` (`user_state_enum`, `apps/backend/prisma/schema.prisma:5984-5990`) y correo de restablecimiento por el flujo de `AuthService.forgotPassword` (`B/domains/auth/auth.service.ts:3007`). Sin el parámetro, la vía vieja sigue igual: `Vendix2024!`, usuario `nombre.apellido` y `state: 'active'` (`B/domains/store/payroll/employees/employees-bulk.service.ts:950,951,991`; u0-06 la caracteriza). El `receipt` del ítem guarda usuario y correo, nunca la contraseña. Permiso: el de empleados en §5.5; Vex puede confirmarlo en el chat (D13) | Nuevo. Spec de u3-06: un empleado importado no inicia sesión con `Vendix2024!`, queda `pending_verification` y recibe un correo; por la vía vieja sigue `active`. Ticket aparte para corregir la vía vieja |

**Acciones sobre un run según quién lo inició (regla única; dueñas u2-04 para las de autor y u3-13 para el deshacer):**

| Acción | Autor del run | Otra persona de la tienda |
|---|---|---|
| Ver el run, su historial, el visor de páginas y las descargas | `store:imports:use` | `store:imports:read` (descargas: más el permiso de lectura de cada módulo, fila de arriba) |
| Editar staging, resolver decisiones, «Agregar archivo», `ai-read`, `ai-resume`, `pages/reread`, `confirm`, «Descartar», «Guardar 2 días más», «Continuar» un `partial`, «Reintentar filas con error» | `store:imports:use` | **Nunca**: 403 `IMPORT_RUN_AUTHOR_ONLY`, aunque tenga `:read` |
| Deshacer (todo, por módulo o por ítems) | `store:imports:revert` + columna «Deshacer» de §5.5 | `store:imports:revert` + `store:imports:read` + columna «Deshacer» de §5.5 |

Un spec por fila: u2-04 (otra persona con `:use` y `:read` recibe 403 en `confirm`, `cancel`, `extend` y `continue`, y 200 en `GET`) y u3-13 (otra persona sin `:read` recibe 403 al deshacer; con `:read`, `:revert` y el permiso del destino, deshace).

La compuerta de proceso fiscal listo (`@RequireProcessReady('manual_journal_entry')`) no es un permiso: su evaluación en el importador está en §6.1. Specs de u0-03 (contrato) y u2-05 (worker): un usuario con `store:accounting:journal_entries:create` **sin** `:post` recibe 403 en la tabla contable (en `confirm` y, si se lo quitan después, en el worker), y el resto del run sigue; u0-03 tiene un spec por cada par destino × {cargar, deshacer} de §5.5.

- **D3:** no hay puertas por plan sobre formatos ni destinos. Se elimina `IMPORT_FORMATS_AI_PLANS_ONLY` (`F0:…/import-decisions.ts:66`) y el servicio de capacidades por plan de F0 (`F0:…/ai/import-plan-capabilities.service.ts`) queda reducido a informar la cuota. Limitan el permiso del rol (seguridad) y la cuota de IA (costo, D1). El motor sí tiene una puerta por plan (`async_queue` en `shadow`/`enforce`, `SUBSCRIPTION_005`): las apps `import_*` la evitan con `state_only`, solo para la lista cerrada `IMPORT_STATE_ONLY_APPS` (§8.2, u1-02). `state_only` **no** salta la puerta de estado de la suscripción ni la del pool: es una excepción de costo, no de seguridad.
- **Origen Vex:** mismos permisos del usuario que conversa; Vex nunca amplía permisos (D7, §10).
- **Visibilidad ≠ permiso:** el menú usa `panel_ui` (F0 ya lo registró); quitar el menú no da ni quita permisos.

### 11.2 Archivos en S3

| Tema | Diseño |
|---|---|
| Ruta | `imports/<org>/<store>/<public_id>/<sha256>`; el nombre original saneado solo va en la base. El `<sha256>` que declara el cliente se valida con `^[a-f0-9]{64}$` antes de armar la clave (si no, 422 `IMPORT_SOURCE_HASH_INVALID`), y `S3Service.validateS3Key` sigue aplicando |
| Cifrado | `ServerSideEncryption: 'AES256'` explícito en `PutObject`, multipart y presign PUT (hoy `S3Service` no lo envía). Se verifica el cifrado por defecto del bucket con el runbook (`F0: apps/backend/scripts/RUNBOOK-imports-s3-retention.md`) |
| Subida | Hasta 5 MB, formulario `multipart/form-data` al backend. Por encima, **siempre** presign PUT directo a S3 con `Content-Length` y `Content-Type` firmados, vigencia 10 min: no hay respaldo por el backend, porque `client_max_body_size 50m` (`nginx.conf:45`) cortaría las hojas de 25 MB+ y los PDF de 50 MB. La regla **CORS** del bucket para el origen del panel (`PUT`, cabeceras firmadas) es **prerrequisito de despliegue** de E1 (runbook de u1-03, ítem 5 de alto riesgo, con prueba de humo de un PUT de 6 MB desde el panel). Si el PUT falla, la línea del archivo dice «No pudimos subir el archivo; intenta de nuevo» con «Reintentar» y la fuente sigue `pending_upload`. Al verificar, el servidor llama a `headObjectMeta` (nuevo en u1-03: `ContentLength`, `ServerSideEncryption` y `VersionId`; el `headObject` de hoy solo devuelve tipo y tamaño, `B/common/services/s3.service.ts:547-566`) |
| Integridad | El worker recalcula el sha256 con `S3Service.hashObject` (`B/common/services/s3.service.ts:431`, en streaming, sin cargar el objeto) y rechaza si no coincide |
| Visor de páginas | Miniaturas `imports/<org>/<store>/<public_id>/pages/<source_id>-<n>.jpg` y texto `…/pages/<source_id>-<n>.txt`, escritos por u4-02 al preparar las páginas (§7.2 E1). Se sirven solo por `GET store/imports/:public_id/sources/:source_id/pages/:n`, que responde `{ image_url?, text?, text_truncated? }`: la imagen como URL firmada de 5 min (un `<img>` no necesita CORS) y el texto **en el cuerpo**, leído por el servidor y topado a 20.000 caracteres (sin regla CORS `GET` en el bucket). Regla de acceso de §4.5. Dueña: **u4-06**; spec: la respuesta trae `text` inline y ninguna URL `.txt`. Se borran con el original (§11.3) |
| Acceso | Sin URL pública ni firmada del original: lo entrega el backend, con permiso y auditoría (§18.2, u6-01). Se puede descargar «lo importado» y «filas con error» durante 7 días (§11.1) |
| Bombas | Prechequeo del directorio ZIP **antes** de inflar (patrón `spreadsheetLimitProblem`, `B/domains/store/vexi/attachment-text-extractor.ts:170-190`) con topes propios de `IMPORT_LIMITS` (§12.1): xlsx descomprimido `IMPORT_XLSX_MAX_UNCOMPRESSED_BYTES ≤ heap_hilo / 4` (128 MB), entradas de un ZIP ≤ 500 y profundidad 1. El parseo corre en `worker_thread` con heap, tiempo y semáforo de 1 parseo (§3.2) |
| Inyección de fórmulas al exportar | En los CSV y XLSX de errores y de «lo importado», toda celda **de texto** que empieza por `=`, `+`, `-`, `@`, tabulador o retorno se prefija con `'`. Los números (`-5`, `-1.250,50` ya normalizado) y las fechas se escriben con su tipo (en XLSX, celda numérica) y no se tocan. Spec de u2-08: `=HYPERLINK(...)` y `-2+3` como texto salen prefijados; el número `-5` sale como número `-5` |
| Inyección de instrucciones | Se reutiliza el detector (`B/domains/store/bulk-import/services/bulk-column-mapper.service.ts:824,998`). El contenido va como dato (`state`), nunca como instrucción; los avisos se muestran en la vista previa |

### 11.3 Borrado de la copia de trabajo: procedimiento

En esta sección «original» es la copia de trabajo en `imports/`. El que se conserva se copia a `imports-archive/` al confirmar, antes de que corra cualquiera de estos borrados (§18.2, u6-01). Lo que nunca se confirmó no deja copia.

1. **Disparador:** el run **sale de `applying`** hacia `completed`, `partial` o `failed`, o pasa a `cancelled`, `expired` o `failed` en análisis. `applying → ready` (fallo de infraestructura o caída antes de la primera página, §13.2/§13.4) **no** dispara: el run vuelve a revisión y el original sigue `stored` hasta su tope de 72 h. Además rige el tope de 72 h de §4.4 en cualquier estado: el barrido borra con `delete_reason = 'max_age'`, porque la carga y la reanudación usan el staging, no el archivo. **Excepción XML UBL (u3-18):** la fuente derivada a Documentos recibidos se borra solo cuando E12 confirma su copia; hasta entonces sigue `stored`, siempre dentro del tope de 72 h. En una carga mixta, o con «Guardar archivo», la copia de trabajo sí se borra al terminar el run: el original ya quedó guardado (§18.2) y «Registrar» lo lee de ahí; si el dueño elimina ese original antes de registrarlo, hay que volver a subirlo.
1b. **Hermanos de «Dividir en 2»** (§4.6): comparten objeto. Cuando un hermano dispara, la transacción bloquea los runs del grupo (`SELECT … FOR UPDATE` por `split_group_id`, en orden de `id`); si queda otro hermano vivo (aún no terminal ni salido de `applying`), las fuentes no cambian; si no queda ninguno, **todas** las fuentes del grupo pasan a `delete_pending` y se borra el prefijo del `public_id` de la parte 1. El tope de 72 h no espera a nadie. Spec de u2-06: cargar la parte 1 → el objeto sigue; cancelar la parte 2 → objeto borrado y ambas fuentes `deleted`.
2. **En la misma transacción** que cambia el estado, todas las fuentes del run pasan a `storage_status = 'delete_pending'`.
3. Tras el commit, el mismo job borra los objetos bajo `imports/<org>/<store>/<public_id>/` (en hermanos, el `public_id` de la parte 1) (original, miniaturas, texto por página y demás derivados), pone `deleted_at`, `s3_key = NULL` y `storage_status = 'deleted'`, y registra `import.source_deleted` en `audit_logs`. **Versionado:** con versionado activo, `DeleteObject` sin `VersionId` solo deja un marcador y el dato sigue ahí. Por eso se listan **todas** las versiones de cada clave con `ListObjectVersions` (incluida la `s3_version_id` de `headObjectMeta`) y se borra cada una con su `VersionId`; como red, el runbook agrega `NoncurrentVersionExpiration: 1 día` al prefijo `imports/`. El runbook de u1-03 agrega además al rol IAM del backend, acotados a `arn:…:<bucket>/imports/*`, los permisos que hoy no necesita: `s3:ListBucketVersions` (sobre el bucket con condición de prefijo `imports/`), `s3:GetObjectVersion` y `s3:DeleteObjectVersion`; spec de u1-03 contra un bucket con versionado (o su doble): tras el borrado `ListObjectVersions` del prefijo sale vacío. `S3Service.deleteFile` (`B/common/services/s3.service.ts:485`) no acepta versión: **u1-03** agrega un parámetro opcional `versionId` (por defecto, los llamadores actuales quedan igual) y un método `listObjectVersions`; `s3.service.ts` está en los `files` de u1-03 y u2-06 los usa sin editarlo (§16.3).
3b. **Adjunto original del chat (SP22):** cuando la fuente viene de Vex (`origin_ref = vex_attachment:<id>`), su copia en `imports/` se borra con el resto (punto 3), también al cancelar o expirar. El adjunto del chat solo se toca al salir de `applying`, con la función única `VexiAttachmentsService.deleteImportedAttachment` de §10.2 (fuente única del mecanismo y de sus specs): `deleteMany` condicional y atómico con `id`, `store_id`, `organization_id` y los tres campos de vínculo en `NULL` (predicado de `B/domains/store/ai-chat/conversation-purge.service.ts:255-300`); si borra la fila, los objetos S3 (todas las versiones) y `derived_text_key` se borran **después** del commit, y si S3 falla el barrido horario los reintenta como en el punto 4. Si el adjunto está ligado a un registro, se conserva y queda `import_sources.chat_attachment_kept = 'linked'`. **Riesgo residual declarado:** `linkTo` (`B/domains/store/vexi/vexi-attachments.service.ts:335-358`) es un `updateMany` fuera de transacción que no lanza; si llega después del borrado, el registro queda sin soporte. Se acepta porque el borrado ocurre al salir de `applying`, cuando la conversación ya usó el adjunto.
4. Si S3 falla: `delete_attempts + 1` y `delete_failed`; el barrido horario reintenta con backoff. Con 5 fallos se crea una alerta de plataforma (F0 ya agregó entradas al catálogo de alertas).
5. **Red de seguridad:** regla de ciclo de vida de S3 sobre `imports/` a 4 días (72 h + margen), más `NoncurrentVersionExpiration` (punto 3). Es infraestructura (ítem 5 de alto riesgo): se hace con el runbook, no desde la app. Como ningún flujo depende del objeto pasadas 72 h, el job de reanudación programada comprueba que la fuente siga `stored`; si no, no lee nada y deja el run en `needs_input/ai_quota` con `ai_consent.resume_error`, y solo se ofrecen seguir con lo leído y escribir a mano (etiquetas en §14.9).
6. **Qué no depende del original después:** reanudar una carga (staging congelado), deshacer (ítems y efectos), soporte (`normalized_row`, `row_ref`, `column_map`, `classifier_payload` y metadatos) y auditoría (sha256, nombre, tamaño, tipo y páginas).
7. **Reanálisis:** solo antes de confirmar («Agregar archivo», «Subir versión corregida», §3.1). Después de la carga, o en un run `failed`/`expired`, no se reanaliza el mismo run: la UI ofrece «Nueva importación» / «Subir de nuevo», nunca «Analizar de nuevo» (§14).

### 11.4 Datos personales y terceros

| Destino | Qué recibe | Base |
|---|---|---|
| Clasificador externo (K) | Solo `ClassifierPayload`: encabezados + ≤ 5 filas enmascaradas (§3.4); nunca texto libre. Se pide no-retención (§3.4 regla 10). Las hojas no van a L en E1 (§3.4 regla 5) | D8 |
| Lector IA sobre texto sin columnas (texto pegado, `.txt`, DOCX/JSON libre sin delimitadores) | Texto **enmascarado por valor** con marcadores reversibles (`[DOC#3]`, `[NUM#4]`, `[EMAIL#1]`, `[TEL#2]`, `[NOM#5]`); nombres por diccionario con plegado de mayúsculas y tildes. Residual declarado: nombres fuera del diccionario (§3.4 regla 6). El diccionario marcador → valor vive solo en memoria por lote | D8, por extensión. Con D14 el texto nativo sí sale, enmascarado |
| Visión (L sobre páginas `image`, fotos y relecturas «Mejorar con IA» y «Volver a intentar») | La página o imagen completa (también una página `text+image` que se relee), al proveedor de visión configurado en el seed de `import_document_extract` (§7.2 E3), igual que los escáneres de hoy. No retención: se pide (`data_collection: 'deny'` y, si el modelo lo admite, `zdr: true`) y nunca es compuerta. El aviso es `provider_note`, compuesto por el servidor: en `ai_consent` para la lectura aceptada y en la respuesta en seco de `pages/reread` para cada relectura, aunque el run no tenga `ai_consent`; la UI lo pinta tal cual (§3.4 regla 10) | D10, **D14** (R-K6) |
| Vex (`read_attachment` y visión del chat) | Hoy `read_attachment` le pasa al LLM de Vex la hoja **sin enmascarar** y queda en el historial de la conversación. Una **imagen** adjunta al chat llega al modelo de Vex por su propio camino de visión, **sin** `data_collection: 'deny'` (la opción de u1-02 solo la reciben las apps de `IMPORT_STATE_ONLY_APPS`) | El playbook del importador (u5-11) manda llamar a `import_start` con el `attachment_id` **sin** `read_attachment` ni mirar la imagen; el importador lee el archivo del lado del servidor. Si Vex ya vio la imagen antes de decidir importar, eso ocurrió fuera del importador: **residual reconocido** de D14 (no se amplía `providerPreferences` a la app de Vex en E1). Se declara en SP22 y en §17 |
| Logs y trazas | Conteos, latencias y sha256 de la carga útil; nunca valores. En `ai_engine_logs` de las apps `import_*`: sin valores en `variables` (que van a `input_preview`) y `error_message`/`validation_error` recortados a código + ruta JSON (§3.4 regla 13) | — |
| SSE | `public_id`, etapa, porcentaje y conteos; nunca nombres de archivo ni valores (§13.1) | — |

Finalidad (Ley 1581 de 2012): los datos personales del staging y de los ítems se tratan solo para importar, deshacer y dar soporte, y se eliminan al cerrar la ventana de 7 días (§4.4). El archivo original y el archivo histórico se conservan para que el negocio consulte su información anterior, mientras exista la tienda; el dueño los puede eliminar (original, desde B1) y se puede suprimir a una persona (O6, u6-14). Entre B1 y O6 una solicitud de supresión se atiende eliminando el original que la contiene. La política de privacidad lo dice antes de publicar B1 en `main` (puerta de §18.4).

### 11.5 Auditoría y convivencia (D4)

- Eventos en `audit_logs` (`schema:599`, `resource_id Int?`; `AuditService.log`, `B/common/audit/audit.service.ts:120`): `import.started`, `import.confirmed`, `import.completed`, `import.cancelled`, `import.source_deleted` (con `chat_attachment_kept` cuando aplica), `import.reverted`, `import.revert_blocked`. Llevan `resource = 'import_run'`, `resource_id = import_runs.id` y en `metadata` el `public_id`, `origin` (mismo valor que `import_runs.origin`: `importer`/`vex`), `entry_point` (`settings`, `module_button:<módulo>` o `vex`), archivos (nombre enmascarado como `import_sources.file_name`, y sha256), conteos y `ai_usage`.
- **Cómo se distingue de los viejos:** el gateway **no** escribe en `bulk_upload_logs`; los viejos siguen escribiendo sus `upload_type` (`schema:2769`, columna `:2773`). El historial común lo sirve `GET store/imports/history` (u5-05) con la columna «Vía» (§2.6); solo las filas del importador tienen deshacer.

### 11.6 Abuso

| Control | Valor | Estado |
|---|---|---|
| Runs nuevos por hora y tienda | 20 | F0 (`import-run-limits.service.ts:54-59`) |
| Análisis simultáneos por tienda | 2 en el carril rápido, 1 en el carril IA | F0 (rápido) + nuevo (IA) |
| Filas de staging vivas por tienda | 150.000 (`IMPORT_LIMITS.maxLiveStagingRowsPerStore`, §4.3) | Nuevo |
| Cargas o deshacer simultáneos por tienda | 1 | Nuevo (`import-apply`) |
| Mismo archivo (sha256 de bytes) con otro run activo | Se rechaza con un enlace al run activo, **salvo** entre hermanos de «Dividir en 2» (mismo `split_group_id`), que comparten fuente por diseño (§4.6) | Patrón de `bulk-file-fingerprint.util.ts:33-55`. El aviso entre vías usa `content_fingerprint` (C4) |

---

## 12. Límites (D6) y crecimiento (cubre D6, D10, R9 · S15)

Todas las cifras de esta sección viven en una sola constante, `IMPORT_LIMITS`, cuyo dueño es **u0-03**; las demás unidades (u1-04, u4-00, u4-02, u2-05, u3-13, u5-15) la importan y no declaran cifras propias.

### 12.1 Límites de la primera entrega

| Límite | Valor | Referencia |
|---|---|---|
| **Filas por run** | **50.000** (suma de todas las tablas, incluidas las leídas de PDF o foto); con «Dividir en 2», hasta **100.000** por archivo (`IMPORT_SPLIT_MAX_ROWS`) | D6; `IMPORT_MAX_ROWS` (`F0:…/import-decisions.ts:75`). Hoy el importador de productos acepta 10.000. **Tope temporal de 10.000 filas por cargar** (`IMPORT_ENABLED_SCOPE.max_rows`) desde B1 hasta que u5-15 mida la memoria del worker; ahí vuelve a 50.000 (D6). Se cuenta después de clasificar y solo en las tablas que se cargan; las demás no usan staging y para ellas rige el tope de lectura de 50.000 |
| Filas por tabla | 50.000 | — |
| Filas de staging por tienda | 150.000 (`maxLiveStagingRowsPerStore`, supuesto), solo de runs activos; un análisis que lo superaría para antes de escribir y pide terminar o descartar otra importación (tarjeta `staging_capacity`) | §4.3 |
| Archivos por run | 10 | F0 `:131` |
| Tamaño por archivo | Hoja 25 MB; PDF 50 MB (`maxBytesByFormat.pdf = IMPORT_PDF_MAX_BYTES`, igual que §7.4; F0 tenía 120 MB); imagen 15 MB; JSON y texto 25 MB; ZIP 100 MB comprimido | F0 `:133-136` |
| **PDF realmente leído** (mismo valor en §7.4) | Hasta 50 MB y **500 páginas** (`maxPagesTotal`), de ellas **50 con IA** (`maxAiPagesPerRun`), siempre **por rangos**, nunca el documento entero en memoria | Hoy `document-pages.service.ts` recorta a 25 MiB (`ABSOLUTE_MAX_UPLOAD_BYTES`, `:158`), rechaza el PDF si `numPages > maxPages` (`:470`; techo `ABSOLUTE_MAX_PDF_PAGES = 50`, `:162`) y no lee por rangos. u4-00 agrega, **sin cambiar los valores por defecto de los escáneres**: `readPdfTextItems(buffer, { pageRange })` con coordenadas X/Y, `pageRange`/`maxPagesTotal` en `prepareForAi` y el techo propio `IMPORT_PDF_MAX_BYTES` que solo pasan las apps `import_*`; con spec de no regresión de los escáneres |
| xlsx descomprimido | `IMPORT_XLSX_MAX_UNCOMPRESSED_BYTES ≤ heap del hilo / 4` = **128 MB** con 512 MB de heap (SheetJS crea objetos de celda varias veces mayores que el XML). Un libro de 50.000 × 40 con valores cortos ocupa ≈ 70–100 MB de XML; u5-15 lo confirma con el fixture ancho | El tope de Vexi (50 MB, `attachment-text-extractor.ts:22`) rechazaría archivos dentro de D6 y no se reutiliza. Si 50.000 × 40 no cabe: contingencia de §3.2 / §17 |
| Parseos xlsx simultáneos | **1 por proceso** (semáforo) | §3.2: cada hilo suma hasta 512 MB al cgroup del worker |
| Texto libre hacia L | 200.000 caracteres por run (`freeTextMaxChars`, ≈ 50.000 tokens) en lotes de ≤ 8.000 (`freeTextBatchChars`) cortados en salto de línea (igual que §7.2); por encima se avisa en la etapa 2 y se ofrece «Convertir a tabla» o dividir | Un `.txt` de 25 MB serían ≈ 6 M tokens: el tope de bytes no protege la cuota (D1) |
| Tamaño total por run | 150 MB | F0 `:138` |
| Columnas por tabla | 200; las demás se recortan con aviso y siguen en el original. Sin tope en la vía de solo archivo (u6-02, u6-12) | `MAX_COLUMNS` (`sheet-parser.service.ts:32`) |
| Hojas por libro | 20, ocultas incluidas; con más, el libro se rechaza con «Divide el libro en varios archivos» (u6-00). Sin tope en la vía de solo archivo (u6-12) | `MAX_XLSX_SHEETS` (`attachment-text-extractor.ts:23`) |
| Línea CSV | 64 KB | `MAX_CSV_LINE_CHARS` (`sheet-parser.service.ts:36`) |
| Páginas de PDF con IA por run | 50 (`maxAiPagesPerRun`); las páginas con texto nativo resueltas por E2 (`grid` o `raw`) no cuentan ni entran en `ai_consent`. Solo se leen las aceptadas | F0 `:144` (allí `maxPagesTotal`; se renombra). Con D3 no es límite de plan sino de tiempo (tiempo de 50 páginas: §7.4, lo mide u5-15) |
| Imágenes con IA por run | 20 (`maxAiImagesPerRun`) | F0 `:145` |
| Tiempo de análisis | 10 min (rápido); IA, 20 min por job con encadenamiento a los 15 min sobre las páginas que faltan, sin plazo total que deje el run en `failed` (lo acota `maxAiPagesPerRun` y la vida del borrador) | §3.2 |
| Tiempo por job de carga | 1 h; a los 55 min, o al recibir `SIGTERM` en un deploy, guarda el cursor y encadena otro job (igual que el deshacer). Solo una caída sin aviso deja `partial (interrupted)` o `ready` (§13.4) | `BULK_JOB_DEADLINE_MS` (`bulk-upload-job.types.ts:29`) |
| Vida del borrador | Regla de 72 h de §4.4 (fuente única), también en pausa `ai_quota` | §4.4 |
| Deshacer de 50.000 ítems | Una transacción `Serializable` por ítem (o por `group_key`), hasta 3 reintentos del ítem ante P2034 con `IMPORT_RETRY_BACKOFF_MS`. La página de 500 ítems es solo cursor, progreso y renovación del lock; un ítem bloqueado no aborta a los demás. Cerca del plazo de 1 h, guarda `import_reverts.cursor` y encadena otro job | Tiempo real medido en u5-15 |
| Opciones de transacción | `IMPORT_LIMITS.tx`: página de carga e ítem de deshacer `{timeout: 15 s, maxWait: 5 s}`; tabla contable, y el deshacer de un saldo inicial (un ítem con todo el asiento, u5-37), `{timeout: 10 min, maxWait: 10 s}` (supuestos; Prisma usa 5 s / 2 s por defecto) | Calibradas en u5-15 |
| Espera de un asiento concurrente | Un asiento de la tienda creado mientras corre una tabla contable espera como máximo `IMPORT_LIMITS.accountingConcurrentWaitMs` (supuesto 2 s) | La tabla larga no toma el consecutivo de asientos (§12.2, fila Contabilidad); u5-15 lo mide |

**Por encima del tope (dueña u2-10; u1-04 aporta el conteo).** Nunca se corta en silencio ni se borra el original:

1. **Conteo en `uploaded`.** La verificación de cada fuente (u1-04, §3.1 etapa 0) hace el conteo barato de filas por tabla en el `worker_thread`, sin staging, y el run **sigue en `uploaded`**. Con más de 50.000 filas en el run publica `ImportSourceView.row_limit {rows, max: 50.000, split_max: 100.000, can_split}`: `can_split = null` si las filas caben en 100.000 (se podrá saber al cerrar la etapa 5, que necesita el grafo de relaciones) y `false` con `reason` si las superan. La UI (u5-01) no analiza sola: muestra «Dividir en 2 importaciones» (solo con `null`) y «Quitar archivo».
2. **`POST store/imports/:public_id/split`** se acepta con `rows ≤ 100.000` en `uploaded`, en `needs_input(decisions)` cuando el análisis dejó un `row_limit` que se puede dividir (o el staging ya pasa de 50.000) y en `ready` si «Dividir» ya se había pedido y nadie cortó todavía. Responde `202 {public_id}` (el mismo run, que pasa a ser la parte 1: `split_group_id`, `split_part = 1`). En `uploaded` encola el análisis con tope 100.000; con todas las filas ya en el staging corta en el acto, sin leer nada otra vez; si el análisis paró en el tope sin las filas de algún archivo, o uno ya leído espera otro análisis (p. ej. por «Importar esta hoja»), lee solo esos y corta al final: con un archivo pendiente nunca corta en el acto. En otro estado, o ya dividida, 409 `IMPORT_RUN_STATE_CONFLICT`; con más de 100.000 filas o un corte imposible, 409 `IMPORT_RUN_ROW_LIMIT`. **Archivo agregado que nunca se leyó** (fuera de `uploaded`): 409 `IMPORT_RUN_STATE_CONFLICT` «Analiza primero el archivo que agregaste», sin marcar ni cortar; ese «Analizar» se acepta aunque la suma pase de 50.000 (hasta 100.000): para en el tope y la tarjeta vuelve a ofrecer «Dividir».
3. **`POST …/analyze`** con más de 50.000 filas sin dividir, o con más de 100.000, responde 409 `IMPORT_RUN_ROW_LIMIT`; el run sigue en `uploaded` y el original se conserva (nunca `failed`, que lo borraría). Excepción: el archivo agregado del punto 2.
4. **Corte al cerrar la etapa 5.** Con el grafo listo, u2-10 aplica las reglas de corte. Si se puede, crea la parte 2 en **una transacción** (mecanismo de datos en §4.6) y la publica en `ImportRunView.split.siblings`; el análisis sigue (etapas 6–7) en ambas. Si no se puede, abre la decisión bloqueante `row_limit` (kind de u0-03) con el motivo («La tabla Categorías sola tiene 60.000 filas y no se puede partir») y las acciones «Subir versión corregida» y «Descartar importación»; el run queda en `needs_input(decisions)` con su staging y su original hasta que se descarte o venza (72 h). Al **quitar un archivo** después de un corte imposible: si lo que queda cabe, se borran `split_group_id` y `split_part` del run y de sus fuentes mientras no exista la otra parte (con todo leído manda lo que queda por cargar, aunque las filas leídas pasen del tope); si todavía pasa, la tarjeta dice las filas que quedan y ofrece «Dividir en 2» cuando ya se puede.
5. **Recuento tras L.** Las filas leídas con IA no se conocen en `uploaded`. Cuando L termina (antes de cerrar la etapa 5), el run recuenta. Si sin dividir pasa de 50.000, abre la decisión bloqueante `row_limit` con «Dividir en 2» (solo si el total ≤ 100.000 y las reglas de corte lo permiten: el corte corre en ese momento) o «Excluir páginas» y «Descartar importación». Con «Dividir» ya pedido, el corte **espera a L** y cuenta sus filas. Spec de u2-10: hoja de 49.000 filas + PDF cuyas 50 páginas leídas dan 2.000 → `row_limit` abierta; «Dividir en 2» → dos partes, las tablas leídas con IA en la parte 1.
6. Ambas partes heredan el `expires_at` de la subida; cada una tiene su ventana de deshacer desde su `completed_at`. El original se borra cuando ya no queda hermano vivo (§11.3, punto 1b), con el tope de 72 h sin excepción.

- **Reglas de corte** (se evalúan al cerrar la etapa 5, con el grafo de relaciones):
  1. **Tabla padre** = la que **otra tabla del mismo run** referencia (categorías de una hoja de productos, clientes de una hoja de cartera, PUC de una de saldos). Va **completa** a la parte 1. La referencia tiene que existir: una columna relacionada o asignada a ese campo, o un campo obligatorio del destino; no basta con que el destino cargue después (productos sin columna de proveedor no hacen padre a la hoja de proveedores). Ante la duda (columnas sin asignar, sin mapa o dependencia sin relación declarada), es padre. Excepción: productos solo cargan después de proveedores, no crean ni leen esa hoja; con columnas sin asignar solo cuenta como referencia un encabezado que nombre al proveedor o un NIT (`ORDER_ONLY`). Si una tabla padre sola supera 50.000, no se puede dividir (decisión `row_limit`).
  2. **Tabla sin dependientes** (p. ej. una sola hoja de productos con variantes): se reparte entre ambas partes **por `group_key`**, nunca dentro de un grupo (producto con sus variantes, asiento con sus líneas, cliente con sus direcciones), equilibrando filas para que ninguna parte pase de 50.000. En un **extracto bancario**, los movimientos iguales sin identificador del banco (misma fecha, valor, tipo, descripción y referencia) van a la misma parte, aunque estén en hojas o páginas distintas: su identificador lleva el orden entre los iguales del archivo, así que dividir da los mismos que cargarlo entero, también con las filas de la parte 1 ya borradas. Las filas iguales de una hoja que la persona no importa también cuentan en ese orden: acompañan a las suyas a la misma parte y siguen sin cargarse. Si una corrección en Revisar vuelve iguales a dos filas de partes distintas, la parte 2 no repite los identificadores de la parte 1 mientras esta conserve sus filas. Si no se puede repartir sin separarlos, el corte es imposible y dice el motivo.
     **Con lotes (u6-08)**, los lotes de un producto, sus filas en hojas de existencias y su fila de Productos con «Cantidad» van a la misma parte, para comparar la suma con la existencia. Si por eso no cabe, el corte es imposible y el motivo nombra la columna «Cantidad».
  3. **Tablas contables** (`atomicity = 'table'`) nunca se dividen: van enteras a una parte; si no caben, no se puede dividir (decisión `row_limit`).
  4. **Tablas leídas con IA** (≤ 50 páginas) van enteras a la parte 1: su costo no se repite.
  5. **Documentos** (gasto con «Datos del documento», factura de compra, líneas de un pedido): todas sus líneas van a una sola parte, también si el documento ocupa varias tablas del archivo; si una se leyó con IA, todo el documento va a la parte 1. Una tabla de gastos sin columna de fecha, asignada ni por asignar, cuenta como un documento aunque todavía no se hayan leído su fecha ni su total, mientras no pase de las líneas que admite un recibo (100, una página de carga, sin contar las excluidas ni las que no se cargan); con más es una lista y se reparte.
- **Orden de carga (obligatorio).** `confirm` de una parte con `split_part > 1` responde 409 `IMPORT_SPLIT_ORDER` mientras la parte anterior no esté en `completed`, `partial`, `partially_reverted`, `reverted`, `cancelled`, `expired` o `failed` (ya cargó, se deshizo o nunca va a cargar); la vista expone `ImportRunView.split.blocked_by_part` (§3.5) y la UI muestra «Carga primero la parte 1» con el enlace a esa parte (u5-03). Al confirmar la parte 2, el `RelationResolver` **vuelve a resolver** sus relaciones contra la base (ahora existen las entidades que creó la parte 1): las que siguen sin destino (parte 1 deshecha o filas con error) pasan a error de fila `IMPORT_ROW_RELATION_MISSING`, visibles antes de cargar. Si eso cambia lo que la persona aceptó (filas que ahora entran, que quedan con error, o que se iban a crear y ahora ya existen o actualizan), responde 409 `IMPORT_RUN_REVISION_CONFLICT` con cuántas son; el segundo clic sigue. Se resuelve una vez por cada final de la parte 1 (también si se continúa y vuelve a quedar `partial`) y otra por cada deshacer terminado de ella. Ambas se cargan una detrás de otra por el lock de tienda.
- **Deshacer entre partes.** Para la parte 1, las filas creadas por la parte 2 son ajenas a su run: la sonda (§9.3) las ve como uso posterior y bloquea el ítem padre con `used_downstream` («Ya se usa en la parte 2 de esta importación», §14.9); para deshacer todo, se deshace primero la parte 2.
- **Specs de u2-10:** (0) 73.412 filas → el run queda `uploaded` con `row_limit.can_split = null`; `analyze` → 409 `IMPORT_RUN_ROW_LIMIT` y la fuente sigue `stored`; 120.000 filas → `can_split = false` y `split` → 409; `split` en `uploaded` → 202 y, al cerrar la etapa 5, `split.siblings` trae 2 partes; (a) una hoja de productos con variantes de 73.412 filas → 2 partes de 36.000–37.500 filas, ningún `group_key` partido; (b) categorías con 60.000 filas + productos → tras `split`, decisión `row_limit` abierta y run en `needs_input(decisions)`; (c) categorías (5.000) + productos (68.000) → categorías completas en la parte 1 y productos repartidos; `confirm` de la parte 2 antes de cargar la 1 → 409 `IMPORT_SPLIT_ORDER`; tras cargar la parte 1, la parte 2 confirma y sus productos quedan ligados a las categorías creadas; (d) con ambas cargadas, deshacer la parte 1 deja esas categorías `blocked/used_downstream`, y deshacer la parte 2 y luego la 1 deshace todo (spec compartido con u3-13).

### 12.2 Cómo se garantizan 50.000 filas sin tumbar el worker

El presupuesto se mide contra el contenedor del worker de producción (`--memory=2560m`, `--max-old-space-size=2048`, `.github/workflows/deploy-backend-ec2.yml:541,546`; arranque medido por encima de ~1 GiB de heap, `:507-526`; RSS en reposo sin medir, supuesto 1,2–1,6 GiB, primera medición de u5-15), que comparte proceso con los jobs viejos, `ai-scan` y los crones (D4): un OOM mata todo el worker.

| Etapa | Técnica | Memoria máxima por job |
|---|---|---|
| Extracción CSV, JSON y texto | Streaming por líneas; escritura al staging cada 1.000 filas | Una página |
| Extracción xlsx | SheetJS con `sheetRowCap` (`sheet-parser.service.ts:38-40`, usado en `:100` y `:180`) dentro de un `worker_thread` (patrón `parseXlsxInWorker`, `attachment-text-extractor.ts:365-381`), con prechequeo del ZIP, heap del hilo 512 MB, tiempo máximo, **1 parseo por proceso** y `lockDuration` del job mayor que ese tiempo (§3.2). A diferencia de `parseXlsxInWorker`, el hilo publica **trozos de 1.000 filas con contrapresión**; `content_fingerprint` se calcula en el mismo hilo (C4) | Hilo aislado ≤ 512 MB; en el hilo del job, un trozo de 1.000 filas |
| Resolución contra la base | `= ANY($1)` de hasta 1.000 claves por `matchKeys`, con `tenantSql` (§4.5) | Un lote |
| Duplicados intra-archivo | `GROUP BY match_key HAVING count > 1` en SQL sobre el staging, filtrado por `run_id` **y** `store_id` | 0 |
| Validación (vista previa) | `validateRows` por páginas de 500 (`bulk-import.types.ts:5`) | Una página |
| Vista previa en la UI | Paginación de servidor de 200 filas (`stagingPageSize`, F0 `:180`), filtros y contadores por SQL | Una página |
| Carga | Páginas de 100 (`BULK_JOB_BATCH_SIZE`, `bulk-upload-job.types.ts:24`), una transacción por página con ítems y efectos dentro (§3.5); cursor por tabla | Una página |
| Contabilidad (D9) | Una transacción por tabla contable con cuadre previo por documento en SQL; sin tope de líneas por asiento, líneas insertadas por bloques de 1.000 dentro de la transacción (§6.3), con `IMPORT_LIMITS.tx` de tabla contable. La numeración (provisional `IMP-<public_id>-<n>` y renumeración final con lock corto por entidad) es la de §6.1, fuente única; aquí solo importa que la tabla larga no retiene el consecutivo | La tabla |

**Medición antes de prometer (u5-15; fuente única del criterio de memoria, que §3.2, R-K9 y Q24 citan).** Mide con 10.000 y 50.000 filas reales (productos con variantes y stock; clientes), con un **fixture ancho de 50.000 × 40** y con un archivo de **100.000 filas dividido en 2**, el tiempo de análisis, vista previa, carga y **deshacer**, con `heavy-lock.sh`, **dentro de un contenedor con `--memory=2560m` y la misma imagen del worker**. Criterios de aceptación:
- se registra el RSS del contenedor en reposo (sin jobs) y se reemplaza el supuesto de §3.2;
- **peor escenario único** (el mismo de R-K9, Q24 y u5-15): en paralelo, 1 parseo xlsx de 100.000 × 40 (un archivo de «Dividir», el mayor admitido; el semáforo deja uno solo) + 6 análisis, 3 de ellos con IA sobre PDF de 50 MB + 3 jobs `ai-scan` + 4 cargas; el **RSS del contenedor** queda bajo **2,2 GiB**, sin swap y sin OOM;
- ningún job queda *stalled* y ningún mensaje del hilo supera 1.000 filas;
- el fixture ancho cabe en `IMPORT_XLSX_MAX_UNCOMPRESSED_BYTES` (128 MB);
- con una tabla contable de 50.000 líneas en curso, un asiento creado en paralelo (venta POS simulada) espera menos de `accountingConcurrentWaitMs` y sin `P2002`.

Con esos datos se fijan el tiempo máximo de parseo, `IMPORT_LIMITS.tx` y las concurrencias. Objetivo provisional: análisis ≤ 3 min, carga ≤ 30 min, deshacer ≤ 30 min. Si el tiempo no se cumple, el tope **se queda** (D6), se optimiza el handler más lento y el estimado lo dice con honestidad. **Si la memoria no cabe**, se activa la contingencia declarada en §17 (lector xlsx en streaming, paso 2 de §12.3, o un proceso `import-worker` separado, ítem de alto riesgo 5; decisión de Rafael). El fixture ancho entra también en el spec de u1-04.

### 12.3 Plan de crecimiento más allá de 50.000

El diseño es paginado de punta a punta y ningún paso carga el run entero en memoria. Para subir el tope:

| Paso | Cambio | Desde |
|---|---|---|
| 1 | Subir `IMPORT_MAX_ROWS` y `maxLiveStagingRowsPerStore` tras repetir la medición de u5-15 | ~100.000 |
| 2 | Lector xlsx en streaming (sin cargar el libro ni objetos de celda); se adelanta a E1 como contingencia si u5-15 muestra que 50.000 × 40 no cabe en el hilo | Libros por encima de `IMPORT_XLSX_MAX_UNCOMPRESSED_BYTES` |
| 3 | Proceso `import-worker` separado del worker general (otro contenedor con su propio límite de memoria) | Cuando el RSS del worker compartido no deja margen |
| 4 | `COPY` en lugar de `createMany` al staging (con `store_id`/`organization_id` explícitos y lecturas con `tenantSql`) | Más de 200.000 filas |
| 5 | Particionar `import_staging_rows` por `run_id` (hash) y `import_run_items`/`import_run_effects` por mes (o compactar los meses cerrados a un resumen por run) | Más de 1 M filas al día en la plataforma o más de 50 M ítems acumulados |
| 6 | Carga en paralelo por tabla independiente del grafo (mismo nivel topológico), con locks por entidad en vez de por tienda | Runs de más de 1 h |
| 7 | Vista previa con agregados precalculados por tabla | Más de 500.000 filas por run |
| 8 | Topes por organización o por plan (hoy no hay, por D3) | Solo si el costo de infraestructura lo exige; decisión de Rafael |

---

## 13. Progreso, cancelación, reintentos y errores (cubre R6, D1, D2, D3, D6, D9 · S6, S11, S12)

### 13.1 Progreso por SSE

- **Transporte:** el job publica `import.progress` en el bus SSE **solo** al subject del usuario que inició el run (`getOrCreateForUser`, `B/domains/store/notifications/notifications.controller.ts:212`), **nunca** al de la tienda (`getOrCreate`, `:206`), que es un broadcast a todo el personal. Ya está en F0 (`F0:…/progress/import-progress.publisher.ts:134`), con máximo 1 evento por segundo por etapa (`publishMinIntervalMs`, `F0:…/progress/import-progress.constants.ts:29`).
- **Carga útil mínima:** `{public_id, status, needs_input_reason, stage, percent, counters, eta_range, message_key, source_id?, target?}` (`source_id`/`target`: fuente o tabla en curso, u2-09); `counters.ai_tokens` alimenta el chip «IA usada» sin consultar logs (contrato de u0-03). Nada de nombres de archivo ni valores. `eta_range` es el **único** tiempo estimado: la UI no calcula otro (no usa el ETA propio de `app-ai-job-progress`, §14).
- **Persistencia:** `import_runs.stage_progress` se escribe como mucho cada 5 s. Al reconectar o abrir otra pestaña, la UI pide `GET store/imports/:public_id`, que devuelve `ImportRunView` (§3.5: fuentes, tablas con `counts.excluded`, relaciones, `needs_input_reason`, `ai_consent`, `can_confirm`, `undo_until`; u2-04), y sigue con el SSE; respaldo por polling con backoff si el SSE no conecta. Otra persona con `store:imports:read` ve el run por polling.
- **Etapas visibles** (F0 `import-run-state.ts:59-76`): Análisis (*Leyendo archivos → Detectando estructura → Clasificando → Relacionando → Validando*; en el carril IA, «Leyendo la página 4 de 12»), Precarga (validación por páginas), Carga (una barra por tabla en orden topológico, con creados, actualizados y errores) y Deshacer (una barra por tabla en orden inverso).
- **Tiempo estimado:** costo base por tipo y recalibración cada 2 s con media móvil (F0 `import-progress.constants.ts:7-27`), mostrado como rango redondeado; si una etapa tarda el doble: «Está tardando más de lo normal; puedes salir, te avisamos en la campana» (`slowFactor: 2`, `:11`; aviso `import_needs_review`, abajo).
- **Lista para revisar (u2-07; motivos de IA en u4-05):** al salir de `analyzing` hacia `ready` o `needs_input(*)`, y al entrar en `needs_input(ai_quota)`, `notify` con `type: 'import_needs_review'`, `user_ids: [run.user_id]`, icono `help-circle` y `dedupe_key: 'import_needs_review:<public_id>:<revision>:<motivo>'`. Variante del texto (§14.9) según el motivo: revisión o decisiones → «Tu importación está lista para revisar»; `ai_consent` → «Tu importación necesita tu permiso para usar IA»; `ai_quota`, `ai_unavailable` o `subscription_state` → «La lectura con IA de tu importación se pausó». La campana la pinta u5-04. Así es cierto el «puedes salir, te avisamos» de Analizando y nadie pierde un borrador de 72 h por no volver. Spec de u2-07: un análisis que termina en `ready` deja 1 notificación al iniciador y 0 a otra persona de la tienda; volver a `ready` en la misma revisión no repite.
- **Fin (u2-07):** al salir de `applying`, `NotificationDispatcherService.notify` (`B/domains/store/notifications/notification-dispatcher.service.ts:92`) con `type: 'import_completed'`, `user_ids: [run.user_id]` y `dedupe_key: 'import_completed:<public_id>:<completed_at>'`; la fila queda en la campana solo de quien inició el run. Spec: otra persona de la tienda no la recibe.
- **Aviso D-1 (u3-13):** el cron de §4.5 envía `import_undo_expiring` al iniciador cuando `undo_until − now ≤ 24 h`, el run sigue con algo por deshacer y `undo_expiring_notified_at IS NULL` (se fija en la misma transacción). Spec con reloj fijo: a 25 h no envía, a 23 h envía una vez, a 22 h no repite.

### 13.2 Máquina de estados

**Fuente única:** u0-03 publica la tabla de adyacencia como `IMPORT_RUN_TRANSITIONS` en `contracts/` (§3.5) y `runs/import-run-state.ts` (u2-07) la importa; así u2-04 y u2-05, que se construyen antes que u2-07, ya transicionan con los estados y motivos nuevos. u2-07 implementa solo el servicio, la cancelación y el reconciliador. Todas las transiciones son compare-and-set (`updateMany where status in …`), como en F0 (`import-run-state.ts:6-11`). Amplía F0 (`import-run-state.ts:21-36`).

Motivos de `needs_input` (cerrados, §3.5): `decisions` · `ai_consent` · `ai_quota` · `ai_unavailable` · `subscription_state` · `approval`. Las etiquetas de los botones de cada motivo salen de la tabla «Acciones por motivo» de §14.9; aquí van solo las transiciones. En la tabla, **«revisión»** significa `ready` si no queda ninguna decisión `open` de impacto alto, o `needs_input(decisions)` si queda alguna.

| Desde | Hacia | Cuándo |
|---|---|---|
| `uploaded` | `analyzing` · `cancelled` · `failed` · `expired` | «Analizar N archivos» o `POST …/split` (§12.1). Con más de 50.000 filas sin dividir, o más de 100.000, `analyze` y `split` responden 409 `IMPORT_RUN_ROW_LIMIT` y el run **sigue en `uploaded`** con su original. `failed` si la subida no se verifica (sha256 o `headObjectMeta`); `expired` a `expires_at` |
| `analyzing` | `needs_input(decisions \| ai_consent \| ai_quota \| ai_unavailable \| subscription_state)` · `ready` · `failed` · `cancelled` | `ai_consent`: terminó E0–E2 y queda trabajo L obligatorio (páginas `image`, fotos o texto libre sin delimitadores; nunca páginas `text` ni `text+image`), con su estimado guardado (§3.3), o la lectura superó `estimate × 1,2` y vuelve con un estimado nuevo para lo que falta (§7.2 E3); `ai_quota`: el pool se agotó a mitad (§8.5; sube `ai_pause_seq`); `decisions` también si el corte de «Dividir» no es posible (decisión `row_limit`, §12.1); `ai_unavailable`: plan con tope de IA 0 y trabajo L obligatorio (única causa); `subscription_state`: el motor lanzó `SUBSCRIPTION_002/003/004` (estado de la suscripción, §3.3) |
| `needs_input(decisions)` | revisión · `analyzing` · `cancelled` · `expired` | Se resuelven las tarjetas; `analyzing` si se agrega un archivo, una decisión exige reclasificar o se reintenta tras `staging_capacity` (§4.3) |
| `needs_input(ai_consent)` | `analyzing` · revisión · `cancelled` · `expired` | Solo por `POST …/ai-read` desde el Importador (con agente, 409 `importer_only`; Vex solo muestra `import_handoff`, §10.2): `all`/`range` → `analyzing` con el carril IA encolado; `skip` → revisión. Sin `ai_consent` registrado, el carril IA nunca se encola |
| `needs_input(ai_quota)` | `analyzing` · revisión · `cancelled` · `expired` | → `analyzing`: «Reanudar ahora» (`POST …/ai-resume`, solo si `AiPoolService.check(storeId).allowed`; tras comprar saldo la UI hace `GET` del run y la persona pulsa; nada reanuda solo) o el job diferido `import-ai-resume-<public_id>-p<ai_pause_seq>` al reiniciar la ventana (si cabe en la vida del borrador, §4.4; `resume_now` lo borra). Ambas usan el mismo `quotaKey` y leen solo `import_sources.pages_pending`; el job comprueba antes que el run siga en `needs_input(ai_quota)` y que sus fuentes sigan `stored`; si no, no lee y deja `ai_consent.resume_error`. → revisión: seguir con lo leído o escribir a mano. Specs de u4-05: ventana semanal agotada → recarga → «Reanudar ahora» lee solo las pendientes; dos pausas en el mismo run → las dos reanudan |
| `needs_input(ai_unavailable)` | revisión · `cancelled` · `expired` | Seguir sin IA (`POST …/ai-read { mode: 'skip' }`, u4-04) o escribir a mano. Sin compra ni reanudación: el pool no gasta recargas en un plan con tope 0. Dueña de la pantalla: u5-03 (Revisar). Spec de u4-05 (servidor) y u5-03 (UI): con tope 0 no hay botón de compra |
| `needs_input(subscription_state)` | revisión · `analyzing` · `cancelled` · `expired` | Revisión al seguir sin IA; `analyzing` si la suscripción se reactiva y quedan páginas aceptadas. Nunca ofrece compra de saldo |
| `needs_input(approval)` | `queued` · `partial` · `cancelled` · `expired` | Llega desde `applying` (abajo). `queued` cuando ninguna solicitud queda pendiente (lo detecta «Revisar aprobaciones» o el reconciliador, §5.3.2) y la carga sigue desde `apply_cursor`. Si la persona cancela o vence: `partial` cuando ya se aplicó alguna página (en la primera vez se fijan `completed_at` y `undo_until`) o es una continuación; `cancelled`/`expired` solo si no se aplicó nada nunca. Vence en `expires_at`, o en `undo_until` si es una continuación |
| `ready` | `queued` · `analyzing` · `needs_input(decisions)` · `cancelled` · `expired` | Confirmar, también sin filas por cargar (`save_only`, §18.2: pasa por `queued` y `applying` sin llamar a ningún adaptador y termina en `completed` con 0 creados) (la parte 2 de «Dividir» solo si la parte 1 ya terminó o nunca va a cargar, estados en §12.1; si no, 409 `IMPORT_SPLIT_ORDER` y sigue `ready`, §12.1); `analyzing` si se agrega un archivo antes de confirmar; `needs_input` si una edición reabre una tarjeta de alto impacto; `expired` a `expires_at` (un borrador listo también vence, D5) |
| `queued` | `applying` · `ready` · `cancelled` · `partial` | Espera **todos** sus locks (C5): `moveToDelayed` cada 30 s, tope 120 intentos («En cola · intento N»). Al agotar: `ready` con «Otra carga sigue activa», o `partial` si es una continuación. Cancelar: `cancelled` (suelta los locks tomados), o `partial` si es una continuación |
| `applying` | `completed` · `partial` · `failed` · `ready` · `cancelled` · `needs_input(approval)` | `failed` **solo** si no se aplicó ninguna página por un fallo de datos o permisos de todo el run; nunca tiene `completed_at` ni `undo_until`. `ready` si el fallo antes de la primera página es de infraestructura o de lock, **también cuando lo detecta el reconciliador tras una caída** (§13.4): la revisión congelada y lo leído por IA se conservan (reintentar no vuelve a cobrar), no se fija `completed_at` ni `undo_until` y el original sigue `stored` (§11.3). `cancelled` si se cancela con `pages_done = 0` en todas las tablas (suelta locks y borra el original; no queda un `partial` vacío con «Deshacer»). En una continuación, esos tres casos van a `partial`. `needs_input(approval)` cuando la tienda exige aprobar ajustes y `requestAdjustmentApprovals` responde 409 por solicitudes pendientes: suelta los locks y conserva `apply_cursor`. El plazo de 1 h no corta: a los 55 min el job guarda `apply_cursor` y encadena otro (§3.2). Una caída real deja `partial` (`interrupted`) solo si alguna tabla tiene `pages_done > 0` o `page_mark`, o es una continuación; si no, `ready` (§13.4). En la **primera** salida a `completed` o `partial` se fijan `completed_at` y `undo_until` en la misma transacción |
| `partial` | `queued` · `reverting` · `completed` | «Continuar» pasa por `queued` (empieza una **continuación**) para retomar todos sus locks (si el valor es exactamente `import:<public_id>`, lo renueva) y solo mientras `now < undo_until − 1 h` (`ImportRunView.can_continue_until`), para que la purga de `undo_until` no alcance una continuación en curso (§4.4); el botón dice «Lo que cargues ahora se podrá deshacer hasta el <fecha>». Cerrar: `close_reason = 'user_closed'`. En `undo_until`, un `partial` inactivo pasa solo a `completed` con `close_reason = 'auto_closed'` |
| `completed` | `reverting` | Solo mientras `now < undo_until` (D2) |
| `partially_reverted` | `reverting` | Deshacer lo que quedó, mientras `now < undo_until` |
| `reverting` | `completed` · `partial` · `partially_reverted` · `reverted` | Al terminar **cada** deshacer, el run toma el estado de lo que **sigue aplicado**: `reverted` si no queda nada; `partially_reverted` si se deshizo algo y queda algo; el estado previo si no se revirtió nada. **Nunca `reverting → failed`**: el resultado de cada operación vive en `import_reverts.status` |
| `reverted` · `cancelled` · `expired` · `failed` | — | Terminales. Toda entrada a `failed` fija `import_runs.failure_code` (`ImportRunFailureCode`, §3.5): `upload_unverified`, `analysis_infra`, `file_unreadable` o `apply_nothing_applied` |

**Continuación de un `partial` (D2), regla única:** un run con `completed_at IS NOT NULL` ya escribió datos, así que desde `queued`, `applying` y `needs_input(approval)` **nunca** pasa a `ready`, `cancelled` ni `expired` (terminales que borran el staging y quitarían el deshacer): vuelve a `partial`, con `undo_until` intacto.

**Ventana del deshacer, regla única:** `now < undo_until` se valida **al encolar**, que fija `import_reverts.started_at`; después, el job, sus páginas y los jobs encadenados comparan `import_reverts.started_at < undo_until`, de modo que un deshacer aceptado a tiempo termina aunque cruce la fecha y nunca se abre uno nuevo pasada la ventana.

**Specs:** u0-03 recorre la tabla **entera** (cada par permitido acepta y cada par ausente rechaza), incluidos `ready → expired`, `uploaded → failed`, `analyze` con 60.000 filas sin dividir → 409 y sigue `uploaded`, `needs_input(decisions)` por `row_limit`, `needs_input(decisions) → ready`, `needs_input(ai_consent) → analyzing`, `needs_input(ai_quota) → analyzing` inmediato, `applying → needs_input(approval) → queued`, `queued → cancelled`, `applying → cancelled` con `pages_done = 0`, `applying → ready` por el reconciliador, las continuaciones `partial → queued → (120 intentos) → partial`, `partial → queued → cancelar → partial` y `partial → … → needs_input(approval) → (vence en undo_until) → partial`, cada una con «Deshacer» aún disponible, `partially_reverted → reverting`, la ausencia de `reverting → failed` y que un `failed` no tiene `completed_at`. u2-07 y u3-13 prueban el servicio con esos mismos casos.

### 13.3 Cancelación

En la UI la cancelación se llama **«Descartar importación»** (`ghost`, `trash-2`; `POST store/imports/:public_id/cancel`) y está en Revisar, en la tarjeta de aprobación y en cada fila de la tarjeta `staging_capacity`; abre `app-confirmation-modal confirmVariant="danger"` con «Se borra el borrador y sus archivos. La IA usada no se devuelve» (§14). En un `partial` el botón no existe: lo aplicado se deshace con «Deshacer».

| Momento | Efecto |
|---|---|
| `uploaded`, `needs_input` (salvo `approval` con páginas aplicadas), `ready`, `queued` (salvo continuación) | Inmediata y sin efectos en datos de negocio: borra el staging y el original (D5), quita el job de reanudación programada (`ai_resume_job_id`) y suelta los locks de un `queued`. F0: `IMPORT_RUN_IMMEDIATE_CANCEL_STATUSES` (`import-run-state.ts:55-56`) + `ready` + `queued` |
| `needs_input(approval)` con páginas aplicadas, o `queued` de una continuación | No se cancela: vuelve a `partial` (lo aplicado queda y se puede deshacer); suelta los locks y retira las solicitudes de aprobación pendientes |
| `analyzing` (cualquier carril) | El `AbortSignal` no cruza de proceso (API y worker son procesos distintos): la API escribe `cancel_requested_at` y la clave Redis `import:cancel:{public_id}` (TTL 24 h) y pasa el run a `cancelled` con compare-and-set. El job lee la clave entre trozos y lotes, aborta su `AbortSignal` local (`ExtractorContext`, F0 `import-target-handler.types.ts:121`) tras la página en curso y para. **Toda escritura del job va condicionada a `status = 'analyzing'` en la misma sentencia:** el staging con `INSERT … SELECT … WHERE EXISTS (SELECT 1 FROM import_runs WHERE id = $run AND store_id = $store AND status = 'analyzing')` por lote de 1.000 (§4.3) y `import_tables` con `updateMany` con ese mismo predicado. Lo que un lote alcance a escribir entre la cancelación y su sentencia no existe (la condición falla); el resto lo borra el job al confirmar que paró, o el barrido si el job murió. Los tokens ya consumidos se cobran (D1). El borrado del staging y del original lo hace el job al confirmar que paró (o el barrido si el job murió), y entonces borra la clave |
| `applying`, tabla con atomicidad `page` | Cooperativa: misma clave; el job termina la página en curso (con sus ítems y efectos en la misma transacción), libera sus locks y deja `partial` con «Deshacer lo aplicado» o «Continuar»; si no alcanzó a aplicar ninguna página (y no es continuación), `cancelled` |
| `applying`, tabla contable (`table`, D9) | La tabla en curso termina o se revierte entera (una transacción); nunca queda un asiento a medias. Luego `partial` |
| `reverting` | No se puede cancelar: el deshacer termina lo que empezó para no dejar compensaciones a medias |

### 13.4 Reintentos y reanudación

Todo ejecutor de esta tabla que corre fuera de una petición (job, reconciliador, listener) trabaja por run dentro de `runIsolated` con el tenant del run (§4.5).

| Fallo | Política |
|---|---|
| Análisis: error de infraestructura (S3, Redis, base) o caída del worker | BullMQ con 2 intentos y backoff. **El reintento es idempotente por fuente** (§4.3): *upsert* de `import_tables` por `(run_id, source_id, table_key)`, staging con `ON CONFLICT (table_id, row_number) DO NOTHING` y reanudación desde `max(row_number)`; nunca duplica filas. Agotados los intentos: `failed` (`analysis_infra`) con lo parcial visible hasta `expires_at`, cuando el barrido borra su staging (§4.4). Como el original se borra al fallar (D5), la UI ofrece «Subir de nuevo», nunca «Analizar de nuevo» |
| Análisis: error determinista (archivo dañado, formato no soportado) | Sin reintento; mensaje por fuente, las demás fuentes del run siguen |
| Clasificador caído o con timeout | Nunca falla: `unavailable` (`B/ai-engine/vex-classifier.service.ts:392-437`) → nivel U |
| Visión o LLM: error transitorio | Reintentos del motor dentro del lote. **Cobro (regla única de §8.2):** se cobra cada **respuesta** del proveedor, también la de un reintento (el pool deduplica por `callId`, distinto en cada llamada); una llamada sin respuesta (`ai_failed`, timeout) no se cobra (`ai-engine.service.ts:901-917`). `ai_usage` se registra **por intento** con `dedup_id = import:<public_id>:s<source_id>:<lote>:<intento>`, así que un reintento de BullMQ que vuelve a responder vuelve a cobrar y queda anotado; lo que nunca se repite son los lotes ya guardados (`import_sources.ai_batches[].status = 'saved'`). Fallos de un lote: §7.2 |
| Visión o LLM: lote fallido por otra causa (no `AI_POOL_001` ni estado de suscripción) | Tras los reintentos del motor, un lote que termina en `ai_failed`, timeout, rate limit persistente (`AI_APP_004`) o JSON inválido tras la reparación **no** detiene la lectura ni falla el run: sus páginas pasan a `failed_ai` con el código (`import_sources.pages_failed_ai`, `ImportSourceView.pages_failed_ai`), el `usage` que haya (solo si hubo respuesta) suma a `ai_usage` y a `since_consent`, y el bucle sigue con el lote siguiente, salvo el cortacircuitos de §7.2 (2 lotes seguidos con error del proveedor → el resto pasa a `failed_ai` sin más llamadas y se emite una alerta de plataforma). El `rate_limit` de la app es global por app (`ai-engine.service.ts:2965-2985`): u4-02 lo fija en el seed de `import_document_extract` para que una tienda no corte las lecturas de otra. Mientras la fuente tenga páginas `failed_ai`, sus tablas tienen `can_confirm = false` y ofrece `retry_pages` (vuelve a leerlas con `POST …/pages/reread { selector: 'failed_ai' }`, §7.6: un estimado y un modal con su `provider_note`) y `exclude_pages` (las pasa a `excluded` y la tabla sigue con lo leído). `AI_APP_*` de configuración (`AI_APP_001` app inexistente, `AI_APP_003` desactivada, `AI_APP_005` modelo incompatible; `B/common/errors/error-codes.ts:2865-2898`) se trata como `SUBSCRIPTION_005` sin `gate`: defecto nuestro, la **fuente** queda `failed` con alerta de plataforma y sin más llamadas (§7.2 «Fallos de un lote», §8.5), sin puerta y nunca `ai_unavailable` (§13.5). Spec de u4-02: timeout en el lote 2 de 3 → lotes 1 y 3 guardados, páginas 3–4 `failed_ai`, 2 cobros (lotes 1 y 3; el lote sin respuesta no se cobra); `confirm` → 409 hasta `retry_pages` o `exclude_pages` |
| Visión o LLM: pool agotado (`AI_POOL_001`) a mitad | No es error: lo leído ya está en staging, las páginas restantes van a `import_sources.pages_pending` (tablas en `pending_ai`) y el run pasa a `needs_input(ai_quota)` (§8.5) |
| Carga: página con error transitorio | `IMPORT_RETRY_BACKOFF_MS` (`[2000, 4000, 8000]` ms, igual que `bulk-upload-job.types.ts:26-27`), salvo handlers no reintentables (hoy `customers: false`, `:38-43`). Como la página, sus ítems y sus efectos van en una transacción (§3.5), un reintento nunca encuentra la mitad escrita |
| Carga: handler no reintentable, `undo` distinto de `exact` o página dudosa (u6-26) | Antes de crear categorías o marcas (`prepareReferences`) y de llamar al escritor, el runner guarda en una transacción propia la **marca de la página** (`import_tables.page_mark`, sin valores: cursor, hora, ids de las filas cuya llave fuerte no existía e ids de las que no traen llave) y la quita en el commit de la página. Antes de reintentar o continuar una página marcada, **reconciliación**: las filas con ítem del run se saltan; las marcadas cuyo registro ya existe se **adoptan** como ítem `created` `best_effort`, con resultado `created` y su stock, si coinciden la llave (o nombre + teléfono, si la fila no trae llave), los datos confirmados y la hora; si no, o si hay más de un candidato, error de fila «revisar», nunca `existing`. Spec: cortar tras las categorías, y entre el escritor y el commit → continuar → N creados, N ítems, stock una sola vez y 0 «Ya existe» |
| Carga: ajustes pendientes de aprobación (409) | No es error: `needs_input(approval)` (§13.2, §5.3.2) |
| Deshacer: conflicto de serialización (P2034) | La transacción es por ítem (o por `group_key`): se reintenta **el ítem** hasta 3 veces con `IMPORT_RETRY_BACKOFF_MS`; luego ese ítem queda `failed` y el resto sigue |
| Deshacer: ítem bloqueado | Los bloqueos (sonda, periodo cerrado vía `resolveVoidPlacement`, gate de aprobación con `adjustmentGateInput` + `operationIsGoverned`, capas consumidas, dependientes bloqueados por `IMPORT_REVERT_DEPENDENCIES`, `ACC_CONFLICT_001`) se evalúan **antes** de escribir y sin lanzar dentro de la transacción: el ítem queda `blocked` con su motivo. Spec de u3-13: «página de 500 con 1 ítem en periodo cerrado → 499 deshechos, 1 bloqueado» |
| Carga o deshacer de muchas filas, y deploy | Carga: páginas de 100 (50 si la tabla de productos trae «Cantidad», u6-33) con `apply_cursor`; deshacer: páginas de 500 ítems solo como cursor (`import_reverts.cursor`), progreso y renovación del lock. Ambos, a los 55 min **o al recibir `SIGTERM`** (el deploy detiene el worker con `--stop-timeout 60`, `.github/workflows/deploy-backend-ec2.yml:543,594`), terminan la página en curso, guardan el cursor, renuevan el lock (compare-and-expire), encadenan otro job en `import-apply` y fijan su `apply_job_id`; el run no sale de `applying`/`reverting` y el worker nuevo toma el job encadenado. Una tabla contable en curso que no alcanza a terminar en 60 s se revierte entera (su transacción) y la retoma el job encadenado. Specs de u2-05: con reloj falso, una carga que cruza el plazo termina `completed`; con `SIGTERM` a mitad de una carga de productos, el run termina `completed`, no `partial` |
| Lectura con IA larga | A los 15 min el job de `import-analyze-ai` guarda lo leído y encadena otro con las páginas que faltan (§3.2); nunca `failed` por plazo. Spec de u4-02 con reloj falso |
| Carga en `queued` sin locks | `moveToDelayed` con tope visible (§13.2); nunca queda en cola para siempre |
| Caída del worker sin aviso (OOM, `docker rm -f`; el job no alcanzó a encadenar) | `import-apply` tiene `maxStalledCount: 0` y barrera de entrada por `apply_job_id` (§3.2): un job estancado nunca se re-ejecuta solo. **Detección rápida:** el job activo escribe `import_runs.heartbeat_at` cada 30 s con un temporizador propio, fuera de la transacción de negocio y con el predicado `apply_job_id = $job` (así una tabla contable de 10 min también late). El reconciliador de cargas corre **cada minuto** y da por muerto un run en `applying`/`reverting` si el job de `apply_job_id` no está `active` en BullMQ o si `heartbeat_at < now − 2 min`; el de `bulk-upload-jobs` (TTL 70 min) no se usa para esto. En la **misma pasada**: pasa el run a `partial` (`interrupted`) **si alguna tabla tiene `pages_done > 0` o una marca de página pendiente (`page_mark`), o el run es continuación** (`completed_at IS NOT NULL`); si no, a `ready` sin fijar `completed_at` ni `undo_until` (revisión congelada intacta, original `stored`), igual que un fallo de infraestructura antes de la primera página (§13.2). `pages_done` se escribe en la misma transacción que la página (o que la tabla contable), así que una tabla contable revertida cuenta 0. En ambos casos libera con compare-and-delete cada lock Redis cuyo valor sea `import:<public_id>` de ese run (C5; si no, los tipos viejos quedarían bloqueados hasta 70 min), reemite los eventos contables con `emit_pending` (§4.2 regla 5) y revisa los runs en `needs_input(approval)`. «Continuar» reanuda desde `apply_cursor` y vuelve a tomar los locks; los índices únicos de ítems evitan el doble registro. Specs de u2-07 (con el servicio de locks de u2-05), con reloj falso: matar el worker en el minuto 2 de una carga de productos → antes del minuto 8 el run está en `partial`, `bulk-upload:active:{store}:products` no existe y un job viejo de productos arranca. Matar el worker antes de la primera página → `ready`, sin `undo_until`, fuente `stored`, locks liberados |
| Borrado de S3 | §11.3, punto 4 |

### 13.5 Errores

| Nivel | Ejemplos | Qué ve la persona | Código |
|---|---|---|---|
| Fila | Campo obligatorio vacío, SKU duplicado, relación rota (`IMPORT_ROW_RELATION_MISSING`, también al re-resolver la parte 2, §12.1), cuenta PUC inexistente | Celda marcada en la vista previa, editable; descargable | `IMPORT_ROW_*` |
| Tabla | Sin permiso del handler, asiento descuadrado (D9), periodo cerrado, ajuste de `layout` inválido | Tarjeta bloqueante en la tabla con su acción; el ajuste inválido se rechaza en el panel Columnas | `IMPORT_TABLE_*` (`IMPORT_TABLE_LAYOUT_INVALID`, 422, §7.6) |
| Run | Supera 50.000 filas (o 100.000 al dividir), también tras leer con IA; formato no soportado; archivo dañado; parte 2 confirmada antes que la 1; acción de autor pedida por otra persona (§11.1) | Filas de más: el run sigue en `uploaded` con el banner de Subir (dividir o quitar el archivo) o la decisión `row_limit` (§12.1). Run `failed`: texto y acción según `failure_code` (tabla de §14.9; p. ej. `file_unreadable` → «No pudimos leer tus archivos» + «Subir de nuevo»). Orden: «Carga primero la parte 1» con su enlace | `IMPORT_RUN_ROW_LIMIT` (409); `IMPORT_SPLIT_ORDER` (409); `IMPORT_RUN_AUTHOR_ONLY` (403); `IMPORT_RUN_*` |
| IA del run (no es error de estado) | Pool agotado (`AI_POOL_001`, 429, con `resets_at`, `B/common/errors/error-codes.ts:6991`) → `needs_input(ai_quota)`. Suscripción bloqueada por estado: con `state_only` el motor lanza el `result.reason` de `subscription-access.service.ts:231-250` (`SUBSCRIPTION_002` 402, `003`/`004` 403) y u4-05 lo mapea a `needs_input(subscription_state)`; spec de u4-05: tienda `suspended` → `subscription_state`, nunca `failed` ni `ai_unavailable`. `SUBSCRIPTION_005` (403, feature por plan, `:6976`), `SUBSCRIPTION_006` (429, unidades, `:6981`) y los `AI_APP_*` de configuración no deberían llegar con `state_only` (§8.2): si llegan es defecto nuestro, la **fuente** queda `failed` con alerta de plataforma y el resto del run sigue (§7.2, §8.5), **nunca** `ai_unavailable` ni pausa | `AI_POOL_001`: banner de pausa con acciones (§8.5). Estado: tarjeta de `subscription_state` (§14.9). `failed_ai`: textos y acciones de la franja `failed_ai` en §14.9; fuente con error de plataforma (`SUBSCRIPTION_005/006` o `AI_APP_*`): fila «Fuente con error de plataforma» de §14.9 | `AI_POOL_001`; `SUBSCRIPTION_002/003/004`; `005/006` y `AI_APP_*` solo como defensa |
| Infraestructura | S3 o base caídos, worker muerto | «Algo falló de nuestro lado; tu importación quedó guardada y puedes continuar» | `IMPORT_INFRA_*` |
| Acceso | Fuente de otra tienda; adjunto de otra persona (`requireRecord` filtra con `attachmentAccessWhere()`, por persona y vínculo, no por conversación, `B/domains/store/vexi/vexi-attachments.service.ts:516-540`); descarga sin permiso (§11.1) | «No encontramos ese archivo» / «No tienes permiso para descargar esta tabla» | `IMPORT_SOURCE_NOT_FOUND` (404) · `IMPORT_ATTACHMENT_NOT_FOUND` (404; `import_start` traduce el `AI_AGENT_003` 500 del puente, `error-codes.ts:5910-5914`); 403 de permisos |

- Los códigos viven en el catálogo central (F0 ya agregó 24 líneas a `error-codes.ts`) y siguen `vendix-error-handling`; nunca excepciones genéricas de Nest. **Dueño único del catálogo `IMPORT_*`: u0-03**, que publica la lista cerrada; las demás unidades la consumen y no agregan códigos: `IMPORT_RUN_NOT_FOUND`, `IMPORT_RUN_AUTHOR_ONLY`, `IMPORT_RUN_STATE_CONFLICT`, `IMPORT_RUN_REVISION_CONFLICT`, `IMPORT_RUN_ROW_LIMIT`, `IMPORT_RUN_AI_REVIEW_REQUIRED`, `IMPORT_SPLIT_ORDER`, `IMPORT_UNDO_WINDOW_CLOSED`, `IMPORT_SOURCE_NOT_FOUND`, `IMPORT_SOURCE_HASH_INVALID`, `IMPORT_ATTACHMENT_NOT_FOUND`, `IMPORT_AI_CONSENT_REQUIRED`, `IMPORT_AI_RANGE_INVALID`, `IMPORT_AI_QUOTA_STILL_PAUSED`, `IMPORT_VEX_HANDOFF_REQUIRED`, `IMPORT_TABLE_LAYOUT_INVALID`, `IMPORT_TABLE_OPENING_EXISTS`, `IMPORT_TABLE_SOURCE_ID_RANGE`, `IMPORT_TABLE_CODE_CONFLICT`, `IMPORT_ROW_RELATION_MISSING` y los genéricos `IMPORT_ROW_*`/`IMPORT_INFRA_*`. Spec de u0-03: cada código citado en el plan existe en el catálogo.
- Fuera del run: `AI_APP_RETENTION_PROVIDER_REQUIRED` (422) lo ve solo el superadmin al guardar `import_document_extract` con un proveedor que no sea OpenRouter (§3.4 regla 10, u4-02); el rechazo del proveedor por la política de no retención es error de **configuración** (fuente `failed` + alerta), nunca `provider_error`; la alerta de plataforma `import_ai_provider_down` la emite el cortacircuitos de §7.2 y la persona ve sus páginas en `failed_ai` con «Reintentar páginas». Un run sin trabajo L obligatorio pasa de `analyzing` a `ready`/`needs_input(decisions)` sin pasar por `ai_consent` (§13.2).
- **Reporte de errores** (`GET …/export/errors`, u2-08): CSV o XLSX con la ubicación legible (archivo enmascarado + `locator` + fila, armada desde `table_id` y nunca desde el `source_id` de `row_ref`, §3.5), columna, valor (neutralizado contra fórmulas, §11.2) y mensaje, disponible 7 días.
- **Corregir y volver a subir:** antes de confirmar, «Subir versión corregida» reemplaza la fuente en el mismo run (regla de cruce en §3.1, etapa 0). Después de la carga, «Reintentar filas con error» crea un run hijo (`parent_run_id`) solo con esas filas, que hereda el original guardado del padre (§18.2).

---

## 14. UI/UX detallada (cubre R1, R2, R3, R5, R6, R8, R9, D1, D2, D4, D5, D6, D7, D10, D11, D13, D14, D15, D16, D17, D18, D19, D20 · S1–S7, S12, S14, S18, S19, S21, S23, S24)

Especificación de diseño ejecutable de u5-01…u5-09, u5-13 (parte visual) y u5-19. Es la **única fuente** de pantallas, textos, aparición y criterios de UX: el `acceptance` de cada u5-* en `UNITS-ODD2.json` es «casos = fila uX de §14.13» y, ante un conflicto, prevalece esta sección (§16.2). §9.6 remite aquí para textos y campos del deshacer. Citas contra `origin/develop` `13e1ef800`. Prefijos: `FA/` = `apps/frontend/src/app`, `S/` = `FA/shared/components`, `F/` = `FA/private/modules/store`, `FI/` = `F/settings/imports`, `B/` = `apps/backend/src`, `W:` = rama F0. Solo componentes, tokens e iconos que existen (verificados con `git grep` en `origin/develop`); lo que falta se crea en `FI/` y se marca **nuevo**. Ninguna unidad toca `icons.registry.ts` ni un componente de `S/`, salvo el agregado aditivo de u5-04 en `notifications-dropdown`.

**Historia.** Como dueño de una tienda en el panel (`https://<tienda>.vendix.com/admin`), quiero soltar los archivos que tengo (el Excel de mi sistema anterior, un PDF de factura, una foto de un conteo), ver qué entendió Vendix, corregirlo y cargarlo, para tener mis datos sin pasarlos a mano y con la tranquilidad de poder deshacerlo.

**Pasos en pantalla (Excel de productos exportado de Siigo, 412 filas):**
1. En Productos abro «Acciones» → «Importar». Llego a «Importación inteligente» con la pista «Desde: Productos».
2. Suelto `productos_siigo.xlsx`. Se sube y el análisis empieza solo: «Analizando tus archivos», una barra, la etapa y «Faltan 1–2 min».
3. En Revisar veo «Detectado: exportación de Siigo · Productos», la tarjeta «¿Qué hacemos con la columna «Cantidad»?» sin opción marcada y la tabla con 3 errores.
4. Marco «Stock inicial» y pulso «Guardar decisión». Corrijo dos SKU en la celda y excluyo una fila. La barra dice «0 pendientes» y pulso «Cargar 411 registros».
5. El modal resume qué se crea, qué se actualiza, que se carga stock inicial desde «Cantidad» y hasta cuándo puedo deshacer. Confirmo.
6. Veo la carga por módulo con su tiempo; al terminar, «Importación completada» con 4 contadores y «Volver a Productos», que me lleva a la lista como la dejé.

**Criterios de aceptación observables (toda la sección):**
- Un Excel sin errores ni decisiones de alto impacto se carga con **2 clics después de soltarlo** («Cargar N registros» en la barra y en el modal). Cada decisión de alto impacto suma 2 clics (elegir y «Guardar decisión»); una de bajo impacto suma 0 si acepto la sugerida y 1 si la cambio.
- Cada pantalla y cada modal tiene **como máximo un** botón sólido, el de la columna «Primaria» de 14.3, y nunca está deshabilitado por algo pendiente.
- Ninguna pantalla muestra «run», «staging», «token», «handler», «pool», «payload» ni códigos de error.
- Todo lo que decide Vendix o la IA se cambia a mano. Con saldo de IA 0 se llega a «Cargar» igual, también con una foto («Escribir a mano», D20) y con una factura en PDF de texto (sin IA).
- Recargar muestra el mismo estado; un borrador se puede **descartar** desde Revisar, la aprobación y el Historial.
- A 390×844 todo se puede hacer (mapeo manual, relaciones y escribir filas a mano incluidos); solo con teclado se recorre el camino completo y moverse por una tarjeta nunca guarda nada.

### 14.1 Principios y sistema visual

| # | Principio | Cómo se comprueba |
|---|---|---|
| P1 | **Una acción primaria por pantalla o modal.** Un solo `app-button` sólido (`S/button/button.component.ts:4-16`): `primary`; `ai` si gasta IA; `danger` si destruye. Lo demás es `outline`, `outline-danger` o `ghost`, en `size="sm"` dentro de tarjetas y franjas. **La primaria nunca se deshabilita por algo pendiente**: lleva a lo pendiente y lo enfoca (en Confirmar, la casilla de IA usa `requestAttention()`, `S/ai-review-ack/ai-review-ack.component.ts:26-29`). Solo se deshabilita por un tope que no se resuelve ahí («Elige hasta 50 páginas»). | Spec por estado: sólidos visibles ≤ 1 y ninguno `disabled` por pendientes. |
| P2 | **Pocos pasos, pocas decisiones.** 4 pasos; el análisis arranca solo; lo que Vendix ya sabe llega resuelto y plegado (14.5); stock, inventario y contabilidad (D13) nunca vienen marcados. Lo vacío no se muestra (tabla «Aparición» de Revisar). | Conteo de clics en la Playwright de u5-04. |
| P3 | **Lenguaje de dueño de tienda.** Verbos de negocio («Crear», «Actualizar», «Cargar stock inicial»), tuteo; cada error dice qué pasó y qué hacer. Textos solo en `FI/constants/copy/` (14.9). | `grep -riE '\b(run|staging|token|handler|pool|payload)\b'` en plantillas y `copy/` de `FI/` = 0. |
| P4 | **Estado = icono + texto + color**, nunca solo color. Badges con `app-badge` (`S/badge/badge.component.ts:4-11`; `span` sin interacción, `:31`). `primary` e `info` son azul fijo (`:79,82`): ningún estado de avance usa `primary`. | Spec del mapa de 14.3. |
| P5 | **Siempre se puede salir.** Análisis, carga y deshacer corren en el servidor; la pantalla se reconstruye con `GET store/imports/:public_id` (14.12) y sigue por SSE (§13.1). La campana avisa cuando el análisis necesita a la persona y cuando la carga termina. | Recargar a mitad de la carga muestra el mismo progreso. |
| P6 | **Solo tokens Soft UI** (skill `vendix-ui-ux`): sin hex, sin `dark:`, sin valores arbitrarios. Avisos con `app-alert-banner tone="token"` (`S/alert-banner/alert-banner.component.ts:23,95`). IA solo con `variant="ai"` y `--vx-ai-*` (skill `vendix-ai-style`). | `grep 'app-alert-banner' FI/` sin `tone="token"` = 0; Playwright con marca no verde y en oscuro. |
| P7 | **Accesible.** Foco visible (`focus-visible:ring-2 ring-primary/20`), todo con teclado, `aria-label` en botones de solo icono **que contiene el texto visible** (WCAG 2.5.3), contraste AA, `motion-safe:` en animaciones. `aria-live="polite"` en progreso y contadores: una frase por cambio de etapa o de número, nunca por porcentaje. Al cambiar de pantalla el foco va al `h1` (`tabindex="-1"`); en los cierres con `app-empty-state` (título `h3`, `S/empty-state/empty-state.component.ts:27`) el shell pone un `h1` `sr-only`. `app-alert-banner` es siempre `role="alert"` (`:50`): solo para lo que bloquea o pide acción; lo informativo es texto con `role="status"`. Nada interactivo dentro de `[slot=actions]` de `app-expandable-card` (su cabecera es un `<button>`, `S/expandable-card/expandable-card.component.ts:20-35`). | Recorrido con teclado por unidad; axe sin errores serios (incluido `nested-interactive`). |
| P8 | **Móvil web primero.** Todo funciona a 360 px. Bajo `lg` las tablas pasan a tarjetas (regla en 14.4 «Tabla»), la barra de acción queda fija abajo y los paneles son `app-modal` con `fullScreenOnMobile` (`S/modal/modal.component.ts:200`). `apps/mobile` no se toca (S21). | Playwright a 390×844 y 1440×900. |
| P9 | **Iconos solo con `app-icon`** y claves de 14.10; nunca emojis (skill `vendix-frontend-icons`). | `grep` de emojis en `FI/` = 0. |
| P10 | **El servidor decide.** Impacto, estado y acciones salen de `import_decisions.impact`/`status` y `available_actions[]` (14.12); la UI no calcula impacto, costo ni privacidad, ni arma URLs de Vex. | Spec: un `impact` distinto en el fixture cambia la tarjeta sin tocar la UI. |

**Esqueleto de toda pantalla** (u5-01: `FI/pages/imports-shell/` y `FI/pages/run/run-shell/`; las pantallas solo llenan el contenido):

```
+- app-sticky-header: [<-] [upload-cloud] Importación inteligente  [badge estado] -+  capa 3
|                       [Nueva importación] [Historial]                            |
| app-steps-line  (1 Subir)───(2 Revisar)───(3 Cargar)───(4 Listo)                 |
| h1 de la pantalla  [Parte 1 de 2]          línea de contexto (derecha / debajo)  |
| franjas (solo si hay)                                                            |
| contenido: zonas en app-card, separadas por gap-3 md:gap-4                       |
+- barra fija (solo Revisar) ------------------------------------------------------+
| contadores con icono .......................... [secundaria] [PRIMARIA]          |
+----------------------------------------------------------------------------------+
```

| Elemento | Regla visual |
|---|---|
| Jerarquía | `h1` `text-lg md:text-xl font-bold text-text-primary`; zonas `h2` `text-sm font-semibold`; consecuencias y metadatos `text-xs text-text-secondary`; números `font-bold tabular-nums`. Un solo `h1` por pantalla. |
| Superficies | Zonas en `app-card` (`S/card/card.component.ts:5`) `rounded-2xl border-border bg-surface`, sin sombra en reposo. Tintes `/10` reposo · `/15` hover · `/20` anillo · `/25` borde. `rounded-xl` controles, `rounded-md` botones de solo icono, `rounded-full` pills. |
| Ritmo | Controles `h-10 sm:h-11`; pills `min-h-8`; misma fila = misma altura y radio. Relleno de tarjeta `p-3 md:p-4`. |
| Barra fija | `sticky bottom-0 z-10 bg-surface border-t border-border`; escritorio: contadores a la izquierda, botones a la derecha con la primaria al extremo; móvil: contadores arriba y primaria a todo el ancho. La tabla deja su alto de margen. |
| Color con sentido | `primary` = marca y avance; `warning` = decisión o pausa; `error` = lo que no se carga; `success` = hecho; `--vx-ai-*` solo para lo que usa IA. Nunca dos tintes de marca compitiendo en una zona. |
| Movimiento | `transition-colors`; barras con `transition-transform`; el icono de Listo entra con `motion-safe:animate-pulse` una vez. Sin animaciones decorativas. |

### 14.2 Dónde vive y cómo se entra

**Shell del módulo** (u5-01, `FI/pages/imports-shell/` **nuevo**; reemplaza el `app-module-tabs-shell` de F0, `W:FI/imports.routes.ts:35-41`, que fija título, icono y flecha atrás desde la ruta y marca la primera pestaña cuando ninguna coincide, `S/module-tabs-shell/module-tabs-shell.component.ts:139,145,165-172`). Usa `app-sticky-header` (`S/sticky-header/sticky-header.component.ts:70`):

| Entrada | Valor |
|---|---|
| `title` / `icon` | «Importación inteligente» / `upload-cloud` |
| `showBackButton`, `backRoute` (`:89`), `backQueryParams` (`:95`) | El `return` válido partido con `router.parseUrl`: ruta → `backRoute`, query → `backQueryParams` (`backRoute` va a `[routerLink]`, `.html:96`, que codificaría el `?`). Sin `return` válido, el historial |
| `tabs` + `activeTab` (`:109-110`) | «Nueva importación» (`new`) · «Historial» (`history`). En `:public_id`: «Historial» si el estado es de cierre (`completed`, `partial`, `reverted`, `partially_reverted`, `failed`, `cancelled`, `expired`); si no, «Nueva importación» |
| `badgeText`, `badgeVariant`, `badgeIcon` (`:98,105,107`) | Badge del estado (14.3), solo en `:public_id` |

**`return`.** `ImportLauncher.open({ target, movement? })` (`FA/shared/services/import-launcher.service.ts`, u5-01) toma el path de `router.url` más solo los query params de `IMPORT_RETURN_QUERY_ALLOWLIST` (`status`, `type`, `tab`, `page`; nunca `search` ni texto libre, que puede traer datos personales) y navega a `/admin/settings/imports/new?context=<target>&return=<ruta>`; ninguna lista arma la URL. Válido = empieza por `/admin/`, sin `//`, sin esquema. «Volver a <módulo>» usa `router.navigateByUrl(return)`. El servidor guarda `target` como `context_hint`; la cascada lo usa solo para desempatar (§3.3).

**Menú lateral** (u5-05): ítem «Importación inteligente» en `store-admin-menu-items.ts` con **`panelUiKey: 'settings_imports'` explícito** (el filtro lo prefiere sobre la etiqueta, `FA/core/services/menu-filter.service.ts:1130`), y la llave del mapa por etiqueta de F0 (`W:menu-filter.service.ts:500`, `Importador: […]`) se renombra a `'Importación inteligente'` porque la marca «nuevo» se busca por etiqueta (`menu-filter.service.ts:1228,1243`). El ítem «Historial de cargas» (`store-admin-menu-items.ts:903-906`) sigue y su ruta redirige al Historial (14.7). Página completa, no modal: Revisar necesita ancho.

**Botón «Importar» en cada módulo (R2, D4, D11).** Se muestra con `store:imports:use` **y** la columna «Cargar» del destino en §5.5; icono siempre `upload-cloud`; llama a `ImportLauncher.open`. **Regla única de colocación**, sin reordenar lo demás (`app-options-dropdown` pinta una sola acción como botón directo y dos o más dentro de «Acciones», `S/options-dropdown/options-dropdown.component.ts:461-465`):
1. **Menú con carga vieja:** «Importar» ocupa el lugar de «Carga Masiva» y «Carga con plantilla» (el mismo ítem renombrado, `file-spreadsheet`) va justo después.
2. **Menú sin carga vieja, con 2+ acciones:** «Importar» va justo después de la acción de creación.
3. **Lista con 0 o 1 acción:** `app-button variant="outline" size="sm"` aparte, a la izquierda del botón existente, que sigue siendo directo. Bajo `sm`, solo icono con `aria-label="Importar"`.
4. **Acciones en el header** (`[actions]`, `S/sticky-header/sticky-header.component.ts:108`): `outline` antes de la acción de creación.

| Lista (unidad) | Orden final |
|---|---|
| Productos (u5-08; `F/products/components/product-list/product-list.component.ts:280-299`) | Nuevo Producto · **Importar** · Carga con plantilla · Carga de Imágenes · Edición masiva · Descargar Plantilla con Productos Actuales (pasa a `download` para no repetir `file-spreadsheet`). Servicios viven aquí (filtro «Servicio») |
| Clientes (u5-08; `F/customers/components/customer-list/customer-list.component.ts:376-387`) | **Importar** · Carga con plantilla · Cargar con IA · Edición masiva · Agregar a segmento · Nuevo Cliente |
| Empleados (u5-08; `F/payroll/components/employees/employee-list/employee-list.component.ts:84-92`) | Nuevo Empleado · **Importar** · Carga con plantilla |
| Ajustes (u5-08; `F/inventory/operations/components/adjustment-list/adjustment-list.component.ts:84-94`) | Refrescar · Escanear Reconteo · **Importar** · Carga con plantilla · Nuevo Ajuste |
| Socios (u5-08; `F/memberships/members/pages/members-list-page/members-list-page.component.ts:124-137`) | Refrescar · Carga masiva (IA) · Asignar Membresía · **Importar** (regla 2; Socios no tiene «Carga con plantilla») |
| Proveedores, Recetas, Menús, Listas de precio (u5-09; `F/inventory/suppliers/components/supplier-list/supplier-list.component.ts:94-106`, `F/restaurant-ops/recipes/pages/recipes-list-page/recipes-list-page.component.ts:129-136`, `F/restaurant-ops/menus/pages/menus-list-page/menus-list-page.component.ts:93-100`, `F/price-tiers/pages/price-tiers-list-page/price-tiers-list-page.component.ts:115-122`) | Refrescar · <creación> · **Importar** (regla 2) |
| Asientos, Compras, CxC, Plan de cuentas (u5-09; `F/accounting/components/journal-entries/journal-entries.component.ts:146-153`, `F/orders/purchase-orders/components/purchase-order-list.component.ts:134-141`, `F/accounting/components/receivables/receivables.component.ts:97`, `F/accounting/components/chart-of-accounts/chart-of-accounts.component.ts:107-115`) | Regla 3: **Importar** `outline sm` a la izquierda; «Nuevo Asiento», «Nueva Orden de Compra» y «Nueva Cuenta» siguen directos. CxC: `target: 'receivables_opening'` |
| CxP (u5-09; `F/accounting/components/payables/payables.component.ts:121-123`) | Regla 3, `target: 'payables_opening'`; «Archivo bancario» sigue directo |
| Estaciones (u5-09; `F/reservations/components/service-stations/service-stations-page.component.ts:408-440`) | Regla 4: **Importar** antes de «Nueva Estación» |
| Gastos (u5-19; `F/expenses/components/expenses-list/expenses-list.component.ts:112-125`) | Categorías · Escanear Factura · Nuevo Gasto · **Importar** (`target: 'expenses'`); sin «Carga con plantilla» |
| Bancos (u5-19; `F/accounting/components/bank-reconciliation/bank-accounts.component.ts:162-171`) | El botón suelto «Importar» de hoy se renombra **Carga con plantilla** (`file-spreadsheet`, misma condición `canImportStatements()`); a su izquierda, **Importar** `outline sm` (`target: 'bank_statement'`). Bajo `sm`, ambos solo icono con su `aria-label` |
| Remisiones, POP, Seriales, Habitaciones, Ajustes de organización, Segmentos CRM (u5-19; archivos en sus `files`) | Regla 1, 2, 3 o 4 según su lista. Ajustes de organización (ORG_ADMIN, `organization:inventory:adjustments:create`): «Importar» pide la tienda ancla y abre su importador; la columna de bodega acepta cualquier bodega de la organización, central incluida (§5.3.2). Segmentos CRM: en `F/customers/crm/segments/segment-members-modal.component.ts`, `target: 'crm_segment_members'` |

- «Cargar con IA», «Carga masiva (IA)», «Escanear Reconteo», «Carga de Imágenes» y «Escanear Factura» **no cambian**. Nunca dos botones con el mismo nombre.
- **Aviso de la vía nueva** (cada lista con «Importar», fuera de los modales viejos): `app-dismissible-banner` (`S/dismissible-banner/dismissible-banner.component.ts:155-176`) con `bannerId="import-universal-intro"`, `tone="primary"`, `icon="sparkles"`, título «Nuevo: importa cualquier archivo y Vendix lo ordena por ti», `detail="Pruébalo con un Excel, un PDF o una foto"` (mientras PDF y fotos no estén encendidos, título «Nuevo: trae tu Excel o CSV y Vendix lo ordena por ti» y detalle «Pruébalo con un Excel o un CSV»), `actionLabel="Probar el importador"` y `(activate)` → `ImportLauncher.open` del módulo.
- **Importación en curso** (listas de u5-08 mientras un run tenga el lock del tipo): línea `text-xs text-text-secondary` con `role="status"` y `loader-2` «Hay una importación en curso: la Carga con plantilla estará disponible cuando termine» y «Ver» (solo si se puede abrir el run). Dato: `GET store/imports/history?active=true` → `{ lock_type, status, public_id? }` (u5-05). Gastos y Bancos no la muestran (vías síncronas, §2.4).
- **Vex** (§10.4): el enlace (`handoff.url`, armado por el servidor) abre `:public_id` en la pantalla de su estado; bajo el header, la línea «Viene de tu conversación con Vex» (`bot`) con «Volver a Vex» (`message-square`): `FI/components/import-vex-banner/` (u5-13).
- **Campana** (`S/notifications-dropdown/notifications-dropdown.component.ts`, `switch` `:166`, `getIconForType` `:286`), solo a quien inició la importación; abre `/admin/settings/imports/<public_id>`. «#123» es `number` (correlativo por tienda, 14.12):

| Tipo | Cuándo | Texto · icono |
|---|---|---|
| `import_needs_review` (**nuevo**) | Sale de `analyzing` a `ready` o `needs_input(…)` | «Tu importación #123 está lista para revisar» · con `ai_consent`: «Tu importación #123 necesita tu permiso para usar IA» · con `ai_quota`: «Tu importación #123 se pausó: se acabó tu saldo de IA» · `help-circle` |
| `import_completed` | Sale de `applying` | «Tu importación #123 terminó: 598 creados, 11 con error» · `check-circle` |
| `import_undo_expiring` | 24 h antes de `undo_until` | «Mañana vence el deshacer de la importación #123» · `rotate-ccw` |

### 14.3 Flujo y mapa estado → pantalla

```
Subir ─(analiza solo)─> Analizando ─> Revisar ─> [Confirmar] ─> Cargando ─> Listo ─> [Deshacer]
paso 1                  paso 2 (espera de Revisar)              paso 3      paso 4
pausas en Analizando: permiso de IA · saldo de IA agotado
franjas en Revisar:   plan sin IA · suscripción · páginas no leídas · parte anterior · datos cambiaron
«Descartar importación» en todo estado previo a la carga
```

`app-steps-line` (`S/steps-line/steps-line.component.ts:18`; `pending` `:12`; `size="sm"` bajo `md`; no clicable). `run-shell` elige la pantalla con un `@switch` sobre `status` + `needs_input_reason`; no hay rutas por paso. `FI/components/import-status-badge/` (u5-01) es el único mapa de texto, variante e icono (header, historial, bloque de Vex). Las acciones salen de `available_actions[]` con la etiqueta de 14.9.

| Estado (`needs_input_reason`) | Paso | Pantalla (unidad) | Badge (variante · icono) | Primaria |
|---|---|---|---|---|
| `uploaded` | 1 | Subir (u5-01) | Borrador (`neutral` · `upload-cloud`) | ninguna; «Analizar N archivos» si un archivo trae aviso o se recargó |
| `analyzing` | 2 | Analizando (u5-02) | Analizando (`info` · `loader-2`) | ninguna |
| `needs_input` (`ai_consent`) | 2 `pending` | Analizando con la tarjeta de permiso (u5-02) | Esperando tu permiso para usar IA (`warning` · `sparkles`) | «Leer con IA» (`ai`) o la de 14.9 |
| `needs_input` (`ai_quota`) | 2 `pending` | Analizando con la franja de pausa (u5-02) | IA en pausa (`warning` · `pause`) | la de 14.9 |
| `needs_input` (`decisions`) · `ready` | 2 | Revisar (u5-03) | Requiere tu decisión (`warning` · `help-circle`) / Lista para cargar (`success` · `check`) | «Cargar N registros»; sin filas por cargar, «Guardar archivo» |
| `needs_input` (`ai_unavailable`) | 2 `pending` | Revisar con franja (u5-03) | Sin saldo de IA (`neutral` · `sparkles`) | «Cargar N registros» |
| `needs_input` (`subscription_state`) | 2 `pending` | Revisar con franja (u5-03) | Suscripción inactiva (`error` · `lock`) | «Cargar N registros» (lleva a la franja) |
| `queued` · `applying` | 3 | Cargando (u5-04) | Esperando turno (`info` · `hourglass`) / Cargando (`info` · `loader-2`) | ninguna |
| `needs_input` (`approval`) | 3 `pending` | Cargando con la tarjeta de aprobación (u5-04) | Esperando aprobación (`warning` · `shield-alert`) | «Revisar aprobaciones» |
| `completed` | 4 | Listo (u5-04) | Completada (`success` · `check-circle`); con `close_reason=auto_closed`, Cargada en parte (`warning` · `alert-triangle`) | «Volver a <módulo>» o «Ver historial»; parte 1 con la 2 sin cargar: «Seguir con la parte 2» |
| `partial` | 4 `pending` | Listo parcial (u5-04) | Cargada en parte (`warning` · `alert-triangle`) | «Continuar» |
| `reverting` | 4 | Listo con la barra del deshacer (u5-06) | Deshaciendo (`info` · `loader-2`) | ninguna |
| `partially_reverted` · `reverted` | 4 | Listo (u5-04) | Deshecha en parte (`warning` · `rotate-ccw`) / Deshecha (`neutral` · `rotate-ccw`) | «Volver a <módulo>» o «Ver historial» |
| `failed` · `cancelled` · `expired` | — | Cierre (u5-01), sin `steps-line` (14.6) | Falló (`error` · `x-circle`) / Descartada (`neutral` · `ban`) / Vencida (`neutral` · `clock`) | «Subir de nuevo» |
| Modal Confirmar · diálogo Deshacer | — | u5-04 · u5-06 | — | «Cargar N registros» (`primary`) · «Deshacer N registros» (`danger`) |

- **Descartar importación** (`ghost`, `trash-2`): en Subir, Analizando, Revisar, la tarjeta `ai_consent`, En cola (si no es continuación) y la tarjeta de aprobación (solo sin páginas aplicadas). Abre `app-confirmation-modal` (`S/confirmation-modal/confirmation-modal.component.ts:7`, `confirmVariant="danger"` `:18`) con el texto de 14.9; llama a `POST store/imports/:public_id/cancel` (§13.3) y muestra «Descartaste esta importación». Una continuación no se descarta: ofrece «Detener» y vuelve a `partial`.
- **Importación de otra persona** (§11.1): la UI solo pinta las acciones de `available_actions` (confirmar, descartar, extender y continuar son del autor; deshacer exige `:revert` + `:read` + el permiso del destino). Sin acciones propias, bajo el `h1`: «Importación de Ana: solo ella puede cargarla, descartarla o guardarla más tiempo» (`lock`, `role="status"`).
- **Carga interrumpida antes de empezar** (`applying → ready`, §13.4): Revisar con la línea «La carga se interrumpió antes de empezar: no se escribió nada. Puedes cargar de nuevo»; nunca Listo vacío ni «Deshacer».
- Un deshacer que termina con error devuelve el run a su estado anterior; el intento queda en su historial (`import_reverts.status`, §9).
- **Importación dividida** (§12.1, u2-10): las dos partes llevan `app-badge variant="neutral"` «Parte 1 de 2» junto al `h1`, con enlace a la otra (`split.siblings`). La parte 2 no se carga hasta que la 1 termine o ya no vaya a cargar (estados en §12.1): su «Cargar N registros» lleva a la franja «Parte anterior».

### 14.4 Pantallas

#### Subir (u5-01; R3, D6, D10, D11, D19)

```
Escritorio                                                         Móvil (390)
+- [<-] Importación inteligente  [Nueva importación] [Historial] -+  +- [<-] Importación inteligente -+
| (1 Subir)───(2 Revisar)───(3 Cargar)───(4 Listo)                |  | (1)─(2)─(3)─(4)  Subir         |
| Trae tus datos                                                  |  | Trae tus datos                 |
| [package Desde: Productos  x]                                   |  | [package Desde: Productos x]   |
| ┌ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ┐ |  | ┌ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ┐ |
| │                 [upload-cloud]                              │ |  | │       [upload-cloud]       │ |
| │  Arrastra tus archivos, pégalos o elige desde tu equipo     │ |  | │  Toca para elegir archivos │ |
| │  Excel, CSV, PDF, fotos, JSON o texto · hasta 10 archivos   │ |  | │  Excel, CSV, PDF o fotos   │ |
| └ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ┘ |  | └ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ┘ |
| [clipboard Pegar texto]   [download Descargar plantilla v]      |  | [camera Tomar foto]            |
| [file-spreadsheet] productos_siigo.xlsx · 2,1 MB [=====   ] [x] |  | [clipboard Pegar texto]        |
| [image] conteo.jpg · 1,4 MB                                [x]  |  | productos_siigo.xlsx      [x]  |
|   Tu plan no incluye saldo de IA: podrás escribir sus datos     |  | conteo.jpg                [x]  |
|   a mano.                                                       |  |   Tu plan no incluye saldo de  |
| [alert-circle] notas.pages · Este formato no se puede leer:     |  |   IA: podrás escribir sus      |
|   expórtalo a PDF o Excel y vuelve a subirlo               [x]  |  |   datos a mano.                |
| > ¿Vienes de otro sistema?                                      |  | > ¿Vienes de otro sistema?     |
+-----------------------------------------------------------------+  +--------------------------------+
```

- **Arranque automático.** El run nace en `uploaded` al soltar el primer archivo y la URL pasa a `:public_id` con `replaceUrl`, conservando `return` (y `from`/`conversation` de Vex). Cuando todas las fuentes de la tanda quedan subidas y ninguna trae aviso (`error`, `duplicate_of`, `row_limit`), la UI llama sola a analizar; si alguna lo trae, o se recarga en `uploaded`, aparece la primaria «Analizar N archivos» (`arrow-right`). En Subir no hay estimado de IA.
- **Zona de carga** `FI/components/import-dropzone/` (**nuevo**; `app-file-upload-dropzone` no sirve: raíz `div`, solo clic y un archivo, `S/file-upload-dropzone/file-upload-dropzone.component.ts:19,31,40`). Raíz `<button type="button">` `rounded-2xl border-2 border-dashed border-border bg-surface` con `aria-describedby` a la línea de formatos; con un archivo encima, `border-primary/25 bg-primary/10` y «Suelta para subir»; `paste` en la página (Ctrl/Cmd+V pega archivos y capturas); `<input type="file" multiple>` oculto; la lista va fuera del botón. La línea de formatos se arma con `IMPORT_LIMITS` (§12.1), nunca con cifras literales.
- **Lista de archivos:** icono del tipo, nombre, tamaño o páginas, barra fina (`import-progress-bar` compacta) y quitar (`x`, `aria-label="Quitar productos_siigo.xlsx"`). Un archivo inválido muestra en su línea `alert-circle`, qué pasó y qué hacer (§7.4, §12.1); los demás siguen.
- **Plan sin IA** (`ai_plan_enabled = false`): bajo cada foto, escaneado o texto libre, «Tu plan no incluye saldo de IA: podrás escribir sus datos a mano». No frena el arranque.
- **Pegar texto:** `app-modal size="md" fullScreenOnMobile` titulado «Pegar texto», con `app-textarea` (`S/textarea/textarea.component.ts:19`) y «12.340 de 200.000 caracteres» (`IMPORT_LIMITS.freeTextMaxChars`); primaria «Agregar texto» (deshabilitada solo con el área vacía, que se resuelve ahí), secundaria «Cancelar». **Tomar foto** (bajo `md`): `<input accept="image/*" capture="environment">`.
- **Pista «Desde: Productos»** (D11): un `<button type="button" aria-label="Quitar la pista Desde: Productos">` con la receta *pill* (`rounded-full border-primary/25 bg-primary/10 text-primary-on-tint`), icono del módulo (`IMPORT_TARGET_ICONS`) y `x`. Antes del run quita `context` de la URL; con el run, `PATCH store/imports/:public_id { context_hint: null }`. No filtra nada.
- **Archivo repetido** (`sources[].duplicate_of`, lo llena u5-10): `app-alert-banner tone="token" variant="info"` «Este archivo ya se cargó el 4 dic. por Carga con plantilla» con «Analizar igual» y «Quitar».
- **Más de 50.000 filas** (`sources[].row_limit`, D6): con `rows ≤ 100.000`, banner `warning` «Tu archivo tiene 73.412 filas; el máximo por importación es 50.000» con «Dividir en 2 importaciones» (`scissors`; `POST …/split` de u2-10, `202 {public_id}`; arranca el análisis solo) y «Quitar archivo». Con `rows > 100.000`, «… es más de lo que podemos dividir. Reduce el archivo y vuelve a subirlo» y solo «Quitar archivo». La UI nunca analiza con `row_limit` sin resolver; un 409 `IMPORT_RUN_ROW_LIMIT` vuelve a pintar el banner.
- **Estado inicial:** bajo la zona, tres ejemplos en `text-text-secondary` («Tu lista de productos en Excel» · «Una factura de proveedor en PDF» · «La exportación de tu sistema anterior»). «¿Vienes de otro sistema?» es un `app-expandable-card` sin acciones: «Exporta tus datos a Excel o CSV desde Siigo, Alegra, World Office, Loggro u otro sistema y súbelos aquí tal cual: reconocemos el formato» (D19).
- **Descargar plantilla:** `app-options-dropdown` con un ítem por entrada de `IMPORT_TEMPLATES` (`FI/constants/import-templates.ts`, **nuevo**): `{ target, label_key, path, params? }`, pedidas como blob: Productos `store/products/bulk/template/download` `{type:'products'}` y Servicios `{type:'services'}` (`F/products/services/products.service.ts:637-643`), Clientes `store/customers/bulk/template/download` (`F/customers/services/customers.service.ts:327`), Empleados `store/payroll/employees/bulk/template/download` (`F/payroll/services/payroll.service.ts:67,161`), Ajustes `store/inventory/adjustments/bulk/template/download` `{mode:'example'}` (`F/inventory/services/inventory.service.ts:378-386`). Con un contexto con plantilla, el botón descarga esa directo; sin plantilla, no aparece. Error: `ToastService.error` «No pudimos descargar la plantilla; intenta de nuevo».

#### Analizando (u5-02; R6, D1, D10, D14)

```
+- (1 Subir)───(2 Revisar)───(3 Cargar)───(4 Listo) ------------------------------+
| Analizando tus archivos                                  [timer] Faltan 1–2 min |
| [=============-----------]  58 %                                                |
| [check-circle] Leer archivos                                                    |
| [loader-2]     Leer con IA · página 12 de 40                                    |
| [circle]       Reconocer tablas y columnas                                      |
| [circle]       Decidir a qué módulo va cada tabla                               |
| [circle]       Relacionar tablas                                                |
| [sparkles IA · 4 %]  Reconocer tus columnas usa ≈ 1 % más                       |
| Puedes salir: te avisamos en la campana cuando esté lista para revisar.         |
|                                               [trash-2 Descartar importación]   |
+---------------------------------------------------------------------------------+
```

- **Una sola barra:** `FI/components/import-progress-bar/` (**nuevo**, u5-01; la reutilizan u5-02, u5-04, u5-06 y u5-13): `div role="progressbar"` con `aria-valuenow` y `aria-valuetext` («58 %, faltan 1 a 2 minutos»), pista `bg-primary/10`, relleno `bg-primary` con `transform`. No se usa `app-ai-job-progress` (estima su propio tiempo, `FA/shared/utils/ai-job-progress.ts:86-92`, y daría dos tiempos).
- **Datos:** tiempo de `eta_range`; sin estimado, «Calculando el tiempo…»; pasado el doble, «Está tardando más de lo normal; puedes salir, te avisamos en la campana». Etapas de `message_key`; «página 12 de 40» de `sources[].pages_done/pages_total`. Una frase por cambio de etapa. «Leer con IA» solo aparece si hay páginas que la necesitan.
- **Línea de IA:** el chip de u5-07 y `classifier_estimate` («Reconocer tus columnas usa ≈ 1 % más»; «menos del 1 %» si < 1 %); no pide permiso. Sin ningún dato, la línea no aparece.
- **Agregar archivo** (`file-plus`, `outline sm`): se ofrece en la tarjeta de permiso y en la pausa, no mientras la barra avanza (el servidor rechaza con 409 un archivo nuevo durante el análisis, porque cambiaría lo que ya está leyendo). Suma una fuente al run y se analiza sola; con un aviso espera a «Analizar» o «Quitar», como en Subir.

**Permiso de IA** (`ai_consent`; `FI/components/import-ai-consent-card/`). Solo con **lectura con IA obligatoria**: fotos, páginas sin texto nativo y texto libre sin separadores (§7.2, §8.3). Una página con texto nativo, aunque traiga imagen o su tabla salga desordenada, va por el lector sin IA y no pide permiso: llega a Revisar con IA usada 0 y se puede mejorar con «Mejorar con IA» (relectura, con su propia confirmación). En un PDF mixto la tarjeta cuenta solo las páginas sin texto. La tarjeta **reemplaza la barra** y deja arriba las etapas hechas.

```
+- [sparkles] 40 páginas escaneadas necesitan IA para leerse ---------------------------+
| factura-0012.pdf (14 págs.) · conteo.jpg (1) · catalogo.pdf (25 págs.)                 |
| Leerlas usa ≈ 12 % de tu saldo de IA.                          [check-circle Te alcanza] |
| <ai_consent.provider_note, tal cual; sin nota no hay línea>                            |
| Si sigues sin IA, podrás escribir a mano los datos de esas páginas.                    |
| [list-checks Elegir páginas]  [skip-forward Seguir sin IA]        [sparkles Leer con IA] |
+----------------------------------------------------------------------------------------+
```

- La UI pinta `ai_consent.estimate`, `available_state`, `available` y `percent_of_available` (u4-04, §8.3); la privacidad es **`provider_note` tal cual** (D14, §3.4): sin nota no hay línea. Según `available_state`:
  - `ok` y alcanza: «Te alcanza» y la primaria «Leer con IA».
  - `ok` y no alcanza: «No te alcanza para todas: puedes leer las primeras 22 páginas» → primaria «Leer 22 páginas» (`ai`) y «Comprar recarga» (`app-ai-topup-modal`, `F/subscription/components/ai-topup/ai-topup-modal.component.ts:58`).
  - `exhausted` (saldo 0 al pedir permiso): «Tu saldo de IA se acabó por ahora; vuelve a las 15:40». Sin «Elegir páginas» (N = 0). Primaria «Leer cuando vuelva tu saldo» (`read_at_reset`, `clock`, `ai`), más «Comprar recarga» y «Seguir sin IA».
  - `unknown`: sin porcentaje ni «Te alcanza»; «No pudimos consultar tu saldo de IA ahora; si no alcanza, la lectura se pausará y te avisaremos».
- Al cerrar el modal de recarga (con o sin `(purchased)`, `:196`), `GET` del run y la tarjeta se recalcula; nunca lee sola.
- **Más de 50 páginas:** «Leer con IA» deshabilitado con el motivo visible «Elige hasta 50 páginas» y «Elegir páginas» pasa a primaria (`primary`).
- **Elegir páginas** (`FI/components/import-page-range-picker/`): `app-modal fullScreenOnMobile` «Elegir páginas», un bloque por archivo «Desde [1] hasta [14]» (`app-input type="number"`), «Todas / Ninguna» y el total en vivo «22 páginas · ≈ 7 % de tu saldo». Envía `ranges: [{source_id, from, to}]` y `revision` a `POST …/ai-read`. Rango inválido: mensaje en su campo («El PDF tiene 14 páginas»).
- **Ninguna lectura con IA ocurre sin uno de estos clics (SP8).** «Seguir sin IA» = `POST …/ai-read { mode: 'skip' }`.

**Pausa por saldo** (`ai_quota`): la fila «Leer con IA» pasa a `app-alert-banner tone="token" variant="warning" icon="pause"` con el texto y las acciones de 14.9; el resto sigue visible. Al cerrar la recarga, `GET` del run; si trae `resume_now`, aparece «Reanudar ahora» (`ai-resume`, §8.5.1). La UI nunca reanuda sola. `ai_consent.resume_error` va como línea `alert-circle` en la franja.

#### Revisar (u5-03; R5, R8, D10, D16, D17, D19, D20)

Escritorio (≥ `lg`), con todo lo que puede aparecer (export de Siigo con productos y clientes):

```
+- (1 Subir)───(2 Revisar · Con pendientes)───(3 Cargar)───(4 Listo) ----------------------+
| Revisa lo que encontramos                       Borrador guardado hasta el 9 dic., 15:40  |
|                                 [clock Guardar 2 días más] [trash-2 Descartar importación] |
| Archivos (2 · 3 tablas · 1 hoja no se importa)              [file-plus Agregar archivo]   |
| > [folder-open] productos_siigo.xlsx · clientes.csv                                       |
| Lo que encontramos                                                                        |
|   [package Productos 412] ──18 nuevas──> [layers Categorías]                              |
|   [package Productos 412] ──6 coinciden──> [layers Marcas]      [link Relacionar con…]    |
| [help-circle] Necesitamos 1 decisión                                                      |
| +- [alert-triangle] ¿Qué hacemos con la columna «Cantidad»? ------------------------+    |
| | ( ) Stock inicial: crea tu inventario desde cero en Bodega Principal              |    |
| | ( ) Conteo: reemplaza tu stock por esta cantidad                                  |    |
| | ( ) Ajuste: suma o resta al stock que ya tienes                                   |    |
| | ( ) No es stock: no importar esta columna                                         |    |
| | Esto cambia tu inventario: elige tú.                        [Guardar decisión]    |    |
| +-----------------------------------------------------------------------------------+    |
| > [check-circle] 2 decisiones tomadas por Vendix                                          |
| [package Productos 412 · 3] [users Clientes 230]                                          |
| Módulo [Productos v]  Qué hacer [Crear v]  [columns-2 Columnas] [link Relaciones] |
| (Todas 412) (Con errores 3) (Nuevos 377) (Se actualizan 32)                               |
| Nombre        | SKU         | Precio              | Cantidad [alert-triangle] | Acción     |
| ← «Producto»  | ← «Código»  | ← «Valor»           | ← «Cant» · Elige          |            |
| Camisa Azul M | CA-M        | ~45.000~ → 48.000   | 12                        | Actualizar |
|   Coincide con: Camisa Azul M (CA-M) [external-link]           [No actualizar (omitir)]   |
| Camisa Roja L | [________]  | 52.000              | 4                         | Crear      |
|   [alert-circle] Falta el SKU: escríbelo o excluye la fila                    [eye-off]   |
+-------------------------------------------------------------------------------------------+
| [alert-circle 3 errores] [help-circle 1 decisión] [sparkles IA · 4 %]                     |
|                                   [arrow-right Siguiente pendiente] [upload Cargar 639 registros] |
+-------------------------------------------------------------------------------------------+
```

Móvil (390):

```
+- (1)─(2 · pendientes)─(3)─(4)  Revisar -+
| Borrador hasta el 9 dic., 15:40         |
| [clock Guardar 2 días más]  [trash-2]   |
| Archivos (2 · 3 tablas)  [file-plus]    |
| [help-circle] Necesitamos 1 decisión    |
|  +- ¿Qué hacemos con «Cantidad»? -+     |
|  | ( ) Stock inicial              |     |
|  | ( ) Conteo                     |     |
|  | ( ) Ajuste                     |     |
|  | ( ) No es stock                |     |
|  |             [Guardar decisión] |     |
|  +--------------------------------+     |
| [Productos 412·3][Clientes 230] >       |
| Módulo [Productos v]                    |
| Qué hacer [Crear y actualizar v]        |
| [columns-2 Columnas] [link Relaciones]  |
| (Con errores 3)                         |
| +- Camisa Roja L ------- [Crear] ---+   |
| | SKU: falta                        |   |
| | [alert-circle] Escríbelo o        |   |
| | exclúyela        [pencil Corregir]|   |
| +-----------------------------------+   |
|-----------------------------------------|
| 3 errores · 1 decisión                  |
| [======= Cargar 639 registros =======]  |
+-----------------------------------------+
```

(En móvil «Descartar importación» y «Agregar archivo» son solo icono con `aria-label` igual a su texto. N = 412 − 3 con error + 230 = 639.)

**Aparición (fuente única; lo vacío no se muestra).** Orden fijo:

| # | Zona | Aparece | Forma |
|---|---|---|---|
| 1 | Encabezado y vida del borrador | siempre | `h1` «Revisa lo que encontramos» (+ «Parte 1 de 2»), «Borrador guardado hasta el <expires_at>» (con < 2 h, `app-alert-banner` `warning`), «Guardar 2 días más» (solo con `can_extend`, tope 72 h, §4.4) y «Descartar importación» |
| 2 | Franjas | `ai_unavailable`, `subscription_state`, tabla sin permiso, páginas `failed_ai`, parte anterior sin cargar, 409 de `revision` | una por motivo |
| 3 | Archivos | siempre | título con «Agregar archivo» **fuera** de la tarjeta; `app-expandable-card` plegada, que se despliega sola si hay hoja no importada, tabla diferida o no soportada, o páginas sin leer |
| 4 | Lo que encontramos | ≥ 2 nodos | plegada bajo `lg` |
| 5 | Decisiones abiertas | alguna `status = open` | tarjeta por decisión (14.5) |
| 6 | Decisiones tomadas por Vendix | alguna `resolved` con `chosen_by = 'suggested'` | `app-expandable-card` plegada «N decisiones tomadas por Vendix»; una línea por decisión «Duplicados: quedarme con la última · Cambiar» |
| 7 | Pestañas | ≥ 2 tablas | — |
| 8 | Datos del documento | la tabla activa tiene `document_header` | tarjeta editable |
| 9 | Barra de la tabla | siempre | Módulo, Qué hacer, Columnas y, con relaciones, Relaciones |
| 10 | Filtros | alguna pill distinta de «Todas» con conteo > 0 y < total | pills |
| 11 | Tabla y barra fija | siempre | — |

**Caso mínimo:** un Excel de una tabla, sin decisiones abiertas, avisos ni derivados, con todas las filas del mismo tipo, muestra solo 1, 3 (plegada), 9 y 11.

| Zona | Componente y comportamiento |
|---|---|
| **Franjas** | `app-alert-banner tone="token"`, acciones en `[bannerActions]` (`S/alert-banner/alert-banner.component.ts:86`) como `outline sm`. `ai_unavailable`: `info`, `sparkles`, «Tu plan no incluye saldo de IA» · «Puedes mapear todo a mano y escribir los datos de fotos y escaneados»; tras «Seguir sin IA» queda una línea «Sin IA: las páginas sin leer se pueden escribir a mano» con «Escribir a mano». `subscription_state`: `danger`, `lock`. Sin permiso: línea `lock` informativa «No tienes permiso para cargar Clientes: no se cargarán» y esas filas salen de N. `failed_ai`: `warning`, bloqueante, con `retry_pages`, `exclude_pages` y `manual_entry` (14.9). Parte anterior (o 409 `IMPORT_SPLIT_ORDER`): `info`, `layers`, con «Ir a la parte 1». 409 de `revision`: `warning` «Los datos cambiaron mientras revisabas» con «Ver cambios» (recarga). |
| **Archivos** (R5, D19) | `FI/components/import-files-panel/`. Por archivo: hojas o páginas → tabla → módulo. Sistema de origen: `app-badge variant="success"` + `check-circle` «Detectado: exportación de Siigo · Productos» (`sources[].source_system`). Hoja con `ignored_reason`: «No se importa: totales / vacía / duplicada» con «Importar esta hoja» (abre la tarjeta `target`). Páginas sin leer: «págs. 3-14 sin leer» con «Escribir a mano». «Subir versión corregida» (`refresh-cw`) reemplaza solo las filas de ese archivo (§13.5). |
| **No se importa aquí** | En Archivos, sin pestaña, fuera de lo que se carga y contado en «fuera de alcance» (§18.1). No soportado (`unsupported_kind`): `ban` + texto de 14.9, sin acciones. Diferido (`deferred_kind`; `IMPORT_DEFERRED_KINDS`, vacío al cerrar E1): `inbox` + «<Etiqueta>: aún no se importa aquí» con «Usar Carga con plantilla» (`external-link`). Si todas las tablas son de estos casos, Revisar es el `app-empty-state` de 14.6, con «Guardar archivo». |
| **Lo que encontramos** | `FI/components/import-relations-map/`: lista (`role="list"`) de nodos con conteo y aristas con texto («18 nuevas», «6 coinciden») de `relations[]`; la línea es `aria-hidden`. Nodo nuevo con `border-dashed`; con errores, `alert-circle` y el número. Derivados (categorías, marcas, proveedores nuevos): nodos de solo lectura «Se crearán: Camisas, Pantalones…». Enter en un nodo abre su pestaña. «Relacionar con…» (`link`, `outline sm`) abre la tarjeta `relation` en `app-modal fullScreenOnMobile`. |
| **Decisiones** | `FI/components/import-decision-card/`; contenido, patrón de interacción y estado según 14.5. |
| **Pestañas** | `app-scrollable-tabs size="sm"` (`S/scrollable-tabs/scrollable-tabs.component.ts:25,34`): una por tabla en el orden de `tables[]`, con icono del módulo y errores. Dos hojas a Productos = dos pestañas. Las escritas a mano: «<archivo> · pág. N · a mano». |
| **Datos del documento** (D18, D20) | `FI/components/import-document-header/` (**nuevo**): `app-card` «Datos de la factura» con `app-input` por campo de `document_header` (Proveedor, NIT, Factura N.º, Fecha, Total), cada uno con su origen («Leído del PDF», «Leído por IA», «Escrito por ti»). Proveedor: «Coincide con: Distribuidora ABC» o «Se creará». Total distinto de la suma: `alert-triangle` «El total impreso (1.250.000) no coincide con la suma de las líneas (1.205.000)». Obligatorio vacío = bloqueante «Falta el proveedor». Sin IA lo llena el detector `clave: valor` de u4-01 o la persona. |
| **Barra de la tabla** | **Módulo** (`app-selector`, `S/selector/selector.component.ts:40`; cambiarlo revalida), **Qué hacer** (movimientos de tabla del destino en el catálogo de u0-03: catálogos Crear · Actualizar · Crear y actualizar; Stock y Ajustes Stock inicial · Conteo · Ajuste; contables los suyos), «Columnas» (`columns-2`) y «Relaciones» (`link`; cada relación abre su tarjeta). En Stock y Ajustes, «Qué hacer» y la tarjeta `movement` son la misma decisión y no se preselecciona («Elige»); en Productos, una columna de cantidad es `column_movement` y «Qué hacer» no cambia. Columna obligatoria sin mapear: `alert-circle` «Falta elegir la columna del SKU» con «Elegir» (abre Columnas con el foco en esa fila). |
| **Columnas** (D20) | `FI/components/import-column-mapper/` en `app-modal fullScreenOnMobile`: una fila por columna con nombre, 3 muestras y `app-selector [searchable]` con los campos del destino (los relacionados con `description` «Se relaciona con Categorías» e icono `link`, al final) y «No importar esta columna». Una columna de cantidad en Productos muestra «Qué es» (Stock inicial · Conteo · Ajuste · No es stock), que es su `column_movement`. Si hay decisión `format` (14.5), la fila muestra su resumen («Fechas: día/mes/año · Cambiar»). En tablas `raw` o de texto pegado: «Unir con la siguiente» (`git-merge`), «Partir…» (`scissors`, por separador, con vista previa de las 3 muestras), «Usar esta fila como encabezados» y «Quitar estas filas» (`PATCH …/layout`, §7.6). Con `ai_plan_enabled`, «Mejorar con IA» (`outline sm`, `sparkles`) relee las páginas de esa tabla en **una** llamada de relectura por lote (14.12) con **una** confirmación. En escritorio, la cabecera de la tabla («← «Código»») abre el mismo selector. Guardar revalida (`revision`, 409) con `app-spinner` en las cabeceras. |
| **Filtros** | `FI/components/import-filter-pills/` (**nuevo**): `<button type="button" aria-pressed>` *pill* (activo `bg-primary/15 border-primary/25`; inactivo `bg-surface border-border`) con conteo, en `role="group" aria-label="Filtrar filas"`: Todas · Con errores · Con dudas · Nuevos · Se actualizan · Excluidas. |
| **Tabla** | `FI/components/import-table-editor/`, paginada en servidor (`app-pagination`, `S/pagination/pagination.component.ts:11`). `app-responsive-data-view` no edita en celda (`S/responsive-data-view/responsive-data-view.component.ts:40`): se copia su patrón de tarjeta bajo `lg` con esta regla: **título** = campo nombre (o el primer obligatorio); **badge** = acción (Crear · Actualizar · Se reactivará · Omitir); **cuerpo** = hasta 3 celdas (primero las con error o duda; en `update`, las que cambian, con viejo → nuevo); «Ver N campos más» y «Corregir» (`pencil`) abren la fila como formulario en `app-modal fullScreenOnMobile`. Accesibilidad en 14.8. |
| **Actualizaciones** | Fila `update`: cada celda que cambia muestra el viejo tachado (`line-through text-text-secondary`) → el nuevo. Bajo la fila: «Coincide con: Camisa Azul M (CA-M)» (`external-link`, ficha en otra pestaña) y «No actualizar (omitir)». |
| **Corrección en línea** | Celda con error: `border-error/25`, `alert-circle` y el mensaje **bajo** la celda. Enter, F2 o doble clic edita (`app-input`); Enter guarda, Esc cancela; al guardar se revalida la fila y el contador baja (anunciado). Dinero con `[currency]`, fechas sin corrimiento (skills `vendix-currency-formatting`, `vendix-date-timezone`). Por fila: «Excluir» (`eye-off`). |
| **Errores** | **Bloqueantes:** columna obligatoria sin mapear, decisión abierta de alto impacto, obligatorio del documento vacío, páginas `failed_ai`, parte anterior sin cargar, tarjetas `row_limit`, `staging_capacity` o `fiscal_not_ready` y tabla contable descuadrada. **De fila:** se omiten y se cuentan («3 filas no se cargarán»). Con «Con errores» activo, una franja por motivo: «212 filas: precio vacío» con **«Poner el mismo valor a las 212»** (`pencil`, `outline sm`) y «Excluir estas 212 filas» (`eye-off`, `outline sm`). «Poner el mismo valor» abre `app-modal size="sm"` «Precio para 212 filas» con el control del campo (`app-input` con `[currency]`, `app-selector` para categoría, impuesto o bodega, `app-account-select` para cuentas) y la primaria «Aplicar a 212 filas»; usa el `PATCH` masivo de u2-04 (14.12) y revalida. |
| **Celdas dudosas** (IA) | Subrayado `decoration-warning`, `alert-triangle` y motivo visible al enfocar («No cuadra con el total impreso…», «Esta página se leyó incompleta: revisa sus filas o escríbela a mano»); filtro «Con dudas». |
| **Origen** (PDF y fotos) | `FI/components/import-page-viewer/`, endpoint de u4-06 (texto en el cuerpo, contrato de §11.2). Panel lateral (`panel-right-close`) en ≥ `xl`; debajo, `app-modal fullScreenOnMobile`. Foto o escaneo: miniatura con «Ampliar» (`maximize`) → `app-image-lightbox` (`S/image-lightbox/image-lightbox.component.ts:7`). Página de texto: el texto extraído con la fila resaltada. Acciones: «Excluir página», «Escribir a mano» y, con `ai_plan_enabled`, «Mejorar con IA» (`sparkles`). Insignia: «Leído por IA» (`sparkles`), «Leído del PDF» (`file-text`) o «Escrito a mano» (`pencil`). |
| **Relectura con IA** (todas sus entradas: «Mejorar con IA» en Columnas y en Origen, «Volver a intentar» de `failed_ai`) | Primero la llamada sin gastar de 14.12; luego `app-confirmation-modal` con lo que devuelve el servidor: «Mejorar 2 páginas usa ≈ 2 % de tu saldo de IA. Se reemplazarán 40 filas y perderás 3 ediciones» y, debajo, **`provider_note` tal cual** (D14; `null` = sin línea). Solo al confirmar se envía `confirm_replace`. Nunca una confirmación por página. |
| **Barra fija** | Contadores con icono (errores, decisiones abiertas, chip de IA), «Siguiente pendiente» (`ghost`, `arrow-right`) y la única primaria «Cargar N registros» (`upload`; N = filas cargables menos error, excluidas y sin permiso). Con bloqueantes lleva al primer pendiente (tarjeta, franja o celda) y lo enfoca. Si todas las tablas cargables se entregan a un asistente (`tables[].delivery = 'assistant'`, POP o remisión, §5.3), la primaria es «Llevar a la orden de compra» / «Llevar a la remisión» (`arrow-right`): sin modal y con 0 escrituras, navega a `tables[].handoff_url` (la arma el servidor); el run cierra `completed` (`close_reason = 'handed_off'`) cuando el asistente toma las líneas (u5-20) y, si nadie las toma, vence como cualquier borrador. |

**Escribir a mano** (D20; `FI/components/import-manual-entry/`, **nuevo**; API §7.6). Para fotos y escaneados sin IA y para páginas mal leídas. Se abre desde la franja, desde «págs. sin leer» y desde el visor.

```
Paso A · página sin tabla
+- [pencil] Escribir a mano · conteo.jpg ------------------------------------+
| [miniatura de la foto]   ¿Qué datos hay en esta imagen?                    |
|  [maximize Ampliar]      [Elige un módulo                            v]    |
|                                          [Cancelar] [Empezar a escribir]   |
+----------------------------------------------------------------------------+
Paso B · pestaña «conteo.jpg · a mano»
| Módulo [Stock v]   Qué hacer [Elige v]   [columns-2 Columnas]               |
| +- foto (≥ xl) ------------+  SKU *        | Cantidad *  | Bodega          |
| | [miniatura]  [maximize]  |  CA-M         | 12          | Principal       |
| +--------------------------+  [________]   | [____]      |                 |
|                               [plus Agregar fila]                           |
```

- Si la página ya tiene tabla, no hay paso A: se agregan filas vacías con sus encabezados.
- **Paso A:** `app-modal fullScreenOnMobile`; módulo obligatorio (`app-selector`, destinos cargables); primaria «Empezar a escribir».
- **Paso B:** tabla `extracted_by = 'manual'` con las columnas obligatorias del destino y una fila vacía con el foco en su primera celda; «Agregar fila» (`plus`, `outline sm`) al pie o Enter en la última celda; «Quitar fila» (`trash-2`). En móvil, cada fila se escribe en el formulario de la fila con la **miniatura plegable arriba** (abierta por defecto, «Ampliar» → lightbox), para ver la foto mientras se escribe. «Qué hacer» sigue la regla de alto impacto.

#### Confirmar (u5-04a en B1, u5-04; D2, D7, D18)

En B1, Confirmar, Detener y Parcial usan los textos de «Entrega básica» de §14.9: no prometen el deshacer. Desde O2 rigen los de esta sección. Sin filas por cargar, el modal es el de «Guardar sin cargar» de §14.9 y el resultado muestra 0 creados con su recuento.

`FI/components/import-confirm-modal/`: `app-modal size="md" fullScreenOnMobile`, sin cierre por fondo (`closeOnBackdrop` falso por defecto, `S/modal/modal.component.ts:180`). Es la vista previa final: nada se escribe antes del clic. Una línea por módulo y movimiento en orden de carga; lo que cambia inventario o contabilidad va con `alert-triangle` en `text-warning`.

```
+- Cargar 639 registros --------------------------------------+
| [package]  Crear 377 productos · Actualizar 32              |
| [layers]   Crear 18 categorías                              |
| [alert-triangle] Stock inicial de 409 productos desde la    |
|                  columna «Cantidad», en Bodega Principal:   |
|                  cambia tu inventario                       |
| [users]    Crear 230 clientes                               |
| [landmark] Saldos iniciales al 31/12/2026: 38 cuentas, cuadra|
| [calendar] Se creará el periodo Diciembre 2026 (queda aunque |
|            deshagas)                                        |
| [receipt]  1 orden de compra en borrador: no mueve tu       |
|            inventario ni tu contabilidad hasta recibirla    |
| [mail]     Se crearán 12 accesos a Vendix: cada persona     |
|            recibirá un correo para crear su contraseña      |
| [alert-circle] 3 filas con error no se cargarán             |
| Cargar no usa IA.                                           |
| [rotate-ccw] Podrás deshacerlo hasta el 15 dic., salvo lo   |
|   que ya tenga ventas o movimientos.                        |
| [ ] Revisé las tablas leídas por IA                         |
|                     [Volver a revisar] [Cargar 639 registros]|
+-------------------------------------------------------------+
```

- Stock desde una columna de Productos sale como línea propia aunque «Qué hacer» sea «Crear y actualizar». La orden de compra desde factura (D18) siempre dice «en borrador». Empleados con acceso (`provisioning: 'invite'`, §11): cuántos accesos y que cada persona define su contraseña por correo; nunca contraseñas ni usuarios.
- Colaterales que no se deshacen (§5.5), con «queda aunque deshagas»: periodos (`calendar`) y siembra del PUC (`book-open`). No hay línea de Mapeo de cuentas: el importador nunca lo cambia.
- `app-ai-review-ack` (`S/ai-review-ack/ai-review-ack.component.ts:56`) solo si hubo tablas leídas por IA. **La primaria sigue habilitada**: sin la casilla marcada llama a `requestAttention()` (`:50`), que lleva el foco a la casilla. El servidor también lo exige (422 `IMPORT_RUN_AI_REVIEW_REQUIRED`, §7.6).
- Al abrir, el foco va al título; Esc vuelve a Revisar. Un 409 por `revision` o `IMPORT_SPLIT_ORDER` cierra el modal y Revisar muestra la franja.

#### Cargando (u5-04; R6)

```
+- (1)───(2)───(3 Cargar)───(4 Listo) ----------------------------------+
| Cargando tus datos                               [timer] Faltan 3–5 min|
| [=========-----------]  47 %                                          |
| [check-circle] Categorías       18 de 18                              |
| [loader-2]     Productos        220 de 409 · 2 con error              |
| [circle]       Clientes         en espera                             |
| Puedes salir: te avisamos en la campana al terminar.  [square Detener] |
+-----------------------------------------------------------------------+
```

- Barra global (`import-progress-bar`, `eta_range`) y una línea por tabla en orden de dependencias; contadores con icono: creados `check-circle`, actualizados `refresh-cw`, omitidos `ban`, con error `x-circle`. `aria-live` por tabla terminada. Sin barra fija: «Detener» va en línea.
- **Detener** (`outline`, `square`): `app-confirmation-modal` «¿Detener la carga?» · «Lo ya cargado se queda: podrás deshacerlo o continuar después» · «Detener» / «Seguir cargando».
- **Esperando turno** (`queued`): `hourglass` «Esperando a que termine otra importación de esta tienda», con «Descartar importación» o «Detener» si es una continuación.
- **Aprobación** (`approval`): en lugar de las barras, `app-card` con `shield-alert` «Esta tienda exige aprobar los ajustes de inventario: 412 filas esperan aprobación» y «Aprobadas 3 de 412». Primaria «Revisar aprobaciones» (vuelve a consultar, §5.3.2; sin pendientes, la carga sigue sola); «Excluir ajustes y seguir» (`outline sm`); «Descartar importación» solo sin páginas aplicadas, si no «Detener».

#### Listo (u5-04)

```
+- [check-circle] Importación completada ----------------------------------+
| [Creados 598] [Actualizados 30] [Con error 11] [Omitidos 0]    app-stats  |
| También se crearon 18 categorías.                                         |
| [alert-triangle] 11 filas no se cargaron                                  |
|      [download Descargar errores] [refresh-cw Reintentar filas con error] |
| [rotate-ccw] Puedes deshacer hasta el 15 dic.  [rotate-ccw Deshacer importación] |
| [download Descargar lo importado]  [Nueva importación] [Volver a Productos] |
+---------------------------------------------------------------------------+
```

- Encabezado: `check-circle` en `h-12 w-12 rounded-full bg-success/10 text-success` + `h1`. 4 `app-stats` (`S/stats/stats.component.ts:6`) en `stats-container` (skill `vendix-frontend-stats-cards`): `check-circle` `bg-success/10 text-success`, `refresh-cw` `bg-primary/10 text-primary`, `x-circle` `bg-error/10 text-error`, `ban` `bg-text-secondary/10 text-text-secondary`. Cuentan filas del archivo; los derivados van en una línea aparte.
- **Primaria** según 14.3: «Volver a <módulo>» (`return` válido) o, sin `return`, «Ver historial»; parte 1 con la 2 sin cargar: «Seguir con la parte 2» y «Volver» pasa a `outline`. «Nueva importación» es `outline`.
- **Reintentar filas con error:** crea un run hijo con esas filas (`parent_run_id`, u2-07) y abre su Revisar. El hijo usa el original ya guardado del padre (§18.2) y los dos resultados se enlazan sin sumarse.
- **Descargas** («Descargar errores»; «Descargar lo importado» = `GET …/export/imported`, u2-08): autor o `store:imports:read`, más la lectura del destino (§11.1). Se ocultan a los 7 días (D15).
- **Deshacer importación:** `outline-danger`, solo si `available_actions` trae `revert` y `now < undo_until`.
- **Parcial** (`partial`): `alert-triangle` «Se cargó una parte», primaria «Continuar» (solo hasta `can_continue_until`), «Volver a <módulo>» `outline` y «Lo que cargues ahora también se podrá deshacer hasta el <undo_until>».
- **Deshecha / deshecha en parte:** `rotate-ccw` «Deshiciste esta importación» / «Deshiciste una parte»; contadores de lo deshecho y lo bloqueado, «Descargar bloqueados» y «Deshacer lo que queda» (`outline-danger`) solo con ítems deshacibles y `now < undo_until`.
- **Más de 7 días** (`detail_level = 'summary'`, D15): sin tablas, datos del documento ni descargas; línea `lock` «Detalle resumido: pasados 7 días solo guardamos qué se cargó, cuándo y quién, sin los datos de las filas». Quedan contadores, archivos (nombre y huella) y vía; hojas «Hoja 1», «Hoja 2».
- **Toast:** `ToastService.success` (`S/toast/toast.service.ts:106`) solo si la persona está en otra pantalla del panel.

#### Deshacer (u5-06; D2; reglas en §9.5)

`FI/components/import-revert-dialog/` en `app-modal size="md" fullScreenOnMobile`:

```
+- Deshacer la importación #123 --------------------------------------------+
| ¿Qué quieres deshacer?                                                    |
| [x] Plan de cuentas (12)                                                  |
| [x] Saldos iniciales (1 asiento) · se incluye porque usa esas cuentas     |
| [x] Productos (412)                                                       |
| [check-circle] Se desharán 397 registros                                  |
| [shield-alert] 14 ajustes necesitan aprobación para deshacerse            |
|                           [shield-alert Solicitar aprobación de la reversión] |
| [lock] 14 no se pueden deshacer                              [Ver cuáles v]|
|        productos_siigo.xlsx · Hoja1, fila 14 · Camisa Azul M · Ya tiene ventas |
|        productos_siigo.xlsx · Hoja1, fila 20 · Camisa Roja L · El costo    |
|        cambió después de la carga                                         |
| [landmark] Se creará la reversión de AE-2026-000451 con la misma fecha    |
|                                     [Cancelar] [Deshacer 397 registros]   |
+---------------------------------------------------------------------------+
```

- La vista previa se pide al abrir y al cambiar casillas (`app-spinner` en el resumen). Nada se deshace antes de confirmar.
- **Dependencias** (`IMPORT_REVERT_DEPENDENCIES`, §9.5): marcar un módulo marca y bloquea sus dependientes con el motivo en texto; un dependiente bloqueado bloquea a sus padres («Las cuentas no se pueden desactivar: el saldo inicial ya está en una declaración»).
- **Dependencia blanda** (stock o cartera cargados sin asiento por D17), en **los dos sentidos**, sin bloquear: con «Saldos iniciales» marcado y stock o cartera sin marcar, `alert-triangle` «El stock y la cartera de esta importación se cargaron sin asiento porque tu balance ya los incluía: si deshaces solo los saldos iniciales, quedarán sin su contrapartida contable» y la casilla «Deshacer también Stock inicial (412) y Cartera (38)» sin marcar; con Stock o Cartera marcados y «Saldos iniciales» no, «Tus saldos iniciales incluyen este inventario (o esta cartera): si lo deshaces solo, la contabilidad seguirá mostrándolo» y la casilla «Deshacer también Saldos iniciales (1 asiento)» sin marcar.
- **Bloqueados:** «Ver cuáles» muestra los primeros 20 con `file_name` (enmascarado) y `locator` tal como los devuelve el servidor (§4.6; la UI no parsea `row_ref`) y el motivo de 14.9; con más de 20, «Ver los 134 en un archivo» → «Descargar bloqueados».
- **Permisos:** un módulo sin permiso de deshacer (columna «Deshacer» de §5.5) va con la casilla deshabilitada y «Necesitas permiso para deshacer <módulo>».
- **Gate de aprobación** (§9.4): los `approval_required` no cuentan en «Se desharán N» y forman su línea `shield-alert` con «Solicitar aprobación de la reversión» (`outline sm`). Después: «Esperando aprobación · 3 de 14» y, con `approved > 0`, «Reintentar los bloqueados» (deshace solo los aprobados). Rechazada: «Rechazada por <quien>: <motivo>». La primaria sigue deshaciendo el resto.
- **Primaria `danger`.** Al confirmar se cierra y Listo muestra la barra del deshacer (`reverting`). Al terminar: «Se deshicieron 397 · 14 bloqueados · 14 esperan aprobación · 0 fallidos», con «Descargar bloqueados», «Reintentar los fallidos» (si hay) y enlaces al ajuste compensatorio y a la reversión.

#### Chip de IA (u5-07; D1, D3)

`FI/components/import-ai-usage-chip/`: `<button type="button" aria-haspopup="dialog">` *pill* con `sparkles`, texto «IA · 4 %» («IA · menos del 1 %»; con `ai_unavailable` o `subscription_state`, «IA · no disponible»), `aria-label="IA usada: 4 % de tu saldo"`, colores `--vx-ai-*`. Abre `app-modal size="sm" fullScreenOnMobile` «Tu saldo de IA» con `app-ai-pool-meter` tal cual (`S/ai-tier-badge/ai-pool-meter.component.ts:36`, entrada `status` `:132`) alimentado con `ai_pool` de `GET store/subscriptions/usage` (`B/domains/store/subscriptions/controllers/subscription-access.controller.ts:97`; `AiPoolStatusView`, `FA/core/services/subscription-access.service.ts:263`) y la línea «Esta importación usó 4 % de tu saldo». `app-modal` atrapa el foco, cierra con Esc y lo devuelve al chip (`S/modal/modal.component.ts:181,346,370-376`). No se usa `app-dropdown`: envuelve lo proyectado en su propio `<button>`, abre siempre hacia abajo y usa `role="menu"` sin Esc (`S/dropdown/dropdown.component.ts:17-23,29,34,67`). Va en Analizando y en la barra fija de Revisar.

#### Bloque de Vex en el chat (u5-13; D7, §10.4)

`F/vex/components/vex-blocks/vex-block-import-handoff.component.ts`, un `app-card` dentro del mensaje:

```
+- [upload-cloud] Revisa y confirma en el Importador --------- [badge Requiere tu decisión] -+
| [warehouse] Incluye stock inicial de 412 productos                                         |
| [package] Productos 412 · [users] Clientes 230                                             |
| [sparkles] Leer 12 páginas usa ≈ 7 % de tu saldo de IA                                     |
|   <provider_note tal cual>                                                                 |
|                                                    [external-link Abrir en el Importador]  |
+--------------------------------------------------------------------------------------------+
```

- Título fijo; motivo con su icono y texto de 14.9; conteos por módulo con `IMPORT_TARGET_ICONS`; línea de costo solo con motivo `ai_consent` (`estimate.plan_month_percent` y `provider_note` tal cual). Badge con `import-status-badge`. «Abrir en el Importador» `outline sm` navega a **`handoff.url` del servidor** (helper único, también para Vexi); un chat puede tener varios bloques, ninguno sólido.
- **Cargando:** esqueleto de 3 líneas `motion-safe:animate-pulse`. **En curso:** badge por SSE y, en `applying`, `import-progress-bar` compacta. **Terminado:** «Importación completada: 598 creados» y «Ver en el Importador». **Vencido, fallido o descartado:** `clock` «Este análisis venció» y «Subir de nuevo» (`upload-cloud`, abre `new?context=<módulo>&from=vex`); si el adjunto sigue en el chat, «También puedes pedirle a Vex que lo analice de nuevo». **Sin `store:imports:use`:** `lock` «No tienes acceso a esta importación», sin botón. **Sin run** (filas pegadas): sin conteos ni badge; el botón abre `new?context=<módulo>&from=vex`.

### 14.5 Tarjetas de decisión

**Dos patrones de interacción** (el impacto lo decide el servidor, P10):

```
Bajo impacto: guarda al elegir                 Alto impacto: elegir y guardar
+- [help-circle] 7 SKU se repiten -------+     +- [alert-triangle] ¿Qué hacemos con «Cantidad»? -+
| (Quedarme con la última · Sugerida)    |     | ( ) Stock inicial: crea tu inventario …         |
| (Quedarme con la primera)              |     | ( ) Conteo: reemplaza tu stock …                |
| (Revisarlas una por una)               |     | ( ) Ajuste: suma o resta …                      |
+----------------------------------------+     | Esto cambia tu inventario: elige tú.            |
  pills = <button aria-pressed>                |                           [Guardar decisión]    |
                                               +-------------------------------------------------+
```

- **Bajo impacto** (guarda al elegir): opciones como `<button type="button" aria-pressed>` con la receta *pill* de los filtros, en `role="group"` con `aria-labelledby` al título. Tab recorre las opciones; **Enter, Espacio o clic guarda** (`PATCH …/decisions/:id`); moverse no guarda nada. Al guardar, la tarjeta se pliega a la zona 6, una región `role="status"` anuncia «Guardado: Duplicados: quedarme con la primera» y el foco pasa al título de la siguiente tarjeta abierta (`tabindex="-1"`) o, si no queda ninguna, a «Cambiar» de esa línea en la zona 6. Con más de 6 opciones: las 3 más probables + «Otro…» (`app-selector [searchable]`, guarda al elegir).
- **Alto impacto** (stock, inventario, contabilidad, D13): `<input type="radio">` nativos en `role="radiogroup"`, nada marcado, borde `border-warning/25`, `alert-triangle`, y «Guardar decisión» (`outline sm`, siempre habilitado: sin opción marcada muestra bajo el grupo «Elige una opción» y lo enfoca). «Recomendada» es solo una etiqueta junto a la opción.
- **Confirmación escrita** (`requires_typed_confirmation: boolean`; un solo patrón): la tarjeta muestra la consecuencia en una línea `text-warning` («Inventario y cartera quedarán dos veces») y un `app-input` «Escribe CARGAR para confirmar»; «Guardar decisión» valida el texto sin distinguir mayúsculas.
- Quién sugirió (`suggested_by`, §4.6; `chosen_by` solo dice si eligió la persona o quedó la sugerencia): `rule` «Lo reconocimos» (`check-circle`), `cache` «Recordado» (`history`), `classifier` «Sugerido por IA» (`sparkles`); abierta sin sugerencia: «Elige tú» (`help-circle`).

| Caso | Al crearse | Se ve | Cuenta en «N decisiones» |
|---|---|---|---|
| Bajo impacto con sugerencia | `resolved`, `chosen_by = 'suggested'` | Zona 6: «Duplicados: quedarme con la última · Cambiar»; «Cambiar» abre la tarjeta en su lugar | No |
| Bajo impacto sin sugerencia | `open` | Tarjeta en zona 5 | Sí |
| Alto impacto | `open`, nada marcado | Tarjeta con «Guardar decisión» | Sí |
| `price_change` (±50 %) | `open`, sin preselección | Tarjeta de bajo impacto | Sí |

El contador de la barra y «Necesitamos N decisiones» cuentan solo las `open`. `kind` es una lista cerrada (u0-03) = la primera columna de esta tabla.

| `kind` | Título · opciones | Impacto | Dueña |
|---|---|---|---|
| `target` | «¿Qué datos tiene «Hoja2»?» · módulos probables (la sugerida primero) + «Otro…» + «No importar esta hoja». Mismo valor que «Módulo» | Bajo | §3.3 |
| `column` | Sin tarjeta: se resuelve en la cabecera o en Columnas. Cuenta solo si la columna es obligatoria («Falta elegir la columna del SKU») | Bajo | §3.3 |
| `format` | Sin tarjeta propia: línea en Columnas y en la zona 6. «Fechas: día/mes/año» · «Decimales con coma» · «Unidad: kilogramos» · «Partir “Camisa roja talla M” en Nombre y Talla». Sugerida por la IA (`suggested`) o, sin IA, elegida a mano con «Partir…»; se aplica como operación determinista | Bajo | §3.3, §7.6 |
| `relation` | «¿Cómo se relacionan Productos y Proveedores?» · `app-selector` «Columna de Productos» [Proveedor] = `app-selector` «Campo de Proveedores» [NIT] · conteo en vivo «18 coinciden · 6 nuevas» · «No relacionar». Se abre desde la zona 5, «Relacionar con…» y «Relaciones», en `app-modal fullScreenOnMobile`; guarda con «Guardar relación» | Bajo | §3.3, §4.6 |
| `movement` (tabla de Stock o Ajustes) | «¿Qué hacemos con estas cantidades?» · Stock inicial: crea tu inventario desde cero · Conteo: reemplaza tu stock por esta cantidad · Ajuste: suma o resta al stock que ya tienes. Mismo valor que «Qué hacer» | Alto | §5 |
| `column_movement` (cantidad en Productos) | «¿Qué hacemos con la columna «Cantidad»?» · Stock inicial · Conteo · Ajuste · No es stock: no importar esta columna. Se guarda por columna | Alto | §5, §10.3 |
| `location` | Varias bodegas y sin columna de bodega: «¿A qué bodega entra este stock?» · `app-selector` con las bodegas. En una factura de proveedor (u4-07): «¿A qué bodega llega esta compra?», de impacto bajo, porque la orden en borrador no mueve stock (D13) | Alto | §5 |
| `supplier` | Factura de proveedor (u4-07): «¿Quién es el proveedor de esta factura?» · Crear «<nombre>» (con NIT y permiso de crear proveedores) · los proveedores activos de la tienda, primero los que se parecen. Solo aparece si el NIT no está y el nombre no basta; si después se corrige el NIT, se vuelve a preguntar. El NIT del propio negocio no cuenta como el del proveedor | Bajo, sin preselección | §5.3.3 |
| `purchase_lines` | Factura de proveedor (u4-07): «N líneas no están en tu catálogo» · Cargar la orden sin esas líneas. La otra salida es corregir el SKU o crear el producto; al quedar todas cotejadas, la tarjeta se cierra | Bajo, sin preselección | §5.3.3 |
| `duplicate` | «7 SKU se repiten en el archivo» · Quedarme con la última (sugerida) · Quedarme con la primera · Revisarlas una por una (abre el filtro) | Bajo | §3.1, §5 |
| `price_change` | «32 precios cambian más de la mitad» · Aplicar · Revisarlos uno por uno · No actualizar precios. No fuerza el enlace de Vex (D13) | Bajo, sin preselección | §5.5 |
| `row_limit` | Bloqueante. «No pudimos dividir tu archivo: <motivo del servidor>» · «Subir versión reducida» (`refresh-cw`) · «Descartar importación» | — | §12.1 |
| `staging_capacity` | Bloqueante. «Tienes 140.000 filas en importaciones abiertas; termina o descarta una para analizar esta» · una línea por importación abierta (#, fecha, filas) con «Abrir» y «Descartar» (`outline-danger sm`, confirmación de 14.3) · «Reintentar análisis» | — | §4.3 |
| `fiscal_not_ready` | Bloqueante. «Antes de cargar contabilidad: <lo que falta>» · «Ir a Contabilidad» (`external-link`) | — | §6.1 |
| `approval` | Ver Cargando | Alto | §5.3.2 |
| `period` | «Se creará el periodo Diciembre 2026. Este periodo queda aunque deshagas la importación» (o «Se crearán 4 periodos…») · Crear y seguir · Cambiar la fecha de corte | Alto | §6.3, §6.5 |
| `balance_columns` | «¿Qué columnas son el saldo al corte?» · `app-selector` por columna | Alto | §6.3 |
| `result_accounts` | «Tu balance trae cuentas de resultado por $X» · Cargarlas tal cual · Corregir el archivo («Subir versión corregida») · Excluirlas. La recomendada depende del corte | Alto | §6.3 |
| `opening_plug` (D16) | «El balance no cuadra: le faltan $X al débito» (y, si viene de `opening_double_count`, «Diferencia por lo ya registrado en 1435 que no está en el archivo») · Agregar una línea de cuadre a **Apertura: patrimonio** (`opening_balance.equity`, 370505 por defecto, editable con `app-account-select`, `S/account-select/account-select.component.ts:95`; la línea se ve en la tabla) · Corregir el archivo («Subir versión corregida»). Por defecto no se carga | Alto | §6.3 |
| `opening_includes_subledgers` (D17) | Una por inventario, clientes y proveedores: «¿Tus saldos contables ya incluyen la cartera de clientes?» con lo que trae el balance, lo que se carga y la diferencia · Sí: sin asiento (CARGAR si difieren) · No: generar sus asientos | Alto | §6.4 |
| `opening_includes_advances` (u6-09, u6-10) | «Tu balance trae $170.000 en <cuenta>, y esta importación trae $50.000 en saldos a favor y $120.000 en planes separe… ¿Ya incluye estos anticipos de clientes?». Una por cuenta y para toda la importación, con balance, saldos, planes, suma y diferencia. Sí, los dos · Solo los saldos a favor · Solo los planes separe · No. Recomendada solo si coincide exacto; declarar más de lo que trae el balance pide confirmación escrita; sin saldo en la cuenta solo se ofrece «No». Al cargar se compara otra vez con la cuenta y con lo que otras importaciones cargaron sin asiento: si algo cambió, no carga y pregunta de nuevo. Vex nunca la responde | Alto | §18.6.1 |
| `opening_includes_expenses` (u5-41) | «Esta importación trae 12 gastos por $3.400.000 con fecha hasta el 31/12/2026, el corte de tus saldos iniciales. ¿Tus saldos iniciales ya incluyen estos gastos?». Una para toda la importación, sin respuesta sugerida; sale con saldos iniciales vivos en el libro donde queda el asiento de `expense.approved`, o con los que trae la misma importación, y no sale con la contabilidad de gastos apagada. **Sí:** no se cargan y el resultado lo dice; lo que siga por pagar va en las cuentas por pagar de apertura. **No:** se cargan pendientes. Si cambia el corte o hay más gastos, pregunta otra vez; al cargar se compara el corte de nuevo y, si es otro, la fila queda con error. Los importados se vuelven a preguntar al aprobarlos (`EXPENSE_BEFORE_OPENING_BALANCE`): la pantalla y Vex lo preguntan, y un flujo automático no los aprueba. Vex nunca la responde | Alto | §5.3.3 |
| `layaway_stock` (u6-10) | «No hay inventario para N planes separe»: nombra hasta tres planes con cuántas unidades aparta cada uno y cuántas hay en una bodega de venta, contando ya lo que trae esta importación; cada fila dice las suyas. Corregir (subir el inventario o el archivo) · Dejar esos planes por fuera, que siguen en el archivo. Nunca deja inventario en negativo; Vex nunca la responde | Alto | §18.3 |
| `opening_double_count` | «Ya registraste inventario o cartera con asiento: el balance los contaría dos veces». Tabla por cuenta: cuenta · en el archivo · ya registrado · se carga; nota «1435 se compara con 143505». Si una cuenta registrada tiene varias subcuentas del archivo o ninguna, su fila trae el selector «¿En qué subcuenta del archivo está esto?» (hojas del subárbol y «No está en el archivo», que deja la diferencia en `opening_plug`). Descontar lo ya registrado (recomendada) · Cargar igual (confirmación escrita) | Alto | §6.4 |
| `opening_exists` | «Parece que ya cargaste saldos iniciales en AE-2026-000451 (38 cuentas, 31/12/2026)». De otra importación en su ventana y con permisos: Reemplazar («La importación #120 quedará deshecha…») · No cargar saldos iniciales. De la vía vieja: «Anula el asiento AE-2026-000451 desde Contabilidad → Asientos y vuelve a cargar» y, si está publicado, «Cargar igual» (confirmación escrita) | Alto | §6.3 |
| `opening_overlap` | «Ya hay 37 asientos hasta el 31/12/2026; los saldos iniciales se sumarán a ellos» · No cargar saldos iniciales · Cargar igual (confirmación escrita) | Alto | §6.3, §6.5 |
| `auto_entries_overlap` | «En Octubre 2026 Vendix ya contabilizó 312 asientos automáticos» · Excluir esos periodos (recomendada) · Importar igual (confirmación escrita) | Alto | §6.5 |
| `puc_seed` | «Tu tienda no tiene plan de cuentas: sembraremos el PUC colombiano y lo completaremos con tu archivo. La siembra no se deshace» · Sembrar y seguir · **No cargar las tablas contables** (las excluye) | **Alto** | §6.2 |
| `puc_intermediate` · `puc_existing_conflict` · `puc_leaf_with_entries` | «Se crearán 3 cuentas intermedias: 1105 Caja…» · «La cuenta 110505 ya tiene movimientos: no puede tener subcuentas nuevas» · Omitir estas subcuentas | Alto | §6.2 |
| `puc_nature_conflict` | «La cuenta 159905 Provisión propiedades viene con una naturaleza distinta a la de su cuenta padre» · Usar la de la cuenta padre · Mantener la de mi archivo (para cuentas que restan de su grupo). Una respuesta por tabla; para una sola cuenta, se corrige su celda | Alto | §6.2 |
| `puc_leaf_mapped` | «110505 está en Mapeo de cuentas (Caja general) y tu archivo le crea subcuentas: los asientos automáticos de Caja general seguirán cayendo en 110505» · Omitir las subcuentas (recomendada) · Crearlas (confirmación escrita). «Ir a Mapeo de cuentas» (`external-link`) solo abre la pantalla | Alto | §6.2 |
| `reactivate_inactive` | Si lo desactivó un deshacer: sin tarjeta, la fila dice «Se reactivará». Si lo desactivó una persona: «3 cuentas estaban desactivadas» · Reactivarlas · Omitirlas | **Alto** | §6.2, §5 |

**Avisos contables** (línea `alert-triangle` sobre la tabla, sin decisión ni bloqueo; textos y casos dueños en §6.3–§6.5): balance con inventario o cartera sin datos del submódulo («Inventario mostrará 0») · «Se ignoraron 23 filas de totales: solo se cargan las subcuentas».

### 14.6 Estados vacíos, de carga, de error y cierre

`app-empty-state` (`S/empty-state/empty-state.component.ts:9`) en `mode="empty"` con `icon`, `title`, `description`, `actionButtonText`/`actionButtonIcon` (`:67-80`) y `secondaryActionText` (`:83-89`); `mode="filtered"` trae «Limpiar filtros» (`:57-65`); `mode="error"` solo «Reintentar» (`:52`), para errores de red.

| Pantalla | Vacío | Cargando | Error | Éxito | Parcial |
|---|---|---|---|---|---|
| Subir | zona + 3 ejemplos | barra fina por archivo | línea del archivo con qué hacer | arranca el análisis | un archivo con aviso: «Analizar N archivos» |
| Analizando | — | barra + etapas + tiempo | `failed` → cierre | pasa a Revisar | pausa por saldo o permiso |
| Revisar | todo no soportado o diferido → `app-empty-state` | esqueleto | franja por motivo; error bajo la celda | 0 pendientes, «Lista para cargar» | «3 filas no se cargarán» |
| Cargando | — | barra global + línea por tabla | tabla con «x con error» | pasa a Listo | detenida → Listo parcial |
| Listo | — | — | «Con error N» + «Descargar errores» | 4 contadores + «Volver a <módulo>» | «Se cargó una parte» + «Continuar» |
| Deshacer | «No queda nada por deshacer» | `app-spinner` en el resumen | «N fallidos» + «Reintentar los fallidos» | «Se deshicieron N» | bloqueados y aprobaciones con su línea |
| Historial | «Todavía no has importado nada» | esqueleto | `mode="error"` | lista | — |
| Bloque de Vex | — | esqueleto | «Este análisis venció» | «Importación completada» | badge del estado |

| Situación | Componente y texto |
|---|---|
| Historial vacío | `mode="empty" icon="history"`: «Todavía no has importado nada» · «Nueva importación» |
| Filtro sin resultados | `mode="filtered"`: «Ninguna fila con errores» |
| Todo el archivo no se importa aquí | `icon="ban"` «Este archivo trae ventas anteriores: se podrán cargar en la próxima versión» · primaria «Guardar archivo» (§18.2) · secundaria «Subir otro archivo»; desde O6 queda en el archivo histórico. Diferido: `icon="inbox"` «Este archivo es un extracto bancario: todavía no se importa desde aquí» · primaria «Guardar archivo» · «Usar Carga con plantilla» · «Subir otro archivo» |
| Run `failed` | `icon="x-circle"` «No pudimos completar esta importación» + el texto de su `failure_code` (14.9) · su acción (por defecto «Subir de nuevo», que abre `new?context=` igual; el original ya se borró, D5) · secundaria «Ver historial» |
| Run `cancelled` / `expired` | `icon="ban"` «Descartaste esta importación» / `icon="clock"` «Este borrador venció: sube el archivo de nuevo para empezar otra vez» · mismas acciones |
| Run de otra tienda o inexistente | `icon="alert-circle"` «No encontramos esta importación» · «Ir al historial» |
| Error de red | `mode="error"` → «Reintentar» |
| Cargando un run | Esqueleto de cabecera, pasos y tabla con `motion-safe:animate-pulse` (`bg-text-secondary/10`). Nunca pantalla en blanco |
| SSE caído | Sin aviso si el polling de respaldo responde (§13.1). Tras 3 fallos: franja `warning` «Perdimos la conexión; seguimos intentando» |
| Visor sin páginas tras cargar | «Las páginas del documento se borraron al terminar la carga para proteger tus datos» (D5) |

### 14.7 Historial (u5-05)

**Una sola ubicación:** pestaña «Historial» (`/admin/settings/imports/history`). La ruta vieja `/admin/settings/bulk-uploads` (`FA/routes/private/store_admin.routes.ts:914`) redirige ahí. Vías: «Importación inteligente» (`upload-cloud`), «Carga con plantilla» (`file-spreadsheet`), «Vex» (`bot`). No hay vía «API» (SP27).

```
+- Importación inteligente  [Nueva importación] [Historial] ----------------------------+
| [history Este mes 12] [upload Registros este mes 4.310] [sparkles IA este mes 18 %] [rotate-ccw Se pueden deshacer 3] |
| [search Buscar por archivo…]                      [filter Estado v] [Módulo v] [Vía v] |
| #    Fecha   Quién  Archivos              Módulos        Estado               Vía      |
| 124  4 dic.  Ana    factura-0012.pdf      Compras 14     [Requiere tu decisión] Importación inteligente [trash-2] |
| 123  4 dic.  Ana    productos_siigo.xlsx  Productos 412  [Completada]         Importación inteligente |
| —    3 dic.  Luis   clientes.xlsx         Clientes 230   [Completada]         Carga con plantilla |
+---------------------------------------------------------------------------------------+
```

- Módulo estándar (skill `vendix-frontend-standard-module`): 4 `app-stats` en `stats-container`, búsqueda sticky (`app-inputsearch`, `S/inputsearch/inputsearch.component.ts:24`) con filtros en `app-options-dropdown`, `app-card` con `app-responsive-data-view` de solo lectura (`cardConfig` bajo `lg`: título = archivos, badge = estado, cuerpo = fecha · quién · módulos) y `app-pagination`. Offsets `top-header-tabs` y `top-header-tabs-search`. Columnas: #, fecha, quién, archivos (§11.5), módulos con conteo, IA, estado (badge de 14.3), vía. Sin primaria. Estadísticas del mes calendario de la tienda; «IA este mes» = % del saldo del mes usado por importaciones.
- **Descartar desde el historial:** solo en filas propias en `uploaded`, `analyzing`, `needs_input` (sin páginas aplicadas) o `ready`: acción de fila «Descartar» (`trash-2`, `aria-label="Descartar importación #124"`) con la confirmación de 14.3.
- **Archivo original:** en cada importación confirmada, «Descargar archivo original» y, para el dueño, «Eliminar archivo original» (u5-04a, §18.2). «Deshacer» solo si `available_actions` lo trae: en B1, nunca.
- Vía de cargas viejas (`FI/components/import-origin-badge/`): `session_id LIKE 'bi_%'` = Vex (`B/domains/store/bulk-import/services/bulk-import.service.ts:350`); el resto, «Carga con plantilla». Endpoint `GET store/imports/history`; `bulk-upload-logs` no cambia.
- **Visibilidad:** `store:imports:use` ve sus importaciones; `store:imports:read`, también las de otras personas; `store:bulk_uploads:read` (`B/domains/store/bulk-uploads/bulk-upload-logs.controller.ts:59`) ve las filas «Carga con plantilla» y «Vex». La pestaña aparece con cualquiera de los tres. Una carga vieja abre su detalle de hoy, que exige `store:bulk_uploads:read` (`:162-163`); sin él la fila no es clicable. Reemplaza al `BulkUploadHistoryPageComponent` de F0 (`W:FI/imports.routes.ts:56-61`).
- **Adjunto de Vex** (SP22): «Archivo del chat eliminado tras importar», o «El archivo se conserva porque está guardado en <registro>».

### 14.8 Accesibilidad de la tabla editable

- **Escritorio:** `role="grid"` con `aria-rowcount` (total del servidor), `aria-colcount` y `aria-rowindex` real por fila paginada. Foco itinerante (`tabindex="0"` en una celda): flechas, Inicio/Fin, Enter o F2 edita, Esc cancela; Tab sale hacia la barra fija.
- **Siguiente pendiente:** botón de la barra y Alt+↓ en la tabla (`aria-keyshortcuts`).
- **Celda con error:** `aria-invalid="true"` y `aria-describedby` a su mensaje. **Cabecera con decisión abierta:** `alert-triangle` y `aria-describedby` a «Elige qué hacer con esta columna».
- **Contadores:** «3 errores · 1 decisión» en `aria-live="polite"`, solo cuando cambia el número.
- **Móvil:** tarjetas `role="list"`/`listitem`; «Corregir» con `aria-label="Corregir Camisa Roja L"`.
- **Tarjetas de decisión:** pills `aria-pressed` (bajo impacto) y radios nativos (alto impacto) según 14.5; nunca un `radiogroup` que guarde al cambiar.

### 14.9 Textos (dueña de los textos; §3.3, §8.5, §9, §10.4, §13.2 y UNITS se alinean aquí)

| Evita | Usa |
|---|---|
| «Run», «staging», «handler», «payload», «revisión» | «Importación», «borrador», —, —, «cambios» |
| «Tokens», «cupo», «pool», «ventana de 5 h», «saldo mensual de tu plan» | «**Saldo de IA**», en porcentaje: «Usa ≈ 12 % de tu saldo de IA»; bajo 1 %, «menos del 1 %». Tokens solo dentro de `app-ai-pool-meter` |
| «Error de validación en fila 14» | «Fila 14: falta el SKU. Escríbelo o excluye la fila» |
| «409 conflicto» | «Los datos cambiaron mientras revisabas» |
| «Operación irreversible» | «Podrás deshacerlo hasta el 15 dic., salvo lo que ya tenga ventas o movimientos» |
| «hasta 270 k» como promesa | «Usa hasta ≈ 12 % de tu saldo» (el servidor corta en `estimate × 1,2`, §7.4) |
| «Carga del módulo», «importador viejo», «Carga masiva» | «Carga con plantilla» (D11) |
| «Cancelar importación», «En cola», «intento N» | «Descartar importación», «Esperando turno» |
| «Ordenar con IA», «Volver a leer esta página» | «Mejorar con IA» |
| «Detectado por regla», «Cuadrar contra 370505» | «Lo reconocimos», «Agregar una línea de cuadre a Apertura: patrimonio» |

**Acciones por motivo.** Etiqueta exacta por id de `available_actions` (§8.5); primaria en negrita (variante entre paréntesis); el resto `outline sm`. u5-01 las guarda como constante única por id en `copy/common.ts`; Vex y las specs usan las mismas.

| Motivo | Texto | Acciones (id → etiqueta) |
|---|---|---|
| `ai_consent` | «40 páginas escaneadas necesitan IA para leerse» | `read_all` → **«Leer con IA»** (`ai`; «Leer N páginas» si no alcanza) · `read_range` → «Elegir páginas» (primaria con > 50 págs.; oculto con N = 0) · `read_at_reset` → **«Leer cuando vuelva tu saldo»** (`ai`, solo con `available_state = exhausted`) · `skip_ai` → «Seguir sin IA» · `buy_topup` → «Comprar recarga» (si no alcanza) |
| `ai_quota`, vuelve dentro del borrador | «La IA se pausó porque se acabó tu saldo de IA por ahora. Leímos 18 de 40 páginas. Vuelve a estar disponible a las 15:40.» | `resume_now` → **«Reanudar ahora»** (`ai`) si ya alcanza; si no, `buy_topup` → **«Comprar recarga»** (`primary`) · `resume_at_reset` → «Reanudar a las 15:40» · `continue_partial` → «Continuar con lo leído» · `manual_entry` → «Escribir a mano» |
| `ai_quota`, no cabe | Igual, más «El borrador vence antes de que vuelva tu saldo de IA.» | **«Comprar recarga»** (o **«Reanudar ahora»** con recarga vigente) · «Continuar con lo leído» · «Escribir a mano» |
| `ai_quota`, fuente ya borrada | «Ya no podemos leer el resto de este documento.» | **«Continuar con lo leído»** · «Escribir a mano» |
| `ai_unavailable` (D20, literal) | «Tu plan no incluye saldo de IA» | `skip_ai` → «Seguir sin IA» · `manual_entry` → «Escribir a mano»; en Revisar ambas `outline` (la primaria es «Cargar»). Nunca recarga ni cambio de plan |
| `subscription_state` | «Tu suscripción no está activa: no podemos usar IA ni cargar datos» | `go_to_subscription` → «Ir a mi suscripción» · `skip_ai` → «Seguir sin IA» |
| Páginas `failed_ai` | «No pudimos leer las págs. 3–4 de factura-0012.pdf» + «La IA no respondió a tiempo» · «La IA está ocupada; intenta en unos minutos» · «La IA devolvió algo que no pudimos entender» | `retry_pages` → «Volver a intentar» (`sparkles`; relectura por lote con su confirmación) · `exclude_pages` → «Excluir estas páginas» · `manual_entry` → «Escribir a mano» |
| `decisions` | «Necesitamos N decisiones» | **«Cargar N registros»** (lleva a la primera pendiente) |
| `approval` | «Esta tienda exige aprobar los ajustes de inventario: N filas esperan aprobación» · «Aprobadas n de m» | **«Revisar aprobaciones»** · «Excluir ajustes y seguir» |
| Parte anterior (`IMPORT_SPLIT_ORDER`) | «Carga primero la parte 1: esta parte usa registros que se crean allí» | «Ir a la parte 1» |
| `row_limit` | «Tu archivo tiene 73.412 filas; el máximo por importación es 50.000» · > 100.000: «… es más de lo que podemos dividir. Reduce el archivo y vuelve a subirlo» · tarjeta: «No pudimos dividir tu archivo: <motivo>» | «Dividir en 2 importaciones» · «Quitar archivo» · «Subir versión reducida» |
| Fuente con error de plataforma (`import_ai_config_error`) | «No pudimos leer este documento por un problema nuestro; ya lo estamos revisando» | «Escribir a mano» |
| Sin módulo (`unsupported_kind`) | Etiqueta del tipo (§18.3; `other` = «Este tipo de dato») + «: Se podrá cargar en la próxima versión. Tu archivo queda guardado.»; desde O6, «: Se guarda para consulta» | Desde O6: «Cambiar destino», si puede ir a algún módulo; pide «Analizar» otra vez |
| Diferido (`deferred_kind`) | «<Etiqueta>: aún no se importa aquí» | «Usar Carga con plantilla» |
| Descartar | «¿Descartar esta importación?» · «Se borran el borrador y sus archivos. La IA usada no se devuelve.» | **«Descartar»** (`danger`) · «Volver» |
| Deshacer con aprobación | «N ajustes necesitan aprobación para deshacerse» → «Esperando aprobación · n de m» | «Solicitar aprobación de la reversión» · «Reintentar los bloqueados» · «Reintentar los fallidos» |

**Entrega básica** (B1; u6-00, u5-03a, u5-04a, u5-05). Las filas marcadas «hasta O2» se reemplazan cuando llega el deshacer.

| Dónde | Texto |
|---|---|
| Subir, formatos | «Excel, CSV o texto con columnas · hasta 10 archivos» |
| Formato apagado | «Todavía no leemos <PDF, fotos…>. Expórtalo a Excel o CSV y súbelo» |
| Texto sin columnas | «Pega una tabla con columnas, por ejemplo copiada de Excel. La lectura de texto libre llega en una próxima versión» |
| Más filas por cargar que el tope | «Hay 23.000 filas por cargar y el máximo por importación es 10.000. Divide el archivo y súbelo por partes» |
| Más filas que las que leemos | «Tu archivo tiene 73.000 filas y podemos leer hasta 50.000. Divide el archivo y súbelo por partes» |
| Nada por cargar (Revisar) | «No hay registros nuevos por cargar: <40 ya existen · 100 fuera de alcance>. Guarda el archivo para conservarlo completo» · primaria «Guardar archivo» |
| Guardar sin cargar | Modal: «¿Guardar el archivo?» · «No se crea ni se cambia ningún registro» · resultado: «Archivo guardado. No se cargó ningún registro», con el recuento y «Descargar archivo original» |
| Reintento | «Reintento de la importación #N» · original ya eliminado: «El archivo original ya se eliminó. Puedes cargar estas filas, pero no quedará copia» |
| Carga interrumpida, registro dudoso | «Revisa este registro: la carga se interrumpió mientras se guardaba» |
| Tabla fuera de alcance | «Se podrá cargar en la próxima versión. Tu archivo queda guardado.» |
| Hoja oculta | «Hoja oculta: no se carga. Si la necesitas, muéstrala en Excel y vuelve a subir el archivo» |
| SKU o código tomado de otro dato | «Usamos el código de barras como SKU» · «Usamos el NIT como código del proveedor» |
| Falta el dato que identifica | «Escribe el SKU o el código de barras» · «Escribe el código o el NIT del proveedor» |
| Columna «Proveedor» en Productos | «Para crear proveedores, sube una hoja con su NIT o código. El dato queda en tu archivo guardado» |
| Creado sin inventario | Resumen: «367 creados · 2 sin inventario» · fila: «El producto se creó, pero su inventario no se cargó: <motivo>. Cárgalo en Inventario → Ajustes» · motivo de una celda con varias variantes: «la cantidad no dice a cuál variante corresponde» |
| Repetido | «Ya existe: mismo código de barras 7701234567890» (o «mismo SKU», «mismo documento», «mismo correo», «mismo NIT») |
| Repetido de otra tienda (hasta O2) | «Ya existe en otra tienda de tu organización. Podrás agregarlo a esta tienda en la próxima versión» · resumen: «N ya existen en otra tienda» |
| Posible repetido | «Posible repetido: se llama igual que <nombre>. Si es otro, escríbele su código o documento» · de otra fila del archivo: «Posible repetido: se llama igual que la fila 14 de tu archivo. Si es otra persona, escribe su documento, su correo o su teléfono» |
| Homónimo que sí se crea | «Se llama igual que la fila 14, con otro teléfono: se crean los dos» |
| Existencias de un producto ya cargado (hasta O2) | «Este producto ya existe: su inventario no cambia. Cárgalo en Inventario → Ajustes → Carga con plantilla» |
| Libro con más de 20 hojas | «El libro tiene 25 hojas y el máximo son 20. Divide el libro en varios archivos» |
| Hoja con más de 200 columnas | «Se leyeron las primeras 200 columnas. Las demás quedan en tu archivo guardado» |
| Qué hacer con el repetido (hasta O2) | «Se deja como está. Pronto podrás actualizarlo o reemplazarlo» |
| Inventario de un repetido (hasta O2) | «Este producto ya existía: su inventario no cambia» |
| Asientos del inventario | «Se registrarán 367 asientos, uno por producto o variante, por $4.200.000 en total: <cuenta débito> contra <cuenta crédito>» · sin costo: «Sin costo no se registra asiento» · Confirmar: «Esta versión todavía no los anula en bloque» · resultado: «367 asientos registrados», «Registrando asientos: 210 de 367» o «Faltan 2 asientos por registrar», con sus productos |
| Cuenta mal configurada | «No podemos cargar el inventario: la cuenta de <concepto> no sirve. Corrígela en Mapeo de cuentas o carga sin la cantidad» |
| Confirmar (hasta O2) | «Esta versión todavía no deshace la carga. Revisa antes de cargar: lo que ya existe no se toca» |
| Detener (hasta O2) | «¿Detener la carga?» · «Lo ya cargado se queda; podrás continuar después» |
| Parcial (hasta O2) | «Se cargó una parte. Puedes continuar hasta el <fecha>» |
| Archivo no guardado | «No pudimos guardar tu archivo, así que no cargamos nada. Intenta de nuevo» |
| Eliminar original | «¿Eliminar el archivo original?» · «No se puede recuperar. Lo que ya cargaste no cambia» · escribir ELIMINAR |

**Cierre `failed`** (`failure_code`, lista cerrada de u0-03; el run no muestra `close_reason`, que solo vale `user_closed`/`auto_closed`/`handed_off`):

| `failure_code` | Texto | Acción |
|---|---|---|
| `upload_unverified` | «No pudimos verificar el archivo que subiste» | «Subir de nuevo» |
| `file_unreadable` | «No podemos leer tus archivos: están dañados, protegidos con contraseña o en un formato que no leemos. Expórtalos a Excel, CSV o PDF» | «Subir de nuevo» |
| `analysis_infra` | «Tuvimos un problema de nuestro lado; ya lo estamos revisando» | «Ver historial» |
| `apply_nothing_applied` | «La carga se detuvo y no se escribió nada. Tu archivo quedó guardado» | «Subir de nuevo» · «Descargar archivo original» |

**Motivos del enlace de Vex** (bloque `import_handoff` y 409 `IMPORT_VEX_HANDOFF_REQUIRED`; ids de §10.3/§10.4; `copy/vex.ts`):

| Id | Icono | Texto |
|---|---|---|
| `stock` | `warehouse` | «Incluye stock inicial de 412 productos» (o «conteo» / «ajuste») |
| `accounting` | `landmark` | «Incluye contabilidad: saldos iniciales de 38 cuentas» |
| `rows` | `table` | «Son 1.240 filas: más de las 500 que puedo confirmar aquí» |
| `ai_consent` | `sparkles` | «Hay 12 páginas por leer con IA: acepta el costo en el Importador» |
| `ai_unavailable` | `sparkles` | «Tu plan no incluye saldo de IA: escríbelo a mano en el Importador» |
| `ai_review` | `sparkles` | «Hay datos leídos con IA: revísalos antes de cargar» |
| `ai_rows` | `sparkles` | «Son filas leídas con IA de un documento: se revisan en el Importador» |
| `layout` | `columns-2` | «La tabla del PDF salió desordenada: ordénala en el Importador» |
| `file` | `file-plus` | «Los archivos se analizan en el Importador» |
| `importer_action` | `upload-cloud` | «Esto se hace en el Importador, donde ves el costo y lo confirmas tú» |
| `unsupported` | `ban` | «Vendix aún no importa <Etiqueta> desde aquí: usa su carga de hoy» |

**Motivos del deshacer** (`RevertBlockReason`, §9; `copy/revert.ts`):

| Motivo | Texto |
|---|---|
| `used_downstream` | «Ya se usa en otros registros» (venta, orden de compra, receta, factura…; de la parte 2: «Ya se usa en la parte 2 de esta importación»). Variante con stock compensado a 0: «XL quedó en 0; elimínala desde el producto si ya no la necesitas» |
| `changed_after_import` | «Cambió después de la carga»; `cost_price_change`: «El costo cambió después de la carga» |
| `stock_moved_after` | «El inventario tuvo movimientos después (ventas, traslados o ajustes)» |
| `cost_layer_consumed` | «Ese stock ya se vendió o se usó» |
| `payment_registered` | «Ya tiene pagos registrados» |
| `period_closed` | «Su periodo contable está cerrado» |
| `declaration_presented` | «Ya está en una declaración presentada» |
| `entry_reconciled` | «El asiento ya está conciliado» |
| `entry_pending` | «El asiento todavía se está procesando; intenta en unos minutos» |
| `payroll_settled` | «Ya está en una nómina liquidada» |
| `user_logged_in_after_import` | «La persona ya entró a Vendix con ese acceso» |
| `approval_required` | «Necesita aprobación antes de deshacerse»; rechazada: «Rechazada por <quien>: <motivo>» |
| `window_expired` | «Pasaron los 7 días para deshacer» |
| `not_found` · `already_reverted` | «Ya no existe» · «Ya se había deshecho» |

Literales: cuenta de cuadre «Apertura: patrimonio (370505)» (D16). Fechas «15 dic.» y horas «15:40» en la zona de la tienda (skill `vendix-date-timezone`); miles con punto; tuteo; «#123» = `number`.

### 14.10 Iconos (`S/icon/icons.registry.ts` @ `13e1ef800`; línea)

| Uso | Clave (línea) |
|---|---|
| Subir y formatos | `upload` (558), `upload-cloud` (538), `file-plus` (586), `file-spreadsheet` (663), `file-text` (445), `image` (522), `camera` (599), `clipboard` (559), `folder-open` (527) |
| IA | `sparkles` (493), `bot` (657) |
| Mapa, tabla y columnas | `table` (752), `layers` (543), `link` (530), `git-merge` (769), `scissors` (815), `list-checks` (722), `columns-2` (545), `panel-right-close` (823), `inbox` (705) |
| Módulos (`IMPORT_TARGET_ICONS`, u5-01) | Productos y servicios `package` (440) · Clientes y socios `users` (412) · Proveedores `truck` (481) · Stock y ajustes `warehouse` (480) · Plan de cuentas `book-open` (631) · Saldos, asientos y bancos `landmark` (619) · Compras y gastos `receipt` (594) · CxC/CxP `calculator` (598) · Empleados `user-check` (462) · Recetas `chef-hat` (743) · Menús `utensils` (753) · Listas de precio `tag` (441) · Estaciones `concierge-bell` (595) · Seriales `barcode` (465) · Habitaciones `bed-double` (384) · Categorías y marcas `layers` (543) |
| Edición | `pencil` (655), `plus` (397), `trash-2` (404), `eye-off` (690), `filter` (430), `search` (400), `maximize` (472) |
| Estados | `loader-2` (492), `check-circle` (420), `check` (399), `circle` (452), `alert-triangle` (426), `alert-circle` (514), `x-circle` (575), `help-circle` (512), `ban` (639), `pause` (532), `square` (748), `hourglass` (771), `timer` (780), `clock` (424), `shield-alert` (775), `lock` (409) |
| Acciones | `download` (519), `refresh-cw` (505), `rotate-ccw` (434), `history` (529), `external-link` (389), `arrow-right` (490), `skip-forward` (491), `message-square` (609), `mail` (494), `calendar` (516), `x` (497) |

### 14.11 Archivos por unidad y montajes (regla de `files` de §16.2)

| Unidad | Es dueña de (bajo `FI/` salvo indicación) |
|---|---|
| u5-01 (L) | `imports.routes.ts` (+spec) con `new`, `:public_id` e `history` perezosas y stubs de una línea que cada unidad reemplaza; `pages/imports-shell/` (**nuevo**: header de 14.2, pestaña activa, `return` partido); `pages/run/run-shell/` (esqueleto, `@switch` y «Primaria» de 14.3, cierres de 14.6 con `failure_code`, «Descartar importación», línea de importación ajena); `pages/new-import/`; `services/import-run.api.ts` (GET/PATCH del run, fuentes, analizar, `cancel`, `split`, plantillas); `state/import-run.store.ts`; `services/import-progress.sse.ts`; `components/import-status-badge/`, `import-dropzone/`, `import-progress-bar/`; `constants/import-templates.ts`, `constants/import-target-icons.ts`, `constants/import-return.ts` (`IMPORT_RETURN_QUERY_ALLOWLIST` y validación); `constants/copy/index.ts` y `copy/common.ts`; `FA/shared/services/import-launcher.service.ts` |
| u5-02 | `pages/run/analyze/`, `components/import-ai-consent-card/` (los 4 `available_state`), `import-page-range-picker/`, `services/analyze.api.ts` (`ai-read` con `read_at_reset`, `ai-resume`), `constants/copy/analyze.ts` |
| u5-03 | `pages/run/review/`, `components/import-files-panel/`, `import-relations-map/`, `import-decision-card/` (los dos patrones de 14.5 y la confirmación escrita), `import-filter-pills/`, `import-document-header/`, `import-table-editor/` (tarjeta móvil y «Poner el mismo valor»), `import-column-mapper/`, `import-page-viewer/`, `import-manual-entry/`, `import-reread-confirm/` (**nuevo**: confirmación única de relectura por lote con `provider_note`), `services/review.api.ts`, `constants/copy/review.ts` |
| u5-04 | `pages/run/apply/`, `components/import-confirm-modal/`, `services/apply.api.ts`, `constants/copy/apply.ts`; `S/notifications-dropdown/notifications-dropdown.component.ts` (3 tipos, aditivo) |
| u5-05 | `pages/history/`, `components/import-origin-badge/`, `services/history.api.ts`, `constants/copy/history.ts`, `FA/routes/private/store_admin.routes.ts` (redirección), `FA/private/layouts/store-admin/store-admin-menu-items.ts` (ítem con `panelUiKey`), **`FA/core/services/menu-filter.service.ts`** (llave por etiqueta) y su spec, `FA/core/services/breadcrumb.service.ts`, backend de historial |
| u5-06 | `components/import-revert-dialog/` (dependencias en dos sentidos, tope de 20, aprobación, permisos), `services/revert.api.ts`, `constants/copy/revert.ts` |
| u5-02a, u5-03a, u5-04a (B1) y u5-06a, u6-18 (O2) | Las mismas carpetas de u5-02, u5-03, u5-04 y u5-06, antes que ellas y en serie. Además: `components/import-existing-match/` (u5-03a, luego u6-18), `components/import-original-file/` y `services/source-archive.api.ts` (u5-04a) |
| u5-07 | `components/import-ai-usage-chip/` (chip y modal) |
| u5-08 | Productos, Clientes, Empleados, Ajustes y Socios según la tabla de 14.2; los modales viejos no se tocan |
| u5-09 | Proveedores, Recetas, Menús, Listas de precio, Asientos, Compras (`.ts` y `.html`), CxP y CxC (`.ts` y `.html`), Plan de cuentas y Estaciones según 14.2 |
| u5-19 | Bancos, Gastos y las listas de u3-16 a u3-20 según 14.2, con el aviso descartable |
| u5-20 | Receptores de «Llevar al asistente»: `F/inventory/pop/pop.component.ts`, `F/inventory/pop/components/pop-bulk-data-modal.component.ts`, `F/dispatch-notes/dispatch-notes.component.ts` (abre el asistente con `?import_run`), `F/dispatch-notes/components/wizard/item-picker-step.component.ts` y `FI/services/document-lines.api.ts` |
| u5-13 | `components/import-vex-banner/`, el bloque de 14.4 y `copy/vex.ts` (+ backend del bloque) |

**Montajes entre unidades, cada uno con su unidad** (1 línea + su spec; fila en §16.3): `import-revert-dialog` en Listo y en el historial, u5-06a; `import-vex-banner` en `run-shell`, u5-13; `import-ai-usage-chip` en Analizando, u5-02, y en la barra fija de Revisar, u5-03; la línea en `copy/index.ts` la agrega la unidad que crea su `copy/<pantalla>.ts`.

### 14.12 Datos que la UI necesita (`ImportRunView`, contrato de u0-03; lo sirve u2-04)

| Campo | Lo usa |
|---|---|
| `number` (correlativo por tienda, §4.6; nunca el `id` global), `status`, `needs_input_reason`, `close_reason`, `failure_code?`, `revision`, `can_confirm`, `confirm_mode` (`load` · `save_only`, u6-00), `expires_at`, `can_extend`, `completed_at`, `undo_until`, `can_continue_until`, `detail_level`, `origin`, `context_hint`, `ai_plan_enabled`, `actor {name, is_me}`, **`available_actions[]`** (ids de §8.5, ya filtrados por autor y permisos) | Shell, Subir, Revisar, Listo, Historial, campana, 14.9 |
| `split? {group_id, part, total, siblings[] {public_id, number, part, status}, blocked_by_part?}` (§12.1) | «Parte N de 2», franja, «Seguir con la parte 2» |
| `sources[] {source_id, file_name, format, size, pages_total, pages_done, pages_unread[], pages_failed_ai[] {page, code}, pages_reread_failed?[] {page, code}, status, source_system?, error?, duplicate_of? {via, loaded_at, run_public_id?}, row_limit? {rows, max, can_split: boolean \| null, reason?}}` | Subir, Analizando, Archivos, `failed_ai` |
| `tables[] {table_id, source_id, locator, target, movement, decided_by, extracted_by ('sheet'/'pdf_text'/'ai'/'manual'), layout ('grid'/'raw'/null), ignored_reason?, deferred_kind?, unsupported_kind?, delivery? ('assistant'), handoff_url?, document_header? {fields: {key, label, value, extracted_by, required}[], match? {id, label}}, counts {total, create, update, skip, error, warning, excluded}}` | Pestañas, Archivos, Datos del documento, barra fija, Confirmar |
| `decisions[] {id, kind (lista cerrada de 14.5), table_id?, column?, impact ('high'/'low'), status ('open'/'resolved'/'obsolete'), chosen?, chosen_by? ('user'/'suggested'), suggested?, suggested_by? ('rule'/'cache'/'classifier'), options[], requires_typed_confirmation: boolean}` | Zonas 5 y 6, 14.5, contador |
| `relations[] {decision_id, from_table_id, to_target, from_column, to_field, new_count, matched_count, derived_preview[]}` | Mapa, tarjeta `relation` |
| `ai_consent {estimate {tokens, tokens_with_margin, plan_month_percent, by_source[]}, available_state ('ok'/'exhausted'/'unknown'), available: number \| null, percent_of_available: number \| null, resets_at?, provider_note: string \| null, resume_error?}` (§8.3) | Permiso, pausa, bloque de Vex |
| `classifier_estimate {tokens, percent_of_available} \| null` | Línea de IA de Analizando |
| `ai_usage_percent` (del run) y `ai_pool` de `GET store/subscriptions/usage` | Chip de IA |
| SSE (§13.1): `stage`, `percent`, `eta_range`, `message_key`, `counters`, `source_id`, `target` (u2-09) | Analizando, Cargando, bloque de Vex |
| Filas (u2-04): `row_ref` opaco, `cells[] {value, before?, error?, doubt?}`, `match? {id, label, code}`, `action` | Tabla, actualizaciones, corrección |
| Columnas (u2-04): `{column, samples[3], field, decided_by, required_missing, movement?}`; en tablas `raw` o de texto, `PATCH …/tables/:table_id/layout` (§7.6) | Columnas, `column_movement`, `format` |
| Cambio masivo (u2-04): `PATCH …/tables/:table_id/rows/bulk { filter: {error_code, column}, set: {column, value} \| exclude: true, revision }` → `{ updated, revision }` | «Poner el mismo valor a las N», «Excluir estas N filas» |
| Datos del documento: `PATCH …/tables/:table_id/header` (§7.6) | Datos del documento |
| Escribir a mano (§7.6): crear tabla manual, agregar y quitar filas. Ninguna llama a IA | Escribir a mano |
| Relectura por lote (u4-06, §7.6): `POST …/pages/reread { pages: [{source_id, n}] \| selector: 'failed_ai' \| 'improvable', revision, confirm_replace }`; sin `confirm_replace` devuelve, sin gastar, `{ pages, estimate, rows_replaced, edits_lost, provider_note }` (el % sobre el saldo lo calcula la UI con `ai_consent`) (la nota la compone el servidor con la regla de §3.4 por página; `null` si ninguna página va como imagen) | «Mejorar con IA», «Volver a intentar» |
| Visor (u4-06, contrato de §11.2): imagen de la página o su texto en el cuerpo | Origen |
| Vista previa del deshacer (u3-13, §9.5): `{to_revert, blocked[] {file_name, locator, label, revert_reason, effect_kind?}, blocked_total, already_reverted, dragged[], soft_dependencies[] {target, count, direction ('opening_only'/'subledger_only')}, missing_permissions[] {target}, approval? {required, requested, approved, rejected, pending}}` | Deshacer |
| `handoff {url, reasons[]}` (u5-12a/u5-13; helper único de servidor) | Bloque de Vex y Vexi |
| `GET store/imports/history?active=true` → `{lock_type, status, public_id?}` | Importación en curso |
| `IMPORT_DEFERRED_KINDS`, `IMPORT_ARCHIVE_KINDS`, `IMPORT_FAILURE_CODES` (u0-03) | «No se importa aquí», cierre `failed` |
| `IMPORT_TEMPLATES`, `IMPORT_TARGET_ICONS`, `IMPORT_RETURN_QUERY_ALLOWLIST` (u5-01, front) | Plantillas, iconos, `return` |

### 14.13 Verificación de cada unidad de UI

Para todas: spec del componente y, en la puerta de cada entrega (§16.2), recorrido en el vhost (`https://<tienda>.vendix.com`, nunca `localhost`) a 390×844 y 1440×900, en claro y oscuro, con una marca no verde, recorriendo su pantalla solo con teclado; sólidos visibles ≤ 1 e igual a «Primaria» de 14.3; ninguna primaria deshabilitada por algo pendiente (P1); axe sin errores serios; `grep` de P3, P6 y P9 en 0. Además:

| Unidad | Casos mínimos |
|---|---|
| u5-01 | Soltar 2 archivos sin avisos → Analizando **sin clic**; con uno `duplicate_of` o `row_limit` no arranca: banner y «Analizar 2 archivos». 73.412 filas → «Dividir en 2 importaciones» llama a `split` (202) y arranca; 140.000 → solo «Quitar archivo»; 409 `IMPORT_RUN_ROW_LIMIT` vuelve a pintar el banner. La línea de formatos sale de `IMPORT_LIMITS`. Ctrl+V de una captura la agrega. «Pegar texto»: título, «Agregar texto» y «Cancelar». Con `ai_plan_enabled=false` y una foto, su línea dice «Tu plan no incluye saldo de IA…». La pista tiene `aria-label="Quitar la pista Desde: Productos"`; con el run creado, quitarla hace `PATCH context_hint: null`. `ImportLauncher.open({ target: 'products' })` desde `/admin/products?status=draft&search=ana` navega a `new?context=products&return=%2Fadmin%2Fproducts%3Fstatus%3Ddraft` (sin `search`); tras el `replaceUrl` la URL conserva `return`; la flecha atrás lleva a `/admin/products?status=draft`; `return=//evil.com`, `https://evil.com` y `javascript:alert(1)` → historial. Header: título, icono `upload-cloud`, «Historial» activo en `completed` y «Nueva importación» en `ready`. Plantillas: `context=products` descarga la de productos con `type=products`; sin contexto lista 5 (Servicios incluida); la de Empleados pide `store/payroll/employees/bulk/template/download`; con `receivables_opening` no aparece. Recorre `IMPORT_RUN_TRANSITIONS`: paso, componente, badge y primaria de 14.3. «Descartar importación» en `ready` → confirmación, `cancel` y «Descartaste esta importación» con su `h1`. `failed` con cada `failure_code` → su texto y acción de 14.9. Un run de otra persona sin acciones propias muestra «Importación de Ana: …» y ningún botón de carga. |
| u5-02 | Una barra y un tiempo (`eta_range`); `aria-live` una vez por etapa. PDF de texto con tablas `raw` → Revisar sin tarjeta de permiso e IA usada 0. Factura nativa de 2 páginas con la 2.ª `text+image` y tope 0 → Revisar sin tarjeta ni franja. PDF mixto → la tarjeta cuenta solo las páginas sin texto. `provider_note` literal o sin línea. `available_state`: `ok` alcanza → «Te alcanza»; `ok` no alcanza → «Leer 22 páginas»; `exhausted` → «Leer cuando vuelva tu saldo» como primaria y sin «Elegir páginas»; `unknown` → sin porcentaje. > 50 páginas → «Leer con IA» deshabilitado con «Elige hasta 50 páginas». «Elegir páginas» envía `ranges` y `revision`; «Seguir sin IA» envía `mode: 'skip'`. `ai_quota` → franja con las etiquetas de 14.9; cerrar la recarga hace `GET` y, con `resume_now`, «Reanudar ahora» llama a `ai-resume`; sin clic nunca se llama. «Agregar archivo» suma la fuente. |
| u5-03 | Aparición = tabla de 14.4; **caso mínimo** → solo zonas 1, 3 (plegada), 9 y 11. «Agregar archivo» fuera de la cabecera de la tarjeta (axe sin `nested-interactive`). Siigo → «Detectado: exportación de Siigo · Productos» y hoja «Resumen» «No se importa». `duplicate` con sugerencia llega en la zona 6, no cuenta, aceptarla son 0 clics; «Cambiar» → Tab hasta «Quedarme con la primera» **sin guardar nada**, Enter guarda, se pliega, `role="status"` anuncia y el foco queda en la siguiente tarjeta abierta o en «Cambiar». **Flechas o Tab dentro de cualquier tarjeta no guardan nada.** Alto impacto: «Guardar decisión» sin opción → «Elige una opción»; confirmación escrita acepta `cargar`. `puc_seed` y `reactivate_inactive` (de una persona) llegan abiertas y sin marcar. Hoja sin reconocer → tarjeta `target` que cuenta; elegir «Clientes» crea la pestaña. `relation` desde «Relacionar con…», desde «Relaciones» y a 390×844: «18 coinciden · 6 nuevas» y `PATCH`. En Productos, «Cantidad» abre `column_movement`; «Stock inicial» + «Guardar decisión» no cambia «Qué hacer» y Confirmar muestra la línea de stock; en una tabla de Stock, «Conteo» cambia «Qué hacer» y viceversa. Decisión `format` sugerida aparece en Columnas y zona 6; sin IA, «Partir…» con `' talla '` crea 2 columnas. Filtros con `aria-pressed`. `role="grid"`, foco itinerante, Tab sale, Alt+↓, `aria-invalid`. «Poner el mismo valor a las 212» con un precio → un `PATCH` masivo y el contador baja a 0; «Excluir estas 212 filas» también. Tarjeta móvil de una fila de 30 columnas: título, badge, ≤ 3 celdas y «Ver 27 campos más». `ai_unavailable` → franja sin recarga; «Seguir sin IA» → `ai-read {mode:'skip'}`. Tope 0 + foto → «Escribir a mano» → Productos → 2 filas (en móvil con la miniatura arriba) → «Cargar 2 registros». Tope 0 + factura PDF de texto irregular → «Datos de la factura» con NIT, fecha y total, «Unir con la siguiente» arregla una columna y se llega a «Cargar» con IA usada 0. «Mejorar con IA» en una tabla `raw` de 2 páginas → **una** llamada sin gastar, **una** confirmación con costo sumado y `provider_note`, y una llamada con `confirm_replace`. `failed_ai` en 36 páginas → «Volver a intentar» abre un solo modal. Parte 2 con la 1 en `ready` → «Carga primero la parte 1». `row_limit`, `staging_capacity` y `fiscal_not_ready` con sus acciones. Hoja de ventas con CUFE → `ban` y 0 filas; si es la única, `app-empty-state`. Tabla `delivery='assistant'` sola → primaria «Llevar a la orden de compra» que navega a `handoff_url` sin abrir Confirmar. «Subir versión corregida» reemplaza solo esas filas. |
| u5-04 | El modal resume por módulo y movimiento (stock de una columna de Productos, orden de compra «en borrador», accesos de empleados, periodo creado; ninguna línea de Mapeo de cuentas), cuenta las filas con error y enfoca el título; Esc vuelve. Con tablas leídas por IA y la casilla sin marcar, «Cargar» **está habilitado** y su clic enfoca la casilla (`requestAttention`) sin llamar al servidor. 409 de `revision` o `IMPORT_SPLIT_ORDER` → modal cerrado y franja. `approval` → «Aprobadas n de m» y «Descartar importación» solo sin páginas aplicadas. `partial` → «Continuar» sólida y «Volver» `outline`. `reverting` → sin primaria. `applying → ready` → Revisar con «La carga se interrumpió antes de empezar…». Parte 1 completada con la 2 pendiente → «Seguir con la parte 2». Desde Productos, «Volver a Productos» → `/admin/products?status=draft`; desde la campana, «Ver historial». «Reintentar filas con error» abre el run hijo. `detail_level=summary` sin descargas. Campana: los 3 tipos con «#123» abren el run; los tipos existentes no cambian. Excel sin decisiones ni errores = 2 clics tras soltar. |
| u5-05 | Lista con las 3 vías (`bi_%` = Vex) y la columna #; `:use` frente a `:read`; un rol con solo `store:bulk_uploads:read` ve la pestaña y solo «Carga con plantilla» y «Vex»; detalle viejo sin ese permiso no clicable; vacío con «Nueva importación»; `/admin/settings/bulk-uploads` redirige; `?active=true` responde `{lock_type, status}` a quien tiene el permiso de escritura del tipo. «Descartar» por fila solo en borradores propios. El menú dice «Importación inteligente»; spec de `menu-filter.service`: el ítem lleva `panelUiKey: 'settings_imports'`, `getModuleKey('Importación inteligente')` devuelve la misma llave que antes, una tienda con `settings_imports` apagado no ve el ítem y la marca «nuevo» sigue. |
| u5-06 | Criterios de §9.6 con los textos de 14.9. Arrastre de dependientes; bloqueados con `file_name · locator` tal como llegan; con 134 bloqueados se ven 20 y «Descargar bloqueados». Dependencia blanda en los dos sentidos: solo «Saldos iniciales» → aviso y casilla «Deshacer también Stock inicial y Cartera» sin marcar; solo «Stock inicial» → aviso inverso y casilla «Deshacer también Saldos iniciales» sin marcar; ninguna bloquea. Módulo sin permiso → casilla deshabilitada con su motivo. Aprobación: «Solicitar…» → «Esperando aprobación · 0 de 14»; con 3 aprobados, «Reintentar los bloqueados» deshace solo esos 3; la primaria deshace el resto sin esperar. Variante con stock compensado: «XL quedó en 0…». Pasado `undo_until` no hay botón. |
| u5-07 | El chip es un `button` `aria-haspopup="dialog"` con «IA · 4 %» y `aria-label` «IA usada: 4 % de tu saldo»; «menos del 1 %»; «no disponible» con `ai_unavailable`. Enter abre `app-modal` «Tu saldo de IA» con `app-ai-pool-meter`; Esc lo cierra y el foco vuelve al chip; funciona desde la barra fija inferior y a 390×844 (pantalla completa). Sube con el SSE y coincide con el uso del run; en oscuro usa `--vx-ai-*`. |
| u5-08 / u5-09 | Orden final exacto de la tabla de 14.2 por lista (Clientes: Importar · Carga con plantilla · … · Nuevo Cliente; Ajustes: Refrescar · Escanear Reconteo · Importar · Carga con plantilla · Nuevo Ajuste). «Nuevo Asiento», «Nueva Orden de Compra», «Nueva Cuenta» y «Archivo bancario» siguen directos con «Importar» `outline sm` aparte; Estaciones lo tiene en el header antes de «Nueva Estación». «Importar» llama a `ImportLauncher.open({ target })`. «Carga con plantilla» abre el mismo modal con `file-spreadsheet`; «Cargar con IA», «Carga masiva (IA)» y «Escanear Reconteo» no cambian; en Productos ningún icono se repite. CxC y CxP abren con `receivables_opening` / `payables_opening`. El aviso muestra su `detail`, su título abre el importador y no vuelve tras «No volver a mostrar»; la línea `role="status"` aparece con un run `applying` del mismo tipo. |
| u5-19 | Bancos: «Importar» a la izquierda de «Carga con plantilla» (modal de hoy con `canImportStatements()`); a 390×844 ambos solo icono con `aria-label`; sin `store:imports:use` solo «Carga con plantilla». Gastos: «Importar» tras «Nuevo Gasto». Ajustes de organización: «Importar» pide la tienda ancla y exige `organization:inventory:adjustments:create`. Las demás listas con su regla de 14.2, su carga de hoy sin cambios, el aviso y sin línea de importación en curso cuando su vía vieja es síncrona. |
| u5-20 | Excel de 30 líneas → «Llevar a la orden de compra» abre POP con 28 líneas y «2 líneas sin producto» con su etiqueta; al tomarlas el run queda «Completada» sin escrituras del importador; igual en Remisiones (el asistente se abre solo con `?import_run`); sin los parámetros, POP y Remisiones funcionan igual que hoy. |
| u5-13 | El bloque pinta título, motivo de 14.9, conteos, costo solo con `ai_consent` y badge; se actualiza por SSE; el botón navega a `handoff.url` tal cual (también desde Vexi); vencido → «Subir de nuevo» abre `new?context=…&from=vex` sin llamar herramientas; sin permiso → «No tienes acceso a esta importación» sin botón; ningún botón sólido. En el Importador, «Viene de tu conversación con Vex» con «Volver a Vex» solo si la conversación responde 200. |
## 15. Evaluación del código ya hecho (F0 v1) (cubre R14 y D1–D20 aplicadas al código existente · S22)

Citas `W:`/`I/` de esta sección verificadas contra `feat/importador-universal` @ `3344be925` y los worktrees f0-07/09/10/11; las de `B/` contra `origin/develop` @ `13e1ef800`.

Detalle con `archivo:línea`: `~/.openclaw/tmp/encargos/importador-odd2/EVALUACION-CODIGO-F0.md`. Si ese archivo difiere de esta sección (ruta de `pipeline.py`, alcance de f0-12/f0-14, D1–D20, deshacer de f0-10), **prevalece §15**.

**Qué hay.** Rama local `feat/importador-universal` (worktree `Vendix-importador`, HEAD `3344be925`): 36 commits sobre `origin/develop` `13e1ef800`, al día (0 de atraso), sin push; 102 archivos, +16.945/−713. Once unidades integradas con revisión ciega ≥ 86 (`importador-dev/PROGRESS.md`). Cuatro worktrees a medias: f0-07 (bloqueada en 82/100), f0-09 (84/100, corrección cortada), f0-10 y f0-11 (agente cortado, solo WIP). El orquestador está detenido (pid 24233 no corre). Todo se construyó con las respuestas **recomendadas** (`importador-dev/DECISIONES.md`), no con las reales.

### 15.1 Qué cambia por las decisiones reales

| D | Construido con | Constante o pieza afectada | Acción |
|---|---|---|---|
| D1 (1A) | Q1=B: solo el LLM cobra | `IMPORT_AI_QUOTA_CHARGED_DECIDERS = ['llm']` (`I/contracts/import-decisions.ts:33`); `ImportClassifierQuotaService` pagado por Vendix con tope diario `IMPORT_CLASSIFIER_DAILY_CALLS_PER_STORE_DEFAULT = 200` (`import-decisions.ts:34`, `I/ai/import-classifier-quota.service.ts:15-28,142`); seed «Lo asume Vendix» (`P/seeds/import-ai.application.ts:31`) | Clasificador y LLM descuentan de `AiPoolService` (`check`, `assertAvailable` y `consume` en `B/domains/store/subscriptions/services/ai-pool.service.ts:163,207,236`); el tope diario se elimina y solo queda un techo mensual de plataforma que alerta sin cortar (u0-03, u1-02) |
| D3 (3A) | Q3=B: IA solo en planes con IA | Mapa de 2 niveles (`I/ai/import-plan-capabilities.ts:21-32`), puerta `text_generation` (`I/ai/import-ai.constants.ts:67`) | Un solo nivel con todo; límite = cuota. No basta: en planes sin `async_queue` el motor lanza `SUBSCRIPTION_005` (`B/ai-engine/ai-engine.service.ts:3054`); u1-02 agrega `planGate: 'state_only'` para las apps `import_*` |
| D4 (texto) | Q4=B: flag y apagado | `IMPORT_LEGACY_FLAGS` (`import-decisions.ts:187-232`); unidades de apagado f1-00, f2-10, f2-11, f3-11, f4-07 | Descartar; convivencia (ver §2) |
| D5 (5A) | Q5=B: original 30 días | `ORIGINAL_FILE_RETENTION_DAYS` (`:69`), `originalDownloadUrlTtlSeconds` (`:184`), barrido (`I/cleanup/import-cleanup.service.ts:283-288`), ciclo S3 35 días (`apps/backend/scripts/RUNBOOK-imports-s3-retention.md:86,102`) | Borrado al cerrar el run; sin re-descarga |
| D9 (9A) | Q9=B: contabilidad en F3 | `IMPORT_TARGET_KEYS` sin PUC ni saldos (`I/contracts/imports-contract.ts:86-98`); f3-01…f3-04 | Adelantar a la primera entrega |
| D10 (10C) | Q10=B: 3 destinos | `IMPORT_F1_DOCUMENT_TARGETS` (`import-decisions.ts:111-115`), escáneres E1–E3 (`I/ai/import-ai.constants.ts:29-34`) | Lector genérico `import_document_extract` (ya sembrado, `P/seeds/import-ai.application.ts:68-78`) en la primera entrega |
| D11–D20 | No existían (respuestas del 8-dic) | f0-03 (menú y ruta: sin «Carga con plantilla» ni historial con vías), f0-05 (cobro y capacidades: sin estimado del clasificador ni mapeo manual sin IA) | f0-03 → u5-05/u5-08 (D11, SP28); f0-05 → u1-02/u4-04 (D14, D20); el resto de D11–D20 es código nuevo (u2-12 D19, u3-10 D16, u3-12 D17, u4-07 D18, u2-11 D15, u5-12 D13, u5-14 D12) |
| D2, D6, D7, D8 | Igual que lo real | `UNDO_WINDOW_DAYS=7`, `IMPORT_MAX_ROWS=50_000`, `VEX_CHAT_CONFIRM_MAX_ROWS=500`, `CLASSIFIER_SAMPLE_ROWS=5` + máscaras (`:41,75,82,89-95`) | Conservar; D2 sí cambia qué se guarda (por D5) |

Cada decisión vive en una sola constante con espejo byte a byte en `libs/shared-types`, backend y frontend, y una prueba de deriva (`I/contracts/imports-contract.spec.ts`): el cambio es barato.

### 15.2 Veredicto por unidad

| Unidad | Veredicto | Qué y por qué |
|---|---|---|
| f0-00 Contratos | **Ajustar** | Constantes D1/D3/D4/D5/D9/D10; ampliar destinos contables (D9) y `ImportRunItem` (D2+D5) (ver §3–§4, §11–§13, §5, §6, §9) |
| f0-01 Migración `import_*` | **Ajustar en el mismo archivo** | Nunca se aplicó a una base compartida ni se publicó: se reescribe antes del primer deploy. Ver §15.3 |
| f0-02 Permisos y `panel_ui` back | **Conservar** | Ninguna D lo toca |
| f0-03 Menú y ruta front | **Ajustar (menor)** | Historial con cargas viejas y nuevas distinguidas por origen (D4, §2); renombrar «Importador» → «Importación inteligente» en el menú (`W:…/store-admin-menu-items.ts:904`) y la miga de pan (`W:…/breadcrumb.service.ts:2176`) conservando las llaves de `panel_ui`: el mapa etiqueta → llaves de `W:…/menu-filter.service.ts:500` (`Importador: ['settings_imports', 'settings_general', 'settings']`) cambia solo de etiqueta y su spec (`menu-filter.service.spec.ts:1784`) se actualiza (u5-05) |
| f0-04 Cliente de clasificador | **Conservar** | Ya captura costo por llamada: base del cobro D1. Regresión de Vex incluida |
| f0-05 `import_classifier`, topes, capacidades | **Ajustar** | D1 (cobro a la cuota de la tienda) y D3 (un solo nivel) |
| f0-06 Registro y adaptador base | **Ajustar** (portar arreglos) | Traer `d507e9357` (tenencia: `$transaction` va al `baseClient` sin scope, `B/prisma/base/base-prisma.service.ts:45-47`) y `5c5054099` (`refineValidations`), partido en dos: la parte de `bulk-import-target.adapter.ts` va a u0-01 y la de `import-target-handler.types.ts` a u0-03 (dueña de contratos; u0-01 depende de ella) |
| f0-08 Clientes, proveedores, socios | **Ajustar (menor)** | D2: el writer de socios debe devolver el `customer_id` que crea para poder deshacerlo |
| f0-12 Run, endpoints, cola aislada | **Ajustar** | Se conserva `runIsolated` (`I/analysis/import-analyze.processor.ts:83`); u2-03 la parte en dos carriles con `ai_consent`; la tabla de estados pasa a `contracts/` (u0-03) y u2-07 implementa sobre ella el servicio, la cancelación por Redis y el reconciliador |
| f0-14 Progreso SSE | **Ajustar** | Se conserva el envío solo al usuario (`I/progress/import-progress.publisher.ts:134`); u2-09 agrega cola, carril IA por página, deshacer y `counters.ai_tokens` |
| f0-16 Limpieza | **Ajustar** | D5 borrado por evento y a las 72 h en cualquier estado, sin borrar un adjunto de Vex ligado a un registro (u2-06); ancla de 7 días en `completed_at`, no `updated_at` (`import-decisions.ts:50`), y retención de lo que reemplaza al original (u2-11, D15) |
| f0-07 Productos (worktree) | **Rescatar con ajuste** | Rango `6975c202a^..7207011cc` (incluye `6975c202a`; toca adaptador, spec, `bulk-import.module.ts` y 1 línea del ODD v1): se rescatan adaptador y spec, el registro pasa a `products-import-targets.registrar.ts` (provider de BulkImportModule, §16.3) y el ODD v1 no se trae. P1-1: la vista previa debe usar `buildProductTree` del writer (`B/domains/store/bulk-import/handlers/products-bulk-import.handler.ts:683`); D2: restaurar categorías e impuestos con guarda |
| f0-09 Restaurante y servicios (worktree) | **Rescatar con ajuste** | `fae2e67e1` toca además `services-bulk-import.handler.ts` y `bulk-import.module.ts` (el registro pasa a `restaurant-import-targets.registrar.ts`). WIP sin commit: 5 archivos versionados (menu-items y services, adaptador y spec, más `odd/tasks/importador-universal.md`, que no se rescata) y 1 sin versionar (`tsconfig.tmp-f009.json`, se borra): el padre commitea en u0-04 los 4 de adaptadores en la rama del worktree (nunca `git stash`); D2: deshacer colaterales del writer de platos (`menu-items-bulk-import.handler.ts:397-449`) y los flags de visibilidad (`menu-sections.service.ts:203-212`); borrar `tsconfig.tmp-f009.json` |
| f0-10 Ajustes de inventario (worktree) | **Terminar** | El padre commitea en u0-04 el WIP en su rama (dto, `inventory-adjustments-bulk.service.ts`, el spec de caracterización y el spec nuevo del adaptador); conservar `applyParsedRows` (aditivo); lo agregado al spec de caracterización se mueve a `inventory-adjustments-bulk.service.parsed-rows.spec.ts`; falta adaptador y revert compensatorio con `createAdjustmentInTransaction` (`B/domains/store/inventory/adjustments/inventory-adjustments.service.ts:355`), ver u3-05 |
| f0-11 Empleados (worktree) | **Terminar** | El padre commitea en u0-04 el WIP en su rama (dto, servicio y `employees-bulk.service.receipt.spec.ts`, sin versionar hoy); conservar el recibo; falta adaptador y revert de accesos |
| f0-13 Carga ordenada (no corrió) | **No construido** (alcance conservado y ajustado en u2-05) | Modo todo-o-nada (D9) y registro de ids generados (D2+D5); locks cruzados con los viejos (D4) con valor `import:<public_id>` propio, no con `BulkUploadJobLockService.acquire` (usa `logId` numérico, `B/domains/store/bulk-uploads/bulk-upload-job-lock.service.ts:22-30`) |
| f0-15 Subida a S3 (no corrió) | **No construido** (alcance conservado en u1-03) | Sin presign GET del original (D5) |
| ODD v1 commiteado en la rama (`3bfb5189f`) | **Reemplazar** | Por el v2 (u0-04); los rescates no traen el ODD v1 |
| `UNITS.json` f1–f4 | **Reordenar** | f1-03 descartada (D10), f2-01 y f3-01…f3-04 suben a la primera entrega (D9/D10), apagados descartados (D4), botones «Importar» con ambas vías en todos los módulos (D11) |

**Rama:** seguir sobre `feat/importador-universal` con commits de ajuste, sin squash ni reinicio (se perderían ~12.000 líneas revisadas y la traza commit → reporte → revisión). Sincronización con `develop` solo por `git merge origin/develop`, nunca por rebase (§16.1). Primeras unidades de código: u0-03 (contratos) y u0-01 (tenencia). Cada worktree se borra (`git worktree remove` + `prune`) en el momento en que su trabajo queda integrado.

**Orquestador (propuesta, no ejecutada; u0-02 y u0-04):** hoy `pipeline.py` no sirve para v2: lee `RUN/UNITS.json` con `RUN` = `importador-dev` (`importador-dev/pipeline.py:10,115,279`), `slicer` (`:114`, llamado en `:278`) regenera unidades desde el ODD v1, `PHASES` vale F0–F4 (`:19`), ignora `manual`, `blocked_by_question`, `files`, `acceptance`, `tests` y `risk`, no tiene verificador ni modelo por rol, la ruta del inventario del prompt está rota (`:189`) y su filtro de listas (`:291`) da por cumplida toda dependencia que no esté en `ids`. u0-04 hace siete cambios: (1) leer `~/.openclaw/tmp/encargos/importador-odd2/UNITS-ODD2.json` por ruta absoluta y no llamar a `slicer`; (2) una unidad manual o bloqueada sin respuesta (u5-18 por Q24) sigue en `ids` y no se lanza, y sus dependientes esperan (sacarla de `ids` lanzaría a sus dependientes sin su base); (3) el padre cierra las manuales escribiendo `state/u0-02.done` y `state/u0-04.done`; (4) inyectar `files`, `acceptance`, `tests`, `covers` y `risk` y rechazar un diff fuera de `files`; (5) verificador independiente y modelo por rol (`sopus`); (6) corregir la ruta del inventario; (7) contingencia: u5-18 es lanzable solo si `state/u5-15.result == no_cabe` y Q24 tiene respuesta; entonces u5-16 espera `state/u5-18.done`; si cabe, el padre escribe `state/u5-18.skipped` (el arranque en seco lo comprueba). Además: `DECISIONES.md` con D1–D20, la traza de §15.1 y las Q abiertas Q23, Q24 y Q26 (ninguna bloquea con su recomendada); `UNITS.json` → `UNITS.v1.json`; `DUDAS.md` cerrado (variantes → opción A; categorías e impuestos → restaurar por D2; proveedores → e2-07); `RULES.md` con «worktree mergeado = worktree borrado» y el runner de u0-02; el WIP de f0-09/10/11 commiteado en la rama de cada worktree (`git status` vacío) y `tsconfig.tmp-f009.json` borrado.

### 15.3 Migración de la rama frente a las D

`apps/backend/prisma/migrations/20270303090000_import_gateway_tables/migration.sql` (185 l.): aditiva, idempotente, FKs `RESTRICT`, FK compuesta `(run_id, store_id)` en los hijos (`:158-177`), tablas en `store_scoped_models` (`W:apps/backend/src/prisma/services/store-prisma.service.ts:74-78`; en `origin/develop` aún no existen). Se conserva todo eso. Cambios que imponen las D (la lista final de columnas la fijan C y D):

| Tabla | Falta por | Qué |
|---|---|---|
| `import_runs` | D2 | `completed_at` y `undo_until`, fijados la primera vez que el run sale de `applying`; estados de reversión total o parcial y `close_reason` (`user_closed`/`auto_closed`/`handed_off`, sin estado nuevo) |
| `import_runs` | D1 | `ai_usage` con lo descontado de la cuota (clasificador + LLM) y lo reservado (ver §7, §8, §10, §14) |
| `import_sources` | D5 | Motivo y momento del borrado del original; se conservan huella, nombre, tamaño y tipo |
| `import_sources` | D10 | Páginas o imágenes leídas por IA (ver §7, §8, §10, §14) |
| `import_run_items` | D2+D5 | Fila normalizada y `row_ref`; foto «después»; ids generados (movimientos de stock, asientos, colaterales); destino y movimiento; `revert_status`/`revert_reason` por ítem |
| `import_sources` | C4 (D4) | `content_fingerprint`: huella normalizada comparable con la de la vía vieja (el sha256 de bytes no lo es) |
| `import_tables` | D1 | Modo de página y tokens por lote (fuente del estimador de §8) |
| hijas | — | FKs entre tablas hijas compuestas `(x_id, run_id)` con `RESTRICT`, incluidas `import_decisions.table_id` e `import_run_items.table_id` → `import_tables(id, run_id)` (hoy la compuesta solo va a `import_runs`, `:158-177`) |
| `import_mapping_cache` | — | Sin cambio por D |

`entity_id INT` es correcto para todos los destinos (`P/schema.prisma:2445,4194,4472,9229,9309`). Falta el dry-run con `prisma migrate deploy` sobre una copia representativa: f0-01 solo pudo probar en PGlite.

### 15.4 Reutilizables (usados en §16)

| Pieza | Origen | Unidades que la usan |
|---|---|---|
| Vocabulario de 3 copias + prueba de deriva | `libs/shared-types/imports-contract.ts`, `import-decisions.ts` | Toda unidad que agregue destinos, movimientos o decisiones |
| `ImportTargetHandler` + registro topológico | `I/contracts/import-target-handler.types.ts:55-102`, `I/registry/import-target-registry.ts` | Cada destino nuevo (PUC, saldos, asientos, precios, compras…) |
| Adaptador base sobre writers viejos | `I/adapters/bulk-import-target.adapter.ts` + `d507e9357` + `5c5054099` | Convivencia sin duplicar lógica (D4): el gateway llama a los mismos writers que los importadores viejos |
| Adaptadores de terceros | `I/adapters/party/*` | Clientes, proveedores, socios |
| Productos | worktree `Vendix-imp-f0-07` (`6975c202a^..7207011cc`) | Productos, variantes, stock inicial |
| Restaurante y servicios | worktree `Vendix-imp-f0-09` (`fae2e67e1` + WIP commiteado) | Platos, recetas, servicios, estaciones |
| Ajustes por filas ya parseadas | WIP `Vendix-imp-f0-10` | Stock inicial, conteo, ajustes |
| Recibo de aprovisionamiento | WIP `Vendix-imp-f0-11` | Empleados |
| Cliente de clasificador con costo | `B/ai-engine/classifier/classifier-client.service.ts` | Cascada K, cobro D1 |
| Seeds `import_classifier`, `import_document_extract` | `P/seeds/import-ai.application.ts:27-78` | Nivel K, lector genérico D10 |
| Pool de IA (develop) | `ai-pool.service.ts:124-246` | Cobro D1 (u1-02, con `planGate: 'state_only'` en `ai-engine.service.ts`) |
| Reversión contable (develop) | `voidEntryWithReversal`, `B/domains/store/accounting/journal-entries/journal-entry-flow.service.ts:88` | Deshacer de asientos (u3-02), sin writer nuevo |
| Writer de asientos (develop) | `JournalEntriesService.importEntries`, `journal-entries.service.ts:875` | Saldos iniciales y asientos históricos (u3-10, u3-11) |
| Runner de specs (develop) | `apps/backend/jest.isolated.config.js` (`.github/workflows/ci.yml:263`) | Todas las unidades (u0-02) |
| Run, cola aislada, SSE, ETA | `I/runs/*`, `I/analysis/*`, `I/progress/*` | Análisis, carga, deshacer |
| Limpieza por lotes + `S3Service.deleteObjects` | `I/cleanup/*`, `B/common/services/s3.service.ts` | Borrado D5 y retención |

### 15.5 Resumen ejecutivo del F0

| Veredicto | Piezas |
|---|---|
| **Conservar** (2) | f0-02 permisos y `panel_ui`; f0-04 cliente de clasificador |
| **Ajustar** (9) | f0-00 contratos (u0-03); f0-01 migración, mismo archivo (u1-01); f0-03 menú, nombre e historial (u5-05); f0-05 IA y capacidades (u1-02); f0-06 base + arreglos de tenencia (u0-01 y u0-03); f0-08 terceros (u3-04); f0-12 run y cola (u2-03, u2-07); f0-14 SSE (u2-09); f0-16 limpieza (u2-06, u2-11) |
| **No construido** (2, se conserva el alcance) | f0-13 carga ordenada (u2-05); f0-15 subida S3 sin re-descarga (u1-03) |
| **Reemplazar** (1) | ODD v1 commiteado en la rama (`3bfb5189f`) → v2 (u0-04) |
| **Rescatar / terminar** (4 worktrees) | f0-07 productos → u3-03; f0-09 restaurante y servicios → u3-07; f0-10 ajustes → u3-05; f0-11 empleados → u3-06. Cada worktree se borra (`git worktree remove` + `prune`) en cuanto su unidad se integra |
| **Descartar** | Flags `imports.legacy_*` y unidades de apagado (f1-00 flags, f2-10, f2-11, f3-11, f4-07) por D4; f1-03 (PDF de 3 destinos) por D10; constantes de 30 días y re-descarga del original por D5; puerta de IA por plan por D3 |
| **Rama** | Seguir sobre `feat/importador-universal` con commits de ajuste, sin squash ni reinicio; sincronización por `git merge origin/develop`; primeras unidades de código: u0-03 y u0-01 |
| **Orquestador** | u0-02 y u0-04 (manuales, tras la aprobación; u0-04 es dependencia de todas las raíces): los siete cambios de `pipeline.py`, el WIP de f0-09/10/11 commiteado, `DECISIONES.md` con D1–D20 y las Q abiertas, `UNITS.json` → `UNITS.v1.json`, `DUDAS.md` cerrado (SP9), `RULES.md` + «worktree mergeado = worktree borrado en ese momento» y el runner `jest.isolated.config.js` |
| **CI** | u0-07: paso «Importador» en `ci.yml` (sin tocar `pull_request.branches`: las entregas por fase son PR a `develop`); sin esto los specs del importador no corren completos en esos PR (`ci.yml:10-11,209-210`; Karma con lista `--include` literal en `ci.yml:687-1065`) |


---

## 16. Fases, olas y unidades de trabajo definitivas (cubre R14 y todas las R/D · S22)

### 16.1 Cómo se entrega

- **Fases, en este orden:** O0 y O1 (en `develop`), **B1**, **O2**, O3, O4, O5 y O6. E2 queda para después (§16.5). B1 va primero para tener algo publicable antes del 31-dic; O2 va enseguida porque trae lo que Rafael pidió sobre los repetidos (23-dic).
- **Modelo de entrega (Rafael, 12-dic):** cada unidad trabaja en su worktree `Vendix-imp-<id>` y su rama `feat/imp-<id>` desde la integración `feat/importador-universal`; revisión ciega; con el gate (≥ 90 sin BLOCKER ni MAJOR) se mezcla y se borran worktree y rama. Con todas las unidades de una fase integradas: push, PR a `develop`, CI verde y squash; luego `develop` se mezcla de vuelta. `main` nunca: lo publica Aurora.
- **Qué se enciende.** Una sola compuerta, `IMPORT_ENABLED_SCOPE` más `IMPORT_DEFERRED_KINDS` (u6-00), que el servidor aplica en todas las entradas y la pantalla solo lee. Cada fase la cambia con una línea del padre, después de integrar todas sus unidades. El PR de B1 lleva a `develop`, apagado, el código ya integrado de O2 a O5.

| Fase | Qué se abre | Qué lo hace posible | Línea que cambia en el alcance |
|---|---|---|---|
| B1 | Menú y ruta «Importación inteligente»; Excel, CSV, TSV y texto con columnas; crear productos, clientes y proveedores con su stock inicial; repetidos a la vista; hasta 10.000 filas por cargar; guardar el archivo aunque no haya nada nuevo; sin IA; botón «Importar» en Productos y Clientes | §18.4 | La constante nace con estos valores |
| O2 | En cada repetido: actualizar, reemplazar, crear aparte o dejar como está; stock de productos existentes; deshacer; botón en Ajustes | u3-13, u6-17, u5-06a, u6-18 y u6-qa2 | `existing_choices` completo; `undo: true`; `launch_targets` += Ajustes |
| O3 | Nada en el importador. Fuera de él: asientos de los abonos de cartera (u3-21), el grupo de Mapeos «Saldos y cartera de apertura» y el estado «Cancelada» en cartera. El PR espera el visto bueno de Perla (`u3-hold-perla`) | Destinos y contabilidad por API | Ninguna: la contabilidad necesita las tarjetas D16 y D17 de u5-03 |
| O4 | Nada | Lector de PDF y fotos por API | Ninguna: falta la tarjeta de permiso de IA de u5-02 |
| O5 | PDF, fotos, texto libre y clasificador, con su consumo a la vista; contabilidad y los demás destinos de E1; «Dividir»; Vex; botón «Importar» en todos los módulos; 50.000 filas si u5-15 lo confirma | u5-02, u5-03, u5-04, u5-06, u5-07, u5-15, u6-23 (sin ella no se enciende la lectura) y la prueba por destino u5-17 | `formats`, `free_text`, `classifier` y `launch_targets` completos; `max_rows` 50.000; `IMPORT_DEFERRED_KINDS` vacío |
| O6 | «Datos del sistema anterior», bodegas, lotes, saldos a favor, planes separe, reservas, migraciones grandes e informe de cuadre | §18.6 | Los cinco destinos de u6-01b salen de `IMPORT_DEFERRED_KINDS` |

- **Sincronización con `develop`:** `git merge origin/develop` antes de cada PR, nunca rebase. Toda migración nueva lleva un timestamp posterior a la última de `develop` en ese momento (el 23-dic, `20270424090000`); una migración ya publicada no se renombra.
- **Orden dentro de una fase:** manda `depends_on`. Las ramas a medias mezclan primero la integración y vuelven a correr sus specs.

Ids retirados (no se reutilizan): e2-01 → u3-14, e2-02 → u4-07, e2-08 → u2-12, e2-03 → u3-16, e2-04 → u3-17, e2-05 → u3-15 (gastos) + u3-18 (habitaciones y XML), e2-06 → u3-19, e2-10 → u3-20, u5-12 → u5-12a + u5-12b.

**Tamaño:** S ≈ 120 líneas de autor, M ≈ 300, L ≈ 650; cada unidad ≤ ~800, sin contar specs. u6-00 y u6-01 tocan varios subsistemas: van en commits separados por subsistema, y lo que pase del tope se separa en otra unidad antes de la revisión. La migración y cada unidad de alto riesgo van en su propio commit.

### 16.2 Rutas y verificación (skill `sopus`)

- **Escritor:** worker permitido (Sonnet por defecto) por unidad, con handoff por referencia: `Spec: odd/tasks/importador-universal.md, <id>, <S#>`, más `files`, `acceptance`, `tests`, `covers` y `risk` de la unidad (los inyecta el pipeline tras u0-04), skills del área (backend, prisma-migrations, inventory-stock, accounting-rules, auto-entries, fiscal-scope, ai-*, vex-agent, zoneless-signals, frontend-icons, frontend-modal…) y su comando de verificación. Un diff fuera de `files` se rechaza.
- **Fuente de verdad:** el detalle de cada unidad (alcance, archivos, aceptación, tests) vive solo en `UNITS-ODD2.json`; el diseño, en §2–§14 y en la cabecera. Si una unidad contradice su sección de diseño, manda la sección: el escritor lo reporta y la sigue, y el padre corrige el JSON al integrar.
- **Verificador independiente + RDD** (el modelo grande, nunca el que escribió) en las 62 unidades cuyo `risk` incluye «verificador independiente» (en las de riesgo alto, además, dos revisores ciegos de cuentas distintas): u0-01, u0-07, u1-01, u1-02, u2-01, u2-03, u2-05, u2-06, u2-09, u2-11, u3-01, u3-02, u3-03, u3-04, u3-05, u3-06, u3-08, u3-09, u3-10, u3-11, u3-12, u3-13, u3-14, u3-15, u3-17, u3-18, u3-19, u3-21, u4-02, u4-05, u4-07, u5-12a, u5-12b, u5-13, u5-14, u5-18, u6-00, u6-00b, u6-01, u6-01b, u6-02, u6-03, u6-04, u6-06, u6-07, u6-08, u6-09, u6-10, u6-11, u6-12, u6-13, u6-14, u6-16, u6-17, u6-20, u6-21, u6-21a, u6-22, u6-23, u6-24, u6-25, u6-26. Las demás que tocan un ítem de alto riesgo llevan la justificación escrita en su `risk`: u0-03, u0-06, u1-03, u2-04, u2-07, u2-10, u2-12, u3-07, u3-16, u3-20, u3-22, u4-00, u4-04, u5-04, u5-05, u5-08 y u5-19.
- **Runner de specs (u0-02):** `cd apps/backend && ~/.openclaw/workspace/scripts/heavy-lock.sh run -- npx jest --config jest.isolated.config.js --runInBand --runTestsByPath <spec>`, una ruta por invocación. Es la config que ya usa CI (`ci.yml:263`); sin typecheck por unidad. Frontend: spec puntual del componente. **Pantalla:** ninguna unidad ni QA prende servidores; donde una ficha pide Playwright en el vhost, ese recorrido se hace una vez por entrega, después del squash, en un entorno que ya esté levantado con `develop`, y es requisito para publicar en `main`.
- **Verificación por unidad:** sus specs con ese runner; los specs «sin cambios» que nombra su campo `tests` (caracterización de u0-06 y no regresión); `curl` con el usuario seed contra `store/imports` cuando hay endpoint; los adaptadores se aceptan sobre su contrato (`validateRows`/`apply`/`laterActivity`/`revert` con fixture y filas en la base), siempre con el harness de dos tiendas de u3-01 (`test/imports/two-store.harness.ts`, ancestro de todos los adaptadores: lo escrito con `ctx.tx` no tiene scope de tienda) y sus criterios por API y en pantalla viven en u5-17; `npm run prisma-singleton:audit` si toca un `*.module.ts`. Nunca suites completas.
- **CI (u0-07):** cada PR de entrega de una fase a `develop` corre el paso «Importador» (todos los `src/domains/store/imports/**/*.spec.ts` + caracterizaciones de u0-06, sin el tope de 25) y Karma con `**/settings/imports/**/*.spec.ts`.
- **Rescates:** el commit de rescate trae solo los archivos que la unidad declara en `files`. Nunca se rescata `odd/tasks/importador-universal.md` (lo pone u0-04) ni el cambio de f0-07/f0-09 a `bulk-import.module.ts` (lo reescriben u3-03 y u3-07 como registradores propios; la línea del módulo la pone el padre, §16.3). `tsconfig.tmp-f009.json` se borra sin commitearlo. El padre commitea en u0-04 el WIP de f0-09/10/11 en la rama de cada worktree (`git status` vacío; nunca `git stash`).
- **Worktree mergeado = worktree borrado en ese momento** (`git worktree remove` + `prune`), incluidos `Vendix-imp-f0-07/09/10/11` al integrar u3-03, u3-07, u3-05 y u3-06.

### 16.3 Superficies compartidas (sin choques entre unidades paralelas)

| Archivo compartido | Dueño único | Regla para las demás |
|---|---|---|
| Contratos (`libs/shared-types/imports-contract.ts`, `import-decisions.ts` y sus 2 espejos) e `I/contracts/import-target-handler.types.ts` (incluida la parte de `5c5054099`) | u0-03 → u6-00b (solo `IMPORT_PERMISSIONS`) → u6-24 (solo `RawTableChunk.merges`) → u6-00 (B1) → u6-17 (O2) → u6-01b (O6) → u6-12, en serie | No los editan; si falta un campo, lo agrega el padre al integrar (1 commit, prueba de deriva). Incluyen la tabla de adyacencia de estados (que `I/runs/import-run-state.ts` de u2-07 importa), `IMPORT_REVERT_DEPENDENCIES` e `IMPORT_LIMITS`. u0-01 depende de u0-03. cada handler de u3-14 a u3-20 saca su tipo de `IMPORT_DEFERRED_KINDS` con una línea del padre al integrarlo; la lista queda vacía al cerrar E1 |
| `I/common/import-tenant-sql.ts` (predicados con tenant obligatorio en `tx`, SQL crudo y `upsert`) | u0-03 | u2-04, u2-05, u2-06, u3-01, u3-13 y u3-19 lo usan sin editarlo |
| `B/common/errors/error-codes.ts` (catálogo `IMPORT_*`, incluidos `IMPORT_VEX_HANDOFF_REQUIRED`, `IMPORT_RUN_ROW_LIMIT`, `IMPORT_TABLE_LAYOUT_INVALID`, `IMPORT_TABLE_OPENING_EXISTS`, `IMPORT_UNDO_WINDOW_CLOSED`, `IMPORT_ATTACHMENT_NOT_FOUND`, `IMPORT_AI_CONSENT_REQUIRED`, `IMPORT_AI_RANGE_INVALID`, `IMPORT_SPLIT_ORDER`) | u0-03 | Las demás solo usan los códigos; u2-08 genera los reportes |
| `schema.prisma` y migraciones | u1-01 → u6-01 → u6-21a → u6-20 → u6-26 → u6-21 (B1) → u6-23 (O5) → u6-02 (O6), en serie; solo INSERT de permisos en u6-00b, u3-12 y u6-04 | Nadie más toca el esquema en O2 a O5 |
| `B/ai-engine/ai-engine.service.ts`, `B/common/ai-ingest/extraction/ai-extraction.service.ts` (`planGate`, `providerPreferences`, `extractWithUsage`) y `B/ai-engine/providers/openai-compatible.provider.ts` (`provider` solo si viene la opción y la config es OpenRouter) | u1-02 | u4-02 y u4-04 los consumen sin editarlos |
| `B/ai-engine/interfaces/ai-provider.interface.ts` | u1-02 (`planGate`, `providerPreferences`), luego u5-13 (`ui_block.kind` += `import_handoff`), en serie | u5-13 desciende de u1-02 |
| `B/ai-engine/ai-agent.service.ts` | u5-12a (propaga `agent_key`/`conversation_id` en `:3440,4365,4690`), luego u5-13 (`uiBlockOf`), en serie | u5-13 depende de u5-12a; ambas con verificador |
| `B/ai-engine/tools/interfaces/tool.interface.ts` (`ToolExecutionContext`), `B/ai-engine/tools/domains/write-batch.tools.ts` (guarda `VEX_CHAT_MAX_STOCK_STEPS`), `B/ai-engine/tools/ai-tool-registry.ts`, `B/ai-engine/tools/bridge/internal-http.ts`, `B/domains/store/vex/services/write-batch-executor.service.ts`, `B/domains/store/vexi/vexi.controller.ts` (`:166`) y `vexi-realtime.service.ts` (voz, `:668`) | u5-12a | Guarda D7 fail-closed: el contexto lleva agente y conversación hasta el puente en Vex, Vexi y voz |
| `B/domains/store/vex/vex.controller.ts` | u2-06 (adjunto), luego u5-12a (`:367`, aprobación de la tarjeta), en serie | — |
| `notification_type_enum` (`import_completed`, `import_undo_expiring`, `import_needs_review`) | u1-01 (esquema) | u2-07, u4-05 y u3-13 llaman a `NotificationDispatcherService.notify` sin editarlo; u5-04 es dueña de `FA/shared/components/notifications-dropdown/notifications-dropdown.component.ts` (icono y ruta, aditivo) |
| `B/ai-engine/tools/index.ts` | u5-11 | — |
| `B/ai-engine/tools/domains/import.tools.ts` | u5-11, luego u5-12a (llamada a `ImportVexEligibility` en `import_confirm`), en serie | u5-11 deja el `TODO(u5-12a)` |
| `B/domains/store/orders/purchase-orders/purchase-orders.service.ts` (`cancel` con `{ tx? }` aditivo) | u4-07 | Spec de no regresión sin `tx` |
| `payables.component.ts` y `receivables.component.ts` de cartera | u3-12 (estado «Cancelada», sin pagar ni castigar), luego u5-09 («Importar»), en serie | — |
| `B/domains/store/accounting/chart-of-accounts/chart-of-accounts.service.ts` (`importAccountsForEntity`, a la que delega `importAccounts`) | u3-09 | Spec de no regresión de `importAccounts`. `default-chart-of-accounts-seeder.service.ts` no se toca |
| `B/common/ai-ingest/documents/document-pages.service.ts` | u4-00 | u4-01 y u4-02 solo consumen su API nueva |
| `journal-entries.service.ts` (`importEntries` con opciones y `enforce_opening_uniqueness`) | u3-10 | u3-11 y u3-12 dependen de u3-10 y no lo editan |
| `I/accounting/import-entry-reversal.adapter.ts` | u3-02 (integrada); u3-11 agrega la cadena de reversiones | u3-12 depende de u3-11 y solo usa la función de cadena |
| `B/common/services/data/default-account-mappings.data.ts` y `system-account-meanings.data.ts` (contrato contable), `F/accounting/components/account-mappings/account-mappings.component.ts` y `F/accounting/components/shared/mapping-groups.ts` | u3-10 (`opening_balance.equity`), con el OK de Perla | u3-11, u3-12 y u3-21 no los editan |
| `B/domains/store/accounts-receivable/accounts-receivable.service.ts` | u3-21 (evento `ar.payment_registered`), luego u3-12 (`createFromEvent` `issue_date?`, guards `cancelled`) | — |
| `accounting-events.listener.ts` y `auto-entry.service.ts` | u3-21 (tras #1836, que los reescribe) | Ninguna unidad del importador los edita |
| `journal-entry-flow.service.ts` (`resolveVoidPlacement` exportada, con `db?` aditivo) | u3-02 | u3-13 la consume (depende de u3-02) |
| `inventory-adjustments.service.ts` (`source_module`, `adjustmentGateInput` público con `db?` aditivo, `retry_by_requester`) | u3-05 | u3-13 no lo importa: recibe `approval_required` del adaptador de u3-05 (depende de u3-05); u3-19 llama a `createAdjustmentInTransaction` sin editarlo |
| `B/domains/store/accounting/source-documents/source-document-registry.ts` (`ar_payment`; `import_opening`, `import_opening_receivable`, `import_opening_payable`) | u3-21, luego u3-10 | u3-12 usa los tipos de cartera sin editarlo |
| `B/common/services/s3.service.ts` (`deleteFile` con `versionId`, `listObjectVersions`) | u1-03 | u2-06 los usa sin editarlo |
| `I/imports.controller.ts` | u2-04 (incluye `manual-tables` y `rows` de «Escribir a mano» y `sources/:source_id/pages/exclude`; luego u5-12a (elegibilidad en `confirm` y marcas `chat`/`importer_only`), en serie). La llamada a `assertConfirmOrder` de u2-10 en `confirm` la agrega el padre al integrar (1 línea; spec por API en u2-10) | Las demás exponen controladores propios (`import-reverts.controller.ts`, `import-split.controller.ts`, `import-history.controller.ts`) |
| `I/ai/import-ai.controller.ts` | u4-04 (`ai-read`; el estimado va en `GET store/imports/:public_id`) → u4-05 (`ai-resume`) → u4-06 (re-leer y visor) → u5-12a (marcas `importer_only`), en serie | — |
| `B/domains/store/bulk-import/bulk-import.controller.ts`, los controladores de carga por archivo (`inventory-adjustments.controller.ts`, `products-bulk.controller.ts`, `employees-bulk.controller.ts`, `customers-bulk.controller.ts`, `customer-ai-import.controller.ts`, `member-bulk-scanner.controller.ts`, `products-bulk-image.controller.ts`), los de rutas de lote (`inventory-serial-numbers.controller.ts`, `bank-transactions.controller.ts`), `api-bridge.tools.ts` y `api-catalog.service.ts` | u5-12b | Guarda D7 (`@AgentImportGuard`) solo para peticiones con `X-Vendix-Agent`; la UI no cambia |
| `I/revert/import-reverts.controller.ts` | u3-13, luego u5-12a (`importer_only`), en serie | — |
| `I/split/import-split.controller.ts` | u2-10, luego u5-12a (`importer_only`), en serie | — |
| `B/domains/store/accounting/bank-reconciliation/bank-transactions.service.ts` (`insertParsedTransactions` extraída; `importStatement` la sigue llamando) y `bank-accounts.service.ts` (`updateBalance(…, tx?)` aditivo) | u3-14 | u5-12b toca solo `bank-transactions.controller.ts` |
| `B/domains/store/expenses/expenses.service.ts` y `expense-flow/expense-flow.service.ts` (`{ tx? }` aditivo en `create` y `cancel`) | u3-15 | Spec de no regresión sin `tx` |
| `B/domains/superadmin/ai-engine/ai-engine-apps.service.ts` y `ai-engine.service.ts` (422 `AI_APP_RETENTION_PROVIDER_REQUIRED` para las apps `import_*` sin OpenRouter) | u4-02 | Usa `isOpenRouterProviderConfig`, que exporta u1-02 de `openai-compatible.provider.ts` |
| `B/domains/store/bulk-import/bulk-import.module.ts` | u6-25 (`ProductsImportTargetsRegistrar`, con spec del módulo real); las demás líneas, el padre | Los registradores que envuelven un handler viejo son providers de **BulkImportModule** (usan handlers que ese módulo no exporta, `W:bulk-import.module.ts:34,79-81`; y BulkImportModule ya importa ImportsModule, `:63`, así que lo contrario crea un ciclo): u3-03 (`products-import-targets.registrar.ts`), u3-06 (`employees-import-targets.registrar.ts`), u3-07 (`restaurant-import-targets.registrar.ts`) y u3-11 (`journal-entries-import-targets.registrar.ts`). El padre agrega 1 línea de provider por registrador al integrar y corre `prisma-singleton:audit`. u3-04 no agrega línea: `PartyImportTargetsRegistrar` (F0) ya es provider de este módulo (`W:bulk-import.module.ts:34,79`) |
| `B/ai-engine/tools/domains/fiscal-import-vex.tools.ts` (+ spec) y `bulk-import.tools.ts` | u5-14 | `apply_fiscal_import` corre en proceso: su guarda D7 vive aquí, no en u5-12a/u5-12b |
| `vexi-attachments.service.ts` | u2-06 (`deleteImportedAttachment`, con el predicado de vínculo de la purga de conversaciones) | u1-03 la usa sin editarla |
| `I/cleanup/` | u2-06 → u6-01 → u6-21 (`import-store-purge.ts`) → u2-11 (`import-retention.service.ts`) → u6-02, en serie | Toda tabla `import_*` nueva se suma a `import-store-purge.ts` en la unidad que la crea |
| `I/runs/import-run-control.service.ts` | u2-07 → u6-01 → u6-21, en serie | — |
| `permissions-roles.seed.ts` y `permission-role-decisions.ts` | u6-00b → u3-12 → u6-04, en serie | Todo permiso nuevo lleva seed, migración solo-INSERT y decisión por rol en la misma unidad (`vendix-permissions`) |
| `B/domains/store/products/services/product-variant.service.ts` (`cleanupVariantForeignKeys` pública con `db` aditivo), `products-bulk.service.ts` y `products/utils/catalog-refs.ts` (`resolveCategory`/`resolveBrand` extraídas) | u3-03 | Caracterización de u0-06 y spec del servicio sin cambios |
| `B/domains/store/price-tiers/price-tiers.service.ts` (`{ tx? }` aditivo en `upsertProductOverride`/`removeProductOverride`) | u3-08 | Spec de no regresión sin `tx` |
| Listas de Bancos, Gastos, Remisiones, POP, Seriales, Habitaciones, Ajustes de organización y Segmentos CRM (botón «Importar») | u5-19 | Los handlers u3-14 a u3-20 no tocan frontend |
| `pop.component.ts`, `pop-bulk-data-modal.component.ts`, `dispatch-notes.component.ts` e `item-picker-step.component.ts` (recibir líneas por `?import_run&table`) | u5-20 | Sin esos parámetros, igual que hoy; u5-19 toca solo las listas |
| `crm-segment-members.service.ts` (`matchIdentifiers` extraída; `importIdentifiers` la sigue llamando) | u3-20 | Spec del servicio sin cambios |
| `I/apply/` | u2-05 → u6-25 → u6-20 → u6-26 → u6-21 (B1) → u6-17 (O2) → u6-02 (O6), en serie | u3-19 implementa `affectedStoreIds` en su adaptador (depende de u2-05) |
| `I/staging/` y `I/match/` | u2-04 → u6-00 → u6-01 → u6-20 → u6-26 (solo `I/match/`) → u6-21 → u6-22 (B1) → u6-17 (O2) → u6-23 (O5, solo `import-run-lifecycle.service.ts`) → u6-03 (O6), en serie | — |
| `B/domains/store/stores/stores.service.ts` (gancho al borrar la tienda) | u6-01 → u6-14, en serie | Spec de no regresión del borrado |
| `I/adapters/accounting/double-count.rule.ts` | u3-12 → u6-09 → u6-10, en serie | — |
| `FA/private/layouts/store-admin/store-admin-menu-items.ts` (etiqueta «Importación inteligente», misma llave de `panel_ui`) | u5-05 | — |
| `I/imports.module.ts` e `I/registry/import-target-registry.ts` | u6-24 (cascada y perfiles) → u6-25 (`InventoryAdjustmentsImportTargetsRegistrar`), en serie; `import-target-registry.ts`, u3-22 (retira `registerF0`); las demás líneas, el padre | Registradores sin handler viejo (u3-05, u3-08, u3-09, u3-10, u3-12, u3-14 a u3-20, u4-07): cada unidad entrega el suyo y el padre agrega 1 línea al integrar y corre `prisma-singleton:audit`. Cada `scope` dice en qué módulo se registra |
| Lo común del frontend: `FI/constants/import-templates.ts` (`IMPORT_TEMPLATES` de «Descargar plantilla»), `FI/services/import-run.api.ts`, `FI/state/` (estado y SSE), `imports.routes.ts` (rutas perezosas con stubs), `FI/pages/run/run-shell/`, `import-status-badge`, `FI/components/import-dropzone/`, `FI/components/import-progress-bar/`, `FI/services/import-progress.sse.ts`, `FI/constants/copy/index.ts` (índice) y `copy/common.ts` (incluidas las etiquetas de «Acciones por motivo», §14.9), `FA/shared/services/import-launcher.service.ts` | u5-01 (sin iconos nuevos: `code` y `maximize` ya existen) | Cada unidad de UI es dueña de su carpeta de página, su `FI/services/<pantalla>.api.ts` y su `FI/constants/copy/<pantalla>.ts` y reemplaza el stub de su carpeta; la línea del índice de textos la agrega el padre. u5-08 y u5-09 usan el lanzador sin editarlo |
| Montajes de componentes de UI en páginas de otra unidad | La unidad indicada (1 línea + spec) | `import-revert-dialog` → Listo e historial, u5-06a; `import-vex-banner` → run-shell, u5-13; `import-ai-usage-chip` → Analizando, u5-02, y barra de Revisar, u5-03; la línea en `copy/index.ts`, la unidad que crea su `copy/<pantalla>.ts` (§14.11) |
| Visor de páginas (endpoint firmado de `…/pages/`) | u4-06 | u4-02 escribe los objetos; u5-03 lo consume (depende de u4-06) |
| `I/architecture.spec.ts` | u0-05, luego u2-03 (en serie) | El inventario de cargas masivas lo genera `apps/backend/scripts/imports-bulk-endpoints.inventory.ts` (u0-05) |
| `prisma/seeds/import-ai.application.ts` | u1-02, luego u4-02 (en serie) | — |
| `.github/workflows/ci.yml` | u0-07 → u3-04 → u6-20 → u6-26 (paso de Postgres del importador), en serie | — |
| `apps/frontend/src/app/routes/private/store_admin.routes.ts` (redirección de `settings/bulk-uploads` al historial) | u5-05 | — |
| `apps/backend/test/imports/two-store.harness.ts` | u3-01 | u2-05, los adaptadores de O3 y u5-17 lo usan sin editarlo |
| `I/extract/tabular/` | u1-04 → u6-24 (celdas combinadas) → u6-00 (también `tabular-worker.source.ts`) → u6-21a (B1) → u5-18 (solo si se activa) → u6-12 (O6), en serie | — |
| `I/analysis/` | u2-03 → u6-24 (B1: etapas 2 a 7) → u6-00 (B1: tope de filas) → u6-21a (B1: carril rápido y escritor del run) → u4-05 (carril de IA) → u6-23 (O5), en serie | u4-05 y u6-21a no comparten archivos |
| `I/classify/cascade/` e `I/normalize/` | u2-02 y u1-05 → u6-24 (solo la cascada) → u6-00 → u6-21a (B1) → u6-02 → u6-03 (O6), en serie | — |
| `.github/workflows/deploy-backend-ec2.yml` | Nadie en E1 (Q24 = A: u5-18 no toca el deploy) | — |

**Comprobación de choques.** Cada unidad de rescate declara en `files` **todo** lo que su rango o su WIP modifica y lo que no entra queda nombrado en su `scope` (ODD v1, `bulk-import.module.ts`, `tsconfig.tmp-f009.json`): u0-01 (`d507e9357` + parte de adaptador de `5c5054099`), u0-03 (parte de contratos de `5c5054099`), u3-03 (`6975c202a^..7207011cc`), u3-05 (WIP f0-10: dto, servicio bulk, adaptador; lo del spec de caracterización pasa a `…parsed-rows.spec.ts`), u3-06 (WIP f0-11, con `employees-bulk.service.receipt.spec.ts`) y u3-07 (`fae2e67e1` + WIP f0-09, con `services-bulk-import.handler.ts` y los specs de los 4 adaptadores). Sobre ese conjunto (`files ∪ reuse_from ∪ WIP`), un script verifica que dos unidades sin relación de dependencia (directa o transitiva) no declaran el mismo archivo ni carpetas anidadas: **0 choques** (recalculado por `d21_units.py`, que compara las unidades nuevas y las movidas contra todas las pendientes). Las superficies compartidas de la tabla anterior están todas en serie por dependencia.

### 16.4 Unidades de O0 a O5

Índice generado desde `UNITS-ODD2.json` (74 unidades, con la contingencia u5-18). Las de B1, las nuevas de O2 y las de O6 están en §18. Tamaño: S ≤ 150, M ≤ 400, L ≤ 800 líneas de autor. Alcance, archivos, aceptación y tests: solo en el JSON (§16.2). Los adaptadores se aceptan sobre su contrato; sus criterios por API y en pantalla son de u5-17.

| Id | Fase | Título | Depende de | Tamaño · riesgo | Ruta |
|---|---|---|---|---|---|
| u0-01 | O0 | tenencia del deshacer en el adaptador base | u0-03 | S · alto | delegado + verificador |
| u0-02 | O0 | runner de specs = jest.isolated.config.js (línea de RULES.md) | — | S · bajo | manual (padre) |
| u0-03 | O0 | contratos v2 y decisiones D1–D20 | u0-04 | L · medio | delegado |
| u0-04 | O0 | ODD v2 en la rama y orquestador con D1–D20 | u0-02 | M · bajo | manual (padre) |
| u0-05 | O0 | guardarraíl R7 con lista congelada de cargas masivas | u0-04 | S · bajo | delegado |
| u0-06 | O0 | caracterización de los writers compartidos con la vía vieja | u0-04 | M · medio | delegado |
| u0-07 | O0 | carril «Importador» en CI para los PR de entrega a develop | u0-04, u0-06 | S · alto | delegado + verificador |
| u1-01 | O1 | migración v2 de import_* (mismo archivo, sin publicar) | u0-03 | L · alto | delegado + verificador |
| u1-02 | O1 | IA del importador contra la cuota de la tienda en todos los planes | u0-03 | L · alto | delegado + verificador |
| u1-03 | O1 | ingesta S3 con presign PUT cifrado, sha256 y copia del adjunto de Vex | u1-01 | M · medio | delegado |
| u1-04 | O1 | detección de formato y extractores deterministas con límites | u0-03 | L · medio | delegado |
| u1-05 | O1 | normalizador con tipo semántico por columna | u1-04 | M · medio | delegado |
| u2-01 | O2 | enmascarado D8 y constructor de la carga útil del clasificador | u1-05 | M · alto | delegado + verificador |
| u2-02 | O2 | cascada reglas → caché → clasificador → LLM → usuario | u2-01, u1-02, u1-01 | L · medio | delegado |
| u2-03 | O2 | dos carriles de análisis aislados por tienda | u1-04, u2-02, u0-05, u1-01 | M · alto | delegado + verificador |
| u2-04 | O2 | staging, tablas, decisiones y API de vista previa editable | u1-01, u1-03, u2-02 | L · medio | delegado |
| u2-05 | O2 | runner import-apply con orden topológico, atomicidad por tabla, ítems, efectos y locks | u2-04, u0-01, u3-01 | L · alto | delegado + verificador |
| u2-06 | O2 | borrado del original (D5), adjunto de Vex y ciclo de vida S3 | u2-05, u2-07 | M · alto | delegado + verificador |
| u2-07 | O2 | máquina de estados v2, cancelación, reconciliador y reanudación | u2-05 | M · medio | delegado |
| u2-08 | O2 | catálogo de errores IMPORT_* y reporte de errores neutralizado | u2-04 | S · bajo | delegado |
| u2-09 | O2 | progreso SSE v2 (cola, carril IA por página, deshacer) | u2-03, u2-07 | S · alto | delegado + verificador |
| u2-12 | O2 | perfiles de sistemas de origen (migración desde Siigo, Alegra, World Office, Loggro…) | u2-02 | L · medio | delegado |
| u3-13 | O2 | motor de deshacer (orden inverso, grupos, parcial, vista previa, reintento) | u2-05, u2-07, u3-01, u3-02, u3-05 | L · alto | delegado + verificador |
| u3-01 | O3 | sonda de movimientos posteriores por tipo de ítem | u1-01, u0-03 | M · alto | delegado + verificador |
| u3-02 | O3 | reversión contable como adaptador sobre voidEntryWithReversal | u0-03, u1-01 | M · alto | delegado + verificador |
| u3-03 | O3 | adaptador de productos con variantes como el writer, precios, categorías e impuestos | u0-01, u3-01, u0-06, u3-05 | L · alto | delegado + verificador |
| u3-05 | O3 | stock inicial, conteo y ajustes con reversión compensatoria | u3-01, u3-02, u0-06 | L · alto | delegado + verificador |
| u3-06 | O3 | empleados con recibo de aprovisionamiento y deshacer de accesos | u3-01, u0-06 | M · alto | delegado + verificador |
| u3-07 | O3 | platos, recetas, servicios y estaciones con colaterales deshacibles | u0-01, u3-01, u0-06 | L · medio | delegado |
| u3-08 | O3 | listas de precio (overrides por producto) | u3-01 | M · alto | delegado + verificador |
| u3-09 | O3 | plan de cuentas (PUC) con jerarquía, normalización y siembra opcional | u0-03, u1-01, u3-01 | L · alto | delegado + verificador |
| u3-10 | O3 | saldos iniciales sobre importEntries (un solo writer), cuadre, periodo y reemplazo | u3-02, u3-09, u0-06, u3-13, u3-21, u3-hold-apertura | L · alto | delegado + verificador |
| u3-11 | O3 | asientos históricos sobre el writer de asientos existente | u3-02, u3-09, u0-06, u3-10, u3-hold-apertura | L · alto | delegado + verificador |
| u3-12 | O3 | CxC y CxP de apertura y coordinación de doble conteo | u3-05, u3-10, u3-21, u6-00b, u3-11 | L · alto | delegado + verificador |
| u3-14 | O3 | extractos bancarios como handler (OFX, MT940, CSV) | u0-01, u0-06, u3-01, u4-01, u4-02 | L · alto | delegado + verificador |
| u3-15 | O3 | gastos en lote como handler | u0-01, u0-06, u3-01, u4-01, u4-02 | M · alto | delegado + verificador |
| u3-16 | O3 | líneas de documento para POP y remisiones (document_lines) | u0-01, u0-06, u3-01, u4-01, u4-02 | M · medio | delegado |
| u3-17 | O3 | seriales e imágenes ZIP por SKU | u0-01, u0-06, u3-01, u4-01, u4-02, u3-03 | L · alto | delegado + verificador |
| u3-18 | O3 | habitaciones y XML recibidos (derivación) | u0-01, u0-06, u3-01, u4-01, u4-02 | M · alto | delegado + verificador |
| u3-19 | O3 | ajustes de inventario de organización (varias tiendas y bodega central) | u0-01, u0-06, u3-01, u4-01, u4-02, u3-02, u3-05, u2-05 | L · alto | delegado + verificador |
| u3-20 | O3 | segmentos CRM por identificadores | u0-01, u0-06, u3-01, u4-01, u4-02 | S · bajo | delegado |
| u3-21 | O3 | asiento de los pagos de CxC registrados en Cartera, para toda la app (Q23 B) | — | M · alto | delegado + dos revisores ciegos + verificador |
| u3-22 | O3 | platos, recetas, servicios y estaciones cargables por el runner | u2-05, u3-04, u3-07 | L · medio | delegado |
| u3-hold-perla | O3 | Perla revisa diff motor/listener de u3-21 contra su contrato antes del PR de O3 | u3-21 | — · — | manual (padre) |
| u3-hold-apertura | O3 | Perla aprueba el inventario inicial frente a los asientos históricos (§6.5) y la unificación de las dos llaves de apertura (§18.6.1) | — | — · — | manual (padre) |
| u3-hold-mapeos | O3 | Perla revisa el diff de mapeos y la migración de u3-10 antes del PR de O3 | u3-10 | — · — | manual (padre) |
| u4-00 | O4 | PDF por rangos con coordenadas y techo propio del importador (aditivo) | u0-03 | M · medio | delegado |
| u4-01 | O4 | tablas deterministas de PDF con texto y set dorado | u1-04, u4-00 | M · medio | delegado |
| u4-02 | O4 | lector genérico de PDF, fotos y texto libre para todos los módulos | u1-02, u1-04, u1-01, u4-00, u2-01, u2-02 | L · alto | delegado + verificador |
| u4-03 | O4 | validación post-extracción y confianza por celda | u4-02, u1-01 | M · medio | delegado |
| u4-04 | O4 | estimador de costo de IA y uso real por run | u1-02, u2-04 | M · medio | delegado |
| u4-05 | O4 | pausa y reanudación por agotamiento de la cuota de IA | u4-02, u2-03, u2-07, u4-04, u6-00 | M · alto | delegado + verificador |
| u4-06 | O4 | volver a leer o excluir una página | u4-04, u4-05 | S · bajo | delegado |
| u4-07 | O4 | compras desde factura de proveedor (PDF y fotos) a OC | u4-02, u2-05, u3-01, u3-04, u3-03, u4-01 | M · alto | delegado + verificador |
| u5-01 | O5 | rutas del run y paso Subir | u2-04 | L · medio | delegado |
| u5-02 | O5 | paso Analizar con progreso y pausa de IA | u5-01, u2-09, u4-05, u4-04, u5-02a | M · bajo | delegado |
| u5-03 | O5 | paso Revisar con mapa, decisiones, tabla editable y visor de página | u5-01, u4-03, u4-06, u2-12, u0-03, u2-02, u4-04, u2-10, u5-03a, u6-18 | L · medio | delegado |
| u5-04 | O5 | confirmar, cargando y resultado | u5-03, u2-07, u2-08, u1-01, u2-10, u5-04a, u5-06a, u6-18 | L · medio | delegado |
| u5-06 | O5 | diálogo de deshacer con vista previa, parcial y resultado | u3-13, u5-04, u5-05, u5-06a | L · medio | delegado |
| u5-07 | O5 | chip de IA usada y medidor de la cuota | u4-04 | S · bajo | delegado |
| u5-09 | O5 | «Importar» en módulos sin vía vieja | u5-01, u3-12 | S · bajo | delegado |
| u5-10 | O5 | aviso de archivo repetido entre vías | u5-05, u1-03, u2-04 | S · bajo | delegado |
| u5-11 | O5 | herramientas import_* y playbook del importador | u2-04, u4-04, u2-05, u3-04, u5-05 | M · medio | delegado |
| u5-12a | O5 | elegibilidad D7 de Vex, guarda del agente en store/imports, import_confirm y contador por conversación | u5-11, u2-08, u2-05, u2-07, u2-06, u4-06, u3-13, u2-10 | L · alto | delegado + verificador |
| u5-12b | O5 | @AgentImportGuard en vías viejas, rutas de lote y rutas solo-Importador, con spec de catálogo | u5-12a | M · alto | delegado + verificador |
| u5-13 | O5 | bloque de enlace al importador con contexto | u5-11, u5-03, u5-12a | M · alto | delegado + verificador |
| u5-14 | O5 | ruteo de las herramientas viejas de carga hacia el importador | u5-11, u3-03 | M · alto | delegado + verificador |
| u5-15 | O5 | medición con 10.000 y 50.000 filas | u2-05, u3-03, u3-04, u3-05, u2-03, u3-13, u1-04, u3-10, u4-00, u4-02 | S · bajo | delegado |
| u5-16 | O5 | aceptación de la primera entrega por historias de usuario | u1-01, u1-02, u1-03, u1-04, u1-05, u2-01, u2-02, u2-03, u2-04, u2-05, u2-06, u2-07, u2-08, u2-09, u3-01, u3-02, u3-03, u3-04, u3-05, u3-06, u3-07, u3-08, u3-09, u3-10, u3-11, u3-12, u3-13, u4-01, u4-02, u4-03, u4-04, u4-05, u4-06, u5-07, u5-01, u5-02, u5-03, u5-04, u5-05, u5-06, u5-08, u5-09, u5-10, u5-11, u5-13, u5-14, u5-15, u4-00, u0-07, u4-07, u2-10, u2-11, u5-17, u2-12, u3-14, u3-15, u5-12a, u5-12b, u3-16, u3-17, u3-18, u3-19, u3-20, u5-19, u5-20 | M · — | manual (padre) |
| u5-17 | O5 | E2E por destino (API y pantalla) de carga y deshacer | u3-03, u3-04, u3-05, u3-06, u3-07, u3-08, u3-09, u3-10, u3-11, u3-12, u3-13, u4-07, u5-04, u5-06, u3-14, u3-15, u3-16, u3-17, u3-18, u3-19, u3-20, u5-20, u6-23, u3-22, u6-qa1, u6-qa2 | M · bajo | delegado |
| u5-18 | O5 | contingencia de memoria del parseo xlsx (solo si u5-15 no cabe) | u5-15, u1-04, u6-21 | M · alto | delegado + verificador |
| u5-19 | O5 | «Importar» en Bancos, Gastos, Remisiones, POP, Seriales, Habitaciones, Ajustes de organización y Segmentos CRM | u5-01, u5-08 | M · medio | delegado |
| u5-20 | O5 | POP y Remisiones reciben las líneas del importador («Llevar al asistente») | u3-16, u5-01 | M · bajo | delegado |
| u2-10 | O5 | «Dividir en 2 importaciones» por group_key con runs hermanos | u2-04, u2-06, u6-21 | M · medio | delegado |
| u6-23 | O5 | conservar las filas leídas de PDF, fotos y texto libre | u6-01, u6-21, u6-17, u4-05, u4-06 | L · alto | delegado + verificador |

### 16.5 Entrega 2 (E2) y destinos que subieron a O3

| Id | Título | Alcance |
|---|---|---|
| e2-07 | Relación producto–proveedor | Ampliar el writer para guardar el vínculo (hoy no lo guarda) y mostrarlo en el mapa (SP9) |
| e2-09 | Más de 50.000 filas en los demás destinos operativos | Pasos 1–6 de §12.3 tras repetir la medición. El archivo histórico y los asientos por encima del tope son de u6-12 |
| e2-12 a e2-15 | Datos que en O6 quedan en solo consulta | Pasan a operativos (§18.3); se especifican al planear E2 |
| e2-11 | «Ver lo importado» y botón del importador en Vexi | Filtro `import_run` en productos y clientes, insignia «Creado por la importación #N» y botón del enlace en el dock de Vexi (SP17) |

**Por qué los demás subieron a E1.** D10 pide «PDF y fotos para TODOS los módulos desde la primera entrega» y D11, que cada módulo muestre «Importar» junto a su carga de hoy. Diferir extractos, gastos, POP/remisiones, seriales, imágenes ZIP, habitaciones, XML recibidos, ajustes de organización y segmentos CRM dejaba D10 y D11 parciales, y eso reabría decisiones ya tomadas. Por eso suben a O3 como handlers (u3-14 a u3-20, sin frontend; dependen de u0-01, u0-06, u3-01, u4-01 y u4-02, más u3-02/u3-05/u2-05 para los ajustes de organización y u3-03 para imágenes ZIP), sus botones van en una sola unidad (u5-19) y el receptor de las líneas de POP y Remisiones en u5-20. Cada handler, al integrarse, saca su tipo de `IMPORT_DEFERRED_KINDS` (una línea del padre); u5-16 exige la lista vacía. La antigua pregunta C1 (cuánto de D10 y D11 entraba en E1) se retiró: reabría decisiones de Rafael.

Fuera del plan (no pedido): API pública de importación e importación programada desde URL o carpeta (D19 no las exige, SP27) y `apps/mobile` (nunca).

### 16.6 Grafo de dependencias

120 unidades, 499 aristas, acíclico, 31 niveles, 0 choques de `files`. Lo valida `d21_units.py` al regenerar; el grafo completo es `depends_on` del JSON. El campo `wave` es el nivel; a las pendientes posteriores a B1 se les suman 100 por fase para que el orquestador lance primero O2 y luego lo demás.

**Camino crítico de B1:** u6-00b → u6-24 → u6-00 → u6-01 → u6-21a → u6-20 → u6-26 → u6-21 → u6-22 → u5-03a → u5-04a → u6-qa1.
**Camino crítico de lo pendiente:** u6-00b → u6-24 → u6-00 → u6-01 → u6-21a → u6-20 → u6-26 → u6-21 → u6-22 → u5-03a → u5-04a → u5-06a → u6-18 → u5-03 → u6-01b → u6-02 → u6-04 → u6-05 → u6-16 → u6-12 → u6-13 → u6-15.

### 16.7 De las unidades sugeridas por las partes a las definitivas

| Sugeridas | Definitiva |
|---|---|
| Revisiones r1–r10 | u0-07 (CI) · u4-00 (dueña de `document-pages.service.ts`) · u0-02 reducida a una línea de `RULES.md` · u4-07 (compras desde factura, antes e2-02) · u2-10 («Dividir en 2») · u2-06 partida en u2-06 (original y adjunto) + u2-11 (retención, D15) · u2-12 (perfiles de origen, antes e2-08) · u5-17 (E2E por destino) · u5-18 (contingencia de memoria, Q24) · u3-14 a u3-20 (destinos de E2 subidos por D10/D11) · u5-19 (sus botones) · u5-12a + u5-12b (u5-12 partida) · u5-20 (receptor de las líneas de POP y Remisiones) |
| A-01 · A-02 · A-03 · A-04 · A-05/A-06 · A-07 · A-08 · A-09 · A-10 | u0-06 · u2-05 · u5-10 · u5-05 · u5-08 · u5-09 · u0-05 · u2-06 · u5-14 |
| B-01 · B-02 · B-03 · B-04 · B-05 · B-06 · B-07 · B-08 · B-09 · B-10 · B-11/B-12 | u0-01 · u0-03 · u1-01 · u1-02 · u2-06 · u3-03 · u3-07 · u3-05 · u3-06 · u3-04 · u0-04 |
| C-01 · C-02 · C-03 · C-04 · C-05 · C-06 · C-07 · C-08 · C-09 · C-10 · C-11 · C-12 · C-13 · C-14 · C-15 · C-16 | u1-01 · u0-03 · u1-03 · u1-04 · u1-05 · u2-01 · u2-02 · u2-03 · u2-04 · u2-05 · u2-06 · u2-07 · u2-08 · u5-15 · u0-05 + u2-03 · u2-09 |
| D-01 · D-02 · D-03 · D-04 · D-05 · D-06 · D-07 · D-08 · D-09 · D-10 · D-11 · D-12 · D-13 · D-14 · D-15 · D-16 · D-17 | u1-01 · u0-03 · u3-01 · u3-13 · u3-02 · u3-05 · u3-03 · u3-08 · u3-09 · u3-10 · u3-12 · u3-11 · u3-06 · u3-07 · u2-06 · u5-06 · u3-14 a u3-20 y u4-07 |
| E-01 · E-02 · E-03 · E-04 · E-05 · E-06 · E-07 · E-08 · E-09 · E-10 · E-11 · E-12 · E-13 · E-14 · E-15 · E-16 · E-17 | u1-02 · u0-03 + u1-02 · u4-04 · u4-05 · u4-02 · u4-01 · u4-03 · u4-06 · u5-11 · u5-12a + u5-12b · u5-13 · u5-08 · u5-01 · u5-02 · u5-03 · u5-04 + u5-05 · u5-07 |
| `UNITS.json` v1: f0-13 · f0-15 · f1-00 · f1-03 · f2-01 · f3-01…f3-04 · f2-10/f2-11/f3-11/f4-07 · f1-16/f2-08/f3-10 | u2-05 · u1-03 · u0-05 (sin flags) · descartada (D10) · u4-02 · u3-09…u3-12 · descartadas (D4) · u5-08/u5-09/u5-19 |

## 17. Riesgos y decisiones abiertas (cubre R14 · S22)

### 17.1 Riesgos

| Id | Riesgo | Mitigación | Unidad |
|---|---|---|---|
| R-K11 | Los specs del importador no corren completos en CI: las entregas son PR de fase a `develop` (`ci.yml:10-11`, ahí sí corre CI); el carril de regresión se omite con > 25 specs (`ci.yml:209-210`); Karma usa una lista `--include` literal (`ci.yml:687-1065`) | Paso «Importador» + glob en Karma; con las entregas por fase a `develop` (12-dic) CI ya corre en esos PR y no se agrega la rama a `pull_request.branches`. El menú no se publica antes de O5 por la regla de visibilidad (§16.1) | u0-07 |
| R-K12 | `develop` avanza durante las fases y trae una migración posterior a las nuestras | `git merge origin/develop` antes de cada PR y timestamps posteriores a la última de `develop` (§16.1) | padre |
| R-K2 | E1 crece mucho con D9 + D10 + D11 + D19 (72 unidades más la contingencia, ≈ 27.700 líneas) | Olas paralelas por dependencias (18 niveles, camino crítico de 17), handlers de O3 tardío sin frontend (corren desde el nivel 8), superficies disjuntas, verificador solo en alto riesgo | §16 |
| R-K3 | Los caminos síncronos viejos no toman los locks de jobs: `store/bulk-import/*` (Vex), `products-bulk.controller.ts` (`upload`, :65), `inventory-adjustments.controller.ts` (`bulk/upload`, :107), `customers-bulk.controller.ts` (`upload`, :73) y `employees-bulk.controller.ts` (`upload`, `upload/file`, `upload-session`, :48,100,190). Pueden escribir a la vez que una carga del importador | Solo la sonda de movimientos posteriores los cubre (bloquea el deshacer de lo tocado, sin contar lo del propio run); la guarda D7 de u5-12b frena a Vex en esas vías, en las cargas por archivo y en las rutas de lote (`adjustments/batch`, `batch-complete`, `serial-numbers/bulk`, `bank-transactions/import`) cuando llegan con `X-Vendix-Agent`, que `write_endpoint` envía siempre (también al aprobar la tarjeta o un `write_batch`); D12 reduce su uso. Los caminos con cola sí respetan el lock `import:<public_id>` (u2-05) | u2-05, u3-01, u5-12b |
| R-K4 | Citas de D y E tomadas de `develop` local (309 commits atrás) | Cada unidad reverifica sus `archivo:línea` contra la rama (SP19) | todas |
| R-K5 | Migración v2 sobre la F0: algún entorno pudo aplicarla | Comprobar `_prisma_migrations` de cada entorno compartido antes de u1-01; si existe, migración aditiva (K1) | u1-01 |
| R-K6 | No-retención de datos del proveedor de IA: hoy `AIRequestOptions` no tiene campo de proveedor (`ai-provider.interface.ts:43`) y `chat()` de `openai-compatible.provider.ts` no envía `provider` (`:110`); el motor no puede comprobar que el proveedor la cumpla | u1-02 agrega `providerPreferences` solo de servidor (serializado como `provider` solo si viene y la config es OpenRouter, `isOpenRouterConfig()`, `openai-compatible.provider.ts:72`; si no, cuerpo idéntico al de hoy) y u4-02 envía `{ data_collection: 'deny' }` en cada lectura de visión; K (u2-01) lo envía directo a OpenRouter. Si el proveedor configurado no es OpenRouter, la tarjeta no promete no-retención (D14 se cumple pidiéndola, con aviso) | u1-02, u2-01, u4-02 |
| R-K7 | Writers compartidos con la vía vieja reciben parámetros nuevos (`emit_accounting`, `movement_id` de retorno, recibo, ids colaterales, opciones de `importEntries`, `issue_date?` de `createFromEvent`, `resolveVoidPlacement` exportada con `db?`, `adjustmentGateInput` público y `retry_by_requester` en `requestAdjustmentApprovals`) | Solo parámetros opcionales con valor por defecto + caracterización previa de u0-06 (productos servicio y handler, clientes, empleados, ajustes, socios, platos, asientos e `importEntries`) que cada unidad mantiene «sin cambios» (ítem 3); spec de no regresión de Ajustes y del archivo de productos para `retry_by_requester` | u3-02, u3-03, u3-04, u3-05, u3-06, u3-07, u3-10, u3-12 |
| R-K8 | Cambios aditivos en piezas compartidas: `planGate`, `providerPreferences` y `extractWithUsage` del motor y de `ExtractOptions`, cuerpo de `openai-compatible.provider.ts`, `DocumentPagesService` (rangos, coordenadas, techo propio), `ToolExecutionContext` con agente y conversación, encabezado del puente, guarda D7 en `bulk-import.controller.ts`, en los 4 controladores de carga por archivo y en las rutas de lote, `uiBlockOf` y la unión `ui_block.kind` del agente | Aditivos, con spec que fija el comportamiento previo; `planGate` solo para una lista cerrada de apps `import_*`; la guarda solo con `X-Vendix-Agent` y un spec que recorre el catálogo de rutas; u5-13 con verificador | u1-02, u4-00, u5-12a, u5-12b, u5-13 |
| R-K9 | Memoria del worker de prod: `--memory=2560m`, `--memory-swap=3072m` y heap 2048 (`.github/workflows/deploy-backend-ec2.yml:541-546`); el RSS en reposo (~1,6 GiB) es un **supuesto** sin medición citada. Los hilos de parseo xlsx cuentan en el cgroup y un OOM mata el worker entero (jobs viejos, `ai-scan`, crones: D4). Staging ≈ 100 MB por run de 50.000 | Semáforo de 1 parseo xlsx por proceso y `IMPORT_XLSX_MAX_UNCOMPRESSED_BYTES` ≤ heap del hilo / 4 (u0-03, u1-04); u5-15 mide primero el RSS en reposo (`docker stats`, con fecha) y luego un único peor escenario, el mismo de Q24: 1 parseo xlsx de 100.000 × 40 (un archivo de «Dividir») + 6 análisis (3 con IA sobre PDF de 50 MB) + 3 `ai-scan` + 4 cargas, con RSS < 2,2 GiB y sin swap. Si no cabe, contingencia u5-18 según Q24 antes de u5-16. D6 se queda | u0-03, u1-04, u5-15, u5-18 |
| R-K21 | La rama `feat/importador-universal` vive en local entre entregas (36 commits de F0 más los de cada fase): un disco dañado o un borrado accidental pierde lo no entregado | Push de la integración en cada entrega de fase (modelo del 12-dic); entre entregas, `git bundle create ~/.openclaw/backups/importador-<fase>.bundle origin/develop..feat/importador-universal` + `git bundle verify` al integrar cada unidad de riesgo alto | padre |
| R-K10 | Deuda vecina con `RequestContextService.run` en tres procesadores de IA (SP18) | Ticket aparte; el gateway no usa esas piezas | — |
| R-K13 | Starter y planes sin `async_queue` bloquean la IA por plan (`SUBSCRIPTION_005`, `ai-engine.service.ts:3054`), contra D3 | `planGate: 'state_only'` para apps `import_*` (u1-02, con verificador). Opcional, si Rafael lo autoriza: leer en prod `ai_feature_flags->'async_queue'` y `AI_ENTITLEMENTS_MODE` | u1-02 |
| R-K14 | Con el pool agotado, `extractBatches` pierde lo ya leído (`ai-extraction.service.ts:294-358`) | El extractor genérico llama a `extractWithUsage` lote por lote y guarda cada `RawTable` antes del siguiente; un lote que falla por otra causa deja sus páginas `failed_ai` y el bucle sigue (§7.2 E3) | u4-02, u4-05 |
| R-K15 | Lecturas del importador fuera del scope de `StorePrismaService`: dentro de `$transaction` (va al `baseClient`, `base-prisma.service.ts:45-47`), en SQL crudo y en `upsert`/`findFirstOrThrow`/`findUniqueOrThrow`; un `existing_id` de otra tienda podría actualizarse | Helper único `import-tenant-sql` (u0-03) con `store_id` u `organization_id` obligatorio; specs con dos tiendas en resolver (u2-04), fusión (u2-05), barrido (u2-06), sonda (u3-01) y deshacer (u3-13) | u0-03, u2-04, u2-05, u2-06, u3-01, u3-13 |
| R-K16 | `AiTopupService.purchase` (`ai-topup.service.ts:487`) no valida el tope del plan: una tienda con tope 0 podría pagar una recarga que el pool nunca gasta (`ai-pool.service.ts:183-184`) | El importador no ofrece recarga en `ai_unavailable` (u4-05, u5-03); ticket aparte para que `purchase` rechace los planes con tope 0 (dinero, fuera del alcance del importador); sin CTA de plan (D20) | — |
| R-K17 | Un barrido sin contexto de tienda borra el adjunto de Vex en otra tienda o falla en silencio (el worker comparte proceso con `ai-scan`, que deja contexto estático); un borrado ciego destruiría el soporte de un gasto o una OC que usa el mismo adjunto | `withoutScope` con tenant explícito y `runIsolated` por run solo al llamar a un servicio de dominio; `deleteImportedAttachment({ storeId, organizationId, attachmentId, runPublicId })` con cliente global, predicados explícitos y el predicado de vínculo de la purga de conversaciones (SP22) | u2-06 |
| R-K18 | El modal viejo, ante el lock del importador, avisa «Ya hay una carga de … en curso» y luego abre el progreso del último trabajo de ese navegador, aunque haya terminado días antes (`bulk-upload-modal.component.ts:1156-1175`, `bulk-upload-job.service.ts:172-186`): la persona puede creer que su archivo nuevo ya se procesó | El modal no cambia (D11). Mientras el importador tenga el lock del tipo del módulo, la lista muestra la línea «Hay una importación en curso…» de §14.2 (u5-08, §2.2 C5). Cambiar el modal sería una pregunta para Rafael | u5-08 |
| R-K19 | El writer de empleados crea usuarios `active` con la contraseña fija `Vendix2024!` (`employees-bulk.service.ts:950`) y un usuario predecible; llevarlo a 50.000 filas y al chat de Vex multiplica el riesgo | El importador usa `provisioning: 'invite'` (usuario `pending_verification`, contraseña aleatoria no comunicada, correo de restablecimiento; SP31); la vía vieja no cambia (D4, caracterizada en u0-06) y se abre ticket aparte para ella | u0-06, u3-06 |
| R-K20 | El catálogo del puente de Vex expone todas las rutas (`api-catalog.service.ts:191-206`): por `write_endpoint`, un agente podría leer con IA sin tarjeta de costo o deshacer desde el chat | `@AgentImportGuard('importer_only')` en toda ruta mutante de `store/imports/**` que no sea `chat` (§10.3: `ai-read`, `ai-resume`, `reread`, `pages/exclude`, `layout`, `header`, `tables`, `rows`, `split`, deshacer y «Continuar»); la excepción del catálogo queda en los `GET`, `confirm` (con elegibilidad) y `decisions` de bajo impacto; spec de catálogo que falla ante una ruta nueva sin marca | u5-12b |
| R-D1…R-D16 | Ver §9.7 (ventana de snapshot, 5295 vs 3105, doble conteo, numeración, importador viejo simultáneo, datos personales en `before`, gate de ajustes, capas de costo, dependientes entre tablas y unicidad de origen de asientos con su residual `IMPORT_TABLE_SOURCE_ID_RANGE`; se retiraron R-D2, porque el PUC sí tiene índice único (SP15), y R-D5, sobre `void` (K20)) | §9.7 | u3-01…u3-13 |

#### Riesgos de IA, documentos, Vex y UI (parte E)

| Id | Riesgo | Mitigación |
|---|---|---|
| E-R1 | La precisión real de la lectura genérica queda bajo los objetivos en manuscritos y catálogos a dos columnas | Set dorado como puerta (E-06); revisión obligatoria; «Escribir a mano» |
| E-R2 | Las imágenes y PDF escaneados van completos al proveedor de visión (no se pueden enmascarar); el texto libre y las páginas nativas no tabulares también saldrían enteros. Además, las fotos adjuntas a un turno de Vex ya llegan hoy completas al modelo del chat sin pedir no-retención (`ai-chat.service.ts:2580`, `ai-agent.service.ts:2436-2437`), fuera del importador | Imágenes del importador (D14): aviso en la tarjeta y no-retención pedida en cada llamada (R-K6). Texto: enmascarado por valor antes de L/E3 (u2-01, u4-02), con spec de que ningún valor de la fixture sale. Las imágenes del chat de Vex quedan como están (conducta previa al importador; se reconoce en §10.2) |
| E-R3 | Sobregiro del pool por llamadas en vuelo | Concurrencia 1 por run, `check` por lote, tokens reales por lote con `extractWithUsage` (u1-02) y corte al superar `accepted_estimate × 1,2` (el lote 1 usa el estimado por página de §7.3): el sobregiro máximo es un lote por encima de ese tope; luego pide nueva aceptación (§8.4) |
| E-R4 | Estimado de costo errado al principio (sin histórico) | Margen × 1,2 y calibración con los tokens reales por lote de `import_sources.ai_batches` (nunca `ai_engine_logs`, §8.3); con < 5 lotes por modo, respaldo de §7.3 |
| E-R5 | El encabezado `X-Vendix-Agent` toca el puente que usan todas las herramientas de escritura, y la guarda D7 se aplica también en `bulk-import.controller.ts` y en las cargas por archivo | Aditivo; `write_endpoint` lo envía siempre y el contexto de herramienta lleva agente y conversación (fail-closed); test del puente que fija los encabezados actuales y spec por la ruta real de aprobación (u5-12b); la UI no lo envía (D4) |
| E-R6 | Confusión entre las dos vías del módulo (D4, D11) | Dos ítems con nombre distinto («Importar» navega a una pantalla propia; «Carga con plantilla» abre el modal de siempre, que no cambia), aviso «Nuevo» descartable fuera del modal e insignia «Vía» en el historial (u5-08, u5-05) |

Alto riesgo con verificador independiente y RDD: las 34 unidades de §16.2, igual que `UNITS-ODD2.json`. Las demás con un ítem de alto riesgo llevan la justificación escrita en su `risk` (lista de §16.2).

### 17.2 Necesitan respuesta de Rafael (`PREGUNTAS-ICFES.md`)

Numeradas a continuación de Q1–Q22. Q1–Q10 se respondieron como D1–D10 y Q11–Q22 como D11–D20 (8-dic 02:24, aplicadas en todo el plan). Q23, Q24 y Q26 se respondieron el 12-dic (abajo): no queda ninguna abierta de esa serie. R21-1, R21-2 y R21-3 se respondieron el 23-dic; R21-4, R21-5 y R21-6 están sin responder y el plan sigue con las recomendadas (§18.9). **C1 se retiró:** preguntaba cuánto de D10 y D11 entraba en E1, lo que reabría decisiones de Rafael; el plan las cumple completas (§16.5).

| Q | Tema | Respuesta de Rafael | Unidades |
|---|---|---|---|
| Q23 | Los pagos de CxC no generan asiento | **Respondida B** (12-dic 19:31): asiento de pagos de CxC para toda la app en esta entrega | u3-21 nueva; u3-12 sin aviso y dependiente de u3-21 (§6.8) |
| Q24 | Si el parseo xlsx no cabe en la memoria del worker | **Respondida A** (12-dic 19:31, «por ahora, luego escalamos»): lector en streaming, sin tocar infraestructura | u5-18 (contingencia: solo si u5-15 escribe `no_cabe`) |
| Q26 | Balances que superan 9.999.999.999,99 en un asiento | **Respondida A** (12-dic 19:34): se deja el error; ticket aparte para ampliar precisión | ninguna (u3-10 da el error, §6.1) |

**Respondidas (8-dic):** Q11 → D11 (u2-02, u5-01, u5-08, u5-09, u5-19) · Q12 → D12 (u5-14) · Q13 → D13 (u5-12a; difiere de la recomendada C: sobrescribir y crear accesos ya no fuerzan el enlace) · Q14 → D14 (u4-02) · Q15 → D15 (u2-11) · Q16 → D16 (u3-10) · Q17 → D17 (u3-12) · Q19 → D18 (u4-07) · Q21 → D19 (migración desde otros sistemas en E1, en cualquier formato: u1-04, u2-12, u5-03; API y programada fuera, SP27) · Q22 → D20 (mapeo 100 % manual sin IA: u2-02, u2-04, u4-05, u5-02, u5-03). Q25 pasó a C1, que se retiró (D10/D11 completas en E1). No hay Q18 (el runner de specs ya existe: `apps/backend/jest.isolated.config.js`, el que usa CI, `ci.yml:263`; u0-02) ni Q20 (es el supuesto SP22, que aplica D5).

### 17.3 Resueltas con criterio

SP1–SP32 (sección «Supuestos») y K1–K24 («Contradicciones»).

---

## Tasks

Una línea por unidad, generada desde `UNITS-ODD2.json` y el estado del orquestador al 23-dic: 120 unidades, 37 integradas, 76 pendientes y 7 en E2. Ruta: «delegado» = escritor worker vía pipeline (`sopus`); «+ verificador» = además verificador independiente; «manual (padre)» = lo hace el padre.

| Id | Fase | S# | Cubre | Ruta | Estado | Commit |
|---|---|---|---|---|---|---|
| u0-02 | O0 | S22 | R14 | manual (padre) | integrada | — |
| u0-04 | O0 | S11, S12, S13, S14, S15, S16, S17, S18, S19, S22 | R14, D1, D2, D3, D4, D5, D6, D7, D8, D9, D10, D11, D12, D13, D14, D15, D16, D17, D18, D19, D20 | manual (padre) | integrada | — |
| u0-03 | O0 | S4, S8, S11, S13, S14, S15, S16, S17, S18, S19 | D1, D3, D4, D5, D6, D7, D8, D9, D10, R4, R8, D16, D13 | delegado | integrada | 15d688a3d5 |
| u0-05 | O0 | S7, S13 | R7, D4 | delegado | integrada | 31f1dade4a |
| u0-06 | O0 | S4, S13 | D4, R4 | delegado | integrada | b2e2731484 |
| u0-01 | O0 | S7, S12, S20 | D2, R7 | delegado + verificador | integrada | ecefd10288 |
| u0-07 | O0 | S22 | R14 | delegado + verificador | integrada | 1353ddf03e |
| u1-01 | O1 | S5, S8, S11, S12, S14, S15, S18, S19, S20 | D2, D5, D1, D6, D9, D10, R5, R8 | delegado + verificador | integrada | 2e25fbcbfa |
| u1-02 | O1 | S9, S10, S11, S19 | D1, D3, R10, R11, R13, D14 | delegado + verificador | integrada | 7269249c2b |
| u1-04 | O1 | S3, S4, S15, S19, S23 | R3, R4, D6, D10, D19 | delegado | integrada | 21343fc401 |
| u1-03 | O1 | S3, S14, S15, S20 | R3, D5, D6 | delegado | integrada | 0f7a5bd372 |
| u1-05 | O1 | S4, S17 | R4, D8 | delegado | integrada | 93a75513ff |
| u6-00b | B1 | S20, S27 | D21 | delegado + verificador | pendiente | — |
| u3-04 | B1 | S4, S12 | R4, D2 | delegado + verificador | pendiente | — |
| u6-24 | B1 | S4, S24, S27 | D21, R4, D20 | delegado + verificador | pendiente | — |
| u6-00 | B1 | S27 | D21, D6, D20 | delegado + verificador | pendiente | — |
| u6-25 | B1 | S8, S18, S27 | D21, R8, D9 | delegado + verificador | pendiente | — |
| u5-05 | B1 | S2, S12, S13, S14 | D4, D2, R2, D5 | delegado | pendiente | — |
| u5-02a | B1 | S6, S27 | D21, R6 | delegado | pendiente | — |
| u5-08 | B1 | S2, S13 | R2, D4, D11 | delegado | pendiente | — |
| u6-01 | B1 | S14, S20, S25 | D21, D5 | delegado + verificador | pendiente | — |
| u6-21a | B1 | S25, S26 | D21, R6 | delegado + verificador | pendiente | — |
| u6-20 | B1 | S5, S8, S27 | D21, R5, R8 | delegado + verificador | pendiente | — |
| u6-26 | B1 | S6, S12, S27 | D21, R6 | delegado + verificador | pendiente | — |
| u6-21 | B1 | S25, S26 | D21, R6, D15 | delegado + verificador | pendiente | — |
| u2-11 | B1 | S12, S14, S17, S20 | D5, D2, D8, D15 | delegado + verificador | pendiente | — |
| u6-22 | B1 | S8, S18, S27 | D21, D9 | delegado + verificador | pendiente | — |
| u5-03a | B1 | S5, S24, S27 | D21, R5, D20 | delegado | pendiente | — |
| u5-04a | B1 | S5, S6, S26, S27 | D21, R5, R6 | delegado | pendiente | — |
| u6-qa1 | B1 | S26, S27 | D21 | delegado | pendiente | — |
| u2-01 | O2 | S9, S17, S20 | D8, R10, R11 | delegado + verificador | integrada | 698d13ff67 |
| u2-02 | O2 | S1, S4, S8, S9, S10, S11, S2, S24 | R1, R4, R8, R10, R11, R12, R13, D1, D11, D20 | delegado | integrada | 02ad2839e1 |
| u2-03 | O2 | S6, S15, S19, S20 | D6, D10, R6 | delegado + verificador | integrada | 1f2a841463 |
| u2-04 | O2 | S3, S5, S8, S15, S24 | R5, R8, D6, R3, D20 | delegado | integrada | 372fb78234 |
| u2-12 | O2 | S23, S4, S9 | D19, R3, R4, R9, R12 | delegado | integrada | b51b3df509 |
| u2-05 | O2 | S7, S12, S13, S15, S18, S20 | R7, D2, D4, D9, D6 | delegado + verificador | integrada | f073df344f |
| u2-08 | O2 | S5, S6, S16 | R5, R6, D7 | delegado | integrada | 25dc7026a4 |
| u2-07 | O2 | S6, S12, S18 | R6, D2, D9 | delegado | integrada | 51fec7073c |
| u2-06 | O2 | S12, S14, S17, S20 | D5, D2, D8 | delegado + verificador | integrada | 7038192e66 |
| u2-09 | O2 | S6 | R6 | delegado + verificador | integrada | dc0e09368e |
| u3-13 | O2 | S5, S6, S12, S14, S20, S18 | D2, D5, R5, R6, D9 | delegado + verificador | pendiente | — |
| u6-17 | O2 | S5, S8, S12 | D21, D2, R5, R8 | delegado + verificador | pendiente | — |
| u5-06a | O2 | S5, S6, S12 | D2, R5, R6 | delegado | pendiente | — |
| u6-18 | O2 | S5, S8 | D21, R5 | delegado | pendiente | — |
| u6-qa2 | O2 | S5, S12 | D2, D21 | delegado | pendiente | — |
| u3-01 | O3 | S12 | D2 | delegado + verificador | integrada | d1fcf3c0b1 |
| u3-02 | O3 | S12, S18 | D2, D9 | delegado + verificador | integrada | 289ef8bfb8 |
| u3-05 | O3 | S8, S12, S16 | R8, D2, D7, D17 | delegado + verificador | integrada | e242beb85f |
| u3-06 | O3 | S7, S12, S20 | D2, R7 | delegado + verificador | integrada | be7c1e063b |
| u3-07 | O3 | S7, S12 | R7, D2 | delegado | integrada | e783677a96 |
| u3-08 | O3 | S7, S8, S12 | R7, R8, D2 | delegado + verificador | integrada | 03c819a4e0 |
| u3-03 | O3 | S4, S5, S8, S12 | R4, R5, R8, D2 | delegado + verificador | integrada | 832f89781e |
| u3-14 | O3 | S2, S7, S12, S13, S19 | R7, D2, D4, D10, D11 | delegado + verificador | integrada | 76faa66b99 |
| u3-15 | O3 | S2, S7, S12, S13, S19 | R7, D2, D4, D10, D11 | delegado + verificador | integrada | 3066425b8f |
| u3-16 | O3 | S7, S8, S2, S19 | R7, R8, D10, D11 | delegado | integrada | d6b2a7cb03 |
| u3-21 | O3 | S12, S18 | Q23, D9, D2 | delegado + dos revisores ciegos + verificador | pendiente | — |
| u3-hold-perla | O3 | — | — | manual (padre) | pendiente | — |
| u3-hold-apertura | O3 | — | — | manual (padre) | aprobado 2026-12-23 | — |
| u3-hold-mapeos | O3 | — | — | manual (padre) | pendiente | — |
| u3-09 | O3 | S4, S8, S18, S12 | D9, R4, R8, D2 | delegado + verificador | pendiente | — |
| u3-22 | O3 | S7, S12 | D21, R7, D2 | delegado | pendiente | — |
| u3-17 | O3 | S7, S12, S2, S19 | R7, D2, D10, D11 | delegado + verificador | pendiente | — |
| u3-18 | O3 | S7, S12, S2, S19 | R7, D2, D10, D11 | delegado + verificador | pendiente | — |
| u3-20 | O3 | S7, S2, S19 | R7, D4, D10, D11 | delegado | pendiente | — |
| u3-19 | O3 | S7, S12, S2, S19 | R7, D2, D10, D11 | delegado + verificador | pendiente | — |
| u3-10 | O3 | S8, S12, S18 | D9, R8, D2, D16 | delegado + verificador | pendiente | — |
| u3-11 | O3 | S8, S13, S18, S12 | D9, R8, D4, D2 | delegado + verificador | pendiente | — |
| u3-12 | O3 | S12, S18 | D9, D2, D17 | delegado + verificador | pendiente | — |
| u4-00 | O4 | S19, S15 | D10, D6 | delegado | integrada | 7ddecfa1b6 |
| u4-01 | O4 | S9, S19, S24 | D10, R12, D20, D18 | delegado | integrada | f0e8bc19f4 |
| u4-02 | O4 | S3, S4, S11, S17, S19, S20 | D10, R3, R4, D1, D8, D14 | delegado + verificador | integrada | 84807b38d7 |
| u4-04 | O4 | S6, S10, S11 | D1, D3, R13, R6 | delegado | integrada | 71d079db92 |
| u4-03 | O4 | S5, S19 | D10, R5 | delegado | pendiente | — |
| u4-07 | O4 | S7, S8, S12, S19 | R7, R8, D10, D2, D18 | delegado + verificador | pendiente | — |
| u4-05 | O4 | S6, S11 | D1, R6, D20 | delegado + verificador | pendiente | — |
| u4-06 | O4 | S11, S19 | D10, D1 | delegado | pendiente | — |
| u5-01 | O5 | S2, S3, S11, S19 | R3, R2, D1, D10, D11 | delegado | integrada | 3e1465d3c0 |
| u5-07 | O5 | S11 | D1, D3 | delegado | pendiente | — |
| u5-20 | O5 | S2, S7, S19, S13 | R7, D10, D11, D4 | delegado | pendiente | — |
| u5-10 | O5 | S13 | D4 | delegado | pendiente | — |
| u5-11 | O5 | S2, S11, S16 | R2, D7, D1 | delegado | pendiente | — |
| u5-02 | O5 | S6, S11, S24, S19 | R6, D1, D20, D14 | delegado | pendiente | — |
| u5-19 | O5 | S2, S7, S19 | R2, R7, D4, D10, D11 | delegado | pendiente | — |
| u5-14 | O5 | S2, S13, S16 | R2, D4, D7, D12 | delegado + verificador | pendiente | — |
| u5-15 | O5 | S1, S15 | D6, R9 | delegado | pendiente | — |
| u5-09 | O5 | S2, S7, S18 | R2, D9, R7, D10, D11 | delegado | pendiente | — |
| u2-10 | O5 | S8, S14, S15 | D6, R8, D5 | delegado | pendiente | — |
| u5-18 | O5 | S15 | D6, R9 | delegado + verificador | pendiente | — |
| u5-12a | O5 | S2, S16, S20 | D7, R2, D13 | delegado + verificador | pendiente | — |
| u5-12b | O5 | S2, S16, S20 | D7, R2, D13 | delegado + verificador | pendiente | — |
| u6-23 | O5 | S14, S19, S25 | D21, D10 | delegado + verificador | pendiente | — |
| u5-03 | O5 | S1, S4, S5, S8, S19, S24, S23, S18 | R1, R5, R8, D10, R4, D20, D19, D16, D17, D18 | delegado | pendiente | — |
| u5-04 | O5 | S5, S6, S12, S16 | R6, D2, D7, R5, D15 | delegado | pendiente | — |
| u5-13 | O5 | S2, S16 | D7, R2 | delegado + verificador | pendiente | — |
| u5-06 | O5 | S5, S6, S12 | D2, R5, R6 | delegado | pendiente | — |
| u5-17 | O5 | S4, S5, S8, S12, S18, S19 | R4, R5, R8, D2, D9, D10 | delegado | pendiente | — |
| u5-16 | O5 | S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S13, S14, S15, S16, S17, S18, S19, S20, S23, S24 | R1, R2, R3, R4, R5, R6, R7, R8, R9, D1, D2, D3, D4, D5, D6, D7, D8, D9, D10, R10, R11, R12, R13, D11, D12, D13, D14, D15, D16, D17, D18, D19, D20 | manual (padre) | pendiente | — |
| u6-hold-perla | O6 | — | — | manual (padre) | pendiente | — |
| u6-01b | O6 | S4, S8, S25 | D21 | delegado + verificador | pendiente | — |
| u6-02 | O6 | S25 | D21 | delegado + verificador | pendiente | — |
| u6-09 | O6 | S12, S18 | D21 | delegado + verificador | pendiente | — |
| u6-03 | O6 | S25 | D21 | delegado + verificador | pendiente | — |
| u6-04 | O6 | S25, S20 | D21 | delegado + verificador | pendiente | — |
| u6-10 | O6 | S12, S18 | D21 | delegado + verificador | pendiente | — |
| u6-11 | O6 | S8, S12 | D21 | delegado + verificador | pendiente | — |
| u6-05 | O6 | S25 | D21 | delegado | pendiente | — |
| u6-06 | O6 | S25 | D21 | delegado + verificador | pendiente | — |
| u6-07 | O6 | S4, S8, S12 | D21 | delegado + verificador | pendiente | — |
| u6-08 | O6 | S8, S12, S25 | D21 | delegado + verificador | pendiente | — |
| u6-16 | O6 | S25 | D21 | delegado + verificador | pendiente | — |
| u6-12 | O6 | S15, S18, S25 | D21, D6 | delegado + verificador | pendiente | — |
| u6-14 | O6 | S20, S25 | D21 | delegado + verificador | pendiente | — |
| u6-13 | O6 | S26 | D21 | delegado + verificador | pendiente | — |
| u6-15 | O6 | S25, S26 | D21 | delegado | pendiente | — |
| e2-07 | E2 | S4 | R4 | delegado | pendiente | — |
| e2-09 | E2 | S1, S15 | D6, R9 | delegado | pendiente | — |
| e2-11 | E2 | S2, S16 | R2, D7 | delegado | pendiente | — |
| e2-12 | E2 | S25 | D21 | delegado | pendiente | — |
| e2-13 | E2 | S25 | D21 | delegado | pendiente | — |
| e2-14 | E2 | S25 | D21 | delegado | pendiente | — |
| e2-15 | E2 | S25 | D21 | delegado | pendiente | — |

## Log

- **L1 (2026-12-03/04, pedido de Rafael, textual):** ver R1–R9 en «Lo que pidió Rafael» (L1 del ODD v1).
- **L2 (2026-12-03, corrección de Rafael sobre clasificadores):** ver R10–R13.
- **L3 (2026-12-04 → 06):** ODD v1 aprobado tras revisión (93/100) y debate. Respuestas recomendadas tomadas como provisionales.
- **L4 (2026-12-07):** desarrollo F0 con las respuestas **recomendadas**: rama local `feat/importador-universal` (36 commits, 11 unidades integradas, ≥ 86 en revisión ciega), 4 worktrees a medias; orquestador detenido.
- **L5 (2026-12-07, Rafael):** respuestas reales D1–D10 (ver tabla inicial). D4 textual: «Los importadores viejos que hacen la función de carga masiva desde sus respectivos módulos quedan activas de igual forma para ser usados».
- **L6 (2026-12-07 23:47, Rafael):** «Hay que hacer un plan ODD que abarque todo con detalle» (R14). 23:53: «hazlo usando agentes paralelos, a tope».
- **L7 (2026-12-08):** cinco partes en paralelo (A inventario y convivencia, B evaluación F0, C arquitectura/datos/seguridad/límites/progreso, D módulos/contabilidad/deshacer, E PDF/fotos/IA/Vex/UI) consolidadas en este documento.
- **L8 (2026-12-08 02:24, Rafael):** respuestas a Q11–Q22 → D11–D20 (tabla inicial). Cambian el diseño D11 («Importar» lleva al módulo de Importación Inteligente, contexto como pista, multi-entidad), D13 (alto impacto para Vex = solo stock y contabilidad), D19 (migración desde otros sistemas en E1) y D20 (mapeo 100 % manual sin IA); las demás confirman la recomendada.
- **L9 (2026-12-08, revisiones ciegas r1–r8):** 71 → 76 → 75 → 86 → 90 → 90 → 90 → 91, ninguna pasa el gate (≥ 95 sin P0/P1). Cada ronda se corrigió en paralelo por secciones con una pasada de coherencia; el detalle por hallazgo está en `fix/r1/` … `fix/r8/` (`F*-cambios.md`, `F5-coherencia.md`).
- **L10 (2026-12-08, revisión ciega r9, `REVIEW-r9.md`):** 86/100, 0 P0, 19 P1 y 43 P2 (NO PASA). El P1 de fondo: C1 volvía a preguntar D10 y D11 y dejaba siete módulos sin «Importar» ni PDF/fotos en E1.
- **L11 (2026-12-08, corrección r9 de cabecera, §15–§17, Tasks, Cambios, Matriz, `UNITS-ODD2.json` y `PREGUNTAS-ICFES.md`):** los destinos de E2 suben a O3 (u3-16 a u3-20) y sus botones a u5-19; u3-14/u3-15 sin frontend ni bloqueo; C1 retirada (reabría D10/D11); u5-12 partida en u5-12a/u5-12b con `importer_only` y las rutas que faltaban; «Dividir» ejecutable desde `uploaded`; stock, categorías y variantes de productos dentro del run; compuerta contable que no bloquea un PUC que llega en el mismo run; sin tarjeta «Usar 220505»; `import_needs_review`; accesos de empleados con invitación (SP31); gastos por enlace como SP30. Resultado: 75 unidades (72 en E1, 3 en E2), 35 con verificador, 0 choques de `files`, grafo acíclico de 18 niveles (287 aristas); §16.4, Tasks y la matriz se generan del JSON. Detalle en `fix/r9/F1-cambios.md`.
- **L12 (2026-12-08, pasada de coherencia r9):** ids e2-03/04/05/06/10 → u3-16 a u3-20 en §2, §5 y §14, con los botones en u5-19; SP30 vuelve a D13 literal (gastos en el chat) y SP33 nuevo (Ajustes de organización desde ORG_ADMIN); guarda y marcas de `store/imports/**` en u5-12a (deps u4-06, u3-13, u2-10; 288 aristas); `ai_pause_seq`, `pending_verification`, «Mejorar con IA», `importer_action` y `unsupported` unificados; sin ids de hallazgos en el cuerpo. JSON válido, acíclico, 0 choques de `files`; matriz = `covers`.
- **L13 (2026-12-08, revisión ciega r10, `REVIEW-r10.md`):** 84/100 (88 sin el tope por P0), 1 P0, 11 P1 y 43 P2 (NO PASA). P0: deshacer una variante de un producto ajeno borraba en cascada líneas de OC, traslados, devoluciones y capas de costo.
- **L14 (2026-12-08, corrección r10 de cabecera, §15–§17, Tasks, Cambios, Matriz, `UNITS-ODD2.json` y `PREGUNTAS-ICFES.md`):** sonda de variantes sobre todas las referencias de `product_variants` y compensación a 0 en vez de borrar; ajustes de organización con tenencia, writer, locks por tienda y permiso propios; u3-16/u3-17/u3-18/u3-20 reescritas con writer, deshacer y criterios reales, y u5-20 nueva (receptor de POP y Remisiones); harness de dos tiendas en u3-01; registradores en BulkImportModule o ImportsModule según envuelvan un handler viejo; análisis idempotente y caché de mapeo por HMAC de encabezado; naturaleza del PUC por plantilla y padre; pregunta `format` de K (D19); `provider_note` en la relectura; chip de IA con `app-modal`; tarjetas de guardado inmediato con botones `aria-pressed`; unidades de UI apuntan a §14 en vez de copiarla. Resultado: 76 unidades (73 en E1, 3 en E2), 34 con verificador, 0 choques de `files`, grafo acíclico de 18 niveles (294 aristas). Detalle en `fix/r10/F1-cambios.md`.
- **L15 (2026-12-08, pasada de coherencia r10):** D11–D20 verificadas en todo el plan; contratos unificados entre secciones y UNITS (`ai-read`/`at_reset`, `pages/reread` con `selector`, `rows/bulk`, `failure_code`, `chosen_by`/`suggested_by`, `handed_off`), receptor de POP/Remisiones en u5-20 con la primaria en u5-03, conteo de referencias de variantes corregido a 28 modelos, peor escenario de memoria único y registradores de u3-04/u3-05/u3-08 en §16.3. UNITS: 76 unidades, 294 aristas, acíclico, 18 niveles, 0 choques de archivos.
- **L16:** revisión r11 (≥ 95 sin P0/P1) y aprobación de Rafael del plan (revisión 91, 12-dic 19:34).
- **L17 (2026-12-12, respuestas de Rafael vía Aurora, textuales):** «Q23 → **B**: agregar en esta entrega el asiento de pagos de CxC para toda la app (cambia cómo se contabilizan los pagos de hoy)» (19:31) · «Q24 → **A** "por ahora, luego escalamos": lector de Excel por partes (streaming), sin tocar infraestructura» (19:31) · «Q26 → **A**: dejar el error «El balance supera el máximo de un asiento» en la 1ª entrega y abrir ticket para ampliar precisión de asientos» (19:34). Modelo de entrega (19:34, `DECISIONES.md`): push y squash a `develop` por fases O0…O5, `main` nunca, nada visible hasta O5. Aplicado: §6.8 nueva y u3-21 (ola 0, espera el PR #1836 de Perla); u3-12 sin aviso de cobros y dependiente de u3-21; u3-10 tras u3-21 y #1836; u5-18 con A fija (sin deploy); u0-07 sin `pull_request.branches`; SP2 y §16.1 con el modelo y la regla de visibilidad; coordinación con Perla en el `scope` de u3-02, u3-09, u3-10, u3-11, u3-12 y u3-21. Pendiente de decidir: quién revierte en O0 el menú y la ruta de F0 (V1) y si se hace backfill de abonos viejos (B1), ambos en `Q23-RESULT.md`. Próximo paso: u0-02, u0-04 (Sol) y la fase O0.
- **L18 (2026-12-15, Rafael, textual):** 17:01 «Si yo me refiero a eso a que si el sistema anterior me da todos los datos de mi empresa importador ya sea en excel u otro formato pasarlo todo completo aunque sea solo para lectura...» · 17:02 «pero todo es todo.. hasta asientos». → D21, §18 y S25 a S27.
- **L19 (2026-12-23, Rafael vía Aurora):** 16:50 reanuda «hasta terminarlo al 100% con una calificación de 90 puntos porque necesitamos tenerlo cuanto antes para sacarlo a producción antes de nuevo año». R21-1 = A y R21-2 = A. 16:55, sobre R21-3: «Lo del importador crea nuevos productos y muestra los repetidos, pero hay que tener en cuenta que lo ideal sería poder detectar los repetidos y poderlos ya sea editar o reemplazar o algo así.» → B1 crea y muestra; O2 deja elegir, con deshacer.
- **L20 (2026-12-23, corrección de la revisión D21 r1, 56/100, 1 P0, 18 P1, 10 P2):** permisos con migración (u6-00b); compuerta única en el contrato y tope temporal de 10.000 filas (u6-00); original copiado al confirmar y borrable por el dueño (u6-01); repetidos (u6-20); resultado por fila y recuento permanentes (u6-21); asiento del stock a la vista (u6-22); O2 con u3-13, u6-17, u5-06a, u6-18 y u6-qa2; en O6, contrato único (u6-01b), relleno del archivo (u6-16) y freno de Perla (u6-hold-perla). §16.1 reescrita con lo que enciende cada fase; Tasks, §16.4 y la matriz regeneradas del JSON.
- **L21 (2026-12-23, corrección de la revisión D21 r2, 82/100, 0 P0, 3 P1, 8 P2):** recuento con definición única, hojas ocultas incluidas (u6-21, ahora L); SKU y código tomados del código de barras y del NIT (R21-4 = A, supuesto sin respuesta de Rafael); filas leídas de PDF y fotos conservadas (u6-23, nueva, O5); «Dividir» (u2-10) pasa a O5; llaves contables con los nombres del contrato, sin traslado del resultado del ejercicio; clientes de otra tienda sin datos a la vista.
- **L22 (2026-12-23, corrección de la revisión D21 r3, 76/100, 0 P0, 5 P1, 5 P2):** «Guardar archivo» cuando no hay nada nuevo que cargar y tope de 10.000 contado después de clasificar (u6-00, u6-01, u6-21); el reintento hereda el original del padre (u6-01); marca de página y adopción tras una caída (u6-20); el gerente conserva `use`, `read` y `revert` (u6-00b); los asientos históricos nunca pierden líneas y el asiento inicial se revierte, con freno `u3-hold-apertura`; borrado real de la tienda, permiso de nómina al descargar y §6.2 y §16.3 alineadas con el contrato §4b.
- **L23 (2026-12-23, corrección de la revisión D21 r4, 58/100, 2 P0, 2 P1, 3 P2):** el análisis se conecta de verdad (u6-24, nueva) y la carga crea categorías y marcas y mete el inventario (u6-25, nueva); la carga interrumpida sale de u6-20 a u6-26; la columna «Proveedor» de Productos no crea proveedores (R21-5 = A, supuesto sin respuesta de Rafael); el recuento solo cuenta filas físicas y muestra aparte lo creado sin inventario; descartadas con pie y sin títulos; una hoja oculta de nómina exige su permiso al descargar.
- **L24 (2026-12-23, corrección de la revisión D21 r5, 74/100, 1 P0, 3 P1, 7 P2; cierre 1):** clientes, proveedores y socios pasan al contrato que el runner acepta (u3-04, ahora L y alto); platos, recetas, servicios y estaciones, en u3-22 (nueva, O3); el stock inicial hace un asiento por producto y así se dice; clientes homónimos sin llave (R21-6 = A, supuesto sin respuesta de Rafael); el recuento se parte en u6-21a (lectura) y u6-21 (resultado); topes de 20 hojas y 200 columnas declarados; reversión por páginas de los asientos iniciales, pendiente de Perla. Los 11 hallazgos se comprobaron en el código; en H6 el texto dice «Carga Masiva», el nombre que tiene ese botón en B1 (`adjustment-list.component.ts:83`).
- **L25 (2026-12-23, respuesta de Perla a `u3-hold-apertura`):** idea aprobada con cambios, copiados en §6.5.1 y §18.6.1. u3-11 pasa a L (reverso y restablecimiento de cargas iniciales, función de cadena, conciliación de inventario); u3-10 suma el grupo `opening_equity` y su migración; u3-12 depende de u3-11; freno nuevo `u3-hold-mapeos`.

## Cambios ODD v1 → v2

| Tema | ODD v1 (respuestas recomendadas) | ODD v2 (respuestas reales) | Motivo | Dónde |
|---|---|---|---|---|
| Pagos de CxC (Q23 = B) | Sin asiento; v2 inicial: aviso en la vista previa | Asiento DR caja/banco / CR `payment.received.accounts_receivable` para todo abono registrado en Cartera, en toda la app | Q23 B (12-dic) | §6.8, u3-21, u3-12 |
| Entrega | Cadena de PR sobre la rama, sin push hasta que Rafael lo pida | Un PR por fase a `develop` con squash; cada fase enciende lo suyo, desde B1 | Rafael, 12-dic y 23-dic | SP2, §16.1, §18 |
| Importadores viejos | Matriz de **apagado** con flags `imports.legacy_<tipo>` y retiro por fases | Matriz de **convivencia**: siguen activos, comparten writer, locks y cuota; «Importar» lleva al módulo de Importación Inteligente (pantalla propia, contexto como pista) y la vieja sigue al lado como «Carga con plantilla» | D4, D11 | §2, K3, K4, K7 |
| R7 «alcance global» | Un solo importador; los demás se apagan | Lo actual también por el importador; lo futuro solo por él (guardarraíl) | D4 | S7, SP1, u0-05 |
| Cobro del clasificador | Lo paga Vendix con tope diario | Clasificador y LLM descuentan del pool de la tienda | D1 | §8, u1-02 |
| Capacidades por plan | PDF/fotos e IA solo en planes con IA | Todos los planes; límite = cuota; `planGate: 'state_only'` para las apps `import_*` (el gate de plan del motor bloqueaba a Starter) | D3 | §8.1, u1-02 |
| Archivo original | 30 días con re-descarga | Se conserva mientras exista la tienda; descarga con permiso y borrado por el dueño. La copia de trabajo se borra al terminar y a las 72 h | D21 sobre D5 | §18.2, §11.3, u6-01 |
| Retención | Staging y antes/después 30 días | A los 7 días solo queda el rastro sin datos personales (qué registro, cuándo, quién, archivo nombre + huella, conteos); se borran filas, antes/después, `classifier_payload` y `document_header` | D15 | §4.4, §11.3, u2-11 |
| Base del deshacer | `before` + `after_hash`; archivo como respaldo | `import_run_items` (fila normalizada, antes/después 7 días) + `import_run_effects` + `import_reverts` | D2 + D5 | §4.6, §9 |
| Deshacer de stock y asientos | Fuera de F1; ajuste guiado a mano | Compensación con `createAdjustmentInTransaction` (`manual_correction`, `import_revert`) sin evento + reversión del asiento original con un adaptador sobre `voidEntryWithReversal` (misma fecha y terceros); asientos históricos deshacibles por asiento | D2 | §9.4, §6.6, u3-02, u3-05, u3-11 |
| Contabilidad | F3 | Primera entrega: PUC, saldos iniciales, asientos, CxC/CxP de apertura, doble conteo; un solo writer de asientos (`importEntries` con opciones) y una sola llave nueva, `opening_balance.equity` | D9 | §5.3.4, §6, u3-09…u3-12 |
| PDF y fotos | F1 solo clientes, socios y conteo; genérico en F2 | Lector genérico para todos los módulos en E1 (gastos, extractos, POP, seriales, habitaciones, organización y segmentos CRM incluidos, u3-14 a u3-20), con tabla cruda y encabezado de PDF con texto sin IA (u4-01), con tablas deterministas de PDF y validación, compras desde factura incluida (u4-07); la IA solo lee tras la aceptación de la persona (`ai_consent`), con tokens reales por lote (`extractWithUsage`) y no-retención pedida en cada llamada (D14) | D10, D1, D14 | §7, §8, u4-01…u4-07 |
| Enmascarado | Documentos, correos, teléfonos | + nombres de personas; prueba de fuego; columnas personales fuera del LLM tabular | D8 | §3.4, u2-01 |
| Vex | `import_*` + deep link; regla por recomendación | Regla D7 en el servidor y fail-closed (`X-Vendix-Agent` siempre en `write_endpoint`, contexto de herramienta con agente y conversación, también al aprobar la tarjeta, en cargas por archivo y en rutas de lote), alto impacto = solo stock y contabilidad (flag `vex_handoff`, K23; gastos en el chat, SP30), rutas de IA, layout y deshacer solo desde el Importador (`importer_only`), toda lectura con IA se acepta en el Importador (Vex muestra el enlace con el estimado), bloque de enlace persistente, herramientas viejas solo de respaldo | D7, D12, D13 | §10, SP25, SP29, SP30, u5-11…u5-14 |
| Límite de filas | 50.000 provisional | 50.000 firme, con 10.000 temporales hasta la medición u5-15, y plan de crecimiento en 7 pasos | D6 | §12 |
| Concurrencia | Una cola de análisis (3 global); carga en `bulk-upload-jobs` | Carriles rápido e IA + cola propia `import-apply` (no satura la cola de los viejos) | D4, D6, D10 | §3.2 |
| Fases | F0–F4 | O0, O1, B1 y O2 a O6 (120 unidades con E2); cada fase enciende lo suyo; adaptadores aceptados sobre su contrato y prueba por destino (u5-17) | D9 + D10 + D11 + D21 + R14 | §16, §18 |
| Runner, CI y orquestador | Runner propio por definir; pipeline leía `UNITS.json` | Runner `jest.isolated.config.js` de CI (u0-02); paso «Importador» en CI para los PR de entrega a `develop` (u0-07); `pipeline.py` con siete cambios, incluidas las unidades bloqueadas que esperan y la regla de contingencia u5-15 → u5-18 (u0-04) | R14 | §15, §16.2, u0-02, u0-04, u0-07 |
| F4 v1: API pública e importación programada | En el plan (F4) | Fuera de E1 y E2 (SP27): D19 trae la migración desde otros sistemas por archivo y no las exige | D19 | §16.5 |
| Inventario | Inventario del 4-dic (base `db7632dad`) | 40 puntos de entrada (base `13e1ef800`): nuevos asientos/saldos por Vex (FV8), segmentos CRM, mesas en lote | Código nuevo en develop | §2.1 |
| Código ya hecho | No existía | Evaluado: conservar 2, ajustar 9, no construido 2, reemplazar el ODD v1, rescatar 4 worktrees, descartar flags/apagados | R14 | §15 |
| Migración desde otros sistemas | Catálogo curado de exportes en una fase posterior | Primera entrega: perfiles versionados de Siigo, Alegra, World Office, Loggro y otros en el nivel R, con normalización sin IA (u2-12) | D19 | S23, §3.3 |
| Sin IA | Degradación a «Elige tú» | 100 % usable sin IA en archivos estructurados: mapeo manual de módulo, columnas, relaciones y tipo de movimiento | D20 | S24, §3.3, §14.3, u2-04, u5-03 |
| Saldos y cartera | Por decidir (Q16, Q17) | Descuadre rechazado con línea de cuadre opcional a «Apertura: patrimonio» (370505, `opening_plug`); tarjeta de doble conteo por subárbol (la cuenta previa no hoja se atribuye a la hoja del archivo); cartera con `source_type` propio (K24) y una sola cuenta para apertura, pago y castigo (SP23); OC desde factura en borrador | D16, D17, D18 | §6.3, §6.4, §5.3.3 |
| Preguntas | Q1–Q10 | Respondidas D1–D10 y, en este plan, Q11–Q22 (D11–D20) y Q23 (B), Q24 (A) y Q26 (A) el 12-dic; ninguna abierta; C1 retirada (D10/D11 completas en E1) (sin Q18: el runner existe; sin Q20: es SP22) | — | §17.2 |
| Accesos de empleados | Contraseña fija del writer viejo | El importador invita: usuario `pending_verification`, contraseña aleatoria no comunicada y correo de restablecimiento; la vía vieja no cambia y va a ticket aparte | D13 + seguridad | SP31, R-K19, u3-06 |

### Corrección r10

- **Deshacer sin destruir:** una variante agregada a un producto ajeno se borra solo si no tiene stock ni ninguna fila en las tablas que la referencian (`VARIANT_REFERENCING_TABLES`: 28 modelos, la tabla implícita de proveedores y 2 columnas sin relación; spec de deriva contra `pg_constraint`); si el run le cargó stock, queda en 0 y bloqueada (u3-01, u3-03).
- **Destinos de O3 con contrato real:** ajustes de organización escriben por la tienda de cada bodega con locks en cada tienda (u3-19, u2-05); POP y Remisiones entregan sus líneas al asistente sin escribir (u3-16 + u5-20); el XML UBL pasa a Documentos recibidos sin escrituras del importador (u3-18); seriales, imágenes ZIP, habitaciones y segmentos con su writer y su deshacer (u3-17, u3-18, u3-20).
- **Núcleo:** análisis idempotente por fuente; caché de mapeo por HMAC de cada encabezado (acierta con columnas permutadas); pregunta `format` de K para el formateo asistido por IA de D19; relectura en lote con su nota de privacidad.
- **UI:** chip de IA con `app-modal`; tarjetas de guardado inmediato con botones `aria-pressed`; unidades de UI que remiten a §14 en lugar de copiarla.
- **Pasada de coherencia:** un solo contrato por pieza en todas las secciones y en UNITS: `ai-read` con `at_reset`; relectura solo por `POST …/pages/reread` con `selector`; `PATCH …/rows/bulk`; `failure_code` de §3.5 también en §14.9; `chosen_by` (`user`/`suggested`) separado de `suggested_by`; POP y Remisiones con `document-lines` + `handed-off` (`close_reason = 'handed_off'`), primaria en u5-03 y receptor u5-20; «Leer de todos modos» retirado (las tablas diferidas solo ofrecen «Carga con plantilla»); variantes: 28 modelos (no 26 ni 30); peor escenario de memoria único en §12.2; registradores de u3-04, u3-05 y u3-08 ubicados en §16.3.

Las correcciones de cada revisión ciega (r1–r10) y su detalle por hallazgo están en `fix/r<n>/F*-cambios.md` y `fix/r<n>/F5-coherencia.md`; el Log resume cada ronda.

---

## 18. Todo lo del sistema anterior entra (D21): entrega básica, repetidos y archivo histórico

Vigente desde el 23-dic con R21-1 = A, R21-2 = A y R21-3 = C (§18.9). Manda sobre lo que otra sección diga distinto.

### 18.1 Qué promete, qué no y cómo se cuenta
- **Promete:** cada fila y cada columna que traiga la exportación queda en un módulo de Vendix, en el archivo histórico de solo consulta, o en ambos. Nada se descarta en silencio.
- **No promete:** lo que el otro sistema no exporte, contraseñas (cada usuario crea la suya) ni volver a emitir facturas electrónicas ya emitidas. Tampoco abre ni guarda copias de seguridad o bases de datos (`.bak`, `.sql`, `.dbf`, `.mdb`): se rechazan al subir y se pide exportarlas a Excel o CSV. Hasta O6 siguen dos topes: un libro con más de 20 hojas, ocultas incluidas, se rechaza y se pide dividirlo en varios archivos; de una hoja con más de 200 columnas se leen las primeras 200, con aviso, y las demás quedan en el original guardado. u6-02 y u6-12 los quitan para el archivo histórico.

**Recuento (S26a), definición única.** Recibidas = por cada tabla, todas las filas después del encabezado, desde la primera hasta la última que tenga algún valor. Cuentan las vacías intermedias, los totales, los encabezados repetidos y los pies. No cuentan el encabezado, los títulos que lo preceden ni las vacías del final. Las hojas ocultas también son tablas. Solo cuentan filas físicas del archivo: el inventario que sale de la columna «Cantidad» no suma, así que 412 productos con cantidad son 412 recibidas. En PDF, fotos y texto libre, recibidas = filas leídas (u6-23). Cada fila tiene un solo resultado y la suma siempre da las recibidas:

| Resultado | Cuándo |
|---|---|
| `created` · `updated` · `unchanged` | Se creó, también lo adoptado al continuar una carga interrumpida (§13.4) · se actualizó o reemplazó (desde O2) · ya estaba igual |
| `existing` | Repetido, o posible repetido, que se dejó como está. También la fila de una hoja de existencias cuyo producto ya estaba cargado, con el código `stock_of_existing` (hasta O2) |
| `excluded` | La persona la excluyó, o la dejó por fuera al resolver códigos repetidos dentro del archivo («Quedarme con la última») |
| `error` | No se pudo cargar; lleva su motivo: la columna, lo que dice la celda y qué hacer (u5-54). Si quien guarda la rechazó con un código general, se muestra su mensaje cuando está escrito para la persona; un texto interno nunca. El valor se lee del borrador al pedirlo, solo para quien puede leer ese módulo, y nunca se guarda con el resultado; borrado el borrador (D15) queda el texto del código con qué hacer |
| `pending` | Falta por cargar en una carga parcial |
| `out_of_scope` | Todas las filas de una tabla que todavía no se carga (B1), que queda en solo consulta (O6) o que está en una hoja oculta |
| `discarded` | Fila vacía intermedia, de totales, pie o encabezado repetido |

**Producto creado sin su inventario.** El resultado de una fila es el de su registro principal. Si el producto se creó y su inventario no, sigue en `created` con el código `stock_not_loaded` y su motivo, también cuando una celda trae varias variantes («S;M;L») y no se sabe de cuál es la cantidad; el resumen lo dice aparte, sin sumarlo («367 creados · 2 sin inventario»), y la fila sale en la descarga de lo no cargado. Si el motivo es solo de tiempo (la página se quedó sin tiempo o el producto estaba ocupado), la carga lo intenta otra vez por su cuenta apenas guarda la página, sin duplicar existencias; el aviso queda únicamente en lo que aun así no entró (u5-37). Si la carga se corta en el medio, «Continuar» lo retoma (u5-32). Excepción: un conteo de un producto que ya existía no entra si el producto tuvo movimientos después de guardar su página, o si no se sabe con cuántas unidades se aprobó; conserva la existencia que tenía y el aviso dice que hay que volver a contarlo (u5-40). Tampoco entra, al continuar, el inventario inicial de un producto que se movió después de guardar su página por algo que no fue esta importación. Si al cortarse no se había cargado nada, la importación vuelve a «Lista» y la siguiente carga empieza desde la primera fila: lo que la persona excluyó en Revisar no entra y lo que corrigió sí, y el inventario pendiente que nadie tocó se retoma con las mismas reglas. La fila que solo trae cantidad y no se contó queda en `unchanged` con `stock_not_loaded`: el resultado dice su motivo y sale en la descarga.

El análisis guarda por tabla las recibidas y qué filas se descartaron (`row_ledger`, u6-21a); al cargar se guardan el recuento y el resultado por fila (u6-21). Todo sin datos personales y sin purga. En un reintento de filas con error, las recibidas son las filas reintentadas; el padre conserva su recuento, los dos se enlazan y nunca se suman. **S26b** compara los totales con el sistema anterior y llega en O6 (u6-13).

### 18.2 Conservar el original y archivo histórico
| Tema | Regla |
|---|---|
| Desde B1 | Se guarda el archivo original completo y el resultado de cada fila |
| Desde O6 | Además, cada tabla queda consultable fila por fila con todas sus columnas, también lo que sí se cargó. Las importaciones hechas entre B1 y O6 se completan solas desde su original (u6-16) |
| Cuándo se guarda | **Al confirmar, antes de cargar.** Si no se puede guardar, no se carga nada. Lo que se cancela, vence o falla sin confirmar no deja copia; tampoco lo que se detiene antes de la primera fila. Una carga que no escribió nada por una falla sí la conserva |
| Archivo sin nada nuevo que cargar | Se puede guardar igual desde B1, con «Guardar archivo»: todo fuera de alcance, repetido, excluido o con error. Copia el original, escribe el resultado por fila y termina en `completed` con 0 creados (u6-00, u6-01, u6-21) |
| Reintento de filas con error | El run hijo usa la copia del padre, sin guardarla otra vez. Si el dueño ya la eliminó, se puede cargar, con aviso. Eliminarla desde cualquiera de los dos la elimina para ambos; descartar el hijo no la toca (u6-01) |
| Dónde | S3 cifrado, `imports-archive/<org>/<store>/…`, fuera de la regla de 4 días de `imports/`. En Postgres, solo el índice |
| De dónde salen las filas (O6) | Del original guardado, leído por partes y sin pasar por el staging, después de cargar: ahí ya se conoce el resultado de cada fila. En PDF, fotos, texto libre y tablas escritas a mano, de la copia de filas leídas; el archivo histórico nunca vuelve a llamar a la IA |
| Copia de filas leídas (O5, u6-23) | Lo que se leyó de un PDF, una foto o un texto se guarda al confirmar junto al original, tal como se leyó y con su número de fila. Sin esta unidad no se enciende la lectura de documentos. Si el tipo no tiene módulo, no se gasta IA en leerlo completo: queda el documento y lo que se haya leído |
| Solo lectura | Ninguna ruta de usuario edita el contenido. El estado (cargada, deshecha, suprimida) va aparte. No alimenta reportes, inventario, caja, contabilidad ni DIAN |
| Cuánto dura | Mientras exista la tienda, y el dueño lo puede eliminar (R21-1 = A). No hay purga por antigüedad. Desactivar la tienda no borra nada. Borrarla físicamente borra antes sus tablas `import_*`, en la misma transacción, y después del commit su prefijo de S3 (u6-01); si la tienda no se puede borrar por otra causa, no se pierde nada |
| Descarga | La entrega el backend, con `store:imports:archive:read` y auditoría. Sin enlaces firmados. Si alguna tabla del archivo, también una hoja oculta (por sus encabezados, u6-21a), se reconoció como empleados o nómina, descargarlo (B1) o consultarlo (O6) exige además el permiso de lectura de ese módulo |
| Consulta (O6, u6-04 y u6-37) | `GET store/imports/archive` (conjuntos: tipo, sistema de origen, fechas, filas, importación) · `POST …/:archive_id/entries` (solo lee; los filtros van en el cuerpo para que ni el documento ni el nombre queden en los registros de la dirección, y sigue abierta con la suscripción suspendida: fecha, número exacto, documento exacto del tercero por HMAC, palabras completas de su nombre por HMAC, total, motivo y estado; por cursor) · `GET …/kinds` (total de filas por tipo, para las tarjetas) · `POST …/kinds/:kind/entries` (las filas de todos los conjuntos de un tipo, de la más reciente a la más antigua y al final las que no tienen fecha, con los mismos filtros) · `…/entries/:row` (la fila con todas sus columnas, leída de su trozo) · `POST …/export` y `GET …/archive/exports/:export_id[/file]` (Excel en segundo plano, 24 h; hasta 3 en curso por tienda). Por nombre se encuentran las filas que tienen todas las palabras, sin tildes ni mayúsculas y en cualquier orden, no pedazos de palabra: sin resultado, `meta.notice` lo explica, y también avisa si se escribió algo que no se busca (letras y cifras sueltas, un documento). Las siglas de empresa cuentan igual con puntos o sin ellos (S.A.S. = SAS). La columna del nombre se reconoce por su encabezado: primero el cliente o tercero, y solo si el archivo no lo trae, el proveedor o el empleado; en la duda no se indexa. El número de factura no se guarda en el índice si no tiene cifras o trae un nombre: la fila está completa en S3. El cursor va firmado para esa persona, esa lista y esos filtros. Cada página trae el nombre del tercero y el estado que decía el sistema anterior, leídos de S3 y nunca guardados en claro en la base; si un trozo no se puede leer, la fila sale sin ellos y lo dice. Mientras `archive_status` de la importación o de sus reintentos no sea `complete`, ninguna fila presenta su estado como definitivo (`provisional`), un filtro por estado o motivo avisa en `meta.notice` y el Excel no se arma; la excepción es un conjunto completo cuya importación solo falla porque otro de sus archivos no se puede leer. La primera página de una búsqueda, ver una fila, pedir un Excel y descargarlo quedan en `audit_logs`, sin valores. La nómina pide su permiso por conjunto: los productos del mismo libro, no. En la lista por tipo, un conjunto sin su permiso no aporta filas ni suma, y la respuesta dice qué falta |
| Importar ahora (O6, u6-16) | `POST store/imports/archive/:archive_id/import` con `{ again? }`: importación nueva desde el original archivado, sin subirlo, que se analiza, revisa y confirma como cualquier otra. Exige `store:imports:use` y el permiso del archivo. 409 con `reason`: `not_importable`, `duplicate_active` o `already_imported` (con `again: true` se hace otra vez). El conjunto trae `can_import` |
| Compras anteriores de un cliente (O6, u6-06) | `GET store/imports/archive/customers/:customer_id/purchases` (fecha, número, total y estado del sistema anterior, de la más reciente a la más antigua, por cursor) y `…/purchases/:archive_id/:row` (con sus productos). Exigen `store:imports:archive:read` **y** `store:customers:read`: sin cualquiera de los dos, 403; un cliente de otra tienda, 404. Todo se resuelve al consultar, sin escribir en el archivo ni en ninguna tabla de ventas: el cliente, por el HMAC de su documento (también el NIT con su dígito pegado); el producto, por SKU contra los de hoy. Las líneas salen de la misma hoja (una fila por producto) o de la hoja de productos de su mismo archivo, por el número de la factura; a otro archivo de la importación solo se va si el suyo no tiene una. Una devolución o un movimiento con ese número no reemplaza lo vendido, y una hoja de devoluciones, garantías, cambios o notas crédito no sale como otra compra: se reconoce por su nombre o porque casi todas sus filas lo dicen, y si tiene filas del cliente se avisa. Una hoja de ventas con una columna de devolución vacía, o con lo que devolvió la caja, es de ventas. El mismo archivo importado dos veces, o la misma factura en dos exportaciones de la misma forma (número, día y total), cuenta una vez; si una trae solo las facturas y la otra una fila por producto, o el prefijo viene en su propia columna, puede salir dos veces. También si la hoja de productos trae el cliente y otra fecha (la de entrega): el mismo número en otro día es otra venta. Con varias columnas «Total…» se muestra el de la venta, no el costo ni el bruto. Si el archivo no dice el total o no deja claro cuál es, no trae las líneas, u otra venta tiene ese número y ni la fecha ni el cliente dicen de cuál son, se avisa y no se adivina. Solo aportan las importaciones que la persona puede ver. La primera página y cada compra abierta quedan en `audit_logs` con el id del cliente, sin valores |
| Eliminar | B1: el dueño elimina un archivo original, con confirmación escrita y `store:imports:archive:delete` (u6-01). O6: un conjunto completo (`DELETE store/imports/archive/:archive_id`; el original, solo si se pide) o los datos de una persona (u6-14). Eliminar solo el original no quita las filas guardadas, y la pantalla lo dice. Siempre con todas las versiones del objeto |
| Documentos adjuntos (O6, u6-14) | `POST store/imports/archive/:archive_id/attachments/upload` (dónde subir el ZIP, hasta 100 MB) y `POST …/attachments` (lo revisa completo y guarda sus PDF e imágenes; exige `store:imports:use` y el permiso del archivo) · `GET …/attachments` (de una fila, o los que no enlazan: «Documentos sin vincular») · `GET …/attachments/:id/file`. Se enlazan por el número que trae su nombre; si ese número no existe, es de varias personas o hay duda, no se enlazan. Entre ventas, un archivo con solo la cifra (`10482.pdf`) se une a la única venta con esa cifra (`FV-10482`), sin contar notas ni recibos. El ZIP subido se borra al terminar, también si otro cambio tenía el turno. Una entrada insegura (`../`, `.bak`, `.sql`, `.dbf`, `.mdb`, otro ZIP, bomba) rechaza el ZIP entero |
| Borrar a una persona (O6, u6-14) | `POST …/archive/erasure/preview` y `POST …/archive/erasure` con el documento en el cuerpo, `store:imports:archive:delete` y `ELIMINAR`. Van por partes (`next`). La respuesta dice cuántas filas halló por el índice y cuántas solo en el contenido. Una fila queda vacía, también en el índice, solo si la persona es su tercero: el cliente, o el proveedor o el empleado cuando no hay cliente. Un documento cuyo encabezado nombra a alguien («Cédula estilista») es de ese alguien, sin lista de oficios. En la fila de otro (vendió, entregó, firmó, una nota) solo se quitan sus datos. Un documento suelto («Cédula») después de quien atendió, aunque haya otras columnas en medio y nadie conozca el oficio, puede ser del cliente o de esa persona, diga lo que diga la celda: es duda, salvo que el cliente traiga otro documento. Un «NIT» suelto sin cliente es del proveedor; pegado a otra persona (comprador), es duda. El documento en una nota, un correo o una columna que no dice de quién es, con un nombre en la fila y sin otro documento, también es duda. En una lista de personas, «Código» es el documento de la única que hay. En la duda la fila queda, como máximo sin su documento, y se avisa (`doubtful`, con los nombres para confirmarlos): si se confirma al cliente, la fila se va completa; si se confirma a quien atendió, solo se van sus datos. Las filas con su documento y ningún nombre (`unnamed`, con sus números de fila) se confirman por conjunto (`sets`). La pantalla vuelve a contar al marcar. En una lista donde hay una sola persona («Usuario», «Dueño») la fila es suya; también el código con que la llamaba el otro sistema (`codes`), porque las filas que solo traen ese código no se borran. No se toca y se avisa: el mismo número como comprobante o código (`same_figure`, con el nombre de la fila para confirmarlo; un código distinto y tan largo como un documento es de otra persona con el mismo nombre), las líneas de sus facturas en otra hoja (`same_number`), su nombre sin documento en filas de otros (`called`) y los adjuntos de un número que es también de otro o está en otra importación (`kept`). Un borrado que se cortó sale en `unfinished` y se termina al repetir. De los conjuntos que quien pide no puede abrir (nómina) solo se dice cuánto hay. Las demás líneas de su factura se van con ella; el mismo número en otra fecha o con otro prefijo es otra venta: queda y se avisa. Las filas con su mismo nombre y sin documento solo se borran si se confirman. El original se elimina solo con el archivo completo y después de confirmar lo demás; si no, el conjunto espera. Un adjunto con su documento en el nombre se borra sin tocar el original ni las filas, aunque el conjunto espere. `unseen.unread` cuenta los originales que nadie puede revisar: no leídos completos, con alguna hoja ya eliminada o sin filas; `unseen.reviewing`, las importaciones sin confirmar, que al confirmarse vuelven a guardar sus datos. Con la suscripción suspendida se puede ver qué hay, pero no borrar: es decisión de negocio pendiente. Un adjunto suelto no se borra solo, solo con su conjunto. La copia temporal de la revisión dura 7 días y la pantalla lo dice |
| Datos personales | D21 manda aquí sobre D15 (§4.4). El documento de un tercero y cada palabra de su nombre van en el índice como HMAC por tienda, nunca en claro. La política de privacidad lo dice antes de publicar (puerta de §18.4) |
| Tamaño | Lo que escribe en módulos mantiene su tope, contado después de clasificar (§12.1). Solo archivo: en B1, hasta 50.000 filas leídas por importación; en O6, hasta 1.000.000 de filas y 500 MB en CSV o texto, 200 MB en Excel (calibrado en u6-12: `MEDICION-CARGA.md`) |
| Deshacer | Deshacer una carga no borra su archivo; lo marca «Carga deshecha» |

### 18.3 Adónde va cada dato
Hasta que llega su fase, todo queda en el original guardado, con el motivo por fila.

| Dato del otro sistema | Destino | Unidad |
|---|---|---|
| Productos, existencias, clientes, proveedores | Operativo | B1 y O2 |
| Empleados, recetas, platos, servicios, listas de precios, gastos, extractos, seriales, habitaciones | Operativo | O5 (recetas, platos y servicios, con u3-22) |
| Plan de cuentas, saldos iniciales, asientos de todos los años, cartera por cobrar y por pagar | Operativo; el asiento que no se pueda contabilizar, solo consulta con su motivo | u3-09 a u3-12, u6-12 |
| Bodegas · lotes y vencimientos | Operativo | u6-07 · u6-08 |
| Saldos a favor · planes separe vigentes · reservas futuras | Operativo, sin mover caja ni escribirle a los clientes | u6-09 · u6-10 · u6-11 |
| Ventas y facturas anteriores (`historical_sales`) | Solo consulta, también en el perfil del cliente | u6-06 |
| Compras y facturas de proveedor anteriores (`purchases_history`) | Solo consulta. Nunca crean órdenes de compra, salvo que la persona elija «Compras» (D18) | u6-03 |
| Recibos de caja, comprobantes de egreso y pagos (`payments_history`); cartera ya pagada (`settled_receivables`) | Solo consulta. Nunca crean abonos | u6-03 |
| Notas crédito y débito (`credit_notes`) | Solo consulta. Nunca van a la DIAN | u6-03 |
| Kardex o movimientos de inventario (`inventory_movements`) | Solo consulta. Nunca pasan a ajustes, aunque traigan «Cantidad» | u6-00 (B1), u6-03 |
| Cierres de caja (`cash_sessions`), comisiones (`commissions`), reservas de alojamiento (`lodging_reservations`) | Solo consulta | u6-03 |
| Cotizaciones, activos fijos, cuentas bancarias, centros de costo, cupones, promociones, oportunidades, tareas, notas, vehículos, tarifas de envío, anticipos de empleados | Solo consulta en O6; operativo en E2 | u6-03 · e2-12 a e2-15 |
| Nómina pagada, planes separe y reservas terminados. «Terminado» se decide con todas las filas: una sola vigente, o una reserva para hoy en la zona de la tienda, deja la tabla en su módulo. Una fecha con año de dos cifras se lee como la más tardía de sus lecturas, y una que no se entiende cuenta como vigente aunque la hoja diga «pasadas»; el nombre de la hoja solo decide si la celda está vacía. Un separe pagado sin entregar sigue vigente | Solo consulta | u6-03 |
| Documentos adjuntos (ZIP) | Solo consulta, unidos a su registro | u6-14 |
| Cualquier hoja o columna que Vendix no reconozca, y las hojas ocultas (`hidden_sheet`) | Solo consulta | u6-02, u6-03 |

**Lotes y vencimientos (u6-08).** Una fila = un lote = un ajuste `initial_load` con su `batch_id`, por el mismo escritor y con el mismo asiento del stock inicial. Solo para productos que crea la misma importación (o la otra parte de «Dividir»).
- **Lo que no cabe en el modelo es error de fila con motivo y queda en el archivo histórico:** el mismo lote del producto en otra fila, hoja o bodega (`batch_repeated`: entra la primera), un lote que ya está en la tienda (`batch_exists`, también si es de una variante nueva de un producto que ya estaba), una cantidad con decimales, y un vencimiento igual o anterior a la fabricación. Nada se redondea ni se suma a otra fila.
- **La suma de los lotes es la existencia.** Si el archivo trae además la existencia del producto (columna «Cantidad» de Productos u hoja de existencias) y coincide, entra una sola vez, por los lotes (`stock_in_batches`). Si difiere, o suma igual pero en otras bodegas, una tarjeta de alto impacto pregunta «Cargar los lotes» o «Cargar la existencia sin lote»; con la segunda, esos lotes quedan fuera con su motivo (`batch_not_chosen`). Un producto con todos sus lotes con error suma 0 y también pregunta: con «Cargar los lotes» queda sin existencia, y cada fila lo dice (`batches_only`); su existencia nunca entra sin lote en silencio.
- **Hoja con y sin lote.** Una fila sin número de lote ni fechas carga su existencia sin lote; con una fecha y sin número es error de fila. Un lote con 0 unidades se omite con su motivo (`batch_empty`) y no se crea.
- **Un conteo, una baja u otro movimiento con columna de lote no es de este módulo:** lo dicen el nombre de la hoja o del archivo, los encabezados o la columna de tipo de ajuste. Va a Ajustes de inventario, que pregunta el movimiento; una lista de bajas que ya se reconocía como movimientos («Motivo: avería») sigue en solo consulta.
- **Deshacer** resta las unidades de cada lote y lo deja en 0. Una salida, un traslado o un ajuste posterior del producto en esa bodega, o costos distintos encadenados, retienen todos sus lotes de esa bodega; los de otra bodega se deshacen. Volver a cargar el archivo reutiliza el lote que quedó en 0. Si los lotes cargaron sin asiento porque el balance ya los incluía (D17 = «Sí»), deshacer solo el balance lo avisa y ofrece «Deshacer también», y deshacer solo los lotes avisa que el balance los sigue mostrando.
- Apagado (`IMPORT_DEFERRED_KINDS`) hasta u6-31, que además monta `InventoryBatchesImportTargetsRegistrar`.

### 18.4 Entrega básica (B1)
**Historia.** Como dueño de una tienda que viene de otro sistema, quiero subir mis productos, clientes y proveedores en Excel y ver cuáles ya tengo, para empezar a trabajar en Vendix sin digitarlos y sin dañar lo que ya había.

**Pasos.** Configuración → Importación inteligente (o Productos o Clientes → «Importar») → subo mi Excel → en Revisar veo «50 nuevos · 30 ya existen · 2 con error» → filtro «Ya existen» y leo por qué y qué cambiaría → «Cargar 50 registros» → el resultado cuadra con mi archivo → «Descargar archivo original».

**Entra:** `.xlsx`, `.xls`, `.csv`, `.tsv`, `.txt` y texto pegado con columnas; crear productos con variantes, categorías, marcas, precios y su stock inicial; crear clientes y proveedores; mapeo a mano; revisión editable; recuento; historial; original guardado, con descarga y eliminación. Hasta 10.000 filas por cargar en cada importación, dentro de un archivo de hasta 50.000 (§12.1). Un archivo sin nada nuevo que cargar se guarda igual (§18.2).

**No entra:** cambiar lo que ya existe, deshacer (los dos llegan en O2), PDF, fotos, texto libre, IA, saldos, cartera y asientos importados, «Dividir» ni Vex. Tampoco los clientes que ya estén en otra tienda de la misma organización: quien abre su segunda tienda los podrá agregar en O2 (§18.4.3).

**Lo que faltaba conectar.** En el código integrado, el análisis avanza sin leer ni guardar filas, y la carga no crea categorías ni marcas nuevas, no mete el inventario ni tiene Productos en su registro. Clientes, proveedores y socios sí están registrados, pero con el contrato viejo (`registerF0`), y el runner rechaza toda su tabla. u6-24, u6-25 y u3-04 lo conectan y van antes que las unidades que dependen de ello. Platos, recetas, servicios y estaciones tienen el mismo hueco: lo cierra u3-22 en O3.

«Espera a» lista solo lo pendiente; las dependencias completas están en el JSON, que manda. Igual en §18.4.3 y §18.6.

| Id | Qué hace | Espera a | Tamaño · riesgo |
|---|---|---|---|
| u6-00b | permisos del importador en producción: dueño, administrador y gerente | — | S · alto · permisos en producción |
| u3-04 | terceros (clientes, proveedores y socios con el cliente que crean), cargables por el runner | — | L · alto · 1 (datos), 3 |
| u6-24 | el análisis lee, clasifica y guarda las filas de Excel y CSV | u6-00b | L · alto · 1 (datos), 3 (carril compartido) |
| u6-00 | alcance encendido por fase (compuerta única) | u6-00b, u6-24 | L · alto · 3 (contrato compartido por todas las unidades) |
| u6-25 | la carga crea categorías y marcas, y mete el inventario | u6-24, u3-04 | L · alto · 1 (datos), 3 (runner compartido), contabilidad |
| u5-05 | historial unificado con columna «Vía» | u6-00 | M · medio · 3 evitado: la vía vieja no se edita (endpoint nuevo) |
| u5-02a | paso Analizar para Excel y CSV | u6-00 | M · bajo |
| u5-08 | «Importar» y «Carga con plantilla» en los módulos con vía vieja | u5-05, u6-00 | M · medio · 3 (menús de flujos viejos; sus modales no se tocan) |
| u6-01 | conservar el archivo original (D21 reemplaza D5) | u6-00, u6-00b | L · alto · 1 (datos), 2 (datos personales), 5 (S3) |
| u6-21a | qué filas trae el archivo y cuáles se descartan, con las hojas ocultas | u6-01, u6-24 | M · alto · 1 (datos), 2 (datos personales) |
| u6-20 | crear lo nuevo y mostrar los repetidos sin tocarlos | u6-00, u6-01, u6-21a, u6-25, u3-04 | L · alto · 1 (datos), 3 (runner compartido) |
| u6-26 | continuar una carga interrumpida sin duplicar ni perder | u6-20, u6-25 | M · alto · 1 (datos), 3 (runner compartido) |
| u6-21 | resultado por fila y recuento que no se borran | u6-26, u6-21a | L · alto · 1 (datos), 4 |
| u2-11 | retención del staging y del rastro pasados 7 días | u6-01, u6-21 | S · alto · 1 (borrado de datos) |
| u6-22 | stock inicial de lo que se crea, con sus asientos a la vista | u6-20, u6-21, u6-25 | M · alto · 1, contabilidad |
| u5-03a | paso Revisar para Excel y CSV, con los repetidos a la vista | u5-02a, u6-00, u6-20, u6-22 | L · medio |
| u5-04a | confirmar, cargar y resultado con recuento completo | u5-03a, u5-05, u6-01, u6-21, u6-22 | L · medio · 3 (campana compartida, solo se agregan tipos, con spec de no regresión) |
| u6-qa1 | aceptación de la entrega básica | u3-04, u2-11, u5-05, u5-08, u6-00, u6-00b, u6-01, u6-24, u6-25, u6-20, u6-26, u6-21a, u6-21, u6-22, u5-02a, u5-03a, u5-04a | M · bajo · solo verificación |

#### 18.4.1 Repetidos en B1 (R21-3 = C)
| Caso | Qué hace B1 |
|---|---|
| Coincide un dato que identifica: SKU o código de barras (productos), documento o correo (clientes), código o NIT (proveedores) | «Ya existe», con el dato que coincide, el registro y qué cambiaría. No se carga |
| Solo coincide el nombre y la fila no trae un dato que la identifique | «Posible repetido». No se carga; si la persona escribe su código o documento, se vuelve a evaluar |
| El nombre coincide, pero la fila trae un código o documento propio que no existe | Se crea, con aviso |
| Dos clientes del mismo archivo con el mismo nombre, sin documento ni correo (R21-6 = A, supuesto; §18.9) | Con teléfono distinto se crean los dos, con aviso. Con el mismo teléfono, o si a alguno le falta, el segundo es «Posible repetido». Se decide en la vista previa y no cambia según la página en que caiga la fila |
| Variante nueva de un producto que ya existe; registro archivado | «Ya existe». No se carga |
| Cliente de otra tienda de la organización | «Ya existe en otra tienda de tu organización. Podrás agregarlo a esta tienda en la próxima versión», sin mostrar su nombre, sus datos ni un enlace. No se carga y se cuenta aparte en el resumen |
| Dos datos de la misma fila apuntan a registros distintos | Error de fila |
| Categoría o marca que ya existe | Se vincula; no se edita. La que no existe se crea antes que sus productos (u6-25) |
| Columna «Proveedor» en la hoja de Productos (R21-5 = A, supuesto; §18.9) | No crea proveedores, traiga o no el NIT. El dato queda en el archivo guardado, con el aviso «Para crear proveedores, sube una hoja con su NIT o código» |

**Lo nuevo sin SKU o sin código de proveedor (R21-4 = A, supuesto; §18.9).** Vendix exige los dos. Para que nadie tenga que digitarlos, y antes de buscar repetidos:

| Falta | Qué hace B1 |
|---|---|
| SKU, pero hay código de barras | Usa el código de barras como SKU, con aviso; se puede editar en Revisar. En variantes, fila por fila |
| Código del proveedor, pero hay NIT | Usa el NIT sin puntos ni dígito de verificación como código, con aviso y editable |
| Los dos datos, y el nombre no coincide con nada | La fila pide completar uno de los dos. Vendix no inventa códigos |

El servidor lo comprueba en la vista previa y otra vez al escribir, sin contar lo que creó la misma importación. La fila ya guarda el motivo y una elección (`keep`), y la pantalla reserva el lugar del selector: O2 lo agrega sin rehacer nada.

#### 18.4.2 El inventario inicial sí genera asientos
Si la tienda tiene activa la contabilidad automática de inventario, cada producto o variante con costo registra su propio asiento de carga inicial, el que ya hace el motor: inventario contra saldo de apertura. Son tantos asientos como filas con costo, hasta 10.000 por importación. Revisar y Confirmar muestran cuántos son, el total y las cuentas; el resultado muestra los registrados y los que falten, con sus productos (u6-22). Como pide el contrato contable (§3), la vista previa valida las cuentas y no deja cargar el inventario si alguna no sirve; nunca usa «Partidas por clasificar». La cantidad se carga enseguida del producto, en la misma página (u6-25). Solo recibe stock lo que crea la misma importación. Esta versión no los anula en bloque, y Confirmar lo avisa; se anulan con el deshacer de O2, que alcanza las cargas de los últimos 7 días.

#### Puerta para publicar B1 en `main`
No frena el PR a `develop`. Aurora la revisa antes de publicar:

| Requisito | Quién |
|---|---|
| Política IAM y de versiones de `imports-archive/*` aplicada, con la prueba de humo del RUNBOOK | Quien opere la nube, con aprobación de Rafael |
| Texto de la política de privacidad sobre el archivo guardado | Rafael lo aprueba |
| Recorrido en pantalla de los pasos de arriba a 390×844 y 1440×900, en un entorno ya levantado con `develop` (§16.2) | Rafael o Aurora |

#### 18.4.3 Elegir qué hacer con los repetidos (O2)
Va inmediatamente después de B1. En cada repetido, y para todos a la vez, con antes y después. Un cliente de otra tienda solo se puede vincular a esta («Actualizar»), sin ver ni cambiar sus datos, o dejar como está:

| Opción | Qué hace |
|---|---|
| Actualizar | Cambia solo lo que trae el archivo. Una celda vacía no borra |
| Reemplazar | Los campos de las columnas del archivo quedan como en el archivo; una celda vacía los limpia, salvo los obligatorios. Las columnas que no vienen no se tocan. El registro conserva sus ventas e historial |
| Crear aparte | Crea otro registro; pide un código o documento que no esté en uso |
| Dejar como está | No cambia nada (valor por defecto) |

La cantidad de un producto existente entra como conteo, con su propio antes y después, su asiento y la aprobación de ajustes si la tienda la exige. Todo se puede deshacer durante 7 días, salvo lo que ya tenga movimientos posteriores (D2). También se deshacen las importaciones hechas en B1 que sigan en ese plazo.

| Id | Qué hace | Espera a | Tamaño · riesgo |
|---|---|---|---|
| u3-13 | motor de deshacer (orden inverso, grupos, parcial, vista previa, reintento) | — | L · alto · 1, 4 |
| u6-17 | actualizar, reemplazar, crear aparte o dejar los repetidos (API) | u6-20, u6-22, u3-13, u3-04, u6-21 | L · alto · 1 (datos), contabilidad |
| u5-06a | deshacer una carga de productos, clientes y proveedores | u3-13, u5-04a, u5-05 | L · medio |
| u6-18 | elegir qué hacer con cada repetido | u6-17, u5-03a, u5-04a, u5-06a | M · medio |
| u6-qa2 | aceptación de repetidos y deshacer | u6-17, u6-18, u5-06a | M · bajo · solo verificación |

### 18.5 Pantalla «Datos del sistema anterior» (O6)
**Historia.** Como dueño de un negocio que se cambió a Vendix, quiero buscar una venta, un asiento o un documento de mi sistema anterior, para responderle a un cliente o a mi contador sin volver a pagar el otro programa.
**Pasos.** Configuración → Importación inteligente → «Datos del sistema anterior» → elijo «Ventas» → escribo el número, el documento del cliente o la fecha → abro la fila y veo todas sus columnas → «Descargar».
**Reglas.** Etiqueta «Solo consulta» siempre visible; ninguna acción de editar; en celular, tarjetas; cada fila que no se cargó muestra su motivo; si ya se cargó, enlace a su registro en Vendix; si su destino ya existe, «Importar ahora» (u6-16). Las «Compras anteriores» del perfil del cliente exigen el mismo permiso del archivo (u6-06).

### 18.6 Entrega completa de D21 (O6)
| Id | Qué hace | Espera a | Tamaño · riesgo |
|---|---|---|---|
| u6-hold-perla | Perla aprueba el diseño de los asientos de apertura de saldos a favor y planes separe antes de programar u6-09 y u6-10 | u3-12 | — · freno manual |
| u6-01b | contrato único de los destinos y tipos de O6 | u6-00, u5-03, u3-12, u3-20 | M · alto · 3 (contrato) |
| u6-02 | archivo histórico, modelo y escritura | u6-01, u6-01b, u6-21, u6-23, u2-11, u6-17 | L · alto · 1 (datos), 2, 4 |
| u6-09 | saldos a favor de clientes | u6-hold-perla, u6-01b, u3-12, u3-04, u3-13 | M · alto · 1, dinero, contabilidad |
| u6-03 | lo que no tiene módulo va al archivo histórico | u6-01b, u6-02, u5-03 | M · alto · 3 (cascada) |
| u6-04 | consultar y descargar el archivo histórico (API) | u6-02, u6-00b, u3-12 | L · alto · 2 (datos personales) |
| u6-10 | planes separe vigentes | u6-hold-perla, u6-01b, u6-09 | L · alto · 1, dinero, contabilidad |
| u6-11 | reservas futuras | u6-01b, u6-09 | M · alto · 3 (servicio compartido), mensajes a clientes |
| u6-05 | pantalla «Datos del sistema anterior» | u6-04, u5-05 | L · medio |
| u6-06 | ventas y facturas anteriores, con su cliente | u6-03, u6-04, u3-04 | L · alto · 1, fiscal |
| u6-07 | bodegas | u6-01b, u6-03, u3-13 | M · alto · 1, 3 |
| u6-08 | lotes y vencimientos del inventario inicial | u6-01b, u6-07 | L · alto · 1, dinero |
| u6-16 | completar el archivo histórico de las importaciones anteriores | u6-02, u6-03, u6-05 | L · alto · 1 (datos) |
| u6-12 | migraciones grandes (varios años de asientos y ventas) | u6-02, u6-03, u6-01b, u2-10, u3-11, u5-15, u5-18, u5-10, u5-12a, u6-16 | L · alto · 1, 4, contabilidad |
| u6-14 | documentos adjuntos y borrado de datos personales del archivo | u6-04, u6-05, u6-16, u3-17 | L · alto · 1, 2 (datos personales) |
| u6-13 | informe de cuadre contra el sistema anterior | u6-03, u6-07, u6-08, u6-09, u6-10, u6-11, u6-12, u6-16, u5-04 | L · alto · 1, dinero |
| u6-15 | migrar un negocio de ejemplo completo | u6-05, u6-06, u6-13, u6-14, u6-16, u5-16 | L · bajo · solo verificación |

#### 18.6.1 Asientos de apertura de saldos a favor y planes separe (aprobados por Perla, 2026-12-27)
El contrato contable no cubre este caso. Perla aprobó los asientos y sus llaves, con las reglas de abajo. `u6-hold-perla` se cierra cuando u3-12 esté integrada:

| Dato | Débito | Crédito |
|---|---|---|
| Saldo a favor de un cliente | `opening_balance.equity` | `wallet.debit.customer_advance` |
| Anticipo de un plan separe | `opening_balance.equity` | `layaway.completed.customer_advance` |

Por `JournalEntriesService.importEntries`, con `source_type` propio y cuentas de `AccountMappingService`; validación en la vista previa y bloqueo si una cuenta no sirve, sin transitoria; sin llaves nuevas. No se emite `wallet.credited`, que registraría una entrada de caja que no existió.

**Reglas de Perla (2026-12-27, vinculantes; u6-09 y u6-10).**

*Asientos*
- Uno por documento, `entry_type: 'adjustment'`, tercero en las dos líneas y fecha de corte, en la misma transacción que el saldo o el plan.
- `source_type`: `import_opening_wallet` e `import_opening_layaway`, registrados en `source-document-registry.ts`. `source_id`: la fila de `wallet_transactions` (nunca la billetera: la segunda carga al mismo cliente chocaría con la primera) y el plan.
- No se emiten `wallet.credited`, `layaway.created` ni `layaway.payment_received`. El plan de apertura no crea filas en `layaway_payments`; lo pagado va en el plan. Con pagado 0 no hay asiento.
- Las llaves se validan siempre en la vista previa, también si se carga sin asiento.
- Saldos a favor: un error de toda la tabla (llave rota, mes cerrado) deja en error cada fila que iba a cargar, así que ninguna entra. El error de una fila, como un saldo negativo, solo la detiene a ella; por eso `wallets_opening` no está en `IMPORT_ALL_OR_NOTHING_TARGETS`.

*Doble conteo: tarjeta propia, aparte de la D17*
- Una tarjeta por cuenta que resuelvan las llaves. Muestra lo que trae el balance en esa cuenta, los saldos a favor, los planes separe, la suma y la diferencia.
- Opciones: el balance incluye los dos · solo los saldos a favor · solo los planes · ninguno. Lo incluido se carga sin asiento; lo demás, con el suyo. Recomendada solo si el saldo coincide exacto con una opción.
- Balance con menos de lo declarado incluido → cuánto falta y confirmación escrita. Con más → se informa. Sin saldo en esa cuenta → no se ofrece «incluido»; si lo tiene en otra, se corrige el mapeo.
- Balance posterior: los dos `source_type` cuentan como asiento previo en `opening_double_count`, por la cadena de reversiones.
- Asientos históricos que mueven esa cuenta hasta el corte, vigentes o de la misma importación → la misma tarjeta, en los dos órdenes. La misma regla para la cartera de apertura frente a históricos la hace u5-33.

*Deshacer*

| Caso | Qué pasa |
|---|---|
| Saldo a favor y el disponible, sin lo apartado, alcanza | Débito por el mismo valor, sin emitir `wallet.debited`, y reversión del asiento |
| Saldo a favor y no alcanza | Bloqueado completo, nunca por una parte |
| Plan sin abonos en Vendix | Se cancela, se libera la reserva y se revierte su asiento, en una transacción |
| Plan con abonos en Vendix | Bloqueado, `payment_registered`; la salida es cancelarlo desde Planes separe |
| Plan completado o cancelado | Bloqueado, `used_downstream` |

- Nunca con `LayawayService.cancel`, que registra una devolución de dinero que no salió. Camino propio, sin caja, sin billetera y sin emitir `layaway.cancelled`.
- `makePayment` y el deshacer bloquean la fila del plan antes de leerla. «Con abonos» = alguna fila en `layaway_payments` o `paid_amount` distinto del de apertura.
- Lo cargado sin asiento se deshace solo en su módulo, con aviso de que el balance sigue trayendo ese anticipo.

*Lo demás*
- Periodo: las reglas de los saldos iniciales; al deshacer, la regla de «Anular» por el adaptador de u3-02. Una fecha de corte por tabla; si se declara incluido en un balance de otra fecha, se avisa.
- Contabilidad de la organización: el par `organization:accounting:*` al cargar y al deshacer, por `shared-books.ts`.
- Saldo negativo → se rechaza la fila y se dice que va como cuenta por cobrar. En cero → se omite con motivo. Cliente con saldo previo → antes y después; si viene de otra apertura, aviso y confirmación. Billetera inactiva → error de fila.
- Plan: pagado + pendiente = total y las cuotas pendientes suman el pendiente; una cuota pagada en parte entra por lo que le falta; pagado mayor que el total → error; pagado completo sin entregar → se carga y se termina con «Completar». Las cuotas vencidas entran ya como vencidas, para que el proceso de cada hora no escriba al cliente.
- Flujo contable de billetera, de planes o contabilidad automática apagado → aviso en la vista previa. Deshacer o reemplazar el balance → avisa cuántos saldos y planes se cargaron sin asiento. `puc_seed = exclude` → como la cartera.

**Decisiones de u6-10 (planes separe).**
- Una fila cancelada o anulada no abre un plan aunque traiga saldo; la vista previa lo dice. Terminado y sin deuda va al archivo; terminado que debe es error.
- Deshacer solo el inventario que un plan aparta se **bloquea** y nombra el plan («Está apartado en el plan separe LAY-…»); no lo arrastra. Deshechos juntos, primero sale el plan y su reserva ya no cuenta. Si el plan se queda, su inventario también.
- `atomicity = 'table'`: una fecha de corte y una respuesta sobre los anticipos por tabla. Una fila con error no detiene a las demás.
- El día de la carga (día de la tienda), los trabajos de vencidas y de recordatorios no tocan estos planes ni escriben; al día siguiente siguen normal, así que una cuota que vence el día de la carga se marca y se avisa entonces. «Vencida» es la de un día anterior al de la tienda.
- Sin nada abonado el plan entra sin asiento, y aun así una llave rota bloquea: sus abonos y su entrega la usan.
- `complete` y `modifyInstallments` bloquean la fila igual que `makePayment`, y el trabajo de vencidas solo cambia cuotas pendientes y planes activos: sin eso podían revivir un plan que se está deshaciendo.
- Sin número de plan, dos planes son el mismo solo si coinciden cliente, total, abonado y productos.
- Un estado escrito solo en algunas cuotas es de esas filas, no del plan entero.

**Lectura del archivo de planes separe (u6-39).** No cambia asientos, llaves, montos ni reglas de deshacer.
- **Producto repetido:** cuotas distintas que repiten el producto son el mismo artículo, aunque la cantidad o el precio vengan solo en una; dos filas de la misma cuota, o una sin cuota, son dos unidades. Si el archivo no permite saberlo (otra cantidad u otro precio, la suma de las filas da el total, el producto viene sin cuota y también en varias, o una de las dos filas no trae su cantidad o su precio), un aviso dice cuántas se apartan.
- **Cancelado junto a otro:** un producto cancelado que repite la cuota de otro con estado vigente no se aparta y se dice. Si la otra fila de esa cuota no trae estado, error que lo pide, tenga el plan una cuota o varias: el plan no se omite callado ni aparta de más. Se cuentan unidades, no productos: si otra cuota trae más unidades de ese producto que las que siguen vigentes donde se canceló una, error que pide aclararlo. Lo mismo si la fila cancelada no trae cuota y ninguna otra dice su estado.
- **Entregado junto a otro:** igual, si comparte cuota con una fila sin estado. Una fila entregada junto a una vigente pide corregirse, y también si su producto no viene en ninguna fila que siga. Pagado completo, el plan solo se da por terminado si lo entregado cubre todos sus productos. Una unidad que solo nombran filas terminadas o canceladas nunca se aparta: se pide corregirla. Si el mismo producto viene entregado en una cuota y sigue en otra, entra uno y un aviso lo dice.
- **Estado:** se reconoce donde venga escrito («Pagado y entregado», «Separe anulado»); «Sin entregar» o «Pendiente por entregar» siguen vigentes, y «Pago al día» o «Activo - cuota 3 cancelada» no son un plan pagado. «Canceló la primera cuota» o «Lleva cancelado $120.000» hablan de un pago y no anulan el plan: entra con aviso. La clasificación y la carga usan la misma regla. Una entrega a medias («Entregado el TV, falta el radio», «Entregado 1 de 2») no termina el plan, y «Entrega total», «Sin saldo» o «No debe» no dicen si ya se entregó: entran con aviso. Uno que no se reconoce («Devuelto») entra como vigente, con un aviso que lo nombra.
- **Fila quitada a mano** de un plan de varias: aviso en la primera fila del plan.
- **Tarjeta de anticipos:** un plan que empezó después del corte no cuenta en lo que el balance incluye, y la tarjeta dice cuánto queda fuera con «Sí». Sus cifras de planes, suma y diferencia son las que el balance puede incluir; si solo se ofrece «No», son las de todo lo que entra.

**Decisiones de u6-38 (anticipos de las reservas).** Reglas de asientos y tarjetas: las de u6-09, sin cambios.
- La revisión arma con cada hoja de reservas una tabla de Saldos a favor (`table_key` `adv-…`). Sigue a sus citas: solo trae el anticipo de las que entran, y al cargar mira otra vez que la cita haya entrado. No admite filas nuevas ni otro módulo.
- `wallets_opening` carga después de `bookings_opening`.
- El cliente del saldo es el que encontró la cita, no el que se parezca por nombre: cada fila guarda ese cliente y, al cargar, vale el de la cita ya creada. Si la persona corrige el documento o el nombre, manda lo que escribió. El asiento lleva el nombre del cliente en Vendix.
- Lo que la persona escribió o dejó por fuera, y la fecha de corte, se conservan si la cita sale y vuelve. Una corrección se suelta cuando la cita cambia ese mismo dato; documento y nombre van juntos.
- El aviso de la cita dice cómo va su saldo: en la tabla, por corregir, no se carga, sin permiso o aparte (`advance_table`, `_stuck`, `_left`, `_denied`, `_apart`).
- La persona puede dejar la tabla por fuera; vuelve el aviso de cargar los anticipos aparte. Sin permiso de saldos entran las citas y la tabla no carga, con su motivo.
- Mismo cliente en la hoja de Saldos a favor del archivo → pregunta con `opening_double_count`; sin respuesta no se suma.
- Sus filas no cuentan como filas del archivo ni van dos veces al archivo histórico: ya están en las de sus citas.

**Una sola cuenta de apertura (Perla, 2026-12-23, vinculante; u3-10).** No frena B1: u6-22 usa una llave que ya existe.

- **Canónica:** `opening_balance.equity` (370505). **Deriva:** `inventory.initial_load.equity`.
- **Cómo:** grupo nuevo `opening_equity` en `MAPPING_BALANCE_GROUPS`, con la segunda como miembro explícito. No se renombra ni se borra, y el motor no cambia: `getMappingRow` ya lee la canónica. En Mapeos se edita solo «Apertura: patrimonio»; la de inventario sale como «sigue a».
- **Migración obligatoria:** con el grupo, el motor ignora la fila propia de la llave derivada. Un comercio que eligió otra cuenta para su carga inicial la perdería. La migración copia cada fila activa `origin = 'user'` de `inventory.initial_load.equity` a `opening_balance.equity`, en el mismo ámbito (organización y tienda) y con el mismo `origin`. Solo INSERT, idempotente, sin pisar una canónica existente, con timestamp posterior al último de develop. Lleva `DATA IMPACT` con el conteo real de producción (solo lectura), `Approval` y `Snapshot`.
- No se tocan asientos ya contabilizados.
- **Quién:** u3-10, con mi OK del diff antes de integrarlo. Autorizo solo estos archivos del contrato: `default-account-mappings.data.ts` (llave y grupo) y `system-account-meanings.data.ts` (mismo significado que la de inventario). Además, `mapping-groups.ts`, la etiqueta en Mapeos y la migración.
- **Specs:** cambiar la canónica mueve la carga inicial y la apertura de cartera; guardar la derivada guarda la canónica; fila `user` anterior → misma cuenta después de migrar; segunda pasada → 0 cambios.

El OK de ese diff es el freno `u3-hold-mapeos`: sin él no sale el PR de O3.

### 18.7 Orden y conteo
B1 → O2 → O3 → O4 → O5 → O6. Pendientes: B1 18 · O2 5 · O3 13 · O4 4 · O5 20 · O6 17 = **77**. El orquestador solo lanza unidades de B1 hasta que B1 esté en `develop`; después sigue sin esperar, primero con O2.

### 18.8 Riesgos
| Riesgo | Mitigación |
|---|---|
| B1 sin deshacer | Solo crea; lo que ya existe no se toca; aviso al confirmar; O2 trae el deshacer enseguida y alcanza las cargas de los últimos 7 días |
| En producción nadie tiene los permisos | Migración propia (u6-00b) y prueba con una base sin seed (u6-qa1) |
| No poder guardar el original en producción | Confirmar falla sin cargar nada, alerta al primer fallo y prueba de humo antes de publicar |
| Escribirle a clientes reales el día de la migración (reservas, planes separe, saldos) | Escritores de apertura sin avisos ni Flujos, con spec de cero mensajes (u6-09 a u6-11) |
| Contar dos veces (saldos, anticipos, ventas, stock inicial con asientos anteriores) | Regla única de §6.4 y tarjeta de §6.5, con las reglas de Perla (§6.5.1); las ventas anteriores nunca entran a reportes (u6-06) |
| Guardar datos personales por más tiempo | Permisos, auditoría, HMAC en el índice, borrado por el dueño desde B1 y por persona en O6 |
| Un recuento que cuadra porque perdió filas | El lector cuenta aparte lo que entrega y el análisis falla si no coincide; cifras escritas a mano en los specs (u6-21a) |
| Memoria del worker | Tope de 10.000 filas por cargar hasta la medición de u5-15; u6-qa1 mide además un archivo de 50.000 filas leídas |
| Carga de productos interrumpida a mitad de una página | Marca de página y adopción de lo ya creado (§13.4, u6-26) |
| Servicios que no sirven para aperturas: el plan separe cobra y exige caja; el de lotes escribía campos con otro nombre (confirmado con prueba y corregido en u6-08) | Escritor propio en u6-10; en u6-08 el lote y su ajuste se escriben en la misma transacción del importador |

### 18.9 Decisiones de Rafael (23-dic) y preguntas abiertas
- **R21-1 = A.** El histórico se guarda mientras exista la tienda y el dueño lo puede borrar.
- **R21-2 = A.** Dos entregas: primero lo básico (B1).
- **R21-3 = C.** B1 crea lo nuevo y muestra los repetidos. Editar o reemplazar los repetidos va inmediatamente después (O2), con deshacer.

**Sin responder (no frena): R21-4.** ¿Qué hacer si un producto nuevo no trae SKU o un proveedor nuevo no trae código? El plan sigue con la recomendada, **A**, mientras Rafael no diga otra cosa; cambiarla solo toca u6-20.
- **A (recomendada).** Código de barras como SKU y NIT como código, con aviso y editables; sin ninguno de los dos, la fila pide completarlo.
- **B.** Igual que A y, sin ninguno, Vendix genera un consecutivo.
- **C.** Exigir siempre SKU y código.
- **D.** Preguntar en cada importación, para toda la tabla.

**Sin responder (no frena): R21-5.** Tu Excel de productos trae el nombre del proveedor, pero no su NIT ni su código. ¿Qué hacemos en la primera entrega? El plan sigue con la recomendada, **A**; cambiarla toca u6-24 y, en B, C y D, también u6-20.
- **A (recomendada).** No crear proveedores desde Productos. El dato queda en el archivo guardado y se avisa cómo cargarlos en su propia hoja.
- **B.** Crear el proveedor solo con el nombre y un código generado por Vendix.
- **C.** Mostrar esos proveedores en Revisar para que la persona escriba el NIT o el código, o los excluya.
- **D.** Vincular los que ya existan con el mismo nombre e ignorar los demás, con aviso. Exige adelantar el vínculo producto–proveedor (e2-07).

**Sin responder (no frena): R21-6.** En tu lista hay dos clientes con el mismo nombre, sin documento ni correo. ¿Qué hacemos? El plan sigue con la recomendada, **A**; cambiarla solo toca u6-20.
- **A (recomendada).** Si el teléfono es distinto, se crean los dos, con aviso. Si es igual o falta, el segundo queda como «Posible repetido» para que la persona decida.
- **B.** Crear siempre los dos, con aviso.
- **C.** Crear solo el primero y dejar los demás como «Posible repetido».
- **D.** No cargar clientes sin documento ni correo hasta que se complete el dato.

---

## Matriz de trazabilidad

Cada R/D → specs → unidades → secciones. Generada desde `covers` de `UNITS-ODD2.json` (120 unidades); ninguna fila vacía. S2, S7 y S19 están completas en E1 (SP4, §16.5).

| R/D | Specs | Unidades | Secciones |
|---|---|---|---|
| R1 | S1 | u2-02, u5-03, u5-16 | §3, §14 |
| R2 | S2 | u5-01, u5-05, u5-08, u5-09, u5-19, u5-11, u5-12a, u5-12b, u5-13, u5-14, u5-16, e2-11 | §2.4, §10, §14.2 |
| R3 | S3, S23 | u1-03, u1-04, u2-04, u2-12, u4-02, u5-01, u5-16 | §3.1, §7, §14.3 |
| R4 | S4, S23 | u0-03, u0-06, u1-04, u1-05, u2-02, u2-12, u3-03, u3-04, u3-09, u4-02, u5-03, u5-17, u5-16, e2-07, u6-24 | §3, §5 |
| R5 | S5 | u1-01, u2-04, u2-08, u3-03, u3-13, u4-03, u5-03, u5-04, u5-06, u5-17, u5-16, u6-20, u5-03a, u5-04a, u6-17, u5-06a, u6-18 | §3.1, §4, §14.3 |
| R6 | S6 | u2-03, u2-07, u2-08, u2-09, u3-13, u4-04, u4-05, u5-02, u5-04, u5-06, u5-16, u6-26, u6-21a, u6-21, u5-02a, u5-04a, u5-06a | §13, §14.3 |
| R7 | S7 | u0-01, u0-05, u2-05, u3-06, u3-07, u3-08, u3-14, u3-15, u3-16, u3-17, u3-18, u3-19, u3-20, u3-22, u4-07, u5-09, u5-19, u5-20, u5-16 | §2.2, §3.6, §5, §16.1, §16.5 |
| R8 | S8 | u0-03, u1-01, u2-02, u2-04, u2-10, u3-03, u3-05, u3-08, u3-09, u3-10, u3-11, u3-16, u4-07, u5-03, u5-17, u5-16, u6-25, u6-20, u6-17 | §3.3, §5.2, §12.1 («Dividir») |
| R9 | S1 | u2-12, u5-15, u5-18, u5-16, e2-09 | §12, §6, §3.3 |
| R10 | S9 | u1-02, u2-01, u2-02, u5-16 | §3.3 |
| R11 | S9 | u1-02, u2-01, u2-02, u5-16 | §3.3 |
| R12 | S9 | u2-02, u2-12, u4-01, u5-16 | §3.3, §7.2 |
| R13 | S10 | u1-02, u2-02, u4-04, u5-16 | §3.3, §8 |
| R14 | S22 | u0-02, u0-04, u0-07 | todo el documento, §16, §16.2 (runner y CI) |
| D1 | S11 | u0-03, u0-04, u1-01, u1-02, u2-02, u4-02, u4-04, u4-05, u4-06, u5-07, u5-01, u5-02, u5-11, u5-16 | §8, §3.3 |
| D2 | S12 | u0-01, u0-04, u1-01, u2-05, u2-06, u2-07, u2-11, u3-01, u3-02, u3-03, u3-04, u3-05, u3-06, u3-07, u3-08, u3-09, u3-10, u3-11, u3-12, u3-13, u3-14, u3-15, u3-17, u3-18, u3-19, u3-21, u3-22, u4-07, u5-04, u5-05, u5-06, u5-17, u5-16, u6-17, u5-06a, u6-qa2 | §9, §6.6, §4.6 |
| D3 | S11, S24 | u0-03, u0-04, u1-02, u4-04, u5-07, u5-16 | §8.1 |
| D4 | S7, S13 | u0-03, u0-04, u0-05, u0-06, u2-05, u3-11, u3-14, u3-15, u3-20, u5-05, u5-08, u5-19, u5-20, u5-10, u5-14, u5-16 | §2 |
| D5 | S14 | u0-03, u0-04, u1-01, u1-03, u2-06, u2-10, u2-11, u3-13, u5-05, u5-16, u6-01 | §11.3, §4.4, §18.2 |
| D6 | S15 | u0-03, u0-04, u1-01, u1-03, u1-04, u2-03, u2-04, u2-05, u2-10, u4-00, u5-15, u5-18, u5-16, e2-09, u6-00, u6-12 | §12 |
| D7 | S16 | u0-03, u0-04, u2-08, u3-05, u5-04, u5-11, u5-12a, u5-12b, u5-13, u5-14, u5-16, e2-11 | §10.3 |
| D8 | S17 | u0-03, u0-04, u1-05, u2-01, u2-06, u2-11, u4-02, u5-16 | §3.4 |
| D9 | S18 | u0-03, u0-04, u1-01, u2-05, u2-07, u3-02, u3-09, u3-10, u3-11, u3-12, u3-13, u3-21, u5-09, u5-17, u5-16, u6-25, u6-22 | §6, §5.3.4 |
| D10 | S19 | u0-03, u0-04, u1-01, u1-04, u2-03, u3-14, u3-15, u3-16, u3-17, u3-18, u3-19, u3-20, u4-00, u4-01, u4-02, u4-03, u4-06, u4-07, u5-01, u5-03, u5-09, u5-19, u5-20, u5-17, u5-16, u6-23 | §7, §16.1, §16.5 |
| D11 | S2 | u0-04, u2-02, u3-14, u3-15, u3-16, u3-17, u3-18, u3-19, u3-20, u5-01, u5-08, u5-09, u5-19, u5-20, u5-16 | §2.4, §3.3, §14.2, §16.5 |
| D12 | S16 | u0-04, u5-14, u5-16 | §2.5, §10.2 |
| D13 | S16 | u0-03, u0-04, u5-12a, u5-12b, u5-16 | §5.2, §10.3 |
| D14 | S19 | u0-04, u1-02, u4-02, u5-02, u5-16 | §3.4, §7.6, §11.4, §14.4 |
| D15 | S14 | u0-04, u2-11, u5-04, u5-16, u6-21 | §4.4, §11.3, §18.2 |
| D16 | S18 | u0-03, u0-04, u3-10, u5-03, u5-16 | §6.3 |
| D17 | S18 | u0-04, u3-05, u3-12, u5-03, u5-16 | §6.4 |
| D18 | S19 | u0-04, u4-01, u4-07, u5-03, u5-16 | §5.3.3, §7.2, §16.1 |
| D19 | S23 | u0-04, u1-04, u2-12, u5-03, u5-16 | §3.3, §14.3, §16.1 |
| D20 | S24 | u0-04, u2-02, u2-04, u4-01, u4-05, u5-02, u5-03, u5-16, u6-24, u6-00, u5-03a | §3.3, §8.5, §14.3 |
| D21 | S25, S26, S27 | u6-00, u6-00b, u6-24, u6-25, u6-26, u6-01, u6-20, u6-21a, u6-21, u6-22, u5-02a, u5-03a, u5-04a, u6-qa1, u6-17, u6-18, u6-qa2, u3-22, u6-23, u6-01b, u6-02, u6-03, u6-04, u6-05, u6-06, u6-07, u6-08, u6-09, u6-10, u6-11, u6-12, u6-13, u6-14, u6-16, u6-15, e2-12, e2-13, e2-14, e2-15 | §18, §16.1 |

**Specs sin R/D propia:** S20 (seguridad y auditoría) → u0-01, u1-01, u1-03, u2-01, u2-03, u2-05, u2-06, u2-11, u3-06, u3-13, u4-02, u5-12a, u5-12b, u5-16 · S21 (sin `apps/mobile`) → regla transversal de todas las unidades de frontend (§14, §16.2).

**Preguntas respondidas el 12-dic → unidades:** Q23 = B → u3-21 (nueva) y u3-12 (sin aviso, depende de u3-21) · Q24 = A → u5-18 (lector en streaming; solo si u5-15 escribe `no_cabe`) · Q26 = A → ninguna (u3-10 da el error de monto máximo; ticket aparte) · C1 retirada (D10/D11 completas en E1, §16.5). Q11–Q22 están respondidas (D11–D20, §17.2); Q18 se retiró (el runner ya existe); Q20 es el supuesto SP22; Q25 pasó a C1, que se retiró.

**Revisión r10 → dónde se corrigió (P0 y P1).** U-P0-01 → H22 y regla «Variante en producto ajeno» (§5.1, §5.3.1), §9.1 p. 3, §9.3, §9.4 «Alta», §14.9 (`used_downstream`), u3-01 (`VARIANT_REFERENCING_TABLES` + spec de deriva), u3-03 · U-P1-01 → SP33, §2.2 C5, §2.3 M6, §4.2 regla 1, §5.3.2, §5.5, §11.1, §14.2, u0-03, u2-05, u3-19, u5-19 · U-P1-02 → §2.3 M2/M9/M10/M12/E12, §3.5, §4.6 (`handed_off`), §5.3.1, §5.3.3, §11.1, §11.3, §14.4 «Barra fija», §14.11, §14.13, u3-16, u3-17, u3-18, u3-20, u5-03, u5-20 · U-P1-03 → §2.2 C2, §16.2, §16.3, u3-01, u2-05 · U-P1-04 → §16.3, u3-03, u3-04, u3-05, u3-06, u3-07, u3-08, u3-11 · U-P1-05 → §4.3, §4.6, §13.4, u1-01, u2-02, u2-04 · U-P1-06 → §3.3 nivel C, §4.4, §4.6, u1-01, u2-02, u2-11 · U-P1-07 → §6.2, §6.3, §6.7, u3-09 · U-P1-08 → S23, SP10, §3.3, §7.1, §7.7, §14.5, u2-02, u2-04 · U-P1-09 → §3.4 regla 10, §7.6, §8.5, §11.4, §14.4, §14.12, u4-04, u4-06, u5-03 · U-P1-10 → §14.4 «Chip de IA», §14.11, §14.13, u5-07 · U-P1-11 → §14.5, §14.8, §14.13, u5-03. Detalle en `fix/r10/F*-cambios.md` y `fix/r10/F5-coherencia.md`.
