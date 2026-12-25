/**
 * Single rule for "does this environment receive email?" (SES → S3 → SNS → SQS).
 *
 * There is no on/off switch: reception exists when the whole link (queue,
 * topic, bucket, domain…) is configured and valid. Every mailbox that hands out
 * an address (`facturas-`, `pagos-`, `flujos-`, `bandeja-`) and the SQS consumer
 * ask here, so an address is never given out where nothing would arrive.
 */
export const APPROVED_EMAIL_RECEPTION_DOMAINS = {
  production: 'recepcion.vendix.online',
  staging: 'recepcion-stg.vendix.online',
} as const;

export interface EmailReceptionLink {
  environment: keyof typeof APPROVED_EMAIL_RECEPTION_DOMAINS;
  domain: string;
  region: string;
  topic: string;
  bucket: string;
  prefix: string;
  queue: string;
}

type ConfigReader = { get<T = string>(key: string, fallback?: T): T | undefined };

const REGION = 'us-east-1';
const PREFIX = 'raw/';

function read(config: ConfigReader, key: string, fallback = ''): string {
  const value = config.get<string>(`EMAIL_RECEPTION_${key}`, fallback);
  return typeof value === 'string' ? value : '';
}

/** The complete reception link, or `null` when any value is missing or invalid. Never throws. */
export function emailReceptionLink(config: ConfigReader): EmailReceptionLink | null {
  const environment = read(config, 'ENVIRONMENT', 'staging');
  if (environment !== 'production' && environment !== 'staging') return null;
  const approved = APPROVED_EMAIL_RECEPTION_DOMAINS[environment];
  const domain = read(config, 'DOMAIN', approved);
  const region = read(config, 'AWS_REGION', REGION);
  const topic = read(config, 'SNS_TOPIC_ARN');
  const bucket = read(config, 'RAW_BUCKET');
  const prefix = read(config, 'RAW_PREFIX', PREFIX);
  const queue = read(config, 'SQS_QUEUE_URL');
  if (domain !== approved || region !== REGION || prefix !== PREFIX) return null;
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) return null;
  const topicAccount = /^arn:aws:sns:us-east-1:(\d{12}):[a-zA-Z0-9_-]+$/.exec(topic)?.[1];
  const queueAccount = /^https:\/\/sqs\.us-east-1\.amazonaws\.com\/(\d{12})\/[a-zA-Z0-9_-]+$/.exec(queue)?.[1];
  // Queue and topic must live in the same AWS account.
  if (!topicAccount || topicAccount !== queueAccount) return null;
  return { environment, domain, region, topic, bucket, prefix, queue };
}

/**
 * Half-configured: some infrastructure value is set but the link is not valid.
 * Only queue, topic and bucket count, since the deploy always fills in the rest.
 */
export function isEmailReceptionIncomplete(config: ConfigReader): boolean {
  return (
    emailReceptionLink(config) === null &&
    ['SQS_QUEUE_URL', 'SNS_TOPIC_ARN', 'RAW_BUCKET'].some((key) => read(config, key) !== '')
  );
}
