import crypto from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import type { Config } from "../config.js";
import type { Database } from "../db/index.js";
import {
  hashPassword,
  requireAuth,
  signJwt,
  verifyPassword,
  type AuthenticatedRequest,
} from "../lib/auth.js";
import { AppError, asyncHandler } from "../lib/errors.js";
import type { UserRecord, UserRole } from "../types.js";

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6).max(128),
  name: z.string().min(1).max(120),
  role: z
    .enum(["customer", "restaurant", "rider", "admin"])
    .default("customer"),
  location: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    })
    .optional(),
  capacity: z.number().int().min(1).max(10).optional(),
  avg_prep_seconds: z.number().int().min(60).max(7200).optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

export function createAuthRouter(config: Config, db: Database): Router {
  const router = Router();

  router.post(
    "/register",
    asyncHandler(async (req, res) => {
      const body = registerSchema.parse(req.body);
      if (body.role === "admin" && config.nodeEnv === "production") {
        const secret = process.env.ADMIN_SIGNUP_SECRET;
        if (!secret || req.get("x-admin-secret") !== secret) {
          throw new AppError(403, "FORBIDDEN", "Admin signup is disabled");
        }
      }
      const email = body.email.toLowerCase();
      const existing = await db.get<{ id: string }>(
        `SELECT id FROM users WHERE email = ?`,
        [email],
      );
      if (existing) {
        throw new AppError(
          409,
          "EMAIL_EXISTS",
          "An account with this email already exists",
        );
      }

      const prefix =
        body.role === "restaurant"
          ? "rest"
          : body.role === "rider"
            ? "rider"
            : body.role === "admin"
              ? "admin"
              : "cust";
      const id = `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
      const now = Date.now();
      const passwordHash = hashPassword(body.password);

      await db.withTransaction(async (tx) => {
        await tx.run(
          `INSERT INTO users (id, email, password_hash, role, name, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [id, email, passwordHash, body.role, body.name, now],
        );

        if (body.role === "restaurant") {
          await tx.run(
            `INSERT INTO restaurants (id, name, lat, lng, avg_prep_seconds, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [
              id,
              body.name,
              body.location?.lat ?? config.defaultCityLat,
              body.location?.lng ?? config.defaultCityLng,
              body.avg_prep_seconds ?? 900,
              now,
            ],
          );
        }

        if (body.role === "rider") {
          await tx.run(
            `INSERT INTO riders (id, capacity, active_load, status, created_at, updated_at)
             VALUES (?, ?, 0, 'OFFLINE', ?, ?)`,
            [id, body.capacity ?? 2, now, now],
          );
        }
      });

      const token = signJwt(
        { sub: id, role: body.role as UserRole, name: body.name, email },
        config.jwtSecret,
        config.jwtExpiresInSeconds,
      );

      res.status(201).json({
        user: { id, email, name: body.name, role: body.role },
        token,
      });
    }),
  );

  router.post(
    "/login",
    asyncHandler(async (req, res) => {
      const body = loginSchema.parse(req.body);
      const email = body.email.toLowerCase();
      const user = await db.get<UserRecord>(
        `SELECT * FROM users WHERE email = ?`,
        [email],
      );
      if (!user || !verifyPassword(body.password, user.password_hash)) {
        throw new AppError(
          401,
          "INVALID_CREDENTIALS",
          "Invalid email or password",
        );
      }

      const token = signJwt(
        { sub: user.id, role: user.role, name: user.name, email: user.email },
        config.jwtSecret,
        config.jwtExpiresInSeconds,
      );

      res.status(200).json({
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
        },
        token,
      });
    }),
  );

  router.get(
    "/me",
    requireAuth(config.jwtSecret),
    asyncHandler(async (req: AuthenticatedRequest, res) => {
      res.status(200).json({ user: req.user });
    }),
  );

  return router;
}
