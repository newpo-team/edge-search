/**
 * Deterministic synthetic job-posting corpus: realistic titles, companies (Zipf-distributed), US locations,
 * salaries, skills and ~400–900 character descriptions. Streams documents one at a time (constant memory), so millions
 * can be generated on a small machine. Same seed + index → same document, so any slice can be regenerated.
 *
 *   for (const job of jobs({ seed: 1, count: 1_000_000 })) …
 */

export type Job = {
  id: string;
  title: string;
  company: string;
  description: string;
  city: string;
  state: string;
  country: string;
  remote: boolean;
  employment_type: string;
  seniority: string;
  category: string;
  skills: string[];
  salary_min: number;
  salary_max: number;
  /** Days since 2020-01-01. */
  posted_day: number;
  visa_sponsor: boolean;
  /** Only with `jobs({ geo: true })`: the city centre ± ≈ 25 km (remote jobs have no point). */
  lat?: number;
  lng?: number;
};

/** mulberry32: tiny, fast, good-enough PRNG. */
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
/** Zipf-ish: index skewed towards 0 (s ≈ 1.1). */
const zipf = (r: () => number, n: number): number => Math.min(n - 1, Math.floor(Math.pow(n + 1, r()) - 1));

interface Family {
  category: string;
  roles: readonly string[];
  specialties: readonly string[];
  skills: readonly string[];
  duties: readonly string[];
  salary: [number, number];
  weight: number;
}

const FAMILIES: readonly Family[] = [
  {
    category: 'Software Engineering',
    roles: ['Software Engineer', 'Software Developer', 'Backend Engineer', 'Frontend Engineer', 'Full Stack Engineer', 'Mobile Engineer', 'Site Reliability Engineer', 'DevOps Engineer', 'Platform Engineer', 'Embedded Software Engineer'],
    specialties: ['Backend', 'Frontend', 'Infrastructure', 'Payments', 'Search', 'Distributed Systems', 'iOS', 'Android', 'Cloud', 'Security', 'Developer Tools', 'Machine Learning Platform'],
    skills: ['Java', 'Python', 'Go', 'TypeScript', 'JavaScript', 'React', 'Node.js', 'Kubernetes', 'AWS', 'GCP', 'Azure', 'PostgreSQL', 'Kafka', 'Docker', 'Rust', 'C++', 'Kotlin', 'Swift', 'GraphQL', 'Terraform', 'Redis', 'Spark'],
    duties: ['design and build scalable services', 'own features end to end', 'improve reliability and latency of production systems', 'review code and mentor engineers', 'collaborate with product and design', 'write well-tested, maintainable code', 'operate services on call'],
    salary: [95000, 260000],
    weight: 30,
  },
  {
    category: 'Data & AI',
    roles: ['Data Scientist', 'Data Engineer', 'Machine Learning Engineer', 'Data Analyst', 'Research Scientist', 'Applied Scientist', 'Analytics Engineer', 'AI Engineer'],
    specialties: ['NLP', 'Computer Vision', 'Recommendations', 'Forecasting', 'Experimentation', 'Generative AI', 'Fraud', 'Marketing Analytics'],
    skills: ['Python', 'SQL', 'PyTorch', 'TensorFlow', 'Spark', 'Airflow', 'dbt', 'Snowflake', 'statistics', 'scikit-learn', 'Tableau', 'LLMs', 'R', 'Databricks'],
    duties: ['build models that power product decisions', 'design experiments and analyze results', 'build reliable data pipelines', 'communicate insights to stakeholders', 'deploy models to production', 'define metrics'],
    salary: [90000, 240000],
    weight: 14,
  },
  {
    category: 'Healthcare',
    roles: ['Registered Nurse', 'Physical Therapist', 'Physician', 'Pharmacist', 'Medical Technologist', 'Occupational Therapist', 'Nurse Practitioner', 'Hospitalist', 'Clinical Research Coordinator'],
    specialties: ['ICU', 'Emergency', 'Pediatrics', 'Oncology', 'Cardiology', 'Telemetry', 'Med-Surg', 'Labor and Delivery', 'Outpatient', 'Home Health'],
    skills: ['patient care', 'BLS', 'ACLS', 'EMR', 'Epic', 'care planning', 'medication administration', 'triage', 'HIPAA'],
    duties: ['provide high quality patient care', 'coordinate with physicians and care teams', 'document care in the EMR', 'educate patients and families', 'follow clinical protocols'],
    salary: [62000, 290000],
    weight: 14,
  },
  {
    category: 'Engineering',
    roles: ['Mechanical Engineer', 'Electrical Engineer', 'Civil Engineer', 'Chemical Engineer', 'Hardware Engineer', 'Process Engineer', 'Manufacturing Engineer', 'Structural Engineer', 'Quality Engineer'],
    specialties: ['Automotive', 'Semiconductors', 'Aerospace', 'Power Systems', 'Battery', 'Robotics', 'Construction', 'Medical Devices'],
    skills: ['CAD', 'SolidWorks', 'MATLAB', 'AutoCAD', 'FEA', 'PLC', 'Six Sigma', 'GD&T', 'circuit design', 'Simulink'],
    duties: ['design and validate components', 'lead root cause analysis', 'work with suppliers and manufacturing', 'prepare technical documentation', 'test prototypes'],
    salary: [72000, 185000],
    weight: 10,
  },
  {
    category: 'Finance',
    roles: ['Financial Analyst', 'Accountant', 'Quantitative Analyst', 'Investment Banking Associate', 'Auditor', 'Actuary', 'Risk Analyst', 'Tax Manager'],
    specialties: ['FP&A', 'Corporate Finance', 'Equity Research', 'Credit Risk', 'Treasury', 'Audit', 'M&A'],
    skills: ['Excel', 'financial modeling', 'SQL', 'GAAP', 'CPA', 'Python', 'valuation', 'SAP', 'forecasting'],
    duties: ['build financial models', 'prepare monthly reporting', 'analyze variances', 'support audits', 'partner with business leaders'],
    salary: [70000, 220000],
    weight: 9,
  },
  {
    category: 'Research & Education',
    roles: ['Postdoctoral Researcher', 'Research Associate', 'Assistant Professor', 'Lecturer', 'Lab Manager', 'Scientist'],
    specialties: ['Biology', 'Chemistry', 'Neuroscience', 'Physics', 'Genomics', 'Materials Science', 'Economics', 'Computer Science'],
    skills: ['grant writing', 'PCR', 'cell culture', 'microscopy', 'Python', 'R', 'teaching', 'publications', 'CRISPR'],
    duties: ['conduct independent research', 'publish in peer-reviewed journals', 'teach undergraduate courses', 'mentor students', 'manage lab operations'],
    salary: [52000, 160000],
    weight: 8,
  },
  {
    category: 'Business & Product',
    roles: ['Product Manager', 'Business Analyst', 'Management Consultant', 'Program Manager', 'Marketing Manager', 'Operations Manager', 'UX Designer', 'Product Designer'],
    specialties: ['Growth', 'Platform', 'Supply Chain', 'Strategy', 'Digital Marketing', 'Customer Experience', 'Enterprise'],
    skills: ['roadmaps', 'stakeholder management', 'SQL', 'Figma', 'Jira', 'A/B testing', 'agile', 'market research', 'SEO'],
    duties: ['define product strategy', 'prioritize the roadmap', 'gather requirements', 'drive cross-functional programs', 'measure outcomes'],
    salary: [80000, 230000],
    weight: 15,
  },
]; // prettier-ignore

const TOTAL_WEIGHT = FAMILIES.reduce((a, f) => a + f.weight, 0);

const CITIES: ReadonlyArray<readonly [string, string]> = [
  ['New York', 'NY'], ['San Francisco', 'CA'], ['Seattle', 'WA'], ['Austin', 'TX'], ['Boston', 'MA'], ['Chicago', 'IL'],
  ['Los Angeles', 'CA'], ['San Jose', 'CA'], ['Mountain View', 'CA'], ['Sunnyvale', 'CA'], ['Palo Alto', 'CA'],
  ['Redmond', 'WA'], ['Dallas', 'TX'], ['Houston', 'TX'], ['Atlanta', 'GA'], ['Denver', 'CO'], ['Washington', 'DC'],
  ['Philadelphia', 'PA'], ['Pittsburgh', 'PA'], ['Raleigh', 'NC'], ['Charlotte', 'NC'], ['Miami', 'FL'], ['Tampa', 'FL'],
  ['Orlando', 'FL'], ['Phoenix', 'AZ'], ['San Diego', 'CA'], ['Irvine', 'CA'], ['Portland', 'OR'], ['Salt Lake City', 'UT'],
  ['Minneapolis', 'MN'], ['Detroit', 'MI'], ['Ann Arbor', 'MI'], ['Columbus', 'OH'], ['Cleveland', 'OH'], ['Cincinnati', 'OH'],
  ['Nashville', 'TN'], ['St. Louis', 'MO'], ['Kansas City', 'MO'], ['Baltimore', 'MD'], ['Newark', 'NJ'], ['Jersey City', 'NJ'],
  ['Princeton', 'NJ'], ['Hartford', 'CT'], ['Stamford', 'CT'], ['Providence', 'RI'], ['Madison', 'WI'], ['Milwaukee', 'WI'],
  ['Indianapolis', 'IN'], ['Louisville', 'KY'], ['New Orleans', 'LA'], ['Oklahoma City', 'OK'], ['Omaha', 'NE'],
  ['Albuquerque', 'NM'], ['Las Vegas', 'NV'], ['Boise', 'ID'], ['Sacramento', 'CA'], ['Oakland', 'CA'], ['Santa Clara', 'CA'],
  ['Cambridge', 'MA'], ['Durham', 'NC'], ['Richmond', 'VA'], ['Arlington', 'VA'], ['Rochester', 'NY'], ['Buffalo', 'NY'],
  ['San Antonio', 'TX'], ['Fort Worth', 'TX'], ['Plano', 'TX'], ['Birmingham', 'AL'], ['Memphis', 'TN'], ['Honolulu', 'HI'],
]; // prettier-ignore

/** Approximate city centres (lat, lng) in CITIES order — geo benchmarks only (`jobs({ geo: true })`). */
const COORDS: ReadonlyArray<readonly [number, number]> = [
  [40.71, -74.01], [37.77, -122.42], [47.61, -122.33], [30.27, -97.74], [42.36, -71.06], [41.88, -87.63],
  [34.05, -118.24], [37.34, -121.89], [37.39, -122.08], [37.37, -122.04], [37.44, -122.14],
  [47.67, -122.12], [32.78, -96.8], [29.76, -95.37], [33.75, -84.39], [39.74, -104.99], [38.91, -77.04],
  [39.95, -75.17], [40.44, -80.0], [35.78, -78.64], [35.23, -80.84], [25.76, -80.19], [27.95, -82.46],
  [28.54, -81.38], [33.45, -112.07], [32.72, -117.16], [33.68, -117.83], [45.52, -122.68], [40.76, -111.89],
  [44.98, -93.27], [42.33, -83.05], [42.28, -83.74], [39.96, -83.0], [41.5, -81.69], [39.1, -84.51],
  [36.16, -86.78], [38.63, -90.2], [39.1, -94.58], [39.29, -76.61], [40.74, -74.17], [40.73, -74.08],
  [40.36, -74.66], [41.76, -72.69], [41.05, -73.54], [41.82, -71.41], [43.07, -89.4], [43.04, -87.91],
  [39.77, -86.16], [38.25, -85.76], [29.95, -90.07], [35.47, -97.52], [41.26, -95.93],
  [35.08, -106.65], [36.17, -115.14], [43.62, -116.2], [38.58, -121.49], [37.8, -122.27], [37.35, -121.96],
  [42.37, -71.11], [35.99, -78.9], [37.54, -77.44], [38.88, -77.1], [43.16, -77.61], [42.89, -78.88],
  [29.42, -98.49], [32.76, -97.33], [33.02, -96.7], [33.52, -86.8], [35.15, -90.05], [21.31, -157.86],
]; // prettier-ignore

const SYL = [
  'ar',
  'bel',
  'cor',
  'dyn',
  'ex',
  'fin',
  'gen',
  'hal',
  'in',
  'jun',
  'kor',
  'lum',
  'mer',
  'nov',
  'or',
  'pax',
  'quan',
  'ros',
  'syn',
  'tel',
  'ul',
  'ver',
  'wex',
  'xa',
  'yor',
  'zen',
  'tri',
  'bio',
  'cap',
  'via',
  'ner',
  'sol',
  'tek',
  'mar',
  'lin',
  'dex',
];
const SUFFIX = [
  'Systems',
  'Labs',
  'Technologies',
  'Health',
  'Analytics',
  'Group',
  'Partners',
  'Solutions',
  'Software',
  'Bio',
  'Networks',
  'Capital',
  'Robotics',
  'Energy',
  'Medical',
  'Consulting',
  'Inc',
  'Corporation',
  'Holdings',
  'Dynamics',
];
const SENIORITY = ['Junior', '', '', 'Senior', 'Senior', 'Staff', 'Principal', 'Lead', 'II', 'III'];
const EMPLOYMENT = [
  'Full-time',
  'Full-time',
  'Full-time',
  'Full-time',
  'Contract',
  'Part-time',
  'Internship',
  'Temporary',
];
const BENEFITS = [
  'health, dental and vision insurance',
  'a 401(k) match',
  'generous paid time off',
  'equity',
  'relocation assistance',
  'tuition reimbursement',
  'parental leave',
  'a remote-friendly culture',
  'annual bonus',
];
const VISA = [
  'We sponsor H-1B visas and support green card applications.',
  'Visa sponsorship is available for this role.',
  'H-1B transfer and cap-exempt candidates are welcome.',
  'This position is eligible for immigration sponsorship.',
];
const NO_VISA = ['Candidates must be authorized to work in the US.', 'We are unable to sponsor visas for this role.'];

const COMPANIES = 50_000;
/** Company name of index i (deterministic). */
export function companyName(i: number): string {
  const r = rng(i * 7919 + 13);
  const n = 2 + Math.floor(r() * 2);
  let s = '';
  for (let k = 0; k < n; k++) s += pick(r, SYL);
  return `${s[0]!.toUpperCase()}${s.slice(1)} ${pick(r, SUFFIX)}`;
}

/** The i-th job of a corpus. */
export function job(seed: number, i: number, geo = false): Job {
  const r = rng(seed * 1_000_003 + i * 2_654_435_761);
  let w = r() * TOTAL_WEIGHT;
  let fam = FAMILIES[0]!;
  for (const f of FAMILIES) {
    if ((w -= f.weight) <= 0) {
      fam = f;
      break;
    }
  }
  const role = pick(r, fam.roles);
  const level = pick(r, SENIORITY);
  const spec = r() < 0.45 ? pick(r, fam.specialties) : '';
  const isNumeral = level === 'II' || level === 'III';
  let title = isNumeral ? `${role} ${level}` : level ? `${level} ${role}` : role;
  if (spec) title += r() < 0.5 ? `, ${spec}` : ` - ${spec}`;
  const company = companyName(zipf(r, COMPANIES));
  const ci = zipf(r, CITIES.length);
  const [city, state] = CITIES[ci]!;
  const remote = r() < 0.18;
  const nSkills = 3 + Math.floor(r() * 4);
  const skills = new Set<string>();
  while (skills.size < nSkills) skills.add(pick(r, fam.skills));
  const sk = [...skills];
  const levelBoost =
    { Junior: 0.6, Senior: 1.25, Staff: 1.5, Principal: 1.7, Lead: 1.35, II: 1.05, III: 1.2 }[level] ?? 1;
  const base = fam.salary[0] + r() * (fam.salary[1] - fam.salary[0]) * 0.6;
  const salary_min = Math.round((base * levelBoost) / 1000) * 1000;
  const salary_max = Math.round((salary_min * (1.15 + r() * 0.35)) / 1000) * 1000;
  const visa = r() < 0.7;
  const duties = [pick(r, fam.duties), pick(r, fam.duties), pick(r, fam.duties)];
  const parts = [
    `${company} is hiring ${/^[AEIOU]/.test(title) ? 'an' : 'a'} ${title} to join our ${spec || fam.category} team${remote ? ' (remote)' : ` in ${city}, ${state}`}.`,
    `In this role you will ${duties[0]}, ${duties[1]} and ${duties[2]}.`,
    `We are looking for someone with experience in ${sk.slice(0, -1).join(', ')} and ${sk.at(-1)}.`,
    `${2 + Math.floor(r() * 8)}+ years of relevant experience${r() < 0.5 ? " and a bachelor's or master's degree" : ''} preferred.`,
    `Compensation: $${salary_min.toLocaleString('en-US')} - $${salary_max.toLocaleString('en-US')} per year, plus ${pick(r, BENEFITS)} and ${pick(r, BENEFITS)}.`,
    visa ? pick(r, VISA) : pick(r, NO_VISA),
  ];
  if (r() < 0.5)
    parts.splice(
      3,
      0,
      `You will work closely with ${pick(r, ['engineering', 'clinical', 'research', 'finance', 'product', 'operations'])} teams across ${pick(r, ['the US', 'North America', 'multiple sites', 'our global offices'])}.`,
    );
  return {
    id: `j${seed}-${i}`,
    title,
    company,
    description: parts.join(' '),
    city: remote ? 'Remote' : city,
    state,
    country: 'US',
    remote,
    employment_type: pick(r, EMPLOYMENT),
    seniority: level && !isNumeral ? level : isNumeral ? 'Mid' : 'Mid',
    category: fam.category,
    skills: sk,
    salary_min,
    salary_max,
    posted_day: 2000 + Math.floor((i / 1_000_000) * 400 + r() * 30),
    visa_sponsor: visa,
    ...(geo && !remote ? jitter(COORDS[ci]!, seed, i) : {}),
  };
}

/** A point within ≈ ±25 km of a city centre, from its own PRNG stream (the other fields don't change with `geo`). */
function jitter([lat, lng]: readonly [number, number], seed: number, i: number): { lat: number; lng: number } {
  const g = rng(seed * 7_368_787 + i * 1_597_334_677 + 1);
  const dLat = (g() - 0.5) * 0.45;
  const dLng = ((g() - 0.5) * 0.45) / Math.cos((lat * Math.PI) / 180);
  return { lat: Math.round((lat + dLat) * 1e5) / 1e5, lng: Math.round((lng + dLng) * 1e5) / 1e5 };
}

/** Streams `count` jobs starting at `start`. */
export function* jobs(o: { seed?: number; count: number; start?: number; geo?: boolean }): Generator<Job> {
  const seed = o.seed ?? 1;
  const start = o.start ?? 0;
  for (let i = start; i < start + o.count; i++) yield job(seed, i, o.geo);
}

/** The schema the benchmarks use (a typical job board). */
export const jobSchema = {
  id: 'id',
  fields: { title: { weight: 6 }, company: { weight: 4 }, skills: { weight: 2 }, description: { weight: 1 } },
  filterable: ['company', 'state', 'city', 'remote', 'employment_type', 'seniority', 'category', 'visa_sponsor'],
  facets: ['state', 'employment_type', 'seniority', 'category', 'company'],
  sortable: ['posted_day', 'salary_max'],
} as const;

/** The benchmark schema plus a geo point (`jobs({ geo: true })`): radius filters and distance sorting. */
export const jobGeoSchema = { ...jobSchema, geo: { lat: 'lat', lng: 'lng' } } as const;
