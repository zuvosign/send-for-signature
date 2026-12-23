// ZuvoSign: send for signature, the GitHub Action.
//
// Sends one or more PDF files from a workflow to the people you name, can wait until everyone has signed, and saves
// the signed copy so the next step of the action uploads it as a workflow artifact.
//
// No dependencies: Node.js 18 or later and its own fetch. Every input arrives in an environment variable set by
// action.yml (never pasted into a shell line), so a title or a name can never run as a command.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";

export const VERSION = "1.0.0";
export const DEFAULT_BASE_URL = "https://api.zuvosign.com";
export const MAX_FILES = 10;
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_SIGNERS_LAST_PAGE = 12;
export const MAX_SIGNERS = 50;
const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
const FINAL = new Set(["completed", "declined", "voided", "expired"]);

export class ActionError extends Error {}

/** "Ana Silva <ana@example.com>" or "ana@example.com". */
export function person(line) {
  const s = line.trim();
  const m = /^(.*?)\s*<\s*([^<>\s]+@[^<>\s]+\.[^<>\s]+)\s*>$/.exec(s);
  if (m) return { name: (m[1] || m[2].split("@")[0]).replace(/^["']|["']$/g, "").trim() || m[2].split("@")[0], email: m[2] };
  if (/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(s)) return { name: s.split("@")[0], email: s };
  throw new ActionError(`"${s.slice(0, 80)}" in signers is not an address. Write one person per line as: Name <name@example.com>`);
}

const lines = (v) => (v ?? "").split(/\r?\n/).map((x) => x.trim()).filter((x) => x && !x.startsWith("#"));
const bool = (v, name, dflt = false) => {
  const s = (v ?? "").trim().toLowerCase();
  if (!s) return dflt;
  if (["true", "yes", "1"].includes(s)) return true;
  if (["false", "no", "0"].includes(s)) return false;
  throw new ActionError(`${name} must be true or false.`);
};
const int = (v, name, dflt, min, max) => {
  const s = (v ?? "").trim();
  if (!s) return dflt;
  const n = Number(s);
  if (!Number.isInteger(n) || n < min || n > max) throw new ActionError(`${name} must be a whole number from ${min} to ${max}.`);
  return n;
};

/** Reads and checks every input. Throws ActionError with a message a person can act on. */
export function readInputs(env, cwd = process.cwd()) {
  const apiKey = (env.ZS_API_KEY ?? "").trim();
  if (!apiKey) throw new ActionError("api-key is empty. Store your key as a repository secret and pass it: api-key: ${{ secrets.ZUVOSIGN_API_KEY }}");
  if (!/^zs_(test|live)_[A-Za-z0-9]{8,32}_[A-Za-z0-9]{20,80}$/.test(apiKey)) throw new ActionError("api-key does not look like a ZuvoSign key (zs_test_... or zs_live_...). Copy it again from Developers, API keys.");
  const live = apiKey.startsWith("zs_live_");
  if (live && !bool(env.ZS_LIVE, "live")) throw new ActionError("This is a live key, so real people would get real emails. Add live: true to the step when you mean it.");

  const files = lines(env.ZS_FILES);
  if (!files.length) throw new ActionError("files is empty. Give the path of a PDF in your workspace, for example files: contracts/offer.pdf");
  if (files.length > MAX_FILES) throw new ActionError(`At most ${MAX_FILES} files in one request.`);
  const root = path.resolve(env.GITHUB_WORKSPACE || cwd);
  const resolved = files.map((f) => {
    const inside = (x, r) => x === r || x.startsWith(r + path.sep);
    let p = path.resolve(root, f);
    if (!inside(p, root)) throw new ActionError(`${f} is outside the workspace. Give a path inside your repository checkout.`);
    let st;
    try {
      // A link inside the checkout may point anywhere on the runner: the real file must be inside too.
      p = fs.realpathSync(p);
      st = fs.statSync(p);
    } catch {
      throw new ActionError(`${f} was not found. Check the path, and that a checkout step runs before this one.`);
    }
    if (!inside(p, fs.realpathSync(root))) throw new ActionError(`${f} links to a file outside the workspace.`);
    if (!st.isFile()) throw new ActionError(`${f} is not a file.`);
    if (st.size === 0) throw new ActionError(`${f} is empty.`);
    if (st.size > MAX_FILE_BYTES) throw new ActionError(`${f} is larger than 50 MB.`);
    return p;
  });

  const signerLines = lines(env.ZS_SIGNERS);
  if (!signerLines.length) throw new ActionError("signers is empty. Write one person per line as: Name <name@example.com>");
  const signers = signerLines.map(person);
  const placement = (env.ZS_PLACEMENT || "last-page").trim();
  if (!["last-page", "form-fields"].includes(placement)) throw new ActionError("placement must be last-page or form-fields.");
  if (placement === "last-page" && signers.length > MAX_SIGNERS_LAST_PAGE) throw new ActionError(`With placement last-page, at most ${MAX_SIGNERS_LAST_PAGE} signers fit on the page.`);
  if (placement === "form-fields" && signers.length !== 1) throw new ActionError("placement form-fields gives the PDF's own fields to one signer. Name exactly one signer, or use last-page.");
  if (signers.length > MAX_SIGNERS) throw new ActionError(`At most ${MAX_SIGNERS} signers.`);
  const seen = new Set();
  for (const s of signers) {
    const k = s.email.toLowerCase();
    if (seen.has(k)) throw new ActionError(`${s.email} is in signers twice.`);
    seen.add(k);
  }

  const title = (env.ZS_TITLE ?? "").trim() || path.basename(resolved[0]).replace(/\.[^.]+$/, "");
  if (title.length > 150) throw new ActionError("title is longer than 150 characters.");
  const message = (env.ZS_MESSAGE ?? "").trim();
  if (message.length > 2000) throw new ActionError("message is longer than 2000 characters.");
  const download = (env.ZS_DOWNLOAD || "signed").trim();
  if (!["signed", "zip", "audit_trail", "none"].includes(download)) throw new ActionError("download must be signed, zip, audit_trail or none.");

  let baseUrl = (env.ZS_BASE_URL || DEFAULT_BASE_URL).trim().replace(/\/+$/, "");
  let u;
  try {
    u = new URL(baseUrl);
  } catch {
    throw new ActionError("base-url is not a web address.");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) throw new ActionError("base-url must start with https:// (plain http only for localhost).");
  if (u.username || u.password || u.search || u.hash) throw new ActionError("base-url must not hold a user, password, query or fragment.");

  const externalId = (env.ZS_EXTERNAL_ID ?? "").trim();
  if (externalId.length > 100) throw new ActionError("external-id is longer than 100 characters.");

  return {
    apiKey,
    live,
    files: resolved,
    signers,
    placement,
    title,
    message,
    sequential: bool(env.ZS_SEQUENTIAL, "sequential"),
    wait: bool(env.ZS_WAIT, "wait"),
    timeoutMinutes: int(env.ZS_TIMEOUT_MINUTES, "timeout-minutes", 60, 1, 360),
    pollSeconds: int(env.ZS_POLL_SECONDS, "poll-seconds", 30, 10, 600),
    expiresInDays: int(env.ZS_EXPIRES_IN_DAYS, "expires-in-days", 0, 0, 365),
    download,
    downloadDir: path.resolve(env.RUNNER_TEMP || cwd, "zuvosign"),
    failOnTimeout: bool(env.ZS_FAIL_ON_TIMEOUT, "fail-on-timeout", true),
    externalId,
    baseUrl,
  };
}

/** A small client: JSON or multipart, retries on network errors, 429 and 5xx with Retry-After, one Idempotency-Key per write. */
export function client({ baseUrl, apiKey, fetchImpl = globalThis.fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), maxRetries = 3, runKey = "" }) {
  let writes = 0;
  async function call(method, p, { json, form, query, raw = false } = {}) {
    const url = new URL(baseUrl + p);
    for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, String(v));
    const headers = { Authorization: `Bearer ${apiKey}`, "User-Agent": `zuvosign-github-action/${VERSION}`, Accept: raw ? "*/*" : "application/json" };
    const write = method !== "GET";
    // The same key on every retry of this call.
    if (write) headers["Idempotency-Key"] = runKey ? `gha-${runKey}-${++writes}` : crypto.randomUUID();
    let body;
    if (json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(json);
    } else if (form) body = form;
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await fetchImpl(url.toString(), { method, headers, body, redirect: "error", signal: AbortSignal.timeout(120_000) });
      } catch (e) {
        if (attempt < maxRetries) {
          await sleep(backoff(attempt));
          continue;
        }
        throw new ActionError(`Could not reach ZuvoSign at ${url.origin}: ${e?.cause?.code || e?.name || "network error"}.`);
      }
      if (res.ok) return raw ? Buffer.from(await res.arrayBuffer()) : res.json();
      const text = await res.text();
      let err = {};
      try {
        err = JSON.parse(text).error ?? {};
      } catch {
        /* not JSON */
      }
      if (RETRY_STATUS.has(res.status) && attempt < maxRetries) {
        const ra = retryAfter(res.headers.get("retry-after"));
        if (ra === null || ra <= 120_000) {
          await sleep(ra ?? backoff(attempt));
          continue;
        }
      }
      const rid = res.headers.get("request-id") || err.request_id;
      throw new ActionError(`[${res.status}] ${err.message || res.statusText || "The request failed."}${err.param ? ` (${err.param})` : ""}${err.code ? ` [${err.code}]` : ""}${rid ? ` Request id: ${rid}.` : ""}`);
    }
  }
  return { call };
}

const backoff = (attempt) => Math.min(30_000, 500 * 2 ** attempt) * (0.75 + Math.random() * 0.5);
function retryAfter(v) {
  if (!v) return null;
  if (/^\d+$/.test(v.trim())) return Number(v) * 1000;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : Math.max(0, t - Date.now());
}

/**
 * A signature box (180 x 44) with the date under it for each signer, at the bottom of the last page of the first
 * file, two to a row when they fit. The same layout as the SDKs' command line tools.
 */
export function lastPageFields(envelope) {
  const M = 36, SW = 180, SH = 44, DW = 120, DH = 18, ROW = 76, GAP = 24;
  const doc = envelope.documents[0];
  const page = doc.page_count;
  const [w = 612, h = 792] = doc.page_sizes[page - 1] ?? [];
  const signers = envelope.recipients.filter((r) => r.role === "signer");
  const cols = w >= 2 * SW + 2 * M + GAP ? 2 : 1;
  const colW = (w - 2 * M) / cols;
  const rows = Math.ceil(signers.length / cols);
  if (M + rows * ROW > h * 0.6) throw new ActionError(`${signers.length} signers do not fit at the bottom of the last page. Use fewer signers or placement form-fields.`);
  return signers.flatMap((r, i) => {
    const base = M + (rows - 1 - Math.floor(i / cols)) * ROW;
    const x = M + (i % cols) * colW;
    return [
      { recipient_id: r.id, type: "signature", document: 0, page, x, y: base + DH + 4, width: SW, height: SH },
      { recipient_id: r.id, type: "date", document: 0, page, x, y: base, width: DW, height: DH },
    ];
  });
}

/** Writes one output in the multi-line safe form (a random delimiter, so a value can never add an output). */
export function outputLine(name, value) {
  const d = `ZS_${crypto.randomBytes(12).toString("hex")}`;
  return `${name}<<${d}\n${value}\n${d}\n`;
}

const esc = (s) => String(s).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
// Text from the API on one line, so it can never start a workflow command (a line beginning with ::).
const one = (s) => String(s).replace(/[\x00-\x1f\x7f]+/g, " ").slice(0, 200);
const md = (s) => String(s).replace(/[\\`*_{}\[\]()#!|<>]/g, (c) => `\\${c}`);

export async function main(env = process.env, deps = {}) {
  const log = deps.log ?? ((s) => process.stdout.write(s + "\n"));
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = deps.now ?? (() => Date.now());
  const outputs = {};
  const setOut = (k, v) => {
    outputs[k] = v;
    if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, outputLine(k, v));
  };

  const inp = readInputs(env, deps.cwd);
  // Hidden in every log line from here on, even if some tool prints it.
  log(`::add-mask::${inp.apiKey}`);
  // The run in the key helps a support question; the random part is per step run, because two uses of the action in
  // one job (or two legs of a matrix) share the run, the job and the files, and the API refuses a reused key with
  // another body. Retries of one call reuse that call's key.
  const runKey = env.GITHUB_RUN_ID ? `${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT || 1}-${crypto.randomBytes(8).toString("hex")}` : "";
  const api = client({ baseUrl: inp.baseUrl, apiKey: inp.apiKey, fetchImpl: deps.fetch, sleep, runKey });

  // 1. The draft with the files (multipart: no base64 size limit).
  const form = new FormData();
  for (const f of inp.files) form.append("file", new Blob([fs.readFileSync(f)], { type: "application/pdf" }), path.basename(f));
  const data = {
    title: inp.title,
    ...(inp.message ? { message: inp.message } : {}),
    sequential: inp.sequential,
    ...(inp.expiresInDays ? { expires_in_days: inp.expiresInDays } : {}),
    ...(inp.externalId ? { external_id: inp.externalId } : {}),
    metadata: { source: "github-action", ...(env.GITHUB_REPOSITORY ? { repository: env.GITHUB_REPOSITORY.slice(0, 500) } : {}), ...(env.GITHUB_RUN_ID ? { run_id: String(env.GITHUB_RUN_ID).slice(0, 500) } : {}) },
    recipients: inp.signers.map((s, i) => ({ ...s, role: "signer", ...(inp.sequential ? { order: i + 1 } : {}) })),
  };
  form.append("data", JSON.stringify(data));
  const draft = await api.call("POST", "/v1/envelopes", { form });
  // The id names the downloaded file: only the API's own shape is accepted.
  if (!/^env_[0-9a-f]{32}$/.test(String(draft?.id))) throw new ActionError("The API answered with an envelope id this action does not know. Nothing was sent.");
  // From here on only this checked id is used in addresses, file names and messages, never an id from a later answer.
  const id = draft.id;
  setOut("envelope-id", draft.id);
  setOut("mode", draft.mode);
  log(`Draft ${id} made (${one(draft.mode)} mode) with ${draft.documents.length} file(s).`);

  // 2. The fields, then send. A draft left half made is deleted.
  let sent;
  try {
    if (inp.placement === "form-fields") await api.call("POST", `/v1/envelopes/${encodeURIComponent(draft.id)}/documents/0/use-form-fields`, { json: { recipient_id: draft.recipients[0].id } });
    else await api.call("PUT", `/v1/envelopes/${encodeURIComponent(draft.id)}/fields`, { json: { fields: lastPageFields(draft) } });
    sent = await api.call("POST", `/v1/envelopes/${encodeURIComponent(draft.id)}/send`);
  } catch (e) {
    await api.call("DELETE", `/v1/envelopes/${encodeURIComponent(draft.id)}`).catch(() => undefined);
    setOut("envelope-id", "");
    throw e;
  }
  if (sent?.id !== id) throw new ActionError(`The API answered the send of ${id} with another envelope. Check the request in ZuvoSign before you run this again.`);
  setOut("status", sent.status);
  log(`Sent ${id} to ${sent.recipients.length} signer(s)${sent.held ? " (waiting for review before anyone is emailed)" : ""}.`);

  let env2 = sent;
  if (inp.wait) {
    const until = now() + inp.timeoutMinutes * 60_000;
    while (!FINAL.has(env2.status) && now() < until) {
      await sleep(Math.min(inp.pollSeconds * 1000, Math.max(1000, until - now())));
      env2 = await api.call("GET", `/v1/envelopes/${encodeURIComponent(id)}`);
      const done = env2.recipients.filter((r) => r.status === "signed").length;
      log(`Status ${one(env2.status)}: ${done} of ${env2.recipients.length} signed.`);
    }
    setOut("status", env2.status);
    if (!FINAL.has(env2.status)) {
      const msg = `Still waiting after ${inp.timeoutMinutes} minutes. The request stays open; envelope ${id}.`;
      if (inp.failOnTimeout) throw new ActionError(msg);
      log(`::warning::${esc(msg)}`);
    } else if (env2.status !== "completed") {
      throw new ActionError(`The request ended as ${env2.status}${env2.void_reason ? `: ${env2.void_reason}` : ""}. Envelope ${id}.`);
    }
  }

  // 3. The signed copy, saved for the upload step.
  if (env2.status === "completed" && inp.download !== "none") {
    const file = inp.download === "signed" && env2.documents.length > 1 ? "zip" : inp.download;
    const bytes = await api.call("GET", `/v1/envelopes/${encodeURIComponent(id)}/download`, { query: { file }, raw: true });
    fs.mkdirSync(inp.downloadDir, { recursive: true });
    const out = path.join(inp.downloadDir, `${id}-${file}.${file === "zip" ? "zip" : "pdf"}`);
    fs.writeFileSync(out, bytes);
    setOut("signed-file", out);
    setOut("sha256", crypto.createHash("sha256").update(bytes).digest("hex"));
    log(`Saved ${path.basename(out)} (${bytes.length} bytes).`);
  } else setOut("signed-file", "");

  if (env.GITHUB_STEP_SUMMARY) {
    const rows = env2.recipients.map((r) => `| ${md(r.name)} | ${md(r.email)} | ${md(r.status)} |`).join("\n");
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `### ZuvoSign: ${md(env2.title)}\n\nEnvelope \`${id}\`, ${md(env2.mode)} mode, **${md(env2.status)}**.\n\n| Signer | Email | Status |\n|---|---|---|\n${rows}\n`);
  }
  return outputs;
}

// Run as the action's step.
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [maj] = process.versions.node.split(".").map(Number);
  if (maj < 18) {
    process.stdout.write(`::error::This action needs Node.js 18 or later on the runner (found ${process.versions.node}).\n`);
    process.exit(1);
  }
  main().catch((e) => {
    const msg = e instanceof ActionError ? e.message : `Unexpected error: ${e?.message ?? e}`;
    process.stdout.write(`::error title=ZuvoSign::${esc(msg)}\n`);
    process.exit(1);
  });
}
