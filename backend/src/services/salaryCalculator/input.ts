import { z } from 'zod';

export const calculatorPath = '/salary-calculator';
export const priceCents = 1500;
export const consentStatement = 'I opt in to a public SciWard salary estimate and one automated mention from SciWard.';
export const publicCalculatorUrl = 'https://merit.science-dao.org' + calculatorPath;
export const consentText = consentStatement + ' ' + publicCalculatorUrl;

export const frontendOrigin = () => new URL(process.env.FRONTEND_URL || 'http://localhost:5173').origin;
export const registrationUrl = () => frontendOrigin() + '/connect';
export const resultPath = (token: string) => calculatorPath + '/requests/' + token;
export const requiresPayment = () => process.env.SALARY_CALCULATOR_REQUIRE_PAYMENT === 'true';

const email = z.email().max(254);
const github = /^(?!-)[a-z\d]+(?:-[a-z\d]+)*$/i;
const xUsername = /^[a-z\d_]{1,15}$/i;

function validOrcid(id: string): boolean {
  if (!/^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/.test(id)) return false;
  const digits = id.replaceAll('-', '');
  let sum = 0;
  for (const digit of digits.slice(0, 15)) sum = (sum + Number(digit)) * 2;
  const check = (12 - sum % 11) % 11;
  return digits[15] === (check === 10 ? 'X' : String(check));
}

export function readSalaryInput(body: unknown) {
  const values = z.object({
    subjectName: z.string().max(120).regex(/^[^\p{Cc}]*$/u).optional(),
    subjectEmail: z.string().max(254).optional().default(''),
    payerEmail: z.string().max(254),
    githubHandle: z.string().max(100).optional().default(''),
    orcidId: z.string().max(100).optional().default(''),
    xHandle: z.string().max(100).optional().default(''),
  }).safeParse(body);
  if (!values.success) return { error: 'Check the fields and submit the form again.' } as const;
  const fields = values.data;
  const subjectName = fields.subjectName?.trim() || null;
  const subjectEmail = fields.subjectEmail.trim().toLowerCase() || null;
  const payerEmail = fields.payerEmail.trim().toLowerCase();
  const githubHandle = fields.githubHandle.trim().replace(/^(?:https:\/\/github\.com\/|@)/i, '')
    .replace(/\/$/, '').toLowerCase() || null;
  const orcidId = fields.orcidId.trim().replace(/^https:\/\/orcid\.org\//i, '')
    .replace(/\/$/, '').toUpperCase() || null;
  const xHandle = fields.xHandle.trim().replace(/^@/, '').toLowerCase() || null;
  if (!subjectEmail && !githubHandle && !orcidId) {
    return { error: 'Enter at least one of the person’s email, GitHub username, or ORCID iD.' } as const;
  }
  if ((subjectEmail && !email.safeParse(subjectEmail).success) || !email.safeParse(payerEmail).success) {
    return { error: 'Enter a valid email address for each email field you fill in.' } as const;
  }
  if (githubHandle && (githubHandle.length > 39 || !github.test(githubHandle))) {
    return { error: 'Enter a valid GitHub username or profile URL.' } as const;
  }
  if (orcidId && !validOrcid(orcidId)) return { error: 'Enter a valid ORCID iD or profile URL.' } as const;
  if (xHandle && !xUsername.test(xHandle)) return { error: 'Enter a valid X handle.' } as const;
  return {
    input: { payerEmail, subjectName, subjectEmail, githubHandle, orcidId, xHandle, xConsentPostId: null },
  } as const;
}

export const formatAnnualSalary = (usd: bigint) => new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'USD', maximumFractionDigits: 0,
}).format(usd);
