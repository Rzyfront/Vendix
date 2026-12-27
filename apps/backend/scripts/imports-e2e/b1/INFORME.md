# Informe de la aceptación de la entrega básica (u6-qa1, B1)

> Como dueño de una tienda que viene de otro sistema, quiero subir mis productos, clientes y proveedores en Excel y ver cuáles ya tengo, para empezar a trabajar en Vendix sin digitarlos y sin dañar lo que ya había.

Corrido el 25 de diciembre de 2026 en un portátil, con otros agentes usándolo a la vez. **El recorrido, retención, M1 y M2 se repitieron de 20:11 a 20:51 sobre `c96994556f` (u6-33)**; esas son las cifras de sus tablas. La compuerta es anterior: junto con el recorrido y retención de esa hora, se corrió de 13:35 a 13:50 sobre el commit `cf39ab021d`, que trae la integración hasta `30c34c853d` («Dividir», u2-10, incluida). Retención se repitió de 15:29 a 15:33 sobre `ae9d9d619d` (u6-32). H1, M4E, M8 y M9 son de las 11:00, sobre `60422118b5`. Karma y las demás mediciones son de esa misma mañana, anteriores a unir u4-08, u3-19, u4-03 y u2-10; M3 y M4 también son anteriores a `7434691f6f`, que cambió el adaptador de productos. La evidencia de cada caso está en [`EVIDENCIA.jsonl`](EVIDENCIA.jsonl). App real (`main.ts`, guards, colas y workers), Postgres y Redis desechables y S3 simulado. Cómo repetirlo: [`README.md`](README.md). Lo que falta de personas y de AWS: [`PUERTA-B1.md`](PUERTA-B1.md).

## Conclusión

**Los defectos D1 a D5 están corregidos.** En la última corrida pasaron los 32 casos del recorrido y los 6 de retención, y ningún producto quedó sin inventario por falta de tiempo. La compuerta (8 de 8) y la base sin seed (H1) pasaron antes, en los commits que dice el párrafo de arriba, y no se repitieron.

| Corrida del recorrido | Commit | Resultado | Máquina |
|---|---|---|---|
| Terminó a las 12:08 | `765b750d15` | 32 de 32 | Compartida; no se anotó la carga. Páginas de C07: 3,3 a 4,0 s en existencias |
| 13:42 a 13:50 | `cf39ab021d` | **31 de 32, C07 en rojo por D5** | Muy cargada: 21 a 26 % de memoria libre mientras esperaba su turno, y carga de 10 a 11 dos minutos después de terminar |
| 20:11 a 20:17 | `c96994556f` (u6-33) | **32 de 32**, con C20 exigiendo también su inventario | Compartida, menos cargada que a las 13:42: carga de 4 a 5 al terminar |

**Esa última corrida no tuvo la máquina tan cargada como la del rojo**, así que por sí sola no prueba que D5 esté corregido. Lo prueban los casos de servidor lento de `import-apply.products.postgres.spec.ts`: escriben en un Postgres real con un reloj simulado, que avanza lo que tardaría en un servidor lento cada fila de existencias, y fallan con el código anterior.

Las dos mediciones de memoria de criterio quedan bajo 2.253 MiB (2,2 GiB): **1.490 MiB** (M1) y **1.622 MiB** (M2).

**D4 (u6-32, 25-dic).** Si la carga se corta a mitad de una página y nadie pulsa «Continuar» en 7 días, la importación se cierra diciendo todo lo que quedó creado: 150 en el recuento y 150 en el catálogo. Los 50 de la página cortada salen como creados sin existencias.

**D5 (u6-33, 25-dic).** Con el servidor lento, a una página de 100 productos se le acababan los 13 s que tiene para las existencias. En la corrida de las 13:35 pasó en 5 de las 6 cargas grandes: **834 de 2.300 productos quedaron sin inventario**, con un motivo que no era el verdadero. Ahora la página es de 50 y las existencias que no alcanzan se parten. Si aun así falta tiempo, la pantalla dice «No alcanzó el tiempo para cargar su cantidad», y la fila, cuál producto es.

Antes de publicar en `main` faltan las personas y AWS ([`PUERTA-B1.md`](PUERTA-B1.md)). Quedan dos propuestas que no frenan B1: la búsqueda de repetidos en tiendas con muchos terceros (M5) y los proveedores con Ciudad y sin Dirección.

## Casos

En todos, cuando la importación termina, el recuento de la pantalla suma lo recibido y la base tiene lo mismo, comprobado con SQL aparte. Hay una salvedad: mientras una carga cortada espera «Continuar» (C12), en la base hay más productos de los que dice el recuento. Si a una página lenta no le alcanza el tiempo (D5), el recuento de productos sí cuadra: lo que falta es el inventario, y lo dice.

| Caso | Qué hace la persona | Qué pasó |
|---|---|---|
| C00 | Crea la importación y sube el archivo, 5 veces | 5 de 5 subidas aceptadas (antes de corregir D1 fallaban casi todas) |
| C01 | Productos de Siigo, con títulos arriba | 7 creados, 3 categorías y la marca «Granero» nuevas (las dos cosas, comprobadas en la base), precios con decimales exactos; el original se descarga idéntico |
| C02 | Clientes de Alegra, empresas con NIT | 30 prometidos, 30 creados, con su celular (D2 y D3 corregidos) |
| C02b | Clientes de un Excel propio, con cédula | 30 creados |
| C03 | Proveedores y stock en un mismo Excel | 4 proveedores y 6 productos; 6 asientos por 60.000, igual a lo mostrado y a la cuenta a mano (6 × 5 × 2.000) |
| C04 | Libro con Ventas y una hoja oculta | 17 filas = 3 creadas + 14 fuera de alcance |
| C05 | Un archivo solo con Ventas | 25 filas fuera de alcance; el archivo queda guardado |
| C06 | Todo repetido | 5 «ya existen»; ningún registro cambió |
| C06b | 3 clientes con dirección y 2 proveedores que ya están; el archivo trae otro nombre, teléfono, correo, dirección y ciudad | 5 «ya existen» (por documento, correo, código o NIT). Clientes, sus direcciones, proveedores y las suyas quedan idénticos, y no aparece ninguno nuevo |
| C07 | 500 productos y 12.000 ventas | 12.500 = 500 + 12.000. Los 500 con su inventario: 2.500 unidades y 500 asientos por 5.000.000; 49,6 s de carga. A las 13:45, antes de u6-33, salió en rojo: solo 261 recibieron inventario (D5) |
| C08 | Código de barras y sin SKU | El código de barras queda de SKU |
| C09 | Proveedores solo con Nombre y NIT | Pregunta a qué módulo van, con Proveedores de primera opción, y no carga hasta responder; 5 proveedores y 0 clientes |
| C10 | Columna «Proveedor» sin NIT, categorías nuevas y «Cantidad» | 3 productos, 0 proveedores, 0 errores, con su aviso |
| C11 | Corrige y reintenta filas con error | Las corregidas entran; las ya creadas no se repiten |
| C12 | La carga se corta a mitad de la cuarta página, de 50: se simula con un error dentro del proceso, que pierde la transacción y desde ahí no vuelve a escribir. No se mata el proceso | Queda «Incompleta»: el recuento dice 150 creados y 100 pendientes, pero la base ya tiene **200** productos. Los 50 de la página cortada existen, sin inventario, y salen como pendientes. «Continuar» los reconoce y termina en 250, sin duplicar, con sus existencias y asientos: ahí cuadra |
| C13 | Variantes en una celda, con una cantidad que no dice de cuál | El producto queda creado y sin inventario, con el motivo; el recuento y su descarga traen las cifras escritas a mano. Es una exclusión prevista (`multi_variant_cell`): aquí no se provocó un fallo real del ajuste de inventario, como `stock_busy`; ese lo cubren `import-apply.products.postgres.spec.ts` e `import-apply.interrupted.postgres.spec.ts` |
| C14 | Hoja de existencias de productos ya cargados | 3 «ya existen» (`stock_of_existing`); 15 unidades y 3 asientos por 30.000, igual que antes |
| C15 | Clientes homónimos sin documento | 3 creados y 1 «ya existe» |
| C16 | Dos bodegas y «Cantidad» sin columna de bodega | Pregunta cuál y todo entra en esa |
| C17 | Crear o desactivar una bodega entre Revisar y Cargar | No carga (409), vuelve a preguntar la bodega; 0 productos, 0 existencias, 0 asientos. El caso ya exige justo eso |
| C18 | Quita uno de dos archivos antes de analizar | Solo carga el que queda |
| C19 | Quita uno ya analizado que pasaba del máximo | Antes no dejaba cargar (409); al quitarlo, analiza y carga el otro |
| C20 | `.xlsx` de más de 5 MB: enlace, subida directa y analizar | 900 creados, todos con su inventario: 4.500 unidades y 900 asientos por 9.000.000; el original se descarga. Hasta u6-33 el caso no exigía el inventario |
| C21 | Gerente y cajero | El gerente importa y no descarga ni elimina el original; el cajero no entra |
| C22 | Dos tiendas | Ni se ven ni se mezclan. El dueño de la otra tienda recibe 404 al ver, confirmar, editar una celda, cambiar el módulo, quitar el archivo y cancelar; la importación queda idéntica y su dueño sí la edita y la carga |
| C23 | Cliente que ya está en otra tienda de la organización | Sale como repetido. Antes de subir el archivo se cambian el nombre y el teléfono en la otra tienda: ni esos datos ni el id del cliente aparecen en las filas, en el resultado ni en la importación |
| C24 | Cuatro CSV de Windows (`;`, tildes en Windows-1252, «4.500,50» y una celda con `;` y comillas): productos, existencias, clientes y proveedores | 10 recibidas, 10 creadas; tildes, precios y costos exactos; 3 asientos por 1.064.006, igual a la cuenta a mano; los 4 originales se descargan idénticos |
| C25 | `.xls`, `.tsv`, `.txt` con «\|» y texto pegado, cada uno en su tienda | 2 de 2 creados en cada uno, con precio, costo, existencias, asientos y original correctos |
| H1 | Base solo con migraciones, sin seed | El administrador y el gerente analizan. Al cargar productos responde 403: `store:products:create` solo lo crea el seed; en producción ese permiso debería existir, pero aquí no se comprobó. `migrate deploy` no corre sobre una base vacía: `preparar.sh` pone a mano las filas mínimas que esperan tres migraciones viejas (una organización, dos tiendas y dos categorías de ayuda), y ningún permiso ni rol. Repetido a las 11:11, después de D1, D2 y D3 |

**Lo que B1 no debe dejar usar, llamando la API directamente**

| Caso | Resultado |
|---|---|
| G01 | PDF, foto, JSON, XML, ZIP, OFX, texto libre y dos disfrazados de Excel y CSV: 415 por el formulario; los seis primeros, también por el enlace directo. No se probaron `.ods`, `.docx`, `.jpg`, `.webp`, `.heic`, `.qfx` ni `.mt940`: leído en el código, solo pasan las cinco extensiones de la lista de B1 |
| G02 | 22 destinos apagados: 422 al crear la importación desde ese módulo, al mover una tabla, al crear una tabla y al responder con ellos la tarjeta del módulo. Los 5 movimientos que cambian lo que ya existe: 422 al crear la importación y al mover o cambiar la tabla. Además, la tarjeta de movimiento de una hoja de existencias rechaza «conteo» y «ajuste» (422). Ninguna importación ni tarjeta cambió |
| G03 | Deshacer: cerrado en la vista previa y al pedirlo; `available_actions` vacío |
| G04 | Balance de prueba y empleados en un libro: 3 filas fuera de alcance, 2 productos creados |
| G05 | La carga vieja de productos crea y actualiza, la de clientes crea, y las tres plantillas (también la de ajustes) se descargan (decisión D4 de Rafael, no el defecto D4). No se comparó con una respuesta anterior ni se cargaron ajustes por la vía vieja. Tampoco se miró el inventario: el producto enviado con `stock_quantity: 6` queda con 0 existencias. Leído en el código, `products-bulk.service.ts` solo cambia frente a `develop` en cómo busca marca y categoría, no en el inventario. **Los ajustes viejos sí cambiaron:** la rama toca `inventory-adjustments-bulk.service.ts` e `inventory-adjustments.service.ts`. Leído en el código, lo nuevo son opciones que solo usa el importador y, sin ellas, queda el comportamiento de antes; aquí no se cargó ningún ajuste para comprobarlo |
| G06 | `settings_imports` viene encendida en el `panel_ui` por defecto y el historial responde |
| G07 | «Reanudar IA» (409 `ai_off`), ver un deshacer (409 `undo_off`) y «Dividir en 2» (409 `split_off`): cerradas. Llevar líneas al asistente, marcarlas entregadas y registrar un documento recibido: 404, porque esas rutas todavía no están registradas en la app. La importación sigue lista e intacta |
| G08 | Un Excel real del chat de Vex: 409 `vex_off`, sin crear ningún archivo. Con el alcance de O5 encendido, la misma llamada responde 201: lo único que lo frena es la compuerta (`f99cb7a655`) |
| Karma | 506 de 506 el 25-dic a las 07:47: la pantalla del importador, el lanzador «Importar», el menú y su filtro. Es anterior a unir u4-08, u3-19, u4-03 (que cambió la pantalla de Revisar) y u2-10: la pantalla de hoy no se volvió a correr aquí. El comando está en el [`README.md`](README.md) |

**Retención (dos conexiones reales)**

| Caso | Resultado |
|---|---|
| R01 | Tomada por otra conexión, el barrido la salta y no borra ninguna de sus 20 filas; al soltarla, la purga en la pasada siguiente. El recuento y el original siguen |
| R02a | La purga y «Continuar» encuentran a la vez una importación cortada, y **entra primero la purga**. «Continuar» recibe 409 y la importación queda cerrada con 150 creados y 0 pendientes; en la base hay 150 productos, cada uno con su ítem. Los 50 de la página cortada salen sin existencias, y la importación dice cuáles son. El cierre no escribió productos, existencias ni asientos: 100 filas con inventario antes y después |
| R02b | Lo mismo, y **entra primero «Continuar»**: 200, termina con 150 creados y los 150 con inventario, y el barrido no la cierra ni le quita nada |
| R03 | 1.402 barridos durante una carga de 400 productos: terminan los 400 con su inventario y ninguna fila pierde nada por la purga |
| R04 | Un nombre de persona en la hoja, un encabezado y las celdas, también de una fila con error: 0 apariciones en las tablas `import_*` tras purgar (sin contar `import_archive*`); antes estaba en 4 columnas: `import_tables.locator`, `import_tables.column_map` y `data` y `raw` de `import_staging_rows`. El nombre **nunca llegó** a `import_decisions` ni a los mensajes de error, así que ahí el 0 no prueba que la purga los limpie |
| R05 | Una importación cancelada pierde sus filas en la primera pasada |

Pasaron los 6 en una sola corrida, repetida para u6-33 (20:17 a 20:21, commit `c96994556f`) y antes para u6-32 (15:29 a 15:33, `ae9d9d619d`). La de las 13:35, sobre `cf39ab021d`, también pasó los 6, pero con D4 anotado como defecto conocido en R02a y con D5 en R02a, R02b y R03.

**Cómo se fuerza el orden en R02.** Otra conexión toma la fila de la importación; la primera operación llega a esperarla, la segunda se pone detrás, y al soltarla Postgres las deja pasar en ese orden. No depende de retrasos. Las existencias y los asientos se comparan con las filas que sí recibieron su inventario, y a las demás se les exige el aviso `stock_not_loaded`: al corte, en la fila, antes de purgar; al final, en el recuento.

**Corridas anteriores que salieron en rojo, y por qué:**

- 08:33, R04: encontró borradores sin vencer de corridas anteriores en la misma base, que limpia otro servicio; no era una fuga. Desde entonces usa nombres propios de cada corrida.
- 12:41, R02 y R03: los ocho intentos de R02 pasaron su límite de 180 s, y el corte que R02 había dejado puesto tumbó la carga de R03. Era un error de la prueba: ahora el corte solo alcanza a su importación, y R02 tiene 10 minutos por caso.
- 12:42, R02: una página se quedó sin tiempo para las existencias. Es D5, abajo. R02 ya no falla por eso: comprueba que cada fila sin inventario lo diga.

## Mediciones

M1, M2 y M3 se midieron en Node sin Jest, con el heap del worker de producción (2.048 MB). Es un solo proceso con la API, los workers y el cliente de la prueba.

**Reserva sobre la memoria:** es el RSS de macOS, con la máquina cargada. macOS comprime memoria y el RSS puede salir más bajo de lo que pediría Linux; por eso las cifras de M1 y M2 cambian tanto de una corrida a otra, y la baja frente a la mañana no se le puede atribuir a u6-33. M1 y M2 son del código de u6-33; M3 es anterior. La cifra que decide es la del contenedor del worker, que está pendiente en [`PUERTA-B1.md`](PUERTA-B1.md).

| Qué | Medido | Límite | Lectura |
|---|---|---|---|
| **M1 · memoria con 10.000 productos y sus 10.000 asientos (criterio)** · 25-dic 20:37, `c96994556f` | **1.490 MiB** de pico; 1.301 antes de importar | 2.253 MiB | Cumple, quedan 763. Antes de u6-33: 1.936 |
| M1 · tiempo | 4,0 s de análisis y 15 min 33 s de carga; 10.000 asientos por 100.000.000, 0 descuadrados, 0 sin inventario | — | Unos 640 productos por minuto. Antes, 10 min 39 s; ver «Tiempo de carga» |
| **M2 · 10.000 por cargar + 40.000 fuera de alcance (criterio)** · 25-dic 20:51, `c96994556f` | **1.622 MiB** de pico; 5,5 s de análisis y 13 min 52 s de carga; 0 sin inventario | 2.253 MiB | Cumple, quedan 631. Antes de u6-33: 1.771 y 10 min 33 s |
| M3 · 50.000 por cargar (informativo, u5-15) | Análisis: 22,6 s y 1.672 MiB. Primeros 5 minutos de carga: 4.600 productos y 1.758 MiB | — | Parcial. **Entera la midió u5-15 el 27-dic: 38,4 min**, no los 54 que se habían calculado aquí; ver [`MEDICION-CARGA.md`](MEDICION-CARGA.md). Responder «Cantidad» tarda 25,6 s dentro de la petición, y el proxy corta a 60 |
| M4 · página de 50 productos con existencias (u6-33) | 8,7 s la mayor en M1 y 6,8 s en M2, de 600 transacciones cada una, unas 3 por página | **13 s** para las existencias, 15 s de corte | Quedan 4,3 s hasta los 13. Con páginas de 100 la mayor fue de 6,9 s, y de 8,3 s en M3, en corridas de la mañana; con la máquina cargada, a las 13:35, no alcanzó en 10 páginas |
| M4 · página de 25 clientes nuevos | 6,6 s la mayor; 7,7 s en una tienda con 50.000 clientes; 9,4 s en una corrida con la máquina cargada (07:01, guardada en la evidencia) | 8 s de presupuesto, 15 s de corte | Quedan 1,4 s, y con la máquina cargada se pasa: se cifra una clave por cliente. En un servidor lento quedarían filas por reintentar. **Arreglo propuesto:** bajar la página de 25 a 10 clientes; lo hace u5-23. El caso solo falla desde los 15 s |
| M4 · abrir un borrador de 10.000 con inventario | 0,14 s | 2 s | Sin arreglo |
| M4 · editar una celda de Productos en ese borrador | 0,18 s | 2 s | Sin arreglo. Ese libro no trae hoja de existencias; el caso caro es el siguiente |
| **M4E · editar una celda de Productos con 5.000 productos y 5.000 existencias en hojas aparte** | 0,68 s el nombre, 0,68 s el código y 0,10 s una cantidad | 2 s | Sin arreglo. Sí se revalida la otra hoja: al cambiar un código, su fila de existencias pasa a error y los asientos bajan de 5.000 a 4.999; al devolverlo, vuelven a 5.000 |
| M4 · responder la tarjeta de «Cantidad» o de bodega en ese borrador | 2,6 s y 2,5 s | — | Recalcula las 10.000 filas; pasa una vez por importación |
| **M5 · vista previa de 10.000 filas en una tienda con 50.000 clientes y 50.000 proveedores** | Clientes: 98 s, contra 3,5 s en una tienda vacía. 250 clientes y 9.750 proveedores: 96 s, contra 13 s. Cargar ese segundo archivo: 154 s, contra 123 s; la página mayor, 7,7 s | 15 s por página | Funciona: 10.000 de 10.000 creados en las dos tiendas. La espera es en segundo plano, pero es larga; ver abajo |
| M6 · «Continuar» con 50.000 ítems previos en la organización | 5,3 s, y 5,5 s sin ítems previos | — | **No hace falta índice** en `import_run_items` por organización |
| M7 · confirmar con 5 archivos de 25 MB | 0,3 s | 40 s | Sin red: falta en AWS |
| M7 · confirmar con 9 archivos de 50 MB y uno normal | 0,8 s; +378 MiB | 40 s | Sin red: falta en AWS. B1 no deja pasar de 25 MB por hoja ni de 150 MB en total |
| M7 · 3 descargas a la vez de un original de 50 MB | 0,45 s cada una; +151 MiB, y el cliente de la prueba guarda 150 en el mismo proceso | — | La API casi no suma memoria. Falta en AWS |
| M8 · hojas ocultas muy largas | «Cargar» entero, con el cierre: 12,7 s con 1.000.000 de filas, 29,1 s con 2.000.000 y 63,1 s con 5.000.000. Las tres terminan completas y con el recuento cuadrado | 100 s | **Con un solo libro**, el plazo se alcanzaría cerca de 8.000.000 de filas (calculado), y el lector rechaza lo que pase de 128 MB descomprimidos por libro. Esas filas son las más cortas posibles (26 bytes cada una; caben unos 5.100.000). **Con filas como las que escribe Excel el tope llega mucho antes:** un libro de 15,8 MB con 2.000.000 de filas ocultas de una sola celda terminó en `file_unreadable` y no se pudo cargar nada. Cada fila ocupa unos 89 bytes, unos 177 MB en total; el tope llegaría cerca de 1.500.000 (calculado). Con 500.000 (4 MB) sí cargó, en 8,2 s. Pero el plazo es por importación y caben 10 archivos: dos libros de 5.000.000 de filas mínimas podrían pasarlo y dejarla en «cargando», con los datos ya cargados (deducido, no probado). Es el límite ya aceptado para B1 |
| M9 · una subida que nunca llegó | HEAD 404: ese archivo sale con error, se quita y el otro se carga (2 de 2). HEAD 403: falla toda la importación (`analysis_infra`), sin cargar nada | — | Falta comprobar en AWS que responde 404 |

**Tiempo de carga (M1 y M2).** Tardan un 46 % y un 31 % más que en la mañana. El tamaño de página explica solo una parte pequeña. Para separarlo se cargaron 400 productos 8 veces seguidas, alternando páginas de 50 y de 100 con el código de u6-33 (25-dic, 21:13). En las cuatro últimas, las más parejas, las de 50 tardaron 18,9 y 19,6 s, y las de 100, 18,6 y 18,0: un 5 % más. En las cuatro primeras la máquina varió demasiado para comparar (de 20,8 a 38,0 s). El resto no se aisló: puede ser la máquina, compartida, o los cambios unidos entre las dos mediciones. **Aislado el 27-dic (u5-15),** con la misma máquina, corridas alternadas de 400 productos y el worker en contenedor: el código de esa mañana (`f669b25e63`, páginas de 100) tardó 12,0 s de media en 4 cargas; el actual, 13,4 s en 8, un 12 % más; y el actual con páginas de 100, 12,6 s en 4. Cerca de la mitad de esa diferencia es el tamaño de página; con 400 productos, el resto del 46 % y del 31 % no se reproduce. Aquellas cifras son de 10.000: una lentitud que solo aparezca con volumen no queda descartada, y la causa de ese resto sigue sin probarse. Las cargas varían entre sí de 11,1 a 16,3 s, así que diferencias de pocos puntos no son concluyentes.

**Búsqueda de repetidos en tiendas con muchos terceros (M5).** Con 50.000 clientes y 50.000 proveedores ya guardados, la vista previa de 10.000 filas pasa de segundos a cerca de minuto y medio. No falla ni pierde filas, y corre en segundo plano. Mide **el tiempo de buscar, no que encuentre**: los NIT del archivo (800 millones) no se cruzan con los guardados (700 millones), así que las 10.000 filas son nuevas. Que los repetidos se encuentran lo prueban C06, C06b y C23, con pocos registros. **Tampoco mide el aviso de NIT repetido dentro del archivo** (`tax_id_repeated_in_file`): su consulta corre dentro de esos tiempos, pero ningún NIT se repite, así que el aviso nunca sale. Lo mide u5-24.

¿Lo arreglan unos índices? No, según M5b: 2.000 filas en una tienda con 50.000 de cada uno, con índices sobre las expresiones que usa `match/import-existing.reader.ts`, creados solo en la base desechable.

| Vista previa de 2.000 filas | Sin índices | Con índices |
|---|---|---|
| Clientes | 20,8 s | 20,2 s |
| Proveedores | 11,8 s | 12,1 s |

**No se recomiendan esos índices.** No se corrió un `EXPLAIN`, así que no se sabe si Postgres llegó a usarlos, por qué no ayudan ni qué consulta se lleva el tiempo; lo resuelve u5-24. No frena B1.

## Defectos

| | Qué veía la persona | Estado |
|---|---|---|
| D1 | Elegía su Excel y la subida fallaba con «La importación cambió de estado». Crear la importación encolaba un análisis sin archivos y el worker la dejaba fallida. Era una carrera: falló en 11 de 12 intentos | Corregido en `f669b25e63`; C00 lo comprueba |
| D2 | Las empresas de Alegra salían «30 nuevos, 0 errores» y al cargar fallaban las 30 (`missing_legal_name`) | Corregido en `72b94951ff`; C02 lo comprueba |
| D3 | El celular de Alegra se perdía sin aviso cuando «Teléfono 1» venía vacío | Corregido en `72b94951ff`; C02 lo comprueba |
| D4 | Un gerente carga 150 productos y el servidor se cae a mitad de una página. Si nadie pulsa «Continuar» en 7 días, la importación queda terminada con «100 creados, 50 pendientes», y ya no se puede continuar. Pero en su catálogo hay **150**: esos 50 existen sin existencias, sin asiento y sin nada que los una a la importación | Corregido en `ae9d9d619d` (u6-32); R02a lo comprueba |
| D5 | Cargaba productos con cantidad mientras el servidor iba lento. Los productos quedaban creados, pero hasta 100 por página sin inventario ni asiento. La pantalla decía cuántos eran, con el motivo «Otra operación estaba usando el producto en ese momento», que no era cierto: se acabó el tiempo | Corregido en `de09e8cbad` (u6-33); lo comprueban `import-apply.products.postgres.spec.ts`, C07 y C20 |

**D4, causa y arreglo.** Los productos de una página se guardan antes que la transacción que registra sus ítems, sus existencias y sus asientos. «Continuar» reconocía lo que quedó de la página cortada (`page_mark`), pero el cierre automático solo cambiaba el estado. Ahora `ImportRunControlService.closePartial` los reconoce en la misma transacción, con la función que ya usaban «Continuar» y «Deshacer». Si eso falla, la importación no se cierra ni pierde sus filas, y la pasada siguiente lo intenta otra vez.

**D4, lo que sigue igual.** El cierre no carga existencias: a esos productos se les pone el inventario a mano, porque al volver a subir el archivo B1 los toma como «ya existen». Un registro al que la persona le cambió otros datos (el nombre, el precio), o que no se distingue de otro, queda como error por revisar y no cuenta como creado. **Si le cambió el SKU o lo archivó, no hay ese aviso:** el cierre ya no lo encuentra, y la fila queda como sin cargar.

**D5, qué pasaba.** Las dos veces, con otros procesos pesados en la máquina:

| Carga | Creados | Sin inventario |
|---|---|---|
| R02, revisión 3b (12:42) | 100 | 90 |
| R02a (13:36) | 100 | 90 |
| R02b (13:37) | 150 | 91 |
| R03 (13:38) | 400 | 338 |
| C07 (13:45) | 500 | 239 |
| C12 (13:46) | 250 | 0 |
| C20 (13:48) | 900 | 76 |

En todas, el recuento decía cuántos eran, con el motivo `stock_busy`, aunque nadie más usaba esos productos.

**No lo trajo la última unión.** Con el mismo commit, las páginas normales de C20 escribieron sus existencias en 3,1 a 4,8 s, y las de la mañana en 2,8 a 4,3. En casi todas las que fallaron, guardar los 100 productos, que va antes, también tardó más: de 4,2 a 8,2 s, contra 1,3 a 3,7.

**D5, causa** (leída en el `import-apply.runner.ts` de entonces y confirmada en la base). De las 315 filas sin inventario de C07 y C20, 297 guardan el aviso «no alcanzó el tiempo para cargar su cantidad». Las otras 18 dicen «otra operación estaba usando el producto»: el código daba ese mismo mensaje cuando el tiempo se acababa con una fila a medias. El resumen juntaba las dos en `stock_busy` y mostraba solo la segunda frase. La transacción de una página dura como mucho 15 s y deja de escribir existencias a los 13 (`STOCK_BUDGET_MS`); eso no cambió. Las 100 se escribían en un solo bloque: si no alcanzaba, el bloque se deshacía entero y se repetía fila por fila con el tiempo que quede. Alcanzó para entre 9 y 32 de cada 100.

**D5, arreglo.**

- **Página de 50** si la tabla de productos trae «Cantidad»; las demás siguen en 100. En las páginas lentas, guardar 100 productos tomó hasta 8,2 s y dejaba 4,8 s de los 13, justo lo que tardaban las existencias en una página normal (3,1 a 4,8 s). Con la mitad de filas, esa misma página gasta unos 4,1 s en guardar y deja 8,9 para unas existencias que a ritmo normal piden 2,4: aguanta que vayan más de tres veces más lentas (calculado). Bajar a 25 daría más margen y duplicaría otra vez las páginas; no hizo falta.
- **Las existencias van por partes.** Las primeras filas miden el ritmo del servidor; las partes siguientes solo se intentan si caben en el tiempo que queda, y la que no cabe se divide en mitades. Lo que ya entró no se repite. Cada fila cuesta casi lo mismo en una parte de 25 (17 ms) que en una de 50 (16 ms), medido a las 21:13.
- **Cada motivo dice lo que pasó:** `stock_no_time` si faltó tiempo, también con una fila a medias, y `stock_busy` solo si otra operación tenía el producto. Las importaciones ya cerradas conservan el motivo que guardaron.
- **Una importación empezada con páginas de 100** se puede continuar, y la página que quedó cortada se reconoce entera (`import-apply.interrupted.postgres.spec.ts`).

**D5, lo que sigue igual.** Un servidor bastante más lento todavía puede dejar productos sin inventario. Volver a subir el archivo no lo arregla, porque B1 los toma como «ya existen»: la pantalla manda a cargarlos en Inventario → Ajustes → Carga con plantilla. **Falta saber qué tan rápido es el servidor de producción:** el ritmo real lo mide u5-15.

Sin corregir, para decidir:

- **Proveedor con Ciudad y sin Dirección:** toda la fila queda con error («indica tanto la dirección como la ciudad», `suppliers-import-target.adapter.ts:587`). Un Excel con Nombre, NIT y Ciudad es muy común y no entraría ninguna fila. Propuesta: crear el proveedor sin dirección y avisarlo; lo hace u5-23.
- **Contactos de Alegra:** clientes y proveedores vienen en la misma hoja y todos entran como clientes (decisión de u2-12).
- **«Ver» de la importación en curso** es un enlace `text-xs` sin área táctil (`import-module-notice.component.ts:52`). Está en la lista de la puerta.
