---
{
  "name": "carga-masiva-socios",
  "description": "Respaldo de importar-datos: mapear, validar y cargar masivamente hasta 500 socios y membresías desde Excel o CSV resolviendo planes y clientes con aprobación humana.",
  "metadata": {
    "version": "1.0.0",
    "owner": "vendix-domain-maintainers",
    "industry": [
      "fitness",
      "services"
    ],
    "workflow_key": "carga-masiva-socios",
    "tool_contracts": [
      {
        "name": "bulk_map_columns",
        "version": "1"
      },
      {
        "name": "bulk_memberships",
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
      "store:memberships:bulk_import"
    ],
    "verifier_ids": [
      "carga-masiva-socios:v1"
    ]
  },
  "vendix_contract": {
    "schema_version": "1",
    "mode": "executable",
    "inputs": [
      {
        "key": "attachment_id",
        "description": "Identificador del archivo Excel o CSV con el padrón de socios.",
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
        "instruction": "Mapear encabezados del padrón de socios sin escribir.",
        "depends_on": [],
        "approval": "none",
        "arguments": {
          "entity": "memberships",
          "attachment_id": "${inputs.attachment_id}"
        }
      },
      {
        "id": "validate",
        "section": "steps",
        "tool": "bulk_memberships",
        "instruction": "Validar hasta 500 socios, cruzar clientes y resolver planes de membresía existentes o nuevos.",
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
        "instruction": "Aplicar la sesión validada en store/bulk-import/memberships/apply tras aprobación humana.",
        "depends_on": [
          "validate"
        ],
        "approval": "individual",
        "arguments": {
          "path": "store/bulk-import/memberships/apply",
          "method": "POST",
          "body": {
            "session_id": "${inputs.session_id}"
          }
        },
        "bridge": {
          "method": "POST",
          "path": "store/bulk-import/memberships/apply"
        }
      },
      {
        "id": "verify",
        "section": "verification",
        "tool": "bulk_session_status",
        "instruction": "Confirmar cuántos socios y membresías quedaron cargados.",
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
        "description": "Fixture sintético: padrón de socios validado y aplicado.",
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
              "entity": "memberships",
              "status": "completed",
              "applied_successful": 95,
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
        "description": "Padrón rechazado por socios sin plan o sin identificación.",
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
              "entity": "memberships",
              "status": "failed",
              "applied_successful": 0,
              "applied_failed": 10,
              "remaining_rows": 10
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
# carga-masiva-socios

## activation
Si tienes `import_start`, no sigas aquí: carga el proceso `importar-datos`. Este es el respaldo para cuando no está o para terminar una carga ya empezada.
Usar cuando la persona quiera cargar un padrón de socios o membresías desde Excel o CSV (hasta 500 por operación).

## inputs
- `attachment_id` — archivo Excel/CSV con los socios.
- `session_id` — sesión validada por `bulk_memberships`.

Columnas aceptadas y sinónimos:
- **Obligatorias**: Socio/Nombre (`Socio`, `Nombre completo`, `Miembro`, `Afiliado`), Plan (`Plan`, `Membresía`, `Nombre Plan`).
- **Opcionales**: Tipo Documento, Documento (`Cédula`), Correo, Teléfono, Fecha Inicio (`Inicio`, `Desde`), Fecha Fin (`Vencimiento`, `Hasta`), Estado (`Activo`, `Vencido`, `Pendiente`), Precio/Cuota, Notas.

Ejemplo de fila:
`Socio: Camilo Rojas | Documento: 1033445566 | Teléfono: 3102223344 | Plan: Mensualidad Full | Fecha Inicio: 2026-11-01 | Fecha Fin: 2026-12-01 | Estado: Activo`

## setup
Requiere permiso `store:memberships:bulk_import`.

## steps
Si tienes `import_start`, usa `importar-datos`, no estos pasos.
- `map` (inicio) → `bulk_map_columns` v1: Mapea columnas del padrón.
- `validate` (map) → `bulk_memberships` v1: Cruza clientes existentes y resuelve planes existentes o nuevos sin escribir.
- `apply` (validate) → `write_endpoint` v1: Aplica en `store/bulk-import/memberships/apply` tras aprobación humana.
- `verify` (apply) → `bulk_session_status` v1: Confirma el resultado final.

Qué decirle a la persona: indica qué planes de membresía ya existían y cuáles se crearían nuevos, cuántos socios reutilizan un cliente existente vs se crean nuevos, y qué filas fallan por falta de plan o identificación antes de pedir aprobación.

## approvals
Toda escritura requiere aprobación explícita en la tarjeta de `write_endpoint`.

## recovery
Motivos de rechazo comunes: `PLAN_REQUIRED`, `MEMBER_INVALID` (falta nombre y documento), `DUPLICATE_MEMBER`.

## verification
Verificador puro `carga-masiva-socios:v1` sobre `bulk_session_status` tras `apply`.

## alternative
Si falta `store:memberships:bulk_import`, informar la restricción del rol y referir al módulo de Membresías.
