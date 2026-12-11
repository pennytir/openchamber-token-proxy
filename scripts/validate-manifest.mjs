// Validates the openchamber extension manifest: required keys, shapes,
// contributed entry files exist, and the built bundles are committed.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const problems = [];

const oc = pkg.openchamber;
if (!oc || typeof oc !== "object") problems.push("package.json: missing openchamber block");
if (oc?.apiVersion !== 1) problems.push("openchamber.apiVersion must be 1");
if (typeof oc?.id !== "string" || !oc.id) problems.push("openchamber.id missing");
if (!oc?.engines?.openchamber) problems.push("openchamber.engines.openchamber missing");
const panel = oc?.contributes?.panel;
if (!panel?.entry) problems.push("contributes.panel.entry missing");
else if (!existsSync(panel.entry)) problems.push(`panel entry ${panel.entry} not found`);
if (!existsSync("panel/main.js")) problems.push("panel/main.js not built — run `bun run build:panel`");
const service = oc?.contributes?.service;
if (!service?.entry) problems.push("contributes.service.entry missing");
else if (!existsSync(service.entry)) problems.push(`service entry ${service.entry} not found`);
if (!existsSync("service/rtk/constants.js")) problems.push("vendored rtk module missing");

if (problems.length) {
  console.error("manifest: FAIL");
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}
console.log("manifest: ok");
