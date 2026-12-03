// Bundled English voice catalog (6 American + 4 British Kokoro-82M voices).
export const VOICES = Object.freeze({
  af_heart: { name: "Heart", gender: "Female", accent: "American", grade: "A", lang: "a", tagline: "Warm, natural, effortless everyday narrator" },
  af_bella: { name: "Bella", gender: "Female", accent: "American", grade: "A-", lang: "a", tagline: "Crisp and expressive for long-form essays" },
  af_sarah: { name: "Sarah", gender: "Female", accent: "American", grade: "C+", lang: "a", tagline: "Calm, balanced pacing for deep reading" },
  bf_emma: { name: "Emma", gender: "Female", accent: "British", grade: "B-", lang: "b", tagline: "Soft British documentary narrator" },
  bf_isabella: { name: "Isabella", gender: "Female", accent: "British", grade: "C", lang: "b", tagline: "Clear, composed British editorial tone" },
  am_michael: { name: "Michael", gender: "Male", accent: "American", grade: "C+", lang: "a", tagline: "Warm, steady podcast narration" },
  am_fenrir: { name: "Fenrir", gender: "Male", accent: "American", grade: "C+", lang: "a", tagline: "Deep, clear, authoritative delivery" },
  am_puck: { name: "Puck", gender: "Male", accent: "American", grade: "C+", lang: "a", tagline: "Bright, lively, conversational" },
  bm_george: { name: "George", gender: "Male", accent: "British", grade: "C", lang: "b", tagline: "Classic British audiobook narrator" },
  bm_fable: { name: "Fable", gender: "Male", accent: "British", grade: "C", lang: "b", tagline: "Clean, modern, articulate British voice" },
});

export const DEFAULT_VOICE = "af_heart";

export function voiceLabel(id) {
  const meta = VOICES[id];
  return meta ? `${meta.name} · ${meta.accent} ${meta.gender} · ${meta.grade}` : id;
}

export function isKnownVoice(id) {
  return Boolean(id && Object.prototype.hasOwnProperty.call(VOICES, id));
}
