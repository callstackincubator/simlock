export interface OldTree {
  readonly root: string;
  remove(): Promise<void>;
}

export async function buildOldTree(_ref: string): Promise<OldTree> {
  return { root: "", remove: async () => {} };
}
