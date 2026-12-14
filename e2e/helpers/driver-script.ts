import { mkdir, readFile, rm } from "node:fs/promises";
import { dirname } from "node:path";

import { writeScriptFile } from "../fake-driver/write-script-file.js";
import type { FakeDriverLogEntry, FakeDriverScript } from "../fake-driver/types.js";

export interface DriverScriptControl {
  set(script: FakeDriverScript): Promise<void>;
  merge(script: FakeDriverScript): Promise<void>;
  clear(): Promise<void>;
  get(): Promise<FakeDriverScript>;
  readonly path: string;
}

export interface DriverLogControl {
  calls(): Promise<FakeDriverLogEntry[]>;
  clear(): Promise<void>;
  readonly path: string;
}

export function driverScriptControl(scriptPath: string): DriverScriptControl {
  return {
    path: scriptPath,
    async set(script) {
      await mkdir(dirname(scriptPath), { recursive: true });
      await writeScriptFile(scriptPath, JSON.stringify(script, null, 2));
    },
    async merge(script) {
      const current = await this.get();
      const ios = script.ios === undefined ? current.ios : { ...current.ios, ...script.ios };
      const android =
        script.android === undefined ? current.android : { ...current.android, ...script.android };
      await this.set({
        ...(ios === undefined ? {} : { ios }),
        ...(android === undefined ? {} : { android }),
      });
    },
    async clear() {
      await rm(scriptPath, { force: true });
    },
    async get() {
      try {
        return JSON.parse(await readFile(scriptPath, "utf8")) as FakeDriverScript;
      } catch {
        return {};
      }
    },
  };
}

export function driverLogControl(logPath: string): DriverLogControl {
  return {
    path: logPath,
    async calls() {
      let contents: string;
      try {
        contents = await readFile(logPath, "utf8");
      } catch {
        return [];
      }
      return contents
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => JSON.parse(line) as FakeDriverLogEntry);
    },
    async clear() {
      await rm(logPath, { force: true });
    },
  };
}
