# Buzón de recepción de correos (SES → S3 → SNS → SQS)

`receipt-rules.yaml` crea el almacenamiento de originales, los temas, las dos colas, los permisos, las alarmas, el presupuesto y una regla de SES **apagada**. No crea ni activa el grupo de reglas, no publica DNS y no enciende la recepción en el backend (ver `env.example`).

## Crear la pila

Son pasos manuales, y cada escritura en producción se confirma antes.

1. `bash infra/email-reception/validate-template.sh`: revisión local, sin AWS.
2. Exportar los valores de `env.example` y ejecutar `bash infra/email-reception/prepare-change-set.sh --approved-inventory`. Prepara el cambio, no lo ejecuta.
3. Revisar que todo diga `Add` y, con autorización, ejecutar el cambio.

`aws cloudformation validate-template` y el cambio preparado **no** revisan todas las reglas propias de cada servicio: algunos rechazos solo aparecen al ejecutar. Por ejemplo, SQS exige exactamente un recurso por declaración; por eso cada cola tiene su propia política.

## Deshacer una creación fallida

Si un recurso falla, CloudFormation borra lo demás, pero **conserva el bucket y las dos colas** (`DeletionPolicy: Retain`). La pila queda en `ROLLBACK_COMPLETE`, estado que [solo permite borrarla](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/view-stack-events.html). Como los nombres son fijos, repetir sin retirar esos tres recursos falla porque ya existen.

> Solo para una creación que **nunca** llegó a `CREATE_COMPLETE`. Si la pila llegó a funcionar, el bucket y las colas pueden tener correos reales: no uses estos pasos.

1. Variables, y motivo del primer fallo:

   ```bash
   export AWS_PROFILE=<perfil autorizado> AWS_REGION=us-east-1 AWS_PAGER=""
   export STACK_NAME=<pila> ENVIRONMENT=production RESOURCE_PREFIX=vendix-email
   ACC=$(aws sts get-caller-identity --query Account --output text)
   BASE="$RESOURCE_PREFIX-$ENVIRONMENT"; BUCKET="$BASE-$ACC-raw"
   aws cloudformation describe-stacks --stack-name "$STACK_NAME" --query 'Stacks[0].StackStatus' --output text
   aws cloudformation describe-stack-events --stack-name "$STACK_NAME" \
     --query "StackEvents[?ResourceStatus=='CREATE_FAILED'].[Timestamp,LogicalResourceId,ResourceStatusReason]" --output table
   ```

   El estado debe ser `ROLLBACK_COMPLETE`. Si es otro, detenerse.

2. Comprobar que lo conservado está vacío (solo lectura):

   ```bash
   aws s3api list-objects-v2 --bucket "$BUCKET" --query 'Contents[].[Key,Size]' --output table
   for Q in inbound dlq; do
     aws sqs get-queue-attributes --queue-url "$(aws sqs get-queue-url --queue-name "$BASE-$Q" --query QueueUrl --output text)" \
       --attribute-names ApproximateNumberOfMessages ApproximateNumberOfMessagesNotVisible ApproximateNumberOfMessagesDelayed
   done
   ```

   Si SES alcanzó a crear la regla, puede haber un único objeto `raw/AMAZON_SES_SETUP_NOTIFICATION` y su aviso en la cola: es una prueba de SES, no un correo. Si hay **cualquier otra cosa**, detenerse. Un recurso que no existe es normal si el fallo ocurrió antes de crearlo.

3. Con autorización, borrar la pila y después lo conservado:

   ```bash
   aws cloudformation delete-stack --stack-name "$STACK_NAME"
   aws cloudformation wait stack-delete-complete --stack-name "$STACK_NAME"
   # Solo si el paso 2 mostró ese objeto de prueba:
   # aws s3 rm "s3://$BUCKET/raw/AMAZON_SES_SETUP_NOTIFICATION"
   aws s3 rb "s3://$BUCKET"        # sin --force: se niega si queda algo dentro
   for Q in inbound dlq; do
     aws sqs delete-queue --queue-url "$(aws sqs get-queue-url --queue-name "$BASE-$Q" --query QueueUrl --output text)"
   done
   ```

4. Esperar al menos 60 segundos ([SQS no deja reutilizar antes el nombre de una cola](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/APIReference/API_CreateQueue.html)) y repetir «Crear la pila».

El grupo de reglas, la identidad del dominio y el DNS no pertenecen a la pila: no se tocan. En cada intento AWS vuelve a enviar el correo «AWS Notification - Subscription Confirmation» a `OPERATIONS_EMAIL`; solo sirve confirmar el último.
