# app-ci

The reusable GitHub Actions workflow that releases a Robutler app from a version tag of its repository.

Push a tag such as `v3`. The workflow asks the Robutler portal to release the app from that tag. The portal reads
the tagged commit from GitHub itself, compares what the app is allowed to do with the current release, and releases
it. If the new version would let the app reach more (a new host, a browser permission, a new function), nothing is
released and the app's owner is asked to approve it in the portal.

## Use it

Two things are set once in the portal, in the app's source settings, by the app's owner:

1. Link the app's source repository.
2. Turn on "Release from this repository's tags". It is off until the owner turns it on, and it is turned off
   again when the repository is linked again.

Then add one file to the repository, `.github/workflows/release.yml`:

```yaml
name: Release
on:
  push:
    tags: ['v*']

jobs:
  release:
    permissions:
      id-token: write
      contents: read
    uses: robutlerai/app-ci/.github/workflows/release.yml@v1
    with:
      app-id: 00000000-0000-4000-8000-000000000000
      environment: production
```

Pin `@v1`. A branch or a commit in place of the version tag is refused by the portal: the release job must be one
of the released versions of this workflow, so a repository cannot change what the job does.

The portal knows the linked repository by GitHub's own id for it, not by its name. If the repository is renamed,
moved to another account or replaced by a new one of the same name, link it again in the portal.

## Inputs

| Input | Required | Meaning |
| --- | --- | --- |
| `app-id` | yes | The app's id in the portal |
| `environment` | yes | `dev`, `staging` or `production` |
| `credential` | no | `oidc` (default) or `token` |

| Secret | Needed for | Meaning |
| --- | --- | --- |
| `ROBUTLER_RELEASE_TOKEN` | `credential: token` | A release token from the portal: Settings, Developer, Release tokens |

| Output | Meaning |
| --- | --- |
| `outcome` | `released`, `unchanged` or `approval_requested` |
| `approval-url` | Where the owner approves, when the outcome is `approval_requested` |

## The two credentials

**`oidc`** needs no secret. GitHub signs a short identity token for the run and the portal checks that it is for
your app's linked repository, for a release tag, for the commit the tag is on, and for this workflow at a released
version. The calling job grants `id-token: write`. See `examples/caller-oidc.yml`.

**`token`** uses a release token you make in the portal and store as the repository secret
`ROBUTLER_RELEASE_TOKEN`. A release token can release apps and nothing else, names one app or every app you own,
lasts at most 90 days, and can be revoked in the portal at any time. See `examples/caller-token.yml`.

## Tags

A release tag is `v`, a digit, then lower case letters, digits, `.`, `_` or `-`: `v1`, `v1.2.0`, `v2-rc.1`.
A released tag does not move: cut a new tag for a new commit.

Releases move forward. A tag is released without a click only when it is a newer version than the tag the app's
current release came from (`v1.2.1` after `v1.2.0`, `v2` after `v1.9`). Running the workflow again for an older
tag, or for a tag the portal cannot place after the current release, releases nothing: the owner is asked to
approve it in the portal, exactly as for a version that would let the app reach more.

## What the job does not do

It checks out nothing and runs no code from your repository. It builds nothing: the tagged commit already holds
the files the app serves.

## Release a platform library

`library-release.yml` releases one of the Robutler platform's own libraries (for example `shared`) from a version tag
of the library's repository. Only the repositories the portal holds for its libraries can use it: the portal binds
the run to the library's repository by GitHub's ids, so any other repository is refused.

```yaml
name: Release
on:
  push:
    tags: ['v*']

jobs:
  dev:
    permissions:
      id-token: write
      contents: read
    uses: robutlerai/app-ci/.github/workflows/library-release.yml@v1
    with:
      library: shared
      environment: dev
```

It takes no secret and has no `credential` input: the proof is GitHub's identity token for the run, always. The job
runs in the calling repository's GitHub Environment named by `environment`, so give `staging` and `production`
required reviewers there and a release to them waits for one.

| Input | Required | Meaning |
| --- | --- | --- |
| `library` | yes | The library's name in the portal |
| `environment` | yes | `dev`, `staging` or `production` |

| Output | Meaning |
| --- | --- |
| `outcome` | `released` or `unchanged` |
| `root` | The root of the released tree, the value an app pins |
| `release` | The release, as `release/<n>` |

The portal reads the tagged commit from GitHub, checks every file, and checks that every library the release names
as a peer is already served. A peer that is not served refuses the release and is named in the log. Library releases
move forward only: a tag that is not newer than every tag the library was released from, or a commit it was released
from before, releases nothing.

## Test an app

`test.yml` (from `v1.1`; `v1.2` adds vendored npm packages; `v1.3` installs the repository's own locked test packages) runs an app repository's check and its tests against exactly the libraries the app loads.
Call it from `.github/workflows/check.yml` (see `examples/caller-test.yml`):

```yaml
jobs:
  check:
    uses: robutlerai/app-ci/.github/workflows/test.yml@v1.3
```

From `v1.3`, a repository with a `package-lock.json` gets `npm ci --ignore-scripts` before its tests, so a test may
import a package of its own that no library provides (jsdom for a test that needs a DOM). Only a bare import that no
pinned library answers reaches it; the app's libraries always come from the pinned release. Keep those packages in
`devDependencies`, and add `node_modules/` to `.gitignore`.

It runs `test/check.mjs`, then every `test/*.test.mjs` through `test-libs/run.mjs`. `app/widget.json` `libs` pins each
library release by the hash of its whole tree; `test/libs.lock.json` records the sha256 of every library file the tests
need. The job fetches those files from the library origin by that root, refuses any byte that differs from the lock,
and lays them beside a copy of `app/`, so a test imports `../shared/x` and the app's own `@shared/x` from the pinned
release, as it did inside the portal.

From `v1.2` a vendored npm package pinned with its root (`"yjs": "npm:yjs@13.6.30#<root>"`, the form a release
writes) is fetched the same way, from `<lib origin>/lib/npm/<package>/<root>/`, and a test's bare `import 'yjs'`
resolves through that release's `provenance.json` import table, as the app's frame does. A package reaching another
by bare specifier (yjs reaches lib0) gets the other's pin, so every package a test touches has to be pinned in
`libs`. The lock records each package's files under `npm:<package>`, with its `provenance.json` and `package.json`.
A pin without a root (the draft form) is listed and not fetched; a bare specifier no pinned package answers, or an
`npm:` value that is neither form or whose key is not its package, fails the run with its name. The resolver refuses a
provenance path that is absolute, scheme-qualified or climbs with `..`, and anything that lands outside the package's
folder; its tests run with `node --test test-libs/`.

Write the lock once, and again whenever a library pin changes, then commit it:

```sh
node <app-ci>/test-libs/run.mjs --write-lock
```

It follows the imports of `app/` and `test/` into each release and adds `test/libs.json`, which lists the files a test
reads by a name it builds (a `.wasm`, a `.json`): `{ "shared": ["cad/reda_soft.wasm"] }`. Add `.ci/` to `.gitignore`.

`test.yml` releases nothing and asks the portal for nothing, so its version is not on the portal's list of reviewed
versions. Keep calling `release.yml@v1` for releases.

## Versions of this workflow

The portal accepts a run of this workflow only when both of these hold:

- the caller's `uses:` line names a released major version tag (`@v1`);
- the id GitHub reports for that tag is one the portal lists as reviewed.

GitHub reports the id that `git rev-parse <tag>` prints. For an annotated tag (`v1` is one) that is the tag's own
object, not the commit it points at, so the portal lists both for every version. Either way, moving or re-making a
version tag does not change what the portal accepts: the new tag is refused for every app until its ids are listed.

### How a new release of app-ci is admitted

1. The change to `release.yml` or `library-release.yml` is reviewed and merged to `master` in this repository.
2. The version tag is made on the merged commit LOCALLY and not pushed yet: `v1` is moved for a compatible change
   (`git tag -a -f v1 <commit>`), and a new major tag (`v2`) is created for a change callers must opt into. A tag
   object's id is fixed when it is made, so it is known before anyone can use it.
3. Both ids, `git rev-parse <tag>` and `git rev-parse '<tag>^{commit}'`, are added to the portal's list of reviewed
   versions (`APP_CI_WORKFLOW_VERSIONS` in `lib/casfs/github-oidc.ts`) in a reviewed change to the portal, and that
   change is deployed to every environment that accepts CI releases. A new major tag is also added to the portal's
   lists of accepted workflow versions (`APP_CI_WORKFLOW_REFS` for `release.yml`, `LIBRARY_CI_WORKFLOW_REFS` for
   `library-release.yml`) in the same change. One list of reviewed versions covers both workflows.
4. Only then is the tag pushed (`git push -f origin v1`). Pushed earlier, every run that uses it is refused until
   step 3 is deployed.
5. The ids the tag was on before stay in the portal's list until no run can still be using them, then they are
   removed.

Version tags in this repository are protected: only the maintainers of the Robutler organisation can create or
move them.
