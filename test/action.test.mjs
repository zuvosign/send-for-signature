// Checks on action.yml itself, without a YAML library: inputs declared and used, nothing typed by a user inside a
// shell line, every action pinned to a full commit SHA, the outputs the script really writes, the README up to date.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const yml = fs.readFileSync(path.join(root, "action.yml"), "utf8");
const readme = fs.readFileSync(path.join(root, "README.md"), "utf8");
const script = fs.readFileSync(path.join(root, "src/main.mjs"), "utf8");

const block = (name) => {
  const m = new RegExp(`^${name}:\\n((?:  .*\\n|\\n)+)`, "m").exec(yml);
  return m ? m[1] : "";
};
const keys = (b) => [...b.matchAll(/^  ([a-z0-9-]+):/gm)].map((m) => m[1]);
const inputs = keys(block("inputs"));
const outputs = keys(block("outputs"));

test("every input is declared once, used by the steps, and documented", () => {
  assert.ok(inputs.length >= 15);
  assert.equal(new Set(inputs).size, inputs.length);
  const used = new Set([...yml.matchAll(/inputs\.([a-z0-9-]+)/g)].map((m) => m[1]));
  for (const i of inputs) {
    assert.ok(used.has(i), `input ${i} is never used`);
    assert.ok(readme.includes(`\`${i}\``), `README does not document ${i}`);
  }
  for (const u of used) assert.ok(inputs.includes(u), `inputs.${u} is used but not declared`);
  for (const o of outputs) assert.ok(readme.includes(`\`${o}\``), `README does not document output ${o}`);
});

test("only the secret input is required, and only api-key, files and signers", () => {
  const req = [...block("inputs").matchAll(/^  ([a-z0-9-]+):\n(?:    .*\n)*?    required: true/gm)].map((m) => m[1]);
  assert.deepEqual(req.sort(), ["api-key", "files", "signers"]);
});

test("no expression is pasted into a shell line: inputs reach the script through env only", () => {
  const runs = [...yml.matchAll(/^\s+run: (.*)$/gm)].map((m) => m[1]);
  assert.ok(runs.length >= 1);
  for (const r of runs) assert.ok(!r.includes("${{"), `run line holds an expression: ${r}`);
  const env = block("runs").split("env:")[1] ?? "";
  for (const i of inputs.filter((x) => !["upload-artifact", "artifact-name", "artifact-retention-days"].includes(x))) {
    const v = `ZS_${i.toUpperCase().replace(/-/g, "_")}`;
    assert.ok(env.includes(`${v}: \${{ inputs.${i} }}`), `${i} is not passed as ${v}`);
    assert.ok(script.includes(`env.${v}`), `the script never reads ${v}`);
  }
});

test("every action used is pinned to a full commit SHA, with the version in a comment", () => {
  for (const f of ["action.yml", "examples/send-for-signature.yml", ".github/workflows/test.yml"]) {
    const t = fs.readFileSync(path.join(root, f), "utf8");
    for (const m of t.matchAll(/uses: ([^\s]+)(.*)$/gm)) {
      if (m[1].startsWith("zuvosign/send-for-signature@")) continue;
      assert.match(m[1], /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, `${f}: ${m[1]} is not pinned`);
      assert.match(m[2], /# v\d+\.\d+\.\d+/, `${f}: ${m[1]} has no version comment`);
    }
  }
});

test("the outputs map to what the script writes", () => {
  for (const o of ["envelope-id", "status", "mode", "signed-file", "sha256"]) {
    assert.ok(yml.includes(`steps.send.outputs.${o} }}`), o);
    assert.ok(script.includes(`setOut("${o}"`), `script never sets ${o}`);
  }
  assert.ok(outputs.includes("artifact-id"));
});

test("branding for the Marketplace: a Feather icon name and one of GitHub's colours", () => {
  const icon = /^  icon: (\S+)$/m.exec(yml)?.[1];
  const color = /^  color: (\S+)$/m.exec(yml)?.[1];
  assert.equal(icon, "edit-3");
  assert.ok(["white", "black", "yellow", "blue", "green", "orange", "red", "purple", "gray-dark"].includes(color));
  // The Marketplace shows the name: unique, at most a few words, and the description under 125 characters.
  const desc = /^description: (.*)$/m.exec(yml)[1];
  assert.ok(desc.length <= 125, `description is ${desc.length} characters`);
});
