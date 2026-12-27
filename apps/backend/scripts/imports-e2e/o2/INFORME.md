# u6-qa2 · Aceptación de O2: repetidos y deshacer

**Resultado:** las cuatro opciones y su deshacer cumplen en productos, clientes y
proveedores cuando se eligen por fila o para todos. **«Crear y actualizar» no
cumple todavía** en las direcciones (H1, ya es u6-35). Hay dos defectos más, H2 y
H3.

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
| P5 | Talla nueva con existencias: queda en 0 con su texto (§5.3.1) | Cumple |
| P6 | Tallas en filas con el mismo código y sin «SKU padre» | Carga una; ver O1 |
| T1, T2 | Lo mismo de P1 y P2 en clientes y en proveedores | Cumple |
| D1 | Deshacer lo cargado con el alcance de B1 | Cumple, y se puede volver a cargar; ver O5 |
| D2 | Ventas, cliente con compra y proveedor con orden, después de cargar | Cumple |
| D3 | «Crear y actualizar» cortado, deshecho sin continuar y después de «Continuar», en los tres módulos | Cumple, salvo direcciones (H1). En clientes, sin continuar, pide «Continuar» primero |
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
100 proveedores escritos sin contar, y deshacer los reconoció todos. De un cliente
al que solo se le agregó una dirección no se puede saber si lo escribió la página:
Vendix responde «Pulsa «Continuar» primero» y no toca nada (regla de u6-26).

D2: quedan bloqueados el producto actualizado y el nuevo que se vendieron, el
cliente nuevo que compró y el proveedor nuevo con orden. Los demás vuelven a su
foto, y reintentar los bloqueados no cambia nada.

D5 y los cortes se provocan desde la prueba: en D5 se da por vencido el plazo de
la página, y en D3 y D4 se tumba el proceso de la carga dentro de la página.

## Hallazgos

### H1 · «Crear y actualizar» no devuelve las direcciones · ALTO · u6-35
- **Qué pasa:** subo proveedores con otra ciudad y «Crear y actualizar», y
  deshago. El nombre vuelve; la ciudad se queda en la del archivo. Vendix dice
  «Deshecha», 0 bloqueados. En clientes, la dirección agregada se queda.
- **Cuándo:** con la carga completa y con la cortada. Con «Actualizar» o
  «Reemplazar» por fila o para todos no pasa.
- **Casos:** `H1`, marcados `it.failing`.

### H2 · Una talla nueva con existencias impide que vuelva el precio del producto · MEDIO
- **Qué pasa:** tengo una camiseta a 30.000 con S y M. Subo el archivo con 33.000
  y la talla XL con 7 unidades, «Actualizar», y deshago. XL queda en 0, como pide
  §5.3.1, pero la camiseta se queda en 33.000 con el motivo «Ya se usa en otros
  registros». Nadie la usó: el único «uso» es la talla que creó la misma carga.
- **Causa:** el ítem del producto queda bloqueado por el de la talla
  (`revert_ref` → `import_run_items`).
- **Dueña propuesta:** quien siga u3-03 (`adapters/products-import-target.adapter.ts`).
- **Caso:** `H2`, marcado `it.failing`.

### H3 · «Reemplazar» no limpia una columna vacía en todas las filas · MEDIO
- **Qué pasa:** el archivo trae la columna «Celular» vacía en todas las filas y
  elijo «Reemplazar». El teléfono se queda, aunque la fila dice «una celda vacía
  limpia el dato». Si una sola fila trae teléfono, las demás sí se limpian.
- **Causa:** el análisis deja sin campo la columna sin ningún valor, así que para
  la carga esa columna no viene. No se pierde nada, pero la pantalla promete otra
  cosa.
- **Dueña propuesta:** quien siga u6-17, o corregir el texto.
- **Casos:** `H3` en clientes y en proveedores, marcados `it.failing`.

### Observaciones
- **O1 (P6):** tallas en filas con el mismo código y sin «SKU padre» → solo carga
  una; las demás dicen «Esta fila se repite en el archivo». Avisa, pero no dice
  que falta la columna del producto.
- **O2 (D5):** al reintentar la segunda dirección, la fila sale «Ya existe» con
  «Dejar como está». Hay que elegir «Actualizar» para que se agregue; si no, no
  carga y nada lo explica.
- **O3 (D2):** en la lista de lo que no se deshizo, un cliente sale con su
  documento y no con su nombre. Productos y proveedores sí salen con el nombre.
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
| 100 productos con 3 tallas (400 filas), sin cantidad | 0,5 s | 0 |
| 100 productos con 3 tallas (400 filas), con cantidad | 6,0 s | 0 |
| 25 clientes con dirección | 0,2 s | 0 |

- El plazo de los repetidos elegidos es de 10 s y el de las existencias, de 13 s.
- La ficha pedía 25 clientes por página. Hoy la página de clientes es de 10
  (`PERSON_ROWS_PER_PAGE`), así que los 25 fueron en 3 páginas.
- **Venta de un producto dentro de una página de conteo** (50 productos, 4 veces):
  esperó 2,0; 2,2; 2,5 y 2,2 s, lo que dura la página completa. Sin conteo, una
  venta tardó entre 0,2 y 0,5 s. Ninguna falló ni perdió unidades: quedó lo
  contado menos la vendida. Si la página llega a su plazo, la espera también.
- **Deshacer 400 productos con existencias** (D6): entre 39 y 76 s en cuatro corridas,
  según la carga de la máquina. En la última, 10 de los 400 quedaron sin su
  inventario por falta de tiempo en su página, y Vendix lo dijo (tema de u6-33).

## Cobertura que falta

- Recorrido en pantalla con navegador, a 390 y 1440 de ancho.
- Tiempos en el servidor de producción.
- Tiendas que exigen aprobar los ajustes: aquí ninguna la tenía encendida.
