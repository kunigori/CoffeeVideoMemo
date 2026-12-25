import { createContext, useContext, useReducer, useRef } from 'react';
type Edits = Map<string, unknown>;
export type LibraryMemory = Map<string, Edits>;
export const LibraryMemoryContext = createContext<LibraryMemory | null>(null);

// In-memory only. Untouched fields always follow the latest saved session.
export function useSessionDraft(id: string) {
  const shared = useContext(LibraryMemoryContext);
  const local = useRef<LibraryMemory>(new Map());
  const memory = shared ?? local.current;
  const edits = memory.get(id) ?? new Map<string, unknown>();
  if (!memory.has(id)) memory.set(id, edits);
  return edits;
}
export function useDraftField<T>(
  edits: Edits,
  key: string,
  saved: T,
): [T, React.Dispatch<React.SetStateAction<T>>] {
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  const get = () => (edits.has(key) ? (edits.get(key) as T) : saved);
  return [
    get(),
    next => {
      const value =
        typeof next === 'function' ? (next as (previous: T) => T)(get()) : next;
      if (Object.is(value, saved)) edits.delete(key);
      else edits.set(key, value);
      refresh();
    },
  ];
}

// Each sheet can discard its own edits without touching playback or another draft.
export function draftGroup(session: Edits, section: string): Edits {
  const existing = session.get(section);
  if (existing instanceof Map) return existing;
  const fields: Edits = new Map();
  session.set(section, fields);
  return fields;
}
