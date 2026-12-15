import { NextRequest, NextResponse } from "next/server";
import Redis from "ioredis";
import { requireSession } from "@/lib/api-auth";

export async function GET(req: NextRequest) {
  const denied = await requireSession();
  if (denied) return denied;

  const searchParams = req.nextUrl.searchParams;
  const chatId = searchParams.get("chatId");

  if (!chatId) {
    return NextResponse.json({ error: "Missing chatId" }, { status: 400 });
  }

  // Create a dedicated Redis client for this subscription
  // We use the same connection string as the app
  const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';
  const subscriber = new Redis(redisUrl);

  const stream = new ReadableStream({
    async start(controller) {
      // Subscribe to the channel
      const channel = `updates:chat:${chatId}`;
      
      try {
        await subscriber.subscribe(channel);
        
        subscriber.on("message", (chan, message) => {
            if (chan === channel) {
                // Send SSE event
                const data = `data: ${message}\n\n`;
                controller.enqueue(new TextEncoder().encode(data));
            }
        });

        // Send a ping to keep connection alive
        const keepAlive = setInterval(() => {
            controller.enqueue(new TextEncoder().encode(": keepalive\n\n"));
        }, 15000);

        // Cleanup when stream closes
        req.signal.addEventListener("abort", () => {
            clearInterval(keepAlive);
            subscriber.quit();
        });

      } catch (err) {
        console.error("Redis subscription error:", err);
        controller.error(err);
      }
    },
    cancel() {
        subscriber.quit();
    }
  });

  return new NextResponse(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
    },
  });
}
