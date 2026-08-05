#!/usr/bin/env node

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const [, , directoryName, requestedPackageName] = process.argv;
const kebabCase = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const packageNamePattern = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

if (!directoryName || !kebabCase.test(directoryName)) {
  console.error("Usage: bun run new <kebab-case-name> [package-name]");
  process.exitCode = 1;
} else {
  const packageName = requestedPackageName ?? `pi-${directoryName}`;

  if (!packageNamePattern.test(packageName)) {
    console.error(`Invalid npm package name: ${packageName}`);
    process.exitCode = 1;
  } else {
    const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const packageDirectory = resolve(repositoryRoot, "packages", directoryName);

    const packageJson = {
      name: packageName,
      version: "0.1.0",
      private: true,
      description: `Pi extension: ${directoryName}`,
      type: "module",
      files: ["src", "README.md"],
      repository: {
        type: "git",
        url: "git+https://github.com/peach0x33a/pi-extensions.git",
        directory: `packages/${directoryName}`,
      },
      homepage: `https://github.com/peach0x33a/pi-extensions/tree/main/packages/${directoryName}#readme`,
      bugs: {
        url: "https://github.com/peach0x33a/pi-extensions/issues",
      },
      keywords: ["pi-package", "pi-extension"],
      pi: {
        extensions: ["./src/index.ts"],
      },
      scripts: {
        check: "bun run typecheck",
        typecheck: "tsc --noEmit",
      },
      peerDependencies: {
        "@earendil-works/pi-coding-agent": "*",
        typebox: "*",
      },
    };

    const files = new Map([
      ["package.json", `${JSON.stringify(packageJson, null, 2)}\n`],
      [
        "tsconfig.json",
        `{
  "extends": "../../tsconfig.base.json",
  "include": ["src/**/*.ts"]
}
`,
      ],
      [
        "src/index.ts",
        `import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";\n\nexport default function (_pi: ExtensionAPI) {\n  // Register this extension's tools, commands, and event handlers here.\n}\n`,
      ],
      [
        "README.md",
        `# ${packageName}\n\nPi extension package.\n\n## Development\n\n\`\`\`bash\nbun run --filter ${packageName} typecheck\npi -e ./packages/${directoryName}\n\`\`\`\n`,
      ],
    ]);

    try {
      await mkdir(packageDirectory);
      await Promise.all(
        [...files].map(async ([relativePath, content]) => {
          const target = resolve(packageDirectory, relativePath);
          await mkdir(dirname(target), { recursive: true });
          await writeFile(target, content, { encoding: "utf8", flag: "wx" });
        }),
      );
      console.log(`Created packages/${directoryName} (${packageName})`);
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "EEXIST") {
        console.error(`Package directory already exists: packages/${directoryName}`);
      } else {
        console.error(error);
      }
      process.exitCode = 1;
    }
  }
}
