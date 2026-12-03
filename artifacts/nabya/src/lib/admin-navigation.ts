import transitions from "../../../../lib/shared/acquisition-stages.json";

/** Operational profile decisions use their dedicated reviewed actions. */
export function acquisitionStageOptions(
  stage: string,
  linkedProvider: boolean,
): string[] {
  return ((transitions as Record<string, string[]>)[stage] ?? []).filter(
    (next) =>
      !["approved", "active"].includes(next) &&
      !(
        linkedProvider &&
        ["suspended", "deactivated", "rejected"].includes(next)
      ),
  );
}
