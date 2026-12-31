# Generation harness

Reruns one website generation from a saved JSON file, without the browser.

The normal way a portfolio gets generated is that someone fills in the four-step intake form
at `src/overview.html`, and the browser posts a request to the `buildWebsite-background`
serverless function. That is slow to repeat: every prompt tweak or template edit means
re-uploading a résumé and clicking through the form again.

The harness replaces the browser. You save a request body once as a **fixture**, then rerun it
as often as you like — optionally re-running automatically whenever you edit a prompt or a
template. It calls the same function the real site calls, so what comes out is what the site
would have produced.

See the [project README](../README.md) for what the generation pipeline actually does.

## Before you start

- `npm install` at the repo root.
- A model provider key in a `.env` file at the repo root — `ANTHROPIC_API_KEY` for the default
  provider, or `OPENAI_API_KEY` if your fixture sets `"provider": "openai"`.
- Access to the Netlify Blobs store, which is where the function writes its result and where
  the harness reads it from. Either run from a linked Netlify site, or set `NETLIFY_SITE_ID`
  and `NETLIFY_AUTH_TOKEN`.

The harness **does** call the real model provider, so every run costs real money. It does not,
by default, spend Supabase generation credits — see [Credits](#credits).

## Quick start

Copy the example fixture and edit the payload to match the generation you want to rerun:

```sh
cp harness/generation-input.example.json harness/generation-input.local.json
```

Run it once:

```sh
npm run generate:harness
```

Re-run automatically whenever the fixture, the pipeline code, or a watched template changes:

```sh
npm run generate:harness:watch
```

Both scripts default to `harness/generation-input.local.json`, which is where your own
fixtures should live.

## What a fixture looks like

A fixture is a JSON file with two kinds of keys: a few that configure the run, and a `payload`
that is sent to the function as-is.

```json
{
  "name": "slot-fill-local",
  "outputDir": "harness/runs/slot-fill-local",
  "watch": ["templates/owen/annotated.html"],
  "payload": {
    "mode": "slot-fill",
    "provider": "claude",
    "sampleHtmlFile": "templates/owen/annotated.html",
    "page1": { "major": "Electrical Engineering", "template_source": "keyword" },
    "colorSpec": { "primary": "#5c514a", "accent": "#e2beab" },
    "resumeFactsFile": "harness/fixtures/resume-facts.json"
  }
}
```

### Run keys

| Key | Meaning |
| --- | --- |
| `name` | Label for the run; also the default output directory name. |
| `description` | Free text, ignored by the harness. |
| `outputDir` | Where artifacts are written. Default: `harness/runs/<name>`. |
| `watch` | Extra files to watch in `--watch` mode. The fixture, every file it loads, `src/netlify/functions`, `src/netlify/shared`, `src/form.js`, `src/overview.html` and `templates/` are watched already. |
| `files` | Map of payload field → file path, for fields with no `…File` shorthand. |
| `assertions` | Checks applied to the result — see [Assertions](#assertions). |
| `steps` | Several payloads run in sequence — see [Multi-step fixtures](#multi-step-fixtures). |
| `timeoutMs` | Per-step timeout. Default: 900000 (15 minutes). |
| `pollMs` | How often to poll for the result. Default: 1000. |

### The payload

Everything else goes in `payload`, which is the request body of the `buildWebsite-background`
function. The most important field is `mode`, which selects what the function does:

| `mode` | Does |
| --- | --- |
| `slot-fill` | Fills a pre-annotated template deterministically. Needs `sampleHtml`. |
| `braid` | Clones an uploaded design with one large model call. Needs `sampleHtml`. |
| `full` | The from-scratch renderer. Needs a résumé or a pre-computed analysis. |
| `preprocessTemplate` | Annotates and colour-normalises a raw HTML sample. |
| `generateImage` | Generates a hero or masthead image only. |
| `extractJobAd` | Runs job-posting extraction on its own. |
| `analyzeJob` | Runs the content-strategy step on its own. |

### Loading values from files

Large values — HTML, PDFs, JSON blobs — do not belong inline in a fixture. Any payload field
below can be given as a path instead, and the harness reads the file and substitutes it under
the real field name:

| Write this | Becomes | Read as |
| --- | --- | --- |
| `sampleHtmlFile` | `sampleHtml` | text |
| `templateHtmlFile` | `templateHtml` | text |
| `jobAdTextFile` | `jobAdText` | text |
| `resumePdfFile` | `resumePdfBase64` | base64 |
| `templateScreenshotFile` | `templateScreenshotBase64` | base64 |
| `resumeFactsFile` | `resumeFacts` | JSON |
| `resumeAnalysisJsonFile` | `resumeAnalysisJson` | JSON |
| `resumeStrategyFile` | `resumeStrategy` | JSON |
| `resolvedStrategyFile` | `resolvedStrategy` | JSON |
| `strategyJsonFile` | `strategyJson` | JSON |
| `jobAdJsonFile` | `jobAdJson` | JSON |
| `templateAnalysisJsonFile` | `templateAnalysisJson` | JSON |
| `bridgeJsonFile` | `bridgeJson` | JSON |
| `contentJsonFile` | `contentJson` | JSON |
| `colorSpecFile` | `colorSpec` | JSON |
| `imageContextFile` | `imageContext` | JSON |
| `page1File`, `page2File`, `page3File` | `page1`, `page2`, `page3` | JSON |

Paths are resolved relative to the fixture file. Files loaded this way are watched
automatically in `--watch` mode.

For any field without a shorthand, use the `files` map instead:

```json
"files": { "someField": "harness/fixtures/whatever.json" }
```

## Output

Each run writes to `<outputDir>/<timestamp>/`, with one subdirectory per step containing:

| File | Contents |
| --- | --- |
| `request.json` | The payload as sent, with base64 blobs and very long strings abbreviated. |
| `result.json` | The full result, abbreviated the same way. |
| `site.html` | The generated page, when the result carries one. |
| `normalized.html` | The processed template, for `preprocessTemplate` runs. |
| `image-prompt.txt` | The image prompt, for image runs. |
| `assertion-failures.txt` | Written only when an assertion failed. |

For convenience the newest run is also copied to the top of `outputDir` as `latest.html`,
`latest-<step>.html` and `latest-summary.json`, so you can keep a browser tab pointed at one
path across runs.

## Assertions

Add an `assertions` block to fail a run that technically completed but produced the wrong
thing. Useful in watch mode, where you want a loud signal rather than a diff.

```json
"assertions": {
  "status": "done",
  "minSiteHtmlLength": 20000,
  "siteHtmlMustInclude": ["</html>", "data-field"],
  "siteHtmlMustNotInclude": ["undefined", "[object Object]"],
  "resultMustHave": ["site_html", "token_report"]
}
```

`status` defaults to `done`. Failures are printed and written to `assertion-failures.txt`; the
artifacts are still kept so you can see what went wrong.

Unreplaced mustache placeholders are worth asserting against too, but don't write the opening
delimiter literally in this file — see [A note on braces](#a-note-on-braces).

## Multi-step fixtures

Use `steps` to run several payloads in order — for example, generating a page and then its
masthead image. Each step gets its own job id and its own artifact directory, and may carry
its own `files` and `assertions`.

```json
{
  "name": "slot-fill-and-image",
  "steps": [
    { "name": "slot-fill",      "payload": { "mode": "slot-fill" } },
    { "name": "masthead-image", "payload": { "mode": "generateImage", "imageKind": "masthead" } }
  ]
}
```

## Credits

Generation normally counts against a user's Supabase credit balance. Repeated local runs would
drain that, so the harness sets `PORTFOLIO_SKIP_USAGE_QUOTA=true` for you. To exercise the
quota path deliberately:

```sh
npm run generate:harness -- --charge-credits
```

This only affects credit counting. The model provider is called either way.

## Options

| Flag | Meaning |
| --- | --- |
| `--fixture`, `-f` | Fixture file. Default: `harness/generation-input.local.json` |
| `--watch`, `-w` | Rerun when the fixture, pipeline code, or watched files change. |
| `--once` | Run a single pass (what the watcher invokes internally). |
| `--charge-credits` | Let the run increment Supabase credits. |
| `--timeout-ms` | Per-step timeout. Default: 900000 |
| `--poll-ms` | Result poll interval. Default: 1000 |
| `--watch-poll-ms` | File watcher poll interval. Default: 1500 |

Pass them through npm with `--`, for example
`npm run generate:harness -- --fixture harness/my-fixture.json`.

## If a run fails

- **"Netlify Blobs could not resolve a valid site/runtime URL"** — the result store is not
  reachable. Run from a linked Netlify site, or set `NETLIFY_SITE_ID` and
  `NETLIFY_AUTH_TOKEN`.
- **The run times out** — `braid` and `full` runs routinely take 7–10 minutes. The default
  timeout is 15 minutes; raise it with `--timeout-ms` if a very long page is being generated.
- **A missing API key** — the function reports it in `result.json` rather than throwing. Check
  that file first when a run finishes suspiciously fast.

## A note on braces

GitHub Pages builds this repository as a Jekyll site, and its `jekyll-optional-front-matter`
plugin treats every markdown file without front matter as a page. Liquid runs before
markdown, so a code fence does not protect its contents: an unclosed mustache opening
delimiter anywhere in this file fails the Pages build with a Liquid syntax error, even inside
a JSON example. Prompt files that contain mustache sections produce warnings for the same
reason.

So: describe placeholder syntax in words here rather than writing the delimiters, unless
Jekyll processing of this repository is disabled.
