import type { CampaignRoom } from './campaign-room';

export interface Env {
  CAMPAIGN_ROOM: DurableObjectNamespace<CampaignRoom>;
  ASSETS?: Fetcher;
  ENVIRONMENT: string;
  /** Públicos (podem ir ao navegador) */
  SUPABASE_URL: string;
  SUPABASE_PUBLISHABLE_KEY: string;
  /** Segredos (wrangler secret put / dashboard) — nunca enviados ao cliente */
  SUPABASE_SECRET_KEY: string;
  SUPABASE_JWT_SECRET?: string;
  TICKET_SECRET?: string;
  CHECKPOINT_EVERY?: string;
}
