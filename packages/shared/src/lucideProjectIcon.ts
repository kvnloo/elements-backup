import { icons, type IconNode } from "lucide";

const byName: Readonly<Record<string, IconNode>> = icons;

export function lucideProjectSvg(name: string): string | null {
  const key = name
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
  if (!Object.hasOwn(byName, key)) return null;
  const nodes = byName[key];
  if (!nodes) return null;
  const body = nodes
    .map(([tag, attributes]) => {
      const attrs = Object.entries(attributes)
        .map(([attr, value]) => `${attr}="${value}"`)
        .join(" ");
      return `<${tag} ${attrs}/>`;
    })
    .join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
}
