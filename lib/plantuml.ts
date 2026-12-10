export const PLANTUML_SERVER = "https://www.plantuml.com/plantuml";

export function isPlantumlLang(lang: string): boolean {
  const normalized = lang.toLowerCase();
  return normalized === "plantuml" || normalized === "puml";
}

export function plantumlSvgUrl(source: string, server = PLANTUML_SERVER): string {
  if (!source.trim()) throw new Error("PlantUML source must not be empty");

  const text = source.replace(/(?:\r?\n)+$/, "");
  const hex = Array.from(new TextEncoder().encode(text), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${server}/svg/~h${hex}`;
}
