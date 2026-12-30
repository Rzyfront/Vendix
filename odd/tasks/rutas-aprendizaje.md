# Rutas de aprendizaje por diapositivas (QUI-1503)

**Historia.** Como mesero de un restaurante, quiero aprender Vendix con presentaciones cortas de mi trabajo, con voz, imágenes y videos, para empezar a atender sin que alguien me tenga que explicar. Como equipo de Vendix en Súper Admin, quiero crear esas rutas, publicarlas cuando estén listas y saber qué opinan y preguntan las tiendas.

## Specs

**Decisión de negocio** (T271 a T273)
- Se crean en Súper Admin y se ven en Ayuda › Rutas de aprendizaje de la tienda. Una tienda no crea, no edita y no ve borradores.
- Primero las rutas de mi industria y mi rol, después las demás de mi industria, y «ver todas».
- Publicar congela una versión. Editar después no cambia lo que ven las tiendas hasta volver a publicar.
- El avance es de cada persona en cada tienda. Entre tiendas solo se comparte alias, texto, estrellas y fecha.
- Comentarios al instante, con filtro; Súper Admin puede ocultarlos. Las respuestas a preguntas las ven todos en la ruta, con alias, y además se le avisa a quien preguntó.
- Súper Admin ve alias, industria, rol, nombre y tienda de quien pregunta. Las tiendas, solo el alias.
- Examen opcional de 3 a 5 preguntas, cada una con explicación corta: hacerlo, saltarlo o fallarlo no cambia el avance. Se guarda el último resultado de cada persona en cada tienda; repetirlo lo reemplaza. Las respuestas correctas no salen hacia la tienda antes de contestar.
- La voz se genera una vez y se guarda. Si cambia el guion, solo esa diapositiva queda desactualizada.

**Partes.** `rutas-base` (esta) → `rutas-editor`, `rutas-ia`, `rutas-visor`, `rutas-comunidad` en paralelo → `rutas-cierre`.

**Archivos críticos**

| Qué | Dónde |
| --- | --- |
| Contrato: tipos, listas, límites y validadores | `libs/shared-types/learning-routes.ts`, con copia idéntica en `apps/backend/src/common/learning-routes/` y `apps/frontend/src/app/shared/learning-routes/` |
| Súper Admin | `apps/backend/src/domains/superadmin/learning-routes/` |
| Tienda, aprendiz, alias, enlaces y promedio | `apps/backend/src/domains/video-library/learning-routes/` |
| Servicios de Angular | `apps/frontend/src/app/shared/learning-routes/` |
| Datos | `prisma/migrations/20270628090000_learning_routes_slides` |

Para cambiar el contrato: edita el de `libs`, cópialo sobre los otros dos y corre `learning-routes.contract.spec.ts`.

### Datos

- **La ruta es una fila de `video_series` con `kind = 'slides'`.** Su `status` se queda en `DRAFT` a propósito: está publicada cuando `published_version_id` tiene valor. Así Vex, el buscador de ayuda y la lista anterior, que leen `status = PUBLISHED`, nunca la confunden con una serie de solo video.
- `learning_route_slides`: el borrador. `key` (UUID) es la identidad de la diapositiva y no cambia nunca: de ella cuelgan voz, avance y preguntas. Quitar una pone `removed_at`; si vuelve, recupera su voz.
- `learning_route_versions`: lo publicado, congelado. Solo se insertan filas. `outline` alcanza para la lista y el avance.
- `learning_learners`: una persona EN una tienda, con alias al azar. **Es la única tabla con `user_id` y `store_id`.** Avance, examen, estrellas, comentarios y preguntas usan `learner_id`. Al borrar la persona o la tienda queda solo el alias.
- `learning_route_progress`, `learning_route_ratings` (una fila por ruta y aprendiz, las dos), `learning_route_comments`, `learning_route_questions`: hacia afuera solo sale `public_id`, nunca `id` ni `learner_id`.
- `learning_route_exam_results`: el último examen completo por ruta y aprendiz, con la versión que contestó, aciertos, total y fecha.
- `learning_route_media`: voces e imágenes generadas, únicas por `(kind, fingerprint)`.
- Ningún `ON DELETE CASCADE`.

### Contratos listos en esta parte

Respuestas `{ success, message, data }`. Los tipos son los del contrato.

**Súper Admin** · `/api/superadmin/learning-routes` · rol `super_admin` · Angular: `LearningRoutesAdminService`

| Método | Ruta | Recibe | Devuelve |
| --- | --- | --- | --- |
| GET | `/` | `page, limit, search, status, industry, role` | `LearningRouteListItem[]` + `meta` |
| POST | `/` | `{ title }` | `LearningRouteDraft` |
| GET | `/:id` | | `LearningRouteDraft` |
| PUT | `/:id/draft` | `LearningRouteDraftInput` | `LearningRouteDraft` |
| POST | `/:id/duplicate` | | `LearningRouteDraft` |
| POST | `/:id/publish` | `{ revision, note? }` | `LearningPublishResult` |
| POST | `/:id/unpublish` | | `LearningRouteDraft` |
| GET | `/:id/versions` | | `LearningRouteVersion[]` |
| POST | `/:id/versions/:version/restore` | `{ revision }` | `LearningRouteDraft` |
| POST | `/upload-image` | archivo `file` | `{ key, url }` |

- Guardar manda **todo** el borrador: ordenar, duplicar y quitar diapositivas es cambiar el arreglo. Al duplicar una, pon una `key` nueva y `copy_audio_from` con la original.
- `revision` es la que se leyó. Si alguien guardó después: 409 `SYS_CONFLICT_001`, sin pisar nada. Usa la `revision` que devuelve cada guardado.
- Publicar con algo pendiente: 422 con `details.issues` (`LearningIssue[]`). `learningPublishIssues` da la misma lista en pantalla antes de tocar «Publicar».
- Una voz desactualizada no se publica: la diapositiva sale sin voz y su llave viene en `silenced_slides`.

**Tienda** · `/api/store/help/learning-routes` · toda persona con sesión en la tienda, como el resto de la ayuda · Angular: `LearningRoutesService`

| Método | Ruta | Recibe | Devuelve |
| --- | --- | --- | --- |
| GET | `/` | | `LearningRouteList` |
| GET | `/:id` | | `LearningRouteView` |
| PUT | `/:id/progress` | `LearningProgressInput` | `LearningProgress` |
| POST | `/:id/exam` | `LearningExamInput` | `LearningExamReply` |

- Cada ruta sale en un solo grupo: `for_you`, `your_industry` u `others`. «Todas» son los tres juntos.
- Ruta sin industrias: sirve para todas. Ruta sin roles: va en `your_industry`. Los roles propios de una tienda cuentan como «sin rol conocido», aunque se llamen igual a uno de Vendix.
- `progress.resume` ya viene ajustado: si la diapositiva guardada no está en la versión publicada, cae en la que ocupa ese lugar. «Empezar desde el principio» es guardar la primera con `seconds: 0`.
- `video: null` significa que el video dejó de estar publicado: se muestra el texto y se sigue.
- Examen: `LearningRouteView.exam` es `LearningExamView`, sin respuesta ni explicación; `null` si no hay. Una pregunta por pantalla: tras cada respuesta, el visor manda **todas las que lleva** con la `version` que está viendo y recibe si acertó y la explicación de cada una. Al mandar la última se guarda el resultado (`result`); repetir es empezar de nuevo con una sola. `exam_result` trae el último, y su `version` puede ser anterior a la publicada.
- Los enlaces firmados duran 24 horas.
- Las series de solo video siguen en `/api/store/help/learning-paths`, con su avance de siempre.

### Contrato de IA (lo implementa `rutas-ia`)

En `/api/superadmin/learning-routes/:id/ai`, con el mismo guard de Súper Admin. Ningún endpoint de tienda.

| Método | Ruta | Recibe | Devuelve |
| --- | --- | --- | --- |
| POST | `/propose` | `LearningAiRequest` | `202 { job_id }` |
| GET | `/propose/:jobId` | | `LearningAiJob` (solo a quien la pidió) |
| POST | `/media` | `LearningMediaRequest[]` | `LearningMediaJob[]` |
| GET | `/media` | | `LearningMediaJob[]` |
| DELETE | `/media/:slideKey/image` | | `null`: la imagen pedida ya no se pone sola (se deshizo la propuesta) |

- Una propuesta no guarda nada. «Aplicar» usa `PUT /:id/draft`, que valida todo otra vez. No existe un camino de la IA a publicar.
- Antes de devolverla: `readLearningContent` en cada diapositiva, `readLearningExam` en el examen y cada video contra los publicados (`LearningRouteMediaService.publishedVideos`).
- Voz: aparta la fila de `learning_route_media` con `kind = 'audio'` y la huella de texto y voz; el índice único frena el doble clic. Al terminar: `LearningRoutesAdminService.attachAudio` con `learningScriptHash` del guion que se leyó. No cambia la `revision`, así que no choca con quien edita. Una voz atrasada no reemplaza a la que ya coincide con el guion: la llamada termina sin error y sin cambios.
- Archivos de voz en `global/learning-routes/audio/`; imágenes en `global/learning-routes/images/`.
- Reproducir nunca genera: el visor solo lee `audio_url`.
- Proponer tarda más que una petición: corre en la cola `learning-routes-ai`, sin tienda en el contexto. Así el motor no revisa planes ni descuenta saldo y registra el consumo como de la plataforma.
- `learning_route_media_requests` guarda lo último que se pidió por diapositiva; un mismo archivo puede llegar a varias. Una imagen solo se pone si la diapositiva sigue con la que tenía al pedirla (`image.replaces`), en el servidor y en pantalla. Si no, el editor la ofrece con «Usar esta imagen».
- Aplicaciones del motor: `learning_route_designer`, `learning_route_image` y `learning_route_voice`, sin modelo fijo.
- Piezas del editor: `LEARNING_AI_PARTS` (`shared/learning-routes/ai/learning-ai-parts.ts`). Se conectan en `learning-routes.routes.ts` con `LEARNING_EDITOR_AI`.

### Contrato de comunidad (lo implementa `rutas-comunidad`)

Tienda, en `/api/store/help/learning-routes/:id`:

| Método | Ruta | Recibe | Devuelve |
| --- | --- | --- | --- |
| GET | `/community` | `cursor?` | `LearningCommunity`; con `cursor` solo trae más comentarios (`questions` vacío) |
| PUT | `/rating` | `{ stars }` de 1 a 5 | `LearningRatingSummary` |
| POST | `/comments` | `{ body }` | `LearningComment` |
| DELETE | `/comments/:publicId` | | |
| POST | `/questions` | `{ body, slide_key? }` | `LearningQuestion` |

Súper Admin, en `/api/superadmin/learning-routes`:

| Método | Ruta | Recibe | Devuelve |
| --- | --- | --- | --- |
| GET | `/questions/summary` | | `LearningCommunitySummary` (contador del menú y filtro por ruta) |
| GET | `/questions` | `status?, route_id?, id?, page?` | `LearningQuestionInboxItem[]` + `meta` |
| POST | `/questions/:publicId/answer` | `{ answer, edit? }` | `LearningQuestionInboxItem`; `edit` corrige sin volver a avisar |
| POST | `/questions/:publicId/draft` | | `LearningAnswerDraft`: la IA propone, no guarda ni envía |
| POST | `/questions/:publicId/hide` y `/show` | | `LearningQuestionInboxItem` |
| GET | `/comments` | `status?, route_id?, page?` | `LearningCommentAdminItem[]` + `meta` |
| GET | `/:id/comments` | `page?` | `LearningCommentAdminItem[]` + `meta` |
| POST | `/comments/:publicId/hide` y `/show` | | |

- `/questions` va en un controlador registrado antes que `/:id`, o Nest lo lee como un id.
- Quién escribe: `LearnerService.session(req.user)` y `LearnerService.ensure(session)`. Nunca del cuerpo.
- `LearningQuestionInboxItem` es solo de Súper Admin: ningún endpoint, aviso ni evento de tienda lo usa.
- Una pregunta guarda `industries` y `roles` de la sesión al enviarse, y el título de la diapositiva.
- Filtro de lo que escriben las tiendas: `community-text.ts`. Límites por persona y tienda: `COMMUNITY_RATE`.
- El aviso de respuesta va sin las copias que la tienda tenga configuradas: dirían a otros quién preguntó.
- La IA recibe la pregunta, la diapositiva, la industria y el rol; nunca el nombre, la tienda ni el alias. Corre sin tienda, para no cobrarle a ninguna.
- El visor monta `<app-learning-community-panel [routeId] [slideKey] [slideTitle] [(tab)] />` (`shared/learning-routes/community/`). La página `/admin/help/learning-routes/:id/community?pregunta=<id>` muestra el mismo panel y es el destino del aviso.
- La bandeja vive en `/super-admin/learning-routes/questions`, declarada antes de `learning-routes/:id`.
- Estados: comentario `visible`, `hidden` (Súper Admin), `deleted` (su autor); pregunta `pending`, `answered`, `hidden`.

## Tasks
- [x] T1 Datos, contrato, servidores de Súper Admin y de tienda, servicios de Angular (`rutas-base`)
- [x] T2 Editor (`rutas-editor`)
- [x] T3 IA (`rutas-ia`)
- [x] T4 Visor (`rutas-visor`)
- [x] T5 Comunidad (`rutas-comunidad`)
- [x] T6 Cierre de punta a punta (`rutas-cierre`)

## Log
- 2026-12-29 · Cierre: las cuatro partes unidas. El panel y los botones de IA quedan en el editor; comentarios y preguntas, en el visor. El recorrido completo («Meseros» con IA simulada, dos tiendas, examen y pregunta respondida) está en `learning-routes-journey.postgres.integration.spec.ts`. Además: la voz pausada por una llamada pausa el visor, escribir un comentario también; la bandeja conserva las respuestas a medias; Vex puede quitar el examen; el filtro deja pasar los números de orden (`POS-`, `EC-`, `ORD`).
- 2026-12-29 · Comunidad, corrección 4: las tres copias del contrato vuelven a ser iguales; el filtro reconoce más documentos, correos y teléfonos, deja pasar montos y números de orden corrientes y frena el nombre de la tienda propia; ocultar con una respuesta a medias pide confirmación.
- 2026-12-29 · Comunidad, corrección 1: el filtro reconoce más enlaces y no toma por plata un número de diez cifras; responder una pregunta oculta ya no la publica; las respondidas se ven todas, sin tope.
- 2026-12-29 · Comunidad: calificaciones, comentarios, preguntas, bandeja de Súper Admin, avisos y borrador con IA. Para el cierre: enlazar el panel desde el visor y la página de comunidad desde la ruta.
- 2026-12-29 · Visor: `/admin/help/learning-routes` (lista), `/:id` (ruta) y `/videos/:id` (series anteriores, mismo visor). El espacio lateral lo llena `rutas-comunidad` registrando `LEARNING_VIEWER_PANEL` en los `providers` de la ruta `help/learning-routes`; recibe `routeId`, `slideKey` y `slideTitle`, y sin proveedor no se ve. `saveProgress` acepta `leaving` para terminar de guardar al cerrar la página.
- 2026-12-29 · IA, corrección 2: «Deshacer» también frena la imagen que se reintentó; si el cambio deja la diapositiva sin imagen, no se crea ni se paga; cambiar solo la imagen no vuelve a pedir la voz.
- 2026-12-29 · IA, corrección 1: la imagen de Vex no reemplaza la que puso la persona ni llega después de «Deshacer»; un corte de red o de almacenamiento no vuelve a pagar; la propuesta dice qué quita y muestra el examen.
- 2026-12-29 · IA: propuesta de ruta o diapositiva con examen, voces e imágenes en segundo plano, panel «Con IA» y botones listos para el editor. Migración `20270628110000_learning_routes_ai`.
- 2026-12-29 · Editor, corrección 1: la vista previa reproduce por tramos (voz o lectura, y después cada video), como el visor, y usa su misma pieza `store/help/learning-routes/components/learning-video.component.ts`. `rutas-visor` trae ese archivo con `PlayerCue` importado de su store: al juntar las ramas queda la versión de `rutas-visor`.
- 2026-12-29 · Editor listo en `super-admin/learning-routes`. Espacio para IA: `rutas-ia` entrega tres componentes sin entradas (`panel`, `voiceActions`, `imageActions`) con `LEARNING_EDITOR_AI`, registrados en `learning-routes.routes.ts`, y habla con el editor por `inject(LearningEditorContext)` (`shared/learning-routes/learning-editor-ai.ts`). Antes de generar voz llama `flush()`; al terminar, `refreshMedia()`. Sin proveedor no se ve nada de IA.
- 2026-12-29 · Corrección 1: examen sin respuestas hacia la tienda, con calificación en el servidor y resultado guardado; tiempo con videos en bloque; borrado de videos en uso; voz atrasada; estado del comentario para Súper Admin.
- 2026-12-29 · Base lista. La migración corrió dos veces seguidas en un Postgres 15 desechable, con una serie anterior adentro que quedó igual, y el resultado coincide con el esquema de Prisma.
