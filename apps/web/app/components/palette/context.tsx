import {
  createContext,
  type ReactNode,
  useContext,
  useMemo,
  useState,
} from "react";

export type PaletteControls = Readonly<{
  isOpen: boolean;
  open: () => void;
  close: () => void;
  toggle: () => void;
}>;

const PaletteContext = createContext<PaletteControls | null>(null);

/** Open / closed state of the command palette, shared with its triggers. */
export function PaletteProvider({ children }: { children: ReactNode }) {
  const [isOpen, setOpen] = useState(false);
  const controls = useMemo<PaletteControls>(
    () => ({
      isOpen,
      open: () => setOpen(true),
      close: () => setOpen(false),
      toggle: () => setOpen((v) => !v),
    }),
    [isOpen],
  );
  return (
    <PaletteContext.Provider value={controls}>
      {children}
    </PaletteContext.Provider>
  );
}

export function usePalette(): PaletteControls {
  const controls = useContext(PaletteContext);
  if (controls === null) {
    throw new Error("usePalette() called outside <PaletteProvider>");
  }
  return controls;
}
