import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { ensureEditAccess } from "@/lib/rbac";
import { ImportError, convertImportCurrency, parseProjectBudgetWorkbook } from "@/lib/project-budget-import";
import { checkUpload } from "@/lib/validation";

export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    const accessError = ensureEditAccess(session?.user);
    if (accessError) return accessError;

    const formData = await request.formData();
    const file = formData.get("file");

    if (!(file instanceof File)) {
      return NextResponse.json({ error: "An .xlsx file is required" }, { status: 400 });
    }

    const upload = checkUpload(file, ["xlsx"]);
    if (!upload.ok) {
      return NextResponse.json({ error: upload.error }, { status: 400 });
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    const parsed = await convertImportCurrency(await parseProjectBudgetWorkbook(buffer, file.name));

    return NextResponse.json({
      preview: {
        name: parsed.name,
        description: parsed.description,
        templateId: parsed.templateId,
        templateLabel: parsed.templateLabel,
        totalBudget: parsed.totalBudget,
        budgetYear: parsed.budgetYear,
        sourceSheet: parsed.sourceSheet,
        allocationCount: parsed.allocations.length,
        sampleAllocations: parsed.allocations.slice(0, 8).map((allocation) => ({
          activityName: allocation.activityName,
          plannedAmount: allocation.plannedAmount,
        })),
        currencyConversion: parsed.currencyConversion ?? null,
        skippedRowCount: parsed.skippedRows.length,
        skippedRows: parsed.skippedRows.slice(0, 50),
      },
    });
  } catch (error) {
    if (error instanceof ImportError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    console.error("Error previewing project import:", error);
    return NextResponse.json({ error: "The workbook could not be previewed" }, { status: 500 });
  }
}
