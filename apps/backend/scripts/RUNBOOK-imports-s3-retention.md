# Runbook: archivos S3 del Importador Universal (ingesta, cifrado y retención)

ODD `importador-universal` §3.1 etapa 0, §11.2 y §11.3 (unidades u1-03 y u2-06;
decisiones D5 y D6).

Este runbook **no aplica infraestructura por sí solo**: documenta los cambios de
bucket e IAM que acompañan al importador y cómo verificarlos. Cada escritura en
producción se anuncia antes (destino, comando, efecto esperado y rollback) y se
ejecuta solo con aprobación explícita (skill `vendix-cloud-operations`). Todo lo
de este documento es ítem 5 de alto riesgo (infraestructura) y es
**prerrequisito de despliegue** de la entrega E1.

## 0. Qué hace la aplicación

### Ingesta (u1-03, `src/domains/store/imports/ingest/`)

| Tema | Comportamiento |
|---|---|
| Clave | `imports/<org>/<store>/<public_id>/<sha256>`. El `<sha256>` se valida con `^[a-f0-9]{64}$` antes de firmar (si no, 422 `IMPORT_SOURCE_HASH_INVALID`). Todo objeto de un run (original, copia del adjunto de Vex, páginas y derivados) vive bajo `imports/<org>/<store>/<public_id>/` |
| Hasta 5 MB | `multipart/form-data` al backend; el servidor calcula el sha256 y escribe con `PutObject` + `ServerSideEncryption: AES256` |
| Más de 5 MB | Presign **PUT** directo a S3, vigencia 10 min, con `Content-Type`, `Content-Length` y `x-amz-server-side-encryption: AES256` **firmados como cabeceras**: S3 rechaza un PUT con otro tipo, otro tamaño o sin cifrado. La URL no lleva parámetros de checksum |
| Verificación | El worker llama a `S3Service.headObjectMeta` (existe, `AES256`, tamaño, `VersionId`) y recalcula el sha256 en streaming con `S3Service.hashObject` sobre esa versión; si no coincide, 422 `IMPORT_SOURCE_HASH_INVALID` |
| Adjunto de Vex | Se resuelve solo con `VexiAttachmentsService` (tienda, usuario, registro) y se copia del lado de S3 (`CopyObject`, `AES256`) al prefijo del run. Uno ajeno responde 404 `IMPORT_ATTACHMENT_NOT_FOUND`. Nunca pasa por `ai-scans/` |
| Descarga | **No hay presign GET del original** (D5) |

### Borrado del original (D5, u2-06)

El original y sus derivados se borran al salir de `applying` hacia un estado
final, al cancelar, vencer o fallar el análisis y, en todo caso, a las **72 h**
del alta (§11.3). Con versionado activo, `DeleteObject` sin `VersionId` solo deja
un marcador: u2-06 lista **todas** las versiones del prefijo con
`S3Service.listObjectVersions` y borra cada una con
`S3Service.deleteFile(key, versionId)`.

Mientras u2-06 no esté integrada, el barrido horario
(`ImportCleanupCron`, `src/domains/store/imports/cleanup/`, en el worker) borra
los originales pasadas `IMPORT_ORIGINAL_MAX_AGE_HOURS` (72 h) con
`DeleteObjects` **sin versión**: con versionado activo eso solo deja marcadores,
y la regla `NoncurrentVersionExpiration` del punto 4 es la que elimina los bytes.
El mismo barrido borra por antigüedad (`LEGACY_TEMP_RETENTION_DAYS`, 7 días) los
temporales heredados (`LEGACY_TEMP_PREFIXES`: `ai-scans/`, `tmp/bulk-*/`).
u2-06 y u2-11 completan la regla final que describe este runbook.

Logs del barrido (en `vendix_backend_worker`):

```
Import retention: expired=… staging_runs=… staging_rows=… undo_cleared=… files_deleted=… files_failed=…
Import retention step "<paso>" failed: …
```

## 1. Permisos IAM del rol del backend

Lo que la app necesita sobre el bucket de `AWS_S3_BUCKET` para el importador.
Los marcados **nuevo** no los necesitaba hasta ahora:

| Acción | Recurso | Para qué |
|---|---|---|
| `s3:PutObject` (**con condición AES256**, nuevo) | `arn:aws:s3:::<bucket>/imports/*` | Subida ≤ 5 MB, copia del adjunto de Vex y **el PUT del navegador**: la URL firmada actúa con los permisos de quien la firma (el backend) |
| `s3:GetObject` | `arn:aws:s3:::<bucket>/imports/*` y el prefijo de adjuntos del chat | `hashObject`, `headObjectMeta`, lectura del origen de la copia |
| `s3:GetObjectVersion` (nuevo) | `arn:aws:s3:::<bucket>/imports/*` | `hashObject` sobre la versión que vio `headObjectMeta` |
| `s3:ListBucketVersions` (nuevo) | `arn:aws:s3:::<bucket>` con `s3:prefix` = `imports/*` | `listObjectVersions` (u2-06) |
| `s3:DeleteObject` | `arn:aws:s3:::<bucket>/imports/*` | Borrado sin versión (bucket sin versionado) |
| `s3:DeleteObjectVersion` (nuevo) | `arn:aws:s3:::<bucket>/imports/*` | `deleteFile(key, versionId)` (u2-06) |
| `s3:ListBucket` | `arn:aws:s3:::<bucket>` con `s3:prefix` | Barrido por prefijo (ya existente) |

Declaración propuesta (añadir a la política actual del rol; no reemplazarla):

```json
[
  {
    "Sid": "ImportsPutEncryptedOnly",
    "Effect": "Allow",
    "Action": "s3:PutObject",
    "Resource": "arn:aws:s3:::<bucket>/imports/*",
    "Condition": { "StringEquals": { "s3:x-amz-server-side-encryption": "AES256" } }
  },
  {
    "Sid": "ImportsReadAndPurgeVersions",
    "Effect": "Allow",
    "Action": ["s3:GetObject", "s3:GetObjectVersion", "s3:DeleteObject", "s3:DeleteObjectVersion"],
    "Resource": "arn:aws:s3:::<bucket>/imports/*"
  },
  {
    "Sid": "ImportsListVersions",
    "Effect": "Allow",
    "Action": "s3:ListBucketVersions",
    "Resource": "arn:aws:s3:::<bucket>",
    "Condition": { "StringLike": { "s3:prefix": "imports/*" } }
  }
]
```

> La condición `s3:x-amz-server-side-encryption` hace que **cualquier**
> `PutObject` sin `AES256` sobre `imports/*` falle con `AccessDenied`, también si
> alguien quitara la cabecera del código. Si la política actual ya da
> `s3:PutObject` sobre `*` sin condición, añadir además un `Deny` para
> `imports/*` con `StringNotEquals` en esa misma clave.

> Si el backend usa credenciales temporales (rol de instancia/STS), una URL
> firmada deja de valer cuando caduca la sesión que la firmó, aunque falten
> minutos de los 10. Con roles de instancia la sesión dura horas: no afecta.

Verificación (solo lectura):

```bash
aws sts get-caller-identity                      # con las credenciales del backend
aws iam list-attached-role-policies --role-name <rol>     # o list-attached-user-policies
aws iam get-policy-version --policy-arn <arn> --version-id <v>
aws iam simulate-principal-policy --policy-source-arn <arn-del-rol> \
  --action-names s3:ListBucketVersions s3:DeleteObjectVersion s3:GetObjectVersion \
  --resource-arns "arn:aws:s3:::<bucket>/imports/x" "arn:aws:s3:::<bucket>"
```

Rollback: quitar las tres declaraciones (la app vuelve a fallar solo en lo que
las necesita: verificación por versión y purga de versiones).

## 2. Cifrado por defecto del bucket (solo lectura)

La app fija `ServerSideEncryption: AES256` en `PutObject`, `CopyObject` y en el
presign PUT de `imports/`. Además se verifica el default del bucket:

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

Comprobar también un objeto subido por el importador:

```bash
aws s3api head-object --bucket <bucket> --key imports/<org>/<store>/<public_id>/<sha256> \
  --query '[ServerSideEncryption,VersionId,ContentLength]'   # esperado: ["AES256", …]
```

## 3. Versionado del bucket (solo lectura)

```bash
aws s3api get-bucket-versioning --bucket <bucket>
```

- `"Status": "Enabled"` (o `Suspended`): el borrado de u2-06 debe ir por
  versión; la regla `NoncurrentVersionExpiration` del punto 4 es obligatoria.
- Respuesta vacía (nunca versionado): `listObjectVersions` devuelve cada objeto
  una vez con `version_id: "null"` y el borrado por versión funciona igual.

No se activa ni se suspende el versionado desde aquí.

## 4. Regla de ciclo de vida sobre `imports/` (red de seguridad)

La app es el mecanismo principal (72 h); la regla solo cubre que el worker deje
de correr: **4 días** (72 h + margen), versiones no actuales a **1 día** y
multipart incompletos a **1 día**. Reemplaza la regla de F0
(`imports-retention-safety-net`, 35 días) si se llegó a aplicar.

> `put-bucket-lifecycle-configuration` **reemplaza toda la configuración** del
> bucket. Leer primero la actual y añadir/editar la regla; nunca enviar solo la nueva.

```bash
# 1) Lectura y respaldo
aws s3api get-bucket-lifecycle-configuration --bucket <bucket> > lifecycle-backup.json
#    (si responde NoSuchLifecycleConfiguration, el bucket no tiene reglas)

# 2) En un archivo nuevo, añadir (o reemplazar por ID) esta regla en "Rules":
{
  "ID": "imports-retention-safety-net",
  "Filter": { "Prefix": "imports/" },
  "Status": "Enabled",
  "Expiration": { "Days": 4 },
  "NoncurrentVersionExpiration": { "NoncurrentDays": 1 },
  "AbortIncompleteMultipartUpload": { "DaysAfterInitiation": 1 }
}

# 3) ESCRITURA — solo con aprobación
aws s3api put-bucket-lifecycle-configuration --bucket <bucket> \
  --lifecycle-configuration file://lifecycle-new.json

# 4) Verificación
aws s3api get-bucket-lifecycle-configuration --bucket <bucket> \
  --query "Rules[?ID=='imports-retention-safety-net']"
```

Rollback: volver a aplicar `lifecycle-backup.json` (o `delete-bucket-lifecycle`
si el bucket no tenía reglas antes).

## 5. CORS del bucket para el PUT desde el panel

Los archivos de más de 5 MB los sube el navegador directo a S3, así que el bucket
necesita una regla CORS para el origen del panel. Sin ella el PUT falla en el
navegador y la fuente queda `pending_upload` («No pudimos subir el archivo;
intenta de nuevo»). No se agrega ninguna regla `GET` (no hay descarga del original
ni del texto de páginas, §11.2).

> `put-bucket-cors` **reemplaza toda la configuración CORS**. Leer y respaldar la
> actual y añadir la regla.

```bash
# 1) Lectura y respaldo
aws s3api get-bucket-cors --bucket <bucket> > cors-backup.json
#    (NoSuchCORSConfiguration = sin reglas)

# 2) Añadir esta regla a "CORSRules" (orígenes reales del panel; S3 admite un
#    comodín por origen, p. ej. https://*.vendix.com):
{
  "ID": "imports-presigned-put",
  "AllowedMethods": ["PUT"],
  "AllowedOrigins": ["https://vendix.com", "https://*.vendix.com"],
  "AllowedHeaders": ["content-type", "x-amz-server-side-encryption"],
  "ExposeHeaders": ["ETag"],
  "MaxAgeSeconds": 3000
}

# 3) ESCRITURA — solo con aprobación
aws s3api put-bucket-cors --bucket <bucket> --cors-configuration file://cors-new.json
```

`Content-Length` no va en `AllowedHeaders`: el navegador la pone solo y no la
negocia en el preflight. Rollback: aplicar `cors-backup.json` (o
`delete-bucket-cors` si no había reglas).

**Prueba de humo (obligatoria antes de cerrar E1): PUT de 6 MB desde el panel.**

1. Preflight (simula al navegador):
   ```bash
   curl -si -X OPTIONS "<upload_url>" -H "Origin: https://<panel>" \
     -H "Access-Control-Request-Method: PUT" \
     -H "Access-Control-Request-Headers: content-type,x-amz-server-side-encryption" \
     | grep -i "access-control-allow"
   ```
   Esperado: `Access-Control-Allow-Origin` con el origen y `PUT` permitido.
2. Pedir la URL al backend (`POST store/imports/:public_id/upload-url`, u2-04)
   con el usuario seed, para un archivo de 6 MB y su sha256.
3. Subir con **exactamente** las cabeceras que devolvió:
   ```bash
   curl -s -o /dev/null -w "%{http_code}\n" -X PUT "<upload_url>" \
     -H "Origin: https://<panel>" -H "Content-Type: <mime>" \
     -H "x-amz-server-side-encryption: AES256" --data-binary @archivo-6mb.bin
   ```
   Esperado: `200`. Con otro tamaño, otro tipo o sin la cabecera de cifrado: `403`.
4. `head-object` del punto 2: `AES256`.
5. Desde el panel (Playwright o a mano): subir el mismo archivo y ver la fuente
   pasar a verificada.

## 6. Retención cero del proveedor de visión (lo anota u4-02)

u4-02 prueba en staging si el modelo sembrado acepta `provider.zdr = true`
(§7.2). Resultado: _pendiente (u4-02)_. Hasta entonces el motor envía solo
`data_collection: 'deny'` y la frase de la UI dice «Pedimos…», nunca «no guardan».

## 7. Verificación tras el despliegue

1. `docker logs --tail 200 vendix_backend_worker | grep -E "Import retention|sha256 check"`
   tras la primera hora: sin líneas `failed` inesperadas.
2. Un objeto de `imports/` recién subido: `head-object` con `AES256` (punto 2).
3. Prueba de humo CORS del punto 5 en verde.
4. Tras una carga terminada (con u2-06): el prefijo del run sin versiones
   (`aws s3api list-object-versions --bucket <bucket> --prefix imports/<org>/<store>/<public_id>/`
   → sin `Versions` ni `DeleteMarkers`).
5. En base de datos (solo lectura):
   `SELECT count(*) FROM import_sources WHERE storage_status = 'stored' AND created_at < now() - interval '72 hours';` → 0 o bajando (con u2-06).
