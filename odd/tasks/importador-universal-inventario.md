# Inventario de importadores y cargas masivas — Vendix

Base: `develop` en `db7632dad` (2026-12-04). Todas las rutas son relativas a la raíz del repo. `B` = `apps/backend/src`, `F` = `apps/frontend/src/app/private/modules/store`. Se leyó de un snapshot (`git archive db7632dad`); el árbol local estaba 153 commits atrás.

Convención de destino («Migración al gateway»):
- **Adaptador**: la lógica de escritura se conserva y pasa a ser un *handler* del gateway; se retiran solo su endpoint de archivo y su modal.
- **Absorber**: el flujo de IA o parseo se vuelve un *extractor* o *perfil* del gateway.
- **Fuera de alcance**: es una operación masiva sobre registros existentes, no una ingesta de datos, o es configuración puntual. Se queda donde está, con un enlace opcional.

## Resumen

| # | Familia | Importadores | Destino |
|---|---|---|---|
| A | Framework Vex `store/bulk-import` (sesiones en Redis) | 8 entidades + estaciones de servicio | **Núcleo del gateway**: se convierte en el registro de handlers |
| B | Framework de jobs durables `bulk-uploads` | 4 tipos de job + bitácora | **Núcleo del gateway**: cola, bloqueo y bitácora |
| C | Framework de escaneos IA `ai-scan-jobs` / `ai-ingest` | 11 tipos de escaneo | **Núcleo del gateway**: extractores PDF e imagen |
| D | Importadores tabulares por módulo | 10 | Adaptador |
| E | Escáneres de documentos con IA | 12 | Absorber los de datos maestros; los de un solo documento se quedan |
| OM | Operaciones masivas sobre registros existentes (antes «familia F»; se renombra para no confundirla con las fases F0–F4) | 8 | Fuera de alcance de la fase 1 |

**Total inventariado: 36 puntos de entrada** (r2): 3 frameworks, 22 importadores de datos (10 tabulares y 12 escáneres IA), 3 importadores de configuración (JSON o URL) y 8 operaciones masivas. A eso se suman 5 entidades que hoy solo carga Vex dentro del framework A (proveedores, recetas, platos, servicios y estaciones).

## 1. Frameworks existentes (los cimientos)

### A. Bulk-import de Vex (`store/bulk-import`)

| Aspecto | Hoy | Evidencia |
|---|---|---|
| Controlador | `POST map-columns`, `GET sessions/:id` y `POST <entidad>/dry-run` + `POST <entidad>/apply` para products, customers, suppliers, menu-items, recipes, services, employees y memberships, más `service-stations/apply` | `B/domains/store/bulk-import/bulk-import.controller.ts:35,46,56,67-337,269` |
| Entrada | `attachment_id` (adjunto del chat) o `rows` JSON; no recibe multipart | `B/domains/store/bulk-import/services/bulk-import.service.ts:881-889` |
| Contrato del handler | `BulkImportEntityHandler { entity, defaultUploadType, defaultApplyEndpoint, requiredPermission, dryRun(), applyPage() }` | `B/domains/store/bulk-import/bulk-import.types.ts:332-345` |
| Registro | `registerHandler` para 8 handlers | `B/domains/store/bulk-import/bulk-import.module.ts:83-90` |
| Modos de movimiento | `create`, `update`, `upsert`; unicidad `reject`, `suffix`, `skip`, `update` | `bulk-import.types.ts:44,47` |
| Mapeo de columnas | Determinista, en tres capas (mapeo explícito, sinónimos ES, inferencia por contenido); marca contenido con instrucciones (*prompt injection*); **no usa IA** | `services/bulk-column-mapper.service.ts:769`, `bulk-import.types.ts:69` |
| Sesión | Redis `vex:bulk-import:session:{store}:{user}:{id}`, TTL 3600 s | `bulk-import.types.ts:11`, `services/bulk-import-session.service.ts:44-58` |
| Límite | 500 filas por operación, con ventanas `row_offset`/`row_limit`; las importaciones fiscales desde el chat tienen tope de archivo completo | `bulk-import.types.ts:5`, `dto/bulk-import.dto.ts:50,79`, `bulk-import.service.ts:232-247` |
| Apply | Lock de 120 s con heartbeat; idempotente por `idempotency_key` o `session:offset:limit`; vuelve a comprobar el permiso del endpoint | `bulk-import-session.service.ts:17`, `bulk-import.service.ts:452-453,481`, `bulk-import.types.ts:32-42` |
| Bitácora | Una fila en `bulk_upload_logs` por `session_id` | `bulk-import.service.ts:315,698` |
| Herramientas Vex | `bulk_map_columns`, `bulk_session_status` y `bulk_<entidad>` (solo lectura); el apply se hace con `write_endpoint` tras aprobar la tarjeta | `B/ai-engine/tools/domains/bulk-import.tools.ts:195-198,203,277,313-403` |
| Playbooks | `carga-masiva-{clientes,empleados,platos,productos,proveedores,recetas,servicios,socios}.md` | `B/ai-engine/playbooks/content/`; flujo en `carga-masiva-productos.md:239-262` |

### B. Jobs durables y bitácora (`store/bulk-uploads`)

| Aspecto | Hoy | Evidencia |
|---|---|---|
| Controlador | `GET /`, `POST check-duplicate`, `POST /` (tipos registrados por el cliente), `GET jobs/active`, `GET jobs/:id`, `GET jobs/:id/results`, `POST jobs/:id/retry`, `GET :id` | `B/domains/store/bulk-uploads/bulk-upload-logs.controller.ts:43,58,75,96,114,123,135,149,162` |
| Modelo | `bulk_upload_logs`: tipo, archivo, hash, sesión, contadores, estado y `result_reference`. No guarda el archivo, el detalle por fila ni datos para revertir | `apps/backend/prisma/schema.prisma:2696-2721` |
| Huella | Hoja de cálculo: hash del contenido normalizado; otros formatos: hash de bytes; se compara por tienda y tipo | `B/domains/store/bulk-uploads/bulk-file-fingerprint.util.ts:21-40` |
| Cola | BullMQ `bulk-upload-jobs`; 4 tipos (products, employees, inventory_adjustments, customers); lotes de 100; 3 reintentos (2/4/8 s); plazo de 1 h; lock por tienda y tipo de 70 min; resultados guardados 7 días | `bulk-upload-job.types.ts:11-43` |
| Permisos | 15 tipos mapeados a permisos | `bulk-upload-log.types.ts:66-82` |
| Frontend | `bulk-upload-job.service.ts` encola y hace polling con backoff de 1→2→4→10 s (sin SSE); timeout de 65 min | `F/bulk-uploads/services/bulk-upload-job.service.ts:21-30,151` |
| Historial | Página «Historial de cargas» en Configuración | `apps/frontend/src/app/routes/private/store_admin.routes.ts:898`, `apps/frontend/src/app/private/layouts/store-admin/store-admin-menu-items.ts:882-888` |

### C. Escaneos IA (`ai-scan-jobs` + `ai-ingest`)

| Aspecto | Hoy | Evidencia |
|---|---|---|
| Tipos | rut, dian_habilitation, dian_resolution, route_sheet, inventory_count, member_roster, customer_import, product_image_enhance/generate, invoice_draft, data_collection_template | `B/common/ai-scan-jobs/interfaces/ai-scan-job.interface.ts:7-19` |
| Cola | BullMQ `ai-scan`, concurrencia 3, `attempts:2`, jobs completados guardados 2 h; los archivos viajan como claves S3 | `ai-scan.processor.ts:19`, `ai-scan-job.service.ts:22,31,88` |
| Contexto | El job lleva `store_id/org/user/request_id` (sin roles ni permisos) y se ejecuta dentro de `RequestContextService.run`, que escribe el estático de respaldo `currentContext`. **El gateway no copia este patrón**: usa `runIsolated` como `bulk-upload-jobs.processor.ts:37-47` (ODD §7, R11) | `ai-scan.processor.ts:44-56`; `B/common/context/request-context.service.ts:44-75` |
| Polling | `GET ai-scan-jobs/:jobId` sin `@Permissions`; comprueba usuario, organización y tienda | `ai-scan-jobs.controller.ts:10,14`, `ai-scan-job.service.ts:106-136` |
| Ingesta | `SheetParserService` (xlsx/xls/csv, sin IA, máx. 200 columnas), `DocumentPagesService` (pdfjs + canvas), `image-prep` (sharp), `AiExtractionService` por lotes, `ingest-file.detector` (`sheet`, `pdf`, `image`) | `B/common/ai-ingest/sheets/sheet-parser.service.ts:2,11,32,114-153`, `documents/document-pages.service.ts:2,303`, `images/image-prep.ts:7`, `ingest-file.detector.ts:10-11` |
| Perfiles | **10** archivos `*-ingest.profile.ts` (clientes, socios, conteo de inventario, factura de compra, gasto, planilla de ruta, RUT, habilitación DIAN, resolución DIAN y borrador de factura; `products` y `data_collection_template` no tienen perfil). **Solo `customers` se registra** en `IngestProfileRegistry` (`B/domains/store/customers/ai-import/customer-ai-import.service.ts:127`); los demás los usan sus servicios directamente. Límites propios, por ejemplo clientes: hoja 5 MB, PDF/imagen 10 MB, 10 páginas, 50 filas por lote IA | `profiles/ingest-profile.interface.ts:10-23`, `profiles/registry.ts:9`, `customer-ingest.profile.ts:794-801` |
| Almacenamiento temporal | `ai-scans/<org>/store-<id>/<kind>/<ts>-<name>`; **sin regla de ciclo de vida ni borrado**. Igual pasa con `tmp/bulk-products/` (`products-bulk.service.ts:125,1941`), `tmp/bulk-adjustments/` (`inventory-adjustments-bulk.service.ts:382`), `tmp/bulk-images/` (`products-bulk-image.service.ts:325`), `tmp/bulk-employees/` (`employees-bulk.service.ts:579`) y `tmp/bulk-customers/` (`customers-bulk-job.handler.ts:42`) | `ai-scan-job.service.ts:50`, `ai-ingest/documents/queued-document.ts:73-86` |

## 2. Importadores tabulares (familia D)

| # | Importador | Endpoint (archivo:línea) | Formato y límites | Parseo, validación y preview | Qué escribe | Permiso | Ejecución y auditoría | Migración al gateway |
|---|---|---|---|---|---|---|---|---|
| D1 | Productos | `store/products/bulk`: `upload` :65, `template/download` :100, `export` :137, `upload/file` :168, `analyze` :231, `upload-session` :274, `DELETE session/:id` :347, `jobs` :367 (`B/domains/store/products/products-bulk.controller.ts`) | xlsx/csv, 20 MB (:175), máx. 10.000 (`products-bulk.service.ts:65`), páginas de 100 | `XLSX.read` (:468); `analyze` = dry-run con archivo en S3; ack de carga inicial (`:2438,3714`) | Productos y variantes (:3766-3795), marcas y categorías (:4191,4226), stock inicial vía `createAdjustment` `initial_load` (:987) + evento contable (:965) | `store:products:create`; plantilla `store:products:bulk:template`; export `store:products:read` | Síncrono por páginas o job `products`; bitácora | **Adaptador**: `ProductsBulkService.uploadProducts` es el writer y el handler `products` ya lo envuelve. Se retiran `upload/file`, `analyze`, `upload-session` y el modal `F/products/components/bulk-upload-modal/bulk-upload-modal.component.ts:55`. La plantilla y el export se quedan como «Descargar plantilla» dentro del gateway. |
| D2 | Imágenes de productos (.zip) | `store/products/bulk-images`: :44, :89, :131, :176, :197 (`products-bulk-image.controller.ts`) | ZIP con carpetas por SKU; máx. 5 imágenes por producto (`products-bulk-image.service.ts:35`) | `analyze` → `upload-session` | Imágenes en S3 | `store:products:create` | Bitácora `product_images` | **Adaptador (fase 2)**: el gateway detecta un ZIP de imágenes y relaciona carpeta o nombre con SKU. |
| D3 | Clientes (Excel) | `store/customers/bulk`: `template/download` :38, `upload` :73, `jobs` :104 (`customers-bulk.controller.ts`) | Excel leído en el navegador; JSON de hasta 10.000 filas (`customers-bulk.service.ts:73`) | DTO por fila | `customersService.create` (:600), búsqueda por documento (:584) | `store:customers:create` | Job `customers` sin reintento | **Adaptador** sobre el handler `customers`; el parseo pasa al servidor. Se retira el modal `F/customers/components/bulk-upload-modal/bulk-upload-modal.component.ts:235`. |
| D4 | Empleados | `store/payroll/employees/bulk`: :48, :76, :100, :149, :190, :234, :249 (`employees-bulk.controller.ts`) | xlsx, máx. 10.000 (`employees-bulk.service.ts:30`) | `XLSX` (:699); archivo en S3 `tmp/bulk-employees/...` (:579); limpieza de 24 h solo como argumento por defecto (:690) | `users.create` (:980) + aprovisionamiento `store_users` + rol para usuarios nuevos y existentes en transacción sin scope (:1000-1035) | `store:payroll:employees:bulk:upload` | Job `employees` | **Adaptador** sobre el handler `employees`. Alto riesgo: datos laborales y usuarios. |
| D5 | Ajustes de inventario | `store/inventory/adjustments`: `bulk/template/download` :78, `bulk/upload` :107, `bulk/analyze` :151, `bulk/upload-session` :181, `DELETE bulk/session/:id` :218, `batch` :290, `batch-complete` :306, `bulk/jobs` :476 | xlsx/csv, máx. 10.000 (`inventory-adjustments-bulk.service.ts:48`) | `XLSX` (:1197), S3 (:267), `evaluateRows` contra `stock_levels` (:720,814) | Ajustes en transacción (:487,546,656) → stock y contabilidad | `store:inventory:adjustments:create` | Job `inventory_adjustments` | **Adaptador nuevo**: no existe handler en el framework A. Movimiento «ajuste» o «conteo». |
| D6 | Ajustes de inventario de la organización | `POST organization/inventory/adjustments/bulk` (`B/domains/organization/inventory/adjustments/org-adjustments.controller.ts:79`) | JSON, `@ArrayMaxSize(100)` | DTO | Ajustes en varias bodegas | `organization:inventory:adjustments:create` | Síncrono | **Adaptador (fase 3)**, en el contexto de organización. |
| D7 | Extractos bancarios | `store/accounting/bank-reconciliation/transactions`: `import` :42, `import/preview` :78 (`bank-transactions.controller.ts`) | OFX/QFX, MT940, CSV/TXT; sin tope de tamaño encontrado | Parsers en `bank-reconciliation/parsers/`; preview con conteo de duplicados (`bank-transactions.service.ts:189-199`) | `bank_transactions.createMany skipDuplicates` (:149) | `store:accounting:bank_reconciliation:create` / `:read` | Síncrono, idempotente por `external_id` | **Adaptador**: los parsers OFX/MT940 se vuelven extractores. Se retira `F/accounting/components/bank-reconciliation/statement-import-modal.component.ts:22`. |
| D8 | Números de serie | `POST .../serial-numbers/bulk` (`B/domains/store/inventory/serial-numbers/inventory-serial-numbers.controller.ts:100`) | Array JSON; el frontend acepta CSV o texto pegado (`F/serial-numbers/components/serial-bulk-load-modal/serial-bulk-load-modal.component.ts:51,475`) | DTO | Pool de seriales | `store:inventory:serial_numbers:create` | Síncrono | **Adaptador (fase 2)**. |
| D9 | Datos de pedido de compra (POP) | Parseo en el navegador + `POST purchase-orders/bulk/check-lines` (`B/domains/store/orders/purchase-orders/purchase-orders.controller.ts:635`) | xlsx con plantilla generada en el navegador (`F/inventory/pop/components/pop-bulk-data-modal.component.ts:1203-1236,1450`) | Cotejo de líneas | Borrador de OC | `store:orders:purchase_orders:create` | Bitácora registrada por el cliente `purchase_orders` | **Adaptador (fase 2)**: movimiento «compra» → borrador de OC. |
| D10 | Remisiones: Excel de líneas en el asistente | Sin endpoint de archivo: el navegador lee el Excel en el paso de ítems (`F/dispatch-notes/components/wizard/item-picker-step.component.ts:1000-1065`, `xlsx.read` :1024-1027) y, al crear la remisión, el cliente registra la carga con `POST store/bulk-uploads` (`F/dispatch-notes/utils/dispatch-note-bulk-upload.util.ts:1-49`) | `.xlsx/.xls/.csv` (:1003); huella y aviso de archivo repetido (:1008-1012) | Encabezados mapeados en el navegador (`mapExcelHeaders`, :1035); filas sin nombre de producto se descartan | Líneas del borrador de remisión (vinculadas o «por vincular»); la bitácora solo guarda conteos | `store:dispatch_notes:create` (`B/domains/store/bulk-uploads/bulk-upload-log.types.ts:76-77`) | Tipo `dispatch_notes`, uno de los 15 `BULK_UPLOAD_TYPES` (:9-25) y de los 3 `CLIENT_REGISTERED_UPLOAD_TYPES` (:35-39) | **Adaptador (fase 2)** en modo `document_lines`: el gateway devuelve las filas validadas al asistente sin escribir; se retira la lectura en el navegador (ODD §3.1, §11.3). |

Solo por Vex (sin UI de importación): proveedores, recetas, platos de menú, servicios y estaciones de servicio (`bulk-import.module.ts:83-90`). **El gateway les da UI por primera vez.**

Sin importador en ningún sitio: PUC o plan de cuentas, saldos contables iniciales, asientos, listas de precios (`B/domains/store/price-tiers` no tiene endpoint de carga) y transferencias. **Son brechas que el gateway debe cubrir con handlers nuevos.**

## 3. Escáneres de documentos con IA (familia E)

| # | Escáner | Endpoint | Entrada | App IA | Permiso | Migración |
|---|---|---|---|---|---|---|
| E1 | Importación IA de clientes | `store/customers/ai-import`: `async` :63, `analyze` :96, `commit` :107 (`B/domains/store/customers/ai-import/customer-ai-import.controller.ts`) | xlsx/csv/PDF/imagen, 10 MB (:69) | `customer_import_ocr` (`customer-ingest.profile.ts:783`) | `store:customers:create` | **Absorber**: es el antecedente directo del gateway; su perfil se vuelve el extractor PDF/imagen de clientes. Se retira el modal `F/customers/components/customer-ai-import-modal/customer-ai-import-modal.component.ts:132`. |
| E2 | Escáner de nómina de socios | `store/memberships/bulk-scan`: `async` :94, `analyze` :127, `commit` :152 (`member-bulk-scanner.controller.ts`) | Imagen/PDF/hoja, 10 MB (:75) | `member_roster_ocr` (`member-ingest.profile.ts:567`) | `store:memberships:bulk_import` | **Absorber** (el handler `memberships` ya reutiliza `analyzeRoster`). |
| E3 | Planilla de conteo de inventario | `POST store/inventory/adjustments/scan/async` (`inventory-adjustments.controller.ts:325`) | Imagen/PDF, 120 MB (:335) | `inventory_count_ocr` (`inventory-count-scanner.service.ts:58`) | `store:inventory:adjustments:create` | **Absorber**: movimiento «conteo físico». |
| E4 | Factura de proveedor → OC | `purchase-orders`: `scan` :257, `scan/match` :304, `scan/confirm` :314, `scan/async` :348, `scan/revalidate` :468 (`B/domains/store/orders/purchase-orders/purchase-orders.controller.ts`) | PDF/imagen, 15 MB | `invoice_ocr` (retail) o `invoice_ocr_ingredient` (insumos) según el tipo de orden (`invoice-scanner.service.ts:160-162,227`); `invoice_ocr_revalidate` solo en la revalidación (:1337) | `store:orders:purchase_orders:create` | **Absorber (fase 2)**: movimiento «compra». El flujo de cotejo con productos se mantiene. |
| E5 | Comprobante de pago de OC | `POST purchase-orders/:id/payments/scan` (:884) | 10 MB | `payment_receipt_ocr` (:1247) | ídem | **Se queda**: es un documento ligado a un registro. |
| E6 | Gasto | `POST store/expenses/scan` (`B/domains/store/expenses/expenses.controller.ts:128`) | Imagen/PDF | `expense_invoice_ocr` (`expense-scanner.service.ts:115`) | `store:expenses:create` | **Absorber (fase 3)** para lotes de gastos; el escaneo de un solo gasto se queda. |
| E7 | Recepción en remisión | `POST store/dispatch-notes/receipt-scan` (`dispatch-notes.controller.ts:312`) | Imagen/PDF | `invoice_ocr` (`receipt-scan-reader.service.ts:156`) | `store:dispatch_notes:create` | Se queda (por documento). |
| E8 | Planilla de ruta | `POST store/dispatch-routes/:id/scan/async` :173, `confirm` :210 (`route-flow.controller.ts`) | Imagen/PDF | `route_sheet_ocr` | `store:dispatch_routes:update` | Se queda (por registro). |
| E9 | Borrador de factura | `POST .../invoice-draft-scan/async` (`invoice-draft-scan.controller.ts:55`) | Varios archivos | `invoice_draft_ocr` | `invoicing:write` | Se queda (fiscal, por documento). |
| E10 | RUT (tienda y organización) | `store/settings/rut-scanner/scan/async` (`B/domains/store/settings/rut-scanner.controller.ts:21,30`), `B/domains/organization/settings/rut-scanner.controller.ts:33` | 15 MB | `rut_scanner` | `store:settings:fiscal_data:write` | Se queda (configuración). |
| E11 | Habilitación y resolución DIAN | `dian-config.controller.ts:159`, `resolutions.controller.ts:112` | PDF/imagen, 15 MB | `dian_habilitation_scanner`, `dian_resolution_scanner` | `invoicing:write` | Se queda (configuración fiscal). |
| E12 | Documentos recibidos (XML DIAN) | `POST scan` (`B/domains/received-documents/store-received-documents.controller.ts:158-168`), `GET scan/:jobId` :170; versión de organización `organization-received-documents.controller.ts:152` | XML/escaneo, 10 MB (:52) | `received_document_ocr` (`B/ai-engine/system-app-keys.ts:46`), `@RequireAIFeature('async_queue')` (:161), cola BullMQ propia (`services/received-document-scan.processor.ts`), no `ai-scan` | `invoicing:received:import` | **Absorber (fase 3)**: detecta XML UBL y lo enruta. Alto riesgo fiscal. |

## 4. Importadores de configuración (no tabulares)

| # | Importador | Endpoint | Migración |
|---|---|---|---|
| G1 | Plantilla de recolección de datos (JSON / borrador IA) | `B/domains/store/data-collection/templates.controller.ts:100,125` | Se queda; el gateway solo enruta cuando detecta su contrato JSON. |
| G2 | Definición de workflow (JSON) | `B/domains/store/workflows/definitions/workflow-definitions.controller.ts:71` | Ídem. |
| G3 | iCal (URL, sincronización periódica) | `B/domains/store/hospitality/channels/ical/ical-import.controller.ts:11-40` | Se queda: es una integración por URL, no una carga. |

## 5. Operaciones masivas sobre registros existentes (familia OM)

| # | Operación | Endpoint | Permiso | Decisión |
|---|---|---|---|---|
| OM1 | Edición masiva de productos | `B/domains/store/products/products-bulk-edit.controller.ts:28,89,119,182` | `store:products:bulk_update` | Fase 2: un archivo con precios o stock de productos existentes se detecta como movimiento «actualización» y se ejecuta con el mismo writer. La edición por selección en la lista se queda. |
| OM2 | Edición masiva de clientes | `customers-bulk-edit.controller.ts:48,71,94` | `store:customers:update` | Ídem. |
| OM3 | Habitaciones en lote | `hospitality/units/units.controller.ts:71` | `store:lodging:inventory:write` | Fase 3, como handler. |
| OM4 | Ítems de sesión de servicio | `service-sessions.controller.ts:165` | `store:reservations:update` | Se queda (operativo). |
| OM5 | Pedidos en lote (transición, caja, ruta, facturación) | `B/domains/store/orders/orders-bulk.controller.ts:41-223`, `invoicing/bulk/orders-bulk-invoicing.controller.ts:35-75` | `store:orders:bulk_update`, `invoicing:write` | Fuera de alcance: no es ingesta. |
| OM6 | Exportación por lote de cuentas por pagar | `accounts-payable.controller.ts:89` | — | Fuera de alcance: es una exportación. |
| OM7 | Remisiones en lote (Imprimir, Confirmar, Entregar, Anular) | Frontend `F/dispatch-notes/bulk/dispatch-notes-bulk-page.component.ts:2-11,70-117`; reutiliza los endpoints individuales de remisiones en serie | `store:dispatch_notes:confirm`, `:deliver` y los de impresión y anulación | Fuera de alcance: no es ingesta (análogo a OM5). |
| OM8 | Exportación por lote de cuentas por pagar (organización) | `POST batch-export` (`B/domains/organization/accounts-payable/org-accounts-payable.controller.ts:102-103`) | `organization:accounts_payable:export` | Fuera de alcance: es una exportación (análogo org de OM6). |

## 6. Plan de apagado

La matriz completa, importador por importador y fase por fase (incluidos D10 `dispatch_notes`, los endpoints `store/bulk-import/*` de Vex, los tipos viejos de `bulk-upload-jobs` y el registro por cliente `POST store/bulk-uploads`), vive en **ODD §11.3** y es la única fuente. Resumen:

1. **Fase 1**: el gateway convive con todo lo anterior. Los botones «Importar» de la columna F1 de ODD §10.1 (productos, clientes, empleados, ajustes, socios y proveedores) abren el gateway; los modales viejos de D1, D3, D4, D5 y E1–E3 ([DECISIÓN Q10 = B provisional · 7-dic]) quedan detrás de un *feature flag* por tienda durante un ciclo ([DECISIÓN Q4 = B provisional · 7-dic]).
2. **Fase 2**: se retiran los endpoints de archivo de D1, D3, D4 y D5, los de E1–E3, y los endpoints `store/bulk-import/*` con las herramientas `bulk_<entidad>` de Vex, sustituidas por `import_*` (ver ODD §2.5). D2, D8, D9 y D10 migran con flag. `ENQUEUE_PATHS` del frontend desaparece (`F/bulk-uploads/services/bulk-upload-job.service.ts:21-26`) y en `bulk-upload-jobs` solo queda el tipo `import`. Los writers (`*BulkService`) se quedan, invocados solo por handlers.
3. **Fase 3**: migran con flag D6, **D7 (extractos bancarios, junto con el resto de contabilidad; alineado con ODD §11.1)**, E6 (lote), E12 (lote XML) y OM3; se apagan D2, D8, D9 y D10.
4. Una regla de lint o *arch test* impide nuevos `FileInterceptor` de datos masivos fuera del gateway (ODD S13).
