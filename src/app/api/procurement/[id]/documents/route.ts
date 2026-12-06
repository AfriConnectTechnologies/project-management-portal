import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { db, goodsReceipts, procurementDocuments, purchaseOrders, supplierInvoices, vendorQuotations } from "@/db";
import { getSession } from "@/lib/auth";
import { logAuditEvent } from "@/lib/audit";
import { r2Client, R2_BUCKET, R2_PUBLIC_URL } from "@/lib/storage";
import { PROCUREMENT_DOCUMENT_TYPES, isProcurementReadOnly, type ProcurementDocumentType } from "@/lib/procurement";
import { procurementDocumentKey } from "@/lib/procurement-documents";
import { ensureProcurementReadAccess, ensureProcurementWriteAccess } from "@/lib/procurement-request";
import { checkUpload, isUuid, parseText } from "@/lib/validation";

const STREAM_UPLOAD_THRESHOLD_BYTES = Number(process.env.STREAM_UPLOAD_THRESHOLD_BYTES ?? 5 * 1024 * 1024);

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
    const readError = await ensureProcurementReadAccess(session.user, id);
    if (readError) return readError;

    const documents = await db.query.procurementDocuments.findMany({
      where: eq(procurementDocuments.procurementRequestId, id),
      with: {
        uploader: {
          columns: { id: true, firstName: true, lastName: true },
        },
      },
      orderBy: (documents, { desc }) => [desc(documents.createdAt)],
    });

    const documentsWithUrls = await Promise.all(
      documents.map(async (document) => {
        const key = procurementDocumentKey(document.url);

        const command = new GetObjectCommand({ Bucket: R2_BUCKET, Key: key });
        const signedUrl = await getSignedUrl(r2Client, command, { expiresIn: 3600 });
        return { ...document, url: signedUrl };
      })
    );

    return NextResponse.json({ documents: documentsWithUrls });
  } catch (error) {
    console.error("Error fetching procurement documents:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getSession();
    const { id } = await params;
    const access = await ensureProcurementWriteAccess(session?.user, id);
    if (access.error) return access.error;
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (isProcurementReadOnly(access.procurementRequest.status)) {
      return NextResponse.json({ error: "Documents cannot be added to a closed procurement request" }, { status: 409 });
    }

    const formData = await request.formData();
    const file = formData.get("file");
    const name = parseText(formData.get("name"), 255);

    if (!(file instanceof File)) {
      return NextResponse.json({ error: "No file provided" }, { status: 400 });
    }
    if (name === undefined) {
      return NextResponse.json({ error: "name must be at most 255 characters" }, { status: 400 });
    }

    const upload = checkUpload(file);
    if (!upload.ok) {
      return NextResponse.json({ error: upload.error }, { status: 400 });
    }

    const fileName = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${upload.extension}`;
    const key = `procurement/${id}/${fileName}`;
    const uploadBody =
      file.size >= STREAM_UPLOAD_THRESHOLD_BYTES
        ? Readable.fromWeb(file.stream() as unknown as NodeReadableStream<Uint8Array>)
        : Buffer.from(await file.arrayBuffer());
    const rawDocumentType = (formData.get("documentType") as string) || "other";
    const documentType: ProcurementDocumentType = PROCUREMENT_DOCUMENT_TYPES.includes(rawDocumentType as ProcurementDocumentType)
      ? (rawDocumentType as ProcurementDocumentType)
      : "other";
    const linkedId = (field: string) => {
      const value = formData.get(field);
      return typeof value === "string" && value.trim() ? value.trim() : null;
    };
    const quotationId = linkedId("quotationId");
    const purchaseOrderId = linkedId("purchaseOrderId");
    const goodsReceiptId = linkedId("goodsReceiptId");
    const supplierInvoiceId = linkedId("supplierInvoiceId");
    for (const [field, value] of Object.entries({ quotationId, purchaseOrderId, goodsReceiptId, supplierInvoiceId })) {
      if (value && !isUuid(value)) {
        return NextResponse.json({ error: `Invalid ${field}` }, { status: 400 });
      }
    }

    const [
      quotationRecord,
      purchaseOrderRecord,
      goodsReceiptRecord,
      supplierInvoiceRecord,
    ] = await Promise.all([
      quotationId
        ? db
            .select({
              id: vendorQuotations.id,
              procurementRequestId: vendorQuotations.procurementRequestId,
            })
            .from(vendorQuotations)
            .where(eq(vendorQuotations.id, quotationId))
            .limit(1)
        : Promise.resolve([]),
      purchaseOrderId
        ? db
            .select({
              id: purchaseOrders.id,
              procurementRequestId: purchaseOrders.procurementRequestId,
            })
            .from(purchaseOrders)
            .where(eq(purchaseOrders.id, purchaseOrderId))
            .limit(1)
        : Promise.resolve([]),
      goodsReceiptId
        ? db
            .select({
              id: goodsReceipts.id,
              procurementRequestId: goodsReceipts.procurementRequestId,
            })
            .from(goodsReceipts)
            .where(eq(goodsReceipts.id, goodsReceiptId))
            .limit(1)
        : Promise.resolve([]),
      supplierInvoiceId
        ? db
            .select({
              id: supplierInvoices.id,
              procurementRequestId: supplierInvoices.procurementRequestId,
            })
            .from(supplierInvoices)
            .where(eq(supplierInvoices.id, supplierInvoiceId))
            .limit(1)
        : Promise.resolve([]),
    ]);

    if (quotationId) {
      if (!quotationRecord[0]) {
        return NextResponse.json({ error: "Invalid quotationId" }, { status: 400 });
      }
      if (quotationRecord[0].procurementRequestId !== id) {
        return NextResponse.json({ error: "quotationId does not belong to this procurement request" }, { status: 403 });
      }
    }

    if (purchaseOrderId) {
      if (!purchaseOrderRecord[0]) {
        return NextResponse.json({ error: "Invalid purchaseOrderId" }, { status: 400 });
      }
      if (purchaseOrderRecord[0].procurementRequestId !== id) {
        return NextResponse.json({ error: "purchaseOrderId does not belong to this procurement request" }, { status: 403 });
      }
    }

    if (goodsReceiptId) {
      if (!goodsReceiptRecord[0]) {
        return NextResponse.json({ error: "Invalid goodsReceiptId" }, { status: 400 });
      }
      if (goodsReceiptRecord[0].procurementRequestId !== id) {
        return NextResponse.json({ error: "goodsReceiptId does not belong to this procurement request" }, { status: 403 });
      }
    }

    if (supplierInvoiceId) {
      if (!supplierInvoiceRecord[0]) {
        return NextResponse.json({ error: "Invalid supplierInvoiceId" }, { status: 400 });
      }
      if (supplierInvoiceRecord[0].procurementRequestId !== id) {
        return NextResponse.json({ error: "supplierInvoiceId does not belong to this procurement request" }, { status: 403 });
      }
    }

    await r2Client.send(
      new PutObjectCommand({
        Bucket: R2_BUCKET,
        Key: key,
        Body: uploadBody,
        ContentType: upload.contentType,
        ContentDisposition: "attachment",
      })
    );

    const fileUrl = R2_PUBLIC_URL ? `${R2_PUBLIC_URL}/${key}` : `/uploads/${key}`;
    let document;

    try {
      document = await db.transaction(async (tx) => {
        const [createdDocument] = await tx
          .insert(procurementDocuments)
          .values({
            procurementRequestId: id,
            quotationId,
            purchaseOrderId,
            goodsReceiptId,
            supplierInvoiceId,
            documentType,
            name: name ?? (file.name.slice(0, 255) || fileName),
            type: upload.contentType,
            url: fileUrl,
            size: file.size,
            uploadedBy: session.userId,
          })
          .returning();

        await logAuditEvent({
          actorUserId: session.userId,
          action: "create",
          entityType: "procurement_document",
          entityId: createdDocument.id,
          changes: { after: createdDocument },
          request,
          executor: tx,
        });

        return createdDocument;
      });
    } catch (error) {
      try {
        await r2Client.send(
          new DeleteObjectCommand({
            Bucket: R2_BUCKET,
            Key: key,
          })
        );
      } catch (cleanupError) {
        console.error("Failed to clean up procurement document after transaction failure:", cleanupError);
      }

      throw error;
    }

    return NextResponse.json({ document }, { status: 201 });
  } catch (error) {
    console.error("Error uploading procurement document:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
