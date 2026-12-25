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
