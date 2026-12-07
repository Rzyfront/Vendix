---
name: vendix-ec2-maintenance
description: >
  Vendix EC2 production maintenance: GitHub Actions→ECR→EC2 deploy, targeted Docker cleanup,
  CloudWatch-first diagnosis, safe SSH/AWS access. Trigger: EC2 deploy failures, disk pressure, Docker
  pull/layer errors, server cleanup.
license: MIT
metadata:
  author: rzyfront
  version: "2.1"
  scope: [root]
---

# Vendix EC2 Maintenance

## Source of Truth

- `.github/workflows/deploy-backend-ec2.yml`
- `.github/workflows/deploy-s3.yml`
- backend monitoring services under `apps/backend/src/domains/superadmin/monitoring/`
- `docker-compose.yml`

## Production Reality

- Backend is built in GitHub Actions, pushed to ECR, and deployed on EC2.
- Frontend is deployed separately to S3/CloudFront, not through the EC2 backend workflow.
- Deploy workflow fetches secrets from AWS Secrets Manager.

## Access Expectations

- Do not hard-require a user-provided local `.pem` path in the skill text.
- For this repo, automation commonly uses GitHub secret `VENDIX_SSH_PRIVATE_KEY` and resolves host/instance data through AWS.
- If manual access is needed, confirm the approved access method first: AWS CLI, SSM/SSH, bastion, or a provided key.

## Diagnosis Order

Prefer evidence in this order:

1. GitHub Actions deploy logs.
2. Superadmin infrastructure/monitoring views backed by CloudWatch.
3. AWS CLI inspection if available.
4. SSH only when server-level state is needed.

## Deploy blue/green

Fuente: `.github/workflows/deploy-backend-ec2.yml`. El API de produccion corre en dos slots fijos; solo uno esta activo y el viejo queda **detenido** (no borrado) como rollback.

| Pieza | Valor |
| --- | --- |
| Slot blue | `vendix-backend-blue`, host `127.0.0.1:3001` |
| Slot green | `vendix-backend-green`, host `127.0.0.1:3002` |
| Puerto interno del contenedor | `3000` (sin cambios); el `3000` del host ya no se publica y se cierra en el security group |
| Nginx | `proxy_pass http://vendix_api;` |
| Upstream | `/etc/nginx/conf.d/vendix-upstream.conf`: `upstream vendix_api { server 127.0.0.1:<puerto>; }` |
| Conmutacion | `nginx -t && nginx -s reload` |
| Worker | `vendix-backend-worker`, se reemplaza en serie |

Legado: el primer deploy tras el cambio aun puede encontrar `vendix-backend` en `3000`; los comandos deben caer a ese nombre si no hay slot corriendo.

Resolver slot activo y puerto (en el host):

```bash
API=$(sudo docker ps --filter 'name=^/vendix-backend-(blue|green)$' --filter status=running --format '{{.Names}}' | head -1); API=${API:-vendix-backend}
PORT=$(grep -oE '127\.0\.0\.1:[0-9]+' /etc/nginx/conf.d/vendix-upstream.conf | cut -d: -f2)
curl -fsS http://127.0.0.1:$PORT/api/health
```

Orden del deploy (no reordenar):

1. **Preflight de memoria**: exigir >= 2500 MB disponibles (conviven dos APIs un rato en un `t3.large` compartido con Redis y worker); si no hay, abortar antes de tocar nada.
2. **Migraciones** (`prisma migrate deploy` en contenedor temporal) antes de levantar el slot nuevo.
3. **Slot nuevo** (el inactivo) con la imagen nueva, rol `api`.
4. **Health 200 + `API_READY`** en el log del slot nuevo, directo a su puerto.
5. **Switch de nginx**: reescribir el puerto del upstream, `nginx -t && nginx -s reload`.
6. **Health publico** (`https://api.vendix.online/api/health`).
7. **Drenaje 30 s** de conexiones en vuelo.
8. **Stop del slot viejo** (`docker stop`, sin `rm`).
9. **Seeds** de produccion en contenedor temporal.
10. **Worker en serie**: reemplazar `vendix-backend-worker` de a uno.

Rollback: `docker start <slot_viejo>`, reapuntar el upstream a su puerto, `nginx -t && nginx -s reload`, health publico. Funciona mientras el slot viejo siga detenido y no se haya vuelto a desplegar sobre el.

### Variables de entorno obligatorias por funcion

Viven en `/opt/vendix/.env` (las lee `--env-file` de cada contenedor; el workflow no las crea).

| Variable | Valor en prod | Si falta |
| --- | --- | --- |
| `VENDIX_PLATFORM_ORG_ID` | `1` (id de la org `is_platform`, "Vendix Platform") | El enlace CRM ↔ organizacion cliente (`/api/store/platform-crm/*`) responde 404 a todos, incluida la tienda de Vendix Platform: falla cerrado. Tambien es el respaldo de `PlatformOrgService` cuando no hay fila `is_platform`. |

Alta antes del primer deploy que la necesite: `sudo grep -q '^VENDIX_PLATFORM_ORG_ID=' /opt/vendix/.env || echo 'VENDIX_PLATFORM_ORG_ID=1' | sudo tee -a /opt/vendix/.env`, y verificar que coincide con `SELECT id FROM organizations WHERE is_platform`.

**Por que nunca rol `all`**: `all` arranca API + procesos de background (colas, cron, SSE) en el mismo proceso. Con dos slots, uno detenido y el otro activo, no pasa nada; pero durante la ventana de solape `all` duplicaria workers/cron y consumiria el doble de memoria. El API usa rol `api`; el trabajo de fondo vive solo en `vendix-backend-worker`.

### Migraciones en tablas calientes

Durante el paso 2 el slot viejo sigue atendiendo el POS contra la misma base: una migracion que bloquea una tabla caliente deja esperando ventas y asientos contables. Las reglas de SQL estan en `vendix-prisma-migrations` (Rule 8). Antes de un release cuyas migraciones toquen tablas calientes:

1. Listar las migraciones nuevas del release (`git diff --name-only --diff-filter=A origin/main...origin/develop -- apps/backend/prisma/migrations`) y marcar las que crean indices sin `CONCURRENTLY`, agregan llaves o CHECK sin `NOT VALID`, cambian el tipo de una columna o alteran una tabla caliente sin `SET LOCAL lock_timeout`. Atajo: `node scripts/migration-lock-audit.mjs --base origin/main` desde `develop` actualizado.
2. Medir el tamano real de esas tablas en produccion (solo lectura):

   ```sql
   SELECT relname, n_live_tup, pg_size_pretty(pg_total_relation_size(relid)) AS total
   FROM pg_stat_user_tables
   WHERE relname IN ('accounting_entries','accounting_entry_lines','orders','order_items','payments','withholding_calculations')
   ORDER BY pg_total_relation_size(relid) DESC;
   ```

3. Si alguna marcada pasa de ~100.000 filas o ~100 MB, o hay una reescritura de tabla: desplegar en horario de poco trafico (noche Colombia) y con snapshot de RDS tomado antes.
4. Mientras corre, vigilar bloqueos (solo lectura): `SELECT pid, wait_event_type, state, now() - query_start AS dur, left(query, 80) FROM pg_stat_activity WHERE wait_event_type = 'Lock';`. Si hay inserciones esperando mas de unos segundos, identificar que transaccion bloquea con `SELECT pid, pg_blocking_pids(pid) AS bloqueado_por, left(query, 80) FROM pg_stat_activity WHERE cardinality(pg_blocking_pids(pid)) > 0;` y decidir sobre esa transaccion (normalmente un reporte o consulta larga: `pg_cancel_backend(<pid>)` con autorizacion), no sobre la migracion. Nunca matar la migracion a ciegas (deja P3009, ver `vendix-prisma-migrations` Rule 3); si la migracion tiene `lock_timeout` y aborta sola, se reintenta por esa misma Rule 3 cuando ya no haya bloqueo.

## Disk / Docker Cleanup

Avoid blanket `docker system prune -a -f` as the default advice.

Prefer the repo’s targeted cleanup sequence when disk pressure or layer registration failures appear:

`docker container prune -f` → `docker image prune -af` → `docker volume prune -f` → `docker builder prune -af`
(the same sequence the deploy workflow runs).

Be careful with persistent infra components such as shared Docker network/Redis state.

## Common Symptoms

- `no space left on device`
- Docker layer registration or pull failures
- stale images/containers consuming disk during deploy

`npm install` failure is not a primary EC2 deploy symptom for this repo because production backend images are built before reaching the instance.

## Live Infra Note

AWS CLI checks such as `aws sts get-caller-identity` are safe for validating access context. Use live infra reads only when repository evidence is insufficient.

## Related Skills

- `vendix-cloud-operations` - AWS CLI inventory, SSH and the private runbook.
