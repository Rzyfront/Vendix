import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import { VendixWhatsappAssistantJob } from '../../../vendix-whatsapp/assistant/vendix-whatsapp-assistant.queue';
import { VENDIX_WHATSAPP_ASSISTANT_QUEUE } from '../../../vendix-whatsapp/vendix-whatsapp.constants';
import { VendixWhatsappAssistantService } from './vendix-whatsapp-assistant.service';

/** Varias a la vez: la pregunta de una tienda no hace esperar a las demás. */
@Processor(VENDIX_WHATSAPP_ASSISTANT_QUEUE, { concurrency: 5 })
export class VendixWhatsappAssistantProcessor extends WorkerHost {
  constructor(private readonly assistant: VendixWhatsappAssistantService) {
    super();
  }

  process(job: Job<VendixWhatsappAssistantJob>): Promise<void> {
    return this.assistant.handle(job.data);
  }
}
