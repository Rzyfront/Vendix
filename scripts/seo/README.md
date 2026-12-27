# Smoke SEO y auditoría de redirecciones

Herramientas de solo lectura, Node 20+ sin dependencias.

## seo-smoke.cjs

Sondea una URL pública (landing o tienda) y reporta OK / FALLA / AVISO por control: redirección http→https y alias www, status real (200 en rutas conocidas, 404 en desconocidas), canonical, robots, H1 y texto sin JavaScript, `robots.txt`, `sitemap.xml`, cabeceras de seguridad y caché. `x-frame-options` y `content-security-policy` ausentes dan AVISO, no FALLA: se omiten a propósito para no romper el checkout de Wompi ni las tiendas embebidas (ver `infra/cloudfront/README-security-headers.md`).

Controles con id (solo `vendix.online` los dos primeros):

| id | Comprueba |
|---|---|
| `www-apex` | `www.vendix.online` responde 301 a `https://vendix.online/` en un salto |
| `precios-pricing` | `/precios` responde 301 a `/pricing` |
| `archivo-404` | `/no-existe-<ts>.js` responde 404 (no soft 404) |
| `robots-200`, `sitemap-200` | `robots.txt` y `sitemap.xml` responden 200 |
| `sitemap-hosts` | el sitemap no lista hosts ajenos (extra: `SEO_SMOKE_ALLOWED_HOSTS=a.com,b.com`) |
| `sitemap-tokens` | el sitemap no lista URL con token (pedido, order, factura); no se piden ni se imprimen |
| `tienda-host-cruzado` | en una tienda, el canonical y el og:url del HTML servido no apuntan a otro host (vendix.online u otra tienda) |
| `tienda-marca-vendix` | El HTML servido de la tienda no trae título, descripción, `og:*` ni `twitter:*` de la web comercial de Vendix |
| `vendix-titulo-neutro` | Ninguna página de vendix.online se sirve con «Tienda en línea», el título de la shell de las tiendas |
| `http-https` | `http://<host>/` responde 301/308 a https |
| `hsts`, `nosniff`, `referrer-policy` | la portada trae `Strict-Transport-Security`, `X-Content-Type-Options: nosniff` y `Referrer-Policy` |

### Correr

```
node scripts/seo/seo-smoke.cjs https://vendix.online --json out/smoke.json
node scripts/seo/seo-smoke.cjs https://vendix-pit-and-grill-shop.vendix.online --mode report
```

El JSON trae, por petición: `url`, `httpStatus`, `location`, `ms`, `bytes`, `ok`, `bodyHash` (sha256 del cuerpo).

## Modo report / enforce

- `report` (por defecto): imprime las FALLA pero sale con 0.
- `enforce`: sale con 1 si hay alguna FALLA.
- Se elige con `--mode` o `SEO_SMOKE_MODE`. En CI, con la variable de repositorio `SEO_SMOKE_MODE` o el input del `workflow_dispatch`.
- Para volver bloqueantes solo algunos controles: `SEO_SMOKE_ENFORCE=www-apex,precios-pricing` (con modo global `report`).

### Pasar a enforce

1. Revisar en el artefacto (retención 30 días) que los controles estén en OK de forma sostenida.
2. Gradual: poner la variable `SEO_SMOKE_ENFORCE` en el workflow con los ids estables.
3. Total: crear la variable de repositorio `SEO_SMOKE_MODE=enforce`. Los controles legacy (soft 404 de rutas desconocidas) fallan hoy en producción, así que conviene corregirlos antes.

El workflow `.github/workflows/seo-smoke.yml` corre cada 6 h y bajo demanda; no usa secretos.

### Alerta (SEO-TECH-22)

Desde el 5-nov el workflow trae `SEO_SMOKE_ENFORCE` con los controles que ya pasan en producción: `www-apex`, `precios-pricing`, `archivo-404`, `http-https`, `hsts`, `nosniff`, `referrer-policy`, `robots-200`, `sitemap-200`, `sitemap-hosts` y `sitemap-tokens`; desde el 12-nov también `tienda-host-cruzado`. Si alguno se rompe, el job falla y GitHub envía el correo de fallo de la corrida programada.

| Qué falla | Primer paso | Reversa |
|---|---|---|
| `www-apex`, `precios-pricing`, `archivo-404`, `http-https` | revisar la función `spa-rewrite` y la distribución en CloudFront | `infra/cloudfront/apply-spa-rewrite.sh` (baseline y rollback) |
| `hsts`, `nosniff`, `referrer-policy` | revisar la response headers policy de la distribución | `infra/cloudfront/apply-security-headers.sh` (rollback) |
| `robots-200`, `sitemap-*` | revisar el último deploy del frontend y el endpoint de sitemap | revertir el PR del deploy |

- La variable de repositorio `SEO_SMOKE_ENFORCE` reemplaza la lista sin tocar el archivo. Con `-` no bloquea ningún control.
- Retención: el JSON queda 30 días como artefacto. El repo es público, así que el reporte no lleva cookies, credenciales ni URL con token; la guardia de tokens borra los resultados si encuentra una.
- El smoke solo hace GET y HEAD anónimos. Que una página responda no prueba nada sobre permisos.

### Tras cada deploy y ensayo de vuelta atrás (SEO-TECH-15)

- `seo-smoke.yml` también corre cuando «Deploy Frontend to AWS» termina bien (`workflow_run`). Espera 3 min a la invalidación de CloudFront y sube el artefacto como `seo-smoke-<landing|tienda>-deploy-<sha>`: cada release queda con su URL, status, meta y hash, comparable con la anterior. `workflow_run` solo se activa con la versión del workflow que esté en la rama por defecto del repo.
- `spa-rewrite-drill.yml` (manual) ensaya la vuelta atrás de `vendix-spa-rewrite` sin cambiar el tráfico. Inyecta una página inexistente que `verify-pages` debe marcar como fallo y republica el **mismo** código LIVE con `restore`. Falla si el fallo no se detecta o si LIVE no queda idéntico. Guarda el registro 90 días. Modo `drill` de `infra/cloudfront/apply-spa-rewrite.sh`.

## redirects-audit.cjs

```
node scripts/seo/redirects-audit.cjs docs/seo/redirects-registry.csv
```

Lee el registro (`docs/seo/redirects-registry.csv`) y sale con 1 si encuentra: destinos vacíos, cadenas A→B→C o destinos que son a su vez origen, bucles, orígenes duplicados con destino distinto, o falta de las reglas obligatorias `www→apex` (R01) y `/precios→/pricing` (R06). Las reglas con comodín (`/*`) se avisan y quedan fuera del análisis de cadenas.

## Pruebas

```
node scripts/seo/seo-smoke.test.cjs
node scripts/seo/redirects-audit.test.cjs
```


## claims-gate.cjs — puerta editorial de claims (SEO-TECH-15)

Corre en cada PR que toque el frontend (workflow *Marketing HTML preview*). Compara el texto visible de la web comercial (landing, guías, precios, comparativas, implementación, sectores, herramientas, metadatos e `index.html`) contra la rama base y mira solo lo **nuevo** con forma de claim: porcentaje, «ilimitado», promesa sobre la DIAN, cifra con «+», tiempos, «gratis», «garantizado», uptime o 24/7.

- Si casa con un claim **permitido** de `scripts/seo/claims-revisados.json`, pasa.
- Si casa con uno **revisar** (sin prueba) o con ninguno, falla hasta registrar la revisión en `revisiones`: por texto exacto, o por página con `archivo` y `vence`.
- Si casa con uno **prohibido** (retirado), falla siempre.

```bash
node scripts/seo/claims-gate.cjs --base origin/develop   # informe local
node scripts/seo/claims-gate.test.cjs                    # pruebas
```

`claims-revisados.json` es la parte pública del registro de claims del seguimiento SEO (OPS-03). Las notas internas se quedan allá.
