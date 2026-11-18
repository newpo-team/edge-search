/**
 * A small hand-judged relevance set: 60 job postings and 24 queries with graded judgments
 * (3 = exactly what the searcher wants, 2 = clearly relevant, 1 = marginal, unlisted = not relevant).
 * Written by hand to exercise field weighting, multi-word intent, plurals, typos, prefixes, phrases, company names and
 * distractors that mention query words only in passing.
 */
import type { Job } from '../generator/jobs.ts';

type J = Pick<Job, 'id' | 'title' | 'company' | 'description' | 'skills' | 'state' | 'category'> & Partial<Job>;

const j = (id: string, title: string, company: string, skills: string[], description: string, state = 'CA', category = 'Other'): J => ({
  id, title, company, skills, description, state, category,
}); // prettier-ignore

export const corpus: J[] = [
  // Software engineering
  j('se1', 'Senior Software Engineer, Backend', 'Northwind Systems', ['Go', 'PostgreSQL', 'Kubernetes'], 'Build backend services for payments. Go and PostgreSQL in production.'),
  j('se2', 'Software Engineer', 'Bluepeak Labs', ['Python', 'Django', 'AWS'], 'Join a small team building our web platform in Python.'),
  j('se3', 'Staff Software Engineer - Search', 'Corvid Analytics', ['Java', 'Elasticsearch', 'Kafka'], 'Lead the search relevance team; Java, Elasticsearch, distributed systems.'),
  j('se4', 'Frontend Engineer', 'Bluepeak Labs', ['TypeScript', 'React'], 'Craft fast React interfaces. Work with backend software engineers daily.'),
  j('se5', 'Software Engineering Manager', 'Northwind Systems', ['Leadership', 'Hiring'], 'Manage a team of eight software engineers working on infrastructure.'),
  j('se6', 'Machine Learning Engineer', 'Corvid Analytics', ['Python', 'PyTorch', 'Kubernetes'], 'Train and deploy machine learning models for fraud detection.'),
  j('se7', 'Site Reliability Engineer', 'Helix Cloud', ['Kubernetes', 'Terraform', 'AWS', 'Prometheus'], 'Keep our Kubernetes clusters reliable; on-call rotation; Terraform everywhere.'),
  j('se8', 'DevOps Engineer', 'Helix Cloud', ['Terraform', 'AWS', 'Jenkins'], 'Automate infrastructure with Terraform and CI pipelines on AWS.'),
  j('se9', 'Junior Software Developer', 'Ostrander Health', ['JavaScript', 'Node.js'], 'Entry level developer role building patient portals with Node.js.'),
  j('se10', 'iOS Engineer', 'Pinecrest Mobile', ['Swift', 'SwiftUI'], 'Build our iPhone app in Swift and SwiftUI.'),
  j('se11', 'Android Engineer', 'Pinecrest Mobile', ['Kotlin', 'Jetpack Compose'], 'Build our Android app in Kotlin.'),
  j('se12', 'Data Engineer', 'Corvid Analytics', ['Python', 'Spark', 'Airflow', 'SQL'], 'Own batch pipelines in Spark and Airflow; SQL modeling.'),
  // Data & science
  j('ds1', 'Data Scientist', 'Meridian Retail', ['Python', 'SQL', 'statistics'], 'Run experiments and build forecasting models for retail demand.'),
  j('ds2', 'Senior Data Scientist, NLP', 'Corvid Analytics', ['Python', 'PyTorch', 'NLP'], 'Natural language processing for document understanding.'),
  j('ds3', 'Data Analyst', 'Meridian Retail', ['SQL', 'Tableau'], 'Dashboards and ad-hoc analysis; data scientists and analysts collaborate.'),
  j('ds4', 'Research Scientist, Computer Vision', 'Lumen Robotics', ['PyTorch', 'computer vision'], 'Research perception models for warehouse robots.'),
  j('ds5', 'Business Intelligence Analyst', 'Ostrander Health', ['SQL', 'Power BI'], 'Reporting for hospital operations. Not a data science role.'),
  // Healthcare
  j('hc1', 'Registered Nurse - ICU', 'Ostrander Health', ['ACLS', 'BLS', 'critical care'], 'Provide critical care nursing in a 24-bed ICU.', 'TX', 'Healthcare'),
  j('hc2', 'Registered Nurse, Emergency Department', 'Saint Brigid Hospital', ['BLS', 'triage'], 'Emergency nursing, triage and stabilization.', 'NY', 'Healthcare'),
  j('hc3', 'ICU Nurse Practitioner', 'Saint Brigid Hospital', ['ACLS', 'critical care'], 'Advanced practice provider for intensive care patients.', 'NY', 'Healthcare'),
  j('hc4', 'Travel Registered Nurse - Med Surg', 'Caravan Staffing', ['BLS'], '13-week travel assignment on a medical-surgical unit.', 'FL', 'Healthcare'),
  j('hc5', 'Nursing Assistant', 'Ostrander Health', ['patient care'], 'Support registered nurses with patient care on the ICU floor.', 'TX', 'Healthcare'),
  j('hc6', 'Physical Therapist', 'Kestrel Rehab', ['orthopedics'], 'Outpatient orthopedic physical therapy clinic.', 'CA', 'Healthcare'),
  j('hc7', 'Pharmacist', 'Saint Brigid Hospital', ['clinical pharmacy'], 'Hospital pharmacist verifying medication orders.', 'NY', 'Healthcare'),
  j('hc8', 'Pharmacy Technician', 'Meridian Retail', ['retail pharmacy'], 'Assist the pharmacist in a retail pharmacy.', 'CA', 'Healthcare'),
  j('hc9', 'Physician Assistant - Orthopedics', 'Kestrel Rehab', ['orthopedics'], 'Work with orthopedic surgeons and physical therapists.', 'CA', 'Healthcare'),
  // Engineering (non-software)
  j('en1', 'Mechanical Engineer', 'Lumen Robotics', ['SolidWorks', 'FEA'], 'Design mechanical assemblies for mobile robots.'),
  j('en2', 'Senior Mechanical Design Engineer', 'Tidewater Marine', ['SolidWorks', 'GD&T'], 'Lead mechanical design of propulsion systems.'),
  j('en3', 'Electrical Engineer', 'Tidewater Marine', ['circuit design', 'PCB'], 'Power electronics and PCB design for marine drives.'),
  j('en4', 'Manufacturing Engineer', 'Lumen Robotics', ['Six Sigma', 'lean'], 'Improve assembly lines; work with mechanical engineers.'),
  j('en5', 'Civil Engineer', 'Granite Infrastructure', ['AutoCAD', 'structural analysis'], 'Bridge and road projects for state agencies.', 'WA'),
  j('en6', 'Mechanic', 'Caravan Staffing', ['diesel'], 'Diesel mechanic for a truck fleet.', 'TX'),
  // Finance & business
  j('fi1', 'Financial Analyst', 'Meridian Retail', ['Excel', 'financial modeling'], 'FP&A: budgeting, forecasting and variance analysis.'),
  j('fi2', 'Senior Financial Analyst, FP&A', 'Northwind Systems', ['Excel', 'SQL'], 'Own the annual operating plan and monthly forecasts.'),
  j('fi3', 'Quantitative Analyst', 'Harborline Capital', ['Python', 'statistics', 'C++'], 'Develop trading signals and risk models.', 'NY'),
  j('fi4', 'Accountant', 'Granite Infrastructure', ['GAAP', 'CPA'], 'General ledger, month-end close, GAAP reporting.', 'WA'),
  j('fi5', 'Investment Banking Analyst', 'Harborline Capital', ['valuation', 'M&A'], 'Financial analysis and valuation for M&A transactions.', 'NY'),
  j('pm1', 'Product Manager', 'Bluepeak Labs', ['roadmaps', 'A/B testing'], 'Own the roadmap for our web platform.'),
  j('pm2', 'Senior Product Manager, Payments', 'Northwind Systems', ['payments', 'roadmaps'], 'Lead payments product strategy with backend engineers.'),
  j('pm3', 'Product Designer', 'Bluepeak Labs', ['Figma', 'user research'], 'Design product experiences with product managers.'),
  j('pm4', 'Project Manager, Construction', 'Granite Infrastructure', ['scheduling', 'budgets'], 'Manage construction projects; not a product role.', 'WA'),
  j('pm5', 'Program Manager', 'Helix Cloud', ['program management'], 'Run cross-team programs for our cloud launches.'),
  // Research & education
  j('re1', 'Postdoctoral Researcher - Genomics', 'Westbrook University', ['genomics', 'Python', 'R'], 'Single-cell genomics research in a computational lab.', 'MA'),
  j('re2', 'Research Associate, Molecular Biology', 'Westbrook University', ['PCR', 'cell culture'], 'Bench research supporting genomics projects.', 'MA'),
  j('re3', 'Assistant Professor of Computer Science', 'Westbrook University', ['teaching', 'research'], 'Tenure-track faculty position in machine learning.', 'MA'),
  j('re4', 'Lab Manager', 'Westbrook University', ['lab operations'], 'Manage a genomics lab: ordering, safety, scheduling.', 'MA'),
  // Distractors and company-name cases
  j('x1', 'Office Manager', 'Software Engineering Institute', ['administration'], 'Run the office of a software engineering research institute.', 'PA'),
  j('x2', 'Recruiter, Engineering', 'Northwind Systems', ['recruiting'], 'Hire software engineers, data scientists and nurses for our clients.'),
  j('x3', 'Customer Success Manager', 'Helix Cloud', ['customer success'], 'Help customers adopt Kubernetes and Terraform modules.'),
  j('x4', 'Technical Writer', 'Corvid Analytics', ['documentation'], 'Write documentation for machine learning and data engineering products.'),
  j('x5', 'Nurse Recruiter', 'Caravan Staffing', ['recruiting'], 'Recruit registered nurses for travel assignments.', 'FL', 'Healthcare'),
  j('x6', 'Sales Engineer', 'Helix Cloud', ['pre-sales', 'AWS'], 'Technical sales for cloud infrastructure; former DevOps engineers welcome.'),
  j('x7', 'Barista', 'Meridian Retail', ['coffee'], 'Make coffee in our flagship store.'),
  j('x8', 'Warehouse Associate', 'Lumen Robotics', ['forklift'], 'Work alongside robots in our warehouse.'),
  j('x9', 'Teacher, High School Physics', 'Westbrook Unified', ['teaching'], 'Teach physics and robotics club.', 'MA'),
  j('x10', 'Paralegal', 'Harborline Capital', ['legal research'], 'Support the legal team on fund documents.', 'NY'),
  j('x11', 'Security Engineer', 'Helix Cloud', ['AppSec', 'Kubernetes'], 'Secure our software supply chain and Kubernetes platform.'),
  j('x12', 'Embedded Software Engineer', 'Tidewater Marine', ['C', 'RTOS'], 'Firmware for marine motor controllers in C.'),
  j('x13', 'Nurse Educator', 'Saint Brigid Hospital', ['education'], 'Train new graduate registered nurses.', 'NY', 'Healthcare'),
];

/** query → { docId: grade } */
export const judgments: Array<{ q: string; rel: Record<string, number>; note: string }> = [
  { q: 'software engineer', note: 'title intent', rel: { se2: 3, se1: 3, se3: 3, x12: 2, se9: 2, se4: 1, se5: 1, x11: 1 } },
  { q: 'senior software engineer backend', note: 'multi-word, exact title', rel: { se1: 3, se3: 1, se2: 1 } },
  { q: 'registered nurse', note: 'title intent vs passing mentions', rel: { hc1: 3, hc2: 3, hc4: 3, x13: 1, hc5: 1, x5: 1 } },
  { q: 'icu nurse', note: 'two fields', rel: { hc1: 3, hc3: 3, hc5: 1 } },
  { q: 'data scientist', note: 'plural in distractor', rel: { ds1: 3, ds2: 3, ds3: 1 } },
  { q: 'mechanical engineer', note: 'not mechanic', rel: { en1: 3, en2: 3, en4: 1 } },
  { q: 'kubernetes', note: 'skill search', rel: { se7: 3, se1: 2, se6: 2, x11: 2, x3: 1 } },
  { q: 'terraform aws', note: 'skills', rel: { se8: 3, se7: 3, x6: 1 } },
  { q: 'product manager', note: 'not project manager', rel: { pm1: 3, pm2: 3, pm3: 1 } },
  { q: 'financial analyst', note: 'title', rel: { fi1: 3, fi2: 3, fi5: 2, fi3: 1 } },
  { q: 'pharmacist', note: 'exact vs pharmacy technician', rel: { hc7: 3, hc8: 1 } },
  { q: 'genomics', note: 'topic', rel: { re1: 3, re2: 2, re4: 2 } },
  { q: 'machine learning', note: 'phrase-like', rel: { se6: 3, re3: 2, x4: 1 } },
  { q: '"machine learning engineer"', note: 'explicit phrase', rel: { se6: 3 } },
  { q: 'northwind', note: 'company name', rel: { se1: 3, se5: 3, fi2: 3, pm2: 3, x2: 3 } },
  { q: 'helix cloud devops', note: 'company + role', rel: { se8: 3, se7: 2, x6: 1 } },
  { q: 'sofware enginer', note: 'two typos', rel: { se2: 3, se1: 3, se3: 3, x12: 2, se9: 2, se4: 1, se5: 1, x11: 1 } },
  { q: 'registred nurse', note: 'typo', rel: { hc1: 3, hc2: 3, hc4: 3, x13: 1, hc5: 1, x5: 1 } },
  { q: 'kubernets', note: 'typo in skill', rel: { se7: 3, se1: 2, se6: 2, x11: 2, x3: 1 } },
  { q: 'pharm', note: 'prefix (search-as-you-type)', rel: { hc7: 3, hc8: 3 } },
  { q: 'physical ther', note: 'prefix last word', rel: { hc6: 3, hc9: 1 } },
  { q: 'nurses', note: 'plural', rel: { hc1: 3, hc2: 3, hc4: 3, hc3: 2, x13: 2, x5: 1, hc5: 1 } },
  { q: 'engineer -software', note: 'exclusion', rel: { en1: 3, en2: 3, en3: 3, en5: 3, se7: 2, se8: 2, se6: 2, x11: 2, x6: 1, en4: 2, se10: 2, se11: 2 } },
  { q: 'python quantitative trading', note: 'partial match fallback', rel: { fi3: 3, ds1: 1, se12: 1 } },
];
