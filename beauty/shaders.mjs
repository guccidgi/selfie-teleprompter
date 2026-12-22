import { paintMask } from './landmarks.mjs';

const vertex = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const fragment = `#version 300 es
precision highp float;
uniform highp sampler2D camera, mask;
uniform vec2 resolution, leftScale, rightScale;
uniform vec3 leftEye, rightEye;
uniform float strength, feather, radius;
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

// Sample the disk in pixel space. Keep nearby skin tones together, reject
// large color jumps (e.g. a dark hair crossing the forehead).
vec3 soften(vec2 uv, vec3 base) {
  // Check nearby texel centers before the wider, bilinear taps can blend
  // skin into narrow, high-contrast strands.
  vec2 edge = vec2(2., 0.) / resolution.x;
  vec2 vertical = vec2(0., 2.) / resolution.y;
  vec3 dx = max(abs(texture(camera, uv+edge).rgb-base), abs(texture(camera, uv-edge).rgb-base));
  vec3 dy = max(abs(texture(camera, uv+vertical).rgb-base), abs(texture(camera, uv-vertical).rgb-base));
  float contrast = max(dot(dx,dx), dot(dy,dy));
  if (contrast >= .22) return base;
  vec3 sum = base * .65;
  float weights = .65;
  vec2 stepUV = radius / resolution;
  for (int i=0; i<16; i++) {
    float a = float(i) * 2.399963;
    float r = sqrt(float(i+1) / 16.);
    vec3 tap = texture(camera, uv + vec2(cos(a), sin(a))*r*stepUV).rgb;
    vec3 diff = tap - base;
    float w = (1. - .45*r*r) * (1. - smoothstep(.025, .135, dot(diff,diff)));
    sum += tap*w;
    weights += w;
  }
  return mix(sum / weights, base, smoothstep(.09, .22, contrast));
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
    if (amount > 0.) color.rgb = mix(color.rgb, soften(uv, color.rgb), amount * .97);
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
    gl.uniform1i(uniforms.activeEffects, face ? 1 : 0);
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
        const a = face.points[234], b = face.points[454];
        const faceWidth = Math.hypot(b.x-a.x,b.y-a.y);
        gl.uniform1f(uniforms.radius, faceWidth * (.012 + .013 * face.smooth/100));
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
