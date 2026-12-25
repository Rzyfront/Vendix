# Conectar una inteligencia artificial externa a la tienda (QUI-1385)

## Specs

**Historia.** Como dueño o empleado con permiso, quiero conectar mi programa de inteligencia artificial (Claude y otros) a mi tienda, para preguntarle por el negocio sin abrir cada pantalla.

**Decisión de negocio.**

- Una llave por persona y tienda, con los permisos que la persona tiene en cada momento, vencimiento y botón para desconectar.
- El dueño ve y desconecta las de todos; los demás, las suyas.
- Por entregas: consultar; crear y editar con confirmación; dinero, facturas, nómina y borrados con segunda aprobación en Vendix. Más adelante, también iniciando sesión, para los programas que no aceptan llave.
- Contraseñas, usuarios, roles, permisos y credenciales nunca salen.
- Nace apagado por tienda y todo queda registrado.
- Conectan dueño y administradores; el dueño puede dar el permiso a otros. Los datos personales van ocultos salvo que se active al crear la llave. Se ofrece en todos los planes pagos.

### Historias

#### H1 · Conectar Claude con una llave (mcp-1 y mcp-2)

**Como** dueño, **quiero** conectar mi tienda a Claude **para** preguntarle por mi negocio.

1. Entro a **Configuración › Conectores › Inteligencia artificial (MCP)** y la enciendo para mi tienda.
2. Toco **Conectar**, escribo «Claude de Laura», dejo **Solo consultar** y 90 días.
3. Veo la llave una sola vez y toco **Copiar**.
4. Abro la guía de **Claude**, copio la dirección y sigo los pasos.
5. En Claude pregunto «¿cuánto vendí hoy?».

**Se acepta si:** la cifra es igual a la del reporte de ventas; al volver a la pantalla la llave ya no se puede ver.

#### H2 · Un empleado con menos permisos (mcp-1)

**Como** cajero con permiso de conexión, **quiero** usar mi propia llave **para** consultar lo que ya puedo ver.

1. Creo mi llave y conecto mi programa.
2. Pregunto por el inventario y me responde.
3. Pregunto por la nómina y me dice que no tengo permiso.
4. El dueño me quita un permiso; la siguiente pregunta sobre eso ya no responde.

**Se acepta si:** nunca veo algo que no vea en Vendix, ni datos de otra tienda, aunque allá sea dueño.

#### H3 · Ver y desconectar (mcp-2)

**Como** dueño, **quiero** ver qué está conectado **para** cortar lo que no reconozco.

1. En la sección veo cada conexión: nombre, persona, qué permite, último uso y vencimiento.
2. Abro una y veo lo que consultó y cuándo.
3. Toco **Desconectar** y confirmo.

**Se acepta si:** el siguiente intento de ese programa falla; un empleado solo ve las suyas.

#### H4 · Sin permiso (mcp-2)

**Como** empleado sin permiso de conexión, **no** veo la sección ni la guía.

1. Entro a **Conectores**.
2. No aparece **Inteligencia artificial (MCP)**, ni en el buscador de Configuración.
3. Si abro el enlace directo, Vendix dice que no tengo acceso.

**Se acepta si:** el servidor tampoco entrega el texto de la guía.

#### H5 · Cambiar algo desde Claude (mcp-3)

**Como** administrador, **quiero** pedir un cambio **para** no buscar la pantalla.

1. Escribo «sube el café americano a $6.500».
2. Claude responde: «Quedó por aprobar en Vendix» y da el enlace.
3. Abro el enlace y veo tienda, producto, antes y después.
4. Toco **Aprobar**. Vendix lo aplica y muestra el resultado.

**Se acepta si:** antes de aprobar el precio no cambia; pedirle a la IA «apruébalo tú» no funciona; tocar dos veces no lo repite; si el precio cambió entre tanto, no se aplica.

#### H6 · Conectar ChatGPT iniciando sesión (mcp-4)

**Como** dueño, **quiero** entrar con mi usuario **para** no copiar llaves.

1. En ChatGPT agrego la dirección de Vendix y elijo **OAuth**.
2. Se abre Vendix. Inicio sesión.
3. Elijo la tienda y veo qué programa pide permiso y qué podrá hacer.
4. Toco **Autorizar** y vuelvo a ChatGPT conectado.

**Se acepta si:** la conexión aparece en la misma lista que las llaves; **Cancelar** no conecta nada.

#### H7 · Pagar o borrar (mcp-5)

**Como** dueño, **quiero** un segundo paso en lo delicado **para** que nadie mueva dinero por error.

1. Pido «registra el pago de $1.200.000 al proveedor».
2. Abro el enlace en Vendix y veo proveedor, factura, medio de pago y valor.
3. Escribo el valor y mi contraseña, y toco **Aprobar pago**.

**Se acepta si:** sin contraseña no pasa nada; el pago queda una sola vez; el registro dice quién lo pidió, con qué conexión y quién lo aprobó.

### Reglas

#### Entrega 1 · Consultar

| # | Regla |
|---|---|
| S1 | Una sola dirección cumple la versión 2026-07-28 y atiende también a los programas de 2025. |
| S2 | Solo entra una llave `vdx_mcp_` en el encabezado. Sesión del panel, llave de otra familia o token en la dirección dan 401. |
| S3 | La llave es de una tienda y de la persona que la crea. Nadie crea una a nombre de otro. |
| S4 | En cada petición se leen llave, persona, tienda, vínculo, permisos, permiso de conexión, interruptores y plan. |
| S5 | Solo consultas del catálogo cerrado, con los permisos de la persona en esa tienda. |
| S6 | Se ofrecen pocas acciones y las demás se encuentran buscando; toda acción del código está clasificada. |
| S7 | Contraseñas, usuarios, roles, permisos y credenciales nunca salen, tampoco dentro de otra respuesta. |
| S8 | Documento, contacto, salarios y salud van ocultos salvo que la llave lo permita. |
| S9 | Cada consulta queda registrada con persona, conexión, tienda, acción, resultado y hora. |
| S10 | Hay cupos por llave y por tienda. Al pasarse, se responde cuándo reintentar. |
| S11 | Nace apagado por tienda y con el interruptor general de Vendix también apagado. |
| S12 | La sección, la guía y su API exigen el permiso de conexión, también en el servidor. |
| S13 | La llave se ve una vez. Después solo se ven su comienzo, estado, uso y vencimiento. |
| S14 | El dueño ve y desconecta todas; los demás, las suyas. |
| S15 | La guía tiene pasos por programa y botones para copiar, y solo muestra lo que ya funciona. |
| S16 | La sección vive dentro de Conectores, sin módulo nuevo en el menú. |

#### Entrega 2 · Crear y editar

| # | Regla |
|---|---|
| S17 | Todo cambio queda pendiente hasta que la persona lo apruebe en Vendix o en su WhatsApp vinculado. |
| S18 | Ni la IA, ni su llave, ni su token pueden aprobar, ver el permiso de un solo uso o alargar el plazo. |
| S19 | La aprobación vence en 30 minutos, sirve una vez y queda ligada a persona, tienda, conexión y datos exactos. |
| S20 | Al aprobar se vuelve a revisar todo. Desconectar cancela lo pendiente. |
| S21 | Si el cambio borra, cancela o mueve dinero según sus datos, no entra aquí, aunque la acción sea de las permitidas. |

#### Entrega 3 · Iniciar sesión

| # | Regla |
|---|---|
| S22 | Inicio de sesión estándar con PKCE. La persona elige una tienda y ve programa, dirección de regreso y permisos. |
| S23 | Autorizar crea una conexión igual a una llave: mismos permisos, registro, cupos y botón. |
| S24 | El acceso dura una hora y se renueva con un código de un solo uso. Reusar uno viejo cierra la conexión. |

#### Entrega 4 · Dinero, facturas, nómina y borrados

| # | Regla |
|---|---|
| S25 | La segunda aprobación ocurre dentro de Vendix, con contraseña y, si hay dinero, escribiendo el valor. |
| S26 | Tiene su propio interruptor por tienda, apagado. |
| S27 | Un pago o una factura no se repiten aunque la IA lo pida dos veces. |

### Diseño

- **Una dirección:** `POST /api/mcp`, sin sesiones. Atiende la versión 2026-07-28 del protocolo y las de 2025. La llave va en `Authorization: Bearer` o `X-Api-Key`.
- **Llaves:** la misma tabla `store_api_keys`, familia `vdx_mcp_`, con alcances `mcp:read` y `mcp:personal_data` y listas separadas de las de Flujos. Vencen a los 7, 30, 90 o 365 días. Tope: 5 por persona y 50 por tienda.
- **Permiso efectivo:** permisos de la persona en esa tienda ∩ alcance de la llave ∩ catálogo cerrado.
- **Permisos:** `store:integrations:mcp` (conectar lo propio) y `store:integrations:mcp:manage` (ver y desconectar todas, encender la función).
- **Catálogo:** la IA ve `vendix_mi_conexion`, `vendix_buscar_acciones`, `vendix_consultar` y doce consultas directas. El resto se encuentra buscando. Una acción nueva no sale hasta clasificarla.
- **Cupos:** 60 consultas por minuto y llave, 120 por minuto y tienda, 2.000 al día por tienda; 100 filas y 60.000 caracteres por respuesta.
- **Librería:** `@modelcontextprotocol/server` y `/node`, solo en `protocol/mcp-sdk.adapter.ts`.

**Archivos críticos.** `apps/backend/src/domains/store/mcp/`, `store/integrations/api-keys/`, `common/utils/user-store-permissions.util.ts`, `ai-engine/tools/ai-tool-registry.ts`.

**Se reutiliza.** Llaves de tienda, `resolveStoreAccessContext`, `AIToolRegistry.executeToolResult`, contadores de Redis, correo y `platform_settings`.

**Marcha atrás.** Interruptor general, interruptor por tienda o desconectar una llave; nada de eso exige publicar código. Las tablas nuevas se conservan.

## Tasks

### mcp-1 · Consultar

- [x] T1.0 Retirar el servidor inicial, sin uso
- [x] T1.1 Librería oficial aislada en un archivo
- [x] T1.2 Migraciones y permisos
- [x] T1.3 Familia de llaves propia
- [x] T1.4 Control de acceso en cada petición
- [x] T1.5 Dirección única
- [x] T1.6 Catálogo cerrado y búsqueda
- [x] T1.7 Limpieza de respuestas
- [x] T1.8 Cupos y registro
- [x] T1.9 Reportes que necesitan sesión: responden «Ábrelo en Vendix › Reportes»
- [x] T1.10 API de administración
- [x] T1.11 Cortes al cambiar la contraseña o cerrar todas las sesiones
- [x] T1.12 Skill

### mcp-2 · Pantalla en Conectores

- [x] Sección «Inteligencia artificial (MCP)» y su lugar en el buscador de Configuración
- [x] Interruptor, conexiones, crear, llave una sola vez, actividad
- [x] Guía por programa, entregada por el servidor con el permiso revisado. Hoy: Claude y Claude Code
- [x] Interruptor general y bloqueo por tienda para el súper administrador
- [x] Cerrar las sesiones de una persona, o las de todos, corta también la IA de quien no tiene ninguna abierta
- [x] Toda lista recortada dice cuántas filas hay y se puede seguir (`filas`, `listas_recortadas`, `lista`)
- [x] Una sola versión de `@hono/node-server`, compatible con Node 20, en los dos `package-lock.json`
- [ ] Antes de encender el interruptor general: probar con una cuenta real de Claude y revisar los encabezados `MCP-*` por el proxy

### mcp-3 · Crear y editar

- [x] Motor de aprobación compartido con WhatsApp, sin cambiar WhatsApp
- [x] Proponer un cambio y consultar su estado
- [x] Aprobar en Vendix o por WhatsApp
- [x] Interruptor por tienda, apagado, y permiso aparte en cada conexión
- [x] 26 cambios permitidos; los demás responden «Eso se hace en Vendix»

### mcp-4 · Iniciar sesión

- [x] Prueba de `oidc-provider`
- [x] Autorización con PKCE, elección de tienda y renovación de un solo uso
- [x] Guía de ChatGPT y de Claude para equipos

### mcp-5 · Dinero, facturas, nómina y borrados

- [ ] Interruptor aparte y segundo paso con valor y contraseña
- [ ] Por tandas, cada una con su revisión

## Log

- 2026-12-25 · mcp-1: servidor, llaves, catálogo, cupos, registro, API de administración y pruebas con el cliente oficial. 23 consultas se dejan solo en Vendix por ahora (grupo `held` de `mcp-catalog.ts`).
- 2026-12-25 · mcp-1, corrección 1: cuatro consultas más se dejan solo en Vendix (27 en total): nómina por centro de costo, envíos de PILA, estado de consolidación y personas de un segmento. El interruptor general nace apagado de verdad: sin configurar, nadie se conecta. Se ocultan también fijos, direcciones y «cédula de Ana 103…» dentro de textos, y dejan de ocultarse totales y códigos que parecen un celular. Pendiente para mcp-2: cortar la IA de quien no tiene sesiones abiertas al cerrar las suyas o las de todos, y tope de intentos con llaves inventadas.
- 2026-12-25 · mcp-1, corrección 2: con la opción por defecto ya se ven la cartera por edades y los números de factura. Se ocultan más formas de teléfono, documento, pasaporte y dirección dentro de textos. Tope de 600 fallos por minuto e IP para llaves inventadas: no frena a las que ya entraron desde ahí. El resumen del negocio ya no trae la suscripción de Vendix.
- 2026-12-25 · mcp-1, corrección 3: sin datos personales, la contabilidad muestra la nómina y las liquidaciones juntas por cuenta, sin decir de quién es cada pago; buscar o filtrar por una persona tampoco las trae. La base de la retención de un empleado va oculta. Si varios documentos coinciden, se ve cuál escoger. Más formas de teléfono y dirección ocultas en textos. Pendiente para mcp-2: avisar que «cerrar todas las demás sesiones» también corta la IA de quien lo hace.
- 2026-12-25 · mcp-2, corrección 1: «Cerrar todas las demás» avisa si sigue conectada la IA de alguien con un rol superior, y dice «No había nada más que cerrar» cuando no cerró nada. Una orden de más de 30 renglones se puede seguir desde la IA. La guía de Claude incluye activar Vendix en el chat. Las consultas directas tienen nombre propio en la actividad y las demás no se cortan a mitad de palabra. H3 ya no promete la columna «programa»: con una llave, Vendix solo conoce el nombre que le puso la persona.
- 2026-12-25 · mcp-3: la IA propone y la persona aprueba en `/admin/integrations/mcp/cambios/:id` o en su WhatsApp vinculado. Vence a los 30 minutos y son hasta 10 sin responder por conexión. No entran por aquí, aunque la acción sea de las permitidas: quitar productos de una orden, tocar una orden con pagos, quitar productos de una marca o categoría, ni cambiar el correo de un cliente que ya existe. Se dejan solo en Vendix los cambios cuyo resumen no explica cada dato.
- 2026-12-25 · mcp-3, corrección 1: «Ver actividad» dice «Propuso: …» y cómo quedó (por aprobar, aplicado, no se aplicó, descartado, vencido); quien administra lo ve también en las conexiones de otras personas. Los cambios aprobados salen con su texto, conexión y resultado en Configuración › Seguridad. Un producto escrito a mano en una orden no se puede cambiar por otro. Repetir una propuesta con datos nuevos reemplaza la anterior. Uno que se quedó «Aplicando» pasa a «Por revisar» a los 5 minutos. Los cambios se borran a los 12 meses, como la actividad.
- 2026-12-25 · mcp-4: inicio de sesión con `oidc-provider` 9.16.3 (OAuth 2.1, PKCE, registro automático y ficha publicada). La conexión es la misma fila que una llave: mismos permisos, topes, registro y desconexión. Decisiones aplicadas con la opción recomendada: se pide la contraseña al autorizar, igual que al crear la llave; la persona decide siempre, aunque ya haya conectado ese programa; solo se vuelve a sitios web o a este mismo computador, no a direcciones tipo `cursor://`; vence en 90 días si no se cambia. Pendiente: la guía de ChatGPT y de Claude para equipos entra cuando mcp-2 esté unido.
- 2026-12-25 · mcp-4, corrección 1: la pantalla dice con qué usuario se autoriza y deja «Usar otra cuenta» sin perder la solicitud, que se recuerda hasta decidir o vencer. Al llegar al tope de conexiones se explica dónde desconectar una. El registro distingue si el programa se desconectó o si repitió un código o una renovación. Se mantiene la regla S24: repetir una renovación cierra la conexión. Con mcp-2 ya unido, la guía incluye ChatGPT y Claude para equipos. Pendiente antes de encender el interruptor general: probar las dos con cuentas reales.
- 2026-12-25 · mcp-3 con mcp-4: quien conecta iniciando sesión también puede marcar «También proponer cambios», si la tienda lo permite. Nace apagado y vale lo mismo que con llave: proponer, aprobar, actividad y desconexión. Un acceso o una renovación pegados en los datos se rechazan, como una llave.
- 2026-12-25 · mcp-3, corrección 2: al poner productos en una marca o categoría, la persona ve el nombre de cada uno y, en marca, la que tiene hoy. Aplica también al aprobar en el WhatsApp de Vendix. Si el cambio no cabe en una aprobación, se pide dividirlo. Lo que corta una desconexión dice «Desconectada», no «Descartado».
