/**
 * Design-stage prototype geometry. Body, horns, wings, tail, cheeks and
 * mouth are transcribed from Stage 2 Aegis Bean. A2 eyes are the user's
 * provisional "stronger white + separation" study, not final approval.
 * This file is NOT a production mascot.
 *
 * Source masters:
 *   design/stage2/source/sentinel-geometry.json (candidate A)
 *   design/stage2/refinement/sentinel-a-solid-bold-whites.svg (eye A2)
 */
export const SENTINEL_ART=Object.freeze({
  source:'design/stage2/refinement/sentinel-a-solid-bold-whites.svg',
  viewBox:[0,0,320,240],
  paths:Object.freeze({
    body:'M141 53 C115 49 103 69 99 102 C91 121 94 146 103 168 C108 192 130 212 154 209 C184 211 202 188 209 155 C217 126 212 98 198 76 C186 57 163 52 141 53 Z',
    wingL:'M104 111 C83 85 57 57 38 49 L46 83 Q31 78 24 66 C25 100 44 118 73 126 Q45 126 34 114 C46 142 76 152 103 143 Z',
    wingR:'M202 107 C226 77 248 49 266 47 L259 81 Q280 69 284 61 C291 98 270 117 247 127 Q276 125 289 116 C279 144 246 151 204 145 Z',
    hornL:'M116 65 Q108 49 110 18 C96 32 93 51 100 72 Z',
    hornR:'M172 61 Q195 37 192 13 C210 28 211 50 194 78 Z',
    tail:'M206 178 C232 164 239 189 255 185 C271 181 272 165 268 152 L286 157 L289 169 L300 160 C300 180 288 196 272 200 C253 206 230 185 209 190 Z',
    footL:'M116 199 Q115 210 127 215 Q135 214 137 207 Z',
    footR:'M172 199 Q175 213 185 214 Q197 210 197 192 Z',
    belly:'M123 161 C132 193 152 200 173 184 C155 211 136 210 120 188 Q115 174 123 161 Z',
    mouth:'M143 165 Q158 179 174 163',
    browL:'M101 72 Q125 64 142 75',
    browR:'M167 73 Q187 64 204 77',
  }),
  eyes:Object.freeze({
    islands:{centres:[[126,112],[181,111]],whiteRadius:[21,27],pupil:.45},
    bold:{centres:[[125,113],[182,112]],whiteRadius:[23,29],pupil:.44},
  }),
  cheeks:Object.freeze([[99,159,8],[211,150,6.5]]),
  nose:Object.freeze([99,152,3.3]),
  colors:Object.freeze({
    body:'#5799EE',wing:'#356CB9',horn:'#86D2FF',tail:'#5799EE',
    foot:'#366CB9',belly:'#8ECFFF',cheek:'#FA93B7',brow:'#B3E7FF',
    eyeWhite:'#FFFFFF',
  }),
});
