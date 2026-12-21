# Beer O'Clock

Queensland drink tracker: React frontend, Go on AWS Lambda, DynamoDB, Google sign-in with the backend's own session cookie. Live at https://beer.tbat.me. The old domain, itsbeeroclock.au, redirects there until it expires about 26 March 2027.
Setup and architecture for humans are in `README.md`, `frontend/README.md`, `backend/README.md` and `infra/cdk/README.md`.

## Commands

Run Go and Node through `mise exec --`, which uses the versions pinned in `mise.toml`. The bare `go` and `node` on this machine are newer, and the mismatch can fail with `compile: version ... does not match go tool version`.

- Frontend tests: `cd frontend && mise exec -- npm test`
- One test file: `cd frontend && mise exec -- npx vitest run src/utils/__tests__/calculations.test.ts`
- Typecheck: `cd frontend && mise exec -- npx tsc -b`
- Lint: `cd frontend && mise exec -- npm run lint`
- Backend check: `cd backend && mise exec -- go vet ./... && mise exec -- go test ./...`
- Infra check: `cd infra/cdk && mise exec -- npx cdk diff` (tests: `mise exec -- npm test` in the same folder). The diff needs admin credentials, so ask the user to run it.
- Local database: `docker compose up -d`, then `cd backend && mise exec -- go run ./cmd/seed` to create and fill the table
- Local dev: `cd backend && mise exec -- go run ./cmd/local` (port 8080), then `cd frontend && mise exec -- npm run dev` (port 5173, proxies `/api/*` to the backend)

## Deploys

- Pushing to `master` deploys to production through GitHub Actions.
- `npm run deploy` runs `cdk deploy` with `--require-approval never`, and `infra/cdk/bin/cdk.ts` prefers `.env.prod` over `.env`.
- `npm run deploy` runs `npm run check` first (tests, lint, `go vet`, `go test`, `go build`), so a failing check stops the deploy. Run it locally through `mise exec --` to build with the pinned Go.
- Don't push to `master` or deploy unless asked.

## Environment

All three packages read `.env` from the repo root. Production builds and CDK prefer `.env.prod`. Neither file is committed.

- Claude Code runs with `AWS_PROFILE=beeroclock-agent` here, set in `.claude/settings.json`. That profile is read-only and can't read DynamoDB items. DynamoDB Local uses dummy credentials, so it isn't affected.
- `DYNAMODB_ENDPOINT` switches the backend to DynamoDB Local and skips S3 uploads. Without it, `cmd/local` and `cmd/seed` refuse to run unless passed `-prod`, which uses real data, so don't pass it unless asked.
- CDK refuses to run when `DYNAMODB_ENDPOINT` is set, so production values must be in `.env.prod`.
- Local sign-in uses `/api/dev/login?user=<name>`, which only `cmd/local` registers. Real Google sign-in also works on `localhost`.
- `.claude/settings.json` and `.claude/hooks/block-env-reads.sh` block Claude from reading `.env*`. Ask the user for any value you need.

## Product rules

- Logging the first drink takes under 5 seconds, and the app has to be usable while intoxicated.
- Every feature is opt-in by default.
- The app is built for Queenslanders, not a global market. Sizes are pot (285ml), schooner (425ml) and pint (570ml).

## Profile setup gate

This spans the frontend and backend:

- `GET /api/profile` returns defaults with `profileSetup: false` for new users and writes nothing to DynamoDB.
- Only `PUT /api/profile` creates the record, and it forces `profileSetup: true` whatever the client sends.
- The frontend gates BAC features on `profile.profileSetup === true`.
- Don't pre-fill profile form fields with defaults. Blank fields tell the user that setup is still needed.

## Specs

- Feature specs live in `docs/specs/<feature>/` as `requirements.md`, `design.md` and `tasks.md`. Run `/spec <feature>` to write a new one.
- Specs record intent at the time of writing, so the code wins if they disagree. The `notes-checkin` feature has shipped, but its `tasks.md` boxes were never ticked.
- `docs/specs/` is gitignored apart from `bac-graph`, so search it by explicit path.
