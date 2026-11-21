# VibeRaven Supabase Migration Check

Catch lost updates in Supabase migration pull requests. VibeRaven replays the migrations in an isolated PostgreSQL runtime and tests two overlapping calls when it can infer a supported race. The PR comment gives the result, the order that broke it, and a fix.

## Add it to your repo

Run the installer from the root of a GitHub repository with SQL in `supabase/migrations`.

Preview it first with the same command plus `--dry-run`. The installer preserves an existing workflow at the target path.

```sh
npx -y viberaven init --ci
```

Review and commit `.github/workflows/viberaven.yml`. This release needs npm `viberaven@1.13.0` and `ohad6k/viberaven-action@v1.13.0`. This workflow runs on migration SQL changes and skips docs-only PRs. It needs no database credentials or service. The Action sets up Node 24.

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

Run `node --test --test-concurrency=1 tests/*.test.mjs` from this directory with Node 24 and Git. The fixture creates a Git repository and uses the integrity-pinned 1.13.0 CLI and deep engine. A loopback Proof Record service and an in-memory GitHub API capture the exact comment that would be posted. The test asserts the broken-to-fixed update and the neutral incomplete case.
