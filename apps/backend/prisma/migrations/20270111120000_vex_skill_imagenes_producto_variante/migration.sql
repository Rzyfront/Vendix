-- Seed: Vex skill "Imágenes de productos y variantes" (vex-imagen-variante).
--
-- What it does:
--   Inserts one published skill (version 1) into ai_agent_skills and its
--   immutable version-1 row into ai_agent_skill_versions, following the same
--   pattern as 20261224110000_ai_agent_skills_seed. The body teaches Vex to
--   assign an image (uploaded, generated or edited) to a specific VARIANT with
--   manage_product_images + variant_id instead of the base product gallery.
--   Skills are indexed for search by the application at boot; this migration
--   does not touch ai_knowledge_documents.
--
-- DATA IMPACT:
--   Tables affected: ai_agent_skills (INSERT 1 row), ai_agent_skill_versions
--   (INSERT 1 row). 0 rows updated, 0 rows deleted. No other table is touched.
--   Idempotency: the skill uses ON CONFLICT (key) DO NOTHING, so a version
--   edited later from superadmin is never overwritten by a re-run; the version
--   row is inserted only when (skill_id, version) 1 does not exist.
--   Reversibility: additive only; the row can be archived from superadmin.
--   Depends on: 20261224100000 (creates both tables).

-- imagenes-producto-variante
INSERT INTO ai_agent_skills
  (key, title, module, body, candidate_tools, agent_keys, status, version, published_version, published_at, created_at, updated_at)
VALUES
  ('imagenes-producto-variante', 'Imágenes de productos y variantes', 'productos', $sk$# Imágenes de productos y variantes

Para qué sirve: poner, cambiar, quitar o ver las fotos de un producto y la foto propia de cada variante (talla, color, presentación), incluida una imagen generada o editada con IA.

## Dónde se hace
Menú **Productos > Lista** (/admin/products), editar el producto: galería de imágenes arriba y, en la tabla de variantes, la foto de cada variante.

## Producto o variante
- Si piden la foto de una talla, color o presentación concreta, es la imagen de ESA variante, no la del producto base. Nunca la agregues a la galería del producto en su lugar.
- Cada variante tiene una sola imagen propia: poner otra la reemplaza. Una variante sin imagen propia muestra las del producto.

## Ver lo que hay
- get_product trae images.items (image_id, s3_key, is_main y qué variantes la usan) y, en cada variante, image (null = sin imagen propia).
- Para mostrar una imagen usa vex_render_image con su s3_key.

## Pasos
1. Identifica el producto con find_product y la variante por su product_variant_id (find_product o get_product). Si hay varias variantes y no está claro cuál, pregunta.
2. Si hay que generar o editar la imagen: ai_generate_image (con reference_attachment_id si la persona adjuntó la foto base) y muéstrala con vex_render_image. Asigna solo después de su sí.
3. Asigna con manage_product_images:
   - Foto nueva a una variante: action add, product_id, variant_id, image_url = s3_key.
   - Usar una foto que el producto ya tiene: action set, product_id, variant_id, image_id.
   - Dejar la variante sin foto propia: action clear, product_id, variant_id.
   - Galería del producto: add sin variant_id (is_main la deja de principal) o remove con image_id (borra la imagen y su archivo).
4. Lee el aviso de la tarjeta de confirmación: al reemplazar o quitar, la imagen anterior de la variante se borra si nada más la usa. Si la quieren conservar en la galería, propón otra vez con keep_previous_image: true.

## Errores comunes
- Pasar la URL firmada en vez de la s3_key: vence en una hora y la ficha queda sin foto.
- Usar update_variant para la foto: no cambia imágenes.
- Agregar fotos nuevas a un producto inactivo: solo los activos admiten imágenes nuevas.

## Cómo verificar
Vuelve a llamar a get_product: la variante debe mostrar image con el image_id nuevo (o null tras clear).$sk$,
   ARRAY['find_product', 'get_product', 'manage_product_images', 'ai_generate_image', 'vex_render_image']::text[], ARRAY['vex']::text[], 'published', 1, 1, NOW(), NOW(), NOW())
ON CONFLICT (key) DO NOTHING;

INSERT INTO ai_agent_skill_versions
  (skill_id, version, title, module, body, candidate_tools, agent_keys, change_note, author_user_id, created_at)
SELECT s.id, 1, 'Imágenes de productos y variantes', 'productos', $sk$# Imágenes de productos y variantes

Para qué sirve: poner, cambiar, quitar o ver las fotos de un producto y la foto propia de cada variante (talla, color, presentación), incluida una imagen generada o editada con IA.

## Dónde se hace
Menú **Productos > Lista** (/admin/products), editar el producto: galería de imágenes arriba y, en la tabla de variantes, la foto de cada variante.

## Producto o variante
- Si piden la foto de una talla, color o presentación concreta, es la imagen de ESA variante, no la del producto base. Nunca la agregues a la galería del producto en su lugar.
- Cada variante tiene una sola imagen propia: poner otra la reemplaza. Una variante sin imagen propia muestra las del producto.

## Ver lo que hay
- get_product trae images.items (image_id, s3_key, is_main y qué variantes la usan) y, en cada variante, image (null = sin imagen propia).
- Para mostrar una imagen usa vex_render_image con su s3_key.

## Pasos
1. Identifica el producto con find_product y la variante por su product_variant_id (find_product o get_product). Si hay varias variantes y no está claro cuál, pregunta.
2. Si hay que generar o editar la imagen: ai_generate_image (con reference_attachment_id si la persona adjuntó la foto base) y muéstrala con vex_render_image. Asigna solo después de su sí.
3. Asigna con manage_product_images:
   - Foto nueva a una variante: action add, product_id, variant_id, image_url = s3_key.
   - Usar una foto que el producto ya tiene: action set, product_id, variant_id, image_id.
   - Dejar la variante sin foto propia: action clear, product_id, variant_id.
   - Galería del producto: add sin variant_id (is_main la deja de principal) o remove con image_id (borra la imagen y su archivo).
4. Lee el aviso de la tarjeta de confirmación: al reemplazar o quitar, la imagen anterior de la variante se borra si nada más la usa. Si la quieren conservar en la galería, propón otra vez con keep_previous_image: true.

## Errores comunes
- Pasar la URL firmada en vez de la s3_key: vence en una hora y la ficha queda sin foto.
- Usar update_variant para la foto: no cambia imágenes.
- Agregar fotos nuevas a un producto inactivo: solo los activos admiten imágenes nuevas.

## Cómo verificar
Vuelve a llamar a get_product: la variante debe mostrar image con el image_id nuevo (o null tras clear).$sk$,
   ARRAY['find_product', 'get_product', 'manage_product_images', 'ai_generate_image', 'vex_render_image']::text[], ARRAY['vex']::text[], 'Versión inicial (semilla)', NULL, NOW()
FROM ai_agent_skills s
WHERE s.key = 'imagenes-producto-variante'
  AND NOT EXISTS (
    SELECT 1 FROM ai_agent_skill_versions v WHERE v.skill_id = s.id AND v.version = 1
  );
