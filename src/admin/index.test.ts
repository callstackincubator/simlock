import { describe, expect, expectTypeOf, it } from "vitest";

import * as admin from "./index.js";
import type {
  ConfigGetInput,
  DriverPassthroughInput,
  IdentityOutput,
  PassthroughCommand,
  SettingsSetInput,
  SettingsSetOutput,
  SimlockAdminClient,
} from "./index.js";

describe("simlock/admin", () => {
  it("SimlockAdminClient as simlock/admin exports it has no relay or update-hold methods", () => {
    expectTypeOf<SimlockAdminClient>().not.toHaveProperty("relayRequest");
    expectTypeOf<SimlockAdminClient>().not.toHaveProperty("relayBody");
    expectTypeOf<SimlockAdminClient>().not.toHaveProperty("relayCancel");
    expectTypeOf<SimlockAdminClient>().not.toHaveProperty("openChannel");
    expectTypeOf<SimlockAdminClient>().not.toHaveProperty("updateHold");

    expect(Object.keys(admin).filter((name) => /relay/i.test(name))).toEqual([]);
  });

  it("simlock/admin exports the types getConfig, setSettings, identity and resolvePassthrough take and answer", () => {
    type Input<K extends "getConfig" | "resolvePassthrough" | "setSettings"> = NonNullable<
      Parameters<SimlockAdminClient[K]>[0]
    >;
    type Output<K extends "identity" | "resolvePassthrough" | "setSettings"> = Awaited<
      ReturnType<SimlockAdminClient[K]>
    >;

    expectTypeOf<ConfigGetInput>().toEqualTypeOf<Input<"getConfig">>();
    expectTypeOf<SettingsSetInput>().toEqualTypeOf<Input<"setSettings">>();
    expectTypeOf<SettingsSetOutput>().toEqualTypeOf<Output<"setSettings">>();
    expectTypeOf<IdentityOutput>().toEqualTypeOf<Output<"identity">>();
    expectTypeOf<DriverPassthroughInput>().toEqualTypeOf<Input<"resolvePassthrough">>();
    expectTypeOf<PassthroughCommand>().toEqualTypeOf<Output<"resolvePassthrough">>();
  });
});
