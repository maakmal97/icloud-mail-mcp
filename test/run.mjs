// Usage: node test/run.mjs [icloud|yahoo]. Both can run at the same time.
// Starts the fake mail servers and `wrangler dev`, runs the end-to-end test, and stops them again.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const yahoo = process.argv[2] === "yahoo";
const port = yahoo ? 8788 : 8787;
const BASE = `http://localhost:${port}`;
if (await fetch(BASE).then(() => true, () => false)) {
  console.error(`Something is already running on port ${port}. Stop it first, or the test would talk to the wrong Worker.`);
  process.exit(1);
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "icloud-mail-mcp-"));
const [cert, key] = [path.join(dir, "cert.pem"), path.join(dir, "key.pem")];
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost", "-keyout", key, "-out", cert], { stdio: "ignore" });
const env = {
  ...process.env,
  BASE,
  PROVIDER: yahoo ? "yahoo" : "icloud",
  ...(yahoo ? { FAKE_IMAP_PORT: "1153", FAKE_DEEP_PORT: "1154", FAKE_SMTP_PORT: "1597" } : {}),
  FAKE_CERT: cert,
  FAKE_KEY: key,
  FAKE_IMAP_LOG: path.join(dir, "imap.log"),
  FAKE_SMTP_LOG: path.join(dir, "smtp.json"),
  // Lets the local Workers runtime trust the test server's certificate.
  NODE_EXTRA_CA_CERTS: cert,
};
const out = fs.openSync(path.join(dir, "servers.log"), "w");
const start = (cmd, args) => spawn(cmd, args, { env, stdio: ["ignore", out, out], detached: true });
const running = [start("node", ["test/fake-imap.mjs"]), start("npx", ["wrangler", "dev", "--config", yahoo ? "wrangler.yahoo.jsonc" : "wrangler.jsonc", "--env-file", yahoo ? ".dev.vars.yahoo.test" : ".dev.vars.test", "--port", String(port), "--inspector-port", String(port + 1000), "--persist-to", path.join(dir, "state")])];
let code = 1;
try {
  for (let i = 0; ; i++) {
    if (await fetch(BASE).then((r) => r.ok, () => false)) break;
    if (i > 120) throw new Error(`The Worker did not start:\n${fs.readFileSync(path.join(dir, "servers.log"), "utf8").slice(-3000)}`);
    await new Promise((r) => setTimeout(r, 500));
  }
  code = await new Promise((done) => spawn("node", ["test/e2e.mjs"], { env, stdio: "inherit" }).on("exit", done));
} finally {
  for (const p of running) {
    try {
      process.kill(-p.pid);
    } catch {
      /* already gone */
    }
  }
  if (code) console.log(`Server output: ${path.join(dir, "servers.log")}`);
}
process.exit(code ?? 1);
