import { Router, Request, Response } from "express";
import type { Router as ExpressRouter } from "express";

const router: ExpressRouter = Router();

// ─── Coordinate transforms (WGS-84 <-> GCJ-02) ────────────────────────────────
const PI = Math.PI;
const A = 6378245.0;
const EE = 0.00669342162296594323;

function outOfChina(lng: number, lat: number): boolean {
  return lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271;
}

function transformLat(x: number, y: number): number {
  let r = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  r += ((20 * Math.sin(6 * x * PI) + 20 * Math.sin(2 * x * PI)) * 2) / 3;
  r += ((20 * Math.sin(y * PI) + 40 * Math.sin((y / 3) * PI)) * 2) / 3;
  r += ((160 * Math.sin((y / 12) * PI) + 320 * Math.sin((y * PI) / 30)) * 2) / 3;
  return r;
}

function transformLng(x: number, y: number): number {
  let r = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  r += ((20 * Math.sin(6 * x * PI) + 20 * Math.sin(2 * x * PI)) * 2) / 3;
  r += ((20 * Math.sin(x * PI) + 40 * Math.sin((x / 3) * PI)) * 2) / 3;
  r += ((150 * Math.sin((x / 12) * PI) + 300 * Math.sin((x / 30) * PI)) * 2) / 3;
  return r;
}

function wgs84ToGcj02(lng: number, lat: number): [number, number] {
  if (outOfChina(lng, lat)) return [lng, lat];
  let dLat = transformLat(lng - 105.0, lat - 35.0);
  let dLng = transformLng(lng - 105.0, lat - 35.0);
  const radLat = (lat / 180.0) * PI;
  let magic = Math.sin(radLat);
  magic = 1 - EE * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180.0) / (((A * (1 - EE)) / (magic * sqrtMagic)) * PI);
  dLng = (dLng * 180.0) / ((A / sqrtMagic) * Math.cos(radLat) * PI);
  return [lng + dLng, lat + dLat];
}

function gcj02ToWgs84(lng: number, lat: number): [number, number] {
  if (outOfChina(lng, lat)) return [lng, lat];
  let dLat = transformLat(lng - 105.0, lat - 35.0);
  let dLng = transformLng(lng - 105.0, lat - 35.0);
  const radLat = (lat / 180.0) * PI;
  let magic = Math.sin(radLat);
  magic = 1 - EE * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180.0) / (((A * (1 - EE)) / (magic * sqrtMagic)) * PI);
  dLng = (dLng * 180.0) / ((A / sqrtMagic) * Math.cos(radLat) * PI);
  return [lng * 2 - (lng + dLng), lat * 2 - (lat + dLat)];
}

function parsePolylineToWgs84(polyline?: string): Array<[number, number]> {
  if (!polyline || typeof polyline !== "string") return [];
  const coords: Array<[number, number]> = [];
  for (const pair of polyline.split(";")) {
    const [lngStr, latStr] = pair.split(",");
    const lng = parseFloat(lngStr);
    const lat = parseFloat(latStr);
    if (!Number.isNaN(lng) && !Number.isNaN(lat)) {
      coords.push(gcj02ToWgs84(lng, lat));
    }
  }
  return coords;
}

// Cache citycode lookups by coarse grid (~10km) to minimize Gaode regeo calls
const cityCodeCache = new Map<string, string>();

async function resolveCityCode(gcjLng: number, gcjLat: number, amapKey: string): Promise<string> {
  const key = `${gcjLng.toFixed(1)},${gcjLat.toFixed(1)}`;
  const cached = cityCodeCache.get(key);
  if (cached) return cached;

  try {
    const url = `https://restapi.amap.com/v3/geocode/regeo?location=${gcjLng.toFixed(6)},${gcjLat.toFixed(6)}&key=${amapKey}&output=JSON`;
    const resp = await fetch(url);
    const data = (await resp.json()) as any;
    const citycode =
      data?.regeocode?.addressComponent?.citycode ||
      data?.regeocode?.addressComponent?.adcode ||
      "";
    if (typeof citycode === "string" && citycode) {
      if (cityCodeCache.size > 300) {
        const first = cityCodeCache.keys().next().value;
        if (first) cityCodeCache.delete(first);
      }
      cityCodeCache.set(key, citycode);
      return citycode;
    }
  } catch (err) {
    console.warn("[Route] Gaode regeo error:", err);
  }
  return "";
}

// ─── POST /api/route/transit — Gaode integrated public transit routing ────────
router.post("/transit", async (req: Request, res: Response) => {
  try {
    const amapKey = process.env.AMAP_MAPS_API_KEY;
    if (!amapKey) {
      return res.status(503).json({
        success: false,
        message: "AMAP_MAPS_API_KEY is not configured on backend",
      });
    }

    const { origin, destination } = req.body as {
      origin?: { lng: number | string; lat: number | string };
      destination?: { lng: number | string; lat: number | string };
    };

    const oLng = parseFloat(String(origin?.lng));
    const oLat = parseFloat(String(origin?.lat));
    const dLng = parseFloat(String(destination?.lng));
    const dLat = parseFloat(String(destination?.lat));

    if ([oLng, oLat, dLng, dLat].some((n) => Number.isNaN(n))) {
      return res.status(400).json({ success: false, message: "Invalid origin or destination coordinates" });
    }

    if (outOfChina(oLng, oLat) || outOfChina(dLng, dLat)) {
      return res.json({
        success: false,
        overseas: true,
        message: "海外地区暂不支持高德实时公交路线，请参考行程文字换乘建议或跳转 Google Maps 查看实时班次",
      });
    }

    const [gcjOLng, gcjOLat] = wgs84ToGcj02(oLng, oLat);
    const [gcjDLng, gcjDLat] = wgs84ToGcj02(dLng, dLat);

    const [cityOrigin, cityDest] = await Promise.all([
      resolveCityCode(gcjOLng, gcjOLat, amapKey),
      resolveCityCode(gcjDLng, gcjDLat, amapKey),
    ]);

    const originStr = `${gcjOLng.toFixed(6)},${gcjOLat.toFixed(6)}`;
    const destStr = `${gcjDLng.toFixed(6)},${gcjDLat.toFixed(6)}`;
    const cityParam = cityOrigin ? `&city=${encodeURIComponent(cityOrigin)}` : "";
    const citydParam = cityDest ? `&cityd=${encodeURIComponent(cityDest)}` : cityOrigin ? `&cityd=${encodeURIComponent(cityOrigin)}` : "";

    const url = `https://restapi.amap.com/v3/direction/transit/integrated?origin=${originStr}&destination=${destStr}${cityParam}${citydParam}&strategy=0&extensions=all&key=${amapKey}&output=JSON`;

    const resp = await fetch(url);
    const data = (await resp.json()) as any;

    const transit = data?.route?.transits?.[0];
    if (data?.status !== "1" || !transit) {
      return res.json({
        success: false,
        message: "No public transit route found for this segment",
      });
    }

    const coordinates: Array<[number, number]> = [];
    const routeSegments: Array<{
      type: "walk" | "subway" | "bus" | "railway";
      line?: string;
      from?: string;
      to?: string;
      stops?: number;
      fromLocation?: [number, number];
      toLocation?: [number, number];
      coordinates: Array<[number, number]>;
    }> = [];
    const steps: Array<{
      type: "walk" | "subway" | "bus" | "railway";
      line?: string;
      from?: string;
      to?: string;
      stops?: number;
      distance?: number;
      duration?: number;
      fromLocation?: [number, number];
      toLocation?: [number, number];
      text: string;
    }> = [];
    const lineNames: string[] = [];

    const parsePointToWgs84 = (loc?: string): [number, number] | undefined => {
      if (!loc || typeof loc !== "string") return undefined;
      const [lngStr, latStr] = loc.split(",");
      const lng = parseFloat(lngStr);
      const lat = parseFloat(latStr);
      if (Number.isNaN(lng) || Number.isNaN(lat)) return undefined;
      return gcj02ToWgs84(lng, lat);
    };

    const segments = Array.isArray(transit.segments) ? transit.segments : [];
    for (const seg of segments) {
      // Walking part
      if (seg?.walking?.steps && Array.isArray(seg.walking.steps)) {
        const walkDist = parseInt(seg.walking.distance || "0", 10);
        const walkDur = parseInt(seg.walking.duration || "0", 10);
        const walkCoords: Array<[number, number]> = [];
        for (const ws of seg.walking.steps) {
          walkCoords.push(...parsePolylineToWgs84(ws.polyline));
        }
        coordinates.push(...walkCoords);
        if (walkCoords.length >= 2) {
          routeSegments.push({
            type: "walk",
            fromLocation: walkCoords[0],
            toLocation: walkCoords[walkCoords.length - 1],
            coordinates: walkCoords,
          });
        }
        if (walkDist > 20) {
          steps.push({
            type: "walk",
            distance: walkDist,
            duration: walkDur,
            fromLocation: walkCoords[0],
            toLocation: walkCoords[walkCoords.length - 1],
            text: `步行 ${walkDist} 米`,
          });
        }
      }

      // Bus / Subway part
      if (seg?.bus?.buslines && Array.isArray(seg.bus.buslines) && seg.bus.buslines.length > 0) {
        const line = seg.bus.buslines[0];
        const lineCoords = parsePolylineToWgs84(line.polyline);
        coordinates.push(...lineCoords);

        const rawName: string = line.name || "公交";
        const shortName = rawName.split("(")[0].trim();
        const isSubway =
          (line.type && String(line.type).includes("地铁")) ||
          shortName.includes("地铁") ||
          shortName.includes("轨道");
        const fromStop = line.departure_stop?.name || "";
        const toStop = line.arrival_stop?.name || "";
        const fromLocation = parsePointToWgs84(line.departure_stop?.location) || lineCoords[0];
        const toLocation = parsePointToWgs84(line.arrival_stop?.location) || lineCoords[lineCoords.length - 1];
        const viaCount = Array.isArray(line.via_stops)
          ? line.via_stops.length + 1
          : parseInt(line.via_num || "0", 10) + 1;

        const segType = isSubway ? "subway" : "bus";
        if (lineCoords.length >= 2) {
          routeSegments.push({
            type: segType,
            line: shortName,
            from: fromStop,
            to: toStop,
            stops: viaCount > 0 ? viaCount : undefined,
            fromLocation,
            toLocation,
            coordinates: lineCoords,
          });
        }

        lineNames.push(shortName);
        steps.push({
          type: segType,
          line: shortName,
          from: fromStop,
          to: toStop,
          stops: viaCount > 0 ? viaCount : undefined,
          distance: parseInt(line.distance || "0", 10),
          duration: parseInt(line.duration || "0", 10),
          fromLocation,
          toLocation,
          text: `${shortName}：${fromStop} → ${toStop}${viaCount > 0 ? `（${viaCount}站）` : ""}`,
        });
      }

      // Railway part (intercity train)
      if (seg?.railway?.name) {
        const rail = seg.railway;
        const fromLocation = parsePointToWgs84(rail.departure_stop?.location);
        const toLocation = parsePointToWgs84(rail.arrival_stop?.location);
        lineNames.push(rail.name);
        if (fromLocation && toLocation) {
          routeSegments.push({
            type: "railway",
            line: rail.name,
            from: rail.departure_stop?.name || "",
            to: rail.arrival_stop?.name || "",
            fromLocation,
            toLocation,
            coordinates: [fromLocation, toLocation],
          });
        }
        steps.push({
          type: "railway",
          line: rail.name,
          from: rail.departure_stop?.name || "",
          to: rail.arrival_stop?.name || "",
          fromLocation,
          toLocation,
          text: `铁路 ${rail.name}：${rail.departure_stop?.name || ""} → ${rail.arrival_stop?.name || ""}`,
        });
      }
    }

    // Fallback straight line if Gaode didn't return polylines
    if (coordinates.length < 2) {
      coordinates.push([oLng, oLat], [dLng, dLat]);
    }

    const duration = parseInt(transit.duration || "0", 10);
    const distance = parseInt(transit.distance || data.route.distance || "0", 10);
    const walkingDistance = parseInt(transit.walking_distance || "0", 10);
    const costNum = parseFloat(String(transit.cost || "0"));
    const cost = !Number.isNaN(costNum) && costNum > 0 ? costNum : null;

    const summary =
      lineNames.length > 0
        ? lineNames.join(" → ")
        : walkingDistance > 0
        ? `步行 ${walkingDistance} 米`
        : "公共交通";

    res.json({
      success: true,
      data: {
        duration,
        distance,
        walkingDistance,
        cost,
        summary,
        steps,
        segments: routeSegments,
        geometry: {
          type: "LineString",
          coordinates,
        },
      },
    });
  } catch (error) {
    console.error("[Route] Transit routing error:", error);
    res.status(500).json({ success: false, message: "Transit routing failed" });
  }
});

export default router;
