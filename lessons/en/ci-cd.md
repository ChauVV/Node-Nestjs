## Goals

- Distinguish CI, Continuous Delivery and Continuous Deployment.
- Write a GitHub Actions workflow for a NestJS repo: lint, typecheck, test against a real Postgres, build, and run on multiple Node versions.
- Build and push a Docker image to a registry when merging into `main`.
- Secure the pipeline: branch protection, secrets, least privilege, OIDC.

## Concepts

### CI and CD

- **CI (Continuous Integration)**: every push or PR is built and tested automatically. The goal is to keep `main` green at all times.
- **Continuous Delivery**: every commit on `main` produces an artifact (a Docker image) that is **ready** to deploy. Releasing to production still needs a person to press a button.
- **Continuous Deployment**: removes the button too. Once all checks pass, it goes to production automatically. This needs good tests, feature flags and fast rollback.

### GitHub Actions structure

| Concept | Meaning |
|---|---|
| **Workflow** | A YAML file in `.github/workflows/`, triggered by `on:` (push, pull_request, schedule, workflow_dispatch) |
| **Job** | Runs on its own runner (a clean VM). Jobs run in parallel by default; use `needs:` to order them |
| **Step** | Either `uses:` an action or `run:` a shell command. Steps in the same job share a filesystem |
| **Matrix** | Multiplies a job into several copies by variable, for example multiple Node versions |
| **Service container** | A container that runs alongside the job (Postgres, Redis) for integration tests |

### What a senior engineer needs to know

- **Cache**: `actions/setup-node` with `cache: npm` caches the `~/.npm` directory, keyed by the hash of `package-lock.json`. **Do not cache `node_modules`**, because `npm ci` always deletes it and reinstalls from the cache, which is fast and reproducible.
- **Service containers**: when the job runs directly on the runner, you reach the service through `localhost` and the mapped port. If the job runs inside `container:`, you reach it by service name.
- **Matrix**: for a library, test every Node version you support. For an app, usually just the production version plus the next LTS version to prepare for an upgrade.
- **Secrets**: `${{ secrets.X }}` is masked in logs. Secrets are **not passed** to workflows triggered from fork PRs. An **Environment** (for example `production`) lets you attach its own secrets and require a reviewer's approval before the job runs.
- **`GITHUB_TOKEN`** is issued automatically for each run. Declare minimal `permissions:` and open `packages: write` only for the job that pushes the image.
- **OIDC**: deploy to AWS/GCP/Azure with `permissions: id-token: write` and a trust policy on the cloud side. No need to store long-lived access keys in secrets.
- **Branch protection / rulesets**: require PRs, require status checks to pass (by job name), and forbid force-pushes to `main`.

## Examples

`.github/workflows/ci.yml`:

```yaml
name: CI

on:
  pull_request:
  push:
    branches: [main]

# A new push to the same branch → cancel the old run, saving minutes
concurrency:
  group: ${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: true

permissions:
  contents: read

jobs:
  test:
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        node: [22, 24] # production version + next LTS
    services:
      postgres:
        image: pgvector/pgvector:pg16
        env:
          POSTGRES_USER: test
          POSTGRES_PASSWORD: test
          POSTGRES_DB: legal_test
        ports:
          - 5432:5432
        options: >-
          --health-cmd "pg_isready -U test"
          --health-interval 5s
          --health-timeout 5s
          --health-retries 10
    env:
      DATABASE_URL: postgres://test:test@localhost:5432/legal_test
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: ${{ matrix.node }}
          cache: npm
      - run: npm ci
      - run: npm run lint
      - run: npx tsc --noEmit
      - run: npm test
      - run: npm run test:e2e
      - run: npm run build

  docker:
    needs: test
    if: github.event_name == 'push' && github.ref == 'refs/heads/main'
    runs-on: ubuntu-latest
    permissions:
      contents: read
      packages: write
    steps:
      - uses: actions/checkout@v4
      - uses: docker/setup-buildx-action@v3
      - uses: docker/login-action@v3
        with:
          registry: ghcr.io
          username: ${{ github.actor }}
          password: ${{ secrets.GITHUB_TOKEN }}
      - id: meta
        uses: docker/metadata-action@v5
        with:
          images: ghcr.io/${{ github.repository }}
          tags: |
            type=sha
            type=raw,value=latest
      - uses: docker/build-push-action@v6
        with:
          context: .
          push: true
          tags: ${{ steps.meta.outputs.tags }}
          labels: ${{ steps.meta.outputs.labels }}
          cache-from: type=gha
          cache-to: type=gha,mode=max
```

The reasoning behind the decisions:

- `fail-fast: false`: if Node 24 fails you can still see the Node 22 result, and tell whether the failure comes from the version or from the code.
- Lint and typecheck run before the tests because they are cheaper, so they fail earlier. In a large repo you can split them into separate jobs to run in parallel.
- `docker/metadata-action` generates a `sha-<short commit>` tag (immutable, used for deploys and rollbacks) plus a `latest` tag. It also lowercases the repository name automatically, since GHCR does not accept uppercase.
- `cache-from/to: type=gha` stores Docker layers in the GitHub Actions cache, so the next build reruns only the layers that changed.

The deploy step depends on the platform (Kubernetes, ECS, Cloud Run, Fly...). The general shape is a job with `needs: docker` bound to `environment: production` to get manual approval and its own secrets. This job deploys exactly the `sha-...` tag just built, runs **backward-compatible** migrations first, then a rolling update.

```yaml
  deploy:
    needs: docker
    runs-on: ubuntu-latest
    environment: production # configure required reviewers in Settings → Environments
    permissions:
      id-token: write # OIDC to the cloud, no long-lived access keys
      contents: read
    steps:
      - run: echo "Deploy ghcr.io/${{ github.repository }}:sha-${GITHUB_SHA::7}" # replace with the real deploy command
```

Finally, go to **Settings → Rules → Rulesets** (or Branch protection) for `main`: require a PR, require the `test (22)` and `test (24)` checks to pass, require the branch to be up to date with `main`, and block force-pushes.

## Common mistakes

- **`npm install` in CI.** The lockfile may get updated and the build is no longer reproducible. Always use `npm ci`.
- **Caching `node_modules` with `actions/cache`** shared across OSes and Node versions. The native binaries are wrong, causing baffling errors.
- **A test DB that doesn't wait for its healthcheck**, giving flaky "connection refused" tests on the first run.
- **`pull_request_target` combined with checking out the PR's code.** A stranger's code runs with your secrets and a write-capable token (the "pwn request" vulnerability).
- **Pinning third-party actions by branch (`@main`).** Whoever takes over that repo gets to run code in your pipeline. Pin by major version (`@v4`) for official actions and by commit SHA for less trusted ones. Enable Dependabot for the `github-actions` ecosystem to keep them updated.
- **Only tagging `latest`.** You can't tell which commit production is running, and you can't roll back.
- **Renaming a job or matrix and forgetting to update the required checks.** Branch protection waits forever for a `test (20)` check that never runs, and the PR hangs.
- **Printing a transformed secret to the logs** (base64, substrings). GitHub only masks the exact original value.

## Interview questions

**1. Describe the CI/CD pipeline you would build for a Node API.**

> Hint: A PR runs lint, typecheck, unit tests, integration tests against a real Postgres (service container), and build. Required checks block the merge. A merge into `main` builds the Docker image once, tags it with the commit SHA, pushes it to the registry, and scans for CVEs. Staging deploys automatically and runs smoke tests. Production has manual approval (environment), backward-compatible migrations, a rolling or canary rollout, error rate monitoring, and rollback by redeploying the old SHA. The same image goes through every environment; only the config changes.

**2. How do you keep CI fast as the repo grows?**

> Hint: Cache npm and Docker layers. Split into parallel jobs (lint, typecheck, test). Shard the tests (`vitest run --shard=1/4` with a matrix). `concurrency` cancels old runs. Path filters; in a monorepo, run only the affected parts (Nx/Turborepo). Move heavy e2e to run after merge or on a schedule. Measure each step's time before optimizing.

**3. How do you secure the pipeline?**

> Hint: Minimal `permissions`. OIDC instead of long-lived keys. Environments with reviewers for production. No `pull_request_target` with untrusted code. Pin actions and let Dependabot update them. Secrets only in the jobs that need them. Scan dependencies and images. Branch protection and CODEOWNERS. Signed artifacts or provenance if compliance requires it (legal tech often does).

**4. How do you deploy with a DB migration without downtime while still being able to roll back?**

> Hint: Expand/contract. Step 1 adds a new column or table (nullable), and the new code writes to both places. Step 2 backfills. Step 3 the code reads only from the new place. Step 4 only then drops the old one, in a later release. Migrations run before the rollout and must be compatible with both the old and new code versions, since both run at once during a rolling update. Rolling back the code does not require rolling back the schema.

**5. How does Continuous Delivery differ from Continuous Deployment? When do you choose which?**

> Hint: With Delivery the artifact is always ready but a person presses deploy. With Deployment it is fully automatic. Deployment requires good test coverage, observability, feature flags and automatic rollback. For legal tech (sensitive data, enterprise customers, possible audit requirements) you typically choose Delivery for production and Deployment for staging.

## Exercises

1. Add `ci.yml` to your repo, open a PR and watch the jobs run. Deliberately break a test to see the PR get blocked.
2. Enable a ruleset on `main` with required checks. Change the matrix and observe the check names change.
3. Write a real e2e test that writes to the Postgres in the service container (run migrations before the tests).
4. Merge into `main`, check the image on GHCR, then `docker pull` the `sha-...` tag and run it locally.
5. Add Dependabot (`.github/dependabot.yml`) for both `npm` and `github-actions`.

## Further reading

- [GitHub Docs: Workflow syntax for GitHub Actions](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax)
- [GitHub Docs: Building and testing Node.js](https://docs.github.com/en/actions/tutorials/build-and-test-code/nodejs)
- [GitHub Docs: Creating PostgreSQL service containers](https://docs.github.com/en/actions/tutorials/use-containerized-services/create-postgresql-service-containers)
- [GitHub Docs: Secure use reference (security hardening)](https://docs.github.com/en/actions/reference/security/secure-use)
- [GitHub Docs: About protected branches](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches)
- [Docker Docs: GitHub Actions](https://docs.docker.com/build/ci/github-actions/)
