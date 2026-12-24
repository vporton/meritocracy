import { calculatorPath, consentText, frontendOrigin, registrationUrl } from './input.js';

const title = 'Salary Calculator for Researchers and Open-Source Developers | SciWard';
const description = 'Estimate a recommended annual salary in USD from public research and open-source contributions. Request a SciWard assessment using GitHub, ORCID, or email.';
const escapeMap: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const html = (text: string) => text.replace(/[&<>"']/g, char => escapeMap[char]);

const css = `
  :root{font:16px/1.6 system-ui,sans-serif;color:#172b28;background:#f5f7f5}
  *{box-sizing:border-box} body{margin:0} a{color:#135b4b;text-underline-offset:3px}
  header{border-bottom:1px solid #d8e2dd;background:white} nav,main,footer{width:min(100% - 2rem,52rem);margin:auto}
  nav{min-height:4rem;display:flex;align-items:center;gap:1.5rem}
  .brand{display:inline-flex;align-items:center;gap:.55rem;font-weight:750;text-decoration:none;color:#172b28;margin-right:auto}
  main{padding:clamp(1.5rem,5vw,3.5rem) 0 2rem} h1,h2{line-height:1.2;letter-spacing:-.025em}
  h1{font-size:clamp(2rem,5vw,3.1rem);margin:.25em 0} h2{margin-top:1.8em}
  .intro{max-width:64ch;color:#42534f;font-size:1.1rem}
  .panel{background:white;border:1px solid #d8e2dd;border-radius:1rem;padding:clamp(1rem,4vw,2rem);margin:1.5rem 0}
  .panel h2{margin-top:0} fieldset{padding:0;border:0;margin:0 0 1.4rem;min-inline-size:0}
  legend{padding:0;font-weight:750;font-size:1.1rem} .hint{font-size:.92rem;color:#4c5c57;margin:.3rem 0 .8rem}
  .fields{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:1rem 1.15rem}
  label{display:block;font-weight:650} label small{font-weight:400}
  input{display:block;width:100%;padding:.68rem .75rem;margin-top:.25rem;border:1px solid #8b9f96;border-radius:.45rem;font:inherit;color:inherit;background:white}
  button,.button{display:inline-block;border:0;border-radius:.5rem;background:#135b4b;color:white;font:inherit;font-weight:700;text-decoration:none;padding:.75rem 1.15rem;cursor:pointer}
  button:hover,.button:hover{background:#104a3e} :focus-visible{outline:3px solid #0f7e70;outline-offset:3px}
  .error{border-left:4px solid #a33d2d;background:#fff3f0;color:#762d21;padding:.7rem 1rem}
  details{border-top:1px solid #d8e2dd;padding:.8rem 0} summary{font-weight:700;cursor:pointer}
  details p{margin:.5rem 0 .15rem} footer{padding:1.2rem 0 2rem;border-top:1px solid #d8e2dd;font-size:.9rem;display:flex;gap:.9rem 1.5rem;flex-wrap:wrap}
  .amount{font-size:clamp(2rem,6vw,3rem);font-weight:750;margin:.25em 0}
  @media(max-width:38rem){.fields{grid-template-columns:1fr}}
`;

export function salaryDocument(heading: string, content: string, publicPage?: { faq: { question: string; answer: string }[] }) {
  const canonical = frontendOrigin() + calculatorPath;
  const metadata = publicPage ? `
    <meta name="description" content="${html(description)}">
    <link rel="canonical" href="${html(canonical)}">
    <meta property="og:type" content="website">
    <meta property="og:site_name" content="SciWard">
    <meta property="og:title" content="${html(title)}">
    <meta property="og:description" content="${html(description)}">
    <meta property="og:url" content="${html(canonical)}">
    <meta property="og:image" content="${html(frontendOrigin())}/favicon-512x512.png">
    <meta name="twitter:card" content="summary">
    <script type="application/ld+json">${JSON.stringify({
      '@context': 'https://schema.org',
      '@graph': [
        { '@type': 'WebApplication', '@id': canonical + '#calculator', name: 'SciWard Salary Calculator',
          url: canonical, description, applicationCategory: 'FinanceApplication', operatingSystem: 'Any', inLanguage: 'en' },
        { '@type': 'FAQPage', '@id': canonical + '#faq', url: canonical, inLanguage: 'en',
          mainEntity: publicPage.faq.map(({ question, answer }) =>
            ({ '@type': 'Question', name: question, acceptedAnswer: { '@type': 'Answer', text: answer } })) },
      ],
    }).replace(/</g, '\\u003c')}</script>`
    : '<meta name="robots" content="noindex, nofollow">';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
  <title>${html(publicPage ? title : heading + ' | SciWard')}</title>
  ${metadata}
  <style>${css}</style>
</head>
<body>
  <header><nav aria-label="Main">
    <a class="brand" href="/"><img src="/ward.png" width="35" height="35" alt="">SciWard</a>
    <a href="/connect">Register</a>
  </nav></header>
  <main>
    <h1>${html(heading)}</h1>
    ${content}
  </main>
  <footer>
    <a href="${calculatorPath}">Salary Calculator</a>
    <a href="https://science-dao.org/privacy-policy/">Privacy policy</a>
    <a href="https://science-dao.org/terms-of-use/">Terms of use</a>
    <a href="https://science-dao.org/contact/">Contact SciWard</a>
  </footer>
</body>
</html>`;
}

export function salaryForm(paymentRequired: boolean, error?: string, body?: unknown) {
  const data = typeof body === 'object' && body ? body as Record<string, unknown> : {};
  const value = (key: string) => html(typeof data[key] === 'string' ? data[key].slice(0, 254) : '');
  const registrationMessage = 'Registering with SciWard for a future salary is free.';
  const priceAnswer = paymentRequired
    ? `The $15 USD fee applies only to assessments requested on this calculator page and is paid through Stripe Checkout. ${registrationMessage}`
    : `The salary calculator is temporarily free. When payments are enabled, the $15 USD fee will apply only to assessments requested on this calculator page and will be paid through Stripe Checkout. ${registrationMessage}`;
  const faq = [
    { question: 'What does the salary calculator estimate?',
      answer: 'SciWard estimates a recommended annual amount in US dollars to support a person’s future scientific research or open-source work. It uses public contributions and estimates a share of world GDP. The figure is an AI-assisted recommendation and may differ from wages for comparable jobs.' },
    { question: 'What information do I need to submit?',
      answer: 'Provide at least one of the person’s email address, GitHub username, or ORCID iD. You can also add their name. Enter your email to receive the result. A public X opt-in post is required if you want an automated mention.' },
    { question: 'How much does a salary assessment cost?', answer: priceAnswer },
    { question: 'Where will the salary recommendation appear?',
      answer: 'SciWard emails the result to the requester and publishes available estimates on X from @SalariesScience, with the supplied GitHub and ORCID profiles and a mention if the X account has opted in. The email addresses stay off the public post.' },
    { question: 'What happens if there is too little public evidence?',
      answer: 'SciWard will email you if it cannot make a recommendation from the available evidence. Adding an ORCID iD or GitHub profile can help identify the right public work.' },
  ];
  return salaryDocument('Calculate a Person’s Recommended Salary', `
    <p class="intro">Use SciWard’s salary calculator to estimate fair annual research and open-source funding in US dollars from publicly attributable work.</p>
    <section class="panel" aria-label="Request an assessment">
      <p><strong>${paymentRequired ? '$15 USD per calculator assessment' : 'Calculator temporarily free'}</strong></p>
      <p>${registrationMessage}</p>
      ${error ? `<p class="error" role="alert">${html(error)}</p>` : ''}
      <form method="post" action="${calculatorPath}">
        <fieldset aria-describedby="person-hint">
          <legend>Person to assess</legend>
          <p id="person-hint" class="hint">Enter at least one of the person’s email, GitHub username, or ORCID iD.</p>
          <div class="fields">
            <label>Person’s name <small>(optional)</small> <input name="subjectName" maxlength="120" value="${value('subjectName')}" autocomplete="off"></label>
            <label>Person’s email <input type="email" name="subjectEmail" maxlength="254" value="${value('subjectEmail')}" autocomplete="off"></label>
            <label>GitHub username or profile URL <input name="githubHandle" maxlength="100" value="${value('githubHandle')}" autocapitalize="none" spellcheck="false"></label>
            <label>ORCID iD or profile URL <input name="orcidId" maxlength="100" value="${value('orcidId')}" autocapitalize="none" spellcheck="false"></label>
            <label>X handle <small>(optional)</small> <input name="xHandle" aria-describedby="x-consent" maxlength="100" value="${value('xHandle')}" autocapitalize="none" spellcheck="false"></label>
          </div>
          <details id="x-consent">
            <summary>How to opt in to an X mention</summary>
            <p>Ask the person to publish this exact text from their public X account before you submit the request. @SalariesScience includes an automated mention when SciWard can verify the opt-in.</p>
            <p><q>${html(consentText)}</q></p>
            <p>They can withdraw the mention by deleting their opt-in post before publication. For later removal, <a href="https://science-dao.org/contact/">contact SciWard</a>.</p>
          </details>
        </fieldset>
        <fieldset>
          <legend>Requester</legend>
          <label>Your email <input type="email" name="payerEmail" maxlength="254" value="${value('payerEmail')}" autocomplete="email" required></label>
          <p class="hint">We’ll send the result to this address.</p>
        </fieldset>
        <p class="hint">If the person is identified by email alone, SciWard’s AI-assisted research looks for public work associated with that address.</p>
        <button type="submit">Request salary estimate</button>
      </form>
    </section>
    <section aria-labelledby="method">
      <h2 id="method">How SciWard estimates annual salary</h2>
      <p>SciWard researches attributable work in science, open-source software, and science communication. It estimates the share of world GDP that could support that work annually and multiplies the share by world GDP in USD. The calculator leaves registration and funding eligibility to the standard SciWard process.</p>
      <p><a href="/logs">Explore SciWard’s public assessment methodology and audit logs</a> · <a href="${html(registrationUrl())}">Register for free</a></p>
    </section>
    <section aria-labelledby="faq">
      <h2 id="faq">Frequently asked questions</h2>
      ${faq.map(({ question, answer }) => `<details><summary>${html(question)}</summary><p>${html(answer)}</p></details>`).join('')}
    </section>`, error ? undefined : { faq });
}
