import { NextRequest } from "next/server";
import { createCampaign, listCampaigns, countCampaigns } from "@/lib/outreach/campaigns";
import type { CampaignStatus } from "@/lib/outreach/types";
import { logger } from "@/lib/logger";
import { auth } from "@/lib/auth";
import { validateOffsetPaginationParams } from "@/lib/security/input-validation";

/**
 * GET /api/outreach/campaigns
 *
 * List campaigns with optional filtering and pagination.
 *
 * @query status - Filter by status (draft, active, paused, completed)
 * @query limit - Number of campaigns per page (default: 50)
 * @query offset - Offset for pagination (default: 0)
 */
export async function GET(request: NextRequest) {
  try {
    // 1. Check authentication
    const session = await auth();
    if (!session?.user) {
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }

    // 2. Parse query parameters
    const searchParams = request.nextUrl.searchParams;
    const status = searchParams.get("status");
    const search = searchParams.get("search") || undefined;
    const { limit, offset } = validateOffsetPaginationParams(
      searchParams.get("offset"),
      searchParams.get("limit"),
    );

    // 3. Build filters
    const filters: { status?: CampaignStatus; search?: string; limit: number; offset: number } = {
      status: status as CampaignStatus,
      search,
      limit,
      offset,
    };

    // 4. Fetch campaigns and total count
    const [campaigns, total] = await Promise.all([
      listCampaigns(filters),
      countCampaigns({ status: status as CampaignStatus, search }),
    ]);

    return Response.json(
      {
        campaigns,
        total,
        limit,
        offset,
      },
      { status: 200 },
    );
  } catch (error) {
    logger.error("Error listing campaigns:", error);

    return Response.json(
      {
        error: "Failed to fetch outreach campaigns from database",
        message: error instanceof Error ? error.message : "Unknown database error",
        details: "Could not load campaigns. Please try refreshing.",
      },
      { status: 500 },
    );
  }
}

/**
 * POST /api/outreach/campaigns
 *
 * Create a new campaign.
 *
 * @body name - Campaign name (required)
 * @body from_name - Sender name (optional, defaults to session user's name)
 * @body from_email - Sender email (optional, defaults to DEFAULT_FROM_EMAIL env var).
 *                    The real per-send `From:` is taken from the linked
 *                    `outreach_sender_accounts` row, not this column — this is
 *                    only a display/label on the campaign list.
 * @body reply_to - Reply-to email (optional)
 * @body status - Campaign status (default: draft)
 */
export async function POST(request: NextRequest) {
  try {
    // 1. Check authentication + admin role
    const session = await auth();
    if (!session?.user) {
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (!["admin", "super_admin"].includes(session.user.role)) {
      return Response.json({ error: "Forbidden" }, { status: 403 });
    }

    // 2. Parse request body
    let data;
    try {
      data = await request.json();
    } catch {
      return Response.json({ error: "Invalid JSON in request body" }, { status: 400 });
    }

    // 3. Validate name (the only field the user actually fills in)
    const { name } = data;

    if (!name || typeof name !== "string") {
      return Response.json({ error: "Campaign name is required" }, { status: 400 });
    }

    // 4. Resolve from_name / from_email with sensible fallbacks.
    //
    // The campaign's `from_email` is a display/label only — the real `From:`
    // for each send is pulled from the `outreach_sender_accounts` row linked
    // to the campaign (see lib/outreach/sending/sender.ts). So we don't need
    // the caller to provide a valid mailbox at create time; we just need a
    // non-null value to satisfy the `from_email NOT NULL` constraint.
    //
    // Order of preference:
    //   1. Explicit `from_email` in request body (validated)
    //   2. `DEFAULT_FROM_EMAIL` env var
    //   3. Session user email (only if it passes the regex)
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

    let fromEmail: string | undefined;
    if (typeof data.from_email === "string" && data.from_email.length > 0) {
      if (!emailRegex.test(data.from_email)) {
        return Response.json({ error: "Invalid sender email format" }, { status: 400 });
      }
      fromEmail = data.from_email;
    } else if (process.env.DEFAULT_FROM_EMAIL && emailRegex.test(process.env.DEFAULT_FROM_EMAIL)) {
      fromEmail = process.env.DEFAULT_FROM_EMAIL;
    } else if (session.user.email && emailRegex.test(session.user.email)) {
      fromEmail = session.user.email;
    }

    if (!fromEmail) {
      return Response.json(
        {
          error:
            "No valid sender email available. Set DEFAULT_FROM_EMAIL in the environment or pass `from_email` in the request body.",
        },
        { status: 400 },
      );
    }

    const fromName =
      typeof data.from_name === "string" && data.from_name.length > 0
        ? data.from_name
        : session.user.name || "Campaign Owner";

    if (data.reply_to && !emailRegex.test(data.reply_to)) {
      return Response.json({ error: "Invalid reply-to email format" }, { status: 400 });
    }

    // 5. Create campaign with owner_id
    const campaign = await createCampaign({
      ...data,
      from_name: fromName,
      from_email: fromEmail,
      owner_id: session.user.id,
    });

    if (!campaign) {
      return Response.json(
        {
          error: "Failed to create outreach campaign in database",
          details: "Campaign creation returned no data. Please try again.",
        },
        { status: 500 },
      );
    }

    return Response.json(
      {
        campaign,
      },
      { status: 201 },
    );
  } catch (error) {
    logger.error("Error creating campaign:", error);

    return Response.json(
      {
        error: "Failed to create outreach campaign",
        message: error instanceof Error ? error.message : "Unknown error",
        details: "Could not save campaign to database. Please check your input and try again.",
      },
      { status: 500 },
    );
  }
}
