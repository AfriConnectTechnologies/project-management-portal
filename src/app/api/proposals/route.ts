import { NextRequest, NextResponse } from "next/server";
import { db, proposals } from "@/db";
import { and, desc, ilike, or, eq, sql, type SQL, inArray } from "drizzle-orm";
import { getSession } from "@/lib/auth";
import { canAccessDonor, canAccessProject, ensureEditAccess, getAccessibleProposalIds } from "@/lib/rbac";
import { logAuditEvent } from "@/lib/audit";
import { isUuid } from "@/lib/validation";
import { ensureNotDonor } from "@/lib/donor-access";
import { checkTorTemplate, datesOutOfOrder, getTemplateSectionsSnapshot, parseProposalFields } from "./proposal-input";
import { isProposalStatus } from "./workflow";

type ProposalType = "grant" | "tor";
const proposalTypes = new Set<ProposalType>(["grant", "tor"]);

function buildLookupText(payload: {
  title: string;
  description?: string | null;
  notes?: string | null;
  torCode?: string | null;
  torSubmissionRef?: string | null;
}) {
  return [payload.title, payload.description, payload.notes, payload.torCode, payload.torSubmissionRef]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .join(" ")
    .trim();
}

export async function GET(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const donorError = ensureNotDonor(session.user);
    if (donorError) return donorError;

    const url = new URL(request.url);
    const q = url.searchParams.get("q")?.trim() || "";
    const status = url.searchParams.get("status");
    const donorId = url.searchParams.get("donorId");
    const projectId = url.searchParams.get("projectId");
    const proposalType = url.searchParams.get("proposalType");
    const page = Math.max(1, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1);
    const limit = Math.min(100, Math.max(1, Number.parseInt(url.searchParams.get("limit") || "25", 10) || 25));
    const offset = (page - 1) * limit;
    if ((donorId && !isUuid(donorId)) || (projectId && !isUuid(projectId))) {
      return NextResponse.json({ error: "Invalid id filter" }, { status: 400 });
    }
    const accessibleProposalIds = await getAccessibleProposalIds(session.user);

    if (accessibleProposalIds?.length === 0) {
      return NextResponse.json({
        proposals: [],
        pagination: { total: 0, page, limit },
      });
    }

    const conditions: SQL<unknown>[] = [];
    if (accessibleProposalIds) {
      conditions.push(inArray(proposals.id, accessibleProposalIds));
    }
    if (status && status !== "all" && isProposalStatus(status)) {
      conditions.push(eq(proposals.status, status));
    }
    if (donorId) {
      conditions.push(eq(proposals.donorId, donorId));
    }
    if (projectId) {
      conditions.push(eq(proposals.projectId, projectId));
    }
    if (proposalType && proposalType !== "all" && proposalTypes.has(proposalType as ProposalType)) {
      conditions.push(eq(proposals.proposalType, proposalType as ProposalType));
    }
    if (q.length > 0) {
      conditions.push(
        or(
          ilike(proposals.title, `%${q}%`),
          ilike(proposals.description, `%${q}%`),
          ilike(proposals.notes, `%${q}%`),
          ilike(proposals.torCode, `%${q}%`),
          ilike(proposals.torSubmissionRef, `%${q}%`),
          ilike(proposals.lookupText, `%${q}%`)
        )!
      );
    }
    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const allProposals = await db.query.proposals.findMany({
      where: whereClause,
      with: {
        donor: true,
        project: {
          columns: { id: true, name: true },
        },
        creator: {
          columns: { id: true, firstName: true, lastName: true },
        },
        template: {
          columns: { id: true, name: true, category: true },
        },
      },
      orderBy: [desc(proposals.createdAt)],
      limit,
      offset,
    });

    const countResult = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(proposals)
      .where(whereClause);

    return NextResponse.json({
      proposals: allProposals,
      pagination: {
        total: countResult[0]?.count ?? 0,
        page,
        limit,
      },
    });
  } catch (error) {
    console.error("Error fetching proposals:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    const accessError = ensureEditAccess(session?.user);
    if (accessError) return accessError;
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }
    if (body.amountRequested === undefined || body.amountRequested === null || body.amountRequested === "") {
      return NextResponse.json({ error: "Title and amount requested are required" }, { status: 400 });
    }

    const parsed = parseProposalFields(body, false);
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }
    const input = parsed.data;

    if (datesOutOfOrder(input.startDate, input.endDate)) {
      return NextResponse.json({ error: "End date can't be before the start date" }, { status: 400 });
    }

    if (input.proposalType === "tor") {
      const templateError = await checkTorTemplate(input.templateId, input.templateData, { requireActive: true });
      if (templateError) {
        return NextResponse.json({ error: templateError.error }, { status: templateError.status });
      }
    }

    if (input.projectId) {
      const canUseProject = await canAccessProject(session.user, input.projectId);
      if (!canUseProject) {
        return NextResponse.json({ error: "Project not found" }, { status: 404 });
      }
    }

    if (input.donorId) {
      const canUseDonor = await canAccessDonor(session.user, input.donorId);
      if (!canUseDonor) {
        return NextResponse.json({ error: "Donor not found" }, { status: 404 });
      }
    }

    const templateSections = await getTemplateSectionsSnapshot(input.templateId);

    const [newProposal] = await db
      .insert(proposals)
      .values({
        title: input.title!,
        proposalType: input.proposalType ?? "grant",
        donorId: input.donorId ?? null,
        projectId: input.projectId ?? null,
        templateId: input.templateId ?? null,
        status: "draft",
        amountRequested: input.amountRequested!,
        amountApproved: null,
        currency: input.currency ?? "ETB",
        torCode: input.torCode ?? null,
        torSubmissionRef: input.torSubmissionRef ?? null,
        templateData: input.templateData ?? null,
        templateSections,
        lookupText: buildLookupText({
          title: input.title!,
          description: input.description,
          notes: input.notes,
          torCode: input.torCode,
          torSubmissionRef: input.torSubmissionRef,
        }),
        startDate: input.startDate ?? null,
        endDate: input.endDate ?? null,
        description: input.description ?? null,
        notes: input.notes ?? null,
        createdBy: session.userId,
      })
      .returning();

    await logAuditEvent({
      actorUserId: session.userId,
      action: "create",
      entityType: "proposal",
      entityId: newProposal.id,
      changes: { after: newProposal },
      request,
    });

    return NextResponse.json({ proposal: newProposal }, { status: 201 });
  } catch (error) {
    console.error("Error creating proposal:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
