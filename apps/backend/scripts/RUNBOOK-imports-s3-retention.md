# Runbook: archivos S3 del Importador Universal (ingesta, cifrado y retención)

ODD `importador-universal` §3.1 etapa 0, §11.2, §11.3 y §18.2 (unidades u1-03,
u2-06 y u6-01; decisiones D6, D15 y D21, que reemplaza a D5: el original se
conserva en `imports-archive/`; lo que se borra es la copia de trabajo de
`imports/`).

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
| Descarga | **No hay presign GET del original**: lo lee y lo envía el backend (§18.2) |

### Original conservado (D21, u6-01, `imports-archive/`)

| Tema | Comportamiento |
|---|---|
| Clave | `imports-archive/<org>/<store>/<public_id>/<source_id>`, siempre la misma para una fuente. Fuera de `imports/`: la regla de 4 días nunca lo alcanza |
| Cuándo se copia | Al pulsar «Importar» (o «Guardar archivo»), **antes** de pasar `ready → queued`: `CopyObject` con `AES256`, y luego se relee (tamaño, cifrado y sha256). Si algo falla: 503, no se carga nada, el run sigue en `ready` y sale la alerta crítica `IMPORT_SOURCE_ARCHIVE_FAILED` **al primer fallo** |
| Doble clic y reintento | Un candado en Redis (`import:archive:<public_id>`, 10 min) deja una sola copia en curso; el reintento reutiliza la copia que encuentra verificada |
| Estado | `import_sources.archive_key` (se escribe antes de copiar), `archive_version_id` y `archived_at` (solo tras verificar); `archive_deleted_at`/`archive_deleted_by` si lo eliminó el dueño |
| Quién la conserva | `completed`, `partial`, los revertidos y `failed` por `apply_nothing_applied`. Sin purga por antigüedad |
| Quién no | `cancelled`, `expired` y `failed` del análisis: `ImportSourceArchiveReleaseService` borra todas las versiones al terminar el run y, como red, en el barrido horario. Si sigue fallando 5 h después, alerta `IMPORT_SOURCE_ARCHIVE_DELETE_FAILED` |
| Hijo de «Corregir ahora» (antes «Reintentar filas con error») | No copia: hereda la clave del padre y nunca la borra. Confirmar comprueba que siga ahí |
| «Dividir» | Una copia por grupo; se borra cuando ninguna parte se cargó ni puede cargarse |
| Descargar | `GET store/imports/:public_id/sources/:source_id/original` (`store:imports:archive:read`). El backend lee el objeto, comprueba el sha256 y lo envía como adjunto; sin URL firmada. Si el archivo tiene empleados o nómina exige además `store:payroll:employees:read` o `store:payroll:runs:read`. Auditoría: `import.original_downloaded` |
| Eliminar | `DELETE` en la misma ruta (`store:imports:archive:delete`, cuerpo `{ "typed_confirmation": "ELIMINAR" }`). Borra todas las versiones y marca todas las fuentes de la tienda con esa clave. No se recupera. Auditoría: `import.original_deleted` |
| Excel del archivo histórico (u6-04) | `POST store/imports/archive/:archive_id/export` deja una copia en `imports/<org>/<store>/archive-exports/<export_id>.xlsx` (AES256, mismos permisos IAM de `imports/*`). Se puede descargar 24 h; la borra la regla de 4 días del punto 4. No es un original: se vuelve a armar cuando se pida |
| Adjuntos del archivo histórico (u6-14) | PDF e imágenes que la persona sube en un ZIP: `imports-archive/<org>/<store>/<public_id>/attachments/<archive_id>/<uuid>` (AES256). La fila (`import_archive_attachments`) se escribe antes que el objeto: nada queda en S3 sin una fila que lo nombre. El ZIP llega por PUT prefirmado a `imports/<org>/<store>/archive-attachments/<upload_id>.zip` y se borra con sus versiones al terminar de revisarlo o si otro cambio tenía el turno (409: hay que subirlo de nuevo); el que nadie terminó lo borra la regla de 4 días del punto 4 |
| Eliminar un conjunto (u6-14) | `DELETE store/imports/archive/:archive_id` (`store:imports:archive:delete`, `ELIMINAR`). Borra con todas sus versiones `…/tables/<source_id>/<table_key>/`, sus adjuntos y los Excel ya armados de la tienda (`archive-exports/`), y después su índice. El original solo se va si se pide (`with_original`). La fuente queda con `archive_rows_deleted_at` (su original puede tener a quien pida su borrado: se avisa en `unseen.unread`) y, si era su último conjunto, con `archive_tables_deleted_at`: no se vuelve a armar. Auditoría: `import.archive_set_deleted` |
| Borrar a una persona (u6-14) | `POST store/imports/archive/erasure/preview` y `…/erasure` (mismo permiso; el documento va solo en el cuerpo). Busca por el índice y dentro de cada trozo, vacía sus filas en la base y, **solo con esa transacción confirmada**, borra el original que la contiene (`import_sources.archive_erase_requested_at` marca que falta), reescribe los trozos y **borra sus versiones no actuales en ese momento**, sin esperar la regla del punto 4a. También sus adjuntos, estén en el conjunto que estén de la misma importación, y todos los Excel armados de la tienda. Una fila se vacía solo si la persona es su tercero (cliente; proveedor o empleado si no hay cliente); si vendió, entregó o firmó, solo se quita su dato. En la duda (un documento suelto después de quien atendió, en una nota o en un correo, el mismo número de factura en otra fecha o con otro prefijo) la fila queda, como máximo sin su documento, y se avisa (`doubtful`): se confirma por nombre (`names`) o, si la fila no trae ninguno, por conjunto (`sets`). No se toca y se avisa: el mismo número como comprobante o código (`same_figure`) y los adjuntos de un número que es también de otro o de otra importación (`kept`). Si la importación no tiene `archive_status = complete`, sus filas y su original no se tocan y la respuesta lo dice (`blocked`); los adjuntos de la persona sí se borran. Si solo hay adjuntos suyos, el original queda. Si S3 falla a la mitad: 503; la vista previa lo dice (`unfinished`, por la marca `import_archives.erase_started_at`; una versión no actual sola no cuenta) y repetir la solicitud termina lo que faltó. Auditoría: `import.archive_person_searched` y `import.archive_person_erased`, sin el documento; esta se escribe apenas se confirma la transacción, antes de S3. **No** alcanza la copia de trabajo de la revisión (`import_staging_rows` e `import_tables.column_map`), que la retención de datos personales borra a los 7 días, ni una importación sin confirmar (`unseen.reviewing`: al confirmarla sus datos se guardan otra vez, y hay que repetir la solicitud), ni las copias de seguridad de la base ni lo ya cargado en los módulos. **Tampoco** la auditoría anterior: si el archivo se llamaba como la persona («Laura 52123456.csv»), el nombre se cambia en `import_sources`, pero los eventos previos de `audit_logs` guardan `files[].file_name` tal como era. La auditoría no se edita: si la solicitud lo exige, decide el responsable de datos |
| Borrar la tienda | `StoresService.remove` (tienda y superadmin) borra las tablas `import_*` en la misma transacción que la tienda (`cleanup/import-store-purge.ts`; toda tabla `import_*` nueva se suma ahí). Después del commit borra `imports-archive/<org>/<store>/` e `imports/<org>/<store>/` con todas sus versiones. Si S3 falla, la tienda ya no existe y no hay reintento automático: la alerta crítica `IMPORT_STORE_FILES_DELETE_FAILED` trae el prefijo que hay que borrar a mano. Si el proceso muere justo entre el commit y S3 no sale alerta: esos prefijos los encuentra la revisión 8 del punto 7. Una tienda que nunca importó no consulta S3. Desactivarla no borra nada |
| Alertas | `IMPORT_SOURCE_ARCHIVE_UNREADABLE`: falta o cambió un original guardado (S3, política del punto 1b o una regla de ciclo de vida que lo expiró, punto 4a) |

### Borrado de la copia de trabajo (u2-06, `src/domains/store/imports/cleanup/`)

| Tema | Comportamiento |
|---|---|
| Cuándo | El run **sale de `applying`** a `completed`, `partial` o `failed` (carga), o termina en `cancelled`, `expired` o `failed` del análisis (§11.3). `applying → ready` **no** dispara. Además, a las **72 h** del alta (`IMPORT_ORIGINAL_MAX_AGE_HOURS`) se borra en cualquier estado, `queued`/`applying` incluidos (`delete_reason = 'max_age'`): la carga y la reanudación leen el staging, no el archivo |
| Quién | `ImportSourceDisposalService`: escucha `import.run.finished` en el mismo proceso que movió el run (API o worker) y, como red durable, el barrido horario `ImportCleanupCron` (solo worker) deduce lo pendiente del estado del run: un evento perdido o una caída entre el cambio de estado y el borrado nunca dejan un archivo |
| Qué | **Todo** el prefijo `imports/<org>/<store>/<public_id>/`: original, copia del adjunto de Vex y `pages/` (miniaturas y texto, u4-02). Se listan **todas** las versiones y marcadores con `S3Service.listObjectVersions` y se borra cada uno con `S3Service.deleteFile(key, versionId)`; un `DeleteObject` sin versión solo dejaría un marcador |
| Estado | `import_sources.storage_status`: `stored` → `delete_pending` → `deleted` (`deleted_at`, `s3_key = NULL`, `delete_reason` ∈ `load_finished`, `cancelled`, `expired`, `analysis_failed`, `max_age`, `lifecycle_rule`); `delete_attempts` conserva los fallos del original. Quedan `sha256`, nombre enmascarado, tamaño y tipo. Cada borrado registra `import.source_deleted` en `audit_logs` con `public_id`, `origin` y `files` (nombre enmascarado y `sha256`, §9.3; `entry_point` aún no se guarda en el run, §11.5) |
| Fallos | S3 caído → `delete_failed` y `delete_attempts + 1`; el barrido reintenta con backoff (1, 2, 4, 8 y luego 12 h). Al **5.º** fallo se abre **una** alerta de plataforma crítica (`IMPORT_SOURCE_DELETE_FAILED`, grupo `import-source-delete-failed`) |
| «Dividir en 2» | Los hermanos comparten el objeto (vive bajo el `public_id` de la parte 1). Con los runs del grupo bloqueados (`FOR UPDATE` por `split_group_id`, en orden de id), mientras quede un hermano vivo no se toca nada; cuando sale el último, todas las fuentes del grupo pasan a `deleted`. El tope de 72 h no espera a nadie |
| Adjunto del chat de Vex (SP22) | Solo al salir de `applying`: `VexiAttachmentsService.deleteImportedAttachment` borra la fila (`deleteMany` condicional con tienda, organización y los tres campos de vínculo en `NULL`), todas las versiones del objeto y su `derived_text_key`. Si ya es soporte de un registro (gasto, OC…) se conserva (`chat_attachment_kept = 'linked'`). Al cancelar o vencer se borra solo la copia de `imports/`. Si S3 falla tras borrar la fila (o el listado de versiones no termina), las claves quedan en `import_sources.chat_attachment_s3_keys` (`{ keys, attempts, failed_at }`) y el barrido las reintenta con **su propio contador** (`attempts`, el primer fallo tras el commit ya cuenta) y el mismo backoff y alerta que el original (solo claves de `ai-attachments/` de esa misma tienda; una clave fuera de ese patrón nunca se borra ni se da por purgada: el intento cuenta como fallo y termina en la alerta, para revisarla a mano). Esos reintentos no tocan `delete_attempts` ni `updated_at` (el reloj del backoff del original). Un adjunto **ligado** se marca `linked` y registra `import.source_deleted` (`scope: 'imports_copy'`) solo cuando la copia de `imports/` ya se borró; mientras un hermano de «Dividir» sigue vivo o el borrado de la copia falla, no se decide nada (el adjunto se conserva igual). Con «Dividir», el adjunto sin vínculo también espera a que salga el último hermano; las fuentes de todos los hermanos quedan `chat_attachment_kept = 'deleted'`. Si el run se reanuda (`partial → queued`) mientras se decide, no se decide nada y se espera a su siguiente salida. Una decisión que falla 5 veces seguidas abre la alerta `IMPORT_SOURCE_DELETE_FAILED` con `what = 'chat_decision'` (contador en memoria del worker); además, si la carga terminó hace 24 h o más, cada fallo la abre (sobrevive a un reinicio; la plataforma agrupa por `groupKey`). `chat_attachment_kept`: `NULL` = sin decidir o conservado por no haber carga (cancelado, vencido, análisis fallido), `deleted`, `linked`, `missing` (el adjunto ya no existía) |
| Tenencia | Sin contexto de petición (el worker comparte proceso con `ai-scan`): cliente sin scope con `store_id`/`organization_id` explícitos en cada sentencia; `runIsolated` con la tienda, la organización y el usuario del run solo al llamar al servicio del adjunto. Un prefijo solo se arma desde la fila del run |
| Lo que queda a la regla del punto 4 | La app solo borra bajo los prefijos de los runs del borrado. Quedan para la regla de 4 días: una `s3_key` que apunte fuera de ellos (anomalía; se avisa en el log con `point outside their runs' prefix`; la fila queda `deleted` con `delete_reason = 'lifecycle_rule'`, **conserva** `s3_key` y la auditoría lleva `left_to_lifecycle: true`; no se vuelve a tomar). Una `s3_key` que ni siquiera está bajo `imports/` no tiene esa regla: no se marca `deleted`, queda `delete_failed` con su clave, se reintenta con backoff y alerta al 5.º intento para revisarla a mano. También quedan a la regla los objetos que lleguen **después** de la purga (un PUT prefirmado tardío de una fuente `pending_upload` cancelada, o `pages/` que el análisis escriba tras una cancelación) y las versiones de una clave de adjunto con más de 5000 versiones hasta la pasada siguiente |

El mismo barrido borra por antigüedad (`LEGACY_TEMP_RETENTION_DAYS`, 7 días) los
temporales heredados (`LEGACY_TEMP_PREFIXES`: `ai-scans/`, `tmp/bulk-*/`).

Logs del barrido (en `vendix_backend_worker`):

```
Import retention: expired=… closed=… purged=… staging_rows=… undo_cleared=… files_deleted=… files_failed=… chat_attachments=… copies_released=… copies_failed=…
Import retention step "<paso>" failed: …
Import original not deleted (store …, runs …): …
Chat attachment objects of source … not deleted: …
Kept copy … of import run … not deleted (the sweep retries): …
Import run … not confirmed, its files could not be kept: …        (vendix_backend)
Import sources … (store …) point outside their runs' prefix under imports/; left to the S3 lifecycle rule
```

## 1. Permisos IAM del rol del backend

> **Prerrequisito de despliegue de u2-06, antes de activar el borrado.** El
> borrado por `VersionId` exige `s3:ListBucketVersions` y
> `s3:DeleteObjectVersion` también en buckets **sin** versionado. Sin ellos
> todo borrado falla: en `imports/` la regla de 4 días (punto 4) es la red,
> pero `ai-attachments/` **no** tiene regla de ciclo de vida: la fila del
> adjunto ya se borró y sus objetos esperan en
> `import_sources.chat_attachment_s3_keys` (con alerta al 5.º intento).
> Es recuperable (el barrido los borra en cuanto el permiso exista), pero
> aplica este punto antes de desplegar la unidad y menciónalo en el PR.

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
| `s3:ListBucketVersions` (nuevo) | `arn:aws:s3:::<bucket>` con `s3:prefix` = `organizations/*/stores/*/ai-attachments/*` | Versiones del adjunto del chat que se borra tras importar (u2-06, SP22) |
| `s3:DeleteObjectVersion` (nuevo) | `arn:aws:s3:::<bucket>/organizations/*/stores/*/ai-attachments/*` | Borrar cada versión del adjunto del chat y de su texto derivado (`derived/`) |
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
    "Condition": { "StringLike": { "s3:prefix": ["imports/*", "organizations/*/stores/*/ai-attachments/*"] } }
  },
  {
    "Sid": "ChatAttachmentPurgeVersions",
    "Effect": "Allow",
    "Action": ["s3:DeleteObject", "s3:DeleteObjectVersion"],
    "Resource": "arn:aws:s3:::<bucket>/organizations/*/stores/*/ai-attachments/*"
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

Rollback: quitar las cuatro declaraciones (la app vuelve a fallar solo en lo que
las necesita: verificación por versión y purga de versiones; los borrados fallidos
quedan `delete_failed` y abren la alerta al 5.º intento).

> El prefijo de adjuntos del chat es el de `S3PathHelper.buildStorePath`
> (`organizations/<slug-org>/stores/<slug-tienda>/ai-attachments/…`). Confirmar
> el patrón real con `aws s3api list-objects-v2 --bucket <bucket> --prefix organizations/ --max-items 5`
> (solo lectura) antes de aplicar la política.

### 1b. Permisos sobre `imports-archive/*` (u6-01)

> **Prerrequisito para publicar B1 en `main` (§18.4).** Sin esta política nadie
> puede confirmar una importación: la copia falla, el run sigue en `ready` y
> cada intento abre la alerta crítica.

| Acción | Recurso | Para qué |
|---|---|---|
| `s3:PutObject` (**con condición AES256**) | `arn:aws:s3:::<bucket>/imports-archive/*` | Destino de la copia al confirmar |
| `s3:GetObject`, `s3:GetObjectVersion` | `arn:aws:s3:::<bucket>/imports-archive/*` | Verificar la copia y descargar el original |
| `s3:DeleteObject`, `s3:DeleteObjectVersion` | `arn:aws:s3:::<bucket>/imports-archive/*` | Borrar todas las versiones (cancelar, eliminar, borrar la tienda) |
| `s3:ListBucketVersions` | `arn:aws:s3:::<bucket>` con `s3:prefix` = `imports-archive/*` | Listar las versiones que se borran |
| `s3:ListBucket` | `arn:aws:s3:::<bucket>` con `s3:prefix` = `imports-archive/*` | Que un objeto ausente responda 404; sin él S3 responde 403 y la primera copia falla |

Añadir a la política del rol (no reemplazarla):

```json
[
  {
    "Sid": "ImportsArchivePutEncryptedOnly",
    "Effect": "Allow",
    "Action": "s3:PutObject",
    "Resource": "arn:aws:s3:::<bucket>/imports-archive/*",
    "Condition": { "StringEquals": { "s3:x-amz-server-side-encryption": "AES256" } }
  },
  {
    "Sid": "ImportsArchiveReadAndPurgeVersions",
    "Effect": "Allow",
    "Action": ["s3:GetObject", "s3:GetObjectVersion", "s3:DeleteObject", "s3:DeleteObjectVersion"],
    "Resource": "arn:aws:s3:::<bucket>/imports-archive/*"
  },
  {
    "Sid": "ImportsArchiveList",
    "Effect": "Allow",
    "Action": ["s3:ListBucket", "s3:ListBucketVersions"],
    "Resource": "arn:aws:s3:::<bucket>",
    "Condition": { "StringLike": { "s3:prefix": "imports-archive/*" } }
  }
]
```

La copia lee su origen en `imports/*` con el `s3:GetObject` del punto 1.

Verificación (solo lectura): la misma simulación del punto 1 con
`--resource-arns "arn:aws:s3:::<bucket>/imports-archive/x"`. Rollback: quitar las
tres declaraciones (deja de poderse confirmar importaciones).

Además, **antes de publicar**, con las credenciales del backend y una clave que no exista:

```bash
aws s3api head-object --bucket <bucket> --key imports-archive/no-existe   # esperado: 404
aws s3api head-object --bucket <bucket> --key imports/no-existe           # esperado: 404
```

El segundo cubre los archivos de más de 5 MB que no terminaron de subir: con 403 el
análisis lo toma como una caída de S3 y falla toda la importación, no solo ese archivo.

Un `HeadObject` no lleva `s3:prefix`, así que la condición de `ImportsArchiveList`
podría no cumplirse y responder 403 (sin comprobar en AWS). Con 403 ninguna
importación se puede confirmar: conceder `s3:ListBucket` sobre el bucket sin esa
condición, solo con aprobación, y repetir el comando.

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

### 4a. `imports-archive/`: solo versiones no actuales

El original se conserva mientras exista la tienda: **ninguna** regla puede tener
`Expiration` en días sobre `imports-archive/`. Lo único que caduca son las
versiones no actuales (una copia rehecha), a 1 día. La regla
`imports-retention-safety-net` no lo alcanza: su filtro es `imports/`, con la
barra. Se agrega en el mismo `lifecycle-new.json`:

```json
{ "ID": "imports-archive-noncurrent", "Filter": { "Prefix": "imports-archive/" }, "Status": "Enabled",
  "Expiration": { "ExpiredObjectDeleteMarker": true },
  "NoncurrentVersionExpiration": { "NoncurrentDays": 1 },
  "AbortIncompleteMultipartUpload": { "DaysAfterInitiation": 1 } }
```

Comprobar además que ninguna regla existente sin prefijo (o con `imports`, sin
barra) expire objetos:

```bash
aws s3api get-bucket-lifecycle-configuration --bucket <bucket> \
  --query "Rules[?Expiration.Days].[ID,Filter,Expiration.Days]"
```

### 4b. Temporales heredados: `tmp/bulk-*/` y `ai-scans/`

Los escriben las cargas viejas y los escáneres de IA sin borrado propio. La app
los borra a los 7 días (`sweepLegacyTemp`); la red es una regla por prefijo a
**8 días**, con versiones no actuales a 1 día. Se agregan en el **mismo**
`lifecycle-new.json` del paso 2 (una sola escritura, mismo respaldo):

```json
{ "ID": "legacy-ai-scans-safety-net", "Filter": { "Prefix": "ai-scans/" }, "Status": "Enabled",
  "Expiration": { "Days": 8 }, "NoncurrentVersionExpiration": { "NoncurrentDays": 1 } },
{ "ID": "legacy-tmp-bulk-employees", "Filter": { "Prefix": "tmp/bulk-employees/" }, "Status": "Enabled",
  "Expiration": { "Days": 8 }, "NoncurrentVersionExpiration": { "NoncurrentDays": 1 } },
{ "ID": "legacy-tmp-bulk-products", "Filter": { "Prefix": "tmp/bulk-products/" }, "Status": "Enabled",
  "Expiration": { "Days": 8 }, "NoncurrentVersionExpiration": { "NoncurrentDays": 1 } },
{ "ID": "legacy-tmp-bulk-adjustments", "Filter": { "Prefix": "tmp/bulk-adjustments/" }, "Status": "Enabled",
  "Expiration": { "Days": 8 }, "NoncurrentVersionExpiration": { "NoncurrentDays": 1 } },
{ "ID": "legacy-tmp-bulk-images", "Filter": { "Prefix": "tmp/bulk-images/" }, "Status": "Enabled",
  "Expiration": { "Days": 8 }, "NoncurrentVersionExpiration": { "NoncurrentDays": 1 } },
{ "ID": "legacy-tmp-bulk-customers", "Filter": { "Prefix": "tmp/bulk-customers/" }, "Status": "Enabled",
  "Expiration": { "Days": 8 }, "NoncurrentVersionExpiration": { "NoncurrentDays": 1 } }
```

La lista debe coincidir con `LEGACY_TEMP_PREFIXES`
(`src/domains/store/imports/cleanup/import-cleanup.constants.ts`); si se agrega un
prefijo allí, se agrega su regla aquí.

Verificación: `aws s3api get-bucket-lifecycle-configuration --bucket <bucket> --query "Rules[].ID"`
lista `imports-retention-safety-net`, `imports-archive-noncurrent` y las seis `legacy-*`.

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
   `SELECT count(*) FROM import_sources WHERE storage_status <> 'deleted' AND created_at < now() - interval '73 hours';` → 0 (o solo `delete_failed` con su alerta).
6. Fallos de borrado (solo lectura):
   `SELECT storage_status, max(delete_attempts), count(*) FROM import_sources WHERE storage_status IN ('delete_pending','delete_failed') GROUP BY 1;`
   y `SELECT count(*), max((chat_attachment_s3_keys->>'attempts')::int) FROM import_sources WHERE chat_attachment_s3_keys IS NOT NULL;` → 0 o bajando.
   Un `delete_failed` con 5+ intentos tiene su alerta `IMPORT_SOURCE_DELETE_FAILED` en Superadmin: revisar
   los permisos del punto 1 (`AccessDenied` en `ListBucketVersions`/`DeleteObjectVersion` es la causa típica).
7. **Prueba de humo de `imports-archive/` (u6-01; prerrequisito para publicar en `main`, §18.4)**, con una
   importación pequeña de una tienda de prueba:
   1. Confirmarla. `aws s3api head-object --bucket <bucket> --key imports-archive/<org>/<store>/<public_id>/<source_id>`
      → `AES256` y el tamaño del archivo.
   2. Al terminar, descargarla y comparar: `shasum -a 256` del archivo subido y del descargado → iguales.
   3. Confirmar otra y cancelarla en cola:
      `aws s3api list-object-versions --bucket <bucket> --prefix imports-archive/<org>/<store>/<public_id>/`
      → sin `Versions` ni `DeleteMarkers`.
   4. Eliminar el original de la primera (escribir ELIMINAR) → su clave ya no sale en ese listado y la descarga responde 404. Sus filas guardadas (`tables/`) siguen.
   5. `aws s3api put-object` sin `--server-side-encryption AES256` sobre `imports-archive/x`, con las credenciales
      del backend → `AccessDenied`.
   6. Pasados 5 días, la descarga de una importación conservada sigue respondiendo el mismo archivo (la regla de
      4 días no la alcanza).
   7. Desde O6 (u6-14), con el archivo ya completo: subir un ZIP con un PDF, borrar a una persona de prueba y eliminar
      después el conjunto. Tras lo primero, ninguna clave del run tiene dos versiones; tras lo segundo, no queda nada bajo
      `…/<public_id>/tables/` ni `…/<public_id>/attachments/`, ni bajo `imports/<org>/<store>/archive-exports/`.
8. **Prefijos de tiendas que ya no existen** (u6-01; solo lectura, una vez al mes y tras cada borrado de tienda con
   el backend reiniciándose): listar las tiendas con archivos,
   `aws s3api list-object-versions --bucket <bucket> --prefix imports-archive/ --query '[Versions[].Key, DeleteMarkers[].Key][]' --output text | tr '\t' '\n' | cut -d/ -f2,3 | sort -u`
   (igual con `--prefix imports/`), y compararlas con `SELECT organization_id || '/' || id FROM stores ORDER BY 1;`.
   Un `<org>/<store>` sin fila en `stores` es de una tienda eliminada: borrar a mano ese prefijo con todas sus
   versiones, **solo con aprobación** y tras comprobar dos veces que la tienda no existe.
