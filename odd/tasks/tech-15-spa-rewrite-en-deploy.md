# TECH-15 — Publicar la función de CloudFront en el deploy

## Specs

**Historia.** Como equipo de Vendix, quiero que cada deploy a `main` publique también la función `vendix-spa-rewrite` cuando cambie `infra/cloudfront/spa-rewrite.js`, para que una página nueva no quede en 404 esperando un paso manual.

**Por qué.** #1233 llegó a `main` el 18-nov, pero /soluciones/software-pos, /sectores/restaurantes, /implementacion y /migracion respondieron HTTP 404 hasta que la función se reaplicó a mano el 25-nov: 7 días con 4 URL del sitemap en 404.

**Cómo probarlo (lo que se observa):**
1. Merge a `main` de un cambio que agrega una ruta a `MARKETING_PAGES` en `spa-rewrite.js`.
2. En Actions → *Deploy Frontend to AWS*, el paso *Publish CloudFront function* corre las pruebas y publica; *Verify marketing pages* muestra «todas las páginas comerciales en 200 y la ruta inexistente en 404».
3. Abre la ruta nueva en una ventana privada: carga, y `curl -sI` responde 200.

**Criterios de aceptación:**
- [ ] Un deploy que cambia `spa-rewrite.js` publica la función al terminar y después cada ruta de `MARKETING_PAGES` responde 200 y `/ruta-que-no-existe-seo-smoke` 404.
- [ ] Un deploy que no cambia `spa-rewrite.js` no toca la función (el paso dice «sin cambios»).
- [ ] Si fallan `spa-rewrite.test.cjs` o `aws cloudfront test-function`, no se publica nada y el job queda en rojo.
- [ ] Si la verificación falla tras ~10 min, se republica la versión anterior de `spa-rewrite.js` y el job queda en rojo.
- [ ] El deploy nunca asocia ni quita la función de la distribución (eso sigue siendo manual con `apply`/`rollback`).

**Archivos críticos:**

| Archivo | Cambio |
|---|---|
| `infra/cloudfront/apply-spa-rewrite.sh` | Modos `publish`, `verify-pages` y `restore`; `CODE` se puede sobrescribir |
| `.github/workflows/deploy-s3.yml` | `fetch-depth: 0` y dos pasos al final, condicionados al diff de `spa-rewrite.js` |
| Usuario IAM del deploy (fuera del repo) | `cloudfront:DescribeFunction`, `UpdateFunction`, `TestFunction`, `PublishFunction` sobre `vendix-spa-rewrite`; `cloudfront:GetDistributionConfig` sobre `E1I27OYFJX7VYJ` |

**Se reutiliza:** `create_or_update` y `run_tests` de `apply-spa-rewrite.sh`, `spa-rewrite.test.cjs`, las credenciales y `CLOUDFRONT_DISTRIBUTION_ID` de `deploy-s3.yml`.

**Riesgo:** alto (infraestructura de servido). Mitigación: pruebas antes de publicar, verificación después y vuelta atrás automática; la asociación a la distribución no se toca. Marcar para RDD.

## Tasks
1. [x] Modos `publish`, `verify-pages` y `restore` en `apply-spa-rewrite.sh`.
2. [x] Pasos condicionados en `deploy-s3.yml`.
3. [ ] Permisos IAM del usuario del deploy (Rafa).
4. [ ] Ensayo: un deploy con un cambio menor en `spa-rewrite.js` y verificación de las páginas.

## Log
- 2026-11-23: propuesta (seguimiento SEO, entregas/2026-11-23).
- 2026-11-30: implementados 1 y 2. Probado con `aws`/`curl` simulados: `verify-pages` pasa con todo en 200/404 y falla tras los reintentos si una página da 404; `publish` no publica si `test-function` falla; `restore` exige `CODE`.
