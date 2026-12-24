#!/usr/bin/env bash
# Comprueba el dominio público de imágenes. Solo lee; no usa credenciales de AWS.
#   ./verify.sh https://img.example.com/img/<huella>/480.webp <ruta-de-un-comprobante-de-prueba>
# La ruta es la del archivo en S3, por ejemplo organizations/…/receipts/….webp
set -euo pipefail
IMAGE="${1:?Falta el enlace de una imagen pública}"
PRIVATE="${2:?Falta la ruta de un archivo privado de prueba}"
ORIGIN="$(printf '%s' "$IMAGE" | sed -E 's#^(https://[^/]+)/.*#\1#')"
fail=0
check() { if [ "$2" = "$3" ]; then echo "✔ $1"; else echo "✘ $1 (esperaba $3, llegó ${2:-nada})"; fail=1; fi; }
status() { curl -s -o /dev/null --max-time 20 --path-as-is -w '%{http_code}' "$1"; }

headers="$(curl -s -D - -o /dev/null --max-time 20 "$IMAGE" | tr -d '\r' | tr '[:upper:]' '[:lower:]')"
value() { printf '%s\n' "$headers" | sed -n "s/^$1: //p" | head -n1; }
check "la imagen abre" "$(status "$IMAGE")" 200
check "es WebP" "$(value content-type)" "image/webp"
check "se recuerda un año" "$(value cache-control)" "public, max-age=31536000, immutable"
for url in "$ORIGIN/$PRIVATE" "$ORIGIN/img/../$PRIVATE" "$ORIGIN/img/%2e%2e/%2e%2e/$PRIVATE" "$ORIGIN/" "$ORIGIN/img/"; do
  case "$(status "$url")" in
    400|403|404) echo "✔ no abre: $url" ;;
    *) echo "✘ ABRE o no responde bien: $url"; fail=1 ;;
  esac
done
exit "$fail"
