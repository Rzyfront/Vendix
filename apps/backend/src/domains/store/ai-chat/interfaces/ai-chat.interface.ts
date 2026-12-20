export interface ConversationWithMessages {
  id: number;
  store_id: number;
  organization_id: number;
  user_id: number;
  title: string | null;
  summary: string | null;
  /** Id of the last `ai_messages` row covered by `summary` (T22). */
  summary_through_message_id: number | null;
  app_key: string | null;
  status: string;
  metadata: any;
  created_at: Date;
  updated_at: Date;
  messages: Array<{
    id: number;
    role: string;
    content: string;
    tool_calls: any;
    tokens_used: number;
    cost_usd: any;
    metadata: any;
    created_at: Date;
  }>;
  /**
   * QUI-1295: present when a recently decided write batch in a Vex thread has
   * no subsequent Vex reply yet (e.g. reload right after approving/cancelling).
   * Derived on read; never persisted on `ai_conversations`.
   */
  pending_batch_continuation?: {
    batch_id: string;
    continuation: 'approved' | 'rejected';
    /** Another turn still holds the batch: the client waits and asks again. */
    in_flight?: boolean;
  } | null;
}

export interface PaginatedConversations {
  data: any[];
  meta: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  };
}
