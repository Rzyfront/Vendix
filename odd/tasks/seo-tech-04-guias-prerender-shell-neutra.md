# SEO-TECH-04 (resto) — Guías prerenderizadas y shell neutra para las tiendas

> Propuesta para que Rafael la apruebe antes de ejecutar (flujo ODD). Escrita el 21-dic-2026 contra `develop`, después del release #1989 (TECH-02 y TECH-03 en producción).

## Specs

**Historia de usuario 1 (guías).** Como Google, o como alguien que comparte una guía de vendix.online en WhatsApp, quiero que cada guía publicada (por ejemplo /guias/evitar-robos-en-tu-negocio) responda con su texto, su H1, su canonical y su vista previa en el HTML inicial, igual que /pricing, para que se indexe sin depender de JavaScript y el enlace compartido muestre su propio título.

**Historia de usuario 2 (tiendas).** Como dueño de una tienda en Vendix (por ejemplo vendix-pit-and-grill-shop.vendix.online), quiero que al compartir el enlace de mi tienda la vista previa no muestre la publicidad de Vendix («Vendix — Tu negocio, simplificado… Comienza gratis»), para que mis clientes no confundan mi tienda con la plataforma.

**Cómo se ve hoy (producción, 21-dic):**
1. `curl -s https://vendix.online/guias/evitar-robos-en-tu-negocio` → la shell compartida (unos 27 KB): sin H1, sin canonical y con el título genérico «Vendix — Plataforma de gestión…». El H1 «Cómo evitar robos en tu negocio: inventario y caja» y el video aparecen solo después de ejecutar JS. Lo mismo en las 9 guías publicadas.
2. `curl -s https://vendix-pit-and-grill-shop.vendix.online/` → la misma shell: título, descripción, `og:*` y `twitter:*` de Vendix (incluida la frase «Comienza gratis», que la puerta de claims ya no permite en textos nuevos). Al compartir la tienda en WhatsApp se ve la tarjeta de Vendix, no la de la tienda.
3. /pricing, las 4 páginas comerciales y la portada ya traen su HTML propio (TECH-02, TECH-11), así que dejaron de depender de la shell.

**Criterios de aceptación (lo que se observa):**
- [ ] `curl -s` de cada guía publicada devuelve 200, un solo `<h1>` con el título de la guía, `<link rel="canonical">` a su propia URL, `robots index, follow`, `og:title` propio y 3 o más enlaces internos.
- [ ] Una guía que no existe (/guias/no-existe) sigue respondiendo 404 (TECH-03).
- [ ] En el navegador, cada guía se ve y se usa igual que hoy: índice, «Míralo en video» (el reproductor carga solo al tocarlo), CTA. Sin errores de hidratación en la consola.
- [ ] `curl -s` de la portada de una tienda y de un dominio propio no trae ni el título, ni la descripción, ni `og:*`/`twitter:*` de Vendix. Lleva un título neutro («Tienda en línea») y `robots` sin cambios. Con JS, la tienda pone su nombre, como hoy.
- [ ] Las rutas de vendix.online que siguen sin prerender (/ayuda, /pqr, /legal/*) se ven igual que hoy en el navegador. Su vista previa antes del JS pasa a ser la neutra (ver decisión 2).
- [ ] Si el build comercial falla en CI, el deploy sigue y las guías sirven la shell del build actual (misma red de seguridad que /pricing). Nunca un 403 de S3.

**Decisiones que necesito de Rafael:**
1. **Guías al prerender:** sí o no. Es el mismo mecanismo de TECH-02 (contenido estático en `sector-guides.content.ts`, sin llamadas a la API), así que el riesgo es bajo.
2. **Qué ven /ayuda, /pqr y /legal antes del JS.** Opción A (recomendada): la shell neutra también, porque son páginas que se comparten poco y Angular pone su título al cargar. Opción B: servirles una copia «comercial» de la shell (`/marketing/shell.html`), que exige otra rama en la función de CloudFront; hoy quedan unos 300 bytes libres de 10.240.

**Archivos críticos:**

| Archivo | Cambio |
|---|---|
| `apps/frontend/prerender-routes.marketing.txt` | Agregar las guías publicadas (`PUBLISHED_SECTOR_GUIDES`) |
| `apps/frontend/src/app/routes/public/vendix_landing.public.routes.ts` | `MARKETING_PRERENDERED_PATHS` incluye las guías publicadas, sin repetir la lista a mano |
| `infra/cloudfront/spa-rewrite.js` + `.test.cjs` | En vendix.online, GET/HEAD de `/guias/<slug>` → `/marketing/guias/<slug>/index.html` con una regla de prefijo (unos 90 bytes), no una entrada por guía |
| `apps/frontend/scripts/marketing-host-selector.cjs` (+ test) | La misma regla |
| `.github/workflows/deploy-s3.yml` | Ya lee `prerender-routes.marketing.txt`: sube las guías y su respaldo sin cambios de lógica |
| `apps/frontend/scripts/check-marketing-preview.cjs` | Ya recorre la lista: exige H1, canonical, OG y enlaces en cada guía |
| `apps/frontend/src/index.html` | Shell neutra: título «Tienda en línea», sin `description`, `og:*` ni `twitter:*` de Vendix. El `index.marketing-preview.html` conserva los de Vendix |
| `scripts/seo/seo-smoke.cjs` | H1 y canonical sin JS en las guías; en una tienda, ausencia de «Vendix — Tu negocio, simplificado» |

**Se reutiliza:** todo el mecanismo de TECH-02 (raíz por URL en el prerender, `marketingOrigin()`, `ngSkipHydration`, la lista compartida con su test de sincronía) y el `SectorGuideComponent` tal cual.

**Riesgos:**
- Una guía nueva publicada sin redeploy no tendría su HTML: la regla de prefijo la manda a un objeto que no existe y respondería 404. Mitigación: publicar una guía ya exige PR y deploy (`PUBLISHED_SECTOR_GUIDES`), y el test de sincronía compara la lista con el txt.
- Shell neutra: cualquier ruta privada que dependía del título genérico antes del JS (paneles, login) muestra «Tienda en línea» un instante. Son `noindex`, no afecta SEO.
- Es infraestructura de servido: se marca para RDD.

## Tasks

1. [ ] Agregar las guías publicadas a la lista del prerender y a `MARKETING_PRERENDERED_PATHS`.
2. [ ] Regla de prefijo `/guias/` en `spa-rewrite.js` y en el selector, con sus tests (guía publicada, guía inexistente, tienda con /guias/…).
3. [ ] Shell neutra en `apps/frontend/src/index.html` (según la decisión 2).
4. [ ] `seo-smoke.cjs`: guías sin JS y tienda sin metadatos de Vendix.
5. [ ] PR a develop. Después del deploy: curl a las 9 guías, a una guía inexistente y a dos tiendas.

**Verificación:**
- Tests: `node infra/cloudfront/spa-rewrite.test.cjs`, `node apps/frontend/scripts/marketing-preview.test.cjs` y `node apps/frontend/src/app/public/landing/guides/sector-guides.test.cjs`.
- El build `build:marketing-preview` y `check-marketing-preview.cjs` corren en CI.

## Log

- 21-dic: propuesta escrita tras verificar en producción TECH-02 (/pricing y 4 páginas con H1 y canonical sin JS) y TECH-03 (tiendas: rutas válidas en 200, desconocidas en 404). Hallazgo: las 9 guías siguen en la shell sin H1, y las tiendas comparten la vista previa de Vendix.
