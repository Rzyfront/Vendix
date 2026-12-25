#!/bin/zsh
# correr.sh <caso.e2e-spec.ts> [opciones de jest]  — un archivo por turno del cerrojo.
set -eu
AQUI=${0:A:h}; B=${AQUI:h:h:h}; W=${B1_DIR:-/tmp/b1-aceptacion}
LOCK=${HEAVY_LOCK:-$HOME/.openclaw/workspace/scripts/heavy-lock.sh}
CASO=$1; shift
export B1_PRISMA_CLIENT=$W/client B1_CACHE=$W/jest-cache B1_REDIS_PORT=${B1_REDIS_PORT:-55462}
export DATABASE_URL=postgresql://vendix:vendix@localhost:${B1_PG_PORT:-55461}/${B1_DB:-vendix_e2e}
export VENDIX_DESTRUCTIVE_E2E=1 HEAVY_LOCK_TIMEOUT=${HEAVY_LOCK_TIMEOUT:-7200}
export B1_EVIDENCIA=${B1_EVIDENCIA:-$W/evidencia-${CASO%%.*}.jsonl}
cd $B
# Redis y la evidencia se vacían ya con el turno, no antes: otro caso puede estar corriendo.
exec zsh $LOCK run -- zsh -c ': > $B1_EVIDENCIA; docker exec b1_aceptacion_redis redis-cli flushall >/dev/null; exec "$@"' caso \
  node --expose-gc --max-old-space-size=${B1_HEAP_MB:-4096} $B/../../node_modules/jest/bin/jest.js \
  --config $AQUI/jest.b1.config.js --runInBand --forceExit --runTestsByPath $AQUI/$CASO "$@"
