#!/bin/zsh
docker rm -f b1_aceptacion_pg b1_aceptacion_redis >/dev/null 2>&1
rm -rf ${B1_DIR:-/tmp/b1-aceptacion}
