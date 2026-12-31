# Encender, revisar y apagar la tarjeta de fidelidad

Guía interna. El repositorio es público: aquí no van claves, archivos, números de emisor, tiendas ni clientes. Nadie enciende en producción sin el sí de Rafael.

## Antes de la primera tienda real

| Condición | Quién confirma |
| --- | --- |
| QUI-1488 en producción | Vendix |
| IVA e INC del premio, en producto gratis y en descuento | Contador |
| Cuenta 523560 para el premio en saldo a favor | Contador |
| Texto de datos y condiciones de la tarjeta, y que la tarjeta envía avisos | Abogado |
| `LOYALTY_ENCRYPTION_KEY` creada, igual en la API y el worker | Vendix |
| Recorrido completo en la tienda de prueba | Vendix |
| Sí a encender | Rafael |

**La clave:** al menos 32 caracteres al azar, distinta de las demás, guardada solo en el gestor de secretos. Con ella se protegen celulares, enlaces y claves de los emisores. Si se pierde o se cambia, los enlaces entregados dejan de abrir y lo guardado no se puede leer: no se rota sin un plan para volver a cifrar.

## Orden

1. **Publicar apagado.** Sin configuración ya está apagada.
2. **Tienda de prueba de Vendix**, con ventas de prueba.
3. **Una tienda voluntaria, una semana**, con revisión diaria.
4. **Google Wallet**, cuando apruebe la publicación. Apple queda para después.
5. **Todas**, con el sí de Rafael. Cada comercio decide si la usa.

Encender una tienda:

1. Súper administrador › Sistema › **Tarjeta de fidelidad**.
2. Enciende **Tarjeta de fidelidad en Vendix**. Deja apagado **Permitir en todas las tiendas**.
3. En **Tiendas**, búscala y permítela.
4. El dueño entra a Marketing › Fidelidad, la arma y toca **Activar**.

Antes de llegar a todas, publica el artículo «Tarjeta de fidelidad» en el Centro de ayuda: está en borrador para que nadie lo vea antes.

## Revisión diaria

En **Estado**, dentro de esa misma pantalla:

- **Ventas sin revisar** en 0. Si se queda arriba, revisa que el worker esté corriendo; al volver, el barrido se pone al día.
- **Tarjetas que no cuadran** en 0. Si aparece una, no la corrijas a mano en la base: la suma del libro es la verdad.

En la tienda, con el dueño:

- Ventas pagadas con cliente contra sellos sumados (Clientes › tarjeta › Movimientos).
- Premios entregados (Resultados) contra unidades que salieron de inventario.
- Los mismos premios contra la factura o tiquete y los asientos de esas ventas.

Cualquier diferencia detiene el avance a más tiendas.

## Emisor de Google Wallet

1. Crea el emisor en la consola de Google Wallet y una cuenta de servicio con acceso a él.
2. En **Emisores de Google Wallet** toca **Agregar emisor**: nombre, de quién es, ID del emisor y el archivo JSON. Si la clave tiene fecha de fin, escríbela.
3. **Probar** y luego **Activar**.
4. Enciende **Guardar en Google Wallet**.
5. Prueba en un Android real: guardar, sumar un sello, recibir «Premio listo» y quitar la tarjeta.

- El archivo JSON es un secreto: súbelo solo en esa pantalla y bórralo del computador. Nunca por chat, ticket ni repositorio.
- Vendix prueba la clave cada mañana y avisa a 60, 30, 15, 7 y 1 días de vencer.
- **Cambiar la clave:** Editar › sube la nueva › Probar. Quita la anterior en Google después de que la nueva funcione.
- **Clave rechazada:** las ventas, los sellos y el enlace siguen igual; solo esperan los pases. Con clave nueva se ponen al día.
- El ID no se cambia cuando ya hay tarjetas guardadas.
- Google y sus límites cambian: relee su documentación antes de encender.

## Vuelta atrás, de menor a mayor

1. Apaga **Guardar en Google Wallet**.
2. Silencia los avisos en esa misma pantalla.
3. Quita el permiso de una tienda.
4. Apaga **Tarjeta de fidelidad en Vendix**.

No se borra nada. Al encender otra vez, el barrido recupera hasta 90 días de ventas, sin repetir sellos. Los premios ya puestos en ventas abiertas se siguen cobrando.

**Volver a una versión anterior del servidor:** antes, confirma que no haya ventas abiertas con premio (`loyalty_rewards` en `reserved`). Si las hay, ciérralas o quita el premio.
