import { NextResponse } from "next/server";
import { getRecentActivity } from "@/lib/data/dashboard";
import { apiHandler } from "@/lib/api-handler";
import { requireSession } from "@/lib/api-auth";
import { connection } from "next/server";

export async function GET() {
    return apiHandler(async () => {
        const denied = await requireSession();
        if (denied) return denied;

        await connection();
        const data = await getRecentActivity();
        return NextResponse.json(data);
    });
}
