# Test report: Campus Tickets v1.0.0

| | |
| --- | --- |
| Commit | `f27883b` (`chore(data): [DATA-14] version 1.0.0 in every manifest and image default`) |
| Run | 10 December 2026, 19:50–19:56 (+03:00), one uninterrupted run of the full local suite |
| Result | **All green.** 3,413 automated tests passed and 0 failed: 3,410 in the full suite plus the 3 Docker stack tests, run right after it. |
| Release notes | [`v1.0.0.md`](v1.0.0.md) |
| Tag | `v1.0.0` points at the next commit, which adds this report and the release notes. It changes only `docs/releases/` and `README.md`, and the full suite was run on it again before tagging. |

## Summary

| Suite | What runs | Tests | Result | Time |
| --- | --- | ---: | --- | ---: |
| Lint and format | ruff check, ruff format --check, ESLint over every app, package and test | n/a | clean | |
| Lock files | `uv lock --locked`, dependency cutoff (no locked file uploaded on or after 5 June 2026, `.npmrc before=2026-06-05`) | n/a | clean | |
| pytest | Python services, model, contracts; real `bitcoind` regtest nodes | 2,012 | 2,009 passed, 3 skipped | 3 min 14 s |
| vitest | React apps, shared UI kit, browser crypto, contract vectors (jsdom + axe) | 1,367 | 1,367 passed | |
| Build | `vite build` of all four apps | 4 apps | built | |
| Gate e2e | Playwright, Chromium: gate scanner + wallet + real API | 11 | 11 passed | 1 min 48 s |
| Visual | Playwright screenshot gallery of the UI kit, a11y probes | 23 | 23 passed | 16 s |
| Docker stack | `v1.0.0` images built, compose up (API + Oxigraph + bitcoind), `tests/data/test_stack.py` | 3 | 3 passed | 1.2 s |

The whole run took 6 min 44 s. The suite runs under `check-scaled.sh`, which scales
time limits to the machine's speed. This run measured speed ×1, so no time limit
was stretched.

## Environment

| | |
| --- | --- |
| OS | Ubuntu 22.04.5 LTS, 4 CPUs |
| Python / uv | 3.12.10 / 0.7.3 |
| Node / npm | 22.14.0 / 10.9.2 |
| Bitcoin Core | 29.0 (regtest) |
| Browsers | Chromium via Playwright 1.59.1 |
| Front end | React 19.1.0, Vite 6.4.3, Vitest 3.1.2 |

All dependency versions are pinned exactly. Every locked Python file and npm
package predates the 5 June 2026 cutoff.

## Per-module breakdown

### pytest (2,012 collected)

| Directory | Tests | Files | Covers |
| --- | ---: | ---: | --- |
| `contracts/tests` | 69 | 7 | gate message v1 vectors, OpenAPI and error format |
| `tests/api` | 653 | 33 | every HTTP route, auth roles, SHACL errors, idempotent mint, transfers and PSBTs, gate check-in, reports, chain status |
| `tests/chain` | 530 | 34 | scripts, BIP143 digests, BIP174 PSBT rules, low-S, timelocks, fees, signer, watcher and reorgs, localnet |
| `tests/data` | 295 | 22 | Oxigraph repositories, PROV-O history, nonce store, counts, setup script, release tooling |
| `tests/model` | 465 | 12 | JSON-LD, SHACL shapes and messages, IRIs, synthetic and load-test data |

About 120 of these tests start real Bitcoin Core 29.0 regtest nodes. They are in
the `*_regtest.py` files and `test_chain_bitcoind.py`, and cover minting,
co-signed moves, timelocked souvenir spends, reissue, fee pool splits,
confirmation tracking, the spend watcher and the four-node local network. None of
them were skipped.

The 3 skipped tests are `tests/data/test_stack.py`. They run only against a
running Docker compose stack (`CAMPUS_TICKETS_STACK=1`) and are reported
under [Docker stack](#docker-stack).

### vitest (1,367)

| Directory | Tests | Files | Covers |
| --- | ---: | ---: | --- |
| `tests/wallet` | 401 | 21 | keys and PIN sealing, gate signing, transfers, proof checks, proof file and QR, offline cache |
| `tests/panel` | 383 | 25 | event forms, mint, assignment and CSV, flagged resales, network card, block detail, Merkle tree, proof file check |
| `tests/gate` | 299 | 20 | camera and decoder, offline verification, entry log, two-node chain checks, chain split detection |
| `tests/model` | 233 | 13 | UI kit components, theme tokens, QR codes, Merkle, header and proof-bundle crypto, the CTP1 proof QR |
| `tests/chain` | 34 | 1 | bitcoinjs-lib compatibility with the Python chain package |
| `contracts/tests` | 17 | 1 | gate v1 vectors cross-checked with @noble/curves |

Component tests run axe on the rendered DOM. A repository test makes the four
apps use the shared UI components instead of hand-rolled buttons, tables, text
areas, checkboxes and selects.

### Gate end-to-end (11)

| Scenario | Time |
| --- | ---: |
| A valid ticket is let in once; a copy of its answer is refused | 15.7 s |
| A fresh answer for a ticket already inside is refused with its first entry time | 7.0 s |
| A valid ticket gets in and the gate fits the screen: Pixel 7, iPhone 13, Galaxy Tab S4 landscape | 3.5–3.6 s each |
| A gate cut off from the API lets the holder in from its list and syncs the entry later | 8.3 s |
| Two gates admit the same ticket offline: the earlier entry wins whichever syncs first | 14.7 s |
| A lost sync answer is retried and the entry is still counted once | 11.2 s |
| An answer shown after its QR expired is refused and the ticket stays unused | 27.7 s |
| The API refuses a repeated nonce, and a used ticket on a fresh nonce | 6.4 s |
| A check-in takes less than 2 s from camera frame to result | 3.4 s |

### Visual and accessibility (23)

UI kit screenshots are compared with the approved baselines on desktop and phone.
Probes check that keyboard focus rings are visible, controls are at least 44 px
tall (checkboxes 24 px), notices stay outlined in Windows high contrast, and
reduced motion stops transitions. axe finds no violations, colour contrast
included.

### Docker stack (3)

The API and bitcoind images were built from the release commit as
`campus-tickets/api:1.0.0` and `campus-tickets/bitcoind:1.0.0`. The compose
stack was started in an isolated project (`ct-release-check`) and all three
containers reported healthy. Then `CAMPUS_TICKETS_STACK=1 pytest -m stack
tests/data/test_stack.py` passed 3 of 3: the API creates and mints an event, a report query runs on the
Oxigraph server, and bitcoind is on regtest. The stack and its volumes were removed afterwards.

## Release checks

| Check | Result |
| --- | --- |
| `docker/release.py version` | 1.0.0: all 11 manifests agree |
| `docker/release.py check-tag v1.0.0` | passes, so the release workflow's verify job will accept the tag |
| `uv.lock` / `package-lock.json` | both at 1.0.0 for the workspace packages; `uv lock --locked` passes |

## Live checks on a real network

Beyond the automated suites, v1.0.0 was run end to end on the four-node local
regtest network: club, gate-north, gate-south and campus. The run was scripted and
recorded as the demo video (`campus-tickets-demo.mp4`, 3 min 42 s, run log
`run21.log`). It used the real API, the real apps and real nodes, with no speed-up
and no mocks. It passed through these steps:

1. The panel shows all four nodes in consensus and no side branches.
2. An event is created and minted. The panel opens the mint block, recomputes its
   Merkle root, re-hashes its header against the target and draws the Merkle tree
   with the mint's path.
3. The wallet is restored from its recovery words and a ticket is assigned to it.
4. On the device, the wallet proves the ticket's transaction into its block. It
   re-hashes the headers to the tip and gets the same answer from the second node.
5. The wallet saves the proof file, and the panel verifies that file on its own
   and against the club node.
6. The wallet shows the proof as a QR code. The same wallet scans it as a buyer,
   and the verdict is "bilet hâlâ bu çıktıda, harcanmamış".
7. The gate reports its two nodes on the same chain. It downloads the ticket list,
   admits the ticket and checks it on both of its nodes, with the headers
   re-hashed.
8. A replayed copy of the answer is refused, and the wallet shows the ticket as
   used.

During development, a real fork made with `invalidateblock`/`reconsiderblock`
was detected by the gate ("blok 150 sonrasında ayrıldı"). Once the fork healed,
the gate reported the nodes back on one chain ("aynı zincirde · blok 156").

## Not covered / known gaps

- **Signet:** automated and live runs use regtest. Signet is supported by
  configuration only; there was no live signet run for this release.
- **Browsers:** Playwright runs Chromium only, including Chromium phone and tablet
  emulation. Firefox and Safari were not tested.
- **Camera:** QR scanning is tested with fake camera frames. These are real QR
  images, but no physical camera was used.
- **GitHub CI:** this report covers the local run. The `v1.0.0` tag triggers the
  release workflow (CI, gate e2e, image build), but that run was not observed from
  this machine.
- **Bundle size:** the wallet's production bundle is 717 kB (240 kB gzipped). It is
  above Vite's 500 kB advisory because of bitcoinjs-lib and the crypto
  libraries. This is a warning, not a failure.
