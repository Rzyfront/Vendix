# fiscal-ux-pulido — dejar perfecto lo fiscal del PR #1792

Rama `fix/fiscal-ux-pulido` (desde `origin/develop`, base 882f40d46). Commits locales pequeños; push/PR los hace la orquestadora.
Runner (siempre `~/.openclaw/workspace/scripts/heavy-lock.sh run -- …`, un spec por invocación): `cd apps/frontend && npx ng test --include <spec> --watch=false --browsers=ChromeHeadless`. Compilación acotada con `ngc` (tsconfig `noEmit` en `apps/frontend/tmp/`, ignorado).

## Specs

Historia: Como dueño de una tienda (o de una organización) en el panel web, quiero que la franja del panel principal, Operación fiscal (`/admin/fiscal/dashboard`) e Identidad fiscal (`/admin/fiscal/identity`) se vean limpias, sin campos repetidos ni textos ocultos, y que se lean bien en celular, para configurar lo fiscal sin confusiones.

- **S1 · CIIU una sola vez.** Abrir Identidad fiscal → ver un único «Código CIIU» en la sección «Actividad económica»; «Ubicación fiscal» ya no lo repite. Guardar y volver a abrir → el mismo código.
  - Hallazgo: `legal-data-form.component.ts:328` (`ciiu`, sección Actividad) y `:433` (`ciiu_code`, fieldset «Ubicación DIAN» de la sección Ubicación).
  - Corrección: en modo por secciones se muestra solo el campo de Actividad; al prellenar toma `ciiu_code` (el que usa el ICA) o, si no hay, `ciiu`; al guardar envía el mismo valor en `ciiu` y `ciiu_code` (no se pierde ninguno). El escaneo de RUT llena ambos. Los asistentes de activación (modo compacto) no cambian.
- **S2 · Descripción visible en «Otras responsabilidades».** Cada código agregado muestra su descripción debajo, en texto pequeño, sin pasar el ratón (también en táctil).
  - Hallazgo: `legal-data-form.component.ts:666` (`[attr.title]` con la descripción).
  - Corrección: los chips pasan a tarjetas compactas (código + nombre + descripción en una o dos líneas, `line-clamp-2`), en rejilla de 1 columna en celular y 2 en `sm+`; botón «Quitar» con `aria-label` que nombra el código.
- **S3 · «Próximas obligaciones» sin desbordar.** En pantallas medianas, a media pantalla y en celular la lista no se aprieta ni se desborda.
  - Hallazgo: `fiscal-dashboard.component.ts:355-361` (5 columnas dentro de una tarjeta de media pantalla en `lg+`).
  - Corrección: tabla de 3 columnas — «Obligación» (tipo en negrita y debajo periodo · entidad, apilado con plantilla), «Vence», «Estado»; en celular siguen las tarjetas del `ResponsiveDataView` (mismo patrón del repo).
- **S4 · Sin líneas en blanco sobrantes.** `superadmin-fiscal-operations.controller.ts:151-152` y `fiscal-operations.service.ts:346-347` (doble línea en blanco que dejó el retiro de `flow-state`).
- **S5 · Un solo `viewChild`.** `fiscal-identity-panel.component.ts:354` (`legalFormRef`) y `:380` (`legalForm`, `required`) consultan el mismo hijo. Queda una sola consulta opcional (`legalForm`), con guarda donde se usa (el formulario no existe mientras carga).
- **S6 · Pasada de lupa (cero detalles)** sobre todo el diff de #1792, sin cambiar comportamiento:
  - Ayudas con `app-tooltip` (`help-circle`) en el formulario y el dashboard: el icono recibe foco (`tabindex="0"`, `role="img"` + `aria-label`) para que se abra también al tocar/teclado.
  - Modo oscuro: filas de responsabilidades/retenciones usaban `hover:bg-gray-50` → `hover:bg-[var(--color-surface-secondary)]`.
  - Ubicación fiscal en modo por secciones: el par auxiliar «Referencia geográfica (api-colombia)» repetía Departamento/Ciudad (mismos controles) y mostraba jerga técnica («IDs no-DANE»); se oculta en modo por secciones y el texto de ayuda queda en español claro.
  - Dashboard: los pendientes no tapan su detalle con `aria-label` (se usa texto `sr-only`), estado de la barra de guardado con `aria-live`, enlace «Revisar» de la franja con `aria-label` descriptivo.
  - Franja del panel: se mantiene una línea de 36 px, icono del sistema, sin emojis (verificado).

**Decisiones (opción recomendada, sin esperar aprobación):**
- D1: el campo visible de CIIU es el de «Actividad económica» (casilla 46 del RUT, donde lo busca la persona); si lo guardado difiere, gana `ciiu_code` porque es el que calcula el ICA.
- D2: la descripción visible reemplaza al `title`; no se agrega ningún tooltip nuevo.
- D3: la tabla de obligaciones no cambia de datos ni de orden; solo se apilan columnas secundarias.

**Archivos**: `shared/components/forms/legal-data-form/legal-data-form.component.ts` (+spec), `fiscal-operations/components/fiscal-identity-panel.component.ts` (+spec), `fiscal-operations/components/fiscal-dashboard.component.ts` (+spec), `store/dashboard/components/fiscal-setup-banner/*`, `fiscal-operations/services/fiscal-operations.service.ts`, backend `superadmin-fiscal-operations.controller.ts`.

## Tasks

| ID | Specs | Ruta | Estado | Commit |
|----|-------|------|--------|--------|
| T0 | plan | inline | hecho | 862086967 |
| T1 | S4 | inline | hecho | 95d910c71 |
| T2 | S5 | inline | hecho | eb8a50838 |
| T3 | S1 | inline | hecho (RED 3 → GREEN) | e95f41d0d |
| T4 | S2 | inline | hecho (RED → GREEN) | e0ca1adc0 |
| T5 | S3 | inline | hecho (RED → GREEN) | 8784729a2 |
| T6 | S6 | inline | hecho | 73c00d092 |
| T7 | verificación final | inline | hecho | (este commit) |
| T8 | revisión r1 (H1-H10) | inline | hecho (RED → GREEN en H1, H2, H3, H4, H7) | 7ea6a555d … 281f66a2d |
| T9 | revisión r2 (H1-H5 + observación) | inline | hecho (RED → GREEN en H1, H2, H4, H5; H3 fijado y visto fallar sin la línea) | e42876104 … 2a7f49d56 |
| T10 | revisión r3 (H1-H7) | inline | hecho (RED → GREEN en H2-H7; H1 sin test: solo mueve un comentario) | 269e9409e … b25bb7003 |

Ruta inline: cambios pequeños y dependientes en los mismos archivos; ningún trigger de delegación (sopus cargado, sin workers).

## Log

- L1 (2026-12-08, pedido): `/Users/rzy/.openclaw/tmp/encargos/fiscal-pulido/TICKET.md` — «limpiemos esos detalles pequeños, que no quede ningún detalle, que quede todo perfecto».
- L2: exploración hecha; hallazgos ubicados (arriba).
- L3 (T3): el par «Referencia geográfica (api-colombia)» se oculta también en modo por secciones (repetía Departamento/Ciudad); va en el mismo commit que el CIIU porque es la misma deduplicación de Ubicación fiscal. Los asistentes de activación conservan ambos campos y el par auxiliar.
- L4 (T5): la tabla usa `@defer (on viewport)`; el spec renderiza el bloque con `getDeferBlocks()` para verificar las 3 columnas y la celda apilada.
- L5 (T6): textos ajustados además de lo planeado: «Volver a escanear RUT» (antes «Re-escanear RUT») y «No se pudo cargar la configuración fiscal» (antes «…el checklist…»); icono del error de carga en rojo.
- L6 (T7, verificación): specs con heavy-lock y tsconfig acotado (stubs de `grapesjs`, ajeno y sin instalar en el node_modules compartido): legal-data-form 26/26, fiscal-identity-panel 13/13, fiscal-dashboard 10/10, fiscal-setup-banner 9/9. `ngc` acotado sobre los 4 componentes + servicio: 0 errores (único aviso NG8011 en `fiscal-module-notice`, ajeno y previo). Sin líneas en blanco dobles ni espacios finales en los archivos de #1792; un solo `viewChild`; sin `title` en las responsabilidades; iconos todos registrados, cero emojis. Playwright MCP no disponible en la sesión (no conecta: falta `npx` en su PATH): sin verificación visual contra el vhost.

Risk: none de los ítems 1-5 (solo UI; el guardado de CIIU envía el mismo valor en `ciiu` y `ciiu_code`, campos que el endpoint ya acepta). Área fiscal: marcar para la revisión del gate.

- L7 (2026-12-08, revisión ciega r1, 83/100): corregidos H1-H10. H1: «Próximas obligaciones» envuelve en vez de truncar (truncate en tabla de layout automático ensanchaba la columna: 826 px en 360 px → cabe); test mide el desborde en Chrome. H2: si `ciiu` y `ciiu_code` guardados difieren, aviso de una línea junto al campo y la barra marca «Tienes cambios sin guardar» hasta guardar. H3: «Quitar» 28 × 28 px. H4: «Ubicación DIAN» de una columna en modo por secciones. H5-H10: indentación, comentario, etiqueta «Código CIIU» y ejemplo «Ej: 4711», specs sin `as never` y sin `legalValid.set(true)`, saltos de línea finales. `maxlength` del CIIU se queda en 10 (igual al `@MaxLength(10)` del DTO). Specs con heavy-lock sobre copia en /tmp (stubs de grapesjs, import scss quitado solo en la copia): fiscal-dashboard 11/11, legal-data-form 30/30, fiscal-identity-panel 14/14.

- L8 (2026-12-08, revisión ciega r2, 86/100): corregidos H1-H5. H1: la descripción de «Otras responsabilidades» se ve completa (sin `line-clamp-2`); test a 320 px con un texto de 170 caracteres. H2: «Descartar» depende solo de ediciones reales (`hasEdits`); el CIIU en conflicto deja «Guardar» habilitado y la barra dice «Guarda para unificar el CIIU». H3: test del escaneo de RUT (ciiu y ciiu_code en 5611, en el formulario y en el PATCH). H4: en modo por secciones `ciiu` tiene `maxLength(10)` (el `@MaxLength(10)` de `ciiu_code`); un valor más largo ya guardado se marca en el campo y en la lista de problemas. Decisión: `maxLength(10)` y no `pattern(/^\d{4}$/)`, para no bloquear valores que el backend acepta. H5: la fila del encabezado de «Próximas obligaciones» envuelve (`flex-wrap gap-x-2 gap-y-1`) y el contador no se parte (`whitespace-nowrap`). Observación aplicada: `emptyMessage` repetido quitado. Observación no aplicada: `OnPush` en el panel y el formulario (previo a la rama, cambia la detección de un formulario reactivo con plantillas basadas en métodos; fuera del pulido). Hallazgo lateral: `organization/orders/orders-list.component.ts` importa su CSS como global (`.flex.gap-2.items-center { justify-content: center; flex-wrap: wrap }`); fuera de alcance. Specs con heavy-lock sobre copia en /tmp: legal-data-form 33/33, fiscal-identity-panel 16/16, fiscal-dashboard 12/12.

- L9 (2026-12-08, revisión ciega r3, 92/100): corregidos H1-H7. H1: el JSDoc de las etiquetas vuelve a quedar pegado a `REQUIRED_LABELS`. H2: si `getOverview` falla, las 4 estadísticas y «Riesgo operativo» muestran «—» (nunca 0) y el contador del encabezado se oculta; «Riesgo operativo» tiene esqueleto mientras carga. H3: el porcentaje va en `text-text-primary` y el tono pasa a la barra (`bg-success`/`bg-warning`/`bg-error`); «Cierres abiertos», «Documentos rechazados» y «N vencidas» usan `text-warning-700`/`text-error-700` (AA en claro y oscuro). H4: el formulario recibe `savedCiiu` y el conflicto sigue lo guardado en el servidor, así que escanear un RUT no lo esconde. H5: sin la rama muerta de `checklistItemClass`; un pendiente sin destino (plataforma) es un `<div>`, no un `<button>`. H6: la ayuda del CIIU dice «4 dígitos; con él se calcula la tarifa de ICA.» (el ejemplo queda solo en el marcador). H7: esqueletos con `role="status"` «Cargando…» fuera del `aria-hidden`. Specs con heavy-lock (tsconfig acotado fuera del árbol, stubs de grapesjs): legal-data-form 34/34, fiscal-identity-panel 18/18, fiscal-dashboard 17/17.
