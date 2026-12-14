# RUNBOOK · No retención de la IA del Importador (`import_document_extract`)

Dueña: u4-02 (plan `odd/tasks/importador-universal.md`, §3.4 regla 10, §7.2 «App y esquema de E3», §8.2; D14, K22).

## Qué garantiza el código

| Pieza | Comportamiento |
|---|---|
| Cada lectura L (`GenericDocumentExtractor`) | Llama a `AiExtractionService.extractWithUsage` con `planGate: 'state_only'` y `providerPreferences: { data_collection: 'deny' }` (`IMPORT_DOCUMENT_EXTRACT_PROVIDER_PREFERENCES`). El proveedor OpenRouter lo serializa como `provider` en el cuerpo de `chat()`; con otro proveedor se descarta (u1-02). |
| Superadmin › IA › Aplicaciones | Guardar `import_document_extract` con `config_id` o `fallback_config_id` que no sea OpenRouter → 422 `AI_APP_RETENTION_PROVIDER_REQUIRED`. Las demás apps no cambian. |
| Superadmin › IA › Configuraciones | Cambiar `provider`/`base_url`/`sdk_type` de una configuración ligada (principal o respaldo) a `import_document_extract` a algo que no sea OpenRouter → el mismo 422. |
| Qué cuenta como OpenRouter | `isRetentionOpenRouterConfig`: `base_url` https cuyo host es `openrouter.ai` o un subdominio **y** `sdk_type = openai_compatible` (el proveedor Anthropic-compatible no serializa `provider.data_collection`). El nombre del proveedor no basta: «OpenRouter» sin `base_url` va al host por defecto del SDK (api.openai.com) y `https://openrouter.ai.ejemplo.com` es otro host; ambos → 422. La semilla usa la misma regla. |
| Semilla (`prisma/seeds/import-ai.application.ts`) | La app nace **inactiva**, `rate_limit: null` (la clave del motor es global por app) y se liga sola, si existe, a la primera configuración **activa de OpenRouter** (`openai_compatible`) con `settings.supports_vision = true`. Nunca pisa una configuración elegida por un operador ni activa la app. |
| Rechazo por política | Si OpenRouter no tiene endpoint del modelo que acepte `data_collection: 'deny'`, la respuesta de error se clasifica como **configuración**: la fuente queda `failed` (`ai_config_error`) con la alerta de plataforma `import_ai_config_error`; no cuenta para el cortacircuitos ni es `provider_error`. Cualquier otra excepción que no sea un fallo conocido de IA también deja la fuente `failed` con la misma alerta `import_ai_config_error` (fila por defecto del ODD, §7.2), pero con `details.cause = 'unexpected'`, severidad `warning` y solo el nombre de la clase del error; filtra por `cause` para separar un error de programación de uno de configuración. Patrón actual: `/no endpoints? found|data[ _-]?policy|data_collection|zero[ -]data[ -]retention|\bzdr\b/i` sobre el error del proveedor. |

## Prueba en staging (antes de abrir E1 y cada vez que cambie el modelo)

Requiere autorización explícita para operar en staging (destino, operación y credencial). Nada de esto se corre contra producción.

1. En Superadmin › IA › Configuraciones, verificar que existe una configuración **OpenRouter** activa con un modelo de visión (`settings.supports_vision = true`) y, si la API lo admite, `settings.supports_json_schema = true`.
2. En Superadmin › IA › Aplicaciones, `import_document_extract` debe estar ligada a esa configuración (la semilla lo hace si existía al desplegar). Intentar guardarla con una configuración no OpenRouter → debe responder 422 con el texto «Esta app solo puede usar OpenRouter: es la única configuración que pide no retener las imágenes».
3. Activar la app **solo en staging** y leer un PDF escaneado de prueba (sin datos reales) desde el importador (`POST store/imports/:public_id/ai-read`).
4. En `ai_engine_logs` de esa lectura comprobar: `variables`/`input_preview` solo con `{ run_public_id, batch_index, page_range }`; `validation_error` (si lo hay) sin valores de la página.
5. **`data_collection: 'deny'`**: la lectura responde (lote `saved` en `import_sources.ai_batches`). Si responde con error de política, anotar el texto exacto del error aquí y ajustar el patrón de `DATA_POLICY_ERROR` (`generic-document.extractor.ts`).
   - **Rechazo forzado:** con un modelo sin endpoints que acepten `data_collection: 'deny'` (o, con `curl`, `provider: { data_collection: 'deny', only: ['<proveedor que retiene>'] }`), comprobar que la fuente queda `failed` con `ai_config_error` y llega la alerta `import_ai_config_error`, **no** `failed_ai`/`provider_error` ni `import_ai_provider_down`. Si llega `provider_down`, el patrón no reconoció el texto: ajustarlo antes de activar la app.
6. **`zdr: true`**: repetir la llamada con `provider: { data_collection: 'deny', zdr: true }` (p. ej. con `curl` directo a OpenRouter usando la clave de staging). 
   - Si hay endpoints: cambiar `IMPORT_DOCUMENT_EXTRACT_PROVIDER_PREFERENCES` a `{ data_collection: 'deny', zdr: true }` y la nota de §3.4 regla 10 puede decir «sin retención».
   - Si no hay: se queda solo `data_collection: 'deny'` y la nota prudente («le pedimos no guardarla»).

## Registro de pruebas

| Fecha | Entorno | Modelo (config) | `data_collection: 'deny'` | `zdr: true` | Error de política observado | Quién |
|---|---|---|---|---|---|---|
| _pendiente_ | staging | — | — | — | — | — |

> Estado al cerrar u4-02 (2026-12-14): la prueba en staging **no se ha corrido** (sin autorización de acceso remoto en la unidad). El código envía solo `data_collection: 'deny'` y la nota debe quedarse en el literal prudente hasta llenar esta tabla. **Condición de cierre de E1:** `import_document_extract` no se activa en ningún entorno con datos reales hasta que esta tabla tenga una fila con el rechazo de política observado.

## Si la app existía antes de u4-02

La semilla no reescribe prompts editados (regla de `ai-engine-apps.seed.ts`). Excepción única: si la fila sigue **inactiva** y su `system_prompt` es exactamente el de la F0 (`IMPORT_DOCUMENT_EXTRACT_F0_PROMPT`, forma `{ tables: [{ locator, headers, rows, confidence }] }`), `linkImportDocumentExtractVisionConfig` la lleva al prompt y la descripción actuales en el siguiente deploy. Si alguien ya editó el prompt, restablecer a mano en el panel el `system_prompt` de `IMPORT_DOCUMENT_EXTRACT_APPLICATION`. En cualquier caso, dejar `rate_limit` vacío.
