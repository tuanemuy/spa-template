type NavigatorLike = Readonly<{
  userAgentData?: Readonly<{ platform?: string }>;
  platform?: string;
}>;

/** Whether `mod` should mean ⌘ (macOS / iOS) rather than Ctrl. */
export function detectMac(
  nav: NavigatorLike | undefined = typeof navigator === "undefined"
    ? undefined
    : (navigator as NavigatorLike),
): boolean {
  if (nav === undefined) return false;
  const platform = nav.userAgentData?.platform ?? nav.platform ?? "";
  return /mac|iphone|ipad|ipod/i.test(platform);
}
