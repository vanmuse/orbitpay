# OrbitPay

**Prepaid recurring payments on Stellar, enforced by a Soroban smart contract.**

OrbitPay lets a subscriber prepay for N billing periods into a contract and lets the merchant
charge exactly one period at a time, on a schedule that neither side can bend. The subscriber
keeps the escape hatch: cancel and the unpaid periods come straight back.

Built for **Stellar Hacks: Full Orbit** (Stellar Development Foundation, Dec 2026).

---

## The problem

Recurring billing is the plumbing of the subscription economy, and on-chain it is still broken.
A subscriber usually has to choose between two bad options:

1. **Approve an unlimited token allowance.** The merchant (or whoever holds that key) can drain the
   wallet at any moment, for any amount, forever.
2. **Pay one period at a time, by hand.** Which is not a subscription, it is a chore.

There is no way today to say *"you may charge me 5 XLM every 30 days, and only that"* on Stellar.
OrbitPay is that way, and nothing more.

## What OrbitPay does

A **plan** is a pair (subscriber, merchant) with an amount, a period length in ledgers, and a number
of periods. Creating one moves `amount * periods` into the contract, where it is visible to everyone
and controlled by nobody:

| Step | Who signs | What happens |
| --- | --- | --- |
| `subscribe` | subscriber | Prepay `amount * periods`; the contract escrows it |
| `pull` | merchant | Charge **one** period, and only after the period has actually elapsed |
| `cancel` | subscriber | Stop the plan; every unpaid period is refunded immediately |

Three guarantees fall out of that design, and each of them is a test in this repo:

- **Merchant: exactly one period per call.** No partial charges, no two periods in one pull, no
  arithmetic games. Overflow-checked throughout.
- **Subscriber: the schedule is a wall, not a suggestion.** `pull` before the period elapses is
  rejected on-chain, not by a client-side check.
- **Refunds are not discretionary.** `cancel` returns the unpaid periods in the same transaction;
  no request, no approval, no waiting.

## Why Stellar

- **Ledger sequence is the clock.** Soroban contracts read `ledger().sequence()` and nothing else,
  so the schedule cannot be spoofed or made dependent on an off-chain oracle. The contract exposes
  `day_ledgers() = 17,280` (at 5s close time) so amounts can be expressed in human time.
- **Cheap enough to be boring.** A pull is a normal Soroban call: a handful of cents of fee, settled
  in ~5 seconds. Recurring billing only works if the charge is cheaper than the payment.
- **Stellar Asset Contracts.** OrbitPay settles in any SAC, which means XLM today and any issuer's
  stablecoin tomorrow. Our demo plans settle in the native XLM SAC.

## Live on Stellar testnet

Contract id: `CCNVQSZIPSUT63U37EPZ5TWOGBIBF2BQZD47YGXLOKZL56UPHVZQ5MEU` — recorded and re-verified **2026-12-23**.

| | |
| --- | --- |
| Contract id | [`CCNVQSZIPSUT63U37EPZ5TWOGBIBF2BQZD47YGXLOKZL56UPHVZQ5MEU`](https://stellar.expert/explorer/testnet/contract/CCNVQSZIPSUT63U37EPZ5TWOGBIBF2BQZD47YGXLOKZL56UPHVZQ5MEU) |
| Wasm | 22,218 bytes, sha256 `448ca76d1d14f01cc46076de61d48c206284b26411721fe1bb6943a973c4ac5a` |
| Settling asset | native XLM SAC `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` |
| Plan | 0.1 XLM per period, 3 periods, 8 ledgers per period (~40s) |
| Unit tests | `6 passed; 0 failed` |

| Step | Transaction hash | Ledger | Result |
| --- | --- | --- | --- |
| upload wasm | `f33d83528472afb21aa40b0c2aeac094212beb19a6036cdd90078055f9b7c627` | 6395785 | SUCCESS |
| deploy | `74233e98a50735988340aa59c7ece42ff34426b73e025034e7de6a83f8494fac` | 6395786 | SUCCESS |
| subscribe | `de75c0f38ac959754ef0d1f18c87752d3ea84f831b48aaa9ff7889295d8dca9a` | 6395787 | SUCCESS |
| pull 1 | `3163957b4bb5cf25fc086b20aa92f3634f5c55951e0451579a3678f73f3253d6` | 6395796 | SUCCESS |
| pull 2 | `815de520391183b24791bc07d83a6c05b43917b38d8245878c5e85c08ce93a4b` | 6395805 | SUCCESS |
| cancel | `c0bd4528dfb8bb7a01ac69fa3adfb5049d984664522742b2584de6379c449045` | 6395806 | SUCCESS |

In that run a charge attempted before the period had elapsed was refused **on-chain** with
`TooEarly` (contract error #5) and the escrow was left untouched — that is `pull` enforcing the
schedule, not a client-side guard. The demo re-reads all six hashes from the network at the end
of the run (step 8), and the record was independently re-checked against Horizon.

The exact wasm that was deployed is committed at [`contracts/orbitpay/orbitpay.wasm`](contracts/orbitpay/orbitpay.wasm); its sha256 matches the record above. The full on-chain record (contract id, wasm hash and every transaction hash of the recorded run)
lives in [`deployments/testnet.json`](deployments/testnet.json), and can be replayed step by step
with `demo/demo.js`. The transcript of that run is in
[`docs/demo-output.txt`](docs/demo-output.txt).

## Dogfooding the live contract from a fresh wallet

On 2026-12-24, throwaway wallets that had nothing to do with the deployer ran the app the way a
stranger would, against the same deployed contract (`demo/dogfood.js`, testnet only, funded by
friendbot):

| What the user does | What happened | Evidence |
| --- | --- | --- |
| `subscribe` 0.03 XLM × 3 periods | 0.09 XLM escrowed, `remaining` 3 | `22295efe…d4267aa` (ledger 6411588) |
| taps subscribe again (same signed envelope resent) | RPC answers `TRY_AGAIN_LATER`; same hash, plan and escrow counted once | `22295efe…` only |
| taps subscribe again (new transaction, same pair) | refused: `PlanExists` (#2) | simulation |
| merchant charges before the period elapses | refused: `TooEarly` (#5) | simulation |
| waits one period, then `pull` | 0.03 XLM paid, `remaining` 2 | `cff92f61…cbca379b` (ledger 6411597) |
| taps `pull` again straight away | refused: `TooEarly` (#5) | simulation |
| waits one period, then `pull` again | 0.06 XLM paid in total, `remaining` 1 | `66979755…2bb42eda` (ledger 6411606) |
| a stranger wallet calls `pull` / `cancel` once the period has elapsed | refused before signing: needs the merchant's / subscriber's signature | client check |
| subscriber `cancel` | the one unpaid period (0.03 XLM) refunded in the same tx, escrow 0 | `00d7e640…5f7c995a25` (ledger 6411607) |
| `pull` or `cancel` after cancel | refused: `NotActive` (#4) | simulation |
| zero or negative amount, 0 periods, 0 period ledgers, 1001 periods, `amount * periods` over i128 | refused: `BadParams` (#1), `PeriodCapExceeded` (#7), `MathOverflow` (#6) | simulation |
| a 1-stroop plan with 1 period | opens, pays out on its only `pull`, completes | `5042a04b…` → `edc18f9b…` |

34 checks in that pass: 33 pass, 1 informational (a cancelled plan is still readable, with
`status` Cancelled), 0 unexpected. All seven transactions were re-read from the network at the
end of the run and independently confirmed on Horizon (SUCCESS, no memo, fees 59,078 stroops to
subscribe, 9,003 per pull, 8,961 to cancel; the cancel's net balance delta 291,039 + fee 8,961 =
the 300,000-stroop refund). Full transcript:
[`docs/dogfood-output.txt`](docs/dogfood-output.txt); wallets, checks and every hash:
[`deployments/dogfood-testnet.json`](deployments/dogfood-testnet.json); what it means for the
product: [`docs/dogfood-notes.md`](docs/dogfood-notes.md).

The pass surfaced three things worth knowing before using this for real: a cancelled pair cannot
open a new plan, a Soroban transaction cannot carry a memo, and the schedule re-anchors on every
successful pull. All three are written down under [Known limits and rough edges](#known-limits-and-rough-edges).

## Contract interface

`contracts/orbitpay/src/lib.rs`

| Function | Auth | Input | Output |
| --- | --- | --- | --- |
| `__constructor` | deployer | `token: Address` | pins the SAC the instance settles in |
| `subscribe` | subscriber | `subscriber, merchant, amount: i128, period_ledgers: u32, periods: u32` | creates the plan and escrows `amount * periods` |
| `pull` | merchant | `subscriber, merchant` | charges one period, advances `next_ledger`, emits `Pulled` |
| `cancel` | subscriber | `subscriber, merchant` | refunds the unpaid periods, emits `Cancelled` |
| `plan` | none | `subscriber, merchant` | `Option<Plan>` |
| `escrow` | none | `subscriber, merchant` | `i128` still held for the plan |
| `token` | none | | the SAC address |
| `day_ledgers` | none | | 17,280 (ledgers per day) |

State, errors and events are all deliberately small:

```rust
enum Status { Active, Cancelled, Completed }
enum Error  { BadParams=1, PlanExists=2, NoPlan=3, NotActive=4, TooEarly=5,
              MathOverflow=6, PeriodCapExceeded=7 }
```

`Plan` carries `subscriber, merchant, amount, period_ledgers, next_ledger, remaining, pulled, status`.
One plan per (subscriber, merchant) pair, keyed in persistent storage with an extended TTL.

## Repository layout

```
contracts/orbitpay/     the Soroban contract
  src/lib.rs            plan lifecycle, schedule enforcement, refunds, events
  src/test.rs           unit tests (funded accounts, full + partial + negative paths)
demo/                   end-to-end demos on testnet (JS SDK, no CLI needed)
  demo.js               deploy → subscribe → pull → cancel, then re-read everything
  dogfood.js            fresh-wallet pass against the already-deployed contract
deployments/            on-chain records: testnet.json (demo run), dogfood-testnet.json (dogfood run)
docs/                   transcripts (demo-output.txt, dogfood-output.txt) and dogfood-notes.md
```

## Build, test, run

Prerequisites: Rust with the `wasm32v1-none` target (verified here on 1.100.1), Node 20+ (verified on v24.22.1).

```bash
# 1. build the contract (stellar-cli does the required spec shaking)
cargo install --locked stellar-cli
rustup target add wasm32v1-none
stellar contract build
#    without the CLI: STELLAR_CLI_VERSION=30.1.0 cargo build --release --target wasm32v1-none -p orbitpay

# 2. unit tests: the schedule, the refunds and the error paths
cargo test -p orbitpay

# 3. end-to-end demo: deploys to testnet, runs a full plan, then re-reads every tx from the network
cd demo && npm install && node demo.js

# 4. optional dogfood pass: fresh wallets against the already-live contract (no deploy, ~4 min)
node dogfood.js
```

The demo needs no keys and no CLI: it generates three throwaway keypairs, funds them from
friendbot, installs the wasm, deploys an instance, opens a plan, proves a premature charge is
refused, charges two periods, cancels, and finally re-reads every transaction from the network so
the printed hashes are verified rather than merely claimed. It writes its record to
`deployments/testnet.json`.

`node dogfood.js` deploys nothing: it opens, charges, double-taps, cancels and completes plans on
the live testnet contract with fresh throwaway wallets, waits out real periods (8 ledgers each),
prints a pass/fail line per check and writes `deployments/dogfood-testnet.json` (overwriting the
recorded run).

Options: `node demo.js --amount 0.1 --periods 3 --period-ledgers 8`.

## Tests

`cargo test -p orbitpay` covers, with funded test accounts and a registered SAC — verified
2026-12-23, `6 passed; 0 failed`:

1. `escrow_holds_the_full_prepayment` — a plan escrows exactly `amount * periods`, and `plan()`/`escrow()` read it back
2. `merchant_pull_waits_for_the_period` — a pull one ledger early is refused (`TooEarly`), and the same call succeeds once the period has elapsed
3. `paying_out_every_period_completes_the_plan` — pulls advance `remaining`, `pulled` and `next_ledger`, and the final one completes the plan
4. `subscriber_cancels_and_gets_unpaid_periods_back` — cancel refunds only the unpaid periods, and a cancelled plan refuses further pulls
5. `bad_parameters_and_duplicate_plans_are_rejected` — zero amount / zero cadence / zero periods, and a second plan for the same pair (`PlanExists`)
6. `undeployed_plan_reads_are_safe` — `plan` and `escrow` answer safely before any plan exists

## Design notes

- **One plan per pair, on purpose.** It keeps keys simple, makes the escrow unambiguous, and stops
  the classic accidental double-subscribe from taking two payments. A cancelled or completed pair
  stays occupied — see Known limits.
- **No owner, no admin key, no upgrade switch.** The contract has no privileged address: it cannot
  move escrowed funds anywhere except per the schedule the subscriber set, or back to the subscriber.
- **Ledgers, not wall-clock.** Timestamps in Soroban are only as reliable as the network's
  consensus; the ledger sequence is consensus-native.
- **Overflow-checks on.** `amount * periods` and accumulated pulls are checked, so a plan cannot
  silently wrap.

## Known limits and rough edges

Found by the 2026-12-24 dogfood pass (`docs/dogfood-notes.md`) or by reading the contract; none of
these loses user funds.

- **A pair gets one plan, ever.** After `cancel` (verified) — and after completion (same check) —
  the plan record stays in storage, so `subscribe` for the same subscriber and merchant answers
  `PlanExists` (#2). A subscriber who cancelled cannot come back to the same merchant from the
  same wallet; another wallet or merchant address works. Allowing a new plan once the old one is
  Cancelled or Completed is queued in What is next; it needs a redeploy, so it is not in the live
  contract.
- **No memo on a Soroban transaction.** Stellar core refuses any Soroban transaction that carries
  a memo (`Soroban transactions cannot have a memo`), so a user cannot tag a payment with an
  invoice reference: the wallet/SDK refuses before it reaches the contract. References belong in
  contract events (queued in What is next).
- **The schedule re-anchors on every successful pull.** `next_ledger` is the ledger of the pull
  just applied plus `period_ledgers`, not a fixed calendar from `subscribe`. A late charge pushes
  the following periods later, and a merchant who skips a period cannot pull twice to catch up.
- **A stranger can see a contract error before an auth error.** Simulation does not verify
  signatures: before the period elapses a stranger's `pull` simulates to `TooEarly`. Once the call
  would otherwise succeed, the client stops with "Transaction requires signatures from
  <address>". The plan is untouched either way; signatures are checked at submission.
- **Direct transfers are not credited.** Only `subscribe` moves funds into escrow. XLM sent to the
  contract address outside the app is not tracked by any plan, and there is no sweep or admin key
  to recover it (by reading `lib.rs`; not exercised on the live contract).
- **`plan()` keeps returning a cancelled or completed plan** with `status` Cancelled/Completed,
  `remaining` 0 and escrow 0 — read `status` rather than only checking whether `plan()` returns
  something. (This is the one informational check of the dogfood pass.)

## What is next

- let a pair open a new plan once its previous plan is Cancelled or Completed (today it would get
  `PlanExists`)
- a subscriber-signed "top up" that extends an existing plan without closing it
- multiple simultaneous plans per pair, keyed by merchant and plan id
- optional merchant metadata (invoice reference) in the `Pulled` event for accounting
- a keeper-friendly `due_in(subscriber, merchant) -> u32` so merchants can batch due pulls
- non-XLM SAC demo (a testnet stablecoin issuer)

## License

MIT. See [LICENSE](LICENSE).
