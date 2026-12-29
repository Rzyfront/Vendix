# Cómo probar Vendix Print

Necesitas un computador con Windows 10 u 11 y una impresora de tickets encendida, con papel. Si tienes una de hojas, haz también el paso 7. Toma unos 10 minutos.
Las hojas de los pasos 1 a 5 son de ejemplo: no se registra ninguna venta ni cambia nada en Vendix.

## 1. Abrir la app

1. Copia `vendix-print.exe` a una carpeta fija, por ejemplo Documentos. Si lo mueves después, ábrelo una vez desde el sitio nuevo.
2. Dale doble clic. Si Windows muestra «Windows protegió su PC», toca **Más información** y luego **Ejecutar de todas formas**. Sale porque esta versión de prueba aún no está firmada.
3. Se abre la ventana y aparece el ícono de Vendix junto al reloj. Si no lo ves, toca la flechita **^**.

Si dice que falta WebView2, instálalo desde el enlace que muestra y vuelve a abrir la app.

## 2. Encontrar la impresora

- **Por cable USB:** debe salir en «Impresoras de este equipo». Si la acabas de conectar, toca **Actualizar**.
- **Por red:** escribe su dirección IP en «Agregar una impresora de red», deja el puerto **9100** y toca **Agregar**. La dirección suele salir en la hoja que imprime la impresora al encenderla con el botón de papel presionado.

Abre **Pruebas y ajustes** de tu impresora y en **Rollo de la prueba** elige el ancho de tu papel: 80 mm o 58 mm.

## 3. Imprimir y comparar

En cada impresora toca los cuatro botones, uno por uno:

1. Ticket → **Diseño de Vendix**
2. Ticket → **Rápida**
3. Comanda → **Diseño de Vendix**
4. Comanda → **Rápida**

No debe salir ningún cuadro para confirmar. Cada papel dice su número de prueba. Mira en cada uno:

- ¿El logo se ve bien?
- ¿Se leen bien las tildes y la ñ? (Cafetería El Ñandú, piña, champiñón)
- ¿El QR abre vendix.online con el celular?
- ¿Cortó el papel solo y sin comerse el final?
- ¿Está completo a los lados?
- ¿Cuál salió más rápido y cuál se ve mejor?

En «Resultados de las pruebas», marca **Salió bien** o **Con problemas** y escribe qué viste.

Si el tiquete sale cortado a los lados o cada renglón salta al siguiente, cambia **Resolución**: 180 dpi en las Epson TM-T88, 203 dpi en casi todas las demás. Debajo de las opciones dice cuál está usando.
Si en **Rápida** las tildes salen cambiadas, prueba con otra opción de **Letras**.
Si tienes rollos de los dos anchos, cambia el papel, cambia **Rollo de la prueba** y repite.
El tiquete debe empezar arriba y cortar después del último renglón. Si no, toca primero **Guardar reporte**: dice qué vía usó y qué papel aceptó el controlador. Después prueba **Cómo imprime → Directo, sin controlador**.
Si el controlador de tu impresora abre el cajón de dinero al imprimir, elige **Cómo imprime → Con su controlador**: la vía directa, que **Automático** puede usar, no lo abre.

## 4. Probar una falla

1. Abre la tapa o quita el papel y toca **Actualizar**. Anota qué dice: algunas impresoras no avisan.
2. Vuelve a poner el papel antes de imprimir otra vez.

## 5. Probar que abre sola

1. Cierra la ventana: el ícono debe seguir junto al reloj.
2. Reinicia el computador y entra a Windows. El ícono debe volver solo, sin abrir la ventana.
3. Si no quieres que abra sola, quita la marca **Abrir Vendix Print al iniciar Windows**.

## 6. Vincularla con Vendix

Solo cuando Vendix ya tenga la pantalla **Configuración → Plantillas → Impresoras**.

1. En Vendix, entra a esa pantalla y toca **Vincular equipo**.
2. Escribe el código en la app y toca **Vincular**. Arriba debe decir **Conectado** y salir el nombre de tu tienda.
3. En Vendix, busca tu impresora, elige su papel y toca **Imprimir prueba**. La hoja sale sola.
4. Desconecta el internet, toca **Imprimir prueba** desde el celular y vuelve a conectarlo: sale una sola vez.
5. Quita el papel y repite: Vendix debe avisar que no salió, si tu impresora informa su estado.
6. En **Qué imprime cada una**, elige esa impresora para las comandas y los tickets. Envía un pedido a cocina y cobra una venta: salen solos, sin cuadro.

## 7. Impresora de hojas

La impresora debe estar instalada en Windows y con hojas. Necesitas Vendix Print 1.1 o más reciente.

1. En Vendix, en **Equipos e impresoras**, elige el papel **Hojas** en esa impresora y toca **Imprimir prueba**. El recuadro debe verse completo por los cuatro lados.
2. En **Qué imprime cada una**, busca **Documentos** y elígela para las cotizaciones. Las impresoras de tickets no aparecen ahí, ni esta en los tickets.
3. Abre una cotización larga, de tres páginas, y toca **Imprimir**. Sale sola: ningún renglón partido y el encabezado de la tabla en cada página.
4. Compárala con la vista previa: mismo tamaño, mismos márgenes y misma orientación.
5. En **Configuración → Plantillas**, cambia la cotización a media carta o a horizontal y repite.
6. Deja la impresora sin hojas e imprime otra vez: Vendix debe avisar y ofrecer **Imprimir desde el navegador**. Con esa opción sale una sola vez.

## 8. Enviar el resultado

Toca **Guardar reporte**, elige dónde guardarlo y envíalo junto con una foto de los papeles.
Es un archivo de texto con el nombre de tus impresoras, los tiempos y tus comentarios. Puedes leerlo antes; no se envía solo.

## Para quitarla

1. Si la vinculaste, toca **Quitar vínculo** y quita el equipo también en Vendix (**Configuración → Plantillas → Impresoras**). Si no, Vendix le sigue mandando hojas que no salen.
2. Quita la marca de inicio con Windows.
3. Clic derecho en el ícono junto al reloj → **Salir**, y borra el archivo.
4. Para borrar también sus datos, elimina la carpeta `%LOCALAPPDATA%\VendixPrint`.
