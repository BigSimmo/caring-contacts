import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "..");

describe("deploy/australia sovereign configuration and simulated-sender dry-run", () => {
  it("enforces Australian region, zero egress, localhost bind, and isolation from PsychSift", () => {
    const compose = readFileSync(path.join(repoRoot, "deploy/australia/docker-compose.australia.yml"), "utf8");
    const envExample = readFileSync(path.join(repoRoot, "deploy/australia/env.australia.example"), "utf8");

    expect(compose).toContain("CARING_CONTACTS_REGION=ap-southeast-2");
    expect(compose).toContain("ZERO_DATA_EGRESS_AUSTRALIA=true");
    expect(compose).toContain("127.0.0.1:3000:3000");
    expect(compose).not.toContain("sjrfecxgysukkwxsowpy");

    expect(envExample).toContain("CARING_CONTACTS_REGION=ap-southeast-2");
    expect(envExample).toContain("ZERO_DATA_EGRESS_AUSTRALIA=true");
    expect(envExample).toContain("CARING_CONTACTS_DEMO_ENABLED=false");
    expect(envExample).toContain("assertNotClinicalKbProject");
  });

  it("fails closed on missing or insecure sender settings without making network requests", () => {
    const senderPath = path.join(repoRoot, "scripts/caring-contacts-sender.mjs");

    const missingUrl = spawnSync(process.execPath, [senderPath, "--once"], {
      env: { ...process.env, CARING_CONTACTS_SENDER_URL: "", CARING_CONTACTS_SENDER_SECRET: "" },
      encoding: "utf8",
    });
    expect(missingUrl.status).toBe(1);
    expect(missingUrl.stderr).toContain("CARING_CONTACTS_SENDER_URL");

    const insecureHttp = spawnSync(process.execPath, [senderPath, "--once"], {
      env: {
        ...process.env,
        CARING_CONTACTS_SENDER_URL: "http://caring.example.com.au",
        CARING_CONTACTS_SENDER_SECRET: "a".repeat(32),
      },
      encoding: "utf8",
    });
    expect(insecureHttp.status).toBe(1);
    expect(insecureHttp.stderr).toContain("CARING_CONTACTS_SENDER_URL must be https");
  });
});
