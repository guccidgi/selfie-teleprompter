import { paintMask, shapeGeometry } from './landmarks.mjs';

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
uniform vec2 radiusUV, shadowUV;
uniform bool softenSkin, liftShadows;
const vec3 luma = vec3(.299,.587,.114);
in vec2 uv;
out vec4 color;
void main() {
  vec3 base = texture(reduced, uv).rgb;
  vec3 sum = base;
  float weights = 1.;
  if (softenSkin) for (int i=0; i<12; i++) {
    float a = float(i) * 2.399963;
    float r = sqrt(float(i+1) / 12.);
    vec3 tap = texture(reduced, uv + vec2(cos(a),sin(a))*r*radiusUV).rgb;
    vec3 diff = tap - base;
    float w = (1. - .45*r*r) * (1. - smoothstep(.025,.16,dot(diff,diff)));
    sum += tap*w;
    weights += w;
  }
  // Alpha carries the wider local light level. Favour lit skin, discarding
  // large jumps across a feature boundary, at quarter resolution only.
  float center = dot(base,luma), light = 0., total = 0.;
  if (liftShadows) for (int i=0; i<12; i++) {
    float a = float(i) * 2.399963;
    vec2 offset = vec2(cos(a),sin(a)) * (.5 + float(i)/22.);
    float value = dot(texture(reduced,uv+offset*shadowUV).rgb,luma);
    float diff = value-center;
    float weight = (.2 + smoothstep(-.04,.06,diff)) * (1.-smoothstep(.2,.32,abs(diff)));
    light += value*weight;
    total += weight;
  }
  color = vec4(sum/weights, total > 0. ? light/total : center);
}`;

export const finalFragment = `#version 300 es
precision highp float;
uniform highp sampler2D camera, softened, mask;
uniform vec2 resolution, leftScale, rightScale;
uniform vec3 leftEye, rightEye;
uniform int matchedEye;
uniform vec4 lidBasis;
uniform vec2 turn, lidGains[5];
uniform float strength, chin;
uniform vec2 wrinkles, cheekShift;
uniform vec3 leftCheek, rightCheek;
uniform vec4 jaw, jawAxis;
uniform float cheek;
uniform bool filterSkin;
uniform bool activeEffects;
out vec4 color;

float fade(float r, float span) {
  float t = min(1.,(1.-r)/span);
  return t*t*t*(10. + t*(6.*t - 15.));
}

vec2 offsetAt(vec2 p, vec3 eye, vec2 scale, int side) {
  vec2 delta = p - eye.xy;
  float d = length(delta);
  if (d >= eye.z) return vec2(0.);
  // Spread the return to the original image over the outer 70%. Evaluate
  // from the rim inwards so the quintic and its first two derivatives vanish there.
  float r = d / eye.z;
  float weight = fade(r,.7);
  if (matchedEye == side) {
    // Inverse rotation in the inner-to-outer, upward frame. Preserve the
    // full angle at the corners and feather to identity outside them.
    vec2 local = vec2(dot(delta,lidBasis.xy),dot(delta,lidBasis.zw));
    vec2 q = local + fade(r,.5)*(turn.x*local + turn.y*vec2(local.y,-local.x));
    q.x *= mix(1.,1./scale.x,weight);
    float pos = clamp(q.x/eye.z/.15+2.,0.,4.);
    int i = min(3,int(pos));
    vec2 pair = mix(lidGains[i],lidGains[i+1],smoothstep(0.,1.,pos-float(i)));
    // Blend out lateral differences above/below the lid so steep changes
    // in the contour don't draw vertical streaks into the surrounding skin.
    pair = mix(pair,lidGains[2],smoothstep(.19,.51,abs(q.y)/eye.z));
    // Smooth the change in slope across the eye axis, too.
    float gain = mix(pair.y,pair.x,smoothstep(-.01,.01,q.y/eye.z));
    q.y *= mix(1.,1./(scale.x*gain),weight);
    q -= local;
    return q.x*lidBasis.xy + q.y*lidBasis.zw;
  }
  return delta * (1. / scale - 1.) * weight;
}

vec2 cheekOffset(vec2 p, vec3 area, float side, inout float light) {
  vec2 delta = p-area.xy;
  float t = max(0., 1.-dot(delta,delta)/max(1.,area.z*area.z));
  float weight = t*t*cheek;
  light += .045*weight;
  vec2 shift = side*cheekShift + vec2(cheekShift.y,-cheekShift.x)*1.55;
  return -(shift + .075*delta)*weight;
}

vec2 chinOffset(vec2 p) {
  // Work in face coordinates with the tip as origin. Fit the lower contour
  // through the tip and two jaw points, taper quickly on the neck side.
  vec2 delta = p-jaw.xy;
  vec2 along = jawAxis.xy, down = vec2(-along.y,along.x);
  float x = dot(delta,along), y = dot(delta,down);
  float lateral = x*jawAxis.z;
  float outside = y + lateral*lateral*jaw.z;
  float weight = (1.-smoothstep(.01,.078,outside*jawAxis.w))
               * (1.-smoothstep(.85,1.35,abs(lateral)))
               * (1.-smoothstep(.09,.26,-y*jawAxis.w));
  return (along*(x*.075) + down*jaw.w)*weight*chin;
}

void main() {
  vec2 p = vec2(gl_FragCoord.x, resolution.y - gl_FragCoord.y);
  float light = 0.;
  if (activeEffects) {
    vec2 offset = offsetAt(p, leftEye, leftScale,1) + offsetAt(p, rightEye, rightScale,2);
    if (cheek > 0.) {
      offset += cheekOffset(p,leftCheek,1.,light);
      offset += cheekOffset(p,rightCheek,-1.,light);
    }
    if (chin > 0.) offset += chinOffset(p);
    p += offset;
  }
  vec2 source = clamp(p / resolution, 0., 1.);
  color = texture(camera, source);
  if (filterSkin) {
    vec4 soft = texture(softened, source);
    vec3 coverage = texture(mask, source).rgb;
    vec3 detail = color.rgb - soft.rgb;
    float edge = smoothstep(.032, .10, dot(detail, detail));
    color.rgb = mix(color.rgb, soft.rgb + .10*detail, strength * coverage.r * (1.-edge));
    float shadow = max(0.,soft.a-dot(color.rgb,vec3(.299,.587,.114)));
    float lift = dot(wrinkles,coverage.gb) * (1.-smoothstep(.20,.32,shadow));
    color.rgb += .82*shadow*lift;
  }
  color.rgb *= 1.+min(light,.05);
}`;

// One instance per brow. Sample the source in the vertex shader so the
// number of camera reads is independent of the area covered by each strip.
const browVertex = `#version 300 es
precision highp float;
uniform highp sampler2D camera;
uniform vec2 resolution;
uniform vec4 bands[20];
uniform float amount;
out vec2 coord;
flat out vec3 ink;
void main() {
  int base = gl_InstanceID * 10;
  int row = gl_VertexID / 2;
  float side = gl_VertexID % 2 == 0 ? -1. : 1.;
  // The last row stores the extended centre. Keep the outer pair's direction.
  vec4 edges = bands[base+min(row,8)];
  vec2 p = (edges.xy+edges.zw)*.5;
  if (row == 9) p = mix(p,bands[base+9].xy,amount);
  vec2 down = edges.zw-edges.xy;
  // Keep the upper edge and the inner end in place. Grow over the lower hairs.
  float extra = .32*smoothstep(0.,2.,float(row));
  p += .5*extra*down;
  if (row > 6) {
    vec4 arch = bands[base+6], body = bands[base+4];
    float width = mix(length(arch.zw-arch.xy),.38*length(body.zw-body.xy),
                      smoothstep(6.,9.,float(row)));
    down *= width/max(length(down),.001);
  }
  p += .5*side*(1.+extra)*down;
  gl_Position = vec4((p/resolution*2.-1.)*vec2(1.,-1.),0.,1.);
  coord = vec2(float(row),side);
  float darkest = 2.;
  // Both strips use the darkest of the same ten samples, even in uneven light.
  for (int brow=0; brow<2; ++brow) {
    for (int i=2; i<=6; ++i) {
      vec4 band = bands[brow*10+i];
      vec2 sampleAt = mix(band.xy,band.zw,i%2 == 0 ? .5 : .7);
      vec3 rgb = textureLod(camera,sampleAt/resolution,0.).rgb;
      float light = dot(rgb,vec3(.299,.587,.114));
      if (light < darkest) {
        darkest = light;
        ink = rgb;
      }
    }
  }
}`;

const browFragment = `#version 300 es
precision highp float;
uniform float amount;
in vec2 coord;
flat in vec3 ink;
out vec4 color;
void main() {
  // Even coverage across the middle 66%, feathering only the outer 17% per side.
  float cover = (1.-smoothstep(.66,1.,abs(coord.y)))*smoothstep(0.,1.7,coord.x)
              * (1.-smoothstep(7.45,9.,coord.x));
  float opacity = .36*amount;
  color = vec4(mix(vec3(1.),ink,cover*opacity),1.);
}`;

function pass(gl, fragment, samplers, vertexSource = vertex) {
  const program = gl.createProgram();
  for (const [type, code] of [[gl.VERTEX_SHADER,vertexSource], [gl.FRAGMENT_SHADER,fragment]]) {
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
  let browPass, lastBrows;
  const timer = gpuTimer(gl, stats);
  const lidGains = new Float32Array(10);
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
  let geometry, geometryPoints;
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

  function draw(video, face, brows, browStrength) {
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
    const folds = (face?.folds || 0)/100, forehead = (face?.forehead || 0)/100;
    const filter = strength || folds || forehead;
    if (face && (face.cheek || face.chin || filter) && face.points !== geometryPoints) {
      geometryPoints = face.points;
      geometry = shapeGeometry(face.points);
    }
    if (filter) {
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
    const path = filter ? '多段 '+smallWidth+'×'+smallHeight : '單段';
    if (stats.path !== path) stats.gpuMs = null;
    stats.path = path;
    const sampling = timer?.begin();
    try {
      if (filter) {
        gl.viewport(0,0,smallWidth,smallHeight);
        gl.bindFramebuffer(gl.FRAMEBUFFER,buffers[0]);
        gl.useProgram(reduce.program);
        gl.uniform2f(reduce.uniforms.quarterStep,.25/smallWidth,.25/smallHeight);
        gl.drawArrays(gl.TRIANGLES,0,3);

        const radius = geometry.width * (.012 + .013*strength);
        const shadow = geometry.width * .045;
        gl.bindFramebuffer(gl.FRAMEBUFFER,buffers[1]);
        gl.useProgram(soften.program);
        gl.uniform1i(soften.uniforms.softenSkin,strength ? 1 : 0);
        gl.uniform1i(soften.uniforms.liftShadows,folds || forehead ? 1 : 0);
        gl.uniform2f(soften.uniforms.shadowUV,shadow/width,shadow/height);
        gl.uniform2f(soften.uniforms.radiusUV,radius/width,radius/height);
        gl.drawArrays(gl.TRIANGLES,0,3);
        gl.bindFramebuffer(gl.FRAMEBUFFER,null);
      }

      gl.viewport(0,0,width,height);
      gl.useProgram(final.program);
      const u = final.uniforms;
      gl.uniform2f(u.resolution,width,height);
      gl.uniform1i(u.activeEffects,face ? 1 : 0);
      gl.uniform1i(u.filterSkin,filter ? 1 : 0);
      gl.uniform1f(u.strength,strength);
      gl.uniform2f(u.wrinkles,folds,forehead);
      if (face) {
        gl.uniform1f(u.cheek,face.cheek/100);
        gl.uniform1f(u.chin,face.chin/100);
        if (face.cheek) {
          const {left,right,x,y,width:span} = geometry;
          gl.uniform3f(u.leftCheek,left.x,left.y,left.radius);
          gl.uniform3f(u.rightCheek,right.x,right.y,right.radius);
          gl.uniform2f(u.cheekShift,x*span*.009,y*span*.009);
        }
        if (face.chin) {
          const {tip,jaw,depth,width:span} = geometry;
          gl.uniform4f(u.jaw,tip.x,tip.y,depth,.012*span);
          gl.uniform4f(u.jawAxis,jaw.x,jaw.y,2/jaw.width,1/span);
        }
        const side = face.left.upper ? 1 : face.right.upper ? 2 : 0;
        gl.uniform1i(u.matchedEye,side);
        if (side) {
          const eye = side===1 ? face.left : face.right;
          const angle = eye.tilt*Math.PI/180;
          gl.uniform4fv(u.lidBasis,eye.basis);
          gl.uniform2f(u.turn,Math.cos(angle)-1,Math.sin(angle));
          for (let i=0;i<5;i++) {
            lidGains[2*i] = eye.upper[i];
            lidGains[2*i+1] = eye.lower[i];
          }
          gl.uniform2fv(u['lidGains[0]'],lidGains);
        }
        for (const name of ['left','right']) {
          const { x,y,radius,size,open } = face[name];
          gl.uniform3f(u[name+'Eye'],x,y,radius);
          gl.uniform2f(u[name+'Scale'],size,size*open);
        }
      }
      gl.drawArrays(gl.TRIANGLES,0,3);
      if (brows) {
        browPass ??= pass(gl,browFragment,{camera:0},browVertex);
        const { program, uniforms } = browPass;
        gl.useProgram(program);
        if (lastBrows !== brows) {
          gl.uniform4fv(uniforms['bands[0]'],brows.bands);
          gl.uniform2f(uniforms.resolution,width,height);
          lastBrows = brows;
        }
        gl.uniform1f(uniforms.amount,browStrength/100);
        // Multiply into the existing framebuffer, preserving its detail and alpha.
        gl.enable(gl.BLEND);
        gl.blendFuncSeparate(gl.DST_COLOR,gl.ZERO,gl.ZERO,gl.ONE);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP,0,20,2);
        gl.disable(gl.BLEND);
      }
    } finally {
      if (sampling) timer.end();
    }
  }
  return { draw, close() {
    timer?.close();
    buffers.forEach(buffer => gl.deleteFramebuffer(buffer));
    textures.forEach(tex => gl.deleteTexture(tex));
    gl.useProgram(null);
    if (browPass) gl.deleteProgram(browPass.program);
    for (const {program} of [reduce,soften,final]) gl.deleteProgram(program);
  } };
}
