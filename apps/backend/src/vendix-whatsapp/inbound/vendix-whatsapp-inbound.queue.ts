import { InjectQueue } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import { Queue } from 'bullmq';
import { withJobOrigin } from '../../common/queue/job-origin';
import { VENDIX_WHATSAPP_INBOUND_QUEUE } from '../vendix-whatsapp.constants';
import { inboundJobId } from './vendix-whatsapp-inbound.parser';
import { VendixWhatsappInboundJob } from './vendix-whatsapp-inbound.types';

/** Cola propia: una tienda con muchos mensajes no retrasa a Vendix, ni al revés. */
@Injectable()
export class VendixWhatsappInboundQueue {
  constructor(
    @InjectQueue(VENDIX_WHATSAPP_INBOUND_QUEUE)
    private readonly queue: Queue<VendixWhatsappInboundJob>,
  ) {}

  async enqueue(jobs: VendixWhatsappInboundJob[]): Promise<void> {
    for (const job of jobs) {
      await this.queue.add('process', withJobOrigin(job, 'webhook:vendix-whatsapp'), {
        jobId: inboundJobId(job),
        attempts: 5,
        backoff: { type: 'exponential', delay: 5_000 },
        // Llevan el celular de la persona: no se conservan más de lo necesario.
        // Con una pregunta, ni un momento: Meta repetida la corta la base.
        ...('input' in job
          ? { removeOnComplete: true, removeOnFail: true }
          : {
              removeOnComplete: { age: 24 * 3600, count: 1000 },
              removeOnFail: { age: 7 * 24 * 3600, count: 1000 },
            }),
      });
    }
  }
}
