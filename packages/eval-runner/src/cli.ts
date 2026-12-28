#!/usr/bin/env node
import { createInterface, type Interface } from "node:readline";
import { runCli } from "./cli-main.js";
import { loadDotenvFiles } from "./env.js";
import { REPO_ROOT } from "./store.js";

loadDotenvFiles(REPO_ROOT);

let readlineInterface: Interface | null = null;

function ask(question: string): Promise<string> {
  if (!readlineInterface) {
    readlineInterface = createInterface({
      input: process.stdin,
      output: process.stdout,
    });
  }
  return new Promise((resolve) => {
    readlineInterface!.question(question, (answer) => resolve(answer));
  });
}

runCli(process.argv.slice(2), { ask })
  .then((exitCode) => {
    readlineInterface?.close();
    process.exitCode = exitCode;
  })
  .catch((error: unknown) => {
    readlineInterface?.close();
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Error: ${message}\n`);
    process.exitCode = 1;
  });
