# VibeRaven Supabase Migration Check

Catch lost updates in Supabase migration pull requests. VibeRaven replays the migrations in an isolated PostgreSQL runtime and tests two overlapping calls when it can infer a supported race. The PR comment gives the result, the order that broke it, and a fix.

## How to enable

From the root of a GitHub repository with `supabase/migrations`, run:

```sh
npx -y viberaven@1.20.2 init --ci
```

Add `--dry-run` to preview. In the generated `.github/workflows/viberaven.yml`, set the action reference to `ohad6k/viberaven-action@v1.20.2`, then review and commit it. Open a pull request that changes migration SQL and open the job summary. The Action sets up Node 24 and needs no database credentials or service.

Same-repository PRs get one updated comment. Fork PRs get the job summary. A default run stays advisory and keeps proof and SARIF uploads off. It posts the brief result to GitHub when comments are enabled. The proof link opens the GitHub run; it does not create a public Proof Record.

## What it checks

The static check reports repository findings. The race can infer two calls to a supported counter function in one changed SQL migration. It tests a synthetic row at read committed using the local postgres role. A held result covers that rule and those calls. For a custom rule, commit a reviewed `viberaven.race.json` with two requests and an invariant. When no spec or safe candidate is available, the Action attempts to load the migrations and reports that it could not run the race.

## Inputs

| Input | Default | Effect |
| --- | --- | --- |
| `comment` | `true` | Update one comment on a same-repository PR. Uses `pull-requests: write`. |
| `block-on-broken` | `false` | Fail the job only when the race reproduces a broken rule. |
| `proof` | `false` | Upload a public Proof Record for a holding, reviewed spec on an eligible public same-repository PR. |
| `sarif` | `false` | Upload located findings to GitHub code scanning where enabled. Add `security-events: write` to the job if choosing this input. |

The Action outputs `exit-code` (1 for a reproduced break, 0 otherwise) and `sarif-raw` (the runner-local file path when the static check completes). Read the summary for the difference between a passing race and a race that could not run.

## Local proof

Run `node --test --test-concurrency=1 tests/*.test.mjs` from this directory with Node 24 and Git. The fixture creates a Git repository and uses the integrity-pinned 1.20.2 CLI and deep engine. A loopback Proof Record service and an in-memory GitHub API capture the exact comment that would be posted. The test asserts the broken-to-fixed update and the neutral incomplete case.
