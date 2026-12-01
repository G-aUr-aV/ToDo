// Views an app shortcut or link may open with ?view=.
const linkable = ["today", "tasks", "upcoming", "done"] as const;
export function linkedView(url: string, base = location.origin) {
  const value = new URL(url, base).searchParams.get("view");
  return linkable.find((view) => view === value) ?? null;
}
