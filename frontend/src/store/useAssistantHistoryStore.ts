import { create } from 'zustand';
import type { ChatMessage, ContentPart } from '../lib/aiApi';

const MAX_PERSISTED_MESSAGES = 300;
const MAX_PERSISTED_CHARS = 450_000;

export interface AssistantHistoryState {
  history: ChatMessage[];
  setHistory: (history: ChatMessage[]) => void;
  clearHistory: () => void;
}

function contentLength(content: ChatMessage['content']): number {
  if (typeof content === 'string') return content.length;
  if (!Array.isArray(content)) return 0;
  return content.reduce((total, part) => total + (part.type === 'text' ? part.text.length : 0), 0);
}

function persistableContent(content: ChatMessage['content']): ChatMessage['content'] {
  if (!Array.isArray(content)) return content;
  const parts: ContentPart[] = [];
  for (const part of content) {
    if (part.type === 'text') parts.push({ type: 'text', text: part.text });
    else parts.push({ type: 'text', text: '[image attached]' });
  }
  return parts;
}

/** Keep restored AI memory useful without allowing image data to fill a snapshot. */
export function prepareAssistantHistory(history: ChatMessage[]): ChatMessage[] {
  const result: ChatMessage[] = [];
  let chars = 0;
  for (let i = history.length - 1; i >= 0 && result.length < MAX_PERSISTED_MESSAGES; i -= 1) {
    const message = history[i];
    const prepared: ChatMessage = {
      ...message,
      content: persistableContent(message.content),
      ...(message.tool_calls ? { tool_calls: message.tool_calls } : {}),
    };
    const cost = contentLength(prepared.content) + JSON.stringify(prepared.tool_calls ?? []).length;
    if (result.length > 0 && chars + cost > MAX_PERSISTED_CHARS) break;
    result.unshift(prepared);
    chars += cost;
  }
  return result;
}

export const useAssistantHistoryStore = create<AssistantHistoryState>((set) => ({
  history: [],
  setHistory: (history) => set({ history: [...history] }),
  clearHistory: () => set({ history: [] }),
}));

export function persistedAssistantHistory(): ChatMessage[] {
  return prepareAssistantHistory(useAssistantHistoryStore.getState().history);
}
