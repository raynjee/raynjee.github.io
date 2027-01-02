// Reuse one DeepSeek chat for up to 10 chapters, then delete it.
// RaynETS sends the chat id with each request and asks the local helper to
// delete it when a new chat starts or the translation finishes. The helper
// deletes only chats that RaynETS requests created.

import { DEEPSEEK_HELPER_URL } from "./deepseek-helper";

export const DEEPSEEK_CHAPTERS_PER_CHAT = 10;
const STORAGE_KEY = "raynets:deepseek-chat:v1";

export interface DeepSeekChatHandle {
  /** Conversation id to send with the next request, or null for a new chat. */
  readonly conversationId: string | null;
  /** Save the conversation id that the helper returned. */
  remember(conversationId: unknown): void;
  /** The old chat was rejected or is too long: delete it and start fresh. */
  reject(): Promise<void>;
}

interface StoredChat {
  token: string;
  conversationId: string;
  bookId: string;
  chapterIds: string[];
  updatedAt: number;
}

function storage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

function readStored(): StoredChat | null {
  const store = storage();
  if (!store) return null;
  try {
    const raw = store.getItem(STORAGE_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw) as Partial<StoredChat> | null;
    if (!data || typeof data.token !== "string" || typeof data.bookId !== "string") {
      return null;
    }
    const chapterIds = Array.isArray(data.chapterIds)
      ? data.chapterIds.filter((id): id is string => typeof id === "string")
      : [];
    return {
      token: data.token,
      conversationId: typeof data.conversationId === "string" ? data.conversationId : "",
      bookId: data.bookId,
      chapterIds,
      updatedAt: typeof data.updatedAt === "number" ? data.updatedAt : 0,
    };
  } catch {
    return null;
  }
}

function writeStored(state: StoredChat | null): void {
  const store = storage();
  if (!store) return;
  try {
    if (state) store.setItem(STORAGE_KEY, JSON.stringify(state));
    else store.removeItem(STORAGE_KEY);
  } catch {
    // Storage can be full or turned off. The handle below still reuses the
    // chat for this chapter.
  }
}

function newToken(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }
}

/** Ask the helper to delete one chat. Delete failures are ignored. */
async function deleteDeepSeekChat(conversationId: string): Promise<boolean> {
  if (!conversationId) return false;
  try {
    const res = await fetch(`${DEEPSEEK_HELPER_URL}/raynets/chat/delete`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-RaynETS-Chat": "delete",
      },
      body: JSON.stringify({ conversation_id: conversationId }),
      cache: "no-store",
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return false;
    const data = (await res.json().catch(() => null)) as { deleted?: unknown } | null;
    return data?.deleted === true;
  } catch {
    return false;
  }
}

/**
 * Pick the chat for one chapter translation. Reuse the current chat when it
 * has fewer than 10 chapters, or when this chapter already used it. Otherwise
 * delete the old chat and start a new one.
 */
export async function beginDeepSeekChapter(
  bookId: string,
  chapterId: string,
): Promise<DeepSeekChatHandle> {
  let stored = readStored();
  let oldConversationId = "";

  if (!stored || !stored.conversationId) {
    stored = {
      token: newToken(),
      conversationId: "",
      bookId,
      chapterIds: [chapterId],
      updatedAt: Date.now(),
    };
    writeStored(stored);
  } else if (
    stored.bookId === bookId &&
    (stored.chapterIds.includes(chapterId) ||
      stored.chapterIds.length < DEEPSEEK_CHAPTERS_PER_CHAT)
  ) {
    if (!stored.chapterIds.includes(chapterId)) {
      stored.chapterIds.push(chapterId);
      stored.updatedAt = Date.now();
      writeStored(stored);
    }
  } else {
    oldConversationId = stored.conversationId;
    stored = {
      token: newToken(),
      conversationId: "",
      bookId,
      chapterIds: [chapterId],
      updatedAt: Date.now(),
    };
    writeStored(stored);
  }

  if (oldConversationId) {
    await deleteDeepSeekChat(oldConversationId);
  }

  const bound = stored;
  let conversationId = bound.conversationId || null;

  return {
    get conversationId() {
      return conversationId;
    },
    remember(id: unknown) {
      if (typeof id !== "string" || !id || id === conversationId) return;
      conversationId = id;
      const current = readStored();
      if (current && current.token === bound.token) {
        current.conversationId = id;
        current.updatedAt = Date.now();
        writeStored(current);
      }
    },
    async reject() {
      const old = conversationId;
      conversationId = null;
      const current = readStored();
      if (current && current.token === bound.token) {
        if (current.conversationId === old) {
          current.conversationId = "";
          current.updatedAt = Date.now();
          writeStored(current);
        }
      }
      if (old) await deleteDeepSeekChat(old);
    },
  };
}

/** Delete the reusable chat when the whole translation finishes. */
export async function finishDeepSeekChat(bookId?: string): Promise<void> {
  const stored = readStored();
  if (!stored) return;
  if (bookId && stored.bookId !== bookId) return;
  writeStored(null);
  if (stored.conversationId) {
    await deleteDeepSeekChat(stored.conversationId);
  }
}
