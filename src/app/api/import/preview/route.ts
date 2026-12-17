import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { requireApiAdmin } from "@/lib/auth/apiAuth";
import { validateCsvFile } from "@/lib/validation/fileUpload";
import { decodeCsvBuffer } from "@/lib/csv/encoding";
import { parseCsvText } from "@/lib/csv/parseCsv";
import { BODY_LIMITS, BodyReadError, readFormDataBody } from "@/lib/http/bodyLimit";

export async function POST(request: NextRequest) {
  const auth = await requireApiAdmin();
  if ("error" in auth) return auth.error;

  // Content-Length が必須(無ければ拒否)。上限内のときだけ本文を読む
  let formData: FormData;
  try {
    formData = await readFormDataBody(request, BODY_LIMITS.importMultipart);
  } catch (e) {
    if (e instanceof BodyReadError) return NextResponse.json({ error: e.status === 411 ? "リクエストの形式が不正です(Content-Length が必要です)" : e.message }, { status: e.status });
    return NextResponse.json({ error: "フォームの送信内容が不正です" }, { status: 400 });
  }

  const file = formData.get("file");
  const targetMonth = String(formData.get("targetMonth") ?? "");
  const payDate = String(formData.get("payDate") ?? "");

  if (!(file instanceof File)) {
    return NextResponse.json({ error: "ファイルが選択されていません" }, { status: 400 });
  }
  if (!/^\d{4}-\d{2}$/.test(targetMonth)) {
    return NextResponse.json({ error: "対象年月を入力してください" }, { status: 400 });
  }
  if (!payDate) {
    return NextResponse.json({ error: "支給日を入力してください" }, { status: 400 });
  }

  const fileCheck = validateCsvFile({ name: file.name, size: file.size, type: file.type });
  if (!fileCheck.ok) {
    return NextResponse.json({ error: fileCheck.error }, { status: 400 });
  }

  const buffer = Buffer.from(await file.arrayBuffer());
  const { text, encoding } = decodeCsvBuffer(buffer);
  const parsed = parseCsvText(text);

  if (!parsed.headerValid) {
    return NextResponse.json({
      headerValid: false,
      headerErrors: parsed.headerErrors,
      encoding,
      rows: [],
    });
  }

  const employees = await prisma.legacyEmployee.findMany({
        select: { id: true, name: true, nameNormalized: true, status: true },
  });

  const existingRecords = await prisma.payrollRecord.findMany({
    where: { targetMonth },
    select: { employeeId: true },
  });
  const existingEmployeeIds = new Set(existingRecords.map((r) => r.employeeId));

  const rows = parsed.rows.map((row) => {
    const candidates = employees.filter((e) => e.nameNormalized === row.normalizedName);
    const suggestedEmployeeId = candidates.length === 1 ? candidates[0].id : null;
    return {
      ...row,
      candidates: candidates.map((c) => ({ id: c.id, name: c.name, status: c.status })),
      suggestedEmployeeId,
      alreadyExistsForMonth: suggestedEmployeeId
        ? existingEmployeeIds.has(suggestedEmployeeId)
        : false,
    };
  });

  return NextResponse.json({
    headerValid: true,
    headerErrors: [],
    encoding,
    fileName: file.name,
    fileSize: file.size,
    targetMonth,
    payDate,
    totalRowCount: parsed.totalRowCount,
    errorRowCount: parsed.errorRowCount,
    duplicateNameCount: parsed.duplicateNameCount,
    rows,
  });
}
