# QUI-1212 · Editor de recetas en dos paneles

Objetivo: rediseñar el editor de recetas (crear y editar) en dos paneles, con selector de producto con búsqueda remota, sin cambiar reglas de negocio ni lo que se guarda.
Rama: `feat/qui-1212-editor-recetas` desde `origin/develop` 4d8503436d. Entrega: un PR a `develop` (squash).
Runner: `cd apps/frontend && heavy-lock.sh run -- npx ng test --include=<spec> --watch=false --browsers=ChromeHeadless` (un spec por invocación; el spec nuevo entra en la lista Karma de `.github/workflows/ci.yml`).

## Historia de usuario

Como encargado de cocina o producción en el panel de la tienda (escritorio, tablet o celular), quiero crear y editar recetas en una pantalla de dos paneles, para ver de un vistazo la configuración y los ingredientes y organizar mejor mis recetas.

Pasos para probar en pantalla:
1. Inicia sesión como `owner@techsolutions.co` en una tienda con restaurante en `https://vendix.com` y abre Restaurante → Recetas → «Nueva receta».
2. En escritorio ves a la izquierda un panel angosto «Configuración» (producto, unidad y cantidad de rendimiento, merma global, receta activa) y a la derecha un panel ancho con «Ingredientes» y, debajo, «Indicaciones de preparación».
3. En «Producto» abre el selector y escribe parte del nombre o del código (SKU) de un plato preparado: la lista se filtra en el servidor y muestra los platos y variantes que coinciden.
4. Pulsa «Agregar ingrediente», elige un insumo, escribe la cantidad y la merma, marca «Opcional» si aplica y quita una fila con el botón de papelera, todo sin salir del panel derecho.
5. Guarda: la receta se crea igual que antes. Abre una receta existente, pulsa «Editar», cambia una cantidad y guarda: se actualiza igual que antes.
6. Reduce la ventana a tablet o celular: los paneles se apilan (primero configuración, luego ingredientes e indicaciones) sin cortes ni scroll horizontal.

## Specs

- **S1 — Dos paneles en escritorio.** «Panel izquierdo (angosto, entre un tercio y dos quintos del ancho): nombre de la receta, producto asociado y el resto de la configuración (rendimiento, unidad, estado, etc.). Panel derecho (ancho): agregar y ordenar los ingredientes (cantidad y unidad) y, debajo, las notas o indicaciones de preparación.» Proporción elegida: 3/8 (37,5 %) izquierda y 5/8 derecha desde `lg` (1024 px).
  - Supuesto: la receta no tiene campo «nombre» propio; su nombre es el del producto asociado. No se agrega un campo nuevo (cambiaría el payload, prohibido por S5).
  - Supuesto: «ordenar» no se implementa como reordenamiento manual: `recipe_items` no tiene columna de orden y persistirlo exigiría migración y cambio de payload (prohibido por S5). Decide Rafael.
- **S2 — Selector de producto con búsqueda.** «El selector de producto permite buscar escribiendo por nombre o código, igual que los demás selectores con búsqueda de Vendix.» Se reutiliza `app-selector` con `[searchable]` y `[remoteSearch]` (QUI-1030, mismo uso que estaciones de servicio). Búsqueda en servidor (`search` del listado de productos: nombre y SKU), con debounce de 250 ms, aviso «Buscando productos…» y «escribe … para afinar» si la página llega llena, reintento tras error, y 50 resultados por consulta (dos consultas: `product_type=prepared` y `is_batch_produced=true`, unidas por id). Se conservan las reglas: solo productos preparados o producidos en lote y, si el plato tiene variantes, solo variantes.
  - El atajo del KDS (`recipes/new?product_id=…&product_variant_id=…`) sigue preseleccionando el plato aunque no esté en la primera página: se consulta su detalle (solo si está activo y es candidato; si el usuario ya eligió a mano, manda su elección).
  - En edición el producto sigue bloqueado y se muestra el de la receta sin cargar el catálogo.
- **S3 — Ingredientes en el panel derecho.** «Agregar, editar y quitar ingredientes se hace sin salir del panel derecho y se ve claro.» Filas con grilla por áreas (media queries; no container queries porque `container-type` encerraría el desplegable del selector), contador de ingredientes, mismos campos y validaciones de hoy.
- **S4 — Apilado en tablet y celular.** «En tablet y celular los paneles se apilan: primero la configuración y luego ingredientes e indicaciones.» Sin cortes ni desbordes.
- **S5 — Mismo payload.** «Crear y editar una receta sigue guardando lo mismo que hoy.» `create`/`update`/`replaceItems` reciben exactamente los mismos campos y valores.
- **S6 — Fuera de mi cierre.** «Rafael aprueba el nuevo diseño.» Queda pendiente en el REPORTE.

Archivos críticos: `restaurant-ops/recipes/pages/recipe-form-page/*`, `restaurant-ops/recipes/components/recipe-items-editor/*`. Se reutiliza: `app-selector` (remoteSearch), `ProductsService.getProducts`/`getProductById`, `app-card`, `app-sticky-header`.

## Tasks

| ID | Specs | Ruta | Estado | Evidencia |
| --- | --- | --- | --- | --- |
| T1 | S2, S5 | inline | hecho | spec `recipe-form-page.component.spec.ts` |
| T2 | S1, S3, S4 | inline | hecho | spec `recipe-form-page.component.spec.ts` + revisión de plantilla |
| T3 | S1-S5 | revisión ciega (subagente) | hecho | r3 92/100, sin BLOCKER/MAJOR; CI verde (run 49199922023) |

Ruta: una sola unidad de comportamiento (una pantalla); sin motivo de escritores paralelos, todo inline.

## Log

- L1 (2026-12-13) Pedido: «QUI-1212 · Editor de recetas en dos paneles … Crear y editar una receta guarda exactamente lo mismo que hoy (mismo payload). El último criterio del ticket («Rafael aprueba el nuevo diseño») NO lo cierras tú.»
- L2 Exploración: `app-selector` ya soporta `remoteSearch` (QUI-1030). El listado de productos acepta `search`, `product_type` e `is_batch_produced`. `recipe_items` no tiene orden persistido.
- L3 Revisión ciega r1 (Opus): 58/100. BLOCKER: el spec usaba `fakeAsync` y el arnés Karma es zoneless (sin zone-testing) → pasado al reloj de Jasmine. MAJOR: «ordenar» sin implementar → se mantiene como decisión de Rafael (el backend lista `recipe_items` por `id asc`; un orden manual de los existentes se perdería al recargar sin migración). MINOR corregidos: reintento tras error, aviso de búsqueda/resultados recortados, atajo rechaza productos inactivos, elección manual gana a la respuesta tardía del atajo, aserciones del spec y casos nuevos (atajo en primera página, ver → editar). NIT: encabezados h2, contador con `sr-only`.
- L4 Revisión ciega r2 (Opus): 68/100. BLOCKER: `debounceTime` compara con `Date.now()`; el spec instalaba `jasmine.clock()` sin `mockDate` → agregado. MINOR corregidos: nombre accesible de «Quitar ingrediente» vía `ariaLabel` del `app-button` (el `aria-label` del host no llega al `<button>`), la opción fijada del atajo solo se muestra mientras es el valor elegido. NIT sin cambio: el aviso «Buscando productos…» va en el `helpText` del selector compartido (sin `aria-live`).
- L5 Revisión r3 (lista cerrada F1-F13): 92/100, sin BLOCKER ni MAJOR; F3 («ordenar») queda como decisión de Rafael. CI: el job Frontend moría por heap en el build AOT desde #1871 → `NODE_OPTIONS=--max-old-space-size=6144` en ese job; el spec necesitó stubs de `CurrencyFormatService` y del detalle de producto. CI verde: Karma 5978/5978 (incluye los 17 casos nuevos). Spec no corrido en local: freno de RAM (swap 5,6-7,4 GB) y candado ocupado. Pendiente S6: aprobación del diseño por Rafael.
