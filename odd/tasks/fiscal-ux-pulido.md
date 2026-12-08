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
| T0 | plan | inline | hecho | (este commit) |
| T1 | S4 | inline | pendiente | |
| T2 | S5 | inline | pendiente | |
| T3 | S1 | inline | pendiente | |
| T4 | S2 | inline | pendiente | |
| T5 | S3 | inline | pendiente | |
| T6 | S6 | inline | pendiente | |
| T7 | verificación final | inline | pendiente | |

Ruta inline: cambios pequeños y dependientes en los mismos archivos; ningún trigger de delegación (sopus cargado, sin workers).

## Log

- L1 (2026-12-08, pedido): `/Users/rzy/.openclaw/tmp/encargos/fiscal-pulido/TICKET.md` — «limpiemos esos detalles pequeños, que no quede ningún detalle, que quede todo perfecto».
- L2: exploración hecha; hallazgos ubicados (arriba).
