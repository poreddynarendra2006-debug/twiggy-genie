import { rupees, type Order } from '../api';

const STEPS = [['PLACED', 'Placed'], ['ACCEPTED', 'Accepted'], ['PREPARING', 'Preparing'], ['OUT_FOR_DELIVERY', 'On the way'], ['DELIVERED', 'Delivered']] as const;

export function OrderCard({ order }: { order: Order }) {
  const at = STEPS.findIndex(([s]) => s === order.status);
  const cancelled = order.status === 'CANCELLED';
  return (
    <div className="order">
      <p className="order-head"><strong>{order.restaurant.name}</strong><span className="num">{rupees(order.total)}</span></p>
      <p className="muted">{order.items.map((i) => `${i.quantity} × ${i.name}`).join(', ')}</p>
      {cancelled ? <p className="error">Cancelled</p> : (
        <>
          <div className="steps" aria-hidden="true">{STEPS.map(([s], i) => <span key={s} className={i <= at ? 'on' : ''} />)}</div>
          <p className="order-status" role="status">{STEPS[at]?.[1] ?? order.status}</p>
        </>
      )}
      <p className="muted small">{order.order_id}</p>
    </div>
  );
}
