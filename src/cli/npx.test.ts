import { describe, expect, it } from "vitest";

import { startedByNpx, withoutNpm } from "./npx.js";

const NODE = "/opt/node/bin/node";
const CACHED = "/Users/me/.npm/_npx/3f9c/node_modules/simlock/dist/cli/main.js";
const GLOBAL = "/opt/node/lib/node_modules/simlock/dist/cli/main.js";
const PROJECT = "/work/app/node_modules/simlock/dist/cli/main.js";
const GYP = "/opt/node/lib/node_modules/npm/node_modules/@npmcli/run-script/lib/node-gyp-bin";

// why: pure logic over what npm, pnpm and nested programs leave in the environment. The variables are
// as npm 10.9.9, 11.21.3 and 12.2.3 set them, and a journey reaches one of these rows at a time.
describe("an npx run", () => {
  it("is npm asked to run simlock itself, not any start below npm", () => {
    const rows: [boolean, string, NodeJS.ProcessEnv, string][] = [
      [true, "npx, npm 10", { npm_command: "exec", npm_lifecycle_script: "simlock" }, CACHED],
      [true, "npx, npm 11", { npm_command: "exec", npm_lifecycle_script: "'simlock'" }, CACHED],
      [
        true,
        "npx, npm on Windows",
        { npm_command: "exec", npm_lifecycle_script: '"simlock"' },
        CACHED,
      ],
      [
        true,
        "npx that found the global copy",
        { npm_command: "exec", npm_lifecycle_script: "simlock" },
        GLOBAL,
      ],
      [
        true,
        "npx that found the project's copy",
        { npm_command: "exec", npm_lifecycle_script: "simlock" },
        PROJECT,
      ],
      [true, "an npx that names no script", { npm_command: "exec" }, CACHED],
      [false, "a shell", {}, GLOBAL],
      [
        false,
        "an npm script",
        { npm_command: "run-script", npm_lifecycle_script: "simlock" },
        GLOBAL,
      ],
      [
        false,
        "an agent that npx started",
        { npm_command: "exec", npm_lifecycle_script: "claude" },
        GLOBAL,
      ],
      [
        false,
        "a tool with a longer name",
        { npm_command: "exec", npm_lifecycle_script: "simlock-tools" },
        CACHED,
      ],
      [false, "pnpm dlx", { npm_command: "run-script" }, "/cache/pnpm/dlx/1/node_modules/simlock"],
    ];
    for (const [expected, name, env, path] of rows) {
      expect(startedByNpx(env, path), name).toBe(expected);
    }
  });
});

describe("the person's own variables that look like npm's", () => {
  const own = {
    NPM_AUTH_TOKEN: "a",
    NPM_TOKEN: "t",
    NPM_CONFIG_REGISTRY: "https://npm.example.com",
    npm_token: "l",
  };
  const run = { npm_command: "exec", npm_package_bin_simlock: "x", npm_package_json: "/p.json" };

  it("stay on every platform, a token in capitals too", () => {
    for (const platform of ["darwin", "linux", "win32"] as const) {
      const node = platform === "win32" ? "C:\\node\\node.exe" : NODE;
      const env = { ...own, ...run, npm_node_execpath: node };
      expect(withoutNpm(env, platform), platform).toEqual(own);
    }
  });

  it("stay when they name a file of the person's beside npm's own, whose default names go", () => {
    for (const [platform, prefix, slash] of [
      ["darwin", "/opt/node", "/"],
      ["win32", "C:\\node", "\\"],
    ] as const) {
      const etc = `${prefix}${slash}etc${slash}`;
      const files = (config: string, ignore: string) => ({
        npm_config_globalconfig: `${etc}${config}`,
        npm_config_global_ignore_file: `${etc}${ignore}`,
      });
      const npm = { npm_config_global_prefix: prefix, npm_node_execpath: `${prefix}${slash}node` };
      const persons = files("company-npmrc", "company-npmignore");
      expect(withoutNpm({ ...npm, ...persons }, platform), platform).toEqual(persons);
      expect(withoutNpm({ ...npm, ...files("npmrc", "npmignore") }, platform), platform).toEqual(
        {},
      );
    }
  });

  it("go on Windows in any spelling when the name is npm's, since there it is one variable", () => {
    const env = { NPM_COMMAND: "exec", NPM_TOKEN: "t", npm_node_execpath: "C:\\node.exe" };
    expect(withoutNpm(env, "win32")).toEqual({ NPM_TOKEN: "t" });
    expect(withoutNpm(env, "linux")).toEqual({ NPM_COMMAND: "exec", NPM_TOKEN: "t" });
  });
});

describe.skipIf(process.platform === "win32")("the environment without npm's run", () => {
  it("drops npm's global folder of commands, which npx puts first when it runs the global copy, and keeps the person's own mention of it", () => {
    const run = { npm_config_global_prefix: "/opt/node", npm_node_execpath: NODE };
    const added = `/opt/node/bin:/work/node_modules/.bin:${GYP}`;
    expect(withoutNpm({ ...run, PATH: `${added}:/pnpm:/opt/node/bin:/usr/bin` })).toEqual({
      PATH: "/pnpm:/opt/node/bin:/usr/bin",
    });
  });

  it("drops what npm says of the run and its folders on PATH, and keeps the person's own settings and folders", () => {
    const env = {
      HOME: "/Users/me",
      INIT_CWD: "/work/app",
      NODE,
      PATH: `/Users/me/.npm/_npx/3f9c/node_modules/.bin:/work/app/node_modules/.bin:/node_modules/.bin:${GYP}:/work/tools:/work/node_modules/.bin:${GYP}:/opt/node/bin:/work/mine/node_modules/.bin:/usr/bin`,
      npm_command: "exec",
      npm_config_local_prefix: "/work/app",
      npm_config_package: "simlock",
      npm_config_prefix: "/Users/me/.npm-global",
      npm_config_registry: "https://npm.example.com",
      npm_config_user_agent: "npm/10.9.9",
      npm_execpath: "/opt/node/lib/node_modules/npm/bin/npm-cli.js",
      npm_lifecycle_event: "npx",
      npm_node_execpath: NODE,
      npm_package_json: "/work/app/package.json",
    };
    expect(withoutNpm(env)).toEqual({
      HOME: "/Users/me",
      PATH: "/work/tools:/opt/node/bin:/work/mine/node_modules/.bin:/usr/bin",
      npm_config_prefix: "/Users/me/.npm-global",
      npm_config_registry: "https://npm.example.com",
    });
  });

  it("drops the folders and files npm worked out for itself, and keeps those of the person, also when npm belongs to another Node", () => {
    const run = {
      EDITOR: "vi",
      HOME: "/Users/me",
      npm_config_cache: "/Users/me/.npm",
      npm_config_noproxy: "",
      npm_config_userconfig: "/Users/me/.npmrc",
      npm_node_execpath: "/other/bin/node",
    };
    const prefix = (folder: string) => ({
      npm_config_global_prefix: folder,
      npm_config_globalconfig: `${folder}/etc/npmrc`,
      npm_config_prefix: folder,
    });
    expect(withoutNpm({ ...run, ...prefix("/other") })).toEqual({ HOME: "/Users/me" });
    expect(withoutNpm({ ...run, ...prefix("/Users/me/.npm-global") })).toEqual({
      HOME: "/Users/me",
      npm_config_prefix: "/Users/me/.npm-global",
    });
    const own = {
      EDITOR: "code --wait",
      npm_config_cache: "/cache",
      npm_config_noproxy: "intra.example.com",
      npm_config_userconfig: "/work/npmrc",
    };
    expect(withoutNpm({ ...run, ...own })).toEqual({ HOME: "/Users/me", ...own });
  });

  it("changes nothing outside of npm", () => {
    const env = { NODE: "/x", PATH: "/work/node_modules/.bin:/usr/bin", SIMLOCK_HOME: "/s" };
    expect(withoutNpm(env)).toEqual(env);
  });
});
