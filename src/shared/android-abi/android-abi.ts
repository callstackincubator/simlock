/** why: the ABI a machine of this architecture (Node's name for it) runs natively, and the one Simlock installs an image of. */
export function hostAbiFor(architecture: string): string {
  return architecture === "arm64" ? "arm64-v8a" : "x86_64";
}

/** why: #2916: the one rule for which system images Simlock runs on a machine, read by the emulator backend and by a gateway of a worker's catalog. An emulator refuses an image built for another CPU or, for an old `armeabi` one on x86_64, runs it too slowly to lease. An x86_64 machine also runs a 32-bit `x86` image, and for some levels (27) Google has no other. */
export function runnableAbis(hostAbi: string): readonly string[] {
  return hostAbi === "x86_64" ? ["x86_64", "x86"] : [hostAbi];
}

export function runsAbi(hostAbi: string, imageAbi: string): boolean {
  return runnableAbis(hostAbi).includes(imageAbi);
}
