import { auth } from "express-oauth2-jwt-bearer";
import { Request } from "express";

// Auth0 config
const auth0Config = {
  domain: process.env.AUTH0_DOMAIN || "dev-jm3p0fl7ukqun2o5.us.auth0.com",
  audience: process.env.AUTH0_AUDIENCE || "https://travel-plan-api",
};

// Extend Request interface to include user
declare global {
  namespace Express {
    interface Request {
      user?: {
        sub: string; // Auth0 user ID
        email?: string;
        name?: string;
        [key: string]: any;
      };
    }
  }
}

// JWT verification middleware
export const checkJwt = auth({
  audience: "https://travel-plan-api",
  issuerBaseURL: "https://dev-jm3p0fl7ukqun2o5.us.auth0.com/",
  tokenSigningAlg: "RS256",
});

// Middleware to extract user information from verified JWT claims (avoids per-request /userinfo latency)
export const extractUser = async (req: Request, res: any, next: any) => {
  try {
    if (req.auth?.payload) {
      const payload = req.auth.payload as Record<string, any>;
      req.user = {
        sub: payload.sub as string,
        email: payload.email as string | undefined,
        name: (payload.name || payload.nickname) as string | undefined,
        nickname: payload.nickname as string | undefined,
        ...payload,
      };
    }
    next();
  } catch (error) {
    next(error);
  }
};

// Error handling middleware
export const handleAuthError = (err: any, req: any, res: any, next: any) => {
  if (
    err?.status === 401 ||
    err?.status === 403 ||
    err?.name === "UnauthorizedError" ||
    err?.name === "InvalidTokenError" ||
    err?.name === "InvalidRequestError" ||
    err?.name === "InsufficientScopeError"
  ) {
    return res.status(err.status || 401).json({
      success: false,
      message: err.message || "Invalid or missing authentication token",
    });
  }
  next(err);
};
