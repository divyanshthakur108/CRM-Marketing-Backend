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
const SANS = "RSans, RDeva, RGuru, sans-serif";
const SERIF = "RSerif, RDeva, RGuru, serif";
const FADE = 18;
const clamp = { extrapolateLeft: "clamp", extrapolateRight: "clamp" } as const;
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

/** The frame on which the next scene starts to appear; this scene's text is gone by then, so two never overlap */
const Leave = createContext(Number.MAX_SAFE_INTEGER);
const useLeaving = () => {
  const frame = useCurrentFrame();
  const at = useContext(Leave);
  return interpolate(frame, [at - 7, at + 3], [1, 0], clamp);
};

/** Rises, sharpens and fades in, starting `at` frames into the scene */
const Rise: React.FC<{ at: number; children: React.ReactNode; style?: React.CSSProperties }> = ({ at, children, style }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const p = spring({ frame: frame - at, fps, config: { damping: 200 }, durationInFrames: 24 });
  const stay = useLeaving();
  return <div style={{ opacity: p * stay, transform: `translateY(${(1 - p) * 46}px)`, filter: `blur(${(1 - p) * 10}px)`, ...style }}>{children}</div>;
};

const Rule: React.FC<{ at: number; width?: number }> = ({ at, width = 260 }) => {
  const frame = useCurrentFrame();
  const accent = useAccent();
  const w = interpolate(frame - at, [0, 26], [0, width], { ...clamp, easing: Easing.out(Easing.cubic) });
  return <div style={{ height: 4, width: w, background: accent, margin: "0 auto", opacity: useLeaving() }} />;
};

const centre: React.CSSProperties = { position: "absolute", left: 72, right: 72, textAlign: "center", color: CREAM };
const shadow = "0 2px 6px rgba(0,0,0,.95), 0 0 30px rgba(0,0,0,.75)";
const useKicker = (): React.CSSProperties => ({ fontFamily: SANS, fontWeight: 700, fontSize: 30, letterSpacing: 8, textTransform: "uppercase", color: useAccent(), textShadow: shadow });
const serif = (size: number, color: string): React.CSSProperties => ({ fontFamily: SERIF, fontSize: size, lineHeight: 1.12, color, textShadow: shadow, overflowWrap: "break-word" });
/** Long names get smaller so they stay inside the side padding */
const fit = (text: string, big: number) => Math.round(text.length > 28 ? big * 0.6 : text.length > 16 ? big * 0.8 : big);

const Footage: React.FC<{ scene: AnimatedScene; dim?: number; reverse?: boolean }> = ({ scene, dim = 0, reverse }) => {
  const frame = useCurrentFrame();
  const scale = interpolate(frame, [0, scene.frames], reverse ? [1.14, 1.03] : [1.03, 1.12], clamp);
  const style: React.CSSProperties = { width: "100%", height: "100%", objectFit: "cover", transform: `scale(${scale})` };
  return (
    <AbsoluteFill style={{ background: INK }}>
      {scene.file ? (scene.video ? <OffthreadVideo muted src={staticFile(scene.file)} style={style} /> : <Img src={staticFile(scene.file)} style={style} />) : null}
      <AbsoluteFill style={{ background: "linear-gradient(180deg, rgba(8,6,3,.55) 0%, rgba(8,6,3,0) 26%, rgba(8,6,3,0) 40%, rgba(8,6,3,.62) 58%, rgba(8,6,3,.86) 100%)" }} />
      {dim > 0 && <AbsoluteFill style={{ background: `rgba(8,6,3,${dim})` }} />}
    </AbsoluteFill>
  );
};

/** Caption words appear as they are spoken; the keyword is large and in the accent colour */
const Caption: React.FC<{ words: Word[] }> = ({ words }) => {
  const frame = useCurrentFrame();
  const accent = useAccent();
  const long = words.map((w) => w.text).join(" ").length > 60;
  const stay = useLeaving();
  return (
    <div style={{ opacity: stay, display: "flex", flexWrap: "wrap", justifyContent: "center", alignItems: "baseline", columnGap: 18 }}>
      {words.map((w, i) => {
        const p = interpolate(frame - w.at, [0, 7], [0, 1], clamp);
        return (
          <span key={i} style={{ opacity: p, filter: `blur(${(1 - p) * 8}px)`, transform: `translateY(${(1 - p) * 18}px)`, display: "inline-block", textShadow: shadow, lineHeight: 1.2,
            fontFamily: w.key ? SERIF : SANS, fontWeight: w.key ? 400 : 700, fontSize: w.key ? (long ? 90 : 116) : long ? 52 : 64, color: w.key ? accent : CREAM }}>
            {w.text}
          </span>
        );
      })}
    </div>
  );
};

const Opening: React.FC<{ scene: AnimatedScene; reel: ReelProps }> = ({ scene, reel }) => {
  const frame = useCurrentFrame();
  const accent = useAccent();
  const kicker = useKicker();
  // the picture is already visible on the first frame, which social apps use as the thumbnail
  const open = interpolate(frame, [0, 20], [9, 0], { ...clamp, easing: Easing.out(Easing.cubic) });
  return (
    <AbsoluteFill style={{ background: INK }}>
      <AbsoluteFill style={{ clipPath: `inset(${open}% 0 ${open}% 0)` }}><Footage scene={scene} dim={0.12} reverse /></AbsoluteFill>
      <div style={{ ...centre, top: 980 }}>
        <Rise at={20} style={kicker}>Presenting</Rise>
        <Rise at={28} style={{ ...serif(fit(reel.title, 124), accent), marginTop: 18 }}>{reel.title}</Rise>
        <div style={{ marginTop: 28 }}><Rule at={42} width={420} /></div>
        {reel.propertyType && <Rise at={50} style={{ fontFamily: SANS, fontSize: 40, marginTop: 24, textShadow: shadow }}>{reel.propertyType}</Rise>}
        {(reel.homes || reel.where) && <Rise at={58} style={{ fontFamily: SANS, fontWeight: 700, fontSize: 38, marginTop: 12, textShadow: shadow }}>{[reel.homes, reel.where].filter(Boolean).join(" · ")}</Rise>}
      </div>
    </AbsoluteFill>
  );
};

const Media: React.FC<{ scene: AnimatedScene }> = ({ scene }) => {
  const kicker = useKicker();
  return (
    <AbsoluteFill>
      <Footage scene={scene} />
      <div style={{ ...centre, top: 1130 }}>
        {scene.label && <Rise at={8} style={kicker}>{scene.label}</Rise>}
        <div style={{ marginTop: 20 }}>{scene.words?.length ? <Caption words={scene.words} /> : null}</div>
        <div style={{ marginTop: 24 }}><Rule at={22} /></div>
      </div>
    </AbsoluteFill>
  );
};

/** Background of the drawn screens. It keeps drifting closer, so the picture never looks stuck once the text is in */
const Stage: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const frame = useCurrentFrame();
  return (
    <AbsoluteFill style={{ background: `radial-gradient(circle at 50% 42%, #2A2213 0%, ${INK} 74%)` }}>
      <AbsoluteFill style={{ transform: `scale(${1 + frame * 0.00025})`, transformOrigin: "50% 45%" }}>{children}</AbsoluteFill>
    </AbsoluteFill>
  );
};

const Heading: React.FC<{ kicker: string; title: string }> = ({ kicker, title }) => {
  const k = useKicker();
  const accent = useAccent();
  return (
    <div style={{ ...centre, top: 240 }}>
      <Rise at={4} style={k}>{kicker}</Rise>
      <Rise at={10} style={{ ...serif(fit(title, 100), accent), marginTop: 14 }}>{title}</Rise>
      <div style={{ marginTop: 22 }}><Rule at={18} width={340} /></div>
    </div>
  );
};

const SLOTS = [
  { x: 320, y: 720 }, { x: 790, y: 800 }, { x: 290, y: 1300 }, { x: 790, y: 1210 }, { x: 540, y: 1420 }, { x: 560, y: 640 },
];
const PIN = { x: 540, y: 1000 };

const MapScene: React.FC<{ scene: AnimatedScene; reel: ReelProps }> = ({ scene, reel }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const accent = useAccent();
  const places = (scene.places || []).slice(0, SLOTS.length);
  const drop = spring({ frame: frame - 14, fps, config: { damping: 12, stiffness: 120 } });
  return (
    <Stage>
      <svg width="1080" height="1920" viewBox="0 0 1080 1920" style={{ position: "absolute" }}>
        {Array.from({ length: 15 }, (_, i) => <line key={`v${i}`} x1={i * 84 - 40} y1={0} x2={i * 84 + 180} y2={1920} stroke={accent} strokeOpacity={0.07} strokeWidth={2} />)}
        {Array.from({ length: 22 }, (_, i) => <line key={`h${i}`} x1={0} y1={i * 96} x2={1080} y2={i * 96 - 130} stroke={accent} strokeOpacity={0.07} strokeWidth={2} />)}
        {[0, 1, 2].map((i) => {
          const t = ((frame + i * 22) % 66) / 66;
          return <circle key={i} cx={PIN.x} cy={PIN.y} r={40 + t * 210} fill="none" stroke={accent} strokeWidth={3} strokeOpacity={(1 - t) * 0.55} />;
        })}
        {places.map((p, i) => {
          const d = interpolate(frame - (30 + i * 12), [0, 20], [0, 1], { ...clamp, easing: Easing.out(Easing.cubic) });
          const s = SLOTS[i];
          const x = PIN.x + (s.x - PIN.x) * d;
          const y = PIN.y + (s.y - PIN.y) * d;
          return d > 0 ? (
            <g key={p.name}>
              <line x1={PIN.x} y1={PIN.y} x2={x} y2={y} stroke={accent} strokeWidth={3} strokeDasharray="12 10" strokeOpacity={0.8} />
              <circle cx={x} cy={y} r={13} fill={CREAM} />
            </g>
          ) : null;
        })}
        <g transform={`translate(${PIN.x}, ${PIN.y - (1 - drop) * 260})`} opacity={Math.min(1, drop * 1.5)}>
          <path d="M0 0 C -26 -42 -52 -66 -52 -100 A 52 52 0 1 1 52 -100 C 52 -66 26 -42 0 0 Z" fill={accent} />
          <circle cx={0} cy={-100} r={20} fill={INK} />
        </g>
      </svg>
      {places.map((p, i) => (
        <div key={p.name} style={{ position: "absolute", left: SLOTS[i].x - 200, width: 400, top: SLOTS[i].y + (SLOTS[i].y < PIN.y ? -100 : 24), display: "flex", justifyContent: "center" }}>
          <Rise at={44 + i * 12} style={{ fontFamily: SANS, fontWeight: 700, fontSize: 27, color: CREAM, background: "rgba(11,9,6,.9)", border: `2px solid ${accent}66`, borderRadius: 40, padding: "9px 20px", textAlign: "center" }}>
            {p.name}{p.label ? <span style={{ color: accent }}> · {p.label}</span> : null}
          </Rise>
        </div>
      ))}
      <div style={{ position: "absolute", top: PIN.y + 24, left: 120, right: 120, display: "flex", justifyContent: "center" }}>
        <Rise at={22} style={{ fontFamily: SERIF, fontSize: 38, color: INK, background: accent, borderRadius: 10, padding: "6px 22px", textAlign: "center" }}>{reel.title}</Rise>
      </div>
      <Heading kicker="Location" title={reel.where || "Nearby"} />
      <div style={{ ...centre, top: 1505, fontFamily: SANS, fontSize: 24, color: "#A99F89" }}>Illustration only, not to scale</div>
    </Stage>
  );
};

const Amenities: React.FC<{ scene: AnimatedScene; reel: ReelProps }> = ({ scene, reel }) => {
  const accent = useAccent();
  const items = (scene.items || []).slice(0, 8);
  const gap = items.length > 6 ? 23 : 30;
  return (
    <Stage>
      <Heading kicker={`Life at ${reel.title}`} title="Amenities" />
      <div style={{ position: "absolute", top: 600, left: 140, right: 140 }}>
        {items.map((a, i) => (
          <Rise key={a} at={22 + i * 9} style={{ display: "flex", alignItems: "center", gap: 34, padding: `${gap}px 0`, borderBottom: `2px solid ${accent}30` }}>
            <div style={{ width: 18, height: 18, flexShrink: 0, background: accent, transform: "rotate(45deg)" }} />
            <div style={{ fontFamily: SANS, fontSize: 44, color: CREAM }}>{a}</div>
          </Rise>
        ))}
      </div>
    </Stage>
  );
};

/** Shown only when the price is in the project details and the user confirmed it. Counts up when it holds one plain number */
const Price: React.FC<{ scene: AnimatedScene; reel: ReelProps }> = ({ scene, reel }) => {
  const frame = useCurrentFrame();
  const accent = useAccent();
  const kicker = useKicker();
  const price = scene.price || "";
  const m = /^([^\d]*)(\d+(?:\.\d+)?)([^\d]*)$/.exec(price);
  let shown = price;
  if (m) {
    const t = interpolate(frame, [14, 58], [0, 1], { ...clamp, easing: Easing.out(Easing.cubic) });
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
  const frame = useCurrentFrame();
  const accent = useAccent();
  const t = interpolate(frame, [14, 54], [0, 1], { ...clamp, easing: Easing.out(Easing.cubic) });
  return (
    <Stage>
      <Heading kicker="At a glance" title={reel.title} />
      <div style={{ ...centre, top: 640 }}>
        {(scene.counters || []).map((c, i) => (
          <Rise key={c.label} at={18 + i * 10} style={{ marginBottom: 34 }}>
            <div style={serif(120, accent)}>{Math.round(c.value * t)}</div>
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
  const accent = useAccent();
  const c = reel.closing;
  return (
    <AbsoluteFill>
      <Footage scene={scene} dim={0.64} reverse />
      <div style={{ ...centre, top: 330, display: "flex", flexDirection: "column", alignItems: "center" }}>
        {c.logo && <Rise at={6}><Img src={staticFile(c.logo)} style={{ maxWidth: 360, maxHeight: 150, marginBottom: 36 }} /></Rise>}
        <Rise at={8} style={serif(fit(reel.title, 116), accent)}>{reel.title}</Rise>
        <div style={{ marginTop: 28, width: "100%" }}><Rule at={18} width={420} /></div>
        {(reel.homes || reel.where) && <Rise at={26} style={{ fontFamily: SANS, fontWeight: 700, fontSize: 42, marginTop: 30 }}>{[reel.homes, reel.where].filter(Boolean).join(" · ")}</Rise>}
        <Rise at={40} style={{ fontFamily: SANS, fontWeight: 700, fontSize: 46, color: INK, background: accent, borderRadius: 60, padding: "24px 56px", marginTop: 66 }}>{c.cta}</Rise>
        {c.contact && <Rise at={50} style={{ fontFamily: SANS, fontWeight: 700, fontSize: 52, marginTop: 40 }}>{c.contact}</Rise>}
        {c.company && <Rise at={58} style={{ fontFamily: SANS, fontSize: 32, marginTop: 36, color: "#D9CFB8" }}>{c.company}</Rise>}
        {c.rera && <Rise at={64} style={{ fontFamily: SANS, fontSize: 28, marginTop: 16, color: "#D9CFB8" }}>RERA No: {c.rera}</Rise>}
      </div>
      <div style={{ ...centre, top: 1440, fontFamily: SANS, fontSize: 22, color: "#CFC6B0", lineHeight: 1.5 }}>
        {c.notes.map((n) => <div key={n}>{n}</div>)}
      </div>
    </AbsoluteFill>
  );
};

const FadeIn: React.FC<{ on: boolean; children: React.ReactNode }> = ({ on, children }) => {
  const frame = useCurrentFrame();
  return <AbsoluteFill style={{ opacity: on ? interpolate(frame, [0, FADE], [0, 1], clamp) : 1 }}>{children}</AbsoluteFill>;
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
            : <Media scene={s} />;
          const next = reel.scenes[i + 1];
          return (
            <Sequence key={i} from={s.from} durationInFrames={s.frames}>
              <Leave.Provider value={next ? next.from - s.from : Number.MAX_SAFE_INTEGER}>
                <FadeIn on={i > 0}>{body}</FadeIn>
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
