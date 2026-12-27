#!/bin/zsh
docker rm -f ${B1_PG:-b1_aceptacion_pg} ${B1_REDIS:-b1_aceptacion_redis} >/dev/null 2>&1
rm -rf ${B1_DIR:-/tmp/b1-aceptacion}
# `limpiar.sh carga` borra además lo que deja la medición de carga (imports-load-test.ts).
if [ "${1:-}" = carga ]; then
  docker rm -f u515_worker >/dev/null 2>&1
  docker network rm u515_net >/dev/null 2>&1
  carpeta="${U515_DIR:-$HOME/.openclaw/tmp/u515}"
  # Solo la carpeta que creó la medición: la reconoce por el archivo que siempre deja ahí.
  marcas=("$carpeta"/*-precarga.cjs(N))
  if [ -d "$carpeta" ]; then
    if (( $#marcas )) && [ "${carpeta:A}" != "${HOME:A}" ] && [ ! -e "$carpeta/.git" ]; then rm -rf "$carpeta"
    else echo "No borro $carpeta: no parece la carpeta de trabajo de imports-load-test.ts" >&2; exit 1; fi
  fi
fi
true
