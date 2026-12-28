# «Mi perfil»

Vista de la persona que inició sesión, con ruta propia en cada panel (QUI-1394):
`/admin/mi-perfil/<sección>` (tienda, organización y aliados) y
`/super-admin/mi-perfil/<sección>`. No tiene entrada en el menú lateral: se abre
desde la foto (`UserUiService.openProfile(sección?)`).

**Regla:** aquí solo va lo que afecta a la propia persona. Lo que cambia la
tienda, la organización o a otra persona vive en Configuración, y esta vista no
enlaza a ella.

| Sección | Componente | Dónde |
|---|---|---|
| `datos` | `app-my-profile-data` | Todos los paneles |
| `seguridad` | `app-my-profile-security` (contraseña y `auth/sessions`) | Todos |
| `notificaciones` | `app-my-notifications` + `app-my-notice-rules` («Avisos a mi manera») + `app-my-whatsapp` | Tienda |
| `panel` | `app-my-profile-panel` («Mi panel»: ordenar y ocultar su menú) | Tienda y organización |
| `apariencia` | `app-my-profile-start-menu` («Inicio y menú»), `app-my-profile-reading` («Lectura y listas») y `app-my-profile-appearance` y `-voice`, y `app-payment-voice-device` si la tienda anuncia los pagos | Todos; inicio y favoritos, solo tienda |
| `asistencia` | `app-my-attendance` | Tienda que la lleva |

- **Agregar una sección:** una entrada en `MY_PROFILE_SECTIONS` y su `@case` en
  `MyProfilePageComponent`. Si guarda con un botón, expone `hasUnsavedChanges()`
  y lleva `#body`: la vista pregunta antes de salir.
- **Salidas sin guarda de ruta** (cambiar de panel, cerrar sesión): quien las
  ofrece espera antes `UserUiService.canLeave()`.
- **Rutas:** `MY_PROFILE_ROUTE` va dentro de cada panel, antes de `**`.
- **Enlaces viejos:** `legacyMyProfileLinkGuard` lleva `?mi-perfil=<pestaña>` a su
  sección; `/admin/my-notifications` (correos de avisos) abre Notificaciones.
- **Apariencia:** cada elección se ve al instante y se guarda con «Guardar
  cambios». `PUT auth/settings` reemplaza
  todo `config`: siempre se guarda sobre uno recién leído. Una lectura que
  responde HTTP 200 con `success: false` es un error: no se guarda sobre ella.
- **Mi panel** (QUI-1392): solo muestra lo que la persona ya puede ver y guarda
  aparte lo que oculta (`PUT auth/panel-hidden`) y su orden. Nunca cambia
  `panel_ui` ni nombra la configuración de la tienda.
- **Inicio y menú** y **Lectura y listas** (QUI-1395): cada elección se guarda
  sola; no pasa por «Guardar cambios» ni cuenta como cambio sin guardar.
- **Lectura y listas:** registros por página, lista compacta, hora de 12 o 24,
  contraste y movimiento. Va en `config.reading` por
  `PATCH /auth/reading-preferences`; `PUT auth/settings` no lo pisa.
