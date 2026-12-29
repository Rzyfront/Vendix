# Vendix Print

App de Windows que imprime tickets, comandas y hojas carta de Vendix en silencio, sin el cuadro del navegador.
Vive como un ícono junto al reloj.

**Estado: conectada.** Se vincula a una tienda con un código e imprime sus comandas, tickets, facturas y documentos en hoja. Falta
probarla con impresoras reales.
Para Android hay otra app con este mismo núcleo: [`apps/print-android`](../print-android/README.md).
Para probarla: [`PRUEBA.md`](PRUEBA.md). Lo que decide el servidor: [`SERVIDOR.md`](SERVIDOR.md).

## Las dos vías

| | Diseño de Vendix | Rápida |
| --- | --- | --- |
| Cómo | WebView2 imprime el HTML de las plantillas | La app escribe en ESC/POS, el idioma de las térmicas |
| Impresora instalada en Windows | Por su controlador | Bytes directos a la cola (`RAW`) |
| Impresora de red (IP y puerto 9100) | HTML → PDF → imagen → ESC/POS | ESC/POS directo |
| A favor | Conserva las plantillas de cada tienda | Muy rápida y sin memoria extra |
| En contra | Más memoria; el corte depende del controlador si está instalada en Windows | Hay que rehacer el diseño de cada plantilla |

Lo que llega de Vendix usa siempre **Diseño de Vendix**. «Rápida» queda solo para las pruebas. Las dos reciben el mismo
`Job` (`crates/core/src/job.rs`): cambiar de vía es cambiar un dato, no el resto de la app.

### Con el controlador o directo

Muchos controladores aceptan el papel a la medida y usan el suyo sin avisar (80 × 297 mm). WebView2 no lo reporta y
**centra** la hoja: salen centímetros en blanco antes del logo. Por eso la app le pregunta antes al controlador qué papel
usaría (`spooler::accepted`) y decide una sola vez (`crates/core/src/route.rs`). Con «Cómo imprime → Automático»:

| El controlador | La impresora | Sale |
| --- | --- | --- |
| Acepta la medida, o la redondea hasta 5 mm más | Cualquiera | Por su controlador |
| Usa su papel, no contesta, o dejaría más de 5 mm al final | Térmica conocida (ESC/POS) cuyo controlador deja pasar los datos | Directo, sin controlador |
| Usa su papel, de rollo | Otra | Por su controlador, con una página del alto de ese papel: empieza arriba |
| Usa su papel, carta o A4, o no contesta | Otra | Por su controlador, como siempre |

«Con su controlador» y «Directo, sin controlador» se respetan siempre. El reporte dice la vía y el papel aceptado,
también si la hoja falla. Directo no pasa por los ajustes del controlador: si ese abre el cajón de dinero, ahí deja de abrirlo.
Los controladores versión 4 y XPS se tragan los datos directos y Windows dice «impreso» (`spooler::passes_raw`).
Agregar una familia de impresoras: `ESCPOS` en `route.rs`, solo si entiende `GS v 0`.

### Hojas carta, media carta y A4

Una hoja llega con `page`: el tamaño y los márgenes de su plantilla. Sale siempre por el controlador y en las páginas que
haga falta. El espacio para el contenido no cambia, así que cada página trae lo mismo que en la vista previa
(`crates/core/src/sheet.rs`):

| La impresora | Sale |
| --- | --- |
| Tiene puesto ese papel | Con él, tal cual |
| Tiene otro, pero acepta el de la plantilla | Se le pide ese papel |
| Solo tiene otro donde cabe | En el suyo, con otros bordes. Si es algo más corto, con menos renglones por página |
| Tiene uno donde no cabe, o es de rollo o de red | No sale: avisa qué papel pide la plantilla |

`ci/hojas.py` imprime una cotización de varias páginas en carta, horizontal, media carta y A4, y la compara con Edge.

### Resolución del cabezal

Los milímetros son los mismos en todas; los puntos no. A 203 dpi un rollo de 80 mm son 576 puntos y 48 letras; a 180 dpi
(Epson TM-T88), 512 y 42. En 58 mm: 384 y 32, o 360 y 30. Mandar 576 a un cabezal de 512 corta el tiquete por los dos
lados. Se decide en este orden (`layout::head`):

1. «Resolución» en Pruebas y ajustes.
2. «Resolución» de la impresora en Vendix.
3. Lo que diga el controlador (`LOGPIXELSX`) y, si es de ese mismo rollo, su ancho (`HORZRES`).
4. 203 dpi.

El reporte dice qué informó Windows y qué se usó. `ci/comparar.py` compara el tiquete con el que imprime el navegador.

## De Vendix al papel

1. Vendix avisa por la conexión en vivo. Si el aviso se pierde, la app pregunta sola cada minuto.
2. Reclama hasta 3 hojas y las guarda en disco antes de hacer nada más.
3. Pide permiso para empezar, lo anota en disco e imprime. Una sola hoja a la vez, en orden de llegada.
4. Anota cómo salió y lo cuenta a Vendix hasta que conteste.

Cada hoja termina de una de tres formas:

| Resultado | Cuándo | Qué hace Vendix |
| --- | --- | --- |
| Impresa | La impresora la recibió completa | La cierra |
| Falló | Es seguro que no salió: sin papel, apagada, en pausa | Pide reintentar o usar otra impresora |
| Por verificar | Pudo salir: se cortó a mitad, se fue la luz | Pregunta. Nunca se reimprime sola |

Si la app se cierra a mitad, al abrir saca esa hoja de la cola de Windows antes de preguntar.
Lo que evita repetir es el archivo de cada entrega (`claim_id`), no la memoria de la app: sirve aunque se vaya la luz.
Que la impresora la reciba no prueba que el papel salió bien: muchas térmicas no avisan.

## Carpetas

- `crates/core`: lo que no depende de Windows (documentos, papel, ESC/POS, red, cola en disco, trato con Vendix, registro), con sus pruebas. Servirá para Mac.
- `crates/app`: lo propio de Windows (ventana, ícono, cola de impresión, WebView2, inicio, conexión y cifrado).
- `contrato-v1.json`: lo que envía y lee la app 1.0.0. Lo prueban la app, el Vendix de mentira y el servidor. **No se edita
  para que pase una prueba**: si el servidor deja de cumplirlo, los equipos ya instalados dejan de imprimir.
- `contrato-v1-resolucion.json`: lo que se agregó después, la resolución elegida en Vendix. La app solo la lee.
- `contrato-v1-hojas.json`: lo que se agregó en la 1.1, el tamaño y los márgenes de una hoja. La app solo lo lee.
- `msix`: manifiesto e íconos del paquete.
- `ci`: impresora y Vendix de mentira, y guiones de prueba que usa Actions.
- `assets/*.css`: copia de los estilos que produce el servidor, solo para las hojas de ejemplo.

## Compilar

No se instala Rust en las Mac del equipo. Todo pasa en [`print.yml`](../../.github/workflows/print.yml), cuando un PR
cambia `apps/print` o a mano desde la pestaña Actions. Esa corrida:

1. revisa formato, pruebas y clippy;
2. imprime las ocho hojas en una impresora de red de mentira y en dos impresoras de Windows que escriben a archivo;
3. comprueba el ícono, el inicio con Windows y la ventana, y mide memoria;
4. vincula la app a un Vendix de mentira y prueba cortes de internet, falta de papel, cierre a mitad y desvinculación;
5. arma el MSIX sin firmar, lo registra y lo abre.

Deja para descargar: `vendix-print-exe`, `vendix-print-msix` y `evidencia` (hojas, tiempos y captura).
Si falla el formato, el artefacto `formato` trae el arreglo: `git apply formato.patch` dentro de la raíz del repositorio.

Al cambiar dependencias hay que actualizar `Cargo.lock` en una máquina con Rust.

## Datos en el equipo

`%LOCALAPPDATA%\VendixPrint`:

| Archivo | Qué guarda |
| --- | --- |
| `ajustes.json` | Impresoras de red, opciones de prueba y últimas 60 pruebas |
| `vinculo.bin` | La llave de la tienda, cifrada por Windows para ese usuario. Copiada a otro PC no sirve |
| `cola` | Una entrega por archivo. El documento se borra al terminar o al quitar el vínculo; de las últimas 200 quedan el número, el título y la impresora |
| `registro.txt` | Qué se imprimió, qué falló y cuándo se cayó la conexión, sin el contenido de las hojas |

Solo se conecta a Vendix, por HTTPS. El reporte se crea cuando la persona lo pide y no se envía solo.
`server` en los ajustes cambia la dirección de Vendix para pruebas: acepta HTTPS, y HTTP solo dentro del mismo equipo.

`vendix-print.exe --vincular CÓDIGO` vincula sin abrir la ventana: sale con 0 si quedó, 1 si falló y 4 si la app ya
estaba abierta.

## Actualizar sin dejar de imprimir

- Si Windows cierra la app para actualizarla, la vuelve a abrir junto al reloj. El vínculo y la cola siguen en disco.
- `v1` del contrato no cambia de forma incompatible: una app vieja sigue imprimiendo con un servidor nuevo, y los avisos
  que no conoce los ignora.
- Al revés no: el servidor se despliega **antes** de publicar una app que use algo nuevo.
- El `.exe` suelto y el paquete de la tienda guardan sus datos por separado: al pasar de uno a otro se vincula de nuevo.

## Antes de Microsoft Store

- Reservar el nombre y poner en `msix/AppxManifest.xml` la identidad y el editor que asigne Microsoft.
- Subir la versión en `Cargo.toml` en cada publicación. La tienda no acepta las que empiezan por 0.
- La tienda firma el paquete. El de Actions va sin firmar y no se instala con doble clic.

## Dependencias directas

Todas permiten uso comercial.

| Paquete | Para qué | Licencia |
| --- | --- | --- |
| `tao`, `wry`, `tray-icon` (Tauri) | Ventana, página embebida, ícono junto al reloj | Apache-2.0; `wry` y `tray-icon` también MIT |
| `windows`, `windows-registry` (Microsoft) | Funciones de Windows, también la conexión (WinHTTP) y el cifrado | MIT o Apache-2.0 |
| `webview2-com` | Imprimir con WebView2 | MIT |
| `rfd` | Cuadro «Guardar como» y avisos | MIT |
| `serde`, `serde_json` | Ajustes y mensajes | MIT o Apache-2.0 |
| `image`, `qrcode` | Logo y QR | MIT o Apache-2.0 |
| `winresource` (al compilar) | Ícono y versión del `.exe` | MIT |

WebView2 es un componente gratuito de Microsoft. Windows 11 lo trae; en algunos Windows 10 hay que instalarlo y la app avisa.
