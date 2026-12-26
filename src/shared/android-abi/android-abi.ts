/** why: the ABI a machine of this architecture (Node's name for it) runs natively, and the one Simlock installs an image of. */
export function hostAbiFor(architecture: string): string {
  return architecture === "arm64" ? "arm64-v8a" : "x86_64";
}

/** why: #2916: the one rule for which system images a machine can run, read by the emulator backend and by a gateway of a worker's catalog: an emulator does not boot an image built for another CPU. An x86_64 machine also runs a 32-bit `x86` image, and for some levels (27) Google has no other. */
export function runsAbi(hostAbi: string, imageAbi: string): boolean {
  return imageAbi === hostAbi || (hostAbi === "x86_64" && imageAbi === "x86");
}
