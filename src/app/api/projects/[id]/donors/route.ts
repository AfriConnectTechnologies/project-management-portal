import { NextRequest, NextResponse } from "next/server";
import { db, projectDonors, projects, donors } from "@/db";
import { eq, and } from "drizzle-orm";
import { getSession } from "@/lib/auth";
import { canAccessProject, ensureProjectManageAccess } from "@/lib/rbac";
import { isUuid, parseText } from "@/lib/validation";

const DONOR_LINK_STATUSES: ReadonlySet<string> = new Set(["active", "pending", "completed", "withdrawn"]);
type DonorLinkStatus = typeof projectDonors.$inferSelect.status;

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id } = await params;
    if (!isUuid(id) || !(await canAccessProject(session.user, id))) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }

    const project = await db.query.projects.findFirst({
      where: eq(projects.id, id),
      columns: { id: true },
    });

    if (!project) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }

    const links = await db.query.projectDonors.findMany({
      where: eq(projectDonors.projectId, id),
      with: {
        donor: {
          columns: { id: true, name: true, type: true, email: true, contactPerson: true, isActive: true },
        },
      },
    });

    return NextResponse.json({ projectDonors: links });
  } catch (error) {
    console.error("Error fetching project donors:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id } = await params;
    if (!isUuid(id)) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    const accessError = await ensureProjectManageAccess(session.user, id);
    if (accessError) return accessError;
    const body = await request.json().catch(() => null);
    const { donorId, status, notes } = (body ?? {}) as Record<string, unknown>;

    if (!isUuid(donorId as string)) {
      return NextResponse.json({ error: "A valid donor ID is required" }, { status: 400 });
    }
    if (status !== undefined && status !== null && status !== "" && (typeof status !== "string" || !DONOR_LINK_STATUSES.has(status))) {
      return NextResponse.json({ error: "Invalid donor status" }, { status: 400 });
    }
    const parsedNotes = parseText(notes, 10000);
    if (parsedNotes === undefined) {
      return NextResponse.json({ error: "Invalid notes" }, { status: 400 });
    }

    const donor = await db.query.donors.findFirst({
      where: eq(donors.id, donorId as string),
      columns: { id: true },
    });
    if (!donor) {
      return NextResponse.json({ error: "Donor not found" }, { status: 400 });
    }

    const existing = await db.query.projectDonors.findFirst({
      where: and(
        eq(projectDonors.projectId, id),
        eq(projectDonors.donorId, donorId as string)
      ),
    });

    if (existing) {
      return NextResponse.json({ error: "Donor is already linked to this project" }, { status: 409 });
    }

    const [link] = await db
      .insert(projectDonors)
      .values({
        projectId: id,
        donorId: donorId as string,
        status: (status || "active") as DonorLinkStatus,
        notes: parsedNotes,
      })
      .returning();

    const fullLink = await db.query.projectDonors.findFirst({
      where: eq(projectDonors.id, link.id),
      with: {
        donor: {
          columns: { id: true, name: true, type: true, email: true, contactPerson: true, isActive: true },
        },
      },
    });

    return NextResponse.json({ projectDonor: fullLink }, { status: 201 });
  } catch (error) {
    console.error("Error linking donor to project:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id } = await params;
    if (!isUuid(id)) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    const accessError = await ensureProjectManageAccess(session.user, id);
    if (accessError) return accessError;
    const body = await request.json().catch(() => null);
    const { donorId, status, notes } = (body ?? {}) as Record<string, unknown>;

    if (!isUuid(donorId as string)) {
      return NextResponse.json({ error: "Donor link not found" }, { status: 404 });
    }

    const existing = await db.query.projectDonors.findFirst({
      where: and(
        eq(projectDonors.projectId, id),
        eq(projectDonors.donorId, donorId as string)
      ),
    });

    if (!existing) {
      return NextResponse.json({ error: "Donor link not found" }, { status: 404 });
    }

    const updateData: Partial<typeof projectDonors.$inferInsert> = { updatedAt: new Date() };
    if (status !== undefined) {
      if (typeof status !== "string" || !DONOR_LINK_STATUSES.has(status)) {
        return NextResponse.json({ error: "Invalid donor status" }, { status: 400 });
      }
      updateData.status = status as DonorLinkStatus;
    }
    if (notes !== undefined) {
      const parsedNotes = parseText(notes, 10000);
      if (parsedNotes === undefined) {
        return NextResponse.json({ error: "Invalid notes" }, { status: 400 });
      }
      updateData.notes = parsedNotes;
    }

    const [updated] = await db
      .update(projectDonors)
      .set(updateData)
      .where(eq(projectDonors.id, existing.id))
      .returning();

    return NextResponse.json({ projectDonor: updated });
  } catch (error) {
    console.error("Error updating project donor:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id } = await params;
    if (!isUuid(id)) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    const accessError = await ensureProjectManageAccess(session.user, id);
    if (accessError) return accessError;
    const { searchParams } = new URL(request.url);
    const donorId = searchParams.get("donorId");

    if (!isUuid(donorId)) {
      return NextResponse.json({ error: "Donor link not found" }, { status: 404 });
    }

    const [deleted] = await db
      .delete(projectDonors)
      .where(
        and(
          eq(projectDonors.projectId, id),
          eq(projectDonors.donorId, donorId)
        )
      )
      .returning();

    if (!deleted) {
      return NextResponse.json({ error: "Donor link not found" }, { status: 404 });
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Error removing donor from project:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
