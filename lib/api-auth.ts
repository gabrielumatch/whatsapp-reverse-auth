import { createHash, timingSafeEqual } from "crypto";
import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { API_ERRORS } from "@/lib/constants";

function unauthorized() {
    return NextResponse.json({ error: API_ERRORS.UNAUTHORIZED }, { status: 401 });
}

async function hasSession(): Promise<boolean> {
    const session = await auth();
    return !!session?.user;
}

/** Reads the key from `Authorization: Bearer <key>` or `x-api-key: <key>`. */
function getProvidedApiKey(request: Request): string | null {
    const header = request.headers.get("authorization");
    if (header) {
        const match = header.match(/^Bearer\s+(.+)$/i);
        if (match) return match[1].trim();
    }
    return request.headers.get("x-api-key")?.trim() || null;
}

/**
 * Compares the provided key with `API_KEY` in constant time. Both values are
 * hashed first so the comparison doesn't leak the key's length. Returns false
 * when `API_KEY` is unset or empty, so the API fails closed.
 */
export function isValidApiKey(provided: string | null): boolean {
    const expected = process.env.API_KEY;
    if (!expected || !provided) return false;
    const a = createHash("sha256").update(provided).digest();
    const b = createHash("sha256").update(expected).digest();
    return timingSafeEqual(a, b);
}

/**
 * Requires a signed-in dashboard session. Returns a 401 response to send
 * back, or null when the request may proceed.
 */
export async function requireSession(): Promise<NextResponse | null> {
    return (await hasSession()) ? null : unauthorized();
}

/**
 * Requires a valid API key (for server-to-server callers) or a signed-in
 * dashboard session. Returns a 401 response to send back, or null when the
 * request may proceed.
 */
export async function requireApiKeyOrSession(request: Request): Promise<NextResponse | null> {
    if (isValidApiKey(getProvidedApiKey(request))) return null;
    return (await hasSession()) ? null : unauthorized();
}
