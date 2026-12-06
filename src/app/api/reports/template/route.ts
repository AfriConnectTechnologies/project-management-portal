import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { getReportingTemplateData, type ReportingTemplateId, type ReportingTemplateScope } from "@/lib/reports/template-data";
import { buildReportingTemplateFilename, renderReportingTemplateExcel } from "@/lib/reports/template-excel";
import { canAccessProject } from "@/lib/rbac";
import { contentDisposition, isUuid } from "@/lib/reports/http";

const SCOPES_BY_TEMPLATE: Record<ReportingTemplateId, readonly ReportingTemplateScope[]> = {
  "agra-budget-breakdown": ["budget-only"],
  "eif-cpd-annex": ["full-package", "workplan-only", "budget-only"],
  "ppg-boost": ["full-package", "working-doc", "cost-build-up"],
};

function isTemplateId(value: string | null): value is ReportingTemplateId {
  return value !== null && Object.hasOwn(SCOPES_BY_TEMPLATE, value);
}

export async function GET(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { searchParams } = new URL(request.url);
    const projectId = searchParams.get("projectId");
    const template = searchParams.get("template");
    const annualYearParam = searchParams.get("annualYear");
    const format = searchParams.get("format") ?? "excel";

    if (!projectId) {
      return NextResponse.json({ error: "projectId is required" }, { status: 400 });
    }

    if (!isUuid(projectId) || !(await canAccessProject(session.user, projectId))) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }

    if (!isTemplateId(template)) {
      return NextResponse.json({ error: "template must be one of agra-budget-breakdown, eif-cpd-annex, or ppg-boost" }, { status: 400 });
    }

    const allowedScopes = SCOPES_BY_TEMPLATE[template];
    const scope = (searchParams.get("scope") ?? allowedScopes[0]) as ReportingTemplateScope;
    if (!allowedScopes.includes(scope)) {
      return NextResponse.json({ error: `scope must be one of ${allowedScopes.join(", ")} for this template` }, { status: 400 });
    }

    if (format !== "excel") {
      return NextResponse.json({ error: "Template workbooks currently support Excel export only" }, { status: 400 });
    }

    const annualYear = annualYearParam ? Number(annualYearParam) : undefined;
    if (annualYearParam && (!Number.isFinite(annualYear) || annualYear! < 2000 || annualYear! > 2100)) {
      return NextResponse.json({ error: "annualYear must be a valid year" }, { status: 400 });
    }

    const data = await getReportingTemplateData(projectId, template, scope, annualYear);
    if (!data) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }

    const buffer = await renderReportingTemplateExcel(data);
    return new NextResponse(new Uint8Array(buffer), {
      status: 200,
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": contentDisposition(buildReportingTemplateFilename(data)),
      },
    });
  } catch (error) {
    console.error("Error generating reporting template workbook:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
