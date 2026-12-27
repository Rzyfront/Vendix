---
{
  "name": "carga-masiva-empleados",
  "description": "Respaldo de importar-datos: mapear, validar y cargar masivamente hasta 500 empleados de nómina desde Excel o CSV con contratos, salarios y aprobación humana.",
  "metadata": {
    "version": "1.0.0",
    "owner": "vendix-domain-maintainers",
    "industry": [
      "all"
    ],
    "workflow_key": "carga-masiva-empleados",
    "tool_contracts": [
      {
        "name": "bulk_map_columns",
        "version": "1"
      },
      {
        "name": "bulk_employees",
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
      "store:payroll:employees:bulk:upload"
    ],
    "verifier_ids": [
      "carga-masiva-empleados:v1"
    ]
  },
  "vendix_contract": {
    "schema_version": "1",
    "mode": "executable",
    "inputs": [
      {
        "key": "attachment_id",
        "description": "Identificador del archivo Excel o CSV con la planilla de empleados.",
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
        "instruction": "Mapear columnas de la planilla de empleados sin escribir.",
        "depends_on": [],
        "approval": "none",
        "arguments": {
          "entity": "employees",
          "attachment_id": "${inputs.attachment_id}"
        }
      },
      {
        "id": "validate",
        "section": "steps",
        "tool": "bulk_employees",
        "instruction": "Validar hasta 500 empleados contra documentos existentes, contratos y salarios.",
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
        "instruction": "Aplicar la sesión validada en store/bulk-import/employees/apply tras aprobación humana.",
        "depends_on": [
          "validate"
        ],
        "approval": "individual",
        "arguments": {
          "path": "store/bulk-import/employees/apply",
          "method": "POST",
          "body": {
            "session_id": "${inputs.session_id}"
          }
        },
        "bridge": {
          "method": "POST",
          "path": "store/bulk-import/employees/apply"
        }
      },
      {
        "id": "verify",
        "section": "verification",
        "tool": "bulk_session_status",
        "instruction": "Confirmar cuántos empleados quedaron registrados en la sesión.",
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
        "description": "Fixture sintético: planilla de empleados validada y aplicada.",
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
              "entity": "employees",
              "status": "completed",
              "applied_successful": 35,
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
        "description": "Planilla rechazada por salarios inválidos o documentos faltantes.",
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
              "entity": "employees",
              "status": "failed",
              "applied_successful": 0,
              "applied_failed": 3,
              "remaining_rows": 3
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
# carga-masiva-empleados

## activation
Si tienes `import_start`, no sigas aquí: carga el proceso `importar-datos`. Este es el respaldo para cuando no está o para terminar una carga ya empezada.
Usar cuando la persona quiera subir o actualizar empleados de nómina desde Excel o CSV (hasta 500 por operación).

## inputs
- `attachment_id` — archivo Excel/CSV con la planilla.
- `session_id` — sesión creada por `bulk_employees`.

Columnas aceptadas y sinónimos:
- **Obligatorias**: Nombre (`Nombre`, `Nombre completo`), Documento (`Número Documento`, `Cédula`), Salario Base (`Salario`, `Sueldo`, > 0).
- **Opcionales**: Apellido, Tipo Documento (`CC`, `CE`, `TI`), Fecha Contratación (`YYYY-MM-DD` o `DD/MM/YYYY`), Tipo Contrato (`Indefinido`, `Término Fijo`, `Prestación de Servicios`, `Aprendiz`), Cargo, Departamento, Centro de Costos, Frecuencia Pago (`Mensual`, `Quincenal`, `Semanal`), Banco, Número Cuenta, Tipo Cuenta, EPS, Fondo Pensión, Nivel Riesgo ARL (1..5), Cesantías, Caja Compensación, ¿Es Usuario? (`Sí`/`No`, requiere Correo), Correo, Teléfono.

Ejemplo de fila:
`Nombre: Andrés | Apellido: Martínez | Tipo Documento: CC | Documento: 1098765432 | Fecha Contratación: 2025-02-01 | Tipo Contrato: Indefinido | Salario Base: 2500000 | Cargo: Cajero | Frecuencia Pago: Quincenal`

## setup
Requiere permiso `store:payroll:employees:bulk:upload`.

## steps
Si tienes `import_start`, usa `importar-datos`, no estos pasos.
- `map` (inicio) → `bulk_map_columns` v1: Mapea encabezados de nómina.
- `validate` (map) → `bulk_employees` v1: Valida salarios, documentos duplicados y correos si se solicita acceso al sistema.
- `apply` (validate) → `write_endpoint` v1: Aplica en `store/bulk-import/employees/apply` tras aprobación humana.
- `verify` (apply) → `bulk_session_status` v1: Confirma empleados creados o actualizados.

Qué decirle a la persona: muestra columnas mapeadas, cuántos empleados se crearán vs actualizarán, si hay documentos duplicados y qué filas fallan (por salario o falta de correo para usuarios del sistema) antes de pedir aprobación.

## approvals
Toda escritura pasa por `write_endpoint` con aprobación explícita.

## recovery
Motivos de rechazo comunes: `FIRST_NAME_REQUIRED`, `DOCUMENT_REQUIRED`, `INVALID_SALARY`, `EMAIL_REQUIRED_FOR_USER`, `DUPLICATE_EMPLOYEE`.

## verification
Verificador puro `carga-masiva-empleados:v1` sobre `bulk_session_status` tras `apply`.

## alternative
Si falta `store:payroll:employees:bulk:upload`, informar la restricción del rol y referir al módulo de Nómina → Empleados.
