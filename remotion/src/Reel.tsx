// Animated style for Video Studio reels. Every word on screen comes from the props, which the server
// fills from the client's own project details. Safe zones: 180 px top, 380 px bottom, 64 px sides.
import React, { createContext, useContext, useEffect, useState } from "react";
import {
  AbsoluteFill, Easing, Img, OffthreadVideo, Sequence, continueRender, delayRender,
  interpolate, spring, staticFile, useCurrentFrame, useVideoConfig,
} from "remotion";
import type { AnimatedScene, ReelProps, Word } from "./types";

const INK = "#0B0906";
const CREAM = "#FBF6EA";
const MUTED = "#CFC6B0";
const SANS = "RSans, RDeva, RGuru, sans-serif";
const SERIF = "RSerif, RDeva, RGuru, serif";
const FADE = 18;
const clamp = { extrapolateLeft: "clamp", extrapolateRight: "clamp" } as const;
const smooth = Easing.bezier(0.22, 1, 0.36, 1);
const Theme = createContext("#E3BD6E");
const useAccent = () => useContext(Theme);

const FONTS: Array<[string, string, string]> = [
  ["RSans", "NotoSans-Regular.ttf", "400"], ["RSans", "NotoSans-Bold.ttf", "700"],
  ["RSerif", "PlayfairDisplay-Italic.ttf", "400"],
  ["RDeva", "NotoSansDevanagari-Regular.ttf", "400"], ["RDeva", "NotoSansDevanagari-Bold.ttf", "700"],
  ["RGuru", "NotoSansGurmukhi-Regular.ttf", "400"], ["RGuru", "NotoSansGurmukhi-Bold.ttf", "700"],
];

const useFonts = () => {
  const [handle] = useState(() => delayRender("fonts"));
  useEffect(() => {
    const set = document.fonts as unknown as { add(f: FontFace): void };
    Promise.all(
      FONTS.map(([family, file, weight]) => new FontFace(family, `url(${staticFile(`fonts/${file}`)})`, { weight }).load().then((f) => set.add(f)))
    ).then(() => continueRender(handle));
  }, [handle]);
};

/** 0 → 1 between frame `at` and `at + length`, easing out */
const useProgress = (at: number, length: number, easing = smooth) => interpolate(useCurrentFrame() - at, [0, length], [0, 1], { ...clamp, easing });

const useSpring = (at: number, damping = 200, stiffness = 100) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  return spring({ frame: frame - at, fps, config: { damping, stiffness } });
};

/** The frame on which the next scene starts to appear; this scene's text is gone by then, so two never overlap */
const Leave = createContext(Number.MAX_SAFE_INTEGER);
const useLeaving = () => {
  const frame = useCurrentFrame();
  const at = useContext(Leave);
  return interpolate(frame, [at - 7, at + 3], [1, 0], clamp);
};

/** Rises, sharpens and fades in, starting `at` frames into the scene */
const Rise: React.FC<{ at: number; children: React.ReactNode; style?: React.CSSProperties }> = ({ at, children, style }) => {
  const p = useSpring(at);
  const stay = useLeaving();
  return <div style={{ opacity: p * stay, transform: `translateY(${(1 - p) * 46}px)`, filter: `blur(${(1 - p) * 10}px)`, ...style }}>{children}</div>;
};

/** A heading whose words slide up from behind an invisible edge, one after another */
const Reveal: React.FC<{ text: string; at: number; style: React.CSSProperties; gap?: number }> = ({ text, at, style, gap = 5 }) => {
  const frame = useCurrentFrame();
  const stay = useLeaving();
  return (
    <div style={{ ...style, opacity: stay, display: "flex", flexWrap: "wrap", justifyContent: "center", columnGap: "0.26em" }}>
      {text.split(/\s+/).filter(Boolean).map((w, i) => {
        const p = interpolate(frame - at - i * gap, [0, 20], [0, 1], { ...clamp, easing: smooth });
        return (
          // the padding keeps tall letters and Gurmukhi vowel signs from being cut
          <span key={i} style={{ display: "inline-block", overflow: "hidden", padding: "0.12em 0.08em 0.2em", margin: "-0.12em -0.08em -0.2em" }}>
            <span style={{ display: "inline-block", transform: `translateY(${(1 - p) * 115}%)`, opacity: Math.min(1, p * 2) }}>{w}</span>
          </span>
        );
      })}
    </div>
  );
};

/** A gold line that grows from the middle, with a small diamond */
const Rule: React.FC<{ at: number; width?: number }> = ({ at, width = 260 }) => {
  const accent = useAccent();
  const p = useProgress(at, 26);
  const stay = useLeaving();
  return (
    <div style={{ display: "flex", justifyContent: "center", alignItems: "center", gap: 14, opacity: stay * Math.min(1, p * 3) }}>
      <div style={{ height: 3, width: (width / 2) * p, background: `linear-gradient(90deg, transparent, ${accent})` }} />
      <div style={{ width: 12, height: 12, background: accent, transform: `rotate(45deg) scale(${p})` }} />
      <div style={{ height: 3, width: (width / 2) * p, background: `linear-gradient(90deg, ${accent}, transparent)` }} />
    </div>
  );
};

const centre: React.CSSProperties = { position: "absolute", left: 72, right: 72, textAlign: "center", color: CREAM };
const shadow = "0 2px 6px rgba(0,0,0,.9), 0 0 28px rgba(0,0,0,.65)";
const useKicker = (): React.CSSProperties => ({ fontFamily: SANS, fontWeight: 700, fontSize: 30, letterSpacing: 8, textTransform: "uppercase", color: useAccent(), textShadow: shadow });
const serif = (size: number, color: string): React.CSSProperties => ({ fontFamily: SERIF, fontSize: size, lineHeight: 1.12, color, textShadow: shadow, overflowWrap: "break-word" });
/** Long names get smaller so they stay inside the side padding */
const fit = (text: string, big: number) => Math.round(text.length > 28 ? big * 0.6 : text.length > 16 ? big * 0.8 : big);

type Move = NonNullable<AnimatedScene["motion"]>;

/** One slow, eased camera move per scene. Alternate scenes glide in the opposite direction */
const camera = (move: Move, t: number, flip: boolean) => {
  const side = flip ? -1 : 1;
  switch (move) {
    case "pull": return `scale(${1.15 - 0.11 * t})`;
    case "drift": return `scale(1.12) translateX(${side * (-34 + 68 * t)}px)`;
    case "tilt": return `scale(1.13) translateY(${48 - 88 * t}px)`;
    default: return `scale(${1.03 + 0.11 * t})`;
  }
};

const Footage: React.FC<{ scene: AnimatedScene; dim?: number; move?: Move; flip?: boolean }> = ({ scene, dim = 0, move, flip = false }) => {
  const frame = useCurrentFrame();
  const t = interpolate(frame, [0, scene.frames], [0, 1], { ...clamp, easing: Easing.bezier(0.3, 0.1, 0.5, 1) });
  const style: React.CSSProperties = { width: "100%", height: "100%", objectFit: "cover", transform: camera(move || scene.motion || "push", t, flip) };
  return (
    <AbsoluteFill style={{ background: INK }}>
      {scene.file ? (scene.video ? <OffthreadVideo muted src={staticFile(scene.file)} style={style} /> : <Img src={staticFile(scene.file)} style={style} />) : null}
      {/* shade only where text sits, so the middle of the room stays clear */}
      <AbsoluteFill style={{ background: "linear-gradient(180deg, rgba(8,6,3,.4) 0%, rgba(8,6,3,0) 18%, rgba(8,6,3,0) 56%, rgba(8,6,3,.55) 72%, rgba(8,6,3,.84) 100%)" }} />
      {dim > 0 && <AbsoluteFill style={{ background: `rgba(8,6,3,${dim})` }} />}
    </AbsoluteFill>
  );
};

/** A band of light that crosses a gold surface once */
const Shine: React.FC<{ at: number }> = ({ at }) => {
  const x = useProgress(at, 22, Easing.inOut(Easing.cubic));
  return <div style={{ position: "absolute", inset: 0, background: `linear-gradient(105deg, transparent ${-30 + x * 145}%, rgba(255,255,255,.75) ${-15 + x * 145}%, transparent ${x * 145}%)`, pointerEvents: "none" }} />;
};

/**
 * Kinetic caption: each word springs up as it is spoken. Gold words are big, in the serif face, and get a light
 * sweep and an underline. The word being spoken is a touch brighter than the ones already said.
 */
const Caption: React.FC<{ words: Word[] }> = ({ words }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const accent = useAccent();
  const long = words.map((w) => w.text).join(" ").length > 44;
  const stay = useLeaving();
  return (
    <div style={{ opacity: stay, display: "flex", flexWrap: "wrap", justifyContent: "center", alignItems: "baseline", columnGap: 20, rowGap: 4 }}>
      {words.map((w, i) => {
        const since = frame - w.at;
        const p = spring({ frame: since, fps, config: { damping: w.key ? 13 : 18, stiffness: 160, mass: 0.7 } });
        const seen = interpolate(since, [0, 5], [0, 1], clamp);
        const current = since >= 0 && (i + 1 === words.length || frame < words[i + 1].at);
        const sweep = interpolate(since, [4, 30], [120, -20], clamp);
        const line = interpolate(since, [5, 20], [0, 1], { ...clamp, easing: smooth });
        return (
          <span key={i} style={{ position: "relative", display: "inline-block", opacity: seen * (current || w.key ? 1 : 0.88), filter: `blur(${(1 - seen) * 7}px) drop-shadow(0 3px 5px rgba(0,0,0,.95)) drop-shadow(0 0 20px rgba(0,0,0,.7))`,
            transform: `translateY(${(1 - p) * 34}px) scale(${(w.key ? 0.7 : 0.88) + (w.key ? 0.3 : 0.12) * p})`, lineHeight: 1.22 }}>
            <span style={{ fontFamily: w.key ? SERIF : SANS, fontWeight: w.key ? 400 : 700, fontSize: w.key ? (long ? 84 : 108) : long ? 50 : 60,
              ...(w.key
                ? { backgroundImage: `linear-gradient(100deg, ${accent} 40%, #FFF8E2 50%, ${accent} 60%)`, backgroundSize: "260% 100%", backgroundPosition: `${sweep}% 0`, WebkitBackgroundClip: "text", color: "transparent", padding: "0 6px 6px" }
                : { color: CREAM }) }}>
              {w.text}
            </span>
            {w.key && <span style={{ position: "absolute", left: 8, bottom: -2, height: 4, width: `calc((100% - 16px) * ${line})`, background: accent, borderRadius: 4, opacity: 0.85 }} />}
          </span>
        );
      })}
    </div>
  );
};

const PinIcon: React.FC<{ size: number }> = ({ size }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={useAccent()} strokeWidth={2.2}><path d="M12 22s-7-7-7-12a7 7 0 0 1 14 0c0 5-7 12-7 12z" /><circle cx="12" cy="10" r="2.6" /></svg>
);

/** One property detail in a dark, gold-edged tag that opens from the middle */
const Tag: React.FC<{ at: number; children: React.ReactNode }> = ({ at, children }) => {
  const accent = useAccent();
  const p = useSpring(at, 18, 120);
  const stay = useLeaving();
  return (
    <div style={{ opacity: Math.min(1, p * 1.5) * stay, transform: `scale(${0.8 + 0.2 * p})`, display: "flex", alignItems: "center", gap: 12, fontFamily: SANS, fontWeight: 700, fontSize: 34, color: CREAM, background: "rgba(11,9,6,.72)", border: `2px solid ${accent}99`, borderRadius: 60, padding: "14px 30px" }}>
      {children}
    </div>
  );
};

const Opening: React.FC<{ scene: AnimatedScene; reel: ReelProps }> = ({ scene, reel }) => {
  const kicker = useKicker();
  const accent = useAccent();
  // the picture is already visible on the first frame, which social apps use as the thumbnail
  const open = useProgress(0, 22, Easing.out(Easing.cubic));
  const spread = useProgress(12, 30);
  const stay = useLeaving();
  const dash = (flip: boolean) => <div style={{ height: 2, width: 90 * spread, background: `linear-gradient(${flip ? 270 : 90}deg, transparent, ${accent})` }} />;
  return (
    <AbsoluteFill style={{ background: INK }}>
      <AbsoluteFill style={{ clipPath: `inset(${9 * (1 - open)}% 0 ${9 * (1 - open)}% 0)` }}><Footage scene={scene} dim={0.1} move="pull" /></AbsoluteFill>
      <AbsoluteFill style={{ background: "linear-gradient(180deg, rgba(8,6,3,0) 42%, rgba(8,6,3,.62) 58%, rgba(8,6,3,.86) 100%)" }} />
      <div style={{ ...centre, top: 1010 }}>
        <div style={{ display: "flex", justifyContent: "center", alignItems: "center", gap: 22, opacity: spread * stay }}>
          {dash(false)}<div style={{ ...kicker, letterSpacing: 8 + 6 * (1 - spread) }}>Presenting</div>{dash(true)}
        </div>
        <Reveal text={reel.title} at={20} gap={7} style={{ ...serif(fit(reel.title, 136), accent), marginTop: 20 }} />
        <div style={{ marginTop: 26 }}><Rule at={40} width={480} /></div>
        {reel.propertyType && <Rise at={48} style={{ fontFamily: SANS, fontSize: 38, letterSpacing: 3, marginTop: 24, textShadow: shadow }}>{reel.propertyType}</Rise>}
        <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "center", gap: 18, marginTop: 28 }}>
          {reel.homes && <Tag at={58}>{reel.homes}</Tag>}
          {reel.where && <Tag at={68}><PinIcon size={34} />{reel.where}</Tag>}
        </div>
      </div>
    </AbsoluteFill>
  );
};

const Media: React.FC<{ scene: AnimatedScene; flip: boolean }> = ({ scene, flip }) => {
  const kicker = useKicker();
  const accent = useAccent();
  const p = useProgress(8, 24);
  const stay = useLeaving();
  return (
    <AbsoluteFill>
      <Footage scene={scene} flip={flip} />
      {/* anchored just above the bottom safe zone and growing upwards, so the room itself is not covered */}
      <div style={{ position: "absolute", left: 72, right: 72, bottom: 400, textAlign: "center" }}>
        {scene.label && (
          <div style={{ display: "flex", justifyContent: "center", alignItems: "center", gap: 18, marginBottom: 18, opacity: p * stay }}>
            <div style={{ height: 3, width: 64 * p, background: accent }} />
            <div style={{ ...kicker, letterSpacing: 8 + 8 * (1 - p) }}>{scene.label}</div>
            <div style={{ height: 3, width: 64 * p, background: accent }} />
          </div>
        )}
        {scene.words?.length ? <Caption words={scene.words} /> : null}
      </div>
    </AbsoluteFill>
  );
};

/** Background of the drawn screens. It keeps drifting closer, so the picture never looks stuck once the text is in */
const Stage: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const frame = useCurrentFrame();
  const accent = useAccent();
  return (
    <AbsoluteFill style={{ background: `radial-gradient(circle at 50% 42%, #2A2213 0%, ${INK} 74%)` }}>
      <AbsoluteFill style={{ background: `radial-gradient(circle at ${30 + (frame % 600) / 10}% 18%, ${accent}1F 0%, transparent 38%)` }} />
      <AbsoluteFill style={{ transform: `scale(${1 + frame * 0.00025})`, transformOrigin: "50% 45%" }}>{children}</AbsoluteFill>
    </AbsoluteFill>
  );
};

const Heading: React.FC<{ kicker: string; title: string }> = ({ kicker, title }) => {
  const k = useKicker();
  const accent = useAccent();
  return (
    <div style={{ ...centre, top: 232 }}>
      <Rise at={4} style={k}>{kicker}</Rise>
      <Reveal text={title} at={9} style={{ ...serif(fit(title, 100), accent), marginTop: 14 }} />
      <div style={{ marginTop: 20 }}><Rule at={20} width={380} /></div>
    </div>
  );
};

const SLOTS = [
  { x: 300, y: 720 }, { x: 790, y: 800 }, { x: 290, y: 1300 }, { x: 790, y: 1220 }, { x: 540, y: 1430 }, { x: 600, y: 610 },
];
const PIN = { x: 540, y: 1010 };

/** The bend of the line from the property to a place, and any point along it */
const bend = (to: { x: number; y: number }, i: number) => {
  const dx = to.x - PIN.x;
  const dy = to.y - PIN.y;
  const side = i % 2 ? -0.22 : 0.22;
  return { x: PIN.x + dx / 2 - dy * side, y: PIN.y + dy / 2 + dx * side };
};
const along = (to: { x: number; y: number }, i: number, t: number) => {
  const c = bend(to, i);
  return { x: (1 - t) ** 2 * PIN.x + 2 * (1 - t) * t * c.x + t ** 2 * to.x, y: (1 - t) ** 2 * PIN.y + 2 * (1 - t) * t * c.y + t ** 2 * to.y };
};

/** A drawn, not-to-scale map. Place names, and distances when the details give them, come only from the project */
const MapScene: React.FC<{ scene: AnimatedScene; reel: ReelProps }> = ({ scene, reel }) => {
  const frame = useCurrentFrame();
  const accent = useAccent();
  const places = (scene.places || []).slice(0, SLOTS.length);
  const drop = useSpring(12, 11, 130);
  const landed = useProgress(20, 16);
  const zoom = interpolate(frame, [0, 54], [1.55, 1], { ...clamp, easing: Easing.out(Easing.cubic) });
  const roads = useProgress(0, 40, Easing.inOut(Easing.cubic));
  const road = (d: string, w: number, o: number) => <path d={d} fill="none" stroke={accent} strokeOpacity={o} strokeWidth={w} strokeLinecap="round" pathLength={1} strokeDasharray={1} strokeDashoffset={1 - roads} />;
  return (
    <Stage>
      <AbsoluteFill style={{ transform: `scale(${zoom})`, transformOrigin: `${PIN.x}px ${PIN.y}px` }}>
        <svg width="1080" height="1920" viewBox="0 0 1080 1920" style={{ position: "absolute" }}>
          {Array.from({ length: 11 }, (_, r) => Array.from({ length: 7 }, (_, c) => (
            <rect key={`${r}-${c}`} x={c * 170 - 40 + (r % 2) * 42} y={r * 150 + 330} width={128} height={104} rx={14} fill={accent} fillOpacity={0.035 + ((r * 3 + c) % 4) * 0.008} />
          )))}
          {road("M -40 1180 C 260 1120 420 960 1120 900", 26, 0.13)}
          {road("M 380 330 C 440 700 640 1100 700 1720", 20, 0.11)}
          {road("M -40 760 C 300 800 700 640 1120 560", 12, 0.1)}
          {road("M 40 1580 C 360 1440 760 1500 1120 1360", 12, 0.1)}
          {[0, 1, 2].map((i) => {
            const t = ((frame + i * 22) % 66) / 66;
            return <ellipse key={i} cx={PIN.x} cy={PIN.y} rx={30 + t * 190} ry={(30 + t * 190) * 0.55} fill="none" stroke={accent} strokeWidth={3} strokeOpacity={(1 - t) * 0.65 * landed} />;
          })}
          {places.map((p, i) => {
            const to = SLOTS[i];
            const c = bend(to, i);
            const d = interpolate(frame - (30 + i * 12), [0, 20], [0, 1], { ...clamp, easing: Easing.inOut(Easing.cubic) });
            if (d <= 0) return null;
            const path = `M ${PIN.x} ${PIN.y} Q ${c.x} ${c.y} ${to.x} ${to.y}`;
            const dot = along(to, i, ((frame - i * 17) % 52) / 52);
            return (
              <g key={p.name}>
                <path d={path} fill="none" stroke={accent} strokeWidth={12} strokeOpacity={0.14} pathLength={1} strokeDasharray={1} strokeDashoffset={1 - d} strokeLinecap="round" />
                <path d={path} fill="none" stroke={accent} strokeWidth={4} pathLength={1} strokeDasharray={1} strokeDashoffset={1 - d} strokeLinecap="round" />
                {d >= 1 && <circle cx={dot.x} cy={dot.y} r={7} fill={CREAM} />}
                {d >= 1 && <circle cx={to.x} cy={to.y} r={24} fill="none" stroke={accent} strokeOpacity={0.6} strokeWidth={3} />}
                {d > 0.9 && <circle cx={to.x} cy={to.y} r={12} fill={CREAM} />}
              </g>
            );
          })}
          <ellipse cx={PIN.x} cy={PIN.y} rx={46 * drop} ry={15 * drop} fill="#000" fillOpacity={0.5} />
          <g transform={`translate(${PIN.x}, ${PIN.y - (1 - drop) * 320}) scale(1.15)`} opacity={Math.min(1, drop * 1.5)}>
            <path d="M0 0 C -26 -42 -52 -66 -52 -100 A 52 52 0 1 1 52 -100 C 52 -66 26 -42 0 0 Z" fill={accent} stroke={CREAM} strokeWidth={3} />
            <circle cx={0} cy={-100} r={20} fill={INK} />
          </g>
        </svg>
        {places.map((p, i) => (
          <div key={p.name} style={{ position: "absolute", left: SLOTS[i].x - 215, width: 430, top: SLOTS[i].y + (SLOTS[i].y < PIN.y ? -108 : 34), display: "flex", justifyContent: "center" }}>
            <Rise at={44 + i * 12} style={{ fontFamily: SANS, fontWeight: 700, fontSize: 28, color: CREAM, background: "rgba(11,9,6,.92)", border: `2px solid ${accent}99`, borderRadius: 18, padding: "11px 20px", textAlign: "center", boxShadow: "0 10px 26px rgba(0,0,0,.5)" }}>
              {p.name}{p.label ? <span style={{ color: accent }}> · {p.label}</span> : null}
            </Rise>
          </div>
        ))}
        <div style={{ position: "absolute", top: PIN.y + 34, left: 120, right: 120, display: "flex", justifyContent: "center" }}>
          <Rise at={22} style={{ fontFamily: SERIF, fontSize: 40, color: INK, background: accent, borderRadius: 12, padding: "8px 26px", textAlign: "center", boxShadow: `0 0 34px ${accent}88` }}>{reel.title}</Rise>
        </div>
      </AbsoluteFill>
      {/* the map fades under the heading as it zooms */}
      <AbsoluteFill style={{ background: `linear-gradient(180deg, ${INK} 0%, ${INK}E6 20%, transparent 29%)` }} />
      <Heading kicker="Location" title={reel.where || "Nearby"} />
      <div style={{ ...centre, top: 1512, fontFamily: SANS, fontSize: 24, color: "#A99F89" }}>Illustration only, not to scale</div>
    </Stage>
  );
};

/** Line drawings for common amenities; anything else gets a diamond */
const ICONS: Array<[RegExp, string]> = [
  [/pool|swim/i, "M8 40 Q16 32 24 40 T40 40 T56 40 M8 52 Q16 44 24 52 T40 52 T56 52 M22 36 V14 Q22 8 30 10 M40 36 V14 Q40 8 48 10 M22 24 H40"],
  [/gym|fitness/i, "M8 32 H56 M14 20 V44 M22 24 V40 M42 24 V40 M50 20 V44"],
  [/park(ing)?\b|car\b/i, "M12 8 H52 V56 H12 Z M25 46 V18 H35 C46 18 46 34 35 34 H25"],
  [/secur|cctv|guard/i, "M32 7 L53 15 V30 C53 44 44 53 32 58 C20 53 11 44 11 30 V15 Z M22 31 L30 39 L43 24"],
  [/gate/i, "M10 56 V20 M54 56 V20 M10 28 C22 10 42 10 54 28 M22 56 V21 M32 56 V15 M42 56 V21 M10 42 H54"],
  [/play|child|kid/i, "M8 56 L20 10 H44 L56 56 M26 10 V38 M38 10 V38 M22 38 H42"],
  [/garden|green|park|lawn|landscap/i, "M32 56 V32 M32 40 C14 40 10 26 12 14 C28 14 34 24 32 40 M32 34 C34 18 44 10 54 10 C56 26 46 36 32 34 M20 56 H44"],
  [/club|community|hall/i, "M8 56 H56 M12 56 V28 L32 11 L52 28 V56 M26 56 V40 H38 V56"],
];
const iconFor = (name: string) => ICONS.find(([re]) => re.test(name))?.[1] ?? "M32 10 L54 32 L32 54 L10 32 Z M32 22 L42 32 L32 42 L22 32 Z";

const AmenityCard: React.FC<{ name: string; at: number; wide: boolean; height: number }> = ({ name, at, wide, height }) => {
  const accent = useAccent();
  const p = useSpring(at, 16, 120);
  const draw = useProgress(at + 3, 24, Easing.inOut(Easing.cubic));
  const stay = useLeaving();
  return (
    <div style={{ position: "relative", overflow: "hidden", width: wide ? 900 : 437, height, borderRadius: 26, border: `2px solid ${accent}55`, background: "linear-gradient(150deg, rgba(255,246,216,.09), rgba(255,246,216,.02))",
      display: "flex", flexDirection: wide ? "row" : "column", alignItems: "center", justifyContent: "center", gap: wide ? 30 : 14, padding: "0 20px", boxSizing: "border-box",
      opacity: Math.min(1, p * 1.4) * stay, transform: `translateY(${(1 - p) * 60}px) scale(${0.9 + 0.1 * p})` }}>
      <svg width={76} height={76} viewBox="0 0 64 64" fill="none" stroke={accent} strokeWidth={3} strokeLinecap="round" strokeLinejoin="round">
        <path d={iconFor(name)} pathLength={1} strokeDasharray={1} strokeDashoffset={1 - draw} />
      </svg>
      <div style={{ fontFamily: SANS, fontWeight: 700, fontSize: name.length > 18 ? 31 : 36, color: CREAM, textAlign: "center", lineHeight: 1.2 }}>{name}</div>
      <Shine at={at + 12} />
    </div>
  );
};

const Amenities: React.FC<{ scene: AnimatedScene; reel: ReelProps }> = ({ scene, reel }) => {
  const items = (scene.items || []).slice(0, 8);
  const rows = Math.ceil(items.length / 2);
  const height = rows > 3 ? 196 : 226;
  return (
    <Stage>
      <Heading kicker={`Life at ${reel.title}`} title="Amenities" />
      <div style={{ position: "absolute", top: 570 + (4 - rows) * 70, left: 90, right: 90, display: "flex", flexWrap: "wrap", justifyContent: "center", gap: 26 }}>
        {items.map((a, i) => <AmenityCard key={a} name={a} at={22 + i * 9} height={height} wide={items.length % 2 === 1 && i === items.length - 1} />)}
      </div>
    </Stage>
  );
};

/** Shown only when the price is in the project details and the user confirmed it. Counts up when it holds one plain number */
const Price: React.FC<{ scene: AnimatedScene; reel: ReelProps }> = ({ scene, reel }) => {
  const accent = useAccent();
  const kicker = useKicker();
  const price = scene.price || "";
  const m = /^([^\d]*)(\d+(?:\.\d+)?)([^\d]*)$/.exec(price);
  const t = useProgress(14, 44, Easing.out(Easing.cubic));
  let shown = price;
  if (m) {
    const decimals = m[2].split(".")[1]?.length ?? 0;
    shown = `${m[1]}${(Number(m[2]) * t).toFixed(decimals)}${m[3]}`;
  }
  return (
    <Stage>
      <div style={{ ...centre, top: 660 }}>
        <Rise at={4} style={kicker}>Price</Rise>
        <Rise at={10} style={{ ...serif(price.length > 22 ? 80 : price.length > 12 ? 110 : 150, accent), marginTop: 36, fontVariantNumeric: "tabular-nums" }}>{shown}</Rise>
        <div style={{ marginTop: 40 }}><Rule at={36} width={420} /></div>
        <Rise at={48} style={{ fontFamily: SANS, fontSize: 40, marginTop: 40 }}>{[reel.homes, reel.where].filter(Boolean).join(" · ")}</Rise>
        <Rise at={60} style={{ fontFamily: SANS, fontSize: 28, marginTop: 36, color: "#A99F89" }}>Please confirm the current price with the developer</Rise>
      </div>
    </Stage>
  );
};

const Facts: React.FC<{ scene: AnimatedScene; reel: ReelProps }> = ({ scene, reel }) => {
  const accent = useAccent();
  const t = useProgress(14, 40, Easing.out(Easing.cubic));
  return (
    <Stage>
      <Heading kicker="At a glance" title={reel.title} />
      <div style={{ ...centre, top: 640 }}>
        {(scene.counters || []).map((c, i) => (
          <Rise key={c.label} at={18 + i * 10} style={{ marginBottom: 34 }}>
            <div style={{ ...serif(120, accent), fontVariantNumeric: "tabular-nums" }}>{Math.round(c.value * t)}</div>
            <div style={{ fontFamily: SANS, fontSize: 36 }}>{c.label}</div>
          </Rise>
        ))}
        {(scene.chips || []).map((c, i) => (
          <Rise key={c} at={40 + i * 9} style={{ display: "inline-block", fontFamily: SANS, fontWeight: 700, fontSize: 38, border: `2px solid ${accent}`, borderRadius: 50, padding: "14px 34px", margin: 10 }}>{c}</Rise>
        ))}
      </div>
    </Stage>
  );
};

const Closing: React.FC<{ scene: AnimatedScene; reel: ReelProps }> = ({ scene, reel }) => {
  const frame = useCurrentFrame();
  const accent = useAccent();
  const c = reel.closing;
  const dim = interpolate(frame, [0, 30], [0.25, 0.68], clamp);
  const frameIn = useProgress(10, 40, Easing.inOut(Easing.cubic));
  const stay = useLeaving();
  // one gentle breath every two seconds draws the eye to the button
  const pulse = frame > 70 ? 1 + 0.025 * Math.sin(((frame - 70) / 60) * Math.PI * 2) : 1;
  return (
    <AbsoluteFill>
      <Footage scene={scene} dim={dim} move="pull" />
      <svg width="1080" height="1920" style={{ position: "absolute", opacity: stay }}>
        <rect x={64} y={250} width={952} height={1150} rx={6} fill="none" stroke={accent} strokeOpacity={0.55} strokeWidth={2} pathLength={1} strokeDasharray={1} strokeDashoffset={1 - frameIn} />
      </svg>
      <div style={{ ...centre, top: 360, left: 96, right: 96, display: "flex", flexDirection: "column", alignItems: "center" }}>
        {c.logo && <Rise at={6}><Img src={staticFile(c.logo)} style={{ maxWidth: 360, maxHeight: 150, marginBottom: 36 }} /></Rise>}
        <Reveal text={reel.title} at={8} gap={6} style={serif(fit(reel.title, 124), accent)} />
        <div style={{ marginTop: 28, width: "100%" }}><Rule at={22} width={480} /></div>
        {reel.homes && <Rise at={28} style={{ fontFamily: SANS, fontWeight: 700, fontSize: 44, marginTop: 30 }}>{reel.homes}</Rise>}
        {reel.where && <Rise at={34} style={{ display: "flex", alignItems: "center", gap: 12, fontFamily: SANS, fontSize: 38, marginTop: 16, color: MUTED }}><PinIcon size={36} />{reel.where}</Rise>}
        <Rise at={42} style={{ marginTop: 64 }}>
          <div style={{ position: "relative", overflow: "hidden", transform: `scale(${pulse})`, fontFamily: SANS, fontWeight: 700, fontSize: 46, color: INK, background: accent, borderRadius: 60, padding: "26px 60px", boxShadow: `0 0 46px ${accent}66` }}>
            {c.cta}
            <Shine at={64} />
            <Shine at={124} />
          </div>
        </Rise>
        {c.contact && <Rise at={52} style={{ fontFamily: SANS, fontWeight: 700, fontSize: 52, marginTop: 40 }}>{c.contact}</Rise>}
        {c.company && <Rise at={60} style={{ fontFamily: SANS, fontSize: 32, marginTop: 40, color: MUTED }}>{c.company}</Rise>}
        {c.rera && <Rise at={66} style={{ fontFamily: SANS, fontSize: 28, marginTop: 16, color: MUTED }}>RERA No: {c.rera}</Rise>}
      </div>
      <div style={{ ...centre, top: 1440, fontFamily: SANS, fontSize: 22, color: MUTED, lineHeight: 1.5 }}>
        {c.notes.map((n) => <div key={n}>{n}</div>)}
      </div>
    </AbsoluteFill>
  );
};

type Transition = "dissolve" | "rise" | "slide" | "zoom" | "doors";

/** Each kind of scene arrives its own way; plain footage takes turns so the same cut is not repeated */
const transitionInto = (scenes: AnimatedScene[], i: number): Transition => {
  const s = scenes[i];
  if (s.type === "map") return "zoom";
  if (s.type !== "media") return "doors";
  if (i === scenes.length - 1) return "dissolve";
  if (scenes[i - 1]?.type !== "media") return "rise";
  return (["slide", "dissolve", "rise", "dissolve"] as const)[i % 4];
};

const Enter: React.FC<{ kind: Transition | null; children: React.ReactNode }> = ({ kind, children }) => {
  const frame = useCurrentFrame();
  const accent = useAccent();
  if (!kind) return <AbsoluteFill>{children}</AbsoluteFill>;
  const p = interpolate(frame, [0, FADE], [0, 1], { ...clamp, easing: Easing.inOut(Easing.cubic) });
  const moving = p > 0 && p < 1;
  const edge: React.CSSProperties = { position: "absolute", background: accent, boxShadow: `0 0 26px ${accent}` };
  const left = (1 - p) * 100;
  const style: React.CSSProperties =
    kind === "rise" ? { clipPath: `inset(${left}% 0 0 0)` }
    : kind === "slide" ? { clipPath: `inset(0 0 0 ${left}%)` }
    : kind === "doors" ? { clipPath: `inset(0 ${left / 2}% 0 ${left / 2}%)` }
    : kind === "zoom" ? { opacity: p, transform: `scale(${1.22 - 0.22 * p})`, filter: p < 1 ? `blur(${(1 - p) * 14}px)` : undefined }
    : { opacity: p };
  return (
    <AbsoluteFill>
      <AbsoluteFill style={style}>{children}</AbsoluteFill>
      {moving && kind === "rise" && <div style={{ ...edge, left: 0, right: 0, height: 4, top: `${left}%` }} />}
      {moving && kind === "slide" && <div style={{ ...edge, top: 0, bottom: 0, width: 4, left: `${left}%` }} />}
      {moving && kind === "doors" && [left / 2, 100 - left / 2].map((x) => <div key={x} style={{ ...edge, top: 0, bottom: 0, width: 4, left: `${x}%` }} />)}
    </AbsoluteFill>
  );
};

export const Reel: React.FC<ReelProps> = (reel) => {
  useFonts();
  const frame = useCurrentFrame();
  const accent = reel.template === "clean" ? "#FFFFFF" : reel.accent;
  const total = reel.durationInFrames;
  return (
    <Theme.Provider value={accent}>
      <AbsoluteFill style={{ background: INK }}>
        {reel.scenes.map((s, i) => {
          const last = i === reel.scenes.length - 1 && i > 0;
          const body =
            s.type === "map" ? <MapScene scene={s} reel={reel} />
            : s.type === "amenities" ? <Amenities scene={s} reel={reel} />
            : s.type === "price" ? <Price scene={s} reel={reel} />
            : s.type === "facts" ? <Facts scene={s} reel={reel} />
            : i === 0 ? <Opening scene={s} reel={reel} />
            : last ? <Closing scene={s} reel={reel} />
            : <Media scene={s} flip={i % 2 === 0} />;
          const next = reel.scenes[i + 1];
          return (
            <Sequence key={i} from={s.from} durationInFrames={s.frames}>
              <Leave.Provider value={next ? next.from - s.from : Number.MAX_SAFE_INTEGER}>
                <Enter kind={i > 0 ? transitionInto(reel.scenes, i) : null}>{body}</Enter>
              </Leave.Provider>
              {s.aiEnhanced && <div style={{ position: "absolute", top: 190, right: 70, fontFamily: SANS, fontWeight: 700, fontSize: 26, color: CREAM, textShadow: shadow }}>AI-ENHANCED IMAGE</div>}
            </Sequence>
          );
        })}
        {reel.template === "dark-gold" && <div style={{ position: "absolute", inset: 34, border: `2px solid ${accent}77`, pointerEvents: "none" }} />}
        <AbsoluteFill style={{ background: "#000", opacity: interpolate(frame, [total - 12, total - 1], [0, 1], clamp) }} />
      </AbsoluteFill>
    </Theme.Provider>
  );
};
