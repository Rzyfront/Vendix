# Aceptación de O2: repetidos y deshacer (u6-qa2)

> Como dueño que vuelve a subir su lista, quiero elegir en cada repetido si lo
> actualizo, lo reemplazo, creo otro aparte o lo dejo como está, y poder deshacer
> la carga, para poner al día mi tienda sin perder nada.

Usa el entorno de `../b1/` (la app real de `main.ts` dentro del caso, por HTTP,
con Postgres y Redis desechables y un S3 simulado) y comprueba todo con SQL
propio. Los resultados están en [INFORME.md](INFORME.md) y los datos de cada
caso en `EVIDENCIA.jsonl`.

## Correrlos

```bash
cd apps/backend/scripts/imports-e2e/o2
export PATH=$HOME/.nvm/versions/node/v24.21.0/bin:$PATH
./preparar.sh                          # contenedores o2_aceptacion_*, puertos 55861 y 55862
./correr.sh repetidos.e2e-spec.ts      # las cuatro opciones, por fila y para todos
./correr.sh deshacer.e2e-spec.ts       # ventas después, cortes, alcance de B1, «Continuar»
./correr.sh mediciones.e2e-spec.ts     # tiempos por página y espera de una venta
./limpiar.sh
```

`correr.sh` toma el turno de `heavy-lock.sh`: un archivo a la vez. Un caso suelto:
`./correr.sh deshacer.e2e-spec.ts -t 'D5'`. Con `B1_LOGS=1` sale el registro de la app.

## Qué es «igual a su foto»

`foto()` (en `repetidos.ts`) lee de la base, por tienda: productos con sus tallas,
categorías e impuestos; existencias por bodega; capas de costo; saldo de cada
cuenta contable; clientes con sus roles y direcciones; proveedores con su
dirección; y las categorías y marcas de la tienda. El registro va completo, con todas sus columnas.

Quedan fuera solo:

- las marcas de última modificación;
- existencias y capas en cero, que para la tienda son lo mismo que no tenerlas;
- lo archivado, que no sale en ninguna lista. Se exige aparte que ningún producto
  archivado conserve unidades ni costo.

El asiento de una carga deshecha no se borra: queda anulado con su reversión, y
los dos suman cero. Por eso la contabilidad se compara por saldo de cuenta.

Cuando algo se usó después, `fotoMixta()` arma lo que debe quedar: lo usado como
estaba al pedir deshacer y lo demás como antes de importar.
`asientosDelInventario()` comprueba, ajuste por ajuste, cuál asiento se revirtió.

Hoy no hay casos `it.failing`. Si se agrega uno, es un defecto conocido y pasa
mientras siga ahí; al corregirlo se pone en rojo y se le quita `.failing`.

## Pantalla

Aquí no hay navegador. «Detener» y «Continuar» se prueban con las llamadas que
hace la pantalla (caso D6), y sus botones en
`apps/frontend/.../imports/pages/run/apply/apply-step.component.spec.ts`.
