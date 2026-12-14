/** What the server sends for one reel. All times are in frames. Keep in step with studio/animated.ts */
export type Word = { text: string; key: boolean; at: number };
export type AnimatedScene = {
  type: "media" | "map" | "facts" | "amenities" | "price";
  from: number;
  frames: number;
  file?: string;
  video?: boolean;
  label?: string;
  motion?: "push" | "pull" | "drift" | "tilt";
  words?: Word[];
  aiEnhanced?: boolean;
  places?: Array<{ name: string; label?: string }>;
  items?: string[];
  price?: string;
  counters?: Array<{ value: number; label: string }>;
  chips?: string[];
};
export type ReelProps = {
  fps: number;
  durationInFrames: number;
  template: "dark-gold" | "clean";
  accent: string;
  title: string;
  propertyType?: string;
  where?: string;
  homes?: string;
  scenes: AnimatedScene[];
  closing: { cta: string; company?: string; contact?: string; rera?: string; logo?: string; notes: string[] };
};
