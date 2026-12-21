import type { AndroidDriver } from "./index.js";

/** why: ADR 0131 I11: what the Android platform lends to its backend modules by name: the one driver that holds the adb server, the owned root, the SDK and the clock; a module never imports another module. */
export interface AndroidServices {
  readonly driver: AndroidDriver;
}
