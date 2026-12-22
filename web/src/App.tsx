import type { UIMessage } from 'ai';
import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, type Cart, type Order, type Profile } from './api';
import { AuthPage } from './components/AuthPage';
import { CartPanel } from './components/CartPanel';
import { Chat } from './components/Chat';
import { ProfileDialog } from './components/ProfileDialog';

export function App() {
  const [user, setUser] = useState<Profile | null | undefined>(undefined); // undefined = still checking
  const [offline, setOffline] = useState(false);

  const check = useCallback(() => {
    setOffline(false);
    api<{ user: Profile }>('/me').then((r) => setUser(r.user), (e) => (e instanceof ApiError && e.status === 401 ? setUser(null) : setOffline(true)));
  }, []);
  useEffect(check, [check]);

  if (offline) return <div className="splash"><p>Can't reach Twiggy right now.</p><button className="btn" onClick={check}>Try again</button></div>;
  if (user === undefined) return <div className="splash"><span className="spinner" /><p>Waking Genie up…</p></div>;
  if (user === null) return <AuthPage onDone={setUser} />;
  return <Home user={user} setUser={setUser} />;
}

function Home({ user, setUser }: { user: Profile; setUser: (u: Profile | null) => void }) {
  const [cart, setCart] = useState<Cart | null>(null);
  const [orders, setOrders] = useState<Record<string, Order>>({});
  const [history, setHistory] = useState<UIMessage[] | null>(null);
  const [chatKey, setChatKey] = useState(0);
  const [showProfile, setShowProfile] = useState(false);

  const refresh = useCallback(() => {
    api<Cart>('/cart').then(setCart, () => {});
    api<{ orders: Order[] }>('/orders').then((r) => setOrders(Object.fromEntries(r.orders.map((o) => [o.order_id, o]))), () => {});
  }, []);

  useEffect(() => {
    api<{ messages: UIMessage[] }>('/chat').then((r) => setHistory(r.messages), () => setHistory([]));
  }, []);

  // Live cart and order updates. `open` also fires after a reconnect, so nothing is missed.
  useEffect(() => {
    const es = new EventSource('/api/events');
    es.addEventListener('open', refresh);
    es.addEventListener('cart', (e) => setCart(JSON.parse(e.data).cart));
    es.addEventListener('order', (e) => {
      const { order } = JSON.parse(e.data) as { order: Order };
      setOrders((all) => ({ ...all, [order.order_id]: order }));
    });
    refresh();
    return () => es.close();
  }, [refresh]);

  const newChat = async () => {
    await api('/chat', 'DELETE').catch(() => {});
    setHistory([]);
    setChatKey((k) => k + 1);
  };
  const logout = async () => {
    await api('/auth/logout', 'POST').catch(() => {});
    setUser(null);
  };

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand"><Leaf /> Genie <small>by Twiggy</small></div>
        <nav>
          <button className="link" onClick={newChat}>New chat</button>
          <button className="link" onClick={() => setShowProfile(true)}>{user.name.split(' ')[0]}'s profile</button>
          <button className="link" onClick={logout}>Log out</button>
        </nav>
      </header>
      {history === null
        ? <div className="splash"><span className="spinner" /></div>
        : <Chat key={chatKey} initial={history} user={user} orders={orders} side={(send, busy) => <CartPanel cart={cart} setCart={setCart} orders={orders} onReview={() => send('Preview my order')} busy={busy} />} />}
      {showProfile && <ProfileDialog user={user} onClose={() => setShowProfile(false)} onSaved={(u) => { setUser(u); refresh(); }} />}
    </div>
  );
}

export const Leaf = () => (
  <svg className="leaf" viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="9" /><path d="M16 25V13m0 5c-5 0-7-3-7-7 5 0 7 3 7 7Zm0-3c0-4 2-7 7-7 0 4-2 7-7 7Z" /></svg>
);
