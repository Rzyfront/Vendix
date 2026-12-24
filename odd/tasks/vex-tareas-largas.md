# Vex termina tareas largas con una sola ronda de preguntas

## Specs

**Historia.** Como dueño o administrador en Vex, quiero pegar una tarea larga (25 ingredientes para 5 recetas), responder todas las dudas juntas y recibir una sola tarjeta, para no contestar lo mismo varias veces.

**Decisión de negocio.** Una ronda de preguntas por tarea. Lo dudoso se aparta con su razón y el resto se propone. El consumo sigue saliendo del cupo del plan de la tienda.

- S1 · Vex consulta primero y pregunta todo junto, en una lista numerada, tenga o no un plan interno.
- S2 · Una pregunta ya hecha en la tarea no se repite, salvo que la respuesta no se entienda.
- S3 · Lo leído sirve en el turno siguiente de la misma tarea y se relee una vez justo antes de proponer. Si cambió, se recalcula. Otro pedido empieza limpio.
- S4 · Ya no hay tope de 10 lecturas. El turno cierra tras 3 rondas seguidas con la misma consulta y la misma respuesta, o 6 sin nada nuevo.
- S5 · Una tarea con plan abierto que no cupo en el turno continúa a la vista de la persona, y también con la ventana cerrada, máximo 3 veces seguidas; después pide «sigue».
- S6 · Aprobaciones, permisos y separación entre tiendas no cambian.

**Archivos críticos.** `ai-engine/tasks/agent-task-memory.ts` (nuevo), `agent-durable-session.service.ts`, `ai-agent.service.ts`, `planning.tools.ts`, `vexi-plan-state.service.ts`, `ai-chat.service.ts`.

**Se reutiliza.** `ai_agent_tool_results` (fila interna, sin migración), la bitácora de turnos y la espera de `vex-continua`, y las lecturas auditadas como paralelas.

## Tasks

- [x] T1 Preguntas juntas, con o sin plan (S1, S2)
- [x] T2 Memoria de la tarea y relectura antes de proponer (S3, S6)
- [x] T3 Freno por falta de avance (S4)
- [x] T4 Continuación en el servidor (S5)
- [x] T5 Specs y CI

## Log

- 24-dic · **Causa:** preguntar sin plan interno se rechazaba y solo cabía una pregunta; la respuesta de la persona abría un objetivo nuevo sin lo leído; el freno de 10 lecturas no actuaba en el chat porque ese camino siempre trae plan; continuar dependía del navegador.
- 24-dic · Revisión r1: la pantalla de Vex no mostraba la continuación; ahora la encadena, se engancha si el servidor fue primero y lo indica al abrir el chat entre dos turnos (`turn.resuming`). El freno compara los datos completos de una respuesta resumida; se recuerdan listas de hasta 16.000 caracteres y todas las preguntas; «Detener» y «sigue» no pierde lo leído.
- 24-dic · Revisión r2: la tarea también sigue sola cuando el tiempo del turno se acaba a mitad de una consulta, sin perder el plan; si había un cambio a medio proponer, no sigue sola. Una misma tarea tiene 30 minutos de trabajo en total: con turnos de 10 minutos son 2 continuaciones, y después «sigue» abre una nueva que conserva lo leído, no el plan. «Detener» guarda lo leído en ese turno. Si tras las preguntas la persona pide otra cosa, Vex recibe la instrucción de ignorar la tarea anterior.
- 24-dic · Falta el recorrido con Vex en vivo: se hace en una tienda demo después de publicar.
