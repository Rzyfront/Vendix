# u6-qa2 · Aceptación de O2: repetidos y deshacer

**Resultado:** las cuatro opciones y su deshacer cumplen en productos, clientes y
proveedores cuando se eligen por fila o para todos. **«Crear y actualizar» no
cumple todavía** en las direcciones (H1, es de u6-35): O2 no debe entregarse sin
esa corrección. Lo demás de ese movimiento sí vuelve a su foto.

Todo corrió con la app real (`main.ts`) por HTTP, comprobado con SQL propio. No
hubo navegador. Los datos de cada caso están en `EVIDENCIA.jsonl`; cómo correrlo
y qué es una «foto», en [README.md](README.md).

## Historia y pasos

Como dueño que vuelve a subir su lista, quiero elegir qué hacer con cada repetido
y poder deshacer la carga, para poner al día mi tienda sin perder nada.

1. En Importación inteligente subo un Excel con registros que ya tengo. Salen
   «Ya existe», con lo que cambiaría.
2. Elijo en cada fila, o para todos: actualizar, reemplazar, crear aparte o dejar
   como está. Cargo.
3. Pulso «Deshacer». La tienda queda como antes; lo que ya usé se queda y dice
   por qué.

## Casos

| Caso | Qué comprueba | Resultado |
|---|---|---|
| P1 | Productos: una opción distinta por fila, existencias, asiento y deshacer | Cumple |
| P2 | Productos: cada opción para todos, una importación por opción | Cumple |
| P3 | Productos con tallas: actualizar y reemplazar, y deshacer | Cumple |
| P4 | Otro costo en el archivo: no cambia y lo dice | Cumple |
| P5 | Talla nueva con existencias: solo ella se queda, en 0 y con su texto (§5.3.1); el producto, S y M vuelven a su foto | Cumple (era H2) |
| P6 | Tallas en filas con el mismo código y sin «SKU padre» | Carga una; ver O1 |
| P7 | Categoría y marca que crea la importación: no quedan huérfanas | Cumple |
| T1, T2 | Lo mismo de P1 y P2 en clientes y en proveedores | Cumple |
| T3 | «Reemplazar» con el teléfono vacío en todas las filas: sin asignar la columna no cambia; asignada, se limpia y al deshacer vuelve | Cumple (era H3) |
| D1 | Deshacer lo cargado con el alcance de B1 | Cumple, y se puede volver a cargar; ver O5 |
| D2 | Ventas, cliente con compra y proveedor con orden, después de cargar: registros, existencias, capas de costo y asientos | Cumple |
| D3 | «Crear y actualizar» deshecho tras la carga completa, tras un corte sin continuar y tras «Continuar», en los tres módulos y en productos también con conteo | Cumple en todo menos las direcciones. En clientes, sin continuar, pide «Continuar» primero |
| H1 | Lo mismo de D3 con la foto completa, direcciones incluidas | **No cumple**: 5 casos `it.failing` |
| D4 | «Actualizar» para todos, cortado, en los tres módulos | Cumple, también direcciones |
| D5 | Segunda dirección que no alcanzó a cargar: reintentar | Cumple; ver O2 |
| D6 | «Detener» a la mitad y «Continuar» (u2-13) | Cumple: 50 de 400 al parar, 400 sin repetir al terminar |
| D7 | Deshacer un módulo, una fila y el resto | Cumple |
| D8 | Cajero (403), otra tienda (404) y plazo vencido (409) | Cumple |
| D9 | Compuerta de O2: 4 opciones y deshacer abiertos; 22 destinos, IA y PDF cerrados | Cumple |
| D10 | Ajuste de inventario por la vía de siempre, comparado con la base | Cumple |
| Pantalla | Botones «Detener» y «Continuar», `apply-step.component.spec.ts` | 74 de 74 |

D1 emula el alcance de B1 (solo «Dejar como está» y sin deshacer) mientras carga,
y devuelve el de O2 para deshacer. En D3 el corte es justo después de que la
página escribió y antes de que ninguna fila lo cuente: quedaron 50 productos y
100 proveedores escritos sin contar, y deshacer los reconoció todos. Con «Stock
inicial», un producto que ya estaba conserva su inventario; por eso hay otro caso
con conteo (de 5 a 8 unidades), que sí mueve existencias y asiento y los devuelve. De un cliente
al que solo se le agregó una dirección no se puede saber si lo escribió la página:
Vendix responde «Pulsa «Continuar» primero» y no toca nada (regla de u6-26).

D2: quedan bloqueados el producto actualizado y el nuevo que se vendieron, el
cliente nuevo que compró y el proveedor nuevo con orden: siguen exactamente como
estaban al pedir deshacer. Los demás vuelven a su foto. De los 8 asientos de
inventario se revierten una vez los 6 de los ajustes deshechos, por 54.000, y no
se tocan los 2 de lo vendido. Reintentar los bloqueados no cambia nada.

D5 y los cortes se provocan desde la prueba: en D5 se da por vencido el plazo de
la página, y en D3 y D4 se tumba el proceso de la carga dentro de la página.

## Corridas

27 de diciembre de 2026, sobre la rama con la integración `181aea8fda` ya unida y
un entorno nuevo con todas sus migraciones.

| Archivo | Resultado |
|---|---|
| `repetidos.e2e-spec.ts` | `Tests: 13 passed, 13 total` |
| `deshacer.e2e-spec.ts` | `Tests: 29 passed, 29 total`; 5 son `it.failing` de H1 |
| `mediciones.e2e-spec.ts` | `Tests: 4 passed, 4 total` |

«Pantalla» no se repitió en esta corrida: 74 de 74 es de la anterior, y la unión
no cambió esa parte.

## Hallazgos

### H1 · «Crear y actualizar» no devuelve las direcciones · ALTO · u6-35
- **Qué pasa:** subo proveedores con otra ciudad y «Crear y actualizar», y
  deshago. El nombre y el teléfono vuelven; la ciudad se queda en la del archivo.
  Vendix dice «Deshecha», 0 bloqueados. En clientes, la dirección agregada se queda.
- **Cuándo:** siempre, comprobado con la carga completa y con la cortada.
  Direcciones que no volvieron: proveedores, 120 de 120 completa, 100 de 100
  cortada sin continuar y 120 de 120 tras «Continuar»; clientes, 30 de 30 completa
  y 30 de 30 tras «Continuar». Con «Actualizar» o «Reemplazar» no pasa (D4, T1, T2).
- **Clientes, además:** la vista previa promete deshacer y no se deshace nada.
  Completa: ofrece 30, deshace 0 y 30 salen «no aplica». Tras «Continuar»: los 10
  que la página cortada ya había escrito terminan «sin cambios» y quedan fuera del
  plan; ofrece 20 y deshace 0.
- **Casos:** `H1`, marcados `it.failing`. Solo comparan lo que D3 dejó listo: un
  fallo al preparar sale en rojo en D3, y D3 exige que lo único distinto sean
  direcciones con la ciudad del archivo. Al unir u6-35 se les quita `.failing`.

### H2 · Talla nueva que impedía que volviera el precio · CORREGIDO
- Una talla creada por la misma carga retenía al producto con el motivo «Ya se usa
  en otros registros». Corregido en `cce768c6ff` y comprobado en P5: un solo
  bloqueado, la talla.

### H3 · «Reemplazar» y una columna vacía en todas las filas · NO ES DEFECTO
- Decidido: una columna sin ningún dato queda sin campo a propósito, para que un
  archivo con columnas de sobra no borre datos. T3 comprueba las dos mitades.
- Queda el aviso en pantalla, de u5-31: hoy la fila dice «una celda vacía limpia el
  dato» también cuando esa columna no está asignada.

### Observaciones
- **O1 (P6):** tallas en filas con el mismo código y sin «SKU padre» → solo carga
  una; las demás dicen «Esta fila se repite en el archivo». Avisa, pero no dice
  que falta la columna del producto.
- **O2 (D5):** al reintentar la segunda dirección, la fila sale «Ya existe» con
  «Dejar como está». Hay que elegir «Actualizar» para que se agregue; si no, no
  carga y nada lo explica.
- **O3 (D2):** en la lista de lo que no se deshizo, un cliente sale con su
  documento y no con su nombre (u5-36). Productos y proveedores sí salen con el nombre.
  En la vista previa, el detalle por ítem (`blocked`) separa el producto de su
  inventario, cada uno con su motivo; el resumen por registro (`blocked_records`)
  coincide con el archivo.
- **O4:** los casos de B1 comparten una configuración de Jest que ya no convierte
  `oidc-provider` (llegó con el módulo MCP). Con ella la app no arranca. Aquí se
  corrigió en `jest.o2.config.js`; `b1/` no es de esta unidad.

- **O5 (D1):** lo que archivó un deshacer sí vuelve al subir otra vez el archivo,
  con su inventario, si se elige «Actualizar»: ahí dice «Se reactiva». Pero antes
  de elegir solo dice «Ya existe y está archivado. No se carga», sin mencionar esa
  salida, y si se confirma así se cargan 0 filas.
- **O6:** al terminar un deshacer, la consulta puede decir por un instante que ya
  terminó y que la importación sigue «deshaciendo». La siguiente lo corrige.

## Mediciones

En la Mac, con otros procesos corriendo. Son una muestra, no un límite; falta
medir en el servidor de producción.

| Qué | Página más lenta | Filas con `page_time_exhausted` |
|---|---|---|
| 100 productos con 3 tallas (400 filas), sin cantidad | 3,9 s | 0 |
| 100 productos con 3 tallas (400 filas), con cantidad | 2,6 s | 0 |
| 25 clientes con dirección | 0,1 s | 0 |

- **Varían con la carga de la Mac:** en la corrida anterior, las mismas páginas de
  productos tardaron como máximo 0,5 s sin cantidad y 6,0 s con cantidad. Tampoco
  hubo filas sin tiempo.
- El plazo de los repetidos elegidos es de 10 s y el de las existencias, de 13 s.
- **Tamaño real de la página:** la ficha pedía 100 productos con variantes y 25
  clientes por página, y hoy ninguna es así de grande. La de productos es de 100
  filas, o sea 25 productos con sus 3 tallas; con cantidad es de 50 filas, unos 12
  productos. La de clientes es de 10: los 25 fueron en 3 páginas.
- **Venta de un producto dentro de una página de conteo** (50 productos, 4 veces):
  esperó entre 2,5 y 2,7 s, lo que dura la página completa. Sin conteo, una venta
  tardó entre 0,1 y 0,5 s. Ninguna falló ni perdió unidades: quedó lo contado
  menos la vendida. Si la página llega a su plazo, la espera también.
- **Deshacer 400 productos con existencias** (D6): 59,9 s en esta corrida, con los
  400 con su inventario. En la anterior, 70,1 s, y 10 de los 400 quedaron sin
  inventario por falta de tiempo en su página; Vendix lo dijo (tema de u6-33).

## Cobertura que falta

- Recorrido en pantalla con navegador, a 390 y 1440 de ancho, incluido «Continuar»:
  aquí se probó con las llamadas de la pantalla (D6) y la spec del componente.
- Tiempos en el servidor de producción.
- Tiendas que exigen aprobar los ajustes: aquí ninguna la tenía encendida.
