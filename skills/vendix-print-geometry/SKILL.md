---
name: vendix-print-geometry
description: >
  Regla del ancho imprimible (QUI-950): tickets en rollo al ancho del cabezal, no del papel; `printable_width_mm`, `resolvePrintGeometry`; logo, imágenes y contramarca en mm (QUI-1200). Trigger: print formats/templates, ticket térmico, PDF de rollo, ticket cortado a los lados, logo o imágenes impresas.
license: MIT
metadata:
  author: rzyfront
  version: "1.2"
  scope: [root]
  auto_invoke:
    - "Editing print formats, print templates, thermal ticket layout or paper geometry"
    - "Adding a new print route or PDF builder for rolls"
    - "Debugging a ticket cut at the sides"
    - "Adding a new paper format to print formats"
    - "Changing the printed logo size, image blocks or watermark of print formats"
allowed-tools: Read, Edit, Write, Glob, Grep, Bash
---

# Vendix Print Geometry

Aplica al editar formatos/plantillas de impresión, añadir rutas de impresión o builders PDF de rollo, o nuevos formatos de papel.

Un cabezal térmico no imprime todo el ancho del papel: rollo 80 mm imprime ~72 mm (algunos 64 mm / 512 puntos) y rollo 58 mm ~48 mm. Si el contenido se arma a `papel − 2×1,5 mm` (≈77 mm) los laterales salen cortados ("LIENTE", "$59.0("). Esta skill fija la regla que lo impide por construcción. Origen: QUI-950.

## Critical Rules

1. **Se maqueta al ancho imprimible, nunca al ancho del papel.** `width_mm` es el papel; el contenido mide `content_width_mm <= printable_width_mm`.
2. **Una sola fuente:** `printable_width_mm` en `libs/print-formats/schemas/geometry-data.ts` (thermal_80 = 72, thermal_58 = 48, a4 = 200, letter/half_letter = 206). Se copia byte a byte con `npm run sync:geometry` (`scripts/sync-print-geometry.ts`) a:
   - `apps/backend/src/domains/store/print-formats/lib/geometry-data.ts`
   - `apps/frontend/src/app/core/lib/geometry-data.ts`
   La copia de `apps/mobile` no se sincroniza (mobile no se toca salvo tarea explícita).
3. **Nadie calcula geometría por su cuenta:** todo pasa por el kernel `resolvePrintGeometry(paper)`.
4. **El clamp ocurre al renderizar**, no se migran filas guardadas (regla 6 de migraciones: no mutar datos de negocio). Prod tiene márgenes 0 y 1,5 mm guardados; el kernel los neutraliza.
5. Impresión sin diálogo (`--kiosk-printing`, agente local) está fuera de alcance: ticket QUI-951.

6. **Vendix Print (`apps/print`): los mm son iguales en toda impresora; los puntos no.** 80 mm = 576 puntos a 203 dpi y 512 a 180 dpi (Epson TM-T88). El cabezal sale de `layout::head` (elegido en la app, en Vendix, controlador, 203); nunca un ancho en puntos fijo.

## Kernel

`apps/backend/src/domains/store/print-formats/lib/print-geometry.ts` — `resolvePrintGeometry(paper)` pura. Espejo idéntico en lógica: `apps/frontend/src/app/core/lib/print-geometry.ts` (solo difiere `lookupPaper`; cualquier cambio va en AMBOS). Spec: `lib/__tests__/print-geometry.spec.ts`.

Devuelve `{ is_roll, format, page_size, margins{top,right,bottom,left}, paper_width_mm, printable_width_mm, content_width_mm }`.

Reglas:
- Rollo: `printable` se acota a `[w−16, w−4]` (80 mm: 64..76; 58 mm: 42..54).
- Rollo: margen lateral = `max(guardado, (w − printable)/2 + ROLL_TEXT_MARGIN_MM)` (QUI-1508: 1,5 mm entre el borde imprimible y el texto, para impresoras que imprimen un poco menos o corridas). Contenido: 69 mm en rollo de 80 y 45 mm en 58. Va en el ancho del contenido, no en `padding`: Vendix Print anula el `padding` de `.print-container`. Solo la regla de calibración usa `edge_to_edge`. Margen vertical por defecto 1,5 mm.
- Hoja: margen por defecto 10 mm, mínimo 5 mm por lado.
- Tolera margen 0/ausente, `landscape`, `is_roll` incoherente con `format`, formato desconocido.
- Los builders pdfkit usan un helper local `rollMarginPt` (en `invoice-pdf.builder.ts` y `dispatch-routes/route-flow/pdf-export.service.ts`) derivado de esa geometría.

## Esquema y consumidores

Detalle: `references/consumidores.md` (schema `printable_width_mm` 42–76, `checkPrintableWidthRange`, error `PRINT_CONFIG_VALIDATION_001`, escritura saneada, y tabla de consumidores: composer, PDF de factura, PDF de planilla, `DocumentPrintService`, editor). Leer bajo demanda. Las plantillas locales de rollo (`pos-ticket.service.ts`, cierre de caja, precuenta) **no fijan anchos**: heredan el del wrapper `.vx-print-root`.

(PF = `apps/backend/src/domains/store/print-formats`)

## Checklist: nuevo formato de papel

1. Agregar el formato en `libs/print-formats/schemas/geometry-data.ts` con `printable_width_mm`.
2. Correr `npm run sync:geometry` (no editar las copias a mano).
3. Agregar la definición en `PF/print-templates/paper-definitions.ts` (`printable_width_mm`).
4. Verificar rango en el schema y `checkPrintableWidthRange` si cambia el rango válido.
5. Extender la matriz de `print-geometry.spec.ts` (margen 0 / 1,5 / ausente, landscape, `is_roll` incoherente).
6. Correr el gate `page-geometry.spec.ts` (detecta copias desincronizadas).

## Checklist: nueva ruta de impresión o PDF builder para rollo

1. Obtener ancho de contenido y márgenes de `resolvePrintGeometry`; nunca de `width_mm`.
2. HTML: pasar por el composer / `DocumentPrintService`, sin `@page` propio ni anchos fijos.
3. pdfkit: tamaño de página = papel, márgenes laterales >= los del kernel (patrón `rollMarginPt`); contenido, QR y logo acotados a `content_width_mm`.
4. Texto inquebrantable (emails, nombres largos): ajustar (`overflow-wrap: anywhere`), no `overflow: hidden` (corta en silencio).
5. Probar con contenido hostil y en 58 mm.
6. Tablas con montos: en rollo ningún número ni título se parte. Los anchos configurados pasan por `fitRollTableColumns` (`PF/lib/roll-table-columns.ts`): cede la descripción y, si no alcanza, baja la letra (mínimo 6 pt).

## Logo, imágenes y contramarca en mm (QUI-1200)

- **Logo:** sin `logo.sizing` se dibuja como antes (tope 64 px, salida congelada); con `sizing: 'exact'` el `size_mm` es el ancho impreso real (5–80 mm), acotado a `content_width_mm` con `resolveExactLogoWidthMm` (`PF/lib/print-logo-size.ts`). Lo usan el compositor (encabezado normal y fiscal) y los builders pdfkit.
- **Logo en tickets (QUI-1442):** un ticket (rollo) con logo propio y sin tamaño elegido imprime 28 mm en 80 mm y 20 mm en 58 mm. Se resuelve al imprimir con `withTicketLogoDefault` en el gateway; nada guardado cambia. `sizing: 'fit'` = `size_mm` es el lado más largo (un logo vertical no pasa de ese alto). Tener `size_mm` o `position: 'full'` es haber elegido: se respeta. No aplica a hojas, a la comanda, al logo de Vendix ni al defecto de los PDF pdfkit. El logo de la tienda se guarda hasta 640 × 640 px (`ImageContext.STORE_LOGO`); el aviso de logo borroso nunca pide más que eso.
- **Bloque `image`:** `width_mm` = ancho impreso conservando proporción, acotado a `content_width_mm`; `full` = 100 %. En rollo va en escala de grises. Guarda `media_id` (galería de la tienda), nunca URLs; se firma al renderizar.
- **Contramarca:** una por formato, capa `vx-watermark-layer` detrás del contenido (`z-index` 0/1); rollo `absolute` sobre todo el tiquete, hoja `fixed` del tamaño del área imprimible (se repite por página). Opacidad 5–30 %.
- **Fiscales** (`FISCAL_FORMATS`): imagen en línea solo antes o después de las secciones obligatorias, alto máximo 60 mm hoja / 40 mm rollo; contramarca máx. 15 % con CUFE, QR, impuestos y emisor sobre fondo blanco (`PF/lib/print-fiscal-images.ts`).
- **Regla de oro:** sin imágenes ni `sizing`, ni el contexto de imágenes ni su CSS existen; la salida es byte a byte la de antes. Lo congela `print-output-parity.spec.ts` (regenerar solo a propósito con `PRINT_PARITY_UPDATE=1`).

## Anti-patrones

- Anchos fijos en plantillas de rollo (80mm, 302px, 75–85 mm).
- Margen 0 en rollo (editor o `@page margin 0` forzado en el frontend).
- Usar `width_mm` como ancho de contenido.
- Editar una copia de `geometry-data.ts` en vez del canónico + script de sync.
- Cambiar el kernel en un solo lado (backend o frontend).
- `overflow: hidden` o `transform: scale` para "arreglar" el desborde.
- Migración que reescribe márgenes de `print_templates` / `store_print_format_configs`.
- Calcular el ancho del logo o de una imagen fuera de `resolveExactLogoWidthMm` / `resolvePrintImageWidthMm`, o en px.
- CSS o contexto nuevo que se emite aunque el formato no use la función (rompe la paridad de las tiendas existentes).

## Tests

Una ruta por invocación (rutas relativas a `apps/backend`). Los specs de `print-formats` que pasan por el gateway real se quedan sin heap con `test:path`: correrlos con `npx jest --runInBand -c jest.isolated.config.js <ruta>`.

```bash
npm run test:path -w apps/backend -- src/domains/store/print-formats/lib/__tests__/print-geometry.spec.ts
npm run test:path -w apps/backend -- src/domains/store/print-formats/__tests__/page-geometry.spec.ts
npm run test:path -w apps/backend -- src/domains/store/print-formats/services/__tests__/print-layout-composer.v2.spec.ts
# QUI-1200: paridad antes/después y matriz de los 17 formatos (sin imágenes, imagen, contramarca, logo 5/80 mm, fiscal)
npx jest --runInBand -c jest.isolated.config.js src/domains/store/print-formats/services/__tests__/print-output-parity.spec.ts
npx jest --runInBand -c jest.isolated.config.js src/domains/store/print-formats/services/__tests__/print-format-matrix.spec.ts
```

Un formato nuevo de fábrica entra solo en la matriz (recorre `SYSTEM_PRINT_TEMPLATES`); genera su fixture de paridad a propósito.

## Related Skills

- `vendix-known-errors` — entrada "ticket térmico se corta en los laterales"
- `vendix-settings-system` — configuración por tienda
- `vendix-dispatch-routes` — PDF de planilla
- `vendix-date-timezone` — fechas en impresos
- `vendix-prisma-migrations` — por qué no se migran márgenes guardados
