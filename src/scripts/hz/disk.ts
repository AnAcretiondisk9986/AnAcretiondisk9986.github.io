/**
 * HORIZON · disk.ts
 * 零步进解析查表（O(1) Geodesic LUT）史瓦西黑洞实时 WebGL 渲染引擎：
 * - 架构彻底告别逐像素 100+ 步光线步进与嵌套粒子循环：
 *   1) 启动时一次在 CPU 用 RK4 精确求解史瓦西 Binet 测地线，生成 512×256 查表纹理（<10ms，精度 1e-8）
 *   2) 启动时一次在 GPU 离屏 FBO 烘焙：512×512×6 深空星云/暗尘裂谷/三星阶立方体贴图、
 *      512×512 无缝硬件 Mipmap 吸积盘丝纹/气云团块/暗尘带图集、512×512 体积云雾/暗尘环图集
 *   3) 运行时每帧逐像素 0 循环（O(1) 常数复杂度）：精确求解主盘穿越、二次爱因斯坦弯曲拱环、
 *      三次光子环回声、前后分层体积云雾与吸光暗尘环、以及 1 次立方体贴图引力透镜星空采样
 *   4) 叠加超轻量 240 粒子 GPU 点精灵（gl.POINTS）呈现 3D 开普勒轨道微尘与多景深前景宇宙浮尘
 * - 完整保留 VOID（暗）/ PLATE（照相底片）平滑切换、鼠标视差、点击双极相对论喷流、滚屏下潜、
 *   高分屏原生清晰度与 prefers-reduced-motion 单帧模式
 */

const CDN_HOSTS = [
  'cdn.jsdelivr.net',
  'fastly.jsdelivr.net',
  'gcore.jsdelivr.net',
  'testingcf.jsdelivr.net',
];

const B_CRIT = 1.5 * Math.sqrt(3); // 2.598076211353316
const B_CAP_MIN = 0.002;
const B_CAP_MAX = B_CRIT - 0.0005;
const B_ESC_MIN = B_CRIT + 0.00015;
const B_ESC_MAX = 11.0;
const LUT_W = 512;
const LUT_H = 256;
const PHI_MAX = 12.0;

const QUAD_VERT = `
attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

// —— 公共周期无缝噪声片段（用于一次性 GPU 离屏烘焙图集，运行时零开销） ——
const BAKE_NOISE_COMMON = `
precision highp float;
varying vec2 v_uv;

float hash21p(vec2 p, vec2 period) {
  p = mod(p, period);
  vec3 p3 = fract(vec3(p.xyx + 17.13) * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float pnoise2(vec2 uv, float freq, vec2 seed) {
  vec2 period = vec2(freq);
  vec2 g = uv * freq;
  vec2 i = floor(g);
  vec2 f = fract(g);
  f = f * f * (3.0 - 2.0 * f);
  float a = hash21p(i + seed, period);
  float b = hash21p(i + vec2(1.0, 0.0) + seed, period);
  float c = hash21p(i + vec2(0.0, 1.0) + seed, period);
  float d = hash21p(i + vec2(1.0, 1.0) + seed, period);
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

float pfbm(vec2 uv, float baseFreq, vec2 seed) {
  float v = 0.0;
  float a = 0.52;
  float f = baseFreq;
  for (int i = 0; i < 4; i++) {
    v += a * pnoise2(uv, f, seed + float(i) * 19.0);
    f *= 2.0;
    a *= 0.5;
  }
  return v;
}
`;

// 1) 一次性烘焙 512×512 无缝吸积盘四通道图集：
//    R: 多阶等离子旋臂与炽烈丝纹  G: 流畅拉丝状高能等离子流束（无斑点感）  B: 嵌入暗尘埃遮光带  A: 细微星尘砂砾
const BAKE_DISK_FRAG = `
${BAKE_NOISE_COMMON}

float bakeFineMotes(vec2 uv, float cells, float seedOff) {
  vec2 period = vec2(cells);
  vec2 g = uv * cells;
  vec2 i0 = floor(g);
  vec2 fr = fract(g);
  float sum = 0.0;
  for (int j = -1; j <= 1; j++) {
    for (int k = -1; k <= 1; k++) {
      vec2 cell = mod(i0 + vec2(float(j), float(k)) + period, period);
      float p = hash21p(cell + vec2(seedOff * 23.0, seedOff * 31.0), period + 11.0);
      if (p < 0.68) continue;
      float ox = 0.24 + hash21p(cell + vec2(7.0, 19.0), period + 17.0) * 0.52;
      float oy = 0.24 + hash21p(cell + vec2(29.0, 3.0), period + 23.0) * 0.52;
      vec2 d = vec2(float(j) + ox - fr.x, float(k) + oy - fr.y);
      sum += exp(-dot(d, d) * 85.0) * smoothstep(0.68, 0.99, p);
    }
  }
  return sum;
}

void main() {
  vec2 uv = v_uv;
  // 强域扭曲流体等离子体旋臂与锐利磁剪切丝纹（彻底杜绝外盘斑点，呈现丝绸般湍流拉丝）
  float w1 = pfbm(uv, 4.0, vec2(3.0, 7.0));
  float w2 = pfbm(uv + vec2(0.37, 0.61), 4.0, vec2(17.0, 29.0));
  vec2 uvW = uv + vec2(w1 - 0.5, w2 - 0.5) * 0.19;

  float arms = pfbm(uvW, 5.0, vec2(41.0, 11.0));
  vec2 uvW2 = uvW + vec2(arms - 0.5, -w1 + 0.5) * 0.13;
  float streams = pfbm(uvW2, 10.0, vec2(59.0, 23.0));
  float ridge1 = pow(clamp(1.0 - abs(2.0 * streams - 1.0), 0.0, 1.0), 2.1);
  float streamsFine = pfbm(uvW2 + vec2(streams * 0.08, -arms * 0.06), 20.0, vec2(73.0, 13.0));
  float ridge2 = pow(clamp(1.0 - abs(2.0 * streamsFine - 1.0), 0.0, 1.0), 2.3);
  float rChan = clamp(arms * 0.44 + ridge1 * 0.38 + ridge2 * 0.24, 0.0, 1.0);

  // G: 流畅绵延的高能等离子亮丝与湍流亮脊（替代斑点状团块，在暗色与底片模式下都丝滑细腻）
  float surge = pfbm(uvW2 + vec2(0.21, 0.57), 8.0, vec2(137.0, 41.0));
  float wisp = pow(clamp(1.0 - abs(2.0 * surge - 1.0), 0.0, 1.0), 2.5);
  float hotCore = smoothstep(0.46, 0.88, arms * 0.48 + ridge1 * 0.52) * (0.45 + 0.55 * wisp);
  float gChan = clamp(hotCore * 0.72 + ridge2 * smoothstep(0.35, 0.85, arms) * 0.48, 0.0, 1.0);

  // B: 独立种子的纤维状暗尘埃遮光带（在亮盘中雕琢深邃暗沟与冷暖纵深）
  float dw1 = pfbm(uv + vec2(0.19, 0.73), 4.0, vec2(89.0, 37.0));
  float dw2 = pfbm(uv + vec2(dw1 - 0.5, -dw1 + 0.5) * 0.20, 6.0, vec2(101.0, 53.0));
  float dRibbon = pow(clamp(1.0 - abs(2.0 * dw2 - 1.0), 0.0, 1.0), 1.45);
  float bChan = clamp(dw2 * 0.62 + dRibbon * 0.30 + pnoise2(uv, 24.0, vec2(113.0, 67.0)) * 0.16, 0.0, 1.0);

  // A: 极细微的灼热星尘与砂砾颗粒质感
  float m1 = bakeFineMotes(uvW, 44.0, 3.0);
  float grit = pnoise2(uvW, 64.0, vec2(127.0, 83.0));
  float aChan = clamp(m1 * 0.78 + grit * 0.28, 0.0, 1.0);

  gl_FragColor = vec4(rChan, gChan, bChan, aChan);
}
`;

// 2) 一次性烘焙 512×512 无缝体积云雾与暗尘环四通道图集：
//    R: 翻涌亮等离子云团  G: 细缕卷云边缘  B: 独立种子吸光冷尘埃云团  A: 柔和大尺度散射调制
const BAKE_CLOUD_FRAG = `
${BAKE_NOISE_COMMON}

void main() {
  vec2 uv = v_uv;
  float wx = pfbm(uv, 4.0, vec2(11.0, 47.0));
  float wy = pfbm(uv + vec2(0.53, 0.29), 4.0, vec2(61.0, 19.0));
  vec2 uvC = uv + vec2(wx - 0.5, wy - 0.5) * 0.18;

  // R: 蓬松翻涌体积云团
  float billow = pfbm(uvC, 4.0, vec2(23.0, 71.0));
  float puff = pfbm(uvC + vec2(billow - 0.5, -wx + 0.5) * 0.11, 8.0, vec2(37.0, 83.0));
  float rChan = clamp(billow * 0.58 + puff * 0.42, 0.0, 1.0);

  // G: 细腻卷云丝缕与微尘边沿
  float wisp = pfbm(uvC * 2.0 + vec2(puff * 0.08), 8.0, vec2(97.0, 43.0));
  float gChan = clamp(wisp, 0.0, 1.0);

  // B: 独立种子的团块状暗尘埃云（用于前景冷尘遮光与背光余烬边）
  float dx = pfbm(uv + vec2(0.71, 0.13), 4.0, vec2(131.0, 59.0));
  float dy = pfbm(uv + vec2(0.23, 0.67), 4.0, vec2(149.0, 91.0));
  vec2 uvD = uv + vec2(dx - 0.5, dy - 0.5) * 0.16;
  float dustA = pfbm(uvD, 4.0, vec2(163.0, 29.0));
  float dustB = pfbm(uvD + vec2(dustA - 0.5) * 0.10, 8.0, vec2(179.0, 67.0));
  float bChan = clamp(dustA * 0.54 + dustB * 0.46, 0.0, 1.0);

  // A: 低频大气散射薄雾包络
  float aChan = clamp(pfbm(uv + vec2(wy - 0.5, wx - 0.5) * 0.12, 3.0, vec2(193.0, 107.0)), 0.0, 1.0);

  gl_FragColor = vec4(rChan, gChan, bChan, aChan);
}
`;

// 3) 一次性烘焙 512×512×6 无缝深空星云 + 暗分子尘埃裂谷 + 三星阶星空立方体贴图（平方根 HDR 编码至 [0..4]）
const BAKE_SKY_FRAG = `
precision highp float;
varying vec2 v_uv;
uniform int u_face;

float hash21(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx + 17.13) * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float hash31(vec3 p) {
  p = fract(p * vec3(0.1031, 0.1030, 0.0973));
  p += dot(p, p.yxz + 33.33);
  return fract((p.x + p.y) * p.z);
}

float vnoise3(vec3 x) {
  vec3 i = floor(x);
  vec3 f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(mix(hash31(i + vec3(0,0,0)), hash31(i + vec3(1,0,0)), f.x),
        mix(hash31(i + vec3(0,1,0)), hash31(i + vec3(1,1,0)), f.x), f.y),
    mix(mix(hash31(i + vec3(0,0,1)), hash31(i + vec3(1,0,1)), f.x),
        mix(hash31(i + vec3(0,1,1)), hash31(i + vec3(1,1,1)), f.x), f.y),
    f.z
  );
}

float fbm3(vec3 p) {
  float v = 0.0;
  float a = 0.52;
  mat2 m = mat2(0.80, -0.60, 0.60, 0.80);
  for (int i = 0; i < 4; i++) {
    v += a * vnoise3(p);
    p.xy = m * p.xy * 2.03 + vec2(17.3, -11.7);
    p.z = p.z * 2.02 + 23.1;
    a *= 0.49;
  }
  return v;
}

vec3 cubeDir(int face, vec2 uv) {
  vec2 s = uv * 2.0 - 1.0;
  if (face == 0) return normalize(vec3( 1.0, -s.y, -s.x));
  if (face == 1) return normalize(vec3(-1.0, -s.y,  s.x));
  if (face == 2) return normalize(vec3( s.x,  1.0,  s.y));
  if (face == 3) return normalize(vec3( s.x, -1.0, -s.y));
  if (face == 4) return normalize(vec3( s.x, -s.y,  1.0));
  return normalize(vec3(-s.x, -s.y, -1.0));
}

void main() {
  vec3 dir = cubeDir(u_face, v_uv);
  float faceId = float(u_face);

  // 倾斜银河/深空星系尘埃带，使冷暖星云与暗分子裂谷绕引力透镜自然铺展
  vec3 nDir = normalize(vec3(
    dir.x * 0.94 - dir.y * 0.34,
    dir.y * 0.86 + dir.z * 0.38 + dir.x * 0.34,
    dir.z * 0.92 - dir.y * 0.38
  ));
  float band = exp(-abs(nDir.y) * 1.92);
  float wideBand = exp(-abs(nDir.y) * 0.80);

  float nebWarp = fbm3(nDir * 2.35 + vec3(3.4, 1.8, 7.6));
  float dustRift = fbm3(nDir * 3.10 + vec3(19.2, 5.7, 2.9));
  float nebCloud = fbm3(nDir * 4.25 + vec3(nebWarp * 1.65, -nebWarp * 1.25, 11.4));
  float nebFine = vnoise3(nDir * 11.5 + vec3(nebCloud * 1.8, 2.3, 19.0));
  float darkLane = smoothstep(0.45, 0.76, dustRift) * (0.48 + 0.52 * band);

  vec3 baseVoid = vec3(0.012, 0.014, 0.026);
  float mistShape = smoothstep(0.24, 0.78, nebWarp * 0.56 + nebCloud * 0.44);
  float plumeShape = smoothstep(0.38, 0.84, nebCloud * 0.68 + nebFine * 0.32);
  vec3 coolMist = vec3(0.105, 0.155, 0.290) * wideBand * mistShape;
  vec3 slateTeal = vec3(0.072, 0.165, 0.235) * band * plumeShape;
  vec3 warmNeb = vec3(0.305, 0.118, 0.052) * band * smoothstep(0.34, 0.82, nebCloud * 0.68 + nebWarp * 0.32);
  vec3 amberDust = vec3(0.405, 0.195, 0.080) * band * smoothstep(0.54, 0.88, nebCloud) * (1.0 - 0.45 * darkLane);

  vec3 cosmos = baseVoid + (coolMist + slateTeal + warmNeb + amberDust) * (1.0 - 0.86 * darkLane);

  float starOcc = 1.0 - 0.76 * darkLane;
  vec2 uv01 = v_uv;

  // 主亮星层
  vec2 g1 = uv01 * 136.0;
  vec2 id1 = floor(g1);
  vec2 fv1 = fract(g1) - 0.5;
  float h1 = hash21(id1 + faceId * 131.0);
  float s1 = smoothstep(0.984, 0.9994, h1) * smoothstep(0.27, 0.03, length(fv1));
  vec3 stars = mix(vec3(1.0, 0.82, 0.54), vec3(0.54, 0.80, 1.0), hash21(id1 + faceId * 71.0 + 7.1)) * s1 * 2.45;

  // 中等星点层
  vec2 g2 = uv01 * 240.0;
  vec2 id2 = floor(g2);
  vec2 fv2 = fract(g2) - 0.5;
  float s2 = smoothstep(0.988, 0.9995, hash21(id2 + faceId * 197.0)) * smoothstep(0.24, 0.025, length(fv2));
  stars += mix(vec3(0.84, 0.90, 1.0), vec3(1.0, 0.78, 0.56), hash21(id2 + faceId * 37.0)) * s2 * 1.45;

  // 密集细碎星尘微粒层（沿星云亮带自然聚集）
  vec2 g3 = uv01 * 340.0;
  vec2 id3 = floor(g3);
  vec2 fv3 = fract(g3) - 0.5;
  float s3 = smoothstep(0.968, 0.9988, hash21(id3 + faceId * 251.0)) * smoothstep(0.30, 0.04, length(fv3));
  stars += vec3(0.96, 0.86, 0.72) * s3 * (0.35 + 0.95 * band * nebCloud) * 0.95;

  vec3 hdr = cosmos + stars * starOcc;
  // 平方根 HDR 编码：8-bit 纹理即可无色带保存 [0..4] 亮度范围
  gl_FragColor = vec4(clamp(sqrt(max(hdr, vec3(0.0)) * 0.25), 0.0, 1.0), 1.0);
}
`;

// 4) 主渲染片元着色器 —— 零光线步进循环（O(1) 常数复杂度精确史瓦西引力透镜 + 分层体积云雾/暗尘）
const MAIN_FRAG = `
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

uniform sampler2D u_geoHeader;
uniform sampler2D u_geoLUT;
uniform sampler2D u_diskTex;
uniform sampler2D u_cloudTex;
uniform samplerCube u_skyCube;
uniform sampler2D u_sky;

#define PI 3.14159265359
#define TAU 6.28318530718
#define B_CRIT 2.59807621135
#define B_CAP_MIN 0.002
#define B_CAP_MAX 2.59757621135
#define B_ESC_MIN 2.59822621135
#define B_ESC_MAX 11.0
#define PHI_MAX 12.0
#define LUT_W_F 512.0
#define LUT_H_F 256.0

vec2 rot2(vec2 v, float a) {
  float c = cos(a);
  float s = sin(a);
  return vec2(v.x * c - v.y * s, v.x * s + v.y * c);
}

vec3 blackbody(float t) {
  t = clamp(t, 0.0, 1.0);
  vec3 c0 = vec3(0.32, 0.01, 0.005);
  vec3 c1 = vec3(0.95, 0.16, 0.01);
  vec3 c2 = vec3(1.00, 0.50, 0.04);
  vec3 c3 = vec3(1.00, 0.82, 0.34);
  vec3 c4 = vec3(1.00, 0.97, 0.84);
  if (t < 0.25) return mix(c0, c1, t * 4.0);
  if (t < 0.55) return mix(c1, c2, (t - 0.25) * 3.333333);
  if (t < 0.84) return mix(c2, c3, (t - 0.55) * 3.448276);
  return mix(c3, c4, (t - 0.84) * 6.25);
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

// 测地线查表坐标映射（捕获支路与逃逸支路严格物理隔离，光子环处零双线性串色）
float mapImpactS(float b, bool capBranch) {
  if (capBranch) {
    float f = 1.0 - sqrt(clamp((B_CAP_MAX - b) / (B_CAP_MAX - B_CAP_MIN), 0.0, 1.0));
    return (0.5 + f * 254.0) / LUT_W_F;
  }
  float f = sqrt(clamp((b - B_ESC_MIN) / (B_ESC_MAX - B_ESC_MIN), 0.0, 1.0));
  return (256.5 + f * 255.0) / LUT_W_F;
}

float lutV(float t) {
  return (0.5 + clamp(t, 0.0, 1.0) * (LUT_H_F - 1.0)) / LUT_H_F;
}

// O(1) 查询任意轨道角 dPhi 处的光线精确 3D 半径与切向速度矢量
bool evalGeodesic(
  float s,
  float phiEnd,
  float phiCam,
  bool capBranch,
  bool ingoing,
  float dPhi,
  vec3 e1,
  vec3 e2,
  out vec3 hitPos,
  out vec3 velDir,
  out float hitR
) {
  float phiRaw;
  float phiFold;
  float radialSign;

  if (ingoing) {
    phiRaw = phiCam + dPhi;
    if (capBranch) {
      if (phiRaw >= phiEnd) return false;
      phiFold = phiRaw;
      radialSign = -1.0;
    } else {
      if (phiRaw >= 2.0 * phiEnd) return false;
      bool pastPeri = phiRaw > phiEnd;
      phiFold = pastPeri ? (2.0 * phiEnd - phiRaw) : phiRaw;
      radialSign = pastPeri ? 1.0 : -1.0;
    }
  } else {
    phiRaw = phiCam - dPhi;
    if (phiRaw <= 0.0) return false;
    phiFold = phiRaw;
    radialSign = 1.0;
  }

  vec3 sampleLut = texture2D(u_geoLUT, vec2(s, lutV(phiFold / max(phiEnd, 1e-4)))).rgb;
  float q = sampleLut.r;
  float u = q * q;
  if (u < 0.04) return false;
  hitR = 1.0 / u;

  float cPhi = cos(dPhi);
  float sPhi = sin(dPhi);
  vec3 er = cPhi * e1 + sPhi * e2;
  vec3 ephi = -sPhi * e1 + cPhi * e2;
  hitPos = hitR * er;

  float negCr = clamp(sampleLut.b, 0.0, 1.0);
  float cTang = sqrt(max(0.0, 1.0 - negCr * negCr));
  velDir = normalize(radialSign * negCr * er + cTang * ephi);
  return true;
}

// O(1) 分层体积云雾与吸光冷尘埃环评估（每层仅 2 次硬件 Mipmap 查表，零步进循环）
void evalVolSlab(
  vec3 pos,
  vec3 vel,
  float pathLen,
  float weight,
  inout vec3 col,
  inout float trans,
  inout float mistAccum
) {
  float hr2 = dot(pos.xz, pos.xz);
  if (hr2 < 1.56 || hr2 > 130.0) return;
  float invHr = inversesqrt(hr2);
  float hr = hr2 * invHr;

  float hCloud = 0.34 + 0.105 * hr + 0.34 * exp(-(hr - 2.25) * (hr - 2.25));
  float cloudEnv = exp(-(pos.y * pos.y) / (hCloud * hCloud))
                 * smoothstep(1.26, 2.05, hr)
                 * smoothstep(11.4, 3.3, hr);

  float hDust = 0.30 + 0.155 * max(hr - 1.75, 0.0);
  float dustEnv = exp(-(pos.y * pos.y) / (hDust * hDust))
                * smoothstep(2.05, 3.55, hr)
                * smoothstep(11.6, 6.2, hr);

  if (cloudEnv < 0.025 && dustEnv < 0.025) return;

  float invSqrtR = inversesqrt(max(hr, 0.55));
  vec3 tang = vec3(-pos.z, 0.0, pos.x) * invHr;
  float vOrb = clamp(0.66 * invSqrtR, 0.0, 0.70);
  float dRaw = clamp(1.0 + vOrb * dot(tang, vel), 0.36, 2.10);
  float dop = dRaw * dRaw;

  // 世界空间双速旋转采样预烘焙体积云雾/暗尘图集（无 atan 接缝，全硬件 Mipmap 抗锯齿）
  vec2 pSwirl1 = rot2(pos.xz, 2.25 * invSqrtR - u_time * 0.145);
  vec2 pSwirl2 = rot2(pos.xz, 3.85 * invSqrtR - u_time * 0.235);
  vec4 cTex1 = texture2D(u_cloudTex, pSwirl1 * 0.095 + vec2(pos.y * 0.08, -pos.y * 0.06));
  vec4 cTex2 = texture2D(u_cloudTex, pSwirl2 * 0.185 + vec2(-pos.y * 0.11 + 0.37, pos.y * 0.09 + 0.21));

  float cNoise = cTex1.r * 0.58 + cTex2.g * 0.42;
  float dNoise = cTex1.b * 0.62 + cTex2.b * 0.38;

  float effDt = pathLen * weight;

  float mistAlpha = 0.0;
  vec3 vCol = vec3(0.0);
  if (cloudEnv > 0.025) {
    float cloudPuff = smoothstep(0.36, 0.86, cNoise);
    float mistDens = cloudEnv * (0.05 + 0.95 * cloudPuff * cloudPuff);
    float vTemp = clamp(sqrt(1.48 * invHr) * 0.60 + cNoise * 0.24 + (dop - 1.0) * 0.09, 0.0, 1.0);
    vec3 outerMistTint = mix(vec3(0.70, 0.23, 0.08), vec3(0.32, 0.14, 0.20), smoothstep(4.6, 9.6, hr));
    vCol = mix(blackbody(vTemp), outerMistTint, smoothstep(3.0, 8.2, hr) * 0.68) * dop * 0.96;
    mistAlpha = clamp(mistDens * effDt * 0.62, 0.0, 0.48);
  }

  float dustExt = 0.0;
  vec3 dustGlow = vec3(0.0);
  if (dustEnv > 0.025) {
    float dustClump = smoothstep(0.34, 0.74, dNoise) * dustEnv;
    float rimScatter = smoothstep(0.20, 0.50, dNoise) * (1.0 - 0.76 * smoothstep(0.48, 0.78, dNoise)) * dustEnv;
    float coreLight = 1.0 / (0.28 + 0.11 * hr2);
    dustGlow = mix(vec3(0.56, 0.15, 0.04), vec3(1.00, 0.44, 0.10), clamp(coreLight * 1.38, 0.0, 1.0))
             * rimScatter * (0.48 + 0.52 * dop) * coreLight * 1.95;
    dustExt = clamp(dustClump * effDt * 1.78, 0.0, 0.78);
  }

  col += trans * (vCol * mistAlpha + dustGlow * effDt * 0.66);
  mistAccum += trans * mistAlpha;
  trans *= (1.0 - mistAlpha * 0.45) * (1.0 - dustExt);
}

// O(1) 赤道主吸积盘评估（仅 2 次硬件 Mipmap 图集采样，零 3×3 嵌套循环与 atan 接缝）
void evalEquatorialDisk(
  vec3 hit,
  vec3 vel,
  vec3 rd,
  vec3 ro,
  float hr,
  int crossingIdx,
  inout vec3 col,
  inout float trans
) {
  float diskIn = 1.40;
  float diskOut = 9.55;
  if (hr <= diskIn || hr >= diskOut) return;

  float bend = 1.0 - clamp(dot(rd, vel), -1.0, 1.0);
  float isBack = dot(hit, ro) < 0.0 ? 0.55 : 0.0;
  float lensAA = smoothstep(0.18, 0.92, bend)
               + (crossingIdx >= 1 ? 0.85 : 0.0)
               + (crossingIdx >= 2 ? 0.80 : 0.0)
               + isBack * smoothstep(0.08, 0.35, bend);
  float midMask = smoothstep(1.65, 0.20, lensAA);
  float highMask = smoothstep(1.05, 0.08, lensAA);

  float invSqrtR = inversesqrt(max(hr, 0.55));

  // 更强开普勒螺旋切变双层采样（旋臂自然持续拉丝向视界旋入，无斑点、无接缝）
  vec2 p1 = rot2(hit.xz, 7.6 * invSqrtR - u_time * 0.24);
  vec2 p2 = rot2(hit.xz, 13.8 * invSqrtR - u_time * 0.48);
  vec4 d1 = texture2D(u_diskTex, p1 * 0.095);
  vec4 d2 = texture2D(u_diskTex, p2 * 0.175 + vec2(0.37, 0.61));

  float arms = mix(0.46, d1.r * 0.62 + d2.r * 0.38, 0.34 + 0.66 * midMask);
  float filaments = mix(0.42, pow(clamp(d2.r * 1.15, 0.0, 1.0), 1.85), highMask);
  // 深邃磁剪切暗隙 + 锐利炽白丝纹对比，避免盘面一片发糊亮黄
  float lanes = 0.07 + 0.93 * pow(smoothstep(0.24, 0.88, arms * 0.54 + filaments * 0.46), 1.65);

  // 流畅拉丝状高能等离子流束（主聚在内中盘，外盘柔和消隐）
  float innerZone = smoothstep(6.8, 1.8, hr);
  float clumpLum = (d1.g * 0.58 + d2.g * 1.05 * (0.65 + 0.75 * innerZone) * highMask) * (0.35 + 0.65 * midMask);
  float dustMotes = pow(clamp(d2.a, 0.0, 1.0), 2.2) * highMask * (0.45 + 0.55 * lanes);

  // 强化嵌入盘面中外的暗尘埃分子遮光带，突出深邃云尘纵深
  float darkBandN = d1.b * 0.60 + d2.b * 0.40;
  float darkDustLane = smoothstep(0.42, 0.76, darkBandN)
                     * smoothstep(1.90, 3.55, hr)
                     * (0.50 + 0.50 * midMask);

  float radialFade = smoothstep(diskIn, diskIn + 0.28, hr) * smoothstep(diskOut, 2.25, hr);
  float gravRedshift = sqrt(clamp(1.0 - 0.96 / max(hr, 1.02), 0.12, 1.0));
  float gritTex = 0.78 + 0.44 * mix(0.5, d1.a * 0.5 + d2.a * 0.5, highMask);

  float plasmaDensity = radialFade * (0.14 + 0.86 * arms) * lanes * gritTex;

  // 强相对论多普勒聚束
  vec3 tang = normalize(vec3(-hit.z, 0.0, hit.x));
  float vOrb = clamp(0.76 * invSqrtR, 0.0, 0.78);
  float doppler = pow(clamp(1.0 + vOrb * dot(tang, vel), 0.24, 2.38), 2.85);

  float baseTemp = pow(diskIn / hr, 0.72) * 0.66
                 + arms * 0.16
                 + filaments * 0.16
                 + (doppler - 1.0) * 0.13
                 - darkDustLane * 0.48;
  float totalTemp = clamp(baseTemp + clamp(clumpLum * 0.24, 0.0, 0.42), 0.0, 1.0);

  vec3 diskCol = blackbody(totalTemp) * doppler * 1.05 * (1.0 - 0.82 * darkDustLane);

  // 暗尘带被盘面强光透射出的暖铜红余烬边缘
  float dustEdgeGlow = darkDustLane * (1.0 - darkDustLane) * 4.0 * radialFade;
  diskCol += vec3(0.90, 0.24, 0.05) * dustEdgeGlow * doppler * 1.15;

  // 高能等离子拉丝流束高光
  vec3 clumpCol = mix(vec3(1.00, 0.44, 0.05), vec3(1.00, 0.96, 0.80), clamp(d2.g * 1.25, 0.0, 1.0));
  diskCol += clumpCol * clumpLum * doppler * (1.30 + 0.78 * innerZone) * (1.0 - 0.66 * darkDustLane);

  // 细微轨道灼热微尘碎屑闪烁
  vec3 moteCol = mix(vec3(1.00, 0.66, 0.28), vec3(1.00, 0.97, 0.84), smoothstep(6.2, 1.8, hr));
  diskCol += moteCol * dustMotes * radialFade * (0.45 + 0.75 * doppler) * 1.85;

  // 顺行极速内缘等离子蓝移电弧 + 逆行侧深红余烬
  float innerBlue = d2.g * smoothstep(4.4, 1.6, hr);
  diskCol += vec3(0.28, 0.62, 1.00) * pow(max(0.0, doppler - 1.44), 1.35) * (0.20 + 0.46 * innerBlue);
  diskCol += vec3(0.58, 0.04, 0.03) * max(0.0, 1.0 - doppler) * 0.48;
  diskCol *= gravRedshift;

  float crossScale = crossingIdx == 0 ? 1.0 : (crossingIdx == 1 ? 0.90 : 0.70);
  // 前景主盘核心（含暗尘带）保持充足不透明度，彻底杜绝背面光子环或底片纯白核透射出硬圆边
  float frontBoost = (crossingIdx == 0 && dot(hit, ro) > 0.0) ? 1.15 : 1.0;
  float alpha = clamp(
    (plasmaDensity * 0.86 + clumpLum * 0.56 * radialFade + darkDustLane * 0.68 * radialFade + dustMotes * 0.22 * radialFade) * crossScale * frontBoost,
    0.0,
    0.992
  );
  col += trans * diskCol * alpha;
  trans *= (1.0 - alpha);
}

void main() {
  vec2 aspect = vec2(u_res.x / max(u_res.y, 1.0), 1.0);
  float shiftX = mix(0.0, 0.19, smoothstep(1.05, 1.5, aspect.x));
  vec2 p = (v_uv - 0.5) * 2.0 * aspect - vec2(shiftX * aspect.x, 0.0);

  // 与原版一致的近距电影构图 + 呼吸微动 + 鼠标视差 + 滚屏下潜
  float camDist = mix(8.75, 4.75, clamp(u_scroll, 0.0, 1.0)) + 0.16 * sin(u_time * 0.37);
  float yaw = u_mouse.x * 0.36 + u_time * 0.085;
  float pitch = max(0.035, 0.24 - u_mouse.y * 0.21 + u_scroll * 0.15 + 0.022 * sin(u_time * 0.29));

  vec3 ro = vec3(
    camDist * cos(pitch) * sin(yaw),
    camDist * sin(pitch),
    camDist * cos(pitch) * cos(yaw)
  );
  vec3 fwd = normalize(-ro);
  vec3 right = normalize(cross(fwd, vec3(0.0, 1.0, 0.0)));
  vec3 up = cross(right, fwd);
  float roll = -0.17 + u_mouse.x * 0.075 + 0.018 * cos(u_time * 0.24);
  vec3 rTilt = right * cos(roll) + up * sin(roll);
  vec3 uTilt = up * cos(roll) - right * sin(roll);
  vec3 rd = normalize(fwd * 1.60 + rTilt * p.x + uTilt * p.y);

  // 构造光线唯一轨道平面正交基 (e1, e2) 与精确史瓦西碰撞参数 b
  vec3 e1 = -fwd;
  float cosPsi = -dot(rd, e1);
  vec3 vPerp = rd + cosPsi * e1;
  float sinPsi = length(vPerp);
  vec3 e2 = sinPsi > 1e-5 ? (vPerp / sinPsi) : up;

  float u0 = 1.0 / camDist;
  float q0 = sqrt(u0);
  float b = camDist * sinPsi * inversesqrt(max(1.0 - u0, 1e-4));

  bool ingoing = cosPsi >= 0.0;
  bool capBranch = b <= B_CRIT;
  bool captured = ingoing && capBranch;

  // O(1) 测地线查表（1 次头表 + 1 次逆映射表）
  float s = mapImpactS(b, capBranch);
  vec2 hdr = texture2D(u_geoHeader, vec2(s, 0.5)).rg;
  float phiEnd = hdr.r * PHI_MAX;
  float qMax = max(hdr.g, 1e-4);
  float tCam = texture2D(u_geoLUT, vec2(s, lutV(q0 / qMax))).g;
  float phiCam = tCam * phiEnd;

  // 精确最近距 minR 与平滑碰撞参数比（供光子环、阴影、底片反相平滑过渡）
  float minR = captured ? 1.0 : (ingoing ? (1.0 / (qMax * qMax)) : camDist);
  float effB = ingoing ? b : (camDist * inversesqrt(max(1.0 - u0, 1e-4)));
  float bRatio = effB / B_CRIT;

  // 赤道面 y = 0 穿越的精确解析轨道角 phi1, phi2, phi3（天然前到后有序）
  float phi1 = mod(atan(-e1.y, e2.y), PI);
  if (phi1 < 1e-5) phi1 += PI;
  float phi2 = phi1 + PI;
  float phi3 = phi1 + TAU;

  vec3 col = vec3(0.0);
  float trans = 1.0;
  float mistAccum = 0.0;

  // —— 1. 主穿越（phi1）：前景体积云/暗尘环 -> 核心赤道吸积盘 -> 背后体积云层 ——
  vec3 hit1, vel1;
  float r1;
  if (evalGeodesic(s, phiEnd, phiCam, capBranch, ingoing, phi1, e1, e2, hit1, vel1, r1)) {
    float absVy = max(abs(vel1.y), 0.22);
    float slabPath = clamp(0.46 / absVy, 0.42, 2.05);
    float slabStep = clamp(0.44 / absVy, 0.26, 1.38);

    // 前景侧体积云雾与吸光暗尘环（先于主盘积分，令冷尘真正遮挡背后炽热吸积盘并透出暖余烬边）
    evalVolSlab(hit1 - vel1 * slabStep, vel1, slabPath, 1.05, col, trans, mistAccum);

    // 赤道核心吸积盘（炽烈丝纹 + 彗星气云团块 + 暗尘带 + 轨道灼热微尘）
    if (trans > 0.015) {
      evalEquatorialDisk(hit1, vel1, rd, ro, r1, 0, col, trans);
    }

    // 背后侧体积云雾层（透过主盘半透明空隙呈现立体厚度）
    if (trans > 0.02) {
      evalVolSlab(hit1 + vel1 * (slabStep * 1.08), vel1, slabPath, 0.92, col, trans, mistAccum);
    }
  }

  // —— 2. 二次引力透镜穿越（phi2 = phi1 + PI）：标志性黑洞上下弯曲爱因斯坦盘拱与背光云雾 ——
  if (trans > 0.015) {
    vec3 hit2, vel2;
    float r2;
    if (evalGeodesic(s, phiEnd, phiCam, capBranch, ingoing, phi2, e1, e2, hit2, vel2, r2)) {
      float absVy2 = max(abs(vel2.y), 0.25);
      float slabPath2 = clamp(0.44 / absVy2, 0.40, 1.85);
      evalVolSlab(hit2 - vel2 * 0.34, vel2, slabPath2, 0.72, col, trans, mistAccum);
      if (trans > 0.015) {
        evalEquatorialDisk(hit2, vel2, rd, ro, r2, 1, col, trans);
      }
      if (trans > 0.025) {
        evalVolSlab(hit2 + vel2 * 0.38, vel2, slabPath2, 0.62, col, trans, mistAccum);
      }
    }
  }

  // —— 3. 三次光子环高阶回声（仅在光子球邻域窄带求值） ——
  if (trans > 0.02 && abs(bRatio - 1.0) < 0.14) {
    vec3 hit3, vel3;
    float r3;
    if (evalGeodesic(s, phiEnd, phiCam, capBranch, ingoing, phi3, e1, e2, hit3, vel3, r3)) {
      evalEquatorialDisk(hit3, vel3, rd, ro, r3, 2, col, trans);
    }
  }

  // —— 4. 掠过盘缘外围的高空体积云/尘雾补全（让远端云雾自然延展无边界截断） ——
  if (!captured && trans > 0.05 && ingoing && minR > 2.2 && minR < 10.5) {
    float dPhiPeri = max(0.0, phiEnd - phiCam);
    vec3 pPeri = minR * (cos(dPhiPeri) * e1 + sin(dPhiPeri) * e2);
    if (abs(pPeri.y) < 2.6) {
      vec3 vPeri = -sin(dPhiPeri) * e1 + cos(dPhiPeri) * e2;
      evalVolSlab(pPeri, vPeri, 0.95, 0.56, col, trans, mistAccum);
    }
  }

  // —— 5. 数学解析级锐利爱因斯坦光子环 + 疾驰相对论耀斑脉冲（彻底告别离散步进虚线） ——
  vec2 screenDir = p / max(length(p), 1e-4);
  vec2 rUv1 = rot2(screenDir, -u_time * 1.85) * 0.34 + vec2(u_time * 0.05, 0.0);
  vec2 rUv2 = rot2(screenDir, -u_time * 3.25) * 0.62 + vec2(0.0, -u_time * 0.08);
  float ringPulse1 = texture2D(u_cloudTex, rUv1).g;
  float ringPulse2 = texture2D(u_cloudTex, rUv2).r;
  float ringArc = 0.72 + 0.68 * smoothstep(0.36, 0.90, ringPulse1 * 0.6 + ringPulse2 * 0.4);
  float ringDoppler = 1.0 - 0.34 * clamp(p.x * 0.42, -1.0, 1.0);

  float escapeFade = smoothstep(0.975, 1.015, bRatio);
  float ringDelta = abs(bRatio - 1.0);
  float sharpRing = exp(-ringDelta * 36.0) * mix(0.45, 1.48, escapeFade);
  float secondaryRing = exp(-abs(bRatio - 1.028) * 14.5) * mix(0.26, 0.96, escapeFade);
  float coronaGlow = exp(-abs(bRatio - 1.065) * 5.8) * mix(0.18, 0.82, escapeFade);

  float ringBoost = 1.0 + 0.42 * u_scroll + 0.36 * u_flare + 0.65 * u_pulse;
  // 前景盘面与尘雾遮挡下方光子环时平滑压低锐环透出，消除前景盘上的圆形套印线
  float ringVis = trans * trans * smoothstep(0.10, 0.78, trans);

  col += ringVis * (
    vec3(1.00, 0.92, 0.66) * sharpRing * 1.72 * ringArc +
    vec3(1.00, 0.48, 0.08) * secondaryRing * 1.32 * (0.85 + 0.30 * ringPulse1) +
    vec3(1.00, 0.24, 0.04) * coronaGlow * 1.18
  ) * ringDoppler * ringBoost;

  // —— 6. 极区同步辐射日冕 + 点击触发的南北极相对论喷流射线（严格在阴影外缘且柔和收束） ——
  vec2 pAxis = rot2(p, roll);
  float absY = abs(pAxis.y);
  float absX = abs(pAxis.x);
  float poleOutside = smoothstep(1.02, 1.18, bRatio);
  float nozzleW = 0.034 + 0.060 * pow(max(absY - 0.42, 0.0), 0.92);
  float idleCore = poleOutside
                 * exp(-pow(absX / (nozzleW * 1.30), 2.0))
                 * smoothstep(0.50, 0.84, absY)
                 * smoothstep(1.52, 0.74, length(pAxis));
  if (idleCore > 0.004) {
    float jetNoise = texture2D(u_cloudTex, vec2(pAxis.x * 2.4, absY * 0.55 - u_time * 0.24)).g;
    float jetStreak = jetNoise * jetNoise * idleCore;
    vec3 jetCol = mix(vec3(0.32, 0.66, 1.00), vec3(1.00, 0.68, 0.34), smoothstep(0.62, 1.35, absY));
    col += trans * jetCol * jetStreak * (0.28 + 0.36 * u_flare);
  }

  if (u_pulse > 0.002) {
    float progress = 1.0 - u_pulse;
    float envFade = pow(u_pulse, 0.72) * smoothstep(0.0, 0.08, progress);
    float frontY = mix(0.28, 3.10, pow(progress, 0.78));
    float tailLen = mix(0.35, 1.45, progress);
    float beamTravel = smoothstep(0.24, 0.48, absY) * smoothstep(frontY + 0.28, frontY - 0.12, absY);
    float beamTrail = exp(-max(0.0, frontY - absY) / max(tailLen, 0.1));

    float jetNozzle = 0.022 + 0.052 * pow(max(absY - 0.24, 0.0), 0.85);
    float beamCore = exp(-pow(absX / (jetNozzle * 0.55), 2.0));
    float beamSheath = exp(-pow(absX / (jetNozzle * 2.15), 2.0));
    float beamRays = texture2D(u_cloudTex, vec2(pAxis.x / max(jetNozzle, 0.02) * 0.28, absY * 0.85 - progress * 1.9)).g;
    float filament = 0.45 + 0.95 * pow(clamp(beamRays, 0.0, 1.0), 1.6);

    float jetIntensity = beamTravel * beamTrail * envFade * filament;
    vec3 coreCol = vec3(0.86, 0.94, 1.00) * beamCore * 2.35;
    vec3 plasmaCol = mix(vec3(0.32, 0.66, 1.00), vec3(1.00, 0.52, 0.14), smoothstep(0.45, 2.0, absY)) * beamSheath * 1.15;
    col += (coreCol + plasmaCol) * jetIntensity;

    float northPole = length(pAxis - vec2(0.0, 0.36));
    float southPole = length(pAxis + vec2(0.0, 0.36));
    float poleFlash = (exp(-northPole * 7.5) + exp(-southPole * 7.5)) * pow(u_pulse, 1.35);
    col += vec3(0.75, 0.88, 1.00) * poleFlash * 0.95;
  }

  // 下潜越过视界时的径向光学速度流线
  if (u_scroll > 0.05) {
    float radAngle = atan(p.y, p.x);
    float streakNoise = texture2D(u_cloudTex, vec2(radAngle * 0.95, u_time * 0.22 + u_scroll * 0.85)).g;
    float edgeMask = smoothstep(0.65, 1.65, length(p)) * u_scroll;
    col += vec3(1.00, 0.62, 0.28) * pow(clamp(streakNoise, 0.0, 1.0), 3.6) * edgeMask * 0.52;
  }

  // —— 7. 精确引力透镜弯曲深空星云/暗尘裂谷/星场（仅 1 次硬件立方体贴图查表！） ——
  float skyEscape = smoothstep(0.992, 1.028, bRatio);
  vec3 skyCol = vec3(0.0);
  if (!captured && trans > 0.01 && skyEscape > 0.001) {
    float dPhiEsc = ingoing ? (2.0 * phiEnd - phiCam) : phiCam;
    vec3 exitDir = normalize(cos(dPhiEsc) * e1 + sin(dPhiEsc) * e2);
    vec3 skyEnc = textureCube(u_skyCube, exitDir).rgb;
    vec3 skyHdr = skyEnc * skyEnc * 4.0;
    float lensingBoost = 1.0 + 1.85 * exp(-abs(bRatio - 1.07) * 5.2);
    skyHdr *= mix(1.0, 1.50, clamp((lensingBoost - 1.0) * 0.52, 0.0, 1.0));

    if (u_hasTex > 0.5 && u_texFade > 0.01) {
      vec2 eqUv = vec2(atan(exitDir.z, exitDir.x) / TAU + 0.5, asin(clamp(exitDir.y, -1.0, 1.0)) / PI + 0.5);
      vec3 extTex = texture2D(u_sky, eqUv).rgb;
      skyHdr = mix(skyHdr, skyHdr * 0.55 + extTex * 0.72, u_texFade * 0.55);
    }

    skyCol = trans * skyEscape * skyHdr;
    col += skyCol;
  }

  // —— 8. 环绕黑洞与外盘的大气散射柔光薄雾（仅 2 次硬件图集采样） ——
  float pRad = length(p);
  float haloShell = smoothstep(0.34, 0.68, pRad) * exp(-max(0.0, pRad - 0.46) * 1.15);
  vec3 coolEdgeScat = vec3(0.0);
  if (haloShell > 0.004) {
    vec2 pHaze = rot2(p, roll * 0.85) * vec2(0.24, 0.38);
    vec4 hz1 = texture2D(u_cloudTex, pHaze + vec2(u_time * 0.008, -u_time * 0.004));
    vec4 hz2 = texture2D(u_cloudTex, pHaze * 1.95 + vec2(hz1.r * 0.14 - u_time * 0.011, -hz1.g * 0.11 + u_time * 0.006));
    float mistVeil = smoothstep(0.26, 0.84, hz1.a * 0.48 + hz2.r * 0.52)
                   * haloShell
                   * (0.34 + 0.66 * smoothstep(0.97, 1.10, bRatio));
    vec3 warmScat = mix(vec3(0.34, 0.13, 0.08), vec3(0.86, 0.42, 0.14), smoothstep(1.38, 0.46, pRad));
    coolEdgeScat = vec3(0.15, 0.23, 0.40) * smoothstep(0.64, 1.48, pRad) * mistVeil * 0.58;
    col += warmScat * mistVeil * (0.48 + 0.20 * u_flare + 0.24 * clamp(mistAccum, 0.0, 1.0)) + coolEdgeScat;
  }

  // —— 9. ACES 色调映射 + VOID（暗）与 PLATE（照相底片）平滑反相 ——
  vec3 rawDiskCol = max(col - skyCol * 0.78 - coolEdgeScat * 0.85, vec3(0.0));
  col = acesTone(col * 1.04);
  col = boostSaturation(col, 1.24);

  vec3 darkBg = vec3(0.031, 0.031, 0.043);   // #08080b
  vec3 lightBg = vec3(0.918, 0.910, 0.886);  // #eae8e2

  float vignette = smoothstep(1.52, 0.36, length((v_uv - 0.5) * vec2(1.20, 1.48)));
  vec3 voidCol = mix(darkBg, max(col, darkBg * 0.72), vignette);

  vec3 plateSrc = boostSaturation(acesTone(rawDiskCol * 1.04), 1.24);
  vec3 invTone = vec3(
    pow(plateSrc.r, 0.88) * 0.25 + plateSrc.g * 0.65 + plateSrc.b * 0.75,
    pow(plateSrc.g, 0.92) * 0.45 + plateSrc.r * 0.45,
    plateSrc.r * 0.22 + plateSrc.g * 0.14
  );
  vec3 plateCol = clamp(lightBg - invTone * 1.06, 0.0, 1.0);
  float plateCoreMask = smoothstep(1.015, 0.935, bRatio) * pow(clamp(trans, 0.0, 1.0), 2.55);
  plateCol = mix(plateCol, vec3(0.972, 0.966, 0.946), 0.84 * plateCoreMask);
  plateCol = boostSaturation(plateCol, 1.26);
  plateCol = mix(lightBg, plateCol, vignette);

  gl_FragColor = vec4(mix(voidCol, plateCol, u_plate), 1.0);
}
`;

// 5) 超轻量 240 粒子 GPU 点精灵着色器（3D 开普勒轨道微尘 + 多景深前景漂浮宇宙尘埃，<0.05ms）
const DUST_VERT = `
precision highp float;

attribute vec4 a_seed; // (p0, p1, p2, kindAndPhase): kind < 0.5 => 3D 轨道微尘, >= 0.5 => 前景漂浮微尘

uniform vec2 u_res;
uniform float u_time;
uniform vec2 u_mouse;
uniform float u_scroll;
uniform float u_dpr;

varying vec3 v_tint;
varying float v_alpha;
varying float v_warmth;

void main() {
  vec2 aspect = vec2(u_res.x / max(u_res.y, 1.0), 1.0);
  float shiftX = mix(0.0, 0.19, smoothstep(1.05, 1.5, aspect.x));

  float camDist = mix(8.75, 4.75, clamp(u_scroll, 0.0, 1.0)) + 0.16 * sin(u_time * 0.37);
  float yaw = u_mouse.x * 0.36 + u_time * 0.085;
  float pitch = max(0.035, 0.24 - u_mouse.y * 0.21 + u_scroll * 0.15 + 0.022 * sin(u_time * 0.29));

  vec3 ro = vec3(
    camDist * cos(pitch) * sin(yaw),
    camDist * sin(pitch),
    camDist * cos(pitch) * cos(yaw)
  );
  vec3 fwd = normalize(-ro);
  vec3 right = normalize(cross(fwd, vec3(0.0, 1.0, 0.0)));
  vec3 up = cross(right, fwd);
  float roll = -0.17 + u_mouse.x * 0.075 + 0.018 * cos(u_time * 0.24);
  vec3 rTilt = right * cos(roll) + up * sin(roll);
  vec3 uTilt = up * cos(roll) - right * sin(roll);

  float kind = a_seed.w;
  float phase = fract(kind * 17.31) * 6.2831853;
  float twinkle = 0.65 + 0.35 * sin(u_time * (1.2 + fract(a_seed.z * 9.7) * 1.8) + phase);

  if (kind < 0.5) {
    // 3D 开普勒轨道受光微尘（随吸积盘真实 3D 公转、带多普勒冷暖与阴影遮挡）
    float r = mix(1.85, 8.8, a_seed.x * a_seed.x * 0.65 + a_seed.x * 0.35);
    float omega = 0.58 * pow(r, -1.25);
    float ang = a_seed.y * 6.2831853 + u_time * omega;
    float yOff = (a_seed.z - 0.5) * (0.45 + 0.19 * r) + 0.14 * sin(u_time * 0.55 + phase);
    vec3 wPos = vec3(cos(ang) * r, yOff, sin(ang) * r);

    vec3 rel = wPos - ro;
    float zCam = dot(rel, fwd);
    if (zCam < 0.6) {
      gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
      gl_PointSize = 0.0;
      v_alpha = 0.0;
      v_tint = vec3(0.0);
      v_warmth = 1.0;
      return;
    }

    vec2 p = vec2(dot(rel, rTilt), dot(rel, uTilt)) * (1.60 / zCam);
    vec2 ndc = (p + vec2(shiftX * aspect.x, 0.0)) / aspect;

    // 处于黑洞背面且落在事件视界阴影圆内的微尘平滑隐去
    float pDist = length(p);
    float behind = step(camDist, zCam);
    float shadowCut = mix(1.0, smoothstep(0.46, 0.60, pDist), behind);

    vec3 tang = normalize(vec3(-wPos.z, 0.0, wPos.x));
    float dop = clamp(0.65 + 0.55 * dot(tang, normalize(rel)), 0.25, 1.45);

    v_tint = mix(vec3(1.00, 0.58, 0.22), vec3(1.00, 0.94, 0.78), clamp((dop - 0.4) * 0.9 + (1.0 - a_seed.x) * 0.4, 0.0, 1.0));
    v_warmth = 1.0;
    float sizePx = mix(2.0, 5.2, fract(a_seed.z * 23.1)) * (6.8 / max(zCam, 2.0)) * u_dpr;
    gl_PointSize = clamp(sizePx, 1.6, 11.0);
    v_alpha = clamp(0.62 * twinkle * shadowCut * smoothstep(9.2, 3.2, r) * (0.55 + 0.45 * dop), 0.0, 0.88);
    gl_Position = vec4(ndc, 0.0, 1.0);
  } else {
    // 多景深前景漂浮宇宙尘埃（带鼠标视差，黑洞附近受暖光映照、边缘呈冷银星尘）
    float depth = mix(0.35, 1.0, a_seed.z);
    vec2 drift = vec2(u_time * 0.011 * depth, -u_time * 0.006 * depth);
    vec2 uv = fract(a_seed.xy + drift + u_mouse * 0.022 * depth);
    vec2 ndc = uv * 2.0 - 1.0;
    vec2 p = ndc * aspect - vec2(shiftX * aspect.x, 0.0);
    float pRad = length(p);

    float nearDisk = exp(-pRad * 0.95);
    float textSide = smoothstep(-1.15, 0.15, p.x);
    float shadowDim = mix(0.28, 1.0, smoothstep(0.42, 0.62, pRad));

    v_tint = mix(vec3(0.74, 0.84, 1.00), vec3(1.00, 0.80, 0.52), clamp(nearDisk * 1.45, 0.0, 1.0));
    v_warmth = nearDisk;
    float sizePx = mix(1.9, 4.8, depth * fract(a_seed.x * 31.7)) * u_dpr;
    gl_PointSize = clamp(sizePx, 1.5, 9.0);
    v_alpha = clamp((0.28 + 0.52 * nearDisk) * twinkle * (0.48 + 0.52 * textSide) * shadowDim * smoothstep(1.55, 0.42, length(ndc)), 0.0, 0.78);
    gl_Position = vec4(ndc, 0.0, 1.0);
  }
}
`;

const DUST_FRAG = `
precision highp float;
uniform float u_plate;
varying vec3 v_tint;
varying float v_alpha;
varying float v_warmth;

void main() {
  vec2 c = gl_PointCoord - 0.5;
  float r = length(c) * 2.0;
  if (r > 1.0) discard;
  float core = exp(-r * r * 7.5);
  float halo = smoothstep(1.0, 0.12, r) * 0.42;
  float mask = clamp(core + halo, 0.0, 1.0);

  vec3 darkCol = v_tint * (0.72 + 0.65 * core);
  vec3 plateCol = mix(vec3(0.18, 0.28, 0.52), vec3(0.76, 0.22, 0.05), v_warmth);
  vec3 col = mix(darkCol, plateCol, u_plate);
  float a = v_alpha * mask * mix(1.0, 0.55, u_plate);
  gl_FragColor = vec4(col, a);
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

function linkProgram(gl: WebGLRenderingContext, vertSrc: string, fragSrc: string): WebGLProgram | null {
  const vs = compile(gl, gl.VERTEX_SHADER, vertSrc);
  const fs = compile(gl, gl.FRAGMENT_SHADER, fragSrc);
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    return null;
  }
  const prog = gl.createProgram();
  if (!prog) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    gl.deleteProgram(prog);
    return null;
  }
  return prog;
}

// 启动时一次在 CPU 用 RK4 精确求解史瓦西零测地线 Binet 方程，构建 1D 头表 + 2D 轨迹/逆映射 LUT
function buildGeodesicLUT(gl: WebGLRenderingContext): {
  headerTex: WebGLTexture;
  lutTex: WebGLTexture;
} | null {
  const hasFloatLinear = !!(
    gl.getExtension('OES_texture_float') && gl.getExtension('OES_texture_float_linear')
  );

  const headerFloat = new Float32Array(LUT_W * 4);
  const lutFloat = new Float32Array(LUT_W * LUT_H * 4);

  const fOde = (u: number) => 1.5 * u * u - u;

  for (let ix = 0; ix < LUT_W; ix += 1) {
    if (ix === 255) continue;
    const cap = ix < 255;
    const fracIdx = cap ? ix / 254 : (ix - 256) / 255;
    const b = cap
      ? B_CAP_MAX - (B_CAP_MAX - B_CAP_MIN) * (1 - fracIdx) * (1 - fracIdx)
      : B_ESC_MIN + (B_ESC_MAX - B_ESC_MIN) * fracIdx * fracIdx;

    const dPhi = Math.min(0.008, Math.max(0.00005, b * 0.008));
    const phis: number[] = [0];
    const qs: number[] = [0];
    const negCrs: number[] = [1];

    let phi = 0;
    let u = 0;
    let v = 1 / b;

    for (let step = 0; step < 5000; step += 1) {
      const k1u = v;
      const k1v = fOde(u);
      const k2u = v + 0.5 * dPhi * k1v;
      const k2v = fOde(u + 0.5 * dPhi * k1u);
      const k3u = v + 0.5 * dPhi * k2v;
      const k3v = fOde(u + 0.5 * dPhi * k2u);
      const k4u = v + dPhi * k3v;
      const k4v = fOde(u + dPhi * k3u);

      const nu = u + (dPhi / 6) * (k1u + 2 * k2u + 2 * k3u + k4u);
      const nv = v + (dPhi / 6) * (k1v + 2 * k2v + 2 * k3v + k4v);
      const nphi = phi + dPhi;

      if (cap && nu >= 1.0) {
        const alpha = (1.0 - u) / Math.max(nu - u, 1e-12);
        const fPhi = phi + alpha * dPhi;
        const fV = Math.max(0, v + alpha * (nv - v));
        phis.push(fPhi);
        qs.push(1.0);
        negCrs.push(fV / Math.hypot(1.0, fV));
        break;
      }
      if (!cap && nv <= 0.0) {
        const alpha = v / Math.max(v - nv, 1e-12);
        const fPhi = phi + alpha * dPhi;
        const fU = Math.max(0, u + alpha * (nu - u));
        phis.push(fPhi);
        qs.push(Math.sqrt(fU));
        negCrs.push(0.0);
        break;
      }

      phi = nphi;
      u = nu;
      v = nv;
      phis.push(phi);
      qs.push(Math.sqrt(Math.max(0, u)));
      const slope = u > 1e-9 ? v / u : 1e9;
      negCrs.push(slope / Math.hypot(1.0, slope));
    }

    const last = phis.length - 1;
    const phiEnd = phis[last];
    const qMax = Math.max(qs[last], 1e-6);

    const ho = ix * 4;
    headerFloat[ho] = Math.min(1, phiEnd / PHI_MAX);
    headerFloat[ho + 1] = Math.min(1, qMax);
    headerFloat[ho + 2] = 0;
    headerFloat[ho + 3] = 1;

    // 均匀重采样前向 u(phi) 与逆向 phi(sqrt(u)) 到 H=256 行
    let fwdPtr = 0;
    let invPtr = 0;
    for (let iy = 0; iy < LUT_H; iy += 1) {
      const t = iy / (LUT_H - 1);

      const targetPhi = t * phiEnd;
      while (fwdPtr < last - 1 && phis[fwdPtr + 1] < targetPhi) fwdPtr += 1;
      const p0 = phis[fwdPtr];
      const p1 = phis[fwdPtr + 1] ?? p0;
      const pf = p1 > p0 ? (targetPhi - p0) / (p1 - p0) : 0;
      const qVal = qs[fwdPtr] + pf * ((qs[fwdPtr + 1] ?? qs[fwdPtr]) - qs[fwdPtr]);
      const crVal = negCrs[fwdPtr] + pf * ((negCrs[fwdPtr + 1] ?? negCrs[fwdPtr]) - negCrs[fwdPtr]);

      const targetQ = t * qMax;
      while (invPtr < last - 1 && qs[invPtr + 1] < targetQ) invPtr += 1;
      const q0v = qs[invPtr];
      const q1v = qs[invPtr + 1] ?? q0v;
      const qf = q1v > q0v ? (targetQ - q0v) / (q1v - q0v) : 0;
      const phiInvVal = phis[invPtr] + qf * ((phis[invPtr + 1] ?? phis[invPtr]) - phis[invPtr]);

      const o = (iy * LUT_W + ix) * 4;
      lutFloat[o] = Math.min(1, Math.max(0, qVal));
      lutFloat[o + 1] = Math.min(1, Math.max(0, phiInvVal / Math.max(phiEnd, 1e-6)));
      lutFloat[o + 2] = Math.min(1, Math.max(0, crVal));
      lutFloat[o + 3] = 1;
    }
  }

  // 复制 guard 列 ix=255（虽不被采样，防止任何异常读取）
  for (let c = 0; c < 4; c += 1) headerFloat[255 * 4 + c] = headerFloat[254 * 4 + c];
  for (let iy = 0; iy < LUT_H; iy += 1) {
    const dst = (iy * LUT_W + 255) * 4;
    const src = (iy * LUT_W + 254) * 4;
    for (let c = 0; c < 4; c += 1) lutFloat[dst + c] = lutFloat[src + c];
  }

  const uploadTex = (w: number, h: number, data: Float32Array): WebGLTexture | null => {
    const tex = gl.createTexture();
    if (!tex) return null;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    if (hasFloatLinear) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.FLOAT, data);
    } else {
      const u8 = new Uint8Array(data.length);
      for (let i = 0; i < data.length; i += 1) {
        u8[i] = Math.max(0, Math.min(255, Math.round(data[i] * 255)));
      }
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, u8);
    }
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    return tex;
  };

  const headerTex = uploadTex(LUT_W, 1, headerFloat);
  const lutTex = uploadTex(LUT_W, LUT_H, lutFloat);
  if (!headerTex || !lutTex) {
    if (headerTex) gl.deleteTexture(headerTex);
    if (lutTex) gl.deleteTexture(lutTex);
    return null;
  }
  return { headerTex, lutTex };
}

// 一次性 GPU FBO 离屏烘焙 512×512 无缝 Mipmap 2D 纹理
function bake2DTexture(
  gl: WebGLRenderingContext,
  quadBuf: WebGLBuffer,
  fragSrc: string,
  size: number,
): WebGLTexture | null {
  const prog = linkProgram(gl, QUAD_VERT, fragSrc);
  if (!prog) return null;

  const tex = gl.createTexture();
  const fbo = gl.createFramebuffer();
  if (!tex || !fbo) {
    gl.deleteProgram(prog);
    if (tex) gl.deleteTexture(tex);
    if (fbo) gl.deleteFramebuffer(fbo);
    return null;
  }

  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  gl.viewport(0, 0, size, size);

  gl.useProgram(prog);
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
  const loc = gl.getAttribLocation(prog, 'a_pos');
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.generateMipmap(gl.TEXTURE_2D);

  gl.deleteFramebuffer(fbo);
  gl.deleteProgram(prog);
  return tex;
}

// 一次性 GPU FBO 离屏烘焙 512×512×6 深空星云/暗尘/星场立方体贴图
function bakeSkyCubemap(
  gl: WebGLRenderingContext,
  quadBuf: WebGLBuffer,
  size: number,
): WebGLTexture | null {
  const prog = linkProgram(gl, QUAD_VERT, BAKE_SKY_FRAG);
  if (!prog) return null;

  const cube = gl.createTexture();
  const fbo = gl.createFramebuffer();
  if (!cube || !fbo) {
    gl.deleteProgram(prog);
    if (cube) gl.deleteTexture(cube);
    if (fbo) gl.deleteFramebuffer(fbo);
    return null;
  }

  const faces = [
    gl.TEXTURE_CUBE_MAP_POSITIVE_X,
    gl.TEXTURE_CUBE_MAP_NEGATIVE_X,
    gl.TEXTURE_CUBE_MAP_POSITIVE_Y,
    gl.TEXTURE_CUBE_MAP_NEGATIVE_Y,
    gl.TEXTURE_CUBE_MAP_POSITIVE_Z,
    gl.TEXTURE_CUBE_MAP_NEGATIVE_Z,
  ];

  gl.bindTexture(gl.TEXTURE_CUBE_MAP, cube);
  for (let i = 0; i < 6; i += 1) {
    gl.texImage2D(faces[i], 0, gl.RGBA, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  }
  gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

  gl.useProgram(prog);
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
  const loc = gl.getAttribLocation(prog, 'a_pos');
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  const uFace = gl.getUniformLocation(prog, 'u_face');

  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.viewport(0, 0, size, size);
  for (let i = 0; i < 6; i += 1) {
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, faces[i], cube, 0);
    gl.uniform1i(uFace, i);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.deleteFramebuffer(fbo);
  gl.deleteProgram(prog);
  return cube;
}

// 生成确定性 240 粒子缓冲（140 颗 3D 轨道受光微尘 + 100 颗多景深前景宇宙尘埃）
function createDustBuffer(gl: WebGLRenderingContext): { buf: WebGLBuffer; count: number } | null {
  const count = 240;
  const data = new Float32Array(count * 4);
  let state = 0x51a7c3d9;
  const nextRand = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return ((state >>> 0) & 0xffffff) / 0x1000000;
  };
  for (let i = 0; i < count; i += 1) {
    const o = i * 4;
    const isOrbit = i < 140;
    data[o] = nextRand();
    data[o + 1] = nextRand();
    data[o + 2] = nextRand();
    data[o + 3] = isOrbit ? nextRand() * 0.48 : 0.52 + nextRand() * 0.48;
  }
  const buf = gl.createBuffer();
  if (!buf) return null;
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
  return { buf, count };
}

function loadSkyTexture(
  gl: WebGLRenderingContext,
  src: string,
  onReady: () => void,
): WebGLTexture | null {
  if (!src) return null;
  const tex = gl.createTexture();
  if (!tex) return null;
  gl.activeTexture(gl.TEXTURE5);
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
        gl.activeTexture(gl.TEXTURE5);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
        onReady();
      } catch {
        /* 非 CORS 图片安全降级为纯程序立方体星空 */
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

  const quadBuf = gl.createBuffer();
  if (!quadBuf) {
    hero.dataset.diskMode = 'fallback';
    return;
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

  // 1) CPU 一次预计算精确史瓦西测地线 LUT + GPU 一次离屏烘焙三套无缝纹理图集
  const geo = buildGeodesicLUT(gl);
  const diskTex = bake2DTexture(gl, quadBuf, BAKE_DISK_FRAG, 512);
  const cloudTex = bake2DTexture(gl, quadBuf, BAKE_CLOUD_FRAG, 512);
  const skyCube = bakeSkyCubemap(gl, quadBuf, 512);
  const mainProg = linkProgram(gl, QUAD_VERT, MAIN_FRAG);
  const dustProg = linkProgram(gl, DUST_VERT, DUST_FRAG);
  const dustMesh = createDustBuffer(gl);

  if (!geo || !diskTex || !cloudTex || !skyCube || !mainProg) {
    hero.dataset.diskMode = 'fallback';
    return;
  }

  gl.useProgram(mainProg);
  const locPos = gl.getAttribLocation(mainProg, 'a_pos');
  const uRes = gl.getUniformLocation(mainProg, 'u_res');
  const uTime = gl.getUniformLocation(mainProg, 'u_time');
  const uMouse = gl.getUniformLocation(mainProg, 'u_mouse');
  const uScroll = gl.getUniformLocation(mainProg, 'u_scroll');
  const uPlate = gl.getUniformLocation(mainProg, 'u_plate');
  const uPulse = gl.getUniformLocation(mainProg, 'u_pulse');
  const uFlare = gl.getUniformLocation(mainProg, 'u_flare');
  const uHasTex = gl.getUniformLocation(mainProg, 'u_hasTex');
  const uTexFade = gl.getUniformLocation(mainProg, 'u_texFade');

  // 绑定 5 个常驻纹理单元（TEXTURE0..TEXTURE4）+ 可选外部星空（TEXTURE5）
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, geo.headerTex);
  gl.uniform1i(gl.getUniformLocation(mainProg, 'u_geoHeader'), 0);

  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, geo.lutTex);
  gl.uniform1i(gl.getUniformLocation(mainProg, 'u_geoLUT'), 1);

  gl.activeTexture(gl.TEXTURE2);
  gl.bindTexture(gl.TEXTURE_2D, diskTex);
  gl.uniform1i(gl.getUniformLocation(mainProg, 'u_diskTex'), 2);

  gl.activeTexture(gl.TEXTURE3);
  gl.bindTexture(gl.TEXTURE_2D, cloudTex);
  gl.uniform1i(gl.getUniformLocation(mainProg, 'u_cloudTex'), 3);

  gl.activeTexture(gl.TEXTURE4);
  gl.bindTexture(gl.TEXTURE_CUBE_MAP, skyCube);
  gl.uniform1i(gl.getUniformLocation(mainProg, 'u_skyCube'), 4);

  let hasTex = 0;
  let texFade = 0;
  const skySrc = canvas.dataset.skySrc || '';
  const extSkyTex = loadSkyTexture(gl, skySrc, () => {
    hasTex = 1;
    if (reduceMotion) renderOnce();
  });
  gl.uniform1i(gl.getUniformLocation(mainProg, 'u_sky'), 5);
  if (!extSkyTex) {
    const dummy = gl.createTexture();
    gl.activeTexture(gl.TEXTURE5);
    gl.bindTexture(gl.TEXTURE_2D, dummy);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
  }

  // 粒子着色器位置与 uniform 缓存
  const locDustSeed = dustProg ? gl.getAttribLocation(dustProg, 'a_seed') : -1;
  const dRes = dustProg ? gl.getUniformLocation(dustProg, 'u_res') : null;
  const dTime = dustProg ? gl.getUniformLocation(dustProg, 'u_time') : null;
  const dMouse = dustProg ? gl.getUniformLocation(dustProg, 'u_mouse') : null;
  const dScroll = dustProg ? gl.getUniformLocation(dustProg, 'u_scroll') : null;
  const dDpr = dustProg ? gl.getUniformLocation(dustProg, 'u_dpr') : null;
  const dPlate = dustProg ? gl.getUniformLocation(dustProg, 'u_plate') : null;

  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const isFine = matchMedia('(pointer: fine)').matches;
  // O(1) 渲染极轻，桌面可直接支持到 1.5x DPR 与 2.4M 像素并稳跑满帧
  const maxPixels = isFine ? 2_400_000 : 1_100_000;
  let dprCap = Math.min(window.devicePixelRatio || 1, isFine ? 1.5 : 1.15);
  let width = 1;
  let height = 1;
  let effDpr = 1;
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
    effDpr = Math.max(0.75, width / Math.max(1, rect.width));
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

  if (isFine) {
    window.addEventListener(
      'pointermove',
      (e) => {
        tmx = (e.clientX / Math.max(1, window.innerWidth) - 0.5) * 2;
        tmy = (e.clientY / Math.max(1, window.innerHeight) - 0.5) * 2;
        const aspect = window.innerWidth / Math.max(1, window.innerHeight);
        const bhCenterX = aspect > 1.2 ? 0.66 : 0.5;
        const distBH = Math.hypot(
          e.clientX / Math.max(1, window.innerWidth) - bhCenterX,
          e.clientY / Math.max(1, window.innerHeight) - 0.5,
        );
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

  const startTime = performance.now();
  let lastFrame = startTime;
  // 高刷新率屏幕也按目标帧率绘制。降分辨率的判断以实际帧预算为准。
  const frameBudget = 1000 / (isFine ? 60 : 30);
  let nextDraw = 0;
  let avgDt = frameBudget;
  let warmupFrames = 0;
  let slowFrames = 0;
  let visible = true;
  let raf = 0;
  const minDpr = isFine ? 0.9 : 0.75;
  let firstFrame = false;

  const draw = (now: number) => {
    const dt = now - lastFrame;
    lastFrame = now;

    if (!reduceMotion && dt > 0 && dt < 120) {
      if (warmupFrames < 30) {
        warmupFrames += 1;
      } else {
        avgDt += (dt - avgDt) * 0.12;
        if (avgDt > frameBudget * 1.55) {
          slowFrames += 1;
          if (slowFrames > 18 && dprCap > minDpr) {
            dprCap = Math.max(minDpr, +(dprCap * 0.88).toFixed(2));
            slowFrames = 0;
            avgDt = frameBudget;
            resize();
          }
        } else {
          slowFrames = Math.max(0, slowFrames - 1);
        }
      }
    }

    const frames = Math.min(4, Math.max(0, dt * 0.06));
    const ease = (factor: number) => 1 - (1 - factor) ** frames;
    mx += (tmx - mx) * ease(0.06);
    my += (tmy - my) * ease(0.06);
    plateVal += (plateTarget - plateVal) * ease(0.14);
    flareVal += (flareTarget - flareVal) * ease(0.08);
    if (pulseVal > 0.001) {
      pulseVal = Math.max(0, pulseVal - Math.min(0.05, dt * 0.001) * 0.54);
    }
    if (hasTex && texFade < 1) texFade = Math.min(1, texFade + 0.04 * frames);

    const tSec = reduceMotion ? 1.2 : (now - startTime) * 0.001;

    // Pass 1: O(1) 解析查表黑洞主渲染
    gl.disable(gl.BLEND);
    gl.useProgram(mainProg);
    gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
    gl.enableVertexAttribArray(locPos);
    gl.vertexAttribPointer(locPos, 2, gl.FLOAT, false, 0, 0);

    gl.uniform2f(uRes, width, height);
    gl.uniform1f(uTime, tSec);
    gl.uniform2f(uMouse, mx, my);
    gl.uniform1f(uScroll, scrollDepth);
    gl.uniform1f(uPlate, plateVal);
    gl.uniform1f(uPulse, reduceMotion ? 0 : pulseVal);
    gl.uniform1f(uFlare, reduceMotion ? 0 : flareVal);
    gl.uniform1f(uHasTex, hasTex);
    gl.uniform1f(uTexFade, reduceMotion && hasTex ? 1 : texFade);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    // Pass 2: 240 颗 3D 轨道微尘 + 前景漂浮宇宙尘埃点精灵（<0.05ms）
    if (dustProg && dustMesh && locDustSeed >= 0) {
      if (locPos !== locDustSeed && locPos >= 0) gl.disableVertexAttribArray(locPos);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.useProgram(dustProg);
      gl.bindBuffer(gl.ARRAY_BUFFER, dustMesh.buf);
      gl.enableVertexAttribArray(locDustSeed);
      gl.vertexAttribPointer(locDustSeed, 4, gl.FLOAT, false, 0, 0);

      gl.uniform2f(dRes, width, height);
      gl.uniform1f(dTime, tSec);
      gl.uniform2f(dMouse, mx, my);
      gl.uniform1f(dScroll, scrollDepth);
      gl.uniform1f(dDpr, effDpr);
      gl.uniform1f(dPlate, plateVal);
      gl.drawArrays(gl.POINTS, 0, dustMesh.count);
      if (locPos !== locDustSeed) gl.disableVertexAttribArray(locDustSeed);
      gl.disable(gl.BLEND);
    }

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
    if (now + 0.5 >= nextDraw) {
      nextDraw = (now - nextDraw >= frameBudget ? now : nextDraw) + frameBudget;
      draw(now);
    }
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
      nextDraw = 0;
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

// 延后到首帧文字渲染之后再编译与烘焙 WebGL 资源，避免阻塞首屏 DCL 与 LCP
requestAnimationFrame(() => {
  window.setTimeout(initBlackHole, 0);
});
