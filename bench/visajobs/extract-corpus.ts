/**
 * Reproducible real VisaJobs corpus extractor.
 *
 * Reads the ~198,646 real US job postings cached under `<VISAJOBS_DIR>/data/raw/freehire/`
 * and runs them through VisaJobs's production classification & enrichment pipeline using local
 * `visajobs.db` (sponsors, sponsor_titles, sponsor_soc_state, title_soc, city_state, wage_stats),
 * `company_matches.json`, `boards/fh_results.jsonl`, and `places.sql` (Census Gazetteer lat/lng).
 *
 * Outputs (under `bench/visajobs/data/`, gitignored):
 *   - `visajobs-real.ndjson`  Frozen production-schema `JobDoc` corpus (one JSON object per line)
 *   - `manifest.json`         Exact doc count, byte size, SHA256, cardinalities, distributions
 *   - `query-seeds.json`      Real terms, phrases, typos, companies, geo cities, facets for queries
 *
 * Usage:
 *   npx tsx bench/visajobs/extract-corpus.ts --visajobs-dir <path/to/visajobs> [--out bench/visajobs/data]
 *   VISAJOBS_DIR=<path/to/visajobs> npx tsx bench/visajobs/extract-corpus.ts
 */
import { createHash } from 'node:crypto';
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  closeSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// ---- Production JobDoc schema (matches visajobs/src/shared/search-schema.ts) ----------------------------------------

export interface JobDoc {
  [k: string]: unknown;
  id: string;
  slug: string;
  title: string;
  company: string;
  csl: string;
  sponsor: number;
  location: string;
  department: string;
  state: string;
  city: string;
  remote: number; // 0 onsite/unknown | 1 remote (US) | 2 hybrid
  tier: string; // strong | good | some | employer
  nst: number;
  nsoc: number;
  soc: string;
  role: string;
  staffing: number; // 0 | 1
  pay: string; // above2 | above1 | below | ''
  salary: number; // annualised posted minimum (0 = not posted)
  smin: number;
  smax: number;
  unit: string;
  posted: number; // epoch seconds
  lat?: number;
  lng?: number;
}

// ---- Exact ports of visajobs/src/shared/{geo,roles,history,text,salary,names}.ts ------------------------------------

const STATES: Record<string, string> = {
  AL: 'Alabama',
  AK: 'Alaska',
  AZ: 'Arizona',
  AR: 'Arkansas',
  CA: 'California',
  CO: 'Colorado',
  CT: 'Connecticut',
  DE: 'Delaware',
  DC: 'District of Columbia',
  FL: 'Florida',
  GA: 'Georgia',
  HI: 'Hawaii',
  ID: 'Idaho',
  IL: 'Illinois',
  IN: 'Indiana',
  IA: 'Iowa',
  KS: 'Kansas',
  KY: 'Kentucky',
  LA: 'Louisiana',
  ME: 'Maine',
  MD: 'Maryland',
  MA: 'Massachusetts',
  MI: 'Michigan',
  MN: 'Minnesota',
  MS: 'Mississippi',
  MO: 'Missouri',
  MT: 'Montana',
  NE: 'Nebraska',
  NV: 'Nevada',
  NH: 'New Hampshire',
  NJ: 'New Jersey',
  NM: 'New Mexico',
  NY: 'New York',
  NC: 'North Carolina',
  ND: 'North Dakota',
  OH: 'Ohio',
  OK: 'Oklahoma',
  OR: 'Oregon',
  PA: 'Pennsylvania',
  RI: 'Rhode Island',
  SC: 'South Carolina',
  SD: 'South Dakota',
  TN: 'Tennessee',
  TX: 'Texas',
  UT: 'Utah',
  VT: 'Vermont',
  VA: 'Virginia',
  WA: 'Washington',
  WV: 'West Virginia',
  WI: 'Wisconsin',
  WY: 'Wyoming',
  PR: 'Puerto Rico',
};
const NAME_TO_CODE = new Map(Object.entries(STATES).map(([c, n]) => [n.toLowerCase(), c]));
const STATE_NAME_RES = [...NAME_TO_CODE.entries()].map(([name, code]) => ({
  name,
  code,
  re: new RegExp(`\\b${name}\\b`),
}));
const AMBIGUOUS = new Set([
  'IN',
  'ON',
  'BC',
  'DE',
  'ME',
  'OR',
  'GA',
  'AL',
  'PA',
  'SC',
  'MA',
  'CO',
  'ID',
  'LA',
  'MO',
  'NE',
  'SD',
  'MT',
]);
const FOREIGN =
  /\b(india|canada|united kingdom|england|scotland|ireland|germany|france|spain|italy|netherlands|poland|romania|portugal|switzerland|sweden|denmark|norway|finland|belgium|austria|czech|hungary|israel|china|japan|korea|singapore|philippines|vietnam|thailand|malaysia|indonesia|australia|new zealand|mexico|brazil|argentina|colombia|chile|peru|costa rica|uruguay|south africa|nigeria|kenya|egypt|uae|united arab emirates|saudi|qatar|turkey|ukraine|taiwan|hong kong|pakistan|bangladesh|sri lanka|emea|apac|latam|uk|bengaluru|bangalore|hyderabad|chennai|pune|mumbai|noida|gurgaon|gurugram|toronto|vancouver|montreal|ottawa|calgary|london|dublin|berlin|munich|paris|amsterdam|madrid|barcelona|warsaw|krakow|bucharest|lisbon|zurich|stockholm|copenhagen|tel aviv|beijing|shanghai|shenzhen|tokyo|seoul|sydney|melbourne|manila|mexico city|guadalajara|sao paulo|são paulo|buenos aires|bogota|bogotá|cairo)\b/i;
const US_WORD = /\b(united states|united states of america|usa|u\.s\.a?\.?|us|america)\b/i;
const FOREIGN_CITY_ONLY = new Set([
  'london',
  'cambridge',
  'birmingham',
  'manchester',
  'paris',
  'dublin',
  'toronto',
  'vancouver',
  'sydney',
  'melbourne',
  'hyderabad',
  'bangalore',
  'delhi',
  'victoria',
  'kingston',
  'waterloo',
  'hamilton',
  'richmond',
  'remote',
]);
const CITY_ALIAS: Record<string, string> = {
  'new york city': 'new york',
  nyc: 'new york',
  sf: 'san francisco',
  'sf bay area': 'san francisco',
  'bay area': 'san francisco',
  'washington dc': 'washington',
  'washington d.c.': 'washington',
  'd.c.': 'washington',
  'st louis': 'saint louis',
  'st. louis': 'saint louis',
  'ft worth': 'fort worth',
};

const cityKey = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z .'-]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

function titleCase(s: string): string {
  return s.replace(/\b([a-z])/g, (m) => m.toUpperCase()).replace(/\bD\.c\./i, 'D.C.');
}

interface Place {
  us: boolean;
  state: string | null;
  city: string | null;
  remote: boolean;
}

function parsePlace(
  loc: string | null | undefined,
  country: string | null | undefined,
  lookup?: (k: string) => string | undefined,
): Place {
  const s = (loc ?? '').trim();
  const remote = /\bremote\b|\banywhere\b|work from home|\bwfh\b/i.test(s);
  const c = country?.trim().toUpperCase() || null;
  const cn = c === 'USA' || c === 'UNITED STATES' || c === 'UNITED STATES OF AMERICA' ? 'US' : c;
  if (cn && cn !== 'US') return { us: false, state: null, city: null, remote };

  let state: string | null = null;
  let city: string | null = null;

  const wd = /^(?:US|USA)[-,\s]+([A-Z]{2})[-,\s]+(.+)$/i.exec(s);
  if (wd && wd[1] && wd[2] && STATES[wd[1].toUpperCase()]) {
    state = wd[1].toUpperCase();
    city = titleCase(cityKey(wd[2].split(/[,;|]/)[0] ?? ''));
  }

  if (!state) {
    const re = /([A-Za-z .'-]{2,40}),\s*([A-Z]{2})\b(?!\w)/g;
    for (let m; (m = re.exec(s));) {
      const code = (m[2] ?? '').toUpperCase();
      if (!STATES[code]) continue;
      const ck0 = cityKey(m[1] ?? '');
      const ck = CITY_ALIAS[ck0] ?? ck0;
      if (AMBIGUOUS.has(code) && !(US_WORD.test(s) || cn === 'US' || lookup?.(ck) === code)) continue;
      state = code;
      city = titleCase(ck);
      break;
    }
  }

  if (!state && FOREIGN.test(s) && cn !== 'US' && !US_WORD.test(s.replace(FOREIGN, ''))) {
    return { us: false, state: null, city: null, remote };
  }

  if (!state) {
    const low = s.toLowerCase();
    for (const { code, re } of STATE_NAME_RES) {
      const i = low.search(re);
      if (i < 0) continue;
      if (code === 'WA' && /washington,?\s*(dc|d\.c\.)/i.test(s)) continue;
      if (code === 'GA' && /\bgeorgia\b.*\b(tbilisi|batumi)\b/i.test(s)) continue;
      state = code;
      const before = s
        .slice(0, i)
        .replace(/[,\s-]+$/, '')
        .split(/[,;|]/)
        .pop()
        ?.trim();
      if (before && before.length > 1 && !US_WORD.test(before)) city = titleCase(cityKey(before));
      break;
    }
    if (!state && /washington,?\s*(dc|d\.c\.)|district of columbia/i.test(s)) {
      state = 'DC';
      city = 'Washington';
    }
  }

  if (!state && lookup) {
    for (const part of s.split(/[;,/|]| or /)) {
      const ck0 = cityKey(part);
      const ck = CITY_ALIAS[ck0] ?? ck0;
      if (!ck || FOREIGN_CITY_ONLY.has(ck) || US_WORD.test(ck)) continue;
      const st = lookup(ck);
      if (st) {
        state = st;
        city = titleCase(ck);
        break;
      }
    }
  }

  const us = cn === 'US' || !!state || US_WORD.test(s);
  return { us, state, city: state ? city : null, remote };
}

interface RoleDef {
  slug: string;
  socs: string[];
  kw?: string;
}

const ROLES: RoleDef[] = [
  {
    slug: 'machine-learning-engineer',
    socs: [],
    kw: '\\b(machine learning|ml|ai|deep learning|llm|genai|computer vision|nlp)\\b.*\\b(engineer|developer|scientist)\\b|\\bmlops\\b',
  },
  { slug: 'data-engineer', socs: ['15-1243'], kw: '\\bdata (platform |pipeline )?engineer|\\betl\\b|\\bbig data\\b' },
  {
    slug: 'devops-engineer',
    socs: [],
    kw: '\\b(devops|site reliability|sre|cloud engineer|platform engineer|infrastructure engineer|kubernetes)\\b',
  },
  { slug: 'security-engineer', socs: ['15-1212'], kw: '\\b(security|cyber|appsec|infosec)\\b' },
  { slug: 'qa-engineer', socs: ['15-1253'], kw: '\\b(qa|quality assurance|test automation|sdet|software test)' },
  { slug: 'data-scientist', socs: ['15-2051', '15-2041'], kw: '\\bdata scien|\\bstatistician\\b' },
  { slug: 'data-analyst', socs: ['15-2031'], kw: '\\b(data|analytics|bi|business intelligence|reporting) analyst\\b' },
  { slug: 'product-manager', socs: [], kw: '\\bproduct (manager|management|owner|lead)\\b|\\bgroup product\\b' },
  {
    slug: 'engineering-manager',
    socs: ['11-3021', '11-9041'],
    kw: '\\b(engineering|software development) manager\\b|\\bdirector,? (of )?engineering\\b',
  },
  { slug: 'solutions-architect', socs: [], kw: '\\b(solutions?|enterprise|cloud|technical) architect\\b' },
  {
    slug: 'software-engineer',
    socs: ['15-1252', '15-1251', '15-1254', '15-1255'],
    kw: '\\b(software|backend|back end|frontend|front end|full ?stack|mobile|ios|android|web|application) (engineer|developer)\\b|\\bsoftware development engineer\\b|\\bprogrammer\\b',
  },
  { slug: 'business-analyst', socs: ['15-1211'], kw: '\\b(business|systems?) analyst\\b' },
  {
    slug: 'network-engineer',
    socs: ['15-1241', '15-1244', '15-1231', '15-1232'],
    kw: '\\bnetwork (engineer|architect|administrator)\\b|\\bsystems? administrator\\b',
  },
  {
    slug: 'research-scientist',
    socs: ['15-1221', '19-1042', '19-1029', '19-2031', '19-2012', '19-1021'],
    kw: '\\bresearch scientist\\b|\\bpostdoc|\\bpost-doctoral|\\bpostdoctoral\\b',
  },
  {
    slug: 'hardware-engineer',
    socs: ['17-2061', '17-2072'],
    kw: '\\b(hardware|asic|fpga|silicon|rtl|chip|soc design|analog|verification) (design )?engineer\\b',
  },
  { slug: 'electrical-engineer', socs: ['17-2071'], kw: '\\belectrical engineer\\b' },
  { slug: 'mechanical-engineer', socs: ['17-2141'], kw: '\\bmechanical engineer\\b' },
  { slug: 'civil-engineer', socs: ['17-2051'], kw: '\\b(civil|structural) engineer\\b' },
  { slug: 'chemical-engineer', socs: ['17-2041'], kw: '\\b(chemical|process) engineer\\b' },
  { slug: 'industrial-engineer', socs: ['17-2112'], kw: '\\b(industrial|manufacturing) engineer\\b' },
  {
    slug: 'project-manager',
    socs: ['13-1082'],
    kw: '\\b(project|program|programme) manager\\b|\\btechnical program\\b',
  },
  { slug: 'consultant', socs: ['13-1111'], kw: '\\bconsultant\\b' },
  {
    slug: 'financial-analyst',
    socs: ['13-2051', '13-2052', '13-2099'],
    kw: '\\b(financial|investment|quantitative|quant|credit|risk) analyst\\b|\\bquant(itative)? (researcher|developer)\\b',
  },
  { slug: 'accountant', socs: ['13-2011'], kw: '\\b(accountant|auditor|tax (senior|manager|associate))\\b' },
  { slug: 'marketing', socs: ['11-2021', '13-1161'], kw: '\\bmarketing\\b' },
  { slug: 'sales-engineer', socs: ['41-9031'], kw: '\\b(sales|solutions|pre-?sales) engineer\\b' },
  { slug: 'designer', socs: ['27-1024', '27-1021'], kw: '\\b(ux|ui|product|visual|interaction|graphic) designer\\b' },
  {
    slug: 'physician',
    socs: [
      '29-1215',
      '29-1216',
      '29-1218',
      '29-1221',
      '29-1228',
      '29-1229',
      '29-1211',
      '29-1212',
      '29-1214',
      '29-1217',
      '29-1222',
      '29-1223',
      '29-1224',
    ],
    kw: '\\b(physician|hospitalist|psychiatrist|anesthesiologist|pediatrician|radiologist|cardiologist|oncologist|neurologist|surgeon|md\\b)',
  },
  { slug: 'nurse', socs: ['29-1141', '29-1171'], kw: '\\b(registered nurse|rn\\b|nurse practitioner)' },
  { slug: 'pharmacist', socs: ['29-1051'], kw: '\\bpharmacist\\b' },
  {
    slug: 'physical-therapist',
    socs: ['29-1123', '29-1122', '29-1127'],
    kw: '\\b(physical|occupational|speech) therapist\\b',
  },
  {
    slug: 'professor',
    socs: [
      '25-1011',
      '25-1021',
      '25-1022',
      '25-1032',
      '25-1042',
      '25-1071',
      '25-1052',
      '25-1054',
      '25-1063',
      '25-1065',
      '25-1066',
      '25-1081',
      '25-1099',
      '25-1194',
      '25-1199',
    ],
    kw: '\\b(professor|lecturer|faculty)\\b',
  },
  { slug: 'teacher', socs: ['25-2021', '25-2031', '25-2052', '25-2022', '25-2057', '25-2058'], kw: '\\bteacher\\b' },
];
const SOC_TO_ROLE = new Map<string, string>();
for (const r of ROLES) for (const s of r.socs) if (!SOC_TO_ROLE.has(s)) SOC_TO_ROLE.set(s, r.slug);
const ROLE_KW = ROLES.filter((r) => r.kw).map((r) => ({ slug: r.slug, re: new RegExp(r.kw!, 'i') }));

function roleFor(title: string, soc: string | null | undefined): string | null {
  for (const k of ROLE_KW) if (k.re.test(title)) return k.slug;
  if (soc) {
    const r = SOC_TO_ROLE.get(soc.slice(0, 7));
    if (r) return r;
    if (soc.startsWith('25-1')) return 'professor';
  }
  return null;
}

type Tier = 'strong' | 'good' | 'some' | 'employer';
function tierOf(nSocState: number, nSoc: number, nTitle: number): Tier {
  if (nSocState >= 20 || nTitle >= 10) return 'strong';
  if (nSocState >= 3 || nSoc >= 10) return 'good';
  if (nSoc > 0 || nTitle > 0) return 'some';
  return 'employer';
}

const SENIORITY = /\b(sr|senior|jr|junior|i{1,3}|iv|v|[1-5]|level [1-5]|l[1-5])\b/g;
function titleKey(t: string | null | undefined): string | null {
  if (!t) return null;
  let s = t.toLowerCase().replace(/&/g, ' and ');
  s = s.replace(/\(.*?\)/g, ' ');
  s = s.replace(/[^a-z0-9]+/g, ' ');
  s = s.replace(SENIORITY, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  return s || null;
}

function slugify(s: string, max = 80): string {
  const out = s
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return out.length > max ? out.slice(0, max).replace(/-[^-]*$/, '') : out;
}

function shortHash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

function jobSlug(provider: string, board: string, externalId: string, title: string, company: string): string {
  const key = `${provider}:${board}:${externalId}`;
  return `${slugify(title, 60) || 'job'}-${slugify(company, 30) || 'employer'}-${shortHash(key)}${shortHash(key + '#')}`;
}

type PayUnit = 'YEAR' | 'MONTH' | 'WEEK' | 'DAY' | 'HOUR';
const PER: Record<PayUnit, number> = { YEAR: 1, MONTH: 12, WEEK: 52, DAY: 260, HOUR: 2080 };

function normalizeUnit(u: string | null | undefined): PayUnit | null {
  if (!u) return null;
  const low = u.toLowerCase();
  if (low.startsWith('y') || low === 'annual' || low === 'annually') return 'YEAR';
  if (low.startsWith('h')) return 'HOUR';
  if (low.startsWith('mo')) return 'MONTH';
  if (low.startsWith('w')) return 'WEEK';
  if (low.startsWith('d')) return 'DAY';
  return null;
}

function annual(v: number | null | undefined, unit: PayUnit | string | null | undefined): number | null {
  if (v == null || !Number.isFinite(v) || v <= 0) return null;
  const u = (unit ?? 'YEAR') as PayUnit;
  const a = v * (PER[u] ?? 1);
  return a >= 15_000 && a <= 2_000_000 ? Math.round(a) : null;
}

const NUM_RE = String.raw`\$\s?(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s?(k|K)?`;
const RANGE_RE = new RegExp(
  `${NUM_RE}\\s*(?:-|–|—|to)\\s*(?:USD\\s*)?${NUM_RE}(?:\\s*(?:USD|per|/|an?)\\s*(year|yr|annum|annually|hour|hr|month|week))?`,
  'g',
);

function parseNum(s: string, k?: string): number {
  const n = Number(s.replace(/,/g, ''));
  return k ? n * 1000 : n;
}

function salaryFromText(text: string): { min: number; max: number; unit: PayUnit } | null {
  for (const m of text.matchAll(RANGE_RE)) {
    const ctx = text.slice(Math.max(0, m.index! - 160), m.index! + m[0].length + 40).toLowerCase();
    if (!/salary|pay|compensation|wage|range|base|hourly|annual/.test(ctx)) continue;
    const a = parseNum(m[1]!, m[2]);
    const b = parseNum(m[3]!, m[4]);
    if (!(a > 0 && b >= a)) continue;
    const u = (m[5] ?? '').toLowerCase();
    let unit: PayUnit = u.startsWith('h') ? 'HOUR' : u.startsWith('mo') ? 'MONTH' : u.startsWith('w') ? 'WEEK' : 'YEAR';
    if (!m[5] && b < 500) unit = 'HOUR';
    if (annual(a, unit) == null || annual(b, unit) == null) continue;
    return { min: a, max: b, unit };
  }
  return null;
}

function payVsPw(annualMin: number | null, pw1: number | null, pw2: number | null): string {
  if (!annualMin || !pw1) return '';
  if (pw2 && annualMin >= pw2) return 'above2';
  if (annualMin >= pw1) return 'above1';
  return 'below';
}

// Employer name keys (visajobs/src/shared/names.ts)
const LEGAL = [
  'INCORPORATED',
  'INC',
  'CORPORATION',
  'CORP',
  'COMPANY',
  'CO',
  'LIMITED',
  'LTD',
  'LLC',
  'L L C',
  'LLP',
  'L L P',
  'LP',
  'L P',
  'PLLC',
  'P L L C',
  'PLC',
  'PC',
  'P C',
  'PA',
  'P A',
  'NA',
  'N A',
  'GMBH',
  'AG',
  'SA',
  'S A',
  'SAS',
  'SRL',
  'BV',
  'B V',
  'NV',
  'PTY',
  'PVT',
  'PRIVATE',
  'LIMITED LIABILITY COMPANY',
  'LTDA',
  'AB',
  'AS',
  'OY',
  'KK',
  'SE',
  'ULC',
  'LLLP',
  'DBA',
];
const GEO = [
  'USA',
  'US',
  'U S',
  'U S A',
  'AMERICA',
  'AMERICAS',
  'NORTH AMERICA',
  'OF AMERICA',
  'AMERICA INC',
  'INTERNATIONAL',
  'INTL',
  'GLOBAL',
  'WORLDWIDE',
  'HOLDINGS',
  'HOLDING',
  'GROUP',
  'SERVICES',
  'SERVICE',
  'SOLUTIONS',
  'TECHNOLOGIES',
  'TECHNOLOGY',
  'SYSTEMS',
  'ENTERPRISES',
  'CORPORATE',
  'OPERATIONS',
  'US OPERATIONS',
  'NORTH AMERICAN',
  'LABS',
  'THE',
  'OPCO',
  'OPERATING',
  'OPERATING COMPANY',
  'OPERATIONS COMPANY',
];
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const tail = (words: string[]) =>
  new RegExp(
    '(?:\\s(?:' +
      [...words]
        .sort((a, b) => b.length - a.length)
        .map(esc)
        .join('|') +
      '))+$',
  );
const LEGAL_RE = tail(LEGAL);
const GEO_RE = tail(GEO);
const ABBR: Record<string, string> = {
  SVCS: 'SERVICES',
  SVC: 'SERVICES',
  SERV: 'SERVICES',
  UNIV: 'UNIVERSITY',
  MFG: 'MANUFACTURING',
  INTL: 'INTERNATIONAL',
  NATL: 'NATIONAL',
  ASSN: 'ASSOCIATION',
  ASSOC: 'ASSOCIATES',
  DEPT: 'DEPARTMENT',
  CTR: 'CENTER',
  HOSP: 'HOSPITAL',
  MGMT: 'MANAGEMENT',
  MGT: 'MANAGEMENT',
  GRP: 'GROUP',
  SYS: 'SYSTEMS',
  TECHS: 'TECHNOLOGIES',
  LABORATORIES: 'LABS',
  LABORATORY: 'LAB',
  CORPORATION: 'CORP',
  INCORPORATED: 'INC',
  COMPANY: 'CO',
  LIMITED: 'LTD',
  MED: 'MEDICAL',
  HLTH: 'HEALTH',
  COMM: 'COMMUNITY',
  CNTY: 'COUNTY',
};

function clean(name: string | null | undefined): string {
  if (!name) return '';
  let s = String(name)
    .normalize('NFKD')
    .replace(/[^ -~]/g, '')
    .toUpperCase();
  s = s.replace(/&AMP;/g, '&');
  s = s.replace(/\b([A-Z]{1,2})\s*&\s*([A-Z]{1,2})\b/g, '$1$2');
  s = s.replace(/&/g, ' AND ').replace(/\+/g, ' AND ');
  s = s.replace(/[’'`]/g, '');
  s = s.replace(/(?<=\b[A-Z])\.(?=[A-Z]\b)/g, '');
  s = s.replace(/[^A-Z0-9]+/g, ' ');
  s = s.replace(/\b([A-Z]) (?=[A-Z]\b)/g, '$1');
  return s
    .split(' ')
    .filter(Boolean)
    .map((w) => ABBR[w] ?? w)
    .join(' ');
}

function entityKey(name: string | null | undefined): string {
  let s = clean(name);
  if (s.startsWith('THE ')) s = s.slice(4);
  for (let prev = ''; prev !== s;) {
    prev = s;
    s = (' ' + s).replace(LEGAL_RE, '').trim();
    s = s.replace(/\s(AND|OF)$/, '');
  }
  s = (' ' + s + ' ').replace(/ AND /g, ' ').trim();
  return s || clean(name);
}

function brandKey(name: string | null | undefined): string {
  let s = entityKey(name);
  for (let prev = ''; prev !== s;) {
    prev = s;
    s = (' ' + s).replace(GEO_RE, '').trim();
    s = (' ' + s).replace(LEGAL_RE, '').trim();
  }
  s = s.replace(/\b(DOT )?COM\b$/, '').trim();
  return s || entityKey(name);
}

const slugOf = (name: string) =>
  entityKey(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');

function cleanName(n: string): string {
  const base = n.replace(/,?\s+(inc|llc|llp|corp|corporation|co|ltd|lp|plc|pllc|pc|na|n\.a\.)\.?$/i, '').trim();
  return /[a-z]/.test(base)
    ? base
    : base.replace(/\b([A-Z])([A-Z']+)\b/g, (_, a: string, b: string) => a + b.toLowerCase());
}

// HTML to text (visajobs/crawler/src/html.ts)
const NAMED: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“',
  hellip: '…',
  bull: '•',
  middot: '·',
  copy: '©',
  reg: '®',
  trade: '™',
  eacute: 'é',
};
const DROP_WITH_CONTENT =
  /<(script|style|iframe|object|embed|noscript|template|svg|math|form|button|select|textarea)\b[\s\S]*?<\/\1\s*>/gi;

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(DROP_WITH_CONTENT, ' ')
      .replace(/<(br|\/p|\/li|\/h[1-6]|\/div|\/tr)\b[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim();
}

// ---- Reference data loading -----------------------------------------------------------------------------------------

interface SponsorInfo {
  id: number;
  slug: string;
  name: string;
  brand_key: string;
  entity_key: string;
  staffing: number;
  lca_cert_3y: number;
}

interface BrandCtx {
  sponsorId: number;
  slug: string;
  name: string;
  brandKey: string;
  staffing: number;
  lca3y: number;
  ids: number[];
  titles: Map<string, { soc: string | null; n: number }>;
  socState: Map<string, number>;
  soc: Map<string, number>;
  loaded: boolean;
}

interface Refs {
  titleSoc: Map<string, { soc: string; n: number; share: number }>;
  cityState: Map<string, string>;
  places: Map<string, [number, number]>;
  wages: Map<string, { l1: number | null; l2: number | null }>;
}

function parsePlacesSql(sqlPath: string): Map<string, [number, number]> {
  const txt = readFileSync(sqlPath, 'utf8');
  const best = new Map<string, { lat: number; lng: number; aland: number }>();
  // Tuples: ('AL','abanda','Abanda',33.091627,-85.527029,7764032.0)
  const re = /\('([A-Z]{2})','((?:[^']|'')*)','(?:[^']|'')*',(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)\)/g;
  for (let m; (m = re.exec(txt));) {
    const state = m[1]!;
    const ck = m[2]!.replace(/''/g, "'");
    const lat = Number(m[3]);
    const lng = Number(m[4]);
    const aland = Number(m[5]);
    const key = `${state}|${ck}`;
    const prev = best.get(key);
    if (!prev || aland > prev.aland) best.set(key, { lat, lng, aland });
  }
  const out = new Map<string, [number, number]>();
  for (const [k, v] of best) out.set(k, [v.lat, v.lng]);
  return out;
}

function placePoint(
  places: Map<string, [number, number]>,
  city: string | null,
  state: string | null,
): [number, number] | null {
  if (!city || !state) return null;
  const k = city.toLowerCase().trim();
  return (
    places.get(`${state}|${k}`) ??
    places.get(`${state}|${k.replace(/^saint /, 'st. ')}`) ??
    places.get(`${state}|${k.replace(/^st\.? /, 'saint ')}`) ??
    null
  );
}

const SPLIT_TITLE = /\s[-–—|:]\s|,|\(|\//;
function socFor(brand: BrandCtx | null, refs: Refs, title: string): { soc: string | null; tk: string | null } {
  const tk = titleKey(title);
  if (!tk) return { soc: null, tk };
  const head = titleKey(title.split(SPLIT_TITLE)[0]);
  for (const v of [tk, head]) {
    if (!v) continue;
    const st = brand?.titles.get(v);
    if (st?.soc) return { soc: st.soc, tk };
    const g = refs.titleSoc.get(v);
    if (g) return { soc: g.soc, tk };
  }
  const words = (head ?? tk).split(' ');
  const cands = [
    ...words.slice(1, -1).map((_, i) => words.slice(i + 1).join(' ')),
    words.slice(-3).join(' '),
    words.slice(-2).join(' '),
  ];
  for (const c of cands) {
    const g = refs.titleSoc.get(c);
    if (g && g.n >= 20 && g.share >= 0.5) return { soc: g.soc, tk };
  }
  return { soc: null, tk };
}

function formatCategory(cat: string | null | undefined): string {
  if (!cat || cat === 'other' || cat === 'unknown') return '';
  return cat
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

// ---- Helpers for stats & seeds --------------------------------------------------------------------------------------

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return sorted[idx]!;
}

function lengthStats(arr: number[]) {
  if (!arr.length) return { count: 0, min: 0, p50: 0, avg: 0, p95: 0, max: 0 };
  arr.sort((a, b) => a - b);
  let sum = 0;
  for (const x of arr) sum += x;
  return {
    count: arr.length,
    min: arr[0]!,
    p50: percentile(arr, 0.5),
    avg: Math.round((sum / arr.length) * 10) / 10,
    p95: percentile(arr, 0.95),
    max: arr[arr.length - 1]!,
  };
}

function makeTypoVariants(word: string): { typo: string; kind: string }[] {
  const out: { typo: string; kind: string }[] = [];
  if (word.length < 5) return out;
  // 1-edit substitution in middle
  const mid = Math.floor(word.length / 2);
  const subChar = word[mid] === 'e' ? 'a' : 'e';
  out.push({ typo: word.slice(0, mid) + subChar + word.slice(mid + 1), kind: 'sub-mid-1' });
  // 1-edit deletion
  out.push({ typo: word.slice(0, mid) + word.slice(mid + 1), kind: 'del-mid-1' });
  // 1-edit transposition
  if (word[mid] !== word[mid + 1] && mid + 1 < word.length) {
    out.push({
      typo: word.slice(0, mid) + word[mid + 1]! + word[mid]! + word.slice(mid + 2),
      kind: 'swap-1',
    });
  }
  // first-letter typo
  const firstSub = word[0] === 'a' ? 'e' : word[0] === 's' ? 'z' : 'a';
  out.push({ typo: firstSub + word.slice(1), kind: 'first-letter-1' });
  // 2-edit typo (for words >= 7 chars)
  if (word.length >= 7) {
    const c1 = word[2] === 'o' ? 'i' : 'o';
    const c2 = word[5] === 'a' ? 'u' : 'a';
    out.push({ typo: word.slice(0, 2) + c1 + word.slice(3, 5) + c2 + word.slice(6), kind: 'sub-2' });
  }
  return out;
}

// ---- Main extraction ------------------------------------------------------------------------------------------------

interface RawFreehireJob {
  public_slug?: string;
  source?: string;
  external_id?: string;
  url?: string;
  title?: string;
  company?: string;
  company_slug?: string;
  location?: string;
  description?: string;
  countries?: string[];
  cities?: string[];
  work_mode?: string;
  team?: string;
  posted_at?: string;
  created_at?: string;
  enrichment?: {
    category?: string;
    employment_type?: string;
    salary_min?: number;
    salary_max?: number;
    salary_currency?: string;
    salary_period?: string;
  };
}

// Deterministic fallback epoch when a posting has no valid posted_at/created_at:
// 2026-11-18T00:00:00Z (the date of the freehire crawl snapshot)
const FALLBACK_POSTED_EPOCH = 1794960000;

function parseEpoch(s: string | null | undefined, fallback: string | null | undefined): number {
  for (const v of [s, fallback]) {
    if (!v) continue;
    const t = Date.parse(v);
    if (Number.isFinite(t) && t > 946684800000 && t < 2000000000000) return Math.floor(t / 1000);
  }
  return FALLBACK_POSTED_EPOCH;
}

async function main() {
  const args = process.argv.slice(2);
  let visajobsRoot = process.env.VISAJOBS_DIR ? resolve(process.env.VISAJOBS_DIR) : '';
  let outDir = resolve('bench/visajobs/data');
  for (let i = 0; i < args.length; i++) {
    if ((args[i] === '--visajobs-dir' || args[i] === '--visajobs') && args[i + 1]) visajobsRoot = resolve(args[++i]!);
    else if (args[i] === '--out' && args[i + 1]) outDir = resolve(args[++i]!);
  }
  if (!visajobsRoot) {
    throw new Error(
      'Missing VisaJobs directory. Pass --visajobs-dir <path/to/visajobs> or set the VISAJOBS_DIR environment variable.',
    );
  }

  const t0 = Date.now();
  const dbPath = join(visajobsRoot, 'data/work/visajobs.db');
  const placesPath = join(visajobsRoot, 'data/work/places.sql');
  const matchesPath = join(visajobsRoot, 'data/work/company_matches.json');
  const fhResultsPath = join(visajobsRoot, 'data/work/boards/fh_results.jsonl');
  const fhDir = join(visajobsRoot, 'data/raw/freehire');

  for (const p of [dbPath, placesPath, matchesPath, fhResultsPath, fhDir]) {
    if (!existsSync(p)) throw new Error(`Missing required input: ${p}`);
  }
  mkdirSync(outDir, { recursive: true });

  console.log(`[extract] Opening ${dbPath} (read-only)...`);
  const db = new DatabaseSync(dbPath, { readOnly: true });

  // 1. Load reference tables
  const titleSoc = new Map<string, { soc: string; n: number; share: number }>();
  for (const r of db
    .prepare('SELECT title_key k, soc_code s, n, share FROM title_soc WHERE share >= 0.35 AND n >= 3')
    .all() as {
    k: string;
    s: string;
    n: number;
    share: number;
  }[]) {
    titleSoc.set(r.k, { soc: r.s, n: r.n, share: r.share });
  }

  const cityState = new Map<string, string>();
  for (const r of db.prepare('SELECT city_key k, state s FROM city_state WHERE share >= 0.8 AND n >= 20').all() as {
    k: string;
    s: string;
  }[]) {
    cityState.set(r.k, r.s);
  }

  const wages = new Map<string, { l1: number | null; l2: number | null }>();
  for (const r of db.prepare('SELECT soc_code, state, pw_l1, pw_l2 FROM wage_stats').all() as {
    soc_code: string;
    state: string;
    pw_l1: number | null;
    pw_l2: number | null;
  }[]) {
    wages.set(`${r.soc_code}|${r.state}`, { l1: r.pw_l1, l2: r.pw_l2 });
  }

  const places = parsePlacesSql(placesPath);
  const refs: Refs = { titleSoc, cityState, places, wages };
  console.log(
    `[extract] Refs loaded (${Date.now() - t0}ms): title_soc=${titleSoc.size}, city_state=${cityState.size}, wages=${wages.size}, places=${places.size}`,
  );

  // 2. Load sponsors & brand index
  const byBrand = new Map<string, BrandCtx>();
  const slugToBrand = new Map<string, string>();
  const entityToBrand = new Map<string, string>();

  const sponsorsRows = db
    .prepare(
      'SELECT id, slug, name, brand_key, entity_key, staffing, lca_cert_3y FROM sponsors WHERE perm_only = 0 ORDER BY lca_cert_3y DESC, id ASC',
    )
    .all() as unknown as SponsorInfo[];

  for (const s of sponsorsRows) {
    let ctx = byBrand.get(s.brand_key);
    if (!ctx) {
      ctx = {
        sponsorId: s.id,
        slug: s.slug,
        name: s.name,
        brandKey: s.brand_key,
        staffing: s.staffing ?? 0,
        lca3y: s.lca_cert_3y ?? 0,
        ids: [],
        titles: new Map(),
        socState: new Map(),
        soc: new Map(),
        loaded: false,
      };
      byBrand.set(s.brand_key, ctx);
    }
    if (ctx.ids.length < 20) ctx.ids.push(s.id);
    if (!slugToBrand.has(s.slug)) slugToBrand.set(s.slug, s.brand_key);
    if (!entityToBrand.has(s.entity_key)) entityToBrand.set(s.entity_key, s.brand_key);
  }

  // Also map sponsor_aliases.alias_key -> brand_key for fallback resolution
  const sponsorIdToBrand = new Map<number, string>();
  for (const s of sponsorsRows) sponsorIdToBrand.set(s.id, s.brand_key);
  const aliasToBrand = new Map<string, string>();
  for (const r of db.prepare('SELECT sponsor_id, alias_key FROM sponsor_aliases ORDER BY n DESC').all() as {
    sponsor_id: number;
    alias_key: string;
  }[]) {
    if (!aliasToBrand.has(r.alias_key)) {
      const bk = sponsorIdToBrand.get(r.sponsor_id);
      if (bk) aliasToBrand.set(r.alias_key, bk);
    }
  }

  // Load explicit freehire slug -> brand_key mappings from fh_results.jsonl + company_matches.json
  const fhSlugToBrand = new Map<string, string>();
  for (const line of readFileSync(fhResultsPath, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const rec = JSON.parse(line) as { brand_key?: string; companies?: { slug?: string }[] };
    if (!rec.brand_key || !rec.companies) continue;
    for (const c of rec.companies) {
      if (c.slug && !fhSlugToBrand.has(c.slug)) fhSlugToBrand.set(c.slug, rec.brand_key);
    }
  }
  const cm = JSON.parse(readFileSync(matchesPath, 'utf8')) as {
    slug?: string;
    brand_key?: string;
    sponsor_slug?: string;
  }[];
  for (const m of cm) {
    if (m.slug && m.brand_key && !fhSlugToBrand.has(m.slug)) fhSlugToBrand.set(m.slug, m.brand_key);
  }
  console.log(
    `[extract] Sponsors loaded (${Date.now() - t0}ms): ${sponsorsRows.length} rows, ${byBrand.size} brands, ${fhSlugToBrand.size} freehire slug mappings`,
  );

  // Helper to resolve a freehire posting's brand context & hydrate its titles/soc_state from visajobs.db
  const stmtBrandTitles = db.prepare('SELECT title_key k, soc_code soc, n FROM sponsor_titles WHERE sponsor_id = ?');
  const stmtBrandSocState = db.prepare('SELECT soc_code soc, state, n FROM sponsor_soc_state WHERE sponsor_id = ?');

  function hydrateBrand(ctx: BrandCtx): BrandCtx {
    if (ctx.loaded) return ctx;
    for (const sid of ctx.ids) {
      for (const r of stmtBrandTitles.all(sid) as { k: string; soc: string | null; n: number }[]) {
        const cur = ctx.titles.get(r.k);
        if (!cur) ctx.titles.set(r.k, { soc: r.soc, n: r.n });
        else ctx.titles.set(r.k, { soc: cur.soc ?? r.soc, n: cur.n + r.n });
      }
      for (const r of stmtBrandSocState.all(sid) as { soc: string; state: string; n: number }[]) {
        const k = `${r.soc}|${r.state}`;
        ctx.socState.set(k, (ctx.socState.get(k) ?? 0) + r.n);
        ctx.soc.set(r.soc, (ctx.soc.get(r.soc) ?? 0) + r.n);
      }
    }
    ctx.loaded = true;
    return ctx;
  }

  function resolveBrand(companySlug: string | undefined, companyName: string | undefined): BrandCtx | null {
    if (companySlug) {
      const bk = fhSlugToBrand.get(companySlug) ?? slugToBrand.get(companySlug);
      if (bk) {
        const c = byBrand.get(bk);
        if (c) return hydrateBrand(c);
      }
    }
    if (companyName) {
      const ek = entityKey(companyName);
      const bk = brandKey(companyName);
      const sl = slugOf(companyName);
      const foundBk =
        (ek ? entityToBrand.get(ek) : undefined) ??
        (bk && byBrand.has(bk) ? bk : undefined) ??
        (sl ? slugToBrand.get(sl) : undefined) ??
        (ek ? aliasToBrand.get(ek) : undefined);
      if (foundBk) {
        const c = byBrand.get(foundBk);
        if (c) return hydrateBrand(c);
      }
    }
    return null;
  }

  // 3. Scan freehire JSON files deterministically
  const allFiles = readdirSync(fhDir)
    .filter((f) => f.endsWith('.json'))
    .sort();
  console.log(`[extract] Scanning ${allFiles.length} freehire cache files...`);

  const headBuf = Buffer.allocUnsafe(256);
  const seenKeys = new Set<string>();
  const rawRecords: { dedupeKey: string; posted: number; doc: JobDoc }[] = [];

  let jobFilesCount = 0;
  let totalRawItems = 0;
  let skippedNonUs = 0;
  let matchedSponsors = 0;
  let unmatchedSponsors = 0;
  let dupesSkipped = 0;

  const lookupCity = (k: string) => refs.cityState.get(k);

  for (const fname of allFiles) {
    const fp = join(fhDir, fname);
    const fd = openSync(fp, 'r');
    const bytesRead = readSync(fd, headBuf, 0, 256, 0);
    closeSync(fd);
    if (!headBuf.subarray(0, bytesRead).includes('/jobs/search')) continue;

    jobFilesCount++;
    const parsed = JSON.parse(readFileSync(fp, 'utf8')) as { body?: { data?: RawFreehireJob[] } };
    const items = parsed.body?.data;
    if (!Array.isArray(items)) continue;

    for (const it of items) {
      if (!it || typeof it !== 'object') continue;
      totalRawItems++;
      const dedupeKey = it.public_slug || it.external_id || it.url;
      if (!dedupeKey) continue;
      if (seenKeys.has(dedupeKey)) {
        dupesSkipped++;
        continue;
      }
      seenKeys.add(dedupeKey);

      const title = (it.title ?? '').trim();
      if (!title) continue;

      const countries = Array.isArray(it.countries) ? it.countries.map((c) => String(c).toUpperCase()) : [];
      const usOnly = countries.length === 0 || countries.includes('US') || countries.includes('USA');
      const workplace =
        it.work_mode === 'remote' || it.work_mode === 'hybrid' || it.work_mode === 'onsite' ? it.work_mode : undefined;

      // Resolve US place (exact visajobs usPlace logic)
      const locStr = (it.location ?? '').trim();
      let place: Place | null = null;
      let firstUs: Place | null = null;
      for (const part of (locStr || '').split(/\s*;\s*|\s+\|\s+/)) {
        const pl = parsePlace(part, usOnly ? 'US' : null, lookupCity);
        if (pl.us && pl.state) {
          place = { ...pl, remote: pl.remote || workplace === 'remote' };
          break;
        }
        if (pl.us && !firstUs) firstUs = pl;
      }
      if (!place && firstUs) place = { ...firstUs, remote: firstUs.remote || workplace === 'remote' };
      // If freehire supplied cities[] and we still lack city/state, try cities[0]
      if ((!place || !place.state) && Array.isArray(it.cities) && it.cities.length) {
        const plCity = parsePlace(it.cities[0], usOnly ? 'US' : null, lookupCity);
        if (plCity.us && plCity.state) {
          place = {
            us: true,
            state: plCity.state,
            city: plCity.city,
            remote: (place?.remote ?? false) || plCity.remote || workplace === 'remote',
          };
        }
      }
      if (!place && usOnly) {
        place = { us: true, state: null, city: null, remote: workplace === 'remote' || /\bremote\b/i.test(locStr) };
      }
      if (!place) {
        skippedNonUs++;
        continue;
      }

      const brand = resolveBrand(it.company_slug, it.company);
      if (brand) matchedSponsors++;
      else unmatchedSponsors++;

      const { soc, tk } = socFor(brand, refs, title);
      const state = place.state ?? '';
      const nSocState = brand && soc && state ? (brand.socState.get(`${soc}|${state}`) ?? 0) : 0;
      const nSoc = brand && soc ? (brand.soc.get(soc) ?? 0) : 0;
      const nTitle = brand && tk ? (brand.titles.get(tk)?.n ?? 0) : 0;
      const tier = tierOf(nSocState, nSoc, nTitle);
      const role = roleFor(title, soc);
      const remoteFlag = place.remote || workplace === 'remote' ? 1 : workplace === 'hybrid' ? 2 : 0;

      // Salary: structured enrichment first, else salaryFromText(htmlToText(description))
      const enr = it.enrichment ?? {};
      let salaryMin: number | null = typeof enr.salary_min === 'number' && enr.salary_min > 0 ? enr.salary_min : null;
      let salaryMax: number | null = typeof enr.salary_max === 'number' && enr.salary_max > 0 ? enr.salary_max : null;
      let salaryUnit: PayUnit | null = normalizeUnit(enr.salary_period) ?? (salaryMin || salaryMax ? 'YEAR' : null);
      if (enr.salary_currency && enr.salary_currency.toUpperCase() !== 'USD') {
        salaryMin = salaryMax = salaryUnit = null;
      }
      if (salaryMin == null && salaryMax == null && it.description) {
        const plain = htmlToText(it.description);
        const found = salaryFromText(plain);
        if (found) ({ min: salaryMin, max: salaryMax, unit: salaryUnit } = found);
      }
      const annualMin = annual(salaryMin ?? salaryMax, salaryUnit);

      // Prevailing wage comparison
      const wRow = soc ? (refs.wages.get(`${soc}|${state}`) ?? refs.wages.get(`${soc}|`) ?? null) : null;
      const pay = payVsPw(annualMin, wRow?.l1 ?? null, wRow?.l2 ?? null);

      const companyDisplay = (it.company ?? '').trim() || (brand ? cleanName(brand.name) : 'Unknown');
      const csl = brand ? brand.slug : (it.company_slug ?? slugify(companyDisplay, 60));
      const sponsorId = brand ? brand.sponsorId : 0;
      const provider = it.source ?? 'ats';
      const extId = it.external_id ?? dedupeKey;
      const board = it.company_slug ?? 'board';
      const slug = jobSlug(provider, board, extId, title, companyDisplay);
      const locationOut =
        place.city && place.state
          ? `${place.city}, ${place.state}`
          : place.state
            ? place.state
            : locStr || 'United States';
      const cityOut = place.city && place.state ? `${place.city}, ${place.state}` : '';
      const departmentOut = (it.team ?? '').trim() || formatCategory(enr.category);
      const posted = parseEpoch(it.posted_at, it.created_at);
      const pt = placePoint(refs.places, place.city, place.state);

      const doc: JobDoc = {
        ...(pt ? { lat: pt[0], lng: pt[1] } : {}),
        id: '', // assigned after chronological sort
        slug,
        title,
        company: companyDisplay,
        csl,
        sponsor: sponsorId,
        location: locationOut,
        department: departmentOut,
        state,
        city: cityOut,
        remote: remoteFlag,
        tier,
        nst: nSocState,
        nsoc: nSoc,
        soc: soc ?? '',
        role: role ?? '',
        staffing: brand?.staffing ? 1 : 0,
        pay,
        salary: annualMin ?? 0,
        smin: salaryMin ?? 0,
        smax: salaryMax ?? 0,
        unit: salaryUnit ?? '',
        posted,
      };

      rawRecords.push({ dedupeKey, posted, doc });
    }
  }

  db.close();
  console.log(
    `[extract] Parsed ${jobFilesCount} job files (${Date.now() - t0}ms): ${rawRecords.length} docs (raw=${totalRawItems}, dupes=${dupesSkipped}, nonUS=${skippedNonUs}, sponsorMatched=${matchedSponsors}, unmatched=${unmatchedSponsors})`,
  );

  // 4. Deterministic chronological sort so id ("1".."N") correlates with posted (like prod D1 rowids)
  rawRecords.sort(
    (a, b) => a.posted - b.posted || (a.dedupeKey < b.dedupeKey ? -1 : a.dedupeKey > b.dedupeKey ? 1 : 0),
  );

  // Ensure unique slugs + assign sequential string IDs + write NDJSON + compute SHA256 & stats
  const ndjsonPath = join(outDir, 'visajobs-real.ndjson');
  const ws = createWriteStream(ndjsonPath, { encoding: 'utf8' });
  const hasher = createHash('sha256');
  const usedSlugs = new Set<string>();

  let totalBytes = 0;
  let geoCount = 0;
  let salaryPositive = 0;

  const titleLens: number[] = [];
  const companyLens: number[] = [];
  const locationLens: number[] = [];
  const departmentLens: number[] = [];
  const docByteLens: number[] = [];
  const salaries: number[] = [];
  const nstVals: number[] = [];
  const postedVals: number[] = [];

  const counts = {
    state: new Map<string, number>(),
    city: new Map<string, number>(),
    remote: new Map<number, number>(),
    tier: new Map<string, number>(),
    staffing: new Map<number, number>(),
    sponsor: new Map<number, number>(),
    role: new Map<string, number>(),
    pay: new Map<string, number>(),
    soc: new Map<string, number>(),
    department: new Map<string, number>(),
  };

  // Real query-seed aggregators
  const termDf = new Map<string, number>();
  const bigramDf = new Map<string, number>();
  const trigramDf = new Map<string, number>();
  const companyStats = new Map<
    number,
    { sponsor: number; csl: string; company: string; jobs: number; staffing: number }
  >();
  const cityCoords = new Map<string, { city: string; state: string; jobs: number; lat: number; lng: number }>();

  const inc = <K>(m: Map<K, number>, k: K) => m.set(k, (m.get(k) ?? 0) + 1);
  const STOP_TOKENS = new Set([
    'and',
    'the',
    'for',
    'with',
    'of',
    'in',
    'to',
    'at',
    'on',
    'or',
    'a',
    'an',
    'us',
    'usa',
    'united',
    'states',
    'ii',
    'iii',
    'iv',
    'sr',
    'jr',
    'inc',
    'llc',
    'corp',
    'co',
    'ltd',
    'remote',
    'hybrid',
    'onsite',
    'full',
    'time',
  ]);

  for (let i = 0; i < rawRecords.length; i++) {
    const rec = rawRecords[i]!;
    const doc = rec.doc;
    doc.id = String(i + 1);
    if (usedSlugs.has(doc.slug)) {
      doc.slug = `${doc.slug}-${i + 1}`;
    }
    usedSlugs.add(doc.slug);

    const line = JSON.stringify(doc) + '\n';
    const byteLen = Buffer.byteLength(line, 'utf8');
    totalBytes += byteLen;
    docByteLens.push(byteLen - 1);
    hasher.update(line);
    if (!ws.write(line)) {
      await new Promise<void>((res) => ws.once('drain', res));
    }

    // Field stats
    titleLens.push(doc.title.length);
    companyLens.push(doc.company.length);
    locationLens.push(doc.location.length);
    if (doc.department) departmentLens.push(doc.department.length);
    if (doc.lat != null && doc.lng != null) geoCount++;
    if (doc.salary > 0) {
      salaryPositive++;
      salaries.push(doc.salary);
    }
    nstVals.push(doc.nst);
    postedVals.push(doc.posted);

    inc(counts.state, doc.state);
    inc(counts.city, doc.city);
    inc(counts.remote, doc.remote);
    inc(counts.tier, doc.tier);
    inc(counts.staffing, doc.staffing);
    inc(counts.sponsor, doc.sponsor);
    inc(counts.role, doc.role);
    inc(counts.pay, doc.pay);
    inc(counts.soc, doc.soc);
    if (doc.department) inc(counts.department, doc.department);

    // Company stats
    if (doc.sponsor > 0) {
      const cs = companyStats.get(doc.sponsor);
      if (cs) cs.jobs++;
      else
        companyStats.set(doc.sponsor, {
          sponsor: doc.sponsor,
          csl: doc.csl,
          company: doc.company,
          jobs: 1,
          staffing: doc.staffing,
        });
    }

    // City + lat/lng for geo seeds
    if (doc.city && doc.lat != null && doc.lng != null) {
      const cc = cityCoords.get(doc.city);
      if (cc) cc.jobs++;
      else cityCoords.set(doc.city, { city: doc.city, state: doc.state, jobs: 1, lat: doc.lat, lng: doc.lng });
    }

    // Vocabulary / phrase DF across the 4 indexed text fields
    const docTokens = new Set<string>();
    const titleToks = doc.title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim()
      .split(' ')
      .filter((w) => w.length >= 2 && !/^\d+$/.test(w));

    for (const w of titleToks) docTokens.add(w);
    for (const fieldText of [doc.company, doc.location, doc.department]) {
      if (!fieldText) continue;
      for (const w of fieldText
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim()
        .split(' ')) {
        if (w.length >= 2 && !/^\d+$/.test(w)) docTokens.add(w);
      }
    }
    for (const w of docTokens) inc(termDf, w);

    // Title bigrams & trigrams (real multi-term job title queries)
    const seenBg = new Set<string>();
    const seenTg = new Set<string>();
    for (let j = 0; j + 1 < titleToks.length; j++) {
      const a = titleToks[j]!;
      const b = titleToks[j + 1]!;
      if (STOP_TOKENS.has(a) || STOP_TOKENS.has(b)) continue;
      const bg = `${a} ${b}`;
      if (!seenBg.has(bg)) {
        seenBg.add(bg);
        inc(bigramDf, bg);
      }
      if (j + 2 < titleToks.length) {
        const c = titleToks[j + 2]!;
        if (!STOP_TOKENS.has(c)) {
          const tg = `${a} ${b} ${c}`;
          if (!seenTg.has(tg)) {
            seenTg.add(tg);
            inc(trigramDf, tg);
          }
        }
      }
    }
  }

  await new Promise<void>((res, rej) => {
    ws.on('finish', res);
    ws.on('error', rej);
    ws.end();
  });

  const sha256 = hasher.digest('hex');
  const docCount = rawRecords.length;

  const topEntries = <K extends string | number>(m: Map<K, number>, n: number): [K, number][] =>
    [...m.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]))).slice(0, n);

  const mapToObj = <K extends string | number>(m: Map<K, number>): Record<string, number> =>
    Object.fromEntries(
      [...m.entries()]
        .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
        .map(([k, v]) => [String(k), v]),
    );

  postedVals.sort((a, b) => a - b);
  nstVals.sort((a, b) => a - b);

  // 5. Write manifest.json
  const manifest = {
    version: 1,
    source: 'visajobs/data/raw/freehire + visajobs.db + places.sql',
    schema: 'visajobs/src/shared/search-schema.ts (JobDoc, 25 fields)',
    file: 'visajobs-real.ndjson',
    docCount,
    byteSize: totalBytes,
    sha256,
    avgBytesPerDoc: Math.round((totalBytes / Math.max(1, docCount)) * 10) / 10,
    docBytesStats: lengthStats(docByteLens),
    extraction: {
      freehireJobFiles: jobFilesCount,
      rawItemsRead: totalRawItems,
      duplicatesSkipped: dupesSkipped,
      nonUsSkipped: skippedNonUs,
      sponsorMatched: matchedSponsors,
      sponsorUnmatched: unmatchedSponsors,
    },
    geoCoverage: {
      withLatLng: geoCount,
      share: Math.round((geoCount / Math.max(1, docCount)) * 10000) / 10000,
    },
    salaryCoverage: {
      withSalary: salaryPositive,
      share: Math.round((salaryPositive / Math.max(1, docCount)) * 10000) / 10000,
      stats: lengthStats(salaries),
    },
    postedRange: {
      minEpoch: postedVals[0] ?? 0,
      p50Epoch: percentile(postedVals, 0.5),
      maxEpoch: postedVals[postedVals.length - 1] ?? 0,
      recommendedNowEpoch: postedVals[postedVals.length - 1] ?? FALLBACK_POSTED_EPOCH,
    },
    nstStats: lengthStats(nstVals),
    textLengths: {
      title: lengthStats(titleLens),
      company: lengthStats(companyLens),
      location: lengthStats(locationLens),
      department: lengthStats(departmentLens),
    },
    cardinalities: {
      state: counts.state.size,
      city: counts.city.size,
      remote: counts.remote.size,
      tier: counts.tier.size,
      staffing: counts.staffing.size,
      sponsor: counts.sponsor.size,
      role: counts.role.size,
      pay: counts.pay.size,
      soc: counts.soc.size,
      department: counts.department.size,
      uniqueTokens: termDf.size,
    },
    distributions: {
      tier: mapToObj(counts.tier),
      remote: mapToObj(counts.remote),
      staffing: mapToObj(counts.staffing),
      pay: mapToObj(counts.pay),
      role: mapToObj(counts.role),
      stateTop20: topEntries(counts.state, 20),
      cityTop20: topEntries(counts.city, 20),
      socTop20: topEntries(counts.soc, 20),
    },
  };

  const manifestPath = join(outDir, 'manifest.json');
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');

  // 6. Write query-seeds.json (real vocabulary, phrases, typos, companies, geo cities, facets)
  const contentTerms = [...termDf.entries()]
    .filter(([t]) => t.length >= 3 && !STOP_TOKENS.has(t) && /^[a-z]+$/.test(t))
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));

  const broadTerms = contentTerms
    .filter(([, df]) => df >= 1500)
    .slice(0, 120)
    .map(([term, df]) => ({ term, df }));
  const mediumTerms = contentTerms
    .filter(([, df]) => df >= 200 && df < 1500)
    .slice(0, 200)
    .map(([term, df]) => ({ term, df }));
  const rareTerms = contentTerms
    .filter(([, df]) => df >= 8 && df < 100)
    .filter((_, i) => i % Math.max(1, Math.floor(contentTerms.filter(([, d]) => d >= 8 && d < 100).length / 200)) === 0)
    .slice(0, 200)
    .map(([term, df]) => ({ term, df }));

  const topBigrams = [...bigramDf.entries()]
    .filter(([, df]) => df >= 25)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 200)
    .map(([phrase, df]) => ({ phrase, df }));

  const topTrigrams = [...trigramDf.entries()]
    .filter(([, df]) => df >= 15)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 150)
    .map(([phrase, df]) => ({ phrase, df }));

  // Verify zero-hit realistic query terms against the exact corpus vocabulary
  const zeroCandidates = [
    'quantumcomputing',
    'zkrollup',
    'astrobiologist',
    'xenotransplant',
    'cryoengine',
    'hyperloop',
    'terraformist',
    'rustacean',
    'cobolmaster',
    'solarpunk',
    'nanobot',
    'exascale',
    'bionics',
    'photolithographer',
    'neuroprosthetics',
    'spaceplane',
    'suborbital',
    'magnetohydrodynamics',
    'tokamak',
    'stellarator',
    'paleobotanist',
    'vulcanologist',
    'cryptozoologist',
    'archivistx',
    'blockchainarchitect',
    'metaversepm',
    'web3auditor',
    'soliditydev',
    'cairoengineer',
    'movecompiler',
    'holography',
    'acoustician',
    'speleologist',
    'mycologist',
    'ichthyologist',
    'ornithologist',
    'xylophonist',
    'cartomancer',
    'alchemist',
    'transmutator',
    'clockmaker',
    'luthier',
    'glassblower',
    'blacksmithing',
    'falconer',
    'beekeeper',
    'sommelierx',
    'mixologistx',
    'zxqengineer',
    'qwertydev',
    'flubberanalyst',
    'unobtainium',
    'mithril',
    'vibranium',
  ];
  const zeroHitTerms = zeroCandidates.filter((t) => !termDf.has(t));

  // Prefix seeds (3..6 char prefixes of real domain words with high DF)
  const prefixSeen = new Set<string>();
  const prefixSeeds: { prefix: string; exampleTerm: string; exampleDf: number }[] = [];
  for (const { term, df } of [...broadTerms.slice(0, 60), ...mediumTerms.slice(0, 60)]) {
    for (const len of [3, 4, 5, 6]) {
      if (term.length <= len) continue;
      const pfx = term.slice(0, len);
      if (prefixSeen.has(pfx)) continue;
      prefixSeen.add(pfx);
      prefixSeeds.push({ prefix: pfx, exampleTerm: term, exampleDf: df });
    }
    if (prefixSeeds.length >= 160) break;
  }

  // Typo seeds (verified typo itself is NOT in corpus vocabulary!)
  const typoSeeds: { typo: string; intended: string; intendedDf: number; kind: string }[] = [];
  for (const { term, df } of [...broadTerms.slice(0, 80), ...mediumTerms.slice(0, 60)]) {
    for (const v of makeTypoVariants(term)) {
      if (!termDf.has(v.typo)) {
        typoSeeds.push({ typo: v.typo, intended: term, intendedDf: df, kind: v.kind });
      }
    }
    if (typoSeeds.length >= 250) break;
  }

  // VisaJobs schema synonyms with actual corpus DF
  const synonyms: Record<string, { expandsTo: string; shortDf: number; expandedDf: number }> = {};
  for (const [k, exp] of Object.entries({
    swe: 'software',
    sde: 'software',
    ml: 'machine',
    pm: 'product',
    sre: 'reliability',
    qa: 'quality',
    ds: 'data',
  })) {
    synonyms[k] = { expandsTo: exp, shortDf: termDf.get(k) ?? 0, expandedDf: termDf.get(exp) ?? 0 };
  }

  const allCompanies = [...companyStats.values()].sort((a, b) => b.jobs - a.jobs || a.csl.localeCompare(b.csl));
  const topCompanies = allCompanies.slice(0, 200);
  const tailCompanies = allCompanies.filter((c) => c.jobs >= 2 && c.jobs <= 10).slice(0, 100);

  const geoCities = [...cityCoords.values()]
    .sort((a, b) => b.jobs - a.jobs || a.city.localeCompare(b.city))
    .slice(0, 150);

  const querySeeds = {
    corpusSha256: sha256,
    docCount,
    nowEpoch: manifest.postedRange.recommendedNowEpoch,
    broadTerms,
    mediumTerms,
    rareTerms,
    zeroHitTerms,
    topBigrams,
    topTrigrams,
    prefixSeeds,
    typoSeeds,
    synonyms,
    topCompanies,
    tailCompanies,
    geoCities,
    states: topEntries(counts.state, 60)
      .filter(([s]) => s !== '')
      .map(([state, jobs]) => ({ state, jobs })),
    roles: topEntries(counts.role, 40)
      .filter(([r]) => r !== '')
      .map(([role, jobs]) => ({ role, jobs })),
    socs: topEntries(counts.soc, 100)
      .filter(([s]) => s !== '')
      .map(([soc, jobs]) => ({ soc, jobs })),
    tiers: mapToObj(counts.tier),
    remote: mapToObj(counts.remote),
    pay: mapToObj(counts.pay),
    staffing: mapToObj(counts.staffing),
    salaryThresholds: [60000, 80000, 100000, 120000, 150000, 200000],
    dayWindows: [1, 7, 30],
    radiusMiles: [10, 25, 50, 100],
  };

  const seedsPath = join(outDir, 'query-seeds.json');
  writeFileSync(seedsPath, JSON.stringify(querySeeds, null, 2) + '\n');

  console.log(`[extract] Done in ${((Date.now() - t0) / 1000).toFixed(1)}s:`);
  console.log(
    `  NDJSON:   ${ndjsonPath} (${docCount.toLocaleString()} docs, ${(totalBytes / 1048576).toFixed(2)} MB, avg ${manifest.avgBytesPerDoc} B/doc)`,
  );
  console.log(`  SHA256:   ${sha256}`);
  console.log(`  Manifest: ${manifestPath}`);
  console.log(`  Seeds:    ${seedsPath}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
