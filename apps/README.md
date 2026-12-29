# Las apps de Vendix

Antes de cambiar algo, ubica aquí la app correcta.

| App | Qué es | Quién la usa | Tecnología | Dónde corre |
| --- | --- | --- | --- | --- |
| [`backend`](backend/README.md) | El servidor: datos, reglas de negocio, DIAN, pagos y API | Las demás apps | NestJS 11, Prisma 7, PostgreSQL, Redis | Docker en AWS |
| [`frontend`](frontend/README.md) | La web: panel de administración, POS, cocina, tienda en línea y página comercial | Dueños, cajeros, meseros, cocina y compradores | Angular 20 zoneless con signals | Navegador |
| `mobile` | La app para celular | Personal de la tienda | Expo, React Native | Android y iOS |
| [`print`](print/README.md) | Vendix Print: imprime tickets, comandas y hojas carta sin el cuadro del navegador | El equipo de caja, cocina u oficina que tiene la impresora | Rust, WebView2 | Windows 10 y 11, 64 bits |
| [`print-android`](print-android/README.md) | Vendix Print para Android: tickets y comandas en térmicas por red, Bluetooth o USB | La tablet o el celular que tiene la impresora | Rust (el núcleo de `print`) y Kotlin | Android 8 o más |

## Cómo se compila y se publica

| App | En desarrollo | Comprobación | Publicación |
| --- | --- | --- | --- |
| `backend` | `docker compose up -d` | `ci.yml` | `deploy-backend-ec2.yml`, al entrar a `main` cambios de `apps/backend` |
| `frontend` | `npm run dev:fe`, por `https://vendix.com` | `ci.yml` | `deploy-s3.yml`, al entrar cambios a `main` (excepto los que son solo de `print` o `print-android`) |
| `mobile` | Expo | `ci.yml` | EAS (`apps/mobile/eas.json`) |
| `print` | No se compila en Mac | `print.yml`, en Windows y solo si cambia `apps/print` | Todavía ninguna. Se prueba con el `.exe` y luego irá a Microsoft Store |
| `print-android` | No se compila en Mac | `print-android.yml`, en un emulador, si cambia `apps/print-android` o el núcleo de `apps/print` | Todavía ninguna. Se prueba con el APK |

## Qué no tocar

- **`mobile`**: solo si la tarea lo pide por su nombre. Es la app del celular; no tiene relación con `print` ni con `print-android`.
- **`print` y `print-android`**: no son un workspace de npm. No les agregues `package.json`: npm empezaría a incluirla en las instalaciones y comandos de las demás.
- **La hoja de un ticket o comanda** (plantillas, medidas) se cambia en `backend` y `libs/print-formats`, no en `print`. Por ahora `print` lleva una copia de los estilos solo para sus hojas de prueba.
- **Imprimir desde el navegador** vive en `frontend` y sigue siendo lo normal para quien no instale Vendix Print.
- El repositorio es público: ninguna clave ni dato de clientes en ninguna app.
