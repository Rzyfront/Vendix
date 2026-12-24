# Vencimiento de los ZIP de carga masiva de fotos

Al analizar una carga masiva, el ZIP queda en `tmp/bulk-images/`. La app lo borra al terminar o al cerrar la ventana. Si la pestaña se cierra de golpe, se queda ahí. Esta regla lo borra a los 2 días. **No está aplicada.** Sin ella, Vendix funciona igual y solo se acumulan archivos sin uso.

Solo afecta `tmp/bulk-images/`. Necesita `s3:GetLifecycleConfiguration` y `s3:PutLifecycleConfiguration`.

## Aplicar

`put-bucket-lifecycle-configuration` reemplaza todas las reglas. Por eso se guardan las actuales y se agrega una.

```bash
cd infra/s3
export AWS_PAGER="" WORK="$(mktemp -d)" BUCKET=<bucket de archivos>
node --test merge-lifecycle.test.cjs   # no usa AWS
aws s3api get-bucket-lifecycle-configuration --bucket "$BUCKET" > "$WORK/reglas-antes.json"
# Si responde NoSuchLifecycleConfiguration: echo '{}' > "$WORK/reglas-antes.json"
# Con cualquier otro error, detente.
node merge-lifecycle.cjs add "$WORK/reglas-antes.json" tmp-bulk-images-rule.json > "$WORK/reglas-nuevas.json"
diff "$WORK/reglas-antes.json" "$WORK/reglas-nuevas.json"   # solo debe agregarse una regla
aws s3api put-bucket-lifecycle-configuration --bucket "$BUCKET" --lifecycle-configuration "file://$WORK/reglas-nuevas.json"
```

Guarda `$WORK/reglas-antes.json`.

## Volver atrás

```bash
aws s3api get-bucket-lifecycle-configuration --bucket "$BUCKET" > "$WORK/reglas-actuales.json"
node merge-lifecycle.cjs remove "$WORK/reglas-actuales.json" tmp-bulk-images-rule.json > "$WORK/reglas-sin.json"
aws s3api put-bucket-lifecycle-configuration --bucket "$BUCKET" --lifecycle-configuration "file://$WORK/reglas-sin.json"
# Si `Rules` queda vacío, usa: aws s3api delete-bucket-lifecycle --bucket "$BUCKET"
```

Un archivo ya vencido no se recupera: es una copia temporal del ZIP que la persona tiene en su equipo.
