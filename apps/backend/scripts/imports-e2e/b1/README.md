# Aceptación de la entrega básica del importador (u6-qa1, B1)

> Como dueño de una tienda que viene de otro sistema, quiero subir mis productos, clientes y proveedores en Excel y ver cuáles ya tengo, para empezar a trabajar en Vendix sin digitarlos y sin dañar lo que ya había.

Los casos recorren el importador **por HTTP**, como la pantalla, contra el `main.ts` real levantado dentro del propio spec (mismos guards, pipes, colas y workers). La base se comprueba con SQL aparte. Ninguna pieza es la de desarrollo: Postgres y Redis son contenedores desechables y S3 es un simulador que habla el protocolo de AWS.

- Resultados y mediciones: [`INFORME.md`](INFORME.md)
- Lo que falta de personas y de AWS antes de publicar: [`PUERTA-B1.md`](PUERTA-B1.md)

## Correrlo

```bash
cd apps/backend/scripts/imports-e2e/b1
./preparar.sh                       # contenedores, migraciones, seed y cliente Prisma de la rama (en /tmp)
./correr.sh aceptacion.e2e-spec.ts  # C00–C25 · un archivo por turno del cerrojo de pruebas
./correr.sh compuerta.e2e-spec.ts   # G01–G08 · nada de O2–O4, vías viejas, menú
./correr.sh retencion.e2e-spec.ts   # R01–R05 (R02 en dos órdenes) · la purga con dos conexiones y fugas de datos personales
B1_DB=vendix_db_test ./correr.sh h1.e2e-spec.ts            # H1 · base solo con migraciones
./medir.sh M1                       # M1 | M2 | M3 · memoria, en Node a secas y con el heap del worker de producción
B1_MEDIR=M4 ./correr.sh mediciones-carga.e2e-spec.ts       # M4 · páginas y borrador grande
B1_MEDIR=M4E ./correr.sh mediciones-carga.e2e-spec.ts      # M4E · editar una celda con hoja de existencias
./correr.sh mediciones-busqueda.e2e-spec.ts                # M5, M6
./correr.sh mediciones-archivos.e2e-spec.ts                # M7, M8, M9
./limpiar.sh                        # borra contenedores y temporales
```

**`preparar.sh` no admite dos corridas a la vez.** Los contenedores tienen nombre fijo y lo primero que hace es borrarlos: lanzarlo mientras otra persona o agente prueba le destruye su base. Antes, mira que no estén vivos (`docker ps | grep b1_aceptacion`).

La pantalla se comprueba aparte, con Karma (los 506 specs del informe):

```bash
cd apps/frontend
heavy-lock.sh run -- npx ng test --watch=false --browsers=ChromeHeadless \
  --include='src/app/core/services/menu-filter.service.spec.ts' \
  --include='src/app/private/layouts/store-admin/store-admin-menu-items.spec.ts' \
  --include='src/app/shared/services/import-launcher.service.spec.ts' \
  --include='src/app/private/modules/store/settings/imports/**/*.spec.ts'
```

La evidencia de cada caso queda en `/tmp/b1-aceptacion/evidencia-<archivo>.jsonl`, que `limpiar.sh` borra; la del informe está guardada en [`EVIDENCIA.jsonl`](EVIDENCIA.jsonl). Con `B1_LOGS=1` se ven los errores de la app y cada vista de la importación.

`medir.sh` no usa Jest: dentro de Jest el proceso parte de unos 2,5 GiB antes de importar nada, y taparía la memoria de la app.

`levantar()` se niega a arrancar si la base no es una de las desechables permitidas (`src/testing/destructive-e2e.guard.ts`).

## Medición de carga (u5-15)

[`../../imports-load-test.ts`](../../imports-load-test.ts) mide 10.000, 50.000 y 100.000 filas con la API en su proceso y el worker en un contenedor con los límites de producción. Resultados: [`MEDICION-CARGA.md`](MEDICION-CARGA.md).

```bash
cd apps/backend
zsh scripts/imports-e2e/b1/preparar.sh        # la misma base, Redis y cliente de arriba
export B1_PRISMA_CLIENT=/tmp/b1-aceptacion/client B1_CACHE=/tmp/b1-aceptacion/jest-cache B1_REDIS_PORT=55462
export DATABASE_URL=postgresql://vendix:vendix@localhost:55461/vendix_e2e VENDIX_DESTRUCTIVE_E2E=1
export B1_EVIDENCIA=/tmp/evidencia-carga.jsonl U515_ESCALA=0.02 U515_FASES=reposo,p10k
heavy-lock.sh run -- zsh -c 'node scripts/imports-e2e/b1/sin-jest.cjs --precalentar && node --expose-gc --max-old-space-size=4096 scripts/imports-e2e/b1/sin-jest.cjs scripts/imports-load-test.ts'
zsh scripts/imports-e2e/b1/limpiar.sh carga   # además, el worker y la carpeta de trabajo
```

| Variable | Qué hace |
|---|---|
| `U515_FASES` | Las fases que corren, separadas por coma: los `fase('…')` del script. Sin ninguna, o con un nombre que no existe, la corrida falla y las lista |
| `U515_ESCALA` | 1 es el tamaño real; 0.02, un ensayo que no cuenta como medición |
| `U515_NODE_MODULES` | Volumen de Docker con `node_modules` de linux-musl. Sin ella usa el del contenedor `vendix_backend`. Para crear uno: `docker run --rm -v vendix_nm:/app/node_modules -v $PWD/package.json:/app/package.json:ro -v $PWD/package-lock.json:/app/package-lock.json:ro -w /app node:20-alpine npm ci` |
| `U515_DIR` | Carpeta de trabajo (`~/.openclaw/tmp/u515`); debe estar bajo `$HOME` para que Docker la comparta |
| `U515_SRC` | Otro `src/` para el worker. Así se compararon versiones: `git archive <commit> apps/backend/src \| tar -x -C <carpeta>`; para páginas de 100, esa copia con `STOCK_PAGE_ROWS` (`import-apply.runner.ts`) en 100, y para el peor escenario con 2 cargas, con `IMPORT_APPLY_QUEUE_CONCURRENCY` (`import-apply.types.ts`) en 2 |
| `U515_PEOR` | Qué partes del peor escenario corren: `lector`, `cargas` e `ia`. Sin ella, las tres. Sirve para saber cuánta memoria pone cada una |
| `U515_PERFIL` | Carpeta donde guardar el perfil de CPU de la API en cada tarjeta y en la vista previa del deshacer |
| `U515_MASIVA`, `U515_SEGMENTOS`, `U515_OCUPADAS` | Filas de `accion-masiva` (50.000), miembros de `segmentos` (10.000) y productos con el inventario ocupado de `retomar-inventario` (500) |
| `U515_HEAP`, `U515_ANCHO`, `U515_LATENCIA_MS`, `U515_CLIENTES`, `U515_PROVEEDORES`, `U515_VECES`, `U515_TRAMO_MIN`, `U515_DESHACER_MIN` | Heap del worker, filas del libro ancho de `peor`, espera del modelo simulado, filas por cargar, repeticiones de `ritmo` y de `hilo-solo`, y corte de cada tramo |

Cada línea de evidencia guarda el commit (o `U515_SRC`), el heap del worker, las cargas a la vez y las filas por página. `memoria_mib.en_el_pico` dice a los cuántos segundos cayó el pico, cuánto era heap y si se estaba leyendo un libro. `node_mib.fuera_tras_limpiar` es lo que sigue ocupado fuera del heap justo después de una limpieza: archivos retenidos, no basura. `lectura_mas_larga_s` se compara con los 120 s que tiene una lectura. Si el worker muere, guarda además su última memoria y los asientos manuales medidos hasta ahí; las fases que siguen fallan con «No corrió» y no dejan línea.

`hilo-solo` mide el hilo lector sin API ni worker: la memoria anónima que agrega a un contenedor suelto al leer 100.000 × 40, con el Excel compartido y copiado, `U515_VECES` de cada uno (3 si no se indica).

`partes` mide de qué está hecha la memoria, sin API ni worker y siempre después de limpiar: el heap de cada librería, el de uno a cuatro clientes de Prisma y lo que retiene fuera del heap la lectura de un PDF de 50 páginas, con las páginas de verdad y un almacén que no guarda. Con `U515_SRC` se repite sobre otro código.

`avisos_inventario` trae cada producto que quedó sin inventario, con su importación, su fila y el motivo guardado en `import_staging_rows.errors`. Se lee de la base al terminar la carga. En `dos-cargas-saldos`, `cumple` dice por separado la numeración y la apertura, con la espera de esta en `espera_apertura_ms`.

La carga de 50.000 va por tramos: `cadena`, luego `cadena-seguir` hasta completar y al final `cadena-deshacer`, sobre la misma base.
