#!/usr/bin/env node
const REQUIRED_NODE_MAJOR = 24;
const nodeMajor = Number(process.versions.node.split(".")[0]);

if (nodeMajor < REQUIRED_NODE_MAJOR) {
  console.error(
    `co-maintainer needs Node ${REQUIRED_NODE_MAJOR}+, you have v${process.versions.node}`,
  );
  process.exit(1);
}

// Loaded after the check so an old Node stops here instead of failing inside a dependency.
const { reportCliError, run } = await import("./src/cli/main.ts");

try {
  await run(process.argv.slice(2));
} catch (error) {
  reportCliError(error);
}
