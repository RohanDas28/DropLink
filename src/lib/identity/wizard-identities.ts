export const WIZARD_PEER_NAMES = [
  "Alden Brightcloak",
  "Helena Quillspark",
  "Rowan Hearthwick",
  "Halden Stormscar",
  "Soren Nightbrew",
  "Lyra Moonwhisper",
  "Cyrus Starhound",
  "Bram Oakstride",
  "Mirabel Slatewing",
  "Nolan Herbward",
  "Dorian Silverfang",
  "Bramble Socksworth",
  "Corvus Ashveil",
  "Caleb Goldvane",
  "Flinn Trickspark",
  "Gideon Boomwick",
  "Ronan Wolfmoon",
  "Vance Watchglass",
  "Nadia Prismshift",
  "Felicity Charmbell",
  "Flora Fernbloom",
  "Hector Velvetvat",
  "Garrett Wandcraft",
  "Kieran Lionmantle",
  "Clara Mistflight",
  "Celeste Sunveil",
  "Valen Frostwing",
  "Arthur Clockwork",
  "Maren Flameheart",
  "Orin Phoenixsong",
  "Tamsin Owlpost",
  "Bastian Runeforge",
  "Wren Timekeeper",
  "Cassian Spellweaver",
  "Isolde Ravenquill",
  "Theron Badgerbrook",
] as const;

export type PeerSigilId =
  | "wand-star"
  | "crescent-moon"
  | "owl-crest"
  | "phoenix-plume"
  | "alchemist-flask"
  | "lightning-crest"
  | "stag-crown"
  | "hourglass"
  | "rune-shield"
  | "raven-quill"
  | "compass-star"
  | "crystal-orb";

export interface PeerSigilStyle {
  sigilId: PeerSigilId;
  label: string;
  accentHex: string;
  bgClass: string;
  borderClass: string;
  textClass: string;
}

const SIGIL_IDS: readonly { id: PeerSigilId; label: string }[] = [
  { id: "wand-star", label: "Starlight Wand" },
  { id: "crescent-moon", label: "Astral Crescent" },
  { id: "owl-crest", label: "Owl Courier" },
  { id: "phoenix-plume", label: "Ember Plume" },
  { id: "alchemist-flask", label: "Alchemist Vial" },
  { id: "lightning-crest", label: "Storm Crest" },
  { id: "stag-crown", label: "Guardian Antler" },
  { id: "hourglass", label: "Chronos Glass" },
  { id: "rune-shield", label: "Runic Ward" },
  { id: "raven-quill", label: "Raven Quill" },
  { id: "compass-star", label: "Wayfinder Star" },
  { id: "crystal-orb", label: "Prism Shard" },
];

const PALETTES = [
  {
    accentHex: "#4ade80",
    bgClass: "bg-emerald-500/12 dark:bg-[#0f2419]",
    borderClass: "border-emerald-500/40 dark:border-[#4ade80]/45",
    textClass: "text-emerald-700 dark:text-[#4ade80]",
  },
  {
    accentHex: "#818cf8",
    bgClass: "bg-indigo-500/12 dark:bg-[#161938]",
    borderClass: "border-indigo-500/40 dark:border-indigo-400/45",
    textClass: "text-indigo-700 dark:text-indigo-300",
  },
  {
    accentHex: "#fbbf24",
    bgClass: "bg-amber-500/12 dark:bg-[#271d09]",
    borderClass: "border-amber-500/40 dark:border-amber-400/45",
    textClass: "text-amber-700 dark:text-amber-300",
  },
  {
    accentHex: "#2dd4bf",
    bgClass: "bg-teal-500/12 dark:bg-[#0b2523]",
    borderClass: "border-teal-500/40 dark:border-teal-400/45",
    textClass: "text-teal-700 dark:text-teal-300",
  },
  {
    accentHex: "#fb7185",
    bgClass: "bg-rose-500/12 dark:bg-[#2a121a]",
    borderClass: "border-rose-500/40 dark:border-rose-400/45",
    textClass: "text-rose-700 dark:text-rose-300",
  },
  {
    accentHex: "#38bdf8",
    bgClass: "bg-sky-500/12 dark:bg-[#0c2132]",
    borderClass: "border-sky-500/40 dark:border-sky-400/45",
    textClass: "text-sky-700 dark:text-sky-300",
  },
  {
    accentHex: "#a78bfa",
    bgClass: "bg-violet-500/12 dark:bg-[#1e1535]",
    borderClass: "border-violet-500/40 dark:border-violet-400/45",
    textClass: "text-violet-700 dark:text-violet-300",
  },
  {
    accentHex: "#facc15",
    bgClass: "bg-yellow-500/12 dark:bg-[#262008]",
    borderClass: "border-yellow-500/40 dark:border-yellow-400/45",
    textClass: "text-yellow-700 dark:text-yellow-300",
  },
] as const;

function fnv1aHash(value: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function pickRandomWizardPeerName(excludeName?: string): string {
  const pool = excludeName
    ? WIZARD_PEER_NAMES.filter((n) => n !== excludeName)
    : WIZARD_PEER_NAMES;

  let index = 0;
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.getRandomValues === "function"
  ) {
    const arr = new Uint32Array(1);
    crypto.getRandomValues(arr);
    index = arr[0]! % pool.length;
  } else {
    index = Math.floor(Math.random() * pool.length);
  }
  return pool[index] ?? WIZARD_PEER_NAMES[0];
}

export function getPeerSigilForName(peerName: string): PeerSigilStyle {
  const normalized = peerName.trim().toLowerCase();
  const knownIndex = WIZARD_PEER_NAMES.findIndex(
    (name) => name.toLowerCase() === normalized
  );

  const hash = fnv1aHash(normalized || "droplink-peer");
  const sigilIdx =
    knownIndex >= 0 ? knownIndex % SIGIL_IDS.length : hash % SIGIL_IDS.length;
  const paletteIdx =
    knownIndex >= 0
      ? knownIndex % PALETTES.length
      : (hash >>> 4) % PALETTES.length;

  const sigil = SIGIL_IDS[sigilIdx]!;
  const palette = PALETTES[paletteIdx]!;

  return {
    sigilId: sigil.id,
    label: sigil.label,
    ...palette,
  };
}
