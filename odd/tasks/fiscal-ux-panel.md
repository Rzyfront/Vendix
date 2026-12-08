# fiscal-ux-panel — panel principal sin indicadores invasivos, dashboard fiscal priorizado e Identidad fiscal que carga bien

Rama `feat/fiscal-ux-panel` (desde `origin/develop`). Entrega: commits locales por fase; push/PR los hace la orquestadora.
Runner (siempre con `~/.openclaw/workspace/scripts/heavy-lock.sh run -- …`, un spec por invocación): frontend `cd apps/frontend && npx ng test --include <spec> --watch=false --browsers=ChromeHeadless`; backend `cd apps/backend && npx jest -c jest.isolated.config.js --runInBand <spec>`. Compilación acotada: `npx tsc -p apps/frontend/tsconfig.app.json --noEmit`.

## Specs

**Historias de usuario**

- **S1 · Banner en el panel principal.** Como dueño de una tienda en el panel web (`/admin/dashboard`), quiero ver como máximo una línea discreta que diga que faltan configuraciones fiscales, para enterarme sin que me tapen el panel, e ir a Operación fiscal a ver el detalle.
  - Pasos: entrar a `/admin/dashboard` con una tienda a la que le falta configuración fiscal → ver una franja de una línea («Faltan configuraciones fiscales» + «Revisar») de 30-40 px → tocar «Revisar» → llega a `/admin/fiscal/dashboard`. Con todo configurado, no aparece nada. En celular la franja sigue en una línea sin desbordar.
  - Aceptación: la tarjeta `app-fiscal-setup-status-card` («Estado de tu configuración fiscal») ya no existe; la franja mide 30-40 px (`h-9` = 36 px), una línea con `truncate`; solo se muestra si algún ítem del checklist está incompleto; un error de carga no muestra nada.
  - Literal de Rafael: «necesito quitar este indicador de acá y nunca jamás poner indicadores tan invasivos en el panel principal; que sea una regla nunca volver a poner un indicador tan intrusivo aquí. De pronto un banner súper delgadito de 30-40 píxeles que diga en resumen que faltan configuraciones en el apartado fiscal y ya, y que envíe al módulo de operación fiscal, en donde sí se vean todos los detalles de cosas que faltan.»
- **S2 · Regla permanente escrita.** Texto: «Nunca poner indicadores/tarjetas invasivas o intrusivas en el panel principal (dashboard). Como máximo un banner de una línea (30-40 px) que enlace al módulo donde están los detalles». Va en `skills/vendix-ui-ux/SKILL.md` (reglas de diseño del frontend) y en `CLAUDE.md` del repo (sección de reglas), que Claude y Gemini leen siempre.
- **S3 · Quitar «Flujo del período».** Como dueño en Operación fiscal (`/admin/fiscal/dashboard`), no quiero ver la sección «Flujo del período» porque no me sirve. Rafael: «es inútil, no sirve de nada; retirarla … Quitarlo y limpiar todas las funcionalidades que abarcan esta sección».
  - Aceptación: la sección no aparece; `grep` de `Flujo del período`, `getFlowState`, `FiscalFlowState`, `flow-state` en `apps/frontend` no devuelve nada; los endpoints HTTP `GET {store|organization|super-admin}/fiscal/flow-state` se retiran (solo los usaba esta sección; la app móvil no los usa).
- **S4 · Dashboard fiscal reordenado.** Arriba «Configuración fiscal» (estado + todo lo que falta, con su detalle y enlace a cada pieza: es lo que el banner del panel resume) y «Próximas obligaciones» con protagonismo, visibles sin scroll en escritorio. Rafael: «mucho mejor darle más prioridad a esto». Regla vigente: los módulos fiscales se ven y configuran en cualquier plan; solo la emisión se bloquea por plan (no se agrega ningún bloqueo).
  - Pasos: abrir `/admin/fiscal/dashboard` en escritorio → ver primero Configuración fiscal y Próximas obligaciones lado a lado; debajo los indicadores y el riesgo operativo.
- **S5 · Responsabilidades cargan al abrir (causa raíz + test).** Como dueño en Identidad fiscal (`/admin/fiscal/identity`), quiero ver marcadas al abrir todas las responsabilidades guardadas (principales y «Otras responsabilidades», p. ej. O-13, O-15, O-23, O-47, R-99-PN) para no tener que volver a escogerlas.
  - Pasos: guardar O-48 + O-13 + O-15 → salir → volver a abrir → ver O-48 encendida y O-13/O-15 como chips en «Otras responsabilidades», fuera del buscador.
  - Aceptación: un test que falla antes del arreglo y pasa después; códigos viejos (`13`, `o-5`, `R-99-PJ`) se muestran normalizados.
- **S6 · Rediseño de Identidad fiscal.** Secciones claras (identificación; ubicación fiscal; responsabilidades y tributos con buscador y descripción de cada código; actividad económica CIIU; retenciones), resumen de estado arriba, validaciones inline, guardar con feedback (barra fija con «cambios sin guardar», Descartar/Guardar), estados de carga, vacío y error, celular cuidado; lo guardado se ve igual al volver a abrir, en tienda y en modo fiscal organizacional (mismo componente, scope por ruta).

**Decisiones tomadas (opción recomendada, sin esperar aprobación — REGLAS)**

- D1: el servicio backend `FiscalFlowStateService` y su DTO **se conservan**: los usa la herramienta de Vexi `get_fiscal_flow_state` (`ai-engine/tools/domains/fiscal.tools.ts:684`). Solo se retiran los 3 endpoints HTTP que consumía la sección y todo el código frontend.
- D2: el banner es un componente nuevo `app-fiscal-setup-banner` en `store/dashboard/components/`; reutiliza `FiscalOperationsService.getConfigChecklist('store')` y la misma regla de visibilidad que la tarjeta (tienda con fiscal_scope STORE + dueño o permiso `store:fiscal:dashboard:read`).
- D3: el arreglo de S5 vive en el formulario compartido `LegalDataFormComponent` (lo usan identidad y el asistente de activación), así ambos cargan bien.
- D4: los indicadores (stats) del dashboard fiscal bajan debajo de Configuración + Próximas obligaciones.

**Causa raíz de S5**

`LegalDataFormComponent` prellena el formulario con `form.patchValue(v, { emitEvent: false })` (`legal-data-form.component.ts:1081`). La lista de «Otras responsabilidades» (`selectedSecondaryCodes`), las opciones del buscador (`availableSecondaryOptions`) y el aviso O-48/O-49 (`vatConflict`) leen `taxResponsibilitiesValue`, un `toSignal(valueChanges)` que **no se entera** de un patch sin evento. Resultado: al abrir, los chips de las responsabilidades adicionales salen vacíos y el buscador las ofrece como si no estuvieran; solo aparecían tras tocar otro toggle. Además lo guardado no se normalizaba (`13` ≠ `O-13`), así que códigos antiguos no encendían su toggle. Arreglo: espejo de responsabilidades como `signal` escrito en cada escritura (prefill incluido) y normalización al prellenar.

**Archivos críticos**: `store/dashboard/dashboard.component.ts`, `store/dashboard/components/fiscal-setup-banner/*`, `fiscal-operations/components/fiscal-flow-dashboard.component.ts`, `fiscal-operations/services/fiscal-operations.service.ts`, `fiscal-operations/interfaces/fiscal-operations.interface.ts`, `fiscal-operations/components/fiscal-identity-panel.component.ts`, `shared/components/forms/legal-data-form/legal-data-form.component.ts`, backend `store-fiscal.controller.ts`, `organization-fiscal.controller.ts`, `superadmin-fiscal-operations.controller.ts`, `.github/workflows/ci.yml` (lista `--include`), `skills/vendix-ui-ux/SKILL.md`, `CLAUDE.md`.

**Se reutiliza**: `getConfigChecklist`, `fiscalChecklistRoute`, `FiscalPendingListComponent`, `ResponsiveDataViewComponent`, `app-icon`, `app-button`, `app-card`, `app-alert-banner`.

## Tasks

| ID | Specs | Ruta | Estado | Commit |
|----|-------|------|--------|--------|
| P0 | plan | inline | hecho | (este commit) |
| P1 | S1, S2 | inline | pendiente | |
| P2 | S3, S4 | inline | pendiente | |
| P3 | S5 | inline | pendiente | |
| P4 | S6 | inline | pendiente | |
| P5 | S1-S6 verificación final + tsc acotado | inline | pendiente | |

Ruta inline: ninguna fase tiene escritor paralelo independiente de varios minutos con superficie disjunta que lo justifique; sopus cargado, sin delegación.

Risk: item 3 (se retiran endpoints HTTP `flow-state`; único consumidor era la sección borrada) y área fiscal/tenant (alto riesgo del repo, marcar para RDD).

## Log

- L1 (2026-12-08, pedido literal): ver `/Users/rzy/.openclaw/tmp/encargos/fiscal-ux/TICKET.md` (secciones 1, 2 y 3, citadas en S1-S6).
- L2: exploración hecha; causa raíz de S5 identificada (arriba). D1-D4 tomadas.
