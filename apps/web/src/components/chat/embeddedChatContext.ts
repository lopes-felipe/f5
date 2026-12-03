import { createContext } from "react";

/**
 * True inside a conversation embedded in another thread's right panel (a side
 * chat or a thread opened beside). Actions that would open a tab in the
 * embedded thread's own panel, which is never shown, hide themselves.
 */
export const EmbeddedChatContext = createContext(false);
