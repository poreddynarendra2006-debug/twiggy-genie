import { useChat } from '@ai-sdk/react';
import { DefaultChatTransport, type UIMessage } from 'ai';
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { rupees, type Order, type Preview, type Profile } from '../api';
import { OrderCard } from './OrderCard';
import { RichText } from './RichText';
import { asToolPart, dataOf, failed, isDone, ToolTrace } from './ToolTrace';

const IDEAS = ['Something spicy under ₹300 in 30 minutes', 'A light lunch, not too spicy', 'Biryani for two', 'What do I usually order?'];

export function Chat({ initial, user, orders, side }: {
  initial: UIMessage[]; user: Profile; orders: Record<string, Order>; side: (send: (text: string) => void, busy: boolean) => ReactNode;
}) {
  // Only the new text goes to the server: it keeps the history, so nobody can forge an earlier preview.
  const transport = useMemo(() => new DefaultChatTransport({
    api: '/api/chat',
    prepareSendMessagesRequest: ({ messages }) => ({ body: { text: messages.at(-1)!.parts.map((p) => (p.type === 'text' ? p.text : '')).join('') } }),
  }), []);
  const { messages, sendMessage, status, error } = useChat({ messages: initial, transport });
  const [input, setInput] = useState('');
  const busy = status === 'submitted' || status === 'streaming';
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const endRef = useRef<HTMLDivElement>(null);

  const send = (text: string) => { if (text.trim() && !busy) void sendMessage({ text: text.trim() }); };
  const submit = (e?: FormEvent) => { e?.preventDefault(); if (busy) return; send(input); setInput(''); };
  useEffect(() => { endRef.current?.scrollIntoView({ block: 'end' }); }, [messages, status]);

  const last = messages.at(-1);
  const waiting = busy && (last?.role === 'user' || !last?.parts.some((p) => p.type === 'text' && p.text));

  return (
    <div className="layout">
      <main className="chat">
        <div className="messages" aria-live="polite">
          {messages.length === 0 && (
            <div className="hello">
              <h1>Hi {user.name.split(' ')[0]}, what are you craving?</h1>
              <p className="muted">I already know you're in {user.city}{user.allergens.length ? ` and avoiding ${user.allergens.join(', ').replace(/_/g, ' ')}` : ''}. Just say what you feel like.</p>
              <div className="ideas">{IDEAS.map((t) => <button key={t} onClick={() => send(t)}>{t}</button>)}</div>
            </div>
          )}
          {messages.map((m) => <Message key={m.id} message={m} orders={orders} canConfirm={m === last && !busy} onYes={() => send('yes')} onChange={() => inputRef.current?.focus()} />)}
          {waiting && <p className="thinking"><span className="spinner" /> Genie is on it…</p>}
          {error && <p className="error" role="alert">{readable(error)}</p>}
          <div ref={endRef} />
        </div>
        <form className="composer" onSubmit={submit}>
          <textarea ref={inputRef} rows={1} maxLength={1000} aria-label="Message Genie" placeholder="What are you craving?" value={input} autoFocus
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); submit(); } }} />
          <button className="btn" disabled={busy || !input.trim()}>Send</button>
        </form>
      </main>
      {side(send, busy)}
    </div>
  );
}

/** Errors before streaming starts arrive as our JSON error body; later ones are already plain text. */
function readable(e: Error): string {
  try { return JSON.parse(e.message).error.message; } catch { return e.message || 'Something went wrong. Please try again.'; }
}

function Message({ message, orders, canConfirm, onYes, onChange }: {
  message: UIMessage; orders: Record<string, Order>; canConfirm: boolean; onYes: () => void; onChange: () => void;
}) {
  if (message.role === 'user') return <div className="msg user">{message.parts.map((p, i) => (p.type === 'text' ? <p key={i}>{p.text}</p> : null))}</div>;
  const tools = message.parts.map(asToolPart);
  const lastPreview = tools.findLastIndex((t) => t?.name === 'preview_order' && isDone(t) && !failed(t));
  return (
    <div className="msg genie">
      {message.parts.map((p, i) => {
        if (p.type === 'text') return <RichText key={i} text={p.text} />;
        const t = tools[i];
        if (!t) return null;
        const data = isDone(t) && !failed(t) ? dataOf(t) : null;
        return (
          <div key={t.toolCallId}>
            <ToolTrace part={t} />
            {data && i === lastPreview && <PreviewCard preview={data} active={canConfirm} onYes={onYes} onChange={onChange} />}
            {data && t.name === 'place_order' && <OrderCard order={orders[data.order_id] ?? data} />}
          </div>
        );
      })}
    </div>
  );
}

/** Shown by the app itself, so the user sees them even if the model forgets to mention them. */
const WARNINGS = { OVER_BUDGET: 'This is over your usual budget.', HIGH_VALUE: 'This is above ₹2,000, so Genie will ask you to confirm twice.' };

function PreviewCard({ preview, active, onYes, onChange }: { preview: Preview; active: boolean; onYes: () => void; onChange: () => void }) {
  return (
    <div className="preview">
      <p className="order-head"><strong>{preview.restaurant.name}</strong><span>about {preview.eta_minutes} min</span></p>
      <ul className="lines">{preview.items.map((i) => <li key={i.dish_id}><span className="line-name">{i.quantity} × {i.name}</span><span className="num">{rupees(i.line_total)}</span></li>)}</ul>
      <p className="total"><span>Total</span><span className="num">{rupees(preview.total)}</span></p>
      <p className="muted small">To {preview.delivery_address}</p>
      {preview.required_acknowledgements.map((a) => <p key={a} className="warn">{WARNINGS[a]}</p>)}
      {active && <div className="actions"><button className="btn" onClick={onYes}>Yes, place it</button><button className="btn quiet" onClick={onChange}>Change something</button></div>}
    </div>
  );
}
