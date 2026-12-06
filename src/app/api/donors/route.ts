import { NextRequest, NextResponse } from "next/server";
import { db, donors, projects } from "@/db";
import { desc, inArray, isNotNull } from "drizzle-orm";
import { getSession } from "@/lib/auth";
import { ensureEditAccess, getAccessibleDonorIds, getManageableProjectIds } from "@/lib/rbac";
import { logAuditEvent } from "@/lib/audit";
import { findDonorWithName, parseDonorInput } from "./donor-input";

export async function GET() {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const accessibleDonorIds = await getAccessibleDonorIds(session.user);
    if (accessibleDonorIds?.length === 0) {
      return NextResponse.json({ donors: [] });
    }

    const allDonors = await db.query.donors.findMany({
      where: accessibleDonorIds ? inArray(donors.id, accessibleDonorIds) : undefined,
      orderBy: [desc(donors.createdAt)],
    });

    const user = session.user;
    const unmanageableDonorIds = new Set<string>();
    if (user.role === "project_manager") {
      const [manageableProjectIds, directLinks, projectLinks] = await Promise.all([
        getManageableProjectIds(user),
        db.query.projects.findMany({ where: isNotNull(projects.donorId), columns: { id: true, donorId: true } }),
        db.query.projectDonors.findMany({ columns: { projectId: true, donorId: true } }),
      ]);
      const manageable = new Set(manageableProjectIds ?? []);
      for (const link of [
        ...directLinks.map((project) => ({ projectId: project.id, donorId: project.donorId })),
        ...projectLinks,
      ]) {
        if (link.donorId && !manageable.has(link.projectId)) unmanageableDonorIds.add(link.donorId);
      }
    }

    return NextResponse.json({
      donors: allDonors.map((donor) => ({
        ...donor,
        canManage: user.role === "admin"
          || (user.role === "project_manager" && !unmanageableDonorIds.has(donor.id)),
      })),
    });
  } catch (error) {
    console.error("Error fetching donors:", error);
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
    const parsed = parseDonorInput(body, false);
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }
    const input = parsed.data;

    if (await findDonorWithName(input.name!)) {
      return NextResponse.json({ error: "A donor with this name already exists" }, { status: 409 });
    }

    const [newDonor] = await db
      .insert(donors)
      .values({
        name: input.name!,
        type: input.type!,
        contactPerson: input.contactPerson ?? null,
        email: input.email ?? null,
        phone: input.phone ?? null,
        address: input.address ?? null,
        website: input.website ?? null,
        grantTypes: input.grantTypes ?? null,
        focusAreas: input.focusAreas ?? null,
        averageGrantSize: input.averageGrantSize ?? null,
        notes: input.notes ?? null,
        isActive: input.isActive ?? true,
      })
      .returning();

    await logAuditEvent({
      actorUserId: session.userId,
      action: "create",
      entityType: "donor",
      entityId: newDonor.id,
      changes: { after: newDonor },
      request,
    });

    return NextResponse.json({ donor: newDonor }, { status: 201 });
  } catch (error) {
    console.error("Error creating donor:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
