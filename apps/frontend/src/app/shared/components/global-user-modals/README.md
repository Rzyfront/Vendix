# app-global-user-modals

Contenedor que monta «Mi perfil» (`<app-my-profile-modal>`) cuando la URL trae `?mi-perfil=<sección>`. Responde al estado del `UserUiService`.

## Uso

Se inyecta una sola vez en el layout raíz de la app. No tiene inputs.

```html
<app-global-user-modals></app-global-user-modals>
```

## Arquitectura

- La URL es la fuente de verdad: `?mi-perfil=perfil|notificaciones|preferencias` abre la vista en esa pestaña, sobre la página actual.
- Solo se abre con sesión iniciada y en los paneles administrativos (`/admin`, `/super-admin`); el storefront tiene su propia cuenta de cliente.
- Las secciones se declaran en `../my-profile/my-profile-sections.ts`.

## Importante

- No abrir ni cerrar manualmente: usar `userUiService.openProfile(sección)`, `selectSection(sección)` y `closeProfile()`.
