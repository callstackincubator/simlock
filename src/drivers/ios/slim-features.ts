// Data source: simslim (https://github.com/mobai-app/simslim), MIT licensed.
// Feature names and their launchd labels are copied verbatim from `Features` in
// features.go at commit f56a5a0e (v0.15.0); Simlock keeps a lease's needed
// services running when a slim boot would turn them off (ADR 0105).
//
// Like the category list, this is versioned data: re-sync it against upstream
// simslim and keep it out of any logic module.

export interface SlimFeature {
  readonly name: string;
  readonly labels: readonly string[];
}

export const SLIM_FEATURES: readonly SlimFeature[] = [
  {
    name: "push",
    labels: ["com.apple.apsd"],
  },
  {
    name: "storekit",
    labels: [
      "com.apple.storekitd",
      "com.apple.itunesstored",
      "com.apple.amsaccountsd",
      "com.apple.amsengagementd",
      "com.apple.amsondevicestoraged",
      "com.apple.passd",
      "com.apple.financed",
    ],
  },
  {
    name: "app-store",
    labels: ["com.apple.appstored", "com.apple.itunesstored"],
  },
  {
    name: "universal-links",
    labels: ["com.apple.swcd"],
  },
  {
    name: "spotlight",
    labels: ["com.apple.searchd", "com.apple.searchtoold"],
  },
  {
    name: "files-recents",
    labels: ["com.apple.searchd"],
  },
  {
    name: "siri",
    labels: ["com.apple.assistantd", "com.apple.corespeechd"],
  },
  {
    name: "icloud",
    labels: ["com.apple.cloudd"],
  },
  {
    name: "keychain-sync",
    labels: ["com.apple.akd"],
  },
  {
    name: "contacts",
    labels: ["com.apple.contactsd"],
  },
  {
    name: "calendar",
    labels: ["com.apple.calaccessd"],
  },
  {
    name: "reminders",
    labels: ["com.apple.remindd"],
  },
  {
    name: "mail",
    labels: ["com.apple.email.maild"],
  },
  {
    name: "photos",
    labels: ["com.apple.assetsd", "com.apple.photoanalysisd"],
  },
  {
    name: "health",
    labels: ["com.apple.healthd"],
  },
  {
    name: "homekit",
    labels: ["com.apple.homed"],
  },
  {
    name: "imessage",
    labels: ["com.apple.identityservicesd"],
  },
  {
    name: "widgets",
    labels: ["com.apple.chronod", "com.apple.liveactivitiesd", "com.apple.navd"],
  },
  {
    name: "wallet",
    labels: ["com.apple.passd"],
  },
  {
    name: "maps",
    labels: ["com.apple.Maps.mapssyncd"],
  },
  {
    name: "weather",
    labels: ["com.apple.weatherd"],
  },
  {
    name: "news",
    labels: ["com.apple.newsd"],
  },
  {
    name: "game-center",
    labels: ["com.apple.gamed"],
  },
  {
    name: "find-my",
    labels: ["com.apple.findmy.findmylocated"],
  },
  {
    name: "mdm",
    labels: ["com.apple.remotemanagementd", "com.apple.RemoteManagementAgent"],
  },
  {
    name: "app-clips",
    labels: ["com.apple.ClipServices.clipserviced"],
  },
  {
    name: "screen-time",
    labels: ["com.apple.ScreenTimeAgent"],
  },
];

/** why: the services a lease's needs name; a name that is no feature adds none (the lease's request is validated at the contract). */
export function labelsOfFeatures(names: readonly string[]): readonly string[] {
  return [
    ...new Set(
      SLIM_FEATURES.filter((feature) => names.includes(feature.name)).flatMap(
        (feature) => feature.labels,
      ),
    ),
  ];
}
