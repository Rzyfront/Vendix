---
{
  "name": "carga-masiva-proveedores",
  "description": "Respaldo de importar-datos: mapear, validar y cargar masivamente hasta 500 proveedores desde un Excel o CSV respetando el alcance de tienda u organización y con aprobación humana.",
  "metadata": {
    "version": "1.0.0",
    "owner": "vendix-domain-maintainers",
    "industry": [
      "all"
    ],
    "workflow_key": "carga-masiva-proveedores",
    "tool_contracts": [
      {
        "name": "bulk_map_columns",
        "version": "1"
      },
      {
        "name": "bulk_suppliers",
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
      "store:inventory:suppliers:create"
    ],
    "verifier_ids": [
      "carga-masiva-proveedores:v1"
    ]
  },
  "vendix_contract": {
    "schema_version": "1",
    "mode": "executable",
    "inputs": [
      {
        "key": "attachment_id",
        "description": "Identificador del archivo Excel o CSV de proveedores.",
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
        "instruction": "Inspeccionar encabezados del archivo de proveedores sin escribir.",
        "depends_on": [],
        "approval": "none",
        "arguments": {
          "entity": "suppliers",
          "attachment_id": "${inputs.attachment_id}"
        }
      },
      {
        "id": "validate",
        "section": "steps",
        "tool": "bulk_suppliers",
        "instruction": "Validar hasta 500 proveedores contra códigos existentes, correos, DV y direcciones.",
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
        "instruction": "Aplicar la sesión validada en store/bulk-import/suppliers/apply tras aprobación.",
        "depends_on": [
          "validate"
        ],
        "approval": "individual",
        "arguments": {
          "path": "store/bulk-import/suppliers/apply",
          "method": "POST",
          "body": {
            "session_id": "${inputs.session_id}"
          }
        },
        "bridge": {
          "method": "POST",
          "path": "store/bulk-import/suppliers/apply"
        }
      },
      {
        "id": "verify",
        "section": "verification",
        "tool": "bulk_session_status",
        "instruction": "Confirmar resultado final de la sesión de proveedores.",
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
        "description": "Fixture sintético: carga masiva de proveedores completada.",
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
              "entity": "suppliers",
              "status": "completed",
              "applied_successful": 45,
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
        "description": "Carga fallida por códigos faltantes o repetidos.",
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
              "entity": "suppliers",
              "status": "failed",
              "applied_successful": 0,
              "applied_failed": 5,
              "remaining_rows": 5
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
# carga-masiva-proveedores

## activation
Si tienes `import_start`, no sigas aquí: carga el proceso `importar-datos`. Este es el respaldo para cuando no está o para terminar una carga ya empezada.
Usar cuando la persona quiera subir un listado de proveedores desde Excel o CSV (hasta 500 por operación). No inventar códigos ni saltar la validación previa.

## inputs
- `attachment_id` — archivo Excel/CSV adjunto.
- `session_id` — sesión creada por `bulk_suppliers`.

Columnas aceptadas y sinónimos:
- **Obligatorias**: Nombre (`Proveedor`, `Razón Social`, `Empresa`), Código (`Código`, `Ref`, `Referencia`).
- **Opcionales**: Contacto (`Asesor`, `Representante`), Correo (`Email`), Teléfono, Celular, Sitio Web, NIT/Documento, Tipo Documento, DV (un dígito), Régimen, Tipo Persona (`NATURAL`/`JURIDICA`), Plazo Pago, Moneda, Tiempo Entrega (días), Categoría (`goods`/`carrier`/`service`), Banco, Cuenta Bancaria, Tipo Cuenta (`savings`/`checking`), Dirección + Ciudad (si se incluye dirección, ambos son obligatorios).

Ejemplo de fila:
`Proveedor: Distribuidora Norte SAS | Código: PROV-001 | NIT: 900123456 | DV: 7 | Correo: <correo-valido> | Ciudad: Medellín | Dirección: Cra 50 # 12-30`

## setup
Requiere permiso `store:inventory:suppliers:create`. El servicio respeta automáticamente el alcance operativo (tienda u organización).

## steps
Si tienes `import_start`, usa `importar-datos`, no estos pasos.
- `map` (inicio) → `bulk_map_columns` v1: Mapea encabezados y detecta códigos repetidos.
- `validate` (map) → `bulk_suppliers` v1: Valida códigos, correos, DV, categoría y direcciones.
- `apply` (validate) → `write_endpoint` v1: Aplica en `store/bulk-import/suppliers/apply` tras aprobación humana.
- `verify` (apply) → `bulk_session_status` v1: Verifica el resultado final de la sesión.

Qué decirle a la persona: muestra columnas mapeadas, proveedores válidos vs rechazados (ej. falta código o dirección sin ciudad), pregunta la regla si hay códigos duplicados (`suffix` o `skip`) y pide aprobación antes de aplicar.

## approvals
Toda persistencia pasa por `write_endpoint` tras aprobación explícita.

## recovery
Motivos de rechazo comunes: `CODE_REQUIRED`, `DUPLICATE_CODE`, `CODE_ALREADY_EXISTS`, `INVALID_EMAIL`, `INVALID_DV`, `INVALID_CATEGORY`, `INCOMPLETE_ADDRESS`.

## verification
Verificador puro `carga-masiva-proveedores:v1` sobre `bulk_session_status` tras `apply`.

## alternative
Si falta `store:inventory:suppliers:create`, informar la restricción del rol y referir al módulo de Inventario → Proveedores.
