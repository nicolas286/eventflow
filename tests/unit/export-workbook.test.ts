import { it, expect, vi } from "vitest";
import ExcelJS from "exceljs";
import { exportParticipantsXls } from "../../src/app/modules/admin/orders/helpers/exportParticipantsXls";

it("exports participant fields and formatting to an XLSX workbook", async () => {
  const link = { click: vi.fn() };
  const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:local");
  vi.stubGlobal("document", { createElement: () => link });
  const createdAt = "2026-01-01T00:00:00Z";
  const attendeeId = "10000000-0000-4000-8000-000000000001";
  try {
    await exportParticipantsXls({
      eventTitle: "Test",
      regFields: [{
        id: "10000000-0000-4000-8000-000000000002",
        eventId: "10000000-0000-4000-8000-000000000003",
        label: "Prénom", fieldKey: "name", fieldType: "text",
        isRequired: true, isActive: true, sortOrder: 1, createdAt, updatedAt: createdAt,
      }],
      localAttendees: [{
        id: attendeeId, orderId: "abcd1234-0000-4000-8000-000000000004",
        attendeeIndex: 1, status: "confirmed", productNameSnapshot: "Soirée", createdAt,
      }],
      filledFieldsByAttendeeId: new Map([[attendeeId, [{ key: "name", value: "Zoé" }]]]),
      computeIdentityTitle: () => "Zoé",
    });
    expect(link.click).toHaveBeenCalledOnce();
    const [output] = createUrl.mock.calls[0];
    if (!(output instanceof Blob)) throw new Error("Missing XLSX blob");
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(await output.arrayBuffer());
    const sheet = wb.getWorksheet("Participants");
    expect(sheet?.getCell("A2").value).toBe("abcd1234");
    expect(sheet?.getCell("E2").value).toBe("Zoé");
    expect(sheet?.getCell("E1").font.bold).toBe(true);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
