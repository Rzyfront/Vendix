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
- [x] Órdenes con pronombre («créame», «ajústalo», «me creas») ya no se toman como preguntas
- [x] Formas comunes de ordenar, sin depender solo de una lista de verbos («¿me apruebas…?», «transfiere…», «dame de alta…») precargan su herramienta
- [x] Listas largas en la medición
- [x] Con un modelo de Anthropic, llamar una herramienta no cargada ya no corta la respuesta
- [x] Precio de la voz en la configuración de Super Admin
- [x] La voz entregada sin precio cuenta como «Sin precio» en el reporte de costos
- [x] Un título que pasa de 4 segundos se cancela y no gasta de la bolsa
- [x] Órdenes que dependen del contexto («¿los apruebas?», «dame un cupón», «si hay menos de 10 pide 20 más»)
- [x] «¿Cuáles…?» se lee como pregunta y no precarga herramientas que cambian datos
- [ ] Evaluaciones en vivo antes y después: esperan que Rafael apruebe un tope de gasto y dónde correrlas (base clonada y servidor encendido)

## Log

- 28-dic: el proveedor fijo no se enciende sin comparar calidad, velocidad y costo con las mismas preguntas.
- 28-dic: `prompt_tokens` del registro no incluye lo que salió de la caché; los totales de los paneles suman las columnas.
- 28-dic: medición repetida tras la corrección 1 y con develop al día: −17,3 % otra vez. Entre un mensaje y el siguiente, la lista de herramientas coincide desde el comienzo en 53,8 % (antes 51,0 %): entre mensajes casi no hay mejora de caché por este lado. Falta medir la caché real del proveedor.
- 28-dic: la voz con Gemini o MiniMax directos queda en costo cero hasta poner su precio en Super Admin → Motor de IA (campo «Precio de la voz»); la conversación de voz en vivo de Vexi no se registra (ya era así).
- 28-dic: límite aceptado: algunas órdenes todavía se leen como preguntas («¿cierras la caja?», «revisa la orden 12 y confírmala»). Su herramienta no se precarga y puede costar una vuelta más; permisos y aprobaciones no cambian. No se siguen sumando verbos. Alternativa sin medir: precargar la escritura cuando sea la de mayor puntaje.
- 28-dic: el costo tardío de la voz espera en memoria hasta 42 segundos; si el servidor se reinicia en ese lapso, la fila queda en cero y sale como «Sin precio».
- 28-dic: la vista previa agrega unos 2 KB por resultado largo y se reenvía en cada paso. Se paga con evitar 9 de cada 100 relecturas (estimado, listas de 60 filas); se deja del mismo tamaño.
- 28-dic: otro caso del mismo límite: una orden después de una pregunta («¿cuánto vendí ayer? Liquida la nómina») puede leerse como pregunta.
- 28-dic: al pasar de 20 mensajes sin resumir, o al llenarse el contexto, el resumen corre antes de responder, con tope de 10 segundos; si no llega, se usa el respaldo. Falta medir la espera en vivo.
- 28-dic: el consumo por grupo de «Mi suscripción» ahora suma lo que salió de la caché, también en lo ya guardado del mes: la cifra puede subir al publicar. La bolsa ya lo contaba; no se cobra más.
- 28-dic: la migración del proveedor pasa a `20270622090500`: develop ya usa `20270622090000` (campañas). Mismo nombre y mismo SQL que en la unión #2378.
