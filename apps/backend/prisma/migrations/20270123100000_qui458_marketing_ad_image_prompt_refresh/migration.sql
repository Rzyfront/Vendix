-- QUI-458 (decision 13A by Rafael, 2026-12-03): existing installations get the
-- marketing ad image generator prompt that #1587 aligned in the seed.
--
-- Why: #1587 fixed the duplicated QR in AI ads and updated the
-- marketing_ad_image_generator prompt_template in the seed, but the seed never
-- reconciles prompts of existing rows (they are editable from the super-admin
-- AI panel). Rows created by older seed runs keep the old text, which only asks
-- for "a clean zone" for the QR without saying where, and does not forbid
-- drawing QR codes or "scan here" labels.
--
-- DATA IMPACT:
-- Tables affected: ai_engine_applications (global table, one row per key; only
--   prompt_template and updated_at).
-- Rows: key = 'marketing_ad_image_generator' AND prompt_template is EXACTLY one
--   of the texts the seed ever wrote for that key:
--     * 293d6b6d7 (2026-05-26) = the text right before #1587 (922a8a976^)
--     * 13b76d0e7 (2026-05-26)
--     * 75c37aae6 (2026-05-24, first version)
--   The row is created only once (first seed run), so production holds whichever
--   version was current at its first deploy; the three are matched for that reason.
-- Expected row changes: 0 or 1. A prompt edited from the panel matches none of the
--   seed texts and is left untouched.
-- Untouched: system_prompt, every other key (including
--   marketing_ad_prompt_specialist), config links, metadata.
-- Destructive operations: none (no DDL, no DELETE, no TRUNCATE, no CASCADE).
-- FK/cascade risk: none (text column update only).
-- Idempotency: the new text is not among the matched old texts; a re-run changes
--   0 rows.
-- Approval: Rafael, decision 13A (QUI-458 doubt, 2026-12-03).
--
-- Verification (read-only, before and after):
--   SELECT key, octet_length(prompt_template), md5(prompt_template), updated_at
--   FROM ai_engine_applications WHERE key = 'marketing_ad_image_generator';
--   -- before (untouched seed row): 1153, 908 or 777 bytes
--   -- after: 1341 bytes (the text in prisma/seeds/ai-engine-apps.seed.ts)
--
-- Rollback (restores the pre-#1587 text only on the row this migration wrote):
--   UPDATE ai_engine_applications SET prompt_template = <293d6b6d7 text>, updated_at = NOW()
--   WHERE key = 'marketing_ad_image_generator' AND prompt_template = <new text>;

UPDATE "ai_engine_applications"
SET "prompt_template" = $qui458_new$Crea una imagen promocional para una tienda usando esta informacion:

Titulo del anuncio: {{title}}
Descripcion / texto de apoyo: {{description}}
Formato solicitado: {{format_label}} ({{size}})
Instrucciones del usuario: {{prompt}}

Recursos disponibles (INVENTARIO CERRADO — solo puedes renderizar los marcados SI):
{{available_resources_inventory}}

Productos a promocionar:
{{products_context}}

Imagenes de referencia seleccionadas:
{{reference_images_context}}

Requisitos de diseno:
- Composicion de anuncio/flyer profesional para redes sociales.
- Mostrar los productos como protagonistas y mantenerlos reconocibles.
- Usar el titulo como texto principal si encaja visualmente.
- PROHIBIDO renderizar SKUs, IDs, codigos internos o cualquier cadena que parezca identificador de sistema.
- No inventar precios, descuentos ni claims no incluidos en los datos.
- No agregar logos de marcas externas ni informacion legal ficticia.
- Nunca dibujes codigos QR, codigos de barras ni rotulos que apunten a un QR ("escanea aqui", flechas): el unico QR valido es el overlay real que se compone despues.
- Si hay un QR seleccionado, el inventario indica la esquina y el tamano exactos del overlay: deja esa zona como fondo limpio, sin texto, precio, logo, CTA ni producto.
- Evitar saturacion visual; dejar margen seguro para recortes de redes.$qui458_new$,
    "updated_at" = NOW()
WHERE "key" = 'marketing_ad_image_generator'
  AND "prompt_template" IN (
    $seed_293d6b6d7$Crea una imagen promocional para una tienda usando esta informacion:

Titulo del anuncio: {{title}}
Descripcion / texto de apoyo: {{description}}
Formato solicitado: {{format_label}} ({{size}})
Instrucciones del usuario: {{prompt}}

Recursos disponibles (INVENTARIO CERRADO — solo puedes renderizar los marcados SI):
{{available_resources_inventory}}

Productos a promocionar:
{{products_context}}

Imagenes de referencia seleccionadas:
{{reference_images_context}}

Requisitos de diseno:
- Composicion de anuncio/flyer profesional para redes sociales.
- Mostrar los productos como protagonistas y mantenerlos reconocibles.
- Usar el titulo como texto principal si encaja visualmente.
- PROHIBIDO renderizar SKUs, IDs, codigos internos o cualquier cadena que parezca identificador de sistema.
- No inventar precios, descuentos ni claims no incluidos en los datos.
- No agregar logos de marcas externas ni informacion legal ficticia.
- Si hay un QR seleccionado (inventario SI), no intentes dibujarlo ni recrearlo; deja una zona limpia para componerlo despues como overlay exacto.
- Evitar saturacion visual; dejar margen seguro para recortes de redes.$seed_293d6b6d7$,
    $seed_13b76d0e7$Crea una imagen promocional para una tienda usando esta informacion:

Titulo del anuncio: {{title}}
Descripcion / texto de apoyo: {{description}}
Formato solicitado: {{format_label}} ({{size}})
Instrucciones del usuario: {{prompt}}

Productos a promocionar:
{{products_context}}

Imagenes de referencia seleccionadas:
{{reference_images_context}}

Requisitos de diseno:
- Composicion de anuncio/flyer profesional para redes sociales.
- Mostrar los productos como protagonistas y mantenerlos reconocibles.
- Usar el titulo como texto principal si encaja visualmente.
- No inventar precios, descuentos ni claims no incluidos en los datos.
- No agregar logos de marcas externas ni informacion legal ficticia.
- Si hay un QR seleccionado, no intentes dibujarlo ni recrearlo; deja una zona limpia para componerlo despues como overlay exacto.
- Evitar saturacion visual; dejar margen seguro para recortes de redes.$seed_13b76d0e7$,
    $seed_75c37aae6$Crea una imagen promocional para una tienda usando esta informacion:

Titulo del anuncio: {{title}}
Descripcion / texto de apoyo: {{description}}
Formato solicitado: {{format_label}} ({{size}})
Instrucciones del usuario: {{prompt}}

Productos a promocionar:
{{products_context}}

Imagenes de referencia seleccionadas:
{{reference_images_context}}

Requisitos de diseno:
- Composicion de anuncio/flyer profesional para redes sociales.
- Mostrar los productos como protagonistas y mantenerlos reconocibles.
- Usar el titulo como texto principal si encaja visualmente.
- No inventar precios, descuentos ni claims no incluidos en los datos.
- No agregar logos de marcas externas ni informacion legal ficticia.
- Evitar saturacion visual; dejar margen seguro para recortes de redes.$seed_75c37aae6$
  );
