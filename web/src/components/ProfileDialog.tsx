import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, type Profile } from '../api';
import { ProfileFields, toPayload } from './ProfileFields';

export function ProfileDialog({ user, onClose, onSaved }: { user: Profile; onClose: () => void; onSaved: (u: Profile) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [form, setForm] = useState({ name: user.name, city: user.city, address_line: user.delivery_address, diet: user.diet, allergens: user.allergens, budget: String(user.budget) });
  const [error, setError] = useState('');
  const [mcp, setMcp] = useState<{ token: string; mcp_url: string } | null>(null);
  useEffect(() => { if (!ref.current?.open) ref.current?.showModal(); }, []);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    try {
      // A new city with the old city's address would be wrong, so fall back to the city default.
      const moved = form.city !== user.city && form.address_line === user.delivery_address;
      onSaved((await api<{ user: Profile }>('/me/profile', 'PUT', toPayload({ ...form, address_line: moved ? '' : form.address_line }))).user);
      onClose();
    } catch (err) {
      setError((err as Error).message);
    }
  };
  const createToken = () => api<{ token: string; mcp_url: string }>('/me/mcp-token', 'POST', {}).then(setMcp, (e) => setError(e.message));

  return (
    <dialog ref={ref} onClose={onClose} aria-labelledby="profile-title">
      <form onSubmit={save}>
        <h2 id="profile-title">Your profile</h2>
        <ProfileFields value={form} onChange={setForm} />
        {error && <p className="error" role="alert">{error}</p>}
        <div className="actions"><button className="btn">Save</button><button type="button" className="btn quiet" onClick={onClose}>Close</button></div>
      </form>
      <section className="connect">
        <h3>Use Twiggy from another assistant</h3>
        <p>Connect Claude, Cursor or any MCP client with a personal token. It can order as you, so keep it private.</p>
        {mcp ? (
          <>
            <label>Server URL<input readOnly value={mcp.mcp_url} onFocus={(e) => e.target.select()} /></label>
            <label>Bearer token (shown once)<input readOnly value={mcp.token} onFocus={(e) => e.target.select()} /></label>
          </>
        ) : <button type="button" className="btn quiet" onClick={createToken}>Create a token</button>}
      </section>
    </dialog>
  );
}
