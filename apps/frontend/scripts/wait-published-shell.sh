#!/usr/bin/env bash
# QUI-1332 — espera a que CloudFront ya entregue el HTML de esta versión, antes de publicar
# app-version.json (el archivo que hace salir «Nueva actualización disponible»).
#
# Uso: wait-published-shell.sh <versión> <distribución> <id de invalidación> [url base]
#
# Primero espera la invalidación. Si el usuario del deploy no tiene cloudfront:GetInvalidation, sigue
# con la comprobación que de verdad importa: el HTML publicado trae la versión nueva y su main-*.js
# responde como JavaScript, varias veces seguidas. Sale con error si no se cumple: entonces no se
# publica la versión y nadie recibe un aviso antes de tiempo.
set -euo pipefail
VERSION="$1"; DIST_ID="$2"; INVALIDATION_ID="$3"; BASE="${4:-https://vendix.online}"
ATTEMPTS="${WAIT_ATTEMPTS:-60}"; SLEEP="${WAIT_SLEEP:-10}"; NEEDED=3

if ! aws cloudfront wait invalidation-completed --distribution-id "$DIST_ID" --id "$INVALIDATION_ID"; then
  echo "::warning::No se pudo consultar la invalidación $INVALIDATION_ID; se comprueba el HTML publicado."
  sleep "${WAIT_GRACE:-90}"
fi

ok=0
for ((i = 1; i <= ATTEMPTS; i++)); do
  html="$(curl -fsS --max-time 20 "$BASE/index.html" || true)"
  main="$(grep -oE 'main-[A-Z0-9]{8}\.js' <<<"$html" | head -n1 || true)"
  type=""
  if [ -n "$main" ]; then
    type="$(curl -fsS --max-time 60 -o /dev/null -w '%{content_type}' "$BASE/$main" || true)"
  fi
  if grep -q "content=\"$VERSION\"" <<<"$html" && [[ "$type" == *javascript* ]]; then
    ok=$((ok + 1))
    if [ "$ok" -ge "$NEEDED" ]; then
      echo "HTML de la versión $VERSION publicado ($main)."
      exit 0
    fi
  else
    ok=0
    echo "Intento $i: el HTML publicado todavía no es el de la versión $VERSION."
  fi
  sleep "$SLEEP"
done
echo "::error::El HTML publicado no llegó a la versión $VERSION; no se publica app-version.json."
exit 1
