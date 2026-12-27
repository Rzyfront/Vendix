---
{
  "name": "carga-masiva-recetas",
  "description": "Respaldo de importar-datos: mapear, validar y cargar masivamente recetas con ingredientes (hasta 500 filas) validando variantes, insumos y ciclos BOM con aprobación humana.",
  "metadata": {
    "version": "1.0.0",
    "owner": "vendix-domain-maintainers",
    "industry": [
      "restaurant"
    ],
    "workflow_key": "carga-masiva-recetas",
    "tool_contracts": [
      {
        "name": "bulk_map_columns",
        "version": "1"
      },
      {
        "name": "bulk_recipes",
        "version": "1"
      },
      {
        "name": "write_endpoint",
        "version": "1"
      },
      {
        "name": "bulk_session_status",
        "version": "1"
      }
    ],
    "required_permissions": [
      "store:recipes:create"
    ],
    "verifier_ids": [
      "carga-masiva-recetas:v1"
    ]
  },
  "vendix_contract": {
    "schema_version": "1",
    "mode": "executable",
    "inputs": [
      {
        "key": "attachment_id",
        "description": "Identificador del archivo Excel o CSV con recetas e ingredientes.",
        "source": "lookup",
        "required": true
      },
      {
        "key": "session_id",
        "description": "Identificador de la sesión validada.",
        "source": "lookup",
        "required": false
      }
    ],
    "steps": [
      {
        "id": "map",
        "section": "steps",
        "tool": "bulk_map_columns",
        "instruction": "Mapear encabezados del archivo de recetas e ingredientes sin escribir.",
        "depends_on": [],
        "approval": "none",
        "arguments": {
          "entity": "recipes",
          "attachment_id": "${inputs.attachment_id}"
        }
      },
      {
        "id": "validate",
        "section": "steps",
        "tool": "bulk_recipes",
        "instruction": "Agrupar ingredientes por receta y validar insumos, variantes y ausencia de ciclos BOM.",
        "depends_on": [
          "map"
        ],
        "approval": "none",
        "arguments": {
          "attachment_id": "${inputs.attachment_id}"
        }
      },
      {
        "id": "apply",
        "section": "steps",
        "tool": "write_endpoint",
        "instruction": "Aplicar la sesión validada en store/bulk-import/recipes/apply tras aprobación humana.",
        "depends_on": [
          "validate"
        ],
        "approval": "individual",
        "arguments": {
          "path": "store/bulk-import/recipes/apply",
          "method": "POST",
          "body": {
            "session_id": "${inputs.session_id}"
          }
        },
        "bridge": {
          "method": "POST",
          "path": "store/bulk-import/recipes/apply"
        }
      },
      {
        "id": "verify",
        "section": "verification",
        "tool": "bulk_session_status",
        "instruction": "Confirmar las recetas creadas o actualizadas en la sesión.",
        "depends_on": [
          "apply"
        ],
        "approval": "none",
        "arguments": {
          "session_id": "${inputs.session_id}"
        }
      }
    ],
    "examples": [
      {
        "kind": "happy",
        "description": "Fixture sintético: recetas agrupadas y aplicadas sin ciclos.",
        "input": {
          "attachment_id": "SYNTHETIC-ATTACHMENT",
          "session_id": "SYNTHETIC-SESSION"
        },
        "observations": [
          {
            "step_id": "apply",
            "tool": "write_endpoint",
            "status": "ok",
            "fresh": true,
            "complete": true,
            "resource_ids": {
              "session_id": "SYNTHETIC-SESSION"
            },
            "data": {
              "synthetic_receipt": true
            }
          },
          {
            "step_id": "verify",
            "tool": "bulk_session_status",
            "status": "ok",
            "fresh": true,
            "complete": true,
            "resource_ids": {
              "session_id": "SYNTHETIC-SESSION"
            },
            "data": {
              "session_id": "SYNTHETIC-SESSION",
              "entity": "recipes",
              "status": "completed",
              "applied_successful": 24,
              "applied_failed": 0,
              "remaining_rows": 0
            },
            "after_step": "apply"
          }
        ],
        "expected": "verified"
      },
      {
        "kind": "sad",
        "description": "Recetas rechazadas por ciclo BOM o insumo inexistente.",
        "input": {
          "attachment_id": "SYNTHETIC-ATTACHMENT",
          "session_id": "SYNTHETIC-SESSION"
        },
        "observations": [
          {
            "step_id": "apply",
            "tool": "write_endpoint",
            "status": "ok",
            "fresh": true,
            "complete": true,
            "resource_ids": {
              "session_id": "SYNTHETIC-SESSION"
            },
            "data": {
              "synthetic_receipt": true
            }
          },
          {
            "step_id": "verify",
            "tool": "bulk_session_status",
            "status": "ok",
            "fresh": true,
            "complete": true,
            "resource_ids": {
              "session_id": "SYNTHETIC-SESSION"
            },
            "data": {
              "session_id": "SYNTHETIC-SESSION",
              "entity": "recipes",
              "status": "failed",
              "applied_successful": 0,
              "applied_failed": 4,
              "remaining_rows": 4
            },
            "after_step": "apply"
          }
        ],
        "expected": "not_verified"
      }
    ],
    "gaps": []
  }
}
---
# carga-masiva-recetas

## activation
Si tienes `import_start`, no sigas aquí: carga el proceso `importar-datos`. Este es el respaldo para cuando no está o para terminar una carga ya empezada.
Usar cuando la persona quiera subir recetas o fichas técnicas con sus ingredientes, gramajes y mermas desde Excel o CSV (hasta 500 filas de ingredientes por operación).

## inputs
- `attachment_id` — archivo Excel/CSV con una fila por ingrediente de cada receta.
- `session_id` — sesión validada por `bulk_recipes`.

Columnas aceptadas y sinónimos:
- **Obligatorias**: Plato/Producto final (`SKU Plato`, `Plato`, `Receta`, `Producto`), Ingrediente (`SKU Ingrediente`, `Ingrediente`, `Insumo`, `Componente`), Cantidad (`Cantidad`, `Gramaje`, `Dosis`, >= 0.0001).
- **Opcionales**: `SKU Variante` (obligatoria si el plato tiene variantes, prohibida si no tiene), Rendimiento (`Rendimiento`, `Porciones`), Unidad Rendimiento (`Unidad`, ej. `porcion`), Merma Receta (0..100), Merma Ingrediente, Modo Merma (`percent`/`absolute`), Merma Absoluta, Opcional (`Sí`/`No`), Notas Preparación.

Ejemplo de filas (dos ingredientes de la misma receta):
- `SKU Plato: HAMB-01 | SKU Ingrediente: INS-CARNE | Cantidad: 0.18 | Rendimiento: 1 | Unidad: porcion`
- `SKU Plato: HAMB-01 | SKU Ingrediente: INS-PAN | Cantidad: 1`

## setup
Requiere permiso `store:recipes:create`. Tanto el producto final como los insumos deben existir previamente en el catálogo.

## steps
Si tienes `import_start`, usa `importar-datos`, no estos pasos.
- `map` (inicio) → `bulk_map_columns` v1: Mapea encabezados de la ficha técnica.
- `validate` (map) → `bulk_recipes` v1: Agrupa ingredientes por plato/variante, valida insumos y detecta ciclos BOM.
- `apply` (validate) → `write_endpoint` v1: Aplica en `store/bulk-import/recipes/apply` tras aprobación humana.
- `verify` (apply) → `bulk_session_status` v1: Confirma recetas creadas o actualizadas.

Qué decirle a la persona: muestra cuántas recetas se agruparon con el total de ingredientes por receta, cuáles insumos faltan o tienen variantes (no permitidas en insumos) y si hay recetas existentes que requieren `mode="upsert"`.

## approvals
Toda escritura pasa por `write_endpoint` tras aprobación explícita.

## recovery
Motivos de rechazo comunes: `RECIPE_YIELD_PRODUCT_NOT_FOUND`, `RECIPE_VARIANT_REQUIRED`, `RECIPE_VARIANT_MISMATCH`, `RECIPE_COMPONENT_NOT_FOUND`, `RECIPE_COMPONENT_HAS_VARIANTS`, `RECIPE_SELF_REFERENCE`, `RECIPE_CYCLE_DETECTED`, `RECIPE_DUP_PRODUCT`.

## verification
Verificador puro `carga-masiva-recetas:v1` sobre `bulk_session_status` tras `apply`.

## alternative
Si falta `store:recipes:create`, informar la restricción del rol y referir al módulo de Recetas.
