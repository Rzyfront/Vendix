---
{
  "name": "carga-masiva-clientes",
  "description": "Respaldo de importar-datos: mapear, validar y cargar masivamente hasta 500 clientes desde un Excel o CSV desordenado con validaciones DIAN y aprobación humana.",
  "metadata": {
    "version": "1.0.0",
    "owner": "vendix-domain-maintainers",
    "industry": [
      "all"
    ],
    "workflow_key": "carga-masiva-clientes",
    "tool_contracts": [
      {
        "name": "bulk_map_columns",
        "version": "1"
      },
      {
        "name": "bulk_customers",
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
      "store:customers:create"
    ],
    "verifier_ids": [
      "carga-masiva-clientes:v1"
    ]
  },
  "vendix_contract": {
    "schema_version": "1",
    "mode": "executable",
    "inputs": [
      {
        "key": "attachment_id",
        "description": "Identificador del archivo Excel o CSV adjunto con clientes.",
        "source": "lookup",
        "required": true
      },
      {
        "key": "session_id",
        "description": "Sesión de importación creada por la validación.",
        "source": "lookup",
        "required": false
      }
    ],
    "steps": [
      {
        "id": "map",
        "section": "steps",
        "tool": "bulk_map_columns",
        "instruction": "Mapear encabezados del archivo de clientes sin escribir.",
        "depends_on": [],
        "approval": "none",
        "arguments": {
          "entity": "customers",
          "attachment_id": "${inputs.attachment_id}"
        }
      },
      {
        "id": "validate",
        "section": "steps",
        "tool": "bulk_customers",
        "instruction": "Validar hasta 500 clientes contra reglas DIAN y duplicados de la organización.",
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
        "instruction": "Aplicar la sesión validada en store/bulk-import/customers/apply tras aprobación humana.",
        "depends_on": [
          "validate"
        ],
        "approval": "individual",
        "arguments": {
          "path": "store/bulk-import/customers/apply",
          "method": "POST",
          "body": {
            "session_id": "${inputs.session_id}"
          }
        },
        "bridge": {
          "method": "POST",
          "path": "store/bulk-import/customers/apply"
        }
      },
      {
        "id": "verify",
        "section": "verification",
        "tool": "bulk_session_status",
        "instruction": "Verificar que la sesión terminó con los clientes cargados.",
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
        "description": "Fixture sintético: carga masiva de clientes validada y aplicada.",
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
              "entity": "customers",
              "status": "completed",
              "applied_successful": 120,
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
        "description": "Carga fallida por documentos o correos inválidos sin registros aplicados.",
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
              "entity": "customers",
              "status": "failed",
              "applied_successful": 0,
              "applied_failed": 15,
              "remaining_rows": 15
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
# carga-masiva-clientes

## activation
Si tienes `import_start`, no sigas aquí: carga el proceso `importar-datos`. Este es el respaldo para cuando no está o para terminar una carga ya empezada.
Usar cuando la persona quiera subir o importar un listado de clientes desde Excel o CSV (hasta 500 por operación). No usar para un cliente individual ni saltar la validación previa.

## inputs
- `attachment_id` — archivo Excel/CSV adjunto.
- `session_id` — sesión devuelta por `bulk_customers`.

Columnas aceptadas y sinónimos:
- **Obligatorias**: Nombre (`Nombre`, `Nombre completo`, `Cliente`, `Razón Social`).
- **Opcionales**: Apellido (`Apellidos`), Correo (`Email`, `Correo electrónico`), Tipo Documento (`CC`, `NIT`, `CE`, `TI`, `PP`), Documento (`Cédula`, `NIT`, `Identificación`), Teléfono (`Celular`, `WhatsApp`), Tipo Persona (`NATURAL`, `JURIDICA`), DV, Sede, Dirección, Ciudad, Departamento, País.

Ejemplo de fila:
`Nombre: María | Apellido: Gómez | Tipo Documento: CC | Documento: 1020304050 | Correo: <correo-valido> | Teléfono: 3001112233 | Ciudad: Bogotá`

## setup
Requiere permiso `store:customers:create`. Pasar el `attachment_id` directo a `bulk_map_columns` y `bulk_customers`.

## steps
Si tienes `import_start`, usa `importar-datos`, no estos pasos.
- `map` (inicio) → `bulk_map_columns` v1: Identifica columnas y detecta documentos repetidos o instrucciones ocultas.
- `validate` (map) → `bulk_customers` v1: Valida cada fila con las reglas DIAN reales y contra correos/documentos existentes en la organización.
- `apply` (validate) → `write_endpoint` v1: Ejecuta `store/bulk-import/customers/apply` solo tras aprobación humana.
- `verify` (apply) → `bulk_session_status` v1: Confirma cuántos clientes se crearon u omitieron.

Qué decirle a la persona: resume columnas mapeadas, clientes válidos vs rechazados por documento/correo duplicado o inválido, pregunta si aplica los válidos (u omite duplicados con `uniqueness_rule="skip"`) y luego presenta la tarjeta de aprobación.

## approvals
Toda escritura pasa por `write_endpoint` con aprobación explícita.

## recovery
Motivos de rechazo habituales: `DUPLICATE_DOCUMENT`, `DUPLICATE_EMAIL`, `EMAIL_ALREADY_EXISTS`, `DOCUMENT_ALREADY_EXISTS`, o formato de documento incompatible con el tipo DIAN. Si hay duplicados ofrecer `uniqueness_rule="skip"`.

## verification
Verificador puro `carga-masiva-clientes:v1` sobre `bulk_session_status` tras `apply`.

## alternative
Si falta `store:customers:create`, informar la restricción del rol y orientar al módulo de Clientes.
