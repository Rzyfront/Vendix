import { jobOrigin, JobOriginSource } from '../../common/queue/job-origin';
import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import {
  CUSTOMER_CONTACT_CHANGED,
  type CustomerContactChangedEvent,
} from '../../domains/store/customers/customer-contact.events';
import { embedJob } from './embed-job';
import type { EmbeddableEntityType } from './embedding-source.service';

/**
 * `order.created` is sent inside the sale's transaction (30 s at most). Reading
 * it earlier would take the order for a deleted one until the next day.
 */
export const ORDER_COMMIT_WAIT_MS = 30_000;

/**
 * Queues the records that changed. It only says WHICH record: its text and
 * whether it belongs in the index are read when the job runs
 * (`EmbeddingSourceService`), so every route writes the same text and a job
 * that waited never stores an old version.
 *
 * Help articles are deliberately absent: `ai_embeddings` rows are store-scoped
 * and the help centre is platform-wide, with its own index.
 *
 * Indexing is an enrichment, never a precondition of the write that triggered
 * it: a failure here is logged and the daily comparison completes it.
 */
@Injectable()
export class EmbeddingEventsListener {
  private readonly logger = new Logger(EmbeddingEventsListener.name);

  constructor(
    @InjectQueue('ai-embedding') private readonly embeddingQueue: Queue,
  ) {}

  @OnEvent('product.created')
  async handleProductCreated(event: { store_id: number; product_id: number }) {
    await this.enqueue(
      'product',
      event.store_id,
      [event.product_id],
      'event:product.created',
    );
  }

  @OnEvent('product.updated')
  async handleProductUpdated(event: { store_id: number; product_id: number }) {
    await this.enqueue(
      'product',
      event.store_id,
      [event.product_id],
      'event:product.updated',
    );
  }

  /** One event per batch (bulk edit, bulk category/brand assignment). */
  @OnEvent('products.bulk_updated')
  async handleProductsBulkUpdated(event: {
    store_id: number;
    product_ids: number[];
  }) {
    await this.enqueue(
      'product',
      event?.store_id,
      event?.product_ids ?? [],
      'event:products.bulk_updated',
    );
  }

  @OnEvent('product.deleted')
  async handleProductDeleted(event: { store_id: number; product_id: number }) {
    try {
      await this.embeddingQueue.add(
        'delete-embedding',
        {
          store_id: event.store_id,
          entity_type: 'product',
          entity_id: event.product_id,
          ...jobOrigin('event:product.deleted'),
        },
        { removeOnComplete: { count: 100 } },
      );
    } catch (error: any) {
      this.logger.error(
        `Failed to enqueue embedding deletion: ${error.message}`,
      );
    }
  }

  @OnEvent('customer.created')
  async handleCustomerCreated(event: CustomerContactChangedEvent) {
    await this.enqueue(
      'customer',
      event.store_id,
      [event.customer_id],
      'event:customer.created',
    );
  }

  @OnEvent('customer.updated')
  async handleCustomerUpdated(event: CustomerContactChangedEvent) {
    await this.enqueue(
      'customer',
      event.store_id,
      [event.customer_id],
      'event:customer.updated',
    );
  }

  @OnEvent(CUSTOMER_CONTACT_CHANGED)
  async handleCustomerContactChanged(event: CustomerContactChangedEvent) {
    await this.enqueue(
      'customer',
      event.store_id,
      [event.customer_id],
      'event:customer.contact_changed',
    );
  }

  @OnEvent('order.created')
  async handleOrderCreated(event: { store_id: number; order_id: number }) {
    await this.enqueue(
      'order',
      event.store_id,
      [event.order_id],
      'event:order.created',
      ORDER_COMMIT_WAIT_MS,
    );
  }

  /** At approval and not at creation: a draft is not a fact yet. */
  @OnEvent('expense.approved')
  @OnEvent('expense.paid')
  async handleExpenseSettled(event: {
    store_id: number;
    expense_id: number;
    expense_kind?: string;
  }) {
    // Un documento soporte de la plataforma usa el mismo evento con SU id: no
    // es una fila de `expenses` y buscarla indexaría el gasto de otra tienda.
    if (event.expense_kind === 'vendor_support_document') return;
    await this.enqueue(
      'expense',
      event.store_id,
      [event.expense_id],
      'event:expense.approved|paid',
    );
  }

  /**
   * Only store-scoped suppliers arrive here; the organization-wide ones have
   * no single store and are completed by the daily comparison.
   */
  @OnEvent('supplier.created')
  async handleSupplierCreated(event: {
    store_id: number;
    supplier_id: number;
  }) {
    await this.enqueue(
      'supplier',
      event.store_id,
      [event.supplier_id],
      'event:supplier.created',
    );
  }

  private async enqueue(
    entityType: EmbeddableEntityType,
    storeId: number,
    entityIds: number[],
    source: JobOriginSource,
    delay?: number,
  ): Promise<void> {
    const ids = [...new Set(entityIds)].filter(Boolean);
    if (!storeId || ids.length === 0) return;
    try {
      await this.embeddingQueue.addBulk(
        ids.map((id) => {
          const job = embedJob(
            { store_id: storeId, entity_type: entityType, entity_id: id },
            source,
          );
          return delay ? { ...job, opts: { ...job.opts, delay } } : job;
        }),
      );
    } catch (error) {
      this.logger.error(
        `Failed to enqueue ${ids.length} ${entityType} embeddings: ${(error as Error)?.message}`,
      );
    }
  }
}
