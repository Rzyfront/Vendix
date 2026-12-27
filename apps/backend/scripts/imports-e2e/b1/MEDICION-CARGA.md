# Medición de carga del importador (u5-15)

> Como dueño de una tienda grande que viene de otro sistema, quiero subir mis 50.000 productos, clientes o saldos y que terminen de cargar, para no partir mis archivos ni quedarme esperando sin saber si algo falló.

**Resultado: `no_cabe`.** Con los límites de producción, el peor escenario mata el worker por memoria. En el código integrado hoy, «Reemplazar» 50.000 saldos lo mata sin otra carga corriendo: tres de tres.

Cinco objetivos de la ficha no se cumplen y uno no se midió:

| Objetivo | Medido |
|---|---|
| Memoria < 2.253 MiB en el peor escenario | Worker muerto con 4 y con 2 cargas a la vez, y otra vez ② con 4 |
| Cargar 50.000 en 30 min | 38,4 min |
| Deshacer 50.000 en 30 min | 35,8 min |
| Analizar 50.000 en 3 min | Productos y saldos sí; clientes, 308 s en una corrida y vencido a los 600 s en otra |
| Otra carga contable espera 5 s o menos por la numeración | 15,4 s |
| **Leer con IA un PDF escaneado de 50 páginas** | **No medido.** Ver abajo |

- Cómo repetirlo: [`README.md`](README.md), «Medición de carga». Evidencia, una línea por medición y con el código medido: [`EVIDENCIA-CARGA.jsonl`](EVIDENCIA-CARGA.jsonl).
- **Código medido.** Primera ronda: `7d1d8e44b9` más `0fa95be7bb` (abrir los .xlsx con la imagen). Segunda ronda, marcada con ②: la integración `fdfb335f43`, ya unida en esta rama.
- **Condiciones.** Worker en `node:20-alpine`, compilado con swc, con 2.560 MiB y heap de 2.048. No es la imagen misma. La API corre aparte y Postgres, Redis, S3 y el modelo de IA son desechables. La máquina es compartida: la misma carga varía de 11,1 a 16,3 s.
- **«Sin swap» no se pudo comprobar:** la máquina virtual de Docker no tiene swap, así que un 0 no demuestra nada.

## Leer con IA: no medido

El modelo de las pruebas es simulado. Los 309,8 s de la primera ronda son 25 lotes por los 12 s escritos en el script (la mediana de `invoice_ocr`, otra tarea), más 0,4 s propios por lote. No dicen cuánto tarda un modelo real. Medirlo cuesta dinero y sale a internet: necesita autorización.

**Valor único para §3.2 y §7.4: se quedan los 20 min provisionales**, como supuesto. Admiten 48 s por llamada. Lo que sí está medido es la parte de Vendix: con esperas de 0,3 s, leer las 50 páginas le tomó 6,5 s, y guardar sus 2.000 filas al elegir el módulo de cada página, 8,8 s más.

## Memoria (tope: 2.253 MiB)

| Prueba | Pico (MiB) | Resultado |
|---|---|---|
| Reposo, 2 min (27-dic 00:25 UTC) | 1.147; 1.023 en `docker stats` | Cabe |
| ② Reposo, 2 min | 1.281; 1.083 en `docker stats` | Cabe, 134 MiB más que antes |
| Leer 50.000 × 40, 67 MB descomprimidos | 257 de 512 en el hilo lector | Cabe |
| Leer 100.000 × 40 lleno, 134 MB | — | **Un libro lleno de ese tamaño no entra:** la guarda de 128 MB lo rechaza |
| Leer 100.000 × 40 con una celda vacía de cada 8, 120 MB | 451 de 512 en el hilo | Cabe justo. Es el que usan las tres filas siguientes |
| Dividir ese libro, solo | 2.250 | Sin margen; en otra corrida, después de 50.000 saldos, murió |
| Peor escenario, con 4 y con 2 cargas | — | Worker muerto las dos veces |
| Peor escenario, 4 cargas, heap bajado a 1.536 | 2.508 | Terminó en 535,8 s, con 747 de 12.000 productos sin inventario |
| ② Peor escenario, 4 cargas | 2.555 antes de morir | **Worker muerto por memoria** |
| «Reemplazar» 50.000 saldos, tres corridas | 2.526, 2.536 y 2.536 | Terminó, pasado del tope |
| ② «Reemplazar» 50.000 saldos, solo | 2.552 antes de morir | **Worker muerto por memoria.** Antes terminaba |
| ② El mismo, con el heap bajado a 1.536, dos corridas | 2.265 y 2.316 antes de morir | **Worker muerto las dos veces:** `JavaScript heap out of memory` (el mensaje se guardó en la segunda) |

La primera corrida del peor escenario (2.155 MiB) no cuenta: el libro de 100.000 se rechazó y no llegó a leerse.

## Tiempos

| Qué | Medido | Objetivo |
|---|---|---|
| Analizar 50.000 productos | 25,9 s | 3 min: cumple |
| Analizar 50.000 clientes | 307,6 s; vencido a los 600 s; 19,7 s con estadísticas al día | 3 min: **no cumple** |
| Analizar 50.000 saldos | 84,8 y 51,2 s; ② 17,7 y 20 s | 3 min: cumple |
| Dividir 100.000 filas | 91,1 s con 6 columnas; 117 s con 40 | 3 min: cumple |
| Cargar 50.000 productos con existencias y asientos | 1.022,7 + 1.083,5 + 199,6 s | 30 min: **no cumple** |
| Deshacerlos (100.012 ítems) | 2.147,7 s, sin fallos | 30 min: **no cumple** |
| 10.000 productos | cargar 479,2 s; deshacer 538,7 s | — |
| 10.000 filas con variantes | cargar 582,7 s; deshacer 356,2 s | — |
| ② Clientes: 3.000 | cargar 578 s (193 ms por fila) y deshacer 37,7 s. Con 1.000, en la primera ronda, 205 ms por fila. **10.000 y 50.000 no se midieron:** calculados, 32 y 161 min | 30 min: **no cumpliría** |
| ② 10.000 proveedores | analizar 3,0 s; cargar 35,7 s; deshacer 67,8 s | — |
| Tarjetas de «Cantidad» y bodega con 50.000 | 26,9 y 21,1 s dentro de la petición | 60 s del proxy: cumple |
| «Importar» de la parte 2 con 50.000 | 12,9 s | 60 s: cumple |
| Contar un archivo de 24 MB en «Analizar» | 4,4 y 4,9 s | 60 s: cumple |
| Lista de segmentos de 10.000 | editar 1,5 s; deshacer 196,6 s | — |
| Huella de 10 archivos de 5 MB a la vez | hasta 7,2 s; el proceso de la API, que también es el cliente de la prueba, de 1.239 a 1.627 MiB | — |
| PDF de 500 páginas sin IA | 5,9 s | — |
| Factura de 300 líneas | transacción mayor de 1,1 s | 15 s: cumple |
| ② La misma en 1, 5, 10 y 50 páginas | elegir el módulo de una página: hasta 0,1, 0,2, 0,6 y 2,9 s; editar una celda con 50 páginas, 1,9 s; una sola orden y 300 filas recibidas en el resumen | — |
| Segunda conexión de `callerTxFiscalContext` | 6 a 27 ms por orden; hasta 48 con 4 facturas a la vez | — |
| Dos cargas de saldos a la vez, misma contabilidad | 0 s por la numeración y 2,4 s por la apertura; una queda y la otra se rechaza con aviso | 5 s: cumple |
| «Reemplazar» saldos con otra tienda cargando y otra deshaciendo | **15,4 s** por la numeración; el deshacer quedó `partial` | 5 s: **no cumple** |
| Asientos manuales durante «Reemplazar» | el más lento, 458 ms; un 409 por número repetido en cada corrida. ② En las tres corridas en que el worker murió, un asiento manual esperó 16,4, 21,4 y 24,3 s y falló: su transacción tiene 5 s | 2 s: **② no cumple** |

**Clientes.** Cifrar la clave de cada cliente nuevo ocupó 545 de los 578 s: el 94 % (② medido con un cronómetro sobre `bcrypt.hash`, de costo 12). El ritmo casi no cambia entre 1.000 y 3.000 filas, por eso el cálculo es razonable. Bajar el costo no es gratis: esa clave protege una cuenta. Lo que conviene revisar es si un cliente importado, que no tiene clave propia, necesita una cifrada en ese momento.

**Choque de números en asientos manuales.** Con una caja y sin carga hubo 0 rechazos; con dos cajas y sin carga, entre 34 y 41. El choque ya existía: el asiento manual no toma el candado de numeración. §12.2 pide que no ocurra, así que **no cumple** y necesita dueña.

**Ritmo (u6-33).** Con cargas de 400 productos, el código actual tarda un 12 % más que el de `f669b25e63` y cerca de la mitad es el tamaño de página. El resto del 46 % y del 31 % no se reproduce con 400 productos; la causa no está probada. Conviene dejar páginas de 50.

## Qué hacer con los límites (los integra el padre en `IMPORT_LIMITS`)

| Valor | Hoy | Propuesta |
|---|---|---|
| Cargas a la vez | 4 | 2 hasta volver a medir con u5-18. Bajar el número **no basta**: con 2 también murió, y «Reemplazar» saldos muere solo. El lector por partes de u5-18 no toca ese caso |
| Análisis a la vez / IA a la vez | 3 / 3 | Sin cambio |
| Tope descomprimido / heap del hilo | 128 MB / 512 MB | Sin cambio: 120 MB usan 451 |
| `tx.applyPage` | 15 s | Sin cambio: la mayor de productos fue de 3,7 s |
| `tx.revertItem` | 15 s | Para saldos, el plazo de `accountingTable`: un ítem es el asiento de 50.000 líneas y tarda de 12 a 18 s |
| `tx.accountingTable` | 10 min | 2 min: la mayor duró 42 s |

Conviene pasar a segundo plano la respuesta de las tarjetas de «Cantidad» y bodega.
