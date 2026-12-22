import { paintMask } from './landmarks.mjs';

const vertex = `#version 300 es
out vec2 uv;
void main() {
  uv = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(uv * 2.0 - 1.0, 0.0, 1.0);
}`;

// Both FBOs use camera texture coordinates. Only the final pass flips Y.
const reduceFragment = `#version 300 es
precision highp float;
uniform highp sampler2D camera;
uniform vec2 quarterStep;
in vec2 uv;
out vec4 color;
void main() {
  // Four bilinear samples average a 4x4 block without dropping alternate rows.
  vec2 a = quarterStep, b = vec2(a.x,-a.y);
  color = .25 * (texture(camera, uv-a) + texture(camera, uv+a)
               + texture(camera, uv-b) + texture(camera, uv+b));
}`;

const softenFragment = `#version 300 es
precision highp float;
uniform highp sampler2D reduced;
uniform vec2 radiusUV;
in vec2 uv;
out vec4 color;
void main() {
  vec3 base = texture(reduced, uv).rgb;
  vec3 sum = base;
  float weights = 1.;
  for (int i=0; i<12; i++) {
    float a = float(i) * 2.399963;
    float r = sqrt(float(i+1) / 12.);
    vec3 tap = texture(reduced, uv + vec2(cos(a),sin(a))*r*radiusUV).rgb;
    vec3 diff = tap - base;
    float w = (1. - .45*r*r) * (1. - smoothstep(.025,.16,dot(diff,diff)));
    sum += tap*w;
    weights += w;
  }
  color = vec4(sum/weights, 1.);
}`;

export const finalFragment = `#version 300 es
precision highp float;
uniform highp sampler2D camera, softened, mask;
uniform vec2 resolution, leftScale, rightScale;
uniform vec3 leftEye, rightEye;
uniform float strength;
uniform bool activeEffects;
out vec4 color;

vec2 offsetAt(vec2 p, vec3 eye, vec2 scale) {
  vec2 delta = p - eye.xy;
  float d = length(delta);
  if (d >= eye.z) return vec2(0.);
  float weight = 1. - smoothstep(.7, 1., d / eye.z);
  return delta * (1. / scale - 1.) * weight;
}

void main() {
  vec2 p = vec2(gl_FragCoord.x, resolution.y - gl_FragCoord.y);
  if (activeEffects) {
    p += offsetAt(p, leftEye, leftScale) + offsetAt(p, rightEye, rightScale);
  }
  vec2 source = clamp(p / resolution, 0., 1.);
  color = texture(camera, source);
  if (strength > 0.) {
    vec3 soft = texture(softened, source).rgb;
    float coverage = texture(mask, source).r;
    vec3 detail = color.rgb - soft;
    float edge = smoothstep(.032, .10, dot(detail, detail));
    color.rgb = mix(color.rgb, soft + .10*detail, strength * coverage * (1.-edge));
  }
}`;

function pass(gl, fragment, samplers) {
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
  const uniforms = {};
  for (let i = 0; i < gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS); i++) {
    const { name } = gl.getActiveUniform(program, i);
    uniforms[name] = gl.getUniformLocation(program, name);
  }
  for (const [name, unit] of Object.entries(samplers)) gl.uniform1i(uniforms[name], unit);
  return { program, uniforms };
}

// At most one timer in flight. Never wait for the GPU or reuse a disjoint result.
function gpuTimer(gl, stats) {
  const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  if (!ext) return null;
  const query = gl.createQuery();
  if (!query) return null;
  let pending = false, started = -Infinity, path;
  return {
    begin() {
      const now = performance.now();
      if (pending) {
        if (!gl.getQueryParameter(query,gl.QUERY_RESULT_AVAILABLE)) return false;
        const disjoint = gl.getParameter(ext.GPU_DISJOINT_EXT);
        if (!disjoint && path === stats.path) {
          stats.gpuMs = gl.getQueryParameter(query,gl.QUERY_RESULT) / 1e6;
        } else stats.gpuMs = null;
        pending = false;
      }
      if (now-started < 200) return false;
      started = now;
      path = stats.path;
      gl.beginQuery(ext.TIME_ELAPSED_EXT,query);
      return true;
    },
    end() { gl.endQuery(ext.TIME_ELAPSED_EXT); pending = true; },
    close() { gl.deleteQuery(query); },
  };
}

export function createRenderer(gl, stats) {
  gl.disable(gl.DITHER);
  const reduce = pass(gl, reduceFragment, { camera:0 });
  const soften = pass(gl, softenFragment, { reduced:2 });
  const final = pass(gl, finalFragment, { camera:0, mask:1, softened:3 });
  const timer = gpuTimer(gl, stats);
  const target = gl.TEXTURE_2D;
  const textures = [0,1,2,3].map(index => {
    const tex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + index);
    gl.bindTexture(target, tex);
    gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(target, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(target, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(target, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    return tex;
  });
  const buffers = [gl.createFramebuffer(), gl.createFramebuffer()];
  let mask, lastPoints, smallWidth, smallHeight;
  function allocate(width,height) {
    smallWidth = Math.ceil(width/4);
    smallHeight = Math.ceil(height/4);
    buffers.forEach((buffer,i) => {
      gl.activeTexture(gl.TEXTURE2+i);
      gl.texImage2D(target,0,gl.RGBA,smallWidth,smallHeight,0,gl.RGBA,gl.UNSIGNED_BYTE,null);
      gl.bindFramebuffer(gl.FRAMEBUFFER,buffer);
      gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,target,textures[2+i],0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        throw Error('無法建立美膚畫布');
      }
    });
    gl.bindFramebuffer(gl.FRAMEBUFFER,null);
    const c = document.createElement('canvas');
    const scale = Math.min(1,240/Math.max(width,height));
    c.width = Math.max(1,Math.round(width*scale));
    c.height = Math.max(1,Math.round(height*scale));
    mask = c.getContext('2d',{ alpha:false });
    stats.maskSize = c.width+'×'+c.height;
  }

  function draw(video, face) {
    const width = video.videoWidth, height = video.videoHeight;
    if (gl.canvas.width !== width || gl.canvas.height !== height) {
      gl.canvas.width = width;
      gl.canvas.height = height;
      mask = lastPoints = null;
      stats.maskSize = '尚未建立';
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.texImage2D(target,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,video);
    const strength = (face?.smooth || 0)/100;
    if (strength) {
      if (!mask) allocate(width,height);
      if (lastPoints !== face.points) {
        const feather = Math.max(6, (face.left.width + face.right.width) * .055);
        paintMask(mask,face.points,width,height,feather);
        gl.activeTexture(gl.TEXTURE1);
        gl.texImage2D(target,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,mask.canvas);
        lastPoints = face.points;
        stats.maskUploads++;
      }
    }
    const path = strength ? '多段 '+smallWidth+'×'+smallHeight : '單段';
    if (stats.path !== path) stats.gpuMs = null;
    stats.path = path;
    const sampling = timer?.begin();
    try {
      if (strength) {
        gl.viewport(0,0,smallWidth,smallHeight);
        gl.bindFramebuffer(gl.FRAMEBUFFER,buffers[0]);
        gl.useProgram(reduce.program);
        gl.uniform2f(reduce.uniforms.quarterStep,.25/smallWidth,.25/smallHeight);
        gl.drawArrays(gl.TRIANGLES,0,3);

        const a = face.points[234], b = face.points[454];
        const radius = Math.hypot(b.x-a.x,b.y-a.y) * (.012 + .013*strength);
        gl.bindFramebuffer(gl.FRAMEBUFFER,buffers[1]);
        gl.useProgram(soften.program);
        gl.uniform2f(soften.uniforms.radiusUV,radius/width,radius/height);
        gl.drawArrays(gl.TRIANGLES,0,3);
        gl.bindFramebuffer(gl.FRAMEBUFFER,null);
      }

      gl.viewport(0,0,width,height);
      gl.useProgram(final.program);
      const u = final.uniforms;
      gl.uniform2f(u.resolution,width,height);
      gl.uniform1i(u.activeEffects,face ? 1 : 0);
      gl.uniform1f(u.strength,strength);
      if (face) {
        for (const name of ['left','right']) {
          const { x,y,radius,size,open } = face[name];
          gl.uniform3f(u[name+'Eye'],x,y,radius);
          gl.uniform2f(u[name+'Scale'],size,size*open);
        }
      }
      gl.drawArrays(gl.TRIANGLES,0,3);
    } finally {
      if (sampling) timer.end();
    }
  }
  return { draw, close() {
    timer?.close();
    buffers.forEach(buffer => gl.deleteFramebuffer(buffer));
    textures.forEach(tex => gl.deleteTexture(tex));
    gl.useProgram(null);
    for (const {program} of [reduce,soften,final]) gl.deleteProgram(program);
  } };
}
