# 0013. Production is documented in a private ops repository

- Status: accepted
- Date: 2026-11-29

## Context and problem

[ADR 0002](0002-signed-image-release-at-arms-length.md) keeps CI at arm's length from every host,
and the docs went further: this repository was to know nothing about where the app runs. Sessions
then had no way to investigate production (logs, health, resources, whether a release was
picked up) and guessed, or waited for someone else to look.

## Decision drivers

- A session can check production itself before guessing about it.
- This public repository holds no host facts: no addresses, hostnames, units, paths, project or
  account names, credentials or log contents.
- CI still deploys nothing and holds no credential but `GITHUB_TOKEN` (HN-062).

## Considered options

### Know nothing about production

- Good: nothing about the host can leak from here.
- Bad: nobody working here can see what the release does in production.

### Name the private repository that documents production

- Good: a session attaches `tonimelisma/pilvi`, signs in as its access rules say and investigates
  with real data; host changes go through that repository's files and apply scripts.
- Bad: sessions must keep host facts on the private side; a careless copy would publish them.

## Decision

Name the private repository: CLAUDE.md's Production section says production runs on a server
documented in `tonimelisma/pilvi` and how to reach it. Nothing else about the host is written
here. ADR 0002's release mechanics, signing identity and CI limits are unchanged.

## Consequences

Investigating production needs the pilvi repository attached and its sign-in; the facts found
stay there. Host facts, log excerpts and account names never go into this repository, its
issues, PRs or commits.

## Confirmation

The privacy review of every staged diff; `tests/unit/compose.test.js` (HN-062) still fails on any
workflow that deploys or uses a secret other than `GITHUB_TOKEN`.

## Retirement proof

Production moving to a host that is not documented in the pilvi repository.

## Reversal plan

Remove the Production section; cheap.
