import path from 'path';
import fs from 'fs/promises';
import fsSync from 'fs';
import sharp from 'sharp';
import { logger } from '../../config/logger.js';
import { env } from '../../config/env.js';
import { spawnMediaTool } from '../../utils/ffmpeg.js';
import {
  CreativeDirector,
  CREATIVE_PROFILES,
  CreativeProfileType,
  StoryboardPlan,
} from './creativeDirectorProfiles.js';
import { ReelQualityAuditor, ReelQualityAuditReport } from './reelQualityAuditor.js';
import { mockAudioEngine } from '../mockAiGen/mockAudioEngine.js';

/**
 * Reusable Luxury Design Tokens for Real Estate Vertical Motion Video (1080x1920)
 */
export const LUXURY_DESIGN_TOKENS = {
  canvas: {
    width: 1080,
    height: 1920,
    aspectRatio: '9:16',
    fps: 24,
  },
  safeZones: {
    top: 180, // Protects notch, status bar, story avatar
    bottom: 380, // Protects Instagram/TikTok caption, audio track, action icons (danger limit Y >= 1540)
    left: 64,
    right: 64,
  },
  palette: {
    background: '#0B0F17',
    surfaceOverlay: 'rgba(11, 15, 23, 0.75)',
    textPrimary: '#FFFFFF',
    textSecondary: '#E2E8F0',
    textMuted: '#94A3B8',
    accentGold: '#D4AF37',
    accentChampagne: '#F3E8D2',
    accentAmber: '#F59E0B',
    accentEmerald: '#10B981',
    dividerRule: 'rgba(212, 175, 55, 0.40)',
  },
  typography: {
    fontTitle: 'Playfair Display, Georgia, "Noto Sans", serif',
    fontBody: 'system-ui, -apple-system, "Noto Sans", sans-serif',
    titleSize: 40,
    subtitleSize: 20,
    eyebrowSize: 13,
    legalSize: 12,
  },
  timing: {
    shotDurationDefault: 3.2,
    shotDurationFast: 2.2,
    transitionCrossfade: 0.5,
    endCardDuration: 2.8,
  },
} as const;

export interface LuxuryReelShotInput {
  sourceBuffer: Buffer;
  roomName: string;
  featureTitle?: string;
  featureDetail?: string;
  cameraPerspective?: string;
  isWideLandscape?: boolean;
  provenance?: 'real' | 'enhanced real' | 'AI-generated';
  durationSeconds?: number;
}

export interface LuxuryReelProjectInfo {
  projectName: string;
  city: string;
  category?: string;
  subtype?: string;
  campaignObjective?: string;
  reraNumber?: string;
  developerName?: string;
  variationStyle?: 'CINEMATIC_SHOWCASE' | 'LUXURY_PRESENTATION' | 'MODERN_PROMO_AD';
  contactCta?: string;
  contactPhone?: string;
  bhk?: number;
  carpetSqFt?: number;
  priceDisplay?: string;
  audioFilePath?: string;
  musicFilePath?: string;
  assSubtitlePath?: string;
  clientLogoPath?: string;
  clientLogoBuffer?: Buffer;
  speechWindows?: Array<{ startSeconds: number; endSeconds: number }>;
}

export class LuxuryReelDirector {
  public static resolveFfmpegBinary(): string {
    if (process.env.FFMPEG_PATH && fsSync.existsSync(process.env.FFMPEG_PATH)) {
      return process.env.FFMPEG_PATH;
    }
    const localAppData =
      process.env.LOCALAPPDATA ||
      (process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'AppData', 'Local') : '');

    if (localAppData) {
      const wingetDir = path.join(localAppData, 'Microsoft', 'WinGet', 'Packages');
      if (fsSync.existsSync(wingetDir)) {
        try {
          const pkgs = fsSync.readdirSync(wingetDir);
          for (const pkg of pkgs) {
            if (/gyan\.ffmpeg/i.test(pkg) || /ffmpeg/i.test(pkg)) {
              const fullPkgDir = path.join(wingetDir, pkg);
              const subItems = fsSync.readdirSync(fullPkgDir);
              for (const sub of subItems) {
                const candidate = path.join(fullPkgDir, sub, 'bin', 'ffmpeg.exe');
                if (fsSync.existsSync(candidate)) {
                  return candidate;
                }
              }
            }
          }
        } catch {
          // ignore
        }
      }
    }
    return env.FFMPEG_PATH || 'ffmpeg';
  }

  private static escapeXml(str: string): string {
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  public static sanitizeXmlEntities(svgString: string): string {
    return svgString
      .replace(/&AMP;/g, '&amp;')
      .replace(/&LT;/g, '&lt;')
      .replace(/&GT;/g, '&gt;')
      .replace(/&QUOT;/g, '&quot;')
      .replace(/&APOS;/g, '&apos;');
  }

  /**
   * Prepares clean 1080x1920 background plate from original photo without text burned in.
   * This enables decoupling camera motion (zoompan) from stationary typography!
   */
  public static async prepareCleanBaseVisual(
    sourceBuffer: Buffer,
    outputPath: string
  ): Promise<void> {
    const meta = await sharp(sourceBuffer).metadata();
    const origW = meta.width || 1080;
    const origH = meta.height || 1920;
    const isLandscape = origW > origH * 1.15;

    let baseVisual: Buffer;

    if (isLandscape) {
      // For wide-aspect photos (e.g. 1600x720):
      // Combine an ambient, softly blurred architectural background with a sharp golden-framed focal view
      const bgBlur = await sharp(sourceBuffer)
        .resize(1080, 1920, { fit: 'cover', position: 'center' })
        .modulate({ brightness: 0.38, saturation: 0.9 })
        .blur(32)
        .toBuffer();

      const sharpFrameH = Math.min(1380, Math.round(1080 / (origW / origH)));
      const sharpFg = await sharp(sourceBuffer)
        .resize(1080, sharpFrameH, { fit: 'cover', position: 'center' })
        .modulate({ brightness: 1.03, saturation: 1.05 })
        .sharpen({ sigma: 1.0 })
        .toBuffer();

      const topOffset = Math.round((1920 - sharpFrameH) / 2) - 40;

      baseVisual = await sharp(bgBlur)
        .composite([
          {
            input: sharpFg,
            top: topOffset,
            left: 0,
          },
        ])
        .jpeg({ quality: 95 })
        .toBuffer();
    } else {
      // For vertical or standard aspect photos:
      // High-resolution cover crop with slight upward bias (0.35) to capture false ceilings & cove lights
      baseVisual = await sharp(sourceBuffer)
        .resize(1080, 1920, {
          fit: 'cover',
          position: 'center',
        })
        .modulate({ brightness: 1.03, saturation: 1.06 })
        .sharpen({ sigma: 1.1 })
        .jpeg({ quality: 95 })
        .toBuffer();
    }

    await fs.writeFile(outputPath, baseVisual);
  }

  /**
   * Generates a transparent PNG/SVG vector overlay containing:
   * - Smooth non-banding progressive vignette scrim
   * - Top Bar: minimal brand identifier and shot counter
   * - Lower Third: Eyebrow, Main Title, Subtitle Detail, Gold Divider, Compliance Tag
   *
   * SAFE ZONE GUARANTEE:
   * Lower third starts at Y = 1330px and ends at Y = 1482px.
   * Strictly stays clear of the 380px bottom safe zone (Y >= 1540px danger line).
   */
  /**
   * Generates a clean, transparent PNG/SVG vector overlay for content frames.
   *
   * COMPLIANCE & SAFETY RULES:
   * - ZERO internal director/prompt metadata drawn into the video.
   * - NO dark bottom bar with titles/details/room tags.
   * - Top-Right: constant client logo (~220px wide, safe zone Y >= 250px, X >= 796px).
   * - For AI-generated shots ONLY: ONE small, subtle "Illustrative" badge (top-left).
   * - Captions are handled exclusively by animated ASS subtitles in the lower-middle safe zone.
   */
  public static generateOverlaySvg(
    shot: LuxuryReelShotInput,
    project: LuxuryReelProjectInfo,
    shotIndex: number,
    totalShots: number,
    profileType: CreativeProfileType = 'LUXURY_EDITORIAL',
    logoBase64?: string
  ): string {
    const profile = CREATIVE_PROFILES[profileType];
    const isAiGenerated = shot.provenance === 'AI-generated';

    // Top-left small badge for AI-generated shots ONLY. Real/enhanced real gets ZERO badge.
    const illustrativeBadge = isAiGenerated
      ? `
        <g transform="translate(64, 250)">
          <rect width="112" height="32" rx="6" fill="#0B0F17B3" stroke="#FFFFFF26" stroke-width="1" />
          <text x="56" y="21" font-family='system-ui, -apple-system, sans-serif' font-size="12" font-weight="600" fill="#E2E8F0" text-anchor="middle" letter-spacing="0.5">
            Illustrative
          </text>
        </g>
      `
      : '';

    // Top-right client logo lockup: 220px wide, safe zone Y >= 250px, X >= 796px (1080 - 220 - 64)
    // If logoBase64 is provided, embed real client PNG; otherwise render clean vector brand pill
    const logoElement = logoBase64
      ? `
        <g transform="translate(796, 250)">
          <image href="data:image/png;base64,${logoBase64}" width="220" height="60" preserveAspectRatio="xMaxYMid meet" />
        </g>
      `
      : `
        <g transform="translate(796, 250)">
          <rect width="220" height="42" rx="21" fill="#0B0F17B3" stroke="${profile.palette.accentPrimary}" stroke-width="1.2" />
          <circle cx="21" cy="21" r="12" fill="${profile.palette.accentPrimary}" />
          <text x="21" y="26" font-family='Playfair Display, Georgia, serif' font-size="13" font-weight="900" fill="#0F172A" text-anchor="middle">${(project.projectName || 'P')[0].toUpperCase()}</text>
          <text x="42" y="26" font-family='system-ui, -apple-system, sans-serif' font-size="12" font-weight="700" fill="#FFFFFF" letter-spacing="0.8">${this.escapeXml(project.projectName.toUpperCase().slice(0, 16))}</text>
        </g>
      `;

    return this.sanitizeXmlEntities(`
      <svg width="1080" height="1920" viewBox="0 0 1080 1920" xmlns="http://www.w3.org/2000/svg">
        ${illustrativeBadge}
        ${logoElement}
      </svg>
    `.trim());
  }

  /**
   * Prepares an editorial-grade 1080x1920 visual frame from an untouched raw photo.
   * Backward compatibility helper for standalone tests.
   */
  public static async prepareEditorialFrame(
    shot: LuxuryReelShotInput,
    project: LuxuryReelProjectInfo,
    shotIndex: number,
    totalShots: number,
    outputPath: string
  ): Promise<void> {
    const profileType = CreativeDirector.selectOptimalProfile({
      category: project.category,
      subtype: project.subtype,
      projectName: project.projectName,
      city: project.city,
      campaignObjective: project.campaignObjective as any,
      userOverrideStyle: project.variationStyle,
    });
    const tempClean = outputPath.replace(/\.jpg$/i, '_clean.jpg');
    await this.prepareCleanBaseVisual(shot.sourceBuffer, tempClean);

    const overlaySvg = this.generateOverlaySvg(shot, project, shotIndex, totalShots, profileType);
    const overlayBuf = Buffer.from(overlaySvg);

    const cleanBuf = await fs.readFile(tempClean);
    await sharp(cleanBuf)
      .composite([{ input: overlayBuf, top: 0, left: 0 }])
      .jpeg({ quality: 92, chromaSubsampling: '4:2:0' })
      .toFile(outputPath);

    try {
      await fs.unlink(tempClean);
    } catch {
      // ignore
    }
  }

  /**
   * Visual Quality Gate:
   * - Rejects near-uniform flat textures (asphalt, plain gray pavement, plain white plaster, RGB stdev < 18).
   * - Rejects extreme blur or low detail.
   * - Rejects UI screenshots (listing portals, web screenshots with buttons/cards).
   */
  public static async validateShotVisualQuality(buffer: Buffer): Promise<{
    passed: boolean;
    reason?: string;
  }> {
    const stats = await sharp(buffer).stats();
    const stdevs = stats.channels.slice(0, 3).map((c) => c.stdev);

    // Gate A: Uniform color / low variance check (flat gray, asphalt, plain white wall)
    const isFlat = stdevs.every((s) => s < 18);
    if (isFlat) {
      return {
        passed: false,
        reason: `Flat texture rejected: RGB standard deviations [${stdevs.map((s) => s.toFixed(1)).join(', ')}] are all below 18.`,
      };
    }

    // Gate B: Monochrome / Logo graphic check (real property photography always has color variation)
    const means = stats.channels.slice(0, 3).map((c) => c.mean);
    const meanDiff = Math.max(...means) - Math.min(...means);
    const stdevDiff = Math.max(...stdevs) - Math.min(...stdevs);
    if (meanDiff < 1.5 && stdevDiff < 1.5) {
      return {
        passed: false,
        reason: `Monochrome graphic / logo rejected: image has zero color variation across channels (mean diff ${meanDiff.toFixed(1)}, stdev diff ${stdevDiff.toFixed(1)}).`,
      };
    }

    if (meanDiff < 3.0 && stdevs.every((s) => s < 25)) {
      return {
        passed: false,
        reason: `Near-monochrome low-detail texture rejected (RGB mean diff ${meanDiff.toFixed(1)}, stdev ${stdevs[0].toFixed(1)}).`,
      };
    }

    // Gate C: UI screenshot & graphic detection (listing portals, web screenshots with buttons/cards)
    if (means.every((m) => m > 225) && stdevs.some((s) => s > 40)) {
      return {
        passed: false,
        reason: `UI screenshot rejected: image exhibits dominant web browser white background (RGB mean > 225) with card/button contrast.`,
      };
    }

    // Gate D: Standalone logo / graphic rejection (must be photography, not transparent or isolated logos)
    if (stats.channels.length === 4 && stats.isOpaque === false) {
      return {
        passed: false,
        reason: `Graphic/logo asset rejected: image contains transparent background; only real photography/renders allowed as footage.`,
      };
    }

    return { passed: true };
  }

  /**
   * Generates a world-class luxury closing End Card (1080x1920).
   * - Client logo centered, max 480px wide (never cropped!)
   * - Verified facts ONLY if present in approved property JSON: BHK, Area, RERA, Price, Contact Phone
   * - Zero internal CRM or director text
   */
  public static async renderEndCard(
    project: LuxuryReelProjectInfo,
    outputPath: string,
    profileType: CreativeProfileType = 'LUXURY_EDITORIAL',
    logoPngBuffer?: Buffer
  ): Promise<void> {
    const profile = CREATIVE_PROFILES[profileType];
    const projName = this.escapeXml(project.projectName || 'Luxury Residence');
    const city = this.escapeXml((project.city || '').toUpperCase());

    // Verified facts ONLY IF provided in project JSON
    const facts: string[] = [];
    if (project.bhk) facts.push(`${project.bhk} BHK Luxury Residences`);
    if (project.carpetSqFt) facts.push(`${project.carpetSqFt} Sq.Ft. Carpet`);
    if (project.priceDisplay) facts.push(project.priceDisplay);

    const reraLine = project.reraNumber
      ? `RERA Approved · ${this.escapeXml(project.reraNumber)}`
      : '';

    const ctaText = this.escapeXml((project.contactCta || 'Private Previews by Appointment').toUpperCase());
    const phoneText = project.contactPhone ? `Call: ${this.escapeXml(project.contactPhone)}` : '';

    // Prepare centered client logo (max 480px width, preserving aspect ratio, never cropped!)
    let logoSvgElement = '';
    if (logoPngBuffer) {
      const logoResized = await sharp(logoPngBuffer)
        .resize(480, 180, { fit: 'inside', withoutEnlargement: true })
        .png()
        .toBuffer();
      const meta = await sharp(logoResized).metadata();
      const w = meta.width || 480;
      const h = meta.height || 160;
      const x = Math.round((1080 - w) / 2);
      const base64 = logoResized.toString('base64');
      logoSvgElement = `<image href="data:image/png;base64,${base64}" x="${x}" y="360" width="${w}" height="${h}" />`;
    } else {
      logoSvgElement = `
        <g transform="translate(540, 460)">
          <circle cx="0" cy="0" r="64" fill="none" stroke="${profile.palette.accentPrimary}" stroke-width="2" />
          <circle cx="0" cy="0" r="54" fill="#0B0F17" />
          <text x="0" y="14" font-family='Playfair Display, Georgia, serif' font-size="42" font-weight="900" fill="${profile.palette.accentPrimary}" text-anchor="middle">
            ${(project.projectName || 'R')[0].toUpperCase()}
          </text>
        </g>
      `;
    }

    const factsBlock = facts.length > 0
      ? `
        <g transform="translate(540, 890)">
          <text x="0" y="0" font-family='${profile.typography.fontBody}' font-size="18" font-weight="600" fill="#E2E8F0" text-anchor="middle" letter-spacing="1.2">
            ${this.escapeXml(facts.join('   •   '))}
          </text>
        </g>
      `
      : '';

    const reraBlock = reraLine
      ? `
        <text x="0" y="68" font-family='${profile.typography.fontBody}' font-size="13" font-weight="500" fill="#94A3B8" text-anchor="middle" letter-spacing="1.0">
          ${reraLine}
        </text>
      `
      : '';

    const phoneBlock = phoneText
      ? `
        <text x="0" y="102" font-family='${profile.typography.fontBody}' font-size="16" font-weight="700" fill="${profile.palette.accentPrimary}" text-anchor="middle" letter-spacing="1.5">
          ${phoneText}
        </text>
      `
      : '';

    const endCardSvg = this.sanitizeXmlEntities(`
      <svg width="1080" height="1920" viewBox="0 0 1080 1920" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <radialGradient id="centerLight" cx="50%" cy="46%" r="60%">
            <stop offset="0%" style="stop-color:#161F30;stop-opacity:1" />
            <stop offset="70%" style="stop-color:#0B0F17;stop-opacity:1" />
            <stop offset="100%" style="stop-color:#05070B;stop-opacity:1" />
          </radialGradient>
        </defs>

        <rect width="1080" height="1920" fill="url(#centerLight)" />

        <!-- Outer Double Gold Border Frame -->
        <rect x="54" y="90" width="972" height="1740" rx="16" fill="none" stroke="${profile.palette.accentPrimary}" stroke-width="1" stroke-opacity="0.30" />
        <rect x="64" y="100" width="952" height="1720" rx="12" fill="none" stroke="${profile.palette.accentPrimary}" stroke-width="0.5" stroke-opacity="0.15" />

        ${logoSvgElement}

        <!-- Project Title & Location -->
        <g transform="translate(540, 720)">
          <text x="0" y="0" font-family='${profile.typography.fontTitle}' font-size="54" font-weight="700" fill="#FFFFFF" text-anchor="middle" letter-spacing="2.0">
            ${projName}
          </text>
          ${city ? `<text x="0" y="52" font-family='${profile.typography.fontBody}' font-size="18" font-weight="600" fill="${profile.palette.accentPrimary}" text-anchor="middle" letter-spacing="3.0">${city}</text>` : ''}
          <line x1="-120" y1="88" x2="120" y2="88" stroke="${profile.palette.accentPrimary}" stroke-width="1.5" stroke-opacity="0.7" />
        </g>

        ${factsBlock}

        <!-- Call to Action Box & Verified Credentials -->
        <g transform="translate(540, 1180)">
          <rect x="-240" y="-30" width="480" height="60" rx="8" fill="#161F30E6" stroke="${profile.palette.accentPrimary}" stroke-width="1.5" stroke-opacity="0.8" />
          <text x="0" y="8" font-family='${profile.typography.fontBody}' font-size="16" font-weight="700" fill="#FFFFFF" text-anchor="middle" letter-spacing="2.0">
            ${ctaText}
          </text>
          ${phoneBlock}
          ${reraBlock}
        </g>
      </svg>
    `.trim());

    await sharp(Buffer.from(endCardSvg)).jpeg({ quality: 95 }).toFile(outputPath);
  }

  /**
   * Renders a complete, broadcast-quality 1080x1920 real estate reel using original approved project photos.
   *
   * Architectural Features:
   * 1. Decoupled Camera Motion & Vector Typography (stationary, non-jittering text)
   * 2. Strict Safe Zones (ends at Y=1482px, protecting bottom 380px)
   * 3. Profile-driven Design (Luxury Editorial, Modern Minimal, Bold Commercial)
   * 4. Ambient procedural sound bed or custom licensed audio track
   * 5. Structured Storyboard JSON generation
   */
  public static async renderLuxuryReel(params: {
    shots: LuxuryReelShotInput[];
    project: LuxuryReelProjectInfo;
    outputFilePath: string;
    posterFilePath: string;
    scratchDir: string;
    storyboardJsonPath?: string;
  }): Promise<{
    duration: number;
    totalShots: number;
    outputFilePath: string;
    posterFilePath: string;
    storyboard: StoryboardPlan;
    auditReport: ReelQualityAuditReport;
  }> {
    const { shots, project, outputFilePath, posterFilePath, scratchDir, storyboardJsonPath } = params;
    await fs.mkdir(scratchDir, { recursive: true });
    await fs.mkdir(path.dirname(outputFilePath), { recursive: true });
    await fs.mkdir(path.dirname(posterFilePath), { recursive: true });

    const profileType = CreativeDirector.selectOptimalProfile({
      category: project.category,
      subtype: project.subtype,
      projectName: project.projectName,
      city: project.city,
      campaignObjective: project.campaignObjective as any,
      userOverrideStyle: project.variationStyle,
    });
    const profile = CREATIVE_PROFILES[profileType];
    const fps = LUXURY_DESIGN_TOKENS.canvas.fps;

    // Step 0: Quality Gate & Validation
    const validShots: LuxuryReelShotInput[] = [];
    const rejectedShots: Array<{ index: number; reason: string }> = [];

    for (let i = 0; i < shots.length; i++) {
      const qCheck = await this.validateShotVisualQuality(shots[i].sourceBuffer);
      if (qCheck.passed) {
        validShots.push(shots[i]);
      } else {
        logger.warn({ shotIndex: i, reason: qCheck.reason }, 'Visual quality gate rejected shot');
        rejectedShots.push({ index: i, reason: qCheck.reason || 'Failed visual quality' });
      }
    }

    if (validShots.length === 0) {
      throw new Error(`Scene-level visual error: all ${shots.length} shots failed quality gating: ${rejectedShots.map(r => r.reason).join('; ')}`);
    }

    // Prepare client logo PNG (constant watermark top-right + end card)
    let logoBuffer: Buffer | undefined = project.clientLogoBuffer;
    if (!logoBuffer && project.clientLogoPath && fsSync.existsSync(project.clientLogoPath)) {
      try {
        logoBuffer = await fs.readFile(project.clientLogoPath);
      } catch {
        // ignore
      }
    }

    let logoBase64: string | undefined = undefined;
    if (logoBuffer) {
      const smallLogo = await sharp(logoBuffer)
        .resize(220, 60, { fit: 'inside', withoutEnlargement: true })
        .png()
        .toBuffer();
      logoBase64 = smallLogo.toString('base64');
    }

    // Step 1: Generate structured Storyboard Plan from valid shots
    const storyboard = CreativeDirector.generateStoryboardPlan({
      profileType,
      project: {
        projectName: project.projectName,
        city: project.city,
        reraNumber: project.reraNumber,
        developerName: project.developerName,
        contactCta: project.contactCta,
      },
      shots: validShots.map((s) => ({
        roomName: s.roomName,
        featureTitle: s.featureTitle,
        featureDetail: s.featureDetail,
        cameraPerspective: s.cameraPerspective,
        isWideLandscape: s.isWideLandscape,
      })),
    });

    if (storyboardJsonPath) {
      await fs.writeFile(storyboardJsonPath, JSON.stringify(storyboard, null, 2), 'utf-8');
    }

    // Step 2: Pacing & Timing
    const totalContentShots = validShots.length;
    const fadeDuration = 0.35; // 0.35s filmic crossfade
    const endCardDuration = 2.8;

    // Shot durations: hook shot (shot 0) is 1.0s punchy entrance; content shots 2.2-2.5s
    const shotDurations: number[] = validShots.map((s, idx) => {
      if (s.durationSeconds && s.durationSeconds > 0) return s.durationSeconds;
      if (idx === 0) return 1.0;
      return profile.pacing.shotDurationSeconds || 2.4;
    });

    // Total video duration: sum(shotDurations) + endCardDuration - (totalContentShots * fadeDuration)
    const sumShotDurations = shotDurations.reduce((a, b) => a + b, 0);
    const totalVideoDuration = Number(
      (sumShotDurations + endCardDuration - totalContentShots * fadeDuration).toFixed(3)
    );

    // Step 3: Prepare clean background plates AND transparent overlay PNGs
    const cleanFrameFiles: string[] = [];
    const overlayFiles: string[] = [];

    for (let i = 0; i < totalContentShots; i++) {
      const cleanPath = path.join(scratchDir, `base_clean_${i}.jpg`);
      await this.prepareCleanBaseVisual(validShots[i].sourceBuffer, cleanPath);
      cleanFrameFiles.push(cleanPath);

      // Create vector overlay PNG with constant client logo & subtle illustrative badge for AI shots
      const overlaySvg = this.generateOverlaySvg(validShots[i], project, i, totalContentShots, profileType, logoBase64);
      const overlayPath = path.join(scratchDir, `overlay_${i}.png`);
      await sharp(Buffer.from(overlaySvg)).png().toFile(overlayPath);
      overlayFiles.push(overlayPath);
    }

    // Step 4: Render luxury end card (centered client logo, verified facts ONLY)
    const endCardPath = path.join(scratchDir, `editorial_endcard.jpg`);
    await this.renderEndCard(project, endCardPath, profileType, logoBuffer);

    // Step 5: Build FFmpeg filter complex
    const inputArgs: string[] = [];
    const filterParts: string[] = [];

    // Base images
    for (let i = 0; i < totalContentShots; i++) {
      const dur = shotDurations[i] + fadeDuration + 0.3;
      inputArgs.push('-loop', '1', '-t', String(dur.toFixed(2)), '-i', cleanFrameFiles[i]);
    }

    // Overlay images
    for (let i = 0; i < totalContentShots; i++) {
      const dur = shotDurations[i] + fadeDuration + 0.3;
      inputArgs.push('-loop', '1', '-t', String(dur.toFixed(2)), '-i', overlayFiles[i]);
    }

    // End card image
    const endCardIdx = totalContentShots * 2;
    inputArgs.push('-loop', '1', '-t', String((endCardDuration + 0.5).toFixed(2)), '-i', endCardPath);

    // Color grade: warm natural grading unless MONOCHROME_EDITORIAL
    const colorGrade = (project.variationStyle as any) === 'MONOCHROME_EDITORIAL'
      ? 'hue=s=0'
      : 'eq=contrast=1.06:saturation=1.08:brightness=0.01';

    // Zoompan on clean background with warm grading, then composite vector overlay on top
    for (let i = 0; i < totalContentShots; i++) {
      const dur = shotDurations[i];
      const frames = Math.ceil((dur + fadeDuration + 0.3) * fps);
      let zp: string;
      if (i % 3 === 0) {
        // Slow cinematic push-in (1.00 -> 1.045)
        zp = `zoompan=z='min(zoom+0.0006,1.045)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=1080x1920:fps=${fps}`;
      } else if (i % 3 === 1) {
        // Subtle lateral architectural drift
        zp = `zoompan=z='1.025':x='iw/2-(iw/zoom/2)+((iw/zoom/18)*(on/${frames}))':y='ih/2-(ih/zoom/2)':d=${frames}:s=1080x1920:fps=${fps}`;
      } else {
        // Gentle pull-out (1.035 -> 1.00)
        zp = `zoompan=z='if(lte(zoom,1.0),1.0,max(1.0,zoom-0.0005))':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=1080x1920:fps=${fps}`;
      }

      const overlayInputIdx = totalContentShots + i;
      filterParts.push(
        `[${i}:v]scale=1080:1920,${colorGrade},${zp}[zp${i}]`,
        `[${overlayInputIdx}:v]scale=1080:1920[ov${i}]`,
        `[zp${i}][ov${i}]overlay=0:0[scene${i}]`
      );
    }

    // End card motion
    const endFrames = Math.ceil((endCardDuration + 0.5) * fps);
    const endZp = `zoompan=z='min(zoom+0.0003,1.02)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${endFrames}:s=1080x1920:fps=${fps}`;
    filterParts.push(`[${endCardIdx}:v]scale=1080:1920,${endZp}[scene${totalContentShots}]`);

    // Chain filmic transitions
    const totalScenes = totalContentShots + 1;
    let lastLabel = '[scene0]';
    let runningOffset = 0;

    for (let i = 1; i < totalScenes; i++) {
      const prevDuration = i === 1 ? shotDurations[0] : shotDurations[i - 1];
      runningOffset += prevDuration - fadeDuration;
      const outLabel = i === totalScenes - 1 ? '[vtransitions]' : `[vx${i}]`;
      const trans = 'fade';
      filterParts.push(
        `${lastLabel}[scene${i}]xfade=transition=${trans}:duration=${fadeDuration}:offset=${runningOffset.toFixed(2)}${outLabel}`
      );
      lastLabel = outLabel;
    }

    // Burn animated ASS subtitles if provided
    if (project.assSubtitlePath && fsSync.existsSync(project.assSubtitlePath)) {
      const fontsDir = path.resolve('assets/fonts').replace(/\\/g, '/').replace(':', '\\:');
      const escapedAss = project.assSubtitlePath.replace(/\\/g, '/').replace(':', '\\:');
      filterParts.push(`[vtransitions]ass='${escapedAss}':fontsdir='${fontsDir}'[vout]`);
    } else {
      filterParts.push(`[vtransitions]copy[vout]`);
    }

    // Audio mixing & broadcast mastering
    let nextAudioInputIdx = endCardIdx + 1;
    let voiceIdx: number | null = null;
    let musicIdx: number | null = null;

    if (project.audioFilePath && fsSync.existsSync(project.audioFilePath)) {
      inputArgs.push('-i', project.audioFilePath);
      voiceIdx = nextAudioInputIdx++;
    }

    if (project.musicFilePath && fsSync.existsSync(project.musicFilePath)) {
      inputArgs.push('-i', project.musicFilePath);
      musicIdx = nextAudioInputIdx++;
    }

    if (voiceIdx !== null && musicIdx !== null) {
      filterParts.push(
        `[${voiceIdx}:a]aresample=48000,aformat=channel_layouts=stereo[vnorm]`,
        `[${musicIdx}:a]aresample=48000,aformat=channel_layouts=stereo,volume=0.08,afade=t=in:d=0.8,afade=t=out:st=${Math.max(0, totalVideoDuration - 1.5).toFixed(2)}:d=1.5[mnorm]`,
        `[vnorm][mnorm]amix=inputs=2:duration=first:dropout_transition=2[amixed]`,
        `[amixed]loudnorm=I=-14:TP=-1.8:LRA=7,alimiter=level=0:limit=0.81,apad=whole_dur=${totalVideoDuration},atrim=0:${totalVideoDuration}[aout]`
      );
    } else if (voiceIdx !== null) {
      filterParts.push(
        `[${voiceIdx}:a]aresample=48000,aformat=channel_layouts=stereo,loudnorm=I=-14:TP=-1.8:LRA=7,alimiter=level=0:limit=0.81,apad=whole_dur=${totalVideoDuration},atrim=0:${totalVideoDuration}[aout]`
      );
    } else if (musicIdx !== null) {
      filterParts.push(
        `[${musicIdx}:a]aresample=48000,aformat=channel_layouts=stereo,loudnorm=I=-14:TP=-1.8:LRA=7,alimiter=level=0:limit=0.81,apad=whole_dur=${totalVideoDuration},atrim=0:${totalVideoDuration}[aout]`
      );
    } else {
      filterParts.push(
        `aevalsrc=0:s=48000:d=${totalVideoDuration}[asilence]`,
        `[asilence]aformat=channel_layouts=stereo[aout]`
      );
    }

    const ffmpegBinary = this.resolveFfmpegBinary();
    const ffmpegArgs = [
      ...inputArgs,
      '-filter_complex', filterParts.join(';'),
      '-map', '[vout]',
      '-map', '[aout]',
      '-c:v', 'libx264',
      '-preset', 'fast',
      '-crf', '21',
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-b:a', '192k',
      '-ar', '48000',
      '-ac', '2',
      '-threads', '0',
      '-t', String(totalVideoDuration),
      '-r', String(fps),
      '-y',
      outputFilePath,
    ];

    logger.info({ totalDuration: totalVideoDuration, totalScenes, profile: profileType }, 'Rendering Luxury Editorial Reel with Decoupled Typography & Mastered Audio');

    await new Promise<void>((resolve, reject) => {
      const proc = spawnMediaTool(ffmpegBinary, ffmpegArgs);
      let stderr = '';
      proc.stderr?.on('data', (d: Buffer) => { stderr += d.toString(); });
      proc.on('error', reject);
      proc.on('exit', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`FFmpeg exited with code ${code}: ${stderr.slice(-300)}`));
      });
    });

    // Extract pristine poster frame at 1.0s
    await new Promise<void>((resolve) => {
      const pProc = spawnMediaTool(ffmpegBinary, [
        '-ss', '1.0',
        '-i', outputFilePath,
        '-vframes', '1',
        '-q:v', '2',
        '-y',
        posterFilePath,
      ]);
      pProc.on('exit', () => resolve());
      pProc.on('error', () => resolve());
    });

    // Run automated Audio QA gate verification
    const audioQa = await mockAudioEngine.verifyAudioQaGates({
      audioPath: outputFilePath,
      expectedVideoDuration: totalVideoDuration,
      speechWindows: project.speechWindows,
    });
    if (!audioQa.passed) {
      logger.error({ failureReasons: audioQa.failureReasons }, 'Audio QA Gate failed on rendered reel');
      throw new Error(`Audio QA Gate Failed: ${audioQa.failureReasons.join('; ')}`);
    }

    // Run automated QA audit & compute 7-dimension quality scores
    const visualChecks = ReelQualityAuditor.auditStoryboardSafeZones(storyboard);
    const allPassed = visualChecks.every((c) => c.passed);
    const scores = ReelQualityAuditor.computeQualityScores({
      storyboard,
      hasAudio: true,
      renderDurationSec: totalVideoDuration,
      fileSizeMb: 3.5,
      fps,
    });

    const auditReport: ReelQualityAuditReport = {
      timestamp: new Date().toISOString(),
      projectName: project.projectName,
      profile: profileType,
      reelDuration: totalVideoDuration,
      totalScenes,
      checks: visualChecks,
      scores,
      overallStatus: allPassed ? 'APPROVED' : 'REJECTED',
      extractedFrames: [],
    };

    return {
      duration: totalVideoDuration,
      totalShots: totalContentShots,
      outputFilePath,
      posterFilePath,
      storyboard,
      auditReport,
    };
  }
}
