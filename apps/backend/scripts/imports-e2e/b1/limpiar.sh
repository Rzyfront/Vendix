#!/bin/zsh
docker rm -f ${B1_PG:-b1_aceptacion_pg} ${B1_REDIS:-b1_aceptacion_redis} >/dev/null 2>&1
rm -rf ${B1_DIR:-/tmp/b1-aceptacion}
# La medición de carga (imports-load-test.ts) deja además su worker, su red y su carpeta de trabajo.
if [ -n "${U515_DIR:-}" ]; then
  docker rm -f u515_worker >/dev/null 2>&1
  docker network rm u515_net >/dev/null 2>&1
  rm -rf "$U515_DIR"
fi
true
