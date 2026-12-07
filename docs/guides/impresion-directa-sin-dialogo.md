# Imprimir sin el cuadro de impresión del navegador (QUI-951)

**Historia de usuario.** Como cajero en el POS de Vendix, quiero que el tiquete salga directo en la impresora del equipo, sin ver el cuadro de impresión del navegador, para no cambiar márgenes, escala o impresora por error y que el tiquete no salga cortado.

## Por qué hace falta

Una página web no puede imprimir sola: el navegador siempre abre su cuadro de impresión. Google Chrome y Microsoft Edge sí imprimen directo cuando se abren con la opción `--kiosk-printing`: envían cada impresión a la impresora predeterminada del equipo, con el papel y los márgenes que Vendix ya define en **Configuración › Formatos de impresión**. No se instala ningún programa; se configura una vez por equipo.

## Dónde está en Vendix

- **Configuración › Formatos de impresión**, debajo del título: «Imprimir sin el cuadro de impresión» abre esta guía con el estado del equipo.
- **POS**, en la confirmación de la venta: cuando el equipo imprimió mostrando el cuadro, aparece el aviso «Esta caja muestra el cuadro de impresión…» con el enlace «Imprimir directo». La «x» lo oculta en ese equipo.

## Pasos

1. **Impresora predeterminada.**
   - Windows: Configuración › Bluetooth y dispositivos › Impresoras y escáneres. Desactiva «Permitir que Windows administre la impresora predeterminada», abre la impresora del tiquete y elige «Establecer como predeterminada».
   - macOS: Ajustes del Sistema › Impresoras y escáneres › «Impresora predeterminada».
2. **Una impresión de prueba con el cuadro.** Imprime un tiquete desde el POS: impresora del tiquete, Márgenes «Predeterminados», Escala «Predeterminada» (100 %) y «Gráficos de fondo» activado. Chrome recuerda estos valores.
3. **Abrir el POS con impresión directa.** Cierra todas las ventanas de Chrome (en Windows, que no quede en segundo plano junto al reloj).
   - Windows: crea un acceso directo con esta ubicación (la guía dentro de Vendix ya trae la dirección de tu tienda, con botón Copiar):
     ```
     "C:\Program Files\Google\Chrome\Application\chrome.exe" --kiosk-printing https://<tu-tienda>/admin/pos
     ```
     Si ya tienes un acceso directo: clic derecho › Propiedades › Destino y agrega `--kiosk-printing` después de las comillas. En Edge es igual con `msedge.exe`.
   - macOS (Terminal):
     ```
     open -na "Google Chrome" --args --kiosk-printing https://<tu-tienda>/admin/pos
     ```
4. **Comprobar.** Imprime un tiquete: sale sin cuadro y el aviso del POS deja de aparecer en ese equipo.

**Para volver al cuadro:** abre Chrome normalmente o quita `--kiosk-printing` del acceso directo. Para cambiar de impresora, cambia la predeterminada del equipo.

## Notas técnicas

- La detección vive en `apps/frontend/src/app/shared/services/print/print-dialog-detector.service.ts`. El navegador no expone si corre con `--kiosk-printing`; la única señal es cuánto bloquea `print()`: menos de 2 s = imprimió directo, 3 s o más = esperó a una persona en el cuadro; entre ambos no cambia la lectura.
- `DocumentPrintService.sendToPrinter` (paso común de todas las impresiones del servicio) mide cada impresión. La lectura es por equipo (`localStorage`), no por tienda; si el almacenamiento no está disponible vive solo en la sesión y nunca bloquea la impresión.
- Si un equipo ocultó el aviso y luego imprime directo, el aviso vuelve a aparecer si algún día regresa el cuadro.
- Decisión de Rafael (opción C): guía sin instalar nada. El agente local propio o QZ Tray quedan fuera por ahora.
