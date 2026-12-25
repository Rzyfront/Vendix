# Informe de la aceptación de la entrega básica (u6-qa1, B1)

> Como dueño de una tienda que viene de otro sistema, quiero subir mis productos, clientes y proveedores en Excel y ver cuáles ya tengo, para empezar a trabajar en Vendix sin digitarlos y sin dañar lo que ya había.

Corrido el 25 de diciembre de 2026 en un portátil, con otros agentes usándolo a la vez. App real (`main.ts`, guards, colas y workers), Postgres y Redis desechables y S3 simulado. Cómo repetirlo: [`README.md`](README.md). Lo que falta de personas y de AWS: [`PUERTA-B1.md`](PUERTA-B1.md).

## Conclusión

**B1 cumple la aceptación.** Pasan los 26 casos del recorrido, los 6 de la compuerta, los 5 de retención y el de la base sin seed. Las dos mediciones de memoria de criterio quedan bajo 2.253 MiB (2,2 GiB): **1.936 MiB** (M1) y **1.771 MiB** (M2). Se hallaron tres defectos graves, ya corregidos y comprobados.

Antes de publicar en `main` faltan las personas y AWS ([`PUERTA-B1.md`](PUERTA-B1.md)). Quedan dos propuestas que no frenan B1: la búsqueda de repetidos en tiendas con muchos terceros (M5) y los proveedores con Ciudad y sin Dirección.

## Casos

En todos, el recuento de la pantalla suma lo recibido y la base tiene lo mismo, comprobado con SQL aparte.

| Caso | Qué hace la persona | Qué pasó |
|---|---|---|
| C00 | Crea la importación y sube el archivo, 5 veces | 5 de 5 subidas aceptadas (antes de corregir D1 fallaban casi todas) |
| C01 | Productos de Siigo, con títulos arriba | 7 creados, 3 categorías y la marca nuevas, precios con decimales exactos; el original se descarga idéntico |
| C02 | Clientes de Alegra, empresas con NIT | 30 prometidos, 30 creados, con su celular (D2 y D3 corregidos) |
| C02b | Clientes de un Excel propio, con cédula | 30 creados |
| C03 | Proveedores y stock en un mismo Excel | 4 proveedores y 6 productos; 6 asientos por 60.000, igual a lo mostrado y a la cuenta a mano (6 × 5 × 2.000) |
| C04 | Libro con Ventas y una hoja oculta | 17 filas = 3 creadas + 14 fuera de alcance |
| C05 | Un archivo solo con Ventas | 25 filas fuera de alcance; el archivo queda guardado |
| C06 | Todo repetido | 5 «ya existen»; ningún registro cambió |
| C07 | 500 productos y 12.000 ventas | 12.500 = 500 + 12.000; 500 asientos por 5.000.000; carga de 32 s |
| C08 | Código de barras y sin SKU | El código de barras queda de SKU |
| C09 | Proveedores solo con Nombre y NIT | Pregunta a qué módulo van, con Proveedores de primera opción, y no carga hasta responder; 5 proveedores y 0 clientes |
| C10 | Columna «Proveedor» sin NIT, categorías nuevas y «Cantidad» | 3 productos, 0 proveedores, 0 errores, con su aviso |
| C11 | Corrige y reintenta filas con error | Las corregidas entran; las ya creadas no se repiten |
| C12 | El servidor se cae a mitad de la segunda página | Queda «Incompleta» con 100 creados y 150 pendientes; «Continuar» termina en 250, sin duplicar |
| C13 | Variantes en una celda, con una cantidad que no dice de cuál | El producto queda creado y sin inventario, con el motivo; el recuento y su descarga traen las cifras escritas a mano |
| C14 | Hoja de existencias de productos ya cargados | 3 «ya existen» (`stock_of_existing`); existencias y asientos sin cambio |
| C15 | Clientes homónimos sin documento | 3 creados y 1 «ya existe» |
| C16 | Dos bodegas y «Cantidad» sin columna de bodega | Pregunta cuál y todo entra en esa |
| C17 | Crear o desactivar una bodega entre Revisar y Cargar | No carga (409), vuelve a preguntar la bodega; 0 productos, 0 existencias, 0 asientos |
| C18 | Quita uno de dos archivos antes de analizar | Solo carga el que queda |
| C19 | Quita uno ya analizado que pasaba del máximo | Antes no dejaba cargar (409); al quitarlo, analiza y carga el otro |
| C20 | `.xlsx` de más de 5 MB: enlace, subida directa y analizar | 900 creados; el original se descarga |
| C21 | Gerente y cajero | El gerente importa y no descarga ni elimina el original; el cajero no entra |
| C22 | Dos tiendas | Ni se ven ni se mezclan |
| C23 | Cliente que ya está en otra tienda de la organización | Sale como repetido, sin datos ajenos ni enlace |
| H1 | Base solo con migraciones, sin seed | El administrador y el gerente analizan. Al cargar productos responde 403: `store:products:create` solo lo crea el seed; en producción ya existe |

**Lo que B1 no debe dejar usar, llamando la API directamente**

| Caso | Resultado |
|---|---|
| G01 | PDF, foto, JSON, XML, ZIP, OFX, texto libre y dos disfrazados de Excel y CSV: 415 por el formulario y por el enlace directo |
| G02 | 22 destinos y movimientos de O2 a O4: 422 al crear, mover y cambiar |
| G03 | Deshacer: cerrado en la vista previa y al pedirlo; `available_actions` vacío |
| G04 | Platos y saldos en un libro: 3 filas fuera de alcance, 2 productos creados |
| G05 | La carga vieja de productos y de clientes responde igual que antes (D4) |
| G06 | `settings_imports` viene encendida en el `panel_ui` por defecto y el historial responde |
| Karma | 506 specs de la pantalla del importador, el menú y su filtro, en verde |

**Retención (dos conexiones reales)**

| Caso | Resultado |
|---|---|
| R01 | Tomada por otra conexión, el barrido la salta y no borra ninguna de sus 20 filas; al soltarla, la purga en la pasada siguiente. El recuento y el original siguen |
| R02 | «Continuar» contra la purga, 8 veces con distinto retraso: ganó 3 veces la purga (100 creados y 50 pendientes, cerrada) y 5 «Continuar» (150 creados). Nunca quedó a medias |
| R03 | 1.134 barridos durante una carga de 400 productos: no le quitaron nada |
| R04 | Un nombre de persona en el encabezado, la hoja, las celdas y filas con error: 0 apariciones en las tablas `import_*` tras purgar (sin contar `import_archive*`); antes estaba en 4 columnas |
| R05 | Una importación cancelada pierde sus filas en la primera pasada |

## Mediciones

M1, M2 y M3 se midieron en Node sin Jest, con el heap del worker de producción (2.048 MB). Es un solo proceso con la API, los workers y el cliente de la prueba.

| Qué | Medido | Límite | Lectura |
|---|---|---|---|
| **M1 · memoria con 10.000 productos y sus 10.000 asientos (criterio)** | **1.936 MiB** de pico; 1.536 antes de importar | 2.253 MiB | Cumple, quedan 317 |
| M1 · tiempo | 3,3 s de análisis y 10 min 39 s de carga; 10.000 asientos por 100.000.000, 0 descuadrados | — | Unos 940 productos por minuto |
| **M2 · 10.000 por cargar + 40.000 fuera de alcance (criterio)** | **1.771 MiB** de pico; 4,6 s de análisis y 10 min 33 s de carga | 2.253 MiB | Cumple, quedan 482 |
| M3 · 50.000 por cargar (informativo, u5-15) | Análisis: 22,6 s y 1.672 MiB. Primeros 5 minutos de carga: 4.600 productos y 1.758 MiB | — | Parcial: entera serían unos 54 minutos (calculado). Responder «Cantidad» tarda 25,6 s dentro de la petición, y el proxy corta a 60 |
| M4 · página de 100 productos con existencias | 6,9 s la mayor de 900 (M1 y M2) | 15 s | Quedan 8,1 s. En M3 una llegó a 8,3 s |
| M4 · página de 25 clientes nuevos | 6,6 s la mayor; 7,7 s en una tienda con 50.000 clientes; 9,4 s en una corrida con la máquina cargada | 8 s de presupuesto, 15 s de corte | Quedan 1,4 s, y con la máquina cargada se pasa: se cifra una clave por cliente. En un servidor lento quedarían filas por reintentar |
| M4 · abrir un borrador de 10.000 con inventario | 0,14 s | 2 s | Sin arreglo |
| M4 · editar una celda de Productos en ese borrador | 0,18 s | 2 s | Sin arreglo |
| M4 · responder la tarjeta de «Cantidad» o de bodega en ese borrador | 2,6 s y 2,5 s | — | Recalcula las 10.000 filas; pasa una vez por importación |
| **M5 · vista previa de 10.000 filas en una tienda con 50.000 clientes y 50.000 proveedores** | Clientes: 98 s, contra 3,5 s en una tienda vacía. 250 clientes y 9.750 proveedores: 96 s, contra 13 s. Cargar ese segundo archivo: 154 s, contra 123 s; la página mayor, 7,7 s | 15 s por página | Funciona: 10.000 de 10.000 creados en las dos tiendas. La espera es en segundo plano, pero es larga; ver abajo |
| M6 · «Continuar» con 50.000 ítems previos en la organización | 5,3 s, y 5,5 s sin ítems previos | — | **No hace falta índice** en `import_run_items` por organización |
| M7 · confirmar con 5 archivos de 25 MB | 0,3 s | 40 s | Sin red: falta en AWS |
| M7 · confirmar con 9 archivos de 50 MB y uno normal | 0,8 s; +378 MiB | 40 s | Sin red: falta en AWS. B1 no deja pasar de 25 MB por hoja ni de 150 MB en total |
| M7 · 3 descargas a la vez de un original de 50 MB | 0,45 s cada una; +151 MiB, y el cliente de la prueba guarda 150 en el mismo proceso | — | La API casi no suma memoria. Falta en AWS |
| M8 · hojas ocultas muy largas | Cargar y cerrar: 12,8 s con 1.000.000 de filas, 24,1 s con 2.000.000 y 54,8 s con 5.000.000 | 100 s | Ningún libro admitido queda en «cargando» en este equipo: el plazo se alcanzaría cerca de 9.000.000 y el lector rechaza lo que pase de 128 MB descomprimido (unos 5.100.000 filas mínimas). Un servidor la mitad de rápido lo rozaría |
| M9 · una subida que nunca llegó | HEAD 404: ese archivo sale con error y se puede quitar. HEAD 403: falla toda la importación (`analysis_infra`) | — | Falta comprobar en AWS que responde 404 |

**Búsqueda de repetidos en tiendas con muchos terceros (M5).** Con 50.000 clientes y 50.000 proveedores ya guardados, la vista previa de 10.000 filas pasa de segundos a cerca de minuto y medio. No falla ni pierde filas, y corre en segundo plano.

¿Lo arreglan unos índices? No, según M5b: 2.000 filas en una tienda con 50.000 de cada uno, con índices sobre las expresiones que usa `match/import-existing.reader.ts`, creados solo en la base desechable.

| Vista previa de 2.000 filas | Sin índices | Con índices |
|---|---|---|
| Clientes | 20,8 s | 20,2 s |
| Proveedores | 11,8 s | 12,1 s |

**No se recomiendan esos índices.** Falta saber qué consulta se lleva el tiempo; lo resuelve u5-24, antes de encender la IA para todos. No frena B1.

## Defectos

| | Qué veía la persona | Estado |
|---|---|---|
| D1 | Elegía su Excel y la subida fallaba con «La importación cambió de estado». Crear la importación encolaba un análisis sin archivos y el worker la dejaba fallida. Era una carrera: falló en 11 de 12 intentos | Corregido en `f669b25e63`; C00 lo comprueba |
| D2 | Las empresas de Alegra salían «30 nuevos, 0 errores» y al cargar fallaban las 30 (`missing_legal_name`) | Corregido en `72b94951ff`; C02 lo comprueba |
| D3 | El celular de Alegra se perdía sin aviso cuando «Teléfono 1» venía vacío | Corregido en `72b94951ff`; C02 lo comprueba |

Sin corregir, para decidir:

- **Proveedor con Ciudad y sin Dirección:** toda la fila queda con error («indica tanto la dirección como la ciudad», `suppliers-import-target.adapter.ts:587`). Un Excel con Nombre, NIT y Ciudad es muy común y no entraría ninguna fila. Propuesta: crear el proveedor sin dirección y avisarlo.
- **Contactos de Alegra:** clientes y proveedores vienen en la misma hoja y todos entran como clientes (decisión de u2-12).
- **«Ver» de la importación en curso** es un enlace `text-xs` sin área táctil (`import-module-notice.component.ts:52`). Está en la lista de la puerta.
