---
name: vendix-mcp-server
description: >
  Conexión de una IA externa (Claude y otros) por MCP: `/api/mcp`, llaves `vdx_mcp_`, inicio de sesión OAuth, catálogo cerrado de consultas, cambios que aprueba la persona, limpieza de datos, cupos y registro. Trigger: MCP server endpoints, McpController, clasificar una acción nueva para IA externa, cambios propuestos por una IA, conexiones de IA de la tienda, `/oauth/*` y `/auth/conectar-ia`.
license: Apache-2.0
metadata:
  author: rzyfront
  version: "3.1"
  scope: [root]
---

## Qué es

Una persona de la tienda crea una llave en Vendix y la pega en su programa de IA, o inicia sesión desde el programa y lo autoriza. La IA consulta **esa** tienda con los permisos que la persona tiene en ese momento. Consulta y, si la tienda y la conexión lo permiten, propone cambios que la persona aprueba. Nace apagada por tienda y con el interruptor general apagado. Decisiones y tareas: `odd/tasks/mcp-conectores.md` (QUI-1385).

Todo vive en `apps/backend/src/domains/store/mcp/`:

| Archivo | Responsabilidad |
|---|---|
| `mcp.controller.ts` | `POST /api/mcp` sin sesiones; GET y DELETE → 405; `Origin`, tamaño y errores |
| `protocol/mcp-sdk.adapter.ts` | **Único** archivo que importa la librería oficial (`@modelcontextprotocol/server` y `/node`) |
| `protocol/oauth-engine.adapter.ts` | **Único** archivo que importa `oidc-provider` |
| `oauth/` | Rutas `/oauth/*` y `/.well-known/*`, almacén y API donde la persona decide |
| `auth/mcp-principal.service.ts` | Llave o acceso → persona → tienda → permisos → interruptores → plan, leído de la base en cada petición |
| `catalog/mcp-catalog.ts` | Lista cerrada: cada acción del backend en un solo grupo |
| `catalog/mcp-output.ts` | Quita secretos, oculta datos personales, corta y pagina |
| `mcp-tools.service.ts` | Listar, buscar y ejecutar; registra antes de entregar |
| `guide/mcp-guide.ts` | Guía por programa, con llave o iniciando sesión, según lo que acepte |
| `changes/` | Proponer, aprobar y avisar un cambio. `mcp-change-rules.ts` es la lista cerrada |
| `config/` | Toda la Configuración de la tienda (QUI-1550). Una ficha por sección en `sections/` |
| `../change-approvals/change-engine.ts` | Preparar, resumir y aplicar una sola vez. Lo comparte el WhatsApp de Vendix |
| `limits/`, `activity/`, `settings/`, `connections/` | Cupos en Redis, registro, interruptores y API del panel |

## Reglas

1. **La llave solo viaja en el encabezado** (`Authorization: Bearer` o `X-Api-Key`). En la dirección se rechaza siempre. Nunca la pongas en un log, un error, un DTO de respuesta ni `mcp_activity`; se entrega una vez, al crearla.
2. **Todo rechazo previo a reconocer a la persona es el mismo 401.** Los 403 con motivo son solo para una llave ya válida.
3. **Nada de caché** en llave, permisos, interruptores: es lo que hace inmediata la revocación.
4. **No fabriques una sesión.** El contexto sale de `resolveStoreAccessContext`, con `auth_source: 'api_key'`, y corre con `runIsolated`. Nunca lleva `access_token`: lo que lo necesite responde «ábrelo en Vendix».
5. **Una acción nueva no sale sola.** `mcp-catalog.spec.ts` falla hasta que la clasifiques. `readOnly: true` no basta: algunas consultas lanzan trabajos, llaman a terceros o cambian estados.
6. **Llaves de IA, de Flujos y fiscales no se mezclan**: prefijo, alcances, topes, listados y revocación son por familia (`integrations/api-keys/api-key.util.ts`).
7. **Lo que no se puede registrar no se entrega**, y sin Redis no se atiende.
8. Cambiar la contraseña o cerrar todas las sesiones llama a `revokeMcpKeysOfUser`. Un camino nuevo que cambie contraseñas también debe hacerlo (los de administrador pasan por `AdminPasswordUnlockService`). Salir del panel no desconecta.
9. **Una lista recortada siempre lo dice.** `mcp-output.ts` anota total, mostradas y `siguiente` en `filas` (la principal) o `listas_recortadas` (las demás, con su ruta `lista`). Una acción que ya corta por su cuenta no debe hacerlo aquí: mira `external_ai` en el contexto (ejemplos: `get_subsidiary_ledger`, `get_order`).
10. **La guía no se escribe en la web**, que es pública: la pantalla (`store/integrations/mcp/`) la pide a `GET store/integrations/mcp/guide`.
11. `@hono/node-server` va fija en `overrides` de los dos `package.json`: producción corre Node 20 y la 2.2 pide Node 22.

## Cambios que propone la IA

1. **La IA nunca aprueba.** Propone con la llave; aprobar exige la sesión de la persona en Vendix o su WhatsApp vinculado. Ninguna respuesta lleva `confirmation_token`, y la dirección de aprobar está oculta para Vex y Vexi (`NOT_FOR_AGENTS`).
2. **La fila es el permiso:** 30 minutos, una vez, atada a persona, tienda, conexión y datos. Vendix y WhatsApp reservan la misma fila (`pending → executing`).
3. **Al aprobar se lee todo otra vez:** llave, persona, permisos, interruptores, plan, reglas y vista previa. Si algo cambió, no se aplica.
   Repetir una propuesta devuelve la misma solo si la vista previa no cambió; si cambió, la vieja queda `superseded`. Una fila más de 5 minutos en `executing` se muestra `unknown`.
4. **El resumen lo escribe Vendix**, con todos los datos. Uno que no se puede mostrar completo no se propone. Una lista se muestra elemento por elemento, nunca solo cuántos son.
5. **Dinero, facturas, nómina, borrar, quitar o anular no van en `MCP_CHANGES`**, aunque la acción sea de las permitidas: se miran los datos (`refusedArgs`, `assertChangeData`), al proponer y al aprobar.
6. **Proponer no es hacer.** La actividad dice «Propuso: …» y muestra el estado del cambio (`change_status`), también a quien administra. El vínculo va en `mcp_activity.params._change_id`. Actividad y cambios se borran a los 12 meses.

Para permitir un cambio nuevo: debe estar en el grupo `change` del catálogo, tener `preview` y confirmación; agrégalo a `MCP_CHANGES` con **cada** dato que acepta y su etiqueta (`TOLD` si el resumen ya lo dice), marca `personal` si el «antes» trae datos personales y escribe el caso en `mcp-change-rules.spec.ts`. Si cambias el motor, corre también las pruebas de `vendix-whatsapp-assistant/`, sin editarlas.

## Configuración de la tienda

Cada sección del panel tiene dos acciones, `read_settings_<id>` y `change_settings_<id>`, hechas desde su ficha `config/sections/<id>.ts`. Viven en un registro propio de `McpConfigService`: Vex y Vexi no las ven.

1. **Una ficha no escribe en la base: nombra la ruta que usa la pantalla.** `McpPanelService` la corre con sus guards, su validación y el usuario de la conexión. No dupliques reglas; si la pantalla no lo deja, por aquí tampoco.
2. **Cada ajuste trae su lectura (`lee`)** y cada dato su nombre en español. Lo que no está en la ficha no se lee ni se cambia.
3. **Contraseñas, llaves, tokens y certificados nunca.** Lo que solo se hace en el panel va en `en_el_panel`, con el porqué: esa es la lista de lo que falta y la IA la lee.
4. Aquí sí van dinero, DIAN, nómina y borrar: la persona aprueba viendo el antes y el después. Usuarios y roles llevan `dueno: true`; si el servicio exige dueño o administrador, `administra: true`.
5. Editar no reinicia nada: lo que no se pidió viaja con su valor actual, también los valores por defecto del DTO. Un grupo que la ruta reemplaza entero (`address`) va en `grupos` y la ficha nombra **cada** dato que guarda; lo que la ruta recalcula junto, en `juntos`.
6. Una pantalla de Configuración nueva, o un dato nuevo en un DTO que usa una ficha, se agrega a la ficha. `mcp-config.sections.spec.ts` compara las fichas con los controladores reales.
7. **Una tarifa que la ruta guarda como fracción se declara con `tarifa('…')`**: se lee, se pide y se aprueba en porcentaje. Sin eso, «1 %» se guarda como 100 %.
8. Lo que el panel pregunta, avisa u oculta mirando otra pantalla va en `revisa`; lo que el envío necesita de otra pantalla, en `completa` (las cuentas de Transferencia bancaria); los avisos que devuelve la ruta, en `resultado`.
9. **«Listo» solo si se logró.** Un controlador que devuelve `{ success: false }` en vez de lanzar cuenta como fallo (`McpPanelService`). Si la ruta responde bien pero lo pedido no se logró (verificar un dominio, probar la DIAN), `resultado` lanza `Rechazo`. Un DTO puede aceptar datos que el servicio ignora: ofrece solo los que se guardan (el texto de un documento legal no se edita, se crea otra versión).
10. El resumen que recibe una conexión sin datos personales se tapa si lo que cambia, o el nombre del registro, es personal (`isPersonalKey`). `personal: true` queda para lo que esos nombres no delatan.
11. **Un texto largo se aprueba completo.** Configuración admite resúmenes de hasta `MCP_MAX_CONFIG_SUMMARY`; la pantalla muestra cada texto en su recuadro, con sus párrafos, y la IA recibe solo el comienzo. Un «antes» que cambia en cada lectura (una imagen firmada) nunca se podría aprobar: quítale la firma con `leer`.
12. Lo que también cambia otras tiendas de la empresa lo dice en `aviso`. Lo que la ruta rechaza cuando la empresa maneja lo fiscal lleva `fiscal_propio: true`: se dice al proponer.

**Modo de una conexión** (`PUT connections/:id/mode`): solo su dueño la deja proponer, con su contraseña y con los cambios encendidos en la tienda. Volver a solo consultar también lo hace quien administra, y cancela lo que esperaba aprobación.

## Inicio de sesión (OAuth 2.1)

- **Una conexión por OAuth es una fila de `store_api_keys`** (`auth_method = 'oauth'`, `oauth_grant_id`) creada por el mismo `McpConnectionsService.connect`. El permiso de la librería (`Grant`) solo existe mientras esa fila esté viva: revocarla corta acceso y renovación. No agregues otra forma de revocar.
- **Con llave o iniciando sesión, las reglas son las mismas**, también para proponer: el alcance que cuenta es el de la fila. Uno nuevo va en `MCP_OAUTH_SCOPES`, en la pantalla y en el modal de la llave.
- `mountMcpOauth` monta rutas fijas en la raíz, antes de `enableCors`. Una ruta nueva de la librería no queda publicada sola: se agrega a `STEPS`.
- Los accesos son opacos (`vdx_mcpat_`, `vdx_mcprt_`) y en la base solo está su huella. Un prefijo nuevo va también en `redactSensitiveRoute`.
- La persona decide **siempre** en `/auth/conectar-ia/:uid`, y solo en el navegador donde empezó (cookie de la API). `resource` debe ser exactamente `McpSettingsService.endpoint()`.
- La ficha del programa se rehace en `sanitizeOauthClient`; una ficha publicada en su sitio se lee con `outboundHttpTransport`, nunca con `fetch`.
- Nginx debe enviar `/oauth/*` y `/.well-known/oauth-*` de `api.` al backend.

## Clasificar una acción

Antes de ponerla en `read` lee su handler y los servicios que llama:

- ¿Escribe, cambia un estado, llama a otro servicio o gasta IA? → `held` o el grupo de cambios. Se tolera completar valores por defecto que el panel también completa al abrir la pantalla.
- ¿Su alcance es la tienda? Una conexión es de una sola tienda: si la consulta trabaja a nivel de organización, o su servicio no filtra por tienda cuando el alcance fiscal es de organización (`withStoreVisibility`) → `held` (ver `vendix-prisma-scopes`).
- ¿Trae empleados o salarios? → `people` (exige `mcp:personal_data`).
- ¿Lee asientos contables? La nómina también viaja ahí, con el neto en `credit`. Usa `JournalEntriesService` o `AccountingReportsService`, que sin datos personales la juntan por cuenta (`accounting/shared/payroll-privacy.ts`, contexto `hide_payroll_people`); si lee `accounting_entry_lines` por su cuenta, aplica lo mismo. Caso nuevo en `mcp-payroll-privacy.spec.ts`.
- ¿Trae configuración, cuentas o llaves? → `held`.
- ¿Un campo personal o secreto nuevo? → agrégalo a `mcp-output.ts` con su caso en `mcp-output.spec.ts`.

`held` lleva el motivo en un comentario; al corregirlo, muévela a `read`.

## Pruebas

```bash
npm run test:path -w apps/backend -- --config jest.isolated.config.js src/domains/store/mcp
```

`oauth/mcp-oauth.flow.spec.ts` recorre el inicio de sesión completo con el cliente oficial y un navegador simulado. `oidc-provider` y `jose` solo publican ESM: Jest las convierte con `test/esm-to-cjs.transformer.js`.

`mcp.protocol.spec.ts` levanta el servidor y usa el cliente oficial en 2026-07-28 y en 2025. Subir de versión la librería exige que siga verde.

## Related Skills

- `vendix-ai-agent-tools` - Registro de acciones y permisos
- `vendix-permissions` - `store:integrations:mcp` y `:manage`
- `vendix-prisma-scopes` - Alcance por tienda
- `vendix-subscription-gate` - Plan de la tienda
- `vendix-trust-proxy-chain` - IP real de quien llama
