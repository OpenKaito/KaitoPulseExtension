const HIDDEN_CATEGORIES: ReadonlySet<string> = new Set(['prediction']);

export function hiddenPlatforms(
  totals: readonly { platform: string; category?: string | null }[] | undefined,
): ReadonlySet<string> {
  return new Set(
    (totals ?? [])
      .filter((total) => total.category != null && HIDDEN_CATEGORIES.has(total.category))
      .map((total) => total.platform),
  );
}
