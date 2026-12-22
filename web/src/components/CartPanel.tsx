import { useState } from 'react';
import { api, rupees, type Cart, type Order } from '../api';
import { OrderCard } from './OrderCard';

export function CartPanel({ cart, setCart, orders, onReview, busy }: {
  cart: Cart | null; setCart: (c: Cart) => void; orders: Record<string, Order>; onReview: () => void; busy: boolean;
}) {
  const [open, setOpen] = useState(false); // phones only: the panel is a drawer
  const [error, setError] = useState('');
  const setQty = (id: string, quantity: number) => {
    setError('');
    api<Cart>(`/cart/items/${id}`, 'PATCH', { quantity }).then(setCart, (e) => setError(e.message));
  };
  const active = Object.values(orders).filter((o) => !['DELIVERED', 'CANCELLED'].includes(o.status)).sort((a, b) => b.placed_at.localeCompare(a.placed_at));
  const count = cart?.item_count ?? 0;

  return (
    <aside className={`side ${open ? 'open' : ''}`} aria-label="Cart and orders">
      <button className="side-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span>{count ? `${count} item${count > 1 ? 's' : ''} in cart` : 'Cart is empty'}{active.length ? `, ${active.length} order on the way` : ''}</span>
        <strong>{count ? rupees(cart!.total) : ''}</strong>
      </button>
      <div className="side-body">
        <h2>Your cart</h2>
        {!cart || cart.empty ? <p className="muted">Nothing here yet. Ask Genie for something tasty.</p> : (
          <>
            <p className="muted">{cart.restaurant!.name}{cart.eta_minutes ? `, about ${cart.eta_minutes} min` : ''}</p>
            <ul className="lines">
              {cart.items.map((i) => (
                <li key={i.dish_id}>
                  <span className="line-name">{i.veg_type && <i className={`dot ${i.veg_type}`} role="img" aria-label={i.veg_type} />}{i.name}</span>
                  <span className="qty">
                    <button aria-label={`One less ${i.name}`} disabled={busy} onClick={() => setQty(i.dish_id, i.quantity - 1)}>−</button>
                    <span>{i.quantity}</span>
                    <button aria-label={`One more ${i.name}`} disabled={busy || i.quantity >= 50} onClick={() => setQty(i.dish_id, i.quantity + 1)}>+</button>
                  </span>
                  <span className="num">{rupees(i.line_total)}</span>
                </li>
              ))}
            </ul>
            <p className="total"><span>Total</span><span className="num">{rupees(cart.total)}</span></p>
            {cart.problems.map((p) => <p key={p} className="error">{p}</p>)}
            <button className="btn" disabled={busy} onClick={() => { setOpen(false); onReview(); }}>Review order</button>
          </>
        )}
        {error && <p className="error" role="alert">{error}</p>}
        {active.length > 0 && <><h2>On the way</h2>{active.map((o) => <OrderCard key={o.order_id} order={o} />)}</>}
      </div>
    </aside>
  );
}
