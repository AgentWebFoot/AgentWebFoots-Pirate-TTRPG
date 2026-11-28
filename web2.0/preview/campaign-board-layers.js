export const boardPieceLayers = ["tokens", "map", "sea-master"];
export const defaultSeaMasterOpacity = 65;

export function pieceLayer(piece, resource) {
  return piece?.layer ?? (resource === "map-images" ? "map" : "tokens");
}
