# Configuración → Plantillas · Imágenes libres en formatos de impresión, contramarca, tamaño real del logo y Vex con imágenes (QUI-1200)

Objetivo: bloque «Imagen» repetible y ordenable (incluida contramarca de fondo) en los formatos de impresión, logo que cambia de verdad de tamaño en todo el rango, y Vex que usa solo imágenes de la galería de la tienda; sin que ninguna tienda existente cambie lo que imprime.
Rama: `feat/qui-1200-imagenes-impresion` (desde `origin/develop` con QUI-1199 integrado), worktree `Vendix-imagenes-impresion`. Entrega: un PR a `develop` que publica Sol. Runner: `npm run test:path -w apps/backend -- src/<ruta>` y el spec de frontend del archivo tocado, uno por invocación, siempre con `~/.openclaw/workspace/scripts/heavy-lock.sh run -- <comando>`.
Estado: P0 (este plan) escrito sobre la rama de QUI-1199 (`f063277b97`). Por instrucción de Rafael el plan no espera aprobación: va dentro del mismo PR.

> Convención de evidencia: `BE` = `apps/backend`, `BE/src` = `apps/backend/src`, `FE` = `apps/frontend/src/app`, `PF` = `BE/src/domains/store/print-formats`, `FPF` = `FE/private/modules/store/settings/print-formats`, `TP` = `FE/private/modules/store/settings/templates`, `AM` = `BE/src/domains/store/apps/media`. Líneas tomadas sobre `f063277b97` (rama QUI-1199); pueden moverse ±20 al integrarse en develop. La P1 las vuelve a confirmar en el worktree nuevo.

---

## User story

Como dueño o administrador de una tienda en el panel de Vendix (`https://<tienda>.vendix.com/admin`), quiero subir imágenes fijas (firma, sello, código de barras estático, foto) y ubicarlas donde quiera en mis formatos de impresión, incluida una contramarca de fondo, y cambiar de verdad el tamaño del logo, para que mis tickets y documentos lleven mi identidad sin pedirle a nadie que toque código.

**Pasos para probar (humanos, en pantalla):**
1. Inicia sesión como `owner@techsolutions.co` (seed `BE/prisma/seeds/users.seed.ts`) en `https://<tienda>.vendix.com/admin`.
2. Abre **Configuración → Plantillas → Formatos de impresión**, abre **Ticket de venta POS** y pulsa **Editar**.
3. En la pestaña **Bloques** pulsa **Agregar bloque → Imagen**. Aparece un bloque «Imagen» al final y el panel de propiedades muestra «Aún no elegiste una imagen» con **Subir imagen** y **Elegir de la galería**.
4. Pulsa **Subir imagen**, elige `firma.png`. Ves la barra de carga y luego la miniatura. Ajusta **Ancho** a 40 mm, **Alineación** centro, **Opacidad** 100 %. Arrastra el bloque debajo de **Pie de página**. La vista previa muestra la firma al pie, centrada, de 40 mm.
5. Pulsa **Guardar** («Plantilla guardada») y **Prueba de impresión**: el ticket impreso muestra la firma igual que la vista previa.
6. Abre **Cotización** (hoja carta), agrega **Imagen** con `codigo-barras.png` desde **Elegir de la galería**, déjala al final, **Ancho completo**. La vista previa y **Descargar PDF** (diálogo del navegador → Guardar como PDF) muestran el código al final.
7. Abre **Factura electrónica** (hoja), agrega **Imagen**, origen **Logo de la tienda**, activa **Contramarca**, posición **Centro**, opacidad 10 %, ancho 120 mm. La vista previa muestra el logo tenue detrás del texto; el texto, el CUFE y el QR se leen completos. Guarda, imprime y descarga el PDF de una factura emitida: el logo tenue aparece igual.
8. Intenta mover una imagen entre **Recuadro CUFE** y **Código QR** en la factura: ves «En documentos fiscales las imágenes van antes de los datos fiscales o después de ellos, nunca en medio» y **Guardar** queda deshabilitado.
9. Selecciona el **Logo** y mueve el control de **Tamaño** de 5 a 80 mm: la vista previa crece y decrece en todo el rango, en rollo y en hoja. El valor que muestra el editor antes de tocarlo es el mismo con el que imprime (14 mm).
10. Abre **Diseñar con Vex** y escribe «pon la firma en el pie y una contramarca con el logo al 10 %». Vex muestra la propuesta en la vista previa con **Aplicar** y **Descartar**. **Descartar** la quita; repite y **Aplicar** la guarda como versión «Propuesta de Vex» en el Historial. El saldo de IA baja.
11. Abre un formato que no tocaste e imprímelo: sale idéntico a antes del despliegue.
12. En el celular (≤ 1023 px) repite los pasos 3 y 4 desde la vista **Editar**: el panel y la galería se adaptan a la pantalla.

**Criterios de aceptación (observables):**
- [ ] Subir una imagen de firma y ponerla en el pie del Ticket de Venta POS; la prueba de impresión coincide con la vista previa.
- [ ] Poner un código de barras fijo (imagen) al final de una cotización en hoja carta.
- [ ] Contramarca con el logo al 10 % de opacidad en el centro de una factura en hoja: el texto sigue legible y el PDF coincide.
- [ ] Cambiar el tamaño del logo de 5 a 80 mm se refleja en la vista previa y en la impresión en todo el rango (rollo y hoja).
- [ ] Vex agrega una firma en el pie y una contramarca a pedido; aplicar y descartar funcionan.
- [ ] En factura electrónica, el CUFE, el QR y los datos fiscales no quedan tapados con imágenes ni contramarca.
- [ ] Un formato existente sin cambios se imprime idéntico a antes.
- [ ] Iconos del sistema de Vendix (sin emojis), estados de carga, error y vacío, adaptado a celular.

---

## Specs

**Context:** hoy la única imagen de un formato es el logo del encabezado, con un tamaño que el compositor recorta a 64 px y nunca agranda; no hay bloque de imagen, ni contramarca, ni subida de imágenes en el editor (el logo solo acepta una URL escrita a mano), y Vex de impresión fuerza el logo existente y no conoce otras imágenes. La galería de la tienda (`store_app_media`) ya existe para Apps con subida validada, borrado lógico y acceso de Vex por id.

**Riesgo (alto, marcar para RDD):** regla de oro de impresión (POS, facturas, cotizaciones, remisiones, comandas, PDF), documentos fiscales DIAN (CUFE/QR), permisos y alcance por tienda de las imágenes (una tienda no puede imprimir ni ver imágenes de otra), y herramientas de IA con cobro al saldo. Sin migración de datos (D3).

### S1 · Inventario del pipeline de impresión (estado actual, verificado)

#### S1.1 Modelo de la definición

| Pieza | Dónde | Evidencia |
|---|---|---|
| Esquema v2 estricto (`additionalProperties: false` en raíz, `paper`, `logo`, `company_block`, cada sección, `style`, `columns`, `styles`, `tokens`) | claves raíz `v, paper, logo, company_block, sections, columns, styles, tokens, custom_template` | `PF/schemas/definition-v2.schema.json:7,16,115,145,186,252,277,322,364` |
| Logo | `url` (uri, no validado: sin ajv-formats), `position` left/center/right/full (defecto left), `size_mm` 5–100 **sin defecto**, `opacity` 0–100; sin `enabled` (el compositor lo lee igual con `as any`) | `definition-v2.schema.json:113-141`; `PF/schemas/ajv-instance.ts:116`; `PF/services/print-layout-composer.service.ts:416,536` |
| Secciones | `id` (patrón), `type` **string libre 1–32** (no enum en el esquema), `title`, `enabled`, `order`; opcionales `fields` (libres), `custom_content` 50 KB, `show_*`, `style{font_size_pt, font_weight}` | `definition-v2.schema.json:180-270` |
| Enum de tipos (código) | `PrintSectionTypeEnum`; spec que exige igualdad exacta con los `case` del compositor | `PF/enums/print-format.enum.ts`; `PF/services/__tests__/section-type-exhaustiveness.spec.ts` |
| Validación extra | AJV + columnas suman 100 + llaves balanceadas en `custom_template` + ancho imprimible de rollo | `PF/schemas/ajv-instance.ts:239-259` |
| Normalizador | solo renombra alias camelCase (`sizeMm`→`size_mm`) y sella `v: 2`; **no aplica defectos** | `PF/schemas/definition-normalizer.ts:43,126-181` |
| Tipos TS | backend `PrintLogoBlock`, `PrintSectionDefinition.type: string`; espejo frontend propio (no viene de `libs/`) | `PF/interfaces/print-format.interface.ts:55-65,113`; `FE/core/models/print-formats.model.ts:70-76,119,190,345-363` |
| Regiones del adapter | tipos desconocidos pasan (no se rechazan) | `PF/services/print-formats.service.ts:228-230`; `PF/lib/format-adapter.ts:185-207` |
| 17 tipos de formato | `print_format_type_enum` | `BE/prisma/schema.prisma:13333-13356` |

#### S1.2 Motor de render (un solo motor para vista previa e impresión)

| Pieza | Dónde | Evidencia |
|---|---|---|
| Composición | `compose()`: si hay `custom_template` compila y envuelve; si no, filtra `enabled`, ordena por `order`, `renderSection` por tipo, `applySectionStyle`, todo dentro de `<div class="print-container is-roll|is-sheet">` y `wrapInHtmlDocument` | `PF/services/print-layout-composer.service.ts:142-247,149-151,155-157,162-164,240-244` |
| Despacho por tipo | `switch` de `renderSection` (header, fiscal_header, document_info, …, shipping_info) | `print-layout-composer.service.ts:310-384` |
| CSS | todo en línea en `wrapInHtmlDocument`: `@page { size; margin }`, `img,svg,canvas{max-width:100%;height:auto}`, `.print-container { width: <contentWidth>mm; margin: 0 auto }` (sin `position: relative`) | `print-layout-composer.service.ts:2425,2470-2506` |
| Rollo vs hoja | mismos renderers; solo cambia CSS (`isRoll`: negro forzado, Arial, 9 pt vs 10 pt, estilos de encabezado y tarjeta fiscal) | `print-layout-composer.service.ts:2440,2448-2451,2553-2578` |
| Geometría | `resolvePrintGeometry` vía `resolveDocumentGeometry` (ancho imprimible: thermal_80 = 72, thermal_58 = 48, carta/media carta 206, A4 200) | `print-layout-composer.service.ts:2383,2455-2458`; `PF/lib/print-geometry.ts`; skill `vendix-print-geometry` |
| mm→px | el compositor usa `3.78` a mano; existe `PX_PER_MM = 96/25.4` sin usar | `print-layout-composer.service.ts:438-439`; `PF/lib/mm-to-px.ts:17` |
| Saltos de página | ninguno dentro del compositor; lotes con `break-after: page`; el frontend `break-before: page` por copia | `PF/services/print-document-renderer.service.ts:48`; `FE/shared/services/print/document-print.service.ts:752-760` |
| Vista previa | `POST store/print-formats/:formatType/preview` (fusiona borrador, normaliza, AJV, `compose`) → iframe `srcdoc` con zoom 25–200 % | `PF/services/print-gateway.service.ts:815-872`; `FE/shared/services/print/print-gateway-client.service.ts:91-110`; `TP/print/print-paper-preview.component.ts:184-193` |
| Impresión física | HTML del backend en iframe oculto, espera `load` de cada `<img>` y abre el diálogo del navegador | `document-print.service.ts:841-870` |
| Compilador | `sanitizeHtml` deja pasar `data:image`; `{{{ }}}` crudo | `PF/services/print-template-compiler.service.ts:149,235-271,302-303,387` |

#### S1.3 PDF (dos caminos)

| Camino | Qué produce | Evidencia |
|---|---|---|
| Navegador (editor «Prueba de impresión» y «Guardar como PDF»; todos los formatos) | PDF desde **el mismo HTML** del compositor | `TP/print/print-template-editor.page.ts:922-948` |
| pdfkit en backend (`engine: 'pdf'` y PDF persistido en S3) | solo `fiscal_electronic_invoice`, `fiscal_credit_note` (`FiscalInvoicePdfRenderService`) y `dispatch_note` (`DispatchNotePdfRenderer`); **ignoran la plantilla** (decisión E.11: el builder manda por fidelidad legal); el HTML se compone al lado como evidencia | `PF/print-formats.module.ts:256-258`; `PF/services/print-gateway.service.ts:300-345,382,402,433` |
| Logo en pdfkit | factura rollo `Math.min(48, L.content)` pt (~17 mm), hoja `fit: [60, 60]`; remisión 60×60; PDF persistido igual | `BE/src/domains/store/invoicing/services/invoice-pdf.builder.ts:669-677,721-726`; `BE/src/domains/store/dispatch-notes/pdf/dispatch-note-pdf.builder.ts:175-181`; `BE/src/domains/store/invoicing/services/invoice-pdf.service.ts:132,169-212` |
| «Descargar PDF» del detalle de factura | abre la URL firmada del PDF pdfkit | `FE/private/modules/store/invoicing/components/invoice-detail/invoice-detail.component.ts:2508-2530` |
| Motor HTML→PDF en servidor | **no existe** (sin puppeteer/playwright/chromium; solo `pdfkit` y `sharp`) y no se pueden agregar dependencias | `BE/package.json:109,117` |

#### S1.4 Logo hoy (origen, dibujo, defectos)

| Pieza | Dónde | Evidencia |
|---|---|---|
| Origen | `stores.logo_url` guarda la key S3; cada provider la firma con `signStoreLogoUrl` (24 h, `undefined` si falla); fiscales usan key de tienda o de organización | `PF/lib/print-logo.util.ts:27-41`; `pos-sale-ticket.provider.ts:219`; `fiscal-invoice.provider.ts:69`; `quotation.provider.ts:171`; `PF/providers/fiscal-document-print.mapper.ts:238-248`; preview `print-gateway.service.ts:907-930` |
| Precedencia | `definition.logo.url` (cruda, **nunca firmada**) → logo de la tienda → `${FRONTEND_URL}/vlogomono.png` | `print-layout-composer.service.ts:395,402-420,532-540` |
| Dibujo (encabezado) | `sizeMm = size_mm ?? 14`; `px = clamp(8, 64, round(sizeMm*3.78))` aplicado como `max-height` y `max-width` con `object-fit: contain` | `print-layout-composer.service.ts:436-455` |
| Dibujo (encabezado fiscal) | copia idéntica del mismo código | `print-layout-composer.service.ts:544-560` |
| Tiquete de despacho | logo propio sin control de tamaño (`max-height: 30mm`) | `print-layout-composer.service.ts:1817-1818,2725-2727` |
| Editor: panel del logo | URL libre; tamaño `range` 5–80 con defecto mostrado **20** («20mm (Estándar)»), clamp 5–80 con respaldo 20; opacidad 10–100 | `FPF/components/print-properties-panel/logo-panel.component.ts:45-52,85-101,114-121,185,190` |
| Editor: lienzo | región del logo con **15** mm | `TP/print/lib/canvas-region.ts:43-44` |
| Plantillas de fábrica | ningún `logo` en seeds ni migraciones (solo el campo `f_logo`) → todas imprimen con 14 | `BE/prisma/seeds/print-templates.seed.ts:48,81,742-772`; `BE/prisma/migrations/20260831180000_seed_master_system_print_templates/migration.sql` |
| Vex | `keepStoreLogo` reescribe `logo.url` con el de la tienda; el prompt dice `size_mm (5-100)` y `opacity (0-1)` (el esquema usa 0–100) | `PF/vex-design/print-template-design.service.ts:64-78,412` |

#### S1.5 Configuración guardada y resolución

`store_print_format_configs` (`overrides` Json por `[store_id, format_type]`) y `print_templates` (`definition`, `store_id?` desde QUI-1199). Guardado: `normalizeDefinition` → `validatePrintFormatDefinition` (AJV) → regiones → fiscal (`print-formats.service.ts:294-330,823,864,886,920-950`). Efectiva: perfil de factura congelado → plantilla de la tienda → sistema → `mergeDefinition(overrides)`; `logo` se reemplaza entero solo si la clave existe; secciones se fusionan por `id` (`print-gateway.service.ts:171-290,998-1059`). Versiones: `template_versions` + `TemplateVersionsService.record` (`schema.prisma:17586-17610`; `BE/src/domains/store/templates/core/template-versions.service.ts:147,195`).

#### S1.6 Fiscales

`FISCAL_FORMATS` = `fiscal_electronic_invoice`, `fiscal_credit_note`, `pos_electronic_invoice` (`PF/services/print-fiscal-validator.service.ts:17-27`). Secciones obligatorias habilitadas: `fiscal_header|header`, `fiscal_cufe_box|document_info`, `fiscal_qr_section`, `items_table`, `totals_summary` (`:120-143`); `custom_template` debe contener CUFE/CUDE, QR y `store.tax_id` (`:103-116`). Corre al renderizar (`assertFiscalCompliance`, `print-gateway.service.ts:379`) y al guardar (`assertSaveCompliance`, `print-formats.service.ts:360-374,864`; guardar se permite si no empeora lo guardado). CUFE `renderCufeBoxSection` (`composer:1540-1553`); QR data URI `width: min(210px, 100%)` (`composer:1656-1669`). Hoy una sección extra no afecta la validación fiscal.

#### S1.7 Almacenamiento existente (galería de la tienda)

| Pieza | Dónde | Evidencia |
|---|---|---|
| Modelo `store_app_media` | `store_id`, `app_kind?` (`null` = compartida por todas las apps), `kind` image/document, `public_token`, `s3_key`, `thumb_key`, `mime_type`, `size_bytes`, `width`, `height`, `alt`, `deleted_at` (borrado lógico: «las apps publicadas siguen resolviendo su archivo por id») | `BE/prisma/schema.prisma:1428-1452` |
| Scope de tienda | registrado | `BE/src/prisma/services/store-prisma.service.ts:277,2914-2916` |
| Servicio | `upload` (lote validado antes de subir, limpieza de S3 si falla la fila), `list(appKind, search, page)`, `updateAlt`, `remove` (lógico); 8 MB, 20 por lote, 1 GB por tienda; MIME jpeg/png/webp/avif; firma mágica solo para PDF; `uploadImage(..., PRODUCT)` con miniatura | `AM/app-media.service.ts:16-22,61,110-135,138,151-158,168-223` |
| Controlador | `store/apps/media` con `store:apps:read` / `store:apps:manage` | `AM/app-media.controller.ts:30-70` |
| Vex de Apps usa la galería por id | lista de las 20 últimas + recién subidas; valida `media_id` de la tienda, `kind: image`, no borrada | `BE/src/domains/store/apps/vex-design/vex-design.service.ts:160-175,452-465,2172-2195` |
| S3 | `uploadImage` (webp, miniatura `thumb_`), `uploadProcessedImage`, `signUrl(key, thumb, 24h)`, `getPresignedUrl`, `deleteFile`, `sanitizeForStorage` | `BE/src/common/services/s3.service.ts:116-156,207,249-269,455,485,612-646,~1091` |
| Rutas S3 y presets | `buildStorePath`; preset `LOGO_PRINT` monocromo | `BE/src/common/helpers/s3-path.helper.ts:39,84,146`; `BE/src/common/config/image-presets.ts:9,21,78` |
| Firma mágica | `sniffBinaryMime` (PDF, PNG, JPEG, WebP) | `BE/src/common/utils/file-signature.util.ts:9` |
| Uso antes de borrar (patrón) | `TemplatesUsageService.assertNotInUse` → 409 `TEMPLATE_IN_USE_001` con `{uses}` | `BE/src/domains/store/templates/core/templates-usage.service.ts:209,257-261` |
| Frontend | `app-app-media-picker`, `app-media-field`, galería de Apps, `AppMediaService`; shared `app-file-upload-dropzone`, `app-image-source-modal`, `app-modal` | `FE/private/modules/store/apps/components/app-media-picker/app-media-picker.component.ts:28`; `.../app-media-field/app-media-field.component.ts:20`; `FE/private/modules/store/apps/services/app-media.service.ts:39,80`; `FE/shared/components/file-upload-dropzone/file-upload-dropzone.component.ts:13,97-104`; `FE/shared/components/modal/modal.component.ts:20,168-204` |

#### S1.8 Vex de impresión y saldo

Controlador `store/templates/print/design-chat` (`PF/vex-design/print-template-design.controller.ts:51,65,82-95,115,126-156,183,197-202,208,223`); borrador en Redis 2 h, deshacer 20, nunca guarda (`print-template-design.service.ts:27,158-209,256-298,311-324,327,344,368-435,448-499`); herramientas `vex_print_template_read/apply/discard` (la de `apply` reemplaza la definición completa) (`BE/src/ai-engine/tools/domains/vex-print-template-design.tools.ts:52-73,93,112,151-173,206`); lista por turno `PRINT_TEMPLATE_DESIGN_TOOL_NAMES` + `allowed_tools` (`print-template-design.types.ts:19-23`; `ai-chat.service.ts:1360-1379`). Saldo: `assertTurnAiPool` → `aiPool.assertAvailable` 429 `AI_POOL_001`; consumo real por tokens en `ai-engine.service.ts:3254` → `aiPool.consume` (`BE/src/domains/store/subscriptions/services/ai-pool.service.ts:206-236`; `ai-chat.service.ts:2114-2118`); plan sin `vex_editor` → 403. Frontend: barra de propuesta y `saveAppliedVexProposal` con `version_source=vex` (`TP/print/print-template-editor.page.ts:272-278,352-362,426-444,836-859`; `TP/shared/template-vex-session.ts:143`), etiquetas de herramientas (`print-template-design-chat.service.ts:61-77`), sin saldo con «Mejorar plan» y «Recargar» (`FE/private/modules/store/apps/page-builder/vex-design-chat-panel.component.ts:61,476-485,1459,1484,1520`). El DTO de `stream-intent` no acepta `media_ids` aunque el frontend los manda (`print-template-design-chat.service.ts:53`; `print-template-design.dto.ts`).

#### S1.9 Editor (frontend)

Página `TP/print/print-template-editor.page.ts:126` con pestañas `blocks | columns | design` (`:87-91,247-265`) dentro de `template-editor-layout` (Editar/Vista previa en < lg, `TP/shared/template-editor-layout.component.ts:126-140,361,459-471,544`). Lista de bloques con CDK drag-drop y subir/bajar, `moveSectionTo` renumera `order`; **no hay forma de agregar una sección** (solo campos) (`FPF/components/print-sections-editor/print-sections-editor.component.ts:36-79,95-124,426-455,509,563,612`). Panel de propiedades por `kind` de región (`print-properties-panel.component.ts:88-138`); `SECTION_TYPES` y `defaultTitleFor` (`section-panel.component.ts:26-33,72,471`). Estado: `PrintFormatsFacade.draftDefinition`, `updateDraftDefinition` (clona, bloquea quitar el aviso POS, agenda vista previa con 300 ms), `saveCurrentFormat` (`FPF/services/print-formats.facade.ts:66,116-145,323,347,467,529-560`). Iconos ya registrados: `image`, `image-off`, `image-plus`, `images`, `upload`, `upload-cloud`, `droplet`, `move-vertical` (`FE/shared/components/icon/icons.registry.ts:520-673`).

### S2 · Diagnóstico del logo y compatibilidad

**Causa exacta.** `print-layout-composer.service.ts:436-441` (y su copia `:545-550`): el tamaño se convierte a píxeles y se **acota a 64 px** (≈ 16,9 mm), y se aplica como `max-height`/`max-width`, que solo limitan: la imagen se dibuja a su tamaño natural recortado a ese tope. Por eso (a) por encima de ~17 mm el control no cambia nada, (b) una imagen pequeña (natural < tope) nunca se agranda, y (c) el tamaño real depende de los píxeles del archivo. Además hay tres defectos distintos: editor 20 (`logo-panel.component.ts:85,93,185`), lienzo 15 (`canvas-region.ts:43-44`), compositor 14 (`composer:436`). En pdfkit el logo tampoco sigue `size_mm` (`invoice-pdf.builder.ts:669-677,721-726`).

**Corrección (rollo y hoja).** Un helper único `renderLogoImage(logo, paper)` reemplaza las dos copias. En modo exacto el logo se dibuja con `width: <size_mm>mm; height: auto; max-width: 100%` (el ancho manda, conserva proporción, agranda y achica; nunca supera el ancho imprimible del papel); `full` = `width: 100%`. `size_mm` significa **ancho impreso en mm**, igual que el bloque Imagen (D2). Rango del control 5–80 mm (el esquema sigue aceptando 5–100 para no invalidar lo guardado); en rollo 58 mm el máximo efectivo es el ancho imprimible (48 mm) y el panel lo dice. pdfkit usa el mismo `size_mm` en modo exacto (`fit: [mm→pt, …]`).

**Compatibilidad (D1).** Lo que hoy se imprime depende del tamaño natural de cada imagen, así que **no se puede migrar a un valor guardado** que reproduzca la salida: se versiona el comportamiento.
- Campo nuevo opcional `logo.sizing: 'exact'`. Sin ese campo (todo lo guardado hoy y las 17 de fábrica) el compositor emite **el mismo HTML byte a byte** que hoy (`max-height/max-width` con tope 64 px y defecto 14), y pdfkit dibuja igual.
- El editor muestra el valor efectivo actual: `size_mm ?? 14` (mismo defecto que la impresión) y un aviso de una línea «Este logo usa el tamaño anterior (máximo 17 mm). Al cambiarlo pasará a imprimirse al tamaño exacto.». Al mover el control, el panel escribe `size_mm` y `sizing: 'exact'`. Vex hace lo mismo cuando cambia `size_mm`.
- Formatos nuevos o restaurados de fábrica conservan el modo anterior hasta que se toque el tamaño (regla de oro: «por defecto ningún formato cambia»).
- Sin migración de datos; el «clamp ocurre al renderizar» (skill `vendix-print-geometry`, regla 4).

### S3 · Bloque «Imagen»

**Esquema (nueva sección `type: "image"` + propiedad opcional `image` en el ítem de sección):**

```jsonc
{
  "id": "img_ab12", "type": "image", "title": "Firma", "enabled": true, "order": 90,
  "image": {
    "source": "media" | "store_logo",     // media = galería de la tienda; store_logo = logo de la tienda
    "media_id": 123,                       // obligatorio si source = media; nunca URL
    "width_mm": 40,                        // 5..200, se acota al ancho imprimible al renderizar
    "align": "left" | "center" | "right" | "full",
    "opacity": 100,                        // 5..100 (contramarca: 5..30)
    "mode": "inline" | "watermark",
    "watermark_position": "center" | "top" | "bottom" | "top_left" | "top_right" | "bottom_left" | "bottom_right" | "custom",
    "watermark_x_pct": 50, "watermark_y_pct": 50,   // 0..100, solo con custom (centro de la imagen sobre el área imprimible)
    "alt": "Firma del representante"       // ≤ 120
  }
}
```

- Repetible (máximo 8 secciones `image` por formato) y ordenable como cualquier bloque (mismo `order` y `moveSectionTo`). Máximo **una** contramarca por formato (D5). Validación en AJV (`if type = image then required image`) y en código (`media_id` pertenece a la tienda y no es de otra tienda; ancho, opacidad y posiciones en rango).
- Se agrega `image` a `PrintSectionTypeEnum`, `case 'image'` en `renderSection`, tipos TS backend y frontend, `SECTION_TYPES`, `sectionName`, `defaultTitleFor` y la spec de exhaustividad.
- **Resolución de la imagen (D4):** el gateway (preview y render) junta los `media_id` de la definición efectiva, los busca con `StorePrismaService.store_app_media` filtrando `store_id` de la tienda y `kind: image` (incluye borradas lógicamente, para que lo ya guardado siga imprimiendo, como en Apps), firma `s3_key` con `S3Service.signUrl` y pasa un mapa `id → url, width, height` al compositor (el compositor sigue siendo síncrono). `store_logo` usa la URL firmada del logo que ya resuelve el provider. Nunca se guarda una URL en la definición. Imagen inexistente o de otra tienda: en impresión no se dibuja nada; en vista previa (`dummy`/`tokenized`) un recuadro punteado «Imagen no disponible» con `data-section-id` para seleccionarlo.
- **Render en línea (rollo 58/80 y hoja carta, A4, media carta):** `<div class="vx-image" style="text-align:…" data-section-id>` con `<img style="width:<min(width_mm, ancho imprimible)>mm; height:auto; max-width:100%; opacity:…">`; `full` = 100 %. En rollo (`is-roll`) se agrega `filter: grayscale(1)` porque el cabezal térmico imprime en negro; la vista previa muestra lo mismo. `break-inside: avoid` en hoja para no partir la imagen entre páginas.
- **Contramarca (`mode: watermark`):** no ocupa lugar en el flujo. El compositor emite una capa `<div class="vx-watermark-layer" aria-hidden="true">` antes del contenido y `.print-container > :not(.vx-watermark-layer) { position: relative; z-index: 1 }`; la imagen va con `z-index: 0`, `pointer-events: none`, opacidad 5–30 % (defecto 10 %, D6) y, en rollo, escala de grises. Hoja: la capa es `position: fixed` con el tamaño del área imprimible de la página (`@page` ya fija márgenes), así se repite en cada página impresa; en la vista previa del editor se pinta sobre cada página simulada con la misma geometría. Rollo: `position: absolute` dentro de `.print-container` (que pasa a `position: relative` **solo** cuando hay contramarca), con las posiciones relativas al alto total del ticket. Posiciones: centro, arriba, abajo, cuatro esquinas, personalizada (`x_pct`, `y_pct`).
- **Regla de igualdad:** todo CSS y marcado nuevo se emite **solo si la definición tiene secciones `image` o `logo.sizing`**; sin ellas, el HTML es idéntico byte a byte (spec de P2).
- **Límites térmicos:** escala de grises por CSS en rollo; al subir, la imagen se normaliza con sharp (D7): máximo 2000 px de lado, sin agrandar, se conserva PNG con transparencia (firmas y sellos) y JPEG/WebP como vienen; tope 5 MB por archivo para la biblioteca de impresión.
- `custom_template` (HTML a mano) no usa secciones: con plantilla personalizada el editor oculta «Agregar bloque → Imagen» y explica por qué (D9).

### S4 · Almacenamiento (galería de la tienda)

- **Reutilización (D3):** las imágenes de impresión viven en la galería existente `store_app_media` con `app_kind = null` («compartida por todas las apps de la tienda»), así lo subido desde el editor de impresión aparece en la galería de la tienda y Vex/Apps comparten «las imágenes ya subidas por la tienda». **Sin tabla nueva y sin migración.**
- **API nueva con permisos de plantillas** (las de Apps exigen `store:apps:*`, que un administrador de plantillas puede no tener): `store/templates/print/images` en `PF/controllers/print-images.controller.ts`.
  - `GET /` (`store:templates:read` o `store:settings:read` o `store:settings:update` o `store:templates:manage`, igual que leer formatos): lista paginada de imágenes `kind: image` no borradas, búsqueda por `alt`, con `thumb_url`, `width`, `height`, `in_use` (formatos que la usan).
  - `POST /` (`store:settings:update` o `store:templates:manage`): un archivo, `FileInterceptor` con `memoryStorage` y límite 5 MB; delega en `AppMediaService.upload` (cuota 1 GB, limpieza de S3 si falla) con una opción nueva para conservar formato en impresión (`uploadProcessedImage` tras normalizar con sharp en vez de `PRODUCT`/webp).
  - `PATCH /:id` (alt) y `DELETE /:id` (mismos permisos de escritura): borrar es lógico y **se rechaza con 409 `PRINT_IMAGE_IN_USE_001` y la lista de usos** si algún formato de la tienda (`store_print_format_configs.overrides`, plantillas `print_templates` con `store_id` de la tienda) la usa; patrón `TemplatesUsageService.assertNotInUse`.
- **Validación:** MIME permitido `image/png`, `image/jpeg`, `image/webp` (sin SVG ni AVIF para impresión, D7); firma mágica obligatoria con `sniffBinaryMime` (extender `AppMediaService.assertFile` para imágenes solo desde esta ruta); sharp `limitInputPixels` contra bombas de píxeles; `width`/`height` guardados.
- **URLs:** nunca públicas ni guardadas: en la definición va `media_id`; al renderizar se firma la key (24 h, `signUrl`), igual que el logo de la tienda.
- **Plantillas de biblioteca compartidas con la organización (D8):** una plantilla `is_shared` que se ve en otras tiendas no puede llevar imágenes `source: media` (la imagen es de una tienda): al compartir o guardar se rechaza con mensaje; `store_logo` sí se permite (cada tienda imprime su logo).
- **Apps no cambia:** no se toca `AppMediaService.list` ni las consultas de Vex de Apps; la nueva ruta solo agrega llamadas.

### S5 · Fiscales (no tapar ni desplazar CUFE, QR ni datos obligatorios)

Regla (D10), para `FISCAL_FORMATS` y validada **al guardar** (`assertSaveCompliance`) y **al renderizar** (`assertFiscalCompliance` + defensas del compositor):
1. **No desplazar:** una sección `image` en línea solo puede ir **antes** de la primera sección fiscal obligatoria o **después** de la última (por `order` entre las habilitadas). Entre dos obligatorias → error «En documentos fiscales las imágenes van antes de los datos fiscales o después de ellos, nunca en medio». Al renderizar, una definición vieja o fusionada que lo viole no dibuja esas imágenes (nunca mueve el CUFE).
2. **No tapar:** en fiscales la contramarca tiene opacidad máxima 15 % y, cuando existe, las cajas del CUFE (`renderCufeBoxSection`), el QR (`renderQrSection`), la tabla de impuestos y el encabezado fiscal llevan fondo blanco opaco y `z-index: 2`, así la contramarca nunca pasa por encima ni detrás del QR (legible por el lector). Ese CSS se emite solo si hay contramarca (regla de igualdad).
3. Tope de alto por imagen en línea en fiscales: 60 mm en hoja y 40 mm en rollo, para que el bloque fiscal no salte de página por una imagen.
4. pdfkit (factura, nota crédito): las imágenes «antes» se dibujan después del encabezado y las «después» tras el último bloque legal; la contramarca se dibuja primero en cada página (`doc.opacity`) y el QR se pinta sobre un rectángulo blanco (ver P8).
Spec: `print-fiscal-validator.service.spec.ts` (imagen en medio rechazada; antes/después aceptadas; opacidad de contramarca > 15 % rechazada) y spec del compositor (el CUFE y el QR quedan con `z-index` mayor y fondo opaco cuando hay contramarca; sin contramarca, HTML idéntico).

### S6 · Vex con imágenes

- **Herramienta nueva** `vex_print_template_list_images` (solo lectura): devuelve `{ id, alt, width, height }` de la galería de la tienda (máximo 30, las más recientes + las usadas en la definición), reutilizando la consulta de Vex de Apps (`vex-design.service.ts:2172-2195`) extraída a un helper compartido `listStoreGalleryImages`. Se agrega a `PRINT_TEMPLATE_DESIGN_TOOL_NAMES`, a `createVexPrintTemplateDesignTools`, a `TURN_BOUND_CONVERSATION_TOOLS` y a las negadas en `/admin/vex` como sus hermanas.
- **Contexto del turno** (`buildPromptContext`): describe el bloque `image` (campos, rangos, una sola contramarca, regla fiscal), `logo.sizing: 'exact'` al cambiar `size_mm`, y corrige `opacity (0-1)` → `0-100`. La lista de imágenes **no** va en el prompt (ahorra tokens): Vex la pide con la herramienta.
- **Validación de la propuesta** (`apply` → `reviewDraft`): además de AJV/regiones/variables/fiscal, `assertImagesOwned` rechaza `media_id` que no sea de la tienda o esté borrado y cualquier campo `url` en secciones `image`; los problemas vuelven a Vex sin aplicar. `keepStoreLogo` sigue igual.
- **Operaciones:** agregar, mover (`order`), redimensionar (`width_mm`), quitar (eliminar la sección) y contramarca (`mode`, posición, opacidad) se hacen editando la definición completa, como hoy (`vex_print_template_apply`).
- **Aplicar/descartar y versión:** sin cambios de flujo: la propuesta se pinta en la vista previa con la barra **Aplicar/Descartar**; Aplicar guarda con `version_source=vex` (versión deshacible desde Historial).
- **Cobro:** sin mecanismo nuevo: `assertTurnAiPool` antes del turno y `aiPool.consume` por tokens; sin saldo, el panel muestra el estado existente con «Mejorar plan» y «Recargar», y el editor manual sigue.
- Frontend: etiqueta de la herramienta nueva en `print-template-design-chat.service.ts:73-77` («Revisando las imágenes de la tienda») y sugerencias de prompt («Pon la firma al pie», «Agrega una contramarca con el logo al 10 %»).

### S7 · UI del editor

- **Paleta:** botón **Agregar bloque** (icono `plus`) en la pestaña Bloques con menú; primera entrada **Imagen** (`image-plus`). Crea `img_<random>` al final con `source: null` y lo selecciona.
- **Panel `image-panel.component.ts`** (patrón de `logo-panel`): origen (**Galería** / **Logo de la tienda**, control segmentado); miniatura con **Cambiar** y **Quitar**; **Subir imagen** (`upload`) y **Elegir de la galería** (`images`); **Ancho** (range + número, mm, máximo = ancho imprimible del papel, con nota en rollo 58 mm); **Alineación** (rejilla de 4 botones `align-left/center/right`, `maximize` con `aria-pressed`); **Opacidad**; interruptor **Contramarca** con rejilla 3×3 de **Posición** y **Personalizada** (dos sliders X/Y en %); texto alternativo; **Eliminar bloque** con confirmación. Avisos de reglas fiscales en línea.
- **Galería (`print-image-library-modal.component.ts`):** `app-modal` con `fullScreenOnMobile`; `app-file-upload-dropzone` (`accept` png/jpeg/webp, 5 MB); rejilla de miniaturas con búsqueda; estados **vacío** («Aún no tienes imágenes. Sube la primera.»), **carga** (esqueleto de miniaturas y barra de subida), **error** (mensaje y **Reintentar**), error de tipo/tamaño («Solo PNG, JPG o WebP de hasta 5 MB»), 409 de imagen en uso con la lista de formatos. Estructura tomada de `app-app-media-picker` sin acoplar al módulo de Apps.
- **Logo:** `logo-panel` usa defecto 14, rango 5–80, aviso de modo anterior (D1), escribe `sizing: 'exact'`; `canvas-region.ts` usa `size_mm ?? 14`.
- **Lienzo y selección:** región `kind: 'image'` en `canvas-region.ts` y `CanvasRegionKind`; el clic en la imagen de la vista previa selecciona el bloque (usa `data-section-id`).
- **Vista previa en vivo:** la de siempre (backend, 300 ms); la imagen subida aparece al terminar la subida.
- **Celular:** el panel en una columna, objetivos táctiles ≥ 40 px, galería a pantalla completa, sin desbordes a 360 px.
- **Iconos:** solo del registro (`image`, `image-plus`, `images`, `upload`, `upload-cloud`, `droplet`, `move-vertical`, `trash-2`, `plus`, `align-*`, `maximize`); los que falten se registran en `icons.registry.ts`. Sin emojis. Skills: `vendix-zoneless-signals`, `vendix-frontend-icons`, `vendix-frontend-modal`, `vendix-ui-ux`.

### S8 · Modelo de datos y migración

**Ninguna migración (D3).** La galería ya existe (`store_app_media`, scope de tienda registrado); la definición es Json y las claves nuevas (`sections[].image`, `logo.sizing`) son opcionales en el esquema AJV; los permisos son los de QUI-1199 (`store:templates:read/manage`) y los viejos de configuración. No se reescribe ninguna fila. Si la P4 encontrara que hace falta una columna, será aditiva e idempotente según `vendix-prisma-migrations`, con `-- DATA IMPACT: none` y anotada en el Log.

### S9 · Decisiones tomadas

| ID | Decisión | Motivo |
|---|---|---|
| D1 | Logo con modo versionado: sin `logo.sizing` se imprime exactamente como hoy (tope 64 px, defecto 14); `sizing: 'exact'` se activa al tocar el tamaño (editor o Vex). | La salida actual depende de los píxeles de cada archivo; no hay valor migrable que la reproduzca. Regla de oro. |
| D2 | `size_mm` del logo y `width_mm` de la imagen = ancho impreso en mm, conservando proporción, acotado al ancho imprimible. | Una sola semántica; el ticket pide «ancho en mm, conservando proporción». |
| D3 | Imágenes en la galería existente `store_app_media` (`app_kind = null`), con API propia de plantillas; sin migración. | Reutilizar sin duplicar; «imágenes ya subidas por la tienda» es una sola galería. |
| D4 | La definición guarda `media_id`, nunca URLs; se firma al renderizar; las borradas lógicamente siguen imprimiendo. | URLs firmadas caducan en 24 h; no romper lo guardado. |
| D5 | Máximo 8 imágenes y 1 contramarca por formato. | Peso de impresión y legibilidad. |
| D6 | Contramarca 5–30 % (defecto 10 %; fiscales máx. 15 %), escala de grises en rollo. | Texto legible; cabezal térmico. |
| D7 | Impresión acepta PNG, JPEG, WebP hasta 5 MB, máx. 2000 px; sin SVG (XSS) ni AVIF (soporte de impresión desigual). | Seguridad y compatibilidad. |
| D8 | Plantillas compartidas con la organización no llevan imágenes de galería (sí `store_logo`). | La galería es por tienda. |
| D9 | Con `custom_template` no hay bloque Imagen. | La plantilla a mano no usa secciones. |
| D10 | Fiscales: imágenes en línea solo antes o después del bloque fiscal; contramarca bajo cajas opacas de CUFE/QR. | Criterio fiscal del ticket. |
| D11 | PDF: el que coincide con la vista previa es el del mismo HTML (Prueba de impresión → Guardar como PDF) en todos los formatos; los PDF pdfkit de factura, nota crédito y remisión aprenden a dibujar imágenes, contramarca y logo exacto con la misma geometría (P8). | No hay motor HTML→PDF en servidor ni se pueden agregar dependencias; el pdfkit es el artefacto legal (E.11). |
| D12 | El logo propio del tiquete de despacho (`max-height: 30mm`) queda fuera de alcance. | No tiene control de tamaño en el editor. |
| D13 | Todo CSS/marcado nuevo se emite solo si la definición usa imágenes o `logo.sizing`. | Igualdad byte a byte. |
| D14 | Las specs de igualdad son fixtures en disco (`__fixtures__/print-output-parity/*.html` por el gateway real y `__fixtures__/pdf-draw-parity/*.json` con las llamadas de dibujo de pdfkit), regenerables solo a propósito con `PRINT_PARITY_UPDATE=1`. El spec de pdfkit cubre también la remisión. | Un diff legible por caso; nadie puede «actualizar el snapshot» sin querer. |
| D15 | Specs de print-formats y facturación se corren con `npx jest --runInBand -c jest.isolated.config.js <ruta>` (la config de CI para specs que llegan al cliente Prisma); con `test:path` el worker se queda sin heap. `tsc --noEmit` del backend completo no cabe en esta Mac (OOM aun con 6 GB): se tipa cada fase con un tsconfig temporal fuera del repo que extiende `tsconfig.json` y lista solo los archivos tocados; los errores del cliente Prisma compartido del repo principal (modelos de otras ramas) son ambientales. | Cerrojo y límite de RAM de la máquina. |
| D16 | P3 deja los builders pdfkit (factura, nota crédito, remisión) listos para el logo exacto con `company_logo_width_mm` (helper `print-formats/lib/pdf-logo.ts`, en hoja el emisor pasa debajo si el logo supera el 40 % del ancho útil); conectar ese dato desde la definición efectiva va en P8 junto con las imágenes. | Un solo cableado de la definición efectiva hacia pdfkit (P8) y P3 acotada; sin el dato, las llamadas de dibujo no cambian. |
| D17 | Specs de frontend: `npx ng test --watch=false --browsers=ChromeHeadless --ts-config tmp/qui1200/tsconfig.spec.json --include <spec>` con un tsconfig temporal (ignorado por git, borrado al terminar) que lista solo los specs de la fase; `tsc --noEmit` del frontend igual, con los archivos tocados. | El `node_modules` compartido no tiene `grapesjs` (QUI-1199), así que compilar todo `src/**` falla por un motivo ambiental ajeno al cambio. |
| D18 | Defecto del logo centralizado: `PRINT_LOGO_DEFAULT_SIZE_MM = 14` en `print-formats/lib/print-logo-size.ts` (backend) y su espejo `core/lib/print-logo-size.ts` (frontend). Con `position: full` el control de tamaño se deshabilita y lo explica. | Defecto igual en editor, lienzo e impresión. |
| D19 | La galería de impresión lista **todas** las imágenes activas de la tienda (cualquier `app_kind`), no solo las subidas desde impresión; `AppMediaService` se publica desde un módulo hoja `AppMediaModule` (Apps y Plantillas lo importan, una sola instancia); lo subido desde impresión usa `uploadPreparedImage` (formato conservado, `width`/`height` medidos, preset `ImageContext.PRINT_IMAGE` con miniatura 320 px `inside` sin recorte). | «Imágenes ya subidas por la tienda» es una sola galería (D3); la ruta de Apps no cambia. |
| D20 | La subida de impresión valida en el servicio (no en Multer): archivo vacío, más de 5 MB (`PRINT_IMAGE_TOO_LARGE_001`, 413), tipo declarado fuera de PNG/JPEG/WebP o firma mágica distinta del tipo declarado o imagen ilegible por sharp (`PRINT_IMAGE_INVALID_001`, 415). Multer solo pone un tope de memoria de 10 MB. sharp aplica la orientación EXIF, descarta metadatos, `limitInputPixels` 40 MP y lado mayor 2000 px sin agrandar. | Mensajes legibles del sistema de errores del repo y sin bombas de píxeles. |
| D21 | «En uso» = secciones `image` con `source: media` en los `overrides` de los formatos de la tienda y en las plantillas propias de la tienda (`print_templates.store_id`); las de la biblioteca de la organización no cuentan porque no pueden llevar imágenes de galería (D8). El 409 trae `details.uses` con `kind`, `ref` y `label` legible («Formato «Ticket de Venta POS»», «Plantilla «X» (Cotización)»). | Mismo patrón que `TEMPLATE_IN_USE_001`; nunca expone datos de otra tienda. |
| D22 | El gateway resuelve las imágenes y las pasa al compositor como 5.º argumento opcional (`PrintImageRenderContext`: mapa `media_id → url firmada` y `preview`); sin bloques `image` el compositor se llama exactamente como antes. Defectos del bloque: ancho 40 mm, alineación centro, opacidad 100 % (contramarca 10 %). En la vista previa, una imagen sin elegir dice «Elige una imagen para este bloque» y una no resuelta «Imagen no disponible»; en impresión no se dibuja nada. | Compositor síncrono y salida idéntica sin imágenes (D13); el editor puede seleccionar el bloque vacío. |
| D23 | Al guardar (formato de la tienda, plantilla de la tienda, edición de plantilla propia) un `media_id` que no es de la tienda responde 422 `PRINT_CONFIG_VALIDATION_001` con `details.media_ids`; las plantillas de la organización (`store_id` nulo) rechazan toda imagen de galería, compartidas o no (D8 en su forma más conservadora). La vista previa de perfiles de facturación (`profile-preview.service.ts`) compone sin galería: allí solo se ve `store_logo`. | La galería es por tienda; la vista previa de perfiles es del XML y no imprime. |
| D24 | Contramarca: capa `vx-watermark-layer` como primera hija del contenedor, con el `data-section-id` del bloque; el resto del contenido pasa a `position: relative; z-index: 1` solo cuando hay contramarca. Hoja: `position: fixed` del tamaño del área imprimible solo `@media print` (se repite por página); en pantalla `absolute` sobre el área de la primera página (repetirla en cada página simulada queda para la vista previa del editor, P9). Rollo: `absolute` sobre todo el tiquete, escala de grises. Si una definición vieja trae dos, solo se dibuja la primera; una contramarca sin imagen resuelta no dibuja nada, tampoco en la vista previa (se elige desde la lista de bloques). | Igualdad sin contramarca (D13) y legibilidad; la regla de una sola contramarca ya la exige el guardado (D5). |
| D25 | Fiscal (P7): el gateway marca el contexto de imágenes con `fiscal: true` según `FISCAL_FORMATS` (solo cuando la definición tiene bloques `image`; sin ellos el compositor se llama como siempre). Reglas puras en `print-formats/lib/print-fiscal-images.ts`, compartidas por validador y compositor: «en medio» se decide con el mismo orden del compositor (habilitadas, orden estable por `order`) sobre `fiscal_header`/`header`, `fiscal_cufe_box`/`document_info`, `fiscal_qr_section`, `items_table` y `totals_summary`. Al guardar, la regla de imágenes se evalúa antes que la de secciones DIAN (con su propio mensaje e id de regla `image_between:<id>` / `watermark_opacity`, que entran en la comparación «no peor»); al imprimir nunca bloquea: la imagen en medio se omite y la contramarca se acota a 15 %. Fondo blanco opaco y `z-index: 2` en `.section-header`, `.section-doc-info`, `.section-cufe-box`, `.section-qr-fiscal` y `.section-taxes` (el encabezado normal también lleva el NIT). Tope de alto con `max-height` + `object-fit: contain` (conserva proporción). La vista previa de perfiles de facturación (sin contexto de imágenes) no aplica estas defensas: no imprime y lo guardado ya cumple la regla. | Ticket: CUFE, QR y datos obligatorios nunca tapados ni desplazados; regla de oro (D13). |

### S10 · Riesgos

- **Regla de oro:** cualquier cambio en `compose` o pdfkit puede alterar la salida. Mitigación: P2 congela el HTML de los 17 formatos de fábrica en todos sus papeles más dos personalizados (y las llamadas de dibujo de pdfkit) **antes** de tocar código; D13.
- **Fiscal DIAN:** una imagen que empuja el QR a otra página o lo tapa. Mitigación: D10 en guardar y en render, topes de alto, spec.
- **Tenant:** imprimir la imagen de otra tienda. Mitigación: resolución solo por `store_id` de la tienda que imprime (scope), `assertImagesOwned` en Vex, D8 en biblioteca compartida, spec de aislamiento.
- **Contramarca multipágina:** `position: fixed` en impresión repite por página en Chromium; Safari puede diferir. Mitigación: spec de HTML y QA en entorno (pendiente, como D162 de QUI-1199).
- **Térmicas:** imágenes de color salen con tramado. Mitigación: escala de grises y opacidad mínima 5 %.
- **pdfkit:** dibujar con opacidad cambia el PDF legal solo si la tienda agrega imágenes; sin ellas, llamadas idénticas (spec).
- **Costo de IA:** la lista de imágenes por herramienta, no en el prompt.
- **Coordinación:** `git merge origin/develop` al inicio de cada corrida; QUI-1199 puede seguir moviendo líneas.

### Reusable assets

`PrintLayoutComposerService`, `PrintGatewayService`, `PrintFormatsService.validateTemplateDefinition`, `PrintFiscalValidatorService`, `resolvePrintGeometry`, `PX_PER_MM`, `signStoreLogoUrl`, `S3Service` (`uploadProcessedImage`, `signUrl`), `sniffBinaryMime`, `AppMediaService`, `store_app_media`, `TemplatesUsageService.assertNotInUse`, `TemplateVersionsService`, herramientas y servicio de Vex de impresión, `VexDesignChatPanelComponent`, `TemplateVexSession`, `PrintFormatsFacade`, `logo-panel` (patrón), `app-modal`, `app-file-upload-dropzone`, `app-button`, `app-icon`, `icons.registry.ts`.

### Verification (end-to-end)

Pasos humanos de la historia en el vhost con Playwright cuando haya entorno; en este encargo: specs de cada fase con heavy-lock (uno por invocación), `tsc --noEmit` de backend y frontend con heavy-lock al cerrar cada fase que toque TS, `npm run prisma-singleton:audit` si cambia un `*.module.ts`, y la matriz formato por formato (P10) en el PR.

### Knowledge gaps

No hay skill para «galería de imágenes de la tienda reutilizada fuera de Apps»; sugerirla al cerrar. `vendix-print-geometry` no cubre imágenes ni contramarca; actualizarla en P11.

---

## Tasks

Ruta: inline salvo que se indique; delegación solo por la regla de escritores paralelos (P5/P6 frente a P4 si se corren a la vez con superficies disjuntas).

- [x] **P1 · Commit del plan ODD y preparación** · Copiar este plan a `odd/tasks/imagenes-impresion.md`, `git fetch origin develop` + merge, reconfirmar las líneas de S1 en el worktree, cargar `sopus`. · Verify: `git log -1`, plan en el repo. · Commit: `docs(plantillas): plan ODD de imágenes en formatos de impresión (QUI-1200)`.
- [x] **P2 · Spec de igualdad de salida antes/después** (S2, S3, D13) · Skills: vendix-print-geometry · Files: `PF/services/__tests__/print-output-parity.spec.ts` (nuevo) + `PF/services/__tests__/__fixtures__/print-output-parity/*.html` generados con el código actual, `BE/src/domains/store/invoicing/services/__tests__/invoice-pdf-logo-parity.spec.ts` (registro de llamadas de dibujo de pdfkit con doc simulado) · Casos: 17 formatos de fábrica con datos de ejemplo fijos en su papel, ticket POS en 58 y 80 mm, factura en carta, A4 y media carta, y dos personalizados (logo `size_mm` 10 y 25 con imagen pequeña y grande, `position: full`, opacidad 60). · Verify: spec GREEN sobre el código sin cambios. Commit propio (caracterización).
- [x] **P3 · Logo de tamaño real + compatibilidad** (S2, D1, D2) · Skills: vendix-print-geometry, vendix-zoneless-signals · Files: `PF/services/print-layout-composer.service.ts` (helper `renderLogoImage`), `PF/schemas/definition-v2.schema.json` (`logo.sizing`), `PF/interfaces/print-format.interface.ts`, `FE/core/models/print-formats.model.ts`, `FPF/components/print-properties-panel/logo-panel.component.ts`, `TP/print/lib/canvas-region.ts`, `invoice-pdf.builder.ts`, `dispatch-note-pdf.builder.ts`, `PF/vex-design/print-template-design.service.ts` (prompt) · Specs: P2 sigue GREEN; nuevo `print-logo-sizing.spec.ts` (5, 14, 17, 40, 80 mm en rollo y hoja: `width: Xmm` exacto, acotado a 48 mm en 58 mm); `logo-panel.component.spec.ts` (defecto 14, aviso, escribe `sizing`); `canvas-region.spec.ts`. · Risk: item 3 (salida de impresión compartida).
- [x] **P4 · Galería de imágenes para impresión (API + S3)** (S4, D3, D4, D7, D8) · Skills: vendix-s3-storage, vendix-backend, vendix-permissions, vendix-prisma-scopes, vendix-error-handling, vendix-validation · Files: `PF/controllers/print-images.controller.ts`, `PF/services/print-images.service.ts` (nuevos), `AM/app-media.service.ts` (opción de conservar formato y firma mágica, sin cambiar Apps), `BE/src/common/errors/error-codes.ts` (`PRINT_IMAGE_IN_USE_001`, `PRINT_IMAGE_INVALID_001`), `PF/print-formats.module.ts` · Specs: `print-images.controller.spec.ts` (permisos, 5 MB, MIME, firma mágica falsa, otra tienda 404, 409 en uso con lista), `print-images.service.spec.ts`, regresión `app-media.service.spec.ts`. · Verify: además `npm run prisma-singleton:audit`. · Risk: items 1 y 2 (almacenamiento, permisos, alcance por tienda).
- [x] **P5 · Bloque Imagen en el compositor (en línea, rollo y hoja)** (S3) · Skills: vendix-print-geometry · Files: esquema, enum, interfaces, `print-layout-composer.service.ts` (`case 'image'`), `print-gateway.service.ts` (resolución de `media_id` en preview y render), `ajv-instance.ts` (reglas extra), `PF/services/print-formats.service.ts` (validación al guardar, D8) · Specs: `print-image-block.spec.ts` (58/80 mm, carta/A4/media carta, alineaciones, opacidad, escala de grises en rollo, imagen ausente, otra tienda no se resuelve, preview = render para el mismo documento), `section-type-exhaustiveness.spec.ts`, P2 GREEN.
- [x] **P6 · Contramarca** (S3, D5, D6) · Files: compositor (capa, CSS condicional), esquema · Specs: `print-watermark.spec.ts` (8 posiciones + personalizada, rollo absoluto y hoja fija por página, opacidad acotada, una sola contramarca, contenido con `z-index` mayor), P2 GREEN.
- [x] **P7 · Protección fiscal** (S5, D10) · Skills: vendix-dian-enablement · Files: `PF/services/print-fiscal-validator.service.ts`, compositor (fondos opacos y topes condicionales) · Specs: `print-fiscal-validator.service.spec.ts`, spec del compositor fiscal, P2 GREEN. · Risk: item 1 (documento fiscal).
- [ ] **P8 · PDF pdfkit con imágenes, contramarca y logo exacto** (S5.4, D11) · Files: `invoice-pdf.builder.ts`, `invoice-pdf.service.ts`, `FiscalInvoicePdfRenderService`, `dispatch-note-pdf.builder.ts` (reciben imágenes resueltas de la definición efectiva) · Specs: `invoice-pdf-images.spec.ts` (imágenes antes/después, contramarca por página con opacidad, QR sobre fondo blanco, sin imágenes = mismas llamadas que P2), `dispatch-note-pdf.builder.spec.ts`. · Risk: item 1.
- [ ] **P9 · UI del editor** (S7) · Skills: vendix-zoneless-signals, vendix-frontend-icons, vendix-frontend-modal, vendix-angular-forms, vendix-ui-ux, vendix-frontend · Files: `print-sections-editor.component.ts` (Agregar bloque), `section-panel.component.ts`, `print-properties-panel.component.ts`, `image-panel.component.ts`, `print-image-library-modal.component.ts`, `print-images.service.ts` (frontend), `canvas-region.ts`, `print-formats.model.ts`, `icons.registry.ts` · Specs: `image-panel.component.spec.ts`, `print-image-library-modal.component.spec.ts` (vacío, carga, error, tipo/tamaño, 409), `print-sections-editor.component.spec.ts` (agregar, ordenar, eliminar), `canvas-region.spec.ts`, `print-template-editor.page.spec.ts`.
- [ ] **P10 · Vex con imágenes** (S6) · Skills: vendix-vex-agent, vendix-ai-agent-tools, vendix-ai-platform-core, vendix-redis-quota · Files: `vex-print-template-design.tools.ts`, `print-template-design.{types,service}.ts`, helper `listStoreGalleryImages` (extraído de `vex-design.service.ts` sin cambiar su resultado), `ai-chat.service.ts` (listas de herramientas), `print-template-design-chat.service.ts` (etiqueta) · Specs: `vex-print-template-design.tools.spec.ts` (lista solo de la tienda), `print-template-design.service.spec.ts` (media ajeno o URL rechazados; firma en pie y contramarca aceptadas; `sizing` al cambiar tamaño), `ai-chat.vex-design.spec.ts` (cobro y sin saldo), `ai-tool-registry.closed-catalog.spec.ts`, regresión de Vex de Apps. · Risk: item 2 (herramientas de IA).
- [ ] **P11 · Verificación formato por formato** · Tabla de los 17 formatos × (sin imágenes idéntico; imagen en línea; contramarca; logo 5/80 mm; fiscal) con el spec que lo cubre; actualizar `vendix-print-geometry`; `tsc --noEmit` backend y frontend con heavy-lock.
- [ ] **P12 · Pulido de UI y cierre** · Revisión de estados, celular a 360/768/1024 px por lectura de plantilla y specs, textos, accesibilidad (`aria-pressed`, `alt`), cierre del Log y la matriz.

### Matriz de trazabilidad

| Criterio de aceptación | Fase | Spec |
|---|---|---|
| Firma en el pie del Ticket POS; prueba de impresión = vista previa | P4, P5, P9 | `print-image-block.spec.ts` (preview = render), `image-panel.component.spec.ts`, `print-images.controller.spec.ts` |
| Código de barras fijo al final de cotización en carta | P5, P9 | `print-image-block.spec.ts` (cotización carta, `full`) |
| Contramarca logo 10 % centro en factura hoja; texto legible; PDF coincide | P6, P7, P8 | `print-watermark.spec.ts`, spec fiscal del compositor, `invoice-pdf-images.spec.ts` |
| Logo 5–80 mm en vista previa e impresión (rollo y hoja) | P3, P8 | `print-logo-sizing.spec.ts`, `logo-panel.component.spec.ts`, `invoice-pdf-images.spec.ts` |
| Vex agrega firma en el pie y contramarca; aplicar y descartar | P10 | `print-template-design.service.spec.ts`, `vex-print-template-design.tools.spec.ts`, `print-template-editor.page.spec.ts` |
| Factura electrónica: CUFE, QR y datos fiscales sin tapar | P7, P8 | `print-fiscal-validator.service.spec.ts`, `invoice-pdf-images.spec.ts` |
| Formato existente sin cambios idéntico | P2 (y todas) | `print-output-parity.spec.ts`, `invoice-pdf-logo-parity.spec.ts` |
| Iconos del sistema, carga/error/vacío, celular | P9, P12 | `print-image-library-modal.component.spec.ts`, `image-panel.component.spec.ts` |
| Todo uso de Vex descuenta del saldo | P10 | `ai-chat.vex-design.spec.ts` |

## Log

- L1 (2026-12-09) — Pedido original: ticket QUI-1200 (`TICKET.md`) y reglas de Rafael del 9-dic 00:43 (`REGLAS-RAFAEL.md`), fase P0 «Inventario y plan ODD».
- 2026-12-09 — P0: inventario con cuatro exploradores de solo lectura (pipeline y logo, almacenamiento S3, Vex de impresión y saldo, UI del editor) sobre la rama de QUI-1199 `f063277b97`, con verificación directa del logo (`composer:436-441,545-550`, `logo-panel.component.ts:85-100,185`, `canvas-region.ts:43-44`, seeds sin `logo`) y de la ausencia de motor HTML→PDF (`BE/package.json`). Sin ediciones en el repo ni tests. Siguiente: P1.
- 2026-12-09 — P2: `print-output-parity.spec.ts` (31 casos: 17 de fábrica con logo de tienda, POS 58/80, factura carta/A4/media carta, vista previa POS y factura, tienda sin logo, `custom_template`, personalizados con logo 10 mm rollo, 25 mm `full` hoja, 40 mm fiscal) e `invoice-pdf-logo-parity.spec.ts` (8 casos: factura carta/A4/media carta/80/58, nota crédito, sin logo, remisión) GREEN sobre el código sin cambios. Prueba de mutación: cambiar el defecto 14 → 15 del compositor rompe los casos con logo. Hallazgo para P3: con `position: full` el compositor emite `max-height: auto` (CSS inválido, inofensivo); queda congelado así en el modo anterior. Commit `f51df3ddd5`.
- 2026-12-09 — P3: `logo.sizing: 'exact'` en esquema e interfaces (backend y frontend); helper `renderLogoMarkup` reemplaza las dos copias del compositor; `resolveExactLogoWidthMm` acota al ancho de contenido; pdfkit con `measureExactPdfLogo` (D16); `logo-panel` con defecto 14, rango 5–80, aviso de modo anterior, máximo del papel, `aria-pressed`; lienzo con 14; Vex marca `sizing: 'exact'` al cambiar `size_mm` y el prompt usa opacidad 0–100. Specs: `print-logo-sizing.spec.ts` (43), `invoice-pdf-logo-exact.spec.ts` (10), `print-template-design.service.spec.ts` (24), `logo-panel.component.spec.ts` (8), `canvas-region.spec.ts` (7) y la paridad de P2 (31 + 8) GREEN. `tsc --noEmit` acotado: frontend 0 errores; backend 0 en archivos tocados (26 ambientales del cliente Prisma compartido, D15). Commit `558ce82452`. Siguiente: P4.
- 2026-12-09 — P4: API `store/templates/print/images` (`GET` lista con búsqueda, paginación, URL firmada y `in_use`; `POST` un archivo; `PATCH :id` texto alternativo; `DELETE :id` lógico con 409 si está en uso) con permisos de plantillas (`store:templates:read|manage` o los de configuración); `PrintImagesService` valida tipo, firma mágica y tamaño y normaliza con sharp; `AppMediaService.uploadPreparedImage` (cuota 1 GB, limpieza de S3 si falla la subida o la fila); helper `collectPrintImageMediaIds` para P5; códigos `PRINT_IMAGE_NOT_FOUND_001`, `PRINT_IMAGE_INVALID_001`, `PRINT_IMAGE_TOO_LARGE_001`, `PRINT_IMAGE_IN_USE_001`. Decisiones D19-D21. Specs: `print-images.service.spec.ts` (17), `print-images.controller.spec.ts` (14, HTTP con el `PermissionsGuard` real y supertest), `app-media.service.spec.ts` (11, regresión de Apps) GREEN. `prisma-singleton:audit` OK. `tsc --noEmit` acotado: 0 errores propios; el único error en archivos tocados es `print_templates.store_id` del cliente Prisma compartido, el mismo que ya da `print-formats.service.ts` (ambiental, D15).
- 2026-12-09 — P5: `case 'image'` en el compositor (`renderImageSection`: ancho exacto en mm acotado al contenido, `full` = 100 %, alineación, opacidad 5–100 %, escala de grises en rollo, sin partir entre páginas; CSS solo con imágenes en línea habilitadas), `image` en `PrintSectionTypeEnum` (23 tipos), propiedad `sections[].image` en el esquema con `if type = image then required image`, reglas extra de AJV (máximo 8, una contramarca, `media_id` obligatorio con galería, contramarca ≤ 30 %) con mensajes en español, resolución en el gateway solo por `store_id` de la tienda (preview y render), y validación al guardar (D22, D23). Specs: `print-image-block.spec.ts` (51), `print-image-validation.spec.ts` (12), `section-type-exhaustiveness.spec.ts` (4), `print-output-parity.spec.ts` (31), `print-logo-sizing.spec.ts` (43), `definition-v2.spec.ts` (12), `describe-definition-errors.spec.ts` (7), `print-formats.service.spec.ts` (37), `print-gateway.preview-template.spec.ts` (12), `print-layout-composer.service.spec.ts` (43), `print-layout-composer.v2.spec.ts` (51), `merge-definition.spec.ts` (10) GREEN. `tsc --noEmit` acotado: 0 errores propios (solo `print_templates.store_id` del cliente Prisma compartido, D15). Siguiente: P6.
- 2026-12-09 — P6: contramarca en el compositor (`renderWatermarkLayer`, `watermarkPositionCss`, `watermarkCss`): centro, arriba, abajo, cuatro esquinas y personalizada (centro de la imagen en % del área, acotado 0–100), ancho en mm acotado, opacidad 5–30 % (defecto 10 %), hoja fija por página al imprimir y rollo sobre todo el tiquete en escala de grises; CSS y capa solo con contramarca habilitada y resuelta (D24). Specs: `print-watermark.spec.ts` (18), `print-image-block.spec.ts` (51, el caso de contramarca ahora comprueba que no sale en línea), `print-output-parity.spec.ts` (31), `print-layout-composer.v2.spec.ts` (51), `print-logo-sizing.spec.ts` (43), `section-type-exhaustiveness.spec.ts` (4) GREEN. `tsc --noEmit` acotado: 0 errores propios (D15). Siguiente: P7.
- 2026-12-09 — P7: `lib/print-fiscal-images.ts` (`fiscalMisplacedImageSections`, `fiscalWatermarkTooOpaque`, topes 60/40 mm y 15 %); `PrintFiscalValidatorService` rechaza al guardar la imagen en línea entre datos fiscales y la contramarca > 15 % (422 `PRINT_FISCAL_STRUCTURE_VIOLATION_001`, mensajes en español) y describe la regla a Vex; el compositor omite la imagen en medio, acota alto y opacidad y pone fondos opacos con `z-index: 2` solo con contramarca en fiscales; el gateway pasa `fiscal` en el contexto (D25). Specs: `print-fiscal-images.spec.ts` (26), `print-fiscal-validator.service.spec.ts` (26), `print-watermark.spec.ts` (18), `print-image-block.spec.ts` (51), `print-output-parity.spec.ts` (31), `print-formats.service.spec.ts` (37), `print-gateway.preview-template.spec.ts` (12), `print-layout-composer.v2.spec.ts` (51), `print-template-design.service.spec.ts` (23) GREEN. `tsc --noEmit` acotado: 0 errores propios (2 ambientales del cliente Prisma compartido en `print-gateway.service.ts:667`, D15). Siguiente: P8.
