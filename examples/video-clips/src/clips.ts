/**
 * The clip schema, a streaming synthetic clip generator and the judged relevance set.
 *
 * A clip is a moment of one of the user's videos: [start, end] seconds of a video asset, with what is said
 * (transcript, from speech-to-text) and what is shown (caption, from a vision model), tags and the shot type.
 */
import type { SearchSchema } from '@edge-search/core';
import { CONCEPTS, FILLER, type Concept } from './concepts.js';

export type Clip = {
  /** `clp_…` */
  id: string;
  /** The user who owns the footage (tenant). */
  ownerId: string;
  /** The video asset (`ast_…`) the clip is cut from. */
  videoId: string;
  projectId?: string;
  start: number;
  end: number;
  duration: number;
  transcript: string;
  caption: string;
  tags: string[];
  shotType: string;
  thumbnail?: string;
  createdAt: number;
  /** Optional: a multimodal frame embedding computed elsewhere (bring your own vectors; not stored as a field). */
  frameVector?: number[];
};

export const clipSchema: SearchSchema<Clip> = {
  id: 'id',
  fields: { caption: { weight: 3 }, tags: { weight: 2 }, transcript: { weight: 1 } },
  filterable: ['ownerId', 'videoId', 'projectId', 'tags', 'shotType'],
  facets: ['tags', 'shotType', 'videoId'],
  sortable: ['start', 'duration', 'createdAt'],
};

/** Mirrored to Vectorize metadata (one metadata index each, plus `ownerId` for the tenant). */
export const clipMetadata = { videoId: 'string', shotType: 'string', duration: 'number' } as const;

/** Small deterministic PRNG (mulberry32). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = <T>(r: () => number, a: readonly T[]): T => a[Math.floor(r() * a.length)]!;

export interface ClipOptions {
  /** First clip number (for generating a corpus in slices). */
  start?: number;
  count: number;
  /** Owners the clips are spread over (`usr_0` …). */
  owners?: number;
  /** Clips per video (default 12). */
  clipsPerVideo?: number;
  seed?: number;
}

/** One clip from a concept (deterministic for a given seed). */
export function clipOf(
  n: number,
  concept: Concept,
  r: () => number,
  ownerId: string,
  videoId: string,
  t: number,
): Clip {
  const duration = Math.round((2 + r() * 28) * 10) / 10;
  const said = [pick(r, concept.transcripts)];
  if (r() < 0.6) said.push(pick(r, FILLER));
  return {
    id: `clp_${n.toString(36).padStart(6, '0')}`,
    ownerId,
    videoId,
    start: Math.round(t * 10) / 10,
    end: Math.round((t + duration) * 10) / 10,
    duration,
    transcript: said.filter(Boolean).join('. '),
    caption: pick(r, concept.captions),
    tags: concept.tags.slice(0, 1 + Math.floor(r() * concept.tags.length)),
    shotType: pick(r, concept.shots),
    thumbnail: `https://media.example.com/thumbs/${videoId}/${Math.round(t)}.jpg`,
    createdAt: 1_780_000_000_000 + n * 60_000,
  };
}

/**
 * Streams synthetic clips. Each video belongs to one owner and mostly shows concepts of one family (like real
 * footage: a cooking video is mostly cooking), with a few clips of other concepts. Never materializes the corpus.
 */
export function* generateClips(o: ClipOptions): Generator<Clip> {
  const per = o.clipsPerVideo ?? 12;
  const owners = o.owners ?? 100;
  const first = o.start ?? 0;
  for (let n = first; n < first + o.count; n++) {
    const video = Math.floor(n / per);
    const vr = rng((o.seed ?? 1) * 7919 + video);
    const family = pick(vr, CONCEPTS).family;
    const inFamily = CONCEPTS.filter((c) => c.family === family);
    const r = rng((o.seed ?? 1) * 104729 + n);
    const concept = r() < 0.8 ? pick(r, inFamily) : pick(r, CONCEPTS);
    const ownerId = `usr_${video % owners}`;
    yield clipOf(n, concept, r, ownerId, `ast_${video.toString(36).padStart(5, '0')}`, (n % per) * 15);
  }
}

// ------------------------------------------------------------------------------------------- judged set ----

export const JUDGED_OWNER = 'usr_judged';

export interface JudgedQuery {
  q: string;
  kind: 'paraphrase' | 'exact';
  concept: string;
  /** clip id → grade (3 = the moment asked for, 2 = same moment in other words, 1 = related moment). */
  rel: Record<string, number>;
}

/**
 * A small judged library for one owner: every concept appears in 6 clips (each caption variant twice), plus filler-only
 * clips. Paraphrase queries: grade 3 for the concept's clips, 1 for its family. Exact queries (the words of one
 * caption): grade 3 for the concept's clips whose caption has every query word, 2 for the concept's other clips, 1 for the family.
 */
export function judgedSet(): { clips: Clip[]; queries: JudgedQuery[] } {
  const r = rng(424242);
  const clips: Clip[] = [];
  let n = 1_000_000;
  CONCEPTS.forEach((c, ci) => {
    for (let i = 0; i < 6; i++) {
      const clip = clipOf(n++, c, r, JUDGED_OWNER, `ast_j${ci % 12}`, i * 20);
      clip.caption = c.captions[i % c.captions.length]!;
      clips.push(clip);
    }
  });
  for (let i = 0; i < 20; i++)
    clips.push({
      ...clipOf(n++, CONCEPTS[i]!, r, JUDGED_OWNER, 'ast_jx', i * 5),
      caption: 'B-roll, no description',
      transcript: pick(r, FILLER),
      tags: [],
    });
  const conceptOf = new Map<string, Concept>();
  let k = 0;
  CONCEPTS.forEach((c) => {
    for (let i = 0; i < 6; i++) conceptOf.set(clips[k++]!.id, c);
  });
  const queries: JudgedQuery[] = [];
  for (const c of CONCEPTS) {
    const base: Record<string, number> = {};
    for (const [id, cc] of conceptOf)
      if (cc.id === c.id) base[id] = 3;
      else if (cc.family === c.family) base[id] = 1;
    for (const q of c.paraphrase) queries.push({ q, kind: 'paraphrase', concept: c.id, rel: { ...base } });
    const rel = { ...base };
    const words = c.exact.toLowerCase().split(/\s+/);
    for (const [id, cc] of conceptOf) {
      if (cc.id !== c.id) continue;
      const cap = clips.find((x) => x.id === id)!.caption.toLowerCase();
      rel[id] = words.every((w) => cap.includes(w)) ? 3 : 2;
    }
    queries.push({ q: c.exact, kind: 'exact', concept: c.id, rel });
  }
  return { clips, queries };
}

/** Searches a video clip library runs (the owner filter is added per user by the caller). */
export const SAMPLE_QUERIES: Array<{ name: string; q: string; filters?: Record<string, unknown>; kind: string }> = [
  { name: 'find the moment (paraphrase)', q: 'the moment the dog catches the toy', kind: 'semantic' },
  {
    name: 'find the moment (paraphrase)',
    q: 'people celebrating at night with explosions in the sky',
    kind: 'semantic',
  },
  { name: 'transcript words', q: 'make a wish', kind: 'keyword' },
  { name: 'transcript words', q: 'we started the company in a garage', kind: 'keyword' },
  { name: 'caption words', q: 'barista latte art', kind: 'keyword' },
  { name: 'typeahead', q: 'firew', kind: 'keyword' },
  { name: 'short clips only', q: 'ocean waves at dusk', filters: { duration: { lte: 8 } }, kind: 'filtered' },
  { name: 'wide shots', q: 'crowd cheering', filters: { shotType: 'wide' }, kind: 'filtered' },
  { name: 'tagged', q: 'cooking prep', filters: { tags: 'kitchen' }, kind: 'filtered' },
];
