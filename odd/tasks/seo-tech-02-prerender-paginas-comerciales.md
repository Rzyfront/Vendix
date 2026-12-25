# SEO-TECH-02 — HTML prerenderizado para /pricing y las 4 páginas comerciales

> Propuesta para que Rafael la apruebe antes de ejecutar (flujo ODD). Escrita el 19-nov-2026 y revisada contra `develop` el 15-dic-2026.

## Specs

**Historia de usuario.** Como Google, o como alguien que comparte un enlace en WhatsApp, quiero que vendix.online/pricing, /soluciones/software-pos, /sectores/restaurantes, /implementacion y /migracion respondan con el texto, el H1, el canonical y las etiquetas OG en el HTML inicial, igual que la portada, para indexarlas sin depender de ejecutar JavaScript y mostrar una vista previa correcta.

**Cómo se ve hoy (producción; revisado el 15-dic: /pricing sigue sirviendo la shell sin H1):**
1. `curl -s https://vendix.online/ | grep -c "<h1"` → 1 (portada prerenderizada, unos 232 KB).
2. `curl -s https://vendix.online/pricing` → shell neutra (unos 26 KB): sin H1, sin canonical, con el título genérico «Vendix — Plataforma de gestión…» y sin el JSON-LD de precios. Todo eso aparece solo después de ejecutar JS.
3. Pasa lo mismo con las 4 páginas comerciales. Además, hoy responden **404** hasta que se reaplique la función de CloudFront (pendiente aparte).
4. Al compartir /pricing en WhatsApp o LinkedIn, la vista previa toma el título y la descripción genéricos de la shell.

**Criterios de aceptación (lo que se observa):**
- [ ] `curl -s` de cada una de las 5 rutas devuelve 200, un solo `<h1>`, `<link rel="canonical">` a su propia URL, `robots index, follow`, `og:title` propio y 3 o más enlaces internos.
- [ ] `curl -s https://vendix.online/pricing` trae el `<script id="vendix-pricing-offers" type="application/ld+json">` con las 12 ofertas, igual que hoy después del JS.
- [ ] En el navegador, cada página se ve y se usa igual que hoy: el cambio de ciclo en /pricing, los CTA y el formulario de contacto. No hay errores de hidratación en la consola.
- [ ] Las tiendas (subdominios y dominios propios) siguen recibiendo la shell neutra en esas mismas rutas (aislamiento por host, regla de TECH-02).
- [ ] Si el build comercial falla en CI, el deploy sigue y esas rutas sirven la shell neutra del build actual (la misma red de seguridad que tiene hoy la portada). Nunca un 403/404 de S3.
- [ ] Una página apagada por su interruptor (`sectorPagesEnabled`, `implementationPageEnabled`) no se prerenderiza y sigue con el comportamiento de hoy.

**Decisión de negocio:** ya tomada. Adel aprobó publicar e indexar las 4 páginas (17-nov) y /pricing ya es pública. Esto solo cambia **cómo** se sirve el HTML, no qué dice.

**Archivos críticos:**

| Archivo | Cambio |
|---|---|
| `apps/frontend/src/main.marketing-preview.server.ts` | Del componente único (portada) a un router con las 6 rutas que usan los componentes reales (landing, pricing, sector, implementación). Cada ruta con `RenderMode.Prerender` y las de sector filtradas por su interruptor |
| `apps/frontend/angular.json` (`marketing-preview`) | `prerender.routesFile` propio con las 6 rutas. Salida: `dist/marketing-preview/browser/<ruta>/index.html` |
| `apps/frontend/scripts/check-marketing-preview.cjs` | De una ruta a un bucle por las 6: H1 único, canonical propio, index, OG y enlaces; en /pricing, JSON-LD con 12 ofertas |
| `.github/workflows/deploy-s3.yml` | Subir cada HTML a `marketing/<ruta>/index.html` y, si el build falla, la shell neutra a cada clave |
| `infra/cloudfront/spa-rewrite.js` + `.test.cjs` | Mapa `MARKETING_PRERENDERED` (ruta → objeto) que solo se aplica con host vendix.online y GET/HEAD; las demás rutas siguen igual |
| `apps/frontend/scripts/marketing-host-selector.cjs` (+ test) | La misma regla que la función (se mantienen sincronizados) |
| `scripts/seo/seo-smoke.cjs` | Comprobar el H1 y el canonical **sin JS** en las 6 rutas |

**Se reutiliza:** el build `marketing-preview` y su red de seguridad, el patrón `MARKETING_ROOT_OBJECT`, `marketingOrigin()` y `buildPricingJsonLd()` (#1234), `loadMarketingPreviewPlans()` (precios desde la API en el build) y `ngSkipHydration` como en la portada.

**Riesgos:**
- Precios del build: el HTML prerenderizado congela los precios del momento del deploy. Si un precio cambia sin deploy, el HTML queda desfasado hasta que el JS lo reemplace. Mitigación: los precios cambian con decisión y fecha (OPS-18), así que basta con anotar «redeploy al cambiar precios» en el runbook.
- CloudFront: cualquier cambio en `spa-rewrite.js` exige reaplicar la función a mano (`apply-spa-rewrite.sh`).
- Es infraestructura de servido: se marca para RDD.
- **Relación con TECH-11** (`odd/tasks/tech-11-hidratar-portada.md`): los dos tocan `main.marketing-preview.server.ts`. TECH-02 conserva `ngSkipHydration` en estas 5 rutas; si TECH-11 se aprueba, el componente raíz comercial compartido sirve también para ellas y se hidratan después, en un PR aparte.
- **TECH-04**: el HTML prerenderizado de cada ruta trae su propio título, descripción y canonical, así que la shell compartida puede quedar neutra sin empeorar la vista previa de estas páginas.

## Tasks

1. [x] Router y rutas del build comercial, con sus interruptores.
2. [x] Ampliar `check-marketing-preview.cjs` a las 6 rutas.
3. [x] `deploy-s3.yml`: subir las 6 rutas y su respaldo con la shell neutra.
4. [x] `spa-rewrite.js`, el selector y sus tests.
5. [x] `scripts/seo/seo-smoke.cjs` sin JS (ya comprobaba H1, canonical y texto en el HTML servido de las 6 rutas; hoy falla en las 5 y pasa con este cambio).
6. [ ] PR a develop. Después del deploy: reaplicar la función y verificar con curl en las 5 rutas y en una tienda.

**Verificación:**
- `npm run test:path -w apps/backend` no aplica (es frontend e infra).
- Tests: `node infra/cloudfront/spa-rewrite.test.cjs` y `node apps/frontend/scripts/marketing-preview.test.cjs`.
- El build `build:marketing-preview` corre en CI.

## Log

- 19-nov: propuesta escrita.
- 15-dic: revisada contra develop (rutas de archivos, relación con TECH-11 y TECH-04). Espera la aprobación de Rafael.
- 16-dic: implementación (rama `claude/tech02-prerender-comercial`, sobre TECH-11 #1923 porque comparten `main.marketing-preview.server.ts`). Aprobado: diseño integrado en develop (#1919) y decisión de negocio de Adel (17-nov). El prerender elige la raíz por la URL que renderiza: `/` usa `MarketingRootComponent` (hidrata, TECH-11) y las 5 páginas usan `MarketingPagesRootComponent` (`<router-outlet>`) con las rutas reales de la app (`marketingPrerenderedRoutes`, respeta los interruptores). Como el prerender no tiene host real, `marketingOrigin()` acepta en el servidor el origen que declara `<html data-marketing-origin>` del HTML comercial; así cada página pone su título, canonical, OG y, en /pricing, el JSON-LD de ofertas. En el navegador esas páginas arrancan con la entrada normal y `main.ts` les pone `ngSkipHydration`. `spa-rewrite.js` (10.010/10.240 bytes), selector, `deploy-s3.yml` (con respaldo de shell neutra) y `prerender-routes.marketing.txt` comparten la misma lista; un test los compara. Tests locales: spa-rewrite y marketing-preview 8/8. La shell neutra para tiendas (resto de TECH-04) queda para un PR aparte.
- 18-dic: ronda 2 por la revisión r1 de #1924 (48/100). B1: se quita el comodín `**` del router del servidor (el CI de la rama había pasado con «Prerendered 6 static routes», pero sin el comodín no queda ruta sin par en `withRoutes`). M1: una prueba falla si se apaga `sectorPagesEnabled` o `implementationPageEnabled` mientras sus páginas siguen en la lista, con la instrucción de qué archivos tocar. m1: la lista del deploy y del check sale de `prerender-routes.marketing.txt`; la prueba compara también `MARKETING_PRERENDERED_PATHS`. m2: el check exige una oferta por plan con ciclo y precio, contados desde los planes del `ng-state` de la portada. m3: comentario de la función compactado (9.963/10.240 bytes).
