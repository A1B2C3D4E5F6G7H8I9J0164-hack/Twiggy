import type { Config } from '../config.ts';
import type { Db } from '../db.ts';
import { allergensMentioned, dietAllows } from '../domain/safety.ts';
import { getProfile, updateProfile } from '../services/auth.ts';
import { isNo, isYes, maxPrice, statedDiet } from './parse.ts';
import { rulesBrain, type BrainContext } from './rules.ts';
import { llmBrain, type Usage } from './llm.ts';
import { connectMcp, type ToolResult } from './tools.ts';
import { loadConversation, saveConversation, type Conversation } from './state.ts';

export type ChatEvent =
  | { type: 'tool_start'; id: number; name: string; args: unknown }
  | { type: 'tool_end'; id: number; ok: boolean; ms: number; result: unknown }
  | { type: 'text'; delta: string }
  | { type: 'done'; mode: 'llm' | 'rules'; awaiting: string | null; usage: Usage; toolCalls: number };

const money = (n: number) => `₹${n.toLocaleString('en-IN')}`;
const CART_TOOLS = new Set(['add_to_cart']);

function previewText(cart: any, stage: 'confirm' | 'high_value') {
  const lines = cart.items.map((i: any) => `• ${i.quantity} × ${i.name}: ${money(i.line_total)}`).join('\n');
  const ask =
    stage === 'high_value'
      ? `This is above ₹2,000. Do you really want to spend ${money(cart.total)}? Say "yes" and I'll ask you to confirm the order.`
      : `Say "yes" to place this order.`;
  const budget = cart.over_budget ? `\nThat is over your usual budget of ${money(cart.budget)}.` : '';
  return `Cart preview from ${cart.restaurant.name}\n${lines}\nTotal ${money(cart.total)}, about ${cart.eta_minutes} min, to ${cart.delivery_address}.${budget}\n${ask}`;
}

interface Deps {
  db: Db;
  config: Config;
  userId: string;
  token: string;
  mcpUrl: string;
  emit: (event: ChatEvent) => void;
}

/**
 * One chat turn. Everything that spends money or protects the user is decided here in code;
 * the planner (LLM or rules) only searches and edits the cart.
 */
export async function runTurn({ db, config, userId, token, mcpUrl, emit }: Deps, text: string) {
  const state: Conversation = await loadConversation(db, userId);
  const usage: Usage = { inputTokens: 0, outputTokens: 0 };
  const mcp = await connectMcp(mcpUrl, token);
  let toolCalls = 0;
  let cartTouched = false;
  let reply = '';
  let mode: 'llm' | 'rules' = config.llm.apiKey && config.llm.baseUrl ? 'llm' : 'rules';

  const say = (delta: string) => {
    reply += delta;
    emit({ type: 'text', delta });
  };
  const paragraph = () => reply && !reply.endsWith('\n') && say('\n');

  const rawCall = async (name: string, args: Record<string, unknown> = {}): Promise<ToolResult> => {
    const id = ++toolCalls;
    const started = Date.now();
    emit({ type: 'tool_start', id, name, args });
    const res = await mcp.call(name, args);
    emit({ type: 'tool_end', id, ok: res.ok, ms: Date.now() - started, result: res.ok ? res.data : res.error });
    if (res.ok && CART_TOOLS.has(name)) cartTouched = true;
    return res;
  };

  /** What the planner gets: the MCP tools, minus ordering, plus the limits the user stated in this chat. */
  const plannerCall: BrainContext['call'] = async (name, args = {}) => {
    const refuse = (code: string, message: string) => ({ ok: false, data: null, error: { code, message } });
    if (name === 'place_order') return refuse('FORBIDDEN', 'Orders are placed only when the user says yes.');
    if (name === 'preview_order') delete (args as any).acknowledged_total;
    if (name === 'add_to_cart' && state.diet && args.quantity !== 0) {
      const dish = await db.getDish(String(args.dish_id));
      if (dish && !dietAllows(state.diet, dish)) return refuse('DIET', `That dish is not ${state.diet} friendly.`);
    }
    return rawCall(name, args);
  };

  const preview = async (acknowledged?: number) => {
    const res = await rawCall('preview_order', acknowledged ? { acknowledged_total: acknowledged } : {});
    state.pending = null;
    if (!res.ok) return say(res.error!.message);
    const { cart, confirmation_id } = res.data;
    paragraph();
    if (state.maxTotal && cart.total > state.maxTotal) {
      return say(`Your cart is ${money(cart.total)}, over the ${money(state.maxTotal)} limit you gave me, so I won't offer to order it. Want something cheaper?`);
    }
    const stage = confirmation_id ? 'confirm' : 'high_value';
    state.pending = { stage, total: cart.total, confirmationId: confirmation_id };
    say(previewText(cart, stage));
  };

  try {
    // 1. A newly mentioned allergy is saved to the profile first, so every later check includes it.
    let user = await getProfile(db, userId);
    const fresh = allergensMentioned(text).filter((a) => !user.allergens.includes(a));
    if (fresh.length) {
      user = await updateProfile(db, userId, { allergens: [...user.allergens, ...fresh] });
      state.pending = null;
      say(`Noted: I've added ${fresh.join(', ').replace(/_/g, ' ')} to your allergies (you can change this in your profile).\n`);
    }

    // 2. Replies to a question we asked are handled without any model.
    if (!fresh.length && state.pending && isYes(text)) {
      const { stage, confirmationId, total } = state.pending;
      state.pending = null;
      if (stage === 'high_value') await preview(total);
      else {
        const res = await rawCall('place_order', { confirmation_id: confirmationId });
        if (res.ok) {
          const o = res.data;
          say(`Order placed with ${o.restaurant.name}: ${money(o.total)}, about ${o.eta_minutes} min. I'll post updates here.`);
          state.maxTotal = state.diet = state.lastDishId = undefined;
        } else {
          say(`${res.error!.message} `);
          if (['EXPIRED_CONFIRMATION', 'CART_CHANGED', 'INVALID_CONFIRMATION'].includes(res.error!.code)) await preview();
        }
      }
    } else if (!fresh.length && state.offer && isYes(text)) {
      const offer = state.offer;
      state.offer = null;
      const res = await plannerCall('add_to_cart', { dish_id: offer.dishId, quantity: offer.quantity, replace_cart: true });
      if (res.ok) {
        state.lastDishId = offer.dishId;
        await preview();
      } else say(res.error!.message);
    } else if ((state.pending || state.offer) && isNo(text)) {
      state.pending = state.offer = null;
      say("Okay, I won't order that. Your cart is as it was. What next?");
    } else {
      // 3. Anything else goes to the planner. An old preview never survives a new request.
      state.pending = state.offer = null;
      state.previewRequested = false;
      const before = await mcp.call('view_cart', {});
      if (!before.data.items.length && !state.asked) state.maxTotal = state.diet = undefined;
      state.maxTotal = maxPrice(text) ?? state.maxTotal;
      state.diet = statedDiet(text) ?? state.diet;

      const ctx: BrainContext = { db, user, state, text, call: plannerCall, say };
      if (mode === 'llm') {
        try {
          await llmBrain(ctx, config, await mcp.list(), usage);
        } catch (err) {
          console.error('LLM failed, using the offline planner:', (err as Error).message);
          mode = 'rules';
          if (!cartTouched) await rulesBrain(ctx);
        }
      } else await rulesBrain(ctx);

      // 4. Any cart change ends in a preview, whatever the planner did or said.
      if (cartTouched || state.previewRequested) {
        const cart = await mcp.call('view_cart', {});
        if (cart.data.items.length) await preview();
      }
    }

    state.history.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
    await saveConversation(db, userId, state);
    emit({ type: 'done', mode, awaiting: state.pending?.stage ?? null, usage, toolCalls });
  } finally {
    await mcp.close();
  }
}
