#!/usr/bin/env node
// Conservative path-based CI change classifier for Hearth Money.
// Mirrors hearth-mail's classifier: unknown paths, empty diffs, or git errors
// default to running all jobs so no check is silently skipped.
//
// Usage:
//   node scripts/classify-ci-changes.mjs --base <sha> --head <sha> [--github-output <path>] [--cwd <dir>]

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { pathToFileURL } from "node:url";

const ALL_ZERO_SHA_RE = /^0+$/;
const MARKDOWN_RE = /(?:^|\/)[^/]+\.md$/;

const DOCS_EXACT = new Set([
  "README.md",
  "CHANGELOG.md",
  "CONTRACTS.md",
  "LICENSE",
  ".gitignore",
  ".github/pull_request_template.md",
]);
const DOCS_PREFIXES = ["docs/", "design/"];

const FRONTEND_EXACT = new Set([
  "index.html",
  "tsconfig.json",
  "vitest.config.ts",
  "vite.config.ts",
]);
const FRONTEND_PREFIXES = ["src/", "public/"];

const NODE_MANIFEST_EXACT = new Set([
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
]);

const RUST_MANIFEST_EXACT = new Set([
  "Cargo.toml",
  "Cargo.lock",
]);

const SERVER_CRATE_PREFIXES = [
  "crates/core/",
  "crates/connectors/",
  "crates/rules/",
  "crates/classify/",
  "crates/insights/",
  "crates/server/",
];

const VAULT_PREFIXES = ["crates/vault-agent/"];
const VAULT_EXACT = new Set([
  "scripts/package-macos-vault.sh",
  "scripts/windows-vault.ps1",
  "scripts/windows-vault.test.ps1",
  "scripts/hearth-vault.iss",
  "scripts/sign-vault-update.mjs",
  "scripts/notarize-macos.sh",
  ".github/workflows/vault-release.yml",
]);

const DOCKER_EXACT = new Set([
  "Dockerfile",
  ".dockerignore",
  "docker-compose.yml",
]);

const RELEASE_ONLY_EXACT = new Set([
  "scripts/release-version.mjs",
  "scripts/release-version.test.mjs",
  ".github/workflows/release.yml",
  ".env.example",
  "config.toml.example",
]);

const CI_META_EXACT = new Set([
  ".github/workflows/ci.yml",
  "scripts/classify-ci-changes.mjs",
  "scripts/classify-ci-changes.test.mjs",
]);

export function allTrue(reason = "defaulting to all jobs") {
  return {
    docsOnly: false,
    runFrontend: true,
    runCloud: true,
    runRust: true,
    runVaultUpdater: true,
    runDocker: true,
    runDockerOnPr: true,
    reason,
  };
}

export function normalizePath(raw) {
  if (typeof raw !== "string") return null;
  let p = raw.replace(/\\/g, "/").trim();
  while (p.startsWith("./")) p = p.slice(2);
  if (!p || p.startsWith("/")) return null;
  const parts = p.split("/");
  if (parts.some((s) => s === "" || s === "." || s === "..")) return null;
  return p;
}

export function classifyChangedFiles(files) {
  if (!Array.isArray(files) || files.length === 0) {
    return allTrue("no changed files detected");
  }

  let docsOnly = true;
  let runFrontend = false;
  let runCloud = false;
  let runRust = false;
  let runVaultUpdater = false;
  let runDocker = false;
  let runDockerOnPr = false;

  for (const raw of files) {
    const p = normalizePath(raw);
    if (!p) return allTrue(`invalid path: ${raw}`);

    if (DOCS_EXACT.has(p) || DOCS_PREFIXES.some((pre) => p.startsWith(pre)) || MARKDOWN_RE.test(p)) {
      continue;
    }

    if (RELEASE_ONLY_EXACT.has(p)) {
      docsOnly = false;
      continue;
    }

    docsOnly = false;

    if (CI_META_EXACT.has(p)) {
      return allTrue(`CI configuration changed: ${p}`);
    }

    if (FRONTEND_EXACT.has(p) || FRONTEND_PREFIXES.some((pre) => p.startsWith(pre))) {
      runFrontend = true;
      runDocker = true;
      continue;
    }

    if (NODE_MANIFEST_EXACT.has(p)) {
      runFrontend = true;
      runDocker = true;
      runDockerOnPr = true;
      continue;
    }

    if (p.startsWith("cloud/")) {
      runCloud = true;
      continue;
    }

    if (SERVER_CRATE_PREFIXES.some((pre) => p.startsWith(pre))) {
      runRust = true;
      runDocker = true;
      continue;
    }

    if (VAULT_EXACT.has(p) || VAULT_PREFIXES.some((pre) => p.startsWith(pre))) {
      runRust = true;
      runVaultUpdater = true;
      continue;
    }

    if (RUST_MANIFEST_EXACT.has(p)) {
      runRust = true;
      runVaultUpdater = true;
      runDocker = true;
      runDockerOnPr = true;
      continue;
    }

    if (DOCKER_EXACT.has(p)) {
      runDocker = true;
      runDockerOnPr = true;
      continue;
    }

    return allTrue(`unrecognized path: ${p}`);
  }

  return {
    docsOnly,
    runFrontend,
    runCloud,
    runRust,
    runVaultUpdater,
    runDocker,
    runDockerOnPr,
    reason: `classified ${files.length} file(s)`,
  };
}

function runGit(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function hasCommit(ref, cwd) {
  try {
    runGit(["cat-file", "-e", `${ref}^{commit}`], cwd);
    return true;
  } catch {
    return false;
  }
}

export function getChangedFilesFromGit({ base, head, cwd = process.cwd() }) {
  if (!base || !head || base.startsWith("-") || head.startsWith("-")) {
    throw new Error("invalid git refs");
  }
  if (!hasCommit(base, cwd)) {
    try { runGit(["fetch", "--no-tags", "origin", base], cwd); } catch { /* fallback below */ }
  }
  if (!hasCommit(head, cwd)) {
    try { runGit(["fetch", "--no-tags", "origin", head], cwd); } catch { /* fallback below */ }
  }

  let diffBase;
  let diffHead;
  if (hasCommit(base, cwd) && hasCommit(head, cwd)) {
    diffBase = runGit(["merge-base", base, head], cwd).trim();
    diffHead = head;
  } else if (hasCommit("HEAD^1", cwd) && hasCommit("HEAD^2", cwd)) {
    diffBase = runGit(["rev-parse", "HEAD^1"], cwd).trim();
    diffHead = runGit(["rev-parse", "HEAD"], cwd).trim();
  } else {
    throw new Error(`unable to resolve refs base=${base} head=${head}`);
  }

  const raw = runGit(["diff", "--name-only", "--no-renames", "-z", diffBase, diffHead], cwd);
  return raw.split("\0").filter(Boolean);
}

function writeOutputs(result, outPath) {
  const lines = [
    `docs_only=${result.docsOnly}`,
    `run_frontend=${result.runFrontend}`,
    `run_cloud=${result.runCloud}`,
    `run_rust=${result.runRust}`,
    `run_vault_updater=${result.runVaultUpdater}`,
    `run_docker=${result.runDocker}`,
    `run_docker_on_pr=${result.runDockerOnPr}`,
  ].join("\n") + "\n";
  if (outPath) fs.appendFileSync(outPath, lines, "utf8");
  console.log(lines.trim());
  console.log(`reason=${result.reason}`);
}

function main() {
  const args = process.argv.slice(2);
  let base = "", head = "", cwd = process.cwd(), out = "";
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--base") base = args[++i] ?? "";
    else if (args[i] === "--head") head = args[++i] ?? "";
    else if (args[i] === "--cwd") cwd = args[++i] ?? process.cwd();
    else if (args[i] === "--github-output") out = args[++i] ?? "";
    else throw new Error(`unknown arg: ${args[i]}`);
  }

  if (ALL_ZERO_SHA_RE.test(base.trim())) {
    writeOutputs(allTrue("zero base SHA"), out);
    return;
  }
  const files = getChangedFilesFromGit({ base: base.trim(), head: head.trim(), cwd });
  writeOutputs(classifyChangedFiles(files), out);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main();
}
