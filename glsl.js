// Shared shader code is written once, in GLSL, and turned into WGSL here: typed locals, constructors, counted loops and
// the few renamed built-ins. One declaration per statement; no ternaries, swizzle writes or out parameters.
const T = { float: 'f32', vec2: 'vec2<f32>', vec3: 'vec3<f32>', vec4: 'vec4<f32>', mat2: 'mat2x2<f32>' };
export const toWGSL = s => s
  .replace(/\/\/[^\n]*/g, '')
  .replace(/^const (float|vec2|vec3|vec4|mat2) (\w+) =/gm, (_, t, n) => `const ${n}: ${t} =`)
  .replace(/^(float|vec2|vec3|vec4) (\w+)\(([^)]*)\) \{/gm, (_, t, n, a) => `fn ${n}(${a.split(',').map(x => { const [y, m] = x.trim().split(' '); return `${m}: ${y}`; }).join(', ')}) -> ${t} {`)
  .replace(/for \(int (\w+) = 0; \w+ < (\d+); \w+\+\+\)/g, 'for (var $1 = 0; $1 < $2; $1 = $1 + 1)')
  .replace(/\b(float|vec2|vec3|vec4|mat2) (\w+) =/g, (_, t, n) => `var ${n}: ${t} =`)
  .replace(/\batan\(/g, 'atan2(')
  .replace(/\b(float|vec2|vec3|vec4|mat2)\b(?!<)/g, (_, t) => T[t]);
