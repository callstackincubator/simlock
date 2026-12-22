/** why: the Android emulator backend, as a spec, a record and a request's `requires` name it. */
export const AVD_BACKEND = "avd";

/** why: the Redroid backend, named the same way. */
export const REDROID_BACKEND = "redroid";

/** why: a gateway loads no driver, so this list is how it tells a backend from the other names a request's `requires` holds. */
export const ANDROID_BACKENDS: readonly string[] = [AVD_BACKEND, REDROID_BACKEND];
