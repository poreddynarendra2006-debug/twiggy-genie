/** One readable line per tool call, with the raw input and output one click away. */
import { rupees } from '../api';

export interface ToolPart { toolCallId: string; name: string; state: string; input: any; output: any }

/** MCP tools arrive as "dynamic-tool" parts; unwrap them into something easy to render. */
export function asToolPart(p: any): ToolPart | null {
  if (p.type !== 'dynamic-tool' && !p.type.startsWith('tool-')) return null;
  return { toolCallId: p.toolCallId, name: p.type === 'dynamic-tool' ? p.toolName : p.type.slice(5), state: p.state, input: p.input ?? {}, output: p.output };
}
export const isDone = (t: ToolPart) => t.state === 'output-available' || t.state === 'output-error';
export const failed = (t: ToolPart) => t.state === 'output-error' || t.output?.isError === true;
export const dataOf = (t: ToolPart) => t.output?.structuredContent;

function errorOf(t: ToolPart): string {
  try { return JSON.parse(t.output.content[0].text).error.message; } catch { return 'This step did not work'; }
}

function describe(t: ToolPart): string {
  const i = t.input;
  const d = isDone(t) && !failed(t) ? dataOf(t) : null;
  switch (t.name) {
    case 'search_restaurants': {
      const f = [i.query && `“${i.query}”`, i.cuisine, i.diet, i.min_spice != null && 'spicy', i.max_spice != null && 'mild', i.max_price && `under ${rupees(i.max_price)}`,
        i.max_eta_minutes && `within ${i.max_eta_minutes} min`, i.min_rating && `rated ${i.min_rating}+`].filter(Boolean).join(', ');
      return `Searched restaurants${f ? `: ${f}` : ''}${d ? ` (${d.total_matches} found)` : ''}`;
    }
    case 'get_menu': return d ? `Read the menu of ${d.restaurant.name}` : 'Reading a menu';
    case 'add_to_cart': return d ? `Added to cart: ${d.items.find((x: any) => x.dish_id === i.dish_id)?.name ?? 'dish'} × ${i.quantity ?? 1}` : 'Adding to cart';
    case 'update_cart_item': return i.quantity === 0 ? 'Removed a dish from the cart' : `Changed quantity to ${i.quantity}`;
    case 'clear_cart': return 'Emptied the cart';
    case 'view_cart': return 'Checked the cart';
    case 'preview_order': return d ? `Prepared a preview: ${rupees(d.total)}` : 'Preparing a preview';
    case 'place_order': return d ? 'Placed the order' : 'Placing the order';
    case 'track_order': return d ? `Checked order ${d.order_id}` : 'Checking the order';
    case 'cancel_order': return d ? 'Cancelled the order' : 'Cancelling the order';
    case 'list_orders': return 'Looked at past orders';
    case 'get_profile': return 'Checked your profile and usuals';
    default: return t.name;
  }
}

export function ToolTrace({ part }: { part: ToolPart }) {
  const state = !isDone(part) ? 'running' : failed(part) ? 'failed' : 'ok';
  return (
    <details className={`tool ${state}`}>
      <summary><span className="tool-icon" aria-hidden="true">{state === 'ok' ? '✓' : state === 'failed' ? '!' : ''}</span>
        {state === 'failed' ? errorOf(part) : describe(part)}</summary>
      <p className="muted small">Tool: <code>{part.name}</code></p>
      <pre>{JSON.stringify(part.input, null, 2)}</pre>
      {part.output && <pre>{JSON.stringify(dataOf(part) ?? part.output, null, 2)}</pre>}
    </details>
  );
}
