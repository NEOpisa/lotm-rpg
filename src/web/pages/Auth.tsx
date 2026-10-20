import { useState, type FormEvent } from 'react';
import { getSupabase } from '../api';

export function AuthPage() {
  const [mode, setMode] = useState<'in' | 'up'>('in');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    const sb = await getSupabase();
    const r =
      mode === 'in'
        ? await sb.auth.signInWithPassword({ email, password })
        : await sb.auth.signUp({ email, password, options: { data: { display_name: name }, emailRedirectTo: location.origin } });
    setBusy(false);
    if (r.error) setMsg(r.error.message);
    else if (mode === 'up' && !r.data.session) setMsg('Conta criada. Confirme pelo link enviado ao seu e-mail.');
  }

  return (
    <main className="center">
      <form className="card auth" onSubmit={submit}>
        <h1>Mesa LOTM</h1>
        <p className="muted">Lord of the Mysteries — mesa presencial</p>
        {mode === 'up' && <input placeholder="Nome de exibição" value={name} onChange={(e) => setName(e.target.value)} required />}
        <input type="email" placeholder="E-mail" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
        <input type="password" placeholder="Senha" autoComplete={mode === 'in' ? 'current-password' : 'new-password'} value={password} onChange={(e) => setPassword(e.target.value)} required minLength={8} />
        <button disabled={busy}>{mode === 'in' ? 'Entrar' : 'Criar conta'}</button>
        <button type="button" className="link" onClick={() => setMode(mode === 'in' ? 'up' : 'in')}>
          {mode === 'in' ? 'Não tem conta? Cadastre-se' : 'Já tem conta? Entrar'}
        </button>
        {msg && <p className="notice">{msg}</p>}
      </form>
    </main>
  );
}
