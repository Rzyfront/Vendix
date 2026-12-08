# Runbook: retención S3 del Importador Universal (ODD importador-universal T0.6, S12)

Este runbook **no aplica infraestructura por sí solo**: documenta los cambios de
bucket que acompañan al job de retención y cómo verificarlos. Cada escritura en
producción se anuncia antes (destino, comando, efecto esperado y rollback) y se
ejecuta solo con aprobación explícita (skill `vendix-cloud-operations`).

## Qué hace la aplicación (mecanismo principal)

`ImportCleanupCron` (`src/domains/store/imports/cleanup/`) corre cada hora en el
worker (`VENDIX_PROCESS_ROLE=worker`; la API desmonta los `@Cron`):

| Regla | Ventana | Constante |
|---|---|---|
| Runs sin confirmar (`uploaded`, `analyzing`, `needs_input`, `ready`) pasan a `expired` | 24 h desde `created_at`, o `expires_at` si está fijado | `IMPORT_LIMITS.unconfirmedStagingTtlHours` |
| Staging de runs `expired` | en la siguiente pasada | — |
| Staging de runs `cancelled` | 24 h desde `created_at` | `IMPORT_LIMITS.unconfirmedStagingTtlHours` |
| Staging de runs `completed`, `partial`, `failed`, `reverted` | 7 días desde `updated_at` | `IMPORT_LIMITS.completedStagingTtlDays` |
| `import_run_items.before` y `receipt` a `null` (la fila queda como rastro) | 7 días (ventana de deshacer, Q2) | `UNDO_WINDOW_DAYS` |
| Archivo original en `imports/` borrado de S3; `import_sources.deleted_at` marcado; se conservan `sha256`, nombre, tamaño y tipo | 30 días (Q5) | `ORIGINAL_FILE_RETENTION_DAYS` |
| Temporales heredados `ai-scans/`, `tmp/bulk-employees/`, `tmp/bulk-products/`, `tmp/bulk-adjustments/`, `tmp/bulk-images/`, `tmp/bulk-customers/` | 7 días por `LastModified` | `LEGACY_TEMP_RETENTION_DAYS` |

Nunca se tocan runs en `applying` ni `reverting`. Todo va en lotes acotados y es
idempotente: lo que no cabe en una pasada sigue en la siguiente.

Logs (en `vendix_backend_worker`):

```
Import retention: expired=… staging_runs=… staging_rows=… undo_cleared=… files_deleted=… files_failed=…
Legacy temp ai-scans/: scanned=… deleted=… failed=… [(continues next sweep)]
Import retention step "<paso>" failed: …
Legacy temp sweep failed for <prefijo>: …
```

## 1. Permisos que necesita el backend

El job usa, sobre el bucket de `AWS_S3_BUCKET`:

- `s3:ListBucket` (con condición `s3:prefix` sobre `ai-scans/` y `tmp/bulk-*/` si
  la política está acotada por prefijo).
- `s3:DeleteObject` sobre `imports/*`, `ai-scans/*` y `tmp/bulk-*/*`.

Verificación (solo lectura): identificar la identidad que usa el backend y revisar
sus políticas.

```bash
aws sts get-caller-identity                      # con las credenciales del backend
aws iam list-attached-user-policies --user-name <usuario>   # o list-attached-role-policies
aws iam get-policy-version --policy-arn <arn> --version-id <v>
```

Si falta `s3:ListBucket`, el job registra `Legacy temp sweep failed for … AccessDenied`
cada hora y no borra temporales heredados; el resto de reglas sigue funcionando.

## 2. Verificar el cifrado por defecto del bucket (solo lectura)

El gateway fija `ServerSideEncryption: AES256` en sus `PutObject`, multipart y
presign PUT (T0.6/f0-15). Además se verifica el default del bucket:

```bash
aws s3api get-bucket-encryption --bucket <bucket>
```

Esperado: una regla con `SSEAlgorithm` `AES256` o `aws:kms`. Desde enero de 2023
S3 aplica SSE-S3 por defecto a todo bucket; si el comando devolviera
`ServerSideEncryptionConfigurationNotFoundError`, registrar el hallazgo y proponer:

```bash
# ESCRITURA — solo con aprobación. Rollback: delete-bucket-encryption (vuelve al default de S3).
aws s3api put-bucket-encryption --bucket <bucket> \
  --server-side-encryption-configuration \
  '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"},"BucketKeyEnabled":true}]}'
```

Comprobar también un objeto subido por el gateway:

```bash
aws s3api head-object --bucket <bucket> --key imports/<org>/<store>/<public_id>/<sha256> \
  --query ServerSideEncryption        # esperado: "AES256"
```

## 3. Regla de ciclo de vida sobre `imports/` (red de seguridad)

El job es el mecanismo principal; la regla solo cubre el caso de que el worker
deje de correr. Su plazo es **mayor** que la retención de la aplicación (30 días)
para que nunca borre antes que el job: **35 días**. También aborta multipart
incompletos a los 2 días.

> `put-bucket-lifecycle-configuration` **reemplaza toda la configuración** del
> bucket. Leer primero la actual y añadir la regla; nunca enviar solo la nueva.

```bash
# 1) Lectura y respaldo
aws s3api get-bucket-lifecycle-configuration --bucket <bucket> > lifecycle-backup.json
#    (si responde NoSuchLifecycleConfiguration, el bucket no tiene reglas)

# 2) Añadir esta regla al arreglo "Rules" del respaldo (en un archivo nuevo):
{
  "ID": "imports-retention-safety-net",
  "Filter": { "Prefix": "imports/" },
  "Status": "Enabled",
  "Expiration": { "Days": 35 },
  "AbortIncompleteMultipartUpload": { "DaysAfterInitiation": 2 }
}

# 3) ESCRITURA — solo con aprobación
aws s3api put-bucket-lifecycle-configuration --bucket <bucket> \
  --lifecycle-configuration file://lifecycle-new.json

# 4) Verificación
aws s3api get-bucket-lifecycle-configuration --bucket <bucket> \
  --query "Rules[?ID=='imports-retention-safety-net']"
```

Rollback: volver a aplicar `lifecycle-backup.json` (o
`delete-bucket-lifecycle` si el bucket no tenía reglas antes).

No se crea regla de ciclo de vida para los prefijos heredados: el job los limpia
y esos prefijos desaparecen con el apagado de los importadores viejos (Q4).

## 4. Verificación tras el despliegue

1. `docker logs --tail 200 vendix_backend_worker | grep -E "Import retention|Legacy temp"`
   tras la primera hora: sin líneas `failed`.
2. Conteo de temporales heredados antes y después (lectura):
   `aws s3 ls s3://<bucket>/tmp/bulk-products/ --recursive --summarize | tail -2`.
3. En base de datos (solo lectura):
   `SELECT count(*) FROM import_sources WHERE deleted_at IS NULL AND created_at < now() - interval '30 days';` → 0 o bajando.
