# SEO-TECH-04 (resto) — Guías prerenderizadas y shell neutra para las tiendas

> Propuesta para que Rafael la apruebe antes de ejecutar (flujo ODD). Escrita el 21-dic-2026 contra `develop`, después del release #1989 (TECH-02 y TECH-03 en producción).

## Specs

**Historia de usuario 1 (guías).** Como Google, o como alguien que comparte una guía de vendix.online en WhatsApp, quiero que cada guía publicada (por ejemplo /guias/evitar-robos-en-tu-negocio) responda con su texto, su H1, su canonical y su vista previa en el HTML inicial, igual que /pricing, para que se indexe sin depender de JavaScript y el enlace compartido muestre su propio título.

**Historia de usuario 2 (tiendas).** Como dueño de una tienda en Vendix (por ejemplo vendix-pit-and-grill-shop.vendix.online), quiero que al compartir el enlace de mi tienda la vista previa no muestre la publicidad de Vendix («Vendix — Tu negocio, simplificado… Comienza gratis»), para que mis clientes no confundan mi tienda con la plataforma.

**Cómo se ve hoy (producción, 21-dic):**
1. `curl -s https://vendix.online/guias/evitar-robos-en-tu-negocio` → la shell compartida (unos 27 KB): sin H1, sin canonical y con el título genérico «Vendix — Plataforma de gestión…». El H1 «Cómo evitar robos en tu negocio: inventario y caja» y la miniatura del video (un enlace que abre YouTube) aparecen solo después de ejecutar JS. Lo mismo en las 9 guías publicadas.
2. `curl -s https://vendix-pit-and-grill-shop.vendix.online/` → la misma shell: título, descripción, `og:*` y `twitter:*` de Vendix (incluida la frase «Comienza gratis», que la puerta de claims ya no permite en textos nuevos). Al compartir la tienda en WhatsApp se ve la tarjeta de Vendix, no la de la tienda.
3. /pricing, las 4 páginas comerciales y la portada ya traen su HTML propio (TECH-02, TECH-11), así que dejaron de depender de la shell (salvo como respaldo si falla el build comercial; ver Riesgos).
4. `curl -s https://vendix.online/comparativas/software-pos-colombia` → también la shell: 200, sin H1, sin canonical y con el título genérico. Es una página de ventas, indexable y en el sitemap, pero no está en `prerender-routes.marketing.txt`.
5. `/legal/terminos`, `/legal/privacidad` y `/legal/cookies` → igual (200, shell, sin H1 ni canonical). Las tres son indexables; las dos primeras están en el sitemap.
6. `curl -s -o /dev/null -w '%{http_code}' https://vendix.online/guias/no-existe` → **200** con la shell indexable, no 404: `/guias` es un prefijo permitido (`MARKETING_PREFIXES`) en `spa-rewrite.js`. Las rutas desconocidas fuera de los prefijos sí dan 404 (TECH-03).

**Criterios de aceptación (lo que se observa):**
- [ ] `curl -s` de cada guía publicada devuelve 200, un solo `<h1>` con el título de la guía, `<link rel="canonical">` a su propia URL, `robots index, follow`, `og:title` propio y 3 o más enlaces internos.
- [ ] Una guía que no existe (/guias/no-existe) pasa a responder 404. Hoy responde 200: es un cambio nuevo de esta propuesta, no algo que ya hiciera TECH-03, y se prueba aparte (tests de la función y curl después del deploy).
- [ ] En el navegador, cada guía se ve y se usa igual que hoy: índice, «Míralo en video» (miniatura que abre YouTube en otra pestaña; no hay reproductor incrustado), CTA. Sin errores de hidratación en la consola.
- [ ] `curl -s` de la portada de una tienda y de un dominio propio no trae ni el título, ni la descripción, ni `og:*`/`twitter:*` de Vendix. Lleva un título neutro («Tienda en línea») y `robots` sin cambios. Con JS, la tienda pone su nombre, como hoy.
- [ ] Las rutas de vendix.online que siguen sin prerender (/legal/*, /ayuda, /pqr, /auth y paneles, y la comparativa si no se prerenderiza) se ven igual que hoy en el navegador. Su vista previa antes del JS depende de la decisión 2: neutra (A) o con la marca Vendix (B).
- [ ] Si la decisión 1 incluye la comparativa: `curl -s` de /comparativas/software-pos-colombia cumple lo mismo que una guía (200, un H1, canonical, `index, follow`, `og:title` propio).
- [ ] Si el build comercial falla en CI, el deploy sigue, y la portada, /pricing, las 4 páginas comerciales y las guías sirven una copia de la shell del build actual **con la marca Vendix** (título y descripción de Vendix), no la neutra. Nunca un 403 de S3.

**Decisiones que necesito de Rafael:**
1. **Guías al prerender:** sí o no. Es el mismo mecanismo de TECH-02 (contenido estático en `sector-guides.content.ts`, sin llamadas a la API), así que el riesgo es bajo.
   - **¿Se suma la comparativa?** Evaluado: `/comparativas/software-pos-colombia` se puede prerenderizar en el mismo cambio. Su contenido también es estático (`comparison-page.content.ts`, sin API), ya declara su título, su canonical y su `index, follow`, tiene un solo H1 y está encendida en producción. Cuesta una entrada más en las listas del prerender y unos 42 bytes en la función. Si no se suma, su vista previa queda sujeta a la decisión 2.
2. **Qué vista previa muestran, antes del JS, las páginas de vendix.online que siguen en la shell.** Son estas:

   | Ruta | ¿Indexable? | ¿En el sitemap? | ¿Se puede prerenderizar? |
   |---|---|---|---|
   | `/comparativas/software-pos-colombia` (página de ventas) | Sí | Sí | Sí, junto con las guías (decisión 1) |
   | `/legal/terminos`, `/legal/privacidad` | Sí | Sí | No con este mecanismo: el texto se lee de la API y puede cambiar sin deploy |
   | `/legal/cookies` | Sí | No | Igual que las anteriores |
   | `/ayuda`, `/pqr` (y sus subrutas) | No (shell `noindex`) | No | Fuera de esta propuesta |
   | `/auth/*`, `/onboarding`, paneles privados | No (shell `noindex`) | No | No aplica |

   - **Opción A (la que recomienda el autor):** la shell neutra también, porque son páginas que se comparten poco y Angular pone su título al cargar. No agrega lógica a CloudFront. Consecuencia: al compartirlas saldría «Tienda en línea», sin descripción ni imagen. Eso incluye /legal/terminos y /legal/privacidad y, si no se prerenderiza, la comparativa, que sí es una página de ventas.
   - **Opción B:** servirles una copia de la shell con la marca Vendix, así que se compartirían como hoy. Exige otra rama en la función de CloudFront: `/marketing/shell.html` para las indexables y, si también se quiere en /ayuda, /pqr, /auth y paneles, una segunda copia `noindex` (hoy comparten `/noindex/index.html` con las tiendas). La copia de marca hace falta de todos modos como respaldo del deploy (ver Riesgos); lo adicional de B es la lógica en la función y, si se quiere, la copia `noindex`.
   - **Espacio en la función:** `spa-rewrite.js` pesa 9.939 bytes; quedan 301 de 10.240. Medido sobre una copia de prueba: regla de guías, unos 36 bytes; comparativa, unos 42; opción B para las indexables, unos 52; opción B también para las `noindex`, unos 54 más. Todo junto son unos 184 bytes y quedarían unos 117 libres: cabe, pero con poco margen para cambios futuros.
   - **En las dos opciones**, el cuerpo de los 404 de vendix.online es `/index.html` (documento de error de S3), así que su HTML inicial sería el neutro. Responden 404, no se indexan.

**Archivos críticos:**

| Archivo | Cambio |
|---|---|
| `apps/frontend/prerender-routes.marketing.txt` | Agregar las guías publicadas (`PUBLISHED_SECTOR_GUIDES`) y, si se aprueba, la comparativa |
| `apps/frontend/src/app/routes/public/vendix_landing.public.routes.ts` | `MARKETING_PRERENDERED_PATHS` incluye las guías publicadas, sin repetir la lista a mano, y, si se aprueba, la comparativa |
| `infra/cloudfront/spa-rewrite.js` + `.test.cjs` | En vendix.online, GET/HEAD de `/guias/<slug>` → `/marketing/guias/<slug>/index.html` con una regla de prefijo (unos 36 bytes si se suma a la condición de `MARKETING_PRERENDERED`), no una entrada por guía. La comparativa, si se aprueba, es una entrada en `MARKETING_PRERENDERED`. Rama adicional solo con la opción B |
| `apps/frontend/scripts/marketing-host-selector.cjs` + `marketing-preview.test.cjs` | La misma regla. El test de sincronía hoy exige que todas las listas sean idénticas y que `/guias/…` no se seleccione: hay que ajustarlo |
| `.github/workflows/deploy-s3.yml` | Ya lee `prerender-routes.marketing.txt`: sube las guías sin cambios de lógica. El respaldo sí cambia: si falla el build comercial, copiar la shell con marca Vendix en vez de `dist/vendix/browser/index.html` |
| `apps/frontend/scripts/` (script nuevo + test) | Genera la shell con marca Vendix a partir del `index.html` ya compilado, como `make-noindex-shell.cjs`. No sirve copiar `index.marketing-preview.html`: es la plantilla del build que falló y no trae los archivos con hash |
| `apps/frontend/scripts/check-marketing-preview.cjs` | Ya recorre la lista: exige H1, canonical, OG y enlaces en cada página nueva |
| `apps/frontend/src/index.html` | Shell neutra: título «Tienda en línea», sin `description`, `og:*` ni `twitter:*` de Vendix. El `index.marketing-preview.html` conserva los de Vendix |
| `scripts/seo/seo-smoke.cjs` | H1 y canonical sin JS en las guías (y en la comparativa); 404 en una guía inexistente; en una tienda, ausencia de «Vendix — Tu negocio, simplificado» |

**Se reutiliza:** todo el mecanismo de TECH-02 (raíz por URL en el prerender, `marketingOrigin()`, `ngSkipHydration`, la lista compartida con su test de sincronía) y el `SectorGuideComponent` tal cual.

**Riesgos:**
- Una guía nueva publicada sin redeploy no tendría su HTML: la regla de prefijo la manda a un objeto que no existe y respondería 404 (comprobado: `/marketing/guias/no-existe/index.html` responde 404 hoy). Mitigación: publicar una guía ya exige PR y deploy (`PUBLISHED_SECTOR_GUIDES`), y el test de sincronía compara la lista con el txt.
- **La red de seguridad cambia de efecto.** Hoy, si falla el build comercial, `deploy-s3.yml` copia el `index.html` compartido en la portada, /pricing y las 4 páginas comerciales. Con la shell neutra, la portada de vendix.online llegaría como «Tienda en línea», sin descripción, hasta el siguiente deploy bueno. Mitigación: usar como respaldo una copia con la marca Vendix, sea cual sea la decisión 2. Debe estar lista antes de volver neutra la shell o en el mismo PR.
- Guías inexistentes: pasar de 200 a 404 es un cambio de comportamiento. `/guias` y las URL con barra final (`/guias/<slug>/`) también responden 200 con la shell hoy, y la regla propuesta no las cubre: los tests deben dejar fijado qué responden.
- Shell neutra: cualquier ruta privada que dependía del título genérico antes del JS (paneles, login) muestra «Tienda en línea» un instante (salvo con la opción B ampliada a las `noindex`). Son `noindex`, no afecta SEO.
- Es infraestructura de servido: se marca para RDD.

## Tasks

1. [x] Agregar las guías publicadas a la lista del prerender y a `MARKETING_PRERENDERED_PATHS`; también la comparativa, si la decisión 1 la incluye.
2. [x] Regla de prefijo `/guias/` en `spa-rewrite.js` y en el selector, con sus tests (guía publicada, guía inexistente, `/guias`, barra final, tienda con /guias/…).
3. [x] Copia de la shell con marca Vendix y su uso como respaldo en `deploy-s3.yml`, con test. Va antes de la tarea 4.
4. [x] Shell neutra en `apps/frontend/src/index.html` (según la decisión 2; con la opción B, también la rama en la función).
5. [x] `seo-smoke.cjs`: guías sin JS, guía inexistente en 404 y tienda sin metadatos de Vendix.
6. [ ] PR a develop. Después del deploy: curl a las 9 guías, a una guía inexistente (404), a la portada, a la comparativa, a /legal/terminos y a dos tiendas.

**Verificación:**
- Tests: `node infra/cloudfront/spa-rewrite.test.cjs`, `node apps/frontend/scripts/marketing-preview.test.cjs` y `node apps/frontend/src/app/public/landing/guides/sector-guides.test.cjs`.
- El build `build:marketing-preview` y `check-marketing-preview.cjs` corren en CI.

## Log

- 21-dic: propuesta escrita tras verificar en producción TECH-02 (/pricing y 4 páginas con H1 y canonical sin JS) y TECH-03 (tiendas: rutas válidas en 200, desconocidas en 404). Hallazgo: las 9 guías siguen en la shell sin H1, y las tiendas comparten la vista previa de Vendix.
- 22-dic: correcciones tras la revisión del PR #2019, comprobadas en el repo y en producción: se agregan la comparativa y /legal/* a la decisión 2, el respaldo del deploy a los riesgos y el costo en bytes de cada opción; se corrige que /guias/no-existe responde 200 hoy y que el video es un enlace a YouTube. Las decisiones 1 y 2 siguen pendientes de Rafael.
- 23-dic: decisiones tomadas. **1 = sí, con la comparativa** (la revisión de Rafael en #2019 recomendó prerenderizar las guías y evaluar la comparativa junto con ellas). **2 = opción A** (Adel, 23-dic): /legal, /ayuda, /pqr y paneles quedan con la shell neutra. Implementado en la rama `claude/tech04-guias-shell-neutra`: 9 guías + comparativa al prerender, regla `/^\/guias\/[a-z0-9-]+$/` en la función (10.021 de 10.240 bytes), shell neutra «Tienda en línea», copia con marca para el respaldo del deploy (`make-brand-shell.cjs` + test), checks y smoke. Falta la tarea 6 (PR, deploy y curl).
- 24-dic: Rafael cambia la **decisión 2 a la opción B ampliada**: los enlaces de vendix.online sin HTML propio (legales, ayuda, PQR, registro, ingreso, paneles y barra final) conservan la vista previa con la marca Vendix. La función los sirve desde `/marketing/shell.html` y `/marketing/shell-noindex.html` (las sube cada deploy); las tiendas siguen con la shell neutra. Cupo porque se unificaron las listas de prefijos: 9.746 de 10.240 bytes. En el mismo cambio: ninguna pantalla de Vendix se queda con «Tienda en línea» en la pestaña, `verify-pages` y `apply` vigilan las guías, y el smoke falla si una tienda trae metadatos de Vendix. Las guías declaran solo `Article`: el video abre YouTube y no se puede ver en la página.
