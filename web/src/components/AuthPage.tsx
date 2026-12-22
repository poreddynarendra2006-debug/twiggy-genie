import { useState, type FormEvent } from 'react';
import { api, type Profile } from '../api';
import { Leaf } from '../App';
import { emptyProfile, ProfileFields, toPayload } from './ProfileFields';

export function AuthPage({ onDone }: { onDone: (u: Profile) => void }) {
  const [mode, setMode] = useState<'login' | 'signup'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [profile, setProfile] = useState(emptyProfile);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const signup = mode === 'signup';

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const body = signup ? { email, password, ...toPayload(profile) } : { email, password };
      onDone((await api<{ user: Profile }>(`/auth/${mode}`, 'POST', body)).user);
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };

  return (
    <main className="auth">
      <section className="auth-intro">
        <div className="brand"><Leaf /> Genie <small>by Twiggy</small></div>
        <h1>Tell Genie what you're craving.</h1>
        <p>It finds dishes that fit your diet, allergies and budget, and never orders until you say yes.</p>
      </section>
      <form className="card" onSubmit={submit}>
        <h2>{signup ? 'Create your account' : 'Log in'}</h2>
        <label>Email<input type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} /></label>
        <label>Password<input type="password" required minLength={signup ? 8 : 1} autoComplete={signup ? 'new-password' : 'current-password'} value={password} onChange={(e) => setPassword(e.target.value)} />
          {signup && <span className="hint">At least 8 characters</span>}</label>
        {signup && <ProfileFields value={profile} onChange={setProfile} />}
        {error && <p className="error" role="alert">{error}</p>}
        <button className="btn" disabled={busy}>{busy ? 'One moment…' : signup ? 'Create account' : 'Log in'}</button>
        <button type="button" className="link" onClick={() => { setMode(signup ? 'login' : 'signup'); setError(''); }}>
          {signup ? 'I already have an account' : 'New here? Create an account'}
        </button>
      </form>
    </main>
  );
}
