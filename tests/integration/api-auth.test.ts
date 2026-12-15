/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import fs from 'fs';
import path from 'path';
import { auth } from '@/auth';
import { prisma } from '@/lib/prisma';
import Redis from 'ioredis';
import { isValidApiKey } from '@/lib/api-auth';
import * as challengeRoute from '../../app/api/auth/challenge/route';
import * as messagesRoute from '../../app/api/messages/route';
import * as sessionsRoute from '../../app/api/sessions/route';
import * as streamChatsRoute from '../../app/api/stream/chats/route';
import * as mediaRoute from '../../app/api/media/[...path]/route';

vi.mock('@/auth', () => ({ auth: vi.fn() }));

vi.mock('ioredis', () => ({ default: vi.fn() }));

vi.mock('@/lib/auth/challenge-manager', () => ({
    ChallengeManager: {
        create: vi.fn().mockResolvedValue({ token: 'ABC12345', status: 'pending' }),
        get: vi.fn().mockResolvedValue({ token: 'ABC12345', status: 'verified' }),
    }
}));

vi.mock('@/lib/data/get-active-session', () => ({
    getActiveSessionId: vi.fn().mockResolvedValue(null)
}));

vi.mock('@/lib/prisma', () => ({
    prisma: {
        session: { findUnique: vi.fn(), findMany: vi.fn().mockResolvedValue([]) },
        chat: { findUnique: vi.fn().mockResolvedValue(null) },
        message: { create: vi.fn() },
    }
}));

vi.mock('next/server', async (importOriginal) => {
    const actual = await importOriginal<typeof import('next/server')>();
    return { ...actual, connection: vi.fn().mockResolvedValue(undefined) };
});

const API_KEY = 'correct-horse-battery-staple';
const signedIn = { user: { email: 'admin@example.com' } };

function challengePost(headers: Record<string, string> = {}) {
    return new NextRequest('http://localhost/api/auth/challenge', {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
    });
}

function challengeGet(headers: Record<string, string> = {}) {
    return new NextRequest('http://localhost/api/auth/challenge?token=ABC12345', { headers });
}

beforeEach(() => {
    vi.clearAllMocks();
    (auth as any).mockResolvedValue(null);
    vi.stubEnv('API_KEY', API_KEY);
});

afterEach(() => {
    vi.unstubAllEnvs();
});

describe('isValidApiKey', () => {
    it('accepts the configured key', () => {
        expect(isValidApiKey(API_KEY)).toBe(true);
    });

    it('rejects a different key, including a prefix of the real one', () => {
        expect(isValidApiKey('wrong')).toBe(false);
        expect(isValidApiKey(API_KEY.slice(0, -1))).toBe(false);
    });

    it('fails closed when API_KEY is unset or empty', () => {
        vi.stubEnv('API_KEY', '');
        expect(isValidApiKey('')).toBe(false);
        expect(isValidApiKey('anything')).toBe(false);
        vi.stubEnv('API_KEY', undefined);
        expect(isValidApiKey('anything')).toBe(false);
    });
});

describe('Challenge API authentication', () => {
    it('rejects a request with no credentials', async () => {
        const res = await challengeRoute.POST(challengePost());
        expect(res.status).toBe(401);
        expect((await challengeRoute.GET(challengeGet())).status).toBe(401);
    });

    it('accepts the key as a Bearer token', async () => {
        const res = await challengeRoute.POST(challengePost({ authorization: `Bearer ${API_KEY}` }));
        expect(res.status).toBe(200);
        expect((await res.json()).token).toBe('ABC12345');
    });

    it('accepts the key in x-api-key', async () => {
        const res = await challengeRoute.GET(challengeGet({ 'x-api-key': API_KEY }));
        expect(res.status).toBe(200);
        expect((await res.json()).status).toBe('verified');
    });

    it('rejects a wrong key', async () => {
        expect((await challengeRoute.POST(challengePost({ authorization: 'Bearer nope' }))).status).toBe(401);
        expect((await challengeRoute.GET(challengeGet({ 'x-api-key': 'nope' }))).status).toBe(401);
    });

    it('rejects every key when API_KEY is not configured', async () => {
        vi.stubEnv('API_KEY', '');
        const res = await challengeRoute.POST(challengePost({ authorization: 'Bearer ' }));
        expect(res.status).toBe(401);
        const res2 = await challengeRoute.GET(challengeGet({ 'x-api-key': 'undefined' }));
        expect(res2.status).toBe(401);
    });

    it('accepts a dashboard session instead of a key', async () => {
        (auth as any).mockResolvedValue(signedIn);
        const res = await challengeRoute.POST(challengePost());
        expect(res.status).toBe(200);
    });
});

describe('Inbox API authentication', () => {
    it('rejects sending a message without a session, before touching the database', async () => {
        const req = new NextRequest('http://localhost/api/messages', {
            method: 'POST',
            body: JSON.stringify({
                chat_id: '00000000-0000-4000-8000-000000000000',
                session_id: 's',
                content: 'hi',
            }),
        });
        const res = await messagesRoute.POST(req);
        expect(res.status).toBe(401);
        expect(prisma.chat.findUnique).not.toHaveBeenCalled();
        expect(prisma.message.create).not.toHaveBeenCalled();
    });

    it('does not accept the API key on inbox routes', async () => {
        const res = await sessionsRoute.GET();
        expect(res.status).toBe(401);
        expect(prisma.session.findMany).not.toHaveBeenCalled();
    });

    it('accepts a signed-in session', async () => {
        (auth as any).mockResolvedValue(signedIn);
        const res = await sessionsRoute.GET();
        expect(res.status).toBe(200);
        expect(prisma.session.findMany).toHaveBeenCalled();

        const req = new NextRequest('http://localhost/api/messages', {
            method: 'POST',
            body: JSON.stringify({
                chat_id: '00000000-0000-4000-8000-000000000000',
                session_id: 's',
                content: 'hi',
            }),
        });
        // Authenticated: the handler runs and reports the missing chat.
        expect((await messagesRoute.POST(req)).status).toBe(404);
    });

    it('rejects an SSE stream without a session, before connecting to Redis', async () => {
        const req = new NextRequest('http://localhost/api/stream/chats?sessionId=s');
        const res = await streamChatsRoute.GET(req);
        expect(res.status).toBe(401);
        expect(Redis).not.toHaveBeenCalled();
    });

    it('rejects media without a session', async () => {
        const req = new NextRequest('http://localhost/api/media/whatsapp-media/s/a.jpg');
        const res = await mediaRoute.GET(req, { params: Promise.resolve({ path: ['whatsapp-media', 's', 'a.jpg'] }) });
        expect(res.status).toBe(401);
    });

    it('refuses media paths outside the media directory', async () => {
        (auth as any).mockResolvedValue(signedIn);
        const req = new NextRequest('http://localhost/api/media/x');
        const res = await mediaRoute.GET(req, { params: Promise.resolve({ path: ['whatsapp-media', '..', '..', 'package.json'] }) });
        expect(res.status).toBe(400);
    });
});

describe('Route coverage', () => {
    // Routes that are public on purpose.
    const PUBLIC_ROUTES = new Set([
        'app/api/auth/[...nextauth]/route.ts', // Auth.js sign-in, session and CSRF endpoints
        'app/api/auth/register/route.ts', // first-account sign-up, closed afterwards
    ]);

    function findRoutes(dir: string): string[] {
        return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) return findRoutes(full);
            return entry.name === 'route.ts' ? [full] : [];
        });
    }

    it('guards every API route that is not public on purpose', () => {
        const root = path.resolve(__dirname, '../..');
        const routes = findRoutes(path.join(root, 'app/api')).map((f) => path.relative(root, f));
        expect(routes.length).toBeGreaterThan(10);

        const unguarded = routes.filter(
            (route) => !PUBLIC_ROUTES.has(route)
                && !fs.readFileSync(path.join(root, route), 'utf8').includes('@/lib/api-auth')
        );
        expect(unguarded).toEqual([]);
    });
});
