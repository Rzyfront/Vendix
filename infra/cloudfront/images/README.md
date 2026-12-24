# Dominio de imágenes de las tiendas

Las fotos de productos, categorías, marcas, logos, banners, habitaciones y páginas públicas (landing, citas, servicios) pasan a entregarse desde CloudFront, en varios tamaños y con caché de un año. **Nada de esto está aplicado.** Mientras `PUBLIC_IMAGES_BASE_URL` esté vacío, Vendix funciona como hoy.

## Qué se publica

El backend crea copias en `public/img/<huella>/<ancho>.webp`. El dominio solo puede leer esa carpeta, por dos barreras separadas: el origen antepone `/public` a toda ruta, y el bucket solo autoriza `public/img/*` a esta distribución. El bucket sigue cerrado al público y las originales no se mueven.

Qué imagen puede tener copia lo decide una lista permitida: `apps/backend/src/common/public-images/public-image-policy.ts`. Comprobantes, documentos, firmas, chats y adjuntos no están en ella. Las fotos de las páginas públicas viven en `stores/<id>/apps/<app>/`; las firmas y sellos de impresión, en `stores/<id>/apps/shared/`, que sigue privada.

## Antes de empezar

- Orden: publicar primero el backend y su migración, con los interruptores vacíos. Después, estos pasos.
- Se necesita una persona con permisos de CloudFront, ACM, DNS y política del bucket.
- Trabaja en una carpeta fuera del repositorio (`$WORK`): los archivos completos llevan identificadores de la cuenta.

```bash
cd infra/cloudfront/images
export AWS_PAGER="" WORK="$(mktemp -d)"
export BUCKET=<bucket de archivos> IMAGE_HOST=<por ejemplo img.tudominio>
node --test images.test.cjs          # no usa AWS
```

## 1. Certificado

Tiene que estar en `us-east-1` y cubrir `$IMAGE_HOST`. Un comodín existente sirve.

```bash
aws acm list-certificates --region us-east-1 --certificate-statuses ISSUED
export CERT_ARN=<arn elegido>
```

## 2. Distribución

```bash
export OAC_ID=$(aws cloudfront create-origin-access-control --origin-access-control-config file://oac.json --query OriginAccessControl.Id --output text)
export CACHE_ID=$(aws cloudfront create-cache-policy --cache-policy-config file://cache-policy.json --query CachePolicy.Id --output text)
export HEADERS_ID=$(aws cloudfront create-response-headers-policy --response-headers-policy-config file://headers-policy.json --query ResponseHeadersPolicy.Id --output text)
sed -e "s|__IMAGE_HOST__|$IMAGE_HOST|" -e "s|__CERT_ARN__|$CERT_ARN|" -e "s|__BUCKET__|$BUCKET|" \
    -e "s|__OAC_ID__|$OAC_ID|" -e "s|__CACHE_POLICY_ID__|$CACHE_ID|" -e "s|__HEADERS_POLICY_ID__|$HEADERS_ID|" \
    distribution.template.json > "$WORK/distribution.json"
grep -c "__" "$WORK/distribution.json"   # debe decir 0
aws cloudfront create-distribution --distribution-config "file://$WORK/distribution.json" > "$WORK/created.json"
export DIST_ID=$(node -p "require('$WORK/created.json').Distribution.Id")
export DIST_ARN=$(node -p "require('$WORK/created.json').Distribution.ARN")
export DIST_DOMAIN=$(node -p "require('$WORK/created.json').Distribution.DomainName")
aws cloudfront wait distribution-deployed --id "$DIST_ID"
```

## 3. Permiso del bucket

`put-bucket-policy` reemplaza la política completa. Por eso se guarda la actual y se agrega un solo permiso.

```bash
aws s3api get-bucket-policy --bucket "$BUCKET" --query Policy --output text > "$WORK/policy-antes.json"
# Si responde NoSuchBucketPolicy: echo '{}' > "$WORK/policy-antes.json"
# Con cualquier otro error, detente.
sed -e "s|__BUCKET__|$BUCKET|" -e "s|__DISTRIBUTION_ARN__|$DIST_ARN|" bucket-statement.template.json > "$WORK/permiso.json"
node merge-bucket-policy.cjs add "$WORK/policy-antes.json" "$WORK/permiso.json" > "$WORK/policy-nueva.json"
diff "$WORK/policy-antes.json" "$WORK/policy-nueva.json"   # solo debe agregarse un permiso
aws s3api put-bucket-policy --bucket "$BUCKET" --policy "file://$WORK/policy-nueva.json"
aws s3api get-public-access-block --bucket "$BUCKET"       # los cuatro valores siguen en true
```

Guarda `$WORK/policy-antes.json`: es la vuelta atrás.

## 4. Permiso del backend

El rol del servidor debe poder guardar y borrar en `public/img/*` (`s3:PutObject`, `s3:DeleteObject`). Si ya tiene esos permisos sobre todo el bucket, no hay que hacer nada.

## 5. DNS

Crea `$IMAGE_HOST` como CNAME (o alias A/AAAA en Route 53) hacia `$DIST_DOMAIN`.

## 6. Probar sin encender nada

Dentro del contenedor de la API. La simulación no escribe; `--sample` convierte algunas en memoria para estimar el peso.

```bash
node dist/src/scripts/images/build-public-images.js --stores=94,34 --sample=20
node dist/src/scripts/images/build-public-images.js --stores=94,34 --run --limit=5
```

Toma una huella y un ancho creados (`select hash, widths[1] from public_image_sizes where width > 0 limit 1`) y un comprobante **de prueba**:

```bash
./verify.sh "https://$IMAGE_HOST/img/<huella>/<ancho>.webp" "<ruta del comprobante de prueba>"
```

Todo debe salir con ✔. Si un archivo privado abre, no sigas: ve a «Volver atrás».

## 7. Convertir y encender las tiendas de prueba

```bash
node dist/src/scripts/images/build-public-images.js --stores=94,34 --run
```

Se pausa con Ctrl+C y se retoma con el mismo comando. Al final muestra convertidas, omitidas y errores.

Agrega al entorno de la API **y del worker**, y reinicia los dos:

```
PUBLIC_IMAGES_BASE_URL=https://<IMAGE_HOST>
PUBLIC_IMAGES_STORES=94,34
```

Revisa ambas tiendas en celular y computador: inicio, carta, producto, carrito, logo transparente y cambio de una foto.

## 8. Las demás tiendas

Con el visto bueno de Rafael, de noche y por partes:

```bash
node dist/src/scripts/images/build-public-images.js --all --run --limit=2000
```

Repite hasta que diga 0 convertidas. Luego usa `PUBLIC_IMAGES_STORES=all` y reinicia. Desde ahí, cada foto nueva se convierte al subirla y un repaso nocturno (2:30 a. m. en Colombia) recoge lo pendiente de las tiendas encendidas.

El mismo repaso borra las copias de fotos que ya nadie usa (por ejemplo, un banner cambiado), un día después de creadas o más. Si S3 no deja borrar una copia, queda anotada y el repaso lo reintenta. CloudFront puede seguir mostrando una copia borrada a quien tenga el enlace, mientras dure su caché. Si una foto debe salir ya, después de borrarla invalida `/img/<huella>/*`.

## Fotos subidas y nunca guardadas

No necesita nada en AWS. Las fotos se suben apenas se eligen; si nadie guarda el formulario, el mismo repaso nocturno las borra a los 7 días. Solo revisa fotos anotadas al subirse desde esta versión: nunca busca archivos viejos. Antes de borrar comprueba que ninguna tabla la use. Para apagarlo, pon `UNSAVED_IMAGES_CLEANUP=off` en el worker y reinicia.

Las fotos nuevas no guardan copia de mejor calidad: los tamaños salen de la foto de la tienda. Con `KEEP_ORIGINAL_IMAGES=on` (API y worker) cada foto nueva deja además `original_<nombre>.webp` (hasta 2000 px), privado: el dominio de imágenes no puede leerlo. Las copias que ya existan se siguen usando; cada una se quita solo al borrar o reemplazar su foto.

## Costo

Estimado del plan: menos de US$1 adicional al mes con el tráfico de hoy. Confírmalo con la primera factura. Para recibir un aviso si sube:

```bash
aws budgets create-budget --account-id <cuenta> \
  --budget '{"BudgetName":"vendix-imagenes","BudgetLimit":{"Amount":"5","Unit":"USD"},"TimeUnit":"MONTHLY","BudgetType":"COST","CostFilters":{"Service":["Amazon CloudFront","Amazon Simple Storage Service"]}}' \
  --notifications-with-subscribers '[{"Notification":{"NotificationType":"ACTUAL","ComparisonOperator":"GREATER_THAN","Threshold":80},"Subscribers":[{"SubscriptionType":"EMAIL","Address":"<correo>"}]}]'
```

El tope de US$5 es una propuesta: ajústalo al gasto actual.

## Volver atrás

Del más rápido al más completo. Ninguno toca las imágenes originales.

1. **Una tienda:** quítala de `PUBLIC_IMAGES_STORES` (o usa `all,-94`) y reinicia. Vuelve a los enlaces de hoy.
2. **Todas:** deja `PUBLIC_IMAGES_BASE_URL` vacío y reinicia la API y el worker.
3. **Cerrar el dominio:** después del paso 2, quita el permiso y desactiva la distribución. Una foto ya vista puede seguir en caché; para sacarla, invalida `/*`.

```bash
aws s3api get-bucket-policy --bucket "$BUCKET" --query Policy --output text > "$WORK/policy-actual.json"
node merge-bucket-policy.cjs remove "$WORK/policy-actual.json" > "$WORK/policy-sin.json"
# Si `Statement` queda vacío, usa: aws s3api delete-bucket-policy --bucket "$BUCKET"
aws s3api put-bucket-policy --bucket "$BUCKET" --policy "file://$WORK/policy-sin.json"
aws cloudfront create-invalidation --distribution-id "$DIST_ID" --paths '/*'
```

La carpeta `public/img/` y la tabla `public_image_sizes` pueden quedarse sin uso.
