export interface AutoUpdateRecord {
  readonly pending?: { readonly from: string; readonly to: string; readonly at: number };
  readonly lastUpdate?: { readonly from: string; readonly to: string; readonly at: number };
  readonly failed?: {
    readonly from: string;
    readonly to: string;
    readonly stage: "installing" | "restarting";
    readonly at: number;
  };
}
