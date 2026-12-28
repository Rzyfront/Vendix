import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { AddiPaymentsService } from './services/addi-payments.service';
import { WebhookHandlerService } from './services/webhook-handler.service';
import { WompiWebhookValidatorService } from './services/wompi-webhook-validator.service';
import { WebhookController } from './webhook.controller';

describe('Direcciones de avisos de pago', () => {
  const handleWebhook = jest.fn().mockResolvedValue(undefined);
  const applyNotice = jest.fn().mockResolvedValue('applied');
  let app: INestApplication;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [WebhookController],
      providers: [
        { provide: WebhookHandlerService, useValue: { handleWebhook } },
        { provide: WompiWebhookValidatorService, useValue: { validate: async () => ({ valid: true, storeId: 7 }) } },
        { provide: AddiPaymentsService, useValue: { applyNotice } },
      ],
    }).compile();
    app = module.createNestApplication();
    await app.init();
  });
  afterAll(() => app.close());
  beforeEach(() => jest.clearAllMocks());

  it.each(['stripe', 'paypal', 'bank-transfer'])('«%s» se retiró: responde 404 y no cambia nada', async (path) => {
    await request(app.getHttpServer()).post(`/store/webhooks/${path}`).send({}).expect(404);
    expect(handleWebhook).not.toHaveBeenCalled();
    expect(applyNotice).not.toHaveBeenCalled();
  });

  it('Wompi y Addi siguen recibiendo sus avisos', async () => {
    const wompi = { event: 'transaction.updated', data: { transaction: { id: 't-1', status: 'APPROVED' } } };
    const answer = await request(app.getHttpServer()).post('/store/webhooks/wompi').send(wompi);
    expect(answer.body).toEqual({ received: true });
    expect(handleWebhook).toHaveBeenCalledWith(
      expect.objectContaining({ processor: 'wompi', eventType: 'transaction.updated', data: wompi.data, storeId: 7 }),
    );
    await request(app.getHttpServer()).post('/store/webhooks/addi').send({ orderId: 'x' }).expect(200, { orderId: 'x' });
    expect(applyNotice).toHaveBeenCalledTimes(1);
  });
});
