#!/bin/zsh
# Piezas desechables de la aceptación de B1 (u6-qa1). Se borran con limpiar.sh.
#
#   vendix_db_test  solo `migrate deploy`, sin seed (caso H1)
#   vendix_e2e      lo mismo + el seed de producción (prisma/seed-production.ts)
#
# `migrate deploy` NO corre sobre una base vacía: tres migraciones de agosto
# de 2026 esperan filas que en producción ya existían. Aquí se ponen esas filas
# mínimas (organización 1, tiendas 1 y 2 y dos categorías de ayuda) justo antes
# de cada una; ningún permiso, rol ni dato del importador se siembra a mano.
set -eu
AQUI=${0:A:h}; B=${AQUI:h:h:h}
W=${B1_DIR:-/tmp/b1-aceptacion}; PG=${B1_PG:-b1_aceptacion_pg}; RD=${B1_REDIS:-b1_aceptacion_redis}
PGPORT=${B1_PG_PORT:-55461}; RDPORT=${B1_REDIS_PORT:-55462}
LOCK=${HEAVY_LOCK:-$HOME/.openclaw/workspace/scripts/heavy-lock.sh}
NM=${B:h:h}/node_modules
mkdir -p $W/prisma
docker rm -f $PG $RD >/dev/null 2>&1 || true
docker run -d --rm --name $PG -p 127.0.0.1:$PGPORT:5432 --shm-size=256m \
  -e POSTGRES_USER=vendix -e POSTGRES_PASSWORD=vendix -e POSTGRES_DB=vendix_e2e pgvector/pgvector:0.8.2-pg15 >/dev/null
docker run -d --rm --name $RD -p 127.0.0.1:$RDPORT:6379 redis:7-alpine redis-server --save '' --appendonly no >/dev/null
for i in {1..40}; do docker exec $PG psql -U vendix -d vendix_e2e -c 'select 1' >/dev/null 2>&1 && break; sleep 1; done
sleep 1
q() { docker exec $PG psql -U vendix -d ${DB:-vendix_e2e} -v ON_ERROR_STOP=1 -Atc "$1"; }

cd $W
ln -sfn ${NM:A} node_modules; ln -sfn $B/prisma/migrations prisma/migrations
# Cliente propio: el de node_modules es compartido y puede ser de otra rama.
sed -e 's|provider      = "prisma-client-js"|provider      = "prisma-client-js"\n  output        = "'$W'/client"|' \
    -e 's|\["native", "linux-musl-openssl-3.0.x"\]|["native"]|' $B/prisma/schema.prisma > prisma/schema.prisma
cat > prisma.config.ts <<P
export default { schema: './prisma/schema.prisma', migrations: { path: './prisma/migrations' }, datasource: { url: process.env.DATABASE_URL } };
P
export DATABASE_URL=postgresql://vendix:vendix@localhost:$PGPORT/vendix_e2e
prisma() { node node_modules/prisma/build/index.js "$@"; }
[ -f client/index.js ] && cmp -s prisma/schema.prisma client/.origen || {
  HEAVY_LOCK_TIMEOUT=${HEAVY_LOCK_TIMEOUT:-7200} zsh $LOCK run -- node node_modules/prisma/build/index.js generate
  cp prisma/schema.prisma client/.origen
}

previo() {
  case $1 in
    20260807220000_align_platform_fiscal_identity)
      q "insert into organizations (id, name, slug, email) values (1, 'Plataforma', 'plataforma', 'plataforma@aceptacion.test')" ;;
    20260818160000_help_articles_products)
      q "insert into help_article_categories (name, slug) values ('Inventario', 'inventario'), ('E-commerce', 'e-commerce') on conflict do nothing" ;;
    20260818181000_internal_subscription_platform_store)
      q "insert into stores (id, organization_id, name, slug) values (1, 1, 'Plataforma 1', 'plataforma-1'), (2, 1, 'Plataforma 2', 'plataforma-2')" ;;
    *) echo "Falló una migración que no se esperaba: $1"; cat deploy.log; exit 1 ;;
  esac
}
until prisma migrate deploy > deploy.log 2>&1; do
  fallo=$(q "select migration_name from _prisma_migrations where finished_at is null and rolled_back_at is null limit 1")
  [ -n "$fallo" ] || { cat deploy.log; exit 1; }
  echo "· datos previos para $fallo"
  previo $fallo; prisma migrate resolve --rolled-back $fallo >/dev/null 2>&1
done
tail -1 deploy.log
# Las filas de arriba llevan id fijo: las secuencias van detrás.
q "select setval('organizations_id_seq', 100), setval('stores_id_seq', 100)" >/dev/null
DB=postgres q "create database vendix_db_test template vendix_e2e"

cd $B
B1_PRISMA_CLIENT=$W/client TS_NODE_TRANSPILE_ONLY=1 node -r $AQUI/cliente-de-rama.cjs -r ts-node/register -r tsconfig-paths/register \
  prisma/seed-production.ts > $W/seed.log 2>&1 || { tail -30 $W/seed.log; exit 1; }
tail -4 $W/seed.log
echo "Listo: $W"
