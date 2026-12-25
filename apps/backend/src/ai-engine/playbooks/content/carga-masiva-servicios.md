---
{
  "name": "carga-masiva-servicios",
  "description": "Respaldo de importar-datos: mapear, validar y cargar masivamente hasta 500 planes de servicio o estaciones de servicio desde Excel o CSV con aprobación humana.",
  "metadata": {
    "version": "1.0.0",
    "owner": "vendix-domain-maintainers",
    "industry": [
      "services"
    ],
    "workflow_key": "carga-masiva-servicios",
    "tool_contracts": [
      {
        "name": "bulk_map_columns",
        "version": "1"
      },
      {
        "name": "bulk_services",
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
      "store:products:create"
    ],
    "verifier_ids": [
      "carga-masiva-servicios:v1"
    ]
  },
  "vendix_contract": {
    "schema_version": "1",
    "mode": "executable",
    "inputs": [
      {
        "key": "attachment_id",
        "description": "Identificador del archivo Excel o CSV de planes de servicio o estaciones.",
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
        "instruction": "Inspeccionar encabezados para distinguir planes de servicio vs estaciones.",
        "depends_on": [],
        "approval": "none",
        "arguments": {
          "entity": "services",
          "attachment_id": "${inputs.attachment_id}"
        }
      },
      {
        "id": "validate",
        "section": "steps",
        "tool": "bulk_services",
        "instruction": "Validar hasta 500 planes o estaciones y devolver el endpoint exacto de apply.",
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
        "instruction": "Aplicar la sesión validada en store/bulk-import/services/apply (o service-stations/apply para estaciones) tras aprobación.",
        "depends_on": [
          "validate"
        ],
        "approval": "individual",
        "arguments": {
          "path": "store/bulk-import/services/apply",
          "method": "POST",
          "body": {
            "session_id": "${inputs.session_id}"
          }
        },
        "bridge": {
          "method": "POST",
          "path": "store/bulk-import/services/apply"
        }
      },
      {
        "id": "verify",
        "section": "verification",
        "tool": "bulk_session_status",
        "instruction": "Verificar la carga final de servicios en la sesión.",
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
        "description": "Fixture sintético: planes de servicio validados y aplicados.",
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
              "entity": "services",
              "status": "completed",
              "applied_successful": 18,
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
        "description": "Servicios rechazados por mezcla de planes y estaciones o plantilla faltante.",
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
              "entity": "services",
              "status": "failed",
              "applied_successful": 0,
              "applied_failed": 6,
              "remaining_rows": 6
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
# carga-masiva-servicios

## activation
Si tienes `import_start`, no sigas aquí: carga el proceso `importar-datos`. Este es el respaldo para cuando no está o para terminar una carga ya empezada.
Usar cuando la persona quiera importar masivamente planes de servicio (paquetes, salidas, cupos) o estaciones de servicio (bahías, sillas, salas, canchas) desde Excel o CSV (hasta 500 registros).

## inputs
- `attachment_id` — archivo Excel/CSV adjunto.
- `session_id` — sesión validada por `bulk_services`.

Columnas aceptadas para **planes de servicio** (`service_kind="plan"`):
- **Obligatorias**: Nombre (`Plan`, `Servicio`, `Nombre`), Precio (`Precio`, `Tarifa`).
- **Opcionales**: SKU, Descripción, Días, Noches, Modo Salida (`fixed`/`on_demand`/`both`), Mínimo Personas, Máximo Personas, Incluye, No Incluye, Recomendaciones, Fecha Salida (`YYYY-MM-DD`), Cupos.

Columnas aceptadas para **estaciones de servicio** (`service_kind="station"`):
- **Obligatorias**: Nombre (`Estación`, `Nombre`), Plantilla Recepción (`Plantilla` o `ID Plantilla` — automática solo si la tienda tiene exactamente una activa).
- **Opcionales**: Tipo Estación (`carro`, `moto`, `peluqueria`, `barberia`, `salon_belleza`, `general`, `celular`, `cava`, `cancha`, `sala`, `finca`), Bloque Minutos + Precio Bloque (siempre juntos), Minutos Objetivo, Política Anticipo (`none`/`optional`/`required`) + Monto Anticipo, Prepago (`none`/`full`/`partial`).

Ejemplo de fila (plan):
`Nombre: Tour Cafetero 3D/2N | Precio: 450000 | Días: 3 | Noches: 2 | Mínimo Personas: 2 | Máximo Personas: 12`

Ejemplo de fila (estación):
`Nombre: Bahía Lavado 1 | Tipo Estación: carro | Bloque Minutos: 60 | Precio Bloque: 35000 | Plantilla: Recepción Vehículos`

## setup
Planes usan permiso `store:products:create` (`store/bulk-import/services/apply`); estaciones usan `store:reservations:update` (`store/bulk-import/service-stations/apply`). Si un archivo mezcla ambos tipos, pedir separarlos o elegir `service_kind`.

## steps
Si tienes `import_start`, usa `importar-datos`, no estos pasos.
- `map` (inicio) → `bulk_map_columns` v1: Identifica columnas de planes o estaciones.
- `validate` (map) → `bulk_services` v1: Valida reglas de negocio y entrega el `apply_endpoint` exacto.
- `apply` (validate) → `write_endpoint` v1: Aplica en el `apply_endpoint` devuelto tras aprobación humana.
- `verify` (apply) → `bulk_session_status` v1: Confirma resultado final.

Qué decirle a la persona: indica si detectó planes o estaciones, muestra filas válidas y rechazadas (ej. falta plantilla de recepción o falta precio de bloque) y pide aprobación antes de aplicar.

## approvals
Toda escritura requiere aprobación explícita en la tarjeta de `write_endpoint`.

## recovery
Motivos de rechazo comunes: `MIXED_SERVICE_KINDS`, `INTAKE_TEMPLATE_REQUIRED`, `DCOL_FIND_001`, `RENTAL_BLOCK_PAIR_REQUIRED`, `DEPOSIT_AMOUNT_REQUIRED`, `SERVICE_PLAN_003` (`min_pax > max_pax`), `INVALID_DEPARTURE_DATE`.

## verification
Verificador puro `carga-masiva-servicios:v1` sobre `bulk_session_status` tras `apply`.

## alternative
Si faltan permisos (`store:products:create` o `store:reservations:update`), informar la restricción del rol y orientar al módulo correspondiente.
