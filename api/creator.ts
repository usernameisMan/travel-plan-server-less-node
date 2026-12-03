import { Router, Request, Response } from "express";
import type { Router as ExpressRouter } from "express";
import * as crypto from "crypto";
import { AppDataSource } from "../lib/data-source";
import { Packet } from "../lib/entities/Packet";
import { PacketFavorites } from "../lib/entities/PacketFavorites";
import { PacketPurchase } from "../lib/entities/PacketPurchase";
import { Orders } from "../lib/entities/Orders";
import { PaymentLog } from "../lib/entities/PaymentLog";
import { In } from "typeorm";

const publicRouter: ExpressRouter = Router();
const authRouter: ExpressRouter = Router();

let tablesReadyPromise: Promise<void> | null = null;

async function ensureCreatorTables(): Promise<void> {
  if (tablesReadyPromise) return tablesReadyPromise;
  tablesReadyPromise = (async () => {
    await AppDataSource.query(`
      CREATE TABLE IF NOT EXISTS guide_redeem_codes (
        id SERIAL PRIMARY KEY,
        code TEXT UNIQUE NOT NULL,
        packet_id INTEGER NOT NULL,
        creator_id TEXT NOT NULL,
        used_by TEXT,
        used_at TIMESTAMPTZ,
        note TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await AppDataSource.query(`
      CREATE TABLE IF NOT EXISTS guide_reviews (
        id SERIAL PRIMARY KEY,
        packet_id INTEGER NOT NULL,
        user_id TEXT NOT NULL,
        user_name TEXT,
        rating INTEGER NOT NULL CHECK (rating >= 1 AND rating <= 5),
        comment TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await AppDataSource.query(`
      CREATE TABLE IF NOT EXISTS creator_profiles (
        user_id TEXT PRIMARY KEY,
        display_name TEXT,
        bio TEXT,
        payment_qr_url TEXT,
        payment_note TEXT,
        contact_info TEXT,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
  })();
  try {
    await tablesReadyPromise;
  } catch (err) {
    tablesReadyPromise = null;
    throw err;
  }
}

function parseId(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function generateRedeemCode(): string {
  const chars = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
  const part = () =>
    Array.from({ length: 4 }, () => chars.charAt(crypto.randomInt(0, chars.length))).join("");
  return `PPG-${part()}-${part()}`;
}

// ─── PUBLIC: GET /api/marketplace/:id/extras (reviews + creator payment info + Stripe flag) ──
publicRouter.get("/marketplace/:id/extras", async (req: Request, res: Response) => {
  try {
    await ensureCreatorTables();
    const packetId = parseId(req.params.id);
    if (packetId === null) {
      return res.status(400).json({ success: false, message: "Invalid guide ID" });
    }

    const packetRepo = AppDataSource.getRepository(Packet);
    const packet = await packetRepo.findOne({ where: { id: packetId } });
    if (!packet) {
      return res.status(404).json({ success: false, message: "Guide not found" });
    }

    const [reviews, profileRows] = await Promise.all([
      AppDataSource.query(
        `SELECT id, packet_id AS "packetId", user_id AS "userId", user_name AS "userName", rating, comment, created_at AS "createdAt"
         FROM guide_reviews
         WHERE packet_id = $1
         ORDER BY created_at DESC
         LIMIT 50`,
        [packetId]
      ),
      AppDataSource.query(
        `SELECT display_name AS "displayName", bio, payment_qr_url AS "paymentQrUrl", payment_note AS "paymentNote", contact_info AS "contactInfo"
         FROM creator_profiles
         WHERE user_id = $1
         LIMIT 1`,
        [packet.userId]
      ),
    ]);

    const reviewCount = reviews.length;
    const avgRating =
      reviewCount > 0
        ? Number(
            (
              reviews.reduce((sum: number, r: any) => sum + Number(r.rating || 0), 0) / reviewCount
            ).toFixed(1)
          )
        : 0;

    const creatorProfile = profileRows[0] || {
      displayName: "Travel Creator",
      bio: "",
      paymentQrUrl: "",
      paymentNote: "",
      contactInfo: "",
    };

    res.json({
      success: true,
      data: {
        reviews,
        reviewCount,
        avgRating,
        creatorProfile,
        stripeEnabled: Boolean(process.env.STRIPE_SECRET_KEY),
      },
    });
  } catch (error) {
    console.error("Error fetching guide extras:", error);
    res.status(500).json({ success: false, message: "Internal server error" });
  }
});

// ─── PUBLIC: POST /api/payments/stripe/webhook — Stripe checkout completion ───
publicRouter.post("/payments/stripe/webhook", async (req: Request, res: Response) => {
  try {
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
    if (webhookSecret) {
      const sigHeader = req.headers["stripe-signature"];
      const rawBody = (req as any).rawBody || JSON.stringify(req.body);
      if (typeof sigHeader === "string") {
        const parts = Object.fromEntries(
          sigHeader.split(",").map((kv) => kv.split("="))
        );
        const timestamp = parts.t;
        const v1 = parts.v1;
        if (timestamp && v1) {
          const expected = crypto
            .createHmac("sha256", webhookSecret)
            .update(`${timestamp}.${rawBody}`)
            .digest("hex");
          if (expected !== v1) {
            return res.status(400).json({ success: false, message: "Invalid Stripe signature" });
          }
        }
      }
    }

    const event = req.body;
    if (event?.type === "checkout.session.completed") {
      const session = event.data?.object;
      const packetId = session?.metadata?.packetId;
      const buyerId = session?.metadata?.buyerId;
      const sellerId = session?.metadata?.sellerId;
      const orderId = session?.metadata?.orderId;
      const amountTotal = ((session?.amount_total || 0) / 100).toFixed(2);

      if (packetId && buyerId) {
        const orderRepo = AppDataSource.getRepository(Orders);
        const purchaseRepo = AppDataSource.getRepository(PacketPurchase);
        const paymentLogRepo = AppDataSource.getRepository(PaymentLog);

        if (orderId) {
          await orderRepo.update({ id: Number(orderId) }, { status: "paid" });
        }

        const existingPurchase = await purchaseRepo.findOne({
          where: { userId: buyerId, itemId: String(packetId), itemType: "packet" },
        });
        if (!existingPurchase) {
          await purchaseRepo.save(
            purchaseRepo.create({
              userId: buyerId,
              itemId: String(packetId),
              itemType: "packet",
              orderId: orderId ? Number(orderId) : undefined,
              acquiredAt: new Date(),
              revoked: false,
            })
          );
        }

        await paymentLogRepo.save(
          paymentLogRepo.create({
            orderId: String(orderId || session.id),
            buyerId,
            sellerId: sellerId || "",
            totalAmount: amountTotal,
            platformFee: "0.00",
            sellerAmount: amountTotal,
            stripePaymentIntent: String(session.payment_intent || session.id),
            paidAt: new Date(),
            status: "succeeded",
          })
        );
      }
    }

    res.json({ received: true });
  } catch (error) {
    console.error("Stripe webhook error:", error);
    res.status(500).json({ success: false, message: "Webhook error" });
  }
});

// ─── AUTH: POST /api/marketplace/:id/redeem — Unlock guide via 1-time code ────
authRouter.post("/marketplace/:id/redeem", async (req: Request, res: Response) => {
  try {
    await ensureCreatorTables();
    const userId = req.user?.sub;
    const packetId = parseId(req.params.id);
    const rawCode = typeof req.body?.code === "string" ? req.body.code.trim().toUpperCase() : "";

    if (!userId) return res.status(401).json({ success: false, message: "User not authenticated" });
    if (packetId === null || !rawCode) {
      return res.status(400).json({ success: false, message: "请输入有效的兑换码" });
    }

    const packetRepo = AppDataSource.getRepository(Packet);
    const packet = await packetRepo.findOne({ where: { id: packetId, isPublic: true } });
    if (!packet) return res.status(404).json({ success: false, message: "攻略不存在" });

    // Atomically claim unused code
    const updated = await AppDataSource.query(
      `UPDATE guide_redeem_codes
       SET used_by = $1, used_at = NOW()
       WHERE code = $2 AND packet_id = $3 AND used_by IS NULL
       RETURNING id, code`,
      [userId, rawCode, packetId]
    );

    if (!Array.isArray(updated) || updated.length === 0) {
      return res.status(400).json({
        success: false,
        message: "兑换码无效或已被使用，请核对后重试",
      });
    }

    const orderRepo = AppDataSource.getRepository(Orders);
    const purchaseRepo = AppDataSource.getRepository(PacketPurchase);

    const order = await orderRepo.save(
      orderRepo.create({
        orderNumber: `RDM-${Date.now()}-${crypto.randomInt(100, 999)}`,
        buyerId: userId,
        sellerId: packet.userId,
        itemId: packetId.toString(),
        itemType: "packet",
        quantity: 1,
        totalPrice: packet.cost || "0.00",
        status: "paid",
      })
    );

    const existingPurchase = await purchaseRepo.findOne({
      where: { userId, itemId: packetId.toString(), itemType: "packet" },
    });
    if (!existingPurchase) {
      await purchaseRepo.save(
        purchaseRepo.create({
          userId,
          itemId: packetId.toString(),
          itemType: "packet",
          orderId: order.id,
          acquiredAt: new Date(),
          revoked: false,
        })
      );
    } else if (existingPurchase.revoked) {
      existingPurchase.revoked = false;
      existingPurchase.orderId = order.id;
      existingPurchase.acquiredAt = new Date();
      await purchaseRepo.save(existingPurchase);
    }

    res.json({ success: true, data: { unlocked: true }, message: "兑换成功，已解锁全部攻略！" });
  } catch (error) {
    console.error("Error redeeming code:", error);
    res.status(500).json({ success: false, message: "兑换失败，请稍后重试" });
  }
});

// ─── AUTH: POST /api/marketplace/:id/stripe-checkout — Create Stripe session ──
authRouter.post("/marketplace/:id/stripe-checkout", async (req: Request, res: Response) => {
  try {
    const userId = req.user?.sub;
    const packetId = parseId(req.params.id);
    if (!userId) return res.status(401).json({ success: false, message: "User not authenticated" });
    if (packetId === null) return res.status(400).json({ success: false, message: "Invalid guide ID" });

    const stripeKey = process.env.STRIPE_SECRET_KEY;
    if (!stripeKey) {
      return res.status(503).json({
        success: false,
        stripeEnabled: false,
        message: "Stripe 支付暂未配置，请使用创作者收款码 + 兑换码解锁",
      });
    }

    const packetRepo = AppDataSource.getRepository(Packet);
    const packet = await packetRepo.findOne({ where: { id: packetId, isPublic: true } });
    if (!packet) return res.status(404).json({ success: false, message: "Guide not found" });

    const priceNum = parseFloat(packet.cost || "0") || 0;
    if (priceNum <= 0) {
      return res.status(400).json({ success: false, message: "This guide is free" });
    }

    const orderRepo = AppDataSource.getRepository(Orders);
    const order = await orderRepo.save(
      orderRepo.create({
        orderNumber: `ORD-${Date.now()}-${crypto.randomInt(100, 999)}`,
        buyerId: userId,
        sellerId: packet.userId,
        itemId: packetId.toString(),
        itemType: "packet",
        quantity: 1,
        totalPrice: priceNum.toFixed(2),
        status: "pending",
      })
    );

    const originHeader = req.headers.origin || "https://planpingo.vercel.app";
    const successUrl =
      typeof req.body?.successUrl === "string"
        ? req.body.successUrl
        : `${originHeader}/travelPlans/${packetId}?paid=1`;
    const cancelUrl =
      typeof req.body?.cancelUrl === "string"
        ? req.body.cancelUrl
        : `${originHeader}/travelPlans/${packetId}`;

    const currency = (packet.currencyCode || "cny").toLowerCase();
    const unitAmount = Math.round(priceNum * 100);

    const form = new URLSearchParams();
    form.append("mode", "payment");
    form.append("success_url", successUrl);
    form.append("cancel_url", cancelUrl);
    form.append("line_items[0][price_data][currency]", currency);
    form.append("line_items[0][price_data][unit_amount]", String(unitAmount));
    form.append("line_items[0][price_data][product_data][name]", packet.name || "Travel Guide");
    if (packet.description) {
      form.append(
        "line_items[0][price_data][product_data][description]",
        packet.description.slice(0, 200)
      );
    }
    form.append("line_items[0][quantity]", "1");
    form.append("metadata[packetId]", packetId.toString());
    form.append("metadata[buyerId]", userId);
    form.append("metadata[sellerId]", packet.userId || "");
    form.append("metadata[orderId]", order.id.toString());

    const stripeResp = await fetch("https://api.stripe.com/v1/checkout/sessions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${stripeKey}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
    });
    const sessionData = (await stripeResp.json()) as any;
    if (!stripeResp.ok || !sessionData?.url) {
      console.error("Stripe checkout session error:", sessionData);
      return res.status(502).json({
        success: false,
        message: sessionData?.error?.message || "Failed to create Stripe checkout session",
      });
    }

    res.json({
      success: true,
      data: { checkoutUrl: sessionData.url, orderId: order.id },
    });
  } catch (error) {
    console.error("Error creating Stripe checkout:", error);
    res.status(500).json({ success: false, message: "Internal server error" });
  }
});

// ─── AUTH: POST /api/marketplace/:id/reviews — Submit a review ────────────────
authRouter.post("/marketplace/:id/reviews", async (req: Request, res: Response) => {
  try {
    await ensureCreatorTables();
    const userId = req.user?.sub;
    const packetId = parseId(req.params.id);
    if (!userId) return res.status(401).json({ success: false, message: "User not authenticated" });
    if (packetId === null) return res.status(400).json({ success: false, message: "Invalid guide ID" });

    const rating = Math.min(5, Math.max(1, parseInt(String(req.body?.rating || 5), 10) || 5));
    const comment = typeof req.body?.comment === "string" ? req.body.comment.trim() : "";
    const userName =
      (typeof req.body?.userName === "string" && req.body.userName.trim()) ||
      req.user?.name ||
      req.user?.nickname ||
      "旅行者";

    if (!comment || comment.length < 2) {
      return res.status(400).json({ success: false, message: "评价内容不能少于 2 个字" });
    }
    if (comment.length > 500) {
      return res.status(400).json({ success: false, message: "评价内容不能超过 500 字" });
    }

    const inserted = await AppDataSource.query(
      `INSERT INTO guide_reviews (packet_id, user_id, user_name, rating, comment)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, packet_id AS "packetId", user_id AS "userId", user_name AS "userName", rating, comment, created_at AS "createdAt"`,
      [packetId, userId, userName.slice(0, 60), rating, comment]
    );

    res.status(201).json({ success: true, data: inserted[0], message: "评价发布成功" });
  } catch (error) {
    console.error("Error posting review:", error);
    res.status(500).json({ success: false, message: "Internal server error" });
  }
});

// ─── AUTH: DELETE /api/marketplace/:id/reviews/:reviewId ──────────────────────
authRouter.delete("/marketplace/:id/reviews/:reviewId", async (req: Request, res: Response) => {
  try {
    await ensureCreatorTables();
    const userId = req.user?.sub;
    const reviewId = parseId(req.params.reviewId);
    if (!userId) return res.status(401).json({ success: false, message: "User not authenticated" });
    if (reviewId === null) return res.status(400).json({ success: false, message: "Invalid review ID" });

    await AppDataSource.query(
      `DELETE FROM guide_reviews WHERE id = $1 AND user_id = $2`,
      [reviewId, userId]
    );
    res.json({ success: true, message: "Review deleted" });
  } catch (error) {
    console.error("Error deleting review:", error);
    res.status(500).json({ success: false, message: "Internal server error" });
  }
});

// ─── AUTH: Creator Studio — Dashboard & Profile & Redeem Code Management ──────
authRouter.get("/creator/dashboard", async (req: Request, res: Response) => {
  try {
    await ensureCreatorTables();
    const userId = req.user?.sub;
    if (!userId) return res.status(401).json({ success: false, message: "User not authenticated" });

    const packetRepo = AppDataSource.getRepository(Packet);
    const favRepo = AppDataSource.getRepository(PacketFavorites);
    const purchaseRepo = AppDataSource.getRepository(PacketPurchase);
    const orderRepo = AppDataSource.getRepository(Orders);

    const myPackets = await packetRepo.find({
      where: { userId },
      order: { updatedAt: "DESC" },
    });
    const packetIds = myPackets.map((p) => p.id.toString());
    const packetNumIds = myPackets.map((p) => p.id);

    const [profileRows, favs, purchases, recentOrders, reviewStats, codeStats] = await Promise.all([
      AppDataSource.query(
        `SELECT display_name AS "displayName", bio, payment_qr_url AS "paymentQrUrl", payment_note AS "paymentNote", contact_info AS "contactInfo"
         FROM creator_profiles WHERE user_id = $1 LIMIT 1`,
        [userId]
      ),
      packetIds.length > 0 ? favRepo.find({ where: { packetId: In(packetIds) } }) : Promise.resolve([]),
      packetIds.length > 0
        ? purchaseRepo.find({ where: { itemId: In(packetIds), itemType: "packet" } })
        : Promise.resolve([]),
      orderRepo.find({
        where: { sellerId: userId },
        order: { createdAt: "DESC" },
        take: 20,
      }),
      packetNumIds.length > 0
        ? AppDataSource.query(
            `SELECT packet_id AS "packetId", COUNT(*)::int AS "reviewCount", COALESCE(AVG(rating), 0)::float AS "avgRating"
             FROM guide_reviews WHERE packet_id = ANY($1::int[]) GROUP BY packet_id`,
            [packetNumIds]
          )
        : Promise.resolve([]),
      packetNumIds.length > 0
        ? AppDataSource.query(
            `SELECT packet_id AS "packetId",
                    COUNT(*) FILTER (WHERE used_by IS NULL)::int AS "unusedCodes",
                    COUNT(*) FILTER (WHERE used_by IS NOT NULL)::int AS "usedCodes"
             FROM guide_redeem_codes WHERE packet_id = ANY($1::int[]) GROUP BY packet_id`,
            [packetNumIds]
          )
        : Promise.resolve([]),
    ]);

    const favMap = new Map<string, number>();
    favs.forEach((f) => {
      const k = String(f.packetId);
      favMap.set(k, (favMap.get(k) || 0) + 1);
    });

    const salesMap = new Map<string, number>();
    purchases.forEach((p) => {
      if (!p.revoked) {
        const k = String(p.itemId);
        salesMap.set(k, (salesMap.get(k) || 0) + 1);
      }
    });

    const reviewMap = new Map<number, { reviewCount: number; avgRating: number }>();
    reviewStats.forEach((r: any) =>
      reviewMap.set(Number(r.packetId), {
        reviewCount: Number(r.reviewCount) || 0,
        avgRating: Number(Number(r.avgRating || 0).toFixed(1)),
      })
    );

    const codeMap = new Map<number, { unusedCodes: number; usedCodes: number }>();
    codeStats.forEach((c: any) =>
      codeMap.set(Number(c.packetId), {
        unusedCodes: Number(c.unusedCodes) || 0,
        usedCodes: Number(c.usedCodes) || 0,
      })
    );

    let totalViews = 0;
    let totalFavorites = 0;
    let totalSales = 0;
    let totalRevenue = 0;
    let totalReviews = 0;
    let weightedRating = 0;

    const guides = myPackets.map((p) => {
      const pidStr = p.id.toString();
      const price = parseFloat(p.cost || "0") || 0;
      const views = p.shareViews || 0;
      const favoritesCount = favMap.get(pidStr) || 0;
      const salesCount = salesMap.get(pidStr) || 0;
      const revenue = Number((salesCount * price).toFixed(2));
      const rev = reviewMap.get(p.id) || { reviewCount: 0, avgRating: 0 };
      const codes = codeMap.get(p.id) || { unusedCodes: 0, usedCodes: 0 };

      totalViews += views;
      totalFavorites += favoritesCount;
      totalSales += salesCount;
      totalRevenue += revenue;
      totalReviews += rev.reviewCount;
      weightedRating += rev.avgRating * rev.reviewCount;

      return {
        id: p.id,
        name: p.name,
        description: p.description || "",
        isPublic: Boolean(p.isPublic),
        price,
        currencyCode: p.currencyCode || "CNY",
        views,
        favoritesCount,
        salesCount,
        revenue,
        avgRating: rev.avgRating,
        reviewCount: rev.reviewCount,
        unusedCodes: codes.unusedCodes,
        usedCodes: codes.usedCodes,
        updatedAt: p.updatedAt,
      };
    });

    const profile = profileRows[0] || {
      displayName: req.user?.name || req.user?.nickname || "",
      bio: "",
      paymentQrUrl: "",
      paymentNote: "",
      contactInfo: "",
    };

    res.json({
      success: true,
      data: {
        profile,
        stripeEnabled: Boolean(process.env.STRIPE_SECRET_KEY),
        summary: {
          totalGuides: guides.length,
          publishedGuides: guides.filter((g) => g.isPublic).length,
          totalViews,
          totalFavorites,
          totalSales,
          totalRevenue: Number(totalRevenue.toFixed(2)),
          avgRating: totalReviews > 0 ? Number((weightedRating / totalReviews).toFixed(1)) : 0,
          totalReviews,
        },
        guides,
        recentOrders: recentOrders.map((o) => ({
          id: o.id,
          orderNumber: o.orderNumber,
          itemId: o.itemId,
          totalPrice: o.totalPrice,
          status: o.status,
          createdAt: o.createdAt,
        })),
      },
    });
  } catch (error) {
    console.error("Error fetching creator dashboard:", error);
    res.status(500).json({ success: false, message: "Internal server error" });
  }
});

authRouter.put("/creator/profile", async (req: Request, res: Response) => {
  try {
    await ensureCreatorTables();
    const userId = req.user?.sub;
    if (!userId) return res.status(401).json({ success: false, message: "User not authenticated" });

    const { displayName, bio, paymentQrUrl, paymentNote, contactInfo } = req.body as Record<string, string>;

    await AppDataSource.query(
      `INSERT INTO creator_profiles (user_id, display_name, bio, payment_qr_url, payment_note, contact_info, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW())
       ON CONFLICT (user_id) DO UPDATE SET
         display_name = EXCLUDED.display_name,
         bio = EXCLUDED.bio,
         payment_qr_url = EXCLUDED.payment_qr_url,
         payment_note = EXCLUDED.payment_note,
         contact_info = EXCLUDED.contact_info,
         updated_at = NOW()`,
      [
        userId,
        (displayName || "").trim().slice(0, 80),
        (bio || "").trim().slice(0, 400),
        (paymentQrUrl || "").trim().slice(0, 500),
        (paymentNote || "").trim().slice(0, 300),
        (contactInfo || "").trim().slice(0, 120),
      ]
    );

    res.json({ success: true, message: "创作者资料与收款配置已保存" });
  } catch (error) {
    console.error("Error saving creator profile:", error);
    res.status(500).json({ success: false, message: "Internal server error" });
  }
});

// Generate 1-20 one-time redeem codes for a guide
authRouter.post("/creator/guides/:id/codes", async (req: Request, res: Response) => {
  try {
    await ensureCreatorTables();
    const userId = req.user?.sub;
    const packetId = parseId(req.params.id);
    if (!userId) return res.status(401).json({ success: false, message: "User not authenticated" });
    if (packetId === null) return res.status(400).json({ success: false, message: "Invalid guide ID" });

    const packetRepo = AppDataSource.getRepository(Packet);
    const packet = await packetRepo.findOne({ where: { id: packetId, userId } });
    if (!packet) return res.status(404).json({ success: false, message: "Guide not found or access denied" });

    const count = Math.min(20, Math.max(1, parseInt(String(req.body?.count || 5), 10) || 5));
    const note = typeof req.body?.note === "string" ? req.body.note.trim().slice(0, 100) : "";

    const createdCodes: any[] = [];
    for (let i = 0; i < count; i++) {
      const code = generateRedeemCode();
      const rows = await AppDataSource.query(
        `INSERT INTO guide_redeem_codes (code, packet_id, creator_id, note)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (code) DO NOTHING
         RETURNING id, code, note, created_at AS "createdAt"`,
        [code, packetId, userId, note || null]
      );
      if (rows[0]) createdCodes.push(rows[0]);
    }

    res.status(201).json({
      success: true,
      data: createdCodes,
      message: `已生成 ${createdCodes.length} 个一次性兑换码`,
    });
  } catch (error) {
    console.error("Error generating redeem codes:", error);
    res.status(500).json({ success: false, message: "Internal server error" });
  }
});

// List redeem codes for a guide
authRouter.get("/creator/guides/:id/codes", async (req: Request, res: Response) => {
  try {
    await ensureCreatorTables();
    const userId = req.user?.sub;
    const packetId = parseId(req.params.id);
    if (!userId) return res.status(401).json({ success: false, message: "User not authenticated" });
    if (packetId === null) return res.status(400).json({ success: false, message: "Invalid guide ID" });

    const rows = await AppDataSource.query(
      `SELECT id, code, used_by AS "usedBy", used_at AS "usedAt", note, created_at AS "createdAt"
       FROM guide_redeem_codes
       WHERE packet_id = $1 AND creator_id = $2
       ORDER BY created_at DESC
       LIMIT 100`,
      [packetId, userId]
    );

    res.json({ success: true, data: rows });
  } catch (error) {
    console.error("Error listing redeem codes:", error);
    res.status(500).json({ success: false, message: "Internal server error" });
  }
});

export { publicRouter as creatorPublicRouter, authRouter as creatorAuthRouter };
