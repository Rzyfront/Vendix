#!/bin/zsh
docker rm -f ${B1_PG:-b1_aceptacion_pg} ${B1_REDIS:-b1_aceptacion_redis} >/dev/null 2>&1
rm -rf ${B1_DIR:-/tmp/b1-aceptacion}
