// why: how a worker and a gateway read a model name against a catalog entry, so both resolve an alias and a class alike; pure, apart from the contract index so its importers do not widen it.
export {
  classCandidates,
  findCatalogModel,
  modelClass,
  needsImageTag,
  pairedRuntimes,
  untaggedRuntimes,
} from "./catalog-match.js";
