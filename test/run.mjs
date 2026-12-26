// Starts the fake mail servers and `wrangler dev`, runs the end-to-end test, and stops them again.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

if (await fetch("http://localhost:8787/").then(() => true, () => false)) {
  console.error("Something is already running on port 8787. Stop it first, or the test would talk to the wrong Worker.");
  process.exit(1);
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "icloud-mail-mcp-"));
const [cert, key] = [path.join(dir, "cert.pem"), path.join(dir, "key.pem")];
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost", "-keyout", key, "-out", cert], { stdio: "ignore" });
const env = {
  ...process.env,
  FAKE_CERT: cert,
  FAKE_KEY: key,
  FAKE_IMAP_LOG: path.join(dir, "imap.log"),
  FAKE_SMTP_LOG: path.join(dir, "smtp.json"),
  // Lets the local Workers runtime trust the test server's certificate.
  NODE_EXTRA_CA_CERTS: cert,
};
const out = fs.openSync(path.join(dir, "servers.log"), "w");
const start = (cmd, args) => spawn(cmd, args, { env, stdio: ["ignore", out, out], detached: true });
const running = [start("node", ["test/fake-imap.mjs"]), start("npx", ["wrangler", "dev", "--env-file", ".dev.vars.test", "--port", "8787", "--persist-to", path.join(dir, "state")])];
let code = 1;
try {
  for (let i = 0; ; i++) {
    if (await fetch("http://localhost:8787/").then((r) => r.ok, () => false)) break;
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
