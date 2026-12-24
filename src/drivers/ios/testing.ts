// why: the entry a test outside the iOS driver imports: the planted sources and the scripted-`simctl` driver that the driver's own tests build.
export { SimctlHost } from "./test-simctl-host.js";
export { iosDriverOver } from "./test-driver.js";
export * from "./test-sources.js";
export {
  createDriver,
  defaultSetListed,
  image,
  imagesListed,
  listFixture,
  listInvocation,
} from "./test-index.js";

export { appleList, publishAppleList } from "./test-published-runtimes.js";
export { IosVersionOutOfRangeError } from "./backends/simctl/index.js";
