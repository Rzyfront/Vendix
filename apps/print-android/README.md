# Vendix Print para Android

App que imprime en silencio las comandas, tickets, facturas y cierres de Vendix en impresoras térmicas de 58 y 80 mm, por
red, Bluetooth o USB. Es la hermana de [Vendix Print para Windows](../print/README.md) y usa su mismo núcleo.

**Estado: APK de prueba.** Falta probarla con impresoras reales. Para probarla: [`PRUEBA.md`](PRUEBA.md).
No hace: hojas carta, cajón de dinero, iPhone.

## Qué va en cada lado

| Parte | Lenguaje | Qué hace |
| --- | --- | --- |
| [`../print/crates/core`](../print/crates/core) | Rust | Lo mismo que en Windows: vínculo, cola en disco, avisos en vivo, reintentos, medidas, imagen a ESC/POS y trato con la impresora |
| `nucleo` | Rust | HTTPS, la cola de impresión, las impresoras del equipo y el puente a Kotlin ([UniFFI](https://mozilla.github.io/uniffi-rs/)) |
| `app` | Kotlin | Solo lo que Android no deja hacer desde Rust: servicio, permisos, Bluetooth, USB, cifrado del token, WebView y pantalla |

Regla: si algo ya existe en `core`, no se reescribe aquí.

## De la plantilla al papel

El HTML se dibuja en un WebView sin pantalla → PDF → imagen a los puntos del cabezal → ESC/POS (`GS v 0`). Es la vía
«Diseño de Vendix, directo» de Windows. La letra es Liberation Sans, que mide lo mismo que Arial: Android no trae Arial y
los renglones cortarían en otra parte.

La hoja no ejecuta código, no lee archivos y no navega (`Renderer.kt`). Una imagen que no baja no detiene la comanda: sale sin
ella a los pocos segundos.

## Que no se cierre

- Servicio en primer plano con el aviso «Vendix Print está activo», solo mientras haya una tienda vinculada.
- Vuelve sola al encender el equipo (si tiene PIN, tras desbloquearlo la primera vez), al actualizarse y si Android la cierra.
- Si se cierra a mitad de una hoja, queda «por verificar» en Vendix: nunca la repite por su cuenta.

## Límites conocidos

- Dos impresoras USB del mismo modelo en un equipo se ven como una sola.
- Por USB se ven las que se anuncian como impresora y las que se anuncian como equipo del fabricante (muchas Epson TM). Un
  adaptador de puerto serie puede salir en la lista, pero no está soportado.
- Una Bluetooth que contestaba y se calla al final de la hoja queda «por verificar», porque el final pudo no llegarle. De una que
  nunca contesta su estado no se puede saber: queda «Impreso».
- Si el equipo se reinicia y tiene PIN, patrón o clave, no imprime hasta que alguien lo desbloquee una vez: antes, Android
  guarda bajo llave los datos de la app. Lo que llegue mientras tanto sale después.
- Una Bluetooth o USB aparece «Emparejada» o «Conectada»: sin imprimir no se sabe si está encendida o tiene papel.
- Las Bluetooth se emparejan en los ajustes de Android; así la app no pide la ubicación.
- Bluetooth de bajo consumo (BLE) y las impresoras integradas en datáfonos no están incluidas.

## Compilar y probar

Todo corre en GitHub Actions (`.github/workflows/print-android.yml`); no hace falta Android Studio. `ci/prueba_android.py` instala el APK
en un emulador y lo usa contra el Vendix y la impresora de mentira de `../print/ci`. El APK queda en el artefacto
`vendix-print-android-apk` y las capturas en `evidencia-android-*`.

Un cambio en `core` corre también esta prueba. Lo que se envía a Vendix además del contrato de Windows está en
`contrato-v1-android.json`.

## Lo que falta para Play Store

- Una llave de firma propia, guardada fuera del repositorio. Hoy se firma con una de depuración que cambia en cada compilación:
  **para instalar otra versión hay que desinstalar la anterior y vincular de nuevo**.
- Permiso de red local de Android 17 (`ACCESS_LOCAL_NETWORK`) cuando se apunte a esa versión.
- Justificar ante Google el servicio en primer plano y la excepción de ahorro de batería.
- Ficha, política de privacidad y pruebas con impresoras reales.
