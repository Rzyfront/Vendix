-- Make production_orders.recipe_id nullable so batch-produced sale lines
-- without an active recipe still create a production order instead of being
-- silently skipped (the UI warns and offers "Crear receta", and component
-- consumption is skipped without blocking).

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'production_orders'
      AND column_name = 'recipe_id'
      AND is_nullable = 'NO'
  ) THEN
    ALTER TABLE "production_orders" ALTER COLUMN "recipe_id" DROP NOT NULL;
  END IF;
END $$;
