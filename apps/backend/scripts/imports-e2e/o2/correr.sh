#!/bin/zsh
# correr.sh <caso.e2e-spec.ts> [opciones de jest]  — un archivo por turno del cerrojo.
set -eu
AQUI=${0:A:h}; B=${AQUI:h:h:h}
. $AQUI/variables.sh
LOCK=${HEAVY_LOCK:-$HOME/.openclaw/workspace/scripts/heavy-lock.sh}
CASO=$1; shift
export B1_PRISMA_CLIENT=$B1_DIR/client B1_CACHE=$B1_DIR/jest-cache
export DATABASE_URL=postgresql://vendix:vendix@localhost:$B1_PG_PORT/vendix_e2e
export VENDIX_DESTRUCTIVE_E2E=1 HEAVY_LOCK_TIMEOUT=${HEAVY_LOCK_TIMEOUT:-7200}
export B1_EVIDENCIA=${B1_EVIDENCIA:-$B1_DIR/evidencia-${CASO%%.*}.jsonl}
cd $B
# Redis y la evidencia se vacían ya con el turno, no antes.
exec zsh $LOCK run -- zsh -c ': > $B1_EVIDENCIA; docker exec $B1_REDIS redis-cli flushall >/dev/null; exec "$@"' caso \
  node --expose-gc --max-old-space-size=${B1_HEAP_MB:-4096} $B/../../node_modules/jest/bin/jest.js \
  --config $AQUI/jest.o2.config.js --runInBand --forceExit --runTestsByPath $AQUI/$CASO "$@"
