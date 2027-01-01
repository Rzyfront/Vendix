-- QUI-1492 · Ayuda para el comercio: la tarjeta de fidelidad, en BORRADOR.
--
-- DATA IMPACT:
--   Tabla afectada: help_articles (SOLO INSERT, 1 fila).
--   0 UPDATE, 0 DELETE. Repetirla no agrega ni pisa nada (ON CONFLICT (slug)).
--   Destructivo: NO. Sin DROP, DELETE, TRUNCATE, ALTER ni CASCADE.
--
-- Nace en DRAFT porque la función está apagada: el centro de ayuda, su búsqueda
-- y Vexi solo leen PUBLISHED. Vendix la publica en Súper administrador › Centro
-- de ayuda al abrir la tarjeta a todas las tiendas.
--
-- La categoría se escoge entre las que existan: los números y nombres de
-- producción no son los de una base nueva. Sin ninguna categoría no inserta.
INSERT INTO help_articles (
  title, slug, summary, content, type, status, category_id, module, tags, is_featured, sort_order, created_by_id
)
SELECT
  'Tarjeta de fidelidad: sellos y premios para tus clientes',
  'tarjeta-de-fidelidad',
  'Arma tu tarjeta de sellos, entrégala con un QR, usa el premio en la caja y mira los resultados.',
  $md$## Tarjeta de fidelidad

Tu cliente guarda una tarjeta en su celular. Cada compra pagada le suma sellos sola y, al completarla, gana un premio. Nadie tiene que marcar sellos.

### 1. Arma la tarjeta

Entra a **Marketing → Fidelidad → Configurar**.

1. **Cómo se gana:** un sello por compra, por cierto monto o por producto. Define cuántos sellos la completan y, si quieres, una compra mínima.
2. **Qué gana:** un producto gratis, un descuento o saldo a favor. Verás el costo estimado para la tienda antes de activar.
3. **Cómo se ve:** título, colores y dibujo del sello.
4. Toca **Activar**.

Si después cambias las reglas, las tarjetas empezadas terminan con las reglas con las que nacieron.

### 2. Entrégala

El cliente la activa con su nombre y su celular, sin contraseña:

- Al leer el **QR de su mesa** o el de la tienda.
- Al terminar una compra en línea.
- Con el **QR de fidelidad**, que imprimes desde **Configurar**.
- En la caja o en la mesa: abre la ventana del cliente y toca **Tarjeta de fidelidad**.

Recibir promociones es opcional. Quien no acepta igual suma sellos, pero no recibe publicidad.

### 3. Cobra como siempre

En el Punto de Venta o en la mesa, escoge el cliente o lee el QR de su tarjeta. Verás cuántos sellos lleva. Los nuevos aparecen poco después de recibir el pago.

- Una venta a crédito, contra entrega o con saldo suma cuando queda pagada.
- Si la venta se anula o se devuelve, los sellos se quitan solos.

### 4. Entrega el premio

1. Escoge el cliente. Si tiene un premio, aparece **Usar premio**.
2. Tócalo. Si es un producto gratis, se agrega solo a la venta; si tiene opciones, escógelas tú.
3. Revisa que diga **Premio aplicado** y cobra.

El premio se usa una sola vez y descuenta una unidad. Los adicionales se pagan. No se junta con otro cupón. Si cancelas la venta, vuelve a la tarjeta.

### 5. Mira los resultados

En **Resultados** ves las tarjetas activas, los premios entregados, su costo y cuántos clientes volvieron. Puedes descargarlo en Excel.

### Si algo no cuadra

- **Una compra no sumó:** revisa que esté pagada, que tenga el cliente correcto y que cumpla la compra mínima y la espera entre sellos.
- **Hay que corregir sellos:** en **Clientes**, abre la tarjeta y usa **Corregir sellos**. Pide un motivo y queda registrado.
- **Quieres detenerla:** en **Configurar**, usa **Pausar o terminar**. Los premios ganados siguen valiendo hasta su fecha.$md$,
  'GUIDE'::help_article_type_enum,
  'DRAFT'::help_article_status_enum,
  category.id,
  'loyalty',
  ARRAY['fidelidad', 'tarjeta', 'sellos', 'premios', 'clientes frecuentes', 'marketing'],
  FALSE,
  90,
  NULL
FROM (
  SELECT id
  FROM help_article_categories
  ORDER BY (slug = 'marketing') DESC, (slug = 'punto-de-venta') DESC, sort_order, id
  LIMIT 1
) AS category
ON CONFLICT (slug) DO NOTHING;
