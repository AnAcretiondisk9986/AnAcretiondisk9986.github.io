/**
 * HORIZON · disk.ts
 * 实时 WebGL 史瓦西黑洞光线追踪（引力透镜 + 多普勒增亮吸积盘 + 后台底图弯曲天球）。
 * - 自适应分辨率 + 离屏/隐藏自动暂停 + prefers-reduced-motion 单帧渲染
 * - 支持 VOID（暗）与 PLATE（照相底片）平滑切换
 * - 支持 jsDelivr 多镜像加载 sky 纹理，失败时保留纯程序星空
 */

const CDN_HOSTS = [
  'cdn.jsdelivr.net',
  'fastly.jsdelivr.net',
  'gcore.jsdelivr.net',
  'testingcf.jsdelivr.net',
];

const VERT = `
attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

const FRAG = `
precision highp float;

varying vec2 v_uv;

uniform vec2 u_res;
uniform float u_time;
uniform vec2 u_mouse;
uniform float u_scroll;
uniform float u_plate;
uniform float u_pulse;
uniform float u_flare;
uniform float u_hasTex;
uniform float u_texFade;
uniform sampler2D u_sky;
uniform sampler2D u_noise;

#define STEPS 104
#define RS 1.0
#define TAU 6.28318530718
#define INV_TAU 0.15915494309

float hash21(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx + 17.13) * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

vec2 rot2(vec2 v, float a) {
  float c = cos(a);
  float s = sin(a);
  return vec2(v.x * c - v.y * s, v.x * s + v.y * c);
}

// 单次硬件双线性纹理采样实现 3D 平滑值噪声（256 周期天然无缝，替代 8 次 hash31 ALU 计算）
float vnoise3(vec3 x) {
  vec3 p = floor(x);
  vec3 f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  vec2 uv = (p.xy + vec2(37.0, 17.0) * p.z) + f.xy;
  vec2 rg = texture2D(u_noise, (uv + 0.5) * (1.0 / 256.0)).rg;
  return mix(rg.x, rg.y, f.z);
}

// 单次纹理采样同时返回两路完全独立的 3D 平滑值噪声（云雾 .x + 暗尘 .y 共享一次硬件查表）
vec2 vnoise3Dual(vec3 x) {
  vec3 p = floor(x);
  vec3 f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  vec2 uv = (p.xy + vec2(37.0, 17.0) * p.z) + f.xy;
  vec4 t = texture2D(u_noise, (uv + 0.5) * (1.0 / 256.0));
  return mix(t.rb, t.ga, f.z);
}

// 3 阶世界空间连续分形噪声（用于盘面暗尘与深空星云）
float fbmWorld3(vec3 p) {
  float v = 0.0;
  float a = 0.54;
  mat2 m = mat2(0.80, -0.60, 0.60, 0.80);
  for (int i = 0; i < 3; i++) {
    v += a * vnoise3(p);
    p.xy = m * p.xy * 2.04 + vec2(17.3, -11.7);
    p.z = p.z * 2.0 + 31.0;
    a *= 0.48;
  }
  return v;
}

vec3 blackbody(float t) {
  // 高对比度炽烈黑体等离光谱：暗黑余烬 -> 深炽红 -> 烈焰等离橙 -> 熔金 -> 白炽核
  t = clamp(t, 0.0, 1.0);
  vec3 c0 = vec3(0.32, 0.01, 0.005);
  vec3 c1 = vec3(0.95, 0.16, 0.01);
  vec3 c2 = vec3(1.00, 0.50, 0.04);
  vec3 c3 = vec3(1.00, 0.82, 0.34);
  vec3 c4 = vec3(1.00, 0.97, 0.84);
  if (t < 0.25) return mix(c0, c1, t / 0.25);
  if (t < 0.55) return mix(c1, c2, (t - 0.25) / 0.30);
  if (t < 0.84) return mix(c2, c3, (t - 0.55) / 0.29);
  return mix(c3, c4, (t - 0.84) / 0.16);
}

vec3 acesTone(vec3 x) {
  float a = 2.51;
  float b = 0.03;
  float c = 2.43;
  float d = 0.59;
  float e = 0.14;
  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
}

vec3 boostSaturation(vec3 col, float sat) {
  float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
  return max(vec3(0.0), mix(vec3(luma), col, sat));
}

// 无极区与接缝的立方体贴图深空星云 + 暗尘埃分子云带 + 多阶星尘场
vec3 sampleSky(vec3 dir, float lensing) {
  vec3 ad = abs(dir);
  vec2 suv;
  float faceId;
  if (ad.x >= ad.y && ad.x >= ad.z) {
    suv = dir.yz / ad.x;
    faceId = dir.x > 0.0 ? 0.0 : 1.0;
  } else if (ad.y >= ad.x && ad.y >= ad.z) {
    suv = dir.xz / ad.y;
    faceId = dir.y > 0.0 ? 2.0 : 3.0;
  } else {
    suv = dir.xy / ad.z;
    faceId = dir.z > 0.0 ? 4.0 : 5.0;
  }

  // 略微倾斜的深空星系盘面，使星云薄雾与暗尘埃带绕黑洞引力透镜自然铺展
  vec3 nDir = normalize(vec3(
    dir.x * 0.94 - dir.y * 0.34,
    dir.y * 0.86 + dir.z * 0.38 + dir.x * 0.34,
    dir.z * 0.92 - dir.y * 0.38
  ));
  float band = exp(-abs(nDir.y) * 1.95);
  float wideBand = exp(-abs(nDir.y) * 0.82);

  // 双通道纹理噪声合并采样星云主形、细缕与暗分子尘埃裂谷（仅 4 次硬件查表替代原先 10 次）
  vec2 skyA1 = vnoise3Dual(nDir * 2.25 + vec3(3.4, 1.8, 7.6));
  vec2 skyA2 = vnoise3Dual(nDir * 4.65 + vec3(19.2, 5.7, 2.9));
  float nebWarp = skyA1.x * 0.62 + skyA2.x * 0.38;
  float dustRift = skyA1.y * 0.56 + skyA2.y * 0.44;
  vec2 skyB1 = vnoise3Dual(nDir * 4.15 + vec3(nebWarp * 1.55, -nebWarp * 1.20, 11.4));
  vec2 skyB2 = vnoise3Dual(nDir * 8.60 + vec3(skyB1.x * 1.35, 2.3, 19.0));
  float nebCloud = skyB1.x * 0.64 + skyB2.x * 0.36;
  float nebFine = skyB2.y;
  float darkLane = smoothstep(0.44, 0.76, dustRift) * (0.48 + 0.52 * band);

  // 幽深靛蓝/蓝灰冷星云 + 温暖琥珀红褐尘云，与黑洞炽橙吸积盘形成丰富冷暖纵深
  vec3 baseVoid = vec3(0.012, 0.014, 0.026);
  float mistShape = smoothstep(0.24, 0.78, nebWarp * 0.56 + nebCloud * 0.44);
  float plumeShape = smoothstep(0.38, 0.84, nebCloud * 0.68 + nebFine * 0.32);
  vec3 coolMist = vec3(0.095, 0.145, 0.275) * wideBand * mistShape;
  vec3 slateTeal = vec3(0.068, 0.155, 0.220) * band * plumeShape;
  vec3 warmNeb = vec3(0.285, 0.110, 0.048) * band * smoothstep(0.34, 0.82, nebCloud * 0.68 + nebWarp * 0.32);
  vec3 amberDust = vec3(0.380, 0.185, 0.075) * band * smoothstep(0.54, 0.88, nebCloud) * (1.0 - 0.45 * darkLane);

  vec3 cosmos = baseVoid + (coolMist + slateTeal + warmNeb + amberDust) * (1.0 - 0.86 * darkLane);
  // 透镜爱因斯坦环外缘星云柔和增亮，凸显背景星云被引力场拉弯的立体感
  cosmos *= mix(1.0, 1.54, clamp((lensing - 1.0) * 0.48, 0.0, 1.0));

  vec2 uv01 = suv * 0.5 + 0.5;
  float starOcc = 1.0 - 0.76 * darkLane;

  // 主亮星层
  vec2 g1 = uv01 * 144.0;
  vec2 id1 = floor(g1);
  vec2 fv1 = fract(g1) - 0.5;
  float h1 = hash21(id1 + faceId * 131.0);
  float s1 = smoothstep(0.984, 0.9994, h1) * smoothstep(0.24, 0.02, length(fv1));
  vec3 stars = mix(vec3(1.0, 0.82, 0.54), vec3(0.54, 0.80, 1.0), hash21(id1 + faceId * 71.0 + 7.1)) * s1 * 2.35;

  // 中等星点层
  vec2 g2 = uv01 * 268.0;
  vec2 id2 = floor(g2);
  vec2 fv2 = fract(g2) - 0.5;
  float s2 = smoothstep(0.988, 0.9996, hash21(id2 + faceId * 197.0)) * smoothstep(0.19, 0.015, length(fv2));
  stars += mix(vec3(0.84, 0.90, 1.0), vec3(1.0, 0.78, 0.56), hash21(id2 + faceId * 37.0)) * s2 * 1.32;

  // 密集细碎星尘微粒层（沿星云亮带自然聚集）
  vec2 g3 = uv01 * 420.0;
  vec2 id3 = floor(g3);
  vec2 fv3 = fract(g3) - 0.5;
  float s3 = smoothstep(0.970, 0.9990, hash21(id3 + faceId * 251.0)) * smoothstep(0.24, 0.03, length(fv3));
  stars += vec3(0.96, 0.86, 0.72) * s3 * (0.35 + 0.95 * band * nebCloud) * 0.92;

  return cosmos + stars * starOcc * lensing;
}

// 吸积盘轨道细微尘埃微粒与灼热碎屑（受 lensAA 抗锯齿门控，零闪烁）
float evalDustMotes(float ang01, float hr, float dr, float N, float spiralC, float infallV, float seedOff, float aaSoft) {
  float invSqrtR = inversesqrt(max(hr, 0.55));
  float angSpiral01 = fract(ang01 + (spiralC * INV_TAU) * invSqrtR);
  float rAdv = hr + mod(infallV * u_time, 256.0 * dr);

  float rCoord = rAdv / dr;
  float aCoord = angSpiral01 * N;
  float ir0 = mod(floor(rCoord) + 256.0, 256.0);
  float fr = fract(rCoord);
  float ia0 = mod(floor(aCoord) + N, N);
  float fa = fract(aCoord);

  vec2 seed = vec2(ir0 + seedOff * 29.1, ia0 + seedOff * 43.3);
  float p = hash21(seed);
  if (p < 0.34) return 0.0;

  float offR = 0.20 + hash21(seed + vec2(7.3, 19.7)) * 0.60;
  float offA = 0.20 + hash21(seed + vec2(31.1, 11.9)) * 0.60;
  float dR = (fr - offR) / (0.19 * aaSoft);
  float dA = (fa - offA) / (0.42 * aaSoft);
  float speck = exp(-(dR * dR * 3.0 + dA * dA * 1.9));
  return speck * smoothstep(0.34, 0.98, p);
}

// 画面前景与周缘缓慢飘移的双景深宇宙尘埃浮粒（营造真实深空微尘氛围）
vec2 evalForegroundDust(vec2 p, float t) {
  float warmDust = 0.0;
  float crispDust = 0.0;
  for (int layer = 0; layer < 2; layer++) {
    float fl = float(layer);
    float scale = mix(8.2, 18.5, fl);
    vec2 drift = vec2(t * (0.026 + 0.016 * fl), -t * (0.012 + 0.009 * fl));
    vec2 par = u_mouse * (0.055 + 0.036 * fl);
    vec2 q = rot2(p + par, 0.42 * fl + t * 0.010 * (1.2 - 0.4 * fl)) * scale + drift;
    vec2 id = floor(q);
    vec2 fv = fract(q) - 0.5;
    float h = hash21(id + vec2(fl * 73.1, fl * 19.7));
    if (h > 0.58) {
      vec2 off = (vec2(hash21(id + 11.3), hash21(id + 47.9)) - 0.5) * 0.64;
      float d = length(fv - off);
      float sz = 0.62 + 0.78 * fract(h * 17.3);
      float rad = mix(0.064, 0.038, fl) * sz;
      float twinkle = 0.68 + 0.32 * sin(t * (1.1 + fract(h * 9.1) * 1.9) + h * 42.0);
      float strength = smoothstep(0.58, 0.99, h) * twinkle;
      warmDust += smoothstep(rad * 2.1, rad * 0.15, d) * strength * mix(0.58, 0.28, fl);
      crispDust += smoothstep(rad, rad * 0.10, d) * strength * mix(0.95, 0.68, fl);
    }
  }
  return vec2(crispDust, warmDust);
}

// 无缝极坐标加速发光物质团块/拖尾流束层（严格按整数 N 周向周期包裹，零接缝）
vec2 evalClumpLayer(
  float ang01,
  float hr,
  float dr,
  float N,
  float spiralC,
  float infallV,
  float seedOff,
  float radialRangeMin,
  float radialRangeMax,
  float aaSoft
) {
  float bandMask = smoothstep(radialRangeMin, radialRangeMin + 0.30, hr)
                 * smoothstep(radialRangeMax, radialRangeMax - 0.90, hr);
  if (bandMask <= 0.001) return vec2(0.0);

  float invSqrtR = inversesqrt(max(hr, 0.55));
  float angSpiral01 = fract(ang01 + (spiralC * INV_TAU) * invSqrtR);
  float rAdv = hr + mod(infallV * u_time, 256.0 * dr);

  float rCoord = rAdv / dr;
  float aCoord = angSpiral01 * N;

  float ir0 = floor(rCoord);
  float fr = fract(rCoord);
  float ia0 = mod(floor(aCoord), N);
  float fa = fract(aCoord);

  float glowSum = 0.0;
  float heatSum = 0.0;

  // 局部 3x3 邻域：粒子偏移与轮廓严格在 0.70 单元内归零，绝不截断或产生接缝
  for (int j = -1; j <= 1; j++) {
    float cellR = mod(ir0 + float(j) + 256.0, 256.0);
    for (int k = -1; k <= 1; k++) {
      float cellA = mod(ia0 + float(k) + N, N);
      vec2 seed = vec2(cellR + seedOff * 19.3, cellA + seedOff * 37.7);
      float presence = hash21(seed);
      if (presence < 0.30) continue;

      float h1 = hash21(seed + vec2(11.3, 27.9));
      float h2 = hash21(seed + vec2(43.7, 9.1));
      float h3 = hash21(seed + vec2(71.9, 53.3));

      float offR = (h1 - 0.5) * 0.44;
      float offA = (h2 - 0.5) * 0.44;

      float dR = float(j) + offR - fr;
      float dA = float(k) + offA - fa;

      float env = smoothstep(0.70, 0.40, abs(dA)) * smoothstep(0.70, 0.40, abs(dR));
      if (env <= 0.0) continue;

      // 越接近黑洞视界，物质被潮汐拉伸得越细长且速度感越强
      float innerTight = mix(0.30, 0.44, clamp((hr - 1.42) / 5.2, 0.0, 1.0)) * aaSoft;
      // 顺行前缘紧凑锐利，后方（dA < 0）拖拽出炽热彗星等离子尾迹
      float tailSpan = dA < 0.0 ? 0.68 : 0.21;

      float nr = dR / innerTight;
      float na = dA / tailSpan;
      float tail = env * exp(-(nr * nr * 3.2 + na * na * 2.8));

      float nrCore = dR / (innerTight * 0.55);
      float naCore = dA / (0.20 * aaSoft);
      float head = env * exp(-(nrCore * nrCore * 3.0 + naCore * naCore * 4.2));

      float lum = (0.48 + 0.92 * pow(presence, 1.4)) * (tail * 0.86 + head * 1.45 / aaSoft);
      glowSum += lum;
      heatSum += lum * (0.42 + 0.58 * h3);
    }
  }

  return vec2(glowSum, heatSum) * bandMask;
}

void main() {
  vec2 aspect = vec2(u_res.x / max(u_res.y, 1.0), 1.0);
  // 宽屏把黑洞放置在右侧黄金视点，给左侧标题让出构图呼吸空间
  float shiftX = mix(0.0, 0.19, smoothstep(1.05, 1.5, aspect.x));
  vec2 p = (v_uv - 0.5) * 2.0 * aspect - vec2(shiftX * aspect.x, 0.0);

  // 更富有张力的近距视角 + 呼吸微动 + 鼠标视差 + 滚屏下潜
  float camDist = mix(8.75, 4.75, clamp(u_scroll, 0.0, 1.0)) + 0.16 * sin(u_time * 0.37);
  float yaw = u_mouse.x * 0.36 + u_time * 0.085;
  float pitch = 0.24 - u_mouse.y * 0.23 + u_scroll * 0.15 + 0.022 * sin(u_time * 0.29);

  vec3 ro = vec3(
    camDist * cos(pitch) * sin(yaw),
    camDist * sin(pitch),
    camDist * cos(pitch) * cos(yaw)
  );
  vec3 target = vec3(0.0, 0.0, 0.0);
  vec3 fwd = normalize(target - ro);
  vec3 right = normalize(cross(fwd, vec3(0.0, 1.0, 0.0)));
  vec3 up = cross(right, fwd);
  float roll = -0.17 + u_mouse.x * 0.075 + 0.018 * cos(u_time * 0.24);
  vec3 rTilt = right * cos(roll) + up * sin(roll);
  vec3 uTilt = up * cos(roll) - right * sin(roll);
  vec3 rd = normalize(fwd * 1.60 + rTilt * p.x + uTilt * p.y);

  vec3 hVec = cross(ro, rd);
  float h2 = dot(hVec, hVec);

  vec3 pos = ro;
  vec3 vel = rd;
  vec3 col = vec3(0.0);
  float trans = 1.0;
  float minR = 1e6;
  bool captured = false;
  int crossings = 0;

  float diskIn = 1.40;
  float diskOut = 9.40;
  float plasmaShift = mod(0.84 * u_time, 512.0);
  float mistAccum = 0.0;
  // 预计算三维体积云二阶旋转矩阵，避免在光线步进循环内重复计算 sin/cos
  float octAng = -u_time * 0.085;
  float octC = cos(octAng);
  float octS = sin(octAng);
  mat2 rotOct2 = mat2(octC, -octS, octS, octC) * mat2(0.80, -0.60, 0.60, 0.80);

  for (int i = 0; i < STEPS; i++) {
    float r2 = dot(pos, pos);
    if (r2 < 1.0) {
      captured = true;
      break;
    }
    if (r2 > 240.0 && dot(pos, vel) > 0.0) {
      break;
    }
    float invR = inversesqrt(r2);
    float r = r2 * invR;

    // 双层平滑自适应步长：赤道盘精步、外围体积云高效步长、远距大步快进，兼顾 60fps 与零切片条纹
    float dt = clamp(0.112 * (r - 0.84), 0.032, 1.05);
    float absYPos = abs(pos.y);
    if (absYPos < 2.20 && r < 11.2) {
      float nearHalo = (1.0 - smoothstep(0.65, 2.05, absYPos)) * (1.0 - smoothstep(diskOut, diskOut + 1.6, r));
      float nearCore = (1.0 - smoothstep(0.16, 0.72, absYPos)) * (1.0 - smoothstep(diskOut - 0.4, diskOut + 0.9, r));
      dt = mix(dt, min(dt, 0.36), nearHalo);
      dt = mix(dt, min(dt, 0.195), nearCore);

      // 单通道双路硬件纹理采样三维翻涌云雾 + 吸光冷尘埃环（每步仅 2 次纹理查表 + 1 次旋转）
      if (r2 > 1.54) {
        float hrV2 = dot(pos.xz, pos.xz);
        float invHrV = inversesqrt(max(hrV2, 1e-6));
        float hrV = hrV2 * invHrV;
        float hCloud = 0.26 + 0.092 * hrV + 0.30 * exp(-(hrV - 2.15) * (hrV - 2.15));
        float cloudEnv = exp(-(pos.y * pos.y) / (hCloud * hCloud)) * smoothstep(1.26, 2.05, hrV) * smoothstep(10.8, 3.2, hrV);
        float hDust = 0.25 + 0.142 * max(hrV - 1.75, 0.0);
        float dustEnv = exp(-(pos.y * pos.y) / (hDust * hDust)) * smoothstep(2.00, 3.45, hrV) * smoothstep(11.1, 6.2, hrV);

        if ((cloudEnv > 0.036 || dustEnv > 0.036) && hrV > 1.30) {
          float invSqrtV = inversesqrt(max(hrV, 0.55));
          vec3 tangV = vec3(-pos.z, 0.0, pos.x) * invHrV;
          float vOrbV = clamp(0.66 * invSqrtV, 0.0, 0.70);
          float dRaw = clamp(1.0 + vOrbV * dot(tangV, vel), 0.36, 2.10);
          float dopV = dRaw * dRaw;

          vec2 pSwirl = rot2(pos.xz, 2.15 * invSqrtV - u_time * 0.14);
          vec2 n1 = vnoise3Dual(vec3(pSwirl * 0.58, pos.y * 1.42));
          vec2 n2 = vnoise3Dual(vec3((rotOct2 * pSwirl) * 1.32 + vec2(17.3, -11.4), pos.y * 2.68 + 31.0));
          vec2 cdNoise = n1 * 0.60 + n2 * 0.40;
          float cNoise = cdNoise.x;
          float dNoise = cdNoise.y;

          float mistAlpha = 0.0;
          vec3 vCol = vec3(0.0);
          if (cloudEnv > 0.036) {
            float cloudPuff = smoothstep(0.38, 0.85, cNoise);
            float mistDens = cloudEnv * (0.06 + 0.94 * cloudPuff * cloudPuff);
            float vTemp = clamp(sqrt(1.52 * invHrV) * 0.64 + cNoise * 0.24 + (dopV - 1.0) * 0.09, 0.0, 1.0);
            vec3 outerMistTint = mix(vec3(0.72, 0.26, 0.10), vec3(0.38, 0.18, 0.24), smoothstep(5.0, 9.6, hrV));
            vCol = mix(blackbody(vTemp), outerMistTint, smoothstep(3.5, 8.6, hrV) * 0.60) * dopV * 1.16;
            mistAlpha = clamp(mistDens * dt * 0.84, 0.0, 0.36);
          }

          float dustExt = 0.0;
          vec3 dustGlow = vec3(0.0);
          if (dustEnv > 0.036) {
            float dustClump = smoothstep(0.43, 0.82, dNoise) * dustEnv;
            float rimScatter = smoothstep(0.26, 0.56, dNoise) * (1.0 - 0.74 * smoothstep(0.54, 0.84, dNoise)) * dustEnv;
            float coreLight = 1.0 / (0.28 + 0.11 * hrV2);
            dustGlow = mix(vec3(0.52, 0.16, 0.05), vec3(1.00, 0.46, 0.12), clamp(coreLight * 1.35, 0.0, 1.0))
                     * rimScatter * (0.50 + 0.50 * dopV) * coreLight * 1.92;
            dustExt = clamp(dustClump * dt * 2.25, 0.0, 0.66);
          }

          col += trans * (vCol * mistAlpha + dustGlow * dt * 0.76);
          mistAccum += trans * mistAlpha;
          trans *= (1.0 - mistAlpha * 0.40) * (1.0 - dustExt);
          if (trans < 0.015) break;
        }
      }
    }

    vec3 prevPos = pos;
    // RK2 中点法严格守恒角动量积分史瓦西零测地线
    float invR2 = invR * invR;
    float invR5 = min(invR2 * invR2 * invR, 40.0);
    vec3 acc1 = -1.5 * h2 * pos * invR5;
    vec3 midVel = normalize(vel + acc1 * (0.5 * dt));
    vec3 midPos = pos + midVel * (0.5 * dt);
    float mr2 = dot(midPos, midPos);
    float minvR = inversesqrt(max(mr2, 0.01));
    float minvR2 = minvR * minvR;
    float minvR5 = min(minvR2 * minvR2 * minvR, 40.0);
    vec3 acc2 = -1.5 * h2 * midPos * minvR5;
    vel = normalize(vel + acc2 * dt);
    pos += midVel * dt;

    // 连续线段最近距计算（消除光子环离散步进虚线噪点）
    vec3 seg = pos - prevPos;
    float tSeg = clamp(-dot(prevPos, seg) / max(dot(seg, seg), 1e-6), 0.0, 1.0);
    minR = min(minR, length(prevPos + seg * tSeg));

    // 严格单次赤道面穿越判定
    if ((prevPos.y > 0.0 && pos.y <= 0.0) || (prevPos.y < 0.0 && pos.y >= 0.0)) {
      float frac = abs(prevPos.y) / max(abs(prevPos.y - pos.y), 1e-5);
      vec3 hit = mix(prevPos, pos, frac);
      float hr = length(hit.xz);
      if (hr > diskIn && hr < diskOut) {
        crossings += 1;
        // 综合光线偏折角、是否绕过黑洞背面与二次穿越次数做物理低通抗锯齿，彻底消灭压缩透镜环噪点
        float bend = 1.0 - clamp(dot(rd, normalize(vel)), -1.0, 1.0);
        float isBack = dot(hit, ro) < 0.0 ? 0.55 : 0.0;
        float lensAA = smoothstep(0.18, 0.90, bend) + (crossings > 1 ? 0.95 : 0.0) + isBack * smoothstep(0.08, 0.35, bend);
        float aaSoft = min(1.0 + 1.35 * lensAA, 2.15);
        float midMask = smoothstep(1.45, 0.20, lensAA);
        float highMask = smoothstep(0.85, 0.08, lensAA);
        float clumpMacroMask = smoothstep(1.85, 0.45, lensAA);
        float clumpDetailMask = smoothstep(1.10, 0.25, lensAA);

        vec2 dirXZ = hit.xz / hr;
        float invSqrtR = inversesqrt(max(hr, 0.55));
        float spiralAngle = 15.8 * invSqrtR;
        vec2 pRot = rot2(dirXZ, spiralAngle);
        float rAdv = hr + plasmaShift;

        // 4 层严格无缝旋转 3D 螺旋等离子体湍流（低频保底，高频按 highMask 门控早退省算力）
        float warp = vnoise3(vec3(pRot * 2.4, rAdv * 0.5));
        vec2 pWarp1 = rot2(pRot, (warp - 0.5) * 1.25);
        float arms = mix(0.54, vnoise3(vec3(pWarp1 * 5.0, rAdv * 1.0)), 0.25 + 0.75 * midMask);
        float streams = 0.50;
        float fine = 0.50;
        float dustGrit = 0.50;
        float dustFine = 0.50;
        if (highMask > 0.02) {
          vec2 pWarp2 = rot2(pRot, (arms - 0.5) * 1.55 + (warp - 0.5) * 0.75);
          streams = mix(0.50, vnoise3(vec3(pWarp2 * 10.0, rAdv * 2.0)), highMask);
          fine = mix(0.50, vnoise3(vec3(rot2(pRot, (streams - 0.5) * 1.2) * 18.0, rAdv * 4.0)), highMask * highMask);
          vec2 dg = vnoise3Dual(vec3(pWarp2 * 34.0, rAdv * 5.0));
          dustGrit = mix(0.50, dg.x, highMask);
          dustFine = mix(0.50, dg.y, highMask * highMask);
        }

        // 深邃磁力剪切暗隙 + 脊状炽白等离子丝纹 + 盘内暗尘埃丝带（打破光滑丝带感）
        float ridge = 1.0 - abs(2.0 * streams - 1.0);
        float filaments = pow(clamp(ridge, 0.0, 1.0), 1.85);
        float lanes = 0.09 + 0.91 * pow(smoothstep(0.20, 0.90, arms * 0.54 + filaments * 0.46), 1.48);
        float gritTex = 0.68 + 0.62 * smoothstep(0.22, 0.86, dustGrit * 0.6 + dustFine * 0.4);

        // 嵌入盘面中外的暗尘埃遮光带（吞噬局部亮度、保留暖红余烬边界）
        float darkDustLane = 0.0;
        if (hr > 2.05) {
          float darkBandN = fbmWorld3(vec3(pWarp1 * 3.8 + vec2(3.7, -2.1), rAdv * 0.68 + 13.0));
          darkDustLane = smoothstep(0.50, 0.80, darkBandN)
                       * smoothstep(2.05, 3.65, hr)
                       * (0.45 + 0.55 * midMask);
        }

        float radialFade = smoothstep(diskIn, diskIn + 0.28, hr) * smoothstep(diskOut, 2.35, hr);
        float gravRedshift = sqrt(clamp(1.0 - 0.96 / max(hr, 1.02), 0.12, 1.0));

        float plasmaDensity = radialFade * (0.14 + 0.86 * arms) * (0.42 + 0.78 * fine) * lanes * gritTex;

        // 两层流畅、无锯齿、加速绕转的发光气云团块与彗星拖尾（合并内盘增亮并按掩码早退，省去第 3 轮 3x3 循环）
        float ang01 = atan(hit.z, hit.x) * INV_TAU + 0.5;
        vec2 cMacro = clumpMacroMask > 0.01
          ? evalClumpLayer(ang01, hr, 0.92, 10.0, 14.0, 0.68, 1.0, diskIn + 0.15, diskOut - 0.3, aaSoft) * clumpMacroMask
          : vec2(0.0);
        vec2 cMid = clumpDetailMask > 0.01
          ? evalClumpLayer(ang01, hr, 0.48, 19.0, 18.5, 1.08, 2.0, diskIn, diskOut - 1.1, aaSoft) * clumpDetailMask
          : vec2(0.0);
        float innerBoost = 1.0 + 0.65 * smoothstep(4.6, 1.6, hr);

        float wispBreakup = mix(1.0, 0.54 + 0.72 * smoothstep(0.24, 0.86, fine * 0.55 + dustGrit * 0.45), highMask);
        float rawClump = cMacro.x * 0.92 + cMid.x * 1.52 * innerBoost;
        float clumpLum = rawClump * wispBreakup;
        float clumpHeat = (cMacro.y * 0.92 + cMid.y * 1.52 * innerBoost) / max(rawClump, 1e-4);
        float cInnerBlue = cMid.x * smoothstep(4.6, 1.6, hr);

        // 沿开普勒螺旋切变高速飘洒的细微发光星尘与外盘灼热碎屑微粒（仅在前景清晰区计算）
        float dustMotes = 0.0;
        if (highMask > 0.03) {
          float motes1 = evalDustMotes(ang01, hr, 0.28, 38.0, 17.5, 1.02, 4.0, aaSoft);
          float motes2 = evalDustMotes(ang01, hr, 0.19, 60.0, 21.5, 1.42, 7.0, aaSoft);
          float motesOuter = hr > 2.6 ? evalDustMotes(ang01, hr, 0.38, 28.0, 13.0, 0.62, 11.0, aaSoft) * smoothstep(2.6, 4.8, hr) : 0.0;
          dustMotes = (motes1 * 1.10 + motes2 * 0.88 + motesOuter * 1.25) * highMask * radialFade * (0.55 + 0.45 * lanes);
        }

        // 强相对论多普勒聚束
        vec3 tang = normalize(vec3(-hit.z, 0.0, hit.x));
        float vOrb = clamp(0.75 * invSqrtR, 0.0, 0.78);
        float cosTheta = dot(tang, normalize(vel));
        float doppler = pow(clamp(1.0 + vOrb * cosTheta, 0.26, 2.35), 2.82);

        float baseTemp = pow(diskIn / hr, 0.68) * 0.66 + arms * 0.18 + filaments * 0.16 + (doppler - 1.0) * 0.14 - darkDustLane * 0.42;
        float totalTemp = clamp(baseTemp + clamp(clumpLum * 0.20, 0.0, 0.40), 0.0, 1.0);

        // 适度压低连续底盘亮度，让高能气云团块、细碎发光微尘与暗尘遮光带形成丰富层次
        vec3 diskCol = blackbody(totalTemp) * doppler * 1.10 * (1.0 - 0.78 * darkDustLane);
        // 暗尘带被盘面强光透射出的暖铜红余烬边缘
        float dustEdgeGlow = darkDustLane * (1.0 - darkDustLane) * 4.0 * radialFade;
        diskCol += vec3(0.86, 0.24, 0.06) * dustEdgeGlow * doppler * 1.05;

        vec3 clumpCol = mix(vec3(1.00, 0.46, 0.06), vec3(1.00, 0.95, 0.78), clamp(clumpHeat, 0.0, 1.0));
        diskCol += clumpCol * clumpLum * doppler * (1.42 + 0.78 * smoothstep(4.6, 1.5, hr)) * (1.0 - 0.62 * darkDustLane);

        // 灼热发光微尘粒（在气流与暗尘边沿闪烁星尘碎屑感）
        vec3 moteCol = mix(vec3(1.00, 0.66, 0.28), vec3(1.00, 0.97, 0.84), smoothstep(6.2, 1.8, hr));
        diskCol += moteCol * dustMotes * (0.45 + 0.75 * doppler) * 2.85;

        // 顺行极速内缘等离子蓝移电弧 + 逆行侧深红余烬
        diskCol += vec3(0.28, 0.62, 1.00) * pow(max(0.0, doppler - 1.46), 1.35) * (0.20 + 0.44 * cInnerBlue);
        diskCol += vec3(0.58, 0.04, 0.03) * max(0.0, 1.0 - doppler) * 0.46;
        diskCol *= gravRedshift;

        // 暗尘带同样贡献不透明度，使前方冷尘能真正遮挡背后的热盘与星空
        float alpha = clamp((plasmaDensity * 0.78 + clumpLum * 0.66 * radialFade + darkDustLane * 0.58 * radialFade + dustMotes * 0.35), 0.0, 0.985);
        col += trans * diskCol * alpha;
        trans *= (1.0 - alpha);
        if (trans < 0.015) break;
      }
    }
  }

  // 若光线在临界轨道缠绕耗尽步数且仍困在光子球内侧，视为被视界捕获，防止漏出背景星点
  if (!captured && minR < 1.46) {
    captured = true;
  }

  // 锐利顺滑双阶爱因斯坦光子环 + 绕环疾驰的相对论耀斑脉冲（完全连续无阶跃）
  vec2 screenDir = p / max(length(p), 1e-4);
  float ringPulse1 = vnoise3(vec3(rot2(screenDir, -u_time * 2.45) * 4.5, mod(u_time * 0.70, 256.0)));
  float ringPulse2 = vnoise3(vec3(rot2(screenDir, -u_time * 4.25) * 8.5, mod(u_time * 1.15, 256.0)));
  float ringArc = 0.72 + 0.68 * smoothstep(0.38, 0.92, ringPulse1 * 0.6 + ringPulse2 * 0.4);
  float ringDoppler = 1.0 - 0.34 * clamp(p.x * 0.42, -1.0, 1.0);

  float escapeFade = smoothstep(1.36, 1.52, minR);
  float sharpRing = exp(-abs(minR - 1.50) * 14.5) * mix(0.48, 1.45, escapeFade);
  float secondaryRing = exp(-abs(minR - 1.56) * 6.8) * mix(0.28, 0.95, escapeFade);
  float coronaGlow = exp(-abs(minR - 1.62) * 3.0) * mix(0.18, 0.82, escapeFade);

  float ringBoost = 1.0 + 0.42 * u_scroll + 0.36 * u_flare + 0.65 * u_pulse;
  // 前景盘面与尘雾遮挡下方光子环时柔和衰减锐环，保持自然透视而不显生硬圆边
  float ringVis = trans * mix(0.60, 1.0, trans);

  col += ringVis * (
    vec3(1.00, 0.92, 0.66) * sharpRing * 1.72 * ringArc +
    vec3(1.00, 0.48, 0.08) * secondaryRing * 1.32 * (0.85 + 0.3 * ringPulse1) +
    vec3(1.00, 0.24, 0.04) * coronaGlow * 1.18
  ) * ringDoppler * ringBoost;

  // 极区同步辐射等离子日冕 + 点击触发的南北极相对论高能喷流射线（严格位于事件视界阴影之外，不污染纯粹黑核）
  vec2 pAxis = rot2(p, roll);
  float absY = abs(pAxis.y);
  float absX = abs(pAxis.x);
  float poleOutside = captured ? 0.0 : smoothstep(1.48, 1.82, minR);
  // 抛物线磁喷嘴准直包络：从南北极事件视界外缘极窄束流向外柔和扩散
  float nozzleW = 0.036 + 0.068 * pow(max(absY - 0.36, 0.0), 0.92);
  float idleCore = poleOutside * exp(-pow(absX / (nozzleW * 1.35), 2.0)) * smoothstep(0.46, 0.82, absY) * smoothstep(2.05, 0.72, length(pAxis));
  if (idleCore > 0.004) {
    float jetNoise = vnoise3(vec3(pAxis * vec2(10.0, 2.2), mod(u_time * 1.6, 256.0) - absY * 2.4));
    float jetStreak = pow(clamp(jetNoise, 0.0, 1.0), 2.0) * idleCore;
    vec3 jetCol = mix(vec3(0.32, 0.66, 1.00), vec3(1.00, 0.68, 0.34), smoothstep(0.62, 1.45, absY));
    col += trans * jetCol * jetStreak * (0.42 + 0.42 * u_flare);
  }

  // 点击黑洞时从南北极沿磁轴猛烈喷射相对论高能射线束（无廉价同心圆波）
  if (u_pulse > 0.002) {
    float progress = 1.0 - u_pulse;
    float envFade = pow(u_pulse, 0.72) * smoothstep(0.0, 0.08, progress);
    // 主喷流前方高速激波锋面，从视界两极沿南北极磁轴冲出至画面外缘
    float frontY = mix(0.28, 3.10, pow(progress, 0.78));
    float tailLen = mix(0.35, 1.45, progress);
    float beamTravel = smoothstep(0.24, 0.48, absY) * smoothstep(frontY + 0.28, frontY - 0.12, absY);
    float beamTrail = exp(-max(0.0, frontY - absY) / max(tailLen, 0.1));

    // 紧束准直内核 + 外围激波羽鞘 + 高速等离子节结纹理
    float jetNozzle = 0.022 + 0.052 * pow(max(absY - 0.24, 0.0), 0.85);
    float beamCore = exp(-pow(absX / (jetNozzle * 0.55), 2.0));
    float beamSheath = exp(-pow(absX / (jetNozzle * 2.15), 2.0));
    float beamRays = vnoise3(vec3(pAxis.x / max(jetNozzle, 0.02) * 1.4, absY * 5.2 - progress * 9.5, mod(u_time * 1.8, 256.0)));
    float filament = 0.45 + 0.95 * pow(clamp(beamRays, 0.0, 1.0), 1.6);

    float jetIntensity = beamTravel * beamTrail * envFade * filament;
    vec3 coreCol = vec3(0.86, 0.94, 1.00) * beamCore * 2.35;
    vec3 plasmaCol = mix(vec3(0.32, 0.66, 1.00), vec3(1.00, 0.52, 0.14), smoothstep(0.45, 2.0, absY)) * beamSheath * 1.15;
    col += (coreCol + plasmaCol) * jetIntensity;

    // 南北极出口短暂磁重联耀斑
    float northPole = length(pAxis - vec2(0.0, 0.36));
    float southPole = length(pAxis + vec2(0.0, 0.36));
    float poleFlash = (exp(-northPole * 7.5) + exp(-southPole * 7.5)) * pow(u_pulse, 1.35);
    col += vec3(0.75, 0.88, 1.00) * poleFlash * 0.95;
  }

  // 下潜越过视界时的径向光学速度流线
  if (u_scroll > 0.05) {
    float radAngle = atan(p.y, p.x);
    float streakNoise = vnoise3(vec3(cos(radAngle) * 14.0, sin(radAngle) * 14.0, mod(u_time * 2.2 + u_scroll * 6.0, 256.0)));
    float edgeMask = smoothstep(0.65, 1.65, length(p)) * u_scroll;
    col += vec3(1.00, 0.62, 0.28) * pow(clamp(streakNoise, 0.0, 1.0), 4.0) * edgeMask * 0.52;
  }

  float lensingBoost = 1.0 + 2.25 * exp(-abs(minR - 1.72) * 2.1);
  float skyEscape = smoothstep(1.44, 1.58, minR);
  vec3 skyCol = vec3(0.0);
  if (!captured && trans > 0.01 && skyEscape > 0.001) {
    skyCol = trans * skyEscape * sampleSky(normalize(vel), lensingBoost);
    col += skyCol;
  }

  // 环绕黑洞与外盘的大气散射云雾（带柔和飘散卷云纹理，按包络门控省去暗角冗余采样）
  float pRad = length(p);
  float haloShell = smoothstep(0.36, 0.66, pRad) * exp(-max(0.0, pRad - 0.46) * 1.18);
  vec3 coolEdgeScat = vec3(0.0);
  if (haloShell > 0.005) {
    vec2 pHaze = rot2(p, roll * 0.85) * vec2(1.15, 1.85);
    float hazeBase = vnoise3(vec3(pHaze + vec2(u_time * 0.028, -u_time * 0.015), u_time * 0.05));
    float hazeBillow = vnoise3(vec3(pHaze * 2.05 + vec2(hazeBase * 0.95, -hazeBase * 0.72), u_time * 0.08 + 17.0));
    float mistVeil = smoothstep(0.28, 0.84, hazeBase * 0.48 + hazeBillow * 0.52) * haloShell * (0.35 + 0.65 * smoothstep(1.38, 1.66, minR));
    vec3 warmScat = mix(vec3(0.32, 0.12, 0.08), vec3(0.84, 0.40, 0.13), smoothstep(1.38, 0.46, pRad));
    coolEdgeScat = vec3(0.14, 0.22, 0.38) * smoothstep(0.66, 1.48, pRad) * mistVeil * 0.56;
    col += warmScat * mistVeil * (0.48 + 0.20 * u_flare + 0.22 * clamp(mistAccum, 0.0, 1.0)) + coolEdgeScat;
  }

  // 多景深前景漂浮宇宙微尘（暖金受光微尘 + 深空冷银星尘浮粒，带柔和光晕）
  vec2 fgDust = evalForegroundDust(p, u_time);
  if (fgDust.x + fgDust.y > 0.002) {
    float textSide = smoothstep(-1.25, 0.05, p.x);
    float nearDiskGlow = exp(-pRad * 0.92);
    vec3 fgCoreCol = mix(vec3(0.76, 0.84, 1.00), vec3(1.00, 0.82, 0.56), clamp(nearDiskGlow * 1.45, 0.0, 1.0));
    vec3 fgHaloCol = mix(vec3(0.45, 0.62, 0.92), vec3(1.00, 0.52, 0.18), clamp(nearDiskGlow * 1.65, 0.0, 1.0));
    float shadowKeep = mix(0.20, 1.0, smoothstep(1.36, 1.58, minR));
    float dustWeight = (0.48 + 0.52 * textSide) * shadowKeep;
    col += (fgCoreCol * fgDust.x * 0.92 + fgHaloCol * fgDust.y * 0.46) * (0.42 + 0.68 * nearDiskGlow) * dustWeight;
  }

  // ACES 色调映射 + 高饱和保持
  vec3 rawDiskCol = max(col - skyCol * 0.78 - coolEdgeScat * 0.85, vec3(0.0));
  col = acesTone(col * 1.04);
  col = boostSaturation(col, 1.24);

  vec3 darkBg = vec3(0.031, 0.031, 0.043);   // #08080b
  vec3 lightBg = vec3(0.918, 0.910, 0.886);  // #eae8e2

  float vignette = smoothstep(1.52, 0.36, length((v_uv - 0.5) * vec2(1.20, 1.48)));
  vec3 voidCol = mix(darkBg, max(col, darkBg * 0.72), vignette);

  // 白洞 / 照相底片（PLATE）模式：高饱和度冷蔚蓝 + 炽烈朱砂反相光谱，抑制微弱深空底雾防止底片发灰，平滑保留纯白奇点核（杜绝布尔硬切边）
  vec3 plateSrc = boostSaturation(acesTone(rawDiskCol * 1.04), 1.24);
  vec3 invTone = vec3(
    pow(plateSrc.r, 0.88) * 0.25 + plateSrc.g * 0.65 + plateSrc.b * 0.75,
    pow(plateSrc.g, 0.92) * 0.45 + plateSrc.r * 0.45,
    plateSrc.r * 0.22 + plateSrc.g * 0.14
  );
  vec3 plateCol = clamp(lightBg - invTone * 1.06, 0.0, 1.0);
  float plateCoreMask = smoothstep(1.56, 1.32, minR) * pow(clamp(trans, 0.0, 1.0), 1.55);
  plateCol = mix(plateCol, vec3(0.972, 0.966, 0.946), 0.84 * plateCoreMask);
  plateCol = boostSaturation(plateCol, 1.26);
  plateCol = mix(lightBg, plateCol, vignette);

  vec3 finalCol = mix(voidCol, plateCol, u_plate);
  gl_FragColor = vec4(finalCol, 1.0);
}
`;

function compile(gl: WebGLRenderingContext, type: number, src: string): WebGLShader | null {
  const s = gl.createShader(type);
  if (!s) return null;
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    gl.deleteShader(s);
    return null;
  }
  return s;
}

// 预生成 256x256 无缝双通道 3D 硬件噪声纹理（R/G 构成通道 A 的 z/z+1，B/A 构成独立通道 B 的 z/z+1）
function createNoiseTexture(gl: WebGLRenderingContext): WebGLTexture | null {
  const tex = gl.createTexture();
  if (!tex) return null;
  const size = 256;
  const base = new Uint8Array(size * size);
  let state = 0x9e3779b9;
  for (let i = 0; i < base.length; i += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    base[i] = state & 255;
  }
  const rgba = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    const row0 = y * size;
    const row1 = ((y + 17) & 255) * size;
    const row2 = ((y + 79) & 255) * size;
    const row3 = ((y + 96) & 255) * size;
    for (let x = 0; x < size; x += 1) {
      const o = (row0 + x) * 4;
      rgba[o] = base[row0 + x];
      rgba[o + 1] = base[row1 + ((x + 37) & 255)];
      rgba[o + 2] = base[row2 + ((x + 113) & 255)];
      rgba[o + 3] = base[row3 + ((x + 150) & 255)];
    }
  }
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  return tex;
}

function loadSkyTexture(
  gl: WebGLRenderingContext,
  src: string,
  onReady: () => void,
): WebGLTexture | null {
  if (!src) return null;
  const tex = gl.createTexture();
  if (!tex) return null;
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([8, 8, 11, 255]));
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

  let hostIdx = 0;
  const tryLoad = (urlStr: string) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.decoding = 'async';
    img.onload = () => {
      try {
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
        onReady();
      } catch {
        /* 非 CORS 图片安全降级为纯程序星空 */
      }
    };
    img.onerror = () => {
      try {
        const u = new URL(urlStr, location.href);
        if (CDN_HOSTS.includes(u.hostname) && hostIdx < CDN_HOSTS.length - 1) {
          hostIdx += 1;
          u.hostname = CDN_HOSTS[hostIdx];
          tryLoad(u.href);
        }
      } catch {
        /* ignore */
      }
    };
    img.src = urlStr;
  };
  tryLoad(src);
  return tex;
}

export function initBlackHole() {
  const canvas = document.querySelector<HTMLCanvasElement>('[data-disk]');
  const hero = document.querySelector<HTMLElement>('[data-hero]');
  if (!canvas || !hero) return;

  const gl = canvas.getContext('webgl', {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    powerPreference: 'high-performance',
  });
  if (!gl) {
    hero.dataset.diskMode = 'fallback';
    return;
  }

  const vs = compile(gl, gl.VERTEX_SHADER, VERT);
  const fs = compile(gl, gl.FRAGMENT_SHADER, FRAG);
  if (!vs || !fs) {
    hero.dataset.diskMode = 'fallback';
    return;
  }

  const prog = gl.createProgram();
  if (!prog) return;
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    hero.dataset.diskMode = 'fallback';
    return;
  }
  gl.useProgram(prog);

  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const locPos = gl.getAttribLocation(prog, 'a_pos');
  gl.enableVertexAttribArray(locPos);
  gl.vertexAttribPointer(locPos, 2, gl.FLOAT, false, 0, 0);

  const uRes = gl.getUniformLocation(prog, 'u_res');
  const uTime = gl.getUniformLocation(prog, 'u_time');
  const uMouse = gl.getUniformLocation(prog, 'u_mouse');
  const uScroll = gl.getUniformLocation(prog, 'u_scroll');
  const uPlate = gl.getUniformLocation(prog, 'u_plate');
  const uPulse = gl.getUniformLocation(prog, 'u_pulse');
  const uFlare = gl.getUniformLocation(prog, 'u_flare');
  const uHasTex = gl.getUniformLocation(prog, 'u_hasTex');
  const uTexFade = gl.getUniformLocation(prog, 'u_texFade');
  const uSky = gl.getUniformLocation(prog, 'u_sky');
  const uNoise = gl.getUniformLocation(prog, 'u_noise');

  const noiseTex = createNoiseTexture(gl);
  if (!noiseTex) {
    hero.dataset.diskMode = 'fallback';
    return;
  }
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, noiseTex);
  gl.uniform1i(uNoise, 1);
  gl.activeTexture(gl.TEXTURE0);

  let hasTex = 0;
  let texFade = 0;
  const skySrc = canvas.dataset.skySrc || '';
  const tex = loadSkyTexture(gl, skySrc, () => {
    hasTex = 1;
    if (reduceMotion) renderOnce();
  });
  if (tex) {
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform1i(uSky, 0);
  }

  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const isFine = matchMedia('(pointer: fine)').matches;
  // 限制高分屏内部像素预算（桌面上限 ~1.6M 像素），兼顾细腻画质与 2K/4K PC 满帧体验
  const maxPixels = isFine ? 1_600_000 : 800_000;
  let dprCap = Math.min(window.devicePixelRatio || 1, isFine ? 1.15 : 1.0);
  let width = 1;
  let height = 1;
  let heroHeight = Math.max(1, hero.offsetHeight);

  const resize = () => {
    const rect = canvas.getBoundingClientRect();
    heroHeight = Math.max(1, rect.height || hero.offsetHeight);
    const rawW = Math.max(1, rect.width * dprCap);
    const rawH = Math.max(1, rect.height * dprCap);
    const area = rawW * rawH;
    const budgetScale = area > maxPixels ? Math.sqrt(maxPixels / area) : 1;
    width = Math.max(1, Math.round(rawW * budgetScale));
    height = Math.max(1, Math.round(rawH * budgetScale));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
      gl.viewport(0, 0, width, height);
    }
  };
  resize();
  window.addEventListener('resize', () => {
    resize();
    if (reduceMotion) renderOnce();
  }, { passive: true });

  let mx = 0;
  let my = 0;
  let tmx = 0;
  let tmy = 0;
  let scrollDepth = 0;
  let plateVal = document.documentElement.dataset.theme === 'light' ? 1 : 0;
  let plateTarget = plateVal;
  let pulseVal = 0;
  let flareVal = 0;
  let flareTarget = 0;

  if (matchMedia('(pointer: fine)').matches) {
    window.addEventListener(
      'pointermove',
      (e) => {
        tmx = (e.clientX / Math.max(1, window.innerWidth) - 0.5) * 2;
        tmy = (e.clientY / Math.max(1, window.innerHeight) - 0.5) * 2;
        const aspect = window.innerWidth / Math.max(1, window.innerHeight);
        const bhCenterX = aspect > 1.2 ? 0.66 : 0.5;
        const distBH = Math.hypot(e.clientX / Math.max(1, window.innerWidth) - bhCenterX, e.clientY / Math.max(1, window.innerHeight) - 0.5);
        flareTarget = Math.max(0, Math.min(1, 1 - distBH / 0.45));
      },
      { passive: true },
    );
  }

  if (!reduceMotion) {
    hero.addEventListener(
      'pointerdown',
      () => {
        pulseVal = 1.0;
      },
      { passive: true },
    );
  }

  const syncScroll = () => {
    scrollDepth = Math.min(1, Math.max(0, window.scrollY / heroHeight));
  };
  window.addEventListener('scroll', syncScroll, { passive: true });
  syncScroll();

  document.addEventListener('hz:theme-change', (e) => {
    const theme = (e as CustomEvent<{ theme?: string }>).detail?.theme;
    plateTarget = theme === 'light' ? 1 : 0;
    if (reduceMotion) {
      plateVal = plateTarget;
      renderOnce();
    }
  });

  let startTime = performance.now();
  let lastFrame = startTime;
  let avgDt = 16.6;
  let warmupFrames = 0;
  let slowFrames = 0;
  let visible = true;
  let raf = 0;
  const minDpr = isFine ? 0.85 : 0.72;

  let firstFrame = false;

  const draw = (now: number) => {
    const dt = now - lastFrame;
    lastFrame = now;

    // 跳过首屏字体/脚本水合期的前 30 帧，避免初始化抖动误降画质；且桌面最低保持 0.85x 防止斜线锯齿
    if (!reduceMotion && dt > 0 && dt < 120) {
      if (warmupFrames < 30) {
        warmupFrames += 1;
      } else {
        avgDt += (dt - avgDt) * 0.12;
        if (avgDt > 26) {
          slowFrames += 1;
          if (slowFrames > 18 && dprCap > minDpr) {
            dprCap = Math.max(minDpr, +(dprCap * 0.88).toFixed(2));
            slowFrames = 0;
            avgDt = 16.6;
            resize();
          }
        } else {
          slowFrames = Math.max(0, slowFrames - 1);
        }
      }
    }

    mx += (tmx - mx) * 0.06;
    my += (tmy - my) * 0.06;
    plateVal += (plateTarget - plateVal) * 0.14;
    flareVal += (flareTarget - flareVal) * 0.08;
    if (pulseVal > 0.001) {
      pulseVal = Math.max(0, pulseVal - Math.min(0.05, dt * 0.001) * 0.54);
    }
    if (hasTex && texFade < 1) texFade = Math.min(1, texFade + 0.04);

    gl.uniform2f(uRes, width, height);
    gl.uniform1f(uTime, reduceMotion ? 1.2 : (now - startTime) * 0.001);
    gl.uniform2f(uMouse, mx, my);
    gl.uniform1f(uScroll, scrollDepth);
    gl.uniform1f(uPlate, plateVal);
    gl.uniform1f(uPulse, reduceMotion ? 0 : pulseVal);
    gl.uniform1f(uFlare, reduceMotion ? 0 : flareVal);
    gl.uniform1f(uHasTex, hasTex);
    gl.uniform1f(uTexFade, reduceMotion && hasTex ? 1 : texFade);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    if (!firstFrame) {
      firstFrame = true;
      canvas.classList.add('is-ready');
    }
  };

  function renderOnce() {
    if (hasTex) texFade = 1;
    draw(performance.now());
  }

  const tick = (now: number) => {
    raf = 0;
    if (!visible || document.hidden) return;
    draw(now);
    if (!reduceMotion) {
      raf = requestAnimationFrame(tick);
    }
  };

  const startLoop = () => {
    if (reduceMotion) {
      renderOnce();
      return;
    }
    if (!raf && visible && !document.hidden) {
      lastFrame = performance.now();
      raf = requestAnimationFrame(tick);
    }
  };

  const stopLoop = () => {
    if (raf) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
  };

  if (typeof IntersectionObserver === 'function') {
    new IntersectionObserver(
      (entries) => {
        visible = entries[0]?.isIntersecting ?? true;
        if (visible) startLoop();
        else stopLoop();
      },
      { threshold: 0.02 },
    ).observe(hero);
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopLoop();
    else startLoop();
  });

  hero.dataset.diskMode = 'webgl';
  startLoop();
}

// 延后到首帧文字渲染之后再编译 WebGL 着色器，避免阻塞首屏 DCL 与 LCP
requestAnimationFrame(() => {
  window.setTimeout(initBlackHole, 0);
});
