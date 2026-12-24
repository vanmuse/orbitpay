#!/usr/bin/env node
/**
 * OrbitPay dogfooding run: an outsider wallet against the already-deployed
 * testnet contract (no deploy, no admin, no keys from the recorded run).
 *
 * Exercises the awkward paths a real subscriber would hit: zero/negative
 * amounts, double submits, odd memos, off-schedule charges, stranger calls,
 * cancel-then-retry, and a 1-stroop plan. Everything is testnet-only and uses
 * throwaway keypairs funded by friendbot.
 *
 *   node dogfood.js
 */
const fs = require("fs");
const path = require("path");
const {
  Address,
  Asset,
  BASE_FEE,
  Keypair,
  Memo,
  Networks,
  Operation,
  TransactionBuilder,
  nativeToScVal,
  rpc,
} = require("@stellar/stellar-sdk");
const { Client, KeypairSigner } = require("@stellar/stellar-sdk/contract");

const RPC_URL = "https://soroban-testnet.stellar.org";
const FRIENDBOT_URL = "https://friendbot.stellar.org";
const NETWORK = Networks.TESTNET;
const CONTRACT = process.env.ORBITPAY_CONTRACT || "CCNVQSZIPSUT63U37EPZ5TWOGBIBF2BQZD47YGXLOKZL56UPHVZQ5MEU";
const XLM = (n) => `${Number(n) / 1e7} XLM`;
const ERROR_NAMES = { 1: "BadParams", 2: "PlanExists", 3: "NoPlan", 4: "NotActive", 5: "TooEarly", 6: "MathOverflow", 7: "PeriodCapExceeded" };
const STATUS = { 0: "Active", 1: "Cancelled", 2: "Completed" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const srv = new rpc.Server(RPC_URL, { allowHttp: false });
const HORIZON_URL = "https://horizon-testnet.stellar.org";
/** Soroban RPC's getTransaction has no fee field; Horizon reports the fee actually charged. */
async function feeOf(hash) {
  const r = await fetch(`${HORIZON_URL}/transactions/${hash}`);
  if (!r.ok) throw new Error(`horizon fee lookup ${r.status} for ${hash}`);
  return BigInt((await r.json()).fee_charged || "0");
}

const findings = [];
const txs = [];
function note(topic, expected, got, verdict) {
  const shown = typeof got === "bigint" ? got.toString() : got;
  findings.push({ topic, expected, got: shown, verdict });
  console.log(`  [${verdict}] ${topic}\n      expected: ${expected}\n      got:      ${String(shown).replace(/\n/g, " ").slice(0, 400)}`);
}
const jsonSafe = (v) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));

/** A stranger's real, fully-signed attempt. Simulation may pass because it does not verify auth. */
async function attack(client, method, key, label, want) {
  let r;
  try {
    const res = await client[method](key);
    if (res.simulation && rpc.Api.isSimulationError(res.simulation)) {
      r = { stage: "refused at simulation", code: codeOf(res.simulation.error), error: String(res.simulation.error).split("\n")[0] };
    } else {
      const rec = await res.signAndSend();
      await sleep(1200);
      const send = rec.sendTransactionResponse || {};
      const got = rec.getTransactionResponse || {};
      r = {
        stage: "submitted",
        submit: send.status,
        errorResult: send.errorResult ? (typeof send.errorResult === "string" ? send.errorResult : JSON.stringify(send.errorResult)) : undefined,
        hash: send.hash,
        status: got.status,
        ledger: got.ledger,
      };
    }
  } catch (e) {
    r = { stage: "threw", error: briefError(e).replace(/\s+/g, " ").slice(0, 600) };
  }
  const text = JSON.stringify(r);
  const refused = (r.stage === "refused at simulation") || (r.stage === "submitted" && (r.submit === "ERROR" || r.status === "FAILED")) || r.stage === "threw";
  note(label, want, text, refused ? "pass" : "UNEXPECTED-PASS");
  return r;
}
function codeOf(error) {
  const m = /Error\(Contract, #(\d+)\)/.exec(error || "");
  return m ? `${ERROR_NAMES[m[1]] || "?"} (contract error #${m[1]})` : null;
}
function briefError(e) {
  return (e && (e.message || e)) + "";
}

async function fund(publicKey) {
  const res = await fetch(`${FRIENDBOT_URL}/?addr=${publicKey}`);
  if (!res.ok) throw new Error(`friendbot ${res.status} for ${publicKey}`);
  return res.json();
}

async function submit(tx, label) {
  let sent;
  try {
    sent = await srv.sendTransaction(tx);
  } catch (e) {
    const msg = briefError(e);
    const rec = { label, submit: "THREW", error: msg };
    txs.push(rec);
    console.log(`  ✘ ${label}: send threw: ${msg.replace(/\n/g, " ").slice(0, 240)}`);
    return rec;
  }
  const rec = { label, hash: sent.hash, submit: sent.status };
  if (sent.status === "ERROR") {
    rec.errorResult = typeof sent.errorResult === "string" ? sent.errorResult : JSON.stringify(sent.errorResult);
    console.log(`  ✘ ${label}: ${rec.errorResult}`);
    txs.push(rec);
    return rec;
  }
  const deadline = Date.now() + 60_000;
  let res = await srv.getTransaction(sent.hash);
  while (res.status === "NOT_FOUND" && Date.now() < deadline) {
    await sleep(1000);
    res = await srv.getTransaction(sent.hash);
  }
  rec.status = res.status;
  rec.ledger = res.ledger;
  txs.push(rec);
  console.log(`  ✔ ${label}: ${sent.hash} (ledger ${res.ledger}, ${res.status})`);
  return rec;
}

/** A client bound to one keypair, so each side signs with its own key. */
async function clientFor(kp) {
  return Client.from({
    contractId: CONTRACT,
    networkPassphrase: NETWORK,
    rpcUrl: RPC_URL,
    publicKey: kp.publicKey(),
    signTransaction: new KeypairSigner(kp, NETWORK),
    signAuthEntry: new KeypairSigner(kp, NETWORK),
  });
}

/** Raw builder: lets us attach a memo and re-submit the exact same envelope. */
async function invoke(kp, fn, args, memo) {
  const account = await srv.getAccount(kp.publicKey());
  const b = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: NETWORK });
  if (memo) b.addMemo(memo);
  const tx = b
    .addOperation(Operation.invokeContractFunction({ contract: CONTRACT, function: fn, args }))
    .setTimeout(120)
    .build();
  const prepared = await srv.prepareTransaction(tx);
  prepared.sign(kp);
  return prepared;
}

async function waitForLedger(n) {
  const deadline = Date.now() + 180_000;
  let latest = (await srv.getLatestLedger()).sequence;
  while (latest < n && Date.now() < deadline) {
    await sleep(2500);
    latest = (await srv.getLatestLedger()).sequence;
  }
  if (latest < n) throw new Error(`ledger ${n} not reached (at ${latest})`);
  return latest;
}

/** Run a simulated client call and classify the contract's answer. */
async function sim(client, method, key) {
  try {
    const res = await client[method](key);
    const s = res.simulation;
    if (s && rpc.Api.isSimulationError(s)) return { ok: false, error: s.error, code: codeOf(s.error) };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: briefError(e), code: codeOf(briefError(e)) };
  }
}

async function main() {
  console.log(`OrbitPay dogfooding on testnet · contract ${CONTRACT}\n`);

  const S = Keypair.random(); // fresh subscriber
  const M = Keypair.random(); // fresh merchant
  const X = Keypair.random(); // stranger who signs nothing of S/M
  await Promise.all([fund(S.publicKey()), fund(M.publicKey()), fund(X.publicKey())]);
  console.log(`subscriber ${S.publicKey()}\nmerchant   ${M.publicKey()}\nstranger   ${X.publicKey()}\n`);

  const read = await clientFor(S);
  const sub = read;
  const mer = await clientFor(M);
  const stranger = await clientFor(X);
  const key = { subscriber: S.publicKey(), merchant: M.publicKey() };

  // A. baseline reads from the live contract
  console.log("A. baseline reads");
  const tokenRes = await read.token();
  const dayRes = await read.day_ledgers();
  const xlmSac = Asset.native().contractId(NETWORK);
  note("token() pins the native XLM SAC", xlmSac, String(tokenRes.result), String(tokenRes.result) === xlmSac ? "pass" : "fail");
  note("day_ledgers() = 17280", 17280, Number(dayRes.result), Number(dayRes.result) === 17280 ? "pass" : "fail");
  const plan0 = await read.plan(key);
  note("plan() for an unknown pair", "empty (None)", JSON.stringify(plan0.result ?? null), plan0.result == null ? "pass" : "fail");
  const esc0 = await read.escrow(key);
  note("escrow() for an unknown pair", 0, esc0.result, Number(esc0.result) === 0 ? "pass" : "fail");

  // B. bad params, simulation only (no fee, no state change)
  console.log("\nB. bad parameters get refused on-chain by the contract");
  const bad = [
    ["zero amount", { subscriber: key.subscriber, merchant: key.merchant, amount: 0n, period_ledgers: 8, periods: 2 }, "BadParams"],
    ["negative amount", { subscriber: key.subscriber, merchant: key.merchant, amount: -100n, period_ledgers: 8, periods: 2 }, "BadParams"],
    ["zero period_ledgers", { subscriber: key.subscriber, merchant: key.merchant, amount: 200000n, period_ledgers: 0, periods: 2 }, "BadParams"],
    ["zero periods", { subscriber: key.subscriber, merchant: key.merchant, amount: 200000n, period_ledgers: 8, periods: 0 }, "BadParams"],
    ["periods over MAX_PERIODS (1000)", { subscriber: key.subscriber, merchant: key.merchant, amount: 200000n, period_ledgers: 8, periods: 1001 }, "PeriodCapExceeded"],
    ["amount * periods over i128", { subscriber: key.subscriber, merchant: key.merchant, amount: 2n ** 127n - 1n, period_ledgers: 8, periods: 2 }, "MathOverflow"],
  ];
  for (const [name, args, want] of bad) {
    const r = await sim(sub, "subscribe", args);
    note(`subscribe with ${name}`, `${want} refused`, r.code || r.error, !r.ok && (r.code || "").startsWith(want) ? "pass" : (r.ok ? "UNEXPECTED-PASS" : "unexpected-error"));
  }

  // C. real subscribe with a weird (non-ASCII) memo on purpose
  console.log("\nC. outsider subscriber opens a plan on the live contract");
  const AMOUNT = 300_000n; // 0.03 XLM per period
  const PERIOD_LEDGERS = 8;
  const PERIODS = 3;
  const subArgs = [
    new Address(key.subscriber).toScVal(),
    new Address(key.merchant).toScVal(),
    nativeToScVal(AMOUNT, { type: "i128" }),
    nativeToScVal(PERIOD_LEDGERS, { type: "u32" }),
    nativeToScVal(PERIODS, { type: "u32" }),
  ];
  // A real user may try to tag a payment with a memo. Stellar core forbids memos on Soroban txs.
  let memoOnInvoke = null;
  try { await invoke(S, "subscribe", subArgs, Memo.text("kopi ☕ #1")); } catch (e) { memoOnInvoke = briefError(e); }
  note("attach a valid non-ASCII memo (\"kopi ☕ #1\") to a Soroban call", "refused by Stellar core rule: Soroban transactions cannot have a memo", memoOnInvoke, memoOnInvoke && /memo/i.test(memoOnInvoke) ? "pass" : "fail");
  const balBeforeStroops = await nativeBalance(S.publicKey());
  const subTx = await invoke(S, "subscribe", subArgs);
  const subRec = await submit(subTx, "subscribe (fresh wallet)");
  await sleep(1500);
  let plan = (await read.plan(key)).result;
  console.log(`  plan: amount ${xlm(plan.amount)}, ${plan.period_ledgers} ledgers/period, remaining ${plan.remaining}, next_ledger ${plan.next_ledger}, status ${STATUS[plan.status]}`);
  const escrowAfterSub = (await read.escrow(key)).result;
  note("escrow after subscribe = amount * periods", Number(AMOUNT * BigInt(PERIODS)), escrowAfterSub, Number(escrowAfterSub) === Number(AMOUNT * BigInt(PERIODS)) ? "pass" : "fail");
  const balAfterSubStroops = await nativeBalance(S.publicKey());
  const subFee = await feeOf(subRec.hash);
  const subPaid = BigInt(balBeforeStroops) - BigInt(balAfterSubStroops) - subFee;
  note("subscriber paid amount*periods out of its own fresh wallet (net of fee)", Number(AMOUNT * BigInt(PERIODS)), `escrowed ${subPaid} stroops + fee ${subFee} = ${BigInt(balBeforeStroops) - BigInt(balAfterSubStroops)}`, Number(subPaid) === Number(AMOUNT * BigInt(PERIODS)) ? "pass" : "info");

  // C2. exact same signed envelope submitted twice (double click / retry)
  console.log("\nC2. double submit: the exact same signed subscribe envelope sent a second time");
  const dup = await submit(subTx, "resubmit subscribe envelope");
  const dupEscrow = await read.escrow(key);
  const dupPlan = (await read.plan(key)).result;
  note("resubmitting the exact signed subscribe envelope", "harmless: network dedupes, same hash, plan and escrow count once", `RPC send status ${dup.submit}; tx status ${dup.status}; escrow ${dupEscrow.result} stroops; remaining ${dupPlan.remaining}`, dup.submit === "ERROR" || dup.submit === "THREW" || (dup.submit === "TRY_AGAIN_LATER" && dup.status === "SUCCESS" && Number(dupEscrow.result) === Number(AMOUNT * BigInt(PERIODS))) ? "pass" : "UNEXPECTED");

  // C3. subscribe again as a fresh call (double click, new sequence)
  console.log("\nC3. double submit: subscribe clicked again as a new transaction");
  const again = await sim(sub, "subscribe", { subscriber: key.subscriber, merchant: key.merchant, amount: AMOUNT, period_ledgers: PERIOD_LEDGERS, periods: PERIODS });
  note("second subscribe for the same pair", "PlanExists (#2), simulation refused", again.code || again.error, !again.ok && (again.code || "").startsWith("PlanExists") ? "pass" : (again.ok ? "UNEXPECTED-PASS" : "unexpected-error"));

  // E. charging before the period elapses
  console.log("\nE. merchant charges before the period has elapsed");
  const early = await sim(mer, "pull", key);
  note("pull before next_ledger", "TooEarly (#5) refused by the contract", early.code || early.error, !early.ok && (early.code || "").startsWith("TooEarly") ? "pass" : (early.ok ? "UNEXPECTED-PASS" : "unexpected-error"));

  // F. too-long memo is rejected by the SDK before it ever reaches the network
  console.log("\nF. memo edge cases");
  let longMemoErr = null;
  try { Memo.text("x".repeat(29)); } catch (e) { longMemoErr = briefError(e); }
  note("text memo over 28 bytes", "rejected client-side", longMemoErr, longMemoErr ? "pass" : "fail");
  let emoji28Err = null, emoji28Ok = false;
  try { Memo.text("🔥".repeat(7)); emoji28Ok = true; } catch (e) { emoji28Err = briefError(e); }
  note("7 emoji = exactly 28 UTF-8 bytes", "accepted (28-byte limit counts bytes, not characters)", emoji28Ok ? "accepted" : emoji28Err, emoji28Ok ? "pass" : "fail");
  const emojiOver = (() => { try { Memo.text("🔥".repeat(8)); return "accepted"; } catch (e) { return briefError(e); } })();
  note("8 emoji = 32 bytes", "rejected (over 28 bytes)", emojiOver, /accepted/.test(emojiOver) ? "fail" : "pass");

  // D/G. stranger attacks once the period has actually elapsed (the moment the charge would be valid)
  console.log("\nD. stranger wallet tries to charge / cancel the plan now that the period has elapsed");
  await waitForLedger(plan.next_ledger);
  const atkPull = await attack(stranger, "pull", key, "stranger calls pull(plan) with its own signature", "refused: merchant auth required");
  const atkCancel = await attack(stranger, "cancel", key, "stranger calls cancel(plan) with its own signature", "refused: subscriber auth required");
  await sleep(1200);
  plan = (await read.plan(key)).result;
  note("plan untouched after the stranger's attempts", "Active, remaining 3, next_ledger unchanged, escrow 0.09 XLM", `status ${STATUS[plan.status]}, remaining ${plan.remaining}, next_ledger ${plan.next_ledger}, escrow ${(await read.escrow(key)).result}`, plan.status === 0 && plan.remaining === 3 && Number((await read.escrow(key)).result) === 900000 ? "pass" : "UNEXPECTED");

  // G. merchant charges once the period has elapsed
  console.log("\nG. merchant charges period 1");
  const pullArgs = [new Address(key.subscriber).toScVal(), new Address(key.merchant).toScVal()];
  const pull1 = await invoke(M, "pull", pullArgs);
  const p1 = await submit(pull1, "pull #1");
  await sleep(1200);
  plan = (await read.plan(key)).result;
  console.log(`  plan: pulled ${xlm(plan.pulled)}, remaining ${plan.remaining}, next_ledger ${plan.next_ledger}, status ${STATUS[plan.status]}`);
  note("pull advances the plan", "remaining 2, pulled = amount, next_ledger = pull ledger + period", `remaining ${plan.remaining}, next_ledger ${plan.next_ledger} (pull ledger ${p1.ledger})`, plan.remaining === 2 && Number(plan.pulled) === Number(AMOUNT) ? "pass" : "fail");

  console.log("\nH. double submit: merchant taps pull again immediately");
  const early2 = await sim(mer, "pull", key);
  note("second pull straight after a successful pull", "TooEarly (#5)", early2.code || early2.error, !early2.ok && (early2.code || "").startsWith("TooEarly") ? "pass" : (early2.ok ? "UNEXPECTED-PASS" : "unexpected-error"));
  note("next_ledger is anchored to the pull that succeeded, not to subscribe", `later of subscribe+${PERIOD_LEDGERS} and pull#1+${PERIOD_LEDGERS}`, `next_ledger ${plan.next_ledger}; pull#1 at ${p1.ledger}`, plan.next_ledger === p1.ledger + PERIOD_LEDGERS ? "pass" : "check");

  await waitForLedger(plan.next_ledger);
  console.log("\nI. second period charge");
  const pull2 = await invoke(M, "pull", pullArgs);
  const p2 = await submit(pull2, "pull #2");
  await sleep(1200);
  plan = (await read.plan(key)).result;
  note("second pull", "remaining 1, pulled = 2*amount", `remaining ${plan.remaining}, pulled ${xlm(plan.pulled)}`, plan.remaining === 1 && Number(plan.pulled) === 2 * Number(AMOUNT) ? "pass" : "fail");

  // J. cancel and try to get paid after cancelling
  console.log("\nJ. subscriber cancels; the remaining period comes back");
  const balBeforeCancel = await nativeBalance(S.publicKey());
  const cancelTx = await invoke(S, "cancel", pullArgs);
  const cRec = await submit(cancelTx, "cancel");
  await sleep(1500);
  plan = (await read.plan(key)).result;
  const escAfterCancel = (await read.escrow(key)).result;
  const balAfterCancel = await nativeBalance(S.publicKey());
  console.log(`  plan: status ${STATUS[plan.status]}, remaining ${plan.remaining}, escrow ${xlm(escAfterCancel)}, subscriber balance delta ${balAfterCancel - balBeforeCancel} stroops`);
  const cancelFee = await feeOf(cRec.hash);
  const refunded = BigInt(balAfterCancel) - BigInt(balBeforeCancel) + cancelFee;
  note("cancel refunds exactly the unpaid periods (net balance + fee)", Number(AMOUNT), `net ${BigInt(balAfterCancel) - BigInt(balBeforeCancel)} + fee ${cancelFee} = ${refunded}`, Number(refunded) === Number(AMOUNT) ? "pass" : "fail");
  note("escrow is 0 after cancel", 0, escAfterCancel, Number(escAfterCancel) === 0 ? "pass" : "fail");
  const afterCancelPull = await sim(mer, "pull", key);
  note("merchant pulls after cancel", "NotActive (#4)", afterCancelPull.code || afterCancelPull.error, !afterCancelPull.ok && (afterCancelPull.code || "").startsWith("NotActive") ? "pass" : (afterCancelPull.ok ? "UNEXPECTED-PASS" : "unexpected-error"));
  const afterCancelCancel = await sim(sub, "cancel", key);
  note("subscriber cancels twice", "NotActive (#4), no second refund", afterCancelCancel.code || afterCancelCancel.error, !afterCancelCancel.ok && (afterCancelCancel.code || "").startsWith("NotActive") ? "pass" : (afterCancelCancel.ok ? "UNEXPECTED-PASS" : "unexpected-error"));

  console.log("\nK. can the same pair open a new plan after cancelling?");
  const resub = await sim(sub, "subscribe", { subscriber: key.subscriber, merchant: key.merchant, amount: AMOUNT, period_ledgers: PERIOD_LEDGERS, periods: PERIODS });
  note("subscribe again on the same (subscriber, merchant) pair after cancel", "unknown until tested; README says one plan per pair", resub.code || resub.error || "ACCEPTED", resub.ok ? "SURPRISE-ACCEPTED" : (resub.code || "").startsWith("PlanExists") ? "pass" : "unexpected-error");
  const planAfter = (await read.plan(key)).result;
  note("what plan() shows after cancel", "the cancelled plan stays in storage", `status ${STATUS[planAfter.status]}, remaining ${planAfter.remaining}`, "info");

  // L. dust plan: 1 stroop per period, 1 period, different pair
  console.log("\nL. a 1-stroop plan on a different pair (completion path)");
  const S2 = Keypair.random(); const M2 = Keypair.random();
  await Promise.all([fund(S2.publicKey()), fund(M2.publicKey())]);
  const read2 = await clientFor(S2); const mer2 = await clientFor(M2);
  const key2 = { subscriber: S2.publicKey(), merchant: M2.publicKey() };
  const dustArgs = [new Address(key2.subscriber).toScVal(), new Address(key2.merchant).toScVal(), nativeToScVal(1n, { type: "i128" }), nativeToScVal(4, { type: "u32" }), nativeToScVal(1, { type: "u32" })];
  try {
    const dustTx = await invoke(S2, "subscribe", dustArgs);
    const dRec = await submit(dustTx, "subscribe 1 stroop x 1 period");
    let plan2 = (await read2.plan(key2)).result;
    console.log(`  dust plan: amount ${plan2.amount} stroop, next_ledger ${plan2.next_ledger}, remaining ${plan2.remaining}`);
    await waitForLedger(plan2.next_ledger);
    const dPullTx = await invoke(M2, "pull", [new Address(key2.subscriber).toScVal(), new Address(key2.merchant).toScVal()]);
    const dPull = await submit(dPullTx, "pull the 1 stroop period");
    await sleep(1200);
    plan2 = (await read2.plan(key2)).result;
    note("pulling the only period completes the plan", "Status Completed, remaining 0, escrow 0", `status ${STATUS[plan2.status]}, remaining ${plan2.remaining}, escrow ${(await read2.escrow(key2)).result}`, plan2.status === 2 && plan2.remaining === 0 ? "pass" : "fail");
    const afterDone = await sim(mer2, "pull", key2);
    note("pull after the plan is completed", "NotActive (#4)", afterDone.code || afterDone.error, !afterDone.ok && (afterDone.code || "").startsWith("NotActive") ? "pass" : (afterDone.ok ? "UNEXPECTED-PASS" : "unexpected-error"));
  } catch (e) {
    note("1-stroop dust plan", "runs to completion", briefError(e), "fail");
  }

  // M. verify every recorded tx from the network again
  console.log("\nM. re-read every recorded transaction from the network");
  for (const t of txs) {
    if (!t.hash) continue;
    const got = await srv.getTransaction(t.hash);
    t.verifiedStatus = got.status;
    console.log(`  ${String(t.label).padEnd(44)} ${t.hash} → ${got.status} (ledger ${got.ledger})`);
  }

  const out = path.join(__dirname, "..", "deployments", "dogfood-testnet.json");
  fs.writeFileSync(out, JSON.stringify(jsonSafe({
    network: "testnet", ranAt: new Date().toISOString(), contractId: CONTRACT,
    wallets: { subscriber: S.publicKey(), merchant: M.publicKey(), stranger: X.publicKey() },
    plan: { amountStroops: AMOUNT.toString(), periods: PERIODS, periodLedgers: PERIOD_LEDGERS },
    transactions: txs, findings,
  }), null, 2) + "\n");
  const counts = {};
  for (const f of findings) counts[f.verdict] = (counts[f.verdict] || 0) + 1;
  console.log("\nverdicts:", JSON.stringify(counts));
  console.log("record:", path.relative(process.cwd(), out));
}

async function nativeBalance(pk) {
  const res = await fetch(`${HORIZON_URL}/accounts/${pk}`);
  const acc = await res.json();
  const b = acc.balances.find((x) => x.asset_type === "native");
  // RPC account balances: string like "9999.9999800"
  const [w, f = ""] = String(b.balance).split(".");
  return BigInt(w) * 10_000_000n + BigInt((f + "0000000").slice(0, 7));
}
function xlm(stroops) { return `${Number(stroops) / 1e7} XLM`; }

main().catch((e) => { console.error("\nFAILED:", e && e.stack || e); process.exit(1); });
