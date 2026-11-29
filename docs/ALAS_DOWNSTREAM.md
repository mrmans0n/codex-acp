# Alas downstream maintenance and publication

`mrmans0n/codex-acp` maintains the protected `alas` branch and publishes
`@alas-ide/codex-acp`. The committed manifest keeps the upstream package name
and stable version. Publication rewrites only the runner's manifest to
`X.Y.Z-alas.N` and records `alasDownstream.upstreamVersion`, `upstreamCommit`,
and `sourceCommit`.

Publication is always a human-dispatched action. The `npm` environment accepts
deployments only from protected branches and has no required reviewers, so the
dispatch itself is the publication decision. The npm
job retains only `contents: read` and `id-token: write`; npm authentication uses
OIDC provenance, not a stored token.

## Downstream patch ledger

`docs/alas-downstream-patches.json` is the versioned ledger for the functional
patches carried by Alas. Every entry records:

- a stable name;
- the exact downstream commit;
- the related upstream PR number, or `null` when no upstream PR exists;
- the complete changed-file list; and
- the tests that cover the patch.

The current functional patches are `goal-opt-in` (upstream PR #583),
`async-tasks-opt-in` (no upstream PR yet), `goal-before-first-prompt`
(upstream PR #584), `session-system-prompt-append` (upstream PR #585,
plus acceptance of a repeated identical append on a thread the adapter process
already loaded), and `neutral-session-index` (no upstream PR yet: the session
index under `_meta.sessionIndex` for a client that does not declare AIR).
`async-questions` carries upstream PR #707 ahead of the next stable release:
`request_user_input_async` questions as non-blocking form elicitations whose
answers are steered into the asking turn. The next stable sync that contains it
classifies it as absorbed, and it is then dropped.
`neutral-fork-point` (no upstream PR yet) lets a client that does not declare
AIR negotiate `_meta.forkPoint` and fork a session at a message, with the kept
turn boundary reported in the `session/fork` answer.
`neutral-diff-patch` (no upstream PR yet) lets a client that does not declare
AIR negotiate `_meta.diffPatch` and get each file change as one Git patch in the
diff block's top-level `_meta.diffPatch`, live and on history replay.
`neutral-session-failure` (no upstream PR yet) lets a client that does not declare
AIR negotiate `_meta.sessionFailure` and get the whole typed failure lane: warnings
and errors as records with a machine-readable `kind`, on `session_info_update` and
on the `PromptResponse`, instead of agent text and a plain `end_turn`.
`neutral-agent-file-change-report` (no upstream PR yet) lets a client that does not
declare AIR negotiate `_meta.agentFileChangeReport` and request a prompt's changed
file list with `session/prompt._meta.agentFileChangeReportRequest`, reported in
`session_info_update._meta.agentFileChangeReport` before the `PromptResponse`.
`neutral-permission-presentation` (no upstream PR yet) lets a client that does not
declare AIR negotiate `_meta.permissionPresentation`, for the permission presentation
records, and `_meta.questionCustomAnswer`, for the explicit link from a
`request_user_input` note field to its question.
`neutral-recommended-config-value` (no upstream PR yet) lets a client that does not
declare AIR negotiate `_meta.recommendedConfigValue`, for the recommended value of the
model and reasoning effort selectors.
`neutral-command-presentation` (no upstream PR yet) lets a client that does not
declare AIR negotiate `_meta.commandPresentation`, for the kind and `SKILL.md` path of
skill commands and the command actions of `/plan` and `/goal`.
`neutral-prompt-suggestions` (no upstream PR yet) lets a client that does not declare
AIR negotiate `_meta.promptSuggestions` and ask for the predicted follow-up prompt per
prompt with `_meta.promptSuggestions.id`; a prompt without an id costs no model call.
`neutral-session-rewind` (no upstream PR yet) lets a v1 client that does not declare AIR
negotiate `_meta.sessionRewind` and use `_session/rewind`; its session cursors then carry
the `rewind` capability under the rules of the AIR form.
`neutral-reasoning-efforts` (no upstream PR yet) lets a v1 client that does not declare
AIR negotiate `_meta.reasoningEfforts`; each `model` option entry then names its model's
effort levels and the recommended one in that key, as the AIR form does.
Keep ledger entries and their file
lists exact when a patch changes. `npm run test:maintenance` verifies the ledger
against the recorded commits. A file list may extend the original commit's paths
only with a path that a stable release moved the patched contract into; each
such extension is listed and justified in `scripts/downstream-patches.test.mjs`. A patch added to the ledger after the latest sync
review has no transition yet; the next stable sync classifies it with the
others.

For every new stable tag, `scripts/downstream-patches.mjs` compares each ledger
entry with the upstream stable delta:

- `unaffected`: no equivalent patch and no changed-path overlap;
- `absorbed`: an upstream commit has the same stable patch-id; or
- `overlap`: upstream changed at least one ledger path without an equivalent
  patch.

`scripts/sync-candidate.mjs` writes the recomputed result to the committed,
versioned `docs/alas-sync-review.json` artifact. The artifact records
`fromTag`, `toTag`, `toCommit`, every classification, and an explicit
resolution. Only `unaffected` is auto-resolved as `retain`. An `absorbed` or
`overlap` entry remains blocked until a maintainer chooses `retain`, `adapt`,
or `drop` and records both a rationale and the tests used for that decision.
Publication recomputes the classifications and rejects stale, mismatched, or
unresolved artifacts.

The candidate follows the verified artifact resolution. Unresolved entries
leave the synchronization PR in draft and fail the sync job. A maintainer must
review the stable implementation, update or retire the ledger entry when
needed, run the recorded tests and full validation suite, and commit the
resolution to the canonical same-version sync branch. They never trigger
publication while unresolved.

## Stable upstream synchronization

The daily `Sync stable upstream` workflow reads the upstream version from
`package.json` and considers only GitHub releases with exact `vX.Y.Z` tags that
are neither drafts nor prereleases and are strictly newer than that version.
Before building anything, it requires the selected release tag commit to agree
with upstream npm `latest` and npm `gitHead` when npm publishes one. Any
GitHub/npm/tag disagreement fails closed and is written to the job summary.

`scripts/sync-candidate.mjs` first builds and retains an exact-tag candidate.
It classifies the functional ledger patches, follows the committed sync-review
resolutions, and replays fork-only commits from `origin/alas`. Stable patch IDs
exclude non-ledger cherry-picks that are already on upstream `main`, whether
they came from protected `alas` or the canonical same-version sync branch.
Equivalents absent from the target stable tag are reported as upstream-later
and are not replayed. Canonical exclusions require manual review because they
discard a maintainer edit from the candidate. Known ledger patches remain
governed by their recomputed classification and explicit review resolution
instead of that generic rule.

The workflow then creates the canonical `sync/upstream-X.Y.Z` integration PR
branch from the current protected `origin/alas` head and makes an explicit
no-fast-forward merge whose resulting tree is exactly the retained exact-tag
candidate. This gives the PR normal first-parent ancestry from `alas` without
copying preview-only content into the release tree. Both the exact candidate
and integration branch are retained. The integration merge-base with
`upstream/main` must be exactly the selected stable tag. Existing upstream
contamination in `alas` must be contained by the target stable tag; otherwise
the run stops before creating an integration candidate.

Only the canonical same-version sync branch may contribute additional review
commits. Those commits are preserved and always reported as manual-review.
Older or otherwise stale sync heads are listed with their commit counts but are
never replayed automatically. The workflow updates its unprotected candidate
branches with explicit `--force-with-lease` checks against their fetched remote
heads. This is limited to owned `sync/*` candidate branches. The helper refuses
`alas` as a push target, promotion is exclusively a protected PR merge, and
protected `alas` history is never rewritten.

When the stable delta changes workflow files, the exact candidate restores the
current downstream `.github/workflows` tree and lists the upstream paths for
manual reconciliation. The review records one `upstreamWorkflowChanges` entry per
changed path. A maintainer may resolve each entry with `retain-downstream`
(`automatic: false`, a rationale and tests): the candidate keeps the alas
workflows unchanged, and the upstream edit is mirrored into alas by a separate
reviewed `automation/*` PR after the sync. The candidate stays in manual review
while any entry is unresolved, when an upstream change touches a fork-owned
workflow (a path on alas that the previous stable tag does not have), or when the
candidate's workflow tree differs from alas. A push failure, canonical review edit, cherry-pick
conflict, workflow-file change, missing ledger patch, unresolved review,
release/npm mismatch, or contamination check failure makes the run fail closed.
Every path, including exceptions and push failures, writes the Actions job
summary. When the canonical PR already exists, the final `always()` step updates
its body and returns it to draft when possible.

The workflow has no GitHub Issues permission or `gh issue` calls. Its durable
operator record is:

- the Actions job summary, even after an earlier step fails;
- a failed job state for every blocked condition; and
- a persistent draft PR whenever an integration branch exists or an existing
  canonical PR can be updated.

The draft body includes release/npm verification, exact and integration
commits, patch classifications and resolutions, upstream-later exclusions,
canonical edits, stale heads, conflicts, workflow changes, and failures. Clean
candidates are marked ready and receive an explicit `ci.yml` dispatch. Stale
PRs and branches remain visible but are not sources for a newer sync. Draft
candidates must not be merged until the reported conditions are resolved.

### Manual resolution

Use the exact tag and candidate branch named in the draft PR:

```sh
tag=vX.Y.Z
branch="sync/upstream-${tag#v}"
git fetch origin

git fetch --no-tags https://github.com/agentclientprotocol/codex-acp.git \
  "+refs/tags/$tag:refs/tags/$tag" \
  '+refs/heads/main:refs/alas-upstream-main'

git switch -C "$branch" "origin/$branch"
```

Resolve only the conditions listed in the draft. The branch is already descended
from `origin/alas`; do not replace it with the exact branch or restore upstream
preview commits. Edit `docs/alas-sync-review.json` for the same `toTag` and
`toCommit`. For every `absorbed` or `overlap` patch, choose `retain`, `adapt`, or
`drop`, explain why, and list the tests that prove the decision. Stale sync
branches are not replay sources.

An `adapt` resolution names a separate adaptation commit that changes only the
patch's ledger files and tests. Its single parent is either the exact stable tag
commit or, when an earlier ledger patch edits the same lines, the exact
candidate commit at the point where the patch is replayed (stacked adaptation).
The candidate is rebuilt deterministically, so a stacked adaptation binds only
when every earlier replay reproduces that same parent; any drift fails closed.
Push adaptation commits where the workflow can fetch them before rerunning it;
once bound, they are ancestors of the integration commit. The advanced ledger
records the adaptation as the patch's `appliedCommit` and retires the original;
later syncs replay `appliedCommit` at the position of the first retired
original, so fork commits that build on the patch still replay after it. An
`appliedCommit` that is not in protected `alas` fails the build.

A fork-only commit outside the ledger is normally replayed as is. When it
conflicts with the new stable release, the review may name an adaptation in
`downstreamCommits`: the commit, its subject, its stable patch-id, every other
alas copy with the same patch-id (`equivalentCommits`), and an `adapt`
resolution with `automatic: false`, a rationale and tests. The key is the first
replayed copy of a non-ledger commit that is not retired and not equivalent to an
upstream commit; the identity is recomputed on every build and a mismatch
discards the resolution. The adaptation is bound with the same rules as a ledger
adaptation: a single parent equal to the exact tag or to the exact candidate
commit at that replay point, merge-base equal to the tag, and only paths the
original commit changes. An entry that is invalid or never applied keeps the
candidate in manual review. The advanced ledger retires the original and its
equivalent copies and records the transition in `downstreamTransitions`; later
syncs replay the adaptation instead, at the position of the retired original, so
fork commits that depend on it still replay after it. A non-ledger copy from an
earlier sync whose change the candidate already contains (same change, other
context, so another patch-id) merges cleanly without changing the tree; it is
skipped and listed in the report's `redundantDownstreamCommits`. A ledger patch
is never skipped this way, and a recorded replacement that is not in protected
`alas` fails the build.

Commit the review edit on its own on the canonical same-version branch and
rerun **Sync stable upstream**. Resolutions are matched by `fromTag`, `toTag`,
`toCommit`, each patch classification, and each preserved commit identity, not
by the canonical branch head, because the commit that records them cannot name
its own SHA. Trailing review-only commits and the branch's own generated
integration merge are not provenance: the rerun reads the review, regenerates
the candidate, and records as `canonicalHead` only the last canonical commit
that contributes preserved history (or `null`). An unchanged rerun therefore
reproduces the same integration commit instead of rewriting the PR branch.

Run:

```sh
npm ci
npm run test:maintenance
npm run typecheck
npm test
npm run bundle:all
npm run build
```

If `OPENAI_API_KEY` is absent, `e2e.yml` and the upstream `publish.yml`
verification job skip `npm run test:e2e` and write a visible waiver to the job
summary. Do not add or invent a secret. Push maintainer commits normally to the
canonical PR branch; do not rewrite `alas` history. Mark the draft ready only after all
manual conditions are resolved and CI passes. Never add a PAT, npm token, or
other stored publication credential.

## Manual publication

Dispatch **Publish Alas downstream** on branch `alas` with both:

- `source_commit`: the full 40-character SHA of the current protected `alas`
  head; and
- `upstream_tag`: the exact stable `vX.Y.Z` tag declared by that source.

```sh
gh workflow run publish-alas.yml --repo mrmans0n/codex-acp --ref alas \
  -f source_commit="$(git rev-parse HEAD)" \
  -f upstream_tag=vX.Y.Z
```

The workflow freshly fetches `origin/alas`, upstream tags, `upstream/main`, the
actual GitHub release, and upstream npm `latest`. It requires all of the
following:

- the GitHub release is the declared stable tag and is neither draft nor
  prerelease;
- npm `latest` equals the declared upstream version and npm `gitHead`, when
  present, equals the tag commit;
- the source is exactly the fetched protected branch head;
- the declared tag matches `package.json`'s upstream version;
- `git merge-base SOURCE_COMMIT upstream/main` is exactly that tag commit;
- `docs/alas-sync-review.json` matches recomputed classifications for its
  independently derived base tag, the declared `toTag`/`toCommit`, and contains
  no unresolved manual resolution; and
- when the stable delta changes workflows, the review lists exactly those paths,
  none of them is fork-owned, and the source's `.github/workflows` tree equals
  the protected alas tree before the sync. Reviewed non-ledger adaptations must
  be reproduced exactly by the independent candidate reconstruction.

The merge-base equality is intentionally stricter than an ancestry check. Any
post-tag upstream or preview commit in the source causes publication to stop,
even when the declared stable tag is also an ancestor. GitHub/npm disagreement
or a stale review artifact stops before build or publication. The workflow does
not trust `review.fromTag`: it finds the exact-tag integration merge in the
protected source ancestry and derives the review base from that merge's first
parent `package.json` version. A forged `fromTag`, including one equal to the
target tag, is rejected.

After the source gate, the workflow runs `npm ci`, typecheck, unit and
maintenance tests through `npm test`, all platform bundles, and the package
build. It checks the dry-run tarball before `npm publish --provenance --tag
latest`. Dispatching the workflow is the human publication gate; the `npm`
environment does not wait for a separate approval.

The dependent release job creates an immutable `alas-v<version>` tag and a
GitHub release at the exact source commit. Existing matching artifacts are
accepted; tags are never moved.

### Hotfix publication

A reviewed fork fix that cannot wait for the next stable upstream tag can be
republished on the upstream version Alas already ships. Dispatch with
`hotfix=true` and the upstream tag of the latest publication:

```sh
gh workflow run publish-alas.yml --repo mrmans0n/codex-acp --ref alas \
  -f source_commit="$(git rev-parse HEAD)" \
  -f upstream_tag=vX.Y.Z -f hotfix=true
```

Instead of the upstream release, merge-base, and sync review checks, a hotfix
requires that:

- the source is exactly the fetched protected branch head;
- the declared tag matches `package.json`'s upstream version;
- the source descends from the source of the latest published
  `X.Y.Z-alas.N`, whose metadata names the same tag and tag commit;
- `git merge-base SOURCE_COMMIT upstream/main` equals that publication's
  merge-base, so the hotfix adds no upstream history; and
- the patch ledger is valid.

Everything after the source gate is unchanged, including tests, the E2E gate,
the tarball check, provenance, and the read-back. The next revision number is
allocated as usual. A hotfix inherits the upstream content of the publication it
builds on, including any upstream commits past the tag; it never adds more.
Fork commits on `alas` are replayed by the next stable sync.

## Trusted publisher setup

For a package that has never been published, first configure the npm trusted
publisher for owner `mrmans0n`, repository `codex-acp`, workflow
`publish-alas.yml`, environment `npm`, with direct publication permission.
Require 2FA and disallow traditional publish tokens. The first upload still runs
through the workflow; do not publish interactively or use
a local npm token.

Never republish or repair an existing npm version. In particular, historical
`2.1.1-alas.1` remains immutable even though its source contains upstream
`v2.1.2-preview.1`. Until a clean exact-tag source reaches `alas`, only hotfix
publications build on it, and they carry the same preview content.

## Recovery and rollback

After `npm publish`, npm's attestation endpoint and `npm audit signatures
--include-attestations` can briefly disagree while the registry propagates.
The release job's post-publication read-back therefore repeats the whole check
for up to 750 seconds, 10 seconds apart: a fresh manifest and attestation, a
fresh install, the signature audit, and both verifiers. Every attempt applies
the same exact comparisons; a mismatch that persists still fails the job, and
the error names which part differed.

If npm publication succeeds but release creation fails, rerun the failed
release job in the original Actions run. If the source is still the protected
branch head, redispatching the same source and tag reuses its published manifest
and skips the upload. Do not dispatch an old source against a newer `alas` head.

A registry error other than package-not-found stops publication. Do not replace
failed registry metadata with an empty response. If an upload outcome is
uncertain, wait for npm to expose the manifest before retrying.

Rollback by reverting the faulty downstream change in a reviewed commit and
publishing a new revision. Keep old npm versions, tags, and releases immutable
for reproducibility.

## Retirement

Retire a functional patch when a reviewed stable upstream release contains the
required behavior, or when Alas no longer needs it. Update consumers first,
then update the ledger and downstream code in the same reviewed change. Retire
the whole downstream package only after disabling `publish-alas.yml` and
removing the npm trusted publisher; preserve published versions and source
history.
