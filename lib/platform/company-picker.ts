/** Display only. Hiding a company does not change membership, access or data. */
export function omitHiddenPlatformCompanies<T extends { id: string }>(
  companies: readonly T[],
  configuredIds?: string
): T[] {
  const hiddenIds = new Set(
    (configuredIds ?? "").split(",").map((id) => id.trim().toLowerCase()).filter(Boolean)
  );
  return companies.filter((company) => !hiddenIds.has(String(company.id).toLowerCase()));
}
