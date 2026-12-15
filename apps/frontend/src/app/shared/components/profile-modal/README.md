# app-profile-modal

Seccion de perfil de usuario (pestaña **Perfil** de «Mi perfil»). Incluye vista de solo lectura, modo edicion, cambio de contrasena y carga de avatar.

Ya no es un modal propio: se incrusta como pestaña en `<app-my-profile-modal>` (ver `../my-profile/my-profile-sections.ts`). Carga sus datos en `ngOnInit`, cada vez que se muestra la pestaña.

## Uso

```html
<app-profile-modal (closeRequested)="close()"></app-profile-modal>
```

## Outputs

| Output           | Tipo   | Descripcion                                              |
| ---------------- | ------ | -------------------------------------------------------- |
| `closeRequested` | `void` | Pide al host cerrar «Mi perfil» (Cerrar/Cancelar, o tras guardar en Preferencias) |

## Estructura de Secciones

1. **Vista de perfil** (solo lectura): avatar, nombre, email, telefono, documento, direccion, cuenta.
2. **Modo edicion**: formulario con nombre, telefono, documento, direccion (pais/region/ciudad en cascada para Colombia).
3. **Cambio de contrasena**: expandable, validacion de coincidencia.

## Importante

- El email no se puede editar (disabled en formulario).
- El avatar se sube a S3 via `POST /upload` con `entityType: 'avatars'`. El `pendingAvatarKey` se incluye en el payload de actualizacion.
- La direccion usa `CountryService` para cargar paises, departamentos y ciudades en cascada (Colombia por defecto).
- Durante carga inicial (primera vez que se abre), no muestra toasts de error para no molestar.
- Si la sesion expira durante interaccion, muestra toast de sesion expirada.
- Convierte IDs de departamento/ciudad a nombres al guardar y viceversa al editar.
