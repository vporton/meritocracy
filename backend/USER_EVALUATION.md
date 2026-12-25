# User evaluation

SciWard evaluates science, FOSS development, and science or FOSS popularization as fractions of world GDP. The first evaluation takes three samples. Quarterly reevaluation adds one sample to the latest two successful samples from the same connected-account snapshot.

## How the recommendation is calculated

- **A, restricted evidence.** A fresh Responses API request has only search and read functions over an in-memory manifest made by the server. The model searches metadata, chooses works and files, and asks for excerpts by opaque ID. If the model attempts to finish before reading evidence, the worker asks it to choose another linked work and can check a few exact DOI records for abstract availability. It cannot provide a network destination. Outputs and reasoning items are replayed only within that run with matching function call IDs and provider storage disabled.
- **B, open-web evidence.** A fresh request can search by name and consider independent commentary, citations, and other attributable contributions beyond the manifest. A separate integrity check inspects the cited sources. The restricted stream receives no open prompts, conversation state, search results, summaries, or source URLs. Both assessments use the same model, rubric, date, and GDP reference.
- **Selection.** TypeScript validates both streams, takes their medians independently, and chooses the full record with the higher total. A wins ties. If a stream has an even sample count, the upper middle record supplies the total and all components. A failed or flagged B sample is omitted from B's median. Every current A sample must be valid before anything can be applied. Historical web-only scores are kept for audit and excluded from both streams. The old threshold runner has no role in this path. GDP fractions are stored at their original precision.

The transaction that completes the task writes both streams, source provenance and model response IDs to the existing AI result tables. The task records the median input IDs, chosen record, decision, and explanation. Existing payout, KYC, and voting rules still apply. A floor on the recommended score does not guarantee a floor on payments from a fixed shared fund. Inflated scores elsewhere may dilute the payout.

## Authorized evidence

GitHub is bound to the numeric account ID obtained from OAuth. Repository listing is checked against the account ID returned by GitHub. The manifest includes public, owned repositories with a recognized SPDX identifier, excluding forks. Reads pin a commit, use its Git tree, and retrieve only eligible text blobs by hash. The GitHub service credential is used for discovery only. The public file reader excludes symlinks, submodules, unlisted paths, and private files. Account or repository ownership alone does not establish contribution or an open-source license.

The ORCID manifest uses public work records on the OAuth-linked iD. A selected work's put code authorizes its ORCID description and a single explicit self DOI or supported work link. The reader uses metadata registered for that DOI and recognized exact full-text endpoints in Europe PMC and arXiv. A DOI redirect must land on an exact registered resource. The reader pins public IPv4 addresses for verified TLS connections and bounds response sizes, excerpts, request time, and redirect count. Unsupported paths, paywalls, ambiguous destinations, and PDF-only resources can limit the evidence to an abstract or ORCID description. Ordinary document links and citations are never traversed. These restrictions apply even if the model requests otherwise. ORCID linkage and an ORCID work assertion do not independently prove authorship.

Both streams apply the rubric's anti-inflation safeguards. A separate restricted integrity request receives only the excerpts from A. The worker automatically discards samples that raise an integrity concern. If B is discarded, a valid A can still supply the recommendation. Independently corroborated abuse can be addressed through the existing ban-vote and defense procedures.

## Automatic outcomes and retries

The worker applies a verified recommendation automatically. It retries a failed restricted sample once in a fresh context. If the evaluation still cannot establish a verified recommendation, it finishes with that outcome. Existing shares and eligibility are preserved. A participant can connect more eligible work and start another evaluation from Connect. Standard requests reuse a recent result for three minutes. An administrator-triggered reevaluation can run again as soon as the previous run finishes.

Connect and GET /api/evaluation/status show the evaluation ID and outcome. The signed-in Logs page includes the stream results and retry attempts. The public audit shows the dated applied recommendation or that the evaluation finished without one. The admin-only GET /api/evaluation/diagnostics endpoint reports unavailable recommendations and discarded web evidence for troubleshooting. The optional before query parameter is the last task ID from the preceding page.

Legacy GitHub handle-only links require OAuth verification while signed in. If the prior session is unavailable, sign in via another connected method or use operator-assisted account recovery. A recycled username is insufficient for recovering the old account. Stop legacy evaluation workers before applying the migration. It retires pending web-only evaluation tasks and retains their records. Existing bans are handled through established review and unban procedures.

## Operations and limits

The same leased job runs for onboarding and quarterly reevaluation. It uses direct Responses requests in both deployment modes because function tool replies must be processed interactively. Each restricted sample allows up to 12 model turns with bounded excerpts and output tokens. The web tool limit is controlled by OPENAI_OVERRIDE_MAX_TOOL_CALLS. Assessment requests have a per-sample deadline, and the service automatically reclaims work after an interruption. A job that runs out of attempts finishes without a recommendation. OPEN_AI_FAKE skips external evidence and model calls and uses fixed test scores.

ORCID_RESEARCH_TOKEN can supply a server-side public API token. GITHUB_RESEARCH_TOKEN optionally raises the public discovery API limit. Tokens stay out of model requests, publisher requests, and persisted results. Keep sandbox and production ORCID identities on separate databases.

Attacks within authorized works and compromised linked accounts remain possible. Model prior knowledge and correlated model errors can influence both streams. A hostile source can also suppress an otherwise deserved open-web bonus. The system limits the effect of open-web evidence on the chosen score without treating the models or their integrity checks as proof.

Run the offline provider and model tests with npm run test:research --workspace backend. npm test also migrates a test PostgreSQL database and verifies scheduling, persistence, and entitlement updates with mocked services.

See [the timing plan](docs/TIMING_PLAN_WORTH_VOTING_PAYMENTS.md) for the evaluation and payment cadence. The implementation uses the [Responses function calling guide](https://developers.openai.com/api/docs/guides/function-calling), [ORCID work schema](https://info.orcid.org/documentation/integration-guide/orcid-record/), [GitHub account ID endpoint](https://docs.github.com/en/rest/users/users#get-a-user-using-their-id), and [Crossref full-text links](https://www.crossref.org/documentation/retrieve-metadata/rest-api/text-and-data-mining-for-researchers/).
