// why: the entry a test outside the iOS driver imports: the planted sources and the scripted-`simctl` driver that the driver's own tests build.
export * from "./test-sources.js";
export {
  createDriver,
  defaultSetListed,
  image,
  imagesListed,
  listDevicesInvocation,
  listFixture,
  listInvocation,
} from "./test-index.js";
