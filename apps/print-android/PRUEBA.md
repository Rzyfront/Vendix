# Probar Vendix Print en Android

Necesitas un celular o tablet con Android 8 o más y una impresora térmica de 58 u 80 mm.

## Instalar

1. Pasa `vendix-print-android-0.1.1.apk` al equipo (cable, Drive o correo) y tócalo.
2. Android pregunta si permites instalar apps de ese origen: acepta. Si Play Protect avisa que no conoce la app, elige
   «Instalar de todas formas»: todavía no está en Play Store.
3. ¿Tenías la 0.1.0? **Desinstálala primero, solo esta vez:** la 0.1.1 estrena la firma propia de Vendix y Android no deja
   ponerla encima. Quita también ese equipo en Vendix, vincula de nuevo y agrega tus impresoras. Las próximas versiones se instalan
   encima y conservan el vínculo y las impresoras.

## Vincular

1. En Vendix: **Configuración → Plantillas → Impresoras → «Vincular equipo»**. Aparece un código.
2. En el equipo abre **Vendix Print**, escribe el código y toca **Vincular**. Acepta las notificaciones.
3. Si aparece «Que Android no la cierre», toca **Permitir**. En Xiaomi, Samsung, Huawei y otras hay un segundo paso:
   «Inicio automático» y batería «Sin restricciones».

## Agregar la impresora

Toca **Agregar** y elige cómo está conectada:

- **Cable USB:** con un adaptador OTG. Android pide permiso: marca que la use siempre. Si dijiste que no, toca
  **Imprimir prueba** y vuelve a preguntar.
- **Red o wifi:** la IP de la impresora (sale al encenderla con el botón de avance presionado) y el puerto 9100.
- **Bluetooth:** emparéjala antes en los ajustes de Android (PIN 0000 o 1234).

Luego elige el papel. Vendix toma ese ancho la primera vez que ve la impresora:

| Impresora | Elige |
| --- | --- |
| De 58 mm, como la Jaltech JAL 58M | 58 mm · automático |
| Epson TM-T88 (por ejemplo TM-T88V) | 80 mm · 180 dpi (Epson TM-T88) |
| Otra de 80 mm | 80 mm · automático |

Si te equivocas, cámbialo con el botón que dice el papel **y** en Vendix, en Impresoras: las comandas salen con el de Vendix.
Si la impresora no corta sola, arranca la hoja a mano. Después toca **Imprimir prueba**: deben verse bien las tildes, las eñes y los dos bordes.

En Vendix, en la misma pantalla de Impresoras, elige qué sale en ella.

## Qué revisar

| Prueba | Debe pasar |
| --- | --- |
| Envía una comanda desde el celular de un mesero | Sale sola, sin tocar el equipo |
| Apaga la pantalla 30 minutos y envía otra | Sale igual |
| Apaga el wifi, envía dos y vuelve a encenderlo | Salen las dos, una vez cada una |
| Quita el papel y envía una | No sale, el equipo avisa y Vendix deja reintentar |
| Deja que el rollo se acabe a mitad de una comanda larga, espera 20 segundos, cámbialo y reintenta | La comanda sale completa, sin símbolos |
| Por Bluetooth, apaga la impresora a mitad de una comanda larga | Vendix la deja «por verificar» y el equipo avisa. Con una que nunca informa su estado puede decir «Impreso»: cuéntanos |
| Apaga y enciende el equipo y, si tiene PIN, desbloquéalo una vez, sin abrir la app | Aparece «Vendix Print está activo» e imprime |
| Imprime un ticket con logo y un cierre de caja | Mismo diseño que en la vista previa |

«Emparejada» (Bluetooth) o «Conectada» (USB) no confirma que esté encendida o con papel: eso se sabe al imprimir.

Si algo sale mal, envía una foto de la hoja y una captura de «Últimas impresiones», con la marca de la impresora y del equipo.
