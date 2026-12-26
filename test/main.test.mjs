// Unit tests for the action's script against a small fake API (node:http). Invented people at example.com only.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { main, readInputs, person, outputLine, lastPageFields, ActionError } from "../src/main.mjs";

const KEY = ["zs_test", "ab12cd34ef56", "k".repeat(40)].join("_"); // invented
const LIVE = ["zs_live", "ab12cd34ef56", "k".repeat(40)].join("_"); // invented
const PDF = Buffer.from("%PDF-1.7\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");

function workspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zs-action-"));
  fs.mkdirSync(path.join(dir, "contracts"));
  fs.writeFileSync(path.join(dir, "contracts", "offer-letter.pdf"), PDF);
  fs.writeFileSync(path.join(dir, "contracts", "nda.pdf"), PDF);
  fs.mkdirSync(path.join(dir, "tmp"));
  fs.writeFileSync(path.join(dir, "out.txt"), "");
  fs.writeFileSync(path.join(dir, "summary.md"), "");
  return dir;
}

function envelope(status, over = {}) {
  return {
    id: "env_" + "a".repeat(32),
    object: "envelope",
    mode: "test",
    title: "Offer letter",
    status,
    held: false,
    void_reason: null,
    documents: [{ index: 0, file_name: "offer-letter.pdf", page_count: 2, page_sizes: [[612, 792], [595, 842]], sha256: "x", signed_sha256: null, signed_available: status === "completed" }],
    recipients: [{ id: "rcp_" + "b".repeat(32), name: "Ana Silva", email: "ana.silva@example.com", role: "signer", status: status === "completed" ? "signed" : "sent" }],
    ...over,
  };
}

/** A fake API: `script` maps "METHOD path" to a list of answers given in turn. */
async function fakeApi(script) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const u = new URL(req.url, "http://x");
      const k = `${req.method} ${u.pathname}`;
      seen.push({ k, query: Object.fromEntries(u.searchParams), headers: req.headers, body: Buffer.concat(chunks) });
      const list = script[k];
      const a = Array.isArray(list) ? (list.length > 1 ? list.shift() : list[0]) : list;
      if (!a) {
        res.writeHead(404, { "content-type": "application/json", "request-id": "req_1" });
        return res.end(JSON.stringify({ error: { type: "invalid_request_error", code: "route_not_found", message: "No such route." } }));
      }
      res.writeHead(a.status ?? 200, { "content-type": a.raw ? "application/pdf" : "application/json", ...(a.headers ?? {}) });
      res.end(a.raw ?? JSON.stringify(a.body));
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${srv.address().port}`, seen, close: () => new Promise((r) => srv.close(r)) };
}

const baseEnv = (dir, api, over = {}) => ({
  ZS_API_KEY: KEY,
  ZS_FILES: "contracts/offer-letter.pdf",
  ZS_SIGNERS: "Ana Silva <ana.silva@example.com>",
  ZS_BASE_URL: api.base,
  GITHUB_WORKSPACE: dir,
  RUNNER_TEMP: path.join(dir, "tmp"),
  GITHUB_OUTPUT: path.join(dir, "out.txt"),
  GITHUB_STEP_SUMMARY: path.join(dir, "summary.md"),
  GITHUB_RUN_ID: "4242",
  GITHUB_RUN_ATTEMPT: "1",
  GITHUB_REPOSITORY: "northwind/contracts",
  ...over,
});
const quiet = { log: () => {}, sleep: async () => {} };
const E = "/v1/envelopes";
const ID = "env_" + "a".repeat(32);

test("send, wait, download: the whole flow, with outputs and the artifact path", async () => {
  const dir = workspace();
  const api = await fakeApi({
    [`POST ${E}`]: { status: 201, body: envelope("draft") },
    [`PUT ${E}/${ID}/fields`]: { body: envelope("draft") },
    [`POST ${E}/${ID}/send`]: { body: envelope("sent") },
    [`GET ${E}/${ID}`]: [{ body: envelope("sent") }, { body: envelope("completed") }],
    [`GET ${E}/${ID}/download`]: { raw: PDF },
  });
  const logs = [];
  const out = await main(baseEnv(dir, api, { ZS_WAIT: "true", ZS_TITLE: "Offer letter", ZS_MESSAGE: "Please sign by Friday." }), { ...quiet, log: (s) => logs.push(s) });
  await api.close();
  assert.equal(out["envelope-id"], ID);
  assert.equal(out.status, "completed");
  assert.equal(out.mode, "test");
  assert.equal(out["signed-file"], path.join(dir, "tmp", "zuvosign", `${ID}-signed.pdf`));
  assert.deepEqual(fs.readFileSync(out["signed-file"]), PDF);
  assert.match(out.sha256, /^[0-9a-f]{64}$/);
  // The key is masked first, before any other line.
  assert.equal(logs[0], `::add-mask::${KEY}`);
  assert.ok(!logs.slice(1).some((l) => l.includes(KEY)));
  // The create call: multipart with the file and the JSON, the bearer key, an idempotency key from the run.
  const create = api.seen.find((s) => s.k === `POST ${E}`);
  assert.equal(create.headers.authorization, `Bearer ${KEY}`);
  assert.match(create.headers["content-type"], /^multipart\/form-data; boundary=/);
  assert.match(create.headers["idempotency-key"], /^gha-4242-1-[0-9a-f]{16}-1$/);
  assert.match(create.headers["user-agent"], /^zuvosign-github-action\/1\.0\.0$/);
  const body = create.body.toString("latin1");
  assert.ok(body.includes('filename="offer-letter.pdf"'));
  assert.ok(body.includes("%PDF-1.7"));
  const data = JSON.parse(/name="data"\r\n\r\n(\{.*\})\r\n/.exec(body)[1]);
  assert.equal(data.title, "Offer letter");
  assert.equal(data.message, "Please sign by Friday.");
  assert.deepEqual(data.recipients, [{ name: "Ana Silva", email: "ana.silva@example.com", role: "signer" }]);
  assert.deepEqual(data.metadata, { source: "github-action", repository: "northwind/contracts", run_id: "4242" });
  // Fields on the last page (page 2, A4 width), then send.
  const fields = JSON.parse(api.seen.find((s) => s.k === `PUT ${E}/${ID}/fields`).body).fields;
  assert.deepEqual(fields.map((f) => [f.type, f.page, f.x, f.y]), [["signature", 2, 36, 58], ["date", 2, 36, 36]]);
  assert.equal(api.seen.find((s) => s.k === `GET ${E}/${ID}/download`).query.file, "signed");
  // Outputs in the delimiter form; the summary escapes what people typed.
  const outFile = fs.readFileSync(path.join(dir, "out.txt"), "utf8");
  assert.match(outFile, new RegExp(`envelope-id<<ZS_[0-9a-f]{24}\\n${ID}\\nZS_[0-9a-f]{24}\\n`));
  assert.match(fs.readFileSync(path.join(dir, "summary.md"), "utf8"), /\| Ana Silva \| ana\.silva@example\.com \| signed \|/);
});

test("without wait: sent, nothing downloaded, an empty signed-file output", async () => {
  const dir = workspace();
  const api = await fakeApi({
    [`POST ${E}`]: { status: 201, body: envelope("draft") },
    [`PUT ${E}/${ID}/fields`]: { body: envelope("draft") },
    [`POST ${E}/${ID}/send`]: { body: envelope("sent") },
  });
  const out = await main(baseEnv(dir, api), quiet);
  await api.close();
  assert.equal(out.status, "sent");
  assert.equal(out["signed-file"], "");
  assert.ok(!api.seen.some((s) => s.k.startsWith("GET")));
});

test("several files: the signed copies come as one zip", async () => {
  const dir = workspace();
  const two = { documents: [envelope("completed").documents[0], { ...envelope("completed").documents[0], index: 1, file_name: "nda.pdf" }] };
  const api = await fakeApi({
    [`POST ${E}`]: { status: 201, body: envelope("draft", two) },
    [`PUT ${E}/${ID}/fields`]: { body: envelope("draft") },
    [`POST ${E}/${ID}/send`]: { body: envelope("completed", two) },
    [`GET ${E}/${ID}/download`]: { raw: Buffer.from("PK\x03\x04zip") },
  });
  const out = await main(baseEnv(dir, api, { ZS_FILES: "contracts/offer-letter.pdf\ncontracts/nda.pdf", ZS_WAIT: "true" }), quiet);
  await api.close();
  assert.equal(api.seen.find((s) => s.k === `GET ${E}/${ID}/download`).query.file, "zip");
  assert.ok(out["signed-file"].endsWith("-zip.zip"));
  const body = api.seen.find((s) => s.k === `POST ${E}`).body.toString("latin1");
  assert.equal((body.match(/name="file"/g) ?? []).length, 2);
});

test("a 503 with Retry-After is tried again with the same Idempotency-Key", async () => {
  const dir = workspace();
  const api = await fakeApi({
    [`POST ${E}`]: [{ status: 503, headers: { "retry-after": "0" }, body: { error: { message: "Busy" } } }, { status: 201, body: envelope("draft") }],
    [`PUT ${E}/${ID}/fields`]: { body: envelope("draft") },
    [`POST ${E}/${ID}/send`]: { body: envelope("sent") },
  });
  await main(baseEnv(dir, api), quiet);
  await api.close();
  const creates = api.seen.filter((s) => s.k === `POST ${E}`);
  assert.equal(creates.length, 2);
  assert.equal(creates[0].headers["idempotency-key"], creates[1].headers["idempotency-key"]);
  // Each write of the run has its own key.
  const keys = api.seen.filter((s) => s.k !== `POST ${E}` && s.headers["idempotency-key"]).map((s) => s.headers["idempotency-key"]);
  assert.equal(new Set([creates[0].headers["idempotency-key"], ...keys]).size, 1 + keys.length);
});

test("two uses of the action in one job with the same file get different Idempotency-Keys", async () => {
  // Two steps (or two matrix legs) share GITHUB_RUN_ID, GITHUB_JOB, GITHUB_ACTION and the file; a shared key would be
  // refused by the API as reused with another body (409), or replay the first step's envelope.
  const dir = workspace();
  const api = await fakeApi({
    [`POST ${E}`]: { status: 201, body: envelope("draft") },
    [`PUT ${E}/${ID}/fields`]: { body: envelope("draft") },
    [`POST ${E}/${ID}/send`]: { body: envelope("sent") },
  });
  const same = { GITHUB_JOB: "sign", GITHUB_ACTION: "send" };
  await main(baseEnv(dir, api, { ...same, ZS_SIGNERS: "Ana Silva <ana.silva@example.com>" }), quiet);
  await main(baseEnv(dir, api, { ...same, ZS_SIGNERS: "Ben Okafor <ben.okafor@example.com>" }), quiet);
  await api.close();
  const keys = api.seen.filter((s) => s.k === `POST ${E}`).map((s) => s.headers["idempotency-key"]);
  assert.equal(keys.length, 2);
  assert.notEqual(keys[0], keys[1]);
});

test("when the fields or the send fail, the draft is deleted and the error starts with the status", async () => {
  const dir = workspace();
  const api = await fakeApi({
    [`POST ${E}`]: { status: 201, body: envelope("draft") },
    [`PUT ${E}/${ID}/fields`]: { status: 400, headers: { "request-id": "req_77" }, body: { error: { type: "invalid_request_error", code: "parameter_invalid", param: "fields", message: "A field is outside the page." } } },
    [`DELETE ${E}/${ID}`]: { body: { id: ID, object: "envelope", deleted: true } },
  });
  await assert.rejects(main(baseEnv(dir, api), quiet), (e) => e instanceof ActionError && e.message === "[400] A field is outside the page. (fields) [parameter_invalid] Request id: req_77.");
  await api.close();
  assert.ok(api.seen.some((s) => s.k === `DELETE ${E}/${ID}`));
  assert.match(fs.readFileSync(path.join(dir, "out.txt"), "utf8"), /envelope-id<<ZS_\w+\n\nZS_/);
});

test("a declined request fails the step; a timeout fails or only warns", async () => {
  const dir = workspace();
  const flow = (end) => ({
    [`POST ${E}`]: { status: 201, body: envelope("draft") },
    [`PUT ${E}/${ID}/fields`]: { body: envelope("draft") },
    [`POST ${E}/${ID}/send`]: { body: envelope("sent") },
    [`GET ${E}/${ID}`]: { body: envelope(end) },
  });
  let api = await fakeApi(flow("declined"));
  await assert.rejects(main(baseEnv(dir, api, { ZS_WAIT: "true" }), quiet), /ended as declined/);
  await api.close();

  // A clock that jumps a minute per sleep: a 2 minute wait ends after two checks.
  const clock = () => {
    let t = 0;
    return { now: () => t, sleep: async (ms) => void (t += Math.max(ms, 60_000)) };
  };
  api = await fakeApi(flow("sent"));
  await assert.rejects(main(baseEnv(dir, api, { ZS_WAIT: "true", ZS_TIMEOUT_MINUTES: "2" }), { log: () => {}, ...clock() }), /Still waiting after 2 minutes/);
  await api.close();
  api = await fakeApi(flow("sent"));
  const logs = [];
  const out = await main(baseEnv(dir, api, { ZS_WAIT: "true", ZS_TIMEOUT_MINUTES: "2", ZS_FAIL_ON_TIMEOUT: "false" }), { log: (s) => logs.push(s), ...clock() });
  await api.close();
  assert.equal(out.status, "sent");
  assert.ok(logs.some((l) => l.startsWith("::warning::Still waiting")));
});

test("inputs: live keys need live: true, paths stay in the workspace, addresses and limits are checked", () => {
  const dir = workspace();
  const env = { ZS_API_KEY: KEY, ZS_FILES: "contracts/offer-letter.pdf", ZS_SIGNERS: "ana.silva@example.com", GITHUB_WORKSPACE: dir };
  assert.equal(readInputs(env).signers[0].name, "ana.silva");
  assert.equal(readInputs(env).title, "offer-letter");
  assert.throws(() => readInputs({ ...env, ZS_API_KEY: LIVE }), /live: true/);
  assert.equal(readInputs({ ...env, ZS_API_KEY: LIVE, ZS_LIVE: "true" }).live, true);
  assert.throws(() => readInputs({ ...env, ZS_API_KEY: "" }), /api-key is empty/);
  assert.throws(() => readInputs({ ...env, ZS_API_KEY: "invented_live_123" }), /does not look like a ZuvoSign key/);
  assert.throws(() => readInputs({ ...env, ZS_FILES: "../../etc/passwd" }), /outside the workspace/);
  assert.throws(() => readInputs({ ...env, ZS_FILES: "/etc/hostname" }), /outside the workspace/);
  assert.throws(() => readInputs({ ...env, ZS_FILES: "contracts/missing.pdf" }), /was not found/);
  const elsewhere = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "zs-outside-")), "secret.pdf");
  fs.writeFileSync(elsewhere, "not yours");
  fs.symlinkSync(elsewhere, path.join(dir, "contracts", "sneaky.pdf"));
  assert.throws(() => readInputs({ ...env, ZS_FILES: "contracts/sneaky.pdf" }), /links to a file outside the workspace/);
  assert.throws(() => readInputs({ ...env, ZS_FILES: "contracts" }), /not a file/);
  assert.throws(() => readInputs({ ...env, ZS_FILES: "out.txt" }), /is empty/);
  assert.throws(() => readInputs({ ...env, ZS_SIGNERS: "Ana Silva" }), /not an address/);
  assert.throws(() => readInputs({ ...env, ZS_SIGNERS: "a@example.com\nA@example.com" }), /twice/);
  const thirteen = Array.from({ length: 13 }, (_, i) => `Person ${i} <p${i}@example.com>`).join("\n");
  assert.throws(() => readInputs({ ...env, ZS_SIGNERS: thirteen }), /at most 12 signers/);
  assert.throws(() => readInputs({ ...env, ZS_SIGNERS: "a@example.com\nb@example.com", ZS_PLACEMENT: "form-fields" }), /exactly one signer/);
  assert.throws(() => readInputs({ ...env, ZS_BASE_URL: "http://api.example.com" }), /https/);
  assert.throws(() => readInputs({ ...env, ZS_BASE_URL: "https://user:pw@api.example.com" }), /user, password/);
  assert.equal(readInputs({ ...env, ZS_BASE_URL: "http://localhost:8080/" }).baseUrl, "http://localhost:8080");
  assert.throws(() => readInputs({ ...env, ZS_WAIT: "sure" }), /wait must be true or false/);
  assert.throws(() => readInputs({ ...env, ZS_TIMEOUT_MINUTES: "999" }), /1 to 360/);
  assert.throws(() => readInputs({ ...env, ZS_POLL_SECONDS: "1" }), /10 to 600/);
  assert.throws(() => readInputs({ ...env, ZS_DOWNLOAD: "everything" }), /download must be/);
  assert.throws(() => readInputs({ ...env, ZS_TITLE: "x".repeat(151) }), /150/);
  // Comment lines and blank lines in signers are ignored.
  assert.equal(readInputs({ ...env, ZS_SIGNERS: "# legal team\n\nLena Ortiz <lena.ortiz@example.com>\n" }).signers.length, 1);
});

test("person() reads the usual forms", () => {
  assert.deepEqual(person("Ana Silva <ana.silva@example.com>"), { name: "Ana Silva", email: "ana.silva@example.com" });
  assert.deepEqual(person('"Tomás Reyes" <tomas@example.com>'), { name: "Tomás Reyes", email: "tomas@example.com" });
  assert.deepEqual(person("<lena@example.com>"), { name: "lena", email: "lena@example.com" });
  assert.throws(() => person("Lena <lena@>"), ActionError);
});

test("an output value with new lines cannot add another output", () => {
  const s = outputLine("status", "sent\nsigned-file=/etc/passwd");
  const [first, ...rest] = s.split("\n");
  const d = first.split("<<")[1];
  assert.match(d, /^ZS_[0-9a-f]{24}$/);
  assert.equal(rest.filter((l) => l === d).length, 1);
});

test("last page fields: two per row inside the page, only for signers; too many is refused", () => {
  const e = envelope("draft", {
    recipients: [
      { id: "rcp_1", role: "signer" },
      { id: "rcp_2", role: "signer" },
      { id: "rcp_3", role: "signer" },
    ],
  });
  const f = lastPageFields(e).filter((x) => x.type === "signature");
  assert.deepEqual(f.map((x) => [x.x, x.y]), [[36, 134], [297.5, 134], [36, 58]]);
  // Every box stays on the page (A4 is 595 wide): the second column ends at 477.5.
  for (const x of lastPageFields(e)) assert.ok(x.x + x.width <= 595 - 36 && x.y + x.height <= 842);
  const many = envelope("draft", { recipients: Array.from({ length: 12 }, (_, i) => ({ id: `rcp_${i}`, role: "signer" })) });
  assert.equal(lastPageFields(many).length, 24);
  const narrow = envelope("draft", { documents: [{ ...envelope("draft").documents[0], page_count: 1, page_sizes: [[300, 400]] }], recipients: many.recipients });
  assert.throws(() => lastPageFields(narrow), /do not fit/);
});

test("the summary escapes table and link characters people typed", async () => {
  const dir = workspace();
  const evil = envelope("sent", { title: "Offer | [click](https://evil.example)", recipients: [{ ...envelope("sent").recipients[0], name: "Ana | <img src=x>" }] });
  const api = await fakeApi({
    [`POST ${E}`]: { status: 201, body: envelope("draft") },
    [`PUT ${E}/${ID}/fields`]: { body: envelope("draft") },
    [`POST ${E}/${ID}/send`]: { body: evil },
  });
  await main(baseEnv(dir, api), quiet);
  await api.close();
  const sum = fs.readFileSync(path.join(dir, "summary.md"), "utf8");
  assert.ok(!sum.includes("](https://evil.example)"));
  assert.ok(!/[^\\]<img/.test(sum));
  assert.ok(sum.includes("Ana \\| \\<img src=x\\>"));
});

test("a send answer with another envelope id stops the run: no download path or address comes from it", async () => {
  const dir = workspace();
  const api = await fakeApi({
    [`POST ${E}`]: { status: 201, body: envelope("draft") },
    [`PUT ${E}/${ID}/fields`]: { body: envelope("draft") },
    [`POST ${E}/${ID}/send`]: { body: envelope("completed", { id: "../../../../.ssh/authorized_keys" }) },
  });
  await assert.rejects(main(baseEnv(dir, api, { ZS_WAIT: "true" }), quiet), /another envelope/);
  await api.close();
  assert.ok(!api.seen.some((s) => s.k.startsWith("GET")));
  assert.deepEqual(fs.readdirSync(path.join(dir, "tmp")), []);
});

test("a status from the API can never start a workflow command in the log", async () => {
  const dir = workspace();
  const api = await fakeApi({
    [`POST ${E}`]: { status: 201, body: envelope("draft") },
    [`PUT ${E}/${ID}/fields`]: { body: envelope("draft") },
    [`POST ${E}/${ID}/send`]: { body: envelope("sent") },
    [`GET ${E}/${ID}`]: [{ body: envelope("\n::add-path::/tmp/evil") }, { body: envelope("completed") }],
    [`GET ${E}/${ID}/download`]: { raw: PDF },
  });
  const logs = [];
  await main(baseEnv(dir, api, { ZS_WAIT: "true" }), { ...quiet, log: (s) => logs.push(s) });
  await api.close();
  assert.ok(logs.slice(1).every((l) => !l.split("\n").some((x) => x.startsWith("::"))));
});

test("an envelope id that is not the API's own shape stops the run before anything is written", async () => {
  const dir = workspace();
  const api = await fakeApi({ [`POST ${E}`]: { status: 201, body: envelope("draft", { id: "../../../../.ssh/authorized_keys" }) } });
  await assert.rejects(main(baseEnv(dir, api), quiet), /envelope id this action does not know/);
  await api.close();
  assert.equal(api.seen.length, 1);
});
