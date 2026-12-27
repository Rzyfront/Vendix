import type { Prisma } from '@prisma/client';
import { importScopedExecuteRaw, importScopedSql, tenantSql } from '../../common/import-tenant-sql';
import { RECEIVED_XML_CLAIM_MS, type ReceivedXmlDelivery } from './received-xml-delivery';

type Db = Pick<Prisma.TransactionClient, '$executeRaw'>;
interface DeliveryTable {
  id: bigint;
  run_id: number;
  store_id: number;
}

/**
 * Writes `decided_by.received_document` in one statement: only that key
 * changes, so nothing another request writes in `decided_by` is lost.
 */
async function write(db: Db, table: DeliveryTable, delivery: ReceivedXmlDelivery, staleBefore: string): Promise<boolean> {
  const claims = delivery.status === 'registering';
  const count = await importScopedExecuteRaw(
    db as Prisma.TransactionClient,
    importScopedSql`UPDATE "import_tables" t
      SET "decided_by" = jsonb_set(
            CASE WHEN jsonb_typeof(t."decided_by") = 'object' THEN t."decided_by" ELSE '{}'::jsonb END,
            '{received_document}', ${JSON.stringify(delivery)}::jsonb),
          "updated_at" = now()
      WHERE t."id" = ${table.id} AND t."run_id" = ${table.run_id} AND ${tenantSql({ store_id: table.store_id }, 't')}
        AND t."target_key" = 'received_documents_xml'
        AND COALESCE(t."decided_by" -> 'received_document' ->> 'status', '') <> 'registered'
        AND (NOT ${claims}::boolean
          OR COALESCE(t."decided_by" -> 'received_document' ->> 'status', '') <> 'registering'
          OR (t."decided_by" -> 'received_document' ->> 'at')::timestamptz <= ${staleBefore}::timestamptz)`,
  );
  return Number(count) > 0;
}

/** `false`: it is registered, or another request is registering it right now. */
export const claimReceivedXml = (db: Db, table: DeliveryTable, now: Date): Promise<boolean> =>
  write(db, table, { status: 'registering', at: now.toISOString() }, new Date(now.getTime() - RECEIVED_XML_CLAIM_MS).toISOString());

/** The end of an attempt; a late failure never replaces a registered document. */
export const saveReceivedXml = (db: Db, table: DeliveryTable, delivery: Exclude<ReceivedXmlDelivery, { status: 'registering' }>): Promise<boolean> =>
  write(db, table, delivery, delivery.at);
