import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { experimental_scanPublicSdkOnly } from "@get-bb/plugin-sdk/testing";
import ts from "typescript";

test("reminder contract emits no SDK root dependency", () => {
  const source = readFileSync(new URL("../lib/reminder-contract.ts", import.meta.url), "utf8");
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, verbatimModuleSyntax: true },
  }).outputText;
  const imports = ts.preProcessFile(output).importedFiles.map(({ fileName }) => fileName);
  // BB 0.50.1 Git update failed to build the Triage 0.9.2 frontend on this import.
  expect(imports).not.toContain("@get-bb/plugin-sdk");
});

test("plugin imports use public SDK and declared dependencies", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const allow = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })
    .map((name) => new RegExp(`^${escape(name)}(?:/.*)?$`));
  // These aliases resolve inside the plugin through tsconfig paths.
  allow.push(/^@\/(?:components|lib|hooks)\//);
  const result = experimental_scanPublicSdkOnly(root, { allow });
  expect(result.privateDependencies).toStrictEqual([]);
  expect(result.violations).toStrictEqual([]);
});
