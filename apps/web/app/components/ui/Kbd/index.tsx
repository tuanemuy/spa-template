import { useCommandRegistry } from "@/commands/context";
import { describeChord } from "@/commands/format";

type KbdProps = {
  /** A chord spec such as `"g h"` or `"mod+k"`. */
  chord: string;
  className?: string;
};

/**
 * Renders a chord as one `<kbd>` per key press, in the platform's
 * notation (⌘K on macOS, Ctrl+K elsewhere).
 */
export function Kbd({ chord, className = "" }: KbdProps) {
  const { isMac } = useCommandRegistry();
  const steps = describeChord(chord, isMac);
  return (
    <span
      className={`inline-flex items-center gap-1 ${className}`}
      aria-label={steps.join(" ")}
    >
      {steps.map((step, index) => (
        <kbd
          // biome-ignore lint/suspicious/noArrayIndexKey: steps of a chord are positional
          key={index}
          className="rounded border border-neutral-300 bg-neutral-50 px-1.5 py-0.5 font-body text-xs text-neutral-600"
        >
          {step}
        </kbd>
      ))}
    </span>
  );
}
