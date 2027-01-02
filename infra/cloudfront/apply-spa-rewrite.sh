#!/usr/bin/env bash
# Uso:
#   ./apply-spa-rewrite.sh test       crea/actualiza la función y la prueba (no toca la distribución)
#   ./apply-spa-rewrite.sh baseline   guarda los códigos HTTP actuales en .work/baseline-<DIST_ID>.txt (antes de aplicar)
#
# Variables: DIST_ID (por defecto E1I27OYFJX7VYJ) y HOSTS (dominios a revisar, por defecto vendix.online).
#   ./apply-spa-rewrite.sh apply      valida la distribución, publica la función y la asocia al comportamiento (*)
#   ./apply-spa-rewrite.sh verify     compara los códigos HTTP actuales contra la línea base
#   ./apply-spa-rewrite.sh rollback   quita la asociación (deja la distribución como estaba)
#     Ojo: si la función ya estaba asociada y solo se publicó código nuevo, 'rollback' quita TODA la
#     reescritura SPA. Para deshacer solo el código, publica la versión anterior de spa-rewrite.js
#     (git) con 'test' + 'apply'.
#
# Deploy automático (SEO-TECH-15, .github/workflows/deploy-s3.yml). Estado en STATE_DIR (por defecto .work):
#   ./apply-spa-rewrite.sh prepare        respalda el código LIVE real (get-function) y lo compara con CODE.
#                                         Igual: escribe changed=false y no toca nada. Distinto: pruebas locales,
#                                         exige que la función ya esté asociada a (*), sube CODE a DEVELOPMENT,
#                                         corre test-function con el ETag devuelto y lo guarda (changed=true).
#   ./apply-spa-rewrite.sh publish        publica DEVELOPMENT → LIVE con --if-match del ETag probado en prepare.
#                                         Si DEVELOPMENT cambió desde las pruebas, no publica. No toca la distribución.
#   ./apply-spa-rewrite.sh verify-pages   confirma que LIVE es CODE, espera la propagación y exige varias pasadas
#                                         seguidas con MARKETING_PAGES y las guías publicadas
#                                         (prerender-routes.marketing.txt) en 200, y la ruta y la guía
#                                         inexistentes en 404
#                                         (solo el PoP del runner, sobre VERIFY_HOST=vendix.online). Con
#                                         VERIFY_STORE_HOST también una tienda: rutas de la app en 200 y la
#                                         inexistente en 404 si STORE_UNKNOWN_404 está encendido (SEO-TECH-03).
#   ./apply-spa-rewrite.sh restore        republica el respaldo LIVE de prepare (o CODE=<archivo>) sin pruebas.
#   ./apply-spa-rewrite.sh drill          ensayo de la vuelta atrás sin riesgo (.github/workflows/spa-rewrite-drill.yml):
#                                         respalda LIVE, corre verify-pages con una página inexistente inyectada
#                                         (DRILL_PAGE) que DEBE fallar, y entonces restore republica el MISMO código
#                                         LIVE. El tráfico no cambia: la función queda idéntica. Falla si el fallo
#                                         inyectado no se detecta o si LIVE no queda igual al respaldo.
set -euo pipefail
shopt -s inherit_errexit 2>/dev/null || true

DIST_ID="${DIST_ID:-E1I27OYFJX7VYJ}"
FN_NAME="vendix-spa-rewrite"
DIR="$(cd "$(dirname "$0")" && pwd)"
CODE_FROM_ENV="${CODE:-}"
CODE="${CODE:-$DIR/spa-rewrite.js}"
PRERENDER_ROUTES="$DIR/../../apps/frontend/prerender-routes.marketing.txt"
WORK="$DIR/.work"
mkdir -p "$WORK"
STATE_DIR="${STATE_DIR:-$WORK}"
mkdir -p "$STATE_DIR"
LIVE_BACKUP="$STATE_DIR/live-backup.js"
TESTED_ETAG="$STATE_DIR/tested.etag"
export AWS_PAGER=""
FN_CONFIG="Comment=SPA rewrite a /index.html para rutas sin extension,Runtime=cloudfront-js-2.0"

die() { echo "✘ $*" >&2; exit 1; }

fn_etag() { aws cloudfront describe-function --name "$FN_NAME" --stage DEVELOPMENT --query ETag --output text; }
fn_arn() { aws cloudfront describe-function --name "$FN_NAME" --stage DEVELOPMENT --query 'FunctionSummary.FunctionMetadata.FunctionARN' --output text; }

# Código HTTP con timeout; un fallo de red da "000" en lugar de abortar el script.
http_code() { curl -sS --connect-timeout 5 --max-time 15 -o /dev/null -w '%{http_code}' "$1" 2>/dev/null || true; }

# Descarga el código de la etapa LIVE a $1 (lo que sirve CloudFront hoy).
fetch_live() {
  aws cloudfront get-function --name "$FN_NAME" --stage LIVE "$1" >/dev/null
  [ -s "$1" ] || die "get-function LIVE devolvió un archivo vacío."
}

# 0 si existe, 1 si no existe; cualquier otro error (AccessDenied, red) aborta en vez de intentar crearla.
function_exists() {
  local err
  if err=$(aws cloudfront describe-function --name "$FN_NAME" 2>&1 >/dev/null); then return 0; fi
  if printf '%s' "$err" | grep -q 'NoSuchFunctionExists'; then return 1; fi
  die "describe-function falló: $err"
}

# ¿La función ya está asociada como viewer-request al comportamiento (*) de DIST_ID?
is_associated() {
  local arn
  arn=$(fn_arn)
  aws cloudfront get-distribution-config --id "$DIST_ID" \
    --query "DistributionConfig.DefaultCacheBehavior.FunctionAssociations.Items[?EventType=='viewer-request'].FunctionARN" \
    --output text | tr '\t' '\n' | grep -Fqx "$arn"
}

# Rutas exactas de MARKETING_PAGES en el archivo $1 (sin /index.html). Falla si queda vacío.
marketing_pages() {
  local pages
  pages=$(node -e 'const src=require("fs").readFileSync(process.argv[1],"utf8");
const pages=new Function(src+"\n;return MARKETING_PAGES;")();
console.log(Object.keys(pages).filter((p)=>pages[p]&&p!=="/index.html").join("\n"));' "$1")
  [ -n "$pages" ] || die "MARKETING_PAGES vacío en $1."
  printf '%s\n' "$pages"
}

# Objetos de S3 de los que depende el código $1 en vendix.online: la portada, las shells y el HTML
# propio de cada ruta de prerender-routes.marketing.txt. Sale del handler real, sin repetir reglas.
function_objects() {
  node -e 'const fs=require("fs");
const handler=new Function(fs.readFileSync(process.argv[1],"utf8")+"\n;return handler;")();
const at=(uri)=>handler({request:{method:"GET",uri,querystring:{},headers:{host:{value:"vendix.online"}},cookies:{}}}).uri;
const routes=fs.readFileSync(process.argv[2],"utf8").split("\n").map((l)=>l.trim()).filter(Boolean);
console.log([...new Set(["/legal/terminos","/auth/login",...routes].map(at).concat("/noindex/index.html"))].join("\n"));' "$1" "$PRERENDER_ROUTES"
}

# Guías publicadas que el código $1 sirve con su propio HTML. Vacío si $1 es anterior a esa regla
# (el ensayo corre con el código LIVE).
published_guides() {
  function_objects "$1" | sed -n 's#^/marketing\(/guias/.*\)/index\.html$#\1#p'
}

# Confirma que LIVE es CODE, espera VERIFY_INITIAL_SLEEP s y exige VERIFY_PASSES pasadas limpias seguidas
# (cada VERIFY_SLEEP s) antes de VERIFY_DEADLINE s. Una sola pasada podría ver la función LIVE anterior.
verify_pages() {
  local host="${VERIFY_HOST:-vendix.online}" initial="${VERIFY_INITIAL_SLEEP:-60}" pause="${VERIFY_SLEEP:-30}"
  local need="${VERIFY_PASSES:-3}" deadline="${VERIFY_DEADLINE:-600}" pages guides missing i=0 passes=0 start bad code p
  pages=$(marketing_pages "$CODE") || return 1
  # Las guías no están en MARKETING_PAGES (van por prefijo): sin esto, si todas dieran 404 el deploy pasaría.
  guides=$(published_guides "$CODE") || { echo "✘ No pude leer las guías publicadas de $PRERENDER_ROUTES." >&2; return 1; }
  missing="/ruta-que-no-existe-seo-smoke"
  if [ -n "$guides" ]; then
    pages="$pages"$'\n'"$guides"
    missing="$missing /guias/no-existe-seo-smoke"
  fi
  local store_unknown=200
  grep -q '^var STORE_UNKNOWN_404 = true;' "$CODE" && store_unknown=404
  local STORE_VERIFY_PAGES="${STORE_VERIFY_PAGES:-/ /catalog /cart /checkout /account /auth/login}"
  # Ensayo (drill): páginas extra que deben responder 200; una inexistente fuerza el fallo inyectado.
  if [ -n "${VERIFY_EXTRA_PAGES:-}" ]; then
    pages="$pages"$'\n'"$(printf '%s\n' $VERIFY_EXTRA_PAGES)"
  fi
  fetch_live "$STATE_DIR/live-now.js"
  if ! cmp -s "$STATE_DIR/live-now.js" "$CODE"; then
    echo "✘ El código LIVE de $FN_NAME no es el que se publicó ($CODE)."
    return 1
  fi
  echo "→ LIVE coincide con $CODE. Esperando ${initial}s a que se propague antes del primer chequeo…"
  sleep "$initial"
  start=$SECONDS
  while :; do
    i=$((i + 1)); bad=""
    while read -r p; do
      [ -z "$p" ] && continue
      code=$(http_code "https://$host$p")
      [ "$code" = "200" ] || bad="$bad $p=$code"
    done <<< "$pages"
    for p in $missing; do
      code=$(http_code "https://$host$p")
      [ "$code" = "404" ] || bad="$bad $p=$code(esperado 404)"
    done
    # SEO-TECH-03: con VERIFY_STORE_HOST también se vigila una tienda real: sus rutas de la app en 200 y,
    # si el código publicado tiene STORE_UNKNOWN_404 encendido, la ruta inexistente en 404 (si no, en 200).
    if [ -n "${VERIFY_STORE_HOST:-}" ]; then
      for p in $STORE_VERIFY_PAGES; do
        code=$(http_code "https://$VERIFY_STORE_HOST$p")
        [ "$code" = "200" ] || bad="$bad $VERIFY_STORE_HOST$p=$code"
      done
      code=$(http_code "https://$VERIFY_STORE_HOST/ruta-que-no-existe-seo-smoke")
      [ "$code" = "$store_unknown" ] || bad="$bad $VERIFY_STORE_HOST/ruta-que-no-existe-seo-smoke=$code(esperado $store_unknown)"
    fi
    if [ -z "$bad" ]; then
      passes=$((passes + 1))
      echo "  Intento $i: OK ($passes/$need pasadas limpias seguidas)."
      if [ "$passes" -ge "$need" ]; then
        echo "✔ Todas las páginas comerciales y las guías en 200, y lo inexistente en 404 ($need pasadas seguidas)."
        return 0
      fi
    else
      passes=0
      echo "  Intento $i:$bad"
    fi
    if [ $((SECONDS - start)) -ge "$deadline" ]; then
      echo "✘ Las páginas no quedaron como se esperaba en ${deadline}s:${bad:- faltaron pasadas limpias seguidas}"
      return 1
    fi
    sleep "$pause"
  done
}

# Sube CODE a DEVELOPMENT (la función debe existir) e imprime el ETag nuevo que devuelve update-function.
update_function() {
  local cur
  cur=$(fn_etag)
  aws cloudfront update-function --name "$FN_NAME" --if-match "$cur" \
    --function-config "$FN_CONFIG" --function-code "fileb://$CODE" --query ETag --output text
}

# Igual que update_function, pero crea la función si no existe (solo para el modo manual 'test').
create_or_update() {
  if function_exists; then
    echo "→ Actualizando función $FN_NAME" >&2
    update_function
  else
    echo "→ Creando función $FN_NAME" >&2
    aws cloudfront create-function --name "$FN_NAME" \
      --function-config "$FN_CONFIG" --function-code "fileb://$CODE" --query ETag --output text
  fi
}

# HOSTS: dominios a revisar en baseline/verify (separados por espacio).
# Por defecto, vendix.online. Para la distribución multi-tenant, pasar los dominios de sus tenants.
HOSTS="${HOSTS:-vendix.online}"
PATHS=(/legal/privacidad /legal/terminos / /ayuda /favicon.ico /no-existe.js /robots.txt /sitemap.xml /manifest.webmanifest /pwa/no-existe /precios /ruta-que-no-existe-seo-smoke /auth/login)
URLS=()
for h in $HOSTS; do for p in "${PATHS[@]}"; do URLS+=("https://$h$p"); done; done
BASELINE="$WORK/baseline-$DIST_ID.txt"

snapshot() {
  for u in "${URLS[@]}"; do
    printf '%s %s\n' "$(http_code "$u")" "$u"
  done
}

# $1: ETag de DEVELOPMENT a probar (por defecto el actual). Pasarlo evita probar un código ajeno.
run_tests() {
  local fail=0 etag="${1:-}"
  [ -n "$etag" ] || etag=$(fn_etag)
  # Cada caso: uri, resultado esperado y host opcional (por defecto vendix.online).
  # Un resultado "301:<url>" espera una redirección; si no, la uri reescrita.
  while read -r uri expected host; do
    [ -z "$uri" ] && continue
    host="${host:-vendix.online}"
    printf '{"version":"1.0","context":{"eventType":"viewer-request"},"viewer":{"ip":"1.2.3.4"},"request":{"method":"GET","uri":"%s","querystring":{},"headers":{"host":{"value":"%s"}},"cookies":{}}}' "$uri" "$host" > "$WORK/event.json"
    out=$(aws cloudfront test-function --name "$FN_NAME" --if-match "$etag" --stage DEVELOPMENT \
      --event-object "fileb://$WORK/event.json" --query 'TestResult.FunctionOutput' --output text)
    got=$(printf '%s' "$out" | python3 -c 'import json,sys
o=json.load(sys.stdin)
r=o.get("response")
print("%s:%s" % (r["statusCode"], r["headers"]["location"]["value"]) if r else o["request"]["uri"])')
    if [ "$got" = "$expected" ]; then echo "  OK   $host$uri -> $got"; else echo "  FAIL $host$uri -> $got (esperado $expected)"; fail=1; fi
  done <<'CASES'
/legal/privacidad /marketing/shell.html
/legal/terminos /marketing/shell.html
/admin/ventas /marketing/shell-noindex.html
/productos/aceite-1.5l /index.html
/catalog/aceite-1.5l /index.html
/products/aceite-1.5l /index.html
/order/0b6f5c1e-2d3a-4e5f-8a9b-1c2d3e4f5a6b /index.html
/pedido/0b6f5c1e-2d3a-4e5f-8a9b-1c2d3e4f5a6b /index.html
/seguimiento-servicio/AbC_d-123 /index.html
/ /marketing/index.html
/main-ABC123.js /main-ABC123.js
/assets/logo.png /assets/logo.png
/favicon.ico /favicon.ico
/google002d194fa98388f5.html /google002d194fa98388f5.html
/.well-known/apple-app-site-association /.well-known/apple-app-site-association
/precios 301:https://vendix.online/pricing
/pricing 301:https://vendix.online/pricing www.vendix.online
/precios /precios tienda-demo.vendix.online
/precios /precios midominio.com
/ 301:https://mesura.beauty/ www.mesura.beauty
/productos/labial-rojo 301:https://mesura.beauty/productos/labial-rojo www.mesura.beauty
/ /index.html mesura.beauty
/ /index.html www.tienda.vendix.online
/.well-known/acme-challenge/x /.well-known/acme-challenge/x www.mesura.beauty
/ruta-que-no-existe-seo-smoke /ruta-que-no-existe-seo-smoke
/auth/login /marketing/shell-noindex.html
/pqr/consultar/T-123 /marketing/shell-noindex.html
/super-admin/dashboard /marketing/shell-noindex.html
/guias/cierre-de-caja /marketing/guias/cierre-de-caja/index.html
/guias/no-existe /marketing/guias/no-existe/index.html
/guias/cierre-de-caja/ 301:https://vendix.online/guias/cierre-de-caja
/herramientas/calculadora-de-margen /marketing/herramientas/calculadora-de-margen/index.html
/herramientas/calculadora-de-margen/ 301:https://vendix.online/herramientas/calculadora-de-margen
/guias/cierre-de-caja /guias/cierre-de-caja tienda-demo.vendix.online
/legal/terminos /index.html tienda-demo.vendix.online
/ruta-que-no-existe-seo-smoke /ruta-que-no-existe-seo-smoke tienda-demo.vendix.online
/cart /noindex/index.html tienda-demo.vendix.online
/checkout /noindex/index.html mesura.beauty
/pedido/0b6f5c1e-2d3a-4e5f-8a9b-1c2d3e4f5a6b /noindex/index.html tienda-demo.vendix.online
/catalog /index.html tienda-demo.vendix.online
/ayuda /marketing/shell-noindex.html
/sectores/talleres-mecanicos /marketing/shell-noindex.html
/sectores/talleres-mecanicos /sectores/talleres-mecanicos tienda-demo.vendix.online
CASES
  return $fail
}

case "${1:-test}" in
  test)
    etag=$(create_or_update)
    echo "→ Probando la función (etapa DEVELOPMENT, no afecta tráfico):"
    run_tests "$etag" && echo "✔ Todas las pruebas pasaron. Siguiente paso: ./apply-spa-rewrite.sh apply"
    ;;

  baseline)
    snapshot | tee "$BASELINE"
    echo "✔ Línea base guardada en $BASELINE"
    ;;

  apply)
    [ -f "$BASELINE" ] || { echo "✘ Falta la línea base. Corre primero: $0 baseline"; exit 1; }
    run_tests >/dev/null || { echo "✘ Las pruebas no pasan; corre 'test' primero."; exit 1; }
    # SEO-TECH-02/04: la función apunta a objetos que sube el deploy del frontend. Si no existen,
    # la portada, las guías, los legales o las rutas noindex responderían error: primero el deploy, después la función.
    objects=$(function_objects "$CODE")
    for obj in $objects; do
      code=$(http_code "https://vendix.online$obj")
      [ "$code" = "200" ] || { echo "✘ https://vendix.online$obj responde $code. Despliega el frontend antes de aplicar la función."; exit 1; }
    done

    # El ARN es el mismo en DEVELOPMENT y LIVE, así que se puede validar antes de publicar.
    FN_ARN=$(aws cloudfront describe-function --name "$FN_NAME" --stage DEVELOPMENT --query 'FunctionSummary.FunctionMetadata.FunctionARN' --output text)

    echo "→ Leyendo configuración de la distribución $DIST_ID"
    aws cloudfront get-distribution-config --id "$DIST_ID" > "$WORK/dist.json"
    ts=$(date +%Y%m%d-%H%M%S)
    cp "$WORK/dist.json" "$WORK/dist-backup-$ts.json"
    echo "  Respaldo: $WORK/dist-backup-$ts.json"

    echo "→ Validando el comportamiento (*) antes de publicar"
    rc=0
    python3 - "$WORK/dist.json" "$WORK/dist-new.json" "$FN_ARN" <<'PY' || rc=$?
import json, sys
src, dst, arn = sys.argv[1:4]
cfg = json.load(open(src))["DistributionConfig"]
fa = cfg["DefaultCacheBehavior"].setdefault("FunctionAssociations", {"Quantity": 0})
items = fa.get("Items", [])
for it in items:
    if it["EventType"] == "viewer-request":
        if it["FunctionARN"] == arn:
            print("  Ya estaba asociada; nada que cambiar."); sys.exit(3)
        print("✘ El comportamiento (*) ya tiene otra función viewer-request:", it["FunctionARN"]); sys.exit(2)
lam = cfg["DefaultCacheBehavior"].get("LambdaFunctionAssociations", {}).get("Items", [])
if any(l["EventType"] == "viewer-request" for l in lam):
    print("✘ El comportamiento (*) ya tiene una Lambda@Edge viewer-request."); sys.exit(2)
items.append({"FunctionARN": arn, "EventType": "viewer-request"})
fa["Items"] = items
fa["Quantity"] = len(items)
json.dump(cfg, open(dst, "w"))
PY
    if [ $rc -eq 3 ]; then
      # Ya asociada: la distribución usa la etapa LIVE de la función, así que
      # basta con publicar para que un cambio en spa-rewrite.js llegue al tráfico.
      echo "→ La función ya está asociada. Publicando el código actual (DEVELOPMENT → LIVE)"
      aws cloudfront publish-function --name "$FN_NAME" --if-match "$(fn_etag)" >/dev/null
      echo "✔ Código LIVE actualizado. Se propaga en unos minutos; corre: $0 verify"
      exit 0
    fi
    [ $rc -ne 0 ] && { echo "  No se publicó nada."; exit $rc; }

    echo "→ Publicando función"
    aws cloudfront publish-function --name "$FN_NAME" --if-match "$(fn_etag)" >/dev/null

    ETAG=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["ETag"])' "$WORK/dist.json")
    echo "→ Asociando la función al comportamiento (*)"
    if ! aws cloudfront update-distribution --id "$DIST_ID" --if-match "$ETAG" \
      --distribution-config "file://$WORK/dist-new.json" --query 'Distribution.Status' --output text; then
      echo "✘ Falló la asociación. La función quedó publicada (LIVE) pero sin asociar: no afecta el tráfico."
      exit 1
    fi
    echo "→ Esperando a que se propague (puede tardar 3-10 min)…"
    aws cloudfront wait distribution-deployed --id "$DIST_ID"
    echo "✔ Desplegado. Corre: $0 verify"
    ;;

  verify)
    [ -f "$BASELINE" ] || { echo "✘ No hay línea base para comparar."; exit 1; }
    snapshot > "$WORK/after-$DIST_ID.txt"
    echo "  ANTES  DESPUÉS  URL"
    paste -d' ' "$BASELINE" "$WORK/after-$DIST_ID.txt" | awk '{printf "  %s    %s     %s\n", $1, $3, $2}'
    echo "  Esperado: privacidad, términos y / pasan a 200; favicon igual; robots.txt, sitemap.xml y manifest igual que antes."
    echo "  /ruta-que-no-existe-seo-smoke: pasa de 200 a 404 (SEO-TECH-03); /auth/login sigue en 200."
    echo "  /no-existe.js: debe quedar IGUAL que antes (404 si el bucket permite ListBucket; si antes ya era 200, lo causa la regla 403 → /index.html existente, no la función)."
    ;;

  rollback)
    echo "→ Quitando la función del comportamiento (*) de $DIST_ID"
    aws cloudfront get-distribution-config --id "$DIST_ID" > "$WORK/dist.json"
    ts=$(date +%Y%m%d-%H%M%S)
    cp "$WORK/dist.json" "$WORK/dist-backup-rollback-$ts.json"
    echo "  Respaldo: $WORK/dist-backup-rollback-$ts.json"
    python3 - "$WORK/dist.json" "$WORK/dist-new.json" "$FN_NAME" <<'PY'
import json, sys
src, dst, name = sys.argv[1:4]
cfg = json.load(open(src))["DistributionConfig"]
fa = cfg["DefaultCacheBehavior"].get("FunctionAssociations", {"Quantity": 0})
items = [i for i in fa.get("Items", []) if not i["FunctionARN"].endswith("/" + name)]
cfg["DefaultCacheBehavior"]["FunctionAssociations"] = {"Quantity": len(items), **({"Items": items} if items else {})}
json.dump(cfg, open(dst, "w"))
PY
    ETAG=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["ETag"])' "$WORK/dist.json")
    aws cloudfront update-distribution --id "$DIST_ID" --if-match "$ETAG" \
      --distribution-config "file://$WORK/dist-new.json" --query 'Distribution.Status' --output text
    aws cloudfront wait distribution-deployed --id "$DIST_ID"
    echo "✔ Asociación quitada."
    ;;

  prepare)
    function_exists || die "La función $FN_NAME no existe. La primera creación y asociación son manuales: test + baseline + apply."
    rm -f "$TESTED_ETAG" "$STATE_DIR/changed"
    fetch_live "$LIVE_BACKUP"
    if cmp -s "$LIVE_BACKUP" "$CODE"; then
      echo "spa-rewrite.js igual al código LIVE de $FN_NAME: no se toca la función."
      echo false > "$STATE_DIR/changed"
      exit 0
    fi
    echo "→ spa-rewrite.js difiere del código LIVE (respaldo en $LIVE_BACKUP)."
    node "$DIR/spa-rewrite.test.cjs"
    node "$DIR/store-routes-drift.test.cjs"
    is_associated || die "La función no está asociada a $DIST_ID. La primera asociación se hace a mano: baseline + apply."
    echo "→ Subiendo $CODE a DEVELOPMENT (no afecta tráfico)"
    etag=$(update_function)
    [ -n "$etag" ] && [ "$etag" != "None" ] || die "update-function no devolvió ETag."
    echo "→ Probando la función (etapa DEVELOPMENT, ETag $etag):"
    run_tests "$etag" || die "Las pruebas de test-function fallaron. No se publicó nada (LIVE sigue igual)."
    echo "$etag" > "$TESTED_ETAG"
    echo true > "$STATE_DIR/changed"
    echo "✔ Pruebas OK. Siguiente: $0 publish"
    ;;

  publish)
    [ -s "$TESTED_ETAG" ] || die "No hay ETag probado en $TESTED_ETAG. Corre primero: $0 prepare"
    etag=$(cat "$TESTED_ETAG")
    cur=$(fn_etag)
    [ "$cur" = "$etag" ] || die "DEVELOPMENT cambió desde las pruebas (ETag probado $etag, actual $cur). No se publicó nada."
    echo "→ Publicando DEVELOPMENT → LIVE (ETag $etag)"
    # --if-match con el ETag probado: si otro proceso tocó DEVELOPMENT, CloudFront rechaza la publicación.
    aws cloudfront publish-function --name "$FN_NAME" --if-match "$etag" >/dev/null
    echo "✔ Publicada. Siguiente: $0 verify-pages"
    ;;

  verify-pages)
    verify_pages
    ;;

  restore)
    CODE="${CODE_FROM_ENV:-$LIVE_BACKUP}"
    [ -s "$CODE" ] || die "restore necesita el respaldo LIVE de prepare ($LIVE_BACKUP) o CODE=<archivo> no vacío."
    function_exists || die "La función $FN_NAME no existe; restore no la crea."
    etag=$(update_function)
    aws cloudfront publish-function --name "$FN_NAME" --if-match "$etag" >/dev/null
    fetch_live "$STATE_DIR/live-now.js"
    cmp -s "$STATE_DIR/live-now.js" "$CODE" || die "Se publicó $CODE pero LIVE no coincide; revisa la función a mano."
    echo "✔ Versión anterior publicada desde $CODE."
    ;;

  drill)
    function_exists || die "La función $FN_NAME no existe; no hay nada que ensayar."
    fetch_live "$LIVE_BACKUP"
    echo "→ Ensayo: respaldo LIVE en $LIVE_BACKUP ($(wc -c < "$LIVE_BACKUP") bytes)."
    drill_page="${DRILL_PAGE:-/ensayo-vuelta-atras-tech15}"
    echo "→ Fallo inyectado: se exige 200 en $drill_page, que no existe."
    if CODE="$LIVE_BACKUP" VERIFY_EXTRA_PAGES="$drill_page" VERIFY_INITIAL_SLEEP=0 VERIFY_PASSES=1 \
      VERIFY_SLEEP=5 VERIFY_DEADLINE=20 verify_pages; then
      die "El fallo inyectado NO se detectó: verify-pages pasó con $drill_page. La vuelta atrás no se ensayó."
    fi
    echo "✔ verify-pages detectó el fallo inyectado. Ejecutando la vuelta atrás (restore del mismo código LIVE)…"
    CODE="$LIVE_BACKUP" "$0" restore
    fetch_live "$STATE_DIR/live-after-drill.js"
    cmp -s "$STATE_DIR/live-after-drill.js" "$LIVE_BACKUP" || die "Tras el ensayo LIVE no coincide con el respaldo; revisa la función a mano."
    echo "→ Comprobando que las páginas reales siguen bien tras el ensayo…"
    CODE="$LIVE_BACKUP" VERIFY_INITIAL_SLEEP=0 VERIFY_PASSES=1 verify_pages \
      || die "Tras el ensayo las páginas comerciales no responden como antes."
    echo "✔ Ensayo completo: fallo detectado, vuelta atrás ejecutada y LIVE idéntico al de antes."
    ;;

  *) echo "Uso: $0 {test|baseline|apply|verify|rollback|prepare|publish|verify-pages|restore}"; exit 1 ;;
esac
