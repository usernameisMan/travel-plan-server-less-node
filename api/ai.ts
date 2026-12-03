import express, { Router, Request, Response } from "express";
import { ChatOpenAI } from "@langchain/openai";
import {
  HumanMessage,
  AIMessage,
  SystemMessage,
  ToolMessage,
  BaseMessage,
} from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { z } from "zod/v3";

const router: Router = express.Router();

// ─── SSE helper ───────────────────────────────────────────────────────────────
type SSEEmitter = (data: object) => void;

// ─── In-memory geocode cache (reduces API QPS hits & latency) ─────────────────
const geocodeCache = new Map<string, { lng: number; lat: number; formattedAddress?: string }>();
const MAX_GEOCODE_CACHE = 500;

function setGeocodeCache(
  key: string,
  val: { lng: number; lat: number; formattedAddress?: string }
) {
  if (geocodeCache.size >= MAX_GEOCODE_CACHE) {
    const firstKey = geocodeCache.keys().next().value;
    if (firstKey !== undefined) geocodeCache.delete(firstKey);
  }
  geocodeCache.set(key, val);
}

// Simple rate-limiter for Nominatim (1 req / 1.1s per OSM usage policy)
let lastNominatimCallMs = 0;
async function waitForNominatimSlot(signal?: AbortSignal): Promise<void> {
  const now = Date.now();
  const waitMs = Math.max(0, lastNominatimCallMs + 1100 - now);
  lastNominatimCallMs = now + waitMs;
  if (waitMs <= 0) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, waitMs);
    if (signal) {
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      if (signal.aborted) {
        clearTimeout(timer);
        resolve();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }
  });
}

// Node 18/20/22 compatible combined timeout + external AbortSignal helper
function createRequestSignal(externalSignal?: AbortSignal, timeoutMs = 8000): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onExternalAbort = () => controller.abort();

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    },
  };
}

// ─── Gaode REST geocoding (China Mainland / HK / Macau) ───────────────────────
async function gaodeGeocode(
  address: string,
  amapKey: string,
  city?: string,
  signal?: AbortSignal
): Promise<{ lng: number; lat: number; formattedAddress?: string } | null> {
  const cacheKey = `cn::${city || ""}::${address.trim()}`;
  const cached = geocodeCache.get(cacheKey);
  if (cached) return cached;

  const { signal: reqSignal, cleanup } = createRequestSignal(signal, 8000);
  try {
    const cityParam = city ? `&city=${encodeURIComponent(city)}` : "";
    const url = `https://restapi.amap.com/v3/geocode/geo?address=${encodeURIComponent(
      address
    )}${cityParam}&key=${amapKey}&output=JSON`;
    const resp = await fetch(url, { signal: reqSignal });
    const data = (await resp.json()) as any;
    if (data.status === "1" && data.geocodes?.length > 0) {
      const first = data.geocodes[0];
      const [lngStr, latStr] = (first.location as string).split(",");
      const lng = parseFloat(lngStr);
      const lat = parseFloat(latStr);
      if (!Number.isNaN(lng) && !Number.isNaN(lat)) {
        const coords = {
          lng,
          lat,
          formattedAddress:
            typeof first.formatted_address === "string"
              ? first.formatted_address
              : undefined,
        };
        setGeocodeCache(cacheKey, coords);
        return coords;
      }
    }
  } catch (err) {
    console.error("[AI] Gaode geocode error:", err);
  } finally {
    cleanup();
  }
  return null;
}

// ─── Overseas geocoding (Photon primary + OSM Nominatim fallback, WGS-84) ─────
async function photonGeocode(
  query: string,
  signal?: AbortSignal
): Promise<{ lng: number; lat: number; formattedAddress?: string } | null> {
  const { signal: reqSignal, cleanup } = createRequestSignal(signal, 8000);
  try {
    const url = `https://photon.komoot.io/api/?q=${encodeURIComponent(query)}&limit=3`;
    const resp = await fetch(url, {
      signal: reqSignal,
      headers: {
        "User-Agent": "PlanPinGo/1.0 (https://planpingo.site)",
        Accept: "application/json",
      },
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as any;
    const feat = data?.features?.[0];
    const coords = feat?.geometry?.coordinates;
    if (Array.isArray(coords) && coords.length >= 2) {
      const lng = Number(coords[0]);
      const lat = Number(coords[1]);
      if (!Number.isNaN(lng) && !Number.isNaN(lat)) {
        const p = feat.properties || {};
        const label = [p.name, p.city || p.county, p.state, p.country]
          .filter(Boolean)
          .join(", ");
        return { lng, lat, formattedAddress: label || undefined };
      }
    }
  } catch (err) {
    console.error("[AI] Photon geocode error:", err);
  } finally {
    cleanup();
  }
  return null;
}

async function nominatimGeocode(
  query: string,
  signal?: AbortSignal
): Promise<{ lng: number; lat: number; formattedAddress?: string } | null> {
  await waitForNominatimSlot(signal);
  if (signal?.aborted) return null;
  const { signal: reqSignal, cleanup } = createRequestSignal(signal, 8000);
  try {
    const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(
      query
    )}&format=json&limit=3&accept-language=en,zh-CN`;
    const resp = await fetch(url, {
      signal: reqSignal,
      headers: {
        "User-Agent": "PlanPinGo/1.0 (https://planpingo.site)",
        Accept: "application/json",
      },
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as any[];
    const first = Array.isArray(data) ? data[0] : null;
    if (first && first.lon && first.lat) {
      const lng = parseFloat(first.lon);
      const lat = parseFloat(first.lat);
      if (!Number.isNaN(lng) && !Number.isNaN(lat)) {
        return {
          lng,
          lat,
          formattedAddress:
            typeof first.display_name === "string" ? first.display_name : undefined,
        };
      }
    }
  } catch (err) {
    console.error("[AI] Nominatim geocode error:", err);
  } finally {
    cleanup();
  }
  return null;
}

async function overseasGeocode(
  address: string,
  city?: string,
  country?: string,
  signal?: AbortSignal
): Promise<{ lng: number; lat: number; formattedAddress?: string } | null> {
  const cleanAddr = address.trim();
  const cacheKey = `os::${(country || "").trim().toLowerCase()}::${(city || "")
    .trim()
    .toLowerCase()}::${cleanAddr.toLowerCase()}`;
  const cached = geocodeCache.get(cacheKey);
  if (cached) return cached;

  const lowerAddr = cleanAddr.toLowerCase();
  const parts = [cleanAddr];
  if (city && !lowerAddr.includes(city.trim().toLowerCase())) {
    parts.push(city.trim());
  }
  if (country && !lowerAddr.includes(country.trim().toLowerCase())) {
    parts.push(country.trim());
  }
  const fullQuery = parts.join(", ");

  // 1. Try Photon with full query, then Nominatim with full query
  let result = await photonGeocode(fullQuery, signal);
  if (!result && !signal?.aborted) {
    result = await nominatimGeocode(fullQuery, signal);
  }
  // 2. Fallback: retry with bare address if city/country over-constrained the query
  if (!result && fullQuery !== cleanAddr && !signal?.aborted) {
    result = await photonGeocode(cleanAddr, signal);
    if (!result && !signal?.aborted) {
      result = await nominatimGeocode(cleanAddr, signal);
    }
  }

  if (result) {
    setGeocodeCache(cacheKey, result);
  }
  return result;
}

function isChinaCountry(country?: string): boolean {
  if (!country) return false;
  const c = country.trim().toLowerCase();
  return [
    "china",
    "cn",
    "prc",
    "中国",
    "中国大陆",
    "香港",
    "hong kong",
    "hk",
    "澳门",
    "macau",
    "macao",
    "mo",
    "台湾",
    "taiwan",
    "tw",
  ].includes(c);
}

function looksOverseas(address: string, city?: string, country?: string): boolean {
  if (country && !isChinaCountry(country)) return true;
  const combined = `${address} ${city || ""} ${country || ""}`.trim();
  // Common Chinese overseas destination keywords (safety net if LLM forgets region="overseas")
  if (
    /(美国|加州|加利福尼亚|洛杉矶|纽约|旧金山|拉斯维加斯|西雅图|芝加哥|波士顿|迈阿密|夏威夷|圣莫尼卡|赫莫萨|日本|东京|大阪|京都|北海道|冲绳|福冈|名古屋|韩国|首尔|釜山|济州|泰国|曼谷|清迈|普吉|新加坡|马来西亚|吉隆坡|越南|印尼|巴厘岛|英国|伦敦|法国|巴黎|德国|柏林|慕尼黑|意大利|罗马|米兰|威尼斯|佛罗伦萨|西班牙|巴塞罗那|马德里|瑞士|苏黎世|澳大利亚|悉尼|墨尔本|新西兰|奥克兰|加拿大|温哥华|多伦多|迪拜|土耳其|伊斯坦布尔|埃及|冰岛|挪威|瑞典|荷兰|阿姆斯特丹|葡萄牙|希腊|圣托里尼)/.test(
      combined
    )
  ) {
    return true;
  }
  // If no CJK characters at all and contains Latin letters, treat as overseas
  const hasCjk = /[\u4e00-\u9fff]/.test(combined);
  const hasLatin = /[a-zA-Z]{3,}/.test(combined);
  if (!hasCjk && hasLatin) return true;
  return false;
}

// ─── Overseas route planning (OSRM public router + Haversine fallback) ────────
function haversineKm(lng1: number, lat1: number, lng2: number, lat2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

async function osrmDirection(
  origin: string,
  destination: string,
  mode: TransportMode,
  signal?: AbortSignal
): Promise<{
  distance: string;
  duration: string;
  isOverseasTransit?: boolean;
  hint?: string;
} | null> {
  const [oLng, oLat] = origin.split(",").map(Number);
  const [dLng, dLat] = destination.split(",").map(Number);
  if ([oLng, oLat, dLng, dLat].some((n) => Number.isNaN(n))) return null;

  const profile =
    mode === "walking" ? "foot" : mode === "bicycling" ? "bike" : "driving";
  const { signal: reqSignal, cleanup } = createRequestSignal(signal, 8000);
  let distMeters = 0;
  let durationSec = 0;

  try {
    const url = `https://router.project-osrm.org/route/v1/${profile}/${oLng},${oLat};${dLng},${dLat}?overview=false`;
    const resp = await fetch(url, {
      signal: reqSignal,
      headers: { "User-Agent": "PlanPinGo/1.0 (https://planpingo.site)" },
    });
    if (resp.ok) {
      const data = (await resp.json()) as any;
      const route = data?.routes?.[0];
      if (data.code === "Ok" && route) {
        distMeters = Number(route.distance || 0);
        durationSec = Number(route.duration || 0);
      }
    }
  } catch (err) {
    console.error("[AI] OSRM direction error:", err);
  } finally {
    cleanup();
  }

  // Fallback to Haversine × 1.25 road factor if OSRM couldn't route (e.g. ferry/timeout)
  if (!distMeters) {
    const straightKm = haversineKm(oLng, oLat, dLng, dLat);
    const estKm = Math.max(0.2, straightKm * 1.25);
    distMeters = estKm * 1000;
    const speedKmh =
      mode === "walking" ? 4.5 : mode === "bicycling" ? 15 : mode === "transit" ? 24 : 50;
    durationSec = (estKm / speedKmh) * 3600;
  }

  const km = (distMeters / 1000).toFixed(1);

  if (mode === "transit") {
    const distKm = distMeters / 1000;
    // Estimate realistic urban transit time (walk if <1.2km, otherwise ~22km/h + 8min transfer/wait)
    const transitMin =
      distKm < 1.2
        ? Math.max(5, Math.ceil((distKm / 4.5) * 60))
        : Math.max(12, Math.ceil((distKm / 22) * 60) + 8);
    return {
      distance: `${km}公里`,
      duration: `公交参考约${transitMin}分钟`,
      isOverseasTransit: true,
      hint: "海外公共交通暂无实时换乘API。请结合当地常见地铁/公交/轻轨线路，在 travelTime 或地点描述中用文字写出推荐乘车方案，并提示出发前以 Google Maps 实时班次为准。",
    };
  }

  const min = Math.max(1, Math.ceil(durationSec / 60));
  return { distance: `${km}公里`, duration: `约${min}分钟` };
}

// ─── Gaode REST route planning ─────────────────────────────────────────────────
type TransportMode = "driving" | "walking" | "bicycling" | "transit";

async function gaodeDirection(
  origin: string,       // "lng,lat"
  destination: string,  // "lng,lat"
  mode: TransportMode,
  amapKey: string,
  city?: string,
  signal?: AbortSignal
): Promise<{ distance: string; duration: string } | null> {
  const { signal: reqSignal, cleanup } = createRequestSignal(signal, 8000);
  try {
    let url: string;
    if (mode === "driving") {
      url = `https://restapi.amap.com/v3/direction/driving?origin=${encodeURIComponent(origin)}&destination=${encodeURIComponent(destination)}&key=${amapKey}&output=JSON`;
    } else if (mode === "walking") {
      url = `https://restapi.amap.com/v3/direction/walking?origin=${encodeURIComponent(origin)}&destination=${encodeURIComponent(destination)}&key=${amapKey}&output=JSON`;
    } else if (mode === "bicycling") {
      // v4 API — different response structure
      url = `https://restapi.amap.com/v4/direction/bicycling?origin=${encodeURIComponent(origin)}&destination=${encodeURIComponent(destination)}&key=${amapKey}`;
    } else {
      // transit — city parameter required
      const cityParam = city ? `&city=${encodeURIComponent(city)}&cityd=${encodeURIComponent(city)}` : "";
      url = `https://restapi.amap.com/v3/direction/transit/integrated?origin=${encodeURIComponent(origin)}&destination=${encodeURIComponent(destination)}&key=${amapKey}${cityParam}&output=JSON`;
    }

    const resp = await fetch(url, { signal: reqSignal });
    const data = (await resp.json()) as any;

    if (mode === "bicycling") {
      const path = data?.data?.paths?.[0];
      if (data.errcode === 0 && path) {
        const km = (path.distance / 1000).toFixed(1);
        const min = Math.ceil(path.duration / 60);
        return { distance: `${km}公里`, duration: `约${min}分钟` };
      }
    } else if (mode === "transit") {
      const transit = data?.route?.transits?.[0];
      if (data.status === "1" && transit) {
        const distMeters = parseInt(transit.distance || data.route.distance || "0", 10);
        const km = (distMeters / 1000).toFixed(1);
        const min = Math.ceil(parseInt(transit.duration || "0", 10) / 60);
        return { distance: `${km}公里`, duration: `约${min}分钟` };
      }
    } else {
      const path = data?.route?.paths?.[0];
      if (data.status === "1" && path) {
        const km = (parseInt(path.distance || "0", 10) / 1000).toFixed(1);
        const min = Math.ceil(parseInt(path.duration || "0", 10) / 60);
        return { distance: `${km}公里`, duration: `约${min}分钟` };
      }
    }
  } catch (err) {
    console.error("[AI] Gaode direction error:", err);
  } finally {
    cleanup();
  }
  return null;
}

// ─── Route submission schema ───────────────────────────────────────────────────
const placeSchema = z.object({
  name: z.string().describe("地点名称（国内用中文标准名，海外可中英文结合如 '赫莫萨海滩 Hermosa Beach'）"),
  type: z
    .enum(["scenic", "restaurant", "hotel", "shopping", "transport", "nature"])
    .describe("地点类型"),
  description: z.string().describe("地点简介与游玩建议；海外公共交通行程可在此补充具体地铁/公交线路文字攻略"),
  lng: z.number().describe("经度（来自 geocode_place）"),
  lat: z.number().describe("纬度（来自 geocode_place）"),
  travelTime: z
    .string()
    .optional()
    .describe("从上一个地点的预计行程，如'驾车约25分钟（15.3公里）'或海外公交文字建议如'乘 Metro E Line 至 Santa Monica 站，约40分钟（12.4公里），实时班次以 Google Maps 为准'；第一个地点不填"),
});

const routeSchema = z.object({
  days: z.array(
    z.object({
      dayText: z.string().describe("日期标题，如'第1天 - 故宫天安门'"),
      description: z.string().describe("当天主题或概要"),
      places: z.array(placeSchema).describe("当天按顺序游览的地点列表"),
    })
  ),
});

// ─── System prompt ─────────────────────────────────────────────────────────────
const SYSTEM_PROMPT = `你是 PlanPinGo 的专业旅行规划助手，支持**中国国内及全球海外目的地**的详细、实用出行行程规划。

【最重要规则 — 工具必须真正调用】
geocode_place、plan_direction、submit_travel_route 都是必须通过「函数调用（tool call）」机制真正触发的工具，绝对不能只用文字描述。
- 严禁说「正在获取坐标」「现在提交路线」之类的话却不发出对应的工具调用。
- 没有调用 geocode_place 拿到真实坐标，就不能凭空编造经纬度。
- 行程规划完成时，必须真正调用 submit_travel_route 把结构化路线提交给系统，否则前端无法在地图上展示——只说「已提交」是无效的，地图上不会出现任何东西。

【第一步 — 确认交通方式】
如果用户没有明确说明交通方式，必须先停下来询问，不得直接开始规划：

> 请问您打算使用哪种交通方式出行？
> 🚗 驾车 / 🚶 步行 / 🚌 公共交通 / 🚲 骑行

等用户确认交通方式后，再进行后续步骤。

【第二步 — 规划地点列表（不调用任何工具）】
在脑海中确定每天的完整地点列表（每天 3～5 个为宜）。

【第三步 — 批量地理编码（一次响应中并行调用所有 geocode_place）】
对所有地点同时调用 geocode_place，严禁逐个调用。
- **中国大陆及港澳台地点**：region 填 "china"，address 使用完整中文名称（如 "故宫博物院"、"成都大熊猫繁育研究基地"），city 填中文城市名（如 "北京"、"成都"）。
- **海外地点（美国、日本、欧洲、东南亚等）**：region 填 "overseas"，**address 必须优先使用英文或当地官方名称**（如 "Santa Monica Pier"、"Hermosa Beach"、"The Lighthouse Cafe, Hermosa Beach"、"Senso-ji Temple"），同时填写英文 city（如 "Los Angeles"、"Tokyo"）和 country（如 "USA"、"Japan"），这样全球地理编码最精准。
- 收到返回结果后，请核对 formattedAddress 是否位于目标国家/城市；若明显偏离，请换更精确的英文官方名称重试，切勿把错误国家的坐标提交进路线。

【第四步 — 批量路径规划（一次响应中并行调用所有 plan_direction）】
对每天每两个相邻地点之间，同时调用 plan_direction 获取距离和时长。
- origin 和 destination 填写 geocode_place 返回的坐标，格式为 "经度,纬度"
- mode 使用用户确认的交通方式
- 国内公共交通需填写 city 参数（如 "北京"、"成都"）
- **海外公共交通（transit）特别说明**：系统会自动返回真实路网距离与公交参考时长；请你在 travelTime 或地点 description 中**用文字补充当地常见的地铁/公交/轻轨线路与换乘建议**（例如："乘 Metro E Line 至 Downtown Santa Monica 站，约40分钟（12.4公里），出发前以 Google Maps 实时班次为准"）。

【第五步 — 提交路线并总结】
调用 submit_travel_route，坐标只能使用 geocode_place 返回的值，
travelTime 字段填写 plan_direction 返回的时间和距离（海外公交可加上文字线路建议；第一个地点不填）。
提交后用温暖的 Markdown 格式为用户总结行程亮点（海外公交行程请提醒用户导航时可一键跳转 Google Maps / Apple Maps 查看实时班次）。

注意事项：
- 地点名称必须完整可搜索（国内："故宫博物院"不是"故宫"；海外："Santa Monica Pier"不是"码头"）
- 地理编码或路径规划失败时，尝试更标准的名称或附近地标重试，或跳过该地点
- 调整路线时，只对变更的地点重新调用相关工具
- 闲聊或提问时正常回答，不调用工具

【图片攻略处理】
如果用户上传了截图（如小红书攻略、旅游攻略图片），请：
1. 仔细阅读图片中的所有文字，提取地点名称、行程安排、时间建议
2. 按照正常规划流程（第一步到第五步）处理提取到的地点
3. 如图片文字不清晰或地点无法识别，告知用户并请求补充`;

// ─── GCJ-02 → WGS-84 coordinate conversion ────────────────────────────────────
function outOfChina(lng: number, lat: number): boolean {
  return lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271;
}
function transformLat(x: number, y: number): number {
  let r =
    -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  r += ((20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2) / 3;
  r += ((20 * Math.sin(y * Math.PI) + 40 * Math.sin((y / 3) * Math.PI)) * 2) / 3;
  r += ((160 * Math.sin((y / 12) * Math.PI) + 320 * Math.sin((y / 30) * Math.PI)) * 2) / 3;
  return r;
}
function transformLng(x: number, y: number): number {
  let r =
    300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  r += ((20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2) / 3;
  r += ((20 * Math.sin(x * Math.PI) + 40 * Math.sin((x / 3) * Math.PI)) * 2) / 3;
  r += ((150 * Math.sin((x / 12) * Math.PI) + 300 * Math.sin((x / 30) * Math.PI)) * 2) / 3;
  return r;
}
function gcj02ToWgs84(lng: number, lat: number): [number, number] {
  if (outOfChina(lng, lat)) return [lng, lat];
  const a = 6378245.0, ee = 0.00669342162296594323;
  let dLat = transformLat(lng - 105, lat - 35);
  let dLng = transformLng(lng - 105, lat - 35);
  const radLat = (lat / 180) * Math.PI;
  let magic = Math.sin(radLat);
  magic = 1 - ee * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180) / (((a * (1 - ee)) / (magic * sqrtMagic)) * Math.PI);
  dLng = (dLng * 180) / ((a / sqrtMagic) * Math.cos(radLat) * Math.PI);
  return [lng * 2 - (lng + dLng), lat * 2 - (lat + dLat)];
}

// ─── Concurrency helper (prevents tripping Amap 3 QPS limit) ──────────────────
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

// ─── Tool-calling agent loop with SSE streaming ────────────────────────────────
async function runAgentLoop(
  model: ChatOpenAI,
  messages: BaseMessage[],
  amapKey: string | undefined,
  emit: SSEEmitter,
  signal: AbortSignal
): Promise<void> {
  let capturedRoute: any = null;

  const geocodeTool = tool(
    async ({
      address,
      city,
      country,
      region,
    }: {
      address: string;
      city?: string;
      country?: string;
      region?: "china" | "overseas";
    }) => {
      const useOverseas =
        region === "overseas" ||
        (Boolean(country) && !isChinaCountry(country)) ||
        looksOverseas(address, city, country);

      if (useOverseas) {
        const result = await overseasGeocode(address, city, country, signal);
        if (!result) {
          return JSON.stringify({
            error: `无法在全球地图中解析海外地址: ${address}，请尝试使用更准确的英文官方名称或加上州/省名重试`,
          });
        }
        return JSON.stringify({
          lng: result.lng,
          lat: result.lat,
          coordSystem: "WGS-84",
          formattedAddress: result.formattedAddress,
          provider: "OSM/Photon",
        });
      }

      if (!amapKey) {
        // Fallback to global geocoder if Amap key is missing
        const fallback = await overseasGeocode(address, city, country, signal);
        if (!fallback) return JSON.stringify({ error: "AMAP_MAPS_API_KEY 未配置且备用解析失败" });
        return JSON.stringify({
          lng: fallback.lng,
          lat: fallback.lat,
          coordSystem: "WGS-84",
          formattedAddress: fallback.formattedAddress,
          provider: "OSM/Photon",
        });
      }

      const result = await gaodeGeocode(address, amapKey, city, signal);
      if (!result) return JSON.stringify({ error: `无法解析国内地址: ${address}` });
      return JSON.stringify({
        lng: result.lng,
        lat: result.lat,
        coordSystem: "GCJ-02",
        formattedAddress: result.formattedAddress,
        provider: "Gaode",
      });
    },
    {
      name: "geocode_place",
      description:
        "全球地理编码工具：中国国内自动调用高德地图（GCJ-02），海外目的地自动调用全球 OpenStreetMap/Photon（WGS-84）。提交路线前必须对每个地点调用此工具。",
      schema: z.object({
        address: z
          .string()
          .describe("地点完整名称（国内用中文标准名；海外优先用英文或当地官方名称如 'Santa Monica Pier'）"),
        city: z
          .string()
          .optional()
          .describe("所在城市名（国内如 '成都'、'北京'；海外如 'Los Angeles'、'Tokyo'）"),
        country: z
          .string()
          .optional()
          .describe("国家名（海外必填，如 'USA'、'Japan'、'France'；国内可填 'China' 或省略）"),
        region: z
          .enum(["china", "overseas"])
          .describe("必填！区域：中国大陆及港澳台填 'china'，美国/日本/欧洲等海外国家地区必须填 'overseas'"),
      }),
    }
  );

  const directionTool = tool(
    async ({
      origin,
      destination,
      mode,
      city,
    }: {
      origin: string;
      destination: string;
      mode: TransportMode;
      city?: string;
    }) => {
      const [oLng, oLat] = origin.split(",").map(Number);
      const [dLng, dLat] = destination.split(",").map(Number);
      const isOverseas =
        (!Number.isNaN(oLng) && !Number.isNaN(oLat) && outOfChina(oLng, oLat)) ||
        (!Number.isNaN(dLng) && !Number.isNaN(dLat) && outOfChina(dLng, dLat));

      if (isOverseas) {
        const result = await osrmDirection(origin, destination, mode, signal);
        if (!result) return JSON.stringify({ error: `海外路径规划失败: ${origin} → ${destination}` });
        return JSON.stringify(result);
      }

      if (!amapKey) return JSON.stringify({ error: "AMAP_MAPS_API_KEY 未配置" });
      const result = await gaodeDirection(origin, destination, mode, amapKey, city, signal);
      if (!result) return JSON.stringify({ error: `路径规划失败: ${origin} → ${destination}` });
      return JSON.stringify(result);
    },
    {
      name: "plan_direction",
      description:
        "全球路径规划工具：国内自动调用高德路径规划，海外自动调用 OSRM 路网计算距离和预计时长。origin/destination 使用 geocode_place 返回的坐标（格式：'经度,纬度'）。",
      schema: z.object({
        origin: z
          .string()
          .describe("出发地坐标，格式 '经度,纬度'（来自 geocode_place）"),
        destination: z
          .string()
          .describe("目的地坐标，格式 '经度,纬度'（来自 geocode_place）"),
        mode: z
          .enum(["driving", "walking", "bicycling", "transit"])
          .describe("交通方式：driving驾车 / walking步行 / bicycling骑行 / transit公交"),
        city: z
          .string()
          .optional()
          .describe("城市名，国内公共交通模式必填，如 '北京'、'成都'"),
      }),
    }
  );

  const submitRouteTool = tool(
    async (input: z.infer<typeof routeSchema>) => {
      capturedRoute = {
        ...input,
        days: input.days.map((day) => ({
          ...day,
          places: day.places.map((place) => {
            // outOfChina() inside gcj02ToWgs84 ensures overseas WGS-84 coords stay untouched
            const [wgsLng, wgsLat] = gcj02ToWgs84(place.lng, place.lat);
            return { ...place, lng: wgsLng, lat: wgsLat };
          }),
        })),
      };
      return "路线已保存。请用温暖友好的语气为用户总结行程亮点。";
    },
    {
      name: "submit_travel_route",
      description:
        "提交完整的结构化旅行计划。坐标必须来自 geocode_place，travelTime 填入 plan_direction 的结果（海外公交可补充文字线路建议）。",
      schema: routeSchema,
    }
  );

  const tools = [geocodeTool, directionTool, submitRouteTool];
  const modelWithTools = (model as any).bindTools(tools);
  const loopMessages = [...messages];
  const MAX_ITER = 20;

  // 模型偶尔会「用文字声称已查坐标/已提交路线」却不真正发出 tool call（DeepSeek 常见）。
  // 用这两个标志做兜底：已查过坐标但没真正提交时，强制拉回去调用 submit_travel_route。
  let hasGeocoded = false;
  let nudgeCount = 0;
  const MAX_NUDGES = 2;

  for (let i = 0; i < MAX_ITER; i++) {
    if (signal.aborted) return;

    // Tell the user the LLM is thinking
    emit({
      type: "stage",
      message: i === 0 ? "🧠 正在理解需求并规划行程…" : "🧠 正在分析工具返回结果…",
    });

    const response = await modelWithTools.invoke(loopMessages, { signal });
    loopMessages.push(response);

    const toolCalls: any[] = response.tool_calls ?? [];

    if (toolCalls.length === 0) {
      // 兜底：已经查过坐标却没真正提交路线 → 模型多半是「用文字声称已提交」却漏发了
      // submit_travel_route 的 tool call。强制拉回去，不要把这段无效文字展示给用户。
      if (!capturedRoute && hasGeocoded && nudgeCount < MAX_NUDGES) {
        nudgeCount += 1;
        emit({ type: "stage", message: "📋 整理并提交完整路线…" });
        loopMessages.push(
          new HumanMessage(
            "你还没有真正调用 submit_travel_route 工具，仅靠文字描述无效，地图上不会出现任何路线。" +
              "请立即通过函数调用（tool call）方式调用 submit_travel_route，坐标使用之前 geocode_place 返回的值。"
          )
        );
        continue;
      }

      // Direct text (chatting, asking for transport mode, or unexpected final)
      const text =
        typeof response.content === "string"
          ? response.content
          : JSON.stringify(response.content);
      emit({ type: "text", content: text });
      emit({ type: "route", routeSuggestion: capturedRoute });
      return;
    }

    // Announce the batch of tool calls upfront so the user sees intent immediately
    const geocodeCalls = toolCalls.filter((tc) => tc.name === "geocode_place");
    const directionCalls = toolCalls.filter((tc) => tc.name === "plan_direction");
    const submitCalls = toolCalls.filter((tc) => tc.name === "submit_travel_route");

    if (geocodeCalls.length > 0) {
      hasGeocoded = true;
      emit({ type: "stage", message: `📍 批量获取 ${geocodeCalls.length} 个地点坐标…` });
    }
    if (directionCalls.length > 0) {
      emit({ type: "stage", message: `🗺️ 计算 ${directionCalls.length} 段路线时间…` });
    }
    if (submitCalls.length > 0) {
      emit({ type: "stage", message: "📋 整理并提交完整路线…" });
    }

    // Execute tool calls with bounded concurrency (2) to respect external API QPS limits
    const toolResults = await mapWithConcurrency(toolCalls, 2, async (tc) => {
      if (signal.aborted) return { tc, result: "请求已取消", succeeded: false };
      if (tc.name === "geocode_place") {
        emit({ type: "progress", message: `📍 ${tc.args?.address ?? "..."}` });
      }

      const matched: any = tools.find((t: any) => t.name === tc.name);
      let result: string;
      let succeeded = false;
      if (matched) {
        try {
          const raw = await matched.invoke(tc.args);
          result = typeof raw === "string" ? raw : JSON.stringify(raw);
          succeeded = true;
        } catch (err: any) {
          result = `工具调用失败: ${err?.message ?? err}`;
        }
      } else {
        result = `未知工具: ${tc.name}`;
      }
      return { tc, result, succeeded };
    });

    if (signal.aborted) return;

    // Push ToolMessages in original order (LLM requires matched tool_call_id order)
    let routeSubmittedThisIter = false;
    for (const { tc, result, succeeded } of toolResults) {
      loopMessages.push(
        new ToolMessage({
          content: result,
          tool_call_id: tc.id ?? `call_${i}_${tc.name}`,
          name: tc.name,
        })
      );
      // Only finish the loop if submit_travel_route actually succeeded and captured a route
      if (tc.name === "submit_travel_route" && succeeded && capturedRoute !== null) {
        routeSubmittedThisIter = true;
      }
    }

    // Stream the final summary after route is submitted
    if (routeSubmittedThisIter) {
      emit({ type: "stage", message: "✍️ 正在生成行程总结…" });
      const stream = await model.stream(loopMessages, { signal });
      for await (const chunk of stream) {
        if (signal.aborted) return;
        const text = typeof chunk.content === "string" ? chunk.content : "";
        if (text) emit({ type: "text", content: text });
      }
      emit({ type: "route", routeSuggestion: capturedRoute });
      return;
    }
  }

  if (signal.aborted) return;

  // MAX_ITER fallback
  emit({ type: "stage", message: "✍️ 正在生成回复…" });
  const stream = await model.stream(loopMessages, { signal });
  for await (const chunk of stream) {
    if (signal.aborted) return;
    const text = typeof chunk.content === "string" ? chunk.content : "";
    if (text) emit({ type: "text", content: text });
  }
  emit({ type: "route", routeSuggestion: capturedRoute });
}

// ─── POST /api/ai/chat ─────────────────────────────────────────────────────────
router.post("/chat", async (req: Request, res: Response) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();

  const abortController = new AbortController();
  // Listen on `res` (NOT `req`): `req` fires 'close' once the request body is read,
  // whereas `res` fires 'close' only when the client disconnects before res.end().
  res.on("close", () => {
    if (!res.writableEnded) {
      abortController.abort();
    }
  });

  const emit: SSEEmitter = (data) => {
    if (!res.writableEnded && !abortController.signal.aborted) {
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    }
  };

  try {
    type MsgContentPart = { type: string; [key: string]: unknown };
    const { messages, currentItinerary } = req.body as {
      messages: Array<{ role: "user" | "assistant"; content: string | MsgContentPart[] }>;
      currentItinerary?: Array<{
        dayText?: string;
        description?: string;
        markers?: Array<{ title?: string; type?: string; description?: string }>;
      }>;
    };

    if (!Array.isArray(messages) || messages.length === 0) {
      emit({ type: "error", status: 400, message: "messages 数组不能为空" });
      res.end();
      return;
    }

    if (!process.env.OPENAI_API_KEY) {
      emit({ type: "error", status: 503, message: "后端未配置 OPENAI_API_KEY" });
      res.end();
      return;
    }

    const model = new ChatOpenAI({
      modelName: process.env.AI_MODEL || "gpt-4o-mini",
      openAIApiKey: process.env.OPENAI_API_KEY,
      temperature: 0.7,
      configuration: process.env.OPENAI_BASE_URL
        ? { baseURL: process.env.OPENAI_BASE_URL }
        : undefined,
    });

    // Build context-aware system prompt if the user already has a trip on the canvas
    let systemContent = SYSTEM_PROMPT;
    if (Array.isArray(currentItinerary) && currentItinerary.length > 0) {
      const hasAnyStops = currentItinerary.some((d) => Array.isArray(d.markers) && d.markers.length > 0);
      if (hasAnyStops) {
        const summary = currentItinerary
          .map((day, idx) => {
            const stops = (day.markers || [])
              .map((m, mi) => `  ${mi + 1}. ${m.title || "未命名地点"} (${m.type || "scenic"})${m.description ? ` - ${m.description}` : ""}`)
              .join("\n");
            return `第${idx + 1}天 ${day.dayText || ""}${day.description ? `（${day.description}）` : ""}:\n${stops || "  （暂无地点）"}`;
          })
          .join("\n");
        systemContent += `\n\n【用户当前画布上的已有行程参考】\n${summary}\n\n如果用户要求「修改/优化/替换/补充当前行程的某一天或某个景点」，请基于上述已有行程做局部调整（保留未修改的天和地点，并对需要更新或新增的地点调用 geocode_place 获取坐标后完整提交）。`;
      }
    }

    const langchainMessages: BaseMessage[] = [
      new SystemMessage(systemContent),
      ...messages.map((m) => {
        if (m.role === "user") {
          return new HumanMessage(
            typeof m.content === "string"
              ? m.content
              : Array.isArray(m.content)
              ? { content: m.content as any }
              : String(m.content ?? "")
          );
        }
        const text =
          typeof m.content === "string"
            ? m.content
            : Array.isArray(m.content)
            ? ((m.content.find((p) => p.type === "text") as any)?.text ?? "")
            : String(m.content ?? "");
        return new AIMessage(text);
      }),
    ];

    await runAgentLoop(
      model,
      langchainMessages,
      process.env.AMAP_MAPS_API_KEY,
      emit,
      abortController.signal
    );

    emit({ type: "done" });
  } catch (error: any) {
    if (abortController.signal.aborted) return;
    console.error("[AI] chat error:", error);
    emit({ type: "error", status: 500, message: "AI 服务暂时异常，请稍后重试" });
  } finally {
    if (!res.writableEnded) res.end();
  }
});

export default router;
