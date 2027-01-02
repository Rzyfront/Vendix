#!/bin/zsh
# medir.sh <M1|M2|M3> — la memoria de la carga en Node a secas y con el tope de
# heap del worker de producción (deploy-backend-ec2.yml: --max-old-space-size=2048).
set -eu
AQUI=${0:A:h}; B=${AQUI:h:h:h}; W=${B1_DIR:-/tmp/b1-aceptacion}
LOCK=${HEAVY_LOCK:-$HOME/.openclaw/workspace/scripts/heavy-lock.sh}
export B1_REDIS=${B1_REDIS:-b1_aceptacion_redis}
export B1_MEDIR=$1 B1_PRISMA_CLIENT=$W/client B1_CACHE=$W/jest-cache B1_REDIS_PORT=${B1_REDIS_PORT:-55462}
export DATABASE_URL=postgresql://vendix:vendix@localhost:${B1_PG_PORT:-55461}/${B1_DB:-vendix_e2e}
export VENDIX_DESTRUCTIVE_E2E=1 HEAVY_LOCK_TIMEOUT=${HEAVY_LOCK_TIMEOUT:-7200}
export B1_EVIDENCIA=${B1_EVIDENCIA:-$W/evidencia-$1-sin-jest.jsonl}
cd $B
exec zsh $LOCK run -- zsh -c ': > $B1_EVIDENCIA; docker exec $B1_REDIS redis-cli flushall >/dev/null; node $1/sin-jest.cjs --precalentar && exec node --expose-gc --max-old-space-size=${B1_HEAP_MB:-2048} $1/sin-jest.cjs $1/mediciones-carga.e2e-spec.ts' medir $AQUI
