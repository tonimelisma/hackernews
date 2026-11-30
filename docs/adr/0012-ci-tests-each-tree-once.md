# 0012. CI tests each tree once; every main push still releases

- Status: accepted
- Date: 2026-11-29

## Context and problem

The same tree was tested several times: a PR run, a run for each description edit (the `edited`
trigger re-runs the checks that read the body), and the push to main of a squash merge whose
tree the PR had already tested. The repeat runs prove nothing new and cost minutes of runner time
each. But on main the image job is the release: hosts pull `:latest` and verify its signature
from `ci.yml` on `refs/heads/main` ([ADR 0002](0002-signed-image-release-at-arms-length.md)), so
every main push must still produce a checked, signed image (HN-084).

## Decision drivers

- A tree is tested once; a description edit or an up-to-date merge does not repeat the suite.
- Every main commit whose `CI gate` passes is a release, built, smoke-tested and signed in
  `ci.yml`, whose path and branch ref hosts verify.
- The weekly run still tests everything, to catch rot in an unchanged tree.

## Considered options

### Skip every slow job, the image included, for a tested tree

- Good: the cheapest run.
- Bad: a main push whose tree its PR tested would publish nothing; PR runs build the image
  without pushing it, so no signed release would exist for that commit.
- Failure modes: hosts stop updating after every up-to-date merge.

### Move the release to a separate workflow on `workflow_run`

- Good: building is cleanly apart from testing.
- Bad: the signer becomes a different workflow file, which every verifying host's policy would
  have to accept first.
- Failure modes: hosts reject the new signature until their policy changes.

### Skip only the test jobs; the image job runs on every main push

- Good: no tree is tested twice, the release stays in `ci.yml` with the same identity, and the
  image is still smoke-tested exactly as a host runs it.
- Bad: on a main push of a tested tree the image is built again (from the build cache), and its
  `if:` needs explicit status checks because jobs before it skipped.

## Decision

Skip only the test jobs. `script/ci-tested-tree` looks for the `ci-passed-<tree>` artifact that
`CI gate` uploads after every job passed; when it finds one, `backend-tests` and
`frontend-tests` skip, the image jobs skip on pull requests, and on a push to main `image` and
`release` still run. Scheduled runs never skip.

## Consequences

A PR need not be up to date with main: the push to main re-tests the merged tree unless it is
exactly the tree the PR tested. The `image` and `release` jobs carry `!cancelled() && !failure()`
so a skipped test job does not skip the release, while a failed one still stops it.

## Confirmation

`tests/unit/compose.test.js` (HN-084) fails when a test job loses its skip condition or the image
or release job loses the main-push exception; `tests/unit/ciTestedTree.test.js` runs
`tests/ci_tested_tree_test.sh` (the decision and the artifact lookup against a stand-in `gh`).

## Retirement proof

A release that no longer comes from the CI run on main (for example one built from a separate,
verified workflow every host accepts), or test jobs cheap enough that skipping them saves nothing.

## Reversal plan

Remove the `tested` job and the `if:` conditions; every run then runs everything. Cheap.
