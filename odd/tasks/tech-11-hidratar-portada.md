# TECH-11 — Que la portada de vendix.online hidrate en vez de repintarse

## Specs

**Historia.** Como visitante que abre vendix.online desde un celular, quiero que la portada que ya veo en pantalla quede usable sin que se vuelva a pintar, para que la página cargue rápido y Google la mida como rápida.

**Por qué.**
- Lighthouse móvil del 27-nov da LCP 6,6 s con TTFB de 177 ms y 5,1 s de hilo principal (evidencia `TECH-11-lighthouse-portada-2026-11-27.md` en el seguimiento SEO).
- La causa: `index.marketing-preview.html` monta `<app-root ngSkipHydration>` (#1227). El navegador recibe la portada prerenderizada, pero `main.ts` arranca `AppComponent`, que pasa por `<app-loading>`, resuelve el dominio contra la API y monta el `VendixLandingComponent` del router. Ese DOM nuevo reemplaza al del servidor, y el H1 repintado es el que Lighthouse toma como LCP.
- Hoy no se puede hidratar porque el árbol del servidor (`MarketingPreviewComponent > app-vendix-landing`) y el del cliente (`AppComponent > app-loading` → router) son distintos. `check-marketing-preview.cjs` exige `ngSkipHydration` justamente por eso.

**Decisión que se pide a Rafael.** Que el navegador arranque en vendix.online `/` **el mismo árbol** que se prerenderiza y lo hidrate. Esta entrada se llama arranque comercial. El resto de rutas y hosts siguen con el arranque actual, sin cambios.

**Cómo probarlo (lo que se observa):**
1. Abre https://vendix.online/ en Chrome móvil (o DevTools con throttling «Slow 4G» y CPU 4×) con la consola abierta.
2. La portada aparece y no parpadea ni se vuelve a dibujar. La consola no muestra errores de hidratación (NG0500–NG0507). Como `main.ts` hoy silencia NG0505, esta prueba se hace sin ese filtro (punto 7 del diseño).
3. Pulsa «Prueba gratis», «Precios» y un sector del menú: cada uno abre su página normal, con carga completa. El registro conserva el plan y la fuente del alta, que viven en localStorage. Para la fuente: entra a `https://vendix.online/?utm_source=prueba&utm_medium=cpc`, pulsa «Prueba gratis» y completa el alta; en Super Admin → fuentes del alta la organización aparece con `utm_source=prueba`, no como directa.
4. Con sesión iniciada en vendix.online, la portada se ve igual que hoy y «Ir al panel» funciona.
5. Lighthouse móvil sobre `/` (3 corridas, mediana) frente a la línea base del 27-nov.

**Criterios de aceptación:**
- [ ] En `/` de vendix.online y www.vendix.online la portada hidrata: el H1 del HTML es el mismo nodo después del arranque (sin repintado) y no hay errores NG05xx en consola.
- [ ] LCP móvil (mediana de 3) ≤ 2,5 s, o al menos 50 % menos que los 6,6 s de la línea base.
- [ ] Cualquier otra ruta, tenant o host arranca exactamente como hoy con `AppComponent`.
- [ ] Los enlaces internos de la portada llevan a su página. Fuera de `/` es una navegación completa y nunca una pantalla en blanco.
- [ ] El banner de consentimiento, GA4 tras aceptar, los planes de la API, el formulario de contacto y la calculadora ROI funcionan igual.
- [ ] La fuente del alta (UTM y referrer) se captura en el arranque comercial: una visita de campaña que entra por `/` y se registra queda con su fuente, no como directa.
- [ ] Los planes llegan al navegador por `TransferState`: el primer render del cliente muestra los mismos planes que el HTML, sin estado de carga.
- [ ] `check-marketing-preview.cjs` y `marketing-preview.test.cjs` exigen lo contrario de hoy: sin `ngSkipHydration` en el HTML comercial y con el marcador del arranque comercial. El shell neutro (`dist/vendix/browser/index.html`) sigue sin landing.

**Diseño propuesto:**

1. **Un solo componente raíz comercial, compartido.** Se saca `MarketingPreviewComponent` de `main.marketing-preview.server.ts` a `src/app/public/landing/marketing-root.component.ts`: selector `app-root` con `<app-vendix-landing />`. Lo usan el prerender y el arranque del navegador, así los dos árboles son idénticos por construcción.
2. **Proveedores separados del inicializador.** `app.config.ts` exporta `baseAppProviders` (store, http, interceptores, zoneless, temas, toasts…) y `appConfig = { providers: [...baseAppProviders, APP_INITIALIZER de RouteManager] }`. El arranque comercial usa `baseAppProviders` + `provideClientHydration()` + un router propio, sin el inicializador que espera la resolución de dominio.
   - **La fuente del alta no se pierde.** Hoy `captureSignupAttribution(window)` solo se llama dentro de ese `APP_INITIALIZER` (`app.config.ts:69`). El arranque comercial la llama también, porque al pasar a `/auth/register` la URL ya no trae los UTM y el referrer es vendix.online. Las dos entradas usan la misma función.
3. **Elección de entrada en `main.ts`**, antes de `bootstrapApplication`:
   - Si `location.hostname` es `vendix.online` o `www.vendix.online`, `location.pathname === '/'` y el HTML trae `<app-root data-marketing-prerender>`, se arranca `MarketingRootComponent` con la configuración comercial.
   - Si no, todo sigue como hoy.
   - El marcador lo pone `index.marketing-preview.html`. El shell neutro no lo lleva, así un `/` servido por el shell neutro nunca entra por aquí.
4. **Router mínimo del arranque comercial:**
   - `''` no monta nada, porque el landing ya está en la plantilla raíz.
   - `**` carga una ruta-puente que hace `window.location.assign(url)`. Así un `routerLink` a `/pricing` o `/auth/register` termina en el arranque normal, con su resolución de dominio, tal como si se hubiera entrado por esa URL.
   - El landing tiene 20 `routerLink` y un `router.navigate(['/auth/register'], …)`; no hay que tocarlos.
5. **Lo que el landing toma del tenant.** El landing lee `tenantFacade.tenantConfig$` solo para nombre y logo, y ya fija un valor por defecto («Vendix», `vlogo.png`). Sin resolución de dominio se queda con ese valor, que es lo que prerenderiza el servidor (mismo HTML, sin mismatch).
6. **Planes resueltos antes de hidratar.** Hoy el prerender inyecta los planes con `useValue` (`main.marketing-preview.server.ts:35`), sin `HttpClient`, así que no viajan al navegador. En el cliente `plans` arranca vacío y `loadingPlans` en `true` (`vendix-landing.component.ts:372-373`), y el primer render no coincide con el HTML. El servidor guarda los planes en `TransferState` con una clave propia y el arranque comercial provee `PublicPlansService` leyendo esa clave. Si la clave no está (HTML viejo), se cargan de la API como hoy.
7. **La prueba de consola no puede dar un falso verde.** `main.ts:17` silencia NG0505, uno de los errores que el criterio prohíbe. El filtro no se aplica en el arranque comercial, y la prueba de hidratación se corre con la consola sin filtrar.
8. **Plantillas comprobadas.** `provideClientHydration(withEventReplay())` guarda los clics hechos antes de terminar la hidratación. Lo que difiere a propósito entre servidor y navegador, como el banner de consentimiento, que solo existe en el navegador, va con `@defer (on idle)` o `ngSkipHydration` **solo en ese componente**, no en la raíz.

**Archivos críticos:**

| Archivo | Cambio |
|---|---|
| `apps/frontend/src/main.ts` | Elegir entre arranque comercial y normal |
| `apps/frontend/src/main.marketing-preview.server.ts` | Usar el componente raíz compartido |
| `apps/frontend/src/app/public/landing/marketing-root.component.ts` (nuevo) | Raíz `app-root` con el landing |
| `apps/frontend/src/app/public/landing/marketing-client.config.ts` (nuevo) | `baseAppProviders` + hidratación + router mínimo con puente |
| `apps/frontend/src/app/app.config.ts` | Exportar `baseAppProviders` sin cambiar `appConfig` |
| `apps/frontend/src/app/core/utils/signup-attribution.ts` | Sin cambio de lógica; se llama también desde el arranque comercial |
| `apps/frontend/src/app/public/landing/vendix-landing/vendix-landing.component.ts` | Planes iniciales desde `TransferState` cuando existen |
| `apps/frontend/src/index.marketing-preview.html` | Quitar `ngSkipHydration`, añadir `data-marketing-prerender` |
| `apps/frontend/scripts/check-marketing-preview.cjs`, `marketing-preview.test.cjs` | Invertir la aserción y comprobar el marcador |
| `infra/cloudfront/spa-rewrite.js` | Sin cambios: `/` ya sirve `/marketing/index.html` |

**Se reutiliza:**
- `VendixLandingComponent` tal cual;
- `loadMarketingPreviewPlans` (los planes ya van en el HTML);
- `CommercialConsentService`;
- el puente de recarga completa, que es el mismo comportamiento que hoy tienen las páginas comerciales servidas por CloudFront.

**Riesgos y mitigación:**
- *Mismatch de hidratación* (consola NG0500+): se prueba con build de producción servido como en CloudFront (`/marketing/index.html` en `/`). Se corrige por componente, nunca volviendo a `ngSkipHydration` en la raíz.
- *Estado que el landing esperaba del arranque normal* (auth, config del tenant): con sesión iniciada se revisa «Ir al panel». Si hace falta, el arranque comercial despacha solo `initializeApp` del store, sin esperar rutas.
- *Doble bundle*: el arranque comercial es un import dinámico desde `main.ts`, así que las demás rutas no lo descargan.
- Es alto riesgo de experiencia, por ser la página de mayor tráfico, pero no toca auth, datos ni dinero. Va a `develop` con prueba en staging antes del release.

**Alternativa descartada:** solo «no reemplazar el DOM hasta tener la landing lista». El nodo repintado sigue contando como un nuevo LCP, así que no baja la métrica.

## Tasks
1. [x] Rafael aprueba el diseño (merge de #1823 el 14-dic y de las correcciones #1918 el 15-dic).
2. [x] `baseAppProviders` en `app.config.ts` sin cambio de comportamiento.
3. [x] Raíz comercial compartida + configuración del cliente + elección en `main.ts`.
4. [x] HTML comercial con marcador y sin `ngSkipHydration`; checks invertidos.
5. [ ] Verificación: build de producción, consola sin NG05xx, navegación desde la portada, sesión iniciada, Lighthouse móvil ×3.
6. [ ] Release y Lighthouse en producción; cierre de SEO-TECH-11 con la evidencia.

## Log
- 2026-11-27: Lighthouse línea base (LCP móvil 6,6 s).
- 2026-11-30: causa raíz identificada (`ngSkipHydration` en `<app-root>`, #1227).
- 2026-12-08: diseño para decisión (este documento).
- 2026-12-14: revisión de código del #1823 (88/100). Se corrigen en el diseño sus tres puntos: fuente del alta en el arranque comercial (P2), planes por `TransferState` (P2) y prueba de consola sin el filtro de NG0505 (P3). Sigue pendiente la aprobación del diseño por Rafael.
- 2026-12-16: implementación (rama `claude/tech11-hidratar-portada`). PageSpeed móvil del 16-dic antes del cambio: rendimiento 69, LCP 7,4 s; el desglose marca el H1 (`_ngcontent`) con 1.780 ms de retraso de renderizado y el filmstrip muestra el cuadro en blanco del repintado. Cambios: `baseAppProviders`; `MarketingRootComponent` compartido por prerender y navegador; `marketing-client.config.ts` (hidratación con event replay, router con puente de carga completa, planes desde `TransferState`, fuente del alta); `main.ts` elige por host + `/` + `data-marketing-prerender` y solo silencia NG0505 en el arranque normal; el aviso de cookies va en `@defer (on idle)`; el prerender usa los mismos proveedores base que el cliente. Checks: `marketing-preview.test.cjs` 7/7 local; `check-marketing-preview.cjs` (en CI) exige marcador, anotaciones `ngh` y los planes en `ng-state`. Pendiente: tarea 5 (build de producción y prueba de consola en staging) y 6.
