# ODD · Importador Universal de Vendix (gateway único de datos)

**Status: APROBADO para desarrollo 2026-12-07 (decisiones provisionales = recomendadas).** Revisión independiente r2: 93/100, sin P0/P1. Las decisiones Q1–Q10 están aplicadas en el texto y marcadas `[DECISIÓN Qn provisional · 7-dic]`; el resumen está en §12.3. Si Rafael cambia alguna, se actualiza §12.3 y la constante/config/flag única que la implementa.

Objetivo: un único módulo de importación inteligente que absorba todas las cargas masivas de Vendix. Rama de implementación: `feat/importador-universal` (worktree de integración); las unidades de trabajo salen de ella. Entrega: cadena de PR por fase (`ask-on-risk`). Runner: `npm run test:path -w apps/backend -- src/<ruta>`, una ruta por invocación; frontend con spec puntual y Playwright contra el vhost.
Base leída: `develop` @ `db7632dad`. Las rutas son relativas al repo; `B` = `apps/backend/src`, `F` = `apps/frontend/src/app/private/modules/store`. El inventario detallado está en `odd/tasks/importador-universal-inventario.md`; las decisiones Q1–Q10 (antes abiertas en `PREGUNTAS-ICFES.md`) están resueltas de forma provisional en §12.3.

---

## Lo que pidió Rafael

Pedido textual (L1, 2026-12-04) y corrección sobre clasificadores (L2, 2026-12-03); las Specs S1–S14 lo citan punto por punto.

> «MÓDULO DE IMPORTACIÓN INTELIGENTE, no "un módulo bárbaro donde se suben cosas". Vive como submódulo de Configuración, pero cada módulo (productos, clientes, inventario, proveedores, contabilidad…) tiene su botón «Importar» que abre el mismo importador con el contexto ya puesto. Vex también puede usarlo. Un único input que acepte cualquier tipo de dato: Excel, CSV, PDF, imágenes, JSON, texto pegado, exportes de otros sistemas. Uno o varios archivos a la vez. Funciona como GATEWAY: detecta qué tipo de dato es y cómo procesarlo. Combina IA, análisis directo de datos y clasificadores rápidos. Categoriza, reformatea, reorganiza y estructura datos desordenados según los módulos de Vendix y sus relaciones. Preview completa antes de cargar: mapa de relaciones, estructura detectada, tablas de registros por módulo, todo lo encontrado en los archivos. Todo editable antes de confirmar. Progreso visible siempre: análisis, precarga y carga, con barras y tiempo estimado que tranquilicen. ALCANCE GLOBAL: TODAS las operaciones masivas actuales o futuras de los módulos deben usar y soportar ESTE único input. Nada de importadores sueltos por módulo. El sistema detecta el tipo de movimiento (alta, actualización, ajuste de inventario, carga de saldos, etc.). Si no puede determinarlo con certeza, muestra las opciones posibles para que el usuario elija. «mundial»: será LA funcionalidad principal de Vendix.»

> Clasificador (L2): JEV (`typesafe/jev-1.14`) vía OpenRouter Decisions API (fila `vex_classifier`) o un equivalente; clasificador barato, configurable en `ai_engine_applications`, sin fijar modelo; cascada reglas → caché → clasificador → LLM → usuario; evaluar usos adicionales y costo por importación.

---

## Historia de usuario

**Como** dueño o administrador de una tienda en Vendix (panel STORE_ADMIN), **quiero** soltar en un solo lugar cualquier archivo con mis datos (el Excel de mi sistema anterior, un CSV, la foto de una lista o un PDF), **para** que Vendix entienda qué es, me muestre todo organizado por módulo y con sus relaciones, me deje corregirlo y lo cargue de una vez, sin plantillas ni cargas por separado.

**Pasos en pantalla (camino feliz)**
1. Voy a **Productos** y pulso **«Importar»**. Se abre el Importador con el contexto «Productos» ya marcado. Igual funciona desde **Configuración → Importador**, sin contexto.
2. Arrastro dos archivos: `inventario_siigo.xlsx` (3 hojas) y `proveedores.csv`. También podría pegar texto o subir una foto.
3. Veo la barra **«Analizando»** con las etapas *Leyendo archivos → Detectando estructura → Clasificando → Relacionando* y un tiempo estimado.
4. Aparece la **vista previa**:
   - un mapa con *Productos (412) → Categorías (18)*, *Productos → Proveedores (23)* y *Stock inicial (412 ubicaciones-producto)*;
   - una pestaña por módulo con tablas editables;
   - un aviso: «7 filas con SKU duplicado» y «3 proveedores no existen: se crearán».
5. El sistema no está seguro de si las cantidades son **stock inicial** o **ajuste por conteo**. Me muestra las dos opciones con su explicación y elijo una.
6. Corrijo dos precios en la tabla, resuelvo los duplicados («actualizar el existente») y pulso **«Cargar 453 registros»**.
7. Veo la barra **«Cargando»** con el avance por módulo, el tiempo restante y un botón **«Detener»**. Puedo salir de la pantalla; al terminar me llega una notificación.
8. El resumen final muestra lo creado, lo actualizado, lo omitido y los errores descargables, más un botón **«Deshacer importación»** disponible por tiempo limitado.

**Criterios de aceptación observables**
- Un solo componente de carga acepta Excel, CSV, PDF, imágenes, JSON y texto pegado, con uno o varios archivos a la vez.
- Nunca se escribe nada en mis datos antes de que yo pulse «Cargar».
- Cada fila de la vista previa se puede editar, excluir o reasignar a otro módulo.
- Si el sistema duda del tipo de movimiento, veo las opciones; nunca elige en silencio con baja confianza.
- Siempre veo en qué etapa va, el porcentaje y el tiempo estimado; puedo cancelar.
- Desde el chat, Vex usa el mismo importador y la misma vista previa.
- En el historial veo quién importó qué, cuándo y desde qué archivo, y puedo deshacer dentro de la ventana permitida.
- La interfaz usa los iconos del sistema de Vendix (`app-icon`), nunca emojis.

---

## Specs

Citas de Rafael textuales (L1). Las anotaciones «Supuesto» son decisiones de criterio del arquitecto, reversibles en el debate.

- **S1 · Módulo inteligente.** «MÓDULO DE IMPORTACIÓN INTELIGENTE», no «un módulo bárbaro donde se suben cosas».
- **S2 · Ubicación y contexto.** Es un «submódulo de Configuración», pero cada módulo (productos, clientes, inventario, proveedores, contabilidad…) tiene su botón «Importar» que abre «el mismo importador» con el contexto ya puesto. «Vex también puede usarlo».
- **S3 · Input único.** «Un único input» que acepte «Excel, CSV, PDF, imágenes, JSON, texto pegado, exportes de otros sistemas», con «uno o varios archivos a la vez».
- **S4 · Gateway.** «detecta qué tipo de dato es y cómo procesarlo». Combina IA, análisis directo de datos y «clasificadores rápidos». «Categoriza, reformatea, reorganiza y estructura datos desordenados según los módulos de Vendix y sus relaciones».
- **S5 · Preview completa y editable.** «mapa de relaciones, estructura detectada, tablas de registros por módulo, todo lo encontrado en los archivos». «Todo editable antes de confirmar».
- **S6 · Progreso.** «análisis, precarga y carga, con barras y tiempo estimado que tranquilicen».
- **S7 · Alcance global.** «TODAS las operaciones masivas actuales o futuras de los módulos deben usar y soportar ESTE único input. Nada de importadores sueltos por módulo».
- **S8 · Tipo de movimiento.** Detecta «alta, actualización, ajuste de inventario, carga de saldos, etc.». «Si no puede determinarlo con certeza, muestra las opciones posibles para que el usuario elija».
- **S9 · Ambición.** «mundial»: será «LA funcionalidad principal de Vendix».
- **S10 · Clasificador (3-dic).** JEV (`typesafe/jev-1.14`) vía OpenRouter Decisions API, «o cualquier clasificador equivalente». Es una aplicación propia en `ai_engine_applications`, «sin fijar modelo», con JSON estricto como alternativa. Cascada: «reglas/encabezados conocidos → caché → clasificador → LLM solo si hace falta → usuario cuando la confianza es baja».
- **S11 · Usos y costo del clasificador.** Evaluar «mapeo de columnas, relaciones entre archivos, validación» y su «costo por importación».
- **S12 · Costos, seguridad, límites y auditoría.** Costos ligados a las cuotas de IA del plan; aislamiento por tienda; vida y borrado de archivos; límites; deshacer y auditoría (quién, qué, cuándo, desde qué archivo).
- **S13 · Guardarraíl de alcance** (deriva de S7; supuesto). Una prueba de arquitectura impide nuevos endpoints de carga masiva de archivos fuera del gateway.
- **S14 · Sin `apps/mobile`.** No se toca en ninguna fase.

---

## 1. Inventario de hoy (resumen)

El detalle con `archivo:línea` está en `INVENTARIO-IMPORTADORES.md`. Lo esencial:

| Hallazgo | Evidencia | Consecuencia para el diseño |
|---|---|---|
| Ya hay **tres frameworks**: A) bulk-import de Vex (sesiones Redis, dry-run/apply, handlers); B) jobs durables con bitácora; C) escaneos IA con S3 y cola | `B/domains/store/bulk-import/bulk-import.module.ts:83-90`; `B/domains/store/bulk-uploads/bulk-upload-job.types.ts:11-43`; `B/common/ai-scan-jobs/interfaces/ai-scan-job.interface.ts:7-19` | No se parte de cero: el gateway **unifica** A (contrato de handler), B (cola, lock y bitácora) y C (extractores PDF e imagen). |
| El contrato de handler ya separa `dryRun` de `applyPage` y declara su permiso | `B/domains/store/bulk-import/bulk-import.types.ts:332-345` | Se reutiliza como base de `ImportTargetHandler`. |
| Los modos `create/update/upsert` y las reglas de unicidad `reject/suffix/skip/update` ya existen | `bulk-import.types.ts:44,47` | Son la semilla del «tipo de movimiento» (§3). |
| El mapeo de columnas es **determinista** (sinónimos y contenido) y detecta *prompt injection* | `B/domains/store/bulk-import/services/bulk-column-mapper.service.ts:769`; `bulk-import.types.ts:69` | Es el nivel 0 de la cascada; el clasificador entra solo donde este duda. |
| Hay **10 importadores tabulares** con modal, plantilla y endpoints propios (incluido el Excel de líneas en el asistente de remisiones, `dispatch_notes`) | Inventario D1–D10; `B/domains/store/bulk-uploads/bulk-upload-log.types.ts:19,38,77` | Se migran a handlers y se apagan sus endpoints de archivo según la matriz de §11.3. |
| Proveedores, recetas, platos, servicios y estaciones **solo** se cargan por Vex | `bulk-import.module.ts:83-90` y su ausencia en el frontend | El gateway les da UI por primera vez. |
| **No existe** importador de PUC, saldos contables, asientos, listas de precios ni transferencias | Búsqueda sin resultados (inventario §2) | Son handlers nuevos (fase 3). |
| `bulk_upload_logs` no guarda detalle por fila ni datos para revertir | `apps/backend/prisma/schema.prisma:2696-2721` | Deshacer exige un modelo nuevo (§9). |
| Los temporales en S3 **no tienen ciclo de vida**: `ai-scans/…`, `tmp/bulk-employees/…`, `tmp/bulk-products/…`, `tmp/bulk-adjustments/…`, `tmp/bulk-images/…` y `tmp/bulk-customers/…` | `B/common/ai-scan-jobs/ai-scan-job.service.ts:50`; `B/domains/store/payroll/employees/employees-bulk.service.ts:579,690`; `B/domains/store/products/products-bulk.service.ts:125,1941`; `B/domains/store/inventory/adjustments/inventory-adjustments-bulk.service.ts:382`; `B/domains/store/products/products-bulk-image.service.ts:325`; `B/domains/store/customers/customers-bulk-job.handler.ts:42` | Se corrige en el gateway (§7, T0.6). |
| El worker de escaneos IA usa `RequestContextService.run`, que deja el último tenant en un estático; el worker de cargas usa `runIsolated` con roles y permisos | `B/common/ai-scan-jobs/ai-scan.processor.ts:45`; `B/common/context/request-context.service.ts:49-68`; `B/domains/store/bulk-uploads/bulk-upload-jobs.processor.ts:37-47` | Los workers del gateway copian `bulk-upload-jobs.processor.ts`, nunca `ai-scan.processor.ts` (§7). |
| El progreso es **solo por polling**; existe un bus SSE con Redis pub/sub | `F/bulk-uploads/services/bulk-upload-job.service.ts:151`; `B/common/sse-bus/sse-bus.service.ts:12-54`; `B/domains/store/notifications/notifications.controller.ts:188` | El progreso va por SSE, con polling de respaldo (§5). |

---

## 2. Arquitectura del gateway

### 2.1 Pipeline

```
Ingesta → Detección de formato → Extracción → Normalización → Clasificación
   → Mapeo a módulos y relaciones → Vista previa (staging editable) → Confirmación
   → Carga (por handler, por páginas, ordenada por dependencias) → Post-proceso
```

| Etapa | Qué hace | Reutiliza | Nuevo |
|---|---|---|---|
| **0. Ingesta** | Recibe N archivos, texto pegado o un `attachment_id` de Vex. Crea un `import_run` en estado `uploaded`. Archivos de más de 5 MB: **subida presignada directa a S3** (el backend no los tiene en memoria); los pequeños, multipart normal. Adjuntos de Vex: se leen con `VexiAttachmentsService.read()` (valida acceso del usuario a la conversación, `B/domains/store/vexi/vexi-attachments.service.ts:296,516-536`) y se **copian** a `imports/…`, así el run no depende del TTL del chat. | `S3Service.uploadFile/createMultipartUpload` (`B/common/services/s3.service.ts:270,324`); adjuntos de Vex (`B/domains/store/vexi/vexi.controller.ts:536`) | `POST store/imports` + `POST store/imports/:id/upload-url` (presign **PUT** nuevo, con `ServerSideEncryption` y `ContentLength` fijados en la firma; hoy solo existe presign GET, `s3.service.ts:424-441`); prefijo `imports/` con ciclo de vida |
| **1. Formato** | Magic bytes, luego extensión, luego MIME. Clases: `sheet` (xlsx/xls/csv/tsv/ods), `pdf` (texto o escaneado), `image`, `json`, `text`, `xml` (UBL DIAN, OFX), `zip` (imágenes por SKU o varios archivos), `bank` (OFX/MT940). | `ingest-file.detector.ts` (`B/common/ai-ingest/ingest-file.detector.ts:10-11`) | Clases `json`, `text`, `xml`, `zip`, `bank` |
| **2. Extracción** | Convierte todo en **tablas crudas** (`RawTable`): hojas, tablas dentro de un PDF, filas leídas por visión en una imagen, arreglos JSON y texto pegado (por delimitadores o por LLM si es prosa). | `SheetParserService` (`sheet-parser.service.ts:114-153`), `DocumentPagesService`, `image-prep`, `AiExtractionService`, parsers bancarios (`B/domains/store/accounting/bank-reconciliation/parsers/`), `attachment-text-extractor.ts:58` | Extractores `json`, `text`, `zip`, `xml-ubl` |
| **3. Normalización** | Detecta la fila de encabezados, celdas combinadas, tablas múltiples por hoja y filas de totales. Normaliza números locales (`1.234,56`), fechas, moneda, NIT con DV, teléfonos y unidades. | Lógica de `column-mapper.ts` (`B/common/ai-ingest/sheets/column-mapper.ts`) | `TableNormalizer` con reglas por locale de la tienda |
| **4. Clasificación** | Por cada `RawTable` decide: **módulo destino**, **tipo de movimiento**, **sistema de origen** (Siigo, Alegra, World Office, Loggro, Shopify, plantilla Vendix…) y la **calidad** de la tabla. Usa la cascada de §2.3. | `VexClassifierService` (`B/ai-engine/vex-classifier.service.ts:296`) | `ImportClassifierService` y la aplicación `import_classifier` |
| **5. Mapeo** | Columna → campo destino (cascada); detecta relaciones dentro y entre archivos (FK por valores compartidos); resuelve contra la base (¿el SKU existe?, ¿la categoría existe?). Produce el **grafo de importación**. | `BulkColumnMapperService.mapHeaders` (`bulk-column-mapper.service.ts:769`) | `RelationResolver` y `ImportGraph` |
| **6. Vista previa** | Ejecuta el `dryRun` de cada handler sobre el staging; calcula conflictos, acciones por fila (crear, actualizar, omitir) y el resumen. Todo queda en el **staging editable** (§4). | `handler.dryRun` (`bulk-import.types.ts:332-345`) | Tablas de staging `import_*` |
| **7. Confirmación** | El usuario resuelve las decisiones pendientes y confirma. Se congela una **revisión** del staging con hash; apply solo acepta esa revisión. | Idempotencia de apply (`B/domains/store/bulk-import/services/bulk-import.service.ts:452-453`) | `confirm(run_id, revision)` |
| **8. Carga** | Un job por run en la cola de **Carga**. Aplica los handlers **en orden topológico** del grafo (categorías → proveedores → productos → variantes → stock → precios), por páginas de 100 y con **una sola carga activa por tienda**. Registra cada fila afectada (y su `before`, §9.1) para poder deshacer. | Cola, lock y reintentos de `bulk-upload-jobs` (`bulk-upload-job.types.ts:24-35`; lock `bulk-upload-job-lock.service.ts:13-38`); `handler.applyPage`; contexto aislado del job como `B/domains/store/bulk-uploads/bulk-upload-jobs.processor.ts:37-47` (`runIsolated` + roles + permisos) | `ImportApplyRunner`, tipo de job `import` e `import_run_items` |
| **9. Post-proceso** | Reindexa embeddings y búsqueda, emite eventos contables (ya los emiten los writers), notifica, guarda el resumen, programa el borrado del archivo y aprende el mapeo (caché de tienda). | Notificaciones SSE; `bulk_upload_logs` | `ImportLearningCache` |

**Ejecutores asíncronos (dos colas, dos límites).** Las etapas 1–6 y 8–9 nunca corren dentro de la petición HTTP: `POST store/imports` (etapa 0) solo crea el run y encola, y la confirmación (etapa 7) solo congela la revisión y encola la carga.

| Ejecutor | Etapas | Cola | Límite por tienda | Por qué |
|---|---|---|---|---|
| **Análisis** | 1–6 (y re-análisis al cambiar el mapeo de una tabla) | Nueva cola BullMQ `import-analyze`, concurrencia global 3 (como `ai-scan`, `ai-scan.processor.ts:19`) | **Hasta 2 análisis simultáneos** (contador Redis `import:analyze:active:{store_id}`, con TTL de 15 min) | Puede durar hasta 10 min (§8) y no debe bloquear cargas en curso ni la cola `ai-scan` de los escáneres individuales. |
| **Carga** | 8–9 y deshacer (§9.2) | `bulk-upload-jobs` con el tipo nuevo `import` | **1 carga activa por tienda** (lock `bulk-upload:active:{store_id}:import`, `bulk-upload-job-lock.service.ts:13-38`) | Orden topológico y stock: dos cargas simultáneas en la misma tienda pueden pisarse. Deshacer comparte el mismo lock. |

Durante la convivencia (§11.3), la carga del gateway **también** comprueba los locks de los tipos viejos que toca (`products`, `customers`, `employees`, `inventory_adjustments`) y los importadores viejos comprueban el lock `import`, para que una carga vieja y una del gateway nunca escriban a la vez sobre la misma entidad. Ambos workers construyen el contexto con `RequestContextService.runIsolated` (§7).

### 2.2 Contratos de datos (ilustrativos, no son código de producción)

```ts
// ILUSTRATIVO
type ImportRunStatus =
  | 'uploaded' | 'analyzing' | 'needs_input' | 'ready'
  | 'applying' | 'completed' | 'partial' | 'failed'
  | 'cancelled' | 'reverting' | 'reverted' | 'expired';

interface ImportRun {           // tabla import_runs
  id: number;                    // Int autoincrement: cabe en audit_logs.resource_id (Int?, schema.prisma:601)
  public_id: string;             // UUID: el único id que viaja en URLs, SSE, S3 y Vex (no enumerable)
  store_id: number; organization_id: number; user_id: number;
  origin: 'ui' | 'vex' | 'api';
  context?: { module: ImportTargetKey; movement?: MovementKind };
  status: ImportRunStatus; revision: number;
  stage_progress: StageProgress[];          // §5
  ai_usage: { classifier_calls: number; llm_tokens: number; units_charged: number };
  sources: ImportSource[];                  // archivos: s3_key, sha256, nombre, tipo detectado
  expires_at: Date;                         // staging y archivo
}

interface ImportJobSnapshot {   // datos del job en import-analyze y en bulk-upload-jobs (tipo 'import')
  run_id: number; store_id: number; organization_id: number; user_id: number;
  roles: string[]; permissions: string[];   // como BulkUploadJobData (bulk-upload-jobs.processor.ts:39-45)
  request_id: string;                       // fijo por run: `import-run-<public_id>` (base del dedup de cuota, §6.2)
}
// El worker ejecuta RequestContextService.runIsolated(snapshot, …) y, antes de cada handler,
// revalida snapshot.permissions contra handler.requiredPermission; además relee los permisos
// actuales del usuario al iniciar la carga (si se los quitaron entre la vista previa y la carga, la tabla falla con 403).

interface RawTable { source_id: string; locator: string; headers: string[]; rows: unknown[][]; confidence: number }

interface ClassifiedTable {
  table_id: string;
  target: { key: ImportTargetKey; confidence: number | null; decided_by: Decider };
  movement: { kind: MovementKind; confidence: number | null; decided_by: Decider; alternatives: MovementKind[] };
  source_system?: string;
  column_map: { column: string; field: string | null; confidence: number | null; decided_by: Decider }[];
  // confidence = null: el decisor no la reporta (p. ej. viaChat); ver la regla de §2.3
}
type Decider = 'rule' | 'cache' | 'classifier' | 'llm' | 'user' | 'context';

interface ImportTargetHandler extends BulkImportEntityHandler {   // amplía el contrato actual
  key: ImportTargetKey;                     // 'products' | 'customers' | 'inventory_adjustments' | ...
  movements: MovementKind[];                // movimientos que soporta
  fields: FieldSpec[];                      // esquema destino: tipos, obligatorios, sinónimos, ejemplos
  relations: RelationSpec[];                // p. ej. products.category -> categories.name
  dependsOn: ImportTargetKey[];             // orden topológico
  matchKeys: string[][];                    // claves para detectar existentes (SKU, código de barras, documento)
  validateRows(rows: StagingRow[], scope: { table_id: string }): Promise<RowValidation[]>;
                                            // revalida un subconjunto editado + recalcula duplicados intra-archivo
                                            // de las filas hermanas con la misma clave (§4.2)
  snapshotBefore(ids: number[], fields: string[]): Promise<Record<number, object>>;
                                            // lectura previa de los campos que se van a cambiar (§9.1)
  revert(item: ImportRunItem): Promise<RevertOutcome>;           // §9
}
```

### 2.3 Cascada de clasificación (S10)

| Nivel | Decide | Costo | Cuándo basta |
|---|---|---|---|
| **R · Reglas** | Firmas de encabezados conocidas: plantillas Vendix, exportes conocidos de otros sistemas y formatos estándar (OFX, MT940, UBL). Contexto del botón (si vengo de Productos, priorizo productos). Sinónimos y contenido del mapper actual. | 0 | Plantilla propia o exporte conocido: cubre la mayoría de casos repetidos. |
| **C · Caché** | Hash de la firma de encabezados normalizada → decisión previa. Dos niveles: **tienda** (lo que se confirmó en esta tienda; nunca sale de ella) y **catálogo curado** (firmas de exportes de sistemas externos conocidos, versionadas en el repo o aprobadas por un superadmin). **No hay promoción automática** de encabezados de una tienda a otra (ver el detalle abajo). | 0 | Segunda importación del mismo tipo de archivo. |
| **K · Clasificador** | Preguntas tipadas de elección (`choice`): módulo de la tabla, movimiento, campo para cada columna ambigua y relación entre tablas. | Muy bajo; el número de llamadas está acotado (§6) | Encabezados raros pero tabla limpia. |
| **L · LLM** | Solo cuando hace falta **generar** estructura: PDF o imagen a tabla, texto libre a filas, celdas con varios datos juntos («Camisa roja talla M») a variantes. | Tokens | Documentos no tabulares o datos muy sucios. |
| **U · Usuario** | Confianza menor al umbral, o empate entre alternativas. | 0 | Siempre como última palabra. |

**Contrato de confianza del nivel K (corrige r1).** Los dos adaptadores actuales devuelven una sola elección: `viaDecisions` lee `{ choice, confidence }` y deja `confidence` en `null` si no viene un número (`B/ai-engine/vex-classifier.service.ts:495-510`); `viaChat` siempre devuelve `confidence: null` (`:546-547`). Ninguno da puntajes de las alternativas, así que **no existe «margen con la segunda opción»** y se elimina de r1. La regla queda:

| Confianza reportada | Movimiento de bajo impacto (módulo, columna, `create`) | Movimiento de alto impacto (§3.2) |
|---|---|---|
| Número `≥ 0,85` | Decide solo, con insignia «Sugerido por IA» y opción de cambiar | **Pregunta** (la sugerencia va preseleccionada) |
| Número entre `0,5` y `0,85` | Pregunta con la sugerencia preseleccionada | Pregunta |
| Número `< 0,5` | Pregunta mostrando «no reconocido» | Pregunta |
| `null` (modelo vía `viaChat`, o JEV sin número) | Decide solo **solo si** la respuesta coincide con la señal determinista (mapper o contexto del botón); si no, pregunta con la sugerencia preseleccionada | Pregunta |

- El JSON estricto de `viaChat` **no** se amplía para pedir una confianza autodeclarada: los LLM la calibran mal y daría una falsa precisión. El generalizador de T0.3 mantiene `confidence: number | null` en su contrato.
- Para detectar empates sin puntajes, el clasificador puede consultarse con la opción «no estoy seguro» (`uncertain`) dentro de los `criteria`; elegirla equivale a confianza `< 0,5`.
- Umbrales `0,85` y `0,5` configurables en `metadata` de la aplicación. Toda decisión registra su `decided_by` (se ve en la UI como «Detectado por regla», «Recordado», «Sugerido por IA» o «Elegido por ti»).

**Catálogo curado en lugar de caché global (corrige r1).** Los encabezados reales traen nombres de sucursales, clientes o marcas privadas; promoverlos entre tiendas filtraría metadatos y permitiría envenenar mapeos ajenos. Por eso:
1. La caché de **tienda** guarda hash de firma → decisión, con `store_id`, en una tabla registrada en `StorePrismaService` (§7); nunca se lee desde otra tienda.
2. El **catálogo curado** (`SourceSignature`, §2.4) solo contiene firmas de exportes de sistemas externos conocidos (Siigo, Alegra, World Office…), versionadas en el código o aprobadas desde el panel de superadmin.
3. Como ayuda a la curación (F4), un reporte para superadmin lista firmas que coinciden **exactamente** en `≥ 5` tiendas distintas y cuyos tokens pertenecen todos a un vocabulario genérico (sin nombres propios ni números). El superadmin decide; nada se promueve solo.

**Aplicación `import_classifier`** (nueva fila en `ai_engine_applications`, `apps/backend/prisma/schema.prisma:7292-7321`; clave protegida en `B/ai-engine/system-app-keys.ts:12-60`):
- No fija modelo: el modelo sale de `config.model_id`. JEV por defecto mediante el adaptador `decisions` (prefijo `typesafe/`, `vex-classifier.service.ts:54`), cualquier otro mediante JSON estricto (`viaChat`, `:519`).
- **Hallazgo:** `VexClassifierService` tiene **fija** la clave `vex_classifier` (`:44,669-672`) y hace **una sola pregunta por llamada** (`QUESTION_ID`, `:88,476-492`). Hay que generalizarlo: un cliente parametrizado por clave de aplicación y con varias preguntas por llamada (la API de Decisions recibe un mapa `questions`). Así se reduce el número de POST por importación. El cliente de Vex sigue igual por encima.
- Timeouts propios: 800 ms por POST no basta para lotes de columnas. Supuesto: 3 s por llamada y 10 s en total por tabla, configurables en `metadata`.
- Hoy el cliente **no registra costo ni tokens**, solo `latency_ms` (`B/ai-engine/observability/agent-trace.service.ts`). El gateway necesita medir el costo por llamada (§6).
- El cliente llama a OpenRouter con `fetch` directo (`vex-classifier.service.ts:312`), **no** a través de `AIEngineService`: por eso hoy no pasa por `runSubscriptionGate` ni consume cuota o pool. El gateway conserva ese camino para el nivel K y lo protege con su propio tope diario (§6.2).
- Degradación: el clasificador nunca lanza error, devuelve `unavailable` (`vex-classifier.service.ts:117-130`). El gateway entonces pasa a **U** (pregunta al usuario) y nunca bloquea la importación.

**Usos adicionales del clasificador (S11)**

| Uso | Pregunta tipada | Recomendación |
|---|---|---|
| Módulo de la tabla | `choice` entre los handlers registrados | **Sí** (núcleo) |
| Tipo de movimiento | `choice` entre los movimientos del handler | **Sí** (núcleo) |
| Mapeo de columnas ambiguas | Por columna: `choice` entre los campos del handler + `ignorar` | **Sí**, solo para columnas que el mapper dejó sin decidir |
| Relación entre archivos | «¿La columna X de A referencia a la tabla B?» `choice` sí/no/cuál | **Sí**, solo cuando hay coincidencia de valores ≥ 60 % y más de un candidato |
| Sistema de origen | `choice` entre los conocidos del catálogo curado | Sí; barato y alimenta el reporte de curación (no la caché de otras tiendas) |
| Validación semántica (por ejemplo, «este precio parece un costo») | `choice` por columna con muestras | Fase 2; valor medio |
| Normalización de categorías («Bebidas» / «bebida» / «BEBIDAS») | — | **No**: se resuelve de forma determinista (normalización y similitud) |
| Duplicados difusos | — | **No** por fila (costo lineal); determinista con trigramas |

### 2.4 Puntos de extensión

1. **Nuevo módulo importable:** se registra un `ImportTargetHandler` con `fields`, `relations`, `movements`, `matchKeys` y `revert`. Con eso aparece en el clasificador, el mapper, la vista previa, el grafo y la herramienta de Vex. No hace falta UI.
2. **Nuevo formato:** se registra un `Extractor` (`canHandle(file) → RawTable[]`).
3. **Nuevo sistema de origen:** se agrega un `SourceSignature` (encabezados y transformaciones), sin código de UI.
4. **Botón «Importar» en un módulo:** `ImportLauncher.open({ module, movement? })` en el frontend (§10).
5. **Vex:** herramientas `import_*` sobre la misma API (§2.5).

### 2.5 Vex como cliente del gateway

| Hoy | Mañana |
|---|---|
| `bulk_map_columns`, `bulk_<entidad>` (dry-run) y `write_endpoint store/bulk-import/<entidad>/apply` con tarjeta de aprobación (`B/ai-engine/tools/domains/bulk-import.tools.ts:203-403`) | `import_start(attachment_ids, context?)` crea el run; `import_status(run_id)`; `import_resolve(run_id, decisions)` (solo lectura del staging y decisiones); la confirmación pasa por `write_endpoint POST store/imports/:id/confirm` con tarjeta de aprobación. **[DECISIÓN Q7 provisional · 7-dic]** Vex confirma en el chat hasta **500 filas** y solo si el run no tiene decisiones de alto impacto (§3.2); con más filas, o si toca stock o contabilidad, Vex manda un enlace al Importador con el run abierto. Umbral en una sola constante. |
| 8 playbooks `carga-masiva-*.md` | Un solo playbook `importar-datos.md`; los 8 quedan como referencias por entidad |
| Endpoints `POST store/bulk-import/<entidad>/{dry-run,apply}` y `service-stations/apply` (`B/domains/store/bulk-import/bulk-import.controller.ts:56-337`) | Sus handlers pasan a ser `ImportTargetHandler`; los endpoints se apagan según la matriz de §11.3 (F2, cuando las herramientas `bulk_*` de Vex ya no se registren) |

Se mantiene la defensa contra *prompt injection*: el contenido de los archivos nunca es una instrucción (`bulk-import.tools.ts:171-176`, `bulk-import.types.ts:69`).

---

## 3. Tipo de movimiento y desambiguación (S8)

### 3.1 Catálogo de movimientos (supuesto inicial)

| Movimiento | Señales | Handlers |
|---|---|---|
| `create` (alta) | Claves que no existen en la tienda | Todos |
| `update` (actualización) | Claves que existen y columnas parciales (por ejemplo, solo SKU + precio) | Productos, clientes, proveedores, empleados |
| `upsert` (mixto) | Mezcla de existentes y nuevos | Todos los que tienen `matchKeys` |
| `initial_stock` (stock inicial) | Columnas de cantidad, productos nuevos o sin movimientos previos | Productos, ajustes (`initial_load`: `B/domains/store/products/products-bulk.service.ts:987`) |
| `stock_count` (conteo físico) | Cantidad + productos con stock existente + palabras como «conteo» o «físico» | Ajustes (`count_variance`) |
| `stock_adjustment` (ajuste ±) | Columnas con signo o «entrada/salida», motivo | Ajustes |
| `price_update` | Solo clave + columnas de precio | Productos y listas de precio (fase 3) |
| `purchase` (compra) | Factura de proveedor, cantidades + costo | Borrador de OC (fase 2) |
| `document_lines` (líneas de un documento en edición) | Se abre desde el asistente de un documento (remisión, POP); no escribe en la base: devuelve las filas validadas al asistente | Remisiones (D10) y POP (D9), fase 2 |
| `opening_balance` (saldos iniciales) | Cuentas o terceros + débito/crédito o saldo | Contabilidad, CxC, CxP (fase 3) |
| `bank_statement` | OFX/MT940 o fecha + descripción + valor | Conciliación bancaria |

### 3.2 Regla de decisión

- **Decide solo** cuando una regla lo determina sin ambigüedad (por ejemplo, OFX → `bank_statement`) o cuando el clasificador supera el umbral (§2.3) **y** el movimiento no es de alto impacto.
- **Siempre pregunta** cuando el movimiento afecta inventario valorizado, contabilidad o datos fiscales y no vino de una regla. Es el caso de `initial_stock` frente a `stock_count`, `opening_balance` y `update` masivo de precios. Esto continúa el patrón actual de `initial_load_ack` (`B/domains/store/products/products-bulk.service.ts:2438,3714`).
- **Pregunta por fila** solo cuando la tabla es mixta (`upsert`) y la regla de unicidad no está decidida. La pregunta se hace una vez por tabla, no por fila, y ofrece `reject/suffix/skip/update` (`bulk-import.types.ts:47`).
- El contexto del botón **sugiere** pero no impone. Si vengo de Clientes y el archivo es de productos, aviso: «Este archivo parece de Productos. ¿Importarlo como Productos?».

### 3.3 Cómo se ve

Una tarjeta de decisión por tabla, arriba de su vista previa:

> **¿Qué representan las cantidades de «Hoja1»?**
> Encontramos 412 productos con una columna «Cant.». 380 ya existen con stock.
> ○ **Conteo físico**: reemplaza el stock actual por estas cantidades y registra la diferencia como ajuste. *(sugerido, 71 %)*
> ○ **Stock inicial**: suma estas cantidades como entrada inicial con su costo.
> ○ **Ajuste**: suma o resta estas cantidades al stock actual.
> ○ No tocar el inventario: importar solo los datos del producto.

Cada opción muestra su efecto con un ejemplo real del archivo («Camisa Azul M: 12 → 15, +3»). El botón «Cargar» queda deshabilitado mientras haya tarjetas sin resolver; un contador arriba indica «2 decisiones pendientes».

---

## 4. Vista previa editable (S5)

### 4.1 Qué se muestra

| Bloque | Contenido |
|---|---|
| **Resumen** | Archivos, tablas detectadas y origen probable («Exporte de Siigo»); totales por módulo y acción (crear, actualizar, omitir, error); decisiones pendientes; costo de IA usado. |
| **Mapa de relaciones** | Grafo: un nodo por módulo con su conteo, flechas por relación con cardinalidad («412 productos → 18 categorías: 3 nuevas»). Los nodos con errores van en color de alerta. Al hacer clic en un nodo se abre su tabla. |
| **Estructura detectada** | Por archivo y hoja: rango leído, fila de encabezados, columnas a campos (con `decided_by` y confianza), columnas ignoradas y filas descartadas (totales, vacías). |
| **Tablas por módulo** | Una pestaña por módulo. Columnas = campos destino. Cada fila muestra su acción, su estado y su fila de origen («Hoja1!B14»). |
| **Lo no reconocido** | Tablas o columnas que no se pudieron asignar, con la opción de asignarlas a mano. |

### 4.2 Edición

- Edición en celda con el validador del campo; la fila se revalida al momento con `validateRows(subset)` del handler (no con `dryRun`, que opera sobre la sesión completa: `bulk-import.types.ts:338`). Si la celda editada es una clave (`matchKeys`), el subconjunto incluye las filas hermanas con la clave vieja y la nueva, para recalcular los duplicados dentro del archivo.
- Cambiar el mapeo de una columna o el módulo de una tabla vuelve a calcular solo esa tabla.
- Acciones masivas: excluir filas, aplicar un valor a la selección, buscar y reemplazar, y filtrar por estado (error, advertencia, nuevo, actualización).
- Toda edición sube la `revision` del run. **Confirmar exige la revisión actual**, así nunca se carga algo distinto de lo que se ve.
- Virtualización: la tabla pagina en el servidor por bloques de 200 (como `BULK_IMPORT_ATTACHMENT_PAGE_SIZE`, `B/domains/store/bulk-import/bulk-import.types.ts:8`).

### 4.3 Conflictos

| Conflicto | Detección | Resolución por defecto | Opciones |
|---|---|---|---|
| Duplicado contra la base | `matchKeys` del handler | Preguntar una vez por tabla | Actualizar, omitir, crear con sufijo, rechazar (`bulk-import.types.ts:47`) |
| Duplicado dentro del archivo | Misma clave en dos filas | Marcar ambas filas | Quedarse con la primera, la última o fusionar |
| Clave obligatoria faltante (SKU, documento) | `FieldSpec.required` | Error de fila | Generar (SKU automático), completar o excluir |
| Relación rota (categoría o proveedor inexistente) | `RelationResolver` | **Tarjeta de decisión obligatoria** «Se crearán 3 proveedores nuevos: …», con la lista visible y, por cada uno, la existente más parecida si la hay. Nada se crea sin esa confirmación (evita poblar la base con errores de tipeo) | Crear, vincular a una existente (selector) o dejar vacía |
| Relación ambigua («Bebidas» frente a «Bebidas frías») | Similitud ≥ 0,85 | Sugerir la existente | Vincular o crear |
| Tipo o formato inválido | Validador del campo | Error de fila | Editar o excluir |
| Variantes huérfanas | Lógica actual (`orphan_variant_policy`, `B/ai-engine/tools/domains/bulk-import.tools.ts:313`) | Preguntar | Las del handler |

Regla: las filas con error **no bloquean** la carga del resto. Al confirmar se ofrece «Cargar 441 válidas y descargar las 12 con error», salvo en un handler que exija todo o nada (contabilidad: un asiento descuadrado no se carga parcialmente).

---

## 5. Progreso (S6)

| Fase | Etapas visibles | Unidad de avance | Estimación |
|---|---|---|---|
| **Análisis** | Leyendo archivos → Detectando estructura → Clasificando → Relacionando → Validando | Bytes y páginas leídas; tablas clasificadas; filas validadas | Por etapa, con un costo base por tipo (hoja, página PDF, imagen), recalibrado cada 2 s con la velocidad real |
| **Precarga** | Preparando vista previa (dry-run por handler) | Filas validadas / total | Media móvil de filas/s |
| **Carga** | Una barra por módulo, en orden de dependencias | Filas aplicadas / total, con contadores de creadas, actualizadas y errores | Media móvil de filas/s por handler; se muestra a partir de la primera página |

- **Transporte:** el job publica `import.progress` en el bus SSE (`B/common/sse-bus/sse-bus.service.ts:12-54`) y el frontend lo escucha en el stream de notificaciones (`B/domains/store/notifications/notifications.controller.ts:188-213`). **Solo** por el subject dirigido del usuario que inició el run (`getOrCreateForUser(store_id, user_id)`, `:210-213`), **nunca** por el subject de tienda (`getOrCreate(store_id)`, `:205-207`), que es un broadcast a todo el personal y expondría nombres de archivo y conteos (por ejemplo, de una nómina). El evento lleva solo `public_id`, etapa, porcentaje y conteos; quien tenga `store:imports:read` y quiera ver el run de otro lo consulta por polling, que revalida el permiso. Respaldo: polling `GET store/imports/:public_id` con el backoff actual (`F/bulk-uploads/services/bulk-upload-job.service.ts:151`).
- **Tranquilidad:** el texto dice qué está pasando («Leyendo la página 4 de 12 del PDF»). El tiempo estimado se muestra como rango redondeado («unos 2 minutos»), nunca regresivo al segundo. Si una etapa supera dos veces su estimación, aparece el aviso «Está tardando más de lo normal; puedes salir, te avisaremos».
- **Segundo plano:** se puede salir de la pantalla; un indicador global muestra la importación activa y al terminar llega una notificación (`vendix-notifications-system`). Al volver, el run se retoma desde su estado.
- **Cancelación:**
  - En análisis o vista previa: inmediata, sin efectos; borra el staging.
  - En carga: se detiene al terminar la página actual (el lock y el heartbeat ya existen, `B/domains/store/bulk-import/services/bulk-import.service.ts:481`). El run queda `partial` y ofrece **deshacer lo aplicado** o **continuar**.
  - Si otra carga de la tienda tiene el lock (§2.1), el run queda «En cola: espera a que termine la importación #N», con su posición; el análisis no espera.

---

## 6. Costos de IA (S11, S12)

### 6.1 Modelo de costo por importación

```
costo = Σ llamadas_clasificador × precio_llamada
      + Σ tokens_LLM × precio_token            (solo PDF, imagen y texto libre)
      + 0                                      (reglas y caché)
```

Llamadas al clasificador por run (supuesto, con preguntas agrupadas por llamada):

| Caso | Tablas | Llamadas | LLM |
|---|---|---|---|
| Plantilla Vendix o exporte conocido | 1–3 | 0 | 0 |
| Excel ajeno limpio, 1 hoja | 1 | 1–2 (módulo y movimiento + columnas dudosas) | 0 |
| 3 archivos con relaciones | 3–5 | 4–8 | 0 |
| PDF de 10 páginas con lista de precios | 1 | 1–2 | ~10 páginas × extracción por visión |
| Foto de un cuaderno | 1 | 1 | 1 llamada de visión |

Techo por run (supuesto): 20 llamadas al clasificador. Si se supera, el resto se resuelve con el usuario. El precio por llamada de JEV **no se conoce desde el repo** porque el cliente no registra costo; el desarrollo debe capturarlo de la respuesta de OpenRouter (`usage`) o de la tabla del catálogo, y guardarlo en `import_runs.ai_usage` y `ai_engine_logs`.

**Orden de magnitud de tokens (estimación a calibrar en F0 con 20 archivos reales; no hay medición en el repo):**

| Llamada | Entrada | Salida | Nota |
|---|---|---|---|
| Clasificador JEV (`viaDecisions`) | 0,5–2 k (encabezados + 5 filas enmascaradas + criterios) | < 50 | Varias preguntas por llamada (§2.3) |
| Clasificador por `viaChat` (otro modelo) | 0,6–2,5 k (lo mismo + instrucciones de JSON estricto) | < 100; hasta ×2 si hay turno de reparación (`vex-classifier.service.ts:541-557`) | |
| Extracción de una página PDF o imagen (visión) | 1,5–3 k (imagen) + 0,5–1 k (esquema) | 0,5–2 k según filas por página | Lotes de filas como `AiExtractionService` |
| Texto libre a filas | ≈ tokens del texto + 0,5 k | ≈ 1,2 × filas × campos | |

Con estos rangos, un PDF de 10 páginas ronda 30–60 k tokens del pool; un Excel ajeno sin LLM, 2–10 k tokens del clasificador (fuera del pool, §6.2).

### 6.2 Vínculo con las cuotas del plan

**Mecánica única (corrige r1).** r1 mezclaba un `quotaKey` por run con la categoría `text_generation`; en el motor actual eso rompe el cobro: con `text_generation` el consumo es por llamada y en tokens (`perCall = true`, `effectiveUnits = tokens`, `B/ai-engine/ai-engine.service.ts:3162-3165`), el `requestId` es `${base}:${callId}` (`:3183-3187`) y `callId` es el `quotaKey` cuando existe (`:909`). Todas las llamadas del run tendrían el mismo `requestId` y la cuota del plan deduplicaría a cero todas menos la primera, mientras el pool (`poolCallId: callId` real, `:910-915`) sí sumaría todo. Se adopta **la mecánica de ai-ingest, sin variantes**:

| Pieza | Regla |
|---|---|
| Categoría de las aplicaciones de extracción del importador | **`async_queue`**, igual que todos los escáneres actuales (`customer_import_ocr`: `apps/backend/prisma/seeds/ai-engine-apps.seed.ts:910-911`; `inventory_count_ocr`: `:515-516`; `member_roster_ocr`: `:818-819`; migración `20260916000000_ai_engine_app_category_required/migration.sql:18-32`). Nunca `text_generation`. |
| `quotaKey` | Uno por run: `import:<public_id>`, pasado a `AiExtractionService` como hace ai-ingest (`B/common/ai-ingest/extraction/ai-extraction.service.ts:68-75,234,299`). |
| `request_id` base | Fijo por run en el snapshot del job (`import-run-<public_id>`, §2.2), así los reintentos y re-análisis del mismo run no vuelven a cobrar. |
| Cuota del plan | `async_queue` = 1 unidad por `requestId` (`ai-engine.service.ts:3166-3168`): **1 unidad por run** que use LLM, sin importar cuántas páginas. |
| Pool de IA de la tienda | Cuenta los **tokens reales de cada llamada** (`poolTokens` + `poolCallId: callId` propio, `:910-915,3131-3134`). Es lo que de verdad limita el costo. |
| Puertas antes de cada llamada | `runSubscriptionGate` (`:3013-3016`) ejecuta dos puertas: `runPlanGate` (`:3031-3103`), que **solo bloquea si `AI_GATE_ENFORCE=true`** (`:3092`), y `runAiPoolGate` (`:3024-3029`), que **bloquea siempre** que el pool de la tienda esté agotado (`AI_POOL_001`). |
| Clasificador (nivel K) | No pasa por `AIEngineService` (§2.3): no consume cuota ni pool. **[DECISIÓN Q1 = B provisional · 7-dic]** Solo el LLM (PDF, imágenes, texto libre) consume cuota del plan. El clasificador lo asume Vendix con un **tope diario por tienda** implementado con el patrón de contador Redis por período de `vendix-redis-quota` (clave `import:classifier:{store_id}:{YYYY-MM-DD UTC}`, incremento tras cada llamada exitosa, tope inicial 200 llamadas/día configurable en `metadata`) y un **techo global mensual de plataforma** (contador `import:classifier:global:{YYYY-MM}`, configurable en `metadata`) que **alerta** al acercarse. Al llegar a cualquiera de los dos topes, el gateway degrada a **U** (el usuario decide) sin error: nunca bloquea. |

- Antes de analizar un archivo que requiere LLM, la vista muestra «Este PDF usará IA: 1 uso de tu plan y unos N tokens de tu saldo de IA (te quedan M)».

### 6.3 Al agotarse

| Situación | Comportamiento |
|---|---|
| Pool agotado (`AI_POOL_001`, 429, con `resets_at`) o cuota del período (`SUBSCRIPTION_006`) (`B/common/errors/error-codes.ts:6805,6815`) | Las hojas y los formatos conocidos **siguen funcionando** (reglas, caché y mapeo manual). Los PDF e imágenes quedan «En espera de IA», con fecha de reinicio y opción de recarga (`B/domains/store/subscriptions/services/ai-topup.service.ts`). |
| Función no incluida en el plan (`SUBSCRIPTION_005`) | Igual: el importador determinista está disponible, la parte de IA se muestra bloqueada con su CTA de plan. **[DECISIÓN Q3 = B provisional · 7-dic]** Hojas, CSV, JSON, texto y `.docx` en **todos** los planes; PDF, imágenes y clasificación con IA (nivel K y L) solo en planes con IA. La regla vive en un único mapa de capacidades por plan. |
| Clasificador caído | Degradación a preguntas al usuario; nunca bloquea. |

Nota: `runPlanGate` (`ai-engine.service.ts:3031-3103`) solo bloquea si `AI_GATE_ENFORCE=true` (`:3092`); `runAiPoolGate` (`:3024-3029`) bloquea **siempre** con el pool agotado. El gateway debe comportarse bien con ambos valores del flag, y tratar `AI_POOL_001` como un caso normal (fila 1 de esta tabla), no como un error.

---

## 7. Seguridad multi-tenant (S12)

| Tema | Diseño |
|---|---|
| **Aislamiento** | Todas las tablas `import_*` (y la caché de tienda) llevan `store_id` y `organization_id` y se registran en la lista `store_scoped_models` de `StorePrismaService` (`B/prisma/services/store-prisma.service.ts:15-70`, donde ya está `bulk_upload_logs`; skill `vendix-prisma-scopes`). **Los dos workers (Análisis y Carga) construyen el contexto con `RequestContextService.runIsolated`** (`B/common/context/request-context.service.ts:54-68`), nunca con `run`: `run` escribe el estático `currentContext` (`:44,49-52`) que `getContext()` usa como respaldo cuando el ALS está vacío (`:73-75`), y otro worker o listener adoptaría en silencio el tenant del último job. El patrón a copiar es `B/domains/store/bulk-uploads/bulk-upload-jobs.processor.ts:37-47` (con `roles` y `permissions` en el snapshot), **no** `B/common/ai-scan-jobs/ai-scan.processor.ts:44-56` (usa `run` y no lleva permisos: deuda anotada en R11). Toda lectura del run comprueba tienda, organización y usuario o permiso (patrón de `ai-scan-job.service.ts:106-136`, `AI_QUEUE_002`). |
| **Permisos** | Permisos nuevos: `store:imports:use` (abrir el importador y analizar), `store:imports:read` (historial) y `store:imports:revert` (deshacer). **Además**, cada handler exige su permiso de escritura actual (`B/domains/store/bulk-import/bulk-import.types.ts:32-42`) **en la vista previa, otra vez al confirmar y otra vez en el worker** contra `snapshot.permissions` (§2.2), como hace hoy `hasBulkImportPermission`. Una tabla cuyo handler el usuario no puede escribir se muestra bloqueada con «No tienes permiso para crear proveedores». Visibilidad de menú por `panel_ui`, separada del permiso (§10.1, skill `vendix-panel-ui`). |
| **Archivos** | S3 con prefijo `imports/<org>/<store>/<public_id>/<sha256>`; nombre saneado (patrón de `ai-scan-job.service.ts:62-69`). **Cifrado:** `S3Service` no envía `ServerSideEncryption` hoy (depende del default del bucket); el gateway lo fija explícitamente (`AES256`) en sus `PutObject`, multipart y presign PUT, y T0.6 verifica el default del bucket con el runbook de `vendix-cloud-operations`. **Sin URL pública** (presign GET de 5 min solo para descargar el original desde el historial). **Memoria:** por encima de 5 MB la subida es presignada directa a S3 (§2.1, etapa 0), así `vendix_backend` no retiene en memoria los 100 MB de un run (los endpoints actuales usan `FileInterceptor` sin `storage`, es decir, en memoria: `B/domains/store/products/products-bulk.controller.ts:170`). |
| **Vida y borrado** | Staging (filas): se borra al completar + 7 días, o a las 24 h si no se confirma. Archivo original: se borra a los 30 días, re-descargable desde el historial mientras exista (**[DECISIÓN Q5 = B provisional · 7-dic]**), con un job de limpieza propio **y** una regla de ciclo de vida de S3 sobre `imports/` como red de seguridad (cambio de infraestructura: ver riesgos). Se conservan siempre el `sha256`, el nombre, el tamaño y el tipo para auditoría. También se corrige la deuda actual de temporales sin borrado: `ai-scans/`, `tmp/bulk-employees/`, `tmp/bulk-products/`, `tmp/bulk-adjustments/`, `tmp/bulk-images/` y `tmp/bulk-customers/` (citas en §1). |
| **Datos a terceros** | Al clasificador solo van encabezados + **hasta 5 filas de muestra enmascaradas** ([DECISIÓN Q8 = A provisional · 7-dic]): documentos, correos, teléfonos y nombres de personas se sustituyen por su forma (`[NIT-10]`, `[EMAIL]`, `[TELEFONO]`, `[NOMBRE]`). Los LLM de extracción reciben la página, como hoy los escáneres. |
| **Prompt injection** | Se reutiliza el detector actual (`bulk-import.types.ts:69`); el texto del archivo va siempre como dato (`state`) y nunca como instrucción del clasificador; los avisos se muestran en la vista previa. |
| **Abuso** | Rate limit por tienda (análisis simultáneos: 2; cargas simultáneas: 1, §2.1; runs nuevos por hora: 20, supuesto); un archivo con la misma huella mientras otro run está activo se rechaza (`bulk-file-fingerprint.util.ts:21-40`); ZIP con límite de descompresión y de entradas (*zip bomb*); xlsx con límite descomprimido (patrón de `attachment-text-extractor.ts:22`). |

---

## 8. Límites (supuestos de fase 1)

| Límite | Valor | Referencia actual |
|---|---|---|
| Archivos por run | 10 | Vex: 5 (`B/domains/store/vexi/ai-attachments.ts:22`) |
| Tamaño por archivo | 25 MB (hoja), **120 MB (PDF)**, 15 MB (imagen) | Productos 20 MB (`products-bulk.controller.ts:175`); escaneos 10–15 MB; conteo de inventario E3 acepta hoy **120 MB** (`inventory-adjustments.controller.ts:335`): no se retrocede respecto a ese flujo. El tope real de costo lo ponen las 50 páginas con IA, no los MB. |
| Tamaño total por run | 150 MB, siempre por subida presignada por encima de 5 MB (§7) | — |
| Filas totales por run | **50.000** ([DECISIÓN Q6 = B provisional · 7-dic]; constante única, se ajusta con la medición de F0; diseño preparado para crecer) | 10.000 por importador (`products-bulk.service.ts:65`) |
| Columnas por tabla | 200 | `sheet-parser.service.ts:32` |
| Hojas por libro | 20 | `attachment-text-extractor.ts:23` |
| Páginas PDF con IA | 50 por run | Clientes: 10 (`customer-ingest.profile.ts:794-801`) |
| Imágenes con IA | 20 por run | — |
| Tipos aceptados | xlsx, xls, ods, csv, tsv, txt, **docx**, json, xml (UBL, OFX/QFX), MT940, pdf, png, jpg, webp, heic, zip | `.docx` ya lo acepta Vex (`B/domains/store/vexi/attachment-text-extractor.ts:71-72`, `readDocxText`): se reutiliza y entra como clase `text` (tablas de Word o listas), para que un adjunto de Vex nunca falle al pasar al gateway |
| Tiempo de análisis | 10 min, en la cola `import-analyze` (§2.1), luego `failed` con lo parcial visible | — |
| Tiempo de carga | 1 h por run | Plazo del job: 1 h (`bulk-upload-job.types.ts`) |
| Vida del staging sin confirmar | 24 h | Redis: 1 h hoy (`bulk-import.types.ts:11`), insuficiente para revisar con calma |

Por encima del tope de filas, el usuario puede partir el archivo; el sistema no corta en silencio (patrón de `sheet-parser.service.ts:114-153`).

---

## 9. Deshacer y auditoría (S12)

### 9.1 Modelo (ilustrativo; requiere migración aditiva, sin tocar datos existentes)

- `import_runs`: el run (§2.2). `id Int @default(autoincrement())` + `public_id` UUID único; solo `public_id` sale del backend.
- `import_sources`: archivo, `sha256`, `s3_key`, tamaño, tipo detectado, `deleted_at`.
- `import_staging_rows`: `run_id`, `table_id`, `row_ref` («Hoja1!14»), `data jsonb`, `action`, `status` y `errors`. Temporal.
- `import_run_items`: **una fila por registro afectado**: `entity`, `entity_id`, `action (created|updated|stock_moved|posted|provisioned)`, `before jsonb` (solo para `updated`: los campos cambiados), `after_hash`, `receipt jsonb` (solo para `provisioned`, ver Empleados), `reverted_at`. Índices: `(run_id)` y **`(store_id, entity, entity_id)`** (para «Creado por la importación #123» en la ficha, §9.3). **Retención:** al vencer la ventana de deshacer (7 días) un job pone `before = null` y `receipt = null`; la fila queda (entidad, id, acción, fechas) como rastro de auditoría.
- `bulk_upload_logs` se mantiene como vista resumen del historial (una fila por run, `session_id = public_id`), para no romper la página actual (`apps/frontend/src/app/routes/private/store_admin.routes.ts:898`).

**Captura de `before` (corrige la contradicción de r1).** Los writers actuales devuelven por fila `{ row, status, id?, … }` (`B/domains/store/bulk-import/bulk-import.types.ts:290-299`) y no devuelven el estado anterior. Regla:
1. **La lógica de negocio de los writers no cambia** (validaciones, eventos contables, stock). Lo que sí se agrega está en el **adaptador**: antes de llamar a `applyPage` sobre las filas `update` de una página, el adaptador ejecuta `snapshotBefore(ids, campos_a_cambiar)` (§2.2) y, después, calcula `after_hash` con los ids que devuelve el writer.
2. La lectura previa y la escritura no están en la misma transacción (el writer abre la suya). La ventana se cierra con el lock de carga por tienda (§2.1, una carga a la vez) y con el `after_hash`: si al deshacer el registro ya no coincide, no se toca (§9.2). Riesgo residual (una edición manual entre la lectura y la escritura de la misma página, segundos) anotado como R12.
3. **Única extensión de writer:** `EmployeesBulkService` debe devolver, por fila, un **recibo de aprovisionamiento** (`user_created`, `store_user_created`, `role_ids_added`, `employee_id`), porque crea `users` (`B/domains/store/payroll/employees/employees-bulk.service.ts:980`) y aprovisiona `store_users` + rol en una transacción sin scope (`:1000-1035`) para usuarios nuevos **y existentes**. Es aditivo (un campo más en el resultado), no cambia qué escribe.

### 9.2 Deshacer ([DECISIÓN Q2 = A provisional · 7-dic]: completo, con control de dependencias)

Deshacer cubre **todo** (altas, actualizaciones, stock y asientos) durante 7 días, salvo lo que ya tenga movimientos posteriores (se informa y no se toca). Stock y contabilidad se revierten con ajuste o asiento compensatorio, **nunca borrando**.

| Acción original | Reversión | Bloqueo |
|---|---|---|
| `created` | Archivar o borrar suave (según la entidad) | Si el registro ya se usó (ventas, OC, asientos), no se toca y se informa |
| `updated` | Restaurar `before` | Si el registro cambió después (el hash de `after` no coincide), se omite y se informa |
| Stock | Ajuste compensatorio con motivo «Reversión de importación #N» (nunca se borra el ajuste) | Ninguno: el kardex queda trazable |
| Contable | Asiento de reversión (nunca se borra) | Período cerrado → bloqueo |
| `provisioned` (empleados) | Con el recibo: desactiva el empleado creado; borra **solo** las filas `store_users` y `user_roles` que este run creó; si el run creó el `users`, lo desactiva (nunca lo borra). **Nunca** toca roles ni accesos que el usuario ya tenía antes del run ni degrada una cuenta preexistente (dueño, administrador u otra tienda) | Si el empleado ya tiene nómina liquidada o el usuario inició sesión después del run, no se revierte el acceso y se informa para revisión manual |

- Ventana: 7 días ([DECISIÓN Q2 provisional · 7-dic]; constante única). Deshacer es en sí un job con progreso y deja su propio rastro.
- Deshacer parcial: por módulo («deshacer solo los precios»).

### 9.3 Auditoría

- `audit_logs` (`apps/backend/prisma/schema.prisma:596-609`; `B/common/audit/audit.service.ts:120`) recibe `import.started`, `import.confirmed`, `import.completed`, `import.cancelled` y `import.reverted`, con `resource = import_run`, `resource_id = import_runs.id` (Int, compatible con `resource_id Int?`, `:601`) y `metadata` = `public_id`, archivos (nombre y sha256), conteos, movimiento, origen (`ui`, `vex` o `api`) y `ai_usage`.
- Cada registro creado o actualizado guarda `import_run_id` en `import_run_items`; desde la ficha de un producto se puede ver «Creado por la importación #123 (inventario_siigo.xlsx), 4 dic, Rafael».
- Historial: **Configuración → Importador → Historial**, que reemplaza a «Historial de cargas», con filtros, descarga de errores, descarga del original (mientras exista) y deshacer.

---

## 10. UI/UX de alto nivel

### 10.1 Dónde vive

- **Ruta:** `/admin/settings/imports` (hija de `settings`, `apps/frontend/src/app/routes/private/store_admin.routes.ts:870`). Pestañas: **Nueva importación** e **Historial**. La ruta actual `/admin/settings/bulk-uploads` (`store_admin.routes.ts:898-901`) **redirige** a `/admin/settings/imports/history` para no romper enlaces guardados ni notificaciones viejas.
- **Menú y `panel_ui` (corrige r1).** La entrada «Historial de cargas» (`apps/frontend/src/app/private/layouts/store-admin/store-admin-menu-items.ts:881-888`) se renombra a **«Importador»** con la clave nueva `settings_imports`. Una clave que no existe en el `panel_ui` de la tienda oculta la hoja (`:881-883`), así que una clave nueva sin respaldo dejaría **sin menú a todas las tiendas ya creadas**. T0.2 registra la clave en los mismos puntos que `settings_print_formats`:

| Punto | Archivo (patrón de `settings_print_formats`) |
|---|---|
| Ruta del catálogo | `apps/frontend/src/app/shared/constants/store-module-catalog.constant.ts:219-221` |
| Módulo del catálogo de apps | `apps/frontend/src/app/shared/constants/app-modules.constant.ts:894-904` |
| Industrias (front y back) | `apps/frontend/src/app/shared/constants/module-industries.ts:217-220`; `apps/backend/src/common/access/module-industries.ts:217-220` (`'all'`) |
| `panel_ui` por defecto de tiendas nuevas | `apps/backend/src/common/services/default-panel-ui.service.ts:270-287`; `apps/backend/src/domains/store/settings/defaults/default-store-settings.ts:333-335`; `apps/backend/prisma/seeds/default-templates.seed.ts:358` |
| Roles | `apps/backend/src/common/utils/role-panel-defaults.util.ts:94-101` |
| **Respaldo para tiendas existentes** | `apps/frontend/src/app/core/services/menu-filter.service.ts:490-494`: entrada `Importador: ['settings_imports', 'settings_general', 'settings']`, igual que «Formatos de Impresión». Con eso, toda tienda que hoy ve «Historial de cargas» (por `settings_general`) ve «Importador» sin migración de datos. |

- **Desde cada módulo:** el botón «Importar» (icono `upload`) llama a `ImportLauncher.open({ module: 'products' })`, que navega a `/admin/settings/imports/new?context=products&return=/admin/products`. **Supuesto:** página completa y no modal, porque la vista previa necesita ancho para el mapa y las tablas. Al terminar ofrece «Volver a Productos». Los botones actuales están en `F/products/components/product-list/product-list.component.ts:154`, `F/customers/components/customer-list/customer-list.component.ts:165`, `F/payroll/pages/payroll-employees-page.component.ts:47`, `F/inventory/operations/stock-adjustments.component.ts:287` y `F/memberships/members/pages/members-list-page/members-list-page.component.ts:48`.

**Botones «Importar» por fase (tabla única; manda sobre cualquier otra lista):**

| Módulo | Hoy | F1 | F2 | F3 |
|---|---|---|---|---|
| Productos | Botón con modal propio (D1) | Abre el gateway | Imágenes ZIP (D2), precios | — |
| Clientes | Dos botones: Excel (D3) e IA (E1) | Un solo botón al gateway, con PDF/foto de E1 ([DECISIÓN Q10 = B provisional · 7-dic]) | — | — |
| Empleados | Botón con modal propio (D4) | Abre el gateway | — | — |
| Inventario · ajustes | Botón con modal propio (D5) + escáner de conteo (E3) | Abre el gateway, con conteo por foto de E3 ([DECISIÓN Q10 = B provisional · 7-dic]) | — | — |
| Socios | Botón al escáner (E2) | Abre el gateway (hojas y PDF/foto de E2, [DECISIÓN Q10 = B provisional · 7-dic]) | — | — |
| Proveedores | Sin botón (solo Vex) | **Nuevo** botón | — | — |
| Recetas, platos de menú, servicios, estaciones de servicio | Sin botón (solo Vex) | Importables desde Configuración → Importador y por Vex (sin botón propio) | **Nuevo** botón en cada lista | — |
| Inventario · seriales | Modal propio (D8) | — | Abre el gateway | — |
| Compras · POP y factura → OC | Modal POP (D9) y escáner (E4) | — | Abre el gateway (`document_lines` y `purchase`) | — |
| Remisiones · Excel del asistente | Lectura en el navegador (D10) | — | Abre el gateway en modo `document_lines` | — |
| Contabilidad (PUC, saldos, asientos, extractos) | Solo extractos (D7) | — | — | Abre el gateway ([DECISIÓN Q9 = B provisional · 7-dic]) |
| Gastos por lote, documentos recibidos XML, habitaciones, organización | E6, E12, F3, D6 | — | — | Abre el gateway |
- **Vex:** enlace profundo al mismo run (`/admin/settings/imports/:runId`).
- Frontend: Angular zoneless con signals (`vendix-zoneless-signals`), Soft UI (`vendix-ui-ux`), módulo estándar para el historial (`vendix-frontend-standard-module`) y `ResponsiveDataView` para las tablas (`vendix-frontend-data-display`).

### 10.2 Pantallas (flujo de 4 pasos con `app-steps-line`)

1. **Subir.** Una sola zona grande: «Suelta tus archivos o pega tus datos». Debajo, chips de formatos con iconos (`file-spreadsheet`, `file-text`, `image`, `braces`, `clipboard`; mapa con `sitemap`), un botón «Pegar texto» y el enlace «Descargar plantilla» (opcional, nunca obligatorio). Si hay contexto, se ve el chip «Importando en: Productos» (removible). Reutiliza y amplía `app-file-upload-dropzone` (`apps/frontend/src/app/shared/components/file-upload-dropzone/file-upload-dropzone.component.ts:13`) para varios archivos.
2. **Analizar.** Una tarjeta por archivo con su barra y etapa; una barra global con tiempo estimado; un indicador de IA (`sparkles`) solo si se usa.
3. **Revisar.** Diseño en tres zonas:
   - *Izquierda:* mapa de relaciones (nodos-módulo con conteos, aristas con cardinalidad; los nodos nuevos con borde punteado).
   - *Centro:* tarjetas de decisión pendientes arriba y la tabla del módulo seleccionado.
   - *Derecha (colapsable):* estructura detectada del archivo (columna → campo, con insignia del decisor).
   - *Barra inferior fija:* «12 errores · 2 decisiones pendientes · Cargar 441 registros».
   - En móvil (web responsive): el mapa se convierte en una lista de módulos y la tabla en tarjetas.
4. **Cargar y resultado.** Barras por módulo en orden de dependencias, contadores en vivo, «Detener». Al final: resumen, «Descargar errores», «Ver productos importados» (filtro por `import_run_id`) y «Deshacer».

**Iconos:** solo `app-icon` (Lucide registrado en `apps/frontend/src/app/shared/components/icon/icons.registry.ts:373+`). Ya existen `upload` (:550), `upload-cloud` (:534), `file-spreadsheet` (:655), `sparkles` (:489), `scan-line` (:659), `file-text` (:441) y `download` (:515). También existen y se reutilizan: `help-circle` (:508, ayuda y «no reconocido»), `clipboard` (:551, pegar texto), `sitemap` → `Network` (:789, mapa de relaciones) y `rotate-ccw` (:430, deshacer). Solo falta registrar `braces` (JSON). **Nunca emojis.**

**Referencias visuales:** el flujo de importación de **Flatfile** y **OneSchema** (mapeo con confianza y corrección en línea), el importador CSV de **Linear** (simplicidad y un solo paso por pantalla), **Airtable** (pegar texto y detectar tipos) y los *lineage graphs* de **dbt** (mapa de relaciones). Se toma la claridad, no la estética: el estilo es Soft UI de Vendix.

---

## 11. Fases de implementación

### 11.1 Fases

Cada fase se puede entregar y usar por sí sola. Las marcadas como alto riesgo llevan verificador independiente y RDD.

| Fase | Alcance | Resultado útil | Riesgo |
|---|---|---|---|
| **F0 · Cimientos** | Migración aditiva `import_*`; permisos `store:imports:*` + `panel_ui` `settings_imports` con respaldo (§10.1); prefijo S3 `imports/` con cifrado y borrado, y limpieza de los 6 prefijos temporales actuales; `ImportRun`; **cola `import-analyze`** y tipo `import` en `bulk-upload-jobs`, ambos con `runIsolated` y snapshot de roles/permisos (§2.1, §7); progreso por SSE dirigido al usuario; `ImportTargetHandler` sobre el contrato actual; adaptadores para los **8 handlers existentes** + ajustes de inventario; recibo de aprovisionamiento en `EmployeesBulkService` (§9.1). | Base sin UI todavía | Alto (migración, permisos, aislamiento) |
| **F1 · MVP del gateway** | Input único para **hojas, CSV, JSON, texto pegado y `.docx`** (varios archivos); cascada **R → C → K → U** con `import_classifier` (JEV) y caché de tienda; mapeo de columnas; movimientos `create/update/upsert/initial_stock/stock_count/stock_adjustment`; vista previa con mapa, tablas editables, `validateRows` y conflictos; carga ordenada; historial y auditoría; deshacer de `created`, `updated` y `provisioned`; botones de §10.1 (columna F1); Vex con `import_*` y deep link. **[DECISIÓN Q10 = B provisional · 7-dic]** además PDF/imagen **solo** para clientes, socios y conteo de inventario reutilizando los análisis de E1–E3 (nivel L con `async_queue`, §6.2); y, por la nota Q2↔Q10, deshacer de stock con ajuste compensatorio (§9.2). | **Reemplaza a D1, D3, D4, D5 y E1–E3** y da UI a proveedores, recetas, platos, servicios y estaciones | Alto (datos, inventario valorizado) |
| **F2 · Documentos e IA** | Nivel L genérico (PDF, imagen y texto libre para cualquier handler; [DECISIÓN Q10 = B provisional · 7-dic]); ZIP de imágenes (D2); compra desde factura (E4) a borrador de OC; seriales (D8); POP (D9) y Excel de remisiones (D10) en modo `document_lines`; actualización masiva de precios (OM1/OM2 por archivo); deshacer stock con compensación; primeras firmas del catálogo curado; **apagado** según §11.3. | Fotos, listas en PDF, factura → OC, líneas de documentos | Alto (stock, costos de IA) |
| **F3 · Contabilidad y organización** ([DECISIÓN Q9 = B provisional · 7-dic]: contabilidad en F3, no en F1, con validación todo-o-nada) | Saldos iniciales (contables, CxC y CxP), PUC, asientos, extractos (D7), documentos recibidos XML (E12), contexto de organización (D6, `vendix-operating-scope`), habitaciones (OM3), gastos por lote (E6) y listas de precio. | Migración completa desde otro sistema | Muy alto (fiscal, contable) |
| **F4 · Mundial** | Catálogo curado completo de exportes de terceros (Siigo, Alegra, World Office, Loggro, Shopify, WooCommerce, Square) con reporte de curación para superadmin (§2.3), importación programada desde URL o carpeta, API pública `POST /v1/imports`, validación semántica con el clasificador y multi-idioma de encabezados. | Diferencial de mercado | Medio |

**Nota del debate (Q2↔Q10), resuelta:** como Q10 = B mete el conteo por foto en F1, entra también en F1 el ajuste compensatorio de stock de §9.2 ([DECISIÓN Q2 + Q10 provisional · 7-dic]).

**Fuera de la primera entrega (F1):** PDF e imágenes genéricos (los de E1–E3 sí entran, Q10 = B), ZIP, líneas de documentos (POP, remisiones), contabilidad y fiscal, contexto de organización, deshacer contable (llega con F3; el de stock sí entra en F1 por la nota Q2↔Q10), catálogo curado, API pública y `apps/mobile` (nunca).

### 11.2 Tamaño

**Pronóstico de tamaño (orientativo):** F0 ≈ 1.500 líneas, F1 ≈ 4.500 (backend 2.000, frontend 2.500), F2 ≈ 3.000, F3 ≈ 3.500. Se entrega como cadena de PR de unas 400 líneas por unidad (`ask-on-risk`), con la migración de F0 en un commit aparte.

### 11.3 Matriz de apagado (todos los importadores)

Transición **[DECISIÓN Q4 = B provisional · 7-dic]**: convivencia de un ciclo con *feature flag* `imports.legacy_<tipo>` por tienda (el botón abre el gateway; lo viejo queda oculto y soporte lo reactiva por tienda) y se borra en la fase siguiente. Los flags viven en un único registro. «Flag» = el botón ya abre el gateway y lo viejo queda oculto pero operativo; «Apagado» = endpoint de archivo y modal retirados (los writers quedan, invocados solo por handlers). Si Rafael elige otra opción de Q4, solo se corren las columnas.

| Importador | Qué se apaga | F1 | F2 | F3 |
|---|---|---|---|---|
| D1 Productos | `upload/file`, `analyze`, `upload-session`, `DELETE session/:id`, `upload` y su modal | Flag | Apagado | — |
| D2 Imágenes ZIP | `store/products/bulk-images/*` y su modal | — | Migra + flag | Apagado |
| D3 Clientes (Excel) | `store/customers/bulk/upload`, `jobs` y el modal; parseo en navegador | Flag | Apagado | — |
| D4 Empleados | `store/payroll/employees/bulk/*` de archivo y modal | Flag | Apagado | — |
| D5 Ajustes de inventario | `bulk/upload`, `bulk/analyze`, `bulk/upload-session`, `DELETE bulk/session/:id`, `bulk/jobs` y modal (`batch` y `batch-complete` se quedan: no son de archivo) | Flag | Apagado | — |
| D6 Ajustes de organización | `POST organization/inventory/adjustments/bulk` (JSON) queda como API; su UI de carga pasa al gateway | — | — | Migra + flag |
| D7 Extractos bancarios | `transactions/import`, `import/preview` y `statement-import-modal` | — | — | Migra + flag (apagado un ciclo después) |
| D8 Seriales | `serial-bulk-load-modal` (el endpoint JSON `serial-numbers/bulk` queda como writer) | — | Migra + flag | Apagado |
| D9 POP | `pop-bulk-data-modal` y parseo en navegador (`check-lines` queda como writer de validación) | — | Migra + flag | Apagado |
| D10 Remisiones (Excel del asistente) | Lectura del Excel en `item-picker-step` y registro por cliente del tipo `dispatch_notes` | — | Migra + flag | Apagado |
| E1 Clientes IA | `store/customers/ai-import/*` y su modal | Migra + flag ([DECISIÓN Q10 = B provisional · 7-dic]) | Apagado | — |
| E2 Socios | `store/memberships/bulk-scan/*` | Migra + flag | Apagado | — |
| E3 Conteo de inventario | `scan/async` de ajustes | Migra + flag | Apagado | — |
| E4 Factura → OC | `scan`, `scan/async`, `scan/match`, `scan/confirm`, `scan/revalidate` **se quedan** para el flujo de una factura; el gateway los usa como extractor para lotes | — | Migra (lotes) | — |
| E6 Gastos por lote | El escaneo de un gasto se queda; el lote pasa al gateway | — | — | Migra |
| E12 Documentos recibidos | `POST scan` se queda para un documento; el lote XML pasa al gateway | — | — | Migra |
| `store/bulk-import/*` (Vex) | `POST map-columns`, `<entidad>/dry-run`, `<entidad>/apply`, `service-stations/apply` y herramientas `bulk_*` | Convive (Vex usa `import_*`; `bulk_*` sigue registrado tras flag) | Apagado (los handlers quedan dentro del gateway) | — |
| `bulk-upload-jobs` tipos viejos | `products`, `employees`, `inventory_adjustments`, `customers` y `ENQUEUE_PATHS` del frontend | Conviven | Solo queda `import` | — |
| `POST store/bulk-uploads` (registro por cliente) | Tipos `purchase_orders`, `customers`, `dispatch_notes` | Conviven | Se retira cuando D3, D9 y D10 están apagados | — |
| E5, E7–E11, G1–G3, OM1–OM8 | No se apagan: son por documento, configuración u operaciones sobre registros existentes (ver inventario) | — | — | — |


---

## 12. Riesgos y decisiones abiertas

### 12.1 Riesgos

| # | Riesgo | Mitigación |
|---|---|---|
| R1 | Cargar stock o costos con el movimiento equivocado distorsiona el inventario valorizado y la contabilidad | Los movimientos de alto impacto **siempre preguntan** (§3.2); ejemplo de efecto por opción; deshacer con compensación |
| R2 | Datos personales enviados a OpenRouter o JEV | Muestras enmascaradas (Q8); solo encabezados cuando basta |
| R3 | El staging en Postgres crece (50.000 filas × run) | Borrado a las 24 h o 7 días; `jsonb` sin índices pesados; cron de limpieza; medir en F1 |
| R4 | Los writers actuales no son idempotentes en todo (`customers` sin reintento: `bulk-upload-job.types.ts:38-43`) | Apply por página con `idempotency_key` (patrón existente) + `import_run_items` como fuente de verdad de lo aplicado |
| R5 | El clasificador inactivo o mal configurado en producción (`vex_classifier` se siembra `is_active:false` sin `config_id`: `apps/backend/prisma/seeds/agent-guardrail.application.ts:17-37`) | El gateway funciona sin él (R + C + U); la siembra de `import_classifier` documenta su configuración; alerta si está `unavailable` más del X % |
| R6 | La regla de ciclo de vida de S3 es un cambio de infraestructura (deploy) | Job de limpieza en la aplicación como mecanismo principal; la regla de S3 solo como red de seguridad, con su runbook (`vendix-cloud-operations`) |
| R7 | Romper flujos actuales al apagar importadores | Convivencia con *feature flag* durante un ciclo (Q4, matriz §11.3); la lógica de negocio de los writers no cambia (solo el recibo aditivo de empleados, §9.1); tests por handler; locks cruzados entre lo viejo y el gateway (§2.1) |
| R8 | El costo de IA crece sin control con PDF grandes | Techos por run (§8) y aviso previo de consumo (§6.2) |
| R9 | Deshacer un registro que ya tiene dependencias rompe la integridad | Control de dependencias y del hash de `after` antes de revertir (§9.2) |
| R10 | Rendimiento de la vista previa con 50.000 filas | Paginación en el servidor, revalidación incremental (`validateRows`) y virtualización |
| R11 | `ai-scan.processor.ts` usa `RequestContextService.run` (`B/common/ai-scan-jobs/ai-scan.processor.ts:45`) y puede dejar un tenant en el estático de respaldo (`request-context.service.ts:44,73-75`) para otros workers del mismo proceso | El gateway no lo copia (§7). Corregirlo (cambiar a `runIsolated`) es una línea fuera del alcance de este ODD: se propone como ticket aparte a Rafael, no se asume |
| R12 | La lectura de `before` y la escritura del writer no son atómicas (§9.1) | Una carga por tienda a la vez, `after_hash` al deshacer y ventana de segundos; si se observa en producción, mover la lectura dentro del writer del handler afectado |
| R13 | La cola `bulk-upload-jobs` tiene concurrencia global 2 (`bulk-upload-jobs.processor.ts:23-27`) compartida con los tipos viejos durante la convivencia; una carga del gateway de 1 h ocupa una ranura | Medir en F1; si hay espera, subir la concurrencia o mover el tipo `import` a una cola `import-apply` propia (el lock por tienda no cambia) |
| R14 | Al deshacer empleados se revoca un acceso que el usuario ya tenía | El recibo de aprovisionamiento distingue lo creado por el run de lo preexistente; solo se revierte lo creado (§9.2) |

### 12.2 Decisiones resueltas con criterio (supuestos)

1. Página completa, no modal (§10.1).
2. Staging en Postgres y no en Redis, por la edición prolongada y los 50.000 registros; Redis queda para locks e idempotencia.
3. Dos ejecutores: el análisis en una cola nueva `import-analyze` (hasta 2 por tienda) y la carga en `bulk-upload-jobs` con el tipo `import` (1 por tienda), ambos con `runIsolated` (§2.1, §7).
4. El clasificador se generaliza (clave parametrizable, varias preguntas por llamada) sin cambiar el comportamiento de Vex.
5. Umbrales de confianza 0,85 y 0,5 configurables en `metadata`, sin «margen con la segunda opción»; `confidence = null` se trata según §2.3.
6. Las filas con error no bloquean el resto, salvo en los handlers «todo o nada» (contabilidad).
7. F1 solo en contexto de tienda; organización en F3.
8. Los escáneres por documento (pago, RUT, DIAN, ruta, borrador de factura, remisión) **no** pasan por el gateway: no son cargas masivas, son configuración o un registro puntual.
9. Ventana de deshacer de 7 días.
10. Permisos nuevos `store:imports:{use,read,revert}` + el permiso de escritura de cada handler.
11. Cobro de IA con la mecánica de ai-ingest (`async_queue`, un `quotaKey` por run): 1 unidad del plan por run con LLM y tokens reales al pool (§6.2). El clasificador no se cobra (Q1 = B, §12.3).
12. Caché de firmas solo por tienda; entre tiendas, solo catálogo curado por superadmin (§2.3).
13. Progreso por SSE solo al usuario que inició el run (§5).
14. Líneas de documentos (POP, remisiones) usan el gateway en modo `document_lines`, que devuelve filas al asistente sin escribir (deriva de S7).
15. `.docx` aceptado, PDF hasta 120 MB por paridad con E3 (§8).

### 12.3 Decisiones de Rafael (provisionales · 7-dic)

Rafael ordenó desarrollar (2026-12-07 21:45) con las opciones **recomendadas**. Cada una vive en **un solo lugar** del código (constante, config o flag) para cambiarla barato.

| Q | Decisión | Dónde vive (único lugar) |
|---|---|---|
| Q1 = B | Cobro de IA: solo el LLM (PDF, imágenes, texto libre) consume cuota. El clasificador lo asume Vendix, con tope diario por tienda y techo global mensual de plataforma con alerta; al tope, degrada a decisión manual (nunca bloquea). | `metadata` de `import_classifier` (topes) |
| Q2 = A | Deshacer todo (altas, actualizaciones, stock, asientos) durante 7 días, salvo lo que ya tenga movimientos posteriores (se informa y no se toca). Stock/contabilidad con ajuste/asiento compensatorio, nunca borrando. | Constante de ventana de deshacer |
| Q3 = B | Todos los planes para hojas, CSV, JSON y texto; PDF, imágenes y clasificación con IA solo en planes con IA. | Mapa de capacidades por plan del importador |
| Q4 = B | Un ciclo con feature flag (botón abre el gateway, lo viejo oculto y reactivable por soporte por tienda); se borra en la fase siguiente. | Registro de flags `imports.legacy_<tipo>` |
| Q5 = B | Archivo original 30 días (re-descargable desde historial), luego se borra. | Constante de retención |
| Q6 = B | Tope 50.000 filas por importación en F1, diseño preparado para crecer; se ajusta con la medición de F0. | Constante de límites (§8) |
| Q7 = C | Vex confirma en el chat hasta 500 filas y sin decisiones de alto impacto; con más filas o con stock/contabilidad, enlace al Importador. | Constante de umbral de Vex |
| Q8 = A | Al clasificador externo: encabezados + hasta 5 filas de muestra enmascaradas (documentos, correos, teléfonos y nombres de personas → `[NIT-10]`, `[EMAIL]`, `[NOMBRE]`). | Constante de muestras + enmascarador |
| Q9 = B | Contabilidad en F3 (no en F1), con validación todo-o-nada. | Plan de fases |
| Q10 = B | F1 incluye hojas/CSV/JSON/texto/docx + PDF y fotos solo para clientes, socios y conteo de inventario (reutilizando E1–E3). PDF/fotos genéricos en F2. Por la nota Q2↔Q10, el ajuste compensatorio de stock de §9.2 entra en F1. | Plan de fases + extractores registrados |

---

## Tasks

Ruta por defecto: inline; se delega un escritor solo por paralelismo real entre unidades independientes (sopus: Sonnet escribe, Opus verifica el alto riesgo). ODD aprobado el 2026-12-07; el desglose en unidades de trabajo (PR) está en `UNITS.json` del orquestador.

| ID | S# | Tarea | Ruta | Riesgo | Estado |
|---|---|---|---|---|---|
| T0.1 | S12 | Migración aditiva `import_runs` (`id Int` + `public_id`), `import_sources`, `import_staging_rows`, `import_run_items` (índice `(store_id, entity, entity_id)`) y caché de tienda + registro en `store_scoped_models` (skill `vendix-prisma-migrations`) | inline | Alto (1) | pendiente |
| T0.2 | S12 | Permisos `store:imports:*` y su siembra + `panel_ui` `settings_imports` en los 7 puntos de §10.1, con respaldo `['settings_imports', 'settings_general', 'settings']` en `MenuFilterService` y redirección de `/admin/settings/bulk-uploads` | inline | Alto (2) | pendiente |
| T0.3 | S4, S10 | Cliente de clasificador parametrizable (varias preguntas por llamada, `confidence: number \| null`, opción `uncertain`) + aplicación `import_classifier` sembrada inactiva + tope diario Redis por tienda; aplicaciones de extracción del importador en `async_queue` | inline | Medio | pendiente |
| T0.4 | S4, S7 | `ImportTargetHandler` (`validateRows`, `snapshotBefore`, `revert`) + adaptadores de los 8 handlers + ajustes de inventario + recibo de aprovisionamiento de `EmployeesBulkService` | delegado (paralelo por handler) | Alto (1) | pendiente |
| T0.5 | S6 | Run; cola `import-analyze` (2 por tienda) y tipo `import` en `bulk-upload-jobs` (1 por tienda) con `runIsolated` + snapshot de roles/permisos y locks cruzados con los tipos viejos; progreso SSE dirigido al usuario + polling; cancelación | inline | Alto (2, 4: aislamiento y concurrencia) | pendiente |
| T0.6 | S12 | S3 `imports/` con SSE explícito y presign PUT, borrado de archivos y staging, retención de `before`, limpieza de `ai-scans/`, `tmp/bulk-employees/`, `tmp/bulk-products/`, `tmp/bulk-adjustments/`, `tmp/bulk-images/` y `tmp/bulk-customers/` | inline | Alto (5) | pendiente |
| T1.1 | S3, S4 | Extractores sheet/csv/json/texto/docx + normalizador + extractores de E1–E3 (PDF/foto de clientes, socios y conteo; [DECISIÓN Q10 = B provisional · 7-dic]) | delegado (paralelo con T1.2) | Medio | pendiente |
| T1.2 | S4, S10, S11 | Cascada R→C→K→U, caché de tienda, `RelationResolver`, grafo | delegado | Medio | pendiente |
| T1.3 | S8 | Movimientos y tarjetas de decisión | inline | Alto (1) | pendiente |
| T1.4 | S5 | API de staging editable con revisiones y conflictos | inline | Medio | pendiente |
| T1.5 | S5, S6 | UI: subir, analizar, revisar (mapa y tablas) y cargar | delegado (frontend) | Medio | pendiente |
| T1.6 | S2 | Botones «Importar» de la columna F1 de §10.1 (Productos, Clientes, Empleados, Inventario · ajustes, Socios y Proveedores) + `ImportLauncher` + ruta | inline | Bajo | pendiente |
| T1.7 | S2 | Vex: herramientas `import_*`, playbook único, deep link | inline | Medio (3) | pendiente |
| T1.8 | S12 | Historial, auditoría y deshacer (`created`/`updated`/`provisioned` + stock con ajuste compensatorio, [DECISIÓN Q2 + Q10 provisional · 7-dic]) | inline | Alto (1, 2: accesos de empleados) | pendiente |
| T1.9 | S7, S13 | Flags de convivencia de la columna F1 de §11.3 + prueba de arquitectura contra nuevos importadores | inline | Bajo | pendiente |
| T2.x | S3, S7 | Nivel L genérico, ZIP, OC, seriales, POP y remisiones (`document_lines`), precios, deshacer de stock, apagado de la columna F2 de §11.3 | por definir al cerrar F1 | Alto | pendiente |
| T3.x | S7 | Contabilidad y fiscal, organización, extractos, XML | por definir | Muy alto | pendiente |

Verificación por task: el spec del handler o servicio tocado (`npm run test:path -w apps/backend -- src/domains/store/imports/<ruta>`), `curl` con el usuario seed contra `store/imports` y Playwright contra el vhost para la UI (skill `how-to-test`). Tras tocar un `*.module.ts`: `npm run prisma-singleton:audit`.

---

## Log

- **L1 (2026-12-04, pedido de Rafael, textual en el encargo):** «MÓDULO DE IMPORTACIÓN INTELIGENTE, no "un módulo bárbaro donde se suben cosas". Vive como submódulo de Configuración, pero cada módulo (productos, clientes, inventario, proveedores, contabilidad…) tiene su botón «Importar» que abre el mismo importador con el contexto ya puesto. Vex también puede usarlo. Un único input que acepte cualquier tipo de dato: Excel, CSV, PDF, imágenes, JSON, texto pegado, exportes de otros sistemas. Uno o varios archivos a la vez. Funciona como GATEWAY: detecta qué tipo de dato es y cómo procesarlo. Combina IA, análisis directo de datos y clasificadores rápidos. Categoriza, reformatea, reorganiza y estructura datos desordenados según los módulos de Vendix y sus relaciones. Preview completa antes de cargar: mapa de relaciones, estructura detectada, tablas de registros por módulo, todo lo encontrado en los archivos. Todo editable antes de confirmar. Progreso visible siempre: análisis, precarga y carga, con barras y tiempo estimado que tranquilicen. ALCANCE GLOBAL: TODAS las operaciones masivas actuales o futuras de los módulos deben usar y soportar ESTE único input. Nada de importadores sueltos por módulo. El sistema detecta el tipo de movimiento (alta, actualización, ajuste de inventario, carga de saldos, etc.). Si no puede determinarlo con certeza, muestra las opciones posibles para que el usuario elija. «mundial»: será LA funcionalidad principal de Vendix.»
- **L2 (2026-12-03, corrección de Rafael sobre clasificadores):** se refiere a JEV (`typesafe/jev-1.14`) vía OpenRouter Decisions API (fila `vex_classifier`) o un equivalente; clasificador barato, configurable en `ai_engine_applications`, sin fijar modelo; cascada reglas → caché → clasificador → LLM → usuario; evaluar usos adicionales y costo por importación.
- **L3 (2026-12-04, arquitecto):** la base pedida `db7632dad` iba 153 commits por delante del `develop` local (`a6dae5aaf`). Se leyó un snapshot de solo lectura (`git archive` a `/tmp/vendix-db7632`) sin tocar el repo. Hubo tres exploraciones (backend, frontend + Vex, infraestructura de IA) y verificación puntual de sus citas. Hallazgos clave: tres frameworks reutilizables, el clasificador con clave fija y una pregunta por llamada, temporales de S3 sin borrado y ningún importador contable.
- **L4 (2026-12-04, revisión r1):** `REVIEW-ODD-r1.md`, 68/100, no aprueba (2 P0, 8 P1). Corregido en r2; detalle en «Cambios r1→r2».
- **L5 (2026-12-04):** debate del ODD (abogado del diablo + arquitecto): APROBAR CON CAMBIOS; aplicados a Q1, Q6, Q7, Q8 y Q10 (nota Q2↔Q10).
- **L6 (2026-12-07 21:45, Rafael):** ordena desarrollar sin contestar aún Q1–Q10; se arranca con las recomendadas (§12.3), marcadas `[DECISIÓN Qn provisional · 7-dic]`. Status: APROBADO para desarrollo.

---

## Cambios r1→r2

Respuesta a `REVIEW-ODD-r1.md` (68/100, no aprueba). Cada cita nueva se verificó contra `db7632dad` con `git show` / `git grep`, sin checkout.

| Hallazgo | Qué cambió (sección) | Estado |
|---|---|---|
| **P0-1** `run` en lugar de `runIsolated` | §1 (fila nueva), §2.1 (etapa 8 y tabla de ejecutores), §2.2 (`ImportJobSnapshot` con `roles`, `permissions` y `request_id`; revalidación por handler en el worker), §7 Aislamiento y Permisos, R11, T0.5. Patrón: `bulk-upload-jobs.processor.ts:37-47`; motivo: `request-context.service.ts:44,49-52,54-68,73-75`. | Resuelto. R11 deja anotado que `ai-scan.processor.ts:45` sigue usando `run`; corregirlo queda como ticket aparte propuesto a Rafael, no se asume. |
| **P0-2** Cuota IA inconsistente y citas de puertas | §6.2 reescrito: una sola mecánica, la de ai-ingest (`async_queue`, `quotaKey = import:<public_id>`, `request_id` fijo por run → 1 unidad del plan por run, tokens reales al pool por `poolCallId`). Citas: `ai-engine.service.ts:909,910-915,3131-3134,3162-3168,3183-3187`; puertas `runSubscriptionGate` :3013-3016, `runPlanGate` :3031-3103 (solo bloquea con `AI_GATE_ENFORCE`, :3092), `runAiPoolGate` :3024-3029 (siempre). §6.3 nota corregida. Las apps de escáner ya son `async_queue` (`ai-engine-apps.seed.ts:515-516,818-819,910-911`). | Resuelto. Se eligió `async_queue` y no `text_generation` por lote porque es lo que ya usan todos los escáneres y no crea un segundo modelo de cobro. |
| **P1-1** Confianza y margen del clasificador | §2.2 (`confidence: number \| null`), §2.3 tabla de regla por confianza y por impacto, opción `uncertain`, se elimina el margen; §12.2 punto 5; T0.3. | Resuelto, con una discrepancia parcial: **no** se amplía el JSON de `viaChat` para pedir una confianza autodeclarada (opción «a» de la revisión), porque daría falsa precisión; se usa la regla explícita para `null` (opción «b»). Evidencia: `vex-classifier.service.ts:505-510,546-547`. |
| **P1-2** Falta `dispatch_notes` y matriz incompleta | Inventario: D10 nuevo (`item-picker-step.component.ts:1000-1065`, `dispatch-note-bulk-upload.util.ts:1-49`, `bulk-upload-log.types.ts:9-25,35-39,76-77`), OM7 (remisiones en lote) y OM8 (`org-accounts-payable.controller.ts:102-103`); D7 alineado a **F3** en ambos documentos; ODD §11.3 matriz de apagado de todos los importadores, incluidos D2, D8, D9, D10, E1–E4, E6, E12, `store/bulk-import/*`, tipos viejos de `bulk-upload-jobs` y `POST store/bulk-uploads`; §3.1 movimiento `document_lines`; §2.5 fila de `store/bulk-import/*`. | Resuelto. La familia F del inventario pasa a llamarse **OM** para no confundirla con las fases. |
| **P1-3** PDF e imágenes fuera de F1 sin preguntar | `PREGUNTAS-ICFES.md` **Q10** (A–D, recomendada B); §11.1 F1/F2 y §11.3 condicionadas a Q10; §10.1 tabla de botones; T1.1. | Resuelto: queda como decisión de Rafael. Revisión de otras decisiones asumidas: Q4 reformulada (P3-3); las demás asunciones de §12.2 son técnicas o derivan de S7. |
| **P1-4** Concurrencia y cola de Análisis | §2.1 tabla de ejecutores: `import-analyze` (hasta 2 por tienda) separado de Carga en `bulk-upload-jobs` tipo `import` (1 por tienda, lock `bulk-upload-job-lock.service.ts:13-38`) + locks cruzados con los tipos viejos; §5 estado «En cola»; §7 Abuso; §8; §12.2 punto 3; R13 (concurrencia global 2, `bulk-upload-jobs.processor.ts:23-27`); T0.5. | Resuelto. |
| **P1-5** «Los writers no cambian» vs `before`; deshacer empleados | §2.2 `snapshotBefore`; §9.1 contrato de captura (lectura previa en el adaptador, `after_hash`, una carga por tienda) y única extensión aditiva: recibo de aprovisionamiento de `EmployeesBulkService` (`employees-bulk.service.ts:980,1000-1035`); §9.2 fila `provisioned`; R7, R12, R14; T0.4, T1.8. | Resuelto. Precisión: la **lógica de negocio** de los writers no cambia (y así lo dice ahora R7); lo nuevo vive en el adaptador, salvo el recibo de empleados. Los writers ya devuelven `id` y `status` por fila (`bulk-import.types.ts:290-299`), así que no hace falta tocarlos para `created`. |
| **P1-6** `settings_imports` ocultaría el menú | §10.1: tabla con los 7 puntos de registro (catálogo, módulos, industrias front/back, `panel_ui` por defecto, roles, seed) y respaldo `['settings_imports', 'settings_general', 'settings']` en `menu-filter.service.ts:490-494`; redirección de `/admin/settings/bulk-uploads` (`store_admin.routes.ts:898-901`); T0.2. | Resuelto. La revisión pedía 3 puntos; en `db7632dad` hay 7 donde se registra `settings_print_formats` (`default-panel-ui.service.ts:287`, `role-panel-defaults.util.ts:101`, `module-industries.ts:220` ×2, `app-modules.constant.ts:904`, `store-module-catalog.constant.ts:221`, `default-store-settings.ts:334`) y se incluyen todos. |
| **P1-7** Caché global entre tiendas | §2.3 cascada y bloque «Catálogo curado»: sin promoción automática; caché solo de tienda; reporte de curación para superadmin (coincidencia exacta en ≥ 5 tiendas, vocabulario genérico); tabla de usos; §11.1 F2/F4; §12.2 punto 12. | Resuelto. |
| **P1-8** Citas inexactas | (1) E4: `scan` :257, `scan/match` :304, `scan/confirm` :314, `scan/async` :348, `scan/revalidate` :468; apps `invoice_ocr` / `invoice_ocr_ingredient` (`invoice-scanner.service.ts:160-162,227`). (2) E12: `received_document_ocr` (`system-app-keys.ts:46`), `async_queue` (:161), cola propia. (3) Perfiles: 10 archivos, solo `customers` registrado (`customer-ai-import.service.ts:127`). (4) Prefijos S3: los 5 `tmp/bulk-*` en §1, §7, T0.6 e inventario. (5) `store_scoped_models` `store-prisma.service.ts:15-70`. Además D4 `:578` → `:579`. | Resuelto. Ampliación: la revisión no listaba `tmp/bulk-customers/` (`customers-bulk-job.handler.ts:42`); se añadió. |
| P2-1 SSE broadcast | §5: solo subject por usuario (`notifications.controller.ts:210-213`), nunca el de tienda (:205-207); payload mínimo. | Resuelto. |
| P2-2 Botones por fase | §10.1 tabla única por fase; T1.6; inventario §6. | Resuelto. |
| P2-3 `.docx` y 120 MB | §8: `.docx` vía `readDocxText` (`attachment-text-extractor.ts:71-72`); PDF hasta 120 MB por paridad con E3 (`inventory-adjustments.controller.ts:335`), total 150 MB. | Resuelto. |
| P2-4 Memoria, SSE de S3, adjuntos de Vex | §2.1 etapa 0 (presign PUT nuevo; hoy solo GET, `s3.service.ts:424-441`; copia desde `VexiAttachmentsService.read()` :296 con `requireRecord` :516-536); §7 Archivos (`AES256` explícito, `FileInterceptor` en memoria `products-bulk.controller.ts:170`). | Resuelto. La revisión citaba `read()` en :277; está en :296. |
| P2-5 Tokens y tope diario | §6.1 tabla de órdenes de magnitud (estimación a calibrar en F0, no medida); §6.2 tope diario con contador Redis de `vendix-redis-quota` y degradación a U. | Resuelto como estimación; la medición real queda en F0. |
| P2-6 `resource_id` Int, retención e índice | §2.2 `id Int` + `public_id`; §9.1 índice `(store_id, entity, entity_id)` y purga de `before`/`receipt` a los 7 días; §9.3; T0.1. | Resuelto. |
| P2-7 Revalidación y creación de relaciones | §2.2 `validateRows`; §4.2; §4.3 tarjeta obligatoria antes de crear entidades relacionadas. | Resuelto. |
| P3-1 Referencia `§2.9` | Inventario §6 reescrito; apunta a ODD §2.5 y §11.3. | Resuelto. |
| P3-2 Iconos ya registrados | §10.2: se reutilizan `help-circle` (:508), `clipboard` (:551), `sitemap` (:789) y `rotate-ccw` (:430); solo falta `braces`. | Resuelto. |
| P3-3 Q4 con opciones contra S7 | `PREGUNTAS-ICFES.md` Q4: cuatro opciones de transición que terminan todas en un solo importador. | Resuelto. |
