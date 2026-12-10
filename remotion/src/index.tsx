import React from "react";
import { Composition, registerRoot } from "remotion";
import { Reel } from "./Reel";
import type { ReelProps } from "./types";

const empty: ReelProps = { fps: 30, durationInFrames: 30, template: "dark-gold", accent: "#E3BD6E", title: "", scenes: [], closing: { cta: "", notes: [] } };

registerRoot(() => (
  <Composition
    id="Reel"
    component={Reel as unknown as React.FC<Record<string, unknown>>}
    defaultProps={empty as unknown as Record<string, unknown>}
    width={1080}
    height={1920}
    fps={30}
    durationInFrames={30}
    calculateMetadata={({ props }) => ({ fps: (props as unknown as ReelProps).fps, durationInFrames: (props as unknown as ReelProps).durationInFrames })}
  />
));
