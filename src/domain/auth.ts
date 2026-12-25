import argon2 from 'argon2';
import { SignJWT, jwtVerify } from 'jose';
import { z } from 'zod';
import type { Caller, Ctx, TokenKind } from '../context.js';
import { withUserLock, type Tx } from '../db.js';
import { AppError } from '../errors.js';
import { ALLERGENS, DIETS } from '../guardrails/policy.js';
import { distanceKm, type Point } from './geo.js';

const TTL: Record<TokenKind, string> = { session: '12h', mcp: '7d', agent: '15m' };
const ISSUER = 'twiggy';
const AUDIENCE = 'twiggy-api';
const key = (ctx: Ctx) => new TextEncoder().encode(ctx.config.JWT_SECRET);

export async function issueToken(ctx: Ctx, userId: string, kind: TokenKind): Promise<string> {
  const user = await ctx.db.user.findUniqueOrThrow({ where: { id: userId } });
  return new SignJWT({ kind, tv: user.tokenVersion })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(userId)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(TTL[kind])
    .sign(key(ctx));
}

/** Single token verifier, to be shared by the REST API and the MCP endpoint. */
export async function verifyToken(ctx: Ctx, token: string): Promise<Caller> {
  const invalid = new AppError(401, 'UNAUTHORIZED', 'Missing, invalid or expired token');
  let payload;
  try {
    ({ payload } = await jwtVerify(token, key(ctx), {
      algorithms: ['HS256'], issuer: ISSUER, audience: AUDIENCE, requiredClaims: ['sub', 'exp'],
    }));
  } catch {
    throw invalid;
  }
  const parsed = z.object({ sub: z.string(), kind: z.enum(['session', 'mcp', 'agent']), tv: z.number() }).safeParse(payload);
  if (!parsed.success) throw invalid;
  const user = await ctx.db.user.findUnique({ where: { id: parsed.data.sub }, select: { tokenVersion: true } });
  if (!user || user.tokenVersion !== parsed.data.tv) throw invalid;
  return { userId: parsed.data.sub, kind: parsed.data.kind };
}

export const ProfileInput = z.strictObject({
  diet: z.enum(DIETS),
  allergens: z.array(z.enum(ALLERGENS)).max(ALLERGENS.length).default([]),
  city: z.string().trim().min(1).max(50),
  budget: z.number().int().positive().max(1_000_000).optional(),
});
export type ProfileInput = z.infer<typeof ProfileInput>;
export const RegistrationProfileInput = ProfileInput.extend({
  address: z.string().trim().min(5).max(300),
});
export type RegistrationProfileInput = z.infer<typeof RegistrationProfileInput>;
export const DEFAULT_BUDGET = 500;

/** The dataset has no user addresses, so the default is the centroid of the city's restaurants. */
export async function resolveCity(tx: Tx, city: string): Promise<Point & { city: string }> {
  const rows = await tx.restaurant.findMany({
    where: { city: { equals: city, mode: 'insensitive' } },
    select: { city: true, lat: true, lng: true },
  });
  if (!rows.length) throw new AppError(400, 'UNSUPPORTED_CITY', `Twiggy does not serve "${city}"`);
  const mean = (f: (r: (typeof rows)[number]) => number) => rows.reduce((s, r) => s + f(r), 0) / rows.length;
  return { city: rows[0]!.city, lat: mean((r) => r.lat), lng: mean((r) => r.lng) };
}

async function createUser(
  ctx: Ctx,
  profile: ProfileInput & { address?: string; budget?: number },
  credentials?: { email: string; passwordHash: string },
) {
  const place = await resolveCity(ctx.db, profile.city);
  return ctx.db.user.create({
    data: {
      ...credentials,
      profile: {
        create: {
          diet: profile.diet, allergens: [...new Set(profile.allergens)], budget: profile.budget ?? null,
          city: place.city, lat: place.lat, lng: place.lng,
          address: profile.address ?? null,
        },
      },
      cart: { create: {} },
    },
  });
}

const hashOptions = { type: argon2.argon2id } as const;
let dummyHash: Promise<string> | undefined;

export async function register(ctx: Ctx, email: string, password: string, profile: RegistrationProfileInput) {
  const passwordHash = await argon2.hash(password, hashOptions);
  try {
    const user = await createUser(ctx, {
      ...profile,
      budget: profile.budget ?? DEFAULT_BUDGET,
    }, { email: email.toLowerCase(), passwordHash });
    return issueToken(ctx, user.id, 'session');
  } catch (e) {
    if ((e as { code?: string }).code === 'P2002') throw new AppError(409, 'EMAIL_TAKEN', 'Email is already registered');
    throw e;
  }
}

export async function login(ctx: Ctx, email: string, password: string) {
  const user = await ctx.db.user.findUnique({ where: { email: email.toLowerCase() } });
  // Verify against a dummy hash for unknown users so timing does not reveal accounts.
  dummyHash ??= argon2.hash('not-a-real-password', hashOptions);
  const ok = await argon2.verify(user?.passwordHash ?? (await dummyHash), password);
  if (!user?.passwordHash || !ok) throw new AppError(401, 'BAD_CREDENTIALS', 'Wrong email or password');
  return issueToken(ctx, user.id, 'session');
}

export async function createEvalToken(ctx: Ctx, profile: ProfileInput) {
  const user = await createUser(ctx, profile);
  return issueToken(ctx, user.id, 'mcp');
}

export async function updateProfile(
  ctx: Ctx,
  userId: string,
  patch: Partial<ProfileInput> & { budget?: number | null; lat?: number; lng?: number; address?: string },
) {
  // Same user lock as checkout, so a safety setting cannot change midway through an order.
  return withUserLock(ctx.db, userId, async (tx) => {
  const current = await tx.userProfile.findUniqueOrThrow({ where: { userId } });
  const place = await resolveCity(tx, patch.city ?? current.city);
  const moved = place.city !== current.city;
  const lat = patch.lat ?? (moved ? place.lat : current.lat);
  const lng = patch.lng ?? (moved ? place.lng : current.lng);
  if (distanceKm({ lat, lng }, place) > 60) {
    throw new AppError(400, 'ADDRESS_OUTSIDE_CITY', `Delivery location is not in ${place.city}`);
  }
  return tx.userProfile.update({ where: { userId }, data: { ...patch, city: place.city, lat, lng } });
  });
}
