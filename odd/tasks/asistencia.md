# Asistencia: entradas y salidas con ubicación (QUI-1375)

Objetivo: que la tienda sepa quién entró, a qué hora y si llegó a tiempo, sin planillas, y sin dejar sesiones abiertas para siempre.
Entrega en dos partes: parte 1, servidor (rama `todo/asis-1`); parte 2, pantallas (unidad asis-2), que consume el contrato de este documento.
Pruebas: `heavy-lock.sh run -- npx jest --runInBand --config jest.isolated.config.js --runTestsByPath <spec>` desde `apps/backend`.

## Historia de usuario

Como dueño o administrador en el panel de la tienda, quiero que mi personal marque entrada y salida desde el local con un toque, para saber quién vino, quién llegó tarde y cuánto tiempo estuvo.
Como empleado en el panel de la tienda, quiero marcar con un toque al llegar y al salir, para que mi jornada quede registrada sin discusiones.

Pasos y criterios visibles:

1. La tienda activa Asistencia, elige su punto, el rango, el horario y quiénes marcan. Apagada, nadie ve nada nuevo.
2. Un cajero abre Vendix en el local dentro del horario: ve la ventana, acepta el uso de su ubicación la primera vez y marca con un toque.
3. Fuera del rango no puede marcar, pero sigue usando Vendix.
4. Si olvida la salida, el sistema la cierra a la hora configurada y queda señalada como automática.
5. El administrador ve el reporte por día y persona, quién está ahora, corrige con motivo y descarga un Excel igual a la pantalla.
6. Una persona excluida no ve la ventana, no comparte ubicación y no sale como ausente ni tarde.

## Specs

- S1. Función opcional por tienda, «apagada por defecto: si está apagada no se consulta nada extra, no se pide GPS y el arranque no se vuelve más lento».
- S2. Marcar entrada y salida: un toque, hora del servidor, dentro del rango. «Fuera del rango no se marca, pero se usa Vendix». Sin GPS no hay marca. El servidor calcula la distancia y también rechaza.
- S3. Doble toque, dos equipos o mala conexión no crean dos marcas.
- S4. Salida automática a las horas configuradas (16 por defecto), señalada como automática.
- S5. A la hora de renovación empieza una jornada nueva, se cierran las sesiones anteriores y se vuelve a pedir la entrada. El historial nunca se borra.
- S6. Turnos que cruzan medianoche en la zona horaria de la tienda: 6 p. m. a 3 a. m. es UNA asistencia.
- S7. Configuración: punto de referencia, rango de metros a kilómetros, horario por día de la semana, tolerancia, desde y hasta cuándo se marca, renovación, horas para el cierre automático y quiénes marcan (roles o personas). El dueño queda por fuera salvo que se agregue.
- S8. Exclusiones por persona aunque su rol deba marcar: permanentes o entre fechas, con motivo opcional, se pueden quitar y conservan lo ya marcado.
- S9. Reporte por día y persona, quién está ahora, filtros por fecha (solo Desde, solo Hasta o ambas) y persona, y Excel con las mismas filas y totales.
- S10. Corregir exige permiso y motivo; quedan el valor original y quién corrigió. Corregir agrega, no reemplaza.
- S11. Cada persona ve solo lo suyo. Permisos propios: ver lo mío, ver todo, corregir y configurar. Llegan solos a dueño y administrador.
- S12. Privacidad: consentimiento registrado antes de la primera marca; no se guarda recorrido. La marca guarda distancia y precisión.
- S13. Precisión mala: se dice y se reintenta.
- S14. Probar ubicación: «Estás a 35 m, dentro del rango».
- S15. Dos tiendas llevan marcas separadas. No cambia nómina ni `apps/mobile`.
- S16. Señales de ubicación falsa: se registran, sin prometer que se detecten todas.

## Modelo

| Tabla | Qué guarda |
| --- | --- |
| `stores.attendance_enabled` | Único interruptor. Viaja en la fila de la tienda que el arranque ya lee, por eso no suma consultas. |
| `attendance_settings` | Una fila por tienda: punto, rango, horario semanal, renovación, horas de cierre, roles y personas que marcan. |
| `attendance_exclusions` | Persona, desde, hasta, motivo, quién la puso y quién la quitó. Quitar no borra. |
| `attendance_workdays` | Una jornada por tienda y fecha, con sus instantes de inicio y fin y una foto de las reglas de ese día. Cambiar el horario no altera días pasados. |
| `attendance_records` | Una asistencia por persona y jornada (clave única), con los valores vigentes. `check_in_at` vacío significa ausente. |
| `attendance_marks` | Libro que solo agrega: cada marca, cierre automático y corrección, con valor anterior, quién, motivo, distancia, precisión y señales. No guarda coordenadas. |
| `attendance_consents` | Persona, versión del aviso, fecha, IP y dispositivo. |

## Reglas

**Jornada.** Va de la hora de renovación a la siguiente (24 h). Lleva la fecha en la que cae la hora de entrada: con renovación 4:00 y entrada 18:00, salir a las 3:00 del día siguiente sigue siendo la misma jornada. Todas las horas de entrada deben quedar del mismo lado de la renovación; si se mezclan, dos turnos caerían en la misma jornada y la configuración se rechaza con un mensaje.

**Zona horaria.** Las horas se escriben como hora local de la tienda y se convierten a instantes al crear la jornada, también con cambio de hora.

**Ventana.** «Desde» y «hasta» limitan la entrada. La salida se permite mientras la sesión esté abierta, dentro del rango. En días no laborales no se pide marca ni hay ausencias.

**Tarde.** Si los minutos completos desde la hora de entrada superan la tolerancia, se informan los minutos desde la hora de entrada. Dentro de la tolerancia es a tiempo.

**Cierre automático.** Salida = la menor entre entrada + horas configuradas y fin de la jornada. Se guarda esa hora, no la del proceso.

**Resultado de una entrada (T101).** Lo decide el servidor (`judge` en `attendance-rules.ts`) y lo muestran igual la ventana, «Mi asistencia», «Quién está ahora», el reporte y el Excel: `on_time` y `late` solo si la entrada se comparó con una hora; si no, `unscored` con `unscored_reason` (`excluded`, `not_workday`, `activated_late`, `partial_day`, `new_person`, `not_listed`) y `unscored_note` listo para leer. El motivo se calcula al leer: no se guarda ni cambia lo registrado.

**Renovación y ausencias.** Al terminar una jornada laboral se crea la ausencia de quien debía marcar y no marcó. Al llegar la hora de entrada se anota quiénes debían marcar (`roster_user_ids`) y solo a ellos se les juzga el día. Por eso no queda tarde ni ausente quien después recibe el rol, se agrega a la lista o deja de estar excluido. Tampoco se juzga el día en que se activa la función, o se cambia la hora de entrada, cuando esa hora ya pasó. En una tienda inactiva no hay ausencias.

**Quién aplica las reglas.** Un proceso cada 5 minutos, y además cada consulta o marca. El resultado es el mismo sin importar cuántas veces ni quién lo ejecute.

**Concurrencia.** Marcar, corregir, configurar y renovar toman el mismo candado por tienda (`pg_advisory_xact_lock`). La clave única por jornada y persona es el respaldo. Repetir una marca devuelve la existente con `already_marked: true`.

**Precisión.** Se acepta hasta max(100 m, rango), con tope de 1.000 m. Peor que eso, o fuera del rango por menos que el error del equipo, se pide reintentar. Si la distancia supera el rango con claridad, es fuera de rango. Una ubicación de hace más de 2 minutos se rechaza para reintentar.

**Señales (`risk_flags`).** `mock_reported`, `zero_accuracy`, `exact_center`, `clock_skew`. No bloquean.

**Quién marca.** En orden: excluida en la fecha, no; agregada como persona, sí; con rol de dueño, solo si ese rol está en la lista; con un rol de la lista, sí. Nunca clientes ni soporte de Vendix. Quien sale de la lista con la entrada abierta todavía puede marcar su salida.

**Cambio de reglas.** Aplica a la jornada en curso si sigue abierta con las reglas nuevas; si no, a la siguiente. Apagar no cierra a nadie de golpe: las sesiones se cierran a su hora, sin ausencias ese día salvo que la entrada ya estuviera cerrada. Una corrección usa la hora de entrada y la tolerancia que regían ese día. Pasada la hora de entrada, la tolerancia nueva vale desde la jornada siguiente. Si después de esa hora cambia la hora de entrada o el día laboral, o se apaga y se vuelve a encender, a quien falta por marcar no se le juzga ese día; quien ya marcó conserva su resultado y, si ya se cerró la entrada, también las ausencias. Si la hora guardada ya había pasado al ponerla y se corrige a una que aún no llega, el día se califica con la corregida.

## Permisos

| Permiso | Para | Roles base |
| --- | --- | --- |
| `store:attendance:self` | Ver mis asistencias | Todo el personal |
| `store:attendance:read` | Reporte, quién está ahora, Excel | super_admin, owner, admin |
| `store:attendance:correct` | Corregir con motivo | super_admin, owner, admin |
| `store:attendance:configure` | Configurar y excluir | super_admin, owner, admin |

Estado, consentimiento y marcar no piden permiso: basta con estar en la lista de quienes marcan. Así un rol personalizado al que se le pide marcar nunca queda bloqueado.

## Contrato de API (parte 2)

Base `/api/store/attendance`. La tienda sale del token; ningún cuerpo acepta `store_id`. Fechas `YYYY-MM-DD`; instantes en ISO UTC; horas `HH:mm` de la tienda.

**Arranque.** `store_settings.attendance.enabled` llega en el login, el cambio de entorno y `GET /store/settings`; al renovar la sesión llega como `attendance_enabled`. Si es falso, no llamar nada de esta base ni pedir GPS.

| Método y ruta | Permiso | Notas |
| --- | --- | --- |
| `GET me/status` | – | ¿Debo marcar? |
| `GET me/consent`, `POST me/consent` `{version}` | – | Texto y versión del aviso |
| `POST me/check-in`, `POST me/check-out` | – | Cuerpo: posición |
| `GET me/records` | – | Solo lo propio, también con rol personalizado. Mis días; filtros de fecha y página |
| `GET live` | read | Quién está ahora |
| `GET records` | read | `date_from`, `date_to`, `user_id`, `status`, `page`, `limit` |
| `GET records/export` | read | Excel con los mismos filtros |
| `GET records/:id/marks` | read | Historial de marcas y correcciones |
| `GET people` | read | Personas para el filtro |
| `POST corrections` | correct | Ver abajo |
| `GET settings`, `PUT settings` | configure | Reemplazo completo |
| `POST settings/test-location` | configure | Prueba un punto, guardado o no |
| `GET exclusions`, `POST exclusions`, `DELETE exclusions/:id` | configure | |

`me/status`:

```jsonc
{
  "enabled": true,
  "state": "off | not_required | closed | can_check_in | can_check_out | done",
  "closed_reason": "not_workday | too_early | too_late | null",
  "needs_consent": true,
  "server_time": "…",
  "timezone": "America/Bogota",  // con ella se muestran y corrigen las horas; también en live y meta de records
  "next_change_at": "…",          // cuándo volver a consultar
  "workday": { "work_date": "2027-05-03", "expected_start_at": "…", "mark_from_at": "…", "mark_until_at": "…", "ends_at": "…" },
  "record": { "id": 1, "check_in_at": "…", "check_out_at": null, "auto_close_at": "…", "late_minutes": 0, "status": "on_time", "unscored_reason": null, "unscored_note": null },
  "place": { "label": "…", "latitude": 4.6, "longitude": -74.0, "radius_m": 100, "max_accuracy_m": 100 }
}
```

Pedir GPS por iniciativa de la app solo con `can_check_in`; con `can_check_out`, al tocar «Marcar salida». `place` sirve para ofrecer la ventana al llegar; decide el servidor.

Posición: `{ latitude, longitude, accuracy_m, age_ms?, client_time?, is_mock? }`. `age_ms` = `Date.now() - position.timestamp`.
Respuesta de marcar: `{ already_marked, status }`, con `status` igual a `me/status`.

Fila de reporte: `{ record_id, work_date, user_id, user_name, status, check_in_at, check_out_at, worked_minutes, late_minutes, unscored_reason, unscored_note, is_open, automatic_check_out, corrected }`; `status`: `on_time | late | absent | pending | unscored`. `record_id` vacío: aún no marca hoy.
Filtro `status`: los anteriores más `open`, `automatic` y `corrected`. `GET records` agrega `meta.summary` `{ total, late, absent, worked_minutes }`, los mismos totales del Excel.

Corrección: `{ user_id, work_date, check_in?, check_out?, reason }`, con horas `YYYY-MM-DDTHH:mm` de la tienda.
Exclusión: `{ user_id, starts_on?, ends_on?, reason? }`; sin fechas es permanente. Sin `starts_on` vale desde el día en que se pone: las ausencias ya reportadas no cambian; para retirar ausencias pasadas se escribe la fecha.
Horario: `schedule` con 7 filas `{ weekday (1 lunes … 7 domingo), works, start, tolerance_minutes, mark_from, mark_until }`.

Errores: `ATTENDANCE_DISABLED_001`, `ATTENDANCE_NOT_REQUIRED_001`, `ATTENDANCE_CLOSED_001`, `ATTENDANCE_CONSENT_001`, `ATTENDANCE_LOCATION_REQUIRED_001`, `ATTENDANCE_LOW_ACCURACY_001`, `ATTENDANCE_OUT_OF_RANGE_001`, `ATTENDANCE_NOT_OPEN_001`, `ATTENDANCE_SETTINGS_001`, `ATTENDANCE_CORRECTION_001`, `ATTENDANCE_NOT_FOUND_001`. El mensaje ya viene en español; los de ubicación traen `details.distance_m`, `accuracy_m` y `radius_m`.

## Tasks

- T1 (S1-S16) Modelo y migraciones: tablas y permisos. Inline.
- T2 (S2-S8, S13, S16) Reglas puras y motor de jornadas con candado. Inline.
- T3 (S1-S3, S12) Estado, consentimiento y marcas. Inline.
- T4 (S7, S8, S14) Configuración y exclusiones. Inline.
- T5 (S9, S10) Reporte, quién está ahora, Excel y correcciones. Inline.
- T6 (S1, S11) Permisos, interruptor en el arranque y proceso programado. Inline.
- T7 (S2-S6, S11, S15) Verificación independiente: migración, permisos y concurrencia. Hecha por lectura; 3 MAJOR corregidos.

## Log

- L1 (2026-12-23). Encargo: «PARTE 1, SERVIDOR: escribe primero en `odd/tasks/asistencia.md` el modelo y las reglas (jornada, ventanas, turnos que cruzan medianoche, zona horaria, cierres automáticos, concurrencia, precisión del GPS) y luego impleméntalo». «CERO regresiones. El ticket QUI-1375 manda.» «Historial inmutable: corregir agrega, no reemplaza. No toques el cálculo de nómina ni `apps/mobile`.» El alcance textual está citado en Specs.
- L2 (2026-12-23). Corrección del encargo (T42b): las exclusiones por persona entran en esta parte.
- Decisión: una asistencia por persona y jornada, sin pausas de almuerzo; el ticket habla de entrada y salida.
- Decisión: el rango va de 20 m a 50 km; por debajo de 20 m el GPS no distingue.
- L3 (2026-12-24). Verificación independiente: 0 BLOCKER, 3 MAJOR. Corregidos: rol recibido a mitad del día contaba tarde o ausente (ahora se anota la lista a la hora de entrada); excluido con la entrada abierta no podía salir; corregir la salida usaba una tolerancia posterior. También: exclusión sin fechas ya no borra ausencias anteriores, cambiar la hora de entrada cuando ya pasó no juzga ese día, tienda inactiva no acumula ausencias.
- Límite conocido: una tienda o persona con historial de asistencia no se elimina (la persona se desactiva).
- Límite conocido: si la zona horaria de la tienda cambia hacia el oeste, la jornada siguiente abre en la próxima renovación.
- Decisión (T49): una tienda suspendida por suscripción no ofrece marcar ni acumula ausencias; los domiciliarios que solo usan la app de reparto quedan por fuera.
- L4 (2026-12-24). Parte 2, pantallas, y pendientes M1 a M5 de la revisión del PR #2134. Un día cubierto por una exclusión sale «Sin evaluar» y conserva la marca. El aviso pasa a la versión 2.
- La ventana espera a `UnsavedWorkService`: no aparece sobre un cobro, un formulario ni otra ventana a medias.

- L5 (2026-12-25). T101: la ventana decía «A tiempo» en un día sin calificar. El resultado y su motivo salen del servidor, el retraso largo se lee en horas y un cambio de reglas a mitad del día ya no deja a nadie «A tiempo».
