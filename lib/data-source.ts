import "reflect-metadata";
import { DataSource } from "typeorm";
import { Packet } from "./entities/Packet";
import { ItineraryDay } from "./entities/ItineraryDay";
import { Marker } from "./entities/Marker";
import { Orders } from "./entities/Orders";
import { PacketFavorites } from "./entities/PacketFavorites";
import { PacketPurchase } from "./entities/PacketPurchase";
import { PaymentLog } from "./entities/PaymentLog";
import { RefundLog } from "./entities/RefundLog";
import { SellerPayout } from "./entities/SellerPayout";
import { User } from "./entities/User";
import { PacketShareAccess } from "./entities/PacketShareAccess";

export const AppDataSource = new DataSource({
  type: "postgres",
  url: "postgresql://neondb_owner:npg_TwHXdMoGNP60@ep-white-poetry-a88pnguq-pooler.eastus2.azure.neon.tech/travel-plan?sslmode=require",
  synchronize: false, // Set to false in production environment
  logging: process.env.NODE_ENV === "development",
  entities: [
    Packet,
    ItineraryDay,
    Marker,
    Orders,
    PacketFavorites,
    PacketPurchase,
    PaymentLog,
    RefundLog,
    SellerPayout,
    User,
    PacketShareAccess,
  ],
  migrations: ["lib/migrations/*.ts"],
  subscribers: ["lib/subscribers/*.ts"],
  ssl: process.env.NODE_ENV === "production" ? { rejectUnauthorized: false } : false,
});

// Initialize data source with singleton promise lock + retry logic (handles Neon cold-start delays)
let initPromise: Promise<void> | null = null;

export const initializeDatabase = async (retries = 5, delayMs = 2000): Promise<void> => {
  if (AppDataSource.isInitialized) return;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    let lastError: unknown;
    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        if (!AppDataSource.isInitialized) {
          await AppDataSource.initialize();
        }
        console.log("Database connection initialized successfully");
        return;
      } catch (error) {
        lastError = error;
        console.error(`Database init attempt ${attempt}/${retries} failed:`, error);
        if (attempt < retries) {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
      }
    }
    throw lastError;
  })();

  try {
    await initPromise;
  } finally {
    if (!AppDataSource.isInitialized) {
      initPromise = null;
    }
  }
}; 