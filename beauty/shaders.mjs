import { paintMask } from './landmarks.mjs';

const vertex = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const fragment = `#version 300 es
precision highp float;
uniform sampler2D camera, mask;
uniform vec2 resolution, leftScale, rightScale;
uniform vec3 leftEye, rightEye;
uniform float strength, feather;
uniform bool activeEffects;
out vec4 color;

vec2 offsetAt(vec2 p, vec3 eye, vec2 scale) {
  vec2 delta = p - eye.xy;
  float d = length(delta);
  if (d >= eye.z) return vec2(0.);
  // With radius = eye width, even a 1.4x corner lands inside the plateau.
  float weight = 1. - smoothstep(.7, 1., d / eye.z);
  return delta * (1. / scale - 1.) * weight;
}

float skin(vec2 uv) {
  float center = texture(mask, uv).r;
  if (center == 0.) return 0.;
  vec2 d = feather / resolution;
  float coverage = 0.;
  for (int i=0; i<8; i++) {
    float a = float(i) * .78539816;
    coverage += texture(mask, uv + vec2(cos(a), sin(a))*d).r;
  }
  return center * smoothstep(3., 8., coverage);
}

// Spatial weights and a color-distance cutoff preserve high-contrast edges.
vec3 soften(vec2 uv, vec3 base) {
  vec3 sum = base;
  float weights = 1.;
  vec2 stepUV = clamp(feather * .28, 1., 3.) / resolution;
  for (int i=0; i<12; i++) {
    float a = float(i) * 2.399963;
    float r = sqrt(float(i+1) * .33);
    vec3 tap = texture(camera, uv + vec2(cos(a), sin(a))*r*stepUV).rgb;
    vec3 diff = tap - base;
    float w = exp(-.27*r*r - 30.*dot(diff,diff));
    sum += tap*w;
    weights += w;
  }
  return sum / weights;
}

void main() {
  vec2 p = vec2(gl_FragCoord.x, resolution.y - gl_FragCoord.y);
  if (!activeEffects) {
    color = texelFetch(camera, ivec2(p), 0);
    return;
  }
  vec2 source = p + offsetAt(p, leftEye, leftScale) + offsetAt(p, rightEye, rightScale);
  vec2 uv = clamp(source / resolution, 0., 1.);
  color = texture(camera, uv);
  if (strength > 0.) {
    float amount = strength * skin(uv);
    if (amount > 0.) color.rgb = mix(color.rgb, soften(uv, color.rgb), amount * .88);
  }
}`;

export function createRenderer(gl) {
  const program = gl.createProgram();
  for (const [type, code] of [[gl.VERTEX_SHADER,vertex], [gl.FRAGMENT_SHADER,fragment]]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, code);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program));
  gl.useProgram(program);
  gl.disable(gl.DITHER);
  const uniforms = {};
  for (let i = 0; i < gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS); i++) {
    const { name } = gl.getActiveUniform(program, i);
    uniforms[name] = gl.getUniformLocation(program, name);
  }
  const target = gl.TEXTURE_2D;
  function upload(source) {
    gl.texImage2D(target, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
  }
  const textures = ['camera','mask'].map((name, index) => {
    const tex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + index);
    gl.bindTexture(target, tex);
    gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(target, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(target, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(target, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.uniform1i(uniforms[name], index);
    return tex;
  });
  gl.activeTexture(gl.TEXTURE0);
  let mask;
  function draw(video, face) {
    const width = video.videoWidth, height = video.videoHeight;
    if (gl.canvas.width !== width || gl.canvas.height !== height) {
      gl.canvas.width = width;
      gl.canvas.height = height;
      mask = null;
    }
    gl.viewport(0, 0, width, height);
    gl.uniform2f(uniforms.resolution, width, height);
    upload(video);
    gl.uniform1i(uniforms.activeEffects, !!face);
    if (face) {
      for (const name of ['left','right']) {
        const { x,y,radius,size,open } = face[name];
        gl.uniform3f(uniforms[name+'Eye'], x, y, radius);
        gl.uniform2f(uniforms[name+'Scale'], size, size*open);
      }
      gl.uniform1f(uniforms.strength, face.smooth / 100);
      if (face.smooth) {
        if (!mask) {
          const c = document.createElement('canvas');
          c.width = Math.ceil(width/4);
          c.height = Math.ceil(height/4);
          mask = c.getContext('2d', { alpha:false });
        }
        const feather = Math.max(6, (face.left.width + face.right.width) * .055);
        paintMask(mask, face.points, width, height, feather);
        gl.uniform1f(uniforms.feather, feather);
        gl.activeTexture(gl.TEXTURE1);
        upload(mask.canvas);
        gl.activeTexture(gl.TEXTURE0);
      }
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
  return { draw, close() {
    textures.forEach(tex => gl.deleteTexture(tex));
    gl.useProgram(null);
    gl.deleteProgram(program);
  } };
}
