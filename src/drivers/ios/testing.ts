// why: the entry a test outside the iOS driver imports: the planted sources and the scripted-`simctl` driver that the driver's own tests build.
export * from "./test-sources.js";
export {
  createDriver,
  defaultSetListed,
  image,
  imagesListed,
  listFixture,
  listInvocation,
} from "./test-index.js";

// why: a leasing test throws the driver's own refusal and may not import this file past its entry.
export { IosVersionOutOfRangeError } from "./runtime-versions.js";
