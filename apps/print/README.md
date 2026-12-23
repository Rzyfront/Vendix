# Vendix Print

App de Windows que imprime tickets y comandas de Vendix en silencio, sin el cuadro del navegador.
Vive como un ícono junto al reloj.

**Estado: prueba de impresión (Fase 0).** Imprime hojas de ejemplo para elegir la mejor forma de imprimir con
impresoras reales. Todavía no se conecta con Vendix ni cambia nada para las tiendas.
Para probarla: [`PRUEBA.md`](PRUEBA.md).

## Las dos vías

| | Diseño de Vendix | Rápida |
| --- | --- | --- |
| Cómo | WebView2 imprime el HTML de las plantillas | La app escribe en ESC/POS, el idioma de las térmicas |
| Impresora instalada en Windows | Por su controlador | Bytes directos a la cola (`RAW`) |
| Impresora de red (IP y puerto 9100) | HTML → PDF → imagen → ESC/POS | ESC/POS directo |
| A favor | Conserva las plantillas de cada tienda | Muy rápida y sin memoria extra |
| En contra | Más memoria; el corte depende del controlador si está instalada en Windows | Hay que rehacer el diseño de cada plantilla |

Las dos reciben el mismo `Job` y devuelven el mismo `Record` (`crates/core/src/job.rs`): cambiar de vía es cambiar
un dato, no el resto de la app.

## Carpetas

- `crates/core`: lo que no depende de Windows (documentos, papel, ESC/POS, red, ajustes, reporte), con sus pruebas. Servirá para Mac.
- `crates/app`: lo propio de Windows (ventana, ícono, cola de impresión, WebView2, inicio).
- `msix`: manifiesto e íconos del paquete.
- `ci`: impresora de mentira y guiones de prueba que usa Actions.
- `assets/*.css`: copia de los estilos que produce el servidor, solo para las hojas de ejemplo.

## Compilar

No se instala Rust en las Mac del equipo. Todo pasa en [`print.yml`](../../.github/workflows/print.yml), cuando un PR
cambia `apps/print` o a mano desde la pestaña Actions. Esa corrida:

1. revisa formato, pruebas y clippy;
2. imprime las ocho hojas en una impresora de red de mentira y en dos impresoras de Windows que escriben a archivo;
3. comprueba el ícono, el inicio con Windows y la ventana, y mide memoria;
4. arma el MSIX sin firmar, lo registra y lo abre.

Deja para descargar: `vendix-print-exe`, `vendix-print-msix` y `evidencia` (hojas, tiempos y captura).
Si falla el formato, el artefacto `formato` trae el arreglo: `git apply formato.patch` dentro de la raíz del repositorio.

Al cambiar dependencias hay que actualizar `Cargo.lock` en una máquina con Rust.

## Datos en el equipo

`%LOCALAPPDATA%\VendixPrint`: ajustes, últimas 60 pruebas y archivos de WebView2. No guarda claves ni envía nada a
internet; el reporte solo se crea cuando la persona lo pide.

## Antes de Microsoft Store

- Reservar el nombre y poner en `msix/AppxManifest.xml` la identidad y el editor que asigne Microsoft.
- La tienda no acepta versiones que empiecen por 0: publicar desde `1.0.0`.
- La tienda firma el paquete. El de Actions va sin firmar y no se instala con doble clic.

## Dependencias directas

Todas permiten uso comercial.

| Paquete | Para qué | Licencia |
| --- | --- | --- |
| `tao`, `wry`, `tray-icon` (Tauri) | Ventana, página embebida, ícono junto al reloj | Apache-2.0; `wry` y `tray-icon` también MIT |
| `windows`, `windows-registry` (Microsoft) | Funciones de Windows | MIT o Apache-2.0 |
| `webview2-com` | Imprimir con WebView2 | MIT |
| `rfd` | Cuadro «Guardar como» y avisos | MIT |
| `serde`, `serde_json` | Ajustes y mensajes | MIT o Apache-2.0 |
| `image`, `qrcode` | Logo y QR | MIT o Apache-2.0 |
| `winresource` (al compilar) | Ícono y versión del `.exe` | MIT |

WebView2 es un componente gratuito de Microsoft. Windows 11 lo trae; en algunos Windows 10 hay que instalarlo y la app avisa.
