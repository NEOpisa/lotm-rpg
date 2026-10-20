import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Session } from '@supabase/supabase-js';
import { getSupabase } from './api';
import { AuthPage } from './pages/Auth';
import { CampaignsPage } from './pages/Campaigns';
import { RoomPage } from './pages/Room';
import './styles.css';

function useRoute() {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const on = () => setHash(location.hash);
    addEventListener('hashchange', on);
    return () => removeEventListener('hashchange', on);
  }, []);
  const m = /^#\/c\/([0-9a-f-]{36})$/.exec(hash);
  return m ? { page: 'room' as const, campaignId: m[1]! } : { page: 'home' as const };
}

function App() {
  const [session, setSession] = useState<Session | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const route = useRoute();

  useEffect(() => {
    let unsub = () => {};
    getSupabase()
      .then(async (sb) => {
        setSession((await sb.auth.getSession()).data.session);
        unsub = sb.auth.onAuthStateChange((_e, s) => setSession(s)).data.subscription.unsubscribe;
      })
      .catch((e) => setError(String(e.message ?? e)));
    return () => unsub();
  }, []);

  if (error) return <main className="center"><p className="error">{error}</p></main>;
  if (session === undefined) return <main className="center"><p>Carregando…</p></main>;
  if (!session) return <AuthPage />;
  if (route.page === 'room') return <RoomPage campaignId={route.campaignId} session={session} />;
  return <CampaignsPage session={session} />;
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
