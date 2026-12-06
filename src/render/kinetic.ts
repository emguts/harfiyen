// Full-screen kinetic typography stage for audio-only and text-to-speech
// projects. Public re-export facade; implementation lives under src/render/kinetic/.

export {
  backdropFor,
  DEFAULT_KINETIC,
  KINETIC_PALETTES,
  KINETIC_STYLES,
  kineticPaletteById,
  kineticStyleById,
  type KineticBackdrop,
  type KineticChatMode,
  type KineticPalette,
  type KineticPaletteId,
  type KineticSettings,
  type KineticStyleId,
  type KineticStyleInfo,
} from "./kinetic/types";
export { KineticRenderer } from "./kinetic/renderer";
export { disposeStage3D } from "./kinetic/scenes/knot";
