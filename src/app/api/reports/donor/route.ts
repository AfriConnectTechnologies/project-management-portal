import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { canAccessDonor, getAccessibleProjectIds } from "@/lib/rbac";
import { getDonorReportData } from "@/lib/reports/data";
import { renderDonorReportPdf } from "@/lib/reports/pdf";
import { renderDonorReportExcel } from "@/lib/reports/excel";
import { contentDisposition, isUuid, toFilenameSegment } from "@/lib/reports/http";

export async function GET(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { searchParams } = new URL(request.url);
    const donorId = searchParams.get("donorId");
    const format = searchParams.get("format") ?? "pdf";

    if (!donorId) {
      return NextResponse.json({ error: "donorId is required" }, { status: 400 });
    }
    if (!isUuid(donorId) || !(await canAccessDonor(session.user, donorId))) {
      return NextResponse.json({ error: "Donor not found" }, { status: 404 });
    }

    const visibleProjectIds = await getAccessibleProjectIds(session.user);
    const data = await getDonorReportData(donorId, visibleProjectIds);
    if (!data) {
      return NextResponse.json({ error: "Donor not found" }, { status: 404 });
    }

    const baseName = `donor-report-${toFilenameSegment(data.donor.name)}`;

    if (format === "excel") {
      const buffer = await renderDonorReportExcel(data);
      return new NextResponse(new Uint8Array(buffer), {
        status: 200,
        headers: {
          "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "Content-Disposition": contentDisposition(`${baseName}.xlsx`),
        },
      });
    }

    const buffer = await renderDonorReportPdf(data);
    return new NextResponse(new Uint8Array(buffer), {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": contentDisposition(`${baseName}.pdf`),
      },
    });
  } catch (error) {
    console.error("Error generating donor report:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
