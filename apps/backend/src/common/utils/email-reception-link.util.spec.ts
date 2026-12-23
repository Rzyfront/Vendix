import { emailReceptionLink, isEmailReceptionIncomplete } from './email-reception-link.util';

const COMPLETE: Record<string, string> = {
  EMAIL_RECEPTION_ENVIRONMENT: 'production',
  EMAIL_RECEPTION_SNS_TOPIC_ARN: 'arn:aws:sns:us-east-1:123456789012:email-reception',
  EMAIL_RECEPTION_RAW_BUCKET: 'vendix-email-raw',
  EMAIL_RECEPTION_SQS_QUEUE_URL: 'https://sqs.us-east-1.amazonaws.com/123456789012/email-reception',
};
const config = (over: Record<string, unknown> = {}) => {
  const env: Record<string, unknown> = { ...COMPLETE, ...over };
  return { get: <T = string>(key: string, fallback?: T) => (env[key] ?? fallback) as T | undefined };
};

describe('emailReceptionLink', () => {
  it('complete configuration: available without any on/off variable', () => {
    expect(emailReceptionLink(config())).toEqual({
      environment: 'production',
      domain: 'recepcion.vendix.online',
      region: 'us-east-1',
      topic: COMPLETE.EMAIL_RECEPTION_SNS_TOPIC_ARN,
      bucket: 'vendix-email-raw',
      prefix: 'raw/',
      queue: COMPLETE.EMAIL_RECEPTION_SQS_QUEUE_URL,
    });
    expect(emailReceptionLink(config({ EMAIL_RECEPTION_ENVIRONMENT: undefined }))).toMatchObject({
      environment: 'staging',
      domain: 'recepcion-stg.vendix.online',
    });
  });

  it.each([
    ['SQS_QUEUE_URL', undefined],
    ['SQS_QUEUE_URL', ''],
    ['SQS_QUEUE_URL', 'https://sqs.us-east-2.amazonaws.com/123456789012/email-reception'],
    ['SQS_QUEUE_URL', 'https://sqs.us-east-1.amazonaws.com/123456789012/a/b'],
    ['SQS_QUEUE_URL', 'https://sqs.us-east-1.amazonaws.com/999999999999/email-reception'],
    ['SNS_TOPIC_ARN', undefined],
    ['SNS_TOPIC_ARN', ''],
    ['SNS_TOPIC_ARN', 'arn:aws:sns:us-east-2:123456789012:email-reception'],
    ['RAW_BUCKET', undefined],
    ['RAW_BUCKET', ''],
    ['RAW_BUCKET', 'Not_A_Bucket'],
    ['DOMAIN', ''],
    ['DOMAIN', 'evil.example'],
    ['DOMAIN', 'recepcion-stg.vendix.online'],
    ['ENVIRONMENT', ''],
    ['ENVIRONMENT', 'development'],
    ['ENVIRONMENT', 'toString'],
    ['AWS_REGION', 'us-east-2'],
    ['RAW_PREFIX', 'other/'],
    ['RAW_BUCKET', 42],
  ])('%s = %p: not available and never throws', (key, value) => {
    expect(emailReceptionLink(config({ [`EMAIL_RECEPTION_${key}`]: value }))).toBeNull();
  });
});

describe('isEmailReceptionIncomplete', () => {
  it('is true only when some infrastructure value is set but the link is not valid', () => {
    expect(isEmailReceptionIncomplete(config())).toBe(false);
    expect(isEmailReceptionIncomplete(config({ EMAIL_RECEPTION_SQS_QUEUE_URL: '' }))).toBe(true);
    // Production today: the deploy fills in environment and domain, the rest is empty.
    expect(
      isEmailReceptionIncomplete(
        config({
          EMAIL_RECEPTION_SQS_QUEUE_URL: '',
          EMAIL_RECEPTION_SNS_TOPIC_ARN: '',
          EMAIL_RECEPTION_RAW_BUCKET: '',
        }),
      ),
    ).toBe(false);
  });
});
