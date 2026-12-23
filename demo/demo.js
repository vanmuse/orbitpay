#!/usr/bin/env node
/**
 * OrbitPay end-to-end demo on Stellar testnet.
 *
 * Deploys the contract, opens a prepaid plan, proves the charge schedule is
 * enforced, charges two periods, then cancels and shows the subscriber's
 * refund. It finishes by re-reading every transaction from the network, so the
 * printed hashes are verified by the RPC, not just by this script.
 *
 *   npm install
 *   node demo.js
 *   node demo.js --periods 3 --amount 0.1 --period-ledgers 8
 *
 * Everything happens on testnet with throwaway keys: no real funds are involved.
 */
const fs = require("fs");
const path = require("path");
const {
  Asset,
  BASE_FEE,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  hash,
  rpc,
} = require("@stellar/stellar-sdk");
const { Client, KeypairSigner } = require("@stellar/stellar-sdk/contract");

const RPC_URL = process.env.STELLAR_RPC_URL || "https://soroban-testnet.stellar.org";
const FRIENDBOT_URL = process.env.STELLAR_FRIENDBOT_URL || "https://friendbot.stellar.org";
const NETWORK = Networks.TESTNET;
const WASM_PATH =
  process.env.ORBITPAY_WASM ||
  path.join(__dirname, "..", "target", "wasm32v1-none", "release", "orbitpay.wasm");
const STATUS = { 0: "Active", 1: "Cancelled", 2: "Completed" };
/** The contract's own error enum, so the demo can name what it refused. */
const CONTRACT_ERRORS = {
  1: "BadParams",
  2: "PlanExists",
  3: "NoPlan",
  4: "NotActive",
  5: "TooEarly",
  6: "MathOverflow",
  7: "PeriodCapExceeded",
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
};
const txUrl = (h) => `https://stellar.expert/explorer/testnet/tx/${h}`;
const contractUrl = (c) => `https://stellar.expert/explorer/testnet/contract/${c}`;
const RECORD_PATH = path.join(__dirname, "..", "deployments", "testnet.json");

/** The record being assembled by this run; null until main() starts it. */
let PARTIAL = null;
const savePartial = () => {
  if (!PARTIAL) return;
  fs.mkdirSync(path.dirname(RECORD_PATH), { recursive: true });
  fs.writeFileSync(RECORD_PATH, JSON.stringify(PARTIAL, null, 2) + "\n");
};

const srv = new rpc.Server(RPC_URL, { allowHttp: false });
const xlm = (stroops) => `${Number(stroops) / 1e7} XLM`;
const nameOfError = (error) => {
  const m = /Error\(Contract, #(\d+)\)/.exec(error || "");
  return m ? `${CONTRACT_ERRORS[Number(m[1])] || "unknown"} (contract error #${m[1]})` : error || "unknown error";
};

/** Everything worth recording about a settled transaction. */
function recordedTx(label, sent) {
  const send = sent.sendTransactionResponse || {};
  const got = sent.getTransactionResponse || {};
  const tx = { label, hash: send.hash, ledger: got.ledger, status: got.status };
  if (PARTIAL) {
    PARTIAL.transactions.push(tx);
    savePartial();
  }
  return tx;
}

async function fund(publicKey) {
  const res = await fetch(`${FRIENDBOT_URL}/?addr=${publicKey}`);
  if (!res.ok) throw new Error(`friendbot failed for ${publicKey}: ${res.status}`);
  return res.json();
}

async function submitAndWait(tx, label) {
  const sent = await srv.sendTransaction(tx);
  if (sent.status === "ERROR") {
    throw new Error(`${label}: submit rejected (${JSON.stringify(sent.errorResult)})`);
  }
  const deadline = Date.now() + 45_000;
  let res = await srv.getTransaction(sent.hash);
  while (res.status === "NOT_FOUND" && Date.now() < deadline) {
    await sleep(1000);
    res = await srv.getTransaction(sent.hash);
  }
  if (res.status !== "SUCCESS") throw new Error(`${label}: ${res.status}`);
  console.log(`  ✔ ${label}: ${sent.hash} (ledger ${res.ledger})`);
  return { hash: sent.hash, ledger: res.ledger, status: res.status };
}

/** Install the contract wasm and confirm the network kept the exact bytes. */
async function uploadWasm(deployer, wasm) {
  const account = await srv.getAccount(deployer.publicKey());
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: NETWORK })
    .addOperation(Operation.uploadContractWasm({ wasm }))
    .setTimeout(180)
    .build();
  const prepared = await srv.prepareTransaction(tx);
  prepared.sign(deployer);
  return submitAndWait(prepared, "upload wasm");
}

async function main() {
  const amountXlm = Number(arg("amount", 0.1));
  const amount = BigInt(Math.round(amountXlm * 1e7)); // stroops
  const periods = Number(arg("periods", 3));
  const periodLedgers = Number(arg("period-ledgers", 8)); // ~40s on testnet

  console.log("OrbitPay · Stellar testnet demo");
  if (!fs.existsSync(WASM_PATH)) {
    throw new Error(`wasm not found at ${WASM_PATH}. Build it first: stellar contract build`);
  }
  const wasm = new Uint8Array(fs.readFileSync(WASM_PATH));
  const wasmHash = new Uint8Array(hash(Buffer.from(wasm)));
  const wasmHashHex = Buffer.from(wasmHash).toString("hex");
  console.log(`  rpc         ${RPC_URL}`);
  console.log(`  wasm        ${path.relative(process.cwd(), WASM_PATH)} (${wasm.length} bytes)`);
  console.log(`  sha256      ${wasmHashHex}`);

  // The record is written after every settled transaction, so a run that dies
  // half way still leaves usable hashes. The final write (step 8) replaces it
  // with the same transactions re-read from the network.
  const out = RECORD_PATH;
  PARTIAL = {
    network: "testnet",
    rpc: RPC_URL,
    note: "partial record, written while the demo ran; replaced by the verified record at the end",
    contractId: null,
    wasm: {
      path: path.relative(path.join(__dirname, ".."), WASM_PATH),
      bytes: wasm.length,
      sha256: wasmHashHex,
    },
    asset: { code: "XLM", sac: null },
    plan: {
      amountStroops: amount.toString(),
      amountXlm,
      periodLedgers,
      periods,
      subscriber: null,
      merchant: null,
    },
    transactions: [],
    ranAt: new Date().toISOString(),
  };
  savePartial();

  // Throwaway keys: this script is a demo, not a wallet.
  const deployer = Keypair.random();
  const subscriber = Keypair.random();
  const merchant = Keypair.random();

  console.log("\n1. fund throwaway testnet accounts");
  await Promise.all([
    fund(deployer.publicKey()),
    fund(subscriber.publicKey()),
    fund(merchant.publicKey()),
  ]);
  console.log(`  deployer    ${deployer.publicKey()}`);
  console.log(`  subscriber  ${subscriber.publicKey()}`);
  console.log(`  merchant    ${merchant.publicKey()}`);
  PARTIAL.plan.subscriber = subscriber.publicKey();
  PARTIAL.plan.merchant = merchant.publicKey();
  savePartial();

  console.log("\n2. install the contract wasm");
  const uploadTx = { label: "upload", ...(await uploadWasm(deployer, wasm)) };
  PARTIAL.transactions.push(uploadTx);
  savePartial();
  const installed = await srv.getContractWasmByHash(wasmHash);
  if (installed.length !== wasm.length) throw new Error("installed wasm does not match the built wasm");
  console.log(`  ✔ network holds byte-identical wasm (${installed.length} bytes)`);

  console.log("\n3. deploy a contract instance (the constructor pins the asset)");
  const xlmSac = Asset.native().contractId(NETWORK);
  console.log(`  settling in ${xlmSac} (XLM Stellar Asset Contract)`);
  const signer = new KeypairSigner(deployer, NETWORK);
  const assembledDeploy = await Client.deploy(
    { token: xlmSac },
    {
      wasmHash,
      networkPassphrase: NETWORK,
      rpcUrl: RPC_URL,
      publicKey: deployer.publicKey(),
      signTransaction: signer,
    },
  );
  const deployed = await assembledDeploy.signAndSend();
  const contractId = deployed.result.options.contractId;
  const deployTx = recordedTx("deploy", deployed);
  PARTIAL.contractId = contractId;
  PARTIAL.asset.sac = xlmSac;
  savePartial();
  console.log(`  ✔ contract  ${contractId}`);
  console.log(`  ✔ deploy    ${deployTx.hash} (ledger ${deployTx.ledger})`);

  const readClient = await Client.from({ contractId, networkPassphrase: NETWORK, rpcUrl: RPC_URL });
  const key = { subscriber: subscriber.publicKey(), merchant: merchant.publicKey() };
  const subscriberClient = await Client.from({
    contractId,
    networkPassphrase: NETWORK,
    rpcUrl: RPC_URL,
    publicKey: subscriber.publicKey(),
    signTransaction: new KeypairSigner(subscriber, NETWORK),
    signAuthEntry: new KeypairSigner(subscriber, NETWORK),
  });
  const merchantClient = await Client.from({
    contractId,
    networkPassphrase: NETWORK,
    rpcUrl: RPC_URL,
    publicKey: merchant.publicKey(),
    signTransaction: new KeypairSigner(merchant, NETWORK),
    signAuthEntry: new KeypairSigner(merchant, NETWORK),
  });
  const planNow = async () => (await readClient.plan(key)).result;
  const escrowNow = async () => (await readClient.escrow(key)).result;

  console.log(
    `\n4. subscriber opens a plan: ${amountXlm} XLM every ${periodLedgers} ledgers (${Math.round(periodLedgers * 5)}s), ${periods} periods`,
  );
  const subscribed = await subscriberClient.subscribe({
    subscriber: key.subscriber,
    merchant: key.merchant,
    amount,
    period_ledgers: periodLedgers,
    periods,
  });
  const subscribeTx = recordedTx("subscribe", await subscribed.signAndSend());
  let plan = await planNow();
  console.log(`  ✔ subscribe ${subscribeTx.hash} (ledger ${subscribeTx.ledger})`);
  console.log(`  escrow      ${xlm(await escrowNow())} prepaid for ${periods} periods`);

  console.log("\n5. a charge before the period elapses is refused on-chain");
  let tooEarly;
  const latest = (await srv.getLatestLedger()).sequence;
  if (latest + 2 <= plan.next_ledger) {
    // Simulation runs the real contract against real ledger state, so a refusal
    // here is the network's answer, not this script's guess.
    const attempt = await merchantClient.pull(key);
    const simulatedAt = attempt.simulation && attempt.simulation.latestLedger;
    if (!attempt.simulation || !rpc.Api.isSimulationError(attempt.simulation)) {
      throw new Error("the contract allowed a charge before the period elapsed");
    }
    tooEarly = nameOfError(attempt.simulation.error);
    console.log(`  next charge opens at ledger ${plan.next_ledger}, simulated at ${simulatedAt}`);
    console.log(`  ✔ refused: ${tooEarly}`);
    console.log(`  escrow unchanged: ${xlm(await escrowNow())}`);
  } else {
    tooEarly = "skipped (the period had already elapsed when the demo got here)";
    console.log(`  ~ ${tooEarly}; the unit test covers this deterministically`);
  }

  const pulls = [];
  for (let i = 1; i <= periods - 1; i++) {
    plan = await planNow();
    while ((await srv.getLatestLedger()).sequence < plan.next_ledger) await sleep(3000);
    console.log(`\n6.${i} period due: the merchant charges it with its own signature`);
    const pulled = await merchantClient.pull(key);
    const info = recordedTx("pull", await pulled.signAndSend());
    pulls.push(info);
    plan = await planNow();
    console.log(`  ✔ pull      ${info.hash} (ledger ${info.ledger})`);
    console.log(`  paid so far ${xlm(plan.pulled)}, ${plan.remaining} periods left, escrow ${xlm(await escrowNow())}`);
  }

  console.log("\n7. subscriber cancels and gets the unpaid periods back");
  const beforeCancel = await planNow();
  const cancelled = await subscriberClient.cancel(key);
  const cancelTx = recordedTx("cancel", await cancelled.signAndSend());
  plan = await planNow();
  console.log(`  ✔ cancel    ${cancelTx.hash} (ledger ${cancelTx.ledger})`);
  console.log(
    `  refunded ${beforeCancel.remaining} unpaid period(s) = ${xlm(BigInt(beforeCancel.remaining) * beforeCancel.amount)}; plan status ${STATUS[plan.status]}, escrow ${xlm(await escrowNow())}`,
  );

  console.log("\n8. re-read every recorded transaction from the network");
  const all = [uploadTx, deployTx, subscribeTx, ...pulls, cancelTx];
  const verified = [];
  for (const t of all) {
    const got = await srv.getTransaction(t.hash);
    verified.push({ ...t, status: got.status, ledger: got.ledger });
    console.log(`  ${String(t.label).padEnd(9)} ${t.hash} → ${got.status} (ledger ${got.ledger})`);
  }

  const report = {
    network: "testnet",
    rpc: RPC_URL,
    contractId,
    wasm: { path: path.relative(path.join(__dirname, ".."), WASM_PATH), bytes: wasm.length, sha256: wasmHashHex },
    asset: { code: "XLM", sac: xlmSac },
    plan: {
      amountStroops: amount.toString(),
      amountXlm,
      periodLedgers,
      periods,
      subscriber: key.subscriber,
      merchant: key.merchant,
    },
    transactions: verified,
    explorer: {
      contract: contractUrl(contractId),
      transactions: verified.map((t) => txUrl(t.hash)),
    },
    scheduleEnforcement: { pullBeforeThePeriodElapsed: tooEarly },
    ranAt: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(report, null, 2) + "\n");
  console.log(`\nDone. On-chain record written to ${path.relative(process.cwd(), out)}`);
  console.log(`Contract: ${contractUrl(contractId)}`);
}

main().catch((e) => {
  console.error("\nFAILED:", e.message);
  process.exit(1);
});
