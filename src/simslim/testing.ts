// why: the entry a test outside this module imports: the fake program and simslim started over it.
export {
  exceptAllBut,
  fakeSimslim,
  FakeSimslim,
  isSimslim,
  RECORDED,
  SIMSLIM_PROGRAM,
  SLIM_CATEGORY_NAMES,
  slimServicesOf,
  startFakeSimslim,
} from "./test-simslim.js";
export type { Fault, SimslimRig, SimslimRigOptions } from "./test-simslim.js";
export { SIMSLIM_VERSION } from "./answers.js";
