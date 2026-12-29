# Vendix Print · servidor

Impresión directa por área y caja con la app de Windows (`apps/print`). Código: `apps/backend/src/domains/store/vendix-print`.
Sin equipos vinculados o sin reglas no interviene: todo se imprime con el cuadro del navegador, como siempre.

## Cómo viaja una impresión

1. Una pantalla de Vendix pide `POST /api/store/vendix-print/jobs`.
2. El servidor aplica las reglas, arma el documento con la plantilla de la tienda y lo deja en la cola.
3. La app, avisada por su conexión en vivo, lo reclama, avisa que empieza, imprime y confirma.

La respuesta del paso 1 trae `jobs` (salen directo) y `browser_documents` (sin destino: la pantalla los imprime como
siempre con `print-formats/render`; aceptan el mismo id).

### Desde las pantallas

Todo pasa por `DocumentPrintService` (web), que pregunta a `DirectPrintService` antes de abrir el cuadro:

- **Comandas** (física e híbrida, al enviar, al pasar a preparación, a mano y correcciones), **ticket** y **factura POS**.
- **Despacho** (tiquete, remisión y guía de ruta), **cierre de caja**, **cotización**, **orden de compra** y **factura en
  carta**, por una impresora del mismo papel que su plantilla: de rollo o de hojas.
- **Lo que arma la pantalla** (`POST documents`): pre-cuenta, cuenta dividida, reembolso, plan separé y reserva. Van a
  la impresora de tickets; plan separé y reserva, que son A4, se acomodan al rollo solo cuando salen por ahí.
  Los **certificados de retención** van a su impresora de hojas y piden `withholding:read`, el permiso con el que se abren.
- Sin equipos, sin regla o sin permiso: el cuadro de siempre. Si el servidor rechaza el envío, también, con un aviso.
- «Imprimir desde el navegador» (`POST jobs/:id/browser`) lleva `request_id`: con el mismo se vuelve a entregar la hoja si
  se perdió la respuesta; con otro, no. Se guarda un día.
- Si nadie contesta, se repite una vez con el mismo `request_id`. Si tampoco, se avisa la falla y **no** se imprime en el
  navegador: la hoja pudo quedar en la cola. Volver a tocar «Imprimir» en dos minutos repite el mismo envío.
- `notices` lleva los rótulos que el navegador le pone al tiquete: `pre_bill` («Pre-cuenta») y `fe_pending` («Copia
  informativa»). El servidor los escribe en la hoja, y un reintento los conserva.

## Reglas de destino

Un solo lugar decide dónde sale cada hoja: `decidePrint` (`vendix-print/utils/print-routing.util.ts`). Lo usan el envío, la
comanda automática y la tabla «Qué sale y dónde» (`GET /overview`). Precedencia (QUI-1494):

1. la regla de su estación o caja;
2. lo que eligió un equipo para ese documento (la regla general);
3. los equipos en «Todo» (`print_agents.prints_all`), cada uno por su impresora de ese papel;
4. la impresora de tickets de la caja, solo para la comanda que sale sola;
5. el equipo de respaldo (`is_backup`, uno por tienda);
6. el navegador de quien imprime.

- «Desde dónde» (`only_cash_register_ids`, `only_kds_ids`, `only_user_ids`): un equipo no recibe lo que viene de otro lado, y
  esa hoja sigue con el paso siguiente. El límite de una clase no frena lo que no la tiene: una comanda no tiene caja.
- Copias a propósito: `copy_printer_ids` en la regla. Cada impresora es un trabajo aparte, con la clave de la hoja más
  `|c<impresora>`: repetir el envío no saca otra.
- Respaldo: reemplaza al principal que no está listo (equipo sin reportarse 2 minutos o impresora no disponible). Lo que ya
  estaba en cola pasa solo si es **seguro que no salió**: `pending` sin reclamar o `failed`. Lo que quedó `needs_review` no se
  mueve. Tampoco va al respaldo si él ya saca una copia de esa hoja.
- Cuentas y precuentas (`bill`) y reservas y plan separé (`reservation`) se asignan en `print_sheet_routes`; sin regla propia
  salen en el equipo en «Todo» y, si ninguno las recibe, siguen a los tickets.
- Equipo con navegador (`kind = 'browser'`): un computador con Vendix abierto. Toma los trabajos con la sesión de la persona
  (`POST browser-agents/claim`, `…/jobs/:id/start`, `…/jobs/:id/result`) y solo recibe los documentos que ella puede ver.

Cómo se busca la regla de cada documento:

- Comanda: la impresora de su estación; si no tiene, la regla general de comandas.
- Comanda que sale sola («Enviar a cocina al pedir», QUI-1484): igual, y un área sin impresora usa la de tickets de la caja.
  La manda el servidor (`kitchen_print_tasks`, `trigger: 'auto'`); la hoja «Cancelado» (`<comanda>:cancelled:<línea>`) va a
  la impresora de la original. El contrato con la app no cambia.
  Lleva solo los platos de su envío (`<comanda>:round`, `<comanda>:station:<estación>:round`): imprimirla tarde o
  reintentarla no repite los de otra ronda. La manual de cocina física sigue juntando todo el pedido.
- Ticket y factura POS: la impresora de la caja que cobra; si no tiene, la regla general.
- Cocina física: solo con al menos una regla por estación, una hoja por área (`<comanda>:station:<estación>`). El área
  sale del producto. La automática va a las áreas con platos en esa ronda; la manual, a todas las de la orden.
- Corrección de comanda: la impresora donde quedó la original, aunque alguien la haya movido, y con sus mismas copias.
- Una regla de una estación o caja borrada no cuenta.
- Copias: las de la regla; si no las indica, las de la plantilla del documento.
- Ancho: si la plantilla es de rollo y la impresora es más angosta (58 mm), el servidor arma la hoja a ese ancho. Nunca
  la ensancha. Para un ancho que no sea 58 u 80 mm deja el de la plantilla, y la app debe reducir la hoja hasta que quepa
  (`layout.width_mm` contra `paper_width_mm`).
- Papel: una impresora con más de 120 mm es **de hojas** (la pantalla guarda 216). Pide estar instalada en Windows y un
  equipo con la app 1.1. A una de rollo no se le asigna un documento de hoja, ni al contrario, y con documentos asignados
  no se cambia de una a otra. El papel de cada documento es el de su plantilla (`papers` en `GET /routes/scopes`); si la
  plantilla cambia después, ese documento vuelve al navegador. «Usar otra impresora» ofrece solo las del mismo papel.
- Hojas: el tamaño, los márgenes y la orientación salen del `@page` de la hoja, el mismo de la vista previa, y viajan en
  `page`. El servidor agrega las reglas que evitan partir un renglón y repiten el encabezado de la tabla en cada página.
- Resolución (`dpi`: 180, 203 o vacío, que es automática): la app la recibe con las impresoras y con cada trabajo. No
  cambia la hoja, solo con cuántos puntos se dibuja. Lo elegido en la app de ese PC va primero.
- Reintentar imprime lo mismo que se guardó. Solo se arma de nuevo si la impresora elegida es más angosta o si pasaron
  11 horas, porque los enlaces del logo y las imágenes vencen. Si la hoja nueva ya no trae las mismas líneas (platos
  entregados o cancelados entre medias), sale la guardada; si es más ancha que el papel, la app la reduce.

## Avisos en las pantallas de Vendix

`GET /api/store/vendix-print/stream?stream_ticket=…` (SSE, permiso `print`). El pase es de un solo uso y dura 60 s: se
pide con `POST /api/auth/stream-ticket` en cada conexión (en la web, `StreamTicketService`). Nunca se pone la sesión en
la dirección (`?token=`). `print_job.updated` trae la impresión sin el documento, `print_agent.updated` el equipo que
cambió (con `linked: true` cuando acaba de usar un código de vinculación) y `ping` llega cada 25 s. Es un canal propio:
no pasa por la campana, el KDS ni órdenes. Al reconectar hay que volver a pedir `GET /summary` y `GET /jobs`.

`GET /summary` separa `needs_attention` (fallaron o hay que verificar) de `waiting_offline` (en cola para un equipo
desconectado). `GET /routes/scopes` da las áreas de cocina y las cajas activas que se pueden asignar.

## Pantalla en Vendix

Configuración → Plantillas → Impresoras (`/admin/configuracion/plantillas/impresoras`), con permiso `store:vendix_print:read`; los cambios piden
`manage`. Quien solo tiene `print` no la ve, pero recibe el aviso de falla en cualquier pantalla del panel. El enlace de
descarga es `VENDIX_PRINT_DOWNLOAD_URL` (`apps/frontend/src/app/shared/services/vendix-print/vendix-print.models.ts`):
mientras sea `null`, la pantalla dice «Descarga disponible pronto».

## Estados

| Estado | Qué significa |
| --- | --- |
| `pending` | En cola. |
| `sent` | La app lo reservó (60 s para empezar, 3 min para imprimir). |
| `printed` | Confirmado. El documento se borra del servidor. |
| `failed` | La impresora falló, se desactivó o su equipo se desvinculó. Espera «Reintentar» o «Usar otra». |
| `needs_review` | `unconfirmed`: se cortó entre imprimir y confirmar. `stale`: pasó 30 min sin salir. Pregunta, nunca reimprime solo. |
| `cancelled` | Descartado por una persona, o sin resolver durante 7 días. |

## Contrato con la app (`/api/print-agent/v1`)

Todo por HTTPS saliente desde el PC. Salvo `pair`, cada petición lleva `Authorization: Bearer vdxp_…`. Las respuestas
vienen en `data`. Un `401` con el código
`VENDIX_PRINT_AGENT_UNAUTHORIZED_001` significa «desvinculado»: borrar el token y pedir un código nuevo. Cualquier otro
`401` (por ejemplo, el de un proxy) es una falla pasajera.

| Ruta | Cuerpo | Respuesta |
| --- | --- | --- |
| `POST /pair` | `code`, `installation_id` (16 a 64 letras, números o guiones; fijo por instalación), `name`, `app_version?`, `os_version?` | `token` (una sola vez), `agent_id`, `name`, `store_name`, `heartbeat_seconds` |
| `GET /stream` | — | SSE con `{type}`: `jobs`, `config`, `ping` (25 s), `revoked` |
| `POST /heartbeat` | `app_version?`, `os_version?` | `heartbeat_seconds` |
| `GET /printers` | — | Impresoras como están en Vendix, con `dpi` |
| `PUT /printers` | `printers[]`: `key`, `name`, `connection` (`windows` o `network`; desde Android también `bluetooth` o `usb`), `paper_width_mm?`, `is_available?`, `status_message?` | Lista actualizada. Enviar siempre la lista completa |
| `POST /jobs/claim` | `limit?` (1 a 10) | Trabajos: `id`, `claim_id`, `printer_key`, `paper_width_mm`, `dpi`, `copies`, `title`, `html`, `layout`, `page` (`width_mm`, `height_mm`, `margins`; `null` en un rollo), `created_at` |
| `POST /jobs/:id/start` | `claim_id` | `can_print` |
| `POST /jobs/:id/result` | `claim_id`, `result` (`printed`, `failed`, `unknown`), `error_code?`, `error_message?` | `accepted`, `status` |

Obligaciones de la app para no perder ni repetir:

La memoria contra repetidos va por `claim_id`, no por `id`: «Reintentar» devuelve el mismo `id` con otro `claim_id`, y
esa entrega nueva sí debe imprimirse.

1. Guardar en disco el trabajo (con su `claim_id`) antes de llamar a `start`, e imprimir solo con `can_print: true`.
2. Guardar en disco el resultado antes de enviarlo y reenviarlo hasta recibir respuesta.
3. Tras reiniciar no volver a llamar a `start` por un `claim_id` ya empezado: enviar `printed` si terminó o `unknown` si no se sabe.
4. No reintentar una impresión fallida por su cuenta: lo decide una persona en Vendix.
5. Reclamar al recibir `jobs`, al reconectar y cada 60 s por si se perdió un aviso.

`v1` no cambia de forma incompatible: no todos los equipos se actualizan el mismo día. `contrato-v1.json` guarda lo que
envía y lee la app 1.0.0, y `vendix-print.contract.spec.ts` comprueba que el servidor lo siga cumpliendo. Como el
servidor rechaza campos que no conoce, se despliega antes de publicar una app que envíe algo nuevo.

## Seguridad

- El token se guarda como SHA-256 y es de un equipo y una tienda; no abre ninguna otra ruta de Vendix.
- El código de vinculación tiene 8 caracteres, dura 10 minutos y sirve una vez. Hay límite de intentos por conexión.
- Cada consulta va filtrada por tienda, y la base impide unir filas de tiendas distintas (FKs compuestas con `store_id`).
- Los permisos son `store:vendix_print:read`, `:manage` (dueño, administrador, gerente) y `:print` (roles que ya imprimen).
- Todo lo que no es comanda pide además un permiso que hoy permita abrirlos (el mismo de `print-formats/render`). Cocina tiene
  `print`, pero solo ve y maneja comandas.
- Muchos intentos con un token inválido bloquean esa conexión un minuto, pero nunca a un equipo con token válido.
