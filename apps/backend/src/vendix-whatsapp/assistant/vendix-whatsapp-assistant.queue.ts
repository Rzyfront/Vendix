import { InjectQueue } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import { Queue } from 'bullmq';
import { createHash } from 'crypto';
import { withJobOrigin } from '../../common/queue/job-origin';
import { AssistantInput } from '../inbound/vendix-whatsapp-inbound.types';
import { VENDIX_WHATSAPP_ASSISTANT_QUEUE } from '../vendix-whatsapp.constants';

export interface VendixWhatsappAssistantJob {
  message_id: string;
  link_id: number;
  /** Celular o identidad de Meta de quien escribió. */
  to: string;
  input: AssistantInput;
}

@Injectable()
export class VendixWhatsappAssistantQueue {
  constructor(
    @InjectQueue(VENDIX_WHATSAPP_ASSISTANT_QUEUE)
    private readonly queue: Queue<VendixWhatsappAssistantJob>,
  ) {}

  async enqueue(job: VendixWhatsappAssistantJob): Promise<void> {
    await this.queue.add('ask', withJobOrigin(job, 'webhook:vendix-whatsapp'), {
      jobId: `vendix-whatsapp-ask-${createHash('sha256').update(job.message_id).digest('hex')}`,
      // Repetir una pregunta gastaría otra vez el cupo de IA de la tienda.
      attempts: 1,
      // Lleva lo que escribió la persona: se borra al terminar, salga como salga.
      removeOnComplete: true,
      removeOnFail: true,
    });
  }
}
