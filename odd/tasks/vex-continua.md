# Vex sigue trabajando aunque salgas de la ventana

## Specs

**Historia.** Como dueño o administrador en el panel de la tienda, quiero que Vex siga con lo que le pedí aunque me salga de su ventana, para encontrar el resultado al volver.

**Decisión de negocio.** El turno es de la persona, no de la pestaña. Solo lo paran «Detener», los límites normales de tiempo y saldo, o perder el acceso a Vex.

- S1 · Salir, cambiar de módulo, recargar, cerrar o perder la señal no detiene el turno.
- S2 · Al volver (otra pestaña, otro equipo, otro proceso de la API) se retoma en vivo sin repetir texto, o está el resultado.
- S3 · Señal discreta en el botón de Vex del encabezado y aviso al terminar o al necesitar aprobación.
- S4 · Lo que requiere aprobación espera 24 h; nunca se aprueba solo; si los datos cambiaron, se vuelve a proponer.
- S5 · Reinicio del servidor: estado «se interrumpió» con «Reintentar»; nunca se reejecuta solo.
- S6 · Un turno a la vez por conversación; saldo agotado y acceso revocado dejan un estado claro.
- S7 · La voz se calla al salir.

**Archivos críticos.** `ai-chat/chat-stream-replay.ts`, `ai-chat/chat-turn-journal.service.ts` (nuevo), `ai-chat.service.ts`, `vex-chat.store.ts`, `core/services/vex-turn-activity.service.ts` (nuevo), `header.component.ts`.

**Se reutiliza.** Búfer de reanudación, `VexiStreamIntentService`, objetivos durables, `pending_batch_continuation`, `ToastService`. Sin migraciones: el estado vivo es de Redis y el resultado ya vive en `ai_messages`.

**Fuera de alcance.** Los chats de diseño (apps, plantillas, flujos) conservan su comportamiento: cerrar el panel detiene el turno.

## Tasks

- [x] T1 Backend: turno desligado, bitácora en Redis, detener, estado, candado, acceso revocado (S1, S2, S5–S7)
- [x] T2 Backend: lotes esperan 24 h con revalidación (S4)
- [x] T3 Frontend: retomar, detener, reconectar (S1, S2, S5)
- [x] T4 Frontend: señal y aviso (S3)
- [x] T5 Specs, CI, reporte y PR

## Log

- 23-dic · **Causa del aviso «La respuesta se detuvo…»** (leída en el código, no reproducida en vivo): al cortarse la conexión, el servidor cancelaba el turno. Bastaba salir, recargar o un parpadeo de señal. No era el límite de tiempo ni el saldo: esos tienen otro texto.
- 23-dic · Segundo hallazgo: tras un reinicio, el arriendo del turno muerto bloqueaba la conversación unos 11 minutos. Se libera con cerca en el siguiente turno.
- 23-dic · Los lotes esperan 24 h (antes 30 min); pasados 30 min se revalidan al aprobar.
- 23-dic · Pruebas: specs del cambio en verde (backend y frontend), tipos y plantillas de los archivos tocados sin errores, scripts Lua validados contra Redis real. Sin recorrido en navegador: no había servidor de desarrollo.
- 23-dic · **Corrección 1 (revisión r1):** la ventana de Vex también sigue a los otros chats (está fuera del layout del encabezado); los botones de Vex abren el chat que espera a la persona; «Detener» durante el arranque descarta el turno; la tarjeta explica si no se aplicó porque los datos cambiaron; un turno cortado por perder el acceso no se anuncia como terminado. Sigue pendiente el recorrido en navegador.
- 23-dic · **Corrección 2 (revisión r2):** aprobar o cancelar una tarjeta y salir ya no detiene a Vex. Con varios cambios, el servidor arranca la continuación; con uno solo, la pide la pantalla cerrada, sin abrir respuesta ni voz. Señal y aviso en ambos casos, y nada se marca como visto si nadie lo vio. Una continuación cortada por un reinicio ofrece «Continuar» hasta que haya un turno nuevo; un parpadeo de señal al enviar ya no se da por perdido; un turno detenido que tarda en cerrar tiene hasta 8 s más antes de ser reemplazado. Sigue pendiente el recorrido en navegador.
