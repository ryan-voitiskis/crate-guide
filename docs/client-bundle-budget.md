# Client bundle budget

Crate Guide measures the emitted Cloudflare Pages browser assets after
`npm run build`. The gate follows Nuxt's semantic client manifest instead of
depending on content hashes, and it excludes source maps.

## 2026-12-21 baseline

The default workbench layout now owns cloud startup and its dialogs. Public
pages skip speculative downloads of the demo and workbench. On Node 26.15.0
the production entry dropped from 236,530 to 150,544 gzip bytes. Limits
include a 3% allowance, rounded up to the nearest byte.

| Boundary                              | Raw bytes | Gzip bytes |                   CI limit |
| ------------------------------------- | --------: | ---------: | -------------------------: |
| Initial client JavaScript             |   472,870 |    150,544 | 487,057 raw / 155,061 gzip |
| Largest ordinary lazy/shared chunk    |   125,064 |     36,276 |  128,816 raw / 37,365 gzip |
| Login JavaScript through network idle |         — |    249,381 |               256,863 gzip |

The login check runs in Chromium against the end-to-end build. It adds the
level-9 gzip sizes of distinct successful JavaScript paths under `/_nuxt/`,
including prefetches. This measures more than the production entry alone.
Login went from 153 scripts and 536,946 gzip bytes to 44 and 249,381.

For a local comparison, each navigation started on an idle login page in
a fresh browser context. Median time from click to the workbench shell
and two animation frames went from 149 to 145 ms for simulated sign-in and
185 to 189 ms for the demo over three runs each. These timings exclude
real network latency and serve only as a local reference.

## 2026-11-18 baseline

The workbench import, manual-record, track-edit, crate and add-to-crate
dialogs now load on first open (`useOpenedOnce`) instead of with every route or
page. That removed about a quarter of the initial closure. The baseline was
recaptured on Node 26.13.1 after the November dependency refresh:

| Boundary                           | Raw bytes | Gzip bytes |                   CI limit |
| ---------------------------------- | --------: | ---------: | -------------------------: |
| Initial client JavaScript          |   738,666 |    233,888 | 760,826 raw / 240,905 gzip |
| Largest ordinary lazy/shared chunk |   129,994 |     37,662 |  133,894 raw / 38,792 gzip |

Before this change the initial closure measured 982,112 raw / 310,198 gzip
bytes. Limits remain the measured value plus exactly 3%. The deferred dialogs
are listed in `expectedLazyModules`, so a regression that pulls them back into
the entry or prefetches them fails the gate.

## 2026-07-30 baseline

The baseline was recaptured after the July dependency refresh moved the current
Nuxt manifest into its virtual server chunk, expanded the initial
Nuxt/Supabase/auth runtime, and retained the explicit deferred boundaries for
resumable device-local enrichment reviews:

| Boundary                           | Raw bytes | Gzip bytes |                     CI limit |
| ---------------------------------- | --------: | ---------: | ---------------------------: |
| Initial client JavaScript          | 1,097,413 |    350,959 | 1,130,336 raw / 361,488 gzip |
| Largest ordinary lazy/shared chunk |   127,476 |     36,629 |    131,301 raw / 37,728 gzip |
| Local-audio Worker                 |     3,054 |      1,376 |          reported separately |
| Essentia WASM asset                | 2,505,810 |    783,188 |          reported separately |
| Initial CSS                        |   138,901 |     24,159 |          reported separately |

Each enforced limit is the measured value plus exactly 3%, rounded up to a
whole byte. The first gate records a stable boundary rather than claiming a
size reduction: Nuxt, Vue, Pinia, the current Supabase/auth SDK, form
validation, sortable behavior, and shared workbench code remain in the initial
closure. The largest ordinary chunk remains the enrichment route and is smaller
under the refreshed splitter. Optional work continues to load outside the
entry:

These measured allowances are engineering regression defaults, not
maintainer-selected or maintainer-accepted product limits.

- `utils/cloudWorkbenchRuntime.ts` and the Cloud repository adapter graph it
  owns form a semantic lazy boundary loaded only for Cloud workbench routes;
- the enrichment route is a semantic Nuxt lazy module;
- the track-enrichment draft format, privacy scanner, and schema constants form
  a shared manual chunk rather than being hoisted into the initial entry;
- `repositories/deviceDrafts/index.ts` loads only
  when the enrichment route initializes device-local draft recovery;
- `music-metadata` format parsers remain dynamic modules;
- the local-audio Worker and Essentia WASM remain separately emitted assets.

The configuration in `shared/config/clientBundleBudget.json` names the semantic
dynamic modules and optional asset prefixes. The check fails if a named
boundary disappears or moves into initial JavaScript, even when its generated
hash changes. The lower initial-entry baseline also fails closed if the draft
format boundary is accidentally hoisted back into the entry. The Nuxt manifest
hook disables speculative asset prefetch while preserving entry preloads.
NuxtLink can still prefetch individual destinations inside the workbench.

The checker resolves both the previous Cloudflare
`client.precomputed*.mjs` layout and Nuxt 4.5's
`chunks/virtual/precomputed.mjs` layout. In both forms it follows import edges
from the manifest's dependency preload graph; counting only the top-level
module table would materially undercount the initial closure.

The initial client plugin checks `window.location.pathname` before deciding
whether to load the Cloud workbench runtime. During initial hydration,
`useRoute()` can still expose Nuxt's placeholder `/` route, which would
otherwise fetch Cloud-only code on a signed-out public page. The browser proof
resolves generated asset names through the semantic manifest, then records
successful responses across `/login`, the default workbench, enrichment, and a
real local-audio Worker/WASM interaction. Desktop and mobile navigation also
disable NuxtLink smart prefetch for the heavy enrichment route while retaining
it for ordinary destinations, so the route, device-draft repository, Worker,
and WASM boundaries remain interaction-driven.

## Commands and interpretation

```bash
npm run build
npm run check:client-bundle-budget
npm run test:e2e -- client-bundle-laziness.e2e.test.ts
```

The report prints the initial closure, largest ordinary chunk, separately
classified Worker/WASM/CSS assets, and named lazy modules. A failure identifies
the raw or gzip dimension, actual bytes, and exact limit.

When an intentional dependency or architecture change exceeds a limit, first
inspect the production manifest and exercise the affected route or Worker in a
real browser. Update the measured baseline and allowance only in the same
reviewed change; do not make the threshold a round number or hide initial code
under a Worker/WASM pattern.
