import { useEffect, useState, type FormEvent } from 'react';
import type { Session } from '@supabase/supabase-js';
import { getSupabase } from '../api';

interface CampaignRow {
  id: string;
  name: string;
  owner_id: string;
  invite_code: string;
}

export function CampaignsPage({ session }: { session: Session }) {
  const [rows, setRows] = useState<CampaignRow[]>([]);
  const [name, setName] = useState('');
  const [code, setCode] = useState('');
  const [msg, setMsg] = useState<string | null>(null);

  async function load() {
    const sb = await getSupabase();
    // Leitura direta protegida por RLS: só aparecem campanhas das quais o usuário participa.
    const { data, error } = await sb.from('campaigns').select('id, name, owner_id, invite_code').order('created_at', { ascending: false });
    if (error) setMsg(error.message);
    else setRows(data ?? []);
  }
  useEffect(() => void load(), []);

  async function create(e: FormEvent) {
    e.preventDefault();
    const sb = await getSupabase();
    const { data, error } = await sb.from('campaigns').insert({ name, owner_id: session.user.id }).select('id').single();
    if (error) return setMsg(error.message);
    location.hash = `#/c/${data.id}`;
  }

  async function join(e: FormEvent) {
    e.preventDefault();
    const sb = await getSupabase();
    const { data, error } = await sb.rpc('join_campaign', { p_invite_code: code.trim() });
    if (error) return setMsg(error.message === 'invalid_invite' ? 'Código inválido' : error.message);
    location.hash = `#/c/${data}`;
  }

  return (
    <main className="page">
      <header className="bar">
        <h1>Campanhas</h1>
        <button className="ghost" onClick={async () => (await getSupabase()).auth.signOut()}>Sair</button>
      </header>
      {msg && <p className="error">{msg}</p>}
      <ul className="list">
        {rows.map((c) => (
          <li key={c.id}>
            <a href={`#/c/${c.id}`}>{c.name}</a>
            <span className="muted">{c.owner_id === session.user.id ? 'mestre' : 'jogador'}</span>
          </li>
        ))}
        {rows.length === 0 && <li className="muted">Nenhuma campanha ainda.</li>}
      </ul>
      <div className="grid2">
        <form className="card" onSubmit={create}>
          <h2>Nova campanha</h2>
          <input placeholder="Nome (ex.: Tingen, 1349)" value={name} onChange={(e) => setName(e.target.value)} required maxLength={120} />
          <button>Criar (você será o mestre)</button>
        </form>
        <form className="card" onSubmit={join}>
          <h2>Entrar com convite</h2>
          <input placeholder="Código de convite" value={code} onChange={(e) => setCode(e.target.value)} required />
          <button>Entrar</button>
        </form>
      </div>
    </main>
  );
}
