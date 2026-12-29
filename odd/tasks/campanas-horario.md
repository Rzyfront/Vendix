# Las campañas respetan el horario legal de publicidad (QUI-1495)

## Specs

**Historia.** Como dueño de una tienda en el panel (Clientes → Segmentos y campañas), quiero que la publicidad salga solo en el horario que permite la ley, para no molestar a mis clientes ni exponer la tienda a una sanción.

**Regla.** Lunes a viernes de 7 a. m. a 7 p. m., sábados de 8 a. m. a 3 p. m., hora de Colombia. Domingos y festivos, no. Es la regla y el calendario que ya usa el cobro de cartera (`ley-2300-contact-policy.util.ts`).

- **S1** La hora se revisa al enviar cada mensaje. Lo que no alcanza espera a la siguiente apertura y sale una sola vez, en su orden y a su ritmo.
- **S2** Es publicidad: todo mensaje de una campaña (al momento, programada o reintento), un WhatsApp con plantilla de marketing (flujos, avisos o una persona) y un correo de un flujo marcado «¿Es publicidad? Sí».
- **S3** Los mensajes del servicio salen a cualquier hora, como hoy. También los avisos automáticos de un pedido, una reserva o un turno, aunque la tienda les asigne una plantilla de marketing. «Recordatorio de servicio» y «Mensaje después de la estadía» sí esperan: invitan a volver o piden una opinión.
- **S4** Antes de confirmar, la pantalla y Vex dicen cuándo saldrá. Confirmar fuera del horario la deja programada para la siguiente apertura.
- **S5** Una campaña ya programada fuera del horario se corre y se avisa una vez a quien la confirmó.
- **S6** Una campaña que espera no se cierra por «perdida».
- **S7** Lo que esperó se revisa otra vez al salir: si el cliente pidió la baja de WhatsApp o si la solicitud del flujo se canceló, no sale. La cuenta regresiva de una oferta corre desde el envío.
- **S8** El historial del flujo dice hasta cuándo espera la publicidad, y el selector de plantillas del chat lo dice antes de enviar.

**Archivos críticos.** `messaging/advertising-window.ts` (regla), `crm-outbound.processor.ts` (espera), `crm-campaign.dispatcher.ts` (correr y avisar), `crm-campaigns.service.ts`, `workflow-actions.executor.ts` y `workflow-outbox.dispatcher.ts` (flujos), `campaign-send-window.component.ts` (pantalla).

**Sin migraciones.**

## Tasks

- [x] T1 Regla única y espera en la cola de salida (S1, S2, S3)
- [x] T2 Campañas: programar, correr, avisar y no cerrar por espera (S4, S5, S6)
- [x] T3 Flujos y Vex (S2, S4)
- [x] T4 Pantallas (S4)
- [x] T5 Pruebas
- [x] T6 Correcciones de la revisión r1 (S3, S7, S8)

## Log

- 2026-12-29: los SMS de campaña siguen el mismo horario; la ley los nombra. Por confirmar con el abogado cómo aplica a cada canal.
