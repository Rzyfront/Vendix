import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import { VENDIX_WHATSAPP_INBOUND_QUEUE } from '../vendix-whatsapp.constants';
import { VendixWhatsappInboundService } from './vendix-whatsapp-inbound.service';
import { VendixWhatsappInboundJob } from './vendix-whatsapp-inbound.types';

/** Un estado puede llegar antes de que se guarde el identificador del mensaje. */
const STATUS_RETRIES = 2;

/** De a uno: BAJA seguida de ALTA se aplica en el orden en que se escribió. */
@Processor(VENDIX_WHATSAPP_INBOUND_QUEUE, { concurrency: 1 })
export class VendixWhatsappInboundProcessor extends WorkerHost {
  constructor(private readonly inbound: VendixWhatsappInboundService) {
    super();
  }

  async process(job: Job<VendixWhatsappInboundJob>): Promise<void> {
    const matched = await this.inbound.process(job.data, job.attemptsMade > 0);
    if (!matched && job.attemptsMade < STATUS_RETRIES) {
      throw new Error('Status without its message yet');
    }
  }
}
