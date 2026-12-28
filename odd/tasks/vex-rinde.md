# Vex: los tokens rinden más (QUI-1474)

## Specs

**Historia.** Como dueño de una tienda en el panel, quiero que cada mensaje a Vex gaste menos de mi bolsa de IA para usarlo más veces al mes sin que deje de hacer nada de lo que hace hoy.

**Cómo se ve.** Las mismas preguntas y los mismos cambios con aprobación responden igual; las conversaciones nuevas reciben un título con el tema; el consumo de IA del mes sube más despacio.

**Criterios**
- Los mismos casos mandan al menos 15 % menos. Medido: −17,3 %.
- Ninguna herramienta deja de poder usarse: la que no se carga está en el índice, se busca o se llama por su nombre.
- Vexi y la voz en vivo no cambian su conjunto de herramientas.
- El registro guarda lo que salió de la caché, quién atendió y el costo de la voz.
- El proveedor de IA no cambia. Fijarlo queda listo y apagado.

**Riesgo alto:** consumo de IA (dinero) y dos migraciones, ambas aditivas.

**Archivos:** `ai-engine/tools/tool-working-set.ts`, `tool-router.service.ts`, `ai-agent.service.ts`, `ai-engine.service.ts`, `ai-logging.service.ts`, `context/turn-context-slot.ts`, `context/tool-result-compaction.ts`, `providers/openai-compatible.provider.ts`.

## Tasks

- [x] Menos herramientas por mensaje
- [x] Orden estable y clave de sesión para la caché
- [x] Vista previa en los resultados largos guardados
- [x] Columnas de caché, proveedor y costo de voz
- [x] Aplicaciones de título y resumen
- [x] Medición antes/después
- [ ] Evaluaciones en vivo (necesitan una base clonada y el servidor encendido)

## Log

- 28-dic: el proveedor fijo no se enciende sin comparar calidad, velocidad y costo con las mismas preguntas.
- 28-dic: `prompt_tokens` del registro no incluye lo que salió de la caché; los totales de los paneles suman las columnas.
