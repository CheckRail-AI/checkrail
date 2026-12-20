#!/usr/bin/env node
import { runControlServer } from "../src/control.ts";

runControlServer().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
