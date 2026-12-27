---
{
  "name": "carga-masiva-platos",
  "description": "Respaldo de importar-datos: mapear, validar y cargar masivamente hasta 500 platos en menús y secciones de restaurante con reglas de naturaleza de venta y aprobación humana.",
  "metadata": {
    "version": "1.0.0",
    "owner": "vendix-domain-maintainers",
    "industry": [
      "restaurant"
    ],
    "workflow_key": "carga-masiva-platos",
    "tool_contracts": [
      {
        "name": "bulk_map_columns",
        "version": "1"
      },
      {
        "name": "bulk_menu_items",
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
      "store:menus:update"
    ],
    "verifier_ids": [
      "carga-masiva-platos:v1"
    ]
  },
  "vendix_contract": {
    "schema_version": "1",
    "mode": "executable",
    "inputs": [
      {
        "key": "attachment_id",
        "description": "Identificador del archivo Excel o CSV de carta o platos.",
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
        "instruction": "Inspeccionar encabezados del archivo de carta y secciones sin escribir.",
        "depends_on": [],
        "approval": "none",
        "arguments": {
          "entity": "menu_items",
          "attachment_id": "${inputs.attachment_id}"
        }
      },
      {
        "id": "validate",
        "section": "steps",
        "tool": "bulk_menu_items",
        "instruction": "Validar menús, secciones, platos y naturaleza de venta contra el catálogo real.",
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
        "instruction": "Aplicar la sesión validada en store/bulk-import/menu-items/apply tras aprobación humana.",
        "depends_on": [
          "validate"
        ],
        "approval": "individual",
        "arguments": {
          "path": "store/bulk-import/menu-items/apply",
          "method": "POST",
          "body": {
            "session_id": "${inputs.session_id}"
          }
        },
        "bridge": {
          "method": "POST",
          "path": "store/bulk-import/menu-items/apply"
        }
      },
      {
        "id": "verify",
        "section": "verification",
        "tool": "bulk_session_status",
        "instruction": "Confirmar cuántos platos y secciones se cargaron en la sesión.",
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
        "description": "Fixture sintético: carta completa cargada en menús y secciones.",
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
              "entity": "menu_items",
              "status": "completed",
              "applied_successful": 60,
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
        "description": "Platos rechazados por ser insumos puros o inexistentes sin autorización de creación.",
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
              "entity": "menu_items",
              "status": "failed",
              "applied_successful": 0,
              "applied_failed": 8,
              "remaining_rows": 8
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
# carga-masiva-platos

## activation
Si tienes `import_start`, no sigas aquí: carga el proceso `importar-datos`. Este es el respaldo para cuando no está o para terminar una carga ya empezada.
Usar cuando la persona quiera subir platos, ítems de menú y secciones de restaurante desde un archivo Excel o CSV (hasta 500 filas).

## inputs
- `attachment_id` — archivo de la carta adjunto.
- `session_id` — sesión validada por `bulk_menu_items`.

Columnas aceptadas y sinónimos:
- **Obligatorias**: Plato o SKU (`Plato`, `Nombre`, `Item`, `SKU`, `Código`), Menú (`Menú`, `Carta` — o pasar `default_menu_name`), Sección (`Sección`, `Categoría`, `Grupo` — o pasar `default_section_name`).
- **Opcionales**: Precio (`Precio`, `PVP`, requerido si se activa `create_missing_dishes: true`), Costo, Descripción, Orden (`sort_order`).

Ejemplo de fila:
`Menú: Carta Principal | Sección: Platos Fuertes | Plato: Bandeja Paisa | SKU: PLATO-01 | Precio: 38000 | Orden: 1`

## setup
Requiere permiso `store:menus:update`. Nunca crear productos automáticamente sin confirmación (`create_missing_dishes: true`).

## steps
Si tienes `import_start`, usa `importar-datos`, no estos pasos.
- `map` (inicio) → `bulk_map_columns` v1: Mapea encabezados de la carta.
- `validate` (map) → `bulk_menu_items` v1: Valida menús, secciones, existencia de platos, naturaleza de venta y duplicados por sección.
- `apply` (validate) → `write_endpoint` v1: Aplica en `store/bulk-import/menu-items/apply` tras aprobación humana.
- `verify` (apply) → `bulk_session_status` v1: Confirma platos agregados a las secciones.

Qué decirle a la persona: indica qué menús y secciones se crearán o reutilizarán, cuáles platos ya existen, cuáles faltan (ofreciendo activación de creación automática si traen precio) y cuáles fueron rechazados por ser insumos puros.

## approvals
Toda escritura requiere aprobación explícita en la tarjeta de `write_endpoint`.

## recovery
Motivos de rechazo comunes: `MENU_NAME_REQUIRED`, `SECTION_NAME_REQUIRED`, `PRODUCT_NOT_FOUND`, `MENU_ITEM_NOT_SALE_NATURE` (insumo puro no vendible), `MENU_ITEM_LODGING_FORBIDDEN`, `MENU_SECTION_ITEM_DUP`.

## verification
Verificador puro `carga-masiva-platos:v1` sobre `bulk_session_status` tras `apply`.

## alternative
Si falta `store:menus:update`, explicar la restricción del rol y referir al módulo de Menús.
