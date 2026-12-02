import { expect, it } from "vitest";
import { formFieldKeyFromLabel } from "../../../src/shared/helpers/normalize";
import { createEventFormFieldInputSchema } from "../../../src/app/modules/admin/forms/schemas/admin.createFormField.schema";

it.each([
  ["18 ans ou plus", "champ_18_ans_ou_plus"],
  ["1. Accord parental", "champ_1_accord_parental"],
  ["Accord parental", "accord_parental"],
])("accepte la case à cocher intitulée %s", (label, expectedKey) => {
  const fieldKey = formFieldKeyFromLabel(label, new Set());
  expect(fieldKey).toBe(expectedKey);
  expect(createEventFormFieldInputSchema.parse({
    eventId: "a720a46a-6c8c-4ae1-bcec-feb62cb5848a",
    label, fieldKey, fieldType: "checkbox", options: null,
    isRequired: true, isActive: true, sortOrder: 1,
  }).label).toBe(label);
});

it.each(["18 ans ou plus", "1".repeat(100)])("produit des clés distinctes dans la limite de 100 caractères", (label) => {
  const existing = new Set<string>();
  for (let i = 0; i < 12; i++) {
    const key = formFieldKeyFromLabel(label, existing);
    expect(key).toMatch(/^[a-z][a-z0-9_]{1,99}$/);
    expect(existing.has(key)).toBe(false);
    existing.add(key);
  }
});
