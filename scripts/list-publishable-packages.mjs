#!/usr/bin/env node

import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packagesDirectory = join(repositoryRoot, "packages");
const entries = await readdir(packagesDirectory, { withFileTypes: true });
const publishablePackages = [];
const names = new Set();

for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
  if (!entry.isDirectory()) continue;

  const packageDirectory = join(packagesDirectory, entry.name);
  let manifest;

  try {
    manifest = JSON.parse(await readFile(join(packageDirectory, "package.json"), "utf8"));
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      continue;
    }
    throw error;
  }

  if (manifest.private === true) continue;

  if (typeof manifest.name !== "string" || typeof manifest.version !== "string") {
    throw new Error(`${entry.name}: publishable packages require string name and version fields`);
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new Error(`${manifest.name}: publishable packages require a non-empty files allowlist`);
  }
  if (typeof manifest.license !== "string") {
    throw new Error(`${manifest.name}: publishable packages require a license`);
  }
  if (names.has(manifest.name)) {
    throw new Error(`Duplicate publishable package name: ${manifest.name}`);
  }

  names.add(manifest.name);
  publishablePackages.push({
    name: manifest.name,
    version: manifest.version,
    path: relative(repositoryRoot, packageDirectory).split(sep).join("/"),
  });
}

console.log(JSON.stringify({ include: publishablePackages }));
