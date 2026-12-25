# Puerta para publicar B1 en `main` (ODD §18.4)

Esta lista no frena el PR a `develop`; **u6-33 sí** (ver abajo). Aurora la revisa antes de publicar. Lo que ya quedó probado por API está en [`INFORME.md`](INFORME.md); aquí va solo lo que **necesita a una persona o a AWS**.

Los tres defectos que frenaban la puerta (no se podía subir ningún archivo; las empresas de Alegra fallaban al cargar; se perdía el celular) ya están corregidos en `feat/importador-universal` y comprobados aquí (C00 y C02).

**Deben estar integradas dos partes** que corrigen defectos del informe: u6-33 (D5, abierto) antes de entregar B1 a `develop`, y u6-32 (D4, corregido y probado) antes de publicar en `main`.

| ☐ | Parte | Qué pasa sin ella |
|---|---|---|
| ☐ | **u6-33** (D5) | Si el servidor va lento, cada página puede dejar hasta 100 productos creados sin su inventario, con un motivo que no es el verdadero. Con la máquina de prueba cargada le pasó a 834 de 2.300 productos. Volver a subir el archivo no lo arregla |
| ☐ | **u6-32** (D4) | Una carga cortada por una caída y sin «Continuar» en 7 días se cierra con un recuento menor que lo que hay en el catálogo |

Ninguno de los dos defectos borra ni duplica datos.

## 1. Lo que pide el ODD

| ☐ | Requisito | Quién |
|---|---|---|
| ☐ | Política IAM y de versiones de `imports-archive/*` aplicada, con la prueba de humo del RUNBOOK | Quien opere la nube, con aprobación de Rafael |
| ☐ | Texto de la política de privacidad sobre el archivo guardado | Rafael lo aprueba |
| ☐ | En producción existen los permisos de crear productos, clientes y proveedores (`store:products:create` y los suyos) para dueño, administrador y gerente: los crea el seed, no las migraciones, y sin ellos cargar responde 403 (H1). Consulta de solo lectura | Quien publique |
| ☐ | Recorrido en pantalla de los pasos de §18.4 a 390×844 y 1440×900 (lista de abajo) | Rafael o Aurora |

## 2. Recorrido en pantalla

En un entorno ya levantado con `develop`. Cada fila se mira en **390×844 y 1440×900, en claro y en oscuro**.

**Recorrido principal** (como dueño): Configuración → Importación inteligente → subir un Excel con productos nuevos, repetidos y con error → en Revisar leer «N nuevos · N ya existen · N con error» → filtro «Ya existen» → «Cargar» → el resultado cuadra con el archivo → «Descargar archivo original».

| ☐ | Qué mirar |
|---|---|
| ☐ | La opción «Importación inteligente» sale en el menú de un dueño, un administrador y un gerente, en una tienda vieja y en una nueva; un cajero no la ve |
| ☐ | El gerente importa, y no ve «Descargar archivo original» ni «Eliminar» |
| ☐ | Subir dos archivos y quitar uno, antes y después de analizar |
| ☐ | Un Excel de más de 5 MB muestra su avance y termina |
| ☐ | Tienda con dos bodegas: la tarjeta de bodega se entiende y se responde |
| ☐ | Confirmar dice cuántos asientos, el total y las cuentas; y que esta versión no deshace |
| ☐ | Ningún botón, tarjeta ni texto ofrece PDF, fotos, IA, «Dividir», «Deshacer» ni actualizar lo que ya existe |

**Las 5 listas con carga** (Productos, Clientes, Ajustes de inventario, Miembros y Empleados; u5-08):

| ☐ | Qué mirar en cada lista |
|---|---|
| ☐ | El menú muestra «Importar» solo en Productos y Clientes; en las otras tres no sale. La carga de siempre («Carga con plantilla»; en Miembros, «Carga masiva (IA)») sigue y abre el mismo modal de antes |
| ☐ | El aviso «Nuevo» sale una vez, se cierra, y al cerrarlo en una lista no vuelve en las demás |
| ☐ | Con una importación en curso sale la línea «Hay una importación en curso» con «Ver», y desaparece al terminar |
| ☐ | **«Ver» se toca bien en el teléfono.** Hoy es un enlace de texto `text-xs` sin alto mínimo (`import-module-notice.component.ts:52`), muy por debajo de 44 px |

## 3. Contra AWS real

El S3 de la aceptación es simulado: habla el protocolo, pero no tiene IAM ni red.

| ☐ | Prueba | Qué debe pasar |
|---|---|---|
| ☐ | Pedir el enlace de subida de un archivo de más de 5 MB, no subirlo y analizar | HEAD responde **404**. Si responde **403**, al rol le falta `s3:ListBucket` sobre el bucket: el importador lo toma como una caída de S3 y falla toda la importación |
| ☐ | Subida directa desde el navegador en el dominio de una tienda | El CORS del bucket acepta las cabeceras firmadas |
| ☐ | Confirmar con los archivos más pesados que B1 permite (150 MB en total) | Termina antes de 40 s; el proxy corta a los 60 s |
| ☐ | Tres descargas a la vez de un original pesado | La memoria del contenedor de la API no se acerca a su tope |
| ☐ | Eliminar un original | No queda ninguna versión del objeto (`ListObjectVersions` vacío) |
| ☐ | Memoria del contenedor del worker en la carga de 10.000 productos | ≤ 2,2 GiB, como en la medición local |
