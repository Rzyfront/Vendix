# Medir la velocidad de la tienda

Abre la tienda como un celular (4G y procesador reducido), repite cada página y muestra la mediana. Necesita Node 22+, Chrome y, para el laboratorio, `openssl` y las dependencias del repo. No instala nada.

## Laboratorio: comparar antes y después

Sirve un build real con una API y unas fotos inventadas (carta de 153 platos). No toca producción ni usa datos de clientes.

```bash
cd apps/frontend
npx ng build --configuration production --stats-json --output-path /tmp/perf-nuevo
cd ../..
node scripts/perf/measure-web.mjs --dist /tmp/perf-nuevo/browser --out /tmp/nuevo.json
```

Para el «antes», compila el commit anterior en otra carpeta y agrega `--api old`: la API simulada responde sin comprimir y sin recordar CORS.

Por defecto todas las fotos tienen tamaños livianos, como queda una tienda ya convertida. Con `--sizes 0` ninguna los tiene (dominio de imágenes apagado) y con `--sizes 0.5`, la mitad. Son fotos inventadas: el peso real por tienda sale de la simulación de `build-public-images.js --sample` (ver `infra/cloudfront/images/README.md`).

## Tienda publicada

```bash
node scripts/perf/measure-web.mjs --url https://<tienda> --paths /,/cartas --out /tmp/tienda.json
```

Solo abre páginas públicas: no inicia sesión ni agrega al carrito. Cada visita baja fotos reales, así que usa pocas corridas.

## Opciones

| Opción | Para qué |
|---|---|
| `--paths /,/cartas` | Páginas a medir |
| `--runs 5` | Corridas por página |
| `--network 4g` | `4g` (9 Mbps, 100 ms, procesador ÷4), `4g-lento` (1,6 Mbps, 150 ms, procesador ÷6) o `sin-limite` |
| `--sizes 1` | Parte de las fotos con tamaños livianos, de 0 a 1 |
| `--scroll` | Además baja hasta el final y suma todas las fotos |
| `--screenshot <prefijo>` | Guarda una captura de la primera visita |
| `--label <texto>` | Nombre dentro del archivo de resultados |
| `--out <archivo>` | Guarda el resultado completo |

## Peso de una foto al subirla

```bash
node scripts/perf/measure-upload.mjs                      # las 7 fotos del carrusel del repo
node scripts/perf/measure-upload.mjs foto.jpg --out /tmp/subida.json
```

Usa el mismo código de la app en Chrome. `antes_kB` es el JPEG en base64 que viajaba dentro del guardado; `ahora_kB`, el archivo que se sube al elegir la foto; `reducir_s`, la mediana de 5 corridas en ese equipo. Con `--use banner` o `--use logo` aplica esos límites. No sube nada a ningún servidor.

## Copia del catálogo

```bash
node scripts/perf/measure-catalog-copy.mjs                    # 153 productos, 40 respuestas
node scripts/perf/measure-catalog-copy.mjs --out /tmp/copia.json
```

Necesita Docker. Crea un Postgres propio con datos inventados, compara cartas, lista y ficha con y sin copia, y lo borra al terminar; tarda cerca de un minuto. **No puede tocar otra base:** no lee `DATABASE_URL` ni los `.env`. Usa el código real del catálogo y falla si la respuesta cambia con la copia.

- `consultas_sin` y `consultas_con`: consultas a la base por respuesta.
- `ms_sin` y `ms_con`: mediana del tiempo del servidor.
- `ms_tras_editar`: la primera visita tras una edición, que arma la copia.

Redis se simula en memoria: en producción se suma ese viaje. Las consultas se repiten iguales; los milisegundos dependen del equipo. Con `--products` y `--runs` cambias el tamaño.

## Qué significa cada dato

- `lcp_s`: segundos hasta ver la imagen o el texto principal.
- `cls`: cuánto se mueve la página al cargar; bueno hasta 0,1.
- `preflights`: verificaciones CORS del navegador.
- `api_repeated` (en el archivo): consultas pedidas más de una vez.

El laboratorio sirve para comparar dos versiones entre sí. No reproduce la distancia ni la carga del servidor real.

## Límites de peso en CI

`apps/frontend/scripts/bundle-budget.cjs` suma el código que baja cada pantalla y falla si pasa el límite, o si la tienda o el ingreso vuelven a cargar gráficos, mapas o DIAN. Los límites están en `apps/frontend/scripts/bundle-budget.json`; súbelos solo con una razón escrita en el PR.
