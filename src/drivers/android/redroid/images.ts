/** why: ADR 0102 §7: the repository simlock pulls at run time and ships none of. */
export const REDROID_REPOSITORY = "redroid/redroid";

/** why: I9: the image of each API level simlock supports, by the tag the repository publishes. */
export const REDROID_IMAGE_TAGS: Readonly<Record<string, string>> = {
  "31": "12.0.0_64only-240527",
  "33": "13.0.0_64only-240527",
  "34": "14.0.0_64only-240527",
  "35": "15.0.0_64only-250627",
};
