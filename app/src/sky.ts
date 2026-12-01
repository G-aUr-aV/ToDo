// The Daylight backdrop follows the hour in the workspace timezone.
// Each frame is [hour, [sky-a, sky-b, sky-c, sky-d, sky-e, sun, sun-2, sun-ink]].
type Frame = [number, string[]];
const frames: Record<"light" | "dark", Frame[]> = {
  light: [
    [0, ["#c9c2f2", "#a8b6ee", "#e4dcf6", "#e9e6f7", "#f3f1fb", "#9d8cff", "#6f7cff", "#5a4fd6"]],
    [6, ["#ffcdb5", "#f6b3c9", "#cbd6ff", "#fbeee8", "#f6f2f8", "#ff9a76", "#ff6f91", "#c2462a"]],
    [9, ["#ffe4a8", "#b9e0ff", "#dce8ff", "#f5f8fc", "#eef3fb", "#ffb347", "#ff8a3d", "#a95a00"]],
    [13, ["#cfe9ff", "#a6d1ff", "#e8f3ff", "#f6f9fd", "#eef4fb", "#4aa8ff", "#7d8cff", "#2366c9"]],
    [17.5, ["#ffc785", "#ffad9c", "#ffe1c0", "#fff4e8", "#fbefe6", "#ff9d3d", "#ff6a52", "#b04a14"]],
    [19.5, ["#f3a3c0", "#b4a3ff", "#ffcdae", "#f2e8f7", "#ece6f6", "#ff7aa8", "#9c7cff", "#a8336e"]],
    [22, ["#c9c2f2", "#a8b6ee", "#e4dcf6", "#e9e6f7", "#f3f1fb", "#9d8cff", "#6f7cff", "#5a4fd6"]],
    [24, ["#c9c2f2", "#a8b6ee", "#e4dcf6", "#e9e6f7", "#f3f1fb", "#9d8cff", "#6f7cff", "#5a4fd6"]],
  ],
  dark: [
    [0, ["#2b2366", "#13305a", "#3b1f47", "#0b0d1b", "#0a0b14", "#a89bff", "#6f7cff", "#b9b0ff"]],
    [6, ["#5b2e3f", "#3a2552", "#26325e", "#151325", "#0e0e18", "#ff9a76", "#ff6f91", "#ffb59c"]],
    [9, ["#4f3c1f", "#173d63", "#1d2a4d", "#0f1422", "#0b0e18", "#ffb347", "#ff8a3d", "#ffc879"]],
    [13, ["#164270", "#1d3f7a", "#1b2a4a", "#0d1424", "#0a0f1b", "#5cb3ff", "#7d8cff", "#9fd0ff"]],
    [17.5, ["#5c3417", "#5a2730", "#3b2a1c", "#16110f", "#0e0c0b", "#ff9d3d", "#ff6a52", "#ffbf80"]],
    [19.5, ["#5a2244", "#33266b", "#4a2a24", "#140f1d", "#0d0a14", "#ff7aa8", "#9c7cff", "#ffa3c6"]],
    [22, ["#2b2366", "#13305a", "#3b1f47", "#0b0d1b", "#0a0b14", "#a89bff", "#6f7cff", "#b9b0ff"]],
    [24, ["#2b2366", "#13305a", "#3b1f47", "#0b0d1b", "#0a0b14", "#a89bff", "#6f7cff", "#b9b0ff"]],
  ],
};
const names = ["sky-a", "sky-b", "sky-c", "sky-d", "sky-e", "sun", "sun-2", "sun-ink"];

const channels = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
function mix(from: string, to: string, t: number) {
  const a = channels(from);
  const b = channels(to);
  return "#" + a.map((v, i) => Math.round(v + (b[i] - v) * t).toString(16).padStart(2, "0")).join("");
}

/** Hours since midnight, with minutes as a fraction, in the given timezone. */
export function hourInZone(now: Date, timezone: string) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  return get("hour") + get("minute") / 60;
}

/** The sky colours for an hour from 0 up to 24, blended between the two nearest frames. */
export function skyAt(hour: number, mode: "light" | "dark") {
  const list = frames[mode];
  const at = Math.min(Math.max(hour, 0), 24);
  let index = list.findIndex(([h], i) => at >= h && at < list[i + 1]?.[0]);
  if (index < 0) index = list.length - 2;
  const [h0, from] = list[index];
  const [h1, to] = list[index + 1];
  const t = (at - h0) / (h1 - h0);
  const colors: Record<string, string> = {};
  names.forEach((name, i) => (colors[name] = mix(from[i], to[i], t)));
  // The bright patch drifts east to west across the working day.
  colors["sun-x"] = `${Math.round(15 + ((Math.min(Math.max(at, 6), 20) - 6) / 14) * 75)}%`;
  return colors;
}

let zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
/** Paints the sky for now. Remembers the timezone so theme changes can repaint. */
export function paintSky(timezone = zone) {
  zone = timezone;
  const root = document.documentElement;
  const colors = skyAt(hourInZone(new Date(), zone), root.dataset.theme === "dark" ? "dark" : "light");
  for (const [name, value] of Object.entries(colors)) root.style.setProperty("--" + name, value);
  // The installed app's title bar takes the colour of the top of the sky.
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", colors["sky-d"]);
}
