import type { Db } from '../db.ts';

export interface Conversation {
  history: { role: 'user' | 'assistant'; content: string }[];
  /** A preview waiting for the user's yes. */
  pending: { stage: 'confirm' | 'high_value'; total: number; confirmationId: string | null } | null;
  /** A substitute we proposed and will add only if the user says yes. */
  offer: { dishId: string; quantity: number } | null;
  /** The original request, while we wait for an answer to a clarifying question. */
  asked: string | null;
  maxTotal?: number;
  diet?: 'veg' | 'jain';
  lastDishId?: string;
  previewRequested?: boolean;
}

export const emptyConversation = (): Conversation => ({ history: [], pending: null, offer: null, asked: null });

export async function loadConversation(db: Db, userId: string): Promise<Conversation> {
  return (await db.getChatSession(userId)) ?? emptyConversation();
}

export async function saveConversation(db: Db, userId: string, state: Conversation) {
  state.history = state.history.slice(-20);
  await db.saveChatSession(userId, state);
}
