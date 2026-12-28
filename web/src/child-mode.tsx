import { createContext, useContext, type ReactNode } from "react";

export interface ChildModeValue {
  child: boolean;
  catalogue: boolean;
  /** The phone app answers from its own storage: narrow like a child's account, but what was saved
   *  about a title is there to be read. */
  pocket?: boolean;
}

const ChildModeContext = createContext<ChildModeValue>({ child: false, catalogue: false });

export function ChildModeProvider({ child, catalogue, pocket = false, children }: ChildModeValue & { children: ReactNode }) {
  return <ChildModeContext.Provider value={{ child, catalogue, pocket }}>{children}</ChildModeContext.Provider>;
}

export function useChildMode(): ChildModeValue {
  return useContext(ChildModeContext);
}
