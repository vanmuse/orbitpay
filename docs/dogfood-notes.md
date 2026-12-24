# Dogfooding notes — 2026-12-24

Fresh-wallet pass against the already-deployed testnet contract
`CCNVQSZIPSUT63U37EPZ5TWOGBIBF2BQZD47YGXLOKZL56UPHVZQ5MEU`. Testnet only; no real funds, no
mainnet, no deploy permissions and no key from the original run.

- Script: `demo/dogfood.js` (Node + `@stellar/stellar-sdk`, no CLI)
- Transcript: `docs/dogfood-output.txt`
- Machine-readable record (wallets, every hash, all 34 checks): `deployments/dogfood-testnet.json`
- Result: 34 checks — 33 pass, 1 informational, 0 unexpected

## Wallets and transactions

All keypairs were generated for this run and funded by friendbot.

| Role | Address |
| --- | --- |
| subscriber | `GCYPPOGQPSKWMNLSYK6QLWEMYXLCNF3WF7B6SIVYWHSNY2QSQLGY6Z4C` |
| merchant | `GAXSCFYRUBARH7SGL64HKZFYPPHTOZL5IWME4NCU2CXXLMGNN4DSNLQX` |
| stranger | `GBPYUNKNNL3ZOAAGKUR7E57T5Z5F5I74ZGSKVL6FCQ47TZ5SYJOLMNBR` |
| dust subscriber | `GDFTF67LTC3BJ2XCSNG23R7FAXKJKITXHQZAZKPO4DUVQVWEQI5VCW3Z` |
| dust merchant | `GCY3DL5ZC5UWZIN2SFD6CTPNVNGKY4LL4C7UWUJR6W7SDN3ERNGZFUN5` |

Main plan: 0.03 XLM (300,000 stroops) per period, 3 periods, 8 ledgers per period (0.09 XLM
escrowed). Dust plan: 1 stroop per period, 1 period.

| Step | Hash | Ledger | Fee (stroops) | Result |
| --- | --- | --- | --- | --- |
| subscribe | `22295efe60064458e5fd12e3527099b9f84092f78fc7aee047a22c126d4267aa` | 6411588 | 59,078 | SUCCESS |
| pull #1 | `cff92f613f669039410bff2476bb25bea0e054a6dbfbab664bf1ba62cbca379b` | 6411597 | 9,003 | SUCCESS |
| pull #2 | `669797554cc522674d429fa52d0f043ccb6755f750c828805bd39d802bb42eda` | 6411606 | 9,003 | SUCCESS |
| cancel | `00d7e6401ee20142b3ec8f303c64bde67fa8d0ff7a1b9f3587ac9c5f7c995a25` | 6411607 | 8,961 | SUCCESS |
| dust subscribe | `5042a04b647b8bc38319524539fbfbe05aec6bb9d443bbda46e7bf3bcf880954` | 6411609 | 59,078 | SUCCESS |
| dust pull (completes) | `edc18f9bf0c927d30c8a1e0cb5923eda81870bd25381f4b46326a8f3f7d3873a` | 6411614 | 9,003 | SUCCESS |

The script re-read all of these from Soroban RPC at the end of its run (`status SUCCESS`), and they
were checked independently on Horizon (`successful: true`, fees as above, `memo_type: none`).
The resent subscribe envelope has the same hash as the subscribe row and was applied once.

Fees are not fixed by OrbitPay; they are whatever Soroban resource fees the network charges
(about 0.009 XLM per pull, 0.059 XLM per subscribe, 0.009 XLM to cancel in this run). The
subscribe fee is paid on top of the escrow. The cancel row: the subscriber's balance rose by
291,039 stroops net, plus the 8,961 fee paid by the subscriber, which equals the 300,000-stroop
(unpaid period) refund exactly.

## Findings

| # | What was tried | What happened | Impact | Disposition |
| --- | --- | --- | --- | --- |
| F1 | tag a `subscribe` with a non-ASCII memo (`kopi ☕ #1`) | refused before signing: `Soroban transactions cannot have a memo` | a user cannot put an invoice reference or note on a payment at all; nothing breaks on-chain | not a bug; documented in Known limits; reference fields are queued in What is next |
| F2 | resend the exact signed subscribe envelope (double click / retry) | RPC answered `TRY_AGAIN_LATER`, the same hash kept its single SUCCESS, escrow 900,000 and `remaining` 3 | retries are safe; no double escrow | works as intended; UIs should treat `TRY_AGAIN_LATER` for the same signed envelope as "already submitted" and poll it |
| F3 | subscribe again for the same pair as a new transaction | simulation refused: `PlanExists` (#2) | accidental double tap cannot open two plans | pass |
| F4 | a stranger wallet calls `pull` / `cancel` once the period has elapsed | refused before signing: `Transaction requires signatures from <merchant / subscriber>` | funds and plan stay safe | pass |
| F4b | same stranger calls before the period elapsed | simulation error `TooEarly` (#5), no signature complaint | a stranger sees a schedule error, not an auth error, until the call would otherwise succeed | not a hole (core checks auth at submission); documented in Known limits |
| F5 | subscriber cancels with 1 of 3 periods left | 300,000 stroops refunded (net 291,039 + fee 8,961); plan Cancelled, remaining 0, escrow 0; pull / second cancel now `NotActive` (#4) | exact refund, no double cancel, no pull after cancel | pass |
| F6 | after cancel, subscribe again on the same (subscriber, merchant) pair | `PlanExists` (#2) — the cancelled plan stays in storage forever | **real MVP limitation**: a cancelled subscriber cannot come back to the same merchant from the same wallet; the README only said "one plan per pair, on purpose" and never said the pair is spent for good | README Known limits + What is next; contract unchanged (see below) |
| F7 | sequence of pulls across periods | `next_ledger` after pull #1 = 6411597 + 8 = 6411605; pull #2 (ledger 6411606) succeeds in that next period | the schedule re-anchors at each successful pull; a late charge pushes later periods later; a skipped period cannot be caught up | matches the interface (`pull` advances `next_ledger`); made explicit in Known limits |
| F8 | a 1-stroop, 1-period plan on a different pair | opens, pulls, goes Completed with escrow 0; further pull `NotActive` (#4) | minimum useful plan works; completion path exercised on the live contract | pass |
| F9 | bad parameters | zero amount, negative amount, 0 period_ledgers, 0 periods -> `BadParams` (#1); 1001 periods -> `PeriodCapExceeded` (#7); `amount * periods` over i128 -> `MathOverflow` (#6) | on-chain guards match the documented error enum | pass |
| F10 | `plan()` after cancel | still returns a record, with `status: Cancelled`, remaining 0 | readers must check `status`, not only existence | informational; noted in Known limits |
| F11 | reading fees from Soroban RPC `getTransaction` | the response has no fee field (Horizon `fee_charged` does) | tooling note only; the script reads the fee from Horizon | no contract change; script fixed |

## README / entry divergences

No factual claim in the README failed on the live contract. Three gaps were found and closed in
the README on 2026-12-24 (no contract change):

1. **Permanent pair occupancy (F6)** — said "one plan per pair, on purpose" without saying a
   cancelled or completed pair is occupied forever. Added to Known limits, Design notes and
   What is next.
2. **Memos are impossible on Soroban calls (F1)** — the README never claimed memo support, but a
   user would reasonably expect to attach one. Added to Known limits.
3. **Re-anchored schedule (F7)** and the stranger/auth error ordering (F4b) — implicit in the
   interface table, now spelled out in Known limits.

New in the repo: this file, `docs/dogfood-output.txt`, `demo/dogfood.js`,
`deployments/dogfood-testnet.json`, and a "Dogfooding the live contract from a fresh wallet"
section in the README.

## Why the contract was not changed

The deployed wasm is pinned by sha256
`448ca76d1d14f01cc46076de61d48c206284b26411721fe1bb6943a973c4ac5a` in the README and in the entry.
Editing `lib.rs` without rebuilding, redeploying and re-recording every hash would make the public
source disagree with the live wasm. The permanent-pair limit (F6) is a product limitation with a
documented workaround (another wallet or merchant address), not a loss of funds, so it is
recorded as a known limit and a next step rather than patched under deadline.

If a fix is wanted before submission it needs: a small `remove`/re-subscribe path in `lib.rs`,
`cargo test`, a wasm rebuild, a fresh deploy and a new recorded run (demo + dogfood) with new
contract id and hashes. That is a separate, larger decision.

## Not covered by this pass

Real wallet apps / browser extension flows, two charges racing in the same ledger, testnet resets
and TTL expiry over long idle periods, and non-XLM SACs.
