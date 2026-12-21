# Portfolio Generator

Turns a résumé and a job posting into a personal portfolio website.

This is the source of [resumeto.website](https://resumeto.website), a commercial service by
Irene's Webworks, published here under the BSD 3-Clause licence. You are free to read it,
fork it and build on it. Running the whole thing end to end needs accounts with several paid
services — see [Services it depends on](#services-it-depends-on).

## What it does

Someone uploads a résumé, optionally pastes the job posting they are aiming at, picks a design
and a palette, and gets back a single self-contained HTML page about themselves — hero, about,
projects, experience, skills, contact — written from their own résumé and angled at that job.
They can then edit it in the browser and publish it at `/u/<slug>` or on their own domain.

The intake form asks for four things, in this order:

1. **Résumé** (PDF) — parsed into structured facts.
2. **Job posting** (optional text) — turned into a content strategy for the page.
3. **Design** — one of 21 sample designs, an uploaded screenshot or HTML file, or a
   from-scratch design described through form options.
4. **Colours** — chosen as swatches, or described in words.

## How it works

Everything starts with the same two extraction steps, and ends with the same editor and
publishing steps. What differs in the middle is **who writes the HTML**, and that is decided
by the design choice on step 3.

**Intake** (runs in the background while the user fills in later steps)

| Step | Function | Prompt | Produces |
| --- | --- | --- | --- |
| Résumé | `analyzeResume-background.mjs` | `extractResumeProfile.md` | `resume_facts`, `resume_resolved` |
| Job posting | `buildWebsite-background.mjs`, mode `extractJobAd` | `extractJobAdInfo.md` | `job_resolved` — the content strategy |

**Render**, one of three paths

| Path | Chosen when | How the HTML is produced |
| --- | --- | --- |
| **slot-fill** | a sample design is picked by name | Cheerio fills `data-*` slots in a pre-annotated template. No model writes markup; two small model calls write the prose. Fast — roughly 30–60 seconds. |
| **braid** | a screenshot or HTML file is uploaded | One large model call (`braidWebsite.md`) clones the uploaded layout and substitutes the candidate's content. Roughly 7–10 minutes. |
| **design options** | no template — "design from scratch" | One streamed model call (`renderFromDesignSpec.md`) builds the page from the form's composition, style, density and section options, optionally alongside a generated hero image. |

**Exit** — credits are counted, the result is stored in Netlify Blobs, the browser polls for it,
then it opens in the editor (`src/editor.html`) and can be published.

Every prompt in the pipeline is a plain markdown file in `src/netlify/functions/`, with
`{{PLACEHOLDER}}` substitution — they are meant to be read and edited directly.

## Repository layout

| Path | What's in it |
| --- | --- |
| `index.html` | Marketing landing page |
| `src/overview.html` | The intake form (steps 1–4) |
| `src/form.js` | All client-side pipeline orchestration and routing |
| `src/editor.html` | In-browser editor for a generated page |
| `src/netlify/functions/` | Serverless functions (`.mjs`) and AI prompts (`.md`) |
| `netlify/edge-functions/` | `servePortfolio` — routes custom domains to published pages |
| `templates/<name>/` | Sample designs; one directory per fictional subject |
| `scripts/` | Build and maintenance tools, including the generation harness |
| `harness/` | Fixtures for rerunning a generation without the browser — see [harness/README.md](harness/README.md) |
| `tests/` | Vitest suites for the deterministic renderer and colour code |
| `supabase/` | SQL migrations, seed scripts and reporting queries |
| `blog/` | Jekyll blog, built into `blog-built/` at deploy time |

## Running it locally

**Without any API keys**, you can install and run the test suite. These cover the
deterministic parts — the Cheerio renderer, colour extraction, template metadata — and need
no network access:

```sh
npm install
npm test        # 47 tests across 5 files, well under a second
```

**With keys**, the full app runs under the Netlify CLI, which serves the static pages and the
functions together:

```sh
netlify dev
```

Put secrets in a `.env` file at the repo root (it is gitignored). `netlify dev` loads it into
the function environment and the harness reads it directly, so the same variable names work
locally and in production. The Netlify Blobs job store needs a linked Netlify site or valid
Netlify credentials; without them, generation requests fail at the point of storing their
result.

To rerun one generation repeatedly — iterating on a prompt or a template without clicking
through the form each time — use the harness:

```sh
npm run generate:harness
```

See [harness/README.md](harness/README.md).

## Services it depends on

| Service | Used for | Environment variables |
| --- | --- | --- |
| Anthropic | Default model provider for every generation step | `ANTHROPIC_API_KEY` |
| OpenAI | Alternative provider, and hero/masthead image generation | `OPENAI_API_KEY`, `OPENAI_IMAGE_MODEL` |
| Netlify | Hosting, serverless + edge functions, and Blobs as the job store | `NETLIFY_SITE_ID`, `NETLIFY_AUTH_TOKEN` |
| Supabase | Accounts, generation credits, published-site records | `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` |
| Stripe | Subscriptions and one-off purchases | `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_*` |
| Resend | Transactional and renewal-reminder email | `RESEND_API_KEY` |

Suffix a key with `_LOCAL` (`ANTHROPIC_API_KEY_LOCAL`) to use a different value in local
development than in production. Set `PORTFOLIO_SKIP_USAGE_QUOTA=true` to stop local runs from
spending Supabase credits.

## Sample designs

Each directory under `templates/` holds one sample design:

- `sample.html` — the original design, and the source of truth.
- `annotation.html` — generated: the same markup with `data-*` content slots added.
- `annotated.html` — generated: `annotation.html` with its palette normalised into numbered
  colour variables. This is the file the slot-fill path renders against.

Only `sample.html` is edited by hand. Regenerate the other two with:

```sh
node scripts/preprocessSamples.mjs --skip-annotate   # deterministic colour pass, no AI
node src/renumberTemplateColorVars.mjs --write       # order colour slots by dominance
```

Both steps are needed: the first emits slots in discovery order, the second sorts them by
dominance, which is what the renderer assumes. Drop `--skip-annotate` only for a template that
has no `annotation.html` yet, and name that template — a bare run re-annotates everything it
is given, and the generated slot names are not stable between runs.

The list of design names lives in `templates/templates.json`.

## Deployment

Netlify builds from `netlify.toml`: the build command compiles the Jekyll blog, functions are
bundled from `src/netlify/functions`, and the `servePortfolio` edge function handles routing
for published sites. Two scheduled functions run nightly — `reconcileHosting` (checks published
sites against paid hosting) and `sendRenewalReminders`. Deletion of lapsed sites is off unless
`HOSTING_DELETE_ENABLED` is explicitly set to `true`; left unset, the job logs what it would
delete and deletes nothing.

## Licence

BSD 3-Clause — see [COPYING](COPYING). Copyright © 2026 Irene Langkilde.

The licence covers the source in this repository. Sample imagery under `assets/` and
`templates/` may carry separate terms from wherever it originally came from, so check before
reusing any of it.
