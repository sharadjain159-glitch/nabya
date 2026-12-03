import { Router } from "express";
import { clerkClient, getAuth } from "@clerk/express";
import { eq } from "drizzle-orm";
import { RecordConversionIntentBody, RecordCompletedSignupBody } from "@workspace/api-zod";
import { db, marketplaceProviderAccounts } from "@workspace/db";
import { requestAttribution, trackConversionEvent, conversionDebug } from "../lib/conversions";

const router = Router();
export function completedSignupMatches(
  userId: string, sessionId: string, signUpId: string,
  user: { id: string; createdAt: number },
  session: { id: string; userId: string; clientId: string; createdAt: number },
  client: { id: string; signUpId: string | null; signInId: string | null; sessionIds: string[] },
  now = Date.now(),
) {
  // The supported complete SignUpResource signal must belong to this freshly
  // created user and its signup client/session, not an existing-user sign-in.
  return user.id === userId && session.id === sessionId && session.userId === userId &&
    client.id === session.clientId && client.signUpId === signUpId &&
    // A completed signup can coexist with an earlier sign-in attempt (OAuth
    // transfer). The matching signup, created account and session are decisive.
    client.sessionIds.includes(sessionId) &&
    user.createdAt <= now && now - user.createdAt < 10 * 60_000 &&
    Math.abs(session.createdAt - user.createdAt) < 10_000;
}
router.post("/conversions/intents", async (req, res) => {
  // Generated validators may strip extras: explicitly reject unknown keys.
  const parsed = RecordConversionIntentBody.safeParse(req.body);
  if (!parsed.success || Object.keys(req.body ?? {}).some((key) => !["name", "service", "attemptId"].includes(key))) {
    res.status(400).json({ error: "Invalid conversion intent" }); return;
  }
  const auth = getAuth(req);
  const userId = auth.userId ?? (process.env.NODE_ENV === "test" ? req.header("x-test-user-id") : undefined);
  if (parsed.data.name === "ProviderRegistrationStarted") {
    if (!userId) { res.status(401).end(); return; }
    try {
      const [owner] = await db.select().from(marketplaceProviderAccounts)
        .where(eq(marketplaceProviderAccounts.clerkUserId, userId));
      if (owner || parsed.data.service === "rides") { res.status(202).end(); return; }
    } catch { res.status(202).end(); return; }
  }
  await trackConversionEvent({
    name: parsed.data.name, identity: `${userId ?? "anonymous"}:${parsed.data.attemptId}`,
    origin: "client_intent", service: parsed.data.service, userId: userId ?? undefined,
    attribution: requestAttribution(req),
  });
  res.status(202).end();
});
router.post("/conversions/signup", async (req, res) => {
  const auth = getAuth(req);
  if (!auth.userId || !auth.sessionId) { res.status(401).end(); return; }
  const parsed = RecordCompletedSignupBody.safeParse(req.body);
  if (!parsed.success || Object.keys(req.body ?? {}).some((key) => key !== "signUpId")) {
    res.status(400).end(); return;
  }
  try {
    const [user, session] = await Promise.all([
      clerkClient.users.getUser(auth.userId), clerkClient.sessions.getSession(auth.sessionId),
    ]);
    const client = await clerkClient.clients.getClient(session.clientId);
    if (!completedSignupMatches(auth.userId, auth.sessionId, parsed.data.signUpId, user, session, client)) {
      res.status(403).end(); return;
    }
    await trackConversionEvent({
      name: "CustomerSignup", identity: auth.userId, userId: auth.userId,
      origin: "clerk_signup", occurredAt: new Date(user.createdAt), attribution: requestAttribution(req),
    });
  } catch { conversionDebug("CustomerSignup", "signup_verification_unavailable"); }
  res.status(202).end();
});
export default router;