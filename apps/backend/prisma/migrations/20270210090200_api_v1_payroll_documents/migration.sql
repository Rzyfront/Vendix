-- DATA IMPACT:
-- Tables affected:
--   api_v1_payroll_documents (CREATE TABLE, empty)
-- Expected row changes: NONE. The table is new and starts empty.
-- Destructive operations: NONE. No DROP, no TRUNCATE, no CASCADE, no DELETE,
--   no UPDATE.
-- FK/cascade risk: one FK api_v1_payroll_documents.store_id -> stores.id with
--   ON DELETE RESTRICT (no cascade). No existing FK is touched.
-- Idempotency: CREATE TABLE IF NOT EXISTS / CREATE (UNIQUE) INDEX IF NOT EXISTS /
--   guarded ADD CONSTRAINT.
-- Scope: odd/tasks/api-v1-nomina.md (post-piloto F2). Additive only.
--
-- WHY
-- `/api/v1/payroll-documents` emits an individual electronic payroll document
-- (DSPNE) that the partner's software already liquidated. It is not an ERP
-- payroll run (no employee, no calculation), so it needs its own row: number,
-- CUNE, DIAN result, signed XML and the request it came from. The unique
-- (store, environment, Idempotency-Key) is the second idempotency barrier.

CREATE TABLE IF NOT EXISTS "api_v1_payroll_documents" (
  "id"                       SERIAL         NOT NULL,
  "store_id"                 INTEGER        NOT NULL,
  "organization_id"          INTEGER        NOT NULL,
  "environment"              "api_key_environment_enum" NOT NULL,
  "idempotency_key"          VARCHAR(80)    NOT NULL,
  "api_key_id"               INTEGER        NULL,
  "prefix"                   VARCHAR(10)    NOT NULL,
  "number"                   VARCHAR(40)    NULL,
  "status"                   VARCHAR(16)    NOT NULL DEFAULT 'pending',
  "dian_status"              VARCHAR(16)    NULL,
  "cune"                     VARCHAR(96)    NULL,
  "period_start"             DATE           NOT NULL,
  "period_end"               DATE           NOT NULL,
  "payment_date"             DATE           NOT NULL,
  "employee_document_type"   VARCHAR(16)    NOT NULL,
  "employee_document_number" VARCHAR(30)    NOT NULL,
  "employee_name"            VARCHAR(255)   NOT NULL,
  "total_earnings"           DECIMAL(14,2)  NOT NULL,
  "total_deductions"         DECIMAL(14,2)  NOT NULL,
  "net_amount"               DECIMAL(14,2)  NOT NULL,
  "payload"                  JSONB          NOT NULL,
  "xml_document"             TEXT           NULL,
  "dian_message"             TEXT           NULL,
  "emission_error_code"      VARCHAR(64)    NULL,
  "sent_at"                  TIMESTAMP(6)   NULL,
  "created_at"               TIMESTAMP(6)   NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"               TIMESTAMP(6)   NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "api_v1_payroll_documents_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "api_v1_payroll_documents_request_key"
  ON "api_v1_payroll_documents" ("store_id", "environment", "idempotency_key");

CREATE INDEX IF NOT EXISTS "api_v1_payroll_documents_store_created_idx"
  ON "api_v1_payroll_documents" ("store_id", "environment", "created_at");

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'api_v1_payroll_documents_store_id_fkey'
  ) THEN
    ALTER TABLE "api_v1_payroll_documents"
      ADD CONSTRAINT "api_v1_payroll_documents_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id")
      ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;
