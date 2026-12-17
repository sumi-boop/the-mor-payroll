/** Stripe SDK のうち、このアプリが使う部分だけの型(試験では差し替える。本番は createStripe が SDK を返す) */
export interface StripeLike {
  checkout: {
    sessions: {
      create(params: Record<string, unknown>, options?: { idempotencyKey?: string }): Promise<{ id: string; url: string | null }>;
      expire(id: string): Promise<unknown>;
    };
  };
  billingPortal: { sessions: { create(params: Record<string, unknown>): Promise<{ url: string }> } };
  charges: { retrieve(id: string): Promise<{ customer: string | { id: string } | null }> };
}
