import fsp from 'fs/promises';
import path from 'path';
import sharp from 'sharp';

/**
 * Scenes that are drawn, not filmed: an animated "where is it" map and an animated "facts" card.
 * Everything shown comes from the client's own project details (brief / typed places). Nothing is invented:
 *  - no coordinates exist, so the map is a schematic and says "not to scale";
 *  - lines show the distance the developer gave, they are NOT roads or routes;
 *  - numbers are only animated when the details hold a plain number.
 * No external map tiles are used, so there is no third-party map licence or attribution to carry.
 */

export interface PlaceOption {
  id: string;
  name: string;
  km: number | null;
  /** Text as it is shown, e.g. "13 km" */
  label: string;
  source: 'details' | 'typed';
}

const KM_UNITS: Record<string, number> = { km: 1, kms: 1, kilometre: 1, kilometres: 1, kilometer: 1, kilometers: 1, m: 0.001, meter: 0.001, meters: 0.001, metre: 0.001, metres: 0.001 };

/** "13 km" / "800 m" / {value:2,unit:'km'} → kilometres, or null when it cannot be read as a distance */
export function parseKm(input: unknown): number | null {
  if (input && typeof input === 'object') {
    const o = input as { value?: unknown; unit?: unknown };
    const v = Number(o.value);
    const f = KM_UNITS[String(o.unit || '').toLowerCase()];
    return Number.isFinite(v) && f ? v * f : null;
  }
  const m = /^\s*(?:approx\.?|approximately|about|~)?\s*(\d+(?:[.,]\d+)?)\s*([a-z]+)\.?\s*$/i.exec(String(input ?? ''));
  if (!m) return null;
  const f = KM_UNITS[m[2].toLowerCase()];
  const v = Number(m[1].replace(',', '.'));
  return f && Number.isFinite(v) ? v * f : null;
}

const kmLabel = (km: number) => (km < 1 ? `${Math.round(km * 1000)} m` : `${Number.isInteger(km) ? km : km.toFixed(1)} km`);

interface ProjectLike {
  brief?: Record<string, unknown> | null;
  places?: Array<{ name?: string; distance?: { value?: number; unit?: string } }> | null;
}

/** Places the client gave: from the written details; the typed Map places only when the details name none. Only places with a readable distance. */
export function placeOptions(project: ProjectLike): PlaceOption[] {
  const out: PlaceOption[] = [];
  const brief = (project.brief || {}) as { nearbyPlaces?: Array<{ name?: string; distance?: string | null }> };
  (brief.nearbyPlaces || []).forEach((p, i) => {
    const km = parseKm(p.distance);
    if (p.name?.trim() && km !== null) out.push({ id: `details:${i}`, name: p.name.trim().slice(0, 48), km, label: kmLabel(km), source: 'details' });
  });
  // The written details win. The typed Map places are used only when the details name no place, because the two can disagree.
  if (out.length) return out;
  (project.places || []).forEach((p, i) => {
    const km = parseKm(p.distance);
    if (p.name?.trim() && km !== null) {
      out.push({ id: `typed:${i}`, name: p.name.trim().slice(0, 48), km, label: kmLabel(km), source: 'typed' });
    }
  });
  return out;
}

/** Every nearby place the details name, with its distance only when one was given (animated map) */
export function placeNames(project: ProjectLike): Array<{ id: string; name: string; label: string; km?: number }> {
  const withKm = new Map(placeOptions(project).map((p) => [p.id, p]));
  const b = (project.brief || {}) as { nearbyPlaces?: Array<{ name?: string }> };
  const fromDetails = (b.nearbyPlaces || []).map((p, i) => ({ id: `details:${i}`, name: p.name }));
  const list = fromDetails.length ? fromDetails : (project.places || []).map((p, i) => ({ id: `typed:${i}`, name: p.name }));
  return list
    .filter((p): p is { id: string; name: string } => Boolean(p.name?.trim()))
    .map((p) => ({ id: p.id, name: p.name.trim().slice(0, 48), label: withKm.get(p.id)?.label || '', km: withKm.get(p.id)?.km ?? undefined }));
}

export interface FactSet {
  counters: Array<{ value: number; label: string }>;
  chips: string[];
  amenities: string[];
  rera?: string;
  contact?: string;
  locality?: string;
  city?: string;
  name?: string;
  developer?: string;
}

const firstInt = (v: unknown): number | null => {
  const m = /^\s*(\d{1,5})\b/.exec(String(v ?? '').replace(/,/g, ''));
  return m ? Number(m[1]) : null;
};
const tidySize = (s: string) => s.replace(/approximately|approx\.?/gi, '≈').replace(/\s+/g, ' ').replace(/sq\.? ?ft\.?/i, 'sq ft').trim();

/** Facts that can be shown as counters and chips. Anything that is not a plain number stays out of the counters. */
export function factSet(project: ProjectLike): FactSet {
  const b = (project.brief || {}) as Record<string, unknown>;
  const str = (k: string) => (typeof b[k] === 'string' && (b[k] as string).trim() ? (b[k] as string).trim() : undefined);
  const counters: FactSet['counters'] = [];
  const towers = firstInt(b.towersOrBlocks);
  const floors = firstInt(b.floors);
  const units = firstInt(b.totalUnits);
  if (towers) counters.push({ value: towers, label: towers === 1 ? 'Tower' : 'Towers' });
  if (floors) counters.push({ value: floors, label: /per/i.test(String(b.floors)) ? 'Floors per tower' : 'Floors' });
  if (units) counters.push({ value: units, label: 'Residences' });
  const configs = Array.isArray(b.configurations) ? (b.configurations as string[]) : [];
  const sizes = Array.isArray(b.sizes) ? (b.sizes as string[]) : [];
  const chips = configs.map((c, i) => (sizes.length === configs.length && sizes[i] ? `${c} · ${tidySize(sizes[i])}` : c)).slice(0, 4);
  const amenities = Array.isArray(b.amenities) ? (b.amenities as string[]).filter((a) => typeof a === 'string' && a.trim()).map((a) => a.trim()) : [];
  return { counters: counters.slice(0, 3), chips, amenities, rera: str('reraNumber'), contact: str('contact'), locality: str('locality'), city: str('city'), name: str('projectName'), developer: str('developer') };
}

// ── Narration draft (templates over verified facts; no AI, no cost) ─────────────

export type SceneRole = { kind: 'media' | 'map' | 'facts' | 'amenities' | 'price'; placeIds?: string[] };
export interface DraftLine {
  text: string;
  caption: string;
}

export type Language = 'pa' | 'hi' | 'en';

/** The sentences used in a draft, one set per language. Only the facts passed in are ever said. */
const SAY: Record<Language, {
  opening: (name: string, where: string) => string;
  config: (configs: string[]) => string;
  amenities: (n: number) => string;
  closing: string;
  towers: (n: number) => string;
  floorsPerTower: (n: number) => string;
  floors: (n: number) => string;
  units: (n: number) => string;
  join: (parts: string[]) => string;
  map: (places: Array<{ name: string; label: string }>) => string;
}> = {
  pa: {
    opening: (name, where) => `ਪੇਸ਼ ਹੈ ${name}, ${where} ਵਿੱਚ ਸਥਿਤ ਰਿਹਾਇਸ਼ੀ ਅਪਾਰਟਮੈਂਟ ਪ੍ਰੋਜੈਕਟ।`,
    config: (c) => `ਇਸ ਪ੍ਰੋਜੈਕਟ ਵਿੱਚ ${c.join(' ਅਤੇ ')} ਅਪਾਰਟਮੈਂਟ ਹਨ।`,
    amenities: (n) => `ਇੱਥੇ ${n} ਸੁਵਿਧਾਵਾਂ ਦੀ ਸੂਚੀ ਦਿੱਤੀ ਗਈ ਹੈ।`,
    closing: 'ਕੀਮਤ ਅਤੇ ਉਪਲਬਧਤਾ ਦੀ ਪੁਸ਼ਟੀ ਲਈ ਡਿਵੈਲਪਰ ਨਾਲ ਸੰਪਰਕ ਕਰੋ।',
    towers: (n) => `${n} ਟਾਵਰ`,
    floorsPerTower: (n) => `ਹਰ ਟਾਵਰ ਵਿੱਚ ${n} ਮੰਜ਼ਿਲਾਂ`,
    floors: (n) => `${n} ਮੰਜ਼ਿਲਾਂ`,
    units: (n) => `ਕੁੱਲ ${n} ਰਿਹਾਇਸ਼ੀ ਯੂਨਿਟ`,
    join: (p) => `${p.join(', ')}।`,
    map: (places) => `ਨਕਸ਼ੇ ਵਿੱਚ ਦੇਖੋ: ${places.map((p) => `${p.name} ${p.label.replace(' km', ' ਕਿਲੋਮੀਟਰ').replace(/ m$/, ' ਮੀਟਰ')}`).join(' ਅਤੇ ')} ਦੀ ਦੂਰੀ ਉੱਤੇ।`,
  },
  hi: {
    opening: (name, where) => `पेश है ${name}, ${where} में स्थित आवासीय अपार्टमेंट प्रोजेक्ट।`,
    config: (c) => `इस प्रोजेक्ट में ${c.join(' और ')} अपार्टमेंट हैं।`,
    amenities: (n) => `यहाँ ${n} सुविधाओं की सूची दी गई है।`,
    closing: 'कीमत और उपलब्धता की पुष्टि के लिए डेवलपर से संपर्क करें।',
    towers: (n) => `${n} टावर`,
    floorsPerTower: (n) => `हर टावर में ${n} मंज़िलें`,
    floors: (n) => `${n} मंज़िलें`,
    units: (n) => `कुल ${n} आवासीय यूनिट`,
    join: (p) => `${p.join(', ')}।`,
    map: (places) => `नक्शे में देखिए: ${places.map((p) => `${p.name} ${p.label.replace(' km', ' किलोमीटर').replace(/ m$/, ' मीटर')}`).join(' और ')} की दूरी पर।`,
  },
  en: {
    opening: (name, where) => `Presenting ${name}, a residential apartment project in ${where}.`,
    config: (c) => `This project offers ${c.join(' and ')} apartments.`,
    amenities: (n) => `The project lists ${n} amenities.`,
    closing: 'Please contact the developer to confirm price and availability.',
    towers: (n) => `${n} ${n === 1 ? 'tower' : 'towers'}`,
    floorsPerTower: (n) => `${n} floors in each tower`,
    floors: (n) => `${n} floors`,
    units: (n) => `${n} homes in total`,
    join: (p) => `${p.join(', ')}.`,
    map: (places) => `On the map: ${places.map((p) => `${p.name} at ${p.label.replace(' km', ' kilometres').replace(/ m$/, ' metres')}`).join(' and ')}.`,
  },
};

/**
 * One line per scene in the chosen language, built only from the client's own facts. A role without the facts it needs
 * gets an empty line, so nothing is made up. Someone who reads the language should still check the wording.
 */
export function narrationDraft(project: ProjectLike & { name?: string }, roles: SceneRole[], language: Language = 'pa'): DraftLine[] {
  const say = SAY[language];
  const f = factSet(project);
  const places = placeOptions(project);
  const name = f.name || project.name || '';
  const where = [f.locality, f.city].filter(Boolean).join(', ');
  const configs = (((project.brief || {}) as { configurations?: string[] }).configurations || []).slice(0, 3);
  const mediaIdx = roles.map((r, i) => (r.kind === 'media' ? i : -1)).filter((i) => i >= 0);
  const mediaLines: Array<(() => DraftLine) | null> = [];
  const opening = name && where ? () => ({ text: say.opening(name, where), caption: `Presenting *${name},* ${where}.` }) : null;
  const config = configs.length ? () => ({ text: say.config(configs), caption: `${configs.join(' and ')} *apartments.*` }) : null;
  const amen = f.amenities.length ? () => ({ text: say.amenities(f.amenities.length), caption: `${f.amenities.length} listed *amenities.*` }) : null;
  const closing = () => ({ text: say.closing, caption: 'Confirm price with the *developer.*' });
  mediaIdx.forEach((_, k) => {
    if (k === 0) mediaLines.push(opening);
    else if (k === mediaIdx.length - 1) mediaLines.push(closing);
    else mediaLines.push([config, amen][(k - 1) % 2]);
  });
  let mi = 0;
  return roles.map((r) => {
    if (r.kind === 'media') return mediaLines[mi++]?.() ?? { text: '', caption: '' };
    // these screens show their own text; the user writes a price line if they want one spoken
    if (r.kind === 'amenities') return amen?.() ?? { text: '', caption: '' };
    if (r.kind === 'price') return { text: '', caption: '' };
    if (r.kind === 'facts') {
      const p: string[] = [];
      const c = f.counters;
      const t = c.find((x) => /tower/i.test(x.label));
      const fl = c.find((x) => /floor/i.test(x.label));
      const u = c.find((x) => /residen/i.test(x.label));
      if (t) p.push(say.towers(t.value));
      if (fl) p.push(/per/i.test(fl.label) ? say.floorsPerTower(fl.value) : say.floors(fl.value));
      if (u) p.push(say.units(u.value));
      if (!p.length) return { text: '', caption: '' };
      return { text: say.join(p), caption: `${t ? `${t.value} towers, ` : ''}${u ? `${u.value} *homes.*` : ''}`.trim() || 'The *project.*' };
    }
    const chosen = (r.placeIds?.length ? places.filter((p) => r.placeIds!.includes(p.id)) : places).sort((a, b) => (a.km ?? 99) - (b.km ?? 99)).slice(0, 2);
    if (!chosen.length) return { text: '', caption: '' };
    return { text: say.map(chosen), caption: `${chosen.map((p) => `*${p.name}* ${p.label}`).join(' · ')}` };
  });
}

// ── Animated frames ─────────────────────────────────────────────────────────────

const clamp = (v: number, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const ease = (v: number) => {
  const t = clamp(v);
  return t * t * (3 - 2 * t);
};
const easeOut = (v: number) => 1 - Math.pow(1 - clamp(v), 3);
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const SERIF = "'Playfair Display','Noto Serif','DejaVu Serif',serif";
const SANS = "'Noto Sans','DejaVu Sans',Arial,sans-serif";
const W0 = 1080;
const H0 = 1920;
/** Up to two lines of about `n` characters, split on spaces */
const wrapName = (s: string, n = 22): string[] => {
  if (s.length <= n) return [s];
  const words = s.split(' ');
  let a = '';
  let i = 0;
  while (i < words.length && (a + ' ' + words[i]).trim().length <= n) a = (a + ' ' + words[i++]).trim();
  if (!a) return [s.slice(0, n - 1) + '…'];
  const rest = words.slice(i).join(' ');
  return rest ? [a, rest.length > n + 4 ? rest.slice(0, n + 3) + '…' : rest] : [a];
};
const boxW = (lines: string[]) => Math.min(450, Math.max(230, Math.max(...lines.map((l) => l.length)) * 19 + 70));
const shortName = (s: string, n = 26) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

function defs(accent: string) {
  return `<defs>
  <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#17110a"/><stop offset="1" stop-color="#0a0805"/></linearGradient>
  <radialGradient id="glow"><stop offset="0" stop-color="${accent}" stop-opacity="0.55"/><stop offset="1" stop-color="${accent}" stop-opacity="0"/></radialGradient>
  <linearGradient id="gold" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="${accent}" stop-opacity="0"/><stop offset="0.5" stop-color="${accent}"/><stop offset="1" stop-color="${accent}" stop-opacity="0"/></linearGradient>
</defs>`;
}

/** Soft street-grid look for the schematic. Fixed pattern: it carries no geographic meaning. */
function schematicGrid(accent: string) {
  const lines: string[] = [];
  for (let x = -600; x <= 1700; x += 150) lines.push(`<line x1="${x}" y1="-600" x2="${x + 240}" y2="2500" stroke="${accent}" stroke-opacity="0.07" stroke-width="2"/>`);
  for (let y = -400; y <= 2400; y += 170) lines.push(`<line x1="-600" y1="${y}" x2="1700" y2="${y - 120}" stroke="${accent}" stroke-opacity="0.07" stroke-width="2"/>`);
  for (const [x1, y1, x2, y2] of [[-200, 700, 1300, 1150], [-200, 1450, 1300, 560], [300, -200, 780, 2200]]) lines.push(`<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${accent}" stroke-opacity="0.16" stroke-width="7" stroke-linecap="round"/>`);
  return lines.join('');
}

export interface MapFrameInput {
  t: number;
  len: number;
  name: string;
  locality?: string;
  accent: string;
  places: Array<{ name: string; label: string; km: number }>;
}

/** Label spots: two columns, nearest place nearest the middle row. Order only, not geography. */
export function markerSpots(places: Array<{ km: number }>) {
  const n = places.length;
  const order = places.map((_, i) => i).sort((x, y) => places[x].km - places[y].km);
  if (n === 1) return [{ x: 540, y: 1320 }];
  const sideOf = (rank: number) => (rank % 2 === 0 ? 0 : 1);
  const perSide = [Math.ceil(n / 2), Math.floor(n / 2)];
  const used = [0, 0];
  const spots: Array<{ x: number; y: number }> = new Array(n);
  order.forEach((idx, rank) => {
    const side = sideOf(rank);
    const k = used[side]++;
    // centre row first, then above, then below
    const offsets = perSide[side] === 1 ? [0] : perSide[side] === 2 ? [-150, 150] : [0, -300, 300];
    spots[idx] = { x: side === 0 ? 285 : 795, y: 960 + (offsets[k] ?? 0) + (side === 1 && perSide[side] === 2 ? 0 : 0) };
  });
  return spots;
}

export function mapFrameSvg(inp: MapFrameInput): string {
  const { t, accent } = inp;
  const zoom = 0.62 + 0.38 * easeOut(t / 3.2);
  const spots = markerSpots(inp.places);
  const body: string[] = [];
  // camera: zoom toward the pin
  body.push(`<g transform="translate(540 960) scale(${zoom.toFixed(4)}) translate(-540 -960)">`);
  body.push(schematicGrid(accent));
  // distance rings around the pin
  [200, 380].forEach((r, i) => body.push(`<circle cx="540" cy="960" r="${r}" fill="none" stroke="${accent}" stroke-opacity="${0.22 - i * 0.06}" stroke-width="2" stroke-dasharray="3 14"/>`));
  // pulse
  for (let k = 0; k < 3; k++) {
    const ph = (t * 0.7 + k / 3) % 1;
    body.push(`<circle cx="540" cy="960" r="${(34 + ph * 190).toFixed(1)}" fill="none" stroke="${accent}" stroke-width="4" stroke-opacity="${(0.65 * (1 - ph)).toFixed(3)}"/>`);
  }
  body.push(`<circle cx="540" cy="960" r="95" fill="url(#glow)"/>`);
  // connectors and markers
  inp.places.forEach((p, i) => {
    const s = spots[i];
    const start = 1.5 + i * 0.55;
    const k = ease((t - start) / 0.7);
    if (k <= 0) return;
    const w0 = boxW(wrapName(p.name));
    const ex = s.x < 540 ? Math.max(40, Math.min(W0 - 40 - w0, s.x - w0 / 2)) + w0 : Math.max(40, Math.min(W0 - 40 - w0, s.x - w0 / 2));
    const len = Math.hypot(ex - 540, s.y - 960);
    body.push(`<line x1="540" y1="960" x2="${ex.toFixed(1)}" y2="${s.y.toFixed(1)}" stroke="${accent}" stroke-width="5" stroke-linecap="round" stroke-dasharray="${len.toFixed(1)}" stroke-dashoffset="${(len * (1 - k)).toFixed(1)}" stroke-opacity="0.9"/>`);
    const pop = easeOut((t - start - 0.35) / 0.45);
    if (pop <= 0) return;
    const lines = wrapName(p.name);
    const w = boxW(lines);
    const h = 62 + lines.length * 36;
    const left = s.x < 540;
    const bx = Math.max(40, Math.min(W0 - 40 - w, s.x - w / 2));
    const dotX = left ? bx + w : bx;
    const by = s.y - h / 2;
    body.push(`<g opacity="${pop.toFixed(3)}">
      <rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${w}" height="${h}" rx="22" fill="#120d07" fill-opacity="0.92" stroke="${accent}" stroke-opacity="0.8" stroke-width="2"/>
      ${lines.map((l, j) => `<text x="${(bx + w / 2).toFixed(1)}" y="${(by + 42 + j * 36).toFixed(1)}" text-anchor="middle" font-family="${SANS}" font-weight="700" font-size="31" fill="#FFFFFF">${esc(l)}</text>`).join('')}
      <text x="${(bx + w / 2).toFixed(1)}" y="${(by + 44 + lines.length * 36).toFixed(1)}" text-anchor="middle" font-family="${SANS}" font-weight="700" font-size="30" fill="${accent}">${esc(p.label)}</text>
      <circle cx="${dotX.toFixed(1)}" cy="${s.y.toFixed(1)}" r="13" fill="${accent}"/>
    </g>`);
  });
  // the property pin (drops in)
  const drop = easeOut((t - 0.5) / 0.55);
  const py = 960 - 40 - (1 - drop) * 260;
  body.push(`<g opacity="${clamp(drop * 1.4).toFixed(3)}" transform="translate(540 ${py.toFixed(1)})">
    <path d="M0 40 C-14 8 -62 -32 -62 -76 A62 62 0 1 1 62 -76 C62 -32 14 8 0 40 Z" fill="${accent}" stroke="#120d07" stroke-width="4"/><circle cx="0" cy="-80" r="24" fill="#120d07"/>
  </g>`);
  body.push('</g>');

  // fixed text on top (not zoomed)
  const head = ease((t - 0.2) / 0.6);
  const title = shortName(inp.name, 28);
  const hud = `
    <g opacity="${head.toFixed(3)}" transform="translate(0 ${((1 - head) * -16).toFixed(1)})">
      <text x="84" y="270" font-family="${SANS}" font-weight="700" font-size="34" letter-spacing="8" fill="${accent}">LOCATION</text>
      <rect x="84" y="296" width="${(300 * ease((t - 0.35) / 0.7)).toFixed(1)}" height="4" fill="${accent}"/>
      <text x="84" y="372" font-family="${SERIF}" font-style="italic" font-size="74" fill="#FFFFFF">${esc(title)}</text>
      ${inp.locality ? `<text x="84" y="430" font-family="${SANS}" font-size="36" fill="#FFFFFF" fill-opacity="0.78">${esc(inp.locality)}</text>` : ''}
    </g>
    <g opacity="${ease((t - 2.2) / 0.8).toFixed(3)}">
      <text x="540" y="1498" text-anchor="middle" font-family="${SANS}" font-size="30" fill="#FFFFFF" fill-opacity="0.85">Schematic map · not to scale</text>
      <text x="540" y="1540" text-anchor="middle" font-family="${SANS}" font-size="26" fill="#FFFFFF" fill-opacity="0.6">Distances as supplied by the developer. Lines are not routes.</text>
    </g>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W0}" height="${H0}" viewBox="0 0 ${W0} ${H0}">${defs(accent)}<rect width="${W0}" height="${H0}" fill="url(#bg)"/>${body.join('')}${hud}</svg>`;
}

export interface FactsFrameInput {
  t: number;
  len: number;
  name: string;
  accent: string;
  facts: Pick<FactSet, 'counters' | 'chips' | 'amenities' | 'rera'>;
}

export function factsFrameSvg(inp: FactsFrameInput): string {
  const { t, accent, facts } = inp;
  const parts: string[] = [];
  const head = ease((t - 0.15) / 0.6);
  parts.push(`<g opacity="${head.toFixed(3)}" transform="translate(0 ${((1 - head) * -16).toFixed(1)})">
    <text x="84" y="270" font-family="${SANS}" font-weight="700" font-size="34" letter-spacing="8" fill="${accent}">AT A GLANCE</text>
    <rect x="84" y="296" width="${(300 * ease((t - 0.3) / 0.7)).toFixed(1)}" height="4" fill="${accent}"/>
    <text x="84" y="372" font-family="${SERIF}" font-style="italic" font-size="74" fill="#FFFFFF">${esc(shortName(inp.name, 28))}</text></g>`);
  const rows = facts.counters.length;
  const gap = rows >= 3 ? 235 : 290;
  facts.counters.forEach((c, i) => {
    const start = 0.6 + i * 0.45;
    const a = ease((t - start) / 0.5);
    const count = Math.round(c.value * easeOut((t - start) / 1.5));
    const y = 640 + i * gap;
    parts.push(`<g opacity="${a.toFixed(3)}" transform="translate(${((1 - a) * 60).toFixed(1)} 0)">
      <text x="84" y="${y}" font-family="${SERIF}" font-weight="400" font-size="190" fill="${accent}">${count}</text>
      <text x="84" y="${y + 56}" font-family="${SANS}" font-weight="700" font-size="38" letter-spacing="3" fill="#FFFFFF">${esc(c.label.toUpperCase())}</text>
      <rect x="84" y="${y + 84}" width="${(180 * a).toFixed(1)}" height="3" fill="${accent}" fill-opacity="0.7"/></g>`);
  });
  const chipY = 640 + rows * gap - 60;
  facts.chips.forEach((c, i) => {
    const a = ease((t - (1.9 + i * 0.3)) / 0.5);
    if (a <= 0) return;
    const w = Math.min(912, c.length * 20 + 60);
    parts.push(`<g opacity="${a.toFixed(3)}"><rect x="84" y="${chipY + i * 84}" width="${w}" height="64" rx="32" fill="#120d07" fill-opacity="0.85" stroke="${accent}" stroke-width="2"/>
      <text x="${84 + w / 2}" y="${chipY + i * 84 + 43}" text-anchor="middle" font-family="${SANS}" font-weight="700" font-size="30" fill="#FFFFFF">${esc(c)}</text></g>`);
  });
  if (facts.rera) {
    parts.push(`<g opacity="${ease((t - 2.8) / 0.6).toFixed(3)}"><text x="84" y="1536" font-family="${SANS}" font-size="30" fill="#FFFFFF" fill-opacity="0.8">RERA No: ${esc(facts.rera)}</text></g>`);
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W0}" height="${H0}" viewBox="0 0 ${W0} ${H0}">${defs(accent)}<rect width="${W0}" height="${H0}" fill="url(#bg)"/>
  <circle cx="900" cy="700" r="520" fill="url(#glow)" opacity="0.25"/>${schematicGrid(accent)}${parts.join('')}</svg>`;
}

/** Writes one PNG per frame (f0001.png ...) at the render size. Returns the ffmpeg input pattern. */
export async function writeFrames(dir: string, frames: number, size: { width: number; height: number }, svgAt: (t: number) => string, fps: number): Promise<string> {
  await fsp.mkdir(dir, { recursive: true });
  const batch = 4;
  for (let start = 0; start < frames; start += batch) {
    await Promise.all(
      Array.from({ length: Math.min(batch, frames - start) }, async (_, k) => {
        const i = start + k;
        const svg = Buffer.from(svgAt(i / fps));
        await sharp(svg, { density: 72 * (size.width / W0) })
          .resize(size.width, size.height)
          .png({ compressionLevel: 1 })
          .toFile(path.join(dir, `f${String(i + 1).padStart(4, '0')}.png`));
      })
    );
  }
  return path.join(dir, 'f%04d.png');
}
