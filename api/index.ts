import "reflect-metadata";
import "dotenv/config";
import express, { Express } from "express";
import { checkJwt, handleAuthError, extractUser } from "./middleware/auth";
import { requestLoggingMiddleware, errorLoggingMiddleware } from "./middleware/logging";
import packetsRouter from "./packets";
import sharedRouter from "./shared";
import aiRouter from "./ai";
import routeRouter from "./route";
import { marketplacePublicRouter, marketplaceAuthRouter } from "./marketplace";
import { creatorPublicRouter, creatorAuthRouter } from "./creator";
import { initializeDatabase } from "../lib/data-source";

const app: Express = express();

// Initialize database connection (non-fatal — routes handle DB not being ready)
initializeDatabase().catch((error) => {
  console.error("Database initialization failed:", error);
});

// Body parsing middleware — limit raised to handle base64 image payloads
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));

// Request logging middleware - must be before other middleware
app.use(requestLoggingMiddleware);

// CORS configuration
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader(
    "Access-Control-Allow-Methods",
    "GET, POST, PUT, PATCH, DELETE, OPTIONS"
  );
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Access-Control-Allow-Credentials", "true");

  // Handle preflight requests
  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  next();
});

app.get("/", (req, res) => res.send("Express on Vercel with TypeORM!"));

// Ensure database is initialized before handling DB-backed routes (prevents cold-start 500s)
const ensureDbReady: express.RequestHandler = async (_req, res, next) => {
  try {
    await initializeDatabase(3, 1500);
    next();
  } catch (error) {
    console.error("Database unavailable:", error);
    res.status(503).json({
      success: false,
      message: "Database temporarily unavailable, please retry",
    });
  }
};

// Register shared routes (no authentication required)
app.use("/api/shared", ensureDbReady, sharedRouter);

// Register public marketplace routes (browse & detail with optional auth)
app.use("/api/marketplace", ensureDbReady, marketplacePublicRouter);

// Register public creator/review/webhook routes
app.use("/api", ensureDbReady, creatorPublicRouter);

// Register Gaode transit routing route
app.use("/api/route", routeRouter);

// Apply Auth0 middleware to authenticated routes
app.use(checkJwt);
app.use(extractUser); // Extract user information
app.use(handleAuthError);

// Register authenticated marketplace routes (favorite, acquire, clone, library)
app.use("/api/marketplace", ensureDbReady, marketplaceAuthRouter);

// Register authenticated creator/redeem/review/stripe routes
app.use("/api", ensureDbReady, creatorAuthRouter);

// Example route: demonstrate how to get user ID
app.get("/user/profile", (req, res) => {
  const userId = req.user?.sub;
  const userEmail = req.user?.email;
  const userName = req.user?.name;

  res.json({
    message: "User information retrieved successfully",
    userId,
    userEmail,
    userName,
  });
});

// Register packets routes (authentication required)
app.use("/api/packets", ensureDbReady, packetsRouter);

// Register AI routes (authentication required)
app.use("/api/ai", aiRouter);

// Error logging middleware - must be after all routes
app.use(errorLoggingMiddleware);

// Final JSON error fallback
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (res.headersSent) return;
  res.status(err?.status || 500).json({
    success: false,
    message: err?.status && err.status < 500 ? err.message : "Internal server error",
  });
});

if (!process.env.VERCEL && require.main === module) {
  app.listen(3000, () => console.log("Server ready on port 3000 with TypeORM."));
}

export default app;
