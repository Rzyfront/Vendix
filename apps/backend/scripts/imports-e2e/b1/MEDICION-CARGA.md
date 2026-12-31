# Medición de carga del importador (u5-15)

> Como dueño de una tienda grande que viene de otro sistema, quiero subir mis 50.000 productos, clientes o saldos y que terminen de cargar, para no partir mis archivos ni quedarme esperando sin saber si algo falló.

**Resultado vigente (28-dic): el peor escenario cabe en el tope de 2.253 MiB.** Con el código final de u5-48, seis corridas: 2.069, 2.113 y 2.087 MiB con 4 cargas a la vez; 2.078, 2.091 y 2.127 con 2. La más alta deja 126 MiB libres. Con u5-56 y u5-38 se repitió: 2.118 MiB y **12.000 de 12.000 productos con su inventario**. Ver [Memoria después de u5-48](#memoria-después-de-u5-48).

**Cargar y deshacer 50.000 productos ya cabe en 30 minutos** (29-dic, u5-38): 22 y 21,4 minutos, con la vista previa del deshacer en 10,2 s. Ver [Productos después de u5-38](#productos-después-de-u5-38). **Clientes sigue sin cumplir:** cifrar una clave por cliente ocupa el 89 % del tiempo.

**Saldos y numeración:** ya se cumplen con u5-37 (27-dic). Ver [Saldos y cartera después de u5-37](#saldos-y-cartera-después-de-u5-37).

**Lo que sigue es la medición original de u5-15, antes de esos dos arreglos.** Con los límites de producción, el peor escenario mataba el worker por memoria. «Reemplazar» 50.000 saldos lo mataba sin otra carga corriendo: una corrida con los límites de producción y dos con el heap bajado a 1.536 MB, las tres con el worker muerto.

Ocho límites no se cumplían y uno no se midió:

| Objetivo | Medido |
|---|---|
| Memoria < 2.253 MiB en el peor escenario | Worker muerto con 4 y con 2 cargas a la vez, y otra vez ② con 4 |
| Cargar 50.000 en 30 min | Productos, 38,4 min. **Clientes, 161 min: calculado** desde 3.000, no medido |
| Deshacer 50.000 en 30 min | Productos, 35,8 min |
| Que deshacer 50.000 saldos termine | **Falló en una de dos corridas:** a los 18,3 s quedó `failed` y los saldos siguieron ahí. En la otra terminó en 12 s. ② No medido: el worker murió antes |
| Ver qué se va a deshacer antes de que el proxy corte (60 s) | **79,4 s** con 50.000 productos: la persona no podría empezar el deshacer |
| Analizar 50.000 en 3 min | Productos y saldos sí; clientes, 308 s en una corrida y vencido a los 600 s en otra |
| Otra carga contable espera 5 s o menos por la numeración | 15,4 s |
| Un asiento manual durante una carga contable espera 2 s o menos y no choca de número | Falló tras 16,4, 21,4 y 24,3 s en las tres corridas en que el worker murió; en la primera ronda, un choque por corrida |
| **Leer con IA un PDF escaneado de 50 páginas** | **No medido.** Ver abajo |

- Cómo repetirlo: [`README.md`](README.md), «Medición de carga». Evidencia, una línea por medición, con el código, el heap del worker y las cargas a la vez: [`EVIDENCIA-CARGA.jsonl`](EVIDENCIA-CARGA.jsonl). Es un resumen de la salida del script: por ejemplo, `atascados` pasa de lista a número y las lecturas del hilo quedan en `mayor_mensaje_filas`.
- **Código medido.** Primera ronda: `7d1d8e44b9` más `0fa95be7bb` (abrir los .xlsx con la imagen); en `EVIDENCIA.jsonl` ese mismo código aparece como `633a529cfe`. Segunda ronda, marcada con ②: la integración `fdfb335f43`, ya unida en esta rama.
- **Condiciones.** Salvo donde se dice otra cosa: worker en `node:20-alpine`, compilado con swc, con 2.560 MiB y heap de 2.048. No es la imagen misma. La API corre aparte y Postgres, Redis, S3 y el modelo de IA son desechables. La máquina es compartida: la misma carga varía de 11,1 a 16,3 s.
- **«Sin swap» no se pudo comprobar:** la máquina virtual de Docker no tiene swap, así que un 0 no demuestra nada.

## Leer con IA: no medido

El modelo de las pruebas es simulado. Los 309,8 s de la primera ronda son 25 lotes por los 12 s escritos en el script (la mediana de `invoice_ocr`, otra tarea), más 0,4 s propios por lote. No dicen cuánto tarda un modelo real. Medirlo cuesta dinero y sale a internet: necesita autorización.

**Valor único para §3.2 y §7.4: se quedan los 20 min provisionales**, como supuesto. Admiten 48 s por llamada. Lo que sí está medido es la parte de Vendix: con esperas de 0,3 s, leer las 50 páginas le tomó 6,5 s, y guardar sus 2.000 filas al elegir el módulo de cada página, 8,8 s más. En otra corrida fueron 7,5 y 14 s.

## Memoria (tope: 2.253 MiB)

| Prueba | Pico (MiB) | Resultado |
|---|---|---|
| Reposo, 2 min (27-dic 00:25 UTC) | 1.147; 1.023 en `docker stats` | Cabe |
| ② Reposo, 2 min | 1.281; 1.083 en `docker stats` | Cabe, 134 MiB más que antes |
| Leer 50.000 × 40, 67 MB descomprimidos | 257 de 512 en el hilo lector | Cabe |
| Leer 100.000 × 40 lleno, 134 MB | — | **Un libro lleno de ese tamaño no entra:** la guarda de 128 MB lo rechaza |
| Leer 100.000 × 40 con una celda vacía de cada 8, 120 MB | 451 de 512 en el hilo | Cabe justo. Es el que usan las tres filas siguientes |
| Dividir ese libro, solo | 2.250 | Sin margen; en otra corrida, después de 50.000 saldos, murió |
| Peor escenario, con 4 cargas; y con 2, cambiando solo ese número en el código | 2.557 antes de morir con 2; con 4 no quedaron muestras | **Worker muerto las dos veces** |
| Peor escenario, 4 cargas, heap bajado a 1.536 | 2.508 | Terminó en 535,8 s, pasado del tope: 747 de 12.000 productos sin inventario y cuatro transacciones vencidas (`P2028`) |
| ② Peor escenario, 4 cargas | 2.555 antes de morir | **Worker muerto por memoria** |
| «Reemplazar» 50.000 saldos, tres corridas | 2.526, 2.536 y 2.536 | Terminó, pasado del tope |
| ② «Reemplazar» 50.000 saldos, sin otra carga a la vez | 2.552 antes de morir | **Worker muerto por memoria.** Antes terminaba |
| ② El mismo, con el heap bajado a 1.536, dos corridas | 2.265 y 2.316 antes de morir | **Worker muerto las dos veces:** `JavaScript heap out of memory` (el mensaje se guardó en la segunda) |

**«Reemplazar» no parte de un worker recién encendido.** En las seis corridas, el mismo proceso acababa de analizar y cargar otros 50.000 saldos. En cinco, además, alguien registraba asientos manuales, uno tras otro; en la sexta trabajaban otras dos tiendas. En la segunda ronda esa primera carga terminó con 1.725 MiB (1.530 y 1.533 con heap de 1.536), contra 1.083 en reposo. Es lo que vive un worker de producción, que no se reinicia entre cargas, pero no se midió cuánto necesita «Reemplazar» en uno recién encendido.

La primera corrida del peor escenario (2.155 MiB) no cuenta: el libro de 100.000 se rechazó y no llegó a leerse.

## Tiempos

| Qué | Medido | Objetivo |
|---|---|---|
| Analizar 50.000 productos | 25,9 s | 3 min: cumple |
| Analizar 50.000 clientes | 307,6 s; vencido a los 600 s; 19,7 s con estadísticas al día | 3 min: **no cumple**. Causa y propuesta, abajo |
| Analizar 50.000 saldos | 84,8 y 51,2 s; ② 17,7, 20 y 21 s | 3 min: cumple |
| Cargar 50.000 saldos | 19 y 25,3 s; ② 17,5, 20 y 20,7 s | 30 min: cumple |
| «Reemplazar» 50.000 saldos | 38,5 y 45,9 s; 42,8 s con otras dos tiendas trabajando a la vez. ② Ninguna de las tres terminó: el worker murió | 30 min: en ② **no cumple** |
| Deshacer 50.000 saldos (un solo asiento) | 12 s; en otra corrida, **18,3 s y `failed`: 0 de 1 revertido**. ② No medido: el worker murió antes en las tres | 30 min: **no cumple**, porque puede no deshacer nada. Coincide con el plazo de 15 s de `tx.revertItem` (deducido: la evidencia no guardó el motivo) |
| Dividir 100.000 filas | 91,1 s con 6 columnas; 117 s con 40 | 3 min: cumple |
| Cargar 50.000 productos con existencias y asientos | 1.022,7 + 1.083,5 + 199,6 s | 30 min: **no cumple** |
| Vista previa de deshacerlos, dentro de la petición | **79,4 s**; con 10.000 productos, 13,7 s | 60 s del proxy: **no cumple** con 50.000 |
| Deshacerlos (100.012 ítems) | 2.147,7 s, sin fallos | 30 min: **no cumple** |
| 10.000 productos | cargar 479,2 s; deshacer 538,7 s | 30 min: cumple |
| 10.000 filas con variantes | cargar 582,7 s; deshacer 356,2 s | 30 min: cumple |
| ② Clientes: 3.000 | cargar 578 s (193 ms por fila) y deshacer 37,7 s. Con 1.000, en la primera ronda, 205 ms por fila. **10.000 y 50.000 no se midieron:** calculados, 32 y 161 min | 30 min: **no cumpliría** |
| ② 10.000 proveedores | analizar 3,0 s; cargar 35,7 s; deshacer 67,8 s | 3 y 30 min: cumple |
| Tarjetas de «Cantidad» y bodega con 50.000 | 26,9 y 21,1 s dentro de la petición. «Cantidad» tardó **34,9 s con solo 10.000** en otra corrida | 60 s del proxy: cumple, con poco margen: el tiempo depende más de la máquina que de las filas |
| «Importar» de la parte 2 con 50.000 | 12,9 s. Solo la petición: esa carga se cancela a los 3 s. Del archivo de 100.000 se cargó y deshizo completa la parte 1 | 60 s: cumple |
| Contar un archivo de 24 MB en «Analizar» | 4,4 y 4,9 s | 60 s: cumple |
| Lista de segmentos de 10.000: editar una celda | 1,5 s | 60 s: se acepta |
| Cargarla y deshacerla | 15,2 s y 196,6 s, en segundo plano | 30 min: cumple, pero deshacer tarda 13 veces más que cargar. Ver abajo |
| Huella de 10 archivos de 5 MB a la vez | hasta 7,2 s; el proceso de la API, que también es el cliente de la prueba, de 1.239 a 1.627 MiB. Un archivo solo, 0,6 s | 60 s: se acepta. No hace falta moverla al análisis: diez subidas a la vez son el máximo de una importación y la memoria extra incluye al cliente |
| PDF escaneado de 500 páginas, sin IA | 5,9 s; ② 3,3 s, con **0 miniaturas guardadas** antes de aceptar la lectura. El mismo conteo da 50 después de leer con IA el PDF de 50 páginas | 3 min: cumple |
| Factura de 300 líneas | transacción mayor de 1,1 s | 15 s: cumple |
| ② La misma en 1, 5, 10 y 50 páginas | elegir el módulo de una página: hasta 0,1, 0,2, 0,6 y 2,9 s; editar una celda con 50 páginas, 1,9 s; una sola orden y 300 filas recibidas en el resumen | 60 s: cumple. Son 1.275 revisiones para 50 páginas (14,4 s en total): conviene revisar solo la página elegida y las que compartan factura |
| Segunda conexión de `callerTxFiscalContext` | 6 a 27 ms por orden; hasta 48 con 4 facturas a la vez | Se acepta |
| Dos cargas de saldos a la vez, misma contabilidad | 0 s por la numeración y 2,4 s por la apertura; una queda y la otra se rechaza con aviso | 5 s: cumple |
| «Reemplazar» saldos con otra tienda cargando y otra deshaciendo | **15,4 s** por la numeración; el deshacer quedó `partial` | 5 s: **no cumple** |
| Asientos manuales durante «Reemplazar» | el más lento, 458 ms; un 409 por número repetido en cada corrida. ② En las tres corridas en que el worker murió, un asiento manual esperó 16,4, 21,4 y 24,3 s y falló: su transacción tiene 5 s | 2 s: **② no cumple** |

**Productos: qué frena la carga.** No es Postgres. Con 400 productos con existencias (43 ms por fila; los 50.000 dieron 46), cada producto hace **138 consultas** y todas juntas suman 1,5 s dentro de la base, de 17,3 s de carga: el 9 %. El resto se va en el worker y en ir y volver a la base; no se separó cuánto es de cada uno. De esas 138, unas 38 por producto leen datos que no cambian dentro de una página: tienda (8), bodegas (8), entidad contable (7), ajustes (6), organización (5) y usuario (4). Propuesta: leerlos una vez por página, y después agrupar las 12 lecturas de `products` y las escrituras de existencias. Límite de este dato: son 400 filas con el registro de consultas encendido, que también cuesta tiempo.

**Analizar clientes: qué lo frena.** No es la cantidad de filas del archivo, sino lo que ya hay en `import_staging_rows`. Cuando esa tabla es grande, Postgres calcula mal cuántas filas tiene una importación recién subida y, para guardar cada página de 500, compara la página con todas las de la importación. Con `ANALYZE` cada 3 s durante el análisis, un archivo igual pasó de vencer a los 600 s a terminar en 19,7 s. Puede pasar en producción cuando la tabla crezca, y con cualquier módulo. Propuesta: que el `UPDATE` de `updateRows` (`import-staging.repository.ts`) busque solo los ids de la página; en una prueba aparte, que no está en la evidencia, una página bajó de 1.152 a 67 ms. No necesita migración. Dueña: u2-14.

**Clientes: cargar.** Cifrar la clave de cada cliente nuevo ocupó 545 de los 578 s: el 94 % (② medido con un cronómetro sobre `bcrypt.hash`, de costo 12). El ritmo casi no cambia entre 1.000 y 3.000 filas, por eso el cálculo es razonable. Bajar el costo no es gratis: esa clave protege una cuenta. Lo que conviene revisar es si un cliente importado, que no tiene clave propia, necesita una cifrada en ese momento.

**Deshacer segmentos.** Leído en el código, no cronometrado por paso: el deshacer va de a un ítem y cada uno vuelve a contar los miembros del segmento entero (`removeMany` llama a `refreshCount`). Propuesta: quitar los miembros por página y contar una vez al final de cada una.

**Trabajos y mensajes (§12.2).** Ningún trabajo quedó atascado (`stalled`) en las 24 mediciones de carga que lo registraron: 16 cortas de 400 productos, 10.000 productos, 10.000 filas con variantes, cuatro tramos de la parte 1 de 50.000 (uno de 1,3 s que no creó nada) y dos corridas del peor escenario, con cuatro cargas cada una. Ningún mensaje del hilo lector pasó de 1.000 filas. En las corridas en que el worker murió esto no se puede afirmar.

**Choque de números en asientos manuales.** Con una caja y sin carga hubo 0 rechazos; con dos cajas y sin carga, entre 34 y 41. El choque ya existía: el asiento manual no toma el candado de numeración. §12.2 pide que no ocurra, así que **no cumple** y necesita dueña.

**Ritmo (u6-33).** Con cargas de 400 productos, el código actual tarda un 12 % más que el de `f669b25e63` y cerca de la mitad es el tamaño de página. El resto del 46 % y del 31 % no se reproduce con 400 productos; la causa no está probada. Conviene dejar páginas de 50.

## Saldos y cartera después de u5-37

Mismo contenedor y mismos límites (2.560 MiB, heap de 2.048, 4 cargas a la vez). Código: `3b4f86f09b` para las dos tiendas a la vez, `a8c08e9d1d` para saldos y `95bf0d7e8a` para cartera. Entre ellos, lo único que cambia fuera de pruebas y script son los reintentos del deshacer. En la evidencia, las líneas llevan `"unidad": "u5-37"`.

| Qué | Antes | Ahora | Objetivo |
|---|---|---|---|
| «Reemplazar» 50.000 saldos | Worker muerto las tres veces | 23,9 s; pico de 1.838 MiB | 2.253 MiB: cumple |
| Deshacer 50.000 saldos | 12 s, o `failed` a los 18,3 s | 1,6 s | 30 min: cumple |
| Asiento manual durante «Reemplazar» | Falló tras 16,4 a 24,3 s | El más lento, 91 ms; un 409 por número repetido, a los 0,8 s | 2 s: cumple. El 409 sigue y es anterior al importador |
| «Reemplazar» con otra tienda cargando 300 productos y otra deshaciendo 300, dos corridas | 15,4 s de espera por la numeración; el deshacer quedó `partial` | 2,2 y 0,9 s de espera; numeración tomada 2,2 y 1,3 s; las tres completas, 612 de 612 ítems deshechos; pico de 1.789 MiB | 5 s: cumple |
| Cargar 10.000 documentos de cartera, con un flujo activo | 45,2 s; numeración tomada **20 s** | 29,8 s; numeración tomada 1,6 s; pico de 1.730 MiB | 10 min y 5 s: cumple |
| Deshacerlos | 179,4 s; vista previa de 37,1 s | 119,7 s; vista previa de 32 s; 10.000 de 10.000 | 30 min y 60 s: cumple |

- **Choques de número.** En esas dos corridas un ítem del deshacer llegó a su cuarto reintento; antes había tres. Los asientos automáticos no toman el candado de numeración, así que mientras otra tienda carga productos el choque es normal.
- **La línea `dos-cargas-reemplazar` de `a8c08e9d1d` no terminó «Reemplazar»**, y está bien: la otra tienda registró su inventario después de analizar los saldos y la carga se frenó para no contarlo dos veces (§6.4). El script ahora lo registra antes.
- **La espera por la apertura no cambió con u5-37** (u5-38 la bajó, ver abajo): si dos tiendas cargan los saldos iniciales de la misma contabilidad a la vez, la segunda espera a que la primera termine (de 3,6 a 16,8 s) y se rechaza con aviso.
- **No medido:** productos sin inventario con cuatro cargas a tamaño real. Se midió en u5-18: 0 o 1 de 12.000. El reintento del inventario se probó contra Postgres.

## Memoria después de u5-18

El lector de Excel ya no tiene la hoja entera en memoria: la lee por partes de 1 MB de XML. Mismo contenedor y mismos límites (2.560 MiB, heap de 2.048). En la evidencia, las líneas llevan `"unidad": "u5-18"` y el código medido. Código final: `1466db9012`.

**Con u5-18 el objetivo no se cumplía; se cumple desde u5-48.** Todas las corridas completas del peor escenario, en MiB (tope: 2.253; en negrita, las que se pasan):

| Código | El Excel y el hilo | 4 cargas a la vez | 2 cargas a la vez |
|---|---|---|---|
| Antes de u5-18 | Libro entero | Worker muerto | Worker muerto |
| `f610534ff5`, partes de 4 MB | Copiado | **2.270** | **2.302** |
| `2ae82a536f`, partes de 1 MB | Copiado | 2.237 y 2.231 | 2.248 |
| `063db9cde5` y `038c245859`, corregida la revisión 1 | Copiado | **2.258** | **2.262** |
| `1976e42064` | Copiado (ver abajo) | 2.251 y 2.241 | 2.225 y **2.272** |
| `1466db9012`, **final** | **Compartido** | **2.263**, 2.241 y **2.283** | 2.249, **2.264** y 2.239 |

- **`1976e42064` no compartía el Excel, aunque se presentó así.** La condición que decidía compartirlo comparaba con un valor que ese campo nunca tiene, y el archivo se seguía copiando. Sus corridas sirven como medición del Excel copiado. `1466db9012` lo corrige y una prueba pasa por el servicio de análisis para comprobarlo.
- **Compartir el archivo no tiene un ahorro demostrado, ni en el escenario completo ni en el hilo solo.** En el escenario completo, cualquier diferencia queda dentro de lo que varía una corrida a otra: 42 MiB con el mismo código y las mismas cargas. El hilo solo, más abajo.
- En las 17 corridas completas con cifra el worker terminó: el contenedor tiene 2.560 MiB y el tope de 2.253 deja un margen a propósito.
- En las seis del código final: 12.000 de 12.000 productos creados en cada una, ninguno sin inventario, ningún trabajo atascado, ninguna transacción vencida (la mayor, 11,7 s) y ninguna lectura de más de 25 s.
- En la de 2.225, con `1976e42064`, la máquina estaba muy cargada: dos transacciones vencieron (17,3 s) y se reintentaron, y una lectura tardó 91 s de los 120 permitidos.

**De quién es la memoria.** Cada parte se corrió sola (`U515_PEOR`). Los picos no se suman, porque no caen en el mismo momento:

| Parte | Código final, `1466db9012` | Antes, dentro de u5-18 |
|---|---|---|
| Reposo | 1.276 | 1.328 a 1.356 |
| Las cargas, con 4 y con 2 a la vez | 1.709 y 1.716 | 1.713 y 1.717 |
| Los cuatro libros (2.279 con el lector anterior) | 1.825 | 1.821 y 1.851 |
| La IA: tres PDF de 50 páginas y tres RUT | 1.830; 592 fuera del heap | 1.904; 579 fuera del heap |
| Dividir el libro de 100.000 × 40, solo (2.250 con el lector anterior) | 1.759 | 1.610 a 1.867 |
| Hilo lector solo, 100.000 × 40: lo que agrega (673 y 678 con el anterior) | No se repitió | 70 a 100 compartido; 71 a 113 copiado (ver abajo) |

- **Compartir el Excel no tiene un ahorro demostrado en el hilo.** La comparación anterior (70 a 100 compartido contra 101 a 113 copiado) solo usaba las cuatro corridas de cada lado hechas con `1976e42064`. La evidencia trae otras tres copiadas, con código anterior (`f610534ff5` y `2ae82a536f`) y la misma ventana de 1 MB: 71, 71 y 84. Con todas, copiado va de 71 a 113 y los dos rangos se cruzan. La de `f610534ff5` usó además la generación joven limitada a 16 MB. El script de esa medición no estaba en el repo; ahora es la fase `hilo-solo`.
- **Al lector le quedan unos 90 MiB propios.** Casi la mitad es el heap del hilo; cargar las librerías, sin leer nada, ya son 25. Bajar la ventana a 512 KB o limitar la generación joven no ahorra.
- **En el pico, el heap del proceso está en unos 1.450 a 1.500 MiB, y tras limpiar usa a lo sumo unos 1.000.** El resto, unos 500, es memoria que Node todavía no recogió. Eso explica también que `dividir-ancho` varíe unos 200 MiB entre corridas. Otros 480 a 510 están fuera del heap: sin la IA, esa cifra es de 80 a 129.
- **Qué falta para cumplir con holgura:** bajar el reposo, la IA o la memoria que Node deja sin recoger. No es del lector y no se tocó en u5-18; u5-48 bajó la IA. `en_el_pico` dice en cada corrida a los cuántos segundos cae el pico, cuánto es heap y si se leía un libro.
- **La dueña del tope de `peor` es u5-48, y u6-30 la espera.** Ver [Memoria después de u5-48](#memoria-después-de-u5-48).

**Límites conocidos del lector**

- **La huella del contenido (C4) lee el libro entero.** Solo la llevan los libros de hasta 10.000 filas. Con 9.900 × 200, el heap del hilo llega a 422 MB de los 512, igual que antes de u5-18 (420); sin huella serían 114. Dueña propuesta: la unidad de la huella C4.
- **Un xlsx escrito de forma poco usual se lee entero**, con la memoria de antes: UTF-16, hojas fuera de `worksheets/`, filas en desorden, el número de un texto compartido en CDATA. Queda en el registro del worker: `Excel de N bytes leído entero y no por partes`.
- **Leer tarda más.** Tiempos del hilo solo, en segundos:

| Libro | Lector anterior | u5-18 |
|---|---|---|
| 100.000 × 40 | 6 | 13 a 19 |
| 20.000 × 40 | 1,7 | 3,5 |
| 65.000 × 40 con 64.000 estilos | 6,8 | 12,8 a 13,9 (37 a 39 antes de corregir la revisión) |
| 10.000 × 20 con 20.000 nombres definidos | 0,6 | 1,0 |

**Corridas que no cuentan:** siete. El kernel mató el worker porque se agotó la memoria de la máquina de Docker (compartida con otros contenedores), sin llegar al tope del contenedor (`CONSTRAINT_NONE`, `global_oom`). Cinco están en la evidencia; dos murieron al arrancar y no dejaron línea. En la última el worker iba en 2.211 MiB.

## Memoria después de u5-48

La lectura con IA suelta el PDF y las páginas en cuanto deja de necesitarlos. Mismo contenedor, mismos límites (2.560 MiB, heap de 2.048) y la misma forma de medir. En la evidencia, las líneas llevan `"unidad": "u5-48"`.

**`peor`, las seis corridas (tope: 2.253 MiB):**

| Corrida | Cargas a la vez | Pico (MiB) | Libres | Creados | Sin inventario | Lectura más larga (límite 120 s) | Transacción mayor; vencidas |
|---|---|---|---|---|---|---|---|
| 1 | 4 | 2.069 | 184 | 12.000 | 0 | 37,6 s | 15,3 s; 4 |
| 2 | 2 | 2.078 | 175 | 12.000 | 0 | 38,7 s | 15,1 s; 3 |
| 3 | 4 | 2.113 | 140 | 12.000 | **1** | 36,5 s | 15,0 s; 1 |
| 4 | 2 | 2.091 | 162 | 12.000 | **1** | 38,3 s | 13,9 s; 0 |
| 5 | 4 | 2.087 | 166 | 12.000 | 0 | 38,4 s | 14,3 s; 0 |
| 6 | 2 | 2.127 | 126 | 12.000 | 0 | 27,6 s | 14,3 s; 0 |

- **Código medido.** Las corridas se hicieron con commits distintos (`063cfe3d6f`, `873da41e60` y `637045315f`), pero el código del producto es el mismo desde `ac61e74e77`: después solo cambiaron una prueba, el script y este documento. Las de 2 cargas usan una copia con `IMPORT_APPLY_QUEUE_CONCURRENCY` en 2; nada más cambia.
- **Se pedían 50 MiB libres**, más que los 47 de variación entre corridas iguales. La más alta deja 126. Entre corridas iguales de esta tabla hay hasta 49 (44 con 4 cargas).
- **Ningún trabajo quedó atascado** y el kernel no mató ningún worker. Las transacciones vencidas (`P2028`) se reintentaron y las cargas terminaron.
- **Dos cortes, ninguno por memoria ni por el código.** A las 14:15 la cadena se detuvo con la quinta corrida todavía en la fila, y se retomó a las 14:24. A las 15:26 se cortó la sexta a los 9 minutos para dar paso a un arreglo urgente de producción; se repitió completa y la cortada no cuenta. Antes de repetirla se cancelaron, en la base desechable, sus dos importaciones a medias, para que no se reanudaran durante la medición.

**Productos sin inventario: no se cumple «ninguno».** Dos corridas de seis dejaron 1 de 12.000, siempre por la misma causa:

| Corrida | Importación | Fila | Motivo guardado en `import_staging_rows.errors` |
|---|---|---|---|
| 3 | 32 | 692 | `stock_not_loaded` / `write_failed`: «Failed to create inventory transaction: no time left in the page for this stock» |
| 4 | 43 | 167 | El mismo |

El producto quedó creado y la persona ve el aviso. La causa no es la memoria: a la página se le acabó el tiempo mientras el servicio de inventario escribía, ese servicio devolvió el corte como otro error y el reintento no lo reconoció (leído en el código, sin reproducir aparte). **Lo corrige u5-56 y lo demuestra u5-38**, que repite `peor` con ese arreglo. En estas seis corridas el campo `avisos_inventario` de la evidencia no lo registra (salió vacío en la corrida 4; en la 3 aún no existía): no sirve para afirmar que no falta inventario. Desde u5-38 sí guarda esa causa, con la importación, la fila y el motivo.

**Repetido con u5-56 (29-dic, `1a0a71b1ac`): ninguno sin inventario.**

| Corrida | Creados | Sin inventario | Pico (MiB) | Transacción mayor; vencidas |
|---|---|---|---|---|
| `peor` completo, 4 cargas | 12.000 | **0** | 2.118 | 13,1 s; 0 |
| Las 4 cargas de 3.000 sin el libro ancho (`U515_PEOR=cargas`) | 12.000 | **0** (antes, 34) | 1.711 | 5,2 s; 0 |

En la primera, a 56 filas no les alcanzó el tiempo de su página: la ronda siguiente las cargó todas. Es una corrida de cada una.

**Qué retenía la lectura con IA.** Con un PDF de 50 MB y 50 páginas, después de limpiar la memoria. u5-38 lo repitió con la fase `partes`, que ahora está en el repo:

| Fuera del heap, en MiB | Antes (`b694257cda`) | Ahora (`d1f25b8a78`) |
|---|---|---|
| Mientras dibuja las páginas | 99,7 | 49,8 |
| Al dibujar la última | 99,7 | 0 |
| Con el PDF cerrado | 49,9 | 0 |

El detalle que se anotó entonces, antes de tener el script en el repo. Las dos primeras filas las confirma la tabla anterior; las otras dos (de 16 a 35 MB por las páginas dibujadas, y las fotos sueltas) no se repitieron:

| Qué | Antes | Ahora |
|---|---|---|
| El original descargado, por trabajo | Vivo hasta soltar el documento (50 MB), aun con el PDF cerrado | Se suelta al abrir el PDF |
| La copia que usa el lector de PDF, por trabajo | Viva hasta el final del trabajo (50 MB) | Se suelta al dibujar la última página |
| Las páginas dibujadas y su base64 | Solo el rango en curso (≤ 10 páginas): sube de 16 a 35 MB mientras dibuja y se recoge | Igual, y también se sueltan al terminar cada archivo |
| Las fotos sueltas ya leídas | Hasta el final del trabajo | Hasta terminar cada una |

Cada trabajo tenía entonces dos copias del mismo PDF, y hay tres a la vez. Las imágenes en base64 y los pedidos al proveedor no se acumulan: no se tocaron. **Falta medir los RUT:** los lee `ai-scan`, fuera de `imports/`, y su memoria no se ha separado de la del resto.

| Parte sola | Antes (`b694257cda`) | Ahora | Diferencia |
|---|---|---|---|
| IA: tres PDF de 50 páginas y tres RUT | 1.915 | 1.707 | −208 |
| Fuera del heap tras limpiar, en esa corrida | 705 | 522 | −183 |
| Llamadas a la IA; duración | 78; 336,6 s | 78; 330,9 s | Iguales |
| Reposo, 2 min | 1.355 | 1.326 | Sin cambio: está dentro de la variación |

Es una corrida de cada lado. El rango de u5-18 para la IA sola era de 1.830 a 1.904.

**Reposo: no se bajó, porque el ahorro está fuera de `imports/`.**

- Ninguna librería la carga solo el importador: `exceljs`, `adm-zip`, `csv-parse` y `sharp` también las piden otros módulos. Cargarlas al usarlas en `imports/` no ahorra nada. Pesan poco: 7,4, 0,3, 0,1 y 1,1 MiB de heap (repetido por u5-38; antes se anotó 7,6, 0,4, 0,3 y 1,1).
- **Lo que pesa son los clientes de Prisma.** Cada `new PrismaClient` ocupa unos 142 MiB de heap (de 141 a 147, repetido por u5-38), y `src/prisma/base/base-prisma.service.ts` crea uno por cada uno de los cuatro servicios (`Global`, `Organization`, `Store` y `Ecommerce`). Cuatro clientes solos usan 572 MiB de heap, y 627 con lo que ya había antes de crearlos; el worker en reposo usa unos 900 tras limpiar. Compartir un cliente ahorraría hasta unos 425 MiB: es un cálculo, no se probó, y cambia también el grupo de conexiones. Necesita dueña fuera del importador.

**El hilo lector solo** (fase `hilo-solo`, 100.000 × 40, tres veces cada modo):

| Excel | Partida | Agrega el hilo | Suma |
|---|---|---|---|
| Compartido | 63 a 64 | 119 a 130 | 182 a 194 |
| Copiado | 39 a 40 | 151 a 155 | 192, 190 y 194 |

La partida del compartido ya incluye su copia, por eso se comparan las sumas: la diferencia es de pocos MiB, así que tampoco aquí hay un ahorro claro. Estas cifras no se comparan con las de 70 a 113 de u5-18, cuyo script no estaba en el repo: aquí el hilo también carga sus librerías. Leer tomó de 15,8 a 18,2 s.

## Productos después de u5-38

Mismo contenedor y mismos límites (2.560 MiB, heap de 2.048, 4 cargas a la vez, páginas de 50). La base es `29c951d8a8`, la integración antes de esta unidad, medida con el mismo script. En la evidencia, las líneas llevan `"unidad": "u5-38"` y el commit medido.

| Qué | u5-15 | Base | u5-38 | Objetivo |
|---|---|---|---|---|
| Cargar 50.000 productos con existencias y asientos | 38,4 min | No se midió | **22 min** (1.321 s); 250.000 existencias, 50.000 asientos, 0 descuadrados | 30 min: cumple |
| Deshacerlos (100.012 ítems) | 35,8 min | No se midió | **21,4 min** (1.282 s), sin fallos | 30 min: cumple |
| Vista previa de ese deshacer | 79,4 s | No se midió | **10,2 s** | 20 s: cumple |
| Cargar 10.000 | 479,2 s | 408,1 s | **248 s** | 30 min: cumple |
| Deshacerlos; vista previa | 538,7 s; 13,7 s | 393,4 s; 2,7 s | **205,4 s; 1,4 s** | 30 min y 20 s: cumple |
| Tarjetas de «Cantidad» y bodega, 50.000 productos | 26,9 y 21,1 s | 17 y 15,3 s | **12,7 y 12,6 s** | 20 s: cumple |
| Las mismas, 50.000 filas con variantes | No se midió | **39 y 39,1 s** | **13,5 y 12,3 s** | 20 s: cumple |
| Abrir la importación terminada de 50.000 | No se midió | No se midió | 0,4 s | 60 s: cumple |
| Abrirla mientras se edita; editar una celda | 0,6; 0,9 s | 0,7 s; — | 0,6; 0,9 s | 60 s: cumple |
| «Poner un valor» a 25.000 filas, con 50.000 repetidas | No se midió | 29,6 s | 28,1 s | 60 s: cumple |
| Deshacer 10.000 miembros de segmentos | 196,6 s | 187,5 s | **18,7 s** | 30 min: cumple |
| Factura de 50 páginas: editar una celda | 1,9 s | — | 2,5 s; nadie elige módulos uno por uno (u4-09) | 60 s: cumple |
| Clientes: 3.000 | 578 s | — | 606,2 s, de los que 538 son cifrar; deshacer, 34,7 s | **10.000, 34 min; 50.000, 168: calculado, no cumple** |
| Dos cargas de saldos a la vez, misma contabilidad | 2,4 s por la apertura | — | **3,3, 0,4 y 0,7 s**. Ver abajo | 5 s: cumple |

- **De qué commit es cada cifra de la columna «u5-38».** Carga, deshacer, vista previa y apertura de 50.000, tarjetas, y segmentos: `1a0a71b1ac`. Los 10.000 productos: `998a5fbb1f`. Factura de 50 páginas y clientes: `d1f25b8a78`. «Poner un valor»: `90349b81ef`. Dos cargas a la vez: `38d575a8e4`, el final. La base es siempre `29c951d8a8`.
- **Factura de 50 páginas: por qué no se recortó la revisión por página.** Editar una celda pasó de 1,9 a 2,5 s. Desde u4-09 una sola respuesta vale para todas las páginas de la factura y se validan juntas, porque el total del documento depende de todas. Revisar solo la página editada dejaría un total viejo. Con un límite de 60 s, sobra margen.
- **Las cifras de 50.000 de la base no existen:** no se repitieron porque con 10.000 la diferencia ya estaba clara. La comparación directa es la de 10.000.
- **Con estadísticas viejas, varias consultas leían la importación entera por cada página.** Justo después de subir un archivo grande, Postgres todavía no sabe cuántas filas tiene. Comparar inventario y contabilidad de una carga de 400 productos llegó a tardar 104 s. Ahora buscan cada fila por su clave.
- **El límite de esa solución:** con 50.000 filas en una sola llamada (los saldos iniciales), la primera versión comparaba todas con todas. Lo mostró la medición de dos tiendas a la vez y se corrigió antes de entregar. Ver «Dos cargas de saldos a la vez».
- **Con 4 cargas a la vez** la numeración de los asientos se toma por grupos de hasta 10 productos al deshacer. En `dos-cargas-reemplazar` se retuvo entre 1,9 y 4,4 s en las corridas normales y **6,4 s** en una con el registro completo de consultas encendido, que pasa el objetivo de 5. El margen es poco. Esperarla tomó 1,6 s como mucho.

**Dos cargas de saldos a la vez, misma contabilidad.** La segunda espera a que la primera confirme y se rechaza con aviso; eso no cambia. Lo que cambió es cuánto dura la transacción. Todas las corridas de 50.000 saldos de cada una (`dos-cargas-saldos`):

| Código | Espera de la segunda (objetivo: 5 s) | Qué la hacía larga |
|---|---|---|
| Antes de u5-38 (u5-15 y u5-37) | De 2,4 a 16,8 s | Depende de cuánto se cruzan las dos |
| `d1f25b8a78` | 94,2 s | Al guardar el resultado de las filas (primera versión de u5-38) o al guardarlas en su ítem se comparaban todas con todas. No quedó registro de cuál |
| `fb0c709032` | 8,9, 14,7 y 11,4 s | Las líneas del asiento se escribían de a 1.000 (9,4 de 14,8 s) y la hoja ya cargada se volvía a recorrer (2,4 s) |
| `d89bf29ac6` | 92,6 y 4,9 s | Guardar las filas en su ítem leía las de todas las tiendas. Si Postgres creía que la tienda no tenía filas, comparaba las 50.000 con las 50.000: con ese plan, una décima parte tarda 9 s. Ya estaba antes de u5-38 |
| `38d575a8e4`, **final** | **3,3, 0,4 y 0,7 s** | |

- **La espera depende de cuánto se cruzan las dos.** Lo que baja el código es el tiempo que la primera retiene la apertura: de 14,8 a **3,6 s**, medidos con el registro completo de consultas encendido. Dos cargas que llegaran en el mismo instante esperarían eso: menos de 5 s.
- La corrida de 11,4 s y la última también se hicieron con ese registro.

**Retomar el inventario después de un corte** (`retomar-inventario`). Al continuar, la carga vuelve a intentar primero las filas que esperaban, desde la primera:

| Filas esperando | Siguen ocupadas (antes del primer producto nuevo) | Ya libres (quedan cargadas) | Commit |
|---|---|---|---|
| 500 (550 libres) | 520,9 s (**1.042 s** por cada 1.000) | 14,6 s (**27 s** por cada 1.000) | `d1f25b8a78` (u5-38) |
| 2.000 (2.050 libres) | 2.081,8 s (**1.041 s** por cada 1.000; 34,7 min) | 55,7 s (**27 s** por cada 1.000; 0 sin inventario) | `8bf2270f3c` (u6-12) |

Con dos puntos medidos, el tiempo crece en proporción a las filas. Solo se midió; la propuesta está en el informe de u5-38 (guardar hasta dónde llegó cambia código cubierto por el visto bueno contable).

## Qué hacer con los límites (los integra el padre en `IMPORT_LIMITS`)

| Valor | Hoy | Propuesta |
|---|---|---|
| Cargas a la vez | 4 | **Se quedan 4** (u5-18): bajar a 2 no ahorra memoria; con el código de u5-18 se pasaban dos de tres corridas con 4 y una de tres con 2; con u5-48 no se pasa ninguna. Las cargas solas llegan a 1.709 MiB con 4 y a 1.716 con 2 |
| Análisis a la vez / IA a la vez | 3 / 3 | Sin cambio |
| Tope descomprimido / heap del hilo | 128 MB / 512 MB | Sin cambio: 120 MB usan 451 |
| Tiempo máximo de lectura (`xlsxParseTimeoutMs`) | 120 s | Sin cambio. Leer 100.000 × 40 tarda de 5 a 7 s a solas y hasta 31,3 s en el peor escenario: queda casi cuatro veces de margen. Con u5-18, de 13 a 18 s sin otro trabajo en esta máquina y hasta 40,3 s en el peor escenario; 91 s en una corrida con la máquina muy cargada. En las seis de u5-48, hasta 38,7 s |
| Espera de un asiento a la vez (`accountingConcurrentWaitMs`) | 2 s | Sin cambio. Es un objetivo: ningún código lo hace cumplir. En la primera ronda el más lento tardó 458 ms, así que 2 s es alcanzable; en ② no se cumplió porque el worker murió. Subirlo escondería el defecto. Corregido en u5-37: 91 ms |
| `tx.applyPage` | 15 s | Se deja en 15 s, **pero con 4 cargas a la vez no alcanza**. Ver abajo |
| `tx.revertItem` | 15 s | Para saldos, el plazo de `accountingTable`: un ítem es el asiento de 50.000 líneas y tarda unos 12 s cuando termina. A los 18,3 s, la otra corrida ya había fallado sin deshacer nada. **Hecho en u5-37:** ahora tarda 1,6 s |
| `tx.accountingTable` | 10 min | Sin cambio por ahora. La mayor duró 42 s en la primera ronda; en la segunda, antes de u5-37, ningún «Reemplazar» terminó. Desde u5-37 sí termina: la mayor de saldos dura 27,9 s y la de cartera 28,7 s |

**`tx.applyPage`, la transacción más larga de cada escenario:**

| Escenario | Más larga | Vencidas (`P2028`) | Productos sin inventario |
|---|---|---|---|
| Una carga de 10.000 | 3,7 s | 0 | 0 |
| Una carga de 50.000, tres tramos | 5,8, 5,8 y 3,7 s | 0 | 0 |
| Peor escenario, 4 cargas de 3.000 (sin leer el libro ancho) | 14,1 s | 0 | 34 de 12.000 |
| La misma con u5-37, u5-56 y u5-38 | 5,2 s | 0 | **0 de 12.000** |
| Una carga de 50.000 de un tirón, u5-38 | 5,4 s | 0 | 0 |
| Peor escenario, 4 cargas, heap de 1.536 | **16,7 s**; una de cada veinte pasó de 10,2 s | **4** | **747 de 12.000** |

Con una carga sobra margen; con cuatro se agota. Antes de los 15 s ya hay otro corte: a los 13 s (`STOCK_BUDGET_MS`) la página deja de escribir existencias, y eso explica que falte inventario también en la corrida sin transacciones vencidas (deducido del código, no aislado). Subir el plazo no es la salida: retendría más tiempo los candados que las otras cargas esperan. La salida es bajar las cargas a la vez y reintentar las filas sin inventario (u5-37). Con u5-18, la más larga llegó a 14,9 s con 4 cargas sin vencer ninguna. Con 2 llegó a 17,3 s en una corrida con la máquina muy cargada: vencieron dos y se reintentaron. Los 15 s alcanzan sin margen. En las seis de u5-48 vencieron ocho y se reintentaron.

No hace falta pasar a segundo plano la vista previa del deshacer ni la respuesta de las tarjetas de «Cantidad» y bodega: con 50.000 filas responden en menos de 20 s (u5-38).

## Archivos grandes y verificación final (u6-12)

> Como persona dueña o contadora de una tienda que migra desde otro sistema, quiero subir de una vez varios años de ventas y de asientos sin partir los archivos a mano ni agotar la memoria del servidor.

Las medidas de archivos grandes corren el código real del importador sobre Postgres 15 en contenedor y almacenamiento S3 en disco/memoria, en un proceso Node con el heap de producción (2.048 MiB) sin Jest, y se repitieron en un contenedor Linux de **2.560 MiB** (tope de memoria del worker: **2.253 MiB**). En la evidencia llevan `"unidad": "u6-12"`. Las ejecuta `imports/archive/import-archive-large.postgres.spec.ts` con `IMPORTS_LARGE_CASES=<caso>` y `IMPORTS_LARGE_MEASURE=<archivo>`.

| Archivo | Leer | Resultado | Pico RSS (Mac) | Pico cgroup en contenedor de 2.560 MiB (RSS) | Commit |
|---|---|---|---|---|---|
| CSV, 900.000 ventas (53,5 MB) | 6,8 s (8,3 s en caja) | 900.000 filas en el archivo histórico en 2 min 57 s (2 min 24 s en caja) | 2.128 MiB | **1.985 MiB** (1.938 MiB), 0 OOM | `3f38641d30` |
| CSV, 1.000.000 ventas (460 MB, tope) | 34,6 s | 1.000.000 filas en el archivo histórico en 3 min 27 s | — | **1.967 MiB** (1.912 MiB), 0 OOM | `8bf2270f3c` |
| Excel, 1.000.000 ventas (188,9 MB, tope) | 3 min 10 s (189,6 s) | 1.000.000 filas en el archivo histórico en 5 min 43 s (342,7 s) | — | **1.831 MiB** (1.795 MiB), 0 OOM | `8bf2270f3c`, con el Excel de prueba de `3439b10347` |
| CSV, 300.000 líneas de asientos de 4 años (15,5 MB) | 3,1 s (4,4 s en caja); repartir y analizar parte 1: 21,5 s (23,7 s en caja) | 8 partes completas en orden en 9 min 20 s (9 min 10 s en caja) | 1.652 MiB | **1.947 MiB** (1.824 MiB), 0 OOM | `3f38641d30` |
| Excel, las mismas 300.000 líneas (9,6 MB) | 13,2 s (12,9 s en caja); repartir y analizar parte 1: 46 s (53,2 s en caja) | 8 partes completas en orden en 16 min 57 s (8 min 29 s en caja) | 1.650 MiB | **1.750 MiB** (1.733 MiB), 0 OOM | `3f38641d30` |

**Calibración de topes de solo archivo (§18.2):** 1.000.000 de filas (`IMPORT_ARCHIVE_MAX_ROWS`), 500 MB en CSV/TSV/TXT (`IMPORT_ARCHIVE_MAX_BYTES`, streaming directo desde S3) y 200 MB en Excel `.xlsx`/`.xlsm` (`IMPORT_ARCHIVE_MAX_WORKBOOK_BYTES`, porque el ZIP se mantiene comprimido una vez en `SharedArrayBuffer` mientras se lee por partes; un Excel de 203 MB se rechaza pidiendo guardarlo como CSV o dividirlo). Los demás formatos (`xls`, `ods`, Word, JSON) conservan su tope de análisis.

**Sumas de los asientos de 4 años, iguales al archivo en CSV y en Excel:**

| Año | Líneas | Débitos | Créditos |
|---|---|---|---|
| 2022 | 74.949 | 398.580.837,75 | 398.580.837,75 |
| 2023 | 74.949 | 398.753.977,50 | 398.753.977,50 |
| 2024 | 75.155 | 400.632.566,25 | 400.632.566,25 |
| 2025 | 74.947 | 399.011.683,75 | 399.011.683,75 |
| Total | 300.000 | 1.596.979.065,25 | 1.596.979.065,25 |

**Estadísticas de Postgres en el archivo histórico (u6-36).** 20.000 filas × 35 columnas con datos confirmados por tramos y autovacuum encendido:

| Corrida | Estadísticas tomadas con tablas casi vacías | Estadísticas recientes | Descartes del avance (`xmin`) |
|---|---|---|---|
| 1 | 4,3 s | 3,8 s | 0 |
| 2 | 3,6 s | 3,2 s | 0 |
| 3, con `EXPLAIN (ANALYZE, BUFFERS)` | 3,4 s | 3,3 s | 0 |

El mismo volumen llegó a tardar 126 s y a vencer el tope de 120 s antes de que otra unidad corrigiera `writeStates`; u6-12 no cambió esa consulta, solo la volvió a medir (`3f38641d30`). La línea `estadisticas-planes` de la evidencia trae un plan de cada consulta lenta. En los planes medidos, cada tramo de 5.000 filas tarda 0,15–0,22 s y cada nodo corre con `loops=1` (uniones por hash, sin bucle por fila). Los descartes por cambio de `xmin` en la fila de la importación fueron `0` en las tres corridas de 20.000, en la de 300.000, en la de 900.000 y en los dos topes de 1.000.000.

**Memoria del reparto por periodos con 1.000.000 de líneas.** Solo `PeriodPlanner` (`split/import-periods.rules.ts`), fuera de Postgres y del lector, en un proceso Node en la Mac con `--max-old-space-size=2253` y líneas sintéticas de tres años. Al final se volvió a preguntar la parte de cada línea y los conteos coincidieron con el plan:

| Líneas por comprobante | Partes | Heap retenido | Pico de RSS del proceso | Tiempo |
|---|---|---|---|---|
| 10 | 108 | 68 MiB | 265 MiB | 1,1 s |
| 2 | 108 | 331 MiB | 581 MiB | 2,0 s |
| 1 (no cuadra; peor caso de la estructura) | 108 | 663 MiB | 1.025 MiB | 2,8 s |

La memoria crece con el número de comprobantes, no con el de líneas. Falta sumarle el lector y la escritura de las porciones: la división completa solo se midió con 300.000 líneas.

**Lo que falta medir antes de encender `large_files`.** Es condición para encenderlo, en staging y con la máquina de producción; está escrita también junto a la llave (`contracts/import-decisions.ts`):

1. Dos archivos grandes a la vez, uno de ellos un Excel cercano al tope: memoria del worker y espera de otra tienda. El turno de lectura se presta entre trozos, así que pueden convivir dos, y uno solo ya llega a 1.985 MiB de 2.253. Si no cabe, hay que dejar uno en vuelo.
2. Un Excel cercano a 200 MB: cuánto espera otra tienda (se midió con uno de 300.000 filas).
3. Un libro de 1.000.000 de líneas de asientos repartido por periodos de punta a punta: memoria y tiempo.
4. Los casos grandes de `archive/import-archive-large.postgres.spec.ts`. No corren en CI, por su tamaño: se repiten a mano con `IMPORTS_LARGE_MEASURE` (archivo de salida) e `IMPORTS_LARGE_CASES` (casos).

**Turno de lectura compartido entre tiendas (u6-02).** Archivar un Excel de 300.000 filas tomó 64 s. Mientras tanto, otra tienda analizó 19 veces un Excel pequeño: **0,7 a 3,4 s** por análisis frente a 3,0 s sola (objetivo: < 60 s). No se midió con el Excel del tope (188,9 MB); la espera depende de un trozo, no del archivo entero. El lector suelta el turno entre trozos también durante la escritura a S3 e indexación.

**`updateRows` con filas anchas de 60 columnas (u5-38 punto u).** 50.000 filas en páginas de 500:

| Columnas | Total | Mediana por página | Más lenta |
|---|---|---|---|
| 8 | 0,8 s | 8 ms | 11 ms |
| 60 | 3,5 s | 28 ms | 144 ms |

**Repetición de 50.000 productos con el código final (u5-38 puntos t y w).** Mismo contenedor de 2.560 MiB y `imports-load-test.ts` (4 cargas a la vez, páginas de 50):

| Corrida | Commit | Carga 50.000 (tope 30 min) | Deshacer 50.000 (tope 30 min) | Numeración retenida al deshacer (tope 5 s) | Pico de memoria |
|---|---|---|---|---|---|
| 1 (`TOGETHER_ITEMS = 20`, 10 prod/tx, base acumulada) | `3f38641d30` (+ cambios) | **26,6 min** (1.595,8 s), 0 descuadrados | 57,3 min (3.435,2 s); vista previa 36,3 s | 126,4 s (no cumple) | 1.762 / 1.954 MiB |
| 2 (`TOGETHER_ITEMS = 10`, 5 prod/tx, `afterCommit` por clave, base fresca) | `8bf2270f3c` (`src` limpio) | **29,3 min** (1.758,3 s), 0 descuadrados | 44,2 min (2.654,9 s; vista previa 54,5 s), 100.012 revertidos sin error | **6,35 s** (1 tx de 10.000 superó 5 s; no cumple) | 1.752 / 1.910 MiB |
| 3 (`TOGETHER_ITEMS = 5`, 2 prod/tx, `byKey`) | `83dfb4d5b3` (`src` limpio) | 23,7 min (1.424,3 s), 0 descuadrados | 31,1 min (1.864 s; vista previa 30,3 s; no cumple) | 0,84 s | 1.751 / 1.975 MiB |
| 4 (la importación se lee una vez por transacción) | `08b1e72be8` (`src` limpio) | 23,8 min (1.429,1 s), 0 descuadrados | 32 min (1.917,8 s; vista previa 34,8 s; no cumple) | 0,71 s | 1.754 / 1.945 MiB |
| 5, **descartada** (mismo código que la 6) | `3b3411d8f0` (`src` limpio) | 35 min (2.099,2 s; no cumple), 0 descuadrados | 30,1 min (1.804,4 s; vista previa 35,8 s; no cumple) | 1,53 s | 1.764 / 1.924 MiB |
| **6, la definitiva** | `3b3411d8f0` (`src` limpio) | **20,6 min** (1.235 s; 24,7 ms por fila), 50.000 asientos, 0 descuadrados | **23,4 min** (1.401,5 s; vista previa 24,5 s), 100.012 de 100.012 revertidos, 0 fallos | **0,98 s** | 1.756 / 1.926 MiB |

- **Dónde está cada una.** Las seis están completas en `EVIDENCIA-CARGA.jsonl`, con su commit en `codigo`. En el campo `corrida`, la 1 es `r0`, la 3 es `r2`, la 4 es `r3`, la 5 es `r4` y la 6 es `r5`; la 2 no lleva ese campo y se reconoce por `8bf2270f3c`.
- **Qué dice cada corrida.** La 6 cumple los tres topes: carga, deshacer y numeración, con 0 OOM y ninguna transacción con error. Los commits posteriores a `3b3411d8f0` no tocan la carga ni el deshacer de productos.
- **Por qué se descarta la 5.** Corre el mismo código que la 6, y todo fue más lento en ella, también lo que no escribe (el análisis tardó 28,5 s frente a 17,2). Hacia las 06:35 UTC la base dejó de dar transacciones durante unos 30 s: una de 30,9 s, un `P2028` y dos tareas programadas que tampoco consiguieron la suya (`SplitEffectsSweepJob` y `ServiceAllocationExpiryJob`). Lo más probable es que fuera la carga de la máquina, compartida con otras pruebas; no se midió aparte. Aun así cargó y deshizo todo, sin descuadres. Sirve de aviso: con la base así de lenta, 50.000 productos pasan de 30 minutos.
- **Hallazgo real corregido durante esta medición:** `InventoryAdjustmentsImportTarget.afterCommit` hacía un Nested Loop entre `inventory_adjustments` e `import_run_effects` (10–25 s por página cuando Postgres aún no tenía estadísticas de la tienda nueva). Se cambió a `CROSS JOIN LATERAL ... OFFSET 0` (commit `d900ac2631`, con prueba RED→GREEN en `inventory-adjustments.import-target.spec.ts`).
- **Grupo al deshacer (punto w):** `TOGETHER_ITEMS` cuenta registros, no productos: cada producto simple lleva dos (el producto y su inventario). Bajó de 20 a 10 (`d900ac2631`) y luego a **5** (`9bab724199`), es decir, dos productos por transacción.
- **Por qué el deshacer se volvió más lento con más productos.** Antes de deshacer se comprueba de quién es cada producto y si algo lo usó después. Esas dos consultas pedían `id = ANY(...) AND store_id = ...`. `products` nunca tiene estadísticas: el autoanalyze falla siempre con `text search dictionary "unaccent" does not exist`, por los índices que usan `immutable_unaccent`. Sin ellas, Postgres entra al índice `(store_id, id)` solo por la tienda y lee todos sus productos en cada búsqueda:

  ```
  Index Only Scan using products_store_id_id_key on products e
    Index Cond: (store_id = 101)
    Filter: (id = ANY ('{10300,10301}'::integer[]))
    Rows Removed by Filter: 10000
  ```

  Con 10.000 productos eran las dos consultas más caras de toda la corrida: 20.440 consultas, 20,3 s y 13,8 millones de bloques. Como ocurren dentro de la transacción, también alargaban el tiempo con la numeración tomada. Ahora cada producto se busca por su clave (`byKey` en `posterior-activity.probe.ts`, `dd38671e20`).
- **No medir cruzando las 22:00 de Bogotá (03:00 UTC).** A esa hora `FiscalObligationDetectorJob` recalcula el estado fiscal y apaga la contabilidad de la tienda de prueba, que no pasó por la activación. Una corrida del 30-dic quedó con 9.350 asientos de 50.000 y se descartó: sin asientos, deshacer sale más barato de lo real.
- **La función `immutable_unaccent` sigue igual.** Arreglarla exige una migración, y esta unidad no trae ninguna. Mientras tanto, cualquier consulta sobre `products` puede caer en lo mismo.
- **Otra consulta que conviene mirar:** al analizar los 10.000, 8 de las 84 páginas de `updateRows` tardaron cerca de 1 s cada una, porque compararon sus 500 filas con las 10.000 de la importación antes de que Postgres tuviera estadísticas. El análisis completo quedó dentro de su tope y no se cambió.
