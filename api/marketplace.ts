import { Router, Request, Response, NextFunction } from "express";
import type { Router as ExpressRouter } from "express";
import { AppDataSource } from "../lib/data-source";
import { Packet } from "../lib/entities/Packet";
import { ItineraryDay } from "../lib/entities/ItineraryDay";
import { Marker } from "../lib/entities/Marker";
import { PacketFavorites } from "../lib/entities/PacketFavorites";
import { PacketPurchase } from "../lib/entities/PacketPurchase";
import { checkJwt, extractUser } from "./middleware/auth";
import { In } from "typeorm";
import { v4 as uuidV4 } from "uuid";

const publicRouter: ExpressRouter = Router();
const authRouter: ExpressRouter = Router();

function parseId(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function sortDays<T extends { sortOrder?: number | null; dayNumber?: string | null }>(days: T[]): T[] {
  return [...days].sort((a, b) => {
    const orderDiff = (a.sortOrder ?? 0) - (b.sortOrder ?? 0);
    if (orderDiff !== 0) return orderDiff;
    return (parseInt(a.dayNumber || "0", 10) || 0) - (parseInt(b.dayNumber || "0", 10) || 0);
  });
}

// Optional auth middleware for public detail route (attaches req.user if valid Bearer token is present)
const optionalAuth = (req: Request, res: Response, next: NextFunction) => {
  if (!req.headers.authorization?.startsWith("Bearer ")) {
    return next();
  }
  checkJwt(req, res, (err?: any) => {
    if (err) return next(); // Invalid/expired token still allowed for public browsing
    extractUser(req, res, () => next());
  });
};

// Helper to enrich a list of packets with stats, previewCoords, and favorite/purchase counts
async function enrichMarketplacePackets(packets: Packet[], currentUserId?: string) {
  if (packets.length === 0) return [];

  const packetIds = packets.map((p) => p.id.toString());
  const dayRepo = AppDataSource.getRepository(ItineraryDay);
  const markerRepo = AppDataSource.getRepository(Marker);
  const favRepo = AppDataSource.getRepository(PacketFavorites);
  const purchaseRepo = AppDataSource.getRepository(PacketPurchase);

  const [allDays, allFavorites, allPurchases] = await Promise.all([
    dayRepo.find({ where: { packetId: In(packetIds) } }),
    favRepo.find({ where: { packetId: In(packetIds) } }),
    purchaseRepo.find({ where: { itemId: In(packetIds), itemType: "packet" } }),
  ]);

  const dayIds = allDays.map((d) => d.id);
  const allMarkers =
    dayIds.length > 0
      ? await markerRepo.find({ where: { dayId: In(dayIds) }, order: { sortOrder: "ASC" } })
      : [];

  const daysByPacket = new Map<string, ItineraryDay[]>();
  allDays.forEach((d) => {
    const key = String(d.packetId);
    const arr = daysByPacket.get(key) || [];
    arr.push(d);
    daysByPacket.set(key, arr);
  });

  const markersByDay = new Map<string, Marker[]>();
  allMarkers.forEach((m) => {
    const key = String(m.dayId);
    const arr = markersByDay.get(key) || [];
    arr.push(m);
    markersByDay.set(key, arr);
  });

  const favCountByPacket = new Map<string, number>();
  const userFavSet = new Set<string>();
  allFavorites.forEach((f) => {
    const key = String(f.packetId);
    favCountByPacket.set(key, (favCountByPacket.get(key) || 0) + 1);
    if (currentUserId && f.userId === currentUserId) {
      userFavSet.add(key);
    }
  });

  const salesCountByPacket = new Map<string, number>();
  const userPurchasedSet = new Set<string>();
  allPurchases.forEach((p) => {
    if (p.revoked) return;
    const key = String(p.itemId);
    salesCountByPacket.set(key, (salesCountByPacket.get(key) || 0) + 1);
    if (currentUserId && p.userId === currentUserId) {
      userPurchasedSet.add(key);
    }
  });

  return packets.map((packet) => {
    const pid = String(packet.id);
    const sortedDays = sortDays(daysByPacket.get(pid) || []);
    const priceNum = parseFloat(packet.cost || "0") || 0;
    const isPaid = priceNum > 0;
    const isOwner = Boolean(currentUserId && packet.userId === currentUserId);
    const isUnlocked = isOwner || !isPaid || userPurchasedSet.has(pid);

    // Anti-leak protection: unpaid paid guides only expose the first 2 preview pins on marketplace cover
    const maxPreviewPins = isUnlocked ? 8 : 2;
    const previewCoords: Array<[number, number]> = [];
    let places = 0;

    for (const d of sortedDays) {
      const ms = markersByDay.get(String(d.id)) || [];
      places += ms.length;
      for (const m of ms) {
        if (previewCoords.length >= maxPreviewPins) continue;
        const lng = parseFloat(String(m.lng));
        const lat = parseFloat(String(m.lat));
        if (!Number.isNaN(lng) && !Number.isNaN(lat) && (lng !== 0 || lat !== 0)) {
          previewCoords.push([lng, lat]);
        }
      }
    }

    return {
      id: packet.id,
      name: packet.name,
      description: packet.description || "",
      coverImgUrl: packet.coverImgUrl || null,
      price: priceNum,
      isPaid,
      currencyCode: packet.currencyCode || "CNY",
      days: sortedDays.length,
      places,
      previewCoords,
      views: packet.shareViews || 0,
      favoritesCount: favCountByPacket.get(pid) || 0,
      salesCount: salesCountByPacket.get(pid) || 0,
      isFavorited: userFavSet.has(pid),
      isPurchased: isUnlocked,
      isOwner,
      createdAt: packet.createdAt,
      updatedAt: packet.updatedAt,
    };
  });
}

// ─── GET /api/marketplace — Public list of published travel guides ────────────
publicRouter.get("/", optionalAuth, async (req: Request, res: Response) => {
  try {
    const q = typeof req.query.q === "string" ? req.query.q.trim().toLowerCase() : "";
    const priceFilter = typeof req.query.price === "string" ? req.query.price : "all";
    const sort = typeof req.query.sort === "string" ? req.query.sort : "newest";

    const packetRepo = AppDataSource.getRepository(Packet);
    const packets = await packetRepo.find({
      where: { isPublic: true },
      order: { updatedAt: "DESC" },
    });

    let enriched = await enrichMarketplacePackets(packets, req.user?.sub);

    if (q) {
      enriched = enriched.filter(
        (p) =>
          (p.name || "").toLowerCase().includes(q) ||
          (p.description || "").toLowerCase().includes(q)
      );
    }

    if (priceFilter === "free") {
      enriched = enriched.filter((p) => !p.isPaid);
    } else if (priceFilter === "paid") {
      enriched = enriched.filter((p) => p.isPaid);
    }

    if (sort === "popular") {
      enriched.sort((a, b) => b.views + b.favoritesCount * 3 - (a.views + a.favoritesCount * 3));
    } else if (sort === "price_asc") {
      enriched.sort((a, b) => a.price - b.price);
    } else if (sort === "price_desc") {
      enriched.sort((a, b) => b.price - a.price);
    } else {
      enriched.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
    }

    res.json({
      success: true,
      data: enriched,
      count: enriched.length,
    });
  } catch (error) {
    console.error("Error listing marketplace guides:", error);
    res.status(500).json({ success: false, message: "Internal server error" });
  }
});

// ─── GET /api/marketplace/:id — Guide detail with paywall teaser protection ───
publicRouter.get("/:id", optionalAuth, async (req: Request, res: Response) => {
  try {
    const packetId = parseId(req.params.id);
    if (packetId === null) {
      return res.status(400).json({ success: false, message: "Invalid guide ID" });
    }

    const packetRepo = AppDataSource.getRepository(Packet);
    const packet = await packetRepo.findOne({ where: { id: packetId } });

    if (!packet || (!packet.isPublic && packet.userId !== req.user?.sub)) {
      return res.status(404).json({ success: false, message: "Guide not found" });
    }

    const currentUserId = req.user?.sub;
    const priceNum = parseFloat(packet.cost || "0") || 0;
    const isPaid = priceNum > 0;
    const isOwner = Boolean(currentUserId && packet.userId === currentUserId);

    const dayRepo = AppDataSource.getRepository(ItineraryDay);
    const markerRepo = AppDataSource.getRepository(Marker);
    const favRepo = AppDataSource.getRepository(PacketFavorites);
    const purchaseRepo = AppDataSource.getRepository(PacketPurchase);

    const [rawDays, favCount, userFav, purchaseRow, salesCount] = await Promise.all([
      dayRepo.find({ where: { packetId: packet.id.toString() }, order: { sortOrder: "ASC" } }),
      favRepo.count({ where: { packetId: packet.id.toString() } }),
      currentUserId
        ? favRepo.findOne({ where: { packetId: packet.id.toString(), userId: currentUserId } })
        : Promise.resolve(null),
      currentUserId
        ? purchaseRepo.findOne({
            where: { itemId: packet.id.toString(), itemType: "packet", userId: currentUserId },
          })
        : Promise.resolve(null),
      purchaseRepo.count({ where: { itemId: packet.id.toString(), itemType: "packet" } }),
    ]);

    const hasPurchased = Boolean(purchaseRow && !purchaseRow.revoked);
    const unlocked = isOwner || !isPaid || hasPurchased;

    const sortedDays = sortDays(rawDays);
    const dayIds = sortedDays.map((d) => d.id);
    const allMarkers =
      dayIds.length > 0
        ? await markerRepo.find({ where: { dayId: In(dayIds) }, order: { sortOrder: "ASC" } })
        : [];

    // Free preview: Day 1 first 2 stops unlocked for paid guides not yet purchased
    let previewQuota = 2;
    let totalStops = 0;
    let lockedStops = 0;

    const itineraryDays = sortedDays.map((day, dayIdx) => {
      const dayMarkers = allMarkers.filter((m) => m.dayId === day.id);
      totalStops += dayMarkers.length;

      const markers = dayMarkers.map((m) => {
        if (unlocked || (dayIdx === 0 && previewQuota > 0)) {
          if (!unlocked) previewQuota -= 1;
          return {
            id: m.id,
            title: m.title,
            description: m.description,
            type: m.type,
            lng: m.lng,
            lat: m.lat,
            sortOrder: m.sortOrder,
            locked: false,
          };
        }
        lockedStops += 1;
        return {
          id: m.id,
          title: "付费解锁后查看完整地点与避坑攻略",
          description: "",
          type: m.type,
          lng: null,
          lat: null,
          sortOrder: m.sortOrder,
          locked: true,
        };
      });

      return {
        id: day.id,
        name: day.name,
        dayNumber: day.dayNumber,
        description: unlocked || dayIdx === 0 ? day.description : "",
        sortOrder: day.sortOrder,
        markers,
      };
    });

    await packetRepo.increment({ id: packet.id }, "shareViews", 1);

    res.json({
      success: true,
      data: {
        id: packet.id,
        name: packet.name,
        description: packet.description || "",
        coverImgUrl: packet.coverImgUrl || null,
        price: priceNum,
        isPaid,
        currencyCode: packet.currencyCode || "CNY",
        views: (packet.shareViews || 0) + 1,
        favoritesCount: favCount,
        salesCount,
        isFavorited: Boolean(userFav),
        isOwner,
        unlocked,
        totalStops,
        lockedStops,
        createdAt: packet.createdAt,
        updatedAt: packet.updatedAt,
        itineraryDays,
      },
    });
  } catch (error) {
    console.error("Error fetching marketplace guide detail:", error);
    res.status(500).json({ success: false, message: "Internal server error" });
  }
});

// ─── AUTHENTICATED MARKETPLACE ROUTES ─────────────────────────────────────────

// GET /api/marketplace/my/library — User's favorited and purchased guides
authRouter.get("/my/library", async (req: Request, res: Response) => {
  try {
    const userId = req.user?.sub;
    if (!userId) return res.status(401).json({ success: false, message: "User not authenticated" });

    const favRepo = AppDataSource.getRepository(PacketFavorites);
    const purchaseRepo = AppDataSource.getRepository(PacketPurchase);
    const packetRepo = AppDataSource.getRepository(Packet);

    const [favs, purchases] = await Promise.all([
      favRepo.find({ where: { userId }, order: { createdAt: "DESC" } }),
      purchaseRepo.find({ where: { userId, itemType: "packet" }, order: { acquiredAt: "DESC" } }),
    ]);

    const favIds = favs.map((f) => parseInt(f.packetId, 10)).filter((n) => !Number.isNaN(n));
    const purchaseIds = purchases
      .filter((p) => !p.revoked)
      .map((p) => parseInt(p.itemId, 10))
      .filter((n) => !Number.isNaN(n));

    const [favPackets, purchasedPackets] = await Promise.all([
      favIds.length > 0 ? packetRepo.find({ where: { id: In(favIds), isPublic: true } }) : Promise.resolve([]),
      purchaseIds.length > 0 ? packetRepo.find({ where: { id: In(purchaseIds) } }) : Promise.resolve([]),
    ]);

    const [enrichedFavs, enrichedPurchases] = await Promise.all([
      enrichMarketplacePackets(favPackets, userId),
      enrichMarketplacePackets(purchasedPackets, userId),
    ]);

    res.json({
      success: true,
      data: {
        favorites: enrichedFavs,
        purchases: enrichedPurchases,
      },
    });
  } catch (error) {
    console.error("Error fetching user marketplace library:", error);
    res.status(500).json({ success: false, message: "Internal server error" });
  }
});

// POST /api/marketplace/:id/favorite — Add to favorites
authRouter.post("/:id/favorite", async (req: Request, res: Response) => {
  try {
    const userId = req.user?.sub;
    const packetId = parseId(req.params.id);
    if (!userId) return res.status(401).json({ success: false, message: "User not authenticated" });
    if (packetId === null) return res.status(400).json({ success: false, message: "Invalid guide ID" });

    const favRepo = AppDataSource.getRepository(PacketFavorites);
    const existing = await favRepo.findOne({ where: { userId, packetId: packetId.toString() } });
    if (!existing) {
      await favRepo.save(favRepo.create({ userId, packetId: packetId.toString() }));
    }
    const count = await favRepo.count({ where: { packetId: packetId.toString() } });
    res.json({ success: true, data: { isFavorited: true, favoritesCount: count } });
  } catch (error) {
    console.error("Error favoriting guide:", error);
    res.status(500).json({ success: false, message: "Internal server error" });
  }
});

// DELETE /api/marketplace/:id/favorite — Remove from favorites
authRouter.delete("/:id/favorite", async (req: Request, res: Response) => {
  try {
    const userId = req.user?.sub;
    const packetId = parseId(req.params.id);
    if (!userId) return res.status(401).json({ success: false, message: "User not authenticated" });
    if (packetId === null) return res.status(400).json({ success: false, message: "Invalid guide ID" });

    const favRepo = AppDataSource.getRepository(PacketFavorites);
    await favRepo.delete({ userId, packetId: packetId.toString() });
    const count = await favRepo.count({ where: { packetId: packetId.toString() } });
    res.json({ success: true, data: { isFavorited: false, favoritesCount: count } });
  } catch (error) {
    console.error("Error unfavoriting guide:", error);
    res.status(500).json({ success: false, message: "Internal server error" });
  }
});

// POST /api/marketplace/:id/acquire — Unlock / purchase a guide
authRouter.post("/:id/acquire", async (req: Request, res: Response) => {
  try {
    const userId = req.user?.sub;
    const packetId = parseId(req.params.id);
    if (!userId) return res.status(401).json({ success: false, message: "User not authenticated" });
    if (packetId === null) return res.status(400).json({ success: false, message: "Invalid guide ID" });

    const packetRepo = AppDataSource.getRepository(Packet);
    const packet = await packetRepo.findOne({ where: { id: packetId, isPublic: true } });
    if (!packet) return res.status(404).json({ success: false, message: "Guide not found" });

    const purchaseRepo = AppDataSource.getRepository(PacketPurchase);
    const existing = await purchaseRepo.findOne({
      where: { userId, itemId: packetId.toString(), itemType: "packet" },
    });

    if (!existing) {
      await purchaseRepo.save(
        purchaseRepo.create({
          userId,
          itemId: packetId.toString(),
          itemType: "packet",
          acquiredAt: new Date(),
          revoked: false,
        })
      );
    } else if (existing.revoked) {
      existing.revoked = false;
      existing.acquiredAt = new Date();
      await purchaseRepo.save(existing);
    }

    res.json({ success: true, data: { unlocked: true }, message: "Guide unlocked successfully" });
  } catch (error) {
    console.error("Error acquiring guide:", error);
    res.status(500).json({ success: false, message: "Internal server error" });
  }
});

// POST /api/marketplace/:id/clone — Fork an unlocked marketplace guide into My Trips
authRouter.post("/:id/clone", async (req: Request, res: Response) => {
  try {
    const userId = req.user?.sub;
    const packetId = parseId(req.params.id);
    if (!userId) return res.status(401).json({ success: false, message: "User not authenticated" });
    if (packetId === null) return res.status(400).json({ success: false, message: "Invalid guide ID" });

    const packetRepo = AppDataSource.getRepository(Packet);
    const sourcePacket = await packetRepo.findOne({ where: { id: packetId, isPublic: true } });
    if (!sourcePacket) return res.status(404).json({ success: false, message: "Guide not found" });

    const priceNum = parseFloat(sourcePacket.cost || "0") || 0;
    const isOwner = sourcePacket.userId === userId;
    if (priceNum > 0 && !isOwner) {
      const purchaseRepo = AppDataSource.getRepository(PacketPurchase);
      const purchase = await purchaseRepo.findOne({
        where: { userId, itemId: packetId.toString(), itemType: "packet" },
      });
      if (!purchase || purchase.revoked) {
        return res.status(403).json({ success: false, message: "Please unlock this paid guide first" });
      }
    }

    const dayRepo = AppDataSource.getRepository(ItineraryDay);
    const markerRepo = AppDataSource.getRepository(Marker);
    const sourceDays = sortDays(
      await dayRepo.find({ where: { packetId: sourcePacket.id.toString() }, order: { sortOrder: "ASC" } })
    );
    const sourceDayIds = sourceDays.map((d) => d.id);
    const sourceMarkers =
      sourceDayIds.length > 0
        ? await markerRepo.find({ where: { dayId: In(sourceDayIds) }, order: { sortOrder: "ASC" } })
        : [];

    const queryRunner = AppDataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    let clonedPacket: Packet;
    try {
      const txPacketRepo = queryRunner.manager.getRepository(Packet);
      const txDayRepo = queryRunner.manager.getRepository(ItineraryDay);
      const txMarkerRepo = queryRunner.manager.getRepository(Marker);

      clonedPacket = await txPacketRepo.save(
        txPacketRepo.create({
          name: `${sourcePacket.name} (Copy)`,
          userId,
          description: sourcePacket.description,
          cost: "0.00",
          currencyCode: sourcePacket.currencyCode || "CNY",
          coverImgUrl: sourcePacket.coverImgUrl,
          isPublic: false,
          shareType: "private",
          shareCode: null,
          shareViews: 0,
        })
      );

      const newDays: ItineraryDay[] = [];
      const newMarkers: Marker[] = [];

      sourceDays.forEach((day, dayIndex) => {
        const newDayId = uuidV4();
        newDays.push(
          txDayRepo.create({
            id: newDayId,
            name: day.name,
            dayNumber: (dayIndex + 1).toString(),
            sortOrder: dayIndex,
            description: day.description,
            packetId: clonedPacket.id.toString(),
          })
        );

        const dayMarkers = sourceMarkers.filter((m) => m.dayId === day.id);
        dayMarkers.forEach((marker, markerIndex) => {
          newMarkers.push(
            txMarkerRepo.create({
              id: uuidV4(),
              title: marker.title,
              description: marker.description,
              type: marker.type,
              lng: marker.lng,
              lat: marker.lat,
              sortOrder: markerIndex,
              dayId: newDayId,
              packetId: clonedPacket.id.toString(),
              userId,
            })
          );
        });
      });

      if (newDays.length > 0) await txDayRepo.save(newDays);
      if (newMarkers.length > 0) await txMarkerRepo.save(newMarkers);

      await queryRunner.commitTransaction();
    } catch (txErr) {
      await queryRunner.rollbackTransaction();
      throw txErr;
    } finally {
      await queryRunner.release();
    }

    res.status(201).json({
      success: true,
      data: { id: clonedPacket.id, name: clonedPacket.name },
      message: "Cloned to your travel plans successfully",
    });
  } catch (error) {
    console.error("Error cloning marketplace guide:", error);
    res.status(500).json({ success: false, message: "Internal server error" });
  }
});

export { publicRouter as marketplacePublicRouter, authRouter as marketplaceAuthRouter };
