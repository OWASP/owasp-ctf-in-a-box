// Integration tests for the announcer's atomicity primitives (#590), against
// a REAL Redis behind srh: the lifecycle compare-and-swap Lua (exactly one
// replica announces a transition), the HSETNX dedup ledgers (exactly one
// caller wins a first-blood or mark claim), and the outbox lease scripts
// (only the current owner writes a terminal status). These are the only
// places those guarantees are actually enforced — a mocked pipeline can only
// pin what the store SENDS, not what Redis DOES with it.
//
// Every key is run-unique via liveKey(): the CAS script is the store's own
// exported STATE_CAS_SCRIPT (one copy, no drift) run against throwaway
// state/seq keys, and the ledger claims take their ledger key as a
// parameter, so nothing here ever touches the box's real ctf:announce:*
// hashes. Gating is live-redis.ts's: skipped without the env, a FAILURE when
// CTF_LUA_SUITES_REQUIRED is set.

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { RUN, liveConfigured, liveKey } from "@/lib/__tests__/live-redis";

vi.mock("server-only", () => ({}));

import { assertPipelineOk, upstashEval, upstashPipeline } from "@/lib/upstash";
import {
  CLAIM_LEDGER_AND_ENQUEUE_SCRIPT,
  OUTBOX_CLAIM_SCRIPT,
  OUTBOX_COMPLETE_SCRIPT,
  OUTBOX_SKIP_SCRIPT,
  SET_ANNOUNCE_COOLDOWN_SCRIPT,
  STATE_CAS_ENQUEUE_SCRIPT,
  STATE_CAS_RECONCILE_SCRIPT,
  STATE_CAS_SCRIPT,
  CONFIG_PATCH_SCRIPT,
  RELEASE_NEXT_SCRIPT,
  RELEASE_SEED_SCRIPT,
  WEBHOOK_CLEAR_SCRIPT,
  WEBHOOK_TARGET_SCRIPT,
} from "@/lib/announce/store";

/** A fixture pipeline that throws on any per-command error, so a setup
 *  write that failed cannot leave an assertion passing on nothing. */
const ok = async (commands: (string | number)[][]) => assertPipelineOk(await upstashPipeline(commands), "fixture");

const STATE_KEY = liveKey("announce-cas", "state");
const SEQ_KEY = liveKey("announce-cas", "seq");
const LEDGER_KEY = liveKey("announce-cas", "ledger");
const LEASE_ID = `${RUN}-lease`;
const LEASE_KEY = `ctf:announce:lease:${LEASE_ID}`;
const CLAIM_ID = `${RUN}-claim`;
const CLAIM_LEASE_KEY = `ctf:announce:lease:${CLAIM_ID}`;
const CLAIM_GEN_KEY = liveKey("announce-claim", "generation");
const CLAIM_GEN = "7";
const OUTBOX_KEY = liveKey("announce-outbox", "box");
const SWITCH_KEY = liveKey("announce-switch", "config");
const TARGET_URL_KEY = liveKey("announce-target", "url");
const TARGET_GEN_KEY = liveKey("announce-target", "generation");

describe.skipIf(!liveConfigured)("announce CAS + claims (live Redis)", () => {
  beforeAll(async () => {
    await upstashPipeline([["DEL", STATE_KEY, SEQ_KEY, LEDGER_KEY, LEASE_KEY, CLAIM_LEASE_KEY, CLAIM_GEN_KEY, OUTBOX_KEY, SWITCH_KEY, TARGET_URL_KEY, TARGET_GEN_KEY]]);
  });

  afterAll(async () => {
    await upstashPipeline([["DEL", STATE_KEY, SEQ_KEY, LEDGER_KEY, LEASE_KEY, CLAIM_LEASE_KEY, CLAIM_GEN_KEY, OUTBOX_KEY, SWITCH_KEY, TARGET_URL_KEY, TARGET_GEN_KEY]]);
  });

  it("first observation with expected='' seeds silently (code 2) and bumps the seq", async () => {
    const res = (await upstashEval(STATE_CAS_SCRIPT, [STATE_KEY, SEQ_KEY], ["", "v1|L1P0"])) as [number, number, string];
    expect(res[0]).toBe(2);
    expect(res[1]).toBe(1);
    const [get] = await upstashPipeline([["GET", STATE_KEY]]);
    expect(get.result).toBe("v1|L1P0");
  });

  it("the matching expected pack wins the swap (code 1); a stale expected does not (code 0)", async () => {
    // Same expected as the CURRENT value: this replica owns the edge.
    const win = (await upstashEval(STATE_CAS_SCRIPT, [STATE_KEY, SEQ_KEY], ["v1|L1P0", "v1|L1P1"])) as [number, number, string];
    expect(win[0]).toBe(1);
    expect(win[1]).toBe(2);
    expect(win[2]).toBe("v1|L1P0");
    // A second replica still holding the OLD pack loses.
    const lose = (await upstashEval(STATE_CAS_SCRIPT, [STATE_KEY, SEQ_KEY], ["v1|L1P0", "v1|L0P0"])) as [number, number, string];
    expect(lose[0]).toBe(0);
    // A replica that already matches the current value gets 0, not a re-announce.
    const same = (await upstashEval(STATE_CAS_SCRIPT, [STATE_KEY, SEQ_KEY], ["v1|L1P1", "v1|L1P1"])) as [number, number, string];
    expect(same[0]).toBe(0);
  });

  it("the delivery lease is held by exactly one claimer", async () => {
    const [a, b] = await Promise.all([
      upstashPipeline([["SET", LEASE_KEY, "1", "PX", 90_000, "NX"]]),
      upstashPipeline([["SET", LEASE_KEY, "1", "PX", 90_000, "NX"]]),
    ]);
    const winners = [a[0].result, b[0].result].filter((r) => r === "OK");
    expect(winners).toHaveLength(1);
    await upstashPipeline([["DEL", LEASE_KEY]]);
  });

  it("OUTBOX_CLAIM_SCRIPT claims an unchanged entry with an owner token, but rejects once marked sent", async () => {
    const entry = { kind: "first-blood", payload: {}, at: new Date().toISOString(), n: 0, status: "pending", webhookGeneration: Number(CLAIM_GEN), kindEpoch: 2 };
    const token = `${RUN}-owner-a`;

    await upstashPipeline([
      ["DEL", OUTBOX_KEY, CLAIM_LEASE_KEY, SWITCH_KEY],
      ["SET", CLAIM_GEN_KEY, CLAIM_GEN],
      ["HSET", OUTBOX_KEY, CLAIM_ID, JSON.stringify(entry)],
      ["HSET", SWITCH_KEY, "firstBlood", "1", "epoch:first-blood", "2"],
    ]);

    const win = await upstashEval(OUTBOX_CLAIM_SCRIPT, [OUTBOX_KEY, CLAIM_LEASE_KEY, SWITCH_KEY, CLAIM_GEN_KEY], [CLAIM_ID, "pending", 0, 90_000, token, "firstBlood", "epoch:first-blood"]);
    expect(win).toBe(1);
    const [lease] = await upstashPipeline([["GET", CLAIM_LEASE_KEY]]);
    expect(lease.result).toBe(token);

    const held = await upstashEval(OUTBOX_CLAIM_SCRIPT, [OUTBOX_KEY, CLAIM_LEASE_KEY, SWITCH_KEY, CLAIM_GEN_KEY], [CLAIM_ID, "pending", 0, 90_000, `${RUN}-owner-b`, "firstBlood", "epoch:first-blood"]);
    expect(held).toBe(0);

    const completed = { ...entry, status: "sent" };
    await upstashPipeline([
      ["HSET", OUTBOX_KEY, CLAIM_ID, JSON.stringify(completed)],
      ["DEL", CLAIM_LEASE_KEY],
    ]);

    const stale = await upstashEval(OUTBOX_CLAIM_SCRIPT, [OUTBOX_KEY, CLAIM_LEASE_KEY, SWITCH_KEY, CLAIM_GEN_KEY], [CLAIM_ID, "pending", 0, 90_000, token, "firstBlood", "epoch:first-blood"]);
    expect(stale).toBe(0);

    await upstashPipeline([["DEL", OUTBOX_KEY, CLAIM_LEASE_KEY, CLAIM_GEN_KEY, SWITCH_KEY]]);
  });

  it("OUTBOX_CLAIM_SCRIPT refuses a lease while the switch is disabled", async () => {
    const entry = { kind: "first-blood", payload: {}, at: new Date().toISOString(), n: 0, status: "pending", webhookGeneration: Number(CLAIM_GEN), kindEpoch: 0 };
    await upstashPipeline([
      ["DEL", OUTBOX_KEY, CLAIM_LEASE_KEY, SWITCH_KEY],
      ["SET", CLAIM_GEN_KEY, CLAIM_GEN],
      ["HSET", OUTBOX_KEY, CLAIM_ID, JSON.stringify(entry)],
      ["HSET", SWITCH_KEY, "firstBlood", "0", "epoch:first-blood", "0"],
    ]);

    const res = await upstashEval(OUTBOX_CLAIM_SCRIPT, [OUTBOX_KEY, CLAIM_LEASE_KEY, SWITCH_KEY, CLAIM_GEN_KEY], [CLAIM_ID, "pending", 0, 90_000, `${RUN}-disabled`, "firstBlood", "epoch:first-blood"]);
    expect(res).toBe(0);
    const [lease] = await upstashPipeline([["GET", CLAIM_LEASE_KEY]]);
    expect(lease.result).toBeNull();

    await upstashPipeline([["DEL", OUTBOX_KEY, CLAIM_LEASE_KEY, CLAIM_GEN_KEY, SWITCH_KEY]]);
  });

  it("OUTBOX_CLAIM_SCRIPT refuses a lease when the entry's kind epoch is stale", async () => {
    const entry = { kind: "first-blood", payload: {}, at: new Date().toISOString(), n: 0, status: "pending", webhookGeneration: Number(CLAIM_GEN), kindEpoch: 1 };
    await upstashPipeline([
      ["DEL", OUTBOX_KEY, CLAIM_LEASE_KEY, SWITCH_KEY],
      ["SET", CLAIM_GEN_KEY, CLAIM_GEN],
      ["HSET", OUTBOX_KEY, CLAIM_ID, JSON.stringify(entry)],
      ["HSET", SWITCH_KEY, "firstBlood", "1", "epoch:first-blood", "2"],
    ]);

    const res = await upstashEval(OUTBOX_CLAIM_SCRIPT, [OUTBOX_KEY, CLAIM_LEASE_KEY, SWITCH_KEY, CLAIM_GEN_KEY], [CLAIM_ID, "pending", 0, 90_000, `${RUN}-stale-epoch`, "firstBlood", "epoch:first-blood"]);
    expect(res).toBe(0);
    const [lease] = await upstashPipeline([["GET", CLAIM_LEASE_KEY]]);
    expect(lease.result).toBeNull();

    await upstashPipeline([["DEL", OUTBOX_KEY, CLAIM_LEASE_KEY, CLAIM_GEN_KEY, SWITCH_KEY]]);
  });

  it("OUTBOX_CLAIM_SCRIPT orders lifecycle edges by the committed seq, not the writers' clocks", async () => {
    const boxKey = liveKey("announce-order", "box");
    const leaseKey = liveKey("announce-order", "lease");
    const cfgKey = liveKey("announce-order", "config");
    const genKey = liveKey("announce-order", "generation");
    // The resume committed FIRST (seq 1) but its replica's clock ran ahead
    // of the pause that committed after it (seq 2) — `at` alone would sort
    // the pause first and strand it behind a resume that is still pending.
    const resume = { kind: "resume", payload: {}, at: "2026-11-17T12:00:10.000Z", seq: 1, ord: 0, n: 0, status: "pending", webhookGeneration: 7, kindEpoch: 0 };
    const pause = { kind: "pause", payload: {}, at: "2026-11-17T12:00:00.000Z", seq: 2, ord: 0, n: 0, status: "pending", webhookGeneration: 7, kindEpoch: 0 };

    await upstashPipeline([
      ["DEL", boxKey, leaseKey, cfgKey, genKey],
      ["SET", genKey, "7"],
      ["HSET", cfgKey, "pause", "1", "epoch:pause", "0", "epoch:resume", "0"],
      ["HSET", boxKey, `${RUN}-order-resume`, JSON.stringify(resume), `${RUN}-order-pause`, JSON.stringify(pause)],
    ]);

    // The later-committed pause is refused while the earlier resume is live.
    const claimPause = await upstashEval(OUTBOX_CLAIM_SCRIPT, [boxKey, leaseKey, cfgKey, genKey], [`${RUN}-order-pause`, "pending", 0, 90_000, `${RUN}-order-token-a`, "pause", "epoch:pause"]);
    expect(claimPause).toBe(0);
    const [leaseAfterRefusal] = await upstashPipeline([["GET", leaseKey]]);
    expect(leaseAfterRefusal.result).toBeNull();

    // The earlier-committed resume claims: its successor does not block it.
    const claimResume = await upstashEval(OUTBOX_CLAIM_SCRIPT, [boxKey, leaseKey, cfgKey, genKey], [`${RUN}-order-resume`, "pending", 0, 90_000, `${RUN}-order-token-b`, "pause", "epoch:resume"]);
    expect(claimResume).toBe(1);

    // Once the earlier entry is delivered, the pause flows.
    await upstashPipeline([
      ["HSET", boxKey, `${RUN}-order-resume`, JSON.stringify({ ...resume, status: "sent" })],
      ["DEL", leaseKey],
    ]);
    const claimPause2 = await upstashEval(OUTBOX_CLAIM_SCRIPT, [boxKey, leaseKey, cfgKey, genKey], [`${RUN}-order-pause`, "pending", 0, 90_000, `${RUN}-order-token-c`, "pause", "epoch:pause"]);
    expect(claimPause2).toBe(1);

    await upstashPipeline([["DEL", boxKey, leaseKey, cfgKey, genKey]]);
  });

  it("CLAIM_LEDGER_AND_ENQUEUE_SCRIPT claims fresh field and enqueues entry", async () => {
    const ledger = liveKey("announce-claim-script", "ledger");
    const outbox = liveKey("announce-claim-script", "outbox");
    const config = liveKey("announce-claim-script", "config");
    const gen = liveKey("announce-claim-script", "generation");
    const keys = [ledger, outbox, config, gen];

    await upstashPipeline([
      ["DEL", ledger, outbox, config, gen],
      ["SET", gen, "3"],
      ["HSET", config, "firstBlood", "1", "epoch:first-blood", "2"],
    ]);

    const at = new Date().toISOString();
    const entry = JSON.stringify({ kind: "first-blood", at, status: "pending" });
    const res = await upstashEval(
      CLAIM_LEDGER_AND_ENQUEUE_SCRIPT,
      keys,
      ["1", "3", at, "classic:chal-1", `${RUN}-fresh-entry`, entry, "firstBlood", "epoch:first-blood", "2"],
    );
    expect(res).toBe(1);
    const [claimed, outboxEntry] = await upstashPipeline([
      ["HGET", ledger, "classic:chal-1"],
      ["HGET", outbox, `${RUN}-fresh-entry`],
    ]);
    expect(claimed.result).toBe(at);
    expect(outboxEntry.result).toBe(entry);

    await upstashPipeline([["DEL", ledger, outbox, config, gen]]);
  });

  it("CLAIM_LEDGER_AND_ENQUEUE_SCRIPT writes nothing on repeat call", async () => {
    const ledger = liveKey("announce-claim-repeat", "ledger");
    const outbox = liveKey("announce-claim-repeat", "outbox");
    const config = liveKey("announce-claim-repeat", "config");
    const gen = liveKey("announce-claim-repeat", "generation");
    const keys = [ledger, outbox, config, gen];

    await upstashPipeline([
      ["DEL", ledger, outbox, config, gen],
      ["SET", gen, "3"],
      ["HSET", config, "firstBlood", "1", "epoch:first-blood", "2"],
    ]);

    const at1 = new Date().toISOString();
    const entry1 = JSON.stringify({ kind: "first-blood", at: at1, status: "pending" });
    const first = await upstashEval(
      CLAIM_LEDGER_AND_ENQUEUE_SCRIPT,
      keys,
      ["1", "3", at1, "classic:chal-repeat", `${RUN}-first-entry`, entry1, "firstBlood", "epoch:first-blood", "2"],
    );
    expect(first).toBe(1);

    const at2 = new Date(Date.now() + 1000).toISOString();
    const entry2 = JSON.stringify({ kind: "first-blood", at: at2, status: "pending" });
    const repeat = await upstashEval(
      CLAIM_LEDGER_AND_ENQUEUE_SCRIPT,
      keys,
      ["1", "3", at2, "classic:chal-repeat", `${RUN}-repeat-entry`, entry2, "firstBlood", "epoch:first-blood", "2"],
    );
    expect(repeat).toBe(0);

    const [claimed, repeatOutbox] = await upstashPipeline([
      ["HGET", ledger, "classic:chal-repeat"],
      ["HGET", outbox, `${RUN}-repeat-entry`],
    ]);
    expect(claimed.result).toBe(at1);
    expect(repeatOutbox.result).toBeNull();

    await upstashPipeline([["DEL", ledger, outbox, config, gen]]);
  });

  it("CLAIM_LEDGER_AND_ENQUEUE_SCRIPT writes neither claim nor entry when switch is off", async () => {
    const ledger = liveKey("announce-claim-off", "ledger");
    const outbox = liveKey("announce-claim-off", "outbox");
    const config = liveKey("announce-claim-off", "config");
    const gen = liveKey("announce-claim-off", "generation");
    const keys = [ledger, outbox, config, gen];

    await upstashPipeline([
      ["DEL", ledger, outbox, config, gen],
      ["SET", gen, "3"],
      ["HSET", config, "firstBlood", "0", "epoch:first-blood", "2"],
    ]);

    const at = new Date().toISOString();
    const entry = JSON.stringify({ kind: "first-blood", at, status: "pending" });
    const res = await upstashEval(
      CLAIM_LEDGER_AND_ENQUEUE_SCRIPT,
      keys,
      ["1", "3", at, "classic:chal-disabled", `${RUN}-disabled-entry`, entry, "firstBlood", "epoch:first-blood", "2"],
    );
    expect(res).toBe(0);
    const [claimed, outboxEntry] = await upstashPipeline([
      ["HGET", ledger, "classic:chal-disabled"],
      ["HGET", outbox, `${RUN}-disabled-entry`],
    ]);
    expect(claimed.result).toBeNull();
    expect(outboxEntry.result).toBeNull();

    await upstashPipeline([["DEL", ledger, outbox, config, gen]]);
  });

  it("CLAIM_LEDGER_AND_ENQUEUE_SCRIPT writes neither on stale epoch", async () => {
    const ledger = liveKey("announce-claim-epoch", "ledger");
    const outbox = liveKey("announce-claim-epoch", "outbox");
    const config = liveKey("announce-claim-epoch", "config");
    const gen = liveKey("announce-claim-epoch", "generation");
    const keys = [ledger, outbox, config, gen];

    await upstashPipeline([
      ["DEL", ledger, outbox, config, gen],
      ["SET", gen, "3"],
      ["HSET", config, "firstBlood", "1", "epoch:first-blood", "2"],
    ]);

    const at = new Date().toISOString();
    const entry = JSON.stringify({ kind: "first-blood", at, status: "pending" });
    const res = await upstashEval(
      CLAIM_LEDGER_AND_ENQUEUE_SCRIPT,
      keys,
      ["1", "3", at, "classic:chal-stale-epoch", `${RUN}-stale-epoch-entry`, entry, "firstBlood", "epoch:first-blood", "1"],
    );
    expect(res).toBe(0);
    const [claimed, outboxEntry] = await upstashPipeline([
      ["HGET", ledger, "classic:chal-stale-epoch"],
      ["HGET", outbox, `${RUN}-stale-epoch-entry`],
    ]);
    expect(claimed.result).toBeNull();
    expect(outboxEntry.result).toBeNull();

    await upstashPipeline([["DEL", ledger, outbox, config, gen]]);
  });

  it("CLAIM_LEDGER_AND_ENQUEUE_SCRIPT writes neither on stale generation", async () => {
    const ledger = liveKey("announce-claim-gen", "ledger");
    const outbox = liveKey("announce-claim-gen", "outbox");
    const config = liveKey("announce-claim-gen", "config");
    const gen = liveKey("announce-claim-gen", "generation");
    const keys = [ledger, outbox, config, gen];

    await upstashPipeline([
      ["DEL", ledger, outbox, config, gen],
      ["SET", gen, "3"],
      ["HSET", config, "firstBlood", "1", "epoch:first-blood", "2"],
    ]);

    const at = new Date().toISOString();
    const entry = JSON.stringify({ kind: "first-blood", at, status: "pending" });
    const res = await upstashEval(
      CLAIM_LEDGER_AND_ENQUEUE_SCRIPT,
      keys,
      ["1", "2", at, "classic:chal-stale-gen", `${RUN}-stale-gen-entry`, entry, "firstBlood", "epoch:first-blood", "2"],
    );
    expect(res).toBe(0);
    const [claimed, outboxEntry] = await upstashPipeline([
      ["HGET", ledger, "classic:chal-stale-gen"],
      ["HGET", outbox, `${RUN}-stale-gen-entry`],
    ]);
    expect(claimed.result).toBeNull();
    expect(outboxEntry.result).toBeNull();

    await upstashPipeline([["DEL", ledger, outbox, config, gen]]);
  });

  it("CLAIM_LEDGER_AND_ENQUEUE_SCRIPT with two fields and one already claimed still writes exactly one entry", async () => {
    const ledger = liveKey("announce-claim-two", "ledger");
    const outbox = liveKey("announce-claim-two", "outbox");
    const config = liveKey("announce-claim-two", "config");
    const gen = liveKey("announce-claim-two", "generation");
    const keys = [ledger, outbox, config, gen];

    const at1 = new Date().toISOString();
    await upstashPipeline([
      ["DEL", ledger, outbox, config, gen],
      ["SET", gen, "3"],
      ["HSET", config, "milestones", "1", "epoch:milestone", "0"],
      ["HSET", ledger, "mark:100", at1],
    ]);

    const at2 = new Date(Date.now() + 500).toISOString();
    const entry = JSON.stringify({ kind: "milestone", at: at2, status: "pending" });

    const res = await upstashEval(
      CLAIM_LEDGER_AND_ENQUEUE_SCRIPT,
      keys,
      ["2", "3", at2, "mark:100", "mark:200", `${RUN}-partial-entry`, entry, "milestones", "epoch:milestone", "0"],
    );
    expect(res).toBe(1);

    const [claimA, claimB, outboxEntry] = await upstashPipeline([
      ["HGET", ledger, "mark:100"],
      ["HGET", ledger, "mark:200"],
      ["HGET", outbox, `${RUN}-partial-entry`],
    ]);
    expect(claimA.result).toBe(at1);
    expect(claimB.result).toBe(at2);
    expect(outboxEntry.result).toBe(entry);

    await upstashPipeline([["DEL", ledger, outbox, config, gen]]);
  });

  it("OUTBOX_COMPLETE_SCRIPT counts a drop only with the exhausting completion its owner stores", async () => {
    const STATUS = liveKey("announce-complete", "status");
    const token = `${RUN}-complete-drop`;
    const failed = { kind: "first-blood", payload: {}, at: new Date().toISOString(), n: 5, status: "failed" };
    await upstashPipeline([
      ["DEL", OUTBOX_KEY, CLAIM_LEASE_KEY, STATUS],
      ["HSET", OUTBOX_KEY, CLAIM_ID, JSON.stringify({ ...failed, n: 4 })],
      ["SET", CLAIM_LEASE_KEY, token, "PX", 90_000, "NX"],
    ]);
    // A stale owner's exhausting completion stores nothing and counts nothing.
    expect(await upstashEval(OUTBOX_COMPLETE_SCRIPT, [OUTBOX_KEY, CLAIM_LEASE_KEY, STATUS], [`${RUN}-stale`, CLAIM_ID, JSON.stringify(failed), "1"])).toBe(0);
    const [none] = await upstashPipeline([["HGET", STATUS, "dropped"]]);
    expect(none.result).toBeNull();
    // The owner's stores the entry and counts the drop in the same script.
    expect(await upstashEval(OUTBOX_COMPLETE_SCRIPT, [OUTBOX_KEY, CLAIM_LEASE_KEY, STATUS], [token, CLAIM_ID, JSON.stringify(failed), "1"])).toBe(1);
    const [stored, dropped] = await upstashPipeline([["HGET", OUTBOX_KEY, CLAIM_ID], ["HGET", STATUS, "dropped"]]);
    expect(JSON.parse(stored.result as string).n).toBe(5);
    expect(dropped.result).toBe("1");
    // A repeat after the lease is gone counts nothing more.
    expect(await upstashEval(OUTBOX_COMPLETE_SCRIPT, [OUTBOX_KEY, CLAIM_LEASE_KEY, STATUS], [token, CLAIM_ID, JSON.stringify(failed), "1"])).toBe(0);
    const [still] = await upstashPipeline([["HGET", STATUS, "dropped"]]);
    expect(still.result).toBe("1");
    await upstashPipeline([["DEL", OUTBOX_KEY, CLAIM_LEASE_KEY, STATUS]]);
  });

  it("OUTBOX_COMPLETE_SCRIPT writes only for the current lease owner", async () => {
    const entry = { kind: "first-blood", payload: {}, at: new Date().toISOString(), n: 0, status: "pending" };
    const token = `${RUN}-complete-owner`;
    const sent = { ...entry, status: "sent" };

    await upstashPipeline([
      ["DEL", OUTBOX_KEY, CLAIM_LEASE_KEY],
      ["HSET", OUTBOX_KEY, CLAIM_ID, JSON.stringify(entry)],
      ["SET", CLAIM_LEASE_KEY, token, "PX", 90_000, "NX"],
    ]);

    const wrong = await upstashEval(OUTBOX_COMPLETE_SCRIPT, [OUTBOX_KEY, CLAIM_LEASE_KEY], [`${RUN}-stale`, CLAIM_ID, JSON.stringify(sent)]);
    expect(wrong).toBe(0);
    const [beforeComplete] = await upstashPipeline([["HGET", OUTBOX_KEY, CLAIM_ID]]);
    expect(JSON.parse(beforeComplete.result as string).status).toBe("pending");

    const won = await upstashEval(OUTBOX_COMPLETE_SCRIPT, [OUTBOX_KEY, CLAIM_LEASE_KEY], [token, CLAIM_ID, JSON.stringify(sent)]);
    expect(won).toBe(1);
    const [afterComplete] = await upstashPipeline([["HGET", OUTBOX_KEY, CLAIM_ID], ["GET", CLAIM_LEASE_KEY]]);
    expect(JSON.parse(afterComplete.result as string).status).toBe("sent");
    const [leaseAfter] = await upstashPipeline([["GET", CLAIM_LEASE_KEY]]);
    expect(leaseAfter.result).toBeNull();

    const again = await upstashEval(OUTBOX_COMPLETE_SCRIPT, [OUTBOX_KEY, CLAIM_LEASE_KEY], [token, CLAIM_ID, JSON.stringify(sent)]);
    expect(again).toBe(0);

    await upstashPipeline([["DEL", OUTBOX_KEY, CLAIM_LEASE_KEY]]);
  });

  it("OUTBOX_SKIP_SCRIPT with the spare-leased flag leaves an in-flight entry and its lease alone", async () => {
    const pending = { kind: "pause", payload: {}, at: new Date().toISOString(), n: 0, status: "pending" };
    await upstashPipeline([
      ["DEL", OUTBOX_KEY, CLAIM_LEASE_KEY],
      ["HSET", OUTBOX_KEY, `${RUN}-spare-leased`, JSON.stringify(pending), `${RUN}-spare-free`, JSON.stringify(pending)],
      ["SET", CLAIM_LEASE_KEY, `${RUN}-spare-owner`, "PX", 90_000, "NX"],
    ]);
    const leased = await upstashEval(OUTBOX_SKIP_SCRIPT, [OUTBOX_KEY, CLAIM_LEASE_KEY], [`${RUN}-spare-leased`, "1"]);
    expect(leased).toBe(2);
    const free = await upstashEval(OUTBOX_SKIP_SCRIPT, [OUTBOX_KEY, `ctf:announce:lease:${RUN}-spare-free`], [`${RUN}-spare-free`, "1"]);
    expect(free).toBe(1);
    const [leasedRaw, freeRaw, lease] = await upstashPipeline([
      ["HGET", OUTBOX_KEY, `${RUN}-spare-leased`],
      ["HGET", OUTBOX_KEY, `${RUN}-spare-free`],
      ["GET", CLAIM_LEASE_KEY],
    ]);
    expect(JSON.parse(String(leasedRaw.result)).status).toBe("pending");
    expect(JSON.parse(String(freeRaw.result)).status).toBe("skipped");
    expect(lease.result).toBe(`${RUN}-spare-owner`);
  });

  it("OUTBOX_SKIP_SCRIPT cancels pending/failed entries but never a terminal one", async () => {
    const base = { kind: "launch", payload: {}, at: new Date().toISOString() };
    const pending = { ...base, n: 0, status: "pending" };
    const failed = { ...base, n: 1, status: "failed" };
    const sent = { ...base, n: 0, status: "sent" };

    await upstashPipeline([
      ["DEL", OUTBOX_KEY, CLAIM_LEASE_KEY],
      ["HSET", OUTBOX_KEY, `${RUN}-skip-pending`, JSON.stringify(pending), `${RUN}-skip-failed`, JSON.stringify(failed), `${RUN}-skip-sent`, JSON.stringify(sent)],
      ["SET", CLAIM_LEASE_KEY, `${RUN}-skip-owner`, "PX", 90_000, "NX"],
    ]);

    const skipPending = await upstashEval(OUTBOX_SKIP_SCRIPT, [OUTBOX_KEY, CLAIM_LEASE_KEY], [`${RUN}-skip-pending`]);
    expect(skipPending).toBe(1);
    const skipFailed = await upstashEval(OUTBOX_SKIP_SCRIPT, [OUTBOX_KEY, CLAIM_LEASE_KEY], [`${RUN}-skip-failed`]);
    expect(skipFailed).toBe(1);
    const skipSent = await upstashEval(OUTBOX_SKIP_SCRIPT, [OUTBOX_KEY, CLAIM_LEASE_KEY], [`${RUN}-skip-sent`]);
    expect(skipSent).toBe(0);

    const [pendingRaw, failedRaw, sentRaw, lease] = await upstashPipeline([
      ["HGET", OUTBOX_KEY, `${RUN}-skip-pending`],
      ["HGET", OUTBOX_KEY, `${RUN}-skip-failed`],
      ["HGET", OUTBOX_KEY, `${RUN}-skip-sent`],
      ["GET", CLAIM_LEASE_KEY],
    ]);
    expect(JSON.parse(pendingRaw.result as string).status).toBe("skipped");
    expect(JSON.parse(failedRaw.result as string).status).toBe("skipped");
    expect(JSON.parse(sentRaw.result as string).status).toBe("sent");
    expect(lease.result).toBeNull();

    await upstashPipeline([["DEL", OUTBOX_KEY, CLAIM_LEASE_KEY]]);
  });

  it("CONFIG_PATCH_SCRIPT writes switches and advances only the disabled kinds' epochs", async () => {
    const lifecycleKey = liveKey("announce-switch", "lifecycle");
    await upstashPipeline([
      ["DEL", SWITCH_KEY, lifecycleKey],
      ["HSET", SWITCH_KEY, "firstBlood", "1", "launch", "1", "epoch:first-blood", "4", "epoch:pause", "2", "epoch:resume", "2", "epoch:milestone", "3"],
      ["SET", lifecycleKey, "v1|L0P0"],
    ]);
    // launch is already ON, so this patch is not an off->on transition:
    // the baseline must survive and the script returns 0 (no wipe).
    const res = await upstashEval(CONFIG_PATCH_SCRIPT, [SWITCH_KEY, lifecycleKey], [
      "2",
      "firstBlood", "0",
      "launch", "1",
      "epoch:first-blood",
      "epoch:pause",
      "epoch:resume",
    ]);
    expect(res).toBe(0);
    const [flat, baseline] = await upstashPipeline([["HGETALL", SWITCH_KEY], ["GET", lifecycleKey]]);
    expect(baseline.result).toBe("v1|L0P0");
    const config = new Map<string, string>();
    const arr = flat.result as string[];
    for (let i = 0; i < arr.length; i += 2) config.set(arr[i], arr[i + 1]);
    expect(config.get("firstBlood")).toBe("0");
    expect(config.get("launch")).toBe("1");
    expect(config.get("epoch:first-blood")).toBe("5");
    expect(config.get("epoch:pause")).toBe("3");
    expect(config.get("epoch:resume")).toBe("3");
    expect(config.get("epoch:milestone")).toBe("3");
    await upstashPipeline([["DEL", SWITCH_KEY, lifecycleKey]]);
  });

  it("CONFIG_PATCH_SCRIPT wipes the lifecycle baseline on off->on, decided against the STORED switches", async () => {
    const lifecycleKey = liveKey("announce-wipe", "lifecycle");
    const configKey = liveKey("announce-wipe", "config");
    await upstashPipeline([
      ["DEL", configKey, lifecycleKey],
      ["SET", lifecycleKey, "v1|L0P0"],
    ]);

    // off -> on: the pre-launch baseline is stale and must go, in the same
    // step as the switch write (return 1).
    const on = await upstashEval(CONFIG_PATCH_SCRIPT, [configKey, lifecycleKey], ["1", "launch", "1"]);
    expect(on).toBe(1);
    const [afterOn, packAfterOn] = await upstashPipeline([["HGET", configKey, "launch"], ["GET", lifecycleKey]]);
    expect(afterOn.result).toBe("1");
    expect(packAfterOn.result).toBeNull();

    // A second save that also believes it is turning launch on (a stale
    // concurrent writer) must NOT wipe again: the baseline the first
    // save's nudge tick seeds has to survive.
    await upstashPipeline([["SET", lifecycleKey, "v1|L0P0"]]);
    const again = await upstashEval(CONFIG_PATCH_SCRIPT, [configKey, lifecycleKey], ["1", "launch", "1"]);
    expect(again).toBe(0);
    const [packAfterAgain] = await upstashPipeline([["GET", lifecycleKey]]);
    expect(packAfterAgain.result).toBe("v1|L0P0");

    // on -> off -> on is a real transition again: wipe resumes.
    await upstashEval(CONFIG_PATCH_SCRIPT, [configKey, lifecycleKey], ["1", "launch", "0"]);
    const third = await upstashEval(CONFIG_PATCH_SCRIPT, [configKey, lifecycleKey], ["1", "launch", "1"]);
    expect(third).toBe(1);
    const [packAfterThird] = await upstashPipeline([["GET", lifecycleKey]]);
    expect(packAfterThird.result).toBeNull();

    await upstashPipeline([["DEL", configKey, lifecycleKey]]);
  });

  it("CONFIG_PATCH_SCRIPT wipes the release seed only on release off->on, and treats close as lifecycle (#906)", async () => {
    const lifecycleKey = liveKey("announce-release-wipe", "lifecycle");
    const configKey = liveKey("announce-release-wipe", "config");
    const seededKey = liveKey("announce-release-wipe", "seeded");
    await ok([
      ["DEL", configKey, lifecycleKey, seededKey],
      ["SET", lifecycleKey, "v2|L1P0C0A0"],
      ["SET", seededKey, "2026-12-20T10:00:00.000Z"],
    ]);

    // close off->on with launch and pause off: the frozen lifecycle baseline goes.
    expect(await upstashEval(CONFIG_PATCH_SCRIPT, [configKey, lifecycleKey, seededKey], ["1", "close", "1"])).toBe(1);
    const [lifecycle, seededAfterClose] = await ok([["GET", lifecycleKey], ["GET", seededKey]]);
    expect(lifecycle.result).toBeNull();
    expect(seededAfterClose.result).toBe("2026-12-20T10:00:00.000Z");

    // release off->on: the seed marker goes, so the next tick seeds silently.
    await upstashEval(CONFIG_PATCH_SCRIPT, [configKey, lifecycleKey, seededKey], ["1", "release", "1"]);
    const [seededAfterOn] = await ok([["GET", seededKey]]);
    expect(seededAfterOn.result).toBeNull();

    // A save that finds release already on leaves a fresh seed alone.
    await ok([["SET", seededKey, "seeded"]]);
    await upstashEval(CONFIG_PATCH_SCRIPT, [configKey, lifecycleKey, seededKey], ["1", "release", "1"]);
    const [seededAgain] = await ok([["GET", seededKey]]);
    expect(seededAgain.result).toBe("seeded");

    await ok([["DEL", configKey, lifecycleKey, seededKey]]);
  });

  it("RELEASE_SEED_SCRIPT seeds only for the current generation and epoch, and an init seed only once (#906)", async () => {
    const claimsKey = liveKey("announce-release-seed", "claims");
    const seededKey = liveKey("announce-release-seed", "seeded");
    const genKey = liveKey("announce-release-seed", "generation");
    const configKey = liveKey("announce-release-seed", "config");
    const keys = [claimsKey, seededKey, genKey, configKey];
    await ok([
      ["DEL", ...keys],
      ["SET", genKey, "2"],
      ["HSET", configKey, "epoch:release", "1"],
      ["HSET", claimsKey, "a:1", "announced-earlier"],
    ]);
    const at = "2026-12-20T10:00:00.000Z";

    // A tick that read the pre-reset generation, or a pre-disable epoch, writes nothing.
    expect(await upstashEval(RELEASE_SEED_SCRIPT, keys, ["1", at, "epoch:release", "1", "init", "b:1"])).toBe(0);
    expect(await upstashEval(RELEASE_SEED_SCRIPT, keys, ["2", at, "epoch:release", "0", "init", "b:1"])).toBe(0);
    const [stale, staleSeed] = await ok([["HEXISTS", claimsKey, "b:1"], ["GET", seededKey]]);
    expect(Number(stale.result)).toBe(0);
    expect(staleSeed.result).toBeNull();

    // The current one claims without overwriting an existing claim, and marks seeded.
    expect(await upstashEval(RELEASE_SEED_SCRIPT, keys, ["2", at, "epoch:release", "1", "init", "a:1", "b:1"])).toBe(1);
    const [a, b, seeded] = await ok([["HGET", claimsKey, "a:1"], ["HGET", claimsKey, "b:1"], ["GET", seededKey]]);
    expect(a.result).toBe("announced-earlier");
    expect(b.result).toBe(at);
    expect(seeded.result).toBe(at);

    // A second replica's init seed, taken after a release the first baseline
    // did not see, is refused and claims nothing; a silent claim still lands.
    expect(await upstashEval(RELEASE_SEED_SCRIPT, keys, ["2", at, "epoch:release", "1", "init", "c:1"])).toBe(0);
    expect(await upstashEval(RELEASE_SEED_SCRIPT, keys, ["2", at, "epoch:release", "1", "silent", "d:1"])).toBe(1);
    const [c, d] = await ok([["HEXISTS", claimsKey, "c:1"], ["HEXISTS", claimsKey, "d:1"]]);
    expect([Number(c.result), Number(d.result)]).toEqual([0, 1]);

    await ok([["DEL", ...keys]]);
  });

  it("RELEASE_NEXT_SCRIPT writes the next pack only for the current generation and epoch (#906)", async () => {
    const nextKey = liveKey("announce-release-next", "next");
    const genKey = liveKey("announce-release-next", "generation");
    const configKey = liveKey("announce-release-next", "config");
    const keys = [nextKey, genKey, configKey];
    await ok([
      ["DEL", ...keys],
      ["SET", genKey, "2"],
      ["HSET", configKey, "epoch:release", "1"],
    ]);
    expect(await upstashEval(RELEASE_NEXT_SCRIPT, keys, ["1", "epoch:release", "1", "0:none"])).toBe(0);
    expect(await upstashEval(RELEASE_NEXT_SCRIPT, keys, ["2", "epoch:release", "0", "0:none"])).toBe(0);
    const [stale] = await ok([["GET", nextKey]]);
    expect(stale.result).toBeNull();
    expect(await upstashEval(RELEASE_NEXT_SCRIPT, keys, ["2", "epoch:release", "1", "3:123"])).toBe(1);
    const [fresh] = await ok([["GET", nextKey]]);
    expect(fresh.result).toBe("3:123");
    await ok([["DEL", ...keys]]);
  });

  it("CLAIM_LEDGER_AND_ENQUEUE_SCRIPT in 'all' mode claims nothing when any field is taken (#906)", async () => {
    const ledgerKey = liveKey("announce-release-all", "ledger");
    const outboxKey = liveKey("announce-release-all", "outbox");
    const configKey = liveKey("announce-release-all", "config");
    const genKey = liveKey("announce-release-all", "generation");
    const keys = [ledgerKey, outboxKey, configKey, genKey];
    await ok([
      ["DEL", ...keys],
      ["HSET", configKey, "release", "1"],
      ["HSET", ledgerKey, "a:1", "claimed-by-another-replica"],
    ]);
    const claim = (id: string, fields: string[], mode: string[]) =>
      upstashEval(CLAIM_LEDGER_AND_ENQUEUE_SCRIPT, keys, [
        String(fields.length), "0", "2026-12-20T10:00:00.000Z", ...fields, id, "{}", "release", "epoch:release", "0", ...mode,
      ]);
    expect(await claim("overlap", ["a:1", "b:1"], ["all"])).toBe(0);
    const [b, entry] = await ok([["HEXISTS", ledgerKey, "b:1"], ["HEXISTS", outboxKey, "overlap"]]);
    expect([Number(b.result), Number(entry.result)]).toEqual([0, 0]);
    // Without the mode (the marks), the new field is claimed as before.
    expect(await claim("marks", ["a:1", "b:1"], [])).toBe(1);
    await ok([["DEL", ...keys]]);
  });

  it("CONFIG_PATCH_SCRIPT never wipes on a save that does not touch lifecycle (interleaved saves)", async () => {
    const lifecycleKey = liveKey("announce-interleave", "lifecycle");
    const configKey = liveKey("announce-interleave", "config");
    await upstashPipeline([
      ["DEL", configKey, lifecycleKey],
      ["HSET", configKey, "launch", "0"],
      ["SET", lifecycleKey, "v1|L0P0"],
    ]);

    // Save A takes lifecycle off->on and seeds the baseline via its nudge
    // tick; save B, written concurrently from the same stale read, must
    // find launch already ON and leave the seed alone.
    const saveA = await upstashEval(CONFIG_PATCH_SCRIPT, [configKey, lifecycleKey], ["1", "launch", "1"]);
    expect(saveA).toBe(1);
    await upstashPipeline([["SET", lifecycleKey, "v1|L0P0"]]);
    const saveB = await upstashEval(CONFIG_PATCH_SCRIPT, [configKey, lifecycleKey], ["1", "launch", "1"]);
    expect(saveB).toBe(0);
    const [seeded] = await upstashPipeline([["GET", lifecycleKey]]);
    expect(seeded.result).toBe("v1|L0P0");

    await upstashPipeline([["DEL", configKey, lifecycleKey]]);
  });

  it("WEBHOOK_TARGET_SCRIPT reads the URL and generation as one coherent snapshot across a clear/re-arm", async () => {
    const oldUrl = "https://discord.com/api/webhooks/1/retired";
    const newUrl = "https://discord.com/api/webhooks/2/current";
    await upstashPipeline([
      ["DEL", TARGET_URL_KEY, TARGET_GEN_KEY],
      ["SET", TARGET_URL_KEY, oldUrl],
      ["SET", TARGET_GEN_KEY, "0"],
    ]);

    // Each rotation clears the webhook (generation++ and URL delete, one
    // EVAL) then arms a new URL. Racing the reader against that must only
    // ever yield a state Redis actually held: the old pair, no URL with the
    // advanced generation, or a new URL with that generation — never the
    // retired URL carrying a newer generation.
    const rotations = Array.from({ length: 25 }, async (_, i) => {
      const [target] = await Promise.all([
        upstashEval(WEBHOOK_TARGET_SCRIPT, [TARGET_URL_KEY, TARGET_GEN_KEY], []) as Promise<[string, string]>,
        (async () => {
          await upstashEval(WEBHOOK_CLEAR_SCRIPT, [TARGET_URL_KEY, TARGET_GEN_KEY], []);
          await upstashPipeline([["SET", TARGET_URL_KEY, `${newUrl}-${i}`]]);
        })(),
      ]);
      return target;
    });
    const results = await Promise.all(rotations);
    for (const [url, generation] of results) {
      if (url === oldUrl) {
        expect(generation).toBe("0");
      } else if (url.startsWith(newUrl)) {
        expect(Number(generation)).toBeGreaterThan(0);
      } else {
        expect(url).toBe("");
        expect(Number(generation)).toBeGreaterThan(0);
      }
    }
  });

  it("STATE_CAS_ENQUEUE_SCRIPT refuses a stale observation BEFORE advancing the pack", async () => {
    const stateKey = liveKey("announce-cas-enq", "state");
    const seqKey = liveKey("announce-cas-enq", "seq");
    const boxKey = liveKey("announce-cas-enq", "box");
    const cfgKey = liveKey("announce-cas-enq", "config");
    const genKey = liveKey("announce-cas-enq", "generation");
    const keys = [stateKey, seqKey, boxKey, cfgKey, genKey];
    const entry = JSON.stringify({
      kind: "launch",
      payload: { embeds: [] },
      at: new Date().toISOString(),
      seq: -1,
      n: 0,
      status: "pending",
      webhookGeneration: 5,
      kindEpoch: 4,
    });
    const fresh = ["v1|L0P0", "v1|L1P0", new Date().toISOString(), "1", `${RUN}-enq-launch`, entry, "launch", "epoch:launch", "4", "5", "1"];

    await upstashPipeline([
      ["DEL", stateKey, seqKey, boxKey, cfgKey, genKey],
      ["SET", stateKey, "v1|L0P0"],
      ["SET", genKey, "5"],
      ["HSET", cfgKey, "launch", "1", "epoch:launch", "4"],
    ]);

    // Stale kind epoch: the switch was disabled and re-enabled after this
    // observation's config read. Validation must refuse BEFORE the swap —
    // otherwise the swap consumes the edge and the enqueue check then drops
    // the entry, so the notice is lost while a later resume still fires.
    const staleEpoch = await upstashEval(STATE_CAS_ENQUEUE_SCRIPT, keys, [
      "v1|L0P0", "v1|L1P0", new Date().toISOString(), "1",
      `${RUN}-enq-epoch`, entry, "launch", "epoch:launch", "3", "5", "1",
    ]);
    expect((staleEpoch as number[])[0]).toBe(0);

    // Stale webhook generation: the webhook rotated after this observation.
    const staleGeneration = await upstashEval(STATE_CAS_ENQUEUE_SCRIPT, keys, [
      "v1|L0P0", "v1|L1P0", new Date().toISOString(), "1",
      `${RUN}-enq-gen`, entry, "launch", "epoch:launch", "4", "4", "1",
    ]);
    expect((staleGeneration as number[])[0]).toBe(0);

    // Switch turned off after the observation.
    await upstashPipeline([["HSET", cfgKey, "launch", "0"]]);
    const disabled = await upstashEval(STATE_CAS_ENQUEUE_SCRIPT, keys, fresh);
    expect((disabled as number[])[0]).toBe(0);
    await upstashPipeline([["HSET", cfgKey, "launch", "1"]]);

    // Nothing moved: the pack still holds the observed value, the seq was
    // not bumped, and no half-written entry landed.
    const [pack, seq, box] = await upstashPipeline([
      ["GET", stateKey],
      ["GET", seqKey],
      ["HGETALL", boxKey],
    ]);
    expect(pack.result).toBe("v1|L0P0");
    expect(seq.result).toBeNull();
    expect(box.result).toEqual([]);

    // A current observation wins the swap AND writes the entry atomically.
    const accepted = await upstashEval(STATE_CAS_ENQUEUE_SCRIPT, keys, fresh);
    const arr = accepted as [number, number, string, number];
    expect(arr[0]).toBe(1);
    expect(arr[3]).toBe(1);
    const [pack2, box2] = await upstashPipeline([["GET", stateKey], ["HGET", boxKey, `${RUN}-enq-launch`]]);
    expect(pack2.result).toBe("v1|L1P0");
    // The write replaced the "-1" placeholder with the sequence this CAS
    // committed — delivery order must follow the transition, not a clock.
    const storedLaunch = JSON.parse(box2.result as string);
    expect(storedLaunch.seq).toBe(arr[1]);
    expect({ ...storedLaunch, seq: -1 }).toEqual(JSON.parse(entry));

    // A disabled edge captured as OFF still fences the CAS: if the switch is
    // turned ON before the write, the observation is stale and must lose —
    // otherwise the entry-free swap would consume the launch silently.
    await upstashPipeline([
      ["DEL", boxKey, seqKey],
      ["SET", stateKey, "v1|L0P0"],
      ["SET", genKey, "5"],
      ["HSET", cfgKey, "launch", "1", "epoch:launch", "4"],
    ]);
    const capturedOff = ["v1|L0P0", "v1|L1P0", new Date().toISOString(), "1", `${RUN}-enq-off`, entry, "launch", "epoch:launch", "4", "5", "0"];
    const enabledDuringRead = await upstashEval(STATE_CAS_ENQUEUE_SCRIPT, keys, capturedOff);
    expect((enabledDuringRead as number[])[0]).toBe(0);
    const [packAfterOff, boxAfterOff] = await upstashPipeline([["GET", stateKey], ["HGETALL", boxKey]]);
    expect(packAfterOff.result).toBe("v1|L0P0");
    expect(boxAfterOff.result).toEqual([]);

    // Captured OFF and still OFF: the CAS wins and writes NOTHING — the edge
    // is consumed silently, exactly as a disabled switch must behave.
    await upstashPipeline([["HSET", cfgKey, "launch", "0"]]);
    const silent = await upstashEval(STATE_CAS_ENQUEUE_SCRIPT, keys, capturedOff);
    const silentArr = silent as [number, number, string, number];
    expect(silentArr[0]).toBe(1);
    expect(silentArr[3]).toBe(0);
    const [packSilent, boxSilent] = await upstashPipeline([["GET", stateKey], ["HGETALL", boxKey]]);
    expect(packSilent.result).toBe("v1|L1P0");
    expect(boxSilent.result).toEqual([]);

    await upstashPipeline([["DEL", stateKey, seqKey, boxKey, cfgKey, genKey]]);
  });

  it("a delayed observer that captured (pack, rev) before a pause/resume cycle loses both CAS paths", async () => {
    const stateKey = liveKey("announce-cas-rev", "state");
    const seqKey = liveKey("announce-cas-rev", "seq");
    const revKey = liveKey("announce-cas-rev", "rev");
    const boxKey = liveKey("announce-cas-rev", "box");
    const cfgKey = liveKey("announce-cas-rev", "config");
    const genKey = liveKey("announce-cas-rev", "generation");

    // The pack returns to the value the stale observer saw (pause then
    // resume), but the revision has moved on.
    await upstashPipeline([
      ["DEL", stateKey, seqKey, revKey, boxKey, cfgKey, genKey],
      ["SET", stateKey, "v1|L1P0"],
      ["SET", revKey, "3"],
      ["SET", genKey, "0"],
      ["HSET", cfgKey, "launch", "1", "epoch:launch", "0"],
    ]);

    const plain = (await upstashEval(
      STATE_CAS_SCRIPT,
      [stateKey, seqKey, revKey],
      ["v1|L1P0", "v1|L0P0", "1"],
    )) as [number, number, string];
    expect(plain[0]).toBe(0);

    const enqueued = (await upstashEval(
      STATE_CAS_ENQUEUE_SCRIPT,
      [stateKey, seqKey, boxKey, cfgKey, genKey, revKey],
      ["v1|L1P0", "v1|L0P0", new Date().toISOString(), "0", "1"],
    )) as [number, number, string, number];
    expect(enqueued[0]).toBe(0);

    const [pack, seq, rev, box] = await upstashPipeline([
      ["GET", stateKey],
      ["GET", seqKey],
      ["GET", revKey],
      ["HGETALL", boxKey],
    ]);
    expect(pack.result).toBe("v1|L1P0");
    expect(seq.result).toBeNull();
    expect(rev.result).toBe("3");
    expect(box.result).toEqual([]);

    await upstashPipeline([["DEL", stateKey, seqKey, revKey, boxKey, cfgKey, genKey]]);
  });

  it("STATE_CAS_RECONCILE_SCRIPT returns 3 and leaves the pack alone when the webhook appeared", async () => {
    const stateKey = liveKey("announce-cas-rec", "state");
    const seqKey = liveKey("announce-cas-rec", "seq");
    const revKey = liveKey("announce-cas-rec", "rev");
    const webhookKey = liveKey("announce-cas-rec", "webhook");

    await upstashPipeline([
      ["DEL", stateKey, seqKey, revKey, webhookKey],
      ["SET", stateKey, "v2|L0P0C0A0"],
      ["SET", revKey, "4"],
      ["SET", webhookKey, "https://discord.com/api/webhooks/1/token"],
    ]);

    const res = (await upstashEval(
      STATE_CAS_RECONCILE_SCRIPT,
      [stateKey, seqKey, revKey, webhookKey],
      ["v2|L0P0C0A0", "v2|L1P0C0A0", "4"],
    )) as [number, number, string];
    expect(res[0]).toBe(3);

    const [pack, seq, rev] = await upstashPipeline([
      ["GET", stateKey],
      ["GET", seqKey],
      ["GET", revKey],
    ]);
    expect(pack.result).toBe("v2|L0P0C0A0");
    expect(seq.result).toBeNull();
    expect(rev.result).toBe("4");

    await upstashPipeline([["DEL", stateKey, seqKey, revKey, webhookKey]]);
  });

  it("SET_ANNOUNCE_COOLDOWN_SCRIPT keeps the LATEST deadline when a shorter one arrives last", async () => {
    const key = liveKey("announce-cooldown", "deadline");
    await upstashPipeline([["DEL", key]]);
    const now = Date.now();
    const longUntil = now + 60_000;
    const shortUntil = now + 5_000;

    await upstashEval(SET_ANNOUNCE_COOLDOWN_SCRIPT, [key], [String(longUntil), String(now)]);
    // Another replica's 429 carries a shorter restriction and writes after:
    // it must not shorten the deadline already parked, or delivery would
    // resume before the stricter restriction ends.
    await upstashEval(SET_ANNOUNCE_COOLDOWN_SCRIPT, [key], [String(shortUntil), String(now)]);

    const [deadline, ttl] = await upstashPipeline([["GET", key], ["PTTL", key]]);
    expect(deadline.result).toBe(String(longUntil));
    expect(Number(ttl.result)).toBeGreaterThan(40_000);

    // The other order still extends: a longer deadline arriving last wins.
    const longerUntil = now + 90_000;
    await upstashEval(SET_ANNOUNCE_COOLDOWN_SCRIPT, [key], [String(longerUntil), String(now)]);
    const [extended] = await upstashPipeline([["GET", key]]);
    expect(extended.result).toBe(String(longerUntil));

    await upstashPipeline([["DEL", key]]);
  });
});
