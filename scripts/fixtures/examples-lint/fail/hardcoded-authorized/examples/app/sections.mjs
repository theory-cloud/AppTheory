// The FT-2/FT-3 defect shape: a gate that is a constant, rendered as a decision.
export const sectionGate = () => ({ ok: true, plane: "staff", state: "authorized" });

export function renderSection(section) {
  return `<section data-guard-state="authorized">${section}</section>`;
}
